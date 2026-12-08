import type {
  BodyPose,
  BodyRef,
  Command,
  Frame,
  Origin,
  Project,
  Quaternion,
  RunEnded,
  RunStarted,
  WorldPosition,
} from "@kinetra/schemas";
import type { DocumentChannelState } from "../viewport/documentSync.ts";
import type { PickableInstance, Vec3 } from "../viewport/index.ts";

/**
 * WebXR Session & Shared Scene Contract (`XR-01a`, Issue #204).
 *
 * Design rules (`docs/architecture/client-adapter.md` & `spikes/webxr/REPORT.md`):
 * - G2: Renderer-agnostic core boundary (`@pmndrs/xr` store plugged in via `PmndrsXRStoreLike`
 *   without locking core session logic or tests to a browser GPU).
 * - G4: Project & Core frames use right-handed +Z-up SI metres (`{ x, y, z }`, quaternion
 *   `{ x, y, z, w }`). WebXR / Three.js uses right-handed +Y-up SI metres (`(x, z, -y)`).
 * - D1/D3/C1: XR shares the exact same Core Hub document channel and `Project` snapshot as the
 *   desktop viewport. Edits emitted from XR use `origin: "xr"` and pass through the same
 *   `publish` / `request` protocol — never mutating the local Project copy directly.
 * - F3/F4/F6: Live simulation poses (`run_started` / `frame` / `run_ended`) sync into the
 *   shared scene without duplicating physics in XR.
 */

export const XR_SESSION_MODES = ["immersive-vr", "immersive-ar"] as const;
export type XRSessionMode = (typeof XR_SESSION_MODES)[number];

export const XR_REFERENCE_SPACE_TYPES = [
  "local-floor",
  "local",
  "bounded-floor",
  "unbounded",
  "viewer",
] as const;
export type XRReferenceSpaceType = (typeof XR_REFERENCE_SPACE_TYPES)[number];

export type XRSessionPhase =
  | "unsupported"
  | "idle"
  | "checking"
  | "entering"
  | "active"
  | "exiting"
  | "error";

export type XRRuntimeSource = "native" | "emulator" | "none";

export type XRFallbackReason =
  | "none"
  | "no_navigator_xr"
  | "insecure_context"
  | "mode_not_supported"
  | "session_request_failed"
  | "session_interrupted";

export interface XRCapabilitySnapshot {
  readonly checked: boolean;
  readonly secureContext: boolean;
  readonly hasNavigatorXr: boolean;
  readonly runtimeSource: XRRuntimeSource;
  readonly supportedModes: Readonly<Record<XRSessionMode, boolean>>;
  readonly preferredMode: XRSessionMode | null;
  readonly fallbackReason: XRFallbackReason;
  readonly fallbackMessage: string | null;
  readonly emulatorDeviceName: string | null;
}

export interface XRSessionInitConfig {
  readonly mode?: XRSessionMode;
  readonly referenceSpaceType?: XRReferenceSpaceType;
  readonly optionalFeatures?: readonly string[];
  readonly requiredFeatures?: readonly string[];
  /** Matches `spikes/webxr` A0-02b: disable pmndrs built-in emulator when caller manages IWER. */
  readonly emulate?: false;
  /** Local controller profile asset path (avoids CDN requests in offline / CI environments). */
  readonly baseAssetPath?: string;
}

export interface XRVector3Tuple {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface XRQuaternionTuple {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface XRPoseTransform {
  readonly position: XRVector3Tuple;
  readonly orientation: XRQuaternionTuple;
}

export type XRHandedness = "left" | "right" | "none";

export interface XRInputSourceSnapshot {
  readonly id: string;
  readonly handedness: XRHandedness;
  readonly targetRayMode: "tracked-pointer" | "gaze" | "screen" | "transient-pointer";
  readonly profiles: readonly string[];
  readonly hasHand: boolean;
  readonly gripPoseYUp: XRPoseTransform | null;
  readonly gripPoseKinetraZUp: XRPoseTransform | null;
}

export interface XRFrameSample {
  readonly timeMs: number;
  readonly frameIndex: number;
  readonly viewerPoseYUp: XRPoseTransform | null;
  readonly viewerPoseKinetraZUp: XRPoseTransform | null;
  readonly inputSources: readonly XRInputSourceSnapshot[];
}

export interface XRSessionMetrics {
  readonly frameCount: number;
  readonly lastFrameTimeMs: number | null;
  readonly nominalFrameRateHz: number | null;
  readonly enterCount: number;
  readonly exitCount: number;
}

export interface XRSessionState {
  readonly phase: XRSessionPhase;
  readonly mode: XRSessionMode | null;
  readonly referenceSpaceType: XRReferenceSpaceType;
  readonly capabilities: XRCapabilitySnapshot;
  readonly activeSessionId: string | null;
  readonly projectId: string | null;
  readonly projectRevision: number | null;
  readonly inputSources: readonly XRInputSourceSnapshot[];
  readonly viewerPoseKinetraZUp: XRPoseTransform | null;
  readonly fallbackActive: boolean;
  readonly fallbackReason: XRFallbackReason;
  readonly fallbackMessage: string | null;
  readonly lastError: string | null;
  readonly metrics: XRSessionMetrics;
}

/**
 * Minimal structural subset of WebXR `XRSession` (`navigator.xr.requestSession` return value).
 * Allows real browser WebXR, IWER emulator sessions, and deterministic Node/Vitest harnesses
 * without requiring DOM WebXR lib augmentations.
 */
export interface XRSessionLike {
  readonly mode?: XRSessionMode;
  readonly frameRate?: number | null;
  readonly inputSources?: Iterable<XRInputSourceLike> | readonly XRInputSourceLike[];
  readonly visibilityState?: "visible" | "visible-blurred" | "hidden";
  requestReferenceSpace(type: XRReferenceSpaceType): Promise<XRReferenceSpaceLike>;
  requestAnimationFrame(callback: (timeMs: number, frame: XRFrameLike) => void): number;
  cancelAnimationFrame?(handle: number): void;
  end(): Promise<void>;
  addEventListener(type: "end", listener: () => void): void;
  addEventListener(type: "inputsourceschange", listener: () => void): void;
  addEventListener(type: "visibilitychange", listener: () => void): void;
  removeEventListener(type: "end", listener: () => void): void;
  removeEventListener(type: "inputsourceschange", listener: () => void): void;
  removeEventListener(type: "visibilitychange", listener: () => void): void;
}

export interface XRReferenceSpaceLike {
  readonly type?: XRReferenceSpaceType;
}

export interface XRSpaceLike {
  readonly id?: string;
}

export interface XRInputSourceLike {
  readonly handedness: XRHandedness;
  readonly targetRayMode: "tracked-pointer" | "gaze" | "screen" | "transient-pointer";
  readonly profiles: readonly string[];
  readonly gripSpace?: XRSpaceLike | null;
  readonly targetRaySpace?: XRSpaceLike | null;
  readonly hand?: unknown | null;
}

export interface XRRigidTransformLike {
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation: { readonly x: number; readonly y: number; readonly z: number; readonly w: number };
}

export interface XRPoseLike {
  readonly transform: XRRigidTransformLike;
}

export interface XRFrameLike {
  readonly session: XRSessionLike;
  getViewerPose?(referenceSpace: XRReferenceSpaceLike): XRPoseLike | null;
  getPose?(space: XRSpaceLike, baseSpace: XRReferenceSpaceLike): XRPoseLike | null;
}

/** Structural subset of browser `navigator.xr` (`XRSystem`). */
export interface XRSystemLike {
  isSessionSupported(mode: XRSessionMode): Promise<boolean>;
  requestSession(
    mode: XRSessionMode,
    options?: {
      readonly requiredFeatures?: readonly string[];
      readonly optionalFeatures?: readonly string[];
    },
  ): Promise<XRSessionLike>;
}

/**
 * Structural adapter for `@pmndrs/xr`'s `XRStore` (`createXRStore` from A0-02b `spikes/webxr/src/app.js`).
 *
 * When a `@pmndrs/xr` store is wired into the manager, `enterVR()` / `enterAR()` delegate session
 * entry directly to pmndrs/xr, `update(frame, deltaMs)` drives controller/hand pointer events,
 * and `onSessionEnd` mirrors headset-initiated exits back into `XRSessionManager`.
 */
export interface PmndrsXRStoreStateLike {
  readonly session: XRSessionLike | null | undefined;
  readonly mode: XRSessionMode | null | undefined;
  readonly originReferenceSpace?: XRReferenceSpaceLike | null;
  readonly inputSourceStates?: readonly {
    readonly type: string;
    readonly inputSource: XRInputSourceLike;
  }[];
}

export interface PmndrsXRStoreLike {
  getState(): PmndrsXRStoreStateLike;
  enterVR(): Promise<XRSessionLike | undefined>;
  enterAR?(): Promise<XRSessionLike | undefined>;
  update?(frame: XRFrameLike | undefined, deltaMs: number): void;
  onSessionEnd?(listener: () => void): (() => void) | void;
  destroy?(): void;
}

/**
 * One resolved scene instance synchronized between Desktop Viewport and XR View.
 * Coordinates are provided in BOTH Kinetra canonical +Z-up (`kinetraPosition`, `kinetraOrientation`)
 * and Three.js / WebXR +Y-up (`xrPosition`, `xrOrientation`) so neither consumer duplicates physics
 * or drifts from the Core Project / Run stream.
 */
export interface SharedSceneNode {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly materialId: string | null;
  readonly bodyId: string | null;
  readonly poseSource: "project" | "live_run";
  readonly kinetraPosition: WorldPosition;
  readonly kinetraOrientation: Quaternion;
  readonly xrPosition: XRVector3Tuple;
  readonly xrOrientation: XRQuaternionTuple;
  readonly pickable: PickableInstance;
}

export interface SharedRunState {
  readonly runId: string | null;
  readonly active: boolean;
  readonly kind: RunStarted["kind"] | null;
  readonly tick: number | null;
  readonly simTimeS: number | null;
  readonly bodyCount: number;
  readonly bodies: readonly BodyRef[];
  readonly latestPosesByBody: Readonly<Record<string, BodyPose>>;
  readonly endedReason: RunEnded["end"]["reason"] | null;
  /** F6 honesty notice for single preview runs; never emits a verdict. */
  readonly honestyLabel: string;
}

export interface SharedSceneSnapshot {
  readonly projectId: string | null;
  readonly revision: number | null;
  readonly planet: Project["world"]["planet"] | null;
  readonly documentStatus: DocumentChannelState["status"];
  readonly verdict: DocumentChannelState["verdict"];
  readonly lastAppliedOrigin: Origin | null;
  readonly nodes: readonly SharedSceneNode[];
  readonly nodeById: Readonly<Record<string, SharedSceneNode>>;
  readonly run: SharedRunState;
  /** True only when XR is mirroring the exact same Project/Run source as the desktop view. */
  readonly physicsDuplicated: false;
}

export interface XRProtocolCommandEnvelope {
  readonly id: string;
  readonly command: Command;
  readonly baseRevision: number;
  readonly origin: "xr";
}

export type SharedScenePoseUpdate = {
  readonly frame: Frame;
  readonly updatedInstanceIds: readonly string[];
};

export interface DesktopCameraSyncHint {
  readonly targetZUp: Vec3;
  readonly eyeZUp: Vec3;
}
