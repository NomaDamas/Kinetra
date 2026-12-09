/**
 * SC-14 Interactive Hardware Tab & Controller tests (`HW-06b`, issue #361).
 *
 * Covers every DoD item in issue #361:
 * 1. Interactive sub-views (Overview integrating `HardwareSpecPanel`, BOM, Catalog Fulfillment,
 *    Mass Gap Closed-Loop, CAD/Drawing Export) with keyboard tab navigation and deterministic
 *    controller reducer transitions.
 * 2. Rendering state with sourcing-required / unpriced BOM lines (`조달 필요`, `가격 없음`,
 *    zero fabricated prices, filter chips, V5 ValueBadge inspection popover + Esc close).
 * 3. Rendering state where Mass Gap Closed-Loop loses a feasible case (`FEASIBLE_FOUND` ->
 *    `NOT_FOUND_IN_BUDGET` = `"예산 안에서 찾지 못했습니다(약한 증거)"`, never `"불가능"`,
 *    same seed/n_samples disclosed, no double-counting of declared/estimated mass).
 * 4. Catalog fulfillment check filtering + HW-01b substitution candidates with ZERO
 *    auto-substitution + L0 hand-calc `"수계산: FEA 필요"` (never `"안전하다"`).
 * 5. CAD (STEP/STL), 2D Drawings (ISO 2768), BOM CSV, and MD+ZIP Spec Bundle export triggers
 *    with permanent combat-part (`game_only`) lock, visual-only (`.glb`) exclusion, zero bypass
 *    toggles, missing-definition blocking, error preservation, and receipt display.
 * 6. L3 `"실물 검증 없음"` and mandatory front-page honesty banner visible across every sub-view
 *    as well as empty and error states, plus token-only CSS discipline.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_PRICED_ONLY_RULE,
  CATALOG_MISMATCH_LABEL,
  COMBAT_EXPORT_LOCK_NOTICE,
  ENVIRONMENTAL_UNVERIFIED_LABEL,
  HAND_CALC_EXCEEDS_LABEL,
  HAND_CALC_LABEL,
  HAND_CALC_WITHIN_LABEL,
  NO_PRICE_LABEL,
  SOURCING_REQUIRED_LABEL,
  SPEC_SHEET_BANNER,
  VERIFY_TAG,
  VISUAL_MESH_WARNING_LABEL,
  WEAK_EVIDENCE_NOT_FOUND_LABEL,
  type HardwareEvidenceInspection,
  type HardwareSpecSheetView,
} from "../src/hardware/HardwareSpecPanel.tsx";
import {
  buildHardwareTabExportRequest,
  createInitialHardwareTabState,
  filterBomLines,
  filterFulfillmentChecks,
  HardwareTab,
  hardwareTabReducer,
  MASS_GAP_DOUBLE_COUNT_GUARD_LABEL,
  NO_AUTO_SUBSTITUTION_NOTICE,
  summarizeClosedLoop,
  summarizeFulfillmentChecks,
  type HardwareExportReceipt,
  type HardwareTabExportRequest,
  type MassGapItemView,
  type SubstitutionCandidateView,
} from "../src/hardware/HardwareTab.tsx";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

function makeHardwareSpec(overrides: Partial<HardwareSpecSheetView> = {}): HardwareSpecSheetView {
  return {
    schemaVersion: "1.0.0",
    projectHash: "f1e2d3c4b5a69788",
    planet: "earth",
    bomFulfillment: {
      totalPartLines: 4,
      catalogMatchedPartLines: 2,
      catalogDiffPartLines: 1,
      customPartLines: 1,
      totalMaterialRows: 2,
      catalogMatchedMaterialRows: 2,
      currency: "USD",
      parts: [
        {
          lineId: "BOM-001",
          partId: "frame-rail-al",
          partName: "알루미늄 프레임 레일",
          category: "structure",
          quantity: 2,
          materialId: "al-6061-t6",
          unitDryMassKg: 0.5,
          totalDryMassKg: 1.0,
          inShippedLibrary: true,
          catalogDiffers: false,
          weakestBadge: "cite",
          sourceRef: "data/materials/al-6061-t6.json",
          costBadge: "cite",
          unitCost: 18.0,
          extendedCost: 36.0,
          currency: "USD",
          costSourceRef: "vendor-quote-2026-11",
          statusTags: ["인용"],
        },
        {
          lineId: "BOM-002",
          partId: "drive-motor-24v",
          partName: "구동 모터 24V (미견적)",
          category: "actuator",
          quantity: 2,
          materialId: "steel-4140",
          unitDryMassKg: 0.9,
          totalDryMassKg: 1.8,
          inShippedLibrary: true,
          catalogDiffers: false,
          weakestBadge: "cite",
          sourceRef: "motor-datasheet-rev4",
          costBadge: "unpriced",
          unitCost: null,
          extendedCost: null,
          currency: null,
          statusTags: ["조달 필요"],
        },
        {
          lineId: "BOM-003",
          partId: "custom-suspension-arm",
          partName: "사용자 선언 현가 암",
          category: "structure",
          quantity: 2,
          materialId: "al-6061-t6",
          unitDryMassKg: 0.45,
          totalDryMassKg: 0.9,
          inShippedLibrary: false,
          catalogDiffers: false,
          weakestBadge: "declared",
          sourceRef: "user-declared-2026-12",
          costBadge: "unpriced",
          unitCost: null,
          extendedCost: null,
          currency: null,
          statusTags: ["사용자 선언", VERIFY_TAG],
        },
        {
          lineId: "BOM-004",
          partId: "battery-pack-modified",
          partName: "배터리 팩 6S (치수 변경)",
          category: "power_supply",
          quantity: 1,
          materialId: null,
          unitDryMassKg: 1.1,
          totalDryMassKg: 1.1,
          inShippedLibrary: true,
          catalogDiffers: true,
          weakestBadge: "estimate",
          sourceRef: "battery-rough-estimate",
          costBadge: "estimate",
          unitCost: 70.0,
          extendedCost: 70.0,
          currency: "USD",
          costSourceRef: "rough-estimate-note",
          statusTags: ["추정", VERIFY_TAG],
        },
      ],
      actuatorChecks: [
        {
          checkId: "CHK-01",
          actuatorLabel: "좌측 주행 모터",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 5.5,
          requiredBadge: "sim",
          safetyFactor: 1.25,
          safetyFactorBadge: "default",
          catalogCapacity: 11.0,
          catalogBadge: "cite",
          status: "met",
          sourceRef: "verdict-p95 / motor-datasheet-rev4",
        },
        {
          checkId: "CHK-02",
          actuatorLabel: "우측 등판 모터",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 16.0,
          requiredBadge: "sim",
          safetyFactor: 1.25,
          safetyFactorBadge: "default",
          catalogCapacity: 11.0,
          catalogBadge: "cite",
          status: "unmet",
          sourceRef: "verdict-p95 / motor-datasheet-rev4",
        },
        {
          checkId: "CHK-03",
          actuatorLabel: "조향 서보 (사용자 정의)",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 3.4,
          requiredBadge: "sim",
          safetyFactor: 1.25,
          safetyFactorBadge: "default",
          catalogCapacity: null,
          catalogBadge: null,
          status: "sourcing_required",
          sourceRef: "verdict-p95",
        },
      ],
    },
    mass: {
      dryMassTotalKg: 4.8,
      materialDerivedMassKg: 2.8,
      declaredMassTotalKg: 2.0,
      propellantMassTotalKg: 0.0,
      wetMassTotalKg: 4.8,
      weakEvidenceMassKg: 2.0,
      weakEvidenceMassFraction: 2.0 / 4.8,
      unmodeledHardwareNote: "체결·브래킷·배선·보드 질량은 폐루프 순증분으로 별도 반영",
      weakestBadge: "declared",
      sourceRef: "kit.bom.extract_kit_bom",
    },
    powerThermal: {
      hasElectricalBuses: true,
      buses: [
        {
          busId: "BUS-24V",
          batteryPartId: "battery-pack-modified",
          nominalVoltageV: 22.2,
          stallCurrentTotalA: 20.0,
          peakStallPowerW: 444.0,
          continuousCurrentTotalA: 7.5,
          continuousPowerW: 166.5,
          mainFuseRatingA: 25.0,
          harnessStallJouleLossW: 9.2,
          weakestBadge: "estimate",
          sourceRef: "kit.wiring.extract_wiring_harness",
          statusTags: ["추정", VERIFY_TAG],
        },
      ],
      totalPeakStallPowerW: 444.0,
      totalContinuousPowerW: 166.5,
      totalHarnessStallJouleLossW: 9.2,
      minBusVoltageV: 22.2,
      maxBusVoltageV: 22.2,
      maxRatedAmbientTempC: null,
      maxComponentSurfaceTempC: null,
      thermalDeratingModeled: false,
      wiringOk: true,
      wiringIssueCount: 0,
      wiringErrorCount: 0,
      weakestBadge: "estimate",
      notes: [],
    },
    connectorPinouts: [],
    environmental: {
      status: "unspecified",
      statusLabel: ENVIRONMENTAL_UNVERIFIED_LABEL,
      targetPlanet: "earth",
      ipRating: null,
      operatingTempMinC: null,
      operatingTempMaxC: null,
      storageTempMinC: null,
      storageTempMaxC: null,
      relativeHumidityLimitPct: null,
      vibrationStandard: null,
      badge: "default",
      sourceRef: "kit.spec_sheet",
      statusTags: [VERIFY_TAG],
      notes: [],
    },
    handCalcResults: [
      {
        resultId: "HC-01",
        jointId: "joint-front-chassis",
        memberKind: "bracket",
        materialLabel: "Al 6061-T6",
        peakStressMpa: 64.0,
        allowableStressMpa: 138.0,
        safetyFactor: 2.0,
        safetyFactorBadge: "default",
        loadBadge: "sim",
        outcome: "within_allowable",
        rigidContactShock: true,
        sourceRef: "statics.hand_calc.hand_calc_bracket",
      },
      {
        resultId: "HC-02",
        jointId: "joint-rear-bolt",
        memberKind: "bolt",
        materialLabel: "ISO 898-1 Class 8.8",
        peakStressMpa: 350.0,
        allowableStressMpa: 320.0,
        safetyFactor: 2.0,
        safetyFactorBadge: "default",
        loadBadge: "sim",
        outcome: "exceeds_allowable",
        rigidContactShock: false,
        sourceRef: "statics.hand_calc.hand_calc_bolt",
      },
    ],
    closedLoop: {
      beforeMassKg: 1300.0,
      afterMassKg: 1475.2,
      addedUnmodeledMassKg: 175.2,
      estimatedPortionOfAddedKg: 55.5,
      beforeVerdict: "FEASIBLE_FOUND",
      afterVerdict: "NOT_FOUND_IN_BUDGET",
      beforePSuccess: 0.152,
      beforeCiLow: 0.123,
      beforeCiHigh: 0.186,
      afterPSuccess: null,
      afterCiLow: null,
      afterCiHigh: null,
      seed: 42,
      nSamples: 500,
      badge: "sim",
      sourceRef: "closed-loop-verdict-hw04b",
      note: "동일 시드와 탐색 예산에서 재판정했으며 NOT_FOUND_IN_BUDGET은 약한 증거입니다.",
    },
    excludedParts: [
      {
        partId: "cosmetic-shell-glb",
        partName: "장식 외장 셸",
        exportPolicy: "visual_only",
        reason: "시각 전용 메시(.glb)는 제작 형상이 아니므로 STEP·STL·도면에서 제외",
        assetFile: "chassis-shell.glb",
      },
      {
        partId: "combat-launcher-01",
        partName: "선언 에너지 발사기",
        exportPolicy: "game_only",
        reason: "대결 모드 안전선 5항: 실물 내보내기 영구 제외",
      },
      {
        partId: "combat-armor-01",
        partName: "장갑판 모듈",
        exportPolicy: "game_only",
        reason: "대결 모드 안전선 5항: 실물 내보내기 영구 제외",
      },
      {
        partId: "cold-gas-thruster-01",
        partName: "냉가스 추력기",
        exportPolicy: "high_risk_kit_excluded",
        reason: "K-04 고압 안전 기준에 따라 S5 소비자 키트 제외",
      },
    ],
    citedProvenance: [
      {
        recordId: "PROV-01",
        subjectId: "al-6061-t6",
        fieldName: "yield_strength",
        value: 276,
        unit: "MPa",
        sourceRef: "ASM Al 6061-T6 Datasheet (accessed 2026-11-01)",
        sourceLocator: "data/materials/al-6061-t6.json",
        sourceUrl: "https://asm.matweb.com/example",
        sourceLicense: "Public datasheet",
      },
    ],
    modelLimitations: [`${SPEC_SHEET_BANNER}.`],
    nextPhysicalTests: [
      {
        testId: "TEST-MASS-01",
        category: "mass_geometry",
        title: "건조 질량 실측",
        acceptanceCheck: "저울 실측값과 BOM 편차 기록",
        statusTags: [VERIFY_TAG],
      },
    ],
    ...overrides,
  };
}

const SAMPLE_CANDIDATES: readonly SubstitutionCandidateView[] = [
  {
    candidateId: "CAND-01",
    forCheckId: "CHK-02",
    candidateName: "고토크 기어드 모터 24V-HD",
    catalogPartId: "motor-geared-24v-hd",
    meetsRequirement: true,
    massDeltaKg: 0.35,
    capacityValue: 22.0,
    capacityUnit: "N·m",
    badge: "cite",
    sourceRef: "catalog/motors/motor-geared-24v-hd.json",
  },
  {
    candidateId: "CAND-02",
    forCheckId: "CHK-02",
    candidateName: "경량 모터 24V-Lite",
    catalogPartId: "motor-24v-lite",
    meetsRequirement: false,
    massDeltaKg: -0.2,
    capacityValue: 8.5,
    capacityUnit: "N·m",
    badge: "cite",
    sourceRef: "catalog/motors/motor-24v-lite.json",
    whyRejected: "여유 계수 포함 요구 토크(20.0 N·m) 미만",
  },
];

const SAMPLE_MASS_GAP_ITEMS: readonly MassGapItemView[] = [
  {
    itemId: "GAP-01",
    category: "fastener",
    label: "ISO M6 볼트·너트·와셔 세트",
    addedMassKg: 42.5,
    badge: "estimate",
    sourceRef: "kit.drawings.fastener_schedule",
    note: "결합부 수량 기반 추정 [확인 필요]",
  },
  {
    itemId: "GAP-02",
    category: "wiring",
    label: "24V 메인 하네스·커넥터·퓨즈 홀더",
    addedMassKg: 77.2,
    badge: "cite",
    sourceRef: "kit.wiring.extract_wiring_harness",
    note: "AWG 12 구리 배선 및 XT60 커넥터",
  },
  {
    itemId: "GAP-03",
    category: "electronics",
    label: "모터 드라이버 및 제어기 보드",
    addedMassKg: 55.5,
    badge: "estimate",
    sourceRef: "hw04a.unmodeled_electronics_estimate",
    note: "실물 보드 선정 전 추정치 [확인 필요]",
  },
];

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

function renderTab(ui: React.ReactElement): void {
  act(() => {
    root.render(ui);
  });
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

describe("HardwareTab controller reducer & pure selectors (HW-06b)", () => {
  it("transitions cleanly across sub-views, filters, tolerance class, and export lifecycle", () => {
    let state = createInitialHardwareTabState("overview");
    expect(state.activeView).toBe("overview");
    expect(state.bomFilter).toBe("all");
    expect(state.toleranceClass).toBe("m");

    state = hardwareTabReducer(state, { type: "set_view", view: "bom" });
    expect(state.activeView).toBe("bom");

    state = hardwareTabReducer(state, { type: "set_bom_filter", filter: "sourcing_required" });
    expect(state.bomFilter).toBe("sourcing_required");

    state = hardwareTabReducer(state, { type: "set_fulfillment_filter", filter: "unmet" });
    expect(state.fulfillmentFilter).toBe("unmet");

    state = hardwareTabReducer(state, { type: "set_tolerance_class", toleranceClass: "f" });
    expect(state.toleranceClass).toBe("f");

    state = hardwareTabReducer(state, { type: "export_started" });
    expect(state.exportPhase).toBe("exporting");

    const receipt: HardwareExportReceipt = {
      format: "cad_step",
      completedAtLabel: "CAD STEP (.step) 내보내기",
      includedCount: 4,
      excludedCombatCount: 2,
      excludedVisualCount: 1,
      excludedHighRiskCount: 1,
      files: ["cad/frame-rail-al.step"],
    };
    state = hardwareTabReducer(state, { type: "export_succeeded", receipt });
    expect(state.exportPhase).toBe("succeeded");
    expect(state.lastExportReceipt?.includedCount).toBe(4);

    state = hardwareTabReducer(state, { type: "export_failed", message: "디스크 권한 오류" });
    expect(state.exportPhase).toBe("error");
    expect(state.exportErrorMessage).toBe("디스크 권한 오류");

    state = hardwareTabReducer(state, { type: "clear_export_feedback" });
    expect(state.exportPhase).toBe("idle");
    expect(state.exportErrorMessage).toBeNull();
  });

  it("filters BOM lines, summarizes fulfillment counts, and detects closed-loop feasible loss", () => {
    const spec = makeHardwareSpec();
    expect(filterBomLines(spec.bomFulfillment.parts, "sourcing_required").map((p) => p.lineId)).toEqual([
      "BOM-002",
      "BOM-003",
      "BOM-004",
    ]);
    expect(filterBomLines(spec.bomFulfillment.parts, "unpriced").map((p) => p.lineId)).toEqual([
      "BOM-002",
      "BOM-003",
    ]);
    expect(filterBomLines(spec.bomFulfillment.parts, "catalog_mismatch").map((p) => p.lineId)).toEqual([
      "BOM-003",
      "BOM-004",
    ]);
    expect(filterBomLines(spec.bomFulfillment.parts, "weak_evidence").map((p) => p.lineId)).toEqual([
      "BOM-003",
      "BOM-004",
    ]);

    const counts = summarizeFulfillmentChecks(spec.bomFulfillment.actuatorChecks);
    expect(counts).toEqual({ total: 3, met: 1, unmet: 1, sourcingRequired: 1 });
    expect(filterFulfillmentChecks(spec.bomFulfillment.actuatorChecks, "sourcing_required")).toHaveLength(1);

    const lost = summarizeClosedLoop(spec);
    expect(lost.available).toBe(true);
    expect(lost.lostFeasibleCase).toBe(true);
    expect(lost.keptFeasibleCase).toBe(false);
    expect(lost.weakEvidenceNotice).toBe(WEAK_EVIDENCE_NOT_FOUND_LABEL);

    const keptSpec = makeHardwareSpec({
      closedLoop: {
        ...spec.closedLoop!,
        afterVerdict: "FEASIBLE_FOUND",
        afterPSuccess: 0.118,
        afterCiLow: 0.091,
        afterCiHigh: 0.149,
      },
    });
    const kept = summarizeClosedLoop(keptSpec);
    expect(kept.keptFeasibleCase).toBe(true);
    expect(kept.lostFeasibleCase).toBe(false);
    expect(kept.weakEvidenceNotice).toBeNull();
  });

  it("strips combat (game_only) and visual_only parts from every CAD/Drawing/Spec export request", () => {
    const base = makeHardwareSpec();
    // Defense-in-depth: inject combat & visual IDs into BOM parts list to guarantee stripping
    const polluted: HardwareSpecSheetView = {
      ...base,
      bomFulfillment: {
        ...base.bomFulfillment,
        parts: [
          ...base.bomFulfillment.parts,
          {
            ...base.bomFulfillment.parts[0]!,
            lineId: "BOM-INJ-1",
            partId: "combat-launcher-01",
            partName: "선언 에너지 발사기",
          },
          {
            ...base.bomFulfillment.parts[0]!,
            lineId: "BOM-INJ-2",
            partId: "cosmetic-shell-glb",
            partName: "장식 외장 셸",
          },
        ],
      },
    };

    const stepReq = buildHardwareTabExportRequest(polluted, "cad_step");
    expect(stepReq.combatLockEnforced).toBe(true);
    expect(stepReq.visualMeshExcluded).toBe(true);
    expect(stepReq.frontPageBanner).toBe(SPEC_SHEET_BANNER);
    expect(stepReq.includedPartIds).not.toContain("combat-launcher-01");
    expect(stepReq.includedPartIds).not.toContain("combat-armor-01");
    expect(stepReq.includedPartIds).not.toContain("cosmetic-shell-glb");
    expect(stepReq.excludedCombatPartIds).toEqual(["combat-launcher-01", "combat-armor-01"]);
    expect(stepReq.excludedVisualMeshPartIds).toEqual(["cosmetic-shell-glb"]);

    const drawingReq = buildHardwareTabExportRequest(polluted, "drawings_svg_bundle", "f");
    expect(drawingReq.toleranceClass).toBe("f");
    expect(drawingReq.includedPartIds).not.toContain("combat-launcher-01");
  });
});

describe("HardwareTab interactive SC-14 UI (HW-06b DoD)", () => {
  it("integrates HardwareSpecPanel in overview, always displays L3 '실물 검증 없음' and mandatory banner", () => {
    const spec = makeHardwareSpec();
    renderTab(<HardwareTab spec={spec} />);

    // L3 unverified badge & mandatory front-page honesty banner
    expect(container.textContent).toContain("L3");
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.textContent).toContain(SPEC_SHEET_BANNER);

    // Embedded HardwareSpecPanel is rendered in default overview
    expect(container.querySelector('[data-hw-panel="sc-14"]')).not.toBeNull();

    // Header chips surface sourcing-required, closed-loop loss, and combat lock at a glance
    expect(container.querySelector('[data-hw-tab-header-sourcing="1"]')?.textContent).toContain(
      SOURCING_REQUIRED_LABEL,
    );
    expect(container.querySelector('[data-hw-tab-header-lost="1"]')?.textContent).toContain(
      "약한 증거",
    );
    expect(container.querySelector('[data-hw-tab-header-combat-lock="1"]')?.textContent).toContain(
      "2건",
    );
  });

  it("renders BOM sub-view with sourcing-required lines, zero fabricated prices, filters, and V5 badge popover", () => {
    const onInspect = vi.fn<(info: HardwareEvidenceInspection) => void>();
    renderTab(<HardwareTab spec={makeHardwareSpec()} onInspectEvidence={onInspect} />);

    // Switch to BOM sub-view
    click(container.querySelector('[data-hw-tab-nav="bom"]'));
    expect(container.querySelector('[data-hw-tab-view="bom"]')).not.toBeNull();
    expect(container.querySelector('[data-hw-tab-banner="mandatory"]')?.textContent).toContain(
      SPEC_SHEET_BANNER,
    );
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.textContent).toContain(ALL_PRICED_ONLY_RULE);

    // Strictly cited subtotal only (USD 36.00 from BOM-001; estimate 70.00 excluded, unpriced never 0)
    const costSummaryEl = container.querySelector('[data-hw-tab-bom-cost-summary="1"]');
    expect(costSummaryEl?.textContent).toContain("USD 36.00");
    expect(costSummaryEl?.textContent).not.toContain("USD 106.00");

    // Unpriced / sourcing-required row BOM-002 shows 가격 없음 + 조달 필요 and NEVER 0.00
    const bom2Cost = container.querySelector('[data-hw-tab-bom-cost="BOM-002"]');
    expect(bom2Cost?.textContent).toContain(NO_PRICE_LABEL);
    expect(bom2Cost?.textContent).toContain(VERIFY_TAG);
    expect(bom2Cost?.textContent).not.toContain("0.00");
    const bom2Row = container.querySelector('[data-hw-tab-bom-row="BOM-002"]');
    expect(bom2Row?.textContent).toContain(SOURCING_REQUIRED_LABEL);

    // Filter to sourcing_required: excludes BOM-001 (in catalog & cited) and keeps BOM-002/003/004
    click(container.querySelector('[data-hw-bom-filter="sourcing_required"]'));
    expect(container.querySelector('[data-hw-tab-bom-row="BOM-001"]')).toBeNull();
    expect(container.querySelector('[data-hw-tab-bom-row="BOM-002"]')).not.toBeNull();
    expect(container.querySelector('[data-hw-tab-bom-row="BOM-003"]')).not.toBeNull();
    expect(container.querySelector('[data-hw-tab-bom-row="BOM-004"]')?.textContent).toContain(
      CATALOG_MISMATCH_LABEL,
    );

    // Clicking any ValueBadge opens V5 provenance popover; Escape dismisses it
    const badgeBtn = container.querySelector('[data-hw-tab-bom-row="BOM-003"] button.kin-value-badge');
    expect(badgeBtn?.hasAttribute("disabled")).toBe(false);
    click(badgeBtn);
    expect(onInspect).toHaveBeenCalledTimes(1);
    const popover = container.querySelector('[data-hw-tab-evidence-popover="1"]');
    expect(popover?.textContent).toContain("user-declared-2026-12");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[data-hw-tab-evidence-popover="1"]')).toBeNull();
  });

  it("shows 가격 없음 (never USD 0) in BOM sub-view when zero lines have cited prices", () => {
    const base = makeHardwareSpec();
    const allUnpriced = makeHardwareSpec({
      bomFulfillment: {
        ...base.bomFulfillment,
        parts: base.bomFulfillment.parts.map((line) => ({
          ...line,
          costBadge: "unpriced" as const,
          unitCost: null,
          extendedCost: null,
          currency: null,
        })),
      },
    });

    renderTab(<HardwareTab spec={allUnpriced} initialView="bom" />);
    expect(container.querySelector('[data-hw-tab-no-price="1"]')?.textContent).toContain(
      NO_PRICE_LABEL,
    );
    expect(container.querySelector('[data-hw-tab-bom-cost-summary="1"]')?.textContent).not.toContain(
      "USD 0",
    );
  });

  it("renders Mass Gap Closed-Loop sub-view when a feasible case is lost (NOT_FOUND_IN_BUDGET weak evidence)", () => {
    renderTab(
      <HardwareTab
        spec={makeHardwareSpec()}
        massGapItems={SAMPLE_MASS_GAP_ITEMS}
        initialView="closed_loop"
      />,
    );

    expect(container.querySelector('[data-hw-tab-view="closed_loop"]')).not.toBeNull();
    expect(container.textContent).toContain("L3");
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.textContent).toContain(MASS_GAP_DOUBLE_COUNT_GUARD_LABEL);
    expect(container.textContent).toContain("다시 더하지 않습니다");

    // Prominent lost-feasible warning using honest weak-evidence phrasing (never "불가능")
    const lostCallout = container.querySelector('[data-hw-tab-closed-loop-lost="1"]');
    expect(lostCallout?.textContent).toContain("성공 사례 상실");
    expect(lostCallout?.textContent).toContain(WEAK_EVIDENCE_NOT_FOUND_LABEL);

    // Side-by-side before/after comparison
    const beforeCard = container.querySelector('[data-hw-tab-closed-loop-before="1"]');
    const afterCard = container.querySelector('[data-hw-tab-closed-loop-after="1"]');
    expect(beforeCard?.textContent).toContain("1300.00 kg");
    expect(beforeCard?.textContent).toContain("FEASIBLE_FOUND");
    expect(beforeCard?.textContent).toContain("p_success 15.2% [12.3, 18.6]");

    expect(afterCard?.textContent).toContain("1475.20 kg");
    expect(afterCard?.textContent).toContain("+175.20 kg");
    expect(afterCard?.textContent).toContain("NOT_FOUND_IN_BUDGET");
    expect(afterCard?.textContent).toContain(WEAK_EVIDENCE_NOT_FOUND_LABEL);

    expect(container.textContent).toContain("동일 시드: 42");
    expect(container.textContent).toContain("n = 500");

    // Unmodeled hardware mass breakdown table (HW-04a)
    const gapTable = container.querySelector('[data-hw-tab-mass-gap-table="1"]');
    expect(gapTable?.textContent).toContain("ISO M6 볼트·너트·와셔 세트");
    expect(gapTable?.textContent).toContain("+42.500");
    expect(gapTable?.textContent).toContain("모터 드라이버 및 제어기 보드");
  });

  it("renders Catalog Fulfillment sub-view with filters, substitution candidates (no auto-sub), and L0 FEA-needed hand-calc", () => {
    renderTab(
      <HardwareTab
        spec={makeHardwareSpec()}
        substitutionCandidates={SAMPLE_CANDIDATES}
        initialView="fulfillment"
      />,
    );

    const view = container.querySelector('[data-hw-tab-view="fulfillment"]');
    expect(view?.textContent).toContain("충족");
    expect(view?.textContent).toContain("미충족");
    expect(view?.textContent).toContain(SOURCING_REQUIRED_LABEL);
    expect(view?.textContent).toContain(NO_AUTO_SUBSTITUTION_NOTICE);
    expect(view?.textContent).toContain("고토크 기어드 모터 24V-HD");
    expect(view?.textContent).toContain("여유 계수 포함 요구 토크");

    // Structural hand-calc cross-reference: L0 + 수계산: FEA 필요, never "안전하다"
    const hcSummary = container.querySelector('[data-hw-tab-hand-calc-summary="1"]');
    expect(hcSummary?.textContent).toContain(HAND_CALC_LABEL);
    expect(hcSummary?.textContent).toContain(HAND_CALC_WITHIN_LABEL);
    expect(hcSummary?.textContent).toContain(HAND_CALC_EXCEEDS_LABEL);
    expect(hcSummary?.textContent).not.toContain("안전하다");

    // Filter to unmet only
    click(container.querySelector('[data-hw-fulfillment-filter="unmet"]'));
    expect(container.querySelector('[data-hw-tab-fulfillment-row="CHK-01"]')).toBeNull();
    expect(container.querySelector('[data-hw-tab-fulfillment-row="CHK-02"]')).not.toBeNull();
    expect(container.querySelector('[data-hw-tab-fulfillment-row="CHK-03"]')).toBeNull();
  });

  it("enforces combat-part permanent lock and visual-mesh exclusion across CAD/Drawing/Spec export triggers", async () => {
    const requests: HardwareTabExportRequest[] = [];
    const onExport = vi.fn((req: HardwareTabExportRequest) => {
      requests.push(req);
    });

    renderTab(<HardwareTab spec={makeHardwareSpec()} initialView="export" onExport={onExport} />);

    // Permanent combat lock & visual mesh warning visible; ZERO bypass checkboxes
    const combatLock = container.querySelector('[data-hw-tab-combat-lock="1"]');
    expect(combatLock?.textContent).toContain(COMBAT_EXPORT_LOCK_NOTICE);
    expect(combatLock?.textContent).toContain("combat-launcher-01");
    expect(combatLock?.textContent).toContain("combat-armor-01");
    expect(container.querySelector('[data-hw-tab-visual-lock="1"]')?.textContent).toContain(
      VISUAL_MESH_WARNING_LABEL,
    );
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);

    // Trigger STEP CAD export
    await act(async () => {
      (container.querySelector('[data-hw-tab-export="cad_step"]') as HTMLElement).click();
    });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.format).toBe("cad_step");
    expect(requests[0]?.combatLockEnforced).toBe(true);
    expect(requests[0]?.excludedCombatPartIds).toEqual(["combat-launcher-01", "combat-armor-01"]);
    expect(requests[0]?.excludedVisualMeshPartIds).toEqual(["cosmetic-shell-glb"]);
    expect(requests[0]?.includedPartIds).not.toContain("combat-launcher-01");

    const receiptEl = container.querySelector('[data-hw-tab-export-receipt="1"]');
    expect(receiptEl?.textContent).toContain("대결 부품 제외 2건");
    expect(receiptEl?.textContent).toContain("시각 메시 제외 1건");

    // Change ISO 2768 tolerance class to "f" and trigger 2D drawings export
    const select = container.querySelector('[data-hw-tolerance-select="1"]') as HTMLSelectElement;
    await act(async () => {
      select.value = "f";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      (
        container.querySelector('[data-hw-tab-export="drawings_svg_bundle"]') as HTMLElement
      ).click();
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.format).toBe("drawings_svg_bundle");
    expect(requests[1]?.toleranceClass).toBe("f");
  });

  it("blocks export when missing definitions exist and preserves L3/banner on empty and error states", async () => {
    const onExport = vi.fn();
    renderTab(
      <HardwareTab
        spec={makeHardwareSpec({ missingDefinitionIds: ["missing-bracket-7"] })}
        initialView="export"
        onExport={onExport}
      />,
    );

    const stepBtn = container.querySelector('[data-hw-tab-export="cad_step"]');
    expect(stepBtn?.getAttribute("aria-disabled")).toBe("true");
    await act(async () => {
      (stepBtn as HTMLElement).click();
    });
    expect(onExport).not.toHaveBeenCalled();
    expect(container.querySelector('[data-hw-tab-export-blocked="1"]')?.textContent).toContain(
      "missing-bracket-7",
    );

    // Empty state
    renderTab(<HardwareTab spec={null} />);
    expect(container.querySelector('[data-hw-tab-state="empty"]')).not.toBeNull();
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.textContent).toContain(SPEC_SHEET_BANNER);

    // Error state
    const onRetry = vi.fn();
    renderTab(
      <HardwareTab
        spec={null}
        error={{ code: "HW_SYNC_ERR", message: "엔진 사양 생성 실패" }}
        onRetry={onRetry}
      />,
    );
    expect(container.querySelector('[data-hw-tab-state="error"]')).not.toBeNull();
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.textContent).toContain(SPEC_SHEET_BANNER);
  });

  it("supports keyboard arrow navigation between sub-views and keeps token-only CSS", () => {
    renderTab(<HardwareTab spec={makeHardwareSpec()} />);
    const nav = container.querySelector('[role="tablist"]') as HTMLElement;
    expect(container.querySelector('[data-hw-active-view="overview"]')).not.toBeNull();

    act(() => {
      nav.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(container.querySelector('[data-hw-active-view="bom"]')).not.toBeNull();

    act(() => {
      nav.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(container.querySelector('[data-hw-active-view="export"]')).not.toBeNull();

    act(() => {
      nav.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(container.querySelector('[data-hw-active-view="overview"]')).not.toBeNull();

    // Token-only CSS verification (no raw hex or rgba colour literals)
    const css = readFileSync(resolve(STUDIO_DIR, "src", "hardware", "hardware-tab.css"), "utf8");
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssNoComments).not.toMatch(/\brgba?\s*\(/i);
  });
});
