/**
 * SC-14 Interactive Hardware Tab & Controller (`HW-06b`, issue #361).
 *
 * Implements the Studio Hardware Tab workspace wrapping `HardwareSpecPanel` (HW-06a)
 * with interactive sub-views and a deterministic state controller:
 * - `overview`: Integrated `HardwareSpecPanel` (SC-14 full 6-section accordion spec sheet)
 * - `bom`: BOM table & honest cost view with filtering (all / sourcing required / unpriced /
 *   catalog mismatch / declared-estimate) and zero fabricated prices (`가격 없음`, `조달 필요`)
 * - `fulfillment`: Catalog fulfillment check view (actuator demand[sim] × margin[default]
 *   vs catalog capacity[cite], gap breakdown, and honest substitution candidates with ZERO
 *   auto-substitution)
 * - `closed_loop`: Mass gap breakdown + HW-04b closed-loop before/after verdict comparison
 *   (including `NOT_FOUND_IN_BUDGET` weak-evidence notice and non-double-counting guarantee)
 * - `export`: CAD (STEP / STL), 2D Manufacturing Drawings (ISO 2768), BOM CSV, and MD+ZIP
 *   Hardware Spec Sheet export triggers with permanent combat-part (`game_only`) lock and
 *   visual-only (`.glb`) fabrication exclusion — with ZERO bypass toggles.
 *
 * Authority & honesty invariants:
 * - Issue #361 `[HW-06b] 하드웨어 탭 구현` (G5, V2, V5)
 * - `design/briefs/sc-14.md` (SC-14 S1~S9, progressive disclosure, single primary CTA)
 * - `docs/process/combat-safety-line.md` (Section 1.5, Section 2.2 #5, Section 3)
 * - `packages/core/src/kinetra_core/export_policy.py` (HW-02a)
 * - `packages/engine/src/kinetra_engine/export/catalog_fulfillment.py` (HW-01b)
 * - `packages/engine/src/kinetra_engine/kit/spec_sheet.py` (HW-05) & `drawings.py` (HW-08)
 * - Zero hardcoded planet gravity or liquid density literals.
 */

import type { Badge } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge, type L2Verdict } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useReducer } from "react";
import {
  ALL_PRICED_ONLY_RULE,
  buildSafeExportPayload,
  CATALOG_MISMATCH_LABEL,
  CLOSED_LOOP_NO_DOUBLE_COUNT_NOTE,
  COMBAT_EXPORT_LOCK_NOTICE,
  computeHonestCostSummary,
  HAND_CALC_EXCEEDS_LABEL,
  HAND_CALC_LABEL,
  HAND_CALC_WITHIN_LABEL,
  HardwareSpecPanel,
  NO_PRICE_LABEL,
  partitionExcludedParts,
  RIGID_CONTACT_SHOCK_NOTICE,
  SOURCING_REQUIRED_LABEL,
  SPEC_SHEET_BANNER,
  UNVERIFIED_KIT_LABEL,
  VERIFY_TAG,
  VISUAL_MESH_EXCLUSION_DETAIL,
  VISUAL_MESH_WARNING_LABEL,
  WEAK_EVIDENCE_NOT_FOUND_LABEL,
  type BomPartLineView,
  type CatalogFulfillmentCheckRow,
  type CostLineBadge,
  type DerivedCostSummary,
  type ExportActionPayload,
  type FulfillmentStatus,
  type HardwareEvidenceInspection,
  type HardwareSectionId,
  type HardwareSpecSheetView,
  type PartitionedExclusions,
} from "./HardwareSpecPanel.tsx";
import "./hardware-spec.css";
import "./hardware-tab.css";

// ---------------------------------------------------------------------------
// Sub-view identifiers, filter types, CAD/Drawing export targets & labels
// ---------------------------------------------------------------------------

export const HARDWARE_TAB_VIEWS = [
  "overview",
  "bom",
  "fulfillment",
  "closed_loop",
  "export",
] as const;

export type HardwareTabView = (typeof HARDWARE_TAB_VIEWS)[number];

export const HARDWARE_TAB_VIEW_LABELS: Readonly<Record<HardwareTabView, string>> = {
  overview: "사양 요약",
  bom: "BOM",
  fulfillment: "카탈로그 충족도",
  closed_loop: "질량 폐루프",
  export: "CAD·도면 내보내기",
};

export type BomFilterMode =
  | "all"
  | "sourcing_required"
  | "unpriced"
  | "catalog_mismatch"
  | "weak_evidence";

export type FulfillmentFilterMode = "all" | FulfillmentStatus;

export type HardwareExportFormat =
  | "spec_bundle_zip"
  | "bom_csv"
  | "cad_step"
  | "cad_stl"
  | "drawings_svg_bundle";

export type Iso2768ToleranceClass = "f" | "m" | "c" | "v";

export const ISO_2768_LABELS: Readonly<Record<Iso2768ToleranceClass, string>> = {
  f: "ISO 2768-f (정밀 · 기본값)",
  m: "ISO 2768-m (중간 · 기본값)",
  c: "ISO 2768-c (거침 · 기본값)",
  v: "ISO 2768-v (매우 거침 · 기본값)",
};

export const NO_AUTO_SUBSTITUTION_NOTICE =
  "자동 대체 없음: 대체 후보는 참고용으로만 표시하며 설계 부품·재료를 자동으로 바꾸지 않습니다." as const;

export const MASS_GAP_DOUBLE_COUNT_GUARD_LABEL =
  "선언·추정 질량 이중 합산 금지 · 미모델 하드웨어 순증분만 반영" as const;

export const EXPORT_FORMAT_LABELS: Readonly<Record<HardwareExportFormat, string>> = {
  spec_bundle_zip: "사양서 내보내기 (MD + ZIP)",
  bom_csv: "BOM CSV 내보내기",
  cad_step: "CAD STEP (.step) 내보내기",
  cad_stl: "CAD STL (.stl) 내보내기",
  drawings_svg_bundle: "2D 제작 도면 (SVG + 체결표)",
};

/** Optional HW-01b substitution candidate attached to a fulfillment check (never auto-applied). */
export interface SubstitutionCandidateView {
  readonly candidateId: string;
  readonly forCheckId: string;
  readonly candidateName: string;
  readonly catalogPartId: string;
  readonly meetsRequirement: boolean;
  readonly massDeltaKg: number;
  readonly capacityValue: number;
  readonly capacityUnit: string;
  readonly badge: Badge;
  readonly sourceRef: string;
  readonly whyRejected?: string | null;
}

/** Optional HW-04a unmodeled hardware mass breakdown item. */
export interface MassGapItemView {
  readonly itemId: string;
  readonly category: "fastener" | "bracket" | "wiring" | "electronics" | "other";
  readonly label: string;
  readonly addedMassKg: number;
  readonly badge: Badge;
  readonly sourceRef: string;
  readonly note: string;
}

/** Complete safe export request emitted by HardwareTab for all export formats. */
export interface HardwareTabExportRequest {
  readonly format: HardwareExportFormat;
  readonly projectHash: string;
  readonly includedPartIds: readonly string[];
  readonly excludedCombatPartIds: readonly string[];
  readonly excludedVisualMeshPartIds: readonly string[];
  readonly excludedHighRiskPartIds: readonly string[];
  readonly toleranceClass?: Iso2768ToleranceClass;
  readonly frontPageBanner: string;
  readonly combatLockEnforced: true;
  readonly visualMeshExcluded: true;
}

export interface HardwareExportReceipt {
  readonly format: HardwareExportFormat;
  readonly completedAtLabel: string;
  readonly includedCount: number;
  readonly excludedCombatCount: number;
  readonly excludedVisualCount: number;
  readonly excludedHighRiskCount: number;
  readonly files: readonly string[];
}

export interface HardwareTabState {
  readonly activeView: HardwareTabView;
  readonly bomFilter: BomFilterMode;
  readonly fulfillmentFilter: FulfillmentFilterMode;
  readonly toleranceClass: Iso2768ToleranceClass;
  readonly overviewOpenSection: HardwareSectionId | null;
  readonly inspectedEvidence: HardwareEvidenceInspection | null;
  readonly exportPhase: "idle" | "exporting" | "succeeded" | "blocked" | "error";
  readonly lastExportReceipt: HardwareExportReceipt | null;
  readonly exportErrorMessage: string | null;
}

export type HardwareTabAction =
  | { readonly type: "set_view"; readonly view: HardwareTabView }
  | { readonly type: "set_bom_filter"; readonly filter: BomFilterMode }
  | { readonly type: "set_fulfillment_filter"; readonly filter: FulfillmentFilterMode }
  | { readonly type: "set_tolerance_class"; readonly toleranceClass: Iso2768ToleranceClass }
  | { readonly type: "set_overview_section"; readonly section: HardwareSectionId | null }
  | { readonly type: "inspect_evidence"; readonly evidence: HardwareEvidenceInspection | null }
  | { readonly type: "export_started" }
  | { readonly type: "export_succeeded"; readonly receipt: HardwareExportReceipt }
  | { readonly type: "export_blocked"; readonly message: string }
  | { readonly type: "export_failed"; readonly message: string }
  | { readonly type: "clear_export_feedback" };

export interface HardwareTabProps {
  readonly spec: HardwareSpecSheetView | null;
  readonly substitutionCandidates?: readonly SubstitutionCandidateView[];
  readonly massGapItems?: readonly MassGapItemView[];
  readonly error?: { readonly code: string; readonly message: string } | null;
  readonly compact?: boolean;
  /** When false, primary button downgrades to secondary so a parent TopBar keeps sole primary. */
  readonly ownsPrimaryAction?: boolean;
  readonly initialView?: HardwareTabView;
  readonly onExport?: (
    request: HardwareTabExportRequest,
  ) => HardwareExportReceipt | Promise<HardwareExportReceipt | void> | void;
  readonly onRetry?: () => void;
  readonly onInspectEvidence?: (info: HardwareEvidenceInspection) => void;
}

// ---------------------------------------------------------------------------
// Deterministic controller state & reducer
// ---------------------------------------------------------------------------

export function createInitialHardwareTabState(
  initialView: HardwareTabView = "overview",
): HardwareTabState {
  return {
    activeView: initialView,
    bomFilter: "all",
    fulfillmentFilter: "all",
    toleranceClass: "m",
    overviewOpenSection: "bom",
    inspectedEvidence: null,
    exportPhase: "idle",
    lastExportReceipt: null,
    exportErrorMessage: null,
  };
}

export function hardwareTabReducer(
  state: HardwareTabState,
  action: HardwareTabAction,
): HardwareTabState {
  switch (action.type) {
    case "set_view":
      return {
        ...state,
        activeView: action.view,
      };
    case "set_bom_filter":
      return {
        ...state,
        bomFilter: action.filter,
      };
    case "set_fulfillment_filter":
      return {
        ...state,
        fulfillmentFilter: action.filter,
      };
    case "set_tolerance_class":
      return {
        ...state,
        toleranceClass: action.toleranceClass,
      };
    case "set_overview_section":
      return {
        ...state,
        overviewOpenSection: action.section,
      };
    case "inspect_evidence":
      return {
        ...state,
        inspectedEvidence: action.evidence,
      };
    case "export_started":
      return {
        ...state,
        exportPhase: "exporting",
        exportErrorMessage: null,
      };
    case "export_succeeded":
      return {
        ...state,
        exportPhase: "succeeded",
        lastExportReceipt: action.receipt,
        exportErrorMessage: null,
      };
    case "export_blocked":
      return {
        ...state,
        exportPhase: "blocked",
        exportErrorMessage: action.message,
      };
    case "export_failed":
      return {
        ...state,
        exportPhase: "error",
        exportErrorMessage: action.message,
      };
    case "clear_export_feedback":
      return {
        ...state,
        exportPhase: "idle",
        exportErrorMessage: null,
      };
  }
}

// ---------------------------------------------------------------------------
// Pure domain selectors & export safety builders
// ---------------------------------------------------------------------------

export function isBomLineUnpriced(line: BomPartLineView): boolean {
  return (
    line.costBadge === "unpriced" ||
    line.extendedCost === null ||
    !Number.isFinite(line.extendedCost) ||
    line.extendedCost < 0
  );
}

export function isBomLineSourcingRequired(line: BomPartLineView): boolean {
  return isBomLineUnpriced(line) || !line.inShippedLibrary || line.catalogDiffers;
}

export function filterBomLines(
  parts: readonly BomPartLineView[],
  filter: BomFilterMode,
): readonly BomPartLineView[] {
  switch (filter) {
    case "all":
      return parts;
    case "sourcing_required":
      return parts.filter(isBomLineSourcingRequired);
    case "unpriced":
      return parts.filter(isBomLineUnpriced);
    case "catalog_mismatch":
      return parts.filter((line) => line.catalogDiffers || !line.inShippedLibrary);
    case "weak_evidence":
      return parts.filter(
        (line) => line.weakestBadge === "declared" || line.weakestBadge === "estimate",
      );
  }
}

export function filterFulfillmentChecks(
  checks: readonly CatalogFulfillmentCheckRow[],
  filter: FulfillmentFilterMode,
): readonly CatalogFulfillmentCheckRow[] {
  if (filter === "all") return checks;
  return checks.filter((row) => row.status === filter);
}

export interface FulfillmentCounts {
  readonly total: number;
  readonly met: number;
  readonly unmet: number;
  readonly sourcingRequired: number;
}

export function summarizeFulfillmentChecks(
  checks: readonly CatalogFulfillmentCheckRow[],
): FulfillmentCounts {
  let met = 0;
  let unmet = 0;
  let sourcingRequired = 0;
  for (const row of checks) {
    if (row.status === "met") met += 1;
    else if (row.status === "unmet") unmet += 1;
    else sourcingRequired += 1;
  }
  return {
    total: checks.length,
    met,
    unmet,
    sourcingRequired,
  };
}

export interface ClosedLoopStatusSummary {
  readonly available: boolean;
  readonly lostFeasibleCase: boolean;
  readonly keptFeasibleCase: boolean;
  readonly netDeltaMassKg: number;
  readonly weakEvidenceNotice: string | null;
  readonly headline: string;
}

export function summarizeClosedLoop(
  spec: HardwareSpecSheetView | null,
): ClosedLoopStatusSummary {
  const cl = spec?.closedLoop ?? null;
  if (!cl) {
    return {
      available: false,
      lostFeasibleCase: false,
      keptFeasibleCase: false,
      netDeltaMassKg: 0,
      weakEvidenceNotice: null,
      headline: `질량 폐루프 미첨부 ${VERIFY_TAG}`,
    };
  }

  const lostFeasibleCase =
    cl.beforeVerdict === "FEASIBLE_FOUND" && cl.afterVerdict !== "FEASIBLE_FOUND";
  const keptFeasibleCase =
    cl.beforeVerdict === "FEASIBLE_FOUND" && cl.afterVerdict === "FEASIBLE_FOUND";
  const weakEvidenceNotice =
    cl.afterVerdict === "NOT_FOUND_IN_BUDGET"
      ? WEAK_EVIDENCE_NOT_FOUND_LABEL
      : null;

  let headline = "폐루프 전후 재판정 완료";
  if (lostFeasibleCase && cl.afterVerdict === "NOT_FOUND_IN_BUDGET") {
    headline = "미모델 질량 반영 후 예산 내 성공 사례 상실 (약한 증거)";
  } else if (lostFeasibleCase) {
    headline = "미모델 질량 반영 후 필요조건 미충족으로 전환";
  } else if (keptFeasibleCase) {
    headline = "미모델 질량 반영 후에도 성공 사례 유지";
  }

  return {
    available: true,
    lostFeasibleCase,
    keptFeasibleCase,
    netDeltaMassKg: cl.addedUnmodeledMassKg,
    weakEvidenceNotice,
    headline,
  };
}

/**
 * Build a safe export request for any physical output format (MD+ZIP, BOM CSV,
 * CAD STEP, CAD STL, or 2D Drawings).
 *
 * Combat parts (`game_only`) and visual-only meshes (`visual_only`) are ALWAYS
 * stripped from `includedPartIds`, with zero override or bypass flags
 * (`docs/process/combat-safety-line.md` §1.5 & §3).
 */
export function buildHardwareTabExportRequest(
  spec: HardwareSpecSheetView,
  format: HardwareExportFormat,
  toleranceClass?: Iso2768ToleranceClass,
): HardwareTabExportRequest {
  const baseFormat: ExportActionPayload["format"] =
    format === "bom_csv" ? "bom_csv" : "spec_bundle_zip";
  const safeBase = buildSafeExportPayload(spec, baseFormat);
  const partitioned = partitionExcludedParts(spec.excludedParts);
  const blockedPartIds = new Set<string>([
    ...partitioned.combatGameOnly.map((p) => p.partId),
    ...partitioned.visualOnly.map((p) => p.partId),
  ]);

  const includedPartIds = safeBase.includedPartIds.filter((id) => !blockedPartIds.has(id));

  return {
    format,
    projectHash: spec.projectHash,
    includedPartIds,
    excludedCombatPartIds: safeBase.excludedCombatPartIds,
    excludedVisualMeshPartIds: safeBase.excludedVisualMeshPartIds,
    excludedHighRiskPartIds: safeBase.excludedHighRiskPartIds,
    toleranceClass: format === "drawings_svg_bundle" ? (toleranceClass ?? "m") : undefined,
    frontPageBanner: SPEC_SHEET_BANNER,
    combatLockEnforced: true,
    visualMeshExcluded: true,
  };
}

export function defaultReceiptFilesForFormat(
  request: HardwareTabExportRequest,
): readonly string[] {
  const hashPrefix = request.projectHash.slice(0, 8);
  switch (request.format) {
    case "spec_bundle_zip":
      return [
        `hardware-spec-${hashPrefix}.md`,
        `hardware-spec-${hashPrefix}.zip`,
        "bom.csv",
        "exclusions-manifest.json",
      ];
    case "bom_csv":
      return [`bom-${hashPrefix}.csv`];
    case "cad_step":
      return request.includedPartIds.map((id) => `cad/${id}.step`);
    case "cad_stl":
      return request.includedPartIds.map((id) => `cad/${id}.stl`);
    case "drawings_svg_bundle":
      return [
        ...request.includedPartIds.map((id) => `drawings/${id}.svg`),
        `drawings/fastener-schedule-iso2768-${request.toleranceClass ?? "m"}.csv`,
      ];
  }
}

export function createDefaultExportReceipt(
  request: HardwareTabExportRequest,
): HardwareExportReceipt {
  return {
    format: request.format,
    completedAtLabel: EXPORT_FORMAT_LABELS[request.format],
    includedCount: request.includedPartIds.length,
    excludedCombatCount: request.excludedCombatPartIds.length,
    excludedVisualCount: request.excludedVisualMeshPartIds.length,
    excludedHighRiskCount: request.excludedHighRiskPartIds.length,
    files: defaultReceiptFilesForFormat(request),
  };
}

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatFixed(value: number | null, digits: number, fallback = `미지정 ${VERIFY_TAG}`): string {
  if (value === null || !Number.isFinite(value)) return fallback;
  return value.toFixed(digits);
}

function formatMoney(amount: number, currency: string): string {
  return `${currency} ${amount.toFixed(2)}`;
}

function formatPercent(fraction: number): string {
  if (!Number.isFinite(fraction)) return "–";
  return `${(fraction * 100).toFixed(1)}%`;
}

function fulfillmentStatusMeta(status: FulfillmentStatus): {
  readonly glyph: string;
  readonly label: string;
} {
  switch (status) {
    case "met":
      return { glyph: "●", label: "충족" };
    case "unmet":
      return { glyph: "■", label: "미충족" };
    case "sourcing_required":
      return { glyph: "○", label: SOURCING_REQUIRED_LABEL };
  }
}

function formatVerdictOutcome(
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

function massGapCategoryLabel(category: MassGapItemView["category"]): string {
  switch (category) {
    case "fastener":
      return "체결 하드웨어";
    case "bracket":
      return "브래킷·마운트";
    case "wiring":
      return "배선·커넥터";
    case "electronics":
      return "드라이버·제어 보드";
    case "other":
      return "기타 미모델 하드웨어";
  }
}

// ---------------------------------------------------------------------------
// Sub-view renderers
// ---------------------------------------------------------------------------

interface SharedSubViewContext {
  readonly spec: HardwareSpecSheetView;
  readonly costSummary: DerivedCostSummary;
  readonly exclusions: PartitionedExclusions;
  readonly onInspect: (info: HardwareEvidenceInspection) => void;
}

function BomSubView({
  spec,
  costSummary,
  filter,
  onChangeFilter,
  onInspect,
  onRequestBomCsv,
  exportBlocked,
}: SharedSubViewContext & {
  readonly filter: BomFilterMode;
  readonly onChangeFilter: (next: BomFilterMode) => void;
  readonly onRequestBomCsv: () => void;
  readonly exportBlocked: boolean;
}): ReactElement {
  const filteredLines = useMemo(
    () => filterBomLines(spec.bomFulfillment.parts, filter),
    [spec.bomFulfillment.parts, filter],
  );
  const sourcingRequiredCount = useMemo(
    () => spec.bomFulfillment.parts.filter(isBomLineSourcingRequired).length,
    [spec.bomFulfillment.parts],
  );
  const mismatchCount = useMemo(
    () =>
      spec.bomFulfillment.parts.filter(
        (line) => line.catalogDiffers || !line.inShippedLibrary,
      ).length,
    [spec.bomFulfillment.parts],
  );
  const weakEvidenceCount = useMemo(
    () =>
      spec.bomFulfillment.parts.filter(
        (line) => line.weakestBadge === "declared" || line.weakestBadge === "estimate",
      ).length,
    [spec.bomFulfillment.parts],
  );

  const filterButtons: readonly { readonly id: BomFilterMode; readonly label: string; readonly count: number }[] = [
    { id: "all", label: "전체", count: spec.bomFulfillment.parts.length },
    { id: "sourcing_required", label: SOURCING_REQUIRED_LABEL, count: sourcingRequiredCount },
    { id: "unpriced", label: NO_PRICE_LABEL, count: costSummary.unpricedLineCount },
    { id: "catalog_mismatch", label: CATALOG_MISMATCH_LABEL, count: mismatchCount },
    { id: "weak_evidence", label: "선언·추정", count: weakEvidenceCount },
  ];

  return (
    <div className="kin-hw-tab__card" data-hw-tab-view="bom">
      <div className="kin-hw-tab__filters">
        <div className="kin-hw-tab__filter-group" role="group" aria-label="BOM 필터">
          {filterButtons.map((btn) => (
            <button
              key={btn.id}
              type="button"
              className="kin-hw-tab__chip"
              aria-pressed={filter === btn.id}
              data-hw-bom-filter={btn.id}
              onClick={() => onChangeFilter(btn.id)}
            >
              <span>{btn.label}</span>
              <span className="kin-hw-mono">{btn.count}</span>
            </button>
          ))}
        </div>

        <button
          type="button"
          className="kin-hw-btn"
          aria-disabled={exportBlocked ? "true" : undefined}
          data-hw-tab-bom-csv="1"
          onClick={onRequestBomCsv}
        >
          BOM CSV
        </button>
      </div>

      {/* Pricing honesty bar */}
      <div className="kin-hw-summary" data-hw-tab-bom-summary="1">
        <div className="kin-hw-stat">
          <span className="kin-hw-stat__label">카탈로그 일치</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {spec.bomFulfillment.catalogMatchedPartLines}/{spec.bomFulfillment.totalPartLines}
            </span>
            <span className="kin-hw-unit">줄</span>
          </div>
        </div>
        <div className="kin-hw-stat">
          <span className="kin-hw-stat__label">조달 필요 / 미견적</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">{sourcingRequiredCount}</span>
            <span className="kin-hw-unit">건</span>
            {sourcingRequiredCount > 0 ? (
              <span className="kin-hw-tag kin-hw-tag--verify">{SOURCING_REQUIRED_LABEL}</span>
            ) : null}
          </div>
        </div>
        <div className="kin-hw-stat" data-hw-tab-bom-cost-summary="1">
          <span className="kin-hw-stat__label">확정 인용가 소계 (cite 전용)</span>
          <div className="kin-hw-stat__value-row">
            {costSummary.citedSubtotal !== null ? (
              <>
                <span className="kin-hw-mono">
                  {formatMoney(costSummary.citedSubtotal, costSummary.currency)}
                </span>
                <ValueBadge
                  kind="cite"
                  aria-label="BOM 확정 인용가 출처 확인"
                  onClick={() =>
                    onInspect({
                      label: "BOM 확정 인용가 합계",
                      valueText: formatMoney(costSummary.citedSubtotal ?? 0, costSummary.currency),
                      badge: "cite",
                      sourceRef: ALL_PRICED_ONLY_RULE,
                      sourcePath: "bom.cost.cited_subtotal",
                    })
                  }
                />
              </>
            ) : (
              <span className="kin-hw-tag kin-hw-tag--verify" data-hw-tab-no-price="1">
                {NO_PRICE_LABEL} · {VERIFY_TAG}
              </span>
            )}
          </div>
          <span className="kin-hw-stat__label">
            인용 {costSummary.citedLineCount} · 추정/선언 {costSummary.estimatedOrDeclaredLineCount} ·
            미견적 {costSummary.unpricedLineCount}줄
          </span>
        </div>
      </div>

      <p className="kin-hw-callout__body">{ALL_PRICED_ONLY_RULE}</p>

      {filteredLines.length > 0 ? (
        <div className="kin-hw-table-wrap">
          <table className="kin-hw-table" aria-label="BOM 상세 표" data-hw-tab-bom-table="1">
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
              {filteredLines.map((line) => {
                const unpriced = isBomLineUnpriced(line);
                const pricedBadge: Exclude<CostLineBadge, "unpriced"> | null =
                  unpriced || line.costBadge === "unpriced" ? null : line.costBadge;
                return (
                  <tr key={line.lineId} data-hw-tab-bom-row={line.lineId}>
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
                        aria-label={`${line.partName} 값 배지`}
                        onClick={() =>
                          onInspect({
                            label: `${line.partName} (${line.partId})`,
                            valueText: `${formatFixed(line.totalDryMassKg, 4)} kg`,
                            badge: line.weakestBadge,
                            sourceRef: line.sourceRef,
                            sourcePath: `bom.parts[${line.lineId}]`,
                          })
                        }
                      />
                    </td>
                    <td data-hw-tab-bom-cost={line.lineId}>
                      {unpriced || pricedBadge === null || line.extendedCost === null ? (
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
                            aria-label={`${line.partName} 견적 배지`}
                            onClick={() =>
                              onInspect({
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
                        {isBomLineSourcingRequired(line) ? (
                          <span className="kin-hw-tag kin-hw-tag--verify">
                            {SOURCING_REQUIRED_LABEL}
                          </span>
                        ) : null}
                        {line.catalogDiffers ? (
                          <span className="kin-hw-tag kin-hw-tag--verify">
                            {CATALOG_MISMATCH_LABEL}
                          </span>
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
      ) : (
        <div className="kin-hw-callout" data-hw-tab-bom-empty-filter="1">
          <p className="kin-hw-callout__body">선택한 필터 조건에 해당하는 BOM 줄이 없습니다.</p>
        </div>
      )}
    </div>
  );
}

function FulfillmentSubView({
  spec,
  filter,
  onChangeFilter,
  candidates,
  onInspect,
}: SharedSubViewContext & {
  readonly filter: FulfillmentFilterMode;
  readonly onChangeFilter: (next: FulfillmentFilterMode) => void;
  readonly candidates: readonly SubstitutionCandidateView[];
}): ReactElement {
  const counts = useMemo(
    () => summarizeFulfillmentChecks(spec.bomFulfillment.actuatorChecks),
    [spec.bomFulfillment.actuatorChecks],
  );
  const filteredChecks = useMemo(
    () => filterFulfillmentChecks(spec.bomFulfillment.actuatorChecks, filter),
    [spec.bomFulfillment.actuatorChecks, filter],
  );

  const filterButtons: readonly {
    readonly id: FulfillmentFilterMode;
    readonly label: string;
    readonly count: number;
  }[] = [
    { id: "all", label: "전체", count: counts.total },
    { id: "met", label: "● 충족", count: counts.met },
    { id: "unmet", label: "■ 미충족", count: counts.unmet },
    { id: "sourcing_required", label: `○ ${SOURCING_REQUIRED_LABEL}`, count: counts.sourcingRequired },
  ];

  return (
    <div className="kin-hw-tab__card" data-hw-tab-view="fulfillment">
      <div className="kin-hw-tab__filters">
        <div className="kin-hw-tab__filter-group" role="group" aria-label="충족도 필터">
          {filterButtons.map((btn) => (
            <button
              key={btn.id}
              type="button"
              className="kin-hw-tab__chip"
              aria-pressed={filter === btn.id}
              data-hw-fulfillment-filter={btn.id}
              onClick={() => onChangeFilter(btn.id)}
            >
              <span>{btn.label}</span>
              <span className="kin-hw-mono">{btn.count}</span>
            </button>
          ))}
        </div>
        <span className="kin-hw-section__summary">
          요구(시뮬) × 여유 계수(기본값) vs 카탈로그 사양(인용)
        </span>
      </div>

      {/* Actuator fulfillment table */}
      {filteredChecks.length > 0 ? (
        <div className="kin-hw-table-wrap">
          <table className="kin-hw-table" aria-label="카탈로그 충족도 비교" data-hw-tab-fulfillment-table="1">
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
              {filteredChecks.map((row) => {
                const statusMeta = fulfillmentStatusMeta(row.status);
                return (
                  <tr key={row.checkId} data-hw-tab-fulfillment-row={row.checkId}>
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
                          onInspect({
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
                          onInspect({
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
                              onInspect({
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
                      <span
                        className={`kin-hw-tag${row.status === "sourcing_required" ? " kin-hw-tag--verify" : ""}`}
                        data-hw-tab-fulfillment-status={row.status}
                      >
                        {statusMeta.glyph} {statusMeta.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="kin-hw-callout">
          <p className="kin-hw-callout__body">표시할 구동 부품 충족도 항목이 없습니다.</p>
        </div>
      )}

      {/* Honest substitution candidates (HW-01b): ZERO auto-substitution */}
      <div className="kin-hw-callout kin-hw-callout--info" data-hw-tab-substitution-section="1">
        <p className="kin-hw-callout__title">대체 후보 비교 (HW-01b · 자동 대체 없음)</p>
        <p className="kin-hw-callout__body">{NO_AUTO_SUBSTITUTION_NOTICE}</p>
        {candidates.length > 0 ? (
          <div className="kin-hw-tab__candidates">
            {candidates.map((cand) => (
              <div
                key={cand.candidateId}
                className="kin-hw-tab__candidate-card"
                data-hw-candidate={cand.candidateId}
              >
                <div className="kin-hw-stat__value-row">
                  <strong>{cand.candidateName}</strong>
                  <span className="kin-hw-tag">
                    {cand.meetsRequirement ? "● 요구 충족" : "■ 요구 미달"}
                  </span>
                </div>
                <span className="kin-hw-panel__meta">
                  {cand.catalogPartId} · 대상 {cand.forCheckId}
                </span>
                <div className="kin-hw-stat__value-row">
                  <span className="kin-hw-mono">
                    {formatFixed(cand.capacityValue, 2)} {cand.capacityUnit} · Δm{" "}
                    {cand.massDeltaKg >= 0 ? "+" : ""}
                    {formatFixed(cand.massDeltaKg, 3)} kg
                  </span>
                  <ValueBadge
                    kind={cand.badge}
                    aria-label={`${cand.candidateName} 출처 배지`}
                    onClick={() =>
                      onInspect({
                        label: `대체 후보 ${cand.candidateName}`,
                        valueText: `${formatFixed(cand.capacityValue, 2)} ${cand.capacityUnit}`,
                        badge: cand.badge,
                        sourceRef: cand.sourceRef,
                      })
                    }
                  />
                </div>
                {cand.whyRejected ? (
                  <p className="kin-hw-callout__body">미채택 사유: {cand.whyRejected}</p>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <p className="kin-hw-callout__body">
            현재 조건에 등록된 대체 후보가 없습니다. 카탈로그 밖 부품은 {SOURCING_REQUIRED_LABEL}로
            표시됩니다.
          </p>
        )}
      </div>

      {/* Structural hand-calc cross-reference (L0 · 수계산: FEA 필요) */}
      <div className="kin-hw-callout" data-hw-tab-hand-calc-summary="1">
        <div className="kin-hw-subhead">
          <span>구조 수계산 요약 ({HAND_CALC_LABEL})</span>
          <span className="kin-hw-tags">
            <span className="kin-hw-tag kin-hw-tag--l0">L0 해석 계산</span>
            <span className="kin-hw-tag kin-hw-tag--verify">{HAND_CALC_LABEL}</span>
          </span>
        </div>
        {spec.handCalcResults.length > 0 ? (
          <ul className="kin-hw-list">
            {spec.handCalcResults.map((row) => (
              <li key={row.resultId}>
                <span className="kin-hw-mono">{row.jointId}</span> ({row.materialLabel}):{" "}
                {formatFixed(row.peakStressMpa, 1)} / {formatFixed(row.allowableStressMpa, 1)} MPa —{" "}
                {row.outcome === "exceeds_allowable"
                  ? `■ ${HAND_CALC_EXCEEDS_LABEL}`
                  : `● ${HAND_CALC_WITHIN_LABEL}`}
                {row.rigidContactShock ? ` · ${RIGID_CONTACT_SHOCK_NOTICE}` : ""}
              </li>
            ))}
          </ul>
        ) : (
          <p className="kin-hw-callout__body">
            {VERIFY_TAG} 첨부된 구조 수계산 항목이 없습니다.
          </p>
        )}
      </div>
    </div>
  );
}

function ClosedLoopSubView({
  spec,
  massGapItems,
  onInspect,
}: SharedSubViewContext & {
  readonly massGapItems: readonly MassGapItemView[];
}): ReactElement {
  const closedLoopSummary = useMemo(() => summarizeClosedLoop(spec), [spec]);
  const totalUnmodeledFromItems = useMemo(
    () => massGapItems.reduce((acc, item) => acc + item.addedMassKg, 0),
    [massGapItems],
  );

  return (
    <div className="kin-hw-tab__card" data-hw-tab-view="closed_loop">
      <div className="kin-hw-subhead">
        <span>질량 갭 & 폐루프 전후 판정 (HW-04a · HW-04b)</span>
        <span className="kin-hw-tag kin-hw-tag--verify">{MASS_GAP_DOUBLE_COUNT_GUARD_LABEL}</span>
      </div>

      <p className="kin-hw-callout__body">{CLOSED_LOOP_NO_DOUBLE_COUNT_NOTE}</p>

      {/* Declared / Estimated share strip (reported as ratio, never double-counted) */}
      <div className="kin-hw-summary" data-hw-tab-mass-gap-kpis="1">
        <div className="kin-hw-stat">
          <span className="kin-hw-stat__label">원래 건조 / 습윤 질량</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {formatFixed(spec.mass.dryMassTotalKg, 3)} / {formatFixed(spec.mass.wetMassTotalKg, 3)}
            </span>
            <span className="kin-hw-unit">kg</span>
            <ValueBadge
              kind={spec.mass.weakestBadge}
              aria-label="조립 질량 배지"
              onClick={() =>
                onInspect({
                  label: "조립 건조/습윤 질량",
                  valueText: `${formatFixed(spec.mass.dryMassTotalKg, 3)} kg`,
                  badge: spec.mass.weakestBadge,
                  sourceRef: spec.mass.sourceRef,
                })
              }
            />
          </div>
        </div>
        <div className="kin-hw-stat">
          <span className="kin-hw-stat__label">선언·추정 질량 비중 (재합산 금지)</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              {formatPercent(spec.mass.weakEvidenceMassFraction)}
            </span>
            <span className="kin-hw-unit">
              ({formatFixed(spec.mass.weakEvidenceMassKg, 3)} kg)
            </span>
          </div>
        </div>
        <div className="kin-hw-stat">
          <span className="kin-hw-stat__label">미모델 하드웨어 순증분</span>
          <div className="kin-hw-stat__value-row">
            <span className="kin-hw-mono">
              +{formatFixed(
                spec.closedLoop?.addedUnmodeledMassKg ?? totalUnmodeledFromItems,
                2,
              )}{" "}
              kg
            </span>
          </div>
        </div>
      </div>

      {/* Closed-loop lost-feasible / weak-evidence callout */}
      {closedLoopSummary.lostFeasibleCase ? (
        <div
          className="kin-hw-callout kin-hw-callout--warning"
          role="region"
          aria-label="폐루프 성공 사례 상실 안내"
          data-hw-tab-closed-loop-lost="1"
        >
          <p className="kin-hw-callout__title">{closedLoopSummary.headline}</p>
          <p className="kin-hw-callout__body">
            {closedLoopSummary.weakEvidenceNotice
              ? `${closedLoopSummary.weakEvidenceNotice}. 동일 시드와 탐색 예산에서 성공 사례를 잃은 것이며 불가능의 증명이 아닙니다.`
              : "미모델 하드웨어 질량을 더한 재판정에서 필요조건을 충족하지 못했습니다."}
          </p>
        </div>
      ) : null}

      {/* Before / After comparison cards */}
      {spec.closedLoop ? (
        <>
          <div className="kin-hw-compare" data-hw-tab-closed-loop-compare="1">
            <div className="kin-hw-compare__card" data-hw-tab-closed-loop-before="1">
              <span className="kin-hw-stat__label">반영 전 (원래 설계 질량)</span>
              <div className="kin-hw-stat__value-row">
                <span className="kin-hw-mono">
                  {formatFixed(spec.closedLoop.beforeMassKg, 2)} kg
                </span>
                <ValueBadge
                  kind={spec.closedLoop.badge}
                  aria-label="반영 전 판정 배지"
                  onClick={() =>
                    onInspect({
                      label: "폐루프 반영 전 질량·판정",
                      valueText: `${formatFixed(spec.closedLoop!.beforeMassKg, 2)} kg`,
                      badge: spec.closedLoop!.badge,
                      sourceRef: spec.closedLoop!.sourceRef,
                    })
                  }
                />
              </div>
              <EvidenceLevel level="L2" verdict={spec.closedLoop.beforeVerdict} />
              <p className="kin-hw-callout__body">
                {formatVerdictOutcome(
                  spec.closedLoop.beforeVerdict,
                  spec.closedLoop.beforePSuccess,
                  spec.closedLoop.beforeCiLow,
                  spec.closedLoop.beforeCiHigh,
                )}
              </p>
            </div>

            <div className="kin-hw-compare__card" data-hw-tab-closed-loop-after="1">
              <span className="kin-hw-stat__label">
                반영 후 (+{formatFixed(spec.closedLoop.addedUnmodeledMassKg, 2)} kg 순증분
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
                  aria-label="반영 후 판정 배지"
                  onClick={() =>
                    onInspect({
                      label: "폐루프 반영 후 질량·판정",
                      valueText: `${formatFixed(spec.closedLoop!.afterMassKg, 2)} kg`,
                      badge: spec.closedLoop!.badge,
                      sourceRef: spec.closedLoop!.sourceRef,
                    })
                  }
                />
              </div>
              <EvidenceLevel level="L2" verdict={spec.closedLoop.afterVerdict} />
              <p className="kin-hw-callout__body">
                {formatVerdictOutcome(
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
        <div className="kin-hw-callout" data-hw-tab-closed-loop-missing="1">
          <p className="kin-hw-callout__body">
            {VERIFY_TAG} 질량 폐루프 전후 재판정(HW-04b)이 아직 첨부되지 않았습니다.
          </p>
        </div>
      )}

      {/* Optional HW-04a unmodeled hardware mass breakdown table */}
      {massGapItems.length > 0 ? (
        <>
          <h3 className="kin-hw-subhead">
            <span>미모델 하드웨어 질량 순증분 항목 (HW-04a)</span>
            <span className="kin-hw-section__summary">
              합계 +{formatFixed(totalUnmodeledFromItems, 3)} kg
            </span>
          </h3>
          <div className="kin-hw-table-wrap">
            <table className="kin-hw-table" aria-label="미모델 하드웨어 질량 항목" data-hw-tab-mass-gap-table="1">
              <thead>
                <tr>
                  <th scope="col">범주</th>
                  <th scope="col">항목</th>
                  <th scope="col">순증분 [kg]</th>
                  <th scope="col">배지</th>
                  <th scope="col">비고</th>
                </tr>
              </thead>
              <tbody>
                {massGapItems.map((item) => (
                  <tr key={item.itemId} data-hw-mass-gap-row={item.itemId}>
                    <td>{massGapCategoryLabel(item.category)}</td>
                    <td>{item.label}</td>
                    <td className="kin-hw-num">+{formatFixed(item.addedMassKg, 3)}</td>
                    <td>
                      <ValueBadge
                        kind={item.badge}
                        aria-label={`${item.label} 질량 배지`}
                        onClick={() =>
                          onInspect({
                            label: `미모델 하드웨어 ${item.label}`,
                            valueText: `+${formatFixed(item.addedMassKg, 3)} kg`,
                            badge: item.badge,
                            sourceRef: item.sourceRef,
                          })
                        }
                      />
                    </td>
                    <td>{item.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}
    </div>
  );
}

function ExportSubView({
  spec,
  exclusions,
  toleranceClass,
  onChangeToleranceClass,
  onTriggerExport,
  ownsPrimaryAction,
  exportBlocked,
  missingDefs,
  exportPhase,
  lastExportReceipt,
  exportErrorMessage,
  onClearFeedback,
}: SharedSubViewContext & {
  readonly toleranceClass: Iso2768ToleranceClass;
  readonly onChangeToleranceClass: (next: Iso2768ToleranceClass) => void;
  readonly onTriggerExport: (format: HardwareExportFormat) => void;
  readonly ownsPrimaryAction: boolean;
  readonly exportBlocked: boolean;
  readonly missingDefs: readonly string[];
  readonly exportPhase: HardwareTabState["exportPhase"];
  readonly lastExportReceipt: HardwareExportReceipt | null;
  readonly exportErrorMessage: string | null;
  readonly onClearFeedback: () => void;
}): ReactElement {
  const toleranceSelectId = useId();
  const safePreview = useMemo(
    () => buildHardwareTabExportRequest(spec, "cad_step", toleranceClass),
    [spec, toleranceClass],
  );
  const allPartsBlocked = safePreview.includedPartIds.length === 0;
  const exportDisabled = exportBlocked || allPartsBlocked || exportPhase === "exporting";

  return (
    <div className="kin-hw-tab__card" data-hw-tab-view="export">
      {/* Permanent Combat Safety-Line Lock Card (NO bypass toggle, NO checkbox) */}
      <div
        className="kin-hw-callout kin-hw-callout--danger"
        role="region"
        aria-label="대결 부품 내보내기 잠금"
        data-hw-tab-combat-lock="1"
      >
        <p className="kin-hw-callout__title">
          ⊘ 대결 부품 실물 내보내기 영구 잠금 · {exclusions.combatGameOnly.length}건 자동 제외 (우회 불가)
        </p>
        <p className="kin-hw-callout__body">{COMBAT_EXPORT_LOCK_NOTICE}</p>
        {exclusions.combatGameOnly.length > 0 ? (
          <ul className="kin-hw-list" data-hw-tab-combat-list="1">
            {exclusions.combatGameOnly.map((item) => (
              <li key={item.partId}>
                <strong>{item.partName}</strong> ({item.partId}) — {item.reason}
              </li>
            ))}
          </ul>
        ) : (
          <p className="kin-hw-callout__body">
            현재 설계에는 대결 부품이 없으며, 대결 부품이 추가되더라도 모든 실물 내보내기에서
            자동 잠금됩니다.
          </p>
        )}
      </div>

      {/* Visual-only mesh (.glb) warning */}
      {exclusions.visualOnly.length > 0 ? (
        <div
          className="kin-hw-callout kin-hw-callout--warning"
          role="region"
          aria-label="시각 메시 CAD 제외 경고"
          data-hw-tab-visual-lock="1"
        >
          <p className="kin-hw-callout__title">
            ⚠ {VISUAL_MESH_WARNING_LABEL} · {exclusions.visualOnly.length}건 STEP·STL·도면 제외
          </p>
          <p className="kin-hw-callout__body">{VISUAL_MESH_EXCLUSION_DETAIL}</p>
          <ul className="kin-hw-list">
            {exclusions.visualOnly.map((item) => (
              <li key={item.partId}>
                <strong>{item.partName}</strong> ({item.partId}
                {item.assetFile ? `, ${item.assetFile}` : ""})
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {/* Export blocked notice (missing definitions or zero exportable parts) */}
      {exportBlocked ? (
        <div className="kin-hw-callout kin-hw-callout--danger" role="alert" data-hw-tab-export-blocked="1">
          <p className="kin-hw-callout__title">
            정의 없는 부품 {missingDefs.length}건 때문에 내보내기가 차단되어 있습니다
          </p>
          <p className="kin-hw-callout__body">
            누락된 부품 정의({missingDefs.join(", ")})를 해결한 뒤 다시 내보내세요.
          </p>
        </div>
      ) : allPartsBlocked ? (
        <div className="kin-hw-callout kin-hw-callout--danger" role="alert" data-hw-tab-export-all-locked="1">
          <p className="kin-hw-callout__title">내보낼 수 있는 플랫폼 부품이 없습니다</p>
          <p className="kin-hw-callout__body">
            대결 부품(game_only)과 시각 전용 메시(visual_only)를 제외하면 내보낼 제작 부품이
            0건입니다.
          </p>
        </div>
      ) : null}

      {/* Export target cards */}
      <div className="kin-hw-tab__export-grid" data-hw-tab-export-grid="1">
        {/* Spec Sheet Bundle (MD + ZIP) — sole primary CTA when panel owns primary */}
        <div className="kin-hw-tab__export-card">
          <div className="kin-hw-tab__export-card-head">
            <h3 className="kin-hw-tab__export-title">하드웨어 사양서 번들 (MD + ZIP)</h3>
            <p className="kin-hw-tab__export-desc">
              첫 쪽 정직성 배너, BOM, 전력·커넥터·환경표, 수계산, 폐루프 비교, 제외 사유, V5 출처
              원장을 함께 묶습니다.
            </p>
            <span className="kin-hw-panel__meta">
              포함 {safePreview.includedPartIds.length}건 · 대결 제외{" "}
              {safePreview.excludedCombatPartIds.length}건 · 시각 메시 제외{" "}
              {safePreview.excludedVisualMeshPartIds.length}건
            </span>
          </div>
          <div className="kin-hw-tab__actions-row">
            <button
              type="button"
              className={`kin-hw-btn${ownsPrimaryAction ? " kin-hw-btn--primary" : ""}`}
              aria-disabled={exportDisabled ? "true" : undefined}
              data-hw-tab-export="spec_bundle_zip"
              onClick={() => onTriggerExport("spec_bundle_zip")}
            >
              {EXPORT_FORMAT_LABELS.spec_bundle_zip}
            </button>
            <button
              type="button"
              className="kin-hw-btn"
              aria-disabled={exportDisabled ? "true" : undefined}
              data-hw-tab-export="bom_csv"
              onClick={() => onTriggerExport("bom_csv")}
            >
              BOM CSV
            </button>
          </div>
        </div>

        {/* CAD Export (STEP / STL) */}
        <div className="kin-hw-tab__export-card">
          <div className="kin-hw-tab__export-card-head">
            <h3 className="kin-hw-tab__export-title">파라메트릭 CAD 내보내기 (STEP · STL)</h3>
            <p className="kin-hw-tab__export-desc">
              exportable 파라메트릭 부품만 내보냅니다. 대결 부품(game_only)과 시각 메시(.glb)는
              자동 제외됩니다.
            </p>
            <span className="kin-hw-panel__meta">
              대상 부품 {safePreview.includedPartIds.length}건 · {UNVERIFIED_KIT_LABEL}
            </span>
          </div>
          <div className="kin-hw-tab__actions-row">
            <button
              type="button"
              className="kin-hw-btn"
              aria-disabled={exportDisabled ? "true" : undefined}
              data-hw-tab-export="cad_step"
              onClick={() => onTriggerExport("cad_step")}
            >
              STEP (.step)
            </button>
            <button
              type="button"
              className="kin-hw-btn"
              aria-disabled={exportDisabled ? "true" : undefined}
              data-hw-tab-export="cad_stl"
              onClick={() => onTriggerExport("cad_stl")}
            >
              STL (.stl)
            </button>
          </div>
        </div>

        {/* 2D Manufacturing Drawings (SVG + ISO 2768 Fastener Schedule) */}
        <div className="kin-hw-tab__export-card">
          <div className="kin-hw-tab__export-card-head">
            <h3 className="kin-hw-tab__export-title">2D 제작 도면 & 체결표 (HW-08)</h3>
            <p className="kin-hw-tab__export-desc">
              정면·평면·우측 투상도(SVG)와 ISO 2768 일반 공차(기본값)·체결표(추정)를 내보냅니다.
            </p>
            <div className="kin-hw-tab__field-row">
              <label htmlFor={toleranceSelectId} className="kin-hw-tab__label">
                일반 공차 등급
              </label>
              <select
                id={toleranceSelectId}
                className="kin-hw-tab__select"
                value={toleranceClass}
                data-hw-tolerance-select="1"
                onChange={(e) =>
                  onChangeToleranceClass(e.target.value as Iso2768ToleranceClass)
                }
              >
                {(Object.keys(ISO_2768_LABELS) as Iso2768ToleranceClass[]).map((cls) => (
                  <option key={cls} value={cls}>
                    {ISO_2768_LABELS[cls]}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="kin-hw-tab__actions-row">
            <button
              type="button"
              className="kin-hw-btn"
              aria-disabled={exportDisabled ? "true" : undefined}
              data-hw-tab-export="drawings_svg_bundle"
              onClick={() => onTriggerExport("drawings_svg_bundle")}
            >
              {EXPORT_FORMAT_LABELS.drawings_svg_bundle}
            </button>
          </div>
        </div>
      </div>

      {/* Export feedback banners */}
      {exportPhase === "succeeded" && lastExportReceipt ? (
        <div
          className="kin-hw-callout kin-hw-callout--info"
          role="status"
          data-hw-tab-export-receipt="1"
        >
          <div className="kin-hw-popover__head">
            <p className="kin-hw-callout__title">
              내보내기 완료 · {lastExportReceipt.completedAtLabel}
            </p>
            <button
              type="button"
              className="kin-hw-btn kin-hw-btn--ghost"
              onClick={onClearFeedback}
            >
              닫기
            </button>
          </div>
          <p className="kin-hw-callout__body">
            포함 부품 {lastExportReceipt.includedCount}건 · 대결 부품 제외{" "}
            {lastExportReceipt.excludedCombatCount}건 · 시각 메시 제외{" "}
            {lastExportReceipt.excludedVisualCount}건 · 고위험 키트 제외{" "}
            {lastExportReceipt.excludedHighRiskCount}건
          </p>
          <p className="kin-hw-panel__meta">파일: {lastExportReceipt.files.join(", ")}</p>
        </div>
      ) : null}

      {(exportPhase === "error" || exportPhase === "blocked") && exportErrorMessage ? (
        <div
          className="kin-hw-callout kin-hw-callout--danger"
          role="alert"
          data-hw-tab-export-error="1"
        >
          <div className="kin-hw-popover__head">
            <p className="kin-hw-callout__title">내보내기를 완료하지 못했습니다</p>
            <button
              type="button"
              className="kin-hw-btn kin-hw-btn--ghost"
              onClick={onClearFeedback}
            >
              닫기
            </button>
          </div>
          <p className="kin-hw-callout__body">
            {exportErrorMessage} 설계 데이터는 손실되지 않았습니다.
          </p>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Main interactive component: HardwareTab (SC-14 / HW-06b)
// ---------------------------------------------------------------------------

export function HardwareTab({
  spec,
  substitutionCandidates = [],
  massGapItems = [],
  error = null,
  compact = false,
  ownsPrimaryAction = true,
  initialView = "overview",
  onExport,
  onRetry,
  onInspectEvidence,
}: HardwareTabProps): ReactElement {
  const headingId = useId();
  const [state, dispatch] = useReducer(
    hardwareTabReducer,
    initialView,
    createInitialHardwareTabState,
  );

  useEffect(() => {
    function handleKeyDown(event: globalThis.KeyboardEvent): void {
      if (event.key === "Escape") {
        dispatch({ type: "inspect_evidence", evidence: null });
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  const costSummary = useMemo(
    () =>
      spec
        ? computeHonestCostSummary(spec.bomFulfillment.parts, spec.bomFulfillment.currency)
        : null,
    [spec],
  );
  const exclusions = useMemo(
    () => (spec ? partitionExcludedParts(spec.excludedParts) : null),
    [spec],
  );
  const fulfillmentCounts = useMemo(
    () => (spec ? summarizeFulfillmentChecks(spec.bomFulfillment.actuatorChecks) : null),
    [spec],
  );
  const closedLoopSummary = useMemo(() => summarizeClosedLoop(spec), [spec]);

  function handleInspect(info: HardwareEvidenceInspection): void {
    dispatch({ type: "inspect_evidence", evidence: info });
    onInspectEvidence?.(info);
  }

  function handleNavKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const idx = HARDWARE_TAB_VIEWS.indexOf(state.activeView);
    if (idx < 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      const next = HARDWARE_TAB_VIEWS[(idx + 1) % HARDWARE_TAB_VIEWS.length]!;
      dispatch({ type: "set_view", view: next });
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      const prev =
        HARDWARE_TAB_VIEWS[(idx - 1 + HARDWARE_TAB_VIEWS.length) % HARDWARE_TAB_VIEWS.length]!;
      dispatch({ type: "set_view", view: prev });
    } else if (event.key === "Home") {
      event.preventDefault();
      dispatch({ type: "set_view", view: HARDWARE_TAB_VIEWS[0] });
    } else if (event.key === "End") {
      event.preventDefault();
      dispatch({
        type: "set_view",
        view: HARDWARE_TAB_VIEWS[HARDWARE_TAB_VIEWS.length - 1]!,
      });
    }
  }

  async function executeExport(format: HardwareExportFormat): Promise<void> {
    if (!spec) return;
    const missingDefs = spec.missingDefinitionIds ?? [];
    if (missingDefs.length > 0) {
      dispatch({
        type: "export_blocked",
        message: `정의 없는 부품 ${missingDefs.length}건(${missingDefs.join(", ")})을 해결해야 내보낼 수 있습니다.`,
      });
      return;
    }

    const request = buildHardwareTabExportRequest(spec, format, state.toleranceClass);
    if (request.includedPartIds.length === 0) {
      dispatch({
        type: "export_blocked",
        message:
          "대결 부품(game_only)과 시각 전용 메시(visual_only)를 제외하면 내보낼 제작 부품이 없습니다.",
      });
      return;
    }

    dispatch({ type: "export_started" });
    try {
      const returned = onExport ? await onExport(request) : undefined;
      const receipt = returned ?? createDefaultExportReceipt(request);
      dispatch({ type: "export_succeeded", receipt });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "내보내기 도중 알 수 없는 오류가 발생했습니다.";
      dispatch({ type: "export_failed", message: msg });
    }
  }

  function handleSpecPanelExport(payload: ExportActionPayload): void {
    void executeExport(payload.format);
  }

  // Error or Empty state delegates directly to HardwareSpecPanel while preserving L3 + banner
  if (error || !spec || spec.bomFulfillment.totalPartLines === 0 || !costSummary || !exclusions) {
    return (
      <section
        className={`kin-hw-tab${compact ? " kin-hw-tab--compact" : ""}`}
        aria-labelledby={headingId}
        data-hw-tab="sc-14"
        data-hw-tab-state={error ? "error" : "empty"}
      >
        <header className="kin-hw-tab__header">
          <div className="kin-hw-tab__title-group">
            <h1 id={headingId} className="kin-hw-tab__title">
              하드웨어 탭
            </h1>
            <EvidenceLevel level="L3" />
          </div>
        </header>
        <HardwareSpecPanel
          spec={spec}
          error={error}
          compact={compact}
          ownsPrimaryAction={ownsPrimaryAction}
          onRetry={onRetry}
          onInspectEvidence={onInspectEvidence}
        />
      </section>
    );
  }

  const missingDefs = spec.missingDefinitionIds ?? [];
  const exportBlocked = missingDefs.length > 0;
  const sourcingRequiredCount = spec.bomFulfillment.parts.filter(isBomLineSourcingRequired).length;
  const combatLockCount = exclusions.combatGameOnly.length;

  return (
    <section
      className={`kin-hw-tab${compact ? " kin-hw-tab--compact" : ""}`}
      aria-labelledby={headingId}
      data-hw-tab="sc-14"
      data-hw-tab-state="ready"
      data-hw-active-view={state.activeView}
    >
      {/* Top tab header with always-visible L3 "실물 검증 없음" */}
      <header className="kin-hw-tab__header">
        <div className="kin-hw-tab__title-group">
          <h1 id={headingId} className="kin-hw-tab__title">
            하드웨어 탭
          </h1>
          <span className="kin-hw-panel__meta">
            {spec.planet} · #{spec.projectHash.slice(0, 8)}
          </span>
          <EvidenceLevel level="L3" />
        </div>

        <div className="kin-hw-tags">
          {sourcingRequiredCount > 0 ? (
            <span className="kin-hw-tag kin-hw-tag--verify" data-hw-tab-header-sourcing="1">
              {SOURCING_REQUIRED_LABEL} {sourcingRequiredCount}건
            </span>
          ) : null}
          {closedLoopSummary.lostFeasibleCase ? (
            <span className="kin-hw-tag kin-hw-tag--verify" data-hw-tab-header-lost="1">
              폐루프 성공 상실 · 약한 증거
            </span>
          ) : null}
          {combatLockCount > 0 ? (
            <span className="kin-hw-tag kin-hw-tag--locked" data-hw-tab-header-combat-lock="1">
              ⊘ 대결 부품 잠금 {combatLockCount}건
            </span>
          ) : null}
        </div>
      </header>

      {/* Non-dismissible front-page honesty banner on every sub-view */}
      {state.activeView !== "overview" ? (
        <div className="kin-hw-banner" role="note" data-hw-tab-banner="mandatory">
          <p className="kin-hw-banner__text">{SPEC_SHEET_BANNER}</p>
          <p className="kin-hw-banner__sub">{UNVERIFIED_KIT_LABEL}</p>
        </div>
      ) : null}

      {/* Sub-view tablist (BOM / Fulfillment / Mass Gap Closed-Loop / Export / Overview) */}
      <div
        className="kin-hw-tab__nav"
        role="tablist"
        aria-label="하드웨어 탭 하위 보기"
        onKeyDown={handleNavKeyDown}
      >
        {HARDWARE_TAB_VIEWS.map((viewId) => {
          const selected = state.activeView === viewId;
          let badgeText: string | null = null;
          let badgeModifier = "";
          if (viewId === "bom") {
            badgeText = `${spec.bomFulfillment.totalPartLines}`;
            if (sourcingRequiredCount > 0) badgeModifier = " kin-hw-tab__nav-count--warn";
          } else if (viewId === "fulfillment" && fulfillmentCounts) {
            badgeText = `${fulfillmentCounts.met}/${fulfillmentCounts.total}`;
            if (fulfillmentCounts.unmet > 0 || fulfillmentCounts.sourcingRequired > 0) {
              badgeModifier = " kin-hw-tab__nav-count--warn";
            }
          } else if (viewId === "closed_loop" && spec.closedLoop) {
            badgeText = closedLoopSummary.lostFeasibleCase ? "약한 증거" : "유지";
            if (closedLoopSummary.lostFeasibleCase) badgeModifier = " kin-hw-tab__nav-count--warn";
          } else if (viewId === "export" && combatLockCount > 0) {
            badgeText = `⊘ ${combatLockCount}`;
            badgeModifier = " kin-hw-tab__nav-count--lock";
          }

          return (
            <button
              key={viewId}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              className="kin-hw-tab__nav-btn"
              data-hw-tab-nav={viewId}
              onClick={() => dispatch({ type: "set_view", view: viewId })}
            >
              <span>{HARDWARE_TAB_VIEW_LABELS[viewId]}</span>
              {badgeText ? (
                <span className={`kin-hw-tab__nav-count${badgeModifier}`}>{badgeText}</span>
              ) : null}
            </button>
          );
        })}
      </div>

      {/* Shared V5 Provenance Inspection Popover for sub-views (Esc closes) */}
      {state.activeView !== "overview" && state.inspectedEvidence ? (
        <aside
          className="kin-hw-popover"
          role="dialog"
          aria-label="V5 출처 및 근거 정보"
          data-hw-tab-evidence-popover="1"
        >
          <div className="kin-hw-popover__head">
            <strong>
              {state.inspectedEvidence.label} · {state.inspectedEvidence.valueText}
            </strong>
            <button
              type="button"
              className="kin-hw-btn kin-hw-btn--ghost"
              onClick={() => dispatch({ type: "inspect_evidence", evidence: null })}
            >
              닫기
            </button>
          </div>
          <div className="kin-hw-tags">
            <span className="kin-hw-tag">
              배지: {VALUE_BADGE_LABELS[state.inspectedEvidence.badge]}
            </span>
            {state.inspectedEvidence.sourcePath ? (
              <span className="kin-hw-tag">경로: {state.inspectedEvidence.sourcePath}</span>
            ) : null}
          </div>
          <p className="kin-hw-callout__body">출처: {state.inspectedEvidence.sourceRef}</p>
        </aside>
      ) : null}

      {/* Active sub-view panel */}
      <div className="kin-hw-tab__panel" role="tabpanel">
        {state.activeView === "overview" ? (
          <HardwareSpecPanel
            spec={spec}
            compact={compact}
            ownsPrimaryAction={ownsPrimaryAction}
            defaultOpenSection={state.overviewOpenSection}
            onExport={handleSpecPanelExport}
            onRetry={onRetry}
            onInspectEvidence={onInspectEvidence}
          />
        ) : null}

        {state.activeView === "bom" ? (
          <BomSubView
            spec={spec}
            costSummary={costSummary}
            exclusions={exclusions}
            filter={state.bomFilter}
            onChangeFilter={(filter) => dispatch({ type: "set_bom_filter", filter })}
            onInspect={handleInspect}
            onRequestBomCsv={() => {
              void executeExport("bom_csv");
            }}
            exportBlocked={exportBlocked}
          />
        ) : null}

        {state.activeView === "fulfillment" ? (
          <FulfillmentSubView
            spec={spec}
            costSummary={costSummary}
            exclusions={exclusions}
            filter={state.fulfillmentFilter}
            onChangeFilter={(filter) => dispatch({ type: "set_fulfillment_filter", filter })}
            candidates={substitutionCandidates}
            onInspect={handleInspect}
          />
        ) : null}

        {state.activeView === "closed_loop" ? (
          <ClosedLoopSubView
            spec={spec}
            costSummary={costSummary}
            exclusions={exclusions}
            massGapItems={massGapItems}
            onInspect={handleInspect}
          />
        ) : null}

        {state.activeView === "export" ? (
          <ExportSubView
            spec={spec}
            costSummary={costSummary}
            exclusions={exclusions}
            toleranceClass={state.toleranceClass}
            onChangeToleranceClass={(toleranceClass) =>
              dispatch({ type: "set_tolerance_class", toleranceClass })
            }
            onTriggerExport={(format) => {
              void executeExport(format);
            }}
            ownsPrimaryAction={ownsPrimaryAction}
            exportBlocked={exportBlocked}
            missingDefs={missingDefs}
            exportPhase={state.exportPhase}
            lastExportReceipt={state.lastExportReceipt}
            exportErrorMessage={state.exportErrorMessage}
            onClearFeedback={() => dispatch({ type: "clear_export_feedback" })}
            onInspect={handleInspect}
          />
        ) : null}
      </div>
    </section>
  );
}
