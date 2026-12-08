"""FL-08 (#307): rigid-fluid coupling scope validator and cited floating-box benchmark cross-check."""

from __future__ import annotations

import math

import pytest

from kinetra_core import Badge, load_body, load_liquid
from kinetra_engine.fluid.coupling_validation import (
    ARCHIMEDES_HEAVE_SOURCE,
    BOUSCASSE_2013_FLOATING_BOX,
    BOUSCASSE_2013_SOURCE,
    COUPLING_OUT_OF_SCOPE,
    EXCLUDED_FLUID_ENGINES,
    G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT,
    PENDING_VERIFICATION_TAG,
    RESEARCH_FLUID_BANNER_KO,
    CouplingMode,
    CouplingScopeRequest,
    CouplingSupportStatus,
    FloatingBoxBenchmarkCase,
    get_coupling_mode_spec,
    list_coupling_mode_specs,
    run_floating_box_benchmark,
    validate_coupling_scope,
)


# ---------------------------------------------------------------------------
# 1. Coupling mode specifications (M1 / M2 / M3)
# ---------------------------------------------------------------------------


def test_coupling_mode_specs_cover_m1_m2_m3_with_honest_boundaries():
    specs = list_coupling_mode_specs()
    assert [s.code for s in specs] == ["M1", "M2", "M3"]
    assert [s.mode for s in specs] == [
        CouplingMode.M1_ONE_WAY,
        CouplingMode.M2_OFFLINE_TWO_WAY,
        CouplingMode.M3_COSIM_TWO_WAY,
    ]

    m1 = get_coupling_mode_spec(CouplingMode.M1_ONE_WAY)
    assert m1.support_status is CouplingSupportStatus.SUPPORTED
    assert m1.preserves_mujoco_l2_trajectory is True
    assert m1.supports_fluid_reaction_on_rigid is False
    assert m1.supports_mujoco_joints_and_break is True
    assert m1.fluid_output_is_verdict is False
    assert m1.research_grade_ceiling == "R-FL-2"

    m2 = get_coupling_mode_spec(CouplingMode.M2_OFFLINE_TWO_WAY)
    assert m2.support_status is CouplingSupportStatus.RESEARCH_ONLY
    assert m2.preserves_mujoco_l2_trajectory is False
    assert m2.supports_fluid_reaction_on_rigid is True
    assert m2.supports_mujoco_joints_and_break is False
    assert m2.fluid_output_is_verdict is False
    assert m2.research_grade_ceiling == "R-FL-2"

    m3 = get_coupling_mode_spec(CouplingMode.M3_COSIM_TWO_WAY)
    assert m3.support_status is CouplingSupportStatus.DEFERRED
    assert m3.explicit_added_mass_ratio_limit == 1.0
    assert m3.research_grade_ceiling is None
    assert m3.supported_phenomena == ()
    assert m3.fluid_output_is_verdict is False


# ---------------------------------------------------------------------------
# 2. Scope validator rules (M1/M2/M3, V1 honesty, V5 excluded engines)
# ---------------------------------------------------------------------------


def test_validate_m1_one_way_allowed_for_kinematic_splash_and_blocks_reaction():
    ok = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M1_ONE_WAY,
            require_fluid_reaction_on_rigid=False,
            require_mujoco_joints_or_break=True,
            engine_backend="genesis_dfsph",
        )
    )
    assert ok.allowed is True
    assert ok.support_status is CouplingSupportStatus.SUPPORTED
    assert ok.research_grade_ceiling == "R-FL-2"
    assert ok.is_verdict is False
    assert ok.banner_ko == RESEARCH_FLUID_BANNER_KO
    assert ok.reasons == ()

    # Asking M1 for fluid-on-rigid reaction fails and recommends M2 when joints are not required
    bad_reaction = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M1_ONE_WAY,
            require_fluid_reaction_on_rigid=True,
            require_mujoco_joints_or_break=False,
        )
    )
    assert bad_reaction.allowed is False
    assert bad_reaction.recommended_mode is CouplingMode.M2_OFFLINE_TWO_WAY
    assert any("반작용" in r for r in bad_reaction.reasons)

    # Asking M1 for both fluid reaction and MuJoCo joints/break has no S3 mode (M3 deferred)
    impossible = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M1_ONE_WAY,
            require_fluid_reaction_on_rigid=True,
            require_mujoco_joints_or_break=True,
        )
    )
    assert impossible.allowed is False
    assert impossible.recommended_mode is None


def test_validate_m2_two_way_research_only_and_rejects_mujoco_joints():
    ok = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M2_OFFLINE_TWO_WAY,
            require_fluid_reaction_on_rigid=True,
            require_mujoco_joints_or_break=False,
            engine_backend="splishsplash",
        )
    )
    assert ok.allowed is True
    assert ok.support_status is CouplingSupportStatus.RESEARCH_ONLY
    assert ok.research_grade_ceiling == "R-FL-2"
    assert ok.is_verdict is False
    assert any("G2" in w for w in ok.warnings)

    bad_joints = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M2_OFFLINE_TWO_WAY,
            require_fluid_reaction_on_rigid=True,
            require_mujoco_joints_or_break=True,
        )
    )
    assert bad_joints.allowed is False
    assert bad_joints.recommended_mode is CouplingMode.M1_ONE_WAY
    assert any("관절" in r for r in bad_joints.reasons)


def test_validate_m3_cosim_always_deferred_and_reports_added_mass_instability():
    res = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M3_COSIM_TWO_WAY,
            require_fluid_reaction_on_rigid=True,
            require_mujoco_joints_or_break=False,
            body_density_ratio=0.5,
            added_mass_coefficient=0.5,
        )
    )
    assert res.allowed is False
    assert res.support_status is CouplingSupportStatus.DEFERRED
    assert res.research_grade_ceiling is None
    assert res.added_mass_ratio == pytest.approx(1.0)
    assert res.recommended_mode is CouplingMode.M2_OFFLINE_TWO_WAY
    assert any("보류" in r and "무조건 발산" in r for r in res.reasons)

    res_joints = validate_coupling_scope(
        CouplingScopeRequest(
            mode=CouplingMode.M3_COSIM_TWO_WAY,
            require_mujoco_joints_or_break=True,
            body_density_ratio=0.4,
        )
    )
    assert res_joints.allowed is False
    assert res_joints.recommended_mode is CouplingMode.M1_ONE_WAY
    assert any("밀도비" in r for r in res_joints.reasons)


@pytest.mark.parametrize("engine", ["openfoam", "OpenFOAM", "fluidx3d", "FluidX3D"])
def test_validate_rejects_excluded_engines_v5(engine: str):
    assert {"openfoam", "fluidx3d"} <= EXCLUDED_FLUID_ENGINES
    res = validate_coupling_scope(
        CouplingScopeRequest(mode=CouplingMode.M1_ONE_WAY, engine_backend=engine)
    )
    assert res.allowed is False
    assert any("배제" in r for r in res.reasons)


def test_validate_rejects_l2_verdict_claim_realtime_unknown_engine_and_bad_inputs():
    l2_res = validate_coupling_scope(
        CouplingScopeRequest(mode=CouplingMode.M2_OFFLINE_TWO_WAY, claim_l2_verdict=True)
    )
    assert l2_res.allowed is False
    assert any("V1" in r and "L2" in r for r in l2_res.reasons)

    rt_res = validate_coupling_scope(
        CouplingScopeRequest(mode=CouplingMode.M1_ONE_WAY, realtime_requested=True)
    )
    assert rt_res.allowed is False
    assert any("실시간" in r for r in rt_res.reasons)

    unk_res = validate_coupling_scope(
        CouplingScopeRequest(mode=CouplingMode.M1_ONE_WAY, engine_backend="unknown_cfd")
    )
    assert unk_res.allowed is False
    assert any("지원 목록" in r for r in unk_res.reasons)

    with pytest.raises(ValueError, match="body_density_ratio"):
        validate_coupling_scope(
            CouplingScopeRequest(mode=CouplingMode.M1_ONE_WAY, body_density_ratio=0.0)
        )
    with pytest.raises(ValueError, match="added_mass_coefficient"):
        validate_coupling_scope(
            CouplingScopeRequest(mode=CouplingMode.M1_ONE_WAY, added_mass_coefficient=-0.1)
        )


# ---------------------------------------------------------------------------
# 3. Cited quantitative benchmark: Bouscasse (2013) floating box cross-check
# ---------------------------------------------------------------------------


def test_floating_box_benchmark_case_validation():
    with pytest.raises(ValueError, match="density_ratio"):
        FloatingBoxBenchmarkCase(
            benchmark_id="bad",
            title_ko="bad",
            citation=BOUSCASSE_2013_SOURCE,
            length_x=0.1,
            length_y=0.1,
            length_z=0.05,
            density_ratio=1.2,
            water_depth=0.4,
            basin_length=1.0,
            basin_width=1.0,
        )
    with pytest.raises(ValueError, match="initial_heave_offset"):
        FloatingBoxBenchmarkCase(
            benchmark_id="bad-offset",
            title_ko="bad-offset",
            citation=BOUSCASSE_2013_SOURCE,
            length_x=0.1,
            length_y=0.1,
            length_z=0.05,
            density_ratio=0.5,
            water_depth=0.4,
            basin_length=1.0,
            basin_width=1.0,
            initial_heave_offset=0.02,  # >= 0.5 * 0.5 * 0.05 = 0.0125
        )


def test_bouscasse_2013_floating_box_benchmark_accuracy_provenance_and_honesty():
    report = run_floating_box_benchmark(
        BOUSCASSE_2013_FLOATING_BOX,
        timestep_s=0.001,
        settle_duration_s=3.5,
        heave_duration_s=3.0,
        seed=0,
    )

    # V5 provenance: citation, analytic source, planet gravity, liquid density
    assert report.citation == BOUSCASSE_2013_SOURCE
    assert "Bouscasse" in report.citation.ref and "2013" in report.citation.ref
    assert report.citation.url == "https://www.spheric-sph.org/tests/test-12"
    assert report.analytic_source == ARCHIMEDES_HEAVE_SOURCE
    assert report.gravity == load_body("earth").gravity
    assert report.gravity.badge is Badge.CITE
    assert report.liquid_density == load_liquid("freshwater").density
    assert report.liquid_density.badge is Badge.CITE

    # Honest V1 / R-FL boundaries
    assert report.is_verdict is False
    assert report.banner_ko == RESEARCH_FLUID_BANNER_KO
    assert report.research_grade == "R-FL-0"
    assert report.out_of_scope == COUPLING_OUT_OF_SCOPE
    assert report.has_unexecuted_external_sph is True
    assert len(report.external_sph_slots) == 3
    for slot in report.external_sph_slots:
        assert slot.executed is False
        assert slot.status_tag == PENDING_VERIFICATION_TAG
        assert PENDING_VERIFICATION_TAG in slot.measured_summary
        assert PENDING_VERIFICATION_TAG in slot.rel_error_summary

    # L0 hydrostatics consistency (Bouscasse box: 0.10 x 0.10 x 0.05 m, rho_b/rho_w = 0.5 => d = 0.025 m)
    assert report.hydrostatics_check.floats is True
    assert report.hydrostatics_check.initially_stable is True
    assert report.hydrostatics_check.equilibrium_draft == pytest.approx(0.025, rel=1e-12)
    assert report.hydrostatics_check.freeboard == pytest.approx(0.025, rel=1e-12)

    # Quantitative error metrics
    by_id = {m.metric_id: m for m in report.metrics}
    assert set(by_id) == {
        "draft_l0_vs_analytic",
        "draft_fl03a_vs_analytic",
        "heave_period_no_added_mass",
        "heave_period_with_added_mass",
    }
    assert report.all_executed_within_threshold is True

    # Draft errors: L0 exact, MuJoCo FL-03a << 0.1% (and well below G2 5% gate)
    assert by_id["draft_l0_vs_analytic"].rel_error_pct is not None
    assert by_id["draft_l0_vs_analytic"].rel_error_pct < 1e-6
    assert by_id["draft_fl03a_vs_analytic"].rel_error_pct is not None
    assert by_id["draft_fl03a_vs_analytic"].rel_error_pct < 0.1
    assert by_id["draft_fl03a_vs_analytic"].threshold_pct == G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT

    # Heave periods: FL-03a without added mass matches Newman linear theory closely,
    # and FL-03c added mass measurably lengthens the heave period
    t0 = by_id["heave_period_no_added_mass"]
    ta = by_id["heave_period_with_added_mass"]
    assert t0.rel_error_pct is not None and t0.rel_error_pct < 0.5
    assert ta.rel_error_pct is not None and ta.rel_error_pct < 1.5
    assert t0.measured_value is not None and ta.measured_value is not None
    assert ta.measured_value > t0.measured_value * 1.1

    # Markdown report table contains both measured rows and [확인 필요] external SPH rows
    md = report.to_markdown_table()
    assert "Bouscasse" in md
    assert "B3-1" in md and "B3-2" in md
    assert PENDING_VERIFICATION_TAG in md


def test_bouscasse_benchmark_is_deterministic_and_planet_liquid_aware():
    r1 = run_floating_box_benchmark(
        BOUSCASSE_2013_FLOATING_BOX,
        timestep_s=0.002,
        settle_duration_s=2.0,
        heave_duration_s=2.0,
        seed=42,
    )
    r2 = run_floating_box_benchmark(
        BOUSCASSE_2013_FLOATING_BOX,
        timestep_s=0.002,
        settle_duration_s=2.0,
        heave_duration_s=2.0,
        seed=42,
    )
    assert r1.trajectory_hash == r2.trajectory_hash
    assert r1.metrics == r2.metrics

    # Cross-check Mars + seawater: draft is gravity-invariant (still 0.025 m),
    # while heave period scales as 1 / sqrt(g).
    mars_case = FloatingBoxBenchmarkCase(
        benchmark_id="B3-mars-seawater-check",
        title_ko="Bouscasse 기하 화성 중력·해수 교차 검증",
        citation=BOUSCASSE_2013_SOURCE,
        length_x=BOUSCASSE_2013_FLOATING_BOX.length_x,
        length_y=BOUSCASSE_2013_FLOATING_BOX.length_y,
        length_z=BOUSCASSE_2013_FLOATING_BOX.length_z,
        density_ratio=BOUSCASSE_2013_FLOATING_BOX.density_ratio,
        water_depth=BOUSCASSE_2013_FLOATING_BOX.water_depth,
        basin_length=BOUSCASSE_2013_FLOATING_BOX.basin_length,
        basin_width=BOUSCASSE_2013_FLOATING_BOX.basin_width,
        planet="mars",
        liquid_id="seawater",
        initial_heave_offset=BOUSCASSE_2013_FLOATING_BOX.initial_heave_offset,
    )
    r_mars = run_floating_box_benchmark(
        mars_case,
        timestep_s=0.002,
        settle_duration_s=5.0,
        heave_duration_s=4.0,
        seed=0,
    )
    assert r_mars.gravity == load_body("mars").gravity
    assert r_mars.liquid_density == load_liquid("seawater").density
    assert r_mars.all_executed_within_threshold is True

    m_earth = {m.metric_id: m for m in r1.metrics}
    m_mars = {m.metric_id: m for m in r_mars.metrics}
    # Gravity cancels in equilibrium draft
    assert m_mars["draft_fl03a_vs_analytic"].measured_value == pytest.approx(0.025, rel=1e-3)
    # T_mars / T_earth == sqrt(g_earth / g_mars) for identical geometry & density_ratio
    expected_ratio = math.sqrt(load_body("earth").gravity.value / load_body("mars").gravity.value)
    assert m_earth["heave_period_no_added_mass"].measured_value is not None
    assert m_mars["heave_period_no_added_mass"].measured_value is not None
    actual_ratio = (
        m_mars["heave_period_no_added_mass"].measured_value
        / m_earth["heave_period_no_added_mass"].measured_value
    )
    assert actual_ratio == pytest.approx(expected_ratio, rel=1e-2)
