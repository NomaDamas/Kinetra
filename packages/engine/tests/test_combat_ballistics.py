"""Tests for [CB-04c] game-level abstract projectile ballistics verification.

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
- Strictly game-level abstract rigid-body sphere trajectories under planetary gravity and W-03b
  lumped quadratic drag (`data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body`).
- No real-world weapon ballistics, explosives/propellants, warheads/fuzes, terminal ballistics,
  or real-weapon guidance.

Verifies with real MuJoCo 4.0 simulations:
1. W-03b lumped air drag (`DragRuntime`, `planet_medium`, `geom_drag_area`) acts on launched sphere
   projectiles while MuJoCo's global medium (`opt.density`, `opt.viscosity`) stays 0.0.
2. Moon (`atmosphere_density == 0.0`) reproduces the exact closed-form vacuum parabola and matches
   plain `mj_step` (drag-off) bit-for-bit (identical SHA-256 trajectory hash & range).
3. Earth, Mars, and Moon vacuum ranges and lumped-drag ranges match closed-form parabola and
   independent RK4 quadratic-drag numerical integration across multiple elevation angles, launch
   heights, and CB-04b energy-declared launchers.
4. Assumption table carries the exact CB-04c DoD label `"근사: 집중 항력. 회전, 양력, 바람 없음"`,
   along with W-03b `DRAG_LABEL` (when `rho > 0`), W-06 `UNIFORM_GRAVITY_LABEL`, out-of-model
   disclosures, and non-removable `GAME_PHYSICS_SAFETY_LABEL`.
5. H1 8-component `PlatformTag` completeness, cross-planet consistency, and bit-for-bit same-platform
   determinism (`compare_trajectories` -> `MATCH`).
6. Timestep halving converges toward the RK4 reference, and safety/input guards reject cylinder
   shapes, invalid angles, or speeds exceeding CB-02 tunneling limits.
"""

from __future__ import annotations

import math

import pytest

from kinetra_core import (
    BODY_IDS,
    Badge,
    PlatformTag,
    TrajectoryComparison,
    compare_trajectories,
    load_body,
)
from kinetra_engine.compiler.drag import DRAG_LABEL, SPHERE_CD
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.pvp.ballistics_verify import (
    BALLISTICS_DRAG_ASSUMPTION_LABEL,
    BALLISTICS_OUT_OF_MODEL_ITEMS,
    BallisticsRegime,
    BallisticsVerificationError,
    build_ballistics_assumptions,
    build_ballistics_mjcf,
    integrate_quadratic_drag_rk4,
    run_ballistics_simulation,
    solve_vacuum_parabola,
    vacuum_position_at,
    verify_planet_ballistics,
    verify_three_planet_ballistics,
)
from kinetra_engine.pvp.launcher import (
    LAUNCHER_ASSUMPTION_LABEL,
    LauncherError,
    ProjectileShapeKind,
    TunnelingSpeedExceededError,
    default_launcher_spec,
    default_projectile_spec,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.pvp.policy_check import check_forbidden_content


# ---------------------------------------------------------------------------
# 1. Three-planet real MuJoCo verification (Earth, Mars, Moon)
# ---------------------------------------------------------------------------


def test_ballistics_three_planets_match_vacuum_parabola_and_rk4_drag():
    """DoD 1 & 3: Real MuJoCo vacuum & W-03b drag ranges match hand/RK4 on Earth, Mars, and Moon."""
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)
    launcher = default_launcher_spec(declared_launch_energy_j=250.0)

    report = verify_three_planet_ballistics(
        projectile=proj,
        launcher=launcher,
        elevation_deg=45.0,
    )

    assert report.all_passed is True
    assert report.vacuum_range_ordering_ok is True
    assert report.drag_range_ordering_ok is True
    assert report.drag_reduction_ordering_ok is True
    assert report.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert report.assumption_label == BALLISTICS_DRAG_ASSUMPTION_LABEL
    assert tuple(p.planet for p in report.planets) == BODY_IDS

    # Verify every planet against loaded data/bodies constants and tight error bounds
    for planet_id in BODY_IDS:
        body = load_body(planet_id)
        entry = report.by_planet(planet_id)

        assert entry.passed is True
        assert entry.gravity_m_s2 == pytest.approx(body.gravity.value, rel=1e-12)
        assert entry.atmosphere_density_kg_m3 == pytest.approx(body.atmosphere_density.value, rel=1e-12)
        assert entry.platform == report.platform
        assert entry.safety_label == GAME_PHYSICS_SAFETY_LABEL

        # MuJoCo's built-in global medium must remain off (W-03b contract)
        assert entry.vacuum_sim.mujoco_medium_density == 0.0
        assert entry.vacuum_sim.mujoco_medium_viscosity == 0.0
        assert entry.drag_sim.mujoco_medium_density == 0.0
        assert entry.drag_sim.mujoco_medium_viscosity == 0.0

        # Planar motion: zero lateral drift in y
        assert entry.vacuum_sim.max_lateral_drift_m < 1e-12
        assert entry.drag_sim.max_lateral_drift_m < 1e-12

        # Vacuum error against exact closed-form parabola R = v0^2 sin(2*theta) / g
        v0 = entry.vacuum_sim.launch_speed_m_s
        expected_v0 = math.sqrt(2.0 * launcher.declared_launch_energy.value / proj.mass.value)
        assert v0 == pytest.approx(expected_v0, rel=1e-9)
        expected_vac_range = (v0 * v0 * math.sin(math.radians(90.0))) / body.gravity.value
        assert entry.vacuum_reference.horizontal_range_m == pytest.approx(expected_vac_range, rel=1e-12)
        assert entry.vacuum_error.range_rel_error < 0.002
        assert entry.vacuum_error.flight_time_rel_error < 0.002
        assert entry.vacuum_error.apex_height_rel_error < 0.002
        assert entry.vacuum_error.impact_speed_rel_error < 0.002

        # Drag trajectory error against RK4 (Earth/Mars) or closed-form vacuum (Moon)
        assert entry.drag_error.range_rel_error < 0.002
        assert entry.drag_error.flight_time_rel_error < 0.002
        assert entry.drag_error.apex_height_rel_error < 0.002
        assert entry.drag_error.impact_speed_rel_error < 0.002

        if planet_id == "moon":
            assert entry.drag_sim.regime is BallisticsRegime.VACUUM
            assert entry.drag_reference.method == "closed_form_vacuum_parabola"
            assert entry.moon_bit_for_bit_vacuum_match is True
            assert entry.drag_range_reduction_m == 0.0
            assert entry.drag_sim.trajectory.hash == entry.vacuum_sim.trajectory.hash
        else:
            assert entry.drag_sim.regime is BallisticsRegime.LUMPED_DRAG
            assert entry.drag_reference.method == "rk4_quadratic_drag"
            assert entry.moon_bit_for_bit_vacuum_match is None
            assert entry.drag_range_reduction_m > 0.0
            assert entry.drag_sim.horizontal_range_m < entry.vacuum_sim.horizontal_range_m
            assert entry.drag_sim.trajectory.hash != entry.vacuum_sim.trajectory.hash

    # Physical ordering across the three planets:
    earth, mars, moon = report.by_planet("earth"), report.by_planet("mars"), report.by_planet("moon")
    assert moon.vacuum_sim.horizontal_range_m > mars.vacuum_sim.horizontal_range_m > earth.vacuum_sim.horizontal_range_m
    assert moon.drag_sim.horizontal_range_m > mars.drag_sim.horizontal_range_m > earth.drag_sim.horizontal_range_m
    assert earth.drag_range_reduction_ratio > mars.drag_range_reduction_ratio > moon.drag_range_reduction_ratio == 0.0
    # Earth has dense air -> substantial drag reduction (~8.1% for 0.5 kg, 50 mm sphere at ~31.6 m/s)
    assert earth.drag_range_reduction_ratio > 0.07
    # Mars has thin air (~1.3% of Earth density) -> small but measurable positive drag reduction
    assert 0.001 < mars.drag_range_reduction_ratio < earth.drag_range_reduction_ratio


@pytest.mark.parametrize("planet", BODY_IDS)
@pytest.mark.parametrize("elevation_deg", [25.0, 45.0, 68.0])
def test_ballistics_angles_and_elevated_launch_match_references(planet: str, elevation_deg: float):
    """Elevated launch (`z0 > 0`) across shallow, 45 deg, and steep angles matches analytic/RK4."""
    proj = default_projectile_spec(mass_kg=0.25, diameter_m=0.06)
    res = verify_planet_ballistics(
        planet,
        projectile=proj,
        launch_speed_m_s=28.0,
        elevation_deg=elevation_deg,
        launch_height_m=1.5,
        ground_z_m=0.0,
    )

    assert res.passed is True
    assert res.vacuum_error.range_rel_error < 0.002
    assert res.drag_error.range_rel_error < 0.002
    # Semi-implicit Euler shifts z(t) by exactly -0.5 * g * t * dt (at landing, ~v0_z * dt <= 0.056 m at 68 deg, dt=2 ms)
    euler_pos_bound_m = 1.2 * res.vacuum_sim.launch_speed_m_s * res.vacuum_sim.timestep_s
    assert res.vacuum_error.max_sample_position_error_m < euler_pos_bound_m
    assert res.drag_error.max_sample_position_error_m < euler_pos_bound_m

    if planet == "moon":
        assert res.moon_bit_for_bit_vacuum_match is True
        assert res.drag_sim.horizontal_range_m == res.vacuum_sim.horizontal_range_m
    else:
        assert res.drag_sim.horizontal_range_m < res.vacuum_sim.horizontal_range_m


def test_ballistics_heavy_vs_light_sphere_drag_scaling_on_earth():
    """For identical diameter and speed, lighter sphere suffers larger drag reduction (higher C_d*A/m)."""
    light = default_projectile_spec(part_id="sphere-light", mass_kg=0.1, diameter_m=0.06)
    heavy = default_projectile_spec(part_id="sphere-heavy", mass_kg=2.0, diameter_m=0.06)

    res_light = verify_planet_ballistics("earth", projectile=light, launch_speed_m_s=35.0, elevation_deg=45.0)
    res_heavy = verify_planet_ballistics("earth", projectile=heavy, launch_speed_m_s=35.0, elevation_deg=45.0)

    assert res_light.passed is True
    assert res_heavy.passed is True
    # Vacuum range depends only on v0, theta, g (independent of mass)
    assert res_light.vacuum_sim.horizontal_range_m == pytest.approx(
        res_heavy.vacuum_sim.horizontal_range_m, rel=1e-9
    )
    # With drag, lighter sphere decelerates far more strongly than heavy sphere
    assert res_light.drag_range_reduction_ratio > res_heavy.drag_range_reduction_ratio
    assert res_light.drag_sim.horizontal_range_m < res_heavy.drag_sim.horizontal_range_m
    # Heavy sphere impact speed stays closer to launch speed than light sphere
    assert res_heavy.drag_sim.impact_speed_m_s > res_light.drag_sim.impact_speed_m_s


def test_ballistics_rk4_zero_drag_matches_closed_form_vacuum_parabola():
    """Cross-check our RK4 integrator itself: with rho=0 (Moon), RK4 equals closed-form to < 1e-9."""
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)
    vac = solve_vacuum_parabola(
        planet="moon",
        launch_speed_m_s=30.0,
        elevation_deg=40.0,
        projectile_mass_kg=proj.mass.value,
        launch_height_m=1.0,
    )
    rk4, sampled = integrate_quadratic_drag_rk4(
        planet="moon",
        launch_speed_m_s=30.0,
        elevation_deg=40.0,
        projectile_mass_kg=proj.mass.value,
        drag_area_m2=proj.drag_area_m2,
        launch_height_m=1.0,
        sample_times_s=[1.0, 5.0, 10.0],
    )

    assert rk4.regime is BallisticsRegime.VACUUM
    assert rk4.horizontal_range_m == pytest.approx(vac.horizontal_range_m, rel=1e-9)
    assert rk4.flight_time_s == pytest.approx(vac.flight_time_s, rel=1e-9)
    assert rk4.apex_height_m == pytest.approx(vac.apex_height_m, rel=1e-9)
    assert rk4.impact_speed_m_s == pytest.approx(vac.impact_speed_m_s, rel=1e-9)

    g_moon = load_body("moon").gravity.value
    for ts, (sx, sz) in sampled.items():
        rx, rz, _, _ = vacuum_position_at(
            t_s=ts, launch_speed_m_s=30.0, elevation_deg=40.0, gravity_m_s2=g_moon, launch_height_m=1.0
        )
        assert sx == pytest.approx(rx, abs=1e-9)
        assert sz == pytest.approx(rz, abs=1e-9)


def test_ballistics_timestep_halving_converges_toward_rk4_reference():
    """Halving MuJoCo Euler timestep reduces trajectory discrepancy against high-accuracy RK4."""
    proj = default_projectile_spec(mass_kg=0.15, diameter_m=0.06)
    coarse = verify_planet_ballistics(
        "earth",
        projectile=proj,
        launch_speed_m_s=45.0,
        elevation_deg=45.0,
        timestep_s=0.004,
        vacuum_range_rel_tol=0.02,
        drag_range_rel_tol=0.02,
    )
    fine = verify_planet_ballistics(
        "earth",
        projectile=proj,
        launch_speed_m_s=45.0,
        elevation_deg=45.0,
        timestep_s=0.001,
    )

    assert fine.passed is True
    assert fine.drag_error.range_rel_error < coarse.drag_error.range_rel_error
    assert fine.vacuum_error.range_rel_error < coarse.vacuum_error.range_rel_error


# ---------------------------------------------------------------------------
# 2. Assumption table labels, V1/V5 honesty, and safety line compliance
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("planet", BODY_IDS)
def test_ballistics_assumption_table_carries_exact_dod_label_and_safety_disclaimer(planet: str):
    """DoD 2: Assumption table displays '근사: 집중 항력. 회전, 양력, 바람 없음' and safety label."""
    proj = default_projectile_spec()
    launcher = default_launcher_spec()
    summary = build_ballistics_assumptions(planet=planet, projectile=proj, launcher=launcher, drag_enabled=True)

    assert summary.drag_assumption_label == "근사: 집중 항력. 회전, 양력, 바람 없음"
    assert BALLISTICS_DRAG_ASSUMPTION_LABEL in summary.model_labels
    assert UNIFORM_GRAVITY_LABEL in summary.model_labels
    assert LAUNCHER_ASSUMPTION_LABEL in summary.model_labels
    assert summary.safety_label == GAME_PHYSICS_SAFETY_LABEL

    # W-03b DRAG_LABEL is present iff atmosphere_density > 0 (Earth/Mars yes, Moon no)
    if planet == "moon":
        assert DRAG_LABEL not in summary.model_labels
    else:
        assert DRAG_LABEL in summary.model_labels

    # Assumption row carries exact CB-04c DoD label and cited sphere C_d provenance (V5)
    by_key = {a.key: a for a in summary.assumptions}
    assert "projectile_drag_coefficient" in by_key
    assert by_key["projectile_drag_coefficient"].label == BALLISTICS_DRAG_ASSUMPTION_LABEL
    assert by_key["projectile_drag_coefficient"].value.badge is Badge.CITE
    assert by_key["projectile_drag_coefficient"].value.value == pytest.approx(SPHERE_CD.value, rel=1e-12)
    assert "projectile_drag_area" in by_key
    assert "declared_launch_energy" in by_key

    # Out-of-model disclosures explicitly state no spin, no lift, no wind, and W-06 gravity gradient
    assert GRAVITY_OUT_OF_MODEL_ITEM in summary.out_of_model_items
    assert summary.out_of_model_items == BALLISTICS_OUT_OF_MODEL_ITEMS

    # Safety policy checker finds zero forbidden weapon/explosive/guidance tokens in serialized output
    violations = check_forbidden_content(summary.model_dump(mode="json"), location="cb04c_assumptions")
    assert violations == ()


# ---------------------------------------------------------------------------
# 3. H1 PlatformTag & bit-for-bit determinism
# ---------------------------------------------------------------------------


def test_ballistics_h1_platform_tag_and_deterministic_replay():
    """H1/V4: Every run carries a complete 8-component PlatformTag and repeats bit-for-bit."""
    proj = default_projectile_spec()
    launcher = default_launcher_spec()

    run_a = run_ballistics_simulation(planet="earth", projectile=proj, launcher=launcher, elevation_deg=45.0)
    run_b = run_ballistics_simulation(planet="earth", projectile=proj, launcher=launcher, elevation_deg=45.0)

    # All 8 H1 PlatformTag fields must be populated
    expected_fields = {"os", "cpu", "image_digest", "engine", "runtime", "core_build", "compute", "threads"}
    assert set(PlatformTag.model_fields) == expected_fields
    assert run_a.platform == run_b.platform
    assert run_a.trajectory.platform == run_a.platform
    assert run_a.trajectory.hash == run_b.trajectory.hash
    assert compare_trajectories(run_a.trajectory, run_b.trajectory) is TrajectoryComparison.MATCH
    assert run_a.horizontal_range_m == run_b.horizontal_range_m
    assert run_a.flight_time_s == run_b.flight_time_s
    assert run_a.launch_event is not None
    assert run_a.launch_event.safety_label == GAME_PHYSICS_SAFETY_LABEL


# ---------------------------------------------------------------------------
# 4. Input guards & CB-02 tunneling speed ceiling
# ---------------------------------------------------------------------------


def test_ballistics_rejects_invalid_inputs_and_tunneling_speeds():
    cyl = default_projectile_spec(shape_kind=ProjectileShapeKind.CYLINDER, diameter_m=0.05, length_m=0.10)
    with pytest.raises(BallisticsVerificationError, match="sphere"):
        run_ballistics_simulation(planet="earth", projectile=cyl, launch_speed_m_s=30.0)

    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)

    # Exceeds CB-02 300 m/s ceiling via launcher energy
    too_fast_launcher = default_launcher_spec(declared_launch_energy_j=100_000.0)
    with pytest.raises(TunnelingSpeedExceededError):
        run_ballistics_simulation(planet="earth", projectile=proj, launcher=too_fast_launcher)

    # Exceeds CB-02 300 m/s ceiling via explicit speed
    with pytest.raises(LauncherError, match="tunneling"):
        run_ballistics_simulation(planet="earth", projectile=proj, launch_speed_m_s=500.0)

    # Mutually exclusive launcher & launch_speed_m_s
    with pytest.raises(BallisticsVerificationError, match="not both"):
        run_ballistics_simulation(
            planet="earth",
            projectile=proj,
            launcher=default_launcher_spec(),
            launch_speed_m_s=20.0,
        )

    # Invalid elevation angle
    with pytest.raises(BallisticsVerificationError, match="elevation_deg"):
        run_ballistics_simulation(planet="earth", projectile=proj, launch_speed_m_s=20.0, elevation_deg=0.0)

    # Unknown planet raises KeyError from load_body
    with pytest.raises(KeyError, match="unknown planet"):
        build_ballistics_mjcf(planet="venus", projectile=proj)
