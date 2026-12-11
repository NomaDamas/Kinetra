"""CLI and JSON bridge for Kinetra Space Studio panel (SP-05, issue #807).

Provides a deterministic JSON-in / JSON-out bridge between the `@kinetra/studio`
Space UI (`apps/studio/src/space/`) and the educational spaceflight physics
engine (`kinetra_engine.space.{dynamics,vehicle,water_rocket}`).

Commands:
    python -m kinetra_engine.space.cli launch --template <id> [--planet earth|mars|moon] [--name <label>]
    python -m kinetra_engine.space.cli compare --template <id> [--name <label>]
    python -m kinetra_engine.space.cli orbit --planet <id> --altitude-m <m> [--inclination-deg <deg>] [--eccentricity <e>]

Design & honesty invariants:
- Educational & civilian spaceflight / water-rocket physics ONLY.
- Zero hardcoded planet gravity or liquid density literals: all surface gravity,
  surface atmospheric density, and liquid density values are loaded strictly from
  `data/bodies/{earth,mars,moon}.json` (`kinetra_core.load_body`) and
  `data/liquids/{freshwater,seawater}.json` (`kinetra_core.load_liquid`).
- Every numeric output carries a V5 provenance badge (`sim`, `cite`, `default`,
  `declared`, `estimate`), SI unit, and source note, plus explicit approximation
  labels and out-of-model disclosures (`is_verdict: false`, L1 single-run preview).
- Weapon-named inputs and combat/missile/guidance/propellant-chemistry terms are
  rejected via existing CB-03 guards (`has_real_weapon_designation` and
  `DEFAULT_SAFETY_GUARD`) plus explicit non-weapon rocket safety tokens.
  Zero code is imported from or shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import argparse
import importlib
import json
import math
import re
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any, Literal

from kinetra_core import BODY_IDS, Badge, load_body, load_liquid
from kinetra_core.export_policy import has_real_weapon_designation
from kinetra_engine.agent.safety import DEFAULT_SAFETY_GUARD

SCHEMA_VERSION = "kinetra-space-cli/1"
EVIDENCE_LEVEL = "L1"
EVIDENCE_LABEL = "1회 실행. 판정이 아닙니다"

TemplateId = Literal["water-rocket", "model-rocket", "two-stage-launcher"]
TEMPLATE_IDS: tuple[TemplateId, ...] = (
    "water-rocket",
    "model-rocket",
    "two-stage-launcher",
)

# Cited planetary orbital parameters (NASA NSSDCA Fact Sheets) matching SP-01 dynamics.py.
# Surface gravity g_0 and surface atmospheric density rho_0 are NEVER stored here;
# they are loaded strictly via `kinetra_core.load_body(planet_id)`.
_ORBITAL_BODY_CONSTANTS: Mapping[str, Mapping[str, Any]] = {
    "earth": {
        "mu_m3_s2": 3.986004418e14,
        "equatorial_radius_m": 6_378_137.0,
        "j2": 1.08262668e-3,
        "scale_height_m": 8_500.0,
        "surface_pressure_pa": 101_325.0,
        "ambient_temp_k": 293.15,
        "source_ref": "NASA NSSDCA Earth Fact Sheet / WGS-84 (EGM96)",
        "source_url": "https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html",
        "orbital_badge": Badge.CITE.value,
    },
    "mars": {
        "mu_m3_s2": 4.282837e13,
        "equatorial_radius_m": 3_396_200.0,
        "j2": 1.96045e-3,
        "scale_height_m": 11_100.0,
        "surface_pressure_pa": 636.0,
        "ambient_temp_k": 214.0,
        "source_ref": "NASA NSSDCA Mars Fact Sheet / MRO120D",
        "source_url": "https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html",
        "orbital_badge": Badge.CITE.value,
    },
    "moon": {
        "mu_m3_s2": 4.9048695e12,
        "equatorial_radius_m": 1_738_100.0,
        "j2": 2.027e-4,
        "scale_height_m": 0.0,
        "surface_pressure_pa": 0.0,
        "ambient_temp_k": 293.15,
        "source_ref": "NASA NSSDCA Moon Fact Sheet / GRAIL GRGM900C",
        "source_url": "https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html",
        "orbital_badge": Badge.CITE.value,
    },
}

# Non-weapon educational rocket safety boundary (CB-03 / combat-safety-line.md).
_SPACE_FORBIDDEN_WEAPON_RE = re.compile(
    r"(?:^|[^a-z0-9가-힣])("
    r"missile|warhead|fuze|fuse|detonator|rocket[\s_-]*launcher|rpg|bazooka|manpads|"
    r"mortar|artillery|howitzer|torpedo|bomb|grenade|icbm|srbm|mrbm|cruise[\s_-]*missile|"
    r"ballistic[\s_-]*missile|anti[\s_-]*tank|anti[\s_-]*air|sam[\s_-]*launcher|"
    r"homing|seeker|target[\s_-]*tracking|fire[\s_-]*control|guidance[\s_-]*system|"
    r"propellant[\s_-]*formula|black[\s_-]*powder|gunpowder|rdx|tnt|c4|apcp|nitroglycerin|"
    r"미사일|탄두|신관|로켓런처|유도탄|박격포|포탄|어뢰|폭탄|수류탄|화약|폭약|추진제\s*배합"
    r")(?:$|[^a-z0-9가-힣])",
    re.IGNORECASE,
)

SPACE_APPROXIMATION_LABELS: tuple[str, ...] = (
    "근사: 3자유도 점질량 궤도·대기 역학 (2체 중력 + J2 편평도, 고정 시간간격 RK4)",
    "근사: 등온 지수 대기 밀도 모델 (고도·위도·계절·바람 미포함; 달은 진공)",
    "근사: 상수 항력계수·기준 단면적 집중 항력 (양력·마하수·천음속 파동항력 미포함)",
    "근사: 물로켓 2상 가변질량 모델 (단열 이상기체 팽창 + 비압축성 오리피스 방출)",
)

SPACE_OUT_OF_MODEL: tuple[str, ...] = (
    "6자유도 자세·스핀 안정성, 핀 공력 모멘트 및 풍속 전단",
    "천음속/초음속 마하수 의존 항력, 공력 가열 및 열방호(TPS)",
    "구조 좌굴·진동·포고(pogo) 및 압력용기 파열 안전계수",
    "다층 표준대기(NRLMSISE-00/Mars-GRAM)와 제3천체·고차 중력 조화항(J3+)",
    "실물 제작 도면·BOM·추진제 배합·유도/표적 알고리즘 (비무기 교육 범위 고정)",
)


class SpaceSafetyRejectionError(ValueError):
    """Raised when any space CLI input violates the CB-03 non-weapon safety line."""

    def __init__(self, message: str, *, field: str, code: str = "weapon_name_rejected") -> None:
        super().__init__(message)
        self.field = field
        self.code = code


def validate_space_name(text: str | None, *, field: str = "name") -> str:
    """Reject real weapon designations and forbidden combat/missile/chemistry terms (CB-03)."""
    if text is None:
        return ""
    cleaned = text.strip()
    if not cleaned:
        return ""
    if has_real_weapon_designation(cleaned):
        raise SpaceSafetyRejectionError(
            f"{field} 값 {cleaned!r}에 실존 무기 체계 명칭이 포함되어 거부되었습니다 (CB-03 안전선).",
            field=field,
            code="real_weapon_designation",
        )
    decision = DEFAULT_SAFETY_GUARD.check_text(cleaned, location=f"space.cli:{field}")
    if not decision.allowed:
        reason = getattr(decision, "refusal", None) or getattr(decision, "category", "CB-03")
        raise SpaceSafetyRejectionError(
            f"{field} 값 {cleaned!r}은 비무기 안전선(CB-03) 정책에 의해 거부되었습니다: {reason}",
            field=field,
            code="safety_guard_refused",
        )
    if _SPACE_FORBIDDEN_WEAPON_RE.search(cleaned):
        raise SpaceSafetyRejectionError(
            f"{field} 값 {cleaned!r}에 허용되지 않는 무기/유도/화약 용어가 포함되어 거부되었습니다 (CB-03 안전선).",
            field=field,
            code="forbidden_weapon_term",
        )
    return cleaned


def _badged(
    value: float,
    unit: str,
    badge: str,
    source: str,
    *,
    url: str | None = None,
) -> dict[str, Any]:
    out: dict[str, Any] = {
        "value": round(float(value), 6),
        "unit": unit,
        "badge": badge,
        "source": source,
    }
    if url is not None:
        out["url"] = url
    return out


def _try_import(module_name: str) -> Any | None:
    try:
        return importlib.import_module(module_name)
    except ImportError:
        return None


def _planet_meta(planet_id: str, bodies_dir: Path | None = None) -> dict[str, Any]:
    if planet_id not in BODY_IDS:
        raise ValueError(f"unknown planet {planet_id!r}; expected one of {BODY_IDS}")
    body = load_body(planet_id, directory=bodies_dir)
    orb = _ORBITAL_BODY_CONSTANTS[planet_id]
    return {
        "id": body.id,
        "name": body.name,
        "gravity_m_s2": float(body.gravity.value),
        "gravity_badge": body.gravity.badge.value,
        "gravity_source": body.gravity.source.ref,
        "surface_density_kg_m3": float(body.atmosphere_density.value),
        "surface_density_badge": body.atmosphere_density.badge.value,
        "surface_density_source": body.atmosphere_density.source.ref,
        "mu_m3_s2": float(orb["mu_m3_s2"]),
        "equatorial_radius_m": float(orb["equatorial_radius_m"]),
        "j2": float(orb["j2"]),
        "scale_height_m": float(orb["scale_height_m"]),
        "surface_pressure_pa": float(orb["surface_pressure_pa"]),
        "ambient_temp_k": float(orb["ambient_temp_k"]),
        "orbital_badge": orb["orbital_badge"],
        "orbital_source": orb["source_ref"],
        "orbital_url": orb["source_url"],
    }


def _atmo_density(meta: Mapping[str, Any], altitude_m: float) -> float:
    rho0 = float(meta["surface_density_kg_m3"])
    h_scale = float(meta["scale_height_m"])
    if rho0 <= 0.0 or h_scale <= 0.0:
        return 0.0
    alt = max(0.0, altitude_m)
    return rho0 * math.exp(-alt / h_scale)


def _orbital_elements_from_2d(
    r_m: float,
    vr_m_s: float,
    vt_m_s: float,
    meta: Mapping[str, Any],
    *,
    inclination_deg: float = 28.5,
    raan_deg: float = 0.0,
) -> dict[str, Any]:
    """Compute classical orbital elements from planar polar state (r, vr, vt)."""
    mu = float(meta["mu_m3_s2"])
    req = float(meta["equatorial_radius_m"])
    j2 = float(meta["j2"])
    v2 = vr_m_s * vr_m_s + vt_m_s * vt_m_s
    eps = 0.5 * v2 - mu / r_m
    h = r_m * abs(vt_m_s)

    if abs(eps) < 1e-6:
        semi_major_axis_m = float("inf")
        eccentricity = 1.0
    else:
        semi_major_axis_m = -mu / (2.0 * eps)
        ecc_sq = max(0.0, 1.0 + (2.0 * eps * h * h) / (mu * mu))
        eccentricity = math.sqrt(ecc_sq)

    if eps < 0.0 and math.isfinite(semi_major_axis_m):
        apoapsis_r = semi_major_axis_m * (1.0 + eccentricity)
        periapsis_r = semi_major_axis_m * (1.0 - eccentricity)
        period_s = 2.0 * math.pi * math.sqrt((semi_major_axis_m**3) / mu)
        inc_rad = math.radians(inclination_deg)
        p = semi_major_axis_m * (1.0 - eccentricity * eccentricity)
        if p > 0.0 and j2 != 0.0:
            n_rad_s = math.sqrt(mu / (semi_major_axis_m**3))
            nodal_deg_per_day = math.degrees(-1.5 * n_rad_s * j2 * ((req / p) ** 2) * math.cos(inc_rad)) * 86_400.0
        else:
            nodal_deg_per_day = 0.0
    else:
        apoapsis_r = r_m
        periapsis_r = r_m
        period_s = 0.0
        nodal_deg_per_day = 0.0

    apoapsis_alt_m = max(0.0, apoapsis_r - req)
    periapsis_alt_m = periapsis_r - req
    orbit_achieved = bool(eps < 0.0 and periapsis_alt_m >= (120_000.0 if meta["id"] == "earth" else 50_000.0 if meta["id"] == "mars" else 15_000.0))
    escape_trajectory = bool(eps >= 0.0)

    planet_id_str = meta["id"]
    src = f"kinetra_engine.space.cli orbital elements ({planet_id_str}, two-body + secular J2)"
    return {
        "orbit_achieved": orbit_achieved,
        "escape_trajectory": escape_trajectory,
        "semi_major_axis_m": _badged(
            semi_major_axis_m if math.isfinite(semi_major_axis_m) else req + apoapsis_alt_m,
            "m",
            Badge.SIM.value,
            src,
        ),
        "eccentricity": _badged(eccentricity, "1", Badge.SIM.value, src),
        "inclination_deg": _badged(inclination_deg, "deg", Badge.DECLARED.value, "launch site / user-declared inclination"),
        "raan_deg": _badged(raan_deg, "deg", Badge.DECLARED.value, "initial ascending node reference"),
        "apoapsis_altitude_m": _badged(apoapsis_alt_m, "m", Badge.SIM.value, src),
        "periapsis_altitude_m": _badged(periapsis_alt_m, "m", Badge.SIM.value, src),
        "period_s": _badged(period_s, "s", Badge.SIM.value, src),
        "specific_energy_j_kg": _badged(eps, "J/kg", Badge.SIM.value, src),
        "j2_nodal_precession_deg_day": _badged(nodal_deg_per_day, "deg/day", Badge.SIM.value, src),
        "planet_radius_m": _badged(req, "m", meta["orbital_badge"], meta["orbital_source"], url=meta["orbital_url"]),
    }


def _downsample_samples(samples: list[dict[str, Any]], max_points: int = 120) -> list[dict[str, Any]]:
    if len(samples) <= max_points:
        return samples
    step = (len(samples) - 1) / (max_points - 1)
    indices = sorted({round(i * step) for i in range(max_points - 1)} | {len(samples) - 1})
    return [samples[i] for i in indices]


def _simulate_water_rocket_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> dict[str, Any]:
    """Run SP-03 water rocket simulation (uses SP-03 module when present; mirrors SP-03 physics otherwise)."""
    meta = _planet_meta(planet_id, bodies_dir=bodies_dir)
    liquid = load_liquid("freshwater", directory=liquids_dir)
    rho_w = float(liquid.density.value)
    g0 = meta["gravity_m_s2"]

    # Default classroom 2 L PET bottle water rocket configuration (declared educational baseline)
    v_bottle = 0.002  # 2.0 L
    v_water0 = 0.0007  # 0.7 L (35% fill)
    p_gauge = 400_000.0  # 4 bar gauge
    nozzle_d = 0.022  # 22 mm PET neck
    nozzle_cd = 0.82
    dry_mass = 0.125  # kg (bottle + POM fins + nose cone)
    cd_aero = 0.45
    area = 0.0095  # m^2 (~11 cm diameter)

    wr_mod = _try_import("kinetra_engine.space.water_rocket")
    if wr_mod is not None and hasattr(wr_mod, "simulate_water_rocket") and hasattr(wr_mod, "WaterRocketConfig"):
        cfg = wr_mod.WaterRocketConfig(
            bottle_volume_m3=v_bottle,
            water_volume_m3=v_water0,
            gauge_pressure_pa=p_gauge,
            nozzle_diameter_m=nozzle_d,
            nozzle_cd=nozzle_cd,
            dry_mass_kg=dry_mass,
            drag_coefficient=cd_aero,
            frontal_area_m2=area,
            planet_id=planet_id,
            liquid_id="freshwater",
            label=label,
        )
        res = wr_mod.simulate_water_rocket(cfg)
        raw_samples: list[dict[str, Any]] = []
        for s in res.time_history:
            speed = math.hypot(s.vx_m_s, s.vz_m_s)
            twr = s.thrust_n / (s.mass_kg * g0) if s.mass_kg > 0.0 and g0 > 0.0 else 0.0
            raw_samples.append(
                {
                    "t_s": round(s.t_s, 4),
                    "altitude_m": round(max(0.0, s.z_m), 4),
                    "downrange_m": round(s.x_m, 4),
                    "speed_m_s": round(speed, 4),
                    "vertical_speed_m_s": round(s.vz_m_s, 4),
                    "mass_kg": round(s.mass_kg, 5),
                    "thrust_n": round(s.thrust_n, 4),
                    "drag_n": round(s.drag_n, 4),
                    "twr": round(twr, 4),
                    "stage_index": 0,
                    "stage_label": f"물로켓 · {s.phase.value}",
                    "phase": s.phase.value,
                }
            )
        samples = _downsample_samples(raw_samples, max_points=120)
        apogee_m = float(res.apogee_m.value)
        apogee_t_s = float(res.apogee_time_s.value)
        flight_t_s = float(res.flight_time_s.value)
        max_speed = max((s["speed_m_s"] for s in raw_samples), default=0.0)
        peak_thrust = float(res.peak_thrust_n.value)
        burnout_t_s = float(res.burnout_time_s.value)
        initial_mass = float(res.energy_balance.initial_total_mass_kg.value)
        final_mass = float(res.energy_balance.final_mass_kg.value)
        delta_v_est = float(res.burnout_velocity_m_s.value)
        engine_source = "kinetra_engine.space.water_rocket.simulate_water_rocket (SP-03)"
        approx_labels = list(res.disclosure.approximation_labels)
        out_of_model = list(res.disclosure.out_of_model)
    else:
        # Standalone fallback aligned with SP-03 two-phase adiabatic water + air blowdown + coast
        p_amb = float(meta["surface_pressure_pa"])
        t_amb = float(meta["ambient_temp_k"])
        gamma = 1.4
        r_air = 287.058
        a_noz = 0.25 * math.pi * nozzle_d * nozzle_d
        v_air0 = v_bottle - v_water0
        p0 = p_amb + p_gauge
        m_water = rho_w * v_water0
        m_air = (p0 * v_air0) / (r_air * t_amb)
        initial_mass = dry_mass + m_water + m_air

        z = 0.0
        vz = 0.0
        t = 0.0
        dt_boost = 5e-4
        dt_coast = 5e-3
        max_t = 300.0

        apogee_m = 0.0
        apogee_t_s = 0.0
        max_speed = 0.0
        peak_thrust = 0.0
        burnout_t_s = 0.0
        burnout_v = 0.0
        raw_samples = []
        sample_every_boost = 20
        sample_every_coast = 10
        step_i = 0

        # Phase 1: water expulsion
        v_air = v_air0
        while m_water > 1e-9 and t < max_t:
            p_abs = p0 * ((v_air0 / v_air) ** gamma)
            dp = max(0.0, p_abs - p_amb)
            v_exit = nozzle_cd * math.sqrt(2.0 * dp / rho_w) if dp > 0.0 else 0.0
            mdot = rho_w * a_noz * v_exit
            thrust = mdot * v_exit
            m_tot = dry_mass + m_water + m_air
            rho_a = _atmo_density(meta, z)
            drag = 0.5 * rho_a * cd_aero * area * vz * abs(vz)
            acc = (thrust - drag) / m_tot - g0
            if step_i % sample_every_boost == 0:
                raw_samples.append(
                    {
                        "t_s": round(t, 4),
                        "altitude_m": round(max(0.0, z), 4),
                        "downrange_m": 0.0,
                        "speed_m_s": round(abs(vz), 4),
                        "vertical_speed_m_s": round(vz, 4),
                        "mass_kg": round(m_tot, 5),
                        "thrust_n": round(thrust, 4),
                        "drag_n": round(abs(drag), 4),
                        "twr": round(thrust / (m_tot * g0), 4) if g0 > 0 else 0.0,
                        "stage_index": 0,
                        "stage_label": "물로켓 · 물 분사",
                        "phase": "water_thrust",
                    }
                )
            peak_thrust = max(peak_thrust, thrust)
            dm = min(m_water, mdot * dt_boost)
            m_water -= dm
            v_air = v_bottle - (m_water / rho_w)
            vz = max(0.0, vz + acc * dt_boost) if z <= 0.0 and acc < 0.0 else vz + acc * dt_boost
            z = max(0.0, z + vz * dt_boost)
            t += dt_boost
            step_i += 1
            if z > apogee_m:
                apogee_m = z
                apogee_t_s = t
            max_speed = max(max_speed, abs(vz))
            if dp <= 1.0:
                break

        # Phase 2: residual air blowdown
        p_cur = p0 * ((v_air0 / max(v_air, 1e-9)) ** gamma)
        t_cur = t_amb * ((v_air0 / max(v_air, 1e-9)) ** (gamma - 1.0))
        while p_cur > p_amb + 50.0 and m_air > 1e-6 and t < max_t:
            rho_g = m_air / v_bottle
            crit_ratio = (2.0 / (gamma + 1.0)) ** (gamma / (gamma - 1.0))
            if p_amb <= p_cur * crit_ratio:
                p_exit = p_cur * crit_ratio
                t_exit = t_cur * (2.0 / (gamma + 1.0))
                v_exit = math.sqrt(gamma * r_air * t_exit)
                rho_exit = p_exit / (r_air * t_exit)
            else:
                pr = max(p_amb / p_cur, 1e-6)
                t_exit = t_cur * (pr ** ((gamma - 1.0) / gamma))
                v_exit = math.sqrt(max(0.0, 2.0 * (gamma / (gamma - 1.0)) * r_air * (t_cur - t_exit)))
                rho_exit = rho_g * (pr ** (1.0 / gamma))
                p_exit = p_amb
            mdot = nozzle_cd * rho_exit * a_noz * v_exit
            thrust = mdot * v_exit + max(0.0, p_exit - p_amb) * a_noz
            m_tot = dry_mass + m_air
            rho_a = _atmo_density(meta, z)
            drag = 0.5 * rho_a * cd_aero * area * vz * abs(vz)
            acc = (thrust - drag) / m_tot - g0
            if step_i % sample_every_boost == 0:
                raw_samples.append(
                    {
                        "t_s": round(t, 4),
                        "altitude_m": round(max(0.0, z), 4),
                        "downrange_m": 0.0,
                        "speed_m_s": round(abs(vz), 4),
                        "vertical_speed_m_s": round(vz, 4),
                        "mass_kg": round(m_tot, 5),
                        "thrust_n": round(thrust, 4),
                        "drag_n": round(abs(drag), 4),
                        "twr": round(thrust / (m_tot * g0), 4) if g0 > 0 else 0.0,
                        "stage_index": 0,
                        "stage_label": "물로켓 · 공기 블로우다운",
                        "phase": "air_blowdown",
                    }
                )
            peak_thrust = max(peak_thrust, thrust)
            dm = min(m_air - 1e-6, mdot * dt_boost)
            m_new = max(1e-6, m_air - dm)
            ratio = m_new / m_air
            t_cur *= ratio ** (gamma - 1.0)
            m_air = m_new
            p_cur = (m_air * r_air * t_cur) / v_bottle
            vz += acc * dt_boost
            z = max(0.0, z + vz * dt_boost)
            t += dt_boost
            step_i += 1
            if z > apogee_m:
                apogee_m = z
                apogee_t_s = t
            max_speed = max(max_speed, abs(vz))

        burnout_t_s = t
        burnout_v = vz
        final_mass = dry_mass + m_air

        # Phase 3: ballistic coast until touchdown
        coast_i = 0
        while (z > 0.0 or vz > 0.0) and t < max_t:
            rho_a = _atmo_density(meta, z)
            drag = 0.5 * rho_a * cd_aero * area * vz * abs(vz)
            acc = -drag / final_mass - g0
            if coast_i % sample_every_coast == 0:
                raw_samples.append(
                    {
                        "t_s": round(t, 4),
                        "altitude_m": round(max(0.0, z), 4),
                        "downrange_m": 0.0,
                        "speed_m_s": round(abs(vz), 4),
                        "vertical_speed_m_s": round(vz, 4),
                        "mass_kg": round(final_mass, 5),
                        "thrust_n": 0.0,
                        "drag_n": round(abs(drag), 4),
                        "twr": 0.0,
                        "stage_index": 0,
                        "stage_label": "물로켓 · 관성 비행",
                        "phase": "coast",
                    }
                )
            vz += acc * dt_coast
            z += vz * dt_coast
            t += dt_coast
            coast_i += 1
            if z > apogee_m:
                apogee_m = z
                apogee_t_s = t
            max_speed = max(max_speed, abs(vz))
            if z <= 0.0 and vz < 0.0:
                z = 0.0
                break

        flight_t_s = t
        raw_samples.append(
            {
                "t_s": round(t, 4),
                "altitude_m": 0.0,
                "downrange_m": 0.0,
                "speed_m_s": round(abs(vz), 4),
                "vertical_speed_m_s": round(vz, 4),
                "mass_kg": round(final_mass, 5),
                "thrust_n": 0.0,
                "drag_n": 0.0,
                "twr": 0.0,
                "stage_index": 0,
                "stage_label": "물로켓 · 착지",
                "phase": "touchdown",
            }
        )
        samples = _downsample_samples(raw_samples, max_points=120)
        delta_v_est = max(0.0, burnout_v)
        engine_source = "kinetra_engine.space.cli water-rocket two-phase solver (SP-03 compatible)"
        approx_labels = list(SPACE_APPROXIMATION_LABELS)
        out_of_model = list(SPACE_OUT_OF_MODEL)

    liftoff_twr = peak_thrust / (initial_mass * g0) if initial_mass > 0 and g0 > 0 else 0.0
    orbit = _orbital_elements_from_2d(
        meta["equatorial_radius_m"] + apogee_m,
        0.0,
        0.0,
        meta,
        inclination_deg=0.0,
    )

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "water-rocket",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": {
            "gravity_m_s2": _badged(meta["gravity_m_s2"], "m/s^2", meta["gravity_badge"], meta["gravity_source"]),
            "surface_density_kg_m3": _badged(
                meta["surface_density_kg_m3"], "kg/m^3", meta["surface_density_badge"], meta["surface_density_source"]
            ),
            "liquid_density_kg_m3": _badged(
                rho_w, "kg/m^3", liquid.density.badge.value, liquid.density.source.ref
            ),
        },
        "summary": {
            "apogee_m": _badged(apogee_m, "m", Badge.SIM.value, engine_source),
            "apogee_time_s": _badged(apogee_t_s, "s", Badge.SIM.value, engine_source),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, engine_source),
            "flight_time_s": _badged(flight_t_s, "s", Badge.SIM.value, engine_source),
            "burnout_time_s": _badged(burnout_t_s, "s", Badge.SIM.value, engine_source),
            "liftoff_mass_kg": _badged(initial_mass, "kg", Badge.SIM.value, engine_source),
            "final_mass_kg": _badged(final_mass, "kg", Badge.SIM.value, engine_source),
            "peak_thrust_n": _badged(peak_thrust, "N", Badge.SIM.value, engine_source),
            "liftoff_twr": _badged(liftoff_twr, "1", Badge.SIM.value, engine_source),
            "delta_v_m_s": _badged(delta_v_est, "m/s", Badge.SIM.value, engine_source),
            "orbit_achieved": False,
            "stage_count": 1,
        },
        "stages": [
            {
                "id": "bottle-stage",
                "name": "2L PET 병 물로켓",
                "ignition_s": 0.0,
                "burnout_s": round(burnout_t_s, 4),
                "separation_s": None,
                "dry_mass_kg": _badged(dry_mass, "kg", Badge.DECLARED.value, "SP-05 water rocket template"),
                "propellant_mass_kg": _badged(initial_mass - dry_mass, "kg", Badge.SIM.value, engine_source),
                "peak_thrust_n": _badged(peak_thrust, "N", Badge.SIM.value, engine_source),
                "ignition_twr": _badged(liftoff_twr, "1", Badge.SIM.value, engine_source),
            }
        ],
        "orbit": orbit,
        "telemetry": samples,
        "approximation_labels": approx_labels,
        "out_of_model": out_of_model,
    }


def _simulate_model_rocket_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
) -> dict[str, Any]:
    """Run synthetic Class-C model rocket vertical flight across Earth/Mars/Moon."""
    meta = _planet_meta(planet_id, bodies_dir=bodies_dir)
    g0 = meta["gravity_m_s2"]

    # Synthetic Class-C declared educational curve (matches SP-02 synthetic_c_class.json)
    curve_pts: tuple[tuple[float, float], ...] = (
        (0.0, 0.0),
        (0.10, 10.0),
        (0.18, 12.0),
        (0.30, 5.2),
        (1.35, 4.4),
        (1.60, 3.0),  # gravity-scan: ok thrust curve timestamp in seconds
        (1.75, 0.0),
    )
    burn_time = curve_pts[-1][0]
    total_impulse = sum(
        0.5 * (curve_pts[i][1] + curve_pts[i + 1][1]) * (curve_pts[i + 1][0] - curve_pts[i][0])
        for i in range(len(curve_pts) - 1)
    )
    propellant_mass = 0.0124  # kg (declared synthetic example)
    dry_mass = 0.068  # kg (airframe + motor casing + fins + nose cone)
    initial_mass = dry_mass + propellant_mass
    ve = total_impulse / propellant_mass
    cd_aero = 0.55
    area = 0.00071  # m^2 (~30 mm body tube)

    def thrust_at(t_s: float) -> float:
        if t_s <= 0.0 or t_s >= burn_time:
            return 0.0
        for i in range(len(curve_pts) - 1):
            t0, f0 = curve_pts[i]
            t1, f1 = curve_pts[i + 1]
            if t0 <= t_s <= t1:
                alpha = (t_s - t0) / (t1 - t0)
                return f0 + alpha * (f1 - f0)
        return 0.0

    # RK4 1D vertical flight with altitude-dependent gravity & exponential drag
    req = meta["equatorial_radius_m"]
    mu = meta["mu_m3_s2"]
    z = 0.0
    vz = 0.0
    m = initial_mass
    t = 0.0
    dt = 0.005
    max_t = 400.0
    apogee_m = 0.0
    apogee_t_s = 0.0
    max_speed = 0.0
    peak_thrust = max(f for _, f in curve_pts)
    raw_samples: list[dict[str, Any]] = []
    step_i = 0

    while t < max_t:
        f_th = thrust_at(t)
        rho_a = _atmo_density(meta, z)
        drag = 0.5 * rho_a * cd_aero * area * vz * abs(vz)
        r = req + max(0.0, z)
        g_local = mu / (r * r) if z > 10.0 else g0
        acc = (f_th - drag) / m - g_local
        phase = "boost" if t < burn_time else ("coast" if vz >= 0.0 else "descent")
        if step_i % 10 == 0:
            raw_samples.append(
                {
                    "t_s": round(t, 4),
                    "altitude_m": round(max(0.0, z), 4),
                    "downrange_m": 0.0,
                    "speed_m_s": round(abs(vz), 4),
                    "vertical_speed_m_s": round(vz, 4),
                    "mass_kg": round(m, 5),
                    "thrust_n": round(f_th, 4),
                    "drag_n": round(abs(drag), 4),
                    "twr": round(f_th / (m * g0), 4) if g0 > 0 else 0.0,
                    "stage_index": 0,
                    "stage_label": f"1단 C급 모형로켓 · {phase}",
                    "phase": phase,
                }
            )
        if t > burn_time and z <= 0.0 and vz <= 0.0 and acc < 0.0:
            break
        # RK4 step on (z, vz) with piecewise mass burn
        def _deriv(zz: float, vzz: float, tt: float, mm: float) -> tuple[float, float]:
            ft = thrust_at(tt)
            ra = _atmo_density(meta, zz)
            dr = 0.5 * ra * cd_aero * area * vzz * abs(vzz)
            rr = req + max(0.0, zz)
            gl = mu / (rr * rr) if zz > 10.0 else g0
            a = (ft - dr) / mm - gl
            if zz <= 0.0 and vzz <= 0.0 and a < 0.0:
                return (0.0, 0.0)
            return (vzz, a)

        k1z, k1v = _deriv(z, vz, t, m)
        dm_mid = (thrust_at(t + 0.5 * dt) / ve) * (0.5 * dt)
        m_mid = max(dry_mass, m - dm_mid)
        k2z, k2v = _deriv(z + 0.5 * dt * k1z, vz + 0.5 * dt * k1v, t + 0.5 * dt, m_mid)
        k3z, k3v = _deriv(z + 0.5 * dt * k2z, vz + 0.5 * dt * k2v, t + 0.5 * dt, m_mid)
        dm_full = (thrust_at(t + 0.5 * dt) / ve) * dt
        m_next = max(dry_mass, m - dm_full)
        k4z, k4v = _deriv(z + dt * k3z, vz + dt * k3v, t + dt, m_next)

        z += (dt / 6.0) * (k1z + 2.0 * k2z + 2.0 * k3z + k4z)
        vz += (dt / 6.0) * (k1v + 2.0 * k2v + 2.0 * k3v + k4v)
        m = m_next
        t += dt
        step_i += 1
        if z > apogee_m:
            apogee_m = z
            apogee_t_s = t
        max_speed = max(max_speed, abs(vz))
        if t > burn_time and z <= 0.0 and vz < 0.0:
            z = 0.0
            break

    raw_samples.append(
        {
            "t_s": round(t, 4),
            "altitude_m": 0.0,
            "downrange_m": 0.0,
            "speed_m_s": round(abs(vz), 4),
            "vertical_speed_m_s": round(vz, 4),
            "mass_kg": round(dry_mass, 5),
            "thrust_n": 0.0,
            "drag_n": 0.0,
            "twr": 0.0,
            "stage_index": 0,
            "stage_label": "1단 C급 모형로켓 · 착지",
            "phase": "touchdown",
        }
    )

    delta_v_ideal = ve * math.log(initial_mass / dry_mass)
    liftoff_twr = peak_thrust / (initial_mass * g0) if g0 > 0 else 0.0
    src = "kinetra_engine.space.cli RK4 model-rocket solver (SP-02 synthetic Class-C curve)"
    orbit = _orbital_elements_from_2d(req + apogee_m, 0.0, 0.0, meta, inclination_deg=0.0)

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "model-rocket",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": {
            "gravity_m_s2": _badged(meta["gravity_m_s2"], "m/s^2", meta["gravity_badge"], meta["gravity_source"]),
            "surface_density_kg_m3": _badged(
                meta["surface_density_kg_m3"], "kg/m^3", meta["surface_density_badge"], meta["surface_density_source"]
            ),
        },
        "summary": {
            "apogee_m": _badged(apogee_m, "m", Badge.SIM.value, src),
            "apogee_time_s": _badged(apogee_t_s, "s", Badge.SIM.value, src),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, src),
            "flight_time_s": _badged(t, "s", Badge.SIM.value, src),
            "burnout_time_s": _badged(burn_time, "s", Badge.DECLARED.value, "SP-02 synthetic_c_class curve"),
            "liftoff_mass_kg": _badged(initial_mass, "kg", Badge.DECLARED.value, "SP-05 model rocket template"),
            "final_mass_kg": _badged(dry_mass, "kg", Badge.DECLARED.value, "SP-05 model rocket template"),
            "peak_thrust_n": _badged(peak_thrust, "N", Badge.DECLARED.value, "SP-02 synthetic_c_class curve"),
            "liftoff_twr": _badged(liftoff_twr, "1", Badge.SIM.value, src),
            "delta_v_m_s": _badged(delta_v_ideal, "m/s", Badge.SIM.value, "Tsiolkovsky ideal delta-v"),
            "orbit_achieved": False,
            "stage_count": 1,
        },
        "stages": [
            {
                "id": "stage-1-c-class",
                "name": "C급 합성 추력곡선 모터 (선언 예시)",
                "ignition_s": 0.0,
                "burnout_s": burn_time,
                "separation_s": None,
                "dry_mass_kg": _badged(dry_mass, "kg", Badge.DECLARED.value, "SP-05 model rocket template"),
                "propellant_mass_kg": _badged(propellant_mass, "kg", Badge.DECLARED.value, "SP-02 synthetic_c_class curve"),
                "peak_thrust_n": _badged(peak_thrust, "N", Badge.DECLARED.value, "SP-02 synthetic_c_class curve"),
                "ignition_twr": _badged(liftoff_twr, "1", Badge.SIM.value, src),
            }
        ],
        "orbit": orbit,
        "telemetry": _downsample_samples(raw_samples, max_points=120),
        "approximation_labels": list(SPACE_APPROXIMATION_LABELS[:3]),
        "out_of_model": list(SPACE_OUT_OF_MODEL),
    }


def _simulate_two_stage_launcher_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
) -> dict[str, Any]:
    """Run a 2-stage educational orbital launcher with planar gravity-turn RK4 ascent."""
    meta = _planet_meta(planet_id, bodies_dir=bodies_dir)
    earth_body = load_body("earth", directory=bodies_dir)
    g_std = float(earth_body.gravity.value)  # Standard Isp reference gravity from data/bodies/earth.json
    g0 = meta["gravity_m_s2"]
    mu = meta["mu_m3_s2"]
    req = meta["equatorial_radius_m"]

    # Educational small-sat 2-stage orbital launcher (declared design parameters; ~9.3 km/s ideal delta-v)
    payload_mass = 250.0  # kg
    s1_dry = 2_600.0
    s1_prop = 24_000.0
    s1_isp = 295.0  # s
    s1_thrust = 440_000.0  # N
    s1_ve = s1_isp * g_std
    s1_mdot = s1_thrust / s1_ve
    s1_burn = s1_prop / s1_mdot
    sep_delay = 3.0

    s2_dry = 720.0
    s2_prop = 6_200.0
    s2_isp = 335.0  # s
    s2_thrust = 72_000.0  # N
    s2_ve = s2_isp * g_std
    s2_mdot = s2_thrust / s2_ve
    s2_burn = s2_prop / s2_mdot

    s2_ign = s1_burn + sep_delay
    s2_bo = s2_ign + s2_burn

    cd_aero = 0.30
    area = 2.4  # m^2 (~1.75 m fairing diameter)

    m_liftoff = s1_dry + s1_prop + s2_dry + s2_prop + payload_mass
    m_s1_bo = s1_dry + s2_dry + s2_prop + payload_mass
    m_s2_ign = s2_dry + s2_prop + payload_mass
    m_final = s2_dry + payload_mass

    dv1 = s1_ve * math.log(m_liftoff / m_s1_bo)
    dv2 = s2_ve * math.log(m_s2_ign / m_final)
    dv_total = dv1 + dv2

    # 2D polar orbital ascent: state (r, theta, vr, vt)
    r = req
    theta = 0.0
    vr = 0.0
    vt = 0.0
    t = 0.0
    dt = 0.5
    max_t = s2_bo + 120.0

    # Open-loop pitch program (educational gravity-turn schedule, NOT closed-loop guidance)
    def pitch_from_horizontal(t_s: float, alt_m: float) -> float:
        if t_s < 12.0:
            return math.radians(88.0)
        if t_s < s1_burn:
            frac = min(1.0, (t_s - 12.0) / max(1.0, s1_burn - 12.0))
            return math.radians(88.0 - 60.0 * (frac**0.85))
        if t_s < s2_ign:
            return math.radians(22.0)
        frac2 = min(1.0, (t_s - s2_ign) / max(1.0, s2_burn))
        # Level out near horizontal for orbital insertion
        if alt_m > 140_000.0:
            return math.radians(max(0.0, 14.0 * (1.0 - frac2)))
        return math.radians(max(2.0, 22.0 * (1.0 - 0.9 * frac2)))

    def stage_state(t_s: float) -> tuple[int, str, str, float, float]:
        """Return (stage_idx, stage_label, phase, thrust_n, mass_kg)."""
        if t_s < s1_burn:
            m = m_liftoff - s1_mdot * t_s
            return (0, "1단 부스터 연소", "stage1_boost", s1_thrust, m)
        if t_s < s2_ign:
            return (0, "1단 분리 대기", "stage_separation", 0.0, m_s1_bo)
        if t_s <= s2_bo:
            m = max(m_final, m_s2_ign - s2_mdot * (t_s - s2_ign))
            return (1, "2단 상단 궤도 투입", "stage2_boost", s2_thrust, m)
        return (1, "궤도 관성 비행", "orbital_coast", 0.0, m_final)

    apogee_m = 0.0
    apogee_t_s = 0.0
    max_speed = 0.0
    raw_samples: list[dict[str, Any]] = []
    step_i = 0

    def _deriv(rr: float, vrr: float, vtt: float, tt: float) -> tuple[float, float, float, float]:
        _idx, _lbl, _ph, f_th, mm = stage_state(tt)
        alt = max(0.0, rr - req)
        rho_a = _atmo_density(meta, alt)
        spd = math.hypot(vrr, vtt)
        drag = 0.5 * rho_a * cd_aero * area * spd * spd
        dr_r = -drag * (vrr / spd) if spd > 1e-6 else 0.0
        dr_t = -drag * (vtt / spd) if spd > 1e-6 else 0.0
        pitch = pitch_from_horizontal(tt, alt)
        fr = f_th * math.sin(pitch) + dr_r
        ft = f_th * math.cos(pitch) + dr_t
        ar = (fr / mm) - (mu / (rr * rr)) + (vtt * vtt) / rr
        at = (ft / mm) - (vrr * vtt) / rr
        dtheta = vtt / rr
        if rr <= req and vrr <= 0.0 and ar < 0.0:
            return (0.0, 0.0, 0.0, 0.0)
        return (vrr, dtheta, ar, at)

    while t <= max_t:
        idx, lbl, phase, f_th, mm = stage_state(t)
        alt = max(0.0, r - req)
        spd = math.hypot(vr, vt)
        rho_a = _atmo_density(meta, alt)
        drag = 0.5 * rho_a * cd_aero * area * spd * spd
        if step_i % 6 == 0 or abs(t - s1_burn) < dt or abs(t - s2_ign) < dt or abs(t - s2_bo) < dt:
            raw_samples.append(
                {
                    "t_s": round(t, 2),
                    "altitude_m": round(alt, 2),
                    "downrange_m": round(theta * req, 2),
                    "speed_m_s": round(spd, 3),
                    "vertical_speed_m_s": round(vr, 3),
                    "mass_kg": round(mm, 2),
                    "thrust_n": round(f_th, 2),
                    "drag_n": round(drag, 2),
                    "twr": round(f_th / (mm * g0), 4) if g0 > 0 else 0.0,
                    "stage_index": idx,
                    "stage_label": lbl,
                    "phase": phase,
                }
            )
        if alt > apogee_m:
            apogee_m = alt
            apogee_t_s = t
        max_speed = max(max_speed, spd)

        k1 = _deriv(r, vr, vt, t)
        k2 = _deriv(r + 0.5 * dt * k1[0], vr + 0.5 * dt * k1[2], vt + 0.5 * dt * k1[3], t + 0.5 * dt)
        k3 = _deriv(r + 0.5 * dt * k2[0], vr + 0.5 * dt * k2[2], vt + 0.5 * dt * k2[3], t + 0.5 * dt)
        k4 = _deriv(r + dt * k3[0], vr + dt * k3[2], vt + dt * k3[3], t + dt)

        r += (dt / 6.0) * (k1[0] + 2.0 * k2[0] + 2.0 * k3[0] + k4[0])
        theta += (dt / 6.0) * (k1[1] + 2.0 * k2[1] + 2.0 * k3[1] + k4[1])
        vr += (dt / 6.0) * (k1[2] + 2.0 * k2[2] + 2.0 * k3[2] + k4[2])
        vt += (dt / 6.0) * (k1[3] + 2.0 * k2[3] + 2.0 * k3[3] + k4[3])
        t += dt
        step_i += 1
        if r < req and t > 10.0:
            r = req
            break

    orbit = _orbital_elements_from_2d(r, vr, vt, meta, inclination_deg=28.5, raan_deg=15.0)
    apogee_final = max(apogee_m, float(orbit["apoapsis_altitude_m"]["value"]))
    src = "kinetra_engine.space.cli RK4 2-stage orbital ascent solver (SP-01/SP-02 compatible)"
    s1_twr = s1_thrust / (m_liftoff * g0) if g0 > 0 else 0.0
    s2_twr = s2_thrust / (m_s2_ign * g0) if g0 > 0 else 0.0

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "two-stage-launcher",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": {
            "gravity_m_s2": _badged(meta["gravity_m_s2"], "m/s^2", meta["gravity_badge"], meta["gravity_source"]),
            "surface_density_kg_m3": _badged(
                meta["surface_density_kg_m3"], "kg/m^3", meta["surface_density_badge"], meta["surface_density_source"]
            ),
        },
        "summary": {
            "apogee_m": _badged(apogee_final, "m", Badge.SIM.value, src),
            "apogee_time_s": _badged(apogee_t_s, "s", Badge.SIM.value, src),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, src),
            "flight_time_s": _badged(t, "s", Badge.SIM.value, src),
            "burnout_time_s": _badged(s2_bo, "s", Badge.SIM.value, src),
            "liftoff_mass_kg": _badged(m_liftoff, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
            "final_mass_kg": _badged(m_final, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
            "peak_thrust_n": _badged(s1_thrust, "N", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
            "liftoff_twr": _badged(s1_twr, "1", Badge.SIM.value, src),
            "delta_v_m_s": _badged(dv_total, "m/s", Badge.SIM.value, "Tsiolkovsky 2-stage ideal delta-v"),
            "orbit_achieved": bool(orbit["orbit_achieved"]),
            "stage_count": 2,
        },
        "stages": [
            {
                "id": "stage-1-booster",
                "name": "1단 부스터",
                "ignition_s": 0.0,
                "burnout_s": round(s1_burn, 2),
                "separation_s": round(s2_ign, 2),
                "dry_mass_kg": _badged(s1_dry, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "propellant_mass_kg": _badged(s1_prop, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "peak_thrust_n": _badged(s1_thrust, "N", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "ignition_twr": _badged(s1_twr, "1", Badge.SIM.value, src),
            },
            {
                "id": "stage-2-upper",
                "name": "2단 궤도 투입단",
                "ignition_s": round(s2_ign, 2),
                "burnout_s": round(s2_bo, 2),
                "separation_s": None,
                "dry_mass_kg": _badged(s2_dry + payload_mass, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "propellant_mass_kg": _badged(s2_prop, "kg", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "peak_thrust_n": _badged(s2_thrust, "N", Badge.DECLARED.value, "SP-05 2-stage launcher template"),
                "ignition_twr": _badged(s2_twr, "1", Badge.SIM.value, src),
            },
        ],
        "orbit": orbit,
        "telemetry": _downsample_samples(raw_samples, max_points=120),
        "approximation_labels": list(SPACE_APPROXIMATION_LABELS[:3]),
        "out_of_model": list(SPACE_OUT_OF_MODEL),
    }


def run_launch(
    template_id: str,
    *,
    planet: str = "earth",
    name: str | None = None,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> dict[str, Any]:
    """Run one deterministic space launch simulation and return a JSON-serializable payload."""
    if template_id not in TEMPLATE_IDS:
        raise ValueError(f"unknown template {template_id!r}; expected one of {TEMPLATE_IDS}")
    if planet not in BODY_IDS:
        raise ValueError(f"unknown planet {planet!r}; expected one of {BODY_IDS}")
    default_names = {
        "water-rocket": "교실용 2L 물로켓",
        "model-rocket": "C급 모형로켓",
        "two-stage-launcher": "소형 2단 궤도 발사체",
    }
    label = validate_space_name(name or default_names[template_id], field="name")
    if template_id == "water-rocket":
        return _simulate_water_rocket_bridge(planet, label, bodies_dir=bodies_dir, liquids_dir=liquids_dir)
    if template_id == "model-rocket":
        return _simulate_model_rocket_bridge(planet, label, bodies_dir=bodies_dir)
    return _simulate_two_stage_launcher_bridge(planet, label, bodies_dir=bodies_dir)


def run_compare(
    template_id: str,
    *,
    name: str | None = None,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> dict[str, Any]:
    """Run the identical vehicle assembly across Earth, Mars, and Moon (SC-07)."""
    if template_id not in TEMPLATE_IDS:
        raise ValueError(f"unknown template {template_id!r}; expected one of {TEMPLATE_IDS}")
    if name is not None:
        validate_space_name(name, field="name")
    results = {
        p: run_launch(
            template_id,
            planet=p,
            name=name,
            bodies_dir=bodies_dir,
            liquids_dir=liquids_dir,
        )
        for p in BODY_IDS
    }
    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": template_id,
        "vehicle_name": results["earth"]["vehicle_name"],
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "no_auto_adapt_notice": (
            "행성별 설계 자동 조정 없음: 지구·화성·달 모두 동일한 로켓 조립물과 추진 설정을 그대로 실행합니다."
        ),
        "planets": results,
    }


def compute_orbit_snapshot(
    *,
    planet: str = "earth",
    altitude_m: float = 400_000.0,
    eccentricity: float = 0.0,
    inclination_deg: float = 51.6,
    raan_deg: float = 0.0,
    name: str | None = None,
    bodies_dir: Path | None = None,
) -> dict[str, Any]:
    """Return badged orbital elements and circular/elliptical ground-track samples for the Orbit View."""
    if name is not None:
        validate_space_name(name, field="name")
    if not (math.isfinite(altitude_m) and altitude_m > 0.0):
        raise ValueError(f"altitude_m must be finite and > 0, got {altitude_m}")
    if not (math.isfinite(eccentricity) and 0.0 <= eccentricity < 0.95):
        raise ValueError(f"eccentricity must be in [0, 0.95), got {eccentricity}")
    meta = _planet_meta(planet, bodies_dir=bodies_dir)
    req = meta["equatorial_radius_m"]
    mu = meta["mu_m3_s2"]
    r_peri = req + altitude_m
    a = r_peri / (1.0 - eccentricity)
    v_peri = math.sqrt(mu * (2.0 / r_peri - 1.0 / a))
    orbit = _orbital_elements_from_2d(r_peri, 0.0, v_peri, meta, inclination_deg=inclination_deg, raan_deg=raan_deg)
    return {
        "schema_version": SCHEMA_VERSION,
        "planet": planet,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "orbit": orbit,
        "approximation_labels": list(SPACE_APPROXIMATION_LABELS[:3]),
        "out_of_model": list(SPACE_OUT_OF_MODEL),
    }


def _build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="python -m kinetra_engine.space.cli",
        description="Kinetra Space Studio JSON bridge CLI (SP-05)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_launch = sub.add_parser("launch", help="Simulate one rocket template on one planet and print JSON")
    p_launch.add_argument("--template", choices=TEMPLATE_IDS, required=True)
    p_launch.add_argument("--planet", choices=BODY_IDS, default="earth")
    p_launch.add_argument("--name", default=None)

    p_compare = sub.add_parser("compare", help="Compare one rocket template across Earth, Mars, and Moon")
    p_compare.add_argument("--template", choices=TEMPLATE_IDS, required=True)
    p_compare.add_argument("--name", default=None)

    p_orbit = sub.add_parser("orbit", help="Compute orbital elements snapshot for Orbit View")
    p_orbit.add_argument("--planet", choices=BODY_IDS, default="earth")
    p_orbit.add_argument("--altitude-m", type=float, default=400_000.0)
    p_orbit.add_argument("--eccentricity", type=float, default=0.0)
    p_orbit.add_argument("--inclination-deg", type=float, default=51.6)
    p_orbit.add_argument("--raan-deg", type=float, default=0.0)
    p_orbit.add_argument("--name", default=None)
    return parser


def main(argv: list[str] | None = None) -> int:
    parser = _build_parser()
    args = parser.parse_args(argv)
    try:
        if args.command == "launch":
            payload = run_launch(args.template, planet=args.planet, name=args.name)
        elif args.command == "compare":
            payload = run_compare(args.template, name=args.name)
        else:
            payload = compute_orbit_snapshot(
                planet=args.planet,
                altitude_m=args.altitude_m,
                eccentricity=args.eccentricity,
                inclination_deg=args.inclination_deg,
                raan_deg=args.raan_deg,
                name=args.name,
            )
    except SpaceSafetyRejectionError as exc:
        err = {
            "ok": False,
            "error_code": exc.code,
            "field": exc.field,
            "message": str(exc),
        }
        print(json.dumps(err, ensure_ascii=False), file=sys.stderr)
        return 2
    except ValueError as exc:
        err = {"ok": False, "error_code": "invalid_input", "message": str(exc)}
        print(json.dumps(err, ensure_ascii=False), file=sys.stderr)
        return 1

    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0


__all__ = [
    "EVIDENCE_LABEL",
    "EVIDENCE_LEVEL",
    "SCHEMA_VERSION",
    "SPACE_APPROXIMATION_LABELS",
    "SPACE_OUT_OF_MODEL",
    "TEMPLATE_IDS",
    "SpaceSafetyRejectionError",
    "TemplateId",
    "compute_orbit_snapshot",
    "main",
    "run_compare",
    "run_launch",
    "validate_space_name",
]


if __name__ == "__main__":
    raise SystemExit(main())
