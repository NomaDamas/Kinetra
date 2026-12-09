"""L-02b: Collision proxy generation for imported normalized GLB meshes (`-k import_proxy`).

Tests verify:
1. Bounding box proxy (`ProxyMode.BOUNDING_BOX`): exact extents, zero volume error on box mesh, positive
   volume overestimation disclosed on non-box/concave meshes, conversion to `kinetra_core.ProxyGeom` and
   MuJoCo `type="box"` half-extents.
2. Single convex hull proxy (`ProxyMode.CONVEX_HULL`): tight fit on convex shapes (cylinder/prism), exact
   volume & Hausdorff disclosure on concave shapes (L-bracket, U-channel), vertex-cap enforcement, and
   coplanar/degenerate sheet fallback with disclosure.
3. Multi-hull convex decomposition (`ProxyMode.MULTI_HULL`): significantly reduces volume error and Hausdorff
   distance on concave L-bracket and U-channel meshes compared to single convex hull, respects `max_hulls`,
   and separates disconnected components cleanly.
4. User selection catalog (`build_proxy_candidates` + `select`): produces all 3 modes with side-by-side
   volume differences and Hausdorff distances, and attaches `Badge.DECLARED` upon user selection.
5. V5 provenance, badge, and decomposition tool license recording: SciPy/Qhull SPDX licenses pass
   `kinetra_core.spdx.check_spdx`, invalid/NC/NOASSERTION tool licenses are rejected, visual mesh is NEVER
   used for collision (`is_visual_mesh_used is False`), and mass is NEVER inferred from mesh/proxy volume.
6. MuJoCo 4.0.0 compatibility: generated XML fragments for box, convex hull, and multi-hull proxies compile
   cleanly with `mujoco.MjModel.from_xml_string` under `inertiafromgeom="false"` and run `mj_forward` / `mj_step`
   with physical ground contact.
7. Open / non-manifold mesh honesty: does not fabricate a closed volume; flags `mesh_volume_reliable=False`
   and reports Hausdorff distance honestly.
8. Determinism & error handling: identical inputs produce byte-identical `proxy_sha256` and JSON dicts;
   invalid configs and degenerate inputs raise `CollisionProxyError`.
"""

from __future__ import annotations

import json
import math
import struct
from typing import Sequence

import mujoco
import pytest

from kinetra_core import BADGE_LABEL_KO, Badge, COORDINATE_FRAME
from kinetra_core.spdx import check_spdx
from kinetra_engine.parts import _tessellate as tess
from kinetra_engine.parts.collision_proxy import (
    BoxProxyShape,
    CollisionProxyError,
    ConvexHullProxyShape,
    DEFAULT_MAX_HULL_VERTICES,
    GENERATOR,
    ProxyGenerationConfig,
    ProxyGeomKind,
    ProxyMode,
    ToolLicenseRecord,
    build_proxy_candidates,
    generate_collision_proxy,
)
from kinetra_engine.parts.glb_import import (
    AssetLicenseProvenance,
    NormalizationConfig,
    NormalizedGlbResult,
    NormalizedPrimitive,
    SourceUnit,
    UpAxis,
    normalize_glb,
)


# --- Fixture builders (normalized GLB & raw NormalizedPrimitive meshes) ------------------------------------------


def _pad4(b: bytes, fill: bytes) -> bytes:
    return b + fill * (-len(b) % 4)


def _mesh_to_glb(
    positions: Sequence[tuple[float, float, float]],
    normals: Sequence[tuple[float, float, float]],
    indices: Sequence[int],
    *,
    name: str = "fixture_mesh",
) -> bytes:
    """Pack a single triangle primitive into a valid glTF 2.0 `.glb`."""
    flat_pos = [c for p in positions for c in p]
    pos_bytes = struct.pack(f"<{len(flat_pos)}f", *flat_pos)
    stored_pos = struct.unpack(f"<{len(flat_pos)}f", pos_bytes)
    cols = [stored_pos[k::3] for k in range(3)]

    flat_nor = [c for n in normals for c in n]
    nor_bytes = struct.pack(f"<{len(flat_nor)}f", *flat_nor)
    idx_bytes = struct.pack(f"<{len(indices)}H", *indices)

    bin_data = bytearray()
    views: list[dict] = []
    accessors: list[dict] = []

    def add(payload: bytes, target: int, acc: dict) -> int:
        offset = len(bin_data)
        bin_data.extend(_pad4(payload, b"\x00"))
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(payload), "target": target})
        accessors.append({"bufferView": len(views) - 1, "byteOffset": 0, **acc})
        return len(accessors) - 1

    v_count = len(positions)
    pos_acc = add(
        pos_bytes,
        34962,
        {
            "componentType": 5126,
            "count": v_count,
            "type": "VEC3",
            "min": [min(c) for c in cols],
            "max": [max(c) for c in cols],
        },
    )
    nor_acc = add(
        nor_bytes,
        34962,
        {"componentType": 5126, "count": v_count, "type": "VEC3"},
    )
    idx_acc = add(
        idx_bytes,
        34963,
        {"componentType": 5123, "count": len(indices), "type": "SCALAR"},
    )

    payload = bytes(bin_data)
    doc = {
        "asset": {"version": "2.0", "generator": "test_collision_proxy_fixture"},
        "scene": 0,
        "scenes": [{"name": "scene", "nodes": [0]}],
        "nodes": [{"name": name, "mesh": 0}],
        "meshes": [
            {
                "name": name,
                "primitives": [
                    {
                        "attributes": {"POSITION": pos_acc, "NORMAL": nor_acc},
                        "indices": idx_acc,
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        ],
        "materials": [
            {
                "name": "default",
                "pbrMetallicRoughness": {
                    "baseColorFactor": [0.5, 0.5, 0.5, 1.0],
                    "metallicFactor": 0.0,
                    "roughnessFactor": 0.5,
                },
            }
        ],
        "accessors": accessors,
        "bufferViews": views,
        "buffers": [{"byteLength": len(payload)}],
    }
    text = _pad4(json.dumps(doc, separators=(",", ":")).encode("ascii"), b" ")
    total = 12 + 8 + len(text) + 8 + len(payload)
    return b"".join(
        (
            struct.pack("<III", 0x46546C67, 2, total),
            struct.pack("<II", len(text), 0x4E4F534A),
            text,
            struct.pack("<II", len(payload), 0x004E4942),
            payload,
        )
    )


def _provenance(asset_name: str = "imported_bracket") -> AssetLicenseProvenance:
    return AssetLicenseProvenance(
        asset_name=asset_name,
        origin="Test CAD fixture for L-02b",
        author="Test Engineer",
        license_spdx="CC-BY-4.0",
        badge=Badge.DECLARED,
    )


def _tess_to_primitive(
    mesh: tess.Mesh,
    name: str,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> NormalizedPrimitive:
    ox, oy, oz = offset
    positions = tuple(
        (mesh.positions[i] + ox, mesh.positions[i + 1] + oy, mesh.positions[i + 2] + oz)
        for i in range(0, len(mesh.positions), 3)
    )
    normals = tuple(
        (mesh.normals[i], mesh.normals[i + 1], mesh.normals[i + 2])
        for i in range(0, len(mesh.normals), 3)
    )
    return NormalizedPrimitive(name=name, positions=positions, normals=normals, indices=tuple(mesh.indices))


def _normalized_box_glb(sx: float, sy: float, sz: float) -> NormalizedGlbResult:
    m = tess.box(sx, sy, sz)
    p = _tess_to_primitive(m, "box")
    raw = _mesh_to_glb(p.positions, p.normals, p.indices, name="box")
    return normalize_glb(
        raw,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Z_UP),
        provenance=_provenance("unit_box"),
    )


def _normalized_cylinder_glb(radius: float, length: float) -> NormalizedGlbResult:
    m = tess.cylinder(radius, length)
    p = _tess_to_primitive(m, "cylinder")
    raw = _mesh_to_glb(p.positions, p.normals, p.indices, name="cylinder")
    return normalize_glb(
        raw,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Z_UP),
        provenance=_provenance("unit_cylinder"),
    )


def _l_bracket_primitive() -> NormalizedPrimitive:
    """Closed manifold extruded L-bracket in Kinetra +Z-up metres.

    2D footprint in XY:
    - Outer bounding square: [0, 1.0] x [0, 1.0]
    - Cutout quadrant: (0.25, 1.0] x (0.25, 1.0] removed
    - Area = 1.0^2 - 0.75^2 = 0.4375 m^2
    - Height along Z: [0, 0.4] -> exact volume = 0.4375 * 0.4 = 0.175 m^3
    - Bounding box volume = 1.0 * 1.0 * 0.4 = 0.400 m^3 (+128.6%)
    - Single convex hull footprint area = 1.0 - 0.5 * 0.75 * 0.75 = 0.71875 m^2 -> volume = 0.2875 m^3 (+64.3%)
    """
    poly = [
        (0.0, 0.0),  # 0
        (1.0, 0.0),  # 1
        (1.0, 0.25),  # 2
        (0.25, 0.25),  # 3 (re-entrant concave corner)
        (0.25, 1.0),  # 4
        (0.0, 1.0),  # 5
    ]
    z0, z1 = 0.0, 0.4
    positions: list[tuple[float, float, float]] = [(x, y, z0) for x, y in poly] + [(x, y, z1) for x, y in poly]

    top_tris = [(6, 7, 8), (6, 8, 9), (6, 9, 10), (6, 10, 11)]
    bot_tris = [(0, 2, 1), (0, 3, 2), (0, 4, 3), (0, 5, 4)]
    side_tris: list[tuple[int, int, int]] = []
    n = len(poly)
    for i in range(n):
        j = (i + 1) % n
        b0, b1 = i, j
        t0, t1 = i + n, j + n
        side_tris.append((b0, b1, t1))
        side_tris.append((b0, t1, t0))

    all_tris = top_tris + bot_tris + side_tris
    indices = tuple(idx for tri in all_tris for idx in tri)
    normals = tuple((0.0, 0.0, 1.0) for _ in positions)
    return NormalizedPrimitive(name="l_bracket", positions=tuple(positions), normals=normals, indices=indices)


def _u_channel_primitive() -> NormalizedPrimitive:
    """Closed manifold extruded U-channel in Kinetra +Z-up metres.

    Outer footprint: [0, 1.0] x [0, 0.8] = 0.80 m^2.
    Inner slot cutout: [0.2, 0.8] x [0.2, 0.8] = 0.6 * 0.6 = 0.36 m^2.
    Net area = 0.44 m^2; height Z in [0, 0.3] -> exact volume = 0.132 m^3.
    Bounding box / single convex hull volume = 1.0 * 0.8 * 0.3 = 0.240 m^3 (+81.8%).
    """
    poly = [
        (0.0, 0.0),  # 0
        (1.0, 0.0),  # 1
        (1.0, 0.8),  # 2
        (0.8, 0.8),  # 3
        (0.8, 0.2),  # 4
        (0.2, 0.2),  # 5
        (0.2, 0.8),  # 6
        (0.0, 0.8),  # 7
    ]
    z0, z1 = 0.0, 0.3
    positions = [(x, y, z0) for x, y in poly] + [(x, y, z1) for x, y in poly]
    n = len(poly)
    base_tris = [(0, 1, 4), (0, 4, 5), (1, 2, 3), (1, 3, 4), (0, 5, 6), (0, 6, 7)]
    top_tris = [(a + n, b + n, c + n) for a, b, c in base_tris]
    bot_tris = [(a, c, b) for a, b, c in base_tris]
    side_tris: list[tuple[int, int, int]] = []
    for i in range(n):
        j = (i + 1) % n
        side_tris.append((i, j, j + n))
        side_tris.append((i, j + n, i + n))
    indices = tuple(idx for tri in (top_tris + bot_tris + side_tris) for idx in tri)
    normals = tuple((0.0, 0.0, 1.0) for _ in positions)
    return NormalizedPrimitive(name="u_channel", positions=tuple(positions), normals=normals, indices=indices)


def _compile_proxy_in_mujoco(proxy, *, body_pos=(0.0, 0.0, 1.0)) -> tuple[mujoco.MjModel, mujoco.MjData]:
    """Assemble a minimal MuJoCo 4.0 MJCF using ONLY the proxy XML fragments and verify loading + stepping."""
    assets_xml, geoms_xml = proxy.to_mujoco_xml_fragment(body_name="imported_test_body")
    asset_block = f"  <asset>\n    {assets_xml}\n  </asset>\n" if assets_xml else ""
    bx, by, bz = body_pos
    xml = (
        '<mujoco model="import_proxy_check">\n'
        '  <compiler angle="radian" inertiafromgeom="false"/>\n'
        '  <option timestep="0.002" gravity="0 0 -1"/>\n'
        f"{asset_block}"
        "  <worldbody>\n"
        '    <geom name="ground" type="plane" size="0 0 1" friction="0.6"/>\n'
        f'    <body name="imported_test_body" pos="{bx} {by} {bz}">\n'
        '      <inertial pos="0 0 0" mass="1.0" diaginertia="0.1 0.1 0.1"/>\n'
        '      <freejoint name="root_free"/>\n'
        f"      {geoms_xml}\n"
        "    </body>\n"
        "  </worldbody>\n"
        "</mujoco>\n"
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)
    return model, data


# --- 1. Bounding box proxy tests ---------------------------------------------------------------------------------


def test_import_proxy_bounding_box_exact_on_box_glb_and_mujoco_compatible():
    norm = _normalized_box_glb(0.6, 0.4, 0.2)
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="Engineer A"),
    )

    assert proxy.mode is ProxyMode.BOUNDING_BOX
    assert proxy.is_visual_mesh_used is False
    assert proxy.coordinate_frame == COORDINATE_FRAME
    assert proxy.shape_count == 1
    shape = proxy.shapes[0]
    assert isinstance(shape, BoxProxyShape)
    assert shape.kind is ProxyGeomKind.BOX
    assert shape.size == pytest.approx((0.6, 0.4, 0.2), abs=1e-6)
    assert shape.half_extents == pytest.approx((0.3, 0.2, 0.1), abs=1e-6)

    # Exact volume match and zero Hausdorff distance on a box mesh
    assert proxy.metrics.mesh_is_closed_manifold is True
    assert proxy.metrics.mesh_volume_reliable is True
    assert proxy.metrics.mesh_volume_m3.value == pytest.approx(0.6 * 0.4 * 0.2, rel=1e-5)
    assert proxy.metrics.proxy_volume_m3.value == pytest.approx(0.6 * 0.4 * 0.2, rel=1e-5)
    assert proxy.metrics.volume_diff_m3.value == pytest.approx(0.0, abs=1e-7)
    assert proxy.metrics.volume_error_ratio.value == pytest.approx(0.0, abs=1e-5)
    assert proxy.metrics.hausdorff_distance_m.value == pytest.approx(0.0, abs=1e-5)
    assert proxy.metrics.mesh_to_proxy_max_m.value == pytest.approx(0.0, abs=1e-6)

    # Converts cleanly to kinetra_core.ProxyGeom
    core_geom = shape.to_core_proxy_geom("imported_box")
    assert core_geom.primitive == "box"
    assert core_geom.volume == pytest.approx(0.048, rel=1e-5)

    # V5 badges and no mass inference
    assert proxy.badge is Badge.DECLARED
    assert proxy.badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED]
    assert proxy.metrics.proxy_volume_m3.badge is Badge.SIM
    assert proxy.metrics.hausdorff_distance_m.badge is Badge.SIM
    assert "mass" not in proxy.to_dict()
    assert "NEVER inferred" in proxy.mass_policy_note

    # MuJoCo 4.0 loads and steps the box geom cleanly
    model, data = _compile_proxy_in_mujoco(proxy, body_pos=(0.0, 0.0, 0.5))
    assert model.ngeom == 2  # ground + 1 box
    assert model.nmesh == 0  # visual mesh never loaded
    assert tuple(model.geom_size[1]) == pytest.approx((0.3, 0.2, 0.1), abs=1e-5)
    for _ in range(10):
        mujoco.mj_step(model, data)


def test_import_proxy_cylinder_convex_hull_beats_bounding_box_on_volume_and_hausdorff():
    norm = _normalized_cylinder_glb(radius=0.25, length=0.8)
    exact_cyl_vol = math.pi * 0.25**2 * 0.8

    bbox = generate_collision_proxy(norm, config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX))
    hull = generate_collision_proxy(norm, config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL))

    # Bounding box overestimates a cylinder by (4/pi - 1) ~ +27.3%
    assert bbox.metrics.mesh_volume_m3.value == pytest.approx(exact_cyl_vol, rel=0.02)
    assert bbox.metrics.volume_error_ratio.value > 0.20
    assert bbox.metrics.volume_diff_m3.value > 0.0

    # Convex hull tightly wraps the tessellated cylinder (<3% error, <1 cm Hausdorff)
    assert hull.shape_count == 1
    assert isinstance(hull.shapes[0], ConvexHullProxyShape)
    assert hull.shapes[0].vertex_count <= DEFAULT_MAX_HULL_VERTICES
    assert abs(hull.metrics.volume_error_ratio.value) < 0.03
    assert hull.metrics.hausdorff_distance_m.value < bbox.metrics.hausdorff_distance_m.value
    assert hull.metrics.hausdorff_distance_m.value < 0.01

    # MuJoCo compiles and steps the convex hull mesh asset
    model, data = _compile_proxy_in_mujoco(hull, body_pos=(0.0, 0.0, 0.6))
    assert model.ngeom == 2  # ground + 1 convex hull
    assert model.nmesh == 1
    assert model.mesh_vertnum[0] == hull.shapes[0].vertex_count
    for _ in range(10):
        mujoco.mj_step(model, data)


# --- 2. Concave shapes: Bounding Box vs Single Convex Hull vs Multi-Hull Decomposition ----------------------------


def test_import_proxy_multi_hull_decomposes_concave_l_bracket_and_reduces_error():
    l_prim = _l_bracket_primitive()
    exact_l_vol = 0.175  # 0.4375 m^2 * 0.4 m

    bbox = generate_collision_proxy(
        [l_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX),
        asset_name="l_bracket",
    )
    single = generate_collision_proxy(
        [l_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL),
        asset_name="l_bracket",
    )
    multi = generate_collision_proxy(
        [l_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL, max_hulls=8, concavity_threshold=0.02),
        asset_name="l_bracket",
    )

    # Exact closed mesh volume verified
    assert bbox.metrics.mesh_is_closed_manifold is True
    assert bbox.metrics.mesh_volume_m3.value == pytest.approx(exact_l_vol, rel=1e-6)
    assert bbox.metrics.proxy_volume_m3.value == pytest.approx(0.400, rel=1e-6)
    assert bbox.metrics.volume_error_ratio.value == pytest.approx((0.400 - 0.175) / 0.175, rel=1e-5)

    # Single convex hull bridges the L cutout (~+64.3% volume error)
    assert single.metrics.proxy_volume_m3.value == pytest.approx(0.2875, rel=1e-4)
    assert single.metrics.volume_error_ratio.value == pytest.approx((0.2875 - 0.175) / 0.175, rel=1e-3)
    assert single.metrics.hausdorff_distance_m.value > 0.25  # concave corner is far from diagonal bridge

    # Multi-hull splits the L-bracket into 2 exact convex boxes (~0% volume error, ~0 Hausdorff)
    assert 2 <= multi.shape_count <= 8
    assert multi.metrics.proxy_volume_m3.value == pytest.approx(exact_l_vol, rel=0.02)
    assert abs(multi.metrics.volume_error_ratio.value) < 0.02
    assert multi.metrics.hausdorff_distance_m.value < 0.01
    assert multi.metrics.volume_error_ratio.value < single.metrics.volume_error_ratio.value < bbox.metrics.volume_error_ratio.value
    assert multi.metrics.hausdorff_distance_m.value < single.metrics.hausdorff_distance_m.value

    # MuJoCo compiles and simulates all decomposed convex hulls together
    model, data = _compile_proxy_in_mujoco(multi, body_pos=(0.0, 0.0, 0.5))
    assert model.ngeom == 1 + multi.shape_count
    assert model.nmesh == multi.shape_count
    for _ in range(15):
        mujoco.mj_step(model, data)
    assert math.isfinite(float(data.qpos[2]))


def test_import_proxy_multi_hull_decomposes_u_channel_and_disconnected_assembly():
    u_prim = _u_channel_primitive()
    exact_u_vol = 0.132

    single = generate_collision_proxy(
        [u_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL),
        asset_name="u_channel",
    )
    multi = generate_collision_proxy(
        [u_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL, max_hulls=8, concavity_threshold=0.02),
        asset_name="u_channel",
    )

    assert single.metrics.mesh_volume_m3.value == pytest.approx(exact_u_vol, rel=1e-6)
    assert single.metrics.volume_error_ratio.value > 0.75  # ~81.8% excess
    assert multi.shape_count >= 3
    assert multi.metrics.proxy_volume_m3.value == pytest.approx(exact_u_vol, rel=0.02)
    assert abs(multi.metrics.volume_error_ratio.value) < 0.02
    assert multi.metrics.hausdorff_distance_m.value < 0.01

    # Disconnected 2-box assembly separates into 2 hulls with zero excess volume
    box_a = _tess_to_primitive(tess.box(0.2, 0.2, 0.2), "left_pod", offset=(-0.5, 0.0, 0.0))
    box_b = _tess_to_primitive(tess.box(0.2, 0.2, 0.2), "right_pod", offset=(0.5, 0.0, 0.0))
    multi_disc = generate_collision_proxy(
        [box_a, box_b],
        config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL, max_hulls=4),
        asset_name="twin_pods",
    )
    assert multi_disc.shape_count == 2
    assert multi_disc.metrics.mesh_volume_m3.value == pytest.approx(2 * 0.008, rel=1e-5)
    assert multi_disc.metrics.proxy_volume_m3.value == pytest.approx(2 * 0.008, rel=1e-5)
    assert abs(multi_disc.metrics.volume_error_ratio.value) < 1e-4


# --- 3. User selection catalog & V5 badge / tool license disclosure ----------------------------------------------


def test_import_proxy_candidate_catalog_lets_user_compare_and_declare_choice():
    l_prim = _l_bracket_primitive()
    prov = _provenance("concave_bracket")
    catalog = build_proxy_candidates([l_prim], asset_name="concave_bracket", asset_provenance=prov)

    assert len(catalog.candidates) == 3
    assert [c.mode for c in catalog.candidates] == [
        ProxyMode.BOUNDING_BOX,
        ProxyMode.CONVEX_HULL,
        ProxyMode.MULTI_HULL,
    ]
    # Concave L-bracket recommends multi-hull with transparent explanation
    assert catalog.recommended_mode is ProxyMode.MULTI_HULL
    assert "concave" in catalog.recommendation_reason.lower()

    # Every candidate exposes volume difference, Hausdorff error, Korean disclosure label, and tool licenses
    for cand in catalog.candidates:
        assert cand.proxy.is_visual_mesh_used is False
        assert cand.proxy.mode_provenance.badge is Badge.DEFAULT
        assert "시각 메시 미사용" in cand.disclosure_label_ko
        assert len(cand.tool_licenses) >= 1
        for lic in cand.tool_licenses:
            check_spdx(lic.license_spdx, notes=lic.notes)

    # User explicitly picks CONVEX_HULL -> gets Badge.DECLARED with declared_by provenance
    chosen = catalog.select(ProxyMode.CONVEX_HULL, declared_by="Designer Kim")
    assert chosen.mode is ProxyMode.CONVEX_HULL
    assert chosen.badge is Badge.DECLARED
    assert chosen.mode_provenance.source.declared_by == "Designer Kim"
    assert chosen.badge_label_ko == "사용자 선언"

    # Box-like mesh recommends BOUNDING_BOX
    box_catalog = build_proxy_candidates(_normalized_box_glb(0.5, 0.3, 0.2))
    assert box_catalog.recommended_mode is ProxyMode.BOUNDING_BOX


def test_import_proxy_records_valid_spdx_tool_licenses_and_rejects_bad_licenses():
    norm = _normalized_cylinder_glb(0.2, 0.5)
    bbox = generate_collision_proxy(norm, config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX))
    hull = generate_collision_proxy(norm, config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL))
    multi = generate_collision_proxy(norm, config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL))

    # Bounding box does not invoke Qhull; convex hull and multi-hull record SciPy/Qhull license
    assert len(bbox.tool_licenses) == 1
    assert bbox.tool_licenses[0].license_spdx == "Apache-2.0"
    assert any("SciPy" in rec.tool_name and "Qhull" in rec.tool_name for rec in hull.tool_licenses)
    assert any("SciPy" in rec.tool_name and "Qhull" in rec.tool_name for rec in multi.tool_licenses)

    # Every tool license converts to a valid V5 CITE Provenance
    for rec in (*bbox.tool_licenses, *hull.tool_licenses, *multi.tool_licenses):
        check_spdx(rec.license_spdx, notes=rec.notes)
        p = rec.to_provenance()
        assert p.badge is Badge.CITE
        assert p.source.license == rec.license_spdx

    # Invalid / NC / NOASSERTION / undocumented LicenseRef tool licenses are rejected
    for bad_spdx in ("CC-BY-NC-4.0", "NOASSERTION", "UNKNOWN", "WTFPL", ""):
        with pytest.raises(CollisionProxyError):
            ToolLicenseRecord(
                tool_name="bad_decomposer",
                version="1.0",
                license_spdx=bad_spdx,
                url="https://example.org/tool",
                role="convex decomposition",
            )
    with pytest.raises(CollisionProxyError):
        ToolLicenseRecord(
            tool_name="custom_decomposer",
            version="1.0",
            license_spdx="LicenseRef-Custom-Tool",
            url="https://example.org/tool",
            role="convex decomposition",
            notes="",  # missing 'LicenseRef 사유: ...'
        )


# --- 4. Open/non-manifold meshes, coplanar sheets, vertex cap, determinism, validation ---------------------------


def test_import_proxy_open_mesh_and_coplanar_sheet_disclose_honestly():
    # Single flat square (2 triangles in z=0 plane): open non-manifold + coplanar
    flat_sheet = NormalizedPrimitive(
        name="flat_plate",
        positions=((0.0, 0.0, 0.0), (1.0, 0.0, 0.0), (1.0, 0.5, 0.0), (0.0, 0.5, 0.0)),
        normals=((0.0, 0.0, 1.0),) * 4,
        indices=(0, 1, 2, 0, 2, 3),
    )

    hull = generate_collision_proxy(
        [flat_sheet],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL),
        asset_name="flat_plate",
    )
    assert hull.metrics.mesh_is_closed_manifold is False
    assert hull.metrics.mesh_volume_reliable is False
    assert hull.metrics.mesh_volume_m3.badge is Badge.ESTIMATE
    assert hull.metrics.mesh_volume_m3.value == 0.0
    assert hull.metrics.proxy_volume_m3.value > 0.0
    assert "열린 곡면" in hull.metrics.disclosure_label_ko
    assert isinstance(hull.shapes[0], ConvexHullProxyShape)
    assert hull.shapes[0].was_thickened is True

    # Thickened hull still loads in MuJoCo without error
    model, _ = _compile_proxy_in_mujoco(hull)
    assert model.nmesh == 1


def test_import_proxy_enforces_vertex_cap_determinism_and_rejects_bad_inputs():
    # Sphere mesh has >1000 vertices; vertex cap must bound hull vertices and error shrinks monotonically with budget
    sphere_prim = _tess_to_primitive(tess.sphere(0.3), "ball")
    capped_16 = generate_collision_proxy(
        [sphere_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, max_vertices_per_hull=16),
        asset_name="ball",
    )
    capped_64 = generate_collision_proxy(
        [sphere_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, max_vertices_per_hull=64),
        asset_name="ball",
    )
    assert isinstance(capped_16.shapes[0], ConvexHullProxyShape)
    assert isinstance(capped_64.shapes[0], ConvexHullProxyShape)
    assert capped_16.shapes[0].vertex_count <= 16
    assert capped_64.shapes[0].vertex_count <= 64
    assert capped_16.metrics.hausdorff_distance_m.value < 0.08
    assert capped_64.metrics.hausdorff_distance_m.value < 0.025
    assert capped_64.metrics.hausdorff_distance_m.value < capped_16.metrics.hausdorff_distance_m.value

    # Determinism across repeated calls
    capped_again = generate_collision_proxy(
        [sphere_prim],
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, max_vertices_per_hull=16),
        asset_name="ball",
    )
    assert capped_16.proxy_sha256 == capped_again.proxy_sha256
    assert capped_16.to_dict() == capped_again.to_dict()
    assert capped_16.to_dict()["generator"] == GENERATOR

    # Invalid configs & empty inputs
    with pytest.raises(CollisionProxyError):
        ProxyGenerationConfig(max_hulls=0)
    with pytest.raises(CollisionProxyError):
        ProxyGenerationConfig(max_hulls=99)
    with pytest.raises(CollisionProxyError):
        ProxyGenerationConfig(concavity_threshold=-0.1)
    with pytest.raises(CollisionProxyError):
        ProxyGenerationConfig(max_vertices_per_hull=3)
    with pytest.raises(CollisionProxyError):
        ProxyGenerationConfig(hausdorff_samples=4)
    with pytest.raises(CollisionProxyError):
        generate_collision_proxy([])
