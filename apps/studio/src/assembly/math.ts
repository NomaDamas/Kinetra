import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import { cleanQuat, cleanVec3, cleanZero } from "../gizmo/math.ts";
import {
  add3,
  dot3,
  IDENTITY_QUAT,
  length3,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
  type Vec3,
} from "../viewport/index.ts";

/**
 * Right-handed (+Z up, SI metres/radians) symmetry & orientation math for planar mirror
 * operations (`B-05c`).
 *
 * Mirroring a rigid body across a plane `(origin, normal)` is an improper isometry (det = -1).
 * A physical part instance cannot carry negative scale (it is an identical rigid `PartDef`
 * placed by a proper rotation `R' ∈ SO(3)` with `det(R') = +1` and a world position `p'`).
 *
 * Given a mirror plane with unit normal `n`:
 * - Reflection matrix: `M = I - 2 n n^T` (`M = M^T`, `M^2 = I`, `det(M) = -1`).
 * - World position reflection: `p' = origin + M (p - origin) = p - 2 * dot(p - origin, n) * n`.
 * - Proper orientation mapping (`det(R') = +1`):
 *   `R' = M R S`, where `S = diag(sx, sy, sz)` with `sx * sy * sz = -1` (an odd number of
 *   local axis flips) cancels the negative determinant of `M`.
 *   Equivalently:
 *   - Default (`localFlipAxis = "auto"`): picks the local axis (`"x"` or `"y"`) whose world
 *     direction is most aligned with the mirror plane normal `n` (tie-breaking deterministically
 *     `"x"` then `"y"` then `"z"`). For an identity-aligned part:
 *       - Mirror across YZ plane (`plane = "x"`, normal `+X`): flips local X (`S = diag(-1, 1, 1)`),
 *         so `R' = M R diag(-1, 1, 1)`. For `R = I`, `R' = I` (world +Y and +Z preserved, +X points +X);
 *         if rotated about Z by `+θ`, `R'` rotates about Z by `-θ` (mirror symmetry in yaw!).
 *       - Mirror across XZ plane (`plane = "y"`, normal `+Y`): flips local Y (`S = diag(1, -1, 1)`),
 *         so for `R = I`, `R' = I`; if rotated about Z by `+θ`, `R'` rotates about Z by `-θ`.
 *   - Explicit `localFlipAxis: "x" | "y" | "z"`: uses `S` flipping that exact local axis so
 *     callers can preserve a specific local symmetry plane of an asymmetric part.
 *
 * Note that `M R S` always has orthonormal columns and `det(M R S) = (-1)(+1)(-1) = +1`,
 * so converting `R'` to a unit quaternion always yields an exact proper rotation in `SO(3)`.
 */

/** Canonical mirror planes: `"x"` mirrors across YZ (`x = offset`), `"y"` mirrors across XZ (`y = offset`). */
export type MirrorAxis = "x" | "y";

/** Local part axis flipped to restore right-handedness (`det = +1`) after planar reflection. */
export type LocalFlipAxis = "x" | "y" | "z";

export interface MirrorPlane {
  /** Axis perpendicular to the mirror plane (`"x"` => YZ plane, `"y"` => XZ plane). */
  readonly axis: MirrorAxis;
  /** Signed coordinate offset [m] of the plane along `axis` (default `0`). */
  readonly offsetM?: number;
}

export interface NormalizedMirrorPlane {
  readonly axis: MirrorAxis;
  readonly offsetM: number;
  readonly origin: Vec3;
  readonly normal: Vec3;
}

/** Column-vector 3x3 matrix represented by its 3 orthonormal columns `(cx, cy, cz)`. */
export interface Mat3Cols {
  readonly cx: Vec3;
  readonly cy: Vec3;
  readonly cz: Vec3;
}

/** Resolve a `MirrorPlane` spec into a normalized origin and unit normal in world +Z-up coordinates. */
export function normalizeMirrorPlane(plane: MirrorPlane): NormalizedMirrorPlane {
  const offsetM = cleanZero(plane.offsetM ?? 0);
  if (plane.axis === "x") {
    return {
      axis: "x",
      offsetM,
      origin: { x: offsetM, y: 0, z: 0 },
      normal: { x: 1, y: 0, z: 0 },
    };
  }
  return {
    axis: "y",
    offsetM,
    origin: { x: 0, y: offsetM, z: 0 },
    normal: { x: 0, y: 1, z: 0 },
  };
}

/** Reflect a world point across `plane`. */
export function mirrorPositionAcrossPlane(
  position: WorldPosition,
  plane: MirrorPlane | NormalizedMirrorPlane,
): WorldPosition {
  const norm = "normal" in plane ? plane : normalizeMirrorPlane(plane);
  const rel = sub3(position, norm.origin);
  const signedDist = dot3(rel, norm.normal);
  return cleanVec3(sub3(position, scale3(norm.normal, 2 * signedDist)));
}

/** Reflect a free 3D vector across the plane's normal (linear part `M v = v - 2 (v · n) n`). */
export function mirrorDirectionVector(
  vec: Vec3,
  plane: MirrorPlane | NormalizedMirrorPlane,
): Vec3 {
  const norm = "normal" in plane ? plane : normalizeMirrorPlane(plane);
  const d = dot3(vec, norm.normal);
  return cleanVec3(sub3(vec, scale3(norm.normal, 2 * d)));
}

/** Signed distance [m] from a world point to the mirror plane along its unit normal. */
export function signedDistanceToMirrorPlane(
  position: WorldPosition,
  plane: MirrorPlane | NormalizedMirrorPlane,
): number {
  const norm = "normal" in plane ? plane : normalizeMirrorPlane(plane);
  return cleanZero(dot3(sub3(position, norm.origin), norm.normal));
}

/** Convert a unit quaternion `{ x, y, z, w }` into its 3x3 rotation matrix columns. */
export function quatToMat3Cols(q: Quaternion): Mat3Cols {
  const nq = normalizeQuat(q);
  return {
    cx: rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, nq),
    cy: rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, nq),
    cz: rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, nq),
  };
}

/** Determinant of a 3x3 matrix given by columns `(cx, cy, cz)`. */
export function detMat3Cols(m: Mat3Cols): number {
  const crossYZ: Vec3 = {
    x: m.cy.y * m.cz.z - m.cy.z * m.cz.y,
    y: m.cy.z * m.cz.x - m.cy.x * m.cz.z,
    z: m.cy.x * m.cz.y - m.cy.y * m.cz.x,
  };
  return dot3(m.cx, crossYZ);
}

/**
 * Convert a right-handed orthonormal 3x3 rotation matrix (given by columns `cx, cy, cz`)
 * into a canonical unit quaternion `{ x, y, z, w }`.
 *
 * Uses Shepperd's branch-stable method, matching `kinetra_engine.agent.snapmath.to_quaternion`.
 */
export function mat3ColsToQuat(m: Mat3Cols): Quaternion {
  const r00 = m.cx.x;
  const r01 = m.cy.x;
  const r02 = m.cz.x;
  const r10 = m.cx.y;
  const r11 = m.cy.y;
  const r12 = m.cz.y;
  const r20 = m.cx.z;
  const r21 = m.cy.z;
  const r22 = m.cz.z;

  const trace = r00 + r11 + r22;
  let x: number;
  let y: number;
  let z: number;
  let w: number;

  if (trace > 0) {
    const s = Math.sqrt(trace + 1) * 2;
    w = 0.25 * s;
    x = (r21 - r12) / s;
    y = (r02 - r20) / s;
    z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1 + r00 - r11 - r22) * 2;
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1 + r11 - r00 - r22) * 2;
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1 + r22 - r00 - r11) * 2;
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }

  return cleanQuat({ x, y, z, w });
}

/**
 * Choose which local axis (`"x" | "y" | "z"`) to flip when reflecting an instance orientation
 * across `plane` so the resulting rotation matrix is proper (`det = +1`) and preserves the
 * part's upright/forward sense as closely as possible.
 */
export function selectLocalFlipAxis(
  orientation: Quaternion,
  plane: MirrorPlane | NormalizedMirrorPlane,
): LocalFlipAxis {
  const norm = "normal" in plane ? plane : normalizeMirrorPlane(plane);
  const cols = quatToMat3Cols(orientation);
  const alignX = Math.abs(dot3(cols.cx, norm.normal));
  const alignY = Math.abs(dot3(cols.cy, norm.normal));
  const alignZ = Math.abs(dot3(cols.cz, norm.normal));

  // Prefer the local axis most aligned with the mirror normal; deterministic tie-break x > y > z.
  if (alignX >= alignY - 1e-12 && alignX >= alignZ - 1e-12) return "x";
  if (alignY >= alignZ - 1e-12) return "y";
  return "z";
}

/**
 * Mirror an instance's world orientation across `plane` into a proper right-handed unit quaternion
 * (`SO(3)`, `det = +1`).
 *
 * Returns both the mirrored unit quaternion and the `localFlipAxis` used (`S = diag(...)`),
 * which lets snap-point matching map local coordinates accurately (`p_local' = S p_local`).
 */
export function mirrorOrientationAcrossPlane(
  orientation: Quaternion,
  plane: MirrorPlane | NormalizedMirrorPlane,
  localFlipAxis?: LocalFlipAxis,
): { readonly orientation: Quaternion; readonly localFlipAxis: LocalFlipAxis } {
  const norm = "normal" in plane ? plane : normalizeMirrorPlane(plane);
  const cols = quatToMat3Cols(orientation);
  const flipAxis = localFlipAxis ?? selectLocalFlipAxis(orientation, norm);

  const rx = mirrorDirectionVector(cols.cx, norm);
  const ry = mirrorDirectionVector(cols.cy, norm);
  const rz = mirrorDirectionVector(cols.cz, norm);

  const reflectedProper: Mat3Cols = {
    cx: flipAxis === "x" ? scale3(rx, -1) : rx,
    cy: flipAxis === "y" ? scale3(ry, -1) : ry,
    cz: flipAxis === "z" ? scale3(rz, -1) : rz,
  };

  return {
    orientation: mat3ColsToQuat(reflectedProper),
    localFlipAxis: flipAxis,
  };
}

/**
 * Reflect a local vector by `S` (negating the chosen `localFlipAxis` component).
 * Satisfies `R' (S v_local) = M (R v_local)` for every vector `v_local`.
 */
export function applyLocalAxisFlip(v: Vec3, flipAxis: LocalFlipAxis): Vec3 {
  if (flipAxis === "x") return cleanVec3({ x: -v.x, y: v.y, z: v.z });
  if (flipAxis === "y") return cleanVec3({ x: v.x, y: -v.y, z: v.z });
  return cleanVec3({ x: v.x, y: v.y, z: -v.z });
}

/**
 * Transform a local unit vector (e.g. a joint axis expressed in a snap point's local frame)
 * from the source snap world frame into the mirrored snap world frame.
 *
 * - For a `slider`, translation is a polar vector: `v_world' = M v_world`.
 * - For a `hinge`, angular velocity / rotation axis is an axial (pseudo)vector:
 *   `w_world' = det(M) * M w_world = -M w_world`, so positive hinge rotation on the
 *   mirrored side moves symmetrically opposite to the original side (e.g. left & right
 *   steering or suspension arms both deflect outward/upward together).
 */
export function mirrorJointAxisToTargetSnapFrame(params: {
  readonly sourceAxisLocal: Vec3;
  readonly sourceSnapWorldOrientation: Quaternion;
  readonly targetSnapWorldOrientation: Quaternion;
  readonly plane: MirrorPlane | NormalizedMirrorPlane;
  readonly kind: "hinge" | "slider";
}): Vec3 {
  const norm = "normal" in params.plane ? params.plane : normalizeMirrorPlane(params.plane);
  const axisWorld = rotateVec3ByQuat(
    normalize3(params.sourceAxisLocal),
    normalizeQuat(params.sourceSnapWorldOrientation),
  );
  const reflectedWorld = mirrorDirectionVector(axisWorld, norm);
  const orientedWorld = params.kind === "hinge" ? scale3(reflectedWorld, -1) : reflectedWorld;

  const invTarget = {
    x: -params.targetSnapWorldOrientation.x,
    y: -params.targetSnapWorldOrientation.y,
    z: -params.targetSnapWorldOrientation.z,
    w: params.targetSnapWorldOrientation.w,
  };
  const targetLocal = rotateVec3ByQuat(orientedWorld, normalizeQuat(invTarget));
  const unitTarget = normalize3(targetLocal);
  if (length3(unitTarget) <= 1e-9) {
    return { x: 0, y: 0, z: 1 };
  }
  return cleanVec3(unitTarget);
}

/** Translate a world position by an offset vector [m], cleaning near-zero floating noise. */
export function offsetWorldPosition(position: WorldPosition, offsetM: Vec3): WorldPosition {
  return cleanVec3(add3(position, offsetM));
}

export { IDENTITY_QUAT };
