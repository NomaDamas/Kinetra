import {
  aabbBoundingRadius,
  aabbCenter,
  add3,
  clamp,
  cross3,
  dot3,
  multiplyMat4,
  normalize3,
  scale3,
  sub3,
  transformVec4,
  WORLD_UP,
  type Aabb3,
  type Mat4,
  type Ray3,
  type Vec2,
  type Vec3,
} from "./math.ts";

/**
 * Workbench orbit/pan/zoom camera in right-handed +Z up SI units (metres, radians).
 *
 * Conventions (`docs/architecture/client-adapter.md` G4, D7):
 * - Right-handed coordinate frame, +Z up, ground plane at z = 0.
 * - Camera state is local client state (never persisted in Project or sent over subscribe).
 * - Spherical orbit angles:
 *   - `azimuthRad`: angle in the XY plane from +X toward +Y (counter-clockwise seen from +Z).
 *   - `elevationRad`: elevation angle above the XY plane, clamped away from ±π/2 to avoid gimbal lock.
 *   - `distanceM`: distance from `target` to camera eye [m].
 */

export const CAMERA_COORDINATE_FRAME = "right-handed, +Z up" as const;

export interface CameraConstraints {
  readonly minDistanceM: number;
  readonly maxDistanceM: number;
  readonly minElevationRad: number;
  readonly maxElevationRad: number;
  readonly nearM: number;
  readonly farM: number;
  readonly minFovYRad: number;
  readonly maxFovYRad: number;
}

export const DEFAULT_CAMERA_CONSTRAINTS: CameraConstraints = Object.freeze({
  minDistanceM: 0.15,
  maxDistanceM: 500,
  minElevationRad: -Math.PI * 0.48,
  maxElevationRad: Math.PI * 0.48,
  nearM: 0.05,
  farM: 2000,
  minFovYRad: (15 * Math.PI) / 180,
  maxFovYRad: (100 * Math.PI) / 180,
});

export interface CameraState {
  readonly target: Vec3;
  readonly distanceM: number;
  readonly azimuthRad: number;
  readonly elevationRad: number;
  readonly fovYRad: number;
  readonly nearM: number;
  readonly farM: number;
}

export interface ViewportSize {
  readonly width: number;
  readonly height: number;
}

export interface CameraBasis {
  readonly eye: Vec3;
  readonly forward: Vec3;
  readonly right: Vec3;
  readonly up: Vec3;
}

export interface ProjectedPoint {
  readonly x: number;
  readonly y: number;
  readonly ndcX: number;
  readonly ndcY: number;
  readonly ndcZ: number;
  readonly visible: boolean;
}

export interface OrbitControlSensitivity {
  readonly orbitRadPerPx: number;
  readonly panScale: number;
  readonly zoomFactorPerNotch: number;
}

export const DEFAULT_CONTROL_SENSITIVITY: OrbitControlSensitivity = Object.freeze({
  orbitRadPerPx: 0.006,
  panScale: 1,
  zoomFactorPerNotch: 1.12,
});

/** Default 3/4 workbench perspective looking toward the origin on the z = 0 plane. */
export const DEFAULT_CAMERA_STATE: CameraState = Object.freeze({
  target: Object.freeze({ x: 0, y: 0, z: 0.3 }),
  distanceM: 2.5,
  azimuthRad: -Math.PI * 0.25,
  elevationRad: (28 * Math.PI) / 180,
  fovYRad: (45 * Math.PI) / 180,
  nearM: DEFAULT_CAMERA_CONSTRAINTS.nearM,
  farM: DEFAULT_CAMERA_CONSTRAINTS.farM,
});

export function normalizeAngleRad(rad: number): number {
  if (!Number.isFinite(rad)) return 0;
  let wrapped = (rad + Math.PI) % (2 * Math.PI);
  if (wrapped < 0) wrapped += 2 * Math.PI;
  return wrapped - Math.PI;
}

export function createDefaultCamera(
  overrides: Partial<CameraState> = {},
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  const merged: CameraState = {
    ...DEFAULT_CAMERA_STATE,
    ...overrides,
    target: overrides.target
      ? { x: overrides.target.x, y: overrides.target.y, z: overrides.target.z }
      : { ...DEFAULT_CAMERA_STATE.target },
  };
  return clampCameraState(merged, constraints);
}

export function clampCameraState(
  state: CameraState,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  const distanceM = clamp(state.distanceM, constraints.minDistanceM, constraints.maxDistanceM);
  const elevationRad = clamp(
    state.elevationRad,
    constraints.minElevationRad,
    constraints.maxElevationRad,
  );
  const azimuthRad = normalizeAngleRad(state.azimuthRad);
  const fovYRad = clamp(state.fovYRad, constraints.minFovYRad, constraints.maxFovYRad);
  const nearM = Math.max(1e-4, Number.isFinite(state.nearM) ? state.nearM : constraints.nearM);
  const farM = Math.max(
    nearM + 1,
    Number.isFinite(state.farM) ? state.farM : constraints.farM,
  );
  return {
    target: {
      x: Number.isFinite(state.target.x) ? state.target.x : 0,
      y: Number.isFinite(state.target.y) ? state.target.y : 0,
      z: Number.isFinite(state.target.z) ? state.target.z : 0,
    },
    distanceM,
    azimuthRad,
    elevationRad,
    fovYRad,
    nearM,
    farM,
  };
}

/**
 * Compute camera eye position and right-handed camera basis (`right`, `up`, `forward`)
 * with world +Z up (`dot(up, WORLD_UP) > 0`).
 */
export function cameraBasis(state: CameraState): CameraBasis {
  const cosEl = Math.cos(state.elevationRad);
  const sinEl = Math.sin(state.elevationRad);
  const cosAz = Math.cos(state.azimuthRad);
  const sinAz = Math.sin(state.azimuthRad);

  const offset: Vec3 = {
    x: state.distanceM * cosEl * cosAz,
    y: state.distanceM * cosEl * sinAz,
    z: state.distanceM * sinEl,
  };
  const eye = add3(state.target, offset);
  const forward = normalize3(sub3(state.target, eye));
  const right = normalize3(cross3(forward, WORLD_UP));
  const up = normalize3(cross3(right, forward));
  return { eye, forward, right, up };
}

export function cameraEyePosition(state: CameraState): Vec3 {
  return cameraBasis(state).eye;
}

/** Orbit camera around its target by screen drag `(deltaPxX, deltaPxY)`. */
export function orbitCamera(
  state: CameraState,
  deltaPxX: number,
  deltaPxY: number,
  sensitivity: OrbitControlSensitivity = DEFAULT_CONTROL_SENSITIVITY,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  if (!Number.isFinite(deltaPxX) || !Number.isFinite(deltaPxY)) return state;
  return clampCameraState(
    {
      ...state,
      azimuthRad: state.azimuthRad - deltaPxX * sensitivity.orbitRadPerPx,
      elevationRad: state.elevationRad + deltaPxY * sensitivity.orbitRadPerPx,
    },
    constraints,
  );
}

/**
 * Pan camera target in the camera's view plane so the point under the cursor tracks
 * pixel drag `(deltaPxX, deltaPxY)` at target distance `state.distanceM`.
 */
export function panCamera(
  state: CameraState,
  deltaPxX: number,
  deltaPxY: number,
  viewport: ViewportSize,
  sensitivity: OrbitControlSensitivity = DEFAULT_CONTROL_SENSITIVITY,
): CameraState {
  if (
    !Number.isFinite(deltaPxX) ||
    !Number.isFinite(deltaPxY) ||
    viewport.height <= 0 ||
    viewport.width <= 0
  ) {
    return state;
  }
  const basis = cameraBasis(state);
  const visibleHeightM = 2 * state.distanceM * Math.tan(state.fovYRad * 0.5);
  const metresPerPx = (visibleHeightM / viewport.height) * sensitivity.panScale;

  // Dragging cursor right moves scene right -> camera target moves along -right.
  // Dragging cursor down (+deltaPxY) moves scene down -> camera target moves along +up.
  const shift = add3(
    scale3(basis.right, -deltaPxX * metresPerPx),
    scale3(basis.up, deltaPxY * metresPerPx),
  );
  return {
    ...state,
    target: add3(state.target, shift),
  };
}

/**
 * Zoom camera exponentially toward/away from target.
 * Positive `wheelNotches` zooms out (increases distance); negative zooms in.
 */
export function zoomCamera(
  state: CameraState,
  wheelNotches: number,
  sensitivity: OrbitControlSensitivity = DEFAULT_CONTROL_SENSITIVITY,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  if (!Number.isFinite(wheelNotches) || wheelNotches === 0) return state;
  const factor = Math.pow(sensitivity.zoomFactorPerNotch, wheelNotches);
  return clampCameraState(
    {
      ...state,
      distanceM: state.distanceM * factor,
    },
    constraints,
  );
}

/**
 * Focus the camera on an axis-aligned bounding box so the entire bounding sphere
 * fits comfortably inside the viewport with margin `padding` (default 1.35x).
 */
export function focusCameraOnBounds(
  state: CameraState,
  bounds: Aabb3,
  viewport: ViewportSize,
  padding = 1.35,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  const center = aabbCenter(bounds);
  const radius = Math.max(aabbBoundingRadius(bounds), 0.1);
  const aspect = viewport.height > 0 ? Math.max(viewport.width / viewport.height, 0.25) : 1;
  const halfFovY = state.fovYRad * 0.5;
  const halfFovX = Math.atan(Math.tan(halfFovY) * aspect);
  const limitingHalfFov = Math.min(halfFovY, halfFovX);
  const safePadding = Number.isFinite(padding) && padding > 0 ? padding : 1.35;
  const distanceM = (radius * safePadding) / Math.sin(limitingHalfFov);

  return clampCameraState(
    {
      ...state,
      target: center,
      distanceM,
    },
    constraints,
  );
}

export function resetCamera(
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  return createDefaultCamera({}, constraints);
}

/** Right-handed column-major view matrix transforming world (+Z up) to camera space (-Z forward). */
export function cameraViewMatrix(state: CameraState): Mat4 {
  const { eye, forward, right, up } = cameraBasis(state);
  const back: Vec3 = { x: -forward.x, y: -forward.y, z: -forward.z };
  return [
    right.x,
    up.x,
    back.x,
    0,
    right.y,
    up.y,
    back.y,
    0,
    right.z,
    up.z,
    back.z,
    0,
    -dot3(right, eye),
    -dot3(up, eye),
    -dot3(back, eye),
    1,
  ];
}

/** Column-major perspective projection matrix (OpenGL NDC depth [-1, 1]). */
export function cameraProjectionMatrix(state: CameraState, viewport: ViewportSize): Mat4 {
  const aspect =
    viewport.width > 0 && viewport.height > 0 ? viewport.width / viewport.height : 1;
  const f = 1 / Math.tan(state.fovYRad * 0.5);
  const nf = 1 / (state.nearM - state.farM);
  return [
    f / aspect,
    0,
    0,
    0,
    0,
    f,
    0,
    0,
    0,
    0,
    (state.farM + state.nearM) * nf,
    -1,
    0,
    0,
    2 * state.farM * state.nearM * nf,
    0,
  ];
}

export function cameraViewProjectionMatrix(state: CameraState, viewport: ViewportSize): Mat4 {
  return multiplyMat4(cameraProjectionMatrix(state, viewport), cameraViewMatrix(state));
}

/**
 * Project a world point (+Z up, metres) into viewport pixel coordinates
 * (origin top-left, +x right, +y down) and NDC [-1, 1].
 */
export function projectWorldToScreen(
  world: Vec3,
  state: CameraState,
  viewport: ViewportSize,
): ProjectedPoint {
  const vp = cameraViewProjectionMatrix(state, viewport);
  const [cx, cy, cz, cw] = transformVec4(vp, world.x, world.y, world.z, 1);
  if (!Number.isFinite(cw) || cw <= 1e-6) {
    return {
      x: Number.NaN,
      y: Number.NaN,
      ndcX: Number.NaN,
      ndcY: Number.NaN,
      ndcZ: Number.NaN,
      visible: false,
    };
  }
  const ndcX = cx / cw;
  const ndcY = cy / cw;
  const ndcZ = cz / cw;
  const x = (ndcX * 0.5 + 0.5) * viewport.width;
  const y = (0.5 - ndcY * 0.5) * viewport.height;
  const visible = ndcZ >= -1 && ndcZ <= 1;
  return { x, y, ndcX, ndcY, ndcZ, visible };
}

/**
 * Construct a world-space picking ray from viewport pixel coordinates `(screenX, screenY)`
 * (origin top-left, +x right, +y down).
 */
export function screenPointToRay(
  screen: Vec2,
  state: CameraState,
  viewport: ViewportSize,
): Ray3 {
  const basis = cameraBasis(state);
  const aspect =
    viewport.width > 0 && viewport.height > 0 ? viewport.width / viewport.height : 1;
  const ndcX = viewport.width > 0 ? (screen.x / viewport.width) * 2 - 1 : 0;
  const ndcY = viewport.height > 0 ? 1 - (screen.y / viewport.height) * 2 : 0;

  const tanHalfY = Math.tan(state.fovYRad * 0.5);
  const rayDir = normalize3(
    add3(
      add3(basis.forward, scale3(basis.right, ndcX * aspect * tanHalfY)),
      scale3(basis.up, ndcY * tanHalfY),
    ),
  );
  return {
    origin: basis.eye,
    direction: rayDir,
  };
}
