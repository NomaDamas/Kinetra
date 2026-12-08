"""FL-05b deterministic fluid regression fixture tests: FloatingBoxFixture & SmallBoatFixture (#303).

Run with:
    uv run pytest packages/engine/tests/test_fluid_fixtures.py -q
    uv run pytest packages/engine/tests/test_fluid_fixtures.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q

Verifies:
1. Pinned analytic reference values (L0, `is_verdict = False`, never hardcoded gravity or liquid density):
   - Equilibrium draft `T_eq = rho_ratio * H`, freeboard `H - T_eq`, `KG`, `KB`, `BM_roll/pitch`, `GM_roll/pitch/min`,
     cross-checked against `kinetra_engine.fluid.hydrostatics.hydrostatics`.
   - Linear vertical heave oscillation periods without added mass, with full-submergence added mass, and with
     submerged-volume partial added mass, verified directly against real MuJoCo oscillation runs.
   - Terminal float / neutral / sink states (including deep-water sinking terminal speed `v_term` and
     bed-rest sinking state).
2. Real MuJoCo regression assertions for `FloatingBoxFixture` and `SmallBoatFixture`:
   - MuJoCo global medium stays off (`opt.density == 0`, `opt.viscosity == 0`); FL-03a/b/c/e forces drive motion.
   - `FloatingBoxFixture` floats upright at its analytic equilibrium draft (`GM > 0`), while a dense box sinks and
     a tall narrow box (`GM < 0`) is flagged unstable by L0 hydrostatics.
   - `SmallBoatFixture` floats stably on Earth seawater, advances past its forward waypoint under FL-03e
     underwater thruster propulsion, and converges to its closed-form steady-state cruise speed.
   - Changing liquid (`freshwater` vs `seawater`) or thruster force (`command=0` vs `1`) demonstrably changes
     trajectory hashes and observable motion (catches force-model regressions).
3. Determinism & persisted `data/fixtures/` baseline pinning:
   - Repeated MuJoCo runs produce bit-for-bit identical SHA-256 trajectory hashes and matching `PlatformTag`s.
   - Both `data/fixtures/floating_box_earth_sea.json` and `data/fixtures/small_boat_earth_sea.json` load cleanly,
     match their pinned analytic references and `definition_hash`, and reproduce their pinned trajectory hashes on
     matching platforms.
"""

from __future__ import annotations

import math

import pytest

from kinetra_core import (
    PlatformTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    load_body,
    load_liquid,
    project_hash,
)
from kinetra_engine.compiler import build_body_tree
from kinetra_engine.fluid.added_mass import ADDED_MASS_LABEL
from kinetra_engine.fluid.buoyancy import BUOYANCY_LABEL
from kinetra_engine.fluid.fixtures import (
    FLUID_FIXTURES_DIR,
    FLUID_FIXTURES_OUT_OF_SCOPE,
    FloatingBoxFixture,
    SmallBoatFixture,
    load_fluid_fixture,
)
from kinetra_engine.fluid.hydrostatics import HYDROSTATICS_GRADE, WARNING_CAPSIZE, WARNING_SINKS, hydrostatics
from kinetra_engine.fluid.thruster import UNDERWATER_THRUSTER_LABEL
from kinetra_engine.fluid.water_drag import WATER_DRAG_LABEL


# ---------------------------------------------------------------------------
# 1. Pinned analytic reference values (L0, no hardcoded g or rho_liquid)
# ---------------------------------------------------------------------------


def test_floating_box_analytic_reference_matches_closed_form_and_hydrostatics():
    """FloatingBoxFixture analytic draft, freeboard, GM, heave periods, and L0 hydrostatics match hand formulas."""
    box = FloatingBoxFixture()
    ref = box.analytic_reference()

    earth_g = load_body("earth").gravity.value
    seawater_rho = load_liquid("seawater").density.value

    assert ref.grade == HYDROSTATICS_GRADE
    assert ref.is_verdict is False
    assert ref.gravity_m_s2 == earth_g
    assert ref.liquid_density_kg_m3 == seawater_rho
    assert ref.hull_density_kg_m3 == pytest.approx(0.5 * seawater_rho, rel=1e-12)
    assert ref.terminal_state == "float"

    # Exact closed-form equilibrium draft, freeboard, KG, KB, BM, GM for L=1.0, B=0.8, H=0.5, rho_ratio=0.5
    assert ref.equilibrium_draft_m == pytest.approx(0.25, abs=1e-12)
    assert ref.freeboard_m == pytest.approx(0.25, abs=1e-12)
    assert ref.equilibrium_center_z_m == pytest.approx(box.surface_elevation_m, abs=1e-12)
    assert ref.kg_m == pytest.approx(0.25, abs=1e-12)
    assert ref.kb_m == pytest.approx(0.125, abs=1e-12)
    expected_bm_roll = (0.8**2) / (12.0 * 0.25)
    expected_bm_pitch = (1.0**2) / (12.0 * 0.25)
    assert ref.bm_roll_m == pytest.approx(expected_bm_roll, rel=1e-12)
    assert ref.bm_pitch_m == pytest.approx(expected_bm_pitch, rel=1e-12)
    assert ref.gm_roll_m == pytest.approx(0.125 + expected_bm_roll - 0.25, rel=1e-12)
    assert ref.gm_pitch_m == pytest.approx(0.125 + expected_bm_pitch - 0.25, rel=1e-12)
    assert ref.gm_min_m == pytest.approx(ref.gm_roll_m, rel=1e-12)
    assert ref.gm_min_m > 0.0
    assert ref.initially_stable is True

    # Heave stiffness & periods: T_full > T_partial > T_no_added_mass
    assert ref.heave_stiffness_n_m == pytest.approx(seawater_rho * earth_g * (1.0 * 0.8), rel=1e-12)
    assert ref.heave_period_no_added_mass_s is not None
    assert ref.heave_period_partial_added_mass_s is not None
    assert ref.heave_period_full_added_mass_s is not None
    assert ref.heave_period_full_added_mass_s > ref.heave_period_partial_added_mass_s > ref.heave_period_no_added_mass_s
    assert ref.terminal_sink_speed_m_s is None

    # Exact cross-check against FL-03d hydrostatics(tree, water)
    tree = build_body_tree(box.build_project())
    check = hydrostatics(tree, water=box.water_column())
    assert check.is_verdict is False
    assert check.floats is True
    assert check.initially_stable is True
    assert check.equilibrium_draft == pytest.approx(ref.equilibrium_draft_m, rel=1e-9)
    assert check.freeboard == pytest.approx(ref.freeboard_m, rel=1e-9)
    assert check.gm_roll == pytest.approx(ref.gm_roll_m, rel=1e-9)
    assert check.gm_pitch == pytest.approx(ref.gm_pitch_m, rel=1e-9)
    assert check.gm_min == pytest.approx(ref.gm_min_m, rel=1e-9)


def test_small_boat_analytic_reference_matches_closed_form_and_hydrostatics():
    """SmallBoatFixture analytic draft, GM, heave period, and steady cruise speed match closed-form physics."""
    boat = SmallBoatFixture()
    ref = boat.analytic_reference()

    seawater_rho = load_liquid("seawater").density.value
    assert ref.grade == HYDROSTATICS_GRADE
    assert ref.is_verdict is False
    assert ref.liquid_density_kg_m3 == seawater_rho
    assert ref.terminal_state == "float"
    assert ref.equilibrium_draft_m == pytest.approx(0.45 * 0.4, abs=1e-12)
    assert ref.freeboard_m == pytest.approx(0.55 * 0.4, abs=1e-12)
    expected_bm_roll = (boat.beam_m**2) / (12.0 * ref.equilibrium_draft_m)
    expected_bm_pitch = (boat.length_m**2) / (12.0 * ref.equilibrium_draft_m)
    assert ref.gm_roll_m == pytest.approx(ref.kb_m + expected_bm_roll - ref.kg_m, rel=1e-12)
    assert ref.gm_pitch_m == pytest.approx(ref.kb_m + expected_bm_pitch - ref.kg_m, rel=1e-12)
    assert ref.gm_roll_m > 0.25
    assert ref.gm_pitch_m > 0.90
    assert ref.initially_stable is True
    assert ref.propeller_thrust_n == pytest.approx(boat.thrust_n, abs=1e-12)
    assert ref.steady_surge_speed_m_s is not None and ref.steady_surge_speed_m_s > 0.5

    tree = build_body_tree(boat.build_project())
    check = hydrostatics(tree, water=boat.water_column())
    assert check.floats is True
    assert check.initially_stable is True
    assert check.equilibrium_draft == pytest.approx(ref.equilibrium_draft_m, rel=1e-9)
    assert check.gm_min == pytest.approx(ref.gm_min_m, rel=1e-9)


# ---------------------------------------------------------------------------
# 2. Real MuJoCo regression assertions: FloatingBoxFixture
# ---------------------------------------------------------------------------


def test_floating_box_mujoco_regression_draft_stability_and_determinism():
    """FloatingBoxFixture rises from basin floor, floats upright at analytic draft, and is bit-for-bit deterministic."""
    box = FloatingBoxFixture()
    res_a = box.run_mujoco()
    res_b = box.run_mujoco()

    box.assert_regression(res_a)
    assert res_a.trajectory_hash == res_b.trajectory_hash
    assert res_a.definition_hash == res_b.definition_hash
    assert res_a.final_position_m == res_b.final_position_m
    assert BUOYANCY_LABEL in res_a.model_labels
    assert WATER_DRAG_LABEL in res_a.model_labels
    assert ADDED_MASS_LABEL in res_a.model_labels
    assert res_a.out_of_scope == FLUID_FIXTURES_OUT_OF_SCOPE


def test_floating_box_mujoco_heave_period_matches_analytic_with_and_without_added_mass():
    """Undamped MuJoCo heave periods match closed-form analytic periods without, with full, and with partial added mass."""
    box = FloatingBoxFixture()
    ref = box.analytic_reference()
    assert ref.heave_period_no_added_mass_s is not None
    assert ref.heave_period_full_added_mass_s is not None
    assert ref.heave_period_partial_added_mass_s is not None

    h_off = box.run_heave_oscillation(added_mass_enabled=False, duration_s=8.0)
    h_full = box.run_heave_oscillation(added_mass_enabled=True, added_mass_mode="full_submergence", duration_s=8.0)
    h_part = box.run_heave_oscillation(added_mass_enabled=True, added_mass_mode="submerged_volume", duration_s=8.0)

    assert h_off.measured_heave_period_s == pytest.approx(ref.heave_period_no_added_mass_s, rel=2e-3)
    assert h_full.measured_heave_period_s == pytest.approx(ref.heave_period_full_added_mass_s, rel=2e-3)
    assert h_part.measured_heave_period_s == pytest.approx(ref.heave_period_partial_added_mass_s, rel=5e-3)
    assert ADDED_MASS_LABEL not in h_off.model_labels
    assert ADDED_MASS_LABEL in h_full.model_labels
    assert h_full.measured_heave_period_s > h_part.measured_heave_period_s > h_off.measured_heave_period_s


def test_floating_box_terminal_sink_state_terminal_speed_and_capsize_precheck():
    """Heavy box sinks to terminal state with analytic terminal velocity; tall narrow box triggers L0 GM < 0 warning."""
    # (a) Bed-rest sinking box stays submerged on basin floor
    sink_bed = FloatingBoxFixture(
        fixture_id="sinking-box-bed",
        hull_density_ratio=1.35,
        duration_s=2.0,
    )
    sink_ref = sink_bed.analytic_reference()
    assert sink_ref.terminal_state == "sink"
    assert sink_ref.equilibrium_draft_m is None
    assert sink_ref.terminal_sink_speed_m_s is not None and sink_ref.terminal_sink_speed_m_s > 0.0

    bed_res = sink_bed.run_mujoco()
    sink_bed.assert_regression(bed_res)
    assert bed_res.terminal_state == "sink"
    assert bed_res.hydrostatic_check.has_sinking_warning is True
    assert any(w.headline == WARNING_SINKS for w in bed_res.hydrostatic_check.warnings)

    # (b) Deep-water sinking box reaches analytic terminal velocity v_term = sqrt(2*(rho_b - rho_w)*V*g / (rho_w*CdA))
    sink_deep = FloatingBoxFixture(
        fixture_id="sinking-box-deep",
        hull_density_ratio=1.35,
        surface_elevation_m=10.0,
        basin_depth_m=10.0,
        duration_s=5.0,
    )
    deep_ref = sink_deep.analytic_reference()
    deep_res = sink_deep.run_mujoco(initial_z_override_m=9.0, disable_contacts=True)
    assert deep_ref.terminal_sink_speed_m_s is not None
    assert -deep_res.final_velocity_m_s[2] == pytest.approx(deep_ref.terminal_sink_speed_m_s, rel=0.02)

    # (c) Tall narrow buoyant box has negative metacentric height GM_roll < 0 and emits L0 capsize warning
    tall_narrow = FloatingBoxFixture(
        fixture_id="tall-narrow-unstable-box",
        length_m=1.0,
        beam_m=0.3,
        height_m=1.0,
        hull_density_ratio=0.5,
        duration_s=1.0,
    )
    tall_ref = tall_narrow.analytic_reference()
    assert tall_ref.terminal_state == "float"
    assert tall_ref.gm_roll_m < 0.0
    assert tall_ref.initially_stable is False
    tall_check = hydrostatics(build_body_tree(tall_narrow.build_project()), water=tall_narrow.water_column())
    assert tall_check.has_capsize_warning is True
    assert any(w.headline == WARNING_CAPSIZE for w in tall_check.warnings)


# ---------------------------------------------------------------------------
# 3. Real MuJoCo regression assertions: SmallBoatFixture
# ---------------------------------------------------------------------------


def test_small_boat_mujoco_regression_propulsion_cruise_speed_and_determinism():
    """SmallBoatFixture floats stably, advances under FL-03e thruster, converges to steady speed, and is deterministic."""
    boat = SmallBoatFixture()
    ref = boat.analytic_reference()

    res_a = boat.run_mujoco()
    res_b = boat.run_mujoco()
    boat.assert_regression(res_a)
    assert res_a.trajectory_hash == res_b.trajectory_hash
    assert res_a.final_position_m == res_b.final_position_m
    assert UNDERWATER_THRUSTER_LABEL in res_a.model_labels

    # Unpowered control (command=0) stays near x = 0 and produces a different trajectory hash
    idle_res = boat.run_mujoco(command=0.0, duration_s=2.0)
    assert abs(idle_res.forward_displacement_m) < 1e-3
    assert idle_res.trajectory_hash != res_a.trajectory_hash

    # Steady-state forward cruise speed at equilibrium waterline matches closed-form v_cruise = sqrt(2*T / (rho_eff*CdA))
    assert ref.equilibrium_center_z_m is not None
    assert ref.steady_surge_speed_m_s is not None
    cruise_res = boat.run_mujoco(initial_z_override_m=ref.equilibrium_center_z_m, duration_s=15.0)
    assert cruise_res.final_velocity_m_s[0] == pytest.approx(ref.steady_surge_speed_m_s, rel=0.02)


def test_fluid_fixtures_detect_liquid_density_and_added_mass_changes():
    """Switching liquid (seawater vs freshwater) or toggling added mass changes trajectory hashes and dynamics."""
    box_sea = FloatingBoxFixture(liquid_id="seawater", duration_s=2.0)
    box_fresh = FloatingBoxFixture(liquid_id="freshwater", duration_s=2.0)

    sea_res = box_sea.run_mujoco()
    fresh_res = box_fresh.run_mujoco()
    assert sea_res.definition_hash != fresh_res.definition_hash
    assert sea_res.trajectory_hash != fresh_res.trajectory_hash

    no_am_res = box_sea.run_mujoco(added_mass_enabled=False)
    assert no_am_res.trajectory_hash != sea_res.trajectory_hash
    assert ADDED_MASS_LABEL not in no_am_res.model_labels


# ---------------------------------------------------------------------------
# 4. Persisted `data/fixtures/` JSON baselines (issue #303 DoD)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "fixture_file, fixture_obj",
    [
        ("floating_box_earth_sea.json", FloatingBoxFixture()),
        ("small_boat_earth_sea.json", SmallBoatFixture()),
    ],
)
def test_persisted_data_fixtures_match_pinned_analytic_refs_and_trajectory_hashes(fixture_file, fixture_obj):
    """Persisted `data/fixtures/` JSON files load cleanly and reproduce pinned analytic references & trajectory hashes."""
    assert (FLUID_FIXTURES_DIR / fixture_file).is_file()
    loaded = load_fluid_fixture(fixture_file)
    ref = fixture_obj.analytic_reference()

    assert loaded.fixture_id == fixture_obj.fixture_id
    assert loaded.water.liquid_id == "seawater"
    assert loaded.water.density == load_liquid("seawater").density.value
    assert loaded.project.world.planet == "earth"
    assert project_hash(loaded.project) == loaded.baseline["definition_hash"]

    # Pinned analytic reference matches live calculation
    assert loaded.analytic_reference["equilibrium_draft_m"] == pytest.approx(ref.equilibrium_draft_m, rel=1e-12)
    assert loaded.analytic_reference["gm_roll_m"] == pytest.approx(ref.gm_roll_m, rel=1e-12)
    assert loaded.analytic_reference["gm_pitch_m"] == pytest.approx(ref.gm_pitch_m, rel=1e-12)
    assert loaded.analytic_reference["heave_period_full_added_mass_s"] == pytest.approx(
        ref.heave_period_full_added_mass_s, rel=1e-12
    )
    assert loaded.analytic_reference["terminal_state"] == ref.terminal_state
    assert loaded.analytic_reference["is_verdict"] is False

    # Real MuJoCo run matches pinned trajectory hash on matching platform (H1/H2 contract)
    res = fixture_obj.run_mujoco()
    fixture_obj.assert_regression(res)
    pinned_evidence = TrajectoryEvidence(
        hash=loaded.baseline["engine_trajectory_hash"],
        platform=PlatformTag.model_validate(loaded.baseline["engine_platform"]),
    )
    live_evidence = TrajectoryEvidence(hash=res.trajectory_hash, platform=res.platform)
    cmp = compare_trajectories(pinned_evidence, live_evidence)
    assert cmp in (TrajectoryComparison.MATCH, TrajectoryComparison.NOT_COMPARABLE)
    if cmp is TrajectoryComparison.MATCH:
        assert res.trajectory_hash == loaded.baseline["engine_trajectory_hash"]
    assert res.mean_tail_draft_m == pytest.approx(loaded.baseline["mean_tail_draft_m"], abs=1e-3)
    assert res.forward_displacement_m == pytest.approx(loaded.baseline["forward_displacement_m"], abs=1e-3)


def test_fluid_fixture_parameter_validation_rejects_invalid_inputs():
    with pytest.raises(ValueError, match="length_m"):
        FloatingBoxFixture(length_m=0.0)
    with pytest.raises(ValueError, match="hull_density_ratio"):
        FloatingBoxFixture(hull_density_ratio=-0.5)
    with pytest.raises(ValueError, match="thrust_n"):
        SmallBoatFixture(thrust_n=0.0)
