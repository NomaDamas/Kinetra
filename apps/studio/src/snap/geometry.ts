import type { Instance, ParamValue, PartDef, Quaternion, WorldPosition } from "@kinetra/schemas";
import {
  add3,
  cross3,
  dot3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  resolveParameterMap,
  rotateVec3ByQuat,
  scale3,
  sub3,
  type Vec3,
} from "../viewport/index.ts";

/**
 * Pure TypeScript convex-body separation and ground-clearance checks mirroring
 * `packages/core/src/kinetra_core/convex.py` and `validator.py` (`_body_findings`).
 *
 * Used during snap matching (`B-04b`) so a candidate snap pose that causes part-part
 * interpenetration or ground penetration (`z < groundZM`) is rejected immediately on the
 * client with a clear Korean reason before emitting a `Command`.
 */

export interface ConvexBody {
  readonly kind: "box" | "cylinder" | "sphere";
  readonly center: Vec3;
  readonly axes: readonly [Vec3, Vec3, Vec3];
  /**
   * Half-extents [m]:
   * - box: `(sizeX/2, sizeY/2, sizeZ/2)`
   * - cylinder: `(radius, radius, length/2)` with cylinder axis along `axes[2]`
   * - sphere: `(radius, radius, radius)`
   */
  readonly half: Vec3;
  readonly boundingRadius: number;
}

const FIBONACCI_COUNT = 256;
const FIBONACCI_DIRECTIONS: readonly Vec3[] = (() => {
  const dirs: Vec3[] = [];
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < FIBONACCI_COUNT; i += 1) {
    const z = 1 - (2 * (i + 0.5)) / FIBONACCI_COUNT;
    const r = Math.sqrt(Math.max(0, 1 - z * z));
    const theta = i * goldenAngle;
    dirs.push({ x: r * Math.cos(theta), y: r * Math.sin(theta), z });
  }
  return dirs;
})();

function unitOrNull(v: Vec3): Vec3 | null {
  const len = length3(v);
  if (!Number.isFinite(len) || len < 1e-12) return null;
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

/** Support function `h(n) = max_{x in body} dot(n, x)` for a unit direction `n`. */
export function bodySupport(body: ConvexBody, n: Vec3): number {
  const c = dot3(body.center, n);
  if (body.kind === "box") {
    return (
      c +
      body.half.x * Math.abs(dot3(body.axes[0], n)) +
      body.half.y * Math.abs(dot3(body.axes[1], n)) +
      body.half.z * Math.abs(dot3(body.axes[2], n))
    );
  }
  if (body.kind === "cylinder") {
    const axis = body.axes[2];
    const axial = dot3(axis, n);
    const radial = sub3(n, scale3(axis, axial));
    return c + body.half.z * Math.abs(axial) + body.half.x * length3(radial);
  }
  return c + body.half.x;
}

function nearestPointOnBody(body: ConvexBody, p: Vec3): Vec3 {
  const d = sub3(p, body.center);
  if (body.kind === "box") {
    const tx = Math.max(-body.half.x, Math.min(body.half.x, dot3(d, body.axes[0])));
    const ty = Math.max(-body.half.y, Math.min(body.half.y, dot3(d, body.axes[1])));
    const tz = Math.max(-body.half.z, Math.min(body.half.z, dot3(d, body.axes[2])));
    return add3(
      body.center,
      add3(
        scale3(body.axes[0], tx),
        add3(scale3(body.axes[1], ty), scale3(body.axes[2], tz)),
      ),
    );
  }
  if (body.kind === "cylinder") {
    const axis = body.axes[2];
    const t = Math.max(-body.half.z, Math.min(body.half.z, dot3(d, axis)));
    let radial = sub3(d, scale3(axis, dot3(d, axis)));
    const rn = length3(radial);
    if (rn > body.half.x && rn > 1e-12) {
      radial = scale3(radial, body.half.x / rn);
    }
    return add3(add3(body.center, scale3(axis, t)), radial);
  }
  const u = unitOrNull(d);
  if (!u) return body.center;
  const dist = Math.min(body.half.x, length3(d));
  return add3(body.center, scale3(u, dist));
}

function ownDirections(body: ConvexBody): readonly Vec3[] {
  if (body.kind === "sphere") return [];
  return body.axes;
}

function candidateSeparatingDirections(a: ConvexBody, b: ConvexBody): Vec3[] {
  const dirs: Vec3[] = [];
  const ownA = ownDirections(a);
  const ownB = ownDirections(b);
  for (const dir of ownA) dirs.push(dir);
  for (const dir of ownB) dirs.push(dir);

  for (const ax of ownA) {
    for (const bx of ownB) {
      const c = unitOrNull(cross3(ax, bx));
      if (c) dirs.push(c);
    }
  }

  const centerLine = unitOrNull(sub3(b.center, a.center));
  if (centerLine) dirs.push(centerLine);

  if (a.kind === "sphere" && b.kind !== "sphere") {
    const u = unitOrNull(sub3(a.center, nearestPointOnBody(b, a.center)));
    if (u) dirs.push(u);
  }
  if (b.kind === "sphere" && a.kind !== "sphere") {
    const u = unitOrNull(sub3(b.center, nearestPointOnBody(a, b.center)));
    if (u) dirs.push(u);
  }

  for (const [cyl, other] of [
    [a, b],
    [b, a],
  ] as const) {
    if (cyl.kind === "cylinder") {
      const axis = cyl.axes[2];
      const d = sub3(other.center, cyl.center);
      const perp = unitOrNull(sub3(d, scale3(axis, dot3(d, axis))));
      if (perp) dirs.push(perp);
    }
  }

  return dirs;
}

/**
 * Return `true` if a separating plane proves the interiors of `a` and `b` do not overlap
 * beyond `toleranceM` (flush touching counts as separated, matching `kinetra_core.convex.separated`).
 */
export function areBodiesSeparated(a: ConvexBody, b: ConvexBody, toleranceM: number): boolean {
  const centerDist = length3(sub3(b.center, a.center));
  if (centerDist > a.boundingRadius + b.boundingRadius + toleranceM) {
    return true;
  }

  const candidates = candidateSeparatingDirections(a, b);
  for (const n of candidates) {
    const negN: Vec3 = { x: -n.x, y: -n.y, z: -n.z };
    if (bodySupport(a, n) + bodySupport(b, negN) <= toleranceM) return true;
    if (bodySupport(a, negN) + bodySupport(b, n) <= toleranceM) return true;
  }

  for (const n of FIBONACCI_DIRECTIONS) {
    const negN: Vec3 = { x: -n.x, y: -n.y, z: -n.z };
    if (bodySupport(a, n) + bodySupport(b, negN) <= toleranceM) return true;
    if (bodySupport(a, negN) + bodySupport(b, n) <= toleranceM) return true;
  }

  return false;
}

/**
 * Resolve all added collision primitives of `partDef` at world `(position, orientation)`.
 * Mirrors `kinetra_core.validator._instance_bodies`.
 */
export function buildPartWorldBodies(params: {
  readonly partDef: PartDef | undefined;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly instanceParameters?: readonly ParamValue[];
}): readonly ConvexBody[] {
  const { partDef } = params;
  if (!partDef?.shape) return [];

  const values = resolveParameterMap(partDef, params.instanceParameters);
  const instQ = normalizeQuat(params.orientation);
  const bodies: ConvexBody[] = [];

  for (const comp of partDef.shape.components) {
    if ((comp.operation ?? "add") !== "add") continue;
    const localCenter: Vec3 = {
      x: evaluateAxisExpr(comp.position.x, values),
      y: evaluateAxisExpr(comp.position.y, values),
      z: evaluateAxisExpr(comp.position.z, values),
    };
    const compQ = normalizeQuat(comp.orientation ?? IDENTITY_QUAT);
    const worldCenter = add3(rotateVec3ByQuat(localCenter, instQ), params.position);
    const worldQ = normalizeQuat(multiplyQuat(instQ, compQ));

    const axes: readonly [Vec3, Vec3, Vec3] = [
      normalize3(rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, worldQ)),
      normalize3(rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, worldQ)),
      normalize3(rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, worldQ)),
    ];

    const prim = comp.primitive;
    if (prim.kind === "box") {
      const hx = Math.max(1e-5, evaluateAxisExpr(prim.size_x, values) * 0.5);
      const hy = Math.max(1e-5, evaluateAxisExpr(prim.size_y, values) * 0.5);
      const hz = Math.max(1e-5, evaluateAxisExpr(prim.size_z, values) * 0.5);
      bodies.push({
        kind: "box",
        center: worldCenter,
        axes,
        half: { x: hx, y: hy, z: hz },
        boundingRadius: Math.hypot(hx, hy, hz),
      });
    } else if (prim.kind === "cylinder") {
      const radius = Math.max(1e-5, evaluateAxisExpr(prim.radius, values));
      const halfLen = Math.max(1e-5, evaluateAxisExpr(prim.length, values) * 0.5);
      bodies.push({
        kind: "cylinder",
        center: worldCenter,
        axes,
        half: { x: radius, y: radius, z: halfLen },
        boundingRadius: Math.hypot(radius, halfLen),
      });
    } else {
      const radius = Math.max(1e-5, evaluateAxisExpr(prim.radius, values));
      bodies.push({
        kind: "sphere",
        center: worldCenter,
        axes,
        half: { x: radius, y: radius, z: radius },
        boundingRadius: radius,
      });
    }
  }

  return bodies;
}

/** Build world collision bodies for an existing `Instance` (optionally with an overridden pose). */
export function buildInstanceWorldBodies(
  partDef: PartDef | undefined,
  instance: Instance,
  poseOverride?: { readonly position: WorldPosition; readonly orientation: Quaternion },
): readonly ConvexBody[] {
  return buildPartWorldBodies({
    partDef,
    position: poseOverride?.position ?? instance.pose.position,
    orientation: poseOverride?.orientation ?? instance.pose.orientation,
    instanceParameters: instance.parameters,
  });
}

/** Compute the lowest world Z coordinate [m] among `bodies`, or `null` if empty. */
export function lowestWorldZ(bodies: readonly ConvexBody[]): number | null {
  if (bodies.length === 0) return null;
  let minZ = Number.POSITIVE_INFINITY;
  const negZ: Vec3 = { x: 0, y: 0, z: -1 };
  for (const body of bodies) {
    const low = -bodySupport(body, negZ);
    if (low < minZ) minZ = low;
  }
  return Number.isFinite(minZ) ? minZ : null;
}

/** Return `true` if any body in `bodiesA` overlaps any body in `bodiesB` beyond `toleranceM`. */
export function doBodySetsOverlap(
  bodiesA: readonly ConvexBody[],
  bodiesB: readonly ConvexBody[],
  toleranceM: number,
): boolean {
  for (const a of bodiesA) {
    for (const b of bodiesB) {
      if (!areBodiesSeparated(a, b, toleranceM)) {
        return true;
      }
    }
  }
  return false;
}
