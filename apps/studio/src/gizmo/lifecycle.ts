import type {
  Command,
  EditCommand,
  Instance,
  Origin,
  Project,
  Publish,
  Quaternion,
  Request,
  WorldPosition,
} from "@kinetra/schemas";
import {
  add3,
  distance3,
  IDENTITY_QUAT,
  normalizeQuat,
  screenPointToRay,
  type CameraState,
  type Ray3,
  type Vec2,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";
import {
  buildAtomicCommand,
  buildMoveInstanceCommand,
  buildPublishMessage,
  buildRotateInstanceCommand,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "./commands.ts";
import {
  applyRotationAroundPivot,
  buildGizmoFrame,
  cleanQuat,
  cleanVec3,
  computeAxisRotationDelta,
  computeTranslationDelta,
  DEFAULT_SNAP_CONFIG,
  isGizmoAxis,
  quatAngleBetween,
  type GizmoFrame,
  type GizmoHandle,
  type GizmoMode,
  type GizmoSpace,
  type RotateHandle,
  type SnapConfig,
  type TranslateHandle,
} from "./math.ts";
import {
  beginLibraryPlacement,
  commitLibraryPlacement,
  updateLibraryPlacement,
  type LibraryPartPayload,
  type PlacementCommitResult,
  type PlacementGhostState,
} from "./placement.ts";

/**
 * Undo-safe drag lifecycle state machine for translate/rotate gizmos and library placement (`B-05b`).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, D1, I4; `kinetra_core/history.py`):
 * - During an active drag (`beginDrag` -> `updateDrag*`), only local preview poses are updated;
 *   zero `Publish` commands are emitted (rule I4: continuous drag frames are never history entries).
 * - `cancelDrag` (e.g. Escape key or lost pointer capture) discards preview poses and emits nothing.
 * - `commitDrag` compares final preview poses against start poses:
 *   - If movement/rotation is below epsilon (no-op click on handle), emits nothing (no empty undo step).
 *   - Otherwise emits exactly ONE `Publish` message (`move_instance` for a single target, or one
 *     `CommandBatch` of `move_instance` commands for a multi-instance selection), so one `undo`
 *     restores the exact pre-drag state.
 * - Client never mutates `Project` directly (rule D1).
 */

export interface InstancePoseSnapshot {
  readonly id: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
}

export interface ActiveDragSession {
  readonly mode: GizmoMode;
  readonly handle: GizmoHandle;
  readonly space: GizmoSpace;
  readonly frame: GizmoFrame;
  readonly startRay: Ray3;
  readonly startPoses: readonly InstancePoseSnapshot[];
  readonly previewPoses: readonly InstancePoseSnapshot[];
  readonly deltaTranslationM: Vec3;
  readonly deltaAngleRad: number;
  readonly deltaRotation: Quaternion;
}

export interface GizmoInteractionState {
  readonly mode: GizmoMode;
  readonly space: GizmoSpace;
  readonly snap: SnapConfig;
  readonly hoveredHandle: GizmoHandle | null;
  readonly activeDrag: ActiveDragSession | null;
  readonly activePlacement: PlacementGhostState | null;
}

export interface DragCommitResult {
  readonly mode: GizmoMode;
  readonly changed: boolean;
  readonly finalPoses: readonly InstancePoseSnapshot[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

const POSITION_CHANGE_EPSILON_M = 1e-9;
const ANGLE_CHANGE_EPSILON_RAD = 1e-9;

export function createInitialGizmoState(overrides: {
  readonly mode?: GizmoMode;
  readonly space?: GizmoSpace;
  readonly snap?: Partial<SnapConfig>;
} = {}): GizmoInteractionState {
  return {
    mode: overrides.mode ?? "translate",
    space: overrides.space ?? "world",
    snap: {
      ...DEFAULT_SNAP_CONFIG,
      ...overrides.snap,
    },
    hoveredHandle: null,
    activeDrag: null,
    activePlacement: null,
  };
}

export function setGizmoMode(state: GizmoInteractionState, mode: GizmoMode): GizmoInteractionState {
  if (state.mode === mode) return state;
  return {
    ...state,
    mode,
    hoveredHandle: null,
    activeDrag: null,
  };
}

export function setGizmoSpace(
  state: GizmoInteractionState,
  space: GizmoSpace,
): GizmoInteractionState {
  if (state.space === space) return state;
  return {
    ...state,
    space,
  };
}

export function updateSnapConfig(
  state: GizmoInteractionState,
  patch: Partial<SnapConfig>,
): GizmoInteractionState {
  return {
    ...state,
    snap: {
      ...state.snap,
      ...patch,
    },
  };
}

export function setHoveredGizmoHandle(
  state: GizmoInteractionState,
  handle: GizmoHandle | null,
): GizmoInteractionState {
  if (state.hoveredHandle === handle) return state;
  return {
    ...state,
    hoveredHandle: handle,
  };
}

function collectSelectedPoseSnapshots(
  project: Project | null | undefined,
  selectedIds: readonly string[],
): readonly InstancePoseSnapshot[] {
  const instances = project?.design?.instances ?? [];
  if (instances.length === 0 || selectedIds.length === 0) return [];

  const byId = new Map<string, Instance>();
  for (const inst of instances) {
    byId.set(inst.id, inst);
  }

  const snapshots: InstancePoseSnapshot[] = [];
  const seen = new Set<string>();
  for (const id of selectedIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const inst = byId.get(id);
    if (!inst) continue;
    snapshots.push({
      id: inst.id,
      position: cleanVec3(inst.pose.position),
      orientation: cleanQuat(inst.pose.orientation),
    });
  }
  return snapshots;
}

/**
 * Compute the gizmo origin (centroid of selected instances) and orientation (primary instance in
 * local mode, identity in world mode). Returns `null` when no valid selected instances exist.
 */
export function computeSelectionGizmoFrame(
  project: Project | null | undefined,
  selectedIds: readonly string[],
  primaryId: string | null = null,
  space: GizmoSpace = "world",
): GizmoFrame | null {
  const snapshots = collectSelectedPoseSnapshots(project, selectedIds);
  if (snapshots.length === 0) return null;

  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const snap of snapshots) {
    sx += snap.position.x;
    sy += snap.position.y;
    sz += snap.position.z;
  }
  const inv = 1 / snapshots.length;
  const origin: Vec3 = { x: sx * inv, y: sy * inv, z: sz * inv };

  const primary =
    (primaryId ? snapshots.find((s) => s.id === primaryId) : undefined) ??
    snapshots[snapshots.length - 1]!;
  return buildGizmoFrame(origin, primary.orientation, space);
}

/**
 * Start a gizmo drag session from a world ray. Emits no commands.
 */
export function beginGizmoDragFromRay(params: {
  readonly state: GizmoInteractionState;
  readonly project: Project | null | undefined;
  readonly selectedIds: readonly string[];
  readonly primaryId?: string | null;
  readonly handle: GizmoHandle;
  readonly startRay: Ray3;
  readonly mode?: GizmoMode;
}): GizmoInteractionState {
  const mode = params.mode ?? params.state.mode;
  if (mode === "rotate" && !isGizmoAxis(params.handle)) {
    return params.state;
  }

  const startPoses = collectSelectedPoseSnapshots(params.project, params.selectedIds);
  if (startPoses.length === 0) return params.state;

  const frame = computeSelectionGizmoFrame(
    params.project,
    params.selectedIds,
    params.primaryId ?? null,
    params.state.space,
  );
  if (!frame) return params.state;

  const session: ActiveDragSession = {
    mode,
    handle: params.handle,
    space: params.state.space,
    frame,
    startRay: params.startRay,
    startPoses,
    previewPoses: startPoses,
    deltaTranslationM: { x: 0, y: 0, z: 0 },
    deltaAngleRad: 0,
    deltaRotation: IDENTITY_QUAT,
  };

  return {
    ...params.state,
    mode,
    activeDrag: session,
    activePlacement: null,
  };
}

/** Start a gizmo drag session from viewport screen coordinates. Emits no commands. */
export function beginGizmoDragFromScreen(params: {
  readonly state: GizmoInteractionState;
  readonly project: Project | null | undefined;
  readonly selectedIds: readonly string[];
  readonly primaryId?: string | null;
  readonly handle: GizmoHandle;
  readonly screen: Vec2;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly mode?: GizmoMode;
}): GizmoInteractionState {
  const startRay = screenPointToRay(params.screen, params.camera, params.viewport);
  return beginGizmoDragFromRay({
    state: params.state,
    project: params.project,
    selectedIds: params.selectedIds,
    primaryId: params.primaryId,
    handle: params.handle,
    startRay,
    mode: params.mode,
  });
}

/**
 * Update an active gizmo drag session with a new world ray.
 * Updates preview poses deterministically relative to `startPoses` (no cumulative drift) and
 * emits zero commands.
 */
export function updateGizmoDragFromRay(
  state: GizmoInteractionState,
  currentRay: Ray3,
  snapOverride?: Partial<SnapConfig>,
): GizmoInteractionState {
  const drag = state.activeDrag;
  if (!drag) return state;

  const snap: SnapConfig = snapOverride ? { ...state.snap, ...snapOverride } : state.snap;

  if (drag.mode === "translate") {
    const delta = computeTranslationDelta(
      drag.frame,
      drag.handle as TranslateHandle,
      drag.startRay,
      currentRay,
      snap,
    );
    if (!delta) return state;

    const previewPoses: InstancePoseSnapshot[] = drag.startPoses.map((start) => ({
      id: start.id,
      position: cleanVec3(add3(start.position, delta)),
      orientation: start.orientation,
    }));

    return {
      ...state,
      activeDrag: {
        ...drag,
        previewPoses,
        deltaTranslationM: delta,
      },
    };
  }

  const rot = computeAxisRotationDelta(
    drag.frame,
    drag.handle as RotateHandle,
    drag.startRay,
    currentRay,
    snap,
  );
  if (!rot) return state;

  const previewPoses: InstancePoseSnapshot[] = drag.startPoses.map((start) => {
    const transformed = applyRotationAroundPivot(
      start.position,
      start.orientation,
      drag.frame.origin,
      rot.rotation,
    );
    return {
      id: start.id,
      position: transformed.position,
      orientation: transformed.orientation,
    };
  });

  return {
    ...state,
    activeDrag: {
      ...drag,
      previewPoses,
      deltaAngleRad: rot.angleRad,
      deltaRotation: rot.rotation,
    },
  };
}

/** Update an active gizmo drag session from viewport screen coordinates. Emits zero commands. */
export function updateGizmoDragFromScreen(
  state: GizmoInteractionState,
  screen: Vec2,
  camera: CameraState,
  viewport: ViewportSize,
  snapOverride?: Partial<SnapConfig>,
): GizmoInteractionState {
  if (!state.activeDrag) return state;
  const ray = screenPointToRay(screen, camera, viewport);
  return updateGizmoDragFromRay(state, ray, snapOverride);
}

/**
 * Cancel an active gizmo drag or library placement.
 * Reverts all local preview state and emits zero commands.
 */
export function cancelGizmoInteraction(state: GizmoInteractionState): GizmoInteractionState {
  if (state.activeDrag === null && state.activePlacement === null) return state;
  return {
    ...state,
    activeDrag: null,
    activePlacement: null,
  };
}

function poseChanged(before: InstancePoseSnapshot, after: InstancePoseSnapshot): boolean {
  if (distance3(before.position, after.position) > POSITION_CHANGE_EPSILON_M) return true;
  if (quatAngleBetween(before.orientation, after.orientation) > ANGLE_CHANGE_EPSILON_RAD) {
    return true;
  }
  return false;
}

/**
 * Commit the active gizmo drag into at most ONE `Publish` message (`C1`, `C2`, `I4`).
 *
 * - Single changed instance -> `move_instance` (with `buildMoveInstanceCommand` / `buildRotateInstanceCommand`).
 * - Multiple changed instances -> single `CommandBatch` of `move_instance` edits so undo is one step.
 * - Unchanged drag (zero delta / snapped back to start) -> emits `command: null, publish: null`.
 */
export function commitGizmoDrag(params: {
  readonly state: GizmoInteractionState;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly provenance?: PoseProvenanceOptions;
}): { readonly state: GizmoInteractionState; readonly result: DragCommitResult } {
  const drag = params.state.activeDrag;
  const nextState: GizmoInteractionState = {
    ...params.state,
    activeDrag: null,
  };

  if (!drag) {
    return {
      state: nextState,
      result: {
        mode: params.state.mode,
        changed: false,
        finalPoses: [],
        command: null,
        publish: null,
      },
    };
  }

  const edits: EditCommand[] = [];
  for (let i = 0; i < drag.startPoses.length; i += 1) {
    const start = drag.startPoses[i]!;
    const end = drag.previewPoses[i]!;
    if (!poseChanged(start, end)) continue;

    if (drag.mode === "rotate") {
      edits.push(
        buildRotateInstanceCommand({
          id: end.id,
          position: end.position,
          orientation: normalizeQuat(end.orientation),
          provenance: params.provenance,
        }),
      );
    } else {
      edits.push(
        buildMoveInstanceCommand({
          id: end.id,
          position: end.position,
          orientation: normalizeQuat(end.orientation),
          provenance: params.provenance,
        }),
      );
    }
  }

  const command = buildAtomicCommand(edits);
  if (!command) {
    return {
      state: nextState,
      result: {
        mode: drag.mode,
        changed: false,
        finalPoses: drag.previewPoses,
        command: null,
        publish: null,
      },
    };
  }

  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  return {
    state: nextState,
    result: {
      mode: drag.mode,
      changed: true,
      finalPoses: drag.previewPoses,
      command,
      publish,
    },
  };
}

/**
 * Resolve preview pose overrides as a lookup map (`instanceId -> { position, orientation }`)
 * while a drag is in progress, without mutating the read-only `Project` (D1).
 */
export function getDragPreviewPoseMap(
  state: GizmoInteractionState,
): ReadonlyMap<string, InstancePoseSnapshot> {
  const map = new Map<string, InstancePoseSnapshot>();
  if (!state.activeDrag) return map;
  for (const snap of state.activeDrag.previewPoses) {
    map.set(snap.id, snap);
  }
  return map;
}

export interface GizmoControllerOptions {
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PoseProvenanceOptions;
  readonly initialState?: Partial<Pick<GizmoInteractionState, "mode" | "space">> & {
    readonly snap?: Partial<SnapConfig>;
  };
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
}

/**
 * Stateful, transport-agnostic controller coordinating library placement, translate/rotate drags,
 * command emission, and undo/redo requests.
 */
export class GizmoController {
  private currentState: GizmoInteractionState;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;

  constructor(options: GizmoControllerOptions = {}) {
    this.currentState = createInitialGizmoState(options.initialState);
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("gizmo");
    this.provenance = options.provenance;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
  }

  get state(): GizmoInteractionState {
    return this.currentState;
  }

  setMode(mode: GizmoMode): GizmoInteractionState {
    this.currentState = setGizmoMode(this.currentState, mode);
    return this.currentState;
  }

  setSpace(space: GizmoSpace): GizmoInteractionState {
    this.currentState = setGizmoSpace(this.currentState, space);
    return this.currentState;
  }

  setSnap(patch: Partial<SnapConfig>): GizmoInteractionState {
    this.currentState = updateSnapConfig(this.currentState, patch);
    return this.currentState;
  }

  setHoveredHandle(handle: GizmoHandle | null): GizmoInteractionState {
    this.currentState = setHoveredGizmoHandle(this.currentState, handle);
    return this.currentState;
  }

  beginDragFromRay(params: {
    readonly project: Project | null | undefined;
    readonly selectedIds: readonly string[];
    readonly primaryId?: string | null;
    readonly handle: GizmoHandle;
    readonly startRay: Ray3;
    readonly mode?: GizmoMode;
  }): GizmoInteractionState {
    this.currentState = beginGizmoDragFromRay({
      state: this.currentState,
      ...params,
    });
    return this.currentState;
  }

  beginDragFromScreen(params: {
    readonly project: Project | null | undefined;
    readonly selectedIds: readonly string[];
    readonly primaryId?: string | null;
    readonly handle: GizmoHandle;
    readonly screen: Vec2;
    readonly camera: CameraState;
    readonly viewport: ViewportSize;
    readonly mode?: GizmoMode;
  }): GizmoInteractionState {
    this.currentState = beginGizmoDragFromScreen({
      state: this.currentState,
      ...params,
    });
    return this.currentState;
  }

  updateDragFromRay(currentRay: Ray3, snapOverride?: Partial<SnapConfig>): GizmoInteractionState {
    this.currentState = updateGizmoDragFromRay(this.currentState, currentRay, snapOverride);
    return this.currentState;
  }

  updateDragFromScreen(
    screen: Vec2,
    camera: CameraState,
    viewport: ViewportSize,
    snapOverride?: Partial<SnapConfig>,
  ): GizmoInteractionState {
    this.currentState = updateGizmoDragFromScreen(
      this.currentState,
      screen,
      camera,
      viewport,
      snapOverride,
    );
    return this.currentState;
  }

  commitDrag(baseRevision: number): DragCommitResult {
    const commandId = this.idGen.next(this.currentState.activeDrag?.mode ?? "gizmo");
    const { state, result } = commitGizmoDrag({
      state: this.currentState,
      commandId,
      baseRevision,
      origin: this.origin,
      provenance: this.provenance,
    });
    this.currentState = state;
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  beginPlacement(params: {
    readonly payload: LibraryPartPayload;
    readonly project: Project | null | undefined;
    readonly screen?: Vec2;
    readonly camera?: CameraState;
    readonly viewport?: ViewportSize;
    readonly groundZM?: number;
  }): GizmoInteractionState {
    const ghost = beginLibraryPlacement({
      ...params,
      snap: this.currentState.snap,
    });
    this.currentState = {
      ...this.currentState,
      activeDrag: null,
      activePlacement: ghost,
    };
    return this.currentState;
  }

  updatePlacement(params: {
    readonly project: Project | null | undefined;
    readonly screen: Vec2;
    readonly camera: CameraState;
    readonly viewport: ViewportSize;
  }): GizmoInteractionState {
    if (!this.currentState.activePlacement) return this.currentState;
    const ghost = updateLibraryPlacement({
      ghost: this.currentState.activePlacement,
      project: params.project,
      screen: params.screen,
      camera: params.camera,
      viewport: params.viewport,
      snap: this.currentState.snap,
    });
    this.currentState = {
      ...this.currentState,
      activePlacement: ghost,
    };
    return this.currentState;
  }

  commitPlacement(
    project: Project | null | undefined,
    baseRevision: number,
  ): PlacementCommitResult | null {
    const ghost = this.currentState.activePlacement;
    this.currentState = {
      ...this.currentState,
      activePlacement: null,
    };
    if (!ghost) return null;
    const result = commitLibraryPlacement({
      ghost,
      project,
      commandId: this.idGen.next("place"),
      baseRevision,
      origin: this.origin,
      provenance: this.provenance,
    });
    if (result) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  cancel(): GizmoInteractionState {
    this.currentState = cancelGizmoInteraction(this.currentState);
    return this.currentState;
  }

  requestUndo(): Request {
    const req = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    this.onRequest?.(req);
    return req;
  }

  requestRedo(): Request {
    const req = buildUndoRedoRequest({
      id: this.idGen.next("redo"),
      action: "redo",
      origin: this.origin,
    });
    this.onRequest?.(req);
    return req;
  }
}
