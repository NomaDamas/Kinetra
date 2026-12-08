import type {
  AxisExpr,
  Instance,
  ParamValue,
  PartDef,
  Project,
  Quaternion,
  ShapeComponent,
  WorldPosition,
} from "@kinetra/schemas";
import {
  aabbCenter,
  aabbCorners,
  aabbFromPoints,
  add3,
  IDENTITY_QUAT,
  intersectRayAabb,
  intersectRayCylinder,
  intersectRayOrientedBox,
  intersectRaySphere,
  mergeAabb,
  multiplyQuat,
  normalizeQuat,
  orientedBoxWorldAabb,
  rotateVec3ByQuat,
  type Aabb3,
  type Ray3,
  type Vec2,
  type Vec3,
} from "./math.ts";
import {
  projectWorldToScreen,
  screenPointToRay,
  type CameraState,
  type ViewportSize,
} from "./camera.ts";

/**
 * Project scene extraction + deterministic raycast & box picking for workbench instances.
 *
 * Resolves `Project.design.instances` and `PartDef.shape` recipes in right-handed +Z up
 * SI metres (`docs/architecture/client-adapter.md` G3/G4), never mutating the Project (D1).
 */

export type ResolvedPrimitive =
  | {
      readonly kind: "box";
      readonly sizeX: number;
      readonly sizeY: number;
      readonly sizeZ: number;
    }
  | {
      readonly kind: "cylinder";
      readonly radius: number;
      readonly length: number;
    }
  | {
      readonly kind: "sphere";
      readonly radius: number;
    };

export interface ResolvedShapeVolume {
  readonly componentId: string;
  readonly primitive: ResolvedPrimitive;
  readonly worldCenter: Vec3;
  readonly worldOrientation: Quaternion;
  readonly worldAabb: Aabb3;
}

export interface PickableInstance {
  readonly id: string;
  readonly partId: string;
  readonly partName: string;
  readonly materialId: string | null;
  readonly role: PartDef["role"] | null;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly volumes: readonly ResolvedShapeVolume[];
  readonly bounds: Aabb3;
  readonly hasMissingDefinition: boolean;
}

export interface RaycastHit {
  readonly instanceId: string;
  readonly partId: string;
  readonly distanceM: number;
  readonly point: Vec3;
}

export interface ScreenBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

/** Fallback proxy half-extent [m] when a part has no shape recipe or a missing definition. */
const PLACEHOLDER_HALF_EXTENT_M = 0.08;

export function resolveParameterMap(
  part: PartDef | undefined,
  instanceParams: readonly ParamValue[] | undefined,
): Readonly<Record<string, number>> {
  const values: Record<string, number> = {};
  if (part?.parameters) {
    for (const def of part.parameters) {
      values[def.name] = def.default.value;
    }
  }
  if (instanceParams) {
    for (const override of instanceParams) {
      values[override.name] = override.value;
    }
  }
  return values;
}

export function evaluateAxisExpr(
  expr: AxisExpr,
  params: Readonly<Record<string, number>>,
): number {
  let result = expr.offset;
  if (expr.terms) {
    for (const term of expr.terms) {
      const value = params[term.param] ?? 0;
      result += term.factor * value;
    }
  }
  return result;
}

function resolveComponentVolume(
  comp: ShapeComponent,
  params: Readonly<Record<string, number>>,
  instancePos: WorldPosition,
  instanceOrientation: Quaternion,
): ResolvedShapeVolume {
  const localCenter: Vec3 = {
    x: evaluateAxisExpr(comp.position.x, params),
    y: evaluateAxisExpr(comp.position.y, params),
    z: evaluateAxisExpr(comp.position.z, params),
  };
  const compQuat = normalizeQuat(comp.orientation ?? IDENTITY_QUAT);
  const worldOrientation = normalizeQuat(multiplyQuat(instanceOrientation, compQuat));
  const worldCenter = add3(rotateVec3ByQuat(localCenter, instanceOrientation), instancePos);

  const prim = comp.primitive;
  if (prim.kind === "box") {
    const sizeX = Math.max(1e-4, evaluateAxisExpr(prim.size_x, params));
    const sizeY = Math.max(1e-4, evaluateAxisExpr(prim.size_y, params));
    const sizeZ = Math.max(1e-4, evaluateAxisExpr(prim.size_z, params));
    return {
      componentId: comp.id,
      primitive: { kind: "box", sizeX, sizeY, sizeZ },
      worldCenter,
      worldOrientation,
      worldAabb: orientedBoxWorldAabb(
        worldCenter,
        { x: sizeX * 0.5, y: sizeY * 0.5, z: sizeZ * 0.5 },
        worldOrientation,
      ),
    };
  }

  if (prim.kind === "cylinder") {
    const radius = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
    const length = Math.max(1e-4, evaluateAxisExpr(prim.length, params));
    return {
      componentId: comp.id,
      primitive: { kind: "cylinder", radius, length },
      worldCenter,
      worldOrientation,
      worldAabb: orientedBoxWorldAabb(
        worldCenter,
        { x: radius, y: radius, z: length * 0.5 },
        worldOrientation,
      ),
    };
  }

  const radius = Math.max(1e-4, evaluateAxisExpr(prim.radius, params));
  return {
    componentId: comp.id,
    primitive: { kind: "sphere", radius },
    worldCenter,
    worldOrientation,
    worldAabb: {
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
    },
  };
}

/**
 * Extract pickable, render-ready instance bounds and shape primitives from a read-only `Project`.
 */
export function buildPickableInstances(project: Project | null | undefined): readonly PickableInstance[] {
  const instances = project?.design?.instances;
  if (!instances || instances.length === 0) return [];

  const partMap = new Map<string, PartDef>();
  for (const part of project?.design?.parts ?? []) {
    partMap.set(part.id, part);
  }

  return instances.map((inst: Instance): PickableInstance => {
    const part = partMap.get(inst.part);
    const orientation = normalizeQuat(inst.pose.orientation);
    const position = inst.pose.position;
    const params = resolveParameterMap(part, inst.parameters);

    const volumes: ResolvedShapeVolume[] = [];
    if (part?.shape) {
      for (const comp of part.shape.components) {
        if ((comp.operation ?? "add") !== "add") continue;
        volumes.push(resolveComponentVolume(comp, params, position, orientation));
      }
    }

    let bounds: Aabb3 | null = null;
    for (const vol of volumes) {
      bounds = mergeAabb(bounds, vol.worldAabb);
    }

    if (!bounds) {
      const half = PLACEHOLDER_HALF_EXTENT_M;
      bounds = orientedBoxWorldAabb(
        position,
        { x: half, y: half, z: half },
        orientation,
      );
    }

    return {
      id: inst.id,
      partId: inst.part,
      partName: part?.name ?? inst.part,
      materialId: inst.material ?? null,
      role: part?.role ?? null,
      position,
      orientation,
      volumes,
      bounds,
      hasMissingDefinition: part === undefined,
    };
  });
}

/** Compute the combined world bounding box of the given pickables (or null when empty). */
export function computeSceneBounds(pickables: readonly PickableInstance[]): Aabb3 | null {
  let acc: Aabb3 | null = null;
  for (const item of pickables) {
    acc = mergeAabb(acc, item.bounds);
  }
  return acc;
}

function intersectRayVolume(ray: Ray3, vol: ResolvedShapeVolume): number | null {
  if (intersectRayAabb(ray, vol.worldAabb) === null) return null;
  const p = vol.primitive;
  if (p.kind === "box") {
    return intersectRayOrientedBox(
      ray,
      vol.worldCenter,
      { x: p.sizeX * 0.5, y: p.sizeY * 0.5, z: p.sizeZ * 0.5 },
      vol.worldOrientation,
    );
  }
  if (p.kind === "cylinder") {
    return intersectRayCylinder(
      ray,
      vol.worldCenter,
      p.radius,
      p.length,
      vol.worldOrientation,
    );
  }
  return intersectRaySphere(ray, vol.worldCenter, p.radius);
}

/**
 * Raycast against all pickable instances, returning hits sorted by ascending distance
 * (with deterministic id tie-breaking).
 */
export function raycastInstances(
  ray: Ray3,
  pickables: readonly PickableInstance[],
): readonly RaycastHit[] {
  const hits: RaycastHit[] = [];

  for (const inst of pickables) {
    if (intersectRayAabb(ray, inst.bounds) === null) continue;

    let bestT: number | null = null;
    if (inst.volumes.length > 0) {
      for (const vol of inst.volumes) {
        const t = intersectRayVolume(ray, vol);
        if (t !== null && (bestT === null || t < bestT)) {
          bestT = t;
        }
      }
    } else {
      bestT = intersectRayAabb(ray, inst.bounds);
    }

    if (bestT !== null) {
      hits.push({
        instanceId: inst.id,
        partId: inst.partId,
        distanceM: bestT,
        point: {
          x: ray.origin.x + ray.direction.x * bestT,
          y: ray.origin.y + ray.direction.y * bestT,
          z: ray.origin.z + ray.direction.z * bestT,
        },
      });
    }
  }

  hits.sort((a, b) => {
    const diff = a.distanceM - b.distanceM;
    if (Math.abs(diff) > 1e-9) return diff;
    return a.instanceId.localeCompare(b.instanceId);
  });
  return hits;
}

/** Raycast from a viewport pixel point `(screen.x, screen.y)` and return the closest hit. */
export function pickInstanceAtScreenPoint(
  screen: Vec2,
  camera: CameraState,
  viewport: ViewportSize,
  pickables: readonly PickableInstance[],
): RaycastHit | null {
  const ray = screenPointToRay(screen, camera, viewport);
  const hits = raycastInstances(ray, pickables);
  return hits[0] ?? null;
}

/**
 * Marquee / box selection in screen space.
 *
 * - `mode: "crossing"` (default): selects any instance whose projected 2D bounding box
 *   intersects the marquee rectangle (or whose projected center is inside it).
 * - `mode: "contained"`: selects only instances whose projected bounding corners all lie
 *   inside the marquee rectangle.
 *
 * Returns instance IDs in deterministic scene order.
 */
export function pickInstancesInScreenBox(
  box: ScreenBox,
  camera: CameraState,
  viewport: ViewportSize,
  pickables: readonly PickableInstance[],
  mode: "crossing" | "contained" = "crossing",
): readonly string[] {
  const minX = Math.min(box.x0, box.x1);
  const maxX = Math.max(box.x0, box.x1);
  const minY = Math.min(box.y0, box.y1);
  const maxY = Math.max(box.y0, box.y1);

  const selected: string[] = [];

  for (const inst of pickables) {
    const corners = aabbCorners(inst.bounds);
    const projectedCorners = corners.map((c) => projectWorldToScreen(c, camera, viewport));
    const visibleCorners = projectedCorners.filter((p) => p.visible);
    if (visibleCorners.length === 0) continue;

    if (mode === "contained") {
      if (visibleCorners.length !== corners.length) continue;
      const allInside = visibleCorners.every(
        (p) => p.x >= minX && p.x <= maxX && p.y >= minY && p.y <= maxY,
      );
      if (allInside) {
        selected.push(inst.id);
      }
      continue;
    }

    const centerProj = projectWorldToScreen(aabbCenter(inst.bounds), camera, viewport);
    if (
      centerProj.visible &&
      centerProj.x >= minX &&
      centerProj.x <= maxX &&
      centerProj.y >= minY &&
      centerProj.y <= maxY
    ) {
      selected.push(inst.id);
      continue;
    }

    let projMinX = Number.POSITIVE_INFINITY;
    let projMinY = Number.POSITIVE_INFINITY;
    let projMaxX = Number.NEGATIVE_INFINITY;
    let projMaxY = Number.NEGATIVE_INFINITY;
    for (const p of visibleCorners) {
      if (p.x < projMinX) projMinX = p.x;
      if (p.y < projMinY) projMinY = p.y;
      if (p.x > projMaxX) projMaxX = p.x;
      if (p.y > projMaxY) projMaxY = p.y;
    }
    const intersects =
      projMaxX >= minX && projMinX <= maxX && projMaxY >= minY && projMinY <= maxY;
    if (intersects) {
      selected.push(inst.id);
    }
  }

  return selected;
}

/**
 * Compute world AABB of the selected instances (returns null if none match).
 */
export function boundsForInstanceIds(
  ids: readonly string[],
  pickables: readonly PickableInstance[],
): Aabb3 | null {
  if (ids.length === 0) return null;
  const idSet = new Set(ids);
  const corners: Vec3[] = [];
  for (const item of pickables) {
    if (!idSet.has(item.id)) continue;
    corners.push(item.bounds.min, item.bounds.max);
  }
  return aabbFromPoints(corners);
}
