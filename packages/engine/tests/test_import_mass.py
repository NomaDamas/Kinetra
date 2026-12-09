"""L-02c (#184): Explicit mass declaration, V5 badges, proxy inertia, and verdict assumption table.

Tests verify:
1. Direct mass declaration (`MassDeclarationMode.DIRECT_MASS`):
   - Accepts badged `Quantity(..., unit=Unit.KG, badge=Badge.DECLARED, source=...)` or `DirectMassInput`
     or `mass_kg` + `declared_by`.
   - Always attaches `Badge.DECLARED` ("사용자 선언"), never infers from visual mesh (`is_inferred_from_visual_mesh is False`),
     and computes exact analytic inertia for box proxies (including rotated boxes) and exact polyhedral inertia
     for convex hull and multi-hull proxies.
2. Material / density × collision proxy volume (`MassDeclarationMode.MATERIAL_DENSITY`):
   - Catalog material (`material_id="al6061-t6"`, `"steel-a36"`, `"ti-6al-4v"`, etc. from `load_material_catalog()`):
     mass = catalog density × collision proxy volume (NEVER visual mesh volume), declared mass carries
     `Badge.DECLARED` for the assumption table while recording `density_input_badge == Badge.CITE`, plus
     explicit collision-proxy approximation disclosure (including volume difference vs. visual mesh).
   - Explicitly badged `Badge.ESTIMATE` density `Quantity` (e.g. estimated composite/foam density):
     carries `density_input_badge == Badge.ESTIMATE`, declared mass carries `Badge.DECLARED`, and discloses
     the proxy approximation.
   - Explicitly badged `Badge.DECLARED` custom density `Quantity`: works cleanly.
   - Concave L-bracket proves mass uses proxy volume (not visual mesh volume) and discloses the exact volume
     overestimation percentage; open/non-manifold mesh discloses unreliable mesh volume honestly.
3. Positive-definite inertia tensor & physical accuracy:
   - Analytic verification against closed-form box inertia `m(b^2+c^2)/12` on both `BoxProxyShape` and
     `ConvexHullProxyShape` (Qhull polytope of a box), including off-origin shifted boxes (parallel-axis theorem
     & numerical stability far from origin).
   - Multi-hull L-bracket inertia verified against exact hand-calculated two-box composite COM and parallel-axis
     inertia tensor (including non-zero off-diagonal `Ixy` / `Ixz` / `Iyz`).
   - Principal moments strictly positive and satisfy triangle inequality `I_1 + I_2 >= I_3`.
   - MuJoCo 4.0.0 compatibility: `to_mujoco_body_xml` compiles cleanly under `<compiler angle="radian" inertiafromgeom="false"/>`
     and executes `mj_forward` / `mj_step` with exact `body_mass` and `body_ipos` matching the declaration.
4. Verdict assumption-table integration (DoD of #184):
   - `to_assumption()` produces a `kinetra_core.Assumption` with `value.badge is Badge.DECLARED` and
     `value.unit is Unit.KG`.
   - `attach_to_assumption_table()` inserts declared mass rows into `AssumptionTable` and propagates cleanly
     through `verdict_assumption_table(table, load_body("earth"), design)` so declared imported mass appears
     in the verdict assumption table on Earth, Mars, and Moon (zero hardcoded gravity literals).
   - Optional companion density row (`include_density_row=True`) preserves the material's `Badge.CITE` / `Badge.ESTIMATE`.
5. Strict validation & rejection guards:
   - Missing mass/material (attempting silent inference from visual mesh) raises `ImportMassError`.
   - Raw `NormalizedGlbResult` / visual mesh without an `ImportedCollisionProxy` raises `ImportMassError`.
   - Zero, negative, NaN, inf, bool mass or density raises `ImportMassError`.
   - Unbadged bare `mass_kg` without `declared_by`, or non-`Quantity` `direct_mass`/`density`, raises `ImportMassError`.
   - Disallowed badges (`Badge.SIM`, `Badge.DEFAULT`, `Badge.CITE` on direct mass; `Badge.SIM`, `Badge.DEFAULT`
     on density) raise `ImportMassError`.
   - Providing both direct mass and material/density simultaneously raises `ImportMassError`.
   - Unknown catalog `material_id`, mismatched `proxy_sha256` in `to_mujoco_body_xml`, reserved planet/engine
     assumption keys (`gravity`, `ground_friction`, `break_load_window`) all raise `ImportMassError`.
6. Determinism & JSON serialization:
   - Identical inputs produce byte-identical `declaration_sha256` and `to_dict()` JSON output.
"""

from __future__ import annotations

import json
import math
import struct
from datetime import datetime, timezone
from typing import Sequence

import mujoco
import pytest

from kinetra_core import (
    Assumption,
    AssumptionTable,
    BADGE_LABEL_KO,
    Badge,
    COORDINATE_FRAME,
    Confidence,
    Density,
    DesignSpec,
    FixedDistribution,
    Material,
    Provenance,
    Quantity,
    Quaternion,
    Source,
    UniformDistribution,
    Unit,
    load_body,
    load_material_catalog,
    verdict_assumption_table,
)
from kinetra_engine.parts import _tessellate as tess
from kinetra_engine.parts.glb_import import (
    AssetLicenseProvenance,
    NormalizationConfig,
    NormalizedGlbResult,
    NormalizedPrimitive,
    SourceUnit,
    UpAxis,
    normalize_glb,
)
from kinetra_engine.parts.import_mass import (
    ASSUMPTION_LABEL_PREFIX_KO,
    DirectMassInput,
    GENERATOR,
    IMPORT_MASS_SCHEMA_VERSION,
    ImportMassError,
    ImportedPartMassDeclaration,
    MassDeclarationMode,
    MaterialDensityInput,
    attach_to_assumption_table,
    declare_import_mass,
)
from kinetra_engine.parts.import_proxy import (
    BoxProxyShape,
    ImportedCollisionProxy,
    ProxyGenerationConfig,
    ProxyMode,
    generate_collision_proxy,
)


# --- Mesh & proxy fixture helpers --------------------------------------------------------------------------------


def _pad4(b: bytes, fill: bytes) -> bytes:
    return b + fill * (-len(b) % 4)


def _mesh_to_glb(
    positions: Sequence[tuple[float, float, float]],
    normals: Sequence[tuple[float, float, float]],
    indices: Sequence[int],
    *,
    name: str = "fixture_mesh",
) -> bytes:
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
        "asset": {"version": "2.0", "generator": "test_import_mass_fixture"},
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
    json_bytes = _pad4(json.dumps(doc, separators=(",", ":")).encode("utf-8"), b" ")
    total = 12 + 8 + len(json_bytes) + 8 + len(payload)
    return (
        struct.pack("<III", 0x46546C67, 2, total)
        + struct.pack("<II", len(json_bytes), 0x4E4F534A)
        + json_bytes
        + struct.pack("<II", len(payload), 0x004E4942)
        + payload
    )


def _box_mesh(
    sx: float,
    sy: float,
    sz: float,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
) -> tuple[list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]:
    mesh = tess.box(sx, sy, sz)
    ox, oy, oz = offset
    pos = [
        (mesh.positions[k] + ox, mesh.positions[k + 1] + oy, mesh.positions[k + 2] + oz)
        for k in range(0, len(mesh.positions), 3)
    ]
    nor = [
        (mesh.normals[k], mesh.normals[k + 1], mesh.normals[k + 2])
        for k in range(0, len(mesh.normals), 3)
    ]
    return pos, nor, list(mesh.indices)


def _merge_meshes(
    parts: Sequence[tuple[list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]],
) -> tuple[list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]:
    pos: list[tuple[float, float, float]] = []
    nor: list[tuple[float, float, float]] = []
    idx: list[int] = []
    for p, n, i in parts:
        base = len(pos)
        pos.extend(p)
        nor.extend(n)
        idx.extend(k + base for k in i)
    return pos, nor, idx


def _make_provenance(name: str = "imported_chassis") -> AssetLicenseProvenance:
    return AssetLicenseProvenance(
        asset_name=name,
        origin="Kinetra L-02c synthetic fixture",
        author="Kinetra Fixture Author",
        license_spdx="CC0-1.0",
        url="https://example.org/kinetra-fixture/chassis.glb",
    )


def _normalized_box(
    sx: float = 0.4,
    sy: float = 0.2,
    sz: float = 0.1,
    *,
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0),
    name: str = "chassis_block",
) -> NormalizedGlbResult:
    pos, nor, idx = _box_mesh(sx, sy, sz, offset=offset)
    glb = _mesh_to_glb(pos, nor, idx, name=name)
    return normalize_glb(
        glb,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Z_UP),
        provenance=_make_provenance(name),
    )


def _normalized_l_bracket(name: str = "l_bracket") -> NormalizedGlbResult:
    """Closed 2-manifold extruded concave L-bracket in Kinetra +Z-up metres:
    - Arm A: [0.0, 1.0] x [0.0, 0.2] x [0.0, 0.2] -> volume = 0.04 m^3, center = (0.5, 0.1, 0.1)
    - Arm B: [0.0, 0.2] x [0.2, 1.0] x [0.0, 0.2] -> volume = 0.032 m^3, center = (0.1, 0.6, 0.1)
    Total true volume = 0.072 m^3; AABB volume = 0.20 m^3 (+177.8% overestimation).
    """
    poly = [
        (0.0, 0.0),  # 0
        (1.0, 0.0),  # 1
        (1.0, 0.2),  # 2
        (0.2, 0.2),  # 3 (re-entrant concave corner)
        (0.2, 1.0),  # 4
        (0.0, 1.0),  # 5
    ]
    z0, z1 = 0.0, 0.2
    pos: list[tuple[float, float, float]] = [(x, y, z0) for x, y in poly] + [(x, y, z1) for x, y in poly]
    nor: list[tuple[float, float, float]] = [(0.0, 0.0, -1.0)] * 6 + [(0.0, 0.0, 1.0)] * 6
    # Bottom (-Z) and top (+Z) caps
    tris: list[tuple[int, int, int]] = [
        (0, 2, 1), (0, 3, 2), (0, 4, 3), (0, 5, 4),
        (6, 7, 8), (6, 8, 9), (6, 9, 10), (6, 10, 11),
    ]
    n = len(poly)
    for i in range(n):
        j = (i + 1) % n
        tris.append((i, j, n + j))
        tris.append((i, n + j, n + i))
    idx = [k for t in tris for k in t]
    glb = _mesh_to_glb(pos, nor, idx, name=name)
    return normalize_glb(
        glb,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Z_UP),
        provenance=_make_provenance(name),
    )


def _open_sheet_primitive(name: str = "open_sheet") -> NormalizedPrimitive:
    """Non-manifold open quad (2 triangles) whose closed mesh volume is unreliable."""
    positions = (
        (0.0, 0.0, 0.0),
        (0.5, 0.0, 0.0),
        (0.5, 0.4, 0.0),
        (0.0, 0.4, 0.0),
    )
    normals = ((0.0, 0.0, 1.0),) * 4
    indices = (0, 1, 2, 0, 2, 3)
    return NormalizedPrimitive(name=name, positions=positions, normals=normals, indices=indices)


def _declared_mass_qty(kg: float, *, by: str = "alice@kinetra.dev", ref: str = "Digital scale measurement") -> Quantity:
    return Quantity(
        value=float(kg),
        unit=Unit.KG,
        badge=Badge.DECLARED,
        source=Source(
            ref=ref,
            declared_by=by,
            declared_at=datetime(2026, 12, 9, 9, 0, tzinfo=timezone.utc),
        ),
    )


def _empty_design() -> DesignSpec:
    return DesignSpec(parts=(), materials=(), instances=(), joints=(), actuators=())


# --- 1. Direct mass declaration & exact inertia verification -----------------------------------------------------


def test_direct_mass_on_bounding_box_matches_closed_form_inertia():
    sx, sy, sz = 0.6, 0.4, 0.2
    offset = (0.3, -0.2, 0.5)
    norm = _normalized_box(sx, sy, sz, offset=offset, name="rover_deck")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="alice"),
    )

    m = 4.5
    decl = declare_import_mass(proxy, direct_mass=_declared_mass_qty(m))

    assert decl.mode is MassDeclarationMode.DIRECT_MASS
    assert decl.mass_badge is Badge.DECLARED
    assert decl.declared_mass.badge is Badge.DECLARED
    assert decl.declared_mass.unit is Unit.KG
    assert decl.badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED] == "사용자 선언"
    assert decl.is_inferred_from_visual_mesh is False
    assert decl.material_id is None
    assert decl.material_name is None
    assert decl.density_input_badge is Badge.DECLARED
    assert decl.mass_kg == pytest.approx(m, rel=1e-12)

    expected_vol = sx * sy * sz
    assert decl.proxy_volume_m3.value == pytest.approx(expected_vol, rel=1e-6)
    assert decl.effective_density.value == pytest.approx(m / expected_vol, rel=1e-6)
    assert decl.effective_density.badge is Badge.DECLARED

    # COM matches box center
    assert decl.center_of_mass.x == pytest.approx(offset[0], abs=1e-5)
    assert decl.center_of_mass.y == pytest.approx(offset[1], abs=1e-5)
    assert decl.center_of_mass.z == pytest.approx(offset[2], abs=1e-5)

    # Exact closed-form box inertia about COM: Ixx = m(sy^2 + sz^2)/12, etc.
    exp_ixx = m * (sy * sy + sz * sz) / 12.0
    exp_iyy = m * (sx * sx + sz * sz) / 12.0
    exp_izz = m * (sx * sx + sy * sy) / 12.0
    assert decl.inertia.ixx == pytest.approx(exp_ixx, rel=1e-5)
    assert decl.inertia.iyy == pytest.approx(exp_iyy, rel=1e-5)
    assert decl.inertia.izz == pytest.approx(exp_izz, rel=1e-5)
    assert abs(decl.inertia.ixy) < 1e-12
    assert abs(decl.inertia.ixz) < 1e-12
    assert abs(decl.inertia.iyz) < 1e-12

    lo, mid, hi = decl.principal_moments_kg_m2
    assert 0.0 < lo <= mid <= hi
    assert lo + mid >= hi - 1e-12
    assert "사용자 선언 질량" in decl.disclosure_label_ko
    assert "시각 메시 추론 미사용" in decl.disclosure_label_ko


def test_direct_mass_shorthand_with_declared_by_and_convex_hull_exact_inertia():
    """Exact tetrahedral inertia of a convex hull box far from origin matches analytic box inertia."""
    sx, sy, sz = 0.5, 0.3, 0.2
    offset = (12.5, -8.25, 4.75)  # far from origin to test numerical stability
    norm = _normalized_box(sx, sy, sz, offset=offset, name="offset_hull")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, declared_by="bob"),
    )

    m = 3.2
    decl = declare_import_mass(
        proxy,
        mass_kg=m,
        declared_by="bob@kinetra.dev",
        source_ref="Weighed on lab balance before assembly",
    )

    assert decl.mode is MassDeclarationMode.DIRECT_MASS
    assert decl.declared_mass.badge is Badge.DECLARED
    assert decl.declared_mass.source.declared_by == "bob@kinetra.dev"
    assert decl.mass_kg == pytest.approx(m, rel=1e-12)
    assert decl.proxy_volume_m3.value == pytest.approx(sx * sy * sz, rel=1e-5)

    assert decl.center_of_mass.x == pytest.approx(offset[0], abs=1e-5)
    assert decl.center_of_mass.y == pytest.approx(offset[1], abs=1e-5)
    assert decl.center_of_mass.z == pytest.approx(offset[2], abs=1e-5)

    exp_ixx = m * (sy * sy + sz * sz) / 12.0
    exp_iyy = m * (sx * sx + sz * sz) / 12.0
    exp_izz = m * (sx * sx + sy * sy) / 12.0
    assert decl.inertia.ixx == pytest.approx(exp_ixx, rel=1e-4)
    assert decl.inertia.iyy == pytest.approx(exp_iyy, rel=1e-4)
    assert decl.inertia.izz == pytest.approx(exp_izz, rel=1e-4)
    assert abs(decl.inertia.ixy) < 1e-6
    assert abs(decl.inertia.ixz) < 1e-6
    assert abs(decl.inertia.iyz) < 1e-6


def test_rotated_box_proxy_inertia_rotates_correctly():
    """A 90-degree Z-rotated BoxProxyShape swaps Ixx and Iyy cleanly."""
    # Construct a proxy with a 90-deg Z rotation on a BoxProxyShape
    norm = _normalized_box(0.4, 0.2, 0.1, name="rot_box")
    base_proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="alice"),
    )
    rot_q = Quaternion(x=0.0, y=0.0, z=math.sqrt(0.5), w=math.sqrt(0.5))
    rot_box = BoxProxyShape(
        id="bbox_rot",
        center=(0.0, 0.0, 0.0),
        size=(0.4, 0.2, 0.1),
        orientation=rot_q,
        volume_m3=0.4 * 0.2 * 0.1,
    )
    rot_proxy = ImportedCollisionProxy(
        asset_name=base_proxy.asset_name,
        source_mesh_sha256=base_proxy.source_mesh_sha256,
        proxy_sha256=base_proxy.proxy_sha256,
        mode=base_proxy.mode,
        mode_provenance=base_proxy.mode_provenance,
        shapes=(rot_box,),
        metrics=base_proxy.metrics,
        tool_licenses=base_proxy.tool_licenses,
        asset_provenance=base_proxy.asset_provenance,
        bounds_m=base_proxy.bounds_m,
    )

    m = 2.0
    decl = declare_import_mass(rot_proxy, direct_mass=DirectMassInput(mass=_declared_mass_qty(m)))
    # Local X (0.4) became world Y, local Y (0.2) became world -X
    assert decl.inertia.ixx == pytest.approx(m * (0.4**2 + 0.1**2) / 12.0, rel=1e-9)
    assert decl.inertia.iyy == pytest.approx(m * (0.2**2 + 0.1**2) / 12.0, rel=1e-9)
    assert decl.inertia.izz == pytest.approx(m * (0.4**2 + 0.2**2) / 12.0, rel=1e-9)


# --- 2. Material / density x proxy volume declaration & approximation disclosures --------------------------------


def test_catalog_material_density_times_proxy_volume_with_cite_and_declared_badges():
    catalog = load_material_catalog()
    al_entry = catalog.get("al6061-t6")
    rho_al = al_entry.material.density.value

    norm = _normalized_box(0.5, 0.2, 0.1, name="al_beam")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="engineer"),
    )

    decl = declare_import_mass(
        proxy,
        material_id="al6061-t6",
        declared_by="engineer@kinetra.dev",
    )

    expected_vol = 0.5 * 0.2 * 0.1
    expected_mass = rho_al * expected_vol

    assert decl.mode is MassDeclarationMode.MATERIAL_DENSITY
    assert decl.material_id == "al6061-t6"
    assert decl.material_name == al_entry.material.name
    # Mass is user-declared (choosing material x proxy for an unknown imported asset)
    assert decl.mass_badge is Badge.DECLARED
    assert decl.declared_mass.badge is Badge.DECLARED
    assert decl.declared_mass.value == pytest.approx(expected_mass, rel=1e-5)
    # Input material density keeps its Badge.CITE provenance from the catalog
    assert decl.density_input_badge is Badge.CITE
    assert decl.effective_density.badge is Badge.CITE
    assert decl.effective_density.value == pytest.approx(rho_al, rel=1e-12)
    assert Badge.DECLARED in decl.input_badges
    assert Badge.CITE in decl.input_badges
    assert decl.is_inferred_from_visual_mesh is False
    assert "인용" in decl.disclosure_label_ko
    assert "충돌 프록시" in decl.disclosure_label_ko
    assert any("approximation disclosure" in a for a in decl.assumptions)


def test_estimated_density_quantity_keeps_estimate_badge_and_discloses_approximation():
    est_density = Quantity(
        value=480.0,
        unit=Unit.KG_PER_M3,
        badge=Badge.ESTIMATE,
        source=Source(ref="Estimated hollow 3D-printed PLA shell effective bulk density (40% infill)"),
    )
    norm = _normalized_box(0.2, 0.2, 0.2, name="printed_shell")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, declared_by="maker"),
    )

    decl = declare_import_mass(
        proxy,
        density=est_density,
        declared_by="maker@kinetra.dev",
    )

    assert decl.mode is MassDeclarationMode.MATERIAL_DENSITY
    assert decl.material_id is None
    assert decl.declared_mass.badge is Badge.DECLARED
    assert decl.density_input_badge is Badge.ESTIMATE
    assert decl.effective_density.badge is Badge.ESTIMATE
    assert decl.mass_kg == pytest.approx(480.0 * (0.2**3), rel=1e-5)
    assert Badge.ESTIMATE in decl.input_badges
    assert Badge.DECLARED in decl.input_badges
    assert "추정" in decl.disclosure_label_ko


def test_concave_l_bracket_uses_proxy_volume_not_visual_mesh_and_discloses_error():
    """On a concave L-bracket, bounding-box proxy volume is ~0.20 m^3 while visual mesh is ~0.072 m^3.
    Material x proxy mass MUST equal density * proxy_volume (and clearly disclose the proxy volume error),
    while multi-hull decomposition produces tighter mass and accurate off-diagonal inertia."""
    norm = _normalized_l_bracket(name="l_bracket")
    bbox_proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )
    multi_proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL, max_hulls=4, declared_by="eng"),
    )

    al_mat = load_material_catalog().get("al6061-t6").material
    decl_bbox = declare_import_mass(
        bbox_proxy,
        material_density=MaterialDensityInput(material=al_mat, declared_by="eng"),
    )
    decl_multi = declare_import_mass(
        multi_proxy,
        material_density=MaterialDensityInput(material=al_mat, declared_by="eng"),
    )

    # Bounding box uses bbox proxy volume (~0.20 m^3), NOT visual mesh volume (~0.072 m^3)
    assert decl_bbox.proxy_volume_m3.value == pytest.approx(0.20, rel=1e-4)
    assert decl_bbox.mass_kg == pytest.approx(al_mat.density.value * 0.20, rel=1e-4)
    assert "프록시 부피 오차" in decl_bbox.disclosure_label_ko
    assert decl_bbox.mass_kg > decl_multi.mass_kg * 2.0

    # Multi-hull on L-bracket stays within the 5% concavity threshold of true volume (0.072 m^3),
    # computes exact mass = rho * sum(hull volumes), and produces non-zero off-diagonal Ixy.
    rho = al_mat.density.value
    sum_hull_vol = sum(s.volume_m3 for s in multi_proxy.shapes)
    assert decl_multi.proxy_volume_m3.value == pytest.approx(sum_hull_vol, rel=1e-5)
    assert decl_multi.proxy_volume_m3.value == pytest.approx(0.072, rel=0.05)
    assert decl_multi.mass_kg == pytest.approx(rho * sum_hull_vol, rel=1e-5)
    assert len(decl_multi.shape_contributions) == multi_proxy.shape_count
    assert decl_multi.inertia.ixy > 1.0  # L-bracket mass sits in (+X,-Y) and (-X,+Y) quadrants about COM -> Ixy > 0


def test_exact_two_box_composite_parallel_axis_inertia_and_off_diagonal_terms():
    """Exact hand-computed verification of parallel-axis composition & off-diagonal Ixy/Ixz/Iyz."""
    base_proxy = generate_collision_proxy(
        _normalized_box(1.0, 1.0, 0.2, name="two_arm_composite"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )
    box_a = BoxProxyShape(id="arm_a", center=(0.5, 0.1, 0.1), size=(1.0, 0.2, 0.2), volume_m3=0.04)
    box_b = BoxProxyShape(id="arm_b", center=(0.1, 0.6, 0.1), size=(0.2, 0.8, 0.2), volume_m3=0.032)
    composite_proxy = ImportedCollisionProxy(
        asset_name="two_arm_composite",
        source_mesh_sha256=base_proxy.source_mesh_sha256,
        proxy_sha256=base_proxy.proxy_sha256,
        mode=ProxyMode.MULTI_HULL,
        mode_provenance=base_proxy.mode_provenance,
        shapes=(box_a, box_b),
        metrics=base_proxy.metrics,
        tool_licenses=base_proxy.tool_licenses,
        asset_provenance=base_proxy.asset_provenance,
        bounds_m=base_proxy.bounds_m,
    )

    al_mat = load_material_catalog().get("al6061-t6").material
    decl = declare_import_mass(composite_proxy, material=al_mat, declared_by="eng")

    rho = al_mat.density.value
    m_a, m_b = rho * 0.04, rho * 0.032
    m_tot = m_a + m_b
    com_x = (m_a * 0.5 + m_b * 0.1) / m_tot
    com_y = (m_a * 0.1 + m_b * 0.6) / m_tot
    com_z = (m_a * 0.1 + m_b * 0.1) / m_tot

    def _box_i(m_i: float, sx: float, sy: float, sz: float, c_i: tuple[float, float, float]) -> tuple[float, ...]:
        dx, dy, dz = c_i[0] - com_x, c_i[1] - com_y, c_i[2] - com_z
        return (
            m_i * (sy * sy + sz * sz) / 12.0 + m_i * (dy * dy + dz * dz),
            m_i * (sx * sx + sz * sz) / 12.0 + m_i * (dx * dx + dz * dz),
            m_i * (sx * sx + sy * sy) / 12.0 + m_i * (dx * dx + dy * dy),
            -m_i * dx * dy,
            -m_i * dx * dz,
            -m_i * dy * dz,
        )

    ia = _box_i(m_a, 1.0, 0.2, 0.2, (0.5, 0.1, 0.1))
    ib = _box_i(m_b, 0.2, 0.8, 0.2, (0.1, 0.6, 0.1))
    exp_i = tuple(ia[k] + ib[k] for k in range(6))

    assert decl.proxy_volume_m3.value == pytest.approx(0.072, rel=1e-12)
    assert decl.mass_kg == pytest.approx(m_tot, rel=1e-12)
    assert decl.center_of_mass.x == pytest.approx(com_x, rel=1e-12)
    assert decl.center_of_mass.y == pytest.approx(com_y, rel=1e-12)
    assert decl.center_of_mass.z == pytest.approx(com_z, rel=1e-12)
    assert decl.inertia.ixx == pytest.approx(exp_i[0], rel=1e-12)
    assert decl.inertia.iyy == pytest.approx(exp_i[1], rel=1e-12)
    assert decl.inertia.izz == pytest.approx(exp_i[2], rel=1e-12)
    assert decl.inertia.ixy == pytest.approx(exp_i[3], rel=1e-12)
    assert abs(exp_i[3]) > 1.0
    assert abs(decl.inertia.ixz) < 1e-12
    assert abs(decl.inertia.iyz) < 1e-12


def test_open_non_manifold_mesh_discloses_unreliable_mesh_volume():
    sheet = _open_sheet_primitive()
    proxy = generate_collision_proxy(
        (sheet,),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
        asset_name="open_canopy",
    )
    assert proxy.metrics.mesh_volume_reliable is False

    decl = declare_import_mass(proxy, material_id="pom-delrin-150", declared_by="eng")
    assert decl.mass_kg > 0.0
    assert decl.declared_mass.badge is Badge.DECLARED
    assert "비다양체/열림" in decl.disclosure_label_ko
    assert any("open/non-manifold" in a for a in decl.assumptions)


# --- 3. Verdict assumption table integration (DoD of #184) -------------------------------------------------------


@pytest.mark.parametrize("planet_id", ["earth", "mars", "moon"])
def test_declared_mass_enters_verdict_assumption_table_for_both_modes(planet_id: str):
    """DoD: both direct mass and density x proxy volume enter the verdict assumption table as Badge.DECLARED."""
    box_a = _normalized_box(0.4, 0.3, 0.2, name="cargo_box")
    proxy_a = generate_collision_proxy(
        box_a,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="founder"),
    )
    decl_direct = declare_import_mass(
        proxy_a,
        direct_mass=_declared_mass_qty(12.5, by="founder"),
    )

    box_b = _normalized_box(0.3, 0.2, 0.1, name="ti_bracket")
    proxy_b = generate_collision_proxy(
        box_b,
        config=ProxyGenerationConfig(mode=ProxyMode.CONVEX_HULL, declared_by="founder"),
    )
    decl_mat = declare_import_mass(
        proxy_b,
        material_id="ti-6al-4v",
        declared_by="founder",
    )

    table = attach_to_assumption_table(
        AssumptionTable(),
        (decl_direct, decl_mat),
        include_density_row=True,
    )
    verdict_table = verdict_assumption_table(table, load_body(planet_id), _empty_design())

    # Direct mass row is in verdict assumption table with Badge.DECLARED
    row_a = verdict_table.row(decl_direct.assumption_key)
    assert row_a.value.badge is Badge.DECLARED
    assert row_a.value.unit is Unit.KG
    assert row_a.value.value == pytest.approx(12.5)
    assert row_a.confidence is Confidence.MED
    assert ASSUMPTION_LABEL_PREFIX_KO in row_a.label
    assert "직접 입력" in row_a.label

    # Density x proxy mass row is in verdict assumption table with Badge.DECLARED
    row_b = verdict_table.row(decl_mat.assumption_key)
    assert row_b.value.badge is Badge.DECLARED
    assert row_b.value.unit is Unit.KG
    assert row_b.value.value == pytest.approx(decl_mat.mass_kg)
    assert row_b.confidence is Confidence.LOW  # proxy volume approximation
    assert "ti-6al-4v" in row_b.label

    # Companion material density row preserves Badge.CITE from catalog
    row_b_rho = verdict_table.row(f"{decl_mat.assumption_key}_density")
    assert row_b_rho.value.badge is Badge.CITE
    assert row_b_rho.value.unit is Unit.KG_PER_M3
    assert row_b_rho.value.value == pytest.approx(load_material_catalog().get("ti-6al-4v").material.density.value)

    # Planet ground_friction row remains intact ahead of project rows
    assert verdict_table.row("ground_friction").editable is False


def test_attach_to_assumption_table_preserves_unrelated_rows_and_handles_updates():
    existing_row = Assumption(
        key="payload_drag_margin",
        label="Payload drag safety factor",
        value=Quantity(
            value=1.2,
            unit=Unit.ONE,
            badge=Badge.DECLARED,
            source=Source(ref="Founder design margin", declared_by="founder"),
        ),
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.MED,
    )
    base_table = AssumptionTable(assumptions=(existing_row,))

    proxy = generate_collision_proxy(
        _normalized_box(0.2, 0.2, 0.2, name="sensor_pod"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="founder"),
    )
    decl_1 = declare_import_mass(proxy, mass_kg=1.5, declared_by="founder")
    decl_2 = declare_import_mass(proxy, mass_kg=2.25, declared_by="founder")

    t1 = attach_to_assumption_table(base_table, decl_1)
    assert [a.key for a in t1.assumptions] == ["payload_drag_margin", decl_1.assumption_key]
    assert t1.assumptions[1].value.value == pytest.approx(1.5)

    # Updating in place replaces the value without duplicating key
    t2 = attach_to_assumption_table(t1, decl_2, replace_existing=True)
    assert len(t2.assumptions) == 2
    assert t2.assumptions[1].value.value == pytest.approx(2.25)

    # replace_existing=False rejects duplicate key
    with pytest.raises(ImportMassError, match="already exists"):
        attach_to_assumption_table(t1, decl_2, replace_existing=False)


def test_to_assumption_supports_custom_uncertainty_distribution():
    proxy = generate_collision_proxy(
        _normalized_box(0.3, 0.3, 0.3, name="battery_pack"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="founder"),
    )
    decl = declare_import_mass(proxy, mass_kg=5.0, declared_by="founder")
    spread = UniformDistribution(
        kind="uniform",
        low=4.5,
        high=5.5,
        badge=Badge.DECLARED,
        source=Source(ref="Scale +/-10% tolerance", declared_by="founder"),
    )
    row = decl.to_assumption(distribution=spread)
    assert isinstance(row.distribution, UniformDistribution)
    assert row.distribution.low == 4.5
    assert row.distribution.high == 5.5


# --- 4. MuJoCo 4.0 integration with inertiafromgeom="false" ------------------------------------------------------


@pytest.mark.parametrize("mode", [ProxyMode.BOUNDING_BOX, ProxyMode.CONVEX_HULL, ProxyMode.MULTI_HULL])
def test_mujoco_compiles_and_steps_with_declared_inertial_and_inertiafromgeom_false(mode: ProxyMode):
    norm = _normalized_l_bracket(name=f"l_{mode.value}")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=mode, max_hulls=4, declared_by="eng"),
    )
    decl = declare_import_mass(proxy, material_id="al6061-t6", declared_by="eng")
    asset_xml, body_xml = decl.to_mujoco_body_xml(proxy, body_name="l_body")

    # Read planet gravity from data/bodies (never hardcode gravity literals!)
    earth = load_body("earth")
    g_val = earth.gravity.value

    mjcf = (
        "<mujoco model='l02c_test'>\n"
        f"  <option timestep='0.002' gravity='0 0 {-g_val!r}'/>\n"
        "  <compiler angle='radian' inertiafromgeom='false'/>\n"
        f"  <asset>\n{asset_xml}\n  </asset>\n"
        "  <worldbody>\n"
        "    <geom name='floor' type='plane' size='5 5 0.1' pos='0 0 -0.5'/>\n"
        f"    {body_xml}\n"
        "  </worldbody>\n"
        "</mujoco>\n"
    )
    model = mujoco.MjModel.from_xml_string(mjcf)
    data = mujoco.MjData(model)

    bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "l_body")
    assert bid > 0
    assert model.body_mass[bid] == pytest.approx(decl.mass_kg, rel=1e-6)
    assert tuple(model.body_ipos[bid]) == pytest.approx(
        (decl.center_of_mass.x, decl.center_of_mass.y, decl.center_of_mass.z), abs=1e-5
    )
    # MuJoCo principal inertia matches our Jacobi principal moments (sorted)
    mj_principal = sorted(float(v) for v in model.body_inertia[bid])
    assert mj_principal == pytest.approx(list(decl.principal_moments_kg_m2), rel=1e-5)

    # Step forward under gravity and verify finite physical motion
    mujoco.mj_forward(model, data)
    z0 = float(data.xpos[bid][2])
    for _ in range(50):
        mujoco.mj_step(model, data)
    assert all(math.isfinite(float(x)) for x in data.qpos)
    assert float(data.xpos[bid][2]) < z0


def test_mujoco_body_xml_rejects_mismatched_proxy():
    proxy_a = generate_collision_proxy(
        _normalized_box(0.4, 0.2, 0.1, name="part_a"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )
    proxy_b = generate_collision_proxy(
        _normalized_box(0.8, 0.2, 0.1, name="part_b"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )
    decl_a = declare_import_mass(proxy_a, mass_kg=2.0, declared_by="eng")
    with pytest.raises(ImportMassError, match="proxy_sha256 mismatch"):
        decl_a.to_mujoco_body_xml(proxy_b)


# --- 5. Strict validation & honesty guard tests ------------------------------------------------------------------


def test_rejects_missing_mass_or_silent_visual_mesh_inference():
    norm = _normalized_box(0.3, 0.3, 0.3, name="mystery_mesh")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )
    # Calling with no mass or material must fail (never infer silently!)
    with pytest.raises(ImportMassError, match="cannot be inferred silently"):
        declare_import_mass(proxy)

    # Passing raw NormalizedGlbResult (visual mesh without collision proxy) must fail
    with pytest.raises(ImportMassError, match="ImportedCollisionProxy"):
        declare_import_mass(norm, mass_kg=1.0, declared_by="eng")  # type: ignore[arg-type]


def test_rejects_zero_negative_nan_inf_bool_and_unbadged_mass():
    proxy = generate_collision_proxy(
        _normalized_box(0.2, 0.2, 0.2, name="guard_box"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )

    for bad_kg in (0.0, -1.0, -1e-9, float("nan"), float("inf"), float("-inf"), True, False):
        with pytest.raises(ImportMassError):
            declare_import_mass(proxy, mass_kg=bad_kg, declared_by="eng")

    # Bare mass_kg without declared_by attribution is rejected
    with pytest.raises(ImportMassError, match="declared_by"):
        declare_import_mass(proxy, mass_kg=2.5)

    # Bare unbadged float passed to direct_mass is rejected
    with pytest.raises(ImportMassError, match="badged"):
        declare_import_mass(proxy, direct_mass=2.5)  # type: ignore[arg-type]

    # DirectMassInput rejects zero/negative Quantity
    zero_q = Quantity(
        value=0.0,
        unit=Unit.KG,
        badge=Badge.DECLARED,
        source=Source(ref="Zero mass", declared_by="eng"),
    )
    with pytest.raises(ImportMassError, match="> 0 kg"):
        declare_import_mass(proxy, direct_mass=zero_q)

    neg_q = Quantity(
        value=-0.5,
        unit=Unit.KG,
        badge=Badge.DECLARED,
        source=Source(ref="Negative mass", declared_by="eng"),
    )
    with pytest.raises(ImportMassError, match="> 0 kg"):
        declare_import_mass(proxy, direct_mass=neg_q)


def test_rejects_wrong_badges_and_wrong_units():
    proxy = generate_collision_proxy(
        _normalized_box(0.2, 0.2, 0.2, name="badge_guard"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )

    # Direct mass cannot be SIM, DEFAULT, ESTIMATE, or CITE — must be Badge.DECLARED
    for bad_badge, src in (
        (Badge.SIM, Source(ref="Engine guess")),
        (Badge.DEFAULT, Source(ref="Default mass guess")),
        (Badge.ESTIMATE, Source(ref="Mesh volume guess")),
        (Badge.CITE, Source(ref="Catalog sheet", locator="p. 1")),
    ):
        q = Quantity(value=3.0, unit=Unit.KG, badge=bad_badge, source=src)
        with pytest.raises(ImportMassError, match="declared"):
            declare_import_mass(proxy, direct_mass=q)

    # Direct mass with wrong unit (metres instead of kg) is rejected
    wrong_unit = Quantity(
        value=3.0,
        unit=Unit.M,
        badge=Badge.DECLARED,
        source=Source(ref="Wrong unit", declared_by="eng"),
    )
    with pytest.raises(ImportMassError, match="unit 'kg'"):
        declare_import_mass(proxy, direct_mass=wrong_unit)

    # Density cannot carry Badge.SIM or Badge.DEFAULT
    for bad_badge in (Badge.SIM, Badge.DEFAULT):
        bad_dens = Quantity(
            value=2700.0,
            unit=Unit.KG_PER_M3,
            badge=bad_badge,
            source=Source(ref="Engine default density"),
        )
        with pytest.raises(ImportMassError, match="cite.*estimate.*declared"):
            declare_import_mass(proxy, density=bad_dens, declared_by="eng")

    # Density with zero/negative value or wrong unit is rejected
    zero_dens = Quantity(
        value=0.0,
        unit=Unit.KG_PER_M3,
        badge=Badge.ESTIMATE,
        source=Source(ref="Zero density"),
    )
    with pytest.raises(ImportMassError, match="> 0"):
        declare_import_mass(proxy, density=zero_dens, declared_by="eng")

    # Bare float density is rejected
    with pytest.raises(ImportMassError, match="badged"):
        declare_import_mass(proxy, density=2700.0, declared_by="eng")  # type: ignore[arg-type]


def test_rejects_conflicting_inputs_unknown_material_and_reserved_keys():
    proxy = generate_collision_proxy(
        _normalized_box(0.2, 0.2, 0.2, name="conflict_box"),
        config=ProxyGenerationConfig(mode=ProxyMode.BOUNDING_BOX, declared_by="eng"),
    )

    # Both direct mass and material_id at once
    with pytest.raises(ImportMassError, match="not both"):
        declare_import_mass(proxy, mass_kg=1.0, material_id="al6061-t6", declared_by="eng")

    # Unknown catalog material id
    with pytest.raises(ImportMassError, match="unknown catalog material_id"):
        declare_import_mass(proxy, material_id="unobtanium-9000", declared_by="eng")

    # Reserved planet/engine assumption keys rejected
    for reserved in ("gravity", "ground_friction", "break_load_window"):
        with pytest.raises(ImportMassError, match="reserved"):
            declare_import_mass(proxy, mass_kg=1.0, declared_by="eng", assumption_key=reserved)

    # Proxy with is_visual_mesh_used=True rejected
    bad_proxy = ImportedCollisionProxy(
        asset_name=proxy.asset_name,
        source_mesh_sha256=proxy.source_mesh_sha256,
        proxy_sha256=proxy.proxy_sha256,
        mode=proxy.mode,
        mode_provenance=proxy.mode_provenance,
        shapes=proxy.shapes,
        metrics=proxy.metrics,
        tool_licenses=proxy.tool_licenses,
        asset_provenance=proxy.asset_provenance,
        bounds_m=proxy.bounds_m,
        is_visual_mesh_used=True,
    )
    with pytest.raises(ImportMassError, match="is_visual_mesh_used"):
        declare_import_mass(bad_proxy, mass_kg=1.0, declared_by="eng")


# --- 6. Determinism & JSON serialization -------------------------------------------------------------------------


def test_declaration_is_deterministic_and_json_serializable():
    norm = _normalized_l_bracket(name="det_bracket")
    proxy = generate_collision_proxy(
        norm,
        config=ProxyGenerationConfig(mode=ProxyMode.MULTI_HULL, max_hulls=4, declared_by="eng"),
    )

    d1 = declare_import_mass(proxy, material_id="steel-a36", declared_by="eng")
    d2 = declare_import_mass(proxy, material_id="steel-a36", declared_by="eng")

    assert d1.declaration_sha256 == d2.declaration_sha256
    assert d1.declaration_sha256.startswith("sha256:")
    assert len(d1.declaration_sha256) == len("sha256:") + 64

    payload = d1.to_dict()
    assert payload["schema_version"] == IMPORT_MASS_SCHEMA_VERSION
    assert payload["generator"] == GENERATOR
    assert payload["coordinate_frame"] == COORDINATE_FRAME
    assert payload["mass_badge"] == "declared"
    assert payload["badge_label_ko"] == "사용자 선언"
    assert payload["density_input_badge"] == "cite"
    assert payload["is_inferred_from_visual_mesh"] is False
    assert json.dumps(d1.to_dict(), sort_keys=True) == json.dumps(d2.to_dict(), sort_keys=True)
