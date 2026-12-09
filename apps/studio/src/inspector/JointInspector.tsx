/**
 * Joint inspector panel (`B-06c`, issue #117; approved design `SC-02` S3).
 *
 * Displays and edits a selected `Joint` with strict V1 & V5 honesty guarantees:
 * - Joint kind (`힌지` / `슬라이더` / `고정`) with core constraint guards (separator → fixed only,
 *   motor-driven joint → cannot become fixed) emitting `ReplaceJoint`.
 * - Joint axis unit vector `(x, y, z)` in the parent snap-point frame (`부모 바디 좌표계 기준`),
 *   unit slot `–`, V5 badge, and normalization/reset commands (`ReplaceJoint`).
 * - Joint travel limits (`lower`, `upper`, SI `rad` / display `°` for hinge, `m` for slider) with
 *   core `lower < upper` & `lower <= 0 <= upper` validation and clear-to-unlimited action (`ReplaceJoint`).
 * - Break threshold [N] ALWAYS labelled `"단순화 모델"` with honesty disclaimer
 *   ("결합부 임계값입니다. 정밀 해석(FEM)이 아닙니다."), editable with `declared` provenance or
 *   clearable to unbreakable (`ReplaceJoint`).
 * - Bound actuator torque/speed limits (`stall_torque`, `no_load_speed`, `continuous_torque_limit`,
 *   `rated_voltage`, `torque_speed` curve) read verbatim from `PartDef` specs/curves with original
 *   V5 provenance badges (read-only; never fabricated client-side).
 * - Progressive disclosure accordion (at most one section open at a time, SC-02 §0), zero `primary`
 *   buttons, evidence popover clickable even in read-only run mode.
 */

import type {
  Actuator,
  EditCommand,
  Instance,
  Joint,
  JointKind,
  PartDef,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon } from "../icons.tsx";
import {
  BREAK_THRESHOLD_DISCLAIMER,
  BREAK_THRESHOLD_MODEL_LABEL,
  JOINT_KIND_OPTIONS,
  buildJointViewModel,
  createClearBreakThresholdCommand,
  createClearJointLimitsCommand,
  createResetJointAxisCommand,
  createSetBreakThresholdCommand,
  createSetJointAxisCommand,
  createSetJointKindCommand,
  createSetJointLimitsCommand,
  formatAngularSpeedRadPerS,
  formatJointLimitValue,
  formatJointLimitsRange,
  formatJointNumber,
  jointLimitDisplayUnit,
  validateBreakThresholdInputN,
  validateJointAxisInput,
  validateJointKindChange,
  validateJointLimitsInput,
  type AngleDisplayUnit,
  type JointValueEvidence,
  type JointViewModel,
} from "./joint-contract.ts";
import "./joint-inspector.css";

export type JointAccordionSection =
  | "axis"
  | "limits"
  | "break_threshold"
  | "actuators"
  | "bodies"
  | null;

export interface JointInspectorProps {
  /** Selected joint; `null` renders the SC-02 S5 empty state. */
  readonly joint: Joint | null;
  /** Project instances (resolves parent/child body names and actuator part bindings). */
  readonly instances?: readonly Instance[];
  /** Project part definitions (resolves part names, separator roles, and actuator torque/speed specs). */
  readonly parts?: readonly PartDef[];
  /** Project actuators (filtered to those driving `joint.id`). */
  readonly actuators?: readonly Actuator[];
  /** Display unit for hinge limits (defaults to `"deg"` = `°` per SC-02 S3; `"rad"` for raw SI). */
  readonly angleUnit?: AngleDisplayUnit;
  /** When true (e.g. run mode), edits are locked while ValueBadges remain clickable (V1/V5). */
  readonly readOnly?: boolean;
  /** Author identifier written to `Source.declared_by` on user edits. */
  readonly declaredBy?: string;
  /** Timestamp supplier for deterministic command generation in tests. */
  readonly nowIso?: () => string;
  /** Called whenever a valid edit emits one or more protocol `EditCommand`s (`ReplaceJoint`). */
  readonly onEmitCommands?: (commands: readonly EditCommand[]) => void;
  /** Optional callback invoked whenever any `ValueBadge` is clicked (in addition to inline popover). */
  readonly onInspectBadge?: (evidence: JointValueEvidence) => void;
  /** Optional callback when the user clicks a connected rigid body in the bodies accordion. */
  readonly onSelectBody?: (instanceId: string) => void;
  /** Optional panel collapse button callback (SC-02 header control). */
  readonly onCollapse?: () => void;
  /** Optional initial open accordion section (default `null` per SC-02 S3 (a)). */
  readonly initialOpenSection?: JointAccordionSection;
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

function JointFieldBadge({
  kind,
  ctl,
  ariaLabel,
  expanded,
  onClick,
}: {
  readonly kind: JointValueEvidence["badge"];
  readonly ctl: string;
  readonly ariaLabel: string;
  readonly expanded: boolean;
  readonly onClick: () => void;
}): ReactElement {
  if (kind === "sim") {
    return (
      <ValueBadge
        kind="sim"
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

interface JointEvidencePopoverProps {
  readonly evidence: JointValueEvidence;
  readonly readOnly: boolean;
  readonly onClose: () => void;
  readonly onClear?: () => void;
}

function JointEvidencePopover({
  evidence,
  readOnly,
  onClose,
  onClear,
}: JointEvidencePopoverProps): ReactElement {
  const badgeLabel = VALUE_BADGE_LABELS[evidence.badge];
  return (
    <div
      className="kin-joint-popover"
      role="dialog"
      aria-label={`${evidence.fieldLabel} 출처 근거`}
      data-joint-popover="1"
      data-popover-field={evidence.fieldKey}
      data-popover-badge={evidence.badge}
    >
      <div className="kin-joint-popover__head">
        <span className="kin-joint-popover__title">
          {evidence.fieldLabel} · {badgeLabel}
        </span>
        <button
          type="button"
          className="kin-joint-inspector__icon-btn"
          aria-label="근거 닫기"
          data-ctl="근거 닫기"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      <dl className="kin-joint-popover__dl">
        <div className="kin-joint-popover__item">
          <dt className="kin-joint-popover__dt">출처</dt>
          <dd className="kin-joint-popover__dd">{evidence.source.ref}</dd>
        </div>
        {evidence.source.locator && (
          <div className="kin-joint-popover__item">
            <dt className="kin-joint-popover__dt">위치</dt>
            <dd className="kin-joint-popover__dd">{evidence.source.locator}</dd>
          </div>
        )}
        {evidence.source.license && (
          <div className="kin-joint-popover__item">
            <dt className="kin-joint-popover__dt">라이선스</dt>
            <dd className="kin-joint-popover__dd">{evidence.source.license}</dd>
          </div>
        )}
        {evidence.source.declared_by && (
          <div className="kin-joint-popover__item">
            <dt className="kin-joint-popover__dt">선언자</dt>
            <dd className="kin-joint-popover__dd">
              {evidence.source.declared_by}
              {evidence.source.declared_at ? ` · ${evidence.source.declared_at}` : ""}
            </dd>
          </div>
        )}
        {evidence.modelNote && (
          <div className="kin-joint-popover__item">
            <dt className="kin-joint-popover__dt">모델 한계</dt>
            <dd className="kin-joint-popover__dd">{evidence.modelNote}</dd>
          </div>
        )}
      </dl>

      {evidence.canClear && onClear && !readOnly && (
        <div>
          <button
            type="button"
            className="kin-joint-secondary-btn"
            data-ctl="선언 해제"
            onClick={onClear}
          >
            기본값으로 되돌리기
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Joint inspector panel (`B-06c`, SC-02 S3).
 */
export function JointInspector({
  joint,
  instances = [],
  parts = [],
  actuators = [],
  angleUnit = "deg",
  readOnly = false,
  declaredBy = "studio-user",
  nowIso = () => new Date().toISOString(),
  onEmitCommands,
  onInspectBadge,
  onSelectBody,
  onCollapse,
  initialOpenSection = null,
}: JointInspectorProps): ReactElement {
  const idPrefix = useId();
  const [openSection, setOpenSection] = useState<JointAccordionSection>(initialOpenSection);
  const [activeEvidence, setActiveEvidence] = useState<JointValueEvidence | null>(null);
  const [lastEditNote, setLastEditNote] = useState<string | null>(null);
  const [kindError, setKindError] = useState<string | null>(null);

  const vm = useMemo<JointViewModel | null>(() => {
    if (!joint) return null;
    return buildJointViewModel({ joint, instances, parts, actuators });
  }, [joint, instances, parts, actuators]);

  // Formatted initial drafts derived from the authoritative joint
  const formattedAxisX = vm ? formatJointNumber(vm.axis.x, 4) : "0";
  const formattedAxisY = vm ? formatJointNumber(vm.axis.y, 4) : "0";
  const formattedAxisZ = vm ? formatJointNumber(vm.axis.z, 4) : "1";

  const formattedLower =
    vm && vm.limits.enabled && vm.limits.lowerValue !== null && vm.limits.storageUnit
      ? formatJointLimitValue(vm.limits.lowerValue, vm.limits.storageUnit, angleUnit)
      : "";
  const formattedUpper =
    vm && vm.limits.enabled && vm.limits.upperValue !== null && vm.limits.storageUnit
      ? formatJointLimitValue(vm.limits.upperValue, vm.limits.storageUnit, angleUnit)
      : "";

  const formattedBreakN =
    vm && vm.breakThreshold.enabled && vm.breakThreshold.valueN !== null
      ? formatJointNumber(vm.breakThreshold.valueN, 3)
      : "";

  const [axisDraft, setAxisDraft] = useState<{ x: string; y: string; z: string }>({
    x: formattedAxisX,
    y: formattedAxisY,
    z: formattedAxisZ,
  });
  const [axisError, setAxisError] = useState<string | null>(null);

  const [lowerDraft, setLowerDraft] = useState<string>(formattedLower);
  const [upperDraft, setUpperDraft] = useState<string>(formattedUpper);
  const [limitsError, setLimitsError] = useState<string | null>(null);

  const [breakDraft, setBreakDraft] = useState<string>(formattedBreakN);
  const [breakError, setBreakError] = useState<string | null>(null);

  useEffect(() => {
    setAxisDraft({ x: formattedAxisX, y: formattedAxisY, z: formattedAxisZ });
    setAxisError(null);
  }, [formattedAxisX, formattedAxisY, formattedAxisZ, joint?.id]);

  useEffect(() => {
    setLowerDraft(formattedLower);
    setUpperDraft(formattedUpper);
    setLimitsError(null);
  }, [formattedLower, formattedUpper, joint?.id, angleUnit]);

  useEffect(() => {
    setBreakDraft(formattedBreakN);
    setBreakError(null);
  }, [formattedBreakN, joint?.id]);

  useEffect(() => {
    setActiveEvidence(null);
    setLastEditNote(null);
    setKindError(null);
    setOpenSection(initialOpenSection);
  }, [joint?.id, initialOpenSection]);

  function openOrToggleEvidence(evidence: JointValueEvidence): void {
    onInspectBadge?.(evidence);
    setActiveEvidence((prev) => (prev && prev.fieldKey === evidence.fieldKey ? null : evidence));
  }

  function toggleAccordion(section: Exclude<JointAccordionSection, null>): void {
    setOpenSection((prev) => (prev === section ? null : section));
  }

  // Empty state (SC-02 S5)
  if (!joint || !vm) {
    return (
      <aside
        className="kin-joint-inspector"
        aria-label="인스펙터"
        data-joint-inspector="1"
        data-joint-state="empty"
      >
        <div className="kin-joint-inspector__header">
          <span className="kin-joint-inspector__header-title">인스펙터</span>
          {onCollapse && (
            <button
              type="button"
              className="kin-joint-inspector__icon-btn"
              data-ctl="패널 접기"
              aria-label="인스펙터 접기"
              aria-expanded="true"
              onClick={onCollapse}
            >
              <ChevronRightIcon />
            </button>
          )}
        </div>
        <div className="kin-joint-empty">
          <h2 className="kin-joint-empty__heading">선택한 관절이 없습니다</h2>
          <p className="kin-joint-empty__desc">
            뷰포트나 연결된 관절 목록에서 관절을 고르면 종류, 축, 한계, 파단 임계가 여기에
            표시됩니다.
          </p>
        </div>
      </aside>
    );
  }

  const currentJoint = joint;
  const currentVm = vm;

  function handleKindChange(nextKindRaw: string): void {
    if (readOnly) return;
    const nextKind = nextKindRaw as JointKind;
    if (nextKind === currentJoint.kind) return;
    const check = validateJointKindChange(nextKind, {
      hasMotorActuator: currentVm.hasMotorActuator,
      hasSeparatorEndpoint: currentVm.hasSeparatorEndpoint,
    });
    if (!check.valid) {
      setKindError(check.error);
      return;
    }
    setKindError(null);
    const cmd = createSetJointKindCommand(currentJoint, nextKind);
    const nextLabel = JOINT_KIND_OPTIONS.find((o) => o.kind === nextKind)?.label ?? nextKind;
    setLastEditNote(`종류: ${currentVm.kindLabel} → ${nextLabel}`);
    onEmitCommands?.([cmd]);
  }

  function commitAxisEdit(): void {
    if (readOnly || !currentVm.axis.applicable) return;
    const result = validateJointAxisInput(axisDraft.x, axisDraft.y, axisDraft.z);
    if (!result.valid || result.x === null || result.y === null || result.z === null) {
      setAxisError(result.error);
      return;
    }
    setAxisError(null);
    const cmd = createSetJointAxisCommand(
      currentJoint,
      { x: result.x, y: result.y, z: result.z },
      declaredBy,
      nowIso(),
    );
    setAxisDraft({
      x: formatJointNumber(result.x, 4),
      y: formatJointNumber(result.y, 4),
      z: formatJointNumber(result.z, 4),
    });
    setLastEditNote(
      `축: (${formatJointNumber(result.x, 3)}, ${formatJointNumber(result.y, 3)}, ${formatJointNumber(result.z, 3)})${result.normalized ? " · 단위벡터 정규화" : ""} (사용자 선언)`,
    );
    onEmitCommands?.([cmd]);
  }

  function handleAxisKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitAxisEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setAxisDraft({ x: formattedAxisX, y: formattedAxisY, z: formattedAxisZ });
      setAxisError(null);
    }
  }

  function handleResetAxis(): void {
    if (readOnly || !currentVm.axis.applicable) return;
    setAxisError(null);
    setActiveEvidence(null);
    const cmd = createResetJointAxisCommand(currentJoint);
    setLastEditNote("축: 기본값 (+Z)으로 복원");
    onEmitCommands?.([cmd]);
  }

  function commitLimitsEdit(): void {
    if (readOnly || !currentVm.limits.applicable) return;
    const result = validateJointLimitsInput(lowerDraft, upperDraft, currentJoint.kind, angleUnit);
    if (!result.valid || result.lowerSi === null || result.upperSi === null) {
      setLimitsError(result.error);
      return;
    }
    setLimitsError(null);
    const cmd = createSetJointLimitsCommand(
      currentJoint,
      result.lowerSi,
      result.upperSi,
      declaredBy,
      nowIso(),
    );
    const displayUnit = jointLimitDisplayUnit(currentVm.limits.storageUnit, angleUnit);
    const loStr = formatJointLimitValue(
      result.lowerSi,
      currentVm.limits.storageUnit ?? "rad",
      angleUnit,
    );
    const hiStr = formatJointLimitValue(
      result.upperSi,
      currentVm.limits.storageUnit ?? "rad",
      angleUnit,
    );
    setLastEditNote(`한계: ${loStr} ~ ${hiStr} ${displayUnit} (사용자 선언)`);
    onEmitCommands?.([cmd]);
  }

  function handleLimitsKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitLimitsEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setLowerDraft(formattedLower);
      setUpperDraft(formattedUpper);
      setLimitsError(null);
    }
  }

  function handleClearLimits(): void {
    if (readOnly || !currentVm.limits.applicable) return;
    setLimitsError(null);
    setActiveEvidence(null);
    const cmd = createClearJointLimitsCommand(currentJoint);
    setLastEditNote("한계 해제: 무제한으로 복원");
    onEmitCommands?.([cmd]);
  }

  function commitBreakThresholdEdit(): void {
    if (readOnly) return;
    const result = validateBreakThresholdInputN(breakDraft);
    if (!result.valid || result.valueN === null) {
      setBreakError(result.error);
      return;
    }
    setBreakError(null);
    const cmd = createSetBreakThresholdCommand(currentJoint, result.valueN, declaredBy, nowIso());
    setLastEditNote(
      `파단 임계: ${formatJointNumber(result.valueN, 3)} N (${BREAK_THRESHOLD_MODEL_LABEL} · 사용자 선언)`,
    );
    onEmitCommands?.([cmd]);
  }

  function handleBreakKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter") {
      event.preventDefault();
      commitBreakThresholdEdit();
    } else if (event.key === "Escape") {
      event.preventDefault();
      setBreakDraft(formattedBreakN);
      setBreakError(null);
    }
  }

  function handleClearBreakThreshold(): void {
    if (readOnly) return;
    setBreakError(null);
    setActiveEvidence(null);
    const cmd = createClearBreakThresholdCommand(currentJoint);
    setLastEditNote("파단 임계 해제: 파단하지 않음 (기본값)");
    onEmitCommands?.([cmd]);
  }

  function handlePopoverClear(): void {
    if (!activeEvidence) return;
    if (activeEvidence.fieldKey === "axis") {
      handleResetAxis();
    } else if (
      activeEvidence.fieldKey === "limits" ||
      activeEvidence.fieldKey === "limit_lower" ||
      activeEvidence.fieldKey === "limit_upper"
    ) {
      handleClearLimits();
    } else if (activeEvidence.fieldKey === "break_threshold") {
      handleClearBreakThreshold();
    }
  }

  const kindSelectId = `${idPrefix}-kind`;
  const axisRegionId = `${idPrefix}-axis-region`;
  const axisLabelId = `${idPrefix}-axis-label`;
  const limitsRegionId = `${idPrefix}-limits-region`;
  const lowerInputId = `${idPrefix}-limit-lower`;
  const upperInputId = `${idPrefix}-limit-upper`;
  const breakRegionId = `${idPrefix}-break-region`;
  const breakInputId = `${idPrefix}-break-input`;
  const breakDescId = `${idPrefix}-break-desc`;
  const actuatorsRegionId = `${idPrefix}-actuators-region`;
  const bodiesRegionId = `${idPrefix}-bodies-region`;

  const limitUnitSymbol = jointLimitDisplayUnit(currentVm.limits.storageUnit, angleUnit);
  const limitsRangeSummary = formatJointLimitsRange(currentVm.limits, angleUnit);

  return (
    <aside
      className="kin-joint-inspector"
      aria-label="인스펙터"
      data-joint-inspector="1"
      data-joint-state="ready"
      data-joint-id={currentVm.id}
      data-joint-kind={currentVm.kind}
      data-read-only={readOnly ? "true" : "false"}
    >
      {/* Header (fixed outside scroll body per SC-02 rev 2) */}
      <div className="kin-joint-inspector__header">
        <span className="kin-joint-inspector__header-title">인스펙터</span>
        {onCollapse && (
          <button
            type="button"
            className="kin-joint-inspector__icon-btn"
            data-ctl="패널 접기"
            aria-label="인스펙터 접기"
            aria-expanded="true"
            onClick={onCollapse}
          >
            <ChevronRightIcon />
          </button>
        )}
      </div>

      {/* Subject title: joint id · 관절 · parent–child */}
      <div className="kin-joint-inspector__subject">
        <h2 className="kin-joint-inspector__name">{currentVm.displayName}</h2>
        <span className="kin-joint-inspector__kind">
          · 관절 · {currentVm.parent.partName}–{currentVm.child.partName}
        </span>
      </div>

      {/* Scrollable body */}
      <div className="kin-joint-inspector__body" data-joint-scroll="1">
        {readOnly && (
          <div className="kin-joint-inspector__banner" role="note" data-joint-banner="readonly">
            <span className="kin-joint-inspector__banner-icon">
              <LockIcon />
            </span>
            <span>실행 중에는 값을 바꿀 수 없습니다. 배지를 누르면 근거를 봅니다.</span>
          </div>
        )}

        {/* Row 0: Joint kind selector (always visible, 0-step) */}
        <div className="kin-joint-row" data-joint-field="kind">
          <label
            htmlFor={kindSelectId}
            className={`kin-joint-row__label${readOnly ? " kin-joint-row__label--disabled" : ""}`}
          >
            종류
          </label>
          <span className="kin-joint-select-wrap">
            <select
              id={kindSelectId}
              className="kin-joint-select"
              data-ctl="관절 종류 선택"
              data-joint-value="kind"
              value={currentVm.kind}
              disabled={readOnly}
              onChange={(e) => handleKindChange(e.target.value)}
            >
              {JOINT_KIND_OPTIONS.map((opt) => (
                <option key={opt.kind} value={opt.kind}>
                  {opt.label} ({opt.dofSummary})
                </option>
              ))}
            </select>
            <span className="kin-joint-select__chevron" aria-hidden="true">
              <ChevronDownIcon />
            </span>
          </span>
          <JointFieldBadge
            kind={currentVm.kindBadge}
            ctl="종류 배지"
            ariaLabel={`관절 종류 배지 ${VALUE_BADGE_LABELS[currentVm.kindBadge]}. 누르면 근거를 엽니다`}
            expanded={activeEvidence?.fieldKey === "kind"}
            onClick={() =>
              openOrToggleEvidence({
                fieldKey: "kind",
                fieldLabel: "관절 종류",
                badge: currentVm.kindBadge,
                source: currentVm.kindSource,
              })
            }
          />
        </div>

        {kindError && (
          <div
            className="kin-joint-note kin-joint-note--error"
            role="alert"
            data-joint-error="kind"
          >
            {kindError}
          </div>
        )}

        {lastEditNote && (
          <div className="kin-joint-feedback" role="status" data-joint-feedback="1">
            <span>{lastEditNote}</span>
          </div>
        )}

        {activeEvidence && (
          <JointEvidencePopover
            evidence={activeEvidence}
            readOnly={readOnly}
            onClose={() => setActiveEvidence(null)}
            onClear={activeEvidence.canClear ? handlePopoverClear : undefined}
          />
        )}

        <div className="kin-joint-divider" />

        {/* Section 1: Axis (hinge & slider; hidden/inactive note for fixed) */}
        <button
          type="button"
          className="kin-joint-accordion-btn"
          data-ctl="축"
          aria-expanded={openSection === "axis"}
          aria-controls={axisRegionId}
          onClick={() => toggleAccordion("axis")}
        >
          {openSection === "axis" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>축</span>
          <span className="kin-joint-accordion-btn__hint">
            {currentVm.axis.applicable
              ? `(${formatJointNumber(currentVm.axis.x, 2)}, ${formatJointNumber(currentVm.axis.y, 2)}, ${formatJointNumber(currentVm.axis.z, 2)}) · 부모 바디`
              : "고정 관절 (축 없음)"}
          </span>
        </button>

        {openSection === "axis" && (
          <div
            id={axisRegionId}
            role="region"
            aria-label="축"
            className="kin-joint-card"
            data-joint-section="axis"
          >
            {currentVm.axis.applicable ? (
              <>
                <div className="kin-joint-row kin-joint-row--axis" data-joint-field="axis">
                  <span id={axisLabelId} className="kin-joint-row__label">
                    방향
                  </span>
                  <span
                    role="group"
                    aria-labelledby={axisLabelId}
                    className="kin-joint-axis-group"
                  >
                    <input
                      type="text"
                      inputMode="decimal"
                      data-ctl="축 x 입력"
                      data-joint-value="axis-x"
                      aria-label="축 x"
                      aria-invalid={axisError ? "true" : undefined}
                      className={`kin-joint-input${axisError ? " kin-joint-input--invalid" : ""}`}
                      value={axisDraft.x}
                      disabled={readOnly}
                      onChange={(e) => {
                        setAxisDraft((prev) => ({ ...prev, x: e.target.value }));
                        if (axisError) setAxisError(null);
                      }}
                      onKeyDown={handleAxisKeyDown}
                    />
                    <input
                      type="text"
                      inputMode="decimal"
                      data-ctl="축 y 입력"
                      data-joint-value="axis-y"
                      aria-label="축 y"
                      aria-invalid={axisError ? "true" : undefined}
                      className={`kin-joint-input${axisError ? " kin-joint-input--invalid" : ""}`}
                      value={axisDraft.y}
                      disabled={readOnly}
                      onChange={(e) => {
                        setAxisDraft((prev) => ({ ...prev, y: e.target.value }));
                        if (axisError) setAxisError(null);
                      }}
                      onKeyDown={handleAxisKeyDown}
                    />
                    <input
                      type="text"
                      inputMode="decimal"
                      data-ctl="축 z 입력"
                      data-joint-value="axis-z"
                      aria-label="축 z"
                      aria-invalid={axisError ? "true" : undefined}
                      className={`kin-joint-input${axisError ? " kin-joint-input--invalid" : ""}`}
                      value={axisDraft.z}
                      disabled={readOnly}
                      onChange={(e) => {
                        setAxisDraft((prev) => ({ ...prev, z: e.target.value }));
                        if (axisError) setAxisError(null);
                      }}
                      onKeyDown={handleAxisKeyDown}
                    />
                  </span>
                  <span className="kin-joint-row__unit" data-joint-unit="axis">
                    {currentVm.axis.unitLabel}
                  </span>
                  <JointFieldBadge
                    kind={currentVm.axis.badge}
                    ctl="축 배지"
                    ariaLabel={`축 방향 배지 ${VALUE_BADGE_LABELS[currentVm.axis.badge]}. 누르면 근거를 엽니다`}
                    expanded={activeEvidence?.fieldKey === "axis"}
                    onClick={() =>
                      openOrToggleEvidence({
                        fieldKey: "axis",
                        fieldLabel: "축 방향",
                        badge: currentVm.axis.badge,
                        source: currentVm.axis.source,
                        canClear: !currentVm.axis.isDefault,
                      })
                    }
                  />
                </div>

                <div className="kin-joint-frame" data-joint-frame="axis">
                  <FrameAxesIcon />
                  <span>{currentVm.axis.frameLabel}</span>
                </div>
                <div className="kin-joint-note kin-joint-note--flush">
                  방향 x, y, z · 단위벡터 (Enter로 확정 · 비단위 벡터는 자동 정규화)
                </div>

                {axisError && (
                  <div
                    className="kin-joint-note kin-joint-note--flush kin-joint-note--error"
                    role="alert"
                    data-joint-error="axis"
                  >
                    {axisError}
                  </div>
                )}

                {!readOnly && (
                  <div className="kin-joint-card__actions">
                    <button
                      type="button"
                      className="kin-joint-secondary-btn"
                      data-ctl="축 적용"
                      onClick={commitAxisEdit}
                    >
                      축 적용
                    </button>
                    {!currentVm.axis.isDefault && (
                      <button
                        type="button"
                        className="kin-joint-secondary-btn"
                        data-ctl="기본 축(+Z) 복원"
                        onClick={handleResetAxis}
                      >
                        기본 축(+Z)
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="kin-joint-note kin-joint-note--flush" data-joint-fixed-axis-note="1">
                고정 관절(0 자유도)은 회전·이동 축을 가지지 않습니다.
              </div>
            )}
          </div>
        )}

        <div className="kin-joint-divider" />

        {/* Section 2: Travel limits (summary visible when collapsed; detail inputs when expanded) */}
        <button
          type="button"
          className="kin-joint-accordion-btn"
          data-ctl="한계"
          aria-expanded={openSection === "limits"}
          aria-controls={limitsRegionId}
          onClick={() => toggleAccordion("limits")}
        >
          {openSection === "limits" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>한계</span>
          <span className="kin-joint-accordion-btn__hint">
            {currentVm.limits.applicable
              ? currentVm.limits.enabled
                ? `${limitsRangeSummary} ${limitUnitSymbol}`
                : "무제한"
              : "해당 없음"}
          </span>
        </button>

        {openSection !== "limits" ? (
          <div className="kin-joint-row" data-joint-field="limits-summary">
            <span className="kin-joint-row__label">범위</span>
            <span className="kin-joint-row__value" data-joint-value="limits-summary">
              {limitsRangeSummary}
            </span>
            <span className="kin-joint-row__unit" data-joint-unit="limits-summary">
              {currentVm.limits.enabled ? limitUnitSymbol : "–"}
            </span>
            <JointFieldBadge
              kind={currentVm.limits.summaryBadge}
              ctl="한계 요약 배지"
              ariaLabel={`한계 배지 ${VALUE_BADGE_LABELS[currentVm.limits.summaryBadge]}. 누르면 근거를 엽니다`}
              expanded={activeEvidence?.fieldKey === "limits"}
              onClick={() =>
                openOrToggleEvidence({
                  fieldKey: "limits",
                  fieldLabel: "이동 한계",
                  badge: currentVm.limits.summaryBadge,
                  source: currentVm.limits.summarySource,
                  canClear: currentVm.limits.enabled,
                })
              }
            />
          </div>
        ) : (
          <div
            id={limitsRegionId}
            role="region"
            aria-label="한계"
            className="kin-joint-card"
            data-joint-section="limits"
          >
            {currentVm.limits.applicable ? (
              <>
                <div className="kin-joint-row" data-joint-field="limit-lower">
                  <label htmlFor={lowerInputId} className="kin-joint-row__label">
                    최소
                  </label>
                  <input
                    id={lowerInputId}
                    type="text"
                    inputMode="decimal"
                    placeholder={currentJoint.kind === "hinge" ? "-90" : "-0.1"}
                    data-ctl="최소 한계 입력"
                    data-joint-value="limit-lower"
                    aria-invalid={limitsError ? "true" : undefined}
                    className={`kin-joint-input${limitsError ? " kin-joint-input--invalid" : ""}`}
                    value={lowerDraft}
                    disabled={readOnly}
                    onChange={(e) => {
                      setLowerDraft(e.target.value);
                      if (limitsError) setLimitsError(null);
                    }}
                    onKeyDown={handleLimitsKeyDown}
                  />
                  <span className="kin-joint-row__unit" data-joint-unit="limit-lower">
                    {limitUnitSymbol}
                  </span>
                  <JointFieldBadge
                    kind={currentVm.limits.lowerBadge}
                    ctl="최소 한계 배지"
                    ariaLabel={`최소 한계 배지 ${VALUE_BADGE_LABELS[currentVm.limits.lowerBadge]}. 누르면 근거를 엽니다`}
                    expanded={activeEvidence?.fieldKey === "limit_lower"}
                    onClick={() =>
                      openOrToggleEvidence({
                        fieldKey: "limit_lower",
                        fieldLabel: "최소 한계",
                        badge: currentVm.limits.lowerBadge,
                        source: currentVm.limits.lowerSource,
                        canClear: currentVm.limits.enabled,
                      })
                    }
                  />
                </div>

                <div className="kin-joint-row" data-joint-field="limit-upper">
                  <label htmlFor={upperInputId} className="kin-joint-row__label">
                    최대
                  </label>
                  <input
                    id={upperInputId}
                    type="text"
                    inputMode="decimal"
                    placeholder={currentJoint.kind === "hinge" ? "90" : "0.1"}
                    data-ctl="최대 한계 입력"
                    data-joint-value="limit-upper"
                    aria-invalid={limitsError ? "true" : undefined}
                    className={`kin-joint-input${limitsError ? " kin-joint-input--invalid" : ""}`}
                    value={upperDraft}
                    disabled={readOnly}
                    onChange={(e) => {
                      setUpperDraft(e.target.value);
                      if (limitsError) setLimitsError(null);
                    }}
                    onKeyDown={handleLimitsKeyDown}
                  />
                  <span className="kin-joint-row__unit" data-joint-unit="limit-upper">
                    {limitUnitSymbol}
                  </span>
                  <JointFieldBadge
                    kind={currentVm.limits.upperBadge}
                    ctl="최대 한계 배지"
                    ariaLabel={`최대 한계 배지 ${VALUE_BADGE_LABELS[currentVm.limits.upperBadge]}. 누르면 근거를 엽니다`}
                    expanded={activeEvidence?.fieldKey === "limit_upper"}
                    onClick={() =>
                      openOrToggleEvidence({
                        fieldKey: "limit_upper",
                        fieldLabel: "최대 한계",
                        badge: currentVm.limits.upperBadge,
                        source: currentVm.limits.upperSource,
                        canClear: currentVm.limits.enabled,
                      })
                    }
                  />
                </div>

                <div className="kin-joint-note kin-joint-note--flush">
                  저장된 자세(0 {limitUnitSymbol})를 포함해야 합니다 (최소 ≤ 0 ≤ 최대, 최소 &lt; 최대).
                </div>

                {limitsError && (
                  <div
                    className="kin-joint-note kin-joint-note--flush kin-joint-note--error"
                    role="alert"
                    data-joint-error="limits"
                  >
                    {limitsError}
                  </div>
                )}

                {!readOnly && (
                  <div className="kin-joint-card__actions">
                    <button
                      type="button"
                      className="kin-joint-secondary-btn"
                      data-ctl="한계 적용"
                      onClick={commitLimitsEdit}
                    >
                      한계 적용
                    </button>
                    {currentVm.limits.enabled && (
                      <button
                        type="button"
                        className="kin-joint-secondary-btn"
                        data-ctl="한계 해제"
                        onClick={handleClearLimits}
                      >
                        무제한으로 해제
                      </button>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div className="kin-joint-note kin-joint-note--flush" data-joint-fixed-limits-note="1">
                고정 관절에는 이동 한계를 설정할 수 없습니다.
              </div>
            )}
          </div>
        )}

        <div className="kin-joint-divider" />

        {/* Section 3: Break threshold (ALWAYS labelled "단순화 모델", B-06c DoD & plan 4.6) */}
        <button
          type="button"
          className="kin-joint-accordion-btn"
          data-ctl="파단 임계"
          aria-expanded={openSection === "break_threshold"}
          aria-controls={breakRegionId}
          onClick={() => toggleAccordion("break_threshold")}
        >
          {openSection === "break_threshold" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>파단 임계</span>
          <span className="kin-joint-tag" data-joint-simplified-model="1">
            {BREAK_THRESHOLD_MODEL_LABEL}
          </span>
        </button>

        {openSection !== "break_threshold" ? (
          <>
            <div className="kin-joint-row" data-joint-field="break-summary">
              <span className="kin-joint-row__label">임계값</span>
              <span
                className="kin-joint-row__value"
                data-joint-value="break-summary"
                aria-describedby={breakDescId}
              >
                {currentVm.breakThreshold.enabled && currentVm.breakThreshold.valueN !== null
                  ? formatJointNumber(currentVm.breakThreshold.valueN, 3)
                  : "설정 안 함"}
              </span>
              <span className="kin-joint-row__unit" data-joint-unit="break-summary">
                {currentVm.breakThreshold.enabled ? currentVm.breakThreshold.unit : "–"}
              </span>
              <JointFieldBadge
                kind={currentVm.breakThreshold.badge}
                ctl="파단 임계 요약 배지"
                ariaLabel={`파단 임계 배지 ${VALUE_BADGE_LABELS[currentVm.breakThreshold.badge]}. 누르면 근거를 엽니다`}
                expanded={activeEvidence?.fieldKey === "break_threshold"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "break_threshold",
                    fieldLabel: `파단 임계 (${BREAK_THRESHOLD_MODEL_LABEL})`,
                    badge: currentVm.breakThreshold.badge,
                    source: currentVm.breakThreshold.source,
                    modelNote: BREAK_THRESHOLD_DISCLAIMER,
                    canClear: currentVm.breakThreshold.enabled,
                  })
                }
              />
            </div>
            <div id={breakDescId} className="kin-joint-note" data-joint-break-disclaimer="1">
              {BREAK_THRESHOLD_DISCLAIMER}
            </div>
          </>
        ) : (
          <div
            id={breakRegionId}
            role="region"
            aria-label="파단 임계"
            className="kin-joint-card"
            data-joint-section="break_threshold"
          >
            <div className="kin-joint-row" data-joint-field="break-threshold">
              <label htmlFor={breakInputId} className="kin-joint-row__label">
                임계 하중
              </label>
              <input
                id={breakInputId}
                type="text"
                inputMode="decimal"
                placeholder="예: 500"
                data-ctl="파단 임계 입력"
                data-joint-value="break-threshold"
                aria-describedby={breakDescId}
                aria-invalid={breakError ? "true" : undefined}
                className={`kin-joint-input${breakError ? " kin-joint-input--invalid" : ""}`}
                value={breakDraft}
                disabled={readOnly}
                onChange={(e) => {
                  setBreakDraft(e.target.value);
                  if (breakError) setBreakError(null);
                }}
                onKeyDown={handleBreakKeyDown}
              />
              <span className="kin-joint-row__unit" data-joint-unit="break-threshold">
                {currentVm.breakThreshold.unit}
              </span>
              <JointFieldBadge
                kind={currentVm.breakThreshold.badge}
                ctl="파단 임계 배지"
                ariaLabel={`파단 임계 배지 ${VALUE_BADGE_LABELS[currentVm.breakThreshold.badge]}. 누르면 근거를 엽니다`}
                expanded={activeEvidence?.fieldKey === "break_threshold"}
                onClick={() =>
                  openOrToggleEvidence({
                    fieldKey: "break_threshold",
                    fieldLabel: `파단 임계 (${BREAK_THRESHOLD_MODEL_LABEL})`,
                    badge: currentVm.breakThreshold.badge,
                    source: currentVm.breakThreshold.source,
                    modelNote: BREAK_THRESHOLD_DISCLAIMER,
                    canClear: currentVm.breakThreshold.enabled,
                  })
                }
              />
            </div>

            <div
              id={breakDescId}
              className="kin-joint-note kin-joint-note--flush"
              data-joint-break-disclaimer="1"
            >
              {BREAK_THRESHOLD_MODEL_LABEL} · {BREAK_THRESHOLD_DISCLAIMER}
            </div>

            {breakError && (
              <div
                className="kin-joint-note kin-joint-note--flush kin-joint-note--error"
                role="alert"
                data-joint-error="break_threshold"
              >
                {breakError}
              </div>
            )}

            {!readOnly && (
              <div className="kin-joint-card__actions">
                <button
                  type="button"
                  className="kin-joint-secondary-btn"
                  data-ctl="파단 임계 적용"
                  onClick={commitBreakThresholdEdit}
                >
                  임계값 적용
                </button>
                {currentVm.breakThreshold.enabled && (
                  <button
                    type="button"
                    className="kin-joint-secondary-btn"
                    data-ctl="파단 임계 해제"
                    onClick={handleClearBreakThreshold}
                  >
                    파단 해제
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <div className="kin-joint-divider" />

        {/* Section 4: Bound actuators (torque/speed limits from PartDef specs & torque_speed curve) */}
        <button
          type="button"
          className="kin-joint-accordion-btn"
          data-ctl={`액추에이터 ${currentVm.actuators.length}`}
          aria-expanded={openSection === "actuators"}
          aria-controls={actuatorsRegionId}
          onClick={() => toggleAccordion("actuators")}
        >
          {openSection === "actuators" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>액추에이터 한계 {currentVm.actuators.length}</span>
          <span className="kin-joint-accordion-btn__hint">
            {currentVm.actuators.length > 0 ? "토크 · 속도" : "연결 없음"}
          </span>
        </button>

        {openSection === "actuators" && (
          <div
            id={actuatorsRegionId}
            role="region"
            aria-label="연결된 액추에이터 한계"
            className="kin-joint-card"
            data-joint-section="actuators"
          >
            {currentVm.actuators.length === 0 ? (
              <div className="kin-joint-note kin-joint-note--flush" data-joint-no-actuators="1">
                이 관절을 구동하는 액추에이터가 없습니다.
              </div>
            ) : (
              currentVm.actuators.map((act) => (
                <div key={act.actuatorId} data-joint-actuator={act.actuatorId}>
                  <div className="kin-joint-card__subhead">
                    {act.actuatorId} · {act.partName}
                    {act.supplyInstanceId ? ` · 전원 ${act.supplyInstanceId}` : " · 전원 미계량"}
                  </div>

                  {act.compatibilityNote && (
                    <div
                      className="kin-joint-note kin-joint-note--flush kin-joint-note--error"
                      role="note"
                      data-joint-actuator-warning={act.actuatorId}
                    >
                      {act.compatibilityNote}
                    </div>
                  )}

                  {act.stallTorque && (
                    <div
                      className="kin-joint-row"
                      data-joint-actuator-field={`${act.actuatorId}:stall_torque`}
                    >
                      <span className="kin-joint-row__label">정지 토크</span>
                      <span
                        className="kin-joint-row__value"
                        data-joint-value={`${act.actuatorId}:stall_torque`}
                      >
                        {formatJointNumber(act.stallTorque.value, 3)}
                      </span>
                      <span className="kin-joint-row__unit">{act.stallTorque.unit}</span>
                      <JointFieldBadge
                        kind={act.stallTorque.badge}
                        ctl={`${act.actuatorId} 정지 토크 배지`}
                        ariaLabel={`정지 토크 배지 ${VALUE_BADGE_LABELS[act.stallTorque.badge]}. 누르면 근거를 엽니다`}
                        expanded={activeEvidence?.fieldKey === `actuator:${act.actuatorId}:stall_torque`}
                        onClick={() =>
                          openOrToggleEvidence({
                            fieldKey: `actuator:${act.actuatorId}:stall_torque`,
                            fieldLabel: `${act.actuatorId} 정지 토크`,
                            badge: act.stallTorque!.badge,
                            source: act.stallTorque!.source,
                          })
                        }
                      />
                    </div>
                  )}

                  {act.noLoadSpeed && (
                    <div
                      className="kin-joint-row"
                      data-joint-actuator-field={`${act.actuatorId}:no_load_speed`}
                    >
                      <span className="kin-joint-row__label">무부하 속도</span>
                      <span
                        className="kin-joint-row__value"
                        data-joint-value={`${act.actuatorId}:no_load_speed`}
                      >
                        {formatAngularSpeedRadPerS(act.noLoadSpeed.value)}
                      </span>
                      <span className="kin-joint-row__unit">{act.noLoadSpeed.unit}</span>
                      <JointFieldBadge
                        kind={act.noLoadSpeed.badge}
                        ctl={`${act.actuatorId} 무부하 속도 배지`}
                        ariaLabel={`무부하 속도 배지 ${VALUE_BADGE_LABELS[act.noLoadSpeed.badge]}. 누르면 근거를 엽니다`}
                        expanded={activeEvidence?.fieldKey === `actuator:${act.actuatorId}:no_load_speed`}
                        onClick={() =>
                          openOrToggleEvidence({
                            fieldKey: `actuator:${act.actuatorId}:no_load_speed`,
                            fieldLabel: `${act.actuatorId} 무부하 속도`,
                            badge: act.noLoadSpeed!.badge,
                            source: act.noLoadSpeed!.source,
                          })
                        }
                      />
                    </div>
                  )}

                  {act.continuousTorqueLimit && (
                    <div
                      className="kin-joint-row"
                      data-joint-actuator-field={`${act.actuatorId}:continuous_torque_limit`}
                    >
                      <span className="kin-joint-row__label">연속 토크</span>
                      <span
                        className="kin-joint-row__value"
                        data-joint-value={`${act.actuatorId}:continuous_torque_limit`}
                      >
                        {formatJointNumber(act.continuousTorqueLimit.value, 3)}
                      </span>
                      <span className="kin-joint-row__unit">
                        {act.continuousTorqueLimit.unit}
                      </span>
                      <JointFieldBadge
                        kind={act.continuousTorqueLimit.badge}
                        ctl={`${act.actuatorId} 연속 토크 배지`}
                        ariaLabel={`연속 토크 상한 배지 ${VALUE_BADGE_LABELS[act.continuousTorqueLimit.badge]}. 누르면 근거를 엽니다`}
                        expanded={
                          activeEvidence?.fieldKey ===
                          `actuator:${act.actuatorId}:continuous_torque_limit`
                        }
                        onClick={() =>
                          openOrToggleEvidence({
                            fieldKey: `actuator:${act.actuatorId}:continuous_torque_limit`,
                            fieldLabel: `${act.actuatorId} 연속 토크 상한`,
                            badge: act.continuousTorqueLimit!.badge,
                            source: act.continuousTorqueLimit!.source,
                            modelNote:
                              "열 가열 모델이 없어 시뮬레이션에서 연속 토크 상한으로 토크를 자르지 않습니다.",
                          })
                        }
                      />
                    </div>
                  )}

                  {act.ratedVoltage && (
                    <div
                      className="kin-joint-row"
                      data-joint-actuator-field={`${act.actuatorId}:rated_voltage`}
                    >
                      <span className="kin-joint-row__label">정격 전압</span>
                      <span
                        className="kin-joint-row__value"
                        data-joint-value={`${act.actuatorId}:rated_voltage`}
                      >
                        {formatJointNumber(act.ratedVoltage.value, 2)}
                      </span>
                      <span className="kin-joint-row__unit">{act.ratedVoltage.unit}</span>
                      <JointFieldBadge
                        kind={act.ratedVoltage.badge}
                        ctl={`${act.actuatorId} 정격 전압 배지`}
                        ariaLabel={`정격 전압 배지 ${VALUE_BADGE_LABELS[act.ratedVoltage.badge]}. 누르면 근거를 엽니다`}
                        expanded={
                          activeEvidence?.fieldKey === `actuator:${act.actuatorId}:rated_voltage`
                        }
                        onClick={() =>
                          openOrToggleEvidence({
                            fieldKey: `actuator:${act.actuatorId}:rated_voltage`,
                            fieldLabel: `${act.actuatorId} 정격 전압`,
                            badge: act.ratedVoltage!.badge,
                            source: act.ratedVoltage!.source,
                          })
                        }
                      />
                    </div>
                  )}

                  {act.torqueSpeedCurve && (
                    <div
                      className="kin-joint-row"
                      data-joint-actuator-field={`${act.actuatorId}:torque_speed`}
                    >
                      <span className="kin-joint-row__label">곡선 점</span>
                      <span className="kin-joint-row__value">
                        {act.torqueSpeedCurve.pointCount}
                      </span>
                      <span className="kin-joint-row__unit">점</span>
                      <JointFieldBadge
                        kind={act.torqueSpeedCurve.badge}
                        ctl={`${act.actuatorId} 토크-속도 곡선 배지`}
                        ariaLabel={`토크-속도 곡선 배지 ${VALUE_BADGE_LABELS[act.torqueSpeedCurve.badge]}. 누르면 근거를 엽니다`}
                        expanded={
                          activeEvidence?.fieldKey === `actuator:${act.actuatorId}:torque_speed`
                        }
                        onClick={() =>
                          openOrToggleEvidence({
                            fieldKey: `actuator:${act.actuatorId}:torque_speed`,
                            fieldLabel: `${act.actuatorId} 토크-속도 곡선`,
                            badge: act.torqueSpeedCurve!.badge,
                            source: act.torqueSpeedCurve!.source,
                          })
                        }
                      />
                    </div>
                  )}
                </div>
              ))
            )}
          </div>
        )}

        <div className="kin-joint-divider" />

        {/* Section 5: Connected rigid bodies (parent `a`, child `b`) */}
        <button
          type="button"
          className="kin-joint-accordion-btn"
          data-ctl="연결된 강체 2"
          aria-expanded={openSection === "bodies"}
          aria-controls={bodiesRegionId}
          onClick={() => toggleAccordion("bodies")}
        >
          {openSection === "bodies" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>연결된 강체 2</span>
          <span className="kin-joint-accordion-btn__hint">
            {currentVm.parent.partName} · {currentVm.child.partName}
          </span>
        </button>

        {openSection === "bodies" && (
          <div
            id={bodiesRegionId}
            role="region"
            aria-label="연결된 강체"
            className="kin-joint-card"
            data-joint-section="bodies"
          >
            {[currentVm.parent, currentVm.child].map((endpoint) => (
              <button
                key={`${endpoint.role}:${endpoint.instanceId}`}
                type="button"
                className="kin-joint-link-btn"
                data-ctl={`${endpoint.roleLabel} 선택`}
                data-joint-body={endpoint.instanceId}
                onClick={() => onSelectBody?.(endpoint.instanceId)}
              >
                <span>
                  {endpoint.partName} ({endpoint.instanceId})
                </span>
                <span className="kin-joint-link-btn__meta">
                  {endpoint.roleLabel} · {endpoint.snapPoint}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Footer shortcut hint (SC-02 S3) */}
      <div className="kin-joint-inspector__footer">
        {readOnly ? (
          <span>실행 모드 · 보기만 됩니다</span>
        ) : (
          <>
            <kbd className="kin-joint-inspector__kbd">Enter</kbd>
            <span>확정</span>
            <kbd className="kin-joint-inspector__kbd">Esc</kbd>
            <span>취소 · 되돌리기는 ⋯ 메뉴</span>
          </>
        )}
      </div>
    </aside>
  );
}
