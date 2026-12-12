"""Tests for real MuJoCo 4.0.0 pre-fractured rigid-body shatter simulation (`mujoco_shatter.py`) (FR-01, #830).

    uv run pytest packages/engine/tests/test_fracture_mujoco.py -q
"""

from __future__ import annotations

import math

import mujoco
import pytest

from kinetra_core import load_body
from kinetra_engine.fracture import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FractureSafetyError,
    ImpactResponseKind,
    ShatterConfig,
    ShatterSimulationError,
    run_shatter_simulation,
)


def _shatter_cfg(
    *,
    material_id: str = "cfrp-8552-as4-pw",
    shard_count: int = 12,
    duration_s: float = 1.6,
    seed: int = 42,
    geom_mode: str = "mesh",
    shape_kind: str = "box",
    include_back_wall: bool = False,
) -> ShatterConfig:
    return ShatterConfig(
        material_id=material_id,
        shape_kind=shape_kind,  # type: ignore[arg-type]
        shard_count=shard_count,
        seed=seed,
        geom_mode=geom_mode,  # type: ignore[arg-type]
        target_center=(0.0, 0.0, 0.60),
        striker_mass_kg=4.0,
        striker_radius_m=0.08,
        striker_initial_pos=(-0.45, 0.0, 0.60),
        striker_initial_vel=(35.0, 0.0, 3.0),
        contact_area_m2=1.0e-5,
        include_back_wall=include_back_wall,
        back_wall_x=0.85,
        duration_s=duration_s,
    )


def test_mujoco_free_space_momentum_and_mass_conservation():
    """Isolated free-space shatter conserves total mass exactly and total linear momentum (< 1e-3)."""
    cfg = ShatterConfig(
        material_id="cfrp-8552-as4-pw",
        shard_count=16,
        seed=42,
        target_center=(0.0, 0.0, 0.50),
        striker_mass_kg=4.0,
        striker_radius_m=0.08,
        striker_initial_pos=(-0.45, 0.0, 0.50),
        striker_initial_vel=(35.0, 0.0, 0.0),
        contact_area_m2=1.0e-5,
        duration_s=0.45,
    )
    traj = run_shatter_simulation("free_space", cfg)

    assert traj.shattered is True
    assert traj.shatter_step is not None and traj.shatter_step > 0
    assert traj.shatter_time_s is not None and traj.shatter_time_s > 0.0
    assert traj.impact_response is not None
    assert traj.impact_response.response is ImpactResponseKind.SHATTER

    # Exact mass conservation
    assert traj.mass_conservation_error_kg == 0.0
    assert abs(traj.total_mass_pre_kg - traj.cell_set.original_mass_kg) / traj.cell_set.original_mass_kg < 1e-9
    assert abs(traj.total_mass_post_kg - traj.total_mass_pre_kg) == 0.0

    # Free-space linear momentum conservation (< 1e-3 relative error)
    assert traj.linear_momentum_relative_error < 1e-3

    # Zero interpenetration blow-up: shard speeds remain bounded by striker impact scale
    striker_speed = math.hypot(*cfg.striker_initial_vel)
    assert 0.5 < traj.max_shard_speed_m_s < 2.0 * striker_speed

    # H1 PlatformTag & honesty labels
    assert traj.platform_tag.engine.name == "mujoco"
    assert traj.platform_tag.engine.version == mujoco.__version__
    assert traj.model_label == FRACTURE_MODEL_LABEL
    assert traj.game_physics_disclaimer == FRACTURE_GAME_DISCLAIMER


def test_mujoco_three_planets_moon_shards_travel_farther_and_higher_than_earth():
    """Real MuJoCo 4.0 shatter on Earth, Mars, and Moon using `load_body` (zero gravity literals).

    Verifies:
      - Gravity vector on each planet matches `data/bodies/{planet}.json` exactly.
      - Moon shards travel strictly farther horizontally and reach strictly higher peak altitude
        than Earth shards under identical kinetic impact.
      - 24-shard RTF is positive, finite, and logged.
      - Zero NaN / interpenetration blow-up on weld release (`mujoco#525` mitigation).
    """
    cfg = _shatter_cfg(shard_count=24, duration_s=1.8, seed=42)
    results = {}
    for body_id in ("earth", "mars", "moon"):
        traj = run_shatter_simulation(body_id, cfg)
        expected_g = load_body(body_id).gravity.value
        assert traj.gravity_m_s2 == (0.0, 0.0, -expected_g)
        assert traj.shattered is True
        assert traj.shatter_step is not None
        assert traj.mass_conservation_error_kg == 0.0
        assert traj.measured_rtf > 0.0 and math.isfinite(traj.measured_rtf)
        assert traj.wall_time_s > 0.0
        # Bounded velocity confirms no mujoco#525 weld-release interpenetration spike
        assert traj.max_shard_speed_m_s < 60.0
        # Welds were active on frame 0 and inactive on final frame
        assert traj.frames[0].welds_active is True
        assert traj.frames[-1].welds_active is False
        results[body_id] = traj

    # Lower gravity -> higher apex and farther horizontal scatter
    assert results["moon"].max_shard_height_m > results["mars"].max_shard_height_m > results["earth"].max_shard_height_m
    assert results["moon"].max_shard_horizontal_travel_m > results["earth"].max_shard_horizontal_travel_m


def test_mujoco_bitwise_determinism_on_repeat():
    """Repeating an identical 24-shard shatter simulation yields bitwise-identical trajectory SHA-256."""
    cfg = _shatter_cfg(shard_count=24, duration_s=0.6, seed=123)
    run_a = run_shatter_simulation("mars", cfg)
    run_b = run_shatter_simulation("mars", cfg)

    assert run_a.shattered is True
    assert run_a.shatter_step == run_b.shatter_step
    assert run_a.trajectory_sha256 == run_b.trajectory_sha256
    assert run_a.frames == run_b.frames


def test_mujoco_ductile_plastic_dent_keeps_welds_active():
    """Mid-impulse impact on ductile Al 6061-T6 produces a DentEvent without releasing welds."""
    cfg = ShatterConfig(
        material_id="al6061-t6",
        shard_count=10,
        seed=42,
        target_center=(0.0, 0.0, 0.45),
        striker_mass_kg=3.5,
        striker_radius_m=0.08,
        striker_initial_pos=(-0.45, 0.0, 0.45),
        striker_initial_vel=(26.0, 0.0, 0.0),
        contact_area_m2=1.0e-5,
        duration_s=0.35,
    )
    traj = run_shatter_simulation("earth", cfg)

    assert traj.shattered is False
    assert traj.shatter_step is None
    assert traj.impact_response is not None
    assert traj.impact_response.response is ImpactResponseKind.PLASTIC_DENT
    assert len(traj.dent_events) >= 1
    assert traj.dent_events[0].depth_m > 0.0
    assert traj.dent_events[0].radius_m > 0.0
    assert traj.frames[-1].welds_active is True


def test_mujoco_cylinder_box_proxy_and_back_wall_secondary_collision():
    """Cylinder pre-fracture with box_proxy geoms and secondary back-wall impact runs cleanly."""
    cfg = _shatter_cfg(
        shape_kind="cylinder",
        geom_mode="box_proxy",
        shard_count=16,
        include_back_wall=True,
        duration_s=0.8,
        seed=17,
    )
    traj = run_shatter_simulation("earth", cfg)

    assert traj.shattered is True
    assert traj.mass_conservation_error_kg == 0.0
    assert traj.max_shard_speed_m_s < 60.0
    # Back wall at x = 0.85 limits forward X travel of shards
    final_xs = [p[0] for p in traj.frames[-1].shard_positions]
    assert max(final_xs) < cfg.back_wall_x + 0.15


def test_mujoco_rejects_invalid_body_shard_cap_and_unsafe_label():
    """Config validation enforces planet whitelist, 24-shard cap, and CB-03 safety guard."""
    with pytest.raises(ShatterSimulationError):
        run_shatter_simulation("jupiter", _shatter_cfg(shard_count=8, duration_s=0.1))

    with pytest.raises(ShatterSimulationError):
        run_shatter_simulation("earth", _shatter_cfg(shard_count=25, duration_s=0.1))

    with pytest.raises(FractureSafetyError):
        run_shatter_simulation(
            "earth",
            ShatterConfig(material_id="al6061-t6", shard_count=6, label="T-72 hull strike"),
        )
