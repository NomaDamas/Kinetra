import type {
  AddInstance,
  AddPartDef,
  Badge,
  Command,
  CommandBatch,
  EditCommand,
  Instance,
  MoveInstance,
  Origin,
  ParamValue,
  PartDef,
  Pose,
  Project,
  Publish,
  Quaternion,
  Request,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { IDENTITY_QUAT } from "../viewport/index.ts";
import { cleanQuat, cleanVec3 } from "./math.ts";

/**
 * Command and wire-message builders for workbench part placement, translate/rotate gizmo
 * operations, and undo/redo requests (`B-05b`).
 *
 * Protocol rules (`docs/architecture/client-adapter.md`, `kinetra_core/commands.py`, `history.py`):
 * - C1: Every edit leaves the client as a `Publish` message carrying a validated `Command`.
 * - C2 / I4: A multi-instance gizmo drag or library drop that also registers a `PartDef` is emitted
 *   as a single `CommandBatch` so undo reverses the entire user action in one step.
 * - V5: Every `Pose` carries explicit `badge` (`"declared"`) and non-placeholder `source`.
 * - Wire schema: Core represents both translation and rotation of an existing instance with
 *   `MoveInstance` (`{ type: "move_instance", id, pose }`) because `Pose` holds both `position`
 *   and `orientation`. `RotateInstance` is exposed as a semantic alias and builder over
 *   `MoveInstance` so callers can express rotation intent cleanly while remaining 100% compliant
 *   with `kinetra_core` JSON Schema (`extra="forbid"`).
 */

/**
 * Semantic alias for an orientation-updating `MoveInstance` command.
 * The core command union (`Command`) represents world pose updates (position + orientation)
 * with `type: "move_instance"`.
 */
export type RotateInstance = MoveInstance;

export interface PoseProvenanceOptions {
  readonly badge?: Badge;
  readonly source?: Source;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}

export const DEFAULT_GIZMO_SOURCE_REF =
  "Kinetra Studio workbench gizmo placement/transform (user interaction)" as const;

export function createDeclaredPoseSource(options: {
  readonly ref?: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
} = {}): Source {
  const source: Source = {
    ref: options.ref ?? DEFAULT_GIZMO_SOURCE_REF,
  };
  if (options.declaredBy !== undefined) {
    source.declared_by = options.declaredBy;
  }
  if (options.declaredAt !== undefined) {
    source.declared_at = options.declaredAt;
  }
  return source;
}

export function buildPose(
  position: WorldPosition,
  orientation: Quaternion = IDENTITY_QUAT,
  provenance: PoseProvenanceOptions = {},
): Pose {
  const badge: Badge = provenance.badge ?? "declared";
  const source: Source =
    provenance.source ??
    (badge === "declared"
      ? createDeclaredPoseSource({
          declaredBy: provenance.declaredBy,
          declaredAt: provenance.declaredAt,
        })
      : { ref: DEFAULT_GIZMO_SOURCE_REF });
  return {
    badge,
    source,
    position: cleanVec3(position),
    orientation: cleanQuat(orientation),
  };
}

/** Build a `move_instance` command updating position and/or orientation of one instance. */
export function buildMoveInstanceCommand(params: {
  readonly id: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly provenance?: PoseProvenanceOptions;
}): MoveInstance {
  return {
    type: "move_instance",
    id: params.id,
    pose: buildPose(params.position, params.orientation, params.provenance),
  };
}

/**
 * Build a rotation command (`RotateInstance` / wire `move_instance`) for one instance.
 * Preserves the given `position` (which may also move when rotating around an external pivot)
 * and writes the normalized unit quaternion `orientation`.
 */
export function buildRotateInstanceCommand(params: {
  readonly id: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly provenance?: PoseProvenanceOptions;
}): RotateInstance {
  return buildMoveInstanceCommand(params);
}

/** Build an `add_instance` command for placing a part instance at `pose`. */
export function buildAddInstanceCommand(params: {
  readonly id: string;
  readonly partId: string;
  readonly position: WorldPosition;
  readonly orientation?: Quaternion;
  readonly material?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly provenance?: PoseProvenanceOptions;
  readonly index?: number | null;
}): AddInstance {
  const instance: Instance = {
    id: params.id,
    part: params.partId,
    parameters: params.parameters ? [...params.parameters] : [],
    material: params.material ?? null,
    pose: buildPose(params.position, params.orientation ?? IDENTITY_QUAT, params.provenance),
  };
  if (params.index !== undefined) {
    return {
      type: "add_instance",
      instance,
      index: params.index,
    };
  }
  return {
    type: "add_instance",
    instance,
  };
}

/** Build an `add_part_def` command when dropping a catalog part not yet present in `project.design.parts`. */
export function buildAddPartDefCommand(part: PartDef, index?: number | null): AddPartDef {
  if (index !== undefined) {
    return { type: "add_part_def", part, index };
  }
  return { type: "add_part_def", part };
}

/**
 * Collapse 1 edit into that edit directly, or N > 1 edits into one atomic `CommandBatch`
 * so a single user drag/drop maps to exactly one history entry (`C-02b`).
 */
export function buildAtomicCommand(edits: readonly EditCommand[]): Command | null {
  if (edits.length === 0) return null;
  if (edits.length === 1) return edits[0]!;
  const batch: CommandBatch = {
    type: "batch",
    commands: [...edits],
  };
  return batch;
}

/**
 * Build the placement command for dropping a part from the library into `project`.
 * If `partDef` is supplied and not already in `project.design.parts`, emits a single
 * `CommandBatch([add_part_def, add_instance])` so undo removes both cleanly in one step.
 */
export function buildPlacePartCommand(params: {
  readonly project: Project | null | undefined;
  readonly instanceId: string;
  readonly partId: string;
  readonly partDef?: PartDef;
  readonly position: WorldPosition;
  readonly orientation?: Quaternion;
  readonly material?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly provenance?: PoseProvenanceOptions;
}): AddInstance | CommandBatch {
  const edits: EditCommand[] = [];
  const existingPartIds = new Set((params.project?.design?.parts ?? []).map((p) => p.id));
  if (params.partDef && !existingPartIds.has(params.partDef.id)) {
    edits.push(buildAddPartDefCommand(params.partDef));
  }
  edits.push(
    buildAddInstanceCommand({
      id: params.instanceId,
      partId: params.partId,
      position: params.position,
      orientation: params.orientation,
      material: params.material,
      parameters: params.parameters,
      provenance: params.provenance,
    }),
  );
  return edits.length === 1
    ? (edits[0] as AddInstance)
    : ({ type: "batch", commands: edits } satisfies CommandBatch);
}

/**
 * Wrap any `Command` into a wire `Publish` message (`C-05a`).
 */
export function buildPublishMessage(params: {
  readonly id: string;
  readonly baseRevision: number;
  readonly command: Command;
  readonly origin?: Origin;
}): Publish {
  return {
    type: "publish",
    id: params.id,
    base_revision: Math.max(0, Math.trunc(params.baseRevision)),
    command: params.command,
    origin: params.origin ?? "mouse",
  };
}

/** Build a wire `Request` message for `undo` or `redo` (`C-05a`). */
export function buildUndoRedoRequest(params: {
  readonly id: string;
  readonly action: "undo" | "redo";
  readonly origin?: Origin;
}): Request {
  return {
    type: "request",
    id: params.id,
    action: params.action,
    origin: params.origin ?? "mouse",
  };
}

export interface CommandIdGenerator {
  next(prefix?: string): string;
}

/**
 * Deterministic sequential command ID generator for tests and headless sessions.
 * Production callers may inject `crypto.randomUUID`.
 */
export function createSequentialCommandIdGenerator(prefix = "gizmo"): CommandIdGenerator {
  let seq = 0;
  return {
    next(customPrefix?: string): string {
      seq += 1;
      return `${customPrefix ?? prefix}-${seq}`;
    },
  };
}

const VALID_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

/**
 * Sanitize a part ID base into a `kinetra_core.conventions.ID_PATTERN` compliant prefix.
 */
function normalizeIdBase(raw: string): string {
  const lower = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (lower.length === 0) return "part";
  const prefixed = /^[a-z]/.test(lower) ? lower : `p-${lower}`;
  return prefixed.slice(0, 48);
}

/**
 * Generate the next deterministic unique instance ID matching `ID_PATTERN`
 * (`^[a-z][a-z0-9_-]{0,63}$`) for a newly placed library part.
 */
export function nextUniqueInstanceId(
  partId: string,
  project: Project | null | undefined,
  extraTakenIds: readonly string[] = [],
): string {
  const taken = new Set<string>(extraTakenIds);
  for (const inst of project?.design?.instances ?? []) {
    taken.add(inst.id);
  }
  const base = normalizeIdBase(partId);
  for (let idx = 1; idx < 10000; idx += 1) {
    const candidate = `${base}-${idx}`;
    if (VALID_ID_RE.test(candidate) && !taken.has(candidate)) {
      return candidate;
    }
  }
  return `${base}-${taken.size + 1}`;
}
