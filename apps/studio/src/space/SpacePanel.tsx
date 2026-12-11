/**
 * Kinetra Space Studio Panel (`SP-05`, issue #807).
 *
 * Integrates:
 * - 3 SC-10 start templates (water rocket, model rocket, 2-stage launcher)
 * - 5 reusable rocket parts (bottle/tank, nozzle, fins, nose cone, stage coupler)
 *   backed by existing `PartDef` definitions and 5 built-in S1 materials
 * - Vehicle naming input protected by client-side CB-03 mirror guard + server guard
 * - Launch HUD (altitude, speed, live mass, TWR, thrust, drag, stage status)
 *   reusing B-13 CoT and B-14 TWR overlays/formatters
 * - Time control (play/pause, reset, scrubber, warp rates 0.25x..50x)
 * - Orbit View (SVG globe + trajectory + 8 badged orbital elements)
 * - SC-07 Three-Planet Comparison Table (Earth, Mars, Moon) for the identical assembly
 * - V5 ValueBadges with evidence popover, L1/L3 honesty banners, and model-limit disclosures
 *
 * Zero code shared with combat (`apps/studio/src/combat/`).
 * Zero raw hex colors (all styling via `@kinetra/ui/tokens.css` in `space.css`).
 */

import type { Badge } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useId, useMemo, useState } from "react";
import earthWaterFixture from "../../test/fixtures/space-water-rocket.json" with { type: "json" };
import modelRocketFixture from "../../test/fixtures/space-model-rocket.json" with { type: "json" };
import twoStageFixture from "../../test/fixtures/space-two-stage-launcher.json" with { type: "json" };
import { PLANETS, PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  buildLaunchHudSnapshot,
  buildThreePlanetCompareRows,
  SPACE_HONESTY_COPY,
  SPACE_TIME_WARP_RATES,
  type SpaceComparePayload,
  type SpaceLaunchPayload,
  type SpaceTimeWarpRate,
} from "./launch-hud.ts";
import { buildOrbitViewGeometry } from "./orbit-view.ts";
import {
  buildSc10SpaceStartCards,
  checkSpaceSafetyName,
  getSpaceTemplate,
  SPACE_MATERIALS,
  SPACE_MATERIALS_BY_ID,
  SPACE_PARTS_CATALOG,
  SPACE_SAFETY_LINE_NOTICE,
  type SpacePartKind,
  type SpaceTemplateId,
} from "./templates.ts";

export interface SpaceEvidenceDetail {
  readonly titleKo: string;
  readonly badge: Badge;
  readonly source: string;
}

export interface SpacePanelProps {
  /** Initial start template (default: `"two-stage-launcher"` or `"water-rocket"`). */
  readonly initialTemplateId?: SpaceTemplateId;
  /** Initial active planet (default: `"earth"`). */
  readonly initialPlanet?: PlanetId;
  /** Initial playback time in seconds (useful for deterministic SSR screenshots and tests). */
  readonly initialTimeS?: number;
  /** Optional externally-fetched compare payloads per template (defaults to engine-generated fixtures). */
  readonly compareByTemplate?: Readonly<Partial<Record<SpaceTemplateId, SpaceComparePayload>>>;
  /** Optional server-side launcher callback (runs `kinetra_engine.space.cli` when connected). */
  readonly onServerLaunch?: (request: {
    readonly templateId: SpaceTemplateId;
    readonly planet: PlanetId;
    readonly vehicleName: string;
  }) => Promise<SpaceLaunchPayload> | SpaceLaunchPayload;
  /** Optional callback when a user opens a template from the SC-10 start cards. */
  readonly onSelectStartTemplate?: (templateId: SpaceTemplateId, planet: PlanetId) => void;
}

export const DEFAULT_SPACE_COMPARE_FIXTURES: Readonly<Record<SpaceTemplateId, SpaceComparePayload>> =
  Object.freeze({
    "water-rocket": earthWaterFixture as SpaceComparePayload,
    "model-rocket": modelRocketFixture as SpaceComparePayload,
    "two-stage-launcher": twoStageFixture as SpaceComparePayload,
  });

/**
 * Format numeric part specification values for compact display without raw
 * floating-point noise (e.g. `8.896443230521` -> `"8.90"`), while keeping
 * integers exact and preserving small decimal values like `0.022`, `0.06`, `0.12`.
 */
export function formatSpecValue(value: number): string {
  if (!Number.isFinite(value)) {
    return String(value);
  }
  if (Number.isInteger(value)) {
    return String(value);
  }
  const abs = Math.abs(value);
  if (abs < 1) {
    return Number(value.toPrecision(4)).toString();
  }
  return value.toFixed(2);
}

export function SpacePanel({
  initialTemplateId = "water-rocket",
  initialPlanet = "earth",
  initialTimeS = 0,
  compareByTemplate,
  onServerLaunch,
  onSelectStartTemplate,
}: SpacePanelProps): ReactElement {
  const nameInputId = useId();
  const scrubberId = useId();

  const [templateId, setTemplateId] = useState<SpaceTemplateId>(initialTemplateId);
  const [planet, setPlanet] = useState<PlanetId>(initialPlanet);
  const [vehicleName, setVehicleName] = useState<string>(() => getSpaceTemplate(initialTemplateId).nameKo);
  const [safetyError, setSafetyError] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [partMaterials, setPartMaterials] = useState<Record<SpacePartKind, string>>(() => {
    const map = {} as Record<SpacePartKind, string>;
    for (const part of SPACE_PARTS_CATALOG) {
      map[part.kind] = part.defaultMaterialId;
    }
    return map;
  });

  const [timeS, setTimeS] = useState<number>(initialTimeS);
  const [playing, setPlaying] = useState<boolean>(false);
  const [timeWarp, setTimeWarp] = useState<SpaceTimeWarpRate>(1);
  const [activeEvidence, setActiveEvidence] = useState<SpaceEvidenceDetail | null>(null);
  const [serverOverridePayload, setServerOverridePayload] = useState<SpaceLaunchPayload | null>(null);

  const template = useMemo(() => getSpaceTemplate(templateId), [templateId]);
  const sc10Cards = useMemo(() => buildSc10SpaceStartCards(), []);

  const comparePayload: SpaceComparePayload = useMemo(() => {
    return compareByTemplate?.[templateId] ?? DEFAULT_SPACE_COMPARE_FIXTURES[templateId];
  }, [compareByTemplate, templateId]);

  const activePayload: SpaceLaunchPayload = useMemo(() => {
    if (
      serverOverridePayload &&
      serverOverridePayload.template_id === templateId &&
      serverOverridePayload.planet === planet
    ) {
      return serverOverridePayload;
    }
    return comparePayload.planets[planet];
  }, [comparePayload, planet, serverOverridePayload, templateId]);

  const hud = useMemo(
    () =>
      buildLaunchHudSnapshot(activePayload, timeS, {
        nominalComZ: template.nominalComZ,
        nominalCotZ: template.nominalCotZ,
      }),
    [activePayload, template.nominalComZ, template.nominalCotZ, timeS],
  );

  const orbitGeometry = useMemo(
    () => buildOrbitViewGeometry(activePayload, hud.progressRatio),
    [activePayload, hud.progressRatio],
  );

  const compareRows = useMemo(
    () => buildThreePlanetCompareRows(comparePayload),
    [comparePayload],
  );

  // Playback timer driven solely by client timeWarp (never alters physics dt)
  useEffect(() => {
    if (!playing) return;
    const stepMs = 50;
    const id = window.setInterval(() => {
      setTimeS((prev) => {
        const next = prev + (stepMs / 1000) * timeWarp;
        if (next >= hud.totalDurationS) {
          setPlaying(false);
          return hud.totalDurationS;
        }
        return next;
      });
    }, stepMs);
    return () => window.clearInterval(id);
  }, [playing, timeWarp, hud.totalDurationS]);

  const handleSelectTemplate = (nextId: SpaceTemplateId): void => {
    const nextTpl = getSpaceTemplate(nextId);
    setTemplateId(nextId);
    setVehicleName(nextTpl.nameKo);
    setSafetyError(null);
    setServerError(null);
    setServerOverridePayload(null);
    setPlaying(false);
    setTimeS(0);
    // Sync part material selectors to template defaults
    setPartMaterials((prev) => {
      const updated = { ...prev };
      for (const assignment of nextTpl.parts) {
        updated[assignment.partKind] = assignment.materialId;
      }
      return updated;
    });
    onSelectStartTemplate?.(nextId, planet);
  };

  const handleSelectPlanet = (nextPlanet: PlanetId): void => {
    setPlanet(nextPlanet);
    setServerOverridePayload(null);
    setServerError(null);
    setPlaying(false);
    setTimeS(0);
  };

  const handleNameChange = (raw: string): void => {
    setVehicleName(raw);
    const check = checkSpaceSafetyName(raw);
    setSafetyError(check.allowed ? null : check.message);
  };

  const handleLaunchClick = async (): Promise<void> => {
    const check = checkSpaceSafetyName(vehicleName);
    if (!check.allowed) {
      setSafetyError(check.message);
      setPlaying(false);
      return;
    }
    setSafetyError(null);
    setServerError(null);

    if (onServerLaunch) {
      try {
        const result = await onServerLaunch({
          templateId,
          planet,
          vehicleName: vehicleName.trim() || template.nameKo,
        });
        setServerOverridePayload(result);
        setTimeS(0);
        setPlaying(true);
      } catch (err: unknown) {
        setServerError(err instanceof Error ? err.message : "엔진 발사 실행이 거부되었습니다.");
        setPlaying(false);
      }
      return;
    }

    if (timeS >= hud.totalDurationS) {
      setTimeS(0);
    }
    setPlaying((p) => !p);
  };

  const handlePartMaterialChange = (kind: SpacePartKind, materialId: string): void => {
    setPartMaterials((prev) => ({ ...prev, [kind]: materialId }));
  };

  return (
    <div className="kin-space" data-testid="space-panel" data-template={templateId} data-planet={planet}>
      {/* Top header & honesty evidence strip */}
      <header className="kin-space__header">
        <div className="kin-space__title-group">
          <h1 className="kin-space__title">Kinetra Space · 우주·물로켓 작업대</h1>
          <p className="kin-space__subtitle">{SPACE_SAFETY_LINE_NOTICE}</p>
        </div>
        <div className="kin-space__evidence-bar">
          <EvidenceLevel level="L1" />
          <div className="kin-space__planet-switch" role="group" aria-label="행성 선택">
            {PLANETS.map((p) => (
              <button
                key={p}
                type="button"
                className={
                  p === planet
                    ? "kin-space__planet-btn kin-space__planet-btn--active"
                    : "kin-space__planet-btn"
                }
                aria-pressed={p === planet}
                data-testid={`space-planet-${p}`}
                onClick={() => handleSelectPlanet(p)}
              >
                {PLANET_LABELS[p]}
              </button>
            ))}
          </div>
        </div>
      </header>

      {/* SC-10 Start Templates (3 kinds: water rocket, model rocket, 2-stage launcher) */}
      <section className="kin-space__section" aria-label="시작 템플릿 (SC-10)" data-testid="space-templates-section">
        <div className="kin-space__section-head">
          <h2 className="kin-space__section-title">시작 템플릿 3종 (SC-10)</h2>
          <span className="kin-space__section-note">복사본으로 열리며 원본 템플릿은 바뀌지 않습니다</span>
        </div>
        <div className="kin-space__template-grid">
          {sc10Cards.map((card) => {
            const active = card.id === templateId;
            return (
              <button
                key={card.id}
                type="button"
                className={
                  active
                    ? "kin-space__template-card kin-space__template-card--active"
                    : "kin-space__template-card"
                }
                aria-pressed={active}
                data-testid={`space-template-${card.id}`}
                onClick={() => handleSelectTemplate(card.id)}
              >
                <span className="kin-space__template-name">{card.title}</span>
                <span className="kin-space__template-desc">{card.summary}</span>
                <span className="kin-space__template-status">{card.statusLine}</span>
                <span className="kin-space__template-parts">{card.partSummary}</span>
              </button>
            );
          })}
        </div>
      </section>

      {/* Vehicle Name Input (CB-03 Safety Guard) & Main Launch / Orbit Workspace */}
      <section className="kin-space__workspace">
        {/* Left column: Rocket Parts (5 kinds) + Safety-guarded Vehicle Name */}
        <div className="kin-space__card" data-testid="space-parts-section">
          <div className="kin-space__section-head">
            <h2 className="kin-space__section-title">로켓 부품 · 재료 5종</h2>
            <span className="kin-space__section-note">기존 PartDef · 카탈로그 재료 재사용</span>
          </div>

          <div className="kin-space__name-field">
            <label htmlFor={nameInputId} className="kin-space__label">
              발사체 이름 (비무기 안전선 검사)
            </label>
            <input
              id={nameInputId}
              type="text"
              className={
                safetyError ? "kin-space__input kin-space__input--error" : "kin-space__input"
              }
              value={vehicleName}
              aria-invalid={Boolean(safetyError)}
              data-testid="space-vehicle-name-input"
              onChange={(e) => handleNameChange(e.target.value)}
            />
            {safetyError && (
              <div
                role="alert"
                className="kin-space__safety-alert"
                data-testid="space-safety-error"
              >
                {safetyError}
              </div>
            )}
            {serverError && (
              <div
                role="alert"
                className="kin-space__safety-alert"
                data-testid="space-server-error"
              >
                {serverError}
              </div>
            )}
          </div>

          <ul className="kin-space__parts-list">
            {SPACE_PARTS_CATALOG.map((part) => {
              const selectedMatId = partMaterials[part.kind] ?? part.defaultMaterialId;
              const mat = SPACE_MATERIALS_BY_ID[selectedMatId] ?? SPACE_MATERIALS[0]!;
              const inTemplate = template.parts.find((p) => p.partKind === part.kind);
              return (
                <li
                  key={part.kind}
                  className={
                    inTemplate
                      ? "kin-space__part-row kin-space__part-row--used"
                      : "kin-space__part-row"
                  }
                  data-testid={`space-part-${part.kind}`}
                >
                  <div className="kin-space__part-head">
                    <span className="kin-space__part-name">
                      {part.nameKo}
                      {inTemplate ? ` ×${inTemplate.count}` : " (선택)"}
                    </span>
                    <span className="kin-space__part-base">PartDef: {part.basePartDef.id}</span>
                  </div>
                  <p className="kin-space__part-summary">{part.summaryKo}</p>
                  <div className="kin-space__part-controls">
                    <label className="kin-space__mat-label">
                      <span>재료</span>
                      <select
                        className="kin-space__select"
                        aria-label={`${part.nameKo} 재료`}
                        data-testid={`space-part-material-${part.kind}`}
                        value={selectedMatId}
                        onChange={(e) => handlePartMaterialChange(part.kind, e.target.value)}
                      >
                        {SPACE_MATERIALS.map((opt) => (
                          <option key={opt.id} value={opt.id}>
                            {opt.koreanName} ({opt.densityKgPerM3} kg/m³)
                          </option>
                        ))}
                      </select>
                    </label>
                    <ValueBadge
                      kind={mat.densityBadge}
                      aria-label={`${part.nameKo} 재료 밀도 근거`}
                      onClick={() =>
                        setActiveEvidence({
                          titleKo: `${part.nameKo} · ${mat.koreanName} 밀도 (${mat.densityKgPerM3} kg/m³)`,
                          badge: mat.densityBadge,
                          source: mat.densitySource.ref,
                        })
                      }
                    />
                  </div>
                  <div className="kin-space__part-specs">
                    {part.specs.map((sp) => (
                      <span key={sp.label} className="kin-space__spec-chip">
                        <span>
                          {sp.label}: <strong className="kin-space__mono">{formatSpecValue(sp.value)}</strong> {sp.unit}
                        </span>
                        <ValueBadge
                          kind={sp.badge}
                          aria-label={`${sp.label} 값 근거`}
                          onClick={() =>
                            setActiveEvidence({
                              titleKo: `${part.nameKo} · ${sp.label}`,
                              badge: sp.badge,
                              source: sp.source.ref,
                            })
                          }
                        />
                      </span>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        {/* Center column: Launch HUD + Time Controls + B-13/B-14 Overlay Summary */}
        <div className="kin-space__card" data-testid="space-launch-hud">
          <div className="kin-space__section-head">
            <h2 className="kin-space__section-title">
              발사 HUD · {PLANET_LABELS[planet]}
            </h2>
            <span className="kin-space__stage-pill" data-testid="space-stage-label">
              {hud.stageLabel}
            </span>
          </div>

          <div className="kin-space__hud-grid">
            {hud.metrics.map((m) => (
              <div key={m.id} className="kin-space__hud-cell" data-testid={`hud-metric-${m.id}`}>
                <span className="kin-space__hud-label">{m.labelKo}</span>
                <div className="kin-space__hud-value-row">
                  <span className="kin-space__hud-value kin-space__mono">
                    {m.valueText}
                    <span className="kin-space__hud-unit"> {m.unit}</span>
                  </span>
                  <ValueBadge
                    kind={m.badge}
                    aria-label={`${m.labelKo} 근거 보기`}
                    onClick={() =>
                      setActiveEvidence({
                        titleKo: `${m.labelKo}: ${m.valueText} ${m.unit}`,
                        badge: m.badge,
                        source: m.source,
                      })
                    }
                  />
                </div>
              </div>
            ))}
          </div>

          {/* Stage states */}
          <div className="kin-space__subblock" data-testid="space-stages-block">
            <h3 className="kin-space__subhead">단 상태 · 추력·연소</h3>
            <ul className="kin-space__stage-list">
              {hud.stages.map((st) => (
                <li
                  key={st.id}
                  className={`kin-space__stage-row kin-space__stage-row--${st.status}`}
                  data-testid={`stage-row-${st.id}`}
                >
                  <div>
                    <strong className="kin-space__stage-name">{st.name}</strong>
                    <span className="kin-space__stage-meta kin-space__mono">
                      점화 {st.ignitionS.toFixed(1)} s · 연소 {st.burnTimeText}
                      {st.separationS !== null ? ` · 분리 ${st.separationS.toFixed(1)} s` : ""}
                    </span>
                  </div>
                  <div className="kin-space__stage-right">
                    <span className="kin-space__mono">점화 TWR {st.ignitionTwrText}</span>
                    <ValueBadge
                      kind={st.ignitionTwrBadge}
                      aria-label={`${st.name} 점화 TWR 근거`}
                      onClick={() =>
                        setActiveEvidence({
                          titleKo: `${st.name} 점화 TWR (${st.ignitionTwrText})`,
                          badge: st.ignitionTwrBadge,
                          source: `${PLANET_LABELS[planet]} 표면 중력(${hud.overlaySummary.planetGravityText}) 기준 계산`,
                        })
                      }
                    />
                    <span className="kin-space__status-chip">{st.statusLabelKo}</span>
                  </div>
                </li>
              ))}
            </ul>
          </div>

          {/* B-13 CoT & B-14 TWR Overlay Reuse Box */}
          <div className="kin-space__overlay-box" data-testid="space-b13-b14-overlay">
            <div className="kin-space__overlay-row">
              <span className="kin-space__overlay-tag">B-13 추력중심</span>
              <span>{hud.overlaySummary.cotBannerKo}</span>
            </div>
            <p className="kin-space__overlay-note">{hud.overlaySummary.comToCotNoteKo}</p>
            <div className="kin-space__overlay-row">
              <span className="kin-space__overlay-tag">B-14 TWR</span>
              <span>
                현재 추력 <strong className="kin-space__mono">{hud.overlaySummary.currentThrustText}</strong> ·
                TWR <strong className="kin-space__mono">{hud.overlaySummary.currentTwrText}</strong> · 중력{" "}
                <strong className="kin-space__mono">{hud.overlaySummary.planetGravityText}</strong>
              </span>
              <ValueBadge
                kind={hud.overlaySummary.planetGravityBadge}
                aria-label="행성 표면 중력 근거"
                onClick={() =>
                  setActiveEvidence({
                    titleKo: `${PLANET_LABELS[planet]} 표면 중력 (${hud.overlaySummary.planetGravityText})`,
                    badge: hud.overlaySummary.planetGravityBadge,
                    source: hud.overlaySummary.planetGravitySource,
                  })
                }
              />
            </div>
          </div>

          {/* Time Control Bar */}
          <div className="kin-space__time-controls" data-testid="space-time-controls">
            <div className="kin-space__time-buttons">
              <button
                type="button"
                className="kin-space__btn-primary"
                disabled={Boolean(safetyError)}
                data-testid="space-launch-toggle"
                onClick={() => {
                  void handleLaunchClick();
                }}
              >
                {playing ? "일시정지" : timeS > 0 && timeS < hud.totalDurationS ? "계속 재생" : "발사 미리보기"}
              </button>
              <button
                type="button"
                className="kin-space__btn-secondary"
                data-testid="space-time-reset"
                onClick={() => {
                  setPlaying(false);
                  setTimeS(0);
                }}
              >
                T+0 초기화
              </button>
              <span className="kin-space__mono kin-space__time-readout" data-testid="space-time-readout">
                T+{hud.timeS.toFixed(2)} s / {hud.totalDurationS.toFixed(2)} s
              </span>
            </div>

            <div className="kin-space__scrubber-row">
              <label htmlFor={scrubberId} className="kin-space__label">
                시각 탐색
              </label>
              <input
                id={scrubberId}
                type="range"
                min={0}
                max={Math.max(0.01, hud.totalDurationS)}
                step={Math.max(0.01, hud.totalDurationS / 200)}
                value={hud.timeS}
                data-testid="space-time-scrubber"
                onChange={(e) => {
                  setPlaying(false);
                  setTimeS(Number(e.target.value));
                }}
              />
            </div>

            <div className="kin-space__warp-row" role="group" aria-label="재생 배속">
              <span className="kin-space__label">시간 배속</span>
              {SPACE_TIME_WARP_RATES.map((rate) => (
                <button
                  key={rate}
                  type="button"
                  className={
                    rate === timeWarp
                      ? "kin-space__warp-btn kin-space__warp-btn--active"
                      : "kin-space__warp-btn"
                  }
                  aria-pressed={rate === timeWarp}
                  data-testid={`space-warp-${rate}`}
                  onClick={() => setTimeWarp(rate)}
                >
                  {rate}×
                </button>
              ))}
            </div>
            <p className="kin-space__caption">{SPACE_HONESTY_COPY.timeWarpNotice}</p>
          </div>
        </div>

        {/* Right column: Orbit View (Globe + Orbital Elements) */}
        <div className="kin-space__card" data-testid="space-orbit-view">
          <div className="kin-space__section-head">
            <h2 className="kin-space__section-title">궤도 뷰 · {orbitGeometry.planetLabelKo}</h2>
            <span className="kin-space__stage-pill" data-testid="space-orbit-regime">
              {orbitGeometry.regimeLabelKo}
            </span>
          </div>

          <div className="kin-space__globe-wrap">
            <svg
              className="kin-space__globe-svg"
              viewBox={`0 0 ${orbitGeometry.viewBoxSize} ${orbitGeometry.viewBoxSize}`}
              role="img"
              aria-label={`${orbitGeometry.planetLabelKo} 궤도 뷰 — ${orbitGeometry.regimeLabelKo}`}
              data-testid="space-orbit-svg"
            >
              {/* Reference rings */}
              <circle
                cx={orbitGeometry.centerX}
                cy={orbitGeometry.centerY}
                r={orbitGeometry.globeRadiusPx + 12}
                className="kin-space__atmo-ring"
              />
              {/* Planet globe */}
              <circle
                cx={orbitGeometry.centerX}
                cy={orbitGeometry.centerY}
                r={orbitGeometry.globeRadiusPx}
                className="kin-space__globe"
              />
              {/* Equator & meridian guides */}
              <ellipse
                cx={orbitGeometry.centerX}
                cy={orbitGeometry.centerY}
                rx={orbitGeometry.globeRadiusPx}
                ry={orbitGeometry.globeRadiusPx * 0.34}
                className="kin-space__globe-grid"
              />
              <ellipse
                cx={orbitGeometry.centerX}
                cy={orbitGeometry.centerY}
                rx={orbitGeometry.globeRadiusPx * 0.38}
                ry={orbitGeometry.globeRadiusPx}
                className="kin-space__globe-grid"
              />
              {/* Trajectory */}
              <polyline
                points={orbitGeometry.trajectoryPath}
                className={
                  orbitGeometry.orbitAchieved
                    ? "kin-space__orbit-path kin-space__orbit-path--closed"
                    : "kin-space__orbit-path"
                }
              />
              {/* Apoapsis marker */}
              <circle
                cx={orbitGeometry.apoapsisPoint.x}
                cy={orbitGeometry.apoapsisPoint.y}
                r={3.5}
                className="kin-space__marker-ap"
              />
              {/* Periapsis marker (closed orbit) */}
              {orbitGeometry.periapsisPoint && (
                <circle
                  cx={orbitGeometry.periapsisPoint.x}
                  cy={orbitGeometry.periapsisPoint.y}
                  r={3.5}
                  className="kin-space__marker-pe"
                />
              )}
              {/* Spacecraft current marker */}
              <circle
                cx={orbitGeometry.craftPoint.x}
                cy={orbitGeometry.craftPoint.y}
                r={5}
                className="kin-space__marker-craft"
              />
              <text
                x={orbitGeometry.centerX}
                y={orbitGeometry.centerY + 4}
                textAnchor="middle"
                className="kin-space__globe-label"
              >
                {orbitGeometry.planetLabelKo}
              </text>
            </svg>
          </div>

          <dl className="kin-space__elements-grid" data-testid="space-orbital-elements">
            {orbitGeometry.elements.map((el) => (
              <div key={el.id} className="kin-space__element-row" data-testid={`orbit-el-${el.id}`}>
                <dt className="kin-space__element-label">{el.labelKo}</dt>
                <dd className="kin-space__element-val">
                  <span className="kin-space__mono">
                    {el.valueText} {el.unit}
                  </span>
                  <ValueBadge
                    kind={el.badge}
                    aria-label={`${el.labelKo} 근거 보기`}
                    onClick={() =>
                      setActiveEvidence({
                        titleKo: `${el.labelKo}: ${el.valueText} ${el.unit}`,
                        badge: el.badge,
                        source: el.source,
                      })
                    }
                  />
                </dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      {/* SC-07 Three-Planet Comparison Table (Earth / Mars / Moon) */}
      <section className="kin-space__section" aria-label="3행성 비교 (SC-07)" data-testid="space-planet-compare">
        <div className="kin-space__section-head">
          <h2 className="kin-space__section-title">3행성 비교 (SC-07) · 동일 조립물 정점·궤도 비교</h2>
          <span className="kin-space__section-note">{comparePayload.no_auto_adapt_notice}</span>
        </div>

        <div className="kin-space__table-wrap">
          <table className="kin-space__table">
            <thead>
              <tr>
                <th scope="col">행성</th>
                <th scope="col">표면 중력</th>
                <th scope="col">표면 대기 밀도</th>
                <th scope="col">정점 고도 (Apogee)</th>
                <th scope="col">지구 대비</th>
                <th scope="col">최고 속도</th>
                <th scope="col">이륙 TWR</th>
                <th scope="col">이상 Δv</th>
                <th scope="col">궤도 상태</th>
              </tr>
            </thead>
            <tbody>
              {compareRows.map((row) => (
                <tr
                  key={row.planet}
                  className={row.planet === planet ? "kin-space__table-row--active" : undefined}
                  data-testid={`compare-row-${row.planet}`}
                >
                  <th scope="row">
                    {row.planetLabelKo}
                    {row.planet === planet && <span className="kin-space__current-tag">현재</span>}
                  </th>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <span>{row.gravityText}</span>
                      <ValueBadge
                        kind={row.gravityBadge}
                        aria-label={`${row.planetLabelKo} 표면 중력 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 표면 중력`,
                            badge: row.gravityBadge,
                            source: row.gravitySource,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <span>{row.surfaceDensityText}</span>
                      <ValueBadge
                        kind={row.surfaceDensityBadge}
                        aria-label={`${row.planetLabelKo} 대기 밀도 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 표면 대기 밀도`,
                            badge: row.surfaceDensityBadge,
                            source: `data/bodies/${row.planet}.json`,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <strong>{row.apogeeText}</strong>
                      <ValueBadge
                        kind={row.apogeeBadge}
                        aria-label={`${row.planetLabelKo} 정점 고도 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 정점 고도 (${row.apogeeText})`,
                            badge: row.apogeeBadge,
                            source: comparePayload.planets[row.planet].summary.apogee_m.source,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td className="kin-space__mono">{row.apogeeDeltaVsEarthText}</td>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <span>{row.maxSpeedText}</span>
                      <ValueBadge
                        kind={row.maxSpeedBadge}
                        aria-label={`${row.planetLabelKo} 최고 속도 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 최고 속도`,
                            badge: row.maxSpeedBadge,
                            source: comparePayload.planets[row.planet].summary.max_speed_m_s.source,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <span>{row.liftoffTwrText}</span>
                      <ValueBadge
                        kind={row.liftoffTwrBadge}
                        aria-label={`${row.planetLabelKo} 이륙 TWR 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 이륙 TWR`,
                            badge: row.liftoffTwrBadge,
                            source: comparePayload.planets[row.planet].summary.liftoff_twr.source,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td className="kin-space__mono">
                    <span className="kin-space__cell-metric">
                      <span>{row.deltaVText}</span>
                      <ValueBadge
                        kind={row.deltaVBadge}
                        aria-label={`${row.planetLabelKo} 이상 Δv 근거`}
                        onClick={() =>
                          setActiveEvidence({
                            titleKo: `${row.planetLabelKo} 이상 Δv`,
                            badge: row.deltaVBadge,
                            source: comparePayload.planets[row.planet].summary.delta_v_m_s.source,
                          })
                        }
                      />
                    </span>
                  </td>
                  <td>{row.orbitStatusKo}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* Model Limits & Approximation Disclosures (V1 / V5) */}
      <section className="kin-space__disclosures" aria-label="모델 한계 및 근사" data-testid="space-model-limits">
        <div className="kin-space__card">
          <h2 className="kin-space__section-title">적용된 물리 근사 (L1)</h2>
          <ul className="kin-space__bullet-list">
            {activePayload.approximation_labels.map((label, idx) => (
              <li key={`approx-${idx}`}>{label}</li>
            ))}
          </ul>
        </div>
        <div className="kin-space__card">
          <h2 className="kin-space__section-title">이 모델이 보지 않는 것 (모델 한계)</h2>
          <ul className="kin-space__bullet-list">
            {activePayload.out_of_model.map((item, idx) => (
              <li key={`limit-${idx}`}>{item}</li>
            ))}
          </ul>
        </div>
      </section>

      {/* Evidence popover (when clicking any V5 ValueBadge) */}
      {activeEvidence && (
        <div
          role="dialog"
          aria-label="수치 출처 및 배지 근거"
          className="kin-space__evidence-popover"
          data-testid="space-evidence-popover"
        >
          <div className="kin-space__evidence-head">
            <strong>{activeEvidence.titleKo}</strong>
            <span className="kin-space__badge-name">{VALUE_BADGE_LABELS[activeEvidence.badge]}</span>
          </div>
          <p className="kin-space__evidence-source">{activeEvidence.source}</p>
          <button
            type="button"
            className="kin-space__btn-secondary"
            data-testid="space-evidence-close"
            onClick={() => setActiveEvidence(null)}
          >
            닫기
          </button>
        </div>
      )}

      {/* Permanent L3 Honesty Footer (SC-10 & design-system invariant) */}
      <footer className="kin-space__footer" data-testid="space-l3-footer">
        <EvidenceLevel level="L3" />
        <span className="kin-space__footer-note">{SPACE_HONESTY_COPY.l3EmptyLine}</span>
      </footer>
    </div>
  );
}
