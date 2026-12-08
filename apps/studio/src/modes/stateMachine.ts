import type {
  Frame,
  Project,
  RunEnded,
  RunRequest,
  RunStarted,
  ServerMessage,
} from "@kinetra/schemas";
import { decodeBinaryFrame } from "../control/manualControl.ts";
import type { GizmoController, GizmoInteractionState } from "../gizmo/lifecycle.ts";
import type { ShellState } from "../state.ts";
import {
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  MODE_HONESTY_COPY,
  type EditableOperationKind,
  type EditGuardDecision,
  type LiveRunBindingState,
  type ModeCapabilities,
  type ModeEvidenceBadgeDescriptor,
  type ModeTransitionPhase,
  type ModeTransitionState,
  type WorkbenchMode,
} from "./contract.ts";
import { buildRunBodyMappings, captureDesignPoseBaseline, mergeFramePoses } from "./poseBinding.ts";

/**
 * Assemble ↔ Run Mode Transition State Machine (`B-05d`, Issue #113).
 *
 * State transition graph:
 *   assemble_idle (build, physics OFF, editing UNLOCKED, L0)
 *       |-- enter_run --> run_starting (run, editing LOCKED, L1)
 *       |-- run_started --> run_streaming (run, physics ACTIVE, live Frame poses, editing LOCKED, L1)
 *       |-- frame (while in run_streaming) --> updates live poses only; Project untouched
 *       |-- run_ended (completed | stopped | failed) --> run_completed | run_stopped | run_failed
 *           (stays in run mode with final frame visible, editing STILL LOCKED, L1)
 *       |-- enter_assemble (from any run_* phase) --> assemble_idle
 *           (clears live poses, restores design poses from read-only Project, unlocks editing, L0)
 *
 * Rules enforced:
 * - In `build` (조립) mode: physics is OFF (`physicsActive: false`); incoming `frame` messages are
 *   ignored so stale stream frames can never overwrite assemble view poses.
 * - In `run` (실행) mode: EVERY editing operation (`EditableOperationKind`) is rejected by
 *   `guardEditOperation` / `attemptEditOperation` with an explicit reason code & Korean message.
 * - Switching to `run` automatically cancels any in-progress gizmo drag or library placement ghost
 *   when paired with `ModeTransitionController` / `cancelGizmoInteraction`.
 * - Single-run evidence is strictly L1 ("1회 실행. 판정이 아닙니다") with `verdict: null`.
 */

export function createIdleLiveRunState(): LiveRunBindingState {
  return {
    runId: null,
    kind: null,
    revision: null,
    definitionHash: null,
    planet: null,
    seed: null,
    timestepS: null,
    frameEveryTicks: null,
    bodies: [],
    bodyOrder: [],
    instanceToBody: {},
    weldedOffsets: {},
    latestPosesByBody: {},
    tick: null,
    simTimeS: null,
    frameCount: 0,
    ended: null,
    modelLabels: [],
    endLabels: [],
    verdict: null,
    honestyLabel: L1_HONESTY_LABEL,
  };
}

/**
 * Derive exact mode capabilities from `(mode, phase)`.
 * - `build`: physics OFF, editing UNLOCKED, design pose source.
 * - `run`: editing LOCKED across every run sub-phase (`run_starting`, `run_streaming`,
 *   `run_completed`, `run_stopped`, `run_failed`); live frame poses bound; manual drive enabled
 *   only during `run_streaming`.
 */
export function deriveModeCapabilities(
  mode: WorkbenchMode,
  phase: ModeTransitionPhase,
): ModeCapabilities {
  if (mode === "build") {
    return {
      physicsActive: false,
      physicsStreaming: false,
      editingLocked: false,
      gizmoEnabled: true,
      libraryPlacementEnabled: true,
      historyEnabled: true,
      inspectionEnabled: true,
      manualControlEnabled: false,
      poseSource: "design",
    };
  }

  const physicsStreaming = phase === "run_streaming";
  const physicsActive = phase === "run_starting" || phase === "run_streaming";

  return {
    physicsActive,
    physicsStreaming,
    editingLocked: true,
    gizmoEnabled: false,
    libraryPlacementEnabled: false,
    historyEnabled: false,
    inspectionEnabled: true,
    manualControlEnabled: physicsStreaming,
    poseSource: "live_frame",
  };
}

/**
 * Derive the top-bar mode + evidence badge descriptor for `build` (L0) or `run` (L1).
 * Always non-dismissible and always `verdict: null`.
 */
export function deriveModeEvidenceBadge(mode: WorkbenchMode): ModeEvidenceBadgeDescriptor {
  if (mode === "build") {
    const copy = MODE_HONESTY_COPY.assemble;
    return {
      mode: "build",
      modeLabel: copy.modeLabel,
      level: "L0",
      strength: 1,
      name: copy.evidenceName,
      phrase: copy.evidenceSummary,
      phraseNarrow: copy.evidenceName,
      dismissible: false,
      verdict: null,
      ariaLabel: `증거 단계 L0 ${copy.evidenceName}. ${copy.physicsBanner}`,
      announcement: `L0 ${copy.evidenceName}. ${copy.evidenceSummary}`,
    };
  }

  const copy = MODE_HONESTY_COPY.run;
  return {
    mode: "run",
    modeLabel: copy.modeLabel,
    level: "L1",
    strength: 2,
    name: copy.evidenceName,
    phrase: L1_HONESTY_LABEL,
    phraseNarrow: L1_HONESTY_LABEL_NARROW,
    dismissible: false,
    verdict: null,
    ariaLabel: `증거 단계 L1 ${copy.evidenceName}. ${L1_HONESTY_LABEL}`,
    announcement: `L1 ${copy.evidenceName}. ${L1_HONESTY_LABEL}`,
  };
}

export function createInitialModeTransitionState(options: {
  readonly mode?: WorkbenchMode;
  readonly project?: Project | null;
  readonly revision?: number | null;
} = {}): ModeTransitionState {
  const mode: WorkbenchMode = options.mode ?? "build";
  const phase: ModeTransitionPhase = mode === "run" ? "run_starting" : "assemble_idle";
  return {
    mode,
    phase,
    capabilities: deriveModeCapabilities(mode, phase),
    evidence: deriveModeEvidenceBadge(mode),
    designBaseline:
      mode === "run" ? captureDesignPoseBaseline(options.project, options.revision ?? null) : null,
    liveRun: createIdleLiveRunState(),
    lastBlockedEdit: null,
    blockedEditCount: 0,
    transitionSeq: 0,
    lastError: null,
  };
}

/**
 * Pure guard checking whether an editing operation is permitted in the current mode state.
 * In `build` mode every operation is allowed; in `run` mode every operation is blocked with an
 * explicit code and Korean user-facing message.
 */
export function guardEditOperation(
  state: ModeTransitionState,
  operation: EditableOperationKind,
): EditGuardDecision {
  if (!state.capabilities.editingLocked) {
    return { allowed: true, operation };
  }

  const code =
    state.phase === "run_starting" ? "run_starting_edit_locked" : "run_mode_edit_locked";
  return {
    allowed: false,
    operation,
    code,
    message: MODE_HONESTY_COPY.run.editLockedBanner,
  };
}

/**
 * Convenience predicate for checking whether editing is locked from a `ShellState` or
 * `ModeTransitionState`.
 */
export function isEditingLockedForMode(mode: ShellState["mode"]): boolean {
  return mode !== "build";
}

/**
 * Build a protocol `RunRequest` message (`type: "run"`) for entering run mode (X-02a, C7).
 * Running NEVER mutates the Project document.
 */
export function buildPreviewRunRequest(params: {
  readonly id: string;
  readonly durationS: number;
  readonly seed?: number;
  readonly speed?: number;
}): RunRequest {
  if (!Number.isFinite(params.durationS) || params.durationS <= 0) {
    throw new Error(`실행 시간(duration_s)은 0보다 큰 유한수여야 합니다: ${params.durationS}`);
  }
  const seed = params.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > Number.MAX_SAFE_INTEGER) {
    throw new Error(`시드(seed)는 0 이상의 안전한 정수여야 합니다: ${seed}`);
  }
  const speed = params.speed ?? 1;
  if (!Number.isFinite(speed) || speed < 0) {
    throw new Error(`배속(speed)은 0 이상의 유한수여야 합니다: ${speed}`);
  }
  return {
    type: "run",
    id: params.id,
    duration_s: params.durationS,
    seed,
    speed,
  };
}

export type ModeTransitionAction =
  | {
      readonly type: "enter_run";
      readonly project?: Project | null;
      readonly revision?: number | null;
      readonly runId?: string | null;
    }
  | {
      readonly type: "enter_assemble";
    }
  | {
      readonly type: "run_started";
      readonly message: RunStarted;
      readonly project?: Project | null;
    }
  | {
      readonly type: "frame_received";
      readonly frame: Frame;
    }
  | {
      readonly type: "run_ended";
      readonly message: RunEnded;
    }
  | {
      readonly type: "run_failed";
      readonly message: string;
    }
  | {
      readonly type: "attempt_edit";
      readonly operation: EditableOperationKind;
    }
  | {
      readonly type: "clear_blocked_edit";
    }
  | {
      readonly type: "reset_run_poses";
    };

/**
 * Pure reducer for the Assemble ↔ Run mode transition state machine (`B-05d`).
 */
export function modeTransitionReducer(
  state: ModeTransitionState,
  action: ModeTransitionAction,
): ModeTransitionState {
  switch (action.type) {
    case "enter_run": {
      if (state.mode === "run" && state.phase === "run_starting" && !action.runId) {
        return state;
      }
      const phase: ModeTransitionPhase = "run_starting";
      const baseline =
        action.project !== undefined
          ? captureDesignPoseBaseline(action.project, action.revision ?? null)
          : state.designBaseline;
      const idleRun = createIdleLiveRunState();
      return {
        ...state,
        mode: "run",
        phase,
        capabilities: deriveModeCapabilities("run", phase),
        evidence: deriveModeEvidenceBadge("run"),
        designBaseline: baseline,
        liveRun: {
          ...idleRun,
          runId: action.runId ?? null,
        },
        lastBlockedEdit: null,
        lastError: null,
        transitionSeq: state.transitionSeq + 1,
      };
    }

    case "enter_assemble": {
      if (state.mode === "build" && state.phase === "assemble_idle" && state.liveRun.runId === null) {
        return state;
      }
      const phase: ModeTransitionPhase = "assemble_idle";
      return {
        ...state,
        mode: "build",
        phase,
        capabilities: deriveModeCapabilities("build", phase),
        evidence: deriveModeEvidenceBadge("build"),
        designBaseline: null,
        liveRun: createIdleLiveRunState(),
        lastBlockedEdit: null,
        lastError: null,
        transitionSeq: state.transitionSeq + 1,
      };
    }

    case "run_started": {
      // Ignore run_started if user already returned to assemble mode unless explicitly started
      // while in run mode.
      if (state.mode !== "run") {
        return state;
      }
      const msg = action.message;
      const mappings = buildRunBodyMappings(msg, action.project, state.designBaseline);
      const phase: ModeTransitionPhase = "run_streaming";
      const liveRun: LiveRunBindingState = {
        runId: msg.run_id,
        kind: msg.kind,
        revision: msg.revision,
        definitionHash: msg.definition_hash,
        planet: msg.planet,
        seed: msg.seed,
        timestepS: msg.timestep_s,
        frameEveryTicks: msg.frame_every_ticks,
        bodies: [...msg.bodies],
        bodyOrder: mappings.bodyOrder,
        instanceToBody: mappings.instanceToBody,
        weldedOffsets: mappings.weldedOffsets,
        latestPosesByBody: {},
        tick: 0,
        simTimeS: 0,
        frameCount: 0,
        ended: null,
        modelLabels: [...(msg.model_labels ?? [])],
        endLabels: [],
        verdict: null,
        honestyLabel: L1_HONESTY_LABEL,
      };
      return {
        ...state,
        phase,
        capabilities: deriveModeCapabilities("run", phase),
        evidence: deriveModeEvidenceBadge("run"),
        liveRun,
        lastError: null,
      };
    }

    case "frame_received": {
      // In assemble mode physics is OFF: ignore any late/stale stream frames.
      if (state.mode !== "run") {
        return state;
      }
      const frame = action.frame;
      if (state.liveRun.runId !== null && frame.run_id !== state.liveRun.runId) {
        return state;
      }
      // Enforce monotonic tick order inside one run so out-of-order frames cannot rewind poses.
      if (state.liveRun.frameCount > 0 && state.liveRun.tick !== null && frame.tick < state.liveRun.tick) {
        return state;
      }
      const nextPhase: ModeTransitionPhase =
        state.phase === "run_starting" ? "run_streaming" : state.phase;
      const nextPoses = mergeFramePoses(state.liveRun.latestPosesByBody, frame);
      return {
        ...state,
        phase: nextPhase,
        capabilities: deriveModeCapabilities("run", nextPhase),
        liveRun: {
          ...state.liveRun,
          runId: frame.run_id,
          tick: frame.tick,
          simTimeS: frame.sim_time_s,
          frameCount: state.liveRun.frameCount + 1,
          latestPosesByBody: nextPoses,
        },
      };
    }

    case "run_ended": {
      if (state.mode !== "run") {
        return state;
      }
      const msg = action.message;
      if (state.liveRun.runId !== null && msg.run_id !== state.liveRun.runId) {
        return state;
      }
      const nextPhase: ModeTransitionPhase =
        msg.end.reason === "completed"
          ? "run_completed"
          : msg.end.reason === "stopped"
            ? "run_stopped"
            : "run_failed";
      return {
        ...state,
        phase: nextPhase,
        capabilities: deriveModeCapabilities("run", nextPhase),
        liveRun: {
          ...state.liveRun,
          tick: msg.last_tick,
          ended: msg.end,
          endLabels: [...(msg.labels ?? [])],
        },
        lastError: msg.end.reason === "failed" ? "실행 중 엔진 오류가 발생했습니다" : null,
      };
    }

    case "run_failed": {
      if (state.mode !== "run") {
        return state;
      }
      const phase: ModeTransitionPhase = "run_failed";
      return {
        ...state,
        phase,
        capabilities: deriveModeCapabilities("run", phase),
        lastError: action.message,
      };
    }

    case "attempt_edit": {
      const decision = guardEditOperation(state, action.operation);
      if (decision.allowed) {
        return state;
      }
      const nextCount = state.blockedEditCount + 1;
      return {
        ...state,
        blockedEditCount: nextCount,
        lastBlockedEdit: {
          operation: decision.operation,
          code: decision.code,
          message: decision.message,
          count: nextCount,
        },
      };
    }

    case "clear_blocked_edit": {
      if (state.lastBlockedEdit === null) return state;
      return {
        ...state,
        lastBlockedEdit: null,
      };
    }

    case "reset_run_poses": {
      if (state.mode !== "run") return state;
      const phase: ModeTransitionPhase = "run_starting";
      return {
        ...state,
        phase,
        capabilities: deriveModeCapabilities("run", phase),
        liveRun: createIdleLiveRunState(),
        lastError: null,
      };
    }
  }
}

export interface ModeTransitionControllerOptions {
  readonly initialMode?: WorkbenchMode;
  readonly project?: Project | null;
  readonly revision?: number | null;
  readonly gizmo?: GizmoController | null;
  readonly onStateChange?: (state: ModeTransitionState) => void;
  readonly onEditBlocked?: (decision: Extract<EditGuardDecision, { readonly allowed: false }>) => void;
  readonly onSendRunRequest?: (request: RunRequest) => void;
}

/**
 * Stateful coordinator tying together the assemble ↔ run state machine, read-only `Project`
 * pose binding, optional `GizmoController` edit-lock/cancellation, and Core Hub run stream
 * messages (`run_started`, JSON/binary `frame`, `run_ended`).
 */
export class ModeTransitionController {
  private currentState: ModeTransitionState;
  private currentProject: Project | null;
  private currentRevision: number | null;
  private readonly gizmo: GizmoController | null;
  private readonly listeners = new Set<(state: ModeTransitionState) => void>();
  private readonly onEditBlocked?: (
    decision: Extract<EditGuardDecision, { readonly allowed: false }>,
  ) => void;
  private readonly onSendRunRequest?: (request: RunRequest) => void;
  private runSeq = 0;

  constructor(options: ModeTransitionControllerOptions = {}) {
    this.currentProject = options.project ?? null;
    this.currentRevision = options.revision ?? null;
    this.gizmo = options.gizmo ?? null;
    this.onEditBlocked = options.onEditBlocked;
    this.onSendRunRequest = options.onSendRunRequest;
    this.currentState = createInitialModeTransitionState({
      mode: options.initialMode ?? "build",
      project: this.currentProject,
      revision: this.currentRevision,
    });
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  get state(): ModeTransitionState {
    return this.currentState;
  }

  get project(): Project | null {
    return this.currentProject;
  }

  get revision(): number | null {
    return this.currentRevision;
  }

  subscribe(listener: (state: ModeTransitionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Update the read-only `Project` reference (from `snapshot` or `applied`). */
  setProject(project: Project | null, revision: number | null = this.currentRevision): void {
    this.currentProject = project;
    this.currentRevision = revision;
  }

  /**
   * Transition into `run` (실행) mode:
   * - Cancels any active gizmo drag or library placement ghost (without emitting a command).
   * - Captures the immutable design-pose baseline from the read-only `Project`.
   * - Locks all editing operations and switches top-bar evidence to L1.
   * - Optionally builds and dispatches a `RunRequest` when `durationS` is provided.
   */
  enterRun(options: {
    readonly runId?: string;
    readonly durationS?: number;
    readonly seed?: number;
    readonly speed?: number;
  } = {}): { readonly state: ModeTransitionState; readonly request: RunRequest | null } {
    // Cancel in-flight gizmo drag/placement before locking editing.
    this.gizmo?.cancel();

    let request: RunRequest | null = null;
    let runId = options.runId;
    if (options.durationS !== undefined) {
      if (!runId) {
        this.runSeq += 1;
        runId = `preview-run-${this.runSeq}`;
      }
      request = buildPreviewRunRequest({
        id: runId,
        durationS: options.durationS,
        seed: options.seed,
        speed: options.speed,
      });
    }

    const next = this.dispatch({
      type: "enter_run",
      project: this.currentProject,
      revision: this.currentRevision,
      runId: runId ?? null,
    });

    if (request) {
      this.onSendRunRequest?.(request);
    }

    return { state: next, request };
  }

  /**
   * Transition back into `build` (조립) mode:
   * - Stops binding live physics frames and discards ephemeral run pose buffers.
   * - Restores viewport poses strictly to the untouched read-only `Project` design poses.
   * - Unlocks editing and returns top-bar evidence to L0.
   */
  enterAssemble(): ModeTransitionState {
    return this.dispatch({ type: "enter_assemble" });
  }

  /** Toggle between `build` and `run`. */
  toggleMode(): ModeTransitionState {
    return this.currentState.mode === "build" ? this.enterRun().state : this.enterAssemble();
  }

  /**
   * Gate an edit operation against the current mode lock.
   * If blocked (in `run` mode), records the attempt in state, notifies `onEditBlocked`, and
   * returns `{ allowed: false, ... }`.
   */
  guardEdit(operation: EditableOperationKind): EditGuardDecision {
    const decision = guardEditOperation(this.currentState, operation);
    if (!decision.allowed) {
      this.dispatch({ type: "attempt_edit", operation });
      this.onEditBlocked?.(decision);
    }
    return decision;
  }

  /**
   * Execute `fn` ONLY if `operation` is allowed in the current mode; returns `null` when locked.
   */
  runIfEditable<T>(operation: EditableOperationKind, fn: () => T): T | null {
    const decision = this.guardEdit(operation);
    if (!decision.allowed) return null;
    return fn();
  }

  /**
   * Guard a gizmo interaction state transition: returns the existing gizmo state untouched if
   * editing is locked in run mode.
   */
  guardGizmoMutation(
    operation: Extract<
      EditableOperationKind,
      "gizmo_translate" | "gizmo_rotate" | "place_part"
    >,
    currentGizmoState: GizmoInteractionState,
    mutate: (state: GizmoInteractionState) => GizmoInteractionState,
  ): GizmoInteractionState {
    const decision = this.guardEdit(operation);
    if (!decision.allowed) {
      return currentGizmoState;
    }
    return mutate(currentGizmoState);
  }

  /** Consume a parsed Core Hub `ServerMessage` (`run_started`, `frame`, `run_ended`). */
  handleServerMessage(message: ServerMessage | { readonly type: string }): ModeTransitionState {
    if (message.type === "run_started") {
      return this.dispatch({
        type: "run_started",
        message: message as RunStarted,
        project: this.currentProject,
      });
    }
    if (message.type === "frame") {
      return this.dispatch({
        type: "frame_received",
        frame: message as Frame,
      });
    }
    if (message.type === "run_ended") {
      return this.dispatch({
        type: "run_ended",
        message: message as RunEnded,
      });
    }
    return this.currentState;
  }

  /** Consume a binary pose frame (`ArrayBuffer`) from Core Hub while in `run` mode. */
  handleBinaryFrame(buffer: ArrayBuffer): ModeTransitionState {
    if (this.currentState.mode !== "run") {
      return this.currentState;
    }
    const { runId, bodyOrder } = this.currentState.liveRun;
    if (!runId || bodyOrder.length === 0) {
      return this.currentState;
    }
    try {
      const frame = decodeBinaryFrame(buffer, runId, bodyOrder);
      return this.dispatch({ type: "frame_received", frame });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "이진 프레임 디코딩 오류";
      return this.dispatch({ type: "run_failed", message: msg });
    }
  }

  dispatch(action: ModeTransitionAction): ModeTransitionState {
    const next = modeTransitionReducer(this.currentState, action);
    if (next !== this.currentState) {
      this.currentState = next;
      for (const listener of this.listeners) {
        listener(next);
      }
    }
    return next;
  }
}
