import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Instance,
  MassProperties,
  Material,
  PartDef,
  PlatformTag,
  Project,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS } from "@kinetra/ui";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_QUAT } from "../src/viewport/math.ts";
import {
  computeWilsonCi,
  VERDICT_CARD_COPY,
  VERDICT_STATUS_DESCRIPTORS,
  type VerdictAssumptionSummaryRow,
  type VerdictCardInput,
  type VerdictSensitivityItem,
} from "../src/verdict/card.ts";
import type { WorkbenchTransform } from "../src/xr/workbench/index.ts";
import {
  auditXRInspectorSummaryText,
  buildAssemblyMassViewModel,
  buildXRInspectorSummaryViewModel,
  computeXRInspectorPanelPlacement,
  FORBIDDEN_XR_INSPECTOR_PHRASES,
  SC11_XR_INSPECTOR_METRICS,
  XR_INSPECTOR_COPY,
  XR_INSPECTOR_DEFAULT_PROVENANCE,
  XR_INSPECTOR_UI_PROVENANCE,
  XRInspectorSummary,
  type XRInspectorBadgeInspection,
  type XRInspectorSummaryProps,
} from "../src/xr/inspector-summary/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const SRC_DIR = resolve(STUDIO_DIR, "src", "xr", "inspector-summary");

const TEST_SRC = {
  ref: "unit test xr-inspector-summary fixture (XR-03b)",
  license: "MIT",
} as const;

const DECLARED_SRC = {
  ref: "사용자 선언 차체 질량 (1.3 t)",
  declared_by: "founder",
  declared_at: "2026-12-09T00:00:00Z",
} as const;

const MATERIAL_SRC = {
  ref: "ASM MatWeb — 6061-T6 Aluminum",
  locator: "Physical Properties: Density",
  license: "CC-BY-4.0",
} as const;

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "AMD EPYC 9654" },
    image_digest: "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    engine: {
      name: "mujoco",
      version: "3.2.7",
      distribution: "wheel",
      artifact_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
    runtime: { python: "3.12.7", numpy: "2.1.3" },
    core_build: { commit: "71118be" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 2,
      solver: { iterations: 50, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

function makeFixtureProject(): Project {
  const al6061: Material = {
    id: "al6061-t6",
    name: "알루미늄 6061-T6",
    density: {
      value: 2700,
      unit: "kg/m^3",
      badge: "cite",
      source: MATERIAL_SRC,
    },
    friction: {
      value: 0.42,
      unit: "1",
      badge: "default",
      source: TEST_SRC,
    },
    yield_strength: {
      value: 276e6,
      unit: "Pa",
      badge: "cite",
      source: MATERIAL_SRC,
    },
    elastic_modulus: {
      value: 68.9e9,
      unit: "Pa",
      badge: "cite",
      source: MATERIAL_SRC,
    },
  };

  const chassisPart: PartDef = {
    id: "chassis-frame",
    name: "차체",
    mass_parameter: "chassis_mass_kg",
    parameters: [
      {
        name: "chassis_mass_kg",
        unit: "kg",
        min: { value: 100, unit: "kg", badge: "default", source: TEST_SRC },
        max: { value: 5000, unit: "kg", badge: "default", source: TEST_SRC },
        default: { value: 1300, unit: "kg", badge: "declared", source: DECLARED_SRC },
      },
    ],
    specs: [],
    snap_points: [
      {
        id: "aft-mount",
        kind: "mount",
        accepts: ["mount"],
        position: {
          x: { offset: -0.5, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: 0.2, terms: [] },
        },
        orientation: IDENTITY_QUAT,
        badge: "declared",
        source: TEST_SRC,
      },
      {
        id: "wheel-fl-mount",
        kind: "axle",
        accepts: ["axle"],
        position: {
          x: { offset: 0.6, terms: [] },
          y: { offset: 0.4, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: IDENTITY_QUAT,
        badge: "declared",
        source: TEST_SRC,
      },
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "body-box",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 2.0, terms: [] },
            size_y: { offset: 1.0, terms: [] },
            size_z: { offset: 0.5, terms: [] },
          },
        },
      ],
    },
  };

  const wheelPart: PartDef = {
    id: "wheel-rim",
    name: "바퀴",
    role: "wheel",
    parameters: [],
    specs: [],
    snap_points: [
      {
        id: "hub",
        kind: "axle",
        accepts: ["axle"],
        position: {
          x: { offset: 0, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: IDENTITY_QUAT,
        badge: "declared",
        source: TEST_SRC,
      },
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "wheel-cyl",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.25, terms: [] },
            length: { offset: 0.15, terms: [] },
          },
        },
      ],
    },
  };

  const chassisInst: Instance = {
    id: "chassis-1",
    part: "chassis-frame",
    material: null,
    pose: {
      badge: "default",
      source: TEST_SRC,
      position: { x: 0, y: 0, z: 0.5 },
      orientation: IDENTITY_QUAT,
    },
    parameters: [
      {
        name: "chassis_mass_kg",
        value: 1300,
        unit: "kg",
        badge: "declared",
        source: DECLARED_SRC,
      },
    ],
  };

  const wheelInst: Instance = {
    id: "wheel-fl",
    part: "wheel-rim",
    material: "al6061-t6",
    pose: {
      badge: "default",
      source: TEST_SRC,
      position: { x: 0.6, y: 0.4, z: 0.25 },
      orientation: IDENTITY_QUAT,
    },
    parameters: [],
  };

  return {
    schema_version: 1,
    id: "xr-inspector-test-project",
    name: "XR 인스펙터 테스트",
    world: {
      planet: "earth",
      terrain: { kind: "flat", props: [] },
    },
    design: {
      materials: [al6061],
      parts: [chassisPart, wheelPart],
      instances: [chassisInst, wheelInst],
      joints: [
        {
          id: "j-fl",
          kind: "hinge",
          a: { instance: "chassis-1", snap_point: "wheel-fl-mount" },
          b: { instance: "wheel-fl", snap_point: "hub" },
        },
      ],
      actuators: [
        {
          id: "act-fl-motor",
          kind: "motor",
          joint: "j-fl",
          part: "wheel-rim",
        },
      ],
      schedule: [],
    },
    assumptions: { entries: [] },
  } as unknown as Project;
}

function makeChassisMassProperties(): MassProperties {
  return {
    part_id: "chassis-frame",
    mass: {
      value: 1300,
      unit: "kg",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties (declared mass_parameter)" },
    },
    volume: {
      value: 1.0,
      unit: "m^3",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    center_of_mass: {
      x: 0.05,
      y: 0,
      z: -0.02,
      unit: "m",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    inertia: {
      ixx: 135.4,
      iyy: 460.4,
      izz: 541.7,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    derivation: {
      method: "analytic-primitives",
      material_id: null,
      density: {
        value: 1300,
        unit: "kg/m^3",
        badge: "declared",
        source: DECLARED_SRC,
      },
      parameters: [
        {
          name: "chassis_mass_kg",
          value: {
            name: "chassis_mass_kg",
            value: 1300,
            unit: "kg",
            badge: "declared",
            source: DECLARED_SRC,
          },
        },
      ],
      input_badges: ["declared"],
      assumptions: ["균일 유효 밀도로 질량 분포를 근사함"],
    },
  } as unknown as MassProperties;
}

function makeWheelMassProperties(): MassProperties {
  return {
    part_id: "wheel-rim",
    mass: {
      value: 79.5216,
      unit: "kg",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties (al6061-t6)" },
    },
    volume: {
      value: 0.029452,
      unit: "m^3",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    center_of_mass: {
      x: 0,
      y: 0,
      z: 0,
      unit: "m",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    inertia: {
      ixx: 1.39,
      iyy: 1.39,
      izz: 2.485,
      ixy: 0,
      ixz: 0,
      iyz: 0,
      unit: "kg*m^2",
      badge: "sim",
      source: { ref: "kinetra_engine.parts.mass_properties" },
    },
    derivation: {
      method: "analytic-primitives",
      material_id: "al6061-t6",
      density: {
        value: 2700,
        unit: "kg/m^3",
        badge: "cite",
        source: MATERIAL_SRC,
      },
      parameters: [],
      input_badges: ["cite"],
      assumptions: ["균질 재료 가정"],
    },
  } as unknown as MassProperties;
}

const SAMPLE_ASSUMPTIONS: readonly VerdictAssumptionSummaryRow[] = [
  {
    key: "nozzle_thrust",
    label: "노즐당 추력",
    valueText: "8",
    unit: "kN",
    badge: "declared",
    badgeModifier: "카탈로그 밖",
    distributionText: "고정값",
    source: { ref: "사용자 선언 노즐 추력" },
  },
  {
    key: "chassis_mass",
    label: "차체 질량",
    valueText: "1.3",
    unit: "t",
    badge: "declared",
    distributionText: "고정값",
    source: DECLARED_SRC,
  },
  {
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    valueText: "없음",
    unit: "",
    badge: "default",
    distributionText: "고정값",
  },
  {
    key: "planet_constants",
    label: "행성 상수",
    valueText: "지구",
    unit: "",
    badge: "cite",
    distributionText: "인용 분포",
  },
];

const SAMPLE_SENSITIVITY: readonly VerdictSensitivityItem[] = [
  {
    key: "thrust_noise",
    label: "노즐별 추력 잡음",
    perturbationText: "없음 → ±10%",
    pSuccess: 4 / 500,
    ciLow: computeWilsonCi(4, 500).low,
    ciHigh: computeWilsonCi(4, 500).high,
    nSamples: 500,
    badge: "sim",
  },
  {
    key: "chassis_mass",
    label: "차체 질량",
    perturbationText: "+10%",
    pSuccess: 57 / 500,
    ciLow: computeWilsonCi(57, 500).low,
    ciHigh: computeWilsonCi(57, 500).high,
    nSamples: 500,
    badge: "sim",
  },
];

function makeFeasibleVerdictInput(
  overrides: Partial<VerdictCardInput> = {},
): VerdictCardInput {
  const ci = computeWilsonCi(76, 500);
  return {
    phase: "verdict",
    status: "FEASIBLE_FOUND",
    planet: "earth",
    nSamples: 500,
    nMet: 76,
    nFailed: 424,
    pSuccess: ci.p,
    ciLow: ci.low,
    ciHigh: ci.high,
    platform: makePlatformTag(),
    sensitivity: SAMPLE_SENSITIVITY,
    assumptions: SAMPLE_ASSUMPTIONS,
    execution: {
      seed: 42,
      nSamples: 500,
      elapsedS: 18.4,
    },
    ...overrides,
  };
}

describe("XR-03b XRInspectorSummary (#215)", () => {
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

  function renderPanel(props: XRInspectorSummaryProps): void {
    act(() => {
      root.render(createElement(XRInspectorSummary, props));
    });
  }

  function clickEl(el: Element | null): void {
    if (!el) throw new Error("Expected clickable element");
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  describe("1. Selected part mass/material/CoM & assembly total mass (DoD #1, SC-11 S6)", () => {
    it("displays declared part mass (1.3 t), local CoM, assembly total mass, and V5 badges", () => {
      const project = makeFixtureProject();
      const massMap = {
        "chassis-1": makeChassisMassProperties(),
        "wheel-fl": makeWheelMassProperties(),
      };

      const input = {
        project,
        selectedInstanceId: "chassis-1",
        massPropertiesByInstance: massMap,
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const text = container.textContent ?? "";
      expect(text).toContain("차체 · 강체");
      expect(text).toContain("1.3");
      expect(text).toContain("t");
      expect(text).toContain(VALUE_BADGE_LABELS.declared);
      expect(text).toContain("유효 밀도 (선언 질량 기준)");
      expect(text).toContain("1300");
      expect(text).toContain("kg/m³");
      // Total assembly mass: 1300 + 79.5216 = 1379.5216 kg -> 1.38 t
      expect(text).toContain("전체 질량");
      expect(text).toContain("1.38");
      expect(text).toContain(VALUE_BADGE_LABELS.sim);
      // Local & world CoM rows present
      expect(container.querySelector('[data-xr-field="part-com"]')).not.toBeNull();
      expect(container.querySelector('[data-xr-field="assembly-com"]')).not.toBeNull();
      expect(text).toContain(XR_INSPECTOR_COPY.partComFrameLabel);
      expect(text).toContain(XR_INSPECTOR_COPY.assemblyComFrameLabel);
      // Read-only notice + desktop edit hint
      expect(text).toContain(XR_INSPECTOR_COPY.readOnlyNotice);
      expect(text).toContain("더 보기 · 관성, 관절 1, 액추에이터 1 (데스크톱에서 편집)");
      // L0 default + always-visible L3
      expect(text).toContain("L0");
      expect(text).toContain("조립");
      expect(text).toContain(VERDICT_CARD_COPY.l3EmptyWithCount);
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);
    });

    it("displays material-computed part mass (kg) and cited material density badge for a wheel", () => {
      const project = makeFixtureProject();
      const massMap = {
        "chassis-1": makeChassisMassProperties(),
        "wheel-fl": makeWheelMassProperties(),
      };

      renderPanel({
        input: {
          project,
          selectedInstanceId: "wheel-fl",
          massPropertiesByInstance: massMap,
        },
      });

      const text = container.textContent ?? "";
      expect(text).toContain("바퀴 · 바퀴");
      expect(text).toContain("79.5216");
      expect(text).toContain("kg");
      expect(text).toContain("알루미늄 6061-T6");
      expect(text).toContain("2700");
      expect(text).toContain(VALUE_BADGE_LABELS.cite);
      expect(text).toContain(VALUE_BADGE_LABELS.sim);
    });

    it("never fabricates mass client-side when server MassProperties is missing (D4/V1)", () => {
      const project = makeFixtureProject();
      renderPanel({
        input: {
          project,
          selectedInstanceId: "wheel-fl",
          massPropertiesByInstance: {},
        },
      });

      const text = container.textContent ?? "";
      expect(container.querySelector('[data-xr-field="part-mass-missing"]')).not.toBeNull();
      expect(container.querySelector('[data-xr-field="total-mass-missing"]')).not.toBeNull();
      expect(text).toContain(XR_INSPECTOR_COPY.missingMassPropsNotice);
      expect(text).toContain(XR_INSPECTOR_COPY.totalMassMissingNotice);
      // Material preset from Project is still surfaced with its cite badge
      expect(text).toContain("알루미늄 6061-T6");
      expect(text).toContain(VALUE_BADGE_LABELS.cite);
    });

    it("computes exact mass-weighted world CoM across server MassProperties entries", () => {
      const project = makeFixtureProject();
      const assembly = buildAssemblyMassViewModel({
        project,
        massPropertiesByInstance: {
          "chassis-1": makeChassisMassProperties(),
          "wheel-fl": makeWheelMassProperties(),
        },
      });

      expect(assembly).not.toBeNull();
      expect(assembly!.totalMassKg).toBeCloseTo(1379.5216, 4);
      expect(assembly!.coveredInstanceCount).toBe(2);
      expect(assembly!.instanceCount).toBe(2);
      expect(assembly!.isPartial).toBe(false);
      // Chassis world CoM = (0.05, 0, 0.48), wheel world CoM = (0.6, 0.4, 0.25)
      const expectedX = (1300 * 0.05 + 79.5216 * 0.6) / 1379.5216;
      const expectedY = (1300 * 0 + 79.5216 * 0.4) / 1379.5216;
      const expectedZ = (1300 * 0.48 + 79.5216 * 0.25) / 1379.5216;
      expect(assembly!.centerOfMassWorldM!.x).toBeCloseTo(expectedX, 5);
      expect(assembly!.centerOfMassWorldM!.y).toBeCloseTo(expectedY, 5);
      expect(assembly!.centerOfMassWorldM!.z).toBeCloseTo(expectedZ, 5);
    });

    it("renders SC-11 S1 evidence-only panel when no part is selected", () => {
      const project = makeFixtureProject();
      renderPanel({
        input: {
          project,
          selectedInstanceId: null,
        },
      });

      expect(container.querySelector('[data-xr-section="selected-part"]')).toBeNull();
      expect(container.querySelector('[data-xr-state="no-selection"]')).not.toBeNull();
      expect(container.textContent).toContain("L0");
      expect(container.textContent).toContain(VERDICT_CARD_COPY.l0Phrase);
      expect(container.textContent).toContain(VERDICT_CARD_COPY.l3EmptyWithCount);
      expect(container.textContent).toContain(VERDICT_CARD_COPY.emptyHeading);
    });
  });

  describe("2. Evidence levels L0~L3 & desktop-identical verdict copy (DoD #1 & #2, SC-11 S7/S8/S9)", () => {
    it("renders L1 preview with mandatory not-a-verdict copy and zero verdict terms", () => {
      const input = {
        project: makeFixtureProject(),
        selectedInstanceId: "chassis-1",
        massPropertiesByInstance: { "chassis-1": makeChassisMassProperties() },
        verdict: {
          phase: "l1_preview" as const,
          planet: "mars" as const,
          l1Preview: { simTimeS: 4.5, planet: "mars" as const },
        },
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const text = container.textContent ?? "";
      expect(text).toContain("L1");
      expect(text).toContain(VERDICT_CARD_COPY.l1Phrase);
      expect(text).toContain("화성");
      expect(text).toContain(VERDICT_CARD_COPY.l3EmptyWithCount);
      expect(text).not.toContain("p_success");
      expect(text).not.toContain("FEASIBLE_FOUND");
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);

      // Narrow variant keeps "1회 실행 · 판정 아님" and never hides it
      renderPanel({ input: { ...input, narrowEvidence: true } });
      expect(container.querySelector('[data-xr-control="evidence-strip"]')?.textContent).toContain(
        VERDICT_CARD_COPY.l1PhraseNarrow,
      );
    });

    it("renders FEASIBLE_FOUND with exact J-04a copy, 95% Wilson CI, sensitivity headline, assumptions, and unseen exclusions", () => {
      const input = {
        project: makeFixtureProject(),
        selectedInstanceId: "chassis-1",
        massPropertiesByInstance: { "chassis-1": makeChassisMassProperties() },
        verdict: makeFeasibleVerdictInput(),
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const text = container.textContent ?? "";
      expect(text).toContain("L2");
      expect(text).toContain("FEASIBLE_FOUND");
      expect(text).toContain(VERDICT_STATUS_DESCRIPTORS.FEASIBLE_FOUND.summaryKo);
      expect(text).toContain("15.2%");
      expect(text).toContain("[12.3, 18.6]");
      expect(text).toContain("95% CI · n = 500 표본");
      expect(text).toContain("민감도 1위");
      expect(text).toContain("노즐별 추력 잡음");
      expect(text).toContain("가정표 · 가정 4개");
      expect(text).toContain("이 모델이 보지 않는 것 · 4개");
      expect(text).toContain(VERDICT_CARD_COPY.l3EmptyWithCount);
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);
    });

    it("uses identical L2 evidence tone for 0.8% and 15.2% FEASIBLE_FOUND (design-system.md §5.2 rule 1)", () => {
      const highCi = computeWilsonCi(76, 500);
      const lowCi = computeWilsonCi(4, 500);

      renderPanel({
        input: {
          verdict: makeFeasibleVerdictInput({
            nMet: 76,
            nFailed: 424,
            pSuccess: highCi.p,
            ciLow: highCi.low,
            ciHigh: highCi.high,
          }),
        },
      });
      const highStrip = container.querySelector('[data-xr-control="evidence-strip"]');
      const highTone = highStrip?.getAttribute("data-evidence-tone");
      const highClass = highStrip?.className;

      renderPanel({
        input: {
          verdict: makeFeasibleVerdictInput({
            nMet: 4,
            nFailed: 496,
            pSuccess: lowCi.p,
            ciLow: lowCi.low,
            ciHigh: lowCi.high,
          }),
        },
      });
      const lowStrip = container.querySelector('[data-xr-control="evidence-strip"]');
      expect(lowStrip?.getAttribute("data-evidence-tone")).toBe("l2");
      expect(lowStrip?.getAttribute("data-evidence-tone")).toBe(highTone);
      expect(lowStrip?.className).toBe(highClass);
      expect(container.textContent).toContain("0.8%");
    });

    it("renders INFEASIBLE_NECESSARY_CONDITION with exact desktop phrasing and violated condition margin", () => {
      const input = {
        verdict: {
          phase: "verdict" as const,
          status: "INFEASIBLE_NECESSARY_CONDITION" as const,
          planet: "earth" as const,
          assumptions: SAMPLE_ASSUMPTIONS,
          necessaryCondition: {
            proofId: "energy-jump",
            summaryKo: "필요한 운동 에너지가 최대 추진 에너지를 넘습니다.",
            requiredValue: 520,
            requiredUnit: "kJ",
            requiredBadge: "sim" as const,
            availableValue: 310,
            availableUnit: "kJ",
            availableBadge: "declared" as const,
            marginValue: -210,
            marginUnit: "kJ",
            marginBadge: "sim" as const,
          },
        },
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const text = container.textContent ?? "";
      expect(text).toContain("INFEASIBLE_NECESSARY_CONDITION");
      expect(text).toContain(VERDICT_STATUS_DESCRIPTORS.INFEASIBLE_NECESSARY_CONDITION.summaryKo);
      expect(text).toContain("확률 미산출 · 필요조건에서 막혀 몬테카를로를 돌리지 않았습니다");
      expect(text).toContain("민감도 미산출 · 필요조건에서 막혀 몬테카를로를 돌리지 않았습니다");
      expect(text).toContain("520");
      expect(text).toContain("310");
      expect(text).toContain("-210");
      expect(text).toContain("가정표 · 가정 4개");
      expect(text).toContain("이 모델이 보지 않는 것 · 4개");
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);
    });

    it("renders NOT_FOUND_IN_BUDGET with weak-evidence dashed strip, search budget, and zero impossibility claims", () => {
      const input = {
        verdict: {
          phase: "verdict" as const,
          status: "NOT_FOUND_IN_BUDGET" as const,
          planet: "moon" as const,
          assumptions: SAMPLE_ASSUMPTIONS,
          searchBudget: {
            evaluatedCandidates: 240,
            maxCandidates: 240,
            badge: "sim" as const,
          },
        },
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const strip = container.querySelector('[data-xr-control="evidence-strip"]');
      expect(strip?.getAttribute("data-evidence-tone")).toBe("l2");
      expect(strip?.getAttribute("data-weak-evidence")).toBe("true");
      expect(strip?.className).toContain("kin-xr-inspector__evidence-btn--weak");

      const text = container.textContent ?? "";
      expect(text).toContain("NOT_FOUND_IN_BUDGET");
      expect(text).toContain(VERDICT_STATUS_DESCRIPTORS.NOT_FOUND_IN_BUDGET.summaryKo);
      expect(text).toContain("확률 미산출 · 예산 안에서 성공 사례를 찾지 못했습니다");
      expect(text).toContain("민감도 미산출 · 예산 안에서 성공 사례를 찾지 못했습니다");
      expect(text).toContain("240 / 240");
      expect(text).toContain("약한 증거");
      expect(text).not.toContain("불가능");
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);
    });

    it("renders OUT_OF_MODEL with evidence.none tone and out-of-model phenomenon explanation", () => {
      const input = {
        verdict: {
          phase: "verdict" as const,
          status: "OUT_OF_MODEL" as const,
          planet: "earth" as const,
          assumptions: SAMPLE_ASSUMPTIONS,
          hasWaterBodies: true,
          outOfModel: {
            code: "CFD_AERODYNAMICS",
            titleKo: "공기역학 유동(CFD)",
            detailKo: "양력과 와류 박리는 강체 집중 항력 모델 밖입니다.",
          },
        },
      };
      const vm = buildXRInspectorSummaryViewModel(input);
      renderPanel({ input });

      const strip = container.querySelector('[data-xr-control="evidence-strip"]');
      expect(strip?.getAttribute("data-evidence-tone")).toBe("none");

      const text = container.textContent ?? "";
      expect(text).toContain(VERDICT_CARD_COPY.outOfModelPhrase);
      expect(text).toContain("확률 미산출 · 이 모델이 다루지 않는 현상입니다");
      expect(text).toContain("민감도 미산출 · 이 모델이 다루지 않는 현상입니다");
      expect(text).toContain("공기역학 유동(CFD)");
      // Water exclusions automatically appended (4 core + 4 fluid = 8)
      expect(text).toContain("이 모델이 보지 않는 것 · 8개");
      expect(auditXRInspectorSummaryText(text, vm)).toEqual([]);
    });

    it("renders running, invalidated, offline/stale, and system error states cleanly (SC-11 S8)", () => {
      // Running
      const runningInput = {
        verdict: {
          phase: "running" as const,
          progress: { completedSamples: 120, totalSamples: 500, elapsedS: 6.2 },
        },
      };
      renderPanel({ input: runningInput });
      expect(container.textContent).toContain(VERDICT_CARD_COPY.runningBadge);
      expect(container.textContent).toContain("120 / 500 표본");
      expect(
        auditXRInspectorSummaryText(
          container.textContent ?? "",
          buildXRInspectorSummaryViewModel(runningInput),
        ),
      ).toEqual([]);

      // Invalidated
      const invalidInput = {
        verdict: {
          phase: "invalid" as const,
          invalidation: {
            reason: "planet_changed" as const,
            detailKo: "행성이 지구에서 화성으로 바뀌었습니다.",
            previousStatus: "FEASIBLE_FOUND" as const,
            previousPSuccess: 0.152,
            previousCiLow: 0.123,
            previousCiHigh: 0.186,
          },
        },
      };
      renderPanel({ input: invalidInput });
      expect(container.textContent).toContain(VERDICT_CARD_COPY.invalidPhrase);
      expect(container.querySelector('[data-xr-previous-verdict="demoted"]')).not.toBeNull();
      expect(
        auditXRInspectorSummaryText(
          container.textContent ?? "",
          buildXRInspectorSummaryViewModel(invalidInput),
        ),
      ).toEqual([]);

      // Offline / Stale
      const onReconnect = vi.fn();
      renderPanel({
        input: {
          project: makeFixtureProject(),
          selectedInstanceId: "wheel-fl",
          massPropertiesByInstance: { "wheel-fl": makeWheelMassProperties() },
          verdict: makeFeasibleVerdictInput(),
          engineOnline: false,
          lastComputedAt: "2026-12-09 11:20 UTC",
        },
        onReconnect,
      });
      expect(container.querySelector('[data-xr-offline="true"]')).not.toBeNull();
      expect(container.textContent).toContain(VERDICT_CARD_COPY.offlineHeading);
      expect(container.textContent).toContain("오래됨 · 마지막 계산 시각 2026-12-09 11:20 UTC");
      expect(container.textContent).toContain("시뮬 · 오래됨");
      clickEl(container.querySelector('[data-xr-control="reconnect"]'));
      expect(onReconnect).toHaveBeenCalledTimes(1);

      // System Error
      const onCopyErrorCode = vi.fn();
      const onRetryError = vi.fn();
      renderPanel({
        input: {
          verdict: {
            phase: "error" as const,
            error: {
              messageKo: "워커가 예기치 않게 종료되었습니다.",
              code: "JUDGE_WORKER_CRASH",
            },
          },
        },
        onCopyErrorCode,
        onRetryError,
      });
      expect(container.textContent).toContain(VERDICT_CARD_COPY.errorHeading);
      expect(container.textContent).toContain("JUDGE_WORKER_CRASH");
      expect(container.textContent).toContain(VERDICT_CARD_COPY.errorPreservedNotice);
      clickEl(container.querySelector('[data-xr-control="copy-error-code"]'));
      expect(onCopyErrorCode).toHaveBeenCalledWith("JUDGE_WORKER_CRASH");
      clickEl(container.querySelector('[data-xr-control="retry-error"]'));
      expect(onRetryError).toHaveBeenCalledTimes(1);
    });
  });

  describe("3. V5 badge provenance inspection & single-open expandable details", () => {
    it("opens provenance popover for evidence strip and V5 badges, and closes on Escape", () => {
      const inspections: XRInspectorBadgeInspection[] = [];
      const project = makeFixtureProject();
      renderPanel({
        input: {
          project,
          selectedInstanceId: "chassis-1",
          massPropertiesByInstance: {
            "chassis-1": makeChassisMassProperties(),
            "wheel-fl": makeWheelMassProperties(),
          },
          verdict: makeFeasibleVerdictInput(),
        },
        onInspectBadge: (item) => inspections.push(item),
      });

      // Click evidence strip
      clickEl(container.querySelector('[data-xr-control="evidence-strip"]'));
      expect(container.querySelector('[data-xr-popover="evidence-strip"]')).not.toBeNull();
      expect(container.textContent).toContain("플랫폼 태그:");
      expect(inspections[0]?.kind).toBe("evidence");

      // Click declared mass ValueBadge (badges are never disabled)
      const massBadge = container.querySelector(
        '[data-xr-control="part-mass-badge"]',
      ) as HTMLButtonElement | null;
      expect(massBadge).not.toBeNull();
      expect(massBadge!.disabled).toBe(false);
      clickEl(massBadge);
      const popover = container.querySelector('[data-xr-popover="part-mass-badge"]');
      expect(popover).not.toBeNull();
      expect(popover?.textContent).toContain("선언자: founder");
      expect(inspections[1]?.badge).toBe("declared");

      // Escape closes active popover
      act(() => {
        container
          .querySelector(".kin-xr-inspector")
          ?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(container.querySelector("[data-xr-popover]")).toBeNull();
    });

    it("enforces single-open progressive disclosure across more_details, assumptions, and unseen sections", () => {
      const onExpandedSectionChange = vi.fn();
      const project = makeFixtureProject();
      renderPanel({
        input: {
          project,
          selectedInstanceId: "chassis-1",
          massPropertiesByInstance: {
            "chassis-1": makeChassisMassProperties(),
            "wheel-fl": makeWheelMassProperties(),
          },
          verdict: makeFeasibleVerdictInput(),
        },
        onExpandedSectionChange,
      });

      // Initially all collapsed
      expect(container.querySelector("[data-xr-accordion-panel]")).toBeNull();

      // Open more_details -> shows volume, inertia tensor, attached joints & actuators
      clickEl(container.querySelector('[data-xr-accordion="more_details"]'));
      expect(container.querySelector('[data-xr-accordion-panel="more_details"]')).not.toBeNull();
      expect(container.textContent).toContain("관성 텐서");
      expect(container.textContent).toContain("135.4");
      expect(container.textContent).toContain("j-fl (힌지)");
      expect(container.textContent).toContain("act-fl-motor");
      expect(onExpandedSectionChange).toHaveBeenLastCalledWith("more_details");

      // Open assumptions -> closes more_details automatically (SC-11 §0 #5)
      clickEl(container.querySelector('[data-xr-accordion="assumptions"]'));
      expect(container.querySelector('[data-xr-accordion-panel="more_details"]')).toBeNull();
      expect(container.querySelector('[data-xr-accordion-panel="assumptions"]')).not.toBeNull();
      expect(container.textContent).toContain("카탈로그 밖 · 사용자 선언");
      expect(container.querySelectorAll("[data-xr-accordion-panel]").length).toBe(1);

      // Open unseen -> closes assumptions automatically
      clickEl(container.querySelector('[data-xr-accordion="unseen"]'));
      expect(container.querySelector('[data-xr-accordion-panel="assumptions"]')).toBeNull();
      expect(container.querySelector('[data-xr-accordion-panel="unseen"]')).not.toBeNull();
      expect(container.textContent).toContain("CFD");
      expect(container.textContent).toContain("연소");
      expect(container.textContent).toContain("FEM");
      expect(container.textContent).toContain("열");

      // Clicking active header collapses it
      clickEl(container.querySelector('[data-xr-accordion="unseen"]'));
      expect(container.querySelector("[data-xr-accordion-panel]")).toBeNull();
    });
  });

  describe("4. Spatial placement, SC-11 conformance, and zero hardcoded constants", () => {
    it("computes world-anchored non-head-locked placement in spatial and part-anchored modes", () => {
      const viewerPoseYUp = {
        position: { x: 0, y: 1.6, z: 0 },
        orientation: IDENTITY_QUAT,
      };
      const spatial = computeXRInspectorPanelPlacement({
        anchorMode: "spatial",
        viewerPoseYUp,
      });

      expect(spatial.headLocked).toBe(false);
      expect(spatial.anchorMode).toBe("spatial");
      expect(spatial.widthStageM).toBe(SC11_XR_INSPECTOR_METRICS.panelWidthStageM);
      // Forward is -Z, right is +X
      expect(spatial.poseStageYUp.position.z).toBeCloseTo(
        -SC11_XR_INSPECTOR_METRICS.spatialStandOffM,
        5,
      );
      expect(spatial.poseStageYUp.position.x).toBeCloseTo(
        SC11_XR_INSPECTOR_METRICS.spatialLateralOffsetM,
        5,
      );

      const workbench: WorkbenchTransform = {
        scale: 0.5,
        yawRad: 0,
        positionYUp: { x: 0, y: 0.9, z: -1.0 },
      };
      const partAnchored = computeXRInspectorPanelPlacement({
        anchorMode: "part-anchored",
        viewerPoseYUp,
        selectedPartPositionKinetra: { x: 0.4, y: 0, z: 0.2 },
        workbenchTransform: workbench,
      });

      expect(partAnchored.headLocked).toBe(false);
      expect(partAnchored.anchorMode).toBe("part-anchored");
      expect(partAnchored.poseStageYUp.position.y).toBeCloseTo(
        0.9 + 0.2 * 0.5 + SC11_XR_INSPECTOR_METRICS.partAnchorVerticalOffsetM,
        5,
      );
    });

    it("enforces SC-11 metrics, provenance metadata, zero primary buttons, and token-only CSS", () => {
      expect(SC11_XR_INSPECTOR_METRICS.panelWidthPx).toBe(480);
      expect(SC11_XR_INSPECTOR_METRICS.minHitTargetPx).toBeGreaterThanOrEqual(48);
      expect(SC11_XR_INSPECTOR_METRICS.minControlGapPx).toBeGreaterThanOrEqual(8);
      expect(XR_INSPECTOR_UI_PROVENANCE.externalSpatialUiDependencies).toEqual([]);
      expect(XR_INSPECTOR_DEFAULT_PROVENANCE.badge).toBe("default");
      expect(FORBIDDEN_XR_INSPECTOR_PHRASES.length).toBeGreaterThan(0);

      renderPanel({
        input: {
          project: makeFixtureProject(),
          selectedInstanceId: "chassis-1",
          massPropertiesByInstance: { "chassis-1": makeChassisMassProperties() },
          verdict: makeFeasibleVerdictInput(),
        },
      });

      const rootEl = container.querySelector(".kin-xr-inspector");
      expect(rootEl?.getAttribute("data-head-locked")).toBe("false");
      expect(rootEl?.getAttribute("data-primary-buttons")).toBe("0");
      expect(container.querySelectorAll('[data-variant="primary"], .kin-btn--primary').length).toBe(
        0,
      );

      const css = readFileSync(resolve(SRC_DIR, "inspector-summary.css"), "utf8");
      const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
      // Zero raw colour literals (no #hex, rgb(), rgba(), hsl())
      expect(cssNoComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
      expect(cssNoComments).not.toMatch(/\brgba?\s*\(/i);
      expect(css).toContain("--kin-xr-info-width: 480px");
      expect(css).toContain("--kin-xr-hit-min: 48px");
      expect(css).toContain("prefers-reduced-motion: reduce");
    });

    it("contains zero hardcoded planetary gravity or liquid density literals in source files", () => {
      const files = [
        "contract.ts",
        "viewModel.ts",
        "XRInspectorSummary.tsx",
        "index.ts",
      ];
      for (const file of files) {
        const src = readFileSync(resolve(SRC_DIR, file), "utf8");
        expect(src).not.toMatch(/\b9\.80665\b|\b9\.81\b|\b3\.72\b|\b1\.62\b/);
        expect(src).not.toMatch(/\b998\.2\b|\b1025\b|\b1026\b/);
      }
    });
  });
});
