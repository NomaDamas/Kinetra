"""CLI and JSON bridge for Kinetra Space Studio panel (SP-05, issue #807).

Provides a deterministic JSON-in / JSON-out bridge between the `@kinetra/studio`
Space UI (`apps/studio/src/space/`) and the authoritative educational spaceflight
engine modules on main:
- `kinetra_engine.space.dynamics` (SP-01): `PlanetModel.from_body`, `State`,
  `DragConfig`, `accel`, `rk4_step`, `atmosphere_density`, `drag_force`,
  `specific_mechanical_energy`, `specific_angular_momentum`,
  `j2_nodal_regression_rate`, `reject_weapon_name`.
- `kinetra_engine.space.vehicle` (SP-02): `Stage`, `Vehicle`,
  `load_preset_thrust_curve`, `delta_v_tsiolkovsky`, `twr_report`.
- `kinetra_engine.space.water_rocket` (SP-03): `WaterRocketConfig`,
  `simulate_water_rocket`, `validate_water_rocket_safety_label`.

Commands:
    python -m kinetra_engine.space.cli launch --template <id> [--planet earth|mars|moon] [--name <label>]
    python -m kinetra_engine.space.cli compare --template <id> [--name <label>]
    python -m kinetra_engine.space.cli orbit --planet <id> --altitude-m <m> [--inclination-deg <deg>] [--eccentricity <e>]

Design & honesty invariants:
- Educational & civilian spaceflight / water-rocket physics ONLY.
- Zero fallback physics and zero hardcoded gravity/liquid-density literals:
  all simulation goes directly through SP-01, SP-02, and SP-03.
- Every numeric output carries a V5 provenance badge (`sim`, `cite`, `default`,
  `declared`, `estimate`), SI unit, and source note, plus explicit approximation
  labels and out-of-model disclosures (`is_verdict: false`, L1 single-run preview).
- Weapon-named inputs and combat/missile/guidance/propellant-chemistry terms are
  rejected via SP-01/SP-02/SP-03 CB-03 guards (`reject_weapon_name`,
  `check_non_weapon_text`, `validate_water_rocket_safety_label`).
  Zero code is imported from or shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import argparse
import json
import math
import sys
from pathlib import Path
from typing import Any, Literal

from kinetra_core import BODY_IDS, Badge, Quantity, Source, Unit

from .dynamics import (
    SPACE_DYNAMICS_APPROXIMATION_LABELS,
    SPACE_DYNAMICS_OUT_OF_MODEL,
    DragConfig,
    PlanetModel,
    State,
    Vec3,
    WeaponNameRejectedError,
    accel,
    atmosphere_density,
    drag_force,
    j2_nodal_regression_rate,
    reject_weapon_name,
    rk4_step,
    specific_angular_momentum,
    specific_mechanical_energy,
)
from .vehicle import (
    VEHICLE_ASSUMPTIONS,
    VEHICLE_OUT_OF_SCOPE,
    SpaceSafetyLineError,
    Stage,
    Vehicle,
    check_non_weapon_text,
    delta_v_tsiolkovsky,
    load_preset_thrust_curve,
)
from .water_rocket import (
    WaterRocketConfig,
    WaterRocketSafetyError,
    simulate_water_rocket,
    validate_water_rocket_safety_label,
)

SCHEMA_VERSION = "kinetra-space-cli/1"
EVIDENCE_LEVEL = "L1"
EVIDENCE_LABEL = "1회 실행. 판정이 아닙니다"

TemplateId = Literal["water-rocket", "model-rocket", "two-stage-launcher"]
TEMPLATE_IDS: tuple[TemplateId, ...] = (
    "water-rocket",
    "model-rocket",
    "two-stage-launcher",
)

SPACE_APPROXIMATION_LABELS: tuple[str, ...] = SPACE_DYNAMICS_APPROXIMATION_LABELS
SPACE_OUT_OF_MODEL: tuple[str, ...] = SPACE_DYNAMICS_OUT_OF_MODEL

_DECLARED_TEMPLATE_SRC = Source(ref="SP-05 educational space template (declared parameters)")


class SpaceSafetyRejectionError(ValueError):
    """Raised when any space CLI input violates the CB-03 non-weapon safety line."""

    def __init__(self, message: str, *, field: str, code: str = "weapon_name_rejected") -> None:
        super().__init__(message)
        self.field = field
        self.code = code


def validate_space_name(text: str | None, *, field: str = "name") -> str:
    """Reject real weapon designations and forbidden combat/missile/chemistry terms via SP-01/02/03 CB-03 guards."""
    if text is None:
        return ""
    cleaned = text.strip()
    if not cleaned:
        return ""
    try:
        reject_weapon_name(cleaned, field=field)
        check_non_weapon_text(cleaned, location=f"space.cli:{field}")
        validate_water_rocket_safety_label(cleaned)
    except (WeaponNameRejectedError, SpaceSafetyLineError, WaterRocketSafetyError) as exc:
        raise SpaceSafetyRejectionError(
            str(exc),
            field=field,
            code="weapon_name_rejected",
        ) from exc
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


def _badged_from_quantity(q: Quantity) -> dict[str, Any]:
    return _badged(
        float(q.value),
        q.unit.value,
        q.badge.value,
        q.source.ref,
        url=q.source.url,
    )


def _declared_qty(value: float, unit: Unit) -> Quantity:
    return Quantity(value=value, unit=unit, badge=Badge.DECLARED, source=_DECLARED_TEMPLATE_SRC)


def _downsample_samples(samples: list[dict[str, Any]], max_points: int = 120) -> list[dict[str, Any]]:
    if len(samples) <= max_points:
        return samples
    step = (len(samples) - 1) / (max_points - 1)
    indices = sorted({round(i * step) for i in range(max_points - 1)} | {len(samples) - 1})
    return [samples[i] for i in indices]


def _planet_constants_payload(planet: PlanetModel) -> dict[str, Any]:
    return {
        "gravity_m_s2": _badged_from_quantity(planet.body.gravity),
        "surface_density_kg_m3": _badged(
            planet.surface_density_kg_m3,
            "kg/m^3",
            planet.surface_density_badge.value,
            planet.body.atmosphere_density.source.ref,
            url=planet.body.atmosphere_density.source.url,
        ),
    }


def _orbital_elements_from_state(
    state: State,
    planet: PlanetModel,
    *,
    inclination_deg: float,
    raan_deg: float = 0.0,
) -> dict[str, Any]:
    """Compute classical orbital elements directly via SP-01 `dynamics` diagnostics."""
    mu = planet.mu
    req = planet.equatorial_radius_m
    r_mag = math.sqrt(state.r[0] ** 2 + state.r[1] ** 2 + state.r[2] ** 2)
    eps_bv = specific_mechanical_energy(state, planet, include_j2=False)
    eps = eps_bv.value
    hx, hy, hz = specific_angular_momentum(state)
    h_mag = math.sqrt(hx * hx + hy * hy + hz * hz)

    if abs(eps) < 1e-6:
        semi_major_axis_m = float("inf")
        eccentricity = 1.0
    else:
        semi_major_axis_m = -mu / (2.0 * eps)
        ecc_sq = max(0.0, 1.0 + (2.0 * eps * h_mag * h_mag) / (mu * mu))
        eccentricity = math.sqrt(ecc_sq)

    if eps < 0.0 and math.isfinite(semi_major_axis_m):
        apoapsis_r = semi_major_axis_m * (1.0 + eccentricity)
        periapsis_r = semi_major_axis_m * (1.0 - eccentricity)
        period_s = 2.0 * math.pi * math.sqrt((semi_major_axis_m**3) / mu)
        if eccentricity < 1.0 and periapsis_r > 0.0:
            nodal_rate = j2_nodal_regression_rate(
                planet,
                semi_major_axis_m,
                eccentricity,
                math.radians(inclination_deg),
            )
            nodal_deg_per_day = math.degrees(nodal_rate.value) * 86_400.0
            nodal_src = nodal_rate.source
        else:
            nodal_deg_per_day = 0.0
            nodal_src = f"space.dynamics ({planet.body_id})"
    else:
        apoapsis_r = r_mag
        periapsis_r = r_mag
        period_s = 0.0
        nodal_deg_per_day = 0.0
        nodal_src = f"space.dynamics ({planet.body_id})"

    apoapsis_alt_m = max(0.0, apoapsis_r - req)
    periapsis_alt_m = periapsis_r - req
    min_orbit_alt_m = 120_000.0 if planet.body_id == "earth" else 50_000.0 if planet.body_id == "mars" else 15_000.0
    orbit_achieved = bool(eps < 0.0 and periapsis_alt_m >= min_orbit_alt_m)
    escape_trajectory = bool(eps >= 0.0)

    badges = planet.parameter_badges()
    req_bv = badges["equatorial_radius"]
    src = f"kinetra_engine.space.dynamics orbital elements ({planet.body_id}, two-body + J2)"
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
        "specific_energy_j_kg": _badged(eps, eps_bv.unit, eps_bv.badge.value, eps_bv.source),
        "j2_nodal_precession_deg_day": _badged(nodal_deg_per_day, "deg/day", Badge.SIM.value, nodal_src),
        "planet_radius_m": _badged(req_bv.value, req_bv.unit, req_bv.badge.value, req_bv.source),
    }


def _simulate_water_rocket_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> dict[str, Any]:
    """Run SP-03 `simulate_water_rocket` directly (no fallback solver)."""
    planet = PlanetModel.from_body(planet_id, directory=bodies_dir)
    g0 = planet.surface_gravity_m_s2

    # Classroom 2 L PET bottle water rocket configuration (declared educational baseline)
    dry_mass = 0.125  # kg (bottle + POM fins + nose cone)
    cfg = WaterRocketConfig(
        bottle_volume_m3=0.002,
        water_volume_m3=0.0007,
        gauge_pressure_pa=400_000.0,
        nozzle_diameter_m=0.022,
        nozzle_cd=0.82,
        dry_mass_kg=dry_mass,
        drag_coefficient=0.45,
        frontal_area_m2=0.0095,
        planet_id=planet_id,
        liquid_id="freshwater",
        label=label,
    )
    res = simulate_water_rocket(cfg, history_stride=10)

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
    max_speed = max((s["speed_m_s"] for s in raw_samples), default=0.0)
    peak_thrust = float(res.peak_thrust_n.value)
    initial_mass = float(res.energy_balance.initial_total_mass_kg.value)
    final_mass = float(res.energy_balance.final_mass_kg.value)
    liftoff_twr = peak_thrust / (initial_mass * g0) if initial_mass > 0.0 and g0 > 0.0 else 0.0
    engine_source = "kinetra_engine.space.water_rocket.simulate_water_rocket (SP-03)"

    apogee_state = State(
        r=(planet.equatorial_radius_m + apogee_m, 0.0, 0.0),
        v=(0.0, 0.0, 0.0),
        m=final_mass,
        t=float(res.apogee_time_s.value),
    )
    orbit = _orbital_elements_from_state(apogee_state, planet, inclination_deg=0.0)

    out_of_model = [f"{title}: {detail}" for title, detail in res.disclosure.out_of_model_items]
    approx_labels = list(res.disclosure.approximation_labels)
    if res.disclosure.non_natural_liquid_notice:
        approx_labels.append(res.disclosure.non_natural_liquid_notice)

    planet_constants = _planet_constants_payload(planet)
    planet_constants["liquid_density_kg_m3"] = _badged_from_quantity(res.liquid_density_kg_m3)

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "water-rocket",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": planet_constants,
        "summary": {
            "apogee_m": _badged_from_quantity(res.apogee_m),
            "apogee_time_s": _badged_from_quantity(res.apogee_time_s),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, engine_source),
            "flight_time_s": _badged_from_quantity(res.flight_time_s),
            "burnout_time_s": _badged_from_quantity(res.burnout_time_s),
            "liftoff_mass_kg": _badged_from_quantity(res.energy_balance.initial_total_mass_kg),
            "final_mass_kg": _badged_from_quantity(res.energy_balance.final_mass_kg),
            "peak_thrust_n": _badged_from_quantity(res.peak_thrust_n),
            "liftoff_twr": _badged(liftoff_twr, "1", Badge.SIM.value, engine_source),
            "delta_v_m_s": _badged_from_quantity(res.burnout_velocity_m_s),
            "orbit_achieved": False,
            "stage_count": 1,
        },
        "stages": [
            {
                "id": "bottle-stage",
                "name": "2L PET 병 물로켓",
                "ignition_s": 0.0,
                "burnout_s": round(float(res.burnout_time_s.value), 4),
                "separation_s": None,
                "dry_mass_kg": _badged(dry_mass, "kg", Badge.DECLARED.value, "SP-05 water rocket template"),
                "propellant_mass_kg": _badged(initial_mass - dry_mass, "kg", Badge.SIM.value, engine_source),
                "peak_thrust_n": _badged_from_quantity(res.peak_thrust_n),
                "ignition_twr": _badged(liftoff_twr, "1", Badge.SIM.value, engine_source),
            }
        ],
        "orbit": orbit,
        "telemetry": samples,
        "approximation_labels": approx_labels,
        "out_of_model_heading": res.disclosure.out_of_model_heading,
        "out_of_model": out_of_model,
    }


def _simulate_model_rocket_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
) -> dict[str, Any]:
    """Run SP-02 `Vehicle` (Class-C preset curve) integrated by SP-01 `dynamics.rk4_step` + `dynamics.accel`."""
    planet = PlanetModel.from_body(planet_id, directory=bodies_dir)
    g0 = planet.surface_gravity_m_s2
    req = planet.equatorial_radius_m

    curve = load_preset_thrust_curve("synthetic_c_class")
    propellant_mass = curve.propellant_mass_kg or 0.0124
    dry_mass = 0.068  # kg (airframe + motor casing + fins + nose cone)

    stage = Stage(
        id="stage-1-c-class",
        name="C급 합성 추력곡선 모터 (선언 예시)",
        dry_mass=_declared_qty(dry_mass, Unit.KG),
        propellant_mass=_declared_qty(propellant_mass, Unit.KG),
        thrust_curve=curve,
        bodies_directory=bodies_dir,
    )
    vehicle = Vehicle(
        id="model-rocket-c",
        name=label,
        stages=(stage,),
        bodies_directory=bodies_dir,
    )
    sched = vehicle.stage_schedules()[0]
    twr_rep = vehicle.twr_report(planet_id, bodies_directory=bodies_dir)
    dv_rep = delta_v_tsiolkovsky(vehicle)

    drag_cfg = DragConfig(cd=0.55, area_m2=0.00071, corotate_atmosphere=False)
    v_force_fn = vehicle.force_fn(direction=(1.0, 0.0, 0.0))

    def _accel_fn(s: State) -> Vec3:
        m_now = vehicle.mass_at(s.t).value
        s_mass = State(r=s.r, v=s.v, m=m_now, t=s.t)
        ax, ay, az = accel(s_mass, planet, v_force_fn, include_j2=True, drag=drag_cfg)
        if s.r[0] <= req and s.v[0] <= 0.0 and ax < 0.0:
            return (0.0, 0.0, 0.0)
        return (ax, ay, az)

    state = State(r=(req, 0.0, 0.0), v=(0.0, 0.0, 0.0), m=vehicle.mass_at(0.0).value, t=0.0)
    dt = 0.01
    max_t = 400.0
    apogee_m = 0.0
    apogee_t_s = 0.0
    max_speed = 0.0
    raw_samples: list[dict[str, Any]] = []
    step_i = 0

    while state.t < max_t:
        alt = max(0.0, state.r[0] - req)
        vz = state.v[0]
        spd = abs(vz)
        m_now = vehicle.mass_at(state.t).value
        f_th = vehicle.thrust_at(state.t).value
        rho_a = atmosphere_density(planet, alt)
        df = drag_force(state.v, rho_a, drag_cfg.cd, drag_cfg.area_m2)
        drag_mag = math.sqrt(df[0] ** 2 + df[1] ** 2 + df[2] ** 2)
        phase = "boost" if state.t < sched.burnout_s else ("coast" if vz >= 0.0 else "descent")

        if step_i % 5 == 0:
            raw_samples.append(
                {
                    "t_s": round(state.t, 4),
                    "altitude_m": round(alt, 4),
                    "downrange_m": 0.0,
                    "speed_m_s": round(spd, 4),
                    "vertical_speed_m_s": round(vz, 4),
                    "mass_kg": round(m_now, 5),
                    "thrust_n": round(f_th, 4),
                    "drag_n": round(drag_mag, 4),
                    "twr": round(f_th / (m_now * g0), 4) if m_now > 0.0 and g0 > 0.0 else 0.0,
                    "stage_index": 0,
                    "stage_label": f"1단 C급 모형로켓 · {phase}",
                    "phase": phase,
                }
            )

        if alt > apogee_m:
            apogee_m = alt
            apogee_t_s = state.t
        max_speed = max(max_speed, spd)

        nxt = rk4_step(state, dt, _accel_fn)
        m_next = vehicle.mass_at(nxt.t).value
        if nxt.r[0] <= req and nxt.t > sched.burnout_s and nxt.v[0] < 0.0:
            state = State(r=(req, 0.0, 0.0), v=nxt.v, m=m_next, t=nxt.t)
            break
        state = State(r=(max(req, nxt.r[0]), 0.0, 0.0), v=nxt.v, m=m_next, t=nxt.t)
        step_i += 1

    raw_samples.append(
        {
            "t_s": round(state.t, 4),
            "altitude_m": 0.0,
            "downrange_m": 0.0,
            "speed_m_s": round(abs(state.v[0]), 4),
            "vertical_speed_m_s": round(state.v[0], 4),
            "mass_kg": round(vehicle.mass_at(state.t).value, 5),
            "thrust_n": 0.0,
            "drag_n": 0.0,
            "twr": 0.0,
            "stage_index": 0,
            "stage_label": "1단 C급 모형로켓 · 착지",
            "phase": "touchdown",
        }
    )

    apogee_state = State(r=(req + apogee_m, 0.0, 0.0), v=(0.0, 0.0, 0.0), m=dry_mass, t=apogee_t_s)
    orbit = _orbital_elements_from_state(apogee_state, planet, inclination_deg=0.0)
    src = "kinetra_engine.space.{dynamics,vehicle} RK4 model-rocket solver (SP-01/SP-02)"
    stage_twr = twr_rep.stage_ignition_twrs[0][1]

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "model-rocket",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": _planet_constants_payload(planet),
        "summary": {
            "apogee_m": _badged(apogee_m, "m", Badge.SIM.value, src),
            "apogee_time_s": _badged(apogee_t_s, "s", Badge.SIM.value, src),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, src),
            "flight_time_s": _badged(state.t, "s", Badge.SIM.value, src),
            "burnout_time_s": _badged(sched.burnout_s, "s", curve.badge.value, curve.source.ref),
            "liftoff_mass_kg": _badged(
                vehicle.mass_at(0.0).value, "kg", vehicle.mass_at(0.0).badge.value, vehicle.mass_at(0.0).source.ref
            ),
            "final_mass_kg": _badged(dry_mass, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
            "peak_thrust_n": _badged(stage.peak_thrust_n, "N", curve.badge.value, curve.source.ref),
            "liftoff_twr": _badged(
                twr_rep.liftoff_twr.value, "1", twr_rep.liftoff_twr.badge.value, twr_rep.liftoff_twr.source.ref
            ),
            "delta_v_m_s": _badged(
                dv_rep.total_delta_v.value, "m/s", dv_rep.total_delta_v.badge.value, dv_rep.total_delta_v.source.ref
            ),
            "orbit_achieved": False,
            "stage_count": 1,
        },
        "stages": [
            {
                "id": stage.id,
                "name": stage.name,
                "ignition_s": sched.ignition_s,
                "burnout_s": sched.burnout_s,
                "separation_s": sched.separation_s,
                "dry_mass_kg": _badged(stage.dry_mass_kg, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "propellant_mass_kg": _badged(stage.propellant_mass_kg, "kg", curve.badge.value, curve.source.ref),
                "peak_thrust_n": _badged(stage.peak_thrust_n, "N", curve.badge.value, curve.source.ref),
                "ignition_twr": _badged(stage_twr.value, "1", stage_twr.badge.value, stage_twr.source.ref),
            }
        ],
        "orbit": orbit,
        "telemetry": _downsample_samples(raw_samples, max_points=120),
        "approximation_labels": [*SPACE_DYNAMICS_APPROXIMATION_LABELS, *VEHICLE_ASSUMPTIONS[:2]],
        "out_of_model": [*SPACE_DYNAMICS_OUT_OF_MODEL, *VEHICLE_OUT_OF_SCOPE],
    }


def _simulate_two_stage_launcher_bridge(
    planet_id: str,
    label: str,
    *,
    bodies_dir: Path | None = None,
) -> dict[str, Any]:
    """Run SP-02 2-stage `Vehicle` integrated by SP-01 3D `dynamics.rk4_step` + `dynamics.accel`."""
    planet = PlanetModel.from_body(planet_id, directory=bodies_dir)
    g0 = planet.surface_gravity_m_s2
    req = planet.equatorial_radius_m

    stage1 = Stage(
        id="stage-1-booster",
        name="1단 부스터",
        dry_mass=_declared_qty(2_600.0, Unit.KG),
        propellant_mass=_declared_qty(24_000.0, Unit.KG),
        isp_s=_declared_qty(295.0, Unit.S),
        rated_thrust_n=_declared_qty(440_000.0, Unit.N),
        separation_delay_s=3.0,
        bodies_directory=bodies_dir,
    )
    stage2 = Stage(
        id="stage-2-upper",
        name="2단 궤도 투입단",
        dry_mass=_declared_qty(720.0, Unit.KG),
        propellant_mass=_declared_qty(6_200.0, Unit.KG),
        isp_s=_declared_qty(335.0, Unit.S),
        rated_thrust_n=_declared_qty(72_000.0, Unit.N),
        bodies_directory=bodies_dir,
    )
    payload_mass = 250.0
    vehicle = Vehicle(
        id="two-stage-orbital-vehicle",
        name=label,
        stages=(stage1, stage2),
        payload_mass=_declared_qty(payload_mass, Unit.KG),
        bodies_directory=bodies_dir,
    )

    schedules = vehicle.stage_schedules()
    s1_sched, s2_sched = schedules[0], schedules[1]
    s1_burn = s1_sched.burnout_s
    s2_ign = s2_sched.ignition_s
    s2_bo = s2_sched.burnout_s
    twr_rep = vehicle.twr_report(planet_id, bodies_directory=bodies_dir)
    dv_rep = delta_v_tsiolkovsky(vehicle)

    # Open-loop pitch schedule in the equatorial orbital plane (x-y plane, radial r_hat & prograde t_hat)
    def _thrust_direction(s: State) -> Vec3:
        rx, ry, rz = s.r
        r_mag = math.sqrt(rx * rx + ry * ry + rz * rz)
        alt = max(0.0, r_mag - req)
        r_hat = (rx / r_mag, ry / r_mag, rz / r_mag)
        # Prograde unit vector in equatorial plane (+Y at launch point (R_eq, 0, 0))
        t_hat = (-ry / r_mag, rx / r_mag, 0.0)

        t_s = s.t
        if t_s < 12.0:
            pitch = math.radians(88.0)
        elif t_s < s1_burn:
            frac = min(1.0, (t_s - 12.0) / max(1.0, s1_burn - 12.0))
            pitch = math.radians(88.0 - 60.0 * (frac**0.85))
        elif t_s < s2_ign:
            pitch = math.radians(22.0)
        else:
            frac2 = min(1.0, (t_s - s2_ign) / max(1.0, s2_bo - s2_ign))
            if alt > 140_000.0:
                pitch = math.radians(max(0.0, 14.0 * (1.0 - frac2)))
            else:
                pitch = math.radians(max(2.0, 22.0 * (1.0 - 0.9 * frac2)))

        sp = math.sin(pitch)
        cp = math.cos(pitch)
        return (
            sp * r_hat[0] + cp * t_hat[0],
            sp * r_hat[1] + cp * t_hat[1],
            sp * r_hat[2] + cp * t_hat[2],
        )

    drag_cfg = DragConfig(cd=0.30, area_m2=2.4, corotate_atmosphere=False)
    v_force_fn = vehicle.force_fn(direction=_thrust_direction)

    def _accel_fn(s: State) -> Vec3:
        m_now = vehicle.mass_at(s.t).value
        s_mass = State(r=s.r, v=s.v, m=m_now, t=s.t)
        ax, ay, az = accel(s_mass, planet, v_force_fn, include_j2=True, drag=drag_cfg)
        r_mag = math.sqrt(s.r[0] ** 2 + s.r[1] ** 2 + s.r[2] ** 2)
        vr = (s.r[0] * s.v[0] + s.r[1] * s.v[1] + s.r[2] * s.v[2]) / r_mag
        ar = (s.r[0] * ax + s.r[1] * ay + s.r[2] * az) / r_mag
        if r_mag <= req and vr <= 0.0 and ar < 0.0:
            return (0.0, 0.0, 0.0)
        return (ax, ay, az)

    def _stage_labels(t_s: float) -> tuple[int, str, str]:
        if t_s < s1_burn:
            return (0, "1단 부스터 연소", "stage1_boost")
        if t_s < s2_ign:
            return (0, "1단 분리 대기", "stage_separation")
        if t_s <= s2_bo:
            return (1, "2단 상단 궤도 투입", "stage2_boost")
        return (1, "궤도 관성 비행", "orbital_coast")

    state = State(r=(req, 0.0, 0.0), v=(0.0, 0.0, 0.0), m=vehicle.mass_at(0.0).value, t=0.0)
    dt = 0.5
    max_t = s2_bo + 120.0
    apogee_m = 0.0
    apogee_t_s = 0.0
    max_speed = 0.0
    raw_samples: list[dict[str, Any]] = []
    step_i = 0

    while state.t <= max_t:
        rx, ry, rz = state.r
        r_mag = math.sqrt(rx * rx + ry * ry + rz * rz)
        alt = max(0.0, r_mag - req)
        spd = math.sqrt(state.v[0] ** 2 + state.v[1] ** 2 + state.v[2] ** 2)
        vr = (rx * state.v[0] + ry * state.v[1] + rz * state.v[2]) / r_mag
        theta = math.atan2(ry, rx)
        if theta < 0.0:
            theta += 2.0 * math.pi

        idx, lbl, phase = _stage_labels(state.t)
        m_now = vehicle.mass_at(state.t).value
        f_th = vehicle.thrust_at(state.t).value
        rho_a = atmosphere_density(planet, alt)
        df = drag_force(state.v, rho_a, drag_cfg.cd, drag_cfg.area_m2)
        drag_mag = math.sqrt(df[0] ** 2 + df[1] ** 2 + df[2] ** 2)

        if step_i % 6 == 0 or abs(state.t - s1_burn) < dt or abs(state.t - s2_ign) < dt or abs(state.t - s2_bo) < dt:
            raw_samples.append(
                {
                    "t_s": round(state.t, 2),
                    "altitude_m": round(alt, 2),
                    "downrange_m": round(theta * req, 2),
                    "speed_m_s": round(spd, 3),
                    "vertical_speed_m_s": round(vr, 3),
                    "mass_kg": round(m_now, 2),
                    "thrust_n": round(f_th, 2),
                    "drag_n": round(drag_mag, 2),
                    "twr": round(f_th / (m_now * g0), 4) if m_now > 0.0 and g0 > 0.0 else 0.0,
                    "stage_index": idx,
                    "stage_label": lbl,
                    "phase": phase,
                }
            )
        if alt > apogee_m:
            apogee_m = alt
            apogee_t_s = state.t
        max_speed = max(max_speed, spd)

        nxt = rk4_step(state, dt, _accel_fn)
        m_next = vehicle.mass_at(nxt.t).value
        nxt_r_mag = math.sqrt(nxt.r[0] ** 2 + nxt.r[1] ** 2 + nxt.r[2] ** 2)
        if nxt_r_mag < req and nxt.t > 10.0:
            scale = req / nxt_r_mag
            state = State(
                r=(nxt.r[0] * scale, nxt.r[1] * scale, nxt.r[2] * scale),
                v=nxt.v,
                m=m_next,
                t=nxt.t,
            )
            break
        state = State(r=nxt.r, v=nxt.v, m=m_next, t=nxt.t)
        step_i += 1

    orbit = _orbital_elements_from_state(state, planet, inclination_deg=28.5, raan_deg=15.0)
    apogee_final = max(apogee_m, float(orbit["apoapsis_altitude_m"]["value"]))
    src = "kinetra_engine.space.{dynamics,vehicle} RK4 2-stage orbital ascent solver (SP-01/SP-02)"
    s1_twr = twr_rep.stage_ignition_twrs[0][1]
    s2_twr = twr_rep.stage_ignition_twrs[1][1]
    m_liftoff = vehicle.mass_at(0.0)
    m_final = vehicle.mass_at(s2_bo + 1.0)

    return {
        "schema_version": SCHEMA_VERSION,
        "template_id": "two-stage-launcher",
        "vehicle_name": label,
        "planet": planet_id,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "planet_constants": _planet_constants_payload(planet),
        "summary": {
            "apogee_m": _badged(apogee_final, "m", Badge.SIM.value, src),
            "apogee_time_s": _badged(apogee_t_s, "s", Badge.SIM.value, src),
            "max_speed_m_s": _badged(max_speed, "m/s", Badge.SIM.value, src),
            "flight_time_s": _badged(state.t, "s", Badge.SIM.value, src),
            "burnout_time_s": _badged(s2_bo, "s", Badge.SIM.value, src),
            "liftoff_mass_kg": _badged(m_liftoff.value, "kg", m_liftoff.badge.value, m_liftoff.source.ref),
            "final_mass_kg": _badged(m_final.value, "kg", m_final.badge.value, m_final.source.ref),
            "peak_thrust_n": _badged(stage1.peak_thrust_n, "N", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
            "liftoff_twr": _badged(
                twr_rep.liftoff_twr.value, "1", twr_rep.liftoff_twr.badge.value, twr_rep.liftoff_twr.source.ref
            ),
            "delta_v_m_s": _badged(
                dv_rep.total_delta_v.value, "m/s", dv_rep.total_delta_v.badge.value, dv_rep.total_delta_v.source.ref
            ),
            "orbit_achieved": bool(orbit["orbit_achieved"]),
            "stage_count": 2,
        },
        "stages": [
            {
                "id": stage1.id,
                "name": stage1.name,
                "ignition_s": round(s1_sched.ignition_s, 2),
                "burnout_s": round(s1_sched.burnout_s, 2),
                "separation_s": round(s1_sched.separation_s, 2) if s1_sched.separation_s is not None else None,
                "dry_mass_kg": _badged(stage1.dry_mass_kg, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "propellant_mass_kg": _badged(stage1.propellant_mass_kg, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "peak_thrust_n": _badged(stage1.peak_thrust_n, "N", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "ignition_twr": _badged(s1_twr.value, "1", s1_twr.badge.value, s1_twr.source.ref),
            },
            {
                "id": stage2.id,
                "name": stage2.name,
                "ignition_s": round(s2_sched.ignition_s, 2),
                "burnout_s": round(s2_sched.burnout_s, 2),
                "separation_s": None,
                "dry_mass_kg": _badged(
                    stage2.dry_mass_kg + payload_mass, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref
                ),
                "propellant_mass_kg": _badged(stage2.propellant_mass_kg, "kg", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "peak_thrust_n": _badged(stage2.peak_thrust_n, "N", Badge.DECLARED.value, _DECLARED_TEMPLATE_SRC.ref),
                "ignition_twr": _badged(s2_twr.value, "1", s2_twr.badge.value, s2_twr.source.ref),
            },
        ],
        "orbit": orbit,
        "telemetry": _downsample_samples(raw_samples, max_points=120),
        "approximation_labels": [*SPACE_DYNAMICS_APPROXIMATION_LABELS, *VEHICLE_ASSUMPTIONS[:2]],
        "out_of_model": [*SPACE_DYNAMICS_OUT_OF_MODEL, *VEHICLE_OUT_OF_SCOPE],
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
    """Return badged orbital elements for the Orbit View directly via SP-01 `dynamics`."""
    if name is not None:
        validate_space_name(name, field="name")
    if not (math.isfinite(altitude_m) and altitude_m > 0.0):
        raise ValueError(f"altitude_m must be finite and > 0, got {altitude_m}")
    if not (math.isfinite(eccentricity) and 0.0 <= eccentricity < 0.95):
        raise ValueError(f"eccentricity must be in [0, 0.95), got {eccentricity}")
    planet_model = PlanetModel.from_body(planet, directory=bodies_dir)
    r_peri = planet_model.equatorial_radius_m + altitude_m
    a = r_peri / (1.0 - eccentricity)
    v_peri = math.sqrt(planet_model.mu * (2.0 / r_peri - 1.0 / a))
    state = State(r=(r_peri, 0.0, 0.0), v=(0.0, v_peri, 0.0), m=100.0, t=0.0)
    orbit = _orbital_elements_from_state(state, planet_model, inclination_deg=inclination_deg, raan_deg=raan_deg)
    return {
        "schema_version": SCHEMA_VERSION,
        "planet": planet,
        "is_verdict": False,
        "evidence_level": EVIDENCE_LEVEL,
        "evidence_label": EVIDENCE_LABEL,
        "orbit": orbit,
        "approximation_labels": list(SPACE_DYNAMICS_APPROXIMATION_LABELS),
        "out_of_model": list(SPACE_DYNAMICS_OUT_OF_MODEL),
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
