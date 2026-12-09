import type {
  Frame,
  MassProperties,
  Project,
  RunEnded,
  RunRequest,
  RunStarted,
  ServerMessage,
} from "@kinetra/schemas";
import { buildPreviewRunRequest } from "../../modes/stateMachine.ts";
import {
  DEFAULT_REALTIME_RATIO_WINDOW,
  TIMELINE_MS_PER_SECOND,
  type TimelineState,
} from "../../timeline/contract.ts";
import {
  deriveTimelineCapabilities,
  TimelineController,
} from "../../timeline/engine.ts";
import type {
  XRFrameSample,
  XRPoseTransform,
  XRSessionPhase,
  XRSessionState,
} from "../contract.ts";
import type { XRSessionManager } from "../sessionManager.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import {
  DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
  DEFAULT_XR_RUN_REQUEST_CONFIG,
  DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG,
  L1_HONESTY_LABEL,
  L3_HONESTY_LABEL,
  XR_RUN_VIEW_COPY,
  type XRPerformanceBudgetConfig,
  type XRPerformanceMeasurementOrigin,
  type XRRunViewAction,
  type XRRunViewBadgeInspection,
  type XRRunViewMode,
  type XRRunViewState,
  type XRTrajectoryTrailConfig,
} from "./contract.ts";
import {
  buildXRRunSpatialNodes,
  buildXRSpatialV5BadgeOverlays,
  buildXRTrajectoryTrails,
  computeXRPerformanceBudget,
  computeXRSpatialHonestyBanner,
  DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM,
} from "./spatial.ts";

/**
 * Stateful WebXR Run View & Replay Controller (`XR-05`, Issue #220).
 *
 * Bridges:
 * - `XRSessionManager` (`XR-01a`): session lifecycle, viewer poses, nominal frameRate, and
 *   deterministic XR frame callbacks (`onFrame`) driving replay playback & frame-pacing budget.
 * - `SharedSceneAdapter` (`XR-01a`): shared read-only `Project` and Core Hub run stream
 *   (`run_started`, JSON/binary `frame`, `run_ended`) with zero physics duplication (`physicsDuplicated: false`).
 * - `TimelineController` (`X-02b`): authoritative play / pause / step / scrub / reset-to-design-pose
 *   and A0-05 D6 core real-time ratio (`Δsim_time_s / Δwall_time_s`).
 * - Optional `XRWorkbenchController` (`XR-01d`): view-only tabletop ↔ 1:1 stage projection.
 *
 * Honesty & scope invariants:
 * - Single-run view is strictly L1 (`"1회 실행. 판정이 아닙니다"`, `verdict: null`), always accompanied
 *   by the world-anchored `spatialHonestyBanner` (`headLocked: false`, `dismissible: false`) and
 *   L3 `"실물 검증 없음"`.
 * - Editing is locked while in `run_view` (`editingLocked: true`); returning to `assemble` resets
 *   all spatial poses to the exact untouched `Project` design poses with 0.0 m / 0.0 rad drift.
 * - Manual driving inside the headset is explicitly out of scope (`manualControlInXrSupported: false`).
 */

export interface XRRunViewControllerOptions {
  /** Shared project & Core Hub run stream adapter (`XR-01a`). */
  readonly sharedScene?: SharedSceneAdapter | null;
  /** Optional WebXR session manager (`XR-01a`) for live XR frame stepping and performance pacing. */
  readonly sessionManager?: XRSessionManager | null;
  /** Optional workbench controller (`XR-01d`) for view-only tabletop/1:1 stage projection. */
  readonly workbench?: XRWorkbenchController | null;
  /** Optional direct read-only `Project` snapshot (used when `sharedScene` is omitted). */
  readonly project?: Project | null;
  /** Optional project revision for design-pose baseline tracking. */
  readonly revision?: number | null;
  /** Optional authoritative server `MassProperties` keyed by `instanceId` for V5 spatial overlays. */
  readonly massPropertiesByInstance?: Readonly<Record<string, MassProperties>> | null;
  /** Initial view mode (defaults to `"run_view"`). */
  readonly initialMode?: XRRunViewMode;
  /** Initial collapsed state of the wrist run-view bar (defaults to `false`). */
  readonly initialCollapsed?: boolean;
  /** Initial trajectory trail configuration (defaults to `DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG`). */
  readonly trailConfig?: Partial<XRTrajectoryTrailConfig>;
  /** Initial V5 spatial overlay visibility (defaults to `true`). */
  readonly initialV5OverlaysEnabled?: boolean;
  /** Initial performance budget drawer visibility (defaults to `true`). */
  readonly initialPerfBudgetExpanded?: boolean;
  /** Performance budget thresholds (defaults to `DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG`). */
  readonly perfBudgetConfig?: Partial<XRPerformanceBudgetConfig>;
  /** Initial engine online state (defaults to `true`). */
  readonly engineOnline?: boolean;
  /** Rolling window size for X-02b D6 core real-time ratio. */
  readonly timingWindowSize?: number;
  /** Deterministic clock provider [ms] (defaults to `performance.now`). */
  readonly now?: () => number;
  /** Hook invoked when the user triggers `▶ 1회 실행` (emits a standard Core Hub `RunRequest`). */
  readonly onRunRequest?: (request: RunRequest) => void;
  /** Hook invoked when the user clicks `조립으로` to exit run view back to assemble mode. */
  readonly onReturnToAssemble?: () => void;
  /** Hook invoked when the user presses the wrist `마이크` button in run view (SC-11 S10). */
  readonly onMicTrigger?: () => void;
  /** Hook invoked on every state transition. */
  readonly onStateChange?: (state: XRRunViewState) => void;
}

export interface StartSingleRunOptions {
  readonly id?: string;
  readonly durationS?: number;
  readonly seed?: number;
  readonly speed?: number;
}

export class XRRunViewController {
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly sessionManager: XRSessionManager | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly timelineController: TimelineController;
  private readonly trailConfig: XRTrajectoryTrailConfig;
  private readonly perfBudgetConfig: XRPerformanceBudgetConfig;
  private readonly now: () => number;
  private readonly callbacks: {
    readonly onRunRequest?: (request: RunRequest) => void;
    readonly onReturnToAssemble?: () => void;
    readonly onMicTrigger?: () => void;
    readonly onStateChange?: (state: XRRunViewState) => void;
  };

  private readonly listeners = new Set<(state: XRRunViewState) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  private project: Project | null;
  private revision: number | null;
  private massPropertiesByInstance: Readonly<Record<string, MassProperties>> | null;
  private workbenchTransform: WorkbenchTransform;
  private viewerPoseYUp: XRPoseTransform | null = null;

  private mode: XRRunViewMode;
  private collapsed: boolean;
  private engineOnline: boolean;
  private xrSessionPhase: XRSessionPhase = "idle";
  private nominalFrameRateHz: number | null = null;
  private measurementOrigin: XRPerformanceMeasurementOrigin = "none";

  private trailsEnabled: boolean;
  private v5OverlaysEnabled: boolean;
  private perfBudgetExpanded: boolean;
  private inspectedBadge: XRRunViewBadgeInspection | null = null;
  private lastRunRequest: RunRequest | null = null;
  private runRequestSeq = 0;

  private lastXrFrameTimeMs: number | null = null;
  private xrFrameDeltasMs: number[] = [];
  private announcementOverride: string | null = null;
  private currentState: XRRunViewState;
  private disposed = false;

  constructor(options: XRRunViewControllerOptions = {}) {
    this.sharedScene = options.sharedScene ?? null;
    this.sessionManager = options.sessionManager ?? null;
    this.workbench = options.workbench ?? null;
    this.now = options.now ?? (() => performance.now());
    this.callbacks = {
      onRunRequest: options.onRunRequest,
      onReturnToAssemble: options.onReturnToAssemble,
      onMicTrigger: options.onMicTrigger,
      onStateChange: options.onStateChange,
    };

    this.trailConfig = {
      ...DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG,
      ...options.trailConfig,
    };
    this.perfBudgetConfig = {
      ...DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
      ...options.perfBudgetConfig,
    };

    this.project = options.project ?? this.sharedScene?.documentState.project ?? null;
    this.revision = options.revision ?? this.sharedScene?.snapshot.revision ?? null;
    this.massPropertiesByInstance = options.massPropertiesByInstance ?? null;
    this.workbenchTransform =
      this.workbench?.currentState.transform ?? DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM;

    this.mode = options.initialMode ?? "run_view";
    this.collapsed = options.initialCollapsed ?? false;
    this.engineOnline = options.engineOnline ?? true;
    this.trailsEnabled = this.trailConfig.enabled;
    this.v5OverlaysEnabled = options.initialV5OverlaysEnabled ?? true;
    this.perfBudgetExpanded = options.initialPerfBudgetExpanded ?? true;

    this.timelineController = new TimelineController({
      project: this.project,
      revision: this.revision,
      expanded: true,
      timingWindowSize: options.timingWindowSize ?? DEFAULT_REALTIME_RATIO_WINDOW,
      now: this.now,
    });

    if (this.sessionManager) {
      this.syncFromSessionState(this.sessionManager.currentState, false);
      this.unsubscribers.push(
        this.sessionManager.subscribe((sessionState) => {
          this.syncFromSessionState(sessionState, true);
        }),
      );
      this.unsubscribers.push(
        this.sessionManager.onFrame((sample) => {
          this.handleXrFrame(sample);
        }),
      );
    }

    if (this.sharedScene) {
      this.unsubscribers.push(
        this.sharedScene.subscribe((snap) => {
          const docProject = this.sharedScene?.documentState.project ?? null;
          const projectChanged = docProject !== this.project || snap.revision !== this.revision;
          if (projectChanged) {
            const hadRun = this.timelineController.state.frames.length > 0;
            this.project = docProject;
            this.revision = snap.revision;
            this.timelineController.setProject(this.project, this.revision);
            if (hadRun && this.timelineController.state.run.revision !== snap.revision) {
              this.timelineController.markInvalidated(true);
            }
            this.commitState();
          }
        }),
      );
    }

    if (this.workbench) {
      this.unsubscribers.push(
        this.workbench.subscribe((wbState) => {
          this.workbenchTransform = wbState.transform;
          this.commitState();
        }),
      );
    }

    this.currentState = this.buildState(this.timelineController.state);
  }

  get state(): XRRunViewState {
    return this.currentState;
  }

  get timeline(): TimelineController {
    return this.timelineController;
  }

  subscribe(listener: (state: XRRunViewState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Replace the read-only Project snapshot (e.g. when not using `SharedSceneAdapter`). */
  setProject(project: Project | null, revision: number | null = this.revision): XRRunViewState {
    const hadRun = this.timelineController.state.frames.length > 0;
    const prevRev = this.timelineController.state.run.revision;
    this.project = project;
    this.revision = revision;
    this.timelineController.setProject(project, revision);
    if (hadRun && revision !== null && prevRev !== null && revision !== prevRev) {
      this.timelineController.markInvalidated(true);
    }
    return this.commitState();
  }

  /** Supply authoritative server `MassProperties` for V5 spatial badge overlays. */
  setMassProperties(
    massPropertiesByInstance: Readonly<Record<string, MassProperties>> | null,
  ): XRRunViewState {
    this.massPropertiesByInstance = massPropertiesByInstance;
    return this.commitState();
  }

  /** Update the view-only workbench stage transform (never mutates Project). */
  setWorkbenchTransform(transform: WorkbenchTransform): XRRunViewState {
    this.workbenchTransform = transform;
    return this.commitState();
  }

  /** Update engine online/offline connectivity (SC-11 S8). */
  setEngineOnline(online: boolean): XRRunViewState {
    if (this.engineOnline === online) return this.currentState;
    this.engineOnline = online;
    this.announcementOverride = online ? "엔진에 다시 연결되었습니다" : XR_RUN_VIEW_COPY.offlineBanner;
    return this.commitState();
  }

  /** Enter XR run view mode (`editingLocked: true`). */
  enterRunView(): XRRunViewState {
    if (this.mode === "run_view") return this.currentState;
    this.mode = "run_view";
    this.announcementOverride = `${XR_RUN_VIEW_COPY.l1HonestyPhrase} · ${XR_RUN_VIEW_COPY.editLockedNotice}`;
    return this.commitState();
  }

  /**
   * Exit XR run view back to assemble mode (`조립으로`, SC-11 S10).
   * Restores exact zero-drift Project design poses and keeps Project untouched.
   */
  returnToAssemble(): XRRunViewState {
    this.timelineController.resetToDesignPose();
    this.sharedScene?.resetRunState();
    this.mode = "assemble";
    this.inspectedBadge = null;
    this.announcementOverride = "조립 모드로 돌아갔습니다. 설계 자세가 복원되었습니다.";
    this.callbacks.onReturnToAssemble?.();
    return this.commitState();
  }

  /**
   * Emit a standard Core Hub `RunRequest` (`type: "run"`) for a single L1 preview run (`▶ 1회 실행`).
   * Blocked when the engine is offline (SC-11 S8).
   */
  startSingleRun(options: StartSingleRunOptions = {}): RunRequest | null {
    if (!this.engineOnline) {
      this.announcementOverride = XR_RUN_VIEW_COPY.offlineBanner;
      this.commitState();
      return null;
    }

    this.mode = "run_view";
    this.runRequestSeq += 1;
    const request = buildPreviewRunRequest({
      id: options.id ?? `xr-run-${this.runRequestSeq}`,
      durationS: options.durationS ?? DEFAULT_XR_RUN_REQUEST_CONFIG.durationS,
      seed: options.seed ?? DEFAULT_XR_RUN_REQUEST_CONFIG.seed,
      speed: options.speed ?? DEFAULT_XR_RUN_REQUEST_CONFIG.speed,
    });
    this.lastRunRequest = request;
    this.announcementOverride = `1회 실행을 요청했습니다 (${request.duration_s} s). ${L1_HONESTY_LABEL}`;
    this.callbacks.onRunRequest?.(request);
    this.commitState();
    return request;
  }

  /**
   * Consume a parsed Core Hub `ServerMessage` (`run_started`, `frame`, `run_ended`).
   * Mirrors the message into both `TimelineController` and (when attached) `SharedSceneAdapter`
   * so desktop and XR share one authoritative run stream without duplicating physics.
   */
  handleServerMessage(
    message: ServerMessage | { readonly type: string },
    options: { readonly receivedWallMs?: number; readonly plannedDurationS?: number } = {},
  ): XRRunViewState {
    if (
      message.type === "run_started" ||
      message.type === "frame" ||
      message.type === "run_ended"
    ) {
      this.mode = "run_view";
      this.timelineController.handleServerMessage(message, options);
      if (this.sharedScene) {
        if (message.type === "run_started") {
          this.sharedScene.applyRunStarted(message as RunStarted);
        } else if (message.type === "frame") {
          this.sharedScene.applyFrame(message as Frame);
        } else if (message.type === "run_ended") {
          this.sharedScene.applyRunEnded(message as RunEnded);
        }
      }
      this.announcementOverride = null;
      return this.commitState();
    }
    return this.currentState;
  }

  /** Decode and ingest a Core Hub binary pose frame (`ArrayBuffer`). */
  handleBinaryFrame(buffer: ArrayBuffer, receivedWallMs?: number): XRRunViewState {
    this.mode = "run_view";
    this.timelineController.handleBinaryFrame(buffer, receivedWallMs);
    this.sharedScene?.handleBinaryFrame(buffer);
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Start or resume replay playback of recorded frames (restarts from start if at final frame). */
  play(): XRRunViewState {
    this.timelineController.play();
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Pause replay playback at the current frame. */
  pause(): XRRunViewState {
    this.timelineController.pause();
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Toggle between playing and paused states. */
  togglePlayPause(): XRRunViewState {
    this.timelineController.togglePlayPause();
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Step forward by `count` buffered frames (automatically pauses at the target frame). */
  stepForward(count = 1): XRRunViewState {
    this.timelineController.stepForward(count);
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Step backward by `count` buffered frames (automatically pauses at the target frame). */
  stepBack(count = 1): XRRunViewState {
    this.timelineController.stepBack(count);
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Scrub playback cursor to the nearest buffered tick. */
  scrubToTick(tick: number): XRRunViewState {
    this.timelineController.scrubToTick(tick);
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Scrub playback cursor to the nearest buffered simulated time [s]. */
  scrubToTime(simTimeS: number): XRRunViewState {
    this.timelineController.scrubToTime(simTimeS);
    this.announcementOverride = null;
    return this.commitState();
  }

  /** Rewind playback cursor to the first buffered frame (tick 0) while keeping the recording. */
  rewindToStart(): XRRunViewState {
    this.timelineController.rewindToStart();
    this.announcementOverride = null;
    return this.commitState();
  }

  /**
   * Reset all spatial poses to the exact untouched `Project` design poses (`리셋`, zero drift).
   * Preserves buffered frames so the user can replay again or start a fresh run.
   */
  resetToDesignPose(): XRRunViewState {
    this.timelineController.resetToDesignPose();
    this.sharedScene?.resetRunState();
    this.announcementOverride = XR_RUN_VIEW_COPY.resetDoneNotice;
    return this.commitState();
  }

  /** Toggle spatial trajectory trail visibility (view-only; never changes recorded physics). */
  setTrailsEnabled(enabled?: boolean): XRRunViewState {
    this.trailsEnabled = enabled ?? !this.trailsEnabled;
    this.announcementOverride = this.trailsEnabled
      ? "공간 궤적 선을 켰습니다"
      : "공간 궤적 선을 껐습니다";
    return this.commitState();
  }

  /** Toggle spatial V5 badge overlay visibility. */
  setV5OverlaysEnabled(enabled?: boolean): XRRunViewState {
    this.v5OverlaysEnabled = enabled ?? !this.v5OverlaysEnabled;
    this.announcementOverride = this.v5OverlaysEnabled
      ? "공간 V5 값 배지를 켰습니다"
      : "공간 V5 값 배지를 껐습니다";
    return this.commitState();
  }

  /** Toggle performance budget indicator expansion. */
  setPerfBudgetExpanded(expanded?: boolean): XRRunViewState {
    this.perfBudgetExpanded = expanded ?? !this.perfBudgetExpanded;
    return this.commitState();
  }

  /** Toggle collapsed wrist strip vs expanded run-view bar (SC-11 S10). */
  setCollapsed(collapsed?: boolean): XRRunViewState {
    this.collapsed = collapsed ?? !this.collapsed;
    return this.commitState();
  }

  /** Open or close the V5 provenance inspection popover for a clicked badge. */
  inspectBadge(badge: XRRunViewBadgeInspection | null): XRRunViewState {
    if (badge && this.inspectedBadge?.id === badge.id) {
      this.inspectedBadge = null;
    } else {
      this.inspectedBadge = badge;
    }
    return this.commitState();
  }

  /**
   * Dispatch a named spatial action (called identically by hand-tracking pinch, controller
   * trigger, or React DOM button click — SC-11 §2 / S16).
   */
  triggerAction(action: XRRunViewAction): XRRunViewState {
    switch (action) {
      case "return_to_assemble":
        return this.returnToAssemble();
      case "start_run":
        this.startSingleRun();
        return this.currentState;
      case "play":
        return this.play();
      case "pause":
        return this.pause();
      case "toggle_play_pause":
        return this.togglePlayPause();
      case "step_back":
        return this.stepBack(1);
      case "step_forward":
        return this.stepForward(1);
      case "rewind_to_start":
        return this.rewindToStart();
      case "reset_to_design_pose":
        return this.resetToDesignPose();
      case "toggle_trails":
        return this.setTrailsEnabled();
      case "toggle_v5_overlays":
        return this.setV5OverlaysEnabled();
      case "toggle_perf_budget":
        return this.setPerfBudgetExpanded();
      case "toggle_collapsed":
        return this.setCollapsed();
      case "trigger_mic":
        this.callbacks.onMicTrigger?.();
        return this.currentState;
    }
  }

  /**
   * Advance recorded replay playback and performance-budget pacing from one WebXR frame sample.
   *
   * Automatically subscribed to `sessionManager.onFrame(...)`, and also directly callable for
   * deterministic headless / emulator stepping tests.
   */
  handleXrFrame(sample: XRFrameSample): XRRunViewState {
    if (sample.viewerPoseYUp) {
      this.viewerPoseYUp = sample.viewerPoseYUp;
    }

    let deltaMs = 0;
    if (this.lastXrFrameTimeMs !== null) {
      deltaMs = sample.timeMs - this.lastXrFrameTimeMs;
      if (Number.isFinite(deltaMs) && deltaMs > 0) {
        this.xrFrameDeltasMs.push(deltaMs);
        const cap = Math.max(2, this.perfBudgetConfig.rollingWindowFrames);
        if (this.xrFrameDeltasMs.length > cap) {
          this.xrFrameDeltasMs = this.xrFrameDeltasMs.slice(this.xrFrameDeltasMs.length - cap);
        }
      } else {
        deltaMs = 0;
      }
    }
    this.lastXrFrameTimeMs = sample.timeMs;

    // Advance recorded replay cursor when playing back buffered frames (never extrapolates).
    if (deltaMs > 0 && this.timelineController.state.playbackStatus === "playing") {
      this.timelineController.advancePlayback(deltaMs);
    }

    return this.commitState();
  }

  /** Directly record a frame delta [ms] for deterministic performance-budget checks or testing. */
  recordFrameDeltaMs(
    deltaMs: number,
    options?: {
      readonly measurementOrigin?: XRPerformanceMeasurementOrigin;
      readonly nominalFrameRateHz?: number | null;
    },
  ): XRRunViewState {
    if (options?.measurementOrigin !== undefined) {
      this.measurementOrigin = options.measurementOrigin;
    }
    if (options?.nominalFrameRateHz !== undefined) {
      this.nominalFrameRateHz = options.nominalFrameRateHz;
    }
    if (Number.isFinite(deltaMs) && deltaMs > 0) {
      this.xrFrameDeltasMs.push(deltaMs);
      const cap = Math.max(2, this.perfBudgetConfig.rollingWindowFrames);
      if (this.xrFrameDeltasMs.length > cap) {
        this.xrFrameDeltasMs = this.xrFrameDeltasMs.slice(this.xrFrameDeltasMs.length - cap);
      }
      if (this.timelineController.state.playbackStatus === "playing") {
        this.timelineController.advancePlayback(deltaMs);
      }
    }
    return this.commitState();
  }

  /** Clear accumulated XR frame-pacing samples (e.g. on session restart). */
  resetPerformanceSamples(): XRRunViewState {
    this.lastXrFrameTimeMs = null;
    this.xrFrameDeltasMs = [];
    return this.commitState();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.listeners.clear();
  }

  private syncFromSessionState(sessionState: XRSessionState, emit: boolean): void {
    const prevPhase = this.xrSessionPhase;
    this.xrSessionPhase = sessionState.phase;
    this.nominalFrameRateHz = sessionState.metrics.nominalFrameRateHz;
    if (sessionState.capabilities.runtimeSource === "emulator") {
      this.measurementOrigin = "emulator";
    } else if (sessionState.capabilities.runtimeSource === "native") {
      this.measurementOrigin = "native";
    } else if (sessionState.phase === "active") {
      this.measurementOrigin = "emulator";
    }

    if (prevPhase !== "active" && sessionState.phase === "active") {
      // Fresh XR session entered: reset rolling frame delta clock to avoid a jump across idle gaps.
      this.lastXrFrameTimeMs = null;
      this.xrFrameDeltasMs = [];
    }

    if (emit) {
      this.commitState();
    }
  }

  private buildState(tl: TimelineState): XRRunViewState {
    const capabilities = deriveTimelineCapabilities(tl);
    const { nodes, nodeById, designDrift } = buildXRRunSpatialNodes({
      timeline: tl,
      project: this.project,
      workbenchTransform: this.workbenchTransform,
    });

    const trails = buildXRTrajectoryTrails({
      timeline: tl,
      project: this.project,
      workbenchTransform: this.workbenchTransform,
      enabled: this.trailsEnabled,
      config: this.trailConfig,
    });

    const v5Overlays = buildXRSpatialV5BadgeOverlays({
      nodes,
      project: this.project,
      massPropertiesByInstance: this.massPropertiesByInstance,
      engineOnline: this.engineOnline,
      enabled: this.v5OverlaysEnabled,
    });

    const spatialHonestyBanner = computeXRSpatialHonestyBanner({
      viewerPoseYUp: this.viewerPoseYUp,
      workbenchTransform: this.workbenchTransform,
    });

    const trailVertexCount = trails.reduce((sum, trail) => sum + trail.points.length, 0);
    const bodyCount = Math.max(tl.run.bodies.length, nodes.length);
    const performanceBudget = computeXRPerformanceBudget({
      frameDeltasMs: this.xrFrameDeltasMs,
      nominalFrameRateHz: this.nominalFrameRateHz,
      measurementOrigin: this.measurementOrigin,
      bodyCount,
      trailVertexCount,
      config: this.perfBudgetConfig,
    });

    return {
      mode: this.mode,
      collapsed: this.collapsed,
      xrSessionPhase: this.xrSessionPhase,
      engineOnline: this.engineOnline,
      runStatus: tl.runStatus,
      playbackStatus: tl.playbackStatus,
      followingLive: tl.followingLive,
      invalidated: tl.invalidated,
      timeline: tl,
      capabilities,
      runId: tl.run.runId,
      runKind: tl.run.kind,
      frameCount: tl.frames.length,
      currentIndex: tl.currentIndex,
      currentTick: tl.currentTick,
      currentSimTimeS: tl.currentSimTimeS,
      computedDurationS: tl.computedDurationS,
      plannedDurationS: tl.run.plannedDurationS,
      minTick: tl.minTick,
      maxTick: tl.maxTick,
      ended: tl.run.ended,
      coreRealtime: tl.coreRealtime,
      spatialNodes: nodes,
      spatialNodeById: nodeById,
      designDrift,
      trailsEnabled: this.trailsEnabled,
      trails,
      v5OverlaysEnabled: this.v5OverlaysEnabled,
      v5Overlays,
      spatialHonestyBanner,
      perfBudgetExpanded: this.perfBudgetExpanded,
      performanceBudget,
      workbenchTransform: this.workbenchTransform,
      inspectedBadge: this.inspectedBadge,
      lastRunRequest: this.lastRunRequest,
      editingLocked: this.mode === "run_view",
      manualControlInXrSupported: false,
      physicsDuplicated: false,
      headLocked: false,
      verdict: null,
      honestyLabel: L1_HONESTY_LABEL,
      l3HonestyLabel: L3_HONESTY_LABEL,
      announcement: this.announcementOverride ?? tl.announcement,
      lastError: tl.lastError,
    };
  }

  private commitState(): XRRunViewState {
    const next = this.buildState(this.timelineController.state);
    this.currentState = next;
    this.callbacks.onStateChange?.(next);
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}

export { TIMELINE_MS_PER_SECOND };
