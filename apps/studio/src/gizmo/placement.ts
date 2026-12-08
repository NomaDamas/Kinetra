import type {
  AddInstance,
  CommandBatch,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  WorldPosition,
} from "@kinetra/schemas";
import {
  add3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  mergeAabb,
  multiplyQuat,
  normalizeQuat,
  orientedBoxWorldAabb,
  resolveParameterMap,
  rotateVec3ByQuat,
  screenPointToRay,
  WORLD_UP,
  type Aabb3,
  type CameraState,
  type Ray3,
  type Vec2,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";
import {
  buildPlacePartCommand,
  buildPublishMessage,
  nextUniqueInstanceId,
  type PoseProvenanceOptions,
} from "./commands.ts";
import {
  cleanQuat,
  cleanVec3,
  DEFAULT_SNAP_CONFIG,
  intersectRayPlane,
  snapGroundXY,
  type SnapConfig,
} from "./math.ts";

/**
 * Library drag-and-drop placement onto the workbench ground plane (`B-05b`).
 *
 * Rules:
 * - I4: Hovering/dragging a ghost from the library produces zero commands.
 * - C1: Dropping commits a single `Publish` (`add_instance` or `batch([add_part_def, add_instance])`).
 * - C-02c placement rule: A ground-dropped part rests with its lowest added shape vertex at `z = groundZM`
 *   (default `z = 0`) so it neither floats nor penetrates the ground plane.
 */

export interface LibraryPartPayload {
  readonly partId: string;
  readonly partName?: string;
  readonly partDef?: PartDef;
  readonly material?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly orientation?: Quaternion;
}

export interface PlacementGhostState {
  readonly payload: LibraryPartPayload;
  readonly instanceId: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly groundZM: number;
  readonly valid: boolean;
}

export interface PlacementCommitResult {
  readonly instanceId: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly command: AddInstance | CommandBatch;
  readonly publish: Publish;
}

const FALLBACK_HALF_HEIGHT_M = 0.08;

/**
 * Compute the local AABB of a `PartDef`'s added shape components rotated by `orientation`.
 * Used to seat newly dropped parts cleanly onto `z = groundZM` without ground overlap or floating.
 */
export function computePartBoundsAtOrientation(
  partDef: PartDef | undefined,
  orientation: Quaternion = IDENTITY_QUAT,
  instanceParameters?: readonly ParamValue[],
): Aabb3 {
  const q = normalizeQuat(orientation);
  const params = resolveParameterMap(partDef, instanceParameters);

  let bounds: Aabb3 | null = null;
  if (partDef?.shape) {
    for (const comp of partDef.shape.components) {
      if ((comp.operation ?? "add") !== "add") continue;
      const localCenter: Vec3 = {
        x: evaluateAxisExpr(comp.position.x, params),
        y: evaluateAxisExpr(comp.position.y, params),
        z: evaluateAxisExpr(comp.position.z, params),
      };
      const compQuat = normalizeQuat(comp.orientation ?? IDENTITY_QUAT);
      const worldCenter = rotateVec3ByQuat(localCenter, q);
      const worldOrientation = normalizeQuat(multiplyQuat(q, compQuat));

      const prim = comp.primitive;
      let compAabb: Aabb3;
      if (prim.kind === "box") {
        const hx = Math.max(1e-4, evaluateAxisExpr(prim.size_x, params)) * 0.5;
        const hy = Math.max(1e-4, evaluateAxisExpr(prim.size_y, params)) * 0.5;
        const hz = Math.max(1e-4, evaluateAxisExpr(prim.size_z, params)) * 0.5;
        compAabb = orientedBoxWorldAabb(worldCenter, { x: hx, y: hy, z: hz }, worldOrientation);
      } else if (prim.kind === "cylinder") {
        const radius = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
        const halfLen = Math.max(1e-4, evaluateAxisExpr(prim.length, params)) * 0.5;
        compAabb = orientedBoxWorldAabb(
          worldCenter,
          { x: radius, y: radius, z: halfLen },
          worldOrientation,
        );
      } else {
        const radius = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
        compAabb = {
          min: {
            x: worldCenter.x - radius,
            y: worldCenter.y - radius,
            z: worldCenter.z - radius,
          },
          max: {
            x: worldCenter.x + radius,
            y: worldCenter.y + radius,
            z: worldCenter.z + radius,
          },
        };
      }
      bounds = mergeAabb(bounds, compAabb);
    }
  }

  if (bounds) return bounds;

  return orientedBoxWorldAabb(
    { x: 0, y: 0, z: 0 },
    { x: FALLBACK_HALF_HEIGHT_M, y: FALLBACK_HALF_HEIGHT_M, z: FALLBACK_HALF_HEIGHT_M },
    q,
  );
}

/**
 * Compute the part-frame Z coordinate so the part's lowest point rests flush on `z = groundZM`.
 */
export function computeGroundSeatZ(
  partDef: PartDef | undefined,
  orientation: Quaternion = IDENTITY_QUAT,
  groundZM = 0,
  instanceParameters?: readonly ParamValue[],
): number {
  const bounds = computePartBoundsAtOrientation(partDef, orientation, instanceParameters);
  // lowestWorldZ = posZ + bounds.min.z === groundZM  =>  posZ = groundZM - bounds.min.z
  return cleanVec3({ x: 0, y: 0, z: groundZM - bounds.min.z }).z;
}

/**
 * Resolve a world ray against the ground plane `z = groundZM` and return the seated placement position.
 */
export function resolveGroundDropPositionFromRay(params: {
  readonly ray: Ray3;
  readonly partDef?: PartDef;
  readonly orientation?: Quaternion;
  readonly instanceParameters?: readonly ParamValue[];
  readonly groundZM?: number;
  readonly snap?: Pick<SnapConfig, "gridEnabled" | "gridStepM">;
}): WorldPosition | null {
  const groundZM = params.groundZM ?? 0;
  const hit = intersectRayPlane(params.ray, { x: 0, y: 0, z: groundZM }, WORLD_UP);
  if (!hit) return null;

  const orientation = cleanQuat(params.orientation ?? IDENTITY_QUAT);
  const seatedZ = computeGroundSeatZ(
    params.partDef,
    orientation,
    groundZM,
    params.instanceParameters,
  );
  const rawPos: WorldPosition = add3({ x: hit.point.x, y: hit.point.y, z: 0 }, { x: 0, y: 0, z: seatedZ });
  return snapGroundXY(rawPos, params.snap ?? DEFAULT_SNAP_CONFIG);
}

/**
 * Resolve a viewport screen point `(x, y)` onto the workbench ground plane `z = groundZM`
 * for library drag-and-drop placement.
 */
export function resolveGroundDropPositionFromScreen(params: {
  readonly screen: Vec2;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly partDef?: PartDef;
  readonly orientation?: Quaternion;
  readonly instanceParameters?: readonly ParamValue[];
  readonly groundZM?: number;
  readonly snap?: Pick<SnapConfig, "gridEnabled" | "gridStepM">;
}): WorldPosition | null {
  const ray = screenPointToRay(params.screen, params.camera, params.viewport);
  return resolveGroundDropPositionFromRay({
    ray,
    partDef: params.partDef,
    orientation: params.orientation,
    instanceParameters: params.instanceParameters,
    groundZM: params.groundZM,
    snap: params.snap,
  });
}

function resolvePartDefForPayload(
  payload: LibraryPartPayload,
  project: Project | null | undefined,
): PartDef | undefined {
  if (payload.partDef) return payload.partDef;
  return project?.design?.parts?.find((part) => part.id === payload.partId);
}

/** Begin dragging a part from the library into the viewport (ghost preview only; no command emitted). */
export function beginLibraryPlacement(params: {
  readonly payload: LibraryPartPayload;
  readonly project: Project | null | undefined;
  readonly screen?: Vec2;
  readonly camera?: CameraState;
  readonly viewport?: ViewportSize;
  readonly groundZM?: number;
  readonly snap?: Pick<SnapConfig, "gridEnabled" | "gridStepM">;
}): PlacementGhostState {
  const groundZM = params.groundZM ?? 0;
  const orientation = cleanQuat(params.payload.orientation ?? IDENTITY_QUAT);
  const partDef = resolvePartDefForPayload(params.payload, params.project);
  const instanceId = nextUniqueInstanceId(params.payload.partId, params.project);

  let position: WorldPosition | null = null;
  if (params.screen && params.camera && params.viewport) {
    position = resolveGroundDropPositionFromScreen({
      screen: params.screen,
      camera: params.camera,
      viewport: params.viewport,
      partDef,
      orientation,
      instanceParameters: params.payload.parameters,
      groundZM,
      snap: params.snap,
    });
  }

  const fallbackPos: WorldPosition = {
    x: 0,
    y: 0,
    z: computeGroundSeatZ(partDef, orientation, groundZM, params.payload.parameters),
  };

  return {
    payload: params.payload,
    instanceId,
    position: position ?? fallbackPos,
    orientation,
    groundZM,
    valid: position !== null || params.screen === undefined,
  };
}

/** Update the ghost preview position as the pointer moves across the viewport (still zero commands). */
export function updateLibraryPlacement(params: {
  readonly ghost: PlacementGhostState;
  readonly project: Project | null | undefined;
  readonly screen: Vec2;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly snap?: Pick<SnapConfig, "gridEnabled" | "gridStepM">;
}): PlacementGhostState {
  const partDef = resolvePartDefForPayload(params.ghost.payload, params.project);
  const nextPos = resolveGroundDropPositionFromScreen({
    screen: params.screen,
    camera: params.camera,
    viewport: params.viewport,
    partDef,
    orientation: params.ghost.orientation,
    instanceParameters: params.ghost.payload.parameters,
    groundZM: params.ghost.groundZM,
    snap: params.snap,
  });

  if (!nextPos) {
    return {
      ...params.ghost,
      valid: false,
    };
  }

  return {
    ...params.ghost,
    position: nextPos,
    valid: true,
  };
}

/**
 * Commit a library drop into one `Publish` message (`add_instance` or `batch([add_part_def, add_instance])`).
 * Returns `null` if the ghost is not on a valid drop location.
 */
export function commitLibraryPlacement(params: {
  readonly ghost: PlacementGhostState;
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly provenance?: PoseProvenanceOptions;
}): PlacementCommitResult | null {
  if (!params.ghost.valid) return null;

  const command = buildPlacePartCommand({
    project: params.project,
    instanceId: params.ghost.instanceId,
    partId: params.ghost.payload.partId,
    partDef: params.ghost.payload.partDef,
    position: params.ghost.position,
    orientation: params.ghost.orientation,
    material: params.ghost.payload.material,
    parameters: params.ghost.payload.parameters,
    provenance: params.provenance,
  });

  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  return {
    instanceId: params.ghost.instanceId,
    position: params.ghost.position,
    orientation: params.ghost.orientation,
    command,
    publish,
  };
}
