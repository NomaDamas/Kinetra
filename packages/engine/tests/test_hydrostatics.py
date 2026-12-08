"""FL-03d: pre-run hydrostatic floatation & initial stability checks (`-k float_statics`).

Verifies every DoD item of issue #295 against closed-form hand calculations and FL-03a buoyancy wrenches:
1. Three required textbook hand-calculation cross-checks:
   - Floating stable box (뜨는 상자): draft, freeboard, reserve buoyancy, KB, KG, BM, GM > 0, no warning.
   - Sinking box (가라앉는 상자): mean density > liquid density, floats=False, "가라앉음" L0 warning.
   - High-CoG box (무게중심이 높은 상자): floats=True, GM = KB + BM - KG < 0, "뒤집힐 수 있음" L0 warning
     (both tall narrow homogeneous prism and composite hull + high top payload `BodyTree`).
2. Honest L0 labeling: every check result and warning is tagged `grade == "L0"`, `is_verdict is False`,
   explicitly states it is an analytic L0 check and NOT a simulation verdict, and records assumptions &
   out-of-scope phenomena.
3. Additional exact analytic checks: sphere neutral stability (KB + BM = R => GM = 0 at all density ratios),
   vertical & horizontal cylinders, catamaran twin-hull Steiner parallel-axis stability, yaw invariance of
   principal `gm_min`/`gm_max`, planet-gravity invariance across Earth/Mars/Moon, freshwater vs seawater,
   shallow-water grounding, neutral buoyancy zero-freeboard, horizontal CoG/CoB trim offset, and
   consistency with FL-03a `buoyancy_wrench` (equilibrium force balance and small-angle restoring torque
   `tau_x ~= -m * g * GM_roll * delta_theta`).
"""

from __future__ import annotations

import math
from types import SimpleNamespace

import numpy as np
import pytest

from kinetra_core import BODY_IDS, Project, load_body, load_liquid
from kinetra_engine.compiler import build_body_tree
from kinetra_engine.fluid.buoyancy import BuoyancyGeom, WaterColumn, buoyancy_wrench
from kinetra_engine.fluid.hydrostatics import (
    HYDROSTATICS_GRADE,
    HYDROSTATICS_GRADE_LABEL,
    HYDROSTATICS_LABEL,
    HYDROSTATICS_OUT_OF_SCOPE,
    WARNING_CAPSIZE,
    WARNING_GROUNDING,
    WARNING_NEUTRAL_STABILITY,
    WARNING_SINKS,
    WARNING_TRIM_OFFSET,
    WARNING_ZERO_FREEBOARD,
    HydrostaticsError,
    check_hydrostatics,
    hydrostatics,
)

SRC = {"ref": "FL-03d test fixture: value chosen by the test", "locator": "test_hydrostatics.py"}


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _box_project(
    *,
    lx: float,
    ly: float,
    lz: float,
    density: float,
    planet: str = "earth",
    z_pos: float = 0.0,
) -> Project:
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "hull",
                "operation": "add",
                "primitive": {"kind": "box", "size_x": _ax(lx), "size_y": _ax(ly), "size_z": _ax(lz)},
                "position": _pos(),
            }
        ],
    }
    material = {
        "id": "mat",
        "name": "Hydrostatics test solid",
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "box-part", "name": "box-part", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "vessel",
        "part": "box-part",
        "material": "mat",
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


def _hull_with_top_payload_project(
    *,
    hull_dims: tuple[float, float, float],
    hull_density: float,
    payload_dims: tuple[float, float, float],
    payload_density: float,
    payload_z: float,
    payload_x: float = 0.0,
    payload_y: float = 0.0,
    planet: str = "earth",
) -> Project:
    """Two-part welded assembly: rectangular hull centred at z = hull_lz/2 plus a box payload at `payload_z`."""
    hlx, hly, hlz = hull_dims

    def _box_part(pid: str, dims: tuple[float, float, float], snap_pos: tuple[float, float, float]) -> dict:
        return {
            "id": pid,
            "name": pid,
            "parameters": [],
            "snap_points": [
                {
                    "id": "mount",
                    "kind": "plug",
                    "accepts": ["plug"],
                    "badge": "declared",
                    "source": SRC,
                    "position": _pos(*snap_pos),
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                }
            ],
            "shape": {
                "badge": "declared",
                "source": SRC,
                "components": [
                    {
                        "id": "solid",
                        "operation": "add",
                        "primitive": {
                            "kind": "box",
                            "size_x": _ax(dims[0]),
                            "size_y": _ax(dims[1]),
                            "size_z": _ax(dims[2]),
                        },
                        "position": _pos(),
                    }
                ],
            },
        }

    hull_z = 0.5 * hlz
    hull_part = _box_part("hull-part", hull_dims, (payload_x, payload_y, payload_z - hull_z))
    payload_part = _box_part("payload-part", payload_dims, (0.0, 0.0, 0.0))

    materials = [
        {
            "id": "hull-mat",
            "name": "Hull material",
            "density": _q(hull_density, "kg/m^3"),
            "yield_strength": _q(1.0e7, "Pa"),
            "elastic_modulus": _q(1.0e9, "Pa"),
            "friction": _q(0.5, "1"),
        },
        {
            "id": "payload-mat",
            "name": "Payload material",
            "density": _q(payload_density, "kg/m^3"),
            "yield_strength": _q(1.0e7, "Pa"),
            "elastic_modulus": _q(1.0e9, "Pa"),
            "friction": _q(0.5, "1"),
        },
    ]
    instances = [
        {
            "id": "hull",
            "part": "hull-part",
            "material": "hull-mat",
            "pose": {
                "badge": "declared",
                "source": SRC,
                "position": {"x": 0.0, "y": 0.0, "z": hull_z},
                "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            },
        },
        {
            "id": "payload",
            "part": "payload-part",
            "material": "payload-mat",
            "pose": {
                "badge": "declared",
                "source": SRC,
                "position": {"x": payload_x, "y": payload_y, "z": payload_z},
                "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            },
        },
    ]
    joints = [
        {
            "id": "weld-payload",
            "kind": "fixed",
            "a": {"instance": "hull", "snap_point": "mount"},
            "b": {"instance": "payload", "snap_point": "mount"},
        }
    ]
    return Project.model_validate(
        {
            "design": {"materials": materials, "parts": [hull_part, payload_part], "instances": instances, "joints": joints},
            "world": {"planet": planet},
        }
    )


def _rot_z(yaw: float) -> np.ndarray:
    c, s = math.cos(yaw), math.sin(yaw)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _rot_x(roll: float) -> np.ndarray:
    c, s = math.cos(roll), math.sin(roll)
    return np.array([[1.0, 0.0, 0.0], [0.0, c, -s], [0.0, s, c]], dtype=np.float64)


# ---------------------------------------------------------------------------
# 1. Hand calculation 1: Floating stable box (뜨는 상자)
# ---------------------------------------------------------------------------


def test_float_statics_hand_calc_1_floating_stable_box():
    """Hand calculation 1 (DoD): 2.0 x 1.0 x 0.4 m box at density 0.5 * rho_freshwater.

    Textbook closed form:
      V = 0.8 m^3, T = 0.5 * 0.4 = 0.2 m, freeboard = 0.2 m, reserve buoyancy = 0.4 m^3 (50%),
      KG = 0.2 m, KB = T/2 = 0.1 m,
      I_xx = L * B^3 / 12 = 1/6 m^4, I_yy = B * L^3 / 12 = 2/3 m^4, V_sub = 0.4 m^3,
      BM_roll = B^2 / (12 T) = 5/12 m, BM_pitch = L^2 / (12 T) = 5/3 m,
      GM_roll = KB + BM_roll - KG = 0.1 + 5/12 - 0.2 = 19/60 m > 0,
      GM_pitch = KB + BM_pitch - KG = 0.1 + 5/3 - 0.2 = 47/30 m > 0.
    """
    rho_w = load_liquid("freshwater").density.value
    lx, ly, lz = 2.0, 1.0, 0.4
    ratio = 0.5
    tree = build_body_tree(_box_project(lx=lx, ly=ly, lz=lz, density=ratio * rho_w, z_pos=0.2))

    res = hydrostatics(tree, liquid_id="freshwater")

    expected_vol = lx * ly * lz
    expected_draft = ratio * lz
    expected_freeboard = lz - expected_draft
    expected_kb = 0.5 * expected_draft
    expected_kg = 0.5 * lz
    expected_bm_roll = (ly**2) / (12.0 * expected_draft)
    expected_bm_pitch = (lx**2) / (12.0 * expected_draft)
    expected_gm_roll = expected_kb + expected_bm_roll - expected_kg
    expected_gm_pitch = expected_kb + expected_bm_pitch - expected_kg

    assert res.floats is True
    assert res.initially_stable is True
    assert res.status == "floats_stable"
    assert res.liquid_id == "freshwater"
    assert res.liquid_density == pytest.approx(rho_w, rel=1e-12)
    assert res.total_volume == pytest.approx(expected_vol, rel=1e-12)
    assert res.mean_density == pytest.approx(ratio * rho_w, rel=1e-12)
    assert res.density_ratio == pytest.approx(ratio, rel=1e-12)
    assert res.equilibrium_draft == pytest.approx(expected_draft, abs=1e-12)
    assert res.freeboard == pytest.approx(expected_freeboard, abs=1e-12)
    assert res.reserve_buoyancy_volume == pytest.approx((1.0 - ratio) * expected_vol, rel=1e-12)
    assert res.reserve_buoyancy_ratio == pytest.approx(1.0 - ratio, rel=1e-12)
    assert res.kg == pytest.approx(expected_kg, abs=1e-12)
    assert res.kb == pytest.approx(expected_kb, abs=1e-12)
    assert res.waterplane is not None
    assert res.waterplane.area == pytest.approx(lx * ly, rel=1e-12)
    assert res.waterplane.ixx == pytest.approx(lx * (ly**3) / 12.0, rel=1e-12)
    assert res.waterplane.iyy == pytest.approx(ly * (lx**3) / 12.0, rel=1e-12)
    assert res.bm_roll == pytest.approx(expected_bm_roll, rel=1e-12)
    assert res.bm_pitch == pytest.approx(expected_bm_pitch, rel=1e-12)
    assert res.gm_roll == pytest.approx(expected_gm_roll, rel=1e-12)
    assert res.gm_pitch == pytest.approx(expected_gm_pitch, rel=1e-12)
    assert res.gm_min == pytest.approx(expected_gm_roll, rel=1e-12)
    assert res.gm_max == pytest.approx(expected_gm_pitch, rel=1e-12)
    assert res.warnings == ()
    assert not res.has_sinking_warning
    assert not res.has_capsize_warning


# ---------------------------------------------------------------------------
# 2. Hand calculation 2: Sinking box (가라앉는 상자)
# ---------------------------------------------------------------------------


def test_float_statics_hand_calc_2_sinking_box():
    """Hand calculation 2 (DoD): 1.0 x 1.0 x 0.5 m box at density 1.5 * rho_freshwater sinks.

    Verifies mean density > liquid density, floats=False, no draft/freeboard, negative reserve ratio,
    and "가라앉음" L0 warning (explicitly not a verdict).
    """
    rho_w = load_liquid("freshwater").density.value
    lx, ly, lz = 1.0, 1.0, 0.5
    ratio = 1.5
    tree = build_body_tree(_box_project(lx=lx, ly=ly, lz=lz, density=ratio * rho_w, z_pos=0.25))

    res = hydrostatics(tree, liquid_id="freshwater")

    assert res.floats is False
    assert res.initially_stable is False
    assert res.status == "sinks"
    assert res.mean_density == pytest.approx(ratio * rho_w, rel=1e-12)
    assert res.density_ratio == pytest.approx(ratio, rel=1e-12)
    assert res.equilibrium_draft is None
    assert res.freeboard is None
    assert res.waterline_z is None
    assert res.equilibrium_heave_offset is None
    assert res.reserve_buoyancy_volume == 0.0
    assert res.reserve_buoyancy_ratio == pytest.approx(1.0 - ratio, rel=1e-12)
    assert res.waterplane is None
    assert res.bm_min == 0.0 and res.bm_max == 0.0
    assert res.kb == pytest.approx(0.5 * lz, abs=1e-12)
    assert res.kg == pytest.approx(0.5 * lz, abs=1e-12)
    assert res.gm_min == pytest.approx(0.0, abs=1e-12)

    assert res.has_sinking_warning is True
    assert res.has_capsize_warning is False
    assert len(res.warnings) == 1
    w = res.warnings[0]
    assert w.code == "sinks"
    assert w.headline == WARNING_SINKS == "가라앉음"
    assert WARNING_SINKS in w.message
    assert w.grade == HYDROSTATICS_GRADE == "L0"
    assert w.is_verdict is False
    assert "판정이 아닙니다" in w.grade_label


# ---------------------------------------------------------------------------
# 3. Hand calculation 3: High-CoG unstable box (무게중심이 높은 상자)
# ---------------------------------------------------------------------------


def test_float_statics_hand_calc_3a_tall_narrow_box_capsize_warning():
    """Hand calculation 3a (DoD): tall narrow homogeneous box 1.0 x 0.3 x 1.0 m at 0.5 * rho_freshwater.

    Textbook closed form:
      T = 0.5 m, KB = 0.25 m, KG = 0.50 m,
      BM_roll = B^2 / (12 T) = 0.09 / 6.0 = 0.015 m,
      GM_roll = 0.25 + 0.015 - 0.50 = -0.235 m < 0 (unstable -> "뒤집힐 수 있음").
    """
    rho_w = load_liquid("freshwater").density.value
    lx, ly, lz = 1.0, 0.3, 1.0
    ratio = 0.5
    tree = build_body_tree(_box_project(lx=lx, ly=ly, lz=lz, density=ratio * rho_w, z_pos=0.5))

    res = hydrostatics(tree, liquid_id="freshwater")

    expected_draft = 0.5
    expected_kb = 0.25
    expected_kg = 0.50
    expected_bm_roll = (ly**2) / (12.0 * expected_draft)
    expected_bm_pitch = (lx**2) / (12.0 * expected_draft)
    expected_gm_roll = expected_kb + expected_bm_roll - expected_kg
    expected_gm_pitch = expected_kb + expected_bm_pitch - expected_kg

    assert res.floats is True
    assert res.initially_stable is False
    assert res.status == "floats_unstable"
    assert res.equilibrium_draft == pytest.approx(expected_draft, abs=1e-12)
    assert res.freeboard == pytest.approx(0.5, abs=1e-12)
    assert res.kb == pytest.approx(expected_kb, abs=1e-12)
    assert res.kg == pytest.approx(expected_kg, abs=1e-12)
    assert res.bm_roll == pytest.approx(expected_bm_roll, rel=1e-12)
    assert res.bm_pitch == pytest.approx(expected_bm_pitch, rel=1e-12)
    assert res.gm_roll == pytest.approx(expected_gm_roll, abs=1e-12)
    assert res.gm_pitch == pytest.approx(expected_gm_pitch, abs=1e-12)
    assert res.gm_min == pytest.approx(-0.235, abs=1e-12)
    assert res.gm_min < 0.0

    assert res.has_sinking_warning is False
    assert res.has_capsize_warning is True
    capsize_warnings = [w for w in res.warnings if w.code == "capsize_risk"]
    assert len(capsize_warnings) == 1
    cw = capsize_warnings[0]
    assert cw.headline == WARNING_CAPSIZE == "뒤집힐 수 있음"
    assert WARNING_CAPSIZE in cw.message
    assert cw.grade == "L0"
    assert cw.is_verdict is False


def test_float_statics_hand_calc_3b_composite_box_with_high_payload_vs_low_ballast():
    """Hand calculation 3b (DoD): wide stable hull (2.0 x 1.0 x 0.4 m) carrying a heavy top box at z = 2.0 m.

    Hull volume V1 = 0.8 m^3, rho1 = 0.3 * rho_w => m1 = 0.24 * rho_w, CoG z1 = 0.2 m.
    Payload volume V2 = 0.008 m^3 (0.2 m cube), rho2 = 20 * rho_w => m2 = 0.16 * rho_w, CoG z2 = 2.0 m.
    Total m = 0.40 * rho_w => V_sub = 0.40 m^3 => draft T = 0.40 / (2.0 * 1.0) = 0.20 m (payload stays dry).
    KB = 0.10 m, BM_roll = 1.0^2 / (12 * 0.20) = 5/12 m => KM_roll = 0.10 + 5/12 = 31/60 m ~= 0.51667 m.
    KG = (0.24 * 0.2 + 0.16 * 2.0) / 0.40 = 0.92 m.
    GM_roll = 31/60 - 0.92 = -0.403333... m < 0 => "뒤집힐 수 있음".
    Lowering the same payload onto the deck at z = 0.50 m moves KG to 0.32 m => GM_roll = +0.19667 m > 0 (stable).
    """
    rho_w = load_liquid("freshwater").density.value
    high_proj = _hull_with_top_payload_project(
        hull_dims=(2.0, 1.0, 0.4),
        hull_density=0.3 * rho_w,
        payload_dims=(0.2, 0.2, 0.2),
        payload_density=20.0 * rho_w,
        payload_z=2.0,
    )
    high_res = hydrostatics(build_body_tree(high_proj), liquid_id="freshwater")

    expected_draft = 0.20
    expected_kb = 0.10
    expected_bm_roll = 1.0 / (12.0 * 0.20)
    expected_kg_high = (0.24 * 0.2 + 0.16 * 2.0) / 0.40
    expected_gm_high = expected_kb + expected_bm_roll - expected_kg_high

    assert high_res.floats is True
    assert high_res.initially_stable is False
    assert high_res.status == "floats_unstable"
    assert high_res.equilibrium_draft == pytest.approx(expected_draft, abs=1e-12)
    assert high_res.kb == pytest.approx(expected_kb, abs=1e-12)
    assert high_res.kg == pytest.approx(expected_kg_high, abs=1e-12)
    assert high_res.bm_roll == pytest.approx(expected_bm_roll, rel=1e-12)
    assert high_res.gm_roll == pytest.approx(expected_gm_high, abs=1e-12)
    assert high_res.has_capsize_warning is True

    # Lowering the same heavy payload to z = 0.50 m restores positive GM
    low_proj = _hull_with_top_payload_project(
        hull_dims=(2.0, 1.0, 0.4),
        hull_density=0.3 * rho_w,
        payload_dims=(0.2, 0.2, 0.2),
        payload_density=20.0 * rho_w,
        payload_z=0.50,
    )
    low_res = hydrostatics(build_body_tree(low_proj), liquid_id="freshwater")
    expected_kg_low = (0.24 * 0.2 + 0.16 * 0.50) / 0.40
    expected_gm_low = expected_kb + expected_bm_roll - expected_kg_low
    assert low_res.floats is True
    assert low_res.initially_stable is True
    assert low_res.status == "floats_stable"
    assert low_res.kg == pytest.approx(expected_kg_low, abs=1e-12)
    assert low_res.gm_roll == pytest.approx(expected_gm_low, abs=1e-12)
    assert low_res.gm_roll > 0.0
    assert low_res.warnings == ()


# ---------------------------------------------------------------------------
# 4. Honest L0 labels and non-verdict guarantees (V1)
# ---------------------------------------------------------------------------


def test_float_statics_honest_l0_labels_never_claim_verdict():
    """DoD: warnings and results are always marked as L0 analytic calculations and never called a verdict."""
    rho_w = load_liquid("freshwater").density.value
    for ratio in (0.4, 1.4):
        res = hydrostatics(build_body_tree(_box_project(lx=1.0, ly=0.3, lz=1.0, density=ratio * rho_w)), liquid_id="freshwater")
        assert res.grade == "L0"
        assert res.is_verdict is False
        assert res.grade_label == HYDROSTATICS_GRADE_LABEL
        assert "L0" in res.grade_label and "판정이 아닙니다" in res.grade_label
        assert res.model_label == HYDROSTATICS_LABEL
        assert "L0" in res.model_label and "판정 아님" in res.model_label
        assert any("판정이 아닙니다" in a for a in res.assumptions)
        assert set(res.out_of_scope) == set(HYDROSTATICS_OUT_OF_SCOPE)
        assert {"파도 하중", "조파 저항", "양력(수중익)", "슬로싱", "공동", "표면장력"} <= set(res.out_of_scope)
        assert len(res.warnings) >= 1
        for w in res.warnings:
            assert w.grade == "L0"
            assert w.is_verdict is False
            assert "판정이 아닙니다" in w.grade_label
            assert "L0" in w.message


# ---------------------------------------------------------------------------
# 5. Analytic geometry checks: sphere, cylinders, twin-hull catamaran, yaw
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("density_ratio", [0.2, 0.5, 0.8])
def test_float_statics_homogeneous_sphere_has_exact_zero_gm(density_ratio: float):
    """For a homogeneous sphere of radius R at ANY density ratio in (0, 1), KB + BM = R = KG identically."""
    rho_w = load_liquid("freshwater").density.value
    r = 0.6
    vol = (4.0 / 3.0) * math.pi * (r**3)
    mass = density_ratio * rho_w * vol
    geom = BuoyancyGeom("ball", "sphere", (r,), pos=(0.0, 0.0, r))

    res = check_hydrostatics([geom], mass=mass, center_of_mass=(0.0, 0.0, r), liquid_density=rho_w, liquid_id="freshwater")

    assert res.floats is True
    assert res.equilibrium_draft is not None
    # Verify spherical cap volume matches target: V_cap(T) = pi * T^2 * (3R - T) / 3 = density_ratio * V
    t = res.equilibrium_draft
    v_cap = math.pi * t * t * (3.0 * r - t) / 3.0
    assert v_cap == pytest.approx(density_ratio * vol, rel=1e-11)
    assert res.kb + res.bm_min == pytest.approx(r, abs=1e-10)
    assert res.kg == pytest.approx(r, abs=1e-12)
    assert res.gm_min == pytest.approx(0.0, abs=1e-10)
    assert res.gm_max == pytest.approx(0.0, abs=1e-10)
    assert res.status == "floats_neutral"
    assert any(w.code == "neutral_stability" and w.headline == WARNING_NEUTRAL_STABILITY for w in res.warnings)


def test_float_statics_vertical_and_horizontal_cylinders_match_closed_form():
    """Vertical cylinder: BM = R^2 / (4 T). Half-submerged horizontal cylinder: GM_roll = 0, GM_pitch > 0."""
    rho_w = load_liquid("freshwater").density.value
    r, hl = 0.4, 0.5  # radius 0.4 m, height/length 1.0 m
    vol = math.pi * r * r * (2.0 * hl)

    # Vertical cylinder at density ratio 0.6: T = 0.6 m, KB = 0.3 m, KG = 0.5 m, BM = 0.16 / 2.4 = 1/15 m
    ratio = 0.6
    v_geom = BuoyancyGeom("vcyl", "cylinder", (r, hl), pos=(0.0, 0.0, hl))
    v_res = check_hydrostatics(
        [v_geom], mass=ratio * rho_w * vol, center_of_mass=(0.0, 0.0, hl), liquid_density=rho_w, liquid_id="freshwater"
    )
    expected_t = ratio * 2.0 * hl
    expected_bm = (r * r) / (4.0 * expected_t)
    assert v_res.equilibrium_draft == pytest.approx(expected_t, abs=1e-11)
    assert v_res.bm_roll == pytest.approx(expected_bm, rel=1e-11)
    assert v_res.bm_pitch == pytest.approx(expected_bm, rel=1e-11)
    assert v_res.gm_min == pytest.approx(0.5 * expected_t + expected_bm - hl, abs=1e-11)
    assert v_res.gm_min < 0.0
    assert v_res.has_capsize_warning

    # Horizontal cylinder (axis along X: rotate local Z to world X via +90 deg about Y) at density ratio 0.5:
    # Half-submerged: T = R, KB = R - 4R/(3pi), BM_roll = 4R/(3pi) => GM_roll = 0;
    # I_yy = (2R) * L^3 / 12 => BM_pitch = L^2 / (3 pi R).
    q_y90 = (math.sqrt(0.5), 0.0, math.sqrt(0.5), 0.0)
    h_geom = BuoyancyGeom("hcyl", "cylinder", (r, hl), pos=(0.0, 0.0, r), quat=q_y90)
    h_res = check_hydrostatics(
        [h_geom], mass=0.5 * rho_w * vol, center_of_mass=(0.0, 0.0, r), liquid_density=rho_w, liquid_id="freshwater"
    )
    length = 2.0 * hl
    expected_kb_h = r - (4.0 * r) / (3.0 * math.pi)
    expected_bm_roll_h = (4.0 * r) / (3.0 * math.pi)
    expected_bm_pitch_h = (length * length) / (3.0 * math.pi * r)
    assert h_res.equilibrium_draft == pytest.approx(r, abs=1e-11)
    assert h_res.kb == pytest.approx(expected_kb_h, abs=1e-10)
    assert h_res.bm_roll == pytest.approx(expected_bm_roll_h, rel=1e-10)
    assert h_res.bm_pitch == pytest.approx(expected_bm_pitch_h, rel=1e-10)
    assert h_res.gm_roll == pytest.approx(0.0, abs=1e-10)
    assert h_res.gm_pitch == pytest.approx(expected_kb_h + expected_bm_pitch_h - r, abs=1e-10)
    assert h_res.gm_pitch > 0.0


def test_float_statics_catamaran_parallel_axis_theorem_stability():
    """Two narrow hulls spaced by s = 1.6 m gain massive roll BM via Steiner's theorem: I_xx = 2*(L b^3/12 + L b (s/2)^2)."""
    rho_w = load_liquid("seawater").density.value
    L, b, H = 2.0, 0.2, 0.5
    s = 1.6  # center-to-center beam spacing
    ratio = 0.5
    vol_total = 2.0 * L * b * H
    mass = ratio * rho_w * vol_total

    geoms = [
        BuoyancyGeom("port", "box", (0.5 * L, 0.5 * b, 0.5 * H), pos=(0.0, +0.5 * s, 0.5 * H)),
        BuoyancyGeom("stbd", "box", (0.5 * L, 0.5 * b, 0.5 * H), pos=(0.0, -0.5 * s, 0.5 * H)),
    ]
    res = check_hydrostatics(geoms, mass=mass, center_of_mass=(0.0, 0.0, 0.5 * H), liquid_density=rho_w, liquid_id="seawater")

    T = ratio * H
    v_sub = ratio * vol_total
    expected_ixx = 2.0 * (L * (b**3) / 12.0 + (L * b) * (0.5 * s) ** 2)
    expected_bm_roll = expected_ixx / v_sub
    expected_gm_roll = 0.5 * T + expected_bm_roll - 0.5 * H

    assert res.floats is True
    assert res.initially_stable is True
    assert res.equilibrium_draft == pytest.approx(T, abs=1e-12)
    assert res.waterplane is not None
    assert res.waterplane.ixx == pytest.approx(expected_ixx, rel=1e-12)
    assert res.bm_roll == pytest.approx(expected_bm_roll, rel=1e-12)
    assert res.gm_roll == pytest.approx(expected_gm_roll, rel=1e-12)
    assert res.gm_roll > 2.0  # narrow single hull (b=0.2, H=0.5) would capsize, twin hull is strongly stable


def test_float_statics_yaw_invariance_of_principal_gm():
    """Rotating a rectangular hull by arbitrary yaw preserves draft, KB, KG, and principal GM_min / GM_max."""
    rho_w = load_liquid("freshwater").density.value
    geom = BuoyancyGeom("hull", "box", (1.0, 0.4, 0.25))
    mass = 0.45 * rho_w * (2.0 * 0.8 * 0.5)

    r0 = check_hydrostatics([geom], mass=mass, center_of_mass=(0.0, 0.0, 0.0), liquid_density=rho_w, liquid_id="freshwater")
    r_yaw = check_hydrostatics(
        [geom],
        mass=mass,
        center_of_mass=(0.0, 0.0, 0.0),
        liquid_density=rho_w,
        liquid_id="freshwater",
        body_rot=_rot_z(0.73),
    )

    assert r_yaw.equilibrium_draft == pytest.approx(r0.equilibrium_draft, abs=1e-12)
    assert r_yaw.kb == pytest.approx(r0.kb, abs=1e-12)
    assert r_yaw.kg == pytest.approx(r0.kg, abs=1e-12)
    assert r_yaw.bm_min == pytest.approx(r0.bm_min, rel=1e-12)
    assert r_yaw.bm_max == pytest.approx(r0.bm_max, rel=1e-12)
    assert r_yaw.gm_min == pytest.approx(r0.gm_min, abs=1e-12)
    assert r_yaw.gm_max == pytest.approx(r0.gm_max, abs=1e-12)


# ---------------------------------------------------------------------------
# 6. Consistency with FL-03a buoyancy_wrench & planet/liquid behaviour
# ---------------------------------------------------------------------------


def test_float_statics_matches_fl03a_buoyancy_wrench_force_and_small_angle_restoring_torque():
    """Cross-check against FL-03a `buoyancy_wrench`:
    1. At `z_eq = body_z + equilibrium_heave_offset`, Archimedes force equals weight `m * g`.
    2. For a small roll `delta_theta = 0.01 rad`, restoring torque matches `-m * g * GM_roll * delta_theta`
       for both a stable box (GM > 0) and an unstable high-CoG box (GM < 0).
    """
    rho_w = load_liquid("seawater").density.value
    g = load_body("earth").gravity.value
    water = WaterColumn(
        id="ocean",
        liquid_id="seawater",
        density=rho_w,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=20.0,
        width=20.0,
        surface_elevation=1.25,
        depth=10.0,
    )
    delta_theta = 0.01  # rad

    for name, dims, ratio in [
        ("stable_box", (2.0, 1.2, 0.4), 0.5),
        ("unstable_box", (1.0, 0.3, 1.0), 0.5),
    ]:
        lx, ly, lz = dims
        geom = BuoyancyGeom(name, "box", (0.5 * lx, 0.5 * ly, 0.5 * lz))
        mass = ratio * rho_w * (lx * ly * lz)
        res = check_hydrostatics(
            [geom],
            mass=mass,
            center_of_mass=(0.0, 0.0, 0.0),
            liquid_density=rho_w,
            liquid_id="seawater",
            surface_elevation=water.surface_elevation,
            water_depth=water.depth,
        )
        assert res.equilibrium_heave_offset is not None
        eq_pos = (0.0, 0.0, res.equilibrium_heave_offset)

        # (1) Vertical force equilibrium F_b == m * g
        w_eq = buoyancy_wrench(water, [geom], gravity=g, body_pos=eq_pos, body_com=eq_pos)
        assert w_eq.force[2] == pytest.approx(mass * g, rel=1e-11), name
        assert w_eq.torque == pytest.approx((0.0, 0.0, 0.0), abs=1e-12), name

        # (2) Small-angle roll restoring torque tau_x ~= -m * g * GM_roll * delta_theta
        w_roll = buoyancy_wrench(water, [geom], gravity=g, body_pos=eq_pos, body_rot=_rot_x(delta_theta), body_com=eq_pos)
        expected_tau_x = -mass * g * res.gm_roll * delta_theta
        assert w_roll.torque[0] == pytest.approx(expected_tau_x, rel=2e-3), name
        if res.gm_roll > 0.0:
            assert w_roll.torque[0] < 0.0  # restores toward 0 roll
        else:
            assert w_roll.torque[0] > 0.0  # capsizing torque accelerates roll


def test_float_statics_planet_invariance_and_freshwater_vs_seawater():
    """Equilibrium draft and GM are invariant across Earth, Mars, Moon; seawater floats a density between fw and sw."""
    rho_fw = load_liquid("freshwater").density.value
    rho_sw = load_liquid("seawater").density.value
    mid_rho = 0.5 * (rho_fw + rho_sw)

    # Planet invariance
    results = [
        hydrostatics(build_body_tree(_box_project(lx=1.6, ly=0.8, lz=0.4, density=0.6 * rho_fw, planet=p)), liquid_id="freshwater")
        for p in BODY_IDS
    ]
    for r in results[1:]:
        assert r.equilibrium_draft == pytest.approx(results[0].equilibrium_draft, abs=1e-13)
        assert r.gm_min == pytest.approx(results[0].gm_min, abs=1e-13)
        assert r.status == results[0].status

    # Density strictly between freshwater and seawater: sinks in freshwater, floats in seawater
    mid_tree = build_body_tree(_box_project(lx=2.0, ly=1.0, lz=0.5, density=mid_rho))
    res_fw = hydrostatics(mid_tree, liquid_id="freshwater")
    res_sw = hydrostatics(mid_tree, liquid_id="seawater")
    assert res_fw.floats is False and res_fw.has_sinking_warning
    assert res_sw.floats is True and not res_sw.has_sinking_warning


# ---------------------------------------------------------------------------
# 7. Additional warnings & error handling
# ---------------------------------------------------------------------------


def test_float_statics_neutral_buoyancy_grounding_trim_offset_and_water_body_adapter():
    """Verify neutral buoyancy (zero freeboard), shallow-water grounding, horizontal CoG offset, and WaterBody adapter."""
    rho_sw = load_liquid("seawater").density.value

    # Neutral buoyancy: mean density == liquid density
    neutral_tree = build_body_tree(_box_project(lx=1.0, ly=1.0, lz=0.4, density=rho_sw))
    res_neutral = hydrostatics(neutral_tree, liquid_id="seawater")
    assert res_neutral.floats is True
    assert res_neutral.freeboard == pytest.approx(0.0, abs=1e-12)
    assert any(w.code == "zero_freeboard" and w.headline == WARNING_ZERO_FREEBOARD for w in res_neutral.warnings)

    # Shallow-water grounding via duck-typed FL-02b WaterBody
    wb_shallow = SimpleNamespace(
        id="shallows",
        liquid_id="seawater",
        placement=SimpleNamespace(x=0.0, y=0.0, yaw=0.0),
        length=SimpleNamespace(value=10.0),
        width=SimpleNamespace(value=10.0),
        surface_elevation=SimpleNamespace(value=0.0),
        depth=SimpleNamespace(value=0.15),
    )
    deep_draft_tree = build_body_tree(_box_project(lx=2.0, ly=1.0, lz=0.5, density=0.6 * rho_sw))
    res_ground = hydrostatics(deep_draft_tree, water=wb_shallow)
    assert res_ground.equilibrium_draft == pytest.approx(0.30, abs=1e-12)
    assert any(w.code == "grounding" and w.headline == WARNING_GROUNDING for w in res_ground.warnings)

    # Horizontal CoG offset -> trim warning
    asym_proj = _hull_with_top_payload_project(
        hull_dims=(2.0, 1.0, 0.4),
        hull_density=0.3 * rho_sw,
        payload_dims=(0.2, 0.2, 0.2),
        payload_density=5.0 * rho_sw,
        payload_z=0.5,
        payload_x=0.7,
    )
    res_trim = hydrostatics(build_body_tree(asym_proj), liquid_id="seawater")
    assert abs(res_trim.horizontal_cob_offset[0]) > 0.05
    assert any(w.code == "trim_offset" and w.headline == WARNING_TRIM_OFFSET for w in res_trim.warnings)


def test_float_statics_invalid_inputs_raise_hydrostatics_error():
    rho_w = load_liquid("freshwater").density.value
    geom = BuoyancyGeom("b", "box", (0.5, 0.5, 0.5))

    with pytest.raises(HydrostaticsError):
        check_hydrostatics([], mass=1.0, center_of_mass=(0.0, 0.0, 0.0), liquid_density=rho_w)
    with pytest.raises(HydrostaticsError):
        check_hydrostatics([geom], mass=0.0, center_of_mass=(0.0, 0.0, 0.0), liquid_density=rho_w)
    with pytest.raises(HydrostaticsError):
        check_hydrostatics([geom], mass=10.0, center_of_mass=(0.0, 0.0, 0.0), liquid_density=-1.0)
    with pytest.raises(HydrostaticsError):
        check_hydrostatics([geom], mass=10.0, center_of_mass=(0.0, 0.0, 0.0), liquid_density=rho_w, water_depth=0.0)

    tree = build_body_tree(_box_project(lx=1.0, ly=1.0, lz=0.5, density=0.5 * rho_w))
    with pytest.raises(HydrostaticsError):
        hydrostatics(tree)  # neither water, liquid_id, nor liquid_density supplied
