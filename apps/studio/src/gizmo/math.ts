import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import {
  add3,
  cameraBasis,
  clamp,
  cross3,
  dot3,
  IDENTITY_QUAT,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  projectWorldToScreen,
  rotateVec3ByQuat,
  scale3,
  screenPointToRay,
  sub3,
  type CameraState,
  type Ray3,
  type Vec2,
  type Vec3,
  type ViewportSize,
} from "../viewport/index.ts";

/**
 * Translate and rotate gizmo interaction math in right-handed +Z up SI units (metres, radians).
 *
 * Conventions (`docs/architecture/client-adapter.md` G4, `kinetra_core/conventions.py`):
 * - Right-handed coordinate frame, +Z up, ground plane at z = 0.
 * - Quaternions are unit `{ x, y, z, w }` with scalar `w`.
 * - Screen coordinates have origin top-left (+x right, +y down).
 */

export type GizmoMode = "translate" | "rotate";
export type GizmoSpace = "world" | "local";
export type GizmoAxis = "x" | "y" | "z";
export type GizmoPlane = "xy" | "yz" | "xz";
export type TranslateHandle = GizmoAxis | GizmoPlane;
export type RotateHandle = GizmoAxis;
export type GizmoHandle = TranslateHandle | RotateHandle;

export interface SnapConfig {
  /** Whether metric grid snapping is active for translation and placement. */
  readonly gridEnabled: boolean;
  /** Grid snap spacing in SI metres (default 0.05 m). */
  readonly gridStepM: number;
  /** Whether angular snapping is active for rotation. */
  readonly angleEnabled: boolean;
  /** Angular snap step in SI radians (default 15 deg = pi/12 rad). */
  readonly angleStepRad: number;
}

/** UI default snapping step values (badge: `default`, not physical claims). */
export const DEFAULT_SNAP_CONFIG: SnapConfig = Object.freeze({
  gridEnabled: false,
  gridStepM: 0.05,
  angleEnabled: false,
  angleStepRad: Math.PI / 12,
});

export interface GizmoFrame {
  readonly origin: Vec3;
  readonly orientation: Quaternion;
  readonly space: GizmoSpace;
  readonly axisX: Vec3;
  readonly axisY: Vec3;
  readonly axisZ: Vec3;
}

export interface GizmoHandleHit {
  readonly mode: GizmoMode;
  readonly handle: GizmoHandle;
  readonly distancePx: number;
}

export interface GizmoHitOptions {
  /** World-space arm length / ring radius in metres (if omitted, scaled to camera distance). */
  readonly radiusM?: number;
  /** Screen-space picking threshold in pixels (default 14 px). */
  readonly thresholdPx?: number;
}

const EPSILON = 1e-9;

export function cleanZero(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.abs(value) < 1e-12 ? 0 : value;
}

export function cleanVec3(v: Vec3): Vec3 {
  return {
    x: cleanZero(v.x),
    y: cleanZero(v.y),
    z: cleanZero(v.z),
  };
}

export function cleanQuat(q: Quaternion): Quaternion {
  const n = normalizeQuat(q);
  // Canonical hemisphere (w >= 0, or first non-zero component positive) keeps diffs deterministic.
  const flip =
    n.w < -1e-12 ||
    (Math.abs(n.w) <= 1e-12 &&
      (n.z < -1e-12 ||
        (Math.abs(n.z) <= 1e-12 &&
          (n.y < -1e-12 || (Math.abs(n.y) <= 1e-12 && n.x < 0)))));
  const sign = flip ? -1 : 1;
  return {
    x: cleanZero(n.x * sign),
    y: cleanZero(n.y * sign),
    z: cleanZero(n.z * sign),
    w: cleanZero(n.w * sign),
  };
}

/** Construct a unit quaternion rotating by `angleRad` around right-handed unit `axis`. */
export function quatFromAxisAngle(axis: Vec3, angleRad: number): Quaternion {
  const unitAxis = normalize3(axis);
  if (length3(unitAxis) <= EPSILON || !Number.isFinite(angleRad) || Math.abs(angleRad) <= 1e-12) {
    return IDENTITY_QUAT;
  }
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return cleanQuat({
    x: unitAxis.x * s,
    y: unitAxis.y * s,
    z: unitAxis.z * s,
    w: c,
  });
}

/** Return the angular distance in radians `[0, pi]` between two unit quaternions. */
export function quatAngleBetween(a: Quaternion, b: Quaternion): number {
  const na = normalizeQuat(a);
  const nb = normalizeQuat(b);
  const d = clamp(Math.abs(na.x * nb.x + na.y * nb.y + na.z * nb.z + na.w * nb.w), 0, 1);
  return 2 * Math.acos(d);
}

/** Snap a scalar value to multiples of `step` (no-op if disabled or invalid step). */
export function snapScalar(value: number, step: number, enabled = true): number {
  if (!enabled || !Number.isFinite(value) || !Number.isFinite(step) || step <= 0) {
    return cleanZero(value);
  }
  const snapped = Math.round(value / step) * step;
  return cleanZero(Math.round(snapped * 1e9) / 1e9);
}

/** Snap a 3D world position to the metric grid step along all 3 axes. */
export function snapWorldPosition(
  pos: WorldPosition,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM">,
): WorldPosition {
  if (!snap.gridEnabled || !Number.isFinite(snap.gridStepM) || snap.gridStepM <= 0) {
    return cleanVec3(pos);
  }
  return {
    x: snapScalar(pos.x, snap.gridStepM, true),
    y: snapScalar(pos.y, snap.gridStepM, true),
    z: snapScalar(pos.z, snap.gridStepM, true),
  };
}

/** Snap a 3D world position on XY while keeping Z untouched (e.g. ground-seated placement). */
export function snapGroundXY(
  pos: WorldPosition,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM">,
): WorldPosition {
  if (!snap.gridEnabled || !Number.isFinite(snap.gridStepM) || snap.gridStepM <= 0) {
    return cleanVec3(pos);
  }
  return {
    x: snapScalar(pos.x, snap.gridStepM, true),
    y: snapScalar(pos.y, snap.gridStepM, true),
    z: cleanZero(pos.z),
  };
}

/** Snap a signed rotation angle in radians to multiples of `angleStepRad`. */
export function snapAngleRad(
  angleRad: number,
  snap: Pick<SnapConfig, "angleEnabled" | "angleStepRad">,
): number {
  return snapScalar(angleRad, snap.angleStepRad, snap.angleEnabled);
}

/** Build the orthonormal world-space axes of a gizmo frame at `origin`. */
export function buildGizmoFrame(
  origin: Vec3,
  orientation: Quaternion = IDENTITY_QUAT,
  space: GizmoSpace = "world",
): GizmoFrame {
  const q = space === "local" ? normalizeQuat(orientation) : IDENTITY_QUAT;
  return {
    origin: cleanVec3(origin),
    orientation: q,
    space,
    axisX: normalize3(rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, q)),
    axisY: normalize3(rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, q)),
    axisZ: normalize3(rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, q)),
  };
}

export function gizmoAxisVector(frame: GizmoFrame, axis: GizmoAxis): Vec3 {
  if (axis === "x") return frame.axisX;
  if (axis === "y") return frame.axisY;
  return frame.axisZ;
}

export function gizmoPlaneAxes(
  frame: GizmoFrame,
  plane: GizmoPlane,
): { readonly u: Vec3; readonly v: Vec3; readonly normal: Vec3 } {
  if (plane === "xy") {
    return { u: frame.axisX, v: frame.axisY, normal: frame.axisZ };
  }
  if (plane === "yz") {
    return { u: frame.axisY, v: frame.axisZ, normal: frame.axisX };
  }
  return { u: frame.axisX, v: frame.axisZ, normal: frame.axisY };
}

export function isGizmoAxis(handle: GizmoHandle): handle is GizmoAxis {
  return handle === "x" || handle === "y" || handle === "z";
}

export function isGizmoPlane(handle: GizmoHandle): handle is GizmoPlane {
  return handle === "xy" || handle === "yz" || handle === "xz";
}

/**
 * Intersect a world ray with a plane `(planePoint, planeNormal)`.
 * Returns the world intersection point when the ray hits in front of `ray.origin` (`t >= 0`)
 * and is not nearly parallel to the plane; otherwise returns `null`.
 */
export function intersectRayPlane(
  ray: Ray3,
  planePoint: Vec3,
  planeNormal: Vec3,
): { readonly point: Vec3; readonly distanceM: number } | null {
  const n = normalize3(planeNormal);
  const denom = dot3(ray.direction, n);
  if (!Number.isFinite(denom) || Math.abs(denom) < 1e-6) {
    return null;
  }
  const t = dot3(sub3(planePoint, ray.origin), n) / denom;
  if (!Number.isFinite(t) || t < 0) {
    return null;
  }
  return {
    point: cleanVec3(add3(ray.origin, scale3(ray.direction, t))),
    distanceM: t,
  };
}

/**
 * Closest scalar parameter `s` along the line `lineOrigin + s * lineDir` to `ray`.
 * Uses the standard 3D skew-line closest-point formula; returns `null` when parallel or
 * when the closest point along the ray lies behind `ray.origin`.
 */
export function closestParameterOnAxisToRay(
  ray: Ray3,
  lineOrigin: Vec3,
  lineDir: Vec3,
): number | null {
  const u = normalize3(lineDir);
  const v = normalize3(ray.direction);
  if (length3(u) <= EPSILON || length3(v) <= EPSILON) return null;

  const w0 = sub3(lineOrigin, ray.origin);
  const b = dot3(u, v);
  const denom = 1 - b * b;
  if (!Number.isFinite(denom) || denom < 1e-6) {
    return null;
  }

  const d = dot3(u, w0);
  const e = dot3(v, w0);
  const s = (b * e - d) / denom;
  const tRay = (e - b * d) / denom;
  if (!Number.isFinite(s) || !Number.isFinite(tRay) || tRay < 0) {
    return null;
  }
  return s;
}

/**
 * Compute a signed translation delta [m] along a single gizmo axis between `startRay` and `currentRay`.
 */
export function computeAxisTranslationDelta(
  frame: GizmoFrame,
  axis: GizmoAxis,
  startRay: Ray3,
  currentRay: Ray3,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM"> = DEFAULT_SNAP_CONFIG,
): Vec3 | null {
  const dir = gizmoAxisVector(frame, axis);
  const s0 = closestParameterOnAxisToRay(startRay, frame.origin, dir);
  const s1 = closestParameterOnAxisToRay(currentRay, frame.origin, dir);
  if (s0 === null || s1 === null) return null;

  const rawDelta = s1 - s0;
  const snappedDelta = snapScalar(rawDelta, snap.gridStepM, snap.gridEnabled);
  return cleanVec3(scale3(dir, snappedDelta));
}

/**
 * Compute a translation delta [m] constrained to one of the gizmo coordinate planes (`xy`, `yz`, `xz`).
 */
export function computePlaneTranslationDelta(
  frame: GizmoFrame,
  plane: GizmoPlane,
  startRay: Ray3,
  currentRay: Ray3,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM"> = DEFAULT_SNAP_CONFIG,
): Vec3 | null {
  const { u, v, normal } = gizmoPlaneAxes(frame, plane);
  const hit0 = intersectRayPlane(startRay, frame.origin, normal);
  const hit1 = intersectRayPlane(currentRay, frame.origin, normal);
  if (!hit0 || !hit1) return null;

  const diff = sub3(hit1.point, hit0.point);
  const du = snapScalar(dot3(diff, u), snap.gridStepM, snap.gridEnabled);
  const dv = snapScalar(dot3(diff, v), snap.gridStepM, snap.gridEnabled);
  return cleanVec3(add3(scale3(u, du), scale3(v, dv)));
}

/**
 * Compute world translation delta [m] for any translate handle (single axis or plane).
 */
export function computeTranslationDelta(
  frame: GizmoFrame,
  handle: TranslateHandle,
  startRay: Ray3,
  currentRay: Ray3,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM"> = DEFAULT_SNAP_CONFIG,
): Vec3 | null {
  if (isGizmoAxis(handle)) {
    return computeAxisTranslationDelta(frame, handle, startRay, currentRay, snap);
  }
  return computePlaneTranslationDelta(frame, handle, startRay, currentRay, snap);
}

/**
 * Compute signed rotation angle [rad] and unit quaternion around `axis` from `startRay` to `currentRay`.
 *
 * When the camera views the rotation plane at a grazing angle (`|dot(ray, axis)|` too small),
 * falls back to screen-tangent angular projection is unnecessary because callers can pass
 * non-degenerate rays; if plane intersection fails, returns `null`.
 */
export function computeAxisRotationDelta(
  frame: GizmoFrame,
  axis: RotateHandle,
  startRay: Ray3,
  currentRay: Ray3,
  snap: Pick<SnapConfig, "angleEnabled" | "angleStepRad"> = DEFAULT_SNAP_CONFIG,
): { readonly angleRad: number; readonly rawAngleRad: number; readonly rotation: Quaternion } | null {
  const axisVec = gizmoAxisVector(frame, axis);
  const hit0 = intersectRayPlane(startRay, frame.origin, axisVec);
  const hit1 = intersectRayPlane(currentRay, frame.origin, axisVec);
  if (!hit0 || !hit1) return null;

  const r0 = sub3(hit0.point, frame.origin);
  const r1 = sub3(hit1.point, frame.origin);
  const u0 = normalize3(r0);
  const u1 = normalize3(r1);
  if (length3(u0) <= EPSILON || length3(u1) <= EPSILON) return null;

  const sinVal = dot3(axisVec, cross3(u0, u1));
  const cosVal = clamp(dot3(u0, u1), -1, 1);
  const rawAngleRad = cleanZero(Math.atan2(sinVal, cosVal));
  const angleRad = snapAngleRad(rawAngleRad, snap);
  const rotation = quatFromAxisAngle(axisVec, angleRad);
  return { angleRad, rawAngleRad, rotation };
}

/**
 * Apply a world-space rotation `deltaQuat` about `pivot` to an instance's world `(position, orientation)`.
 */
export function applyRotationAroundPivot(
  position: WorldPosition,
  orientation: Quaternion,
  pivot: Vec3,
  deltaQuat: Quaternion,
): { readonly position: WorldPosition; readonly orientation: Quaternion } {
  const qDelta = normalizeQuat(deltaQuat);
  const offset = sub3(position, pivot);
  const rotatedOffset = rotateVec3ByQuat(offset, qDelta);
  return {
    position: cleanVec3(add3(pivot, rotatedOffset)),
    orientation: cleanQuat(multiplyQuat(qDelta, normalizeQuat(orientation))),
  };
}

/** Compute screen-adaptive world radius [m] for rendering and picking the gizmo handles. */
export function gizmoWorldRadiusM(origin: Vec3, camera: CameraState): number {
  const eye = cameraBasis(camera).eye;
  const dist = length3(sub3(origin, eye));
  const safeDist = Number.isFinite(dist) && dist > 0.05 ? dist : camera.distanceM;
  return clamp(safeDist * 0.18, 0.12, 25);
}

function pointToSegmentDistancePx(p: Vec2, a: Vec2, b: Vec2): number {
  const abx = b.x - a.x;
  const aby = b.y - a.y;
  const lenSq = abx * abx + aby * aby;
  if (lenSq <= 1e-9) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = clamp(((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq, 0, 1);
  const cx = a.x + abx * t;
  const cy = a.y + aby * t;
  return Math.hypot(p.x - cx, p.y - cy);
}

function pointInConvexQuadPx(p: Vec2, quad: readonly [Vec2, Vec2, Vec2, Vec2]): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = quad[i]!;
    const b = quad[(i + 1) % 4]!;
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (Math.abs(cross) < 1e-6) continue;
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) sign = s;
    else if (sign !== s) return false;
  }
  return sign !== 0;
}

/**
 * Hit-test translate or rotate gizmo handles in viewport pixel coordinates.
 * Returns the closest handle within `thresholdPx`, or `null` when nothing is hit.
 */
export function pickGizmoHandleAtScreenPoint(
  screen: Vec2,
  frame: GizmoFrame,
  mode: GizmoMode,
  camera: CameraState,
  viewport: ViewportSize,
  options: GizmoHitOptions = {},
): GizmoHandleHit | null {
  const radiusM = options.radiusM ?? gizmoWorldRadiusM(frame.origin, camera);
  const thresholdPx = options.thresholdPx ?? 14;
  const originProj = projectWorldToScreen(frame.origin, camera, viewport);
  if (!originProj.visible) return null;

  const axes: readonly GizmoAxis[] = ["x", "y", "z"];
  let best: GizmoHandleHit | null = null;

  if (mode === "translate") {
    // Test axis arrows first (higher precision), then plane quads.
    for (const axis of axes) {
      const tipWorld = add3(frame.origin, scale3(gizmoAxisVector(frame, axis), radiusM));
      const tipProj = projectWorldToScreen(tipWorld, camera, viewport);
      if (!tipProj.visible) continue;
      const dist = pointToSegmentDistancePx(screen, originProj, tipProj);
      if (dist <= thresholdPx && (best === null || dist < best.distancePx)) {
        best = { mode, handle: axis, distancePx: dist };
      }
    }

    if (best !== null) return best;

    const planeScale = radiusM * 0.35;
    const planes: readonly GizmoPlane[] = ["xy", "yz", "xz"];
    for (const plane of planes) {
      const { u, v } = gizmoPlaneAxes(frame, plane);
      const p0 = originProj;
      const p1 = projectWorldToScreen(add3(frame.origin, scale3(u, planeScale)), camera, viewport);
      const p2 = projectWorldToScreen(
        add3(frame.origin, add3(scale3(u, planeScale), scale3(v, planeScale))),
        camera,
        viewport,
      );
      const p3 = projectWorldToScreen(add3(frame.origin, scale3(v, planeScale)), camera, viewport);
      if (!p1.visible || !p2.visible || !p3.visible) continue;
      if (pointInConvexQuadPx(screen, [p0, p1, p2, p3])) {
        const centerX = (p0.x + p1.x + p2.x + p3.x) * 0.25;
        const centerY = (p0.y + p1.y + p2.y + p3.y) * 0.25;
        const dist = Math.hypot(screen.x - centerX, screen.y - centerY);
        if (best === null || dist < best.distancePx) {
          best = { mode, handle: plane, distancePx: dist };
        }
      }
    }

    return best;
  }

  // Rotate mode: sample 36 segments on each axis circle and compute min screen distance.
  const segments = 36;
  const planeForAxis: Readonly<Record<GizmoAxis, GizmoPlane>> = {
    x: "yz",
    y: "xz",
    z: "xy",
  };

  for (const axis of axes) {
    const { u, v } = gizmoPlaneAxes(frame, planeForAxis[axis]);
    let minDist = Number.POSITIVE_INFINITY;
    let prev: { readonly x: number; readonly y: number; readonly visible: boolean } | null = null;
    for (let i = 0; i <= segments; i += 1) {
      const theta = (i / segments) * 2 * Math.PI;
      const worldPt = add3(
        frame.origin,
        add3(scale3(u, Math.cos(theta) * radiusM), scale3(v, Math.sin(theta) * radiusM)),
      );
      const proj = projectWorldToScreen(worldPt, camera, viewport);
      if (prev && prev.visible && proj.visible) {
        const d = pointToSegmentDistancePx(screen, prev, proj);
        if (d < minDist) minDist = d;
      }
      prev = proj;
    }
    if (minDist <= thresholdPx && (best === null || minDist < best.distancePx)) {
      best = { mode, handle: axis, distancePx: minDist };
    }
  }

  return best;
}

/** Convenience wrapper: compute world translation delta directly from two screen points. */
export function computeTranslationDeltaFromScreen(
  frame: GizmoFrame,
  handle: TranslateHandle,
  startScreen: Vec2,
  currentScreen: Vec2,
  camera: CameraState,
  viewport: ViewportSize,
  snap: Pick<SnapConfig, "gridEnabled" | "gridStepM"> = DEFAULT_SNAP_CONFIG,
): Vec3 | null {
  const startRay = screenPointToRay(startScreen, camera, viewport);
  const currentRay = screenPointToRay(currentScreen, camera, viewport);
  return computeTranslationDelta(frame, handle, startRay, currentRay, snap);
}

/** Convenience wrapper: compute world rotation delta directly from two screen points. */
export function computeRotationDeltaFromScreen(
  frame: GizmoFrame,
  axis: RotateHandle,
  startScreen: Vec2,
  currentScreen: Vec2,
  camera: CameraState,
  viewport: ViewportSize,
  snap: Pick<SnapConfig, "angleEnabled" | "angleStepRad"> = DEFAULT_SNAP_CONFIG,
): { readonly angleRad: number; readonly rawAngleRad: number; readonly rotation: Quaternion } | null {
  const startRay = screenPointToRay(startScreen, camera, viewport);
  const currentRay = screenPointToRay(currentScreen, camera, viewport);
  return computeAxisRotationDelta(frame, axis, startRay, currentRay, snap);
}
