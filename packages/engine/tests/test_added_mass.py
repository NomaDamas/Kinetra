"""FL-03c: submerged added-mass approximation (`-k added_mass`).

Verifies every DoD requirement of issue #294:
1. Shape added-mass coefficients & principal tensor:
   - Sphere `C_a = 0.5` (`Badge.CITE`, Lamb 1932 / Newman 1977),
   - Cylinder transverse `C_a = 1.0` (`Badge.CITE`) & axial `C_a = 0.25` (`Badge.ESTIMATE`),
   - Box principal coefficients scaled by aspect ratio around cube `C_a = 0.65` (`Badge.ESTIMATE`),
   - Capsule volume-weighted blend (`Badge.ESTIMATE`),
   - World-frame symmetric 3x3 tensor `M_a = R diag(m_a) R^T` with `trace(M_a)/3 == scalar_mass`,
   - Liquid density loaded via `kinetra_core.load_liquid` (never hardcoded).
2. Inertia augmentation + gravity compensation (`body_mass = m + m_a`, `body_gravcomp = m_a / (m + m_a)`):
   - MuJoCo global medium (`opt.density`, `opt.viscosity`) stays 0 (FL-01),
   - Toggleable via `enabled=False` (bit-for-bit identical to dry/disabled run),
   - Unconditionally stable even for light buoyant spheres (`m_a / m >= 1`, e.g. density ratios 0.5, 0.25, 0.1)
     where explicit lagged acceleration forces diverge.
3. Hand-calculation verification (with vs without added mass):
   - Submerged sphere initial acceleration:
     `a_with = g * (1 - rho_b / rho_w) / (rho_b / rho_w + 0.5)` vs
     `a_without = g * (1 - rho_b / rho_w) / (rho_b / rho_w)`,
     checked across buoyant & sinking density ratios, freshwater & seawater, and Earth & Mars.
   - Floating box vertical heave oscillation period:
     `T_with = 2*pi*sqrt((m + m_a) / (rho_w * g * A_wp))` vs
     `T_without = 2*pi*sqrt(m / (rho_w * g * A_wp))`,
     both in default `full_submergence` mode and `submerged_volume` partial-submergence mode.
4. Timestep-halving convergence (`h`, `h/2`, `h/4`):
   - Both submerged sphere motion and floating box heave period converge monotonically as `h -> 0`.
5. Partial submergence and articulated joint trees (explicitly delegated from FL-01 to FL-03c):
   - Partial submergence (`submerged_volume` mode) stays bounded & energy-stable across waterline oscillations
     and cleanly returns `body_mass` / `body_gravcomp` to dry values when exiting water.
   - Articulated joint trees update `body_subtreemass`, `body_invweight0`, and `dof_invweight0` via `mj_setConst`
     without clobbering live `data.qpos` / `data.qvel`, match exact hinged-pendulum angular acceleration, and
     remain stable under floor contact.
6. Honest approximation disclosure & V5 provenance:
   - `ADDED_MASS_LABEL = "근사: 부가질량(형상 계수, 완전 잠김 기준)"` (prefixed with `"근사: 부가질량"`),
   - `added_mass_labels` / `added_mass_model_labels` emit only when water is present and `enabled=True`,
   - `added_mass_assumptions` returns `Assumption` rows carrying V5 `Badge` and `Source` for every active shape.
7. Determinism: repeated runs produce identical trajectory hashes.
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
from kinetra_engine.compiler import build_body_tree, to_mjcf
from kinetra_engine.fluid.added_mass import (
    ADDED_MASS_LABEL,
    BOX_CA,
    CAPSULE_CA_NOTE,
    CYLINDER_AXIAL_CA,
    CYLINDER_TRANSVERSE_CA,
    SPHERE_CA,
    AddedMass,
    AddedMassGeom,
    AddedMassRuntime,
    BodyAddedMass,
    added_mass_assumptions,
    added_mass_coefficients,
    added_mass_labels,
    added_mass_model_labels,
    added_mass_tensor,
    compile_added_mass,
    effective_mass_and_gravcomp,
    geom_added_mass_coefficients,
    geom_isotropic_ca,
)
from kinetra_engine.fluid.buoyancy import (
    BodyBuoyancy,
    Buoyancy,
    BuoyancyGeom,
    BuoyancyRuntime,
    WaterColumn,
    compile_buoyancy,
)
from kinetra_engine.fluid.water_drag import WaterDragRuntime, compile_water_drag, geom_total_volume

SRC = {"ref": "FL-03c test fixture: value chosen by the test", "locator": "test_added_mass.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
EYE = np.eye(3, dtype=np.float64)


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _prim_sphere(radius: float) -> dict:
    return {"kind": "sphere", "radius": _ax(radius)}


def _prim_box(sx: float, sy: float, sz: float) -> dict:
    return {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)}


def _prim_cylinder(radius: float, length: float) -> dict:
    return {"kind": "cylinder", "radius": _ax(radius), "length": _ax(length)}


def _snap(sid: str, at: tuple[float, float, float] = (0.0, 0.0, 0.0)) -> dict:
    return {
        "id": sid,
        "kind": "plug",
        "accepts": ["plug"],
        "badge": "declared",
        "source": SRC,
        "position": _pos(*at),
        "orientation": IDENT,
    }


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
                "position": _pos(0.0, 0.0, 0.0),
            }
        ],
    }
    material = {
        "id": "mat",
        "name": "Added mass test solid",
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "float-part", "name": "float-part", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "body0",
        "part": "float-part",
        "material": "mat",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": x_pos, "y": y_pos, "z": z_pos},
            "orientation": IDENT,
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
        }
    )


def _disable_contacts(model: mujoco.MjModel) -> mujoco.MjModel:
    """Disable ground plane contact so deep underwater motion is unimpeded."""
    model.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    return model


def _step_fluid(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    buoyancy_rt: BuoyancyRuntime,
    added_mass_rt: AddedMassRuntime | None = None,
    drag_rt: WaterDragRuntime | None = None,
) -> None:
    """Canonical FL-03 fluid step order: added_mass.update -> step1 -> drag -> buoyancy -> step2 -> restore."""
    if added_mass_rt is not None:
        added_mass_rt.update(data)
    mujoco.mj_step1(model, data)
    if drag_rt is not None:
        drag_rt.apply(data)
    buoyancy_rt.apply(data)
    mujoco.mj_step2(model, data)
    buoyancy_rt.restore(data)
    if drag_rt is not None:
        drag_rt.restore(data)


def _measure_heave_periods(ts: list[float], zs: list[float], z_eq: float) -> list[float]:
    """Measure consecutive upward zero-crossing periods around `z_eq` with linear interpolation."""
    crossings: list[float] = []
    for i in range(1, len(zs)):
        z0 = zs[i - 1] - z_eq
        z1 = zs[i] - z_eq
        if z0 < 0.0 <= z1 and z1 != z0:
            frac = -z0 / (z1 - z0)
            crossings.append(ts[i - 1] + frac * (ts[i] - ts[i - 1]))
    return [crossings[i + 1] - crossings[i] for i in range(len(crossings) - 1)]


# ---------------------------------------------------------------------------
# 1. Coefficients, principal tensor, and V5 provenance
# ---------------------------------------------------------------------------


def test_added_mass_shape_coefficients_and_tensor_properties():
    """Sphere C_a = 0.5, cylinder (1.0, 1.0, 0.25), cube (0.65, 0.65, 0.65), aspect-ratio box, rotation invariance."""
    rho_fw = load_liquid("freshwater").density.value
    water = _make_water(liquid_id="freshwater")

    # Sphere: isotropic C_a = 0.5
    r = 0.2
    sphere = BuoyancyGeom(name="sph", kind="sphere", size=(r,))
    assert geom_added_mass_coefficients(sphere) == (0.5, 0.5, 0.5)
    assert geom_isotropic_ca(sphere) == pytest.approx(0.5)
    v_sph = (4.0 / 3.0) * math.pi * r**3
    am_sph = AddedMassGeom(sphere, v_sph, (0.5, 0.5, 0.5), 0.5)
    est_sph = added_mass_tensor(water, [am_sph], body_pos=(0.0, 0.0, -5.0))
    expected_m_sph = 0.5 * rho_fw * v_sph
    assert est_sph.scalar_mass == pytest.approx(expected_m_sph, rel=1e-12)
    np.testing.assert_allclose(est_sph.tensor_world, np.diag([expected_m_sph] * 3), rtol=1e-12, atol=1e-12)

    # Cylinder: transverse C_a = 1.0, axial C_a = 0.25; rotating 90 deg about Y maps local Z -> world X
    cyl = BuoyancyGeom(name="cyl", kind="cylinder", size=(0.1, 0.4))
    pca_cyl = geom_added_mass_coefficients(cyl)
    assert pca_cyl == (1.0, 1.0, 0.25)
    v_cyl = geom_total_volume(cyl)
    am_cyl = AddedMassGeom(cyl, v_cyl, pca_cyl, sum(pca_cyl) / 3.0)

    # Upright (local Z = world Z)
    est_up = added_mass_tensor(water, [am_cyl], body_pos=(0.0, 0.0, -5.0), body_rot=EYE)
    np.testing.assert_allclose(
        est_up.tensor_world,
        np.diag([1.0 * rho_fw * v_cyl, 1.0 * rho_fw * v_cyl, 0.25 * rho_fw * v_cyl]),
        rtol=1e-12,
        atol=1e-12,
    )

    # Tilted 90 deg about Y: local Z -> world +X, local X -> world -Z
    rot_y90 = np.array([[0.0, 0.0, 1.0], [0.0, 1.0, 0.0], [-1.0, 0.0, 0.0]], dtype=np.float64)
    est_side = added_mass_tensor(water, [am_cyl], body_pos=(0.0, 0.0, -5.0), body_rot=rot_y90)
    np.testing.assert_allclose(
        est_side.tensor_world,
        np.diag([0.25 * rho_fw * v_cyl, 1.0 * rho_fw * v_cyl, 1.0 * rho_fw * v_cyl]),
        rtol=1e-12,
        atol=1e-12,
    )
    # Trace / scalar mass is rotation-invariant
    assert est_side.scalar_mass == pytest.approx(est_up.scalar_mass, rel=1e-12)

    # Arbitrary 3D rotation yields symmetric positive definite tensor with unchanged eigenvalues & trace
    q = np.zeros(4)
    mujoco.mju_euler2Quat(q, np.array([0.4, -0.7, 1.1]), "xyz")
    rmat = np.zeros(9)
    mujoco.mju_quat2Mat(rmat, q)
    est_rot = added_mass_tensor(water, [am_cyl], body_pos=(0.0, 0.0, -5.0), body_rot=rmat)
    mat_rot = np.asarray(est_rot.tensor_world)
    np.testing.assert_allclose(mat_rot, mat_rot.T, atol=1e-14)
    eigs = np.sort(np.linalg.eigvalsh(mat_rot))
    np.testing.assert_allclose(
        eigs,
        np.sort([0.25 * rho_fw * v_cyl, 1.0 * rho_fw * v_cyl, 1.0 * rho_fw * v_cyl]),
        rtol=1e-12,
    )
    assert est_rot.scalar_mass == pytest.approx(np.trace(mat_rot) / 3.0, rel=1e-12)

    # Cube: isotropic BOX_CA = 0.65; flat barge (lx=ly > lz) has largest C_a along thin Z axis
    cube = BuoyancyGeom(name="cube", kind="box", size=(0.25, 0.25, 0.25))
    assert geom_added_mass_coefficients(cube) == pytest.approx((BOX_CA.value, BOX_CA.value, BOX_CA.value))

    barge = BuoyancyGeom(name="barge", kind="box", size=(0.5, 0.5, 0.1))
    cax, cay, caz = geom_added_mass_coefficients(barge)
    assert caz > cax == pytest.approx(cay)

    # Capsule blends cylinder + spherical caps; degenerate half_length=0 equals sphere
    cap_sph = BuoyancyGeom(name="cap0", kind="capsule", size=(0.15, 0.0))
    assert geom_added_mass_coefficients(cap_sph) == pytest.approx((0.5, 0.5, 0.5))
    cap = BuoyancyGeom(name="cap", kind="capsule", size=(0.15, 0.30))
    cx, cy, cz = geom_added_mass_coefficients(cap)
    assert cx == pytest.approx(cy)
    assert 0.5 < cx < 1.0
    assert 0.25 < cz < 0.5


def test_added_mass_tensor_scales_with_load_liquid_and_submergence_mode():
    """Verify seawater > freshwater density scaling via load_liquid and full vs partial submergence modes."""
    rho_fw = load_liquid("freshwater").density.value
    rho_sw = load_liquid("seawater").density.value
    w_fw = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=10.0)
    w_sw = _make_water(liquid_id="seawater", surface_elevation=0.0, depth=10.0)

    cube = BuoyancyGeom(name="cube", kind="box", size=(0.2, 0.2, 0.2))
    v_tot = geom_total_volume(cube)
    pca = geom_added_mass_coefficients(cube)
    am_cube = AddedMassGeom(cube, v_tot, pca, sum(pca) / 3.0)

    # Half-submerged cube centered on waterline z = 0
    est_full_fw = added_mass_tensor(w_fw, [am_cube], body_pos=(0.0, 0.0, 0.0), mode="full_submergence")
    est_full_sw = added_mass_tensor(w_sw, [am_cube], body_pos=(0.0, 0.0, 0.0), mode="full_submergence")
    est_part_fw = added_mass_tensor(w_fw, [am_cube], body_pos=(0.0, 0.0, 0.0), mode="submerged_volume")

    assert est_full_fw.submerged_fraction == pytest.approx(0.5, rel=1e-12)
    assert est_full_fw.reference_volume == pytest.approx(v_tot, rel=1e-12)
    assert est_part_fw.reference_volume == pytest.approx(0.5 * v_tot, rel=1e-12)
    assert est_part_fw.scalar_mass == pytest.approx(0.5 * est_full_fw.scalar_mass, rel=1e-12)
    assert est_full_sw.scalar_mass / est_full_fw.scalar_mass == pytest.approx(rho_sw / rho_fw, rel=1e-12)

    # Completely dry cube above waterline has zero added mass in both modes
    for mode in ("full_submergence", "submerged_volume"):
        est_dry = added_mass_tensor(w_fw, [am_cube], body_pos=(0.0, 0.0, 2.0), mode=mode)
        assert est_dry.submerged_volume == 0.0
        assert est_dry.scalar_mass == 0.0
        assert est_dry.tensor_world == ((0.0, 0.0, 0.0), (0.0, 0.0, 0.0), (0.0, 0.0, 0.0))


def test_added_mass_effective_mass_and_gravcomp_preserves_true_weight():
    """Weight m_eff * (1 - gravcomp_eff) * g must equal m_0 * (1 - gravcomp_0) * g identically."""
    g = load_body("earth").gravity.value
    for m0 in (0.5, 2.0, 10.0):
        for ma in (0.0, 0.25, 2.0, 50.0):
            m_eff, gc_eff = effective_mass_and_gravcomp(m0, ma)
            assert m_eff == pytest.approx(m0 + ma, rel=1e-15)
            assert m_eff * (1.0 - gc_eff) * g == pytest.approx(m0 * g, rel=1e-14)

    # Non-zero base gravcomp also preserved
    m_eff, gc_eff = effective_mass_and_gravcomp(4.0, 6.0, base_gravcomp=0.25)
    assert m_eff == pytest.approx(10.0)
    assert m_eff * (1.0 - gc_eff) == pytest.approx(4.0 * 0.75, rel=1e-14)


def test_added_mass_labels_and_v5_assumptions():
    """DoD: explicit label `"근사: 부가질량(형상 계수, 완전 잠김 기준)"` + V5 badges/sources; off when disabled/dry."""
    assert ADDED_MASS_LABEL == "근사: 부가질량(형상 계수, 완전 잠김 기준)"
    assert ADDED_MASS_LABEL.startswith("근사: 부가질량")

    water = _make_water(liquid_id="freshwater")
    assert added_mass_labels([water], enabled=True) == (ADDED_MASS_LABEL,)
    assert added_mass_labels([water], enabled=False) == ()
    assert added_mass_labels([], enabled=True) == ()

    ml = added_mass_model_labels([water], enabled=True)
    assert len(ml) == 1 and ml[0].text == ADDED_MASS_LABEL
    assert added_mass_model_labels([water], enabled=False) == ()
    assert added_mass_model_labels([], enabled=True) == ()

    # V5 badges: sphere & cylinder transverse are CITE; box, cylinder axial, capsule are ESTIMATE
    assert SPHERE_CA.badge is Badge.CITE
    assert CYLINDER_TRANSVERSE_CA.badge is Badge.CITE
    assert CYLINDER_AXIAL_CA.badge is Badge.ESTIMATE
    assert BOX_CA.badge is Badge.ESTIMATE
    assert CAPSULE_CA_NOTE.badge is Badge.ESTIMATE
    for q in (SPHERE_CA, CYLINDER_TRANSVERSE_CA, CYLINDER_AXIAL_CA, BOX_CA, CAPSULE_CA_NOTE):
        assert q.source.ref and q.source.locator

    # Compile a sphere project (z_pos = -1.0 satisfies check_floating) and verify assumptions
    proj = _single_primitive_project(
        planet="earth",
        primitive=_prim_sphere(0.1),
        density=500.0,
        z_pos=-1.0,
    )
    tree = build_body_tree(proj)
    am_on = compile_added_mass(tree, waters=[water], enabled=True)
    am_off = compile_added_mass(tree, waters=[water], enabled=False)
    am_dry = compile_added_mass(tree, waters=[], enabled=True)

    coeffs = added_mass_coefficients(am_on)
    assert len(coeffs) == 1
    assert coeffs[0].key == "added_mass_ca_sphere"
    assert coeffs[0].badge is Badge.CITE
    assert coeffs[0].badge_label_ko == BADGE_LABEL_KO[Badge.CITE]

    assumptions = added_mass_assumptions(am_on)
    assert len(assumptions) == 1
    assert assumptions[0].key == "added_mass_ca_sphere"
    assert assumptions[0].editable is False
    assert assumptions[0].value.value == 0.5

    assert added_mass_coefficients(am_off) == ()
    assert added_mass_assumptions(am_off) == ()
    assert added_mass_coefficients(am_dry) == ()

    # Box and cylinder projects produce their corresponding assumption entries
    proj_box = _single_primitive_project(
        planet="earth",
        primitive=_prim_box(0.4, 0.4, 0.2),
        density=500.0,
        z_pos=-1.0,
    )
    am_box = compile_added_mass(build_body_tree(proj_box), waters=[water], enabled=True)
    box_coeffs = added_mass_coefficients(am_box)
    assert [c.key for c in box_coeffs] == ["added_mass_ca_box"]
    assert box_coeffs[0].badge is Badge.ESTIMATE

    proj_cyl = _single_primitive_project(
        planet="earth",
        primitive=_prim_cylinder(0.1, 0.5),
        density=500.0,
        z_pos=-1.0,
    )
    am_cyl = compile_added_mass(build_body_tree(proj_cyl), waters=[water], enabled=True)
    cyl_coeffs = added_mass_coefficients(am_cyl)
    assert [c.key for c in cyl_coeffs] == ["added_mass_ca_cylinder_transverse", "added_mass_ca_cylinder_axial"]
    assert cyl_coeffs[0].badge is Badge.CITE
    assert cyl_coeffs[1].badge is Badge.ESTIMATE


# ---------------------------------------------------------------------------
# 2. Submerged sphere initial acceleration: with vs without added mass
#    (including buoyant light spheres where m_a / m >= 1)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "planet, liquid_id, density_ratio",
    [
        # Heavy sinking sphere (m_a / m = 0.25)
        ("earth", "freshwater", 2.0),
        # Moderately buoyant sphere (m_a / m = 0.667)
        ("earth", "freshwater", 0.75),
        # Light buoyant spheres where explicit lag feedback diverges (m_a / m = 1.0, 2.0, 5.0)
        ("earth", "freshwater", 0.5),
        ("earth", "seawater", 0.25),
        ("earth", "freshwater", 0.1),
        # Mars gravity check
        ("mars", "freshwater", 0.5),
    ],
)
def test_added_mass_submerged_sphere_initial_acceleration_with_and_without(
    planet: str,
    liquid_id: str,
    density_ratio: float,
):
    """DoD: submerged sphere initial acceleration with and without added mass matches hand calc.

    Hand calculations (no drag, fully submerged sphere, C_a = 0.5):
        F_net = (rho_w - rho_b) * V * g
        a_without = F_net / (rho_b * V)                = g * (1 - ratio) / ratio
        a_with    = F_net / ((rho_b + 0.5*rho_w) * V)  = g * (1 - ratio) / (ratio + 0.5)
    Also verifies MuJoCo global medium stays off (`opt.density == 0`, `opt.viscosity == 0`) and
    light spheres (`m_a / m >= 1`) remain completely stable over many steps.
    """
    g = load_body(planet).gravity.value
    rho_w = load_liquid(liquid_id).density.value
    rho_b = density_ratio * rho_w
    radius = 0.10

    # Deep water column z in [-100, 0]; sphere deeply submerged at z = -50
    water = _make_water(liquid_id=liquid_id, surface_elevation=0.0, depth=100.0)
    proj = _single_primitive_project(
        planet=planet,
        primitive=_prim_sphere(radius),
        density=rho_b,
        z_pos=-50.0,
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)

    a_expected_without = g * (1.0 - density_ratio) / density_ratio
    a_expected_with = g * (1.0 - density_ratio) / (density_ratio + 0.5)

    for enabled, a_expected in ((False, a_expected_without), (True, a_expected_with)):
        model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
        assert model.opt.density == 0.0
        assert model.opt.viscosity == 0.0
        data = mujoco.MjData(model)

        buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
        am_rt = AddedMassRuntime(model, compile_added_mass(tree, waters=[water], enabled=enabled))

        # Run 100 steps (0.2 s at h = 0.002) and verify constant acceleration and finiteness
        h = float(model.opt.timestep)
        steps = 100
        for _ in range(steps):
            _step_fluid(model, data, buoy_rt, am_rt)
            assert np.isfinite(data.qpos).all() and np.isfinite(data.qvel).all()

        a_measured_instant = float(data.qacc[2])
        a_measured_avg = float(data.qvel[2]) / (steps * h)

        assert a_measured_instant == pytest.approx(a_expected, rel=1e-6)
        assert a_measured_avg == pytest.approx(a_expected, rel=1e-6)

        if enabled:
            # Constant full submergence means mj_setConst only runs once (on step 0), zero overhead afterward
            assert am_rt.const_update_count == 1
        else:
            assert am_rt.const_update_count == 0


def test_added_mass_disabled_is_bit_for_bit_identical_to_buoyancy_only():
    """DoD: added mass can be toggled off, producing bit-for-bit identical trajectories to not using it."""
    rho_w = load_liquid("freshwater").density.value
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=20.0)
    proj = _single_primitive_project(
        planet="earth",
        primitive=_prim_sphere(0.12),
        density=0.5 * rho_w,
        z_pos=-5.0,
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)

    m_ref = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
    d_ref = mujoco.MjData(m_ref)
    b_ref = BuoyancyRuntime(m_ref, compile_buoyancy(tree, waters=[water]))

    m_off = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
    d_off = mujoco.MjData(m_off)
    b_off = BuoyancyRuntime(m_off, compile_buoyancy(tree, waters=[water]))
    am_off = AddedMassRuntime(m_off, compile_added_mass(tree, waters=[water], enabled=False))

    for _ in range(200):
        _step_fluid(m_ref, d_ref, b_ref, added_mass_rt=None)
        _step_fluid(m_off, d_off, b_off, added_mass_rt=am_off)

    assert np.array_equal(d_ref.qpos, d_off.qpos)
    assert np.array_equal(d_ref.qvel, d_off.qvel)
    assert np.array_equal(m_ref.body_mass, m_off.body_mass)
    assert np.array_equal(m_ref.body_gravcomp, m_off.body_gravcomp)


# ---------------------------------------------------------------------------
# 3. Floating box heave oscillation period: with vs without added mass +
#    timestep-halving convergence
# ---------------------------------------------------------------------------


def _run_floating_box_heave(
    *,
    lx: float,
    ly: float,
    lz: float,
    density_ratio: float,
    z_offset: float,
    timestep: float,
    duration_s: float,
    added_mass_enabled: bool,
    mode: str = "full_submergence",
    liquid_id: str = "freshwater",
    planet: str = "earth",
    surface_z: float = 0.0,
) -> tuple[list[float], list[float], float, float, float]:
    """Run an upright floating box oscillating vertically around equilibrium draft and return (ts, zs, T_mean, m_a_ref, z_eq)."""
    rho_w = load_liquid(liquid_id).density.value
    rho_b = density_ratio * rho_w
    # Equilibrium center z_eq: bottom at surface_z - draft = surface_z - density_ratio * lz
    z_eq = surface_z + (0.5 - density_ratio) * lz
    water = _make_water(liquid_id=liquid_id, surface_elevation=surface_z, depth=10.0)
    proj = _single_primitive_project(
        planet=planet,
        primitive=_prim_box(lx, ly, lz),
        density=rho_b,
        z_pos=z_eq + z_offset,
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)
    model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
    model.opt.timestep = timestep
    data = mujoco.MjData(model)

    buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
    am_cfg = compile_added_mass(tree, waters=[water], enabled=added_mass_enabled, mode=mode)  # type: ignore[arg-type]
    am_rt = AddedMassRuntime(model, am_cfg)

    steps = round(duration_s / timestep)
    ts: list[float] = []
    zs: list[float] = []
    for _ in range(steps):
        _step_fluid(model, data, buoy_rt, am_rt)
        ts.append(float(data.time))
        zs.append(float(data.qpos[2]))

    periods = _measure_heave_periods(ts, zs, z_eq)
    assert len(periods) >= 3, f"expected at least 3 heave cycles, got {len(periods)}"

    # Reference scalar added mass at equilibrium pose
    box_geom = am_cfg.bodies[0].geoms[0]
    est_eq = added_mass_tensor(water, [box_geom], body_pos=(0.0, 0.0, z_eq), mode=mode)  # type: ignore[arg-type]
    return ts, zs, float(np.mean(periods)), est_eq.scalar_mass, z_eq


def test_added_mass_floating_box_heave_period_with_and_without():
    """DoD: floating box vertical oscillation period with and without added mass matches hand calc.

    For an upright rectangular box (lx x ly x lz) with waterplane area A_wp = lx * ly and equilibrium
    draft within (0, lz), the vertical hydrostatic restoring stiffness is k = rho_w * g * A_wp.
    - Without added mass: T_0 = 2 * pi * sqrt(m / (rho_w * g * A_wp))
    - With added mass (full_submergence): T_a = 2 * pi * sqrt((m + m_a_full) / (rho_w * g * A_wp))
    - With added mass (submerged_volume, small amplitude): T_p ~= 2 * pi * sqrt((m + m_a_eq) / (rho_w * g * A_wp))
    """
    g = load_body("earth").gravity.value
    rho_w = load_liquid("freshwater").density.value
    # Cube (0.4 x 0.4 x 0.4 m) with density_ratio = 0.5 -> C_a = 0.65 isotropic
    lx, ly, lz = 0.4, 0.4, 0.4
    vol = lx * ly * lz
    m0 = 0.5 * rho_w * vol
    k_heave = rho_w * g * lx * ly

    # Without added mass
    _, _, t_meas_off, _, _ = _run_floating_box_heave(
        lx=lx,
        ly=ly,
        lz=lz,
        density_ratio=0.5,
        z_offset=0.02,
        timestep=0.002,
        duration_s=6.0,
        added_mass_enabled=False,
    )
    t_hand_off = 2.0 * math.pi * math.sqrt(m0 / k_heave)
    assert t_meas_off == pytest.approx(t_hand_off, rel=1e-3)

    # With added mass (full_submergence default)
    _, _, t_meas_full, ma_full, _ = _run_floating_box_heave(
        lx=lx,
        ly=ly,
        lz=lz,
        density_ratio=0.5,
        z_offset=0.02,
        timestep=0.002,
        duration_s=8.0,
        added_mass_enabled=True,
        mode="full_submergence",
    )
    assert ma_full == pytest.approx(BOX_CA.value * rho_w * vol, rel=1e-12)
    t_hand_full = 2.0 * math.pi * math.sqrt((m0 + ma_full) / k_heave)
    assert t_meas_full == pytest.approx(t_hand_full, rel=1e-3)
    # Added mass visibly lengthens the oscillation period
    assert t_meas_full > t_meas_off * 1.4

    # With added mass (submerged_volume partial submergence): equilibrium submerged volume is 0.5 * vol
    _, zs_part, t_meas_part, ma_part, z_eq = _run_floating_box_heave(
        lx=lx,
        ly=ly,
        lz=lz,
        density_ratio=0.5,
        z_offset=0.02,
        timestep=0.002,
        duration_s=8.0,
        added_mass_enabled=True,
        mode="submerged_volume",
    )
    assert ma_part == pytest.approx(0.5 * ma_full, rel=1e-12)
    t_hand_part = 2.0 * math.pi * math.sqrt((m0 + ma_part) / k_heave)
    assert t_meas_part == pytest.approx(t_hand_part, rel=5e-3)
    assert t_meas_off < t_meas_part < t_meas_full
    # Amplitude stays bounded (no runaway energy injection during waterline crossings)
    assert max(abs(z - z_eq) for z in zs_part) < 0.025


def test_added_mass_timestep_halving_convergence():
    """DoD: halving the timestep converges both sphere motion and floating-box heave period to the hand calc."""
    g = load_body("earth").gravity.value
    rho_w = load_liquid("freshwater").density.value

    # Part A: Floating box heave period convergence across h = 0.008, 0.004, 0.002, 0.001
    lx, ly, lz = 0.4, 0.4, 0.2
    vol = lx * ly * lz
    m0 = 0.5 * rho_w * vol
    k_heave = rho_w * g * lx * ly
    box_geom = BuoyancyGeom(name="b", kind="box", size=(lx / 2, ly / 2, lz / 2))
    ma_full = geom_isotropic_ca(box_geom) * rho_w * vol
    t_exact = 2.0 * math.pi * math.sqrt((m0 + ma_full) / k_heave)

    timesteps = (0.008, 0.004, 0.002, 0.001)
    period_errors: list[float] = []
    for h in timesteps:
        _, _, t_meas, _, _ = _run_floating_box_heave(
            lx=lx,
            ly=ly,
            lz=lz,
            density_ratio=0.5,
            z_offset=0.02,
            timestep=h,
            duration_s=6.0,
            added_mass_enabled=True,
            mode="full_submergence",
        )
        period_errors.append(abs(t_meas - t_exact))

    # Monotonic convergence as timestep is halved
    assert period_errors[0] > period_errors[1] > period_errors[2] > period_errors[3]
    assert period_errors[-1] / t_exact < 1e-4

    # Part B: Submerged sphere with buoyancy + water drag + added mass: z(t=1.0 s) converges on timestep halving
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=100.0)
    proj = _single_primitive_project(
        planet="earth",
        primitive=_prim_sphere(0.10),
        density=0.5 * rho_w,
        z_pos=-50.0,
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)

    final_z: list[float] = []
    for h in (0.008, 0.004, 0.002, 0.001):
        model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
        model.opt.timestep = h
        data = mujoco.MjData(model)
        buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
        drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[water]))
        am_rt = AddedMassRuntime(model, compile_added_mass(tree, waters=[water], enabled=True))
        for _ in range(round(1.0 / h)):
            _step_fluid(model, data, buoy_rt, am_rt, drag_rt)
        final_z.append(float(data.qpos[2]))

    # Cauchy differences shrink by ~2x each time step is halved (1st-order Euler)
    diff_01 = abs(final_z[1] - final_z[0])
    diff_12 = abs(final_z[2] - final_z[1])
    diff_23 = abs(final_z[3] - final_z[2])
    assert diff_01 > diff_12 > diff_23
    assert diff_01 / diff_12 == pytest.approx(2.0, rel=0.05)
    assert diff_12 / diff_23 == pytest.approx(2.0, rel=0.05)
    assert diff_23 < 2e-3


# ---------------------------------------------------------------------------
# 4. Partial submergence & waterline entry/exit (FL-01 -> FL-03c handoff)
# ---------------------------------------------------------------------------


def test_added_mass_partial_submergence_waterline_crossing_and_dry_restore():
    """Verify smooth mass transitions during splashdown, partial submergence, and exit back to dry air."""
    rho_w = load_liquid("freshwater").density.value
    surface_z = -0.5
    water = _make_water(liquid_id="freshwater", surface_elevation=surface_z, depth=20.0)
    r = 0.15
    # Compile sphere resting on ground z=0 (bottom at -r, satisfies check_floating), then drop into water at surface_z=-0.5
    proj = _single_primitive_project(
        planet="earth",
        primitive=_prim_sphere(r),
        density=0.5 * rho_w,
        z_pos=r,  # touching z=0 ground plane, cleanly above water surface at z = -0.5
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)
    model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
    data = mujoco.MjData(model)

    bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, tree.bodies[0].id)
    dry_mass = float(model.body_mass[bid])
    buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
    drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[water]))
    am_rt = AddedMassRuntime(model, compile_added_mass(tree, waters=[water], enabled=True, mode="submerged_volume"))

    # Before hitting water: mass and gravcomp stay exact dry values
    am_rt.update(data)
    assert float(model.body_mass[bid]) == pytest.approx(dry_mass, rel=1e-15)
    assert float(model.body_gravcomp[bid]) == 0.0

    # Drop into water and bounce for 10 s: must stay finite, track submerged volume, and damp toward waterline
    saw_partial = False
    zs: list[float] = []
    for _ in range(5000):
        _step_fluid(model, data, buoy_rt, am_rt, drag_rt)
        assert np.isfinite(data.qpos).all() and np.isfinite(data.qvel).all()
        zs.append(float(data.qpos[2]))
        est = am_rt.last_estimates[tree.bodies[0].id]
        if 0.05 < est.submerged_fraction < 0.95:
            saw_partial = True
            expected_ma = 0.5 * rho_w * est.submerged_volume
            assert float(model.body_mass[bid]) == pytest.approx(dry_mass + expected_ma, rel=1e-12)

    assert saw_partial, "sphere should pass through partial submergence states"
    # Heave amplitude decays steadily and settles near equilibrium z = surface_z (half-submerged)
    early_amp = max(abs(z - surface_z) for z in zs[500:1000])
    late_amp = max(abs(z - surface_z) for z in zs[4500:5000])
    assert late_amp < 0.15 * early_amp
    assert abs(float(data.qpos[2]) - surface_z) < 0.05

    # Lift sphere back out of water: mass returns to exact dry mass and gravcomp returns to 0
    data.qpos[2] = surface_z + 1.0
    data.qvel[:] = 0.0
    am_rt.update(data)
    assert float(model.body_mass[bid]) == pytest.approx(dry_mass, rel=1e-15)
    assert float(model.body_gravcomp[bid]) == 0.0

    # Explicit restore() on submerged state also resets model fields cleanly
    data.qpos[2] = surface_z - 2.0
    am_rt.update(data)
    assert float(model.body_mass[bid]) > dry_mass
    am_rt.restore()
    assert float(model.body_mass[bid]) == pytest.approx(dry_mass, rel=1e-15)
    assert float(model.body_gravcomp[bid]) == 0.0


# ---------------------------------------------------------------------------
# 5. Articulated joint tree: body_subtreemass, body_invweight0, dof_invweight0,
#    exact hinged pendulum dynamics, and floor contact stability (FL-01 -> FL-03c)
# ---------------------------------------------------------------------------


def _hinged_arm_project(*, planet: str, density_hull: float, density_bob: float, z_pos: float) -> Project:
    """Two-body articulated project: box hull at x=0 + hinged sphere bob at x=0.5 (snap points meet at x=0.25)."""
    hull_part = {
        "id": "hull_p",
        "name": "hull_p",
        "parameters": [],
        "snap_points": [_snap("s_out", (0.25, 0.0, 0.0))],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "hull_box",
                    "operation": "add",
                    "primitive": _prim_box(0.4, 0.4, 0.2),
                    "position": _pos(0.0, 0.0, 0.0),
                }
            ],
        },
    }
    bob_part = {
        "id": "bob_p",
        "name": "bob_p",
        "parameters": [],
        "snap_points": [_snap("s_in", (-0.25, 0.0, 0.0))],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "bob_sph",
                    "operation": "add",
                    "primitive": _prim_sphere(0.1),
                    "position": _pos(0.0, 0.0, 0.0),
                }
            ],
        },
    }
    mat_hull = {
        "id": "mat_hull",
        "name": "Hull material",
        "density": _q(density_hull, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    mat_bob = {
        "id": "mat_bob",
        "name": "Bob material",
        "density": _q(density_bob, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    hull_inst = {
        "id": "hull",
        "part": "hull_p",
        "material": "mat_hull",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.0, "y": 0.0, "z": z_pos},
            "orientation": IDENT,
        },
    }
    bob_inst = {
        "id": "bob",
        "part": "bob_p",
        "material": "mat_bob",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.5, "y": 0.0, "z": z_pos},
            "orientation": IDENT,
        },
    }
    joint = {
        "id": "j_arm",
        "kind": "hinge",
        "a": {"instance": "hull", "snap_point": "s_out"},
        "b": {"instance": "bob", "snap_point": "s_in"},
        "axis": {"x": 0.0, "y": 1.0, "z": 0.0, "badge": "declared", "source": SRC},
    }
    return Project.model_validate(
        {
            "design": {
                "materials": [mat_hull, mat_bob],
                "parts": [hull_part, bob_part],
                "instances": [hull_inst, bob_inst],
                "joints": [joint],
            },
            "world": {"planet": planet},
        }
    )


def test_added_mass_joint_tree_updates_subtreemass_invweight0_and_preserves_state():
    """DoD (FL-01 handoff): joint tree updates `body_subtreemass` and `body_invweight0` without disturbing `qpos`/`qvel`."""
    rho_w = load_liquid("freshwater").density.value
    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=20.0)

    proj = _hinged_arm_project(planet="earth", density_hull=1.5 * rho_w, density_bob=2.0 * rho_w, z_pos=-5.0)
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)
    model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
    data = mujoco.MjData(model)

    root_body = tree.root
    child_body = next(b for b in tree.bodies if b.id != root_body.id)
    root_bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, root_body.id)
    child_bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, child_body.id)
    m0_root = float(model.body_mass[root_bid])
    m0_child = float(model.body_mass[child_bid])
    invw_before = model.body_invweight0.copy()

    # Give non-zero pose and velocity before calling update() to ensure mj_setConst uses scratch data
    data.qpos[2] = -5.0
    data.qpos[7] = 0.25
    data.qvel[2] = -0.3
    data.qvel[6] = 0.4
    qpos_saved = data.qpos.copy()
    qvel_saved = data.qvel.copy()

    am_cfg = compile_added_mass(tree, waters=[water], enabled=True)
    am_rt = AddedMassRuntime(model, am_cfg)
    am_rt.update(data)

    # Live state untouched
    assert np.array_equal(data.qpos, qpos_saved)
    assert np.array_equal(data.qvel, qvel_saved)

    ma_root = am_rt.last_estimates[root_body.id].scalar_mass
    ma_child = am_rt.last_estimates[child_body.id].scalar_mass
    assert ma_root > 0.0 and ma_child > 0.0

    # body_subtreemass updated consistently across parent + child
    assert float(model.body_subtreemass[child_bid]) == pytest.approx(m0_child + ma_child, rel=1e-12)
    assert float(model.body_subtreemass[root_bid]) == pytest.approx(m0_root + ma_root + m0_child + ma_child, rel=1e-12)
    # body_invweight0 decreased because effective inertia increased
    assert float(model.body_invweight0[root_bid, 0]) < float(invw_before[root_bid, 0])
    assert float(model.body_invweight0[child_bid, 0]) < float(invw_before[child_bid, 0])

    # True gravitational weights of both bodies preserved identically
    assert float(model.body_mass[root_bid]) * (1.0 - float(model.body_gravcomp[root_bid])) == pytest.approx(
        m0_root, rel=1e-14
    )
    assert float(model.body_mass[child_bid]) * (1.0 - float(model.body_gravcomp[child_bid])) == pytest.approx(
        m0_child, rel=1e-14
    )


def test_added_mass_hinged_underwater_pendulum_matches_exact_angular_acceleration():
    """Verify exact angular acceleration of a submerged hinged sphere pendulum with added mass."""
    g = load_body("earth").gravity.value
    rho_w = load_liquid("freshwater").density.value
    rho_b = 2.5 * rho_w
    r = 0.10
    arm_len = 0.80
    vol = (4.0 / 3.0) * math.pi * r**3
    m0 = rho_b * vol
    m_a = 0.5 * rho_w * vol
    i_sphere = 0.4 * m0 * r**2

    # Direct MuJoCo hinged-pendulum model (fixed hinge at world origin, sphere at +X = arm_len)
    xml = (
        f'<mujoco><option timestep="0.002" integrator="Euler" gravity="0 0 -{g}"/>'
        f'<worldbody><body name="pendulum" pos="0 0 -5">'
        f'<joint name="hinge" type="hinge" axis="0 1 0"/>'
        f'<geom type="sphere" pos="{arm_len} 0 0" size="{r}" density="{rho_b}"/>'
        f"</body></worldbody></mujoco>"
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    water = _make_water(liquid_id="freshwater", surface_elevation=0.0, depth=20.0)
    bg = BuoyancyGeom(name="bob", kind="sphere", size=(r,), pos=(arm_len, 0.0, 0.0))
    am_geom = AddedMassGeom(bg, vol, (0.5, 0.5, 0.5), 0.5)

    am_cfg = AddedMass(bodies=(BodyAddedMass("pendulum", (am_geom,)),), waters=(water,), enabled=True)
    buoy_cfg = Buoyancy(bodies=(BodyBuoyancy("pendulum", (bg,)),), waters=(water,), gravity=g, planet="earth")

    am_rt = AddedMassRuntime(model, am_cfg)
    buoy_rt = BuoyancyRuntime(model, buoy_cfg)

    _step_fluid(model, data, buoy_rt, am_rt)

    # Torque about +Y hinge: gravity at +X gives +m0*g*L, buoyancy at +X gives -rho_w*V*g*L
    # Effective rotational inertia about hinge: I_sphere + (m0 + m_a) * L^2
    alpha_expected = (m0 - rho_w * vol) * g * arm_len / (i_sphere + (m0 + m_a) * arm_len**2)
    assert float(data.qacc[0]) == pytest.approx(alpha_expected, rel=1e-6)
    assert float(model.dof_invweight0[0]) == pytest.approx(1.0 / (i_sphere + (m0 + m_a) * arm_len**2), rel=1e-6)


def test_added_mass_joint_tree_with_floor_contact_and_water_remains_stable():
    """Verify articulated body sinking onto the floor plane with water buoyancy, drag, and added mass stays stable."""
    rho_w = load_liquid("freshwater").density.value
    # Floor in to_mjcf is at z = 0; compile resting on floor at z=0.1, then raise to z=0.6 inside water [0, 2]
    water = _make_water(liquid_id="freshwater", surface_elevation=2.0, depth=2.0)
    proj = _hinged_arm_project(planet="earth", density_hull=1.8 * rho_w, density_bob=2.2 * rho_w, z_pos=0.1)
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)
    model = mujoco.MjModel.from_xml_string(xml)  # contacts ENABLED
    data = mujoco.MjData(model)
    data.qpos[2] = 0.6  # release 0.5 m above the floor inside water

    buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[water]))
    drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[water]))
    am_rt = AddedMassRuntime(model, compile_added_mass(tree, waters=[water], enabled=True, mode="submerged_volume"))

    for _ in range(600):
        _step_fluid(model, data, buoy_rt, am_rt, drag_rt)
        assert np.isfinite(data.qpos).all() and np.isfinite(data.qvel).all()

    # Settled cleanly on the floor z >= 0 (hull half-height is 0.1 m)
    assert float(data.qpos[2]) > 0.05
    assert float(data.qpos[2]) < 0.35


# ---------------------------------------------------------------------------
# 6. Determinism & WaterBody duck-typed compilation
# ---------------------------------------------------------------------------


def test_added_mass_repeated_runs_produce_identical_trajectory_hash():
    """Repeated runs with identical inputs produce bit-for-bit identical trajectory hashes."""
    rho_w = load_liquid("seawater").density.value
    wb = SimpleNamespace(
        id="sea",
        liquid_id="seawater",
        placement=SimpleNamespace(x=0.0, y=0.0, yaw=0.0),
        length=SimpleNamespace(value=30.0),
        width=SimpleNamespace(value=30.0),
        surface_elevation=SimpleNamespace(value=0.0),
        depth=SimpleNamespace(value=40.0),
    )
    proj = _single_primitive_project(
        planet="earth",
        primitive=_prim_box(0.4, 0.3, 0.2),
        density=0.55 * rho_w,
        z_pos=0.02,
    )
    tree = build_body_tree(proj)
    xml = to_mjcf(tree)

    hashes: list[str] = []
    for _ in range(3):
        model = _disable_contacts(mujoco.MjModel.from_xml_string(xml))
        data = mujoco.MjData(model)
        buoy_rt = BuoyancyRuntime(model, compile_buoyancy(tree, waters=[wb]))
        drag_rt = WaterDragRuntime(model, compile_water_drag(tree, waters=[wb]))
        am_rt = AddedMassRuntime(model, compile_added_mass(tree, waters=[wb], enabled=True, mode="submerged_volume"))
        h = hashlib.sha256()
        for step in range(300):
            _step_fluid(model, data, buoy_rt, am_rt, drag_rt)
            if step % 10 == 0:
                h.update(data.qpos.tobytes())
                h.update(data.qvel.tobytes())
        hashes.append(h.hexdigest())

    assert len(set(hashes)) == 1
