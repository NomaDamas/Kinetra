import type { Quaternion, WorldPosition } from "@kinetra/schemas";

/**
 * Right-handed +Z up SI (metres, radians) linear algebra helpers for the
 * workbench viewport (`docs/architecture/client-adapter.md` G4).
 */

export interface Vec3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Vec2 {
  readonly x: number;
  readonly y: number;
}

export interface Aabb3 {
  readonly min: Vec3;
  readonly max: Vec3;
}

export interface Ray3 {
  readonly origin: Vec3;
  readonly direction: Vec3;
}

/** Column-major 4x4 matrix (OpenGL/WebGL convention). */
export type Mat4 = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export const WORLD_UP: Vec3 = Object.freeze({ x: 0, y: 0, z: 1 });
export const ZERO_VEC3: Vec3 = Object.freeze({ x: 0, y: 0, z: 0 });
export const IDENTITY_QUAT: Quaternion = Object.freeze({ x: 0, y: 0, z: 0, w: 1 });

export function vec3(x: number, y: number, z: number): Vec3 {
  return { x, y, z };
}

export function add3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

export function sub3(a: Vec3, b: Vec3): Vec3 {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

export function scale3(v: Vec3, s: number): Vec3 {
  return { x: v.x * s, y: v.y * s, z: v.z * s };
}

export function dot3(a: Vec3, b: Vec3): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

export function cross3(a: Vec3, b: Vec3): Vec3 {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export function lengthSq3(v: Vec3): number {
  return v.x * v.x + v.y * v.y + v.z * v.z;
}

export function length3(v: Vec3): number {
  return Math.hypot(v.x, v.y, v.z);
}

export function distance3(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

export function normalize3(v: Vec3): Vec3 {
  const len = length3(v);
  if (!Number.isFinite(len) || len <= 1e-12) {
    return ZERO_VEC3;
  }
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

export function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

export function normalizeQuat(q: Quaternion): Quaternion {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (!Number.isFinite(len) || len <= 1e-12) return IDENTITY_QUAT;
  return { x: q.x / len, y: q.y / len, z: q.z / len, w: q.w / len };
}

export function conjugateQuat(q: Quaternion): Quaternion {
  return { x: -q.x, y: -q.y, z: -q.z, w: q.w };
}

export function multiplyQuat(a: Quaternion, b: Quaternion): Quaternion {
  return {
    x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y,
    y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x,
    z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w,
    w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z,
  };
}

/** Rotate vector `v` by unit quaternion `q` (`{ x, y, z, w }`, scalar `w`). */
export function rotateVec3ByQuat(v: Vec3, q: Quaternion): Vec3 {
  const nq = normalizeQuat(q);
  const qv: Vec3 = { x: nq.x, y: nq.y, z: nq.z };
  const t = scale3(cross3(qv, v), 2);
  return add3(add3(v, scale3(t, nq.w)), cross3(qv, t));
}

export function transformPoint(
  local: Vec3,
  position: WorldPosition,
  orientation: Quaternion,
): Vec3 {
  return add3(rotateVec3ByQuat(local, orientation), position);
}

export function inverseTransformPoint(
  world: Vec3,
  position: WorldPosition,
  orientation: Quaternion,
): Vec3 {
  return rotateVec3ByQuat(sub3(world, position), conjugateQuat(normalizeQuat(orientation)));
}

export function multiplyMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col += 1) {
    for (let row = 0; row < 4; row += 1) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out as unknown as Mat4;
}

export function transformVec4(
  m: Mat4,
  x: number,
  y: number,
  z: number,
  w: number,
): readonly [number, number, number, number] {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12] * w,
    m[1] * x + m[5] * y + m[9] * z + m[13] * w,
    m[2] * x + m[6] * y + m[10] * z + m[14] * w,
    m[3] * x + m[7] * y + m[11] * z + m[15] * w,
  ];
}

export function mergeAabb(a: Aabb3 | null, b: Aabb3 | null): Aabb3 | null {
  if (!a) return b;
  if (!b) return a;
  return {
    min: {
      x: Math.min(a.min.x, b.min.x),
      y: Math.min(a.min.y, b.min.y),
      z: Math.min(a.min.z, b.min.z),
    },
    max: {
      x: Math.max(a.max.x, b.max.x),
      y: Math.max(a.max.y, b.max.y),
      z: Math.max(a.max.z, b.max.z),
    },
  };
}

export function aabbCenter(box: Aabb3): Vec3 {
  return {
    x: (box.min.x + box.max.x) * 0.5,
    y: (box.min.y + box.max.y) * 0.5,
    z: (box.min.z + box.max.z) * 0.5,
  };
}

export function aabbSize(box: Aabb3): Vec3 {
  return {
    x: Math.max(0, box.max.x - box.min.x),
    y: Math.max(0, box.max.y - box.min.y),
    z: Math.max(0, box.max.z - box.min.z),
  };
}

export function aabbBoundingRadius(box: Aabb3): number {
  const size = aabbSize(box);
  return 0.5 * Math.hypot(size.x, size.y, size.z);
}

export function aabbCorners(box: Aabb3): readonly Vec3[] {
  const { min, max } = box;
  return [
    { x: min.x, y: min.y, z: min.z },
    { x: max.x, y: min.y, z: min.z },
    { x: min.x, y: max.y, z: min.z },
    { x: max.x, y: max.y, z: min.z },
    { x: min.x, y: min.y, z: max.z },
    { x: max.x, y: min.y, z: max.z },
    { x: min.x, y: max.y, z: max.z },
    { x: max.x, y: max.y, z: max.z },
  ];
}

export function aabbFromPoints(points: readonly Vec3[]): Aabb3 | null {
  if (points.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
  }
  return {
    min: { x: minX, y: minY, z: minZ },
    max: { x: maxX, y: maxY, z: maxZ },
  };
}

/**
 * Compute world AABB of an oriented box centered at `center` with half-extents
 * `(hx, hy, hz)` rotated by `orientation`.
 */
export function orientedBoxWorldAabb(
  center: Vec3,
  halfExtents: Vec3,
  orientation: Quaternion,
): Aabb3 {
  const ax = rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, orientation);
  const ay = rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, orientation);
  const az = rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, orientation);
  const ex =
    Math.abs(ax.x) * halfExtents.x +
    Math.abs(ay.x) * halfExtents.y +
    Math.abs(az.x) * halfExtents.z;
  const ey =
    Math.abs(ax.y) * halfExtents.x +
    Math.abs(ay.y) * halfExtents.y +
    Math.abs(az.y) * halfExtents.z;
  const ez =
    Math.abs(ax.z) * halfExtents.x +
    Math.abs(ay.z) * halfExtents.y +
    Math.abs(az.z) * halfExtents.z;
  return {
    min: { x: center.x - ex, y: center.y - ey, z: center.z - ez },
    max: { x: center.x + ex, y: center.y + ey, z: center.z + ez },
  };
}

/**
 * Ray-AABB slab intersection. Returns nearest non-negative distance `t` [m]
 * along the ray, or `null` if there is no hit.
 */
export function intersectRayAabb(ray: Ray3, box: Aabb3): number | null {
  let tMin = 0;
  let tMax = Number.POSITIVE_INFINITY;

  const axes: readonly ("x" | "y" | "z")[] = ["x", "y", "z"];
  for (const axis of axes) {
    const o = ray.origin[axis];
    const d = ray.direction[axis];
    const bMin = box.min[axis];
    const bMax = box.max[axis];

    if (Math.abs(d) <= 1e-12) {
      if (o < bMin || o > bMax) return null;
      continue;
    }

    const invD = 1 / d;
    let t1 = (bMin - o) * invD;
    let t2 = (bMax - o) * invD;
    if (t1 > t2) {
      const tmp = t1;
      t1 = t2;
      t2 = tmp;
    }
    if (t1 > tMin) tMin = t1;
    if (t2 < tMax) tMax = t2;
    if (tMin > tMax) return null;
  }

  return tMin >= 0 ? tMin : tMax >= 0 ? tMax : null;
}

/**
 * Ray intersection with an oriented box centered at `center` with half-extents
 * `halfExtents` and world orientation `orientation`. Returns hit distance `t` [m].
 */
export function intersectRayOrientedBox(
  ray: Ray3,
  center: Vec3,
  halfExtents: Vec3,
  orientation: Quaternion,
): number | null {
  const invQ = conjugateQuat(normalizeQuat(orientation));
  const localOrigin = rotateVec3ByQuat(sub3(ray.origin, center), invQ);
  const localDir = rotateVec3ByQuat(ray.direction, invQ);
  const localBox: Aabb3 = {
    min: { x: -halfExtents.x, y: -halfExtents.y, z: -halfExtents.z },
    max: { x: halfExtents.x, y: halfExtents.y, z: halfExtents.z },
  };
  return intersectRayAabb({ origin: localOrigin, direction: localDir }, localBox);
}

/**
 * Ray intersection with a sphere of radius `radius` centered at `center`.
 * Returns nearest non-negative distance `t` [m], or `null`.
 */
export function intersectRaySphere(ray: Ray3, center: Vec3, radius: number): number | null {
  const oc = sub3(ray.origin, center);
  const a = dot3(ray.direction, ray.direction);
  if (a <= 1e-12) return null;
  const b = dot3(oc, ray.direction);
  const c = dot3(oc, oc) - radius * radius;
  const disc = b * b - a * c;
  if (disc < 0) return null;
  const sqrtDisc = Math.sqrt(disc);
  const t0 = (-b - sqrtDisc) / a;
  if (t0 >= 0) return t0;
  const t1 = (-b + sqrtDisc) / a;
  return t1 >= 0 ? t1 : null;
}

/**
 * Ray intersection with a finite circular cylinder aligned with local +Z,
 * centered at `center`, with `radius` and total `length` [m], rotated by `orientation`.
 */
export function intersectRayCylinder(
  ray: Ray3,
  center: Vec3,
  radius: number,
  length: number,
  orientation: Quaternion,
): number | null {
  const invQ = conjugateQuat(normalizeQuat(orientation));
  const o = rotateVec3ByQuat(sub3(ray.origin, center), invQ);
  const d = rotateVec3ByQuat(ray.direction, invQ);
  const halfLen = length * 0.5;

  let best: number | null = null;
  const consider = (t: number): void => {
    if (t >= 0 && (best === null || t < best)) {
      best = t;
    }
  };

  // Side wall: (ox + t*dx)^2 + (oy + t*dy)^2 = r^2, |oz + t*dz| <= halfLen
  const a = d.x * d.x + d.y * d.y;
  const b = o.x * d.x + o.y * d.y;
  const c = o.x * o.x + o.y * o.y - radius * radius;
  if (a > 1e-12) {
    const disc = b * b - a * c;
    if (disc >= 0) {
      const sqrtDisc = Math.sqrt(disc);
      for (const t of [(-b - sqrtDisc) / a, (-b + sqrtDisc) / a]) {
        if (t >= 0) {
          const z = o.z + t * d.z;
          if (Math.abs(z) <= halfLen + 1e-9) {
            consider(t);
          }
        }
      }
    }
  }

  // End caps at z = ±halfLen
  if (Math.abs(d.z) > 1e-12) {
    for (const capZ of [-halfLen, halfLen]) {
      const t = (capZ - o.z) / d.z;
      if (t >= 0) {
        const px = o.x + t * d.x;
        const py = o.y + t * d.y;
        if (px * px + py * py <= radius * radius + 1e-9) {
          consider(t);
        }
      }
    }
  }

  return best;
}
