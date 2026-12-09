"""Tests for [CB-04b] abstract kinetic projectile and energy-declared launcher parts.

Verifies with real MuJoCo 4.0 simulations:
1. ProjectileSpec (sphere/cylinder: mass, diameter, drag_coefficient) & LauncherSpec
   (declared_launch_energy, fire_interval, ammo_capacity) schema, V5 badges, and
   `export_policy="game_only"`.
2. Strict V5 badge enforcement: every spec carries a badge+source, and
   `declared_launch_energy` only accepts `Badge.DECLARED` (`사용자 선언`) or
   `Badge.DEFAULT` (`기본값`).
3. Combat safety line & export gate compliance: zero explosive/propellant/warhead/guidance
   fields, real-weapon names rejected, all physical export targets (BOM/STEP/STL/spec/kit)
   permanently blocked via `kinetra_core.export_policy` and `kinetra_engine.pvp.policy_check`.
4. CB-02 tunneling speed ceiling enforcement: configurations exceeding the CB-02 limit are
   rejected both statically and dynamically (atomic rollback on moving platforms).
5. Real MuJoCo launch & recoil momentum conservation verified against hand calculations:
   - Stationary free launcher (`TWO_BODY_EXACT` and `PROJECTILE_ENERGY` modes),
   - Moving launcher carrier with arbitrary 3D launch axis,
   - Off-axis muzzle mount conserving both linear and angular momentum,
   - Fixed (grounded) launcher approaching `v = sqrt(2E/m)`,
   - Planetary gravity + lumped drag via `kinetra_core.load_body` (Earth / Mars / Moon).
6. Fire-interval cooldown and magazine ammo depletion in `LauncherRuntimeState`.
"""

from __future__ import annotations

import math

import mujoco
import numpy as np
import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    Confidence,
    PartDef,
    Quantity,
    Source,
    Unit,
    load_body,
)
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    ExportDenialCode,
    ExportPolicy,
    ExportTarget,
    PartCategory,
    evaluate_part_export_policy,
    filter_exportable_parts,
)
from kinetra_engine.pvp.impact_spike import ContactRegime
from kinetra_engine.pvp.launcher import (
    CB02_DEFAULT_SOLREF_MAX_SPEED_M_S,
    CB02_MAX_LAUNCH_SPEED_M_S,
    DEFAULT_TUNNELING_LIMIT,
    LAUNCHER_ASSUMPTION_LABEL,
    PROJECTILE_DRAG_MODEL_LABEL,
    EnergyAllocationMode,
    LauncherRuntimeState,
    LauncherSpec,
    LauncherStateError,
    ProjectileShapeKind,
    ProjectileSpec,
    TunnelingSpeedExceededError,
    TunnelingSpeedLimit,
    apply_launch_impulse,
    build_launcher_projectile_mjcf,
    compute_launch_kinematics,
    default_launcher_spec,
    default_projectile_spec,
    run_launcher_recoil_verification,
    validate_launcher_projectile_pair,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.pvp.policy_check import (
    check_export_manifest_compliance,
    check_forbidden_content,
)


# ---------------------------------------------------------------------------
# 1. Part definitions, V5 badges, and safety-line schema enforcement
# ---------------------------------------------------------------------------


def test_launcher_and_projectile_defaults_have_game_only_policy_and_v5_badges():
    proj = default_projectile_spec()
    launcher = default_launcher_spec()

    assert proj.export_policy is ExportPolicy.GAME_ONLY
    assert proj.category is PartCategory.PROJECTILE
    assert proj.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert proj.shape_kind is ProjectileShapeKind.SPHERE
    assert proj.mass.unit is Unit.KG and proj.mass.badge is Badge.DEFAULT
    assert proj.diameter.unit is Unit.M and proj.diameter.badge is Badge.DEFAULT
    assert proj.drag_coefficient.unit is Unit.ONE and proj.drag_coefficient.badge is Badge.CITE
    assert set(proj.spec_badges()) == {"mass", "diameter", "drag_coefficient"}

    assert launcher.export_policy is ExportPolicy.GAME_ONLY
    assert launcher.category is PartCategory.LAUNCHER
    assert launcher.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert launcher.declared_launch_energy.unit is Unit.J
    assert launcher.declared_launch_energy.badge is Badge.DEFAULT
    assert launcher.fire_interval.unit is Unit.S
    assert launcher.ammo_capacity.unit is Unit.ONE
    assert set(launcher.spec_badges()) == {
        "declared_launch_energy",
        "fire_interval",
        "ammo_capacity",
        "launcher_mass",
        "barrel_length",
        "barrel_radius",
    }

    # Cylinder projectile includes length badge as well
    cyl = default_projectile_spec(
        part_id="kinetic-projectile-cyl",
        name="Kinetic Cylinder Projectile",
        shape_kind=ProjectileShapeKind.CYLINDER,
        mass_kg=1.2,
        diameter_m=0.06,
        length_m=0.12,
        badge=Badge.DECLARED,
        declared_by="designer-a",
    )
    assert cyl.length is not None and cyl.length.value == pytest.approx(0.12)
    assert cyl.spec_badges()["length"] is Badge.DECLARED
    assert cyl.mass.badge is Badge.DECLARED


@pytest.mark.parametrize(
    "bad_badge, extra_source",
    [
        (Badge.CITE, {"locator": "table 1"}),
        (Badge.ESTIMATE, {}),
        (Badge.SIM, {}),
    ],
)
def test_launcher_declared_energy_rejects_non_declared_or_default_badges(bad_badge, extra_source):
    """CB-04b DoD: declared_launch_energy may ONLY carry `사용자 선언` (declared) or `기본값` (default)."""
    base = default_launcher_spec()
    bad_energy = Quantity(
        value=100.0,
        unit=Unit.J,
        badge=bad_badge,
        source=Source(ref="attempted non-declared launch energy", **extra_source),
    )
    with pytest.raises(ValidationError, match="declared_launch_energy badge"):
        LauncherSpec(
            id=base.id,
            name=base.name,
            declared_launch_energy=bad_energy,
            fire_interval=base.fire_interval,
            ammo_capacity=base.ammo_capacity,
            launcher_mass=base.launcher_mass,
            barrel_length=base.barrel_length,
            barrel_radius=base.barrel_radius,
        )


def test_launcher_assumptions_reflect_declared_vs_default_confidence():
    l_default = default_launcher_spec(energy_badge=Badge.DEFAULT)
    l_declared = default_launcher_spec(energy_badge=Badge.DECLARED, declared_by="builder-1")

    a_def = l_default.assumptions()
    a_dec = l_declared.assumptions()
    assert len(a_def) == 1 and len(a_dec) == 1
    assert a_def[0].label == LAUNCHER_ASSUMPTION_LABEL
    assert a_def[0].confidence is Confidence.LOW
    assert a_def[0].value.badge is Badge.DEFAULT
    assert a_dec[0].label == LAUNCHER_ASSUMPTION_LABEL
    assert a_dec[0].confidence is Confidence.MED
    assert a_dec[0].value.badge is Badge.DECLARED


def test_launcher_and_projectile_reject_forbidden_fields_exportable_policy_and_real_weapons():
    base_l = default_launcher_spec()
    base_p = default_projectile_spec()

    # export_policy is strictly locked to "game_only"
    with pytest.raises(ValidationError):
        LauncherSpec.model_validate({**base_l.model_dump(), "export_policy": "exportable"})
    with pytest.raises(ValidationError):
        ProjectileSpec.model_validate({**base_p.model_dump(), "export_policy": "exportable"})

    # Extra forbidden safety-line fields (explosive/propellant/warhead/guidance) are rejected
    for forbidden_field in ("propellant_charge", "gunpowder", "warhead", "fuze", "guidance", "chamber_pressure"):
        with pytest.raises(ValidationError):
            LauncherSpec.model_validate({**base_l.model_dump(), forbidden_field: 1.0})
        with pytest.raises(ValidationError):
            ProjectileSpec.model_validate({**base_p.model_dump(), forbidden_field: 1.0})

    # Real weapon designations are rejected (combat-safety-line.md §2.3)
    with pytest.raises(ValidationError, match="real weapon"):
        default_launcher_spec(part_id="m1-abrams-launcher", name="M1 Abrams Launcher")
    with pytest.raises(ValidationError, match="real weapon"):
        default_projectile_spec(part_id="ak-47-slug", name="AK-47 Slug")

    # Shape consistency checks on ProjectileSpec
    with pytest.raises(ValidationError, match="sphere projectile must not set 'length'"):
        ProjectileSpec(
            id=base_p.id,
            name=base_p.name,
            shape_kind=ProjectileShapeKind.SPHERE,
            mass=base_p.mass,
            diameter=base_p.diameter,
            length=Quantity(value=0.1, unit=Unit.M, badge=Badge.DEFAULT, source=Source(ref="unit test")),
            drag_coefficient=base_p.drag_coefficient,
        )
    with pytest.raises(ValidationError, match="cylinder projectile requires positive 'length'"):
        ProjectileSpec(
            id="cyl-missing-len",
            name="Cylinder Missing Length",
            shape_kind=ProjectileShapeKind.CYLINDER,
            mass=base_p.mass,
            diameter=base_p.diameter,
            length=None,
            drag_coefficient=base_p.drag_coefficient,
        )


def test_launcher_and_projectile_policy_part_def_blocked_from_all_physical_exports():
    launcher = default_launcher_spec()
    projectile = default_projectile_spec()

    l_part = launcher.to_policy_part_def()
    p_part = projectile.to_policy_part_def()

    assert l_part.export_policy is ExportPolicy.GAME_ONLY
    assert p_part.export_policy is ExportPolicy.GAME_ONLY

    # Every physical export target MUST deny both combat parts with the mandatory safety-line reason
    for target in (
        ExportTarget.ALL,
        ExportTarget.BOM,
        ExportTarget.CAD_STEP,
        ExportTarget.CAD_STL,
        ExportTarget.SPEC_SHEET,
        ExportTarget.DRAWING,
        ExportTarget.KIT,
    ):
        for part in (l_part, p_part):
            verdict = evaluate_part_export_policy(part, target=target)
            assert verdict.allowed is False
            assert verdict.is_combat_part is True
            assert verdict.denial_code is ExportDenialCode.COMBAT_SAFETY_LINE
            assert COMBAT_EXPORT_DENIED_REASON_KO in verdict.reason

    # Shared export filter keeps platform parts and strips launcher + projectile cleanly
    platform_part = PartDef(id="chassis-frame", name="Rover Chassis Frame")
    exportable, result = filter_exportable_parts([platform_part, l_part, p_part], target=ExportTarget.BOM)
    assert [p.id for p in exportable] == ["chassis-frame"]
    assert set(result.skipped_combat_part_ids) == {l_part.id, p_part.id}

    # Policy check passes for catalog manifest with game_only and fails for CAD/BOM manifest
    catalog_manifest = {
        "catalog": [launcher.to_manifest_record(), projectile.to_manifest_record()],
    }
    assert check_forbidden_content(catalog_manifest) == ()
    assert check_export_manifest_compliance(catalog_manifest) == ()

    cad_manifest = {
        "export_format": "step",
        "parts": [launcher.to_manifest_record(), projectile.to_manifest_record()],
    }
    cad_violations = check_export_manifest_compliance(cad_manifest)
    assert len(cad_violations) == 2


# ---------------------------------------------------------------------------
# 2. CB-02 tunneling speed limit enforcement
# ---------------------------------------------------------------------------


def test_launcher_rejects_configurations_exceeding_cb02_tunneling_limit():
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)  # r = 25 mm

    # At 300 m/s with m=0.5 kg, max energy is 0.5 * 0.5 * 300^2 = 22,500 J
    ok_launcher = default_launcher_spec(declared_launch_energy_j=20000.0)  # v = 282.84 m/s <= 300 m/s
    kin = validate_launcher_projectile_pair(ok_launcher, proj)
    assert kin.nominal_projectile_speed_m_s == pytest.approx(math.sqrt(2.0 * 20000.0 / 0.5))
    assert kin.nominal_projectile_speed_m_s <= CB02_MAX_LAUNCH_SPEED_M_S

    # 25,000 J with 0.5 kg -> 316.23 m/s > 300 m/s => MUST be rejected
    too_fast = default_launcher_spec(declared_launch_energy_j=25000.0)
    with pytest.raises(TunnelingSpeedExceededError) as exc_info:
        validate_launcher_projectile_pair(too_fast, proj)
    assert exc_info.value.launch_speed_m_s > CB02_MAX_LAUNCH_SPEED_M_S
    assert exc_info.value.max_speed_m_s == pytest.approx(CB02_MAX_LAUNCH_SPEED_M_S)

    # Under Kinetra default soft contact (solref="0.02 1"), CB-02 cap is 4 m/s -> 250 J is rejected
    soft_limit = TunnelingSpeedLimit(
        max_speed_m_s=CB02_DEFAULT_SOLREF_MAX_SPEED_M_S,
        contact_regime=ContactRegime.KINETRA_DEFAULT,
        substeps_per_tick=1,
    )
    moderate_launcher = default_launcher_spec(declared_launch_energy_j=250.0)
    with pytest.raises(TunnelingSpeedExceededError):
        compute_launch_kinematics(moderate_launcher, proj, speed_limit=soft_limit)

    # Geometric no-miss bound binds when internal step h is large relative to (T + 2r)
    coarse_limit = TunnelingSpeedLimit(
        max_speed_m_s=300.0,
        public_timestep_s=0.002,
        substeps_per_tick=1,
        min_target_thickness_m=0.010,
        geometric_safety_factor=2.0,
    )
    # Effective depth = 0.010 + 0.050 = 0.060 m; cap = 0.060 / (0.002 * 2) = 15 m/s
    assert coarse_limit.effective_speed_cap_m_s(proj.radius_m) == pytest.approx(15.0)
    with pytest.raises(TunnelingSpeedExceededError):
        compute_launch_kinematics(moderate_launcher, proj, speed_limit=coarse_limit)


def test_launcher_dynamic_world_speed_cap_rolls_back_atomically():
    """If carrier forward velocity + launch delta-v exceeds CB-02 cap, impulse is rejected atomically."""
    proj = default_projectile_spec(mass_kg=1.0, diameter_m=0.05)
    # Nominal delta-v = sqrt(2 * 40000 / 1) = 282.84 m/s (valid at rest <= 300 m/s)
    launcher = default_launcher_spec(
        declared_launch_energy_j=40000.0,
        launcher_mass_kg=100.0,
        launch_axis=(1.0, 0.0, 0.0),
    )
    xml = build_launcher_projectile_mjcf(launcher, proj, free_launcher=True)
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    # Give carrier + projectile +40 m/s forward velocity so post-launch world speed > 300 m/s
    l_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "launcher_body")
    p_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "projectile_body")
    data.qvel[model.body_dofadr[l_id]] = 40.0
    data.qvel[model.body_dofadr[p_id]] = 40.0
    mujoco.mj_forward(model, data)

    qvel_before = data.qvel.copy()
    state = LauncherRuntimeState.create(launcher)

    with pytest.raises(TunnelingSpeedExceededError):
        apply_launch_impulse(
            model,
            data,
            launcher,
            proj,
            launcher_body="launcher_body",
            projectile_body="projectile_body",
            state=state,
        )

    # State and velocities are completely untouched on rejection
    assert np.allclose(data.qvel, qvel_before, atol=0.0)
    assert state.ammo_remaining == launcher.ammo_count
    assert state.shots_fired == 0


# ---------------------------------------------------------------------------
# 3. Hand-calculation vs real MuJoCo momentum & energy conservation (DoD)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "m_p, m_l, energy_j, axis",
    [
        (0.5, 10.0, 250.0, (1.0, 0.0, 0.0)),
        (1.0, 20.0, 1000.0, (0.0, 1.0, 0.0)),
        (2.0, 8.0, 500.0, (1.0, 1.0, 1.0)),
        (0.2, 50.0, 400.0, (-0.6, 0.8, 0.0)),
    ],
)
def test_launcher_mujoco_momentum_and_energy_match_hand_calculation_two_body_exact(
    m_p: float,
    m_l: float,
    energy_j: float,
    axis: tuple[float, float, float],
):
    """Compare real MuJoCo projectile+launcher momentum sum and velocities against hand calc."""
    proj = default_projectile_spec(mass_kg=m_p, diameter_m=0.05)
    launcher = default_launcher_spec(
        declared_launch_energy_j=energy_j,
        energy_badge=Badge.DECLARED,
        declared_by="physics-test",
        launcher_mass_kg=m_l,
        launch_axis=axis,
    )

    # Hand calculation for isolated 2-body launch from rest:
    #   mu = (m_p * m_l) / (m_p + m_l)
    #   J  = sqrt(2 * mu * E)
    #   v_p = +J / m_p * u,  v_l = -J / m_l * u
    #   p_total = m_p * v_p + m_l * v_l = (0, 0, 0)
    #   KE_total = 0.5 * m_p * |v_p|^2 + 0.5 * m_l * |v_l|^2 = E
    u = np.array(axis, dtype=np.float64)
    u = u / np.linalg.norm(u)
    mu_hand = (m_p * m_l) / (m_p + m_l)
    j_hand = math.sqrt(2.0 * mu_hand * energy_j)
    vp_hand = (j_hand / m_p) * u
    vl_hand = -(j_hand / m_l) * u

    res = run_launcher_recoil_verification(
        launcher,
        proj,
        planet_id=None,
        free_launcher=True,
        post_launch_steps=80,
        energy_mode=EnergyAllocationMode.TWO_BODY_EXACT,
    )

    # Immediate post-launch check against hand calculation
    assert res.event.recoil_impulse_n_s == pytest.approx(j_hand, rel=1e-12, abs=1e-12)
    assert np.allclose(res.event.projectile_vel_after_m_s, vp_hand, rtol=1e-12, atol=1e-12)
    assert np.allclose(res.event.launcher_vel_after_m_s, vl_hand, rtol=1e-12, atol=1e-12)
    assert res.event.kinetic_energy_added_j == pytest.approx(energy_j, rel=1e-12, abs=1e-12)

    # Momentum sum: m_p * v_p + m_l * v_l == 0
    p_sum = m_p * np.array(res.event.projectile_vel_after_m_s) + m_l * np.array(res.event.launcher_vel_after_m_s)
    assert np.linalg.norm(p_sum) < 1e-12
    assert res.event.momentum_residual_kg_m_s < 1e-12

    # Post-stepping check (80 real MuJoCo steps in inertial space)
    assert np.allclose(res.post_step_projectile_vel_m_s, vp_hand, rtol=1e-12, atol=1e-12)
    assert np.allclose(res.post_step_launcher_vel_m_s, vl_hand, rtol=1e-12, atol=1e-12)
    assert res.post_step_momentum_residual_kg_m_s < 1e-12
    assert res.projectile_displacement_m == pytest.approx(
        float(np.linalg.norm(vp_hand)) * res.post_step_sim_time_s, rel=1e-10
    )
    assert res.launcher_recoil_displacement_m == pytest.approx(
        float(np.linalg.norm(vl_hand)) * res.post_step_sim_time_s, rel=1e-10
    )


def test_launcher_cylinder_projectile_energy_mode_conserves_momentum_against_hand_calc():
    """Verify PROJECTILE_ENERGY mode with a cylinder projectile matches hand calculation."""
    m_p, m_l, energy_j = 1.5, 15.0, 600.0
    proj = default_projectile_spec(
        part_id="kinetic-cylinder-slug",
        name="Kinetic Cylinder Projectile",
        shape_kind=ProjectileShapeKind.CYLINDER,
        mass_kg=m_p,
        diameter_m=0.06,
        length_m=0.12,
    )
    launcher = default_launcher_spec(
        declared_launch_energy_j=energy_j,
        launcher_mass_kg=m_l,
        launch_axis=(1.0, 0.0, 0.0),
    )

    # Hand calc: v_p = sqrt(2 E / m_p), J = m_p * v_p, v_l = -J / m_l
    vp_hand = math.sqrt(2.0 * energy_j / m_p)
    j_hand = m_p * vp_hand
    vl_hand = -j_hand / m_l

    res = run_launcher_recoil_verification(
        launcher,
        proj,
        planet_id=None,
        free_launcher=True,
        post_launch_steps=50,
        energy_mode=EnergyAllocationMode.PROJECTILE_ENERGY,
    )

    assert res.event.recoil_impulse_n_s == pytest.approx(j_hand, rel=1e-12)
    assert res.event.projectile_vel_after_m_s[0] == pytest.approx(vp_hand, rel=1e-12)
    assert res.event.launcher_vel_after_m_s[0] == pytest.approx(vl_hand, rel=1e-12)
    assert res.event.momentum_residual_kg_m_s < 1e-12
    assert res.post_step_momentum_residual_kg_m_s < 1e-12


def test_launcher_moving_platform_preserves_initial_system_momentum():
    """Launching from a moving platform preserves `p_total = (m_L + m_p) * v0` to machine precision."""
    m_p, m_l, energy_j = 0.8, 12.0, 320.0
    v0 = (6.0, -3.0, 2.0)
    proj = default_projectile_spec(mass_kg=m_p, diameter_m=0.05)
    launcher = default_launcher_spec(
        declared_launch_energy_j=energy_j,
        launcher_mass_kg=m_l,
        launch_axis=(0.0, 1.0, 0.0),
    )

    p_initial_hand = (m_p + m_l) * np.array(v0, dtype=np.float64)
    res = run_launcher_recoil_verification(
        launcher,
        proj,
        planet_id=None,
        free_launcher=True,
        initial_velocity_m_s=v0,
        post_launch_steps=60,
    )

    assert np.allclose(res.event.total_momentum_before_kg_m_s, p_initial_hand, rtol=1e-12, atol=1e-12)
    assert np.allclose(res.event.total_momentum_after_kg_m_s, p_initial_hand, rtol=1e-12, atol=1e-12)
    assert np.allclose(res.post_step_total_momentum_kg_m_s, p_initial_hand, rtol=1e-12, atol=1e-12)
    assert res.event.momentum_residual_kg_m_s < 1e-12
    assert res.post_step_momentum_residual_kg_m_s < 1e-12


def test_launcher_off_axis_muzzle_induces_recoil_torque_and_conserves_angular_momentum():
    """An off-axis muzzle induces recoil rotation while conserving both linear & angular momentum."""
    m_p, m_l, energy_j = 1.0, 10.0, 500.0
    proj = default_projectile_spec(mass_kg=m_p, diameter_m=0.05)
    # Muzzle offset +0.25 m above launcher COM along +Z, firing along +X -> recoil torque around -Y
    launcher = default_launcher_spec(
        declared_launch_energy_j=energy_j,
        launcher_mass_kg=m_l,
        launch_axis=(1.0, 0.0, 0.0),
        muzzle_offset=(0.2, 0.0, 0.25),
    )
    xml = build_launcher_projectile_mjcf(launcher, proj, free_launcher=True, planet_id=None)
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)

    event = apply_launch_impulse(
        model,
        data,
        launcher,
        proj,
        launcher_body="launcher_body",
        projectile_body="projectile_body",
    )

    # Linear momentum conserved
    assert event.momentum_residual_kg_m_s < 1e-12
    # Recoil torque around Y axis produces negative pitch angular velocity on launcher
    assert event.launcher_angvel_after_rad_s[1] < -1e-3

    # Exact total angular momentum about world origin (via MuJoCo mj_subtreeVel -> subtree_angmom)
    mujoco.mj_subtreeVel(model, data)
    total_angmom = data.subtree_angmom[0]
    assert np.linalg.norm(total_angmom) < 1e-11
    # Total kinetic energy (translational + rotational) equals declared launch energy
    assert event.kinetic_energy_added_j == pytest.approx(energy_j, rel=1e-12)


def test_launcher_fixed_mount_gives_exact_sqrt_2e_over_m():
    """On a rigidly grounded launcher, projectile speed equals sqrt(2 * E / m_p) exactly."""
    m_p, energy_j = 0.5, 450.0
    proj = default_projectile_spec(mass_kg=m_p, diameter_m=0.05)
    launcher = default_launcher_spec(declared_launch_energy_j=energy_j, launch_axis=(1.0, 0.0, 0.0))

    res = run_launcher_recoil_verification(
        launcher,
        proj,
        planet_id=None,
        free_launcher=False,
        post_launch_steps=40,
    )
    expected_v = math.sqrt(2.0 * energy_j / m_p)
    assert res.event.projectile_speed_after_m_s == pytest.approx(expected_v, rel=1e-12)
    assert res.event.launcher_vel_after_m_s == (0.0, 0.0, 0.0)
    assert res.event.kinetic_energy_added_j == pytest.approx(energy_j, rel=1e-12)


# ---------------------------------------------------------------------------
# 4. Planetary gravity & lumped drag comparison (zero hardcoded literals)
# ---------------------------------------------------------------------------


def test_launcher_ballistic_drop_and_lumped_drag_across_planets():
    """Verify real MuJoCo flight uses `load_body` gravity & atmosphere across Earth, Mars, Moon."""
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)
    launcher = default_launcher_spec(
        declared_launch_energy_j=250.0,
        launcher_mass_kg=25.0,
        launch_axis=(1.0, 0.0, 0.0),
    )

    results = {
        pid: run_launcher_recoil_verification(
            launcher,
            proj,
            planet_id=pid,
            free_launcher=False,
            post_launch_steps=400,
            apply_air_drag=True,
        )
        for pid in ("earth", "mars", "moon")
    }

    # Vertical velocity after flight time t under gravity g: v_z ~ -g * t (Earth < Mars < Moon < 0)
    vz_earth = results["earth"].post_step_projectile_vel_m_s[2]
    vz_mars = results["mars"].post_step_projectile_vel_m_s[2]
    vz_moon = results["moon"].post_step_projectile_vel_m_s[2]
    assert vz_earth < vz_mars < vz_moon < 0.0

    # Moon has 0 atmosphere density: exact vacuum v_z = -g_moon * t and unchanged horizontal speed
    moon_g = load_body("moon").gravity.value
    t_moon = results["moon"].post_step_sim_time_s
    assert vz_moon == pytest.approx(-moon_g * t_moon, rel=1e-3)
    assert results["moon"].post_step_projectile_vel_m_s[0] == pytest.approx(
        results["moon"].event.projectile_vel_after_m_s[0], rel=1e-12
    )
    assert PROJECTILE_DRAG_MODEL_LABEL not in results["moon"].model_labels

    # Earth has dense atmosphere: lumped drag measurably slows horizontal speed and attaches DRAG_LABEL
    assert results["earth"].post_step_projectile_vel_m_s[0] < results["moon"].post_step_projectile_vel_m_s[0]
    assert PROJECTILE_DRAG_MODEL_LABEL in results["earth"].model_labels


# ---------------------------------------------------------------------------
# 5. Fire-interval cooldown and ammo magazine depletion
# ---------------------------------------------------------------------------


def test_launcher_runtime_state_enforces_fire_interval_and_ammo_capacity():
    proj = default_projectile_spec(mass_kg=0.5, diameter_m=0.05)
    launcher = default_launcher_spec(
        declared_launch_energy_j=200.0,
        fire_interval_s=0.5,
        ammo_capacity=2,
        launch_axis=(1.0, 0.0, 0.0),
    )
    state = LauncherRuntimeState.create(launcher)
    xml = build_launcher_projectile_mjcf(launcher, proj, free_launcher=False)
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)

    # Shot 1 at t=0.0 s succeeds
    ev1 = apply_launch_impulse(
        model,
        data,
        launcher,
        proj,
        launcher_body="launcher_body",
        projectile_body="projectile_body",
        state=state,
    )
    assert ev1.shot_index == 1
    assert state.ammo_remaining == 1

    # Immediate shot at t=0.2 s fails cooldown check
    data.time = 0.2
    with pytest.raises(LauncherStateError, match="cooling down"):
        apply_launch_impulse(
            model,
            data,
            launcher,
            proj,
            launcher_body="launcher_body",
            projectile_body="projectile_body",
            state=state,
        )
    assert state.ammo_remaining == 1

    # Reset projectile velocity and fire shot 2 at t=0.5 s -> succeeds, magazine empty
    data.qvel[:] = 0.0
    data.time = 0.5
    ev2 = apply_launch_impulse(
        model,
        data,
        launcher,
        proj,
        launcher_body="launcher_body",
        projectile_body="projectile_body",
        state=state,
    )
    assert ev2.shot_index == 2
    assert state.ammo_remaining == 0
    assert state.can_fire(10.0) is False

    # Shot 3 at t=2.0 s fails due to empty magazine
    data.qvel[:] = 0.0
    data.time = 2.0
    with pytest.raises(LauncherStateError, match="no projectiles remaining"):
        apply_launch_impulse(
            model,
            data,
            launcher,
            proj,
            launcher_body="launcher_body",
            projectile_body="projectile_body",
            state=state,
        )
