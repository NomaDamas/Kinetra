import type { BodyPose, Frame, Project, Quaternion, RunStarted, WorldPosition } from "@kinetra/schemas";
import {
  add3,
  conjugateQuat,
  distance3,
  IDENTITY_QUAT,
  multiplyQuat,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
} from "../viewport/math.ts";
import { quatAngleBetween } from "../gizmo/math.ts";
import type {
  BoundScenePoses,
  DesignDriftReport,
  DesignPoseBaseline,
  LiveRunBindingState,
  ModeTransitionState,
  PoseSnapshot,
  ResolvedInstancePose,
  WeldedBodyOffset,
} from "./contract.ts";

/**
 * Pure pose binding and design-pose baseline helpers (`B-05d`).
 *
 * Guarantees:
 * - D1 / C7: The read-only `Project` document is NEVER mutated during run mode or pose resolution.
 * - Zero drift: On returning from `run` to `build`, viewport poses read directly from `Project`
 *   design poses (and `verifyDesignPoseDrift` confirms 0.0 m / 0.0 rad drift against the baseline
 *   captured on entering run mode).
 * - Multi-instance welded bodies: When `RunStarted.bodies` maps multiple instances to one rigid
 *   body (`body.instances.length > 1`), relative rigid offsets are derived once at `run_started`
 *   from the read-only Project poses and composed with each incoming `BodyPose`.
 */

function clonePosition(pos: WorldPosition): WorldPosition {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function cloneQuaternion(q: Quaternion): Quaternion {
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

/**
 * Capture an immutable snapshot of every instance's design-time pose from `project`.
 * Does not modify `project`.
 */
export function captureDesignPoseBaseline(
  project: Project | null | undefined,
  revision: number | null = null,
): DesignPoseBaseline {
  const instances = project?.design?.instances ?? [];
  const posesByInstanceId: Record<string, PoseSnapshot> = {};
  const instanceOrder: string[] = [];

  for (const inst of instances) {
    instanceOrder.push(inst.id);
    posesByInstanceId[inst.id] = {
      instanceId: inst.id,
      position: clonePosition(inst.pose.position),
      orientation: cloneQuaternion(inst.pose.orientation),
    };
  }

  return {
    revision,
    capturedAtMode: "build",
    posesByInstanceId,
    instanceOrder,
  };
}

/**
 * Build body-to-instance mapping and relative welded rigid offsets from a `RunStarted` message
 * and the read-only `Project` (or previously captured baseline).
 */
export function buildRunBodyMappings(
  started: RunStarted,
  project: Project | null | undefined,
  baseline: DesignPoseBaseline | null = null,
): {
  readonly bodyOrder: readonly string[];
  readonly instanceToBody: Readonly<Record<string, string>>;
  readonly weldedOffsets: Readonly<Record<string, WeldedBodyOffset>>;
} {
  const bodyOrder = started.bodies.map((b) => b.id);
  const instanceToBody: Record<string, string> = {};
  const weldedOffsets: Record<string, WeldedBodyOffset> = {};

  const designPoses = new Map<string, PoseSnapshot>();
  if (project?.design?.instances) {
    for (const inst of project.design.instances) {
      designPoses.set(inst.id, {
        instanceId: inst.id,
        position: clonePosition(inst.pose.position),
        orientation: cloneQuaternion(inst.pose.orientation),
      });
    }
  } else if (baseline) {
    for (const id of baseline.instanceOrder) {
      const snap = baseline.posesByInstanceId[id];
      if (snap) designPoses.set(id, snap);
    }
  }

  for (const body of started.bodies) {
    const rootInstanceId = body.instances[0];
    const rootPose = rootInstanceId ? designPoses.get(rootInstanceId) : undefined;

    for (const instId of body.instances) {
      instanceToBody[instId] = body.id;
      if (!rootPose || instId === rootInstanceId) continue;

      const childPose = designPoses.get(instId);
      if (!childPose) continue;

      const rootQ = normalizeQuat(rootPose.orientation);
      const rootQInv = conjugateQuat(rootQ);
      const deltaWorld = sub3(childPose.position, rootPose.position);
      const localPosition = rotateVec3ByQuat(deltaWorld, rootQInv);
      const localOrientation = normalizeQuat(
        multiplyQuat(rootQInv, normalizeQuat(childPose.orientation)),
      );
      weldedOffsets[instId] = {
        localPosition,
        localOrientation,
      };
    }
  }

  return {
    bodyOrder,
    instanceToBody,
    weldedOffsets,
  };
}

/**
 * Compose a rigid body world pose with a welded child instance's local offset
 * in Kinetra's right-handed +Z-up frame (`x, y, z, w` unit quaternion).
 */
export function composeBodyAndWeldedOffset(
  bodyPose: BodyPose,
  offset: WeldedBodyOffset,
): { readonly position: WorldPosition; readonly orientation: Quaternion } {
  const bodyQ = normalizeQuat(bodyPose.orientation);
  const rotatedOffset = rotateVec3ByQuat(offset.localPosition, bodyQ);
  const position = add3(bodyPose.position, rotatedOffset);
  const orientation = normalizeQuat(multiplyQuat(bodyQ, offset.localOrientation));
  return { position, orientation };
}

/**
 * Merge an incoming `Frame` into a pose map by `body` ID without mutating the previous map.
 */
export function mergeFramePoses(
  previous: Readonly<Record<string, BodyPose>>,
  frame: Frame,
): Readonly<Record<string, BodyPose>> {
  const next: Record<string, BodyPose> = { ...previous };
  for (const pose of frame.poses) {
    next[pose.body] = {
      body: pose.body,
      position: clonePosition(pose.position),
      orientation: normalizeQuat(pose.orientation),
    };
  }
  return next;
}

/**
 * Verify that `project` has suffered zero pose drift relative to `baseline`.
 * Used both as a runtime invariant check when returning to assemble mode and in tests.
 */
export function verifyDesignPoseDrift(
  project: Project | null | undefined,
  baseline: DesignPoseBaseline | null,
  toleranceM = 0,
  toleranceRad = 0,
): DesignDriftReport {
  if (!baseline) {
    return {
      drifted: false,
      maxPositionDriftM: 0,
      maxOrientationDriftRad: 0,
      missingInstanceIds: [],
      addedInstanceIds: [],
    };
  }

  const instances = project?.design?.instances ?? [];
  const currentById = new Map<string, PoseSnapshot>();
  for (const inst of instances) {
    currentById.set(inst.id, {
      instanceId: inst.id,
      position: inst.pose.position,
      orientation: inst.pose.orientation,
    });
  }

  const missingInstanceIds: string[] = [];
  const addedInstanceIds: string[] = [];
  let maxPositionDriftM = 0;
  let maxOrientationDriftRad = 0;

  for (const id of baseline.instanceOrder) {
    const expected = baseline.posesByInstanceId[id];
    const actual = currentById.get(id);
    if (!expected || !actual) {
      missingInstanceIds.push(id);
      continue;
    }

    const posDrift = distance3(expected.position, actual.position);
    const oriDrift = quatAngleBetween(
      normalizeQuat(expected.orientation),
      normalizeQuat(actual.orientation),
    );
    if (posDrift > maxPositionDriftM) maxPositionDriftM = posDrift;
    if (oriDrift > maxOrientationDriftRad) maxOrientationDriftRad = oriDrift;
  }

  for (const inst of instances) {
    if (!(inst.id in baseline.posesByInstanceId)) {
      addedInstanceIds.push(inst.id);
    }
  }

  const drifted =
    missingInstanceIds.length > 0 ||
    addedInstanceIds.length > 0 ||
    maxPositionDriftM > toleranceM ||
    maxOrientationDriftRad > toleranceRad;

  return {
    drifted,
    maxPositionDriftM,
    maxOrientationDriftRad,
    missingInstanceIds,
    addedInstanceIds,
  };
}

/**
 * Bind viewport poses for every instance in `project` according to the current mode:
 * - In `build` (조립) mode: ALWAYS returns exact design-time poses from `project` (`source: "design"`),
 *   never live physics poses (physics is off).
 * - In `run` (실행) mode: binds live `Frame` poses (`source: "live_frame"`) for every instance whose
 *   rigid body has received a pose in `liveRun.latestPosesByBody`, falling back to design pose for
 *   static/unmapped instances or before tick 0 arrives.
 *
 * Never mutates `project` (D1).
 */
export function resolveBoundScenePoses(
  state: ModeTransitionState,
  project: Project | null | undefined,
): BoundScenePoses {
  const safeProject = project ?? null;
  const instances = safeProject?.design?.instances ?? [];
  const useLiveFrames = state.mode === "run" && state.capabilities.poseSource === "live_frame";
  const liveRun: LiveRunBindingState = state.liveRun;

  const poses: ResolvedInstancePose[] = [];
  const byInstanceId: Record<string, ResolvedInstancePose> = {};

  let anyLiveBound = false;

  for (const inst of instances) {
    const bodyId = useLiveFrames ? (liveRun.instanceToBody[inst.id] ?? null) : null;
    const bodyPose = bodyId ? liveRun.latestPosesByBody[bodyId] : undefined;

    if (useLiveFrames && bodyPose) {
      anyLiveBound = true;
      const welded = liveRun.weldedOffsets[inst.id];
      const resolved = welded
        ? composeBodyAndWeldedOffset(bodyPose, welded)
        : {
            position: clonePosition(bodyPose.position),
            orientation: normalizeQuat(bodyPose.orientation),
          };
      const entry: ResolvedInstancePose = {
        instanceId: inst.id,
        partId: inst.part,
        bodyId,
        position: resolved.position,
        orientation: resolved.orientation,
        source: "live_frame",
        tick: liveRun.tick,
        simTimeS: liveRun.simTimeS,
      };
      poses.push(entry);
      byInstanceId[inst.id] = entry;
    } else {
      const entry: ResolvedInstancePose = {
        instanceId: inst.id,
        partId: inst.part,
        bodyId,
        position: clonePosition(inst.pose.position),
        orientation: cloneQuaternion(inst.pose.orientation ?? IDENTITY_QUAT),
        source: "design",
        tick: null,
        simTimeS: null,
      };
      poses.push(entry);
      byInstanceId[inst.id] = entry;
    }
  }

  const designDrift = state.designBaseline
    ? verifyDesignPoseDrift(safeProject, state.designBaseline)
    : null;

  return {
    mode: state.mode,
    phase: state.phase,
    source: useLiveFrames && anyLiveBound ? "live_frame" : "design",
    tick: useLiveFrames ? liveRun.tick : null,
    simTimeS: useLiveFrames ? liveRun.simTimeS : null,
    poses,
    byInstanceId,
    designDrift,
    project: safeProject,
  };
}
