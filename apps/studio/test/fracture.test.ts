import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  affectsPhysics,
  applyPlasticDent,
  captureRestState,
  createDebrisPool,
  DEBRIS_POOL_AFFECTS_PHYSICS,
  DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT,
  DEBRIS_POOL_VISUAL_LABEL,
  DENT_AFFECTS_PHYSICS,
  DENT_TRAJECTORY_HASH_INVARIANT,
  DENT_VISUAL_LABEL,
  MAX_RIGID_SHARDS,
  MAX_TOTAL_DEBRIS_INSTANCES,
  MAX_VISUAL_CHIPS,
  restoreRestState,
  trajectoryHashInvariant,
  type DentBufferAttributeLike,
  type DentBufferGeometryLike,
  type PoolColorLike,
  type PoolGeometryLike,
  type PoolInstancedMeshLike,
  type PoolMaterialLike,
  type PoolMatrix4Like,
  type PoolQuaternionLike,
  type PoolVector3Like,
  type RigidShardPose,
  type ThreeDebrisRuntime,
  type VisualChipPose,
} from "../src/fracture/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const FRACTURE_DIR = resolve(TEST_DIR, "..", "src", "fracture");

/** Builds a regular grid plane in the XZ plane (y = 0, normal = +Y) for deterministic dent testing. */
function makeGridPlaneGeometry(size = 2.0, segments = 20): DentBufferGeometryLike {
  const cols = segments + 1;
  const rows = segments + 1;
  const vertexCount = cols * rows;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);

  let ptr = 0;
  for (let iz = 0; iz < rows; iz++) {
    const z = -size / 2 + (size * iz) / segments;
    for (let ix = 0; ix < cols; ix++) {
      const x = -size / 2 + (size * ix) / segments;
      positions[ptr] = x;
      positions[ptr + 1] = 0;
      positions[ptr + 2] = z;
      normals[ptr] = 0;
      normals[ptr + 1] = 1;
      normals[ptr + 2] = 0;
      ptr += 3;
    }
  }

  const indices: number[] = [];
  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      const a = iz * cols + ix;
      const b = a + 1;
      const c = a + cols;
      const d = c + 1;
      // CCW winding looking down -Y gives +Y face normals
      indices.push(a, c, b, b, c, d);
    }
  }

  const geometry: DentBufferGeometryLike = {
    attributes: {
      position: { array: positions, itemSize: 3, count: vertexCount, needsUpdate: false },
      normal: { array: normals, itemSize: 3, count: vertexCount, needsUpdate: false },
    },
    index: { array: new Uint16Array(indices), count: indices.length },
    setAttribute(name: string, attr: DentBufferAttributeLike) {
      geometry.attributes[name] = attr;
      return geometry;
    },
  };
  return geometry;
}

/** Deterministic mock Three.js runtime that also counts constructor allocations. */
function createTrackingDebrisRuntime() {
  const allocCounts = {
    Vector3: 0,
    Quaternion: 0,
    Matrix4: 0,
    Color: 0,
    InstancedMesh: 0,
  };

  class MockVec3 implements PoolVector3Like {
    x: number;
    y: number;
    z: number;
    constructor(x = 0, y = 0, z = 0) {
      allocCounts.Vector3++;
      this.x = x;
      this.y = y;
      this.z = z;
    }
    set(x: number, y: number, z: number): this {
      this.x = x;
      this.y = y;
      this.z = z;
      return this;
    }
  }

  class MockQuat implements PoolQuaternionLike {
    x: number;
    y: number;
    z: number;
    w: number;
    constructor(x = 0, y = 0, z = 0, w = 1) {
      allocCounts.Quaternion++;
      this.x = x;
      this.y = y;
      this.z = z;
      this.w = w;
    }
    set(x: number, y: number, z: number, w: number): this {
      this.x = x;
      this.y = y;
      this.z = z;
      this.w = w;
      return this;
    }
  }

  class MockMat4 implements PoolMatrix4Like {
    elements = new Float32Array(16);
    constructor() {
      allocCounts.Matrix4++;
      this.elements[0] = 1;
      this.elements[5] = 1;
      this.elements[10] = 1;
      this.elements[15] = 1;
    }
    compose(position: PoolVector3Like, _q: PoolQuaternionLike, scale: PoolVector3Like): this {
      this.elements[0] = scale.x;
      this.elements[5] = scale.y;
      this.elements[10] = scale.z;
      this.elements[12] = position.x;
      this.elements[13] = position.y;
      this.elements[14] = position.z;
      this.elements[15] = 1;
      return this;
    }
  }

  class MockColor implements PoolColorLike {
    r = 1;
    g = 1;
    b = 1;
    constructor() {
      allocCounts.Color++;
    }
    setRGB(r: number, g: number, b: number): this {
      this.r = r;
      this.g = g;
      this.b = b;
      return this;
    }
  }

  class MockInstancedMesh implements PoolInstancedMeshLike {
    name = "";
    count = 0;
    frustumCulled = true;
    castShadow = false;
    receiveShadow = false;
    visible = true;
    geometry: PoolGeometryLike;
    material: PoolMaterialLike;
    instanceMatrix: { needsUpdate: boolean; array: Float32Array };
    instanceColor: { needsUpdate: boolean; array: Float32Array };
    disposed = false;

    constructor(geometry: PoolGeometryLike, material: PoolMaterialLike, capacity: number) {
      allocCounts.InstancedMesh++;
      this.geometry = geometry;
      this.material = material;
      this.instanceMatrix = { needsUpdate: false, array: new Float32Array(capacity * 16) };
      this.instanceColor = { needsUpdate: false, array: new Float32Array(capacity * 3) };
    }

    setMatrixAt(index: number, matrix: PoolMatrix4Like): void {
      if (matrix.elements) {
        this.instanceMatrix.array.set(matrix.elements, index * 16);
      }
    }

    setColorAt(index: number, color: PoolColorLike): void {
      this.instanceColor.array[index * 3] = color.r;
      this.instanceColor.array[index * 3 + 1] = color.g;
      this.instanceColor.array[index * 3 + 2] = color.b;
    }

    dispose(): void {
      this.disposed = true;
    }
  }

  const runtime: ThreeDebrisRuntime = {
    Vector3: MockVec3,
    Quaternion: MockQuat,
    Matrix4: MockMat4,
    Color: MockColor,
    InstancedMesh: MockInstancedMesh,
  };

  return { runtime, allocCounts };
}

describe("FR-02 mesh-dent.ts — deterministic plastic mesh denting", () => {
  it("exports honesty label and V4 visual-only invariants", () => {
    expect(DENT_VISUAL_LABEL).toBe("L0 시각 변형 · 단순화 모델(FEM 아님)");
    expect(DENT_AFFECTS_PHYSICS).toBe(false);
    expect(affectsPhysics).toBe(false);
    expect(DENT_TRAJECTORY_HASH_INVARIANT).toBe(true);
    expect(trajectoryHashInvariant).toBe(true);
  });

  it("dent depth and radius are monotonic and vertices outside radius remain untouched", () => {
    const geoShallow = makeGridPlaneGeometry(2.0, 20);
    const geoDeep = makeGridPlaneGeometry(2.0, 20);
    const geoWide = makeGridPlaneGeometry(2.0, 20);

    const resShallow = applyPlasticDent(geoShallow, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius: 0.35,
      depth: 0.08,
    });
    const resDeep = applyPlasticDent(geoDeep, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius: 0.35,
      depth: 0.18,
    });
    const resWide = applyPlasticDent(geoWide, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius: 0.7,
      depth: 0.18,
    });

    // Center vertex index on 21x21 grid is (10 * 21 + 10) = 220
    const centerIdx = (10 * 21 + 10) * 3;
    const yShallow = geoShallow.attributes.position!.array[centerIdx + 1]!;
    const yDeep = geoDeep.attributes.position!.array[centerIdx + 1]!;

    expect(yShallow).toBeCloseTo(-0.08, 5);
    expect(yDeep).toBeCloseTo(-0.18, 5);
    expect(Math.abs(yDeep)).toBeGreaterThan(Math.abs(yShallow));
    expect(resWide.affectedVertices).toBeGreaterThan(resDeep.affectedVertices);
    expect(resShallow.affectsPhysics).toBe(false);
    expect(resShallow.visualLabel).toBe(DENT_VISUAL_LABEL);

    // Corner vertices at (±1, 0, ±1) are at distance sqrt(2) > 0.35 -> untouched
    const restCheck = makeGridPlaneGeometry(2.0, 20);
    const cornerIndices = [0, 20, 20 * 21, 20 * 21 + 20];
    for (const vi of cornerIndices) {
      expect(geoShallow.attributes.position!.array[vi * 3]).toBe(
        restCheck.attributes.position!.array[vi * 3],
      );
      expect(geoShallow.attributes.position!.array[vi * 3 + 1]).toBe(
        restCheck.attributes.position!.array[vi * 3 + 1],
      );
      expect(geoShallow.attributes.position!.array[vi * 3 + 2]).toBe(
        restCheck.attributes.position!.array[vi * 3 + 2],
      );
      // Untouched vertex color stays neutral [1, 1, 1]
      expect(geoShallow.attributes.color!.array[vi * 3]).toBe(1);
      expect(geoShallow.attributes.color!.array[vi * 3 + 1]).toBe(1);
      expect(geoShallow.attributes.color!.array[vi * 3 + 2]).toBe(1);
    }

    // Center vertex color is darkened by plastic strain tint
    expect(geoDeep.attributes.color!.array[centerIdx]!).toBeLessThan(0.95);
    expect(geoDeep.attributes.color!.array[centerIdx]!).toBeLessThan(
      geoShallow.attributes.color!.array[centerIdx]!,
    );
  });

  it("clamps extreme depth to prevent self-inversion and keeps all recomputed normals unit-length", () => {
    const geo = makeGridPlaneGeometry(2.0, 24);
    const radius = 0.4;
    const result = applyPlasticDent(geo, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius,
      depth: 10.0, // extreme request
      maxDepthRatio: 0.6,
    });

    expect(result.appliedMaxDepth).toBeCloseTo(radius * 0.6, 6);

    const norms = geo.attributes.normal!.array;
    const count = norms.length / 3;
    for (let i = 0; i < count; i++) {
      const nx = norms[i * 3]!;
      const ny = norms[i * 3 + 1]!;
      const nz = norms[i * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz);
      expect(len).toBeCloseTo(1.0, 5);
    }
  });

  it("supports cumulative multi-hit denting and exact snapshot restoration", () => {
    const geo = makeGridPlaneGeometry(2.0, 20);
    const rest = captureRestState(geo);

    const hit1 = applyPlasticDent(geo, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius: 0.4,
      depth: 0.07,
    });
    const centerIdx = (10 * 21 + 10) * 3;
    const afterHit1Y = geo.attributes.position!.array[centerIdx + 1]!;

    const hit2 = applyPlasticDent(geo, {
      point: [0.05, 0, 0],
      normal: [0, 1, 0],
      radius: 0.4,
      depth: 0.07,
    });
    const afterHit2Y = geo.attributes.position!.array[centerIdx + 1]!;

    expect(hit1.cumulativeHits).toBe(1);
    expect(hit2.cumulativeHits).toBe(2);
    expect(afterHit2Y).toBeLessThan(afterHit1Y);

    restoreRestState(geo, rest);

    expect(Array.from(geo.attributes.position!.array)).toEqual(Array.from(rest.positions));
    expect(Array.from(geo.attributes.normal!.array)).toEqual(Array.from(rest.normals!));
    // Subsequent hit counter restarted cleanly at 1
    const afterRestoreHit = applyPlasticDent(geo, {
      point: [0, 0, 0],
      normal: [0, 1, 0],
      radius: 0.4,
      depth: 0.07,
    });
    expect(afterRestoreHit.cumulativeHits).toBe(1);
    expect(geo.attributes.position!.array[centerIdx + 1]!).toBeCloseTo(afterHit1Y, 6);
  });

  it("is bit-for-bit deterministic across identical inputs", () => {
    const a = makeGridPlaneGeometry(2.0, 16);
    const b = makeGridPlaneGeometry(2.0, 16);
    const impact = {
      point: [0.15, 0, -0.1] as const,
      normal: [0.2, 0.95, -0.1] as const,
      radius: 0.5,
      depth: 0.14,
      lateralBulge: 0.2,
    };
    applyPlasticDent(a, impact);
    applyPlasticDent(b, impact);

    expect(Array.from(a.attributes.position!.array)).toEqual(Array.from(b.attributes.position!.array));
    expect(Array.from(a.attributes.normal!.array)).toEqual(Array.from(b.attributes.normal!.array));
    expect(Array.from(a.attributes.color!.array)).toEqual(Array.from(b.attributes.color!.array));
  });
});

describe("FR-02 debris-pool.ts — fixed-capacity InstancedMesh debris pool", () => {
  it("enforces hard capacity caps (24 rigid shards + 64 visual chips) and rejects overflow", () => {
    const { runtime } = createTrackingDebrisRuntime();
    let geoDisposed = false;
    let matDisposed = false;
    const geo: PoolGeometryLike = { dispose: () => { geoDisposed = true; } };
    const mat: PoolMaterialLike = { dispose: () => { matDisposed = true; } };

    // Requesting larger capacities must be hard-clamped to 24 and 64
    const pool = createDebrisPool(runtime, geo, mat, {
      rigidCapacity: 100,
      chipCapacity: 500,
    });

    expect(pool.maxRigidShards).toBe(MAX_RIGID_SHARDS);
    expect(pool.maxVisualChips).toBe(MAX_VISUAL_CHIPS);
    expect(pool.maxTotalInstances).toBe(MAX_TOTAL_DEBRIS_INSTANCES);
    expect(pool.mesh.frustumCulled).toBe(false);
    expect(pool.affectsPhysics).toBe(DEBRIS_POOL_AFFECTS_PHYSICS);
    expect(pool.trajectoryHashInvariant).toBe(DEBRIS_POOL_TRAJECTORY_HASH_INVARIANT);
    expect(pool.visualLabel).toBe(DEBRIS_POOL_VISUAL_LABEL);

    const rigid35: RigidShardPose[] = Array.from({ length: 35 }, (_, i) => ({
      position: [i * 0.1, 1.0, 0],
      quaternion: [0, 0, 0, 1],
      scale: [0.2, 0.2, 0.2],
    }));
    const chips80: VisualChipPose[] = Array.from({ length: 80 }, (_, i) => ({
      position: [0, 0.5, i * 0.05],
      quaternion: [0, 0, 0, 1],
      scale: [0.08, 0.08, 0.08],
      ageS: 0.2,
      maxLifetimeS: 3.0,
    }));

    const stats = pool.syncFromSimulation(rigid35, chips80);
    expect(stats.activeRigidShards).toBe(24);
    expect(stats.rejectedRigidShards).toBe(11);
    expect(stats.activeVisualChips).toBe(64);
    expect(stats.rejectedVisualChips).toBe(16);
    expect(stats.totalActiveInstances).toBe(88);
    expect(pool.mesh.count).toBe(88);

    pool.dispose();
    expect(pool.isDisposed()).toBe(true);
    expect(geoDisposed).toBe(true);
    expect(matDisposed).toBe(true);
  });

  it("performs ZERO Three.js math/mesh heap allocations during per-frame syncFromSimulation", () => {
    const { runtime, allocCounts } = createTrackingDebrisRuntime();
    const geo: PoolGeometryLike = { dispose: () => {} };
    const mat: PoolMaterialLike = { dispose: () => {} };

    const pool = createDebrisPool(runtime, geo, mat);
    const snapshotAfterInit = { ...allocCounts };

    const rigid: RigidShardPose[] = Array.from({ length: 24 }, (_, i) => ({
      position: [i * 0.15, 0.5 + i * 0.05, -0.2],
      quaternion: [0, 0, 0, 1],
      scale: [0.25, 0.22, 0.28],
      colorRgb: [0.7, 0.68, 0.65],
      ageS: 0.5,
      maxLifetimeS: 10.0,
    }));
    const chips: VisualChipPose[] = Array.from({ length: 32 }, (_, i) => ({
      position: [0.1 * i, 0.2, 0.3],
      quaternion: [0, 0, 0, 1],
      scale: [0.06, 0.05, 0.06],
      ageS: 0.5,
      maxLifetimeS: 2.5,
    }));

    // Run 120 simulated frames
    for (let frame = 0; frame < 120; frame++) {
      const s = pool.syncFromSimulation(rigid, chips);
      expect(s.totalActiveInstances).toBe(56);
    }

    expect(allocCounts).toEqual(snapshotAfterInit);
    pool.dispose();
  });

  it("fades out expired or settled sleeping shards smoothly and releases cleanly on dispose()", () => {
    const { runtime } = createTrackingDebrisRuntime();
    const geo: PoolGeometryLike = { dispose: () => {} };
    const mat: PoolMaterialLike = { dispose: () => {} };

    const pool = createDebrisPool(runtime, geo, mat, {
      fadeWindowS: 2.0,
      sleepGraceS: 3.0,
    });

    const shards: RigidShardPose[] = [
      // Active shard
      { position: [0, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], ageS: 1.0, maxLifetimeS: 10.0 },
      // Halfway through lifetime fade window (remaining = 1.0 / 2.0 -> scale = 0.5)
      { position: [1, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], ageS: 9.0, maxLifetimeS: 10.0 },
      // Fully expired -> skipped
      { position: [2, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], ageS: 10.5, maxLifetimeS: 10.0 },
      // Sleeping past grace + fade window -> skipped
      { position: [3, 1, 0], quaternion: [0, 0, 0, 1], scale: [1, 1, 1], sleeping: true, sleepTimeS: 6.0 },
    ];

    const stats = pool.syncFromSimulation(shards);
    expect(stats.activeRigidShards).toBe(2);
    expect(pool.mesh.count).toBe(2);

    const arr = pool.mesh.instanceMatrix.array!;
    // Instance 0: full scale = 1.0
    expect(arr[0]).toBeCloseTo(1.0, 5);
    // Instance 1: faded scale = 0.5
    expect(arr[16]).toBeCloseTo(0.5, 5);

    pool.dispose();
    expect(pool.isDisposed()).toBe(true);
    expect(pool.mesh.count).toBe(0);
    expect(pool.mesh.visible).toBe(false);

    // Syncing after dispose does nothing and reports 0 active
    const afterDispose = pool.syncFromSimulation(shards);
    expect(afterDispose.totalActiveInstances).toBe(0);
    expect(afterDispose.rejectedRigidShards).toBe(shards.length);
  });
});

describe("FR-02 invariant guard — zero gravity/density literals & safety compliance", () => {
  it("contains zero hardcoded gravity or liquid density literals in src/fracture", () => {
    const files = ["mesh-dent.ts", "debris-pool.ts", "index.ts"];
    const forbiddenLiterals = /\b(9\.81|9\.80665|9\.80|9\.8|3\.71|3\.73|3\.72|1\.62|998\.2|1026\.0)\b/;
    const forbiddenSafetyTokens = /\b(explosive|shrapnel|warhead|detonator|fuze)\b/i;

    for (const file of files) {
      const content = readFileSync(resolve(FRACTURE_DIR, file), "utf8");
      expect(content).not.toMatch(forbiddenLiterals);
      expect(content).not.toMatch(forbiddenSafetyTokens);
    }
  });
});
