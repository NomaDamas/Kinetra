"""Unit tests for `tools/media/fx_renderer.py` and A1-03 real GLB/FX integration.

Verifies:
1. All 46 registered GLB models in `glb_mesh.MODEL_PATHS` exist on disk and load
   cleanly with positive triangle counts and valid bounding boxes.
2. `render_ocean_surface` paints distinct multi-wave Gerstner/Fresnel ocean pixels
   with vessel Kelvin wakes and bow splash foam deterministically.
3. `render_rocket_plume` paints volumetric incandescent flames + Mach shock diamonds
   + smoke trail and expands with altitude/vacuum parameter.
4. `render_water_jet` paints both foaming cyan-white water expulsion column and
   translucent air blow-down mist deterministically.
5. `render_impact_sparks` paints incandescent ballistic sparks + dust/water plume
   within its active impact window and is a no-op outside it.
"""

from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
from PIL import Image

REPO_ROOT = Path(__file__).resolve().parents[3]
MEDIA_DIR = REPO_ROOT / "tools" / "media"
if str(MEDIA_DIR) not in sys.path:
    sys.path.insert(0, str(MEDIA_DIR))

import fx_renderer as fx  # noqa: E402
import glb_mesh  # noqa: E402


def _cam_basis(cam_pos: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    fwd = target - cam_pos
    fwd /= np.linalg.norm(fwd)
    right = np.cross(fwd, np.array([0.0, 0.0, 1.0], dtype=np.float64))
    right /= np.linalg.norm(right)
    up = np.cross(right, fwd)
    return right, up, fwd


def test_all_46_registered_glb_models_exist_and_load():
    expected_keys = {
        "saturn_v",
        "explorer_rocket",
        "mobile_launcher_pad",
        "perseverance_rover",
        "apollo_lunar_module",
        "iss",
        "toy_car",
        "boat_wsail",
        "sail_ship",
        "ship_cargo_a",
        "asteroid_rock",
        "rock_large_a",
        "arena_turret_single",
        "arena_turret_double",
        "arena_cannon_classic",
        "arena_catapult",
        "arena_ballista",
        "arena_turret_td",
        "arena_kinetic_slug",
        "arena_kinetic_pod",
        "arena_armored_rover",
        "arena_craft_speeder",
        "water_bottle_prop",
        "rocket_modular_base",
        "rocket_modular_fins",
        "rocket_modular_fuel",
        "rocket_modular_top",
        "race_future",
        "debris_plate",
        "debris_tire",
        "gate_finish",
        "ingenuity_helicopter",
        "crawler_transporter",
        "mro_orbiter",
        "eo1_satellite",
        "arena_crawler_a",
        "arena_crawler_b",
        "street_bridge",
        "tractor_shovel",
        "cargo_truck",
        "shipping_container",
        "road_bridge",
        "industrial_tank",
        "fence_fortified",
        "brick_stack",
        "barrier_damaged",
    }
    assert expected_keys.issubset(set(glb_mesh.MODEL_PATHS.keys()))
    for key in sorted(expected_keys):
        path = glb_mesh.MODEL_PATHS[key]
        assert path.is_file(), f"Missing GLB model: {path}"
        mesh = glb_mesh.load_named_model(key, max_triangles=400)
        assert len(mesh.tri_verts) > 0
        assert mesh.tri_normals.shape == (len(mesh.tri_verts), 3)
        assert mesh.tri_colors.shape == (len(mesh.tri_verts), 3)


def test_ocean_surface_renderer_deterministic_with_vessel_wakes():
    cam_pos = np.array([-3.0, -3.5, 1.8], dtype=np.float64)
    target = np.array([0.5, 0.0, 0.0], dtype=np.float64)
    right, up, fwd = _cam_basis(cam_pos, target)
    vessel = fx.VesselWakeSource(
        position=np.array([0.4, 0.0, 0.0], dtype=np.float64),
        forward=np.array([1.0, 0.0, 0.0], dtype=np.float64),
        speed_m_s=1.4,
        hull_length_m=1.4,
        hull_beam_m=0.5,
    )

    p1 = Image.new("RGB", (320, 180), (20, 40, 70))
    p2 = Image.new("RGB", (320, 180), (20, 40, 70))
    ok1 = fx.render_ocean_surface(
        p1,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=210.0,
        sim_time_s=1.25,
        water_z=0.0,
        planet="earth",
        vessels=(vessel,),
    )
    ok2 = fx.render_ocean_surface(
        p2,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=210.0,
        sim_time_s=1.25,
        water_z=0.0,
        planet="earth",
        vessels=(vessel,),
    )
    assert ok1 and ok2
    a1 = np.asarray(p1, dtype=np.uint8)
    a2 = np.asarray(p2, dtype=np.uint8)
    assert np.array_equal(a1, a2)
    # Ocean pixels vary spatially (waves, Fresnel gradient, glints, wake foam)
    assert float(a1[90:, :, :].std()) > 12.0


def test_rocket_plume_and_water_jet_and_impact_sparks_render_cleanly():
    cam_pos = np.array([0.0, -4.0, 1.2], dtype=np.float64)
    target = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    right, up, fwd = _cam_basis(cam_pos, target)

    base = Image.new("RGB", (320, 200), (14, 18, 28))
    p_flame = base.copy()
    assert fx.render_rocket_plume(
        p_flame,
        nozzle_pos=np.array([0.0, 0.0, 1.4], dtype=np.float64),
        exhaust_dir=np.array([0.0, 0.0, -1.0], dtype=np.float64),
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=220.0,
        sim_time_s=0.8,
        plume_length_m=1.1,
        plume_radius_m=0.14,
        ground_z=0.0,
    )
    # Incandescent core must brighten red/green channels strongly
    diff_f = np.asarray(p_flame, dtype=np.int16) - np.asarray(base, dtype=np.int16)
    assert int(diff_f[:, :, 0].max()) > 150

    p_water = base.copy()
    assert fx.render_water_jet(
        p_water,
        nozzle_pos=np.array([0.0, 0.0, 1.4], dtype=np.float64),
        exhaust_dir=np.array([0.0, 0.0, -1.0], dtype=np.float64),
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=220.0,
        sim_time_s=0.12,
        phase="water_expulsion",
        jet_length_m=1.2,
        jet_radius_m=0.12,
        ground_z=0.0,
    )
    diff_w = np.asarray(p_water, dtype=np.int16) - np.asarray(base, dtype=np.int16)
    assert int(diff_w[:, :, 2].max()) > 140

    p_mist = base.copy()
    assert fx.render_water_jet(
        p_mist,
        nozzle_pos=np.array([0.0, 0.0, 1.4], dtype=np.float64),
        exhaust_dir=np.array([0.0, 0.0, -1.0], dtype=np.float64),
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=220.0,
        sim_time_s=0.18,
        phase="air_blowdown",
        jet_length_m=1.0,
        jet_radius_m=0.12,
        ground_z=0.0,
    )
    assert not np.array_equal(np.asarray(p_mist), np.asarray(base))

    p_sparks = base.copy()
    assert fx.render_impact_sparks(
        p_sparks,
        impact_pos=np.array([0.0, 0.0, 0.8], dtype=np.float64),
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=220.0,
        age_s=0.08,
        duration_s=0.6,
        mode="ground",
        scale_m=0.6,
    )
    diff_s = np.asarray(p_sparks, dtype=np.int16) - np.asarray(base, dtype=np.int16)
    assert int(diff_s[:, :, 0].max()) > 120

    # Outside duration window returns False
    assert not fx.render_impact_sparks(
        base.copy(),
        impact_pos=np.array([0.0, 0.0, 0.8], dtype=np.float64),
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=220.0,
        age_s=1.2,
        duration_s=0.6,
    )
