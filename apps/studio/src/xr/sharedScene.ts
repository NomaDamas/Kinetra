import type {
  Badge,
  Command,
  Frame,
  MoveInstance,
  Project,
  Publish,
  Quaternion,
  Request,
  RunEnded,
  RunStarted,
  ServerMessage,
  Source,
  Subscribe,
  WorldPosition,
} from "@kinetra/schemas";
import { decodeBinaryFrame } from "../control/manualControl.ts";
import {
  createHelloMessage,
  createInitialDocumentState,
  createSubscribeMessage,
  DOCUMENT_PROTOCOL_VERSION,
  reduceDocumentServerMessage,
  type DocumentChannelState,
  type DocumentSocketLike,
} from "../viewport/documentSync.ts";
import { buildPickableInstances, type PickableInstance } from "../viewport/picking.ts";
import { conjugateQuat, IDENTITY_QUAT, multiplyQuat, normalizeQuat, rotateVec3ByQuat, sub3 } from "../viewport/math.ts";
import type {
  SharedRunState,
  SharedSceneNode,
  SharedScenePoseUpdate,
  SharedSceneSnapshot,
  XRProtocolCommandEnvelope,
} from "./contract.ts";
import { composeKinetraPose, kinetraPosToXrYUp, kinetraQuatToXrYUp, xrYUpPoseToKinetra } from "./coordinates.ts";
import type { XRPoseTransform } from "./contract.ts";

/**
 * Shared Scene & Core Protocol Adapter (`XR-01a`, Issue #204).
 *
 * Guarantees both DoD items:
 * 1. "같은 프로젝트와 장면으로 XR 세션에 들어가고 나온다" — holds a single read-only `Project`
 *    snapshot + live run stream shared between the desktop `WorkbenchViewport` and the XR view.
 * 2. "데스크톱 뷰와 같은 코어 프로토콜을 쓴다" — speaks the exact same Hub WebSocket protocol
 *    (`DOCUMENT_PROTOCOL_VERSION`, `hello`, `subscribe`, `snapshot`, `resumed`, `applied`,
 *    `publish` with `origin: "xr"`, `request` undo/redo, `run_started`, JSON/binary `frame`,
 *    `run_ended`) via `reduceDocumentServerMessage` and `decodeBinaryFrame`.
 *
 * Never runs a second physics engine (`physicsDuplicated: false`, F4/V1/D1).
 */

export const XR_SINGLE_RUN_HONESTY_LABEL = "1회 실행. 판정이 아닙니다" as const;

export interface SharedSceneSocketLike extends DocumentSocketLike {
  /** Support both text JSON frames and binary ArrayBuffer pose frames. */
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
}

export interface SharedSceneAdapterOptions {
  readonly projectId?: string | null;
  readonly initialProject?: Project | null;
  readonly initialRevision?: number | null;
  readonly onSnapshotChange?: (snapshot: SharedSceneSnapshot) => void;
  readonly onPoseUpdate?: (update: SharedScenePoseUpdate) => void;
  readonly onProtocolError?: (message: string) => void;
  /** Optional custom socket factory (e.g. deterministic mock socket in tests). */
  readonly createSocket?: (url: string) => SharedSceneSocketLike;
}

interface WeldedOffset {
  readonly localPosition: WorldPosition;
  readonly localOrientation: Quaternion;
}

function createIdleRunState(): SharedRunState {
  return {
    runId: null,
    active: false,
    kind: null,
    tick: null,
    simTimeS: null,
    bodyCount: 0,
    bodies: [],
    latestPosesByBody: {},
    endedReason: null,
    honestyLabel: XR_SINGLE_RUN_HONESTY_LABEL,
  };
}

/**
 * Build a protocol `publish` message originating from XR (`origin: "xr"`).
 * Passes through the exact same Core Hub validator as desktop `mouse`, `agent`, `voice`, `mcp` (C1/I1).
 */
export function createXrPublishMessage(params: {
  readonly id: string;
  readonly baseRevision: number;
  readonly command: Command;
}): Publish {
  return {
    type: "publish",
    id: params.id,
    base_revision: params.baseRevision,
    command: params.command,
    origin: "xr",
  };
}

/**
 * Build a protocol `move_instance` command from a WebXR +Y-up target pose, converting
 * back into Kinetra canonical +Z-up metres and unit quaternion `{ x, y, z, w }` (G4).
 */
export const DEFAULT_XR_POSE_SOURCE: Source = Object.freeze({
  ref: "xr-session-placement",
});

export function createXrMoveInstanceCommand(params: {
  readonly instanceId: string;
  readonly targetPoseYUp: XRPoseTransform;
  readonly badge?: Badge;
  readonly source?: Source;
}): MoveInstance {
  const kinetra = xrYUpPoseToKinetra(params.targetPoseYUp);
  return {
    type: "move_instance",
    id: params.instanceId,
    pose: {
      badge: params.badge ?? "declared",
      source: params.source ?? DEFAULT_XR_POSE_SOURCE,
      position: kinetra.position,
      orientation: kinetra.orientation,
    },
  };
}

/**
 * Build an undo/redo protocol `request` originating from XR (`origin: "xr"`).
 */
export function createXrHistoryRequestMessage(params: {
  readonly id: string;
  readonly action: "undo" | "redo";
}): Request {
  return {
    type: "request",
    id: params.id,
    action: params.action,
    origin: "xr",
  };
}

export class SharedSceneAdapter {
  private readonly options: SharedSceneAdapterOptions;
  private readonly listeners = new Set<(snapshot: SharedSceneSnapshot) => void>();
  private readonly poseListeners = new Set<(update: SharedScenePoseUpdate) => void>();

  private docState: DocumentChannelState;
  private runState: SharedRunState = createIdleRunState();
  private bodyIdsOrder: string[] = [];
  private instanceToBody = new Map<string, string>();
  private weldedOffsets = new Map<string, WeldedOffset>();
  private pickables: readonly PickableInstance[] = [];
  private currentSnapshot: SharedSceneSnapshot;

  private socket: SharedSceneSocketLike | null = null;
  private connectedProjectId: string | null = null;
  private commandCounter = 0;

  constructor(options: SharedSceneAdapterOptions = {}) {
    this.options = options;
    const base = createInitialDocumentState(options.initialProject ?? null);
    this.docState = {
      ...base,
      projectId: options.projectId ?? base.projectId,
      revision: options.initialRevision ?? base.revision,
    };
    this.pickables = this.docState.project ? buildPickableInstances(this.docState.project) : [];
    this.currentSnapshot = this.buildSnapshot();
  }

  get protocolVersion(): typeof DOCUMENT_PROTOCOL_VERSION {
    return DOCUMENT_PROTOCOL_VERSION;
  }

  get documentState(): DocumentChannelState {
    return this.docState;
  }

  get snapshot(): SharedSceneSnapshot {
    return this.currentSnapshot;
  }

  subscribe(listener: (snapshot: SharedSceneSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onPoseUpdate(listener: (update: SharedScenePoseUpdate) => void): () => void {
    this.poseListeners.add(listener);
    return () => {
      this.poseListeners.delete(listener);
    };
  }

  /**
   * Synchronize the shared scene directly from a desktop `DocumentChannelState`
   * (e.g. when `WorkbenchViewport` already owns the Hub WebSocket connection).
   */
  syncFromDocumentState(state: DocumentChannelState): SharedSceneSnapshot {
    const projectChanged = state.project !== this.docState.project;
    this.docState = state;
    if (projectChanged) {
      this.pickables = state.project ? buildPickableInstances(state.project) : [];
      // Clear stale run poses if the underlying project revision/instance set changed while idle.
      if (!this.runState.active && this.runState.runId !== null) {
        this.resetRunState();
      }
    }
    return this.commitSnapshot();
  }

  /**
   * Load or replace an offline/local read-only `Project` snapshot (D1).
   * Preserves the same scene graph between desktop and XR without requiring a live socket.
   */
  setProject(project: Project | null, meta?: { readonly projectId?: string | null; readonly revision?: number | null }): SharedSceneSnapshot {
    this.docState = {
      ...this.docState,
      project,
      projectId: meta?.projectId !== undefined ? meta.projectId : this.docState.projectId,
      revision: meta?.revision !== undefined ? meta.revision : project ? (this.docState.revision ?? 0) : null,
    };
    this.pickables = project ? buildPickableInstances(project) : [];
    this.resetRunState();
    return this.commitSnapshot();
  }

  /**
   * Connect directly to the Core Hub WebSocket (`ws://127.0.0.1:<port>` or `wss://...`)
   * speaking the exact same protocol as the desktop viewport (`DocumentChannelClient`).
   */
  connectCoreHub(url: string, projectId: string): void {
    this.disconnectCoreHub();
    this.connectedProjectId = projectId;
    this.docState = {
      ...this.docState,
      status: "connecting",
      projectId,
      lastError: null,
    };
    this.commitSnapshot();

    const factory =
      this.options.createSocket ??
      ((wsUrl: string): SharedSceneSocketLike => new WebSocket(wsUrl) as unknown as SharedSceneSocketLike);
    const ws = factory(url);
    this.socket = ws;

    ws.addEventListener("open", () => {
      this.docState = { ...this.docState, status: "handshaking" };
      this.commitSnapshot();
      ws.send(JSON.stringify(createHelloMessage()));
    });

    ws.addEventListener("message", (event) => {
      this.handleRawCorePayload(event.data, ws);
    });

    ws.addEventListener("close", () => {
      if (this.socket === ws) {
        this.socket = null;
        this.docState = { ...this.docState, status: "disconnected" };
        this.commitSnapshot();
      }
    });

    ws.addEventListener("error", () => {
      this.docState = {
        ...this.docState,
        status: "error",
        lastError: "XR 코어 프로토콜 연결 오류",
      };
      this.options.onProtocolError?.(this.docState.lastError!);
      this.commitSnapshot();
    });
  }

  disconnectCoreHub(): void {
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.close();
    }
  }

  /**
   * Feed a raw WebSocket payload (JSON text or binary `ArrayBuffer` pose frame) from Core Hub.
   * Works identically whether called by `connectCoreHub` or forwarded from a shared desktop socket.
   */
  handleRawCorePayload(payload: unknown, replySocket?: SharedSceneSocketLike | null): void {
    if (payload instanceof ArrayBuffer) {
      this.handleBinaryFrame(payload);
      return;
    }
    if (ArrayBuffer.isView(payload)) {
      const copy = payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength);
      if (copy instanceof ArrayBuffer) {
        this.handleBinaryFrame(copy);
      }
      return;
    }
    if (typeof payload !== "string") return;

    let parsed: ServerMessage | { readonly type: string };
    try {
      parsed = JSON.parse(payload) as ServerMessage | { readonly type: string };
    } catch {
      const errMsg = "XR 문서 채널 JSON 파싱 오류";
      this.docState = { ...this.docState, status: "error", lastError: errMsg };
      this.options.onProtocolError?.(errMsg);
      this.commitSnapshot();
      return;
    }

    this.handleServerMessage(parsed, replySocket ?? this.socket);
  }

  /**
   * Handle one parsed Core Hub `ServerMessage` (document channel + run pose stream).
   */
  handleServerMessage(
    message: ServerMessage | { readonly type: string },
    replySocket?: SharedSceneSocketLike | null,
  ): void {
    if (message.type === "run_started") {
      this.applyRunStarted(message as RunStarted);
      return;
    }
    if (message.type === "frame") {
      this.applyFrame(message as Frame);
      return;
    }
    if (message.type === "run_ended") {
      this.applyRunEnded(message as RunEnded);
      return;
    }

    const targetProject = this.connectedProjectId ?? this.docState.projectId ?? undefined;
    const prevProject = this.docState.project;
    const { state: nextDoc, outbound } = reduceDocumentServerMessage(
      this.docState,
      message,
      targetProject,
    );

    this.docState = nextDoc;
    if (nextDoc.project !== prevProject) {
      this.pickables = nextDoc.project ? buildPickableInstances(nextDoc.project) : [];
      if (!this.runState.active && this.runState.runId !== null) {
        this.resetRunState();
      }
    }
    if (nextDoc.lastError) {
      this.options.onProtocolError?.(nextDoc.lastError);
    }

    const ws = replySocket ?? this.socket;
    if (ws && ws.readyState === 1) {
      for (const msg of outbound) {
        ws.send(JSON.stringify(msg));
      }
    }

    this.commitSnapshot();
  }

  /**
   * Publish an edit command from XR over the shared Core Hub protocol (`origin: "xr"`).
   * Never mutates the local read-only `Project` copy directly (D1/C1).
   */
  publishXrCommand(command: Command, commandId?: string): Publish {
    const id = commandId ?? this.nextCommandId("xr-cmd");
    const baseRevision = this.docState.revision ?? 0;
    const msg = createXrPublishMessage({ id, baseRevision, command });
    if (this.socket && this.socket.readyState === 1) {
      this.socket.send(JSON.stringify(msg));
    }
    return msg;
  }

  /**
   * Build and optionally send an XR `move_instance` command from a WebXR +Y-up target pose.
   */
  publishXrMoveInstance(
    instanceId: string,
    targetPoseYUp: XRPoseTransform,
    commandId?: string,
  ): { readonly envelope: XRProtocolCommandEnvelope; readonly message: Publish } {
    const command = createXrMoveInstanceCommand({ instanceId, targetPoseYUp });
    const id = commandId ?? this.nextCommandId("xr-move");
    const baseRevision = this.docState.revision ?? 0;
    const message = this.publishXrCommand(command, id);
    return {
      envelope: { id, command, baseRevision, origin: "xr" },
      message,
    };
  }

  /**
   * Request undo or redo on the shared Core Hub linear history with `origin: "xr"`.
   */
  requestXrHistory(action: "undo" | "redo", requestId?: string): Request {
    const id = requestId ?? this.nextCommandId(`xr-${action}`);
    const msg = createXrHistoryRequestMessage({ id, action });
    if (this.socket && this.socket.readyState === 1) {
      this.socket.send(JSON.stringify(msg));
    }
    return msg;
  }

  /** Build a `subscribe` message matching the current document state (supports D6 resume). */
  buildSubscribeMessage(projectId: string): Subscribe {
    const canResume =
      this.docState.projectId === projectId &&
      this.docState.revision !== null &&
      this.docState.epoch !== null;
    return createSubscribeMessage({
      projectId,
      afterRevision: canResume ? this.docState.revision : undefined,
      epoch: canResume ? this.docState.epoch : undefined,
    });
  }

  /** Apply a `run_started` message to map body IDs to project instances for zero-duplication pose sync. */
  applyRunStarted(started: RunStarted): SharedSceneSnapshot {
    this.bodyIdsOrder = started.bodies.map((b) => b.id);
    this.instanceToBody.clear();
    this.weldedOffsets.clear();

    const instanceById = new Map<string, PickableInstance>();
    for (const p of this.pickables) {
      instanceById.set(p.id, p);
    }

    for (const body of started.bodies) {
      const rootInstanceId = body.instances[0];
      const rootInst = rootInstanceId ? instanceById.get(rootInstanceId) : undefined;
      for (const instId of body.instances) {
        this.instanceToBody.set(instId, body.id);
        const inst = instanceById.get(instId);
        if (rootInst && inst && instId !== rootInstanceId) {
          // Compute welded local offset relative to body's first instance in Kinetra +Z-up frame.
          const rootQInv = conjugateQuat(normalizeQuat(rootInst.orientation));
          const deltaWorld = sub3(inst.position, rootInst.position);
          const localPos = rotateVec3ByQuat(deltaWorld, rootQInv);
          const localOri = normalizeQuat(multiplyQuat(rootQInv, normalizeQuat(inst.orientation)));
          this.weldedOffsets.set(instId, {
            localPosition: localPos,
            localOrientation: localOri,
          });
        }
      }
    }

    this.runState = {
      runId: started.run_id,
      active: true,
      kind: started.kind,
      tick: 0,
      simTimeS: 0,
      bodyCount: started.bodies.length,
      bodies: started.bodies,
      latestPosesByBody: {},
      endedReason: null,
      honestyLabel: XR_SINGLE_RUN_HONESTY_LABEL,
    };

    return this.commitSnapshot();
  }

  /** Apply a Core JSON `Frame` (or decoded binary frame) into the shared scene nodes. */
  applyFrame(frame: Frame): SharedScenePoseUpdate | null {
    if (this.runState.runId !== null && frame.run_id !== this.runState.runId) {
      return null;
    }

    const nextPoses: Record<string, (typeof frame.poses)[number]> = {
      ...this.runState.latestPosesByBody,
    };
    const updatedBodies = new Set<string>();
    for (const pose of frame.poses) {
      nextPoses[pose.body] = pose;
      updatedBodies.add(pose.body);
    }

    this.runState = {
      ...this.runState,
      runId: frame.run_id,
      tick: frame.tick,
      simTimeS: frame.sim_time_s,
      latestPosesByBody: nextPoses,
    };

    const snapshot = this.commitSnapshot();
    const updatedInstanceIds = snapshot.nodes
      .filter((node) => node.bodyId !== null && updatedBodies.has(node.bodyId))
      .map((node) => node.instanceId);

    const update: SharedScenePoseUpdate = { frame, updatedInstanceIds };
    this.options.onPoseUpdate?.(update);
    for (const listener of this.poseListeners) {
      listener(update);
    }
    return update;
  }

  /** Decode and apply a Core binary pose frame (24-byte header + 28*n float32 poses + events JSON). */
  handleBinaryFrame(buf: ArrayBuffer): SharedScenePoseUpdate | null {
    if (!this.runState.runId || this.bodyIdsOrder.length === 0) {
      return null;
    }
    try {
      const frame = decodeBinaryFrame(buf, this.runState.runId, this.bodyIdsOrder);
      return this.applyFrame(frame);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "이진 프레임 디코딩 오류";
      this.options.onProtocolError?.(msg);
      return null;
    }
  }

  /** Mark the current run ended while retaining final poses until reset or next edit. */
  applyRunEnded(ended: RunEnded): SharedSceneSnapshot {
    if (this.runState.runId !== null && ended.run_id !== this.runState.runId) {
      return this.currentSnapshot;
    }
    this.runState = {
      ...this.runState,
      active: false,
      tick: ended.last_tick,
      endedReason: ended.end.reason,
    };
    return this.commitSnapshot();
  }

  /** Return all instances to their read-only Project build poses (leaving live run playback). */
  resetRunState(): SharedSceneSnapshot {
    this.bodyIdsOrder = [];
    this.instanceToBody.clear();
    this.weldedOffsets.clear();
    this.runState = createIdleRunState();
    return this.commitSnapshot();
  }

  dispose(): void {
    this.disconnectCoreHub();
    this.listeners.clear();
    this.poseListeners.clear();
  }

  private nextCommandId(prefix: string): string {
    this.commandCounter += 1;
    return `${prefix}-${this.commandCounter}`;
  }

  private buildSnapshot(): SharedSceneSnapshot {
    const nodes: SharedSceneNode[] = [];
    const nodeById: Record<string, SharedSceneNode> = {};

    for (const pickable of this.pickables) {
      const bodyId = this.instanceToBody.get(pickable.id) ?? null;
      const bodyPose = bodyId ? this.runState.latestPosesByBody[bodyId] : undefined;

      let kinetraPosition: WorldPosition = pickable.position;
      let kinetraOrientation: Quaternion = normalizeQuat(pickable.orientation ?? IDENTITY_QUAT);
      let poseSource: "project" | "live_run" = "project";

      if (bodyPose) {
        poseSource = "live_run";
        const welded = this.weldedOffsets.get(pickable.id);
        if (welded) {
          const composed = composeKinetraPose(
            bodyPose.position,
            bodyPose.orientation,
            welded.localPosition,
            welded.localOrientation,
          );
          kinetraPosition = composed.position;
          kinetraOrientation = composed.orientation;
        } else {
          kinetraPosition = bodyPose.position;
          kinetraOrientation = normalizeQuat(bodyPose.orientation);
        }
      }

      const node: SharedSceneNode = {
        instanceId: pickable.id,
        partId: pickable.partId,
        partName: pickable.partName,
        materialId: pickable.materialId,
        bodyId,
        poseSource,
        kinetraPosition,
        kinetraOrientation,
        xrPosition: kinetraPosToXrYUp(kinetraPosition),
        xrOrientation: kinetraQuatToXrYUp(kinetraOrientation),
        pickable,
      };
      nodes.push(node);
      nodeById[node.instanceId] = node;
    }

    return {
      projectId: this.docState.projectId,
      revision: this.docState.revision,
      planet: this.docState.project?.world.planet ?? null,
      documentStatus: this.docState.status,
      verdict: this.docState.verdict,
      lastAppliedOrigin: this.docState.lastApplied?.origin ?? null,
      nodes,
      nodeById,
      run: this.runState,
      physicsDuplicated: false,
    };
  }

  private commitSnapshot(): SharedSceneSnapshot {
    const snap = this.buildSnapshot();
    this.currentSnapshot = snap;
    this.options.onSnapshotChange?.(snap);
    for (const listener of this.listeners) {
      listener(snap);
    }
    return snap;
  }
}
