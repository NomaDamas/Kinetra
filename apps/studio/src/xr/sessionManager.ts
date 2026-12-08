import type {
  PmndrsXRStoreLike,
  XRCapabilitySnapshot,
  XRFallbackReason,
  XRFrameLike,
  XRFrameSample,
  XRInputSourceLike,
  XRInputSourceSnapshot,
  XRPoseLike,
  XRPoseTransform,
  XRReferenceSpaceLike,
  XRReferenceSpaceType,
  XRRuntimeSource,
  XRSessionInitConfig,
  XRSessionLike,
  XRSessionMetrics,
  XRSessionMode,
  XRSessionState,
  XRSystemLike,
} from "./contract.ts";
import { XR_SESSION_MODES } from "./contract.ts";
import { xrYUpPoseToKinetra } from "./coordinates.ts";
import type { SharedSceneAdapter } from "./sharedScene.ts";

/**
 * WebXR Session Manager (`XR-01a`, Issue #204).
 *
 * Responsibilities:
 * 1. Feature detection: probes `isSecureContext`, `navigator.xr`, `isSessionSupported` for both
 *    `immersive-vr` and `immersive-ar`, and detects emulated runtimes (e.g. IWER Meta Quest 3
 *    from A0-02b `spikes/webxr`).
 * 2. Enter/exit lifecycle: enters via `@pmndrs/xr` store (`enterVR` / `enterAR`) when supplied,
 *    or directly via `XRSystem.requestSession` when running renderer-agnostically; cleanly handles
 *    both user-triggered `exit()` and headset/system-initiated `end` events without dangling RAFs
 *    or duplicated listeners.
 * 3. Graceful non-XR fallback: when WebXR is unavailable, insecure, or rejected, transitions cleanly
 *    with a structured `XRFallbackReason` + Korean message while keeping the desktop shared scene intact.
 * 4. Shared scene & pose sync: binds to a `SharedSceneAdapter` so entering/exiting XR preserves the
 *    exact same `Project` revision, scene nodes, and live Core run poses without duplicating physics.
 */

export const DEFAULT_XR_REFERENCE_SPACE: XRReferenceSpaceType = "local-floor";

export const DEFAULT_PMNDRS_XR_OPTIONS = Object.freeze({
  emulate: false as const,
  offerSession: false as const,
  htmlInput: false as const,
  frameBufferScaling: "low" as const,
  anchors: false as const,
  layers: false as const,
  meshDetection: false as const,
  planeDetection: false as const,
  hitTest: false as const,
  domOverlay: false as const,
});

export interface XREnvironmentProbe {
  readonly isSecureContext?: boolean;
  readonly xr?: XRSystemLike | null;
  readonly userAgent?: string;
}

export interface XRSessionManagerOptions {
  /** Shared desktop/XR project & live-run scene adapter. */
  readonly sharedScene: SharedSceneAdapter;
  /** Optional `@pmndrs/xr` store (from `createXRStore`) for pmndrs/xr integration. */
  readonly pmndrsStore?: PmndrsXRStoreLike | null;
  /** Optional environment probe override (defaults to `globalThis.navigator` / `globalThis.isSecureContext`). */
  readonly environment?: XREnvironmentProbe;
  /** Default session init options (`referenceSpaceType`, `optionalFeatures`, `baseAssetPath`). */
  readonly defaultInit?: XRSessionInitConfig;
  readonly onStateChange?: (state: XRSessionState) => void;
  readonly onFrame?: (sample: XRFrameSample) => void;
  readonly onSessionEntered?: (state: XRSessionState) => void;
  readonly onSessionEnded?: (state: XRSessionState) => void;
}

function resolveDefaultEnvironment(): Required<XREnvironmentProbe> {
  const g = globalThis as {
    readonly isSecureContext?: boolean;
    readonly navigator?: {
      readonly xr?: XRSystemLike | null;
      readonly userAgent?: string;
    };
  };
  return {
    isSecureContext: g.isSecureContext ?? true,
    xr: g.navigator?.xr ?? null,
    userAgent: g.navigator?.userAgent ?? "",
  };
}

function detectEmulatorDeviceName(userAgent: string, xr: XRSystemLike | null): string | null {
  if (!xr) return null;
  if (/Quest 3/i.test(userAgent)) return "Meta Quest 3 (IWER)";
  if (/Quest/i.test(userAgent)) return "Meta Quest (IWER)";
  const xrObj: object = xr;
  const ctor = Reflect.get(xrObj, "constructor");
  const ctorName =
    typeof ctor === "function" && typeof ctor.name === "string" ? ctor.name : "";
  if (/IWER|Emulat/i.test(ctorName)) return ctorName;
  if ("_kinetraEmulator" in xrObj) {
    const tag = Reflect.get(xrObj, "_kinetraEmulator");
    return typeof tag === "string" && tag.length > 0 ? tag : "WebXR Emulator";
  }
  return null;
}

export function describeFallbackReason(reason: XRFallbackReason, mode?: XRSessionMode): string | null {
  switch (reason) {
    case "none":
      return null;
    case "no_navigator_xr":
      return "이 브라우저는 WebXR을 지원하지 않아 데스크톱 뷰포트로 계속합니다";
    case "insecure_context":
      return "WebXR은 HTTPS 또는 localhost 보안 컨텍스트가 필요합니다 (데스크톱 뷰포트로 유지)";
    case "mode_not_supported":
      return mode
        ? `현재 장치에서 ${mode} 세션을 지원하지 않아 데스크톱 뷰포트로 유지합니다`
        : "지원되는 몰입형 XR 모드가 없어 데스크톱 뷰포트로 유지합니다";
    case "session_request_failed":
      return "XR 세션을 시작할 수 없어 데스크톱 뷰포트로 복귀했습니다";
    case "session_interrupted":
      return "XR 세션이 종료되어 데스크톱 뷰포트로 복귀했습니다";
  }
}

export function createUncheckedCapabilities(): XRCapabilitySnapshot {
  return {
    checked: false,
    secureContext: true,
    hasNavigatorXr: false,
    runtimeSource: "none",
    supportedModes: {
      "immersive-vr": false,
      "immersive-ar": false,
    },
    preferredMode: null,
    fallbackReason: "none",
    fallbackMessage: null,
    emulatorDeviceName: null,
  };
}

/**
 * Probe WebXR capabilities (`immersive-vr`, `immersive-ar`, secure context, emulator presence)
 * without throwing when WebXR is absent or unsupported.
 */
export async function detectWebXRCapabilities(
  envOverride?: XREnvironmentProbe,
): Promise<XRCapabilitySnapshot> {
  const defaults = resolveDefaultEnvironment();
  const secureContext = envOverride?.isSecureContext ?? defaults.isSecureContext;
  const xr = envOverride && "xr" in envOverride ? (envOverride.xr ?? null) : defaults.xr;
  const userAgent = envOverride?.userAgent ?? defaults.userAgent;

  if (!secureContext) {
    const fallbackReason: XRFallbackReason = "insecure_context";
    return {
      checked: true,
      secureContext: false,
      hasNavigatorXr: Boolean(xr),
      runtimeSource: "none",
      supportedModes: { "immersive-vr": false, "immersive-ar": false },
      preferredMode: null,
      fallbackReason,
      fallbackMessage: describeFallbackReason(fallbackReason),
      emulatorDeviceName: null,
    };
  }

  if (!xr || typeof xr.isSessionSupported !== "function") {
    const fallbackReason: XRFallbackReason = "no_navigator_xr";
    return {
      checked: true,
      secureContext: true,
      hasNavigatorXr: false,
      runtimeSource: "none",
      supportedModes: { "immersive-vr": false, "immersive-ar": false },
      preferredMode: null,
      fallbackReason,
      fallbackMessage: describeFallbackReason(fallbackReason),
      emulatorDeviceName: null,
    };
  }

  const supported: Record<XRSessionMode, boolean> = {
    "immersive-vr": false,
    "immersive-ar": false,
  };

  for (const mode of XR_SESSION_MODES) {
    try {
      supported[mode] = Boolean(await xr.isSessionSupported(mode));
    } catch {
      supported[mode] = false;
    }
  }

  const preferredMode: XRSessionMode | null = supported["immersive-vr"]
    ? "immersive-vr"
    : supported["immersive-ar"]
      ? "immersive-ar"
      : null;

  const emulatorDeviceName = detectEmulatorDeviceName(userAgent, xr);
  const runtimeSource: XRRuntimeSource = emulatorDeviceName ? "emulator" : "native";

  if (!preferredMode) {
    const fallbackReason: XRFallbackReason = "mode_not_supported";
    return {
      checked: true,
      secureContext: true,
      hasNavigatorXr: true,
      runtimeSource,
      supportedModes: supported,
      preferredMode: null,
      fallbackReason,
      fallbackMessage: describeFallbackReason(fallbackReason),
      emulatorDeviceName,
    };
  }

  return {
    checked: true,
    secureContext: true,
    hasNavigatorXr: true,
    runtimeSource,
    supportedModes: supported,
    preferredMode,
    fallbackReason: "none",
    fallbackMessage: null,
    emulatorDeviceName,
  };
}

function poseFromLike(pose: XRPoseLike | null | undefined): XRPoseTransform | null {
  if (!pose?.transform) return null;
  const { position, orientation } = pose.transform;
  if (
    !Number.isFinite(position.x) ||
    !Number.isFinite(position.y) ||
    !Number.isFinite(position.z) ||
    !Number.isFinite(orientation.x) ||
    !Number.isFinite(orientation.y) ||
    !Number.isFinite(orientation.z) ||
    !Number.isFinite(orientation.w)
  ) {
    return null;
  }
  return {
    position: { x: position.x, y: position.y, z: position.z },
    orientation: { x: orientation.x, y: orientation.y, z: orientation.z, w: orientation.w },
  };
}

function collectInputSources(
  session: XRSessionLike,
  pmndrsStore: PmndrsXRStoreLike | null,
  frame?: XRFrameLike,
  refSpace?: XRReferenceSpaceLike | null,
): XRInputSourceSnapshot[] {
  const rawSources: XRInputSourceLike[] = [];
  const storeStates = pmndrsStore?.getState().inputSourceStates;
  if (storeStates && storeStates.length > 0) {
    for (const s of storeStates) {
      rawSources.push(s.inputSource);
    }
  } else if (session.inputSources) {
    for (const src of session.inputSources) {
      rawSources.push(src);
    }
  }

  return rawSources.map((src, index) => {
    const gripSpace = src.gripSpace ?? src.targetRaySpace ?? null;
    const gripPoseYUp =
      frame && refSpace && gripSpace && typeof frame.getPose === "function"
        ? poseFromLike(frame.getPose(gripSpace, refSpace))
        : null;
    const gripPoseKinetraZUp = gripPoseYUp ? xrYUpPoseToKinetra(gripPoseYUp) : null;
    return {
      id: `${src.handedness}-${src.targetRayMode}-${index}`,
      handedness: src.handedness,
      targetRayMode: src.targetRayMode,
      profiles: [...src.profiles],
      hasHand: Boolean(src.hand),
      gripPoseYUp,
      gripPoseKinetraZUp,
    };
  });
}

function createInitialMetrics(): XRSessionMetrics {
  return {
    frameCount: 0,
    lastFrameTimeMs: null,
    nominalFrameRateHz: null,
    enterCount: 0,
    exitCount: 0,
  };
}

export class XRSessionManager {
  private readonly sharedScene: SharedSceneAdapter;
  private readonly pmndrsStore: PmndrsXRStoreLike | null;
  private readonly environment?: XREnvironmentProbe;
  private readonly defaultInit: XRSessionInitConfig;
  private readonly callbacks: {
    readonly onStateChange?: (state: XRSessionState) => void;
    readonly onFrame?: (sample: XRFrameSample) => void;
    readonly onSessionEntered?: (state: XRSessionState) => void;
    readonly onSessionEnded?: (state: XRSessionState) => void;
  };

  private readonly stateListeners = new Set<(state: XRSessionState) => void>();
  private readonly frameListeners = new Set<(sample: XRFrameSample) => void>();
  private readonly unsubscribeScene: () => void;

  private state: XRSessionState;
  private activeSession: XRSessionLike | null = null;
  private referenceSpace: XRReferenceSpaceLike | null = null;
  private rafHandle: number | null = null;
  private lastFrameMs: number | null = null;
  private sessionSeq = 0;
  private disposed = false;

  private boundOnSessionEnd: (() => void) | null = null;
  private boundOnInputSourcesChange: (() => void) | null = null;
  private boundOnVisibilityChange: (() => void) | null = null;
  private unsubscribePmndrsEnd: (() => void) | null = null;

  constructor(options: XRSessionManagerOptions) {
    this.sharedScene = options.sharedScene;
    this.pmndrsStore = options.pmndrsStore ?? null;
    this.environment = options.environment;
    this.defaultInit = options.defaultInit ?? {};
    this.callbacks = {
      onStateChange: options.onStateChange,
      onFrame: options.onFrame,
      onSessionEntered: options.onSessionEntered,
      onSessionEnded: options.onSessionEnded,
    };

    const sceneSnap = this.sharedScene.snapshot;
    this.state = {
      phase: "idle",
      mode: null,
      referenceSpaceType: this.defaultInit.referenceSpaceType ?? DEFAULT_XR_REFERENCE_SPACE,
      capabilities: createUncheckedCapabilities(),
      activeSessionId: null,
      projectId: sceneSnap.projectId,
      projectRevision: sceneSnap.revision,
      inputSources: [],
      viewerPoseKinetraZUp: null,
      fallbackActive: false,
      fallbackReason: "none",
      fallbackMessage: null,
      lastError: null,
      metrics: createInitialMetrics(),
    };

    // Mirror shared scene project/revision metadata into XR session state without copying geometry.
    this.unsubscribeScene = this.sharedScene.subscribe((snap) => {
      if (
        snap.projectId !== this.state.projectId ||
        snap.revision !== this.state.projectRevision
      ) {
        this.setState({
          ...this.state,
          projectId: snap.projectId,
          projectRevision: snap.revision,
        });
      }
    });
  }

  get currentState(): XRSessionState {
    return this.state;
  }

  get scene(): SharedSceneAdapter {
    return this.sharedScene;
  }

  get isSessionActive(): boolean {
    return this.state.phase === "active" && this.activeSession !== null;
  }

  subscribe(listener: (state: XRSessionState) => void): () => void {
    this.stateListeners.add(listener);
    return () => {
      this.stateListeners.delete(listener);
    };
  }

  onFrame(listener: (sample: XRFrameSample) => void): () => void {
    this.frameListeners.add(listener);
    return () => {
      this.frameListeners.delete(listener);
    };
  }

  /**
   * Run feature detection (`immersive-vr`, `immersive-ar`, secure context, emulator presence)
   * and update manager phase to `"idle"` (supported) or `"unsupported"` (graceful desktop fallback).
   */
  async checkSupport(): Promise<XRCapabilitySnapshot> {
    if (this.disposed) return this.state.capabilities;
    if (this.state.phase !== "active" && this.state.phase !== "entering") {
      this.setState({ ...this.state, phase: "checking" });
    }

    const capabilities = await detectWebXRCapabilities(this.environment);
    if (this.disposed) return capabilities;

    const isActiveOrEntering = this.state.phase === "active" || this.state.phase === "entering";
    if (!capabilities.preferredMode) {
      this.setState({
        ...this.state,
        phase: isActiveOrEntering ? this.state.phase : "unsupported",
        capabilities,
        fallbackActive: !isActiveOrEntering,
        fallbackReason: capabilities.fallbackReason,
        fallbackMessage: capabilities.fallbackMessage,
      });
    } else {
      this.setState({
        ...this.state,
        phase: isActiveOrEntering ? this.state.phase : "idle",
        capabilities,
        fallbackActive: false,
        fallbackReason: "none",
        fallbackMessage: null,
      });
    }

    return capabilities;
  }

  /**
   * Enter an `immersive-vr` or `immersive-ar` WebXR session sharing the current `SharedSceneAdapter`.
   *
   * On unsupported browsers, insecure contexts, or rejected session requests, falls back gracefully
   * to the desktop viewport (never throws unhandled errors and never drops the shared project).
   */
  async enter(init?: XRSessionInitConfig): Promise<XRSessionState> {
    if (this.disposed) return this.state;
    if (this.state.phase === "active" || this.state.phase === "entering") {
      return this.state;
    }

    const capabilities = this.state.capabilities.checked
      ? this.state.capabilities
      : await this.checkSupport();

    const requestedMode: XRSessionMode =
      init?.mode ?? this.defaultInit.mode ?? capabilities.preferredMode ?? "immersive-vr";
    const referenceSpaceType: XRReferenceSpaceType =
      init?.referenceSpaceType ??
      this.defaultInit.referenceSpaceType ??
      DEFAULT_XR_REFERENCE_SPACE;

    if (!capabilities.secureContext) {
      return this.enterFallback("insecure_context", requestedMode, null);
    }
    if (!capabilities.hasNavigatorXr && !this.pmndrsStore) {
      return this.enterFallback("no_navigator_xr", requestedMode, null);
    }
    if (capabilities.checked && !capabilities.supportedModes[requestedMode] && !this.pmndrsStore) {
      return this.enterFallback("mode_not_supported", requestedMode, null);
    }
    if (capabilities.checked && capabilities.hasNavigatorXr && !capabilities.supportedModes[requestedMode]) {
      return this.enterFallback("mode_not_supported", requestedMode, null);
    }

    this.setState({
      ...this.state,
      phase: "entering",
      mode: requestedMode,
      referenceSpaceType,
      fallbackActive: false,
      fallbackReason: "none",
      fallbackMessage: null,
      lastError: null,
    });

    try {
      const session = await this.acquireSession(requestedMode, referenceSpaceType, init);
      if (this.disposed) {
        await session.end().catch(() => {});
        return this.state;
      }

      const refSpace = await this.acquireReferenceSpace(session, referenceSpaceType);
      this.activeSession = session;
      this.referenceSpace = refSpace;
      this.lastFrameMs = null;
      this.sessionSeq += 1;
      const activeSessionId = `xr-session-${this.sessionSeq}`;

      this.attachSessionListeners(session);
      const initialInputs = collectInputSources(session, this.pmndrsStore);
      const sceneSnap = this.sharedScene.snapshot;

      const enteredState: XRSessionState = {
        ...this.state,
        phase: "active",
        mode: session.mode ?? requestedMode,
        referenceSpaceType: refSpace.type ?? referenceSpaceType,
        activeSessionId,
        projectId: sceneSnap.projectId,
        projectRevision: sceneSnap.revision,
        inputSources: initialInputs,
        fallbackActive: false,
        fallbackReason: "none",
        fallbackMessage: null,
        lastError: null,
        metrics: {
          ...this.state.metrics,
          nominalFrameRateHz: session.frameRate ?? null,
          enterCount: this.state.metrics.enterCount + 1,
        },
      };
      this.setState(enteredState);
      this.callbacks.onSessionEntered?.(enteredState);
      this.scheduleNextFrame(session);
      return enteredState;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return this.enterFallback("session_request_failed", requestedMode, message);
    }
  }

  /**
   * Exit the currently active WebXR session and return cleanly to the desktop viewport
   * while preserving the shared `Project`, revision, and live run state.
   */
  async exit(): Promise<XRSessionState> {
    if (!this.activeSession) {
      if (this.state.phase === "entering") {
        this.setState({
          ...this.state,
          phase: this.state.capabilities.preferredMode ? "idle" : "unsupported",
          mode: null,
          activeSessionId: null,
        });
      }
      return this.state;
    }

    const session = this.activeSession;
    this.setState({ ...this.state, phase: "exiting" });
    this.cancelPendingFrame(session);

    try {
      await session.end();
    } catch {
      // Session may have already been ended by the headset/runtime; finalize locally regardless.
    }

    // Ensure cleanup ran even if the session mock did not synchronously dispatch the "end" event.
    if (this.activeSession === session) {
      this.finalizeSessionEnd(false);
    }
    return this.state;
  }

  /**
   * Manually pump a single XR frame (useful for deterministic headless/Vitest driving or
   * integrating with an external Three.js `renderer.setAnimationLoop`).
   */
  processFrame(timeMs: number, frame: XRFrameLike): XRFrameSample | null {
    if (!this.activeSession || this.state.phase !== "active") {
      return null;
    }
    const deltaMs = this.lastFrameMs === null ? 0 : Math.max(0, timeMs - this.lastFrameMs);
    this.lastFrameMs = timeMs;

    const refSpace =
      this.pmndrsStore?.getState().originReferenceSpace ?? this.referenceSpace;
    const viewerPoseYUp =
      refSpace && typeof frame.getViewerPose === "function"
        ? poseFromLike(frame.getViewerPose(refSpace))
        : null;
    const viewerPoseKinetraZUp = viewerPoseYUp ? xrYUpPoseToKinetra(viewerPoseYUp) : null;

    // Drive @pmndrs/xr pointer/controller state on the same frame before emitting callbacks.
    this.pmndrsStore?.update?.(frame, deltaMs);

    const inputSources = collectInputSources(
      this.activeSession,
      this.pmndrsStore,
      frame,
      refSpace,
    );

    const nextFrameCount = this.state.metrics.frameCount + 1;
    const sample: XRFrameSample = {
      timeMs,
      frameIndex: nextFrameCount,
      viewerPoseYUp,
      viewerPoseKinetraZUp,
      inputSources,
    };

    this.setState({
      ...this.state,
      inputSources,
      viewerPoseKinetraZUp,
      metrics: {
        ...this.state.metrics,
        frameCount: nextFrameCount,
        lastFrameTimeMs: timeMs,
        nominalFrameRateHz: this.activeSession.frameRate ?? this.state.metrics.nominalFrameRateHz,
      },
    });

    this.callbacks.onFrame?.(sample);
    for (const listener of this.frameListeners) {
      listener(sample);
    }
    return sample;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    await this.exit();
    this.unsubscribeScene();
    this.stateListeners.clear();
    this.frameListeners.clear();
  }

  private async acquireSession(
    mode: XRSessionMode,
    referenceSpaceType: XRReferenceSpaceType,
    init?: XRSessionInitConfig,
  ): Promise<XRSessionLike> {
    if (this.pmndrsStore) {
      const storeSession =
        mode === "immersive-ar"
          ? await (this.pmndrsStore.enterAR
              ? this.pmndrsStore.enterAR()
              : Promise.reject(new Error("pmndrs/xr store does not support enterAR")))
          : await this.pmndrsStore.enterVR();

      const resolved = storeSession ?? this.pmndrsStore.getState().session ?? null;
      if (!resolved) {
        throw new Error(`@pmndrs/xr did not return an active ${mode} session`);
      }
      return resolved;
    }

    const env = this.environment ?? resolveDefaultEnvironment();
    const xr = env.xr;
    if (!xr) {
      throw new Error("navigator.xr is unavailable");
    }

    const requiredFeatures = init?.requiredFeatures ?? this.defaultInit.requiredFeatures ?? [];
    const optionalFeatures = init?.optionalFeatures ??
      this.defaultInit.optionalFeatures ?? [referenceSpaceType];

    return xr.requestSession(mode, {
      requiredFeatures: [...requiredFeatures],
      optionalFeatures: [...optionalFeatures],
    });
  }

  private async acquireReferenceSpace(
    session: XRSessionLike,
    preferred: XRReferenceSpaceType,
  ): Promise<XRReferenceSpaceLike> {
    const storeSpace = this.pmndrsStore?.getState().originReferenceSpace;
    if (storeSpace) return storeSpace;

    try {
      return await session.requestReferenceSpace(preferred);
    } catch {
      if (preferred !== "local") {
        return session.requestReferenceSpace("local");
      }
      throw new Error(`Failed to acquire WebXR reference space "${preferred}"`);
    }
  }

  private attachSessionListeners(session: XRSessionLike): void {
    this.detachSessionListeners(session);

    this.boundOnSessionEnd = () => {
      const interrupted = this.state.phase === "active";
      this.finalizeSessionEnd(interrupted);
    };
    this.boundOnInputSourcesChange = () => {
      if (this.activeSession !== session) return;
      const inputSources = collectInputSources(session, this.pmndrsStore);
      this.setState({ ...this.state, inputSources });
    };
    this.boundOnVisibilityChange = () => {
      if (this.activeSession !== session) return;
      // Preserve session state; listeners observing XRSessionState can react if needed.
      this.setState({ ...this.state });
    };

    session.addEventListener("end", this.boundOnSessionEnd);
    session.addEventListener("inputsourceschange", this.boundOnInputSourcesChange);
    session.addEventListener("visibilitychange", this.boundOnVisibilityChange);

    if (this.pmndrsStore?.onSessionEnd) {
      const maybeUnsub = this.pmndrsStore.onSessionEnd(() => {
        if (this.activeSession === session) {
          const interrupted = this.state.phase === "active";
          this.finalizeSessionEnd(interrupted);
        }
      });
      this.unsubscribePmndrsEnd = typeof maybeUnsub === "function" ? maybeUnsub : null;
    }
  }

  private detachSessionListeners(session: XRSessionLike): void {
    if (this.boundOnSessionEnd) {
      session.removeEventListener("end", this.boundOnSessionEnd);
      this.boundOnSessionEnd = null;
    }
    if (this.boundOnInputSourcesChange) {
      session.removeEventListener("inputsourceschange", this.boundOnInputSourcesChange);
      this.boundOnInputSourcesChange = null;
    }
    if (this.boundOnVisibilityChange) {
      session.removeEventListener("visibilitychange", this.boundOnVisibilityChange);
      this.boundOnVisibilityChange = null;
    }
    if (this.unsubscribePmndrsEnd) {
      this.unsubscribePmndrsEnd();
      this.unsubscribePmndrsEnd = null;
    }
  }

  private scheduleNextFrame(session: XRSessionLike): void {
    if (this.activeSession !== session || this.state.phase !== "active") {
      return;
    }
    this.rafHandle = session.requestAnimationFrame((timeMs, frame) => {
      this.rafHandle = null;
      if (this.activeSession !== session || this.state.phase !== "active") return;
      this.processFrame(timeMs, frame);
      if (this.activeSession === session && this.state.phase === "active") {
        this.scheduleNextFrame(session);
      }
    });
  }

  private cancelPendingFrame(session: XRSessionLike): void {
    if (this.rafHandle !== null && typeof session.cancelAnimationFrame === "function") {
      session.cancelAnimationFrame(this.rafHandle);
    }
    this.rafHandle = null;
  }

  private finalizeSessionEnd(interrupted: boolean): void {
    const session = this.activeSession;
    if (!session) return;

    this.cancelPendingFrame(session);
    this.detachSessionListeners(session);
    this.activeSession = null;
    this.referenceSpace = null;
    this.lastFrameMs = null;

    const fallbackReason: XRFallbackReason = interrupted ? "session_interrupted" : "none";
    const nextPhase = this.state.capabilities.preferredMode ? "idle" : "unsupported";
    const endedState: XRSessionState = {
      ...this.state,
      phase: nextPhase,
      mode: null,
      activeSessionId: null,
      inputSources: [],
      viewerPoseKinetraZUp: null,
      fallbackActive: interrupted || nextPhase === "unsupported",
      fallbackReason,
      fallbackMessage: describeFallbackReason(fallbackReason),
      metrics: {
        ...this.state.metrics,
        exitCount: this.state.metrics.exitCount + 1,
      },
    };
    this.setState(endedState);
    this.callbacks.onSessionEnded?.(endedState);
  }

  private enterFallback(
    reason: XRFallbackReason,
    mode: XRSessionMode,
    errorDetail: string | null,
  ): XRSessionState {
    const message = describeFallbackReason(reason, mode);
    const nextPhase =
      reason === "session_request_failed"
        ? "error"
        : this.state.capabilities.preferredMode
          ? "idle"
          : "unsupported";

    const fallbackState: XRSessionState = {
      ...this.state,
      phase: nextPhase,
      mode: null,
      activeSessionId: null,
      inputSources: [],
      viewerPoseKinetraZUp: null,
      fallbackActive: true,
      fallbackReason: reason,
      fallbackMessage: message,
      lastError: errorDetail,
    };
    this.setState(fallbackState);
    return fallbackState;
  }

  private setState(next: XRSessionState): void {
    this.state = next;
    this.callbacks.onStateChange?.(next);
    for (const listener of this.stateListeners) {
      listener(next);
    }
  }
}
