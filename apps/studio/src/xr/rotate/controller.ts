import type { Instance, Project, Publish } from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import type { InstancePoseSnapshot } from "../../gizmo/lifecycle.ts";
import { collectConnectedInstances } from "../../snap/matcher.ts";
import { normalizeQuat } from "../../viewport/math.ts";
import { buildPickableInstances, type PickableInstance } from "../../viewport/picking.ts";
import type { XRPoseTransform } from "../contract.ts";
import {
  DEFAULT_XR_GRAB_CONFIG,
  XR_GRAB_HANDS,
  type XRGrabConfig,
  type XRGrabHand,
  type XRGrabInputKind,
  type XRResolvedPointer,
} from "../grab/contract.ts";
import {
  findGrabCandidate,
  isFinitePose,
  resolveGrabInputPointer,
} from "../grab/math.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { kinetraPoseToStageYUp } from "../workbench/math.ts";
import { buildXrRotatePublish } from "./commands.ts";
import {
  DEFAULT_XR_ROTATE_CONFIG,
  DEFAULT_XR_ROTATE_SNAP_CONFIG,
  type XRRotateActiveSession,
  type XRRotateAxisLock,
  type XRRotateCancelReason,
  type XRRotateConfig,
  type XRRotateDeltaResult,
  type XRRotateHandAnchorKinetra,
  type XRRotateInputSample,
  type XRRotatePivotMode,
  type XRRotatePoseKinetra,
  type XRRotateProjectContext,
  type XRRotateReleaseOutcome,
  type XRRotateSnapConfig,
  type XRRotateState,
} from "./contract.ts";
import {
  computeCarriedAssemblyPoses,
  computeTwoHandRotationDeltaKinetra,
  computeWristTwistDeltaKinetra,
  createIdentityRotateDelta,
  evaluateRotatedPoseKinetra,
  hasRotationChangedBeyondTolerance,
  IDENTITY_WORKBENCH_TRANSFORM,
  midpointVec3,
  normalizeKinetraPose,
  radToDeg,
  stageHandPoseToKinetra,
  totalRotationAngleRad,
} from "./math.ts";

/**
 * Stateful WebXR Rotation Controller (`XR-02b`, Issue #210).
 *
 * Responsibilities:
 * 1. One-hand wrist twist rotation (hand tracking pinch/wrist or controller grip/trigger).
 * 2. Two-hand rotation (inter-hand vector swing + optional average axial roll around inter-hand line),
 *    supporting seamless promotion from one-hand to two-hand and demotion back to one-hand with
 *    zero orientation jump.
 * 3. Optional discrete angle snapping (`15°`, `45°`, `90°`, or custom positive degrees) plus
 *    optional world-axis lock (`free` / `x` / `y` / `z`).
 * 4. Canonical Kinetra +Z-up SI quaternion math, workbench-scale & workbench-yaw aware,
 *    with zero `Project` mutation (D1) and zero commands emitted mid-gesture (I4).
 * 5. Clean cancel / tracking-loss / target-removed / session-end rollback restoring previews and
 *    emitting zero commands.
 * 6. Atomic `Publish` emission (`origin: "xr"`) with `move_instance` (or `CommandBatch` of
 *    `move_instance` for connected assemblies) via `SharedSceneAdapter` or `onPublish`.
 */

export interface XRRotateControllerOptions {
  readonly config?: Partial<Omit<XRRotateConfig, "snap">> & {
    readonly snap?: Partial<XRRotateSnapConfig>;
  };
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly getProjectContext?: () => XRRotateProjectContext;
  readonly idGenerator?: CommandIdGenerator;
  readonly poseProvenance?: PoseProvenanceOptions;
  readonly onPublish?: (message: Publish) => void;
  readonly onStateChange?: (state: XRRotateState) => void;
  readonly onRelease?: (outcome: XRRotateReleaseOutcome) => void;
}

export interface XRRotateStepOptions {
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
  /** Optional per-call snap override (merged onto controller config). */
  readonly snapOverride?: Partial<XRRotateSnapConfig>;
}

export interface XRBeginWristTwistParams {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly handStagePoseYUp: XRPoseTransform;
  readonly instanceId: string;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRBeginTwoHandRotateParams {
  readonly primaryHand: XRGrabHand;
  readonly secondaryHand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly primaryStagePoseYUp: XRPoseTransform;
  readonly secondaryStagePoseYUp: XRPoseTransform;
  readonly instanceId: string;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

function createInitialRotateState(config: XRRotateConfig): XRRotateState {
  return {
    active: null,
    previewPosesKinetra: {},
    previewPosesStageYUp: {},
    snap: config.snap,
    axisLock: config.axisLock,
    twoHandPivotMode: config.twoHandPivotMode,
    lastOutcome: null,
    rotateCount: 0,
    commitCount: 0,
    cancelCount: 0,
    revision: 0,
  };
}

function createIdleOutcome(): XRRotateReleaseOutcome {
  return {
    status: "idle",
    mode: null,
    primaryHand: null,
    secondaryHand: null,
    inputKind: null,
    instanceId: null,
    angleSnapped: false,
    snapStepDeg: null,
    totalAngleRad: 0,
    totalAngleDeg: 0,
    finalPoseKinetra: null,
    finalPoseStageYUp: null,
    movedInstanceIds: [],
    command: null,
    publish: null,
    cancelReason: null,
  };
}

function findInstance(project: Project | null | undefined, instanceId: string): Instance | null {
  for (const inst of project?.design?.instances ?? []) {
    if (inst.id === instanceId) return inst;
  }
  return null;
}

function otherHand(hand: XRGrabHand): XRGrabHand {
  return hand === "left" ? "right" : "left";
}

function buildGrabConfigView(config: XRRotateConfig): XRGrabConfig {
  return {
    ...DEFAULT_XR_GRAB_CONFIG,
    directGrabRadiusStageM: config.directGrabRadiusStageM,
    rayMaxDistanceStageM: config.rayMaxDistanceStageM,
    allowDirectGrab: config.allowDirectGrab,
    allowRayGrab: config.allowRayGrab,
  };
}

export class XRRotateController {
  private config: XRRotateConfig;
  private state: XRRotateState;

  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly getProjectContextFn?: () => XRRotateProjectContext;
  private readonly idGen: CommandIdGenerator;
  private readonly poseProvenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onStateChange?: (state: XRRotateState) => void;
  private readonly onRelease?: (outcome: XRRotateReleaseOutcome) => void;
  private readonly listeners = new Set<(state: XRRotateState) => void>();

  private readonly handEngaged: Record<XRGrabHand, boolean> = {
    left: false,
    right: false,
  };

  private cachedProjectRef: Project | null | undefined = undefined;
  private cachedPickables: readonly PickableInstance[] = [];

  constructor(options: XRRotateControllerOptions = {}) {
    const snap: XRRotateSnapConfig = Object.freeze({
      ...DEFAULT_XR_ROTATE_SNAP_CONFIG,
      ...options.config?.snap,
    });
    this.config = Object.freeze({
      ...DEFAULT_XR_ROTATE_CONFIG,
      ...options.config,
      snap,
    });
    this.state = createInitialRotateState(this.config);
    this.sharedScene = options.sharedScene ?? null;
    this.workbench = options.workbench ?? null;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.getProjectContextFn = options.getProjectContext;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-rotate");
    this.poseProvenance = options.poseProvenance;
    this.onPublish = options.onPublish;
    this.onStateChange = options.onStateChange;
    this.onRelease = options.onRelease;
  }

  get currentState(): XRRotateState {
    return this.state;
  }

  get currentConfig(): XRRotateConfig {
    return this.config;
  }

  updateConfig(
    patch: Partial<Omit<XRRotateConfig, "snap">> & {
      readonly snap?: Partial<XRRotateSnapConfig>;
    },
  ): XRRotateConfig {
    const nextSnap: XRRotateSnapConfig = patch.snap
      ? Object.freeze({ ...this.config.snap, ...patch.snap })
      : this.config.snap;
    this.config = Object.freeze({
      ...this.config,
      ...patch,
      snap: nextSnap,
    });
    this.commitState({
      active: this.state.active,
      workbenchTransform: this.resolveWorkbenchTransform({}),
    });
    return this.config;
  }

  /** Configure discrete angle snapping (`enabled`, `stepDeg` such as `15`, `45`, or `90`). */
  setAngleSnap(snap: Partial<XRRotateSnapConfig>): XRRotateSnapConfig {
    return this.updateConfig({ snap }).snap;
  }

  /** Toggle angle snapping on/off while preserving the configured step (default `15°`). */
  toggleAngleSnap(enabled?: boolean): XRRotateSnapConfig {
    return this.setAngleSnap({ enabled: enabled ?? !this.config.snap.enabled });
  }

  /** Configure world-space axis lock (`"free" | "x" | "y" | "z"`). */
  setAxisLock(axisLock: XRRotateAxisLock): XRRotateAxisLock {
    return this.updateConfig({ axisLock }).axisLock;
  }

  /** Configure pivot mode for two-hand rotation (`"part-origin" | "two-hand-midpoint"`). */
  setTwoHandPivotMode(twoHandPivotMode: XRRotatePivotMode): XRRotatePivotMode {
    return this.updateConfig({ twoHandPivotMode }).twoHandPivotMode;
  }

  subscribe(listener: (state: XRRotateState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Imperatively begin a one-hand wrist twist rotation session on `instanceId`.
   * Zero-jump guarantee: at start, `currentPoseKinetra === initialPoseKinetra`.
   */
  beginWristTwist(params: XRBeginWristTwistParams): XRRotateActiveSession | null {
    if (this.state.active) return null;
    if (!isFinitePose(params.handStagePoseYUp)) return null;

    const ctx = this.resolveProjectContext({ project: params.project });
    const transform = this.resolveWorkbenchTransform({ workbenchTransform: params.workbenchTransform });
    const pickable = this.resolvePickables(ctx.project).find((p) => p.id === params.instanceId);
    if (!pickable) return null;

    const initialPose = normalizeKinetraPose(pickable.position, pickable.orientation);
    const primaryPoseKinetra = stageHandPoseToKinetra(params.handStagePoseYUp, transform);
    const connectedStartPoses = this.collectCarriedStartPoses(ctx.project, pickable.id);
    const previewPosesKinetra = computeCarriedAssemblyPoses({
      rootInstanceId: pickable.id,
      startRootPose: initialPose,
      currentRootPose: initialPose,
      members: connectedStartPoses,
    });

    const timeMs = params.timeMs ?? 0;
    const session: XRRotateActiveSession = {
      instanceId: pickable.id,
      partId: pickable.partId,
      partName: pickable.partName,
      mode: "wrist-twist",
      primaryHand: params.hand,
      secondaryHand: null,
      inputKind: params.inputKind,
      initialPoseKinetra: initialPose,
      phaseStartPoseKinetra: initialPose,
      currentPoseKinetra: initialPose,
      currentPoseStageYUp: kinetraPoseToStageYUp(initialPose.position, initialPose.orientation, transform),
      pivotKinetra: initialPose.position,
      primaryAnchorKinetra: {
        hand: params.hand,
        inputKind: params.inputKind,
        poseKinetra: primaryPoseKinetra,
      },
      secondaryAnchorKinetra: null,
      lastDelta: createIdentityRotateDelta(this.config.snap),
      connectedStartPoses,
      previewPosesKinetra,
      startedAtMs: timeMs,
      lastUpdatedAtMs: timeMs,
    };

    this.handEngaged[params.hand] = true;
    this.commitState({
      active: session,
      workbenchTransform: transform,
      rotateIncrement: 1,
    });
    return session;
  }

  /**
   * Update an active one-hand wrist twist rotation from the current XR stage hand/controller pose.
   * Emits zero commands and never mutates `Project`.
   */
  updateWristTwist(
    handStagePoseYUp: XRPoseTransform,
    options: XRRotateStepOptions = {},
  ): XRRotateActiveSession | null {
    const active = this.state.active;
    if (!active || active.mode !== "wrist-twist") return null;

    const transform = this.resolveWorkbenchTransform(options);
    if (!isFinitePose(handStagePoseYUp)) {
      this.cancelRotation("invalid_pose", transform);
      return null;
    }

    const ctx = this.resolveProjectContext(options);
    if (ctx.project && !findInstance(ctx.project, active.instanceId)) {
      this.cancelRotation("target_removed", transform);
      return null;
    }

    const snap = this.resolveEffectiveSnap(options.snapOverride);
    const currentHandKinetra = stageHandPoseToKinetra(handStagePoseYUp, transform);
    const delta = computeWristTwistDeltaKinetra({
      startHandQuatKinetra: active.primaryAnchorKinetra.poseKinetra.orientation,
      currentHandQuatKinetra: currentHandKinetra.orientation,
      wristTwistGain: this.config.wristTwistGain,
      snap,
      axisLock: this.config.axisLock,
    });

    return this.applyDeltaToActiveSession(
      active,
      delta,
      transform,
      options.timeMs ?? active.lastUpdatedAtMs,
    );
  }

  /**
   * Imperatively begin a two-hand rotation session on `instanceId`.
   * Rejects degenerate hand separation below `minTwoHandSeparationStageM`.
   */
  beginTwoHandRotate(params: XRBeginTwoHandRotateParams): XRRotateActiveSession | null {
    if (this.state.active) return null;
    if (params.primaryHand === params.secondaryHand) return null;
    if (!isFinitePose(params.primaryStagePoseYUp) || !isFinitePose(params.secondaryStagePoseYUp)) {
      return null;
    }

    const stageSpan = Math.hypot(
      params.secondaryStagePoseYUp.position.x - params.primaryStagePoseYUp.position.x,
      params.secondaryStagePoseYUp.position.y - params.primaryStagePoseYUp.position.y,
      params.secondaryStagePoseYUp.position.z - params.primaryStagePoseYUp.position.z,
    );
    if (stageSpan < this.config.minTwoHandSeparationStageM) {
      return null;
    }

    const ctx = this.resolveProjectContext({ project: params.project });
    const transform = this.resolveWorkbenchTransform({ workbenchTransform: params.workbenchTransform });
    const pickable = this.resolvePickables(ctx.project).find((p) => p.id === params.instanceId);
    if (!pickable) return null;

    const initialPose = normalizeKinetraPose(pickable.position, pickable.orientation);
    const primaryPoseKinetra = stageHandPoseToKinetra(params.primaryStagePoseYUp, transform);
    const secondaryPoseKinetra = stageHandPoseToKinetra(params.secondaryStagePoseYUp, transform);
    const pivotKinetra =
      this.config.twoHandPivotMode === "two-hand-midpoint"
        ? midpointVec3(primaryPoseKinetra.position, secondaryPoseKinetra.position)
        : initialPose.position;

    const connectedStartPoses = this.collectCarriedStartPoses(ctx.project, pickable.id);
    const previewPosesKinetra = computeCarriedAssemblyPoses({
      rootInstanceId: pickable.id,
      startRootPose: initialPose,
      currentRootPose: initialPose,
      members: connectedStartPoses,
    });

    const timeMs = params.timeMs ?? 0;
    const session: XRRotateActiveSession = {
      instanceId: pickable.id,
      partId: pickable.partId,
      partName: pickable.partName,
      mode: "two-hand",
      primaryHand: params.primaryHand,
      secondaryHand: params.secondaryHand,
      inputKind: params.inputKind,
      initialPoseKinetra: initialPose,
      phaseStartPoseKinetra: initialPose,
      currentPoseKinetra: initialPose,
      currentPoseStageYUp: kinetraPoseToStageYUp(initialPose.position, initialPose.orientation, transform),
      pivotKinetra,
      primaryAnchorKinetra: {
        hand: params.primaryHand,
        inputKind: params.inputKind,
        poseKinetra: primaryPoseKinetra,
      },
      secondaryAnchorKinetra: {
        hand: params.secondaryHand,
        inputKind: params.inputKind,
        poseKinetra: secondaryPoseKinetra,
      },
      lastDelta: createIdentityRotateDelta(this.config.snap),
      connectedStartPoses,
      previewPosesKinetra,
      startedAtMs: timeMs,
      lastUpdatedAtMs: timeMs,
    };

    this.handEngaged[params.primaryHand] = true;
    this.handEngaged[params.secondaryHand] = true;
    this.commitState({
      active: session,
      workbenchTransform: transform,
      rotateIncrement: 1,
    });
    return session;
  }

  /**
   * Promote an active one-hand wrist twist into a seamless two-hand rotation session when the
   * opposite hand engages. Preserves `initialPoseKinetra` so cancel still rolls back the entire gesture.
   */
  promoteToTwoHand(params: {
    readonly primaryStagePoseYUp: XRPoseTransform;
    readonly secondaryStagePoseYUp: XRPoseTransform;
    readonly secondaryInputKind?: XRGrabInputKind;
    readonly timeMs?: number;
    readonly workbenchTransform?: WorkbenchTransform;
  }): XRRotateActiveSession | null {
    const active = this.state.active;
    if (!active || active.mode !== "wrist-twist") return null;
    if (!isFinitePose(params.primaryStagePoseYUp) || !isFinitePose(params.secondaryStagePoseYUp)) {
      return null;
    }

    const stageSpan = Math.hypot(
      params.secondaryStagePoseYUp.position.x - params.primaryStagePoseYUp.position.x,
      params.secondaryStagePoseYUp.position.y - params.primaryStagePoseYUp.position.y,
      params.secondaryStagePoseYUp.position.z - params.primaryStagePoseYUp.position.z,
    );
    if (stageSpan < this.config.minTwoHandSeparationStageM) {
      return null;
    }

    const transform = this.resolveWorkbenchTransform({ workbenchTransform: params.workbenchTransform });
    const secHand = otherHand(active.primaryHand);
    const primaryPoseKinetra = stageHandPoseToKinetra(params.primaryStagePoseYUp, transform);
    const secondaryPoseKinetra = stageHandPoseToKinetra(params.secondaryStagePoseYUp, transform);
    const pivotKinetra =
      this.config.twoHandPivotMode === "two-hand-midpoint"
        ? midpointVec3(primaryPoseKinetra.position, secondaryPoseKinetra.position)
        : active.currentPoseKinetra.position;

    const promoted: XRRotateActiveSession = {
      ...active,
      mode: "two-hand",
      secondaryHand: secHand,
      phaseStartPoseKinetra: active.currentPoseKinetra,
      pivotKinetra,
      primaryAnchorKinetra: {
        hand: active.primaryHand,
        inputKind: active.primaryAnchorKinetra.inputKind,
        poseKinetra: primaryPoseKinetra,
      },
      secondaryAnchorKinetra: {
        hand: secHand,
        inputKind: params.secondaryInputKind ?? active.inputKind,
        poseKinetra: secondaryPoseKinetra,
      },
      lastDelta: createIdentityRotateDelta(this.config.snap),
      lastUpdatedAtMs: params.timeMs ?? active.lastUpdatedAtMs,
    };

    this.handEngaged[secHand] = true;
    this.commitState({
      active: promoted,
      workbenchTransform: transform,
    });
    return promoted;
  }

  /**
   * Update an active two-hand rotation from both hands' current XR stage poses.
   * If hand separation collapses below `minTwoHandSeparationStageM`, holds the last valid pose
   * without throwing or introducing NaN drift.
   */
  updateTwoHandRotate(
    primaryStagePoseYUp: XRPoseTransform,
    secondaryStagePoseYUp: XRPoseTransform,
    options: XRRotateStepOptions = {},
  ): XRRotateActiveSession | null {
    const active = this.state.active;
    if (!active || active.mode !== "two-hand" || !active.secondaryAnchorKinetra) return null;

    const transform = this.resolveWorkbenchTransform(options);
    if (!isFinitePose(primaryStagePoseYUp) || !isFinitePose(secondaryStagePoseYUp)) {
      this.cancelRotation("invalid_pose", transform);
      return null;
    }

    const ctx = this.resolveProjectContext(options);
    if (ctx.project && !findInstance(ctx.project, active.instanceId)) {
      this.cancelRotation("target_removed", transform);
      return null;
    }

    const stageSpan = Math.hypot(
      secondaryStagePoseYUp.position.x - primaryStagePoseYUp.position.x,
      secondaryStagePoseYUp.position.y - primaryStagePoseYUp.position.y,
      secondaryStagePoseYUp.position.z - primaryStagePoseYUp.position.z,
    );
    if (stageSpan < this.config.minTwoHandSeparationStageM) {
      // Hands temporarily too close: keep last valid preview pose without jitter.
      return active;
    }

    const scale = Math.max(transform.scale, 1e-6);
    const minSepKinetra = this.config.minTwoHandSeparationStageM / scale;
    const snap = this.resolveEffectiveSnap(options.snapOverride);
    const currPrimary = stageHandPoseToKinetra(primaryStagePoseYUp, transform);
    const currSecondary = stageHandPoseToKinetra(secondaryStagePoseYUp, transform);

    const delta = computeTwoHandRotationDeltaKinetra({
      startPrimaryKinetra: active.primaryAnchorKinetra.poseKinetra,
      startSecondaryKinetra: active.secondaryAnchorKinetra.poseKinetra,
      currentPrimaryKinetra: currPrimary,
      currentSecondaryKinetra: currSecondary,
      minSeparationKinetraM: minSepKinetra,
      includeTwoHandRoll: this.config.includeTwoHandRoll,
      snap,
      axisLock: this.config.axisLock,
    });
    if (!delta) {
      return active;
    }

    return this.applyDeltaToActiveSession(
      active,
      delta,
      transform,
      options.timeMs ?? active.lastUpdatedAtMs,
    );
  }

  /**
   * Process one XR frame of hand/controller samples (`left` and/or `right`) for unified
   * one-hand wrist twist and two-hand rotation lifecycle.
   *
   * State transitions:
   * - Tracking loss on any participating hand → cancels and rolls back with zero commands.
   * - `cancelPressed` on any participating hand → cancels and rolls back with zero commands.
   * - No active session + 1 hand rising edge hitting a part → begins `wrist-twist`.
   * - No active session + 2 hands rising edge hitting/near a part → begins `two-hand`.
   * - Active `wrist-twist` + second hand rising edge → seamlessly promotes to `two-hand`.
   * - Active `two-hand` + one hand released while the other remains engaged → seamlessly demotes
   *   back to `wrist-twist` anchored at the current orientation (so the user can fine-tune or
   *   release both hands cleanly without jumping).
   * - All participating hands released → commits ONE atomic `Publish` (`origin: "xr"`) with
   *   `move_instance` (or `CommandBatch`), or returns `noop` if unchanged.
   */
  stepFrame(
    samples: readonly XRRotateInputSample[],
    options: XRRotateStepOptions = {},
  ): XRRotateReleaseOutcome | null {
    const timeMs = options.timeMs ?? 0;
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);
    const grabCfg = buildGrabConfigView(this.config);

    const pointersByHand: Partial<Record<XRGrabHand, XRResolvedPointer>> = {};
    const prevEngaged: Record<XRGrabHand, boolean> = {
      left: this.handEngaged.left,
      right: this.handEngaged.right,
    };
    let snapModifierActive = false;

    for (const sample of samples) {
      const pointer = resolveGrabInputPointer(sample, prevEngaged[sample.hand], grabCfg);
      pointersByHand[sample.hand] = pointer;
      this.handEngaged[sample.hand] = pointer.tracked && pointer.engaged;
      if (sample.snapModifierPressed) {
        snapModifierActive = true;
      }
    }

    const effectiveStepOptions: XRRotateStepOptions = snapModifierActive
      ? {
          ...options,
          snapOverride: {
            ...options.snapOverride,
            enabled: true,
          },
        }
      : options;

    const active = this.state.active;

    // 1. If a rotation is active, check target presence, tracking loss, and cancel buttons first.
    if (active) {
      if (ctx.project && !findInstance(ctx.project, active.instanceId)) {
        return this.cancelRotation("target_removed", transform);
      }

      const pPrimary = pointersByHand[active.primaryHand];
      const pSecondary = active.secondaryHand ? pointersByHand[active.secondaryHand] : undefined;
      const pOther = pointersByHand[otherHand(active.primaryHand)];

      if ((pPrimary && !pPrimary.tracked) || (pSecondary && !pSecondary.tracked)) {
        return this.cancelRotation("tracking_lost", transform);
      }
      if (pPrimary?.cancelPressed || pSecondary?.cancelPressed || pOther?.cancelPressed) {
        return this.cancelRotation("user_cancel", transform);
      }

      if (active.mode === "wrist-twist") {
        const primaryStillEngaged = pPrimary ? pPrimary.engaged : this.handEngaged[active.primaryHand];
        const secondHandId = otherHand(active.primaryHand);
        const secondJustEngaged = Boolean(
          pOther && pOther.tracked && pOther.engaged && !prevEngaged[secondHandId],
        );

        if (primaryStillEngaged && secondJustEngaged && pPrimary && pOther) {
          // Promote 1-hand -> 2-hand seamlessly.
          const promoted = this.promoteToTwoHand({
            primaryStagePoseYUp: pPrimary.poseStageYUp,
            secondaryStagePoseYUp: pOther.poseStageYUp,
            secondaryInputKind: pOther.inputKind,
            timeMs,
            workbenchTransform: transform,
          });
          if (promoted) {
            return null;
          }
        }

        if (primaryStillEngaged) {
          if (pPrimary) {
            this.updateWristTwist(pPrimary.poseStageYUp, { ...effectiveStepOptions, timeMs });
          }
          return null;
        }

        // Primary hand released: apply final pose if supplied, then commit.
        if (pPrimary) {
          this.updateWristTwist(pPrimary.poseStageYUp, { ...effectiveStepOptions, timeMs });
        }
        return this.commitRotation(effectiveStepOptions);
      }

      // Active two-hand mode
      const secHand = active.secondaryHand!;
      const primaryStillEngaged = pPrimary ? pPrimary.engaged : this.handEngaged[active.primaryHand];
      const secondaryStillEngaged = pSecondary ? pSecondary.engaged : this.handEngaged[secHand];

      if (primaryStillEngaged && secondaryStillEngaged) {
        if (pPrimary && pSecondary) {
          this.updateTwoHandRotate(pPrimary.poseStageYUp, pSecondary.poseStageYUp, {
            ...effectiveStepOptions,
            timeMs,
          });
        }
        return null;
      }

      if (!primaryStillEngaged && !secondaryStillEngaged) {
        // Both hands released in the same frame → update with final poses if valid and commit.
        if (pPrimary && pSecondary) {
          this.updateTwoHandRotate(pPrimary.poseStageYUp, pSecondary.poseStageYUp, {
            ...effectiveStepOptions,
            timeMs,
          });
        }
        return this.commitRotation(effectiveStepOptions);
      }

      // Exactly one hand stayed engaged → demote seamlessly to one-hand wrist twist with zero jump.
      const remainingHand = primaryStillEngaged ? active.primaryHand : secHand;
      const remainingPointer = pointersByHand[remainingHand];
      if (remainingPointer && remainingPointer.tracked) {
        this.demoteTwoHandToWristTwist(remainingHand, remainingPointer, transform, timeMs);
      }
      return null;
    }

    // 2. Idle: look for rising-edge engagement on a pickable part.
    const pickables = this.resolvePickables(ctx.project);
    if (pickables.length === 0) return null;

    const engagedHands: XRResolvedPointer[] = [];
    const risingHands: XRResolvedPointer[] = [];
    for (const hand of XR_GRAB_HANDS) {
      const ptr = pointersByHand[hand];
      if (!ptr || !ptr.tracked || !ptr.engaged) continue;
      engagedHands.push(ptr);
      if (!prevEngaged[hand]) {
        risingHands.push(ptr);
      }
    }

    if (risingHands.length === 0) {
      return null;
    }

    // If both hands are engaged together and at least one hit a target, start directly in two-hand mode.
    if (engagedHands.length === 2) {
      const leftPtr = pointersByHand.left!;
      const rightPtr = pointersByHand.right!;
      const candLeft = findGrabCandidate({
        pointer: leftPtr,
        pickables,
        workbenchTransform: transform,
        config: grabCfg,
      });
      const candRight = findGrabCandidate({
        pointer: rightPtr,
        pickables,
        workbenchTransform: transform,
        config: grabCfg,
      });
      const chosen = candRight ?? candLeft;
      if (chosen) {
        const startedTwoHand = this.beginTwoHandRotate({
          primaryHand: "left",
          secondaryHand: "right",
          inputKind: leftPtr.inputKind,
          primaryStagePoseYUp: leftPtr.poseStageYUp,
          secondaryStagePoseYUp: rightPtr.poseStageYUp,
          instanceId: chosen.instanceId,
          timeMs,
          project: ctx.project,
          workbenchTransform: transform,
        });
        if (startedTwoHand) {
          return null;
        }
      }
    }

    // Otherwise start one-hand wrist twist on the first rising hand hitting a target.
    for (const ptr of risingHands) {
      const candidate = findGrabCandidate({
        pointer: ptr,
        pickables,
        workbenchTransform: transform,
        config: grabCfg,
      });
      if (candidate) {
        this.beginWristTwist({
          hand: ptr.hand,
          inputKind: ptr.inputKind,
          handStagePoseYUp: ptr.poseStageYUp,
          instanceId: candidate.instanceId,
          timeMs,
          project: ctx.project,
          workbenchTransform: transform,
        });
        return null;
      }
    }

    return null;
  }

  /**
   * Commit the active rotation session and emit ONE atomic `Publish` message (`origin: "xr"`).
   * If total pose change is within epsilon, emits zero commands and returns `status: "noop"`.
   */
  commitRotation(options: XRRotateStepOptions = {}): XRRotateReleaseOutcome {
    const active = this.state.active;
    this.handEngaged.left = false;
    this.handEngaged.right = false;

    if (!active) {
      return createIdleOutcome();
    }

    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);

    if (ctx.project && !findInstance(ctx.project, active.instanceId)) {
      return this.cancelRotation("target_removed", transform);
    }

    const totalRad = totalRotationAngleRad(
      active.initialPoseKinetra.orientation,
      active.currentPoseKinetra.orientation,
    );
    const totalDeg = radToDeg(totalRad);

    // No-op guard: releasing without net change produces zero commands and no empty undo entry.
    if (!hasRotationChangedBeyondTolerance(active.initialPoseKinetra, active.currentPoseKinetra, this.config)) {
      const noopOutcome: XRRotateReleaseOutcome = {
        status: "noop",
        mode: active.mode,
        primaryHand: active.primaryHand,
        secondaryHand: active.secondaryHand,
        inputKind: active.inputKind,
        instanceId: active.instanceId,
        angleSnapped: active.lastDelta.angleSnapped,
        snapStepDeg: active.lastDelta.snapStepDeg,
        totalAngleRad: 0,
        totalAngleDeg: 0,
        finalPoseKinetra: active.initialPoseKinetra,
        finalPoseStageYUp: kinetraPoseToStageYUp(
          active.initialPoseKinetra.position,
          active.initialPoseKinetra.orientation,
          transform,
        ),
        movedInstanceIds: [],
        command: null,
        publish: null,
        cancelReason: null,
      };

      this.commitState({
        active: null,
        workbenchTransform: transform,
        lastOutcome: noopOutcome,
      });
      this.onRelease?.(noopOutcome);
      return noopOutcome;
    }

    const orderedIds = this.resolveOrderedMovedInstanceIds(active);
    const built = buildXrRotatePublish({
      commandId: this.idGen.next("xr-rotate"),
      baseRevision: ctx.baseRevision,
      posesByInstanceId: active.previewPosesKinetra,
      orderedInstanceIds: orderedIds,
      mode: active.mode,
      inputKind: active.inputKind,
      angleSnapped: active.lastDelta.angleSnapped,
      snapStepDeg: active.lastDelta.snapStepDeg,
      poseProvenance: this.poseProvenance,
    });

    if (!built) {
      return this.cancelRotation("invalid_pose", transform);
    }

    const publish = this.dispatchPublish(built.publish);
    const outcome: XRRotateReleaseOutcome = {
      status: "committed",
      mode: active.mode,
      primaryHand: active.primaryHand,
      secondaryHand: active.secondaryHand,
      inputKind: active.inputKind,
      instanceId: active.instanceId,
      angleSnapped: active.lastDelta.angleSnapped,
      snapStepDeg: active.lastDelta.snapStepDeg,
      totalAngleRad: totalRad,
      totalAngleDeg: totalDeg,
      finalPoseKinetra: active.currentPoseKinetra,
      finalPoseStageYUp: active.currentPoseStageYUp,
      movedInstanceIds: built.movedInstanceIds,
      command: built.command,
      publish,
      cancelReason: null,
    };

    this.commitState({
      active: null,
      workbenchTransform: transform,
      lastOutcome: outcome,
      commitIncrement: 1,
    });
    this.onRelease?.(outcome);
    return outcome;
  }

  /**
   * Cancel the active rotation session, roll back preview state to `initialPoseKinetra`,
   * and emit zero Core commands.
   */
  cancelRotation(
    reason: XRRotateCancelReason = "user_cancel",
    workbenchTransform?: WorkbenchTransform,
  ): XRRotateReleaseOutcome {
    const active = this.state.active;
    this.handEngaged.left = false;
    this.handEngaged.right = false;

    if (!active) {
      return createIdleOutcome();
    }

    const transform = this.resolveWorkbenchTransform({ workbenchTransform });
    const outcome: XRRotateReleaseOutcome = {
      status: "cancelled",
      mode: active.mode,
      primaryHand: active.primaryHand,
      secondaryHand: active.secondaryHand,
      inputKind: active.inputKind,
      instanceId: active.instanceId,
      angleSnapped: false,
      snapStepDeg: null,
      totalAngleRad: 0,
      totalAngleDeg: 0,
      finalPoseKinetra: active.initialPoseKinetra,
      finalPoseStageYUp: kinetraPoseToStageYUp(
        active.initialPoseKinetra.position,
        active.initialPoseKinetra.orientation,
        transform,
      ),
      movedInstanceIds: [],
      command: null,
      publish: null,
      cancelReason: reason,
    };

    this.commitState({
      active: null,
      workbenchTransform: transform,
      lastOutcome: outcome,
      cancelIncrement: 1,
    });
    this.onRelease?.(outcome);
    return outcome;
  }

  dispose(): void {
    this.cancelRotation("session_ended");
    this.listeners.clear();
  }

  private applyDeltaToActiveSession(
    active: XRRotateActiveSession,
    delta: XRRotateDeltaResult,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRRotateActiveSession {
    const nextPoseKinetra = evaluateRotatedPoseKinetra({
      phaseStartPoseKinetra: active.phaseStartPoseKinetra,
      pivotKinetra: active.pivotKinetra,
      appliedDeltaQuat: delta.appliedDeltaQuat,
    });

    const previewPosesKinetra = computeCarriedAssemblyPoses({
      rootInstanceId: active.instanceId,
      startRootPose: active.initialPoseKinetra,
      currentRootPose: nextPoseKinetra,
      members: active.connectedStartPoses,
    });

    const updated: XRRotateActiveSession = {
      ...active,
      currentPoseKinetra: nextPoseKinetra,
      currentPoseStageYUp: kinetraPoseToStageYUp(
        nextPoseKinetra.position,
        nextPoseKinetra.orientation,
        transform,
      ),
      lastDelta: delta,
      previewPosesKinetra,
      lastUpdatedAtMs: timeMs,
    };

    this.commitState({
      active: updated,
      workbenchTransform: transform,
    });
    return updated;
  }

  private demoteTwoHandToWristTwist(
    remainingHand: XRGrabHand,
    remainingPointer: XRResolvedPointer,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRRotateActiveSession | null {
    const active = this.state.active;
    if (!active) return null;

    const remainingAnchor: XRRotateHandAnchorKinetra = {
      hand: remainingHand,
      inputKind: remainingPointer.inputKind,
      poseKinetra: stageHandPoseToKinetra(remainingPointer.poseStageYUp, transform),
    };

    const demoted: XRRotateActiveSession = {
      ...active,
      mode: "wrist-twist",
      primaryHand: remainingHand,
      secondaryHand: null,
      inputKind: remainingPointer.inputKind,
      phaseStartPoseKinetra: active.currentPoseKinetra,
      pivotKinetra: active.currentPoseKinetra.position,
      primaryAnchorKinetra: remainingAnchor,
      secondaryAnchorKinetra: null,
      lastDelta: createIdentityRotateDelta(this.config.snap),
      lastUpdatedAtMs: timeMs,
    };

    this.commitState({
      active: demoted,
      workbenchTransform: transform,
    });
    return demoted;
  }

  private resolveEffectiveSnap(override?: Partial<XRRotateSnapConfig>): XRRotateSnapConfig {
    if (!override) return this.config.snap;
    return {
      enabled: override.enabled ?? this.config.snap.enabled,
      stepDeg: override.stepDeg ?? this.config.snap.stepDeg,
    };
  }

  private resolveProjectContext(
    options: Pick<XRRotateStepOptions, "project" | "baseRevision">,
  ): XRRotateProjectContext {
    if (options.project !== undefined) {
      return {
        project: options.project,
        baseRevision:
          options.baseRevision ??
          this.getProjectContextFn?.().baseRevision ??
          this.sharedScene?.documentState.revision ??
          0,
      };
    }
    if (this.getProjectContextFn) {
      const ctx = this.getProjectContextFn();
      return {
        project: ctx.project,
        baseRevision: options.baseRevision ?? ctx.baseRevision,
      };
    }
    return {
      project: this.sharedScene?.documentState.project ?? null,
      baseRevision: options.baseRevision ?? this.sharedScene?.documentState.revision ?? 0,
    };
  }

  private resolveWorkbenchTransform(
    options: Pick<XRRotateStepOptions, "workbenchTransform">,
  ): WorkbenchTransform {
    if (options.workbenchTransform) {
      return options.workbenchTransform;
    }
    if (this.getWorkbenchTransformFn) {
      return this.getWorkbenchTransformFn();
    }
    if (this.workbench) {
      return this.workbench.currentState.transform;
    }
    return IDENTITY_WORKBENCH_TRANSFORM;
  }

  private resolvePickables(project: Project | null | undefined): readonly PickableInstance[] {
    if (project === this.cachedProjectRef) {
      return this.cachedPickables;
    }
    this.cachedProjectRef = project;
    this.cachedPickables = project ? buildPickableInstances(project) : [];
    return this.cachedPickables;
  }

  private collectCarriedStartPoses(
    project: Project | null | undefined,
    rootInstanceId: string,
  ): readonly InstancePoseSnapshot[] {
    if (!this.config.rotateConnectedAssembly || !project) {
      return [];
    }
    const connected = collectConnectedInstances(project, rootInstanceId);
    const result: InstancePoseSnapshot[] = [];
    for (const inst of project.design?.instances ?? []) {
      if (!connected.has(inst.id)) continue;
      result.push({
        id: inst.id,
        position: { ...inst.pose.position },
        orientation: normalizeQuat(inst.pose.orientation),
      });
    }
    return result;
  }

  private resolveOrderedMovedInstanceIds(session: XRRotateActiveSession): readonly string[] {
    if (session.connectedStartPoses.length > 0) {
      return session.connectedStartPoses.map((m) => m.id);
    }
    return [session.instanceId];
  }

  private dispatchPublish(message: Publish): Publish {
    let emitted = message;
    if (this.sharedScene) {
      emitted = this.sharedScene.publishXrCommand(message.command, message.id);
    }
    this.onPublish?.(emitted);
    return emitted;
  }

  private commitState(params: {
    readonly active: XRRotateActiveSession | null;
    readonly workbenchTransform: WorkbenchTransform;
    readonly lastOutcome?: XRRotateReleaseOutcome | null;
    readonly rotateIncrement?: number;
    readonly commitIncrement?: number;
    readonly cancelIncrement?: number;
  }): XRRotateState {
    const previewPosesKinetra: Record<string, XRRotatePoseKinetra> = {};
    const previewPosesStageYUp: Record<string, XRPoseTransform> = {};

    if (params.active) {
      for (const [instId, kPose] of Object.entries(params.active.previewPosesKinetra)) {
        previewPosesKinetra[instId] = kPose;
        previewPosesStageYUp[instId] = kinetraPoseToStageYUp(
          kPose.position,
          kPose.orientation,
          params.workbenchTransform,
        );
      }
    }

    const next: XRRotateState = {
      active: params.active,
      previewPosesKinetra,
      previewPosesStageYUp,
      snap: this.config.snap,
      axisLock: this.config.axisLock,
      twoHandPivotMode: this.config.twoHandPivotMode,
      lastOutcome: params.lastOutcome !== undefined ? params.lastOutcome : this.state.lastOutcome,
      rotateCount: this.state.rotateCount + (params.rotateIncrement ?? 0),
      commitCount: this.state.commitCount + (params.commitIncrement ?? 0),
      cancelCount: this.state.cancelCount + (params.cancelIncrement ?? 0),
      revision: this.state.revision + 1,
    };

    this.state = next;
    this.onStateChange?.(next);
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}
