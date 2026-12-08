import type { JointKind, PartRole, SnapPoint, SnapRef } from "@kinetra/schemas";

/**
 * Snap-point compatibility rules, facing conventions, tolerances, and Korean rejection reasons
 * for workbench assembly (`B-04b`, issue #108).
 *
 * Alignment with core & agent contracts:
 * - Mutual tag acceptance (`b.kind in a.accepts && a.kind in b.accepts`) mirrors
 *   `kinetra_core/validator.py` (`_snap_findings`).
 * - Facing modes (`opposed` / `aligned`) formalize the snap orientation rule referenced by
 *   `packages/engine/src/kinetra_engine/agent/edit_tools.py` (`#523` decision on #108).
 * - Every rejection carries both a machine-readable `SnapRejectionCode` and an explicit Korean
 *   sentence (`messageKo`) so callers never rely on color alone.
 */

export type SnapFacing = "opposed" | "aligned";
export type SnapFacingRule = SnapFacing | "either";

export type SnapRejectionCode =
  | "self_snap"
  | "missing_snap_point"
  | "snap_occupied"
  | "kind_incompatible"
  | "distance_exceeded"
  | "axis_misaligned"
  | "joint_kind_incompatible"
  | "closed_loop"
  | "overlap"
  | "below_ground";

export interface SnapRejection {
  readonly code: SnapRejectionCode;
  readonly messageKo: string;
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly measured?: number;
  readonly limit?: number;
  readonly unit?: "m" | "rad" | "deg";
  readonly blockingJointId?: string;
  readonly collidingInstanceId?: string;
}

export interface SnapMatchConfig {
  /** Maximum Euclidean distance [m] between snap points for magnetic capture (UI default: 0.15 m). */
  readonly captureRadiusM: number;
  /** Maximum distance [m] within which rejected pairs still produce rejection feedback (UI default: 0.25 m). */
  readonly feedbackRadiusM: number;
  /** Maximum angular error [rad] between incoming snap +Z and required mated +Z (UI default: 60 deg). */
  readonly maxAxisDeviationRad: number;
  /** Whether to quantize roll around the joining axis (default: true). */
  readonly quantizeRoll: boolean;
  /** Roll quantization step [rad] about the joining axis (UI default: 90 deg = pi/2 rad). */
  readonly rollStepRad: number;
  /** Numerical coincidence & clearance tolerance [m] matching `kinetra_core.validator.PLACEMENT_TOLERANCE`. */
  readonly placementToleranceM: number;
  /** Whether to verify that the snapped pose does not penetrate ground or other instances. */
  readonly checkOverlap: boolean;
  /** Ground plane elevation [m] in +Z up world frame (default: 0). */
  readonly groundZM: number;
}

/**
 * Default snap matching thresholds (value badge: `default`, UI/interaction tolerances — not physical claims).
 */
export const DEFAULT_SNAP_MATCH_CONFIG: SnapMatchConfig = Object.freeze({
  captureRadiusM: 0.15,
  feedbackRadiusM: 0.25,
  maxAxisDeviationRad: Math.PI / 3,
  quantizeRoll: true,
  rollStepRad: Math.PI / 2,
  placementToleranceM: 1e-6,
  checkOverlap: true,
  groundZM: 0,
});

/**
 * Snap kinds whose local +Z is an outward surface/end/edge normal and therefore mate face-to-face
 * (`opposed`: `dot(z_a, z_b) = -1`) so the two bodies meet flush instead of interpenetrating.
 */
export const OPPOSED_ONLY_SNAP_KINDS: Readonly<Record<string, true>> = Object.freeze({
  face: true,
  surface: true,
  end: true,
  edge: true,
  payload_base: true,
  payload_seat: true,
  terminal: true,
  feed: true,
});

/**
 * Snap kinds representing co-axial mounts/shafts/springs where either `opposed` or `aligned`
 * +Z alignment can be valid depending on part orientation (e.g. `wheel.mount` opposed to `shell.axle-*`
 * vs `wheel.hub` aligned with `drive-chassis.axle-*` hinge axis).
 */
export const AXIAL_FLEXIBLE_SNAP_KINDS: Readonly<Record<string, true>> = Object.freeze({
  shaft: true,
  axle_mount: true,
  motor_mount: true,
  spring_end: true,
});

/**
 * Determine the canonical facing rule for a pair of snap point kinds (`B-04b` facing rule).
 */
export function resolveSnapFacingRule(
  movingKind: string,
  targetKind: string,
  override?: SnapFacingRule,
): SnapFacingRule {
  if (override !== undefined) return override;
  if (AXIAL_FLEXIBLE_SNAP_KINDS[movingKind] || AXIAL_FLEXIBLE_SNAP_KINDS[targetKind]) {
    return "either";
  }
  if (OPPOSED_ONLY_SNAP_KINDS[movingKind] || OPPOSED_ONLY_SNAP_KINDS[targetKind]) {
    return "opposed";
  }
  return "opposed";
}

/**
 * Suggest a default `JointKind` for a compatible snap pair based on snap kinds and part roles.
 */
export function suggestJointKindForSnapPair(params: {
  readonly movingKind: string;
  readonly targetKind: string;
  readonly movingRole?: PartRole | null;
  readonly targetRole?: PartRole | null;
}): JointKind {
  // Separators strictly require fixed joints (`kinetra_core/designspec.py`).
  if (params.movingRole === "separator" || params.targetRole === "separator") {
    return "fixed";
  }
  if (
    (params.movingKind === "shaft" &&
      (params.targetKind === "axle_mount" || params.targetKind === "shaft")) ||
    (params.targetKind === "shaft" && params.movingKind === "axle_mount")
  ) {
    return "hinge";
  }
  if (
    params.movingKind === "spring_end" ||
    params.targetKind === "spring_end" ||
    params.movingRole === "spring_damper" ||
    params.targetRole === "spring_damper"
  ) {
    return "slider";
  }
  return "fixed";
}

/** Format a metre value cleanly in Korean UI messages without floating-point noise. */
export function formatMetresKo(valueM: number): string {
  const abs = Math.abs(valueM);
  if (abs > 0 && abs < 0.01) {
    return `${(valueM * 1000).toFixed(1)} mm`;
  }
  return `${Number(valueM.toFixed(4))} m`;
}

/** Format an angle in radians as degrees for Korean UI messages. */
export function formatDegreesKo(angleRad: number): string {
  const deg = (angleRad * 180) / Math.PI;
  return `${Number(deg.toFixed(1))}°`;
}

/** Human-readable Korean label for a `JointKind`. */
export function jointKindLabelKo(kind: JointKind): string {
  if (kind === "fixed") return "고정(fixed)";
  if (kind === "hinge") return "힌지(hinge)";
  return "슬라이더(slider)";
}

/**
 * Check mutual `kind` / `accepts` compatibility between two `SnapPoint` definitions
 * (`b.kind in a.accepts && a.kind in b.accepts`, matching `kinetra_core/validator.py`).
 */
export function checkSnapKindCompatibility(params: {
  readonly movingSnap: SnapPoint;
  readonly targetSnap: SnapPoint;
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
}): SnapRejection | null {
  const movingAccepts = params.movingSnap.accepts ?? [];
  const targetAccepts = params.targetSnap.accepts ?? [];

  if (targetAccepts.length === 0) {
    return {
      code: "kind_incompatible",
      movingRef: params.movingRef,
      targetRef: params.targetRef,
      messageKo: `대상 스냅 '${params.targetRef.instance}/${params.targetSnap.id}'(종류: ${params.targetSnap.kind})은 다른 부품과 결합할 수 없는 스냅 포인트입니다.`,
    };
  }
  if (movingAccepts.length === 0) {
    return {
      code: "kind_incompatible",
      movingRef: params.movingRef,
      targetRef: params.targetRef,
      messageKo: `부품 스냅 '${params.movingRef.instance}/${params.movingSnap.id}'(종류: ${params.movingSnap.kind})은 다른 부품과 결합할 수 없는 스냅 포인트입니다.`,
    };
  }

  const targetAcceptsMoving = targetAccepts.includes(params.movingSnap.kind);
  const movingAcceptsTarget = movingAccepts.includes(params.targetSnap.kind);
  if (targetAcceptsMoving && movingAcceptsTarget) {
    return null;
  }

  if (!targetAcceptsMoving && !movingAcceptsTarget) {
    return {
      code: "kind_incompatible",
      movingRef: params.movingRef,
      targetRef: params.targetRef,
      messageKo: `스냅 종류가 서로 호환되지 않습니다: '${params.movingSnap.id}'(${params.movingSnap.kind}, 허용: ${movingAccepts.join(", ")}) ↔ '${params.targetSnap.id}'(${params.targetSnap.kind}, 허용: ${targetAccepts.join(", ")}).`,
    };
  }

  if (!targetAcceptsMoving) {
    return {
      code: "kind_incompatible",
      movingRef: params.movingRef,
      targetRef: params.targetRef,
      messageKo: `대상 스냅 '${params.targetSnap.id}'(${params.targetSnap.kind})이 '${params.movingSnap.kind}' 종류를 허용하지 않습니다(허용 목록: ${targetAccepts.join(", ")}).`,
    };
  }

  return {
    code: "kind_incompatible",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    messageKo: `부품 스냅 '${params.movingSnap.id}'(${params.movingSnap.kind})이 대상 '${params.targetSnap.kind}' 종류를 허용하지 않습니다(허용 목록: ${movingAccepts.join(", ")}).`,
  };
}

/**
 * Validate whether the requested `JointKind` is allowed for the two part roles (`designspec.py`).
 */
export function checkJointKindCompatibility(params: {
  readonly jointKind: JointKind;
  readonly movingRole?: PartRole | null;
  readonly targetRole?: PartRole | null;
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
}): SnapRejection | null {
  if (
    (params.movingRole === "separator" || params.targetRole === "separator") &&
    params.jointKind !== "fixed"
  ) {
    return {
      code: "joint_kind_incompatible",
      movingRef: params.movingRef,
      targetRef: params.targetRef,
      messageKo: `분리기(separator) 부품은 고정(fixed) 결합만 허용합니다. 요청된 결합 종류(${jointKindLabelKo(params.jointKind)})는 사용할 수 없습니다.`,
    };
  }
  return null;
}

export function createSelfSnapRejection(movingRef: SnapRef, targetRef: SnapRef): SnapRejection {
  return {
    code: "self_snap",
    movingRef,
    targetRef,
    messageKo: `같은 부품('${movingRef.instance}')의 스냅 포인트끼리는 결합할 수 없습니다.`,
  };
}

export function createMissingSnapRejection(
  movingRef: SnapRef,
  targetRef: SnapRef,
  missingDescription: string,
): SnapRejection {
  return {
    code: "missing_snap_point",
    movingRef,
    targetRef,
    messageKo: `스냅 포인트를 찾을 수 없습니다: ${missingDescription}.`,
  };
}

export function createOccupiedSnapRejection(params: {
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly occupiedRef: SnapRef;
  readonly jointId: string;
}): SnapRejection {
  return {
    code: "snap_occupied",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    blockingJointId: params.jointId,
    messageKo: `스냅 포인트 '${params.occupiedRef.instance}/${params.occupiedRef.snap_point}'은 이미 결합 '${params.jointId}'에서 사용 중입니다.`,
  };
}

export function createDistanceRejection(params: {
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly distanceM: number;
  readonly maxDistanceM: number;
}): SnapRejection {
  return {
    code: "distance_exceeded",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    measured: params.distanceM,
    limit: params.maxDistanceM,
    unit: "m",
    messageKo: `스냅 포인트 거리가 허용 반경을 초과했습니다(${formatMetresKo(params.distanceM)} > 허용 ${formatMetresKo(params.maxDistanceM)}).`,
  };
}

export function createAxisMisalignedRejection(params: {
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly axisErrorRad: number;
  readonly maxAxisDeviationRad: number;
  readonly expectedFacing: SnapFacing;
}): SnapRejection {
  const facingLabel =
    params.expectedFacing === "opposed" ? "마주 보기(반대 축)" : "같은 방향 정렬(동일 축)";
  return {
    code: "axis_misaligned",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    measured: params.axisErrorRad,
    limit: params.maxAxisDeviationRad,
    unit: "rad",
    messageKo: `스냅 축 방향(${facingLabel})이 맞지 않습니다(오차 ${formatDegreesKo(params.axisErrorRad)} > 허용 ${formatDegreesKo(params.maxAxisDeviationRad)}).`,
  };
}

export function createClosedLoopRejection(movingRef: SnapRef, targetRef: SnapRef): SnapRejection {
  return {
    code: "closed_loop",
    movingRef,
    targetRef,
    messageKo: `'${movingRef.instance}'과(와) '${targetRef.instance}'은 이미 다른 결합으로 연결되어 있어 닫힌 고리 결합을 추가할 수 없습니다.`,
  };
}

export function createOverlapRejection(params: {
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly collidingInstanceId: string;
}): SnapRejection {
  return {
    code: "overlap",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    collidingInstanceId: params.collidingInstanceId,
    messageKo: `스냅 위치에서 부품 형상이 '${params.collidingInstanceId}'과(와) 겹쳐 결합할 수 없습니다.`,
  };
}

export function createBelowGroundRejection(params: {
  readonly movingRef: SnapRef;
  readonly targetRef: SnapRef;
  readonly penetrationM: number;
  readonly groundZM: number;
}): SnapRejection {
  return {
    code: "below_ground",
    movingRef: params.movingRef,
    targetRef: params.targetRef,
    measured: params.penetrationM,
    limit: 0,
    unit: "m",
    messageKo: `스냅 위치에서 부품이 지면(z = ${params.groundZM} m) 아래로 ${formatMetresKo(params.penetrationM)} 파고들어 결합할 수 없습니다.`,
  };
}
