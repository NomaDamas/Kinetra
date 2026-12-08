import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMoonPlainScene,
  computeLunarSunIntensity,
  computeShadowLengthM,
  computeSunDirection,
  createMoonPlainRenderer,
  isMoonBody,
  loadMoonBodyData,
  makeLookAtMatrix,
  makePerspectiveMatrix,
  MOON_PLAIN_DEFAULTS,
  MOON_SCENE_ASSETS,
  MoonPlainCanvas,
  multiplyMat4,
  REFERENCE_SOLAR_IRRADIANCE_W_PER_M2,
  validateMoonBody,
} from "../src/scenes/moon/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function readBodyJson(planet: "earth" | "mars" | "moon"): Body {
  const path = resolve(REPO_ROOT, "data", "bodies", `${planet}.json`);
  return JSON.parse(readFileSync(path, "utf8")) as Body;
}

function sha256File(absPath: string): string {
  const hash = createHash("sha256").update(readFileSync(absPath)).digest("hex");
  return `sha256:${hash}`;
}

function parseLedgerRows(): Array<Record<string, string>> {
  const csv = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");
  const lines: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < csv.length; i += 1) {
    const ch = csv[i]!;
    if (ch === '"') {
      if (inQuotes && csv[i + 1] === '"') {
        current += '""';
        i += 1;
      } else {
        inQuotes = !inQuotes;
        current += ch;
      }
    } else if (ch === "\n" && !inQuotes) {
      if (current.trim().length > 0) lines.push(current);
      current = "";
    } else if (ch !== "\r") {
      current += ch;
    }
  }
  if (current.trim().length > 0) lines.push(current);

  const splitRow = (line: string): string[] => {
    const fields: string[] = [];
    let field = "";
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (quoted && line[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          quoted = !quoted;
        }
      } else if (ch === "," && !quoted) {
        fields.push(field);
        field = "";
      } else {
        field += ch;
      }
    }
    fields.push(field);
    return fields;
  };

  const headers = splitRow(lines[0]!);
  return lines.slice(1).map((line) => {
    const cols = splitRow(line);
    const row: Record<string, string> = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] ?? "";
    });
    return row;
  });
}

describe("W-02c Moon plain scene descriptor & builder", () => {
  it("builds a deterministic descriptor backed by data/bodies/moon.json", () => {
    const moonJson = readBodyJson("moon");
    const first = buildMoonPlainScene();
    const second = buildMoonPlainScene();

    expect(first).toEqual(second);
    expect(first.schemaVersion).toBe(1);
    expect(first.id).toBe("moon-plain");
    expect(first.planet).toBe("moon");
    expect(first.displayNameKo).toBe("달 평지");
    expect(first.coordinateSystem).toEqual({
      handedness: "right",
      upAxis: "+Z",
      unit: "m",
    });
    expect(first.honesty).toEqual({
      visualOnly: true,
      affectsPhysics: false,
      terrainReliefIncluded: false,
      noticeKo: "시각 장면 전용 · 지형 기복 없음 · 물리는 data/bodies/moon.json 을 따릅니다",
    });

    // Physics values mirror data/bodies/moon.json verbatim (no hardcoded gravity literals)
    expect(first.physics.bodyId).toBe("moon");
    expect(first.physics.gravityMPerS2).toBe(moonJson.gravity.value);
    expect(first.physics.gravityBadge).toBe(moonJson.gravity.badge);
    expect(first.physics.atmosphereDensityKgPerM3).toBe(0);
    expect(first.physics.atmosphereDensityBadge).toBe("default");
    expect(first.physics.insolationWPerM2).toBe(moonJson.insolation.value);
    expect(first.physics.insolationBadge).toBe("cite");
    expect(first.physics.groundFrictionNominal).toBe(moonJson.ground_friction.value.value);
    expect(first.physics.groundFrictionBadge).toBe("estimate");
    expect(first.physics.unverifiedItems).toEqual(["atmosphere_density", "ground_friction"]);
  });

  it("configures pure black airless sky, single harsh directional sun, strong shadows, and flat regolith ground", () => {
    const scene = buildMoonPlainScene();

    // Pure black sky, no atmospheric scattering or fog
    expect(scene.sky.backgroundHex).toBe("#000000");
    expect(scene.sky.backgroundColorLinear).toEqual([0, 0, 0]);
    expect(scene.sky.atmosphereScattering).toBe(false);
    expect(scene.sky.fogEnabled).toBe(false);
    expect(scene.sky.hdri).toEqual(MOON_SCENE_ASSETS.skyHdri);

    // Single directional sunlight with harsh shadows
    expect(scene.sun.kind).toBe("directional");
    expect(scene.sun.lightCount).toBe(1);
    const [sx, sy, sz] = scene.sun.directionToSun;
    expect(Math.hypot(sx, sy, sz)).toBeCloseTo(1, 6);
    expect(sz).toBeGreaterThan(0);
    expect(scene.sun.intensity).toBe(computeLunarSunIntensity(loadMoonBodyData()));
    expect(scene.sun.ambientFillIntensity).toBeLessThanOrEqual(0.08);
    expect(scene.sun.shadows.enabled).toBe(true);
    expect(scene.sun.shadows.penumbraSoftness).toBe(0);
    expect(scene.sun.shadows.contrastRatio).toBeGreaterThanOrEqual(40);

    // Strictly flat regolith plain at z = 0 (no terrain relief)
    expect(scene.ground.kind).toBe("flat_plain");
    expect(scene.ground.elevationZM).toBe(0);
    expect(scene.ground.normal).toEqual([0, 0, 1]);
    expect(scene.ground.material.metalness).toBe(0);
    expect(scene.ground.material.roughness).toBeGreaterThanOrEqual(0.9);
    expect(scene.ground.uvRepeat).toBeCloseTo(scene.ground.extentM / scene.ground.tileSizeM, 4);
    expect(scene.ground.material.maps.albedo).toEqual(MOON_SCENE_ASSETS.groundAlbedo);
    expect(scene.ground.material.maps.normalGl).toEqual(MOON_SCENE_ASSETS.groundNormalGl);
    expect(scene.ground.material.maps.roughness).toEqual(MOON_SCENE_ASSETS.groundRoughness);

    // Crisp vacuum horizon cutoff
    expect(scene.horizon.sharpness).toBe("crisp_vacuum");
    expect(scene.horizon.atmosphericHaze).toBe(false);
    expect(scene.horizon.distanceM).toBe(scene.ground.extentM / 2);

    // Scale reference markers rest on z = 0 and cast crisp shadows
    expect(scene.scaleReference.unit).toBe("m");
    expect(scene.scaleReference.minorGridStepM).toBe(1);
    expect(scene.scaleReference.majorGridStepM).toBe(10);
    expect(scene.scaleReference.markers.length).toBeGreaterThanOrEqual(3);
    for (const marker of scene.scaleReference.markers) {
      expect(marker.positionM[2]).toBe(0);
      expect(marker.heightM).toBeGreaterThan(0);
      expect(marker.castsShadow).toBe(true);
    }

    // Shadow geometry helper matches analytical cotangent
    const post1m = scene.scaleReference.markers[0]!;
    expect(computeShadowLengthM(post1m.heightM, scene.sun.elevationDeg)).toBeCloseTo(
      post1m.heightM / Math.tan((scene.sun.elevationDeg * Math.PI) / 180),
      6,
    );
  });

  it("references only CC0-1.0 assets that exist on disk and match assets/LEDGER.csv hashes", () => {
    const scene = buildMoonPlainScene();
    const ledger = parseLedgerRows();
    const byId = new Map(ledger.map((row) => [row["에셋 ID"], row]));

    expect(scene.assets).toHaveLength(4);
    for (const asset of scene.assets) {
      expect(asset.license).toBe("CC0-1.0");
      expect(asset.repoPath.startsWith("assets/scene/moon/")).toBe(true);

      const absPath = resolve(REPO_ROOT, asset.repoPath);
      expect(existsSync(absPath)).toBe(true);
      expect(sha256File(absPath)).toBe(asset.sha256);

      const row = byId.get(asset.ledgerId);
      expect(row).toBeDefined();
      expect(row?.["경로"]).toBe(asset.repoPath);
      expect(row?.["라이선스(SPDX)"]).toBe("CC0-1.0");
      expect(row?.["원본 해시"]).toBe(asset.sha256);
      expect(row?.["kind"]).toBe("asset");
    }
  });

  it("clamps visual options safely and rejects non-moon body data", () => {
    const moonBody = loadMoonBodyData();
    const earthBody = readBodyJson("earth");
    const marsBody = readBodyJson("mars");

    expect(isMoonBody(moonBody)).toBe(true);
    expect(isMoonBody(earthBody)).toBe(false);
    expect(isMoonBody(marsBody)).toBe(false);

    expect(() => validateMoonBody(earthBody)).toThrow(/Expected moon body data/);
    expect(() => buildMoonPlainScene({}, marsBody)).toThrow(/Expected moon body data/);

    const clamped = buildMoonPlainScene({
      sunElevationDeg: 1, // clamps to 5 deg
      ambientFillIntensity: 0.9, // clamps to 0.08 to keep harsh lunar shadows
      groundExtentM: 10, // clamps to >= 40 m
      tileSizeM: 0, // clamps to >= 1 m
    });
    expect(clamped.sun.elevationDeg).toBe(5);
    expect(clamped.sun.ambientFillIntensity).toBe(0.08);
    expect(clamped.ground.extentM).toBe(40);
    expect(clamped.ground.tileSizeM).toBe(1);

    const dir45 = computeSunDirection(45, 0);
    expect(dir45[0]).toBeCloseTo(Math.SQRT1_2, 6);
    expect(dir45[1]).toBeCloseTo(0, 6);
    expect(dir45[2]).toBeCloseTo(Math.SQRT1_2, 6);

    expect(computeLunarSunIntensity(moonBody)).toBeCloseTo(
      MOON_PLAIN_DEFAULTS.sunDirectionalBaseIntensity *
        (moonBody.insolation.value / REFERENCE_SOLAR_IRRADIANCE_W_PER_M2),
      4,
    );
  });

  it("computes valid right-handed perspective and lookAt matrices and rejects missing WebGL2 context", () => {
    const proj = makePerspectiveMatrix(45, 16 / 9, 0.1, 1000);
    const view = makeLookAtMatrix([-7.5, -8.5, 3.2], [1.5, 0.5, 0.6], [0, 0, 1]);
    const vp = multiplyMat4(proj, view);
    expect(proj).toHaveLength(16);
    expect(view).toHaveLength(16);
    expect(vp).toHaveLength(16);
    expect([...vp].every((v) => Number.isFinite(v))).toBe(true);

    const fakeCanvas = { getContext: () => null } as unknown as HTMLCanvasElement;
    expect(() => createMoonPlainRenderer(fakeCanvas, buildMoonPlainScene())).toThrow(
      /WebGL2 context unavailable/,
    );
  });
});

describe("W-02c MoonPlainCanvas React component", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("mounts with Moon plain metadata, black airless backdrop, and honesty caption", () => {
    act(() => {
      root.render(createElement(MoonPlainCanvas, { width: 640, height: 360 }));
    });

    const wrapper = container.querySelector('[data-scene-id="moon-plain"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.getAttribute("data-planet")).toBe("moon");
    expect(wrapper?.getAttribute("data-sky-color")).toBe("#000000");
    expect(wrapper?.getAttribute("data-sun-lights")).toBe("1");
    expect(wrapper?.getAttribute("data-horizon-sharpness")).toBe("crisp_vacuum");
    expect(wrapper?.getAttribute("data-terrain-relief")).toBe("false");

    const canvas = container.querySelector("canvas");
    expect(canvas?.getAttribute("aria-label")).toBe("달 평지 3D 뷰포트");
    expect(canvas?.getAttribute("width")).toBe("640");
    expect(canvas?.getAttribute("height")).toBe("360");

    const caption = container.querySelector('[data-scene-caption="moon-plain"]');
    expect(caption?.textContent).toContain("달 평지");
    expect(caption?.textContent).toContain("지형 기복 없음");
  });
});
