/**
 * FR-02 (#831) — Kinetra Studio Three.js fracture & plastic mesh denting exports.
 */

export {
  affectsPhysics,
  applyPlasticDent,
  captureRestState,
  DENT_AFFECTS_PHYSICS,
  DENT_TRAJECTORY_HASH_INVARIANT,
  DENT_VISUAL_LABEL,
  DENT_VISUAL_SHORT_LABEL,
  recomputeVertexNormalsFallback,
  restoreRestState,
  trajectoryHashInvariant,
  type DentBufferAttributeLike,
  type DentBufferGeometryLike,
  type DentIndexAttributeLike,
  type MeshRestState,
  type PlasticDentImpact,
  type PlasticDentResult,
  type Vec3Tuple,
} from "./mesh-dent.ts";

export {
  createDebrisPool,
  DEBRIS_POOL_AFFECTS_PHYSICS,
  DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT,
  DEBRIS_POOL_VISUAL_LABEL,
  MAX_RIGID_SHARDS,
  MAX_TOTAL_DEBRIS_INSTANCES,
  MAX_VISUAL_CHIPS,
  type DebrisPool,
  type DebrisPoolOptions,
  type DebrisSyncStats,
  type PoolBufferAttributeLike,
  type PoolColorLike,
  type PoolGeometryLike,
  type PoolInstancedMeshLike,
  type PoolMaterialLike,
  type PoolMatrix4Like,
  type PoolQuaternionLike,
  type PoolVector3Like,
  type RigidShardPose,
  type ThreeDebrisRuntime,
  type Tuple3,
  type Tuple4,
  type VisualChipPose,
} from "./debris-pool.ts";
