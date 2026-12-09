import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Body, Liquid } from "@kinetra/schemas";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADDED_MASS_APPROX_LABEL,
  BUOYANCY_APPROX_LABEL,
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
  WATER_DRAG_APPROX_LABEL,
  WATER_OUT_OF_MODEL_HEADING,
  WATER_OUT_OF_MODEL_ITEMS,
} from "../src/water/contract.ts";
import {
  assessPlanetaryLiquidAvailability,
  createStarterWaterBodyConfig,
  NO_SURFACE_LIQUID_EVIDENCE_NOTICE,
  PLANET_BODIES,
  REFERENCE_LIQUIDS,
  validateDeclaredLiquidInput,
  validateWaterConfigVerdictDisclosure,
  WATER_CURRENT_MODEL_BOUNDARY_NOTICE,
  WATER_UNVERIFIED_TAG,
  WATER_VERDICT_INVALIDATION_LABEL,
  WaterConfigController,
  WaterConfigPanel,
  type WaterEvidencePopoverPayload,
} from "../src/water/WaterConfigPanel.tsx";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadLiquidJson(id: "freshwater" | "seawater"): Liquid {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "liquids", `${id}.json`), "utf8"),
  ) as Liquid;
}

function loadBodyJson(planet: "earth" | "mars" | "moon"): Body {
  return JSON.parse(
    readFileSync(resolve(REPO_ROOT, "data", "bodies", `${planet}.json`), "utf8"),
  ) as Body;
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

function setSelectValue(select: HTMLSelectElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    "value",
  )?.set;
  nativeSetter?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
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

describe("FL-04c SC-12 WaterConfigController — data/liquids catalog, guards, undo/redo, verdict invalidation", () => {
  it("loads reference liquids and planet availability strictly from data/liquids/*.json and data/bodies/*.json", () => {
    const freshwater = loadLiquidJson("freshwater");
    const seawater = loadLiquidJson("seawater");
    const earth = loadBodyJson("earth");
    const mars = loadBodyJson("mars");
    const moon = loadBodyJson("moon");

    expect(REFERENCE_LIQUIDS.freshwater?.density.value).toBe(freshwater.density.value);
    expect(REFERENCE_LIQUIDS.seawater?.density.value).toBe(seawater.density.value);
    expect(REFERENCE_LIQUIDS.freshwater?.density.badge).toBe("cite");
    expect(REFERENCE_LIQUIDS.seawater?.density.badge).toBe("cite");

    expect(PLANET_BODIES.earth.surface_liquids.liquids).toEqual(earth.surface_liquids.liquids);
    expect(PLANET_BODIES.mars.surface_liquids.liquids).toEqual(mars.surface_liquids.liquids);
    expect(PLANET_BODIES.moon.surface_liquids.liquids).toEqual(moon.surface_liquids.liquids);

    const earthSea = assessPlanetaryLiquidAvailability("earth", "seawater");
    expect(earthSea.allowedByDefault).toBe(true);
    expect(earthSea.isNaturalOnPlanet).toBe(true);
    expect(earthSea.effectiveBadge).toBe("cite");
    expect(earthSea.verdictNotice).toBeNull();

    const marsSea = assessPlanetaryLiquidAvailability("mars", "seawater");
    expect(marsSea.allowedByDefault).toBe(false);
    expect(marsSea.isNaturalOnPlanet).toBe(false);
    expect(marsSea.requiresOverride).toBe(true);
    expect(marsSea.effectiveBadge).toBe("declared");
    expect(marsSea.warningText).toContain(WATER_UNVERIFIED_TAG);
    expect(marsSea.verdictNotice).toBe(NO_SURFACE_LIQUID_EVIDENCE_NOTICE);
  });

  it("supports water-body CRUD, non-overlap validation, undo/redo, and V1 verdict invalidation", () => {
    const onVerdictInvalidated = vi.fn();
    const controller = new WaterConfigController({
      planetId: "earth",
      initialVerdictState: "valid",
      initialVerdictCode: "FEASIBLE_FOUND",
      onVerdictInvalidated,
    });

    expect(controller.state.waterBodies).toHaveLength(0);
    expect(controller.canUndo).toBe(false);
    expect(controller.canRedo).toBe(false);
    expect(controller.state.verdict.state).toBe("valid");

    // Adding a water body invalidates the prior L2 verdict
    const addRes = controller.addWaterBody();
    expect(addRes.ok).toBe(true);
    expect(addRes.verdictInvalidated).toBe(true);
    expect(controller.state.waterBodies).toHaveLength(1);
    expect(controller.state.verdict.state).toBe("invalid");
    expect(controller.state.verdict.invalidatedReason).toBe("water_config_changed");
    expect(onVerdictInvalidated).toHaveBeenCalledTimes(1);
    expect(controller.canUndo).toBe(true);

    const id = controller.state.waterBodies[0]!.id;
    const origElevation = controller.state.waterBodies[0]!.surfaceElevationM.value;

    // Editing elevation & depth promotes V5 badge from default -> declared
    const editRes = controller.updateWaterBody(id, {
      surfaceElevationM: 0.75,
      depthM: 3.5,
      currentSpeedMps: 0.8,
      currentHeadingDeg: 45,
    });
    expect(editRes.ok).toBe(true);
    expect(controller.state.waterBodies[0]!.surfaceElevationM.value).toBe(0.75);
    expect(controller.state.waterBodies[0]!.surfaceElevationM.badge).toBe("declared");
    expect(controller.state.waterBodies[0]!.depthM.value).toBe(3.5);
    expect(controller.state.waterBodies[0]!.depthM.badge).toBe("declared");
    expect(controller.state.waterBodies[0]!.current.speedMps).toBe(0.8);
    expect(controller.state.waterBodies[0]!.current.badge).toBe("declared");

    // Overlapping second water body at the same position is rejected (FL-02b)
    const overlapping = createStarterWaterBodyConfig({
      id: "water_overlap",
      planetId: "earth",
      existingCount: 0,
    });
    const overlapRes = controller.addWaterBody(overlapping);
    expect(overlapRes.ok).toBe(false);
    expect(overlapRes.error).toContain("겹칩니다");

    // Non-positive depth is rejected
    const badDepthRes = controller.updateWaterBody(id, { depthM: -1 });
    expect(badDepthRes.ok).toBe(false);
    expect(badDepthRes.error).toContain("수심");

    // Undo restores previous elevation; Redo re-applies edited elevation
    const undo1 = controller.undo();
    expect(undo1.changed).toBe(true);
    expect(controller.state.waterBodies[0]!.surfaceElevationM.value).toBe(origElevation);
    expect(controller.canRedo).toBe(true);

    const redo1 = controller.redo();
    expect(redo1.changed).toBe(true);
    expect(controller.state.waterBodies[0]!.surfaceElevationM.value).toBe(0.75);

    // Undo twice removes the added water body
    controller.undo();
    controller.undo();
    expect(controller.state.waterBodies).toHaveLength(0);
    expect(controller.canUndo).toBe(false);
  });

  it("keeps physical payload hash and valid L2 verdict unchanged when toggling visual-only waves (FL-04a)", () => {
    const onVerdictInvalidated = vi.fn();
    const starter = createStarterWaterBodyConfig({
      id: "basin_earth",
      planetId: "earth",
      liquidId: "seawater",
    });
    const controller = new WaterConfigController({
      planetId: "earth",
      initialWaterBodies: [starter],
      initialVerdictState: "valid",
      initialVerdictCode: "FEASIBLE_FOUND",
      onVerdictInvalidated,
    });

    const hashOff = sha256Json(controller.getPhysicalWaterPayload());

    const waveRes = controller.updateVisualWaves({
      enabled: true,
      amplitudeM: 0.12,
      wavelengthM: 4.5,
      rippleCount: 7,
    });
    expect(waveRes.ok).toBe(true);
    expect(waveRes.verdictInvalidated).toBe(false);
    expect(controller.state.verdict.state).toBe("valid");
    expect(onVerdictInvalidated).not.toHaveBeenCalled();

    const hashOn = sha256Json(controller.getPhysicalWaterPayload());
    expect(hashOn).toBe(hashOff);

    // Turning off added mass DOES affect physics and invalidates the verdict
    const amRes = controller.setAddedMassEnabled(false);
    expect(amRes.ok).toBe(true);
    expect(amRes.verdictInvalidated).toBe(true);
    expect(controller.state.verdict.state).toBe("invalid");
    expect(onVerdictInvalidated).toHaveBeenCalledTimes(1);
  });

  it("blocks fabricated citations on user-declared liquids and enforces planetary override rules (FL-02c)", () => {
    const freshwater = loadLiquidJson("freshwater");

    // Fabricated citation patterns rejected
    expect(
      validateDeclaredLiquidInput({
        id: "custom_fluid",
        name: "커스텀 액체",
        densityKgPerM3: freshwater.density.value * 0.85,
        dynamicViscosityPaS: 0.002,
        sourceRef: "ITTC 7.5-02-01-03 accessed 2026-12-09",
        declaredBy: "tester",
      }),
    ).toContain("사칭");

    expect(
      validateDeclaredLiquidInput({
        id: "custom_fluid",
        name: "커스텀 액체",
        densityKgPerM3: freshwater.density.value * 0.85,
        dynamicViscosityPaS: 0.002,
        sourceRef: "https://example.com/fake-paper",
        declaredBy: "tester",
      }),
    ).toContain("사칭");

    // Out-of-bounds density rejected
    expect(
      validateDeclaredLiquidInput({
        id: "custom_fluid",
        name: "진공 액체",
        densityKgPerM3: 1,
        dynamicViscosityPaS: 0.002,
        sourceRef: "사용자 실험 가정",
        declaredBy: "tester",
      }),
    ).toContain("밀도");

    // On Mars, adding a water body without allowOverride is refused
    const marsController = new WaterConfigController({ planetId: "mars" });
    const denied = marsController.addWaterBody(
      createStarterWaterBodyConfig({
        id: "mars_pool",
        planetId: "mars",
        liquidId: "freshwater",
        allowOverride: false,
      }),
    );
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("자연 존재하지 않습니다");
  });
});

describe("FL-04c SC-12 WaterConfigPanel React UI — all SC-12 states, V5 badges & mandatory labels", () => {
  it("renders empty state, adds water on Earth, edits liquid/level/current/waves, and undoes/redoes via UI", () => {
    const seawater = loadLiquidJson("seawater");
    const freshwater = loadLiquidJson("freshwater");
    const onInspectBadge = vi.fn<(payload: WaterEvidencePopoverPayload) => void>();
    const controller = new WaterConfigController({
      planetId: "earth",
      initialVerdictState: "valid",
      initialVerdictCode: "FEASIBLE_FOUND",
    });

    act(() => {
      root.render(
        <WaterConfigPanel controller={controller} onInspectBadge={onInspectBadge} />,
      );
    });

    // State 1: Empty state (수역 없음)
    const panel = container.querySelector('[data-water-config-panel="1"]');
    expect(panel?.getAttribute("data-has-water")).toBe("false");
    expect(container.querySelector('[data-water-empty-state="1"]')).not.toBeNull();
    expect(container.querySelector('[data-fluid-out-of-model="1"]')).toBeNull();

    // Click "+ 수역 추가"
    const addBtn = container.querySelector<HTMLButtonElement>('[data-water-ctl="add-water"]');
    act(() => {
      addBtn?.click();
    });

    // Water added -> verdict invalidated banner visible
    expect(panel?.getAttribute("data-has-water")).toBe("true");
    const invalidBanner = container.querySelector('[data-water-verdict-invalidated="1"]');
    expect(invalidBanner).not.toBeNull();
    expect(invalidBanner?.textContent).toContain(WATER_VERDICT_INVALIDATION_LABEL);

    // Default liquid on Earth is seawater with cited density from data/liquids/seawater.json
    const waterId = controller.state.waterBodies[0]!.id;
    expect(
      container.querySelector(`[data-water-density-value="${waterId}"]`)?.textContent,
    ).toContain(`${seawater.density.value} kg/m^3`);

    // Switch liquid to freshwater -> density updates from data/liquids/freshwater.json
    const liquidSelect = container.querySelector<HTMLSelectElement>('[data-water-field="liquid"]');
    expect(liquidSelect).not.toBeNull();
    act(() => {
      setSelectValue(liquidSelect!, "freshwater");
    });
    expect(
      container.querySelector(`[data-water-density-value="${waterId}"]`)?.textContent,
    ).toContain(`${freshwater.density.value} kg/m^3`);

    // Edit water level & current speed
    const elevInput = container.querySelector<HTMLInputElement>(
      '[data-water-field="surfaceElevationM"]',
    );
    const speedInput = container.querySelector<HTMLInputElement>(
      '[data-water-field="currentSpeedMps"]',
    );
    act(() => {
      setInputValue(elevInput!, "1.25");
      setInputValue(speedInput!, "0.6");
    });
    expect(controller.state.waterBodies[0]!.surfaceElevationM.value).toBe(1.25);
    expect(controller.state.waterBodies[0]!.surfaceElevationM.badge).toBe("declared");
    expect(controller.state.waterBodies[0]!.current.speedMps).toBe(0.6);
    expect(container.querySelector('[data-water-current-notice="1"]')?.textContent).toContain(
      WATER_CURRENT_MODEL_BOUNDARY_NOTICE,
    );

    // Toggle visual-only waves ON -> non-dismissible FL-04a notice + wave parameter controls
    const waveToggle = container.querySelector<HTMLButtonElement>(
      '[data-water-ctl="toggle-visual-waves"]',
    );
    act(() => {
      waveToggle?.click();
    });
    const waveNotice = container.querySelector('[data-water-wave-notice="1"]');
    expect(waveNotice).not.toBeNull();
    expect(waveNotice?.getAttribute("data-dismissible")).toBe("false");
    expect(waveNotice?.textContent).toContain(VISUAL_WAVES_HONESTY_NOTICE);

    const ampInput = container.querySelector<HTMLInputElement>(
      '[data-water-field="waveAmplitudeM"]',
    );
    act(() => {
      setInputValue(ampInput!, "0.09");
    });
    expect(controller.state.visualWaves.amplitudeM).toBe(0.09);

    // State 4 & 5: All mandatory fluid approximation labels and out-of-model disclosures present
    const panelText = panel?.textContent ?? "";
    expect(panelText).toContain(BUOYANCY_APPROX_LABEL);
    expect(panelText).toContain(WATER_DRAG_APPROX_LABEL);
    expect(panelText).toContain(ADDED_MASS_APPROX_LABEL);
    expect(panelText).toContain(VISUAL_WAVES_MODEL_LABEL);
    expect(panelText).toContain(WATER_OUT_OF_MODEL_HEADING);
    for (const item of WATER_OUT_OF_MODEL_ITEMS) {
      expect(panelText).toContain(item);
    }

    const disclosureCheck = validateWaterConfigVerdictDisclosure(panelText, controller.state);
    expect(disclosureCheck).toEqual({
      valid: true,
      missingLabels: [],
      missingOutOfModelItems: [],
      missingNonNaturalNotice: false,
      headingPresent: true,
    });

    // Click density ValueBadge -> opens V5 provenance popover with ITTC citation ref
    const densityRowBadge = container.querySelector<HTMLButtonElement>(
      '[data-water-metric="density"] .kin-value-badge',
    );
    act(() => {
      densityRowBadge?.click();
    });
    expect(onInspectBadge).toHaveBeenCalledTimes(1);
    const popover = container.querySelector('[data-water-evidence-popover="1"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("ITTC");

    // Undo / Redo buttons work from UI
    const undoBtn = container.querySelector<HTMLButtonElement>('[data-water-ctl="undo"]');
    const redoBtn = container.querySelector<HTMLButtonElement>('[data-water-ctl="redo"]');
    expect(undoBtn?.disabled).toBe(false);
    act(() => {
      undoBtn?.click();
    });
    expect(controller.state.visualWaves.amplitudeM).not.toBe(0.09);
    act(() => {
      redoBtn?.click();
    });
    expect(controller.state.visualWaves.amplitudeM).toBe(0.09);
  });

  it("opens SC-12 user-declared liquid confirmation on Mars and attaches FL-02c non-natural disclosures", () => {
    const freshwater = loadLiquidJson("freshwater");
    const marsController = new WaterConfigController({ planetId: "mars" });

    act(() => {
      root.render(<WaterConfigPanel controller={marsController} />);
    });

    // Clicking "+ 수역 추가" on Mars opens confirmation dialog instead of silently adding water
    const addBtn = container.querySelector<HTMLButtonElement>('[data-water-ctl="add-water"]');
    act(() => {
      addBtn?.click();
    });
    expect(marsController.state.waterBodies).toHaveLength(0);

    const confirmBox = container.querySelector('[data-water-override-confirm="1"]');
    expect(confirmBox).not.toBeNull();
    expect(confirmBox?.textContent).toContain(WATER_UNVERIFIED_TAG);
    expect(confirmBox?.textContent).toContain(NO_SURFACE_LIQUID_EVIDENCE_NOTICE);

    // Submitting a fabricated citation is blocked with error alert
    const refInput = container.querySelector<HTMLInputElement>(
      '[data-water-override-field="sourceRef"]',
    );
    const confirmBtn = container.querySelector<HTMLButtonElement>(
      '[data-water-ctl="confirm-override"]',
    );
    act(() => {
      setInputValue(refInput!, "NASA Fact Sheet accessed 2026-12-09");
    });
    act(() => {
      confirmBtn?.click();
    });
    expect(container.querySelector('[data-water-config-error="1"]')?.textContent).toContain("사칭");
    expect(marsController.state.waterBodies).toHaveLength(0);

    // Providing an honest user-declared ref succeeds and renders FL-02c notice + declared badge
    act(() => {
      setInputValue(refInput!, "화성 가상 수조 테스트를 위한 사용자 선언 물성");
    });
    act(() => {
      confirmBtn?.click();
    });

    expect(marsController.state.waterBodies).toHaveLength(1);
    expect(container.querySelector('[data-water-override-confirm="1"]')).toBeNull();

    const panelText = container.querySelector('[data-water-config-panel="1"]')?.textContent ?? "";
    expect(panelText).toContain(NO_SURFACE_LIQUID_EVIDENCE_NOTICE);
    expect(panelText).toContain(`${freshwater.density.value} kg/m^3`);

    const badgeBtn = container.querySelector<HTMLButtonElement>(
      '[data-water-metric="density"] .kin-value-badge',
    );
    expect(badgeBtn?.classList.contains("kin-value-badge--declared")).toBe(true);
    expect(badgeBtn?.textContent).toContain("사용자 선언");

    const check = validateWaterConfigVerdictDisclosure(panelText, marsController.state);
    expect(check.valid).toBe(true);
    expect(check.missingNonNaturalNotice).toBe(false);

    // Stripped verdict text missing non-natural notice fails validation
    const strippedCheck = validateWaterConfigVerdictDisclosure(
      `${BUOYANCY_APPROX_LABEL} ${WATER_DRAG_APPROX_LABEL} ${ADDED_MASS_APPROX_LABEL} ${WATER_OUT_OF_MODEL_HEADING} ${WATER_OUT_OF_MODEL_ITEMS.join(" ")}`,
      marsController.state,
    );
    expect(strippedCheck.valid).toBe(false);
    expect(strippedCheck.missingNonNaturalNotice).toBe(true);
  });

  it("keeps V5 ValueBadges clickable in readOnly mode while disabling mutation controls", () => {
    const onInspectBadge = vi.fn();
    const starter = createStarterWaterBodyConfig({
      id: "readonly_basin",
      planetId: "earth",
      liquidId: "seawater",
    });
    const controller = new WaterConfigController({
      planetId: "earth",
      initialWaterBodies: [starter],
    });

    act(() => {
      root.render(
        <WaterConfigPanel
          controller={controller}
          readOnly
          onInspectBadge={onInspectBadge}
        />,
      );
    });

    expect(
      container.querySelector<HTMLButtonElement>('[data-water-ctl="add-water"]')?.disabled,
    ).toBe(true);
    expect(
      container.querySelector<HTMLSelectElement>('[data-water-field="liquid"]')?.disabled,
    ).toBe(true);

    const badge = container.querySelector<HTMLButtonElement>(
      '[data-water-metric="density"] .kin-value-badge',
    );
    expect(badge).not.toBeNull();
    expect(badge?.disabled).toBe(false);
    act(() => {
      badge?.click();
    });
    expect(onInspectBadge).toHaveBeenCalledTimes(1);
  });

  it("contains zero hardcoded gravity or liquid density literals in WaterConfigPanel.tsx", () => {
    const src = readFileSync(
      join(STUDIO_DIR, "src", "water", "WaterConfigPanel.tsx"),
      "utf8",
    );
    expect(src).not.toMatch(/\b(9\.81|9\.80665|3\.72|3\.73|1\.62|998\.2|1025|1026)\b/);
    expect(src).not.toMatch(/\b1000\b/);
  });
});
