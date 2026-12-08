import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import { multiplyQuat, normalizeQuat } from "../viewport/math.ts";
import type { XRPoseTransform, XRQuaternionTuple, XRVector3Tuple } from "./contract.ts";

/**
 * Exact right-handed coordinate basis transforms between:
 * - Kinetra canonical world (`+Z` up, `+X` right, `+Y` forward; `client-adapter.md` G4)
 * - WebXR / Three.js space (`+Y` up, `+X` right, `-Z` forward; matching `zUpToYUp` in W-02a)
 *
 * The basis change is a rigid rotation $R_x(-\pi/2)$ with $\det = +1$:
 *   $v_{\text{Y-up}} = (v_x,\; v_z,\; -v_y)$
 *   $v_{\text{Z-up}} = (v_x,\; -v_z,\; v_y)$
 *
 * Quaternions representing a local-to-world orientation transform via similarity:
 *   $q_{\text{Y-up}} = q_{\text{basis}} \otimes q_{\text{Z-up}} \otimes q_{\text{basis}}^{-1}$
 * where $q_{\text{basis}} = (\sin(-\pi/4), 0, 0, \cos(-\pi/4)) = (-\frac{\sqrt{2}}{2}, 0, 0, \frac{\sqrt{2}}{2})$.
 *
 * Applying $q_{\text{Y-up}}$ to a vector already expressed in Y-up produces the exact same
 * physical rotation as applying $q_{\text{Z-up}}$ in Z-up and converting the result.
 */

const INV_SQRT2 = Math.SQRT1_2;

/** Rotation quaternion mapping Kinetra +Z-up vectors into WebXR/Three.js +Y-up vectors ($R_x(-\pi/2)$). */
export const Z_UP_TO_Y_UP_QUAT: Quaternion = Object.freeze({
  x: -INV_SQRT2,
  y: 0,
  z: 0,
  w: INV_SQRT2,
});

/** Inverse rotation quaternion mapping WebXR/Three.js +Y-up vectors back to Kinetra +Z-up ($R_x(+\pi/2)$). */
export const Y_UP_TO_Z_UP_QUAT: Quaternion = Object.freeze({
  x: INV_SQRT2,
  y: 0,
  z: 0,
  w: INV_SQRT2,
});

function cleanZero(v: number): number {
  return v === 0 ? 0 : v;
}

/** Convert a Kinetra +Z-up position `{ x, y, z }` [m] into WebXR / Three.js +Y-up `{ x, y, z }` [m]. */
export function kinetraPosToXrYUp(p: Pick<WorldPosition, "x" | "y" | "z">): XRVector3Tuple {
  return {
    x: cleanZero(p.x),
    y: cleanZero(p.z),
    z: cleanZero(-p.y),
  };
}

/** Convert a WebXR / Three.js +Y-up position `{ x, y, z }` [m] back into Kinetra +Z-up `{ x, y, z }` [m]. */
export function xrYUpPosToKinetra(p: XRVector3Tuple): WorldPosition {
  return {
    x: cleanZero(p.x),
    y: cleanZero(-p.z),
    z: cleanZero(p.y),
  };
}

/**
 * Convert a Kinetra +Z-up orientation quaternion `{ x, y, z, w }` into the equivalent
 * WebXR / Three.js +Y-up quaternion (preserving rigid-body rotation axis and angle).
 *
 * Algebraic expansion of $q_{\text{basis}} \otimes (x, y, z, w) \otimes q_{\text{basis}}^{-1}$:
 *   $x' = x,\; y' = z,\; z' = -y,\; w' = w$
 * which matches rotating the quaternion's imaginary axis vector by $R_x(-\pi/2)$.
 */
export function kinetraQuatToXrYUp(q: Quaternion): XRQuaternionTuple {
  const n = normalizeQuat(q);
  return {
    x: cleanZero(n.x),
    y: cleanZero(n.z),
    z: cleanZero(-n.y),
    w: cleanZero(n.w),
  };
}

/**
 * Convert a WebXR / Three.js +Y-up orientation quaternion `{ x, y, z, w }` back into
 * Kinetra canonical +Z-up `{ x, y, z, w }`.
 */
export function xrYUpQuatToKinetra(q: XRQuaternionTuple): Quaternion {
  const n = normalizeQuat(q);
  return {
    x: cleanZero(n.x),
    y: cleanZero(-n.z),
    z: cleanZero(n.y),
    w: cleanZero(n.w),
  };
}

/**
 * Convert a full rigid pose from Kinetra +Z-up into WebXR / Three.js +Y-up.
 */
export function kinetraPoseToXrYUp(
  position: Pick<WorldPosition, "x" | "y" | "z">,
  orientation: Quaternion,
): XRPoseTransform {
  return {
    position: kinetraPosToXrYUp(position),
    orientation: kinetraQuatToXrYUp(orientation),
  };
}

/**
 * Convert a full rigid pose from WebXR / Three.js +Y-up back into Kinetra +Z-up.
 */
export function xrYUpPoseToKinetra(pose: XRPoseTransform): {
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
} {
  return {
    position: xrYUpPosToKinetra(pose.position),
    orientation: xrYUpQuatToKinetra(pose.orientation),
  };
}

/**
 * Compose a local rigid transform `(localPos, localQuat)` onto a world body pose
 * `(bodyPos, bodyQuat)` in Kinetra +Z-up coordinates.
 * Used when a welded multi-instance rigid body receives a Core `BodyPose` frame update.
 */
export function composeKinetraPose(
  parentPos: WorldPosition,
  parentQuat: Quaternion,
  localPos: WorldPosition,
  localQuat: Quaternion,
): { readonly position: WorldPosition; readonly orientation: Quaternion } {
  const pq = normalizeQuat(parentQuat);
  const rotated = rotateByQuat(localPos, pq);
  return {
    position: {
      x: parentPos.x + rotated.x,
      y: parentPos.y + rotated.y,
      z: parentPos.z + rotated.z,
    },
    orientation: normalizeQuat(multiplyQuat(pq, normalizeQuat(localQuat))),
  };
}

function rotateByQuat(v: WorldPosition, q: Quaternion): WorldPosition {
  const tx = 2 * (q.y * v.z - q.z * v.y);
  const ty = 2 * (q.z * v.x - q.x * v.z);
  const tz = 2 * (q.x * v.y - q.y * v.x);
  return {
    x: v.x + q.w * tx + (q.y * tz - q.z * ty),
    y: v.y + q.w * ty + (q.z * tx - q.x * tz),
    z: v.z + q.w * tz + (q.x * ty - q.y * tx),
  };
}
