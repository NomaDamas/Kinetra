/**
 * Material inspector panel (`B-06b`, issue #116; approved design `SC-02`).
 *
 * Displays and edits physical material properties and PBR mapping preview for a selected instance:
 * - Material preset selector populated from the built-in 5-material S1 catalog (`material_catalog.json`)
 *   plus any project-defined materials; switching materials emits `add_material_def` (if needed) +
 *   `set_instance_material` so the server recalculates authoritative mass & inertia (`MassProperties`).
 * - Four physical properties with SI / engineering units, V5 `ValueBadge`, and inline + popover
 *   provenance (`source.ref`, `locator`, `url`, `license`, `declared_by`, `declared_at`):
 *   - Density (`kg/m³`)
 *   - Yield strength (`MPa` / `Pa`) with explicit strength-basis caveat (typical vs. minimum vs.
 *     CFRP tensile fracture strength)
 *   - Elastic modulus (`GPa` / `MPa` / `Pa`)
 *   - Friction coefficient (dimensionless `–`, dry kinetic Coulomb vs. steel)
 * - Live PBR mapping preview (Filament slots -> glTF 2.0 `pbrMetallicRoughness` linear RGB /
 *   three.js `MeshStandardMaterial` / `MeshPhysicalMaterial` + neutral mid-grey fallback for
 *   non-catalog user materials per `pbr.py`).
 * - Zero `primary` buttons inside the inspector panel (SC-02 §0).
 * - Every `ValueBadge` stays clickable even in read-only run mode (V1 / V5).
 */

import type {
  EditCommand,
  Instance,
  MassProperties,
  Material,
  MaterialCatalog,
  PartDef,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon, WarningIcon } from "../icons.tsx";
import { formatInertiaEntry, formatRigidNumber } from "./contract.ts";
import {
  BUILTIN_S1_MATERIAL_CATALOG,
  buildMaterialInspectorViewModel,
  buildMaterialPresetOptions,
  createMaterialPropertyOverrideCommands,
  createResetToCatalogMaterialCommands,
  createSelectMaterialPresetCommands,
  findCatalogEntry,
  formatMaterialNumber,
  validateMaterialPropertyInput,
  type MaterialInspectorViewModel,
  type MaterialPropertyKey,
  type MaterialValueEvidence,
  type ModulusDisplayUnit,
  type StrengthDisplayUnit,
} from "./material-contract.ts";

type MaterialAccordionSection = "properties" | "pbr" | null;

export interface MaterialInspectorProps {
  /** Selected instance; `null` renders the SC-02 S5 empty state. */
  readonly instance: Instance | null;
  /** Part definition referenced by `instance.part` (optional when inspecting a material directly). */
  readonly part?: PartDef | null;
  /** Currently assigned material definition (if `null`, resolves from `availableMaterials` or catalog). */
  readonly material?: Material | null;
  /** Authoritative server-computed `MassProperties` for this instance (if available). */
  readonly massProperties?: MassProperties | null;
  /** Available project materials in `project.design.materials`. */
  readonly availableMaterials?: readonly Material[];
  /** Built-in or custom material catalog (defaults to `BUILTIN_S1_MATERIAL_CATALOG`). */
  readonly catalog?: MaterialCatalog;
  /** Display unit for yield strength (defaults to `"MPa"` per SC-02 S2(b)). */
  readonly strengthUnit?: StrengthDisplayUnit;
  /** Display unit for elastic modulus (defaults to `"GPa"`). */
  readonly modulusUnit?: ModulusDisplayUnit;
  /** When true (e.g. run mode), inputs/selects are disabled while ValueBadges stay clickable. */
  readonly readOnly?: boolean;
  /** When false, server-computed mass/inertia impact displays the stale indicator. */
  readonly engineOnline?: boolean;
  /** Optional ISO / formatted timestamp for the last server calculation. */
  readonly lastComputedAt?: string | null;
  /** Author identifier written to `Source.declared_by` on user property overrides. */
  readonly declaredBy?: string;
  /** Timestamp supplier for deterministic command generation in tests. */
  readonly nowIso?: () => string;
  /** Called whenever a material switch or property override emits protocol `EditCommand`s. */
  readonly onEmitCommands?: (commands: readonly EditCommand[]) => void;
  /** Optional callback fired when any `ValueBadge` is clicked (in addition to inline popover). */
  readonly onInspectBadge?: (evidence: MaterialValueEvidence) => void;
  /** Optional panel collapse callback (SC-02 header control). */
  readonly onCollapse?: () => void;
  /** Optional initial open accordion section (defaults to `"properties"` so properties are immediately visible). */
  readonly initialOpenSection?: MaterialAccordionSection;
}

function LockIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 5.5h7v5h-7zM4 5.5V4a2 2 0 0 1 4 0v1.5" />
    </svg>
  );
}

function MaterialFieldBadge({
  kind,
  stale = false,
  ctl,
  ariaLabel,
  expanded,
  onClick,
}: {
  readonly kind: MaterialValueEvidence["badge"];
  readonly stale?: boolean;
  readonly ctl: string;
  readonly ariaLabel: string;
  readonly expanded: boolean;
  readonly onClick: () => void;
}): ReactElement {
  if (kind === "sim") {
    return (
      <ValueBadge
        kind="sim"
        stale={stale}
        data-ctl={ctl}
        data-badge-kind={kind}
        aria-haspopup="dialog"
        aria-expanded={expanded}
        aria-label={ariaLabel}
        onClick={onClick}
      />
    );
  }
  return (
    <ValueBadge
      kind={kind}
      data-ctl={ctl}
      data-badge-kind={kind}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-label={ariaLabel}
      onClick={onClick}
    />
  );
}

interface MaterialEvidencePopoverProps {
  readonly evidence: MaterialValueEvidence;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onResetToCatalog?: () => void;
}

function MaterialEvidencePopover({
  evidence,
  readOnly,
  onClose,
  onResetToCatalog,
}: MaterialEvidencePopoverProps): ReactElement {
  const badgeLabel = VALUE_BADGE_LABELS[evidence.badge];

  return (
    <div
      className="kin-material-popover"
      role="dialog"
      aria-label={`${evidence.fieldLabel} 출처 근거`}
      data-material-popover="1"
      data-popover-field={evidence.fieldKey}
      data-popover-badge={evidence.badge}
    >
      <div className="kin-material-popover__head">
        <span className="kin-material-popover__title">
          {evidence.fieldLabel} · {badgeLabel}
        </span>
        <button
          type="button"
          className="kin-material-inspector__icon-btn"
          aria-label="근거 닫기"
          data-ctl="근거 닫기"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      <dl className="kin-material-popover__dl">
        <div className="kin-material-popover__item">
          <dt className="kin-material-popover__dt">출처</dt>
          <dd className="kin-material-popover__dd">{evidence.source.ref}</dd>
        </div>
        {evidence.source.locator && (
          <div className="kin-material-popover__item">
            <dt className="kin-material-popover__dt">위치</dt>
            <dd className="kin-material-popover__dd">{evidence.source.locator}</dd>
          </div>
        )}
        {evidence.source.url && (
          <div className="kin-material-popover__item">
            <dt className="kin-material-popover__dt">문서 링크</dt>
            <dd className="kin-material-popover__dd">
              <a
                className="kin-material-popover__link"
                href={evidence.source.url}
                target="_blank"
                rel="noopener noreferrer"
              >
                {evidence.source.url}
              </a>
            </dd>
          </div>
        )}
        {evidence.source.license && (
          <div className="kin-material-popover__item">
            <dt className="kin-material-popover__dt">라이선스</dt>
            <dd className="kin-material-popover__dd">{evidence.source.license}</dd>
          </div>
        )}
        {evidence.source.declared_by && (
          <div className="kin-material-popover__item">
            <dt className="kin-material-popover__dt">선언자</dt>
            <dd className="kin-material-popover__dd">
              {evidence.source.declared_by}
              {evidence.source.declared_at ? ` · ${evidence.source.declared_at}` : ""}
            </dd>
          </div>
        )}
        {evidence.caveat && (
          <div className="kin-material-popover__item">
            <dt className="kin-material-popover__dt">주의</dt>
            <dd className="kin-material-popover__dd">{evidence.caveat}</dd>
          </div>
        )}
      </dl>

      {evidence.canResetToCatalog && onResetToCatalog && !readOnly && (
        <div>
          <button
            type="button"
            className="kin-material-secondary-btn"
            data-ctl="카탈로그 기본값으로 복원"
            onClick={onResetToCatalog}
          >
            카탈로그 인용값으로 복원
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Material inspector panel (`B-06b`).
 */
export function MaterialInspector({
  instance,
  part = null,
  material = null,
  massProperties = null,
  availableMaterials = [],
  catalog = BUILTIN_S1_MATERIAL_CATALOG,
  strengthUnit = "MPa",
  modulusUnit = "GPa",
  readOnly = false,
  engineOnline = true,
  lastComputedAt = null,
  declaredBy = "studio-user",
  nowIso = () => new Date().toISOString(),
  onEmitCommands,
  onInspectBadge,
  onCollapse,
  initialOpenSection = "properties",
}: MaterialInspectorProps): ReactElement {
  const idPrefix = useId();
  const [openSection, setOpenSection] = useState<MaterialAccordionSection>(initialOpenSection);
  const [activeEvidence, setActiveEvidence] = useState<MaterialValueEvidence | null>(null);
  const [lastEditNote, setLastEditNote] = useState<string | null>(null);

  const presetOptions = useMemo(
    () => buildMaterialPresetOptions(availableMaterials, catalog),
    [availableMaterials, catalog],
  );

  const resolvedMaterial = useMemo<Material | null>(() => {
    if (material) return material;
    const matId = instance?.material ?? null;
    if (!matId) return null;
    return (
      availableMaterials.find((m) => m.id === matId) ??
      findCatalogEntry(matId, catalog)?.material ??
      null
    );
  }, [material, instance?.material, availableMaterials, catalog]);

  const vm = useMemo<MaterialInspectorViewModel | null>(() => {
    if (!resolvedMaterial) return null;
    return buildMaterialInspectorViewModel({
      material: resolvedMaterial,
      instance,
      part,
      massProperties,
      strengthUnit,
      modulusUnit,
      catalog,
    });
  }, [resolvedMaterial, instance, part, massProperties, strengthUnit, modulusUnit, catalog]);

  const [drafts, setDrafts] = useState<Record<MaterialPropertyKey, string>>({
    density: vm?.properties.density.formattedValue ?? "",
    yield_strength: vm?.properties.yield_strength.formattedValue ?? "",
    elastic_modulus: vm?.properties.elastic_modulus.formattedValue ?? "",
    friction: vm?.properties.friction.formattedValue ?? "",
  });

  const [errors, setErrors] = useState<Partial<Record<MaterialPropertyKey, string>>>({});

  useEffect(() => {
    if (!vm) return;
    setDrafts({
      density: vm.properties.density.formattedValue,
      yield_strength: vm.properties.yield_strength.formattedValue,
      elastic_modulus: vm.properties.elastic_modulus.formattedValue,
      friction: vm.properties.friction.formattedValue,
    });
    setErrors({});
  }, [
    vm?.material.id,
    vm?.properties.density.formattedValue,
    vm?.properties.yield_strength.formattedValue,
    vm?.properties.elastic_modulus.formattedValue,
    vm?.properties.friction.formattedValue,
  ]);

  useEffect(() => {
    setActiveEvidence(null);
    setLastEditNote(null);
    setOpenSection(initialOpenSection);
  }, [instance?.id, initialOpenSection]);

  const isStale = !engineOnline;
  const existingMaterialIds = useMemo(
    () => availableMaterials.map((m) => m.id),
    [availableMaterials],
  );

  function openOrToggleEvidence(evidence: MaterialValueEvidence): void {
    onInspectBadge?.(evidence);
    setActiveEvidence((prev) => (prev && prev.fieldKey === evidence.fieldKey ? null : evidence));
  }

  function toggleAccordion(section: Exclude<MaterialAccordionSection, null>): void {
    setOpenSection((prev) => (prev === section ? null : section));
  }

  // Empty state when no instance is selected (SC-02 S5)
  if (!instance) {
    return (
      <aside
        className="kin-material-inspector"
        aria-label="재질 인스펙터"
        data-material-inspector="1"
        data-material-state="empty"
      >
        <div className="kin-material-inspector__header">
          <span className="kin-material-inspector__header-title">재질 인스펙터</span>
          {onCollapse && (
            <button
              type="button"
              className="kin-material-inspector__icon-btn"
              data-ctl="패널 접기"
              aria-label="인스펙터 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              <ChevronRightIcon />
            </button>
          )}
        </div>
        <div className="kin-material-empty">
          <h2 className="kin-material-empty__heading">선택한 부품이 없습니다</h2>
          <p className="kin-material-empty__desc">
            뷰포트에서 부품을 고르면 재질 프리셋, 물성 출처, PBR 미리보기가 여기에 표시됩니다.
          </p>
        </div>
      </aside>
    );
  }

  function handlePresetSelect(nextMaterialId: string): void {
    if (!instance || readOnly || !nextMaterialId) return;
    const option = presetOptions.find((o) => o.id === nextMaterialId);
    if (!option) return;
    const commands = createSelectMaterialPresetCommands({
      instanceId: instance.id,
      material: option.material,
      existingProjectMaterialIds: existingMaterialIds,
    });
    setLastEditNote(
      `재질 선택: ${option.displayNameKo} · 서버에서 질량·관성을 다시 계산합니다`,
    );
    setActiveEvidence(null);
    onEmitCommands?.(commands);
  }

  // Unassigned material state: allow selecting from the 5-material S1 catalog
  if (!vm) {
    const selectId = `${idPrefix}-preset-empty`;
    return (
      <aside
        className="kin-material-inspector"
        aria-label="재질 인스펙터"
        data-material-inspector="1"
        data-material-state="unassigned"
        data-instance-id={instance.id}
      >
        <div className="kin-material-inspector__header">
          <span className="kin-material-inspector__header-title">재질 인스펙터</span>
          {onCollapse && (
            <button
              type="button"
              className="kin-material-inspector__icon-btn"
              data-ctl="패널 접기"
              aria-label="인스펙터 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              <ChevronRightIcon />
            </button>
          )}
        </div>
        <div className="kin-material-inspector__subject">
          <h2 className="kin-material-inspector__name">{part?.name ?? instance.id}</h2>
          <span className="kin-material-inspector__kind">· 재질 미지정</span>
        </div>
        <div className="kin-material-inspector__body">
          <div className="kin-material-row" data-material-field="preset">
            <label htmlFor={selectId} className="kin-material-row__label">
              재질
            </label>
            <span className="kin-material-select-wrap">
              <select
                id={selectId}
                data-ctl="재질 선택"
                className="kin-material-select"
                value=""
                disabled={readOnly || presetOptions.length === 0}
                onChange={(e) => handlePresetSelect(e.target.value)}
              >
                <option value="">재질 프리셋을 선택하세요</option>
                {presetOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.displayNameKo}
                  </option>
                ))}
              </select>
              <span className="kin-material-select__chevron" aria-hidden="true">
                <ChevronDownIcon />
              </span>
            </span>
          </div>
          <p className="kin-material-note kin-material-note--full">
            이 인스턴스에 지정된 재질이 없습니다. 카탈로그 재질을 선택하면 물성과 PBR 외형이
            적용되고 질량·관성이 다시 계산됩니다.
          </p>
        </div>
      </aside>
    );
  }

  const currentVm = vm;

  function commitPropertyEdit(key: MaterialPropertyKey): void {
    if (!instance || readOnly) return;
    const validation = validateMaterialPropertyInput(key, drafts[key], {
      strengthUnit,
      modulusUnit,
    });
    if (!validation.valid || validation.siValue === null) {
      setErrors((prev) => ({ ...prev, [key]: validation.error ?? "입력 값이 올바르지 않습니다." }));
      return;
    }
    setErrors((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });

    const field = currentVm.properties[key];
    const commands = createMaterialPropertyOverrideCommands({
      instanceId: instance.id,
      baseMaterial: currentVm.material,
      property: key,
      siValue: validation.siValue,
      existingProjectMaterialIds: existingMaterialIds,
      declaredBy,
      declaredAt: nowIso(),
      catalog,
    });

    const formattedNext = formatMaterialNumber(Number(drafts[key].trim()), 3);
    const recalcSuffix =
      key === "density" && !currentVm.massImpact.isDeclaredMassPart
        ? " · 서버에서 질량·관성 재계산"
        : "";
    setLastEditNote(
      `${field.labelKo}: ${field.formattedValue} → ${formattedNext} ${field.displayUnit === "–" ? "" : field.displayUnit} (사용자 선언${recalcSuffix})`.trim(),
    );
    onEmitCommands?.(commands);
  }

  function handlePropertyKeyDown(
    key: MaterialPropertyKey,
    event: KeyboardEvent<HTMLInputElement>,
  ): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitPropertyEdit(key);
    } else if (event.key === "Escape") {
      event.preventDefault();
      setDrafts((prev) => ({
        ...prev,
        [key]: currentVm.properties[key].formattedValue,
      }));
      setErrors((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  function handleResetToCatalog(): void {
    if (!instance || readOnly || !currentVm.catalogEntry) return;
    const commands = createResetToCatalogMaterialCommands({
      instanceId: instance.id,
      catalogMaterialId: currentVm.catalogEntry.material.id,
      existingProjectMaterialIds: existingMaterialIds,
      catalog,
    });
    if (commands.length === 0) return;
    setActiveEvidence(null);
    setLastEditNote(`카탈로그 인용값으로 복원: ${currentVm.displayNameKo}`);
    onEmitCommands?.(commands);
  }

  const presetSelectId = `${idPrefix}-preset`;
  const propsRegionId = `${idPrefix}-properties`;
  const pbrRegionId = `${idPrefix}-pbr`;

  const propertyOrder: readonly MaterialPropertyKey[] = [
    "density",
    "yield_strength",
    "elastic_modulus",
    "friction",
  ];

  const pbr = currentVm.pbr;
  const swatchGradient = pbr.previewSwatch.isConductor
    ? `radial-gradient(circle at 32% 28%, rgba(255, 255, 255, ${pbr.previewSwatch.highlightOpacity}) 0%, ${pbr.previewSwatch.baseColorHex} ${pbr.previewSwatch.highlightSpreadPct}%, rgba(12, 16, 22, 0.85) 100%)`
    : `radial-gradient(circle at 32% 28%, rgba(255, 255, 255, ${pbr.previewSwatch.highlightOpacity}) 0%, ${pbr.previewSwatch.baseColorHex} ${pbr.previewSwatch.highlightSpreadPct}%, rgba(12, 16, 22, 0.55) 100%)`;

  return (
    <aside
      className="kin-material-inspector"
      aria-label="재질 인스펙터"
      data-material-inspector="1"
      data-material-state="ready"
      data-instance-id={instance.id}
      data-material-id={currentVm.material.id}
      data-catalog-material={currentVm.isCatalogMaterial ? "true" : "false"}
      data-read-only={readOnly ? "true" : "false"}
      data-engine-online={engineOnline ? "true" : "false"}
    >
      {/* Header (fixed outside scroll body) */}
      <div className="kin-material-inspector__header">
        <span className="kin-material-inspector__header-title">재질 인스펙터</span>
        {onCollapse && (
          <button
            type="button"
            className="kin-material-inspector__icon-btn"
            data-ctl="패널 접기"
            aria-label="인스펙터 접기"
            aria-expanded="true"
            onClick={onCollapse}
          >
            <ChevronRightIcon />
          </button>
        )}
      </div>

      {/* Subject title */}
      <div className="kin-material-inspector__subject">
        <h2 className="kin-material-inspector__name">{part?.name ?? instance.id}</h2>
        <span className="kin-material-inspector__kind">· 재질 ({currentVm.displayNameKo})</span>
      </div>

      {/* Scrollable body */}
      <div className="kin-material-inspector__body" data-material-scroll="1">
        {readOnly && (
          <div className="kin-material-inspector__banner" role="note" data-material-banner="readonly">
            <span className="kin-material-inspector__banner-icon">
              <LockIcon />
            </span>
            <span>실행 중에는 재질을 바꿀 수 없습니다. 배지를 누르면 출처 근거를 봅니다.</span>
          </div>
        )}

        {isStale && (
          <div
            className="kin-material-inspector__banner kin-material-inspector__banner--offline"
            role="status"
            data-material-banner="offline"
          >
            <span className="kin-material-inspector__banner-icon">
              <WarningIcon />
            </span>
            <span>
              엔진 연결 끊김. 질량·관성 재계산은 재연결 후 서버에서 갱신됩니다.
            </span>
          </div>
        )}

        {/* Material preset selector (0-step) */}
        <div className="kin-material-row" data-material-field="preset">
          <label
            htmlFor={presetSelectId}
            className={`kin-material-row__label${readOnly ? " kin-material-row__label--disabled" : ""}`}
          >
            재질
          </label>
          <span className="kin-material-select-wrap">
            <select
              id={presetSelectId}
              data-ctl="재질 선택"
              className="kin-material-select"
              value={currentVm.material.id}
              disabled={readOnly || presetOptions.length === 0}
              onChange={(e) => handlePresetSelect(e.target.value)}
            >
              {presetOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.displayNameKo}
                </option>
              ))}
            </select>
            <span className="kin-material-select__chevron" aria-hidden="true">
              <ChevronDownIcon />
            </span>
          </span>

          <MaterialFieldBadge
            kind={currentVm.properties.density.badge}
            ctl="재질 값 배지"
            ariaLabel={`재질 값 배지 ${VALUE_BADGE_LABELS[currentVm.properties.density.badge]}. 누르면 출처를 엽니다`}
            expanded={activeEvidence?.fieldKey === "material_preset"}
            onClick={() =>
              openOrToggleEvidence({
                fieldKey: "material_preset",
                fieldLabel: `재질 (${currentVm.displayNameKo})`,
                badge: currentVm.properties.density.badge,
                source: currentVm.properties.density.source,
                caveat: currentVm.isCatalogMaterial
                  ? "B-07 S1 기본 카탈로그 재료입니다. 물성별 상세 출처는 아래 각 배지에서 확인하세요."
                  : "카탈로그 외 사용자 정의 재질입니다. 외형은 중립 회색 유전체 대체값을 사용합니다.",
                canResetToCatalog: currentVm.isCatalogMaterial && currentVm.hasCustomOverrides,
              })
            }
          />
        </div>

        {/* Mass & inertia recalculation status card */}
        <div
          className="kin-material-impact"
          data-material-mass-impact="1"
          data-recalc-pending={currentVm.massImpact.recalculationPending ? "true" : "false"}
        >
          {currentVm.massImpact.currentMassKg !== null && (
            <div className="kin-material-impact__row">
              <span className="kin-material-impact__label">질량</span>
              <span className="kin-material-impact__val" data-material-impact-mass="1">
                {formatRigidNumber(currentVm.massImpact.currentMassKg)} kg
              </span>
              {currentVm.massImpact.massBadge && currentVm.massImpact.massSource && (
                <MaterialFieldBadge
                  kind={currentVm.massImpact.massBadge}
                  stale={currentVm.massImpact.massBadge === "sim" && (isStale || currentVm.massImpact.recalculationPending)}
                  ctl="재질 질량 배지"
                  ariaLabel={`연동 질량 값 배지 ${VALUE_BADGE_LABELS[currentVm.massImpact.massBadge]}. 누르면 근거를 엽니다`}
                  expanded={activeEvidence?.fieldKey === "recalc_mass"}
                  onClick={() =>
                    openOrToggleEvidence({
                      fieldKey: "recalc_mass",
                      fieldLabel: "질량 · 관성 (서버 재계산)",
                      badge: currentVm.massImpact.massBadge!,
                      source: currentVm.massImpact.massSource!,
                      caveat: lastComputedAt ? `마지막 계산 시각: ${lastComputedAt}` : null,
                    })
                  }
                />
              )}
            </div>
          )}

          {currentVm.massImpact.currentInertiaDiagonal && (
            <div className="kin-material-impact__row">
              <span className="kin-material-impact__label">주관성 (Ixx/Iyy/Izz)</span>
              <span className="kin-material-impact__val" data-material-impact-inertia="1">
                {currentVm.massImpact.currentInertiaDiagonal
                  .map((v) => formatInertiaEntry(v))
                  .join(" / ")}{" "}
                kg·m²
              </span>
            </div>
          )}

          <div className="kin-material-impact__note" data-material-impact-summary="1">
            {currentVm.massImpact.impactSummary}
          </div>
        </div>

        {/* Inline feedback note for committed edit */}
        {lastEditNote && (
          <div className="kin-material-feedback" role="status" data-material-feedback="1">
            <span>{lastEditNote}</span>
          </div>
        )}

        {/* Active V5 evidence popover */}
        {activeEvidence && (
          <MaterialEvidencePopover
            evidence={activeEvidence}
            readOnly={readOnly}
            onClose={() => setActiveEvidence(null)}
            onResetToCatalog={
              activeEvidence.canResetToCatalog ? handleResetToCatalog : undefined
            }
          />
        )}

        <div className="kin-material-divider" />

        {/* Accordion 1: Material physical properties (SC-02 S2(b) "재질 세부") */}
        <button
          type="button"
          className="kin-material-accordion-btn"
          data-ctl="재질 세부"
          aria-expanded={openSection === "properties"}
          aria-controls={propsRegionId}
          onClick={() => toggleAccordion("properties")}
        >
          {openSection === "properties" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>재질 세부</span>
          <span className="kin-material-accordion-btn__hint">밀도 · 강도 · 탄성 · 마찰</span>
        </button>

        {openSection === "properties" && (
          <div
            id={propsRegionId}
            role="region"
            aria-label="재질 세부 물성"
            className="kin-material-card"
            data-material-section="properties"
          >
            <div className="kin-material-card__sub">
              {currentVm.displayNameKo} · 값을 덮어쓰면 이 인스턴스 전용 재질(사용자 선언)으로
              분리됩니다.
            </div>

            {propertyOrder.map((key) => {
              const prop = currentVm.properties[key];
              const inputId = `${idPrefix}-${key}`;
              const fieldError = errors[key] ?? null;

              return (
                <div key={key} data-material-prop={key}>
                  <div className="kin-material-row" data-material-field={key}>
                    <label
                      htmlFor={inputId}
                      className={`kin-material-row__label${readOnly ? " kin-material-row__label--disabled" : ""}`}
                    >
                      {prop.labelKo}
                    </label>
                    <input
                      id={inputId}
                      type="text"
                      inputMode="decimal"
                      data-ctl={`${prop.labelKo} 입력`}
                      data-material-value={key}
                      className={`kin-material-input${fieldError ? " kin-material-input--invalid" : ""}`}
                      value={drafts[key]}
                      disabled={readOnly}
                      aria-invalid={fieldError ? "true" : undefined}
                      onChange={(e) => {
                        const val = e.target.value;
                        setDrafts((prev) => ({ ...prev, [key]: val }));
                        if (fieldError) {
                          setErrors((prev) => {
                            const next = { ...prev };
                            delete next[key];
                            return next;
                          });
                        }
                      }}
                      onKeyDown={(e) => handlePropertyKeyDown(key, e)}
                      onBlur={() => {
                        if (drafts[key].trim() !== prop.formattedValue) {
                          commitPropertyEdit(key);
                        }
                      }}
                    />
                    <span
                      className={`kin-material-row__unit${readOnly ? " kin-material-row__unit--disabled" : ""}`}
                      data-material-unit={key}
                    >
                      {prop.displayUnit}
                    </span>
                    <MaterialFieldBadge
                      kind={prop.badge}
                      ctl={`${prop.labelKo} 배지`}
                      ariaLabel={`${prop.labelKo} 값 배지 ${VALUE_BADGE_LABELS[prop.badge]}. 누르면 출처를 엽니다`}
                      expanded={activeEvidence?.fieldKey === key}
                      onClick={() =>
                        openOrToggleEvidence({
                          fieldKey: key,
                          fieldLabel: prop.labelKo,
                          badge: prop.badge,
                          source: prop.source,
                          caveat: prop.caveat,
                        })
                      }
                    />
                  </div>

                  {/* Per-property provenance line directly visible (DoD: 물성마다 출처가 보인다) */}
                  <div
                    className="kin-material-source-line"
                    data-material-source={key}
                    title={prop.source.ref}
                  >
                    출처: {prop.source.locator ? `${prop.source.locator} — ` : ""}
                    {prop.source.ref}
                  </div>

                  {fieldError && (
                    <div
                      className="kin-material-note kin-material-note--error"
                      role="alert"
                      data-material-error={key}
                    >
                      {fieldError}
                    </div>
                  )}
                </div>
              );
            })}

            <div className="kin-material-note kin-material-note--full" data-material-strength-warning="1">
              {currentVm.strengthWarning}
            </div>
            <div className="kin-material-note kin-material-note--full" data-material-friction-note="1">
              {currentVm.frictionNote}
            </div>
          </div>
        )}

        <div className="kin-material-divider" />

        {/* Accordion 2: PBR mapping preview (Filament -> glTF 2.0 / three.js) */}
        <button
          type="button"
          className="kin-material-accordion-btn"
          data-ctl="PBR 매핑 미리보기"
          aria-expanded={openSection === "pbr"}
          aria-controls={pbrRegionId}
          onClick={() => toggleAccordion("pbr")}
        >
          {openSection === "pbr" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>PBR 매핑 미리보기</span>
          <span className="kin-material-accordion-btn__hint">
            {pbr.slots.base_color.srgb} · {pbr.isCatalogLook ? "카탈로그" : "중립 대체"}
          </span>
        </button>

        {openSection === "pbr" && (
          <div
            id={pbrRegionId}
            role="region"
            aria-label="PBR 매핑 미리보기"
            className="kin-material-card"
            data-material-section="pbr"
            data-pbr-catalog-look={pbr.isCatalogLook ? "true" : "false"}
          >
            <div className="kin-material-pbr-preview">
              <div
                className="kin-material-pbr-swatch"
                data-material-pbr-swatch="1"
                data-base-color={pbr.slots.base_color.srgb}
                aria-label={`PBR 외형 미리보기 견본 ${pbr.slots.base_color.srgb}`}
                style={{ background: swatchGradient }}
              />
              <div className="kin-material-pbr-meta">
                <div className="kin-material-pbr-meta__title">
                  {pbr.previewSwatch.isConductor ? "금속 (도체 · metallic = 1)" : "비금속 (유전체 · metallic = 0)"}
                </div>
                <div className="kin-material-pbr-meta__line">
                  {pbr.texturePolicyNote}
                </div>
              </div>
            </div>

            {/* Filament PBR slots with V5 ValueBadges */}
            <div className="kin-material-row" data-pbr-slot="base_color">
              <span className="kin-material-row__label">기본 색</span>
              <span className="kin-material-row__value" data-pbr-value="base_color">
                {pbr.slots.base_color.srgb}
              </span>
              <span className="kin-material-row__unit">sRGB</span>
              <MaterialFieldBadge
                kind={pbr.slots.base_color.badge}
                ctl="PBR 기본 색 배지"
                ariaLabel={`PBR 기본 색 배지 ${VALUE_BADGE_LABELS[pbr.slots.base_color.badge]}. 누르면 출처를 엽니다`}
                expanded={activeEvidence?.fieldKey === "pbr_base_color"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "pbr_base_color",
                    fieldLabel: "PBR 기본 색 (base_color)",
                    badge: pbr.slots.base_color.badge,
                    source: pbr.slots.base_color.source,
                  })
                }
              />
            </div>

            <div className="kin-material-row" data-pbr-slot="metallic">
              <span className="kin-material-row__label">금속성</span>
              <span className="kin-material-row__value" data-pbr-value="metallic">
                {formatMaterialNumber(pbr.slots.metallic.value, 2)}
              </span>
              <span className="kin-material-row__unit">–</span>
              <MaterialFieldBadge
                kind={pbr.slots.metallic.badge}
                ctl="PBR 금속성 배지"
                ariaLabel={`PBR 금속성 배지 ${VALUE_BADGE_LABELS[pbr.slots.metallic.badge]}. 누르면 출처를 엽니다`}
                expanded={activeEvidence?.fieldKey === "pbr_metallic"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "pbr_metallic",
                    fieldLabel: "PBR 금속성 (metallic)",
                    badge: pbr.slots.metallic.badge,
                    source: pbr.slots.metallic.source,
                  })
                }
              />
            </div>

            <div className="kin-material-row" data-pbr-slot="roughness">
              <span className="kin-material-row__label">거칠기</span>
              <span className="kin-material-row__value" data-pbr-value="roughness">
                {formatMaterialNumber(pbr.slots.roughness.value, 2)}
              </span>
              <span className="kin-material-row__unit">–</span>
              <MaterialFieldBadge
                kind={pbr.slots.roughness.badge}
                ctl="PBR 거칠기 배지"
                ariaLabel={`PBR 거칠기 배지 ${VALUE_BADGE_LABELS[pbr.slots.roughness.badge]}. 누르면 출처를 엽니다`}
                expanded={activeEvidence?.fieldKey === "pbr_roughness"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "pbr_roughness",
                    fieldLabel: "PBR 거칠기 (roughness)",
                    badge: pbr.slots.roughness.badge,
                    source: pbr.slots.roughness.source,
                  })
                }
              />
            </div>

            <div className="kin-material-row" data-pbr-slot="reflectance">
              <span className="kin-material-row__label">반사율</span>
              <span className="kin-material-row__value" data-pbr-value="reflectance">
                {formatMaterialNumber(pbr.slots.reflectance.value, 2)}
              </span>
              <span className="kin-material-row__unit">–</span>
              <MaterialFieldBadge
                kind={pbr.slots.reflectance.badge}
                ctl="PBR 반사율 배지"
                ariaLabel={`PBR 반사율 배지 ${VALUE_BADGE_LABELS[pbr.slots.reflectance.badge]}. 누르면 출처를 엽니다`}
                expanded={activeEvidence?.fieldKey === "pbr_reflectance"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "pbr_reflectance",
                    fieldLabel: "PBR 반사율 (reflectance)",
                    badge: pbr.slots.reflectance.badge,
                    source: pbr.slots.reflectance.source,
                  })
                }
              />
            </div>

            {/* Renderer target mapping preview (glTF 2.0 & three.js per pbr.py) */}
            <div className="kin-material-card__subhead">렌더러 대응 (glTF 2.0 · three.js)</div>
            <div className="kin-material-pbr-mapping" data-material-pbr-mapping="1">
              <div className="kin-material-pbr-mapping__row">
                <span className="kin-material-pbr-mapping__key">glTF baseColorFactor (linear)</span>
                <span className="kin-material-pbr-mapping__val" data-gltf-base-color="1">
                  [{pbr.gltf.baseColorFactor.map((c) => formatMaterialNumber(c, 3)).join(", ")}]
                </span>
              </div>
              <div className="kin-material-pbr-mapping__row">
                <span className="kin-material-pbr-mapping__key">three.js 클래스</span>
                <span className="kin-material-pbr-mapping__val" data-threejs-class="1">
                  {pbr.threeJs.materialClass}
                </span>
              </div>
              <div className="kin-material-pbr-mapping__row">
                <span className="kin-material-pbr-mapping__key">유전체 F0 / IOR</span>
                <span className="kin-material-pbr-mapping__val" data-pbr-ior="1">
                  {pbr.dielectricF0 === null
                    ? "금속(F0 = 기본 색)"
                    : `${formatMaterialNumber(pbr.dielectricF0, 3)} / ${formatMaterialNumber(pbr.threeJs.ior, 3)}`}
                </span>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Footer shortcut hint (SC-02) */}
      <div className="kin-material-inspector__footer">
        {readOnly ? (
          <span>실행 모드 · 보기만 됩니다</span>
        ) : (
          <>
            <kbd className="kin-material-inspector__kbd">Enter</kbd>
            <span>확정</span>
            <kbd className="kin-material-inspector__kbd">Esc</kbd>
            <span>취소 · 되돌리기는 ⋯ 메뉴</span>
          </>
        )}
      </div>
    </aside>
  );
}
