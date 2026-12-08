"""Tests for GD-03 open-world map & multi-body destruction manager (#251).

Verifies:
1. Chunk streaming (`update_focus`, `ChunkStreamDiff`, `chunk_states`) and floating-origin rebasing
   keeping local float32 ULP well within `float32_precision_limit_m` across multi-km maps.
2. LOD tier assignment & deterministic debris culling (`LodBudgetGuard`) enforcing
   `max_active_bodies`, `max_active_debris`, `debris_max_age_ticks`, and protected hero bodies.
3. Break propagation queue (`BreakPropagationQueue`) & cascading structural fracture in
   `OpenWorldScene`, invariant to bond/load insertion order (canonical `(tick, hop, bond_id)`).
4. Deterministic destruction order & SHA-256 `replay_hash()` identity across independent runs and
   sensitivity to seed / load / destruction changes.
5. Platform-tagged native MuJoCo destruction benchmark (`measure_open_world_destruction`) reading
   planet gravity & ground friction from `kinetra_core.load_body(planet)` with H1 `PlatformTag`,
   host load snapshots, deterministic replay hash across repeats, and honest `[확인 필요]` Jolt
   comparison marker.
6. Static guard verifying zero hardcoded gravity or liquid density literals in `destruction.py`.
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import load_body
from kinetra_engine.compat.godot_adapter import UNVERIFIED_MARKER
from kinetra_engine.open_world import destruction as destruction_module
from kinetra_engine.open_world.destruction import (
    GD03_DESTRUCTION_SCHEMA_VERSION,
    GD03_PLAY_PHYSICS_LABEL,
    BodyDestructionState,
    BreakPropagationQueue,
    BreakRequest,
    ChunkCoord,
    ChunkStreamingPolicy,
    DestructionBond,
    DestructionLodLevel,
    OpenWorldBody,
    OpenWorldScene,
    build_destruction_mjcf,
    measure_open_world_destruction,
    world_to_chunk,
)
from kinetra_engine.open_world_budget import BudgetStatus, OpenWorldMapSpec, ScopeOwner


def _default_map_spec(*, map_id: str = "gd03_4km_test", planet: str = "earth") -> OpenWorldMapSpec:
    return OpenWorldMapSpec(
        map_id=map_id,
        planet=planet,
        extent_x_m=4000.0,
        extent_y_m=4000.0,
        chunk_size_m=250.0,
        active_radius_chunks=1,
        total_world_bodies=1000,
        active_sim_bodies=200,
        use_floating_origin=True,
        use_partial_frames=True,
    )


def _build_chain_scene(
    *,
    reverse_insert: bool = False,
    attenuation: float = 0.75,
    max_hops: int = 6,
    debris_per_break: int = 1,
    policy: ChunkStreamingPolicy | None = None,
    seed: int = 42,
) -> OpenWorldScene:
    """Build a 5-body linear truss with 4 breakable bonds along X near the origin."""
    scene = OpenWorldScene(
        _default_map_spec(),
        policy=policy,
        seed=seed,
        propagation_attenuation=attenuation,
        propagation_max_hops=max_hops,
        debris_per_break=debris_per_break,
    )
    body_specs = [
        OpenWorldBody(
            body_id=f"seg_{i}",
            position_m=(float(i) * 5.0, 0.0, 2.0),
            mass_kg=10.0,
            bounding_radius_m=0.5,
            is_static=(i == 0),
        )
        for i in range(5)
    ]
    bond_specs = [
        DestructionBond(bond_id="bond_01", body_a="seg_0", body_b="seg_1", threshold_n=100.0),
        DestructionBond(bond_id="bond_12", body_a="seg_1", body_b="seg_2", threshold_n=90.0),
        DestructionBond(bond_id="bond_23", body_a="seg_2", body_b="seg_3", threshold_n=75.0),
        DestructionBond(bond_id="bond_34", body_a="seg_3", body_b="seg_4", threshold_n=60.0),
    ]
    if reverse_insert:
        body_specs = list(reversed(body_specs))
        bond_specs = list(reversed(bond_specs))

    for body in body_specs:
        scene.add_body(body)
    for bond in bond_specs:
        scene.add_bond(bond)
    return scene


# --- 1. Chunk streaming & floating-origin rebasing ------------------------------------------------------------


def test_world_to_chunk_and_floating_origin_rebasing():
    assert world_to_chunk(0.0, 0.0, 250.0) == ChunkCoord(cx=0, cy=0)
    assert world_to_chunk(-0.01, -250.0, 250.0) == ChunkCoord(cx=-1, cy=-1)
    assert world_to_chunk(2500.0, -1250.5, 250.0) == ChunkCoord(cx=10, cy=-6)

    with pytest.raises(ValueError):
        world_to_chunk(math.nan, 0.0, 250.0)
    with pytest.raises(ValueError):
        world_to_chunk(0.0, 0.0, 0.0)

    spec = OpenWorldMapSpec(
        map_id="map_40km",
        extent_x_m=40000.0,
        extent_y_m=40000.0,
        chunk_size_m=250.0,
        active_radius_chunks=2,
        total_world_bodies=2000,
        active_sim_bodies=200,
    )
    scene = OpenWorldScene(spec)
    assert scene.floating_origin.origin_chunk == ChunkCoord(cx=0, cy=0)
    assert scene.floating_origin.rebase_count == 0
    assert len(scene.active_chunks) == 25  # (2*2 + 1)^2
    assert len(scene.loaded_chunks) == 49  # preload_radius = 3 -> 7^2

    # Move within the same chunk -> no rebase, no chunk churn
    diff_same = scene.update_focus((100.0, 100.0, 0.0))
    assert diff_same.rebased_origin is False
    assert diff_same.loaded_chunks == ()
    assert diff_same.unloaded_chunks == ()

    # Move far away (18 km) -> rebases floating origin & swaps loaded chunks while preserving float32 ULP <= 1 mm
    diff_far = scene.update_focus((18050.0, -14200.0, 12.0))
    assert diff_far.rebased_origin is True
    assert diff_far.floating_origin.rebase_count == 1
    assert diff_far.focus_chunk == world_to_chunk(18050.0, -14200.0, 250.0)
    assert len(diff_far.loaded_chunks) == 49
    assert len(diff_far.unloaded_chunks) == 49
    assert diff_far.floating_origin.local_float32_ulp_m <= spec.float32_precision_limit_m

    local_pos = diff_far.floating_origin.world_to_local((18050.0, -14200.0, 12.0))
    assert abs(local_pos[0]) <= 125.0
    assert abs(local_pos[1]) <= 125.0
    assert local_pos[2] == pytest.approx(12.0)


def test_chunk_states_tracks_bodies_debris_and_intact_bonds():
    scene = _build_chain_scene()
    states = {cs.coord: cs for cs in scene.chunk_states()}
    origin_state = states[ChunkCoord(cx=0, cy=0)]
    assert origin_state.active is True
    assert len(origin_state.body_ids) == 5
    assert origin_state.intact_bond_count == 4
    assert origin_state.debris_ids == ()

    # Break one bond without cascade
    scene.step(bond_loads_n={"bond_01": 110.0})
    states_after = {cs.coord: cs for cs in scene.chunk_states()}
    origin_after = states_after[ChunkCoord(cx=0, cy=0)]
    assert origin_after.intact_bond_count < 4
    assert len(origin_after.debris_ids) >= 1


# --- 2. Break propagation queue & deterministic cascade ordering ----------------------------------------------


def test_break_propagation_queue_orders_canonically_and_deduplicates():
    q = BreakPropagationQueue(attenuation=0.5, max_hops=3)
    # Insert out of order, with duplicate bond_b at different (tick, hop) and load
    q.enqueue(BreakRequest(bond_id="bond_c", tick=2, hop=0, applied_load_n=120.0, threshold_n=100.0))
    q.enqueue(BreakRequest(bond_id="bond_b", tick=1, hop=1, applied_load_n=115.0, threshold_n=100.0))
    q.enqueue(BreakRequest(bond_id="bond_a", tick=1, hop=0, applied_load_n=150.0, threshold_n=100.0))
    # Earlier hop supersedes earlier entry for bond_b
    q.enqueue(BreakRequest(bond_id="bond_b", tick=1, hop=0, applied_load_n=130.0, threshold_n=100.0))
    # Higher load at same (tick, hop) updates load
    q.enqueue(BreakRequest(bond_id="bond_b", tick=1, hop=0, applied_load_n=175.0, threshold_n=100.0))
    # Hop beyond max_hops is rejected
    assert q.enqueue(BreakRequest(bond_id="bond_too_deep", tick=1, hop=4, applied_load_n=200.0, threshold_n=50.0)) is False

    popped_t1 = []
    while (req := q.pop_ready(1)) is not None:
        popped_t1.append((req.bond_id, req.tick, req.hop, req.applied_load_n))

    assert popped_t1 == [
        ("bond_a", 1, 0, 150.0),
        ("bond_b", 1, 0, 175.0),
    ]
    req_t2 = q.pop_ready(2)
    assert req_t2 is not None and req_t2.bond_id == "bond_c"
    assert q.pop_ready(10) is None


def test_cascading_destruction_is_invariant_to_insertion_order_and_hashes_match():
    scene_fwd = _build_chain_scene(reverse_insert=False, attenuation=0.80, max_hops=5, seed=7)
    scene_rev = _build_chain_scene(reverse_insert=True, attenuation=0.80, max_hops=5, seed=7)

    # Strong load on bond_01 (200 N) cascades:
    # hop 0: bond_01 (200 > 100) -> transfers 160 N to bond_12
    # hop 1: bond_12 (160 > 90)  -> transfers 128 N to bond_23
    # hop 2: bond_23 (128 > 75)  -> transfers 102.4 N to bond_34
    # hop 3: bond_34 (102.4 > 60) -> breaks all 4 bonds in exact hop order
    summary_fwd = scene_fwd.step(bond_loads_n={"bond_01": 200.0})
    summary_rev = scene_rev.step(bond_loads_n={"bond_01": 200.0})

    expected_order = [
        ("bond_01", 0, None),
        ("bond_12", 1, "bond_01"),
        ("bond_23", 2, "bond_12"),
        ("bond_34", 3, "bond_23"),
    ]
    assert [(r.bond_id, r.hop, r.cause_bond_id) for r in summary_fwd.breaks_executed] == expected_order
    assert [(r.bond_id, r.hop, r.cause_bond_id) for r in summary_rev.breaks_executed] == expected_order
    assert summary_fwd.replay_hash == summary_rev.replay_hash
    assert scene_fwd.replay_hash() == scene_rev.replay_hash()

    # Different seed produces a different replay hash even with identical breaks
    scene_other_seed = _build_chain_scene(reverse_insert=False, attenuation=0.80, max_hops=5, seed=8)
    summary_other = scene_other_seed.step(bond_loads_n={"bond_01": 200.0})
    assert summary_other.replay_hash != summary_fwd.replay_hash


def test_simultaneous_branch_breaks_resolve_in_sorted_bond_id_order():
    scene = OpenWorldScene(_default_map_spec(), propagation_attenuation=0.7, debris_per_break=0)
    for bid, pos in (
        ("hub", (0.0, 0.0, 1.0)),
        ("arm_z", (2.0, 0.0, 1.0)),
        ("arm_a", (-2.0, 0.0, 1.0)),
        ("arm_m", (0.0, 2.0, 1.0)),
    ):
        scene.add_body(OpenWorldBody(body_id=bid, position_m=pos, mass_kg=5.0, is_static=(bid == "hub")))
    scene.add_bond(DestructionBond(bond_id="b_z", body_a="hub", body_b="arm_z", threshold_n=50.0))
    scene.add_bond(DestructionBond(bond_id="b_a", body_a="hub", body_b="arm_a", threshold_n=50.0))
    scene.add_bond(DestructionBond(bond_id="b_m", body_a="hub", body_b="arm_m", threshold_n=50.0))

    # Pass loads in unsorted order; break order must be lexicographical by bond_id
    summary = scene.step(bond_loads_n={"b_z": 80.0, "b_m": 80.0, "b_a": 80.0})
    assert [r.bond_id for r in summary.breaks_executed] == ["b_a", "b_m", "b_z"]
    # All detached arms lost their only structural bond -> became DEBRIS
    for arm in ("arm_a", "arm_m", "arm_z"):
        assert scene.bodies[arm].state is BodyDestructionState.DEBRIS


# --- 3. LOD assignment & debris culling budget guard ----------------------------------------------------------


def test_lod_and_debris_budget_guard_culls_farthest_and_protects_hero():
    policy = ChunkStreamingPolicy(
        chunk_size_m=250.0,
        active_radius_chunks=2,
        preload_radius_chunks=3,
        lod_full_radius_m=50.0,
        lod_simplified_radius_m=200.0,
        max_active_bodies=6,
        max_active_debris=3,
        debris_max_age_ticks=5,
    )
    scene = OpenWorldScene(_default_map_spec(), policy=policy, debris_per_break=0)

    # Protected hero body at focus
    scene.add_body(
        OpenWorldBody(
            body_id="hero_chassis",
            position_m=(0.0, 0.0, 1.0),
            mass_kg=100.0,
            is_protected=True,
        )
    )
    # 1 near intact body (FULL), 1 mid intact body (SIMPLIFIED), 1 far intact body (CULLED)
    scene.add_body(OpenWorldBody(body_id="near_struct", position_m=(20.0, 0.0, 1.0), mass_kg=20.0))
    scene.add_body(OpenWorldBody(body_id="mid_struct", position_m=(120.0, 0.0, 1.0), mass_kg=20.0))
    scene.add_body(OpenWorldBody(body_id="far_struct", position_m=(350.0, 0.0, 1.0), mass_kg=20.0))

    # 5 debris bodies at distances 10, 20, 30, 40, 45 m -> exceeds max_active_debris=3
    for idx, dist in enumerate((10.0, 20.0, 30.0, 40.0, 45.0)):
        scene.add_body(
            OpenWorldBody(
                body_id=f"deb_{idx}",
                position_m=(dist, 0.0, 0.5),
                mass_kg=1.0,
                state=BodyDestructionState.DEBRIS,
                detached_tick=1,
            )
        )

    summary = scene.step(focus_pos_m=(0.0, 0.0, 0.0))
    assert summary.budget.overall_status is BudgetStatus.WITHIN_BUDGET
    assert summary.budget.active_debris == 3
    assert summary.budget.active_bodies <= policy.max_active_bodies

    # Farthest two debris (deb_3 at 40m, deb_4 at 45m) must be culled deterministically
    assert set(summary.culled_debris_ids) == {"deb_3", "deb_4"}
    assert scene.bodies["hero_chassis"].lod is DestructionLodLevel.FULL
    assert scene.bodies["near_struct"].lod is DestructionLodLevel.FULL
    assert scene.bodies["mid_struct"].lod is DestructionLodLevel.SIMPLIFIED
    assert scene.bodies["far_struct"].lod is DestructionLodLevel.CULLED

    # Advance past debris_max_age_ticks (5 ticks after detached_tick=1 -> expired at tick 7)
    for _ in range(6):
        summary = scene.step()
    assert summary.budget.active_debris == 0
    for idx in range(5):
        assert scene.bodies[f"deb_{idx}"].state is BodyDestructionState.CULLED
    # Protected hero remains FULL and intact
    assert scene.bodies["hero_chassis"].state is BodyDestructionState.INTACT
    assert scene.bodies["hero_chassis"].lod is DestructionLodLevel.FULL


def test_budget_guard_demotes_excess_structural_bodies_deterministically():
    policy = ChunkStreamingPolicy(
        chunk_size_m=250.0,
        active_radius_chunks=1,
        preload_radius_chunks=2,
        lod_full_radius_m=100.0,
        lod_simplified_radius_m=200.0,
        max_active_bodies=4,
        max_active_debris=2,
    )
    scene = OpenWorldScene(_default_map_spec(), policy=policy)
    for i in range(8):
        scene.add_body(
            OpenWorldBody(
                body_id=f"box_{i:02d}",
                position_m=(float(i + 1) * 10.0, 0.0, 1.0),
                mass_kg=5.0,
            )
        )
    summary = scene.step(focus_pos_m=(0.0, 0.0, 0.0))
    assert summary.budget.active_bodies == 4
    assert summary.budget.body_budget_status is BudgetStatus.WITHIN_BUDGET
    # Closest 4 stay FULL, farthest 4 demoted to CULLED
    for i in range(4):
        assert scene.bodies[f"box_{i:02d}"].lod is DestructionLodLevel.FULL
    for i in range(4, 8):
        assert scene.bodies[f"box_{i:02d}"].lod is DestructionLodLevel.CULLED


def test_analytical_map_budget_delegates_to_m05():
    scene = OpenWorldScene(_default_map_spec(planet="mars"))
    rep = scene.analytical_map_budget()
    assert rep.map_spec.planet == "mars"
    assert rep.scope_owner is ScopeOwner.WEB_WITH_STREAMING
    assert rep.bandwidth.status is BudgetStatus.WITHIN_BUDGET


# --- 4. Validation & error handling ---------------------------------------------------------------------------


def test_scene_and_model_validation_errors():
    with pytest.raises(ValidationError):
        DestructionBond(bond_id="self_bond", body_a="b1", body_b="b1", threshold_n=10.0)
    with pytest.raises(ValidationError):
        BreakRequest(bond_id="b1", tick=1, applied_load_n=50.0, threshold_n=50.0)
    with pytest.raises(ValidationError):
        ChunkStreamingPolicy(active_radius_chunks=3, preload_radius_chunks=2)
    with pytest.raises(ValidationError):
        ChunkStreamingPolicy(max_active_bodies=50, max_active_debris=60)

    scene = OpenWorldScene(_default_map_spec())
    scene.add_body(OpenWorldBody(body_id="a", position_m=(0.0, 0.0, 1.0), mass_kg=1.0))
    with pytest.raises(ValueError, match="already exists"):
        scene.add_body(OpenWorldBody(body_id="a", position_m=(1.0, 0.0, 1.0), mass_kg=1.0))
    with pytest.raises(ValueError, match="unknown body_b"):
        scene.add_bond(DestructionBond(bond_id="ab", body_a="a", body_b="missing", threshold_n=10.0))


# --- 5. Platform-tagged native MuJoCo destruction measurement (H1 / T1 / load_body) ---------------------------


def test_build_destruction_mjcf_reads_planet_gravity_and_friction_from_load_body():
    for planet in ("earth", "mars", "moon"):
        body_data = load_body(planet)
        g = float(body_data.gravity.value)
        mu = float(body_data.ground_friction.value.value)
        xml, n_bodies, welds = build_destruction_mjcf(
            planet=planet,
            n_structures=2,
            bodies_per_structure=4,
            map_extent_m=1000.0,
            seed=0,
        )
        assert n_bodies == 8
        assert len(welds) == 6
        assert welds == tuple(sorted(welds))
        assert f'gravity="0 0 {-g:.8f}"' in xml
        assert f'friction="{mu:.6f} 0.005 0.0001"' in xml


def test_measure_open_world_destruction_is_platform_tagged_and_deterministic():
    res = measure_open_world_destruction(
        label="gd03-unit-test",
        planet="earth",
        n_structures=3,
        bodies_per_structure=4,
        map_extent_m=2000.0,
        timestep_s=0.002,
        steps=40,
        seed=0,
        repeats=2,
    )
    assert res.schema_version == GD03_DESTRUCTION_SCHEMA_VERSION
    assert res.n_bodies_total == 12
    assert res.n_welds_total == 9
    assert res.n_welds_released == 9
    assert res.finite is True
    assert res.deterministic_match is True
    assert len(res.replay_hash) == 64
    assert res.break_order == tuple(sorted(res.break_order))
    assert res.rtf_wall_median > 0.0
    assert res.platform.engine.name == "mujoco"
    assert res.platform.compute.timestep_s == pytest.approx(0.002)
    assert res.host_load_before.cores_logical >= 1
    assert res.host_load_after.cores_logical >= 1
    # Small 12-body unit test must NEVER falsely claim 1,000+ body T1 pass
    assert res.meets_final_version_t1 is False
    # Honest V1 / GD labels preserved
    assert res.play_physics_label == GD03_PLAY_PHYSICS_LABEL
    assert UNVERIFIED_MARKER in res.jolt_comparison_note
    assert UNVERIFIED_MARKER in res.honesty_label

    # Canonical JSON round-trip check
    parsed = json.loads(res.to_canonical_json())
    assert parsed["replay_hash"] == res.replay_hash
    assert parsed["platform"]["engine"]["name"] == "mujoco"

    # Re-running with the same seed produces the exact same replay_hash & break_order
    res2 = measure_open_world_destruction(
        label="gd03-unit-test",
        planet="earth",
        n_structures=3,
        bodies_per_structure=4,
        map_extent_m=2000.0,
        timestep_s=0.002,
        steps=40,
        seed=0,
        repeats=1,
    )
    assert res2.replay_hash == res.replay_hash
    assert res2.break_order == res.break_order


# --- 6. Static guard: zero hardcoded gravity or liquid density literals ---------------------------------------


def test_no_hardcoded_gravity_or_liquid_density_literals():
    src = Path(destruction_module.__file__).read_text(encoding="utf-8")
    # Strip docstrings/comments? Check raw source for strict safety against any accidental constant literals.
    forbidden = (
        r"\b9\.81\b",
        r"\b9\.80665\b",
        r"\b3\.72\b",
        r"\b3\.721\b",
        r"\b1\.62\b",
        r"\b1\.625\b",
        r"\b998\.2\b",
        r"\b1025(?:\.0)?\b",
        r"\b1026(?:\.0)?\b",
    )
    for pat in forbidden:
        assert re.search(pat, src) is None, f"forbidden physical literal matching {pat!r} found in destruction.py"
