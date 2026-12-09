import type { Badge, Source } from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useState } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  StrengthBarsSvg,
  WarningIcon,
} from "../../icons.tsx";
import {
  formatCoordMeters,
  formatInertiaEntry,
  formatRigidNumber,
  formatVolumeM3,
} from "../../inspector/contract.ts";
import {
  formatElapsedSeconds,
  formatPreviousInvalidatedVerdict,
  formatProbabilityPercent,
  formatCiBracket,
  VERDICT_CARD_COPY,
  type VerdictStatusDescriptor,
} from "../../verdict/card.ts";
import {
  SC11_XR_INSPECTOR_METRICS,
  XR_INSPECTOR_COPY,
  XR_INSPECTOR_UI_PROVENANCE,
  type XRInspectorBadgeInspection,
  type XRInspectorExpandableSection,
  type XRInspectorSummaryInput,
  type XRInspectorSummaryViewModel,
} from "./contract.ts";
import { buildXRInspectorSummaryViewModel } from "./viewModel.ts";
import "./inspector-summary.css";

/**
 * Self-contained React WebXR Spatial Inspector Summary & Evidence Badge (`XR-03b`, Issue #215).
 *
 * Implements the Information Panel (`정보 패널`) in `design/briefs/sc-11.md` (S1, S6, S7, S8, S9,
 * S16; §0, §2.1, §3, §4, §6):
 * - Always-visible Evidence Strip (`증거 띠`: 4-slot strength bars + L0~L3/none code + fixed phrase)
 *   and always-visible L3 `"실물 검증 없음 (실측 0건)"` row (`color.evidence.none`).
 * - Selected part summary (SC-11 S6): selected part mass & material/density, local CoM, assembly
 *   total mass & CoM, every value with explicit SI unit and clickable V5 `ValueBadge`.
 * - Read-only progressive disclosure (`"더 보기 · 관성, 관절 N, 액추에이터 M (데스크톱에서 편집)"`,
 *   `"민감도"`, `"가정표"`, `"이 모델이 보지 않는 것"`, `"실행 정보"`) with at most ONE section open
 *   at a time (SC-11 §0 #5).
 * - Identical verdict phrasing to desktop `VerdictCard` (`J-04a` #171) across all 4 asymmetric
 *   outcomes (`FEASIBLE_FOUND`, `INFEASIBLE_NECESSARY_CONDITION`, `NOT_FOUND_IN_BUDGET`,
 *   `OUT_OF_MODEL`) plus running, invalid, offline/stale, error, L0, and L1 states.
 * - Zero `primary` buttons (`SC-11 §0 #3`), non-head-locked world-anchored panel (`headLocked: false`),
 *   all interactive targets >= 48 × 48 px (`SC-11 §2.1`).
 */

const BADGE_HONESTY_NOTES: Readonly<Record<ValueBadgeKind, string>> = Object.freeze({
  sim: "엔진 해석 계산 또는 몬테카를로 시뮬레이션으로 얻은 값입니다.",
  cite: "출처와 위치가 기록된 인용 값입니다.",
  default: "사용자가 정하지 않아 시스템이 넣은 기본값입니다. 이 설계에 맞는지 확인된 적이 없습니다.",
  declared: "사용자가 직접 선언한 값입니다. 판정은 이 선언만큼만 맞습니다.",
  estimate: "근사 추정 값입니다.",
});

function VerdictStatusGlyph({
  kind,
}: {
  readonly kind: VerdictStatusDescriptor["glyphKind"];
}): ReactElement {
  const common = {
    width: 14,
    height: 14,
    viewBox: "0 0 12 12",
    "aria-hidden": true as const,
  };
  switch (kind) {
    case "filled_circle":
      return (
        <svg {...common}>
          <circle cx="6" cy="6" r="4.5" fill="currentColor" />
        </svg>
      );
    case "slashed_circle":
      return (
        <svg {...common} fill="none" stroke="currentColor" strokeWidth="1.4">
          <circle cx="6" cy="6" r="4.5" />
          <path d="M2.8 9.2l6.4-6.4" />
        </svg>
      );
    case "dashed_circle":
      return (
        <svg {...common} fill="none" stroke="currentColor" strokeWidth="1.4" strokeDasharray="2 2">
          <circle cx="6" cy="6" r="4.5" />
        </svg>
      );
    case "square":
      return (
        <svg {...common} fill="none" stroke="currentColor" strokeWidth="1.4">
          <path d="M1.5 1.5h9v9h-9z" />
        </svg>
      );
  }
}

function renderValueBadge(params: {
  readonly badge: Badge;
  readonly stale?: boolean;
  readonly modifier?: string;
  readonly ariaLabel: string;
  readonly expanded: boolean;
  readonly controlKey: string;
  readonly onClick: () => void;
}): ReactElement {
  const { badge, stale, modifier, ariaLabel, expanded, controlKey, onClick } = params;
  if (badge === "sim") {
    return (
      <ValueBadge
        kind="sim"
        stale={stale}
        modifier={modifier}
        aria-label={ariaLabel}
        aria-expanded={expanded}
        data-xr-control={controlKey}
        onClick={onClick}
      />
    );
  }
  return (
    <ValueBadge
      kind={badge}
      modifier={modifier}
      aria-label={ariaLabel}
      aria-expanded={expanded}
      data-xr-control={controlKey}
      onClick={onClick}
    />
  );
}

export interface XRInspectorSummaryProps {
  /** Input bundle (project, selectedInstanceId, massProperties, assemblyMass, verdict, offline). */
  readonly input: XRInspectorSummaryInput;
  /** Controlled expanded accordion section (at most one open at a time, SC-11 §0 #5). */
  readonly expandedSection?: XRInspectorExpandableSection | null;
  /** Initial expanded section in uncontrolled mode (default `null`, all collapsed). */
  readonly defaultExpandedSection?: XRInspectorExpandableSection | null;
  /** Fired when an expandable detail section is toggled. */
  readonly onExpandedSectionChange?: (section: XRInspectorExpandableSection | null) => void;
  /** Fired when the user closes the selected-part summary (`선택 닫기`). */
  readonly onCloseSelection?: () => void;
  /** Fired whenever the evidence strip or any V5 `ValueBadge` is clicked. */
  readonly onInspectBadge?: (inspection: XRInspectorBadgeInspection) => void;
  /** Fired when the user clicks `"다시 연결"` in the offline strip. */
  readonly onReconnect?: () => void;
  /** Fired when the user clicks `"다시 시도"` in a system error state. */
  readonly onRetryError?: () => void;
  /** Fired when the user clicks `"오류 코드 복사"` in a system error state. */
  readonly onCopyErrorCode?: (code: string) => void;
  /** Announce evidence strip updates to screen readers (`role="status"`). */
  readonly announceStatus?: boolean;
  readonly className?: string;
}

export function XRInspectorSummary({
  input,
  expandedSection,
  defaultExpandedSection = null,
  onExpandedSectionChange,
  onCloseSelection,
  onInspectBadge,
  onReconnect,
  onRetryError,
  onCopyErrorCode,
  announceStatus = false,
  className,
}: XRInspectorSummaryProps): ReactElement {
  const vm: XRInspectorSummaryViewModel = buildXRInspectorSummaryViewModel(input);
  const uid = useId();

  const [internalExpanded, setInternalExpanded] = useState<XRInspectorExpandableSection | null>(
    defaultExpandedSection,
  );
  const [activePopover, setActivePopover] = useState<XRInspectorBadgeInspection | null>(null);
  const [copiedErrorCode, setCopiedErrorCode] = useState(false);

  const activeSection = expandedSection !== undefined ? expandedSection : internalExpanded;

  useEffect(() => {
    setCopiedErrorCode(false);
  }, [vm.verdictVm.error?.code]);

  const toggleSection = (section: XRInspectorExpandableSection): void => {
    const next = activeSection === section ? null : section;
    if (expandedSection === undefined) {
      setInternalExpanded(next);
    }
    onExpandedSectionChange?.(next);
  };

  const inspectTarget = (inspection: XRInspectorBadgeInspection): void => {
    setActivePopover((prev) =>
      prev && prev.controlKey === inspection.controlKey ? null : inspection,
    );
    onInspectBadge?.(inspection);
  };

  const handlePanelKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape" && activePopover) {
      event.stopPropagation();
      setActivePopover(null);
    }
  };

  const { evidenceStrip, verdictVm, selectedPart, assemblyMass } = vm;
  const displayEvidencePhrase = input.narrowEvidence
    ? evidenceStrip.narrowPhrase
    : evidenceStrip.phrase;

  const evidenceBtnClasses = [
    "kin-xr-inspector__evidence-btn",
    `kin-xr-inspector__evidence-btn--${evidenceStrip.tone}`,
    evidenceStrip.isWeakEvidence ? "kin-xr-inspector__evidence-btn--weak" : "",
    evidenceStrip.isInvalid ? "kin-xr-inspector__evidence-btn--invalid" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const openEvidencePopover = (): void => {
    inspectTarget({
      kind: "evidence",
      controlKey: "evidence-strip",
      label: `${evidenceStrip.codeLabel} ${evidenceStrip.nameLabel}`,
      stale: evidenceStrip.isStale,
      lastComputedAt: vm.lastComputedAt,
      evidenceStrip,
      platformSummary: verdictVm.platformSummary,
    });
  };

  const openValuePopover = (params: {
    readonly controlKey: string;
    readonly label: string;
    readonly badge: ValueBadgeKind;
    readonly badgeModifier?: string;
    readonly source?: Source;
    readonly stale?: boolean;
    readonly assumptions?: readonly string[];
    readonly inputBadges?: readonly Badge[];
  }): void => {
    inspectTarget({
      kind: "value",
      controlKey: params.controlKey,
      label: params.label,
      badge: params.badge,
      badgeModifier: params.badgeModifier,
      source: params.source,
      stale: params.stale,
      lastComputedAt: vm.lastComputedAt,
      assumptions: params.assumptions,
      inputBadges: params.inputBadges,
    });
  };

  const renderAccordionHeader = (
    section: XRInspectorExpandableSection,
    label: string,
    countBadge?: string,
  ): ReactElement => {
    const isOpen = activeSection === section;
    const panelId = `${uid}-panel-${section}`;
    return (
      <button
        type="button"
        className="kin-xr-inspector__accordion-btn"
        aria-expanded={isOpen}
        aria-controls={panelId}
        data-xr-accordion={section}
        onClick={() => toggleSection(section)}
      >
        <span>
          {label}
          {countBadge ? ` · ${countBadge}` : ""}
        </span>
        {isOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
      </button>
    );
  };

  // Show the full verdict block whenever there is a selection (SC-11 S6/S7/S8) OR when the verdict
  // phase is beyond idle L0/empty (so L1, L2, running, invalid, error always show full detail).
  const showExpandedVerdictSection =
    vm.hasSelection ||
    verdictVm.phase === "verdict" ||
    verdictVm.phase === "l1_preview" ||
    verdictVm.phase === "running" ||
    verdictVm.phase === "invalid" ||
    verdictVm.phase === "error";

  const rootClasses = ["kin-xr-inspector", className].filter(Boolean).join(" ");

  return (
    <section
      className={rootClasses}
      aria-label={XR_INSPECTOR_COPY.panelAriaLabel}
      data-xr-surface="info-panel"
      data-head-locked="false"
      data-primary-buttons="0"
      data-evidence-level={evidenceStrip.level}
      data-evidence-tone={evidenceStrip.tone}
      data-panel-width-px={SC11_XR_INSPECTOR_METRICS.panelWidthPx}
      data-ui-provenance={XR_INSPECTOR_UI_PROVENANCE.libraryName}
      onKeyDown={handlePanelKeyDown}
    >
      {/* 1. Always-visible Evidence Strip + Always-visible L3 row (SC-11 S1, S9, §0 #6) */}
      <div className="kin-xr-inspector__evidence-block">
        <button
          type="button"
          className={evidenceBtnClasses}
          aria-expanded={activePopover?.controlKey === "evidence-strip"}
          data-xr-control="evidence-strip"
          data-evidence-level={evidenceStrip.level}
          data-evidence-tone={evidenceStrip.tone}
          data-weak-evidence={evidenceStrip.isWeakEvidence ? "true" : "false"}
          onClick={openEvidencePopover}
        >
          <span
            className="kin-xr-inspector__evidence-left"
            role={announceStatus ? "status" : undefined}
          >
            <StrengthBarsSvg filledCount={evidenceStrip.strengthBars} />
            <span className="kin-xr-inspector__evidence-code">{evidenceStrip.codeLabel}</span>
            <span>{evidenceStrip.nameLabel}</span>
            <span className="kin-xr-inspector__evidence-phrase">{displayEvidencePhrase}</span>
          </span>
          {vm.planetLabelKo && (
            <span className="kin-xr-inspector__planet-tag" data-xr-planet={vm.planet ?? undefined}>
              {vm.planetLabelKo}
            </span>
          )}
        </button>

        <div
          className="kin-xr-inspector__l3-row"
          data-xr-l3="always-visible"
          data-evidence-tone="none"
        >
          <StrengthBarsSvg filledCount={0} ariaHidden />
          <span className="kin-xr-inspector__l3-code">{VERDICT_CARD_COPY.l3Code}</span>
          <span>{VERDICT_CARD_COPY.l3Name}</span>
          <span>{evidenceStrip.l3Notice}</span>
        </div>
      </div>

      {/* 2. Engine Offline / Stale Banner (SC-11 S8, design-system.md §7) */}
      {!vm.engineOnline && (
        <div className="kin-xr-inspector__offline-strip" data-xr-offline="true" role="status">
          <div className="kin-xr-inspector__offline-head">
            <span className="kin-xr-inspector__offline-tag">
              <WarningIcon />
              <span>{VERDICT_CARD_COPY.offlineHeading}</span>
            </span>
            {onReconnect && (
              <button
                type="button"
                className="kin-xr-inspector__btn"
                data-xr-control="reconnect"
                onClick={onReconnect}
              >
                {XR_INSPECTOR_COPY.reconnectLabel}
              </button>
            )}
          </div>
          <span className="kin-xr-inspector__offline-meta">
            {VERDICT_CARD_COPY.offlineStalePrefix} {vm.offlineNotice?.lastComputedAtText}
          </span>
        </div>
      )}

      {/* 3. Active Inline Evidence / V5 ValueBadge Provenance Popover (SC-11 S3, S6, S9) */}
      {activePopover && (
        <div
          className="kin-xr-inspector__popover"
          role="region"
          aria-label={`${activePopover.label} 근거`}
          data-xr-popover={activePopover.controlKey}
        >
          <div className="kin-xr-inspector__popover-head">
            <h3 className="kin-xr-inspector__popover-title">{activePopover.label}</h3>
            <button
              type="button"
              className="kin-xr-inspector__btn kin-xr-inspector__btn--ghost"
              aria-label="근거 팝오버 닫기"
              data-xr-control="close-popover"
              onClick={() => setActivePopover(null)}
            >
              <CloseIcon />
            </button>
          </div>

          {activePopover.kind === "evidence" && activePopover.evidenceStrip ? (
            <>
              <p className="kin-xr-inspector__popover-meta">
                단계: {activePopover.evidenceStrip.codeLabel} {activePopover.evidenceStrip.nameLabel}{" "}
                (강도 {activePopover.evidenceStrip.strengthBars}/4)
              </p>
              <p className="kin-xr-inspector__popover-meta">
                근거: {activePopover.evidenceStrip.basisDescription}
              </p>
              <p className="kin-xr-inspector__popover-meta">
                L3 실측: {activePopover.evidenceStrip.l3Notice}
              </p>
              {activePopover.platformSummary && (
                <p className="kin-xr-inspector__popover-meta">
                  플랫폼 태그: {activePopover.platformSummary.shortTag}
                </p>
              )}
              {activePopover.stale && activePopover.lastComputedAt && (
                <p className="kin-xr-inspector__popover-meta">
                  {VERDICT_CARD_COPY.offlineStalePrefix} {activePopover.lastComputedAt}
                </p>
              )}
            </>
          ) : (
            <>
              {activePopover.badge && (
                <p className="kin-xr-inspector__popover-meta">
                  값 배지:{" "}
                  {[
                    activePopover.badgeModifier,
                    VALUE_BADGE_LABELS[activePopover.badge],
                    activePopover.stale ? "오래됨" : undefined,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              )}
              {activePopover.badge && (
                <p className="kin-xr-inspector__popover-meta">
                  {BADGE_HONESTY_NOTES[activePopover.badge]}
                </p>
              )}
              {activePopover.source?.ref && (
                <p className="kin-xr-inspector__popover-meta">출처: {activePopover.source.ref}</p>
              )}
              {activePopover.source?.locator && (
                <p className="kin-xr-inspector__popover-meta">
                  위치: {activePopover.source.locator}
                </p>
              )}
              {activePopover.source?.license && (
                <p className="kin-xr-inspector__popover-meta">
                  라이선스: {activePopover.source.license}
                </p>
              )}
              {activePopover.source?.declared_by && (
                <p className="kin-xr-inspector__popover-meta">
                  선언자: {activePopover.source.declared_by}
                  {activePopover.source.declared_at ? ` (${activePopover.source.declared_at})` : ""}
                </p>
              )}
              {activePopover.inputBadges && activePopover.inputBadges.length > 0 && (
                <p className="kin-xr-inspector__popover-meta">
                  입력 배지:{" "}
                  {activePopover.inputBadges.map((b) => VALUE_BADGE_LABELS[b]).join(", ")}
                </p>
              )}
              {activePopover.assumptions && activePopover.assumptions.length > 0 && (
                <p className="kin-xr-inspector__popover-meta">
                  가정: {activePopover.assumptions.join("; ")}
                </p>
              )}
            </>
          )}
        </div>
      )}

      {/* 4. S1 Empty Selection State (when nothing selected and L0/empty) */}
      {!selectedPart && !showExpandedVerdictSection && (
        <div className="kin-xr-inspector__section" data-xr-state="no-selection">
          <p className="kin-xr-inspector__subtitle">{VERDICT_CARD_COPY.emptyHeading}</p>
          <p className="kin-xr-inspector__readonly-note">{XR_INSPECTOR_COPY.noSelectionHint}</p>
        </div>
      )}

      {/* 5. Selected Part Inspector Summary (SC-11 S6) */}
      {selectedPart && (
        <div
          className="kin-xr-inspector__section"
          data-xr-section="selected-part"
          data-instance-id={selectedPart.instanceId}
        >
          <div className="kin-xr-inspector__part-header">
            <div>
              <h2 className="kin-xr-inspector__title">{selectedPart.headerLabel}</h2>
              <p className="kin-xr-inspector__subtitle">인스턴스 {selectedPart.instanceId}</p>
            </div>
            {onCloseSelection && (
              <button
                type="button"
                className="kin-xr-inspector__btn kin-xr-inspector__btn--ghost"
                aria-label={XR_INSPECTOR_COPY.closeLabel}
                data-xr-control="close-selection"
                onClick={onCloseSelection}
              >
                <CloseIcon />
              </button>
            )}
          </div>

          <div className="kin-xr-inspector__field-list">
            {/* Selected Part Mass */}
            {selectedPart.massDisplay ? (
              <div className="kin-xr-inspector__field-row" data-xr-field="part-mass">
                <span className="kin-xr-inspector__field-label">질량</span>
                <span className="kin-xr-inspector__field-value-group">
                  <span className="kin-xr-inspector__mono">
                    {selectedPart.massDisplay.formattedValue}
                  </span>
                  <span className="kin-xr-inspector__unit">{selectedPart.massDisplay.unit}</span>
                  {renderValueBadge({
                    badge: selectedPart.massDisplay.badge,
                    stale: selectedPart.massDisplay.badge === "sim" && vm.isStale,
                    ariaLabel: `질량 근거 (${VALUE_BADGE_LABELS[selectedPart.massDisplay.badge]})`,
                    expanded: activePopover?.controlKey === "part-mass-badge",
                    controlKey: "part-mass-badge",
                    onClick: () =>
                      openValuePopover({
                        controlKey: "part-mass-badge",
                        label: `${selectedPart.partName} 질량 (${selectedPart.massDisplay!.originLabel})`,
                        badge: selectedPart.massDisplay!.badge,
                        source: selectedPart.massDisplay!.source,
                        stale: selectedPart.massDisplay!.badge === "sim" && vm.isStale,
                        inputBadges: selectedPart.rigid?.inputBadges,
                        assumptions: selectedPart.rigid?.assumptions,
                      }),
                  })}
                </span>
              </div>
            ) : (
              <div className="kin-xr-inspector__field-row" data-xr-field="part-mass-missing">
                <span className="kin-xr-inspector__field-label">질량</span>
                <span className="kin-xr-inspector__readonly-note">
                  {XR_INSPECTOR_COPY.missingMassPropsNotice}
                </span>
              </div>
            )}

            {/* Selected Part Material & Density */}
            {selectedPart.materialDisplay && (
              <div className="kin-xr-inspector__field-row" data-xr-field="part-material">
                <span className="kin-xr-inspector__field-label">재질</span>
                <span className="kin-xr-inspector__field-value-group">
                  <span>{selectedPart.materialDisplay.materialName}</span>
                  {selectedPart.materialDisplay.densityFormatted && (
                    <>
                      <span className="kin-xr-inspector__mono">
                        {selectedPart.materialDisplay.densityFormatted}
                      </span>
                      <span className="kin-xr-inspector__unit">
                        {selectedPart.materialDisplay.densityUnit}
                      </span>
                    </>
                  )}
                  {renderValueBadge({
                    badge: selectedPart.materialDisplay.badge,
                    stale: selectedPart.materialDisplay.badge === "sim" && vm.isStale,
                    ariaLabel: `재질 근거 (${VALUE_BADGE_LABELS[selectedPart.materialDisplay.badge]})`,
                    expanded: activePopover?.controlKey === "part-material-badge",
                    controlKey: "part-material-badge",
                    onClick: () =>
                      openValuePopover({
                        controlKey: "part-material-badge",
                        label: `${selectedPart.partName} 재질 · 밀도`,
                        badge: selectedPart.materialDisplay!.badge,
                        source: selectedPart.materialDisplay!.source,
                        stale: selectedPart.materialDisplay!.badge === "sim" && vm.isStale,
                      }),
                  })}
                </span>
              </div>
            )}

            {/* Selected Part Centre of Mass */}
            {selectedPart.centerOfMassDisplay && (
              <div
                className="kin-xr-inspector__field-row kin-xr-inspector__field-row--stacked"
                data-xr-field="part-com"
              >
                <div className="kin-xr-inspector__field-top">
                  <span className="kin-xr-inspector__field-label">부품 무게중심</span>
                  {renderValueBadge({
                    badge: selectedPart.centerOfMassDisplay.badge,
                    stale: vm.isStale,
                    ariaLabel: "부품 무게중심 근거 (시뮬)",
                    expanded: activePopover?.controlKey === "part-com-badge",
                    controlKey: "part-com-badge",
                    onClick: () =>
                      openValuePopover({
                        controlKey: "part-com-badge",
                        label: `${selectedPart.partName} 무게중심`,
                        badge: selectedPart.centerOfMassDisplay!.badge,
                        source: selectedPart.centerOfMassDisplay!.source,
                        stale: vm.isStale,
                        inputBadges: selectedPart.rigid?.inputBadges,
                      }),
                  })}
                </div>
                <div className="kin-xr-inspector__com-grid">
                  <div className="kin-xr-inspector__com-axis">
                    <span className="kin-xr-inspector__unit">x</span>
                    <span className="kin-xr-inspector__mono">
                      {selectedPart.centerOfMassDisplay.xText}
                    </span>
                    <span className="kin-xr-inspector__unit">m</span>
                  </div>
                  <div className="kin-xr-inspector__com-axis">
                    <span className="kin-xr-inspector__unit">y</span>
                    <span className="kin-xr-inspector__mono">
                      {selectedPart.centerOfMassDisplay.yText}
                    </span>
                    <span className="kin-xr-inspector__unit">m</span>
                  </div>
                  <div className="kin-xr-inspector__com-axis">
                    <span className="kin-xr-inspector__unit">z</span>
                    <span className="kin-xr-inspector__mono">
                      {selectedPart.centerOfMassDisplay.zText}
                    </span>
                    <span className="kin-xr-inspector__unit">m</span>
                  </div>
                </div>
                <span className="kin-xr-inspector__subtitle">
                  {selectedPart.centerOfMassDisplay.frameLabel}
                </span>
              </div>
            )}

            {/* Assembly Total Mass & World CoM */}
            {assemblyMass ? (
              <>
                <div className="kin-xr-inspector__field-row" data-xr-field="total-mass">
                  <span className="kin-xr-inspector__field-label">
                    전체 질량
                    {assemblyMass.isPartial
                      ? ` (${assemblyMass.coveredInstanceCount}/${assemblyMass.instanceCount})`
                      : ""}
                  </span>
                  <span className="kin-xr-inspector__field-value-group">
                    <span className="kin-xr-inspector__mono">{assemblyMass.formattedMass}</span>
                    <span className="kin-xr-inspector__unit">{assemblyMass.unit}</span>
                    {renderValueBadge({
                      badge: assemblyMass.badge,
                      stale: assemblyMass.badge === "sim" && vm.isStale,
                      ariaLabel: `전체 질량 근거 (${VALUE_BADGE_LABELS[assemblyMass.badge]})`,
                      expanded: activePopover?.controlKey === "total-mass-badge",
                      controlKey: "total-mass-badge",
                      onClick: () =>
                        openValuePopover({
                          controlKey: "total-mass-badge",
                          label: "조립체 전체 질량",
                          badge: assemblyMass.badge,
                          source: assemblyMass.source,
                          stale: assemblyMass.badge === "sim" && vm.isStale,
                          inputBadges: assemblyMass.inputBadges,
                        }),
                    })}
                  </span>
                </div>

                {assemblyMass.centerOfMassWorldM && (
                  <div
                    className="kin-xr-inspector__field-row kin-xr-inspector__field-row--stacked"
                    data-xr-field="assembly-com"
                  >
                    <div className="kin-xr-inspector__field-top">
                      <span className="kin-xr-inspector__field-label">전체 무게중심</span>
                      {renderValueBadge({
                        badge: assemblyMass.centerOfMassBadge,
                        stale: assemblyMass.centerOfMassBadge === "sim" && vm.isStale,
                        ariaLabel: `전체 무게중심 근거 (${VALUE_BADGE_LABELS[assemblyMass.centerOfMassBadge]})`,
                        expanded: activePopover?.controlKey === "assembly-com-badge",
                        controlKey: "assembly-com-badge",
                        onClick: () =>
                          openValuePopover({
                            controlKey: "assembly-com-badge",
                            label: "조립체 전체 무게중심",
                            badge: assemblyMass.centerOfMassBadge,
                            source: assemblyMass.centerOfMassSource,
                            stale: assemblyMass.centerOfMassBadge === "sim" && vm.isStale,
                            inputBadges: assemblyMass.inputBadges,
                          }),
                      })}
                    </div>
                    <div className="kin-xr-inspector__com-grid">
                      <div className="kin-xr-inspector__com-axis">
                        <span className="kin-xr-inspector__unit">x</span>
                        <span className="kin-xr-inspector__mono">
                          {formatCoordMeters(assemblyMass.centerOfMassWorldM.x)}
                        </span>
                        <span className="kin-xr-inspector__unit">m</span>
                      </div>
                      <div className="kin-xr-inspector__com-axis">
                        <span className="kin-xr-inspector__unit">y</span>
                        <span className="kin-xr-inspector__mono">
                          {formatCoordMeters(assemblyMass.centerOfMassWorldM.y)}
                        </span>
                        <span className="kin-xr-inspector__unit">m</span>
                      </div>
                      <div className="kin-xr-inspector__com-axis">
                        <span className="kin-xr-inspector__unit">z</span>
                        <span className="kin-xr-inspector__mono">
                          {formatCoordMeters(assemblyMass.centerOfMassWorldM.z)}
                        </span>
                        <span className="kin-xr-inspector__unit">m</span>
                      </div>
                    </div>
                    <span className="kin-xr-inspector__subtitle">
                      {XR_INSPECTOR_COPY.assemblyComFrameLabel}
                    </span>
                  </div>
                )}
              </>
            ) : (
              <div className="kin-xr-inspector__field-row" data-xr-field="total-mass-missing">
                <span className="kin-xr-inspector__field-label">전체 질량</span>
                <span className="kin-xr-inspector__readonly-note">
                  {XR_INSPECTOR_COPY.totalMassMissingNotice}
                </span>
              </div>
            )}
          </div>

          <p className="kin-xr-inspector__readonly-note">{XR_INSPECTOR_COPY.readOnlyNotice}</p>

          {/* Progressive Disclosure: More Details (Inertia, Volume, Joints, Actuators — read-only) */}
          <div className="kin-xr-inspector__accordion">
            {renderAccordionHeader("more_details", selectedPart.moreDetailsHeaderLabel)}
            {activeSection === "more_details" && (
              <div
                id={`${uid}-panel-more_details`}
                className="kin-xr-inspector__accordion-body"
                data-xr-accordion-panel="more_details"
              >
                {selectedPart.rigid ? (
                  <>
                    <div className="kin-xr-inspector__field-row" data-xr-field="part-volume">
                      <span className="kin-xr-inspector__field-label">부피</span>
                      <span className="kin-xr-inspector__field-value-group">
                        <span className="kin-xr-inspector__mono">
                          {formatVolumeM3(selectedPart.rigid.volume.value)}
                        </span>
                        <span className="kin-xr-inspector__unit">
                          {selectedPart.rigid.volume.unit}
                        </span>
                        {renderValueBadge({
                          badge: selectedPart.rigid.volume.badge,
                          stale: selectedPart.rigid.volume.badge === "sim" && vm.isStale,
                          ariaLabel: "부피 근거 (시뮬)",
                          expanded: activePopover?.controlKey === "part-volume-badge",
                          controlKey: "part-volume-badge",
                          onClick: () =>
                            openValuePopover({
                              controlKey: "part-volume-badge",
                              label: `${selectedPart.partName} 부피`,
                              badge: selectedPart.rigid!.volume.badge,
                              source: selectedPart.rigid!.volume.source,
                              stale: selectedPart.rigid!.volume.badge === "sim" && vm.isStale,
                            }),
                        })}
                      </span>
                    </div>

                    <div>
                      <div className="kin-xr-inspector__field-top">
                        <span className="kin-xr-inspector__field-label">
                          관성 텐서 ({selectedPart.rigid.inertia.unit})
                        </span>
                        {renderValueBadge({
                          badge: selectedPart.rigid.inertia.badge,
                          stale: vm.isStale,
                          ariaLabel: "관성 텐서 근거 (시뮬)",
                          expanded: activePopover?.controlKey === "part-inertia-badge",
                          controlKey: "part-inertia-badge",
                          onClick: () =>
                            openValuePopover({
                              controlKey: "part-inertia-badge",
                              label: `${selectedPart.partName} 관성 텐서`,
                              badge: selectedPart.rigid!.inertia.badge,
                              source: selectedPart.rigid!.inertia.source,
                              stale: vm.isStale,
                              inputBadges: selectedPart.rigid!.inputBadges,
                            }),
                        })}
                      </div>
                      <div className="kin-xr-inspector__inertia-grid">
                        {(
                          [
                            ["Ixx", selectedPart.rigid.inertia.ixx],
                            ["Iyy", selectedPart.rigid.inertia.iyy],
                            ["Izz", selectedPart.rigid.inertia.izz],
                            ["Ixy", selectedPart.rigid.inertia.ixy],
                            ["Ixz", selectedPart.rigid.inertia.ixz],
                            ["Iyz", selectedPart.rigid.inertia.iyz],
                          ] as const
                        ).map(([axisLabel, value]) => (
                          <div key={axisLabel} className="kin-xr-inspector__com-axis">
                            <span className="kin-xr-inspector__unit">{axisLabel}</span>
                            <span className="kin-xr-inspector__mono">
                              {formatInertiaEntry(value)}
                            </span>
                            <span className="kin-xr-inspector__unit">kg·m²</span>
                          </div>
                        ))}
                      </div>
                      <span className="kin-xr-inspector__subtitle">
                        {selectedPart.rigid.inertia.frameLabel}
                      </span>
                    </div>
                  </>
                ) : (
                  <p className="kin-xr-inspector__readonly-note">
                    {XR_INSPECTOR_COPY.missingMassPropsNotice}
                  </p>
                )}

                {selectedPart.attachedJointSummaries.length > 0 && (
                  <div>
                    <span className="kin-xr-inspector__field-label">
                      연결된 관절 ({selectedPart.attachedJointSummaries.length})
                    </span>
                    <ul className="kin-xr-inspector__list">
                      {selectedPart.attachedJointSummaries.map((j) => (
                        <li key={j.id} className="kin-xr-inspector__list-item">
                          <span>
                            {j.id} ({j.kindLabel})
                          </span>
                          <span className="kin-xr-inspector__subtitle">↔ {j.peerInstanceId}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {selectedPart.attachedActuatorSummaries.length > 0 && (
                  <div>
                    <span className="kin-xr-inspector__field-label">
                      연결된 액추에이터 ({selectedPart.attachedActuatorSummaries.length})
                    </span>
                    <ul className="kin-xr-inspector__list">
                      {selectedPart.attachedActuatorSummaries.map((act) => (
                        <li key={act.id} className="kin-xr-inspector__list-item">
                          <span>{act.id}</span>
                          <span className="kin-xr-inspector__subtitle">{act.kindLabel}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <p className="kin-xr-inspector__readonly-note">
                  {XR_INSPECTOR_COPY.desktopEditHint}: 질량 선언, 재질 밀도, 관절 한계, 액추에이터
                  스케줄 편집은 데스크톱 인스펙터에서 합니다.
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* 6. Verdict Section — Exact Desktop J-04a Copy & 4 Asymmetric Outcomes (SC-11 S7, S8) */}
      {showExpandedVerdictSection && (
        <div
          className={[
            "kin-xr-inspector__section",
            verdictVm.phase === "invalid" ? "kin-xr-inspector__section--invalid" : "",
            verdictVm.phase === "error" ? "kin-xr-inspector__section--error" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-xr-section="verdict-summary"
          data-verdict-phase={verdictVm.phase}
          data-verdict-status={verdictVm.statusDescriptor?.status ?? undefined}
        >
          {/* 6a. L0 / Empty -> "판정 없음" */}
          {(verdictVm.phase === "l0_precheck" || verdictVm.phase === "empty") && (
            <div className="kin-xr-inspector__verdict-head">
              <span className="kin-xr-inspector__verdict-code">
                {VERDICT_CARD_COPY.emptyHeading}
              </span>
              <p className="kin-xr-inspector__readonly-note">
                {VERDICT_CARD_COPY.l0NotVerdict}
              </p>
            </div>
          )}

          {/* 6b. L1 Single-Run Preview (NEVER a verdict, NEVER p_success) */}
          {verdictVm.phase === "l1_preview" && (
            <div className="kin-xr-inspector__verdict-head" data-xr-l1-preview="true">
              <span className="kin-xr-inspector__verdict-code">
                {VERDICT_CARD_COPY.l1Phrase}
              </span>
              <p className="kin-xr-inspector__readonly-note">
                명목 모델 1회 실행입니다. 판정은 데스크톱 판정 모드에서 몬테카를로로 계산합니다.
              </p>
              {verdictVm.l1Preview?.simTimeS !== undefined && (
                <div className="kin-xr-inspector__field-row">
                  <span className="kin-xr-inspector__field-label">실행 시간</span>
                  <span className="kin-xr-inspector__field-value-group">
                    <span className="kin-xr-inspector__mono">
                      {formatRigidNumber(verdictVm.l1Preview.simTimeS, 2)}
                    </span>
                    <span className="kin-xr-inspector__unit">s</span>
                    {renderValueBadge({
                      badge: "sim",
                      stale: vm.isStale,
                      ariaLabel: "실행 시간 근거 (시뮬)",
                      expanded: activePopover?.controlKey === "l1-time-badge",
                      controlKey: "l1-time-badge",
                      onClick: () =>
                        openValuePopover({
                          controlKey: "l1-time-badge",
                          label: "L1 미리보기 실행 시간",
                          badge: "sim",
                          source: { ref: "L1 명목 모델 1회 실행" },
                          stale: vm.isStale,
                        }),
                    })}
                  </span>
                </div>
              )}
            </div>
          )}

          {/* 6c. Running Monte Carlo Verdict (SC-11 S8) */}
          {verdictVm.phase === "running" && verdictVm.progress && (
            <div className="kin-xr-inspector__verdict-head" data-xr-verdict-running="true">
              <span className="kin-xr-inspector__verdict-code">
                {VERDICT_CARD_COPY.runningHeading}
              </span>
              <p className="kin-xr-inspector__verdict-summary">
                {VERDICT_CARD_COPY.runningBadge}
              </p>
              <div className="kin-xr-inspector__progress-track" role="progressbar"
                aria-valuenow={verdictVm.progress.completedSamples}
                aria-valuemin={0}
                aria-valuemax={verdictVm.progress.totalSamples}
              >
                <div
                  className="kin-xr-inspector__progress-fill"
                  style={{
                    width: `${Math.min(
                      100,
                      Math.max(
                        0,
                        (verdictVm.progress.completedSamples /
                          Math.max(1, verdictVm.progress.totalSamples)) *
                          100,
                      ),
                    ).toFixed(1)}%`,
                  }}
                />
              </div>
              <p className="kin-xr-inspector__subtitle">
                {verdictVm.progress.completedSamples} / {verdictVm.progress.totalSamples} 표본 · 경과{" "}
                {formatElapsedSeconds(verdictVm.progress.elapsedS)}
              </p>
              <p className="kin-xr-inspector__readonly-note">
                {VERDICT_CARD_COPY.runningNotice}
              </p>
            </div>
          )}

          {/* 6d. Invalidated Verdict (SC-11 S8) */}
          {verdictVm.phase === "invalid" && verdictVm.invalidation && (
            <div className="kin-xr-inspector__verdict-head" data-xr-verdict-invalid="true">
              <span className="kin-xr-inspector__verdict-code">
                {VERDICT_CARD_COPY.invalidPhrase}
              </span>
              <p className="kin-xr-inspector__verdict-summary">
                {VERDICT_CARD_COPY.invalidHeading}
              </p>
              <p className="kin-xr-inspector__subtitle">{verdictVm.invalidation.detailKo}</p>
              {formatPreviousInvalidatedVerdict(verdictVm.invalidation) && (
                <p className="kin-xr-inspector__demoted-verdict" data-xr-previous-verdict="demoted">
                  {VERDICT_CARD_COPY.invalidPreviousMeta}:{" "}
                  {formatPreviousInvalidatedVerdict(verdictVm.invalidation)}
                </p>
              )}
            </div>
          )}

          {/* 6e. System Error (SC-11 S8 — never used for physical failure) */}
          {verdictVm.phase === "error" && verdictVm.error && (
            <div className="kin-xr-inspector__verdict-head" data-xr-verdict-error="true">
              <p className="kin-xr-inspector__error-title">{VERDICT_CARD_COPY.errorHeading}</p>
              <p className="kin-xr-inspector__verdict-summary">{verdictVm.error.messageKo}</p>
              <p className="kin-xr-inspector__subtitle">오류 코드: {verdictVm.error.code}</p>
              <p className="kin-xr-inspector__readonly-note">
                {VERDICT_CARD_COPY.errorPreservedNotice}
              </p>
              <div className="kin-xr-inspector__btn-row">
                {onCopyErrorCode && (
                  <button
                    type="button"
                    className="kin-xr-inspector__btn kin-xr-inspector__btn--ghost"
                    data-xr-control="copy-error-code"
                    onClick={() => {
                      onCopyErrorCode(verdictVm.error!.code);
                      setCopiedErrorCode(true);
                    }}
                  >
                    {copiedErrorCode
                      ? XR_INSPECTOR_COPY.copiedCodeLabel
                      : XR_INSPECTOR_COPY.copyCodeLabel}
                  </button>
                )}
                {onRetryError && (
                  <button
                    type="button"
                    className="kin-xr-inspector__btn"
                    data-xr-control="retry-error"
                    onClick={onRetryError}
                  >
                    {VERDICT_CARD_COPY.retryLabel}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* 6f. L2 Verdict (4 Asymmetric Outcomes — exact desktop J-04a phrasing) */}
          {verdictVm.phase === "verdict" && verdictVm.statusDescriptor && (
            <>
              <div className="kin-xr-inspector__verdict-head">
                <div className="kin-xr-inspector__verdict-code-row">
                  <VerdictStatusGlyph kind={verdictVm.statusDescriptor.glyphKind} />
                  <span className="kin-xr-inspector__verdict-code">
                    {verdictVm.statusDescriptor.titleKo}
                  </span>
                  {verdictVm.isWeakEvidence && (
                    <span className="kin-xr-inspector__planet-tag">
                      {VERDICT_CARD_COPY.weakEvidenceTag}
                    </span>
                  )}
                </div>
                <p className="kin-xr-inspector__verdict-summary">
                  {verdictVm.statusDescriptor.summaryKo}
                </p>
              </div>

              {/* Probability & 95% Wilson CI (FEASIBLE_FOUND only) */}
              {verdictVm.wilsonCi ? (
                <div className="kin-xr-inspector__prob-block" data-xr-prob="computed">
                  <div className="kin-xr-inspector__prob-row">
                    <span
                      className={[
                        "kin-xr-inspector__prob-value",
                        vm.isStale ? "kin-xr-inspector__prob-value--stale" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                    >
                      {verdictVm.wilsonCi.percentText}
                    </span>
                    <span className="kin-xr-inspector__mono">
                      {verdictVm.wilsonCi.ciBracketText}
                    </span>
                    {renderValueBadge({
                      badge: "sim",
                      stale: vm.isStale,
                      ariaLabel: "성공 확률 근거 (시뮬)",
                      expanded: activePopover?.controlKey === "verdict-prob-badge",
                      controlKey: "verdict-prob-badge",
                      onClick: () =>
                        openValuePopover({
                          controlKey: "verdict-prob-badge",
                          label: "p_success (95% Wilson 신뢰구간)",
                          badge: "sim",
                          source: {
                            ref: `몬테카를로 표본 n = ${verdictVm.wilsonCi!.nSamples} (성공 ${verdictVm.wilsonCi!.nMet}, 실패 ${verdictVm.wilsonCi!.nFailed})`,
                          },
                          stale: vm.isStale,
                        }),
                    })}
                  </div>
                  <div
                    className="kin-xr-inspector__ci-bar"
                    role="img"
                    aria-label={verdictVm.wilsonCi.barAriaLabel}
                  >
                    <div
                      className="kin-xr-inspector__ci-range"
                      style={{
                        left: `${verdictVm.wilsonCi.ciLeftPercent}%`,
                        width: `${verdictVm.wilsonCi.ciWidthPercent}%`,
                      }}
                    />
                    <div
                      className="kin-xr-inspector__ci-point"
                      style={{ left: `${verdictVm.wilsonCi.pointPercent}%` }}
                    />
                  </div>
                  <span className="kin-xr-inspector__subtitle">
                    {verdictVm.wilsonCi.sampleSummaryText}
                  </span>

                  {/* Sensitivity Rank #1 Headline (FEASIBLE_FOUND) */}
                  {verdictVm.sensitivityHeadlineText && (
                    <div className="kin-xr-inspector__subtitle" data-xr-sensitivity-headline="true">
                      {verdictVm.sensitivityHeaderLabel}: {verdictVm.sensitivityHeadlineText}
                    </div>
                  )}
                </div>
              ) : (
                /* Non-FEASIBLE_FOUND: explicit "확률 미산출 · 이유" and "민감도 미산출 · 이유" */
                <div className="kin-xr-inspector__not-computed" data-xr-prob="not-computed">
                  <span>{verdictVm.probabilityNotComputedText}</span>
                  <span>{verdictVm.sensitivityNotComputedText}</span>
                </div>
              )}

              {/* Outcome-specific mandatory details (design-system.md §5.1 table) */}
              {verdictVm.necessaryCondition && (
                <div className="kin-xr-inspector__field-list" data-xr-necessary-condition="true">
                  <p className="kin-xr-inspector__verdict-summary">
                    {verdictVm.necessaryCondition.summaryKo}
                  </p>
                  <div className="kin-xr-inspector__field-row">
                    <span className="kin-xr-inspector__field-label">필요한 값</span>
                    <span className="kin-xr-inspector__field-value-group">
                      <span className="kin-xr-inspector__mono">
                        {formatRigidNumber(verdictVm.necessaryCondition.requiredValue)}
                      </span>
                      <span className="kin-xr-inspector__unit">
                        {verdictVm.necessaryCondition.requiredUnit}
                      </span>
                      {renderValueBadge({
                        badge: verdictVm.necessaryCondition.requiredBadge,
                        stale: verdictVm.necessaryCondition.requiredBadge === "sim" && vm.isStale,
                        ariaLabel: "필요한 값 근거",
                        expanded: activePopover?.controlKey === "nc-required-badge",
                        controlKey: "nc-required-badge",
                        onClick: () =>
                          openValuePopover({
                            controlKey: "nc-required-badge",
                            label: "필요조건: 필요한 값",
                            badge: verdictVm.necessaryCondition!.requiredBadge,
                            source: verdictVm.necessaryCondition!.requiredSource,
                            stale:
                              verdictVm.necessaryCondition!.requiredBadge === "sim" && vm.isStale,
                          }),
                      })}
                    </span>
                  </div>
                  <div className="kin-xr-inspector__field-row">
                    <span className="kin-xr-inspector__field-label">쓸 수 있는 값</span>
                    <span className="kin-xr-inspector__field-value-group">
                      <span className="kin-xr-inspector__mono">
                        {formatRigidNumber(verdictVm.necessaryCondition.availableValue)}
                      </span>
                      <span className="kin-xr-inspector__unit">
                        {verdictVm.necessaryCondition.availableUnit}
                      </span>
                      {renderValueBadge({
                        badge: verdictVm.necessaryCondition.availableBadge,
                        stale: verdictVm.necessaryCondition.availableBadge === "sim" && vm.isStale,
                        ariaLabel: "쓸 수 있는 값 근거",
                        expanded: activePopover?.controlKey === "nc-available-badge",
                        controlKey: "nc-available-badge",
                        onClick: () =>
                          openValuePopover({
                            controlKey: "nc-available-badge",
                            label: "필요조건: 쓸 수 있는 값",
                            badge: verdictVm.necessaryCondition!.availableBadge,
                            source: verdictVm.necessaryCondition!.availableSource,
                            stale:
                              verdictVm.necessaryCondition!.availableBadge === "sim" && vm.isStale,
                          }),
                      })}
                    </span>
                  </div>
                  <div className="kin-xr-inspector__field-row">
                    <span className="kin-xr-inspector__field-label">여유</span>
                    <span className="kin-xr-inspector__field-value-group">
                      <span className="kin-xr-inspector__mono">
                        {formatRigidNumber(verdictVm.necessaryCondition.marginValue)}
                      </span>
                      <span className="kin-xr-inspector__unit">
                        {verdictVm.necessaryCondition.marginUnit}
                      </span>
                      {renderValueBadge({
                        badge: verdictVm.necessaryCondition.marginBadge,
                        stale: verdictVm.necessaryCondition.marginBadge === "sim" && vm.isStale,
                        ariaLabel: "여유 근거",
                        expanded: activePopover?.controlKey === "nc-margin-badge",
                        controlKey: "nc-margin-badge",
                        onClick: () =>
                          openValuePopover({
                            controlKey: "nc-margin-badge",
                            label: "필요조건 여유",
                            badge: verdictVm.necessaryCondition!.marginBadge,
                            source: verdictVm.necessaryCondition!.marginSource,
                            stale:
                              verdictVm.necessaryCondition!.marginBadge === "sim" && vm.isStale,
                          }),
                      })}
                    </span>
                  </div>
                </div>
              )}

              {verdictVm.searchBudget && (
                <div className="kin-xr-inspector__field-list" data-xr-search-budget="true">
                  <div className="kin-xr-inspector__field-row">
                    <span className="kin-xr-inspector__field-label">쓴 탐색 예산</span>
                    <span className="kin-xr-inspector__field-value-group">
                      <span className="kin-xr-inspector__mono">
                        {verdictVm.searchBudget.evaluatedCandidates} /{" "}
                        {verdictVm.searchBudget.maxCandidates}
                      </span>
                      <span className="kin-xr-inspector__unit">
                        {verdictVm.searchBudget.unit ?? "후보"}
                      </span>
                      {renderValueBadge({
                        badge: verdictVm.searchBudget.badge,
                        stale: vm.isStale,
                        ariaLabel: "탐색 예산 근거 (시뮬)",
                        expanded: activePopover?.controlKey === "search-budget-badge",
                        controlKey: "search-budget-badge",
                        onClick: () =>
                          openValuePopover({
                            controlKey: "search-budget-badge",
                            label: "쓴 탐색 예산",
                            badge: verdictVm.searchBudget!.badge,
                            source: {
                              ref: `탐색 후보 ${verdictVm.searchBudget!.evaluatedCandidates}/${verdictVm.searchBudget!.maxCandidates}`,
                            },
                            stale: vm.isStale,
                          }),
                      })}
                    </span>
                  </div>
                  <p className="kin-xr-inspector__readonly-note">
                    {VERDICT_CARD_COPY.weakEvidenceNotice}
                  </p>
                </div>
              )}

              {verdictVm.outOfModel && (
                <div className="kin-xr-inspector__field-list" data-xr-out-of-model="true">
                  <span className="kin-xr-inspector__verdict-code">
                    {verdictVm.outOfModel.titleKo} ({verdictVm.outOfModel.code})
                  </span>
                  <p className="kin-xr-inspector__readonly-note">
                    {verdictVm.outOfModel.detailKo}
                  </p>
                </div>
              )}

              {/* Collapsible Sensitivity Accordion (FEASIBLE_FOUND with items) */}
              {verdictVm.sensitivityItems.length > 0 && (
                <div className="kin-xr-inspector__accordion">
                  {renderAccordionHeader(
                    "sensitivity",
                    verdictVm.sensitivityHeaderLabel,
                    `${verdictVm.sensitivityItems.length}개`,
                  )}
                  {activeSection === "sensitivity" && (
                    <div
                      id={`${uid}-panel-sensitivity`}
                      className="kin-xr-inspector__accordion-body"
                      data-xr-accordion-panel="sensitivity"
                    >
                      <ul className="kin-xr-inspector__list">
                        {verdictVm.sensitivityItems.map((item) => (
                          <li key={item.key} className="kin-xr-inspector__list-item">
                            <div>
                              <div>{item.label}</div>
                              <div className="kin-xr-inspector__subtitle">
                                {item.perturbationText} · n = {item.nSamples}
                              </div>
                            </div>
                            <span className="kin-xr-inspector__field-value-group">
                              <span className="kin-xr-inspector__mono">
                                {formatProbabilityPercent(item.pSuccess)}{" "}
                                {formatCiBracket(item.ciLow, item.ciHigh)}
                              </span>
                              {renderValueBadge({
                                badge: item.badge,
                                stale: vm.isStale,
                                ariaLabel: `${item.label} 민감도 근거 (시뮬)`,
                                expanded: activePopover?.controlKey === `sens-${item.key}`,
                                controlKey: `sens-${item.key}`,
                                onClick: () =>
                                  openValuePopover({
                                    controlKey: `sens-${item.key}`,
                                    label: `민감도: ${item.label}`,
                                    badge: item.badge,
                                    source: {
                                      ref: `${item.perturbationText}, n = ${item.nSamples}`,
                                    },
                                    stale: vm.isStale,
                                  }),
                              })}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              )}

              {/* Mandatory Assumption Table Accordion (all 4 verdict types, SC-11 §4 & S7) */}
              <div className="kin-xr-inspector__accordion">
                {renderAccordionHeader(
                  "assumptions",
                  VERDICT_CARD_COPY.assumptionsHeading,
                  verdictVm.assumptionCountLabel,
                )}
                {activeSection === "assumptions" && (
                  <div
                    id={`${uid}-panel-assumptions`}
                    className="kin-xr-inspector__accordion-body"
                    data-xr-accordion-panel="assumptions"
                  >
                    {verdictVm.assumptions.length === 0 ? (
                      <p className="kin-xr-inspector__readonly-note">기록된 가정이 없습니다.</p>
                    ) : (
                      <ul className="kin-xr-inspector__list">
                        {verdictVm.assumptions.map((row) => (
                          <li key={row.key} className="kin-xr-inspector__list-item">
                            <div>
                              <div>{row.label}</div>
                              <div className="kin-xr-inspector__subtitle">
                                {row.distributionText}
                              </div>
                            </div>
                            <span className="kin-xr-inspector__field-value-group">
                              <span className="kin-xr-inspector__mono">{row.valueText}</span>
                              {row.unit && (
                                <span className="kin-xr-inspector__unit">{row.unit}</span>
                              )}
                              {renderValueBadge({
                                badge: row.badge,
                                modifier: row.badgeModifier,
                                stale: row.badge === "sim" && vm.isStale,
                                ariaLabel: `${row.label} 가정 근거`,
                                expanded: activePopover?.controlKey === `assumption-${row.key}`,
                                controlKey: `assumption-${row.key}`,
                                onClick: () =>
                                  openValuePopover({
                                    controlKey: `assumption-${row.key}`,
                                    label: `가정: ${row.label}`,
                                    badge: row.badge,
                                    badgeModifier: row.badgeModifier,
                                    source: row.source,
                                    stale: row.badge === "sim" && vm.isStale,
                                  }),
                              })}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <p className="kin-xr-inspector__readonly-note">
                      가정 편집은 데스크톱 판정 모드에서 합니다 ({XR_INSPECTOR_COPY.desktopEditHint}).
                    </p>
                  </div>
                )}
              </div>

              {/* Mandatory "이 모델이 보지 않는 것" Accordion (all 4 verdict types, SC-11 §4 & S7) */}
              <div className="kin-xr-inspector__accordion">
                {renderAccordionHeader(
                  "unseen",
                  VERDICT_CARD_COPY.unseenHeading,
                  verdictVm.exclusionCountLabel,
                )}
                {activeSection === "unseen" && (
                  <div
                    id={`${uid}-panel-unseen`}
                    className="kin-xr-inspector__accordion-body"
                    data-xr-accordion-panel="unseen"
                  >
                    <ul className="kin-xr-inspector__list">
                      {verdictVm.exclusions.map((item) => (
                        <li
                          key={`${item.category}-${item.code}-${item.description}`}
                          className="kin-xr-inspector__list-item"
                        >
                          <strong>{item.code}</strong>
                          <span className="kin-xr-inspector__subtitle">{item.description}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              {/* Execution Info Accordion (Seed, Platform Tag, Elapsed Time) */}
              <div className="kin-xr-inspector__accordion">
                {renderAccordionHeader(
                  "execution",
                  VERDICT_CARD_COPY.executionHeading,
                  verdictVm.executionSubtitle,
                )}
                {activeSection === "execution" && (
                  <div
                    id={`${uid}-panel-execution`}
                    className="kin-xr-inspector__accordion-body"
                    data-xr-accordion-panel="execution"
                  >
                    {verdictVm.execution.seed !== null && (
                      <div className="kin-xr-inspector__list-item">
                        <span>시드</span>
                        <span className="kin-xr-inspector__mono">{verdictVm.execution.seed}</span>
                      </div>
                    )}
                    {verdictVm.execution.elapsedS !== null && (
                      <div className="kin-xr-inspector__list-item">
                        <span>소요 시간</span>
                        <span className="kin-xr-inspector__mono">
                          {formatElapsedSeconds(verdictVm.execution.elapsedS)}
                        </span>
                      </div>
                    )}
                    {verdictVm.platformSummary && (
                      <div className="kin-xr-inspector__list-item">
                        <span>플랫폼 태그</span>
                        <span className="kin-xr-inspector__subtitle">
                          {verdictVm.platformSummary.shortTag}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </section>
  );
}
