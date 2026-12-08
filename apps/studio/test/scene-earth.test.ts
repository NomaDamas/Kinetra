import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  assertEarthBody,
  buildEarthPlainScene,
  createEarthRenderPlan,
  EARTH_SCENE_ASSETS,
  EARTH_SCENE_DEFAULTS,
  listEarthSceneAssets,
  resolveSceneAssetUrl,
  summarizeFrameTimingsMs,
  sunDirectionFromAngles,
  zUpToYUp,
} from "../src/scenes/earth/index.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function loadBodyJson(planet: "earth" | "mars" | "moon"): Body {
  const raw = readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8");
  return JSON.parse(raw) as Body;
}

function sha256File(absPath: string): `sha256:${string}` {
  const digest = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  return `sha256:${digest}`;
}

describe("W-02a Earth plain scene descriptor & builder", () => {
  it("builds a deterministic descriptor from data/bodies/earth.json without mutating inputs", () => {
    const earth = loadBodyJson("earth");
    const first = buildEarthPlainScene(earth);
    const second = buildEarthPlainScene(earth);

    expect(first).toEqual(second);
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.schemaVersion).toBe(1);
    expect(first.sceneId).toBe("w02a-earth-plain");
    expect(first.planet).toBe("earth");
    expect(first.coordinateFrame).toEqual({
      handedness: "right-handed",
      upAxis: "+Z",
      units: "m",
    });
  });

  it("reads physical context and provenance badges from earth.json rather than hardcoding them", () => {
    const earth = loadBodyJson("earth");
    const scene = buildEarthPlainScene(earth);

    expect(scene.body.planetId).toBe("earth");
    expect(scene.body.planetName).toBe(earth.name);
    expect(scene.body.planetLabelKo).toBe("지구");
    expect(scene.body.atmosphereDensityKgPerM3).toBe(earth.atmosphere_density.value);
    expect(scene.body.atmosphereDensityBadge).toBe(earth.atmosphere_density.badge);
    expect(scene.body.insolationWm2).toBe(earth.insolation.value);
    expect(scene.body.insolationBadge).toBe(earth.insolation.badge);
    expect(scene.body.groundFrictionNominal).toBe(earth.ground_friction.value.value);
    expect(scene.body.groundFrictionBadge).toBe(earth.ground_friction.value.badge);
    expect(scene.body.hasAtmosphere).toBe(true);
    expect(scene.sunlight.insolationWm2).toBe(earth.insolation.value);
    expect(scene.sunlight.insolationSource).toEqual(earth.insolation.source);
    expect(scene.honestyLabel).toContain("판정 아님");
  });

  it("scales sunlight intensity strictly from body.insolation.value", () => {
    const earth = loadBodyJson("earth");
    const nominal = buildEarthPlainScene(earth);
    const halfInsolationBody: Body = {
      ...earth,
      insolation: {
        ...earth.insolation,
        value: earth.insolation.value / 2,
      },
    };
    const dimmed = buildEarthPlainScene(halfInsolationBody);

    expect(nominal.sunlight.intensity).toBeCloseTo(
      EARTH_SCENE_DEFAULTS.sunIntensityAtEarthInsolation,
      4,
    );
    expect(dimmed.sunlight.intensity).toBeCloseTo(nominal.sunlight.intensity / 2, 4);
  });

  it("references all four W-02d CC0 Earth assets with verified files, LEDGER rows, and sha256 digests", () => {
    const earth = loadBodyJson("earth");
    const scene = buildEarthPlainScene(earth);
    const assets = listEarthSceneAssets(scene);
    const ledgerText = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");

    expect(assets).toHaveLength(4);
    expect(assets.map((a) => a.role)).toEqual(["albedo", "normal_gl", "roughness", "sky_hdri"]);

    for (const asset of assets) {
      expect(asset.license).toBe("CC0-1.0");
      expect(asset.repoPath.startsWith("assets/scene/earth/")).toBe(true);
      const absPath = resolve(REPO_ROOT, asset.repoPath);
      expect(existsSync(absPath)).toBe(true);
      expect(sha256File(absPath)).toBe(asset.sha256);
      expect(ledgerText).toContain(asset.ledgerId);
      expect(ledgerText).toContain(asset.repoPath);
      expect(ledgerText).toContain(asset.sha256);
    }

    expect(EARTH_SCENE_ASSETS.ground.albedo.colorSpace).toBe("srgb");
    expect(EARTH_SCENE_ASSETS.ground.normalGl.colorSpace).toBe("linear");
    expect(EARTH_SCENE_ASSETS.ground.roughness.colorSpace).toBe("linear");
    expect(EARTH_SCENE_ASSETS.sky.hdri.colorSpace).toBe("hdr-linear");
  });

  it("configures a flat z=0 ground plane, daytime sky/horizon fog, directional sun + shadows, and scale reference", () => {
    const earth = loadBodyJson("earth");
    const scene = buildEarthPlainScene(earth);

    // Flat ground plane at z = 0 with OpenGL Y+ normal convention
    expect(scene.ground.geometryKind).toBe("flat_plane");
    expect(scene.ground.elevationM).toBe(0);
    expect(scene.ground.normal).toEqual([0, 0, 1]);
    expect(scene.ground.material.normalConvention).toBe("opengl-y-plus");
    expect(scene.ground.material.receiveShadow).toBe(true);
    expect(scene.ground.material.castShadow).toBe(false);
    expect(scene.ground.uvRepeat).toEqual([
      (2 * scene.ground.extentM) / scene.ground.tileSizeM,
      (2 * scene.ground.extentM) / scene.ground.tileSizeM,
    ]);

    // Sky + horizon haze
    expect(scene.sky.projection).toBe("equirectangular");
    expect(scene.sky.toneMapping).toBe("aces-filmic");
    expect(scene.sky.horizon.visible).toBe(true);
    expect(scene.sky.horizon.fogFarM).toBeGreaterThan(scene.sky.horizon.fogNearM);
    expect(scene.sky.horizon.skyDomeRadiusM).toBeGreaterThan(scene.ground.extentM);

    // Directional sun unit vector pointing upward (+Z > 0) with enabled shadow map
    const [sx, sy, sz] = scene.sunlight.directionToSun;
    expect(Math.hypot(sx, sy, sz)).toBeCloseTo(1, 10);
    expect(sz).toBeGreaterThan(0);
    expect(scene.sunlight.shadow.enabled).toBe(true);
    expect(scene.sunlight.shadow.mapSizePx).toBe(2048);
    expect(scene.sunlight.hemisphereFill.intensity).toBeGreaterThan(0);

    // Scale reference: 1m / 10m grid and shadow-casting 1m & 10m reference posts
    expect(scene.scaleReference.grid.minorStepM).toBe(1);
    expect(scene.scaleReference.grid.majorStepM).toBe(10);
    expect(scene.scaleReference.grid.zOffsetM).toBeGreaterThan(0);
    expect(scene.scaleReference.markers.length).toBeGreaterThanOrEqual(3);
    for (const marker of scene.scaleReference.markers) {
      expect(marker.positionM[2]).toBe(0);
      expect(marker.heightM).toBeGreaterThan(0);
      expect(marker.castShadow).toBe(true);
    }
  });

  it("rejects non-earth bodies and invalid scene options", () => {
    const earth = loadBodyJson("earth");
    const mars = loadBodyJson("mars");
    const moon = loadBodyJson("moon");

    expect(() => assertEarthBody(mars)).toThrow(/body\.id === "earth"/);
    expect(() => buildEarthPlainScene(moon)).toThrow(/body\.id === "earth"/);
    expect(() => buildEarthPlainScene(earth, { groundExtentM: 5 })).toThrow(/groundExtentM/);
    expect(() => buildEarthPlainScene(earth, { tileSizeM: 0 })).toThrow(/tileSizeM/);
    expect(() => buildEarthPlainScene(earth, { sunElevationDeg: 2 })).toThrow(/sunElevationDeg/);
    expect(() => buildEarthPlainScene(earth, { shadowMapSizePx: 1000 })).toThrow(/shadowMapSizePx/);
  });

  it("converts Kinetra +Z-up coordinates to right-handed Three.js +Y-up consistently in the render plan", () => {
    const earth = loadBodyJson("earth");
    const scene = buildEarthPlainScene(earth);
    const plan = createEarthRenderPlan(scene);

    // +Z up -> +Y up; +Y north -> -Z forward; +X east -> +X right (det = +1)
    expect(zUpToYUp([1, 0, 0])).toEqual([1, 0, -0]);
    expect(zUpToYUp([0, 1, 0])).toEqual([0, 0, -1]);
    expect(zUpToYUp([0, 0, 1])).toEqual([0, 1, -0]);

    expect(plan.ground.positionYUp).toEqual([0, 0, 0]);
    expect(plan.ground.rotationXRad).toBeCloseTo(-Math.PI / 2, 10);
    expect(plan.sunLight.positionYUp[1]).toBeGreaterThan(0); // sun above horizon (+Y)
    expect(plan.sunLight.castShadow).toBe(true);
    expect(plan.camera.positionYUp[1]).toBeGreaterThan(0); // camera above ground
    expect(plan.camera.upYUp[1]).toBe(1);
    expect(plan.scaleMarkersYUp[0]?.centerPositionYUp[1]).toBeCloseTo(0.5, 6); // 1m post centered at y=0.5m
    expect(plan.estimatedStaticDrawCalls).toBe(4 + scene.scaleReference.markers.length);

    const sunDir = sunDirectionFromAngles(45, 0);
    expect(sunDir[0]).toBeCloseTo(Math.SQRT1_2, 10);
    expect(sunDir[1]).toBeCloseTo(0, 10);
    expect(sunDir[2]).toBeCloseTo(Math.SQRT1_2, 10);

    expect(resolveSceneAssetUrl(scene.assets.sky.hdri.repoPath, "/studio")).toBe(
      "/studio/assets/scene/earth/kloofendal_43d_clear_puresky_1k.hdr",
    );
  });

  it("summarizes measured frame timings into deterministic FPS metrics", () => {
    const summary = summarizeFrameTimingsMs([16.67, 16.5, 16.8, 16.67, 20.0]);
    expect(summary.sampleCount).toBe(5);
    expect(summary.minFps).toBe(50);
    expect(summary.medianFps).toBeCloseTo(59.99, 1);
    expect(summary.meanFps).toBeGreaterThan(55);
    expect(summary.meanFrameMs).toBeCloseTo(17.33, 2);

    expect(() => summarizeFrameTimingsMs([])).toThrow(/at least one/);
  });
});
