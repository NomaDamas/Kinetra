"""HW-02b parametric-part STEP (AP214 / AP242) and STL (binary / ASCII) CAD export tests.

Verifies:
- Deterministic STEP AP214 and AP242 export from `PartDef.shape` recipes via the build123d / OCCT kernel.
- STEP ISO-10303-21 header structure (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`, `SI_UNIT(.MILLI.,.METRE.)`).
- STEP round-trip: re-importing exported STEP files recovers volume (mm^3 -> m^3) and centre of mass,
  and `reimported_volume_m3 * material.density` matches `Project` / `mass_properties` mass within 1%
  across >= 3 distinct part types (beam, plate, wheel, plus Project.four-wheel-car.json parts and
  all shape-bearing library parts).
- Parameter overrides propagate accurately to exported STEP/STL geometry, bounding box, and volume.
- Binary and ASCII STL export: exact 80-byte binary header (not starting with `solid`), `84 + 50 * N`
  byte length, ASCII `solid <id> ... endsolid <id>` wrapper, triangle counts, outward-oriented signed
  mesh volume matching B-Rep volume within 1%, and tolerance sensitivity.
- Byte-for-byte determinism across repeated STEP and STL exports.
- Units (`mm`) and part-local coordinate convention (right-handed, `+Z` up, origin preserved).
- Boolean / composite shapes (overlapping union, through-hole subtraction, rotated primitives).
- Error handling (missing shape, bad parameters, invalid deflections, policy-blocked part hook).
- `CREDITS.md` records `build123d` and `cadquery-ocp-novtk` licenses.
"""

from __future__ import annotations

import math
import struct
from pathlib import Path
from types import SimpleNamespace

import pytest

from kinetra_core import Badge, Material, PartDef, Project, Quantity, Source, Unit
from kinetra_engine.export.cad import (
    CAD_COORDINATE_FRAME,
    CAD_ORIGIN_CONVENTION,
    CAD_UNIT,
    DEFAULT_STEP_TIMESTAMP,
    M3_PER_MM3,
    MM_PER_METER,
    CadExportError,
    StepSchema,
    StlFormat,
    build_part_solid_mm,
    export_part_cad,
    export_part_step,
    export_part_stl,
    parse_stl_metrics,
    read_step_metrics,
    write_part_step,
    write_part_stl,
)
from kinetra_engine.parts._shape import ShapeError
from kinetra_engine.parts.kernel import kernel_mass_properties
from kinetra_engine.parts.library import library_parts
from kinetra_engine.parts.mass import mass_properties

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = REPO_ROOT / "schemas" / "examples"
SRC = {"ref": "HW-02b CAD export test fixture: synthetic value", "locator": "test_cad_export.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S2 = math.sqrt(0.5)


def _q(value: float, unit: Unit = Unit.M) -> Quantity:
    return Quantity(
        value=value,
        unit=unit,
        badge=Badge.DECLARED,
        source=Source(ref=SRC["ref"], locator=SRC["locator"]),
    )


def _ax(offset: float = 0.0, terms: list[dict] | None = None) -> dict:
    return {"offset": offset, "terms": terms or []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _box(cid: str, sx: float, sy: float, sz: float, at=(0.0, 0.0, 0.0), op: str = "add", quat: dict | None = None) -> dict:
    return {
        "id": cid,
        "operation": op,
        "primitive": {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)},
        "position": _pos(*at),
        **({"orientation": quat} if quat else {}),
    }


def _cyl(cid: str, radius: float, length: float, at=(0.0, 0.0, 0.0), op: str = "add", quat: dict | None = None) -> dict:
    return {
        "id": cid,
        "operation": op,
        "primitive": {"kind": "cylinder", "radius": _ax(radius), "length": _ax(length)},
        "position": _pos(*at),
        **({"orientation": quat} if quat else {}),
    }


def _sphere(cid: str, radius: float, at=(0.0, 0.0, 0.0), op: str = "add") -> dict:
    return {
        "id": cid,
        "operation": op,
        "primitive": {"kind": "sphere", "radius": _ax(radius)},
        "position": _pos(*at),
    }


def _make_part(pid: str, components: list[dict], parameters: list[dict] | None = None) -> PartDef:
    return PartDef.model_validate(
        {
            "id": pid,
            "name": pid,
            "parameters": parameters or [],
            "snap_points": [],
            "shape": {"badge": "declared", "source": SRC, "components": components},
        }
    )


def _make_material(density_kg_m3: float = 2700.0) -> Material:
    # 2700 kg/m^3 is illustrative aluminum 6061 density (declared test fixture)
    return Material.model_validate(
        {
            "id": "al-6061-test",
            "name": "Aluminum 6061 (test)",
            "density": {"value": density_kg_m3, "unit": "kg/m^3", "badge": "declared", "source": SRC},
            "yield_strength": {"value": 2.76e8, "unit": "Pa", "badge": "declared", "source": SRC},
            "elastic_modulus": {"value": 6.89e10, "unit": "Pa", "badge": "declared", "source": SRC},
            "friction": {"value": 0.4, "unit": "1", "badge": "default", "source": SRC},
        }
    )


def _library_by_id() -> dict[str, PartDef]:
    return {p.id: p for p in library_parts()}


# --- STEP AP214 / AP242 header, schema, unit, and round-trip tests ---------------------------------------------------


@pytest.mark.parametrize(
    "schema,expected_schema_token,expected_ap_token",
    [
        (StepSchema.AP214, "AUTOMOTIVE_DESIGN", "automotive_design"),
        (StepSchema.AP242, "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING", "ap242_managed_model_based_3d_engineering"),
    ],
)
def test_cad_export_step_headers_units_and_schema(schema, expected_schema_token, expected_ap_token):
    part = _make_part("test-block", [_box("body", 0.12, 0.05, 0.02, at=(0.01, 0.0, 0.01))])
    res = export_part_step(part, schema=schema)

    assert res.part_id == "test-block"
    assert res.schema is schema
    assert res.unit == CAD_UNIT == "mm"
    assert res.coordinate_frame == CAD_COORDINATE_FRAME
    assert "mm" in CAD_ORIGIN_CONVENTION and "+Z up" in CAD_ORIGIN_CONVENTION
    assert "build123d" in res.kernel_version

    text = res.text
    assert text.startswith("ISO-10303-21;\nHEADER;\n")
    assert "END-ISO-10303-21;" in text
    assert DEFAULT_STEP_TIMESTAMP in text
    assert "'test-block'" in text
    assert expected_schema_token in text
    assert expected_ap_token in text
    assert "SI_UNIT(.MILLI.,.METRE.)" in text

    metrics = read_step_metrics(res.data)
    assert metrics.solid_count == 1
    assert expected_schema_token in metrics.header_schema
    assert "SI_UNIT(.MILLI.,.METRE.)" in metrics.length_unit_line

    # Verify exact mm geometry and preserved part-local origin/axes (+Z up)
    assert metrics.volume_mm3 == pytest.approx(120.0 * 50.0 * 20.0, rel=1e-6)
    assert metrics.volume_m3 == pytest.approx(0.12 * 0.05 * 0.02, rel=1e-6)
    assert metrics.center_of_mass_mm == pytest.approx((10.0, 0.0, 10.0), abs=1e-5)
    assert metrics.bbox_mm.min_x == pytest.approx(-50.0, abs=1e-5)
    assert metrics.bbox_mm.max_x == pytest.approx(70.0, abs=1e-5)
    assert metrics.bbox_mm.min_y == pytest.approx(-25.0, abs=1e-5)
    assert metrics.bbox_mm.max_y == pytest.approx(25.0, abs=1e-5)
    assert metrics.bbox_mm.min_z == pytest.approx(0.0, abs=1e-5)
    assert metrics.bbox_mm.max_z == pytest.approx(20.0, abs=1e-5)


@pytest.mark.parametrize("part_id", ["beam", "plate", "wheel", "payload-mount", "tank", "shell"])
def test_cad_export_step_roundtrip_mass_matches_project_within_one_percent_library_parts(part_id):
    """HW-02b DoD: re-imported STEP volume * density matches Project/part mass within 1% (>= 3 part types)."""
    part = _library_by_id()[part_id]
    mat = _make_material(2700.0)
    expected_mp = mass_properties(part, mat)

    for schema in (StepSchema.AP214, StepSchema.AP242):
        step = export_part_step(part, schema=schema)
        metrics = read_step_metrics(step.data)
        roundtrip_mass_kg = metrics.volume_m3 * mat.density.value

        assert roundtrip_mass_kg == pytest.approx(expected_mp.mass.value, rel=0.01)
        assert roundtrip_mass_kg == pytest.approx(expected_mp.mass.value, rel=1e-4)
        assert metrics.center_of_mass_mm == pytest.approx(
            (
                expected_mp.center_of_mass.x * MM_PER_METER,
                expected_mp.center_of_mass.y * MM_PER_METER,
                expected_mp.center_of_mass.z * MM_PER_METER,
            ),
            abs=1e-3,
        )


def test_cad_export_step_roundtrip_matches_four_wheel_car_project_masses():
    """HW-02b DoD: export all parts of Project.four-wheel-car.json to STEP, re-import, check volume * density <= 1%."""
    proj = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    mats = {m.id: m for m in proj.design.materials}
    default_mat = next(iter(mats.values()))
    assert len(proj.design.parts) >= 3

    for part in proj.design.parts:
        mp = mass_properties(part, default_mat)
        step = export_part_step(part, schema=StepSchema.AP214)
        metrics = read_step_metrics(step.data)
        # For density-driven parts, density is material.density; for mass_parameter parts, effective density = mass/V.
        density_kg_m3 = mp.derivation.density.value
        reimported_mass_kg = metrics.volume_m3 * density_kg_m3
        assert reimported_mass_kg == pytest.approx(mp.mass.value, rel=0.01)
        assert metrics.volume_m3 == pytest.approx(mp.volume.value, rel=1e-4)


def test_cad_export_all_library_parts_step_roundtrip_volume():
    """Every shape-bearing part in the library exports cleanly to STEP and preserves volume."""
    parts = library_parts()
    assert len(parts) >= 10
    for part in parts:
        step = export_part_step(part, schema=StepSchema.AP242)
        metrics = read_step_metrics(step.data)
        assert metrics.solid_count >= 1
        assert metrics.volume_mm3 == pytest.approx(step.volume_mm3, rel=1e-4)
        assert metrics.volume_m3 == pytest.approx(step.volume_m3, rel=1e-4)


def test_cad_export_parametric_override_changes_step_and_stl_volume():
    """Overriding a length parameter updates the exported STEP and STL geometry accurately."""
    beam = _library_by_id()["beam"]
    mat = _make_material(2700.0)
    default_step = export_part_step(beam)
    override = {"length": _q(0.8, Unit.M)}
    longer_step = export_part_step(beam, parameters=override)
    longer_stl = export_part_stl(beam, parameters=override, fmt=StlFormat.BINARY)

    expected_mp = mass_properties(beam, mat, parameters=override)
    metrics_step = read_step_metrics(longer_step.data)
    metrics_stl = parse_stl_metrics(longer_stl.data)

    assert longer_step.volume_mm3 > default_step.volume_mm3
    assert metrics_step.volume_m3 * mat.density.value == pytest.approx(expected_mp.mass.value, rel=1e-5)
    assert metrics_stl.volume_m3 * mat.density.value == pytest.approx(expected_mp.mass.value, rel=1e-5)
    assert metrics_step.bbox_mm.size[0] == pytest.approx(800.0, abs=1e-4)
    assert metrics_stl.bbox_mm.size[0] == pytest.approx(800.0, abs=1e-3)


def test_cad_export_boolean_overlapping_and_void_parts():
    """Kernel boolean path exports overlapping unions and through-holes with exact net volume."""
    plate_with_notch = _make_part(
        "notched-plate",
        [
            _box("plate", 0.2, 0.1, 0.02),
            _box("overlap_rib", 0.2, 0.04, 0.02, at=(0.0, 0.03, 0.01)),
            _cyl("bore", 0.02, 0.06, at=(0.0, 0.0, 0.0), op="subtract"),
        ],
    )
    mat = _make_material(7850.0)
    expected_mp = kernel_mass_properties(plate_with_notch, mat)

    bundle = export_part_cad(plate_with_notch, step_schema=StepSchema.AP242, stl_fmt=StlFormat.BINARY)
    step_metrics = read_step_metrics(bundle.step.data)
    stl_metrics = parse_stl_metrics(bundle.stl.data)

    assert step_metrics.volume_m3 * mat.density.value == pytest.approx(expected_mp.mass.value, rel=1e-4)
    assert stl_metrics.volume_m3 * mat.density.value == pytest.approx(expected_mp.mass.value, rel=0.01)


# --- Binary & ASCII STL header, triangle count, volume, and tolerance tests ------------------------------------------


def test_cad_export_stl_binary_format_header_triangle_count_and_volume():
    box_part = _make_part("unit-box", [_box("b", 0.1, 0.05, 0.02)])
    res = export_part_stl(box_part, fmt=StlFormat.BINARY)

    assert res.fmt is StlFormat.BINARY
    assert res.unit == "mm"
    assert res.triangle_count == 12
    assert len(res.data) == 84 + 50 * 12

    # Binary STL header MUST NOT begin with "solid"
    header80 = res.data[:80]
    assert not header80.startswith(b"solid")
    assert b"Kinetra STL" in header80
    assert b"unit-box" in header80
    ntri = struct.unpack("<I", res.data[80:84])[0]
    assert ntri == 12

    # Signed mesh volume matches exact box volume in mm^3 and m^3
    expected_mm3 = 100.0 * 50.0 * 20.0
    assert res.mesh_volume_mm3 == pytest.approx(expected_mm3, rel=1e-6)
    assert res.mesh_volume_m3 == pytest.approx(expected_mm3 * M3_PER_MM3, rel=1e-6)
    assert res.bbox_mm.size == pytest.approx((100.0, 50.0, 20.0), abs=1e-4)

    with pytest.raises(CadExportError, match="binary STL"):
        _ = res.text


def test_cad_export_stl_ascii_format_header_triangle_count_and_volume():
    cyl_part = _make_part("shaft", [_cyl("c", 0.025, 0.100)])
    res = export_part_stl(cyl_part, fmt=StlFormat.ASCII)

    assert res.fmt is StlFormat.ASCII
    text = res.text
    lines = text.splitlines()
    assert lines[0] == "solid shaft"
    assert lines[-1] == "endsolid shaft"
    assert text.endswith("\n")
    assert "\r" not in text

    facet_count = sum(1 for ln in lines if ln.strip().startswith("facet normal "))
    assert facet_count == res.triangle_count
    assert facet_count > 12

    metrics = parse_stl_metrics(res.data)
    assert metrics.fmt is StlFormat.ASCII
    assert metrics.header == "shaft"
    assert metrics.triangle_count == facet_count

    expected_mm3 = math.pi * 25.0**2 * 100.0
    assert metrics.signed_volume_mm3 == pytest.approx(expected_mm3, rel=0.01)
    assert metrics.bbox_mm.size == pytest.approx((50.0, 50.0, 100.0), abs=0.5)


def test_cad_export_stl_binary_and_ascii_agree_on_triangle_count_and_volume():
    wheel = _library_by_id()["wheel"]
    res_bin = export_part_stl(wheel, fmt=StlFormat.BINARY)
    res_asc = export_part_stl(wheel, fmt=StlFormat.ASCII)

    assert res_bin.triangle_count == res_asc.triangle_count
    assert res_bin.mesh_volume_mm3 == pytest.approx(res_asc.mesh_volume_mm3, rel=1e-5)
    assert res_bin.mesh_volume_mm3 == pytest.approx(res_bin.solid_volume_mm3, rel=0.01)


def test_cad_export_stl_deflection_controls_mesh_density():
    sphere_part = _make_part("ball", [_sphere("s", 0.04)])
    coarse = export_part_stl(sphere_part, fmt=StlFormat.BINARY, linear_deflection_mm=2.0, angular_deflection_rad=0.6)
    fine = export_part_stl(sphere_part, fmt=StlFormat.BINARY, linear_deflection_mm=0.05, angular_deflection_rad=0.1)

    assert fine.triangle_count > coarse.triangle_count
    expected_mm3 = (4.0 / 3.0) * math.pi * 40.0**3
    fine_err = abs(fine.mesh_volume_mm3 - expected_mm3) / expected_mm3
    coarse_err = abs(coarse.mesh_volume_mm3 - expected_mm3) / expected_mm3
    assert fine_err < coarse_err
    assert fine_err < 0.01


# --- Determinism & file write/read round-trip ------------------------------------------------------------------------


def test_cad_export_bit_for_bit_determinism(tmp_path: Path):
    plate = _library_by_id()["plate"]

    s1 = export_part_step(plate, schema=StepSchema.AP214)
    s2 = export_part_step(plate, schema=StepSchema.AP214)
    assert s1.data == s2.data

    s242_1 = export_part_step(plate, schema=StepSchema.AP242)
    s242_2 = export_part_step(plate, schema=StepSchema.AP242)
    assert s242_1.data == s242_2.data
    assert s1.data != s242_1.data

    stl_bin_1 = export_part_stl(plate, fmt=StlFormat.BINARY)
    stl_bin_2 = export_part_stl(plate, fmt=StlFormat.BINARY)
    assert stl_bin_1.data == stl_bin_2.data

    stl_asc_1 = export_part_stl(plate, fmt=StlFormat.ASCII)
    stl_asc_2 = export_part_stl(plate, fmt=StlFormat.ASCII)
    assert stl_asc_1.data == stl_asc_2.data

    # Disk write + path-based readers match in-memory results
    step_path = tmp_path / "out" / "plate.step"
    stl_path = tmp_path / "out" / "plate.stl"
    write_part_step(plate, step_path, schema=StepSchema.AP242)
    write_part_stl(plate, stl_path, fmt=StlFormat.BINARY)

    assert step_path.read_bytes() == s242_1.data
    assert stl_path.read_bytes() == stl_bin_1.data
    assert read_step_metrics(step_path).volume_mm3 == pytest.approx(s242_1.volume_mm3, rel=1e-6)
    assert parse_stl_metrics(stl_path).triangle_count == stl_bin_1.triangle_count


# --- Coordinate orientation check (+Z up, rotated primitive) ---------------------------------------------------------


def test_cad_export_preserves_quaternion_orientation_and_z_up():
    # Box of size (0.10, 0.02, 0.02) rotated +90 deg around Y maps X -> -Z, so Z extent becomes 100 mm.
    rot_y90 = {"x": 0.0, "y": S2, "z": 0.0, "w": S2}
    part = _make_part("vertical-bar", [_box("bar", 0.10, 0.02, 0.02, at=(0.0, 0.0, 0.05), quat=rot_y90)])
    step = export_part_step(part)
    metrics = read_step_metrics(step.data)

    assert metrics.bbox_mm.size == pytest.approx((20.0, 20.0, 100.0), abs=1e-4)
    assert metrics.bbox_mm.min_z == pytest.approx(0.0, abs=1e-4)
    assert metrics.bbox_mm.max_z == pytest.approx(100.0, abs=1e-4)
    assert metrics.center_of_mass_mm == pytest.approx((0.0, 0.0, 50.0), abs=1e-4)


# --- Error handling & HW-02a export_policy compatibility hook --------------------------------------------------------


def test_cad_export_rejects_missing_shape_and_invalid_options():
    no_shape = PartDef.model_validate({"id": "empty-part", "name": "Empty", "parameters": [], "snap_points": []})
    with pytest.raises(ShapeError, match="no shape recipe"):
        export_part_step(no_shape)

    box_part = _make_part("valid-box", [_box("b", 0.1, 0.1, 0.1)])
    with pytest.raises(CadExportError, match="linear_deflection_mm"):
        export_part_stl(box_part, linear_deflection_mm=0.0)
    with pytest.raises(CadExportError, match="angular_deflection_rad"):
        export_part_stl(box_part, angular_deflection_rad=-0.1)
    with pytest.raises(ValueError):
        export_part_step(box_part, schema="AP203")
    with pytest.raises(ValueError):
        export_part_stl(box_part, fmt="obj")


def test_cad_export_policy_hook_blocks_non_exportable_parts():
    """Forward compatibility with HW-02a: non-'exportable' export_policy is refused unless bypassed."""
    real_part = _make_part("visual-mesh", [_box("b", 0.1, 0.1, 0.1)])
    blocked = SimpleNamespace(
        id=real_part.id,
        shape=real_part.shape,
        parameters=real_part.parameters,
        export_policy="visual_only",
    )
    with pytest.raises(CadExportError, match="export_policy='visual_only'"):
        build_part_solid_mm(blocked)  # type: ignore[arg-type]

    game_only = SimpleNamespace(
        id="versus-launcher",
        shape=real_part.shape,
        parameters=real_part.parameters,
        export_policy="game_only",
    )
    with pytest.raises(CadExportError, match="export_policy='game_only'"):
        export_part_step(game_only)  # type: ignore[arg-type]

    # Explicit exportable passes
    allowed = SimpleNamespace(
        id=real_part.id,
        shape=real_part.shape,
        parameters=real_part.parameters,
        export_policy="exportable",
    )
    solid = build_part_solid_mm(allowed)  # type: ignore[arg-type]
    assert len(solid.solids()) == 1


# --- License attribution verification (HW-02b DoD) -------------------------------------------------------------------


def test_cad_export_build123d_and_occt_licenses_recorded_in_credits():
    credits_text = (REPO_ROOT / "CREDITS.md").read_text(encoding="utf-8")
    assert "dep-build123d-0.14.0" in credits_text
    assert "Apache License 2.0" in credits_text
    assert "cadquery-ocp-novtk" in credits_text
    assert "LGPL-2.1-only with OCCT Exception 1.0" in credits_text
