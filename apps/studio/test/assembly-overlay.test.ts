import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Badge,
  Instance,
  MassProperties,
  Material,
  PartDef,
  Project,
  Quaternion,
  Source,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import { describe, expect, it, vi } from "vitest";
import {
  ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS,
  ASSEMBLY_OVERLAY_EVIDENCE_LABEL,
  ASSEMBLY_OVERLAY_EVIDENCE_LEVEL,
  ASSEMBLY_OVERLAY_HONESTY_NOTE,
  ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL,
  AUTO_TONNE_THRESHOLD_KG,
  AssemblyOverlay,
  BADGE_STRENGTH_ORDER,
  DEFAULT_COM_MARKER_RADIUS_PX,
  FORBIDDEN_ASSEMBLY_OVERLAY_TERMS,
  buildAssemblyOverlayFromProject,
  buildAssemblyOverlayFromServerSummary,
  compensatedSum,
  computeAssemblyOverlay,
  formatAssemblyMass,
  projectAssemblyOverlay,
  rankBadgesByStrength,
  resolveAssemblyMassUnit,
  verifyAssemblyMassParity,
  weakestOverlayBadge,
  type AssemblyInstanceMassInput,
  type RawServerMassSummary,
} from "../src/inspector/assembly-overlay.ts";
import { createDefaultCamera, type ViewportSize } from "../src/viewport/camera.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const VIEWPORT: ViewportSize = { width: 960, height: 600 };

const CITE_SRC: Source = {
  ref: "Kaiser Aluminum 6061-T6 Datasheet (test fixture)",
  locator: "Table 1, page 2",
};
const DEFAULT_SRC: Source = {
  ref: "Kinetra default parameter fixture",
};
const DECLARED_SRC: Source = {
  ref: "Founder declared payload mass (test fixture)",
  declared_by: "founder-test",
  declared_at: "2026-12-09T00:00:00Z",
};
const ESTIMATE_SRC: Source = {
  ref: "Rough CAD envelope estimate (test fixture)",
};
const SIM_SRC: Source = {
  ref: "kinetra_engine.parts.mass_properties (analytic primitives)",
};

const IDENTITY_QUAT: Quaternion = { x: 0, y: 0, z: 0, w: 1 };

function makeMaterial(id: string, name: string, densityKgM3: number, badge: Badge = "cite"): Material {
  const src = badge === "declared" ? DECLARED_SRC : badge === "default" ? DEFAULT_SRC : CITE_SRC;
  return {
    id,
    name,
    density: { value: densityKgM3, unit: "kg/m^3", badge, source: src },
    yield_strength: { value: 276e6, unit: "Pa", badge, source: src },
    elastic_modulus: { value: 68.95e9, unit: "Pa", badge, source: src },
    friction: { value: 0.38, unit: "1", badge, source: src },
  };
}

function makePart(
  id: string,
  name: string,
  options: {
    readonly massParameter?: string | null;
    readonly defaultMassKg?: number;
    readonly role?: PartDef["role"];
  } = {},
): PartDef {
  const massParam = options.massParameter ?? null;
  return {
    id,
    name,
    role: options.role ?? null,
    mass_parameter: massParam,
    parameters: massParam
      ? [
          {
            name: massParam,
            unit: "kg",
            default: { value: options.defaultMassKg ?? 1, unit: "kg", badge: "default", source: DEFAULT_SRC },
            min: { value: 0.05, unit: "kg", badge: "default", source: DEFAULT_SRC },
            max: { value: 500, unit: "kg", badge: "default", source: DEFAULT_SRC },
          },
        ]
      : [],
    snap_points: [],
  };
}

function makeInstance(params: {
  readonly id: string;
  readonly part: string;
  readonly position: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientation?: Quaternion;
  readonly poseBadge?: Badge;
  readonly material?: string | null;
  readonly declaredMassKg?: { readonly name: string; readonly value: number; readonly badge?: Badge };
}): Instance {
  const poseBadge = params.poseBadge ?? "cite";
  const poseSource =
    poseBadge === "declared"
      ? DECLARED_SRC
      : poseBadge === "estimate"
        ? ESTIMATE_SRC
        : poseBadge === "default"
          ? DEFAULT_SRC
          : CITE_SRC;
  return {
    id: params.id,
    part: params.part,
    material: params.material ?? null,
    parameters: params.declaredMassKg
      ? [
          {
            name: params.declaredMassKg.name,
            value: params.declaredMassKg.value,
            unit: "kg",
            badge: params.declaredMassKg.badge ?? "declared",
            source: (params.declaredMassKg.badge ?? "declared") === "declared" ? DECLARED_SRC : CITE_SRC,
          },
        ]
      : [],
    pose: {
      badge: poseBadge,
      source: poseSource,
      position: { ...params.position },
      orientation: params.orientation ?? IDENTITY_QUAT,
    },
  };
}

function makeMassProperties(params: {
  readonly partId: string;
  readonly massKg: number;
  readonly localCom: { readonly x: number; readonly y: number; readonly z: number };
  readonly volumeM3?: number;
  readonly densityKgM3?: number;
  readonly materialId?: string | null;
  readonly shapeBadge?: Badge;
  readonly densityBadge?: Badge;
  readonly inputBadges?: readonly Badge[];
}): MassProperties {
  const volume = params.volumeM3 ?? 0.001;
  const densityVal = params.densityKgM3 ?? params.massKg / volume;
  const shapeBadge = params.shapeBadge ?? "cite";
  const densityBadge = params.densityBadge ?? "cite";
  const inputBadges = params.inputBadges
    ? [...params.inputBadges]
    : [...rankBadgesByStrength([shapeBadge, densityBadge])];
  return {
    part_id: params.partId,
    volume: { value: volume, unit: "m^3", badge: "sim", source: SIM_SRC },
    mass: { value: params.massKg, unit: "kg", badge: "sim", source: SIM_SRC },
    center_of_mass: {
      x: params.localCom.x,
      y: params.localCom.y,
      z: params.localCom.z,
      unit: "m",
      badge: "sim",
      source: SIM_SRC,
    },
    inertia: {
      ixx: 0.01,
      iyy: 0.01,
      izz: 0.01,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: SIM_SRC,
    },
    derivation: {
      method: "analytic-primitives",
      shape: {
        badge: shapeBadge,
        source: shapeBadge === "estimate" ? ESTIMATE_SRC : shapeBadge === "declared" ? DECLARED_SRC : CITE_SRC,
      },
      material_id: params.materialId ?? null,
      density: {
        value: densityVal,
        unit: "kg/m^3",
        badge: densityBadge,
        source: densityBadge === "declared" ? DECLARED_SRC : densityBadge === "default" ? DEFAULT_SRC : CITE_SRC,
      },
      parameters: [],
      components: [],
      input_badges: inputBadges,
      assumptions: ["Homogeneous rigid body"],
    },
  };
}

describe("B-06e AssemblyOverlay: whole-assembly mass & CoM summation", () => {
  it("matches hand calculation for a 3-part assembly with rotated local CoM offsets", () => {
    // Part A: 10 kg, local CoM (0.1, 0, 0), world pose (0, 0, 0.2), identity -> world (0.1, 0, 0.2)
    // Part B: 5 kg, local CoM (0.2, 0, 0), world pose (1, 0, 0.2), +90° about +Z -> local (0.2, 0, 0) rotates to (0, 0.2, 0) -> world (1, 0.2, 0.2)
    // Part C: 15 kg, local CoM (0, 0, 0.1), world pose (-0.5, 0.4, 0.5), identity -> world (-0.5, 0.4, 0.6)
    // Total mass = 30 kg
    // Mx = 10*0.1 + 5*1.0 + 15*(-0.5) = 1 + 5 - 7.5 = -1.5 -> x = -0.05
    // My = 10*0 + 5*0.2 + 15*0.4 = 0 + 1 + 6 = 7.0 -> y = 7/30
    // Mz = 10*0.2 + 5*0.2 + 15*0.6 = 2 + 1 + 9 = 12.0 -> z = 0.4
    const rotZ90: Quaternion = { x: 0, y: 0, z: Math.SQRT1_2, w: Math.SQRT1_2 };
    const matAl = makeMaterial("al6061-t6", "Al 6061-T6", 2700, "cite");

    const inputs: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "part-b", part: "arm", position: { x: 1, y: 0, z: 0.2 }, orientation: rotZ90, material: "al6061-t6" }),
        part: makePart("arm", "팔"),
        material: matAl,
        massProperties: makeMassProperties({ partId: "arm", massKg: 5, localCom: { x: 0.2, y: 0, z: 0 }, materialId: "al6061-t6" }),
      },
      {
        instance: makeInstance({ id: "part-a", part: "base", position: { x: 0, y: 0, z: 0.2 }, material: "al6061-t6" }),
        part: makePart("base", "기반"),
        material: matAl,
        massProperties: makeMassProperties({ partId: "base", massKg: 10, localCom: { x: 0.1, y: 0, z: 0 }, materialId: "al6061-t6" }),
      },
      {
        instance: makeInstance({ id: "part-c", part: "payload", position: { x: -0.5, y: 0.4, z: 0.5 }, declaredMassKg: { name: "mass", value: 15 } }),
        part: makePart("payload", "탑재체", { massParameter: "mass", defaultMassKg: 10 }),
        material: null,
        massProperties: makeMassProperties({
          partId: "payload",
          massKg: 15,
          localCom: { x: 0, y: 0, z: 0.1 },
          materialId: null,
          shapeBadge: "cite",
          densityBadge: "declared",
          inputBadges: ["cite", "declared"],
        }),
      },
    ];

    const snap = computeAssemblyOverlay(inputs);

    expect(snap.isEmpty).toBe(false);
    expect(snap.isPartial).toBe(false);
    expect(snap.includedInstanceCount).toBe(3);
    expect(snap.totalMassKg).toBeCloseTo(30, 12);
    expect(snap.centerOfMassM).not.toBeNull();
    expect(snap.centerOfMassM!.x).toBeCloseTo(-0.05, 12);
    expect(snap.centerOfMassM!.y).toBeCloseTo(7 / 30, 12);
    expect(snap.centerOfMassM!.z).toBeCloseTo(0.4, 12);
    expect(snap.comGroundProjectionM).toEqual({
      x: snap.centerOfMassM!.x,
      y: snap.centerOfMassM!.y,
      z: 0,
    });
    expect(snap.comHeightM).toBeCloseTo(0.4, 12);

    const parity = verifyAssemblyMassParity(snap, {
      totalMassKg: 30,
      centerOfMassM: { x: -0.05, y: 7 / 30, z: 0.4 },
    });
    expect(parity.matches).toBe(true);
    expect(parity.massDiffKg).toBeLessThan(1e-12);
    expect(parity.comDiffM).toBeLessThan(1e-12);

    // Distribution sorted heaviest-first: part-c (15), part-a (10), part-b (5)
    expect(snap.distribution.map((d) => d.instanceId)).toEqual(["part-c", "part-a", "part-b"]);
    expect(snap.distribution[0]!.massFraction).toBeCloseTo(0.5, 12);
    expect(snap.distribution[1]!.massFraction).toBeCloseTo(1 / 3, 12);
    expect(snap.distribution[2]!.massFraction).toBeCloseTo(1 / 6, 12);
    expect(compensatedSum(snap.distribution.map((d) => d.massFraction))).toBeCloseTo(1, 12);
    expect(snap.distribution[0]!.massOriginKind).toBe("declared");
    expect(snap.distribution[0]!.massBadge).toBe("declared");
    expect(snap.distribution[1]!.massOriginKind).toBe("computed");
    expect(snap.distribution[1]!.massBadge).toBe("sim");
  });

  it("is permutation-invariant across arbitrary instance ordering (canonical summation)", () => {
    const baseInputs: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "inst-1", part: "p1", position: { x: 1e-4, y: -0.333, z: 0.1 } }),
        part: makePart("p1", "P1"),
        massProperties: makeMassProperties({ partId: "p1", massKg: 0.123456789, localCom: { x: 0.01, y: 0.02, z: 0.03 } }),
      },
      {
        instance: makeInstance({ id: "inst-2", part: "p2", position: { x: 2.5, y: 0.777, z: 0.9 } }),
        part: makePart("p2", "P2"),
        massProperties: makeMassProperties({ partId: "p2", massKg: 42.987654321, localCom: { x: -0.05, y: 0.1, z: -0.02 } }),
      },
      {
        instance: makeInstance({ id: "inst-3", part: "p3", position: { x: -1.1, y: 0.05, z: 0.45 } }),
        part: makePart("p3", "P3"),
        massProperties: makeMassProperties({ partId: "p3", massKg: 3.1415926535, localCom: { x: 0, y: -0.04, z: 0.08 } }),
      },
    ];

    const forward = computeAssemblyOverlay(baseInputs);
    const reversed = computeAssemblyOverlay([...baseInputs].reverse());
    const rotated = computeAssemblyOverlay([baseInputs[1]!, baseInputs[2]!, baseInputs[0]!]);

    expect(reversed.totalMassKg).toBe(forward.totalMassKg);
    expect(rotated.totalMassKg).toBe(forward.totalMassKg);
    expect(reversed.centerOfMassM).toEqual(forward.centerOfMassM);
    expect(rotated.centerOfMassM).toEqual(forward.centerOfMassM);
  });

  it("matches kinetra_engine.agent.query_tools.mass_summary on real starter four-wheel-car.json", () => {
    const starterPath = resolve(REPO_ROOT, "data/starters/four-wheel-car.json");
    const rawStarter = JSON.parse(readFileSync(starterPath, "utf8")) as { project: Project };
    const project = rawStarter.project;

    // Ask the real Python core engine for authoritative per-instance MassProperties and mass_summary.
    const pythonScript = `
import json
from pathlib import Path
from kinetra_core import Project, Quantity
from kinetra_engine.parts import mass_properties
from kinetra_engine.compiler import compile_thrust
from kinetra_engine.agent.query_tools import mass_summary

raw = json.loads(Path(${JSON.stringify(starterPath)}).read_text())
project = Project.model_validate(raw["project"])
parts = {p.id: p for p in project.design.parts}
mats = {m.id: m for m in project.design.materials}
per_inst = {}
for inst in project.design.instances:
    part = parts[inst.part]
    mat = mats.get(inst.material) if inst.material else None
    overrides = {p.name: Quantity(value=p.value, unit=p.unit, badge=p.badge, source=p.source) for p in inst.parameters}
    mp = mass_properties(part, mat, overrides or None)
    per_inst[inst.id] = mp.model_dump(mode="json")

model = compile_thrust(project)
summary = mass_summary(model)
print(json.dumps({"per_instance": per_inst, "summary": summary}))
`;

    const stdout = execFileSync("uv", ["run", "python", "-c", pythonScript], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    });
    const engineOut = JSON.parse(stdout) as {
      per_instance: Record<string, MassProperties>;
      summary: RawServerMassSummary;
    };

    const fromProject = buildAssemblyOverlayFromProject(project, engineOut.per_instance);
    const fromSummary = buildAssemblyOverlayFromServerSummary(engineOut.summary, project);

    // Every single instance must be included and sum to exact parity with Python compile_thrust/mass_summary.
    expect(fromProject.isPartial).toBe(false);
    expect(fromProject.includedInstanceCount).toBe(project.design!.instances!.length);

    const parityVsServer = verifyAssemblyMassParity(fromProject, {
      totalMassKg: engineOut.summary.dry.mass_kg,
      centerOfMassM: engineOut.summary.dry.center_of_mass_m,
    });
    expect(parityVsServer.matches).toBe(true);
    expect(parityVsServer.massRelError).toBeLessThan(1e-12);
    expect(parityVsServer.comDiffM).toBeLessThan(1e-12);

    // Server-summary adapter must also match verbatim.
    expect(fromSummary.totalMassKg).toBeCloseTo(engineOut.summary.dry.mass_kg, 12);
    expect(fromSummary.centerOfMassM!.x).toBeCloseTo(engineOut.summary.dry.center_of_mass_m.x, 12);
    expect(fromSummary.centerOfMassM!.y).toBeCloseTo(engineOut.summary.dry.center_of_mass_m.y, 12);
    expect(fromSummary.centerOfMassM!.z).toBeCloseTo(engineOut.summary.dry.center_of_mass_m.z, 12);

    // Sum of per-instance distribution masses equals total assembly mass.
    const distSum = compensatedSum(fromProject.distribution.map((e) => e.massKg));
    expect(distSum).toBeCloseTo(fromProject.totalMassKg, 12);
  });

  it("handles dry vs wet (tank propellant) modes accurately", () => {
    const tankInst = makeInstance({
      id: "tank-1",
      part: "tank",
      position: { x: 0, y: 0, z: 1.0 },
      poseBadge: "cite",
      material: "al6061-t6",
    });
    const thrusterInst = makeInstance({
      id: "thruster-1",
      part: "thruster",
      position: { x: 0, y: 0, z: 0.2 },
      poseBadge: "cite",
    });

    const inputs: AssemblyInstanceMassInput[] = [
      {
        instance: tankInst,
        part: makePart("tank", "추진제 탱크", { role: "tank" }),
        massProperties: makeMassProperties({
          partId: "tank",
          massKg: 2.0,
          localCom: { x: 0, y: 0, z: 0 },
          shapeBadge: "cite",
          densityBadge: "cite",
        }),
        propellantMassKg: 6.0,
        propellantLocalCentroidM: { x: 0, y: 0, z: 0.1 }, // world z = 1.1
        propellantBadges: ["default"],
      },
      {
        instance: thrusterInst,
        part: makePart("thruster", "추력기", { role: "thruster", massParameter: "mass" }),
        massProperties: makeMassProperties({
          partId: "thruster",
          massKg: 2.0,
          localCom: { x: 0, y: 0, z: 0 },
          shapeBadge: "cite",
          densityBadge: "cite",
        }),
      },
    ];

    // Dry: 2 kg @ z=1.0 + 2 kg @ z=0.2 -> total 4 kg, z = (2 + 0.4) / 4 = 0.6
    const dry = computeAssemblyOverlay(inputs, { mode: "dry" });
    expect(dry.totalMassKg).toBeCloseTo(4.0, 12);
    expect(dry.centerOfMassM!.z).toBeCloseTo(0.6, 12);
    expect(dry.badge).toBe("cite");
    expect(dry.propellantTotalMassKg).toBeCloseTo(6.0, 12);

    // Wet: dry 4 kg (2@1.0 + 2@0.2) + prop 6 kg @ 1.1 -> total 10 kg, z = (2 + 0.4 + 6.6) / 10 = 0.9
    const wet = computeAssemblyOverlay(inputs, { mode: "wet" });
    expect(wet.totalMassKg).toBeCloseTo(10.0, 12);
    expect(wet.centerOfMassM!.z).toBeCloseTo(0.9, 12);
    expect(wet.dryTotalMassKg).toBeCloseTo(4.0, 12);
    expect(wet.wetTotalMassKg).toBeCloseTo(10.0, 12);
    // Wet mode includes propellant's "default" badge -> weakest drops from cite to default.
    expect(wet.badge).toBe("default");
    expect(wet.byInstanceId["tank-1"]!.massKg).toBeCloseTo(8.0, 12);
    expect(wet.byInstanceId["tank-1"]!.massFraction).toBeCloseTo(0.8, 12);
  });

  it("propagates V5 badges honestly (weakest input wins, breakdown sums to 100%)", () => {
    expect(BADGE_STRENGTH_ORDER).toEqual(["sim", "cite", "default", "declared", "estimate"]);
    expect(weakestOverlayBadge(["sim", "cite"])).toBe("cite");
    expect(weakestOverlayBadge(["cite", "default"])).toBe("default");
    expect(weakestOverlayBadge(["cite", "declared", "default"])).toBe("declared");
    expect(weakestOverlayBadge(["cite", "declared", "estimate"])).toBe("estimate");
    expect(weakestOverlayBadge([])).toBe("estimate");

    const inputs: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "a-cited", part: "beam", position: { x: 0, y: 0, z: 0 }, poseBadge: "cite" }),
        part: makePart("beam", "빔"),
        massProperties: makeMassProperties({ partId: "beam", massKg: 6, localCom: { x: 0, y: 0, z: 0 }, shapeBadge: "cite", densityBadge: "cite" }),
      },
      {
        instance: makeInstance({
          id: "b-declared",
          part: "ballast",
          position: { x: 1, y: 0, z: 0 },
          poseBadge: "cite",
          declaredMassKg: { name: "mass", value: 3, badge: "declared" },
        }),
        part: makePart("ballast", "밸러스트", { massParameter: "mass" }),
        massProperties: makeMassProperties({
          partId: "ballast",
          massKg: 3,
          localCom: { x: 0, y: 0, z: 0 },
          shapeBadge: "cite",
          densityBadge: "declared",
          inputBadges: ["cite", "declared"],
        }),
      },
      {
        instance: makeInstance({ id: "c-estimate", part: "shell", position: { x: -1, y: 0, z: 0 }, poseBadge: "cite" }),
        part: makePart("shell", "외피"),
        massProperties: makeMassProperties({
          partId: "shell",
          massKg: 1,
          localCom: { x: 0, y: 0, z: 0 },
          shapeBadge: "estimate",
          densityBadge: "cite",
          inputBadges: ["cite", "estimate"],
        }),
      },
    ];

    const snap = computeAssemblyOverlay(inputs);
    expect(snap.badge).toBe("estimate");
    expect(snap.computedBadge).toBe("sim");
    expect(snap.inputBadges).toEqual(["cite", "declared", "estimate"]);

    // Breakdown: cite=6kg (60%), declared=3kg (30%), estimate=1kg (10%)
    expect(snap.badgeBreakdown.map((b) => [b.badge, b.instanceCount, b.massKg])).toEqual([
      ["cite", 1, 6],
      ["declared", 1, 3],
      ["estimate", 1, 1],
    ]);
    expect(snap.declaredOrEstimateMassKg).toBeCloseTo(4, 12);
    expect(snap.declaredOrEstimateFraction).toBeCloseTo(0.4, 12);

    // Honesty check: no forbidden V1 verdict terms appear in any copy.
    const allCopy = [
      snap.evidenceLevel,
      snap.evidenceLabel,
      snap.honestyNote,
      snap.frameLabel,
      snap.source.ref,
      ...snap.assumptions,
    ].join(" ");
    expect(snap.evidenceLevel).toBe(ASSEMBLY_OVERLAY_EVIDENCE_LEVEL);
    expect(snap.evidenceLabel).toBe(ASSEMBLY_OVERLAY_EVIDENCE_LABEL);
    expect(snap.honestyNote).toBe(ASSEMBLY_OVERLAY_HONESTY_NOTE);
    expect(snap.frameLabel).toBe(ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL);
    expect(snap.assumptions).toEqual(ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS);
    for (const term of FORBIDDEN_ASSEMBLY_OVERLAY_TERMS) {
      expect(allCopy).not.toContain(term);
    }
  });

  it("handles empty assemblies and partial missing MassProperties honestly", () => {
    const empty = computeAssemblyOverlay([]);
    expect(empty.isEmpty).toBe(true);
    expect(empty.isPartial).toBe(false);
    expect(empty.totalMassKg).toBe(0);
    expect(empty.centerOfMassM).toBeNull();
    expect(empty.distribution).toEqual([]);

    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [makeMaterial("al6061-t6", "Al 6061-T6", 2700)],
        parts: [makePart("chassis", "차체"), makePart("wheel", "바퀴")],
        instances: [
          makeInstance({ id: "chassis-1", part: "chassis", position: { x: 0, y: 0, z: 0.3 }, material: "al6061-t6" }),
          makeInstance({ id: "wheel-1", part: "wheel", position: { x: 0.5, y: 0, z: 0.1 }, material: "al6061-t6" }),
        ],
      },
    };

    const mpMap = new Map<string, MassProperties>([
      ["chassis-1", makeMassProperties({ partId: "chassis", massKg: 12, localCom: { x: 0, y: 0, z: 0 } })],
    ]);

    const partial = buildAssemblyOverlayFromProject(project, mpMap);
    expect(partial.isEmpty).toBe(false);
    expect(partial.isPartial).toBe(true);
    expect(partial.instanceCount).toBe(2);
    expect(partial.includedInstanceCount).toBe(1);
    expect(partial.missingInstanceIds).toEqual(["wheel-1"]);
    expect(partial.totalMassKg).toBeCloseTo(12, 12);
  });

  it("supports kg and tonne display units including autoUnit switching", () => {
    expect(resolveAssemblyMassUnit(500, { autoUnit: true })).toBe("kg");
    expect(resolveAssemblyMassUnit(AUTO_TONNE_THRESHOLD_KG, { autoUnit: true })).toBe("t");
    expect(resolveAssemblyMassUnit(2500, { massUnit: "kg", autoUnit: true })).toBe("kg");
    expect(formatAssemblyMass(1300, "t")).toBe("1.3 t");
    expect(formatAssemblyMass(1300, "kg")).toBe("1300 kg");

    const heavyInput: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "hull-1", part: "hull", position: { x: 0, y: 0, z: 1 } }),
        part: makePart("hull", "선체"),
        massProperties: makeMassProperties({ partId: "hull", massKg: 1300, localCom: { x: 0, y: 0, z: 0 } }),
      },
    ];
    const autoSnap = computeAssemblyOverlay(heavyInput, { autoUnit: true });
    expect(autoSnap.massUnit).toBe("t");
    expect(autoSnap.formattedTotalMass).toBe("1.3 t");
    expect(autoSnap.distribution[0]!.formattedMass).toBe("1.3 t");
  });

  it("projects 3D CoM reticle, ground plumb line, callout, and per-instance markers onto viewport", () => {
    const camera = createDefaultCamera({ target: { x: 0, y: 0, z: 0.3 }, distanceM: 3.0 });
    const inputs: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "body-1", part: "body", position: { x: 0, y: 0, z: 0.4 } }),
        part: makePart("body", "본체"),
        massProperties: makeMassProperties({ partId: "body", massKg: 8, localCom: { x: 0, y: 0, z: 0 } }),
      },
      {
        instance: makeInstance({ id: "arm-1", part: "arm", position: { x: 0.4, y: 0, z: 0.4 } }),
        part: makePart("arm", "팔"),
        massProperties: makeMassProperties({ partId: "arm", massKg: 2, localCom: { x: 0, y: 0, z: 0 } }),
      },
    ];

    const snap = computeAssemblyOverlay(inputs);
    const proj = projectAssemblyOverlay(snap, camera, VIEWPORT, {
      selectedInstanceId: "body-1",
      hoveredInstanceId: "arm-1",
    });

    expect(proj.visible).toBe(true);
    expect(proj.isEmpty).toBe(false);
    expect(proj.comMarker).not.toBeNull();
    expect(proj.comMarker!.radiusPx).toBe(DEFAULT_COM_MARKER_RADIUS_PX);
    expect(proj.comMarker!.screen.visible).toBe(true);
    expect(proj.comMarker!.crosshairSegments).toHaveLength(4);
    expect(proj.comMarker!.worldM.x).toBeCloseTo(0.08, 12);

    expect(proj.groundProjection).not.toBeNull();
    expect(proj.groundProjection!.worldM).toEqual({ x: snap.centerOfMassM!.x, y: snap.centerOfMassM!.y, z: 0 });
    expect(proj.groundProjection!.plumbLine.visible).toBe(true);
    expect(proj.groundProjection!.plumbLine.heightM).toBeCloseTo(0.4, 12);

    expect(proj.massCallout).not.toBeNull();
    expect(proj.massCallout!.totalMassText).toBe("10 kg");
    expect(proj.massCallout!.badge).toBe("cite");
    expect(proj.massCallout!.badgeLabel).toBe(VALUE_BADGE_LABELS.cite);
    expect(proj.massCallout!.x).toBeGreaterThanOrEqual(16);
    expect(proj.massCallout!.x).toBeLessThanOrEqual(VIEWPORT.width);

    expect(proj.instanceMarkers).toHaveLength(2);
    expect(proj.instanceMarkers[0]!.instanceId).toBe("body-1");
    expect(proj.instanceMarkers[0]!.selected).toBe(true);
    expect(proj.instanceMarkers[1]!.instanceId).toBe("arm-1");
    expect(proj.instanceMarkers[1]!.hovered).toBe(true);
    // Heavier instance receives a larger marker radius.
    expect(proj.instanceMarkers[0]!.radiusPx).toBeGreaterThan(proj.instanceMarkers[1]!.radiusPx);

    // Hidden overlay suppresses all markers cleanly.
    const hidden = projectAssemblyOverlay(snap, camera, VIEWPORT, { visible: false });
    expect(hidden.visible).toBe(false);
    expect(hidden.comMarker).toBeNull();
    expect(hidden.groundProjection).toBeNull();
    expect(hidden.massCallout).toBeNull();
    expect(hidden.instanceMarkers).toEqual([]);
  });

  it("manages observable controller state, toggles, staleness, selection, and V5 evidence", () => {
    const overlay = new AssemblyOverlay({ massUnit: "kg" });
    const events: Array<{ visible: boolean; massKg: number; stale: boolean; unit: string }> = [];
    const unsubscribe = overlay.subscribe((state) => {
      events.push({
        visible: state.visible,
        massKg: state.snapshot.totalMassKg,
        stale: state.snapshot.stale,
        unit: state.massUnit,
      });
    });

    const inputs: AssemblyInstanceMassInput[] = [
      {
        instance: makeInstance({ id: "chassis-1", part: "chassis", position: { x: 0, y: 0, z: 0.25 } }),
        part: makePart("chassis", "차체"),
        massProperties: makeMassProperties({ partId: "chassis", massKg: 25, localCom: { x: 0, y: 0, z: 0 } }),
      },
      {
        instance: makeInstance({
          id: "payload-1",
          part: "payload",
          position: { x: 0.5, y: 0, z: 0.25 },
          declaredMassKg: { name: "mass", value: 25 },
        }),
        part: makePart("payload", "탑재체", { massParameter: "mass" }),
        massProperties: makeMassProperties({
          partId: "payload",
          massKg: 25,
          localCom: { x: 0, y: 0, z: 0 },
          shapeBadge: "cite",
          densityBadge: "declared",
          inputBadges: ["cite", "declared"],
        }),
      },
    ];

    const snap1 = overlay.update(inputs, { lastComputedAt: "2026-12-09T10:00:00Z" });
    expect(snap1.totalMassKg).toBe(50);
    expect(snap1.centerOfMassM!.x).toBeCloseTo(0.25, 12);

    // Toggle visibility, switch unit, go offline (stale), select instance
    overlay.toggleVisible();
    expect(overlay.getState().visible).toBe(false);
    overlay.setVisible(true);
    overlay.setMassUnit("t");
    expect(overlay.getSnapshot().formattedTotalMass).toBe("0.05 t");
    overlay.setEngineOnline(false, "2026-12-09T10:00:00Z");
    expect(overlay.getSnapshot().stale).toBe(true);
    overlay.setSelectedInstance("payload-1");

    // V5 evidence remains inspectable even when offline (V1).
    const assemblyEvidence = overlay.getEvidence("assembly");
    expect(assemblyEvidence).not.toBeNull();
    expect(assemblyEvidence!.badge).toBe("declared");
    expect(assemblyEvidence!.stale).toBe(true);
    expect(assemblyEvidence!.lastComputedAt).toBe("2026-12-09T10:00:00Z");

    const instEvidence = overlay.getEvidence("payload-1");
    expect(instEvidence).not.toBeNull();
    expect(instEvidence!.badge).toBe("declared");
    expect(instEvidence!.derivation).not.toBeNull();
    expect(overlay.getEvidence("non-existent")).toBeNull();

    // Project through controller reflects selection & stale state.
    const camera = createDefaultCamera();
    const proj = overlay.project(camera, VIEWPORT);
    expect(proj.massCallout!.stale).toBe(true);
    expect(proj.instanceMarkers.find((m) => m.instanceId === "payload-1")!.selected).toBe(true);

    // Unsubscribe stops notifications.
    const countBefore = events.length;
    unsubscribe();
    const clearSpy = vi.fn();
    overlay.subscribe(clearSpy);
    overlay.clear();
    expect(events.length).toBe(countBefore);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    expect(overlay.getSnapshot().isEmpty).toBe(true);
  });
});
