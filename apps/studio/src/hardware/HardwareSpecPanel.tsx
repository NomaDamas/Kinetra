/**
 * SC-14 Hardware Specification & Export Panel (`HW-06a`, issue #360).
 *
 * Aligns with:
 * - `design/briefs/sc-14.md` (SC-14 screen brief & founder progressive-disclosure rules)
 * - `packages/engine/src/kinetra_engine/kit/spec_sheet.py` (`HardwareSpecSheet`, `SPEC_SHEET_BANNER`,
 *   `PowerThermalLimits`, `ConnectorPinoutRow`, `EnvironmentalRating`, `CatalogFulfillmentSummary`)
 * - `packages/engine/src/kinetra_engine/kit/bom.py` (`KitBom`, `NO_PRICE_LABEL`,
 *   `SOURCING_REQUIRED_LABEL`, `ALL_PRICED_ONLY_RULE`)
 * - `packages/engine/src/kinetra_engine/statics/hand_calc.py` (`HAND_CALC_LABEL`)
 * - `docs/process/combat-safety-line.md` (Section 1.5, Section 2.2 #5, Section 3)
 *
 * Honesty invariants:
 * - Mandatory front-page banner (`SPEC_SHEET_BANNER`) and L3 `EvidenceLevel` are always visible
 *   and cannot be dismissed.
 * - Zero fabricated prices: only `cite`-backed quotes are summed into the confirmed subtotal;
 *   unpriced lines render `가격 없음` + `조달 필요` + `[확인 필요]` and are NEVER treated as 0.
 * - Visual-only meshes (`export_policy: "visual_only"`, e.g. imported `.glb`) display
 *   `"시각 메시: 제작 형상 아님"` and are excluded from CAD/STEP/STL/fabrication export.
 * - Combat parts (`export_policy: "game_only"`, launcher / projectile / armor) display the
 *   verbatim safety-line exclusion notice and are permanently locked out of BOM, STEP/STL,
 *   hardware spec sheet, and kit export — with NO override toggle or bypass path.
 * - Hand-calculation checks carry L0 + `"수계산: FEA 필요"` and NEVER claim `"안전하다"`.
 * - Closed-loop mass verdict shows unmodeled-hardware net delta side-by-side without double-counting
 *   declared/estimated part mass, and marks `NOT_FOUND_IN_BUDGET` as `"약한 증거"`.
 * - Styling uses strictly `@kinetra/ui/tokens.css` variables via `hardware-spec.css`.
 * - Zero hardcoded planet gravity or liquid density literals.
 */

import type { Badge } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge, type L2Verdict } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import "./hardware-spec.css";

// ---------------------------------------------------------------------------
// Authoritative labels synced with engine `kit/spec_sheet.py`, `bom.py`,
// `statics/hand_calc.py`, and `docs/process/combat-safety-line.md`
// ---------------------------------------------------------------------------

/** Mandatory front-page honesty banner (`kit/spec_sheet.py:SPEC_SHEET_BANNER`). */
export const SPEC_SHEET_BANNER =
  "실물 검증 없음. 제작 지침이 아닙니다. 수계산은 FEA가 필요합니다" as const;

/** Mandatory unverified kit label (`kit/bom.py:UNVERIFIED_KIT_LABEL`). */
export const UNVERIFIED_KIT_LABEL = "실물 검증 없음 · 제작 지침이 아닙니다" as const;

/** BOM unpriced & sourcing labels (`kit/bom.py`). */
export const NO_PRICE_LABEL = "가격 없음" as const;
export const SOURCING_REQUIRED_LABEL = "조달 필요" as const;
export const CATALOG_MISMATCH_LABEL = "카탈로그와 다름" as const;
export const VERIFY_TAG = "[확인 필요]" as const;
export const ESTIMATE_TAG = "[추정]" as const;

/** V5 pricing integrity rule (`kit/bom.py:ALL_PRICED_ONLY_RULE`). */
export const ALL_PRICED_ONLY_RULE =
  "인용(cite) 출처가 확인된 단가만 확정 합계에 포함한다. 미견적 품목은 0원으로 처리하지 않는다." as const;

/** Structural hand-calc honest labels (`statics/hand_calc.py`). */
export const HAND_CALC_LABEL = "수계산: FEA 필요" as const;
export const HAND_CALC_WITHIN_LABEL = "허용 응력 이내(수계산; 안전 보증 아님, FEA 필요)" as const;
export const HAND_CALC_EXCEEDS_LABEL = "허용 응력 초과(수계산; FEA 필요)" as const;
export const RIGID_CONTACT_SHOCK_NOTICE = "강체 접촉 모델: 과대일 수 있음" as const;

/** Power/thermal and environmental honesty labels (`kit/spec_sheet.py`). */
export const ENVIRONMENTAL_UNVERIFIED_LABEL = "미검증 (실물 환경 시험 없음)" as const;
export const THERMAL_UNMODELED_LABEL = "열해석·접합부 온도 미모델" as const;

/** Visual-mesh vs fabrication geometry warning (`studio-plan.md` 15.4). */
export const VISUAL_MESH_WARNING_LABEL = "시각 메시: 제작 형상 아님" as const;
export const VISUAL_MESH_EXCLUSION_DETAIL =
  "가져온 시각 전용 메시(.glb 등)는 물리 계산과 제작 형상(STEP·STL·도면)에 포함되지 않으며 내보내기에서 자동 제외됩니다." as const;

/** Combat safety-line export lock notice (`docs/process/combat-safety-line.md` 2.2절 5번 원문). */
export const COMBAT_EXPORT_LOCK_NOTICE =
  "대결 부품(발사기, 투사체, 장갑판)은 BOM, STEP·STL, 하드웨어 사양서, 키트로 내보내지 않습니다. 사양서에는 이 부품을 뺀 플랫폼만 들어갑니다." as const;

/** Closed-loop weak-evidence label (`design-system.md` 9절 / `studio-plan.md` 15.4절). */
export const WEAK_EVIDENCE_NOT_FOUND_LABEL = "예산 안에서 찾지 못했습니다(약한 증거)" as const;
export const CLOSED_LOOP_NO_DOUBLE_COUNT_NOTE =
  "이미 판정에 포함된 사용자 선언·추정 질량은 비율로만 보고하며 다시 더하지 않습니다. 부품으로 모델되지 않은 하드웨어(체결·브래킷·배선)의 순증분만 더해 재판정합니다." as const;

// ---------------------------------------------------------------------------
// TypeScript contracts mirroring `kit/spec_sheet.py` & `kit/bom.py`
// ---------------------------------------------------------------------------

export type ExportPolicy = "exportable" | "visual_only" | "game_only";

export type FulfillmentStatus = "met" | "unmet" | "sourcing_required";

export type CostLineBadge = "cite" | "estimate" | "declared" | "default" | "unpriced";

export type HandCalcOutcome = "within_allowable" | "exceeds_allowable";

export type EnvironmentalStatus = "unspecified" | "declared_unverified";

export type HardwareSectionId =
  | "bom"
  | "power_env"
  | "hand_calc"
  | "closed_loop"
  | "exclusions"
  | "provenance_tests";

export interface HardwareEvidenceInspection {
  readonly label: string;
  readonly valueText: string;
  readonly badge: Badge;
  readonly sourceRef: string;
  readonly sourcePath?: string;
  readonly sourceLocator?: string | null;
  readonly sourceUrl?: string | null;
  readonly sourceLicense?: string | null;
}

export interface BomPartLineView {
  readonly lineId: string;
  readonly partId: string;
  readonly partName: string;
  readonly category: string;
  readonly quantity: number;
  readonly materialId: string | null;
  readonly unitDryMassKg: number;
  readonly totalDryMassKg: number;
  readonly inShippedLibrary: boolean;
  readonly catalogDiffers: boolean;
  readonly weakestBadge: Badge;
  readonly sourceRef: string;
  readonly costBadge: CostLineBadge;
  /** Must be `null` whenever unpriced (never fabricated as 0). */
  readonly unitCost: number | null;
  /** Must be `null` whenever unpriced (never fabricated as 0). */
  readonly extendedCost: number | null;
  readonly currency: string | null;
  readonly costSourceRef?: string | null;
  readonly statusTags: readonly string[];
}

export interface CatalogFulfillmentCheckRow {
  readonly checkId: string;
  readonly actuatorLabel: string;
  readonly metricLabel: string;
  readonly unit: string;
  readonly requiredValue: number;
  readonly requiredBadge: Badge;
  readonly safetyFactor: number;
  readonly safetyFactorBadge: Badge;
  readonly catalogCapacity: number | null;
  readonly catalogBadge: Badge | null;
  readonly status: FulfillmentStatus;
  readonly sourceRef: string;
}

export interface BomFulfillmentView {
  readonly totalPartLines: number;
  readonly catalogMatchedPartLines: number;
  readonly catalogDiffPartLines: number;
  readonly customPartLines: number;
  readonly totalMaterialRows: number;
  readonly catalogMatchedMaterialRows: number;
  readonly currency: string;
  readonly parts: readonly BomPartLineView[];
  readonly actuatorChecks: readonly CatalogFulfillmentCheckRow[];
  readonly fastenerNote?: string;
  readonly sensorNote?: string;
}

export interface MassSummaryView {
  readonly dryMassTotalKg: number;
  readonly materialDerivedMassKg: number;
  readonly declaredMassTotalKg: number;
  readonly propellantMassTotalKg: number;
  readonly wetMassTotalKg: number;
  readonly weakEvidenceMassKg: number;
  readonly weakEvidenceMassFraction: number;
  readonly unmodeledHardwareNote: string;
  readonly weakestBadge: Badge;
  readonly sourceRef: string;
}

export interface PowerBusView {
  readonly busId: string;
  readonly batteryPartId: string;
  readonly nominalVoltageV: number;
  readonly stallCurrentTotalA: number;
  readonly peakStallPowerW: number;
  readonly continuousCurrentTotalA: number | null;
  readonly continuousPowerW: number | null;
  readonly mainFuseRatingA: number | null;
  readonly harnessStallJouleLossW: number;
  readonly weakestBadge: Badge;
  readonly sourceRef: string;
  readonly statusTags: readonly string[];
}

export interface PowerThermalView {
  readonly hasElectricalBuses: boolean;
  readonly buses: readonly PowerBusView[];
  readonly totalPeakStallPowerW: number;
  readonly totalContinuousPowerW: number | null;
  readonly totalHarnessStallJouleLossW: number;
  readonly minBusVoltageV: number | null;
  readonly maxBusVoltageV: number | null;
  readonly maxRatedAmbientTempC: number | null;
  readonly maxComponentSurfaceTempC: number | null;
  readonly thermalDeratingModeled: boolean;
  readonly wiringOk: boolean;
  readonly wiringIssueCount: number;
  readonly wiringErrorCount: number;
  readonly weakestBadge: Badge;
  readonly notes: readonly string[];
}

export interface ConnectorPinView {
  readonly pinNumber: number;
  readonly signalName: string;
  readonly directionOrRole: string;
  readonly nominalVoltageV: number | null;
  readonly maxCurrentA: number | null;
  readonly awg: number | null;
  readonly note: string;
}

export interface ConnectorPinoutView {
  readonly connectorId: string;
  readonly family: string;
  readonly net: string;
  readonly matingKey: string;
  readonly nodeId: string;
  readonly positions: number;
  readonly continuousRatingA: number;
  readonly polarized: boolean;
  readonly keyed: boolean;
  readonly linkedFuseRatingA: number | null;
  readonly pins: readonly ConnectorPinView[];
  readonly weakestBadge: Badge;
  readonly sourceRef: string;
  readonly statusTags: readonly string[];
}

export interface EnvironmentalRatingView {
  readonly status: EnvironmentalStatus;
  readonly statusLabel: string;
  readonly targetPlanet: string;
  readonly ipRating: string | null;
  readonly operatingTempMinC: number | null;
  readonly operatingTempMaxC: number | null;
  readonly storageTempMinC: number | null;
  readonly storageTempMaxC: number | null;
  readonly relativeHumidityLimitPct: number | null;
  readonly vibrationStandard: string | null;
  readonly badge: Badge;
  readonly sourceRef: string;
  readonly statusTags: readonly string[];
  readonly notes: readonly string[];
}

export interface HandCalcRowView {
  readonly resultId: string;
  readonly jointId: string;
  readonly memberKind: "bracket" | "plate" | "bolt";
  readonly materialLabel: string;
  readonly peakStressMpa: number;
  readonly allowableStressMpa: number;
  readonly safetyFactor: number;
  readonly safetyFactorBadge: Badge;
  readonly loadBadge: Badge;
  readonly outcome: HandCalcOutcome;
  readonly rigidContactShock: boolean;
  readonly sourceRef: string;
}

export interface ClosedLoopComparisonView {
  readonly beforeMassKg: number;
  readonly afterMassKg: number;
  readonly addedUnmodeledMassKg: number;
  readonly estimatedPortionOfAddedKg: number | null;
  readonly beforeVerdict: L2Verdict;
  readonly afterVerdict: L2Verdict;
  readonly beforePSuccess: number | null;
  readonly beforeCiLow: number | null;
  readonly beforeCiHigh: number | null;
  readonly afterPSuccess: number | null;
  readonly afterCiLow: number | null;
  readonly afterCiHigh: number | null;
  readonly seed: number | null;
  readonly nSamples: number | null;
  readonly badge: Badge;
  readonly sourceRef: string;
  readonly note?: string | null;
}

export interface ExcludedExportPartView {
  readonly partId: string;
  readonly partName: string;
  readonly exportPolicy: Exclude<ExportPolicy, "exportable"> | "high_risk_kit_excluded";
  readonly reason: string;
  readonly assetFile?: string | null;
}

export interface CitedProvenanceView {
  readonly recordId: string;
  readonly subjectId: string;
  readonly fieldName: string;
  readonly value: number;
  readonly unit: string;
  readonly sourceRef: string;
  readonly sourceLocator?: string | null;
  readonly sourceUrl?: string | null;
  readonly sourceLicense?: string | null;
}

export interface PhysicalTestItemView {
  readonly testId: string;
  readonly category: string;
  readonly title: string;
  readonly acceptanceCheck: string;
  readonly statusTags: readonly string[];
}

export interface HardwareSpecSheetView {
  readonly schemaVersion: string;
  readonly projectHash: string;
  readonly planet: string;
  readonly frontPageBanner?: string;
  readonly bomFulfillment: BomFulfillmentView;
  readonly mass: MassSummaryView;
  readonly powerThermal: PowerThermalView;
  readonly connectorPinouts: readonly ConnectorPinoutView[];
  readonly environmental: EnvironmentalRatingView;
  readonly handCalcResults: readonly HandCalcRowView[];
  readonly closedLoop: ClosedLoopComparisonView | null;
  readonly excludedParts: readonly ExcludedExportPartView[];
  readonly citedProvenance: readonly CitedProvenanceView[];
  readonly modelLimitations: readonly string[];
  readonly nextPhysicalTests: readonly PhysicalTestItemView[];
  readonly missingDefinitionIds?: readonly string[];
}

export interface ExportActionPayload {
  readonly format: "spec_bundle_zip" | "bom_csv";
  readonly projectHash: string;
  readonly includedPartIds: readonly string[];
  readonly excludedCombatPartIds: readonly string[];
  readonly excludedVisualMeshPartIds: readonly string[];
  readonly excludedHighRiskPartIds: readonly string[];
  readonly frontPageBanner: string;
}

export interface HardwareSpecPanelProps {
  readonly spec: HardwareSpecSheetView | null;
  readonly error?: { readonly code: string; readonly message: string } | null;
  readonly compact?: boolean;
  /** When false, primary button downgrades to secondary so a parent TopBar keeps sole primary. */
  readonly ownsPrimaryAction?: boolean;
  readonly defaultOpenSection?: HardwareSectionId | null;
  readonly onExport?: (payload: ExportActionPayload) => void;
  readonly onRetry?: () => void;
  readonly onInspectEvidence?: (info: HardwareEvidenceInspection) => void;
}

// ---------------------------------------------------------------------------
// Pure pricing & export-policy derivation helpers (V1 / V5 / Safety Line)
// ---------------------------------------------------------------------------

export interface DerivedCostSummary {
  readonly currency: string;
  readonly totalLineCount: number;
  readonly citedLineCount: number;
  readonly estimatedOrDeclaredLineCount: number;
  readonly unpricedLineCount: number;
  /** Confirmed total summing strictly `cite`-backed lines; `null` when no line is cited. */
  readonly citedSubtotal: number | null;
  readonly allLinesCited: boolean;
  readonly hasSourcingRequired: boolean;
  readonly fabricatedPricesRejectedCount: number;
}

/**
 * Compute an honest cost summary from BOM lines:
 * - Only lines with `costBadge === "cite"` and a finite non-negative `extendedCost` enter `citedSubtotal`.
 * - Lines with `costBadge === "unpriced"` or null cost are counted as unpriced (`가격 없음 · 조달 필요`)
 *   and NEVER coerced to `0`.
 * - If a caller mistakenly supplies a non-null cost on an `"unpriced"` line, it is ignored (not summed)
 *   and recorded in `fabricatedPricesRejectedCount`.
 */
export function computeHonestCostSummary(
  parts: readonly BomPartLineView[],
  currency: string,
): DerivedCostSummary {
  let citedLineCount = 0;
  let estimatedOrDeclaredLineCount = 0;
  let unpricedLineCount = 0;
  let citedSum = 0;
  let fabricatedPricesRejectedCount = 0;

  for (const line of parts) {
    if (line.costBadge === "unpriced") {
      unpricedLineCount += 1;
      if (line.unitCost !== null || line.extendedCost !== null) {
        fabricatedPricesRejectedCount += 1;
      }
      continue;
    }

    const hasFiniteCost =
      line.extendedCost !== null &&
      Number.isFinite(line.extendedCost) &&
      line.extendedCost >= 0;

    if (!hasFiniteCost) {
      unpricedLineCount += 1;
      continue;
    }

    if (line.costBadge === "cite") {
      citedLineCount += 1;
      citedSum += line.extendedCost;
    } else {
      estimatedOrDeclaredLineCount += 1;
    }
  }

  return {
    currency,
    totalLineCount: parts.length,
    citedLineCount,
    estimatedOrDeclaredLineCount,
    unpricedLineCount,
    citedSubtotal: citedLineCount > 0 ? citedSum : null,
    allLinesCited: parts.length > 0 && citedLineCount === parts.length,
    hasSourcingRequired: unpricedLineCount > 0 || parts.some((p) => !p.inShippedLibrary || p.catalogDiffers),
    fabricatedPricesRejectedCount,
  };
}

export interface PartitionedExclusions {
  readonly visualOnly: readonly ExcludedExportPartView[];
  readonly combatGameOnly: readonly ExcludedExportPartView[];
  readonly highRiskKit: readonly ExcludedExportPartView[];
}

export function partitionExcludedParts(
  excludedParts: readonly ExcludedExportPartView[],
): PartitionedExclusions {
  const visualOnly: ExcludedExportPartView[] = [];
  const combatGameOnly: ExcludedExportPartView[] = [];
  const highRiskKit: ExcludedExportPartView[] = [];

  for (const item of excludedParts) {
    if (item.exportPolicy === "visual_only") {
      visualOnly.push(item);
    } else if (item.exportPolicy === "game_only") {
      combatGameOnly.push(item);
    } else {
      highRiskKit.push(item);
    }
  }

  return { visualOnly, combatGameOnly, highRiskKit };
}

/** Build the safe export payload: `game_only` and `visual_only` parts are ALWAYS stripped. */
export function buildSafeExportPayload(
  spec: HardwareSpecSheetView,
  format: ExportActionPayload["format"],
): ExportActionPayload {
  const partitioned = partitionExcludedParts(spec.excludedParts);
  const blockedIds = new Set<string>([
    ...partitioned.combatGameOnly.map((p) => p.partId),
    ...partitioned.visualOnly.map((p) => p.partId),
  ]);

  const includedPartIds = spec.bomFulfillment.parts
    .map((p) => p.partId)
    .filter((id) => !blockedIds.has(id));

  return {
    format,
    projectHash: spec.projectHash,
    includedPartIds,
    excludedCombatPartIds: partitioned.combatGameOnly.map((p) => p.partId),
    excludedVisualMeshPartIds: partitioned.visualOnly.map((p) => p.partId),
    excludedHighRiskPartIds: partitioned.highRiskKit.map((p) => p.partId),
    frontPageBanner: SPEC_SHEET_BANNER,
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatFixed(value: number | null, digits: number, fallback = `미지정 ${VERIFY_TAG}`): string {
  if (value === null || !Number.isFinite(value)) return fallback;
  return value.toFixed(digits);
}

function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return "–";
  return `${(fraction * 100).toFixed(1)}%`;
}

function formatMoney(amount: number, currency: string): string {
  const rounded = amount.toFixed(2);
  return `${currency} ${rounded}`;
}

function fulfillmentStatusLabel(status: FulfillmentStatus): { readonly glyph: string; readonly label: string } {
  switch (status) {
    case "met":
      return { glyph: "●", label: "충족" };
    case "unmet":
      return { glyph: "■", label: "미충족" };
    case "sourcing_required":
      return { glyph: "○", label: SOURCING_REQUIRED_LABEL };
  }
}

function formatVerdictProbability(
  verdict: L2Verdict,
  pSuccess: number | null,
  ciLow: number | null,
  ciHigh: number | null,
): string {
  if (verdict === "FEASIBLE_FOUND" && pSuccess !== null) {
    const pct = (pSuccess * 100).toFixed(1);
    if (ciLow !== null && ciHigh !== null) {
      return `p_success ${pct}% [${(ciLow * 100).toFixed(1)}, ${(ciHigh * 100).toFixed(1)}]`;
    }
    return `p_success ${pct}%`;
  }
  if (verdict === "NOT_FOUND_IN_BUDGET") {
    return WEAK_EVIDENCE_NOT_FOUND_LABEL;
  }
  return "확률 미산출 · 필요조건 미충족";
}

// ---------------------------------------------------------------------------
// Main React component: HardwareSpecPanel (SC-14)
// ---------------------------------------------------------------------------

export function HardwareSpecPanel({
  spec,
  error = null,
  compact = false,
  ownsPrimaryAction = true,
  defaultOpenSection = "bom",
  onExport,
  onRetry,
  onInspectEvidence,
}: HardwareSpecPanelProps): ReactElement {
  const headingId = useId();
  const [openSection, setOpenSection] = useState<HardwareSectionId | null>(defaultOpenSection);
  const [expandedConnectorIds, setExpandedConnectorIds] = useState<ReadonlySet<string>>(() => new Set());
  const [inspectedEvidence, setInspectedEvidence] = useState<HardwareEvidenceInspection | null>(null);
  const [blockedPopoverOpen, setBlockedPopoverOpen] = useState(false);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        setInspectedEvidence(null);
        setBlockedPopoverOpen(false);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const costSummary = useMemo(
    () => (spec ? computeHonestCostSummary(spec.bomFulfillment.parts, spec.bomFulfillment.currency) : null),
    [spec],
  );

  const exclusions = useMemo(
    () => (spec ? partitionExcludedParts(spec.excludedParts) : null),
    [spec],
  );

  function handleInspect(info: HardwareEvidenceInspection): void {
    setInspectedEvidence(info);
    onInspectEvidence?.(info);
  }

  function toggleSection(sectionId: HardwareSectionId): void {
    setOpenSection((prev) => (prev === sectionId ? null : sectionId));
  }

  function toggleConnector(connectorId: string): void {
    setExpandedConnectorIds((prev) => {
      const next = new Set(prev);
      if (next.has(connectorId)) {
        next.delete(connectorId);
      } else {
        next.add(connectorId);
      }
      return next;
    });
  }

  // Error state (never hides mandatory honesty notice or L3)
  if (error) {
    return (
      <section
        className={`kin-hw-panel${compact ? " kin-hw-panel--compact" : ""}`}
        aria-labelledby={headingId}
        data-hw-panel="sc-14"
        data-hw-state="error"
      >
        <header className="kin-hw-panel__header">
          <div className="kin-hw-panel__title-group">
            <h2 id={headingId} className="kin-hw-panel__title">
              하드웨어 사양
            </h2>
            <EvidenceLevel level="L3" />
          </div>
        </header>
        <div className="kin-hw-banner" role="note" data-hw-banner="mandatory">
          <p className="kin-hw-banner__text">{SPEC_SHEET_BANNER}</p>
        </div>
        <div className="kin-hw-callout kin-hw-callout--danger" role="alert" data-hw-error="1">
          <p className="kin-hw-callout__title">사양서를 생성하지 못했습니다 ({error.code})</p>
          <p className="kin-hw-callout__body">
            {error.message} 설계 데이터는 그대로 보존되어 있습니다.
          </p>
          {onRetry ? (
            <div>
              <button type="button" className="kin-hw-btn" onClick={onRetry}>
                다시 시도
              </button>
            </div>
          ) : null}
        </div>
      </section>
    );
  }

  // Empty state (no assembled parts)
  if (!spec || spec.bomFulfillment.totalPartLines === 0) {
    return (
      <section
        className={`kin-hw-panel${compact ? " kin-hw-panel--compact" : ""}`}
        aria-labelledby={headingId}
        data-hw-panel="sc-14"
        data-hw-state="empty"
      >
        <header className="kin-hw-panel__header">
          <div className="kin-hw-panel__title-group">
            <h2 id={headingId} className="kin-hw-panel__title">
              하드웨어 사양
            </h2>
            <EvidenceLevel level="L3" />
          </div>
        </header>
        <div className="kin-hw-banner" role="note" data-hw-banner="mandatory">
          <p className="kin-hw-banner__text">{SPEC_SHEET_BANNER}</p>
        </div>
        <div className="kin-hw-callout" data-hw-empty="1">
          <p className="kin-hw-callout__title">내보낼 부품이 없습니다</p>
          <p className="kin-hw-callout__body">
            조립 모드에서 파라메트릭 부품을 배치하면 BOM, 카탈로그 충족도, 전력·환경 사양표, 수계산,
            질량 폐루프 비교가 자동으로 정리됩니다.
          </p>
        </div>
      </section>
    );
  }

  const missingDefs = spec.missingDefinitionIds ?? [];
  const exportBlocked = missingDefs.length > 0;
  const bannerText = SPEC_SHEET_BANNER;
  const visualExclusions = exclusions?.visualOnly ?? [];
  const combatExclusions = exclusions?.combatGameOnly ?? [];
  const highRiskExclusions = exclusions?.highRiskKit ?? [];
  const totalExcludedCount = spec.excludedParts.length;
  const handCalcExceedingCount = spec.handCalcResults.filter((r) => r.outcome === "exceeds_allowable").length;

  function triggerExport(format: ExportActionPayload["format"]): void {
    if (!spec) return;
    if (exportBlocked) {
      setBlockedPopoverOpen(true);
      return;
    }
    onExport?.(buildSafeExportPayload(spec, format));
  }

  return (
    <section
      className={`kin-hw-panel${compact ? " kin-hw-panel--compact" : ""}`}
      aria-labelledby={headingId}
      data-hw-panel="sc-14"
      data-hw-state="ready"
      data-project-hash={spec.projectHash}
    >
      {/* Header: Title + L3 EvidenceLevel + Export CTAs */}
      <header className="kin-hw-panel__header">
        <div className="kin-hw-panel__title-group">
          <h2 id={headingId} className="kin-hw-panel__title">
            하드웨어 사양
          </h2>
          <span className="kin-hw-panel__meta">
            {spec.planet} · #{spec.projectHash.slice(0, 8)}
          </span>
          <EvidenceLevel level="L3" />
        </div>

        <div className="kin-hw-panel__actions">
          <button
            type="button"
            className={`kin-hw-btn${ownsPrimaryAction ? " kin-hw-btn--primary" : ""}`}
            aria-disabled={exportBlocked ? "true" : undefined}
            data-hw-export="spec_bundle_zip"
            onClick={() => triggerExport("spec_bundle_zip")}
          >
            사양서 내보내기 (MD + ZIP)
          </button>
          <button
            type="button"
            className="kin-hw-btn"
            aria-disabled={exportBlocked ? "true" : undefined}
            data-hw-export="bom_csv"
            onClick={() => triggerExport("bom_csv")}
          >
            BOM CSV
          </button>
        </div>
      </header>

      {/* Mandatory non-dismissible front-page honesty banner (HW-05 / SC-14) */}
      <div className="kin-hw-banner" role="note" data-hw-banner="mandatory">
        <p className="kin-hw-banner__text">{bannerText}</p>
        <p className="kin-hw-banner__sub">{UNVERIFIED_KIT_LABEL}</p>
      </div>

      {/* Blocked export reason popover when missing definitions exist */}
      {exportBlocked && blockedPopoverOpen ? (
        <div className="kin-hw-callout kin-hw-callout--danger" role="alert" data-hw-export-blocked="1">
          <div className="kin-hw-popover__head">
            <p className="kin-hw-callout__title">
              정의 없는 부품 {missingDefs.length}건 때문에 내보내기가 막혀 있습니다
            </p>
            <button
              type="button"
              className="kin-hw-btn kin-hw-btn--ghost"
              onClick={() => setBlockedPopoverOpen(false)}
            >
              닫기
            </button>
          </div>
          <p className="kin-hw-callout__body">
            누락된 부품 정의({missingDefs.join(", ")})를 다시 연결하거나 제거해야 사양서를 내보낼 수 있습니다.
          </p>
        </div>
      ) : null}

      {/* Top-level combat-part export lock notice (always surfaced when combat parts exist) */}
      {combatExclusions.length > 0 ? (
        <div
          className="kin-hw-callout kin-hw-callout--danger"
          role="region"
          aria-label="대결 부품 내보내기 잠금 공지"
          data-hw-combat-lock="1"
        >
          <p className="kin-hw-callout__title">
            ⊘ 대결 부품 내보내기 잠금 · {combatExclusions.length}건 자동 제외 (우회 불가)
          </p>
          <p className="kin-hw-callout__body">{COMBAT_EXPORT_LOCK_NOTICE}</p>
        </div>
      ) : null}

      {/* Top-level visual-mesh vs fabrication geometry warning (always surfaced when visual meshes exist) */}
      {visualExclusions.length > 0 ? (
        <div
          className="kin-hw-callout kin-hw-callout--warning"
          role="region"
          aria-label="시각 메시 제작 형상 제외 경고"
          data-hw-visual-mesh-warning="1"
        >
          <p className="kin-hw-callout__title">
            ⚠ {VISUAL_MESH_WARNING_LABEL} · {visualExclusions.length}건 STEP·STL 제외
          </p>
          <p className="kin-hw-callout__body">{VISUAL_MESH_EXCLUSION_DETAIL}</p>
        </div>
      ) : null}

      {/* Summary KPI strip */}
      <div className="kin-hw-summary" data-hw-summary-strip="1">
        <div className="kin-hw-stat" data-hw-stat="fulfillment">
          <span className="kin-hw-stat__label">카탈로그 충족도</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {spec.bomFulfillment.catalogMatchedPartLines}/{spec.bomFulfillment.totalPartLines}
            </span>
            <span className="kin-hw-unit">줄 일치</span>
            {costSummary && costSummary.unpricedLineCount > 0 ? (
              <span className="kin-hw-tag kin-hw-tag--verify">
                {SOURCING_REQUIRED_LABEL} {costSummary.unpricedLineCount}건
              </span>
            ) : null}
          </div>
        </div>

        <div className="kin-hw-stat" data-hw-stat="mass">
          <span className="kin-hw-stat__label">건조 / 습윤 질량</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {formatFixed(spec.mass.dryMassTotalKg, 3)} / {formatFixed(spec.mass.wetMassTotalKg, 3)}
            </span>
            <span className="kin-hw-unit">kg</span>
            <ValueBadge
              kind={spec.mass.weakestBadge}
              aria-label={`질량 출처 배지: ${VALUE_BADGE_LABELS[spec.mass.weakestBadge]}`}
              onClick={() =>
                handleInspect({
                  label: "조립 건조/습윤 질량",
                  valueText: `${formatFixed(spec.mass.dryMassTotalKg, 3)} / ${formatFixed(spec.mass.wetMassTotalKg, 3)} kg`,
                  badge: spec.mass.weakestBadge,
                  sourceRef: spec.mass.sourceRef,
                  sourcePath: "mass.dry_mass_total_kg",
                })
              }
            />
          </div>
          <span className="kin-hw-stat__label">
            선언·추정 비중 {formatPercent(spec.mass.weakEvidenceMassFraction)} (
            {formatFixed(spec.mass.weakEvidenceMassKg, 3)} kg)
          </span>
        </div>

        <div className="kin-hw-stat" data-hw-stat="cost">
          <span className="kin-hw-stat__label">확정 인용가 합계</span>
          <div className="kin-hw-stat__value-row">
            {costSummary && costSummary.citedSubtotal !== null ? (
              <>
                <span className="kin-hw-mono">
                  {formatMoney(costSummary.citedSubtotal, costSummary.currency)}
                </span>
                <ValueBadge
                  kind="cite"
                  aria-label="확정 인용가 출처 확인"
                  onClick={() =>
                    handleInspect({
                      label: "확정 인용가 합계",
                      valueText: formatMoney(costSummary.citedSubtotal ?? 0, costSummary.currency),
                      badge: "cite",
                      sourceRef: ALL_PRICED_ONLY_RULE,
                      sourcePath: "bom.cost.cited_subtotal",
                    })
                  }
                />
              </>
            ) : (
              <span className="kin-hw-tag kin-hw-tag--verify" data-hw-no-price-summary="1">
                {NO_PRICE_LABEL} · {VERIFY_TAG}
              </span>
            )}
          </div>
          <span className="kin-hw-stat__label">
            인용 {costSummary?.citedLineCount ?? 0} / 미견적 {costSummary?.unpricedLineCount ?? 0}줄
          </span>
        </div>

        <div className="kin-hw-stat" data-hw-stat="power">
          <span className="kin-hw-stat__label">전력 버스 / 환경</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {spec.powerThermal.hasElectricalBuses
                ? `${formatFixed(spec.powerThermal.totalPeakStallPowerW, 1)} W`
                : "전기 버스 없음"}
            </span>
            <span className="kin-hw-tag kin-hw-tag--verify">환경 {spec.environmental.statusLabel}</span>
          </div>
        </div>
      </div>

      {/* V5 Evidence Provenance Popover (opened from any ValueBadge click; Esc closes) */}
      {inspectedEvidence ? (
        <aside className="kin-hw-popover" role="dialog" aria-label="V5 출처 및 근거 정보" data-hw-evidence-popover="1">
          <div className="kin-hw-popover__head">
            <strong>
              {inspectedEvidence.label} · {inspectedEvidence.valueText}
            </strong>
            <button
              type="button"
              className="kin-hw-btn kin-hw-btn--ghost"
              onClick={() => setInspectedEvidence(null)}
            >
              닫기
            </button>
          </div>
          <div className="kin-hw-tags">
            <span className="kin-hw-tag">배지: {VALUE_BADGE_LABELS[inspectedEvidence.badge]}</span>
            {inspectedEvidence.sourcePath ? (
              <span className="kin-hw-tag">경로: {inspectedEvidence.sourcePath}</span>
            ) : null}
            {inspectedEvidence.sourceLicense ? (
              <span className="kin-hw-tag">라이선스: {inspectedEvidence.sourceLicense}</span>
            ) : null}
          </div>
          <p className="kin-hw-callout__body">출처: {inspectedEvidence.sourceRef}</p>
          {inspectedEvidence.sourceLocator ? (
            <p className="kin-hw-callout__body">위치: {inspectedEvidence.sourceLocator}</p>
          ) : null}
          {inspectedEvidence.sourceUrl ? (
            <p className="kin-hw-callout__body">URL: {inspectedEvidence.sourceUrl}</p>
          ) : null}
        </aside>
      ) : null}

      {/* Section 1: BOM & Catalog Fulfillment */}
      <div className="kin-hw-section" data-hw-section="bom">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "bom"}
          onClick={() => toggleSection("bom")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "bom" ? "▾" : "▸"}</span>
            <span>1. BOM 및 카탈로그 충족도</span>
          </span>
          <span className="kin-hw-section__summary">
            총 {spec.bomFulfillment.totalPartLines}줄 · 카탈로그 일치{" "}
            {spec.bomFulfillment.catalogMatchedPartLines}/{spec.bomFulfillment.totalPartLines} · 미견적{" "}
            {costSummary?.unpricedLineCount ?? 0}건
          </span>
        </button>

        {openSection === "bom" ? (
          <div className="kin-hw-section__body">
            <p className="kin-hw-callout__body">{ALL_PRICED_ONLY_RULE}</p>

            <div className="kin-hw-table-wrap">
              <table className="kin-hw-table" aria-label="BOM 부품 목록" data-hw-bom-table="1">
                <thead>
                  <tr>
                    <th scope="col">품목</th>
                    <th scope="col">수량</th>
                    <th scope="col">재료</th>
                    <th scope="col">총 질량 [kg]</th>
                    <th scope="col">배지</th>
                    <th scope="col">단가 / 소계</th>
                    <th scope="col">조달·상태</th>
                  </tr>
                </thead>
                <tbody>
                  {spec.bomFulfillment.parts.map((line) => {
                    const pricedBadge: Exclude<CostLineBadge, "unpriced"> | null =
                      line.costBadge === "unpriced" || line.extendedCost === null ? null : line.costBadge;
                    const isUnpriced = pricedBadge === null || line.extendedCost === null;
                    return (
                      <tr key={line.lineId} data-hw-bom-line={line.lineId}>
                        <td>
                          <div>{line.partName}</div>
                          <div className="kin-hw-panel__meta">
                            {line.partId} · {line.category}
                          </div>
                        </td>
                        <td className="kin-hw-num">{line.quantity}</td>
                        <td>{line.materialId ?? "–"}</td>
                        <td className="kin-hw-num">{formatFixed(line.totalDryMassKg, 4)}</td>
                        <td>
                          <ValueBadge
                            kind={line.weakestBadge}
                            modifier={!line.inShippedLibrary ? "카탈로그 밖" : undefined}
                            aria-label={`${line.partName} 배지: ${VALUE_BADGE_LABELS[line.weakestBadge]}`}
                            onClick={() =>
                              handleInspect({
                                label: `${line.partName} (${line.partId})`,
                                valueText: `${formatFixed(line.totalDryMassKg, 4)} kg`,
                                badge: line.weakestBadge,
                                sourceRef: line.sourceRef,
                                sourcePath: `bom.parts[${line.lineId}]`,
                              })
                            }
                          />
                        </td>
                        <td data-hw-bom-cost={line.lineId}>
                          {isUnpriced ? (
                            <span className="kin-hw-tag kin-hw-tag--verify">
                              {NO_PRICE_LABEL} · {VERIFY_TAG}
                            </span>
                          ) : (
                            <div className="kin-hw-tags">
                              <span className="kin-hw-mono">
                                {formatMoney(line.extendedCost, line.currency ?? spec.bomFulfillment.currency)}
                              </span>
                              <ValueBadge
                                kind={pricedBadge}
                                aria-label={`${line.partName} 단가 배지`}
                                onClick={() =>
                                  handleInspect({
                                    label: `${line.partName} 견적`,
                                    valueText: formatMoney(
                                      line.extendedCost ?? 0,
                                      line.currency ?? spec.bomFulfillment.currency,
                                    ),
                                    badge: pricedBadge,
                                    sourceRef: line.costSourceRef ?? line.sourceRef,
                                    sourcePath: `bom.cost[${line.lineId}]`,
                                  })
                                }
                              />
                            </div>
                          )}
                        </td>
                        <td>
                          <div className="kin-hw-tags">
                            {isUnpriced ? (
                              <span className="kin-hw-tag kin-hw-tag--verify">{SOURCING_REQUIRED_LABEL}</span>
                            ) : null}
                            {line.catalogDiffers ? (
                              <span className="kin-hw-tag kin-hw-tag--verify">{CATALOG_MISMATCH_LABEL}</span>
                            ) : null}
                            {line.statusTags.map((tag) => (
                              <span key={`${line.lineId}-${tag}`} className="kin-hw-tag">
                                {tag}
                              </span>
                            ))}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {spec.bomFulfillment.actuatorChecks.length > 0 ? (
              <>
                <h3 className="kin-hw-subhead">
                  <span>구동 요구 대 카탈로그 충족도 (HW-01b)</span>
                  <span className="kin-hw-section__summary">
                    요구(시뮬) × 여유 계수(기본값) vs 카탈로그 사양(인용)
                  </span>
                </h3>
                <div className="kin-hw-table-wrap">
                  <table className="kin-hw-table" aria-label="카탈로그 충족도 비교" data-hw-fulfillment-table="1">
                    <thead>
                      <tr>
                        <th scope="col">구동 부품</th>
                        <th scope="col">항목</th>
                        <th scope="col">요구값</th>
                        <th scope="col">여유 계수</th>
                        <th scope="col">카탈로그 사양</th>
                        <th scope="col">판별</th>
                      </tr>
                    </thead>
                    <tbody>
                      {spec.bomFulfillment.actuatorChecks.map((row) => {
                        const statusMeta = fulfillmentStatusLabel(row.status);
                        return (
                          <tr key={row.checkId} data-hw-fulfillment-row={row.checkId}>
                            <td>{row.actuatorLabel}</td>
                            <td>{row.metricLabel}</td>
                            <td className="kin-hw-num">
                              <span>
                                {formatFixed(row.requiredValue, 2)} {row.unit}
                              </span>{" "}
                              <ValueBadge
                                kind={row.requiredBadge}
                                aria-label={`${row.actuatorLabel} 요구값 배지`}
                                onClick={() =>
                                  handleInspect({
                                    label: `${row.actuatorLabel} ${row.metricLabel} 요구값`,
                                    valueText: `${formatFixed(row.requiredValue, 2)} ${row.unit}`,
                                    badge: row.requiredBadge,
                                    sourceRef: row.sourceRef,
                                  })
                                }
                              />
                            </td>
                            <td className="kin-hw-num">
                              <span>×{formatFixed(row.safetyFactor, 2)} –</span>{" "}
                              <ValueBadge
                                kind={row.safetyFactorBadge}
                                aria-label={`${row.actuatorLabel} 여유 계수 배지`}
                                onClick={() =>
                                  handleInspect({
                                    label: `${row.actuatorLabel} 여유 계수`,
                                    valueText: `${formatFixed(row.safetyFactor, 2)} –`,
                                    badge: row.safetyFactorBadge,
                                    sourceRef: row.sourceRef,
                                  })
                                }
                              />
                            </td>
                            <td className="kin-hw-num">
                              {row.catalogCapacity !== null && row.catalogBadge ? (
                                <>
                                  <span>
                                    {formatFixed(row.catalogCapacity, 2)} {row.unit}
                                  </span>{" "}
                                  <ValueBadge
                                    kind={row.catalogBadge}
                                    aria-label={`${row.actuatorLabel} 카탈로그 사양 배지`}
                                    onClick={() =>
                                      handleInspect({
                                        label: `${row.actuatorLabel} 카탈로그 사양`,
                                        valueText: `${formatFixed(row.catalogCapacity, 2)} ${row.unit}`,
                                        badge: row.catalogBadge!,
                                        sourceRef: row.sourceRef,
                                      })
                                    }
                                  />
                                </>
                              ) : (
                                <span className="kin-hw-tag kin-hw-tag--verify">
                                  사양 없음 · {SOURCING_REQUIRED_LABEL}
                                </span>
                              )}
                            </td>
                            <td>
                              <span className="kin-hw-tag" data-hw-fulfillment-status={row.status}>
                                {statusMeta.glyph} {statusMeta.label}
                              </span>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </>
            ) : null}

            {spec.bomFulfillment.fastenerNote ? (
              <p className="kin-hw-callout__body">{spec.bomFulfillment.fastenerNote}</p>
            ) : null}
            {spec.bomFulfillment.sensorNote ? (
              <p className="kin-hw-callout__body">{spec.bomFulfillment.sensorNote}</p>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Section 2: Power / Voltage / Connector / Environment Spec Table */}
      <div className="kin-hw-section" data-hw-section="power_env">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "power_env"}
          onClick={() => toggleSection("power_env")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "power_env" ? "▾" : "▸"}</span>
            <span>2. 전력·전압·커넥터·환경 사양표</span>
          </span>
          <span className="kin-hw-section__summary">
            버스 {spec.powerThermal.buses.length}개 · 커넥터 {spec.connectorPinouts.length}개 · 환경{" "}
            {spec.environmental.statusLabel}
          </span>
        </button>

        {openSection === "power_env" ? (
          <div className="kin-hw-section__body">
            {/* Power & Voltage table */}
            <h3 className="kin-hw-subhead">
              <span>전력·전압 및 열 한계</span>
              <span className="kin-hw-tag kin-hw-tag--verify">
                {spec.powerThermal.thermalDeratingModeled ? "열 모델 포함" : THERMAL_UNMODELED_LABEL}
              </span>
            </h3>

            {spec.powerThermal.buses.length > 0 ? (
              <div className="kin-hw-table-wrap">
                <table className="kin-hw-table" aria-label="전력 및 전압 사양표" data-hw-power-table="1">
                  <thead>
                    <tr>
                      <th scope="col">버스 ID</th>
                      <th scope="col">공칭 전압 [V]</th>
                      <th scope="col">스톨 전류 [A]</th>
                      <th scope="col">첨두 전력 [W]</th>
                      <th scope="col">연속 전력 [W]</th>
                      <th scope="col">메인 퓨즈 [A]</th>
                      <th scope="col">하네스 손실 [W]</th>
                      <th scope="col">배지</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spec.powerThermal.buses.map((bus) => (
                      <tr key={bus.busId} data-hw-power-bus={bus.busId}>
                        <td>
                          <span className="kin-hw-mono">{bus.busId}</span>
                          <div className="kin-hw-panel__meta">{bus.batteryPartId}</div>
                        </td>
                        <td className="kin-hw-num">{formatFixed(bus.nominalVoltageV, 2)}</td>
                        <td className="kin-hw-num">{formatFixed(bus.stallCurrentTotalA, 2)}</td>
                        <td className="kin-hw-num">{formatFixed(bus.peakStallPowerW, 2)}</td>
                        <td className="kin-hw-num">{formatFixed(bus.continuousPowerW, 2)}</td>
                        <td className="kin-hw-num">{formatFixed(bus.mainFuseRatingA, 1)}</td>
                        <td className="kin-hw-num">
                          {formatFixed(bus.harnessStallJouleLossW, 2)} {ESTIMATE_TAG}
                        </td>
                        <td>
                          <ValueBadge
                            kind={bus.weakestBadge}
                            aria-label={`${bus.busId} 전력 배지`}
                            onClick={() =>
                              handleInspect({
                                label: `전원 버스 ${bus.busId}`,
                                valueText: `${formatFixed(bus.nominalVoltageV, 2)} V / ${formatFixed(bus.peakStallPowerW, 2)} W`,
                                badge: bus.weakestBadge,
                                sourceRef: bus.sourceRef,
                                sourcePath: `power_thermal.buses[${bus.busId}]`,
                              })
                            }
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="kin-hw-callout__body">추출된 전기 전원 버스가 없습니다. {VERIFY_TAG}</p>
            )}

            <div className="kin-hw-tags">
              <span className="kin-hw-tag kin-hw-tag--verify">
                최대 주위 온도: {formatFixed(spec.powerThermal.maxRatedAmbientTempC, 1)} °C
              </span>
              <span className="kin-hw-tag kin-hw-tag--verify">
                최대 표면 온도: {formatFixed(spec.powerThermal.maxComponentSurfaceTempC, 1)} °C
              </span>
              {!spec.powerThermal.wiringOk ? (
                <span className="kin-hw-tag kin-hw-tag--locked">
                  배선 오류 {spec.powerThermal.wiringErrorCount}건 / 경고 {spec.powerThermal.wiringIssueCount}건
                </span>
              ) : null}
            </div>

            {spec.powerThermal.notes.length > 0 ? (
              <ul className="kin-hw-list">
                {spec.powerThermal.notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            ) : null}

            {/* Connector pinout table */}
            <h3 className="kin-hw-subhead">
              <span>커넥터 및 핀아웃 사양표</span>
              <span className="kin-hw-section__summary">{spec.connectorPinouts.length}개 커넥터</span>
            </h3>

            {spec.connectorPinouts.length > 0 ? (
              <div className="kin-hw-table-wrap">
                <table className="kin-hw-table" aria-label="커넥터 사양표" data-hw-connector-table="1">
                  <thead>
                    <tr>
                      <th scope="col">커넥터 ID</th>
                      <th scope="col">계열 / 네트</th>
                      <th scope="col">결합 키 · 극성</th>
                      <th scope="col">정격 [A]</th>
                      <th scope="col">연결 퓨즈 [A]</th>
                      <th scope="col">배지</th>
                      <th scope="col">핀아웃</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spec.connectorPinouts.map((conn) => {
                      const expanded = expandedConnectorIds.has(conn.connectorId);
                      return (
                        <tr key={conn.connectorId} data-hw-connector-row={conn.connectorId}>
                          <td className="kin-hw-mono">{conn.connectorId}</td>
                          <td>
                            {conn.family} · <span className="kin-hw-panel__meta">{conn.net}</span>
                          </td>
                          <td>
                            <span className="kin-hw-mono">{conn.matingKey}</span> ·{" "}
                            {conn.polarized ? "극성" : "무극성"}/{conn.keyed ? "키잉" : "무키잉"}
                          </td>
                          <td className="kin-hw-num">{formatFixed(conn.continuousRatingA, 1)}</td>
                          <td className="kin-hw-num">{formatFixed(conn.linkedFuseRatingA, 1)}</td>
                          <td>
                            <ValueBadge
                              kind={conn.weakestBadge}
                              aria-label={`${conn.connectorId} 커넥터 배지`}
                              onClick={() =>
                                handleInspect({
                                  label: `커넥터 ${conn.connectorId} (${conn.family})`,
                                  valueText: `${formatFixed(conn.continuousRatingA, 1)} A / ${conn.positions}핀`,
                                  badge: conn.weakestBadge,
                                  sourceRef: conn.sourceRef,
                                  sourcePath: `connector_pinouts[${conn.connectorId}]`,
                                })
                              }
                            />
                          </td>
                          <td>
                            <button
                              type="button"
                              className="kin-hw-btn kin-hw-btn--ghost"
                              aria-expanded={expanded}
                              data-hw-connector-expand={conn.connectorId}
                              onClick={() => toggleConnector(conn.connectorId)}
                            >
                              {expanded ? "핀 접기" : `핀 ${conn.pins.length}개`}
                            </button>
                            {expanded ? (
                              <ul className="kin-hw-list" data-hw-connector-pins={conn.connectorId}>
                                {conn.pins.map((pin) => (
                                  <li key={`${conn.connectorId}-pin-${pin.pinNumber}`}>
                                    Pin {pin.pinNumber}: <strong>{pin.signalName}</strong> ({pin.directionOrRole}
                                    {pin.nominalVoltageV !== null ? `, ${pin.nominalVoltageV} V` : ""}
                                    {pin.maxCurrentA !== null ? `, 최대 ${pin.maxCurrentA} A` : ""}
                                    {pin.awg !== null ? `, AWG ${pin.awg}` : ""}) — {pin.note}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="kin-hw-callout__body">추출된 전기 커넥터가 없습니다. {VERIFY_TAG}</p>
            )}

            {/* Environmental rating table */}
            <h3 className="kin-hw-subhead">
              <span>환경 등급 사양표</span>
              <span className="kin-hw-tags">
                <span className="kin-hw-tag kin-hw-tag--verify">{spec.environmental.statusLabel}</span>
                <ValueBadge
                  kind={spec.environmental.badge}
                  aria-label="환경 등급 배지"
                  onClick={() =>
                    handleInspect({
                      label: "환경 등급",
                      valueText: spec.environmental.statusLabel,
                      badge: spec.environmental.badge,
                      sourceRef: spec.environmental.sourceRef,
                      sourcePath: "environmental",
                    })
                  }
                />
              </span>
            </h3>

            <div className="kin-hw-table-wrap">
              <table className="kin-hw-table" aria-label="환경 등급 사양표" data-hw-env-table="1">
                <thead>
                  <tr>
                    <th scope="col">항목</th>
                    <th scope="col">값</th>
                    <th scope="col">검증 상태</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>대상 행성</td>
                    <td className="kin-hw-mono">{spec.environmental.targetPlanet}</td>
                    <td>{spec.environmental.statusLabel}</td>
                  </tr>
                  <tr>
                    <td>방진·방수 (IP)</td>
                    <td className="kin-hw-mono">
                      {spec.environmental.ipRating ?? `미지정 ${VERIFY_TAG}`}
                    </td>
                    <td>{VERIFY_TAG}</td>
                  </tr>
                  <tr>
                    <td>동작 온도 범위 [°C]</td>
                    <td className="kin-hw-mono">
                      {spec.environmental.operatingTempMinC !== null &&
                      spec.environmental.operatingTempMaxC !== null
                        ? `${formatFixed(spec.environmental.operatingTempMinC, 1)} ~ ${formatFixed(spec.environmental.operatingTempMaxC, 1)} °C`
                        : `미지정 ${VERIFY_TAG}`}
                    </td>
                    <td>{VERIFY_TAG}</td>
                  </tr>
                  <tr>
                    <td>보관 온도 범위 [°C]</td>
                    <td className="kin-hw-mono">
                      {spec.environmental.storageTempMinC !== null &&
                      spec.environmental.storageTempMaxC !== null
                        ? `${formatFixed(spec.environmental.storageTempMinC, 1)} ~ ${formatFixed(spec.environmental.storageTempMaxC, 1)} °C`
                        : `미지정 ${VERIFY_TAG}`}
                    </td>
                    <td>{VERIFY_TAG}</td>
                  </tr>
                  <tr>
                    <td>상대 습도 한계 [%] / 진동 규격</td>
                    <td className="kin-hw-mono">
                      {spec.environmental.relativeHumidityLimitPct !== null
                        ? `${formatFixed(spec.environmental.relativeHumidityLimitPct, 1)}%`
                        : `미지정 ${VERIFY_TAG}`}{" "}
                      / {spec.environmental.vibrationStandard ?? `미지정 ${VERIFY_TAG}`}
                    </td>
                    <td>{VERIFY_TAG}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        ) : null}
      </div>

      {/* Section 3: Structural Hand-Calculations (L0 · 수계산: FEA 필요) */}
      <div className="kin-hw-section" data-hw-section="hand_calc">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "hand_calc"}
          onClick={() => toggleSection("hand_calc")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "hand_calc" ? "▾" : "▸"}</span>
            <span>3. 구조 수계산 ({HAND_CALC_LABEL})</span>
          </span>
          <span className="kin-hw-section__summary">
            L0 해석 근사 · {spec.handCalcResults.length}건
            {handCalcExceedingCount > 0 ? ` · 허용 초과 ${handCalcExceedingCount}건` : ""}
          </span>
        </button>

        {openSection === "hand_calc" ? (
          <div className="kin-hw-section__body">
            <div className="kin-hw-tags">
              <span className="kin-hw-tag kin-hw-tag--l0">L0 해석 계산</span>
              <span className="kin-hw-tag kin-hw-tag--verify">{HAND_CALC_LABEL}</span>
            </div>

            {spec.handCalcResults.length > 0 ? (
              <div className="kin-hw-table-wrap">
                <table className="kin-hw-table" aria-label="구조 수계산 결과" data-hw-hand-calc-table="1">
                  <thead>
                    <tr>
                      <th scope="col">결합부 / 부재</th>
                      <th scope="col">최대 응력 [MPa]</th>
                      <th scope="col">허용 응력 [MPa]</th>
                      <th scope="col">안전계수</th>
                      <th scope="col">결과 ({HAND_CALC_LABEL})</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spec.handCalcResults.map((row) => (
                      <tr key={row.resultId} data-hw-hand-calc-row={row.resultId}>
                        <td>
                          <span className="kin-hw-mono">{row.jointId}</span> · {row.memberKind} (
                          {row.materialLabel})
                          {row.rigidContactShock ? (
                            <div className="kin-hw-panel__meta">{RIGID_CONTACT_SHOCK_NOTICE}</div>
                          ) : null}
                        </td>
                        <td className="kin-hw-num">
                          {formatFixed(row.peakStressMpa, 2)}{" "}
                          <ValueBadge
                            kind={row.loadBadge}
                            aria-label={`${row.jointId} 하중 배지`}
                            onClick={() =>
                              handleInspect({
                                label: `${row.jointId} 최대 응력`,
                                valueText: `${formatFixed(row.peakStressMpa, 2)} MPa`,
                                badge: row.loadBadge,
                                sourceRef: row.sourceRef,
                              })
                            }
                          />
                        </td>
                        <td className="kin-hw-num">{formatFixed(row.allowableStressMpa, 2)}</td>
                        <td className="kin-hw-num">
                          {formatFixed(row.safetyFactor, 2)} –{" "}
                          <ValueBadge
                            kind={row.safetyFactorBadge}
                            aria-label={`${row.jointId} 안전계수 배지`}
                            onClick={() =>
                              handleInspect({
                                label: `${row.jointId} 안전계수`,
                                valueText: `${formatFixed(row.safetyFactor, 2)} –`,
                                badge: row.safetyFactorBadge,
                                sourceRef: row.sourceRef,
                              })
                            }
                          />
                        </td>
                        <td>
                          <span
                            className={`kin-hw-tag${row.outcome === "exceeds_allowable" ? " kin-hw-tag--locked" : ""}`}
                          >
                            {row.outcome === "exceeds_allowable"
                              ? `■ ${HAND_CALC_EXCEEDS_LABEL}`
                              : `● ${HAND_CALC_WITHIN_LABEL}`}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="kin-hw-callout__body">
                {VERIFY_TAG} 결합부 수계산 보고서(HW-03b)가 첨부되지 않았습니다. 하중 케이스 추출 및
                수계산·FEA 검토가 필요합니다.
              </p>
            )}
          </div>
        ) : null}
      </div>

      {/* Section 4: Closed-Loop Before/After Mass Verdict (HW-04b) */}
      <div className="kin-hw-section" data-hw-section="closed_loop">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "closed_loop"}
          onClick={() => toggleSection("closed_loop")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "closed_loop" ? "▾" : "▸"}</span>
            <span>4. 질량 폐루프 전후 판정 (HW-04b)</span>
          </span>
          <span className="kin-hw-section__summary">
            {spec.closedLoop
              ? `${formatFixed(spec.closedLoop.beforeMassKg, 2)} → ${formatFixed(spec.closedLoop.afterMassKg, 2)} kg (+${formatFixed(spec.closedLoop.addedUnmodeledMassKg, 2)} kg)`
              : `미첨부 ${VERIFY_TAG}`}
          </span>
        </button>

        {openSection === "closed_loop" ? (
          <div className="kin-hw-section__body">
            <p className="kin-hw-callout__body">{CLOSED_LOOP_NO_DOUBLE_COUNT_NOTE}</p>

            {spec.closedLoop ? (
              <>
                <div className="kin-hw-compare" data-hw-closed-loop="1">
                  <div className="kin-hw-compare__card" data-hw-closed-loop-before="1">
                    <span className="kin-hw-stat__label">반영 전 (원래 설계 질량)</span>
                    <div className="kin-hw-stat__value-row">
                      <span className="kin-hw-mono">
                        {formatFixed(spec.closedLoop.beforeMassKg, 2)} kg
                      </span>
                      <ValueBadge
                        kind={spec.closedLoop.badge}
                        aria-label="폐루프 반영 전 배지"
                        onClick={() =>
                          handleInspect({
                            label: "폐루프 반영 전 판정",
                            valueText: `${formatFixed(spec.closedLoop!.beforeMassKg, 2)} kg`,
                            badge: spec.closedLoop!.badge,
                            sourceRef: spec.closedLoop!.sourceRef,
                          })
                        }
                      />
                    </div>
                    <EvidenceLevel level="L2" verdict={spec.closedLoop.beforeVerdict} />
                    <p className="kin-hw-callout__body">
                      {formatVerdictProbability(
                        spec.closedLoop.beforeVerdict,
                        spec.closedLoop.beforePSuccess,
                        spec.closedLoop.beforeCiLow,
                        spec.closedLoop.beforeCiHigh,
                      )}
                    </p>
                  </div>

                  <div className="kin-hw-compare__card" data-hw-closed-loop-after="1">
                    <span className="kin-hw-stat__label">
                      반영 후 (미모델 하드웨어 순증분 +{formatFixed(spec.closedLoop.addedUnmodeledMassKg, 2)} kg
                      {spec.closedLoop.estimatedPortionOfAddedKg !== null
                        ? `, 추정 ${formatFixed(spec.closedLoop.estimatedPortionOfAddedKg, 2)} kg`
                        : ""}
                      )
                    </span>
                    <div className="kin-hw-stat__value-row">
                      <span className="kin-hw-mono">
                        {formatFixed(spec.closedLoop.afterMassKg, 2)} kg
                      </span>
                      <ValueBadge
                        kind={spec.closedLoop.badge}
                        aria-label="폐루프 반영 후 배지"
                        onClick={() =>
                          handleInspect({
                            label: "폐루프 반영 후 판정",
                            valueText: `${formatFixed(spec.closedLoop!.afterMassKg, 2)} kg`,
                            badge: spec.closedLoop!.badge,
                            sourceRef: spec.closedLoop!.sourceRef,
                          })
                        }
                      />
                    </div>
                    <EvidenceLevel level="L2" verdict={spec.closedLoop.afterVerdict} />
                    <p className="kin-hw-callout__body">
                      {formatVerdictProbability(
                        spec.closedLoop.afterVerdict,
                        spec.closedLoop.afterPSuccess,
                        spec.closedLoop.afterCiLow,
                        spec.closedLoop.afterCiHigh,
                      )}
                    </p>
                  </div>
                </div>

                <div className="kin-hw-tags">
                  {spec.closedLoop.seed !== null ? (
                    <span className="kin-hw-tag">동일 시드: {spec.closedLoop.seed}</span>
                  ) : null}
                  {spec.closedLoop.nSamples !== null ? (
                    <span className="kin-hw-tag">표본 수: n = {spec.closedLoop.nSamples}</span>
                  ) : null}
                  {spec.closedLoop.afterVerdict === "NOT_FOUND_IN_BUDGET" ? (
                    <span className="kin-hw-tag kin-hw-tag--verify">약한 증거 · 불가능의 증명 아님</span>
                  ) : null}
                </div>
                {spec.closedLoop.note ? (
                  <p className="kin-hw-callout__body">{spec.closedLoop.note}</p>
                ) : null}
              </>
            ) : (
              <p className="kin-hw-callout__body">
                {VERIFY_TAG} 질량 폐루프 전후 재판정(HW-04b)이 아직 첨부되지 않았습니다.
              </p>
            )}
          </div>
        ) : null}
      </div>

      {/* Section 5: Export Policy Exclusions (Visual Mesh & Combat Safety Line & K-04) */}
      <div className="kin-hw-section" data-hw-section="exclusions">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "exclusions"}
          onClick={() => toggleSection("exclusions")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "exclusions" ? "▾" : "▸"}</span>
            <span>5. 내보내기 제외 사유 · 시각 메시 · 대결 안전선</span>
          </span>
          <span className="kin-hw-section__summary">
            제외 {totalExcludedCount}건 (시각 메시 {visualExclusions.length} · 대결 잠금{" "}
            {combatExclusions.length} · 키트 고위험 {highRiskExclusions.length})
          </span>
        </button>

        {openSection === "exclusions" ? (
          <div className="kin-hw-section__body" data-hw-exclusions-body="1">
            {/* Visual-mesh vs fabrication geometry notice */}
            <div className="kin-hw-callout kin-hw-callout--warning">
              <p className="kin-hw-callout__title">{VISUAL_MESH_WARNING_LABEL}</p>
              <p className="kin-hw-callout__body">{VISUAL_MESH_EXCLUSION_DETAIL}</p>
              {visualExclusions.length > 0 ? (
                <ul className="kin-hw-list" data-hw-visual-exclusion-list="1">
                  {visualExclusions.map((item) => (
                    <li key={item.partId}>
                      <strong>{item.partName}</strong> ({item.partId}
                      {item.assetFile ? `, ${item.assetFile}` : ""}) — {item.reason}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="kin-hw-callout__body">현재 설계에 제외된 시각 전용 메시(.glb)가 없습니다.</p>
              )}
            </div>

            {/* Combat-part export lock notice (immutable, no bypass) */}
            <div className="kin-hw-callout kin-hw-callout--danger">
              <p className="kin-hw-callout__title">⊘ 대결 부품 실물 내보내기 영구 잠금 (안전선 5항)</p>
              <p className="kin-hw-callout__body">{COMBAT_EXPORT_LOCK_NOTICE}</p>
              {combatExclusions.length > 0 ? (
                <ul className="kin-hw-list" data-hw-combat-exclusion-list="1">
                  {combatExclusions.map((item) => (
                    <li key={item.partId}>
                      <strong>{item.partName}</strong> ({item.partId}) — {item.reason}
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="kin-hw-callout__body">현재 설계에 대결 부품(발사기·투사체·장갑판)이 없습니다.</p>
              )}
            </div>

            {/* K-04 High-risk kit exclusions */}
            {highRiskExclusions.length > 0 ? (
              <div className="kin-hw-callout kin-hw-callout--info">
                <p className="kin-hw-callout__title">K-04 소비자 키트 제외 고위험 부품</p>
                <ul className="kin-hw-list" data-hw-high-risk-exclusion-list="1">
                  {highRiskExclusions.map((item) => (
                    <li key={item.partId}>
                      <strong>{item.partName}</strong> ({item.partId}) — {item.reason}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* Section 6: V5 Provenance Ledger, Model Limitations & Next Physical Tests */}
      <div className="kin-hw-section" data-hw-section="provenance_tests">
        <button
          type="button"
          className="kin-hw-section__toggle"
          aria-expanded={openSection === "provenance_tests"}
          onClick={() => toggleSection("provenance_tests")}
        >
          <span className="kin-hw-section__toggle-left">
            <span>{openSection === "provenance_tests" ? "▾" : "▸"}</span>
            <span>6. 출처 원장 · 모델 한계 · 다음 실물 시험 목록</span>
          </span>
          <span className="kin-hw-section__summary">
            V5 인용 {spec.citedProvenance.length}건 · 한계 {spec.modelLimitations.length}건 · 시험{" "}
            {spec.nextPhysicalTests.length}건
          </span>
        </button>

        {openSection === "provenance_tests" ? (
          <div className="kin-hw-section__body">
            <h3 className="kin-hw-subhead">V5 인용 출처 원장</h3>
            {spec.citedProvenance.length > 0 ? (
              <div className="kin-hw-table-wrap">
                <table className="kin-hw-table" aria-label="V5 인용 출처 원장" data-hw-provenance-table="1">
                  <thead>
                    <tr>
                      <th scope="col">대상 / 항목</th>
                      <th scope="col">값</th>
                      <th scope="col">출처</th>
                      <th scope="col">배지</th>
                    </tr>
                  </thead>
                  <tbody>
                    {spec.citedProvenance.map((rec) => (
                      <tr key={rec.recordId}>
                        <td>
                          <span className="kin-hw-mono">{rec.subjectId}</span> · {rec.fieldName}
                        </td>
                        <td className="kin-hw-num">
                          {rec.value} {rec.unit}
                        </td>
                        <td>{rec.sourceRef}</td>
                        <td>
                          <ValueBadge
                            kind="cite"
                            aria-label={`${rec.recordId} 인용 출처 보기`}
                            onClick={() =>
                              handleInspect({
                                label: `${rec.subjectId}.${rec.fieldName}`,
                                valueText: `${rec.value} ${rec.unit}`,
                                badge: "cite",
                                sourceRef: rec.sourceRef,
                                sourceLocator: rec.sourceLocator,
                                sourceUrl: rec.sourceUrl,
                                sourceLicense: rec.sourceLicense,
                              })
                            }
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="kin-hw-callout__body">등록된 인용(cite) 출처 항목이 없습니다. {VERIFY_TAG}</p>
            )}

            <h3 className="kin-hw-subhead">모델 한계</h3>
            <ul className="kin-hw-list" data-hw-limitations-list="1">
              {spec.modelLimitations.map((lim) => (
                <li key={lim}>{lim}</li>
              ))}
            </ul>

            <h3 className="kin-hw-subhead">다음에 할 실물 시험 목록 (L3 전제)</h3>
            <ul className="kin-hw-list" data-hw-tests-list="1">
              {spec.nextPhysicalTests.map((t) => (
                <li key={t.testId}>
                  <strong>
                    [{t.testId}] {t.title}
                  </strong>{" "}
                  — {t.acceptanceCheck} ({t.statusTags.join(" ")})
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {/* Footer honesty reminder */}
      <footer className="kin-hw-footer">
        <span className="kin-hw-panel__meta">
          schema v{spec.schemaVersion} · L3 실물 검증 0건 · 제외 부품 {totalExcludedCount}건
        </span>
        <span className="kin-hw-panel__meta">{spec.mass.unmodeledHardwareNote}</span>
      </footer>
    </section>
  );
}
