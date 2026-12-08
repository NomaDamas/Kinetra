"""HW-02c whole-assembly CAD export, placement manifest JSON, and ZIP bundle tests.

Verifies:
- Whole-assembly STEP export (`export_assembly_step`) placing every `PartDef` solid at instance world poses
  in Kinetra's right-handed `+Z` up millimetre frame, across `COMPOUND`, `FUSE_FIXED_GROUPS`, and `FUSE` modes,
  and across STEP `AP214` and `AP242`.
- Single ZIP archive (`export_assembly_bundle` / `write_assembly_zip`) containing `manifest.json`,
  `assembly.step`, and per-part `parts/*.step` (plus optional `parts/*.stl`).
- Placement manifest JSON (`manifest.json`): part IDs, instance IDs, positions (`m` and `mm`), unit quaternions
  `{x, y, z, w}`, joints (`kind`, `a`/`b` snap refs, axes, limits, world anchors), V5 provenance records,
  and SHA-256 digests for every exported artifact.
- HW-02c DoD round-trip: re-placing every instance strictly from `manifest.json` AND re-importing exported
  per-part STEP files from the ZIP archive reconstructs total mass and world centre of mass matching `Project`
  (and `BodyTree`) across all shipped non-empty example projects (`Project.four-wheel-car.json`,
  `Project.drive-car.json`, `Project.rocket-car-skeleton.json`, `Project.structural-skeleton.json`) and
  asymmetric rotated multi-material assemblies.
- Parameter-override variants of the same `PartDef` produce distinct files under `parts/` while identical
  instances deduplicate onto one file.
- Byte-for-bit determinism across repeated runs and permuted input collection orders (`canonical_order`).
- Error handling: empty project, incomplete project (`ProjectIncomplete`), tampered ZIP hash, missing archive
  member, and HW-02a `export_policy` compatibility hook.
"""

from __future__ import annotations

import io
import json
import math
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from kinetra_core import (
    Badge,
    DesignSpec,
    Material,
    PartDef,
    Project,
    ProjectIncomplete,
    Quantity,
    Source,
    Unit,
)
from kinetra_core.conventions import COORDINATE_FRAME, QUATERNION_COMPONENTS
from kinetra_engine.compiler import build_body_tree
from kinetra_engine.compiler.bodytree import mv, rot, vadd
from kinetra_engine.export._common import world_poses
from kinetra_engine.export.assembly import (
    ASSEMBLY_MANIFEST_FILENAME,
    ASSEMBLY_MANIFEST_SCHEMA_VERSION,
    ASSEMBLY_PARTS_DIR,
    ASSEMBLY_STEP_FILENAME,
    AssemblyExportError,
    AssemblyManifest,
    AssemblyStepMode,
    export_assembly_bundle,
    export_assembly_step,
    manifest_to_json,
    project_mass_and_com,
    verify_assembly_manifest,
    verify_assembly_zip,
    write_assembly_step,
    write_assembly_zip,
)
from kinetra_engine.export.cad import (
    CAD_UNIT,
    DEFAULT_STEP_TIMESTAMP,
    MM_PER_METER,
    CadExportError,
    StepSchema,
    StlFormat,
    parse_stl_metrics,
    read_step_metrics,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = REPO_ROOT / "schemas" / "examples"
SRC = {"ref": "HW-02c assembly export test fixture: synthetic value", "locator": "test_assembly_export.py"}
S2 = math.sqrt(0.5)


def _load_example(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


def _bodytree_mass_and_com(project: Project) -> tuple[float, tuple[float, float, float]]:
    tree = build_body_tree(project)
    wposes = world_poses(tree)
    total_mass = math.fsum(b.mass for b in tree.bodies)
    wx = math.fsum(b.mass * vadd(wposes[b.id][0], mv(rot(wposes[b.id][1]), b.com))[0] for b in tree.bodies) / total_mass
    wy = math.fsum(b.mass * vadd(wposes[b.id][0], mv(rot(wposes[b.id][1]), b.com))[1] for b in tree.bodies) / total_mass
    wz = math.fsum(b.mass * vadd(wposes[b.id][0], mv(rot(wposes[b.id][1]), b.com))[2] for b in tree.bodies) / total_mass
    return total_mass, (wx, wy, wz)


def _ax(offset: float = 0.0, terms: list[dict] | None = None) -> dict:
    return {"offset": offset, "terms": terms or []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _make_custom_asymmetric_project() -> Project:
    """Two-material rotated assembly with parameter overrides on the same PartDef and a hinge + fixed joint."""
    al_mat = Material.model_validate(
        {
            "id": "mat-light",
            "name": "Light Alloy (test)",
            "density": {"value": 2700.0, "unit": "kg/m^3", "badge": "declared", "source": SRC},
            "yield_strength": {"value": 2.7e8, "unit": "Pa", "badge": "declared", "source": SRC},
            "elastic_modulus": {"value": 6.9e10, "unit": "Pa", "badge": "declared", "source": SRC},
            "friction": {"value": 0.4, "unit": "1", "badge": "default", "source": SRC},
        }
    )
    steel_mat = Material.model_validate(
        {
            "id": "mat-heavy",
            "name": "Heavy Steel (test)",
            "density": {"value": 7850.0, "unit": "kg/m^3", "badge": "declared", "source": SRC},
            "yield_strength": {"value": 4.0e8, "unit": "Pa", "badge": "declared", "source": SRC},
            "elastic_modulus": {"value": 2.0e11, "unit": "Pa", "badge": "declared", "source": SRC},
            "friction": {"value": 0.5, "unit": "1", "badge": "default", "source": SRC},
        }
    )
    # Asymmetric L-shaped bar (offset CoM in part-local +X and +Z) parameterized by `length`.
    arm_part = PartDef.model_validate(
        {
            "id": "arm-bar",
            "name": "Arm Bar",
            "parameters": [
                {
                    "name": "length",
                    "unit": "m",
                    "default": {"value": 0.20, "unit": "m", "badge": "declared", "source": SRC},
                    "min": {"value": 0.05, "unit": "m", "badge": "declared", "source": SRC},
                    "max": {"value": 1.00, "unit": "m", "badge": "declared", "source": SRC},
                }
            ],
            "snap_points": [
                {
                    "id": "root",
                    "kind": "mount",
                    "accepts": ["mount"],
                    "position": _pos(0.0, 0.0, 0.0),
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "declared",
                    "source": SRC,
                },
                {
                    "id": "tip",
                    "kind": "mount",
                    "accepts": ["mount"],
                    "position": {"x": _ax(0.0, [{"param": "length", "factor": 1.0}]), "y": _ax(0.0), "z": _ax(0.0)},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "declared",
                    "source": SRC,
                },
            ],
            "shape": {
                "badge": "declared",
                "source": SRC,
                "components": [
                    {
                        "id": "main",
                        "operation": "add",
                        "primitive": {
                            "kind": "box",
                            "size_x": _ax(0.0, [{"param": "length", "factor": 1.0}]),
                            "size_y": _ax(0.04),
                            "size_z": _ax(0.02),
                        },
                        "position": {"x": _ax(0.0, [{"param": "length", "factor": 0.5}]), "y": _ax(0.0), "z": _ax(0.01)},
                    },
                    {
                        "id": "lug",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(0.04), "size_y": _ax(0.04), "size_z": _ax(0.04)},
                        "position": _pos(0.02, 0.0, 0.04),
                    },
                ],
            },
        }
    )
    cap_part = PartDef.model_validate(
        {
            "id": "end-cap",
            "name": "End Cap",
            "parameters": [],
            "snap_points": [
                {
                    "id": "mount",
                    "kind": "mount",
                    "accepts": ["mount"],
                    "position": _pos(0.0, 0.0, 0.0),
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "declared",
                    "source": SRC,
                }
            ],
            "shape": {
                "badge": "declared",
                "source": SRC,
                "components": [
                    {
                        "id": "cyl",
                        "operation": "add",
                        "primitive": {"kind": "cylinder", "radius": _ax(0.03), "length": _ax(0.05)},
                        "position": _pos(0.0, 0.0, 0.025),
                    }
                ],
            },
        }
    )

    return Project.model_validate(
        {
            "design": {
                "materials": [al_mat.model_dump(mode="json"), steel_mat.model_dump(mode="json")],
                "parts": [arm_part.model_dump(mode="json"), cap_part.model_dump(mode="json")],
                "instances": [
                    {
                        "id": "arm-a",
                        "part": "arm-bar",
                        "material": "mat-light",
                        "pose": {
                            "position": {"x": 0.1, "y": -0.05, "z": 0.0},
                            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                            "badge": "declared",
                            "source": SRC,
                        },
                    },
                    {
                        # Same part with overridden length + 90 deg rotation around +Z (maps local +X -> world +Y).
                        "id": "arm-b",
                        "part": "arm-bar",
                        "material": "mat-heavy",
                        "parameters": [
                            {"name": "length", "value": 0.35, "unit": "m", "badge": "declared", "source": SRC}
                        ],
                        "pose": {
                            "position": {"x": 0.3, "y": -0.05, "z": 0.0},
                            "orientation": {"x": 0.0, "y": 0.0, "z": S2, "w": S2},
                            "badge": "declared",
                            "source": SRC,
                        },
                    },
                    {
                        # Rotated 90 deg around +Y (maps local +Z -> world +X).
                        "id": "cap-tip",
                        "part": "end-cap",
                        "material": "mat-heavy",
                        "pose": {
                            "position": {"x": 0.3, "y": 0.30, "z": 0.0},
                            "orientation": {"x": 0.0, "y": S2, "z": 0.0, "w": S2},
                            "badge": "declared",
                            "source": SRC,
                        },
                    },
                ],
                "joints": [
                    {
                        "id": "j-hinge",
                        "kind": "hinge",
                        "a": {"instance": "arm-a", "snap_point": "tip"},
                        "b": {"instance": "arm-b", "snap_point": "root"},
                        "axis": {"x": 0.0, "y": 0.0, "z": 1.0, "badge": "declared", "source": SRC},
                        "limits": {
                            "lower": {"value": -1.5, "unit": "rad", "badge": "declared", "source": SRC},
                            "upper": {"value": 1.5, "unit": "rad", "badge": "declared", "source": SRC},
                        },
                    },
                    {
                        "id": "j-cap",
                        "kind": "fixed",
                        "a": {"instance": "arm-b", "snap_point": "tip"},
                        "b": {"instance": "cap-tip", "snap_point": "mount"},
                    },
                ],
            },
            "world": {"planet": "earth"},
        }
    )


# --- HW-02c DoD: ZIP structure, manifest JSON, and re-placed mass & CoM verification ---------------------------------


@pytest.mark.parametrize(
    "example_file",
    [
        "Project.four-wheel-car.json",
        "Project.drive-car.json",
        "Project.rocket-car-skeleton.json",
        "Project.structural-skeleton.json",
    ],
)
def test_assembly_export_zip_roundtrip_mass_and_com_match_project(example_file: str):
    """HW-02c DoD: ZIP contains per-part files + manifest.json; re-placing matches Project total mass & CoM."""
    proj = _load_example(example_file)
    ref_mass, ref_com = project_mass_and_com(proj)
    bt_mass, bt_com = _bodytree_mass_and_com(proj)

    assert ref_mass == pytest.approx(bt_mass, rel=1e-12)
    assert ref_com == pytest.approx(bt_com, abs=1e-12)

    bundle = export_assembly_bundle(proj, assembly_name=Path(example_file).stem)

    # Verify ZIP contents
    with zipfile.ZipFile(io.BytesIO(bundle.zip_bytes), "r") as zf:
        names = set(zf.namelist())
        assert ASSEMBLY_MANIFEST_FILENAME in names
        assert ASSEMBLY_STEP_FILENAME in names
        for pf in bundle.manifest.part_files:
            assert pf.step_path in names
            assert pf.step_path.startswith(f"{ASSEMBLY_PARTS_DIR}/")
            assert pf.step_path.endswith(".step")

    # Verify manifest schema & metadata
    manifest_raw = json.loads(bundle.manifest_json)
    assert manifest_raw["schema_version"] == ASSEMBLY_MANIFEST_SCHEMA_VERSION
    assert manifest_raw["unit_cad"] == CAD_UNIT == "mm"
    assert manifest_raw["coordinate_frame"] == COORDINATE_FRAME
    assert tuple(manifest_raw["quaternion_order"]) == QUATERNION_COMPONENTS
    assert len(manifest_raw["instances"]) == len(proj.design.instances)
    assert len(manifest_raw["joints"]) == len(proj.design.joints)

    for inst_rec in manifest_raw["instances"]:
        assert set(inst_rec["orientation"].keys()) == {"x", "y", "z", "w"}
        q = inst_rec["orientation"]
        assert math.hypot(q["x"], q["y"], q["z"], q["w"]) == pytest.approx(1.0, abs=1e-6)
        assert "pose_provenance" in inst_rec and "badge" in inst_rec["pose_provenance"]
        assert inst_rec["position_mm"]["x"] == pytest.approx(inst_rec["position_m"]["x"] * MM_PER_METER, abs=1e-9)

    # Re-place strictly from manifest metadata (exact agreement)
    ver_meta = verify_assembly_manifest(bundle.manifest_json)
    assert ver_meta.used_step_geometry is False
    assert ver_meta.instance_count == len(proj.design.instances)
    assert ver_meta.total_mass_kg == pytest.approx(ref_mass, rel=1e-12)
    assert ver_meta.center_of_mass_m == pytest.approx(ref_com, abs=1e-12)

    # Re-place by opening the ZIP and re-importing every part STEP file through OCCT
    parsed_manifest, ver_step = verify_assembly_zip(bundle.zip_bytes, reimport_step=True)
    assert parsed_manifest.project_hash == bundle.project_hash
    assert ver_step.used_step_geometry is True
    assert ver_step.instance_count == len(proj.design.instances)
    assert ver_step.total_mass_kg == pytest.approx(ref_mass, rel=1e-4)
    assert ver_step.center_of_mass_m == pytest.approx(ref_com, abs=1e-5)

    # Whole-assembly STEP itself re-imports with expected total volume and solid count
    asm_metrics = read_step_metrics(bundle.assembly_step.data)
    assert asm_metrics.solid_count == bundle.assembly_step.solid_count
    assert asm_metrics.solid_count >= len(proj.design.instances)
    assert asm_metrics.volume_m3 == pytest.approx(ver_meta.total_volume_m3, rel=1e-4)
    assert "SI_UNIT(.MILLI.,.METRE.)" in asm_metrics.length_unit_line


def test_assembly_export_rotated_asymmetric_multimaterial_and_parameter_variants(tmp_path: Path):
    """Verify non-trivial rotations, offset local CoMs, multi-material weighting, joints, and variant filenames."""
    proj = _make_custom_asymmetric_project()
    ref_mass, ref_com = project_mass_and_com(proj)
    bt_mass, bt_com = _bodytree_mass_and_com(proj)
    assert ref_mass == pytest.approx(bt_mass, rel=1e-12)
    assert ref_com == pytest.approx(bt_com, abs=1e-12)

    zip_path = tmp_path / "out" / "asymmetric.zip"
    bundle = write_assembly_zip(
        proj,
        zip_path,
        assembly_name="asymmetric-arm",
        step_schema=StepSchema.AP242,
        include_stl=True,
        stl_fmt=StlFormat.BINARY,
    )
    assert zip_path.exists()
    assert zip_path.read_bytes() == bundle.zip_bytes

    # `arm-bar` has 2 distinct lengths (0.20 m and 0.35 m) -> 2 variant files; `end-cap` has 1 -> 3 total.
    assert len(bundle.manifest.part_files) == 3
    arm_variants = [pf for pf in bundle.manifest.part_files if pf.part_id == "arm-bar"]
    cap_variants = [pf for pf in bundle.manifest.part_files if pf.part_id == "end-cap"]
    assert len(arm_variants) == 2
    assert len(cap_variants) == 1
    assert cap_variants[0].step_path == "parts/end-cap.step"
    assert cap_variants[0].stl_path == "parts/end-cap.stl"
    assert {v.step_path for v in arm_variants} == {"parts/arm-bar__v1.step", "parts/arm-bar__v2.step"}

    # Verify STL files exist in ZIP and parse cleanly
    assert len(bundle.part_stl_files) == 3
    for stl_path, stl_bytes in bundle.part_stl_files.items():
        m = parse_stl_metrics(stl_bytes)
        assert m.fmt is StlFormat.BINARY
        assert m.triangle_count > 0

    # Verify joint entries record hinge limits, world axis, and world anchor
    joints_by_id = {j.joint_id: j for j in bundle.manifest.joints}
    assert set(joints_by_id.keys()) == {"j-hinge", "j-cap"}
    hinge = joints_by_id["j-hinge"]
    assert hinge.kind.value == "hinge"
    assert hinge.a_instance == "arm-a" and hinge.a_snap_point == "tip"
    assert hinge.b_instance == "arm-b" and hinge.b_snap_point == "root"
    assert hinge.limit_lower == pytest.approx(-1.5)
    assert hinge.limit_upper == pytest.approx(1.5)
    assert hinge.limit_unit == "rad"
    assert hinge.axis_world is not None
    assert (hinge.axis_world.x, hinge.axis_world.y, hinge.axis_world.z) == pytest.approx((0.0, 0.0, 1.0), abs=1e-9)
    assert hinge.anchor_world_m is not None
    # arm-a at (0.1, -0.05, 0.2), tip at local (0.20, 0, 0) -> world (0.30, -0.05, 0.00)
    assert (hinge.anchor_world_m.x, hinge.anchor_world_m.y, hinge.anchor_world_m.z) == pytest.approx(
        (0.30, -0.05, 0.00), abs=1e-9
    )

    fixed = joints_by_id["j-cap"]
    assert fixed.kind.value == "fixed"
    assert fixed.axis_world is None
    assert fixed.anchor_world_m is not None
    # arm-b at (0.3, -0.05, 0.2) rotated +90 deg Z, length=0.35 -> tip at (0.30, 0.30, 0.00)
    assert (fixed.anchor_world_m.x, fixed.anchor_world_m.y, fixed.anchor_world_m.z) == pytest.approx(
        (0.30, 0.30, 0.00), abs=1e-9
    )

    # Re-verify ZIP from disk with OCCT STEP re-import
    _, ver = verify_assembly_zip(zip_path, reimport_step=True)
    assert ver.total_mass_kg == pytest.approx(ref_mass, rel=1e-4)
    assert ver.center_of_mass_m == pytest.approx(ref_com, abs=1e-5)

    # AP242 schema marker present in assembly STEP
    assert "AP242_MANAGED_MODEL_BASED_3D_ENGINEERING" in bundle.assembly_step.text


# --- Whole-assembly STEP modes (COMPOUND, FUSE_FIXED_GROUPS, FUSE) & headers -----------------------------------------


@pytest.mark.parametrize("mode", [AssemblyStepMode.COMPOUND, AssemblyStepMode.FUSE_FIXED_GROUPS, AssemblyStepMode.FUSE])
def test_assembly_export_step_modes_and_disk_write(mode: AssemblyStepMode, tmp_path: Path):
    proj = _load_example("Project.four-wheel-car.json")
    step_path = tmp_path / f"car_{mode.value}.step"
    res = write_assembly_step(proj, step_path, assembly_name="four-wheel-car", schema=StepSchema.AP214, mode=mode)

    assert step_path.read_bytes() == res.data
    assert res.mode is mode
    assert res.unit == "mm"
    assert res.coordinate_frame == COORDINATE_FRAME
    assert res.instance_count == len(proj.design.instances)
    assert DEFAULT_STEP_TIMESTAMP in res.text
    assert "AUTOMOTIVE_DESIGN" in res.text
    assert "SI_UNIT(.MILLI.,.METRE.)" in res.text

    metrics = read_step_metrics(step_path)
    assert metrics.solid_count >= 1
    assert metrics.volume_mm3 == pytest.approx(res.volume_mm3, rel=1e-4)
    if mode is AssemblyStepMode.COMPOUND:
        assert metrics.solid_count == len(proj.design.instances)
        # Every instance id is labeled in the compound STEP
        for inst in proj.design.instances:
            assert inst.id in res.text


def test_assembly_export_single_material_step_com_matches_project_com():
    """For a uniform-density assembly without overlaps, the whole-assembly STEP CoM equals the Project CoM."""
    proj = _make_custom_asymmetric_project()
    # Set all instances to the same material so geometric centroid == mass centre of mass.
    uniform_design = proj.design.model_copy(
        update={
            "instances": tuple(inst.model_copy(update={"material": "mat-light"}) for inst in proj.design.instances)
        }
    )
    uniform_proj = proj.model_copy(update={"design": uniform_design})
    _, ref_com_m = project_mass_and_com(uniform_proj)

    step = export_assembly_step(uniform_proj, assembly_name="uniform-arm", mode=AssemblyStepMode.COMPOUND)
    metrics = read_step_metrics(step.data)
    assert metrics.center_of_mass_mm == pytest.approx(
        (ref_com_m[0] * MM_PER_METER, ref_com_m[1] * MM_PER_METER, ref_com_m[2] * MM_PER_METER),
        abs=1e-3,
    )


# --- Determinism & canonical-order invariance ------------------------------------------------------------------------


def test_assembly_export_bit_for_bit_deterministic_and_order_invariant():
    proj = _load_example("Project.four-wheel-car.json")
    # Reverse every collection order in DesignSpec
    reordered = proj.model_copy(
        update={
            "design": DesignSpec(
                materials=tuple(reversed(proj.design.materials)),
                parts=tuple(reversed(proj.design.parts)),
                instances=tuple(reversed(proj.design.instances)),
                joints=tuple(reversed(proj.design.joints)),
                actuators=tuple(reversed(proj.design.actuators)),
                schedule=proj.design.schedule,
            )
        }
    )

    b1 = export_assembly_bundle(proj, assembly_name="car", include_stl=True)
    b2 = export_assembly_bundle(reordered, assembly_name="car", include_stl=True)

    assert b1.project_hash == b2.project_hash
    assert b1.manifest_json == b2.manifest_json
    assert b1.assembly_step.data == b2.assembly_step.data
    assert b1.part_step_files == b2.part_step_files
    assert b1.part_stl_files == b2.part_stl_files
    assert b1.zip_bytes == b2.zip_bytes
    assert manifest_to_json(b1.manifest) == b1.manifest_json


# --- Error handling, tamper detection, and HW-02a export_policy hook -------------------------------------------------


def test_assembly_export_rejects_empty_and_incomplete_projects():
    empty_proj = _load_example("Project.empty.json")
    with pytest.raises(AssemblyExportError, match="zero instances"):
        export_assembly_bundle(empty_proj)
    with pytest.raises(AssemblyExportError, match="zero instances"):
        export_assembly_step(empty_proj)

    # Project with a missing PartDef must be refused via ProjectIncomplete
    proj = _load_example("Project.four-wheel-car.json")
    missing_part_proj = proj.model_copy(
        update={"design": proj.design.model_copy(update={"parts": proj.design.parts[1:]})}
    )
    with pytest.raises(ProjectIncomplete):
        export_assembly_bundle(missing_part_proj)


def test_assembly_export_zip_verification_catches_tampering_and_missing_files():
    proj = _load_example("Project.four-wheel-car.json")
    bundle = export_assembly_bundle(proj)

    # Tamper with one part STEP file inside the ZIP
    buf_tampered = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(bundle.zip_bytes), "r") as zin, zipfile.ZipFile(buf_tampered, "w") as zout:
        first_part_path = bundle.manifest.part_files[0].step_path
        for item in zin.infolist():
            data = zin.read(item.filename)
            if item.filename == first_part_path:
                data = data + b"\n/* tampered */\n"
            zout.writestr(item, data)

    with pytest.raises(AssemblyExportError, match="SHA-256 mismatch"):
        verify_assembly_zip(buf_tampered.getvalue())

    # Remove manifest.json from the ZIP
    buf_no_manifest = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(bundle.zip_bytes), "r") as zin, zipfile.ZipFile(buf_no_manifest, "w") as zout:
        for item in zin.infolist():
            if item.filename != ASSEMBLY_MANIFEST_FILENAME:
                zout.writestr(item, zin.read(item.filename))

    with pytest.raises(AssemblyExportError, match="missing 'manifest.json'"):
        verify_assembly_zip(buf_no_manifest.getvalue())


def test_assembly_export_respects_hw02a_export_policy_hook(monkeypatch):
    """Forward compatibility with HW-02a: parts carrying non-'exportable' export_policy are blocked."""
    proj = _load_example("Project.four-wheel-car.json")
    from kinetra_engine.export import cad as cad_mod

    orig_check = cad_mod._check_export_policy

    def _reject_first_part(part):
        if part.id == proj.design.parts[0].id:
            fake = SimpleNamespace(id=part.id, export_policy="game_only")
            return orig_check(fake)  # type: ignore[arg-type]
        return orig_check(part)

    monkeypatch.setattr(cad_mod, "_check_export_policy", _reject_first_part)
    with pytest.raises(CadExportError, match="export_policy='game_only'"):
        export_assembly_bundle(proj)
    with pytest.raises(CadExportError, match="export_policy='game_only'"):
        export_assembly_step(proj)
