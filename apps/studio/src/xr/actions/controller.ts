import type { Project, Publish, Request } from "@kinetra/schemas";
import { planDeleteInstances } from "../../assembly/ops.ts";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import type { Vec3 } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import type { XRGrabController } from "../grab/controller.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import {
  buildXrDeletePublish,
  buildXrDuplicatePublish,
  buildXrHistoryRequest,
} from "./commands.ts";
import {
  DEFAULT_XR_ACTIONS_CONFIG,
  type XRActionInputSource,
  type XRActionKind,
  type XRActionOutcome,
  type XRActionProjectContext,
  type XRActionReasonCode,
  type XRActionsConfig,
  type XRActionsHistoryAvailability,
  type XRActionsState,
  type XRControllerActionSample,
  type XRControllerButtonName,
  type XRHandActionGesture,
  type XRHandActionSample,
  type XRPendingDeleteConfirmation,
  type XRWristMenuItemState,
  type XRWristMenuState,
} from "./contract.ts";
import {
  evaluateWristMenuVisibility,
  normalizeTargetInstanceIds,
  resolveControllerButtonRisingEdges,
  resolveHandGestureRisingEdges,
  type XRResolvedBindingAction,
} from "./gestures.ts";

/**
 * Stateful WebXR Delete, Duplicate, and Undo/Redo Controller (`XR-02d`, Issue #212).
 *
 * Responsibilities:
 * 1. Delete selected/grabbed/hovered instances with confirmation gating (`always` |
 *    `when-destructive` | `never`), expiration timeout, explicit dangling-joint cleanup
 *    (`remove_joint`), and editable bound-assumption cleanup (`remove_assumption`) inside
 *    ONE atomic `Publish` (`origin: "xr"`).
 * 2. Duplicate selected/grabbed/hovered instances with deterministic world-space SI offset,
 *    deterministic unique IDs, internal joint & actuator preservation, and V5 provenance
 *    inside ONE atomic `Publish` (`origin: "xr"`).
 * 3. Undo & redo via Core Hub `Request` messages (`{ type: "request", action: "undo" | "redo",
 *    origin: "xr" }`), sharing the exact linear project history with desktop/voice/agent/MCP.
 * 4. Dual input paths:
 *    - Virtual wrist menu (palm-up orientation visibility + explicit `triggerWristMenuAction`)
 *    - Tracked controller buttons (`stepControllerButtons`) & hand gestures (`stepHandGestures`)
 *      with rising-edge detection and repeat-debounce protection.
 * 5. Never mutates `Project` directly (D1); dispatches through `SharedSceneAdapter` and/or
 *    `onPublish` / `onRequest` callbacks.
 */

export interface XRActionsControllerOptions {
  readonly config?: Partial<XRActionsConfig>;
  readonly sharedScene?: SharedSceneAdapter | null;
  /** Optional `XRGrabController` used as fallback target resolver (active grabbed or hovered part). */
  readonly grabController?: XRGrabController | null;
  readonly getProjectContext?: () => XRActionProjectContext;
  readonly getSelectedInstanceIds?: () => readonly string[];
  readonly getHistoryAvailability?: () => XRActionsHistoryAvailability;
  readonly idGenerator?: CommandIdGenerator;
  readonly poseProvenance?: PoseProvenanceOptions;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onOutcome?: (outcome: XRActionOutcome) => void;
  readonly onStateChange?: (state: XRActionsState) => void;
}

export interface XRActionInvokeOptions {
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly instanceIds?: readonly string[];
  readonly inputSource?: XRActionInputSource;
  readonly timeMs?: number;
  /** Bypass confirmation policy for delete (e.g. after user clicked Confirm in wrist menu). */
  readonly confirmed?: boolean;
  /** Explicit world-space SI offset [m] override for duplicate. */
  readonly offsetM?: Vec3;
  readonly idSuffix?: string;
  readonly preserveInternalJoints?: boolean;
  readonly preserveActuators?: boolean;
  readonly explicitJointCleanup?: boolean;
  readonly cleanupBoundAssumptions?: boolean;
  /** Skip repeat debounce window for programmatic/imperative calls. */
  readonly skipDebounce?: boolean;
}

export interface XRInputStepOptions {
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly instanceIds?: readonly string[];
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly timeMs?: number;
}

const ACTION_LABELS: Readonly<Record<XRActionKind, string>> = Object.freeze({
  delete: "삭제",
  duplicate: "복제",
  undo: "되돌리기",
  redo: "다시 하기",
});

function createEmptyOutcome(params: {
  readonly action: XRActionKind;
  readonly status: XRActionOutcome["status"];
  readonly reason: XRActionReasonCode;
  readonly inputSource: XRActionInputSource;
  readonly timeMs: number;
  readonly message: string;
  readonly targetInstanceIds?: readonly string[];
  readonly removedJointIds?: readonly string[];
  readonly affectedActuatorIds?: readonly string[];
  readonly removedAssumptionKeys?: readonly string[];
  readonly blockedAssumptionKeys?: readonly string[];
  readonly pendingConfirmation?: XRPendingDeleteConfirmation | null;
}): XRActionOutcome {
  return {
    action: params.action,
    status: params.status,
    reason: params.reason,
    inputSource: params.inputSource,
    timeMs: params.timeMs,
    targetInstanceIds: params.targetInstanceIds ?? [],
    createdInstanceIds: [],
    removedJointIds: params.removedJointIds ?? [],
    affectedActuatorIds: params.affectedActuatorIds ?? [],
    removedAssumptionKeys: params.removedAssumptionKeys ?? [],
    blockedAssumptionKeys: params.blockedAssumptionKeys ?? [],
    command: null,
    publish: null,
    request: null,
    deletePlan: null,
    duplicatePlan: null,
    pendingConfirmation: params.pendingConfirmation ?? null,
    message: params.message,
  };
}

function formatDeleteConfirmationSummary(params: {
  readonly instanceCount: number;
  readonly jointCount: number;
  readonly actuatorCount: number;
  readonly assumptionCount: number;
}): string {
  const parts: string[] = [`부품 ${params.instanceCount}개`];
  if (params.jointCount > 0) parts.push(`결합 ${params.jointCount}개`);
  if (params.actuatorCount > 0) parts.push(`액추에이터 ${params.actuatorCount}개`);
  if (params.assumptionCount > 0) parts.push(`가정 ${params.assumptionCount}개`);
  return `${parts.join(", ")} 삭제 확인 필요`;
}

export class XRActionsController {
  private config: XRActionsConfig;
  private state: XRActionsState;

  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly grabController: XRGrabController | null;
  private readonly getProjectContextFn?: () => XRActionProjectContext;
  private readonly getSelectedInstanceIdsFn?: () => readonly string[];
  private readonly getHistoryAvailabilityFn?: () => XRActionsHistoryAvailability;
  private readonly idGen: CommandIdGenerator;
  private readonly poseProvenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onOutcome?: (outcome: XRActionOutcome) => void;
  private readonly onStateChange?: (state: XRActionsState) => void;
  private readonly listeners = new Set<(state: XRActionsState) => void>();

  private selectedInstanceIds: readonly string[] = [];
  private historyAvailability: XRActionsHistoryAvailability = { canUndo: null, canRedo: null };
  private wristMenuPinnedOpen = false;
  private wristMenuVisible = false;
  private wristPalmAlignmentCos: number | null = null;
  private confirmationCounter = 0;

  private readonly lastTriggeredMsByAction: Partial<Record<XRActionKind, number>> = {};
  private readonly prevButtonsByHand: Record<XRGrabHand, ReadonlySet<XRControllerButtonName>> = {
    left: new Set<XRControllerButtonName>(),
    right: new Set<XRControllerButtonName>(),
  };
  private readonly prevGesturesByHand: Record<XRGrabHand, ReadonlySet<XRHandActionGesture>> = {
    left: new Set<XRHandActionGesture>(),
    right: new Set<XRHandActionGesture>(),
  };

  constructor(options: XRActionsControllerOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_ACTIONS_CONFIG,
      ...options.config,
    });
    this.sharedScene = options.sharedScene ?? null;
    this.grabController = options.grabController ?? null;
    this.getProjectContextFn = options.getProjectContext;
    this.getSelectedInstanceIdsFn = options.getSelectedInstanceIds;
    this.getHistoryAvailabilityFn = options.getHistoryAvailability;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-act");
    this.poseProvenance = options.poseProvenance;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onOutcome = options.onOutcome;
    this.onStateChange = options.onStateChange;

    this.state = {
      selectedInstanceIds: [],
      pendingDelete: null,
      wristMenu: this.buildWristMenuState(null, [], this.historyAvailability),
      history: this.historyAvailability,
      lastOutcome: null,
      emittedPublishCount: 0,
      emittedRequestCount: 0,
      revision: 0,
    };
  }

  get currentState(): XRActionsState {
    return this.state;
  }

  get currentConfig(): XRActionsConfig {
    return this.config;
  }

  updateConfig(patch: Partial<XRActionsConfig>): XRActionsConfig {
    this.config = Object.freeze({
      ...this.config,
      ...patch,
    });
    this.commitState({});
    return this.config;
  }

  subscribe(listener: (state: XRActionsState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Set the explicit XR selection used by delete/duplicate when no explicit `instanceIds` override is supplied. */
  setSelection(instanceIds: readonly string[]): XRActionsState {
    const normalized = normalizeTargetInstanceIds(instanceIds);
    this.selectedInstanceIds = normalized;
    // Clear stale delete confirmation if the selection changed away from pending targets.
    const pending = this.state.pendingDelete;
    const keepPending =
      pending !== null &&
      pending.targetInstanceIds.length === normalized.length &&
      pending.targetInstanceIds.every((id, idx) => normalized[idx] === id);
    return this.commitState({
      selectedInstanceIds: normalized,
      pendingDelete: keepPending ? pending : null,
    });
  }

  /** Update known undo/redo availability from Core Hub or host state (`null` means unknown/server-decided). */
  setHistoryAvailability(availability: XRActionsHistoryAvailability): XRActionsState {
    this.historyAvailability = {
      canUndo: availability.canUndo,
      canRedo: availability.canRedo,
    };
    return this.commitState({ history: this.historyAvailability });
  }

  /** Pin or unpin the wrist menu open (useful for accessible toggle / desktop simulator controls). */
  setWristMenuPinned(pinned: boolean): XRActionsState {
    this.wristMenuPinnedOpen = pinned;
    this.wristMenuVisible =
      pinned ||
      (this.wristPalmAlignmentCos !== null &&
        this.wristPalmAlignmentCos >= this.config.wristMenuVisibilityCosThreshold);
    return this.commitState({});
  }

  /**
   * Request deletion of target instances.
   * - Enforces confirmation policy (`always`, `when-destructive`, or `never`) unless `confirmed: true`.
   * - Rejects when non-editable assumptions are bound to any target instance (`blocked_non_editable_assumptions`).
   * - On confirmation (or immediate execution), emits ONE atomic `Publish` (`origin: "xr"`) with
   *   `remove_assumption` → `remove_joint` → `remove_instance`.
   */
  requestDelete(options: XRActionInvokeOptions = {}): XRActionOutcome {
    const timeMs = options.timeMs ?? 0;
    const inputSource = options.inputSource ?? "imperative";
    this.expireStaleConfirmation(timeMs);

    const ctx = this.resolveProjectContext(options);
    if (!ctx.project) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "noop",
          reason: "no_project",
          inputSource,
          timeMs,
          message: "열린 프로젝트가 없습니다",
        }),
      );
    }

    const targets = this.resolveTargetInstanceIds(options.instanceIds);
    if (targets.length === 0) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "noop",
          reason: "no_target_selected",
          inputSource,
          timeMs,
          message: "삭제할 부품을 먼저 선택하거나 잡으세요",
        }),
      );
    }

    // Dry-run plan (no commandId yet) to inspect dangling joints, actuators, and blocked assumptions.
    const explicitJointCleanup = options.explicitJointCleanup ?? this.config.explicitJointCleanup;
    const cleanupBoundAssumptions =
      options.cleanupBoundAssumptions ?? this.config.cleanupBoundAssumptions;
    const dryPlan = planDeleteInstances({
      project: ctx.project,
      instanceIds: targets,
      explicitJointCleanup,
      cleanupBoundAssumptions,
      origin: "xr",
    });

    if (dryPlan.deletedInstanceIds.length === 0) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "noop",
          reason: "target_not_found",
          inputSource,
          timeMs,
          targetInstanceIds: targets,
          message: "선택한 부품을 프로젝트에서 찾을 수 없습니다",
        }),
      );
    }

    if (dryPlan.blockedAssumptionKeys.length > 0) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "blocked",
          reason: "blocked_non_editable_assumptions",
          inputSource,
          timeMs,
          targetInstanceIds: dryPlan.deletedInstanceIds,
          removedJointIds: dryPlan.removedJointIds,
          affectedActuatorIds: dryPlan.affectedActuatorIds,
          removedAssumptionKeys: dryPlan.removedAssumptionKeys,
          blockedAssumptionKeys: dryPlan.blockedAssumptionKeys,
          message: `잠긴 가정(${dryPlan.blockedAssumptionKeys.join(", ")})이 연결되어 삭제할 수 없습니다`,
        }),
      );
    }

    const needsConfirm = !options.confirmed && this.shouldRequireDeleteConfirmation(dryPlan);
    if (needsConfirm) {
      // Pressing delete a second time on the exact same pending set acts as quick double-press confirm
      // once outside the debounce window.
      const existing = this.state.pendingDelete;
      if (
        existing &&
        timeMs <= existing.expiresAtMs &&
        this.sameIdList(existing.targetInstanceIds, dryPlan.deletedInstanceIds)
      ) {
        if (this.isDebounced("delete", timeMs, options.skipDebounce)) {
          return this.finishOutcome(
            createEmptyOutcome({
              action: "delete",
              status: "debounced",
              reason: "debounce_cooldown",
              inputSource,
              timeMs,
              targetInstanceIds: dryPlan.deletedInstanceIds,
              pendingConfirmation: existing,
              message: "연속 입력 방지 중입니다. 잠시 후 다시 확인하세요",
            }),
            false,
          );
        }
        return this.executeDeleteConfirmed({
          project: ctx.project,
          baseRevision: ctx.baseRevision,
          targetInstanceIds: existing.targetInstanceIds,
          inputSource,
          timeMs,
          explicitJointCleanup,
          cleanupBoundAssumptions,
        });
      }

      this.confirmationCounter += 1;
      const pending: XRPendingDeleteConfirmation = {
        confirmationId: `xr-del-confirm-${this.confirmationCounter}`,
        targetInstanceIds: dryPlan.deletedInstanceIds,
        removedJointIds: dryPlan.removedJointIds,
        affectedActuatorIds: dryPlan.affectedActuatorIds,
        removedAssumptionKeys: dryPlan.removedAssumptionKeys,
        blockedAssumptionKeys: dryPlan.blockedAssumptionKeys,
        requestedAtMs: timeMs,
        expiresAtMs: timeMs + Math.max(0, this.config.deleteConfirmationTimeoutMs),
        requestedVia: inputSource,
        summaryLabel: formatDeleteConfirmationSummary({
          instanceCount: dryPlan.deletedInstanceIds.length,
          jointCount: dryPlan.removedJointIds.length,
          actuatorCount: dryPlan.affectedActuatorIds.length,
          assumptionCount: dryPlan.removedAssumptionKeys.length,
        }),
      };
      this.lastTriggeredMsByAction.delete = timeMs;

      const outcome = createEmptyOutcome({
        action: "delete",
        status: "awaiting_confirmation",
        reason: "confirmation_required",
        inputSource,
        timeMs,
        targetInstanceIds: pending.targetInstanceIds,
        removedJointIds: pending.removedJointIds,
        affectedActuatorIds: pending.affectedActuatorIds,
        removedAssumptionKeys: pending.removedAssumptionKeys,
        pendingConfirmation: pending,
        message: pending.summaryLabel,
      });

      this.commitState({
        pendingDelete: pending,
        lastOutcome: outcome,
      });
      this.onOutcome?.(outcome);
      return outcome;
    }

    if (this.isDebounced("delete", timeMs, options.skipDebounce)) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "debounced",
          reason: "debounce_cooldown",
          inputSource,
          timeMs,
          targetInstanceIds: dryPlan.deletedInstanceIds,
          message: "삭제 연속 입력 방지 대기 중",
        }),
        false,
      );
    }

    return this.executeDeleteConfirmed({
      project: ctx.project,
      baseRevision: ctx.baseRevision,
      targetInstanceIds: dryPlan.deletedInstanceIds,
      inputSource,
      timeMs,
      explicitJointCleanup,
      cleanupBoundAssumptions,
    });
  }

  /** Confirm and emit the currently pending delete action. */
  confirmPendingDelete(options: Omit<XRActionInvokeOptions, "confirmed" | "instanceIds"> = {}): XRActionOutcome {
    const timeMs = options.timeMs ?? 0;
    const inputSource = options.inputSource ?? "wrist-menu";
    const pending = this.state.pendingDelete;

    if (!pending) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "noop",
          reason: "no_pending_confirmation",
          inputSource,
          timeMs,
          message: "대기 중인 삭제 확인이 없습니다",
        }),
      );
    }

    if (timeMs > pending.expiresAtMs) {
      const expired = createEmptyOutcome({
        action: "delete",
        status: "cancelled",
        reason: "confirmation_expired",
        inputSource,
        timeMs,
        targetInstanceIds: pending.targetInstanceIds,
        message: "삭제 확인 시간이 만료되어 취소되었습니다",
      });
      this.commitState({ pendingDelete: null, lastOutcome: expired });
      this.onOutcome?.(expired);
      return expired;
    }

    const ctx = this.resolveProjectContext(options);
    if (!ctx.project) {
      const noProj = createEmptyOutcome({
        action: "delete",
        status: "noop",
        reason: "no_project",
        inputSource,
        timeMs,
        targetInstanceIds: pending.targetInstanceIds,
        message: "열린 프로젝트가 없습니다",
      });
      this.commitState({ pendingDelete: null, lastOutcome: noProj });
      this.onOutcome?.(noProj);
      return noProj;
    }

    return this.executeDeleteConfirmed({
      project: ctx.project,
      baseRevision: ctx.baseRevision,
      targetInstanceIds: pending.targetInstanceIds,
      inputSource,
      timeMs,
      explicitJointCleanup: options.explicitJointCleanup ?? this.config.explicitJointCleanup,
      cleanupBoundAssumptions: options.cleanupBoundAssumptions ?? this.config.cleanupBoundAssumptions,
    });
  }

  /** Cancel any pending delete confirmation without emitting any protocol message. */
  cancelPendingDelete(
    inputSource: XRActionInputSource = "wrist-menu",
    timeMs = 0,
  ): XRActionOutcome {
    const pending = this.state.pendingDelete;
    if (!pending) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "delete",
          status: "noop",
          reason: "no_pending_confirmation",
          inputSource,
          timeMs,
          message: "취소할 삭제 확인이 없습니다",
        }),
      );
    }

    const cancelled = createEmptyOutcome({
      action: "delete",
      status: "cancelled",
      reason: "confirmation_cancelled",
      inputSource,
      timeMs,
      targetInstanceIds: pending.targetInstanceIds,
      message: "삭제를 취소했습니다",
    });
    this.commitState({ pendingDelete: null, lastOutcome: cancelled });
    this.onOutcome?.(cancelled);
    return cancelled;
  }

  /**
   * Duplicate target instances with deterministic world-space SI offset and unique IDs,
   * preserving internal joints and actuators inside ONE atomic `Publish` (`origin: "xr"`).
   */
  duplicate(options: XRActionInvokeOptions = {}): XRActionOutcome {
    const timeMs = options.timeMs ?? 0;
    const inputSource = options.inputSource ?? "imperative";
    this.expireStaleConfirmation(timeMs);

    if (this.isDebounced("duplicate", timeMs, options.skipDebounce)) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "duplicate",
          status: "debounced",
          reason: "debounce_cooldown",
          inputSource,
          timeMs,
          message: "복제 연속 입력 방지 대기 중",
        }),
        false,
      );
    }

    const ctx = this.resolveProjectContext(options);
    if (!ctx.project) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "duplicate",
          status: "noop",
          reason: "no_project",
          inputSource,
          timeMs,
          message: "열린 프로젝트가 없습니다",
        }),
      );
    }

    const targets = this.resolveTargetInstanceIds(options.instanceIds);
    if (targets.length === 0) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "duplicate",
          status: "noop",
          reason: "no_target_selected",
          inputSource,
          timeMs,
          message: "복제할 부품을 먼저 선택하거나 잡으세요",
        }),
      );
    }

    const commandId = this.idGen.next("xr-dup");
    const plan = buildXrDuplicatePublish({
      project: ctx.project,
      instanceIds: targets,
      commandId,
      baseRevision: ctx.baseRevision,
      offsetM: options.offsetM ?? this.config.duplicateOffsetM,
      idSuffix: options.idSuffix ?? this.config.duplicateIdSuffix,
      preserveInternalJoints: options.preserveInternalJoints ?? this.config.preserveInternalJoints,
      preserveActuators: options.preserveActuators ?? this.config.preserveActuators,
      inputSource,
      poseProvenance: this.poseProvenance,
    });

    if (!plan.command || !plan.publish || plan.createdInstances.length === 0) {
      return this.finishOutcome(
        createEmptyOutcome({
          action: "duplicate",
          status: "noop",
          reason: "target_not_found",
          inputSource,
          timeMs,
          targetInstanceIds: targets,
          message: "선택한 부품을 프로젝트에서 찾을 수 없습니다",
        }),
      );
    }

    const emittedPublish = this.dispatchPublish(plan.publish);
    this.lastTriggeredMsByAction.duplicate = timeMs;

    const createdIds = plan.createdInstances.map((inst) => inst.id);
    const outcome: XRActionOutcome = {
      action: "duplicate",
      status: "emitted",
      reason: "ok",
      inputSource,
      timeMs,
      targetInstanceIds: Object.keys(plan.instanceIdMap),
      createdInstanceIds: createdIds,
      removedJointIds: [],
      affectedActuatorIds: [],
      removedAssumptionKeys: [],
      blockedAssumptionKeys: [],
      command: plan.command,
      publish: emittedPublish,
      request: null,
      deletePlan: null,
      duplicatePlan: { ...plan, publish: emittedPublish },
      pendingConfirmation: null,
      message: `부품 ${createdIds.length}개 복제 명령 발행`,
    };

    this.commitState({
      pendingDelete: null,
      lastOutcome: outcome,
      publishIncrement: 1,
    });
    this.onOutcome?.(outcome);
    return outcome;
  }

  /** Emit a Core Hub `Request` (`{ type: "request", action: "undo", origin: "xr" }`). */
  undo(options: Pick<XRActionInvokeOptions, "inputSource" | "timeMs" | "skipDebounce"> = {}): XRActionOutcome {
    return this.requestHistory("undo", options);
  }

  /** Emit a Core Hub `Request` (`{ type: "request", action: "redo", origin: "xr" }`). */
  redo(options: Pick<XRActionInvokeOptions, "inputSource" | "timeMs" | "skipDebounce"> = {}): XRActionOutcome {
    return this.requestHistory("redo", options);
  }

  /** Trigger any wrist-menu item (`delete`, `duplicate`, `undo`, `redo`) with `inputSource: "wrist-menu"`. */
  triggerWristMenuAction(
    action: XRActionKind,
    options: Omit<XRActionInvokeOptions, "inputSource"> = {},
  ): XRActionOutcome {
    const merged: XRActionInvokeOptions = {
      ...options,
      inputSource: "wrist-menu",
    };
    switch (action) {
      case "delete":
        return this.requestDelete(merged);
      case "duplicate":
        return this.duplicate(merged);
      case "undo":
        return this.undo(merged);
      case "redo":
        return this.redo(merged);
    }
  }

  /**
   * Process one tracked controller button snapshot on an XR frame.
   * Detects rising edges, resolves chorded bindings, and dispatches delete/duplicate/undo/redo
   * or pending confirmation confirm/cancel.
   */
  stepControllerButtons(
    sample: XRControllerActionSample,
    options: XRInputStepOptions = {},
  ): readonly XRActionOutcome[] {
    const timeMs = options.timeMs ?? 0;
    this.expireStaleConfirmation(timeMs);

    const { nextPressed, triggered } = resolveControllerButtonRisingEdges({
      sample,
      previousPressed: this.prevButtonsByHand[sample.hand],
      config: this.config,
    });
    this.prevButtonsByHand[sample.hand] = nextPressed;

    if (triggered.length === 0) return [];

    const outcomes: XRActionOutcome[] = [];
    for (const hit of triggered) {
      const outcome = this.dispatchBindingAction(hit.action, "controller-button", options);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  /**
   * Process one hand-tracking wrist/gesture snapshot on an XR frame.
   * Updates wrist-menu palm-up visibility when the sample matches `config.wristMenuHand`,
   * and dispatches rising-edge hand gestures.
   */
  stepHandGestures(
    sample: XRHandActionSample,
    options: XRInputStepOptions = {},
  ): readonly XRActionOutcome[] {
    const timeMs = options.timeMs ?? 0;
    this.expireStaleConfirmation(timeMs);

    if (sample.hand === this.config.wristMenuHand) {
      if (sample.tracked === false) {
        this.wristPalmAlignmentCos = null;
        this.wristMenuVisible = this.wristMenuPinnedOpen;
        this.commitState({});
      } else {
        const evalVis = evaluateWristMenuVisibility({
          wristPoseYUp: sample.wristPoseYUp,
          palmNormalStageYUp: sample.palmNormalStageYUp,
          viewerPoseYUp: options.viewerPoseYUp,
          cosThreshold: this.config.wristMenuVisibilityCosThreshold,
          pinnedOpen: this.wristMenuPinnedOpen,
        });
        const visChanged =
          evalVis.visible !== this.wristMenuVisible ||
          evalVis.palmAlignmentCos !== this.wristPalmAlignmentCos;
        this.wristMenuVisible = evalVis.visible;
        this.wristPalmAlignmentCos = evalVis.palmAlignmentCos;
        if (visChanged) {
          this.commitState({});
        }
      }
    }

    const { nextGestures, triggered } = resolveHandGestureRisingEdges({
      sample,
      previousGestures: this.prevGesturesByHand[sample.hand],
      config: this.config,
    });
    this.prevGesturesByHand[sample.hand] = nextGestures;

    if (triggered.length === 0) return [];

    const outcomes: XRActionOutcome[] = [];
    for (const hit of triggered) {
      const isWristPinch = hit.gesture.startsWith("pinch-wrist-");
      const source: XRActionInputSource = isWristPinch ? "wrist-menu" : "hand-gesture";
      const outcome = this.dispatchBindingAction(hit.action, source, options);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  /** Advance timers (e.g. pending delete confirmation expiry) during idle XR frames. */
  tick(timeMs: number): void {
    this.expireStaleConfirmation(timeMs);
  }

  /** Reset transient input & confirmation state (e.g. on XR session exit). */
  resetSessionState(): void {
    this.prevButtonsByHand.left = new Set<XRControllerButtonName>();
    this.prevButtonsByHand.right = new Set<XRControllerButtonName>();
    this.prevGesturesByHand.left = new Set<XRHandActionGesture>();
    this.prevGesturesByHand.right = new Set<XRHandActionGesture>();
    this.wristMenuVisible = this.wristMenuPinnedOpen;
    this.wristPalmAlignmentCos = null;
    if (this.state.pendingDelete !== null || this.state.wristMenu.visible !== this.wristMenuVisible) {
      this.commitState({ pendingDelete: null });
    }
  }

  dispose(): void {
    this.resetSessionState();
    this.listeners.clear();
  }

  private dispatchBindingAction(
    action: XRResolvedBindingAction,
    inputSource: XRActionInputSource,
    options: XRInputStepOptions,
  ): XRActionOutcome | null {
    const invokeOpts: XRActionInvokeOptions = {
      project: options.project,
      baseRevision: options.baseRevision,
      instanceIds: options.instanceIds,
      inputSource,
      timeMs: options.timeMs,
    };

    if (action === "confirm") {
      return this.confirmPendingDelete(invokeOpts);
    }
    if (action === "cancel") {
      return this.cancelPendingDelete(inputSource, options.timeMs ?? 0);
    }

    // If a delete confirmation is open:
    // - pressing `duplicate` (Right A) confirms when triggered via controller button ONLY if
    //   explicitly bound to `confirm`, otherwise runs duplicate (which clears the pending delete).
    switch (action) {
      case "delete":
        return this.requestDelete(invokeOpts);
      case "duplicate":
        return this.duplicate(invokeOpts);
      case "undo":
        return this.undo(invokeOpts);
      case "redo":
        return this.redo(invokeOpts);
    }
  }

  private executeDeleteConfirmed(params: {
    readonly project: Project;
    readonly baseRevision: number;
    readonly targetInstanceIds: readonly string[];
    readonly inputSource: XRActionInputSource;
    readonly timeMs: number;
    readonly explicitJointCleanup: boolean;
    readonly cleanupBoundAssumptions: boolean;
  }): XRActionOutcome {
    const commandId = this.idGen.next("xr-del");
    const plan = buildXrDeletePublish({
      project: params.project,
      instanceIds: params.targetInstanceIds,
      commandId,
      baseRevision: params.baseRevision,
      explicitJointCleanup: params.explicitJointCleanup,
      cleanupBoundAssumptions: params.cleanupBoundAssumptions,
    });

    if (plan.blockedAssumptionKeys.length > 0) {
      const blocked = createEmptyOutcome({
        action: "delete",
        status: "blocked",
        reason: "blocked_non_editable_assumptions",
        inputSource: params.inputSource,
        timeMs: params.timeMs,
        targetInstanceIds: plan.deletedInstanceIds,
        removedJointIds: plan.removedJointIds,
        affectedActuatorIds: plan.affectedActuatorIds,
        removedAssumptionKeys: plan.removedAssumptionKeys,
        blockedAssumptionKeys: plan.blockedAssumptionKeys,
        message: `잠긴 가정(${plan.blockedAssumptionKeys.join(", ")})이 연결되어 삭제할 수 없습니다`,
      });
      this.commitState({ pendingDelete: null, lastOutcome: blocked });
      this.onOutcome?.(blocked);
      return blocked;
    }

    if (!plan.command || !plan.publish || plan.deletedInstanceIds.length === 0) {
      const noop = createEmptyOutcome({
        action: "delete",
        status: "noop",
        reason: "target_not_found",
        inputSource: params.inputSource,
        timeMs: params.timeMs,
        targetInstanceIds: params.targetInstanceIds,
        message: "삭제할 부품을 프로젝트에서 찾을 수 없습니다",
      });
      this.commitState({ pendingDelete: null, lastOutcome: noop });
      this.onOutcome?.(noop);
      return noop;
    }

    // Cancel any active XR grab holding a deleted instance so local preview state stays consistent.
    if (this.grabController) {
      const deletedSet = new Set(plan.deletedInstanceIds);
      const grabState = this.grabController.currentState;
      for (const hand of ["left", "right"] as const) {
        const active = grabState.activeByHand[hand];
        if (active && deletedSet.has(active.instanceId)) {
          this.grabController.cancelGrab(hand, "target_removed");
        }
      }
    }

    const emittedPublish = this.dispatchPublish(plan.publish);
    this.lastTriggeredMsByAction.delete = params.timeMs;

    // Remove deleted IDs from local XR selection cache.
    const deletedSet = new Set(plan.deletedInstanceIds);
    this.selectedInstanceIds = this.selectedInstanceIds.filter((id) => !deletedSet.has(id));

    const outcome: XRActionOutcome = {
      action: "delete",
      status: "emitted",
      reason: "ok",
      inputSource: params.inputSource,
      timeMs: params.timeMs,
      targetInstanceIds: plan.deletedInstanceIds,
      createdInstanceIds: [],
      removedJointIds: plan.removedJointIds,
      affectedActuatorIds: plan.affectedActuatorIds,
      removedAssumptionKeys: plan.removedAssumptionKeys,
      blockedAssumptionKeys: [],
      command: plan.command,
      publish: emittedPublish,
      request: null,
      deletePlan: { ...plan, publish: emittedPublish },
      duplicatePlan: null,
      pendingConfirmation: null,
      message:
        plan.removedJointIds.length > 0
          ? `부품 ${plan.deletedInstanceIds.length}개 및 연결 결합 ${plan.removedJointIds.length}개 삭제 명령 발행`
          : `부품 ${plan.deletedInstanceIds.length}개 삭제 명령 발행`,
    };

    this.commitState({
      selectedInstanceIds: this.selectedInstanceIds,
      pendingDelete: null,
      lastOutcome: outcome,
      publishIncrement: 1,
    });
    this.onOutcome?.(outcome);
    return outcome;
  }

  private requestHistory(
    action: "undo" | "redo",
    options: Pick<XRActionInvokeOptions, "inputSource" | "timeMs" | "skipDebounce">,
  ): XRActionOutcome {
    const timeMs = options.timeMs ?? 0;
    const inputSource = options.inputSource ?? "imperative";
    this.expireStaleConfirmation(timeMs);

    if (this.isDebounced(action, timeMs, options.skipDebounce)) {
      return this.finishOutcome(
        createEmptyOutcome({
          action,
          status: "debounced",
          reason: "debounce_cooldown",
          inputSource,
          timeMs,
          message: `${ACTION_LABELS[action]} 연속 입력 방지 대기 중`,
        }),
        false,
      );
    }

    const availability = this.resolveHistoryAvailability();
    if (action === "undo" && availability.canUndo === false) {
      return this.finishOutcome(
        createEmptyOutcome({
          action,
          status: "noop",
          reason: "nothing_to_undo",
          inputSource,
          timeMs,
          message: "되돌릴 편집 이력이 없습니다",
        }),
      );
    }
    if (action === "redo" && availability.canRedo === false) {
      return this.finishOutcome(
        createEmptyOutcome({
          action,
          status: "noop",
          reason: "nothing_to_redo",
          inputSource,
          timeMs,
          message: "다시 할 편집 이력이 없습니다",
        }),
      );
    }

    const requestId = this.idGen.next(`xr-${action}`);
    const built = buildXrHistoryRequest({ id: requestId, action });
    const emittedRequest = this.dispatchRequest(built);
    this.lastTriggeredMsByAction[action] = timeMs;

    const outcome: XRActionOutcome = {
      action,
      status: "emitted",
      reason: "ok",
      inputSource,
      timeMs,
      targetInstanceIds: [],
      createdInstanceIds: [],
      removedJointIds: [],
      affectedActuatorIds: [],
      removedAssumptionKeys: [],
      blockedAssumptionKeys: [],
      command: null,
      publish: null,
      request: emittedRequest,
      deletePlan: null,
      duplicatePlan: null,
      pendingConfirmation: null,
      message: `${ACTION_LABELS[action]} 요청 발행`,
    };

    this.commitState({
      pendingDelete: null,
      lastOutcome: outcome,
      requestIncrement: 1,
    });
    this.onOutcome?.(outcome);
    return outcome;
  }

  private shouldRequireDeleteConfirmation(plan: {
    readonly deletedInstanceIds: readonly string[];
    readonly removedJointIds: readonly string[];
    readonly affectedActuatorIds: readonly string[];
    readonly removedAssumptionKeys: readonly string[];
  }): boolean {
    switch (this.config.deleteConfirmationPolicy) {
      case "never":
        return false;
      case "always":
        return true;
      case "when-destructive":
        return (
          plan.deletedInstanceIds.length > 1 ||
          plan.removedJointIds.length > 0 ||
          plan.affectedActuatorIds.length > 0 ||
          plan.removedAssumptionKeys.length > 0
        );
    }
  }

  private expireStaleConfirmation(timeMs: number): void {
    const pending = this.state.pendingDelete;
    if (!pending) return;
    if (timeMs > pending.expiresAtMs) {
      const expired = createEmptyOutcome({
        action: "delete",
        status: "cancelled",
        reason: "confirmation_expired",
        inputSource: pending.requestedVia,
        timeMs,
        targetInstanceIds: pending.targetInstanceIds,
        message: "삭제 확인 시간이 만료되어 취소되었습니다",
      });
      this.commitState({ pendingDelete: null, lastOutcome: expired });
      this.onOutcome?.(expired);
    }
  }

  private isDebounced(
    action: XRActionKind,
    timeMs: number,
    skipDebounce?: boolean,
  ): boolean {
    if (skipDebounce || this.config.actionDebounceMs <= 0) return false;
    const prev = this.lastTriggeredMsByAction[action];
    if (prev === undefined) return false;
    return timeMs >= prev && timeMs - prev < this.config.actionDebounceMs;
  }

  private resolveProjectContext(
    options: Pick<XRActionInvokeOptions, "project" | "baseRevision">,
  ): XRActionProjectContext {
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

  /**
   * Resolve action target instance IDs in deterministic priority order:
   * 1. Explicit `overrideIds` passed to the action call
   * 2. External `getSelectedInstanceIds()` provider (if non-empty)
   * 3. Controller's `selectedInstanceIds` (set via `setSelection`)
   * 4. Currently grabbed instance(s) in bound `XRGrabController` (right hand, then left hand)
   * 5. Currently hovered instance in bound `XRGrabController` (right hand, then left hand)
   */
  private resolveTargetInstanceIds(overrideIds?: readonly string[]): readonly string[] {
    if (overrideIds !== undefined) {
      return normalizeTargetInstanceIds(overrideIds);
    }
    const fromProvider = this.getSelectedInstanceIdsFn?.();
    if (fromProvider && fromProvider.length > 0) {
      return normalizeTargetInstanceIds(fromProvider);
    }
    if (this.selectedInstanceIds.length > 0) {
      return this.selectedInstanceIds;
    }
    if (this.grabController) {
      const grabState = this.grabController.currentState;
      const grabbed: string[] = [];
      for (const hand of ["right", "left"] as const) {
        const active = grabState.activeByHand[hand];
        if (active) grabbed.push(active.instanceId);
      }
      if (grabbed.length > 0) {
        return normalizeTargetInstanceIds(grabbed);
      }
      for (const hand of ["right", "left"] as const) {
        const hovered = grabState.hoveredByHand[hand];
        if (hovered) return [hovered.instanceId];
      }
    }
    return [];
  }

  private resolveHistoryAvailability(): XRActionsHistoryAvailability {
    return this.getHistoryAvailabilityFn?.() ?? this.historyAvailability;
  }

  private dispatchPublish(message: Publish): Publish {
    let emitted = message;
    if (this.sharedScene) {
      emitted = this.sharedScene.publishXrCommand(message.command, message.id);
    }
    this.onPublish?.(emitted);
    return emitted;
  }

  private dispatchRequest(message: Request): Request {
    let emitted = message;
    if (this.sharedScene) {
      emitted = this.sharedScene.requestXrHistory(message.action, message.id);
    }
    this.onRequest?.(emitted);
    return emitted;
  }

  private finishOutcome(outcome: XRActionOutcome, updateState = true): XRActionOutcome {
    if (updateState) {
      this.commitState({ lastOutcome: outcome });
    }
    this.onOutcome?.(outcome);
    return outcome;
  }

  private sameIdList(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  private buildWristMenuState(
    pendingDelete: XRPendingDeleteConfirmation | null,
    selectedIds: readonly string[],
    history: XRActionsHistoryAvailability,
  ): XRWristMenuState {
    const hasTarget = this.resolveTargetInstanceIds(selectedIds.length > 0 ? selectedIds : undefined).length > 0;
    const items: XRWristMenuItemState[] = [
      {
        action: "undo",
        label: ACTION_LABELS.undo,
        enabled: history.canUndo !== false,
        active: false,
        badgeText: null,
      },
      {
        action: "redo",
        label: ACTION_LABELS.redo,
        enabled: history.canRedo !== false,
        active: false,
        badgeText: null,
      },
      {
        action: "duplicate",
        label: ACTION_LABELS.duplicate,
        enabled: hasTarget,
        active: false,
        badgeText: hasTarget && selectedIds.length > 1 ? `${selectedIds.length}` : null,
      },
      {
        action: "delete",
        label: pendingDelete ? "삭제 확인" : ACTION_LABELS.delete,
        enabled: hasTarget || pendingDelete !== null,
        active: pendingDelete !== null,
        badgeText: pendingDelete
          ? `${pendingDelete.targetInstanceIds.length}`
          : hasTarget && selectedIds.length > 1
            ? `${selectedIds.length}`
            : null,
      },
    ];

    return {
      hand: this.config.wristMenuHand,
      visible: this.wristMenuVisible || this.wristMenuPinnedOpen,
      pinnedOpen: this.wristMenuPinnedOpen,
      palmAlignmentCos: this.wristPalmAlignmentCos,
      items,
    };
  }

  private commitState(patch: {
    readonly selectedInstanceIds?: readonly string[];
    readonly pendingDelete?: XRPendingDeleteConfirmation | null;
    readonly history?: XRActionsHistoryAvailability;
    readonly lastOutcome?: XRActionOutcome | null;
    readonly publishIncrement?: number;
    readonly requestIncrement?: number;
  }): XRActionsState {
    const nextSelected =
      patch.selectedInstanceIds !== undefined
        ? patch.selectedInstanceIds
        : this.state.selectedInstanceIds;
    const nextPending =
      patch.pendingDelete !== undefined ? patch.pendingDelete : this.state.pendingDelete;
    const nextHistory =
      patch.history !== undefined ? patch.history : this.resolveHistoryAvailability();

    const next: XRActionsState = {
      selectedInstanceIds: nextSelected,
      pendingDelete: nextPending,
      wristMenu: this.buildWristMenuState(nextPending, nextSelected, nextHistory),
      history: nextHistory,
      lastOutcome: patch.lastOutcome !== undefined ? patch.lastOutcome : this.state.lastOutcome,
      emittedPublishCount: this.state.emittedPublishCount + (patch.publishIncrement ?? 0),
      emittedRequestCount: this.state.emittedRequestCount + (patch.requestIncrement ?? 0),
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
