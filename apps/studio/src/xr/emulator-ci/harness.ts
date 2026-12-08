import type { Publish, Quaternion } from "@kinetra/schemas";
import type {
  SharedSceneNode,
  XRFrameSample,
  XRPoseTransform,
  XRSessionMode,
  XRSessionState,
  XRVector3Tuple,
} from "../contract.ts";
import { xrYUpPosToKinetra } from "../coordinates.ts";
import {
  createEmulatedPmndrsStore,
  EmulatedXRSession,
  EmulatedXRSystem,
  type EmulatedPmndrsStore,
} from "../emulator.ts";
import { XRSessionManager } from "../sessionManager.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type {
  XRCheckpointRecord,
  XRControllerButtonName,
  XRControllerHand,
  XREmulatorBridgeState,
  XREmulatorDeviceProfile,
  XREmulatorDevRuntimeConfig,
  XRFramePacingSummary,
  XRGrabInteractionEvent,
  XRScenarioCheck,
  XRScenarioDefinition,
  XRScenarioEvidence,
  XRScenarioStep,
} from "./contract.ts";
import {
  getEmulatorDeviceProfile,
  META_QUEST_3_PROFILE_ID,
  XR_EMULATOR_TOOL_PROVENANCE,
} from "./provenance.ts";
import { createDevRuntimeConfig, DEFAULT_DEV_FRAME_INTERVAL_MS } from "./runtime.ts";

/**
 * Deterministic WebXR Emulator Dev & CI Harness (`XR-01b`, Issue #205).
 *
 * Drives `XRSessionManager` + `EmulatedXRSystem` + `EmulatedPmndrsStore` + `SharedSceneAdapter`
 * frame-by-frame with scripted viewer/controller poses and squeeze/trigger button inputs.
 *
 * Mirrors the exact A0-02b IWER grab semantics (`spikes/webxr/src/app.js` & `driver.mjs`):
 * - A controller moving without squeezing never moves a scene instance.
 * - Squeezing while the controller's grab sphere (`profile.grabRadiusM`) overlaps a scene
 *   instance starts a grab and records `gripAtGrab`.
 * - While held, the instance tracks the controller's grip displacement in WebXR +Y-up space.
 * - Releasing squeeze ends the grab and emits a `move_instance` Core Hub `publish` message
 *   with `origin: "xr"` in Kinetra canonical +Z-up coordinates.
 * - Moving the controller after release leaves the released instance stationary.
 */

/** Position tolerance matching `spikes/webxr/src/expected.js` (0.1 mm = 1e-4 m). */
export const XR_POSITION_TOLERANCE_M = 1e-4;

/** Threshold for treating an analog squeeze/trigger axis value as pressed. */
export const XR_BUTTON_PRESS_THRESHOLD = 0.5;

export interface XRControllerButtonState {
  squeeze: number;
  trigger: number;
  thumbstick: number;
  "a-button": number;
  "b-button": number;
  "x-button": number;
  "y-button": number;
}

interface ActiveGrabState {
  readonly hand: XRControllerHand;
  readonly instanceId: string;
  readonly startInstancePosYUp: XRVector3Tuple;
  readonly startGripPosYUp: XRVector3Tuple;
  readonly startInstanceOrientationYUp: Quaternion;
}

export interface XREmulatorCIHarnessOptions {
  readonly sharedScene: SharedSceneAdapter;
  readonly deviceProfileId?: string;
  readonly profileOverride?: XREmulatorDeviceProfile;
  readonly frameIntervalMs?: number;
  readonly localProfilesPath?: string;
  readonly usePmndrsStore?: boolean;
  readonly initialTimeMs?: number;
  /**
   * Optional hook invoked when a grab completes and a `move_instance` `publish` message
   * is emitted (allows tests or an in-memory Core Hub mock to echo `applied` back into
   * `sharedScene`).
   */
  readonly onPublishCommand?: (message: Publish) => void;
}

function createZeroButtons(): XRControllerButtonState {
  return {
    squeeze: 0,
    trigger: 0,
    thumbstick: 0,
    "a-button": 0,
    "b-button": 0,
    "x-button": 0,
    "y-button": 0,
  };
}

function addVec3(a: XRVector3Tuple, b: XRVector3Tuple): XRVector3Tuple {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

/**
 * Pure arithmetic helpers matching `spikes/webxr/src/expected.js`, typed in 3D SI metres.
 */
export function expectedGrabFinalPositionYUp(
  startPosYUp: XRVector3Tuple,
  gripAtGrabYUp: XRVector3Tuple,
  gripBeforeReleaseYUp: XRVector3Tuple,
): XRVector3Tuple {
  return {
    x: startPosYUp.x + (gripBeforeReleaseYUp.x - gripAtGrabYUp.x),
    y: startPosYUp.y + (gripBeforeReleaseYUp.y - gripAtGrabYUp.y),
    z: startPosYUp.z + (gripBeforeReleaseYUp.z - gripAtGrabYUp.z),
  };
}

export function maxAxisErrorM(actual: XRVector3Tuple, expected: XRVector3Tuple): number {
  return Math.max(
    Math.abs(actual.x - expected.x),
    Math.abs(actual.y - expected.y),
    Math.abs(actual.z - expected.z),
  );
}

export function summarizeFramePacing(
  timesMs: readonly number[],
  nominalFrameRateHz: number | null,
): XRFramePacingSummary {
  if (timesMs.length < 2) {
    throw new Error("summarizeFramePacing requires at least two frame timestamps");
  }
  const intervals: number[] = [];
  for (let i = 1; i < timesMs.length; i += 1) {
    intervals.push(timesMs[i]! - timesMs[i - 1]!);
  }
  const sorted = [...intervals].sort((a, b) => a - b);
  const quantile = (p: number): number =>
    sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
  const meanIntervalMs = intervals.reduce((sum, dt) => sum + dt, 0) / intervals.length;

  return {
    frames: timesMs.length,
    meanIntervalMs,
    fps: meanIntervalMs > 0 ? 1000 / meanIntervalMs : 0,
    p50IntervalMs: quantile(0.5),
    p99IntervalMs: quantile(0.99),
    maxIntervalMs: sorted[sorted.length - 1]!,
    nominalFrameRateHz,
    honestyNote:
      "Deterministic emulator frame cadence (not a headset measurement; real headset FPS requires XR-01c hardware run)",
  };
}

/**
 * Closest-point distance from a point in Kinetra +Z-up metres to an axis-aligned box
 * in Kinetra +Z-up metres. Used to test overlap between a controller grab sphere and a
 * scene node's bounding volume without needing Three.js WebGL buffers in Node CI.
 */
function pointToAabbDistanceM(
  point: XRVector3Tuple,
  min: XRVector3Tuple,
  max: XRVector3Tuple,
): number {
  const dx = point.x < min.x ? min.x - point.x : point.x > max.x ? point.x - max.x : 0;
  const dy = point.y < min.y ? min.y - point.y : point.y > max.y ? point.y - max.y : 0;
  const dz = point.z < min.z ? min.z - point.z : point.z > max.z ? point.z - max.z : 0;
  return Math.hypot(dx, dy, dz);
}

export class XREmulatorCIHarness {
  readonly profile: XREmulatorDeviceProfile;
  readonly runtimeConfig: XREmulatorDevRuntimeConfig;
  readonly sharedScene: SharedSceneAdapter;
  readonly xrSystem: EmulatedXRSystem;
  readonly pmndrsStore: EmulatedPmndrsStore | null;
  readonly manager: XRSessionManager;

  private readonly frameIntervalMs: number;
  private readonly onPublishCommand?: (message: Publish) => void;

  private clockMs: number;
  private frameTimesMs: number[] = [];
  private frameSamples: XRFrameSample[] = [];
  private grabEvents: XRGrabInteractionEvent[] = [];
  private emittedMessages: Publish[] = [];
  private activeGrab: ActiveGrabState | null = null;
  private grabStarts = 0;
  private grabEnds = 0;
  private lastError: string | null = null;
  private nativeXrDetectedBeforeInstall = false;

  /** Live visual overrides in WebXR +Y-up while a part is held or after a local release before Core echoes `applied`. */
  private readonly overridePositionsYUp = new Map<string, XRVector3Tuple>();
  private readonly buttonState: Record<XRControllerHand, XRControllerButtonState> = {
    left: createZeroButtons(),
    right: createZeroButtons(),
  };
  private readonly prevSqueezed: Record<XRControllerHand, boolean> = {
    left: false,
    right: false,
  };

  private readonly unsubFrame: () => void;

  constructor(options: XREmulatorCIHarnessOptions) {
    this.profile =
      options.profileOverride ??
      getEmulatorDeviceProfile(options.deviceProfileId ?? META_QUEST_3_PROFILE_ID);
    this.frameIntervalMs = options.frameIntervalMs ?? DEFAULT_DEV_FRAME_INTERVAL_MS;
    this.runtimeConfig = createDevRuntimeConfig({
      deviceProfileId: this.profile.id,
      localProfilesPath: options.localProfilesPath,
      frameIntervalMs: this.frameIntervalMs,
    });
    this.sharedScene = options.sharedScene;
    this.onPublishCommand = options.onPublishCommand;
    this.clockMs = options.initialTimeMs ?? 0;

    this.xrSystem = new EmulatedXRSystem({
      deviceName: this.profile.displayName,
      supportedModes: this.profile.supportedModes,
      supportedReferenceSpaces: this.profile.supportedReferenceSpaces,
      nominalFrameRateHz: this.profile.nominalFrameRateHz,
      initialViewerPoseYUp: this.profile.defaultViewerPoseYUp,
      initialControllers: {
        left: {
          position: this.profile.defaultControllerPosesYUp.left.position,
          orientation: this.profile.defaultControllerPosesYUp.left.orientation,
        },
        right: {
          position: this.profile.defaultControllerPosesYUp.right.position,
          orientation: this.profile.defaultControllerPosesYUp.right.orientation,
        },
      },
    });

    const usePmndrs = options.usePmndrsStore ?? true;
    this.pmndrsStore = usePmndrs ? createEmulatedPmndrsStore(this.xrSystem) : null;

    this.manager = new XRSessionManager({
      sharedScene: this.sharedScene,
      pmndrsStore: this.pmndrsStore,
      environment: {
        isSecureContext: true,
        xr: this.xrSystem,
        userAgent: this.profile.userAgent,
      },
      defaultInit: {
        emulate: false,
        baseAssetPath: this.runtimeConfig.localProfilesPath,
      },
    });

    this.unsubFrame = this.manager.onFrame((sample) => {
      this.handleFrameSample(sample);
    });
  }

  get activeSession(): EmulatedXRSession | null {
    return this.pmndrsStore?.activeSession ?? this.xrSystem.lastSession;
  }

  get currentTimeMs(): number {
    return this.clockMs;
  }

  get recordedFrameTimesMs(): readonly number[] {
    return this.frameTimesMs;
  }

  get recordedSamples(): readonly XRFrameSample[] {
    return this.frameSamples;
  }

  get recordedGrabEvents(): readonly XRGrabInteractionEvent[] {
    return this.grabEvents;
  }

  get publishedMessages(): readonly Publish[] {
    return this.emittedMessages;
  }

  setNativeXrDetectedBeforeInstall(detected: boolean): void {
    this.nativeXrDetectedBeforeInstall = detected;
  }

  /**
   * Read the current WebXR +Y-up position of a scene instance (respecting active grab
   * displacement or post-release override if Core has not echoed `applied` yet).
   */
  getInstancePositionYUp(instanceId: string): XRVector3Tuple | null {
    const override = this.overridePositionsYUp.get(instanceId);
    if (override) return { ...override };
    const node = this.sharedScene.snapshot.nodeById[instanceId];
    return node ? { ...node.xrPosition } : null;
  }

  /** Read the current grip world position in WebXR +Y-up metres for a controller hand. */
  getGripWorldYUp(hand: XRControllerHand): XRVector3Tuple | null {
    const session = this.activeSession;
    if (!session || session.isEnded) return null;
    const ctrl = session.controllers[hand];
    return addVec3(ctrl.position, this.profile.gripOffsetYUp);
  }

  /** Produce the JSON-serialisable bridge snapshot (mirrors `window.__xr` in A0-02b). */
  getBridgeState(): XREmulatorBridgeState {
    const state = this.manager.currentState;
    return {
      ready: true,
      deviceProfileId: this.profile.id,
      deviceName: this.profile.displayName,
      forceInstalled: this.runtimeConfig.forceInstall,
      nativeXrDetectedBeforeInstall: this.nativeXrDetectedBeforeInstall,
      sessionActive: this.manager.isSessionActive,
      sessionPhase: state.phase,
      sessionMode: state.mode,
      frames: this.frameTimesMs.length,
      frameTimesMs: [...this.frameTimesMs],
      grabStarts: this.grabStarts,
      grabEnds: this.grabEnds,
      heldInstanceId: this.activeGrab?.instanceId ?? null,
      heldByHand: this.activeGrab?.hand ?? null,
      gripWorldYUp: {
        left: this.getGripWorldYUp("left"),
        right: this.getGripWorldYUp("right"),
      },
      lastError: this.lastError ?? state.lastError,
      emittedCommandsCount: this.emittedMessages.length,
    };
  }

  async enterSession(mode?: XRSessionMode): Promise<XRSessionState> {
    await this.manager.checkSupport();
    return this.manager.enter(mode ? { mode } : undefined);
  }

  async exitSession(external = false): Promise<XRSessionState> {
    if (external && this.activeSession && !this.activeSession.isEnded) {
      this.activeSession.triggerExternalEnd();
      return this.manager.currentState;
    }
    return this.manager.exit();
  }

  setViewerPoseYUp(pose: XRPoseTransform): void {
    const session = this.activeSession;
    if (!session || session.isEnded) {
      throw new Error("Cannot set viewer pose when no emulated XR session is active");
    }
    session.setViewerPoseYUp(pose);
  }

  setControllerPositionYUp(hand: XRControllerHand, position: XRVector3Tuple): void {
    const session = this.activeSession;
    if (!session || session.isEnded) {
      throw new Error("Cannot set controller position when no emulated XR session is active");
    }
    session.setControllerPositionYUp(hand, position.x, position.y, position.z);
  }

  setControllerOrientationYUp(
    hand: XRControllerHand,
    orientation: XRPoseTransform["orientation"],
  ): void {
    const session = this.activeSession;
    if (!session || session.isEnded) {
      throw new Error("Cannot set controller orientation when no emulated XR session is active");
    }
    session.setControllerOrientationYUp(
      hand,
      orientation.x,
      orientation.y,
      orientation.z,
      orientation.w,
    );
  }

  setControllerButton(
    hand: XRControllerHand,
    button: XRControllerButtonName,
    value: number,
  ): void {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
    this.buttonState[hand][button] = clamped;

    const session = this.activeSession;
    if (session && !session.isEnded) {
      if (button === "squeeze") {
        session.controllers[hand].squeezeValue = clamped;
      } else if (button === "trigger") {
        session.controllers[hand].triggerValue = clamped;
      }
    }
  }

  /** Advance the emulated XR session deterministically by `count` frames. */
  stepFrames(count = 1, intervalMs = this.frameIntervalMs): number {
    const session = this.activeSession;
    if (!session || session.isEnded) return 0;

    let stepped = 0;
    for (let i = 0; i < count; i += 1) {
      this.clockMs += intervalMs;
      if (!session.stepFrame(this.clockMs)) {
        break;
      }
      stepped += 1;
    }
    return stepped;
  }

  /**
   * Execute a full scripted scenario and return structured JSON-serialisable evidence
   * with checkpoints, frame pacing stats, and DoD-level checks.
   */
  async runScenario(
    scenario: XRScenarioDefinition,
    extraChecks?: (context: {
      readonly checkpoints: Readonly<Record<string, XRCheckpointRecord>>;
      readonly harness: XREmulatorCIHarness;
    }) => readonly XRScenarioCheck[],
  ): Promise<XRScenarioEvidence> {
    const checkpoints: Record<string, XRCheckpointRecord> = {};
    const stepIntervalMs = scenario.frameIntervalMs ?? this.frameIntervalMs;

    for (const step of scenario.steps) {
      await this.executeStep(step, stepIntervalMs, checkpoints);
    }

    const finalState = this.manager.currentState;
    const framePacing =
      this.frameTimesMs.length >= 2
        ? summarizeFramePacing(this.frameTimesMs, finalState.metrics.nominalFrameRateHz)
        : null;

    const baseChecks: XRScenarioCheck[] = [
      {
        name: "emulator runtime detected",
        passed: finalState.capabilities.runtimeSource === "emulator",
        detail: `runtimeSource=${finalState.capabilities.runtimeSource}, device=${finalState.capabilities.emulatorDeviceName ?? "none"}`,
      },
      {
        name: "no unhandled harness errors",
        passed: this.lastError === null && finalState.lastError === null,
        detail: this.lastError ?? finalState.lastError ?? "ok",
      },
      {
        name: "shared scene preserved without physics duplication",
        passed: this.sharedScene.snapshot.physicsDuplicated === false,
        detail: `nodes=${this.sharedScene.snapshot.nodes.length}, physicsDuplicated=${String(this.sharedScene.snapshot.physicsDuplicated)}`,
      },
    ];

    const customChecks = extraChecks ? extraChecks({ checkpoints, harness: this }) : [];
    const checks = [...baseChecks, ...customChecks];

    return {
      scenarioId: scenario.id,
      title: scenario.title,
      deviceProfileId: this.profile.id,
      deviceName: this.profile.displayName,
      runtimeSource: finalState.capabilities.runtimeSource,
      passed: checks.every((c) => c.passed),
      checks,
      totalFrames: this.frameTimesMs.length,
      frameTimesMs: [...this.frameTimesMs],
      framePacing,
      checkpoints,
      grabEvents: [...this.grabEvents],
      emittedMessages: [...this.emittedMessages],
      finalSessionState: finalState,
      toolProvenanceIds: XR_EMULATOR_TOOL_PROVENANCE.map((p) => p.ledgerId),
    };
  }

  async dispose(): Promise<void> {
    this.unsubFrame();
    await this.manager.dispose();
  }

  private async executeStep(
    step: XRScenarioStep,
    intervalMs: number,
    checkpoints: Record<string, XRCheckpointRecord>,
  ): Promise<void> {
    switch (step.type) {
      case "enter_session": {
        await this.manager.checkSupport();
        await this.manager.enter({
          mode: step.mode,
          referenceSpaceType: step.referenceSpaceType,
        });
        return;
      }
      case "exit_session": {
        await this.exitSession(Boolean(step.external));
        return;
      }
      case "set_viewer_pose": {
        this.setViewerPoseYUp(step.poseYUp);
        this.stepFrames(1, intervalMs);
        return;
      }
      case "move_controller": {
        const session = this.activeSession;
        if (!session || session.isEnded) {
          throw new Error("move_controller requires an active XR session");
        }
        const start = { ...session.controllers[step.hand].position };
        const target = step.targetPositionYUp;
        const steps = Math.max(1, Math.floor(step.steps ?? 1));
        for (let k = 1; k <= steps; k += 1) {
          const t = k / steps;
          this.setControllerPositionYUp(step.hand, {
            x: start.x + (target.x - start.x) * t,
            y: start.y + (target.y - start.y) * t,
            z: start.z + (target.z - start.z) * t,
          });
          if (step.targetOrientationYUp && k === steps) {
            this.setControllerOrientationYUp(step.hand, step.targetOrientationYUp);
          }
          this.stepFrames(1, intervalMs);
        }
        return;
      }
      case "move_controller_relative": {
        const session = this.activeSession;
        if (!session || session.isEnded) {
          throw new Error("move_controller_relative requires an active XR session");
        }
        const start = { ...session.controllers[step.hand].position };
        const target = addVec3(start, step.deltaYUp);
        const steps = Math.max(1, Math.floor(step.steps ?? 1));
        for (let k = 1; k <= steps; k += 1) {
          const t = k / steps;
          this.setControllerPositionYUp(step.hand, {
            x: start.x + (target.x - start.x) * t,
            y: start.y + (target.y - start.y) * t,
            z: start.z + (target.z - start.z) * t,
          });
          this.stepFrames(1, intervalMs);
        }
        return;
      }
      case "set_button": {
        this.setControllerButton(step.hand, step.button, step.value);
        const settle = Math.max(1, Math.floor(step.settleFrames ?? 1));
        this.stepFrames(settle, intervalMs);
        return;
      }
      case "wait_frames": {
        this.stepFrames(Math.max(1, Math.floor(step.count)), intervalMs);
        return;
      }
      case "checkpoint": {
        checkpoints[step.id] = this.captureCheckpoint(step.id);
        return;
      }
    }
  }

  private captureCheckpoint(id: string): XRCheckpointRecord {
    const state = this.manager.currentState;
    const lastSample = this.frameSamples[this.frameSamples.length - 1] ?? null;
    const instancePositionsYUp: Record<string, XRVector3Tuple> = {};
    const instancePositionsKinetraZUp: Record<string, XRVector3Tuple> = {};

    for (const node of this.sharedScene.snapshot.nodes) {
      const yUp = this.getInstancePositionYUp(node.instanceId) ?? node.xrPosition;
      instancePositionsYUp[node.instanceId] = yUp;
      instancePositionsKinetraZUp[node.instanceId] = xrYUpPosToKinetra(yUp);
    }

    return {
      id,
      frameIndex: this.frameTimesMs.length,
      timeMs: this.clockMs,
      sessionPhase: state.phase,
      sessionMode: state.mode,
      viewerPoseYUp: lastSample?.viewerPoseYUp ?? null,
      viewerPoseKinetraZUp: state.viewerPoseKinetraZUp,
      gripWorldYUp: {
        left: this.getGripWorldYUp("left"),
        right: this.getGripWorldYUp("right"),
      },
      heldInstanceId: this.activeGrab?.instanceId ?? null,
      instancePositionsYUp,
      instancePositionsKinetraZUp,
      emittedCommandCount: this.emittedMessages.length,
    };
  }

  private handleFrameSample(sample: XRFrameSample): void {
    this.frameTimesMs.push(sample.timeMs);
    this.frameSamples.push(sample);

    for (const hand of ["left", "right"] as const) {
      const gripYUp = this.getGripWorldYUp(hand);
      if (!gripYUp) continue;

      const squeezed = this.buttonState[hand].squeeze >= XR_BUTTON_PRESS_THRESHOLD;
      const wasSqueezed = this.prevSqueezed[hand];
      this.prevSqueezed[hand] = squeezed;

      if (squeezed && !wasSqueezed) {
        this.tryStartGrab(hand, gripYUp, sample);
      } else if (squeezed && this.activeGrab?.hand === hand) {
        this.updateActiveGrab(gripYUp, sample);
      } else if (!squeezed && wasSqueezed && this.activeGrab?.hand === hand) {
        this.finishActiveGrab(gripYUp, sample);
      }
    }
  }

  private tryStartGrab(
    hand: XRControllerHand,
    gripYUp: XRVector3Tuple,
    sample: XRFrameSample,
  ): void {
    if (this.activeGrab) return;
    const hit = this.findNearestGrabbableNode(gripYUp);
    if (!hit) return;

    const currentPosYUp = this.getInstancePositionYUp(hit.instanceId) ?? hit.xrPosition;
    this.activeGrab = {
      hand,
      instanceId: hit.instanceId,
      startInstancePosYUp: currentPosYUp,
      startGripPosYUp: gripYUp,
      startInstanceOrientationYUp: hit.xrOrientation,
    };
    this.grabStarts += 1;
    this.grabEvents.push({
      kind: "grab_start",
      hand,
      instanceId: hit.instanceId,
      frameIndex: sample.frameIndex,
      timeMs: sample.timeMs,
      gripPositionYUp: gripYUp,
      instancePositionYUp: currentPosYUp,
      publishedMessage: null,
    });
  }

  private updateActiveGrab(gripYUp: XRVector3Tuple, sample: XRFrameSample): void {
    const grab = this.activeGrab;
    if (!grab) return;
    const nextPosYUp = expectedGrabFinalPositionYUp(
      grab.startInstancePosYUp,
      grab.startGripPosYUp,
      gripYUp,
    );
    this.overridePositionsYUp.set(grab.instanceId, nextPosYUp);

    this.grabEvents.push({
      kind: "grab_move",
      hand: grab.hand,
      instanceId: grab.instanceId,
      frameIndex: sample.frameIndex,
      timeMs: sample.timeMs,
      gripPositionYUp: gripYUp,
      instancePositionYUp: nextPosYUp,
      publishedMessage: null,
    });
  }

  private finishActiveGrab(gripYUp: XRVector3Tuple, sample: XRFrameSample): void {
    const grab = this.activeGrab;
    if (!grab) return;
    const finalPosYUp = expectedGrabFinalPositionYUp(
      grab.startInstancePosYUp,
      grab.startGripPosYUp,
      gripYUp,
    );
    this.overridePositionsYUp.set(grab.instanceId, finalPosYUp);
    this.activeGrab = null;
    this.grabEnds += 1;

    const targetPoseYUp: XRPoseTransform = {
      position: finalPosYUp,
      orientation: grab.startInstanceOrientationYUp,
    };
    const { message } = this.sharedScene.publishXrMoveInstance(grab.instanceId, targetPoseYUp);
    this.emittedMessages.push(message);
    this.onPublishCommand?.(message);

    this.grabEvents.push({
      kind: "grab_end",
      hand: grab.hand,
      instanceId: grab.instanceId,
      frameIndex: sample.frameIndex,
      timeMs: sample.timeMs,
      gripPositionYUp: gripYUp,
      instancePositionYUp: finalPosYUp,
      publishedMessage: message,
    });
  }

  private findNearestGrabbableNode(gripYUp: XRVector3Tuple): SharedSceneNode | null {
    const gripZUp = xrYUpPosToKinetra(gripYUp);
    let bestNode: SharedSceneNode | null = null;
    let bestDistance = Number.POSITIVE_INFINITY;

    for (const node of this.sharedScene.snapshot.nodes) {
      const currentYUp = this.getInstancePositionYUp(node.instanceId) ?? node.xrPosition;
      const currentZUp = xrYUpPosToKinetra(currentYUp);
      const offsetZUp = {
        x: currentZUp.x - node.kinetraPosition.x,
        y: currentZUp.y - node.kinetraPosition.y,
        z: currentZUp.z - node.kinetraPosition.z,
      };
      const shiftedMin = {
        x: node.pickable.bounds.min.x + offsetZUp.x,
        y: node.pickable.bounds.min.y + offsetZUp.y,
        z: node.pickable.bounds.min.z + offsetZUp.z,
      };
      const shiftedMax = {
        x: node.pickable.bounds.max.x + offsetZUp.x,
        y: node.pickable.bounds.max.y + offsetZUp.y,
        z: node.pickable.bounds.max.z + offsetZUp.z,
      };

      const surfaceDist = pointToAabbDistanceM(gripZUp, shiftedMin, shiftedMax);
      if (surfaceDist <= this.profile.grabRadiusM) {
        const centerDist = Math.hypot(
          gripYUp.x - currentYUp.x,
          gripYUp.y - currentYUp.y,
          gripYUp.z - currentYUp.z,
        );
        if (centerDist < bestDistance) {
          bestDistance = centerDist;
          bestNode = node;
        }
      }
    }

    return bestNode;
  }
}
