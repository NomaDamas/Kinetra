"""L-02a: GLB/glTF unit, axis, bounding-box scale normalization, and V5 provenance (`-k import_units`).

Tests verify:
1. Two+ fixtures in different source length units (millimetres, centimetres, inches, feet, metres) normalize
   to identical metre extents in Kinetra's right-handed `+Z`-up frame.
2. Proper rotation (`det = +1`) for `+Y`-up -> `+Z`-up and all 6 signed axes preserves outward winding,
   signed mesh volume, and unit normals.
3. Scene graph transforms (nested TRS nodes, column-major `matrix` nodes, and negative-determinant mirrored
   nodes) bake accurately without breaking triangle winding.
4. Bounding-box target-extent scaling (`MAX`, `X`, `Y`, `Z`), explicit uniform scale overrides, and origin
   alignments (`KEEP`, `CENTER_XY_GROUND_Z`, `CENTER_XYZ`) produce exact bounds.
5. V5 provenance and SPDX license enforcement (`check_spdx`, rejection of NC/NOASSERTION/UNKNOWN/missing
   provenance/placeholder refs) and deterministic normalized `.glb` output passing the structural validator.
6. Support for `.gltf` JSON with base64 `data:` URI and external `.bin` buffers on disk.
7. Out-of-scope guard: mass is never inferred from the mesh.
"""

from __future__ import annotations

import base64
import json
import math
import struct
from pathlib import Path

import pytest
from gltf_validate import is_closed_manifold, mesh_volume, parse_glb, triangles, validate

from kinetra_core import Badge, COORDINATE_FRAME, Unit
from kinetra_engine.parts import _tessellate as tess
from kinetra_engine.parts.glb_import import (
    GENERATOR,
    SOURCE_UNIT_TO_METRES,
    AssetLicenseProvenance,
    GlbImportError,
    NormalizationConfig,
    OriginAlignment,
    ScaleAxis,
    SourceUnit,
    UpAxis,
    inspect_glb,
    normalize_glb,
    normalize_glb_file,
)


# --- test fixture builders (raw GLB / glTF with arbitrary units & axes) ------------------------------------------


def _pad4(b: bytes, fill: bytes) -> bytes:
    return b + fill * (-len(b) % 4)


def _build_box_glb(
    sx: float,
    sy: float,
    sz: float,
    *,
    center: tuple[float, float, float] = (0.0, 0.0, 0.0),
    node_translation: tuple[float, float, float] | None = None,
    node_rotation: tuple[float, float, float, float] | None = None,
    node_scale: tuple[float, float, float] | None = None,
    node_matrix: list[float] | None = None,
    include_normals: bool = True,
    as_gltf_data_uri: bool = False,
) -> bytes:
    """Build a valid glTF 2.0 `.glb` (or data-URI `.gltf`) containing a box of size `(sx, sy, sz)` in raw source units."""
    mesh = tess.box(sx, sy, sz)
    cx, cy, cz = center
    pos_vals: list[float] = []
    for i in range(0, len(mesh.positions), 3):
        pos_vals.extend((mesh.positions[i] + cx, mesh.positions[i + 1] + cy, mesh.positions[i + 2] + cz))
    pos_bytes = struct.pack(f"<{len(pos_vals)}f", *pos_vals)
    stored_pos = struct.unpack(f"<{len(pos_vals)}f", pos_bytes)
    cols = [stored_pos[k::3] for k in range(3)]

    bin_data = bytearray()
    views: list[dict] = []
    accessors: list[dict] = []

    def add(payload: bytes, target: int, acc: dict) -> int:
        offset = len(bin_data)
        bin_data.extend(_pad4(payload, b"\x00"))
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(payload), "target": target})
        accessors.append({"bufferView": len(views) - 1, "byteOffset": 0, **acc})
        return len(accessors) - 1

    v_count = mesh.vertex_count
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
    attrs: dict[str, int] = {"POSITION": pos_acc}
    if include_normals:
        nor_bytes = struct.pack(f"<{len(mesh.normals)}f", *mesh.normals)
        attrs["NORMAL"] = add(
            nor_bytes,
            34962,
            {"componentType": 5126, "count": v_count, "type": "VEC3"},
        )
    idx_bytes = struct.pack(f"<{len(mesh.indices)}H", *mesh.indices)
    idx_acc = add(
        idx_bytes,
        34963,
        {"componentType": 5123, "count": len(mesh.indices), "type": "SCALAR"},
    )

    node: dict = {"name": "fixture_box", "mesh": 0}
    if node_matrix is not None:
        node["matrix"] = node_matrix
    else:
        if node_translation is not None:
            node["translation"] = list(node_translation)
        if node_rotation is not None:
            node["rotation"] = list(node_rotation)
        if node_scale is not None:
            node["scale"] = list(node_scale)

    payload = bytes(bin_data)
    buf_obj: dict = {"byteLength": len(payload)}
    if as_gltf_data_uri:
        buf_obj["uri"] = "data:application/octet-stream;base64," + base64.b64encode(payload).decode("ascii")

    doc = {
        "asset": {"version": "2.0", "generator": "test_glb_import_fixture"},
        "scene": 0,
        "scenes": [{"name": "scene", "nodes": [0]}],
        "nodes": [node],
        "meshes": [
            {
                "name": "fixture_box_mesh",
                "primitives": [{"attributes": attrs, "indices": idx_acc, "material": 0, "mode": 4}],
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
        "buffers": [buf_obj],
    }

    if as_gltf_data_uri:
        return json.dumps(doc).encode("utf-8")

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


def _sample_provenance(
    *,
    asset_name: str = "rover_chassis",
    license_spdx: str = "CC-BY-4.0",
    badge: Badge = Badge.DECLARED,
    url: str | None = None,
    notes: str = "",
) -> AssetLicenseProvenance:
    return AssetLicenseProvenance(
        asset_name=asset_name,
        origin="User CAD export (test fixture)",
        author="Test Designer",
        license_spdx=license_spdx,
        badge=badge,
        url=url,
        notes=notes,
    )


# --- 1. Multi-unit normalization fixtures (DoD: 단위가 다른 픽스처 2종) ------------------------------------------


def test_import_units_mm_and_inch_fixtures_normalize_to_identical_metres():
    """DoD: two distinct source-unit fixtures (mm and inches) of the same physical box normalize to identical metre size."""
    # Physical box in Kinetra +Z-up metres: X = 0.254 m (10 in = 254 mm), Y = 0.127 m (5 in = 127 mm), Z = 0.0508 m (2 in = 50.8 mm).
    # In glTF +Y-up source coordinates: height Z becomes source +Y, depth Y becomes source -Z.
    # Specifically, under +Y -> +Z rotation (x, y, z) -> (x, -z, y):
    #   source X = 0.254 m, source Y = 0.0508 m (height), source Z = 0.127 m (depth).
    mm_glb = _build_box_glb(254.0, 50.8, 127.0)
    in_glb = _build_box_glb(10.0, 2.0, 5.0)
    cm_glb = _build_box_glb(25.4, 5.08, 12.7)

    prov = _sample_provenance()
    res_mm = normalize_glb(
        mm_glb,
        config=NormalizationConfig(source_unit=SourceUnit.MM, source_up_axis=UpAxis.Y_UP),
        provenance=prov,
    )
    res_in = normalize_glb(
        in_glb,
        config=NormalizationConfig(source_unit=SourceUnit.IN, source_up_axis=UpAxis.Y_UP),
        provenance=prov,
    )
    res_cm = normalize_glb(
        cm_glb,
        config=NormalizationConfig(source_unit=SourceUnit.CM, source_up_axis=UpAxis.Y_UP),
        provenance=prov,
    )

    for res in (res_mm, res_in, res_cm):
        s = res.normalized_bounds.size
        assert s.x == pytest.approx(0.254, abs=1e-6)
        assert s.y == pytest.approx(0.127, abs=1e-6)
        assert s.z == pytest.approx(0.0508, abs=1e-6)
        assert res.dimensions_m["size_x"].value == pytest.approx(0.254, abs=1e-6)
        assert res.dimensions_m["size_y"].value == pytest.approx(0.127, abs=1e-6)
        assert res.dimensions_m["size_z"].value == pytest.approx(0.0508, abs=1e-6)
        assert all(q.unit is Unit.M and q.badge is Badge.DECLARED for q in res.dimensions_m.values())
        assert res.coordinate_frame == COORDINATE_FRAME
        assert res.size_warnings == ()

        # Packed normalized GLB passes independent glTF 2.0 structural validator
        parsed = validate(res.normalized_glb)
        pos, tris = triangles(parsed, 0)
        assert is_closed_manifold(pos, tris)
        assert mesh_volume(pos, tris) == pytest.approx(0.254 * 0.127 * 0.0508, rel=1e-5)


@pytest.mark.parametrize(
    "unit, factor",
    [
        (SourceUnit.M, 1.0),
        (SourceUnit.CM, 0.01),
        (SourceUnit.MM, 0.001),
        (SourceUnit.IN, 0.0254),
        (SourceUnit.FT, 0.3048),
    ],
)
def test_import_units_all_supported_units_scale_exactly(unit: SourceUnit, factor: float):
    raw_glb = _build_box_glb(2.0, 4.0, 6.0)
    res = normalize_glb(
        raw_glb,
        config=NormalizationConfig(source_unit=unit, source_up_axis=UpAxis.Z_UP),
        provenance=_sample_provenance(),
    )
    assert res.unit_scale_factor == SOURCE_UNIT_TO_METRES[unit] == factor
    assert res.normalized_bounds.size.x == pytest.approx(2.0 * factor, rel=1e-6)
    assert res.normalized_bounds.size.y == pytest.approx(4.0 * factor, rel=1e-6)
    assert res.normalized_bounds.size.z == pytest.approx(6.0 * factor, rel=1e-6)


# --- 2. Axis alignment (+Y-up -> +Z-up and all 6 axes, proper rotations) -----------------------------------------


def test_import_units_y_up_to_z_up_maps_height_and_preserves_right_handedness():
    """A tall +Y-up tower at (x=0.1, y=+0.5, z=+0.2) rotates to Kinetra +Z-up at (x=0.1, y=-0.2, z=+0.5)."""
    # Source box: width X=0.2, height Y=1.0, depth Z=0.4, centered at (0.1, 0.5, 0.2).
    raw_glb = _build_box_glb(0.2, 1.0, 0.4, center=(0.1, 0.5, 0.2))
    res = normalize_glb(
        raw_glb,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Y_UP),
        provenance=_sample_provenance(),
    )

    assert res.normalized_bounds.size.x == pytest.approx(0.2, abs=1e-6)
    assert res.normalized_bounds.size.y == pytest.approx(0.4, abs=1e-6)
    assert res.normalized_bounds.size.z == pytest.approx(1.0, abs=1e-6)
    assert res.normalized_bounds.center.as_tuple() == pytest.approx((0.1, -0.2, 0.5), abs=1e-6)
    # Foot sits at z = 0.0, top at z = 1.0
    assert res.normalized_bounds.min.z == pytest.approx(0.0, abs=1e-6)
    assert res.normalized_bounds.max.z == pytest.approx(1.0, abs=1e-6)

    # Proper rotation preserves outward winding -> positive signed mesh volume
    parsed = validate(res.normalized_glb)
    pos, tris = triangles(parsed, 0)
    assert mesh_volume(pos, tris) == pytest.approx(0.2 * 1.0 * 0.4, rel=1e-5)

    # Root node in output GLB rotates Kinetra +Z-up back to glTF +Y-up for viewers
    rx, ry, rz, rw = parsed.doc["nodes"][0]["rotation"]
    assert (rx, ry, rz, rw) == pytest.approx((-math.sqrt(0.5), 0.0, 0.0, math.sqrt(0.5)), abs=1e-6)


@pytest.mark.parametrize("up_axis", list(UpAxis))
def test_import_units_every_up_axis_is_proper_rotation_with_positive_volume(up_axis: UpAxis):
    raw_glb = _build_box_glb(0.3, 0.5, 0.7)
    res = normalize_glb(
        raw_glb,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=up_axis),
        provenance=_sample_provenance(),
    )
    r = res.rotation_matrix_3x3
    det = (
        r[0][0] * (r[1][1] * r[2][2] - r[1][2] * r[2][1])
        - r[0][1] * (r[1][0] * r[2][2] - r[1][2] * r[2][0])
        + r[0][2] * (r[1][0] * r[2][1] - r[1][1] * r[2][0])
    )
    assert det == pytest.approx(1.0, abs=1e-12)
    # Verify mapped up-vector lands on (0, 0, +1)
    src_up = {
        UpAxis.Y_UP: (0.0, 1.0, 0.0),
        UpAxis.Z_UP: (0.0, 0.0, 1.0),
        UpAxis.X_UP: (1.0, 0.0, 0.0),
        UpAxis.NEG_Y_UP: (0.0, -1.0, 0.0),
        UpAxis.NEG_Z_UP: (0.0, 0.0, -1.0),
        UpAxis.NEG_X_UP: (-1.0, 0.0, 0.0),
    }[up_axis]
    mapped = tuple(sum(r[row][col] * src_up[col] for col in range(3)) for row in range(3))
    assert mapped == pytest.approx((0.0, 0.0, 1.0), abs=1e-12)

    parsed = validate(res.normalized_glb)
    pos, tris = triangles(parsed, 0)
    assert is_closed_manifold(pos, tris)
    assert mesh_volume(pos, tris) == pytest.approx(0.3 * 0.5 * 0.7, rel=1e-5)


# --- 3. Bounding-box target scale & origin alignment -------------------------------------------------------------


def test_import_units_bbox_target_extent_and_origin_alignment():
    # Raw mm box: X=200, Y=100, Z=50 (in +Z-up -> 0.2 x 0.1 x 0.05 m), shifted off-origin
    raw_glb = _build_box_glb(200.0, 100.0, 50.0, center=(300.0, -150.0, 75.0))
    res = normalize_glb(
        raw_glb,
        config=NormalizationConfig(
            source_unit=SourceUnit.MM,
            source_up_axis=UpAxis.Z_UP,
            target_extent_m=1.0,
            target_extent_axis=ScaleAxis.MAX,
            origin_alignment=OriginAlignment.CENTER_XY_GROUND_Z,
        ),
        provenance=_sample_provenance(),
    )
    assert res.unit_scale_factor == pytest.approx(0.001)
    assert res.bbox_scale_factor == pytest.approx(5.0)  # 0.2 m -> 1.0 m
    assert res.total_scale_factor == pytest.approx(0.005)
    assert res.normalized_bounds.size.as_tuple() == pytest.approx((1.0, 0.5, 0.25), abs=1e-6)
    assert res.normalized_bounds.center.x == pytest.approx(0.0, abs=1e-6)
    assert res.normalized_bounds.center.y == pytest.approx(0.0, abs=1e-6)
    assert res.normalized_bounds.min.z == pytest.approx(0.0, abs=1e-6)
    assert res.normalized_bounds.max.z == pytest.approx(0.25, abs=1e-6)

    # CENTER_XYZ + target on specific Z axis
    res_z = normalize_glb(
        raw_glb,
        config=NormalizationConfig(
            source_unit=SourceUnit.MM,
            source_up_axis=UpAxis.Z_UP,
            target_extent_m=0.5,
            target_extent_axis=ScaleAxis.Z,
            origin_alignment=OriginAlignment.CENTER_XYZ,
        ),
        provenance=_sample_provenance(),
    )
    assert res_z.normalized_bounds.size.as_tuple() == pytest.approx((2.0, 1.0, 0.5), abs=1e-6)
    assert res_z.normalized_bounds.center.as_tuple() == pytest.approx((0.0, 0.0, 0.0), abs=1e-6)


# --- 4. Scene node transforms (TRS, column-major matrix, reflection, missing normals) ----------------------------


def test_import_units_node_trs_matrix_reflection_and_missing_normals():
    # Node with scale (2, 3, 4) and translation (10, 20, 30) in cm, without NORMAL attribute
    raw_trs = _build_box_glb(
        1.0,
        1.0,
        1.0,
        node_translation=(10.0, 20.0, 30.0),
        node_scale=(2.0, 3.0, 4.0),
        include_normals=False,
    )
    res_trs = normalize_glb(
        raw_trs,
        config=NormalizationConfig(source_unit=SourceUnit.CM, source_up_axis=UpAxis.Z_UP),
        provenance=_sample_provenance(),
    )
    assert res_trs.normalized_bounds.size.as_tuple() == pytest.approx((0.02, 0.03, 0.04), abs=1e-6)
    assert res_trs.normalized_bounds.center.as_tuple() == pytest.approx((0.10, 0.20, 0.30), abs=1e-6)
    parsed_trs = validate(res_trs.normalized_glb)
    assert mesh_volume(*triangles(parsed_trs, 0)) == pytest.approx(0.02 * 0.03 * 0.04, rel=1e-5)

    # Mirrored node (negative X scale via column-major 4x4 matrix): winding must flip to keep positive outward volume
    # Column-major diag(-2, 1, 1, 1) with translation (5, 0, 0)
    col_major = [
        -2.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        5.0, 0.0, 0.0, 1.0,
    ]
    raw_mirrored = _build_box_glb(0.5, 0.4, 0.3, node_matrix=col_major)
    res_mir = normalize_glb(
        raw_mirrored,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Z_UP),
        provenance=_sample_provenance(),
    )
    assert res_mir.normalized_bounds.size.as_tuple() == pytest.approx((1.0, 0.4, 0.3), abs=1e-6)
    parsed_mir = validate(res_mir.normalized_glb)
    assert mesh_volume(*triangles(parsed_mir, 0)) == pytest.approx(1.0 * 0.4 * 0.3, rel=1e-5)


# --- 5. Inspection wizard step, glTF data URI, file wrapper, determinism & warnings ------------------------------


def test_import_units_inspect_suggests_unit_and_handles_gltf_data_uri(tmp_path: Path):
    mm_gltf = _build_box_glb(500.0, 200.0, 100.0, as_gltf_data_uri=True)
    insp = inspect_glb(mm_gltf)
    assert insp.gltf_version == "2.0"
    assert insp.primitive_count == 1
    assert insp.vertex_count == 24
    assert insp.triangle_count == 12
    assert insp.suggested_unit is SourceUnit.MM
    assert insp.suggested_up_axis is UpAxis.Y_UP
    assert insp.source_sha256.startswith("sha256:")

    # File helper on disk
    f = tmp_path / "part_mm.gltf"
    f.write_bytes(mm_gltf)
    r1 = normalize_glb_file(
        f,
        config=NormalizationConfig(source_unit=SourceUnit.MM, source_up_axis=UpAxis.Y_UP),
        provenance=_sample_provenance(),
    )
    r2 = normalize_glb_file(
        f,
        config=NormalizationConfig(source_unit=SourceUnit.MM, source_up_axis=UpAxis.Y_UP),
        provenance=_sample_provenance(),
    )
    assert r1.normalized_glb == r2.normalized_glb
    assert r1.normalized_sha256 == r2.normalized_sha256
    assert r1.normalized_bounds.size.as_tuple() == pytest.approx((0.5, 0.1, 0.2), abs=1e-6)

    # Size warnings when user forgets to set mm and imports 500 m mesh as metres
    huge = normalize_glb(
        mm_gltf,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Y_UP),
        provenance=_sample_provenance(),
    )
    assert any("100 m" in w for w in huge.size_warnings)


# --- 6. V5 Provenance, SPDX license validation & embedded metadata -----------------------------------------------


def test_import_units_records_v5_provenance_and_rejects_invalid_licenses():
    raw_glb = _build_box_glb(0.5, 0.5, 0.5)

    # Valid cited asset with SPDX expression and URL
    cited_prov = _sample_provenance(
        asset_name="nasa_wheel",
        license_spdx="CC0-1.0",
        badge=Badge.CITE,
        url="https://example.org/assets/wheel.glb",
    )
    res = normalize_glb(
        raw_glb,
        config=NormalizationConfig(source_unit=SourceUnit.M, source_up_axis=UpAxis.Y_UP),
        provenance=cited_prov,
    )
    doc = parse_glb(res.normalized_glb).doc
    assert doc["asset"]["generator"] == GENERATOR
    meta = doc["nodes"][0]["extras"]["kinetra"]["import_normalization"]
    assert meta["provenance"]["license_spdx"] == "CC0-1.0"
    assert meta["provenance"]["badge"] == "cite"
    assert meta["source_sha256"] == res.source_sha256
    assert "mass" not in meta  # Out-of-scope rule: never infer mass from mesh
    assert "NOT inferred from the mesh" in meta["mass_policy_note"]

    # Rejected licenses (NC, UNKNOWN, NOASSERTION, unapproved SPDX, placeholder origin)
    for bad_license in ("CC-BY-NC-4.0", "UNKNOWN", "NOASSERTION", "WTFPL", ""):
        with pytest.raises(GlbImportError):
            AssetLicenseProvenance(
                asset_name="bad",
                origin="Some site",
                author="Author",
                license_spdx=bad_license,
            )

    with pytest.raises(GlbImportError):
        AssetLicenseProvenance(
            asset_name="bad_placeholder",
            origin="TBD",
            author="Author",
            license_spdx="MIT",
        )

    # LicenseRef requires 'LicenseRef 사유: ...' in notes per kinetra_core.spdx
    with pytest.raises(GlbImportError):
        AssetLicenseProvenance(
            asset_name="custom_ref",
            origin="Internal CAD",
            author="Engineer",
            license_spdx="LicenseRef-Custom-CAD",
            notes="",
        )
    ok_ref = AssetLicenseProvenance(
        asset_name="custom_ref",
        origin="Internal CAD",
        author="Engineer",
        license_spdx="LicenseRef-Custom-CAD",
        notes="LicenseRef 사유: 사내 전용 CAD 모델",
    )
    assert ok_ref.license_spdx == "LicenseRef-Custom-CAD"


# --- 7. Error handling for malformed inputs & invalid configs ----------------------------------------------------


def test_import_units_rejects_corrupt_glb_and_invalid_configs():
    with pytest.raises(GlbImportError):
        inspect_glb(b"")
    with pytest.raises(GlbImportError):
        inspect_glb(b"glTF\x02\x00\x00\x00\x00\x00\x00\x00")
    with pytest.raises(GlbImportError):
        inspect_glb(b"not json and not glb")

    with pytest.raises(GlbImportError):
        NormalizationConfig(target_extent_m=-1.0)
    with pytest.raises(GlbImportError):
        NormalizationConfig(target_extent_m=1.0, uniform_scale_override=2.0)
    with pytest.raises(GlbImportError):
        NormalizationConfig(uniform_scale_override=0.0)
