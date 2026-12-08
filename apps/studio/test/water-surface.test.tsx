import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body, Liquid } from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/index.ts";
import {
  ADDED_MASS_APPROX_LABEL,
  BUOYANCY_APPROX_LABEL,
  buildFluidLabelsSummary,
  buildPhysicalWaterPayload,
  FluidLabelsPanel,
  FluidVerdictOutOfModelSection,
  normalizeWaterBody,
  projectWaterSurface,
  resolveLiquidInfo,
  validateWaterVerdictCardText,
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
  WATER_DRAG_APPROX_LABEL,
  WATER_OUT_OF_MODEL_HEADING,
  WATER_OUT_OF_MODEL_ITEMS,
  waterHorizontalCornersWorld,
  WaterSurfaceOverlay,
  type NormalizedWaterBody,
  type WaterBodySpec,
} from "../src/water/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

/**
 * Load cited reference liquids directly from `data/liquids/*.json` (never hardcode liquid densities).
 */
function loadLiquidJson(id: "freshwater" | "seawater"): Liquid {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "liquids", `${id}.json`), "utf8"),
  ) as Liquid;
}

/**
 * Load planet body definitions directly from `data/bodies/*.json` (never hardcode planet constants).
 */
function loadBodyJson(planet: "earth" | "mars" | "moon"): Body {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8"),
  ) as Body;
}

function makeSeaWaterBodySpec(): WaterBodySpec {
  return {
    id: "ocean_basin",
    name: "시험 수조(해수)",
    liquidId: "seawater",
    placement: { x: 0, y: 0, yaw: 0 },
    lengthM: 6,
    widthM: 4,
    surfaceElevationM: 0,
    depthM: 2,
  };
}

function makeFreshWaterBodySpec(): WaterBodySpec {
  return {
    id: "lake_basin",
    name: "담수 수역",
    liquidId: "freshwater",
    placement: { x: 8, y: 2, yaw: Math.PI / 6 },
    lengthM: {
      value: 10,
      unit: "m",
      badge: "declared",
      source: { ref: "User-declared test basin length" },
    },
    widthM: {
      value: 5,
      unit: "m",
      badge: "declared",
      source: { ref: "User-declared test basin width" },
    },
    surfaceElevationM: {
      value: 0.2,
      unit: "m",
      badge: "declared",
      source: { ref: "User-declared water level" },
    },
    depthM: {
      value: 1.5,
      unit: "m",
      badge: "declared",
      source: { ref: "User-declared basin depth" },
    },
  };
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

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

describe("FL-04 water body normalization & V5 liquid provenance", () => {
  it("resolves cited density from data/liquids/*.json on Earth and marks Mars water as declared", () => {
    const seawater = loadLiquidJson("seawater");
    const freshwater = loadLiquidJson("freshwater");
    const earth = loadBodyJson("earth");
    const mars = loadBodyJson("mars");

    const earthSea = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);
    expect(earthSea.liquid.densityKgPerM3).toBe(seawater.density.value);
    expect(earthSea.liquid.densityBadge).toBe("cite");
    expect(earthSea.liquid.declaredOnPlanet).toBe(false);
    expect(earthSea.bedElevationM).toBeCloseTo(-2, 10);
    expect(earthSea.areaM2).toBeCloseTo(24, 10);
    expect(earthSea.volumeM3).toBeCloseTo(48, 10);

    // Quantity-wrapped WaterBody geometry also normalizes cleanly
    const earthLake = normalizeWaterBody(makeFreshWaterBodySpec(), freshwater, earth);
    expect(earthLake.liquid.densityKgPerM3).toBe(freshwater.density.value);
    expect(earthLake.liquid.densityBadge).toBe("cite");
    expect(earthLake.bedElevationM).toBeCloseTo(-1.3, 10);

    // Mars has empty surface_liquids -> water placed on Mars MUST carry `declared` badge
    const marsSea = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, mars);
    expect(marsSea.liquid.densityKgPerM3).toBe(seawater.density.value);
    expect(marsSea.liquid.densityBadge).toBe("declared");
    expect(marsSea.liquid.declaredOnPlanet).toBe(true);
    expect(marsSea.liquid.planetAvailabilityNote).toBe(mars.surface_liquids?.note);

    // Direct resolveLiquidInfo preserves cited provenance when planet allows it
    const info = resolveLiquidInfo(freshwater, earth);
    expect(info.densityBadge).toBe("cite");
    expect(info.densitySource.ref).toBe(freshwater.density.source.ref);
  });

  it("rejects negative/zero depth or dimensions and mismatched liquid IDs", () => {
    const seawater = loadLiquidJson("seawater");
    const freshwater = loadLiquidJson("freshwater");
    const base = makeSeaWaterBodySpec();

    expect(() => normalizeWaterBody({ ...base, depthM: 0 }, seawater)).toThrow(/depthM/);
    expect(() => normalizeWaterBody({ ...base, depthM: -1.5 }, seawater)).toThrow(/depthM/);
    expect(() => normalizeWaterBody({ ...base, lengthM: 0 }, seawater)).toThrow(/lengthM/);
    expect(() => normalizeWaterBody({ ...base, widthM: -2 }, seawater)).toThrow(/widthM/);
    expect(() => normalizeWaterBody(base, freshwater)).toThrow(/references liquid/);
  });

  it("keeps physical water payload hash identical when visual waves are toggled on vs off (FL-04a)", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);

    const payloadOff = buildPhysicalWaterPayload([wb], { enabled: false });
    const payloadOn = buildPhysicalWaterPayload([wb], {
      enabled: true,
      phaseRad: 1.75,
      rippleCount: 8,
    });

    expect(payloadOn).toEqual(payloadOff);
    expect(sha256Json(payloadOn)).toBe(sha256Json(payloadOff));
  });
});

describe("FL-04a WaterSurfaceOverlay viewport rendering", () => {
  it("projects flat water surface corners, column bed, vertical pillars, and extent annotation", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 12, target: { x: 0, y: 0, z: 0 } });

    const corners = waterHorizontalCornersWorld(wb, wb.surfaceElevationM);
    expect(corners).toEqual([
      { x: -3, y: -2, z: 0 },
      { x: 3, y: -2, z: 0 },
      { x: 3, y: 2, z: 0 },
      { x: -3, y: 2, z: 0 },
    ]);

    const projected = projectWaterSurface(wb, camera, VIEWPORT, { enabled: false });
    expect(projected.visible).toBe(true);
    expect(projected.surfacePolygonPoints.length).toBeGreaterThan(0);
    expect(projected.bedPolygonPoints.length).toBeGreaterThan(0);
    expect(projected.pillars).toHaveLength(4);
    expect(projected.waveLines).toHaveLength(0);

    act(() => {
      root.render(
        <WaterSurfaceOverlay
          waterBodies={[wb]}
          camera={camera}
          viewport={VIEWPORT}
          visualWaves={{ enabled: false }}
        />,
      );
    });

    const overlayRoot = container.querySelector('[data-water-overlay-root="1"]');
    expect(overlayRoot).not.toBeNull();
    expect(overlayRoot?.getAttribute("data-visual-waves")).toBe("off");
    expect(container.querySelector('[data-water-surface="ocean_basin"]')).not.toBeNull();
    expect(container.querySelector('[data-water-bed="ocean_basin"]')).not.toBeNull();
    expect(container.querySelectorAll('[data-water-pillar^="ocean_basin-"]').length).toBe(4);
    expect(container.querySelector('[data-water-waves="ocean_basin"]')).toBeNull();
    expect(container.querySelector('[data-water-wave-notice="1"]')).toBeNull();

    const annotation = container.querySelector('[data-water-annotation="ocean_basin"]')?.textContent ?? "";
    expect(annotation).toContain("6×4 m");
    expect(annotation).toContain("수심 2 m");
    expect(annotation).toContain(String(seawater.density.value));
  });

  it("renders visual-only wave lines and non-dismissible FL-04a notice when visual waves are enabled", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 12, target: { x: 0, y: 0, z: 0 } });

    const projOff = projectWaterSurface(wb, camera, VIEWPORT, { enabled: false });
    const projOn = projectWaterSurface(wb, camera, VIEWPORT, {
      enabled: true,
      phaseRad: 0.6,
      rippleCount: 5,
    });

    // Physical surface polygon and bed polygon are completely unchanged by visual waves
    expect(projOn.surfacePolygonPoints).toBe(projOff.surfacePolygonPoints);
    expect(projOn.bedPolygonPoints).toBe(projOff.bedPolygonPoints);
    expect(projOn.waveLines).toHaveLength(5);

    act(() => {
      root.render(
        <WaterSurfaceOverlay
          waterBodies={[wb]}
          camera={camera}
          viewport={VIEWPORT}
          visualWaves={{ enabled: true, phaseRad: 0.6, rippleCount: 5 }}
        />,
      );
    });

    const notice = container.querySelector('[data-water-wave-notice="1"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-dismissible")).toBe("false");
    expect(notice?.textContent).toContain(VISUAL_WAVES_HONESTY_NOTICE);
    expect(notice?.querySelector("button")).toBeNull();
    expect(container.querySelectorAll('[data-water-wave-line]').length).toBe(5);
  });

  it("returns null when visible=false or waterBodies is empty, and supports asGroup rendering", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);
    const camera = createDefaultCamera({ distanceM: 12, target: { x: 0, y: 0, z: 0 } });

    act(() => {
      root.render(<WaterSurfaceOverlay waterBodies={[]} camera={camera} viewport={VIEWPORT} />);
    });
    expect(container.querySelector('[data-water-overlay-root="1"]')).toBeNull();

    act(() => {
      root.render(
        <WaterSurfaceOverlay
          waterBodies={[wb]}
          camera={camera}
          viewport={VIEWPORT}
          visible={false}
        />,
      );
    });
    expect(container.querySelector('[data-water-overlay-root="1"]')).toBeNull();

    act(() => {
      root.render(
        <svg viewBox="0 0 960 600">
          <WaterSurfaceOverlay waterBodies={[wb]} camera={camera} viewport={VIEWPORT} asGroup />
        </svg>,
      );
    });
    expect(container.querySelector('[data-layer="water-surface"]')).not.toBeNull();
  });
});

describe("FL-04b FluidLabelsPanel, density badges, and verdict out-of-model contract", () => {
  it("renders WaterBody extent, cited density ValueBadge, all FL-03 approximation labels, and FL-04b out-of-model items", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);
    const onToggleWaves = vi.fn();
    const onInspectDensity = vi.fn();
    const onSelectWaterBody = vi.fn();

    act(() => {
      root.render(
        <FluidLabelsPanel
          waterBodies={[wb]}
          addedMassEnabled
          visualWavesEnabled
          onToggleVisualWaves={onToggleWaves}
          onInspectDensityBadge={onInspectDensity}
          onSelectWaterBody={onSelectWaterBody}
        />,
      );
    });

    const panel = container.querySelector('[data-fluid-panel="1"]');
    expect(panel).not.toBeNull();
    expect(panel?.getAttribute("data-has-water")).toBe("true");

    // Extent + density value & cite badge
    expect(container.querySelector('[data-fluid-metric="extent"]')?.textContent).toContain("6 × 4 m");
    expect(container.querySelector('[data-fluid-metric="elevation-depth"]')?.textContent).toContain("수심 2 m");
    expect(container.querySelector('[data-fluid-density-value="ocean_basin"]')?.textContent).toContain(
      `${seawater.density.value} kg/m^3`,
    );

    const badgeBtn = container.querySelector<HTMLButtonElement>(".kin-value-badge");
    expect(badgeBtn).not.toBeNull();
    expect(badgeBtn?.classList.contains("kin-value-badge--cite")).toBe(true);
    expect(badgeBtn?.textContent).toContain("인용");
    act(() => {
      badgeBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onInspectDensity).toHaveBeenCalledWith(
      expect.objectContaining({
        waterBodyId: "ocean_basin",
        liquidId: "seawater",
        densityKgPerM3: seawater.density.value,
        badge: "cite",
        declaredOnPlanet: false,
      }),
    );

    // Visual-only wave notice and toggle callback
    expect(container.querySelector('[data-fluid-wave-notice="1"]')?.textContent).toContain(
      VISUAL_WAVES_HONESTY_NOTICE,
    );
    const waveToggle = container.querySelector('[data-fluid-ctl="toggle-visual-waves"]');
    act(() => {
      waveToggle?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onToggleWaves).toHaveBeenCalledWith(false);

    // Select water body callback
    const selectBtn = container.querySelector('[data-fluid-select-body="ocean_basin"]');
    act(() => {
      selectBtn?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    expect(onSelectWaterBody).toHaveBeenCalledWith("ocean_basin");

    // All FL-03a/b/c approximation labels + FL-04b visual-only wave label
    const labelListText = container.querySelector('[data-fluid-label-list="1"]')?.textContent ?? "";
    expect(labelListText).toContain(BUOYANCY_APPROX_LABEL);
    expect(labelListText).toContain(WATER_DRAG_APPROX_LABEL);
    expect(labelListText).toContain(ADDED_MASS_APPROX_LABEL);
    expect(labelListText).toContain(VISUAL_WAVES_MODEL_LABEL);

    // Automatic FL-04b "이 모델이 보지 않는 것" items
    const outOfModel = container.querySelector('[data-fluid-out-of-model="1"]');
    expect(outOfModel).not.toBeNull();
    expect(outOfModel?.textContent).toContain(WATER_OUT_OF_MODEL_HEADING);
    for (const item of WATER_OUT_OF_MODEL_ITEMS) {
      expect(outOfModel?.textContent).toContain(item);
    }

    // Complete rendered panel satisfies verdict-card label & out-of-model validator
    const validation = validateWaterVerdictCardText(panel?.textContent ?? "", [wb]);
    expect(validation).toEqual({
      valid: true,
      missingLabels: [],
      missingOutOfModelItems: [],
    });
  });

  it("shows declared badge and Mars surface-liquid availability note when water is placed on Mars", () => {
    const mars = loadBodyJson("mars");
    const seawater = loadLiquidJson("seawater");
    const marsWater = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, mars);

    act(() => {
      root.render(<FluidLabelsPanel waterBodies={[marsWater]} />);
    });

    const badgeBtn = container.querySelector<HTMLButtonElement>(".kin-value-badge");
    expect(badgeBtn?.classList.contains("kin-value-badge--declared")).toBe(true);
    expect(badgeBtn?.textContent).toContain("사용자 선언");
    expect(badgeBtn?.textContent).toContain("행성 자연 액체 아님");
    expect(
      container.querySelector('[data-fluid-planet-availability="ocean_basin"]')?.textContent,
    ).toContain("표면에 안정한 액체 물 없음");
  });

  it("renders empty state cleanly when there are no water bodies", () => {
    expect(buildFluidLabelsSummary([])).toEqual({
      hasWater: false,
      labels: [],
      outOfModelItems: [],
      visualWaveNotice: null,
    });

    act(() => {
      root.render(<FluidLabelsPanel waterBodies={[]} />);
    });

    expect(container.querySelector('[data-fluid-panel="1"]')?.getAttribute("data-has-water")).toBe(
      "false",
    );
    expect(container.querySelector('[data-fluid-out-of-model="1"]')).toBeNull();
  });

  it("fails verdict-card validation when a water project omits FL-04b labels or out-of-model items", () => {
    const earth = loadBodyJson("earth");
    const seawater = loadLiquidJson("seawater");
    const wb: NormalizedWaterBody = normalizeWaterBody(makeSeaWaterBodySpec(), seawater, earth);

    // Verdict card missing fluid labels MUST fail validation (FL-04b DoD)
    const strippedVerdictCard = "판정: FEASIBLE_FOUND · p_success = 0.92 [0.87, 0.96]";
    const missing = validateWaterVerdictCardText(strippedVerdictCard, [wb]);
    expect(missing.valid).toBe(false);
    expect(missing.missingLabels).toEqual([
      BUOYANCY_APPROX_LABEL,
      WATER_DRAG_APPROX_LABEL,
      ADDED_MASS_APPROX_LABEL,
    ]);
    expect(missing.missingOutOfModelItems).toEqual([...WATER_OUT_OF_MODEL_ITEMS]);

    // Rendering FluidVerdictOutOfModelSection inside a verdict card satisfies the contract
    act(() => {
      root.render(
        <article data-verdict-card="1">
          <p>{strippedVerdictCard}</p>
          <FluidVerdictOutOfModelSection waterBodies={[wb]} />
        </article>,
      );
    });

    const cardText = container.querySelector('[data-verdict-card="1"]')?.textContent ?? "";
    const complete = validateWaterVerdictCardText(cardText, [wb]);
    expect(complete.valid).toBe(true);
    expect(complete.missingLabels).toEqual([]);
    expect(complete.missingOutOfModelItems).toEqual([]);
  });

  it("uses @kinetra/ui tokens exclusively in water.css (zero raw hex/rgba colour literals)", () => {
    const css = readFileSync(join(STUDIO_DIR, "src", "water", "water.css"), "utf8");
    expect(css).not.toMatch(/#[0-9A-Fa-f]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).toContain("var(--kin-");
  });

  it("contains zero hardcoded gravity or liquid density literals across src/water/*.{ts,tsx}", () => {
    const waterDir = join(STUDIO_DIR, "src", "water");
    const files = ["contract.ts", "WaterSurfaceOverlay.tsx", "FluidLabelsPanel.tsx", "index.ts"];
    for (const file of files) {
      const src = readFileSync(join(waterDir, file), "utf8");
      expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.73|1\.62|998\.2|1025|1026)\b/);
      expect(src).not.toMatch(/\b1000\b/);
    }
  });
});
