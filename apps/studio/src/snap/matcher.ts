import type {
  Instance,
  Joint,
  JointKind,
  ParamValue,
  PartDef,
  Project,
  Quaternion,
  SnapRef,
  WorldPosition,
} from "@kinetra/schemas";
import { distance3 } from "../viewport/index.ts";
import {
  computeAlignedSnapPose,
  evaluateAxisAlignment,
  evaluateInstanceWorldSnapFrames,
  evaluatePartWorldSnapFrames,
  type AlignedSnapPose,
  type WorldSnapFrame,
} from "./alignment.ts";
import {
  buildInstanceWorldBodies,
  buildPartWorldBodies,
  doBodySetsOverlap,
  lowestWorldZ,
  type ConvexBody,
} from "./geometry.ts";
import {
  checkJointKindCompatibility,
  checkSnapKindCompatibility,
  createAxisMisalignedRejection,
  createBelowGroundRejection,
  createClosedLoopRejection,
  createDistanceRejection,
  createMissingSnapRejection,
  createOccupiedSnapRejection,
  createOverlapRejection,
  createSelfSnapRejection,
  DEFAULT_SNAP_MATCH_CONFIG,
  resolveSnapFacingRule,
  suggestJointKindForSnapPair,
  type SnapFacing,
  type SnapFacingRule,
  type SnapMatchConfig,
  type SnapRejection,
} from "./rules.ts";

/**
 * Snap-point candidate search, compatibility validation, and deterministic selection (`B-04b`).
 *
 * Searches all pairs `(movingSnap, targetSnap)` between a moving/placing part and existing
 * project instances, checks every structural and geometric constraint:
 *   1. Self-snap prevention (`moving.instance !== target.instance`)
 *   2. Snap occupancy (a snap point can participate in at most one `Joint`, `designspec.py`)
 *   3. Mutual tag compatibility (`b.kind in a.accepts && a.kind in b.accepts`, `validator.py`)
 *   4. Joint-kind / part-role compatibility (e.g. `separator` allows only `fixed` joints)
 *   5. Distance capture radius (`distanceM <= captureRadiusM`)
 *   6. Axis alignment under the facing rule (`axisErrorRad <= maxAxisDeviationRad`)
 *   7. Closed-loop prevention (for already-placed instances connected via joints)
 *   8. Collision / ground clearance at the snapped pose (`z >= groundZM`, no interpenetration)
 *
 * Returns either the best valid `SnapCandidate` (nearest distance, then smallest axis error,
 * then deterministic ID tie-break) or structured `SnapRejection` reasons in Korean so the UI
 * never relies on color alone.
 */

export interface MovingPartInput {
  /** Instance ID of the part being dragged or placed (may not yet exist in `project`). */
  readonly instanceId: string;
  readonly partDef: PartDef;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly parameters?: readonly ParamValue[];
  readonly material?: string | null;
}

export interface SnapCandidate {
  readonly movingSnap: WorldSnapFrame;
  readonly targetSnap: WorldSnapFrame;
  /** Pre-snap Euclidean distance [m] between the two snap point world positions. */
  readonly distanceM: number;
  /** Pre-snap angular error [rad] between moving +Z and required mated +Z. */
  readonly axisErrorRad: number;
  readonly facing: SnapFacing;
  readonly jointKind: JointKind;
  readonly alignedPose: AlignedSnapPose;
}

export interface SnapPairValidationResult {
  readonly valid: boolean;
  readonly candidate: SnapCandidate | null;
  readonly rejection: SnapRejection | null;
}

export interface SnapSearchOptions {
  readonly config?: Partial<SnapMatchConfig>;
  /** Optional explicit joint kind; if omitted, inferred from snap kinds / part roles. */
  readonly jointKind?: JointKind;
  /** Optional explicit facing rule override (`opposed` | `aligned` | `either`). */
  readonly facingRule?: SnapFacingRule;
  /** Optional explicit roll angle [rad] around the joining axis. */
  readonly rollRad?: number;
  /** Instance IDs to ignore as snap targets and overlap obstacles (e.g. co-dragged selection). */
  readonly excludedInstanceIds?: readonly string[];
}

export interface SnapSearchResult {
  /** Best valid snap candidate within `captureRadiusM`, or `null` when none is valid. */
  readonly best: SnapCandidate | null;
  /** All valid candidates sorted best-first (deterministic order). */
  readonly candidates: readonly SnapCandidate[];
  /**
   * Rejected pairs within `feedbackRadiusM`, sorted by proximity then severity,
   * so callers can show exact Korean rejection text when a user tries to attach an incompatible part.
   */
  readonly rejections: readonly SnapRejection[];
  /** Primary Korean rejection reason when `best === null` and a nearby target was rejected. */
  readonly primaryRejection: SnapRejection | null;
}

function snapKey(instanceId: string, snapPointId: string): string {
  return `${instanceId}/${snapPointId}`;
}

/** Build a lookup map from `"instance/snap_point"` to the `Joint.id` occupying it. */
export function buildOccupiedSnapMap(project: Project | null | undefined): ReadonlyMap<string, string> {
  const occupied = new Map<string, string>();
  for (const joint of project?.design?.joints ?? []) {
    occupied.set(snapKey(joint.a.instance, joint.a.snap_point), joint.id);
    occupied.set(snapKey(joint.b.instance, joint.b.snap_point), joint.id);
  }
  return occupied;
}

/** Return the set of instance IDs reachable from `startInstanceId` through existing `Joint` edges. */
export function collectConnectedInstances(
  project: Project | null | undefined,
  startInstanceId: string,
): ReadonlySet<string> {
  const visited = new Set<string>([startInstanceId]);
  const joints: readonly Joint[] = project?.design?.joints ?? [];
  if (joints.length === 0) return visited;

  const queue: string[] = [startInstanceId];
  let head = 0;
  while (head < queue.length) {
    const current = queue[head]!;
    head += 1;
    for (const joint of joints) {
      if (joint.a.instance === current && !visited.has(joint.b.instance)) {
        visited.add(joint.b.instance);
        queue.push(joint.b.instance);
      } else if (joint.b.instance === current && !visited.has(joint.a.instance)) {
        visited.add(joint.a.instance);
        queue.push(joint.a.instance);
      }
    }
  }
  return visited;
}

function buildPartDefMap(project: Project | null | undefined): ReadonlyMap<string, PartDef> {
  const map = new Map<string, PartDef>();
  for (const part of project?.design?.parts ?? []) {
    map.set(part.id, part);
  }
  return map;
}

function resolveConfig(overrides?: Partial<SnapMatchConfig>): SnapMatchConfig {
  return {
    ...DEFAULT_SNAP_MATCH_CONFIG,
    ...overrides,
  };
}

function validateSnapPairInternal(params: {
  readonly moving: MovingPartInput;
  readonly movingSnap: WorldSnapFrame;
  readonly targetSnap: WorldSnapFrame;
  readonly project: Project | null | undefined;
  readonly occupied: ReadonlyMap<string, string>;
  readonly connectedToMoving: ReadonlySet<string>;
  readonly obstacleBodiesByInstance: ReadonlyMap<string, readonly ConvexBody[]>;
  readonly config: SnapMatchConfig;
  readonly jointKindOverride?: JointKind;
  readonly facingRuleOverride?: SnapFacingRule;
  readonly rollRad?: number;
  readonly enforceDistanceLimit: boolean;
}): SnapPairValidationResult {
  const { moving, movingSnap, targetSnap, config } = params;
  const movingRef = movingSnap.ref;
  const targetRef = targetSnap.ref;

  // 1. Self-snap check
  if (movingRef.instance === targetRef.instance) {
    return {
      valid: false,
      candidate: null,
      rejection: createSelfSnapRejection(movingRef, targetRef),
    };
  }

  // 2. Occupancy check (neither snap point may already be used by a joint)
  const targetJointId = params.occupied.get(snapKey(targetRef.instance, targetRef.snap_point));
  if (targetJointId !== undefined) {
    return {
      valid: false,
      candidate: null,
      rejection: createOccupiedSnapRejection({
        movingRef,
        targetRef,
        occupiedRef: targetRef,
        jointId: targetJointId,
      }),
    };
  }
  const movingJointId = params.occupied.get(snapKey(movingRef.instance, movingRef.snap_point));
  if (movingJointId !== undefined) {
    return {
      valid: false,
      candidate: null,
      rejection: createOccupiedSnapRejection({
        movingRef,
        targetRef,
        occupiedRef: movingRef,
        jointId: movingJointId,
      }),
    };
  }

  // 3. Mutual kind / accepts compatibility
  const kindRejection = checkSnapKindCompatibility({
    movingSnap: movingSnap.snap,
    targetSnap: targetSnap.snap,
    movingRef,
    targetRef,
  });
  if (kindRejection) {
    return { valid: false, candidate: null, rejection: kindRejection };
  }

  // 4. Joint kind compatibility (e.g. separator -> fixed only)
  const jointKind =
    params.jointKindOverride ??
    suggestJointKindForSnapPair({
      movingKind: movingSnap.snap.kind,
      targetKind: targetSnap.snap.kind,
      movingRole: movingSnap.partRole,
      targetRole: targetSnap.partRole,
    });
  const jointKindRejection = checkJointKindCompatibility({
    jointKind,
    movingRole: movingSnap.partRole,
    targetRole: targetSnap.partRole,
    movingRef,
    targetRef,
  });
  if (jointKindRejection) {
    return { valid: false, candidate: null, rejection: jointKindRejection };
  }

  // 5. Distance check
  const distanceM = distance3(movingSnap.worldPosition, targetSnap.worldPosition);
  if (params.enforceDistanceLimit && distanceM > config.captureRadiusM + 1e-12) {
    return {
      valid: false,
      candidate: null,
      rejection: createDistanceRejection({
        movingRef,
        targetRef,
        distanceM,
        maxDistanceM: config.captureRadiusM,
      }),
    };
  }

  // 6. Axis alignment check
  const facingRule = resolveSnapFacingRule(
    movingSnap.snap.kind,
    targetSnap.snap.kind,
    params.facingRuleOverride,
  );
  const axisEval = evaluateAxisAlignment(movingSnap.axisZ, targetSnap.axisZ, facingRule);
  if (axisEval.axisErrorRad > config.maxAxisDeviationRad + 1e-9) {
    return {
      valid: false,
      candidate: null,
      rejection: createAxisMisalignedRejection({
        movingRef,
        targetRef,
        axisErrorRad: axisEval.axisErrorRad,
        maxAxisDeviationRad: config.maxAxisDeviationRad,
        expectedFacing: axisEval.facing,
      }),
    };
  }

  // 7. Closed-loop check (cannot add a second joint path between already connected instances)
  if (params.connectedToMoving.has(targetRef.instance)) {
    return {
      valid: false,
      candidate: null,
      rejection: createClosedLoopRejection(movingRef, targetRef),
    };
  }

  // 8. Compute exact closed-form aligned pose
  const alignedPose = computeAlignedSnapPose({
    movingSnap,
    targetSnap,
    facing: axisEval.facing,
    rollRad: params.rollRad,
    quantizeRoll: config.quantizeRoll,
    rollStepRad: config.rollStepRad,
  });

  // 9. Ground-clearance & body-overlap check at aligned pose
  if (config.checkOverlap) {
    const movingBodies = buildPartWorldBodies({
      partDef: moving.partDef,
      position: alignedPose.position,
      orientation: alignedPose.orientation,
      instanceParameters: moving.parameters,
    });

    const minZ = lowestWorldZ(movingBodies);
    if (minZ !== null && minZ < config.groundZM - config.placementToleranceM) {
      return {
        valid: false,
        candidate: null,
        rejection: createBelowGroundRejection({
          movingRef,
          targetRef,
          penetrationM: config.groundZM - minZ,
          groundZM: config.groundZM,
        }),
      };
    }

    for (const [otherId, otherBodies] of params.obstacleBodiesByInstance) {
      if (otherId === moving.instanceId) continue;
      if (doBodySetsOverlap(movingBodies, otherBodies, config.placementToleranceM)) {
        return {
          valid: false,
          candidate: null,
          rejection: createOverlapRejection({
            movingRef,
            targetRef,
            collidingInstanceId: otherId,
          }),
        };
      }
    }
  }

  return {
    valid: true,
    candidate: {
      movingSnap,
      targetSnap,
      distanceM,
      axisErrorRad: axisEval.axisErrorRad,
      facing: axisEval.facing,
      jointKind,
      alignedPose,
    },
    rejection: null,
  };
}

function buildObstacleBodiesMap(
  project: Project | null | undefined,
  partsById: ReadonlyMap<string, PartDef>,
  excluded: ReadonlySet<string>,
): ReadonlyMap<string, readonly ConvexBody[]> {
  const map = new Map<string, readonly ConvexBody[]>();
  for (const inst of project?.design?.instances ?? []) {
    if (excluded.has(inst.id)) continue;
    const part = partsById.get(inst.part);
    if (!part) continue;
    const bodies = buildInstanceWorldBodies(part, inst);
    if (bodies.length > 0) {
      map.set(inst.id, bodies);
    }
  }
  return map;
}

/**
 * Explicitly validate a specific pair of snap points `(movingSnapId, targetInstanceId/targetSnapId)`.
 * Useful both for direct snap-to-snap clicks and for deterministic unit testing of rejection rules.
 */
export function validateSnapPair(params: {
  readonly moving: MovingPartInput;
  readonly movingSnapId: string;
  readonly targetInstanceId: string;
  readonly targetSnapId: string;
  readonly project: Project | null | undefined;
  readonly config?: Partial<SnapMatchConfig>;
  readonly jointKind?: JointKind;
  readonly facingRule?: SnapFacingRule;
  readonly rollRad?: number;
  readonly enforceDistanceLimit?: boolean;
  readonly excludedInstanceIds?: readonly string[];
}): SnapPairValidationResult {
  const config = resolveConfig(params.config);
  const movingRef: SnapRef = { instance: params.moving.instanceId, snap_point: params.movingSnapId };
  const targetRef: SnapRef = { instance: params.targetInstanceId, snap_point: params.targetSnapId };

  if (movingRef.instance === targetRef.instance) {
    return {
      valid: false,
      candidate: null,
      rejection: createSelfSnapRejection(movingRef, targetRef),
    };
  }

  const movingFrames = evaluatePartWorldSnapFrames({
    instanceId: params.moving.instanceId,
    part: params.moving.partDef,
    position: params.moving.position,
    orientation: params.moving.orientation,
    instanceParameters: params.moving.parameters,
  });
  const movingSnap = movingFrames.find((f) => f.snap.id === params.movingSnapId);
  if (!movingSnap) {
    return {
      valid: false,
      candidate: null,
      rejection: createMissingSnapRejection(
        movingRef,
        targetRef,
        `부품 '${params.moving.partDef.id}'에 스냅 '${params.movingSnapId}'이(가) 없습니다`,
      ),
    };
  }

  const targetInst: Instance | undefined = (params.project?.design?.instances ?? []).find(
    (inst) => inst.id === params.targetInstanceId,
  );
  if (!targetInst) {
    return {
      valid: false,
      candidate: null,
      rejection: createMissingSnapRejection(
        movingRef,
        targetRef,
        `대상 인스턴스 '${params.targetInstanceId}'이(가) 프로젝트에 없습니다`,
      ),
    };
  }

  const partsById = buildPartDefMap(params.project);
  const targetPart = partsById.get(targetInst.part);
  if (!targetPart) {
    return {
      valid: false,
      candidate: null,
      rejection: createMissingSnapRejection(
        movingRef,
        targetRef,
        `대상 부품 정의 '${targetInst.part}'이(가) 없습니다`,
      ),
    };
  }

  const targetFrames = evaluateInstanceWorldSnapFrames(targetPart, targetInst);
  const targetSnap = targetFrames.find((f) => f.snap.id === params.targetSnapId);
  if (!targetSnap) {
    return {
      valid: false,
      candidate: null,
      rejection: createMissingSnapRejection(
        movingRef,
        targetRef,
        `대상 부품 '${targetPart.id}'에 스냅 '${params.targetSnapId}'이(가) 없습니다`,
      ),
    };
  }

  const excluded = new Set<string>(params.excludedInstanceIds ?? []);
  excluded.add(params.moving.instanceId);

  return validateSnapPairInternal({
    moving: params.moving,
    movingSnap,
    targetSnap,
    project: params.project,
    occupied: buildOccupiedSnapMap(params.project),
    connectedToMoving: collectConnectedInstances(params.project, params.moving.instanceId),
    obstacleBodiesByInstance: config.checkOverlap
      ? buildObstacleBodiesMap(params.project, partsById, excluded)
      : new Map(),
    config,
    jointKindOverride: params.jointKind,
    facingRuleOverride: params.facingRule,
    rollRad: params.rollRad,
    enforceDistanceLimit: params.enforceDistanceLimit ?? true,
  });
}

function compareCandidates(a: SnapCandidate, b: SnapCandidate): number {
  const distDiff = a.distanceM - b.distanceM;
  if (Math.abs(distDiff) > 1e-6) return distDiff;

  const axisDiff = a.axisErrorRad - b.axisErrorRad;
  if (Math.abs(axisDiff) > 1e-6) return axisDiff;

  const instCmp = a.targetSnap.instanceId.localeCompare(b.targetSnap.instanceId);
  if (instCmp !== 0) return instCmp;

  const targetSnapCmp = a.targetSnap.snap.id.localeCompare(b.targetSnap.snap.id);
  if (targetSnapCmp !== 0) return targetSnapCmp;

  return a.movingSnap.snap.id.localeCompare(b.movingSnap.snap.id);
}

/**
 * Priority of rejection codes when choosing the single most informative Korean feedback message
 * for the closest rejected snap pair. Lower number = more actionable reason for the user.
 */
const REJECTION_PRIORITY: Readonly<Record<SnapRejection["code"], number>> = Object.freeze({
  kind_incompatible: 0,
  joint_kind_incompatible: 1,
  axis_misaligned: 2,
  overlap: 3,
  below_ground: 4,
  snap_occupied: 5,
  closed_loop: 6,
  distance_exceeded: 7,
  self_snap: 8,
  missing_snap_point: 9,
});

/**
 * Search all snap-point pairs between `moving` and existing instances in `project`.
 *
 * - Returns all valid candidates within `captureRadiusM`, sorted nearest-first with deterministic
 *   tie-breaking (`distanceM`, `axisErrorRad`, `targetInstanceId`, `targetSnapId`, `movingSnapId`).
 * - Also collects rejected pairs within `feedbackRadiusM` so that when `best === null`, the UI
 *   can explain clearly in Korean why the nearby snap point was refused.
 */
export function findSnapCandidates(params: {
  readonly moving: MovingPartInput;
  readonly project: Project | null | undefined;
  readonly options?: SnapSearchOptions;
}): SnapSearchResult {
  const config = resolveConfig(params.options?.config);
  const feedbackRadiusM = Math.max(config.feedbackRadiusM, config.captureRadiusM);
  const movingFrames = evaluatePartWorldSnapFrames({
    instanceId: params.moving.instanceId,
    part: params.moving.partDef,
    position: params.moving.position,
    orientation: params.moving.orientation,
    instanceParameters: params.moving.parameters,
  });

  if (movingFrames.length === 0) {
    return {
      best: null,
      candidates: [],
      rejections: [],
      primaryRejection: null,
    };
  }

  const partsById = buildPartDefMap(params.project);
  const excluded = new Set<string>(params.options?.excludedInstanceIds ?? []);
  excluded.add(params.moving.instanceId);

  const occupied = buildOccupiedSnapMap(params.project);
  const connectedToMoving = collectConnectedInstances(params.project, params.moving.instanceId);
  const obstacleBodiesByInstance = config.checkOverlap
    ? buildObstacleBodiesMap(params.project, partsById, excluded)
    : new Map<string, readonly ConvexBody[]>();

  const candidates: SnapCandidate[] = [];
  const rejectedEntries: { readonly distanceM: number; readonly rejection: SnapRejection }[] = [];

  for (const targetInst of params.project?.design?.instances ?? []) {
    if (excluded.has(targetInst.id)) continue;
    const targetPart = partsById.get(targetInst.part);
    if (!targetPart || !targetPart.snap_points || targetPart.snap_points.length === 0) {
      continue;
    }

    const targetFrames = evaluateInstanceWorldSnapFrames(targetPart, targetInst);

    for (const movingSnap of movingFrames) {
      for (const targetSnap of targetFrames) {
        const distM = distance3(movingSnap.worldPosition, targetSnap.worldPosition);
        if (distM > feedbackRadiusM + 1e-12) {
          continue;
        }

        const validation = validateSnapPairInternal({
          moving: params.moving,
          movingSnap,
          targetSnap,
          project: params.project,
          occupied,
          connectedToMoving,
          obstacleBodiesByInstance,
          config,
          jointKindOverride: params.options?.jointKind,
          facingRuleOverride: params.options?.facingRule,
          rollRad: params.options?.rollRad,
          enforceDistanceLimit: true,
        });

        if (validation.valid && validation.candidate) {
          candidates.push(validation.candidate);
        } else if (validation.rejection) {
          rejectedEntries.push({ distanceM: distM, rejection: validation.rejection });
        }
      }
    }
  }

  candidates.sort(compareCandidates);

  rejectedEntries.sort((a, b) => {
    const distDiff = a.distanceM - b.distanceM;
    if (Math.abs(distDiff) > 1e-4) return distDiff;
    const prioDiff =
      REJECTION_PRIORITY[a.rejection.code] - REJECTION_PRIORITY[b.rejection.code];
    if (prioDiff !== 0) return prioDiff;
    const instCmp = a.rejection.targetRef.instance.localeCompare(b.rejection.targetRef.instance);
    if (instCmp !== 0) return instCmp;
    return a.rejection.targetRef.snap_point.localeCompare(b.rejection.targetRef.snap_point);
  });

  const rejections = rejectedEntries.map((e) => e.rejection);
  const best = candidates[0] ?? null;

  return {
    best,
    candidates,
    rejections,
    primaryRejection: best === null ? (rejections[0] ?? null) : null,
  };
}
