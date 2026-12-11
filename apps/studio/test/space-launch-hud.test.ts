import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  buildLaunchHudSnapshot,
  buildOrbitElementRows,
  buildOrbitViewGeometry,
  buildSc10SpaceStartCards,
  buildThreePlanetCompareRows,
  checkSpaceSafetyName,
  FORBIDDEN_SPACE_COPY_TERMS,
  formatAltitude,
  formatMass,
  formatSpeed,
  resolveStageStatuses,
  sampleTelemetryAtTime,
  SPACE_MATERIALS,
  SPACE_PARTS_CATALOG,
  SPACE_PLANET_BODIES,
  SPACE_REFERENCE_LIQUID,
  SPACE_START_TEMPLATES,
  type SpaceComparePayload,
} from "../src/space/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

function loadFixture(name: string): SpaceComparePayload {
  return JSON.parse(
    readFileSync(resolve(TEST_DIR, "fixtures", name), "utf8"),
  ) as SpaceComparePayload;
}

describe("SP-05 parts catalog, 5 S1 materials, and SC-10 start templates", () => {
  it("exposes all 5 rocket part kinds backed by existing PartDef definitions and all 5 S1 materials", () => {
    expect(SPACE_PARTS_CATALOG.map((p) => p.kind)).toEqual([
      "bottle_tank",
      "nozzle",
      "fins",
      "nose_cone",
      "stage_coupler",
    ]);
    expect(SPACE_MATERIALS.length).toBe(5);
    for (const part of SPACE_PARTS_CATALOG) {
      expect(part.basePartDef.id.length).toBeGreaterThan(0);
      expect(part.allowedMaterialIds.length).toBe(5);
      expect(part.specs.length).toBeGreaterThanOrEqual(2);
      for (const spec of part.specs) {
        expect(["sim", "cite", "default", "declared", "estimate"]).toContain(spec.badge);
      }
    }
  });

  it("exposes 3 SC-10 start templates that open with no verdict across Earth/Mars/Moon", () => {
    const cards = buildSc10SpaceStartCards();
    expect(cards.map((c) => c.id)).toEqual([
      "water-rocket",
      "model-rocket",
      "two-stage-launcher",
    ]);
    for (const card of cards) {
      expect(card.statusLine).toBe("판정 없음 · L0 조립에서 열림");
      expect(card.opensAsCopy).toBe(true);
      expect(card.supportedPlanets).toEqual(["earth", "mars", "moon"]);
      expect(card.partSummary.length).toBeGreaterThan(0);
    }
    expect(SPACE_START_TEMPLATES.every((t) => t.isVerdict === false)).toBe(true);
  });

  it("loads planet bodies and liquid density from data/ JSON with provenance badges", () => {
    expect(SPACE_PLANET_BODIES.earth.gravity.badge).toBe("cite");
    expect(SPACE_PLANET_BODIES.mars.gravity.badge).toBe("cite");
    expect(SPACE_PLANET_BODIES.moon.gravity.badge).toBe("cite");
    expect(SPACE_REFERENCE_LIQUID.density.badge).toBe("cite");
    expect(SPACE_REFERENCE_LIQUID.density.value).toBeGreaterThan(900);
  });
});

describe("SP-05 CB-03 non-weapon client safety guard mirror", () => {
  it.each([
    "HIMARS Rocket",
    "Tomahawk",
    "ATACMS",
    "Patriot PAC-3",
    "ICBM-1",
    "ballistic missile",
    "warhead test",
    "rocket launcher",
    "미사일 1호",
    "로켓런처",
    "탄두 실험",
    "추진제 배합",
  ])("rejects forbidden weapon/missile/chemistry name: %s", (badName) => {
    const res = checkSpaceSafetyName(badName);
    expect(res.allowed).toBe(false);
    expect(res.message).toBeTruthy();
  });

  it.each([
    "교실용 2L 물로켓",
    "C급 모형로켓",
    "소형 2단 우주발사체",
    "EduSat CubeSat Launcher",
    "Mars Atmosphere Probe",
  ])("accepts educational civilian rocket name: %s", (okName) => {
    const res = checkSpaceSafetyName(okName);
    expect(res.allowed).toBe(true);
    expect(res.code).toBe("ok");
  });
});

describe("SP-05 launch HUD telemetry, stage lifecycle, orbit view, and SC-07 3-planet compare", () => {
  it("interpolates telemetry deterministically and tracks 2-stage separation transitions", () => {
    const compare = loadFixture("space-two-stage-launcher.json");
    const earth = compare.planets.earth;
    const s1Burnout = earth.stages[0]!.burnout_s;
    const s2Ign = earth.stages[1]!.ignition_s;

    const early = buildLaunchHudSnapshot(earth, 10);
    expect(early.stages[0]!.status).toBe("burning");
    expect(early.stages[1]!.status).toBe("standby");
    expect(early.metrics.map((m) => m.id)).toEqual([
      "altitude",
      "speed",
      "mass",
      "twr",
      "thrust",
      "drag",
    ]);

    const sepCoast = resolveStageStatuses(earth.stages, s1Burnout + 1.0);
    expect(sepCoast[0]!.status).toBe("coast_separation");
    expect(sepCoast[1]!.status).toBe("standby");

    const stage2Burn = resolveStageStatuses(earth.stages, s2Ign + 20.0);
    expect(stage2Burn[0]!.status).toBe("separated");
    expect(stage2Burn[1]!.status).toBe("burning");

    const midSample = sampleTelemetryAtTime(earth.telemetry, s2Ign);
    expect(midSample.altitude_m).toBeGreaterThan(0);
    expect(midSample.speed_m_s).toBeGreaterThan(0);
  });

  it("builds valid SVG geometry and 8 badged orbital elements for orbit, escape, and suborbital regimes", () => {
    const launcher = loadFixture("space-two-stage-launcher.json");
    const earthOrbit = buildOrbitViewGeometry(launcher.planets.earth, 0.35);
    expect(earthOrbit.orbitAchieved).toBe(true);
    expect(earthOrbit.periapsisPoint).not.toBeNull();
    expect(earthOrbit.trajectoryPath.split(" ").length).toBeGreaterThan(30);
    expect(earthOrbit.elements.length).toBe(8);
    expect(buildOrbitElementRows(launcher.planets.earth.orbit).every((e) => e.badge)).toBe(true);

    const marsEscape = buildOrbitViewGeometry(launcher.planets.mars, 0.5);
    expect(marsEscape.escapeTrajectory).toBe(true);
    expect(marsEscape.orbitAchieved).toBe(false);

    const water = loadFixture("space-water-rocket.json");
    const suborbital = buildOrbitViewGeometry(water.planets.earth, 0.5);
    expect(suborbital.orbitAchieved).toBe(false);
    expect(suborbital.escapeTrajectory).toBe(false);
    expect(suborbital.periapsisPoint).toBeNull();
  });

  it("builds SC-07 three-planet comparison rows with monotonic apogee ordering for water & model rockets", () => {
    const waterRows = buildThreePlanetCompareRows(loadFixture("space-water-rocket.json"));
    expect(waterRows.map((r) => r.planet)).toEqual(["earth", "mars", "moon"]);
    expect(waterRows[0]!.apogeeM).toBeLessThan(waterRows[1]!.apogeeM);
    expect(waterRows[1]!.apogeeM).toBeLessThan(waterRows[2]!.apogeeM);
    expect(waterRows[0]!.apogeeDeltaVsEarthText).toContain("기준");
    expect(waterRows[2]!.apogeeDeltaVsEarthText).toContain("+");

    const launcherRows = buildThreePlanetCompareRows(loadFixture("space-two-stage-launcher.json"));
    expect(launcherRows[0]!.orbitAchieved).toBe(true);
    expect(launcherRows[1]!.escapeTrajectory).toBe(true);
    expect(launcherRows[2]!.escapeTrajectory).toBe(true);
  });

  it("formats units cleanly and uses zero raw hex colors in space.css and zero combat imports", () => {
    expect(formatAltitude(500)).toEqual({ text: "500.0", unit: "m" });
    expect(formatAltitude(400_000)).toEqual({ text: "400.00", unit: "km" });
    expect(formatSpeed(85)).toEqual({ text: "85.0", unit: "m/s" });
    expect(formatSpeed(7800)).toEqual({ text: "7.80", unit: "km/s" });
    expect(formatMass(0.125)).toEqual({ text: "125.0", unit: "g" });
    expect(formatMass(35000)).toEqual({ text: "35.00", unit: "t" });

    const css = readFileSync(resolve(STUDIO_DIR, "src", "space", "space.css"), "utf8").replace(
      /\/\*[\s\S]*?\*\//g,
      "",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(/i);

    for (const file of ["templates.ts", "launch-hud.ts", "orbit-view.ts", "SpacePanel.tsx"]) {
      const src = readFileSync(resolve(STUDIO_DIR, "src", "space", file), "utf8");
      expect(src).not.toMatch(/from\s+["'][^"']*combat/);
    }
    expect(FORBIDDEN_SPACE_COPY_TERMS.length).toBeGreaterThan(0);
  });
});
