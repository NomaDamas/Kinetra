import type {
  PmndrsXRStoreLike,
  PmndrsXRStoreStateLike,
  XRFrameLike,
  XRHandedness,
  XRInputSourceLike,
  XRPoseLike,
  XRPoseTransform,
  XRReferenceSpaceLike,
  XRReferenceSpaceType,
  XRSessionLike,
  XRSessionMode,
  XRSpaceLike,
  XRSystemLike,
} from "./contract.ts";

/**
 * Deterministic WebXR Emulator & `@pmndrs/xr` Store Harness (`XR-01a`, Issue #204).
 *
 * Models the exact Meta Quest 3 IWER + `@pmndrs/xr` session contract validated in A0-02b
 * (`spikes/webxr/REPORT.md` & `spikes/webxr/src/app.js`):
 * - `immersive-vr` and optional `immersive-ar` support negotiation (`isSessionSupported`)
 * - Reference space creation (`local-floor` with `local` fallback)
 * - Deterministic frame stepping (`stepFrame(timeMs)`) with viewer pose & left/right controller
 *   grip poses (in WebXR +Y-up coordinates)
 * - Programmatic session end (`session.end()`) and headset/system-initiated interruption
 *   (`triggerExternalSessionEnd()`)
 * - `@pmndrs/xr`-compatible store wrapper (`createEmulatedPmndrsStore`) that mirrors `enterVR`,
 *   `enterAR`, `update(frame, deltaMs)`, `getState()`, and `onSessionEnd`
 */

export interface EmulatedControllerState {
  readonly handedness: Exclude<XRHandedness, "none">;
  readonly profiles: readonly string[];
  readonly gripSpace: XRSpaceLike;
  readonly targetRaySpace: XRSpaceLike;
  position: { x: number; y: number; z: number };
  orientation: { x: number; y: number; z: number; w: number };
  squeezeValue: number;
  triggerValue: number;
  hasHand: boolean;
}

export interface EmulatedWebXROptions {
  readonly deviceName?: string;
  readonly supportedModes?: readonly XRSessionMode[];
  readonly supportedReferenceSpaces?: readonly XRReferenceSpaceType[];
  readonly nominalFrameRateHz?: number;
  readonly rejectEnterWith?: Error | null;
  readonly initialViewerPoseYUp?: XRPoseTransform;
  readonly initialControllers?: {
    readonly left?: Partial<Pick<EmulatedControllerState, "position" | "orientation" | "hasHand">>;
    readonly right?: Partial<Pick<EmulatedControllerState, "position" | "orientation" | "hasHand">>;
  };
}

const DEFAULT_QUEST3_PROFILES = Object.freeze([
  "meta-quest-touch-plus",
  "oculus-touch-v3",
  "oculus-touch",
  "generic-trigger-squeeze-thumbstick",
]);

function clonePose(pose: XRPoseTransform): XRPoseTransform {
  return {
    position: { ...pose.position },
    orientation: { ...pose.orientation },
  };
}

export class EmulatedXRSession implements XRSessionLike {
  readonly mode: XRSessionMode;
  readonly frameRate: number;
  readonly visibilityState: "visible" | "visible-blurred" | "hidden" = "visible";

  private readonly supportedRefSpaces: ReadonlySet<XRReferenceSpaceType>;
  private readonly listeners = new Map<string, Set<() => void>>();
  private readonly pendingRafs = new Map<number, (timeMs: number, frame: XRFrameLike) => void>();
  private nextRafId = 1;
  private ended = false;
  private viewerPoseYUp: XRPoseTransform;
  readonly controllers: {
    readonly left: EmulatedControllerState;
    readonly right: EmulatedControllerState;
  };
  private readonly inputList: XRInputSourceLike[];

  constructor(params: {
    readonly mode: XRSessionMode;
    readonly frameRate: number;
    readonly supportedRefSpaces: readonly XRReferenceSpaceType[];
    readonly viewerPoseYUp: XRPoseTransform;
    readonly controllers: {
      readonly left: EmulatedControllerState;
      readonly right: EmulatedControllerState;
    };
  }) {
    this.mode = params.mode;
    this.frameRate = params.frameRate;
    this.supportedRefSpaces = new Set(params.supportedRefSpaces);
    this.viewerPoseYUp = clonePose(params.viewerPoseYUp);
    this.controllers = params.controllers;
    this.inputList = [
      this.makeInputSource(this.controllers.left),
      this.makeInputSource(this.controllers.right),
    ];
  }

  get isEnded(): boolean {
    return this.ended;
  }

  get inputSources(): readonly XRInputSourceLike[] {
    return this.inputList;
  }

  get pendingFrameCallbackCount(): number {
    return this.pendingRafs.size;
  }

  setViewerPoseYUp(pose: XRPoseTransform): void {
    this.viewerPoseYUp = clonePose(pose);
  }

  setControllerPositionYUp(
    handedness: "left" | "right",
    x: number,
    y: number,
    z: number,
  ): void {
    this.controllers[handedness].position = { x, y, z };
  }

  setControllerOrientationYUp(
    handedness: "left" | "right",
    x: number,
    y: number,
    z: number,
    w: number,
  ): void {
    this.controllers[handedness].orientation = { x, y, z, w };
  }

  async requestReferenceSpace(type: XRReferenceSpaceType): Promise<XRReferenceSpaceLike> {
    if (this.ended) {
      throw new Error("XRSession has already ended");
    }
    if (!this.supportedRefSpaces.has(type)) {
      throw new Error(`Reference space "${type}" is not supported by this device`);
    }
    return { type };
  }

  requestAnimationFrame(callback: (timeMs: number, frame: XRFrameLike) => void): number {
    if (this.ended) return 0;
    const id = this.nextRafId++;
    this.pendingRafs.set(id, callback);
    return id;
  }

  cancelAnimationFrame(handle: number): void {
    this.pendingRafs.delete(handle);
  }

  /** Deterministically advance the emulated WebXR session by one frame at `timeMs`. */
  stepFrame(timeMs: number): boolean {
    if (this.ended) return false;
    const callbacks = [...this.pendingRafs.entries()];
    this.pendingRafs.clear();
    if (callbacks.length === 0) return false;

    const frame = this.createFrame();
    for (const [, cb] of callbacks) {
      if (this.ended) break;
      cb(timeMs, frame);
    }
    return true;
  }

  createFrame(): XRFrameLike {
    const poseForSpace = (space: XRSpaceLike): XRPoseLike | null => {
      if (space === this.controllers.left.gripSpace || space === this.controllers.left.targetRaySpace) {
        return {
          transform: {
            position: { ...this.controllers.left.position },
            orientation: { ...this.controllers.left.orientation },
          },
        };
      }
      if (space === this.controllers.right.gripSpace || space === this.controllers.right.targetRaySpace) {
        return {
          transform: {
            position: { ...this.controllers.right.position },
            orientation: { ...this.controllers.right.orientation },
          },
        };
      }
      return null;
    };

    return {
      session: this,
      getViewerPose: () => ({
        transform: clonePose(this.viewerPoseYUp),
      }),
      getPose: (space) => poseForSpace(space),
    };
  }

  async end(): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    this.pendingRafs.clear();
    this.dispatch("end");
  }

  /** Simulate a headset/system-initiated exit (e.g. Quest home button or lost tracking). */
  triggerExternalEnd(): void {
    if (this.ended) return;
    this.ended = true;
    this.pendingRafs.clear();
    this.dispatch("end");
  }

  triggerInputSourcesChange(): void {
    if (this.ended) return;
    this.dispatch("inputsourceschange");
  }

  addEventListener(
    type: "end" | "inputsourceschange" | "visibilitychange",
    listener: () => void,
  ): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(
    type: "end" | "inputsourceschange" | "visibilitychange",
    listener: () => void,
  ): void {
    this.listeners.get(type)?.delete(listener);
  }

  private dispatch(type: string): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const listener of [...set]) {
      listener();
    }
  }

  private makeInputSource(ctrl: EmulatedControllerState): XRInputSourceLike {
    return {
      handedness: ctrl.handedness,
      targetRayMode: "tracked-pointer",
      profiles: ctrl.profiles,
      gripSpace: ctrl.gripSpace,
      targetRaySpace: ctrl.targetRaySpace,
      hand: ctrl.hasHand ? { size: 25 } : null,
    };
  }
}

export class EmulatedXRSystem implements XRSystemLike {
  readonly _kinetraEmulator: string;
  private readonly supportedModes: ReadonlySet<XRSessionMode>;
  private readonly supportedRefSpaces: readonly XRReferenceSpaceType[];
  private readonly nominalFrameRateHz: number;
  private rejectEnterWith: Error | null;
  private viewerPoseYUp: XRPoseTransform;
  private readonly initialControllers?: EmulatedWebXROptions["initialControllers"];

  lastSession: EmulatedXRSession | null = null;
  requestCount = 0;

  constructor(options: EmulatedWebXROptions = {}) {
    this._kinetraEmulator = options.deviceName ?? "Meta Quest 3 (IWER)";
    this.supportedModes = new Set(options.supportedModes ?? ["immersive-vr"]);
    this.supportedRefSpaces = options.supportedReferenceSpaces ?? ["local-floor", "local"];
    this.nominalFrameRateHz = options.nominalFrameRateHz ?? 120;
    this.rejectEnterWith = options.rejectEnterWith ?? null;
    this.viewerPoseYUp = clonePose(
      options.initialViewerPoseYUp ?? {
        position: { x: 0, y: 1.55, z: 0.6 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    );
    this.initialControllers = options.initialControllers;
  }

  setRejectEnterWith(err: Error | null): void {
    this.rejectEnterWith = err;
  }

  async isSessionSupported(mode: XRSessionMode): Promise<boolean> {
    return this.supportedModes.has(mode);
  }

  async requestSession(mode: XRSessionMode): Promise<EmulatedXRSession> {
    this.requestCount += 1;
    if (this.rejectEnterWith) {
      throw this.rejectEnterWith;
    }
    if (!this.supportedModes.has(mode)) {
      throw new Error(`Unsupported WebXR session mode: ${mode}`);
    }

    const left: EmulatedControllerState = {
      handedness: "left",
      profiles: DEFAULT_QUEST3_PROFILES,
      gripSpace: { id: "left-grip" },
      targetRaySpace: { id: "left-ray" },
      position: { ...(this.initialControllers?.left?.position ?? { x: -0.25, y: 1.15, z: -0.35 }) },
      orientation: { ...(this.initialControllers?.left?.orientation ?? { x: 0, y: 0, z: 0, w: 1 }) },
      squeezeValue: 0,
      triggerValue: 0,
      hasHand: this.initialControllers?.left?.hasHand ?? false,
    };
    const right: EmulatedControllerState = {
      handedness: "right",
      profiles: DEFAULT_QUEST3_PROFILES,
      gripSpace: { id: "right-grip" },
      targetRaySpace: { id: "right-ray" },
      position: { ...(this.initialControllers?.right?.position ?? { x: 0.25, y: 1.15, z: -0.35 }) },
      orientation: { ...(this.initialControllers?.right?.orientation ?? { x: 0, y: 0, z: 0, w: 1 }) },
      squeezeValue: 0,
      triggerValue: 0,
      hasHand: this.initialControllers?.right?.hasHand ?? false,
    };

    const session = new EmulatedXRSession({
      mode,
      frameRate: this.nominalFrameRateHz,
      supportedRefSpaces: this.supportedRefSpaces,
      viewerPoseYUp: this.viewerPoseYUp,
      controllers: { left, right },
    });
    this.lastSession = session;
    return session;
  }
}

export interface EmulatedPmndrsStore extends PmndrsXRStoreLike {
  readonly updateCalls: number;
  readonly enterVRCalls: number;
  readonly enterARCalls: number;
  readonly activeSession: EmulatedXRSession | null;
}

/**
 * Create a deterministic `@pmndrs/xr`-compatible `XRStore` backed by `EmulatedXRSystem`
 * (mirrors `createXRStore` from `spikes/webxr/src/app.js` for unit/CI testing without WebGL).
 */
export function createEmulatedPmndrsStore(xrSystem: EmulatedXRSystem): EmulatedPmndrsStore {
  let session: EmulatedXRSession | null = null;
  let mode: XRSessionMode | null = null;
  let originReferenceSpace: XRReferenceSpaceLike | null = null;
  const endListeners = new Set<() => void>();
  let updateCalls = 0;
  let enterVRCalls = 0;
  let enterARCalls = 0;

  async function enterMode(targetMode: XRSessionMode): Promise<EmulatedXRSession> {
    const next = await xrSystem.requestSession(targetMode);
    originReferenceSpace = await next.requestReferenceSpace("local-floor").catch(() =>
      next.requestReferenceSpace("local"),
    );
    session = next;
    mode = targetMode;
    next.addEventListener("end", () => {
      if (session === next) {
        session = null;
        mode = null;
        originReferenceSpace = null;
      }
      for (const listener of [...endListeners]) {
        listener();
      }
    });
    return next;
  }

  return {
    get updateCalls() {
      return updateCalls;
    },
    get enterVRCalls() {
      return enterVRCalls;
    },
    get enterARCalls() {
      return enterARCalls;
    },
    get activeSession() {
      return session;
    },
    getState(): PmndrsXRStoreStateLike {
      return {
        session,
        mode,
        originReferenceSpace,
        inputSourceStates: session
          ? session.inputSources.map((inputSource) => ({
              type: inputSource.hand ? "hand" : "controller",
              inputSource,
            }))
          : [],
      };
    },
    async enterVR(): Promise<XRSessionLike | undefined> {
      enterVRCalls += 1;
      return enterMode("immersive-vr");
    },
    async enterAR(): Promise<XRSessionLike | undefined> {
      enterARCalls += 1;
      return enterMode("immersive-ar");
    },
    update(_frame: XRFrameLike | undefined, _deltaMs: number): void {
      updateCalls += 1;
    },
    onSessionEnd(listener: () => void): () => void {
      endListeners.add(listener);
      return () => {
        endListeners.delete(listener);
      };
    },
    destroy(): void {
      endListeners.clear();
    },
  };
}
