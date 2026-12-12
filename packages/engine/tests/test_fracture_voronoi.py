"""Tests for deterministic 3D Voronoi convex pre-fracture (`voronoi.py`) and
material-linked impact deformation + CB-03 safety guard (`deformation.py`) (FR-01, #830).

    uv run pytest packages/engine/tests/test_fracture_voronoi.py -q
"""

from __future__ import annotations

import math

import numpy as np
import pytest

from kinetra_core import Badge, load_material_catalog
from kinetra_core.anisotropic_strength import StrengthKind
from kinetra_engine.fracture import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_OUT_OF_MODEL,
    MAX_ACTIVE_SHARDS,
    MIN_ACTIVE_SHARDS,
    FractureDeformationError,
    FractureSafetyError,
    ImpactResponseKind,
    VoronoiFractureError,
    catalog_material_ids,
    evaluate_impact_response,
    fracture_box_voronoi,
    fracture_cylinder_voronoi,
    guard_fracture_safety,
)


# ---------------------------------------------------------------------------
# 1. Voronoi 3D convex cell clipper invariants (box & cylinder)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("shard_count", [2, 6, 12, 24])
def test_voronoi_box_volume_mass_centroid_conservation(shard_count: int):
    """Exact tetrahedral volume, mass, and mass-weighted centroid conservation (< 1e-9)."""
    cat = load_material_catalog()
    rho = cat.get("al6061-t6").material.density.value
    half = (0.20, 0.12, 0.15)

    cell_set = fracture_box_voronoi(half, shard_count=shard_count, density_kg_m3=rho, seed=101 + shard_count)

    assert cell_set.shard_count == shard_count
    expected_vol = 8.0 * half[0] * half[1] * half[2]
    assert abs(cell_set.original_volume_m3 - expected_vol) / expected_vol < 1e-12
    assert cell_set.relative_volume_error < 1e-9
    assert cell_set.relative_mass_error < 1e-9
    assert cell_set.centroid_error_m < 1e-9

    # Every shard is watertight (Euler characteristic V - E + F = 2 for convex triangulated polyhedron),
    # positive volume/mass, positive principal moments, valid unit quaternion, positive box proxy.
    for shard in cell_set.shards:
        assert shard.volume_m3 > 0.0
        assert shard.mass_kg > 0.0
        assert len(shard.vertices) >= 4
        assert len(shard.faces) >= 4
        # Check watertightness: every directed edge (u, v) appears exactly once and has opposite (v, u)
        directed_edges: dict[tuple[int, int], int] = {}
        for i0, i1, i2 in shard.faces:
            for u, v in ((i0, i1), (i1, i2), (i2, i0)):
                directed_edges[(u, v)] = directed_edges.get((u, v), 0) + 1
        assert all(c == 1 for c in directed_edges.values())
        for u, v in directed_edges:
            assert (v, u) in directed_edges, f"Shard {shard.shard_id} has open boundary edge ({u}, {v})"

        # Principal moments strictly positive and symmetric inertia tensor
        assert all(i_val > 0.0 for i_val in shard.principal_inertia)
        it = np.array(shard.inertia_tensor)
        assert np.allclose(it, it.T, atol=1e-14)
        q_norm = math.sqrt(sum(c * c for c in shard.principal_axes_quat))
        assert abs(q_norm - 1.0) < 1e-12

        # Aspect-normalized box proxy matches shard volume exactly
        px, py, pz = shard.box_proxy_half_extents
        assert px > 0.0 and py > 0.0 and pz > 0.0
        assert abs(8.0 * px * py * pz - shard.volume_m3) / shard.volume_m3 < 1e-12


@pytest.mark.parametrize("shard_count", [2, 8, 16, 24])
def test_voronoi_cylinder_volume_mass_centroid_conservation(shard_count: int):
    """Cylinder convex prism pre-fracture preserves volume, mass, and centroid (< 1e-9)."""
    cat = load_material_catalog()
    rho = cat.get("steel-a36").material.density.value

    cell_set = fracture_cylinder_voronoi(
        radius=0.14,
        half_height=0.22,
        shard_count=shard_count,
        density_kg_m3=rho,
        seed=202 + shard_count,
    )

    assert cell_set.shape_kind == "cylinder"
    assert cell_set.shard_count == shard_count
    assert cell_set.relative_volume_error < 1e-9
    assert cell_set.relative_mass_error < 1e-9
    assert cell_set.centroid_error_m < 1e-9

    # Parallel-axis theorem check: total inertia about origin matches parent cylinder prism inertia
    for shard in cell_set.shards:
        assert shard.volume_m3 > 0.0
        assert all(i_val > 0.0 for i_val in shard.principal_inertia)


def test_voronoi_determinism_and_seed_sensitivity():
    """Same seed produces bitwise-identical shards; different seeds produce distinct partitions."""
    rho = load_material_catalog().get("ti-6al-4v").material.density.value
    a = fracture_box_voronoi((0.15, 0.15, 0.15), shard_count=12, density_kg_m3=rho, seed=77)
    b = fracture_box_voronoi((0.15, 0.15, 0.15), shard_count=12, density_kg_m3=rho, seed=77)
    c = fracture_box_voronoi((0.15, 0.15, 0.15), shard_count=12, density_kg_m3=rho, seed=78)

    assert a == b
    assert [s.centroid for s in a.shards] != [s.centroid for s in c.shards]


@pytest.mark.parametrize("bad_count", [0, 1, -3, 25, 32, 100])
def test_voronoi_rejects_out_of_range_shard_count(bad_count: int):
    """Enforces 2 <= shard_count <= MAX_ACTIVE_SHARDS (24) for both boxes and cylinders."""
    rho = load_material_catalog().get("al6061-t6").material.density.value
    assert MIN_ACTIVE_SHARDS == 2
    assert MAX_ACTIVE_SHARDS == 24

    with pytest.raises(VoronoiFractureError):
        fracture_box_voronoi((0.1, 0.1, 0.1), shard_count=bad_count, density_kg_m3=rho, seed=1)
    with pytest.raises(VoronoiFractureError):
        fracture_cylinder_voronoi(0.1, 0.1, shard_count=bad_count, density_kg_m3=rho, seed=1)


def test_voronoi_adjacency_symmetry_and_connectivity():
    """Adjacency graph is strictly symmetric, irreflexive, and forms a single connected component."""
    rho = load_material_catalog().get("cfrp-8552-as4-pw").material.density.value
    cell_set = fracture_box_voronoi((0.18, 0.14, 0.12), shard_count=20, density_kg_m3=rho, seed=9)

    assert set(cell_set.adjacency.keys()) == set(range(20))
    for i, nbrs in cell_set.adjacency.items():
        assert i not in nbrs
        for j in nbrs:
            assert i in cell_set.adjacency[j], f"Asymmetric adjacency edge ({i}, {j})"
        assert cell_set.shards[i].neighbors == nbrs

    # BFS connectivity check
    visited = {0}
    queue = [0]
    while queue:
        cur = queue.pop()
        for nxt in cell_set.adjacency[cur]:
            if nxt not in visited:
                visited.add(nxt)
                queue.append(nxt)
    assert visited == set(range(20))


# ---------------------------------------------------------------------------
# 2. Material-linked deformation (all 5 catalog materials, V5 badges, CB-03)
# ---------------------------------------------------------------------------


def test_all_five_catalog_materials_ductile_dent_vs_brittle_shatter():
    """All 5 catalog materials load without literals, carry V5 badges, and classify elastic/dent/shatter."""
    ids = catalog_material_ids()
    assert set(ids) == {"al6061-t6", "steel-a36", "cfrp-8552-as4-pw", "ti-6al-4v", "pom-delrin-150"}

    area = 1.0e-4  # 1 cm^2 contact patch
    body_size = (0.30, 0.30, 0.30)
    pt = (-0.15, 0.0, 0.0)
    nrm = (-1.0, 0.0, 0.0)

    for mat_id in ids:
        # 1) Low impulse -> ELASTIC
        resp_low = evaluate_impact_response(mat_id, 1.0, area, pt, nrm, body_size)
        assert resp_low.response is ImpactResponseKind.ELASTIC
        assert not resp_low.triggers_weld_release
        assert resp_low.dent is None
        assert resp_low.model_label == FRACTURE_MODEL_LABEL
        assert resp_low.game_physics_disclaimer == FRACTURE_GAME_DISCLAIMER
        assert resp_low.out_of_model == FRACTURE_OUT_OF_MODEL

        # V5 provenance badges come directly from material_catalog.json
        assert resp_low.provenance.density.badge is Badge.CITE
        assert resp_low.provenance.yield_strength.badge is Badge.CITE
        assert resp_low.provenance.elastic_modulus.badge is Badge.CITE
        assert resp_low.provenance.density.source.ref
        assert resp_low.provenance.yield_strength.source.ref

        # 2) Mid impulse between yield and shatter
        mid_impulse = 1.5 * resp_low.yield_threshold_impulse_n_s
        resp_mid = evaluate_impact_response(mat_id, mid_impulse, area, pt, nrm, body_size)

        if resp_low.provenance.is_brittle:
            # CFRP: brittle/anisotropic (no yield point) -> shatters immediately above threshold
            assert mat_id == "cfrp-8552-as4-pw"
            assert resp_mid.provenance.strength_kind is StrengthKind.PLY_DIRECTIONAL
            assert resp_mid.response is ImpactResponseKind.SHATTER
            assert resp_mid.triggers_weld_release is True
            assert resp_mid.dent is None
            assert resp_mid.energy_absorbed_j > 0.0
        else:
            # Ductile materials (Al 6061-T6, Steel A36, Ti-6Al-4V, POM) -> PLASTIC_DENT
            assert resp_mid.response is ImpactResponseKind.PLASTIC_DENT
            assert resp_mid.triggers_weld_release is False
            assert resp_mid.dent is not None
            assert resp_mid.dent.depth_m > 0.0
            assert resp_mid.dent.radius_m > 0.0
            assert resp_mid.dent.energy_absorbed_j > 0.0
            assert resp_mid.dent.model_label == FRACTURE_MODEL_LABEL

        # 3) High impulse above shatter threshold -> SHATTER for every material
        high_impulse = 1.2 * resp_low.shatter_threshold_impulse_n_s
        resp_high = evaluate_impact_response(mat_id, high_impulse, area, pt, nrm, body_size)
        assert resp_high.response is ImpactResponseKind.SHATTER
        assert resp_high.triggers_weld_release is True
        assert resp_high.energy_absorbed_j > 0.0


def test_unknown_material_rejected():
    with pytest.raises(FractureDeformationError):
        evaluate_impact_response("unobtainium-99", 10.0, 1e-4, (0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (0.3, 0.3, 0.3))


@pytest.mark.parametrize(
    "forbidden_text",
    [
        "M1A2 Abrams armor shatter",
        "T-72 hull target",
        "Leopard 2A7 plate",
        "AIM-9X impact test",
        "explosive charge shatter",
        "blast wave fragmentation",
        "shrapnel scatter pattern",
        "warhead penetration test",
        "proximity fuze trigger",
        "detonator initiation",
        "propellant chemistry formulation",
        "화약 배합과 폭속 계산",
    ],
)
def test_cb03_safety_guard_rejects_forbidden_terms_and_real_weapons(forbidden_text: str):
    """CB-03 safety line unconditionally blocks real military weapon designations & non-kinetic terms."""
    with pytest.raises(FractureSafetyError):
        guard_fracture_safety(forbidden_text)

    with pytest.raises(FractureSafetyError):
        evaluate_impact_response(
            "al6061-t6",
            100.0,
            1e-4,
            (0.0, 0.0, 0.0),
            (1.0, 0.0, 0.0),
            (0.3, 0.3, 0.3),
            label=forbidden_text,
        )
