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
  buildPublishMessage,
  buildRotateInstanceCommand,
  type PoseProvenanceOptions,
} from "../../gizmo/commands.ts";
import type { XRGrabInputKind } from "../grab/contract.ts";
import type { XRRotateMode, XRRotatePoseKinetra } from "./contract.ts";

/**
 * Core Hub command & `Publish` builders for WebXR rotation (`XR-02b`, Issue #210).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, G4, V5):
 * - Every emitted `Publish` carries `origin: "xr"` and canonical Kinetra +Z-up SI poses.
 * - Single-instance rotation emits a single `move_instance` command (`RotateInstance` alias).
 * - Multi-instance connected-assembly rotation emits ONE atomic `CommandBatch` of `move_instance`
 *   commands so a single Core `undo` reverses the entire rotation gesture in one step.
 * - Every `Pose` carries explicit V5 provenance (`badge: "declared"` and descriptive `source.ref`).
 */

export const DEFAULT_XR_ROTATE_SOURCE_REF =
  "Kinetra Studio XR rotation (user interaction)" as const;

export function createXrRotatePoseProvenance(params: {
  readonly mode: XRRotateMode;
  readonly inputKind: XRGrabInputKind;
  readonly angleSnapped: boolean;
  readonly snapStepDeg: number | null;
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
  const snapTag =
    params.angleSnapped && params.snapStepDeg !== null
      ? `snap=${params.snapStepDeg}deg`
      : "free";
  const source: Source = {
    ref: `${DEFAULT_XR_ROTATE_SOURCE_REF} [${params.mode}/${params.inputKind}/${snapTag}]`,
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
export function buildXrRotatePublish(params: {
  readonly commandId: string;
  readonly baseRevision: number;
  readonly posesByInstanceId: Readonly<Record<string, XRRotatePoseKinetra>>;
  readonly orderedInstanceIds: readonly string[];
  readonly mode: XRRotateMode;
  readonly inputKind: XRGrabInputKind;
  readonly angleSnapped: boolean;
  readonly snapStepDeg: number | null;
  readonly poseProvenance?: PoseProvenanceOptions;
}): {
  readonly command: Command;
  readonly publish: Publish;
  readonly movedInstanceIds: readonly string[];
} | null {
  const provenance =
    params.poseProvenance ??
    createXrRotatePoseProvenance({
      mode: params.mode,
      inputKind: params.inputKind,
      angleSnapped: params.angleSnapped,
      snapStepDeg: params.snapStepDeg,
    });

  const edits: EditCommand[] = [];
  const movedInstanceIds: string[] = [];

  for (const instanceId of params.orderedInstanceIds) {
    const pose = params.posesByInstanceId[instanceId];
    if (!pose) continue;
    const moveCmd: MoveInstance = buildRotateInstanceCommand({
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
