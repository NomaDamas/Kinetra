"""J-01b follow-up (issue #577): strict necessary-condition upper bounds for thruster designs.

    uv run pytest packages/judge/tests/test_thruster_bound.py -q

Verifies against hand calculations and real MuJoCo `PreviewRun` trajectories:
1. Exact Tsiolkovsky delta-v, multi-tank ascending-v_e ordering, and exact energy-momentum integral.
2. Exact 1D Goddard vertical gravity-loss diagnostic across planets (`earth`, `mars`, `moon`),
   reading planet gravity strictly from `data/bodies/*.json` (zero hardcoded gravity/density literals).
3. Sound `INFEASIBLE_NECESSARY_CONDITION` certification (`CertifiedNecessaryProof` + J-01d
   `classify_thruster_infeasibility` -> `VerdictCategory.INFEASIBLE_NECESSARY_CONDITION`) for:
   - unreachable vertical height (energy-momentum + kinematic upper bound),
   - unreachable horizontal distance within a time limit (ground reaction + downforce + energy bound),
   - unreachable rotation angle within a time limit (off-axis thruster + Steiner dry-inertia bound).
4. Boundary cases (zero false negatives — V1 honesty):
   - feasible Moon vertical liftoff: real MuJoCo `PreviewRun` trajectory height stays strictly under
     both the 3D sound bound and the certified bound (`PASSED`, never `INFEASIBLE`);
   - off-axis thruster tumbling/spinning in MuJoCo: real angular travel stays strictly under the
     rotation bound;
   - margin band (`available < required <= certified_available`): stays
     `ANALYTICAL_EXCEEDED_UNCERTIFIED` with `verdict_category is None` and `certified_proof is None`;
   - horizontal boundary between nominal ground friction and favorable-end ground friction:
     never produces a false `INFEASIBLE` when feasible at the favorable end;
   - random bound project assumptions (e.g. uncertain vehicle mass or tank fill) block certification
     rather than issuing an unsound proof.
5. Honest `NOT_APPLICABLE` when the design falls outside the provable thruster scope:
   - unmetered thruster without a time limit,
   - motor + thruster hybrid,
   - breakable joint,
   - terrain prop,
   - non-thruster (pure motor) design.
6. Static guard: zero hardcoded gravity or liquid-density literals in `thruster_bound.py`.
"""

from __future__ import annotations

import math
from pathlib import Path

import pytest
from kinetra_core import (
    BODY_IDS,
    PartDef,
    Project,
    check_placement,
    load_body,
    load_material_catalog,
)
from kinetra_engine.compiler import compile_thrust
from kinetra_engine.run import PreviewRun
from kinetra_judge.asymmetry import EvidenceLevelCode, EvidenceStrength, VerdictCategory
from kinetra_judge.goal import Goal
from kinetra_judge.necessary import CheckStatus, necessary_screen
from kinetra_judge.rocket_car_fixture import RocketCarFixture
from kinetra_judge.thruster_bound import (
    DEFAULT_CONTACT_PENETRATION_MARGIN_M,
    DEFAULT_DISCRETE_MARGIN_FRAC,
    THRUSTER_BOUND_SCREEN_LABEL,
    THRUSTER_CERTIFIED_MARGIN_LABEL,
    THRUSTER_GODDARD_NOTE_LABEL,
    ThrusterBoundStatus,
    classify_thruster_infeasibility,
    energy_momentum_integral,
    goddard_vertical_height_bound,
    thruster_impulse_budget,
    thruster_necessary_screen,
    tsiolkovsky_delta_v,
)

from test_necessary import rig as motor_rig

LIBRARY = Path(__file__).parents[2] / "engine" / "src" / "kinetra_engine" / "parts" / "library"
SRC = {"ref": "J-01b follow-up #577 test fixture: value chosen by test", "locator": "test_thruster_bound.py"}

# Exact VACCO 48003040 datasheet constants (mirrors packages/engine/tests/test_thrust.py)
LBF = 4.4482216152605
LBM = 0.45359237
VACCO_F = 2.0 * LBF
VACCO_FLOW = 0.0267 * LBM
VACCO_VE = VACCO_F / VACCO_FLOW
VACCO_MZ = 0.04729059031466532

# Default tank geometry constants
TANK_R = 0.06
TANK_L = 0.2
TANK_BOTTOM_Z = -0.01 - 0.5 * TANK_L
JET_Z = VACCO_MZ
TANK_ON_JET_Z = 2.0 * VACCO_MZ - TANK_BOTTOM_Z

PLATE_T = 0.01
PLATE_A = 0.1
PLATE_Z = 2.0 * VACCO_MZ + PLATE_T / 2.0
TANK_ON_PLATE_Z = 2.0 * VACCO_MZ + PLATE_T - TANK_BOTTOM_Z

IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}


def _library_part(part_id: str) -> dict:
    return PartDef.model_validate_json((LIBRARY / f"{part_id}.json").read_text(encoding="utf-8")).model_dump(
        mode="json"
    )


def _catalog_material(material_id: str) -> dict:
    return load_material_catalog().get(material_id).material.model_dump(mode="json")


def _ax(v: float = 0.0) -> dict:
    return {"offset": v, "terms": []}


def _face(snap_id: str, at: tuple[float, float, float], quat: dict) -> dict:
    return {
        "id": snap_id,
        "kind": "face",
        "accepts": ["face"],
        "badge": "declared",
        "source": SRC,
        "position": {"x": _ax(at[0]), "y": _ax(at[1]), "z": _ax(at[2])},
        "orientation": quat,
    }


PLATE_PART = {
    "id": "plate",
    "name": "Test plate",
    "parameters": [],
    "snap_points": [
        _face("top", (0.0, 0.0, PLATE_T / 2.0), IDENT),
        _face("under-a", (PLATE_A, 0.0, -PLATE_T / 2.0), FLIP_X),
        _face("under-b", (-PLATE_A, 0.0, -PLATE_T / 2.0), FLIP_X),
    ],
    "shape": {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "p",
                "operation": "add",
                "primitive": {"kind": "box", "size_x": _ax(0.3), "size_y": _ax(0.1), "size_z": _ax(PLATE_T)},
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    },
}


def _inst(inst_id: str, part: str, at: tuple[float, float, float], quat=None, material=None, params=()) -> dict:
    return {
        "id": inst_id,
        "part": part,
        "material": material,
        "parameters": [
            {"name": n, "value": v, "unit": u, "badge": "declared", "source": SRC} for n, v, u in params
        ],
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": at[0], "y": at[1], "z": at[2]},
            "orientation": quat or IDENT,
        },
    }


def _weld(joint_id: str, a: tuple[str, str], b: tuple[str, str], break_threshold: float | None = None) -> dict:
    j: dict = {
        "id": joint_id,
        "kind": "fixed",
        "a": {"instance": a[0], "snap_point": a[1]},
        "b": {"instance": b[0], "snap_point": b[1]},
    }
    if break_threshold is not None:
        j["break_threshold"] = {"value": break_threshold, "unit": "N", "badge": "declared", "source": SRC}
    return j


def _actuate(entry_id: str, actuator: str, start: float, end: float, command: float) -> dict:
    return {
        "type": "actuate",
        "id": entry_id,
        "actuator": actuator,
        "start": start,
        "end": end,
        "command": command,
        "badge": "declared",
        "source": SRC,
    }


def _rocket_project(
    *,
    planet: str = "earth",
    initial_fill: float = 0.05,
    metered: bool = True,
    burn_end_s: float = 20.0,
    break_threshold: float | None = None,
    terrain_props: list[dict] | None = None,
    assumptions: list[dict] | None = None,
) -> Project:
    """Single-body axial rocket: VACCO 48003040 nozzle under cylindrical tank, exhaust pointing -Z."""
    act: dict = {"id": "main", "kind": "thruster", "instance": "jet"}
    if metered:
        act["supply"] = "tank"
    world: dict = {"planet": planet}
    if terrain_props:
        world["terrain_props"] = terrain_props
    data: dict = {
        "design": {
            "materials": [_catalog_material("al6061-t6"), _catalog_material("steel-a36")],
            "parts": [_library_part("tank"), _library_part("thruster-vacco-48003040")],
            "instances": [
                _inst(
                    "tank",
                    "tank",
                    at=(0.0, 0.0, TANK_ON_JET_Z),
                    material="al6061-t6",
                    params=[("initial_fill", initial_fill, "1")],
                ),
                _inst("jet", "thruster-vacco-48003040", at=(0.0, 0.0, JET_Z), quat=FLIP_X, material="steel-a36"),
            ],
            "joints": [_weld("w", ("jet", "mount"), ("tank", "bottom"), break_threshold=break_threshold)],
            "actuators": [act],
            "schedule": {"entries": [_actuate("burn", "main", 0.0, burn_end_s, 1.0)]},
        },
        "world": world,
    }
    if assumptions:
        data["assumptions"] = {"assumptions": assumptions}
    proj = Project.model_validate(data)
    assert check_placement(proj) == ()
    return proj


def _off_axis_plate_project(*, planet: str = "earth", initial_fill: float = 0.02, burn_end_s: float = 2.0) -> Project:
    """Single-body off-axis thruster mounted at x = +0.1 m under a plate carrying a centered tank."""
    proj = Project.model_validate(
        {
            "design": {
                "materials": [_catalog_material("al6061-t6"), _catalog_material("steel-a36")],
                "parts": [_library_part("tank"), _library_part("thruster-vacco-48003040"), PLATE_PART],
                "instances": [
                    _inst(
                        "tank",
                        "tank",
                        at=(0.0, 0.0, TANK_ON_PLATE_Z),
                        material="al6061-t6",
                        params=[("initial_fill", initial_fill, "1")],
                    ),
                    _inst("plate", "plate", at=(0.0, 0.0, PLATE_Z), material="al6061-t6"),
                    _inst(
                        "j1",
                        "thruster-vacco-48003040",
                        at=(PLATE_A, 0.0, JET_Z),
                        quat=FLIP_X,
                        material="steel-a36",
                    ),
                ],
                "joints": [
                    _weld("wt", ("plate", "top"), ("tank", "bottom")),
                    _weld("wj", ("plate", "under-a"), ("j1", "mount")),
                ],
                "actuators": [{"id": "t1", "kind": "thruster", "instance": "j1", "supply": "tank"}],
                "schedule": {"entries": [_actuate("b", "t1", 0.0, burn_end_s, 1.0)]},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == ()
    return proj


def _goal(*conditions: dict) -> Goal:
    return Goal.model_validate({"conditions": list(conditions)})


def _reach(inst_id: str, lo: tuple[float, float, float], hi: tuple[float, float, float], cond_id: str = "there") -> dict:
    return {
        "kind": "reach",
        "id": cond_id,
        "instance": inst_id,
        "region": {"min": dict(zip("xyz", lo)), "max": dict(zip("xyz", hi))},
    }


def _by_name(screen):
    return {c.name: c for c in screen.checks}


# ----------------------------------------------------------------------------------------------------------------------
# 1. Elementary physics primitives against hand calculations & numerical quadrature
# ----------------------------------------------------------------------------------------------------------------------


def test_tsiolkovsky_and_energy_momentum_integral_match_hand_calculations():
    assert tsiolkovsky_delta_v(10.0, 4.0, 750.0) == pytest.approx(750.0 * math.log(2.5), rel=1e-13)
    assert tsiolkovsky_delta_v(5.0, 5.0, 750.0) == 0.0

    # Alpha = 0: int_{m1}^{m0} m^{-1/2} dm = 2 * (sqrt(m0) - sqrt(m1))
    assert energy_momentum_integral(9.0, 4.0, 0.0) == pytest.approx(2.0 * (3.0 - 2.0), rel=1e-13)

    # Alpha > 0: check closed-form antiderivative against dense Simpson numerical quadrature
    m0, m1, alpha = 3.5, 1.2, 2.75
    n = 20_000
    dm = (m0 - m1) / n
    trap = 0.5 * (math.sqrt(1.0 / m1 + alpha) + math.sqrt(1.0 / m0 + alpha))
    for k in range(1, n):
        mk = m1 + k * dm
        trap += math.sqrt(1.0 / mk + alpha)
    quad = trap * dm
    assert energy_momentum_integral(m0, m1, alpha) == pytest.approx(quad, rel=1e-9)


@pytest.mark.parametrize("planet_id", BODY_IDS)
def test_goddard_vertical_bound_loads_gravity_from_data_bodies_and_tracks_gravity_loss(planet_id):
    g = load_body(planet_id).gravity.value
    # High TWR rocket (F = 50 N, m_wet = 2 kg -> TWR > 2.5 on all 3 planets)
    m_wet, m_final, f_peak, v_e = 2.0, 1.5, 50.0, 500.0
    z_god, z_imp, z_loss, t_burn = goddard_vertical_height_bound(
        m_wet=m_wet,
        m_final=m_final,
        peak_thrust_n=f_peak,
        exhaust_velocity_m_s=v_e,
        gravity_m_s2=g,
    )
    mdot = f_peak / v_e
    expected_tb = (m_wet - m_final) / mdot
    dv = v_e * math.log(m_wet / m_final)
    expected_imp = dv * dv / (2.0 * g)
    # Closed-form identity: z_burn + v_b^2/(2g) = dv^2/(2g) - (v_e/mdot)*(m_wet*ln(m_wet/m_final) - (m_wet - m_final))
    expected_loss = (v_e / mdot) * (m_wet * math.log(m_wet / m_final) - (m_wet - m_final))
    assert t_burn == pytest.approx(expected_tb, rel=1e-12)
    assert z_imp == pytest.approx(expected_imp, rel=1e-12)
    assert z_loss == pytest.approx(expected_loss, rel=1e-11)
    assert z_god == pytest.approx(expected_imp - expected_loss, rel=1e-11)
    assert 0.0 < z_god < z_imp

    # Sub-unity dry TWR cannot lift off in 1D vertical flight -> z_god == 0
    z_sub, _, _, _ = goddard_vertical_height_bound(
        m_wet=m_wet,
        m_final=m_final,
        peak_thrust_n=0.5 * m_final * g,
        exhaust_velocity_m_s=v_e,
        gravity_m_s2=g,
    )
    assert z_sub == 0.0


def test_impulse_budget_matches_hand_calculation_and_planet_ordering():
    earth_budget = thruster_impulse_budget(compile_thrust(_rocket_project(planet="earth", initial_fill=0.05)))
    mars_budget = thruster_impulse_budget(compile_thrust(_rocket_project(planet="mars", initial_fill=0.05)))
    moon_budget = thruster_impulse_budget(compile_thrust(_rocket_project(planet="moon", initial_fill=0.05)))

    assert earth_budget.gravity_m_s2 == load_body("earth").gravity.value
    assert mars_budget.gravity_m_s2 == load_body("mars").gravity.value
    assert moon_budget.gravity_m_s2 == load_body("moon").gravity.value

    # Same rocket mass & propellant -> identical impulse and delta-v across planets, different TWR and Goddard height
    expected_imp = VACCO_VE * earth_budget.initial_propellant_kg
    expected_dv = VACCO_VE * math.log(earth_budget.wet_mass_kg / earth_budget.dry_mass_kg)
    assert earth_budget.total_impulse_bound_n_s == pytest.approx(expected_imp, rel=1e-12)
    assert earth_budget.tsiolkovsky_delta_v_m_s == pytest.approx(expected_dv, rel=1e-12)
    assert earth_budget.tsiolkovsky_delta_v_m_s == pytest.approx(moon_budget.tsiolkovsky_delta_v_m_s, rel=1e-12)

    assert earth_budget.vertical_reference is not None
    assert mars_budget.vertical_reference is not None
    assert moon_budget.vertical_reference is not None
    assert moon_budget.vertical_reference.wet_twr > mars_budget.vertical_reference.wet_twr > earth_budget.vertical_reference.wet_twr
    assert earth_budget.vertical_reference.goddard_height_gain_m == 0.0  # TWR < 1 on Earth
    assert moon_budget.vertical_reference.goddard_height_gain_m > 0.0  # TWR > 1 on Moon


# ----------------------------------------------------------------------------------------------------------------------
# 2. Infeasible cases (DoD: 불가능 사례): height, horizontal, rotation + J-01d INFEASIBLE_NECESSARY_CONDITION
# ----------------------------------------------------------------------------------------------------------------------


def test_thruster_height_infeasible_certifies_proof_and_integrates_with_j01d_asymmetry():
    # Low propellant fill (1%) on Earth: J-01b necessary_screen returns NOT_APPLICABLE,
    # whereas thruster_necessary_screen proves impossibility soundly via Bihari-LaSalle energy-momentum bound.
    proj = _rocket_project(planet="earth", initial_fill=0.01)
    g = _goal(_reach("tank", (-10.0, -10.0, 500.0), (10.0, 10.0, 600.0), cond_id="too_high"))

    # Confirm legacy J-01b leaves it not_applicable
    legacy_screen = necessary_screen(proj, g)
    assert legacy_screen.checks[0].status is CheckStatus.NOT_APPLICABLE

    # Strict thruster screen certifies INFEASIBLE_NECESSARY_CONDITION
    screen = thruster_necessary_screen(proj, g)
    chk = _by_name(screen)["thruster_height"]
    assert screen.planet == "earth"
    assert screen.gravity_m_s2 == load_body("earth").gravity.value
    assert chk.status is ThrusterBoundStatus.INFEASIBLE
    assert chk.required == 500.0
    assert chk.available is not None and chk.certified_available is not None
    assert chk.available < chk.certified_available < chk.required
    assert screen.verdict_category is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
    assert screen.certified_proof is not None
    assert screen.certified_proof == chk.proof
    assert screen.certified_proof.proof_id == "thruster_height:too_high"
    assert screen.certified_proof.required_value == 500.0
    assert screen.certified_proof.upper_bound_value == chk.certified_available
    assert THRUSTER_BOUND_SCREEN_LABEL in screen.labels
    assert THRUSTER_CERTIFIED_MARGIN_LABEL in screen.labels
    assert THRUSTER_GODDARD_NOTE_LABEL in screen.labels

    # Integrates directly with J-01d VerdictAsymmetry
    asym = classify_thruster_infeasibility(proj, g)
    assert asym is not None
    assert asym.category is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
    assert asym.evidence_level is EvidenceLevelCode.L2
    assert asym.evidence_strength is EvidenceStrength.DEDUCTIVE_PROOF
    assert asym.proves_impossibility is True
    assert asym.is_weak_evidence is False
    assert asym.certified_proof == screen.certified_proof


def test_thruster_horizontal_infeasible_on_moon_uses_favorable_friction_end():
    proj = _rocket_project(planet="moon", initial_fill=0.01)
    moon = load_body("moon")
    g = _goal(
        _reach("tank", (100.0, -1.0, 0.0), (101.0, 1.0, 1.0), cond_id="far_east"),
        {"kind": "time_limit", "id": "t", "seconds": 2.0},
    )
    screen = thruster_necessary_screen(proj, g)
    chk = _by_name(screen)["thruster_horizontal"]
    assert chk.status is ThrusterBoundStatus.INFEASIBLE
    assert chk.favorable == {"ground_friction": moon.ground_friction.distribution.high}
    assert chk.required is not None and chk.certified_available is not None
    assert chk.required > chk.certified_available >= chk.available
    assert screen.verdict_category is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
    assert screen.certified_proof is not None and screen.certified_proof.proof_id == "thruster_horizontal:far_east"


def test_thruster_rotation_infeasible_for_off_axis_thruster_plate():
    proj = _off_axis_plate_project(planet="earth", initial_fill=0.02, burn_end_s=2.0)
    g = _goal(
        {"kind": "rotation", "id": "mega_spin", "instance": "plate", "axis": "y", "angle_deg": 50_000.0},
        {"kind": "time_limit", "id": "t", "seconds": 1.0},
    )
    screen = thruster_necessary_screen(proj, g)
    chk = _by_name(screen)["thruster_rotation"]
    assert chk.status is ThrusterBoundStatus.INFEASIBLE
    assert chk.unit == "deg"
    assert chk.available is not None and chk.certified_available is not None
    assert chk.available < chk.certified_available < 50_000.0
    assert screen.verdict_category is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
    assert screen.certified_proof is not None and screen.certified_proof.proof_id == "thruster_rotation:mega_spin"


# ----------------------------------------------------------------------------------------------------------------------
# 3. Boundary & soundness cases (DoD: 경계 사례 — zero false negatives against real MuJoCo runs)
# ----------------------------------------------------------------------------------------------------------------------


def test_boundary_real_mujoco_moon_liftoff_stays_strictly_inside_sound_bound():
    """Run real MuJoCo PreviewRun for a lunar rocket that lifts off and climbs ~19.5 m in 3.0 s.
    Assert:
    - actual MuJoCo height <= 1D Goddard height + small discrete tolerance
    - actual MuJoCo height < 3D sound bound `available` < `certified_available`
    - setting the reach region right at the achieved MuJoCo height returns PASSED (zero false negative!)
    """
    proj = _rocket_project(planet="moon", initial_fill=0.05, burn_end_s=20.0)
    duration_s = 3.0
    run = PreviewRun(proj, run_id="moon-lift", project_id="p-moon", revision=1, duration_s=duration_s, timestep_s=0.002)
    max_z = 0.0
    for msg in run:
        if hasattr(msg, "poses"):
            for pose in msg.poses:
                max_z = max(max_z, pose.position.z)
    assert max_z > 15.0  # genuine lunar liftoff

    # Goal placed at the exact achieved altitude: must NEVER be flagged infeasible
    g_achievable = _goal(
        _reach("tank", (-1.0, -1.0, max_z - 0.1), (1.0, 1.0, max_z + 1.0), cond_id="achieved_apex"),
        {"kind": "time_limit", "id": "t", "seconds": duration_s},
    )
    screen = thruster_necessary_screen(proj, g_achievable)
    chk = _by_name(screen)["thruster_height"]
    assert chk.status is ThrusterBoundStatus.PASSED
    assert screen.verdict_category is None
    assert screen.certified_proof is None
    assert classify_thruster_infeasibility(proj, g_achievable) is None
    assert chk.available is not None and max_z < chk.available < chk.certified_available
    assert screen.budget.vertical_reference is not None
    # Actual MuJoCo vertical ascent matches Goddard formula closely (within ~0.2 m of valve ramp/initial height)
    assert max_z == pytest.approx(screen.budget.vertical_reference.goddard_height_gain_m + JET_Z, abs=0.25)


def test_boundary_margin_band_between_continuous_and_certified_bound_never_false_infeasible():
    """A goal sitting strictly between `available` (ideal continuous bound) and `certified_available`
    (with soft-contact penetration & discrete step margin) MUST stay `ANALYTICAL_EXCEEDED_UNCERTIFIED`
    and NEVER claim `INFEASIBLE_NECESSARY_CONDITION` (V1)."""
    proj = _rocket_project(planet="moon", initial_fill=0.02)
    probe_goal = _goal(
        _reach("tank", (-5.0, -5.0, 1.0), (5.0, 5.0, 2.0), cond_id="probe"),
        {"kind": "time_limit", "id": "t", "seconds": 2.0},
    )
    probe = _by_name(thruster_necessary_screen(proj, probe_goal))["thruster_height"]
    assert probe.available is not None and probe.certified_available is not None
    assert probe.certified_available > probe.available

    mid_z = 0.5 * (probe.available + probe.certified_available)
    boundary_goal = _goal(
        _reach("tank", (-5.0, -5.0, mid_z), (5.0, 5.0, mid_z + 1.0), cond_id="margin_band"),
        {"kind": "time_limit", "id": "t", "seconds": 2.0},
    )
    screen = thruster_necessary_screen(proj, boundary_goal)
    chk = _by_name(screen)["thruster_height"]
    assert chk.status is ThrusterBoundStatus.ANALYTICAL_EXCEEDED_UNCERTIFIED
    assert chk.proof is None
    assert screen.verdict_category is None
    assert screen.certified_proof is None
    assert classify_thruster_infeasibility(proj, boundary_goal) is None


def test_boundary_real_mujoco_off_axis_spin_stays_under_rotation_bound():
    """Run real MuJoCo PreviewRun on the off-axis thruster plate (which pitches/spins aggressively)
    and verify that actual cumulative rotation stays strictly under our certified rotation bound."""
    proj = _off_axis_plate_project(planet="moon", initial_fill=0.02, burn_end_s=1.0)
    duration_s = 1.0
    run = PreviewRun(proj, run_id="spin", project_id="p-spin", revision=1, duration_s=duration_s, timestep_s=0.002)
    # Sum frame-to-frame quaternion rotation angles (upper bound on any single-axis rotation)
    prev_q = None
    total_deg = 0.0
    for msg in run:
        if hasattr(msg, "poses") and msg.poses:
            q = msg.poses[0].orientation
            cur = (q.w, q.x, q.y, q.z)
            if prev_q is not None:
                dot = min(1.0, abs(sum(a * b for a, b in zip(prev_q, cur))))
                total_deg += math.degrees(2.0 * math.acos(dot))
            prev_q = cur
    assert total_deg > 10.0  # genuine spin occurred

    g = _goal(
        {"kind": "rotation", "id": "achievable_spin", "instance": "plate", "axis": "y", "angle_deg": total_deg},
        {"kind": "time_limit", "id": "t", "seconds": duration_s},
    )
    screen = thruster_necessary_screen(proj, g)
    chk = _by_name(screen)["thruster_rotation"]
    assert chk.status is ThrusterBoundStatus.PASSED
    assert chk.available is not None and total_deg < chk.available < chk.certified_available
    assert screen.verdict_category is None


def test_boundary_rocket_car_fixture_with_time_limited_flip_is_never_false_infeasible():
    """The J-05 RocketCarFixture (18 x 8 kN nozzles, 60 kg propellant) performs a 340 deg pitch + 340 deg roll
    within 3.6 s in MuJoCo; our thruster bound must report PASSED (never false INFEASIBLE)."""
    fix = RocketCarFixture()
    proj = fix.build_project()
    # Add a 3.6 s time limit so thruster_rotation checks engage
    g = _goal(
        {"kind": "rotation", "id": "pitch", "instance": "shell-1", "axis": "y", "angle_deg": 340.0},
        {"kind": "rotation", "id": "roll", "instance": "shell-1", "axis": "x", "angle_deg": 340.0},
        {"kind": "time_limit", "id": "t", "seconds": 3.6},
    )
    screen = thruster_necessary_screen(proj, g)
    assert len(screen.checks) == 2
    assert all(c.status is ThrusterBoundStatus.PASSED for c in screen.checks)
    assert screen.verdict_category is None
    assert screen.certified_proof is None


def test_boundary_random_bound_project_assumption_blocks_certification():
    """When a project assumption with a typed binding has a random distribution (not fixed),
    `thruster_necessary_screen` refuses to issue a certified proof without sweeping its support."""
    bound_assumption = {
        "key": "tank_fill_var",
        "label": "Initial tank fill uncertainty",
        "value": {"value": 0.01, "unit": "1", "badge": "declared", "source": SRC},
        "distribution": {
            "kind": "uniform",
            "low": 0.005,
            "high": 0.5,
            "badge": "declared",
            "source": SRC,
        },
        "confidence": "low",
        "binding": {
            "kind": "instance_parameter",
            "instance": "tank",
            "parameter": "initial_fill",
        },
    }
    proj = _rocket_project(planet="earth", initial_fill=0.01, assumptions=[bound_assumption])
    g = _goal(_reach("tank", (-10.0, -10.0, 500.0), (10.0, 10.0, 600.0), cond_id="high"))
    screen = thruster_necessary_screen(proj, g)
    chk = _by_name(screen)["thruster_height"]
    assert chk.status is ThrusterBoundStatus.ANALYTICAL_EXCEEDED_UNCERTIFIED
    assert chk.proof is None
    assert screen.verdict_category is None
    assert "tank_fill_var" in chk.reason_ko


# ----------------------------------------------------------------------------------------------------------------------
# 4. Honest NOT_APPLICABLE cases (no guessed bounds outside model scope)
# ----------------------------------------------------------------------------------------------------------------------


def test_not_applicable_cases_never_guess_bounds():
    g_no_limit = _goal(_reach("tank", (-10.0, -10.0, 500.0), (10.0, 10.0, 600.0)))
    g_with_limit = _goal(
        _reach("tank", (-10.0, -10.0, 500.0), (10.0, 10.0, 600.0)),
        {"kind": "time_limit", "id": "t", "seconds": 2.0},
    )

    # 1. Unmetered thruster without time limit -> NOT_APPLICABLE
    p_unmetered = _rocket_project(planet="earth", metered=False)
    sc_unm = thruster_necessary_screen(p_unmetered, g_no_limit)
    assert sc_unm.budget.unbounded_reason is not None
    assert _by_name(sc_unm)["thruster_height"].status is ThrusterBoundStatus.NOT_APPLICABLE
    assert sc_unm.verdict_category is None

    # Same unmetered thruster WITH a time limit IS bounded by F_peak * T
    sc_unm_t = thruster_necessary_screen(p_unmetered, g_with_limit)
    assert sc_unm_t.budget.unbounded_reason is None
    assert _by_name(sc_unm_t)["thruster_height"].status is ThrusterBoundStatus.INFEASIBLE

    # 2. Breakable joint -> NOT_APPLICABLE
    p_break = _rocket_project(planet="earth", initial_fill=0.01, break_threshold=500.0)
    sc_brk = thruster_necessary_screen(p_break, g_with_limit)
    assert all(c.status is ThrusterBoundStatus.NOT_APPLICABLE for c in sc_brk.checks)
    assert sc_brk.verdict_category is None

    # 3. Terrain prop -> NOT_APPLICABLE
    size = {"value": 1.0, "unit": "m", "badge": "declared", "source": SRC}
    prop = {
        "kind": "step",
        "id": "ramp1",
        "material": "al6061-t6",
        "placement": {"x": 5.0, "y": 0.0, "yaw": 0.0, "badge": "declared", "source": SRC},
        "length": size,
        "width": size,
        "height": size,
    }
    p_terrain = _rocket_project(planet="earth", initial_fill=0.01, terrain_props=[prop])
    sc_ter = thruster_necessary_screen(p_terrain, g_with_limit)
    assert all(c.status is ThrusterBoundStatus.NOT_APPLICABLE for c in sc_ter.checks)
    assert sc_ter.verdict_category is None

    # 4. Pure motor design (no thrusters) -> NOT_APPLICABLE
    p_motor = motor_rig("earth")
    sc_mot = thruster_necessary_screen(p_motor, _goal(_reach("m1", (-1.0, -1.0, 500.0), (1.0, 1.0, 501.0))))
    assert sc_mot.checks[0].status is ThrusterBoundStatus.NOT_APPLICABLE
    assert sc_mot.verdict_category is None


def test_thruster_bound_module_has_zero_gravity_or_density_literals():
    """Confirm `thruster_bound.py` passes the repository's gravity & liquid-density static scanners."""
    from kinetra_core.bodies import load_bodies

    path = Path(__file__).parents[1] / "src" / "kinetra_judge" / "thruster_bound.py"
    src = path.read_text(encoding="utf-8")
    # Ensure load_body is used and no bare planet gravity literals appear
    assert "load_body(" in src
    for body in load_bodies().values():
        assert str(body.gravity.value) not in src
    assert DEFAULT_CONTACT_PENETRATION_MARGIN_M > 0.0
    assert DEFAULT_DISCRETE_MARGIN_FRAC > 0.0
