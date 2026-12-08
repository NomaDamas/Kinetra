import type { MoveInstance, Publish, Quaternion, WorldPosition } from "@kinetra/schemas";
import { aabbCenter, clamp, type Aabb3, type Vec3 } from "../../viewport/math.ts";
import { computeSceneBounds } from "../../viewport/picking.ts";
import type {
  SharedSceneSnapshot,
  XRPoseTransform,
  XRVector3Tuple,
} from "../contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import {
  DEFAULT_WORKBENCH_CONSTRAINTS,
  WORKBENCH_VIEW_ONLY_NOTICE,
  type WorkbenchConstraints,
  type WorkbenchInteractionState,
  type WorkbenchRayYUp,
  type WorkbenchRayZUp,
  type WorkbenchScaleMode,
  type WorkbenchStageScene,
  type WorkbenchState,
  type WorkbenchTransform,
} from "./contract.ts";
import {
  buildWorkbenchMatrixYUp,
  clampWorkbenchTransform,
  computeErgonomicTabletopScale,
  computeRecenteredTransform,
  createWorkbenchMoveInstanceCommand,
  extractYawFromYUpQuat,
  formatWorkbenchScaleLabel,
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  normalizeYawRad,
  projectSharedSceneToWorkbenchStage,
  quatFromYawYUp,
  rotateYUpVecByYaw,
  scaleTransformAroundStagePivot,
  stageDeltaYUpToKinetraDelta,
  stagePointToProjectYUp,
  stagePointYUpToKinetra,
  stagePoseYUpToKinetra,
  stageRayYUpToKinetraRay,
  stepScaleStop,
} from "./math.ts";

/**
 * XR Workbench Scale & Relocation Controller (`XR-01d`, Issue #207).
 *
 * Manages the view-only client stage transform for an XR session:
 * - Instant switching between tabletop scale (`tabletop`, e.g. 1:4 or auto-fitted to arm's reach)
 *   and 1:1 real-world scale (`real-world`, `scale = 1.0`).
 * - Continuous / stepped scale adjustment from 1:50 (`0.02x`, large vehicles/rockets) up to
 *   10:1 (`10x`, tiny bolts & linkages) while keeping the pivot point stationary.
 * - Workbench relocation via single-hand drag (translation + optional horizontal yaw),
 *   two-hand grab (simultaneous translation, yaw rotation, and pinch-scale), and viewer-relative
 *   recenter.
 * - Strict view-only guarantee: NEVER mutates `Project` SI dimensions, poses, or physics.
 *   All stage-space edits convert back to canonical Kinetra +Z-up SI metres before producing
 *   Core Hub `Command` messages.
 */

export interface XRWorkbenchControllerOptions {
  readonly initialMode?: WorkbenchScaleMode;
  readonly initialTransform?: Partial<WorkbenchTransform>;
  readonly initialBoundsZUp?: Aabb3 | null;
  readonly initialViewerPoseYUp?: XRPoseTransform | null;
  readonly constraints?: Partial<WorkbenchConstraints>;
  /** Optional `SharedSceneAdapter` from `XR-01a` to auto-track canonical bounds and project scenes. */
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly onStateChange?: (state: WorkbenchState) => void;
}

export interface WorkbenchModeSwitchOptions {
  /** Viewer pose in XR stage +Y-up space; when `recenter` is true, places the workbench in front of the viewer. */
  readonly viewerPoseYUp?: XRPoseTransform | null;
  /** Keep this stage point stationary during the scale change (ignored when `recenter` is true). */
  readonly pivotStageYUp?: XRVector3Tuple | null;
  /** Recompute an ergonomic viewer-relative placement when switching modes (default `false`). */
  readonly recenter?: boolean;
  /** Override canonical scene bounds used for tabletop auto-fit / real-world standoff. */
  readonly boundsZUp?: Aabb3 | null;
}

export interface WorkbenchRecenterOptions {
  readonly mode?: WorkbenchScaleMode;
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly boundsZUp?: Aabb3 | null;
  /** When true in `tabletop` mode, recompute the ergonomic auto-fit scale from scene bounds. */
  readonly fitScale?: boolean;
}

const REAL_WORLD_SCALE_TOL = 1e-3;

const IDLE_INTERACTION: WorkbenchInteractionState = Object.freeze({
  kind: "idle",
  startTransform: null,
  primaryStartPoseYUp: null,
  secondaryStartPoseYUp: null,
  followHandYaw: false,
});

function clonePose(pose: XRPoseTransform): XRPoseTransform {
  return {
    position: { ...pose.position },
    orientation: { ...pose.orientation },
  };
}

function isRealWorldScaleValue(scale: number): boolean {
  return Math.abs(scale - 1.0) <= REAL_WORLD_SCALE_TOL;
}

function resolveSnapshotBounds(snapshot: SharedSceneSnapshot | null | undefined): Aabb3 | null {
  if (!snapshot || snapshot.nodes.length === 0) return null;
  return computeSceneBounds(snapshot.nodes.map((node) => node.pickable));
}

export class XRWorkbenchController {
  readonly constraints: WorkbenchConstraints;

  private readonly listeners = new Set<(state: WorkbenchState) => void>();
  private readonly onStateChange?: (state: WorkbenchState) => void;
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly unsubscribeSharedScene: (() => void) | null;
  private readonly initialTransform: WorkbenchTransform;
  private readonly initialMode: WorkbenchScaleMode;

  private state: WorkbenchState;

  constructor(options: XRWorkbenchControllerOptions = {}) {
    this.constraints = Object.freeze({
      ...DEFAULT_WORKBENCH_CONSTRAINTS,
      ...options.constraints,
    });
    this.onStateChange = options.onStateChange;
    this.sharedScene = options.sharedScene ?? null;

    const initialBoundsZUp =
      options.initialBoundsZUp ?? resolveSnapshotBounds(this.sharedScene?.snapshot);
    const mode: WorkbenchScaleMode = options.initialMode ?? "tabletop";
    this.initialMode = mode;

    const baseTransform = computeRecenteredTransform({
      mode,
      viewerPoseYUp: options.initialViewerPoseYUp ?? null,
      boundsZUp: initialBoundsZUp,
      constraints: this.constraints,
    });

    const resolvedTransform = clampWorkbenchTransform(
      {
        positionYUp: options.initialTransform?.positionYUp ?? baseTransform.positionYUp,
        yawRad: options.initialTransform?.yawRad ?? baseTransform.yawRad,
        scale:
          options.initialTransform?.scale ??
          (mode === "real-world" ? 1.0 : baseTransform.scale),
      },
      this.constraints,
    );

    this.initialTransform = resolvedTransform;

    const savedTabletopTransform =
      mode === "tabletop"
        ? resolvedTransform
        : computeRecenteredTransform({
            mode: "tabletop",
            viewerPoseYUp: options.initialViewerPoseYUp ?? null,
            boundsZUp: initialBoundsZUp,
            constraints: this.constraints,
          });

    this.state = this.buildState({
      mode,
      transform: resolvedTransform,
      savedTabletopTransform,
      lastKnownBoundsZUp: initialBoundsZUp,
      interaction: IDLE_INTERACTION,
      revision: 0,
    });

    this.unsubscribeSharedScene = this.sharedScene
      ? this.sharedScene.subscribe((snapshot) => {
          const nextBounds = resolveSnapshotBounds(snapshot);
          if (nextBounds !== this.state.lastKnownBoundsZUp) {
            this.commitState({
              ...this.state,
              lastKnownBoundsZUp: nextBounds,
              revision: this.state.revision + 1,
            });
          }
        })
      : null;
  }

  get currentState(): WorkbenchState {
    return this.state;
  }

  subscribe(listener: (state: WorkbenchState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Update cached canonical Project +Z-up scene bounds (used for ergonomic fit/recenter). */
  setSceneBounds(boundsZUp: Aabb3 | null): WorkbenchState {
    return this.commitState({
      ...this.state,
      lastKnownBoundsZUp: boundsZUp,
      revision: this.state.revision + 1,
    });
  }

  /**
   * Switch between `"tabletop"` and `"real-world"` (1:1) scale modes without modifying
   * Project SI coordinates or physics.
   */
  setMode(
    mode: WorkbenchScaleMode,
    options: WorkbenchModeSwitchOptions = {},
  ): WorkbenchState {
    const boundsZUp = options.boundsZUp !== undefined ? options.boundsZUp : this.state.lastKnownBoundsZUp;
    const savedTabletop =
      this.state.mode === "tabletop" && !isRealWorldScaleValue(this.state.transform.scale)
        ? this.state.transform
        : this.state.savedTabletopTransform;

    if (mode === "real-world") {
      const nextTransform = options.recenter
        ? computeRecenteredTransform({
            mode: "real-world",
            viewerPoseYUp: options.viewerPoseYUp ?? null,
            boundsZUp,
            constraints: this.constraints,
          })
        : this.scaleToRealWorldPreservingFloor(options.pivotStageYUp ?? null, boundsZUp);

      return this.commitState({
        mode: "real-world",
        transform: nextTransform,
        savedTabletopTransform: savedTabletop,
        lastKnownBoundsZUp: boundsZUp,
        interaction: IDLE_INTERACTION,
        revision: this.state.revision + 1,
      });
    }

    // Switching to tabletop mode
    const nextTransform = options.recenter
      ? computeRecenteredTransform({
          mode: "tabletop",
          viewerPoseYUp: options.viewerPoseYUp ?? null,
          boundsZUp,
          preferredScale: savedTabletop.scale,
          constraints: this.constraints,
        })
      : options.pivotStageYUp
        ? scaleTransformAroundStagePivot(
            this.state.transform,
            savedTabletop.scale,
            options.pivotStageYUp,
            this.constraints,
          )
        : clampWorkbenchTransform(savedTabletop, this.constraints);

    return this.commitState({
      mode: "tabletop",
      transform: nextTransform,
      savedTabletopTransform: nextTransform,
      lastKnownBoundsZUp: boundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Toggle between `"tabletop"` and `"real-world"` (1:1) scale. */
  toggleMode(options: WorkbenchModeSwitchOptions = {}): WorkbenchState {
    const nextMode: WorkbenchScaleMode = this.state.mode === "real-world" ? "tabletop" : "real-world";
    return this.setMode(nextMode, options);
  }

  /**
   * Set an arbitrary uniform view scale (clamped to `[minScale, maxScale]`), keeping either the
   * caller's `pivotStageYUp` or the current assembly center stationary in stage space.
   */
  setScale(
    scale: number,
    options?: { readonly pivotStageYUp?: XRVector3Tuple | null },
  ): WorkbenchState {
    const pivot = options?.pivotStageYUp ?? this.currentStageAnchorYUp();
    const nextTransform = scaleTransformAroundStagePivot(
      this.state.transform,
      scale,
      pivot,
      this.constraints,
    );
    const isRealWorld = isRealWorldScaleValue(nextTransform.scale);
    const nextMode: WorkbenchScaleMode = isRealWorld ? "real-world" : "tabletop";
    const savedTabletop = isRealWorld ? this.state.savedTabletopTransform : nextTransform;

    return this.commitState({
      mode: nextMode,
      transform: nextTransform,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Step up (`+1`) or down (`-1`) along the discrete ergonomic scale stops. */
  stepScale(
    direction: 1 | -1,
    options?: { readonly pivotStageYUp?: XRVector3Tuple | null },
  ): WorkbenchState {
    const nextScale = stepScaleStop(
      this.state.transform.scale,
      direction,
      undefined,
      this.constraints,
    );
    return this.setScale(nextScale, options);
  }

  /**
   * Automatically scale and position the workbench in tabletop mode so the entire assembly
   * spans an ergonomic arm-reach tabletop width (`tabletopTargetSpanM`), whether the project
   * is a multi-metre rover or a tiny centimetre bracket.
   */
  fitTabletopToScene(
    boundsZUp?: Aabb3 | null,
    viewerPoseYUp?: XRPoseTransform | null,
  ): WorkbenchState {
    const resolvedBounds = boundsZUp !== undefined ? boundsZUp : this.state.lastKnownBoundsZUp;
    const fitScale = computeErgonomicTabletopScale(resolvedBounds, this.constraints);
    const nextTransform = computeRecenteredTransform({
      mode: "tabletop",
      viewerPoseYUp: viewerPoseYUp ?? null,
      boundsZUp: resolvedBounds,
      preferredScale: fitScale,
      constraints: this.constraints,
    });

    return this.commitState({
      mode: "tabletop",
      transform: nextTransform,
      savedTabletopTransform: nextTransform,
      lastKnownBoundsZUp: resolvedBounds,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Recenter the workbench ergonomically in front of the viewer's horizontal gaze. */
  recenter(options: WorkbenchRecenterOptions = {}): WorkbenchState {
    const mode = options.mode ?? this.state.mode;
    const boundsZUp =
      options.boundsZUp !== undefined ? options.boundsZUp : this.state.lastKnownBoundsZUp;
    const preferredScale =
      mode === "real-world"
        ? 1.0
        : options.fitScale
          ? computeErgonomicTabletopScale(boundsZUp, this.constraints)
          : this.state.mode === "tabletop"
            ? this.state.transform.scale
            : this.state.savedTabletopTransform.scale;

    const nextTransform = computeRecenteredTransform({
      mode,
      viewerPoseYUp: options.viewerPoseYUp ?? null,
      boundsZUp,
      preferredScale,
      constraints: this.constraints,
    });

    const savedTabletop =
      mode === "tabletop" ? nextTransform : this.state.savedTabletopTransform;

    return this.commitState({
      mode,
      transform: nextTransform,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: boundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Translate the workbench in XR stage space (`+Y` up, metres). */
  translateByStageDelta(deltaYUp: XRVector3Tuple): WorkbenchState {
    const nextTransform = clampWorkbenchTransform(
      {
        ...this.state.transform,
        positionYUp: {
          x: this.state.transform.positionYUp.x + deltaYUp.x,
          y: this.state.transform.positionYUp.y + deltaYUp.y,
          z: this.state.transform.positionYUp.z + deltaYUp.z,
        },
      },
      this.constraints,
    );
    return this.applyRelocatedTransform(nextTransform, IDLE_INTERACTION);
  }

  /**
   * Rotate the workbench horizontally around `+Y` by `deltaYawRad`, pivoting around
   * `pivotStageYUp` (or the current assembly center when omitted).
   */
  rotateYawBy(deltaYawRad: number, pivotStageYUp?: XRVector3Tuple | null): WorkbenchState {
    const pivot = pivotStageYUp ?? this.currentStageAnchorYUp();
    const pivotProjectYUp = stagePointToProjectYUp(pivot, this.state.transform);
    const nextYaw = normalizeYawRad(this.state.transform.yawRad + deltaYawRad);
    const rotated = rotateYUpVecByYaw(
      {
        x: pivotProjectYUp.x * this.state.transform.scale,
        y: pivotProjectYUp.y * this.state.transform.scale,
        z: pivotProjectYUp.z * this.state.transform.scale,
      },
      nextYaw,
    );
    const nextTransform = clampWorkbenchTransform(
      {
        positionYUp: {
          x: pivot.x - rotated.x,
          y: pivot.y - rotated.y,
          z: pivot.z - rotated.z,
        },
        yawRad: nextYaw,
        scale: this.state.transform.scale,
      },
      this.constraints,
    );
    return this.applyRelocatedTransform(nextTransform, IDLE_INTERACTION);
  }

  /** Directly apply a clamped transform. */
  setTransform(
    transform: WorkbenchTransform,
    modeOverride?: WorkbenchScaleMode,
  ): WorkbenchState {
    const clamped = clampWorkbenchTransform(transform, this.constraints);
    const mode =
      modeOverride ?? (isRealWorldScaleValue(clamped.scale) ? "real-world" : "tabletop");
    const savedTabletop = mode === "tabletop" ? clamped : this.state.savedTabletopTransform;

    return this.commitState({
      mode,
      transform: clamped,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Reset back to the controller's initial transform and mode. */
  reset(): WorkbenchState {
    const savedTabletop =
      this.initialMode === "tabletop"
        ? this.initialTransform
        : this.state.savedTabletopTransform;
    return this.commitState({
      mode: this.initialMode,
      transform: this.initialTransform,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /**
   * Begin a single-hand workbench drag relocation ("작업대를 끌어 옮기기").
   * Set `followHandYaw: true` to also spin the table horizontally as the wrist turns.
   */
  beginDrag(
    handPoseYUp: XRPoseTransform,
    options?: { readonly followHandYaw?: boolean },
  ): WorkbenchState {
    const interaction: WorkbenchInteractionState = {
      kind: "single-hand-drag",
      startTransform: this.state.transform,
      primaryStartPoseYUp: clonePose(handPoseYUp),
      secondaryStartPoseYUp: null,
      followHandYaw: options?.followHandYaw ?? false,
    };
    return this.commitState({
      ...this.state,
      interaction,
      revision: this.state.revision + 1,
    });
  }

  /** Update an active single-hand workbench drag from the current hand/controller stage pose. */
  updateDrag(handPoseYUp: XRPoseTransform): WorkbenchState {
    const { interaction } = this.state;
    if (
      interaction.kind !== "single-hand-drag" ||
      !interaction.startTransform ||
      !interaction.primaryStartPoseYUp
    ) {
      return this.state;
    }

    const startT = interaction.startTransform;
    const startHand = interaction.primaryStartPoseYUp;
    const anchorProjectYUp = stagePointToProjectYUp(startHand.position, startT);

    const deltaYaw = interaction.followHandYaw
      ? normalizeYawRad(
          extractYawFromYUpQuat(handPoseYUp.orientation) -
            extractYawFromYUpQuat(startHand.orientation),
        )
      : 0;
    const nextYaw = normalizeYawRad(startT.yawRad + deltaYaw);

    const rotatedScaled = rotateYUpVecByYaw(
      {
        x: anchorProjectYUp.x * startT.scale,
        y: anchorProjectYUp.y * startT.scale,
        z: anchorProjectYUp.z * startT.scale,
      },
      nextYaw,
    );

    const nextTransform = clampWorkbenchTransform(
      {
        positionYUp: {
          x: handPoseYUp.position.x - rotatedScaled.x,
          y: handPoseYUp.position.y - rotatedScaled.y,
          z: handPoseYUp.position.z - rotatedScaled.z,
        },
        yawRad: nextYaw,
        scale: startT.scale,
      },
      this.constraints,
    );

    return this.applyRelocatedTransform(nextTransform, interaction);
  }

  /** Commit an active single-hand drag relocation. */
  endDrag(): WorkbenchState {
    if (this.state.interaction.kind !== "single-hand-drag") {
      return this.state;
    }
    return this.commitState({
      ...this.state,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /**
   * Begin a two-hand workbench grab (simultaneous relocate + horizontal yaw rotation + pinch scale).
   * Drift-free: every `updateTwoHandGrab` computes analytically from the initial grab poses.
   */
  beginTwoHandGrab(
    primaryPoseYUp: XRPoseTransform,
    secondaryPoseYUp: XRPoseTransform,
  ): WorkbenchState {
    const interaction: WorkbenchInteractionState = {
      kind: "two-hand-grab",
      startTransform: this.state.transform,
      primaryStartPoseYUp: clonePose(primaryPoseYUp),
      secondaryStartPoseYUp: clonePose(secondaryPoseYUp),
      followHandYaw: true,
    };
    return this.commitState({
      ...this.state,
      interaction,
      revision: this.state.revision + 1,
    });
  }

  /** Update an active two-hand workbench grab (relocate + yaw + uniform pinch scale). */
  updateTwoHandGrab(
    primaryPoseYUp: XRPoseTransform,
    secondaryPoseYUp: XRPoseTransform,
  ): WorkbenchState {
    const { interaction } = this.state;
    if (
      interaction.kind !== "two-hand-grab" ||
      !interaction.startTransform ||
      !interaction.primaryStartPoseYUp ||
      !interaction.secondaryStartPoseYUp
    ) {
      return this.state;
    }

    const startT = interaction.startTransform;
    const p1Start = interaction.primaryStartPoseYUp.position;
    const p2Start = interaction.secondaryStartPoseYUp.position;
    const p1Now = primaryPoseYUp.position;
    const p2Now = secondaryPoseYUp.position;

    const midStart: XRVector3Tuple = {
      x: (p1Start.x + p2Start.x) * 0.5,
      y: (p1Start.y + p2Start.y) * 0.5,
      z: (p1Start.z + p2Start.z) * 0.5,
    };
    const midNow: XRVector3Tuple = {
      x: (p1Now.x + p2Now.x) * 0.5,
      y: (p1Now.y + p2Now.y) * 0.5,
      z: (p1Now.z + p2Now.z) * 0.5,
    };

    const startSpan = Math.hypot(
      p2Start.x - p1Start.x,
      p2Start.y - p1Start.y,
      p2Start.z - p1Start.z,
    );
    const nowSpan = Math.hypot(
      p2Now.x - p1Now.x,
      p2Now.y - p1Now.y,
      p2Now.z - p1Now.z,
    );

    const minSpan = this.constraints.minTwoHandSpanM;
    const nextScale =
      startSpan >= minSpan && nowSpan >= minSpan
        ? clamp(
            startT.scale * (nowSpan / startSpan),
            this.constraints.minScale,
            this.constraints.maxScale,
          )
        : startT.scale;

    const startDx = p2Start.x - p1Start.x;
    const startDz = p2Start.z - p1Start.z;
    const nowDx = p2Now.x - p1Now.x;
    const nowDz = p2Now.z - p1Now.z;
    const startHorizSpan = Math.hypot(startDx, startDz);
    const nowHorizSpan = Math.hypot(nowDx, nowDz);

    const deltaYaw =
      startHorizSpan >= minSpan && nowHorizSpan >= minSpan
        ? normalizeYawRad(Math.atan2(nowDx, nowDz) - Math.atan2(startDx, startDz))
        : 0;
    const nextYaw = normalizeYawRad(startT.yawRad + deltaYaw);

    const anchorProjectYUp = stagePointToProjectYUp(midStart, startT);
    const rotatedScaled = rotateYUpVecByYaw(
      {
        x: anchorProjectYUp.x * nextScale,
        y: anchorProjectYUp.y * nextScale,
        z: anchorProjectYUp.z * nextScale,
      },
      nextYaw,
    );

    const nextTransform = clampWorkbenchTransform(
      {
        positionYUp: {
          x: midNow.x - rotatedScaled.x,
          y: midNow.y - rotatedScaled.y,
          z: midNow.z - rotatedScaled.z,
        },
        yawRad: nextYaw,
        scale: nextScale,
      },
      this.constraints,
    );

    const nextMode: WorkbenchScaleMode = isRealWorldScaleValue(nextTransform.scale)
      ? "real-world"
      : "tabletop";
    const savedTabletop =
      nextMode === "tabletop" ? nextTransform : this.state.savedTabletopTransform;

    return this.commitState({
      mode: nextMode,
      transform: nextTransform,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction,
      revision: this.state.revision + 1,
    });
  }

  /** Commit an active two-hand workbench grab. */
  endTwoHandGrab(): WorkbenchState {
    if (this.state.interaction.kind !== "two-hand-grab") {
      return this.state;
    }
    return this.commitState({
      ...this.state,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Cancel any in-flight drag or two-hand grab and restore the pre-interaction transform. */
  cancelInteraction(): WorkbenchState {
    const { interaction } = this.state;
    if (interaction.kind === "idle" || !interaction.startTransform) {
      return this.state;
    }
    const restored = interaction.startTransform;
    const restoredMode: WorkbenchScaleMode = isRealWorldScaleValue(restored.scale)
      ? "real-world"
      : "tabletop";
    const savedTabletop =
      restoredMode === "tabletop" ? restored : this.state.savedTabletopTransform;

    return this.commitState({
      mode: restoredMode,
      transform: restored,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction: IDLE_INTERACTION,
      revision: this.state.revision + 1,
    });
  }

  /** Project a `SharedSceneSnapshot` through the current view-only workbench transform. */
  projectScene(snapshot: SharedSceneSnapshot): WorkbenchStageScene {
    return projectSharedSceneToWorkbenchStage(snapshot, this.state.transform, this.state.mode);
  }

  /** Project the bound `SharedSceneAdapter`'s current snapshot (or `null` if unbound). */
  projectBoundScene(): WorkbenchStageScene | null {
    if (!this.sharedScene) return null;
    return this.projectScene(this.sharedScene.snapshot);
  }

  /** Convert a canonical Kinetra +Z-up pose (SI m) to XR stage +Y-up space. */
  kinetraPoseToStage(position: WorldPosition, orientation: Quaternion): XRPoseTransform {
    return kinetraPoseToStageYUp(position, orientation, this.state.transform);
  }

  /** Convert an XR stage +Y-up pose back to canonical Kinetra +Z-up SI metres & quaternion. */
  stagePoseToKinetra(stagePoseYUp: XRPoseTransform): {
    readonly position: WorldPosition;
    readonly orientation: Quaternion;
  } {
    return stagePoseYUpToKinetra(stagePoseYUp, this.state.transform);
  }

  /** Convert an XR stage +Y-up point back to canonical Kinetra +Z-up SI metres. */
  stagePointToKinetra(stagePointYUp: XRVector3Tuple): WorldPosition {
    return stagePointYUpToKinetra(stagePointYUp, this.state.transform);
  }

  /** Convert an XR stage +Y-up ray into a canonical Kinetra +Z-up ray for picking/snapping. */
  stageRayToKinetraRay(stageRayYUp: WorkbenchRayYUp): WorkbenchRayZUp {
    return stageRayYUpToKinetraRay(stageRayYUp, this.state.transform);
  }

  /** Convert an XR stage translation delta into canonical Kinetra +Z-up SI metres. */
  stageDeltaToKinetraDelta(stageDeltaYUp: XRVector3Tuple): Vec3 {
    return stageDeltaYUpToKinetraDelta(stageDeltaYUp, this.state.transform);
  }

  /**
   * Build a canonical Core Hub `move_instance` command from a stage-space target pose.
   * Ensures part edits performed at any tabletop/magnified scale emit exact SI coordinates.
   */
  buildMoveInstanceCommand(instanceId: string, stagePoseYUp: XRPoseTransform): MoveInstance {
    return createWorkbenchMoveInstanceCommand({
      instanceId,
      stagePoseYUp,
      transform: this.state.transform,
    });
  }

  /**
   * Publish a stage-space part move through the bound `SharedSceneAdapter` (`origin: "xr"`).
   * Throws if no `SharedSceneAdapter` was provided to the controller.
   */
  publishStageMoveInstance(
    instanceId: string,
    stagePoseYUp: XRPoseTransform,
    commandId?: string,
  ): Publish {
    if (!this.sharedScene) {
      throw new Error("XRWorkbenchController에 SharedSceneAdapter가 연결되어 있지 않습니다");
    }
    const command = this.buildMoveInstanceCommand(instanceId, stagePoseYUp);
    return this.sharedScene.publishXrCommand(command, commandId);
  }

  dispose(): void {
    this.unsubscribeSharedScene?.();
    this.listeners.clear();
  }

  private currentStageAnchorYUp(): XRVector3Tuple {
    const bounds = this.state.lastKnownBoundsZUp;
    if (!bounds) {
      return this.state.transform.positionYUp;
    }
    const center = aabbCenter(bounds);
    return kinetraPointToStageYUp(center, this.state.transform);
  }

  private scaleToRealWorldPreservingFloor(
    pivotStageYUp: XRVector3Tuple | null,
    boundsZUp: Aabb3 | null,
  ): WorkbenchTransform {
    if (pivotStageYUp) {
      return scaleTransformAroundStagePivot(
        this.state.transform,
        1.0,
        pivotStageYUp,
        this.constraints,
      );
    }

    // Anchor horizontally at current assembly center in stage XZ, and rest bottom on floor y = 0.
    const anchorZUp: WorldPosition = boundsZUp
      ? {
          x: (boundsZUp.min.x + boundsZUp.max.x) * 0.5,
          y: (boundsZUp.min.y + boundsZUp.max.y) * 0.5,
          z: boundsZUp.min.z,
        }
      : { x: 0, y: 0, z: 0 };

    const anchorStageNow = kinetraPointToStageYUp(anchorZUp, this.state.transform);
    const targetStageFloor: XRVector3Tuple = {
      x: anchorStageNow.x,
      y: 0,
      z: anchorStageNow.z,
    };

    const anchorProjectYUp = stagePointToProjectYUp(anchorStageNow, this.state.transform);
    const rotatedAtOneToOne = rotateYUpVecByYaw(anchorProjectYUp, this.state.transform.yawRad);

    return clampWorkbenchTransform(
      {
        positionYUp: {
          x: targetStageFloor.x - rotatedAtOneToOne.x,
          y: targetStageFloor.y - rotatedAtOneToOne.y,
          z: targetStageFloor.z - rotatedAtOneToOne.z,
        },
        yawRad: this.state.transform.yawRad,
        scale: 1.0,
      },
      this.constraints,
    );
  }

  private applyRelocatedTransform(
    nextTransform: WorkbenchTransform,
    interaction: WorkbenchInteractionState,
  ): WorkbenchState {
    const savedTabletop =
      this.state.mode === "tabletop" ? nextTransform : this.state.savedTabletopTransform;
    return this.commitState({
      mode: this.state.mode,
      transform: nextTransform,
      savedTabletopTransform: savedTabletop,
      lastKnownBoundsZUp: this.state.lastKnownBoundsZUp,
      interaction,
      revision: this.state.revision + 1,
    });
  }

  private buildState(params: {
    readonly mode: WorkbenchScaleMode;
    readonly transform: WorkbenchTransform;
    readonly savedTabletopTransform: WorkbenchTransform;
    readonly lastKnownBoundsZUp: Aabb3 | null;
    readonly interaction: WorkbenchInteractionState;
    readonly revision: number;
  }): WorkbenchState {
    return {
      mode: params.mode,
      transform: params.transform,
      rootMatrixYUp: buildWorkbenchMatrixYUp(params.transform),
      rootOrientationYUp: quatFromYawYUp(params.transform.yawRad),
      savedTabletopTransform: params.savedTabletopTransform,
      lastKnownBoundsZUp: params.lastKnownBoundsZUp,
      interaction: params.interaction,
      scaleLabel: formatWorkbenchScaleLabel(params.transform.scale),
      isRealWorldScale: isRealWorldScaleValue(params.transform.scale),
      viewOnlyNotice: WORKBENCH_VIEW_ONLY_NOTICE,
      revision: params.revision,
    };
  }

  private commitState(params: {
    readonly mode: WorkbenchScaleMode;
    readonly transform: WorkbenchTransform;
    readonly savedTabletopTransform: WorkbenchTransform;
    readonly lastKnownBoundsZUp: Aabb3 | null;
    readonly interaction: WorkbenchInteractionState;
    readonly revision: number;
  }): WorkbenchState {
    const next = this.buildState(params);
    this.state = next;
    this.onStateChange?.(next);
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}
