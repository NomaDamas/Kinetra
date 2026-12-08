import type {
  Badge,
  Command,
  EditCommand,
  MoveInstance,
  Publish,
  Source,
} from "@kinetra/schemas";
import {
  buildAtomicCommand,
  buildMoveInstanceCommand,
  buildPublishMessage,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import type { XRGrabInputKind, XRGrabMode, XRGrabPoseKinetra } from "./contract.ts";

/**
 * Core Hub command & `Publish` builders for WebXR grab/release (`XR-02a`, Issue #209).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, G4, V5):
 * - Every emitted `Publish` carries `origin: "xr"` and canonical Kinetra +Z-up SI poses.
 * - Single-instance release emits a single `move_instance` command.
 * - Multi-instance carried-assembly release emits ONE atomic `CommandBatch` of `move_instance`
 *   commands so a single Core `undo` reverses the entire grab in one step.
 * - Every `Pose` carries explicit V5 provenance (`badge: "declared"` and descriptive `source.ref`).
 */

export const DEFAULT_XR_GRAB_SOURCE_REF =
  "Kinetra Studio XR grab/release placement (user interaction)" as const;

export function createXrGrabPoseProvenance(params: {
  readonly inputKind: XRGrabInputKind;
  readonly mode: XRGrabMode;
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
    ref: `${DEFAULT_XR_GRAB_SOURCE_REF} [${params.inputKind}/${params.mode}]`,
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

/**
 * Build one atomic Core Hub `Command` (`move_instance` or `CommandBatch` of `move_instance`)
 * and wrap it in a `Publish` message with `origin: "xr"`.
 */
export function buildXrGrabReleasePublish(params: {
  readonly commandId: string;
  readonly baseRevision: number;
  readonly posesByInstanceId: Readonly<Record<string, XRGrabPoseKinetra>>;
  readonly orderedInstanceIds: readonly string[];
  readonly inputKind: XRGrabInputKind;
  readonly mode: XRGrabMode;
  readonly poseProvenance?: PoseProvenanceOptions;
}): {
  readonly command: Command;
  readonly publish: Publish;
  readonly movedInstanceIds: readonly string[];
} | null {
  const provenance =
    params.poseProvenance ??
    createXrGrabPoseProvenance({
      inputKind: params.inputKind,
      mode: params.mode,
    });

  const edits: EditCommand[] = [];
  const movedInstanceIds: string[] = [];

  for (const instanceId of params.orderedInstanceIds) {
    const pose = params.posesByInstanceId[instanceId];
    if (!pose) continue;
    const moveCmd: MoveInstance = buildMoveInstanceCommand({
      id: instanceId,
      position: pose.position,
      orientation: pose.orientation,
      provenance,
    });
    edits.push(moveCmd);
    movedInstanceIds.push(instanceId);
  }

  const command = buildAtomicCommand(edits);
  if (!command) return null;

  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: "xr",
  });

  return {
    command,
    publish,
    movedInstanceIds,
  };
}
