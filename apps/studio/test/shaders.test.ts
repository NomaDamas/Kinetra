import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  affectsPhysics,
  BREAK_VISUAL_L0_LABEL,
  BREAK_VISUAL_L0_SHORT_LABEL,
  breakPositionZUpToYUp,
  createImpactSparksGroup,
  createRocketPlumeGroup,
  createWaterJetGroup,
  createWaterShaderMaterial,
  createWaterSurfaceMesh,
  DEFAULT_GERSTNER_WAVES,
  IMPACT_FLASH_FRAGMENT_SHADER,
  IMPACT_FLASH_VERTEX_SHADER,
  IMPACT_FX_AFFECTS_PHYSICS,
  IMPACT_FX_TRAJECTORY_HASH_INVARIANT,
  IMPACT_SPARKS_FRAGMENT_SHADER,
  IMPACT_SPARKS_VERTEX_SHADER,
  PLUME_FRAGMENT_SHADER,
  PLUME_SHADER_AFFECTS_PHYSICS,
  PLUME_SHADER_TRAJECTORY_HASH_INVARIANT,
  PLUME_VERTEX_SHADER,
  PLUME_VISUAL_ONLY_LABEL,
  SMOKE_FRAGMENT_SHADER,
  SMOKE_VERTEX_SHADER,
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
  WATER_FRAGMENT_SHADER,
  WATER_JET_FRAGMENT_SHADER,
  WATER_JET_SHADER_AFFECTS_PHYSICS,
  WATER_JET_SHADER_TRAJECTORY_HASH_INVARIANT,
  WATER_JET_VERTEX_SHADER,
  WATER_JET_VISUAL_ONLY_LABEL,
  WATER_SHADER_AFFECTS_PHYSICS,
  WATER_SHADER_TRAJECTORY_HASH_INVARIANT,
  WATER_SPRAY_FRAGMENT_SHADER,
  WATER_SPRAY_VERTEX_SHADER,
  WATER_VERTEX_SHADER,
  type ImpactBreakEventInput,
  type ThreeBufferAttributeLike,
  type ThreeBufferGeometryLike,
  type ThreeColorLike,
  type ThreeGroupLike,
  type ThreeMeshLike,
  type ThreeObject3DLike,
  type ThreePointLightLike,
  type ThreePointsLike,
  type ThreeShaderMaterialLike,
  type ThreeShaderMaterialParams,
  type ThreeShaderRuntime,
  type ThreeUniform,
  type ThreeVector2Like,
  type ThreeVector3Like,
  type ThreeVector4Like,
} from "../src/shaders/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SHADERS_DIR = resolve(TEST_DIR, "..", "src", "shaders");

/** Minimal deterministic Three.js runtime stub for Node/Vitest shader unit testing. */
function createMockThreeRuntime(): ThreeShaderRuntime {
  class MockVec2 implements ThreeVector2Like {
    x: number;
    y: number;
    constructor(x = 0, y = 0) {
      this.x = x;
      this.y = y;
    }
    set(x: number, y: number): this {
      this.x = x;
      this.y = y;
      return this;
    }
  }

  class MockVec3 implements ThreeVector3Like {
    x: number;
    y: number;
    z: number;
    constructor(x = 0, y = 0, z = 0) {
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
    normalize(): this {
      const len = Math.hypot(this.x, this.y, this.z) || 1;
      this.x /= len;
      this.y /= len;
      this.z /= len;
      return this;
    }
  }

  class MockVec4 implements ThreeVector4Like {
    x: number;
    y: number;
    z: number;
    w: number;
    constructor(x = 0, y = 0, z = 0, w = 0) {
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

  class MockColor implements ThreeColorLike {
    r = 1;
    g = 1;
    b = 1;
    constructor(color: string | number = 0xffffff) {
      this.set(color);
    }
    set(color: string | number): this {
      const hex =
        typeof color === "number"
          ? color
          : Number.parseInt(color.replace(/^#/, ""), 16) || 0xffffff;
      this.r = ((hex >> 16) & 255) / 255;
      this.g = ((hex >> 8) & 255) / 255;
      this.b = (hex & 255) / 255;
      return this;
    }
  }

  class MockBufferAttribute implements ThreeBufferAttributeLike {
    array: Float32Array;
    itemSize: number;
    needsUpdate = false;
    constructor(array: Float32Array, itemSize: number) {
      this.array = array;
      this.itemSize = itemSize;
    }
  }

  class MockGeometry implements ThreeBufferGeometryLike {
    attributes: Record<string, ThreeBufferAttributeLike> = {};
    disposed = false;
    rotatedX = 0;
    translated: [number, number, number] = [0, 0, 0];
    setAttribute(name: string, attribute: ThreeBufferAttributeLike): this {
      this.attributes[name] = attribute;
      return this;
    }
    rotateX(angle: number): this {
      this.rotatedX += angle;
      return this;
    }
    translate(x: number, y: number, z: number): this {
      this.translated = [x, y, z];
      return this;
    }
    dispose(): void {
      this.disposed = true;
    }
  }

  class MockShaderMaterial implements ThreeShaderMaterialLike {
    vertexShader: string;
    fragmentShader: string;
    uniforms: Record<string, ThreeUniform>;
    transparent: boolean;
    depthWrite: boolean;
    blending: number;
    side: number;
    disposed = false;
    constructor(params: ThreeShaderMaterialParams) {
      this.vertexShader = params.vertexShader;
      this.fragmentShader = params.fragmentShader;
      this.uniforms = params.uniforms;
      this.transparent = params.transparent ?? false;
      this.depthWrite = params.depthWrite ?? true;
      this.blending = params.blending ?? 1;
      this.side = params.side ?? 0;
    }
    dispose(): void {
      this.disposed = true;
    }
  }

  class MockObject3D implements ThreeObject3DLike {
    name = "";
    visible = true;
    position = new MockVec3();
    rotation = { x: 0, y: 0, z: 0 };
    scale = new MockVec3(1, 1, 1);
    userData: Record<string, unknown> = {};
    children: ThreeObject3DLike[] = [];
    add(...objects: ThreeObject3DLike[]): this {
      this.children.push(...objects);
      return this;
    }
  }

  class MockMesh extends MockObject3D implements ThreeMeshLike {
    geometry: ThreeBufferGeometryLike;
    material: ThreeShaderMaterialLike;
    receiveShadow = false;
    castShadow = false;
    renderOrder = 0;
    constructor(geometry: ThreeBufferGeometryLike, material: ThreeShaderMaterialLike) {
      super();
      this.geometry = geometry;
      this.material = material;
    }
  }

  class MockPoints extends MockObject3D implements ThreePointsLike {
    geometry: ThreeBufferGeometryLike;
    material: ThreeShaderMaterialLike;
    renderOrder = 0;
    constructor(geometry: ThreeBufferGeometryLike, material: ThreeShaderMaterialLike) {
      super();
      this.geometry = geometry;
      this.material = material;
    }
  }

  class MockGroup extends MockObject3D implements ThreeGroupLike {}

  class MockPointLight extends MockObject3D implements ThreePointLightLike {
    color: ThreeColorLike;
    intensity: number;
    distance: number;
    decay: number;
    constructor(color: number | string = 0xffffff, intensity = 1, distance = 0, decay = 2) {
      super();
      this.color = new MockColor(color);
      this.intensity = intensity;
      this.distance = distance;
      this.decay = decay;
    }
  }

  return {
    Vector2: MockVec2,
    Vector3: MockVec3,
    Vector4: MockVec4,
    Color: MockColor,
    ShaderMaterial: MockShaderMaterial,
    BufferGeometry: MockGeometry,
    BufferAttribute: MockBufferAttribute,
    PlaneGeometry: MockGeometry,
    CylinderGeometry: MockGeometry,
    SphereGeometry: MockGeometry,
    Mesh: MockMesh,
    Points: MockPoints,
    Group: MockGroup,
    PointLight: MockPointLight,
    DoubleSide: 2,
    FrontSide: 0,
    AdditiveBlending: 2,
    NormalBlending: 1,
  };
}

function assertBalancedBraces(glsl: string, label: string): void {
  let depth = 0;
  for (const ch of glsl) {
    if (ch === "{") depth += 1;
    else if (ch === "}") depth -= 1;
    expect(depth, `${label} unbalanced closing brace`).toBeGreaterThanOrEqual(0);
  }
  expect(depth, `${label} unbalanced braces`).toBe(0);
}

describe("A1-02 GLSL Shaders — structure, uniforms, determinism, honesty & invariance", () => {
  it("validates GLSL vertex and fragment shader syntax invariants for all 4 shader families", () => {
    const vertexShaders: readonly [string, string][] = [
      ["water.vert", WATER_VERTEX_SHADER],
      ["plume.vert", PLUME_VERTEX_SHADER],
      ["smoke.vert", SMOKE_VERTEX_SHADER],
      ["water-jet.vert", WATER_JET_VERTEX_SHADER],
      ["water-spray.vert", WATER_SPRAY_VERTEX_SHADER],
      ["impact-sparks.vert", IMPACT_SPARKS_VERTEX_SHADER],
      ["impact-flash.vert", IMPACT_FLASH_VERTEX_SHADER],
    ];
    const fragmentShaders: readonly [string, string][] = [
      ["water.frag", WATER_FRAGMENT_SHADER],
      ["plume.frag", PLUME_FRAGMENT_SHADER],
      ["smoke.frag", SMOKE_FRAGMENT_SHADER],
      ["water-jet.frag", WATER_JET_FRAGMENT_SHADER],
      ["water-spray.frag", WATER_SPRAY_FRAGMENT_SHADER],
      ["impact-sparks.frag", IMPACT_SPARKS_FRAGMENT_SHADER],
      ["impact-flash.frag", IMPACT_FLASH_FRAGMENT_SHADER],
    ];

    for (const [name, src] of vertexShaders) {
      expect(src, `${name} must declare main()`).toContain("void main()");
      expect(src, `${name} must assign gl_Position`).toContain("gl_Position");
      assertBalancedBraces(src, name);
    }

    for (const [name, src] of fragmentShaders) {
      expect(src, `${name} must declare main()`).toContain("void main()");
      expect(src, `${name} must assign gl_FragColor`).toContain("gl_FragColor");
      assertBalancedBraces(src, name);
    }
  });

  it("constructs water Gerstner/Fresnel/wake shader with FL-04a honesty labels and deterministic updates", () => {
    const THREE = createMockThreeRuntime();
    const { material } = createWaterShaderMaterial(THREE);
    expect(material.vertexShader).toContain("applyGerstnerWave");
    expect(material.vertexShader).toContain("evaluateVesselWake");
    expect(material.fragmentShader).toContain("fresnel");
    expect(material.fragmentShader).toContain("uFoamThreshold");

    expect(affectsPhysics).toBe(false);
    expect(WATER_SHADER_AFFECTS_PHYSICS).toBe(false);
    expect(WATER_SHADER_TRAJECTORY_HASH_INVARIANT).toBe(true);
    expect(DEFAULT_GERSTNER_WAVES).toHaveLength(4);

    // Total steepness must remain < 1.0 so Gerstner wave crests never self-intersect
    const steepnessSum = DEFAULT_GERSTNER_WAVES.reduce((acc, w) => acc + w.steepness, 0);
    expect(steepnessSum).toBeLessThan(1.0);

    const water = createWaterSurfaceMesh(THREE, {
      widthM: 20,
      depthM: 20,
      surfaceY: 0.5,
      vesselPos: [1, 2],
      vesselVel: [2.5, 0],
    });

    expect(water.affectsPhysics).toBe(false);
    expect(water.trajectoryHashInvariant).toBe(true);
    expect(water.visualOnlyLabel).toBe(VISUAL_WAVES_MODEL_LABEL);
    expect(water.honestyNotice).toBe(VISUAL_WAVES_HONESTY_NOTICE);
    expect(water.mesh.userData.affectsPhysics).toBe(false);
    expect(water.mesh.userData.visualOnlyLabel).toBe("시각 전용: 파도");
    expect(water.mesh.userData.honestyNotice).toBe("파도: 시각 전용(물리 수면은 평면)");

    // Required uniforms bound
    for (const key of [
      "uTime",
      "uWave0",
      "uWave1",
      "uWave2",
      "uWave3",
      "uWaveSpeeds",
      "uVesselPos",
      "uVesselVel",
      "uSkyColor",
      "uDeepColor",
      "uShallowColor",
      "uSunDir",
      "uFoamThreshold",
    ]) {
      expect(water.material.uniforms[key], `missing uniform ${key}`).toBeDefined();
    }

    water.update({
      timeSec: 3.25,
      vesselPos: [4.5, -1.2],
      vesselVel: [3.2, 0.8],
      sunDir: [1, 2, 1],
      foamThreshold: 0.5,
    });

    expect(water.uniforms.uTime.value).toBe(3.25);
    expect(water.uniforms.uVesselPos.value.x).toBe(4.5);
    expect(water.uniforms.uVesselPos.value.y).toBe(-1.2);
    expect(water.uniforms.uVesselVel.value.x).toBe(3.2);
    expect(water.uniforms.uVesselVel.value.y).toBe(0.8);
    expect(water.uniforms.uFoamThreshold.value).toBe(0.5);
    const sunLen = Math.hypot(
      water.uniforms.uSunDir.value.x,
      water.uniforms.uSunDir.value.y,
      water.uniforms.uSunDir.value.z,
    );
    expect(sunLen).toBeCloseTo(1, 5);

    expect(() => water.update({ timeSec: Number.NaN })).toThrow();
    water.dispose();
  });

  it("constructs rocket plume shader with Mach diamonds, vacuum expansion, smoke & synced PointLight", () => {
    const THREE = createMockThreeRuntime();
    const plume = createRocketPlumeGroup(THREE, {
      nozzleRadiusM: 0.3,
      plumeLengthM: 4.0,
      throttle: 1.0,
      ambientPressureRatio: 1.0,
      smokeParticleCount: 48,
      lightMaxIntensity: 20,
    });

    expect(PLUME_SHADER_AFFECTS_PHYSICS).toBe(false);
    expect(PLUME_SHADER_TRAJECTORY_HASH_INVARIANT).toBe(true);
    expect(plume.affectsPhysics).toBe(false);
    expect(plume.trajectoryHashInvariant).toBe(true);
    expect(plume.visualOnlyLabel).toBe(PLUME_VISUAL_ONLY_LABEL);
    expect(plume.group.children).toHaveLength(4);
    expect(plume.material.blending).toBe(THREE.AdditiveBlending);

    // Deterministic update at sea-level vs vacuum
    plume.update({ timeSec: 1.5, throttle: 0.85, ambientPressureRatio: 1.0 });
    const lightSeaLevel = plume.groundLight.intensity;
    expect(plume.uniforms.uThrottle.value).toBe(0.85);
    expect(plume.uniforms.uAmbientPressureRatio.value).toBe(1.0);
    expect(plume.coreUniforms.uAmbientPressureRatio.value).toBe(1.0);
    expect(plume.smokeUniforms.uAmbientPressureRatio.value).toBe(1.0);
    expect(lightSeaLevel).toBeGreaterThan(0);

    // Identical timeSec produces bit-identical light intensity (deterministic flicker)
    plume.update({ timeSec: 1.5, throttle: 0.85, ambientPressureRatio: 0.0 });
    expect(plume.uniforms.uAmbientPressureRatio.value).toBe(0.0);
    expect(plume.groundLight.intensity).toBe(lightSeaLevel);

    // Throttle cut-off hides plume & extinguishes ground light
    plume.update({ timeSec: 2.0, throttle: 0.0 });
    expect(plume.outerCone.visible).toBe(false);
    expect(plume.innerCore.visible).toBe(false);
    expect(plume.smokePoints.visible).toBe(false);
    expect(plume.groundLight.intensity).toBe(0);

    // Deterministic smoke attribute seeding across two fresh instances
    const plumeA = createRocketPlumeGroup(THREE, { smokeParticleCount: 32 });
    const plumeB = createRocketPlumeGroup(THREE, { smokeParticleCount: 32 });
    expect(Array.from(plumeA.smokePoints.geometry.attributes!.aSeed!.array)).toEqual(
      Array.from(plumeB.smokePoints.geometry.attributes!.aSeed!.array),
    );

    plume.dispose();
    plumeA.dispose();
    plumeB.dispose();
  });

  it("constructs two-phase water-rocket jet shader and transitions cleanly across water/air/off phases", () => {
    const THREE = createMockThreeRuntime();
    const jet = createWaterJetGroup(THREE, {
      phase: "water",
      massFlowNorm: 0.95,
      sprayParticleCount: 64,
    });

    expect(WATER_JET_SHADER_AFFECTS_PHYSICS).toBe(false);
    expect(WATER_JET_SHADER_TRAJECTORY_HASH_INVARIANT).toBe(true);
    expect(jet.affectsPhysics).toBe(false);
    expect(jet.trajectoryHashInvariant).toBe(true);
    expect(jet.visualOnlyLabel).toBe(WATER_JET_VISUAL_ONLY_LABEL);
    expect(jet.getPhase()).toBe("water");
    expect(jet.coreUniforms.uPhaseBlend.value).toBe(1.0);
    expect(jet.coreColumn.visible).toBe(true);

    // Transition to air blow-down mist phase
    jet.update({ timeSec: 0.8, phase: "air", massFlowNorm: 0.6 });
    expect(jet.getPhase()).toBe("air");
    expect(jet.coreUniforms.uPhaseBlend.value).toBe(0.0);
    expect(jet.dropletUniforms.uPhaseBlend.value).toBe(0.0);
    expect(jet.coreUniforms.uMassFlow.value).toBe(0.6);
    expect(jet.coreColumn.visible).toBe(true);
    expect(jet.sprayCone.visible).toBe(true);

    // Transition to off phase
    jet.update({ timeSec: 1.4, phase: "off", massFlowNorm: 0.5 });
    expect(jet.getPhase()).toBe("off");
    expect(jet.coreUniforms.uMassFlow.value).toBe(0);
    expect(jet.coreColumn.visible).toBe(false);
    expect(jet.sprayCone.visible).toBe(false);
    expect(jet.dropletPoints.visible).toBe(false);

    jet.dispose();
  });

  it("integrates impact sparks & flash shader with RecordedBreakEvent and preserves BREAK_VISUAL_L0_LABEL", () => {
    const THREE = createMockThreeRuntime();
    const sparks = createImpactSparksGroup(THREE, {
      sparkCount: 64,
      breakConfig: { flashDurationS: 0.5 },
      sparkLifetimeS: 0.9,
      seedKey: "break:axle_front@120",
    });

    expect(IMPACT_FX_AFFECTS_PHYSICS).toBe(false);
    expect(IMPACT_FX_TRAJECTORY_HASH_INVARIANT).toBe(true);
    expect(sparks.affectsPhysics).toBe(false);
    expect(sparks.trajectoryHashInvariant).toBe(true);
    expect(sparks.visualL0Label).toBe(BREAK_VISUAL_L0_LABEL);
    expect(sparks.visualL0ShortLabel).toBe(BREAK_VISUAL_L0_SHORT_LABEL);
    expect(sparks.group.userData.visualL0Label).toBe(BREAK_VISUAL_L0_LABEL);
    expect(sparks.flashDurationS).toBe(0.5);

    const mockBreakEvent: ImpactBreakEventInput = {
      id: "break:axle_front@120",
      jointId: "axle_front",
      simTimeS: 2.0,
      loadN: 42.0,
      thresholdN: 20.0,
      loadRatio: 2.1,
      location: {
        jointId: "axle_front",
        jointKind: "hinge",
        worldPosition: { x: 1.5, y: -2.0, z: 0.4 },
        parentInstanceId: "chassis",
        childInstanceId: "wheel_fl",
        parentBodyId: "body_chassis",
        childBodyId: "body_wheel_fl",
        resolutionSource: "snap_midpoint",
      },
    };

    // Before event time: inactive
    expect(sparks.syncFromBreakEvents([mockBreakEvent], 1.5)).toBeNull();
    expect(sparks.sparkPoints.visible).toBe(false);
    expect(sparks.flashMesh.visible).toBe(false);

    // During flash & spark window (t = 2.15s -> age = 0.15s)
    const active = sparks.syncFromBreakEvents([mockBreakEvent], 2.15);
    expect(active?.id).toBe(mockBreakEvent.id);
    expect(sparks.getActiveEventId()).toBe(mockBreakEvent.id);
    expect(sparks.sparkPoints.visible).toBe(true);
    expect(sparks.flashMesh.visible).toBe(true);
    expect(sparks.sparkUniforms.uAge.value).toBeCloseTo(0.15, 6);
    expect(sparks.flashUniforms.uProgress.value).toBeCloseTo(0.3, 6);

    // Kinetra Z-up { x: 1.5, y: -2.0, z: 0.4 } -> Three.js Y-up [1.5, 0.4, 2.0]
    expect(breakPositionZUpToYUp(mockBreakEvent.location.worldPosition)).toEqual([1.5, 0.4, 2.0]);
    expect(sparks.group.position.x).toBe(1.5);
    expect(sparks.group.position.y).toBe(0.4);
    expect(sparks.group.position.z).toBe(2.0);

    // After flash expiry (0.5s) but before spark lifetime expiry (0.9s): flash off, sparks on
    sparks.syncFromBreakEvents([mockBreakEvent], 2.65);
    expect(sparks.flashMesh.visible).toBe(false);
    expect(sparks.sparkPoints.visible).toBe(true);

    // After spark expiry: both off
    expect(sparks.syncFromBreakEvents([mockBreakEvent], 3.1)).toBeNull();
    expect(sparks.flashMesh.visible).toBe(false);
    expect(sparks.sparkPoints.visible).toBe(false);

    // Deterministic spark burst velocities for same seedKey
    const sparksClone = createImpactSparksGroup(THREE, {
      sparkCount: 64,
      seedKey: "break:axle_front@120",
    });
    expect(Array.from(sparks.sparkPoints.geometry.attributes!.aVelocity!.array)).toEqual(
      Array.from(sparksClone.sparkPoints.geometry.attributes!.aVelocity!.array),
    );

    sparks.dispose();
    sparksClone.dispose();
  });

  it("contains zero hardcoded planetary gravity or liquid density literals across apps/studio/src/shaders/", () => {
    const shaderFiles = [
      "types.ts",
      "water-shader.ts",
      "plume-shader.ts",
      "water-jet-shader.ts",
      "impact-fx-shader.ts",
      "index.ts",
    ];
    const gravityTargets = [9.80665, 3.73, 1.62];
    const densityTargets = [998.2072, 1026.021];
    const numberRe = /(?<![\w.])(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?![\w.])/g;

    for (const file of shaderFiles) {
      const src = readFileSync(resolve(SHADERS_DIR, file), "utf8");
      // Strip single-line and block comments before checking numeric literals (includes GLSL template strings!)
      const uncommented = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      for (const match of uncommented.matchAll(numberRe)) {
        const val = Number.parseFloat(match[1]!);
        if (!Number.isFinite(val)) continue;
        for (const g of gravityTargets) {
          expect(
            Math.abs(val - g) <= 0.015 * g,
            `${file} contains gravity-like literal ${match[1]} (near ${g})`,
          ).toBe(false);
        }
        for (const d of densityTargets) {
          expect(
            Math.abs(val - d) <= 0.003 * d,
            `${file} contains liquid-density-like literal ${match[1]} (near ${d})`,
          ).toBe(false);
        }
      }
    }
  });
});
