/**
 * Actuator & control schedule inspector panel (`B-06d`, issue #118; approved design `SC-02` S4).
 *
 * Displays and edits a selected `Actuator` (motor or thruster) and its time-interval control
 * schedule with strict V1 & V5 honesty guarantees:
 * - Motor specifications (`stall_torque`, `no_load_speed`, `continuous_torque_limit`,
 *   `stall_current`, `no_load_current`, `rated_voltage`, `gear_ratio`) read verbatim from
 *   `PartDef.specs` / `PartDef.curves` with original V5 provenance badges.
 * - Thruster specifications: read-only cited catalog maximum (`8.896 N`, `인용`), editable
 *   declared per-nozzle thrust (`ReplacePartDef`) with automatic `"카탈로그 밖 · 사용자 선언"`
 *   badge modifier and honesty note whenever outside the cited cold-gas catalog range.
 * - Interactive curve editor & live SVG plot (`torque_speed` for motor, `thrust` for thruster),
 *   validating `kinetra_core.partdef` invariants and emitting `ReplacePartDef`.
 * - Supply inspector (`battery` or `tank`) with editable `initial_charge` / `initial_fill`
 *   (`SetParameter`) and analytical L0 propellant consumption summary.
 * - Time-interval control schedule editor (`[start, end)` s, command in `[-1, 1]` for motor /
 *   `[0, 1]` for thruster) with overlap validation, mini timeline bar, and protocol
 *   `AddControlEntry` / `ReplaceControlEntry` / `RemoveControlEntry` emission.
 * - Agent-drafted schedule review (dashed border + `추정` badge, never applied before explicit
 *   user `"수락"` or `"거절"`).
 * - Progressive disclosure accordion (at most one section open at a time, SC-02 §0), zero
 *   `primary` buttons, evidence popover clickable even in read-only run mode.
 */

import type {
  ActuateEntry,
  Actuator,
  CurvePoint,
  EditCommand,
  Instance,
  Joint,
  PartDef,
  SeparateEntry,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronRightIcon, CloseIcon } from "../icons.tsx";
import {
  DRAFT_SCHEDULE_NOTE,
  OUT_OF_CATALOG_THRUST_NOTE,
  buildActuatorViewModel,
  createAcceptDraftScheduleCommands,
  createAddScheduleEntryCommand,
  createRemoveScheduleEntryCommand,
  createReplaceScheduleEntryCommand,
  createSetSupplyFractionCommand,
  createSetThrusterRatedThrustCommand,
  createUpdateActuatorCurveCommand,
  formatActuatorNumber,
  formatThrustDisplay,
  generateScheduleEntryId,
  validateCurvePointsInput,
  validateRatedThrustInput,
  validateScheduleEntryInput,
  validateSupplyFractionInput,
  type ActuatorSpecMetricViewModel,
  type ActuatorValueEvidence,
  type ActuatorViewModel,
  type AgentScheduleDraft,
  type ScheduleEntryViewModel,
} from "./actuator-contract.ts";
import "./actuator-inspector.css";

export type ActuatorAccordionSection = "curve" | "supply" | "schedule" | "attachment" | null;

export interface ActuatorInspectorProps {
  /** Selected actuator; `null` renders the SC-02 S5 empty state. */
  readonly actuator: Actuator | null;
  /** Project instances (resolves attached part & supply instance). */
  readonly instances?: readonly Instance[];
  /** Project part definitions (resolves motor/thruster specs, curves & supply parameters). */
  readonly parts?: readonly PartDef[];
  /** Project joints (resolves driven joint for motors). */
  readonly joints?: readonly Joint[];
  /** Project control schedule entries (filtered to `actuator.id` and used for unique id allocation). */
  readonly scheduleEntries?: readonly (ActuateEntry | SeparateEntry)[];
  /** Optional unaccepted agent-drafted control schedule entries (`estimate` badge + dashed UI). */
  readonly agentDraft?: AgentScheduleDraft | null;
  /** When true (e.g. run mode), edits are locked while ValueBadges remain clickable (V1/V5). */
  readonly readOnly?: boolean;
  /** Author identifier written to `Source.declared_by` on user edits. */
  readonly declaredBy?: string;
  /** Timestamp supplier for deterministic command generation in tests. */
  readonly nowIso?: () => string;
  /** Called whenever a valid edit emits one or more protocol `EditCommand`s. */
  readonly onEmitCommands?: (commands: readonly EditCommand[]) => void;
  /** Called when the user rejects the pending agent draft schedule. */
  readonly onDismissDraft?: () => void;
  /** Optional callback invoked whenever any `ValueBadge` is clicked (in addition to inline popover). */
  readonly onInspectBadge?: (evidence: ActuatorValueEvidence) => void;
  /** Optional callback when the user clicks the attached rigid body in the attachment section. */
  readonly onSelectBody?: (instanceId: string) => void;
  /** Optional callback when the user clicks the driven joint in the attachment section. */
  readonly onSelectJoint?: (jointId: string) => void;
  /** Optional panel collapse button callback (SC-02 header control). */
  readonly onCollapse?: () => void;
  /** Optional initial open accordion section (default `null` per SC-02 S4 (a)). */
  readonly initialOpenSection?: ActuatorAccordionSection;
}

interface CurveRowDraft {
  readonly xText: string;
  readonly yText: string;
}

interface ScheduleRowDraft {
  readonly startText: string;
  readonly endText: string;
  readonly commandText: string;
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

function InfoIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
      className="kin-actuator-inspector__banner-icon"
    >
      <circle cx="6" cy="6" r="4.8" />
      <path d="M6 5.5v3M6 3.6v.2" />
    </svg>
  );
}

function ActuatorFieldBadge({
  kind,
  modifier,
  ctl,
  ariaLabel,
  expanded,
  onClick,
}: {
  readonly kind: ActuatorValueEvidence["badge"];
  readonly modifier?: string;
  readonly ctl: string;
  readonly ariaLabel: string;
  readonly expanded: boolean;
  readonly onClick: () => void;
}): ReactElement {
  if (kind === "sim") {
    return (
      <ValueBadge
        kind="sim"
        modifier={modifier}
        data-ctl={ctl}
        data-badge-kind={kind}
        data-badge-modifier={modifier ?? ""}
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
      modifier={modifier}
      data-ctl={ctl}
      data-badge-kind={kind}
      data-badge-modifier={modifier ?? ""}
      aria-haspopup="dialog"
      aria-expanded={expanded}
      aria-label={ariaLabel}
      onClick={onClick}
    />
  );
}

function ActuatorEvidencePopover({
  evidence,
  onClose,
}: {
  readonly evidence: ActuatorValueEvidence;
  readonly onClose: () => void;
}): ReactElement {
  const badgeLabel = [evidence.modifier, VALUE_BADGE_LABELS[evidence.badge]]
    .filter(Boolean)
    .join(" · ");
  return (
    <div
      className="kin-actuator-popover"
      role="dialog"
      aria-label={`${evidence.fieldLabel} 출처 근거`}
      data-actuator-popover="1"
      data-popover-field={evidence.fieldKey}
      data-popover-badge={evidence.badge}
    >
      <div className="kin-actuator-popover__head">
        <span className="kin-actuator-popover__title">
          {evidence.fieldLabel} · {badgeLabel}
        </span>
        <button
          type="button"
          className="kin-actuator-inspector__icon-btn"
          aria-label="근거 닫기"
          data-ctl="근거 닫기"
          onClick={onClose}
        >
          <CloseIcon />
        </button>
      </div>

      <dl className="kin-actuator-popover__dl">
        <div className="kin-actuator-popover__item">
          <dt className="kin-actuator-popover__dt">출처</dt>
          <dd className="kin-actuator-popover__dd">{evidence.source.ref}</dd>
        </div>
        {evidence.source.locator && (
          <div className="kin-actuator-popover__item">
            <dt className="kin-actuator-popover__dt">위치</dt>
            <dd className="kin-actuator-popover__dd">{evidence.source.locator}</dd>
          </div>
        )}
        {evidence.source.license && (
          <div className="kin-actuator-popover__item">
            <dt className="kin-actuator-popover__dt">라이선스</dt>
            <dd className="kin-actuator-popover__dd">{evidence.source.license}</dd>
          </div>
        )}
        {evidence.source.declared_by && (
          <div className="kin-actuator-popover__item">
            <dt className="kin-actuator-popover__dt">선언자</dt>
            <dd className="kin-actuator-popover__dd">{evidence.source.declared_by}</dd>
          </div>
        )}
        {evidence.source.declared_at && (
          <div className="kin-actuator-popover__item">
            <dt className="kin-actuator-popover__dt">선언 시각</dt>
            <dd className="kin-actuator-popover__dd kin-actuator-inspector__mono">
              {evidence.source.declared_at}
            </dd>
          </div>
        )}
        {evidence.modelNote && (
          <div className="kin-actuator-popover__item">
            <dt className="kin-actuator-popover__dt">모델 한계</dt>
            <dd className="kin-actuator-popover__dd">{evidence.modelNote}</dd>
          </div>
        )}
      </dl>
    </div>
  );
}

function CurvePlotSvg({
  points,
  xUnit,
  yUnit,
  title,
}: {
  readonly points: readonly CurvePoint[];
  readonly xUnit: string;
  readonly yUnit: string;
  readonly title: string;
}): ReactElement {
  const width = 272;
  const height = 104;
  const padLeft = 38;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 24;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const validPoints = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const maxX = Math.max(1e-6, ...validPoints.map((p) => p.x));
  const maxY = Math.max(1e-6, ...validPoints.map((p) => p.y));
  const minX = Math.min(0, ...validPoints.map((p) => p.x));
  const minY = Math.min(0, ...validPoints.map((p) => p.y));
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);

  const coords = validPoints.map((p) => ({
    cx: padLeft + ((p.x - minX) / spanX) * plotW,
    cy: padTop + plotH - ((p.y - minY) / spanY) * plotH,
  }));
  const polylinePoints = coords.map((c) => `${c.cx.toFixed(1)},${c.cy.toFixed(1)}`).join(" ");
  const midY = padTop + plotH / 2;
  const baseY = padTop + plotH;

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`${title} 그래프 (${validPoints.length}개 점, 가로 ${xUnit}, 세로 ${yUnit})`}
      className="kin-actuator-curve-svg"
      data-actuator-curve-svg="1"
    >
      <path d={`M${padLeft} ${midY}H${width - padRight}`} className="kin-actuator-curve-svg__grid" />
      <path
        d={`M${padLeft} ${padTop}V${baseY}H${width - padRight}`}
        className="kin-actuator-curve-svg__axis"
      />
      {coords.length >= 2 && (
        <polyline points={polylinePoints} className="kin-actuator-curve-svg__line" />
      )}
      {coords.map((c, idx) => (
        <circle
          key={idx}
          cx={c.cx}
          cy={c.cy}
          r="2.5"
          className="kin-actuator-curve-svg__dot"
        />
      ))}
      <text x={padLeft - 4} y={padTop + 4} textAnchor="end" className="kin-actuator-curve-svg__label">
        {formatActuatorNumber(maxY, 2)}
      </text>
      <text x={padLeft - 4} y={baseY + 3} textAnchor="end" className="kin-actuator-curve-svg__label">
        {formatActuatorNumber(minY, 2)}
      </text>
      <text x={2} y={midY + 3} className="kin-actuator-curve-svg__label">
        {yUnit}
      </text>
      <text x={padLeft} y={height - 6} textAnchor="start" className="kin-actuator-curve-svg__label">
        {formatActuatorNumber(minX, 2)}
      </text>
      <text
        x={width - padRight}
        y={height - 6}
        textAnchor="end"
        className="kin-actuator-curve-svg__label"
      >
        {formatActuatorNumber(maxX, 2)} {xUnit}
      </text>
    </svg>
  );
}

function ScheduleTimelineSvg({
  entries,
  isDraft,
}: {
  readonly entries: readonly ScheduleEntryViewModel[];
  readonly isDraft: boolean;
}): ReactElement {
  const width = 272;
  const height = 44;
  const padLeft = 8;
  const padRight = 8;
  const barY = 8;
  const barH = 16;
  const plotW = width - padLeft - padRight;
  const maxEnd = Math.max(1, ...entries.map((e) => e.end));

  return (
    <svg
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label={`제어 스케줄 타임라인 (${entries.length}개 구간, 0 ~ ${formatActuatorNumber(maxEnd, 2)} s)`}
      className="kin-actuator-schedule-timeline"
      data-actuator-schedule-timeline="1"
    >
      <line
        x1={padLeft}
        y1={barY + barH}
        x2={width - padRight}
        y2={barY + barH}
        className="kin-actuator-curve-svg__axis"
      />
      {entries.map((entry) => {
        const x = padLeft + (entry.start / maxEnd) * plotW;
        const w = Math.max(2, ((entry.end - entry.start) / maxEnd) * plotW);
        const h = Math.max(4, Math.abs(entry.command) * barH);
        const y = barY + (barH - h);
        return (
          <rect
            key={entry.id}
            x={x}
            y={y}
            width={w}
            height={h}
            rx={2}
            className={
              isDraft
                ? "kin-actuator-schedule-timeline__bar kin-actuator-schedule-timeline__bar--draft"
                : "kin-actuator-schedule-timeline__bar"
            }
          />
        );
      })}
      <text x={padLeft} y={height - 4} textAnchor="start" className="kin-actuator-curve-svg__label">
        0 s
      </text>
      <text
        x={width - padRight}
        y={height - 4}
        textAnchor="end"
        className="kin-actuator-curve-svg__label"
      >
        {formatActuatorNumber(maxEnd, 2)} s
      </text>
    </svg>
  );
}

export function ActuatorInspector({
  actuator,
  instances,
  parts,
  joints,
  scheduleEntries,
  agentDraft = null,
  readOnly = false,
  declaredBy = "studio-user",
  nowIso = () => new Date().toISOString(),
  onEmitCommands,
  onDismissDraft,
  onInspectBadge,
  onSelectBody,
  onSelectJoint,
  onCollapse,
  initialOpenSection = null,
}: ActuatorInspectorProps): ReactElement {
  const baseId = useId();
  const [openSection, setOpenSection] = useState<ActuatorAccordionSection>(initialOpenSection);
  const [activePopover, setActivePopover] = useState<ActuatorValueEvidence | null>(null);
  const [changeNotice, setChangeNotice] = useState<string | null>(null);

  const vm: ActuatorViewModel | null = useMemo(() => {
    if (!actuator) return null;
    return buildActuatorViewModel({
      actuator,
      instances,
      parts,
      joints,
      scheduleEntries,
      agentDraft,
    });
  }, [actuator, instances, parts, joints, scheduleEntries, agentDraft]);

  const activePart: PartDef | null = useMemo(() => {
    if (!vm?.attachment.partId) return null;
    return parts?.find((p) => p.id === vm.attachment.partId) ?? null;
  }, [vm?.attachment.partId, parts]);

  const allScheduleIds = useMemo(() => {
    const ids = new Set<string>();
    for (const entry of scheduleEntries ?? []) {
      ids.add(entry.id);
    }
    return ids;
  }, [scheduleEntries]);

  // --- Thruster declared thrust draft state ---
  const thrustDisplay = vm?.thrusterSpecs?.ratedThrust
    ? formatThrustDisplay(vm.thrusterSpecs.ratedThrust.value)
    : null;
  const [thrustText, setThrustText] = useState<string>(thrustDisplay?.valueText ?? "");
  const [thrustUnit, setThrustUnit] = useState<"N" | "kN">(thrustDisplay?.unit ?? "N");
  const [thrustError, setThrustError] = useState<string | null>(null);

  // --- Curve editor draft rows ---
  const [curveDraftRows, setCurveDraftRows] = useState<CurveRowDraft[]>([]);
  const [curveError, setCurveError] = useState<string | null>(null);

  // --- Supply initial fraction draft ---
  const [fractionText, setFractionText] = useState<string>("");
  const [fractionError, setFractionError] = useState<string | null>(null);

  // --- Schedule row edit drafts (keyed by entry.id) ---
  const [entryDrafts, setEntryDrafts] = useState<Record<string, ScheduleRowDraft>>({});
  const [entryErrors, setEntryErrors] = useState<Record<string, string | null>>({});

  // --- Agent draft schedule editable rows ---
  const [agentDraftRows, setAgentDraftRows] = useState<
    Array<{ readonly id: string; startText: string; endText: string; commandText: string }>
  >([]);
  const [agentDraftError, setAgentDraftError] = useState<string | null>(null);

  // --- New schedule interval form ---
  const defaultNewStart = useMemo(() => {
    if (!vm || vm.scheduleEntries.length === 0) return "0";
    const maxEnd = Math.max(...vm.scheduleEntries.map((e) => e.end));
    return formatActuatorNumber(maxEnd, 3);
  }, [vm]);
  const [newStartText, setNewStartText] = useState<string>(defaultNewStart);
  const [newEndText, setNewEndText] = useState<string>("1");
  const [newCommandText, setNewCommandText] = useState<string>("1");
  const [newEntryError, setNewEntryError] = useState<string | null>(null);

  // Reset local editor buffers when selected actuator changes
  const actuatorId = actuator?.id ?? null;
  useEffect(() => {
    setOpenSection(initialOpenSection);
    setActivePopover(null);
    setChangeNotice(null);
    setThrustError(null);
    setCurveError(null);
    setFractionError(null);
    setEntryErrors({});
    setAgentDraftError(null);
    setNewEntryError(null);
  }, [actuatorId, initialOpenSection]);

  // Sync thruster thrust input when model changes
  useEffect(() => {
    if (vm?.thrusterSpecs?.ratedThrust) {
      const disp = formatThrustDisplay(vm.thrusterSpecs.ratedThrust.value);
      setThrustText(disp.valueText);
      setThrustUnit(disp.unit);
      setThrustError(null);
    }
  }, [vm?.thrusterSpecs?.ratedThrust?.value]);

  // Sync curve table rows when curve changes
  useEffect(() => {
    if (vm?.curve) {
      setCurveDraftRows(
        vm.curve.points.map((pt) => ({
          xText: formatActuatorNumber(pt.x, 4),
          yText: formatActuatorNumber(pt.y, 4),
        })),
      );
      setCurveError(null);
    } else {
      setCurveDraftRows([]);
    }
  }, [vm?.curve]);

  // Sync supply fraction input when model changes
  useEffect(() => {
    if (vm?.supply?.initialFraction) {
      setFractionText(formatActuatorNumber(vm.supply.initialFraction.value, 3));
      setFractionError(null);
    } else {
      setFractionText("");
    }
  }, [vm?.supply?.initialFraction?.value, vm?.supply?.instanceId]);

  // Sync schedule row drafts when committed schedule entries change
  useEffect(() => {
    if (!vm) {
      setEntryDrafts({});
      return;
    }
    const next: Record<string, ScheduleRowDraft> = {};
    for (const e of vm.scheduleEntries) {
      next[e.id] = {
        startText: formatActuatorNumber(e.start, 3),
        endText: formatActuatorNumber(e.end, 3),
        commandText: formatActuatorNumber(e.command, 3),
      };
    }
    setEntryDrafts(next);
    setEntryErrors({});
    const nextStart =
      vm.scheduleEntries.length === 0
        ? 0
        : Math.max(...vm.scheduleEntries.map((e) => e.end));
    setNewStartText(formatActuatorNumber(nextStart, 3));
    setNewEndText(formatActuatorNumber(nextStart + 1, 3));
    setNewCommandText("1");
  }, [vm?.scheduleEntries, vm?.id]);

  // Sync agent draft editable rows
  useEffect(() => {
    if (!vm) {
      setAgentDraftRows([]);
      return;
    }
    setAgentDraftRows(
      vm.draftEntries.map((e) => ({
        id: e.id,
        startText: formatActuatorNumber(e.start, 3),
        endText: formatActuatorNumber(e.end, 3),
        commandText: formatActuatorNumber(e.command, 3),
      })),
    );
    setAgentDraftError(null);
  }, [vm?.draftEntries, vm?.id]);

  function inspectEvidence(evidence: ActuatorValueEvidence): void {
    setActivePopover((prev) => (prev?.fieldKey === evidence.fieldKey ? null : evidence));
    onInspectBadge?.(evidence);
  }

  function toggleSection(section: Exclude<ActuatorAccordionSection, null>): void {
    setOpenSection((prev) => (prev === section ? null : section));
  }

  function handleAccordionKeyDown(
    e: KeyboardEvent<HTMLButtonElement>,
    current: Exclude<ActuatorAccordionSection, null>,
  ): void {
    const order: readonly Exclude<ActuatorAccordionSection, null>[] = [
      "curve",
      "supply",
      "schedule",
      "attachment",
    ];
    const idx = order.indexOf(current);
    if (idx < 0) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const nextIdx = (idx + (e.key === "ArrowDown" ? 1 : -1) + order.length) % order.length;
      const targetKey = order[nextIdx]!;
      const btn = e.currentTarget
        .closest("[data-actuator-inspector]")
        ?.querySelector<HTMLButtonElement>(`[data-accordion-key="${targetKey}"]`);
      btn?.focus();
    }
  }

  function handlePanelKeyDown(e: KeyboardEvent<HTMLElement>): void {
    if (e.key === "Escape" && activePopover) {
      e.stopPropagation();
      setActivePopover(null);
    }
  }

  // --- Empty state (SC-02 S5) ---
  if (!actuator || !vm) {
    return (
      <aside
        className="kin-actuator-inspector"
        aria-label="액추에이터 인스펙터"
        data-actuator-inspector="1"
        data-actuator-state="empty"
      >
        <div className="kin-actuator-inspector__header">
          <span className="kin-actuator-inspector__header-title">인스펙터</span>
          <button
            type="button"
            className="kin-actuator-inspector__icon-btn"
            aria-label="인스펙터 접기"
            data-ctl="패널 접기"
            onClick={onCollapse}
          >
            <ChevronRightIcon />
          </button>
        </div>
        <div className="kin-actuator-empty">
          <h2 className="kin-actuator-empty__title">선택한 액추에이터가 없습니다</h2>
          <p className="kin-actuator-empty__desc">
            뷰포트 또는 조립체 목록에서 모터나 추력기를 선택하면 곡선과 제어 스케줄을 편집할 수
            있습니다.
          </p>
        </div>
      </aside>
    );
  }

  const activeVm = vm;

  // --- Commit handlers ---

  function commitDeclaredThrust(): void {
    if (readOnly || !activePart || !activeVm.thrusterSpecs) return;
    const res = validateRatedThrustInput(thrustText, thrustUnit);
    if (!res.valid || res.thrustN == null) {
      setThrustError(res.error);
      return;
    }
    setThrustError(null);
    const cmd = createSetThrusterRatedThrustCommand({
      part: activePart,
      nextThrustN: res.thrustN,
      declaredBy,
      declaredAt: nowIso(),
    });
    const prevDisp = activeVm.thrusterSpecs.ratedThrust
      ? formatThrustDisplay(activeVm.thrusterSpecs.ratedThrust.value)
      : null;
    const nextDisp = formatThrustDisplay(res.thrustN);
    setChangeNotice(
      prevDisp
        ? `선언 노즐당 추력: ${prevDisp.valueText} ${prevDisp.unit} → ${nextDisp.valueText} ${nextDisp.unit}`
        : `선언 노즐당 추력: ${nextDisp.valueText} ${nextDisp.unit}`,
    );
    onEmitCommands?.([cmd]);
  }

  function commitCurveEdit(): void {
    if (readOnly || !activePart || !activeVm.curve) return;
    const res = validateCurvePointsInput(curveDraftRows, activeVm.curve.name);
    if (!res.valid || !res.points) {
      setCurveError(res.error);
      return;
    }
    setCurveError(null);
    const cmd = createUpdateActuatorCurveCommand({
      part: activePart,
      curveName: activeVm.curve.name,
      points: res.points,
      declaredBy,
      declaredAt: nowIso(),
    });
    setChangeNotice(`${activeVm.curve.title} 업데이트 (${res.points.length}개 점 · 사용자 선언)`);
    onEmitCommands?.([cmd]);
  }

  function commitSupplyFraction(): void {
    if (readOnly || !activeVm.supply?.initialFraction) return;
    const info = activeVm.supply.initialFraction;
    const res = validateSupplyFractionInput(fractionText, info.min, info.max);
    if (!res.valid || res.fraction == null) {
      setFractionError(res.error);
      return;
    }
    setFractionError(null);
    const cmd = createSetSupplyFractionCommand({
      supplyInstanceId: activeVm.supply.instanceId,
      paramName: info.paramName,
      fraction: res.fraction,
      declaredBy,
      declaredAt: nowIso(),
    });
    setChangeNotice(
      `${info.label}: ${formatActuatorNumber(info.value, 3)} → ${formatActuatorNumber(res.fraction, 3)}`,
    );
    onEmitCommands?.([cmd]);
  }

  function commitReplaceScheduleRow(entry: ScheduleEntryViewModel): void {
    if (readOnly) return;
    const draft = entryDrafts[entry.id];
    if (!draft) return;
    const res = validateScheduleEntryInput(
      draft.startText,
      draft.endText,
      draft.commandText,
      activeVm.kind,
      activeVm.scheduleEntries,
      entry.id,
      "fraction",
    );
    if (!res.valid || res.start == null || res.end == null || res.command == null) {
      setEntryErrors((prev) => ({ ...prev, [entry.id]: res.error }));
      return;
    }
    setEntryErrors((prev) => ({ ...prev, [entry.id]: null }));
    const cmd = createReplaceScheduleEntryCommand({
      id: entry.id,
      actuatorId: activeVm.id,
      start: res.start,
      end: res.end,
      command: res.command,
      declaredBy,
      declaredAt: nowIso(),
    });
    setChangeNotice(
      `스케줄 ${entry.id}: [${formatActuatorNumber(res.start, 3)}, ${formatActuatorNumber(res.end, 3)}) s · 명령 ${formatActuatorNumber(res.command, 3)}`,
    );
    onEmitCommands?.([cmd]);
  }

  function commitRemoveScheduleRow(entryId: string): void {
    if (readOnly) return;
    const cmd = createRemoveScheduleEntryCommand(entryId);
    setChangeNotice(`스케줄 ${entryId} 삭제`);
    onEmitCommands?.([cmd]);
  }

  function commitAddScheduleRow(): void {
    if (readOnly) return;
    const res = validateScheduleEntryInput(
      newStartText,
      newEndText,
      newCommandText,
      activeVm.kind,
      activeVm.scheduleEntries,
      null,
      "fraction",
    );
    if (!res.valid || res.start == null || res.end == null || res.command == null) {
      setNewEntryError(res.error);
      return;
    }
    setNewEntryError(null);
    const id = generateScheduleEntryId(activeVm.id, allScheduleIds);
    const cmd = createAddScheduleEntryCommand({
      id,
      actuatorId: activeVm.id,
      start: res.start,
      end: res.end,
      command: res.command,
      declaredBy,
      declaredAt: nowIso(),
    });
    setChangeNotice(
      `스케줄 ${id} 추가: [${formatActuatorNumber(res.start, 3)}, ${formatActuatorNumber(res.end, 3)}) s`,
    );
    onEmitCommands?.([cmd]);
  }

  function commitAcceptAgentDraft(): void {
    if (readOnly || agentDraftRows.length === 0) return;
    const validated: Array<{ id: string; start: number; end: number; command: number }> = [];
    for (let i = 0; i < agentDraftRows.length; i += 1) {
      const row = agentDraftRows[i]!;
      const res = validateScheduleEntryInput(
        row.startText,
        row.endText,
        row.commandText,
        activeVm.kind,
        validated,
        null,
        "fraction",
      );
      if (!res.valid || res.start == null || res.end == null || res.command == null) {
        setAgentDraftError(`초안 ${i + 1}행: ${res.error}`);
        return;
      }
      validated.push({
        id: row.id,
        start: res.start,
        end: res.end,
        command: res.command,
      });
    }
    setAgentDraftError(null);
    const cmds = createAcceptDraftScheduleCommands({
      actuatorId: activeVm.id,
      existingEntries: activeVm.scheduleEntries,
      acceptedDraftEntries: validated,
      declaredBy,
      declaredAt: nowIso(),
    });
    setChangeNotice(`에이전트 제어 스케줄 초안 수락 (${validated.length}개 구간 · 사용자 선언)`);
    onEmitCommands?.(cmds);
  }

  function renderSpecRow(metric: ActuatorSpecMetricViewModel | null): ReactElement | null {
    if (!metric) return null;
    const fieldKey = `spec:${metric.name}`;
    return (
      <div className="kin-actuator-row" key={metric.name} data-actuator-metric={metric.name}>
        <span className="kin-actuator-row__label">{metric.label}</span>
        <span
          className="kin-actuator-row__value"
          data-actuator-value={metric.name}
        >
          {formatActuatorNumber(metric.value, 3)}
        </span>
        <span className="kin-actuator-row__unit">{metric.displayUnit}</span>
        <ActuatorFieldBadge
          kind={metric.badge}
          modifier={metric.modifier}
          ctl={`${metric.label} 배지`}
          ariaLabel={`${metric.label} 값 배지 ${VALUE_BADGE_LABELS[metric.badge]}. 누르면 근거를 엽니다`}
          expanded={activePopover?.fieldKey === fieldKey}
          onClick={() =>
            inspectEvidence({
              fieldKey,
              fieldLabel: metric.label,
              badge: metric.badge,
              modifier: metric.modifier,
              source: metric.source,
              modelNote: activeVm.modelNote,
            })
          }
        />
      </div>
    );
  }

  const liveCurvePoints: CurvePoint[] = curveDraftRows
    .map((r) => ({ x: Number(r.xText), y: Number(r.yText) }))
    .filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));

  const scheduleSummaryText = activeVm.hasDraftSchedule
    ? "에이전트 초안 · 수락 대기"
    : activeVm.scheduleEntries.length > 0
      ? `${activeVm.scheduleEntries.length}개 구간`
      : "비어 있음";

  const supplyHeaderLabel = activeVm.kind === "motor" ? "배터리 · 전력" : "추진제 · 탱크";
  const supplySummaryText = activeVm.supply ? activeVm.supply.instanceId : "미연결";

  return (
    <aside
      className="kin-actuator-inspector"
      aria-label="액추에이터 인스펙터"
      data-actuator-inspector="1"
      data-actuator-state={readOnly ? "readonly" : "ready"}
      data-actuator-kind={activeVm.kind}
      data-actuator-id={activeVm.id}
      onKeyDown={handlePanelKeyDown}
    >
      {/* Fixed header (SC-02) */}
      <div className="kin-actuator-inspector__header">
        <span className="kin-actuator-inspector__header-title">인스펙터</span>
        <button
          type="button"
          className="kin-actuator-inspector__icon-btn"
          aria-label="인스펙터 접기"
          data-ctl="패널 접기"
          onClick={onCollapse}
        >
          <ChevronRightIcon />
        </button>
      </div>

      {/* Fixed subject line */}
      <div className="kin-actuator-inspector__subject">
        <h2 className="kin-actuator-inspector__name" data-actuator-title="1">
          {activeVm.displayName}
        </h2>
        <span className="kin-actuator-inspector__kind">
          · 액추에이터 ({activeVm.kindLabel})
        </span>
      </div>

      {readOnly && (
        <div className="kin-actuator-inspector__banner" role="status" data-actuator-banner="readonly">
          <span className="kin-actuator-inspector__banner-icon">
            <LockIcon />
          </span>
          <span>실행 모드: 편집이 잠겼습니다. 출처 배지는 확인할 수 있습니다.</span>
        </div>
      )}

      {/* Scrollable body (SC-02 rev 2) */}
      <div className="kin-actuator-inspector__body" data-scroll="1">
        {/* Kind row */}
        <div className="kin-actuator-row" data-actuator-row="kind">
          <span className="kin-actuator-row__label">종류</span>
          <span className="kin-actuator-row__text" data-actuator-value="kind">
            {activeVm.kindLabel}
          </span>
          <ActuatorFieldBadge
            kind={activeVm.kindBadge}
            ctl="종류 배지"
            ariaLabel={`액추에이터 종류 값 배지 ${VALUE_BADGE_LABELS[activeVm.kindBadge]}. 누르면 출처를 엽니다`}
            expanded={activePopover?.fieldKey === "kind"}
            onClick={() =>
              inspectEvidence({
                fieldKey: "kind",
                fieldLabel: "액추에이터 종류",
                badge: activeVm.kindBadge,
                source: activeVm.kindSource,
                modelNote: activeVm.modelNote,
              })
            }
          />
        </div>

        {/* Motor summary metrics (B-03b: stall torque, no-load speed, current limits, voltage) */}
        {activeVm.motorSpecs && (
          <div data-actuator-motor-specs="1">
            {renderSpecRow(activeVm.motorSpecs.stallTorque)}
            {renderSpecRow(activeVm.motorSpecs.noLoadSpeed)}
            {renderSpecRow(activeVm.motorSpecs.continuousTorqueLimit)}
            {renderSpecRow(activeVm.motorSpecs.stallCurrent)}
            {renderSpecRow(activeVm.motorSpecs.noLoadCurrent)}
            {renderSpecRow(activeVm.motorSpecs.ratedVoltage)}
            {renderSpecRow(activeVm.motorSpecs.gearRatio)}
          </div>
        )}

        {/* Thruster summary metrics (SC-02 S4 & B-03c) */}
        {activeVm.thrusterSpecs && (
          <div data-actuator-thruster-specs="1">
            {/* Read-only cited catalog maximum */}
            <div className="kin-actuator-row" data-actuator-row="catalog_max_thrust">
              <span className="kin-actuator-row__label">카탈로그 최대 추력</span>
              <span className="kin-actuator-row__value" data-actuator-value="catalog_max_thrust">
                {formatActuatorNumber(activeVm.thrusterSpecs.catalogMaxThrustN, 3)}
              </span>
              <span className="kin-actuator-row__unit">N</span>
              <ActuatorFieldBadge
                kind="cite"
                ctl="카탈로그 최대 추력 배지"
                ariaLabel="카탈로그 최대 추력 값 배지 인용. 누르면 출처를 엽니다"
                expanded={activePopover?.fieldKey === "catalog_max_thrust"}
                onClick={() =>
                  inspectEvidence({
                    fieldKey: "catalog_max_thrust",
                    fieldLabel: "카탈로그 최대 추력",
                    badge: "cite",
                    source: activeVm.thrusterSpecs!.catalogMaxSource,
                  })
                }
              />
            </div>

            {/* Editable declared thrust per nozzle */}
            {activeVm.thrusterSpecs.ratedThrust && (
              <>
                <div
                  className="kin-actuator-row kin-actuator-row--stacked-badge"
                  data-actuator-row="rated_thrust"
                >
                  <label htmlFor={`${baseId}-thrust`} className="kin-actuator-row__label">
                    선언 노즐당 추력
                  </label>
                  <input
                    id={`${baseId}-thrust`}
                    type="text"
                    inputMode="decimal"
                    className={`kin-actuator-input${thrustError ? " kin-actuator-input--invalid" : ""}`}
                    data-ctl="선언 노즐당 추력 입력"
                    data-actuator-value="rated_thrust"
                    value={thrustText}
                    disabled={readOnly || activePart == null}
                    onChange={(e) => {
                      setThrustText(e.target.value);
                      setThrustError(null);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitDeclaredThrust();
                      } else if (e.key === "Escape" && activeVm.thrusterSpecs?.ratedThrust) {
                        e.preventDefault();
                        const disp = formatThrustDisplay(activeVm.thrusterSpecs.ratedThrust.value);
                        setThrustText(disp.valueText);
                        setThrustUnit(disp.unit);
                        setThrustError(null);
                      }
                    }}
                  />
                  <span className="kin-actuator-row__unit" data-actuator-unit="rated_thrust">
                    {thrustUnit}
                  </span>
                  <div className="kin-actuator-row__stacked-badge-slot">
                    <ActuatorFieldBadge
                      kind={activeVm.thrusterSpecs.ratedThrust.badge}
                      modifier={activeVm.thrusterSpecs.ratedThrust.modifier}
                      ctl="선언 노즐당 추력 배지"
                      ariaLabel={`선언 노즐당 추력 값 배지 ${activeVm.thrusterSpecs.ratedThrust.modifier ? `${activeVm.thrusterSpecs.ratedThrust.modifier}, ` : ""}${VALUE_BADGE_LABELS[activeVm.thrusterSpecs.ratedThrust.badge]}. 누르면 근거를 엽니다`}
                      expanded={activePopover?.fieldKey === "rated_thrust"}
                      onClick={() =>
                        inspectEvidence({
                          fieldKey: "rated_thrust",
                          fieldLabel: "선언 노즐당 추력",
                          badge: activeVm.thrusterSpecs!.ratedThrust!.badge,
                          modifier: activeVm.thrusterSpecs!.ratedThrust!.modifier,
                          source: activeVm.thrusterSpecs!.ratedThrust!.source,
                          modelNote: activeVm.modelNote,
                        })
                      }
                    />
                  </div>
                </div>
                {thrustError && (
                  <div className="kin-actuator-error" role="alert" data-actuator-error="rated_thrust">
                    {thrustError}
                  </div>
                )}
                {activeVm.thrusterSpecs.isOutOfCatalog && (
                  <div
                    role="note"
                    className="kin-actuator-note"
                    data-actuator-out-of-catalog="1"
                  >
                    <InfoIcon />
                    <span>{OUT_OF_CATALOG_THRUST_NOTE}</span>
                  </div>
                )}
              </>
            )}

            {renderSpecRow(activeVm.thrusterSpecs.propellantFlow)}
            {renderSpecRow(activeVm.thrusterSpecs.openingResponse)}
            {renderSpecRow(activeVm.thrusterSpecs.closingResponse)}
          </div>
        )}

        {/* Recent change confirmation line (SC-02 §2) */}
        {changeNotice && (
          <div className="kin-actuator-change" role="status" data-actuator-change="1">
            <span>{changeNotice}</span>
            <button
              type="button"
              className="kin-actuator-btn kin-actuator-btn--ghost kin-actuator-btn--sm"
              onClick={() => setChangeNotice(null)}
            >
              닫기
            </button>
          </div>
        )}

        {/* Inline V5 evidence popover */}
        {activePopover && (
          <ActuatorEvidencePopover
            evidence={activePopover}
            onClose={() => setActivePopover(null)}
          />
        )}

        {/* --- Accordion 1: Torque-Speed / Thrust Curve --- */}
        <div className="kin-actuator-divider" />
        <button
          type="button"
          className="kin-actuator-accordion__head"
          data-ctl={activeVm.curve?.title ?? "곡선"}
          data-accordion-key="curve"
          aria-expanded={openSection === "curve"}
          aria-controls={`${baseId}-sec-curve`}
          onClick={() => toggleSection("curve")}
          onKeyDown={(e) => handleAccordionKeyDown(e, "curve")}
        >
          {openSection === "curve" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>{activeVm.curve?.title ?? (activeVm.kind === "motor" ? "토크-속도 곡선" : "추력 곡선")}</span>
          <span className="kin-actuator-accordion__summary">표 + 선</span>
        </button>

        {openSection === "curve" && (
          <div
            id={`${baseId}-sec-curve`}
            role="region"
            aria-label={activeVm.curve?.title ?? "액추에이터 곡선"}
            className="kin-actuator-accordion__body"
            data-actuator-section="curve"
          >
            {activeVm.curve ? (
              <>
                <div className="kin-actuator-section-meta">
                  <span>{activeVm.curve.subtitle}</span>
                  <ActuatorFieldBadge
                    kind={activeVm.curve.badge}
                    ctl="곡선 배지"
                    ariaLabel={`${activeVm.curve.title} 값 배지 ${VALUE_BADGE_LABELS[activeVm.curve.badge]}. 누르면 근거를 엽니다`}
                    expanded={activePopover?.fieldKey === "curve"}
                    onClick={() =>
                      inspectEvidence({
                        fieldKey: "curve",
                        fieldLabel: activeVm.curve!.title,
                        badge: activeVm.curve!.badge,
                        source: activeVm.curve!.source,
                        modelNote: activeVm.modelNote,
                      })
                    }
                  />
                </div>

                <div
                  role="table"
                  aria-label={`${activeVm.curve.title} 표`}
                  className="kin-actuator-curve-table"
                >
                  <div
                    role="row"
                    className={`kin-actuator-curve-table__row${readOnly ? " kin-actuator-curve-table__row--readonly" : ""}`}
                  >
                    <span role="columnheader" className="kin-actuator-curve-table__head">
                      {activeVm.curve.xLabel} ({activeVm.curve.xUnit})
                    </span>
                    <span role="columnheader" className="kin-actuator-curve-table__head">
                      {activeVm.curve.yLabel} ({activeVm.curve.yUnit})
                    </span>
                    {!readOnly && <span role="columnheader" className="kin-actuator-curve-table__head" />}
                  </div>

                  {curveDraftRows.map((row, idx) => {
                    const activeCurve = activeVm.curve!;
                    return (
                    <div
                      key={idx}
                      role="row"
                      className={`kin-actuator-curve-table__row${readOnly ? " kin-actuator-curve-table__row--readonly" : ""}`}
                      data-curve-row={idx}
                    >
                      <input
                        type="text"
                        inputMode="decimal"
                        className={`kin-actuator-input${curveError ? " kin-actuator-input--invalid" : ""}`}
                        data-ctl={`곡선 ${idx + 1} x`}
                        aria-label={`${idx + 1}행 ${activeCurve.xLabel} ${activeCurve.xUnit}`}
                        value={row.xText}
                        disabled={readOnly || !activeCurve.editable}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCurveDraftRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, xText: val } : r)),
                          );
                          setCurveError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitCurveEdit();
                          }
                        }}
                      />
                      <input
                        type="text"
                        inputMode="decimal"
                        className={`kin-actuator-input${curveError ? " kin-actuator-input--invalid" : ""}`}
                        data-ctl={`곡선 ${idx + 1} y`}
                        aria-label={`${idx + 1}행 ${activeCurve.yLabel} ${activeCurve.yUnit}`}
                        value={row.yText}
                        disabled={readOnly || !activeCurve.editable}
                        onChange={(e) => {
                          const val = e.target.value;
                          setCurveDraftRows((prev) =>
                            prev.map((r, i) => (i === idx ? { ...r, yText: val } : r)),
                          );
                          setCurveError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitCurveEdit();
                          }
                        }}
                      />
                      {!readOnly && (
                        <button
                          type="button"
                          className="kin-actuator-inspector__icon-btn"
                          aria-label={`${idx + 1}행 삭제`}
                          data-ctl={`곡선 ${idx + 1} 삭제`}
                          disabled={curveDraftRows.length <= 2}
                          onClick={() => {
                            if (curveDraftRows.length <= 2) return;
                            setCurveDraftRows((prev) => prev.filter((_, i) => i !== idx));
                            setCurveError(null);
                          }}
                        >
                          <CloseIcon />
                        </button>
                      )}
                    </div>
                    );
                  })}
                </div>

                {curveError && (
                  <div className="kin-actuator-error" role="alert" data-actuator-error="curve">
                    {curveError}
                  </div>
                )}

                {!readOnly && activeVm.curve.editable && (
                  <div className="kin-actuator-btn-row">
                    <button
                      type="button"
                      className="kin-actuator-btn kin-actuator-btn--sm"
                      data-ctl="곡선 점 추가"
                      onClick={() => {
                        const last = liveCurvePoints[liveCurvePoints.length - 1];
                        const nextX = last ? last.x + (activeVm.curve?.name === "thrust" ? 0.05 : 5) : 1;
                        const nextY = activeVm.curve?.name === "torque_speed" ? 0 : (last?.y ?? 1);
                        setCurveDraftRows((prev) => [
                          ...prev,
                          {
                            xText: formatActuatorNumber(nextX, 3),
                            yText: formatActuatorNumber(nextY, 3),
                          },
                        ]);
                      }}
                    >
                      점 추가
                    </button>
                    <button
                      type="button"
                      className="kin-actuator-btn kin-actuator-btn--sm"
                      data-ctl="곡선 적용"
                      onClick={commitCurveEdit}
                    >
                      곡선 적용
                    </button>
                  </div>
                )}

                <CurvePlotSvg
                  points={liveCurvePoints}
                  xUnit={activeVm.curve.xUnit}
                  yUnit={activeVm.curve.yUnit}
                  title={activeVm.curve.title}
                />
                <div className="kin-actuator-subnote">
                  그림은 표를 따라 그려집니다. 고치려면 표의 칸을 고칩니다.
                </div>
                <div className="kin-actuator-subnote" data-actuator-model-note="1">
                  {activeVm.modelNote}
                </div>
              </>
            ) : (
              <div className="kin-actuator-subnote">
                이 부품 정의에는 곡선 데이터가 없습니다.
              </div>
            )}
          </div>
        )}

        {/* --- Accordion 2: Supply (Battery / Propellant Tank) --- */}
        <div className="kin-actuator-divider" />
        <button
          type="button"
          className="kin-actuator-accordion__head"
          data-ctl={supplyHeaderLabel}
          data-accordion-key="supply"
          aria-expanded={openSection === "supply"}
          aria-controls={`${baseId}-sec-supply`}
          onClick={() => toggleSection("supply")}
          onKeyDown={(e) => handleAccordionKeyDown(e, "supply")}
        >
          {openSection === "supply" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>{supplyHeaderLabel}</span>
          <span className="kin-actuator-accordion__summary">{supplySummaryText}</span>
        </button>

        {openSection === "supply" && (
          <div
            id={`${baseId}-sec-supply`}
            role="region"
            aria-label={supplyHeaderLabel}
            className="kin-actuator-accordion__body"
            data-actuator-section="supply"
          >
            {activeVm.supply ? (
              <>
                <div className="kin-actuator-section-meta">
                  <span>
                    {activeVm.supply.partName} ({activeVm.supply.instanceId})
                  </span>
                </div>
                {renderSpecRow(activeVm.supply.primaryMetric)}
                {renderSpecRow(activeVm.supply.secondaryMetric)}
                {activeVm.supply.initialFraction && (
                  <>
                    <div className="kin-actuator-row" data-actuator-row="supply_fraction">
                      <label htmlFor={`${baseId}-frac`} className="kin-actuator-row__label">
                        {activeVm.supply.initialFraction.label}
                      </label>
                      <input
                        id={`${baseId}-frac`}
                        type="text"
                        inputMode="decimal"
                        className={`kin-actuator-input${fractionError ? " kin-actuator-input--invalid" : ""}`}
                        data-ctl="공급원 초기 비율 입력"
                        value={fractionText}
                        disabled={readOnly || !activeVm.supply.initialFraction.editable}
                        onChange={(e) => {
                          setFractionText(e.target.value);
                          setFractionError(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            commitSupplyFraction();
                          }
                        }}
                      />
                      <span className="kin-actuator-row__unit">–</span>
                      <ActuatorFieldBadge
                        kind={activeVm.supply.initialFraction.badge}
                        ctl="공급원 초기 비율 배지"
                        ariaLabel={`${activeVm.supply.initialFraction.label} 값 배지 ${VALUE_BADGE_LABELS[activeVm.supply.initialFraction.badge]}. 누르면 근거를 엽니다`}
                        expanded={activePopover?.fieldKey === "supply_fraction"}
                        onClick={() =>
                          inspectEvidence({
                            fieldKey: "supply_fraction",
                            fieldLabel: activeVm.supply!.initialFraction!.label,
                            badge: activeVm.supply!.initialFraction!.badge,
                            source: activeVm.supply!.initialFraction!.source,
                          })
                        }
                      />
                    </div>
                    {fractionError && (
                      <div className="kin-actuator-error" role="alert" data-actuator-error="supply_fraction">
                        {fractionError}
                      </div>
                    )}
                  </>
                )}
              </>
            ) : (
              <div className="kin-actuator-subnote" data-actuator-supply="unmetered">
                연결된 공급원이 없습니다 (소모량 미계측).
              </div>
            )}

            {activeVm.scheduledPropellantKg != null && (
              <div className="kin-actuator-row" data-actuator-row="scheduled_propellant">
                <span className="kin-actuator-row__label">스케줄 추진제 소모</span>
                <span className="kin-actuator-row__value" data-actuator-value="scheduled_propellant">
                  {formatActuatorNumber(activeVm.scheduledPropellantKg, 4)}
                </span>
                <span className="kin-actuator-row__unit">kg</span>
                <ActuatorFieldBadge
                  kind="sim"
                  ctl="스케줄 추진제 소모 배지"
                  ariaLabel="스케줄 추진제 소모 값 배지 시뮬. 누르면 계산 근거를 엽니다"
                  expanded={activePopover?.fieldKey === "scheduled_propellant"}
                  onClick={() =>
                    inspectEvidence({
                      fieldKey: "scheduled_propellant",
                      fieldLabel: "스케줄 추진제 소모 (L0 해석 적분)",
                      badge: "sim",
                      source: {
                        ref: "제어 스케줄 구간별 추력 곡선 × 추진제 유량 적분 (L0 해석 계산, 판정 아님)",
                      },
                      modelNote: activeVm.modelNote,
                    })
                  }
                />
              </div>
            )}
            {activeVm.kind === "thruster" && (
              <div className="kin-actuator-subnote">
                다 쓰면 실행 타임라인에 &quot;추진제 고갈&quot; 표식이 생깁니다.
              </div>
            )}
          </div>
        )}

        {/* --- Accordion 3: Control Schedule --- */}
        <div className="kin-actuator-divider" />
        <button
          type="button"
          className="kin-actuator-accordion__head"
          data-ctl="제어 스케줄"
          data-accordion-key="schedule"
          aria-expanded={openSection === "schedule"}
          aria-controls={`${baseId}-sec-schedule`}
          onClick={() => toggleSection("schedule")}
          onKeyDown={(e) => handleAccordionKeyDown(e, "schedule")}
        >
          {openSection === "schedule" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>제어 스케줄</span>
          <span className="kin-actuator-accordion__summary">{scheduleSummaryText}</span>
        </button>

        {openSection === "schedule" && (
          <div
            id={`${baseId}-sec-schedule`}
            role="region"
            aria-label="제어 스케줄"
            className={`kin-actuator-accordion__body${activeVm.hasDraftSchedule ? " kin-actuator-accordion__body--draft" : ""}`}
            data-actuator-section="schedule"
            data-schedule-has-draft={activeVm.hasDraftSchedule ? "true" : "false"}
          >
            {/* Agent draft schedule (SC-02 S4 (d): dashed fields + estimate badge, secondary accept/reject) */}
            {activeVm.hasDraftSchedule && (
              <div className="kin-actuator-schedule-table" data-schedule-draft-panel="1">
                <div className="kin-actuator-section-meta">
                  <span>에이전트 초안 · 시간 구간–명령</span>
                  <ActuatorFieldBadge
                    kind="estimate"
                    ctl="스케줄 초안 배지"
                    ariaLabel="제어 스케줄 초안 값 배지 추정. 누르면 근거를 엽니다"
                    expanded={activePopover?.fieldKey === "schedule_draft"}
                    onClick={() =>
                      inspectEvidence({
                        fieldKey: "schedule_draft",
                        fieldLabel: "에이전트 제어 스케줄 초안",
                        badge: "estimate",
                        source: activeVm.draftEntries[0]?.source ?? {
                          ref: agentDraft?.note ?? "에이전트가 제안한 제어 스케줄 초안 (수락 대기)",
                        },
                      })
                    }
                  />
                </div>

                <ScheduleTimelineSvg entries={activeVm.draftEntries} isDraft />

                {agentDraftRows.map((row, idx) => (
                  <div
                    key={row.id}
                    className="kin-actuator-schedule-row kin-actuator-schedule-row--draft"
                    data-schedule-draft-row={row.id}
                  >
                    <div className="kin-actuator-schedule-row__head">
                      <span className="kin-actuator-schedule-row__id">{row.id} (초안)</span>
                    </div>
                    <div className="kin-actuator-schedule-row__fields">
                      <label className="kin-actuator-schedule-field">
                        <span className="kin-actuator-schedule-field__label">시작 s</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="kin-actuator-input kin-actuator-input--draft"
                          data-ctl={`초안 ${idx + 1} 시작`}
                          value={row.startText}
                          disabled={readOnly}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAgentDraftRows((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, startText: val } : r)),
                            );
                            setAgentDraftError(null);
                          }}
                        />
                      </label>
                      <label className="kin-actuator-schedule-field">
                        <span className="kin-actuator-schedule-field__label">종료 s</span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="kin-actuator-input kin-actuator-input--draft"
                          data-ctl={`초안 ${idx + 1} 종료`}
                          value={row.endText}
                          disabled={readOnly}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAgentDraftRows((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, endText: val } : r)),
                            );
                            setAgentDraftError(null);
                          }}
                        />
                      </label>
                      <label className="kin-actuator-schedule-field">
                        <span className="kin-actuator-schedule-field__label">
                          명령 ({activeVm.kind === "motor" ? "-1~1" : "0~1"})
                        </span>
                        <input
                          type="text"
                          inputMode="decimal"
                          className="kin-actuator-input kin-actuator-input--draft"
                          data-ctl={`초안 ${idx + 1} 명령`}
                          value={row.commandText}
                          disabled={readOnly}
                          onChange={(e) => {
                            const val = e.target.value;
                            setAgentDraftRows((prev) =>
                              prev.map((r, i) => (i === idx ? { ...r, commandText: val } : r)),
                            );
                            setAgentDraftError(null);
                          }}
                        />
                      </label>
                    </div>
                  </div>
                ))}

                {agentDraftError && (
                  <div className="kin-actuator-error" role="alert" data-actuator-error="schedule_draft">
                    {agentDraftError}
                  </div>
                )}

                <div className="kin-actuator-subnote">{DRAFT_SCHEDULE_NOTE}</div>
                <div className="kin-actuator-btn-row">
                  <button
                    type="button"
                    className="kin-actuator-btn"
                    data-ctl="초안 수락"
                    disabled={readOnly}
                    onClick={commitAcceptAgentDraft}
                  >
                    수락
                  </button>
                  <button
                    type="button"
                    className="kin-actuator-btn kin-actuator-btn--ghost"
                    data-ctl="초안 거절"
                    disabled={readOnly}
                    onClick={onDismissDraft}
                  >
                    거절
                  </button>
                </div>
                <div className="kin-actuator-divider" />
              </div>
            )}

            {/* Committed schedule intervals */}
            <div className="kin-actuator-section-meta">
              <span>
                시간 구간별 명령 (총 {formatActuatorNumber(activeVm.totalScheduledDurationS, 3)} s)
              </span>
            </div>

            {activeVm.scheduleEntries.length > 0 ? (
              <>
                <ScheduleTimelineSvg entries={activeVm.scheduleEntries} isDraft={false} />
                <div className="kin-actuator-schedule-table" data-schedule-list="1">
                  {activeVm.scheduleEntries.map((entry) => {
                    const draft = entryDrafts[entry.id] ?? {
                      startText: formatActuatorNumber(entry.start, 3),
                      endText: formatActuatorNumber(entry.end, 3),
                      commandText: formatActuatorNumber(entry.command, 3),
                    };
                    const rowError = entryErrors[entry.id] ?? null;
                    const badgeKey = `schedule:${entry.id}`;
                    return (
                      <div
                        key={entry.id}
                        className="kin-actuator-schedule-row"
                        data-schedule-entry={entry.id}
                      >
                        <div className="kin-actuator-schedule-row__head">
                          <span className="kin-actuator-schedule-row__id">{entry.id}</span>
                          <ActuatorFieldBadge
                            kind={entry.badge}
                            ctl={`${entry.id} 배지`}
                            ariaLabel={`스케줄 구간 ${entry.id} 값 배지 ${VALUE_BADGE_LABELS[entry.badge]}. 누르면 근거를 엽니다`}
                            expanded={activePopover?.fieldKey === badgeKey}
                            onClick={() =>
                              inspectEvidence({
                                fieldKey: badgeKey,
                                fieldLabel: `제어 스케줄 ${entry.id}`,
                                badge: entry.badge,
                                source: entry.source,
                              })
                            }
                          />
                        </div>

                        <div className="kin-actuator-schedule-row__fields">
                          <label className="kin-actuator-schedule-field">
                            <span className="kin-actuator-schedule-field__label">시작 s</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className={`kin-actuator-input${rowError ? " kin-actuator-input--invalid" : ""}`}
                              data-ctl={`${entry.id} 시작 입력`}
                              value={draft.startText}
                              disabled={readOnly}
                              onChange={(e) => {
                                const val = e.target.value;
                                setEntryDrafts((prev) => ({
                                  ...prev,
                                  [entry.id]: { ...draft, startText: val },
                                }));
                                setEntryErrors((prev) => ({ ...prev, [entry.id]: null }));
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitReplaceScheduleRow(entry);
                                }
                              }}
                            />
                          </label>
                          <label className="kin-actuator-schedule-field">
                            <span className="kin-actuator-schedule-field__label">종료 s</span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className={`kin-actuator-input${rowError ? " kin-actuator-input--invalid" : ""}`}
                              data-ctl={`${entry.id} 종료 입력`}
                              value={draft.endText}
                              disabled={readOnly}
                              onChange={(e) => {
                                const val = e.target.value;
                                setEntryDrafts((prev) => ({
                                  ...prev,
                                  [entry.id]: { ...draft, endText: val },
                                }));
                                setEntryErrors((prev) => ({ ...prev, [entry.id]: null }));
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitReplaceScheduleRow(entry);
                                }
                              }}
                            />
                          </label>
                          <label className="kin-actuator-schedule-field">
                            <span className="kin-actuator-schedule-field__label">
                              명령 ({activeVm.kind === "motor" ? "-1~1" : "0~1"})
                            </span>
                            <input
                              type="text"
                              inputMode="decimal"
                              className={`kin-actuator-input${rowError ? " kin-actuator-input--invalid" : ""}`}
                              data-ctl={`${entry.id} 명령 입력`}
                              value={draft.commandText}
                              disabled={readOnly}
                              onChange={(e) => {
                                const val = e.target.value;
                                setEntryDrafts((prev) => ({
                                  ...prev,
                                  [entry.id]: { ...draft, commandText: val },
                                }));
                                setEntryErrors((prev) => ({ ...prev, [entry.id]: null }));
                              }}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  commitReplaceScheduleRow(entry);
                                }
                              }}
                            />
                          </label>
                        </div>

                        {rowError && (
                          <div
                            className="kin-actuator-error"
                            role="alert"
                            data-schedule-error={entry.id}
                          >
                            {rowError}
                          </div>
                        )}

                        {!readOnly && (
                          <div className="kin-actuator-schedule-row__actions">
                            <button
                              type="button"
                              className="kin-actuator-btn kin-actuator-btn--sm"
                              data-ctl={`${entry.id} 적용`}
                              onClick={() => commitReplaceScheduleRow(entry)}
                            >
                              적용
                            </button>
                            <button
                              type="button"
                              className="kin-actuator-btn kin-actuator-btn--ghost kin-actuator-btn--sm"
                              data-ctl={`${entry.id} 삭제`}
                              onClick={() => commitRemoveScheduleRow(entry.id)}
                            >
                              삭제
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </>
            ) : (
              <div className="kin-actuator-subnote" data-schedule-empty="1">
                등록된 제어 구간이 없습니다. 아래에서 시간 구간을 추가하세요.
              </div>
            )}

            {/* Add new schedule interval */}
            {!readOnly && (
              <div className="kin-actuator-schedule-row" data-schedule-add-form="1">
                <div className="kin-actuator-schedule-row__head">
                  <span className="kin-actuator-schedule-row__id">새 구간 추가</span>
                </div>
                <div className="kin-actuator-schedule-row__fields">
                  <label className="kin-actuator-schedule-field">
                    <span className="kin-actuator-schedule-field__label">시작 s</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={`kin-actuator-input${newEntryError ? " kin-actuator-input--invalid" : ""}`}
                      data-ctl="새 구간 시작 입력"
                      value={newStartText}
                      onChange={(e) => {
                        setNewStartText(e.target.value);
                        setNewEntryError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitAddScheduleRow();
                        }
                      }}
                    />
                  </label>
                  <label className="kin-actuator-schedule-field">
                    <span className="kin-actuator-schedule-field__label">종료 s</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={`kin-actuator-input${newEntryError ? " kin-actuator-input--invalid" : ""}`}
                      data-ctl="새 구간 종료 입력"
                      value={newEndText}
                      onChange={(e) => {
                        setNewEndText(e.target.value);
                        setNewEntryError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitAddScheduleRow();
                        }
                      }}
                    />
                  </label>
                  <label className="kin-actuator-schedule-field">
                    <span className="kin-actuator-schedule-field__label">
                      명령 ({activeVm.kind === "motor" ? "-1~1" : "0~1"})
                    </span>
                    <input
                      type="text"
                      inputMode="decimal"
                      className={`kin-actuator-input${newEntryError ? " kin-actuator-input--invalid" : ""}`}
                      data-ctl="새 구간 명령 입력"
                      value={newCommandText}
                      onChange={(e) => {
                        setNewCommandText(e.target.value);
                        setNewEntryError(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          commitAddScheduleRow();
                        }
                      }}
                    />
                  </label>
                </div>
                {newEntryError && (
                  <div className="kin-actuator-error" role="alert" data-schedule-error="new">
                    {newEntryError}
                  </div>
                )}
                <div className="kin-actuator-schedule-row__actions">
                  <button
                    type="button"
                    className="kin-actuator-btn kin-actuator-btn--sm"
                    data-ctl="구간 추가"
                    onClick={commitAddScheduleRow}
                  >
                    구간 추가
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {/* --- Accordion 4: Attached Rigid Body & Joint --- */}
        <div className="kin-actuator-divider" />
        <button
          type="button"
          className="kin-actuator-accordion__head"
          data-ctl="붙은 강체 1"
          data-accordion-key="attachment"
          aria-expanded={openSection === "attachment"}
          aria-controls={`${baseId}-sec-attachment`}
          onClick={() => toggleSection("attachment")}
          onKeyDown={(e) => handleAccordionKeyDown(e, "attachment")}
        >
          {openSection === "attachment" ? <ChevronDownIcon /> : <ChevronRightIcon />}
          <span>붙은 강체 1</span>
          <span className="kin-actuator-accordion__summary">{activeVm.attachment.partName}</span>
        </button>

        {openSection === "attachment" && (
          <div
            id={`${baseId}-sec-attachment`}
            role="region"
            aria-label="붙은 강체"
            className="kin-actuator-accordion__body"
            data-actuator-section="attachment"
          >
            <button
              type="button"
              className="kin-actuator-link-btn"
              data-actuator-body={activeVm.attachment.instanceId}
              onClick={() => onSelectBody?.(activeVm.attachment.instanceId)}
            >
              <span>{activeVm.attachment.partName}</span>
              <span className="kin-actuator-link-btn__meta kin-actuator-inspector__mono">
                {activeVm.attachment.instanceId}
              </span>
            </button>
            {activeVm.attachment.jointId && (
              <button
                type="button"
                className="kin-actuator-link-btn"
                data-actuator-joint={activeVm.attachment.jointId}
                onClick={() => onSelectJoint?.(activeVm.attachment.jointId!)}
              >
                <span>구동 관절 ({activeVm.attachment.jointKind ?? "joint"})</span>
                <span className="kin-actuator-link-btn__meta kin-actuator-inspector__mono">
                  {activeVm.attachment.jointId}
                </span>
              </button>
            )}
          </div>
        )}
        <div className="kin-actuator-divider" />
      </div>

      {/* Footer keyboard legend (SC-02 S4) */}
      <div className="kin-actuator-footer">
        <kbd className="kin-actuator-kbd">Enter</kbd>
        <span>확정</span>
        <kbd className="kin-actuator-kbd">Esc</kbd>
        <span>취소 · 되돌리기는 ⋯ 메뉴</span>
      </div>
    </aside>
  );
}
