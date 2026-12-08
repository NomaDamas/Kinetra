import type {
  Instance,
  PartDef,
  Project,
  Publish,
} from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import { collectConnectedInstances } from "../../snap/matcher.ts";
import { commitSnapPreview, createInitialSnapPreviewState } from "../../snap/session.ts";
import type { XRGrabActiveSession, XRGrabHand, XRGrabPoseKinetra } from "../grab/contract.ts";
import { XR_GRAB_HANDS } from "../grab/contract.ts";
import { IDENTITY_WORKBENCH_TRANSFORM, normalizeKinetraPose } from "../grab/math.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { kinetraPoseToStageYUp } from "../workbench/math.ts";
import {
  DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
  DEFAULT_XR_SNAP_HAPTIC_PROFILE,
  type XRHapticActuatorLike,
  type XRHapticPulseDescriptor,
  type XRSnapEvaluateOptions,
  type XRSnapFeedbackConfig,
  type XRSnapFeedbackSnapshot,
  type XRSnapFeedbackState,
  type XRSnapMovingInput,
  type XRSnapProjectContext,
  type XRSnapReleaseOptions,
  type XRSnapReleaseOutcome,
} from "./contract.ts";
import {
  buildSnapCandidateKey,
  buildSnapRejectionKey,
  buildXrSnapFeedbackLabel,
  createXrSnapHapticPulse,
  dispatchHapticPulseToActuator,
  evaluateXrSnapFeedback,
} from "./feedback.ts";

/**
 * Stateful WebXR Snap-Join & Ghost Feedback Controller (`XR-02c`, Issue #211).
 *
 * Responsibilities:
 * 1. Evaluates snap candidates for held parts (existing Project instances or new wrist-palette
 *    parts) using canonical desktop `apps/studio/src/snap/` rules — zero rule divergence.
 * 2. Produces live ghost preview poses & 3D snap-point indicators in both canonical Kinetra
 *    +Z-up SI space and XR stage +Y-up space (workbench scale & yaw aware).
 * 3. Emits structured haptic pulse descriptors on state transitions (acquire valid snap,
 *    switch compatible target, incompatible rejection with cooldown, join commit) and
 *    optionally dispatches them to bound WebXR `GamepadHapticActuator`s.
 * 4. Emits ZERO commands during motion/hover (D7, I4). On `releaseToJoin`, emits exactly ONE
 *    atomic `CommandBatch` wrapped in `Publish` with `origin: "xr"` when valid, or emits ZERO
 *    commands with explicit Korean rejection feedback when incompatible.
 * 5. Integrates cleanly with `XRGrabActiveSession` (from `XR-02a`), `XRWorkbenchController`
 *    (from `XR-01d`), and `SharedSceneAdapter` (from `XR-01a`).
 */

export interface XRSnapFeedbackControllerOptions {
  readonly config?: Partial<XRSnapFeedbackConfig>;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly getProjectContext?: () => XRSnapProjectContext;
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly idGenerator?: CommandIdGenerator;
  readonly poseProvenance?: PoseProvenanceOptions;
  /** Optional actuator resolver per hand for direct WebXR `GamepadHapticActuator.pulse()` dispatch. */
  readonly getHapticActuator?: (hand: XRGrabHand) => XRHapticActuatorLike | null | undefined;
  /** Optional timer scheduler for multi-tap haptic patterns (defaults to `setTimeout` when available). */
  readonly scheduleHapticDelay?: (callback: () => void, delayMs: number) => void;
  /** Called whenever a valid snap release emits a `Publish` message (`origin: "xr"`). */
  readonly onPublish?: (message: Publish) => void;
  /** Called whenever a haptic pulse descriptor is generated for a transition or commit. */
  readonly onHapticPulse?: (pulse: XRHapticPulseDescriptor) => void;
  readonly onStateChange?: (state: XRSnapFeedbackState) => void;
  readonly onRelease?: (outcome: XRSnapReleaseOutcome) => void;
}

interface HandHapticTracker {
  lastCandidateKey: string | null;
  lastRejectionKey: string | null;
  lastRejectPulseAtMs: number;
}

function createInitialState(): XRSnapFeedbackState {
  return {
    byHand: { left: null, right: null },
    lastRelease: null,
    joinCount: 0,
    rejectionCount: 0,
    revision: 0,
  };
}

function createEmptyTracker(): HandHapticTracker {
  return {
    lastCandidateKey: null,
    lastRejectionKey: null,
    lastRejectPulseAtMs: -Infinity,
  };
}

function findInstance(project: Project | null | undefined, instanceId: string): Instance | null {
  for (const inst of project?.design?.instances ?? []) {
    if (inst.id === instanceId) return inst;
  }
  return null;
}

function findPartDef(project: Project | null | undefined, partId: string): PartDef | null {
  for (const part of project?.design?.parts ?? []) {
    if (part.id === partId) return part;
  }
  return null;
}

export class XRSnapFeedbackController {
  private config: XRSnapFeedbackConfig;
  private state: XRSnapFeedbackState = createInitialState();

  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly getProjectContextFn?: () => XRSnapProjectContext;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly idGen: CommandIdGenerator;
  private readonly poseProvenance?: PoseProvenanceOptions;
  private readonly getHapticActuatorFn?: (hand: XRGrabHand) => XRHapticActuatorLike | null | undefined;
  private readonly scheduleHapticDelay?: (callback: () => void, delayMs: number) => void;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onHapticPulse?: (pulse: XRHapticPulseDescriptor) => void;
  private readonly onStateChange?: (state: XRSnapFeedbackState) => void;
  private readonly onRelease?: (outcome: XRSnapReleaseOutcome) => void;
  private readonly listeners = new Set<(state: XRSnapFeedbackState) => void>();

  private readonly hapticTracker: Record<XRGrabHand, HandHapticTracker> = {
    left: createEmptyTracker(),
    right: createEmptyTracker(),
  };

  constructor(options: XRSnapFeedbackControllerOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
      ...options.config,
      haptics: Object.freeze({
        ...DEFAULT_XR_SNAP_HAPTIC_PROFILE,
        ...options.config?.haptics,
      }),
    });
    this.sharedScene = options.sharedScene ?? null;
    this.workbench = options.workbench ?? null;
    this.getProjectContextFn = options.getProjectContext;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-snap");
    this.poseProvenance = options.poseProvenance;
    this.getHapticActuatorFn = options.getHapticActuator;
    this.scheduleHapticDelay =
      options.scheduleHapticDelay ??
      ((cb, delayMs) => {
        setTimeout(cb, delayMs);
      });
    this.onPublish = options.onPublish;
    this.onHapticPulse = options.onHapticPulse;
    this.onStateChange = options.onStateChange;
    this.onRelease = options.onRelease;
  }

  get currentState(): XRSnapFeedbackState {
    return this.state;
  }

  get currentConfig(): XRSnapFeedbackConfig {
    return this.config;
  }

  updateConfig(patch: Partial<XRSnapFeedbackConfig>): XRSnapFeedbackConfig {
    this.config = Object.freeze({
      ...this.config,
      ...patch,
      haptics: Object.freeze({
        ...this.config.haptics,
        ...patch.haptics,
      }),
    });
    return this.config;
  }

  subscribe(listener: (state: XRSnapFeedbackState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Evaluate live snap ghost preview, indicator, Korean feedback, and haptic transition pulse
   * for a held part. Never mutates `Project` (D1) and never emits `Publish` commands (I4).
   */
  evaluateHeldPart(
    moving: XRSnapMovingInput,
    options: XRSnapEvaluateOptions = {},
  ): XRSnapFeedbackSnapshot {
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);
    const timeMs = options.timeMs ?? 0;

    // Exclude any carried connected sub-assembly members from target & overlap checks when
    // dragging an existing instance with `moveConnectedAssembly` enabled.
    const excludedIds = this.resolveExcludedInstanceIds(moving, ctx.project);
    const movingWithExclusions: XRSnapMovingInput =
      excludedIds.length > 0 ? { ...moving, excludedInstanceIds: excludedIds } : moving;

    const baseSnapshot = evaluateXrSnapFeedback({
      moving: movingWithExclusions,
      project: ctx.project,
      config: this.config,
      options: {
        ...options,
        workbenchTransform: transform,
        timeMs,
      },
    });

    const hapticPulse = this.resolveTransitionHapticPulse(moving.hand, baseSnapshot, timeMs);
    const snapshot: XRSnapFeedbackSnapshot =
      hapticPulse !== null ? { ...baseSnapshot, hapticPulse } : baseSnapshot;

    this.commitState({
      byHand: { ...this.state.byHand, [moving.hand]: snapshot },
    });

    if (hapticPulse) {
      this.emitHapticPulse(hapticPulse);
    }

    return snapshot;
  }

  /**
   * Convenience bridge: evaluate XR snap feedback directly from an `XR-02a` `XRGrabActiveSession`
   * and an explicit raw (un-snapped) Kinetra pose.
   */
  evaluateGrabSession(
    session: XRGrabActiveSession,
    rawPoseKinetra: XRGrabPoseKinetra,
    options: XRSnapEvaluateOptions = {},
  ): XRSnapFeedbackSnapshot | null {
    const ctx = this.resolveProjectContext(options);
    const inst = findInstance(ctx.project, session.instanceId);
    const partDef = findPartDef(ctx.project, session.partId);
    if (!inst || !partDef) {
      return null;
    }

    const excludedFromSession = session.connectedStartPoses.map((member) => member.id);
    return this.evaluateHeldPart(
      {
        hand: session.hand,
        instanceId: inst.id,
        partDef,
        isNewInstance: false,
        poseKinetra: rawPoseKinetra,
        parameters: inst.parameters,
        material: inst.material ?? null,
        excludedInstanceIds: excludedFromSession,
      },
      options,
    );
  }

  /**
   * Release a held part and commit an atomic `origin: "xr"` `CommandBatch` when a compatible
   * snap candidate is active.
   *
   * - Valid snap (`status === "snapped"`): emits ONE atomic `Publish` (`origin: "xr"`,
   *   `CommandBatch([move_instance..., add_joint])` or `[add_part_def?, add_instance, add_joint]`),
   *   emits a `snap_committed` haptic pulse, and resets the hand's ghost state.
   * - Incompatible snap (`status === "rejected"`): emits ZERO commands, preserves the exact
   *   Korean rejection reason (`rejection.messageKo`), emits a `snap_rejected` haptic warning
   *   pulse, and clears the active hand ghost.
   * - Idle (no snap candidate or rejection): emits ZERO commands and clears the hand state.
   */
  releaseToJoin(
    hand: XRGrabHand,
    options: XRSnapReleaseOptions = {},
  ): XRSnapReleaseOutcome {
    const current = this.state.byHand[hand];
    const transform = this.resolveWorkbenchTransform(options);

    // Clear active preview & transition tracking for this hand.
    this.hapticTracker[hand] = createEmptyTracker();

    if (!current || current.status === "idle") {
      const idleLabel = buildXrSnapFeedbackLabel(createInitialSnapPreviewState());
      const outcome: XRSnapReleaseOutcome = {
        status: "idle",
        hand,
        joined: false,
        instanceId: current?.snapPreview.moving?.instanceId ?? null,
        jointId: null,
        jointKind: null,
        movedInstanceIds: [],
        addedInstanceId: null,
        alignedPoseKinetra: null,
        alignedPoseStageYUp: null,
        command: null,
        publish: null,
        snapCommit: null,
        rejection: null,
        label: idleLabel,
        hapticPulse: null,
      };
      this.commitState({
        byHand: { ...this.state.byHand, [hand]: null },
        lastRelease: outcome,
      });
      this.onRelease?.(outcome);
      return outcome;
    }

    if (current.status === "rejected") {
      const hapticPulse = createXrSnapHapticPulse({
        event: "snap_rejected",
        hand,
        profile: this.config.haptics,
      });
      const outcome: XRSnapReleaseOutcome = {
        status: "rejected",
        hand,
        joined: false,
        instanceId: current.snapPreview.moving?.instanceId ?? null,
        jointId: null,
        jointKind: null,
        movedInstanceIds: [],
        addedInstanceId: null,
        alignedPoseKinetra: null,
        alignedPoseStageYUp: null,
        command: null,
        publish: null,
        snapCommit: null,
        rejection: current.rejection,
        label: current.label,
        hapticPulse,
      };
      this.commitState({
        byHand: { ...this.state.byHand, [hand]: null },
        lastRelease: outcome,
        rejectionIncrement: 1,
      });
      this.emitHapticPulse(hapticPulse);
      this.onRelease?.(outcome);
      return outcome;
    }

    const ctx = this.resolveProjectContext(options);
    const commandId = this.idGen.next("xr-snap-join");
    const { outcome: commitOutcome } = commitSnapPreview({
      state: current.snapPreview,
      project: ctx.project,
      commandId,
      baseRevision: ctx.baseRevision,
      origin: "xr",
      jointOptions: options.jointOptions ?? this.config.jointOptions,
      poseProvenance: this.poseProvenance,
      moveConnectedAssembly: options.moveConnectedAssembly ?? this.config.moveConnectedAssembly,
    });

    if (!commitOutcome.committed || !commitOutcome.result) {
      const hapticPulse = createXrSnapHapticPulse({
        event: "snap_rejected",
        hand,
        profile: this.config.haptics,
      });
      const outcome: XRSnapReleaseOutcome = {
        status: "rejected",
        hand,
        joined: false,
        instanceId: current.snapPreview.moving?.instanceId ?? null,
        jointId: null,
        jointKind: null,
        movedInstanceIds: [],
        addedInstanceId: null,
        alignedPoseKinetra: null,
        alignedPoseStageYUp: null,
        command: null,
        publish: null,
        snapCommit: null,
        rejection: commitOutcome.rejection ?? current.rejection,
        label: current.label,
        hapticPulse,
      };
      this.commitState({
        byHand: { ...this.state.byHand, [hand]: null },
        lastRelease: outcome,
        rejectionIncrement: 1,
      });
      this.emitHapticPulse(hapticPulse);
      this.onRelease?.(outcome);
      return outcome;
    }

    const published = this.dispatchPublish(commitOutcome.result.publish);
    const aligned = commitOutcome.result.candidate.alignedPose;
    const alignedPoseKinetra = normalizeKinetraPose(aligned.position, aligned.orientation);
    const alignedPoseStageYUp = kinetraPoseToStageYUp(
      alignedPoseKinetra.position,
      alignedPoseKinetra.orientation,
      transform,
    );
    const hapticPulse = createXrSnapHapticPulse({
      event: "snap_committed",
      hand,
      profile: this.config.haptics,
    });

    const outcome: XRSnapReleaseOutcome = {
      status: "joined",
      hand,
      joined: true,
      instanceId: current.snapPreview.moving?.instanceId ?? null,
      jointId: commitOutcome.result.jointId,
      jointKind: commitOutcome.result.jointKind,
      movedInstanceIds: commitOutcome.result.movedInstanceIds,
      addedInstanceId: commitOutcome.result.addedInstanceId,
      alignedPoseKinetra,
      alignedPoseStageYUp,
      command: commitOutcome.result.command,
      publish: published,
      snapCommit: commitOutcome.result,
      rejection: null,
      label: {
        tone: "valid",
        titleKo: "스냅 결합 완료",
        messageKo: current.label.messageKo,
        rejectionCode: null,
        actionHintKo: null,
      },
      hapticPulse,
    };

    this.commitState({
      byHand: { ...this.state.byHand, [hand]: null },
      lastRelease: outcome,
      joinIncrement: 1,
    });
    this.emitHapticPulse(hapticPulse);
    this.onRelease?.(outcome);
    return outcome;
  }

  /** Clear local ghost preview and haptic tracking for one hand without emitting any command. */
  clearHand(hand: XRGrabHand): void {
    this.hapticTracker[hand] = createEmptyTracker();
    if (this.state.byHand[hand] !== null) {
      this.commitState({
        byHand: { ...this.state.byHand, [hand]: null },
      });
    }
  }

  /** Clear local ghost preview for both hands (e.g. on grab cancel or XR session exit). */
  clearAll(): void {
    for (const hand of XR_GRAB_HANDS) {
      this.hapticTracker[hand] = createEmptyTracker();
    }
    if (this.state.byHand.left !== null || this.state.byHand.right !== null) {
      this.commitState({
        byHand: { left: null, right: null },
      });
    }
  }

  dispose(): void {
    this.clearAll();
    this.listeners.clear();
  }

  private resolveProjectContext(
    options: Pick<XRSnapReleaseOptions, "project" | "baseRevision">,
  ): XRSnapProjectContext {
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
    options: Pick<XRSnapEvaluateOptions, "workbenchTransform">,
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

  private resolveExcludedInstanceIds(
    moving: XRSnapMovingInput,
    project: Project | null | undefined,
  ): readonly string[] {
    const excluded = new Set<string>(moving.excludedInstanceIds ?? []);
    if (!moving.isNewInstance && this.config.moveConnectedAssembly && project) {
      const connected = collectConnectedInstances(project, moving.instanceId);
      for (const id of connected) {
        if (id !== moving.instanceId) {
          excluded.add(id);
        }
      }
    }
    return [...excluded];
  }

  private resolveTransitionHapticPulse(
    hand: XRGrabHand,
    snapshot: XRSnapFeedbackSnapshot,
    timeMs: number,
  ): XRHapticPulseDescriptor | null {
    const tracker = this.hapticTracker[hand];

    if (snapshot.status === "snapped" && snapshot.activeCandidate) {
      const key = buildSnapCandidateKey(snapshot.activeCandidate);
      const prevKey = tracker.lastCandidateKey;
      tracker.lastCandidateKey = key;
      tracker.lastRejectionKey = null;

      if (prevKey === null) {
        return createXrSnapHapticPulse({
          event: "snap_acquired",
          hand,
          profile: this.config.haptics,
        });
      }
      if (prevKey !== key) {
        return createXrSnapHapticPulse({
          event: "snap_target_changed",
          hand,
          profile: this.config.haptics,
        });
      }
      return null;
    }

    if (snapshot.status === "rejected" && snapshot.rejection) {
      const key = buildSnapRejectionKey(snapshot.rejection);
      const prevRejKey = tracker.lastRejectionKey;
      const elapsed = timeMs - tracker.lastRejectPulseAtMs;
      tracker.lastCandidateKey = null;
      tracker.lastRejectionKey = key;

      if (prevRejKey !== key || elapsed >= this.config.haptics.rejectCooldownMs) {
        tracker.lastRejectPulseAtMs = timeMs;
        return createXrSnapHapticPulse({
          event: "snap_rejected",
          hand,
          profile: this.config.haptics,
        });
      }
      return null;
    }

    tracker.lastCandidateKey = null;
    tracker.lastRejectionKey = null;
    return null;
  }

  private emitHapticPulse(pulse: XRHapticPulseDescriptor): void {
    const actuator = this.getHapticActuatorFn?.(pulse.hand);
    if (actuator) {
      dispatchHapticPulseToActuator(actuator, pulse, this.scheduleHapticDelay);
    }
    this.onHapticPulse?.(pulse);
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
    readonly byHand: Readonly<Record<XRGrabHand, XRSnapFeedbackSnapshot | null>>;
    readonly lastRelease?: XRSnapReleaseOutcome | null;
    readonly joinIncrement?: number;
    readonly rejectionIncrement?: number;
  }): XRSnapFeedbackState {
    const next: XRSnapFeedbackState = {
      byHand: params.byHand,
      lastRelease: params.lastRelease !== undefined ? params.lastRelease : this.state.lastRelease,
      joinCount: this.state.joinCount + (params.joinIncrement ?? 0),
      rejectionCount: this.state.rejectionCount + (params.rejectionIncrement ?? 0),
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
