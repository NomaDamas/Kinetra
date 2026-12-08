/**
 * FL-04a Water surface viewport overlay renderer (`#297`, `#298`).
 *
 * Projects `NormalizedWaterBody` rectangular extents (surface plane at `surfaceElevationM`,
 * column bed plane at `bedElevationM = surfaceElevationM - depthM`, and 4 vertical column walls)
 * onto screen space using `WorkbenchViewport`'s right-handed +Z up camera (`projectWorldToScreen`).
 *
 * Visual-only wave ripples:
 * - Drawn strictly in the visual SVG overlay when `visualWaves.enabled === true`.
 * - Never alters `surfaceElevationM`, `bedElevationM`, or physical water column inputs.
 * - Displays the non-dismissible FL-04a honesty banner: `"파도: 시각 전용(물리 수면은 평면)"`.
 *
 * Styling uses exclusively `@kinetra/ui` tokens in `water.css` (zero raw hex/rgba literals).
 */

import type { ReactElement } from "react";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import {
  formatWaterDensity,
  formatWaterMeters,
  VISUAL_WAVES_HONESTY_NOTICE,
  waterHorizontalCornersWorld,
  waterLocalToWorld,
  type NormalizedWaterBody,
  type VisualWaveOptions,
} from "./contract.ts";

export interface ProjectedWaterPillar {
  readonly index: number;
  readonly top: ProjectedPoint;
  readonly bottom: ProjectedPoint;
}

export interface ProjectedWaveLine {
  readonly index: number;
  readonly pathD: string;
}

export interface ProjectedWaterSurface {
  readonly id: string;
  readonly label: string;
  readonly liquidId: string;
  readonly liquidName: string;
  readonly densityKgPerM3: number;
  readonly densityBadge: NormalizedWaterBody["liquid"]["densityBadge"];
  readonly declaredOnPlanet: boolean;
  readonly lengthM: number;
  readonly widthM: number;
  readonly surfaceElevationM: number;
  readonly depthM: number;
  readonly bedElevationM: number;
  readonly surfaceCorners: readonly ProjectedPoint[];
  readonly bedCorners: readonly ProjectedPoint[];
  readonly surfacePolygonPoints: string;
  readonly bedPolygonPoints: string;
  readonly pillars: readonly ProjectedWaterPillar[];
  readonly centerPoint: ProjectedPoint;
  readonly waveLines: readonly ProjectedWaveLine[];
  readonly visible: boolean;
}

const DEFAULT_RIPPLE_COUNT = 5;
const MIN_RIPPLE_COUNT = 2;
const MAX_RIPPLE_COUNT = 12;
const WAVE_SAMPLES_PER_LINE = 10;

function formatPolygonPoints(points: readonly ProjectedPoint[]): string {
  if (points.length < 3 || points.some((pt) => !pt.visible)) {
    return "";
  }
  return points.map((pt) => `${pt.x.toFixed(1)},${pt.y.toFixed(1)}`).join(" ");
}

/**
 * Compute purely visual ripple curves on the flat physical water plane (`z = surfaceElevationM`).
 * Ripples oscillate only in local horizontal coordinates and screen-space preview; physical
 * `surfaceElevationM` stays identically flat.
 */
function buildVisualWaveLines(
  water: NormalizedWaterBody,
  camera: CameraState,
  viewport: ViewportSize,
  visualWaves: VisualWaveOptions,
): readonly ProjectedWaveLine[] {
  if (!visualWaves.enabled) {
    return [];
  }

  const rawCount = visualWaves.rippleCount ?? DEFAULT_RIPPLE_COUNT;
  const rippleCount = Math.min(MAX_RIPPLE_COUNT, Math.max(MIN_RIPPLE_COUNT, Math.round(rawCount)));
  const phaseRad = Number.isFinite(visualWaves.phaseRad ?? 0) ? (visualWaves.phaseRad ?? 0) : 0;

  const hl = water.lengthM * 0.5;
  const hw = water.widthM * 0.5;
  const amplitudeY = Math.min(water.widthM / (rippleCount * 4), water.lengthM * 0.03);
  const lines: ProjectedWaveLine[] = [];

  for (let row = 0; row < rippleCount; row += 1) {
    const fracY = (row + 1) / (rippleCount + 1);
    const baseLocalY = -hw + fracY * water.widthM;
    const segments: string[] = [];

    for (let s = 0; s <= WAVE_SAMPLES_PER_LINE; s += 1) {
      const fracX = s / WAVE_SAMPLES_PER_LINE;
      const localX = -hl * 0.9 + fracX * (water.lengthM * 0.9);
      const localY = baseLocalY + Math.sin(fracX * Math.PI * 2 + phaseRad + row * 0.9) * amplitudeY;
      const worldPt = waterLocalToWorld(water, localX, localY, water.surfaceElevationM);
      const projected = projectWorldToScreen(worldPt, camera, viewport);
      if (!projected.visible) {
        segments.length = 0;
        break;
      }
      const cmd = s === 0 ? "M" : "L";
      segments.push(`${cmd}${projected.x.toFixed(1)} ${projected.y.toFixed(1)}`);
    }

    if (segments.length >= 2) {
      lines.push({
        index: row,
        pathD: segments.join(" "),
      });
    }
  }

  return lines;
}

/**
 * Project one normalized `WaterBody` onto screen space for SVG overlay rendering.
 * Pure & deterministic: identical inputs produce identical coordinates.
 */
export function projectWaterSurface(
  water: NormalizedWaterBody,
  camera: CameraState,
  viewport: ViewportSize,
  visualWaves: VisualWaveOptions = { enabled: false },
): ProjectedWaterSurface {
  const surfaceWorld = waterHorizontalCornersWorld(water, water.surfaceElevationM);
  const bedWorld = waterHorizontalCornersWorld(water, water.bedElevationM);

  const surfaceCorners = surfaceWorld.map((pt) => projectWorldToScreen(pt, camera, viewport));
  const bedCorners = bedWorld.map((pt) => projectWorldToScreen(pt, camera, viewport));

  const surfacePolygonPoints = formatPolygonPoints(surfaceCorners);
  const bedPolygonPoints = formatPolygonPoints(bedCorners);

  const pillars: ProjectedWaterPillar[] = [];
  for (let i = 0; i < 4; i += 1) {
    const top = surfaceCorners[i]!;
    const bottom = bedCorners[i]!;
    if (top.visible && bottom.visible) {
      pillars.push({ index: i, top, bottom });
    }
  }

  const centerPoint = projectWorldToScreen(
    { x: water.x, y: water.y, z: water.surfaceElevationM },
    camera,
    viewport,
  );

  const waveLines = buildVisualWaveLines(water, camera, viewport, visualWaves);
  const visible = surfacePolygonPoints.length > 0 || bedPolygonPoints.length > 0 || centerPoint.visible;

  return {
    id: water.id,
    label: water.label,
    liquidId: water.liquidId,
    liquidName: water.liquid.name,
    densityKgPerM3: water.liquid.densityKgPerM3,
    densityBadge: water.liquid.densityBadge,
    declaredOnPlanet: water.liquid.declaredOnPlanet,
    lengthM: water.lengthM,
    widthM: water.widthM,
    surfaceElevationM: water.surfaceElevationM,
    depthM: water.depthM,
    bedElevationM: water.bedElevationM,
    surfaceCorners,
    bedCorners,
    surfacePolygonPoints,
    bedPolygonPoints,
    pillars,
    centerPoint,
    waveLines,
    visible,
  };
}

export interface WaterSurfaceOverlayProps {
  readonly waterBodies: readonly NormalizedWaterBody[];
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  /** Toggle visual-only wave ripples; never modifies physical flat surface elevation. */
  readonly visualWaves?: VisualWaveOptions;
  /** Render inside an existing viewport `<svg>` (`asGroup: true`) or standalone overlay container. */
  readonly asGroup?: boolean;
  /** Toggle visibility without unmounting state. Defaults to `true`. */
  readonly visible?: boolean;
  /** Show water-body extent/elevation annotation on the surface plane. Defaults to `true`. */
  readonly showExtentLabel?: boolean;
  /** Highlight a specific water body ID. */
  readonly selectedWaterBodyId?: string | null;
}

function renderWaterBodiesGroup(
  projectedList: readonly ProjectedWaterSurface[],
  showExtentLabel: boolean,
  selectedWaterBodyId: string | null | undefined,
  wavesEnabled: boolean,
): ReactElement {
  return (
    <g
      data-layer="water-surface"
      data-water-count={projectedList.length}
      data-visual-waves={wavesEnabled ? "on" : "off"}
      className="kin-water-overlay"
    >
      {projectedList.map((water) => {
        if (!water.visible) return null;
        const selected = selectedWaterBodyId === water.id;
        const bodyClass = [
          "kin-water-overlay__body",
          selected ? "kin-water-overlay__body--selected" : "",
          water.declaredOnPlanet ? "kin-water-overlay__body--declared" : "",
        ]
          .filter(Boolean)
          .join(" ");

        const extentText = `${water.label} · ${formatWaterMeters(water.lengthM)}×${formatWaterMeters(water.widthM)} m · 수심 ${formatWaterMeters(water.depthM)} m · z=${formatWaterMeters(water.surfaceElevationM)} m`;
        const densityText = `ρ=${formatWaterDensity(water.densityKgPerM3)} kg/m³`;

        return (
          <g
            key={water.id}
            className={bodyClass}
            data-water-body={water.id}
            data-liquid-id={water.liquidId}
            data-density-badge={water.densityBadge}
            data-declared-on-planet={water.declaredOnPlanet ? "true" : "false"}
            data-selected={selected ? "true" : "false"}
          >
            {/* Water column bed footprint at z = surfaceElevationM - depthM */}
            {water.bedPolygonPoints && (
              <polygon
                data-water-bed={water.id}
                points={water.bedPolygonPoints}
                className="kin-water-overlay__bed"
              />
            )}

            {/* Vertical column corner edges connecting bed to flat physical surface */}
            {water.pillars.map((pillar) => (
              <line
                key={pillar.index}
                data-water-pillar={`${water.id}-${pillar.index}`}
                x1={pillar.bottom.x.toFixed(1)}
                y1={pillar.bottom.y.toFixed(1)}
                x2={pillar.top.x.toFixed(1)}
                y2={pillar.top.y.toFixed(1)}
                className="kin-water-overlay__pillar"
              />
            ))}

            {/* Flat physical water surface plane at z = surfaceElevationM */}
            {water.surfacePolygonPoints && (
              <polygon
                data-water-surface={water.id}
                points={water.surfacePolygonPoints}
                className="kin-water-overlay__surface"
              />
            )}

            {/* Visual-only wave ripples (FL-04a: render only, physical plane stays flat) */}
            {water.waveLines.length > 0 && (
              <g data-water-waves={water.id} className="kin-water-overlay__waves">
                {water.waveLines.map((wave) => (
                  <path
                    key={wave.index}
                    data-water-wave-line={wave.index}
                    d={wave.pathD}
                    className="kin-water-overlay__wave-line"
                  />
                ))}
              </g>
            )}

            {/* Surface extent + density annotation */}
            {showExtentLabel && water.centerPoint.visible && (
              <g
                data-water-annotation={water.id}
                transform={`translate(${water.centerPoint.x.toFixed(1)} ${water.centerPoint.y.toFixed(1)})`}
                className="kin-water-overlay__annotation"
              >
                <circle cx="0" cy="0" r="3" className="kin-water-overlay__center-dot" />
                <text x="8" y="-4" className="kin-water-overlay__label">
                  {extentText}
                </text>
                <text x="8" y="10" className="kin-water-overlay__sublabel">
                  {densityText}
                </text>
              </g>
            )}
          </g>
        );
      })}
    </g>
  );
}

/**
 * Token-only water surface overlay renderer (`FL-04a`).
 *
 * When `visualWaves.enabled` is true (and `asGroup` is false), displays the non-dismissible
 * FL-04a notice `"파도: 시각 전용(물리 수면은 평면)"` alongside the viewport SVG.
 */
export function WaterSurfaceOverlay({
  waterBodies,
  camera,
  viewport,
  visualWaves = { enabled: false },
  asGroup = false,
  visible = true,
  showExtentLabel = true,
  selectedWaterBodyId = null,
}: WaterSurfaceOverlayProps): ReactElement | null {
  if (!visible || waterBodies.length === 0) {
    return null;
  }

  const projectedList = waterBodies.map((wb) =>
    projectWaterSurface(wb, camera, viewport, visualWaves),
  );
  const group = renderWaterBodiesGroup(
    projectedList,
    showExtentLabel,
    selectedWaterBodyId,
    visualWaves.enabled,
  );

  if (asGroup) {
    return group;
  }

  return (
    <div
      className="kin-water-overlay-wrap"
      data-water-overlay-root="1"
      data-visual-waves={visualWaves.enabled ? "on" : "off"}
    >
      <svg
        className="kin-water-overlay__svg"
        viewBox={`0 0 ${viewport.width} ${viewport.height}`}
        preserveAspectRatio="none"
        role="img"
        aria-label={`수면 오버레이 (${waterBodies.length}개 수역)`}
      >
        {group}
      </svg>

      {visualWaves.enabled && (
        <div
          className="kin-water-wave-notice"
          role="status"
          data-water-wave-notice="1"
          data-dismissible="false"
        >
          <span className="kin-water-wave-notice__dot" aria-hidden="true" />
          <span className="kin-water-wave-notice__text">{VISUAL_WAVES_HONESTY_NOTICE}</span>
        </div>
      )}
    </div>
  );
}
