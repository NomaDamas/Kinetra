import type { Badge, Project, Publish, Request, Source } from "@kinetra/schemas";
import {
  planDeleteInstances,
  planDuplicateInstances,
  type DeleteInstancesResult,
  type DuplicateInstancesResult,
} from "../../assembly/ops.ts";
import { buildUndoRedoRequest, type PoseProvenanceOptions } from "../../gizmo/commands.ts";
import type { Vec3 } from "../../viewport/math.ts";
import {
  DEFAULT_XR_DUPLICATE_OFFSET_M,
  type XRActionInputSource,
} from "./contract.ts";

/**
 * Core Hub `Publish` & `Request` builders for XR Delete, Duplicate, and Undo/Redo (`XR-02d`, Issue #212).
 *
 * Guarantees (`docs/architecture/client-adapter.md` C1, C2, D1, V5):
 * - Every edit (`delete`, `duplicate`) delegates to canonical `@kinetra/studio` assembly planners
 *   (`planDeleteInstances`, `planDuplicateInstances`) and emits ONE atomic `Publish` with
 *   `origin: "xr"` so a single Core `undo` reverses the entire action cleanly.
 * - Delete always cleans up editable instance-bound assumptions (`remove_assumption`) and
 *   dangling joints (`remove_joint`) before removing instances (`remove_instance`).
 * - Duplicate preserves deterministic offset, unique `ID_PATTERN`-compliant IDs, internal
 *   joints, actuators, and V5 pose provenance (`badge: "declared"`, non-empty `source.ref`).
 * - Undo and redo emit protocol `Request` messages with `origin: "xr"` (`{ type: "request",
 *   id, action: "undo" | "redo", origin: "xr" }`).
 */

export const DEFAULT_XR_ACTION_SOURCE_REF =
  "Kinetra Studio XR action (delete/duplicate/undo)" as const;

export function createXrActionPoseProvenance(params: {
  readonly inputSource: XRActionInputSource;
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
    ref: `${DEFAULT_XR_ACTION_SOURCE_REF} [${params.inputSource}]`,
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

export interface BuildXrDeletePublishParams {
  readonly project: Project;
  readonly instanceIds: readonly string[];
  readonly commandId: string;
  readonly baseRevision: number;
  readonly explicitJointCleanup?: boolean;
  readonly cleanupBoundAssumptions?: boolean;
}

/**
 * Plan and build an atomic `origin: "xr"` `Publish` message deleting `instanceIds`
 * along with explicit dangling-joint cleanup (`remove_joint`) and editable bound
 * assumption cleanup (`remove_assumption`).
 */
export function buildXrDeletePublish(params: BuildXrDeletePublishParams): DeleteInstancesResult {
  return planDeleteInstances({
    project: params.project,
    instanceIds: params.instanceIds,
    explicitJointCleanup: params.explicitJointCleanup ?? true,
    cleanupBoundAssumptions: params.cleanupBoundAssumptions ?? true,
    commandId: params.commandId,
    baseRevision: params.baseRevision,
    origin: "xr",
  });
}

export interface BuildXrDuplicatePublishParams {
  readonly project: Project;
  readonly instanceIds: readonly string[];
  readonly commandId: string;
  readonly baseRevision: number;
  readonly offsetM?: Vec3;
  readonly idSuffix?: string;
  readonly preserveInternalJoints?: boolean;
  readonly preserveActuators?: boolean;
  readonly inputSource?: XRActionInputSource;
  readonly poseProvenance?: PoseProvenanceOptions;
}

/**
 * Plan and build an atomic `origin: "xr"` `Publish` message duplicating `instanceIds`
 * with deterministic offset, deterministic unique IDs, internal joint preservation,
 * and V5 pose provenance.
 */
export function buildXrDuplicatePublish(
  params: BuildXrDuplicatePublishParams,
): DuplicateInstancesResult {
  const provenance =
    params.poseProvenance ??
    createXrActionPoseProvenance({
      inputSource: params.inputSource ?? "wrist-menu",
    });

  return planDuplicateInstances({
    project: params.project,
    instanceIds: params.instanceIds,
    offsetM: params.offsetM ?? DEFAULT_XR_DUPLICATE_OFFSET_M,
    idSuffix: params.idSuffix ?? "copy",
    preserveInternalJoints: params.preserveInternalJoints ?? true,
    preserveActuators: params.preserveActuators ?? true,
    provenance,
    commandId: params.commandId,
    baseRevision: params.baseRevision,
    origin: "xr",
  });
}

/**
 * Build a Core Hub `Request` message for `undo` or `redo` originating from XR (`origin: "xr"`).
 */
export function buildXrHistoryRequest(params: {
  readonly id: string;
  readonly action: "undo" | "redo";
}): Request {
  return buildUndoRedoRequest({
    id: params.id,
    action: params.action,
    origin: "xr",
  });
}

/** Type guard verifying a `Publish` or `Request` carries `origin: "xr"`. */
export function isXrOriginMessage(message: Publish | Request): boolean {
  return message.origin === "xr";
}
