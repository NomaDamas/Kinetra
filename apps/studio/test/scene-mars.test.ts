import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildMarsLightingSpec,
  buildMarsPlainScene,
  computeSunDirection,
  createMarsPlainRenderer,
  DEFAULT_MARS_PLAIN_SCENE,
  EARTH_CLEAR_IBL_BASE_INTENSITY,
  EARTH_CLEAR_SUN_BASE_INTENSITY,
  hexToLinearRgb,
  hexToSrgbRgb,
  MARS_BODY_DATA,
  MARS_SCENE_ASSETS,
  MarsPlainCanvas,
  type MarsPlainRenderer,
  type MarsRenderStats,
} from "../src/scenes/mars/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const MARS_SCENE_SRC_DIR = resolve(REPO_ROOT, "apps", "studio", "src", "scenes", "mars");

function readJson<T>(relPath: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, relPath), "utf8")) as T;
}

function sha256File(absPath: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(absPath));
  return `sha256:${hash.digest("hex")}`;
}

/** Minimal RFC-4180 CSV parser for verifying `assets/LEDGER.csv` entries in tests. */
function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let inQuotes = false;
  for (let i = 0; i < csvText.length; i += 1) {
    const ch = csvText[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (csvText[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell);
      if (row.some((c) => c.length > 0)) rows.push(row);
      row = [];
      cell = "";
    } else if (ch !== "\r") {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  const header = rows[0] ?? [];
  return rows.slice(1).map((cols) => {
    const record: Record<string, string> = {};
    for (let i = 0; i < header.length; i += 1) {
      record[header[i]!] = cols[i] ?? "";
    }
    return record;
  });
}

describe("Mars plain scene descriptor & builder (W-02b)", () => {
  it("builds a deterministic Mars plain descriptor identical across repeated invocations", () => {
    const a = buildMarsPlainScene();
    const b = buildMarsPlainScene();
    expect(a).toEqual(b);
    expect(a).toEqual(DEFAULT_MARS_PLAIN_SCENE);
    expect(a.schemaVersion).toBe("w02b.mars-plain.v1");
    expect(a.id).toBe("mars-plain");
    expect(a.planet).toBe("mars");
    expect(a.labelKo).toBe("화성 평지");
  });

  it("derives body reference and insolation strictly from data/bodies/mars.json", () => {
    const marsDisk = readJson<Body>("data/bodies/mars.json");
    const earthDisk = readJson<Body>("data/bodies/earth.json");
    const scene = buildMarsPlainScene(marsDisk, {
      referenceInsolationWPerM2: earthDisk.insolation.value,
    });

    expect(MARS_BODY_DATA).toEqual(marsDisk);
    expect(scene.body.id).toBe("mars");
    expect(scene.body.bodyDataPath).toBe("data/bodies/mars.json");
    expect(scene.body.gravityUnit).toBe(marsDisk.gravity.unit);
    expect(scene.body.gravityBadge).toBe(marsDisk.gravity.badge);
    expect(scene.body.gravitySource).toEqual(marsDisk.gravity.source);
    expect(scene.body.atmosphereDensityKgPerM3).toBe(marsDisk.atmosphere_density.value);
    expect(scene.body.insolationWPerM2).toBe(marsDisk.insolation.value);
    expect(scene.body.groundFrictionNominal).toBe(marsDisk.ground_friction.value.value);
    const dist = marsDisk.ground_friction.distribution;
    expect(dist?.kind).toBe("uniform");
    if (dist != null && dist.kind === "uniform") {
      expect(scene.body.groundFrictionRange).toEqual([dist.low, dist.high]);
    }
    expect(scene.body.unverifiedItems).toContain("ground_friction");

    const expectedRatio = marsDisk.insolation.value / earthDisk.insolation.value;
    expect(scene.lighting.insolationRatio).toBeCloseTo(expectedRatio, 5);
    expect(scene.lighting.insolationRatio).toBeLessThan(0.5);
    expect(scene.lighting.insolationRatio).toBeGreaterThan(0.35);
    expect(scene.lighting.sun.intensity).toBeLessThan(EARTH_CLEAR_SUN_BASE_INTENSITY);
    expect(scene.sky.environmentIntensity).toBeLessThan(EARTH_CLEAR_IBL_BASE_INTENSITY);
  });

  it("rejects non-mars body definitions", () => {
    const earth = readJson<Body>("data/bodies/earth.json");
    const moon = readJson<Body>("data/bodies/moon.json");
    expect(() => buildMarsPlainScene(earth)).toThrow(/body\.id === "mars"/);
    expect(() => buildMarsPlainScene(moon)).toThrow(/body\.id === "mars"/);
    expect(() => buildMarsLightingSpec(earth)).toThrow(/body\.id === "mars"/);
  });

  it("models a flat Mars plain (no terrain relief) with metric scale reference and horizon fade", () => {
    const scene = buildMarsPlainScene(MARS_BODY_DATA, {
      groundHalfExtentM: 400,
      tileSizeM: 10,
    });

    expect(scene.ground.kind).toBe("flat_plain");
    expect(scene.ground.elevationM).toBe(0);
    expect(scene.ground.halfExtentM).toBe(400);
    expect(scene.ground.tileSizeM).toBe(10);
    expect(scene.ground.uvRepeat).toEqual([80, 80]);
    expect(scene.ground.receiveShadow).toBe(true);
    expect(scene.ground.metalness).toBe(0);
    expect(scene.ground.roughnessScale).toBeGreaterThan(0.8);

    expect(scene.horizon.relief).toBe("none");
    expect(scene.horizon.fadeStartM).toBeGreaterThan(0);
    expect(scene.horizon.fadeEndM).toBeGreaterThan(scene.horizon.fadeStartM);
    expect(scene.horizon.fadeEndM).toBeLessThanOrEqual(scene.ground.halfExtentM);

    expect(scene.scaleReference.gridVisibleByDefault).toBe(true);
    expect(scene.scaleReference.minorSpacingM).toBe(1);
    expect(scene.scaleReference.majorSpacingM).toBe(5);
    expect(scene.scaleReference.scaleBarLengthM).toBe(1);
    expect(scene.scaleReference.distanceRingsM).toEqual([5, 10, 25, 50]);

    expect(scene.camera.positionM[1]).toBeGreaterThan(0);
    expect(scene.camera.farM).toBeGreaterThan(scene.horizon.fadeEndM);
  });

  it("uses warm rusty/butterscotch Martian colors and normalized sun direction", () => {
    const scene = buildMarsPlainScene();

    // Every Mars atmospheric & regolith color is warm (R > G > B)
    const warmColors = [
      scene.sky.zenithHex,
      scene.sky.midSkyHex,
      scene.sky.horizonHex,
      scene.sky.haze.colorHex,
      scene.ground.tintHex,
      scene.lighting.sun.colorHex,
      scene.lighting.hemisphere.skyColorHex,
      scene.lighting.hemisphere.groundColorHex,
    ];
    for (const hex of warmColors) {
      const [r, g, b] = hexToSrgbRgb(hex);
      expect(r, `${hex} red > green`).toBeGreaterThan(g);
      expect(g, `${hex} green > blue`).toBeGreaterThan(b);
    }

    // Horizon is brighter than zenith (dusty scattering near horizon)
    const zenith = hexToLinearRgb(scene.sky.zenithHex);
    const horizon = hexToLinearRgb(scene.sky.horizonHex);
    const luma = (rgb: readonly [number, number, number]) =>
      0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    expect(luma(horizon)).toBeGreaterThan(luma(zenith));

    // Sun direction is normalized and above the horizon
    const [sx, sy, sz] = scene.lighting.sun.direction;
    expect(Math.hypot(sx, sy, sz)).toBeCloseTo(1, 5);
    expect(sy).toBeGreaterThan(0);

    // Clamping behavior for sun elevation and dust attenuation
    const clampedLow = buildMarsPlainScene(MARS_BODY_DATA, {
      sunElevationDeg: -10,
      dustAttenuationFactor: 0.05,
    });
    const clampedHigh = buildMarsPlainScene(MARS_BODY_DATA, {
      sunElevationDeg: 120,
      dustAttenuationFactor: 5.0,
    });
    expect(clampedLow.lighting.sun.elevationDeg).toBe(5);
    expect(clampedHigh.lighting.sun.elevationDeg).toBe(75);
    expect(clampedLow.lighting.dustAttenuationFactor).toBe(0.2);
    expect(clampedHigh.lighting.dustAttenuationFactor).toBe(1.0);
    expect(clampedHigh.lighting.sun.intensity).toBeGreaterThan(clampedLow.lighting.sun.intensity);

    const directUp = computeSunDirection(90, 0);
    expect(directUp).toEqual([0, 1, 0]);
  });

  it("matches every CC0 Mars asset path, license, and SHA-256 against disk and assets/LEDGER.csv", () => {
    const ledgerText = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");
    const ledgerById = new Map(
      parseCsvRows(ledgerText).map((row) => [row["에셋 ID"] ?? "", row]),
    );

    expect(MARS_SCENE_ASSETS).toHaveLength(4);
    expect(DEFAULT_MARS_PLAIN_SCENE.assets).toEqual(MARS_SCENE_ASSETS);

    for (const asset of MARS_SCENE_ASSETS) {
      expect(asset.license).toBe("CC0-1.0");
      expect(asset.path.startsWith("assets/scene/mars/")).toBe(true);
      expect(asset.visualProxy).toBe(true);
      expect(asset.proxyNote.length).toBeGreaterThan(10);

      const absPath = resolve(REPO_ROOT, asset.path);
      expect(existsSync(absPath), `missing asset file ${asset.path}`).toBe(true);
      expect(sha256File(absPath)).toBe(asset.sha256);

      const ledgerRow = ledgerById.get(asset.ledgerId);
      expect(ledgerRow, `missing ledger row ${asset.ledgerId}`).toBeDefined();
      expect(ledgerRow?.["경로"]).toBe(asset.path);
      expect(ledgerRow?.["라이선스(SPDX)"]).toBe("CC0-1.0");
      expect(ledgerRow?.["원본 해시"]).toBe(asset.sha256);
      expect(ledgerRow?.["kind"]).toBe("asset");
    }

    expect(DEFAULT_MARS_PLAIN_SCENE.honestyNotes.length).toBeGreaterThanOrEqual(3);
  });

  it("contains zero hardcoded planetary gravity literals in src/scenes/mars", () => {
    const earth = readJson<Body>("data/bodies/earth.json");
    const mars = readJson<Body>("data/bodies/mars.json");
    const moon = readJson<Body>("data/bodies/moon.json");
    const gravities = [earth.gravity.value, mars.gravity.value, moon.gravity.value];
    const numRe = /(?<![\w.])(\d[\d_]*(?:\.[\d_]*)?(?:[eE][+-]?\d+)?|\.\d[\d_]*(?:[eE][+-]?\d+)?)(?![\w.])/g;

    const files = readdirSync(MARS_SCENE_SRC_DIR).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(4);

    for (const file of files) {
      const src = readFileSync(join(MARS_SCENE_SRC_DIR, file), "utf8");
      // Strip single-line comments, block comments, and string literals
      const stripped = src
        .replace(/\/\*[\s\S]*?\*\//g, " ")
        .replace(/\/\/[^\n]*/g, " ")
        .replace(/"(?:[^"\\\n]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\\n]|\\.)*'/g, "''")
        .replace(/`(?:[^`\\]|\\.)*`/g, "``");

      for (const match of stripped.matchAll(numRe)) {
        const val = Number(match[1]!.replace(/_/g, ""));
        if (!Number.isFinite(val)) continue;
        for (const g of gravities) {
          const tooClose = Math.abs(val - g) <= 0.015 * g;
          expect(tooClose, `${file} has gravity-like literal ${match[1]} near ${g}`).toBe(false);
        }
      }
    }
  });

  it("validates color conversion utilities", () => {
    expect(hexToSrgbRgb("#ffffff")).toEqual([1, 1, 1]);
    expect(hexToSrgbRgb("#000000")).toEqual([0, 0, 0]);
    const lin = hexToLinearRgb("#808080");
    expect(lin[0]).toBeGreaterThan(0.2);
    expect(lin[0]).toBeLessThan(0.25);
    expect(() => hexToLinearRgb("not-a-hex")).toThrow(/Invalid hex color/);
    expect(() => hexToSrgbRgb("#123")).toThrow(/Invalid hex color/);
  });
});

describe("MarsPlainCanvas & renderer fallback (happy-dom)", () => {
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

  it("handles missing WebGL context gracefully and mounts MarsPlainCanvas cleanly", () => {
    const captured: {
      renderer: MarsPlainRenderer | null;
      stats: MarsRenderStats | null;
    } = { renderer: null, stats: null };

    act(() => {
      root.render(
        createElement(MarsPlainCanvas, {
          width: 640,
          height: 360,
          onReady: (r) => {
            captured.renderer = r;
          },
          onStats: (s) => {
            captured.stats = s;
          },
        }),
      );
    });

    const canvas = container.querySelector('canvas[data-scene-id="mars-plain"]');
    expect(canvas).not.toBeNull();
    expect(canvas?.getAttribute("data-planet")).toBe("mars");
    expect(canvas?.getAttribute("aria-label")).toBe("화성 평지 3D 뷰포트");
    expect(captured.renderer).not.toBeNull();
    expect(captured.renderer?.scene.id).toBe("mars-plain");
    expect(captured.renderer?.capabilities.ok).toBe(false);
    expect(captured.stats?.framesRendered).toBe(0);

    // Direct renderer API should also be safe to invoke without WebGL
    const directCanvas = document.createElement("canvas");
    const renderer = createMarsPlainRenderer(directCanvas);
    expect(renderer.capabilities.ok).toBe(false);
    expect(renderer.renderFrame(0)).toBe(0);
    renderer.setCameraAngles(0.5, 0.3, 12);
    renderer.resize(320, 180);
    renderer.dispose();
  });
});
