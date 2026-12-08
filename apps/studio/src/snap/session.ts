import type {
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  WorldPosition,
} from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import {
  buildSnapMoveAndJoinCommand,
  buildSnapPlacePartCommand,
  type SnapCommitResult,
  type SnapJointOptions,
} from "./commands.ts";
import {
  findSnapCandidates,
  type MovingPartInput,
  type SnapCandidate,
  type SnapSearchOptions,
  type SnapSearchResult,
} from "./matcher.ts";
import {
  DEFAULT_SNAP_MATCH_CONFIG,
  type SnapMatchConfig,
  type SnapRejection,
} from "./rules.ts";

/**
 * Undo-safe snap interaction state machine (`B-04b`).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, D1, I4):
 * - During drag/hover evaluation (`evaluateSnapSession`), only local snap preview state updates
 *   (zero `Publish` commands emitted).
 * - When a valid candidate exists, the caller gets the exact aligned ghost pose (`previewPosition`,
 *   `previewOrientation`) and target snap indicator; when rejected, the caller gets a structured
 *   Korean rejection reason (`rejection.messageKo`) and emits zero commands on commit.
 * - Committing a valid snap emits exactly ONE atomic `Publish` (`CommandBatch` of placement/move
 *   + `add_joint`), so one `undo` cleanly reverses both pose and joint.
 */

export type SnapSessionStatus = "idle" | "snapped" | "rejected";

export interface SnapPreviewState {
  readonly status: SnapSessionStatus;
  readonly moving: MovingPartInput | null;
  readonly isNewInstance: boolean;
  readonly previewPosition: WorldPosition | null;
  readonly previewOrientation: Quaternion | null;
  readonly activeCandidate: SnapCandidate | null;
  readonly rejection: SnapRejection | null;
  readonly searchResult: SnapSearchResult | null;
}

export interface SnapCommitOutcome {
  readonly committed: boolean;
  readonly result: SnapCommitResult | null;
  readonly rejection: SnapRejection | null;
}

export function createInitialSnapPreviewState(): SnapPreviewState {
  return {
    status: "idle",
    moving: null,
    isNewInstance: false,
    previewPosition: null,
    previewOrientation: null,
    activeCandidate: null,
    rejection: null,
    searchResult: null,
  };
}

/**
 * Evaluate snap matching for a part being dragged or placed, returning the next local preview state.
 * Never mutates `project` (D1) and never emits commands (I4).
 */
export function evaluateSnapPreview(params: {
  readonly moving: MovingPartInput;
  readonly isNewInstance: boolean;
  readonly project: Project | null | undefined;
  readonly options?: SnapSearchOptions;
}): SnapPreviewState {
  const searchResult = findSnapCandidates({
    moving: params.moving,
    project: params.project,
    options: params.options,
  });

  if (searchResult.best) {
    return {
      status: "snapped",
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      previewPosition: searchResult.best.alignedPose.position,
      previewOrientation: searchResult.best.alignedPose.orientation,
      activeCandidate: searchResult.best,
      rejection: null,
      searchResult,
    };
  }

  if (searchResult.primaryRejection) {
    return {
      status: "rejected",
      moving: params.moving,
      isNewInstance: params.isNewInstance,
      previewPosition: params.moving.position,
      previewOrientation: params.moving.orientation,
      activeCandidate: null,
      rejection: searchResult.primaryRejection,
      searchResult,
    };
  }

  return {
    status: "idle",
    moving: params.moving,
    isNewInstance: params.isNewInstance,
    previewPosition: params.moving.position,
    previewOrientation: params.moving.orientation,
    activeCandidate: null,
    rejection: null,
    searchResult,
  };
}

/**
 * Commit the current snap preview into one atomic `Publish` message when valid,
 * or refuse with the Korean rejection reason (emitting zero commands) when invalid.
 */
export function commitSnapPreview(params: {
  readonly state: SnapPreviewState;
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly jointOptions?: SnapJointOptions;
  readonly poseProvenance?: PoseProvenanceOptions;
  readonly moveConnectedAssembly?: boolean;
}): { readonly state: SnapPreviewState; readonly outcome: SnapCommitOutcome } {
  const reset = createInitialSnapPreviewState();
  const candidate = params.state.activeCandidate;
  const moving = params.state.moving;

  if (params.state.status !== "snapped" || !candidate || !moving) {
    return {
      state: reset,
      outcome: {
        committed: false,
        result: null,
        rejection: params.state.rejection,
      },
    };
  }

  const result: SnapCommitResult = params.state.isNewInstance
    ? buildSnapPlacePartCommand({
        candidate,
        project: params.project,
        partDef: moving.partDef,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        material: moving.material,
        parameters: moving.parameters,
        origin: params.origin,
        jointOptions: params.jointOptions,
        poseProvenance: params.poseProvenance,
      })
    : buildSnapMoveAndJoinCommand({
        candidate,
        project: params.project,
        commandId: params.commandId,
        baseRevision: params.baseRevision,
        origin: params.origin,
        moveConnectedAssembly: params.moveConnectedAssembly,
        jointOptions: params.jointOptions,
        poseProvenance: params.poseProvenance,
      });

  return {
    state: reset,
    outcome: {
      committed: true,
      result,
      rejection: null,
    },
  };
}

export interface SnapControllerOptions {
  readonly config?: Partial<SnapMatchConfig>;
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly onPublish?: (message: Publish) => void;
}

/**
 * Stateful, transport-agnostic controller for snap matching during library placement or drag
 * (shared by desktop mouse gizmo and XR hand/controller manipulation, XR-02c).
 */
export class SnapController {
  private currentState: SnapPreviewState;
  private config: SnapMatchConfig;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (message: Publish) => void;

  constructor(options: SnapControllerOptions = {}) {
    this.currentState = createInitialSnapPreviewState();
    this.config = { ...DEFAULT_SNAP_MATCH_CONFIG, ...options.config };
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("snap");
    this.onPublish = options.onPublish;
  }

  get state(): SnapPreviewState {
    return this.currentState;
  }

  get matchConfig(): SnapMatchConfig {
    return this.config;
  }

  updateConfig(patch: Partial<SnapMatchConfig>): SnapMatchConfig {
    this.config = { ...this.config, ...patch };
    return this.config;
  }

  evaluate(params: {
    readonly instanceId: string;
    readonly partDef: PartDef;
    readonly position: WorldPosition;
    readonly orientation: Quaternion;
    readonly isNewInstance: boolean;
    readonly project: Project | null | undefined;
    readonly parameters?: readonly ParamValue[];
    readonly material?: string | null;
    readonly options?: SnapSearchOptions;
  }): SnapPreviewState {
    const mergedOptions: SnapSearchOptions = {
      ...params.options,
      config: { ...this.config, ...params.options?.config },
    };
    this.currentState = evaluateSnapPreview({
      moving: {
        instanceId: params.instanceId,
        partDef: params.partDef,
        position: params.position,
        orientation: params.orientation,
        parameters: params.parameters,
        material: params.material,
      },
      isNewInstance: params.isNewInstance,
      project: params.project,
      options: mergedOptions,
    });
    return this.currentState;
  }

  commit(params: {
    readonly project: Project | null | undefined;
    readonly baseRevision: number;
    readonly jointOptions?: SnapJointOptions;
    readonly poseProvenance?: PoseProvenanceOptions;
    readonly moveConnectedAssembly?: boolean;
  }): SnapCommitOutcome {
    const { state, outcome } = commitSnapPreview({
      state: this.currentState,
      project: params.project,
      commandId: this.idGen.next("snap"),
      baseRevision: params.baseRevision,
      origin: this.origin,
      jointOptions: params.jointOptions,
      poseProvenance: params.poseProvenance,
      moveConnectedAssembly: params.moveConnectedAssembly,
    });
    this.currentState = state;
    if (outcome.committed && outcome.result) {
      this.onPublish?.(outcome.result.publish);
    }
    return outcome;
  }

  cancel(): SnapPreviewState {
    this.currentState = createInitialSnapPreviewState();
    return this.currentState;
  }
}
