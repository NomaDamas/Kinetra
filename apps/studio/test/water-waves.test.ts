import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body, Liquid } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { createDefaultCamera, length3, type ViewportSize } from "../src/viewport/index.ts";
import {
  normalizeWaterBody,
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
  type NormalizedWaterBody,
  type WaterBodySpec,
} from "../src/water/contract.ts";
import {
  DEFAULT_WAVE_COMPONENTS,
  MAX_WAVE_SEGMENTS,
  MIN_WAVE_SEGMENTS,
  normalizeWaveComponents,
  PROCEDURAL_WATER_MATERIAL_PROVENANCE,
  summarizeWaveFrameTimingsMs,
  verifyWaveTrajectoryInvariance,
  WATER_WAVE_HONESTY_NOTICE,
  WATER_WAVE_VISUAL_ONLY_LABEL,
  WaterWaveRenderer,
  type PhysicalWaterBodyPayload,
} from "../src/water/waves.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

function loadLiquidJson(id: "freshwater" | "seawater"): Liquid {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "liquids", `${id}.json`), "utf8"),
  ) as Liquid;
}

function loadBodyJson(planet: "earth" | "mars" | "moon"): Body {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8"),
  ) as Body;
}

function makeTestWaterBody(overrides: Partial<WaterBodySpec> = {}): WaterBodySpec {
  return {
    id: "wave_test_basin",
    name: "시험 수조",
    liquidId: "seawater",
    placement: { x: 1.5, y: -0.5, yaw: 0 },
    lengthM: 8,
    widthM: 6,
    surfaceElevationM: 0.25,
    depthM: 2.5,
    ...overrides,
  };
}

/**
 * Deterministic vertical buoyancy-plus-drag trajectory runner using physical constants read
 * strictly from `Body` and `PhysicalWaterBodyPayload` (no hardcoded gravity or density literals).
 */
function simulateFloatingBoxTrajectoryHash(
  payload: readonly PhysicalWaterBodyPayload[],
  gravityMps2: number,
  steps = 40,
  dtSec = 0.02,
): string {
  const wb = payload[0]!;
  const boxSideM = 0.6;
  const boxAreaM2 = boxSideM * boxSideM;
  const boxVolumeM3 = boxAreaM2 * boxSideM;
  const boxMassKg = wb.densityKgPerM3 * boxVolumeM3 * 0.55;
  const dragCoeff = 0.8;

  let z = wb.surfaceElevationM + 0.35;
  let vz = 0;
  const samples: number[] = [];

  for (let step = 0; step < steps; step += 1) {
    const bottomZ = z - boxSideM * 0.5;
    const submergedDepth = Math.max(0, Math.min(boxSideM, wb.surfaceElevationM - bottomZ));
    const submergedVolume = boxAreaM2 * submergedDepth;
    const buoyancyN = wb.densityKgPerM3 * gravityMps2 * submergedVolume;
    const weightN = boxMassKg * gravityMps2;
    const dragN =
      submergedDepth > 0
        ? -0.5 * wb.densityKgPerM3 * dragCoeff * boxAreaM2 * vz * Math.abs(vz)
        : 0;
    const az = (buoyancyN - weightN + dragN) / boxMassKg;
    vz += az * dtSec;
    z += vz * dtSec;
    samples.push(Math.round(z * 1e6), Math.round(vz * 1e6));
  }

  return createHash("sha256")
    .update(JSON.stringify({ waterId: wb.id, z0: wb.surfaceElevationM, rho: wb.densityKgPerM3, samples }))
    .digest("hex");
}

describe("FL-04a WaterWaveRenderer — visual-only labels, determinism, and geometry", () => {
  it("exposes explicit '시각 전용' labels and honesty notice, and never affects physics", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeTestWaterBody(), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 14, target: { x: 1.5, y: -0.5, z: 0 } });

    const rendererOn = new WaterWaveRenderer({ enabled: true });
    expect(rendererOn.affectsPhysics).toBe(false);
    expect(rendererOn.visualOnlyLabel).toBe(VISUAL_WAVES_MODEL_LABEL);
    expect(rendererOn.visualOnlyLabel).toContain("시각 전용");
    expect(rendererOn.honestyNotice).toBe(VISUAL_WAVES_HONESTY_NOTICE);
    expect(WATER_WAVE_VISUAL_ONLY_LABEL).toBe("시각 전용: 파도");
    expect(WATER_WAVE_HONESTY_NOTICE).toBe("파도: 시각 전용(물리 수면은 평면)");

    const frameOn = rendererOn.renderFrame(wb, camera, VIEWPORT, 1.5);
    expect(frameOn.affectsPhysics).toBe(false);
    expect(frameOn.wavesEnabled).toBe(true);
    expect(frameOn.visualOnlyLabel).toBe("시각 전용: 파도");
    expect(frameOn.honestyNotice).toBe("파도: 시각 전용(물리 수면은 평면)");
    expect(frameOn.mesh.affectsPhysics).toBe(false);
    expect(frameOn.mesh.visualOnlyLabel).toBe("시각 전용: 파도");
    expect(frameOn.mesh.honestyNotice).toBe("파도: 시각 전용(물리 수면은 평면)");
    expect(frameOn.mesh.materialProvenance).toEqual(PROCEDURAL_WATER_MATERIAL_PROVENANCE);
    expect(frameOn.mesh.materialProvenance.externalAssetsRequired).toEqual([]);

    const rendererOff = rendererOn.withConfig({ enabled: false });
    expect(rendererOff.affectsPhysics).toBe(false);
    expect(rendererOff.honestyNotice).toBeNull();

    const frameOff = rendererOff.renderFrame(wb, camera, VIEWPORT, 1.5);
    expect(frameOff.wavesEnabled).toBe(false);
    expect(frameOff.honestyNotice).toBeNull();
    expect(frameOff.ribbons).toEqual([]);
    expect(frameOff.mesh.maxVerticalDisplacementM).toBe(0);
    for (const v of frameOff.mesh.vertices) {
      expect(v.displacement).toEqual({ x: 0, y: 0, z: 0 });
      expect(v.displayPoint).toEqual(v.physicalPoint);
      expect(v.normal).toEqual({ x: 0, y: 0, z: 1 });
      expect(v.crestFactor).toBe(0);
    }
  });

  it("is bit-for-bit deterministic across repeated evaluations in both Gerstner and sine modes", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeTestWaterBody({ placement: { x: 2, y: 3, yaw: Math.PI / 5 } }), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 16, target: { x: 2, y: 3, z: 0 } });

    for (const mode of ["gerstner", "sine"] as const) {
      const r1 = new WaterWaveRenderer({ enabled: true, mode, segmentsX: 10, segmentsY: 8 });
      const r2 = new WaterWaveRenderer({ enabled: true, mode, segmentsX: 10, segmentsY: 8 });

      const f1 = r1.renderFrame(wb, camera, VIEWPORT, 2.35);
      const f2 = r2.renderFrame(wb, camera, VIEWPORT, 2.35);

      expect(f1).toEqual(f2);
      expect(JSON.stringify(f1)).toBe(JSON.stringify(f2));
      expect(f1.mesh.vertices).toHaveLength(11 * 9);
      expect(f1.mesh.indices).toHaveLength(10 * 8 * 6);
      expect(f1.ribbons).toHaveLength(7);
      for (const ribbon of f1.ribbons) {
        expect(ribbon.pathD.startsWith("M")).toBe(true);
        expect(ribbon.pathD).toContain(" L");
      }
    }
  });

  it("computes analytical vertical sine displacement & normals with zero horizontal drift", () => {
    const earth = loadBodyJson("earth");
    const freshwater = loadLiquidJson("freshwater");
    const wb = normalizeWaterBody(
      makeTestWaterBody({ liquidId: "freshwater", placement: { x: 0, y: 0, yaw: 0 }, surfaceElevationM: 1.0, depthM: 4.0 }),
      freshwater,
      earth,
    );

    const wavelengthM = 4.0;
    const amplitudeM = 0.08;
    const omega = 2.0;
    const renderer = new WaterWaveRenderer({
      enabled: true,
      mode: "sine",
      components: [
        {
          dirX: 1,
          dirY: 0,
          wavelengthM,
          amplitudeM,
          steepness: 0.5,
          phaseSpeedRadPerSec: omega,
          phaseOffsetRad: 0,
        },
      ],
    });

    const lx = 1.0;
    const ly = 0.5;
    const t = 0.25;
    const sample = renderer.sampleAt(wb, lx, ly, t);

    const k = (2 * Math.PI) / wavelengthM;
    const theta = k * lx - omega * t;
    const expectedDz = amplitudeM * Math.sin(theta);
    const expectedSlopeX = amplitudeM * k * Math.cos(theta);
    const invNorm = 1 / Math.hypot(-expectedSlopeX, 1);

    expect(sample.physicalPoint).toEqual({ x: lx, y: ly, z: 1.0 });
    expect(sample.displacement.x).toBe(0);
    expect(sample.displacement.y).toBe(0);
    expect(sample.displacement.z).toBeCloseTo(expectedDz, 10);
    expect(sample.displayPoint.z).toBeCloseTo(1.0 + expectedDz, 10);
    expect(sample.normal.x).toBeCloseTo(-expectedSlopeX * invNorm, 10);
    expect(sample.normal.y).toBeCloseTo(0, 10);
    expect(sample.normal.z).toBeCloseTo(invNorm, 10);
    expect(length3(sample.normal)).toBeCloseTo(1, 10);
  });

  it("produces trochoidal horizontal+vertical Gerstner displacement, unit upward normals, and yaw rotation", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wbUnrotated = normalizeWaterBody(
      makeTestWaterBody({ placement: { x: 0, y: 0, yaw: 0 } }),
      seawater,
      earth,
    );
    const wbRotated = normalizeWaterBody(
      makeTestWaterBody({ placement: { x: 0, y: 0, yaw: Math.PI / 2 } }),
      seawater,
      earth,
    );

    const renderer = new WaterWaveRenderer({
      enabled: true,
      mode: "gerstner",
      segmentsX: 12,
      segmentsY: 8,
      components: DEFAULT_WAVE_COMPONENTS,
    });

    const meshT0 = renderer.buildMesh(wbUnrotated, 0);
    const meshT1 = renderer.buildMesh(wbUnrotated, 0.75);

    expect(meshT0.maxVerticalDisplacementM).toBeGreaterThan(0.01);
    expect(meshT1.maxVerticalDisplacementM).toBeGreaterThan(0.01);

    // Gerstner waves have non-zero horizontal displacement and advance over time
    const hasHorizDisp = meshT0.vertices.some(
      (v) => Math.hypot(v.displacement.x, v.displacement.y) > 1e-4,
    );
    expect(hasHorizDisp).toBe(true);

    const movedOverTime = meshT0.vertices.some(
      (v, idx) => Math.abs(v.displayPoint.z - meshT1.vertices[idx]!.displayPoint.z) > 1e-4,
    );
    expect(movedOverTime).toBe(true);

    // Every physical point stays flat at surfaceElevationM and every normal is unit upward
    for (const v of meshT0.vertices) {
      expect(v.physicalPoint.z).toBe(wbUnrotated.surfaceElevationM);
      expect(v.normal.z).toBeGreaterThan(0);
      expect(length3(v.normal)).toBeCloseTo(1, 8);
      expect(v.crestFactor).toBeGreaterThanOrEqual(-1);
      expect(v.crestFactor).toBeLessThanOrEqual(1);
    }

    // Rotating the water body by +90 deg rotates world displacement & normal by +90 deg around +Z
    const s0 = renderer.sampleAt(wbUnrotated, 1.2, -0.8, 0.9);
    const s90 = renderer.sampleAt(wbRotated, 1.2, -0.8, 0.9);
    expect(s90.displacement.x).toBeCloseTo(-s0.displacement.y, 10);
    expect(s90.displacement.y).toBeCloseTo(s0.displacement.x, 10);
    expect(s90.displacement.z).toBeCloseTo(s0.displacement.z, 10);
    expect(s90.normal.x).toBeCloseTo(-s0.normal.y, 10);
    expect(s90.normal.y).toBeCloseTo(s0.normal.x, 10);
    expect(s90.normal.z).toBeCloseTo(s0.normal.z, 10);
  });

  it("clamps visual crest height by depth fraction and scales summed steepness to avoid crest loops", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const shallowBasin = normalizeWaterBody(
      makeTestWaterBody({ depthM: 0.4, surfaceElevationM: 0.0 }),
      seawater,
      earth,
    );

    const renderer = new WaterWaveRenderer({
      enabled: true,
      mode: "gerstner",
      maxDepthAmplitudeFraction: 0.2,
      components: [
        { dirX: 1, dirY: 0, wavelengthM: 2.0, amplitudeM: 1.5, steepness: 0.8, phaseSpeedRadPerSec: 1.5 },
        { dirX: 0, dirY: 1, wavelengthM: 1.5, amplitudeM: 1.5, steepness: 0.8, phaseSpeedRadPerSec: 2.0 },
      ],
    });

    const totalSteepness = renderer.components.reduce((acc, c) => acc + c.steepness, 0);
    expect(totalSteepness).toBeLessThanOrEqual(0.95 + 1e-12);

    const mesh = renderer.buildMesh(shallowBasin, 0.4);
    expect(mesh.maxVerticalDisplacementM).toBeLessThanOrEqual(shallowBasin.depthM * 0.2 + 1e-9);
    for (const v of mesh.vertices) {
      expect(v.displayPoint.z).toBeGreaterThan(shallowBasin.bedElevationM);
      expect(v.normal.z).toBeGreaterThan(0);
    }
  });
});

describe("FL-04a trajectory-hash invariance (waves ON vs waves OFF)", () => {
  it("produces identical trajectory hashes and physical payloads with waves ON vs OFF", () => {
    const earth = loadBodyJson("earth");
    const mars = loadBodyJson("mars");
    const seawater = loadLiquidJson("seawater");
    const freshwater = loadLiquidJson("freshwater");

    const earthWater = normalizeWaterBody(makeTestWaterBody(), seawater, earth);
    const marsWater = normalizeWaterBody(
      makeTestWaterBody({ id: "mars_basin", liquidId: "freshwater", surfaceElevationM: -0.1 }),
      freshwater,
      mars,
    );
    const waterBodies: readonly NormalizedWaterBody[] = [earthWater, marsWater];
    const snapshotBefore = JSON.stringify(waterBodies);

    const rendererOn = new WaterWaveRenderer({
      enabled: true,
      mode: "gerstner",
      segmentsX: 16,
      segmentsY: 12,
    });

    const report = verifyWaveTrajectoryInvariance(
      waterBodies,
      (payload) => simulateFloatingBoxTrajectoryHash(payload, earth.gravity.value),
      rendererOn,
      3.14,
    );

    expect(report.invariant).toBe(true);
    expect(report.wavesOnTrajectoryHash).toBe(report.wavesOffTrajectoryHash);
    expect(report.wavesOnPhysicalPayloadJson).toBe(report.wavesOffPhysicalPayloadJson);
    // Rendering waves never mutates NormalizedWaterBody inputs
    expect(JSON.stringify(waterBodies)).toBe(snapshotBefore);

    // Control check: changing actual physical surfaceElevationM MUST change the trajectory hash
    const alteredWater = normalizeWaterBody(
      makeTestWaterBody({ surfaceElevationM: earthWater.surfaceElevationM + 0.15 }),
      seawater,
      earth,
    );
    const alteredPayload = rendererOn.extractPhysicalWaterPayload([alteredWater, marsWater]);
    const alteredHash = simulateFloatingBoxTrajectoryHash(alteredPayload, earth.gravity.value);
    expect(alteredHash).not.toBe(report.wavesOffTrajectoryHash);
  });
});

describe("FL-04a input validation, frame-rate summary, and source hygiene", () => {
  it("validates wave components, clamps segment counts, and summarizes frame timings", () => {
    expect(() =>
      normalizeWaveComponents([
        { dirX: 0, dirY: 0, wavelengthM: 2, amplitudeM: 0.05, phaseSpeedRadPerSec: 1 },
      ]),
    ).toThrow(/non-zero/);
    expect(() =>
      normalizeWaveComponents([
        { dirX: 1, dirY: 0, wavelengthM: 0, amplitudeM: 0.05, phaseSpeedRadPerSec: 1 },
      ]),
    ).toThrow(/wavelengthM/);
    expect(() =>
      normalizeWaveComponents([
        { dirX: 1, dirY: 0, wavelengthM: 2, amplitudeM: -0.01, phaseSpeedRadPerSec: 1 },
      ]),
    ).toThrow(/amplitudeM/);
    expect(() =>
      normalizeWaveComponents([
        { dirX: 1, dirY: 0, wavelengthM: 2, amplitudeM: 0.05, steepness: 1.5, phaseSpeedRadPerSec: 1 },
      ]),
    ).toThrow(/steepness/);

    const clampedLow = new WaterWaveRenderer({ enabled: true, segmentsX: 0, segmentsY: -5 });
    expect(clampedLow.segmentsX).toBe(MIN_WAVE_SEGMENTS);
    expect(clampedLow.segmentsY).toBe(MIN_WAVE_SEGMENTS);

    const clampedHigh = new WaterWaveRenderer({ enabled: true, segmentsX: 500, segmentsY: 999 });
    expect(clampedHigh.segmentsX).toBe(MAX_WAVE_SEGMENTS);
    expect(clampedHigh.segmentsY).toBe(MAX_WAVE_SEGMENTS);

    const summary = summarizeWaveFrameTimingsMs([1.2, 1.4, 1.6, 1.8]);
    expect(summary.frameCount).toBe(4);
    expect(summary.totalMs).toBeCloseTo(6.0, 10);
    expect(summary.meanFrameMs).toBeCloseTo(1.5, 10);
    expect(summary.maxFrameMs).toBe(1.8);
    expect(summary.estimatedFps).toBeCloseTo(1000 / 1.5, 6);

    expect(() => summarizeWaveFrameTimingsMs([])).toThrow(/at least one/);
    expect(() => summarizeWaveFrameTimingsMs([-1])).toThrow(/finite and >= 0/);
  });

  it("renders 60 consecutive animation frames well within a 60 FPS frame budget", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeTestWaterBody(), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 14, target: { x: 1.5, y: -0.5, z: 0 } });
    const renderer = new WaterWaveRenderer({ enabled: true, mode: "gerstner" });

    const timingsMs: number[] = [];
    for (let frame = 0; frame < 60; frame += 1) {
      const t0 = performance.now();
      const rendered = renderer.renderFrame(wb, camera, VIEWPORT, frame / 60);
      const dt = performance.now() - t0;
      timingsMs.push(dt);
      expect(rendered.ribbons.length).toBeGreaterThan(0);
      expect(rendered.honestyNotice).toBe(WATER_WAVE_HONESTY_NOTICE);
    }

    const stats = summarizeWaveFrameTimingsMs(timingsMs);
    expect(stats.frameCount).toBe(60);
    expect(stats.meanFrameMs).toBeLessThan(16.67);
  });

  it("contains zero hardcoded gravity/liquid-density literals, raw colors, or non-deterministic RNG", () => {
    const src = readFileSync(resolve(STUDIO_DIR, "src", "water", "waves.ts"), "utf8");
    const forbidden: readonly RegExp[] = [
      /\b(9\.81|9\.80665|3\.72|3\.73|1\.62|1\.6)\b/,
      /\b(1000|998\.2|1025|1026)\b/,
      /#[0-9A-Fa-f]{6,8}\b/,
      /\brgba?\s*\(/i,
      /\bMath\.random\b/,
      /\bDate\.now\b/,
    ];
    for (const pattern of forbidden) {
      expect(src, `waves.ts matched forbidden pattern ${pattern}`).not.toMatch(pattern);
    }
  });
});
