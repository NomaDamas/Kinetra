import type { Instance, PartDef, Project, Publish } from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import type { InstancePoseSnapshot } from "../../gizmo/lifecycle.ts";
import { collectConnectedInstances } from "../../snap/matcher.ts";
import { commitSnapPreview, evaluateSnapPreview, type SnapPreviewState } from "../../snap/session.ts";
import { normalizeQuat } from "../../viewport/math.ts";
import { buildPickableInstances, type PickableInstance } from "../../viewport/picking.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { kinetraPoseToStageYUp, stagePoseYUpToKinetra } from "../workbench/math.ts";
import { buildXrGrabReleasePublish } from "./commands.ts";
import {
  DEFAULT_XR_GRAB_CONFIG,
  XR_GRAB_HANDS,
  type XRGrabActiveSession,
  type XRGrabCancelReason,
  type XRGrabCandidate,
  type XRGrabConfig,
  type XRGrabHand,
  type XRGrabInputSample,
  type XRGrabMode,
  type XRGrabPoseKinetra,
  type XRGrabProjectContext,
  type XRGrabReleaseOutcome,
  type XRGrabState,
  type XRResolvedPointer,
} from "./contract.ts";
import {
  computeCarriedAssemblyPoses,
  computeGrabLocalOffsetKinetra,
  evaluateGrabbedPoseKinetra,
  findGrabCandidate,
  hasPoseChangedBeyondTolerance,
  IDENTITY_WORKBENCH_TRANSFORM,
  isFinitePose,
  normalizeKinetraPose,
  resolveGrabInputPointer,
} from "./math.ts";

/**
 * Stateful WebXR Grab & Release Controller (`XR-02a`, Issue #209).
 *
 * Responsibilities:
 * 1. Unified hand-tracking (thumb-index pinch) and tracked-controller (grip squeeze / trigger)
 *    grab lifecycle for both left and right hands independently.
 * 2. Direct proximity grabbing and ray-cast grabbing, both workbench-scale & yaw aware.
 * 3. Drift-free rigid pose tracking in canonical Kinetra +Z-up SI metres + unit quaternions
 *    (zero Project mutation during hold, zero commands emitted mid-drag; rules D1 & I4).
 * 4. Optional snap-point evaluation during hold and atomic snap + joint commit on release
 *    reusing `@kinetra/studio`'s canonical `src/snap/` rules (`origin: "xr"`).
 * 5. Clean cancel / drop / tracking-loss / session-end rollback restoring local previews and
 *    emitting zero commands.
 * 6. Atomic `Publish` emission (`origin: "xr"`) via either a bound `SharedSceneAdapter` or
 *    `onPublish` callback.
 */

export interface XRGrabControllerOptions {
  readonly config?: Partial<XRGrabConfig>;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly workbench?: XRWorkbenchController | null;
  /** Optional custom workbench transform provider when not binding an `XRWorkbenchController`. */
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  /** Optional custom project/revision provider when not binding a `SharedSceneAdapter`. */
  readonly getProjectContext?: () => XRGrabProjectContext;
  readonly idGenerator?: CommandIdGenerator;
  readonly poseProvenance?: PoseProvenanceOptions;
  /** Called whenever a release commits a `Publish` message (in addition to `sharedScene.publishXrCommand`). */
  readonly onPublish?: (message: Publish) => void;
  readonly onStateChange?: (state: XRGrabState) => void;
  readonly onRelease?: (outcome: XRGrabReleaseOutcome) => void;
}

export interface XRGrabStepOptions {
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRBeginGrabParams {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputSample["inputKind"];
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly instanceId: string;
  readonly mode?: XRGrabMode;
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

function emptyHandRecord<T>(): Record<XRGrabHand, T | null> {
  return { left: null, right: null };
}

function createInitialGrabState(): XRGrabState {
  return {
    hoveredByHand: emptyHandRecord<XRGrabCandidate>(),
    activeByHand: emptyHandRecord<XRGrabActiveSession>(),
    previewPosesKinetra: {},
    previewPosesStageYUp: {},
    lastOutcome: null,
    grabCount: 0,
    commitCount: 0,
    cancelCount: 0,
    revision: 0,
  };
}

function createIdleOutcome(hand: XRGrabHand): XRGrabReleaseOutcome {
  return {
    status: "idle",
    hand,
    instanceId: null,
    inputKind: null,
    mode: null,
    snapped: false,
    finalPoseKinetra: null,
    finalPoseStageYUp: null,
    movedInstanceIds: [],
    command: null,
    publish: null,
    snapCommit: null,
    snapRejection: null,
    cancelReason: null,
  };
}

function findPartDef(project: Project | null | undefined, partId: string): PartDef | null {
  for (const part of project?.design?.parts ?? []) {
    if (part.id === partId) return part;
  }
  return null;
}

function findInstance(project: Project | null | undefined, instanceId: string): Instance | null {
  for (const inst of project?.design?.instances ?? []) {
    if (inst.id === instanceId) return inst;
  }
  return null;
}

export class XRGrabController {
  private config: XRGrabConfig;
  private state: XRGrabState = createInitialGrabState();

  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly getProjectContextFn?: () => XRGrabProjectContext;
  private readonly idGen: CommandIdGenerator;
  private readonly poseProvenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onStateChange?: (state: XRGrabState) => void;
  private readonly onRelease?: (outcome: XRGrabReleaseOutcome) => void;
  private readonly listeners = new Set<(state: XRGrabState) => void>();

  /** Tracks per-hand engaged state for hysteresis even when a hand is empty. */
  private readonly handEngaged: Record<XRGrabHand, boolean> = {
    left: false,
    right: false,
  };

  /** Cached pickables keyed by Project reference so per-frame updates avoid rebuilding unchanged geometry. */
  private cachedProjectRef: Project | null | undefined = undefined;
  private cachedPickables: readonly PickableInstance[] = [];

  constructor(options: XRGrabControllerOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_GRAB_CONFIG,
      ...options.config,
    });
    this.sharedScene = options.sharedScene ?? null;
    this.workbench = options.workbench ?? null;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.getProjectContextFn = options.getProjectContext;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-grab");
    this.poseProvenance = options.poseProvenance;
    this.onPublish = options.onPublish;
    this.onStateChange = options.onStateChange;
    this.onRelease = options.onRelease;
  }

  get currentState(): XRGrabState {
    return this.state;
  }

  get currentConfig(): XRGrabConfig {
    return this.config;
  }

  updateConfig(patch: Partial<XRGrabConfig>): XRGrabConfig {
    this.config = Object.freeze({
      ...this.config,
      ...patch,
    });
    return this.config;
  }

  subscribe(listener: (state: XRGrabState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Process one hand or controller input sample for the current XR frame.
   *
   * State transitions:
   * - Tracking lost while holding → cancels grab and rolls back local preview (zero commands).
   * - `cancelPressed` while holding → cancels grab and rolls back local preview (zero commands).
   * - Rising edge (`!wasEngaged && engaged`) → grabs nearest direct or ray target if not already held by the other hand.
   * - Sustained hold (`engaged && active`) → updates rigid pose in Kinetra SI space (+ optional snap preview).
   * - Falling edge (`!engaged && active`) → releases and emits one atomic `Publish` (`origin: "xr"`) if changed or snapped.
   * - Idle (`!engaged && !active`) → updates hover target for visual highlight.
   */
  stepInput(
    sample: XRGrabInputSample,
    options: XRGrabStepOptions = {},
  ): XRGrabReleaseOutcome | null {
    const hand = sample.hand;
    const timeMs = options.timeMs ?? 0;
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);
    const active = this.state.activeByHand[hand];

    const wasEngaged = this.handEngaged[hand];
    const pointer = resolveGrabInputPointer(sample, wasEngaged, this.config);

    // 1. Tracking loss while holding: safe rollback.
    if (!pointer.tracked) {
      this.handEngaged[hand] = false;
      if (active) {
        return this.cancelGrab(hand, "tracking_lost", transform);
      }
      if (this.state.hoveredByHand[hand] !== null) {
        this.commitState({
          hoveredByHand: { ...this.state.hoveredByHand, [hand]: null },
          activeByHand: this.state.activeByHand,
          workbenchTransform: transform,
        });
      }
      return null;
    }

    // 2. Explicit cancel while holding: rollback without emitting commands.
    if (pointer.cancelPressed && active) {
      this.handEngaged[hand] = pointer.engaged;
      return this.cancelGrab(hand, "user_cancel", transform);
    }

    this.handEngaged[hand] = pointer.engaged;

    // 3. Target removed underneath from Project snapshot while holding: cancel cleanly.
    if (active && ctx.project && !findInstance(ctx.project, active.instanceId)) {
      return this.cancelGrab(hand, "target_removed", transform);
    }

    // 4. Active grab update or release.
    if (active) {
      if (pointer.engaged) {
        this.updateActiveSession(active, pointer.poseStageYUp, ctx.project, transform, timeMs);
        return null;
      }
      return this.releaseGrabInternal(hand, pointer.poseStageYUp, ctx, transform, timeMs);
    }

    // 5. Idle hover & rising-edge grab acquisition.
    const pickables = this.resolvePickables(ctx.project);
    const heldByOtherHand = this.collectHeldInstanceIds(hand);
    const candidate = findGrabCandidate({
      pointer,
      pickables,
      workbenchTransform: transform,
      config: this.config,
      excludedInstanceIds: heldByOtherHand,
    });

    if (pointer.engaged && !wasEngaged && candidate) {
      this.startGrabFromCandidate(pointer, candidate, ctx.project, transform, timeMs);
      return null;
    }

    if (!this.sameCandidate(this.state.hoveredByHand[hand], candidate)) {
      this.commitState({
        hoveredByHand: { ...this.state.hoveredByHand, [hand]: candidate },
        activeByHand: this.state.activeByHand,
        workbenchTransform: transform,
      });
    }

    return null;
  }

  /**
   * Process a batch of hand/controller samples for one XR frame in deterministic order.
   * Returns any release/cancel outcomes produced during this frame.
   */
  stepFrame(
    samples: readonly XRGrabInputSample[],
    options: XRGrabStepOptions = {},
  ): readonly XRGrabReleaseOutcome[] {
    const outcomes: XRGrabReleaseOutcome[] = [];
    for (const sample of samples) {
      const outcome = this.stepInput(sample, options);
      if (outcome) {
        outcomes.push(outcome);
      }
    }
    return outcomes;
  }

  /**
   * Imperatively begin a grab on a specific `instanceId` (useful for `@pmndrs/xr` pointer event hooks
   * and deterministic testing when target selection was performed upstream).
   */
  beginGrab(params: XRBeginGrabParams): XRGrabActiveSession | null {
    const hand = params.hand;
    if (!isFinitePose(params.pointerStagePoseYUp)) {
      return null;
    }
    if (this.state.activeByHand[hand]) {
      return null;
    }
    const heldByOther = this.collectHeldInstanceIds(hand);
    if (heldByOther.has(params.instanceId)) {
      return null;
    }

    const ctx = this.resolveProjectContext({ project: params.project });
    const transform = this.resolveWorkbenchTransform({ workbenchTransform: params.workbenchTransform });
    const pickables = this.resolvePickables(ctx.project);
    const pickable = pickables.find((p) => p.id === params.instanceId);
    if (!pickable) {
      return null;
    }

    const pointer: XRResolvedPointer = {
      hand,
      inputKind: params.inputKind,
      tracked: true,
      poseStageYUp: {
        position: { ...params.pointerStagePoseYUp.position },
        orientation: normalizeQuat(params.pointerStagePoseYUp.orientation),
      },
      rayStageYUp: {
        origin: { ...params.pointerStagePoseYUp.position },
        direction: { x: 0, y: 0, z: -1 },
      },
      pinchDistanceM: null,
      actuatorValue: 1,
      engaged: true,
      cancelPressed: false,
    };

    const candidate: XRGrabCandidate = {
      instanceId: pickable.id,
      partId: pickable.partId,
      partName: pickable.partName,
      mode: params.mode ?? "direct",
      distanceStageM: 0,
      distanceKinetraM: 0,
      hitPointKinetra: pickable.position,
    };

    this.handEngaged[hand] = true;
    return this.startGrabFromCandidate(pointer, candidate, ctx.project, transform, params.timeMs ?? 0);
  }

  /** Imperatively update an active grab from a new XR stage pointer pose. */
  updateGrab(
    hand: XRGrabHand,
    pointerStagePoseYUp: XRPoseTransform,
    options: XRGrabStepOptions = {},
  ): XRGrabActiveSession | null {
    const active = this.state.activeByHand[hand];
    if (!active) return null;
    const transform = this.resolveWorkbenchTransform(options);
    if (!isFinitePose(pointerStagePoseYUp)) {
      this.cancelGrab(hand, "invalid_pose", transform);
      return null;
    }
    const ctx = this.resolveProjectContext(options);
    return this.updateActiveSession(active, pointerStagePoseYUp, ctx.project, transform, options.timeMs ?? active.lastUpdatedAtMs);
  }

  /** Imperatively release an active grab and emit the atomic `origin: "xr"` `Publish` message. */
  releaseGrab(
    hand: XRGrabHand,
    pointerStagePoseYUp?: XRPoseTransform | null,
    options: XRGrabStepOptions = {},
  ): XRGrabReleaseOutcome {
    const active = this.state.activeByHand[hand];
    this.handEngaged[hand] = false;
    if (!active) {
      return createIdleOutcome(hand);
    }
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);
    return this.releaseGrabInternal(
      hand,
      pointerStagePoseYUp ?? null,
      ctx,
      transform,
      options.timeMs ?? active.lastUpdatedAtMs,
    );
  }

  /** Cancel one hand's active grab, discard local preview poses, and emit zero commands. */
  cancelGrab(
    hand: XRGrabHand,
    reason: XRGrabCancelReason = "user_cancel",
    workbenchTransform?: WorkbenchTransform,
    snapRejectionOverride?: SnapPreviewState["rejection"],
  ): XRGrabReleaseOutcome {
    const active = this.state.activeByHand[hand];
    if (!active) {
      return createIdleOutcome(hand);
    }

    const transform = this.resolveWorkbenchTransform({ workbenchTransform });
    const outcome: XRGrabReleaseOutcome = {
      status: reason === "drop_rejected" ? "rejected" : "cancelled",
      hand,
      instanceId: active.instanceId,
      inputKind: active.inputKind,
      mode: active.mode,
      snapped: false,
      finalPoseKinetra: active.startPoseKinetra,
      finalPoseStageYUp: kinetraPoseToStageYUp(
        active.startPoseKinetra.position,
        active.startPoseKinetra.orientation,
        transform,
      ),
      movedInstanceIds: [],
      command: null,
      publish: null,
      snapCommit: null,
      snapRejection:
        snapRejectionOverride !== undefined
          ? snapRejectionOverride
          : (active.snapPreview?.rejection ?? null),
      cancelReason: reason,
    };

    this.commitState({
      hoveredByHand: this.state.hoveredByHand,
      activeByHand: { ...this.state.activeByHand, [hand]: null },
      workbenchTransform: transform,
      lastOutcome: outcome,
      cancelIncrement: 1,
    });
    this.onRelease?.(outcome);
    return outcome;
  }

  /**
   * Cancel all active grabs (e.g. when the XR session ends, visibility hides, or user hits cancel).
   * Guarantees clean rollback with zero emitted commands.
   */
  cancelAll(
    reason: XRGrabCancelReason = "session_ended",
    workbenchTransform?: WorkbenchTransform,
  ): readonly XRGrabReleaseOutcome[] {
    const outcomes: XRGrabReleaseOutcome[] = [];
    for (const hand of XR_GRAB_HANDS) {
      this.handEngaged[hand] = false;
      if (this.state.activeByHand[hand]) {
        outcomes.push(this.cancelGrab(hand, reason, workbenchTransform));
      }
    }
    if (this.state.hoveredByHand.left !== null || this.state.hoveredByHand.right !== null) {
      this.commitState({
        hoveredByHand: emptyHandRecord<XRGrabCandidate>(),
        activeByHand: this.state.activeByHand,
        workbenchTransform: this.resolveWorkbenchTransform({ workbenchTransform }),
      });
    }
    return outcomes;
  }

  dispose(): void {
    this.cancelAll("session_ended");
    this.listeners.clear();
  }

  private resolveProjectContext(options: Pick<XRGrabStepOptions, "project" | "baseRevision">): XRGrabProjectContext {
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
    options: Pick<XRGrabStepOptions, "workbenchTransform">,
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

  private collectHeldInstanceIds(excludeHand: XRGrabHand): ReadonlySet<string> {
    const held = new Set<string>();
    for (const hand of XR_GRAB_HANDS) {
      if (hand === excludeHand) continue;
      const session = this.state.activeByHand[hand];
      if (!session) continue;
      held.add(session.instanceId);
      for (const id of Object.keys(session.previewPosesKinetra)) {
        held.add(id);
      }
    }
    return held;
  }

  private startGrabFromCandidate(
    pointer: XRResolvedPointer,
    candidate: XRGrabCandidate,
    project: Project | null | undefined,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRGrabActiveSession | null {
    const pickable = this.resolvePickables(project).find((p) => p.id === candidate.instanceId);
    if (!pickable) return null;

    const startPoseKinetra = normalizeKinetraPose(pickable.position, pickable.orientation);
    const startPointerKinetra = stagePoseYUpToKinetra(pointer.poseStageYUp, transform);
    const { localOffsetPos, localOffsetQuat } = computeGrabLocalOffsetKinetra(
      startPointerKinetra,
      startPoseKinetra,
    );

    const connectedStartPoses = this.collectCarriedStartPoses(project, pickable.id);
    const previewPosesKinetra = computeCarriedAssemblyPoses({
      rootInstanceId: pickable.id,
      startRootPose: startPoseKinetra,
      currentRootPose: startPoseKinetra,
      members: connectedStartPoses,
    });

    const session: XRGrabActiveSession = {
      hand: pointer.hand,
      inputKind: pointer.inputKind,
      mode: candidate.mode,
      instanceId: pickable.id,
      partId: pickable.partId,
      partName: pickable.partName,
      startPoseKinetra,
      currentPoseKinetra: startPoseKinetra,
      currentPoseStageYUp: kinetraPoseToStageYUp(
        startPoseKinetra.position,
        startPoseKinetra.orientation,
        transform,
      ),
      startPointerPoseKinetra: normalizeKinetraPose(
        startPointerKinetra.position,
        startPointerKinetra.orientation,
      ),
      localOffsetPosKinetra: localOffsetPos,
      localOffsetQuatKinetra: localOffsetQuat,
      connectedStartPoses,
      previewPosesKinetra,
      snapPreview: null,
      startedAtMs: timeMs,
      lastUpdatedAtMs: timeMs,
    };

    this.commitState({
      hoveredByHand: { ...this.state.hoveredByHand, [pointer.hand]: candidate },
      activeByHand: { ...this.state.activeByHand, [pointer.hand]: session },
      workbenchTransform: transform,
      grabIncrement: 1,
    });

    return session;
  }

  private updateActiveSession(
    active: XRGrabActiveSession,
    pointerStagePoseYUp: XRPoseTransform,
    project: Project | null | undefined,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRGrabActiveSession {
    const updated = this.computeSessionSnapshotForPose(
      active,
      pointerStagePoseYUp,
      project,
      transform,
      timeMs,
    );

    this.commitState({
      hoveredByHand: this.state.hoveredByHand,
      activeByHand: { ...this.state.activeByHand, [active.hand]: updated },
      workbenchTransform: transform,
    });

    return updated;
  }

  private releaseGrabInternal(
    hand: XRGrabHand,
    finalPointerPoseYUp: XRPoseTransform | null,
    ctx: XRGrabProjectContext,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRGrabReleaseOutcome {
    const existing = this.state.activeByHand[hand];
    if (!existing) {
      return createIdleOutcome(hand);
    }

    // Apply final pointer pose before release if valid.
    let session = existing;
    if (finalPointerPoseYUp) {
      if (!isFinitePose(finalPointerPoseYUp)) {
        return this.cancelGrab(hand, "invalid_pose", transform);
      }
      session = this.computeSessionSnapshotForPose(existing, finalPointerPoseYUp, ctx.project, transform, timeMs);
    }

    // Path A: Valid snap candidate engaged → emit one atomic snap CommandBatch with `origin: "xr"`.
    if (this.config.enableSnapOnRelease && session.snapPreview?.status === "snapped") {
      const commandId = this.idGen.next("xr-grab-snap");
      const { outcome: snapOutcome } = commitSnapPreview({
        state: session.snapPreview,
        project: ctx.project,
        commandId,
        baseRevision: ctx.baseRevision,
        origin: "xr",
        jointOptions: this.config.snapJointOptions,
        moveConnectedAssembly: this.config.moveConnectedAssembly,
      });

      if (snapOutcome.committed && snapOutcome.result) {
        const publish = this.dispatchPublish(snapOutcome.result.publish);
        const aligned = snapOutcome.result.candidate.alignedPose;
        const finalPoseKinetra = normalizeKinetraPose(aligned.position, aligned.orientation);
        const finalPoseStageYUp = kinetraPoseToStageYUp(
          finalPoseKinetra.position,
          finalPoseKinetra.orientation,
          transform,
        );

        const releaseOutcome: XRGrabReleaseOutcome = {
          status: "committed",
          hand,
          instanceId: session.instanceId,
          inputKind: session.inputKind,
          mode: session.mode,
          snapped: true,
          finalPoseKinetra,
          finalPoseStageYUp,
          movedInstanceIds: snapOutcome.result.movedInstanceIds,
          command: snapOutcome.result.command,
          publish,
          snapCommit: snapOutcome.result,
          snapRejection: null,
          cancelReason: null,
        };

        this.commitState({
          hoveredByHand: this.state.hoveredByHand,
          activeByHand: { ...this.state.activeByHand, [hand]: null },
          workbenchTransform: transform,
          lastOutcome: releaseOutcome,
          commitIncrement: 1,
        });
        this.onRelease?.(releaseOutcome);
        return releaseOutcome;
      }
    }

    // Path B: Snap rejected and caller requested rollback on snap conflict.
    if (
      this.config.enableSnapOnRelease &&
      this.config.rejectDropOnSnapConflict &&
      session.snapPreview?.status === "rejected"
    ) {
      return this.cancelGrab(hand, "drop_rejected", transform, session.snapPreview.rejection);
    }

    // Path C: No-op check (released without moving beyond epsilon → emit zero commands / no empty undo step).
    if (!hasPoseChangedBeyondTolerance(session.startPoseKinetra, session.currentPoseKinetra, this.config)) {
      const noopOutcome: XRGrabReleaseOutcome = {
        status: "noop",
        hand,
        instanceId: session.instanceId,
        inputKind: session.inputKind,
        mode: session.mode,
        snapped: false,
        finalPoseKinetra: session.startPoseKinetra,
        finalPoseStageYUp: kinetraPoseToStageYUp(
          session.startPoseKinetra.position,
          session.startPoseKinetra.orientation,
          transform,
        ),
        movedInstanceIds: [],
        command: null,
        publish: null,
        snapCommit: null,
        snapRejection: session.snapPreview?.rejection ?? null,
        cancelReason: null,
      };

      this.commitState({
        hoveredByHand: this.state.hoveredByHand,
        activeByHand: { ...this.state.activeByHand, [hand]: null },
        workbenchTransform: transform,
        lastOutcome: noopOutcome,
      });
      this.onRelease?.(noopOutcome);
      return noopOutcome;
    }

    // Path D: Free-space rigid move → emit one atomic `move_instance` or `CommandBatch` with `origin: "xr"`.
    const orderedIds = this.resolveOrderedMovedInstanceIds(session);
    const built = buildXrGrabReleasePublish({
      commandId: this.idGen.next("xr-grab"),
      baseRevision: ctx.baseRevision,
      posesByInstanceId: session.previewPosesKinetra,
      orderedInstanceIds: orderedIds,
      inputKind: session.inputKind,
      mode: session.mode,
      poseProvenance: this.poseProvenance,
    });

    if (!built) {
      return this.cancelGrab(hand, "invalid_pose", transform);
    }

    const publish = this.dispatchPublish(built.publish);
    const releaseOutcome: XRGrabReleaseOutcome = {
      status: "committed",
      hand,
      instanceId: session.instanceId,
      inputKind: session.inputKind,
      mode: session.mode,
      snapped: false,
      finalPoseKinetra: session.currentPoseKinetra,
      finalPoseStageYUp: session.currentPoseStageYUp,
      movedInstanceIds: built.movedInstanceIds,
      command: built.command,
      publish,
      snapCommit: null,
      snapRejection: session.snapPreview?.rejection ?? null,
      cancelReason: null,
    };

    this.commitState({
      hoveredByHand: this.state.hoveredByHand,
      activeByHand: { ...this.state.activeByHand, [hand]: null },
      workbenchTransform: transform,
      lastOutcome: releaseOutcome,
      commitIncrement: 1,
    });
    this.onRelease?.(releaseOutcome);
    return releaseOutcome;
  }

  private computeSessionSnapshotForPose(
    active: XRGrabActiveSession,
    pointerStagePoseYUp: XRPoseTransform,
    project: Project | null | undefined,
    transform: WorkbenchTransform,
    timeMs: number,
  ): XRGrabActiveSession {
    const rawPoseKinetra = evaluateGrabbedPoseKinetra({
      pointerStagePoseYUp,
      localOffsetPosKinetra: active.localOffsetPosKinetra,
      localOffsetQuatKinetra: active.localOffsetQuatKinetra,
      workbenchTransform: transform,
    });

    let snapPreview: SnapPreviewState | null = null;
    let displayPoseKinetra = rawPoseKinetra;

    if (this.config.enableSnapOnRelease && project) {
      snapPreview = this.evaluateSnapForSession(active, rawPoseKinetra, project);
      if (snapPreview?.status === "snapped" && snapPreview.previewPosition && snapPreview.previewOrientation) {
        displayPoseKinetra = normalizeKinetraPose(
          snapPreview.previewPosition,
          snapPreview.previewOrientation,
        );
      }
    }

    const previewPosesKinetra = computeCarriedAssemblyPoses({
      rootInstanceId: active.instanceId,
      startRootPose: active.startPoseKinetra,
      currentRootPose: displayPoseKinetra,
      members: active.connectedStartPoses,
    });

    return {
      ...active,
      currentPoseKinetra: displayPoseKinetra,
      currentPoseStageYUp: kinetraPoseToStageYUp(
        displayPoseKinetra.position,
        displayPoseKinetra.orientation,
        transform,
      ),
      previewPosesKinetra,
      snapPreview,
      lastUpdatedAtMs: timeMs,
    };
  }

  private evaluateSnapForSession(
    active: XRGrabActiveSession,
    candidatePoseKinetra: XRGrabPoseKinetra,
    project: Project,
  ): SnapPreviewState | null {
    const inst = findInstance(project, active.instanceId);
    const partDef = findPartDef(project, active.partId);
    if (!inst || !partDef) return null;

    const excludedInstanceIds = active.connectedStartPoses.map((m) => m.id);
    return evaluateSnapPreview({
      moving: {
        instanceId: inst.id,
        partDef,
        position: candidatePoseKinetra.position,
        orientation: candidatePoseKinetra.orientation,
        parameters: inst.parameters,
        material: inst.material ?? null,
      },
      isNewInstance: false,
      project,
      options: {
        config: this.config.snapConfig,
        jointKind: this.config.snapJointOptions?.kind,
        excludedInstanceIds,
      },
    });
  }

  private collectCarriedStartPoses(
    project: Project | null | undefined,
    rootInstanceId: string,
  ): readonly InstancePoseSnapshot[] {
    if (!this.config.moveConnectedAssembly || !project) {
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

  private resolveOrderedMovedInstanceIds(session: XRGrabActiveSession): readonly string[] {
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

  private sameCandidate(a: XRGrabCandidate | null, b: XRGrabCandidate | null): boolean {
    if (a === b) return true;
    if (!a || !b) return false;
    return (
      a.instanceId === b.instanceId &&
      a.mode === b.mode &&
      Math.abs(a.distanceStageM - b.distanceStageM) < 1e-6
    );
  }

  private commitState(params: {
    readonly hoveredByHand: Readonly<Record<XRGrabHand, XRGrabCandidate | null>>;
    readonly activeByHand: Readonly<Record<XRGrabHand, XRGrabActiveSession | null>>;
    readonly workbenchTransform: WorkbenchTransform;
    readonly lastOutcome?: XRGrabReleaseOutcome | null;
    readonly grabIncrement?: number;
    readonly commitIncrement?: number;
    readonly cancelIncrement?: number;
  }): XRGrabState {
    const previewPosesKinetra: Record<string, XRGrabPoseKinetra> = {};
    const previewPosesStageYUp: Record<string, XRPoseTransform> = {};

    for (const hand of XR_GRAB_HANDS) {
      const session = params.activeByHand[hand];
      if (!session) continue;
      for (const [instId, kPose] of Object.entries(session.previewPosesKinetra)) {
        previewPosesKinetra[instId] = kPose;
        previewPosesStageYUp[instId] = kinetraPoseToStageYUp(
          kPose.position,
          kPose.orientation,
          params.workbenchTransform,
        );
      }
    }

    const next: XRGrabState = {
      hoveredByHand: params.hoveredByHand,
      activeByHand: params.activeByHand,
      previewPosesKinetra,
      previewPosesStageYUp,
      lastOutcome: params.lastOutcome !== undefined ? params.lastOutcome : this.state.lastOutcome,
      grabCount: this.state.grabCount + (params.grabIncrement ?? 0),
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
