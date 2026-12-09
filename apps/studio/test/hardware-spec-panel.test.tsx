/**
 * SC-14 Hardware Specification & Export Panel tests (`HW-06a`, issue #360).
 *
 * Verifies:
 * 1. Mandatory front-page honesty banner (`SPEC_SHEET_BANNER`) and L3 `"실물 검증 없음"` across all states.
 * 2. BOM fulfillment summary, sourcing-required & unpriced lines, and ZERO fabricated prices
 *    (`computeHonestCostSummary` rejects unpriced numeric fabrication and never sums unpriced as 0).
 * 3. Power, voltage, connector pinout, thermal-unmodeled, and environmental `[확인 필요]` spec tables
 *    with V5 `ValueBadge` inspection popovers (and `Escape` dismissal).
 * 4. Structural hand-calc section (`L0`, `"수계산: FEA 필요"`, never `"안전하다"`).
 * 5. Closed-loop before/after mass verdict comparison (including `NOT_FOUND_IN_BUDGET` weak-evidence
 *    rendering and no double-counting note).
 * 6. Visual-mesh vs fabrication geometry warning (`"시각 메시: 제작 형상 아님"`) and combat-part
 *    permanent export lock notice (`combat-safety-line.md` #5) with zero bypass toggle and
 *    export payload filtering (`buildSafeExportPayload`).
 * 7. Missing-definition export blocking, error/empty states, and design-system token discipline.
 */

import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ALL_PRICED_ONLY_RULE,
  buildSafeExportPayload,
  COMBAT_EXPORT_LOCK_NOTICE,
  computeHonestCostSummary,
  ENVIRONMENTAL_UNVERIFIED_LABEL,
  HAND_CALC_EXCEEDS_LABEL,
  HAND_CALC_LABEL,
  HAND_CALC_WITHIN_LABEL,
  HardwareSpecPanel,
  NO_PRICE_LABEL,
  partitionExcludedParts,
  RIGID_CONTACT_SHOCK_NOTICE,
  SOURCING_REQUIRED_LABEL,
  SPEC_SHEET_BANNER,
  THERMAL_UNMODELED_LABEL,
  VERIFY_TAG,
  VISUAL_MESH_WARNING_LABEL,
  WEAK_EVIDENCE_NOT_FOUND_LABEL,
  type BomPartLineView,
  type ExportActionPayload,
  type HardwareEvidenceInspection,
  type HardwareSpecSheetView,
} from "../src/hardware/HardwareSpecPanel.tsx";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function makeSampleSpec(overrides: Partial<HardwareSpecSheetView> = {}): HardwareSpecSheetView {
  return {
    schemaVersion: "1.0.0",
    projectHash: "ab12cd34ef567890",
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
          partId: "chassis-beam",
          partName: "알루미늄 프레임 빔",
          category: "structure",
          quantity: 2,
          materialId: "al-6061-t6",
          unitDryMassKg: 0.45,
          totalDryMassKg: 0.9,
          inShippedLibrary: true,
          catalogDiffers: false,
          weakestBadge: "cite",
          sourceRef: "data/materials/al-6061-t6.json",
          costBadge: "cite",
          unitCost: 14.5,
          extendedCost: 29.0,
          currency: "USD",
          costSourceRef: "vendor-catalog-2026-11-01",
          statusTags: ["인용"],
        },
        {
          lineId: "BOM-002",
          partId: "drive-motor-24v",
          partName: "기어드 구동 모터 24V",
          category: "actuator",
          quantity: 2,
          materialId: "steel-4140",
          unitDryMassKg: 0.85,
          totalDryMassKg: 1.7,
          inShippedLibrary: true,
          catalogDiffers: false,
          weakestBadge: "cite",
          sourceRef: "motor-datasheet-rev3",
          costBadge: "unpriced",
          unitCost: null,
          extendedCost: null,
          currency: null,
          statusTags: ["조달 필요"],
        },
        {
          lineId: "BOM-003",
          partId: "custom-mount-plate",
          partName: "사용자 선언 마운트 판",
          category: "structure",
          quantity: 1,
          materialId: "al-6061-t6",
          unitDryMassKg: 0.6,
          totalDryMassKg: 0.6,
          inShippedLibrary: false,
          catalogDiffers: false,
          weakestBadge: "declared",
          sourceRef: "user-declared-mass-2026-12",
          costBadge: "unpriced",
          unitCost: null,
          extendedCost: null,
          currency: null,
          statusTags: ["사용자 선언", "[확인 필요]"],
        },
        {
          lineId: "BOM-004",
          partId: "battery-pack-6s",
          partName: "배터리 팩 6S (변경 치수)",
          category: "power_supply",
          quantity: 1,
          materialId: null,
          unitDryMassKg: 1.2,
          totalDryMassKg: 1.2,
          inShippedLibrary: true,
          catalogDiffers: true,
          weakestBadge: "estimate",
          sourceRef: "battery-spec-estimate",
          costBadge: "estimate",
          unitCost: 65.0,
          extendedCost: 65.0,
          currency: "USD",
          costSourceRef: "internal-rough-estimate",
          statusTags: ["추정", "[확인 필요]"],
        },
      ],
      actuatorChecks: [
        {
          checkId: "CHK-01",
          actuatorLabel: "좌측 구동 모터",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 6.4,
          requiredBadge: "sim",
          safetyFactor: 1.5,
          safetyFactorBadge: "default",
          catalogCapacity: 12.0,
          catalogBadge: "cite",
          status: "met",
          sourceRef: "verdict-sample-p95 / motor-datasheet-rev3",
        },
        {
          checkId: "CHK-02",
          actuatorLabel: "우측 보조 구동기",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 18.0,
          requiredBadge: "sim",
          safetyFactor: 1.5,
          safetyFactorBadge: "default",
          catalogCapacity: 12.0,
          catalogBadge: "cite",
          status: "unmet",
          sourceRef: "verdict-sample-p95 / motor-datasheet-rev3",
        },
        {
          checkId: "CHK-03",
          actuatorLabel: "조향 서보(미지정)",
          metricLabel: "최대 토크",
          unit: "N·m",
          requiredValue: 4.2,
          requiredBadge: "sim",
          safetyFactor: 1.5,
          safetyFactorBadge: "default",
          catalogCapacity: null,
          catalogBadge: null,
          status: "sourcing_required",
          sourceRef: "verdict-sample-p95",
        },
      ],
      fastenerNote: "[추정] [확인 필요] 결합부 수량 기반 체결 하드웨어 목록이며 조립 질량에 이중 합산하지 않습니다.",
    },
    mass: {
      dryMassTotalKg: 4.4,
      materialDerivedMassKg: 2.6,
      declaredMassTotalKg: 1.8,
      propellantMassTotalKg: 0.0,
      wetMassTotalKg: 4.4,
      weakEvidenceMassKg: 1.8,
      weakEvidenceMassFraction: 1.8 / 4.4,
      unmodeledHardwareNote: "볼트·브래킷·배선·드라이버 보드 질량은 폐루프 순증분으로 별도 반영",
      weakestBadge: "declared",
      sourceRef: "kit.bom.extract_kit_bom",
    },
    powerThermal: {
      hasElectricalBuses: true,
      buses: [
        {
          busId: "BUS-MAIN-24V",
          batteryPartId: "battery-pack-6s",
          nominalVoltageV: 22.2,
          stallCurrentTotalA: 24.0,
          peakStallPowerW: 532.8,
          continuousCurrentTotalA: 8.5,
          continuousPowerW: 188.7,
          mainFuseRatingA: 30.0,
          harnessStallJouleLossW: 11.4,
          weakestBadge: "estimate",
          sourceRef: "kit.wiring.extract_wiring_harness",
          statusTags: ["추정", "[확인 필요]"],
        },
      ],
      totalPeakStallPowerW: 532.8,
      totalContinuousPowerW: 188.7,
      totalHarnessStallJouleLossW: 11.4,
      minBusVoltageV: 22.2,
      maxBusVoltageV: 22.2,
      maxRatedAmbientTempC: null,
      maxComponentSurfaceTempC: null,
      thermalDeratingModeled: false,
      wiringOk: true,
      wiringIssueCount: 1,
      wiringErrorCount: 0,
      weakestBadge: "estimate",
      notes: ["모터 드라이버 및 제어기 보드는 자리표시 노드이며 실물 선정 전 확인 필요"],
    },
    connectorPinouts: [
      {
        connectorId: "J1-BAT",
        family: "XT60",
        net: "power_main",
        matingKey: "XT60-2P",
        nodeId: "node-battery-1",
        positions: 2,
        continuousRatingA: 30.0,
        polarized: true,
        keyed: true,
        linkedFuseRatingA: 30.0,
        weakestBadge: "estimate",
        sourceRef: "kit.wiring.CONNECTOR_CATALOG",
        statusTags: ["추정", "[확인 필요]"],
        pins: [
          {
            pinNumber: 1,
            signalName: "+V_BUS",
            directionOrRole: "supply",
            nominalVoltageV: 22.2,
            maxCurrentA: 24.0,
            awg: 12,
            note: "메인 퓨즈 30A 경유",
          },
          {
            pinNumber: 2,
            signalName: "GND",
            directionOrRole: "return",
            nominalVoltageV: 0,
            maxCurrentA: 24.0,
            awg: 12,
            note: "공통 귀환선",
          },
        ],
      },
    ],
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
      sourceRef: "kit.spec_sheet._build_environmental_rating",
      statusTags: ["[확인 필요]"],
      notes: ["DesignSpec은 IP 등급·동작 온도·습도·진동 인증을 모델하지 않습니다."],
    },
    handCalcResults: [
      {
        resultId: "HC-01",
        jointId: "joint-front-left",
        memberKind: "bracket",
        materialLabel: "Al 6061-T6",
        peakStressMpa: 72.5,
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
        jointId: "joint-rear-mount",
        memberKind: "bolt",
        materialLabel: "ISO 898-1 Class 8.8",
        peakStressMpa: 360.0,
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
      sourceRef: "legacy-v0 roadster closed-loop reference (HW-04b format)",
      note: "동일 시드·탐색 예산 기준 비교이며 NOT_FOUND_IN_BUDGET은 불가능의 증명이 아닙니다.",
    },
    excludedParts: [
      {
        partId: "cosmetic-shell-glb",
        partName: "외장 장식 셸",
        exportPolicy: "visual_only",
        reason: "시각 전용 메시(.glb)는 파라메트릭 제작 형상이 아니므로 STEP·STL에서 제외됨",
        assetFile: "rover-shell.glb",
      },
      {
        partId: "combat-launcher-01",
        partName: "선언 에너지 발사기",
        exportPolicy: "game_only",
        reason: "대결 모드 안전선 5항: 발사기·투사체·장갑판은 실물 내보내기 영구 제외",
      },
      {
        partId: "combat-armor-plate-01",
        partName: "장갑판 모듈",
        exportPolicy: "game_only",
        reason: "대결 모드 안전선 5항: 장갑판은 BOM·CAD·사양서·키트에서 영구 제외",
      },
      {
        partId: "cold-gas-thruster-01",
        partName: "냉가스 추력기",
        exportPolicy: "high_risk_kit_excluded",
        reason: "K-04 고압가스 안전 기준에 따라 S5 소비자 키트 출하 제외(시뮬레이션 전용)",
      },
    ],
    citedProvenance: [
      {
        recordId: "PROV-01",
        subjectId: "al-6061-t6",
        fieldName: "yield_strength",
        value: 276,
        unit: "MPa",
        sourceRef: "ASM Material Data Sheet Al 6061-T6 (accessed 2026-11-01)",
        sourceLocator: "data/materials/al-6061-t6.json",
        sourceUrl: "https://asm.matweb.com/example",
        sourceLicense: "Public reference datasheet",
      },
    ],
    modelLimitations: [
      `${SPEC_SHEET_BANNER}.`,
      "구조 수계산은 L0 해석 근사이며 피로·좌굴·용접·응력집중을 포함하지 않습니다.",
      "열·환경(IP, 동작 온도, 습도, 진동)은 모델되지 않았습니다([확인 필요]).",
    ],
    nextPhysicalTests: [
      {
        testId: "TEST-MASS-01",
        category: "mass_geometry",
        title: "실물 조립체 건조 질량 및 외형 치수 계측",
        acceptanceCheck: "전자저울 실측 건조 질량과 BOM 합계 편차 기록 후 폐루프 반영",
        statusTags: [VERIFY_TAG],
      },
      {
        testId: "TEST-ELEC-01",
        category: "electrical_thermal",
        title: "전원 버스 정격·구속 전류 및 퓨즈·열화상 시험",
        acceptanceCheck: "정격 부하 연속 운전 시 배선 및 커넥터 온도 상승 측정",
        statusTags: [VERIFY_TAG],
      },
    ],
    ...overrides,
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

function renderPanel(ui: React.ReactElement): void {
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

describe("SC-14 pure pricing, exclusion, and export-policy guards", () => {
  it("sums only cite-backed quotes and rejects fabricated prices on unpriced BOM lines", () => {
    const parts: BomPartLineView[] = [
      {
        lineId: "L1",
        partId: "frame",
        partName: "프레임",
        category: "structure",
        quantity: 2,
        materialId: "al-6061-t6",
        unitDryMassKg: 0.5,
        totalDryMassKg: 1.0,
        inShippedLibrary: true,
        catalogDiffers: false,
        weakestBadge: "cite",
        sourceRef: "vendor-a",
        costBadge: "cite",
        unitCost: 20,
        extendedCost: 40,
        currency: "USD",
        statusTags: [],
      },
      {
        lineId: "L2",
        partId: "motor",
        partName: "모터",
        category: "actuator",
        quantity: 1,
        materialId: null,
        unitDryMassKg: 0.8,
        totalDryMassKg: 0.8,
        inShippedLibrary: true,
        catalogDiffers: false,
        weakestBadge: "cite",
        sourceRef: "datasheet",
        costBadge: "unpriced",
        unitCost: 99.99, // mistakenly supplied price on unpriced line MUST be rejected
        extendedCost: 99.99,
        currency: "USD",
        statusTags: [],
      },
      {
        lineId: "L3",
        partId: "custom-bracket",
        partName: "브래킷",
        category: "structure",
        quantity: 1,
        materialId: null,
        unitDryMassKg: 0.2,
        totalDryMassKg: 0.2,
        inShippedLibrary: false,
        catalogDiffers: false,
        weakestBadge: "estimate",
        sourceRef: "rough",
        costBadge: "estimate",
        unitCost: 15,
        extendedCost: 15,
        currency: "USD",
        statusTags: [],
      },
    ];

    const summary = computeHonestCostSummary(parts, "USD");
    expect(summary.citedSubtotal).toBe(40);
    expect(summary.citedLineCount).toBe(1);
    expect(summary.estimatedOrDeclaredLineCount).toBe(1);
    expect(summary.unpricedLineCount).toBe(1);
    expect(summary.allLinesCited).toBe(false);
    expect(summary.hasSourcingRequired).toBe(true);
    expect(summary.fabricatedPricesRejectedCount).toBe(1);

    // When zero lines are cited, citedSubtotal is null (never fabricated 0)
    const unpricedOnly = computeHonestCostSummary([parts[1]!], "USD");
    expect(unpricedOnly.citedSubtotal).toBeNull();
    expect(unpricedOnly.unpricedLineCount).toBe(1);
  });

  it("strips combat (game_only) and visual_only parts from safe export payloads", () => {
    const spec = makeSampleSpec();
    // Inject a combat part and visual part into bom parts to verify defense-in-depth stripping
    const specWithInjected: HardwareSpecSheetView = {
      ...spec,
      bomFulfillment: {
        ...spec.bomFulfillment,
        parts: [
          ...spec.bomFulfillment.parts,
          {
            ...spec.bomFulfillment.parts[0]!,
            lineId: "BOM-INJ-COMBAT",
            partId: "combat-launcher-01",
            partName: "선언 에너지 발사기",
          },
          {
            ...spec.bomFulfillment.parts[0]!,
            lineId: "BOM-INJ-VIS",
            partId: "cosmetic-shell-glb",
            partName: "외장 장식 셸",
          },
        ],
      },
    };

    const partitioned = partitionExcludedParts(specWithInjected.excludedParts);
    expect(partitioned.combatGameOnly.map((p) => p.partId)).toEqual([
      "combat-launcher-01",
      "combat-armor-plate-01",
    ]);
    expect(partitioned.visualOnly.map((p) => p.partId)).toEqual(["cosmetic-shell-glb"]);
    expect(partitioned.highRiskKit.map((p) => p.partId)).toEqual(["cold-gas-thruster-01"]);

    const payload = buildSafeExportPayload(specWithInjected, "spec_bundle_zip");
    expect(payload.frontPageBanner).toBe(SPEC_SHEET_BANNER);
    expect(payload.includedPartIds).not.toContain("combat-launcher-01");
    expect(payload.includedPartIds).not.toContain("combat-armor-plate-01");
    expect(payload.includedPartIds).not.toContain("cosmetic-shell-glb");
    expect(payload.excludedCombatPartIds).toEqual(["combat-launcher-01", "combat-armor-plate-01"]);
    expect(payload.excludedVisualMeshPartIds).toEqual(["cosmetic-shell-glb"]);
  });
});

describe("HardwareSpecPanel (SC-14) UI rendering and honesty invariants", () => {
  it("always renders mandatory front-page banner, L3 unverified badge, BOM fulfillment, and zero fabricated prices", () => {
    const spec = makeSampleSpec();
    renderPanel(<HardwareSpecPanel spec={spec} />);

    // Mandatory front-page banner and L3
    const banner = container.querySelector('[data-hw-banner="mandatory"]');
    expect(banner?.textContent).toContain(SPEC_SHEET_BANNER);
    expect(container.textContent).toContain("L3");
    expect(container.textContent).toContain("실물 검증 없음");

    // BOM fulfillment KPI & pricing honesty
    expect(container.textContent).toContain("2/4");
    expect(container.textContent).toContain(ALL_PRICED_ONLY_RULE);
    expect(container.textContent).toContain("USD 29.00"); // strictly cited line BOM-001 (not +65 estimate)

    // Unpriced lines show 가격 없음 + 조달 필요, never $0.00
    const unpricedCostCell = container.querySelector('[data-hw-bom-cost="BOM-002"]');
    expect(unpricedCostCell?.textContent).toContain(NO_PRICE_LABEL);
    expect(unpricedCostCell?.textContent).toContain(VERIFY_TAG);
    expect(unpricedCostCell?.textContent).not.toContain("0.00");

    const unpricedRow = container.querySelector('[data-hw-bom-line="BOM-002"]');
    expect(unpricedRow?.textContent).toContain(SOURCING_REQUIRED_LABEL);

    // Actuator fulfillment rows show 충족 / 미충족 / 조달 필요 with V5 badges
    const fulfillmentTable = container.querySelector('[data-hw-fulfillment-table="1"]');
    expect(fulfillmentTable?.textContent).toContain("충족");
    expect(fulfillmentTable?.textContent).toContain("미충족");
    expect(fulfillmentTable?.textContent).toContain(SOURCING_REQUIRED_LABEL);
  });

  it("shows 가격 없음 summary (never 0) when no BOM line has a cited quote", () => {
    const base = makeSampleSpec();
    const unpricedSpec: HardwareSpecSheetView = {
      ...base,
      bomFulfillment: {
        ...base.bomFulfillment,
        parts: base.bomFulfillment.parts.map((p) => ({
          ...p,
          costBadge: "unpriced" as const,
          unitCost: null,
          extendedCost: null,
          currency: null,
        })),
      },
    };
    renderPanel(<HardwareSpecPanel spec={unpricedSpec} />);

    const noPriceBadge = container.querySelector('[data-hw-no-price-summary="1"]');
    expect(noPriceBadge?.textContent).toContain(NO_PRICE_LABEL);
    expect(container.querySelector('[data-hw-stat="cost"]')?.textContent).not.toContain("USD 0");
  });

  it("renders power, voltage, connector pinouts, thermal-unmodeled, and environmental [확인 필요] spec tables with V5 badges", () => {
    const onInspect = vi.fn<(info: HardwareEvidenceInspection) => void>();
    renderPanel(<HardwareSpecPanel spec={makeSampleSpec()} onInspectEvidence={onInspect} />);

    // Open section 2 (power / connector / environment)
    const toggle = container.querySelector('[data-hw-section="power_env"] button');
    click(toggle);

    const powerTable = container.querySelector('[data-hw-power-table="1"]');
    expect(powerTable?.textContent).toContain("BUS-MAIN-24V");
    expect(powerTable?.textContent).toContain("22.20");
    expect(powerTable?.textContent).toContain("532.80");
    expect(powerTable?.textContent).toContain("30.0");
    expect(container.textContent).toContain(THERMAL_UNMODELED_LABEL);

    // Expand connector pinout
    const connExpandBtn = container.querySelector('[data-hw-connector-expand="J1-BAT"]');
    click(connExpandBtn);
    const pinsList = container.querySelector('[data-hw-connector-pins="J1-BAT"]');
    expect(pinsList?.textContent).toContain("+V_BUS");
    expect(pinsList?.textContent).toContain("GND");
    expect(pinsList?.textContent).toContain("AWG 12");

    // Environmental rating table defaults to 미검증 / 미지정 [확인 필요]
    const envTable = container.querySelector('[data-hw-env-table="1"]');
    expect(envTable?.textContent).toContain(ENVIRONMENTAL_UNVERIFIED_LABEL);
    expect(envTable?.textContent).toContain(`미지정 ${VERIFY_TAG}`);

    // Clicking a ValueBadge opens V5 provenance popover and Escape closes it
    const powerBadge = powerTable?.querySelector("button.kin-value-badge") ?? null;
    expect(powerBadge).not.toBeNull();
    expect(powerBadge?.hasAttribute("disabled")).toBe(false);
    click(powerBadge);

    expect(onInspect).toHaveBeenCalledTimes(1);
    const popover = container.querySelector('[data-hw-evidence-popover="1"]');
    expect(popover?.textContent).toContain("kit.wiring.extract_wiring_harness");

    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    expect(container.querySelector('[data-hw-evidence-popover="1"]')).toBeNull();
  });

  it("renders structural hand-calc section with L0 + '수계산: FEA 필요' and never says '안전하다'", () => {
    renderPanel(<HardwareSpecPanel spec={makeSampleSpec()} />);

    const toggle = container.querySelector('[data-hw-section="hand_calc"] button');
    click(toggle);

    const hcTable = container.querySelector('[data-hw-hand-calc-table="1"]');
    expect(container.textContent).toContain(HAND_CALC_LABEL);
    expect(hcTable?.textContent).toContain(HAND_CALC_WITHIN_LABEL);
    expect(hcTable?.textContent).toContain(HAND_CALC_EXCEEDS_LABEL);
    expect(hcTable?.textContent).toContain(RIGID_CONTACT_SHOCK_NOTICE);
    expect(hcTable?.textContent).not.toContain("안전하다");
  });

  it("renders closed-loop before/after comparison with weak-evidence notice on NOT_FOUND_IN_BUDGET", () => {
    renderPanel(<HardwareSpecPanel spec={makeSampleSpec()} />);

    const toggle = container.querySelector('[data-hw-section="closed_loop"] button');
    click(toggle);

    const beforeCard = container.querySelector('[data-hw-closed-loop-before="1"]');
    const afterCard = container.querySelector('[data-hw-closed-loop-after="1"]');

    expect(beforeCard?.textContent).toContain("1300.00 kg");
    expect(beforeCard?.textContent).toContain("p_success 15.2% [12.3, 18.6]");
    expect(afterCard?.textContent).toContain("1475.20 kg");
    expect(afterCard?.textContent).toContain("+175.20 kg");
    expect(afterCard?.textContent).toContain(WEAK_EVIDENCE_NOT_FOUND_LABEL);
    expect(container.textContent).toContain("약한 증거");
    expect(container.textContent).toContain("동일 시드: 42");
    expect(container.textContent).toContain("n = 500");
    expect(container.textContent).toContain("다시 더하지 않습니다");
  });

  it("renders visual-mesh warning and combat-part permanent export lock notice with zero bypass toggle", () => {
    const exported: ExportActionPayload[] = [];
    renderPanel(
      <HardwareSpecPanel
        spec={makeSampleSpec()}
        onExport={(payload) => exported.push(payload)}
      />,
    );

    // Top-level callouts are immediately visible even before opening section 5
    const combatLock = container.querySelector('[data-hw-combat-lock="1"]');
    expect(combatLock?.textContent).toContain(COMBAT_EXPORT_LOCK_NOTICE);
    expect(combatLock?.textContent).toContain("2건");

    const visualWarning = container.querySelector('[data-hw-visual-mesh-warning="1"]');
    expect(visualWarning?.textContent).toContain(VISUAL_MESH_WARNING_LABEL);
    expect(visualWarning?.textContent).toContain("1건");

    // No checkbox/toggle exists to bypass the combat export lock
    expect(container.querySelectorAll('input[type="checkbox"]').length).toBe(0);

    // Open section 5 for full exclusion list
    const toggle = container.querySelector('[data-hw-section="exclusions"] button');
    click(toggle);
    expect(container.querySelector('[data-hw-visual-exclusion-list="1"]')?.textContent).toContain(
      "rover-shell.glb",
    );
    expect(container.querySelector('[data-hw-combat-exclusion-list="1"]')?.textContent).toContain(
      "combat-launcher-01",
    );
    expect(container.querySelector('[data-hw-high-risk-exclusion-list="1"]')?.textContent).toContain(
      "cold-gas-thruster-01",
    );

    // Triggering export passes filtered payload excluding combat and visual-mesh parts
    click(container.querySelector('[data-hw-export="spec_bundle_zip"]'));
    expect(exported).toHaveLength(1);
    expect(exported[0]?.excludedCombatPartIds).toEqual([
      "combat-launcher-01",
      "combat-armor-plate-01",
    ]);
    expect(exported[0]?.excludedVisualMeshPartIds).toEqual(["cosmetic-shell-glb"]);
    expect(exported[0]?.frontPageBanner).toBe(SPEC_SHEET_BANNER);
  });

  it("blocks export via aria-disabled and opens reason alert when missing definitions exist", () => {
    const onExport = vi.fn();
    renderPanel(
      <HardwareSpecPanel
        spec={makeSampleSpec({ missingDefinitionIds: ["missing-part-99"] })}
        onExport={onExport}
      />,
    );

    const exportBtn = container.querySelector('[data-hw-export="spec_bundle_zip"]');
    expect(exportBtn?.getAttribute("aria-disabled")).toBe("true");
    click(exportBtn);

    expect(onExport).not.toHaveBeenCalled();
    const blockedAlert = container.querySelector('[data-hw-export-blocked="1"]');
    expect(blockedAlert?.textContent).toContain("missing-part-99");
  });

  it("preserves mandatory honesty banner and L3 badge in empty and error states", () => {
    const onRetry = vi.fn();
    renderPanel(
      <HardwareSpecPanel
        spec={null}
        error={{ code: "SPEC_ERR", message: "엔진 연결이 끊겼습니다." }}
        onRetry={onRetry}
      />,
    );
    expect(container.querySelector('[data-hw-banner="mandatory"]')?.textContent).toContain(
      SPEC_SHEET_BANNER,
    );
    expect(container.textContent).toContain("실물 검증 없음");
    expect(container.querySelector('[data-hw-error="1"]')?.textContent).toContain("SPEC_ERR");
    click(container.querySelector('[data-hw-error="1"] button'));
    expect(onRetry).toHaveBeenCalledTimes(1);

    renderPanel(<HardwareSpecPanel spec={null} />);
    expect(container.querySelector('[data-hw-state="empty"]')).not.toBeNull();
    expect(container.querySelector('[data-hw-banner="mandatory"]')?.textContent).toContain(
      SPEC_SHEET_BANNER,
    );
    expect(container.textContent).toContain("실물 검증 없음");
  });

  it("uses strictly @kinetra/ui tokens in CSS and includes design/briefs/sc-14.md", () => {
    const css = readFileSync(
      resolve(STUDIO_DIR, "src", "hardware", "hardware-spec.css"),
      "utf8",
    );
    // Strip comments before checking for raw colour literals
    const cssNoComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssNoComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(cssNoComments).not.toMatch(/\brgba?\s*\(/i);

    const brief = readFileSync(resolve(REPO_ROOT, "design", "briefs", "sc-14.md"), "utf8");
    expect(brief).toContain("SC-14");
    expect(brief).toContain(SPEC_SHEET_BANNER);
    expect(brief).toContain(NO_PRICE_LABEL);
    expect(brief).toContain(SOURCING_REQUIRED_LABEL);
    expect(brief).toContain(HAND_CALC_LABEL);
    expect(brief).toContain(VISUAL_MESH_WARNING_LABEL);
    expect(brief).toContain(COMBAT_EXPORT_LOCK_NOTICE);
  });
});
