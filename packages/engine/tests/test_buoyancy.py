"""FL-03a: hydrostatic buoyancy — submerged volume, center of buoyancy (CoB), Archimedes force & torque (`-k buoyancy`).

Verifies every DoD item of issue #292 against closed-form hand calculations and MuJoCo simulations:
1. Water region definition: horizontal rectangle (x, y, yaw, length, width) extruded between bed
   (`surface_elevation - depth`) and flat water surface (`surface_elevation`). Outside lateral walls,
   below bed, and above surface is not water.
2. Exact submerged volume & CoB for box, sphere, cylinder, capsule, convex polyhedron, and composite
   bodies — including tilted orientations, rotated water bodies (yaw != 0), and wall/bed/surface straddling.
3. Archimedes buoyancy force `F = (0, 0, rho * g * V_sub)` and COM torque `tau = (CoB - CoM) x F` using
   liquid densities from `load_liquid` and planet gravities from `load_body` (no hardcoded constants).
4. Equilibrium draft vs hand calculation for box, sphere, and cylinder (draft error <= 1e-3, well under 1%)
   and planet-invariance of equilibrium draft across Earth, Mars, and Moon.
5. Boundary tests: half-over-sidewall box, below-bed subtraction and zero force fully below bed,
   zero force completely outside laterally or above surface.
6. Model label `근사: 부력(프록시의 잠긴 부피)` present when water bodies exist and absent otherwise.
7. Trajectory-hash determinism and `mj_step1` -> `xfrc_applied` -> `mj_step2` -> `restore` contract
   (MuJoCo built-in medium stays off, other `xfrc_applied` writers preserved, repeated runs produce
   identical SHA-256 `qpos` hashes).
"""

from __future__ import annotations

import hashlib
import math
from types import SimpleNamespace

import mujoco
import numpy as np
import pytest

from kinetra_core import BODY_IDS, LIQUID_IDS, Project, load_body, load_liquid
from kinetra_engine.compiler import BUOYANCY_LABEL, build_body_tree, buoyancy_labels, model_labels, to_mjcf
from kinetra_engine.fluid import (
    BuoyancyGeom,
    BuoyancyRuntime,
    WaterColumn,
    buoyancy_wrench,
    compile_buoyancy,
    submerged_box,
    submerged_capsule,
    submerged_composite,
    submerged_convex_polyhedron,
    submerged_cylinder,
    submerged_geom,
    submerged_sphere,
    water_column_from_water_body,
)

SRC = {"ref": "FL-03a test fixture: value chosen by the test", "locator": "test_buoyancy.py"}
EYE = np.eye(3, dtype=np.float64)


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _euler_rot(rx: float, ry: float, rz: float) -> np.ndarray:
    q = np.zeros(4, dtype=np.float64)
    mujoco.mju_euler2Quat(q, np.array([rx, ry, rz], dtype=np.float64), "xyz")
    m = np.zeros(9, dtype=np.float64)
    mujoco.mju_quat2Mat(m, q)
    return m.reshape(3, 3)


def _make_water(
    *,
    liquid_id: str = "freshwater",
    x: float = 0.0,
    y: float = 0.0,
    yaw: float = 0.0,
    length: float = 10.0,
    width: float = 10.0,
    surface_elevation: float = 0.0,
    depth: float = 4.0,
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
        "name": "Buoyancy test solid",
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "float-part", "name": "float-part", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "floater",
        "part": "float-part",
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


def _settle_free_body(
    project: Project,
    water: WaterColumn,
    *,
    settle_s: float = 12.0,
    timestep: float = 0.002,
    linear_damping: float = 2.0,
    angular_damping: float = 1.0,
    disable_contact: bool = True,
) -> tuple[mujoco.MjModel, mujoco.MjData, str]:
    """Run a floating single-body project with `BuoyancyRuntime` and settling damping until equilibrium.

    Damping is purely velocity-proportional (`-c * v`), so it vanishes at rest and does not shift the
    hydrostatic equilibrium position; it only damps vertical heave oscillations (FL-01 report section 4).
    """
    tree = build_body_tree(project)
    mjcf = to_mjcf(tree, timestep_s=timestep)
    model = mujoco.MjModel.from_xml_string(mjcf)
    if disable_contact:
        model.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    # Verify MuJoCo built-in fluid medium is strictly off
    assert model.opt.density == 0.0 and model.opt.viscosity == 0.0

    data = mujoco.MjData(model)
    buoyancy = compile_buoyancy(tree, waters=[water])
    runtime = BuoyancyRuntime(model, buoyancy)
    bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, tree.root.id)
    mass = float(model.body_mass[bid])
    c_lin = linear_damping * mass
    c_ang = angular_damping * mass

    h = hashlib.sha256()
    steps = round(settle_s / timestep)
    for _ in range(steps):
        mujoco.mj_step1(model, data)
        runtime.apply(data)
        # Apply settling damping proportional to velocity (zero at static equilibrium)
        vel = np.zeros(6, dtype=np.float64)
        mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, bid, vel, 0)
        damp_f = -c_lin * vel[3:6]
        damp_t = -c_ang * vel[0:3]
        data.xfrc_applied[bid, :3] += damp_f
        data.xfrc_applied[bid, 3:] += damp_t
        mujoco.mj_step2(model, data)
        data.xfrc_applied[bid, :3] -= damp_f
        data.xfrc_applied[bid, 3:] -= damp_t
        runtime.restore(data)
        h.update(data.qpos.tobytes())

    mujoco.mj_kinematics(model, data)
    return model, data, "sha256:" + h.hexdigest()


# ---------------------------------------------------------------------------
# 1. WaterColumn adapter & liquid/body data loading
# ---------------------------------------------------------------------------


def test_buoyancy_water_column_from_water_body_reads_load_liquid():
    """Duck-typed FL-02b WaterBody converts cleanly via `load_liquid` without hardcoded density literals."""
    wb = SimpleNamespace(
        id="harbor",
        liquid_id="seawater",
        placement=SimpleNamespace(x=2.0, y=-3.0, yaw=0.25),
        length=SimpleNamespace(value=20.0),
        width=SimpleNamespace(value=10.0),
        surface_elevation=SimpleNamespace(value=1.5),
        depth=SimpleNamespace(value=5.0),
    )
    col = water_column_from_water_body(wb)
    assert col == WaterColumn.from_water_body(wb)
    assert col.density == load_liquid("seawater").density.value
    assert col.surface_elevation == 1.5
    assert col.bed_elevation == pytest.approx(-3.5)
    assert col.contains_point((2.0, -3.0, 0.0))
    assert not col.contains_point((2.0, -3.0, 1.6))  # above surface
    assert not col.contains_point((2.0, -3.0, -3.6))  # below bed


# ---------------------------------------------------------------------------
# 2. Boundary & clipping geometry checks against closed-form hand calculations
# ---------------------------------------------------------------------------


def test_buoyancy_box_boundary_clipping_matches_closed_form():
    """DoD boundary tests: sidewall half-overlap, corner overlap, surface, partial below bed,
    completely below bed, completely above surface, completely outside side walls."""
    water = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=1.0)
    # Water spans x in [0, 2], y in [0, 2], z in [-1, 0]. Test with 1 m unit cube (half = 0.5).
    half = (0.5, 0.5, 0.5)
    g = load_body("earth").gravity.value
    rho = water.density

    cases = [
        # (desc, center, expected_vol, expected_cob)
        ("half over +x sidewall", (2.0, 1.0, -0.5), 0.5, (1.75, 1.0, -0.5)),
        ("corner over +x and +y walls", (2.0, 2.0, -0.5), 0.25, (1.75, 1.75, -0.5)),
        ("half submerged at surface", (1.0, 1.0, 0.0), 0.5, (1.0, 1.0, -0.25)),
        ("lower 0.75 m below bed", (1.0, 1.0, -1.25), 0.25, (1.0, 1.0, -0.875)),
        ("fully inside water", (1.0, 1.0, -0.5), 1.0, (1.0, 1.0, -0.5)),
        ("fully below bed", (1.0, 1.0, -2.5), 0.0, None),
        ("fully above surface", (1.0, 1.0, 1.0), 0.0, None),
        ("fully outside +x wall", (5.0, 1.0, -0.5), 0.0, None),
        ("fully outside -y wall", (1.0, -2.0, -0.5), 0.0, None),
    ]
    geom = BuoyancyGeom("cube", "box", half)

    for desc, center, exp_vol, exp_cob in cases:
        sub = submerged_box(water, center, EYE, half)
        assert sub.volume == pytest.approx(exp_vol, abs=1e-12), desc
        wrench = buoyancy_wrench(water, [geom], gravity=g, body_pos=center, body_rot=EYE, body_com=center)
        assert wrench.submerged_volume == pytest.approx(exp_vol, abs=1e-12), desc
        if exp_cob is None:
            assert sub.center_of_buoyancy is None, desc
            assert wrench.force == (0.0, 0.0, 0.0), desc
            assert wrench.torque == (0.0, 0.0, 0.0), desc
        else:
            assert sub.center_of_buoyancy == pytest.approx(exp_cob, abs=1e-12), desc
            exp_fz = rho * g * exp_vol
            assert wrench.force == pytest.approx((0.0, 0.0, exp_fz), rel=1e-12), desc
            r_arm = np.array(exp_cob) - np.array(center)
            exp_tau = np.cross(r_arm, np.array([0.0, 0.0, exp_fz]))
            assert wrench.torque == pytest.approx(tuple(exp_tau), abs=1e-12), desc


def test_buoyancy_sidewall_straddling_box_produces_expected_righting_torque():
    """A 1 m cube half-straddling the +x wall of the water column has CoB shifted -0.25 m from its CoM,
    yielding torque tau = (-0.25, 0, 0) x (0, 0, Fz) = (0, +0.25 * Fz, 0)."""
    water = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=1.0)
    g = load_body("earth").gravity.value
    geom = BuoyancyGeom("cube", "box", (0.5, 0.5, 0.5))
    center = (2.0, 1.0, -0.5)
    wrench = buoyancy_wrench(water, [geom], gravity=g, body_pos=center, body_rot=EYE, body_com=center)
    exp_fz = water.density * g * 0.5
    assert wrench.submerged_volume == pytest.approx(0.5, rel=1e-12)
    assert wrench.center_of_buoyancy == pytest.approx((1.75, 1.0, -0.5), abs=1e-12)
    assert wrench.force == pytest.approx((0.0, 0.0, exp_fz), rel=1e-12)
    # r = (-0.25, 0, 0), F = (0, 0, Fz) => r x F = (0, +0.25 * Fz, 0)
    assert wrench.torque == pytest.approx((0.0, 0.25 * exp_fz, 0.0), rel=1e-12)


def test_buoyancy_yawed_water_column_rotates_box_clipping_invariantly():
    """Rotating both the water column and the box by the same yaw preserves submerged volume and rotates CoB."""
    yaw = 0.63
    w0 = _make_water(x=0.0, y=0.0, yaw=0.0, length=4.0, width=2.0, surface_elevation=0.0, depth=2.0)
    wy = _make_water(x=3.0, y=-1.5, yaw=yaw, length=4.0, width=2.0, surface_elevation=0.0, depth=2.0)
    c, s = math.cos(yaw), math.sin(yaw)
    r_yaw = np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]])

    half = (0.3, 0.25, 0.2)
    r_tilt = _euler_rot(0.3, -0.25, 0.4)
    p0 = np.array([1.9, 0.8, -0.1])
    sub0 = submerged_box(w0, tuple(p0), r_tilt, half)

    py = r_yaw @ p0 + np.array([3.0, -1.5, 0.0])
    suby = submerged_box(wy, tuple(py), r_yaw @ r_tilt, half)
    assert suby.volume == pytest.approx(sub0.volume, rel=1e-12)
    assert sub0.center_of_buoyancy is not None and suby.center_of_buoyancy is not None
    expected_coby = r_yaw @ np.array(sub0.center_of_buoyancy) + np.array([3.0, -1.5, 0.0])
    assert suby.center_of_buoyancy == pytest.approx(tuple(expected_coby), abs=1e-12)


# ---------------------------------------------------------------------------
# 3. Hand-calculation checks for tilted box, sphere, cylinder, capsule, convex, composite
# ---------------------------------------------------------------------------


def test_buoyancy_tilted_box_matches_analytic_wedge_and_dense_grid():
    """Tilted box: (a) 45 deg roll through center splits box in half with exact triangular CoB shift,
    and (b) general 3-axis tilted box straddling both surface and sidewall matches a 140^3 midpoint grid."""
    water = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=2.0)

    # (a) 2a x 2b x 2a square-section prism rolled by theta = 30 deg about X with center on water surface z = 0.
    # By point-inversion symmetry through center (1, 1, 0), exactly half the volume is submerged (V_sub = 4 a^2 b).
    # For a square cross-section [-a, a]^2 tilted by theta in (0, pi/4), the submerged triangle/trapezoid has exact
    # analytic CoB offset along -Z (in world frame) and horizontal shift along Y!
    a, b = 0.4, 0.5
    theta = math.radians(25.0)
    r_roll = _euler_rot(theta, 0.0, 0.0)
    sub = submerged_box(water, (1.0, 1.0, 0.0), r_roll, (b, a, a))
    assert sub.volume == pytest.approx(4.0 * b * a * a, rel=1e-12)
    assert sub.center_of_buoyancy is not None
    # Hand calculation for half-submerged square [-a, a]^2 tilted by theta (0 < theta < pi/4):
    # Waterline intersects sides y_loc = +-a at z_loc = -+ a tan(theta), leaving a trapezoid in local frame
    # with vertices (-a, -a), (+a, -a), (+a, -a tan theta), (-a, +a tan theta).
    # Local centroid of that trapezoid:
    #   y_loc_c = -a * tan(theta) / 3,  z_loc_c = -a * (3 + tan^2(theta)) / 6
    # Wait: check sign! With Rx(theta), world z = y_loc * sin(theta) + z_loc * cos(theta).
    # Waterline z = 0 => z_loc = -y_loc * tan(theta).
    # Integral of y_loc over [-a, a] with height h(y) = a - y tan(theta):
    #   int_{-a}^a y (a - y tan theta) dy = -(2/3) a^3 tan theta -> y_loc_c = -(a/3) tan theta.
    # Integral of z_loc: int_{-a}^a 0.5 * ((-y tan theta)^2 - (-a)^2) dy = 0.5 * (2/3 a^3 tan^2 theta - 2 a^3)
    #   = a^3 (tan^2 theta / 3 - 1) -> divided by area 2 a^2 => z_loc_c = -(a/2) + (a/6) tan^2(theta).
    t = math.tan(theta)
    y_loc_c = -(a / 3.0) * t
    z_loc_c = -0.5 * a + (a / 6.0) * t * t
    exp_cob = np.array([1.0, 1.0, 0.0]) + r_roll @ np.array([0.0, y_loc_c, z_loc_c])
    assert sub.center_of_buoyancy == pytest.approx(tuple(exp_cob), abs=1e-12)

    # Restoring torque check: roll +theta around +X puts CoB at negative Y? Let's verify sign:
    # y_world = y_loc * cos(theta) - z_loc * sin(theta)
    #         = -(a/3) sin(theta) + (a/2) sin(theta) - (a/6) sin^3(theta)/cos^2(theta) > 0 for small theta!
    # Wait: positive y_world with upward Fz produces r x F = (+y * Fz, 0, 0) which is POSITIVE X torque?
    # Check: Rx(+theta) lifts the +Y side UP (z = +y sin theta > 0) and pushes -Y side DOWN into water!
    # Wait: z_world = y_loc * sin(theta) + z_loc * cos(theta). So +y_loc goes UP, -y_loc goes DOWN.
    # Therefore submerged part is shifted toward -Y_world! Let's check sign of y_world:
    # y_world = y_loc * cos - z_loc * sin = -(a/3)sin - (-a/2 + a/6 tan^2) sin = a sin(1/2 - 1/3 - 1/6 tan^2) > 0!
    # That means for a square (aspect ratio 1:1) with CoM at geometric center, BM = I/V = (2a)^3/(12 * 2a^2) = a/3,
    # whereas KB = a/2 (center is at a/2 above bottom, CoB at a/2 below center => BG = a/2). Since BM (a/3) < BG (a/2),
    # a uniform cube of density 0.5 is indeed metacentrically UNSTABLE in upright orientation (it flips to diamond)!
    # For a wide barge (width 2w > height 2h * sqrt(2)), BM = w^2 / (3 h) > h / 2, so CoB shifts toward -Y_world
    # and restoring torque is negative X! Let's verify wide barge righting torque too:
    w_barge, h_barge = 0.6, 0.2
    sub_barge = submerged_box(water, (1.0, 1.0, 0.0), r_roll, (0.5, w_barge, h_barge))
    wrench_barge = buoyancy_wrench(
        water,
        [BuoyancyGeom("barge", "box", (0.5, w_barge, h_barge))],
        gravity=load_body("earth").gravity.value,
        body_pos=(1.0, 1.0, 0.0),
        body_rot=r_roll,
        body_com=(1.0, 1.0, 0.0),
    )
    assert sub_barge.center_of_buoyancy is not None
    assert sub_barge.center_of_buoyancy[1] < 1.0  # shifted toward the dipped -Y side
    assert wrench_barge.torque[0] < 0.0  # negative roll torque restores +theta roll back toward 0!

    # (b) General 3-axis tilted box straddling surface AND +x wall vs 140^3 midpoint grid
    r_3d = _euler_rot(0.4, -0.3, 0.7)
    ctr = np.array([1.9, 1.0, -0.1])
    hh = np.array([0.3, 0.2, 0.25])
    sub3 = submerged_box(water, tuple(ctr), r_3d, tuple(hh))
    k = 140
    g_pts = (np.arange(k) + 0.5) / k * 2.0 - 1.0
    pts = np.stack(np.meshgrid(g_pts * hh[0], g_pts * hh[1], g_pts * hh[2], indexing="ij"), -1).reshape(-1, 3)
    wp = ctr + pts @ r_3d.T
    inside = np.all((wp >= np.array([0.0, 0.0, -2.0])) & (wp <= np.array([2.0, 2.0, 0.0])), axis=1)
    v_grid = float(inside.sum()) * 8.0 * float(np.prod(hh)) / (k**3)
    c_grid = wp[inside].mean(axis=0)
    assert sub3.volume == pytest.approx(v_grid, rel=1e-3)
    assert sub3.center_of_buoyancy is not None
    assert np.linalg.norm(np.array(sub3.center_of_buoyancy) - c_grid) < 1e-4


def test_buoyancy_sphere_cap_zone_and_wall_straddling():
    """Exact spherical cap, spherical zone (crossing both surface and bed), and wall-straddling sphere."""
    water = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=1.0)
    r = 0.4

    # (a) Spherical cap of height h = 0.25 below surface z = 0 -> sphere center at z = r - h = 0.15
    h = 0.25
    sub_cap = submerged_sphere(water, (1.0, 1.0, r - h), r)
    exp_vol = math.pi * h * h * (3.0 * r - h) / 3.0
    # Centroid of lower spherical cap of height h from bottom of sphere:
    # z_from_center = -(3/4) * (2r - h)^2 / (3r - h)  (verify: for h=r -> -3/8 r, for h=2r -> 0)
    exp_z_cob = (r - h) - 0.75 * ((2.0 * r - h) ** 2) / (3.0 * r - h)
    assert sub_cap.volume == pytest.approx(exp_vol, rel=1e-12)
    assert sub_cap.center_of_buoyancy == pytest.approx((1.0, 1.0, exp_z_cob), abs=1e-12)

    # (b) Half sphere submerged: h = r -> V = 2/3 pi r^3, CoB at z = -3/8 r
    sub_half = submerged_sphere(water, (1.0, 1.0, 0.0), r)
    assert sub_half.volume == pytest.approx((2.0 / 3.0) * math.pi * r**3, rel=1e-12)
    assert sub_half.center_of_buoyancy == pytest.approx((1.0, 1.0, -0.375 * r), abs=1e-12)

    # (c) Spherical zone clipped by BOTH surface (z = 0) and bed (z = -0.3) in shallow water
    shallow = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=0.3)
    sub_zone = submerged_sphere(shallow, (1.0, 1.0, -0.15), r)
    # Symmetric slab z in [-0.15, +0.15] about sphere center -> V = 2 * pi * (r^2 * 0.15 - 0.15^3 / 3), CoB at center
    exp_zone_v = 2.0 * math.pi * (r * r * 0.15 - (0.15**3) / 3.0)
    assert sub_zone.volume == pytest.approx(exp_zone_v, rel=1e-12)
    assert sub_zone.center_of_buoyancy == pytest.approx((1.0, 1.0, -0.15), abs=1e-12)

    # (d) Sphere straddling +x wall symmetrically: center at (2.0, 1.0, -0.5) -> exact half sphere in x <= 2
    sub_wall = submerged_sphere(water, (2.0, 1.0, -0.5), r)
    assert sub_wall.volume == pytest.approx((2.0 / 3.0) * math.pi * r**3, rel=1e-9)
    assert sub_wall.center_of_buoyancy == pytest.approx((2.0 - 0.375 * r, 1.0, -0.5), abs=1e-9)

    # (e) Fully outside / above / below bed -> volume 0
    assert submerged_sphere(water, (1.0, 1.0, 0.5), r).volume == 0.0
    assert submerged_sphere(water, (1.0, 1.0, -1.5), r).volume == 0.0
    assert submerged_sphere(water, (3.0, 1.0, -0.5), r).volume == 0.0


def test_buoyancy_cylinder_vertical_horizontal_and_tilted():
    """Vertical, horizontal, tilted, and wall-straddling cylinder submerged volume and CoB."""
    water = _make_water(x=1.0, y=1.0, length=2.0, width=2.0, surface_elevation=0.0, depth=2.0)
    r, hl = 0.25, 0.4

    # (a) Upright cylinder half submerged: center at (1, 1, 0)
    sub_up = submerged_cylinder(water, (1.0, 1.0, 0.0), EYE, r, hl)
    assert sub_up.volume == pytest.approx(math.pi * r * r * hl, rel=1e-12)
    assert sub_up.center_of_buoyancy == pytest.approx((1.0, 1.0, -0.5 * hl), abs=1e-12)

    # (b) Horizontal cylinder (rotated 90 deg about Y so axis lies along X) half submerged at z = 0:
    # Cross-section is a semicircle of radius r -> area = 0.5 pi r^2, centroid at z = -4 r / (3 pi)
    r_horiz = _euler_rot(0.0, math.pi / 2.0, 0.0)
    sub_hz = submerged_cylinder(water, (1.0, 1.0, 0.0), r_horiz, r, hl)
    assert sub_hz.volume == pytest.approx(0.5 * math.pi * r * r * (2.0 * hl), rel=1e-6)
    assert sub_hz.center_of_buoyancy == pytest.approx((1.0, 1.0, -4.0 * r / (3.0 * math.pi)), abs=1e-6)

    # (c) Tilted cylinder (35 deg about Y) centered on water surface z = 0:
    # By inversion symmetry through (1, 1, 0), exact submerged volume is half of full cylinder volume!
    r_tilt = _euler_rot(0.0, math.radians(35.0), 0.0)
    sub_tilt = submerged_cylinder(water, (1.0, 1.0, 0.0), r_tilt, r, hl)
    assert sub_tilt.volume == pytest.approx(math.pi * r * r * hl, rel=1e-6)
    assert sub_tilt.center_of_buoyancy is not None
    # Tilting +35 deg about +Y tips local +Z toward +X (above water) and local -Z toward -X (deeper under water),
    # so CoB shifts to x < 1.0 and z < 0.0
    assert sub_tilt.center_of_buoyancy[0] < 1.0
    assert sub_tilt.center_of_buoyancy[1] == pytest.approx(1.0, abs=1e-9)
    assert sub_tilt.center_of_buoyancy[2] < 0.0

    # (d) Tilted cylinder straddling BOTH surface and +x wall vs dense 3D cylinder grid
    r_3d = _euler_rot(0.45, -0.35, 0.6)
    ctr = np.array([1.85, 1.0, -0.15])
    sub_3d = submerged_cylinder(water, tuple(ctr), r_3d, r, hl)
    nr, nt, nz = 100, 100, 120
    rs = np.sqrt((np.arange(nr) + 0.5) / nr) * r
    thetas = (np.arange(nt) + 0.5) / nt * 2.0 * math.pi
    zs = ((np.arange(nz) + 0.5) / nz * 2.0 - 1.0) * hl
    rg, tg, zg = np.meshgrid(rs, thetas, zs, indexing="ij")
    pts_loc = np.stack([rg * np.cos(tg), rg * np.sin(tg), zg], axis=-1).reshape(-1, 3)
    pts_w = ctr + pts_loc @ r_3d.T
    inside = np.all((pts_w >= np.array([0.0, 0.0, -2.0])) & (pts_w <= np.array([2.0, 2.0, 0.0])), axis=1)
    v_grid = float(inside.mean()) * (math.pi * r * r * 2.0 * hl)
    c_grid = pts_w[inside].mean(axis=0)
    assert sub_3d.volume == pytest.approx(v_grid, rel=1e-3)
    assert sub_3d.center_of_buoyancy is not None
    assert np.linalg.norm(np.array(sub_3d.center_of_buoyancy) - c_grid) < 2e-4


def test_buoyancy_capsule_and_convex_polyhedron_and_composite():
    """Capsule (half-submerged & tilted), convex triangular prism, and multi-geom composite body."""
    water = _make_water(x=0.0, y=0.0, length=6.0, width=6.0, surface_elevation=0.0, depth=3.0)

    # (a) Upright capsule half-submerged at z = 0: cylinder half + bottom hemisphere
    r, hl = 0.2, 0.3
    sub_cap = submerged_capsule(water, (0.0, 0.0, 0.0), EYE, r, hl)
    v_cyl = math.pi * r * r * hl
    v_hemi = (2.0 / 3.0) * math.pi * r**3
    z_cyl = -0.5 * hl
    z_hemi = -(hl + 0.375 * r)
    exp_v = v_cyl + v_hemi
    exp_z = (v_cyl * z_cyl + v_hemi * z_hemi) / exp_v
    assert sub_cap.volume == pytest.approx(exp_v, rel=1e-6)
    assert sub_cap.center_of_buoyancy == pytest.approx((0.0, 0.0, exp_z), abs=1e-6)

    # (b) Convex triangular wedge (half-cube cut diagonally) fully submerged vs half submerged
    wedge_faces = (
        ((0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (1.0, 0.0, 1.0)),  # y=0
        ((0.0, 1.0, 0.0), (1.0, 1.0, 1.0), (1.0, 1.0, 0.0)),  # y=1
        ((0.0, 0.0, 0.0), (0.0, 1.0, 0.0), (1.0, 1.0, 0.0), (1.0, 0.0, 0.0)),  # z=0
        ((1.0, 0.0, 0.0), (1.0, 1.0, 0.0), (1.0, 1.0, 1.0), (1.0, 0.0, 1.0)),  # x=1
        ((0.0, 0.0, 0.0), (1.0, 0.0, 1.0), (1.0, 1.0, 1.0), (0.0, 1.0, 0.0)),  # slope
    )
    sub_w = submerged_convex_polyhedron(water, wedge_faces, (0.0, 0.0, -1.5), EYE)
    # Full wedge volume = 0.5, centroid = (2/3, 1/2, 1/3) + (0, 0, -1.5)
    assert sub_w.volume == pytest.approx(0.5, rel=1e-12)
    assert sub_w.center_of_buoyancy == pytest.approx((2.0 / 3.0, 0.5, -1.5 + 1.0 / 3.0), abs=1e-12)

    # (c) Composite catamaran: two pontoons (boxes) + elevated deck box above water
    pontoons = [
        BuoyancyGeom("port", "box", (0.5, 0.1, 0.15), pos=(0.0, -0.5, -0.05)),
        BuoyancyGeom("stbd", "box", (0.5, 0.1, 0.15), pos=(0.0, 0.5, -0.05)),
        BuoyancyGeom("deck", "box", (0.5, 0.6, 0.05), pos=(0.0, 0.0, 0.2)),  # above water z in [0.15, 0.25]
    ]
    sub_cat = submerged_composite(water, pontoons, body_pos=(0.0, 0.0, 0.0), body_rot=EYE)
    # Each pontoon spans z in [-0.20, +0.10] => 0.20 m submerged height, length 1.0, width 0.2 => V_each = 0.04 m^3
    assert sub_cat.volume == pytest.approx(0.08, rel=1e-12)
    assert sub_cat.center_of_buoyancy == pytest.approx((0.0, 0.0, -0.10), abs=1e-12)
    assert submerged_geom(water, pontoons[2]).volume == 0.0


# ---------------------------------------------------------------------------
# 4. Equilibrium draft vs hand calculation (box, sphere, cylinder) & 3 planets
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "liquid_id, ratio",
    [
        ("freshwater", 0.25),
        ("freshwater", 0.60),
        ("seawater", 0.50),
        ("seawater", 0.85),
    ],
)
def test_buoyancy_box_equilibrium_draft_matches_archimedes(liquid_id, ratio):
    """Box equilibrium draft d = (rho_body / rho_liquid) * L_z within 1e-3 relative error."""
    water = _make_water(liquid_id=liquid_id, surface_elevation=0.0, depth=3.0)
    lx, ly, lz = 0.6, 0.5, 0.2  # wide footprint so upright float is metacentrically stable
    rho_body = ratio * water.density
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "box", "size_x": _ax(lx), "size_y": _ax(ly), "size_z": _ax(lz)},
        density=rho_body,
        z_pos=0.5 * lz,
    )
    _, data, _ = _settle_free_body(project, water, settle_s=10.0)
    bottom_z = float(data.qpos[2]) - 0.5 * lz
    measured_draft = water.surface_elevation - bottom_z
    expected_draft = ratio * lz
    assert abs(measured_draft - expected_draft) / expected_draft <= 1e-3
    assert abs(float(data.qvel[2])) < 1e-4


@pytest.mark.parametrize("ratio", [0.3, 0.5, 0.75])
def test_buoyancy_sphere_equilibrium_draft_matches_cubic_archimedes(ratio):
    """Sphere equilibrium draft h solves h^2 (3R - h) / (4 R^3) = rho_body / rho_liquid (error <= 1e-3)."""
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=3.0)
    r = 0.25
    rho_body = ratio * water.density
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "sphere", "radius": _ax(r)},
        density=rho_body,
        z_pos=0.0,
    )
    _, data, _ = _settle_free_body(project, water, settle_s=10.0)
    measured_draft = water.surface_elevation - (float(data.qpos[2]) - r)

    # Exact hand solution of h^3 - 3 R h^2 + 4 ratio R^3 = 0 for h in (0, 2R):
    # Trigonometric root: h = R * (1 - 2 * cos((acos(1 - 2*ratio) + pi) / 3))
    expected_draft = r * (1.0 - 2.0 * math.cos((math.acos(1.0 - 2.0 * ratio) + math.pi) / 3.0))
    # Verify our closed-form root satisfies the cubic to machine precision
    assert (expected_draft**2 * (3.0 * r - expected_draft)) / (4.0 * r**3) == pytest.approx(ratio, rel=1e-12)
    assert abs(measured_draft - expected_draft) / expected_draft <= 1e-3


def test_buoyancy_cylinder_equilibrium_draft_matches_archimedes():
    """Upright wide cylinder equilibrium draft d = (rho_body / rho_liquid) * L within 1e-3 relative error."""
    water = _make_water(liquid_id="seawater", surface_elevation=0.0, depth=3.0)
    r, length = 0.35, 0.20  # diameter 0.70 m > height 0.20 m -> stable upright float
    ratio = 0.55
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "cylinder", "radius": _ax(r), "length": _ax(length)},
        density=ratio * water.density,
        z_pos=0.05,
    )
    _, data, _ = _settle_free_body(project, water, settle_s=10.0)
    measured_draft = water.surface_elevation - (float(data.qpos[2]) - 0.5 * length)
    expected_draft = ratio * length
    assert abs(measured_draft - expected_draft) / expected_draft <= 1e-3


def test_buoyancy_equilibrium_draft_is_invariant_across_earth_mars_moon():
    """DoD: Archimedes equilibrium draft d = (rho_body / rho_liquid) * L_z cancels g, so Earth, Mars, and Moon
    all settle to the exact same draft (within 1e-3) even though their gravities differ by 6x."""
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=3.0)
    lx, ly, lz = 0.6, 0.5, 0.2
    ratio = 0.6
    expected_draft = ratio * lz
    drafts: dict[str, float] = {}
    gravities: dict[str, float] = {}

    for planet in BODY_IDS:
        gravities[planet] = load_body(planet).gravity.value
        project = _single_primitive_project(
            planet=planet,
            primitive={"kind": "box", "size_x": _ax(lx), "size_y": _ax(ly), "size_z": _ax(lz)},
            density=ratio * water.density,
            z_pos=0.5 * lz,
        )
        # Lower gravity (Moon) oscillates slower, so allow sufficient settling time
        _, data, _ = _settle_free_body(project, water, settle_s=18.0)
        drafts[planet] = water.surface_elevation - (float(data.qpos[2]) - 0.5 * lz)
        assert abs(drafts[planet] - expected_draft) / expected_draft <= 1e-3, planet

    assert gravities["earth"] > gravities["mars"] > gravities["moon"]
    assert max(drafts.values()) - min(drafts.values()) <= 1e-4


# ---------------------------------------------------------------------------
# 5. Model label, xfrc_applied isolation, and trajectory-hash determinism
# ---------------------------------------------------------------------------


def test_buoyancy_model_label_in_assumption_table_labels():
    """DoD: assumption table / model_labels carries '근사: 부력(프록시의 잠긴 부피)' when water bodies exist."""
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "box", "size_x": _ax(0.4), "size_y": _ax(0.4), "size_z": _ax(0.2)},
        density=500.0,
        z_pos=0.1,
    )
    tree = build_body_tree(project)
    # Without water bodies: no buoyancy label
    assert buoyancy_labels(tree) == ()
    assert BUOYANCY_LABEL not in [lbl.text for lbl in model_labels(tree)]

    # With water bodies attached (as FL-02b World.water_bodies provides)
    water = _make_water()
    wet_tree = SimpleNamespace(
        instances=tree.instances,
        planet=tree.planet,
        bodies=tree.bodies,
        terrain=tree.terrain,
        design=tree.design,
        water_bodies=(water,),
    )
    (lbl,) = buoyancy_labels(wet_tree)  # type: ignore[arg-type]
    assert lbl.text == "근사: 부력(프록시의 잠긴 부피)"
    assert lbl.kind == "buoyancy"
    assert (lbl.instance, lbl.part, lbl.host, lbl.percent) == (None, None, None, None)
    assert lbl in model_labels(wet_tree)  # type: ignore[arg-type]


def test_buoyancy_runtime_preserves_other_xfrc_and_no_water_is_bitwise_mj_step():
    """BuoyancyRuntime follows the FL-01 step1 -> xfrc_applied -> step2 -> restore contract:
    (a) forces from other writers (e.g. thrust/drag) in xfrc_applied are preserved, and
    (b) with no water columns, trajectory is bit-for-bit identical to plain mj_step."""
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "box", "size_x": _ax(0.4), "size_y": _ax(0.4), "size_z": _ax(0.2)},
        density=500.0,
        z_pos=0.1,
    )
    tree = build_body_tree(project)
    model = mujoco.MjModel.from_xml_string(to_mjcf(tree))
    model.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, tree.root.id)

    # (a) Preserve external xfrc_applied with active water
    water = _make_water()
    data = mujoco.MjData(model)
    data.xfrc_applied[bid] = np.array([1.25, -0.5, 0.0, 0.0, 0.0, 0.2])
    runtime = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
    for _ in range(50):
        runtime.step(data)
    assert tuple(data.xfrc_applied[bid]) == pytest.approx((1.25, -0.5, 0.0, 0.0, 0.0, 0.2), abs=0.0)

    # (b) Dry world: bit-for-bit identical to plain mj_step
    d_dry = mujoco.MjData(model)
    d_plain = mujoco.MjData(model)
    dry_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=()))
    for _ in range(200):
        dry_rt.step(d_dry)
        mujoco.mj_step(model, d_plain)
    assert d_dry.qpos.tobytes() == d_plain.qpos.tobytes()
    assert d_dry.qvel.tobytes() == d_plain.qvel.tobytes()
    assert not d_dry.xfrc_applied.any()


def test_buoyancy_repeated_runs_produce_identical_trajectory_hash():
    """DoD: repeated runs with the fixed mj_step1 -> xfrc_applied -> mj_step2 path produce identical trajectory hashes."""
    water = _make_water(liquid_id="seawater", x=0.2, y=-0.1, yaw=0.3, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    project = _single_primitive_project(
        planet="earth",
        primitive={"kind": "box", "size_x": _ax(0.5), "size_y": _ax(0.4), "size_z": _ax(0.25)},
        density=0.55 * water.density,
        z_pos=0.1,
        x_pos=0.15,
    )
    _, d1, h1 = _settle_free_body(project, water, settle_s=2.0)
    _, d2, h2 = _settle_free_body(project, water, settle_s=2.0)
    assert h1 == h2
    assert d1.qpos.tobytes() == d2.qpos.tobytes()
    assert d1.qvel.tobytes() == d2.qvel.tobytes()


@pytest.mark.parametrize("liquid_id", LIQUID_IDS)
def test_buoyancy_uses_cited_liquid_density_from_data_files(liquid_id):
    """Buoyancy force scales linearly with the exact ITTC cited density loaded from data/liquids/*.json."""
    water = _make_water(liquid_id=liquid_id, surface_elevation=0.0, depth=2.0)
    g = load_body("earth").gravity.value
    geom = BuoyancyGeom("unit", "box", (0.5, 0.5, 0.5))
    wrench = buoyancy_wrench(water, [geom], gravity=g, body_pos=(0.0, 0.0, -1.0), body_rot=EYE)
    expected_fz = load_liquid(liquid_id).density.value * g * 1.0
    assert wrench.force == pytest.approx((0.0, 0.0, expected_fz), rel=1e-12)
