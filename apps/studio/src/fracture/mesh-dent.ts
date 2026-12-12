/**
 * FR-02 (#831) — Pure, deterministic Three.js plastic mesh denting.
 *
 * Applies smooth radial plastic indentation (cosine bell falloff + lateral
 * volume-conservation bulge) directly to any Three.js-compatible BufferGeometry
 * without external dependencies. Recomputes vertex normals and writes a subtle
 * plastic-strain darkening/stress tint to the `color` attribute.
 *
 * Hard V4 / V1 honesty invariants:
 *   - `DENT_VISUAL_LABEL = "L0 시각 변형 · 단순화 모델(FEM 아님)"`
 *   - `affectsPhysics = false` (NEVER feeds back into MuJoCo solver state)
 *   - `trajectoryHashInvariant = true`
 */

export const DENT_VISUAL_LABEL = "L0 시각 변형 · 단순화 모델(FEM 아님)" as const;
export const DENT_VISUAL_SHORT_LABEL = "L0 시각 변형" as const;
export const DENT_AFFECTS_PHYSICS = false as const;
export const DENT_TRAJECTORY_HASH_INVARIANT = true as const;

export const affectsPhysics = DENT_AFFECTS_PHYSICS;
export const trajectoryHashInvariant = DENT_TRAJECTORY_HASH_INVARIANT;

export type Vec3Tuple = readonly [number, number, number];

export interface DentBufferAttributeLike {
  array: Float32Array;
  itemSize: number;
  count?: number;
  needsUpdate: boolean;
}

export interface DentIndexAttributeLike {
  array: Uint16Array | Uint32Array | Float32Array;
  count?: number;
}

export interface DentBufferGeometryLike {
  attributes: {
    position?: DentBufferAttributeLike;
    normal?: DentBufferAttributeLike;
    color?: DentBufferAttributeLike;
    [name: string]: DentBufferAttributeLike | undefined;
  };
  index?: DentIndexAttributeLike | null;
  setAttribute?(name: string, attribute: DentBufferAttributeLike): unknown;
  computeVertexNormals?(): void;
  computeBoundingSphere?(): void;
  computeBoundingBox?(): void;
}

export interface PlasticDentImpact {
  /** Impact center in the target geometry's local coordinate space. */
  point: Vec3Tuple;
  /** Outward surface normal (or opposing hit normal); vertices indent along `-normal`. */
  normal: Vec3Tuple;
  /** Radial influence radius (> 0) in geometry local units. */
  radius: number;
  /** Requested peak inward indentation depth (>= 0) in geometry local units. */
  depth: number;
  /**
   * Optional scalar impulse / intensity multiplier (default 1.0, clamped >= 0).
   * Effective requested depth = `depth * impulseScale`.
   */
  impulseScale?: number;
  /**
   * Lateral bulge conservation factor (default 0.16, clamped to [0, 0.45]).
   * Pushes ring vertices slightly outward tangent to the impact plane to emulate
   * constant-volume sheet metal / plastic folding around the crater rim.
   */
  lateralBulge?: number;
  /**
   * Maximum inward depth expressed as a fraction of `radius` to prevent
   * self-inversion / fold-through (default 0.65, clamped to [0.05, 0.85]).
   */
  maxDepthRatio?: number;
  /**
   * Optional RGB tint for maximum plastic strain darkening/stress highlight
   * in linear [0, 1] space (default `[0.22, 0.18, 0.16]`).
   */
  strainTintRgb?: Vec3Tuple;
  /**
   * Strength of vertex-color strain tinting in [0, 1] (default 0.72).
   */
  strainTintStrength?: number;
  /**
   * Optional factory to create a BufferAttribute when the geometry lacks `color`
   * or `normal` (e.g. `(arr, itemSize) => new THREE.BufferAttribute(arr, itemSize)`).
   */
  createAttribute?: (array: Float32Array, itemSize: number) => DentBufferAttributeLike;
}

export interface MeshRestState {
  readonly vertexCount: number;
  readonly positions: Float32Array;
  readonly normals: Float32Array | null;
  readonly colors: Float32Array | null;
  readonly hadColorAttribute: boolean;
}

export interface PlasticDentResult {
  readonly affectedVertices: number;
  readonly appliedMaxDepth: number;
  readonly maxStrain: number;
  readonly cumulativeHits: number;
  readonly visualLabel: typeof DENT_VISUAL_LABEL;
  readonly affectsPhysics: typeof DENT_AFFECTS_PHYSICS;
  readonly trajectoryHashInvariant: typeof DENT_TRAJECTORY_HASH_INVARIANT;
}

const DEFAULT_LATERAL_BULGE = 0.16;
const DEFAULT_MAX_DEPTH_RATIO = 0.65;
const DEFAULT_STRAIN_TINT_RGB: Vec3Tuple = [0.22, 0.18, 0.16];
const DEFAULT_STRAIN_TINT_STRENGTH = 0.72;

const cumulativeHitCounts = new WeakMap<DentBufferGeometryLike, number>();
const cumulativeStrainMaps = new WeakMap<DentBufferGeometryLike, Float32Array>();

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function makeAttribute(
  array: Float32Array,
  itemSize: number,
  factory?: (array: Float32Array, itemSize: number) => DentBufferAttributeLike,
): DentBufferAttributeLike {
  if (factory) return factory(array, itemSize);
  return {
    array,
    itemSize,
    count: Math.floor(array.length / itemSize),
    needsUpdate: true,
  };
}

function setGeometryAttribute(
  geometry: DentBufferGeometryLike,
  name: string,
  attr: DentBufferAttributeLike,
): void {
  if (typeof geometry.setAttribute === "function") {
    geometry.setAttribute(name, attr);
  } else {
    geometry.attributes[name] = attr;
  }
}

/**
 * Pure TypeScript fallback vertex normal recomputation for structural geometries
 * (e.g. Node/Vitest mocks without Three.js `computeVertexNormals`).
 */
export function recomputeVertexNormalsFallback(
  geometry: DentBufferGeometryLike,
  createAttribute?: (array: Float32Array, itemSize: number) => DentBufferAttributeLike,
): void {
  const posAttr = geometry.attributes.position;
  if (!posAttr) return;
  const pos = posAttr.array;
  const vertexCount = Math.floor(pos.length / 3);
  if (vertexCount === 0) return;

  let normAttr = geometry.attributes.normal;
  if (!normAttr || normAttr.array.length !== vertexCount * 3) {
    normAttr = makeAttribute(new Float32Array(vertexCount * 3), 3, createAttribute);
    setGeometryAttribute(geometry, "normal", normAttr);
  }
  const norm = normAttr.array;
  norm.fill(0);

  const indexAttr = geometry.index;
  const triIndexCount = indexAttr ? indexAttr.array.length : vertexCount;
  const indices = indexAttr ? indexAttr.array : null;

  for (let i = 0; i + 2 < triIndexCount; i += 3) {
    const i0 = indices ? (indices[i] ?? 0) : i;
    const i1 = indices ? (indices[i + 1] ?? 0) : i + 1;
    const i2 = indices ? (indices[i + 2] ?? 0) : i + 2;

    const o0 = i0 * 3;
    const o1 = i1 * 3;
    const o2 = i2 * 3;

    const ax = pos[o0] ?? 0;
    const ay = pos[o0 + 1] ?? 0;
    const az = pos[o0 + 2] ?? 0;

    const bx = pos[o1] ?? 0;
    const by = pos[o1 + 1] ?? 0;
    const bz = pos[o1 + 2] ?? 0;

    const cx = pos[o2] ?? 0;
    const cy = pos[o2 + 1] ?? 0;
    const cz = pos[o2 + 2] ?? 0;

    const e1x = bx - ax;
    const e1y = by - ay;
    const e1z = bz - az;

    const e2x = cx - ax;
    const e2y = cy - ay;
    const e2z = cz - az;

    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;

    norm[o0] = (norm[o0] ?? 0) + nx;
    norm[o0 + 1] = (norm[o0 + 1] ?? 0) + ny;
    norm[o0 + 2] = (norm[o0 + 2] ?? 0) + nz;

    norm[o1] = (norm[o1] ?? 0) + nx;
    norm[o1 + 1] = (norm[o1 + 1] ?? 0) + ny;
    norm[o1 + 2] = (norm[o1 + 2] ?? 0) + nz;

    norm[o2] = (norm[o2] ?? 0) + nx;
    norm[o2 + 1] = (norm[o2 + 1] ?? 0) + ny;
    norm[o2 + 2] = (norm[o2 + 2] ?? 0) + nz;
  }

  for (let v = 0; v < vertexCount; v++) {
    const o = v * 3;
    const nx = norm[o] ?? 0;
    const ny = norm[o + 1] ?? 0;
    const nz = norm[o + 2] ?? 0;
    const len = Math.hypot(nx, ny, nz);
    if (len > 1e-12) {
      const inv = 1 / len;
      norm[o] = nx * inv;
      norm[o + 1] = ny * inv;
      norm[o + 2] = nz * inv;
    } else {
      norm[o] = 0;
      norm[o + 1] = 1;
      norm[o + 2] = 0;
    }
  }
  normAttr.needsUpdate = true;
}

/**
 * Captures an exact snapshot of vertex positions, normals, and colors so
 * `restoreRestState` can undo cumulative plastic dents deterministically.
 */
export function captureRestState(geometry: DentBufferGeometryLike): MeshRestState {
  const posAttr = geometry.attributes.position;
  if (!posAttr || posAttr.itemSize < 3) {
    throw new Error("captureRestState requires a geometry with a 3-component position attribute");
  }
  const vertexCount = Math.floor(posAttr.array.length / 3);
  const positions = new Float32Array(posAttr.array);
  const normals = geometry.attributes.normal ? new Float32Array(geometry.attributes.normal.array) : null;
  const colorAttr = geometry.attributes.color;
  const colors = colorAttr ? new Float32Array(colorAttr.array) : null;

  return {
    vertexCount,
    positions,
    normals,
    colors,
    hadColorAttribute: colorAttr !== undefined,
  };
}

/**
 * Restores a geometry to an exact previously captured `MeshRestState`, resetting
 * cumulative hit count and strain history.
 */
export function restoreRestState(
  geometry: DentBufferGeometryLike,
  rest: MeshRestState,
  createAttribute?: (array: Float32Array, itemSize: number) => DentBufferAttributeLike,
): void {
  const posAttr = geometry.attributes.position;
  if (!posAttr) {
    throw new Error("restoreRestState requires a geometry with a position attribute");
  }
  if (posAttr.array.length !== rest.positions.length) {
    throw new Error(
      `restoreRestState vertex count mismatch: geometry has ${posAttr.array.length}, rest has ${rest.positions.length}`,
    );
  }

  posAttr.array.set(rest.positions);
  posAttr.needsUpdate = true;

  if (rest.normals !== null) {
    let normAttr = geometry.attributes.normal;
    if (!normAttr || normAttr.array.length !== rest.normals.length) {
      normAttr = makeAttribute(new Float32Array(rest.normals.length), 3, createAttribute);
      setGeometryAttribute(geometry, "normal", normAttr);
    }
    normAttr.array.set(rest.normals);
    normAttr.needsUpdate = true;
  } else if (typeof geometry.computeVertexNormals === "function") {
    geometry.computeVertexNormals();
  } else {
    recomputeVertexNormalsFallback(geometry, createAttribute);
  }

  if (rest.colors !== null) {
    let colAttr = geometry.attributes.color;
    if (!colAttr || colAttr.array.length !== rest.colors.length) {
      colAttr = makeAttribute(new Float32Array(rest.colors.length), 3, createAttribute);
      setGeometryAttribute(geometry, "color", colAttr);
    }
    colAttr.array.set(rest.colors);
    colAttr.needsUpdate = true;
  } else if (geometry.attributes.color) {
    // Reset neutral white when no original color existed so PBR materials stay un-tinted.
    geometry.attributes.color.array.fill(1);
    geometry.attributes.color.needsUpdate = true;
  }

  cumulativeHitCounts.set(geometry, 0);
  cumulativeStrainMaps.delete(geometry);

  if (typeof geometry.computeBoundingBox === "function") {
    geometry.computeBoundingBox();
  }
  if (typeof geometry.computeBoundingSphere === "function") {
    geometry.computeBoundingSphere();
  }
}

/**
 * Pure, deterministic radial plastic dent deformation on any Three.js-compatible BufferGeometry.
 *
 * Falloff:
 *   `w(d) = 0.5 * (1 + cos(pi * d / radius))` for `d < radius`, else `0`.
 *
 * Displacement for each vertex inside `radius`:
 *   - Inward along `-normal`: `appliedDepth * w(d)`
 *   - Lateral volume-conservation bulge along radial tangent `t_hat`:
 *     `appliedDepth * lateralBulge * sin(pi * d / radius) * w_rim(d)`
 *   - Max inward depth clamped to `radius * maxDepthRatio` to prevent self-inversion.
 */
export function applyPlasticDent(
  geometry: DentBufferGeometryLike,
  impact: PlasticDentImpact,
): PlasticDentResult {
  const posAttr = geometry.attributes.position;
  if (!posAttr || posAttr.itemSize < 3) {
    throw new Error("applyPlasticDent requires a geometry with a 3-component position attribute");
  }

  const radius = Number.isFinite(impact.radius) ? impact.radius : 0;
  const impulseScale = impact.impulseScale === undefined ? 1 : Math.max(0, impact.impulseScale);
  const rawDepth = Number.isFinite(impact.depth) ? Math.max(0, impact.depth) * impulseScale : 0;

  const prevHits = cumulativeHitCounts.get(geometry) ?? 0;

  if (radius <= 1e-8 || rawDepth <= 1e-12) {
    return {
      affectedVertices: 0,
      appliedMaxDepth: 0,
      maxStrain: 0,
      cumulativeHits: prevHits,
      visualLabel: DENT_VISUAL_LABEL,
      affectsPhysics: DENT_AFFECTS_PHYSICS,
      trajectoryHashInvariant: DENT_TRAJECTORY_HASH_INVARIANT,
    };
  }

  // Normalize impact normal (vertices indent along -n).
  const nLen = Math.hypot(impact.normal[0], impact.normal[1], impact.normal[2]);
  const nx = nLen > 1e-12 ? impact.normal[0] / nLen : 0;
  const ny = nLen > 1e-12 ? impact.normal[1] / nLen : 1;
  const nz = nLen > 1e-12 ? impact.normal[2] / nLen : 0;

  const maxDepthRatio = clamp(impact.maxDepthRatio ?? DEFAULT_MAX_DEPTH_RATIO, 0.05, 0.85);
  const lateralBulge = clamp(impact.lateralBulge ?? DEFAULT_LATERAL_BULGE, 0, 0.45);
  const maxSafeDepth = radius * maxDepthRatio;
  const appliedDepth = Math.min(rawDepth, maxSafeDepth);

  const tintRgb = impact.strainTintRgb ?? DEFAULT_STRAIN_TINT_RGB;
  const tintStrength = clamp(impact.strainTintStrength ?? DEFAULT_STRAIN_TINT_STRENGTH, 0, 1);

  const pos = posAttr.array;
  const vertexCount = Math.floor(pos.length / 3);

  let colorAttr = geometry.attributes.color;
  if (!colorAttr || colorAttr.array.length !== vertexCount * 3) {
    const colArr = new Float32Array(vertexCount * 3);
    colArr.fill(1);
    colorAttr = makeAttribute(colArr, 3, impact.createAttribute);
    setGeometryAttribute(geometry, "color", colorAttr);
  }
  const colors = colorAttr.array;

  let strainMap = cumulativeStrainMaps.get(geometry);
  if (!strainMap || strainMap.length !== vertexCount) {
    strainMap = new Float32Array(vertexCount);
    cumulativeStrainMaps.set(geometry, strainMap);
  }

  const px = impact.point[0];
  const py = impact.point[1];
  const pz = impact.point[2];
  const rSq = radius * radius;
  const invRadius = 1 / radius;
  const depthRatio = appliedDepth / maxSafeDepth;

  let affectedVertices = 0;
  let peakStrain = 0;

  for (let v = 0; v < vertexCount; v++) {
    const o = v * 3;
    const vx = pos[o] ?? 0;
    const vy = pos[o + 1] ?? 0;
    const vz = pos[o + 2] ?? 0;

    const dx = vx - px;
    const dy = vy - py;
    const dz = vz - pz;
    const dSq = dx * dx + dy * dy + dz * dz;

    if (dSq >= rSq) {
      continue;
    }

    const d = Math.sqrt(dSq);
    const u = d * invRadius; // in [0, 1)
    // Smooth cosine bell falloff: 1 at d=0, 0 at d=radius, zero derivative at both ends
    const falloff = 0.5 * (1 + Math.cos(Math.PI * u));
    const indent = appliedDepth * falloff;

    // Project offset onto tangent plane perpendicular to impact normal for lateral bulge
    const projN = dx * nx + dy * ny + dz * nz;
    const tx = dx - projN * nx;
    const ty = dy - projN * ny;
    const tz = dz - projN * nz;
    const tLen = Math.hypot(tx, ty, tz);

    let bulgeX = 0;
    let bulgeY = 0;
    let bulgeZ = 0;
    if (lateralBulge > 0 && tLen > 1e-8) {
      // Peaks near crater shoulder (u ~ 0.55) and vanishes smoothly at center & boundary
      const bulgeProfile = Math.sin(Math.PI * u) * Math.sin(Math.PI * u);
      const bulgeMag = appliedDepth * lateralBulge * bulgeProfile;
      const invT = 1 / tLen;
      bulgeX = tx * invT * bulgeMag;
      bulgeY = ty * invT * bulgeMag;
      bulgeZ = tz * invT * bulgeMag;
    }

    pos[o] = vx - nx * indent + bulgeX;
    pos[o + 1] = vy - ny * indent + bulgeY;
    pos[o + 2] = vz - nz * indent + bulgeZ;

    // Accumulate normalized plastic strain [0, 1] for subtle crater darkening/stress tint
    const deltaStrain = falloff * (0.35 + 0.65 * depthRatio);
    const nextStrain = Math.min(1, (strainMap[v] ?? 0) + deltaStrain);
    strainMap[v] = nextStrain;
    if (nextStrain > peakStrain) {
      peakStrain = nextStrain;
    }

    const mixT = nextStrain * tintStrength;
    const curR = colors[o] ?? 1;
    const curG = colors[o + 1] ?? 1;
    const curB = colors[o + 2] ?? 1;
    // Blend monotonically toward strain tint while preserving cumulative darkening
    const targetR = 1 + (tintRgb[0] - 1) * mixT;
    const targetG = 1 + (tintRgb[1] - 1) * mixT;
    const targetB = 1 + (tintRgb[2] - 1) * mixT;
    colors[o] = Math.min(curR, targetR);
    colors[o + 1] = Math.min(curG, targetG);
    colors[o + 2] = Math.min(curB, targetB);

    affectedVertices++;
  }

  posAttr.needsUpdate = true;
  colorAttr.needsUpdate = true;

  if (typeof geometry.computeVertexNormals === "function") {
    geometry.computeVertexNormals();
  } else {
    recomputeVertexNormalsFallback(geometry, impact.createAttribute);
  }

  if (typeof geometry.computeBoundingBox === "function") {
    geometry.computeBoundingBox();
  }
  if (typeof geometry.computeBoundingSphere === "function") {
    geometry.computeBoundingSphere();
  }

  const nextHits = prevHits + 1;
  cumulativeHitCounts.set(geometry, nextHits);

  return {
    affectedVertices,
    appliedMaxDepth: appliedDepth,
    maxStrain: peakStrain,
    cumulativeHits: nextHits,
    visualLabel: DENT_VISUAL_LABEL,
    affectsPhysics: DENT_AFFECTS_PHYSICS,
    trajectoryHashInvariant: DENT_TRAJECTORY_HASH_INVARIANT,
  };
}
