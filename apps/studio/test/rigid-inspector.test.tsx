import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EditCommand, Instance, MassProperties, Material, PartDef, Project } from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildRigidBodyViewModel,
  buildRigidBodyViewModelFromProject,
  createClearMassDeclarationCommand,
  createDeclareMassCommand,
  createInstanceDensityOverrideCommands,
  createSetInstanceMaterialCommand,
  FORBIDDEN_INSPECTOR_TERMS,
  formatCoordMeters,
  formatDensityKgPerM3,
  formatInertiaEntry,
  formatRigidNumber,
  formatVolumeM3,
  INERTIA_FRAME_LABEL,
  PART_LOCAL_FRAME_LABEL,
  RigidInspector,
  validateDensityInputKgPerM3,
  validateMassInputKg,
  type RigidValueEvidence,
} from "../src/inspector/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadStarterProject(filename: string): Project {
  const raw = JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "starters", filename), "utf8"),
  ) as { project: Project };
  return raw.project;
}

/**
 * Invoke the authoritative Python server `kinetra_engine.parts.mass_properties` on a starter
 * project instance so tests assert exact agreement with server computation (DoD: "서버 계산과 일치").
 */
function computeServerMassProperties(
  starterFilename: string,
  instanceId: string,
): MassProperties {
  const venvPython = resolve(REPO_ROOT, ".venv", "bin", "python");
  const pythonBin = existsSync(venvPython) ? venvPython : "python3";
  const script = `
import json, sys
from pathlib import Path
from kinetra_core import Project, Quantity
from kinetra_engine.parts import mass_properties

starter_path, instance_id = sys.argv[1], sys.argv[2]
raw = json.loads(Path(starter_path).read_text())
proj = Project.model_validate(raw["project"])
parts = {p.id: p for p in proj.design.parts}
mats = {m.id: m for m in proj.design.materials}
inst = next(i for i in proj.design.instances if i.id == instance_id)
part = parts[inst.part]
mat = mats.get(inst.material) if inst.material else None
overrides = {
    p.name: Quantity(value=p.value, unit=p.unit, badge=p.badge, source=p.source)
    for p in (inst.parameters or [])
}
mp = mass_properties(part, mat, overrides or None)
print(json.dumps(mp.model_dump(mode="json")))
`;
  const stdout = execFileSync(
    pythonBin,
    ["-c", script, resolve(REPO_ROOT, "data", "starters", starterFilename), instanceId],
    {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  return JSON.parse(stdout) as MassProperties;
}

function getInstanceBundle(project: Project, instanceId: string): {
  instance: Instance;
  part: PartDef;
  material: Material | null;
  materials: Material[];
} {
  const design = project.design;
  if (!design) throw new Error("Project missing design");
  const instance = design.instances?.find((i) => i.id === instanceId);
  if (!instance) throw new Error(`Missing instance ${instanceId}`);
  const part = design.parts?.find((p) => p.id === instance.part);
  if (!part) throw new Error(`Missing part ${instance.part}`);
  const materials = design.materials ?? [];
  const material = instance.material
    ? materials.find((m) => m.id === instance.material) ?? null
    : null;
  return { instance, part, material, materials };
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  descriptor?.set?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value");
  descriptor?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("B-06a inspector-body: server mass_properties parity & contract", () => {
  const carProject = loadStarterProject("four-wheel-car.json");

  it("matches server kinetra_engine.parts.mass_properties exactly for material-derived rigid body (chassis-1)", () => {
    const serverMp = computeServerMassProperties("four-wheel-car.json", "chassis-1");
    const vm = buildRigidBodyViewModelFromProject(carProject, "chassis-1", serverMp);

    expect(vm).not.toBeNull();
    if (!vm) return;

    // Exact numeric parity with server MassProperties (D4: client never recomputes)
    expect(vm.mass.valueKg).toBe(serverMp.mass.value);
    expect(vm.volume.value).toBe(serverMp.volume.value);
    expect(vm.centerOfMass.x).toBe(serverMp.center_of_mass.x);
    expect(vm.centerOfMass.y).toBe(serverMp.center_of_mass.y);
    expect(vm.centerOfMass.z).toBe(serverMp.center_of_mass.z);
    expect(vm.inertia.ixx).toBe(serverMp.inertia.ixx);
    expect(vm.inertia.iyy).toBe(serverMp.inertia.iyy);
    expect(vm.inertia.izz).toBe(serverMp.inertia.izz);
    expect(vm.inertia.ixy).toBe(serverMp.inertia.ixy);
    expect(vm.inertia.ixz).toBe(serverMp.inertia.ixz);
    expect(vm.inertia.iyz).toBe(serverMp.inertia.iyz);
    expect(vm.density.value).toBe(serverMp.derivation.density.value);

    // Computed vs declared distinction (V5)
    expect(vm.mass.originKind).toBe("computed");
    expect(vm.mass.badge).toBe("sim");
    expect(vm.mass.readOnly).toBe(true);
    expect(vm.density.isEffectiveDensity).toBe(false);
    expect(vm.density.badge).toBe("cite");
    expect(vm.density.editable).toBe(true);
    expect(vm.inputBadges).toEqual(serverMp.derivation.input_badges);
    expect(vm.partMatchesMassProperties).toBe(true);
  });

  it("matches server mass_properties for declared-mass part (motor-l with mass_parameter)", () => {
    const serverMp = computeServerMassProperties("four-wheel-car.json", "motor-l");
    const vm = buildRigidBodyViewModelFromProject(carProject, "motor-l", serverMp);

    expect(vm).not.toBeNull();
    if (!vm) return;

    expect(vm.mass.valueKg).toBe(serverMp.mass.value);
    expect(vm.mass.originKind).toBe("declared");
    expect(vm.mass.badge).toBe("cite"); // default Pololu datasheet mass parameter is cited
    expect(vm.mass.readOnly).toBe(false);
    expect(vm.mass.massParameter).not.toBeNull();
    expect(vm.mass.massParameter?.name).toBe("mass");
    expect(vm.mass.massParameter?.isInstanceOverride).toBe(false);

    // Effective density is read-only when mass_parameter drives mass
    expect(vm.density.isEffectiveDensity).toBe(true);
    expect(vm.density.editable).toBe(false);
    expect(vm.density.value).toBe(serverMp.derivation.density.value);
    expect(vm.centerOfMass.y).toBe(serverMp.center_of_mass.y);
    expect(vm.inertia.ixx).toBe(serverMp.inertia.ixx);
    expect(vm.inertia.iyy).toBe(serverMp.inertia.iyy);
    expect(vm.inertia.izz).toBe(serverMp.inertia.izz);
  });

  it("matches server mass_properties for instance with parameter override (wheel-rl)", () => {
    const serverMp = computeServerMassProperties("four-wheel-car.json", "wheel-rl");
    const vm = buildRigidBodyViewModelFromProject(carProject, "wheel-rl", serverMp);

    expect(vm).not.toBeNull();
    if (!vm) return;

    expect(vm.mass.valueKg).toBe(serverMp.mass.value);
    expect(vm.volume.value).toBe(serverMp.volume.value);
    expect(vm.inertia.iyy).toBe(serverMp.inertia.iyy);
    expect(vm.density.materialId).toBe("pom-delrin-150");
    expect(vm.density.badge).toBe("cite");
  });

  it("distinguishes an instance-level declared mass override with `declared` badge", () => {
    const bundle = getInstanceBundle(carProject, "motor-l");
    const serverMp = computeServerMassProperties("four-wheel-car.json", "motor-l");
    const overriddenInstance: Instance = {
      ...bundle.instance,
      parameters: [
        {
          name: "mass",
          value: 0.32,
          unit: "kg",
          badge: "declared",
          source: {
            ref: "사용자 측정 저울 값",
            declared_by: "founder",
            declared_at: "2026-12-09T01:00:00Z",
          },
        },
      ],
    };

    const vm = buildRigidBodyViewModel({
      instance: overriddenInstance,
      part: bundle.part,
      material: bundle.material,
      massProperties: {
        ...serverMp,
        mass: { ...serverMp.mass, value: 0.32 },
      },
    });

    expect(vm.mass.originKind).toBe("declared");
    expect(vm.mass.badge).toBe("declared");
    expect(vm.mass.massParameter?.isInstanceOverride).toBe(true);
    expect(vm.mass.source.declared_by).toBe("founder");
  });

  it("validates mass and density numeric inputs and builds protocol commands", () => {
    expect(validateMassInputKg("", "kg").valid).toBe(false);
    expect(validateMassInputKg("-2", "kg").valid).toBe(false);
    expect(validateMassInputKg("0", "kg").valid).toBe(false);
    expect(validateMassInputKg("0.01", "kg", { minKg: 0.05, maxKg: 1.0 }).valid).toBe(false);
    expect(validateMassInputKg("0.25", "kg", { minKg: 0.05, maxKg: 1.0 })).toEqual({
      valid: true,
      value: 0.25,
      error: null,
    });
    expect(validateMassInputKg("1.3", "t")).toEqual({
      valid: true,
      value: 1300,
      error: null,
    });

    expect(validateDensityInputKgPerM3("0").valid).toBe(false);
    expect(validateDensityInputKgPerM3("abc").valid).toBe(false);
    expect(validateDensityInputKgPerM3("2850")).toEqual({
      valid: true,
      value: 2850,
      error: null,
    });

    const bundle = getInstanceBundle(carProject, "chassis-1");
    expect(createSetInstanceMaterialCommand("chassis-1", "pom-delrin-150")).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "pom-delrin-150",
    });

    expect(createClearMassDeclarationCommand("motor-l", "mass")).toEqual({
      type: "clear_parameter",
      instance: "motor-l",
      name: "mass",
    });

    const declareCmd = createDeclareMassCommand(
      getInstanceBundle(carProject, "motor-l").instance,
      "mass",
      0.3,
      "tester",
      "2026-12-09T00:00:00Z",
    );
    expect(declareCmd.type).toBe("set_parameter");
    expect(declareCmd.parameter.badge).toBe("declared");
    expect(declareCmd.parameter.unit).toBe("kg");
    expect(declareCmd.parameter.value).toBe(0.3);

    const densityCmds = createInstanceDensityOverrideCommands({
      instanceId: "chassis-1",
      baseMaterial: bundle.material!,
      existingMaterialIds: bundle.materials.map((m) => m.id),
      densityKgPerM3: 2850,
      declaredBy: "tester",
      declaredAt: "2026-12-09T00:00:00Z",
    });
    expect(densityCmds).toHaveLength(2);
    expect(densityCmds[0]?.type).toBe("add_material_def");
    expect(densityCmds[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "chassis-1-custom-mat",
    });
  });
});

describe("B-06a inspector-body: RigidInspector React UI", () => {
  const carProject = loadStarterProject("four-wheel-car.json");
  const chassisMp = computeServerMassProperties("four-wheel-car.json", "chassis-1");
  const motorMp = computeServerMassProperties("four-wheel-car.json", "motor-l");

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

  it("renders SC-02 S5 empty state when no instance is selected", () => {
    act(() => {
      root.render(
        <RigidInspector instance={null} part={null} massProperties={null} />,
      );
    });

    const panel = container.querySelector('[data-rigid-inspector="1"]');
    expect(panel?.getAttribute("data-rigid-state")).toBe("empty");
    expect(panel?.textContent).toContain("선택한 부품이 없습니다");
  });

  it("never fabricates values when server MassProperties is missing", () => {
    const bundle = getInstanceBundle(carProject, "chassis-1");
    act(() => {
      root.render(
        <RigidInspector
          instance={bundle.instance}
          part={bundle.part}
          material={bundle.material}
          massProperties={null}
        />,
      );
    });

    const panel = container.querySelector('[data-rigid-inspector="1"]');
    expect(panel?.getAttribute("data-rigid-state")).toBe("no-mass-properties");
    expect(panel?.textContent).toContain("지어내지 않습니다");
  });

  it("renders computed rigid-body values matching server MassProperties with SI units and `시뮬` / `인용` badges", () => {
    const bundle = getInstanceBundle(carProject, "chassis-1");
    act(() => {
      root.render(
        <RigidInspector
          instance={bundle.instance}
          part={bundle.part}
          material={bundle.material}
          massProperties={chassisMp}
          availableMaterials={bundle.materials}
        />,
      );
    });

    const panel = container.querySelector('[data-rigid-inspector="1"]')!;
    expect(panel.getAttribute("data-mass-origin")).toBe("computed");

    // Mass is read-only computed (`sim`) with exact server value & SI unit `kg`
    const massVal = panel.querySelector('[data-rigid-value="mass"]');
    expect(massVal?.tagName).toBe("SPAN");
    expect(massVal?.textContent).toBe(formatRigidNumber(chassisMp.mass.value));
    expect(panel.querySelector('[data-rigid-unit="mass"]')?.textContent).toBe("kg");

    const massBadge = panel.querySelector('[data-ctl="질량 값 배지"]');
    expect(massBadge?.getAttribute("data-badge-kind")).toBe("sim");
    expect(massBadge?.textContent).toContain("시뮬");
    expect(panel.querySelector('[data-rigid-mass-origin-note="1"]')?.textContent).toContain(
      "계산값(읽기 전용",
    );

    // Material badge shows `인용` (`cite`)
    const matBadge = panel.querySelector('[data-ctl="재질 값 배지"]');
    expect(matBadge?.getAttribute("data-badge-kind")).toBe("cite");
    expect(matBadge?.textContent).toContain("인용");

    // Centre of mass: stacked x/y/z in metres + explicit frame label + `시뮬` badge
    expect(panel.querySelector('[data-rigid-com="x"]')?.textContent).toBe(
      formatCoordMeters(chassisMp.center_of_mass.x),
    );
    expect(panel.querySelector('[data-rigid-com="y"]')?.textContent).toBe(
      formatCoordMeters(chassisMp.center_of_mass.y),
    );
    expect(panel.querySelector('[data-rigid-com="z"]')?.textContent).toBe(
      formatCoordMeters(chassisMp.center_of_mass.z),
    );
    expect(panel.querySelector('[data-frame="1"]')?.textContent).toContain(PART_LOCAL_FRAME_LABEL);

    // Zero primary buttons inside inspector (SC-02 §0)
    expect(panel.querySelectorAll(".studio-primary-btn, [data-primary='true']")).toHaveLength(0);

    // No forbidden copy (V1)
    for (const forbidden of FORBIDDEN_INSPECTOR_TERMS) {
      expect(panel.textContent).not.toContain(forbidden);
    }
  });

  it("opens inertia tensor and density/volume sections via accordion (one open at a time) and matches server tensor", () => {
    const bundle = getInstanceBundle(carProject, "chassis-1");
    act(() => {
      root.render(
        <RigidInspector
          instance={bundle.instance}
          part={bundle.part}
          material={bundle.material}
          massProperties={chassisMp}
          availableMaterials={bundle.materials}
        />,
      );
    });

    // Progressive disclosure: collapsed by default
    expect(container.querySelector('[data-rigid-section="inertia"]')).toBeNull();
    expect(container.querySelector('[data-rigid-section="density"]')).toBeNull();

    // Open inertia tensor
    const inertiaBtn = container.querySelector<HTMLButtonElement>('[data-ctl="관성 보기"]')!;
    act(() => {
      inertiaBtn.click();
    });

    const inertiaSection = container.querySelector('[data-rigid-section="inertia"]');
    expect(inertiaSection).not.toBeNull();
    expect(inertiaSection?.textContent).toContain(INERTIA_FRAME_LABEL);
    expect(container.querySelector('[data-rigid-value="ixx"]')?.textContent).toBe(
      formatInertiaEntry(chassisMp.inertia.ixx),
    );
    expect(container.querySelector('[data-rigid-value="iyy"]')?.textContent).toBe(
      formatInertiaEntry(chassisMp.inertia.iyy),
    );
    expect(container.querySelector('[data-rigid-value="izz"]')?.textContent).toBe(
      formatInertiaEntry(chassisMp.inertia.izz),
    );
    expect(container.querySelector('[data-rigid-value="ixy"]')?.textContent).toBe(
      formatInertiaEntry(chassisMp.inertia.ixy),
    );
    expect(inertiaSection?.textContent).toContain("kg·m²");
    // All inertia values are strictly read-only spans (no editable inputs)
    expect(inertiaSection?.querySelectorAll("input")).toHaveLength(0);

    // Opening density section closes inertia section (SC-02 accordion invariant)
    const densityBtn = container.querySelector<HTMLButtonElement>('[data-ctl="재질 밀도 · 부피"]')!;
    act(() => {
      densityBtn.click();
    });
    expect(container.querySelector('[data-rigid-section="inertia"]')).toBeNull();
    const densitySection = container.querySelector('[data-rigid-section="density"]');
    expect(densitySection).not.toBeNull();
    expect(
      container.querySelector<HTMLInputElement>('[data-ctl="밀도 입력"]')?.value,
    ).toBe(formatDensityKgPerM3(chassisMp.derivation.density.value));
    expect(container.querySelector('[data-rigid-value="volume"]')?.textContent).toBe(
      formatVolumeM3(chassisMp.volume.value),
    );
    expect(container.querySelector('[data-rigid-unit="volume"]')?.textContent).toBe("m³");

    // Opening derivation section shows input badges & assumptions
    const derivBtn = container.querySelector<HTMLButtonElement>('[data-ctl="계산 근거"]')!;
    act(() => {
      derivBtn.click();
    });
    expect(container.querySelector('[data-rigid-section="density"]')).toBeNull();
    const derivSection = container.querySelector('[data-rigid-section="derivation"]');
    expect(derivSection?.textContent).toContain("analytic-primitives");
    expect(derivSection?.querySelectorAll('[data-rigid-assumptions="1"] li').length).toBe(
      chassisMp.derivation.assumptions.length,
    );
  });

  it("distinguishes declared-mass part (`mass_parameter`), enforces bounds, rejects invalid input, and supports clearing declaration", () => {
    const bundle = getInstanceBundle(carProject, "motor-l");
    const emitted: Array<readonly EditCommand[]> = [];

    // Use a payload-style declared-mass part with an editable mass parameter range [0.05, 5.0] kg
    const payloadPart: PartDef = {
      ...bundle.part,
      parameters: (bundle.part.parameters ?? []).map((p) =>
        p.name === "mass"
          ? {
              ...p,
              min: { ...p.min, value: 0.05 },
              max: { ...p.max, value: 5.0 },
            }
          : p,
      ),
    };

    const overriddenInstance: Instance = {
      ...bundle.instance,
      parameters: [
        {
          name: "mass",
          value: 0.25,
          unit: "kg",
          badge: "declared",
          source: {
            ref: "사용자 선언 질량",
            declared_by: "engineer",
            declared_at: "2026-12-09T00:00:00Z",
          },
        },
      ],
    };

    act(() => {
      root.render(
        <RigidInspector
          instance={overriddenInstance}
          part={payloadPart}
          material={null}
          massProperties={{
            ...motorMp,
            mass: { ...motorMp.mass, value: 0.25 },
          }}
          declaredBy="engineer"
          nowIso={() => "2026-12-09T02:00:00Z"}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    const panel = container.querySelector('[data-rigid-inspector="1"]')!;
    expect(panel.getAttribute("data-mass-origin")).toBe("declared");

    const massBadge = panel.querySelector<HTMLButtonElement>('[data-ctl="질량 값 배지"]')!;
    expect(massBadge.getAttribute("data-badge-kind")).toBe("declared");
    expect(massBadge.textContent).toContain("사용자 선언");

    // Invalid negative value is rejected with validation error & zero commands emitted
    const massInput = panel.querySelector<HTMLInputElement>('[data-ctl="질량 값 입력"]')!;
    act(() => {
      setInputValue(massInput, "-5");
      massInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector('[data-rigid-error="mass"]')?.textContent).toContain("0보다 큰");
    expect(emitted).toHaveLength(0);

    // Out-of-bounds value (> 5.0 kg) is also rejected
    act(() => {
      setInputValue(massInput, "9");
      massInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector('[data-rigid-error="mass"]')?.textContent).toContain("범위");
    expect(emitted).toHaveLength(0);

    // Valid value within parameter bounds emits `set_parameter` with badge `declared`
    act(() => {
      setInputValue(massInput, "0.3");
      massInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(container.querySelector('[data-rigid-error="mass"]')).toBeNull();
    expect(emitted).toHaveLength(1);
    const firstCmd = emitted[0]?.[0];
    expect(firstCmd?.type).toBe("set_parameter");
    if (firstCmd?.type === "set_parameter") {
      expect(firstCmd.parameter.value).toBe(0.3);
      expect(firstCmd.parameter.badge).toBe("declared");
    }

    // Clicking the declared badge opens the evidence popover with `선언 해제` action
    act(() => {
      massBadge.click();
    });
    const popover = container.querySelector('[data-rigid-popover="1"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("engineer");

    const clearBtn = popover?.querySelector<HTMLButtonElement>('[data-ctl="선언 해제"]');
    expect(clearBtn).not.toBeNull();
    act(() => {
      clearBtn?.click();
    });
    expect(emitted).toHaveLength(2);
    expect(emitted[1]?.[0]).toEqual({
      type: "clear_parameter",
      instance: "motor-l",
      name: "mass",
    });
  });

  it("emits per-instance material switch and custom density override commands without mutating shared material", () => {
    const bundle = getInstanceBundle(carProject, "chassis-1");
    const emitted: Array<readonly EditCommand[]> = [];

    act(() => {
      root.render(
        <RigidInspector
          instance={bundle.instance}
          part={bundle.part}
          material={bundle.material}
          massProperties={chassisMp}
          availableMaterials={bundle.materials}
          initialOpenSection="density"
          declaredBy="founder"
          nowIso={() => "2026-12-09T03:00:00Z"}
          onEmitCommands={(cmds) => emitted.push(cmds)}
        />,
      );
    });

    // Switching material preset emits `set_instance_material`
    const select = container.querySelector<HTMLSelectElement>('[data-ctl="재질 선택"]')!;
    act(() => {
      setSelectValue(select, "pom-delrin-150");
    });
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toEqual([
      {
        type: "set_instance_material",
        id: "chassis-1",
        material: "pom-delrin-150",
      },
    ]);

    // Overriding per-instance density emits `add_material_def` (declared) + `set_instance_material`
    const densityInput = container.querySelector<HTMLInputElement>('[data-ctl="밀도 입력"]')!;
    act(() => {
      setInputValue(densityInput, "2900");
      densityInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(emitted).toHaveLength(2);
    const cmds = emitted[1]!;
    expect(cmds).toHaveLength(2);
    expect(cmds[0]?.type).toBe("add_material_def");
    if (cmds[0]?.type === "add_material_def") {
      expect(cmds[0].material.density.value).toBe(2900);
      expect(cmds[0].material.density.badge).toBe("declared");
      expect(cmds[0].material.density.unit).toBe("kg/m^3");
    }
    expect(cmds[1]).toEqual({
      type: "set_instance_material",
      id: "chassis-1",
      material: "chassis-1-custom-mat",
    });
  });

  it("keeps ValueBadges clickable in read-only run mode and marks `시뮬 · 오래됨` when engine is offline (SC-02 S8)", () => {
    const bundle = getInstanceBundle(carProject, "chassis-1");
    const inspected: RigidValueEvidence[] = [];
    const onEmit = vi.fn();

    act(() => {
      root.render(
        <RigidInspector
          instance={bundle.instance}
          part={bundle.part}
          material={bundle.material}
          massProperties={chassisMp}
          availableMaterials={bundle.materials}
          readOnly
          engineOnline={false}
          lastComputedAt="2026-12-09 12:00:00"
          onEmitCommands={onEmit}
          onInspectBadge={(ev) => inspected.push(ev)}
        />,
      );
    });

    // Read-only and offline banners both visible
    expect(container.querySelector('[data-rigid-banner="readonly"]')).not.toBeNull();
    expect(container.querySelector('[data-rigid-banner="offline"]')).not.toBeNull();

    // Material select is disabled in read-only mode
    const select = container.querySelector<HTMLSelectElement>('[data-ctl="재질 선택"]')!;
    expect(select.disabled).toBe(true);

    // Sim badges render `시뮬 · 오래됨` and remain clickable even in read-only mode (V1)
    const comBadge = container.querySelector<HTMLButtonElement>('[data-ctl="질량중심 값 배지"]')!;
    expect(comBadge.disabled).toBe(false);
    expect(comBadge.textContent).toContain("시뮬 · 오래됨");

    act(() => {
      comBadge.click();
    });
    expect(inspected).toHaveLength(1);
    expect(inspected[0]?.stale).toBe(true);
    expect(container.querySelector('[data-rigid-popover="1"]')?.textContent).toContain(
      "2026-12-09 12:00:00",
    );
  });

  it("uses exclusively @kinetra/ui design tokens in rigid-inspector.css (zero raw hex/rgba literals)", () => {
    const css = readFileSync(
      resolve(STUDIO_DIR, "src", "inspector", "rigid-inspector.css"),
      "utf8",
    );
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/);
  });
});
