import type { Project } from "@kinetra/schemas";
import type { PoseProvenanceOptions } from "../../gizmo/commands.ts";
import type { Vec3 } from "../../viewport/math.ts";
import {
  buildXrDeletePublish,
  buildXrDuplicatePublish,
  buildXrHistoryRequest,
} from "../actions/commands.ts";
import { buildXrGrabReleasePublish } from "../grab/commands.ts";
import { DEFAULT_XR_GRAB_CONFIG, type XRGrabHand, type XRGrabMode } from "../grab/contract.ts";
import { buildXrRotatePublish } from "../rotate/commands.ts";
import type { XRRotateMode } from "../rotate/contract.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import { createDefaultOpenXRActionMap, validateOpenXRActionMap } from "./actionMap.ts";
import type {
  KinetraSiPose,
  OpenXRActionMapDescriptor,
  OpenXRAdapterState,
  OpenXRCapabilityReport,
  OpenXRCoreCommandResult,
  OpenXRFallbackReason,
  OpenXRInputFrameSample,
  OpenXRReferenceSpace,
  OpenXRResolvedFrame,
  OpenXRResolvedHandFrame,
  OpenXRRuntimeBridgeLike,
  OpenXRStagePose,
} from "./contract.ts";
import { openXRStagePoseToKinetraSi } from "./poses.ts";
import {
  createUnprobedOpenXRCapabilityReport,
  describeOpenXRFallbackReason,
  probeOpenXRCapabilities,
} from "./probe.ts";

/**
 * OpenXR Runtime Adapter (`GD-04`, Issue #252).
 *
 * Bridges an OpenXR runtime (Godot 4.x `OpenXRInterface` wrapper or native OpenXR loader)
 * to Kinetra's canonical XR interaction & Core Hub Command boundary:
 * 1. Probes OpenXR runtime capabilities and falls back gracefully to desktop mode when
 *    no runtime/HMD is available, initialization fails, or the GD conditional gate is closed.
 * 2. Validates and exposes the OpenXR action-map descriptor for grab, rotate, menu, and voice.
 * 3. Converts OpenXR `+Y`-up stage poses (optionally workbench-scaled) into canonical Kinetra
 *    `+Z`-up SI poses per frame without emitting commands during continuous motion (I4).
 * 4. Builds the exact same Core Hub `Publish` / `Request` messages (`origin: "xr"`) as WebXR
 *    and desktop for grab/release, rotate, delete, duplicate, undo, and redo (I1, I2).
 */

export interface OpenXRRuntimeAdapterOptions {
  readonly bridge?: OpenXRRuntimeBridgeLike | null;
  readonly actionMap?: OpenXRActionMapDescriptor;
  readonly workbenchTransform?: WorkbenchTransform | null;
  readonly preferredReferenceSpaceOrder?: readonly OpenXRReferenceSpace[];
  /**
   * Optional GD conditional track gate state (`docs/decisions/godot-adapter-fit.md`).
   * Defaults to `true` for adapter-level probing unless caller explicitly enforces gate lock.
   */
  readonly gdTrackGateOpen?: boolean;
  readonly gripEngageThreshold?: number;
  readonly triggerEngageThreshold?: number;
  readonly onStateChange?: (state: OpenXRAdapterState) => void;
  readonly onDesktopFallback?: (reason: OpenXRFallbackReason, message: string | null) => void;
}

export const OPENXR_COMMAND_SOURCE_REF =
  "Kinetra Studio OpenXR adapter placement (user interaction)" as const;

export class OpenXRRuntimeAdapter {
  private readonly bridge: OpenXRRuntimeBridgeLike | null;
  private readonly preferredReferenceSpaceOrder?: readonly OpenXRReferenceSpace[];
  private readonly gdTrackGateOpen?: boolean;
  private readonly gripEngageThreshold: number;
  private readonly triggerEngageThreshold: number;
  private readonly onStateChange?: (state: OpenXRAdapterState) => void;
  private readonly onDesktopFallback?: (reason: OpenXRFallbackReason, message: string | null) => void;

  private state: OpenXRAdapterState;

  constructor(options: OpenXRRuntimeAdapterOptions = {}) {
    this.bridge = options.bridge ?? null;
    this.preferredReferenceSpaceOrder = options.preferredReferenceSpaceOrder;
    this.gdTrackGateOpen = options.gdTrackGateOpen;
    this.gripEngageThreshold = options.gripEngageThreshold ?? DEFAULT_XR_GRAB_CONFIG.gripEngageThreshold;
    this.triggerEngageThreshold = options.triggerEngageThreshold ?? DEFAULT_XR_GRAB_CONFIG.gripEngageThreshold;
    this.onStateChange = options.onStateChange;
    this.onDesktopFallback = options.onDesktopFallback;

    const actionMap = options.actionMap ?? createDefaultOpenXRActionMap();
    const capabilities = createUnprobedOpenXRCapabilityReport();

    this.state = {
      status: "fallback_desktop",
      sessionState: "IDLE",
      sessionId: null,
      capabilities,
      actionMap,
      fallbackActive: true,
      fallbackReason: capabilities.fallbackReason,
      fallbackMessage: capabilities.fallbackMessage,
      activeReferenceSpace: null,
      workbenchTransform: options.workbenchTransform ?? null,
      lastFrameTimestampMs: null,
      emittedCommandCount: 0,
    };
  }

  getState(): OpenXRAdapterState {
    return this.state;
  }

  getActionMap(): OpenXRActionMapDescriptor {
    return this.state.actionMap;
  }

  setWorkbenchTransform(workbench: WorkbenchTransform | null): void {
    this.updateState({ workbenchTransform: workbench });
  }

  async probe(): Promise<OpenXRCapabilityReport> {
    const capabilities = await probeOpenXRCapabilities(this.bridge, {
      preferredReferenceSpaceOrder: this.preferredReferenceSpaceOrder,
      gdTrackGateOpen: this.gdTrackGateOpen,
    });

    if (!capabilities.canEnterOpenXR) {
      this.transitionToDesktopFallback(capabilities.fallbackReason, capabilities.fallbackMessage, {
        capabilities,
      });
      return capabilities;
    }

    const actionMap =
      capabilities.selectedReferenceSpace &&
      capabilities.selectedReferenceSpace !== this.state.actionMap.referenceSpace
        ? Object.freeze({
            ...this.state.actionMap,
            referenceSpace: capabilities.selectedReferenceSpace,
          })
        : this.state.actionMap;

    this.updateState({
      status: "ready",
      sessionState: "READY",
      capabilities,
      actionMap,
      fallbackActive: false,
      fallbackReason: "none",
      fallbackMessage: null,
      activeReferenceSpace: capabilities.selectedReferenceSpace,
    });
    return capabilities;
  }

  async enter(): Promise<OpenXRAdapterState> {
    const capabilities = this.state.capabilities.probed ? this.state.capabilities : await this.probe();
    if (!capabilities.canEnterOpenXR || !capabilities.selectedReferenceSpace) {
      return this.state;
    }

    const validation = validateOpenXRActionMap(this.state.actionMap);
    if (!validation.valid) {
      this.transitionToDesktopFallback(
        "action_set_binding_failed",
        describeOpenXRFallbackReason("action_set_binding_failed", validation.errors[0]),
      );
      return this.state;
    }

    this.updateState({ status: "initializing" });

    if (!this.bridge?.initializeSession) {
      this.updateState({
        status: "active",
        sessionState: "FOCUSED",
        sessionId: "openxr-session-local",
        fallbackActive: false,
        fallbackReason: "none",
        fallbackMessage: null,
        activeReferenceSpace: capabilities.selectedReferenceSpace,
      });
      return this.state;
    }

    try {
      const result = await this.bridge.initializeSession({
        referenceSpace: capabilities.selectedReferenceSpace,
        actionMap: this.state.actionMap,
      });

      if (result.state === "LOSS_PENDING" || result.state === "EXITING" || result.state === "STOPPING") {
        this.transitionToDesktopFallback(
          "session_lost",
          describeOpenXRFallbackReason("session_lost", result.state),
        );
        return this.state;
      }

      this.updateState({
        status: "active",
        sessionState: result.state,
        sessionId: result.sessionId,
        fallbackActive: false,
        fallbackReason: "none",
        fallbackMessage: null,
        activeReferenceSpace: capabilities.selectedReferenceSpace,
      });
      return this.state;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.transitionToDesktopFallback(
        "loader_init_failed",
        describeOpenXRFallbackReason("loader_init_failed", detail),
      );
      return this.state;
    }
  }

  async exit(reason: OpenXRFallbackReason = "none"): Promise<OpenXRAdapterState> {
    const activeSessionId = this.state.sessionId;
    if (activeSessionId && this.bridge?.endSession) {
      this.updateState({ status: "stopping", sessionState: "STOPPING" });
      try {
        await this.bridge.endSession(activeSessionId);
      } catch {
        // Still complete teardown cleanly into idle/fallback state.
      }
    }

    if (reason !== "none") {
      this.transitionToDesktopFallback(reason, describeOpenXRFallbackReason(reason), {
        sessionId: null,
        sessionState: "EXITING",
      });
      return this.state;
    }

    const canStayReady = this.state.capabilities.canEnterOpenXR;
    this.updateState({
      status: canStayReady ? "ready" : "fallback_desktop",
      sessionState: canStayReady ? "READY" : "IDLE",
      sessionId: null,
      fallbackActive: !canStayReady,
      fallbackReason: canStayReady ? "none" : this.state.capabilities.fallbackReason,
      fallbackMessage: canStayReady ? null : this.state.capabilities.fallbackMessage,
    });
    return this.state;
  }

  /**
   * Transform an incoming OpenXR `+Y`-up stage frame into canonical Kinetra `+Z`-up SI poses.
   * Pure view/input projection — emits zero Core Hub commands during continuous motion (I4).
   */
  mapInputFrame(sample: OpenXRInputFrameSample): OpenXRResolvedFrame {
    const workbench = this.state.workbenchTransform;
    const headPoseKinetra = openXRStagePoseToKinetraSi(sample.headPoseStage, { workbench });
    const hands: Partial<Record<XRGrabHand, OpenXRResolvedHandFrame>> = {};

    for (const hand of ["left", "right"] as const) {
      const raw = sample.hands[hand];
      if (!raw) continue;
      const gripPoseStage = raw.gripPoseStage ?? null;
      const aimPoseStage = raw.aimPoseStage ?? null;
      const gripValue = raw.gripValue ?? 0;
      const triggerValue = raw.triggerValue ?? 0;

      hands[hand] = {
        hand,
        gripPoseStage,
        gripPoseKinetra: openXRStagePoseToKinetraSi(gripPoseStage, { workbench }),
        aimPoseStage,
        aimPoseKinetra: openXRStagePoseToKinetraSi(aimPoseStage, { workbench }),
        gripEngaged: gripValue >= this.gripEngageThreshold,
        triggerEngaged: triggerValue >= this.triggerEngageThreshold,
        menuPressed: raw.menuPressed === true,
        activeActions: raw.actionsPressed ? [...raw.actionsPressed] : [],
      };
    }

    this.updateState({ lastFrameTimestampMs: sample.timestampMs });

    return {
      timestampMs: sample.timestampMs,
      headPoseStage: sample.headPoseStage,
      headPoseKinetra,
      hands,
    };
  }

  /**
   * Commit an OpenXR grab release from an OpenXR `+Y`-up stage pose directly into the canonical
   * Core Hub `Publish` (`origin: "xr"`, `move_instance`) shared with WebXR and desktop (I1, I2).
   */
  buildGrabReleaseCommand(params: {
    readonly commandId: string;
    readonly baseRevision: number;
    readonly instanceId: string;
    readonly releasedStagePose: OpenXRStagePose;
    readonly mode?: XRGrabMode;
    readonly poseProvenance?: PoseProvenanceOptions;
  }): OpenXRCoreCommandResult | null {
    const kinetraPose = openXRStagePoseToKinetraSi(params.releasedStagePose, {
      workbench: this.state.workbenchTransform,
    });
    if (!kinetraPose) return null;

    const result = buildXrGrabReleasePublish({
      commandId: params.commandId,
      baseRevision: params.baseRevision,
      posesByInstanceId: { [params.instanceId]: kinetraPose },
      orderedInstanceIds: [params.instanceId],
      inputKind: "controller-grip",
      mode: params.mode ?? "direct",
      poseProvenance: params.poseProvenance ?? {
        badge: "declared",
        source: { ref: `${OPENXR_COMMAND_SOURCE_REF} [grab_grip/${params.mode ?? "direct"}]` },
      },
    });
    if (!result) return null;

    this.recordEmittedCommand();
    return {
      kind: "publish",
      semanticAction: "grab_grip",
      publish: result.publish,
      command: result.command,
    };
  }

  /**
   * Commit an OpenXR rotation gesture from a Kinetra SI pose or OpenXR stage pose into the
   * canonical Core Hub `Publish` (`origin: "xr"`, `move_instance`) shared with WebXR and desktop.
   */
  buildRotateCommand(params: {
    readonly commandId: string;
    readonly baseRevision: number;
    readonly instanceId: string;
    readonly rotatedStagePose?: OpenXRStagePose;
    readonly rotatedKinetraPose?: KinetraSiPose;
    readonly mode?: XRRotateMode;
    readonly angleSnapped?: boolean;
    readonly snapStepDeg?: number | null;
    readonly poseProvenance?: PoseProvenanceOptions;
  }): OpenXRCoreCommandResult | null {
    const kinetraPose =
      params.rotatedKinetraPose ??
      openXRStagePoseToKinetraSi(params.rotatedStagePose, {
        workbench: this.state.workbenchTransform,
      });
    if (!kinetraPose) return null;

    const mode = params.mode ?? "wrist-twist";
    const angleSnapped = params.angleSnapped ?? false;
    const snapStepDeg = params.snapStepDeg ?? null;

    const result = buildXrRotatePublish({
      commandId: params.commandId,
      baseRevision: params.baseRevision,
      posesByInstanceId: { [params.instanceId]: kinetraPose },
      orderedInstanceIds: [params.instanceId],
      mode,
      inputKind: "controller-grip",
      angleSnapped,
      snapStepDeg,
      poseProvenance: params.poseProvenance ?? {
        badge: "declared",
        source: {
          ref: `${OPENXR_COMMAND_SOURCE_REF} [rotate_twist/${mode}/${angleSnapped && snapStepDeg !== null ? `snap=${snapStepDeg}deg` : "free"}]`,
        },
      },
    });
    if (!result) return null;

    this.recordEmittedCommand();
    return {
      kind: "publish",
      semanticAction: "rotate_twist",
      publish: result.publish,
      command: result.command,
    };
  }

  /**
   * Build an OpenXR menu action (`menu_delete`, `menu_duplicate`, `menu_undo`, `menu_redo`)
   * as the exact same Core Hub `Publish` or `Request` (`origin: "xr"`) used by WebXR and desktop.
   */
  buildMenuCommand(params: {
    readonly action: "menu_delete" | "menu_duplicate" | "menu_undo" | "menu_redo";
    readonly commandId: string;
    readonly project?: Project | null;
    readonly baseRevision?: number;
    readonly instanceIds?: readonly string[];
    readonly duplicateOffsetM?: Vec3;
  }): OpenXRCoreCommandResult | null {
    if (params.action === "menu_undo" || params.action === "menu_redo") {
      const request = buildXrHistoryRequest({
        id: params.commandId,
        action: params.action === "menu_undo" ? "undo" : "redo",
      });
      this.recordEmittedCommand();
      return {
        kind: "request",
        semanticAction: params.action,
        request,
      };
    }

    if (!params.project || params.baseRevision === undefined || !params.instanceIds?.length) {
      return null;
    }

    if (params.action === "menu_delete") {
      const planned = buildXrDeletePublish({
        project: params.project,
        instanceIds: params.instanceIds,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
      });
      if (!planned.publish || !planned.command) return null;
      this.recordEmittedCommand();
      return {
        kind: "publish",
        semanticAction: "menu_delete",
        publish: planned.publish,
        command: planned.command,
      };
    }

    const planned = buildXrDuplicatePublish({
      project: params.project,
      instanceIds: params.instanceIds,
      commandId: params.commandId,
      baseRevision: params.baseRevision,
      offsetM: params.duplicateOffsetM,
      inputSource: "controller-button",
    });
    if (!planned.publish || !planned.command) return null;
    this.recordEmittedCommand();
    return {
      kind: "publish",
      semanticAction: "menu_duplicate",
      publish: planned.publish,
      command: planned.command,
    };
  }

  private recordEmittedCommand(): void {
    this.updateState({ emittedCommandCount: this.state.emittedCommandCount + 1 });
  }

  private transitionToDesktopFallback(
    reason: OpenXRFallbackReason,
    message: string | null,
    extra?: Partial<OpenXRAdapterState>,
  ): void {
    this.updateState({
      status: "fallback_desktop",
      fallbackActive: true,
      fallbackReason: reason,
      fallbackMessage: message,
      activeReferenceSpace: null,
      ...extra,
    });
    this.onDesktopFallback?.(reason, message);
  }

  private updateState(patch: Partial<OpenXRAdapterState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.onStateChange?.(this.state);
  }
}
