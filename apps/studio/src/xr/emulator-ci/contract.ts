import type { Publish } from "@kinetra/schemas";
import type {
  XRHandedness,
  XRPoseTransform,
  XRReferenceSpaceType,
  XRSessionMode,
  XRSessionState,
  XRVector3Tuple,
} from "../contract.ts";

/**
 * Deterministic WebXR Emulator Dev & CI Harness Contracts (`XR-01b`, Issue #205).
 *
 * Bridges the A0-02b IWER + `@pmndrs/xr` + Playwright spike (`spikes/webxr/REPORT.md`)
 * with Studio's `XRSessionManager` & `SharedSceneAdapter` (`XR-01a`, Issue #204) so
 * local development, Playwright browser automation, and headless Node/Vitest CI
 * execute the exact same scripted controller/pose scenarios without requiring a headset.
 */

export type XRControllerHand = Exclude<XRHandedness, "none">;

export type XRControllerButtonName =
  | "squeeze"
  | "trigger"
  | "thumbstick"
  | "a-button"
  | "b-button"
  | "x-button"
  | "y-button";

export interface XREmulatorDeviceProfile {
  readonly id: string;
  readonly displayName: string;
  readonly userAgent: string;
  readonly supportedModes: readonly XRSessionMode[];
  readonly supportedReferenceSpaces: readonly XRReferenceSpaceType[];
  readonly nominalFrameRateHz: number;
  readonly controllerProfiles: readonly string[];
  /**
   * Offset from controller position to grip space origin in WebXR +Y-up metres,
   * matching IWER's Meta Quest 3 profile geometry.
   */
  readonly gripOffsetYUp: XRVector3Tuple;
  /** Default grab sphere radius in metres (matches `spikes/webxr/src/scene.js`: 0.07 m). */
  readonly grabRadiusM: number;
  readonly defaultViewerPoseYUp: XRPoseTransform;
  readonly defaultControllerPosesYUp: Readonly<Record<XRControllerHand, XRPoseTransform>>;
}

/**
 * Provenance & license record for every external tool participating in the WebXR
 * emulator dev & CI pipeline (V5 Clean Provenance, `assets/LEDGER.csv`, `CREDITS.md`).
 */
export interface XREmulatorToolProvenance {
  readonly ledgerId: string;
  readonly packageName: string;
  readonly version: string;
  readonly license: string;
  readonly author: string;
  readonly repositoryUrl: string;
  readonly npmUrl: string;
  readonly licenseUrl: string;
  readonly tarballSha256: `sha256:${string}`;
  readonly ledgerPath: string;
  readonly role: "emulator_runtime" | "xr_adapter" | "input_profiles" | "browser_runner";
  readonly transitiveNonMitNotes: readonly string[];
}

export interface XREmulatorDevRuntimeConfig {
  readonly deviceProfileId: string;
  /**
   * Must be `true` on Chromium / Chrome Headless Shell because Chromium ships its own
   * `navigator.xr` stub (`spikes/webxr/REPORT.md` conclusion #3).
   */
  readonly forceInstall: true;
  /**
   * Must be `false` when the host installs IWER itself so `@pmndrs/xr` does not double-install
   * its own bundled emulator or lazy-load `@iwer/devui` / synthetic room chunks.
   */
  readonly pmndrsEmulate: false;
  /**
   * Local loopback path serving `@webxr-input-profiles/assets` JSON layouts so CI and offline
   * dev never contact `cdn.jsdelivr.net`.
   */
  readonly localProfilesPath: string;
  readonly stereoEnabled: boolean;
  readonly controllerModelLoading: false;
  readonly nominalFrameRateHz: number;
  readonly frameIntervalMs: number;
}

export interface XRPlaywrightRuntimeSpec {
  readonly guardEnvVars: readonly ["CI", "KINETRA_GUARD_PASSED"];
  readonly guardRefusalExitCode: number;
  readonly loopbackHost: "127.0.0.1";
  readonly viewport: { readonly width: number; readonly height: number };
  readonly enterButtonSelector: string;
  readonly exitButtonSelector: string;
  readonly statusSelector: string;
  readonly runtimeConfig: XREmulatorDevRuntimeConfig;
  readonly allowedOrigins: readonly string[];
}

export interface XREmulatorBridgeCommand {
  readonly kind:
    | "set_viewer_pose"
    | "set_controller_pose"
    | "set_button"
    | "enter_session"
    | "exit_session"
    | "step_frames";
  readonly payload: Readonly<Record<string, unknown>>;
}

export interface XREmulatorBridgeState {
  readonly ready: boolean;
  readonly deviceProfileId: string;
  readonly deviceName: string;
  readonly forceInstalled: boolean;
  readonly nativeXrDetectedBeforeInstall: boolean;
  readonly sessionActive: boolean;
  readonly sessionPhase: XRSessionState["phase"];
  readonly sessionMode: XRSessionMode | null;
  readonly frames: number;
  readonly frameTimesMs: readonly number[];
  readonly grabStarts: number;
  readonly grabEnds: number;
  readonly heldInstanceId: string | null;
  readonly heldByHand: XRControllerHand | null;
  readonly gripWorldYUp: Readonly<Record<XRControllerHand, XRVector3Tuple | null>>;
  readonly lastError: string | null;
  readonly emittedCommandsCount: number;
}

export type XRScenarioStep =
  | {
      readonly type: "enter_session";
      readonly mode?: XRSessionMode;
      readonly referenceSpaceType?: XRReferenceSpaceType;
      readonly label?: string;
    }
  | {
      readonly type: "exit_session";
      readonly external?: boolean;
      readonly label?: string;
    }
  | {
      readonly type: "set_viewer_pose";
      readonly poseYUp: XRPoseTransform;
      readonly label?: string;
    }
  | {
      readonly type: "move_controller";
      readonly hand: XRControllerHand;
      readonly targetPositionYUp: XRVector3Tuple;
      readonly targetOrientationYUp?: XRPoseTransform["orientation"];
      readonly steps?: number;
      readonly label?: string;
    }
  | {
      readonly type: "move_controller_relative";
      readonly hand: XRControllerHand;
      readonly deltaYUp: XRVector3Tuple;
      readonly steps?: number;
      readonly label?: string;
    }
  | {
      readonly type: "set_button";
      readonly hand: XRControllerHand;
      readonly button: XRControllerButtonName;
      readonly value: number;
      readonly settleFrames?: number;
      readonly label?: string;
    }
  | {
      readonly type: "wait_frames";
      readonly count: number;
      readonly label?: string;
    }
  | {
      readonly type: "checkpoint";
      readonly id: string;
    };

export interface XRScenarioDefinition {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly deviceProfileId: string;
  readonly frameIntervalMs?: number;
  readonly targetInstanceId?: string;
  readonly steps: readonly XRScenarioStep[];
}

export interface XRCheckpointRecord {
  readonly id: string;
  readonly frameIndex: number;
  readonly timeMs: number;
  readonly sessionPhase: XRSessionState["phase"];
  readonly sessionMode: XRSessionMode | null;
  readonly viewerPoseYUp: XRPoseTransform | null;
  readonly viewerPoseKinetraZUp: XRPoseTransform | null;
  readonly gripWorldYUp: Readonly<Record<XRControllerHand, XRVector3Tuple | null>>;
  readonly heldInstanceId: string | null;
  readonly instancePositionsYUp: Readonly<Record<string, XRVector3Tuple>>;
  readonly instancePositionsKinetraZUp: Readonly<Record<string, XRVector3Tuple>>;
  readonly emittedCommandCount: number;
}

export interface XRGrabInteractionEvent {
  readonly kind: "grab_start" | "grab_move" | "grab_end";
  readonly hand: XRControllerHand;
  readonly instanceId: string;
  readonly frameIndex: number;
  readonly timeMs: number;
  readonly gripPositionYUp: XRVector3Tuple;
  readonly instancePositionYUp: XRVector3Tuple;
  readonly publishedMessage: Publish | null;
}

export interface XRFramePacingSummary {
  readonly frames: number;
  readonly meanIntervalMs: number;
  readonly fps: number;
  readonly p50IntervalMs: number;
  readonly p99IntervalMs: number;
  readonly maxIntervalMs: number;
  readonly nominalFrameRateHz: number | null;
  /** Explicit honesty note (V1 / A0-02b): emulated step cadence is NOT headset frame rate. */
  readonly honestyNote: string;
}

export interface XRScenarioCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface XRScenarioEvidence {
  readonly scenarioId: string;
  readonly title: string;
  readonly deviceProfileId: string;
  readonly deviceName: string;
  readonly runtimeSource: XRSessionState["capabilities"]["runtimeSource"];
  readonly passed: boolean;
  readonly checks: readonly XRScenarioCheck[];
  readonly totalFrames: number;
  readonly frameTimesMs: readonly number[];
  readonly framePacing: XRFramePacingSummary | null;
  readonly checkpoints: Readonly<Record<string, XRCheckpointRecord>>;
  readonly grabEvents: readonly XRGrabInteractionEvent[];
  readonly emittedMessages: readonly Publish[];
  readonly finalSessionState: XRSessionState;
  readonly toolProvenanceIds: readonly string[];
}
