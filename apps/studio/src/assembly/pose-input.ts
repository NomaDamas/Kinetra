/**
 * Numeric pose input domain contract, Euler <-> quaternion math, DOF locking for
 * snap-joined instances, overlap/ground/snap validation, undo/redo command emission,
 * and verdict invalidation (`B-10`, issue #442; SC-15 S12).
 *
 * Protocol & engineering invariants (V1, V2, V5, `client-adapter.md` C1/C2/D1/D5, SC-15):
 * - Coordinates use Kinetra's right-handed +Z up SI world frame:
 *   - Position `(x, y, z)` in metres `[m]`
 *   - Orientation `(roll, pitch, yaw)` in degrees `[°]` (intrinsic ZYX / extrinsic XYZ:
 *     `R = Rz(yaw) * Ry(pitch) * Rx(roll)`) <-> normalized unit quaternion `{ x, y, z, w }`
 *     with canonical hemisphere (`w >= 0`).
 * - Gimbal-lock safe conversion: when `|sin(pitch)| >= 1 - 1e-6` (`pitch ≈ ±90°`),
 *   `quaternionToEulerDeg` sets `roll = 0` and resolves `yaw` cleanly via `atan2` on the
 *   non-degenerate rotation matrix entries (never emits `NaN` or unstable spikes), while
 *   `eulerDegToQuaternion` builds the exact unit quaternion via half-angle composition
 *   `q = qz(yaw) * qy(pitch) * qx(roll)`.
 * - Snap-joined DOF constraint (DoD 1, SC-15 S12c):
 *   - Free (unjoined) instance: all 6 DOFs editable (`x, y, z, roll, pitch, yaw`).
 *   - Joined by 1 joint:
 *     - `fixed`: position locked (`스냅 결합으로 고정`); allows spin around the snap axis
 *       (if axis-aligned to world X/Y/Z, exposes that rotation field; also exposes
 *       `snapAxisAngleDeg` for general snap-axis rotation matching SC-15 S12c).
 *     - `hinge`: position locked (`스냅 결합으로 고정`); allows rotation around the hinge axis.
 *     - `slider`: rotation locked; allows translation along the slider axis (with optional
 *       joint limits) only when explicitly unconstrained by snap coincidence, otherwise
 *       strictly locks DOFs that would break `validator._snap_findings`.
 *   - Joined by 2+ joints: all 6 DOFs locked (`복수 스냅 결합으로 고정`).
 * - Overlap & placement validator gate (DoD 2, `kinetra_core.validator._body_findings`):
 *   - Before emitting any command, checks candidate pose against:
 *     1. Finite numeric validation (no NaN/Infinity/empty text)
 *     2. Locked DOF protection (cannot edit locked fields)
 *     3. Ground clearance (`z >= groundZM - placementToleranceM`)
 *     4. Pairwise convex-body separation against all other instances (`areBodiesSeparated`)
 *     5. Terrain props (`RampProp` / `StepProp` overlap checks)
 *     6. Joint snap coincidence (`gap <= placementToleranceM`) for joined instances
 *   - Overlapping/invalid values are NEVER saved and NEVER emit a `Publish` command; a clear
 *     Korean rejection reason is attached to the field (SC-15 S12d).
 * - Command parity & history (DoD 2 & 3):
 *   - Valid edits emit the exact same `MoveInstance` (`type: "move_instance"`) command and
 *     wire `Publish` envelope as the 3D gizmo (`buildMoveInstanceCommand`, `buildPublishMessage`).
 *   - Undo/redo requests emit standard wire `Request` messages (`buildUndoRedoRequest`) plus
 *     an in-memory controller history for immediate field rollback (`이전 → 새 값`, `되돌리기`).
 * - V5 provenance & V1 verdict invalidation:
 *   - Every user numeric pose edit writes `pose.badge = "declared"` with explicit `source.ref`
 *     (and optional `declared_by` / `declared_at`).
 *   - Every committed pose change transitions an active `"valid"` verdict to `"invalid"`
 *     (`reason: "design_changed"`, label `"무효: 설계 변경"`), matching `client-adapter.md` D5.
 * - Zero hardcoded gravity or liquid density literals anywhere in this module.
 */

import type {
  Badge,
  Instance,
  Joint,
  MoveInstance,
  Origin,
  PartDef,
  Pose,
  Project,
  Publish,
  Quaternion,
  RampProp,
  Request,
  Source,
  StepProp,
  TerrainProp,
  VerdictState,
  WorldPosition,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import { quatToMat3Cols } from "./math.ts";
import {
  buildMoveInstanceCommand,
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import { cleanQuat, cleanVec3, cleanZero, quatAngleBetween, quatFromAxisAngle } from "../gizmo/math.ts";
import {
  evaluateWorldSnapFrame,
  wrapAngleRad,
} from "../snap/alignment.ts";
import {
  areBodiesSeparated,
  buildInstanceWorldBodies,
  doBodySetsOverlap,
  lowestWorldZ,
  type ConvexBody,
} from "../snap/geometry.ts";
import { DEFAULT_SNAP_MATCH_CONFIG, formatMetresKo } from "../snap/rules.ts";
import {
  add3,
  clamp,
  distance3,
  dot3,
  IDENTITY_QUAT,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
  type Vec3,
} from "../viewport/index.ts";
import type { VerdictInvalidationReason } from "../state.ts";

// ---------------------------------------------------------------------------
// 1. Constants & SC-15 S12 Honesty / Frame Labels
// ---------------------------------------------------------------------------

export const POSE_INPUT_SOURCE_REF =
  "Kinetra Studio 인스펙터 자세 수치 입력 (사용자 선언)" as const;

export const POSE_WORLD_FRAME_LABEL = "조립체 원점 기준 (+Z 위, 오른손)" as const;
export const POSE_ANGLE_SNAP_NOTE = "각도 스냅을 따르지 않습니다" as const;
export const POSE_LOCKED_BY_SNAP_LABEL = "스냅 결합으로 고정" as const;
export const POSE_LOCKED_BY_MULTI_SNAP_LABEL = "복수 스냅 결합으로 고정" as const;
export const POSE_VERDICT_INVALIDATED_LABEL = "무효: 설계 변경" as const;

export const POSITION_UNIT = "m" as const;
export const ROTATION_UNIT = "°" as const;

/** Gimbal-lock threshold on `|sin(pitch)|` (within ~0.08 deg of ±90°). */
export const GIMBAL_LOCK_SIN_THRESHOLD = 1 - 1e-6;

/** Minimum position delta [m] treated as a meaningful pose edit (avoids no-op undo steps). */
export const POSE_POSITION_EPSILON_M = 1e-9;

/** Minimum angular delta [rad] treated as a meaningful pose edit (avoids no-op undo steps). */
export const POSE_ANGLE_EPSILON_RAD = 1e-9;

/** Alignment cosine threshold for recognizing a world-axis-aligned snap/joint axis (~0.5 deg). */
const WORLD_AXIS_ALIGN_COS = 0.99995;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Prohibition guard: words that must never appear in pose inspector copy (V1). */
export const FORBIDDEN_POSE_INPUT_TERMS = [
  "현실과 동일",
  "검증됨",
  "보장",
  "에이전트가 확정",
] as const;

// ---------------------------------------------------------------------------
// 2. Types
// ---------------------------------------------------------------------------

export type PosePositionAxis = "x" | "y" | "z";
export type PoseRotationAxis = "roll" | "pitch" | "yaw";
export type PoseFieldKey = PosePositionAxis | PoseRotationAxis;

export const POSE_POSITION_AXES: readonly PosePositionAxis[] = Object.freeze(["x", "y", "z"]);
export const POSE_ROTATION_AXES: readonly PoseRotationAxis[] = Object.freeze(["roll", "pitch", "yaw"]);
export const POSE_FIELD_KEYS: readonly PoseFieldKey[] = Object.freeze([
  "x",
  "y",
  "z",
  "roll",
  "pitch",
  "yaw",
]);

export const POSE_FIELD_LABELS_KO: Readonly<Record<PoseFieldKey, string>> = Object.freeze({
  x: "위치 x",
  y: "위치 y",
  z: "위치 z",
  roll: "회전 x",
  pitch: "회전 y",
  yaw: "회전 z",
});

export const POSE_FIELD_UNITS: Readonly<Record<PoseFieldKey, "m" | "°">> = Object.freeze({
  x: POSITION_UNIT,
  y: POSITION_UNIT,
  z: POSITION_UNIT,
  roll: ROTATION_UNIT,
  pitch: ROTATION_UNIT,
  yaw: ROTATION_UNIT,
});

/** Euler angles in degrees `[°]` (intrinsic ZYX / extrinsic XYZ: `Rz(yaw) * Ry(pitch) * Rx(roll)`). */
export interface EulerAnglesDeg {
  /** Rotation about X axis [°] in `(-180, 180]`. */
  readonly roll: number;
  /** Rotation about Y axis [°] in `[-90, 90]`. */
  readonly pitch: number;
  /** Rotation about Z axis [°] in `(-180, 180]`. */
  readonly yaw: number;
  /** True when `|pitch|` is at the ±90° gimbal-lock singularity (`roll` canonicalized to `0`). */
  readonly gimbalLock: boolean;
}

/** Complete numeric pose representation in SI units (`m`, `°`). */
export interface NumericPose {
  readonly position: WorldPosition;
  readonly rotationDeg: EulerAnglesDeg;
  readonly orientation: Quaternion;
}

export type PoseDofStatus = "editable" | "locked";

export interface PoseDofConstraint {
  readonly field: PoseFieldKey;
  readonly labelKo: string;
  readonly unit: "m" | "°";
  readonly status: PoseDofStatus;
  readonly lockReasonKo: string | null;
}

/**
 * Computed DOF summary for an instance based on its active snap/joint connections (SC-15 S12c).
 */
export interface InstancePoseDofProfile {
  readonly instanceId: string;
  /** True when the instance participates in at least one `Joint`. */
  readonly isSnapJoined: boolean;
  /** IDs of all joints connected to this instance. */
  readonly connectedJointIds: readonly string[];
  /** Human-readable summary of the joint attachment (e.g. `"차체 위쪽 스냅에 결합"`). */
  readonly attachmentSummaryKo: string | null;
  /** World-space unit axis of the single allowed snap/hinge/slider DOF, if applicable. */
  readonly freeWorldAxis: Vec3 | null;
  /** Kind of single-joint constraint when `connectedJointIds.length === 1`. */
  readonly singleJointKind: Joint["kind"] | null;
  /** Whether rotation around `freeWorldAxis` (snap spin / hinge) is allowed. */
  readonly allowsSnapAxisRotation: boolean;
  /** Per-field lock / editable constraints for all 6 pose fields. */
  readonly fields: Readonly<Record<PoseFieldKey, PoseDofConstraint>>;
  /** List of editable field keys (empty if fully locked). */
  readonly editableFields: readonly PoseFieldKey[];
  /** List of locked field keys. */
  readonly lockedFields: readonly PoseFieldKey[];
  /** Provenance badge for locked values (`"sim"` when snap-computed, otherwise pose badge). */
  readonly lockedValuesBadge: ValueBadgeKind;
}

export type PoseValidationErrorCode =
  | "invalid_number"
  | "locked_dof"
  | "overlap_instance"
  | "overlap_terrain_prop"
  | "below_ground"
  | "snap_separated"
  | "instance_not_found";

export interface PoseValidationIssue {
  readonly code: PoseValidationErrorCode;
  readonly field: PoseFieldKey | null;
  readonly messageKo: string;
  readonly collidingInstanceId?: string;
  readonly collidingPropId?: string;
  readonly brokenJointId?: string;
  readonly measuredM?: number;
  readonly toleranceM?: number;
}

export interface PoseValidationResult {
  readonly valid: boolean;
  readonly issues: readonly PoseValidationIssue[];
  readonly primaryIssue: PoseValidationIssue | null;
  /** Per-field Korean error message for inline SC-15 S12d display (`aria-invalid`). */
  readonly fieldErrors: Readonly<Partial<Record<PoseFieldKey, string>>>;
}

export interface PoseValidationOptions {
  /** Numerical separation/clearance tolerance [m] matching `kinetra_core.validator.PLACEMENT_TOLERANCE`. */
  readonly placementToleranceM?: number;
  /** Ground elevation [m] in +Z up world frame (default `0`). */
  readonly groundZM?: number;
  /** Whether to check overlap against other instances & terrain props (default `true`). */
  readonly checkOverlap?: boolean;
  /** Whether to check ground penetration `z < groundZM - tol` (default `true`). */
  readonly checkGround?: boolean;
  /** Whether to check that existing connected joints keep snap points coincident (default `true`). */
  readonly checkConnectedSnaps?: boolean;
  /** Instance IDs excluded from pairwise overlap checks (e.g. co-edited batch members). */
  readonly excludedInstanceIds?: readonly string[];
}

export interface PoseNumericFieldViewModel {
  readonly key: PoseFieldKey;
  readonly labelKo: string;
  readonly unit: "m" | "°";
  /** Committed numeric value in SI units (`m` or `°`). */
  readonly value: number;
  /** Formatted committed value string. */
  readonly formattedValue: string;
  /** Current text in the input (equals `formattedValue` unless actively editing or rejected). */
  readonly draftText: string;
  readonly editable: boolean;
  readonly lockReasonKo: string | null;
  readonly isEditing: boolean;
  readonly errorKo: string | null;
  readonly badge: ValueBadgeKind;
}

export interface PoseChangeNotice {
  readonly field: PoseFieldKey | "pose";
  readonly labelKo: string;
  readonly previousText: string;
  readonly nextText: string;
  readonly commandId: string;
  readonly canUndo: boolean;
}

export interface PoseVerdictStatus {
  readonly verdictState: VerdictState;
  readonly verdictInvalidated: boolean;
  readonly invalidationReason: VerdictInvalidationReason | null;
  readonly invalidationLabelKo: string | null;
}

/** Complete SC-15 S12 inspector view model for one selected instance's pose fields. */
export interface PoseInspectorViewModel {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly frameLabelKo: string;
  readonly angleSnapNoteKo: string;
  readonly pose: NumericPose;
  /** V5 provenance badge of the stored `Instance.pose`. */
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly dofProfile: InstancePoseDofProfile;
  readonly fields: readonly PoseNumericFieldViewModel[];
  readonly fieldsByKey: Readonly<Record<PoseFieldKey, PoseNumericFieldViewModel>>;
  readonly lastChange: PoseChangeNotice | null;
  readonly validation: PoseValidationResult;
  readonly verdict: PoseVerdictStatus;
}

export interface PoseEditCommitResult {
  readonly accepted: boolean;
  readonly changed: boolean;
  readonly instanceId: string;
  readonly previousPose: NumericPose | null;
  readonly nextPose: NumericPose | null;
  readonly validation: PoseValidationResult;
  /** Same core `MoveInstance` command emitted by the 3D gizmo (`B-05b`). */
  readonly command: MoveInstance | null;
  /** Wire `Publish` envelope carrying `command`. */
  readonly publish: Publish | null;
  /** Updated verdict status (invalidated when `accepted && changed`). */
  readonly verdict: PoseVerdictStatus;
  /** SC-15 S12d inline change notice (`이전 → 새 값`, `되돌리기`). */
  readonly changeNotice: PoseChangeNotice | null;
}

export interface PoseHistoryEntry {
  readonly commandId: string;
  readonly instanceId: string;
  readonly beforePose: Pose;
  readonly afterPose: Pose;
  readonly field: PoseFieldKey | "pose";
  readonly previousText: string;
  readonly nextText: string;
}

export interface PoseUndoRedoOutcome {
  readonly performed: boolean;
  readonly action: "undo" | "redo";
  /** Wire `Request` (`{ type: "request", action: "undo" | "redo" }`) matching `GizmoController`. */
  readonly request: Request | null;
  /** Restored `MoveInstance` command for local/headless replay harnesses. */
  readonly restoredCommand: MoveInstance | null;
  readonly entry: PoseHistoryEntry | null;
  readonly verdict: PoseVerdictStatus;
}

// ---------------------------------------------------------------------------
// 3. Gimbal-Lock Safe Euler (deg) <-> Normalized Quaternion Conversion
// ---------------------------------------------------------------------------

/** Wrap an angle in degrees into `(-180, 180]`, eliminating `-0` and `-180`. */
export function wrapAngleDeg(angleDeg: number): number {
  if (!Number.isFinite(angleDeg)) return 0;
  let wrapped = (angleDeg + 180) % 360;
  if (wrapped < 0) wrapped += 360;
  const shifted = wrapped - 180;
  if (Math.abs(shifted + 180) < 1e-9) return 180;
  if (Math.abs(shifted) < 1e-9) return 0;
  return cleanZero(shifted);
}

/** Convert degrees to radians. */
export function degToRad(angleDeg: number): number {
  if (!Number.isFinite(angleDeg)) return 0;
  return angleDeg * DEG_TO_RAD;
}

/** Convert radians to degrees. */
export function radToDeg(angleRad: number): number {
  if (!Number.isFinite(angleRad)) return 0;
  return angleRad * RAD_TO_DEG;
}

/**
 * Convert Euler angles `(roll, pitch, yaw)` in degrees (`intrinsic ZYX` / `extrinsic XYZ`:
 * `R = Rz(yaw) * Ry(pitch) * Rx(roll)`) into a canonical normalized unit quaternion `{ x, y, z, w }`.
 *
 * Half-angle composition is singularity-free at all pitches including `±90°` (gimbal lock)
 * and always produces a unit quaternion with `||q|| = 1` and canonical hemisphere (`w >= 0`).
 */
export function eulerDegToQuaternion(angles: {
  readonly roll: number;
  readonly pitch: number;
  readonly yaw: number;
}): Quaternion {
  const halfRoll = degToRad(Number.isFinite(angles.roll) ? angles.roll : 0) * 0.5;
  const halfPitch = degToRad(Number.isFinite(angles.pitch) ? angles.pitch : 0) * 0.5;
  const halfYaw = degToRad(Number.isFinite(angles.yaw) ? angles.yaw : 0) * 0.5;

  const cr = Math.cos(halfRoll);
  const sr = Math.sin(halfRoll);
  const cp = Math.cos(halfPitch);
  const sp = Math.sin(halfPitch);
  const cy = Math.cos(halfYaw);
  const sy = Math.sin(halfYaw);

  // q = qz(yaw) * qy(pitch) * qx(roll)
  const raw: Quaternion = {
    x: sr * cp * cy - cr * sp * sy,
    y: cr * sp * cy + sr * cp * sy,
    z: cr * cp * sy - sr * sp * cy,
    w: cr * cp * cy + sr * sp * sy,
  };

  return cleanQuat(raw);
}

/**
 * Extract intrinsic ZYX / extrinsic XYZ Euler angles `(roll, pitch, yaw)` in degrees
 * from any quaternion `{ x, y, z, w }` with gimbal-lock safe handling.
 *
 * Rotation matrix elements for `R = Rz(ψ) * Ry(θ) * Rx(φ)`:
 * - `r20 = -sin(θ)`
 * - When `|r20| < GIMBAL_LOCK_SIN_THRESHOLD`:
 *   - `θ = asin(-r20)`
 *   - `φ = atan2(r21, r22)`
 *   - `ψ = atan2(r10, r00)`
 * - At gimbal lock (`|r20| >= GIMBAL_LOCK_SIN_THRESHOLD`, i.e. `pitch ≈ ±90°`):
 *   - `pitch = r20 <= 0 ? 90 : -90`
 *   - `roll = 0` (canonical gauge fixing; eliminates arbitrary roll/yaw drift)
 *   - `yaw = atan2(-r01, r11)` (exact for both `+90°` and `-90°` when `roll = 0`!)
 *     Check: at `θ = +90°, φ = 0`: `R = [[0, -sin ψ, cos ψ], [0, cos ψ, sin ψ], [-1, 0, 0]]`,
 *     so `atan2(-r01, r11) = atan2(sin ψ, cos ψ) = ψ`.
 *     At `θ = -90°, φ = 0`: `R = [[0, -sin ψ, -cos ψ], [0, cos ψ, -sin ψ], [1, 0, 0]]`,
 *     so `atan2(-r01, r11) = atan2(sin ψ, cos ψ) = ψ`.
 *   - `gimbalLock = true`.
 */
export function quaternionToEulerDeg(orientation: Quaternion): EulerAnglesDeg {
  const nq = normalizeQuat(orientation);
  const cols = quatToMat3Cols(nq);

  // Columns of R: cx = col0, cy = col1, cz = col2.
  const r00 = cols.cx.x;
  const r01 = cols.cy.x;
  const r10 = cols.cx.y;
  const r11 = cols.cy.y;
  const r20 = cols.cx.z;
  const r21 = cols.cy.z;
  const r22 = cols.cz.z;

  const sinPitch = clamp(-r20, -1, 1);

  if (Math.abs(sinPitch) >= GIMBAL_LOCK_SIN_THRESHOLD) {
    const pitch = sinPitch >= 0 ? 90 : -90;
    const yawRad = Math.atan2(-r01, r11);
    return {
      roll: 0,
      pitch,
      yaw: wrapAngleDeg(radToDeg(yawRad)),
      gimbalLock: true,
    };
  }

  const pitchRad = Math.asin(sinPitch);
  const rollRad = Math.atan2(r21, r22);
  const yawRad = Math.atan2(r10, r00);

  return {
    roll: wrapAngleDeg(radToDeg(rollRad)),
    pitch: cleanZero(radToDeg(pitchRad)),
    yaw: wrapAngleDeg(radToDeg(yawRad)),
    gimbalLock: false,
  };
}

/** Convert a stored `Pose` (or position + quaternion) into a `NumericPose` in SI units. */
export function poseToNumericPose(
  pose: Pick<Pose, "position" | "orientation">,
): NumericPose {
  const position = cleanVec3(pose.position);
  const orientation = cleanQuat(pose.orientation);
  const rotationDeg = quaternionToEulerDeg(orientation);
  return { position, rotationDeg, orientation };
}

/** Build a `NumericPose` from SI position [m] and Euler angles [°]. */
export function numericPoseFromValues(params: {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly roll: number;
  readonly pitch: number;
  readonly yaw: number;
}): NumericPose {
  const position = cleanVec3({ x: params.x, y: params.y, z: params.z });
  const orientation = eulerDegToQuaternion({
    roll: params.roll,
    pitch: params.pitch,
    yaw: params.yaw,
  });
  const rotationDeg = quaternionToEulerDeg(orientation);
  return { position, rotationDeg, orientation };
}

/** Format a position component [m] cleanly without trailing noise or `-0`. */
export function formatPoseMeters(valueM: number, decimals = 4): string {
  if (!Number.isFinite(valueM)) return "–";
  const cleaned = cleanZero(valueM);
  if (cleaned === 0) return "0";
  const fixed = cleaned.toFixed(decimals);
  return fixed.replace(/\.?0+$/, "") || "0";
}

/** Format an angle component [°] cleanly without trailing noise or `-0`. */
export function formatPoseDegrees(valueDeg: number, decimals = 2): string {
  if (!Number.isFinite(valueDeg)) return "–";
  const cleaned = cleanZero(valueDeg);
  if (cleaned === 0) return "0";
  const fixed = cleaned.toFixed(decimals);
  return fixed.replace(/\.?0+$/, "") || "0";
}

/** Format any pose field value with its SI unit (`"0.4 m"` or `"90 °"`). */
export function formatPoseFieldWithUnit(field: PoseFieldKey, value: number): string {
  if (field === "x" || field === "y" || field === "z") {
    return `${formatPoseMeters(value)} ${POSITION_UNIT}`;
  }
  return `${formatPoseDegrees(value)} ${ROTATION_UNIT}`;
}

/** Parse a user numeric text string, rejecting blank/NaN/Infinity/non-numeric strings. */
export function parseNumericFieldText(
  rawText: string,
  field: PoseFieldKey,
): { readonly valid: true; readonly value: number } | { readonly valid: false; readonly issue: PoseValidationIssue } {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return {
      valid: false,
      issue: {
        code: "invalid_number",
        field,
        messageKo: `${POSE_FIELD_LABELS_KO[field]} 값을 입력하세요. 값을 저장하지 않았습니다.`,
      },
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      issue: {
        code: "invalid_number",
        field,
        messageKo: `${POSE_FIELD_LABELS_KO[field]} 값은 유한한 숫자여야 합니다. 값을 저장하지 않았습니다.`,
      },
    };
  }
  return { valid: true, value: cleanZero(parsed) };
}

// ---------------------------------------------------------------------------
// 4. Snap-Joined DOF Constraint Analysis (DoD 1 & SC-15 S12c)
// ---------------------------------------------------------------------------

function matchWorldRotationAxis(unitAxis: Vec3): PoseRotationAxis | null {
  if (Math.abs(unitAxis.x) >= WORLD_AXIS_ALIGN_COS) return "roll";
  if (Math.abs(unitAxis.y) >= WORLD_AXIS_ALIGN_COS) return "pitch";
  if (Math.abs(unitAxis.z) >= WORLD_AXIS_ALIGN_COS) return "yaw";
  return null;
}

function resolveJointWorldAxis(params: {
  readonly project: Project;
  readonly joint: Joint;
  readonly instanceId: string;
}): {
  readonly worldAxis: Vec3 | null;
  readonly partnerName: string;
  readonly partnerSnapId: string;
} {
  const partsById = new Map<string, PartDef>(
    (params.project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const instsById = new Map<string, Instance>(
    (params.project.design?.instances ?? []).map((i) => [i.id, i]),
  );

  const isSideA = params.joint.a.instance === params.instanceId;
  const partnerSide = isSideA ? params.joint.b : params.joint.a;
  const partnerInst = instsById.get(partnerSide.instance);
  const partnerPart = partnerInst ? partsById.get(partnerInst.part) : undefined;
  const partnerName = partnerPart?.name ?? partnerSide.instance;

  const instA = instsById.get(params.joint.a.instance);
  const partA = instA ? partsById.get(instA.part) : undefined;
  const snapA = partA?.snap_points?.find((s) => s.id === params.joint.a.snap_point);
  if (!instA || !partA || !snapA) {
    return { worldAxis: null, partnerName, partnerSnapId: partnerSide.snap_point };
  }

  const snapFrameA = evaluateWorldSnapFrame({
    instanceId: instA.id,
    part: partA,
    snap: snapA,
    position: instA.pose.position,
    orientation: instA.pose.orientation,
    instanceParameters: instA.parameters,
  });

  if (params.joint.kind === "fixed") {
    return {
      worldAxis: snapFrameA.axisZ,
      partnerName,
      partnerSnapId: partnerSide.snap_point,
    };
  }

  const localAxis: Vec3 = params.joint.axis
    ? normalize3({ x: params.joint.axis.x, y: params.joint.axis.y, z: params.joint.axis.z })
    : { x: 0, y: 0, z: 1 };
  const worldAxis =
    length3(localAxis) > 1e-9
      ? normalize3(rotateVec3ByQuat(localAxis, snapFrameA.worldOrientation))
      : snapFrameA.axisZ;

  return {
    worldAxis,
    partnerName,
    partnerSnapId: partnerSide.snap_point,
  };
}

/**
 * Determine which of the 6 pose DOFs `(x, y, z, roll, pitch, yaw)` are editable vs locked
 * for `instanceId` given the project's existing snap `Joint`s (DoD 1, SC-15 S12c).
 *
 * Rules matching `kinetra_core.validator._snap_findings` and SC-15 S12c:
 * - Free (0 joints): all 6 DOFs editable.
 * - Single joint (`fixed` or `hinge`):
 *   - Translation `(x, y, z)` is locked (`"스냅 결합으로 고정"`), because moving the part's
 *     snap point breaks coincidence in `validator._snap_findings`.
 *   - Rotation about the snap/hinge axis is allowed (`allowsSnapAxisRotation = true`):
 *     if the axis aligns with world X/Y/Z, that rotation field (`roll`/`pitch`/`yaw`) is
 *     editable while the other two rotation fields are locked.
 * - Single joint (`slider`):
 *   - Core `validator._snap_findings` enforces snap-point coincidence at stored initial pose
 *     (`gap <= 1e-6 m`), so position & rotation remain locked on the stored pose unless
 *     re-snapped; `allowsSnapAxisRotation = false`.
 * - Multiple joints (`>= 2`):
 *   - Over-constrained by multiple snap points: all 6 DOFs locked (`"복수 스냅 결합으로 고정"`).
 */
export function computeInstancePoseDofProfile(
  project: Project,
  instanceId: string,
): InstancePoseDofProfile {
  const instances = project.design?.instances ?? [];
  const inst = instances.find((i) => i.id === instanceId);
  const storedBadge: ValueBadgeKind = inst?.pose.badge ?? "declared";

  const connectedJoints = (project.design?.joints ?? []).filter(
    (j) => j.a.instance === instanceId || j.b.instance === instanceId,
  );

  if (connectedJoints.length === 0) {
    const fields = {} as Record<PoseFieldKey, PoseDofConstraint>;
    for (const key of POSE_FIELD_KEYS) {
      fields[key] = {
        field: key,
        labelKo: POSE_FIELD_LABELS_KO[key],
        unit: POSE_FIELD_UNITS[key],
        status: "editable",
        lockReasonKo: null,
      };
    }
    return {
      instanceId,
      isSnapJoined: false,
      connectedJointIds: [],
      attachmentSummaryKo: null,
      freeWorldAxis: null,
      singleJointKind: null,
      allowsSnapAxisRotation: false,
      fields,
      editableFields: [...POSE_FIELD_KEYS],
      lockedFields: [],
      lockedValuesBadge: storedBadge,
    };
  }

  const connectedJointIds = connectedJoints.map((j) => j.id);

  if (connectedJoints.length > 1) {
    const fields = {} as Record<PoseFieldKey, PoseDofConstraint>;
    for (const key of POSE_FIELD_KEYS) {
      fields[key] = {
        field: key,
        labelKo: POSE_FIELD_LABELS_KO[key],
        unit: POSE_FIELD_UNITS[key],
        status: "locked",
        lockReasonKo: POSE_LOCKED_BY_MULTI_SNAP_LABEL,
      };
    }
    return {
      instanceId,
      isSnapJoined: true,
      connectedJointIds,
      attachmentSummaryKo: `${connectedJoints.length}개 스냅에 결합됨`,
      freeWorldAxis: null,
      singleJointKind: null,
      allowsSnapAxisRotation: false,
      fields,
      editableFields: [],
      lockedFields: [...POSE_FIELD_KEYS],
      lockedValuesBadge: "sim",
    };
  }

  const joint = connectedJoints[0]!;
  const resolved = resolveJointWorldAxis({ project, joint, instanceId });
  const allowsSnapAxisRotation = joint.kind === "fixed" || joint.kind === "hinge";
  const alignedRotAxis =
    allowsSnapAxisRotation && resolved.worldAxis
      ? matchWorldRotationAxis(resolved.worldAxis)
      : null;

  const fields = {} as Record<PoseFieldKey, PoseDofConstraint>;
  const editableFields: PoseFieldKey[] = [];
  const lockedFields: PoseFieldKey[] = [];

  for (const key of POSE_FIELD_KEYS) {
    const isEditable = alignedRotAxis !== null && key === alignedRotAxis;
    fields[key] = {
      field: key,
      labelKo: POSE_FIELD_LABELS_KO[key],
      unit: POSE_FIELD_UNITS[key],
      status: isEditable ? "editable" : "locked",
      lockReasonKo: isEditable ? null : POSE_LOCKED_BY_SNAP_LABEL,
    };
    if (isEditable) {
      editableFields.push(key);
    } else {
      lockedFields.push(key);
    }
  }

  return {
    instanceId,
    isSnapJoined: true,
    connectedJointIds,
    attachmentSummaryKo: `${resolved.partnerName} ${resolved.partnerSnapId} 스냅에 결합`,
    freeWorldAxis: resolved.worldAxis,
    singleJointKind: joint.kind,
    allowsSnapAxisRotation,
    fields,
    editableFields,
    lockedFields,
    lockedValuesBadge: "sim",
  };
}

/**
 * Rotate a single-joint-attached instance around its snap point along its allowed world axis
 * so the mated snap point remains stationary in world space (`gap = 0 m`).
 */
export function computeSnapAxisRotatedPose(params: {
  readonly project: Project;
  readonly instanceId: string;
  readonly deltaAngleDeg: number;
}): { readonly position: WorldPosition; readonly orientation: Quaternion } | null {
  const instances = params.project.design?.instances ?? [];
  const parts = params.project.design?.parts ?? [];
  const inst = instances.find((i) => i.id === params.instanceId);
  if (!inst) return null;

  const profile = computeInstancePoseDofProfile(params.project, params.instanceId);
  if (!profile.allowsSnapAxisRotation || !profile.freeWorldAxis || profile.connectedJointIds.length !== 1) {
    return null;
  }

  const joint = (params.project.design?.joints ?? []).find(
    (j) => j.id === profile.connectedJointIds[0],
  );
  if (!joint) return null;

  const part = parts.find((p) => p.id === inst.part);
  if (!part) return null;

  const ownSide = joint.a.instance === inst.id ? joint.a : joint.b;
  const ownSnap = (part.snap_points ?? []).find((s) => s.id === ownSide.snap_point);
  if (!ownSnap) return null;

  const snapFrame = evaluateWorldSnapFrame({
    instanceId: inst.id,
    part,
    snap: ownSnap,
    position: inst.pose.position,
    orientation: inst.pose.orientation,
    instanceParameters: inst.parameters,
  });

  const deltaQuat = quatFromAxisAngle(profile.freeWorldAxis, degToRad(params.deltaAngleDeg));
  const offset = sub3(inst.pose.position, snapFrame.worldPosition);
  const rotatedOffset = rotateVec3ByQuat(offset, deltaQuat);

  return {
    position: cleanVec3(add3(snapFrame.worldPosition, rotatedOffset)),
    orientation: cleanQuat(multiplyQuat(deltaQuat, normalizeQuat(inst.pose.orientation))),
  };
}

// ---------------------------------------------------------------------------
// 5. Overlap, Ground, Terrain Prop & Snap Coincidence Validation (DoD 2)
// ---------------------------------------------------------------------------

function buildTerrainPropBoxBody(prop: StepProp): ConvexBody {
  const c = Math.cos(prop.placement.yaw);
  const s = Math.sin(prop.placement.yaw);
  const axes: readonly [Vec3, Vec3, Vec3] = [
    { x: c, y: s, z: 0 },
    { x: -s, y: c, z: 0 },
    { x: 0, y: 0, z: 1 },
  ];
  const hx = prop.length.value * 0.5;
  const hy = prop.width.value * 0.5;
  const hz = prop.height.value * 0.5;
  return {
    kind: "box",
    center: { x: prop.placement.x, y: prop.placement.y, z: hz },
    axes,
    half: { x: hx, y: hy, z: hz },
    boundingRadius: Math.hypot(hx, hy, hz),
  };
}

/**
 * Check whether a convex body penetrates a ramp wedge prop (`world.py`: rises along local +x
 * from `z = 0` at `x = -L/2` to `z = L * tan(incline)` at `x = +L/2`).
 */
function bodyOverlapsRampProp(body: ConvexBody, prop: RampProp, tol: number): boolean {
  const c = Math.cos(prop.placement.yaw);
  const s = Math.sin(prop.placement.yaw);
  const ax: Vec3 = { x: c, y: s, z: 0 };
  const ay: Vec3 = { x: -s, y: c, z: 0 };
  const az: Vec3 = { x: 0, y: 0, z: 1 };

  const halfL = prop.length.value * 0.5;
  const halfW = prop.width.value * 0.5;
  const rise = prop.length.value * Math.tan(prop.incline.value);

  // Transform body center into ramp-local coordinates for fast bounding-box rejection,
  // then check exact separating planes of the triangular prism (5 faces).
  const relCenter = sub3(body.center, { x: prop.placement.x, y: prop.placement.y, z: 0 });
  const cx = dot3(relCenter, ax);
  const cy = dot3(relCenter, ay);
  const cz = dot3(relCenter, az);

  // Compute body extent along any unit world direction `n`.
  const bodyExtent = (n: Vec3): number => {
    if (body.kind === "box") {
      return (
        body.half.x * Math.abs(dot3(body.axes[0], n)) +
        body.half.y * Math.abs(dot3(body.axes[1], n)) +
        body.half.z * Math.abs(dot3(body.axes[2], n))
      );
    }
    if (body.kind === "cylinder") {
      const axis = body.axes[2];
      const axial = dot3(axis, n);
      const radial = sub3(n, scale3(axis, axial));
      return body.half.z * Math.abs(axial) + body.half.x * length3(radial);
    }
    return body.half.x;
  };

  // Plane 1 & 2: ±Y side faces (|y| <= halfW)
  const extY = bodyExtent(ay);
  if (cy - extY >= halfW - tol || cy + extY <= -halfW + tol) return false;

  // Plane 3: back face at x = +halfL (normal +ax) and front edge at x = -halfL (normal -ax)
  const extX = bodyExtent(ax);
  if (cx - extX >= halfL - tol || cx + extX <= -halfL + tol) return false;

  // Plane 4: bottom face at z = 0 (normal -az) and top bound z = rise
  const extZ = bodyExtent(az);
  if (cz + extZ <= tol || cz - extZ >= rise - tol) return false;

  // Plane 5: sloped top face passing through (-halfL, 0, 0) and (+halfL, 0, rise).
  // Outward unit normal in ramp-local frame: (-sin(incline), 0, cos(incline)).
  const sinInc = Math.sin(prop.incline.value);
  const cosInc = Math.cos(prop.incline.value);
  const slopeNormalWorld = normalize3(add3(scale3(ax, -sinInc), scale3(az, cosInc)));
  const signedDistCenter = -(cx + halfL) * sinInc + cz * cosInc;
  const extSlope = bodyExtent(slopeNormalWorld);
  if (signedDistCenter - extSlope >= -tol) return false;

  return true;
}

function doesTerrainPropOverlap(
  bodies: readonly ConvexBody[],
  prop: TerrainProp,
  tol: number,
): boolean {
  if (prop.kind === "step") {
    const stepBody = buildTerrainPropBoxBody(prop);
    return bodies.some((b) => !areBodiesSeparated(b, stepBody, tol));
  }
  return bodies.some((b) => bodyOverlapsRampProp(b, prop, tol));
}

function partDisplayName(project: Project, instance: Instance): string {
  const part = (project.design?.parts ?? []).find((p) => p.id === instance.part);
  return part?.name ?? instance.id;
}

/**
 * Validate a candidate pose `(position, orientation)` for `instanceId` inside `project`
 * without mutating `project` (D1).
 *
 * Mirrors `kinetra_core.validator._body_findings` and `_snap_findings` so overlapping,
 * underground, or joint-breaking numeric inputs are rejected immediately with Korean
 * field-level messages (DoD 2, SC-15 S12d).
 */
export function validateCandidatePose(params: {
  readonly project: Project;
  readonly instanceId: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly editedField?: PoseFieldKey | null;
  readonly options?: PoseValidationOptions;
}): PoseValidationResult {
  const tol = params.options?.placementToleranceM ?? DEFAULT_SNAP_MATCH_CONFIG.placementToleranceM;
  const groundZM = params.options?.groundZM ?? DEFAULT_SNAP_MATCH_CONFIG.groundZM;
  const checkOverlap = params.options?.checkOverlap ?? true;
  const checkGround = params.options?.checkGround ?? true;
  const checkConnectedSnaps = params.options?.checkConnectedSnaps ?? true;
  const excluded = new Set(params.options?.excludedInstanceIds ?? []);

  const issues: PoseValidationIssue[] = [];
  const fieldErrors: Partial<Record<PoseFieldKey, string>> = {};

  const recordIssue = (issue: PoseValidationIssue): void => {
    issues.push(issue);
    if (issue.field && !(issue.field in fieldErrors)) {
      fieldErrors[issue.field] = issue.messageKo;
    }
  };

  const instances = params.project.design?.instances ?? [];
  const parts = params.project.design?.parts ?? [];
  const partById = new Map<string, PartDef>(parts.map((p) => [p.id, p]));
  const targetInstance = instances.find((i) => i.id === params.instanceId);

  if (!targetInstance) {
    recordIssue({
      code: "instance_not_found",
      field: params.editedField ?? null,
      messageKo: `선택한 부품('${params.instanceId}')을 프로젝트에서 찾을 수 없습니다.`,
    });
    return { valid: false, issues, primaryIssue: issues[0] ?? null, fieldErrors };
  }

  // 1. Finite numeric check on position & orientation
  for (const axis of POSE_POSITION_AXES) {
    if (!Number.isFinite(params.position[axis])) {
      recordIssue({
        code: "invalid_number",
        field: axis,
        messageKo: `${POSE_FIELD_LABELS_KO[axis]} 값은 유한한 숫자여야 합니다. 값을 저장하지 않았습니다.`,
      });
    }
  }
  const qLen = Math.hypot(
    params.orientation.x,
    params.orientation.y,
    params.orientation.z,
    params.orientation.w,
  );
  if (
    !Number.isFinite(params.orientation.x) ||
    !Number.isFinite(params.orientation.y) ||
    !Number.isFinite(params.orientation.z) ||
    !Number.isFinite(params.orientation.w) ||
    qLen <= 1e-12
  ) {
    recordIssue({
      code: "invalid_number",
      field: params.editedField ?? "yaw",
      messageKo: "회전 자세 값이 유효하지 않습니다. 값을 저장하지 않았습니다.",
    });
  }

  if (issues.length > 0) {
    return { valid: false, issues, primaryIssue: issues[0] ?? null, fieldErrors };
  }

  const candidatePos = cleanVec3(params.position);
  const candidateQuat = cleanQuat(params.orientation);
  const targetPart = partById.get(targetInstance.part);

  // 2. Check snap coincidence for existing joints connected to this instance
  if (checkConnectedSnaps && targetPart) {
    const instById = new Map<string, Instance>(instances.map((i) => [i.id, i]));
    for (const joint of params.project.design?.joints ?? []) {
      const touchesA = joint.a.instance === targetInstance.id;
      const touchesB = joint.b.instance === targetInstance.id;
      if (!touchesA && !touchesB) continue;

      const instA = instById.get(joint.a.instance);
      const instB = instById.get(joint.b.instance);
      if (!instA || !instB) continue;
      const partA = partById.get(instA.part);
      const partB = partById.get(instB.part);
      if (!partA || !partB) continue;

      const snapA = (partA.snap_points ?? []).find((s) => s.id === joint.a.snap_point);
      const snapB = (partB.snap_points ?? []).find((s) => s.id === joint.b.snap_point);
      if (!snapA || !snapB) continue;

      const frameA = evaluateWorldSnapFrame({
        instanceId: instA.id,
        part: partA,
        snap: snapA,
        position: touchesA ? candidatePos : instA.pose.position,
        orientation: touchesA ? candidateQuat : instA.pose.orientation,
        instanceParameters: instA.parameters,
      });
      const frameB = evaluateWorldSnapFrame({
        instanceId: instB.id,
        part: partB,
        snap: snapB,
        position: touchesB ? candidatePos : instB.pose.position,
        orientation: touchesB ? candidateQuat : instB.pose.orientation,
        instanceParameters: instB.parameters,
      });

      const gap = distance3(frameA.worldPosition, frameB.worldPosition);
      if (gap > tol) {
        recordIssue({
          code: "snap_separated",
          field: params.editedField ?? "x",
          brokenJointId: joint.id,
          measuredM: gap,
          toleranceM: tol,
          messageKo: `스냅 결합('${joint.id}')이 ${formatMetresKo(gap)} 벌어져 값을 저장하지 않았습니다.`,
        });
      }
    }
  }

  // 3. Build collision bodies at candidate pose for ground & overlap checks
  const candidateBodies = buildInstanceWorldBodies(targetPart, targetInstance, {
    position: candidatePos,
    orientation: candidateQuat,
  });

  if (candidateBodies.length > 0) {
    if (checkGround) {
      const minZ = lowestWorldZ(candidateBodies);
      if (minZ !== null && minZ < groundZM - tol) {
        const penetration = groundZM - minZ;
        recordIssue({
          code: "below_ground",
          field: params.editedField ?? "z",
          measuredM: penetration,
          toleranceM: tol,
          messageKo: `지면(z = ${formatPoseMeters(groundZM)} m) 아래로 ${formatMetresKo(penetration)} 파고들어 값을 저장하지 않았습니다.`,
        });
      }
    }

    if (checkOverlap) {
      // Pairwise instance overlap check
      for (const other of instances) {
        if (other.id === targetInstance.id || excluded.has(other.id)) continue;
        const otherPart = partById.get(other.part);
        const otherBodies = buildInstanceWorldBodies(otherPart, other);
        if (otherBodies.length === 0) continue;

        if (doBodySetsOverlap(candidateBodies, otherBodies, tol)) {
          const otherLabel = partDisplayName(params.project, other);
          recordIssue({
            code: "overlap_instance",
            field: params.editedField ?? "x",
            collidingInstanceId: other.id,
            toleranceM: tol,
            messageKo: `${otherLabel}('${other.id}')과(와) 겹쳐 값을 저장하지 않았습니다.`,
          });
        }
      }

      // Terrain prop overlap check
      for (const prop of params.project.world?.terrain_props ?? []) {
        if (doesTerrainPropOverlap(candidateBodies, prop, tol)) {
          recordIssue({
            code: "overlap_terrain_prop",
            field: params.editedField ?? "z",
            collidingPropId: prop.id,
            toleranceM: tol,
            messageKo: `지형 소품('${prop.id}')과(와) 겹쳐 값을 저장하지 않았습니다.`,
          });
        }
      }
    }
  }

  return {
    valid: issues.length === 0,
    issues,
    primaryIssue: issues[0] ?? null,
    fieldErrors,
  };
}

// ---------------------------------------------------------------------------
// 6. Pure Command & Verdict Invalidation Helpers
// ---------------------------------------------------------------------------

/**
 * Create V5 `"declared"` provenance for numeric pose edits (always `"declared"`, never `"sim"` or `"cite"`).
 */
export function createDeclaredPoseInputProvenance(options: {
  readonly ref?: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
} = {}): PoseProvenanceOptions {
  const source: Source = {
    ref: options.ref ?? POSE_INPUT_SOURCE_REF,
  };
  if (options.declaredBy !== undefined) {
    source.declared_by = options.declaredBy;
  }
  if (options.declaredAt !== undefined) {
    source.declared_at = options.declaredAt;
  }
  return {
    badge: "declared",
    source,
    declaredBy: options.declaredBy,
    declaredAt: options.declaredAt,
  };
}

/**
 * Compute updated verdict status after a committed design pose edit (`client-adapter.md` D5).
 * A `"valid"` verdict becomes `"invalid"` with `reason: "design_changed"`; `"none"` stays `"none"`.
 */
export function invalidateVerdictOnPoseChange(current: VerdictState): PoseVerdictStatus {
  if (current === "valid" || current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: POSE_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: "none",
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

export function createPoseVerdictStatus(current: VerdictState): PoseVerdictStatus {
  if (current === "invalid") {
    return {
      verdictState: "invalid",
      verdictInvalidated: true,
      invalidationReason: "design_changed",
      invalidationLabelKo: POSE_VERDICT_INVALIDATED_LABEL,
    };
  }
  return {
    verdictState: current,
    verdictInvalidated: false,
    invalidationReason: null,
    invalidationLabelKo: null,
  };
}

function posesDiffer(a: Pick<Pose, "position" | "orientation">, b: Pick<Pose, "position" | "orientation">): boolean {
  if (distance3(a.position, b.position) > POSE_POSITION_EPSILON_M) return true;
  if (quatAngleBetween(a.orientation, b.orientation) > POSE_ANGLE_EPSILON_RAD) return true;
  return false;
}

/**
 * Stateless single-shot planner: validates a candidate numeric pose edit against DOF locks,
 * overlap, ground clearance, and snap coincidence, and emits the exact same `MoveInstance`
 * command + `Publish` envelope as the 3D gizmo when valid.
 */
export function planNumericPoseEdit(params: {
  readonly project: Project;
  readonly instanceId: string;
  readonly patch: Partial<Record<PoseFieldKey, number>>;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly provenance?: {
    readonly ref?: string;
    readonly declaredBy?: string;
    readonly declaredAt?: string;
  };
  readonly currentVerdict?: VerdictState;
  readonly validationOptions?: PoseValidationOptions;
}): PoseEditCommitResult {
  const currentVerdict = params.currentVerdict ?? "none";
  const unchangedVerdict = createPoseVerdictStatus(currentVerdict);

  const instance = (params.project.design?.instances ?? []).find(
    (i) => i.id === params.instanceId,
  );
  if (!instance) {
    const issue: PoseValidationIssue = {
      code: "instance_not_found",
      field: null,
      messageKo: `선택한 부품('${params.instanceId}')을 프로젝트에서 찾을 수 없습니다.`,
    };
    return {
      accepted: false,
      changed: false,
      instanceId: params.instanceId,
      previousPose: null,
      nextPose: null,
      validation: { valid: false, issues: [issue], primaryIssue: issue, fieldErrors: {} },
      command: null,
      publish: null,
      verdict: unchangedVerdict,
      changeNotice: null,
    };
  }

  const beforeNumeric = poseToNumericPose(instance.pose);
  const dofProfile = computeInstancePoseDofProfile(params.project, params.instanceId);

  const patchKeys = (Object.keys(params.patch) as PoseFieldKey[]).filter(
    (k) => params.patch[k] !== undefined,
  );
  const primaryField: PoseFieldKey | null = patchKeys.length === 1 ? patchKeys[0]! : (patchKeys[0] ?? null);

  // 1. Reject edits to locked DOFs or non-finite patch values
  const preIssues: PoseValidationIssue[] = [];
  const preFieldErrors: Partial<Record<PoseFieldKey, string>> = {};
  for (const key of patchKeys) {
    const rawVal = params.patch[key]!;
    if (!Number.isFinite(rawVal)) {
      const issue: PoseValidationIssue = {
        code: "invalid_number",
        field: key,
        messageKo: `${POSE_FIELD_LABELS_KO[key]} 값은 유한한 숫자여야 합니다. 값을 저장하지 않았습니다.`,
      };
      preIssues.push(issue);
      preFieldErrors[key] = issue.messageKo;
      continue;
    }
    const constraint = dofProfile.fields[key];
    if (constraint.status === "locked") {
      const reason = constraint.lockReasonKo ?? POSE_LOCKED_BY_SNAP_LABEL;
      const issue: PoseValidationIssue = {
        code: "locked_dof",
        field: key,
        messageKo: `${POSE_FIELD_LABELS_KO[key]} 항목은 ${reason} 상태라 고칠 수 없습니다.`,
      };
      preIssues.push(issue);
      preFieldErrors[key] = issue.messageKo;
    }
  }

  if (preIssues.length > 0) {
    return {
      accepted: false,
      changed: false,
      instanceId: params.instanceId,
      previousPose: beforeNumeric,
      nextPose: null,
      validation: {
        valid: false,
        issues: preIssues,
        primaryIssue: preIssues[0] ?? null,
        fieldErrors: preFieldErrors,
      },
      command: null,
      publish: null,
      verdict: unchangedVerdict,
      changeNotice: null,
    };
  }

  // 2. Compute candidate position and orientation
  let candidatePos: WorldPosition = {
    x: params.patch.x ?? beforeNumeric.position.x,
    y: params.patch.y ?? beforeNumeric.position.y,
    z: params.patch.z ?? beforeNumeric.position.z,
  };
  let candidateQuat: Quaternion;

  const hasRotationEdit =
    params.patch.roll !== undefined ||
    params.patch.pitch !== undefined ||
    params.patch.yaw !== undefined;

  if (dofProfile.isSnapJoined && dofProfile.allowsSnapAxisRotation && hasRotationEdit && patchKeys.length === 1) {
    // Rotate about the mated snap point so the snap point stays stationary (`gap = 0 m`).
    const rotField = patchKeys[0] as PoseRotationAxis;
    const beforeDeg = beforeNumeric.rotationDeg[rotField];
    const targetDeg = params.patch[rotField]!;
    const axisComponent =
      rotField === "roll"
        ? (dofProfile.freeWorldAxis?.x ?? 1)
        : rotField === "pitch"
          ? (dofProfile.freeWorldAxis?.y ?? 1)
          : (dofProfile.freeWorldAxis?.z ?? 1);
    const signedDeltaDeg = (axisComponent >= 0 ? 1 : -1) * wrapAngleDeg(targetDeg - beforeDeg);
    const rotated = computeSnapAxisRotatedPose({
      project: params.project,
      instanceId: params.instanceId,
      deltaAngleDeg: signedDeltaDeg,
    });
    if (rotated) {
      candidatePos = rotated.position;
      candidateQuat = rotated.orientation;
    } else {
      candidateQuat = eulerDegToQuaternion({
        roll: params.patch.roll ?? beforeNumeric.rotationDeg.roll,
        pitch: params.patch.pitch ?? beforeNumeric.rotationDeg.pitch,
        yaw: params.patch.yaw ?? beforeNumeric.rotationDeg.yaw,
      });
    }
  } else if (hasRotationEdit) {
    candidateQuat = eulerDegToQuaternion({
      roll: params.patch.roll ?? beforeNumeric.rotationDeg.roll,
      pitch: params.patch.pitch ?? beforeNumeric.rotationDeg.pitch,
      yaw: params.patch.yaw ?? beforeNumeric.rotationDeg.yaw,
    });
  } else {
    candidateQuat = beforeNumeric.orientation;
  }

  candidatePos = cleanVec3(candidatePos);
  candidateQuat = cleanQuat(candidateQuat);
  const nextNumeric = poseToNumericPose({ position: candidatePos, orientation: candidateQuat });

  // 3. No-op check: if neither position nor orientation moved beyond epsilon, emit nothing
  if (!posesDiffer(instance.pose, { position: candidatePos, orientation: candidateQuat })) {
    return {
      accepted: true,
      changed: false,
      instanceId: params.instanceId,
      previousPose: beforeNumeric,
      nextPose: beforeNumeric,
      validation: { valid: true, issues: [], primaryIssue: null, fieldErrors: {} },
      command: null,
      publish: null,
      verdict: unchangedVerdict,
      changeNotice: null,
    };
  }

  // 4. Overlap, ground, terrain prop & snap coincidence validation
  const validation = validateCandidatePose({
    project: params.project,
    instanceId: params.instanceId,
    position: candidatePos,
    orientation: candidateQuat,
    editedField: primaryField,
    options: params.validationOptions,
  });

  if (!validation.valid) {
    return {
      accepted: false,
      changed: false,
      instanceId: params.instanceId,
      previousPose: beforeNumeric,
      nextPose: null,
      validation,
      command: null,
      publish: null,
      verdict: unchangedVerdict,
      changeNotice: null,
    };
  }

  // 5. Build MoveInstance command with V5 "declared" badge + wire Publish envelope
  const provenance = createDeclaredPoseInputProvenance(params.provenance);
  const command = buildMoveInstanceCommand({
    id: params.instanceId,
    position: candidatePos,
    orientation: candidateQuat,
    provenance,
  });
  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  // 6. Build SC-15 S12d change notice & invalidate active verdict
  const noticeField: PoseFieldKey | "pose" = patchKeys.length === 1 ? patchKeys[0]! : "pose";
  const previousText =
    noticeField === "pose"
      ? `(${formatPoseMeters(beforeNumeric.position.x)}, ${formatPoseMeters(beforeNumeric.position.y)}, ${formatPoseMeters(beforeNumeric.position.z)}) m`
      : formatPoseFieldWithUnit(
          noticeField,
          noticeField === "x" || noticeField === "y" || noticeField === "z"
            ? beforeNumeric.position[noticeField]
            : beforeNumeric.rotationDeg[noticeField],
        );
  const nextText =
    noticeField === "pose"
      ? `(${formatPoseMeters(nextNumeric.position.x)}, ${formatPoseMeters(nextNumeric.position.y)}, ${formatPoseMeters(nextNumeric.position.z)}) m`
      : formatPoseFieldWithUnit(
          noticeField,
          noticeField === "x" || noticeField === "y" || noticeField === "z"
            ? nextNumeric.position[noticeField]
            : nextNumeric.rotationDeg[noticeField],
        );

  const changeNotice: PoseChangeNotice = {
    field: noticeField,
    labelKo: noticeField === "pose" ? "자세" : POSE_FIELD_LABELS_KO[noticeField],
    previousText,
    nextText,
    commandId: params.commandId,
    canUndo: true,
  };

  return {
    accepted: true,
    changed: true,
    instanceId: params.instanceId,
    previousPose: beforeNumeric,
    nextPose: nextNumeric,
    validation,
    command,
    publish,
    verdict: invalidateVerdictOnPoseChange(currentVerdict),
    changeNotice,
  };
}

// ---------------------------------------------------------------------------
// 7. Stateful Transport-Agnostic Controller (SC-15 S12 Edit -> Commit -> Undo/Redo)
// ---------------------------------------------------------------------------

export interface PoseInputControllerOptions {
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: {
    readonly ref?: string;
    readonly declaredBy?: string;
    readonly declaredAt?: string;
  };
  readonly initialVerdict?: VerdictState;
  readonly validationOptions?: PoseValidationOptions;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onVerdictInvalidated?: (status: PoseVerdictStatus) => void;
}

/**
 * Stateful, transport-agnostic controller for inspector numeric pose editing (`B-10`, SC-15 S12).
 *
 * Lifecycle (matches SC-15 S12d):
 * 1. `beginFieldEdit(field, draftText)` — enters editing state without changing the badge or emitting commands.
 * 2. `updateFieldDraft(field, draftText)` — updates draft string; zero commands emitted.
 * 3. `cancelFieldEdit(field)` (`Esc`) — discards draft and clears inline error; zero commands emitted.
 * 4. `commitFieldEdit({ project, instanceId, field, baseRevision })` (`Enter`) — parses, checks DOF lock
 *    and overlap/ground/snap validation:
 *    - Invalid/overlapping: keeps draft + sets inline Korean error (`aria-invalid`), emits ZERO commands,
 *      does NOT mutate project or change stored pose.
 *    - Valid & changed: emits ONE `Publish` with `MoveInstance` (`badge: "declared"`), pushes undo entry,
 *      invalidates verdict (`valid -> invalid`), and records `이전 → 새 값` change notice.
 * 5. `undo()` / `redo()` — emits wire `Request` (`action: "undo" | "redo"`), returns restored
 *    `MoveInstance` command for deterministic replay, and updates undo/redo stacks.
 */
export class PoseInputController {
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PoseInputControllerOptions["provenance"];
  private readonly validationOptions?: PoseValidationOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onVerdictInvalidated?: (status: PoseVerdictStatus) => void;

  private drafts = new Map<PoseFieldKey, string>();
  private editingField: PoseFieldKey | null = null;
  private lastValidation: PoseValidationResult = {
    valid: true,
    issues: [],
    primaryIssue: null,
    fieldErrors: {},
  };
  private lastChange: PoseChangeNotice | null = null;
  private verdictStatus: PoseVerdictStatus;
  private undoStack: PoseHistoryEntry[] = [];
  private redoStack: PoseHistoryEntry[] = [];

  constructor(options: PoseInputControllerOptions = {}) {
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("pose");
    this.provenance = options.provenance;
    this.validationOptions = options.validationOptions;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onVerdictInvalidated = options.onVerdictInvalidated;
    this.verdictStatus = createPoseVerdictStatus(options.initialVerdict ?? "none");
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get verdict(): PoseVerdictStatus {
    return this.verdictStatus;
  }

  setVerdictState(next: VerdictState): void {
    this.verdictStatus = createPoseVerdictStatus(next);
  }

  /** Enter editing state for one field (`SC-15 S12d-1`: badge stays unchanged before commit). */
  beginFieldEdit(field: PoseFieldKey, initialDraft: string): void {
    this.editingField = field;
    this.drafts.set(field, initialDraft);
  }

  /** Update draft text while typing (emits zero commands). */
  updateFieldDraft(field: PoseFieldKey, draftText: string): void {
    this.editingField = field;
    this.drafts.set(field, draftText);
  }

  /** Cancel editing (`Esc`): discard unsaved draft and clear field errors (emits zero commands). */
  cancelFieldEdit(field?: PoseFieldKey): void {
    if (field !== undefined) {
      this.drafts.delete(field);
      if (this.editingField === field) {
        this.editingField = null;
      }
      if (this.lastValidation.fieldErrors[field]) {
        const remainingIssues = this.lastValidation.issues.filter((i) => i.field !== field);
        const remainingErrors: Partial<Record<PoseFieldKey, string>> = {};
        for (const [k, v] of Object.entries(this.lastValidation.fieldErrors)) {
          if (k !== field && v !== undefined) {
            remainingErrors[k as PoseFieldKey] = v;
          }
        }
        this.lastValidation = {
          valid: remainingIssues.length === 0,
          issues: remainingIssues,
          primaryIssue: remainingIssues[0] ?? null,
          fieldErrors: remainingErrors,
        };
      }
    } else {
      this.drafts.clear();
      this.editingField = null;
      this.lastValidation = { valid: true, issues: [], primaryIssue: null, fieldErrors: {} };
    }
  }

  /**
   * Commit a single field's numeric text (e.g. on `Enter` or blur).
   * If `rawText` is omitted, uses the field's current draft text.
   */
  commitFieldEdit(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly field: PoseFieldKey;
    readonly baseRevision: number;
    readonly rawText?: string;
    readonly validationOptions?: PoseValidationOptions;
  }): PoseEditCommitResult {
    const text = params.rawText ?? this.drafts.get(params.field) ?? "";
    this.drafts.set(params.field, text);

    const parsed = parseNumericFieldText(text, params.field);
    if (!parsed.valid) {
      const validation: PoseValidationResult = {
        valid: false,
        issues: [parsed.issue],
        primaryIssue: parsed.issue,
        fieldErrors: { [params.field]: parsed.issue.messageKo },
      };
      this.lastValidation = validation;
      return {
        accepted: false,
        changed: false,
        instanceId: params.instanceId,
        previousPose: null,
        nextPose: null,
        validation,
        command: null,
        publish: null,
        verdict: this.verdictStatus,
        changeNotice: null,
      };
    }

    return this.commitNumericPatch({
      project: params.project,
      instanceId: params.instanceId,
      patch: { [params.field]: parsed.value },
      baseRevision: params.baseRevision,
      validationOptions: params.validationOptions,
    });
  }

  /**
   * Commit a direct numeric pose patch (one or multiple fields in SI units).
   */
  commitNumericPatch(params: {
    readonly project: Project;
    readonly instanceId: string;
    readonly patch: Partial<Record<PoseFieldKey, number>>;
    readonly baseRevision: number;
    readonly validationOptions?: PoseValidationOptions;
  }): PoseEditCommitResult {
    const commandId = this.idGen.next("pose");
    const beforeInst = (params.project.design?.instances ?? []).find(
      (i) => i.id === params.instanceId,
    );

    const result = planNumericPoseEdit({
      project: params.project,
      instanceId: params.instanceId,
      patch: params.patch,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
      provenance: this.provenance,
      currentVerdict: this.verdictStatus.verdictState,
      validationOptions: params.validationOptions ?? this.validationOptions,
    });

    this.lastValidation = result.validation;

    if (!result.accepted) {
      return result;
    }

    // Clear drafts & editing state on accepted commit
    for (const key of Object.keys(params.patch) as PoseFieldKey[]) {
      this.drafts.delete(key);
      if (this.editingField === key) {
        this.editingField = null;
      }
    }

    if (result.changed && result.command && result.publish && beforeInst) {
      const entry: PoseHistoryEntry = {
        commandId,
        instanceId: params.instanceId,
        beforePose: beforeInst.pose,
        afterPose: result.command.pose,
        field: result.changeNotice?.field ?? "pose",
        previousText: result.changeNotice?.previousText ?? "",
        nextText: result.changeNotice?.nextText ?? "",
      };
      this.undoStack.push(entry);
      this.redoStack = [];
      this.lastChange = result.changeNotice;

      const prevVerdictState = this.verdictStatus.verdictState;
      this.verdictStatus = result.verdict;
      if (prevVerdictState === "valid" && this.verdictStatus.verdictInvalidated) {
        this.onVerdictInvalidated?.(this.verdictStatus);
      }

      this.onPublish?.(result.publish);
    }

    return result;
  }

  /**
   * Emit a wire `undo` `Request` (matching `GizmoController.requestUndo`) and pop the
   * latest committed pose edit so callers/harnesses can verify exact pose restoration.
   */
  undo(): PoseUndoRedoOutcome {
    const entry = this.undoStack.pop() ?? null;
    if (!entry) {
      return {
        performed: false,
        action: "undo",
        request: null,
        restoredCommand: null,
        entry: null,
        verdict: this.verdictStatus,
      };
    }

    this.redoStack.push(entry);
    this.drafts.clear();
    this.editingField = null;
    this.lastValidation = { valid: true, issues: [], primaryIssue: null, fieldErrors: {} };
    this.lastChange = null;

    const request = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    const restoredCommand: MoveInstance = {
      type: "move_instance",
      id: entry.instanceId,
      pose: entry.beforePose,
    };

    this.onRequest?.(request);
    return {
      performed: true,
      action: "undo",
      request,
      restoredCommand,
      entry,
      verdict: this.verdictStatus,
    };
  }

  /**
   * Emit a wire `redo` `Request` (matching `GizmoController.requestRedo`) and re-apply
   * the most recently undone pose edit.
   */
  redo(): PoseUndoRedoOutcome {
    const entry = this.redoStack.pop() ?? null;
    if (!entry) {
      return {
        performed: false,
        action: "redo",
        request: null,
        restoredCommand: null,
        entry: null,
        verdict: this.verdictStatus,
      };
    }

    this.undoStack.push(entry);
    this.drafts.clear();
    this.editingField = null;
    this.lastValidation = { valid: true, issues: [], primaryIssue: null, fieldErrors: {} };

    const request = buildUndoRedoRequest({
      id: this.idGen.next("redo"),
      action: "redo",
      origin: this.origin,
    });
    const restoredCommand: MoveInstance = {
      type: "move_instance",
      id: entry.instanceId,
      pose: entry.afterPose,
    };

    const prevVerdictState = this.verdictStatus.verdictState;
    this.verdictStatus = invalidateVerdictOnPoseChange(this.verdictStatus.verdictState);
    if (prevVerdictState === "valid" && this.verdictStatus.verdictInvalidated) {
      this.onVerdictInvalidated?.(this.verdictStatus);
    }

    this.onRequest?.(request);
    return {
      performed: true,
      action: "redo",
      request,
      restoredCommand,
      entry,
      verdict: this.verdictStatus,
    };
  }

  /**
   * Build the complete SC-15 S12 `PoseInspectorViewModel` for `instanceId` in `project`.
   */
  buildViewModel(project: Project, instanceId: string): PoseInspectorViewModel | null {
    const instance = (project.design?.instances ?? []).find((i) => i.id === instanceId);
    if (!instance) return null;
    const part = (project.design?.parts ?? []).find((p) => p.id === instance.part);

    const numericPose = poseToNumericPose(instance.pose);
    const dofProfile = computeInstancePoseDofProfile(project, instanceId);
    const storedBadge: Badge = instance.pose.badge;

    const fields: PoseNumericFieldViewModel[] = [];
    const fieldsByKey = {} as Record<PoseFieldKey, PoseNumericFieldViewModel>;

    for (const key of POSE_FIELD_KEYS) {
      const constraint = dofProfile.fields[key];
      const value =
        key === "x" || key === "y" || key === "z"
          ? numericPose.position[key]
          : numericPose.rotationDeg[key];
      const formattedValue =
        key === "x" || key === "y" || key === "z"
          ? formatPoseMeters(value)
          : formatPoseDegrees(value);
      const draftText = this.drafts.get(key) ?? formattedValue;
      const editable = constraint.status === "editable";
      const badge: ValueBadgeKind = editable ? storedBadge : dofProfile.lockedValuesBadge;

      const vm: PoseNumericFieldViewModel = {
        key,
        labelKo: constraint.labelKo,
        unit: constraint.unit,
        value,
        formattedValue,
        draftText,
        editable,
        lockReasonKo: constraint.lockReasonKo,
        isEditing: this.editingField === key,
        errorKo: this.lastValidation.fieldErrors[key] ?? null,
        badge,
      };
      fields.push(vm);
      fieldsByKey[key] = vm;
    }

    return {
      instanceId: instance.id,
      partId: instance.part,
      partName: part?.name ?? instance.part,
      frameLabelKo: POSE_WORLD_FRAME_LABEL,
      angleSnapNoteKo: POSE_ANGLE_SNAP_NOTE,
      pose: numericPose,
      badge: storedBadge,
      source: instance.pose.source,
      dofProfile,
      fields,
      fieldsByKey,
      lastChange: this.lastChange,
      validation: this.lastValidation,
      verdict: this.verdictStatus,
    };
  }
}

export { IDENTITY_QUAT, wrapAngleRad };
