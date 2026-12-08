"""FL-03e: underwater thruster part model & MuJoCo runtime (`-k water_thruster`).

Verifies every DoD item of issue #296:
1. Underwater thruster part specification with a thrust-vs-RPM curve carrying either
   a cited source (`Badge.CITE` + locator/url) or explicit `사용자 선언` (`Badge.DECLARED`)
   badge, with liquid-density scaling `T_raw = T_ref(rpm) * (rho_w / rho_ref)` (loaded from
   `kinetra_core.load_liquid`, never hardcoded).
2. Propeller hydrodynamics explicitly marked `"모델 밖"` in the assumption table
   (`PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE`, `UNDERWATER_THRUSTER_LABEL`,
   `UNDERWATER_THRUSTER_OUT_OF_SCOPE`); thrust is strictly `0.0` N above the water surface
   (and outside lateral/bed bounds).
3. Cavitation limit check against local hydrostatic pressure (`p_atm + rho * g * h_sub`)
   and vapor pressure, emitting `[확인 필요]` warnings and derating thrust when
   `sigma < sigma_crit` or `p_local <= p_vapor`.
4. Shaft torque load (explicit torque-vs-RPM curve or lumped `K_Q * rho * n^2 * D^5`),
   mechanical power, electrical battery power draw (`P_elec = P_mech / eta`), and shared
   battery rationing (`Supply`, B-03d).
5. End-to-end MuJoCo simulation test (`WaterDragRuntime` + `BuoyancyRuntime` +
   `UnderwaterThrusterRuntime`): steady-state underwater equilibrium speed matches the
   closed-form hand calculation `v_eq = sqrt(2 * T / (rho * C_d * A))` where underwater
   thrust balances lumped hydrodynamic drag, in both freshwater and seawater, plus
   trajectory-hash determinism and `xfrc_applied` restoration.
"""

from __future__ import annotations

import hashlib
import math

import mujoco
import numpy as np
import pytest

from kinetra_core import Badge, PartRole, Project, Quantity, Source, Unit, load_body, load_liquid
from kinetra_core.provenance import BADGE_LABEL_KO
from kinetra_engine.compiler import build_body_tree, to_mjcf
from kinetra_engine.compiler.drag import SPHERE_CD
from kinetra_engine.fluid.buoyancy import BuoyancyRuntime, WaterColumn, compile_buoyancy
from kinetra_engine.fluid.thruster import (
    CAVITATION_WARNING_TAG,
    DEFAULT_CRITICAL_CAVITATION_NUMBER,
    DEFAULT_WATER_VAPOR_PRESSURE,
    PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE,
    UNDERWATER_THRUSTER_LABEL,
    UNDERWATER_THRUSTER_OUT_OF_SCOPE,
    MountedUnderwaterThruster,
    ThrustRpmCurve,
    ThrustRpmPoint,
    UnderwaterThrusterError,
    UnderwaterThrusterRuntime,
    UnderwaterThrusterSpec,
    check_cavitation,
    compile_underwater_thrusters,
    equilibrium_speed,
    evaluate_underwater_thruster,
    make_cited_thruster,
    make_declared_thruster,
    underwater_thruster_assumptions,
    underwater_thruster_labels,
    underwater_thruster_model_labels,
)
from kinetra_engine.fluid.water_drag import WaterDragRuntime, compile_water_drag
from kinetra_engine.parts.supply import Supply

SRC = {"ref": "FL-03e test fixture: value chosen by the test", "locator": "test_underwater_thruster.py"}


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _make_water(
    *,
    liquid_id: str = "freshwater",
    x: float = 0.0,
    y: float = 0.0,
    yaw: float = 0.0,
    length: float = 200.0,
    width: float = 200.0,
    surface_elevation: float = 0.0,
    depth: float = 50.0,
    wid: str = "basin",
) -> WaterColumn:
    rho = load_liquid(liquid_id).density.value
    return WaterColumn(
        id=wid,
        liquid_id=liquid_id,
        density=rho,
        x=x,
        y=y,
        yaw=yaw,
        length=length,
        width=width,
        surface_elevation=surface_elevation,
        depth=depth,
    )


def _single_sphere_project(*, planet: str, radius: float, density: float, z_pos: float) -> Project:
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "body",
                "operation": "add",
                "primitive": {"kind": "sphere", "radius": _ax(radius)},
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    }
    material = {
        "id": "hull-mat",
        "name": "Neutral hull material",
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(2.5e8, "Pa"),
        "elastic_modulus": _q(7.0e10, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "hull", "name": "Spherical AUV hull", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "auv",
        "part": "hull",
        "material": "hull-mat",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.0, "y": 0.0, "z": z_pos},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
        }
    )


def _no_ground_contact(model: mujoco.MjModel) -> mujoco.MjModel:
    """Disable ground plane contact so a submerged body moves freely through deep water."""
    model.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    return model


def _sample_declared_thruster(*, max_thrust_n: float = 40.0, diameter_m: float = 0.1) -> UnderwaterThrusterSpec:
    return make_declared_thruster(
        part_id="thruster-uuv-40n",
        name="Declared 40 N Underwater Thruster",
        curve_points=(
            (0.0, 0.0),
            (1000.0, 0.25 * max_thrust_n),
            (2000.0, 0.60 * max_thrust_n),
            (3000.0, max_thrust_n),
        ),
        propeller_diameter_m=diameter_m,
        max_rpm=3000.0,
        declared_by="engineer",
        reason="FL-03e user-declared underwater thruster curve for test bench",
        reference_liquid_id="freshwater",
        motor_efficiency=0.80,
    )


def _sample_cited_thruster() -> UnderwaterThrusterSpec:
    return make_cited_thruster(
        part_id="thruster-cited-t200",
        name="Cited 16V Underwater Thruster",
        curve_points=(
            (-3000.0, -35.0),
            (0.0, 0.0),
            (1500.0, 12.0),
            (3000.0, 45.0),
        ),
        propeller_diameter_m=0.076,
        max_rpm=3000.0,
        source_ref="Blue Robotics T200 Thruster Technical Data (16 V freshwater static bollard test), accessed 2026-12-09",
        source_locator="Performance Chart (16 V forward/reverse thrust vs RPM)",
        source_url="https://bluerobotics.com/store/thrusters/t100-t200-thrusters/t200-thruster-r2-rp/",
        reference_liquid_id="freshwater",
        torque_points=((0.0, 0.0), (1500.0, 0.35), (3000.0, 1.40)),
        motor_efficiency=0.78,
    )


def _make_battery(energy_j: float, *, part_id: str = "bat-4s") -> Supply:
    cap = Quantity(
        value=energy_j,
        unit=Unit.J,
        badge=Badge.DECLARED,
        source=Source(ref="FL-03e test battery capacity", declared_by="engineer"),
    )
    return Supply(
        part_id=part_id,
        role=PartRole.BATTERY,
        capacity=cap,
        remaining=energy_j,
        input_badges=(Badge.DECLARED,),
    )


# ---------------------------------------------------------------------------
# 1. Provenance, badges & assumption-table out-of-scope contract (V1/V5)
# ---------------------------------------------------------------------------


def test_water_thruster_spec_provenance_cited_and_declared_badges():
    declared = _sample_declared_thruster()
    cited = _sample_cited_thruster()

    assert declared.spec_badge is Badge.DECLARED
    assert declared.spec_badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED] == "사용자 선언"
    assert declared.thrust_curve.source.declared_by == "engineer"

    assert cited.spec_badge is Badge.CITE
    assert cited.spec_badge_label_ko == BADGE_LABEL_KO[Badge.CITE] == "인용"
    assert cited.thrust_curve.source.locator is not None
    assert cited.thrust_curve.source.url is not None

    # Cited curve without locator or url must be rejected
    with pytest.raises(UnderwaterThrusterError, match="locator or source.url"):
        ThrustRpmCurve(
            points=(ThrustRpmPoint(0.0, 0.0), ThrustRpmPoint(1000.0, 10.0)),
            badge=Badge.CITE,
            source=Source(ref="Some datasheet without locator"),
        )

    # Non-increasing RPM points must be rejected
    with pytest.raises(UnderwaterThrusterError, match="strictly increasing"):
        ThrustRpmCurve(
            points=(ThrustRpmPoint(1000.0, 5.0), ThrustRpmPoint(1000.0, 10.0)),
            badge=Badge.DECLARED,
            source=Source(ref="invalid duplicate rpm", declared_by="user"),
        )


def test_water_thruster_assumptions_mark_propeller_hydrodynamics_out_of_scope():
    declared = _sample_declared_thruster()
    cited = _sample_cited_thruster()

    assert underwater_thruster_labels(()) == ()
    assert underwater_thruster_labels((declared,)) == (UNDERWATER_THRUSTER_LABEL,)
    assert "프로펠러 유체역학" in UNDERWATER_THRUSTER_LABEL
    assert "모델 밖" in UNDERWATER_THRUSTER_LABEL

    model_lbls = underwater_thruster_model_labels((declared,))
    assert len(model_lbls) == 1
    assert model_lbls[0].text == UNDERWATER_THRUSTER_LABEL

    assert any("프로펠러 유체역학" in s and "모델 밖" in s for s in UNDERWATER_THRUSTER_OUT_OF_SCOPE)

    rows = underwater_thruster_assumptions((declared, cited))
    by_key = {r.key: r for r in rows}

    assert "propeller_hydrodynamics_out_of_scope" in by_key
    oos_row = by_key["propeller_hydrodynamics_out_of_scope"]
    assert oos_row.label == PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE
    assert "프로펠러 유체역학" in oos_row.label and "모델 밖" in oos_row.label
    assert oos_row.editable is False

    # Declared and cited max-thrust rows preserve their V5 badges
    dec_row = by_key["water_thruster_max_thrust_thruster_uuv_40n"]
    assert dec_row.value.badge is Badge.DECLARED
    assert "사용자 선언" in dec_row.label

    cit_row = by_key["water_thruster_max_thrust_thruster_cited_t200"]
    assert cit_row.value.badge is Badge.CITE
    assert "인용" in cit_row.label

    # Vapor-pressure row carries [확인 필요]
    vp_row = by_key["water_thruster_vapor_pressure_thruster_uuv_40n"]
    assert CAVITATION_WARNING_TAG in vp_row.label
    assert vp_row.value == DEFAULT_WATER_VAPOR_PRESSURE


# ---------------------------------------------------------------------------
# 2. Above-surface zero thrust & density scaling
# ---------------------------------------------------------------------------


def test_water_thruster_zero_thrust_above_water_and_outside_basin():
    spec = _sample_declared_thruster(max_thrust_n=40.0)
    water = _make_water(liquid_id="freshwater", length=20.0, width=20.0, surface_elevation=0.0, depth=10.0)

    # Above free surface (z > surface_elevation)
    above = evaluate_underwater_thruster(spec, rpm=3000.0, waters=water, world_pos=(0.0, 0.0, 0.05))
    assert above.submerged is False
    assert above.raw_thrust == 0.0
    assert above.effective_thrust == 0.0
    assert above.shaft_torque == 0.0
    assert above.mechanical_power == 0.0
    assert above.electrical_power == 0.0
    assert above.cavitation is None
    assert above.warnings == ()

    # Outside lateral bounds of water column
    outside = evaluate_underwater_thruster(spec, rpm=3000.0, waters=water, world_pos=(15.0, 0.0, -2.0))
    assert outside.submerged is False
    assert outside.effective_thrust == 0.0

    # Below bed elevation
    below_bed = evaluate_underwater_thruster(spec, rpm=3000.0, waters=water, world_pos=(0.0, 0.0, -10.5))
    assert below_bed.submerged is False
    assert below_bed.effective_thrust == 0.0


def test_water_thruster_density_scaling_freshwater_vs_seawater_and_reverse():
    spec = _sample_declared_thruster(max_thrust_n=40.0)
    fw = _make_water(liquid_id="freshwater")
    sw = _make_water(liquid_id="seawater")
    rho_fw = load_liquid("freshwater").density.value
    rho_sw = load_liquid("seawater").density.value

    # At 1500 RPM (midpoint between 1000 RPM -> 10 N and 2000 RPM -> 24 N -> 17 N in freshwater)
    ev_fw = evaluate_underwater_thruster(spec, rpm=1500.0, waters=fw, world_pos=(0.0, 0.0, -5.0))
    ev_sw = evaluate_underwater_thruster(spec, rpm=1500.0, waters=sw, world_pos=(0.0, 0.0, -5.0))

    assert ev_fw.submerged and ev_sw.submerged
    assert ev_fw.cavitation is not None and not ev_fw.cavitation.cavitating
    assert ev_sw.cavitation is not None and not ev_sw.cavitation.cavitating
    assert ev_fw.raw_thrust == pytest.approx(17.0, rel=1e-12)
    assert ev_sw.raw_thrust == pytest.approx(17.0 * (rho_sw / rho_fw), rel=1e-12)
    assert ev_sw.effective_thrust > ev_fw.effective_thrust

    # Antisymmetric reverse thrust with reverse_efficiency = 0.8
    ev_rev = evaluate_underwater_thruster(spec, rpm=-1500.0, waters=fw, world_pos=(0.0, 0.0, -5.0))
    assert ev_rev.raw_thrust == pytest.approx(-0.8 * 17.0, rel=1e-12)

    # Cited thruster with explicit negative branch (-3000 RPM -> -35 N)
    cited = _sample_cited_thruster()
    ev_cited_rev = evaluate_underwater_thruster(cited, rpm=-3000.0, waters=fw, world_pos=(0.0, 0.0, -5.0))
    assert ev_cited_rev.raw_thrust == pytest.approx(-35.0, rel=1e-12)


# ---------------------------------------------------------------------------
# 3. Cavitation limit, vapor pressure & [확인 필요] warning
# ---------------------------------------------------------------------------


def test_water_thruster_cavitation_limit_and_vapor_pressure_warning():
    rho_fw = load_liquid("freshwater").density.value
    p_atm = load_liquid("freshwater").reference_pressure.value
    g_earth = load_body("earth").gravity.value

    # High RPM near the surface triggers tip-speed cavitation (D = 0.25 m, RPM = 3000 -> v_tip = 39.27 m/s)
    # q_tip = 0.5 * 998.2 * 39.27^2 ~ 7.70e5 Pa -> sigma ~ (101325 + rho*g*0.2 - 2338.8) / 7.70e5 ~ 0.131 < 0.35
    spec = make_declared_thruster(
        part_id="thruster-fast",
        name="High tip-speed thruster",
        curve_points=((0.0, 0.0), (3000.0, 100.0)),
        propeller_diameter_m=0.25,
        max_rpm=3000.0,
        declared_by="engineer",
        reason="cavitation boundary test",
    )
    fw = _make_water(liquid_id="freshwater", depth=100.0)

    shallow = evaluate_underwater_thruster(spec, rpm=3000.0, waters=fw, world_pos=(0.0, 0.0, -0.2))
    assert shallow.cavitation is not None
    assert shallow.cavitation.cavitating is True
    assert shallow.cavitation.warning is not None
    assert CAVITATION_WARNING_TAG in shallow.cavitation.warning
    assert any(CAVITATION_WARNING_TAG in w for w in shallow.warnings)

    # Exact formula check for cavitation number and derate factor
    v_tip = math.pi * 0.25 * 3000.0 / 60.0
    p_local = p_atm + rho_fw * g_earth * 0.2
    expected_sigma = (p_local - DEFAULT_WATER_VAPOR_PRESSURE.value) / (0.5 * rho_fw * v_tip * v_tip)
    assert shallow.cavitation.cavitation_number == pytest.approx(expected_sigma, rel=1e-12)
    expected_derate = expected_sigma / DEFAULT_CRITICAL_CAVITATION_NUMBER.value
    assert shallow.cavitation.derate_factor == pytest.approx(expected_derate, rel=1e-12)
    assert shallow.effective_thrust == pytest.approx(100.0 * expected_derate, rel=1e-12)

    # Deep submergence increases local hydrostatic pressure -> suppresses cavitation
    deep = evaluate_underwater_thruster(spec, rpm=3000.0, waters=fw, world_pos=(0.0, 0.0, -30.0))
    assert deep.cavitation is not None
    assert deep.cavitation.cavitating is False
    assert deep.cavitation.warning is None
    assert deep.effective_thrust == pytest.approx(100.0, rel=1e-12)

    # Low ambient pressure below vapor pressure (e.g., near-vacuum chamber / Mars low pressure) -> full cavitation
    vac_cav = check_cavitation(
        liquid_density=rho_fw,
        gravity=g_earth,
        submerged_depth=0.05,
        rpm=1000.0,
        propeller_diameter=0.1,
        ambient_pressure=600.0,
        vapor_pressure=DEFAULT_WATER_VAPOR_PRESSURE.value,
        critical_cavitation_number=0.35,
    )
    assert vac_cav.cavitating is True
    assert vac_cav.cavitation_number == 0.0
    assert vac_cav.derate_factor == 0.0
    assert vac_cav.warning is not None and CAVITATION_WARNING_TAG in vac_cav.warning


# ---------------------------------------------------------------------------
# 4. Torque load & battery power draw / rationing
# ---------------------------------------------------------------------------


def test_water_thruster_torque_load_and_battery_power_draw():
    fw = _make_water(liquid_id="freshwater")
    rho_fw = load_liquid("freshwater").density.value

    # Explicit torque curve (cited thruster)
    cited = _sample_cited_thruster()
    ev_cited = evaluate_underwater_thruster(cited, rpm=1500.0, waters=fw, world_pos=(0.0, 0.0, -5.0))
    omega = 1500.0 * 2.0 * math.pi / 60.0
    assert ev_cited.shaft_torque == pytest.approx(0.35, rel=1e-12)
    assert ev_cited.mechanical_power == pytest.approx(0.35 * omega, rel=1e-12)
    assert ev_cited.electrical_power == pytest.approx((0.35 * omega) / 0.78, rel=1e-12)

    # Lumped K_Q torque model when no torque curve is provided
    declared = _sample_declared_thruster(diameter_m=0.1)
    ev_dec = evaluate_underwater_thruster(declared, rpm=1800.0, waters=fw, world_pos=(0.0, 0.0, -5.0))
    n_rps = 1800.0 / 60.0
    expected_q = declared.torque_coefficient.value * rho_fw * (n_rps ** 2) * (0.1 ** 5)
    expected_omega = 1800.0 * 2.0 * math.pi / 60.0
    assert ev_dec.shaft_torque == pytest.approx(expected_q, rel=1e-12)
    assert ev_dec.mechanical_power == pytest.approx(expected_q * expected_omega, rel=1e-12)
    assert ev_dec.electrical_power == pytest.approx(expected_q * expected_omega / 0.80, rel=1e-12)


def test_water_thruster_runtime_battery_rationing_and_depletion():
    rho_fw = load_liquid("freshwater").density.value
    project = _single_sphere_project(planet="earth", radius=0.25, density=rho_fw, z_pos=-5.0)
    tree = build_body_tree(project)
    mj_model = _no_ground_contact(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    mj_model.opt.timestep = 0.01
    mj_data = mujoco.MjData(mj_model)

    water = _make_water(liquid_id="freshwater")
    spec = _sample_cited_thruster()
    # At 1500 RPM (cmd = 0.5): Q = 0.35 N*m, omega = 50*pi rad/s, P_mech = 54.978 W, P_elec = 70.484 W
    # Energy per 0.01 s step ~ 0.70484 J. Give battery exactly 1.5 steps of energy.
    omega = 1500.0 * 2.0 * math.pi / 60.0
    p_elec = (0.35 * omega) / 0.78
    step_e = p_elec * 0.01
    bat = _make_battery(1.5 * step_e)

    mount = MountedUnderwaterThruster(
        id="t-main",
        body=tree.bodies[0].id,
        spec=spec,
        position=(0.0, 0.0, 0.0),
        direction=(1.0, 0.0, 0.0),
        battery_id="bat-1",
    )
    compiled = compile_underwater_thrusters(tree, (mount,), waters=(water,))
    runtime = UnderwaterThrusterRuntime(mj_model, compiled, batteries={"bat-1": bat})

    # Step 1: full satisfaction (1.0), 0.5 * step_e remains
    r1 = runtime.step(mj_data, commands={"t-main": 0.5})
    assert r1.thrusters[0].battery_satisfied == pytest.approx(1.0, rel=1e-12)
    assert r1.thrusters[0].applied_thrust == pytest.approx(12.0, rel=1e-12)
    assert r1.battery_remaining["bat-1"] == pytest.approx(0.5 * step_e, rel=1e-12)

    # Step 2: 50% rationed -> half thrust, battery depleted to 0
    r2 = runtime.step(mj_data, commands={"t-main": 0.5})
    assert r2.thrusters[0].battery_satisfied == pytest.approx(0.5, rel=1e-12)
    assert r2.thrusters[0].applied_thrust == pytest.approx(6.0, rel=1e-12)
    assert r2.battery_remaining["bat-1"] == pytest.approx(0.0, abs=1e-15)

    # Step 3: battery empty -> 0 thrust
    r3 = runtime.step(mj_data, commands={"t-main": 0.5})
    assert r3.thrusters[0].battery_satisfied == 0.0
    assert r3.thrusters[0].applied_thrust == 0.0


# ---------------------------------------------------------------------------
# 5. Core DoD: Equilibrium speed (thrust == water drag) vs hand calculation
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "liquid_id, thrust_ref_n",
    [
        ("freshwater", 30.0),
        ("seawater", 30.0),
    ],
)
def test_water_thruster_equilibrium_speed_matches_hand_calculation(liquid_id: str, thrust_ref_n: float):
    """DoD test: underwater thrust balancing lumped quadratic water drag reaches
    `v_eq = sqrt(2 * T_eff / (rho_w * C_d * A))` in MuJoCo simulation.

    Uses a neutrally buoyant sphere (`rho_body == rho_w`, so gravity + buoyancy cancel
    identically and vertical velocity stays 0) driven along +X by a centre-mounted
    underwater thruster with reaction torque disabled (`apply_reaction_torque=False`,
    zero lever arm) so motion is pure 1D translation:

        m * dv/dt = T_eff - 1/2 * rho_w * C_d * A * v^2
        => v_eq = sqrt(2 * T_eff / (rho_w * C_d * A))
    """
    rho_w = load_liquid(liquid_id).density.value
    rho_fw = load_liquid("freshwater").density.value
    radius = 0.25

    project = _single_sphere_project(planet="earth", radius=radius, density=rho_w, z_pos=-10.0)
    tree = build_body_tree(project)
    mj_model = _no_ground_contact(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    mj_model.opt.timestep = 0.005
    mj_data = mujoco.MjData(mj_model)

    # Verify MuJoCo global medium stays off (FL-01 contract)
    assert mj_model.opt.density == 0.0
    assert mj_model.opt.viscosity == 0.0

    water = _make_water(liquid_id=liquid_id, length=400.0, width=200.0, surface_elevation=0.0, depth=50.0)
    buoy_rt = BuoyancyRuntime(mj_model, compile_buoyancy(tree, waters=(water,)))
    drag_rt = WaterDragRuntime(mj_model, compile_water_drag(tree, waters=(water,)))

    spec = make_declared_thruster(
        part_id="thruster-eq",
        name="Equilibrium benchmark thruster",
        curve_points=((0.0, 0.0), (2000.0, thrust_ref_n)),
        propeller_diameter_m=0.08,
        max_rpm=2000.0,
        declared_by="engineer",
        reason="FL-03e equilibrium speed hand-calculation benchmark",
        reference_liquid_id="freshwater",
    )
    # Disable reaction torque for pure 1D translation comparison
    spec_pure = UnderwaterThrusterSpec(
        part_id=spec.part_id,
        name=spec.name,
        thrust_curve=spec.thrust_curve,
        propeller_diameter=spec.propeller_diameter,
        max_rpm=spec.max_rpm,
        reference_liquid_id=spec.reference_liquid_id,
        apply_reaction_torque=False,
    )
    mount = MountedUnderwaterThruster(
        id="prop-1",
        body=tree.bodies[0].id,
        spec=spec_pure,
        position=(0.0, 0.0, 0.0),
        direction=(1.0, 0.0, 0.0),
    )
    thruster_rt = UnderwaterThrusterRuntime(
        mj_model,
        compile_underwater_thrusters(tree, (mount,), waters=(water,)),
    )

    # Hand-calculated equilibrium speed
    # T_eff = T_ref * (rho_w / rho_fw), C_d * A = SPHERE_CD * pi * r^2
    t_eff = thrust_ref_n * (rho_w / rho_fw)
    cd_a = SPHERE_CD.value * math.pi * radius * radius
    v_eq_hand = math.sqrt(2.0 * t_eff / (rho_w * cd_a))
    assert equilibrium_speed(t_eff, liquid_density=rho_w, drag_area=cd_a) == pytest.approx(v_eq_hand, rel=1e-12)

    # Step 20 seconds (4000 steps at dt=0.005 s) — time constant tau = m / (rho*Cd*A*v_eq) ~ 1.4 s -> >14*tau
    for _ in range(4000):
        mujoco.mj_step1(mj_model, mj_data)
        drag_rt.apply(mj_data)
        buoy_rt.apply(mj_data)
        report = thruster_rt.apply(mj_data, commands={"prop-1": 1.0})
        mujoco.mj_step2(mj_model, mj_data)
        thruster_rt.restore(mj_data)
        buoy_rt.restore(mj_data)
        drag_rt.restore(mj_data)

    assert report.thrusters[0].submerged is True
    assert report.thrusters[0].cavitating is False
    assert report.thrusters[0].applied_thrust == pytest.approx(t_eff, rel=1e-12)

    # Compare simulated steady-state velocity against hand calculation (within 0.1%)
    vx = float(mj_data.qvel[0])
    vy = float(mj_data.qvel[1])
    vz = float(mj_data.qvel[2])
    assert vx == pytest.approx(v_eq_hand, rel=1e-3)
    assert abs(vy) < 1e-9
    assert abs(vz) < 1e-6

    # xfrc_applied cleanly restored after step loop
    assert np.all(mj_data.xfrc_applied == 0.0)


def test_water_thruster_runtime_above_surface_zero_force_and_deterministic_hash():
    rho_fw = load_liquid("freshwater").density.value
    project = _single_sphere_project(planet="earth", radius=0.2, density=rho_fw, z_pos=0.2)
    tree = build_body_tree(project)
    water = _make_water(liquid_id="freshwater", surface_elevation=-1.0, depth=10.0)
    spec = _sample_declared_thruster(max_thrust_n=50.0)
    mount = MountedUnderwaterThruster(id="prop-air", body=tree.bodies[0].id, spec=spec)
    compiled = compile_underwater_thrusters(tree, (mount,), waters=(water,))

    # Above surface (z = 0.2 > surface_elevation = -1.0): thruster adds zero horizontal force -> vx stays 0
    mj_model = _no_ground_contact(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    mj_data = mujoco.MjData(mj_model)
    rt = UnderwaterThrusterRuntime(mj_model, compiled)

    for _ in range(20):
        rep = rt.step(mj_data, commands={"prop-air": 1.0})
        assert rep.thrusters[0].submerged is False
        assert rep.thrusters[0].applied_thrust == 0.0
    assert float(mj_data.qvel[0]) == 0.0
    assert float(mj_data.qpos[0]) == 0.0

    # Trajectory hash determinism across repeated submerged runs
    def _run_hash() -> str:
        p = _single_sphere_project(planet="earth", radius=0.2, density=rho_fw, z_pos=-3.0)
        t = build_body_tree(p)
        m = _no_ground_contact(mujoco.MjModel.from_xml_string(to_mjcf(t)))
        d = mujoco.MjData(m)
        comp = compile_underwater_thrusters(
            t,
            (MountedUnderwaterThruster(id="p1", body=t.bodies[0].id, spec=spec, position=(0.0, 0.0, -0.05)),),
            waters=(water,),
        )
        r = UnderwaterThrusterRuntime(m, comp)
        h = hashlib.sha256()
        for _ in range(50):
            r.step(d, commands={"p1": 0.75})
            h.update(d.qpos.tobytes())
            h.update(d.qvel.tobytes())
        return h.hexdigest()

    assert _run_hash() == _run_hash()
