/**
 * FL-04b Fluid approximation labels, water-body extent/density badge, and out-of-model UI (`#297`, `#299`).
 *
 * Renders:
 * - WaterBody list with horizontal extent (`length × width`), surface elevation, depth, and
 *   liquid density paired with `@kinetra/ui` `ValueBadge` (`cite` for natural reference liquids,
 *   `declared` for user-declared liquids or liquids absent from the planet's `surface_liquids`).
 * - Optional visual-only wave toggle displaying `"파도: 시각 전용(물리 수면은 평면)"` when enabled (FL-04a).
 * - Fluid approximation labels for inspector & assumption table (FL-03a/b/c + FL-04b):
 *   - `근사: 부력(프록시의 잠긴 부피)`
 *   - `근사: 수중 항력(집중 계수)`
 *   - `근사: 부가질량(형상 계수, 완전 잠김 기준)`
 *   - `시각 전용: 파도`
 * - Automatic verdict-card `"이 모델이 보지 않는 것"` exclusion list when water bodies are present:
 *   `파도 하중`, `조파 저항`, `슬로싱`, `공동`.
 *
 * Styling uses exclusively `@kinetra/ui` tokens in `water.css` (zero raw hex/rgba literals).
 */

import { ValueBadge } from "@kinetra/ui";
import type { Badge, Source } from "@kinetra/schemas";
import type { ReactElement } from "react";
import { useMemo } from "react";
import {
  buildFluidLabelsSummary,
  formatWaterDensity,
  formatWaterMeters,
  VISUAL_WAVES_HONESTY_NOTICE,
  WATER_OUT_OF_MODEL_HEADING,
  WATER_OUT_OF_MODEL_ITEMS,
  type FluidModelLabelEntry,
  type NormalizedWaterBody,
} from "./contract.ts";

export interface DensityBadgeInspection {
  readonly waterBodyId: string;
  readonly liquidId: string;
  readonly densityKgPerM3: number;
  readonly badge: Badge;
  readonly source: Source;
  readonly declaredOnPlanet: boolean;
}

export interface FluidLabelsPanelProps {
  readonly waterBodies: readonly NormalizedWaterBody[];
  readonly addedMassEnabled?: boolean;
  readonly visualWavesEnabled?: boolean;
  readonly onToggleVisualWaves?: (enabled: boolean) => void;
  readonly onSelectWaterBody?: (waterBodyId: string) => void;
  readonly selectedWaterBodyId?: string | null;
  readonly onInspectDensityBadge?: (info: DensityBadgeInspection) => void;
  /** Optional surface context label (`"inspector"` | `"assumptions"` | `"verdict"`). */
  readonly surface?: "inspector" | "assumptions" | "verdict";
}

function LabelRow({ entry }: { readonly entry: FluidModelLabelEntry }): ReactElement {
  return (
    <li
      className={`kin-fluid-label-row kin-fluid-label-row--${entry.category}${entry.enabled ? "" : " kin-fluid-label-row--off"}`}
      data-fluid-label-kind={entry.kind}
      data-fluid-label-category={entry.category}
      data-fluid-label-enabled={entry.enabled ? "true" : "false"}
    >
      <div className="kin-fluid-label-row__top">
        <span className="kin-fluid-label-row__text">{entry.text}</span>
        <span className="kin-fluid-label-row__state">
          {entry.category === "visual_only"
            ? entry.enabled
              ? "켜짐 · 시각 전용"
              : "꺼짐"
            : entry.enabled
              ? "적용 중"
              : "꺼짐"}
        </span>
      </div>
      <p className="kin-fluid-label-row__detail">{entry.detail}</p>
    </li>
  );
}

/**
 * Water-body extent, density provenance badge, FL-03 approximation labels, and FL-04b exclusion list.
 */
export function FluidLabelsPanel({
  waterBodies,
  addedMassEnabled = true,
  visualWavesEnabled = false,
  onToggleVisualWaves,
  onSelectWaterBody,
  selectedWaterBodyId = null,
  onInspectDensityBadge,
  surface = "inspector",
}: FluidLabelsPanelProps): ReactElement {
  const summary = useMemo(
    () => buildFluidLabelsSummary(waterBodies, { addedMassEnabled, visualWavesEnabled }),
    [waterBodies, addedMassEnabled, visualWavesEnabled],
  );

  if (!summary.hasWater) {
    return (
      <section
        className="kin-fluid-panel kin-fluid-panel--empty"
        data-fluid-panel="1"
        data-fluid-surface={surface}
        data-has-water="false"
        aria-label="수역과 유체 모델"
      >
        <header className="kin-fluid-panel__header">
          <h3 className="kin-fluid-panel__title">수역과 유체 모델</h3>
          <span className="kin-fluid-panel__count">수역 없음</span>
        </header>
        <p className="kin-fluid-panel__empty-text">
          이 장면에 수역이 없습니다. 수역을 추가하면 수면 표시와 유체 근사 라벨이 활성화됩니다.
        </p>
      </section>
    );
  }

  return (
    <section
      className="kin-fluid-panel"
      data-fluid-panel="1"
      data-fluid-surface={surface}
      data-has-water="true"
      aria-label="수역과 유체 모델"
    >
      <header className="kin-fluid-panel__header">
        <h3 className="kin-fluid-panel__title">수역과 유체 모델</h3>
        <span className="kin-fluid-panel__count" data-fluid-water-count={waterBodies.length}>
          수역 {waterBodies.length}개
        </span>
      </header>

      {/* WaterBody extent + cited/declared density badges */}
      <div className="kin-fluid-section" data-fluid-section="water-bodies">
        <div className="kin-fluid-section__head">
          <span className="kin-fluid-section__title">수역 범위와 액체 밀도</span>
          {onToggleVisualWaves && (
            <button
              type="button"
              className="kin-fluid-wave-toggle"
              aria-pressed={visualWavesEnabled}
              data-fluid-ctl="toggle-visual-waves"
              onClick={() => onToggleVisualWaves(!visualWavesEnabled)}
            >
              파도 표시 {visualWavesEnabled ? "켜짐" : "꺼짐"}
            </button>
          )}
        </div>

        {visualWavesEnabled && (
          <div
            className="kin-fluid-honesty-banner"
            role="status"
            data-fluid-wave-notice="1"
            data-dismissible="false"
          >
            <span>{VISUAL_WAVES_HONESTY_NOTICE}</span>
          </div>
        )}

        <ul className="kin-fluid-body-list">
          {waterBodies.map((wb) => {
            const selected = selectedWaterBodyId === wb.id;
            return (
              <li
                key={wb.id}
                className={`kin-fluid-body-card${selected ? " kin-fluid-body-card--selected" : ""}`}
                data-fluid-water-body={wb.id}
                data-liquid-id={wb.liquidId}
                data-declared-on-planet={wb.liquid.declaredOnPlanet ? "true" : "false"}
              >
                <div className="kin-fluid-body-card__head">
                  {onSelectWaterBody ? (
                    <button
                      type="button"
                      className="kin-fluid-body-card__name-btn"
                      data-fluid-select-body={wb.id}
                      onClick={() => onSelectWaterBody(wb.id)}
                    >
                      {wb.label}
                    </button>
                  ) : (
                    <span className="kin-fluid-body-card__name">{wb.label}</span>
                  )}
                  <span className="kin-fluid-body-card__liquid">{wb.liquid.name}</span>
                </div>

                <dl className="kin-fluid-body-card__metrics">
                  <div className="kin-fluid-metric-row" data-fluid-metric="extent">
                    <dt className="kin-fluid-metric-row__key">수평 범위</dt>
                    <dd className="kin-fluid-metric-row__val kin-fluid__mono">
                      {formatWaterMeters(wb.lengthM)} × {formatWaterMeters(wb.widthM)} m
                    </dd>
                  </div>
                  <div className="kin-fluid-metric-row" data-fluid-metric="elevation-depth">
                    <dt className="kin-fluid-metric-row__key">수면 높이 · 수심</dt>
                    <dd className="kin-fluid-metric-row__val kin-fluid__mono">
                      z = {formatWaterMeters(wb.surfaceElevationM)} m · 수심{" "}
                      {formatWaterMeters(wb.depthM)} m
                    </dd>
                  </div>
                  <div className="kin-fluid-metric-row" data-fluid-metric="density">
                    <dt className="kin-fluid-metric-row__key">액체 밀도</dt>
                    <dd className="kin-fluid-metric-row__val">
                      <span className="kin-fluid__mono" data-fluid-density-value={wb.id}>
                        {formatWaterDensity(wb.liquid.densityKgPerM3)} {wb.liquid.densityUnit}
                      </span>
                      <ValueBadge
                        kind={wb.liquid.densityBadge}
                        modifier={wb.liquid.declaredOnPlanet ? "행성 자연 액체 아님" : undefined}
                        aria-label={`${wb.label} 액체 밀도 출처 배지`}
                        onClick={
                          onInspectDensityBadge
                            ? () =>
                                onInspectDensityBadge({
                                  waterBodyId: wb.id,
                                  liquidId: wb.liquidId,
                                  densityKgPerM3: wb.liquid.densityKgPerM3,
                                  badge: wb.liquid.densityBadge,
                                  source: wb.liquid.densitySource,
                                  declaredOnPlanet: wb.liquid.declaredOnPlanet,
                                })
                            : undefined
                        }
                      />
                    </dd>
                  </div>
                </dl>

                {wb.liquid.declaredOnPlanet && wb.liquid.planetAvailabilityNote && (
                  <p
                    className="kin-fluid-body-card__planet-note"
                    data-fluid-planet-availability={wb.id}
                  >
                    {wb.liquid.planetAvailabilityNote}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      </div>

      {/* FL-03a/b/c approximation labels + FL-04a visual-only wave label */}
      <div className="kin-fluid-section" data-fluid-section="approximation-labels">
        <div className="kin-fluid-section__head">
          <span className="kin-fluid-section__title">유체 모델 근사 라벨</span>
          <span className="kin-fluid-section__meta">가정표·인스펙터 표시</span>
        </div>
        <ul className="kin-fluid-label-list" data-fluid-label-list="1">
          {summary.labels.map((entry) => (
            <LabelRow key={entry.kind} entry={entry} />
          ))}
        </ul>
      </div>

      {/* FL-04b automatic "이 모델이 보지 않는 것" exclusion block */}
      <FluidVerdictOutOfModelSection
        waterBodies={waterBodies}
        addedMassEnabled={addedMassEnabled}
        compact
      />
    </section>
  );
}

export interface FluidVerdictOutOfModelSectionProps {
  readonly waterBodies: readonly NormalizedWaterBody[];
  readonly addedMassEnabled?: boolean;
  /** When `true`, omits the repeated approximation chips because the parent panel renders them. */
  readonly compact?: boolean;
}

/**
 * Verdict-card fluid disclosure block (`FL-04b`):
 * Automatically renders FL-03 approximation labels (unless `compact`) and the mandatory
 * `"이 모델이 보지 않는 것"` list (`파도 하중`, `조파 저항`, `슬로싱`, `공동`) whenever
 * the project contains at least one water body.
 */
export function FluidVerdictOutOfModelSection({
  waterBodies,
  addedMassEnabled = true,
  compact = false,
}: FluidVerdictOutOfModelSectionProps): ReactElement | null {
  const summary = useMemo(
    () => buildFluidLabelsSummary(waterBodies, { addedMassEnabled, visualWavesEnabled: false }),
    [waterBodies, addedMassEnabled],
  );

  if (!summary.hasWater) {
    return null;
  }

  return (
    <div
      className="kin-fluid-out-of-model"
      data-fluid-out-of-model="1"
      data-dismissible="false"
    >
      <div className="kin-fluid-out-of-model__head">
        <span className="kin-fluid-out-of-model__title">{WATER_OUT_OF_MODEL_HEADING}</span>
        <span className="kin-fluid-out-of-model__badge">유체 한계</span>
      </div>

      {!compact && (
        <ul className="kin-fluid-verdict-labels" data-fluid-verdict-labels="1">
          {summary.labels
            .filter((entry) => entry.category === "approximation" && entry.enabled)
            .map((entry) => (
              <li key={entry.kind} className="kin-fluid-verdict-labels__item">
                {entry.text}
              </li>
            ))}
        </ul>
      )}

      <ul className="kin-fluid-out-of-model__list" data-fluid-out-of-model-list="1">
        {WATER_OUT_OF_MODEL_ITEMS.map((item) => (
          <li key={item} className="kin-fluid-out-of-model__item" data-fluid-excluded-item={item}>
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}
