/**
 * Orbit View geometry, SVG globe + trajectory projection, and badged orbital
 * elements view-model (`SP-05`, issue #807).
 *
 * Pure deterministic calculations (zero network calls, zero hardcoded gravity
 * or density literals). Suitable for both live React rendering and static
 * SSR screenshot previews.
 */

import type { Badge } from "@kinetra/schemas";
import type { PlanetId } from "../state.ts";
import {
  formatAltitude,
  type SpaceLaunchPayload,
  type SpaceOrbitalElementsPayload,
} from "./launch-hud.ts";

export interface OrbitSvgPoint {
  readonly x: number;
  readonly y: number;
}

export interface OrbitElementRow {
  readonly id:
    | "semi_major_axis"
    | "eccentricity"
    | "inclination"
    | "raan"
    | "apoapsis"
    | "periapsis"
    | "period"
    | "j2_precession";
  readonly labelKo: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: Badge;
  readonly source: string;
}

export interface OrbitViewGeometry {
  readonly viewBoxSize: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly globeRadiusPx: number;
  readonly planet: PlanetId;
  readonly planetLabelKo: string;
  readonly regimeLabelKo: string;
  readonly orbitAchieved: boolean;
  readonly escapeTrajectory: boolean;
  /** SVG polyline `points` attribute for the orbital ellipse or suborbital arc. */
  readonly trajectoryPath: string;
  /** Current spacecraft marker position along the trajectory for the active time `t`. */
  readonly craftPoint: OrbitSvgPoint;
  readonly apoapsisPoint: OrbitSvgPoint;
  readonly periapsisPoint: OrbitSvgPoint | null;
  readonly elements: readonly OrbitElementRow[];
}

const PLANET_NAMES_KO: Readonly<Record<PlanetId, string>> = Object.freeze({
  earth: "지구",
  mars: "화성",
  moon: "달",
});

export function formatOrbitPeriod(periodS: number): { readonly text: string; readonly unit: string } {
  if (periodS <= 0 || !Number.isFinite(periodS)) {
    return { text: "–", unit: "min" };
  }
  if (periodS >= 7200) {
    return { text: (periodS / 3600).toFixed(2), unit: "h" };
  }
  return { text: (periodS / 60).toFixed(1), unit: "min" };
}

export function buildOrbitElementRows(
  orbit: SpaceOrbitalElementsPayload,
): readonly OrbitElementRow[] {
  const smaFmt = formatAltitude(orbit.semi_major_axis_m.value);
  const apoFmt = formatAltitude(orbit.apoapsis_altitude_m.value);
  const periFmt = formatAltitude(orbit.periapsis_altitude_m.value);
  const periodFmt = formatOrbitPeriod(orbit.period_s.value);

  return [
    {
      id: "semi_major_axis",
      labelKo: "긴반지름 (a)",
      valueText: smaFmt.text,
      unit: smaFmt.unit,
      badge: orbit.semi_major_axis_m.badge,
      source: orbit.semi_major_axis_m.source,
    },
    {
      id: "eccentricity",
      labelKo: "이심률 (e)",
      valueText: orbit.eccentricity.value.toFixed(4),
      unit: "–",
      badge: orbit.eccentricity.badge,
      source: orbit.eccentricity.source,
    },
    {
      id: "inclination",
      labelKo: "궤도 경사각 (i)",
      valueText: orbit.inclination_deg.value.toFixed(1),
      unit: "°",
      badge: orbit.inclination_deg.badge,
      source: orbit.inclination_deg.source,
    },
    {
      id: "raan",
      labelKo: "승교점 적경 (Ω)",
      valueText: orbit.raan_deg.value.toFixed(1),
      unit: "°",
      badge: orbit.raan_deg.badge,
      source: orbit.raan_deg.source,
    },
    {
      id: "apoapsis",
      labelKo: "원지점 고도 (Ap)",
      valueText: apoFmt.text,
      unit: apoFmt.unit,
      badge: orbit.apoapsis_altitude_m.badge,
      source: orbit.apoapsis_altitude_m.source,
    },
    {
      id: "periapsis",
      labelKo: "근지점 고도 (Pe)",
      valueText: periFmt.text,
      unit: periFmt.unit,
      badge: orbit.periapsis_altitude_m.badge,
      source: orbit.periapsis_altitude_m.source,
    },
    {
      id: "period",
      labelKo: "궤도 주기 (T)",
      valueText: periodFmt.text,
      unit: periodFmt.unit,
      badge: orbit.period_s.badge,
      source: orbit.period_s.source,
    },
    {
      id: "j2_precession",
      labelKo: "J2 승교점 세차 (dΩ/dt)",
      valueText: orbit.j2_nodal_precession_deg_day.value.toFixed(2),
      unit: "°/일",
      badge: orbit.j2_nodal_precession_deg_day.badge,
      source: orbit.j2_nodal_precession_deg_day.source,
    },
  ];
}

/**
 * Project either an elliptical closed orbit, an escape hyperbola, or a suborbital
 * ballistic arc around a 2D SVG globe centered at `(centerX, centerY)`.
 */
export function buildOrbitViewGeometry(
  payload: SpaceLaunchPayload,
  progressRatio: number,
  options?: { readonly viewBoxSize?: number },
): OrbitViewGeometry {
  const size = options?.viewBoxSize ?? 280;
  const cx = size / 2;
  const cy = size / 2;
  const globeRadiusPx = size * 0.24;
  const maxOrbitRadiusPx = size * 0.44;
  const clampedProgress = Math.max(0, Math.min(1, progressRatio));

  const { orbit } = payload;
  const req = Math.max(1, orbit.planet_radius_m.value);
  const points: OrbitSvgPoint[] = [];

  let regimeLabelKo: string;
  let apoapsisPoint: OrbitSvgPoint;
  let periapsisPoint: OrbitSvgPoint | null = null;
  let craftPoint: OrbitSvgPoint;

  if (orbit.orbit_achieved) {
    regimeLabelKo = "안정 폐궤도 (Orbit Achieved)";
    const rPeriM = Math.max(req, req + orbit.periapsis_altitude_m.value);
    const rApoM = Math.max(rPeriM, req + orbit.apoapsis_altitude_m.value);

    // Log-compressed altitude scaling so low orbits (e.g. 200 km on 6378 km Earth) remain visually clear
    const mapRadius = (rM: number): number => {
      const altRatio = Math.max(0, (rM - req) / req);
      const visualBoost = Math.log1p(altRatio * 12) / Math.log1p(12);
      return globeRadiusPx + 10 + Math.min(1, visualBoost) * (maxOrbitRadiusPx - globeRadiusPx - 10);
    };

    const rPeriPx = mapRadius(rPeriM);
    const rApoPx = Math.max(rPeriPx + 4, mapRadius(rApoM));
    const aPx = 0.5 * (rPeriPx + rApoPx);
    const cPx = 0.5 * (rApoPx - rPeriPx);
    const bPx = Math.sqrt(Math.max(1, aPx * aPx - cPx * cPx));
    const incTilt = Math.cos(Math.min(0.65, (orbit.inclination_deg.value * Math.PI) / 180) * 0.35);

    const nSeg = 72;
    for (let i = 0; i <= nSeg; i += 1) {
      const nu = (i / nSeg) * 2 * Math.PI;
      const x = cx - cPx + aPx * Math.cos(nu);
      const y = cy - bPx * incTilt * Math.sin(nu);
      points.push({ x, y });
    }
    periapsisPoint = { x: cx - cPx + aPx, y: cy };
    apoapsisPoint = { x: cx - cPx - aPx, y: cy };
    const craftNu = clampedProgress * 2 * Math.PI;
    craftPoint = {
      x: cx - cPx + aPx * Math.cos(craftNu),
      y: cy - bPx * incTilt * Math.sin(craftNu),
    };
  } else if (orbit.escape_trajectory) {
    regimeLabelKo = "탈출 궤적 (쌍곡선, e ≥ 1)";
    const nSeg = 48;
    for (let i = 0; i <= nSeg; i += 1) {
      const u = i / nSeg;
      const angle = -Math.PI * 0.5 + u * Math.PI * 0.85;
      const rad = globeRadiusPx + u * (maxOrbitRadiusPx - globeRadiusPx + 8);
      points.push({
        x: cx + rad * Math.cos(angle),
        y: cy + rad * Math.sin(angle),
      });
    }
    apoapsisPoint = points[points.length - 1]!;
    const idx = Math.min(points.length - 1, Math.round(clampedProgress * (points.length - 1)));
    craftPoint = points[idx]!;
  } else {
    regimeLabelKo = "탄도 준궤도 (Suborbital Arc)";
    const apogeeM = Math.max(1, payload.summary.apogee_m.value);
    const visualHeightPx = Math.min(
      maxOrbitRadiusPx - globeRadiusPx,
      Math.max(18, (Math.log10(apogeeM + 10) / 5) * (maxOrbitRadiusPx - globeRadiusPx)),
    );
    const nSeg = 40;
    const arcHalfSpanRad = 0.42;
    for (let i = 0; i <= nSeg; i += 1) {
      const u = i / nSeg;
      const theta = -Math.PI / 2 - arcHalfSpanRad + u * (2 * arcHalfSpanRad);
      const hump = Math.sin(u * Math.PI);
      const rad = globeRadiusPx + visualHeightPx * hump;
      points.push({
        x: cx + rad * Math.cos(theta),
        y: cy + rad * Math.sin(theta),
      });
    }
    apoapsisPoint = points[Math.floor(nSeg / 2)]!;
    const idx = Math.min(points.length - 1, Math.round(clampedProgress * (points.length - 1)));
    craftPoint = points[idx]!;
  }

  const trajectoryPath = points.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");

  return {
    viewBoxSize: size,
    centerX: cx,
    centerY: cy,
    globeRadiusPx,
    planet: payload.planet,
    planetLabelKo: PLANET_NAMES_KO[payload.planet],
    regimeLabelKo,
    orbitAchieved: orbit.orbit_achieved,
    escapeTrajectory: orbit.escape_trajectory,
    trajectoryPath,
    craftPoint,
    apoapsisPoint,
    periapsisPoint,
    elements: buildOrbitElementRows(orbit),
  };
}
