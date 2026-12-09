"""Tests for [CB-05a] high-speed rigid-body impact stabilization (`kinetra_engine.pvp.impact_stabilizer`).

Matches Issue #320 verification command: `uv run pytest packages/engine -q -k fast_contact`
as well as direct invocation `uv run pytest packages/engine/tests/test_impact_stabilizer.py -q`.

Verifies with real MuJoCo 4.0 simulations:
1. Full speed x thickness x mass verification grid (up to CB-02 300 m/s ceiling, 10/25/50 mm plates,
   0.1/1.0/10.0 kg masses, multiple phase offsets): **zero tunneling (0/N)** and **100% H1 PlatformTag
   repeated-run SHA-256 hash agreement** (`compare_trajectories == MATCH`).
2. Swept sphere-vs-OBB TOI pre-check accuracy on axis-aligned and rotated plates (including moving
   target plates and non-impact misses).
3. Adaptive substepping triggers ONLY on proximity/contact ticks while cruise ticks stay at 1 step/tick,
   measuring and recording runtime overhead vs unstabilized baseline and global fixed substepping.
4. Stiff-contact regime guard (`enforce_stiff_contact_regime`): auto-upgrades soft `solref="0.02 1"`
   models to CB-02 stiff contact when enabled, or rejects soft models with `ContactStiffnessViolationError`
   when `auto_apply_stiff_solref=False`.
5. CB-02 speed cap guard: rejects speeds above `max_speed_m_s` with `SpeedCapViolationError`, and integrates
   cleanly with CB-04b `LauncherSpec` / `ProjectileSpec` (`apply_launch_impulse`).
6. Exact 3D impulse-momentum theorem (`|J - delta_p| / p0 < 1e-12`), two-body free-plate linear momentum
   conservation & kinetic-energy passivity, oblique impacts, and planetary gravity loaded via
   `kinetra_core.load_body` (zero hardcoded gravity/density literals).
"""

from __future__ import annotations

import math

import mujoco
import numpy as np
import pytest

from kinetra_core import (
    Badge,
    PlatformTag,
    Quantity,
    Source,
    TrajectoryComparison,
    Unit,
    compare_trajectories,
    load_body,
)
from kinetra_engine.pvp.impact_spike import (
    DEFAULT_SPHERE_RADIUS_M,
    KINETRA_DEFAULT_CONDIM,
    KINETRA_DEFAULT_SOLIMP,
    KINETRA_DEFAULT_SOLREF,
    ContactRegime,
    TunnelingCause,
)
from kinetra_engine.pvp.impact_stabilizer import (
    DEFAULT_STABILIZED_MASS_GRID_KG,
    DEFAULT_STABILIZED_SPEED_GRID_M_S,
    DEFAULT_STABILIZED_THICKNESS_GRID_M,
    STABILIZER_MODEL_LABEL,
    ContactStiffnessViolationError,
    ImpactStabilizer,
    ImpactStabilizerConfig,
    ImpactStabilizerError,
    SpeedCapViolationError,
    compute_adaptive_substeps,
    enforce_stiff_contact_regime,
    measure_stabilization_overhead,
    run_stabilized_impact,
    run_stabilized_verification_grid,
    swept_sphere_oriented_box_toi,
)
from kinetra_engine.pvp.launcher import (
    CB02_MAX_LAUNCH_SPEED_M_S,
    DEFAULT_TUNNELING_LIMIT,
    apply_launch_impulse,
    build_launcher_projectile_mjcf,
    default_launcher_spec,
    default_projectile_spec,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL


@pytest.fixture(scope="module")
def full_fast_contact_grid_report():
    """Run the CB-05a verification grid once for the module with real MuJoCo 4.0."""
    return run_stabilized_verification_grid(
        masses_kg=DEFAULT_STABILIZED_MASS_GRID_KG,
        speeds_m_s=DEFAULT_STABILIZED_SPEED_GRID_M_S,
        thicknesses_m=DEFAULT_STABILIZED_THICKNESS_GRID_M,
        sphere_radius_m=DEFAULT_SPHERE_RADIUS_M,
        phase_count=3,
        repeat_count=3,
        seed=0,
    )


# ---------------------------------------------------------------------------
# 1. Full DoD verification grid: 0 tunneling & 100% H1 repeat hash determinism
# ---------------------------------------------------------------------------


def test_fast_contact_grid_zero_tunneling_and_deterministic_h1_hashes(full_fast_contact_grid_report):
    report = full_fast_contact_grid_report

    assert report.issue == "CB-05a #320"
    assert report.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert report.model_label == STABILIZER_MODEL_LABEL
    assert report.seed == 0
    assert report.wall_time_s > 0.0

    # H1 8-component PlatformTag from real MuJoCo 4.0
    tag = report.reference_platform
    assert isinstance(tag, PlatformTag)
    assert tag.engine.name == "mujoco"
    assert tag.engine.version.startswith("4.")
    assert tag.threads.physics == 1 and tag.threads.solver == 1
    assert tag.compute.timestep_s == pytest.approx(0.002)

    # Full grid coverage: 3 masses x 5 speeds x 3 thicknesses = 45 cells x 3 phases = 135 trials
    expected_cells = (
        len(DEFAULT_STABILIZED_MASS_GRID_KG)
        * len(DEFAULT_STABILIZED_SPEED_GRID_M_S)
        * len(DEFAULT_STABILIZED_THICKNESS_GRID_M)
    )
    assert len(report.cells) == expected_cells
    assert report.total_trials == expected_cells * 3

    # DoD item 1 & 2: zero tunneling across every allowed speed/thickness/mass/phase point
    assert report.total_tunneled == 0
    assert report.all_cells_zero_tunneling is True
    assert report.all_cells_deterministic is True
    assert report.all_energy_passive is True
    assert report.max_impulse_momentum_residual_rel < 1e-12

    for cell in report.cells:
        assert cell.tunneled_count == 0
        assert cell.tunneling_rate == 0.0
        assert cell.contact_detected_count == cell.phase_count
        assert cell.swept_triggered_count == cell.phase_count
        assert cell.all_hashes_match is True
        assert cell.comparison is TrajectoryComparison.MATCH
        assert cell.all_energy_passive is True
        assert cell.max_impulse_momentum_residual_rel < 1e-12
        for run in cell.runs:
            assert run.tunneled is False
            assert run.had_contact is True
            assert run.cause is TunnelingCause.STOPPED
            assert run.final_x_m <= cell.plate_thickness_m / 2.0 + cell.sphere_radius_m


def test_fast_contact_thin_5mm_plate_and_small_radius_up_to_speed_cap():
    """Adaptive substep scaling handles even thin 5 mm plates and smaller 10 mm radius spheres at 300 m/s."""
    for thickness_m in (0.005, 0.010):
        for radius_m in (0.010, 0.025):
            for phase in (0.0, 0.37, 0.79):
                run = run_stabilized_impact(
                    mass_kg=0.5,
                    speed_m_s=CB02_MAX_LAUNCH_SPEED_M_S,
                    plate_thickness_m=thickness_m,
                    sphere_radius_m=radius_m,
                    phase_fraction=phase,
                )
                assert run.tunneled is False
                assert run.had_contact is True
                assert run.cause is TunnelingCause.STOPPED
                assert run.audit.impulse_momentum_residual_rel < 1e-12
                assert run.audit.energy_passive is True
                assert run.swept_trigger_count >= 1


# ---------------------------------------------------------------------------
# 2. Runtime overhead measurement (DoD item 3)
# ---------------------------------------------------------------------------


def test_fast_contact_runtime_overhead_recorded_and_beats_global_substep(full_fast_contact_grid_report):
    ov = full_fast_contact_grid_report.overhead

    assert ov.total_ticks >= 10
    assert ov.baseline_wall_time_s > 0.0
    assert ov.adaptive_wall_time_s > 0.0
    assert ov.global_substep_wall_time_s > 0.0

    # Baseline tunnels at 200 m/s on a 10 mm plate; adaptive and global substep both prevent tunneling
    assert ov.baseline_tunneled is True
    assert ov.adaptive_tunneled is False
    assert ov.global_substep_tunneled is False

    # Adaptive substepping only refines impact/cooldown ticks -> far fewer internal steps than global substepping
    assert ov.adaptive_refined_ticks < ov.total_ticks
    assert ov.adaptive_internal_steps < ov.global_substep_internal_steps
    assert ov.adaptive_vs_global_step_ratio < 0.5
    assert ov.adaptive_vs_baseline_step_ratio > 1.0
    assert isinstance(ov.platform, PlatformTag)

    # Also verify direct overhead helper with longer cruise distance shows even smaller step ratio
    long_ov = measure_stabilization_overhead(
        speed_m_s=200.0,
        plate_thickness_m=0.010,
        flight_distance_m=20.0,
        repeat_runs=3,
    )
    assert long_ov.adaptive_tunneled is False
    assert long_ov.adaptive_vs_global_step_ratio < ov.adaptive_vs_global_step_ratio


# ---------------------------------------------------------------------------
# 3. Swept sphere-vs-OBB TOI & adaptive substep calculation
# ---------------------------------------------------------------------------


def test_fast_contact_swept_oriented_box_toi_rotated_and_miss():
    # Rotate box by 45 degrees around Z
    theta = math.radians(45.0)
    rot = np.array(
        [
            [math.cos(theta), -math.sin(theta), 0.0],
            [math.sin(theta), math.cos(theta), 0.0],
            [0.0, 0.0, 1.0],
        ],
        dtype=np.float64,
    )
    half_ext = (0.005, 1.0, 1.0)
    radius = 0.025

    # Sphere sweeps along +X through origin across the 45-degree rotated thin plate
    hit = swept_sphere_oriented_box_toi(
        start_pos_world=(-0.5, 0.0, 0.0),
        end_pos_world=(0.5, 0.0, 0.0),
        sphere_radius=radius,
        box_center_world=(0.0, 0.0, 0.0),
        box_rot_world=rot,
        box_half_extents=half_ext,
    )
    assert hit.hit is True
    assert hit.toi_fraction is not None and 0.4 < hit.toi_fraction < 0.5
    assert hit.normal is not None
    # Plate local -X normal rotated by +45 deg around Z points along (-cos 45, -sin 45, 0)
    assert hit.normal[0] == pytest.approx(-math.cos(theta), abs=1e-9)
    assert hit.normal[1] == pytest.approx(-math.sin(theta), abs=1e-9)
    assert hit.normal[2] == pytest.approx(0.0, abs=1e-9)

    # Parallel miss well above the box
    miss = swept_sphere_oriented_box_toi(
        start_pos_world=(-0.5, 0.0, 5.0),
        end_pos_world=(0.5, 0.0, 5.0),
        sphere_radius=radius,
        box_center_world=(0.0, 0.0, 0.0),
        box_rot_world=rot,
        box_half_extents=half_ext,
    )
    assert miss.hit is False
    assert miss.toi_fraction is None


def test_fast_contact_adaptive_substep_formula_scales_monotonically():
    s_slow = compute_adaptive_substeps(
        relative_speed_m_s=20.0,
        plate_thickness_m=0.050,
        sphere_radius_m=0.025,
        public_timestep_s=0.002,
    )
    s_mid = compute_adaptive_substeps(
        relative_speed_m_s=300.0,
        plate_thickness_m=0.010,
        sphere_radius_m=0.025,
        public_timestep_s=0.002,
    )
    s_thin = compute_adaptive_substeps(
        relative_speed_m_s=300.0,
        plate_thickness_m=0.005,
        sphere_radius_m=0.010,
        public_timestep_s=0.002,
    )
    assert s_slow == 16
    assert s_mid >= 25
    assert s_thin >= 60
    assert s_slow <= s_mid <= s_thin


# ---------------------------------------------------------------------------
# 4. Stiff-contact regime guard & CB-02 speed cap guard
# ---------------------------------------------------------------------------


def test_fast_contact_stiff_regime_guard_upgrades_or_rejects_soft_models():
    xml_soft = f"""<mujoco model="cb05a_soft_guard_test">
  <option timestep="0.002" gravity="0 0 0" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{KINETRA_DEFAULT_SOLREF}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
    <geom name="plate" type="box" pos="0 0 0" size="0.005 1 1"/>
    <body name="sphere_body" pos="-0.25 0 0">
      <freejoint name="sphere_j"/>
      <geom name="sphere" type="sphere" size="0.025" mass="1.0"/>
    </body>
  </worldbody>
</mujoco>
"""
    # Mode A: auto_apply_stiff_solref=False rejects soft solref="0.02 1"
    m_strict = mujoco.MjModel.from_xml_string(xml_soft)
    d_strict = mujoco.MjData(m_strict)
    with pytest.raises(ContactStiffnessViolationError, match="soft-contact pass-through"):
        ImpactStabilizer(
            m_strict,
            d_strict,
            projectile_bodies=("sphere_body",),
            plate_geoms=("plate",),
            config=ImpactStabilizerConfig(auto_apply_stiff_solref=False),
        )

    # Mode B: auto_apply_stiff_solref=True upgrades tracked geoms to stiff solref and prevents tunneling at 250 m/s
    m_auto = mujoco.MjModel.from_xml_string(xml_soft)
    d_auto = mujoco.MjData(m_auto)
    d_auto.qvel[0] = 250.0
    mujoco.mj_forward(m_auto, d_auto)
    stab = ImpactStabilizer(
        m_auto,
        d_auto,
        projectile_bodies=("sphere_body",),
        plate_geoms=("plate",),
        config=ImpactStabilizerConfig(auto_apply_stiff_solref=True),
    )
    for gid in (stab.projectiles[0].geom_id, stab.plates[0].geom_id):
        assert float(m_auto.geom_solref[gid, 0]) == pytest.approx(ContactRegime.STIFF_HARD.timeconst_s)

    for _ in range(15):
        stab.step_tick()
    assert float(d_auto.qpos[0]) <= 0.005 + 0.025
    assert stab.projectile_had_contact("sphere_body") is True
    audit = stab.audit_projectile("sphere_body")
    assert audit.impulse_momentum_residual_rel < 1e-12
    assert audit.energy_passive is True

    # Config rejects KINETRA_DEFAULT when enforce_stiff_regime=True
    with pytest.raises(ValueError, match="KINETRA_DEFAULT"):
        ImpactStabilizerConfig(contact_regime=ContactRegime.KINETRA_DEFAULT, enforce_stiff_regime=True)

    # Direct helper rejects KINETRA_DEFAULT
    with pytest.raises(ImpactStabilizerError, match="stiff ContactRegime"):
        enforce_stiff_contact_regime(m_strict, [0], regime=ContactRegime.KINETRA_DEFAULT)


def test_fast_contact_speed_cap_violation_rejected_and_config_from_tunneling_limit():
    cfg = ImpactStabilizerConfig.from_tunneling_limit(DEFAULT_TUNNELING_LIMIT)
    assert cfg.max_speed_m_s == CB02_MAX_LAUNCH_SPEED_M_S
    assert cfg.contact_regime is ContactRegime.STIFF_HARD
    assert cfg.min_impact_substeps == DEFAULT_TUNNELING_LIMIT.substeps_per_tick

    with pytest.raises(SpeedCapViolationError, match="exceeds CB-02 stabilized cap"):
        run_stabilized_impact(speed_m_s=CB02_MAX_LAUNCH_SPEED_M_S + 50.0, config=cfg)


# ---------------------------------------------------------------------------
# 5. Free-plate conservation, oblique impacts, planetary gravity, & CB-04b integration
# ---------------------------------------------------------------------------


def test_fast_contact_free_plate_two_body_momentum_conservation_and_passivity():
    for speed in (50.0, 150.0, 300.0):
        run = run_stabilized_impact(
            mass_kg=1.0,
            speed_m_s=speed,
            plate_thickness_m=0.020,
            free_plate=True,
            plate_mass_kg=10.0,
        )
        assert run.tunneled is False
        assert run.had_contact is True
        assert run.plate_final_vx_m_s > 0.0
        assert run.audit.impulse_momentum_residual_rel < 1e-12
        assert run.audit.two_body_momentum_residual_rel is not None
        assert run.audit.two_body_momentum_residual_rel < 1e-12
        assert run.audit.two_body_energy_passive is True


def test_fast_contact_oblique_impact_zero_tunneling_and_exact_3d_impulse_audit():
    for angle_deg in (15.0, 35.0, 55.0):
        run1 = run_stabilized_impact(
            mass_kg=1.0,
            speed_m_s=250.0,
            plate_thickness_m=0.010,
            oblique_angle_deg=angle_deg,
        )
        run2 = run_stabilized_impact(
            mass_kg=1.0,
            speed_m_s=250.0,
            plate_thickness_m=0.010,
            oblique_angle_deg=angle_deg,
        )
        assert run1.tunneled is False
        assert run1.had_contact is True
        assert run1.audit.impulse_momentum_residual_rel < 1e-12
        assert run1.audit.energy_passive is True
        assert compare_trajectories(run1.evidence, run2.evidence) is TrajectoryComparison.MATCH


def test_fast_contact_moving_plate_head_on_swept_detection():
    """Swept TOI uses relative velocity so a projectile + oncoming dynamic plate never tunnel past each other."""
    xml = f"""<mujoco model="cb05a_head_on_moving_plate">
  <option timestep="0.002" gravity="0 0 0" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{ContactRegime.STIFF_HARD.solref}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
    <body name="plate_body" pos="0.30 0 0">
      <freejoint name="plate_j"/>
      <geom name="plate" type="box" size="0.005 1 1" mass="10.0"/>
    </body>
    <body name="sphere_body" pos="-0.30 0 0">
      <freejoint name="sphere_j"/>
      <geom name="sphere" type="sphere" size="0.025" mass="1.0"/>
    </body>
  </worldbody>
</mujoco>
"""
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    p_qpos = int(model.jnt_qposadr[model.joint("plate_j").id])
    p_qvel = int(model.jnt_dofadr[model.joint("plate_j").id])
    s_qpos = int(model.jnt_qposadr[model.joint("sphere_j").id])
    s_qvel = int(model.jnt_dofadr[model.joint("sphere_j").id])

    # Sphere moves +150 m/s, plate moves -100 m/s -> 250 m/s closing speed
    data.qvel[s_qvel] = 150.0
    data.qvel[p_qvel] = -100.0
    mujoco.mj_forward(model, data)

    stab = ImpactStabilizer(
        model,
        data,
        projectile_bodies=("sphere_body",),
        plate_geoms=("plate",),
    )
    for _ in range(15):
        stab.step_tick()

    assert stab.projectile_had_contact("sphere_body") is True
    assert stab.swept_trigger_count >= 1
    assert float(data.qpos[s_qpos]) < float(data.qpos[p_qpos]) + 0.005 + 0.025
    audit = stab.audit_projectile("sphere_body")
    assert audit.two_body_momentum_residual_rel is not None
    assert audit.two_body_momentum_residual_rel < 1e-12
    assert audit.two_body_energy_passive is True


def test_fast_contact_planetary_gravity_loaded_from_core_bodies():
    """Planetary gravity is read strictly from `kinetra_core.load_body` (Earth/Mars/Moon), never hardcoded."""
    for planet_id in ("earth", "mars", "moon"):
        body = load_body(planet_id)
        assert body.gravity.value > 0.0
        run = run_stabilized_impact(
            mass_kg=1.0,
            speed_m_s=200.0,
            plate_thickness_m=0.010,
            planet_id=planet_id,
        )
        assert run.planet_id == planet_id
        assert run.tunneled is False
        assert run.had_contact is True


def test_fast_contact_end_to_end_with_cb04b_launcher_projectile_impact():
    """CB-04b launcher fires a sphere projectile at ~200 m/s into a 10 mm plate stabilized by CB-05a."""
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)
    # E = 0.5 * 0.5 * 200^2 = 10000 J -> ~200 m/s on grounded launcher
    launcher = default_launcher_spec(
        declared_launch_energy_j=10000.0,
        energy_badge=Badge.DECLARED,
        declared_by="cb05a-test",
    )
    assert launcher.declared_launch_energy.value == pytest.approx(10000.0)
    assert launcher.declared_launch_energy.unit is Unit.J
    assert launcher.declared_launch_energy.badge is Badge.DECLARED

    base_xml = build_launcher_projectile_mjcf(
        launcher,
        proj,
        free_launcher=False,
        launcher_pos=(0.0, 0.0, 1.0),
        include_ground=False,
    )
    # Place a 10 mm structural box plate at x = 2.0 m along the +X launch axis
    plate_snippet = '    <geom name="target_plate" type="box" pos="2.0 0 1.0" size="0.005 1.0 1.0" friction="0.5 0.005 0.0001"/>\n  </worldbody>'
    xml_with_plate = base_xml.replace("  </worldbody>", plate_snippet)

    model = mujoco.MjModel.from_xml_string(xml_with_plate)
    data = mujoco.MjData(model)

    event = apply_launch_impulse(
        model,
        data,
        launcher,
        proj,
        launcher_body="launcher_body",
        projectile_body="projectile_body",
    )
    assert event.projectile_speed_after_m_s == pytest.approx(200.0, rel=1e-6)

    stab = ImpactStabilizer(
        model,
        data,
        projectile_bodies=("projectile_body",),
        plate_geoms=("target_plate",),
        config=ImpactStabilizerConfig.from_tunneling_limit(DEFAULT_TUNNELING_LIMIT),
    )

    ticks = [stab.step_tick() for _ in range(25)]
    proj_bid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "projectile_body"))
    final_x = float(data.xpos[proj_bid, 0])

    assert stab.projectile_had_contact("projectile_body") is True
    assert stab.swept_trigger_count >= 1
    assert any(t.refinement_reason == "cruise" for t in ticks)
    assert any(t.refinement_reason == "swept_toi" for t in ticks)
    # Projectile stopped on the front side of the 10 mm plate at x=2.0 m (no tunneling past x=2.03 m)
    assert final_x <= 2.0 + 0.005 + proj.radius_m
    audit = stab.audit_projectile("projectile_body")
    assert audit.impulse_momentum_residual_rel < 1e-12
    assert audit.energy_passive is True
