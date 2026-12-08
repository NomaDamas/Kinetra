/**
 * Pre-run static warning card & panel UI (`X-03c`, issue #135).
 *
 * Displays:
 * - Non-dismissible L0 evidence badge (`L0` · `해석 계산`) and honesty note:
 *   `"실행 전 정적 경고. 판정이 아닙니다"` (never blocks preview execution).
 * - Support polygon / tip-over summary (angle, margin, support kind, edge breakdown).
 * - Static joint load & indeterminate interval warning cards with `@kinetra/ui` ValueBadge.
 * - Caveats, approximations, and assumptions from X-03a / X-03b (never hidden).
 * - Optional non-blocking preview run trigger (`onRunPreview`, always enabled regardless of warnings).
 */

import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useMemo, useState } from "react";
import { InfoIcon, PlayIcon, WarningIcon } from "../icons.tsx";
import { PLANET_LABELS } from "../state.ts";
import {
  buildPrecheckReport,
  formatAngleDeg,
  formatForceOrMoment,
  formatInterval,
  formatMeters,
  PRECHECK_EVIDENCE_LABEL,
  PRECHECK_EVIDENCE_LEVEL,
  PRECHECK_HONESTY_NOTE,
  type JointLoadData,
  type PrecheckDerivationOptions,
  type PrecheckInput,
  type PrecheckReport,
  type PrecheckWarning,
  type SupportKind,
  type TipoverData,
} from "./contract.ts";

const SUPPORT_KIND_LABELS: Readonly<Record<SupportKind, string>> = {
  none: "받침 없음",
  point: "점 접촉",
  segment: "선 접촉",
  polygon: "지지 다각형",
};

export interface PrecheckWarningCardProps {
  readonly warning: PrecheckWarning;
  readonly onSelectTarget?: (targetId: string) => void;
  readonly onInspectBadge?: (metricLabel: string, badgeKind: string) => void;
}

/**
 * Individual L0 static warning card.
 * Always shows L0 "해석 계산" evidence tag alongside its warning/info tone and metrics with ValueBadge.
 */
export function PrecheckWarningCard({
  warning,
  onSelectTarget,
  onInspectBadge,
}: PrecheckWarningCardProps): ReactElement {
  return (
    <article
      className={`kin-precheck-card kin-precheck-card--${warning.tone}`}
      data-precheck-warning={warning.id}
      data-warning-category={warning.category}
      data-warning-tone={warning.tone}
      data-evidence-level={warning.evidenceLevel}
      aria-label={warning.title}
    >
      <header className="kin-precheck-card__header">
        <span className="kin-precheck-card__icon" aria-hidden="true">
          {warning.tone === "warning" ? <WarningIcon /> : <InfoIcon />}
        </span>
        <span className="kin-precheck-card__title">{warning.title}</span>
        <span className="kin-precheck-card__basis" data-warning-basis="1">
          <span className="kin-precheck__mono">{warning.evidenceLevel}</span>{" "}
          <span>{warning.evidenceLabel}</span>
        </span>
      </header>

      <p className="kin-precheck-card__detail">{warning.detail}</p>

      {warning.metrics.length > 0 && (
        <dl className="kin-precheck-card__metrics">
          {warning.metrics.map((metric) => (
            <div key={metric.label} className="kin-precheck-card__metric-row">
              <dt className="kin-precheck-card__metric-key">{metric.label}</dt>
              <dd className="kin-precheck-card__metric-val">
                <span className="kin-precheck__mono">
                  {metric.value}
                  {metric.unit !== "–" && metric.unit !== "°" ? ` ${metric.unit}` : metric.unit === "°" ? "°" : ""}
                </span>
                {metric.unit === "–" && (
                  <span className="kin-precheck-card__unit-dash" aria-label="무차원">
                    –
                  </span>
                )}
                <ValueBadge
                  kind={metric.badge}
                  aria-label={`${metric.label} 출처 배지`}
                  onClick={
                    onInspectBadge ? () => onInspectBadge(metric.label, metric.badge) : undefined
                  }
                />
              </dd>
            </div>
          ))}
        </dl>
      )}

      {warning.targetIds.length > 0 && (
        <div className="kin-precheck-card__targets">
          {warning.targetIds.map((id) =>
            onSelectTarget ? (
              <button
                key={id}
                type="button"
                className="kin-precheck-card__target-btn"
                data-target-id={id}
                onClick={() => onSelectTarget(id)}
              >
                {id}
              </button>
            ) : (
              <span key={id} className="kin-precheck-card__target-chip" data-target-id={id}>
                {id}
              </span>
            ),
          )}
        </div>
      )}

      {warning.note && <p className="kin-precheck-card__note">{warning.note}</p>}
    </article>
  );
}

export interface PrecheckPanelProps {
  /** Either a pre-built `PrecheckReport` or raw `PrecheckInput` (`tipover` / `staticLoads`). */
  readonly report?: PrecheckReport;
  readonly input?: PrecheckInput;
  readonly options?: PrecheckDerivationOptions;
  /** Toggle for the viewport support-polygon overlay (optional controlled switch). */
  readonly overlayVisible?: boolean;
  readonly onToggleOverlay?: (nextVisible: boolean) => void;
  /** Select a joint or instance in the viewport / inspector. */
  readonly onSelectTarget?: (targetId: string) => void;
  /** Inspect a ValueBadge's source evidence. */
  readonly onInspectBadge?: (metricLabel: string, badgeKind: string) => void;
  /**
   * Optional preview run action. Per V1, pre-run static warnings NEVER disable or block this button.
   */
  readonly onRunPreview?: () => void;
  readonly runPreviewLabel?: string;
}

function TipoverSummary({
  tipover,
  onInspectBadge,
}: {
  readonly tipover: TipoverData;
  readonly onInspectBadge?: (metricLabel: string, badgeKind: string) => void;
}): ReactElement {
  const badge = tipover.badge ?? "sim";
  const angleDeg =
    tipover.tipoverAngleDeg !== null
      ? tipover.tipoverAngleDeg
      : tipover.tipoverAngleRad !== null
        ? (tipover.tipoverAngleRad * 180) / Math.PI
        : null;

  return (
    <section
      className="kin-precheck-section"
      aria-label="지지 다각형과 전복각 요약"
      data-precheck-tipover-summary="1"
    >
      <div className="kin-precheck-section__head">
        <span className="kin-precheck-section__title">지지 다각형 · 전복각</span>
        <span
          className={
            tipover.stable
              ? "kin-precheck-pill kin-precheck-pill--l0"
              : "kin-precheck-pill kin-precheck-pill--warning"
          }
          data-support-kind-badge={tipover.supportKind}
        >
          {SUPPORT_KIND_LABELS[tipover.supportKind]} · 꼭짓점 {tipover.polygon.length}
        </span>
      </div>

      <dl className="kin-precheck-grid">
        <div className="kin-precheck-grid__item">
          <dt className="kin-precheck-grid__key">전복각</dt>
          <dd className="kin-precheck-grid__val" data-metric="tipover-angle">
            <span className="kin-precheck__mono">
              {angleDeg !== null ? `${formatAngleDeg(angleDeg)}°` : "–"}
            </span>
            <ValueBadge
              kind={badge}
              aria-label="전복각 출처 배지"
              onClick={onInspectBadge ? () => onInspectBadge("전복각", badge) : undefined}
            />
          </dd>
        </div>

        <div className="kin-precheck-grid__item">
          <dt className="kin-precheck-grid__key">지지 여유</dt>
          <dd className="kin-precheck-grid__val" data-metric="support-margin">
            <span className="kin-precheck__mono">
              {tipover.marginM !== null ? `${formatMeters(tipover.marginM)} m` : "–"}
            </span>
            <ValueBadge
              kind={badge}
              aria-label="지지 여유 출처 배지"
              onClick={onInspectBadge ? () => onInspectBadge("지지 여유", badge) : undefined}
            />
          </dd>
        </div>

        <div className="kin-precheck-grid__item">
          <dt className="kin-precheck-grid__key">무게중심 높이</dt>
          <dd className="kin-precheck-grid__val" data-metric="com-height">
            <span className="kin-precheck__mono">{formatMeters(tipover.comHeightM)} m</span>
            <ValueBadge
              kind={badge}
              aria-label="무게중심 높이 출처 배지"
              onClick={onInspectBadge ? () => onInspectBadge("무게중심 높이", badge) : undefined}
            />
          </dd>
        </div>

        <div className="kin-precheck-grid__item">
          <dt className="kin-precheck-grid__key">질량</dt>
          <dd className="kin-precheck-grid__val" data-metric="total-mass">
            <span className="kin-precheck__mono">{formatForceOrMoment(tipover.massKg)} kg</span>
            <ValueBadge
              kind={badge}
              aria-label="질량 출처 배지"
              onClick={onInspectBadge ? () => onInspectBadge("질량", badge) : undefined}
            />
          </dd>
        </div>
      </dl>
    </section>
  );
}

function JointLoadsSummary({
  joints,
  planetLabel,
  gravityMps2,
  onSelectTarget,
}: {
  readonly joints: readonly JointLoadData[];
  readonly planetLabel: string;
  readonly gravityMps2: number;
  readonly onSelectTarget?: (targetId: string) => void;
}): ReactElement | null {
  if (joints.length === 0) return null;

  return (
    <section
      className="kin-precheck-section"
      aria-label="결합부 정적 하중 목록"
      data-precheck-joints-summary="1"
    >
      <div className="kin-precheck-section__head">
        <span className="kin-precheck-section__title">결합부 정적 하중</span>
        <span className="kin-precheck-section__meta kin-precheck__mono">
          {planetLabel} · g = {gravityMps2} m/s²
        </span>
      </div>

      <ul className="kin-precheck-joint-list">
        {joints.map((jl) => {
          const statusLabel =
            jl.status === "hanging"
              ? jl.exceeds
                ? "임계 초과"
                : "정정"
              : jl.status === "indeterminate"
                ? "부정정 구간"
                : "받침 없음";

          let valueSummary = "–";
          if (jl.status === "hanging" && jl.loadN !== null) {
            valueSummary =
              jl.thresholdN !== null
                ? `${formatForceOrMoment(jl.loadN)} / ${formatForceOrMoment(jl.thresholdN)} N`
                : `${formatForceOrMoment(jl.loadN)} N`;
          } else if (jl.status === "indeterminate" && jl.loadIntervalN) {
            valueSummary = `${formatInterval(jl.loadIntervalN)} N`;
          }

          return (
            <li
              key={jl.joint}
              className={
                jl.exceeds
                  ? "kin-precheck-joint-row kin-precheck-joint-row--warning"
                  : "kin-precheck-joint-row"
              }
              data-joint-row={jl.joint}
              data-joint-status={jl.status}
            >
              {onSelectTarget ? (
                <button
                  type="button"
                  className="kin-precheck-joint-row__name"
                  onClick={() => onSelectTarget(jl.joint)}
                >
                  {jl.joint}
                </button>
              ) : (
                <span className="kin-precheck-joint-row__name">{jl.joint}</span>
              )}
              <span className="kin-precheck-joint-row__status">{statusLabel}</span>
              <span className="kin-precheck-joint-row__val kin-precheck__mono">{valueSummary}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Pre-run static warning panel (`X-03c`).
 *
 * Renders the L0 "해석 계산" evidence badge, non-dismissible honesty notice
 * (`실행 전 정적 경고. 판정이 아닙니다`), tip-over angle & support polygon summary,
 * static joint load / interval warnings, caveats, and assumptions.
 */
export function PrecheckPanel({
  report: providedReport,
  input,
  options,
  overlayVisible,
  onToggleOverlay,
  onSelectTarget,
  onInspectBadge,
  onRunPreview,
  runPreviewLabel = "1회 미리보기 실행",
}: PrecheckPanelProps): ReactElement {
  const [assumptionsExpanded, setAssumptionsExpanded] = useState(false);

  const report = useMemo<PrecheckReport>(() => {
    if (providedReport) return providedReport;
    return buildPrecheckReport(input ?? {}, options);
  }, [input, options, providedReport]);

  const planetLabel = report.staticLoads ? PLANET_LABELS[report.staticLoads.planet] : null;

  return (
    <section
      className="kin-precheck-panel"
      role="region"
      aria-label="실행 전 정적 경고"
      data-precheck-panel="1"
      data-evidence-level={PRECHECK_EVIDENCE_LEVEL}
      data-can-run-preview="true"
    >
      {/* Header with L0 EvidenceLevel & optional viewport overlay toggle */}
      <header className="kin-precheck-panel__header">
        <div className="kin-precheck-panel__title-row">
          <h2 className="kin-precheck-panel__title">실행 전 정적 검사</h2>
          <span className="kin-precheck-panel__count" data-precheck-warning-count={report.warnings.length}>
            경고 {report.warningCount} · 참고 {report.advisoryCount}
          </span>
        </div>

        <div className="kin-precheck-panel__evidence-row">
          <EvidenceLevel level="L0" />
          <span className="kin-precheck-panel__basis-tag" data-precheck-basis="1">
            <span className="kin-precheck__mono">{PRECHECK_EVIDENCE_LEVEL}</span>{" "}
            <span>{PRECHECK_EVIDENCE_LABEL}</span>
          </span>
        </div>

        {/* Honesty banner: non-dismissible, explicit L0 not-a-verdict statement (V1) */}
        <div
          className="kin-precheck-honesty"
          role="status"
          data-precheck-honesty="1"
          data-dismissible="false"
        >
          <span className="kin-precheck-honesty__text">{PRECHECK_HONESTY_NOTE}</span>
          <span className="kin-precheck-honesty__sub">
            {PRECHECK_EVIDENCE_LEVEL} {PRECHECK_EVIDENCE_LABEL} 근거이며 미리보기 실행을 막지 않습니다.
          </span>
        </div>

        {/* Non-blocking actions: overlay toggle + optional preview trigger */}
        {(onToggleOverlay || onRunPreview) && (
          <div className="kin-precheck-panel__actions">
            {onToggleOverlay && (
              <button
                type="button"
                className="kin-precheck-btn"
                data-precheck-ctl="toggle-overlay"
                aria-pressed={overlayVisible ?? true}
                onClick={() => onToggleOverlay(!(overlayVisible ?? true))}
              >
                지지 다각형 오버레이
              </button>
            )}
            {onRunPreview && (
              <button
                type="button"
                className="kin-precheck-btn kin-precheck-btn--run"
                data-precheck-ctl="run-preview"
                onClick={onRunPreview}
              >
                <PlayIcon />
                <span>{runPreviewLabel}</span>
              </button>
            )}
          </div>
        )}
      </header>

      {/* Tip-over summary (X-03a) */}
      {report.tipover && (
        <TipoverSummary tipover={report.tipover} onInspectBadge={onInspectBadge} />
      )}

      {/* Warning cards list */}
      <section
        className="kin-precheck-section"
        aria-label="정적 경고 목록"
        data-precheck-warning-list="1"
      >
        <div className="kin-precheck-section__head">
          <span className="kin-precheck-section__title">경고 목록</span>
          <span className="kin-precheck-section__meta">
            근거: {PRECHECK_EVIDENCE_LEVEL} {PRECHECK_EVIDENCE_LABEL}
          </span>
        </div>

        {report.warnings.length === 0 ? (
          <div className="kin-precheck-empty" data-precheck-empty="1">
            {report.tipover || report.staticLoads
              ? "저장된 자세에서 보고된 L0 정적 경고가 없습니다. 실제 거동과 판정은 실행·몬테카를로에서 확인합니다."
              : "아직 정역학 검사 결과가 없습니다. 설계를 불러오면 L0 해석 계산 결과가 표시됩니다."}
          </div>
        ) : (
          <div className="kin-precheck-list">
            {report.warnings.map((w) => (
              <PrecheckWarningCard
                key={w.id}
                warning={w}
                onSelectTarget={onSelectTarget}
                onInspectBadge={onInspectBadge}
              />
            ))}
          </div>
        )}
      </section>

      {/* Joint loads table (X-03b) */}
      {report.staticLoads && planetLabel && (
        <JointLoadsSummary
          joints={report.staticLoads.joints}
          planetLabel={planetLabel}
          gravityMps2={report.staticLoads.gravityMps2}
          onSelectTarget={onSelectTarget}
        />
      )}

      {/* Caveats & approximations (always visible when present, V1) */}
      {(report.caveats.length > 0 || report.approximations.length > 0) && (
        <section
          className="kin-precheck-section"
          aria-label="주의 및 근사"
          data-precheck-caveats="1"
        >
          <div className="kin-precheck-section__head">
            <span className="kin-precheck-section__title">주의 · 근사</span>
          </div>
          <ul className="kin-precheck-notes-list">
            {report.caveats.map((item, idx) => (
              <li key={`caveat-${idx}`} className="kin-precheck-notes-list__item">
                {item}
              </li>
            ))}
            {report.approximations.map((item, idx) => (
              <li key={`approx-${idx}`} className="kin-precheck-notes-list__item">
                {item}
              </li>
            ))}
          </ul>
        </section>
      )}

      {/* Assumptions disclosure (X-03a / X-03b assumptions, V1) */}
      {report.assumptions.length > 0 && (
        <section
          className="kin-precheck-section"
          aria-label="해석 가정"
          data-precheck-assumptions="1"
        >
          <button
            type="button"
            className="kin-precheck-assumptions-toggle"
            data-precheck-ctl="toggle-assumptions"
            aria-expanded={assumptionsExpanded}
            onClick={() => setAssumptionsExpanded((prev) => !prev)}
          >
            <span>가정 및 한계 ({report.assumptions.length})</span>
            <span className="kin-precheck-assumptions-toggle__hint">
              {assumptionsExpanded ? "접기" : "펼치기"}
            </span>
          </button>
          {assumptionsExpanded && (
            <ul className="kin-precheck-notes-list" data-precheck-assumptions-list="1">
              {report.assumptions.map((item, idx) => (
                <li key={`assumption-${idx}`} className="kin-precheck-notes-list__item">
                  {item}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
    </section>
  );
}
