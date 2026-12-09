/**
 * Rigid-body inspector panel (`B-06a`, issue #115; approved design `SC-02`).
 *
 * Displays authoritative rigid-body physical properties derived from server `MassProperties`
 * (`kinetra_engine.parts.mass_properties`):
 * - Mass [kg / t] — clearly distinguishes server-computed (`시뮬`, read-only) vs.
 *   part `mass_parameter` declared (`사용자 선언` / `인용`, editable within parameter bounds).
 * - Per-instance material & density [kg/m³] — with V5 `ValueBadge`, material preset selector,
 *   and per-instance density override emitting protocol commands (`SetInstanceMaterial` /
 *   `AddMaterialDef` / `ReplaceMaterialDef`).
 * - Centre of mass (x, y, z) [m] — stacked 3-line layout with explicit frame reference label
 *   (SC-02 rev 2), read-only `시뮬` badge.
 * - Volume [m³] & Inertia tensor (Ixx, Iyy, Izz, Ixy, Ixz, Iyz) [kg·m²] — progressive disclosure
 *   accordion (`관성 보기`), strictly read-only from server `MassProperties`.
 * - Derivation & assumptions disclosure (`계산 근거`) showing `derivation.method`,
 *   `derivation.input_badges`, and `derivation.assumptions` (V1, V5).
 * - Evidence popover on every `ValueBadge` click (never disabled, even in read-only run mode).
 * - Offline / stale mode (`engineOnline === false`) rendering `시뮬 · 오래됨` dashed badges and
 *   last-computed timestamp without hiding declared inputs (SC-02 S8).
 * - Zero `primary` buttons inside the inspector panel (SC-02 §0).
 */

import type {
  EditCommand,
  Instance,
  MassProperties,
  Material,
  PartDef,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon, WarningIcon } from "../icons.tsx";
import {
  buildRigidBodyViewModel,
  convertMassFromKg,
  createClearMassDeclarationCommand,
  createDeclareMassCommand,
  createInstanceDensityOverrideCommands,
  createSetInstanceMaterialCommand,
  formatCoordMeters,
  formatDensityKgPerM3,
  formatInertiaEntry,
  formatRigidNumber,
  formatVolumeM3,
  materialOptionsFromProject,
  validateDensityInputKgPerM3,
  validateMassInputKg,
  type MassDisplayUnit,
  type RigidBodyViewModel,
  type RigidValueEvidence,
} from "./contract.ts";

type AccordionSection = "inertia" | "density" | "derivation" | null;

export interface RigidInspectorProps {
  /** Selected instance; `null` renders the SC-02 S5 empty state. */
  readonly instance: Instance | null;
  /** Part definition referenced by `instance.part`. */
  readonly part: PartDef | null;
  /** Currently assigned material definition (if any). */
  readonly material?: Material | null;
  /** Authoritative server-computed `MassProperties` for this instance. */
  readonly massProperties: MassProperties | null;
  /** Available project materials for per-instance material selection. */
  readonly availableMaterials?: readonly Material[];
  /** Display unit for mass (defaults to SI `"kg"`; `"t"` allowed for large assemblies). */
  readonly massUnit?: MassDisplayUnit;
  /** When true (e.g. run mode), inputs and selectors are disabled while ValueBadges stay clickable. */
  readonly readOnly?: boolean;
  /** When false, `sim` values display the stale indicator (`시뮬 · 오래됨`). */
  readonly engineOnline?: boolean;
  /** Optional ISO / formatted timestamp for the last server mass calculation (shown when offline). */
  readonly lastComputedAt?: string | null;
  /** Optional author identifier written to `Source.declared_by` on user edits. */
  readonly declaredBy?: string;
  /** Optional timestamp supplier for deterministic command generation in tests. */
  readonly nowIso?: () => string;
  /** Called when the user commits an edit that yields one or more protocol `EditCommand`s. */
  readonly onEmitCommands?: (commands: readonly EditCommand[]) => void;
  /** Optional callback invoked whenever any `ValueBadge` is clicked (in addition to inline popover). */
  readonly onInspectBadge?: (evidence: RigidValueEvidence) => void;
  /** Optional panel collapse button callback (SC-02 header control). */
  readonly onCollapse?: () => void;
  /** Optional initial open accordion section (default `null` per SC-02 S1 progressive disclosure). */
  readonly initialOpenSection?: AccordionSection;
}

function FrameAxesIcon(): ReactElement {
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
      <path d="M2.5 1.5v8h8M2.5 9.5l4.5-3.5" />
    </svg>
  );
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

interface EvidencePopoverProps {
  readonly evidence: RigidValueEvidence;
  readonly onClose: () => void;
  readonly onClearDeclaration?: () => void;
  readonly readOnly: boolean;
}

function EvidencePopover({
  evidence,
  onClose,
  onClearDeclaration,
  readOnly,
}: EvidencePopoverProps): ReactElement {
  const badgeLabel = VALUE_BADGE_LABELS[evidence.badge];
  const methodLabel =
    evidence.derivation?.method === "build123d-kernel"
      ? "build123d 커널 적분"
      : evidence.derivation
        ? "해석 기본형(닫힌 식 · 평행축 합성)"
        : null;

  return (
    <div
      className="kin-rigid-popover"
      role="dialog"
      aria-label={`${evidence.fieldLabel} 출처 근거`}
      data-rigid-popover="1"
      data-popover-field={evidence.fieldKey}
      data-popover-badge={evidence.badge}
    >
      <div className="kin-rigid-popover__head">
        <span className="kin-rigid-popover__title">
          {evidence.fieldLabel} · {badgeLabel}
          {evidence.stale ? " · 오래됨" : ""}
        </span>
        <button
          type="button"
          className="kin-rigid-inspector__icon-btn"
          aria-label="근거 닫기"
          data-ctl="근거 닫기"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      <dl className="kin-rigid-popover__dl">
        <div className="kin-rigid-popover__item">
          <dt className="kin-rigid-popover__dt">출처</dt>
          <dd className="kin-rigid-popover__dd">{evidence.source.ref}</dd>
        </div>
        {evidence.source.locator && (
          <div className="kin-rigid-popover__item">
            <dt className="kin-rigid-popover__dt">위치</dt>
            <dd className="kin-rigid-popover__dd">{evidence.source.locator}</dd>
          </div>
        )}
        {evidence.source.license && (
          <div className="kin-rigid-popover__item">
            <dt className="kin-rigid-popover__dt">라이선스</dt>
            <dd className="kin-rigid-popover__dd">{evidence.source.license}</dd>
          </div>
        )}
        {evidence.source.declared_by && (
          <div className="kin-rigid-popover__item">
            <dt className="kin-rigid-popover__dt">선언자</dt>
            <dd className="kin-rigid-popover__dd">
              {evidence.source.declared_by}
              {evidence.source.declared_at ? ` · ${evidence.source.declared_at}` : ""}
            </dd>
          </div>
        )}
        {methodLabel && (
          <div className="kin-rigid-popover__item">
            <dt className="kin-rigid-popover__dt">계산 방법</dt>
            <dd className="kin-rigid-popover__dd">
              {methodLabel}
              {evidence.derivation?.kernel_version ? ` (${evidence.derivation.kernel_version})` : ""}
            </dd>
          </div>
        )}
        {evidence.stale && evidence.lastComputedAt && (
          <div className="kin-rigid-popover__item">
            <dt className="kin-rigid-popover__dt">마지막 계산 시각</dt>
            <dd className="kin-rigid-popover__dd kin-rigid-inspector__mono">
              {evidence.lastComputedAt}
            </dd>
          </div>
        )}
      </dl>

      {evidence.canClearDeclaration && onClearDeclaration && !readOnly && (
        <div>
          <button
            type="button"
            className="kin-rigid-secondary-btn"
            data-ctl="선언 해제"
            onClick={onClearDeclaration}
          >
            선언 해제 (부품 기본값으로 돌아가기)
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Render a `ValueBadge` whose `stale` prop is safely constrained to `kind === "sim"`.
 */
function RigidFieldBadge({
  kind,
  stale,
  ctl,
  ariaLabel,
  expanded,
  onClick,
}: {
  readonly kind: RigidValueEvidence["badge"];
  readonly stale: boolean;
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

/**
 * Rigid-body inspector panel (`B-06a`).
 */
export function RigidInspector({
  instance,
  part,
  material = null,
  massProperties,
  availableMaterials = [],
  massUnit = "kg",
  readOnly = false,
  engineOnline = true,
  lastComputedAt = null,
  declaredBy = "studio-user",
  nowIso = () => new Date().toISOString(),
  onEmitCommands,
  onInspectBadge,
  onCollapse,
  initialOpenSection = null,
}: RigidInspectorProps): ReactElement {
  const idPrefix = useId();
  const [openSection, setOpenSection] = useState<AccordionSection>(initialOpenSection);
  const [activeEvidence, setActiveEvidence] = useState<RigidValueEvidence | null>(null);

  const vm = useMemo<RigidBodyViewModel | null>(() => {
    if (!instance || !part || !massProperties) return null;
    return buildRigidBodyViewModel({ instance, part, material, massProperties });
  }, [instance, part, material, massProperties]);

  const materialOptions = useMemo(
    () => materialOptionsFromProject(availableMaterials),
    [availableMaterials],
  );

  // Local draft strings for editable numeric inputs (declared mass parameter & per-instance density)
  const formattedMass = vm ? formatRigidNumber(convertMassFromKg(vm.mass.valueKg, massUnit)) : "";
  const formattedDensity = vm ? formatDensityKgPerM3(vm.density.value) : "";

  const [massDraft, setMassDraft] = useState<string>(formattedMass);
  const [massError, setMassError] = useState<string | null>(null);
  const [densityDraft, setDensityDraft] = useState<string>(formattedDensity);
  const [densityError, setDensityError] = useState<string | null>(null);
  const [lastEditNote, setLastEditNote] = useState<string | null>(null);

  // Reset drafts & selection-scoped disclosures when switching selected instance or server value
  useEffect(() => {
    setMassDraft(formattedMass);
    setMassError(null);
  }, [formattedMass, instance?.id]);

  useEffect(() => {
    setDensityDraft(formattedDensity);
    setDensityError(null);
  }, [formattedDensity, instance?.id]);

  useEffect(() => {
    setActiveEvidence(null);
    setLastEditNote(null);
    setOpenSection(initialOpenSection);
  }, [instance?.id, initialOpenSection]);

  const isStale = !engineOnline;

  function openOrToggleEvidence(evidence: RigidValueEvidence): void {
    onInspectBadge?.(evidence);
    setActiveEvidence((prev) => (prev && prev.fieldKey === evidence.fieldKey ? null : evidence));
  }

  function toggleAccordion(section: Exclude<AccordionSection, null>): void {
    setOpenSection((prev) => (prev === section ? null : section));
  }

  // Empty state (SC-02 S5)
  if (!instance || !part) {
    return (
      <aside
        className="kin-rigid-inspector"
        aria-label="인스펙터"
        data-rigid-inspector="1"
        data-rigid-state="empty"
      >
        <div className="kin-rigid-inspector__header">
          <span className="kin-rigid-inspector__header-title">인스펙터</span>
          {onCollapse && (
            <button
              type="button"
              className="kin-rigid-inspector__icon-btn"
              data-ctl="패널 접기"
              aria-label="인스펙터 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              <ChevronRightIcon />
            </button>
          )}
        </div>
        <div className="kin-rigid-empty">
          <h2 className="kin-rigid-empty__heading">선택한 부품이 없습니다</h2>
          <p className="kin-rigid-empty__desc">
            뷰포트에서 강체 부품을 고르면 질량, 무게중심, 관성 정보가 여기에 표시됩니다.
          </p>
        </div>
      </aside>
    );
  }

  // Missing server MassProperties state (never fabricate numbers client-side, D4/V1)
  if (!vm) {
    return (
      <aside
        className="kin-rigid-inspector"
        aria-label="인스펙터"
        data-rigid-inspector="1"
        data-rigid-state="no-mass-properties"
        data-instance-id={instance.id}
      >
        <div className="kin-rigid-inspector__header">
          <span className="kin-rigid-inspector__header-title">인스펙터</span>
          {onCollapse && (
            <button
              type="button"
              className="kin-rigid-inspector__icon-btn"
              data-ctl="패널 접기"
              aria-label="인스펙터 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              <ChevronRightIcon />
            </button>
          )}
        </div>
        <div className="kin-rigid-inspector__subject">
          <h2 className="kin-rigid-inspector__name">{part.name}</h2>
          <span className="kin-rigid-inspector__kind">· 강체</span>
        </div>
        <div className="kin-rigid-empty">
          <p className="kin-rigid-empty__desc">
            서버에서 계산된 질량 정보(`MassProperties`)가 아직 없습니다. 클라이언트는 임의의
            질량·관성 값을 지어내지 않습니다.
          </p>
        </div>
      </aside>
    );
  }

  const currentMaterial =
    material ??
    (vm.density.materialId
      ? availableMaterials.find((m) => m.id === vm.density.materialId) ?? null
      : null);

  function commitMassEdit(): void {
    if (!vm || !instance || !vm.mass.massParameter || readOnly) return;
    const result = validateMassInputKg(massDraft, massUnit, {
      minKg: vm.mass.massParameter.minKg,
      maxKg: vm.mass.massParameter.maxKg,
    });
    if (!result.valid || result.value === null) {
      setMassError(result.error);
      return;
    }
    setMassError(null);
    const cmd = createDeclareMassCommand(
      instance,
      vm.mass.massParameter.name,
      result.value,
      declaredBy,
      nowIso(),
    );
    setLastEditNote(
      `질량: ${formatRigidNumber(convertMassFromKg(vm.mass.valueKg, massUnit))} → ${formatRigidNumber(convertMassFromKg(result.value, massUnit))} ${massUnit} (사용자 선언)`,
    );
    onEmitCommands?.([cmd]);
  }

  function handleMassKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitMassEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setMassDraft(formattedMass);
      setMassError(null);
    }
  }

  function handleClearMassDeclaration(): void {
    if (!vm || !instance || !vm.mass.massParameter || readOnly) return;
    const cmd = createClearMassDeclarationCommand(instance.id, vm.mass.massParameter.name);
    setActiveEvidence(null);
    setLastEditNote(`질량 선언 해제: 부품 기본값(${formatRigidNumber(vm.mass.massParameter.defaultKg)} kg)으로 복원`);
    onEmitCommands?.([cmd]);
  }

  function handleMaterialChange(nextMaterialId: string): void {
    if (!instance || readOnly) return;
    const targetId = nextMaterialId === "" ? null : nextMaterialId;
    const cmd = createSetInstanceMaterialCommand(instance.id, targetId);
    const matName =
      availableMaterials.find((m) => m.id === targetId)?.name ?? targetId ?? "지정 없음";
    setLastEditNote(`재질 변경: ${matName}`);
    onEmitCommands?.([cmd]);
  }

  function commitDensityEdit(): void {
    if (!vm || !instance || !currentMaterial || !vm.density.editable || readOnly) return;
    const result = validateDensityInputKgPerM3(densityDraft);
    if (!result.valid || result.value === null) {
      setDensityError(result.error);
      return;
    }
    setDensityError(null);
    const cmds = createInstanceDensityOverrideCommands({
      instanceId: instance.id,
      baseMaterial: currentMaterial,
      existingMaterialIds: availableMaterials.map((m) => m.id),
      densityKgPerM3: result.value,
      declaredBy,
      declaredAt: nowIso(),
    });
    setLastEditNote(
      `밀도: ${formatDensityKgPerM3(vm.density.value)} → ${formatDensityKgPerM3(result.value)} kg/m³ (인스턴스 사용자 선언)`,
    );
    onEmitCommands?.(cmds);
  }

  function handleDensityKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitDensityEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setDensityDraft(formattedDensity);
      setDensityError(null);
    }
  }

  const massInputId = `${idPrefix}-mass`;
  const matSelectId = `${idPrefix}-material`;
  const densityInputId = `${idPrefix}-density`;
  const inertiaRegionId = `${idPrefix}-inertia`;
  const densityRegionId = `${idPrefix}-density-section`;
  const derivationRegionId = `${idPrefix}-derivation`;

  const inertiaRows: ReadonlyArray<{
    readonly key: "ixx" | "iyy" | "izz" | "ixy" | "ixz" | "iyz";
    readonly label: string;
    readonly value: number;
    readonly group: "diagonal" | "product";
  }> = [
    { key: "ixx", label: "Ixx", value: vm.inertia.ixx, group: "diagonal" },
    { key: "iyy", label: "Iyy", value: vm.inertia.iyy, group: "diagonal" },
    { key: "izz", label: "Izz", value: vm.inertia.izz, group: "diagonal" },
    { key: "ixy", label: "Ixy", value: vm.inertia.ixy, group: "product" },
    { key: "ixz", label: "Ixz", value: vm.inertia.ixz, group: "product" },
    { key: "iyz", label: "Iyz", value: vm.inertia.iyz, group: "product" },
  ];

  const isComputedMass = vm.mass.originKind === "computed";
  const massCanEdit = !readOnly && !vm.mass.readOnly && vm.mass.massParameter !== null;
  const densityCanEdit = !readOnly && vm.density.editable && currentMaterial !== null;

  return (
    <aside
      className="kin-rigid-inspector"
      aria-label="인스펙터"
      data-rigid-inspector="1"
      data-rigid-state="ready"
      data-instance-id={vm.instanceId}
      data-part-id={vm.partId}
      data-mass-origin={vm.mass.originKind}
      data-engine-online={engineOnline ? "true" : "false"}
      data-read-only={readOnly ? "true" : "false"}
    >
      {/* Header (fixed outside scroll body) */}
      <div className="kin-rigid-inspector__header">
        <span className="kin-rigid-inspector__header-title">인스펙터</span>
        {onCollapse && (
          <button
            type="button"
            className="kin-rigid-inspector__icon-btn"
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
      <div className="kin-rigid-inspector__subject">
        <h2 className="kin-rigid-inspector__name">{vm.partName}</h2>
        <span className="kin-rigid-inspector__kind">· 강체 ({vm.instanceId})</span>
      </div>

      {/* Scrollable body */}
      <div className="kin-rigid-inspector__body" data-rigid-scroll="1">
        {readOnly && (
          <div className="kin-rigid-inspector__banner" role="note" data-rigid-banner="readonly">
            <span className="kin-rigid-inspector__banner-icon">
              <LockIcon />
            </span>
            <span>실행 중에는 값을 바꿀 수 없습니다. 배지를 누르면 근거를 봅니다.</span>
          </div>
        )}

        {isStale && (
          <div
            className="kin-rigid-inspector__banner kin-rigid-inspector__banner--offline"
            role="status"
            data-rigid-banner="offline"
          >
            <span className="kin-rigid-inspector__banner-icon">
              <WarningIcon />
            </span>
            <span>
              엔진 연결 끊김. 계산값은 마지막 계산 기준이며 다시 계산하지 못했습니다.
            </span>
          </div>
        )}

        {/* Mass row (0-step) */}
        <div className="kin-rigid-row" data-rigid-field="mass">
          {massCanEdit ? (
            <label htmlFor={massInputId} className="kin-rigid-row__label">
              질량
            </label>
          ) : (
            <span
              className={`kin-rigid-row__label${readOnly ? " kin-rigid-row__label--disabled" : ""}`}
            >
              질량
            </span>
          )}

          {vm.mass.originKind === "declared" ? (
            <input
              id={massInputId}
              type="text"
              inputMode="decimal"
              data-ctl="질량 값 입력"
              data-rigid-value="mass"
              className={`kin-rigid-input${massError ? " kin-rigid-input--invalid" : ""}`}
              value={massDraft}
              disabled={!massCanEdit}
              aria-invalid={massError ? "true" : undefined}
              onChange={(e) => {
                setMassDraft(e.target.value);
                if (massError) setMassError(null);
              }}
              onKeyDown={handleMassKeyDown}
              onBlur={() => {
                if (massDraft.trim() !== formattedMass) {
                  commitMassEdit();
                }
              }}
            />
          ) : (
            <span
              className={`kin-rigid-row__value${isStale ? " kin-rigid-row__value--stale" : ""}`}
              data-rigid-value="mass"
              data-readonly="true"
            >
              {formattedMass}
            </span>
          )}

          <span
            className={`kin-rigid-row__unit${readOnly ? " kin-rigid-row__unit--disabled" : ""}`}
            data-rigid-unit="mass"
          >
            {massUnit}
          </span>

          <RigidFieldBadge
            kind={vm.mass.badge}
            stale={isComputedMass && isStale}
            ctl="질량 값 배지"
            ariaLabel={`질량 값 배지 ${VALUE_BADGE_LABELS[vm.mass.badge]}${isComputedMass && isStale ? ", 오래됨" : ""}. 누르면 근거를 엽니다`}
            expanded={activeEvidence?.fieldKey === "mass"}
            onClick={() =>
              openOrToggleEvidence({
                fieldKey: "mass",
                fieldLabel: "질량",
                badge: vm.mass.badge,
                source: vm.mass.source,
                stale: isComputedMass && isStale,
                lastComputedAt,
                derivation: vm.derivation,
                canClearDeclaration: Boolean(vm.mass.massParameter?.isInstanceOverride),
              })
            }
          />
        </div>

        <div className="kin-rigid-note" data-rigid-mass-origin-note="1">
          {vm.mass.originKind === "declared"
            ? vm.mass.massParameter?.isInstanceOverride
              ? "선언값 (인스턴스 덮어쓰기) · 선언 해제는 배지에서"
              : "선언값 (부품 mass_parameter · 균질 분포 가정)"
            : isStale
              ? `계산값(읽기 전용) · 오래됨${lastComputedAt ? ` · 마지막 계산 ${lastComputedAt}` : ""}`
              : "계산값(읽기 전용 · 형상 부피 × 재질 밀도)"}
        </div>

        {massError && (
          <div className="kin-rigid-note kin-rigid-note--error" role="alert" data-rigid-error="mass">
            {massError}
          </div>
        )}

        {/* Material selector row (0-step) */}
        {!vm.density.isEffectiveDensity && (
          <div className="kin-rigid-row" data-rigid-field="material">
            <label
              htmlFor={matSelectId}
              className={`kin-rigid-row__label${readOnly ? " kin-rigid-row__label--disabled" : ""}`}
            >
              재질
            </label>
            <span className="kin-rigid-select-wrap">
              <select
                id={matSelectId}
                data-ctl="재질 선택"
                className="kin-rigid-select"
                value={vm.density.materialId ?? ""}
                disabled={readOnly || materialOptions.length === 0}
                onChange={(e) => handleMaterialChange(e.target.value)}
              >
                {materialOptions.length === 0 && vm.density.materialId && (
                  <option value={vm.density.materialId}>
                    {vm.density.materialName ?? vm.density.materialId}
                  </option>
                )}
                {materialOptions.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.name}
                  </option>
                ))}
              </select>
              <span className="kin-rigid-select__chevron" aria-hidden="true">
                <ChevronDownIcon />
              </span>
            </span>

            <RigidFieldBadge
              kind={vm.density.badge}
              stale={false}
              ctl="재질 값 배지"
              ariaLabel={`재질 값 배지 ${VALUE_BADGE_LABELS[vm.density.badge]}. 누르면 출처를 엽니다`}
              expanded={activeEvidence?.fieldKey === "material"}
              onClick={() =>
                openOrToggleEvidence({
                  fieldKey: "material",
                  fieldLabel: `재질 (${vm.density.materialName ?? vm.density.materialId ?? "미지정"})`,
                  badge: vm.density.badge,
                  source: vm.density.source,
                })
              }
            />
          </div>
        )}

        {/* Centre of Mass row (0-step, stacked x / y / z lines per SC-02 rev 2) */}
        <div className="kin-rigid-row kin-rigid-row--vector" data-rigid-field="center_of_mass">
          <span className="kin-rigid-row__label kin-rigid-row__label--vector">무게중심</span>
          <span className="kin-rigid-vec" data-vec="질량중심">
            <span className="kin-rigid-vec__axis">x</span>
            <span
              className={`kin-rigid-vec__num${isStale ? " kin-rigid-vec__num--stale" : ""}`}
              data-rigid-com="x"
            >
              {formatCoordMeters(vm.centerOfMass.x)}
            </span>
            <span className="kin-rigid-vec__axis">y</span>
            <span
              className={`kin-rigid-vec__num${isStale ? " kin-rigid-vec__num--stale" : ""}`}
              data-rigid-com="y"
            >
              {formatCoordMeters(vm.centerOfMass.y)}
            </span>
            <span className="kin-rigid-vec__axis">z</span>
            <span
              className={`kin-rigid-vec__num${isStale ? " kin-rigid-vec__num--stale" : ""}`}
              data-rigid-com="z"
            >
              {formatCoordMeters(vm.centerOfMass.z)}
            </span>
          </span>
          <span className="kin-rigid-vec__units" data-rigid-unit="center_of_mass">
            <span>{vm.centerOfMass.unit}</span>
            <span>{vm.centerOfMass.unit}</span>
            <span>{vm.centerOfMass.unit}</span>
          </span>
          <RigidFieldBadge
            kind={vm.centerOfMass.badge}
            stale={isStale}
            ctl="질량중심 값 배지"
            ariaLabel={`무게중심 값 배지 ${VALUE_BADGE_LABELS[vm.centerOfMass.badge]}${isStale ? ", 오래됨" : ""}. 누르면 근거를 엽니다`}
            expanded={activeEvidence?.fieldKey === "center_of_mass"}
            onClick={() =>
              openOrToggleEvidence({
                fieldKey: "center_of_mass",
                fieldLabel: "무게중심",
                badge: vm.centerOfMass.badge,
                source: vm.centerOfMass.source,
                stale: isStale,
                lastComputedAt,
                derivation: vm.derivation,
              })
            }
          />
        </div>

        <div className="kin-rigid-frame" data-frame="1">
          <FrameAxesIcon />
          <span>{vm.centerOfMass.frameLabel}</span>
        </div>
        <div className="kin-rigid-note">
          {isStale
            ? `오래됨${lastComputedAt ? ` · 마지막 계산 ${lastComputedAt}` : ""}`
            : "계산값(읽기 전용)"}
        </div>

        {/* Inline feedback note for committed edit */}
        {lastEditNote && (
          <div className="kin-rigid-feedback" role="status" data-rigid-feedback="1">
            <span>{lastEditNote}</span>
          </div>
        )}

        {/* Active V5 evidence popover */}
        {activeEvidence && (
          <EvidencePopover
            evidence={activeEvidence}
            readOnly={readOnly}
            onClose={() => setActiveEvidence(null)}
            onClearDeclaration={
              activeEvidence.canClearDeclaration ? handleClearMassDeclaration : undefined
            }
          />
        )}

        {/* Accordion 1: Inertia tensor (1-step progressive disclosure) */}
        <button
          type="button"
          className="kin-rigid-accordion-btn"
          data-ctl="관성 보기"
          aria-expanded={openSection === "inertia"}
          aria-controls={inertiaRegionId}
          onClick={() => toggleAccordion("inertia")}
        >
          {openSection === "inertia" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>관성 보기</span>
          <span className="kin-rigid-accordion-btn__hint">
            {isStale ? "오래됨" : "Ixx · Iyy · Izz · 곱관성"}
          </span>
        </button>

        {openSection === "inertia" && (
          <div
            id={inertiaRegionId}
            role="region"
            aria-label="관성 텐서"
            className="kin-rigid-card"
            data-rigid-section="inertia"
          >
            <div className="kin-rigid-card__sub">{vm.inertia.frameLabel} · 계산값(읽기 전용)</div>
            {inertiaRows
              .filter((r) => r.group === "diagonal")
              .map((row) => (
                <div
                  key={row.key}
                  className="kin-rigid-row kin-rigid-row--inertia"
                  data-rigid-inertia={row.key}
                >
                  <span className="kin-rigid-row__label--mono">{row.label}</span>
                  <span
                    className={`kin-rigid-row__value${isStale ? " kin-rigid-row__value--stale" : ""}`}
                    data-rigid-value={row.key}
                  >
                    {formatInertiaEntry(row.value)}
                  </span>
                  <span className="kin-rigid-row__unit">{vm.inertia.unit}</span>
                  <RigidFieldBadge
                    kind={vm.inertia.badge}
                    stale={isStale}
                    ctl={`${row.label} 배지`}
                    ariaLabel={`${row.label} 값 배지 ${VALUE_BADGE_LABELS[vm.inertia.badge]}${isStale ? ", 오래됨" : ""}. 누르면 근거를 엽니다`}
                    expanded={activeEvidence?.fieldKey === row.key}
                    onClick={() =>
                      openOrToggleEvidence({
                        fieldKey: row.key,
                        fieldLabel: `관성 ${row.label}`,
                        badge: vm.inertia.badge,
                        source: vm.inertia.source,
                        stale: isStale,
                        lastComputedAt,
                        derivation: vm.derivation,
                      })
                    }
                  />
                </div>
              ))}

            <div className="kin-rigid-card__subhead">곱관성</div>
            {inertiaRows
              .filter((r) => r.group === "product")
              .map((row) => (
                <div
                  key={row.key}
                  className="kin-rigid-row kin-rigid-row--inertia"
                  data-rigid-inertia={row.key}
                >
                  <span className="kin-rigid-row__label--mono">{row.label}</span>
                  <span
                    className={`kin-rigid-row__value${isStale ? " kin-rigid-row__value--stale" : ""}`}
                    data-rigid-value={row.key}
                  >
                    {formatInertiaEntry(row.value)}
                  </span>
                  <span className="kin-rigid-row__unit">{vm.inertia.unit}</span>
                  <RigidFieldBadge
                    kind={vm.inertia.badge}
                    stale={isStale}
                    ctl={`${row.label} 배지`}
                    ariaLabel={`${row.label} 값 배지 ${VALUE_BADGE_LABELS[vm.inertia.badge]}${isStale ? ", 오래됨" : ""}. 누르면 근거를 엽니다`}
                    expanded={activeEvidence?.fieldKey === row.key}
                    onClick={() =>
                      openOrToggleEvidence({
                        fieldKey: row.key,
                        fieldLabel: `곱관성 ${row.label}`,
                        badge: vm.inertia.badge,
                        source: vm.inertia.source,
                        stale: isStale,
                        lastComputedAt,
                        derivation: vm.derivation,
                      })
                    }
                  />
                </div>
              ))}
          </div>
        )}

        <div className="kin-rigid-divider" />

        {/* Accordion 2: Per-instance material density & volume */}
        <button
          type="button"
          className="kin-rigid-accordion-btn kin-rigid-accordion-btn--section"
          data-ctl="재질 밀도 · 부피"
          aria-expanded={openSection === "density"}
          aria-controls={densityRegionId}
          onClick={() => toggleAccordion("density")}
        >
          {openSection === "density" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>재질 밀도 · 부피</span>
          <span className="kin-rigid-accordion-btn__hint">
            {formatDensityKgPerM3(vm.density.value)} {vm.density.unit}
          </span>
        </button>

        {openSection === "density" && (
          <div
            id={densityRegionId}
            role="region"
            aria-label="재질 밀도와 부피"
            className="kin-rigid-card"
            data-rigid-section="density"
          >
            <div className="kin-rigid-card__sub">
              {vm.density.isEffectiveDensity
                ? "선언 질량을 순부피로 나눈 유효 밀도입니다 (읽기 전용)."
                : "인스턴스 밀도를 덮어쓰면 이 인스턴스 전용 재질(사용자 선언)으로 분리됩니다."}
            </div>

            <div className="kin-rigid-row" data-rigid-field="density">
              {densityCanEdit ? (
                <label htmlFor={densityInputId} className="kin-rigid-row__label">
                  밀도
                </label>
              ) : (
                <span className="kin-rigid-row__label">
                  {vm.density.isEffectiveDensity ? "유효 밀도" : "밀도"}
                </span>
              )}

              {vm.density.editable ? (
                <input
                  id={densityInputId}
                  type="text"
                  inputMode="decimal"
                  data-ctl="밀도 입력"
                  data-rigid-value="density"
                  className={`kin-rigid-input${densityError ? " kin-rigid-input--invalid" : ""}`}
                  value={densityDraft}
                  disabled={!densityCanEdit}
                  aria-invalid={densityError ? "true" : undefined}
                  onChange={(e) => {
                    setDensityDraft(e.target.value);
                    if (densityError) setDensityError(null);
                  }}
                  onKeyDown={handleDensityKeyDown}
                  onBlur={() => {
                    if (densityDraft.trim() !== formattedDensity) {
                      commitDensityEdit();
                    }
                  }}
                />
              ) : (
                <span
                  className="kin-rigid-row__value"
                  data-rigid-value="density"
                  data-readonly="true"
                >
                  {formattedDensity}
                </span>
              )}

              <span className="kin-rigid-row__unit" data-rigid-unit="density">
                {vm.density.unit}
              </span>

              <RigidFieldBadge
                kind={vm.density.badge}
                stale={false}
                ctl="밀도 배지"
                ariaLabel={`밀도 값 배지 ${VALUE_BADGE_LABELS[vm.density.badge]}. 누르면 근거를 엽니다`}
                expanded={activeEvidence?.fieldKey === "density"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "density",
                    fieldLabel: vm.density.isEffectiveDensity ? "유효 밀도" : "밀도",
                    badge: vm.density.badge,
                    source: vm.density.source,
                    derivation: vm.derivation,
                  })
                }
              />
            </div>

            {densityError && (
              <div
                className="kin-rigid-note kin-rigid-note--error"
                role="alert"
                data-rigid-error="density"
              >
                {densityError}
              </div>
            )}

            <div className="kin-rigid-row" data-rigid-field="volume">
              <span className="kin-rigid-row__label">순부피</span>
              <span
                className={`kin-rigid-row__value${isStale ? " kin-rigid-row__value--stale" : ""}`}
                data-rigid-value="volume"
                data-readonly="true"
              >
                {formatVolumeM3(vm.volume.value)}
              </span>
              <span className="kin-rigid-row__unit" data-rigid-unit="volume">
                {vm.volume.unit}
              </span>
              <RigidFieldBadge
                kind={vm.volume.badge}
                stale={isStale}
                ctl="부피 배지"
                ariaLabel={`순부피 값 배지 ${VALUE_BADGE_LABELS[vm.volume.badge]}${isStale ? ", 오래됨" : ""}. 누르면 근거를 엽니다`}
                expanded={activeEvidence?.fieldKey === "volume"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "volume",
                    fieldLabel: "순부피",
                    badge: vm.volume.badge,
                    source: vm.volume.source,
                    stale: isStale,
                    lastComputedAt,
                    derivation: vm.derivation,
                  })
                }
              />
            </div>
          </div>
        )}

        <div className="kin-rigid-divider" />

        {/* Accordion 3: Derivation provenance, input badges & assumptions */}
        <button
          type="button"
          className="kin-rigid-accordion-btn kin-rigid-accordion-btn--section"
          data-ctl="계산 근거"
          aria-expanded={openSection === "derivation"}
          aria-controls={derivationRegionId}
          onClick={() => toggleAccordion("derivation")}
        >
          {openSection === "derivation" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>계산 근거 · 가정</span>
          <span className="kin-rigid-accordion-btn__hint">
            입력 배지 {vm.inputBadges.length} · 가정 {vm.assumptions.length}
          </span>
        </button>

        {openSection === "derivation" && (
          <div
            id={derivationRegionId}
            role="region"
            aria-label="계산 근거와 가정"
            className="kin-rigid-card"
            data-rigid-section="derivation"
          >
            <div className="kin-rigid-card__sub">
              계산 방식:{" "}
              <span className="kin-rigid-inspector__mono">
                {vm.method}
                {vm.kernelVersion ? ` · ${vm.kernelVersion}` : ""}
              </span>
            </div>

            <div className="kin-rigid-card__subhead">입력 출처 배지</div>
            <div className="kin-rigid-badges-row" data-rigid-input-badges="1">
              {vm.inputBadges.map((badgeKind) => (
                <RigidFieldBadge
                  key={badgeKind}
                  kind={badgeKind}
                  stale={false}
                  ctl={`입력 배지 ${badgeKind}`}
                  ariaLabel={`입력 출처 배지 ${VALUE_BADGE_LABELS[badgeKind]}`}
                  expanded={false}
                  onClick={() =>
                    openOrToggleEvidence({
                      fieldKey: "mass",
                      fieldLabel: `입력 출처 (${VALUE_BADGE_LABELS[badgeKind]})`,
                      badge: badgeKind,
                      source:
                        vm.derivation.shape.badge === badgeKind
                          ? vm.derivation.shape.source
                          : vm.derivation.density.badge === badgeKind
                            ? vm.derivation.density.source
                            : vm.derivation.parameters.find((p) => p.value.badge === badgeKind)
                                ?.value.source ?? vm.mass.source,
                      derivation: vm.derivation,
                    })
                  }
                />
              ))}
            </div>

            {vm.assumptions.length > 0 && (
              <>
                <div className="kin-rigid-card__subhead">해석 가정</div>
                <ul className="kin-rigid-assumptions" data-rigid-assumptions="1">
                  {vm.assumptions.map((text, index) => (
                    <li key={`assumption-${index}`}>{text}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}
      </div>

      {/* Footer shortcut hint (SC-02) */}
      <div className="kin-rigid-inspector__footer">
        {readOnly ? (
          <span>실행 모드 · 보기만 됩니다</span>
        ) : (
          <>
            <kbd className="kin-rigid-inspector__kbd">Enter</kbd>
            <span>확정</span>
            <kbd className="kin-rigid-inspector__kbd">Esc</kbd>
            <span>취소 · 되돌리기는 ⋯ 메뉴</span>
          </>
        )}
      </div>
    </aside>
  );
}
