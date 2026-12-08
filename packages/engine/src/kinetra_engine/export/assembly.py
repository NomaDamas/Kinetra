"""Deterministic whole-assembly CAD export, placement manifest JSON, and ZIP bundle (HW-02c).

Turns a `Project` (`DesignSpec` + `PartDef` + `Material`) into:
1. **Whole-assembly STEP (`assembly.step`)**: every `DesignSpec.instances` solid built via
   `kinetra_engine.export.cad.build_part_solid_mm`, transformed to its world pose `(position_mm, quaternion)` in
   Kinetra's right-handed `+Z` up millimetre frame, and assembled into a deterministic OCCT multi-body
   `Compound` (or optionally fused via `AssemblyStepMode.FUSE` / `FUSE_FIXED_GROUPS`).
2. **Per-part CAD files (`parts/<file_stem>.step` and optional `parts/<file_stem>.stl`)**: one deterministic
   part-local CAD file per distinct `(part_id, resolved_parameters)` configuration so identical instances share a
   single file while parametrically overridden instances receive distinct files.
3. **Placement manifest (`manifest.json`)**: canonical JSON describing:
   - project identity (`project_hash`, `planet`, coordinate frame, units, kernel version, V5 provenance summary),
   - exported part files (`part_files[]`: file paths, resolved parameters, volumes, definition hashes, V5 badges),
   - placed instances (`instances[]`: instance ID, part ID, file path, material, world position in `m` and `mm`,
     unit quaternion `{x, y, z, w}`, effective mass & local centre of mass, density, V5 provenance),
   - kinematic joints (`joints[]`: joint ID, kind, `a`/`b` instance & snap point, axis, limits, break threshold,
     world anchor position),
   - summary mass & world centre of mass (`summary`: `total_mass_kg`, `center_of_mass_m`, `center_of_mass_mm`,
     `total_volume_m3`, `total_volume_mm3`).
4. **Deterministic ZIP bundle (`export_assembly_zip` / `write_assembly_zip`)**: packages `manifest.json`,
   `assembly.step`, and `parts/*.step` (plus optional `parts/*.stl`) into a single bit-for-bit reproducible ZIP
   archive with fixed entry timestamps (`(1980, 1, 1, 0, 0, 0)`), sorted member order, and normalized permissions.
5. **Independent verification (`verify_assembly_manifest` / `verify_assembly_zip`)**: re-places each instance from
   `manifest.json` (and optionally re-imports every part STEP file from the ZIP archive via OCCT) to compute the
   reconstructed total mass and world centre of mass, verifying exact consistency with the source `Project`.

Conventions (HW-02c)
--------------------
- **Units & Frame:** right-handed `+Z` up (`kinetra_core.conventions.COORDINATE_FRAME`). Geometry in STEP/STL is in
  millimetres (`1 m = 1e3 mm`); manifest poses store metres (`position_m`) and millimetres (`position_mm`) plus
  unit quaternions as named `{x, y, z, w}` objects (`kinetra_core.conventions.QUATERNION_COMPONENTS`).
- **Determinism:** canonicalizes the `Project` via `kinetra_core.canonical_order` first so permuted input orders
  produce byte-for-bit identical `manifest.json`, `assembly.step`, part files, and ZIP archives.
- **V5 Provenance:** preserves every part/material/pose badge and source reference; refuses incomplete projects
  via `require_complete` and respects the HW-02a `export_policy` hook on `PartDef`.
- **No fabricated or hardcoded physics constants:** never hardcodes gravity or liquid densities; derives all
  geometry, volumes, masses, and centres of mass solely from the `Project` definitions and OCCT kernel.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import re
import zipfile
from collections import defaultdict
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING, Any

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    DesignSpec,
    Instance,
    Joint,
    JointKind,
    Material,
    PartDef,
    PartRole,
    Project,
    Quantity,
    canonical_order,
    definition_hash,
    project_hash,
    require_complete,
)
from kinetra_core.conventions import COORDINATE_FRAME, QUATERNION_COMPONENTS
from pydantic import BaseModel, ConfigDict, Field

from ..compiler.bodytree import mv, qnorm, quat_of, rot, vadd
from ..parts import PartCache, ShapeError, assembly_mass
from ..parts.kernel import DEFAULT_KERNEL_TOLERANCE, integrate_solid_properties, kernel_version_string
from ..statics.twr import BADGE_STRENGTH, weakest
from .cad import (
    CAD_COORDINATE_FRAME,
    CAD_UNIT,
    DEFAULT_STEP_TIMESTAMP,
    DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    DEFAULT_STL_LINEAR_DEFLECTION_MM,
    M3_PER_MM3,
    MM_PER_METER,
    BoundingBoxMm,
    CadExportError,
    StepSchema,
    StlFormat,
    _export_solid_to_step_bytes,
    _export_solid_to_stl_bytes,
    _sanitize_ascii,
    _shape_bbox_mm,
    build_part_solid_mm,
    read_step_metrics,
)

if TYPE_CHECKING:
    from build123d import Shape as B3DShape

ASSEMBLY_MANIFEST_SCHEMA_VERSION = "1.0.0"
ASSEMBLY_MANIFEST_FILENAME = "manifest.json"
ASSEMBLY_STEP_FILENAME = "assembly.step"
ASSEMBLY_PARTS_DIR = "parts"

# Fixed DOS epoch timestamp (1980-01-01 00:00:00) for bit-for-bit reproducible ZIP archives.
DEFAULT_ZIP_DATE_TIME: tuple[int, int, int, int, int, int] = (1980, 1, 1, 0, 0, 0)


class AssemblyExportError(CadExportError):
    """Raised when an assembly cannot be exported or a manifest/ZIP fails verification."""


class AssemblyStepMode(StrEnum):
    """How placed instance solids are combined into the whole-assembly STEP shape."""

    COMPOUND = "compound"
    """Keep every instance solid as a distinct named body inside one OCCT Compound (default)."""

    FUSE_FIXED_GROUPS = "fuse_fixed_groups"
    """Boolean-fuse instances linked by unbreakable fixed joints into rigid-body groups inside a Compound."""

    FUSE = "fuse"
    """Boolean-fuse all placed instance solids into a single merged shape."""


class QuatXYZW(BaseModel):
    """Unit quaternion in Kinetra's named `{x, y, z, w}` convention."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    x: float
    y: float
    z: float
    w: float


class Vec3(BaseModel):
    """3D Cartesian vector `(x, y, z)`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    x: float
    y: float
    z: float


class BBoxMmModel(BaseModel):
    """Axis-aligned bounding box in millimetres."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    min_x: float
    min_y: float
    min_z: float
    max_x: float
    max_y: float
    max_z: float


class ManifestParameter(BaseModel):
    """Resolved parameter value for an exported part variant, retaining V5 provenance."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    value: float
    unit: str
    badge: Badge
    badge_label_ko: str
    source_ref: str
    source_locator: str | None = None
    source_url: str | None = None


class ManifestProvenance(BaseModel):
    """V5 provenance record attached to manifest entries."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    badge: Badge
    badge_label_ko: str
    source_ref: str
    source_locator: str | None = None
    source_url: str | None = None
    declared_by: str | None = None


class PartFileEntry(BaseModel):
    """One deterministic part-local CAD asset inside `parts/`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    variant_key: str
    part_id: str
    part_name: str
    role: PartRole | None = None
    part_definition_hash: str
    step_path: str
    step_sha256: str
    stl_path: str | None = None
    stl_sha256: str | None = None
    unit: str = CAD_UNIT
    coordinate_frame: str = CAD_COORDINATE_FRAME
    volume_mm3: float
    volume_m3: float
    center_of_mass_local_mm: Vec3
    center_of_mass_local_m: Vec3
    bbox_local_mm: BBoxMmModel
    parameters: tuple[ManifestParameter, ...]
    instance_ids: tuple[str, ...]
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge


class InstancePlacementEntry(BaseModel):
    """One placed instance in the assembly placement manifest."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    instance_id: str
    part_id: str
    part_name: str
    role: PartRole | None = None
    variant_key: str
    step_path: str
    stl_path: str | None = None
    material_id: str | None = None
    material_name: str | None = None
    uses_declared_mass: bool
    density_kg_m3: float
    mass_kg: float
    volume_m3: float
    volume_mm3: float
    position_m: Vec3
    position_mm: Vec3
    orientation: QuatXYZW
    center_of_mass_local_m: Vec3
    center_of_mass_world_m: Vec3
    center_of_mass_world_mm: Vec3
    pose_provenance: ManifestProvenance
    mass_input_badges: tuple[Badge, ...]
    mass_weakest_badge: Badge


class JointManifestEntry(BaseModel):
    """One kinematic joint connection recorded in the placement manifest."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    joint_id: str
    kind: JointKind
    a_instance: str
    a_snap_point: str
    b_instance: str
    b_snap_point: str
    axis_local_a_snap: Vec3 | None = None
    axis_world: Vec3 | None = None
    anchor_world_m: Vec3 | None = None
    anchor_world_mm: Vec3 | None = None
    limit_lower: float | None = None
    limit_upper: float | None = None
    limit_unit: str | None = None
    break_threshold_n: float | None = None
    axis_provenance: ManifestProvenance | None = None


class AssemblyMassSummary(BaseModel):
    """Aggregate physical metrics computed across all placed instances."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    instance_count: int = Field(ge=0)
    unique_part_variant_count: int = Field(ge=0)
    joint_count: int = Field(ge=0)
    total_mass_kg: float
    total_volume_m3: float
    total_volume_mm3: float
    center_of_mass_m: Vec3
    center_of_mass_mm: Vec3
    bbox_mm: BBoxMmModel
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None = None


class AssemblyManifest(BaseModel):
    """Canonical placement manifest JSON schema (`manifest.json`, HW-02c)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = ASSEMBLY_MANIFEST_SCHEMA_VERSION
    project_hash: str
    planet: str
    assembly_name: str
    assembly_step_path: str | None = None
    assembly_step_sha256: str | None = None
    assembly_step_mode: AssemblyStepMode | None = None
    step_schema: StepSchema
    unit_cad: str = CAD_UNIT
    unit_physics: str = "m"
    coordinate_frame: str = COORDINATE_FRAME
    quaternion_order: tuple[str, str, str, str] = QUATERNION_COMPONENTS
    kernel_version: str
    part_files: tuple[PartFileEntry, ...]
    instances: tuple[InstancePlacementEntry, ...]
    joints: tuple[JointManifestEntry, ...]
    summary: AssemblyMassSummary


@dataclass(frozen=True)
class AssemblyStepResult:
    """Whole-assembly STEP payload and aggregate geometric metrics."""

    assembly_name: str
    project_hash: str
    schema: StepSchema
    mode: AssemblyStepMode
    unit: str
    coordinate_frame: str
    kernel_version: str
    instance_count: int
    solid_count: int
    volume_mm3: float
    volume_m3: float
    center_of_mass_mm: tuple[float, float, float]
    bbox_mm: BoundingBoxMm
    data: bytes

    @property
    def text(self) -> str:
        return self.data.decode("utf-8")


@dataclass(frozen=True)
class AssemblyExportBundle:
    """Complete HW-02c export: whole-assembly STEP, per-part CAD files, manifest JSON, and ZIP archive."""

    assembly_name: str
    project_hash: str
    manifest: AssemblyManifest
    manifest_json: str
    assembly_step: AssemblyStepResult
    part_step_files: Mapping[str, bytes]
    part_stl_files: Mapping[str, bytes]
    zip_bytes: bytes


@dataclass(frozen=True)
class PlacementVerification:
    """Mass & centre-of-mass reconstructed purely from a placement manifest (and optional STEP files)."""

    instance_count: int
    total_mass_kg: float
    center_of_mass_m: tuple[float, float, float]
    center_of_mass_mm: tuple[float, float, float]
    total_volume_m3: float
    used_step_geometry: bool


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _vec3(vals: tuple[float, float, float]) -> Vec3:
    return Vec3(x=_clean_zero(vals[0]), y=_clean_zero(vals[1]), z=_clean_zero(vals[2]))


def _bbox_model(bb: BoundingBoxMm) -> BBoxMmModel:
    return BBoxMmModel(
        min_x=_clean_zero(bb.min_x),
        min_y=_clean_zero(bb.min_y),
        min_z=_clean_zero(bb.min_z),
        max_x=_clean_zero(bb.max_x),
        max_y=_clean_zero(bb.max_y),
        max_z=_clean_zero(bb.max_z),
    )


def _sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _order_badges(badges: list[Badge] | tuple[Badge, ...]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _prov_record(prov: Any) -> ManifestProvenance:
    return ManifestProvenance(
        badge=prov.badge,
        badge_label_ko=BADGE_LABEL_KO[prov.badge],
        source_ref=prov.source.ref,
        source_locator=prov.source.locator,
        source_url=prov.source.url,
        declared_by=prov.source.declared_by,
    )


def _resolved_manifest_params(part: PartDef, inst: Instance) -> tuple[ManifestParameter, ...]:
    overrides = {p.name: p for p in inst.parameters}
    out: list[ManifestParameter] = []
    for pdef in sorted(part.parameters, key=lambda p: p.name):
        q: Quantity = overrides.get(pdef.name, pdef.default)
        out.append(
            ManifestParameter(
                name=pdef.name,
                value=_clean_zero(q.value),
                unit=q.unit.value,
                badge=q.badge,
                badge_label_ko=BADGE_LABEL_KO[q.badge],
                source_ref=q.source.ref,
                source_locator=q.source.locator,
                source_url=q.source.url,
            )
        )
    return tuple(out)


def _variant_signature(part: PartDef, params: tuple[ManifestParameter, ...]) -> tuple[Any, ...]:
    return (part.id, tuple((p.name, repr(p.value), p.unit) for p in params))


def _transform_solid_mm(
    solid_mm: B3DShape,
    position_m: tuple[float, float, float],
    quat_xyzw: tuple[float, float, float, float],
    *,
    label: str,
) -> B3DShape:
    """Place a part-local mm solid at world `(position_m * MM_PER_METER, quat_xyzw)` in OCCT."""
    import build123d
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Quaternion, gp_Trsf, gp_Vec

    qx, qy, qz, qw = quat_xyzw
    n = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if not (math.isfinite(n) and n > 0.0):
        raise AssemblyExportError(f"invalid quaternion norm for {label!r}: {quat_xyzw!r}")
    qx, qy, qz, qw = qx / n, qy / n, qz / n, qw / n

    trsf = gp_Trsf()
    trsf.SetTransformation(
        gp_Quaternion(qx, qy, qz, qw),
        gp_Vec(
            position_m[0] * MM_PER_METER,
            position_m[1] * MM_PER_METER,
            position_m[2] * MM_PER_METER,
        ),
    )
    placed = build123d.Shape(BRepBuilderAPI_Transform(solid_mm.wrapped, trsf, True).Shape())
    placed.label = _sanitize_ascii(label)
    return placed


def _fuse_shapes(shapes: list[B3DShape], *, label: str) -> B3DShape:
    """Boolean-fuse a non-empty sequence of OCCT solids deterministically."""
    import build123d
    from OCP.BRepAlgoAPI import BRepAlgoAPI_Fuse

    if not shapes:
        raise AssemblyExportError(f"cannot fuse empty shape list for {label!r}")
    acc = shapes[0]
    for nxt in shapes[1:]:
        op = BRepAlgoAPI_Fuse(acc.wrapped, nxt.wrapped)
        op.Build()
        if not op.IsDone():
            raise AssemblyExportError(f"OCCT boolean fuse failed for {label!r}")
        acc = build123d.Shape(op.Shape())
    acc.label = _sanitize_ascii(label)
    return acc


def _fixed_groups(design: DesignSpec) -> list[tuple[str, ...]]:
    """Group instance IDs connected by unbreakable `fixed` joints (same welding rule as `BodyTree`)."""
    parent: dict[str, str] = {inst.id: inst.id for inst in design.instances}

    def find(x: str) -> str:
        while parent[x] != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    def union(a: str, b: str) -> None:
        ra, rb = find(a), find(b)
        if ra == rb:
            return
        if ra < rb:
            parent[rb] = ra
        else:
            parent[ra] = rb

    for j in design.joints:
        if j.kind is JointKind.FIXED and j.break_threshold is None:
            union(j.a.instance, j.b.instance)

    buckets: dict[str, list[str]] = defaultdict(list)
    for inst in design.instances:
        buckets[find(inst.id)].append(inst.id)
    return [tuple(sorted(v)) for _, v in sorted(buckets.items(), key=lambda kv: kv[0])]


def _build_assembly_shape(
    ordered_design: DesignSpec,
    placed_by_id: Mapping[str, B3DShape],
    *,
    mode: AssemblyStepMode,
    assembly_name: str,
) -> B3DShape:
    import build123d

    clean_name = _sanitize_ascii(assembly_name, fallback="kinetra_assembly")
    ordered_ids = [inst.id for inst in ordered_design.instances]
    if not ordered_ids:
        raise AssemblyExportError("cannot export whole-assembly STEP for a project with zero instances")

    if mode is AssemblyStepMode.COMPOUND:
        return build123d.Compound(children=[placed_by_id[iid] for iid in ordered_ids], label=clean_name)

    if mode is AssemblyStepMode.FUSE:
        fused = _fuse_shapes([placed_by_id[iid] for iid in ordered_ids], label=clean_name)
        return fused

    if mode is AssemblyStepMode.FUSE_FIXED_GROUPS:
        group_shapes: list[B3DShape] = []
        for group_ids in _fixed_groups(ordered_design):
            group_label = group_ids[0] if len(group_ids) == 1 else f"group_{group_ids[0]}"
            if len(group_ids) == 1:
                group_shapes.append(placed_by_id[group_ids[0]])
            else:
                group_shapes.append(_fuse_shapes([placed_by_id[iid] for iid in group_ids], label=group_label))
        return build123d.Compound(children=group_shapes, label=clean_name)

    raise AssemblyExportError(f"unsupported assembly STEP mode: {mode!r}")


def _joint_world_anchor_and_axis(
    joint: Joint,
    instances_by_id: Mapping[str, Instance],
    parts_by_id: Mapping[str, PartDef],
) -> tuple[Vec3 | None, Vec3 | None, Vec3 | None, Vec3 | None]:
    """Compute `(axis_local_a_snap, axis_world, anchor_world_m, anchor_world_mm)` for `joint`."""
    inst_a = instances_by_id[joint.a.instance]
    part_a = parts_by_id[inst_a.part]
    snap_map = {s.id: s for s in part_a.snap_points}
    snap_a = snap_map.get(joint.a.snap_point)

    param_vals = {p.name: p.default.value for p in part_a.parameters}
    for ov in inst_a.parameters:
        param_vals[ov.name] = ov.value

    inst_pos = (inst_a.pose.position.x, inst_a.pose.position.y, inst_a.pose.position.z)
    inst_q = quat_of(inst_a.pose.orientation)
    inst_r = rot(inst_q)

    anchor_m: Vec3 | None = None
    anchor_mm: Vec3 | None = None
    axis_local: Vec3 | None = None
    axis_world: Vec3 | None = None

    if snap_a is not None:
        snap_local = snap_a.position.evaluate(param_vals)
        aw = vadd(inst_pos, mv(inst_r, snap_local))
        anchor_m = _vec3(aw)
        anchor_mm = _vec3((aw[0] * MM_PER_METER, aw[1] * MM_PER_METER, aw[2] * MM_PER_METER))

        if joint.kind is not JointKind.FIXED:
            u_local = joint.unit_axis
            axis_local = _vec3(u_local)
            snap_r = rot(quat_of(snap_a.orientation))
            u_part = mv(snap_r, u_local)
            u_world = mv(inst_r, u_part)
            norm = math.hypot(*u_world)
            if norm > 0.0:
                u_world = (u_world[0] / norm, u_world[1] / norm, u_world[2] / norm)
            axis_world = _vec3(u_world)
    elif joint.kind is not JointKind.FIXED:
        axis_local = _vec3(joint.unit_axis)

    return axis_local, axis_world, anchor_m, anchor_mm


def _project_world_mass_and_com(
    ordered_design: DesignSpec,
    inst_mass_map: Mapping[str, Any],
) -> tuple[float, tuple[float, float, float]]:
    """Compute exact total mass [kg] and world centre of mass [m] from `DesignSpec` poses and `assembly_mass`."""
    total_mass = _clean_zero(math.fsum(inst_mass_map[inst.id].mass for inst in ordered_design.instances))
    if total_mass <= 0.0:
        return 0.0, (0.0, 0.0, 0.0)

    wx_terms: list[float] = []
    wy_terms: list[float] = []
    wz_terms: list[float] = []
    for inst in ordered_design.instances:
        im = inst_mass_map[inst.id]
        m = im.mass
        local_com = (
            im.properties.center_of_mass.x,
            im.properties.center_of_mass.y,
            im.properties.center_of_mass.z,
        )
        pos = (inst.pose.position.x, inst.pose.position.y, inst.pose.position.z)
        world_com = vadd(pos, mv(rot(quat_of(inst.pose.orientation)), local_com))
        wx_terms.append(m * world_com[0])
        wy_terms.append(m * world_com[1])
        wz_terms.append(m * world_com[2])

    com = (
        _clean_zero(math.fsum(wx_terms) / total_mass),
        _clean_zero(math.fsum(wy_terms) / total_mass),
        _clean_zero(math.fsum(wz_terms) / total_mass),
    )
    return total_mass, com


_NAUO_ID_RE = re.compile(rb"(NEXT_ASSEMBLY_USAGE_OCCURRENCE\()('[^']*')")


def _canonicalize_step_bytes(raw: bytes) -> bytes:
    """Normalize OCCT process-global NEXT_ASSEMBLY_USAGE_OCCURRENCE counters to 1..N for determinism."""
    counter = 0

    def _repl(match: re.Match[bytes]) -> bytes:
        nonlocal counter
        counter += 1
        return match.group(1) + f"'{counter}'".encode("ascii")

    return _NAUO_ID_RE.sub(_repl, raw)


def _build_deterministic_zip(entries: Mapping[str, bytes]) -> bytes:
    """Create a bit-for-bit reproducible ZIP archive with sorted entries and fixed DOS timestamps."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
        for arcname in sorted(entries.keys()):
            info = zipfile.ZipInfo(filename=arcname, date_time=DEFAULT_ZIP_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3  # Unix
            info.external_attr = 0o100644 << 16
            zf.writestr(info, entries[arcname])
    return buf.getvalue()


def export_assembly_step(
    project: Project,
    *,
    assembly_name: str = "kinetra-assembly",
    schema: StepSchema | str = StepSchema.AP214,
    mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
) -> AssemblyStepResult:
    """Export the whole assembly of `project` to a single deterministic STEP file (mm, +Z up)."""
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design
    if not design.instances:
        raise AssemblyExportError("cannot export whole-assembly STEP for a project with zero instances")

    step_schema = schema if isinstance(schema, StepSchema) else StepSchema(schema.upper())
    step_mode = mode if isinstance(mode, AssemblyStepMode) else AssemblyStepMode(mode.lower())
    parts_by_id = {p.id: p for p in design.parts}

    # Build each unique (part_id, resolved_parameters) solid once, then transform per instance.
    variant_solids: dict[tuple[Any, ...], B3DShape] = {}
    placed_by_id: dict[str, B3DShape] = {}

    for inst in design.instances:
        part = parts_by_id[inst.part]
        params_manifest = _resolved_manifest_params(part, inst)
        sig = _variant_signature(part, params_manifest)
        if sig not in variant_solids:
            overrides: Mapping[str, Quantity] = {p.name: p for p in inst.parameters}
            variant_solids[sig] = build_part_solid_mm(part, overrides, check_policy=check_policy)
        q = inst.pose.orientation
        pos = inst.pose.position
        placed_by_id[inst.id] = _transform_solid_mm(
            variant_solids[sig],
            (pos.x, pos.y, pos.z),
            (q.x, q.y, q.z, q.w),
            label=inst.id,
        )

    assembly_shape = _build_assembly_shape(design, placed_by_id, mode=step_mode, assembly_name=assembly_name)
    vol_mm3, com_mm, _, _ = integrate_solid_properties(assembly_shape, eps=DEFAULT_KERNEL_TOLERANCE)
    bbox_mm = _shape_bbox_mm(assembly_shape)
    data = _canonicalize_step_bytes(
        _export_solid_to_step_bytes(
        assembly_shape,
        part_id=assembly_name,
        schema=step_schema,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
    )
    )
    return AssemblyStepResult(
        assembly_name=assembly_name,
        project_hash=digest,
        schema=step_schema,
        mode=step_mode,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kernel_version_string(),
        instance_count=len(design.instances),
        solid_count=len(assembly_shape.solids()),
        volume_mm3=vol_mm3,
        volume_m3=vol_mm3 * M3_PER_MM3,
        center_of_mass_mm=com_mm,
        bbox_mm=bbox_mm,
        data=data,
    )


def manifest_to_json(manifest: AssemblyManifest) -> str:
    """Serialize `AssemblyManifest` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = manifest.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def export_assembly_bundle(
    project: Project,
    *,
    assembly_name: str = "kinetra-assembly",
    step_schema: StepSchema | str = StepSchema.AP214,
    step_mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
    include_stl: bool = False,
    stl_fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
    cache: PartCache | None = None,
) -> AssemblyExportBundle:
    """Export a `Project` into a whole-assembly STEP, per-part STEP/STL files, placement manifest JSON, and ZIP.

    - Refuses incomplete projects (`ProjectIncomplete`) and empty assemblies (`AssemblyExportError`).
    - Canonicalizes input ordering (`canonical_order`) so output is bit-for-bit reproducible regardless of input order.
    - Respects `PartDef.export_policy` when `check_policy=True` (HW-02a compatibility hook).
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design
    if not design.instances:
        raise AssemblyExportError("cannot export assembly bundle for a project with zero instances")

    schema = step_schema if isinstance(step_schema, StepSchema) else StepSchema(step_schema.upper())
    mode = step_mode if isinstance(step_mode, AssemblyStepMode) else AssemblyStepMode(step_mode.lower())
    s_fmt = stl_fmt if isinstance(stl_fmt, StlFormat) else StlFormat(stl_fmt.lower())

    try:
        am = assembly_mass(design, cache=cache)
    except ShapeError as exc:
        raise AssemblyExportError(f"cannot compute assembly mass: {exc}") from exc

    parts_by_id: dict[str, PartDef] = {p.id: p for p in design.parts}
    materials_by_id: dict[str, Material] = {m.id: m for m in design.materials}
    instances_by_id: dict[str, Instance] = {i.id: i for i in design.instances}
    inst_mass_map = {row.instance: row for row in am.instances}
    kver = kernel_version_string()

    # Group instances by (part_id, resolved_parameters) so identical variants share one CAD file in parts/.
    groups: dict[tuple[Any, ...], list[tuple[Instance, tuple[ManifestParameter, ...]]]] = defaultdict(list)
    for inst in design.instances:
        part = parts_by_id[inst.part]
        mp = _resolved_manifest_params(part, inst)
        groups[_variant_signature(part, mp)].append((inst, mp))

    part_step_files: dict[str, bytes] = {}
    part_stl_files: dict[str, bytes] = {}
    part_file_entries: list[PartFileEntry] = []
    placed_by_id: dict[str, B3DShape] = {}
    variant_info_by_inst: dict[str, tuple[str, str, str | None]] = {}

    # Count distinct parameter configurations per part_id for deterministic, human-readable filenames.
    configs_per_part: dict[str, int] = defaultdict(int)
    for sig in groups:
        configs_per_part[sig[0]] += 1
    seen_per_part: dict[str, int] = defaultdict(int)

    for sig in sorted(groups.keys()):
        entries = sorted(groups[sig], key=lambda item: item[0].id)
        first_inst, first_params = entries[0]
        part = parts_by_id[first_inst.part]
        seen_per_part[part.id] += 1
        idx = seen_per_part[part.id]

        stem = _sanitize_ascii(part.id)
        variant_key = stem if configs_per_part[part.id] == 1 else f"{stem}__v{idx}"
        step_path = f"{ASSEMBLY_PARTS_DIR}/{variant_key}.step"
        stl_path = f"{ASSEMBLY_PARTS_DIR}/{variant_key}.stl" if include_stl else None

        overrides: Mapping[str, Quantity] = {p.name: p for p in first_inst.parameters}
        solid_mm = build_part_solid_mm(part, overrides, check_policy=check_policy)
        vol_mm3, com_mm, _, _ = integrate_solid_properties(solid_mm, eps=DEFAULT_KERNEL_TOLERANCE)
        bbox_mm = _shape_bbox_mm(solid_mm)

        step_bytes = _canonicalize_step_bytes(
            _export_solid_to_step_bytes(
            solid_mm,
            part_id=variant_key,
            schema=schema,
            write_pcurves=write_pcurves,
            timestamp=timestamp,
        )
        )
        part_step_files[step_path] = step_bytes

        stl_sha: str | None = None
        if include_stl and stl_path is not None:
            stl_bytes = _export_solid_to_stl_bytes(
                solid_mm,
                part_id=variant_key,
                fmt=s_fmt,
                linear_deflection_mm=linear_deflection_mm,
                angular_deflection_rad=angular_deflection_rad,
            )
            part_stl_files[stl_path] = stl_bytes
            stl_sha = _sha256_hex(stl_bytes)

        inst_ids = tuple(inst.id for inst, _ in entries)
        v_badges: list[Badge] = [p.badge for p in first_params]
        if part.shape is not None:
            v_badges.append(part.shape.badge)
        for iid in inst_ids:
            v_badges.extend(inst_mass_map[iid].properties.derivation.input_badges)
        ordered_vb = _order_badges(v_badges)

        part_file_entries.append(
            PartFileEntry(
                variant_key=variant_key,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                part_definition_hash=definition_hash(part),
                step_path=step_path,
                step_sha256=_sha256_hex(step_bytes),
                stl_path=stl_path,
                stl_sha256=stl_sha,
                unit=CAD_UNIT,
                coordinate_frame=CAD_COORDINATE_FRAME,
                volume_mm3=_clean_zero(vol_mm3),
                volume_m3=_clean_zero(vol_mm3 * M3_PER_MM3),
                center_of_mass_local_mm=_vec3(com_mm),
                center_of_mass_local_m=_vec3(
                    (com_mm[0] / MM_PER_METER, com_mm[1] / MM_PER_METER, com_mm[2] / MM_PER_METER)
                ),
                bbox_local_mm=_bbox_model(bbox_mm),
                parameters=first_params,
                instance_ids=inst_ids,
                input_badges=ordered_vb,
                weakest_badge=weakest(ordered_vb),
            )
        )

        # Place every instance using this built variant solid.
        for inst, _ in entries:
            variant_info_by_inst[inst.id] = (variant_key, step_path, stl_path)
            q = inst.pose.orientation
            pos = inst.pose.position
            placed_by_id[inst.id] = _transform_solid_mm(
                solid_mm,
                (pos.x, pos.y, pos.z),
                (q.x, q.y, q.z, q.w),
                label=inst.id,
            )

    # Whole-assembly STEP
    assembly_shape = _build_assembly_shape(design, placed_by_id, mode=mode, assembly_name=assembly_name)
    asm_vol_mm3, asm_com_mm, _, _ = integrate_solid_properties(assembly_shape, eps=DEFAULT_KERNEL_TOLERANCE)
    asm_bbox_mm = _shape_bbox_mm(assembly_shape)
    asm_step_bytes = _canonicalize_step_bytes(
        _export_solid_to_step_bytes(
        assembly_shape,
        part_id=assembly_name,
        schema=schema,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
    )
    )
    assembly_step_res = AssemblyStepResult(
        assembly_name=assembly_name,
        project_hash=digest,
        schema=schema,
        mode=mode,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kver,
        instance_count=len(design.instances),
        solid_count=len(assembly_shape.solids()),
        volume_mm3=asm_vol_mm3,
        volume_m3=asm_vol_mm3 * M3_PER_MM3,
        center_of_mass_mm=asm_com_mm,
        bbox_mm=asm_bbox_mm,
        data=asm_step_bytes,
    )

    # Instance placement manifest entries
    instance_entries: list[InstancePlacementEntry] = []
    all_badges: list[Badge] = list(am.input_badges)

    for inst in design.instances:
        part = parts_by_id[inst.part]
        mat = materials_by_id[inst.material] if inst.material is not None else None
        im = inst_mass_map[inst.id]
        variant_key, step_path, stl_path = variant_info_by_inst[inst.id]

        pos_m = (inst.pose.position.x, inst.pose.position.y, inst.pose.position.z)
        pos_mm = (pos_m[0] * MM_PER_METER, pos_m[1] * MM_PER_METER, pos_m[2] * MM_PER_METER)
        qw, qx, qy, qz = quat_of(inst.pose.orientation)

        local_com_m = (
            im.properties.center_of_mass.x,
            im.properties.center_of_mass.y,
            im.properties.center_of_mass.z,
        )
        world_com_m = vadd(pos_m, mv(rot((qw, qx, qy, qz)), local_com_m))
        world_com_mm = (
            world_com_m[0] * MM_PER_METER,
            world_com_m[1] * MM_PER_METER,
            world_com_m[2] * MM_PER_METER,
        )

        inst_badges = _order_badges(list(im.properties.derivation.input_badges))
        all_badges.append(inst.pose.badge)

        instance_entries.append(
            InstancePlacementEntry(
                instance_id=inst.id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                variant_key=variant_key,
                step_path=step_path,
                stl_path=stl_path,
                material_id=mat.id if mat is not None else None,
                material_name=mat.name if mat is not None else None,
                uses_declared_mass=part.mass_parameter is not None,
                density_kg_m3=_clean_zero(im.properties.derivation.density.value),
                mass_kg=_clean_zero(im.mass),
                volume_m3=_clean_zero(im.properties.volume.value),
                volume_mm3=_clean_zero(im.properties.volume.value / M3_PER_MM3),
                position_m=_vec3(pos_m),
                position_mm=_vec3(pos_mm),
                orientation=QuatXYZW(
                    x=_clean_zero(qx),
                    y=_clean_zero(qy),
                    z=_clean_zero(qz),
                    w=_clean_zero(qw),
                ),
                center_of_mass_local_m=_vec3(local_com_m),
                center_of_mass_world_m=_vec3(world_com_m),
                center_of_mass_world_mm=_vec3(world_com_mm),
                pose_provenance=_prov_record(inst.pose),
                mass_input_badges=inst_badges,
                mass_weakest_badge=weakest(inst_badges),
            )
        )

    # Joint entries
    joint_entries: list[JointManifestEntry] = []
    for j in design.joints:
        axis_local, axis_world, anchor_m, anchor_mm = _joint_world_anchor_and_axis(j, instances_by_id, parts_by_id)
        if j.axis is not None:
            all_badges.append(j.axis.badge)
        joint_entries.append(
            JointManifestEntry(
                joint_id=j.id,
                kind=j.kind,
                a_instance=j.a.instance,
                a_snap_point=j.a.snap_point,
                b_instance=j.b.instance,
                b_snap_point=j.b.snap_point,
                axis_local_a_snap=axis_local,
                axis_world=axis_world,
                anchor_world_m=anchor_m,
                anchor_world_mm=anchor_mm,
                limit_lower=_clean_zero(j.limits.lower.value) if j.limits is not None else None,
                limit_upper=_clean_zero(j.limits.upper.value) if j.limits is not None else None,
                limit_unit=j.limits.lower.unit.value if j.limits is not None else None,
                break_threshold_n=_clean_zero(j.break_threshold.value) if j.break_threshold is not None else None,
                axis_provenance=_prov_record(j.axis) if j.axis is not None else None,
            )
        )

    # Summary mass & world CoM
    total_mass, world_com_m = _project_world_mass_and_com(design, inst_mass_map)
    total_vol_m3 = _clean_zero(math.fsum(e.volume_m3 for e in instance_entries))
    ordered_all_badges = _order_badges(all_badges)

    summary = AssemblyMassSummary(
        instance_count=len(instance_entries),
        unique_part_variant_count=len(part_file_entries),
        joint_count=len(joint_entries),
        total_mass_kg=total_mass,
        total_volume_m3=total_vol_m3,
        total_volume_mm3=_clean_zero(total_vol_m3 / M3_PER_MM3),
        center_of_mass_m=_vec3(world_com_m),
        center_of_mass_mm=_vec3(
            (
                world_com_m[0] * MM_PER_METER,
                world_com_m[1] * MM_PER_METER,
                world_com_m[2] * MM_PER_METER,
            )
        ),
        bbox_mm=_bbox_model(asm_bbox_mm),
        input_badges=ordered_all_badges,
        weakest_badge=weakest(ordered_all_badges) if ordered_all_badges else None,
    )

    manifest = AssemblyManifest(
        project_hash=digest,
        planet=ordered.world.planet,
        assembly_name=assembly_name,
        assembly_step_path=ASSEMBLY_STEP_FILENAME,
        assembly_step_sha256=_sha256_hex(asm_step_bytes),
        assembly_step_mode=mode,
        step_schema=schema,
        kernel_version=kver,
        part_files=tuple(part_file_entries),
        instances=tuple(instance_entries),
        joints=tuple(joint_entries),
        summary=summary,
    )
    manifest_text = manifest_to_json(manifest)

    zip_entries: dict[str, bytes] = {
        ASSEMBLY_MANIFEST_FILENAME: manifest_text.encode("utf-8"),
        ASSEMBLY_STEP_FILENAME: asm_step_bytes,
    }
    zip_entries.update(part_step_files)
    zip_entries.update(part_stl_files)
    zip_bytes = _build_deterministic_zip(zip_entries)

    return AssemblyExportBundle(
        assembly_name=assembly_name,
        project_hash=digest,
        manifest=manifest,
        manifest_json=manifest_text,
        assembly_step=assembly_step_res,
        part_step_files=part_step_files,
        part_stl_files=part_stl_files,
        zip_bytes=zip_bytes,
    )


def write_assembly_step(
    project: Project,
    path: Path | str,
    *,
    assembly_name: str = "kinetra-assembly",
    schema: StepSchema | str = StepSchema.AP214,
    mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
) -> AssemblyStepResult:
    """Export whole-assembly STEP for `project` and write it to `path`."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    result = export_assembly_step(
        project,
        assembly_name=assembly_name,
        schema=schema,
        mode=mode,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
        check_policy=check_policy,
    )
    out.write_bytes(result.data)
    return result


def write_assembly_zip(
    project: Project,
    path: Path | str,
    *,
    assembly_name: str = "kinetra-assembly",
    step_schema: StepSchema | str = StepSchema.AP214,
    step_mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
    include_stl: bool = False,
    stl_fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
    cache: PartCache | None = None,
) -> AssemblyExportBundle:
    """Export the complete HW-02c assembly bundle and write its ZIP archive to `path`."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    bundle = export_assembly_bundle(
        project,
        assembly_name=assembly_name,
        step_schema=step_schema,
        step_mode=step_mode,
        include_stl=include_stl,
        stl_fmt=stl_fmt,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
        check_policy=check_policy,
        cache=cache,
    )
    out.write_bytes(bundle.zip_bytes)
    return bundle


def verify_assembly_manifest(
    manifest: AssemblyManifest | Mapping[str, Any] | str,
    *,
    part_step_files: Mapping[str, bytes] | None = None,
) -> PlacementVerification:
    """Re-place every instance strictly from `manifest` (and optional part STEP bytes) and compute total mass & CoM.

    When `part_step_files` is provided, each referenced part STEP file is re-imported through OCCT
    (`read_step_metrics`) so volume and local centre of mass come directly from the exported CAD geometry rather
    than trusting manifest metadata alone; mass is computed as `reimported_volume_m3 * instance.density_kg_m3`.
    """
    if isinstance(manifest, str):
        parsed = AssemblyManifest.model_validate_json(manifest)
    elif isinstance(manifest, Mapping):
        parsed = AssemblyManifest.model_validate(manifest)
    elif isinstance(manifest, AssemblyManifest):
        parsed = manifest
    else:
        raise TypeError(f"unsupported manifest type: {type(manifest).__name__}")

    step_metrics_cache: dict[str, tuple[float, tuple[float, float, float]]] = {}
    used_step = part_step_files is not None

    if part_step_files is not None:
        for pf in parsed.part_files:
            if pf.step_path not in part_step_files:
                raise AssemblyExportError(f"missing part STEP file in archive: {pf.step_path!r}")
            raw = part_step_files[pf.step_path]
            if _sha256_hex(raw) != pf.step_sha256:
                raise AssemblyExportError(f"SHA-256 mismatch for part STEP file {pf.step_path!r}")
            m = read_step_metrics(raw)
            local_com_m = (
                m.center_of_mass_mm[0] / MM_PER_METER,
                m.center_of_mass_mm[1] / MM_PER_METER,
                m.center_of_mass_mm[2] / MM_PER_METER,
            )
            step_metrics_cache[pf.step_path] = (m.volume_m3, local_com_m)

    masses: list[float] = []
    volumes: list[float] = []
    wx_terms: list[float] = []
    wy_terms: list[float] = []
    wz_terms: list[float] = []

    for inst in parsed.instances:
        if used_step:
            vol_m3, local_com_m = step_metrics_cache[inst.step_path]
            mass_kg = vol_m3 * inst.density_kg_m3
        else:
            vol_m3 = inst.volume_m3
            local_com_m = (
                inst.center_of_mass_local_m.x,
                inst.center_of_mass_local_m.y,
                inst.center_of_mass_local_m.z,
            )
            mass_kg = inst.mass_kg

        q_wxyz = qnorm((inst.orientation.w, inst.orientation.x, inst.orientation.y, inst.orientation.z))
        pos_m = (inst.position_m.x, inst.position_m.y, inst.position_m.z)
        world_com_m = vadd(pos_m, mv(rot(q_wxyz), local_com_m))

        masses.append(mass_kg)
        volumes.append(vol_m3)
        wx_terms.append(mass_kg * world_com_m[0])
        wy_terms.append(mass_kg * world_com_m[1])
        wz_terms.append(mass_kg * world_com_m[2])

    total_mass = _clean_zero(math.fsum(masses))
    total_vol = _clean_zero(math.fsum(volumes))
    if total_mass > 0.0:
        com_m = (
            _clean_zero(math.fsum(wx_terms) / total_mass),
            _clean_zero(math.fsum(wy_terms) / total_mass),
            _clean_zero(math.fsum(wz_terms) / total_mass),
        )
    else:
        com_m = (0.0, 0.0, 0.0)

    com_mm = (
        _clean_zero(com_m[0] * MM_PER_METER),
        _clean_zero(com_m[1] * MM_PER_METER),
        _clean_zero(com_m[2] * MM_PER_METER),
    )
    return PlacementVerification(
        instance_count=len(parsed.instances),
        total_mass_kg=total_mass,
        center_of_mass_m=com_m,
        center_of_mass_mm=com_mm,
        total_volume_m3=total_vol,
        used_step_geometry=used_step,
    )


def verify_assembly_zip(
    zip_source: bytes | Path | str,
    *,
    reimport_step: bool = True,
) -> tuple[AssemblyManifest, PlacementVerification]:
    """Open an exported assembly ZIP archive, validate integrity hashes, and verify mass & CoM."""
    if isinstance(zip_source, bytes):
        raw = zip_source
    elif isinstance(zip_source, (Path, str)):
        raw = Path(zip_source).read_bytes()
    else:
        raise TypeError(f"unsupported ZIP source type: {type(zip_source).__name__}")

    with zipfile.ZipFile(io.BytesIO(raw), mode="r") as zf:
        names = set(zf.namelist())
        if ASSEMBLY_MANIFEST_FILENAME not in names:
            raise AssemblyExportError(f"assembly ZIP missing {ASSEMBLY_MANIFEST_FILENAME!r}")
        manifest = AssemblyManifest.model_validate_json(zf.read(ASSEMBLY_MANIFEST_FILENAME).decode("utf-8"))

        if manifest.assembly_step_path is not None:
            if manifest.assembly_step_path not in names:
                raise AssemblyExportError(f"assembly ZIP missing {manifest.assembly_step_path!r}")
            asm_bytes = zf.read(manifest.assembly_step_path)
            if manifest.assembly_step_sha256 is not None and _sha256_hex(asm_bytes) != manifest.assembly_step_sha256:
                raise AssemblyExportError(f"SHA-256 mismatch for {manifest.assembly_step_path!r}")

        step_files: dict[str, bytes] = {}
        for pf in manifest.part_files:
            if pf.step_path not in names:
                raise AssemblyExportError(f"assembly ZIP missing part STEP {pf.step_path!r}")
            step_bytes = zf.read(pf.step_path)
            if _sha256_hex(step_bytes) != pf.step_sha256:
                raise AssemblyExportError(f"SHA-256 mismatch for {pf.step_path!r}")
            step_files[pf.step_path] = step_bytes
            if pf.stl_path is not None:
                if pf.stl_path not in names:
                    raise AssemblyExportError(f"assembly ZIP missing part STL {pf.stl_path!r}")
                stl_bytes = zf.read(pf.stl_path)
                if pf.stl_sha256 is not None and _sha256_hex(stl_bytes) != pf.stl_sha256:
                    raise AssemblyExportError(f"SHA-256 mismatch for {pf.stl_path!r}")

    verification = verify_assembly_manifest(
        manifest,
        part_step_files=step_files if reimport_step else None,
    )
    return manifest, verification


def project_mass_and_com(project: Project, *, cache: PartCache | None = None) -> tuple[float, tuple[float, float, float]]:
    """Compute reference `(total_mass_kg, world_center_of_mass_m)` directly from `project`."""
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    am = assembly_mass(ordered.design, cache=cache)
    inst_mass_map = {row.instance: row for row in am.instances}
    return _project_world_mass_and_com(ordered.design, inst_mass_map)


__all__ = [
    "ASSEMBLY_MANIFEST_FILENAME",
    "ASSEMBLY_MANIFEST_SCHEMA_VERSION",
    "ASSEMBLY_PARTS_DIR",
    "ASSEMBLY_STEP_FILENAME",
    "AssemblyExportBundle",
    "AssemblyExportError",
    "AssemblyManifest",
    "AssemblyMassSummary",
    "AssemblyStepMode",
    "AssemblyStepResult",
    "BBoxMmModel",
    "DEFAULT_ZIP_DATE_TIME",
    "InstancePlacementEntry",
    "JointManifestEntry",
    "ManifestParameter",
    "ManifestProvenance",
    "PartFileEntry",
    "PlacementVerification",
    "QuatXYZW",
    "Vec3",
    "export_assembly_bundle",
    "export_assembly_step",
    "manifest_to_json",
    "project_mass_and_com",
    "verify_assembly_manifest",
    "verify_assembly_zip",
    "write_assembly_step",
    "write_assembly_zip",
]
