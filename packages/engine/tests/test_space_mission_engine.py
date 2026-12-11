"""Engine-level tests for SP-04 space mission dynamics (issue #806).

    uv run pytest packages/engine/tests/test_space_mission_engine.py -q

Verifies:
1. Hohmann transfer analytic Δv & transfer time accuracy <= 1e-6 relative error (raising & lowering)
   across Earth, Mars, and Moon, plus RK4 propagation arrival accuracy and Δv shortfall reporting.
2. Classical orbital elements extraction from 3D PCI Cartesian states (circular, elliptic, inclined,
   equatorial, hyperbolic, and radial suborbital edge cases).
3. Atmosphere ceiling derived strictly from planet data (`data/bodies/*.json`): Moon = 0 m,
   Earth > Mars > Moon = 0.
4. Gravity-turn ascent & orbit-insertion examples on Earth, Mars, and Moon using SP-02 `Vehicle` API.
5. Per-stage Δv failure report: identifies which stage lacked Δv (booster TWR deficit vs upper-stage
   propellant exhaustion) with finite deficit estimates and Korean diagnosis text.
6. Bitwise determinism across repeated ascent and Hohmann executions.
7. V1 honesty (single run marked `preview`, `is_verdict=False`, `PREVIEW_NOT_VERDICT_LABEL`) and
   CB-03 non-weapon safety-line guard (zero bypass, zero imports from `kinetra_engine.pvp`).
"""

from __future__ import annotations

import ast
import math
import struct
from pathlib import Path

import pytest

from kinetra_core import BODY_IDS, Badge
from kinetra_engine.space.dynamics import (
    DragConfig,
    PlanetModel,
    State,
    WeaponNameRejectedError,
)
from kinetra_engine.space.mission import (
    MISSION_MODEL_GRADE,
    PREVIEW_NOT_VERDICT_LABEL,
    SPACE_MISSION_APPROXIMATION_LABELS,
    SPACE_MISSION_OUT_OF_MODEL,
    AscentUncertainty,
    InsertionFailureCause,
    OrbitRegime,
    PitchProgram,
    SpaceSafetyLineError,
    atmosphere_ceiling_m,
    compute_hohmann_transfer,
    evaluate_orbit_insertion,
    execute_hohmann_transfer,
    orbital_elements_from_state,
    simulate_ascent,
)
from kinetra_engine.space.vehicle import Fairing, Stage, Vehicle

REPO = Path(__file__).resolve().parents[3]


def _float_bits(x: float) -> bytes:
    return struct.pack("!d", x)


def _state_bits(s: State) -> tuple[bytes, ...]:
    return tuple(_float_bits(v) for v in (*s.r, *s.v, s.m, s.t))


def _earth_leo_vehicle() -> Vehicle:
    s1 = Stage(
        id="earth_booster",
        name="Earth First Stage",
        dry_mass=24_000.0,
        propellant_mass=380_000.0,
        isp_s=300.0,
        rated_thrust_n=7_600_000.0,
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="earth_upper",
        name="Earth Upper Stage",
        dry_mass=4_000.0,
        propellant_mass=96_000.0,
        isp_s=350.0,
        rated_thrust_n=950_000.0,
    )
    fairing = Fairing(id="earth_fairing", name="Composite Fairing", mass=1_500.0, jettison_time_s=180.0)
    return Vehicle(
        id="earth_leo_vehicle",
        name="Earth LEO Demonstrator",
        stages=(s1, s2),
        fairing=fairing,
        payload_mass=4_000.0,
    )


def _mars_leo_vehicle() -> Vehicle:
    s1 = Stage(
        id="mars_booster",
        name="Mars First Stage",
        dry_mass=3_000.0,
        propellant_mass=32_000.0,
        isp_s=320.0,
        rated_thrust_n=320_000.0,
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="mars_upper",
        name="Mars Upper Stage",
        dry_mass=800.0,
        propellant_mass=9_000.0,
        isp_s=350.0,
        rated_thrust_n=65_000.0,
    )
    return Vehicle(
        id="mars_leo_vehicle",
        name="Mars Orbit Demonstrator",
        stages=(s1, s2),
        payload_mass=1_200.0,
    )


def _moon_llo_vehicle() -> Vehicle:
    s1 = Stage(
        id="lunar_ascent",
        name="Lunar Ascent Stage",
        dry_mass=1_200.0,
        propellant_mass=4_800.0,
        isp_s=315.0,
        rated_thrust_n=28_000.0,
    )
    return Vehicle(
        id="lunar_llo_vehicle",
        name="Lunar Orbit Demonstrator",
        stages=(s1,),
        payload_mass=600.0,
    )


# ---------------------------------------------------------------------------
# 1. Hohmann transfer analytic Δv <= 1e-6 & RK4 execution
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body_id, alt1_m, alt2_m",
    [
        ("earth", 200_000.0, 35_786_000.0),  # Earth LEO -> GEO
        ("earth", 400_000.0, 200_000.0),  # Earth lowering
        ("mars", 250_000.0, 17_032_000.0),  # Mars LMO -> areostationary
        ("moon", 100_000.0, 500_000.0),  # Moon LLO -> higher circular
    ],
)
def test_hohmann_transfer_analytic_delta_v_within_1e_6(body_id: str, alt1_m: float, alt2_m: float):
    planet = PlanetModel.from_body(body_id)
    r1 = planet.equatorial_radius_m + alt1_m
    r2 = planet.equatorial_radius_m + alt2_m

    plan = compute_hohmann_transfer(planet, r1, r2)

    # Independent closed-form Hohmann formulas
    mu = planet.mu
    dv1_ref = math.sqrt(mu / r1) * (math.sqrt(2.0 * r2 / (r1 + r2)) - 1.0)
    dv2_ref = math.sqrt(mu / r2) * (1.0 - math.sqrt(2.0 * r1 / (r1 + r2)))
    dv_tot_ref = abs(dv1_ref) + abs(dv2_ref)
    t_ref = math.pi * math.sqrt(((r1 + r2) ** 3) / (8.0 * mu))

    assert plan.delta_v1_m_s.value == pytest.approx(dv1_ref, rel=1e-12, abs=1e-12)
    assert plan.delta_v2_m_s.value == pytest.approx(dv2_ref, rel=1e-12, abs=1e-12)
    assert plan.total_delta_v_m_s.value == pytest.approx(dv_tot_ref, rel=1e-6)
    assert plan.transfer_time_s.value == pytest.approx(t_ref, rel=1e-6)
    assert plan.total_delta_v_m_s.badge is Badge.SIM
    assert plan.delta_v1_m_s.unit == "m/s"

    # Execute via SP-01 RK4 and verify arrival radius & final circular orbit
    exec_res = execute_hohmann_transfer(planet, r1, r2, steps=1_200, include_j2=False)
    assert exec_res.sufficient_delta_v is True
    assert exec_res.shortfall_delta_v_m_s == 0.0
    assert exec_res.shortfall_stage_id is None
    assert exec_res.executed_total_delta_v_m_s == pytest.approx(dv_tot_ref, rel=1e-6)
    assert exec_res.radius_error_m / r2 < 1e-6
    assert exec_res.speed_error_m_s / plan.v_circ2_m_s.value < 1e-6
    assert exec_res.final_elements.is_bound is True
    assert exec_res.final_elements.eccentricity < 1e-5
    # V1 honesty: single execution is preview
    assert exec_res.run_kind == "preview"
    assert exec_res.is_verdict is False
    assert exec_res.preview_notice == PREVIEW_NOT_VERDICT_LABEL


def test_hohmann_transfer_reports_shortfall_when_delta_v_insufficient():
    planet = PlanetModel.from_body("earth")
    r1 = planet.equatorial_radius_m + 300_000.0
    r2 = planet.equatorial_radius_m + 35_786_000.0
    plan = compute_hohmann_transfer(planet, r1, r2)

    exec_res = execute_hohmann_transfer(
        planet,
        r1,
        r2,
        spacecraft_mass_kg=5_000.0,
        available_delta_v_m_s=1_500.0,
        stage_id="kick_stage",
        steps=400,
    )
    assert exec_res.sufficient_delta_v is False
    assert exec_res.shortfall_stage_id == "kick_stage"
    assert exec_res.shortfall_delta_v_m_s == pytest.approx(plan.total_delta_v_m_s.value - 1_500.0, rel=1e-6)
    assert exec_res.executed_total_delta_v_m_s == pytest.approx(1_500.0, rel=1e-9)


# ---------------------------------------------------------------------------
# 2. Orbital elements extraction & atmosphere ceiling from data
# ---------------------------------------------------------------------------


def test_atmosphere_ceiling_derived_from_planet_data():
    earth = PlanetModel.from_body("earth")
    mars = PlanetModel.from_body("mars")
    moon = PlanetModel.from_body("moon")

    ce = atmosphere_ceiling_m(earth)
    cm = atmosphere_ceiling_m(mars)
    cl = atmosphere_ceiling_m(moon)

    assert cl.value == 0.0
    assert 90_000.0 <= cm.value <= 135_000.0
    assert 100_000.0 <= ce.value <= 150_000.0
    assert ce.value > cm.value > cl.value == 0.0
    assert all(x.badge in set(Badge) and x.unit == "m" for x in (ce, cm, cl))


def test_orbital_elements_from_state_covers_circular_elliptic_inclined_and_hyperbolic():
    earth = PlanetModel.from_body("earth")
    r0 = earth.equatorial_radius_m + 400_000.0
    v_circ = math.sqrt(earth.mu / r0)

    # Inclined circular orbit (i = 51.6 deg)
    inc = math.radians(51.6)
    s_circ = State(r=(r0, 0.0, 0.0), v=(0.0, v_circ * math.cos(inc), v_circ * math.sin(inc)), m=1_000.0)
    oe_c = orbital_elements_from_state(s_circ, earth)
    assert oe_c.regime is OrbitRegime.CIRCULAR
    assert oe_c.is_bound is True
    assert oe_c.semi_major_axis_m == pytest.approx(r0, rel=1e-9)
    assert oe_c.eccentricity == pytest.approx(0.0, abs=1e-9)
    assert oe_c.inclination_rad == pytest.approx(inc, rel=1e-9)
    assert oe_c.periapsis_altitude_m == pytest.approx(400_000.0, rel=1e-6)
    assert oe_c.apoapsis_altitude_m == pytest.approx(400_000.0, rel=1e-6)

    # Elliptic orbit at periapsis
    e_target = 0.25
    a_target = r0 / (1.0 - e_target)
    v_peri = math.sqrt(earth.mu * (2.0 / r0 - 1.0 / a_target))
    s_ell = State(r=(r0, 0.0, 0.0), v=(0.0, v_peri, 0.0), m=1_000.0)
    oe_e = orbital_elements_from_state(s_ell, earth)
    assert oe_e.regime is OrbitRegime.ELLIPTIC
    assert oe_e.semi_major_axis_m == pytest.approx(a_target, rel=1e-9)
    assert oe_e.eccentricity == pytest.approx(e_target, rel=1e-9)
    assert oe_e.periapsis_radius_m == pytest.approx(r0, rel=1e-9)
    assert oe_e.apoapsis_radius_m == pytest.approx(a_target * (1.0 + e_target), rel=1e-9)
    assert oe_e.true_anomaly_rad == pytest.approx(0.0, abs=1e-9)

    # Hyperbolic escape
    v_esc = math.sqrt(2.0 * earth.mu / r0)
    s_hyp = State(r=(r0, 0.0, 0.0), v=(0.0, 1.25 * v_esc, 0.0), m=1_000.0)
    oe_h = orbital_elements_from_state(s_hyp, earth)
    assert oe_h.regime is OrbitRegime.HYPERBOLIC
    assert oe_h.is_bound is False
    assert oe_h.eccentricity > 1.0
    assert oe_h.apoapsis_altitude_m is None
    assert oe_h.period_s is None

    # Radial suborbital
    s_rad = State(r=(r0, 0.0, 0.0), v=(500.0, 0.0, 0.0), m=1_000.0)
    oe_r = orbital_elements_from_state(s_rad, earth)
    assert oe_r.regime is OrbitRegime.SUBORBITAL_RADIAL
    assert oe_r.is_bound is False
    assert oe_r.periapsis_altitude_m < 0.0


# ---------------------------------------------------------------------------
# 3. Three-planet LEO / LMO / LLO gravity-turn insertion examples
# ---------------------------------------------------------------------------


def test_earth_mars_moon_orbit_insertion_examples():
    # Earth LEO
    earth_v = _earth_leo_vehicle()
    pp_e = PitchProgram(
        turn_start_altitude_m=1_000.0,
        turn_end_altitude_m=140_000.0,
        kick_angle_rad=math.radians(5.0),
        turn_exponent=0.65,
        vertical_hold_s=6.0,
        target_apoapsis_altitude_m=220_000.0,
    )
    res_e = simulate_ascent(
        earth_v,
        "earth",
        pp_e,
        mission_name="Earth LEO Mission",
        drag=DragConfig(cd=0.30, area_m2=10.5, corotate_atmosphere=True),
        dt_s=1.0,
    )
    ev_e = evaluate_orbit_insertion(res_e, "earth")
    assert ev_e.orbit_achieved is True
    assert ev_e.periapsis_altitude_m.value > ev_e.atmosphere_ceiling_m.value
    assert ev_e.failure_cause is InsertionFailureCause.NONE
    assert ev_e.culprit_stage_id is None
    assert res_e.run_kind == "preview" and res_e.is_verdict is False

    # Mars LMO
    mars_v = _mars_leo_vehicle()
    pp_m = PitchProgram(
        turn_start_altitude_m=500.0,
        turn_end_altitude_m=90_000.0,
        kick_angle_rad=math.radians(6.0),
        turn_exponent=0.65,
        vertical_hold_s=4.0,
        target_apoapsis_altitude_m=200_000.0,
    )
    res_m = simulate_ascent(
        mars_v,
        "mars",
        pp_m,
        mission_name="Mars LMO Mission",
        drag=DragConfig(cd=0.35, area_m2=4.5, corotate_atmosphere=True),
        dt_s=1.0,
    )
    ev_m = evaluate_orbit_insertion(res_m, "mars")
    assert ev_m.orbit_achieved is True
    assert ev_m.periapsis_altitude_m.value > ev_m.atmosphere_ceiling_m.value
    assert ev_m.failure_cause is InsertionFailureCause.NONE

    # Moon LLO
    moon_v = _moon_llo_vehicle()
    pp_l = PitchProgram(
        turn_start_altitude_m=200.0,
        turn_end_altitude_m=40_000.0,
        kick_angle_rad=math.radians(15.0),
        turn_exponent=0.55,
        vertical_hold_s=2.0,
        target_apoapsis_altitude_m=100_000.0,
    )
    res_l = simulate_ascent(
        moon_v,
        "moon",
        pp_l,
        mission_name="Lunar LLO Mission",
        dt_s=1.0,
    )
    ev_l = evaluate_orbit_insertion(res_l, "moon")
    assert ev_l.orbit_achieved is True
    assert ev_l.atmosphere_ceiling_m.value == 0.0
    assert ev_l.periapsis_altitude_m.value > 0.0
    assert ev_l.failure_cause is InsertionFailureCause.NONE


# ---------------------------------------------------------------------------
# 4. Per-stage Δv failure report attribution
# ---------------------------------------------------------------------------


def test_failure_report_names_underfueled_upper_stage():
    s1 = Stage(
        id="booster_ok",
        name="Nominal Booster",
        dry_mass=24_000.0,
        propellant_mass=220_000.0,
        isp_s=290.0,
        rated_thrust_n=4_500_000.0,
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="upper_short",
        name="Underfueled Upper Stage",
        dry_mass=4_000.0,
        propellant_mass=12_000.0,  # Total ~7.88 km/s ideal dv, insufficient for Earth LEO
        isp_s=310.0,
        rated_thrust_n=400_000.0,
    )
    vehicle = Vehicle(id="underfueled_leo", name="Underfueled Demo", stages=(s1, s2), payload_mass=4_000.0)
    pp = PitchProgram(
        turn_start_altitude_m=1_000.0,
        turn_end_altitude_m=140_000.0,
        kick_angle_rad=math.radians(5.0),
        target_apoapsis_altitude_m=220_000.0,
    )
    res = simulate_ascent(vehicle, "earth", pp, drag=DragConfig(cd=0.3, area_m2=10.5), dt_s=1.0)
    ev = evaluate_orbit_insertion(res, "earth")

    assert ev.orbit_achieved is False
    assert ev.culprit_stage_id == "upper_short"
    assert ev.estimated_total_dv_deficit_m_s.value > 0.0
    culprits = [sd for sd in ev.stage_deficits if sd.is_primary_culprit]
    assert len(culprits) == 1
    assert culprits[0].stage_id == "upper_short"
    assert "upper_short" in culprits[0].diagnosis_ko
    assert "Δv" in culprits[0].diagnosis_ko


def test_failure_report_names_booster_when_liftoff_twr_insufficient():
    s1 = Stage(
        id="weak_booster",
        name="Underpowered Booster",
        dry_mass=20_000.0,
        propellant_mass=200_000.0,
        isp_s=300.0,
        rated_thrust_n=1_000_000.0,  # TWR < 0.5 on Earth
    )
    vehicle = Vehicle(id="no_liftoff", name="Low TWR Demo", stages=(s1,), payload_mass=5_000.0)
    res = simulate_ascent(vehicle, "earth", PitchProgram(), dt_s=1.0)
    ev = evaluate_orbit_insertion(res, "earth")

    assert ev.orbit_achieved is False
    assert ev.failure_cause is InsertionFailureCause.INSUFFICIENT_LIFTOFF_TWR
    assert ev.culprit_stage_id == "weak_booster"
    assert ev.stage_deficits[0].is_primary_culprit is True
    assert ev.stage_deficits[0].ignition_twr < 1.0


# ---------------------------------------------------------------------------
# 5. Bitwise determinism & uncertainty sensitivity
# ---------------------------------------------------------------------------


def test_ascent_and_hohmann_bitwise_determinism():
    vehicle = _mars_leo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=500.0,
        turn_end_altitude_m=90_000.0,
        kick_angle_rad=math.radians(6.0),
        target_apoapsis_altitude_m=200_000.0,
    )
    drag = DragConfig(cd=0.35, area_m2=4.5, corotate_atmosphere=True)
    unc = AscentUncertainty(thrust_scale=0.98, mass_scale=1.01, drag_scale=1.10)

    r1 = simulate_ascent(vehicle, "mars", pp, drag=drag, dt_s=1.0, uncertainty=unc)
    r2 = simulate_ascent(vehicle, "mars", pp, drag=drag, dt_s=1.0, uncertainty=unc)

    assert _state_bits(r1.final_state) == _state_bits(r2.final_state)
    assert _float_bits(r1.orbital_elements.periapsis_altitude_m) == _float_bits(
        r2.orbital_elements.periapsis_altitude_m
    )

    planet = PlanetModel.from_body("mars")
    h1 = execute_hohmann_transfer(planet, planet.equatorial_radius_m + 200_000.0, planet.equatorial_radius_m + 600_000.0, steps=200)
    h2 = execute_hohmann_transfer(planet, planet.equatorial_radius_m + 200_000.0, planet.equatorial_radius_m + 600_000.0, steps=200)
    assert _state_bits(h1.final_state) == _state_bits(h2.final_state)


# ---------------------------------------------------------------------------
# 6. CB-03 non-weapon safety line & zero combat code sharing
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_name",
    [
        "ICBM Ascent",
        "Cruise Missile Launch",
        "Tomahawk Transfer",
        "북극성 미사일 발사",
        "Warhead Orbit Delivery",
        "Rocket Launcher Test",
        "Homing Seeker Mission",
    ],
)
def test_mission_rejects_weapon_names(bad_name: str):
    vehicle = _moon_llo_vehicle()
    with pytest.raises((WeaponNameRejectedError, SpaceSafetyLineError)):
        simulate_ascent(vehicle, "moon", PitchProgram(), mission_name=bad_name, dt_s=2.0)

    planet = PlanetModel.from_body("moon")
    with pytest.raises((WeaponNameRejectedError, SpaceSafetyLineError)):
        execute_hohmann_transfer(
            planet,
            planet.equatorial_radius_m + 100_000.0,
            planet.equatorial_radius_m + 200_000.0,
            stage_id=bad_name,
            steps=50,
        )


def test_mission_module_shares_no_code_with_pvp_and_exposes_model_disclosures():
    mission_path = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "space" / "mission.py"
    tree = ast.parse(mission_path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split("."), f"forbidden combat import: {alias.name}"
        elif isinstance(node, ast.ImportFrom) and node.module:
            assert "pvp" not in node.module.split("."), f"forbidden combat import: {node.module}"

    assert MISSION_MODEL_GRADE == "L1"
    assert len(SPACE_MISSION_APPROXIMATION_LABELS) >= 4
    assert len(SPACE_MISSION_OUT_OF_MODEL) >= 4
    assert BODY_IDS == ("earth", "mars", "moon")
