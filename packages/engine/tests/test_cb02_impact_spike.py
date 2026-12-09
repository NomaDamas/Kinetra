"""Tests for [CB-02] high-speed rigid-body impact & tunneling stability spike (`kinetra_engine.pvp.impact_spike`).

Verifies with real MuJoCo 4.0 runs:
1. Safety-line & honest non-verdict labels on every spike report (no weapon ballistics / chemistry / warhead).
2. Full DoD measurement grid (masses 0.1/1/10 kg, speeds 50/200/800 m/s, plate thicknesses 10/50 mm) across
   timesteps/substeps and contact-stiffness regimes, distinguishing geometric miss vs soft-contact pass-through.
3. Impulse-momentum theorem and free-plate momentum conservation + kinetic-energy passivity.
4. Mass-scaling linearity of contact impulse & peak force.
5. Breakable-plate weld release bit-for-bit determinism with full H1 8-component `PlatformTag` (`compare_trajectories == MATCH`).
6. Timestep sensitivity contrast: peak instantaneous contact force diverges (~1/dt) while 0.02 s fixed-window mean
   contact force stays stable.
7. Countermeasures: analytic continuous swept sphere-vs-AABB TOI catches 100% of geometric misses; stiff contact +
   40x substeps eliminates tunneling up to 800 m/s on both 10 mm and 50 mm plates.
8. Research report presence and zero forbidden gravity/density literals.
"""

from __future__ import annotations

from pathlib import Path

import pytest

from kinetra_core import PlatformTag, TrajectoryComparison, compare_trajectories
from kinetra_engine.pvp.impact_spike import (
    DEFAULT_MASSES_KG,
    DEFAULT_SPEEDS_M_S,
    DEFAULT_THICKNESSES_M,
    SPIKE_NON_VERDICT_LABEL,
    ContactRegime,
    TunnelingCause,
    probe_safe_speed_limit,
    required_substeps_for_no_geometric_miss,
    run_cb02_impact_spike,
    run_free_plate_conservation,
    run_joint_break_stability,
    run_single_impact_trial,
    run_tunneling_grid,
    swept_sphere_box_toi,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL

REPO_ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture(scope="module")
def full_spike_report():
    """Run the full real MuJoCo CB-02 spike once for the module."""
    return run_cb02_impact_spike(seed=0, phase_count=3, repeat_count=3)


def test_cb02_full_report_labels_platform_tag_and_grid_coverage(full_spike_report):
    report = full_spike_report
    assert report.issue == "CB-02 #312"
    assert report.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert report.scope_label == SPIKE_NON_VERDICT_LABEL
    assert report.seed == 0
    assert report.wall_time_s > 0.0

    # H1 PlatformTag carries all 8 components from real MuJoCo 4.0
    tag = report.reference_platform
    assert isinstance(tag, PlatformTag)
    assert tag.engine.name == "mujoco"
    assert tag.engine.version.startswith("4.")
    assert tag.threads.physics == 1 and tag.threads.solver == 1
    assert tag.compute.timestep_s == pytest.approx(0.002)

    # Full DoD grid coverage: 3 masses x 3 speeds x 2 thicknesses x 5 (dt, substeps) = 90 rows per regime
    expected_rows = len(DEFAULT_MASSES_KG) * len(DEFAULT_SPEEDS_M_S) * len(DEFAULT_THICKNESSES_M) * 5
    assert len(report.default_regime_grid) == expected_rows
    assert len(report.stiff_regime_grid) == expected_rows
    assert {r.mass_kg for r in report.default_regime_grid} == set(DEFAULT_MASSES_KG)
    assert {r.speed_m_s for r in report.default_regime_grid} == set(DEFAULT_SPEEDS_M_S)
    assert {r.plate_thickness_m for r in report.default_regime_grid} == set(DEFAULT_THICKNESSES_M)


def test_cb02_default_solref_exposes_both_geometric_miss_and_soft_passthrough(full_spike_report):
    """Kinetra default solref='0.02 1' tunnels across all 50/200/800 m/s cells even with 40x substeps."""
    cm = full_spike_report.countermeasures
    assert cm.baseline_total_cells == 18
    assert cm.baseline_tunneled_cells == 18
    assert cm.substep_only_tunneled_cells == 18

    causes = {t.cause for r in full_spike_report.default_regime_grid for t in r.trials}
    assert TunnelingCause.GEOMETRIC_MISS in causes
    assert TunnelingCause.SOFT_CONTACT_PASSTHROUGH in causes

    # At 40x substep (h=0.05 ms), geometric misses disappear but soft-contact pass-through remains
    sub40_default = [r for r in full_spike_report.default_regime_grid if r.substeps_per_tick == 40]
    assert all(r.geometric_miss_count == 0 for r in sub40_default)
    assert all(r.soft_passthrough_count == r.phase_count for r in sub40_default)


def test_cb02_stiff_contact_plus_substeps_eliminates_tunneling_to_800_m_s(full_spike_report):
    """Stiff contact (solref='0.0001 1') + 40x substeps (h=0.05 ms) eliminates tunneling on all 18 cells."""
    cm = full_spike_report.countermeasures
    assert cm.substep_plus_stiff_tunneled_cells == 0
    assert cm.safe_speed_limit_stiff_substep_m_s >= 800.0
    assert cm.safe_speed_limit_kinetra_default_m_s < 50.0

    sub40_stiff = [r for r in full_spike_report.stiff_regime_grid if r.substeps_per_tick == 40]
    assert len(sub40_stiff) == 18
    for row in sub40_stiff:
        assert row.tunneled_count == 0
        assert row.tunneling_rate == 0.0
        assert all(t.cause is TunnelingCause.STOPPED for t in row.trials)
        # Impulse-momentum theorem holds to machine precision
        assert row.max_impulse_momentum_residual_rel < 1e-12
        # Passive collision: no artificial kinetic energy gain
        assert row.max_kinetic_energy_ratio <= 1.0 + 1e-9


def test_cb02_mass_scaling_linearity_on_non_tunneling_grid(full_spike_report):
    """Contact impulse and peak force scale linearly across masses 0.1, 1.0, 10.0 kg."""
    rows = {
        (r.plate_thickness_m, r.speed_m_s, r.mass_kg): r
        for r in full_spike_report.stiff_regime_grid
        if r.substeps_per_tick == 40
    }
    for thick in DEFAULT_THICKNESSES_M:
        for speed in DEFAULT_SPEEDS_M_S:
            r01 = rows[(thick, speed, 0.1)]
            r1 = rows[(thick, speed, 1.0)]
            r10 = rows[(thick, speed, 10.0)]
            assert r1.mean_impulse_n_s == pytest.approx(10.0 * r01.mean_impulse_n_s, rel=1e-6)
            assert r10.mean_impulse_n_s == pytest.approx(10.0 * r1.mean_impulse_n_s, rel=1e-6)
            assert r1.max_peak_force_n == pytest.approx(10.0 * r01.max_peak_force_n, rel=1e-6)
            assert r10.max_peak_force_n == pytest.approx(10.0 * r1.max_peak_force_n, rel=1e-6)


def test_cb02_free_plate_momentum_conservation_and_energy_passivity(full_spike_report):
    """Two-body free-plate impacts conserve linear momentum and never inject kinetic energy."""
    rows = full_spike_report.free_plate_conservation
    assert len(rows) == 12
    for row in rows:
        assert row.momentum_residual_rel < 1e-12
        assert row.energy_passive is True
        assert row.kinetic_energy_ratio <= 1.0 + 1e-9
    # At 40x substeps (h=0.05 ms), all speeds 50/200/800 m/s stop without tunneling and transfer momentum to plate
    sub40 = [r for r in rows if r.substeps_per_tick == 40]
    assert len(sub40) == 3
    for row in sub40:
        assert row.tunneled is False
        assert row.had_contact is True
        assert row.plate_final_vx_m_s > 0.0
        assert row.contact_impulse_n_s > 0.0


def test_cb02_joint_break_determinism_h1_platform_tag_and_window_stability(full_spike_report):
    """Breakable weld release repeats bit-for-bit with H1 PlatformTag; windowed force beats instantaneous."""
    b_def = full_spike_report.break_stability_kinetra_default
    b_stiff = full_spike_report.break_stability_stiff

    for rep in (b_def, b_stiff):
        assert rep.all_repeats_deterministic is True
        assert len(rep.rows) == 4
        for row in rep.rows:
            assert row.broken is True
            assert row.break_time_s is not None and row.break_time_s > 0.0
            assert row.break_load_n is not None and row.break_load_n > row.threshold_n
            assert row.all_hashes_match is True
            assert row.comparison is TrajectoryComparison.MATCH
            assert row.evidence.hash.startswith("sha256:")
            assert row.evidence.platform.compute.timestep_s == pytest.approx(row.internal_timestep_s)

        # Windowed force spread across timesteps must be strictly smaller than instantaneous peak spread
        assert rep.window_contact_force_spread_rel < rep.instant_contact_force_spread_rel
        assert rep.window_joint_force_spread_rel < rep.instant_joint_force_spread_rel

    # Under stiff high-speed impact, instantaneous peak diverges drastically (>5x) while 0.02 s window stays tight
    assert b_stiff.instant_contact_force_spread_rel > 5.0
    assert b_stiff.window_contact_force_spread_rel < 0.15

    # Different timesteps carry different H1 PlatformTags -> compare_trajectories must return NOT_COMPARABLE
    cmp_diff_dt = compare_trajectories(b_stiff.rows[0].evidence, b_stiff.rows[1].evidence)
    assert cmp_diff_dt is TrajectoryComparison.NOT_COMPARABLE


def test_cb02_swept_sphere_box_toi_countermeasure_catches_all_high_speed_hits(full_spike_report):
    """Analytic continuous swept sphere-vs-AABB pre-check catches 100% of grid pass-throughs and misses non-hits."""
    assert full_spike_report.countermeasures.swept_toi_missed_cells == 0
    for row in full_spike_report.default_regime_grid:
        assert row.swept_toi_detected_count == row.phase_count

    # Direct unit checks for swept_sphere_box_toi
    hit = swept_sphere_box_toi(
        start_pos=(-1.0, 0.0, 0.0),
        end_pos=(1.0, 0.0, 0.0),
        sphere_radius=0.025,
        box_center=(0.0, 0.0, 0.0),
        box_half_extents=(0.005, 1.0, 1.0),
    )
    assert hit.hit is True
    assert hit.toi_fraction is not None
    # Front contact face at x = -(0.005 + 0.025) = -0.030 => t = (-0.030 - (-1.0)) / 2.0 = 0.485
    assert hit.toi_fraction == pytest.approx(0.485, abs=1e-9)
    assert hit.normal == (-1.0, 0.0, 0.0)

    # Parallel miss outside y-extent
    miss = swept_sphere_box_toi(
        start_pos=(-1.0, 2.0, 0.0),
        end_pos=(1.0, 2.0, 0.0),
        sphere_radius=0.025,
        box_center=(0.0, 0.0, 0.0),
        box_half_extents=(0.005, 1.0, 1.0),
    )
    assert miss.hit is False
    assert miss.toi_fraction is None

    # Analytic substep calculator sanity
    assert required_substeps_for_no_geometric_miss(800.0, 0.010, 0.025, 0.002, safety_factor=2.0) == 54
    assert required_substeps_for_no_geometric_miss(10.0, 0.050, 0.025, 0.002, safety_factor=2.0) == 1


def test_cb02_safe_speed_limit_and_validation_errors():
    safe_default = probe_safe_speed_limit(
        plate_thickness_m=0.010,
        public_timestep_s=0.002,
        substeps_per_tick=1,
        regime=ContactRegime.KINETRA_DEFAULT,
        candidate_speeds_m_s=(2.0, 4.0, 10.0, 50.0),
        phase_count=2,
        seed=0,
    )
    assert safe_default == 4.0

    with pytest.raises(ValueError, match="substeps_per_tick"):
        run_single_impact_trial(
            mass_kg=1.0,
            speed_m_s=50.0,
            plate_thickness_m=0.01,
            public_timestep_s=0.002,
            substeps_per_tick=0,
        )

    with pytest.raises(ValueError, match="repeat_count"):
        run_joint_break_stability(repeat_count=1)

    with pytest.raises(ValueError, match="phase_count"):
        run_tunneling_grid(masses_kg=(1.0,), speeds_m_s=(50.0,), thicknesses_m=(0.01,), phase_count=0)

    with pytest.raises(ValueError, match="sphere_radius"):
        swept_sphere_box_toi((0, 0, 0), (1, 0, 0), -0.1, (0.5, 0, 0), (0.1, 0.1, 0.1))


def test_cb02_research_report_exists_and_contains_required_evidence():
    report_path = REPO_ROOT / "docs" / "research" / "cb02-impact-spike.md"
    assert report_path.is_file(), f"Missing CB-02 research report at {report_path}"
    text = report_path.read_text(encoding="utf-8")
    assert "게임 물리입니다. 실제 무기의 성능이 아닙니다" in text
    assert "solref" in text
    assert "PlatformTag" in text
    assert "swept_sphere_box_toi" in text
    assert "engine.md" in text
    assert "[확인 필요]" in text  # Jolt side honestly marked [확인 필요]
    # Safety line: no forbidden weapon-chemistry or warhead terms advocated
    for forbidden in ("화약 배합", "탄두 설계", "신관 설계"):
        assert forbidden not in text
