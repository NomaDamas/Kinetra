"""Judge-level tests for SP-04 space mission verdict, Hohmann Δv, and Monte Carlo (issue #806).

    uv run pytest packages/judge/tests/test_space_mission.py -q

Verifies:
1. Hohmann transfer analytic Δv agreement <= 1e-6 across Earth, Mars, and Moon, and end-to-end
   ascent + Hohmann transfer mission verdict (both sufficient and insufficient Δv cases).
2. Determinism: identical `(vehicle, planet, pitch_program, n, seed)` produces identical
   `SpaceMissionVerdict` (p_success, Wilson 95% CI, sampled values, hashes, and per-sample outcomes);
   J-01a stream independence (adding/removing an assumption row does not shift other rows' draws).
3. Earth, Mars, and Moon LEO/LMO/LLO orbit-insertion examples built with SP-02 `Vehicle` API,
   each achieving orbit above the planet's data-derived atmosphere ceiling and passing Monte Carlo.
4. V1 honesty & verdict schema:
   - Single run (`run_space_mission_preview`) is explicitly marked `run_kind="preview"`,
     `is_verdict=False`, and `preview_notice == "1회 실행. 판정이 아닙니다"`.
   - `judge_space_mission(..., n=1)` raises `ValueError` (1 run is never a verdict).
   - `SpaceMissionVerdict` validates strict Pydantic schema, `wilson_ci(n_met, n_samples)`,
     badged metrics, `sampled` / `not_applied` transparency, and per-stage failure attribution.
5. Failure report naming which stage lacked Δv across Monte Carlo ensemble.
6. CB-03 non-weapon safety-line guard rejects weapon/missile/launcher/warhead/guidance names
   and shares zero code with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import ast
import math
from pathlib import Path

import pytest

from kinetra_core import (
    Assumption,
    Badge,
    Confidence,
    Quantity,
    Source,
    UniformDistribution,
    Unit,
)
from kinetra_engine.space.dynamics import (
    DragConfig,
    PlanetModel,
    WeaponNameRejectedError,
)
from kinetra_engine.space.mission import (
    PREVIEW_NOT_VERDICT_LABEL,
    PitchProgram,
    SpaceSafetyLineError,
    compute_hohmann_transfer,
    execute_hohmann_transfer,
)
from kinetra_engine.space.vehicle import Fairing, Stage, Vehicle
from kinetra_judge.mc import sample_assumptions, wilson_ci
from kinetra_judge.space_mission import (
    DRAG_SCALE_KEY,
    MARS_SURFACE_DENSITY_KEY,
    MASS_SCALE_KEY,
    MIN_SPACE_VERDICT_SAMPLES,
    SPACE_VERDICT_SCHEMA_VERSION,
    THRUST_SCALE_KEY,
    HohmannMissionGoal,
    SpaceMissionGoal,
    SpaceMissionPreview,
    SpaceMissionVerdict,
    default_space_mission_assumptions,
    judge_space_mission,
    run_space_mission_preview,
)

REPO = Path(__file__).resolve().parents[3]


def _earth_leo_vehicle() -> Vehicle:
    s1 = Stage(
        id="earth_booster",
        name="Earth First Stage",
        dry_mass=Quantity(value=24_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S1 dry")),
        propellant_mass=Quantity(value=380_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S1 prop")),
        isp_s=Quantity(value=300.0, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S1 Isp")),
        rated_thrust_n=Quantity(value=7_600_000.0, unit=Unit.N, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S1 thrust")),
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="earth_upper",
        name="Earth Upper Stage",
        dry_mass=Quantity(value=4_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S2 dry")),
        propellant_mass=Quantity(value=96_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S2 prop")),
        isp_s=Quantity(value=350.0, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S2 Isp")),
        rated_thrust_n=Quantity(value=950_000.0, unit=Unit.N, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test S2 thrust")),
    )
    fairing = Fairing(
        id="earth_fairing",
        name="Payload Fairing",
        mass=Quantity(value=1_500.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test fairing")),
        jettison_time_s=Quantity(value=180.0, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test jettison")),
    )
    return Vehicle(
        id="earth_leo_demo",
        name="Earth LEO Two-Stage Demonstrator",
        stages=(s1, s2),
        fairing=fairing,
        payload_mass=Quantity(value=4_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-04 Earth test payload")),
    )


def _mars_lmo_vehicle() -> Vehicle:
    s1 = Stage(
        id="mars_booster",
        name="Mars Ascent Booster",
        dry_mass=3_000.0,
        propellant_mass=32_000.0,
        isp_s=320.0,
        rated_thrust_n=320_000.0,
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="mars_upper",
        name="Mars Ascent Upper Stage",
        dry_mass=800.0,
        propellant_mass=9_000.0,
        isp_s=350.0,
        rated_thrust_n=65_000.0,
    )
    return Vehicle(
        id="mars_lmo_demo",
        name="Mars LMO Two-Stage Demonstrator",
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
        id="moon_llo_demo",
        name="Lunar LLO Demonstrator",
        stages=(s1,),
        payload_mass=600.0,
    )


# ---------------------------------------------------------------------------
# 1. Hohmann Δv analytic <= 1e-6 & mission goal integration
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "planet_id, alt1_m, alt2_m",
    [
        ("earth", 250_000.0, 35_786_000.0),
        ("mars", 250_000.0, 1_500_000.0),
        ("moon", 100_000.0, 400_000.0),
    ],
)
def test_hohmann_delta_v_analytic_within_1e_6(planet_id: str, alt1_m: float, alt2_m: float):
    pm = PlanetModel.from_body(planet_id)
    r1 = pm.equatorial_radius_m + alt1_m
    r2 = pm.equatorial_radius_m + alt2_m

    plan = compute_hohmann_transfer(pm, r1, r2)
    dv1_exact = math.sqrt(pm.mu / r1) * (math.sqrt(2.0 * r2 / (r1 + r2)) - 1.0)
    dv2_exact = math.sqrt(pm.mu / r2) * (1.0 - math.sqrt(2.0 * r1 / (r1 + r2)))
    total_exact = abs(dv1_exact) + abs(dv2_exact)
    tof_exact = math.pi * math.sqrt(((r1 + r2) / 2.0) ** 3 / pm.mu)

    assert abs(plan.delta_v1_m_s.value - dv1_exact) / max(1.0, abs(dv1_exact)) <= 1e-6
    assert abs(plan.delta_v2_m_s.value - dv2_exact) / max(1.0, abs(dv2_exact)) <= 1e-6
    assert abs(plan.total_delta_v_m_s.value - total_exact) / total_exact <= 1e-6
    assert abs(plan.transfer_time_s.value - tof_exact) / tof_exact <= 1e-6

    exec_res = execute_hohmann_transfer(pm, r1, r2, steps=1_000)
    assert exec_res.sufficient_delta_v is True
    assert abs(exec_res.executed_total_delta_v_m_s - total_exact) / total_exact <= 1e-6
    assert exec_res.radius_error_m / r2 <= 1e-6


def test_mission_verdict_with_hohmann_transfer_pass_and_shortfall():
    vehicle = _moon_llo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=200.0,
        turn_end_altitude_m=40_000.0,
        kick_angle_rad=math.radians(15.0),
        turn_exponent=0.55,
        vertical_hold_s=2.0,
        target_apoapsis_altitude_m=100_000.0,
    )

    # Sufficient Δv transfer from ~100 km LLO to 250 km LLO
    goal_ok = SpaceMissionGoal(
        hohmann_transfer=HohmannMissionGoal(target_altitude_m=250_000.0, available_delta_v_m_s=200.0, steps=300)
    )
    verdict_ok = judge_space_mission(
        vehicle, "moon", pp, n=4, seed=11, goal=goal_ok, mission_name="Moon LLO Transfer Pass", dt_s=1.0
    )
    assert verdict_ok.n_met == 4
    assert verdict_ok.p_success == 1.0
    assert all(o.transfer_achieved is True for o in verdict_ok.sample_outcomes)

    # Insufficient Δv transfer (only 10 m/s budget for 100 km -> 500 km transfer)
    goal_fail = SpaceMissionGoal(
        hohmann_transfer=HohmannMissionGoal(target_altitude_m=500_000.0, available_delta_v_m_s=10.0, steps=300)
    )
    verdict_fail = judge_space_mission(
        vehicle, "moon", pp, n=4, seed=11, goal=goal_fail, mission_name="Moon LLO Transfer Fail", dt_s=1.0
    )
    assert verdict_fail.n_failed == 4
    assert verdict_fail.p_success == 0.0
    assert verdict_fail.primary_culprit_stage_id == "lunar_ascent"
    assert verdict_fail.failure_cause_counts.get("hohmann_insufficient_delta_v") == 4


# ---------------------------------------------------------------------------
# 2. Earth, Mars, and Moon LEO/LMO/LLO insertion examples (SP-02 Vehicle API)
# ---------------------------------------------------------------------------


def test_earth_leo_insertion_preview_and_verdict():
    vehicle = _earth_leo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=1_000.0,
        turn_end_altitude_m=140_000.0,
        kick_angle_rad=math.radians(5.0),
        turn_exponent=0.65,
        vertical_hold_s=6.0,
        target_apoapsis_altitude_m=220_000.0,
    )
    drag = DragConfig(cd=0.30, area_m2=10.5, corotate_atmosphere=True)

    preview = run_space_mission_preview(
        vehicle, "earth", pp, mission_name="Earth LEO Preview", drag=drag, dt_s=1.0
    )
    assert isinstance(preview, SpaceMissionPreview)
    assert preview.run_kind == "preview"
    assert preview.is_verdict is False
    assert preview.preview_notice == PREVIEW_NOT_VERDICT_LABEL
    assert preview.orbit_achieved is True
    assert preview.periapsis_altitude.value > preview.atmosphere_ceiling.value

    verdict = judge_space_mission(
        vehicle, "earth", pp, n=6, seed=42, mission_name="Earth LEO Verdict", drag=drag, dt_s=1.0
    )
    assert isinstance(verdict, SpaceMissionVerdict)
    assert verdict.planet == "earth"
    assert verdict.n_samples == 6
    assert verdict.n_met == 6
    assert verdict.p_success == 1.0
    assert verdict.periapsis_altitude_min.value > verdict.atmosphere_ceiling.value
    assert set(verdict.sampled) == {THRUST_SCALE_KEY, MASS_SCALE_KEY, DRAG_SCALE_KEY}
    assert verdict.not_applied == ()


def test_mars_lmo_insertion_preview_and_verdict_with_w03d_atmosphere():
    vehicle = _mars_lmo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=500.0,
        turn_end_altitude_m=90_000.0,
        kick_angle_rad=math.radians(6.0),
        turn_exponent=0.65,
        vertical_hold_s=4.0,
        target_apoapsis_altitude_m=200_000.0,
    )
    drag = DragConfig(cd=0.35, area_m2=4.5, corotate_atmosphere=True)

    preview = run_space_mission_preview(
        vehicle, "mars", pp, mission_name="Mars LMO Preview", drag=drag, dt_s=1.0
    )
    assert preview.orbit_achieved is True
    assert preview.periapsis_altitude.value > preview.atmosphere_ceiling.value

    verdict = judge_space_mission(
        vehicle, "mars", pp, n=6, seed=7, mission_name="Mars LMO Verdict", drag=drag, dt_s=1.0
    )
    assert verdict.planet == "mars"
    assert verdict.n_met == 6
    assert verdict.p_success == 1.0
    assert MARS_SURFACE_DENSITY_KEY in verdict.sampled
    assert set(verdict.sampled) == {
        THRUST_SCALE_KEY,
        MASS_SCALE_KEY,
        DRAG_SCALE_KEY,
        MARS_SURFACE_DENSITY_KEY,
    }


def test_moon_llo_insertion_preview_and_verdict():
    vehicle = _moon_llo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=200.0,
        turn_end_altitude_m=40_000.0,
        kick_angle_rad=math.radians(15.0),
        turn_exponent=0.55,
        vertical_hold_s=2.0,
        target_apoapsis_altitude_m=100_000.0,
    )

    preview = run_space_mission_preview(vehicle, "moon", pp, mission_name="Moon LLO Preview", dt_s=1.0)
    assert preview.orbit_achieved is True
    assert preview.atmosphere_ceiling.value == 0.0
    assert preview.periapsis_altitude.value > 0.0

    verdict = judge_space_mission(vehicle, "moon", pp, n=6, seed=19, mission_name="Moon LLO Verdict", dt_s=1.0)
    assert verdict.planet == "moon"
    assert verdict.n_met == 6
    assert verdict.p_success == 1.0
    assert verdict.atmosphere_ceiling.value == 0.0
    assert set(verdict.sampled) == {THRUST_SCALE_KEY, MASS_SCALE_KEY}


# ---------------------------------------------------------------------------
# 3. Determinism & J-01a sampler stream independence
# ---------------------------------------------------------------------------


def test_verdict_determinism_and_j01a_stream_independence():
    vehicle = _mars_lmo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=500.0,
        turn_end_altitude_m=90_000.0,
        kick_angle_rad=math.radians(6.0),
        target_apoapsis_altitude_m=200_000.0,
    )
    drag = DragConfig(cd=0.35, area_m2=4.5, corotate_atmosphere=True)

    v1 = judge_space_mission(vehicle, "mars", pp, n=5, seed=12345, drag=drag, dt_s=1.0)
    v2 = judge_space_mission(vehicle, "mars", pp, n=5, seed=12345, drag=drag, dt_s=1.0)
    assert v1 == v2
    assert v1.model_dump(mode="json") == v2.model_dump(mode="json")

    # Different seed changes sampled draws
    v3 = judge_space_mission(vehicle, "mars", pp, n=5, seed=54321, drag=drag, dt_s=1.0)
    assert v3.sampled_values[THRUST_SCALE_KEY] != v1.sampled_values[THRUST_SCALE_KEY]

    # J-01a stream independence: adding an extra unapplied row never shifts thrust_scale draws
    base_rows = default_space_mission_assumptions("mars", include_drag=True)
    extra_row = Assumption(
        key="extra_unused_factor",
        label="Unused auxiliary factor",
        value=Quantity(value=1.0, unit=Unit.ONE, badge=Badge.DECLARED, source=Source(ref="test")),
        distribution=UniformDistribution(
            kind="uniform", low=0.9, high=1.1, badge=Badge.ESTIMATE, source=Source(ref="test spread")
        ),
        confidence=Confidence.LOW,
    )
    s_base = sample_assumptions(base_rows, 5, 12345)
    s_ext = sample_assumptions((*base_rows, extra_row), 5, 12345)
    assert s_base[THRUST_SCALE_KEY] == s_ext[THRUST_SCALE_KEY]
    assert s_base[MASS_SCALE_KEY] == s_ext[MASS_SCALE_KEY]

    v_ext = judge_space_mission(
        vehicle, "mars", pp, n=5, seed=12345, assumptions=(*base_rows, extra_row), drag=drag, dt_s=1.0
    )
    assert v_ext.sampled_values[THRUST_SCALE_KEY] == v1.sampled_values[THRUST_SCALE_KEY]
    assert v_ext.not_applied == ("extra_unused_factor",)
    assert any("미적용" in lbl and "extra_unused_factor" in lbl for lbl in v_ext.labels)


# ---------------------------------------------------------------------------
# 4. V1 honesty, verdict schema & per-stage failure attribution
# ---------------------------------------------------------------------------


def test_single_run_is_never_a_verdict_and_schema_matches_wilson_ci():
    vehicle = _moon_llo_vehicle()
    pp = PitchProgram(
        turn_start_altitude_m=200.0,
        turn_end_altitude_m=40_000.0,
        kick_angle_rad=math.radians(15.0),
        target_apoapsis_altitude_m=100_000.0,
    )

    with pytest.raises(ValueError, match="1회 실행은 판정이 아닙니다"):
        judge_space_mission(vehicle, "moon", pp, n=1, seed=0)

    with pytest.raises(ValueError):
        judge_space_mission(vehicle, "moon", pp, n=0, seed=0)

    assert MIN_SPACE_VERDICT_SAMPLES == 2

    verdict = judge_space_mission(vehicle, "moon", pp, n=5, seed=9, dt_s=1.0)
    payload = verdict.model_dump(mode="json")
    roundtrip = SpaceMissionVerdict.model_validate(payload)
    assert roundtrip == verdict
    assert verdict.schema_version == SPACE_VERDICT_SCHEMA_VERSION
    assert verdict.run_kind == "verdict"
    assert verdict.is_verdict is True
    assert verdict.badge == "sim"
    assert verdict.ci_method == "wilson_95"
    assert (verdict.ci_low, verdict.ci_high) == wilson_ci(verdict.n_met, verdict.n_samples)
    assert verdict.request_hash.startswith("sha256:")
    assert verdict.assumptions_hash.startswith("sha256:")


def test_monte_carlo_failure_attribution_identifies_stage_lacking_delta_v():
    # Marginal Moon vehicle whose propellant is just short of reaching 100 km LLO reliably
    s1 = Stage(
        id="booster_stage",
        name="Lunar Booster",
        dry_mass=1_200.0,
        propellant_mass=700.0,
        isp_s=280.0,
        rated_thrust_n=25_000.0,
        separation_delay_s=1.0,
    )
    s2 = Stage(
        id="upper_stage_short",
        name="Underfueled Lunar Upper",
        dry_mass=500.0,
        propellant_mass=180.0,  # Total ~1.25 km/s ideal dv, below ~1.63 km/s lunar circular speed
        isp_s=290.0,
        rated_thrust_n=6_000.0,
    )
    vehicle = Vehicle(id="short_lunar", name="Short Lunar Vehicle", stages=(s1, s2), payload_mass=400.0)
    pp = PitchProgram(
        turn_start_altitude_m=200.0,
        turn_end_altitude_m=30_000.0,
        kick_angle_rad=math.radians(15.0),
        target_apoapsis_altitude_m=100_000.0,
    )

    verdict = judge_space_mission(vehicle, "moon", pp, n=4, seed=3, dt_s=1.0)
    assert verdict.n_failed == 4
    assert verdict.p_success == 0.0
    assert verdict.primary_culprit_stage_id == "upper_stage_short"
    upper_summary = next(s for s in verdict.stage_failure_summaries if s.stage_id == "upper_stage_short")
    assert upper_summary.culprit_count == 4
    assert upper_summary.mean_deficit_when_culprit_m_s > 0.0
    assert upper_summary.max_deficit_when_culprit_m_s >= upper_summary.mean_deficit_when_culprit_m_s


# ---------------------------------------------------------------------------
# 5. CB-03 weapon-name guard & zero combat module coupling
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_name",
    [
        "ICBM Orbit Test",
        "Ballistic Missile Mission",
        "Hwasong-17 Launch",
        "미사일 궤도 시험",
        "탄두 분리 임무",
        "Rocket Launcher Mission",
        "Target Lock Guidance",
    ],
)
def test_judge_space_mission_rejects_weapon_names(bad_name: str):
    vehicle = _moon_llo_vehicle()
    with pytest.raises((WeaponNameRejectedError, SpaceSafetyLineError)):
        run_space_mission_preview(vehicle, "moon", mission_name=bad_name)
    with pytest.raises((WeaponNameRejectedError, SpaceSafetyLineError)):
        judge_space_mission(vehicle, "moon", n=2, seed=0, mission_name=bad_name)


def test_judge_space_mission_shares_no_code_with_pvp():
    mod_path = REPO / "packages" / "judge" / "src" / "kinetra_judge" / "space_mission.py"
    tree = ast.parse(mod_path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split(".")
        elif isinstance(node, ast.ImportFrom) and node.module:
            assert "pvp" not in node.module.split(".")
