/**
 * Launch HUD telemetry interpolation, stage state machine, B-13 CoT / B-14 TWR
 * overlay adapters, and SC-07 three-planet comparison view-model builder (`SP-05`, #807).
 *
 * Reuses:
 * - B-13 `apps/studio/src/inspector/thrust-overlay.ts` (`formatThrustForce`, `THRUST_OVERLAY_HONESTY_BANNER`)
 * - B-14 `apps/studio/src/inspector/twr-burn-time.ts` (`formatTwrRatio`, `formatGravitySi`, `TWR_PLANET_LABELS_KO`, `TWR_PLANET_ORDER`)
 * - SC-07 `apps/studio/src/planet-compare/contract.ts` (`COMPARE_HONESTY_LABELS`, `COMPARE_PLANETS`)
 *
 * Honesty invariants:
 * - Every metric carries a V5 `Badge`, unit, and source text.
 * - Zero hardcoded gravity or liquid density literals.
 * - Playback speed changes only UI time progression, never physics `dt` or telemetry values.
 * - Preview runs are strictly L1 (`"1회 실행. 판정이 아닙니다"`); forbidden verdict/certainty terms never appear.
 */

import type { Badge } from "@kinetra/schemas";
import {
  formatThrustForce,
  resolveForceDisplayUnit,
  THRUST_OVERLAY_HONESTY_BANNER,
} from "../inspector/thrust-overlay.ts";
import {
  formatBurnTimeSeconds,
  formatGravitySi,
  formatTwrRatio,
  TWR_HONESTY_BANNER_KO,
  TWR_PLANET_LABELS_KO,
  TWR_PLANET_ORDER,
} from "../inspector/twr-burn-time.ts";
import {
  COMPARE_HONESTY_LABELS,
  COMPARE_PLANETS,
} from "../planet-compare/contract.ts";
import type { PlanetId } from "../state.ts";
import type { SpaceTemplateId } from "./templates.ts";

// ---------------------------------------------------------------------------
// Engine CLI JSON payload types (mirroring kinetra_engine.space.cli)
// ---------------------------------------------------------------------------

export interface BadgedNumber {
  readonly value: number;
  readonly unit: string;
  readonly badge: Badge;
  readonly source: string;
  readonly url?: string;
}

export interface SpaceTelemetrySample {
  readonly t_s: number;
  readonly altitude_m: number;
  readonly downrange_m: number;
  readonly speed_m_s: number;
  readonly vertical_speed_m_s: number;
  readonly mass_kg: number;
  readonly thrust_n: number;
  readonly drag_n: number;
  readonly twr: number;
  readonly stage_index: number;
  readonly stage_label: string;
  readonly phase: string;
}

export interface SpaceStageSummary {
  readonly id: string;
  readonly name: string;
  readonly ignition_s: number;
  readonly burnout_s: number;
  readonly separation_s: number | null;
  readonly dry_mass_kg: BadgedNumber;
  readonly propellant_mass_kg: BadgedNumber;
  readonly peak_thrust_n: BadgedNumber;
  readonly ignition_twr: BadgedNumber;
}

export interface SpaceOrbitalElementsPayload {
  readonly orbit_achieved: boolean;
  readonly escape_trajectory: boolean;
  readonly semi_major_axis_m: BadgedNumber;
  readonly eccentricity: BadgedNumber;
  readonly inclination_deg: BadgedNumber;
  readonly raan_deg: BadgedNumber;
  readonly apoapsis_altitude_m: BadgedNumber;
  readonly periapsis_altitude_m: BadgedNumber;
  readonly period_s: BadgedNumber;
  readonly specific_energy_j_kg: BadgedNumber;
  readonly j2_nodal_precession_deg_day: BadgedNumber;
  readonly planet_radius_m: BadgedNumber;
}

export interface SpaceLaunchSummary {
  readonly apogee_m: BadgedNumber;
  readonly apogee_time_s: BadgedNumber;
  readonly max_speed_m_s: BadgedNumber;
  readonly flight_time_s: BadgedNumber;
  readonly burnout_time_s: BadgedNumber;
  readonly liftoff_mass_kg: BadgedNumber;
  readonly final_mass_kg: BadgedNumber;
  readonly peak_thrust_n: BadgedNumber;
  readonly liftoff_twr: BadgedNumber;
  readonly delta_v_m_s: BadgedNumber;
  readonly orbit_achieved: boolean;
  readonly stage_count: number;
}

export interface SpaceLaunchPayload {
  readonly schema_version: string;
  readonly template_id: SpaceTemplateId;
  readonly vehicle_name: string;
  readonly planet: PlanetId;
  readonly is_verdict: false;
  readonly evidence_level: "L1";
  readonly evidence_label: string;
  readonly planet_constants: {
    readonly gravity_m_s2: BadgedNumber;
    readonly surface_density_kg_m3: BadgedNumber;
    readonly liquid_density_kg_m3?: BadgedNumber;
  };
  readonly summary: SpaceLaunchSummary;
  readonly stages: readonly SpaceStageSummary[];
  readonly orbit: SpaceOrbitalElementsPayload;
  readonly telemetry: readonly SpaceTelemetrySample[];
  readonly approximation_labels: readonly string[];
  readonly out_of_model: readonly string[];
}

export interface SpaceComparePayload {
  readonly schema_version: string;
  readonly template_id: SpaceTemplateId;
  readonly vehicle_name: string;
  readonly is_verdict: false;
  readonly evidence_level: "L1";
  readonly evidence_label: string;
  readonly no_auto_adapt_notice: string;
  readonly planets: Readonly<Record<PlanetId, SpaceLaunchPayload>>;
}

// ---------------------------------------------------------------------------
// Time control constants (playback speed only; never alters physics dt)
// ---------------------------------------------------------------------------

export const SPACE_TIME_WARP_RATES = [0.25, 0.5, 1, 2, 5, 10, 50] as const;
export type SpaceTimeWarpRate = (typeof SPACE_TIME_WARP_RATES)[number];

export const SPACE_HONESTY_COPY = Object.freeze({
  previewBanner: COMPARE_HONESTY_LABELS.previewMode,
  noAutoAdapt: COMPARE_HONESTY_LABELS.noAutoAdaptNotice,
  timeWarpNotice: COMPARE_HONESTY_LABELS.playbackSpeedNotice,
  b13CotBanner: THRUST_OVERLAY_HONESTY_BANNER,
  b14TwrBanner: TWR_HONESTY_BANNER_KO,
  l3EmptyLine: "L3 실물 검증 없음 (실측 0건)",
});

/** Forbidden terms that must never appear in Space Studio L1 UI copy. */
export const FORBIDDEN_SPACE_COPY_TERMS = Object.freeze([
  "현실과 동일",
  "실제와 똑같이",
  "보장",
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "p_success",
]);

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

export function formatAltitude(altitudeM: number): { readonly text: string; readonly unit: string } {
  const abs = Math.abs(altitudeM);
  if (abs >= 10_000) {
    return { text: (altitudeM / 1000).toFixed(2), unit: "km" };
  }
  return { text: altitudeM.toFixed(1), unit: "m" };
}

export function formatSpeed(speedMS: number): { readonly text: string; readonly unit: string } {
  if (Math.abs(speedMS) >= 1_000) {
    return { text: (speedMS / 1000).toFixed(2), unit: "km/s" };
  }
  return { text: speedMS.toFixed(1), unit: "m/s" };
}

export function formatMass(massKg: number): { readonly text: string; readonly unit: string } {
  if (massKg >= 1_000) {
    return { text: (massKg / 1000).toFixed(2), unit: "t" };
  }
  if (massKg < 1) {
    return { text: (massKg * 1000).toFixed(1), unit: "g" };
  }
  return { text: massKg.toFixed(2), unit: "kg" };
}

// ---------------------------------------------------------------------------
// HUD state & deterministic telemetry sampling
// ---------------------------------------------------------------------------

export type StageLifecycleStatus = "standby" | "burning" | "coast_separation" | "separated" | "burnout";

export interface StageStatusRow {
  readonly id: string;
  readonly name: string;
  readonly status: StageLifecycleStatus;
  readonly statusLabelKo: string;
  readonly ignitionS: number;
  readonly burnoutS: number;
  readonly separationS: number | null;
  readonly ignitionTwrText: string;
  readonly ignitionTwrBadge: Badge;
  readonly burnTimeText: string;
}

export interface LaunchHudMetric {
  readonly id: "altitude" | "speed" | "mass" | "twr" | "thrust" | "drag";
  readonly labelKo: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: Badge;
  readonly source: string;
}

export interface B13B14OverlaySummary {
  readonly cotBannerKo: string;
  readonly twrBannerKo: string;
  readonly currentThrustText: string;
  readonly currentTwrText: string;
  readonly planetGravityText: string;
  readonly planetGravityBadge: Badge;
  readonly planetGravitySource: string;
  readonly comToCotNoteKo: string;
}

export interface LaunchHudSnapshot {
  readonly timeS: number;
  readonly totalDurationS: number;
  readonly progressRatio: number;
  readonly phase: string;
  readonly stageLabel: string;
  readonly activeStageIndex: number;
  readonly sample: SpaceTelemetrySample;
  readonly metrics: readonly LaunchHudMetric[];
  readonly stages: readonly StageStatusRow[];
  readonly overlaySummary: B13B14OverlaySummary;
}

export function sampleTelemetryAtTime(
  telemetry: readonly SpaceTelemetrySample[],
  timeS: number,
): SpaceTelemetrySample {
  if (telemetry.length === 0) {
    return {
      t_s: 0,
      altitude_m: 0,
      downrange_m: 0,
      speed_m_s: 0,
      vertical_speed_m_s: 0,
      mass_kg: 0,
      thrust_n: 0,
      drag_n: 0,
      twr: 0,
      stage_index: 0,
      stage_label: "대기",
      phase: "standby",
    };
  }
  const first = telemetry[0]!;
  const last = telemetry[telemetry.length - 1]!;
  if (timeS <= first.t_s) return first;
  if (timeS >= last.t_s) return last;

  let lo = 0;
  let hi = telemetry.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (telemetry[mid]!.t_s <= timeS) {
      lo = mid;
    } else {
      hi = mid;
    }
  }
  const a = telemetry[lo]!;
  const b = telemetry[hi]!;
  const span = b.t_s - a.t_s;
  const alpha = span > 0 ? Math.max(0, Math.min(1, (timeS - a.t_s) / span)) : 0;
  const lerp = (x: number, y: number): number => x + (y - x) * alpha;

  // Stage transitions are discrete: keep the earlier sample discrete labels until reaching b.
  const discrete = alpha >= 0.999 ? b : a;
  return {
    t_s: timeS,
    altitude_m: lerp(a.altitude_m, b.altitude_m),
    downrange_m: lerp(a.downrange_m, b.downrange_m),
    speed_m_s: lerp(a.speed_m_s, b.speed_m_s),
    vertical_speed_m_s: lerp(a.vertical_speed_m_s, b.vertical_speed_m_s),
    mass_kg: lerp(a.mass_kg, b.mass_kg),
    thrust_n: lerp(a.thrust_n, b.thrust_n),
    drag_n: lerp(a.drag_n, b.drag_n),
    twr: lerp(a.twr, b.twr),
    stage_index: discrete.stage_index,
    stage_label: discrete.stage_label,
    phase: discrete.phase,
  };
}

export function resolveStageStatuses(
  stages: readonly SpaceStageSummary[],
  timeS: number,
): readonly StageStatusRow[] {
  return stages.map((st) => {
    let status: StageLifecycleStatus;
    let statusLabelKo: string;
    if (timeS < st.ignition_s) {
      status = "standby";
      statusLabelKo = "대기";
    } else if (timeS < st.burnout_s) {
      status = "burning";
      statusLabelKo = "연소 중";
    } else if (st.separation_s !== null && timeS < st.separation_s) {
      status = "coast_separation";
      statusLabelKo = "분리 대기";
    } else if (st.separation_s !== null && timeS >= st.separation_s) {
      status = "separated";
      statusLabelKo = "분리됨";
    } else {
      status = "burnout";
      statusLabelKo = "연소 종료";
    }
    return {
      id: st.id,
      name: st.name,
      status,
      statusLabelKo,
      ignitionS: st.ignition_s,
      burnoutS: st.burnout_s,
      separationS: st.separation_s,
      ignitionTwrText: formatTwrRatio(st.ignition_twr.value),
      ignitionTwrBadge: st.ignition_twr.badge,
      burnTimeText: formatBurnTimeSeconds(Math.max(0, st.burnout_s - st.ignition_s)),
    };
  });
}

export function buildLaunchHudSnapshot(
  payload: SpaceLaunchPayload,
  timeS: number,
  options?: { readonly nominalComZ?: number; readonly nominalCotZ?: number },
): LaunchHudSnapshot {
  const totalDurationS =
    payload.telemetry.length > 0
      ? payload.telemetry[payload.telemetry.length - 1]!.t_s
      : payload.summary.flight_time_s.value;
  const clampedTime = Math.max(0, Math.min(totalDurationS, timeS));
  const sample = sampleTelemetryAtTime(payload.telemetry, clampedTime);

  const altFmt = formatAltitude(sample.altitude_m);
  const spdFmt = formatSpeed(sample.speed_m_s);
  const massFmt = formatMass(sample.mass_kg);
  const thrustUnit = resolveForceDisplayUnit(sample.thrust_n);
  const thrustFull = formatThrustForce(sample.thrust_n, thrustUnit, 2);
  const thrustVal = thrustFull.replace(new RegExp(`\\s*${thrustUnit}$`), "");
  const dragUnit = resolveForceDisplayUnit(sample.drag_n);
  const dragFull = formatThrustForce(sample.drag_n, dragUnit, 2);
  const dragVal = dragFull.replace(new RegExp(`\\s*${dragUnit}$`), "");

  const simSource = payload.summary.apogee_m.source;
  const metrics: readonly LaunchHudMetric[] = [
    {
      id: "altitude",
      labelKo: "고도",
      valueText: altFmt.text,
      unit: altFmt.unit,
      badge: "sim",
      source: simSource,
    },
    {
      id: "speed",
      labelKo: "속도",
      valueText: spdFmt.text,
      unit: spdFmt.unit,
      badge: "sim",
      source: simSource,
    },
    {
      id: "mass",
      labelKo: "실시간 질량",
      valueText: massFmt.text,
      unit: massFmt.unit,
      badge: "sim",
      source: simSource,
    },
    {
      id: "twr",
      labelKo: "추력 대 중량비 (TWR)",
      valueText: formatTwrRatio(sample.twr),
      unit: "–",
      badge: "sim",
      source: `${simSource} · g from data/bodies/${payload.planet}.json`,
    },
    {
      id: "thrust",
      labelKo: "추력",
      valueText: thrustVal,
      unit: thrustUnit,
      badge: "sim",
      source: simSource,
    },
    {
      id: "drag",
      labelKo: "대기 항력",
      valueText: dragVal,
      unit: dragUnit,
      badge: "sim",
      source: simSource,
    },
  ];

  const comZ = options?.nominalComZ ?? 0.3;
  const cotZ = options?.nominalCotZ ?? 0.03;
  const axialArmM = Math.abs(comZ - cotZ);

  const overlaySummary: B13B14OverlaySummary = {
    cotBannerKo: THRUST_OVERLAY_HONESTY_BANNER,
    twrBannerKo: TWR_HONESTY_BANNER_KO,
    currentThrustText: thrustFull,
    currentTwrText: formatTwrRatio(sample.twr),
    planetGravityText: formatGravitySi(payload.planet_constants.gravity_m_s2.value),
    planetGravityBadge: payload.planet_constants.gravity_m_s2.badge,
    planetGravitySource: payload.planet_constants.gravity_m_s2.source,
    comToCotNoteKo: `축방향 CoM-CoT 간격 ${axialArmM.toFixed(2)} m (대칭 조립 기준 횡방향 모멘트 팔 0.00 m)`,
  };

  return {
    timeS: clampedTime,
    totalDurationS,
    progressRatio: totalDurationS > 0 ? clampedTime / totalDurationS : 0,
    phase: sample.phase,
    stageLabel: sample.stage_label,
    activeStageIndex: sample.stage_index,
    sample,
    metrics,
    stages: resolveStageStatuses(payload.stages, clampedTime),
    overlaySummary,
  };
}

// ---------------------------------------------------------------------------
// SC-07 Three-Planet Comparison Table View-Model
// ---------------------------------------------------------------------------

export interface SpacePlanetCompareRow {
  readonly planet: PlanetId;
  readonly planetLabelKo: string;
  readonly gravityText: string;
  readonly gravityBadge: Badge;
  readonly gravitySource: string;
  readonly surfaceDensityText: string;
  readonly surfaceDensityBadge: Badge;
  readonly apogeeM: number;
  readonly apogeeText: string;
  readonly apogeeBadge: Badge;
  readonly apogeeDeltaVsEarthText: string;
  readonly maxSpeedText: string;
  readonly maxSpeedBadge: Badge;
  readonly liftoffTwrText: string;
  readonly liftoffTwrBadge: Badge;
  readonly deltaVText: string;
  readonly deltaVBadge: Badge;
  readonly orbitStatusKo: string;
  readonly orbitAchieved: boolean;
  readonly escapeTrajectory: boolean;
}

export function buildThreePlanetCompareRows(
  compare: SpaceComparePayload,
): readonly SpacePlanetCompareRow[] {
  const earthApogee = compare.planets.earth.summary.apogee_m.value;
  const planets = COMPARE_PLANETS.length === 3 ? COMPARE_PLANETS : TWR_PLANET_ORDER;

  return planets.map((planet) => {
    const p = compare.planets[planet];
    const ap = p.summary.apogee_m.value;
    const apFmt = formatAltitude(ap);
    const spdFmt = formatSpeed(p.summary.max_speed_m_s.value);
    const dvFmt = formatSpeed(p.summary.delta_v_m_s.value);

    let apogeeDeltaVsEarthText = "기준 (1.00×)";
    if (planet !== "earth" && earthApogee > 0) {
      const ratio = ap / earthApogee;
      const diffM = ap - earthApogee;
      const diffFmt = formatAltitude(Math.abs(diffM));
      const sign = diffM >= 0 ? "+" : "-";
      apogeeDeltaVsEarthText = `${sign}${diffFmt.text} ${diffFmt.unit} (${ratio.toFixed(2)}×)`;
    }

    let orbitStatusKo: string;
    if (p.orbit.orbit_achieved) {
      const periFmt = formatAltitude(p.orbit.periapsis_altitude_m.value);
      const apoFmt = formatAltitude(p.orbit.apoapsis_altitude_m.value);
      orbitStatusKo = `궤도 진입 (${periFmt.text}×${apoFmt.text} ${apoFmt.unit})`;
    } else if (p.orbit.escape_trajectory) {
      orbitStatusKo = "탈출 궤적 (쌍곡선, e ≥ 1)";
    } else {
      orbitStatusKo = "탄도 준궤도 (재진입/착지)";
    }

    return {
      planet,
      planetLabelKo: TWR_PLANET_LABELS_KO[planet],
      gravityText: formatGravitySi(p.planet_constants.gravity_m_s2.value),
      gravityBadge: p.planet_constants.gravity_m_s2.badge,
      gravitySource: p.planet_constants.gravity_m_s2.source,
      surfaceDensityText: `${p.planet_constants.surface_density_kg_m3.value.toFixed(3)} kg/m³`,
      surfaceDensityBadge: p.planet_constants.surface_density_kg_m3.badge,
      apogeeM: ap,
      apogeeText: `${apFmt.text} ${apFmt.unit}`,
      apogeeBadge: p.summary.apogee_m.badge,
      apogeeDeltaVsEarthText,
      maxSpeedText: `${spdFmt.text} ${spdFmt.unit}`,
      maxSpeedBadge: p.summary.max_speed_m_s.badge,
      liftoffTwrText: formatTwrRatio(p.summary.liftoff_twr.value),
      liftoffTwrBadge: p.summary.liftoff_twr.badge,
      deltaVText: `${dvFmt.text} ${dvFmt.unit}`,
      deltaVBadge: p.summary.delta_v_m_s.badge,
      orbitStatusKo,
      orbitAchieved: p.orbit.orbit_achieved,
      escapeTrajectory: p.orbit.escape_trajectory,
    };
  });
}
