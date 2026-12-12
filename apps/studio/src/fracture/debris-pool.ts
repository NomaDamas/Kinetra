/**
 * FR-02 (#831) — Fixed-capacity Three.js InstancedMesh debris pool.
 *
 * Prevents the Three.js `scene.remove()` VAO memory leak (+594 MB/cycle) and
 * mobile/iOS GPU Jetsam crashes by pre-allocating a single fixed-capacity
 * `InstancedMesh` (MAX_RIGID_SHARDS = 24, MAX_VISUAL_CHIPS = 64; total = 88).
 *
 * Performance & memory invariants:
 *   - ZERO per-frame heap allocations (`syncFromSimulation`, `step`, `clear`
 *     exclusively reuse pre-allocated scratch Matrix4, Vector3, Quaternion, Color).
 *   - `frustumCulled = false` so dynamically scattered shards never pop out when
 *     their base geometry bounding sphere stays at the origin.
 *   - Deterministic pose synchronization from simulation frames (MuJoCo Z-up or Y-up).
 *   - Sleep / lifetime scale fade-out for settled shards & visual chips.
 *   - Explicit `dispose()` releasing geometry, material, instance attributes,
 *     and marking the pool permanently released.
 */

export const MAX_RIGID_SHARDS = 24 as const;
export const MAX_VISUAL_CHIPS = 64 as const;
export const MAX_TOTAL_DEBRIS_INSTANCES = MAX_RIGID_SHARDS + MAX_VISUAL_CHIPS; // 88

export const DEBRIS_POOL_VISUAL_LABEL = "L0 시각 변형 · 단순화 모델(FEM 아님)" as const;
export const DEBRIS_POOL_AFFECTS_PHYSICS = false as const;
export const DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT = true as const;

export type Tuple3 = readonly [number, number, number];
export type Tuple4 = readonly [number, number, number, number];

export interface PoolVector3Like {
  x: number;
  y: number;
  z: number;
  set(x: number, y: number, z: number): this;
}

export interface PoolQuaternionLike {
  x: number;
  y: number;
  z: number;
  w: number;
  set(x: number, y: number, z: number, w: number): this;
}

export interface PoolMatrix4Like {
  elements?: Float32Array | number[];
  compose(position: PoolVector3Like, quaternion: PoolQuaternionLike, scale: PoolVector3Like): this;
  makeScale?(x: number, y: number, z: number): this;
}

export interface PoolColorLike {
  r: number;
  g: number;
  b: number;
  setRGB(r: number, g: number, b: number): this;
}

export interface PoolBufferAttributeLike {
  array: Float32Array;
  itemSize: number;
  needsUpdate: boolean;
}

export interface PoolGeometryLike {
  attributes?: Record<string, PoolBufferAttributeLike | undefined>;
  dispose(): void;
}

export interface PoolMaterialLike {
  dispose(): void;
}

export interface PoolInstancedMeshLike {
  name: string;
  count: number;
  frustumCulled: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  visible: boolean;
  geometry: PoolGeometryLike;
  material: PoolMaterialLike;
  instanceMatrix: { needsUpdate: boolean; array?: Float32Array };
  instanceColor?: { needsUpdate: boolean; array?: Float32Array } | null;
  setMatrixAt(index: number, matrix: PoolMatrix4Like): void;
  setColorAt?(index: number, color: PoolColorLike): void;
  dispose?(): void;
}

export interface ThreeDebrisRuntime {
  readonly Vector3: new (x?: number, y?: number, z?: number) => PoolVector3Like;
  readonly Quaternion: new (x?: number, y?: number, z?: number, w?: number) => PoolQuaternionLike;
  readonly Matrix4: new () => PoolMatrix4Like;
  readonly Color: new (color?: number | string) => PoolColorLike;
  readonly InstancedMesh: new (
    geometry: PoolGeometryLike,
    material: PoolMaterialLike,
    count: number,
  ) => PoolInstancedMeshLike;
}

/**
 * Simulation pose for one rigid fractured shard (capped at MAX_RIGID_SHARDS = 24).
 */
export interface RigidShardPose {
  /** World position `[x, y, z]` in Y-up Three.js coordinates. */
  readonly position: Tuple3;
  /** Unit quaternion `[x, y, z, w]`. */
  readonly quaternion: Tuple4;
  /** Per-shard scale `[sx, sy, sz]` (default `[1, 1, 1]`). */
  readonly scale?: Tuple3;
  /** Linear RGB tint `[r, g, b]` in [0, 1] (optional). */
  readonly colorRgb?: Tuple3;
  /** Elapsed age in seconds since fracture spawn (for sleep/lifetime fade-out). */
  readonly ageS?: number;
  /** Maximum lifetime in seconds before full fade-out (default 12.0 s; <= 0 disables fade). */
  readonly maxLifetimeS?: number;
  /** True when the rigid body is asleep/resting (accelerates fade-out after sleepGraceS). */
  readonly sleeping?: boolean;
  /** Seconds spent sleeping (optional). */
  readonly sleepTimeS?: number;
}

/**
 * Lightweight visual-only chip instance (capped at MAX_VISUAL_CHIPS = 64).
 */
export interface VisualChipPose {
  readonly position: Tuple3;
  readonly quaternion: Tuple4;
  readonly scale?: Tuple3;
  readonly colorRgb?: Tuple3;
  readonly ageS: number;
  readonly maxLifetimeS: number;
}

export interface DebrisPoolOptions {
  /** Requested rigid shard capacity; hard-clamped to [0, MAX_RIGID_SHARDS (24)]. */
  rigidCapacity?: number;
  /** Requested visual chip capacity; hard-clamped to [0, MAX_VISUAL_CHIPS (64)]. */
  chipCapacity?: number;
  /** Default lifetime fade window in seconds (default 2.0 s). */
  fadeWindowS?: number;
  /** Sleep grace duration before settled shards shrink out (default 4.0 s). */
  sleepGraceS?: number;
  /** Default shard base RGB when not supplied per instance. */
  defaultColorRgb?: Tuple3;
  /** Name assigned to the underlying InstancedMesh. */
  name?: string;
}

export interface DebrisSyncStats {
  readonly activeRigidShards: number;
  readonly activeVisualChips: number;
  readonly totalActiveInstances: number;
  readonly rejectedRigidShards: number;
  readonly rejectedVisualChips: number;
}

export interface DebrisPool {
  readonly mesh: PoolInstancedMeshLike;
  readonly maxRigidShards: number;
  readonly maxVisualChips: number;
  readonly maxTotalInstances: number;
  readonly visualLabel: typeof DEBRIS_POOL_VISUAL_LABEL;
  readonly affectsPhysics: typeof DEBRIS_POOL_AFFECTS_PHYSICS;
  readonly trajectoryHashInvariant: typeof DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT;
  /** Synchronizes active rigid shards + visual chips with ZERO per-frame allocations. */
  syncFromSimulation(
    rigidShards: readonly RigidShardPose[],
    visualChips?: readonly VisualChipPose[],
  ): DebrisSyncStats;
  /** Clears all active instances (hides via zero-scale matrix, mesh.count = 0). */
  clear(): void;
  /** Returns last synchronized active counts without allocating. */
  getActiveCounts(): DebrisSyncStats;
  /** Returns true once `dispose()` has been called. */
  isDisposed(): boolean;
  /** Releases GPU resources cleanly (geometry, material, attributes) to avoid VAO leaks. */
  dispose(): void;
}

function clampCapacity(requested: number | undefined, hardMax: number): number {
  if (requested === undefined || !Number.isFinite(requested)) return hardMax;
  const floored = Math.floor(requested);
  if (floored < 0) return 0;
  return floored > hardMax ? hardMax : floored;
}

function computeFadeFactor(
  ageS: number | undefined,
  maxLifetimeS: number | undefined,
  sleeping: boolean | undefined,
  sleepTimeS: number | undefined,
  fadeWindowS: number,
  sleepGraceS: number,
): number {
  let factor = 1;

  if (ageS !== undefined && maxLifetimeS !== undefined && maxLifetimeS > 0) {
    const remaining = maxLifetimeS - ageS;
    if (remaining <= 0) return 0;
    if (remaining < fadeWindowS && fadeWindowS > 0) {
      factor = Math.min(factor, remaining / fadeWindowS);
    }
  }

  if (sleeping && sleepTimeS !== undefined && sleepTimeS > sleepGraceS && fadeWindowS > 0) {
    const sleepFade = 1 - (sleepTimeS - sleepGraceS) / fadeWindowS;
    if (sleepFade <= 0) return 0;
    factor = Math.min(factor, sleepFade);
  }

  return factor < 0 ? 0 : factor > 1 ? 1 : factor;
}

/**
 * Creates a single fixed-capacity `InstancedMesh` debris pool.
 *
 * All scratch math objects (`Vector3`, `Quaternion`, `Matrix4`, `Color`) and the
 * stats object are allocated ONCE at pool construction time. Subsequent calls to
 * `syncFromSimulation()` perform zero heap allocations.
 */
export function createDebrisPool(
  THREE: ThreeDebrisRuntime,
  geometry: PoolGeometryLike,
  material: PoolMaterialLike,
  options: DebrisPoolOptions = {},
): DebrisPool {
  const maxRigidShards = clampCapacity(options.rigidCapacity, MAX_RIGID_SHARDS);
  const maxVisualChips = clampCapacity(options.chipCapacity, MAX_VISUAL_CHIPS);
  const maxTotalInstances = maxRigidShards + maxVisualChips;
  const fadeWindowS =
    options.fadeWindowS !== undefined && options.fadeWindowS >= 0 ? options.fadeWindowS : 2.0;
  const sleepGraceS =
    options.sleepGraceS !== undefined && options.sleepGraceS >= 0 ? options.sleepGraceS : 4.0;
  const defaultR = options.defaultColorRgb ? options.defaultColorRgb[0] : 0.78;
  const defaultG = options.defaultColorRgb ? options.defaultColorRgb[1] : 0.77;
  const defaultB = options.defaultColorRgb ? options.defaultColorRgb[2] : 0.74;

  const mesh = new THREE.InstancedMesh(geometry, material, Math.max(1, maxTotalInstances));
  mesh.name = options.name ?? "kinetra-debris-pool";
  mesh.frustumCulled = false;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.count = 0;

  // Pre-allocated scratch objects — NEVER allocated inside per-frame sync.
  const scratchPos = new THREE.Vector3(0, 0, 0);
  const scratchQuat = new THREE.Quaternion(0, 0, 0, 1);
  const scratchScale = new THREE.Vector3(1, 1, 1);
  const scratchMat = new THREE.Matrix4();
  const scratchColor = new THREE.Color();

  // Pre-allocated zero-scale hiding matrix for unused slots.
  const hiddenMat = new THREE.Matrix4();
  scratchPos.set(0, -1e5, 0);
  scratchQuat.set(0, 0, 0, 1);
  scratchScale.set(0, 0, 0);
  hiddenMat.compose(scratchPos, scratchQuat, scratchScale);

  // Initialize every slot deterministically so instanceColor buffer exists upfront.
  scratchColor.setRGB(defaultR, defaultG, defaultB);
  for (let i = 0; i < maxTotalInstances; i++) {
    mesh.setMatrixAt(i, hiddenMat);
    if (typeof mesh.setColorAt === "function") {
      mesh.setColorAt(i, scratchColor);
    }
  }
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) {
    mesh.instanceColor.needsUpdate = true;
  }

  let disposed = false;
  let prevTotalWritten = 0;

  // Reusable stats container (mutated in place to maintain strict zero-alloc update).
  const stats = {
    activeRigidShards: 0,
    activeVisualChips: 0,
    totalActiveInstances: 0,
    rejectedRigidShards: 0,
    rejectedVisualChips: 0,
  };

  const syncFromSimulation = (
    rigidShards: readonly RigidShardPose[],
    visualChips?: readonly VisualChipPose[],
  ): DebrisSyncStats => {
    if (disposed) {
      stats.activeRigidShards = 0;
      stats.activeVisualChips = 0;
      stats.totalActiveInstances = 0;
      stats.rejectedRigidShards = rigidShards.length;
      stats.rejectedVisualChips = visualChips ? visualChips.length : 0;
      return stats;
    }

    const rigidCountIn = rigidShards.length;
    const rigidBudget = rigidCountIn > maxRigidShards ? maxRigidShards : rigidCountIn;
    const rejectedRigid = rigidCountIn > maxRigidShards ? rigidCountIn - maxRigidShards : 0;

    const chipCountIn = visualChips ? visualChips.length : 0;
    const chipBudget = chipCountIn > maxVisualChips ? maxVisualChips : chipCountIn;
    const rejectedChips = chipCountIn > maxVisualChips ? chipCountIn - maxVisualChips : 0;

    let writeIdx = 0;
    let activeRigid = 0;
    let activeChips = 0;
    const hasSetColor = typeof mesh.setColorAt === "function";

    for (let i = 0; i < rigidBudget; i++) {
      const s = rigidShards[i];
      if (!s) continue;
      const fade = computeFadeFactor(
        s.ageS,
        s.maxLifetimeS,
        s.sleeping,
        s.sleepTimeS,
        fadeWindowS,
        sleepGraceS,
      );
      if (fade <= 1e-4) continue;

      const sx = (s.scale ? s.scale[0] : 1) * fade;
      const sy = (s.scale ? s.scale[1] : 1) * fade;
      const sz = (s.scale ? s.scale[2] : 1) * fade;

      scratchPos.set(s.position[0], s.position[1], s.position[2]);
      scratchQuat.set(s.quaternion[0], s.quaternion[1], s.quaternion[2], s.quaternion[3]);
      scratchScale.set(sx, sy, sz);
      scratchMat.compose(scratchPos, scratchQuat, scratchScale);
      mesh.setMatrixAt(writeIdx, scratchMat);

      if (hasSetColor) {
        if (s.colorRgb) {
          scratchColor.setRGB(s.colorRgb[0], s.colorRgb[1], s.colorRgb[2]);
        } else {
          scratchColor.setRGB(defaultR, defaultG, defaultB);
        }
        mesh.setColorAt!(writeIdx, scratchColor);
      }

      writeIdx++;
      activeRigid++;
    }

    if (visualChips) {
      for (let i = 0; i < chipBudget; i++) {
        const c = visualChips[i];
        if (!c) continue;
        const fade = computeFadeFactor(c.ageS, c.maxLifetimeS, false, undefined, fadeWindowS, sleepGraceS);
        if (fade <= 1e-4) continue;

        const sx = (c.scale ? c.scale[0] : 1) * fade;
        const sy = (c.scale ? c.scale[1] : 1) * fade;
        const sz = (c.scale ? c.scale[2] : 1) * fade;

        scratchPos.set(c.position[0], c.position[1], c.position[2]);
        scratchQuat.set(c.quaternion[0], c.quaternion[1], c.quaternion[2], c.quaternion[3]);
        scratchScale.set(sx, sy, sz);
        scratchMat.compose(scratchPos, scratchQuat, scratchScale);
        mesh.setMatrixAt(writeIdx, scratchMat);

        if (hasSetColor) {
          if (c.colorRgb) {
            scratchColor.setRGB(c.colorRgb[0], c.colorRgb[1], c.colorRgb[2]);
          } else {
            scratchColor.setRGB(defaultR, defaultG, defaultB);
          }
          mesh.setColorAt!(writeIdx, scratchColor);
        }

        writeIdx++;
        activeChips++;
      }
    }

    // Zero out any previously occupied tail slots so stale matrices never linger.
    for (let i = writeIdx; i < prevTotalWritten; i++) {
      mesh.setMatrixAt(i, hiddenMat);
    }
    prevTotalWritten = writeIdx;

    mesh.count = writeIdx;
    mesh.visible = writeIdx > 0;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }

    stats.activeRigidShards = activeRigid;
    stats.activeVisualChips = activeChips;
    stats.totalActiveInstances = writeIdx;
    stats.rejectedRigidShards = rejectedRigid;
    stats.rejectedVisualChips = rejectedChips;
    return stats;
  };

  const clear = (): void => {
    if (disposed) return;
    for (let i = 0; i < prevTotalWritten; i++) {
      mesh.setMatrixAt(i, hiddenMat);
    }
    prevTotalWritten = 0;
    mesh.count = 0;
    mesh.visible = false;
    mesh.instanceMatrix.needsUpdate = true;
    stats.activeRigidShards = 0;
    stats.activeVisualChips = 0;
    stats.totalActiveInstances = 0;
    stats.rejectedRigidShards = 0;
    stats.rejectedVisualChips = 0;
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    mesh.count = 0;
    mesh.visible = false;
    if (typeof mesh.dispose === "function") {
      mesh.dispose();
    }
    geometry.dispose();
    material.dispose();
    stats.activeRigidShards = 0;
    stats.activeVisualChips = 0;
    stats.totalActiveInstances = 0;
    stats.rejectedRigidShards = 0;
    stats.rejectedVisualChips = 0;
  };

  return {
    mesh,
    maxRigidShards,
    maxVisualChips,
    maxTotalInstances,
    visualLabel: DEBRIS_POOL_VISUAL_LABEL,
    affectsPhysics: DEBRIS_POOL_AFFECTS_PHYSICS,
    trajectoryHashInvariant: DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT,
    syncFromSimulation,
    clear,
    getActiveCounts: () => stats,
    isDisposed: () => disposed,
    dispose,
  };
}
