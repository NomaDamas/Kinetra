import type { Instance, Material, PartDef, Project, Publish, Reason, Source } from "@kinetra/schemas";
import {
  buildPublishMessage,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../../gizmo/commands.ts";
import { length3, normalize3, normalizeQuat, rotateVec3ByQuat } from "../../viewport/math.ts";
import { buildPickableInstances, raycastInstances, type PickableInstance } from "../../viewport/picking.ts";
import {
  buildAgentSelectionContext,
  buildInspectorSelection,
  createInitialSelectionState,
  selectionReducer,
  type InspectorSelectionPayload,
  type SelectionApplyMode,
  type SelectionState,
} from "../../viewport/selection.ts";
import type { XRPoseTransform } from "../contract.ts";
import { XR_GRAB_HANDS, type XRGrabHand, type XRGrabState } from "../grab/contract.ts";
import type { XRGrabController } from "../grab/controller.ts";
import { IDENTITY_WORKBENCH_TRANSFORM, isFinitePose, isFiniteVec3 } from "../grab/math.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { XRVoiceAgentEnvelope, XRVoicePTTState } from "../voice/contract.ts";
import type { XRVoicePTTController } from "../voice/controller.ts";
import type { WorkbenchRayYUp, WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { stageRayYUpToKinetraRay } from "../workbench/math.ts";
import {
  DEFAULT_XR_SELECTION_CONTEXT_CONFIG,
  XR_SELECTION_PROVENANCE_REF,
  type XRAgentRequestEnvelope,
  type XRAgentSelectionContext,
  type XRContextualProposalResult,
  type XRContextualPublishResult,
  type XRGazeSample,
  type XRPointSample,
  type XRSelectedPartContext,
  type XRSelectionBridgeStatus,
  type XRSelectionContextConfig,
  type XRSelectionContextProvenance,
  type XRSelectionContextSnapshot,
  type XRSelectionModality,
  type XRSelectionProjectContext,
  type XRSelectionTargetHit,
} from "./contract.ts";
import { buildXRContextualProposal, resolveXRDeicticReference } from "./deictic.ts";

/**
 * Stateful WebXR Selection-Context Bridge (`XR-04b`, Issue #219).
 *
 * Bridges XR spatial focus (grabbing, ray-pointing, head/eye gazing, and explicit selection)
 * to:
 * 1. The right-side Inspector panel (`InspectorSelectionPayload`),
 * 2. The Agent bar / Voice PTT pipeline (`XRAgentSelectionContext` + `XRAgentRequestEnvelope`),
 * 3. Non-mutating contextual `AgentProposal` + `ProposalGhostDiff` generation ("이것을 더 가볍게"),
 * 4. Explicit Core Hub `Publish` emission with `origin: "xr"` upon user confirmation (`C1`, `C2`, `V5`).
 *
 * Client-local state only (D7): never mutates `Project` (D1) and never emits Core Hub edits
 * without explicit user acceptance.
 */

const EPS = 1e-9;

export interface XRSelectionContextBridgeOptions {
  readonly config?: Partial<XRSelectionContextConfig>;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly grabController?: XRGrabController | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly voiceController?: XRVoicePTTController | null;
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly getProjectContext?: () => XRSelectionProjectContext;
  readonly catalogMaterials?: readonly Material[];
  readonly idGenerator?: CommandIdGenerator;
  readonly declaredBy?: string;
  readonly onSnapshotChange?: (snapshot: XRSelectionContextSnapshot) => void;
  readonly onInspectorChange?: (payload: InspectorSelectionPayload) => void;
  readonly onAgentContextChange?: (context: XRAgentSelectionContext) => void;
  readonly onRequestEnvelope?: (envelope: XRAgentRequestEnvelope) => void;
  readonly onProposal?: (result: XRContextualProposalResult) => void;
  readonly onPublish?: (message: Publish) => void;
}

export interface XRSelectionStepOptions {
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly projectId?: string | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRCreateRequestOptions extends XRSelectionStepOptions {
  readonly inputChannel?: "voice" | "text" | "xr_gesture";
  readonly voiceEnvelope?: XRVoiceAgentEnvelope | null;
}

export interface XRProposeOptions extends XRCreateRequestOptions {
  readonly catalogMaterials?: readonly Material[];
  readonly declaredAt?: string;
}

function emptyHandHits(): Record<XRGrabHand, XRSelectionTargetHit | null> {
  return { left: null, right: null };
}

function resolveStageRay(
  explicitRay: WorkbenchRayYUp | null | undefined,
  pose: XRPoseTransform | null | undefined,
): WorkbenchRayYUp | null {
  if (explicitRay && isFiniteVec3(explicitRay.origin) && isFiniteVec3(explicitRay.direction)) {
    const dir = normalize3(explicitRay.direction);
    if (length3(dir) > EPS) {
      return { origin: { ...explicitRay.origin }, direction: dir };
    }
  }
  if (isFinitePose(pose)) {
    const dir = normalize3(rotateVec3ByQuat({ x: 0, y: 0, z: -1 }, normalizeQuat(pose.orientation)));
    return {
      origin: { ...pose.position },
      direction: length3(dir) > EPS ? dir : { x: 0, y: 0, z: -1 },
    };
  }
  return null;
}

function raycastStagePickables(params: {
  readonly rayStageYUp: WorkbenchRayYUp;
  readonly maxDistanceStageM: number;
  readonly pickables: readonly PickableInstance[];
  readonly workbenchTransform: WorkbenchTransform;
  readonly modality: "point" | "gaze";
  readonly hand: XRGrabHand | null;
  readonly timeMs: number;
}): XRSelectionTargetHit | null {
  if (params.pickables.length === 0) return null;
  const scale = Math.max(params.workbenchTransform.scale, EPS);
  const kinetraRay = stageRayYUpToKinetraRay(params.rayStageYUp, params.workbenchTransform);
  if (length3(kinetraRay.direction) <= EPS) return null;

  const hits = raycastInstances(kinetraRay, params.pickables);
  for (const hit of hits) {
    const distanceStageM = hit.distanceM * scale;
    if (distanceStageM > params.maxDistanceStageM + 1e-9) continue;
    const pickable = params.pickables.find((p) => p.id === hit.instanceId);
    if (!pickable) continue;
    return {
      instanceId: pickable.id,
      partId: pickable.partId,
      partName: pickable.partName,
      modality: params.modality,
      hand: params.hand,
      grabMode: null,
      distanceStageM,
      distanceKinetraM: hit.distanceM,
      hitPointKinetra: { ...hit.point },
      locked: false,
      dwellMs: 0,
      observedAtMs: params.timeMs,
    };
  }
  return null;
}

function buildSelectionProvenance(params: {
  readonly modality: XRSelectionModality;
  readonly hand: XRGrabHand | null;
  readonly capturedAtMs: number;
  readonly declaredBy?: string;
}): XRSelectionContextProvenance {
  const isUserAction = params.modality !== "none";
  const source: Source = {
    ref:
      params.modality === "none"
        ? XR_SELECTION_PROVENANCE_REF
        : `${XR_SELECTION_PROVENANCE_REF} (modality=${params.modality}${params.hand ? `, hand=${params.hand}` : ""})`,
    ...(params.declaredBy ? { declared_by: params.declaredBy } : {}),
  };
  return {
    badge: isUserAction ? "declared" : "default",
    source,
    modality: params.modality,
    hand: params.hand,
    origin: "xr",
    capturedAtMs: params.capturedAtMs,
    localClientStateOnly: true,
  };
}

export class XRSelectionContextBridge {
  private config: XRSelectionContextConfig;
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly grabController: XRGrabController | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly voiceController: XRVoicePTTController | null;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly getProjectContextFn?: () => XRSelectionProjectContext;
  private readonly catalogMaterials: readonly Material[];
  private readonly idGen: CommandIdGenerator;
  private readonly declaredBy?: string;
  private readonly onSnapshotChange?: (snapshot: XRSelectionContextSnapshot) => void;
  private readonly onInspectorChange?: (payload: InspectorSelectionPayload) => void;
  private readonly onAgentContextChange?: (context: XRAgentSelectionContext) => void;
  private readonly onRequestEnvelope?: (envelope: XRAgentRequestEnvelope) => void;
  private readonly onProposal?: (result: XRContextualProposalResult) => void;
  private readonly onPublish?: (message: Publish) => void;

  private readonly listeners = new Set<(snapshot: XRSelectionContextSnapshot) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  private explicitSelection: SelectionState = createInitialSelectionState();
  private grabbedByHand: Record<XRGrabHand, XRSelectionTargetHit | null> = emptyHandHits();
  private pointedByHand: Record<XRGrabHand, XRSelectionTargetHit | null> = emptyHandHits();
  private grabHoveredByHand: Record<XRGrabHand, XRSelectionTargetHit | null> = emptyHandHits();
  private gazedHit: XRSelectionTargetHit | null = null;
  private gazeStartAtMs: number | null = null;
  private pointSelectWasPressed: Record<XRGrabHand, boolean> = { left: false, right: false };

  private cachedProjectRef: Project | null | undefined = undefined;
  private cachedPickables: readonly PickableInstance[] = [];

  private revision = 0;
  private snapshot: XRSelectionContextSnapshot;
  private lastRequest: XRAgentRequestEnvelope | null = null;
  private lastProposal: XRContextualProposalResult | null = null;
  private lastPublish: XRContextualPublishResult | null = null;
  private lastVoiceState: XRVoicePTTState | null = null;
  private publishedCount = 0;

  constructor(options: XRSelectionContextBridgeOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_SELECTION_CONTEXT_CONFIG,
      ...options.config,
      alwaysListeningAllowed: false as const,
    });
    this.sharedScene = options.sharedScene ?? null;
    this.grabController = options.grabController ?? null;
    this.workbench = options.workbench ?? null;
    this.voiceController = options.voiceController ?? null;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.getProjectContextFn = options.getProjectContext;
    this.catalogMaterials = options.catalogMaterials ?? [];
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-ctx");
    this.declaredBy = options.declaredBy;
    this.onSnapshotChange = options.onSnapshotChange;
    this.onInspectorChange = options.onInspectorChange;
    this.onAgentContextChange = options.onAgentContextChange;
    this.onRequestEnvelope = options.onRequestEnvelope;
    this.onProposal = options.onProposal;
    this.onPublish = options.onPublish;

    if (this.grabController) {
      this.ingestGrabStateInternal(this.grabController.currentState, 0);
      this.unsubscribers.push(
        this.grabController.subscribe((grabState) => {
          this.syncFromGrabState(grabState);
        }),
      );
    }

    if (this.sharedScene) {
      this.unsubscribers.push(
        this.sharedScene.subscribe(() => {
          this.reconcileProject();
        }),
      );
    }

    if (this.voiceController) {
      this.lastVoiceState = this.voiceController.currentState;
      this.unsubscribers.push(
        this.voiceController.subscribe((voiceState) => {
          this.lastVoiceState = voiceState;
        }),
      );
    }

    const ctx = this.resolveProjectContext();
    this.snapshot = this.buildSnapshot(ctx, 0);
    this.syncVoiceSelectedInstance(this.snapshot.selection.primaryId);
  }

  get currentConfig(): XRSelectionContextConfig {
    return this.config;
  }

  get currentSnapshot(): XRSelectionContextSnapshot {
    return this.snapshot;
  }

  get status(): XRSelectionBridgeStatus {
    return {
      snapshot: this.snapshot,
      lastRequest: this.lastRequest,
      lastProposal: this.lastProposal,
      lastPublish: this.lastPublish,
      lastVoiceState: this.lastVoiceState,
      publishedCount: this.publishedCount,
    };
  }

  updateConfig(
    patch: Partial<Omit<XRSelectionContextConfig, "alwaysListeningAllowed">>,
  ): XRSelectionContextConfig {
    this.config = Object.freeze({
      ...this.config,
      ...patch,
      alwaysListeningAllowed: false as const,
    });
    return this.config;
  }

  subscribe(listener: (snapshot: XRSelectionContextSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Synchronize active grabs and hover candidates from an `XRGrabState` snapshot.
   * Called automatically when `grabController` is passed to the constructor.
   */
  syncFromGrabState(
    grabState: XRGrabState,
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    this.ingestGrabStateInternal(grabState, timeMs);
    return this.commitSnapshot(this.resolveProjectContext(options), timeMs);
  }

  /**
   * Evaluate one hand/controller pointer ray in XR stage `+Y-up` space (point-to-select).
   * - Ray hit updates live point focus immediately so "이것" resolves to the pointed part.
   * - Setting `selectPressed: true` on rising edge locks the pointed part into explicit selection
   *   (or toggles multi-selection when `multiSelectModifier: true`).
   */
  stepPoint(
    sample: XRPointSample,
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);
    const hand = sample.hand;

    if (sample.tracked === false) {
      this.pointedByHand = { ...this.pointedByHand, [hand]: null };
      this.pointSelectWasPressed[hand] = false;
      return this.commitSnapshot(ctx, timeMs);
    }

    const rayStageYUp = resolveStageRay(sample.rayStageYUp, sample.poseStageYUp);
    const pickables = this.resolvePickables(ctx.project);
    const hit = rayStageYUp
      ? raycastStagePickables({
          rayStageYUp,
          maxDistanceStageM: this.config.pointMaxDistanceStageM,
          pickables,
          workbenchTransform: transform,
          modality: "point",
          hand,
          timeMs,
        })
      : null;

    const pressed = Boolean(sample.selectPressed);
    const risingEdge = pressed && !this.pointSelectWasPressed[hand];
    this.pointSelectWasPressed[hand] = pressed;

    let finalHit = hit;
    if (risingEdge) {
      if (hit) {
        finalHit = { ...hit, locked: true };
        this.explicitSelection = sample.multiSelectModifier
          ? selectionReducer(this.explicitSelection, {
              type: "toggle_select",
              instanceId: hit.instanceId,
            })
          : selectionReducer(this.explicitSelection, {
              type: "select_single",
              instanceId: hit.instanceId,
            });
      } else if (!sample.multiSelectModifier) {
        this.explicitSelection = selectionReducer(this.explicitSelection, {
          type: "clear_selection",
        });
      }
    }

    this.pointedByHand = { ...this.pointedByHand, [hand]: finalHit };
    return this.commitSnapshot(ctx, timeMs);
  }

  /**
   * Evaluate one viewer head/eye gaze sample in XR stage `+Y-up` space (gaze-to-select).
   * - Intersecting a part updates `gazed` and `selection.hoveredId`.
   * - Sustaining gaze for `config.gazeDwellMs` (or pressing `commitPressed`) promotes the gazed
   *   part to locked gaze focus (`gazed.locked = true`) and records it if `retainLastSelection`.
   */
  stepGaze(
    sample: XRGazeSample,
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    const ctx = this.resolveProjectContext(options);
    const transform = this.resolveWorkbenchTransform(options);

    if (sample.tracked === false) {
      this.gazedHit = null;
      this.gazeStartAtMs = null;
      return this.commitSnapshot(ctx, timeMs);
    }

    const rayStageYUp = resolveStageRay(sample.gazeRayYUp, sample.viewerPoseYUp);
    const pickables = this.resolvePickables(ctx.project);
    const hit = rayStageYUp
      ? raycastStagePickables({
          rayStageYUp,
          maxDistanceStageM: this.config.gazeMaxDistanceStageM,
          pickables,
          workbenchTransform: transform,
          modality: "gaze",
          hand: null,
          timeMs,
        })
      : null;

    if (!hit) {
      this.gazedHit = null;
      this.gazeStartAtMs = null;
      return this.commitSnapshot(ctx, timeMs);
    }

    if (this.gazedHit?.instanceId === hit.instanceId && this.gazeStartAtMs !== null) {
      const dwellMs = Math.max(0, timeMs - this.gazeStartAtMs);
      const locked = Boolean(sample.commitPressed) || dwellMs >= this.config.gazeDwellMs;
      this.gazedHit = { ...hit, dwellMs, locked };
    } else {
      this.gazeStartAtMs = timeMs;
      const locked = Boolean(sample.commitPressed) || this.config.gazeDwellMs <= 0;
      this.gazedHit = { ...hit, dwellMs: 0, locked };
    }

    if (this.gazedHit.locked && (sample.commitPressed || this.config.retainLastSelection)) {
      this.explicitSelection = selectionReducer(this.explicitSelection, {
        type: "select_single",
        instanceId: this.gazedHit.instanceId,
      });
    }

    return this.commitSnapshot(ctx, timeMs);
  }

  /** Explicitly select a single instance (or clear when `null`). */
  selectInstance(
    instanceId: string | null,
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    this.explicitSelection = selectionReducer(this.explicitSelection, {
      type: "select_single",
      instanceId,
    });
    return this.commitSnapshot(this.resolveProjectContext(options), timeMs);
  }

  /** Toggle one instance in/out of explicit multi-selection. */
  toggleInstance(
    instanceId: string,
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    this.explicitSelection = selectionReducer(this.explicitSelection, {
      type: "toggle_select",
      instanceId,
    });
    return this.commitSnapshot(this.resolveProjectContext(options), timeMs);
  }

  /** Apply a set of instance IDs with desktop-compatible `SelectionApplyMode`. */
  setSelection(
    instanceIds: readonly string[],
    mode: SelectionApplyMode = "replace",
    options: XRSelectionStepOptions = {},
  ): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    this.explicitSelection = selectionReducer(this.explicitSelection, {
      type: "set_selection",
      instanceIds,
      mode,
    });
    return this.commitSnapshot(this.resolveProjectContext(options), timeMs);
  }

  /** Clear explicit, pointed, and gazed selection state (active physical grabs remain authoritative). */
  clearSelection(options: XRSelectionStepOptions = {}): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    this.explicitSelection = selectionReducer(this.explicitSelection, {
      type: "clear_selection",
    });
    this.pointedByHand = emptyHandHits();
    this.gazedHit = null;
    this.gazeStartAtMs = null;
    return this.commitSnapshot(this.resolveProjectContext(options), timeMs);
  }

  /** Reconcile selection against the latest `Project` snapshot (drops deleted instance IDs). */
  reconcileProject(options: XRSelectionStepOptions = {}): XRSelectionContextSnapshot {
    const timeMs = options.timeMs ?? Date.now();
    const ctx = this.resolveProjectContext(options);
    const validIds = (ctx.project?.design?.instances ?? []).map((inst) => inst.id);
    const validSet = new Set(validIds);

    this.explicitSelection = selectionReducer(this.explicitSelection, {
      type: "reconcile_instances",
      validInstanceIds: validIds,
    });

    for (const hand of XR_GRAB_HANDS) {
      const grabbed = this.grabbedByHand[hand];
      if (grabbed && !validSet.has(grabbed.instanceId)) {
        this.grabbedByHand = { ...this.grabbedByHand, [hand]: null };
      }
      const pointed = this.pointedByHand[hand];
      if (pointed && !validSet.has(pointed.instanceId)) {
        this.pointedByHand = { ...this.pointedByHand, [hand]: null };
      }
      const hover = this.grabHoveredByHand[hand];
      if (hover && !validSet.has(hover.instanceId)) {
        this.grabHoveredByHand = { ...this.grabHoveredByHand, [hand]: null };
      }
    }

    if (this.gazedHit && !validSet.has(this.gazedHit.instanceId)) {
      this.gazedHit = null;
      this.gazeStartAtMs = null;
    }

    return this.commitSnapshot(ctx, timeMs);
  }

  /**
   * Build an `XRAgentRequestEnvelope` attaching the currently grabbed/pointed/gazed/selected
   * part context to a user utterance (`XR-04b` DoD #1).
   */
  createAgentRequest(
    utterance: string,
    options: XRCreateRequestOptions = {},
  ): XRAgentRequestEnvelope {
    const timeMs = options.timeMs ?? Date.now();
    const ctx = this.resolveProjectContext(options);
    const snap = this.buildSnapshot(ctx, timeMs);
    this.snapshot = snap;

    const deictic = resolveXRDeicticReference({
      text: utterance,
      snapshot: snap,
      project: ctx.project,
      catalogMaterials: this.catalogMaterials,
    });

    const envelope: XRAgentRequestEnvelope = {
      id: this.idGen.next("xr-req"),
      origin: "xr",
      inputChannel: options.inputChannel ?? (options.voiceEnvelope ? "voice" : "text"),
      utterance,
      resolvedPrompt: deictic.resolvedPrompt,
      deictic,
      selectionContext: snap.agent,
      inspectorSnapshot: snap.inspector,
      baseRevision: ctx.baseRevision,
      createdAtMs: timeMs,
      voiceEnvelope: options.voiceEnvelope ?? null,
    };

    this.lastRequest = envelope;
    this.onRequestEnvelope?.(envelope);
    return envelope;
  }

  /**
   * Resolve a user utterance (e.g. `"이것을 더 가볍게"`) against the current XR selection context
   * into a validated, UNAPPLIED `AgentProposal` + `ProposalGhostDiff` (`XR-04b` DoD #2).
   *
   * Never mutates `Project` and never emits a Core Hub `Publish` until `publishAcceptedProposal`
   * is explicitly invoked by the user.
   */
  proposeFromRequest(
    utterance: string,
    options: XRProposeOptions = {},
  ): XRContextualProposalResult {
    const requestEnvelope = this.createAgentRequest(utterance, options);
    const ctx = this.resolveProjectContext(options);
    const result = buildXRContextualProposal({
      requestEnvelope,
      baseProject: ctx.project,
      proposalId: this.idGen.next("xr-prop"),
      catalogMaterials: options.catalogMaterials ?? this.catalogMaterials,
      config: this.config,
      declaredBy: this.declaredBy,
      declaredAt: options.declaredAt,
    });

    this.lastProposal = result;
    this.onProposal?.(result);
    return result;
  }

  /**
   * Convenience bridge from a confirmed `XRVoiceAgentEnvelope` (`XR-04a`) into a contextual
   * `XRContextualProposalResult` (`XR-04b`).
   */
  proposeFromVoiceEnvelope(
    voiceEnvelope: XRVoiceAgentEnvelope,
    options: Omit<XRProposeOptions, "voiceEnvelope" | "inputChannel"> = {},
  ): XRContextualProposalResult {
    return this.proposeFromRequest(voiceEnvelope.confirmedTranscript, {
      ...options,
      inputChannel: "voice",
      voiceEnvelope,
    });
  }

  /**
   * Explicitly accept a contextual proposal and publish ONE atomic Core Hub `Publish` message
   * with `origin: "xr"` via `SharedSceneAdapter` (if connected) and `onPublish` (`C1`, `C2`, `V5`).
   */
  publishAcceptedProposal(
    proposalResult: XRContextualProposalResult,
    options: { readonly commandId?: string; readonly baseRevision?: number } = {},
  ): XRContextualPublishResult {
    const proposal = proposalResult.proposal;
    if (proposalResult.status !== "proposed" || !proposal) {
      const reasons: readonly Reason[] =
        proposalResult.reasons.length > 0
          ? proposalResult.reasons
          : [{ code: "invalid_command", message: "수락할 수 있는 유효한 변경안이 없습니다." }];
      const failed: XRContextualPublishResult = {
        ok: false,
        proposalId: proposal?.id ?? "none",
        command: null,
        publish: null,
        targetInstanceIds: proposalResult.targetInstanceIds,
        reasons,
      };
      this.lastPublish = failed;
      return failed;
    }

    const commandId = options.commandId ?? this.idGen.next("xr-pub");
    const baseRevision =
      options.baseRevision ??
      this.sharedScene?.documentState.revision ??
      this.getProjectContextFn?.().baseRevision ??
      proposal.baseRevision;

    let publish: Publish;
    if (this.sharedScene) {
      publish = this.sharedScene.publishXrCommand(proposal.command, commandId);
    } else {
      publish = buildPublishMessage({
        id: commandId,
        baseRevision,
        command: proposal.command,
        origin: "xr",
      });
    }

    this.onPublish?.(publish);
    this.publishedCount += 1;

    const result: XRContextualPublishResult = {
      ok: true,
      proposalId: proposal.id,
      command: proposal.command,
      publish,
      targetInstanceIds: proposalResult.targetInstanceIds,
      reasons: [],
    };
    this.lastPublish = result;
    return result;
  }

  dispose(): void {
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.listeners.clear();
  }

  private ingestGrabStateInternal(grabState: XRGrabState, timeMs: number): void {
    const nextGrabbed = emptyHandHits();
    const nextHovered = emptyHandHits();
    const grabbedIds: string[] = [];

    for (const hand of XR_GRAB_HANDS) {
      const active = grabState.activeByHand[hand];
      if (active) {
        nextGrabbed[hand] = {
          instanceId: active.instanceId,
          partId: active.partId,
          partName: active.partName,
          modality: "grab",
          hand,
          grabMode: active.mode,
          distanceStageM: 0,
          distanceKinetraM: 0,
          hitPointKinetra: { ...active.currentPoseKinetra.position },
          locked: true,
          dwellMs: Math.max(0, active.lastUpdatedAtMs - active.startedAtMs),
          observedAtMs: timeMs || active.lastUpdatedAtMs,
        };
        grabbedIds.push(active.instanceId);
      }

      const hover = grabState.hoveredByHand[hand];
      if (hover) {
        nextHovered[hand] = {
          instanceId: hover.instanceId,
          partId: hover.partId,
          partName: hover.partName,
          modality: "point",
          hand,
          grabMode: hover.mode,
          distanceStageM: hover.distanceStageM,
          distanceKinetraM: hover.distanceKinetraM,
          hitPointKinetra: { ...hover.hitPointKinetra },
          locked: false,
          dwellMs: 0,
          observedAtMs: timeMs,
        };
      }
    }

    this.grabbedByHand = nextGrabbed;
    this.grabHoveredByHand = nextHovered;

    if (grabbedIds.length > 0 && this.config.retainLastSelection) {
      const ordered = this.orderHandsByDominance()
        .map((h) => nextGrabbed[h]?.instanceId)
        .filter((id): id is string => Boolean(id));
      const primary = ordered[0] ?? null;
      const selectionIds = this.config.allowTwoHandMultiSelect ? ordered : primary ? [primary] : [];
      this.explicitSelection = {
        ...this.explicitSelection,
        selectedIds: selectionIds,
        primaryId: primary,
      };
    }
  }

  private orderHandsByDominance(): readonly [XRGrabHand, XRGrabHand] {
    return this.config.dominantHand === "left" ? ["left", "right"] : ["right", "left"];
  }

  private resolveProjectContext(options: XRSelectionStepOptions = {}): XRSelectionProjectContext {
    const providerCtx = this.getProjectContextFn?.();
    const sharedDoc = this.sharedScene?.documentState;

    const project =
      options.project !== undefined
        ? options.project
        : providerCtx?.project !== undefined
          ? providerCtx.project
          : sharedDoc?.project ?? null;

    const projectId =
      options.projectId !== undefined
        ? options.projectId
        : providerCtx?.projectId !== undefined
          ? providerCtx.projectId
          : sharedDoc?.projectId ?? null;

    const baseRevision =
      options.baseRevision !== undefined
        ? options.baseRevision
        : providerCtx?.baseRevision !== undefined
          ? providerCtx.baseRevision
          : sharedDoc?.revision ?? 0;

    return { project, projectId, baseRevision };
  }

  private resolveWorkbenchTransform(options: XRSelectionStepOptions = {}): WorkbenchTransform {
    if (options.workbenchTransform) return options.workbenchTransform;
    if (this.getWorkbenchTransformFn) return this.getWorkbenchTransformFn();
    if (this.workbench) return this.workbench.currentState.transform;
    return IDENTITY_WORKBENCH_TRANSFORM;
  }

  private resolvePickables(project: Project | null | undefined): readonly PickableInstance[] {
    if (project === this.cachedProjectRef) {
      return this.cachedPickables;
    }
    this.cachedProjectRef = project;
    this.cachedPickables = project ? buildPickableInstances(project) : [];
    return this.cachedPickables;
  }

  private buildSnapshot(
    ctx: XRSelectionProjectContext,
    timeMs: number,
  ): XRSelectionContextSnapshot {
    const handOrder = this.orderHandsByDominance();
    const validIds = new Set((ctx.project?.design?.instances ?? []).map((inst) => inst.id));
    const filterValid = (hit: XRSelectionTargetHit | null): XRSelectionTargetHit | null => {
      if (!hit) return null;
      if (ctx.project && !validIds.has(hit.instanceId)) return null;
      return hit;
    };

    const grabbedByHand: Record<XRGrabHand, XRSelectionTargetHit | null> = {
      left: filterValid(this.grabbedByHand.left),
      right: filterValid(this.grabbedByHand.right),
    };
    const pointedByHand: Record<XRGrabHand, XRSelectionTargetHit | null> = {
      left: filterValid(this.pointedByHand.left) ?? filterValid(this.grabHoveredByHand.left),
      right: filterValid(this.pointedByHand.right) ?? filterValid(this.grabHoveredByHand.right),
    };
    const gazed = filterValid(this.gazedHit);

    const grabbedOrdered: XRSelectionTargetHit[] = [];
    for (const h of handOrder) {
      const hit = grabbedByHand[h];
      if (hit && !grabbedOrdered.some((g) => g.instanceId === hit.instanceId)) {
        grabbedOrdered.push(hit);
      }
    }

    const primaryPointed =
      handOrder.map((h) => pointedByHand[h]).find((hit): hit is XRSelectionTargetHit => hit !== null) ?? null;

    const validExplicitIds = ctx.project
      ? this.explicitSelection.selectedIds.filter((id) => validIds.has(id))
      : this.explicitSelection.selectedIds;
    const validExplicitPrimary =
      this.explicitSelection.primaryId && validExplicitIds.includes(this.explicitSelection.primaryId)
        ? this.explicitSelection.primaryId
        : (validExplicitIds[validExplicitIds.length - 1] ?? null);

    let activeModality: XRSelectionModality = "none";
    let activeHand: XRGrabHand | null = null;
    let primaryHit: XRSelectionTargetHit | null = null;
    let selectedIds: readonly string[] = [];
    let primaryId: string | null = null;
    const hoveredId: string | null = primaryPointed?.instanceId ?? gazed?.instanceId ?? null;

    // Modality resolution priority: grab > point > locked gaze > explicit/retained > none
    if (grabbedOrdered.length > 0) {
      const primary = grabbedOrdered[0]!;
      activeModality = "grab";
      activeHand = primary.hand;
      primaryHit = primary;
      selectedIds = this.config.allowTwoHandMultiSelect
        ? grabbedOrdered.map((g) => g.instanceId)
        : [primary.instanceId];
      primaryId = primary.instanceId;
    } else if (primaryPointed) {
      activeModality = "point";
      activeHand = primaryPointed.hand;
      primaryHit = primaryPointed;
      if (validExplicitIds.length > 1 && validExplicitIds.includes(primaryPointed.instanceId)) {
        selectedIds = validExplicitIds;
        primaryId = primaryPointed.instanceId;
      } else {
        selectedIds = [primaryPointed.instanceId];
        primaryId = primaryPointed.instanceId;
      }
    } else if (gazed && gazed.locked) {
      activeModality = "gaze";
      activeHand = null;
      primaryHit = gazed;
      selectedIds = [gazed.instanceId];
      primaryId = gazed.instanceId;
    } else if (validExplicitIds.length > 0 && validExplicitPrimary !== null) {
      activeModality = "explicit";
      activeHand = null;
      selectedIds = validExplicitIds;
      primaryId = validExplicitPrimary;
      const inst = ctx.project?.design?.instances?.find((i) => i.id === validExplicitPrimary);
      const part = inst ? ctx.project?.design?.parts?.find((p) => p.id === inst.part) : undefined;
      primaryHit = {
        instanceId: validExplicitPrimary,
        partId: inst?.part ?? validExplicitPrimary,
        partName: part?.name ?? inst?.part ?? validExplicitPrimary,
        modality: "explicit",
        hand: null,
        grabMode: null,
        distanceStageM: null,
        distanceKinetraM: null,
        hitPointKinetra: inst ? { ...inst.pose.position } : null,
        locked: true,
        dwellMs: 0,
        observedAtMs: timeMs,
      };
    }

    const selection: SelectionState = {
      selectedIds,
      primaryId,
      hoveredId,
      marquee: null,
    };

    const inspector = buildInspectorSelection(selection, ctx.project);
    const baseAgent = buildAgentSelectionContext(selection, ctx.project);
    const provenance = buildSelectionProvenance({
      modality: activeModality,
      hand: activeHand,
      capturedAtMs: timeMs,
      declaredBy: this.declaredBy,
    });

    const xrSelectedParts = this.buildXRSelectedParts(
      selectedIds,
      ctx.project,
      grabbedByHand,
      pointedByHand,
      gazed,
      activeModality,
    );

    const agent: XRAgentSelectionContext = {
      ...baseAgent,
      origin: "xr",
      modality: activeModality,
      active_hand: activeHand,
      grabbed_instance_ids: grabbedOrdered.map((g) => g.instanceId),
      pointed_instance_id: primaryPointed?.instanceId ?? null,
      gazed_instance_id: gazed?.instanceId ?? null,
      xr_selected_parts: xrSelectedParts,
      provenance,
    };

    return {
      projectId: ctx.projectId ?? null,
      baseRevision: ctx.baseRevision,
      selection,
      inspector,
      agent,
      activeModality,
      activeHand,
      primaryHit,
      grabbedByHand,
      pointedByHand,
      gazed,
      provenance,
      revision: this.revision,
    };
  }

  private buildXRSelectedParts(
    selectedIds: readonly string[],
    project: Project | null | undefined,
    grabbedByHand: Readonly<Record<XRGrabHand, XRSelectionTargetHit | null>>,
    pointedByHand: Readonly<Record<XRGrabHand, XRSelectionTargetHit | null>>,
    gazed: XRSelectionTargetHit | null,
    fallbackModality: XRSelectionModality,
  ): readonly XRSelectedPartContext[] {
    const instanceMap = new Map<string, Instance>();
    for (const inst of project?.design?.instances ?? []) {
      instanceMap.set(inst.id, inst);
    }
    const partMap = new Map<string, PartDef>();
    for (const part of project?.design?.parts ?? []) {
      partMap.set(part.id, part);
    }
    const materialMap = new Map<string, Material>();
    for (const mat of project?.design?.materials ?? []) {
      materialMap.set(mat.id, mat);
    }
    for (const mat of this.catalogMaterials) {
      if (!materialMap.has(mat.id)) {
        materialMap.set(mat.id, mat);
      }
    }

    const joints = project?.design?.joints ?? [];
    const out: XRSelectedPartContext[] = [];

    for (const id of selectedIds) {
      const inst = instanceMap.get(id);
      const part = inst ? partMap.get(inst.part) : undefined;
      const mat = inst?.material ? materialMap.get(inst.material) : undefined;

      let hitModality: Exclude<XRSelectionModality, "none"> =
        fallbackModality === "none" ? "explicit" : fallbackModality;
      let hitHand: XRGrabHand | null = null;

      if (grabbedByHand.right?.instanceId === id) {
        hitModality = "grab";
        hitHand = "right";
      } else if (grabbedByHand.left?.instanceId === id) {
        hitModality = "grab";
        hitHand = "left";
      } else if (pointedByHand.right?.instanceId === id) {
        hitModality = "point";
        hitHand = "right";
      } else if (pointedByHand.left?.instanceId === id) {
        hitModality = "point";
        hitHand = "left";
      } else if (gazed?.instanceId === id && gazed.locked) {
        hitModality = "gaze";
        hitHand = null;
      }

      const connectedJointIds = joints
        .filter((j) => j.a.instance === id || j.b.instance === id)
        .map((j) => j.id);

      const paramNames = Array.from(
        new Set([
          ...(part?.parameters?.map((p) => p.name) ?? []),
          ...(inst?.parameters?.map((p) => p.name) ?? []),
        ]),
      );

      out.push({
        instance_id: id,
        part_id: inst?.part ?? id,
        part_name: part?.name ?? inst?.part ?? id,
        role: part?.role ?? null,
        material_id: inst?.material ?? null,
        material_name: mat?.name ?? null,
        material_density_kg_m3: mat ? mat.density.value : null,
        material_density_badge: mat ? mat.density.badge : null,
        position_m: inst ? { ...inst.pose.position } : { x: 0, y: 0, z: 0 },
        modality: hitModality,
        hand: hitHand,
        parameter_names: paramNames,
        connected_joint_ids: connectedJointIds,
      });
    }

    return out;
  }

  private syncVoiceSelectedInstance(primaryId: string | null): void {
    this.voiceController?.setSelectedInstance(primaryId);
  }

  private commitSnapshot(
    ctx: XRSelectionProjectContext,
    timeMs: number,
  ): XRSelectionContextSnapshot {
    this.revision += 1;
    const snap = this.buildSnapshot(ctx, timeMs);
    this.snapshot = snap;
    this.syncVoiceSelectedInstance(snap.selection.primaryId);
    this.onSnapshotChange?.(snap);
    this.onInspectorChange?.(snap.inspector);
    this.onAgentContextChange?.(snap.agent);
    for (const listener of this.listeners) {
      listener(snap);
    }
    return snap;
  }
}
