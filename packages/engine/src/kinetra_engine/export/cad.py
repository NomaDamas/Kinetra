"""Deterministic parametric-part STEP (AP214 / AP242) and STL (binary / ASCII) CAD export (HW-02b).

Builds a `PartDef.shape` recipe as an exact OCCT B-Rep solid using the existing build123d / OCCT kernel
(`kinetra_engine.parts.kernel.build_part_solid`), scales it from Kinetra's SI metres to millimetres (`1 m = 1e3 mm`)
in the part's local coordinate frame about the origin `(0, 0, 0)`, and emits deterministic CAD files:

    export_part_step(part, parameters=None, *, schema=StepSchema.AP214, ...) -> StepExportResult
    export_part_stl(part, parameters=None, *, fmt=StlFormat.BINARY, ...) -> StlExportResult
    export_part_cad(part, parameters=None, *, ...) -> CadExportBundle
    write_part_step(part, path, ...) -> StepExportResult
    write_part_stl(part, path, ...) -> StlExportResult
    read_step_metrics(step_source) -> StepMetrics
    parse_stl_metrics(stl_source) -> StlMetrics

Conventions (HW-02b)
--------------------
- **Units:** millimetres (`mm`). Every `PartDef.shape` dimension is stored in SI metres (`kinetra_core.conventions`);
  CAD outputs scale geometry by `MM_PER_METER` (`1e3` mm/m) about the part origin `(0, 0, 0)`, declare
  `SI_UNIT(.MILLI.,.METRE.)` in STEP files, and write millimetre coordinates in STL files. Volumes are reported in
  both `mm^3` and `m^3` (`1 m^3 = 1e9 mm^3`).
- **Origin & axes:** identical to the part's local frame (`kinetra_core.conventions.COORDINATE_FRAME`): right-handed,
  `+Z` up, origin at the part recipe origin `(0, 0, 0)`. No hidden axis permutation or re-centring is applied.
- **Determinism:** STEP exports fix the ISO-10303-21 `FILE_NAME` timestamp (`DEFAULT_STEP_TIMESTAMP`), product name,
  and originating system string; STL exports clean any cached triangulation, run single-threaded
  `BRepMesh_IncrementalMesh(..., parallel=False)`, and emit a deterministic 80-byte binary header (never starting
  with `b"solid"`) or named `solid <part_id> ... endsolid <part_id>` ASCII wrapper.
- **Export policy hook:** When a `PartDef` carries an `export_policy` attribute (HW-02a) whose value is not
  `"exportable"` (e.g. `"visual_only"` or `"game_only"`), `CadExportError` is raised unless `check_policy=False`.
  Parts without an `export_policy` attribute are treated as `"exportable"` by default.
- **Kernel licenses:** `build123d==0.14.0` (Apache-2.0) and its closed dependency tree including `cadquery-ocp-novtk`
  (Apache-2.0 wrapper + Open CASCADE Technology LGPL-2.1-only with OCCT Exception 1.0) are recorded in `CREDITS.md`
  (B-01e).
"""

from __future__ import annotations

import io
import math
import struct
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import TYPE_CHECKING

from kinetra_core import PartDef, Quantity
from kinetra_core.conventions import COORDINATE_FRAME

from ..parts._shape import ShapeError
from ..parts.kernel import (
    DEFAULT_KERNEL_TOLERANCE,
    build_part_solid,
    integrate_solid_properties,
    kernel_version_string,
)

if TYPE_CHECKING:
    from build123d import Shape as B3DShape

# Exact metric unit conversion factors between SI metres and CAD millimetres.
MM_PER_METER = 10.0 ** 3  # SI prefix milli-: 1 m = 10^3 mm
M3_PER_MM3 = 1e-9

# Part-local CAD coordinate convention (matches kinetra_core.conventions).
CAD_UNIT = "mm"
CAD_COORDINATE_FRAME = COORDINATE_FRAME
CAD_ORIGIN_CONVENTION = "part local origin (0, 0, 0) in mm; right-handed, +Z up (no axis swap or re-centring)"

# Fixed ISO-8601 epoch timestamp for bit-for-bit deterministic STEP headers.
DEFAULT_STEP_TIMESTAMP = "1970-01-01T00:00:00Z"
DEFAULT_STEP_AUTHOR = "Kinetra"
DEFAULT_STEP_ORGANIZATION = "Kinetra"

# Default OCCT BRepMesh_IncrementalMesh tessellation parameters in mm / rad.
# Linear deflection 0.05 mm and angular deflection 0.1 rad (~5.7 deg) keep curved-part STL
# volume error well below 0.1% while producing compact triangle counts.
DEFAULT_STL_LINEAR_DEFLECTION_MM = 0.05
DEFAULT_STL_ANGULAR_DEFLECTION_RAD = 0.1

# Binary STL constants (80-byte header + uint32 triangle count + 50 bytes per triangle).
_STL_HEADER_BYTES = 80
_STL_TRIANGLE_BYTES = 50
_STL_TRIANGLE_STRUCT = struct.Struct("<12fH")


class StepSchema(StrEnum):
    """Supported ISO 10303 STEP application protocols."""

    AP214 = "AP214"
    AP242 = "AP242"


_OCCT_STEP_SCHEMA: dict[StepSchema, str] = {
    StepSchema.AP214: "AP214IS",
    StepSchema.AP242: "AP242DIS",
}


class StlFormat(StrEnum):
    """Supported STL serializations."""

    BINARY = "binary"
    ASCII = "ascii"


class CadExportError(ValueError):
    """Raised when a part cannot be exported to CAD (policy blocked, invalid options, or kernel failure)."""


@dataclass(frozen=True)
class BoundingBoxMm:
    """Axis-aligned bounding box in part-local millimetres."""

    min_x: float
    min_y: float
    min_z: float
    max_x: float
    max_y: float
    max_z: float

    @property
    def size(self) -> tuple[float, float, float]:
        return (self.max_x - self.min_x, self.max_y - self.min_y, self.max_z - self.min_z)


@dataclass(frozen=True)
class StepExportResult:
    """Deterministic STEP AP214/AP242 export payload and physical metadata."""

    part_id: str
    schema: StepSchema
    unit: str
    coordinate_frame: str
    kernel_version: str
    volume_mm3: float
    volume_m3: float
    center_of_mass_mm: tuple[float, float, float]
    bbox_mm: BoundingBoxMm
    data: bytes

    @property
    def text(self) -> str:
        return self.data.decode("utf-8")


@dataclass(frozen=True)
class StlExportResult:
    """Deterministic binary or ASCII STL export payload and mesh metrics."""

    part_id: str
    fmt: StlFormat
    unit: str
    coordinate_frame: str
    kernel_version: str
    linear_deflection_mm: float
    angular_deflection_rad: float
    triangle_count: int
    solid_volume_mm3: float
    mesh_volume_mm3: float
    mesh_volume_m3: float
    bbox_mm: BoundingBoxMm
    data: bytes

    @property
    def text(self) -> str:
        if self.fmt is not StlFormat.ASCII:
            raise CadExportError("binary STL cannot be decoded as UTF-8 text")
        return self.data.decode("ascii")


@dataclass(frozen=True)
class CadExportBundle:
    """Combined STEP + STL export artifacts for one parametric part."""

    part_id: str
    step: StepExportResult
    stl: StlExportResult


@dataclass(frozen=True)
class StepMetrics:
    """Geometric metrics extracted by re-importing a STEP file through OCCT."""

    solid_count: int
    volume_mm3: float
    volume_m3: float
    center_of_mass_mm: tuple[float, float, float]
    bbox_mm: BoundingBoxMm
    header_schema: str
    length_unit_line: str


@dataclass(frozen=True)
class StlMetrics:
    """Independent header, triangle-count, bounding-box, and signed-volume metrics parsed from STL bytes."""

    fmt: StlFormat
    header: str
    triangle_count: int
    signed_volume_mm3: float
    volume_m3: float
    bbox_mm: BoundingBoxMm


def _sanitize_ascii(text: str, fallback: str = "kinetra_part") -> str:
    """Keep printable 7-bit ASCII characters safe for STEP/STL headers (no quotes/newlines)."""
    cleaned = "".join(ch if 32 <= ord(ch) <= 126 and ch not in ("'", "\r", "\n") else "_" for ch in text).strip()
    return cleaned or fallback


def _check_export_policy(part: PartDef) -> None:
    """Reject parts explicitly marked non-exportable (HW-02a compatibility hook)."""
    policy = getattr(part, "export_policy", None)
    if policy is None:
        return
    policy_val = policy.value if hasattr(policy, "value") else str(policy)
    if policy_val != "exportable":
        raise CadExportError(
            f"part {part.id!r} has export_policy={policy_val!r}; only 'exportable' parts may be exported to CAD"
        )


def _silence_occt_messenger() -> None:
    from OCP.Message import Message, Message_Gravity

    messenger = Message.DefaultMessenger_s()
    for printer in messenger.Printers():
        printer.SetTraceLevel(Message_Gravity.Message_Fail)


def _shape_bbox_mm(shape: B3DShape) -> BoundingBoxMm:
    bb = shape.bounding_box()
    return BoundingBoxMm(
        min_x=float(bb.min.X),
        min_y=float(bb.min.Y),
        min_z=float(bb.min.Z),
        max_x=float(bb.max.X),
        max_y=float(bb.max.Y),
        max_z=float(bb.max.Z),
    )


def build_part_solid_mm(
    part: PartDef,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    check_policy: bool = True,
) -> B3DShape:
    """Build `part.shape` as an exact build123d / OCCT B-Rep solid in part-local millimetres (+Z up).

    Builds the solid in SI metres via `kinetra_engine.parts.kernel.build_part_solid` and uniformly scales it
    by `MM_PER_METER` (`1e3` mm/m) strictly about the part-local origin `(0, 0, 0)` (not the shape's centroid).
    """
    import build123d
    from OCP.BRepBuilderAPI import BRepBuilderAPI_Transform
    from OCP.gp import gp_Pnt, gp_Trsf

    if check_policy:
        _check_export_policy(part)
    solid_m = build_part_solid(part, parameters)
    if solid_m is None or solid_m.is_empty or not solid_m.solids():
        raise ShapeError(f"part {part.id!r} produced an empty B-Rep solid")

    # Note: build123d Shape.scale() scales about the shape's centroid rather than (0, 0, 0).
    # Use an explicit OCCT gp_Trsf centered at the part origin so coordinates transform as p_mm = MM_PER_METER * p_m.
    trsf = gp_Trsf()
    trsf.SetScale(gp_Pnt(0.0, 0.0, 0.0), MM_PER_METER)
    solid_mm = build123d.Shape(BRepBuilderAPI_Transform(solid_m.wrapped, trsf, True).Shape())
    solid_mm.label = _sanitize_ascii(part.id)
    return solid_mm


def _normalize_line_endings(raw: bytes) -> bytes:
    return raw.replace(b"\r\n", b"\n").replace(b"\r", b"\n")


def _export_solid_to_step_bytes(
    solid_mm: B3DShape,
    *,
    part_id: str,
    schema: StepSchema,
    write_pcurves: bool,
    timestamp: str,
) -> bytes:
    """Serialize a mm-scaled build123d shape to deterministic ISO-10303-21 STEP bytes."""
    import build123d
    from build123d.exporters3d import _create_xde
    from OCP.APIHeaderSection import APIHeaderSection_MakeHeader
    from OCP.IFSelect import IFSelect_ReturnStatus
    from OCP.IGESControl import IGESControl_Controller
    from OCP.Interface import Interface_Static
    from OCP.STEPCAFControl import STEPCAFControl_Controller, STEPCAFControl_Writer
    from OCP.STEPControl import STEPControl_Controller, STEPControl_StepModelType
    from OCP.TCollection import TCollection_HAsciiString
    from OCP.XSControl import XSControl_WorkSession

    _silence_occt_messenger()
    STEPCAFControl_Controller.Init_s()
    STEPControl_Controller.Init_s()
    IGESControl_Controller.Init_s()

    occt_schema = _OCCT_STEP_SCHEMA[schema]
    prev_schema = Interface_Static.CVal_s("write.step.schema")
    prev_unit = Interface_Static.CVal_s("write.step.unit")
    prev_pcurves = Interface_Static.IVal_s("write.surfacecurve.mode")
    prev_precision = Interface_Static.IVal_s("write.precision.mode")

    try:
        Interface_Static.SetCVal_s("write.step.schema", occt_schema)
        Interface_Static.SetCVal_s("write.step.unit", "MM")
        Interface_Static.SetIVal_s("write.surfacecurve.mode", int(write_pcurves))
        Interface_Static.SetIVal_s("write.precision.mode", build123d.PrecisionMode.AVERAGE.value)

        doc = _create_xde(solid_mm, build123d.Unit.MM, auto_naming=True)
        session = XSControl_WorkSession()
        writer = STEPCAFControl_Writer(session, False)
        writer.SetColorMode(True)
        writer.SetLayerMode(True)
        writer.SetNameMode(True)

        if not writer.Transfer(doc, STEPControl_StepModelType.STEPControl_AsIs):
            raise CadExportError(f"OCCT STEP transfer failed for part {part_id!r} ({schema.value})")

        # Populate header AFTER Transfer so OCCT preserves the schema's own FILE_SCHEMA identifier
        # (AP214 AUTOMOTIVE_DESIGN vs AP242 AP242_MANAGED_MODEL_BASED_3D_ENGINEERING_MIM_LF).
        header = APIHeaderSection_MakeHeader(writer.Writer().Model())
        if not header.IsDone():
            header = APIHeaderSection_MakeHeader(0)
            header.Apply(writer.Writer().Model())

        clean_name = _sanitize_ascii(part_id)
        header.SetName(TCollection_HAsciiString(clean_name))
        header.SetTimeStamp(TCollection_HAsciiString(_sanitize_ascii(timestamp, DEFAULT_STEP_TIMESTAMP)))
        header.SetAuthorValue(1, TCollection_HAsciiString(DEFAULT_STEP_AUTHOR))
        header.SetOrganizationValue(1, TCollection_HAsciiString(DEFAULT_STEP_ORGANIZATION))
        header.SetOriginatingSystem(TCollection_HAsciiString(f"Kinetra CAD exporter ({kernel_version_string()})"))
        header.SetDescriptionValue(1, TCollection_HAsciiString(f"Kinetra parametric part {clean_name} [unit=mm, +Z up]"))

        buf = io.BytesIO()
        status = writer.WriteStream(buf)
        if status != IFSelect_ReturnStatus.IFSelect_RetDone:
            raise CadExportError(f"OCCT STEP stream write failed for part {part_id!r} ({schema.value})")
        return _normalize_line_endings(buf.getvalue())
    finally:
        if prev_schema:
            Interface_Static.SetCVal_s("write.step.schema", prev_schema)
        if prev_unit:
            Interface_Static.SetCVal_s("write.step.unit", prev_unit)
        Interface_Static.SetIVal_s("write.surfacecurve.mode", prev_pcurves)
        Interface_Static.SetIVal_s("write.precision.mode", prev_precision)


def export_part_step(
    part: PartDef,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    schema: StepSchema | str = StepSchema.AP214,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
) -> StepExportResult:
    """Export `part` from its parametric shape recipe to deterministic STEP AP214 or AP242 bytes (mm, +Z up)."""
    step_schema = schema if isinstance(schema, StepSchema) else StepSchema(schema.upper())
    solid_mm = build_part_solid_mm(part, parameters, check_policy=check_policy)
    vol_mm3, com_mm, _, _ = integrate_solid_properties(solid_mm, eps=DEFAULT_KERNEL_TOLERANCE)
    bbox_mm = _shape_bbox_mm(solid_mm)
    data = _export_solid_to_step_bytes(
        solid_mm,
        part_id=part.id,
        schema=step_schema,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
    )
    return StepExportResult(
        part_id=part.id,
        schema=step_schema,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kernel_version_string(),
        volume_mm3=vol_mm3,
        volume_m3=vol_mm3 * M3_PER_MM3,
        center_of_mass_mm=com_mm,
        bbox_mm=bbox_mm,
        data=data,
    )


def _tessellate_solid_mm(
    solid_mm: B3DShape,
    *,
    linear_deflection_mm: float,
    angular_deflection_rad: float,
) -> None:
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools

    if not (math.isfinite(linear_deflection_mm) and linear_deflection_mm > 0.0):
        raise CadExportError(f"linear_deflection_mm must be finite and > 0, got {linear_deflection_mm!r}")
    if not (math.isfinite(angular_deflection_rad) and 0.0 < angular_deflection_rad <= math.pi):
        raise CadExportError(
            f"angular_deflection_rad must be finite and in (0, pi], got {angular_deflection_rad!r}"
        )

    # Clear any prior triangulation so repeated exports with different tolerances are isolated.
    BRepTools.Clean_s(solid_mm.wrapped)
    # Single-threaded (parallel=False) absolute linear deflection (relative=False) for determinism.
    mesh = BRepMesh_IncrementalMesh(
        solid_mm.wrapped,
        float(linear_deflection_mm),
        False,
        float(angular_deflection_rad),
        False,
    )
    mesh.Perform()
    if not mesh.IsDone():
        raise CadExportError("OCCT BRepMesh_IncrementalMesh failed to tessellate solid")


def _format_binary_stl_header(part_id: str) -> bytes:
    """Build an 80-byte binary STL header that never starts with 'solid' (standard binary STL rule)."""
    clean_id = _sanitize_ascii(part_id)
    text = f"Kinetra STL (mm, +Z up) part={clean_id}"
    raw = text.encode("ascii")[:_STL_HEADER_BYTES]
    return raw.ljust(_STL_HEADER_BYTES, b"\x00")


def _rewrite_ascii_stl_wrapper(raw: bytes, part_id: str) -> bytes:
    """Attach the part id to ASCII STL `solid <name>` / `endsolid <name>` lines with LF line endings."""
    clean_id = _sanitize_ascii(part_id)
    lines = _normalize_line_endings(raw).decode("ascii").split("\n")
    while lines and not lines[-1].strip():
        lines.pop()
    if not lines or not lines[0].lstrip().startswith("solid"):
        raise CadExportError("OCCT ASCII STL output missing opening 'solid' line")
    if not lines[-1].lstrip().startswith("endsolid"):
        raise CadExportError("OCCT ASCII STL output missing closing 'endsolid' line")
    lines[0] = f"solid {clean_id}"
    lines[-1] = f"endsolid {clean_id}"
    return ("\n".join(lines) + "\n").encode("ascii")


def _export_solid_to_stl_bytes(
    solid_mm: B3DShape,
    *,
    part_id: str,
    fmt: StlFormat,
    linear_deflection_mm: float,
    angular_deflection_rad: float,
) -> bytes:
    from OCP.StlAPI import StlAPI_Writer

    _silence_occt_messenger()
    _tessellate_solid_mm(
        solid_mm,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
    )
    with tempfile.TemporaryDirectory(prefix="kinetra_stl_") as tmpdir:
        out_path = Path(tmpdir) / "part.stl"
        writer = StlAPI_Writer()
        writer.ASCIIMode = fmt is StlFormat.ASCII
        if not writer.Write(solid_mm.wrapped, str(out_path)):
            raise CadExportError(f"OCCT StlAPI_Writer failed for part {part_id!r} ({fmt.value})")
        raw = out_path.read_bytes()

    if fmt is StlFormat.BINARY:
        if len(raw) < _STL_HEADER_BYTES + 4:
            raise CadExportError(f"OCCT wrote truncated binary STL ({len(raw)} bytes)")
        return _format_binary_stl_header(part_id) + raw[_STL_HEADER_BYTES:]
    return _rewrite_ascii_stl_wrapper(raw, part_id)


def export_part_stl(
    part: PartDef,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    check_policy: bool = True,
) -> StlExportResult:
    """Export `part` from its parametric shape recipe to deterministic binary or ASCII STL bytes (mm, +Z up)."""
    stl_fmt = fmt if isinstance(fmt, StlFormat) else StlFormat(fmt.lower())
    solid_mm = build_part_solid_mm(part, parameters, check_policy=check_policy)
    solid_vol_mm3, _, _, _ = integrate_solid_properties(solid_mm, eps=DEFAULT_KERNEL_TOLERANCE)
    data = _export_solid_to_stl_bytes(
        solid_mm,
        part_id=part.id,
        fmt=stl_fmt,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
    )
    metrics = parse_stl_metrics(data)
    if metrics.triangle_count <= 0:
        raise CadExportError(f"STL export for part {part.id!r} produced zero triangles")
    return StlExportResult(
        part_id=part.id,
        fmt=stl_fmt,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kernel_version_string(),
        linear_deflection_mm=float(linear_deflection_mm),
        angular_deflection_rad=float(angular_deflection_rad),
        triangle_count=metrics.triangle_count,
        solid_volume_mm3=solid_vol_mm3,
        mesh_volume_mm3=metrics.signed_volume_mm3,
        mesh_volume_m3=metrics.volume_m3,
        bbox_mm=metrics.bbox_mm,
        data=data,
    )


def export_part_cad(
    part: PartDef,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    step_schema: StepSchema | str = StepSchema.AP214,
    stl_fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
) -> CadExportBundle:
    """Export both STEP and STL from a single B-Rep build of `part`."""
    schema = step_schema if isinstance(step_schema, StepSchema) else StepSchema(step_schema.upper())
    fmt = stl_fmt if isinstance(stl_fmt, StlFormat) else StlFormat(stl_fmt.lower())
    solid_mm = build_part_solid_mm(part, parameters, check_policy=check_policy)
    vol_mm3, com_mm, _, _ = integrate_solid_properties(solid_mm, eps=DEFAULT_KERNEL_TOLERANCE)
    bbox_mm = _shape_bbox_mm(solid_mm)
    kver = kernel_version_string()

    step_data = _export_solid_to_step_bytes(
        solid_mm,
        part_id=part.id,
        schema=schema,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
    )
    step_res = StepExportResult(
        part_id=part.id,
        schema=schema,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kver,
        volume_mm3=vol_mm3,
        volume_m3=vol_mm3 * M3_PER_MM3,
        center_of_mass_mm=com_mm,
        bbox_mm=bbox_mm,
        data=step_data,
    )

    stl_data = _export_solid_to_stl_bytes(
        solid_mm,
        part_id=part.id,
        fmt=fmt,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
    )
    stl_metrics = parse_stl_metrics(stl_data)
    stl_res = StlExportResult(
        part_id=part.id,
        fmt=fmt,
        unit=CAD_UNIT,
        coordinate_frame=CAD_COORDINATE_FRAME,
        kernel_version=kver,
        linear_deflection_mm=float(linear_deflection_mm),
        angular_deflection_rad=float(angular_deflection_rad),
        triangle_count=stl_metrics.triangle_count,
        solid_volume_mm3=vol_mm3,
        mesh_volume_mm3=stl_metrics.signed_volume_mm3,
        mesh_volume_m3=stl_metrics.volume_m3,
        bbox_mm=stl_metrics.bbox_mm,
        data=stl_data,
    )
    return CadExportBundle(part_id=part.id, step=step_res, stl=stl_res)


def write_part_step(
    part: PartDef,
    path: Path | str,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    schema: StepSchema | str = StepSchema.AP214,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    check_policy: bool = True,
) -> StepExportResult:
    """Export `part` to STEP and write it to `path`."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    result = export_part_step(
        part,
        parameters,
        schema=schema,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
        check_policy=check_policy,
    )
    out.write_bytes(result.data)
    return result


def write_part_stl(
    part: PartDef,
    path: Path | str,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    check_policy: bool = True,
) -> StlExportResult:
    """Export `part` to STL and write it to `path`."""
    out = Path(path)
    out.parent.mkdir(parents=True, exist_ok=True)
    result = export_part_stl(
        part,
        parameters,
        fmt=fmt,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
        check_policy=check_policy,
    )
    out.write_bytes(result.data)
    return result


def read_step_metrics(step_source: bytes | str | Path) -> StepMetrics:
    """Re-import a STEP file (bytes, text, or path) via build123d/OCCT and return volume, CoM, bbox, and header info."""
    import build123d

    _silence_occt_messenger()
    if isinstance(step_source, Path):
        raw_bytes = step_source.read_bytes()
        path_to_read: Path | None = step_source
    elif isinstance(step_source, bytes):
        raw_bytes = step_source
        path_to_read = None
    elif isinstance(step_source, str):
        if step_source.lstrip().startswith("ISO-10303-21"):
            raw_bytes = step_source.encode("utf-8")
            path_to_read = None
        else:
            p = Path(step_source)
            raw_bytes = p.read_bytes()
            path_to_read = p
    else:
        raise TypeError(f"unsupported STEP source type: {type(step_source).__name__}")

    text = raw_bytes.decode("utf-8", errors="replace")
    if not text.lstrip().startswith("ISO-10303-21;"):
        raise CadExportError("STEP payload does not begin with 'ISO-10303-21;'")

    header_schema = ""
    schema_idx = text.find("FILE_SCHEMA(")
    if schema_idx >= 0:
        end_idx = text.find(");", schema_idx)
        if end_idx > schema_idx:
            header_schema = " ".join(text[schema_idx : end_idx + 2].split())

    length_unit_line = ""
    for line in text.splitlines():
        if "LENGTH_UNIT()" in line and "SI_UNIT" in line:
            length_unit_line = line.strip()
            break

    if path_to_read is not None:
        shape = build123d.import_step(path_to_read)
    else:
        with tempfile.TemporaryDirectory(prefix="kinetra_step_in_") as tmpdir:
            tmp_path = Path(tmpdir) / "part.step"
            tmp_path.write_bytes(raw_bytes)
            shape = build123d.import_step(tmp_path)

    vol_mm3, com_mm, _, _ = integrate_solid_properties(shape, eps=DEFAULT_KERNEL_TOLERANCE)
    return StepMetrics(
        solid_count=len(shape.solids()),
        volume_mm3=vol_mm3,
        volume_m3=vol_mm3 * M3_PER_MM3,
        center_of_mass_mm=com_mm,
        bbox_mm=_shape_bbox_mm(shape),
        header_schema=header_schema,
        length_unit_line=length_unit_line,
    )


def _signed_tet_volume(
    v1: tuple[float, float, float],
    v2: tuple[float, float, float],
    v3: tuple[float, float, float],
) -> float:
    x1, y1, z1 = v1
    x2, y2, z2 = v2
    x3, y3, z3 = v3
    return (x1 * (y2 * z3 - z2 * y3) + y1 * (z2 * x3 - x2 * z3) + z1 * (x2 * y3 - y2 * x3)) / 6.0


def _is_binary_stl(raw: bytes) -> bool:
    if len(raw) < _STL_HEADER_BYTES + 4:
        return False
    ntri = struct.unpack("<I", raw[_STL_HEADER_BYTES : _STL_HEADER_BYTES + 4])[0]
    expected_len = _STL_HEADER_BYTES + 4 + _STL_TRIANGLE_BYTES * ntri
    if len(raw) == expected_len and not raw.lstrip().startswith(b"solid"):
        return True
    # Distinguish ASCII even if file length happened to match 84 + 50*N.
    if raw.lstrip().startswith(b"solid"):
        try:
            head = raw[:512].decode("ascii")
        except UnicodeDecodeError:
            return len(raw) == expected_len
        if "facet normal" in head or "endsolid" in head:
            return False
    return len(raw) == expected_len


def parse_stl_metrics(stl_source: bytes | str | Path) -> StlMetrics:
    """Parse binary or ASCII STL bytes/file independently of OCCT and compute triangle count, bbox, and signed volume."""
    if isinstance(stl_source, Path):
        raw = stl_source.read_bytes()
    elif isinstance(stl_source, bytes):
        raw = stl_source
    elif isinstance(stl_source, str):
        if stl_source.lstrip().startswith("solid"):
            raw = stl_source.encode("ascii")
        else:
            raw = Path(stl_source).read_bytes()
    else:
        raise TypeError(f"unsupported STL source type: {type(stl_source).__name__}")

    if _is_binary_stl(raw):
        header_bytes = raw[:_STL_HEADER_BYTES]
        header = header_bytes.split(b"\x00", 1)[0].decode("ascii", errors="replace").strip()
        ntri = struct.unpack("<I", raw[_STL_HEADER_BYTES : _STL_HEADER_BYTES + 4])[0]
        expected_len = _STL_HEADER_BYTES + 4 + _STL_TRIANGLE_BYTES * ntri
        if len(raw) != expected_len:
            raise CadExportError(f"binary STL length mismatch: expected {expected_len}, got {len(raw)}")

        min_x = min_y = min_z = math.inf
        max_x = max_y = max_z = -math.inf
        vol = 0.0
        off = _STL_HEADER_BYTES + 4
        for _ in range(ntri):
            _, _, _, x1, y1, z1, x2, y2, z2, x3, y3, z3, _ = _STL_TRIANGLE_STRUCT.unpack_from(raw, off)
            off += _STL_TRIANGLE_BYTES
            v1 = (x1, y1, z1)
            v2 = (x2, y2, z2)
            v3 = (x3, y3, z3)
            vol += _signed_tet_volume(v1, v2, v3)
            for vx, vy, vz in (v1, v2, v3):
                if vx < min_x:
                    min_x = vx
                if vx > max_x:
                    max_x = vx
                if vy < min_y:
                    min_y = vy
                if vy > max_y:
                    max_y = vy
                if vz < min_z:
                    min_z = vz
                if vz > max_z:
                    max_z = vz

        bbox = (
            BoundingBoxMm(min_x, min_y, min_z, max_x, max_y, max_z)
            if ntri > 0
            else BoundingBoxMm(0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
        )
        return StlMetrics(
            fmt=StlFormat.BINARY,
            header=header,
            triangle_count=ntri,
            signed_volume_mm3=vol,
            volume_m3=vol * M3_PER_MM3,
            bbox_mm=bbox,
        )

    # Parse ASCII STL
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError as exc:
        raise CadExportError("STL payload is neither a valid binary STL nor ASCII text") from exc

    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]
    if not lines or not lines[0].startswith("solid"):
        raise CadExportError("ASCII STL does not start with 'solid'")
    if not lines[-1].startswith("endsolid"):
        raise CadExportError("ASCII STL does not end with 'endsolid'")

    header = lines[0][len("solid") :].strip()
    min_x = min_y = min_z = math.inf
    max_x = max_y = max_z = -math.inf
    vol = 0.0
    ntri = 0
    facet_verts: list[tuple[float, float, float]] = []
    in_facet = False

    for ln in lines[1:-1]:
        if ln.startswith("facet normal"):
            in_facet = True
            facet_verts = []
        elif ln.startswith("vertex ") and in_facet:
            parts = ln.split()
            if len(parts) != 4:
                raise CadExportError(f"malformed ASCII STL vertex line: {ln!r}")
            vx, vy, vz = float(parts[1]), float(parts[2]), float(parts[3])
            facet_verts.append((vx, vy, vz))
            if vx < min_x:
                min_x = vx
            if vx > max_x:
                max_x = vx
            if vy < min_y:
                min_y = vy
            if vy > max_y:
                max_y = vy
            if vz < min_z:
                min_z = vz
            if vz > max_z:
                max_z = vz
        elif ln.startswith("endfacet"):
            if len(facet_verts) != 3:
                raise CadExportError(f"ASCII STL facet expected 3 vertices, got {len(facet_verts)}")
            vol += _signed_tet_volume(facet_verts[0], facet_verts[1], facet_verts[2])
            ntri += 1
            in_facet = False

    bbox = (
        BoundingBoxMm(min_x, min_y, min_z, max_x, max_y, max_z)
        if ntri > 0
        else BoundingBoxMm(0.0, 0.0, 0.0, 0.0, 0.0, 0.0)
    )
    return StlMetrics(
        fmt=StlFormat.ASCII,
        header=header,
        triangle_count=ntri,
        signed_volume_mm3=vol,
        volume_m3=vol * M3_PER_MM3,
        bbox_mm=bbox,
    )


__all__ = [
    "BoundingBoxMm",
    "CAD_COORDINATE_FRAME",
    "CAD_ORIGIN_CONVENTION",
    "CAD_UNIT",
    "CadExportBundle",
    "CadExportError",
    "DEFAULT_STEP_AUTHOR",
    "DEFAULT_STEP_ORGANIZATION",
    "DEFAULT_STEP_TIMESTAMP",
    "DEFAULT_STL_ANGULAR_DEFLECTION_RAD",
    "DEFAULT_STL_LINEAR_DEFLECTION_MM",
    "M3_PER_MM3",
    "MM_PER_METER",
    "StepExportResult",
    "StepMetrics",
    "StepSchema",
    "StlExportResult",
    "StlFormat",
    "StlMetrics",
    "build_part_solid_mm",
    "export_part_cad",
    "export_part_step",
    "export_part_stl",
    "parse_stl_metrics",
    "read_step_metrics",
    "write_part_step",
    "write_part_stl",
]
