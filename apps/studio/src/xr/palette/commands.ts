import type {
  AddInstance,
  AddMaterialDef,
  AddPartDef,
  Badge,
  Command,
  CommandBatch,
  EditCommand,
  Material,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import {
  buildAddInstanceCommand,
  buildAddPartDefCommand,
  buildAtomicCommand,
  buildPublishMessage,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import {
  buildSnapPlacePartCommand,
  type SnapCommitResult,
  type SnapJointOptions,
} from "../../snap/commands.ts";
import type { SnapCandidate } from "../../snap/matcher.ts";
import type { XRGrabInputKind } from "../grab/contract.ts";

/**
 * Core Hub command & `Publish` builders for XR Library Palette grab-to-place (`XR-03a`, Issue #214).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, D1, G4, V5):
 * - Every emitted `Publish` carries `origin: "xr"` and canonical Kinetra +Z-up SI coordinates.
 * - Free-space placement emits ONE atomic `Command` (`add_instance` or `CommandBatch` containing
 *   missing `add_material_def` / `add_part_def` + `add_instance`), so one `undo` reverses the
 *   entire pull-from-palette action cleanly.
 * - Snapped placement reuses canonical `buildSnapPlacePartCommand` (`origin: "xr"`) and prepends
 *   `add_material_def` when a material-backed part references a catalog material not yet present
 *   in `project.design.materials`.
 * - Every newly placed `Pose` carries explicit V5 provenance (`badge: "declared"` for manual XR
 *   drop or `badge: "sim"` for closed-form snap alignment).
 */

export const DEFAULT_XR_PALETTE_SOURCE_REF =
  "Kinetra Studio XR library palette grab-to-place (user interaction)" as const;

export function createXrPalettePoseProvenance(params: {
  readonly inputKind: XRGrabInputKind;
  readonly badge?: Badge;
  readonly source?: Source;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}): PoseProvenanceOptions {
  if (params.source) {
    return {
      badge: params.badge ?? "declared",
      source: params.source,
    };
  }
  const source: Source = {
    ref: `${DEFAULT_XR_PALETTE_SOURCE_REF} [${params.inputKind}]`,
  };
  if (params.declaredBy !== undefined) {
    source.declared_by = params.declaredBy;
  }
  if (params.declaredAt !== undefined) {
    source.declared_at = params.declaredAt;
  }
  return {
    badge: params.badge ?? "declared",
    source,
  };
}

export interface BuildXrPalettePlacePartParams {
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly instanceId: string;
  readonly partDef: PartDef;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly material?: Material | null;
  readonly materialId?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly inputKind: XRGrabInputKind;
  readonly poseProvenance?: PoseProvenanceOptions;
}

export interface BuildXrPalettePlacePartResult {
  readonly command: AddInstance | CommandBatch;
  readonly publish: Publish;
  readonly addedPartDef: boolean;
  readonly addedMaterialDef: boolean;
}

/**
 * Build one atomic Core Hub `Command` (`add_instance` or `CommandBatch`) and `Publish` message
 * (`origin: "xr"`) for placing a part pulled off the XR library palette into free space or onto
 * the ground plane.
 */
export function buildXrPalettePlacePartPublish(
  params: BuildXrPalettePlacePartParams,
): BuildXrPalettePlacePartResult {
  const edits: EditCommand[] = [];
  const existingMaterialIds = new Set((params.project?.design?.materials ?? []).map((m) => m.id));
  const existingPartIds = new Set((params.project?.design?.parts ?? []).map((p) => p.id));

  let addedMaterialDef = false;
  if (params.material && !existingMaterialIds.has(params.material.id)) {
    const addMat: AddMaterialDef = {
      type: "add_material_def",
      material: params.material,
    };
    edits.push(addMat);
    addedMaterialDef = true;
  }

  let addedPartDef = false;
  if (!existingPartIds.has(params.partDef.id)) {
    const addPart: AddPartDef = buildAddPartDefCommand(params.partDef);
    edits.push(addPart);
    addedPartDef = true;
  }

  const provenance =
    params.poseProvenance ??
    createXrPalettePoseProvenance({
      inputKind: params.inputKind,
    });

  const resolvedMaterialId = params.material?.id ?? params.materialId ?? null;
  const addInst: AddInstance = buildAddInstanceCommand({
    id: params.instanceId,
    partId: params.partDef.id,
    position: params.position,
    orientation: params.orientation,
    material: resolvedMaterialId,
    parameters: params.parameters,
    provenance,
  });
  edits.push(addInst);

  const command = buildAtomicCommand(edits) as AddInstance | CommandBatch;
  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: "xr",
  });

  return {
    command,
    publish,
    addedPartDef,
    addedMaterialDef,
  };
}

export interface BuildXrPaletteSnapPlaceParams {
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly candidate: SnapCandidate;
  readonly partDef: PartDef;
  readonly material?: Material | null;
  readonly materialId?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly jointOptions?: SnapJointOptions;
  readonly poseProvenance?: PoseProvenanceOptions;
}

/**
 * Build one atomic Core Hub `CommandBatch` and `Publish` (`origin: "xr"`) to snap a newly grabbed
 * palette part directly onto an existing scene snap point:
 *   `[add_material_def?, add_part_def?, add_instance (aligned pose), add_joint]`.
 */
export function buildXrPaletteSnapPlacePublish(
  params: BuildXrPaletteSnapPlaceParams,
): SnapCommitResult {
  const resolvedMaterialId = params.material?.id ?? params.materialId ?? null;
  const snapCommit = buildSnapPlacePartCommand({
    candidate: params.candidate,
    project: params.project,
    partDef: params.partDef,
    commandId: params.commandId,
    baseRevision: params.baseRevision,
    material: resolvedMaterialId,
    parameters: params.parameters,
    origin: "xr",
    jointOptions: params.jointOptions,
    poseProvenance: params.poseProvenance,
  });

  const existingMaterialIds = new Set((params.project?.design?.materials ?? []).map((m) => m.id));
  if (!params.material || existingMaterialIds.has(params.material.id)) {
    return snapCommit;
  }

  const addMat: AddMaterialDef = {
    type: "add_material_def",
    material: params.material,
  };
  const command: CommandBatch = {
    type: "batch",
    commands: [addMat, ...snapCommit.command.commands],
  };
  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: "xr",
  });

  return {
    ...snapCommit,
    command,
    publish,
  };
}

/** Ensure any externally constructed palette placement command is wrapped with `origin: "xr"`. */
export function wrapXrPalettePublish(params: {
  readonly commandId: string;
  readonly baseRevision: number;
  readonly command: Command;
}): Publish {
  return buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command: params.command,
    origin: "xr",
  });
}
