"""FL-03b: submerged hydrodynamic drag & rotational damping (`-k water_drag`).

NOTE ON VALIDATION SCOPE (Issue #293 DoD):
The sinking-sphere terminal velocity comparison below compares our MuJoCo runtime
(`WaterDragRuntime` + `BuoyancyRuntime`) against the closed-form solution of the
**same lumped quadratic drag formula** `F_d = -1/2 * rho_w * C_d * A * |v| * v` with
Archimedes buoyancy `F_b = rho_w * g * V`:

    v_t = sqrt(2 * (m - rho_w * V) * g / (rho_w * C_d * A))
        = sqrt(8 * (rho_body - rho_w) * r * g / (3 * C_d * rho_w))

Because both sides use the same lumped approximation formula (same `C_d = 0.47` for a
sphere, no Reynolds-number dependence, no wake/vortex shedding, no added mass, no
free-surface wave resistance), this test is **implementation verification (구현 검증)**
of our force calculation and integration path, **NOT physical model validation (모델 검증)**
against real-world hydrodynamic experiments.

Verifies every DoD item of issue #293:
1. Submerged portions receive lumped drag with liquid density (loaded from
   `kinetra_core.load_liquid`), unsubmerged portions receive drag with planet
   atmosphere density (`kinetra_core.load_body`), reusing W-03b's coefficients and
   formula. MuJoCo's global `opt.density` / `opt.viscosity` stay 0 (FL-01), using
   per-body `xfrc_applied` and position-queried medium density (`water_medium_density`).
2. Assumption-table model label `"근사: 수중 항력(집중 계수)"` and V5 value badges on
   the drag coefficients (`SPHERE_CD` `cite`, `BOX_CD` / `CYLINDER_*` / rotational
   damping `estimate`) with full provenance.
3. Sinking sphere underwater terminal velocity matches the closed-form hand calculation
   within 1% (in fact <= 1e-3 relative error) across freshwater and seawater and across
   planets, plus full velocity time history `v(t) = v_t * tanh(g_eff * t / v_t)`.
4. Partial submergence blends liquid and air density proportionally to submerged
   fraction `phi`, rotational damping opposes angular velocity only while submerged,
   dry Moon is bit-for-bit identical to plain `mj_step`, other `xfrc_applied` writers
   are preserved, and repeated runs produce identical trajectory hashes.
"""

from __future__ import annotations

import hashlib
import math
from types import SimpleNamespace

import mujoco
import numpy as np
import pytest

from kinetra_core import Badge, Project, load_body, load_liquid
from kinetra_core.provenance import BADGE_LABEL_KO
from kinetra_engine.compiler import (
    BodyGeom,
    DragRuntime,
    build_body_tree,
    compile_drag,
    drag_force,
    geom_drag_area,
    to_mjcf,
)
from kinetra_engine.compiler.drag import BOX_CD, CYLINDER_END_CD, CYLINDER_SIDE_CD, SPHERE_CD
from kinetra_engine.fluid.buoyancy import BuoyancyGeom, BuoyancyRuntime, WaterColumn, compile_buoyancy
from kinetra_engine.fluid.water_drag import (
    ROTATIONAL_DRAG_SCALE,
    WATER_DRAG_LABEL,
    WaterDragGeom,
    WaterDragRuntime,
    buoyancy_geom_drag_area,
    compile_water_drag,
    geom_characteristic_radius,
    geom_total_volume,
    rotational_drag_torque,
    water_drag_assumptions,
    water_drag_coefficients,
    water_drag_labels,
    water_drag_model_labels,
    water_drag_wrench,
    water_medium_density,
)

SRC = {"ref": "FL-03b test fixture: value chosen by the test", "locator": "test_water_drag.py"}
EYE = np.eye(3, dtype=np.float64)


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
    length: float = 20.0,
    width: float = 20.0,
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


def _single_primitive_project(
    *,
    planet: str,
    primitive: dict,
    density: float,
    z_pos: float,
    x_pos: float = 0.0,
    y_pos: float = 0.0,
) -> Project:
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "body",
                "operation": "add",
                "primitive": primitive,
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    }
    material = {
        "id": "mat",
        "name": "Water drag test solid",
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "sinker-part", "name": "sinker-part", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "sinker",
        "part": "sinker-part",
        "material": "mat",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": x_pos, "y": y_pos, "z": z_pos},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
        }
    )


def _airborne(model: mujoco.MjModel) -> mujoco.MjModel:
    """Disable ground plane contact so a submerged body sinks freely through deep water."""
    model.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    return model


# ---------------------------------------------------------------------------
# 1. Sinking-sphere underwater terminal velocity vs closed-form hand calculation
#    (Implementation verification — same lumped equation on both sides, NOT model validation)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "planet, liquid_id, body_density, radius",
    [
        # Heavy steel-like / stone-like spheres sinking in freshwater & seawater on Earth and Mars
        ("earth", "freshwater", 2500.0, 0.10),
        ("earth", "seawater", 2500.0, 0.10),
        ("earth", "freshwater", 7850.0, 0.05),
        ("mars", "freshwater", 2500.0, 0.10),
    ],
)
def test_water_drag_sinking_sphere_terminal_velocity_matches_hand_calculation(
    planet: str,
    liquid_id: str,
    body_density: float,
    radius: float,
):
    """DoD: sinking sphere underwater terminal velocity vs hand calculation (error <= 1%).

    Implementation verification only (NOT physical model validation): both the simulation
    and the hand calculation solve the same lumped quadratic equation
        m * dv/dt = -(m - rho_w * V) * g + 1/2 * rho_w * C_d * A * |v| * v
    with constant sphere C_d = 0.47 (no Re variation, no added mass, no vortex shedding).

    Closed-form solution from rest:
        g_eff = g * (1 - rho_w / rho_body)
        v_t   = sqrt(2 * (m - rho_w * V) * g / (rho_w * C_d * A))
              = sqrt(8 * (rho_body - rho_w) * r * g / (3 * C_d * rho_w))
        v(t)  = v_t * tanh(g_eff * t / v_t)
    """
    body_data = load_body(planet)
    liquid = load_liquid(liquid_id)
    g = body_data.gravity.value
    rho_w = liquid.density.value

    # Deep water column so the sphere stays fully submerged for the entire settling trajectory
    water = _make_water(liquid_id=liquid_id, surface_elevation=0.0, depth=200.0)
    z0 = -1.0  # fully submerged at t=0 (top at -0.9 m < surface 0.0 m)
    project = _single_primitive_project(
        planet=planet,
        primitive={"kind": "sphere", "radius": _ax(radius)},
        density=body_density,
        z_pos=z0,
    )
    tree = build_body_tree(project)
    model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    # Verify FL-01 contract: MuJoCo global medium stays off
    assert model.opt.density == 0.0
    assert model.opt.viscosity == 0.0

    data = mujoco.MjData(model)
    wdrag = compile_water_drag(tree, waters=[water])
    buoy = compile_buoyancy(tree, waters=[water])
    drag_rt = WaterDragRuntime(model, wdrag)
    buoy_rt = BuoyancyRuntime(model, buoy)

    # Hand-calculated parameters from data files & W-03b sphere C_d
    mass = tree.root.mass
    volume = (4.0 / 3.0) * math.pi * (radius**3)
    cda = SPHERE_CD.value * math.pi * (radius**2)
    assert mass == pytest.approx(body_density * volume, rel=1e-9)
    assert wdrag.area(tree.root.id) == pytest.approx(cda, rel=1e-12)

    net_weight = (mass - rho_w * volume) * g
    v_t_hand = math.sqrt(2.0 * net_weight / (rho_w * cda))
    v_t_alt = math.sqrt(8.0 * (body_density - rho_w) * radius * g / (3.0 * SPHERE_CD.value * rho_w))
    assert v_t_hand == pytest.approx(v_t_alt, rel=1e-12)

    g_eff = net_weight / mass
    tau = v_t_hand / g_eff  # relaxation time constant of tanh(t / tau)
    duration = 8.0 * tau  # tanh(8) = 1 - 2.3e-7
    dt = model.opt.timestep
    n_steps = round(duration / dt)

    trace: list[tuple[float, float]] = []
    for _ in range(n_steps):
        mujoco.mj_step1(model, data)
        drag_rt.apply(data)
        buoy_rt.apply(data)
        mujoco.mj_step2(model, data)
        buoy_rt.restore(data)
        drag_rt.restore(data)
        trace.append((float(data.time), float(data.qvel[2])))

    # Ensure sphere stayed fully inside the water column the whole run
    assert float(data.qpos[2]) - radius > water.bed_elevation
    assert float(data.qpos[2]) + radius < water.surface_elevation

    # Terminal speed must match closed-form hand calculation well under 1% (in fact <= 1e-4)
    measured_vt = -trace[-1][1]
    rel_err = abs(measured_vt - v_t_hand) / v_t_hand
    assert rel_err < 0.01  # DoD threshold: <= 1%
    assert rel_err < 1e-4  # tight implementation-verification check

    # Whole transient velocity curve v(t) = v_t * tanh(t / tau) matches within O(g_eff * dt)
    worst = max(abs(-vz - v_t_hand * math.tanh(t / tau)) for t, vz in trace)
    assert worst <= 0.5 * g_eff * dt


def test_water_drag_sinking_sphere_terminal_speed_without_buoyancy_via_medium_density_swap():
    """Verify the W-03b / FL-01 swap-in contract: `compile_drag(tree, medium=water_medium_density(...))`
    gives the exact submerged drag terminal velocity `v_t = sqrt(2 m g / (rho_w C_d A))` without buoyancy
    (implementation verification of the position-queried density function contract)."""
    planet = "earth"
    liquid_id = "freshwater"
    radius = 0.08
    body_density = 2000.0
    g = load_body(planet).gravity.value
    rho_air = load_body(planet).atmosphere_density.value
    rho_w = load_liquid(liquid_id).density.value

    water = _make_water(liquid_id=liquid_id, surface_elevation=0.0, depth=100.0)
    project = _single_primitive_project(
        planet=planet,
        primitive={"kind": "sphere", "radius": _ax(radius)},
        density=body_density,
        z_pos=-1.0,
    )
    tree = build_body_tree(project)
    model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    data = mujoco.MjData(model)

    medium = water_medium_density([water], atmosphere_density=rho_air)
    assert medium((0.0, 0.0, -1.0)) == rho_w
    assert medium((0.0, 0.0, 1.0)) == rho_air
    assert medium((50.0, 0.0, -1.0)) == rho_air  # outside lateral water bounds

    drag = compile_drag(tree, medium=medium)
    runtime = DragRuntime(model, drag)

    v_t_no_buoy = math.sqrt(2.0 * tree.root.mass * g / (rho_w * drag.area(tree.root.id)))
    tau = v_t_no_buoy / g
    for _ in range(round(8.0 * tau / model.opt.timestep)):
        runtime.step(data)

    measured_vt = -float(data.qvel[2])
    assert abs(measured_vt - v_t_no_buoy) / v_t_no_buoy < 1e-4


# ---------------------------------------------------------------------------
# 2. Submerged-fraction blending (water vs air), W-03b coefficient reuse, and shapes
# ---------------------------------------------------------------------------


def test_water_drag_partial_submergence_blends_liquid_and_air_density():
    """Submerged fraction `phi` gets liquid density `rho_w` and exposed `(1 - phi)` gets air density `rho_air`."""
    rho_air = load_body("earth").atmosphere_density.value
    water = _make_water(liquid_id="seawater", surface_elevation=0.0, depth=4.0)
    rho_w = water.density

    # Unit cube: half-extents (0.5, 0.5, 0.5), full volume 1.0 m^3
    bg = BuoyancyGeom("cube", "box", (0.5, 0.5, 0.5))
    drag_geom = WaterDragGeom(
        geom=bg,
        drag_area=buoyancy_geom_drag_area(bg),
        total_volume=geom_total_volume(bg),
        char_radius=geom_characteristic_radius(bg),
    )
    vel = (2.0, 0.0, 0.0)

    # (a) Fully above water: z = +2.0 -> phi = 0, rho_eff = rho_air
    w_air = water_drag_wrench(water, [drag_geom], atmosphere_density=rho_air, linear_velocity=vel, body_pos=(0.0, 0.0, 2.0))
    assert w_air.submerged_fraction == pytest.approx(0.0, abs=1e-12)
    assert w_air.effective_density == pytest.approx(rho_air, rel=1e-12)
    assert w_air.force == pytest.approx(drag_force(rho_air, drag_geom.drag_area, vel), rel=1e-12)
    assert w_air.torque == (0.0, 0.0, 0.0)

    # (b) Half submerged: center at z = 0.0 -> phi = 0.5, rho_eff = 0.5*rho_air + 0.5*rho_w
    w_half = water_drag_wrench(water, [drag_geom], atmosphere_density=rho_air, linear_velocity=vel, body_pos=(0.0, 0.0, 0.0))
    expected_rho_half = 0.5 * rho_air + 0.5 * rho_w
    assert w_half.submerged_fraction == pytest.approx(0.5, rel=1e-12)
    assert w_half.effective_density == pytest.approx(expected_rho_half, rel=1e-12)
    assert w_half.force == pytest.approx(drag_force(expected_rho_half, drag_geom.drag_area, vel), rel=1e-12)

    # (c) Quarter submerged: center at z = +0.25 -> bottom at -0.25 -> phi = 0.25
    w_qtr = water_drag_wrench(water, [drag_geom], atmosphere_density=rho_air, linear_velocity=vel, body_pos=(0.0, 0.0, 0.25))
    expected_rho_qtr = 0.75 * rho_air + 0.25 * rho_w
    assert w_qtr.submerged_fraction == pytest.approx(0.25, rel=1e-12)
    assert w_qtr.effective_density == pytest.approx(expected_rho_qtr, rel=1e-12)
    assert w_qtr.force == pytest.approx(drag_force(expected_rho_qtr, drag_geom.drag_area, vel), rel=1e-12)

    # (d) Fully submerged: z = -2.0 -> phi = 1.0, rho_eff = rho_w
    w_sub = water_drag_wrench(water, [drag_geom], atmosphere_density=rho_air, linear_velocity=vel, body_pos=(0.0, 0.0, -2.0))
    assert w_sub.submerged_fraction == pytest.approx(1.0, rel=1e-12)
    assert w_sub.effective_density == pytest.approx(rho_w, rel=1e-12)
    assert w_sub.force == pytest.approx(drag_force(rho_w, drag_geom.drag_area, vel), rel=1e-12)

    # (e) Outside water laterally (x = 50.0, z = -1.0) -> air density only
    w_out = water_drag_wrench(water, [drag_geom], atmosphere_density=rho_air, linear_velocity=vel, body_pos=(50.0, 0.0, -1.0))
    assert w_out.submerged_fraction == pytest.approx(0.0, abs=1e-12)
    assert w_out.effective_density == pytest.approx(rho_air, rel=1e-12)


def test_water_drag_reuses_exact_w03b_drag_areas_for_sphere_box_cylinder():
    """W-03b coefficients and drag areas match `compiler/drag.py::geom_drag_area` identically."""
    geoms = [
        BodyGeom("s", "i", "g", "sphere", (0.15,), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0)),
        BodyGeom("b", "i", "g", "box", (0.1, 0.2, 0.3), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0)),
        BodyGeom("c", "i", "g", "cylinder", (0.12, 0.4), (0.0, 0.0, 0.0), (1.0, 0.0, 0.0, 0.0)),
    ]
    for g in geoms:
        bg = BuoyancyGeom.from_body_geom(g)
        assert buoyancy_geom_drag_area(bg) == pytest.approx(geom_drag_area(g), rel=1e-15)

    # Capsule reduces cleanly to sphere drag area when half_length == 0
    cap_zero = BuoyancyGeom("cap0", "capsule", (0.2, 0.0))
    sph = BuoyancyGeom("sph", "sphere", (0.2,))
    assert buoyancy_geom_drag_area(cap_zero) == pytest.approx(buoyancy_geom_drag_area(sph), rel=1e-15)
    assert geom_total_volume(cap_zero) == pytest.approx(geom_total_volume(sph), rel=1e-15)


def test_water_drag_water_body_duck_type_loads_cited_liquid_density():
    """Duck-typed FL-02b WaterBody loads its liquid density through `load_liquid` without hardcoded constants."""
    wb = SimpleNamespace(
        id="harbor",
        liquid_id="seawater",
        placement=SimpleNamespace(x=0.0, y=0.0, yaw=0.0),
        length=SimpleNamespace(value=10.0),
        width=SimpleNamespace(value=10.0),
        surface_elevation=SimpleNamespace(value=0.0),
        depth=SimpleNamespace(value=5.0),
    )
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "sphere", "radius": _ax(0.1)},
        density=2000.0,
        z_pos=-1.0,
    )
    tree = build_body_tree(project)
    wd = compile_water_drag(tree, waters=[wb])
    assert len(wd.waters) == 1
    assert wd.waters[0].density == load_liquid("seawater").density.value
    assert wd.medium_density((0.0, 0.0, -1.0)) == load_liquid("seawater").density.value
    assert wd.medium_density((0.0, 0.0, 1.0)) == load_body("earth").atmosphere_density.value


# ---------------------------------------------------------------------------
# 3. Submerged rotational damping torque
# ---------------------------------------------------------------------------


def test_water_drag_rotational_damping_opposes_spin_in_water_and_vanishes_in_air():
    """Submerged spinning body experiences opposing quadratic rotational damping; in air torque is zero."""
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=10.0)
    rho_air = load_body("earth").atmosphere_density.value
    radius = 0.20

    # Pure wrench check
    bg = BuoyancyGeom("s", "sphere", (radius,))
    dg = WaterDragGeom(bg, buoyancy_geom_drag_area(bg), geom_total_volume(bg), geom_characteristic_radius(bg))
    omega = (0.0, 0.0, 4.0)

    w_sub = water_drag_wrench(
        water,
        [dg],
        atmosphere_density=rho_air,
        linear_velocity=(0.0, 0.0, 0.0),
        angular_velocity=omega,
        body_pos=(0.0, 0.0, -2.0),
    )
    expected_tau = rotational_drag_torque(water.density, dg.drag_area, radius, omega)
    assert w_sub.torque == pytest.approx(expected_tau, rel=1e-12)
    assert w_sub.torque[2] < 0.0  # opposes +Z spin

    # In dry air: rotational damping torque is 0 (preserves W-03b zero-torque air drag)
    w_air = water_drag_wrench(
        water,
        [dg],
        atmosphere_density=rho_air,
        linear_velocity=(0.0, 0.0, 0.0),
        angular_velocity=omega,
        body_pos=(0.0, 0.0, 2.0),
    )
    assert w_air.torque == (0.0, 0.0, 0.0)

    # Disabled rotational damping produces zero torque even submerged
    w_off = water_drag_wrench(
        water,
        [dg],
        atmosphere_density=rho_air,
        linear_velocity=(0.0, 0.0, 0.0),
        angular_velocity=omega,
        body_pos=(0.0, 0.0, -2.0),
        rotational_damping=False,
    )
    assert w_off.torque == (0.0, 0.0, 0.0)

    # Closed-form angular decay check in MuJoCo: I * dw/dt = -c_r * w^2  =>  w(t) = w0 / (1 + (c_r / I) * w0 * t)
    # Use a neutrally buoyant sphere (rho_body == rho_w) with buoyancy so it stays submerged at rest linearly
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "sphere", "radius": _ax(radius)},
        density=water.density,
        z_pos=-2.0,
    )
    tree = build_body_tree(project)
    model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
    data = mujoco.MjData(model)
    w0 = 5.0
    data.qvel[5] = w0  # initial +Z angular velocity [rad/s]

    drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[water], rotational_damping=True))
    buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
    for _ in range(500):  # 1.0 s at dt = 0.002 s
        mujoco.mj_step1(model, data)
        drag_rt.apply(data)
        buoy_rt.apply(data)
        mujoco.mj_step2(model, data)
        buoy_rt.restore(data)
        drag_rt.restore(data)

    # Exact inertia of solid sphere: I = 2/5 m r^2
    inertia_z = 0.4 * tree.root.mass * (radius**2)
    c_r = 0.5 * ROTATIONAL_DRAG_SCALE.value * water.density * dg.drag_area * (radius**3)
    expected_w = w0 / (1.0 + (c_r / inertia_z) * w0 * float(data.time))
    measured_w = float(data.qvel[5])
    assert 0.0 < measured_w < w0
    assert abs(measured_w - expected_w) / expected_w < 1e-2


# ---------------------------------------------------------------------------
# 4. Assumption-table label ("근사: 수중 항력(집중 계수)") & V5 coefficient badges
# ---------------------------------------------------------------------------


def test_water_drag_model_label_and_v5_coefficient_badges():
    """DoD: assumption table shows '근사: 수중 항력(집중 계수)' and each drag coefficient's V5 badge."""
    water = _make_water()
    assert WATER_DRAG_LABEL == "근사: 수중 항력(집중 계수)"
    assert water_drag_labels(()) == ()
    assert water_drag_labels([water]) == ("근사: 수중 항력(집중 계수)",)
    assert water_drag_model_labels(()) == ()
    (lbl,) = water_drag_model_labels([water])
    assert lbl.text == "근사: 수중 항력(집중 계수)"
    assert lbl.kind == "drag"
    assert (lbl.instance, lbl.part, lbl.host, lbl.percent) == (None, None, None, None)

    # Sphere -> SPHERE_CD has Badge.CITE ("인용") + rotational scale has Badge.ESTIMATE ("추정")
    sph_tree = build_body_tree(
        _single_primitive_project(
            planet="earth",
            primitive={"kind": "sphere", "radius": _ax(0.1)},
            density=2000.0,
            z_pos=-1.0,
        )
    )
    sph_wd = compile_water_drag(sph_tree, waters=[water])
    sph_entries = water_drag_coefficients(sph_wd)
    sph_by_key = {e.key: e for e in sph_entries}
    assert "water_drag_cd_sphere" in sph_by_key
    assert sph_by_key["water_drag_cd_sphere"].quantity == SPHERE_CD
    assert sph_by_key["water_drag_cd_sphere"].badge is Badge.CITE
    assert sph_by_key["water_drag_cd_sphere"].badge_label_ko == BADGE_LABEL_KO[Badge.CITE] == "인용"
    assert sph_by_key["water_drag_rotational_scale"].badge is Badge.ESTIMATE
    assert sph_by_key["water_drag_rotational_scale"].badge_label_ko == "추정"

    # Box -> BOX_CD has Badge.ESTIMATE ("추정")
    box_tree = build_body_tree(
        _single_primitive_project(
            planet="earth",
            primitive={"kind": "box", "size_x": _ax(0.2), "size_y": _ax(0.2), "size_z": _ax(0.2)},
            density=2000.0,
            z_pos=-1.0,
        )
    )
    box_wd = compile_water_drag(box_tree, waters=[water])
    box_assumptions = water_drag_assumptions(box_wd)
    box_by_key = {a.key: a for a in box_assumptions}
    assert box_by_key["water_drag_cd_box"].value == BOX_CD
    assert box_by_key["water_drag_cd_box"].value.badge is Badge.ESTIMATE
    assert box_by_key["water_drag_cd_box"].editable is False

    # Cylinder -> CYLINDER_SIDE_CD and CYLINDER_END_CD both exposed with Badge.ESTIMATE
    cyl_tree = build_body_tree(
        _single_primitive_project(
            planet="earth",
            primitive={"kind": "cylinder", "radius": _ax(0.1), "length": _ax(0.4)},
            density=2000.0,
            z_pos=-1.0,
        )
    )
    cyl_wd = compile_water_drag(cyl_tree, waters=[water])
    cyl_by_key = {e.key: e for e in water_drag_coefficients(cyl_wd)}
    assert cyl_by_key["water_drag_cd_cylinder_side"].quantity == CYLINDER_SIDE_CD
    assert cyl_by_key["water_drag_cd_cylinder_end"].quantity == CYLINDER_END_CD
    assert all(e.quantity.source.ref for e in cyl_by_key.values())

    # Without water bodies: no water-drag coefficient rows
    dry_wd = compile_water_drag(sph_tree, waters=())
    assert water_drag_coefficients(dry_wd) == ()
    assert water_drag_assumptions(dry_wd) == ()


# ---------------------------------------------------------------------------
# 5. Runtime contract: Moon dry bitwise identity, xfrc preservation, determinism
# ---------------------------------------------------------------------------


def test_water_drag_runtime_dry_moon_is_bitwise_mj_step_and_preserves_other_xfrc():
    """Dry Moon touches nothing (bit-for-bit identical to `mj_step`); active water preserves external `xfrc_applied`."""
    # (a) Dry Moon: bitwise identical to plain mj_step
    moon_proj = _single_primitive_project(
        planet="moon",
        primitive={"kind": "sphere", "radius": _ax(0.1)},
        density=2000.0,
        z_pos=0.1,
    )
    moon_tree = build_body_tree(moon_proj)
    moon_model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(moon_tree)))
    d_rt, d_plain = mujoco.MjData(moon_model), mujoco.MjData(moon_model)
    rt = WaterDragRuntime(moon_model, compile_water_drag(moon_tree, waters=()))
    for _ in range(200):
        rt.step(d_rt)
        mujoco.mj_step(moon_model, d_plain)
    assert d_rt.qpos.tobytes() == d_plain.qpos.tobytes()
    assert d_rt.qvel.tobytes() == d_plain.qvel.tobytes()
    assert not d_rt.xfrc_applied.any()

    # (b) Active water: preserves pre-existing xfrc_applied written by other runtimes (thrust/buoyancy)
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=20.0)
    earth_proj = _single_primitive_project(
        planet="earth",
        primitive={"kind": "sphere", "radius": _ax(0.1)},
        density=2500.0,
        z_pos=-1.0,
    )
    earth_tree = build_body_tree(earth_proj)
    earth_model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(earth_tree)))
    bid = mujoco.mj_name2id(earth_model, mujoco.mjtObj.mjOBJ_BODY, earth_tree.root.id)
    d = mujoco.MjData(earth_model)
    d.xfrc_applied[bid] = np.array([0.75, -0.25, 0.5, 0.1, -0.2, 0.3])
    rt_wet = WaterDragRuntime(earth_model, compile_water_drag(earth_tree, waters=[water]))
    for _ in range(50):
        rt_wet.step(d)
    assert tuple(d.xfrc_applied[bid]) == pytest.approx((0.75, -0.25, 0.5, 0.1, -0.2, 0.3), abs=0.0)


def test_water_drag_repeated_runs_produce_identical_trajectory_hash():
    """Repeated runs with the fixed `mj_step1 -> water_drag -> buoyancy -> mj_step2` path are bit-for-bit deterministic."""
    water = _make_water(liquid_id="seawater", surface_elevation=0.0, depth=30.0)
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "sphere", "radius": _ax(0.1)},
        density=2200.0,
        z_pos=-0.05,  # starts straddling the water surface, then sinks in
    )
    tree = build_body_tree(project)

    def _run_once() -> tuple[str, bytes, bytes]:
        model = _airborne(mujoco.MjModel.from_xml_string(to_mjcf(tree)))
        data = mujoco.MjData(model)
        data.qvel[0] = 0.5
        data.qvel[4] = 2.0
        drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[water]))
        buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
        h = hashlib.sha256(data.qpos.tobytes())
        for _ in range(500):
            mujoco.mj_step1(model, data)
            drag_rt.apply(data)
            buoy_rt.apply(data)
            mujoco.mj_step2(model, data)
            buoy_rt.restore(data)
            drag_rt.restore(data)
            h.update(data.qpos.tobytes())
        return "sha256:" + h.hexdigest(), data.qpos.tobytes(), data.qvel.tobytes()

    h1, qpos1, qvel1 = _run_once()
    h2, qpos2, qvel2 = _run_once()
    assert h1 == h2
    assert qpos1 == qpos2
    assert qvel1 == qvel2
