import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  EditCommand,
  Instance,
  MassProperties,
  Material,
  MaterialCatalog,
  PartDef,
  Project,
} from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_S1_MATERIAL_CATALOG,
  FORBIDDEN_MATERIAL_TERMS,
  MATERIAL_KOREAN_NAMES,
  MaterialInspector,
  NEUTRAL_FALLBACK_PBR,
  STRENGTH_BASIS_COMPARISON_WARNING,
  buildMaterialInspectorViewModel,
  buildMaterialInspectorViewModelFromProject,
  buildMaterialPresetOptions,
  buildPbrRendererMapping,
  convertModulusFromPa,
  convertModulusToPa,
  convertStrengthFromPa,
  convertStrengthToPa,
  createMaterialPropertyOverrideCommands,
  createResetToCatalogMaterialCommands,
  createSelectMaterialPresetCommands,
  filamentReflectanceToF0,
  filamentReflectanceToIor,
  findCatalogEntry,
  inspectStrengthBasis,
  sanitizeCustomMaterialId,
  srgbChannelToLinear,
  srgbHexToLinearRgba,
  validateMaterialPropertyInput,
  type MaterialValueEvidence,
} from "../src/inspector/material.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const CORE_CATALOG_PATH = resolve(
  REPO_ROOT,
  "packages/core/src/kinetra_core/material_catalog.json",
);
const STARTER_CAR_PATH = resolve(REPO_ROOT, "data/starters/four-wheel-car.json");

function setNativeInputValue(input: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function click(el: Element | null): void {
  if (!el) throw new Error("expected clickable element");
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

function makeChassisInstance(materialId: string | null = "al6061-t6"): Instance {
  return {
    id: "chassis-1",
    part: "chassis",
    material: materialId,
    pose: {
      badge: "default",
      source: { ref: "test fixture pose" },
      position: { x: 0, y: 0, z: 0.2 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    },
    parameters: [],
  };
}

function makeChassisPart(massParam: string | null = null): PartDef {
  return {
    id: "chassis",
    name: "차체 블록",
    mass_parameter: massParam,
    parameters: [],
    snap_points: [],
    specs: [],
  };
}

/**
 * Compute authoritative server-style MassProperties for a box part (0.4 x 0.2 x 0.05 m)
 * using the exact material density so tests verify material switching recalculates mass & inertia.
 */
function makeBoxMassProperties(material: Material, partId = "chassis"): MassProperties {
  const lx = 0.4;
  const ly = 0.2;
  const lz = 0.05;
  const volume = lx * ly * lz;
  const mass = volume * material.density.value;
  const ixx = (mass / 12) * (ly * ly + lz * lz);
  const iyy = (mass / 12) * (lx * lx + lz * lz);
  const izz = (mass / 12) * (lx * lx + ly * ly);
  const simSource = {
    ref: `kinetra_engine.parts.mass_properties(part=${partId}, material=${material.id})`,
    locator: "analytic-primitives",
  };
  return {
    part_id: partId,
    mass: { value: mass, unit: "kg", badge: "sim", source: simSource },
    volume: { value: volume, unit: "m^3", badge: "sim", source: simSource },
    center_of_mass: { x: 0, y: 0, z: 0, unit: "m", badge: "sim", source: simSource },
    inertia: {
      ixx,
      iyy,
      izz,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: simSource,
    },
    derivation: {
      method: "analytic-primitives",
      material_id: material.id,
      density: material.density,
      shape: {
        badge: "default",
        source: { ref: "box primitive 0.4 x 0.2 x 0.05 m" },
      },
      parameters: [],
      components: [],
      input_badges: [material.density.badge, "default"],
      assumptions: ["균질 밀도 가정"],
    },
  };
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

describe("B-06b material inspector catalog, provenance, and PBR mapping contract", () => {
  it("loads all five S1 materials verbatim from packages/core material_catalog.json with zero MatWeb references", () => {
    const rawJson = JSON.parse(readFileSync(CORE_CATALOG_PATH, "utf8")) as MaterialCatalog;
    expect(BUILTIN_S1_MATERIAL_CATALOG.entries).toHaveLength(5);
    expect(BUILTIN_S1_MATERIAL_CATALOG.entries.map((e) => e.material.id)).toEqual(
      rawJson.entries.map((e) => e.material.id),
    );

    for (const entry of BUILTIN_S1_MATERIAL_CATALOG.entries) {
      expect(MATERIAL_KOREAN_NAMES[entry.material.id]).toBeTruthy();
      expect(entry.material.density.source.ref.length).toBeGreaterThan(0);
      expect(entry.material.yield_strength.source.ref.length).toBeGreaterThan(0);
      expect(entry.material.elastic_modulus.source.ref.length).toBeGreaterThan(0);
      expect(entry.material.friction.source.ref.length).toBeGreaterThan(0);
      expect(entry.pbr.base_color.source.ref.length).toBeGreaterThan(0);

      const joined = JSON.stringify(entry).toLowerCase();
      expect(joined).not.toContain("matweb");
      expect(joined).not.toContain("archive.org");
    }

    // Spot-check exact cited/estimated values against core catalog
    const al = findCatalogEntry("al6061-t6")!;
    expect(al.material.density.value).toBe(2700);
    expect(al.material.density.badge).toBe("cite");
    expect(al.material.yield_strength.value).toBe(276e6);
    expect(al.material.elastic_modulus.value).toBe(68.95e9);
    expect(al.material.friction.value).toBe(0.38);

    const steel = findCatalogEntry("steel-a36")!;
    expect(steel.material.density.value).toBe(7849);
    expect(steel.material.friction.badge).toBe("estimate");

    const cfrp = findCatalogEntry("cfrp-8552-as4-pw")!;
    expect(inspectStrengthBasis(cfrp.material).basis).toBe("fracture-typical");
    expect(inspectStrengthBasis(steel.material).basis).toBe("minimum");
    expect(inspectStrengthBasis(al.material).basis).toBe("typical");
  });

  it("maps Filament PBR slots accurately to glTF 2.0 linear RGB and three.js, with neutral fallback for non-catalog materials", () => {
    const alPbr = buildPbrRendererMapping("al6061-t6");
    expect(alPbr.isCatalogLook).toBe(true);
    expect(alPbr.slots.base_color.srgb).toBe("#e8eaea");
    expect(alPbr.gltf.metallicFactor).toBe(1);
    expect(alPbr.gltf.roughnessFactor).toBe(0.4);
    expect(alPbr.gltf.khrMaterialsIor).toBeNull();
    expect(alPbr.threeJs.materialClass).toBe("MeshStandardMaterial");
    expect(alPbr.dielectricF0).toBeNull();
    // Linear RGB must be strictly darker than raw sRGB numbers for mid-tones (IEC 61966-2-1)
    expect(alPbr.gltf.baseColorFactor[0]).toBeCloseTo(srgbChannelToLinear(0xe8 / 255), 5);
    expect(alPbr.gltf.baseColorFactor[3]).toBe(1);

    const pomPbr = buildPbrRendererMapping("pom-delrin-150");
    expect(pomPbr.isCatalogLook).toBe(true);
    expect(pomPbr.gltf.metallicFactor).toBe(0);
    expect(pomPbr.dielectricF0).toBeCloseTo(0.04, 4);
    expect(pomPbr.threeJs.ior).toBeCloseTo(1.5, 4);
    expect(pomPbr.threeJs.materialClass).toBe("MeshStandardMaterial");

    // Non-catalog user material NEVER borrows another material's look -> neutral mid-grey dielectric
    const customPbr = buildPbrRendererMapping("user-custom-alloy");
    expect(customPbr.isCatalogLook).toBe(false);
    expect(customPbr.slots).toBe(NEUTRAL_FALLBACK_PBR);
    expect(customPbr.slots.base_color.srgb).toBe("#808080");
    expect(customPbr.gltf.metallicFactor).toBe(0);
    expect(customPbr.gltf.roughnessFactor).toBe(0.5);
    expect(customPbr.threeJs.ior).toBeCloseTo(1.5, 4);
    expect(srgbHexToLinearRgba("#808080")[0]).toBeCloseTo(0.215861, 4);

    // Non-default reflectance (e.g. 0.75) computes exact IOR & F0 per pbr.py
    expect(filamentReflectanceToF0(0.5)).toBeCloseTo(0.04, 4);
    expect(filamentReflectanceToIor(0.5)).toBeCloseTo(1.5, 4);
    expect(filamentReflectanceToIor(0.75)).toBeCloseTo(1.3 / 0.7, 3);
  });

  it("validates numeric edits, converts engineering units to SI, and builds atomic protocol EditCommands", () => {
    expect(convertStrengthFromPa(276e6, "MPa")).toBe(276);
    expect(convertStrengthToPa(276, "MPa")).toBe(276e6);
    expect(convertModulusFromPa(68.95e9, "GPa")).toBeCloseTo(68.95, 6);
    expect(convertModulusToPa(68.95, "GPa")).toBeCloseTo(68.95e9, 2);

    expect(validateMaterialPropertyInput("density", "0").valid).toBe(false);
    expect(validateMaterialPropertyInput("density", "-10").valid).toBe(false);
    expect(validateMaterialPropertyInput("yield_strength", "abc").valid).toBe(false);
    expect(validateMaterialPropertyInput("elastic_modulus", "").valid).toBe(false);
    expect(validateMaterialPropertyInput("friction", "-0.1").valid).toBe(false);
    // Zero friction is physically valid (minimum: 0 in Friction.schema.json)
    expect(validateMaterialPropertyInput("friction", "0")).toEqual({
      valid: true,
      siValue: 0,
      error: null,
    });
    expect(validateMaterialPropertyInput("yield_strength", "310", { strengthUnit: "MPa" })).toEqual(
      { valid: true, siValue: 310e6, error: null },
    );

    const steel = findCatalogEntry("steel-a36")!.material;
    // Selecting a catalog material not yet in project adds the MaterialDef then sets instance material
    const selectCmds = createSelectMaterialPresetCommands({
      instanceId: "chassis-1",
      material: steel,
      existingProjectMaterialIds: ["al6061-t6"],
    });
    expect(selectCmds).toHaveLength(2);
    expect(selectCmds[0]?.type).toBe("add_material_def");
    expect(selectCmds[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "steel-a36",
    });

    // Overriding a property on a catalog material forks into a per-instance custom material (V5)
    const overrideCmds = createMaterialPropertyOverrideCommands({
      instanceId: "chassis-1",
      baseMaterial: steel,
      property: "friction",
      siValue: 0.45,
      existingProjectMaterialIds: ["al6061-t6", "steel-a36"],
      declaredBy: "tester",
      declaredAt: "2026-12-09T09:00:00Z",
    });
    expect(overrideCmds).toHaveLength(2);
    expect(overrideCmds[0]?.type).toBe("add_material_def");
    if (overrideCmds[0]?.type === "add_material_def") {
      expect(overrideCmds[0].material.id).toBe("chassis-1-custom-mat");
      expect(overrideCmds[0].material.friction.value).toBe(0.45);
      expect(overrideCmds[0].material.friction.badge).toBe("declared");
      expect(overrideCmds[0].material.friction.source.declared_by).toBe("tester");
      expect(overrideCmds[0].material.density.badge).toBe("cite");
    }
    expect(overrideCmds[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "chassis-1-custom-mat",
    });

    expect(sanitizeCustomMaterialId("123 Chassis!!")).toBe("chassis--");

    // Resetting back to catalog material emits set_instance_material
    const resetCmds = createResetToCatalogMaterialCommands({
      instanceId: "chassis-1",
      catalogMaterialId: "al6061-t6",
      existingProjectMaterialIds: ["al6061-t6", "chassis-1-custom-mat"],
    });
    expect(resetCmds).toEqual([
      { type: "set_instance_material", id: "chassis-1", material: "al6061-t6" },
    ]);
  });

  it("builds a view model directly from a real starter Project snapshot", () => {
    const starter = JSON.parse(readFileSync(STARTER_CAR_PATH, "utf8")) as { project: Project };
    const al = findCatalogEntry("al6061-t6")!.material;
    const mp = makeBoxMassProperties(al, "chassis");
    const vm = buildMaterialInspectorViewModelFromProject(starter.project, "chassis-1", mp);
    expect(vm).not.toBeNull();
    expect(vm!.material.id).toBe("al6061-t6");
    expect(vm!.properties.density.formattedValue).toBe("2700");
    expect(vm!.properties.yield_strength.formattedValue).toBe("276");
    expect(vm!.properties.elastic_modulus.formattedValue).toBe("68.95");
    expect(vm!.properties.friction.formattedValue).toBe("0.38");
    expect(vm!.massImpact.currentMassKg).toBeCloseTo(mp.mass.value, 9);
    expect(vm!.massImpact.recalculationPending).toBe(false);
  });
});

describe("B-06b MaterialInspector UI: property provenance, material switching recalc & PBR preview", () => {
  it("renders all four material properties with units, V5 badges, visible provenance lines, zero primary buttons, and zero forbidden terms", () => {
    const al = findCatalogEntry("al6061-t6")!.material;
    const mp = makeBoxMassProperties(al);

    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("al6061-t6")}
          part={makeChassisPart()}
          material={al}
          massProperties={mp}
          availableMaterials={[al]}
        />,
      );
    });

    // Zero primary buttons inside inspector (SC-02 §0)
    expect(container.querySelectorAll(".kin-btn--primary, [data-variant='primary']")).toHaveLength(0);

    // All four properties rendered with exact SI/engineering values & units
    const densityInput = container.querySelector(
      "[data-material-value='density']",
    ) as HTMLInputElement;
    const yieldInput = container.querySelector(
      "[data-material-value='yield_strength']",
    ) as HTMLInputElement;
    const modulusInput = container.querySelector(
      "[data-material-value='elastic_modulus']",
    ) as HTMLInputElement;
    const frictionInput = container.querySelector(
      "[data-material-value='friction']",
    ) as HTMLInputElement;

    expect(densityInput.value).toBe("2700");
    expect(yieldInput.value).toBe("276");
    expect(modulusInput.value).toBe("68.95");
    expect(frictionInput.value).toBe("0.38");

    expect(container.querySelector("[data-material-unit='density']")?.textContent).toBe("kg/m³");
    expect(container.querySelector("[data-material-unit='yield_strength']")?.textContent).toBe(
      "MPa",
    );
    expect(container.querySelector("[data-material-unit='elastic_modulus']")?.textContent).toBe(
      "GPa",
    );
    expect(container.querySelector("[data-material-unit='friction']")?.textContent).toBe("–");

    // DoD: 물성마다 출처가 보인다 (every property displays its source inline)
    expect(container.querySelector("[data-material-source='density']")?.textContent).toContain(
      "Kaiser Aluminum",
    );
    expect(
      container.querySelector("[data-material-source='yield_strength']")?.textContent,
    ).toContain("Kaiser Aluminum");
    expect(
      container.querySelector("[data-material-source='elastic_modulus']")?.textContent,
    ).toContain("68.95 GPa");
    expect(container.querySelector("[data-material-source='friction']")?.textContent).toContain(
      "ASM Handbook",
    );

    // Strength basis warning shown
    expect(container.querySelector("[data-material-strength-warning]")?.textContent).toBe(
      STRENGTH_BASIS_COMPARISON_WARNING,
    );

    // Honesty check: zero forbidden words in rendered panel text
    const text = (container.textContent ?? "").toLowerCase();
    for (const term of FORBIDDEN_MATERIAL_TERMS) {
      expect(text).not.toContain(term);
    }
  });

  it("emits commands when selecting a different material and reflects recalculated mass & inertia", () => {
    const al = findCatalogEntry("al6061-t6")!.material;
    const steel = findCatalogEntry("steel-a36")!.material;
    const alMp = makeBoxMassProperties(al);
    const steelMp = makeBoxMassProperties(steel);
    const emitted: Array<readonly EditCommand[]> = [];

    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("al6061-t6")}
          part={makeChassisPart()}
          material={al}
          massProperties={alMp}
          availableMaterials={[al]}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    const initialMassText = container.querySelector("[data-material-impact-mass]")?.textContent;
    const initialInertiaText = container.querySelector(
      "[data-material-impact-inertia]",
    )?.textContent;
    expect(initialMassText).toContain("10.8 kg");

    // Switch preset from Al 6061-T6 to Structural Steel ASTM A36
    const select = container.querySelector("select[data-ctl='재질 선택']") as HTMLSelectElement;
    act(() => {
      setNativeInputValue(select, "steel-a36");
    });

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.map((c) => c.type)).toEqual(["add_material_def", "set_instance_material"]);
    expect(emitted[0]?.[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "steel-a36",
    });

    // While server has not yet returned new MassProperties, pending recalc indicator is shown
    const pendingVm = buildMaterialInspectorViewModel({
      material: steel,
      instance: makeChassisInstance("steel-a36"),
      part: makeChassisPart(),
      massProperties: alMp,
    });
    expect(pendingVm.massImpact.recalculationPending).toBe(true);

    // Server applies the command and returns recalculated MassProperties for steel-a36
    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("steel-a36")}
          part={makeChassisPart()}
          material={steel}
          massProperties={steelMp}
          availableMaterials={[al, steel]}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    const updatedMassText = container.querySelector("[data-material-impact-mass]")?.textContent;
    const updatedInertiaText = container.querySelector(
      "[data-material-impact-inertia]",
    )?.textContent;
    expect(updatedMassText).not.toBe(initialMassText);
    expect(updatedInertiaText).not.toBe(initialInertiaText);
    expect(updatedMassText).toContain("31.396 kg");
    expect(steelMp.mass.value / alMp.mass.value).toBeCloseTo(7849 / 2700, 6);
    expect(steelMp.inertia.izz / alMp.inertia.izz).toBeCloseTo(7849 / 2700, 6);
    expect(
      container.querySelector("[data-material-mass-impact]")?.getAttribute("data-recalc-pending"),
    ).toBe("false");
  });

  it("opens full V5 evidence popover for every property badge (including clickable badges in read-only mode) and validates edits", () => {
    const cfrp = findCatalogEntry("cfrp-8552-as4-pw")!.material;
    const mp = makeBoxMassProperties(cfrp);
    const inspected: MaterialValueEvidence[] = [];
    const emitted: Array<readonly EditCommand[]> = [];

    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("cfrp-8552-as4-pw")}
          part={makeChassisPart()}
          material={cfrp}
          massProperties={mp}
          availableMaterials={[cfrp]}
          declaredBy="engineer-kim"
          nowIso={() => "2026-12-09T10:00:00Z"}
          onEmitCommands={(cmds) => emitted.push(cmds)}
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });

    // CFRP yield_strength is labelled as fracture strength with explicit caveat in popover
    click(container.querySelector("button[data-ctl='파단 강도 배지']"));
    const popover = container.querySelector("[data-material-popover='1']");
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("Hexcel HexPly 8552");
    expect(popover?.textContent).toContain("항복점이 없어");
    expect(popover?.querySelector("a.kin-material-popover__link")?.getAttribute("href")).toContain(
      "hexcel.com",
    );
    expect(inspected).toHaveLength(1);

    // Invalid negative density shows validation error and emits nothing
    const densityInput = container.querySelector(
      "[data-material-value='density']",
    ) as HTMLInputElement;
    act(() => {
      setNativeInputValue(densityInput, "-50");
      densityInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector("[data-material-error='density']")?.textContent).toContain(
      "0보다 커야 합니다",
    );
    expect(emitted).toHaveLength(0);

    // Valid density edit emits custom material + set_instance_material with declared provenance
    act(() => {
      setNativeInputValue(densityInput, "1650");
      densityInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.[0]?.type).toBe("add_material_def");
    if (emitted[0]?.[0]?.type === "add_material_def") {
      expect(emitted[0][0].material.density.value).toBe(1650);
      expect(emitted[0][0].material.density.badge).toBe("declared");
      expect(emitted[0][0].material.density.source.declared_by).toBe("engineer-kim");
    }

    // Read-only mode disables inputs/selects while keeping ValueBadges clickable (V1)
    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("cfrp-8552-as4-pw")}
          part={makeChassisPart()}
          material={cfrp}
          massProperties={mp}
          availableMaterials={[cfrp]}
          readOnly
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });
    const select = container.querySelector("select[data-ctl='재질 선택']") as HTMLSelectElement;
    expect(select.disabled).toBe(true);
    expect(
      (container.querySelector("[data-material-value='friction']") as HTMLInputElement).disabled,
    ).toBe(true);

    click(container.querySelector("button[data-ctl='마찰 계수 배지']"));
    const frictionPopover = container.querySelector("[data-material-popover='1']");
    expect(frictionPopover?.getAttribute("data-popover-badge")).toBe("estimate");
    expect(frictionPopover?.textContent).toContain("Trzepieciński");
  });

  it("renders live PBR mapping preview accordion with Filament slots, V5 badges, glTF/three.js targets, and neutral fallback", () => {
    const ti = findCatalogEntry("ti-6al-4v")!.material;
    const mp = makeBoxMassProperties(ti);

    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("ti-6al-4v")}
          part={makeChassisPart()}
          material={ti}
          massProperties={mp}
          availableMaterials={[ti]}
        />,
      );
    });

    // Open PBR mapping preview accordion
    click(container.querySelector("button[data-ctl='PBR 매핑 미리보기']"));
    const pbrSection = container.querySelector("[data-material-section='pbr']");
    expect(pbrSection).not.toBeNull();
    expect(pbrSection?.getAttribute("data-pbr-catalog-look")).toBe("true");
    expect(
      container.querySelector("[data-material-pbr-swatch]")?.getAttribute("data-base-color"),
    ).toBe("#c1baaf");
    expect(container.querySelector("[data-pbr-value='metallic']")?.textContent).toBe("1");
    expect(container.querySelector("[data-pbr-value='roughness']")?.textContent).toBe("0.45");
    expect(container.querySelector("[data-threejs-class]")?.textContent).toBe(
      "MeshStandardMaterial",
    );
    expect(container.querySelector("[data-pbr-ior]")?.textContent).toContain("금속");

    // Clicking a PBR slot badge reveals Filament license (Apache-2.0 on metallic)
    click(container.querySelector("button[data-ctl='PBR 금속성 배지']"));
    const pbrPopover = container.querySelector("[data-material-popover='1']");
    expect(pbrPopover?.textContent).toContain("Apache-2.0");
    expect(pbrPopover?.textContent).toContain("Filament");

    // Custom non-catalog material uses neutral mid-grey fallback (#808080)
    const customMat: Material = {
      ...ti,
      id: "my-custom-resin",
      name: "My Custom Resin",
    };
    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance("my-custom-resin")}
          part={makeChassisPart()}
          material={customMat}
          massProperties={makeBoxMassProperties(customMat)}
          availableMaterials={[customMat]}
          initialOpenSection="pbr"
        />,
      );
    });
    expect(
      container.querySelector("[data-material-section='pbr']")?.getAttribute("data-pbr-catalog-look"),
    ).toBe("false");
    expect(
      container.querySelector("[data-material-pbr-swatch]")?.getAttribute("data-base-color"),
    ).toBe("#808080");
    expect(container.querySelector("[data-pbr-ior]")?.textContent).toContain("0.04 / 1.5");
  });

  it("renders empty and unassigned states cleanly and merges project + catalog presets", () => {
    const onCollapse = vi.fn();
    act(() => {
      root.render(<MaterialInspector instance={null} onCollapse={onCollapse} />);
    });
    expect(
      container.querySelector("[data-material-inspector]")?.getAttribute("data-material-state"),
    ).toBe("empty");
    click(container.querySelector("button[data-ctl='패널 접기']"));
    expect(onCollapse).toHaveBeenCalledTimes(1);

    const emitted: Array<readonly EditCommand[]> = [];
    act(() => {
      root.render(
        <MaterialInspector
          instance={makeChassisInstance(null)}
          part={makeChassisPart()}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });
    expect(
      container.querySelector("[data-material-inspector]")?.getAttribute("data-material-state"),
    ).toBe("unassigned");

    const select = container.querySelector("select[data-ctl='재질 선택']") as HTMLSelectElement;
    act(() => {
      setNativeInputValue(select, "pom-delrin-150");
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "pom-delrin-150",
    });

    const merged = buildMaterialPresetOptions([
      {
        ...findCatalogEntry("al6061-t6")!.material,
        id: "custom-foam",
        name: "Custom Foam",
      },
    ]);
    expect(merged).toHaveLength(6);
    expect(merged.find((m) => m.id === "custom-foam")?.isCatalog).toBe(false);
  });
});
