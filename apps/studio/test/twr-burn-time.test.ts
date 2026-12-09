/**
 * B-14 Per-planet TWR and burn-time tests (Issue #446; SC-15 S4 / S5; X-07 parity).
 *
 * Verifies:
 * 1. Exact numerical parity with X-07 `packages/engine/src/kinetra_engine/statics/twr.py`
 *    (hand-calculated rocket fixture: VACCO 48003040 + library `tank`, single & dual thrusters,
 *    overshooting thrust curve, declared 8 kN thruster).
 * 2. Both wet (full propellant) and dry (burnout) TWR per planet (`earth`, `mars`, `moon`),
 *    with `TWR_p * g_p` constant across planets and gravities sourced strictly from `data/bodies/*.json`
 *    (verified dynamically by doubling Earth gravity in an injected `Body` record).
 * 3. Burn time (`propellant_mass / mass_flow_rate`) in SI seconds `[s]`, shared-tank flow summation,
 *    and honest omission (`burnTime === null`, `reason === "no_propellant"`) when unconnected.
 * 4. Complete hiding (`visible === false`, `reason === "no_thruster"`, empty ratios/burns, no fake 0)
 *    when a project has no thruster actuator.
 * 5. Weakest-input V5 badge propagation (`sim` > `cite` > `default` > `declared` > `estimate`),
 *    out-of-catalog modifier (`카탈로그 밖`), and per-input provenance breakdown.
 * 6. Server X-07 payload adapter (`buildTwrSnapshotFromServerPayload`) and B-06e `AssemblyOverlaySnapshot`
 *    integration.
 * 7. SC-15 S4 / S5 React UI rendering, keyboard/click interactions, L0 honesty banner, assumptions
 *    disclosure, zero primary buttons, zero forbidden V1 terms, and identical neutral structure
 *    whether TWR > 1 or TWR < 1.
 * 8. Static source hygiene: zero hardcoded gravity or liquid density literals in `twr-burn-time.ts`.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type {
  Badge,
  Body,
  Instance,
  MassProperties,
  PartDef,
  Project,
  Source,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS } from "@kinetra/ui";
import { describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { computeAssemblyOverlay } from "../src/inspector/assembly-overlay.ts";
import {
  AUTHORITATIVE_PLANET_BODIES,
  AUTHORITATIVE_PLANET_BODY_LIST,
  FORBIDDEN_TWR_TERMS,
  TWR_BURN_TIME_UNIT,
  TWR_CORE_ASSUMPTIONS,
  TWR_CURRENT_PLANET_TAG_KO,
  TWR_DIMENSIONLESS_UNIT,
  TWR_EVIDENCE_GRADE,
  TWR_EVIDENCE_GRADE_LABEL,
  TWR_HONESTY_BANNER_KO,
  TWR_NO_PROPELLANT_REASON_KO,
  TWR_NO_THRUSTER_TITLE_KO,
  TWR_PLANET_ORDER,
  TwrBurnTimeSection,
  buildTwrEvidencePopover,
  buildTwrSnapshotFromServerPayload,
  computeTwrAndBurnTime,
  evaluateTankFullCapacity,
  resolvePlanetBodies,
  type ServerThrustToWeightPayload,
  type TwrBurnTimeSnapshot,
} from "../src/inspector/twr-burn-time.ts";
import { UNIFORM_GRAVITY_MODEL_LABEL } from "../src/verdict/model-labels.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadJson<T>(repoRelPath: string): T {
  return JSON.parse(readFileSync(resolve(REPO_ROOT, repoRelPath), "utf-8")) as T;
}

// Authoritative library parts & planet bodies loaded directly from repo data files.
const EARTH_BODY = loadJson<Body>("data/bodies/earth.json");
const MARS_BODY = loadJson<Body>("data/bodies/mars.json");
const MOON_BODY = loadJson<Body>("data/bodies/moon.json");

const LIBRARY_TANK = loadJson<PartDef>(
  "packages/engine/src/kinetra_engine/parts/library/tank.json",
);
const LIBRARY_VACCO = loadJson<PartDef>(
  "packages/engine/src/kinetra_engine/parts/library/thruster-vacco-48003040.json",
);
const DECLARED_8KN = loadJson<PartDef>("schemas/examples/PartDef.thruster-declared-8kn.json");

// Hand calculations matching `packages/engine/tests/test_thrust.py` & `test_twr.py`.
const LBF = 4.4482216152605;
const LBM = 0.45359237;
const VACCO_THRUST_N = 2.0 * LBF;
const VACCO_FLOW_KG_S = 0.0267 * LBM;
const M_THRUSTER_KG = 0.83 * LBM;
const RHO_AL = 2700.0;
const TANK_R = 0.06;
const TANK_L = 0.2;
const V_INSIDE = Math.PI * (TANK_R - 0.003) ** 2 * (TANK_L - 0.006);
const V_SHELL =
  Math.PI * TANK_R * TANK_R * TANK_L -
  V_INSIDE +
  Math.PI * 0.012 ** 2 * 0.03 +
  0.03 * 0.03 * 0.015 +
  Math.PI * (0.8 * TANK_R) ** 2 * 0.01;
const M_TANK_DRY_KG = RHO_AL * V_SHELL;
const TANK_PROP_DENSITY = LIBRARY_TANK.parameters!.find((p) => p.name === "propellant_density")!
  .default.value;
const TANK_CAPACITY_KG = TANK_PROP_DENSITY * V_INSIDE;
const M_ROCKET_DRY_KG = M_TANK_DRY_KG + M_THRUSTER_KG;
const M_ROCKET_WET_KG = M_ROCKET_DRY_KG + TANK_CAPACITY_KG;

const FIXTURE_SRC: Source = {
  ref: "B-14 test fixture (mirrors packages/engine/tests/test_twr.py)",
  locator: "twr-burn-time.test.ts",
};

const IDENTITY_QUAT = { x: 0, y: 0, z: 0, w: 1 } as const;

function makeMassProperties(params: {
  readonly partId: string;
  readonly massKg: number;
  readonly inputBadges: readonly Badge[];
  readonly densityBadge?: Badge;
  readonly shapeBadge?: Badge;
}): MassProperties {
  const volume = 0.001;
  return {
    part_id: params.partId,
    mass: { value: params.massKg, unit: "kg", badge: "sim", source: FIXTURE_SRC },
    volume: { value: volume, unit: "m^3", badge: "sim", source: FIXTURE_SRC },
    center_of_mass: { x: 0, y: 0, z: 0, unit: "m", badge: "sim", source: FIXTURE_SRC },
    inertia: {
      ixx: 0.01,
      iyy: 0.01,
      izz: 0.01,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: FIXTURE_SRC,
    },
    derivation: {
      method: "analytic-primitives",
      shape: {
        badge: params.shapeBadge ?? "default",
        source: FIXTURE_SRC,
      },
      density: {
        value: params.massKg / volume,
        unit: "kg/m^3",
        badge: params.densityBadge ?? "cite",
        source: FIXTURE_SRC,
      },
      parameters: [],
      components: [],
      input_badges: [...params.inputBadges],
      assumptions: [],
    },
  };
}

function makeInstance(id: string, partId: string, zM = 0.1): Instance {
  return {
    id,
    part: partId,
    material: "al6061-t6",
    parameters: [],
    pose: {
      badge: "declared",
      source: FIXTURE_SRC,
      position: { x: 0, y: 0, z: zM },
      orientation: { ...IDENTITY_QUAT },
    },
  };
}

function makeRocketProject(options: {
  readonly thrusterPart?: PartDef;
  readonly supply?: string | null;
  readonly planet?: "earth" | "mars" | "moon";
  readonly withActuator?: boolean;
} = {}): {
  readonly project: Project;
  readonly massPropertiesByInstance: Readonly<Record<string, MassProperties>>;
} {
  const thrusterPart = options.thrusterPart ?? LIBRARY_VACCO;
  const supply = options.supply === undefined ? "tank" : options.supply;
  const withActuator = options.withActuator ?? true;
  const thrusterShapeBadge: Badge = thrusterPart.shape?.badge ?? "estimate";

  const project: Project = {
    world: { planet: options.planet ?? "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [LIBRARY_TANK, thrusterPart],
      instances: [makeInstance("tank", LIBRARY_TANK.id, 0.2), makeInstance("jet", thrusterPart.id, 0.05)],
      joints: [],
      actuators: withActuator
        ? [{ id: "main", kind: "thruster", instance: "jet", supply }]
        : [],
      schedule: { entries: [] },
    },
  };

  // Mirrors B-01a `Derivation.input_badges`:
  // tank: al6061-t6 density (`cite`) + tank shape/params (`default`)
  // VACCO: steel-a36 density (`cite`) + VACCO estimated outer shape (`estimate`)
  // declared 8kN: steel-a36 density (`cite`) + declared shape (`declared`)
  const massPropertiesByInstance: Record<string, MassProperties> = {
    tank: makeMassProperties({
      partId: LIBRARY_TANK.id,
      massKg: M_TANK_DRY_KG,
      inputBadges: ["cite", "default"],
      shapeBadge: "default",
    }),
    jet: makeMassProperties({
      partId: thrusterPart.id,
      massKg: M_THRUSTER_KG,
      inputBadges: ["cite", thrusterShapeBadge],
      shapeBadge: thrusterShapeBadge,
    }),
  };

  return { project, massPropertiesByInstance };
}

function renderToContainer(element: ReactElement): {
  readonly container: HTMLDivElement;
  readonly unmount: () => void;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function assertZeroForbiddenTerms(text: string): void {
  for (const forbidden of FORBIDDEN_TWR_TERMS) {
    expect(text).not.toContain(forbidden);
  }
}

// ---------------------------------------------------------------------------
// 1. Core X-07 Numerical Parity & Data-Driven Planet Gravity
// ---------------------------------------------------------------------------

describe("B-14 TWR & Burn Time: X-07 Core Parity & Planet Data", () => {
  it("reads planet gravities exclusively from data/bodies/*.json in earth -> mars -> moon order", () => {
    expect(TWR_PLANET_ORDER).toEqual(["earth", "mars", "moon"]);
    expect(AUTHORITATIVE_PLANET_BODY_LIST.map((b) => b.id)).toEqual(["earth", "mars", "moon"]);
    expect(AUTHORITATIVE_PLANET_BODIES.earth.gravity.value).toBe(EARTH_BODY.gravity.value);
    expect(AUTHORITATIVE_PLANET_BODIES.mars.gravity.value).toBe(MARS_BODY.gravity.value);
    expect(AUTHORITATIVE_PLANET_BODIES.moon.gravity.value).toBe(MOON_BODY.gravity.value);
    expect(AUTHORITATIVE_PLANET_BODIES.earth.gravity.badge).toBe("cite");
    expect(AUTHORITATIVE_PLANET_BODIES.mars.gravity.badge).toBe("cite");
    expect(AUTHORITATIVE_PLANET_BODIES.moon.gravity.badge).toBe("cite");
  });

  it("matches X-07 hand calculations for wet TWR, dry TWR, mass, thrust, and burn time on all three planets", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ planet: "mars" });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    expect(snap.visible).toBe(true);
    expect(snap.reason).toBeNull();
    expect(snap.grade).toBe(TWR_EVIDENCE_GRADE);
    expect(snap.gradeLabel).toBe(TWR_EVIDENCE_GRADE_LABEL);
    expect(snap.currentPlanet).toBe("mars");

    // Mass & thrust match X-07 `test_twr.py` to 1e-12 relative accuracy
    expect(snap.dryMass.value).toBeCloseTo(M_ROCKET_DRY_KG, 10);
    expect(snap.propellantMass?.value).toBeCloseTo(TANK_CAPACITY_KG, 10);
    expect(snap.mass.value).toBeCloseTo(M_ROCKET_WET_KG, 10);
    expect(snap.thrust?.value).toBeCloseTo(VACCO_THRUST_N, 10);

    // Three planets in fixed order with exact wet & dry TWR
    expect(snap.ratios.map((r) => r.planet)).toEqual(["earth", "mars", "moon"]);
    const expectedGravities = {
      earth: EARTH_BODY.gravity.value,
      mars: MARS_BODY.gravity.value,
      moon: MOON_BODY.gravity.value,
    } as const;

    for (const row of snap.ratios) {
      const g = expectedGravities[row.planet];
      expect(row.gravity.value).toBe(g);
      expect(row.isCurrentPlanet).toBe(row.planet === "mars");
      const expectedWet = VACCO_THRUST_N / (M_ROCKET_WET_KG * g);
      const expectedDry = VACCO_THRUST_N / (M_ROCKET_DRY_KG * g);
      expect(row.ratio.value).toBeCloseTo(expectedWet, 10);
      expect(row.wetRatio.value).toBeCloseTo(expectedWet, 10);
      expect(row.dryRatio.value).toBeCloseTo(expectedDry, 10);
      expect(row.dryRatio.value).toBeGreaterThan(row.wetRatio.value);
      expect(row.hasPropellantDelta).toBe(true);
      expect(row.wetRatio.displayUnit).toBe(TWR_DIMENSIONLESS_UNIT);
    }

    // Invariant: TWR_p * g_p is identical across Earth, Mars, and Moon
    const products = snap.ratios.map((r) => r.wetRatio.value * r.gravity.value);
    expect(products[1]).toBeCloseTo(products[0]!, 10);
    expect(products[2]).toBeCloseTo(products[0]!, 10);

    // Burn time = capacity / flow (~163.50 s)
    expect(snap.burns).toHaveLength(1);
    const burn = snap.burns[0]!;
    expect(burn.actuatorId).toBe("main");
    expect(burn.instanceId).toBe("jet");
    expect(burn.tankInstanceId).toBe("tank");
    expect(burn.sharedWith).toEqual([]);
    expect(burn.reason).toBeNull();
    expect(burn.massFlow.value).toBeCloseTo(VACCO_FLOW_KG_S, 10);
    expect(burn.burnTime?.value).toBeCloseTo(TANK_CAPACITY_KG / VACCO_FLOW_KG_S, 10);
    expect(burn.burnTime?.displayUnit).toBe(TWR_BURN_TIME_UNIT);
  });

  it("changes Earth TWR proportionally when injected Earth body data gravity is doubled", () => {
    const { project, massPropertiesByInstance } = makeRocketProject();
    const doubledEarth: Body = {
      ...EARTH_BODY,
      gravity: {
        ...EARTH_BODY.gravity,
        value: EARTH_BODY.gravity.value * 2,
      },
    };
    const base = computeTwrAndBurnTime({ project, massPropertiesByInstance });
    const modified = computeTwrAndBurnTime({
      project,
      massPropertiesByInstance,
      options: { bodies: { earth: doubledEarth } },
    });

    const baseEarth = base.ratios.find((r) => r.planet === "earth")!;
    const modEarth = modified.ratios.find((r) => r.planet === "earth")!;
    expect(modEarth.gravity.value).toBe(EARTH_BODY.gravity.value * 2);
    expect(modEarth.wetRatio.value).toBeCloseTo(baseEarth.wetRatio.value / 2, 12);
    expect(modEarth.dryRatio.value).toBeCloseTo(baseEarth.dryRatio.value / 2, 12);

    // Rejects invalid non-positive gravity from corrupt body data
    expect(() =>
      resolvePlanetBodies({
        earth: { ...EARTH_BODY, gravity: { ...EARTH_BODY.gravity, value: 0 } },
      }),
    ).toThrow(/Invalid planet gravity/);
  });

  it("computes shared-tank burn time when two thrusters draw on the same tank", () => {
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [],
        parts: [LIBRARY_TANK, LIBRARY_VACCO],
        instances: [
          makeInstance("tank", LIBRARY_TANK.id, 0.2),
          makeInstance("jet-a", LIBRARY_VACCO.id, 0.05),
          makeInstance("jet-b", LIBRARY_VACCO.id, 0.05),
        ],
        joints: [],
        actuators: [
          { id: "a", kind: "thruster", instance: "jet-a", supply: "tank" },
          { id: "b", kind: "thruster", instance: "jet-b", supply: "tank" },
        ],
        schedule: { entries: [] },
      },
    };
    const massPropertiesByInstance: Record<string, MassProperties> = {
      tank: makeMassProperties({ partId: LIBRARY_TANK.id, massKg: M_TANK_DRY_KG, inputBadges: ["cite", "default"] }),
      "jet-a": makeMassProperties({ partId: LIBRARY_VACCO.id, massKg: M_THRUSTER_KG, inputBadges: ["cite", "estimate"] }),
      "jet-b": makeMassProperties({ partId: LIBRARY_VACCO.id, massKg: M_THRUSTER_KG, inputBadges: ["cite", "estimate"] }),
    };

    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });
    const expectedWetMass = M_TANK_DRY_KG + 2 * M_THRUSTER_KG + TANK_CAPACITY_KG;
    expect(snap.mass.value).toBeCloseTo(expectedWetMass, 10);
    expect(snap.thrust?.value).toBeCloseTo(2 * VACCO_THRUST_N, 10);
    expect(snap.burns.map((b) => [b.actuatorId, b.sharedWith])).toEqual([
      ["a", ["b"]],
      ["b", ["a"]],
    ]);
    for (const burn of snap.burns) {
      expect(burn.burnTime?.value).toBeCloseTo(TANK_CAPACITY_KG / (2 * VACCO_FLOW_KG_S), 10);
    }
  });

  it("uses overshooting thrust-curve peak and scales mass flow proportionally (X-07 parity)", () => {
    const overshootVacco: PartDef = {
      ...LIBRARY_VACCO,
      curves: [
        {
          name: "thrust",
          curve: {
            badge: "estimate",
            source: FIXTURE_SRC,
            x_unit: "s",
            y_unit: "N",
            points: [
              { x: 0.0, y: 0.0 },
              { x: 0.007, y: VACCO_THRUST_N },
              { x: 0.014, y: 1.5 * VACCO_THRUST_N },
              { x: 0.021, y: VACCO_THRUST_N },
            ],
          },
        },
      ],
    };
    const { project, massPropertiesByInstance } = makeRocketProject({ thrusterPart: overshootVacco });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    const burn = snap.burns[0]!;
    expect(burn.maxThrust.value).toBeCloseTo(1.5 * VACCO_THRUST_N, 10);
    expect(burn.maxThrust.badge).toBe("estimate");
    expect(burn.massFlow.value).toBeCloseTo(1.5 * VACCO_FLOW_KG_S, 10);
    expect(burn.burnTime?.value).toBeCloseTo(TANK_CAPACITY_KG / (1.5 * VACCO_FLOW_KG_S), 10);
    expect(burn.burnTime?.badge).toBe("estimate");
  });

  it("hides TWR and burn time completely when the project has no thruster actuator", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ withActuator: false });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    expect(snap.visible).toBe(false);
    expect(snap.reason).toBe("no_thruster");
    expect(snap.thrust).toBeNull();
    expect(snap.ratios).toEqual([]);
    expect(snap.burns).toEqual([]);
    expect(snap.primaryBurn).toBeNull();
    expect(snap.weakestRatioBadge).toBeNull();
    expect(snap.weakestBurnBadge).toBeNull();
    // Total mass is still honestly computed even without thrusters
    expect(snap.mass.value).toBeCloseTo(M_ROCKET_WET_KG, 10);
  });

  it("keeps per-planet TWR and omits burn time with reason `no_propellant` when thruster has no tank", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ supply: null });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    expect(snap.visible).toBe(true);
    expect(snap.reason).toBeNull();
    expect(snap.ratios).toHaveLength(3);
    const burn = snap.burns[0]!;
    expect(burn.tankInstanceId).toBeNull();
    expect(burn.burnTime).toBeNull();
    expect(burn.reason).toBe("no_propellant");
    expect(burn.reasonKo).toBe(TWR_NO_PROPELLANT_REASON_KO);
    expect(snap.weakestBurnBadge).toBeNull();
    // Tank is still on the design and weighs when full (X-07 / thrust.md rule 2)
    expect(snap.mass.value).toBeCloseTo(M_ROCKET_WET_KG, 10);
  });
});

// ---------------------------------------------------------------------------
// 2. V5 Weakest-Input Badges, Out-of-Catalog Modifier, Server & Overlay Adapters
// ---------------------------------------------------------------------------

describe("B-14 TWR & Burn Time: V5 Provenance, Badges, Server & Overlay Parity", () => {
  it("propagates weakest input badge on library VACCO rocket (`estimate` for TWR, `default` for burn time)", () => {
    const { project, massPropertiesByInstance } = makeRocketProject();
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    // VACCO shape is `estimate` -> mass is `estimate` -> TWR is `estimate` (never hidden behind `sim`)
    expect(snap.mass.badge).toBe("estimate");
    expect(snap.thrust?.badge).toBe("cite");
    expect(snap.weakestRatioBadge).toBe("estimate");
    expect(snap.weakestRatioBadgeLabelKo).toBe(VALUE_BADGE_LABELS.estimate);
    for (const row of snap.ratios) {
      expect(row.wetRatio.badge).toBe("estimate");
      const byInput = Object.fromEntries(row.wetRatio.inputs.map((r) => [r.input, r.badges]));
      expect(byInput.gravity).toEqual(["cite"]);
      expect(byInput.mass).toEqual(["cite", "default", "estimate"]);
      expect(byInput.thrust).toEqual(["cite"]);
    }
    // Burn time inputs: propellant (`default`) + VACCO propellant_flow (`cite`) -> weakest is `default`
    expect(snap.burns[0]!.burnTime?.badge).toBe("default");
    expect(snap.weakestBurnBadge).toBe("default");
  });

  it("propagates `declared` badge and `카탈로그 밖` modifier for declared 8 kN thruster", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ thrusterPart: DECLARED_8KN });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    expect(snap.thrust?.badge).toBe("declared");
    expect(snap.thrust?.modifier).toBe("카탈로그 밖");
    expect(snap.weakestRatioBadge).toBe("declared");
    expect(snap.weakestRatioBadgeModifier).toBe("카탈로그 밖");
    expect(snap.burns[0]!.outOfCatalog).toBe(true);
    expect(snap.burns[0]!.burnTime?.badge).toBe("declared");
    expect(snap.inputSummary.thrust?.outOfCatalog).toBe(true);
    expect(snap.inputSummary.thrust?.modifier).toBe("카탈로그 밖");
  });

  it("integrates with B-06e AssemblyOverlaySnapshot and adapts server X-07 payloads without drift", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ planet: "moon" });
    const instances = project.design!.instances!;
    const tankCap = evaluateTankFullCapacity(LIBRARY_TANK, instances[0]!)!;
    const overlay = computeAssemblyOverlay(
      [
        {
          instance: instances[0]!,
          part: LIBRARY_TANK,
          massProperties: massPropertiesByInstance.tank!,
          propellantMassKg: tankCap.capacityKg,
          propellantBadges: tankCap.inputBadges,
        },
        {
          instance: instances[1]!,
          part: LIBRARY_VACCO,
          massProperties: massPropertiesByInstance.jet!,
        },
      ],
      { mode: "wet" },
    );

    const direct = computeTwrAndBurnTime({ project, massPropertiesByInstance });
    const fromOverlay = computeTwrAndBurnTime({ project, assemblyOverlay: overlay });

    expect(fromOverlay.mass.value).toBeCloseTo(direct.mass.value, 10);
    expect(fromOverlay.dryMass.value).toBeCloseTo(direct.dryMass.value, 10);
    for (let i = 0; i < 3; i += 1) {
      expect(fromOverlay.ratios[i]!.wetRatio.value).toBeCloseTo(direct.ratios[i]!.wetRatio.value, 10);
      expect(fromOverlay.ratios[i]!.dryRatio.value).toBeCloseTo(direct.ratios[i]!.dryRatio.value, 10);
    }

    // Server payload round-trip
    const payload: ServerThrustToWeightPayload = {
      mass: {
        value: direct.mass.value,
        unit: "kg",
        badge: direct.mass.badge,
        inputs: direct.mass.inputs.map((r) => ({ input: r.input, badges: r.badges })),
      },
      dry_mass: {
        value: direct.dryMass.value,
        unit: "kg",
        badge: direct.dryMass.badge,
        inputs: direct.dryMass.inputs.map((r) => ({ input: r.input, badges: r.badges })),
      },
      thrust: {
        value: direct.thrust!.value,
        unit: "N",
        badge: direct.thrust!.badge,
        inputs: direct.thrust!.inputs.map((r) => ({ input: r.input, badges: r.badges })),
      },
      ratios: direct.ratios.map((row) => ({
        planet: row.planet,
        gravity: row.gravity,
        ratio: {
          value: row.wetRatio.value,
          unit: "1",
          badge: row.wetRatio.badge,
          inputs: row.wetRatio.inputs.map((r) => ({ input: r.input, badges: r.badges })),
        },
      })),
      burns: direct.burns.map((b) => ({
        actuator: b.actuatorId,
        instance: b.instanceId,
        max_thrust: {
          value: b.maxThrust.value,
          unit: "N",
          badge: b.maxThrust.badge,
          inputs: b.maxThrust.inputs.map((r) => ({ input: r.input, badges: r.badges })),
        },
        mass_flow: {
          value: b.massFlow.value,
          unit: "kg/s",
          badge: b.massFlow.badge,
          inputs: b.massFlow.inputs.map((r) => ({ input: r.input, badges: r.badges })),
        },
        tank: b.tankInstanceId,
        shared_with: b.sharedWith,
        burn_time: b.burnTime
          ? {
              value: b.burnTime.value,
              unit: "s",
              badge: b.burnTime.badge,
              inputs: b.burnTime.inputs.map((r) => ({ input: r.input, badges: r.badges })),
            }
          : null,
        reason: b.reason,
      })),
      reason: null,
    };

    const fromServer = buildTwrSnapshotFromServerPayload(payload, { project });
    expect(fromServer.visible).toBe(true);
    expect(fromServer.currentPlanet).toBe("moon");
    expect(fromServer.ratios.map((r) => r.wetRatio.value)).toEqual(
      direct.ratios.map((r) => r.wetRatio.value),
    );
    expect(fromServer.burns[0]!.burnTime?.value).toBeCloseTo(direct.burns[0]!.burnTime!.value, 12);

    // Server payload with no_thruster
    const emptyServer = buildTwrSnapshotFromServerPayload(
      { ...payload, thrust: null, ratios: [], burns: [], reason: "no_thruster" },
      { project },
    );
    expect(emptyServer.visible).toBe(false);
    expect(emptyServer.reason).toBe("no_thruster");
  });

  it("includes all honesty caveats (full propellant, max thrust, atmosphere/vacuum, uniform-g) and builds evidence popovers", () => {
    const { project, massPropertiesByInstance } = makeRocketProject();
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });

    const allAssumptions = snap.assumptions.join(" ");
    expect(allAssumptions).toContain("추진제 가득");
    expect(allAssumptions).toContain("최대 추력");
    expect(allAssumptions).toContain("대기에 따른 추력 변화 없음");
    expect(allAssumptions).toContain("진공·해면");
    expect(allAssumptions).toContain(UNIFORM_GRAVITY_MODEL_LABEL);
    expect(snap.assumptions).toBe(TWR_CORE_ASSUMPTIONS);

    const twrPop = buildTwrEvidencePopover(snap, "twr");
    expect(twrPop.badge).toBe("estimate");
    expect(twrPop.planetGravitySources).toHaveLength(3);
    expect(twrPop.inputs.map((i) => i.input)).toEqual(["gravity", "mass", "thrust"]);

    const burnPop = buildTwrEvidencePopover(snap, "burn_time");
    expect(burnPop.badge).toBe("default");
    expect(burnPop.inputs.map((i) => i.input)).toEqual(["propellant", "propellant_flow"]);

    const l0Pop = buildTwrEvidencePopover(snap, "l0_grade");
    expect(l0Pop.badge).toBeNull();
    assertZeroForbiddenTerms(l0Pop.noteKo);
    assertZeroForbiddenTerms(twrPop.noteKo);
    assertZeroForbiddenTerms(burnPop.noteKo);
  });
});

// ---------------------------------------------------------------------------
// 3. SC-15 S4 / S5 React Component Rendering, Accessibility & Honesty Guards
// ---------------------------------------------------------------------------

describe("B-14 TWR & Burn Time: SC-15 S4 / S5 React UI", () => {
  it("renders SC-15 S4 three planets in fixed order, wet+dry TWR, burn time [s], V5 badges, L0 honesty, and zero primary buttons", () => {
    const { project, massPropertiesByInstance } = makeRocketProject({ planet: "earth" });
    const snap = computeTwrAndBurnTime({ project, massPropertiesByInstance });
    const onInspect = vi.fn();

    const { container, unmount } = renderToContainer(
      createElement(TwrBurnTimeSection, {
        snapshot: snap,
        onInspectEvidence: onInspect,
      }),
    );

    try {
      // Three planets strictly in earth -> mars -> moon order
      const planetRows = [...container.querySelectorAll("[data-planet]")];
      expect(planetRows.map((el) => el.getAttribute("data-planet"))).toEqual([
        "earth",
        "mars",
        "moon",
      ]);

      // Earth has text tag `현재`; Mars and Moon do not
      expect(container.querySelector('[data-testid="twr-current-earth"]')?.textContent).toBe(
        TWR_CURRENT_PLANET_TAG_KO,
      );
      expect(container.querySelector('[data-testid="twr-current-mars"]')).toBeNull();
      expect(container.querySelector('[data-testid="twr-current-moon"]')).toBeNull();

      // Wet and dry TWR displayed with dimensionless `–` unit
      expect(container.querySelector('[data-testid="twr-wet-earth"]')?.textContent).toBe(
        snap.ratios[0]!.wetRatio.formatted,
      );
      expect(container.querySelector('[data-testid="twr-dry-earth"]')?.textContent).toContain(
        snap.ratios[0]!.dryRatio.formatted,
      );

      // Burn time displayed in SI seconds [s]
      expect(container.querySelector('[data-testid="twr-burn-time-value"]')?.textContent).toBe(
        snap.burns[0]!.burnTime!.formatted,
      );
      expect(container.querySelector('[data-testid="twr-burn-time-row"]')?.textContent).toContain(
        TWR_BURN_TIME_UNIT,
      );

      // Mandatory L0 honesty banner visible
      expect(container.querySelector('[data-testid="twr-honesty-banner"]')?.textContent).toBe(
        TWR_HONESTY_BANNER_KO,
      );

      // Zero primary buttons anywhere inside the section (SC-15 §0 hard constraint #3)
      expect(container.querySelectorAll('[class*="primary"], [data-variant="primary"]')).toHaveLength(0);

      // Identical neutral structure for TWR < 1 (Earth ~0.35) and TWR > 1 (Moon ~2.12)
      const earthClass = container.querySelector('[data-testid="twr-planet-earth"]')?.className;
      const moonClass = container.querySelector('[data-testid="twr-planet-moon"]')?.className;
      expect(snap.ratios[0]!.wetRatio.value).toBeLessThan(1);
      expect(snap.ratios[2]!.wetRatio.value).toBeGreaterThan(1);
      expect(earthClass).toBe(moonClass);

      // Zero forbidden V1 terms across all rendered copy
      assertZeroForbiddenTerms(container.textContent ?? "");

      // Clicking TWR badge opens inline V5 evidence popover; Esc closes it
      const ratioBadge = container.querySelector(
        '[data-testid="twr-ratio-badge"]',
      ) as HTMLButtonElement;
      expect(ratioBadge).not.toBeNull();
      expect(ratioBadge.disabled).toBe(false);
      act(() => {
        ratioBadge.click();
      });
      expect(onInspect).toHaveBeenCalledTimes(1);
      expect(container.querySelector('[data-testid="twr-evidence-popover"]')).not.toBeNull();

      act(() => {
        container
          .querySelector('[data-testid="twr-section"]')!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(container.querySelector('[data-testid="twr-evidence-popover"]')).toBeNull();

      // Opening `가정` subheader (SC-15 S5a) reveals inputs (gravity from data/bodies, mass, thrust) and assumptions
      const assumptionsBtn = container.querySelector(
        '[data-testid="twr-assumptions-header"]',
      ) as HTMLButtonElement;
      expect(assumptionsBtn.getAttribute("aria-expanded")).toBe("false");
      act(() => {
        assumptionsBtn.click();
      });
      expect(assumptionsBtn.getAttribute("aria-expanded")).toBe("true");
      const assumptionsRegion = container.querySelector('[data-testid="twr-assumptions-region"]');
      expect(assumptionsRegion).not.toBeNull();
      expect(assumptionsRegion?.textContent).toContain("data/bodies");
      expect(assumptionsRegion?.textContent).toContain(UNIFORM_GRAVITY_MODEL_LABEL);
      assertZeroForbiddenTerms(container.textContent ?? "");
    } finally {
      unmount();
    }
  });

  it("renders SC-15 S5(b) no-propellant state and SC-15 S5(c) no-thruster hidden state", () => {
    // S5(b): thruster without tank -> TWR rows shown, burn time replaced by reason text (no fake 0 s)
    const noProp = makeRocketProject({ supply: null });
    const noPropSnap = computeTwrAndBurnTime(noProp);
    const viewB = renderToContainer(createElement(TwrBurnTimeSection, { snapshot: noPropSnap }));
    try {
      expect(viewB.container.querySelectorAll("[data-planet]")).toHaveLength(3);
      expect(viewB.container.querySelector('[data-testid="twr-burn-time-value"]')).toBeNull();
      expect(
        viewB.container.querySelector('[data-testid="twr-burn-no-propellant"]')?.textContent,
      ).toBe(TWR_NO_PROPELLANT_REASON_KO);
      assertZeroForbiddenTerms(viewB.container.textContent ?? "");
    } finally {
      viewB.unmount();
    }

    // S5(c): no thruster -> hidden (no accordion header, no planet rows, no numbers, shows `추력기 없음`)
    const noThruster = makeRocketProject({ withActuator: false });
    const noThrusterSnap: TwrBurnTimeSnapshot = computeTwrAndBurnTime(noThruster);
    const viewC = renderToContainer(createElement(TwrBurnTimeSection, { snapshot: noThrusterSnap }));
    try {
      expect(viewC.container.querySelector('[data-testid="twr-section-empty"]')).not.toBeNull();
      expect(viewC.container.querySelector('[data-testid="twr-section-header"]')).toBeNull();
      expect(viewC.container.querySelectorAll("[data-planet]")).toHaveLength(0);
      expect(viewC.container.querySelector('[data-testid="twr-no-thruster"]')?.textContent).toBe(
        TWR_NO_THRUSTER_TITLE_KO,
      );
      assertZeroForbiddenTerms(viewC.container.textContent ?? "");
    } finally {
      viewC.unmount();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. Static Source Hygiene (W-01 / FL-02a Literal Guards)
// ---------------------------------------------------------------------------

describe("B-14 TWR & Burn Time: Source Hygiene", () => {
  it("contains zero hardcoded gravity or liquid density literals and imports data/bodies JSON", () => {
    const src = readFileSync(
      resolve(STUDIO_DIR, "src/inspector/twr-burn-time.ts"),
      "utf-8",
    );
    expect(src).toContain('data/bodies/earth.json"');
    expect(src).toContain('data/bodies/mars.json"');
    expect(src).toContain('data/bodies/moon.json"');

    // Strip comments and string literals before checking numeric tokens
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/\/\/[^\n]*/g, " ")
      .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, " ");
    const forbiddenLiterals = [
      /\b9\.80665\b/,
      /\b9\.81\b/,
      /\b9\.8\b/,
      /\b3\.73\b/,
      /\b3\.72\b/,
      /\b3\.71\b/,
      /\b3\.7\b/,
      /\b1\.62\b/,
      /\b1\.6\b/,
      /\b998\.2\b/,
      /\b1025\b/,
      /\b1026\b/,
    ];
    for (const re of forbiddenLiterals) {
      expect(stripped).not.toMatch(re);
    }
  });
});
