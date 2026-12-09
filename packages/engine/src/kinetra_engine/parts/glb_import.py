"""GLB/glTF 2.0 import normalization: unit conversion, axis alignment, bounding-box scaling, and V5 provenance (L-02a).

Imported 3D meshes arrive with arbitrary source length units (m, cm, mm, in, ft) and arbitrary up-axis conventions
(glTF's standard +Y-up, CAD +Z-up, or signed variants). This module provides the pure, deterministic wizard step that:

1. Parses binary glTF 2.0 (`.glb`) or embedded/URI-decoded glTF 2.0 JSON (`.gltf` with `data:` buffer or caller-supplied
   external buffers) and evaluates the full scene node hierarchy (TRS and column-major 4x4 `matrix` transforms).
2. Normalizes units to Kinetra SI metres (`kinetra_core.conventions.Unit.M`) and converts the source up axis to Kinetra's
   right-handed `+Z`-up frame (`kinetra_core.conventions.COORDINATE_FRAME`) via a proper rotation (`det = +1`) so triangle
   winding and handedness are preserved.
3. Optionally applies an explicit bounding-box target-extent scale (e.g., fitting the longest axis or a chosen X/Y/Z axis
   to a user-confirmed size in metres) and optionally shifts the mesh origin (keep, center XY / ground Z=0, or center XYZ).
4. Computes the raw and normalized axis-aligned bounding boxes (AABB), dimensions, vertex/triangle counts, and size
   confirmations/warnings for the import wizard UI, and re-packs a deterministic normalized `.glb` whose vertex positions
   and normals live in Kinetra's `+Z`-up metre frame with the standard glTF `+Y`-up root rotation (matching `visual.py`),
   plus full `extras.kinetra.import_normalization` metadata.
5. Enforces V5 provenance (`Badge` + `Source` + SPDX allowlist check via `kinetra_core.spdx.check_spdx`) and records
   SHA-256 hashes of both the raw input bytes and normalized `.glb` output.

Out of scope (L-02a):
- Estimating mass from mesh volume and presenting it as ground truth (explicitly prohibited by issue #182; collision
  proxy generation is L-02b and user-declared mass with `Badge.DECLARED` is L-02c).
- External network fetches for `uri` buffers; only self-contained GLB, `data:` base64 URIs, or explicitly passed
  buffer maps are accepted.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import struct
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

from kinetra_core import Badge, COORDINATE_FRAME, Provenance, Quantity, Source, Unit
from kinetra_core.spdx import SpdxError, check_spdx

GENERATOR = "kinetra_engine.parts.glb_import"
IMPORT_SCHEMA_VERSION = 1

# GLB container constants (glTF 2.0 spec section 4.4)
_GLB_MAGIC = 0x46546C67  # b"glTF"
_GLB_VERSION = 2
_CHUNK_JSON = 0x4E4F534A  # b"JSON"
_CHUNK_BIN = 0x004E4942  # b"BIN\x00"

# glTF accessor componentType -> (struct format, byte size, signed/float)
_COMPONENT_INFO: dict[int, tuple[str, int]] = {
    5120: ("b", 1),  # BYTE
    5121: ("B", 1),  # UNSIGNED_BYTE
    5122: ("h", 2),  # SHORT
    5123: ("H", 2),  # UNSIGNED_SHORT
    5125: ("I", 4),  # UNSIGNED_INT
    5126: ("f", 4),  # FLOAT
}
_TYPE_COUNTS: dict[str, int] = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
    "MAT2": 4,
    "MAT3": 9,
    "MAT4": 16,
}

_FLOAT = 5126
_USHORT = 5123
_UINT = 5125
_ARRAY_BUFFER = 34962
_ELEMENT_ARRAY_BUFFER = 34963

# Z-up to glTF Y-up root rotation: -90 deg about +X maps local +Z -> glTF +Y and local +Y -> glTF -Z.
# Identical to `visual._ROOT_ROTATION` so normalized GLBs stand upright in any glTF viewer while vertices stay +Z-up.
_Z_UP_TO_GLTF_Y_UP_QUAT: tuple[float, float, float, float] = (-math.sqrt(0.5), 0.0, 0.0, math.sqrt(0.5))

# Sanity-check bounds for the wizard size confirmation (not a physical claim; UI guidance only).
_TINY_EXTENT_M = 1e-3  # 1 mm
_HUGE_EXTENT_M = 1e2  # 100 m

_DEFAULT_UNIT_SCALE_REF = "SI / International Yard and Pound Agreement (1959) exact length conversion factor"
_WIZARD_CONVERSION_REF = "kinetra_engine.parts.glb_import deterministic unit/axis/scale normalization"


class GlbImportError(ValueError):
    """Raised when an imported GLB/glTF file, transform parameter, or V5 provenance record is invalid."""


class SourceUnit(StrEnum):
    """Supported input length units for imported 3D assets (exact SI definitions)."""

    M = "m"
    CM = "cm"
    MM = "mm"
    IN = "in"
    FT = "ft"


# Exact conversion factors to SI metres (1 in = 0.0254 m exact per 1959 International Yard and Pound Agreement).
SOURCE_UNIT_TO_METRES: dict[SourceUnit, float] = {
    SourceUnit.M: 1.0,
    SourceUnit.CM: 1e-2,
    SourceUnit.MM: 1e-3,
    SourceUnit.IN: 0.0254,
    SourceUnit.FT: 0.3048,
}


class UpAxis(StrEnum):
    """Source coordinate up-axis convention of an imported asset (right-handed)."""

    Y_UP = "+Y"
    Z_UP = "+Z"
    X_UP = "+X"
    NEG_Y_UP = "-Y"
    NEG_Z_UP = "-Z"
    NEG_X_UP = "-X"


class OriginAlignment(StrEnum):
    """Where to place the normalized mesh relative to the part-local origin `(0, 0, 0)`."""

    KEEP = "keep"
    CENTER_XY_GROUND_Z = "center_xy_ground_z"
    CENTER_XYZ = "center_xyz"


class ScaleAxis(StrEnum):
    """Which axis extent to match when applying an explicit target size."""

    MAX = "max"
    X = "x"
    Y = "y"
    Z = "z"


# Proper 3x3 rotation matrices (det = +1) mapping each source right-handed up-axis into Kinetra right-handed +Z-up.
# - `+Y` -> `+Z`: +90 deg about +X: (x, y, z) -> (x, -z, y)  [glTF +Y-up -> Kinetra +Z-up; exact inverse of visual._ROOT_ROTATION]
# - `+Z` -> `+Z`: identity
# - `+X` -> `+Z`: -90 deg about +Y: (x, y, z) -> (-z, y, x)
# - `-Y` -> `+Z`: -90 deg about +X: (x, y, z) -> (x, z, -y)
# - `-Z` -> `+Z`: 180 deg about +X: (x, y, z) -> (x, -y, -z)
# - `-X` -> `+Z`: +90 deg about +Y: (x, y, z) -> (z, y, -x)
_UP_AXIS_ROTATION_3X3: dict[UpAxis, tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]] = {
    UpAxis.Y_UP: (
        (1.0, 0.0, 0.0),
        (0.0, 0.0, -1.0),
        (0.0, 1.0, 0.0),
    ),
    UpAxis.Z_UP: (
        (1.0, 0.0, 0.0),
        (0.0, 1.0, 0.0),
        (0.0, 0.0, 1.0),
    ),
    UpAxis.X_UP: (
        (0.0, 0.0, -1.0),
        (0.0, 1.0, 0.0),
        (1.0, 0.0, 0.0),
    ),
    UpAxis.NEG_Y_UP: (
        (1.0, 0.0, 0.0),
        (0.0, 0.0, 1.0),
        (0.0, -1.0, 0.0),
    ),
    UpAxis.NEG_Z_UP: (
        (1.0, 0.0, 0.0),
        (0.0, -1.0, 0.0),
        (0.0, 0.0, -1.0),
    ),
    UpAxis.NEG_X_UP: (
        (0.0, 0.0, 1.0),
        (0.0, 1.0, 0.0),
        (-1.0, 0.0, 0.0),
    ),
}


@dataclass(frozen=True)
class Vec3:
    x: float
    y: float
    z: float

    def as_tuple(self) -> tuple[float, float, float]:
        return (self.x, self.y, self.z)

    def as_dict(self) -> dict[str, float]:
        return {"x": self.x, "y": self.y, "z": self.z}


@dataclass(frozen=True)
class BoundingBox:
    """Axis-aligned bounding box in a given coordinate frame."""

    min: Vec3
    max: Vec3

    @property
    def size(self) -> Vec3:
        return Vec3(self.max.x - self.min.x, self.max.y - self.min.y, self.max.z - self.min.z)

    @property
    def center(self) -> Vec3:
        return Vec3(
            0.5 * (self.min.x + self.max.x),
            0.5 * (self.min.y + self.max.y),
            0.5 * (self.min.z + self.max.z),
        )

    @property
    def max_extent(self) -> float:
        s = self.size
        return max(s.x, s.y, s.z)

    @property
    def diagonal(self) -> float:
        s = self.size
        return math.sqrt(s.x * s.x + s.y * s.y + s.z * s.z)

    def extent_on(self, axis: ScaleAxis) -> float:
        s = self.size
        if axis is ScaleAxis.MAX:
            return max(s.x, s.y, s.z)
        if axis is ScaleAxis.X:
            return s.x
        if axis is ScaleAxis.Y:
            return s.y
        return s.z

    def to_dict(self) -> dict[str, Any]:
        return {
            "min": self.min.as_dict(),
            "max": self.max.as_dict(),
            "size": self.size.as_dict(),
            "center": self.center.as_dict(),
            "max_extent": self.max_extent,
        }


@dataclass(frozen=True)
class AssetLicenseProvenance:
    """V5 provenance and SPDX license record for an imported 3D asset.

    Every imported asset must record where it came from, who authored it, and its SPDX license expression (validated
    against the repository's SPDX allowlist in `kinetra_core.spdx`).
    """

    asset_name: str
    origin: str
    author: str
    license_spdx: str
    badge: Badge = Badge.DECLARED
    url: str | None = None
    notes: str = ""
    declared_by: str | None = None

    def __post_init__(self) -> None:
        if not self.asset_name or not self.asset_name.strip():
            raise GlbImportError("asset_name must be a non-empty string")
        if not self.origin or not self.origin.strip():
            raise GlbImportError("origin must be a non-empty string (V5 provenance required)")
        if not self.author or not self.author.strip():
            raise GlbImportError("author must be a non-empty string (V5 provenance required)")
        if not self.license_spdx or not self.license_spdx.strip():
            raise GlbImportError("license_spdx must be a non-empty SPDX expression (V5 license required)")
        if self.badge not in (Badge.DECLARED, Badge.CITE):
            raise GlbImportError(f"imported asset badge must be 'declared' or 'cite', got {self.badge.value!r}")
        try:
            check_spdx(self.license_spdx.strip(), notes=self.notes)
        except SpdxError as exc:
            raise GlbImportError(f"invalid SPDX license {self.license_spdx!r}: {exc}") from None
        # Also validate through kinetra_core.Provenance / Source so placeholder refs and malformed URLs are caught.
        try:
            if self.badge is Badge.CITE:
                src = Source(
                    ref=self.origin,
                    locator=f"author: {self.author}" if self.url is None else self.asset_name,
                    url=self.url,
                    license=self.license_spdx.strip(),
                )
            else:
                src = Source(
                    ref=f"{self.origin} (author: {self.author}; license: {self.license_spdx.strip()})",
                    url=self.url,
                    declared_by=self.declared_by or self.author,
                )
            Provenance(badge=self.badge, source=src)
        except ValueError as exc:
            raise GlbImportError(f"invalid V5 provenance: {exc}") from None

    def to_provenance(self) -> Provenance:
        if self.badge is Badge.CITE:
            src = Source(
                ref=self.origin,
                locator=f"author: {self.author}" if self.url is None else self.asset_name,
                url=self.url,
                license=self.license_spdx.strip(),
            )
        else:
            src = Source(
                ref=f"{self.origin} (author: {self.author}; license: {self.license_spdx.strip()})",
                url=self.url,
                declared_by=self.declared_by or self.author,
            )
        return Provenance(badge=self.badge, source=src)

    def to_dict(self) -> dict[str, Any]:
        return {
            "asset_name": self.asset_name.strip(),
            "origin": self.origin.strip(),
            "author": self.author.strip(),
            "license_spdx": self.license_spdx.strip(),
            "badge": self.badge.value,
            "url": self.url,
            "notes": self.notes,
            "declared_by": self.declared_by,
        }


@dataclass(frozen=True)
class NormalizedPrimitive:
    """One normalized triangle-mesh primitive in Kinetra's right-handed `+Z`-up metre frame."""

    name: str
    positions: tuple[tuple[float, float, float], ...]
    normals: tuple[tuple[float, float, float], ...]
    indices: tuple[int, ...]


@dataclass(frozen=True)
class GlbInspection:
    """Preview inspection emitted before applying normalization (wizard step 1)."""

    source_sha256: str
    gltf_version: str
    generator: str | None
    primitive_count: int
    vertex_count: int
    triangle_count: int
    raw_bounds: BoundingBox
    detected_kinetra_frame: bool
    suggested_unit: SourceUnit
    suggested_up_axis: UpAxis


@dataclass(frozen=True)
class NormalizationConfig:
    """Wizard configuration for normalizing an imported GLB/glTF asset into Kinetra metres and `+Z`-up."""

    source_unit: SourceUnit = SourceUnit.M
    source_up_axis: UpAxis = UpAxis.Y_UP
    target_extent_m: float | None = None
    target_extent_axis: ScaleAxis = ScaleAxis.MAX
    origin_alignment: OriginAlignment = OriginAlignment.KEEP
    uniform_scale_override: float | None = None

    def __post_init__(self) -> None:
        if self.target_extent_m is not None:
            if not math.isfinite(self.target_extent_m) or self.target_extent_m <= 0.0:
                raise GlbImportError(f"target_extent_m must be finite and > 0, got {self.target_extent_m!r}")
        if self.uniform_scale_override is not None:
            if not math.isfinite(self.uniform_scale_override) or self.uniform_scale_override <= 0.0:
                raise GlbImportError(f"uniform_scale_override must be finite and > 0, got {self.uniform_scale_override!r}")
        if self.target_extent_m is not None and self.uniform_scale_override is not None:
            raise GlbImportError("specify either target_extent_m or uniform_scale_override, not both")


@dataclass(frozen=True)
class NormalizedGlbResult:
    """Result of the L-02a import normalization wizard step."""

    source_sha256: str
    normalized_sha256: str
    normalized_glb: bytes
    primitives: tuple[NormalizedPrimitive, ...]
    raw_bounds: BoundingBox
    normalized_bounds: BoundingBox
    source_unit: SourceUnit
    source_up_axis: UpAxis
    origin_alignment: OriginAlignment
    unit_scale_factor: float
    bbox_scale_factor: float
    total_scale_factor: float
    origin_offset_m: Vec3
    rotation_matrix_3x3: tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]
    vertex_count: int
    triangle_count: int
    dimensions_m: dict[str, Quantity]
    provenance: AssetLicenseProvenance
    size_warnings: tuple[str, ...]
    coordinate_frame: str = COORDINATE_FRAME
    mass_policy_note: str = (
        "Visual mesh normalized for geometry only; mass and inertia are NOT inferred from the mesh "
        "(collision proxy is created in L-02b and mass is user-declared in L-02c)."
    )

    def metadata_dict(self) -> dict[str, Any]:
        """JSON-serializable summary recorded inside `extras.kinetra.import_normalization`."""
        return {
            "schema_version": IMPORT_SCHEMA_VERSION,
            "coordinate_frame": self.coordinate_frame,
            "unit": Unit.M.value,
            "source_sha256": self.source_sha256,
            "source_unit": self.source_unit.value,
            "source_up_axis": self.source_up_axis.value,
            "origin_alignment": self.origin_alignment.value,
            "unit_scale_factor": self.unit_scale_factor,
            "bbox_scale_factor": self.bbox_scale_factor,
            "total_scale_factor": self.total_scale_factor,
            "origin_offset_m": self.origin_offset_m.as_dict(),
            "rotation_matrix_3x3": [list(row) for row in self.rotation_matrix_3x3],
            "raw_bounds": self.raw_bounds.to_dict(),
            "normalized_bounds": self.normalized_bounds.to_dict(),
            "vertex_count": self.vertex_count,
            "triangle_count": self.triangle_count,
            "dimensions_m": {k: q.model_dump(mode="json", exclude_none=True) for k, q in self.dimensions_m.items()},
            "provenance": self.provenance.to_dict(),
            "size_warnings": list(self.size_warnings),
            "mass_policy_note": self.mass_policy_note,
        }


# --- low-level linear algebra helpers (pure Python, exact, zero external deps) ------------------------------------

_Mat4 = tuple[float, ...]  # 16 floats, row-major


def _mat4_identity() -> _Mat4:
    return (
        1.0, 0.0, 0.0, 0.0,
        0.0, 1.0, 0.0, 0.0,
        0.0, 0.0, 1.0, 0.0,
        0.0, 0.0, 0.0, 1.0,
    )


def _mat4_mul(a: _Mat4, b: _Mat4) -> _Mat4:
    out = [0.0] * 16
    for r in range(4):
        ra = r * 4
        for c in range(4):
            out[ra + c] = (
                a[ra] * b[c]
                + a[ra + 1] * b[4 + c]
                + a[ra + 2] * b[8 + c]
                + a[ra + 3] * b[12 + c]
            )
    return tuple(out)


def _mat4_from_gltf_column_major(col_major: Sequence[float]) -> _Mat4:
    if len(col_major) != 16 or not all(math.isfinite(float(v)) for v in col_major):
        raise GlbImportError("node matrix must have 16 finite numbers")
    # glTF stores matrices in column-major order: m[col * 4 + row]
    return tuple(float(col_major[c * 4 + r]) for r in range(4) for c in range(4))


def _mat4_from_trs(
    translation: Sequence[float] | None,
    rotation: Sequence[float] | None,
    scale: Sequence[float] | None,
) -> _Mat4:
    tx, ty, tz = (0.0, 0.0, 0.0) if translation is None else tuple(float(v) for v in translation)
    sx, sy, sz = (1.0, 1.0, 1.0) if scale is None else tuple(float(v) for v in scale)
    if rotation is None:
        qx, qy, qz, qw = 0.0, 0.0, 0.0, 1.0
    else:
        if len(rotation) != 4:
            raise GlbImportError(f"node rotation must have 4 components, got {len(rotation)}")
        qx, qy, qz, qw = (float(v) for v in rotation)
        n = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
        if not math.isfinite(n) or n <= 0.0:
            raise GlbImportError("node rotation quaternion has zero or non-finite norm")
        qx, qy, qz, qw = qx / n, qy / n, qz / n, qw / n
    if not all(math.isfinite(v) for v in (tx, ty, tz, sx, sy, sz)):
        raise GlbImportError("node TRS contains non-finite values")
    # Rotation matrix from unit quaternion (x, y, z, w)
    r00 = 1.0 - 2.0 * (qy * qy + qz * qz)
    r01 = 2.0 * (qx * qy - qz * qw)
    r02 = 2.0 * (qx * qz + qy * qw)
    r10 = 2.0 * (qx * qy + qz * qw)
    r11 = 1.0 - 2.0 * (qx * qx + qz * qz)
    r12 = 2.0 * (qy * qz - qx * qw)
    r20 = 2.0 * (qx * qz - qy * qw)
    r21 = 2.0 * (qy * qz + qx * qw)
    r22 = 1.0 - 2.0 * (qx * qx + qy * qy)
    return (
        r00 * sx, r01 * sy, r02 * sz, tx,
        r10 * sx, r11 * sy, r12 * sz, ty,
        r20 * sx, r21 * sy, r22 * sz, tz,
        0.0, 0.0, 0.0, 1.0,
    )


def _node_local_matrix(node: Mapping[str, Any]) -> _Mat4:
    if "matrix" in node:
        return _mat4_from_gltf_column_major(node["matrix"])
    return _mat4_from_trs(node.get("translation"), node.get("rotation"), node.get("scale"))


def _transform_point(m: _Mat4, p: tuple[float, float, float]) -> tuple[float, float, float]:
    x, y, z = p
    return (
        m[0] * x + m[1] * y + m[2] * z + m[3],
        m[4] * x + m[5] * y + m[6] * z + m[7],
        m[8] * x + m[9] * y + m[10] * z + m[11],
    )


def _mat3_det(m: _Mat4) -> float:
    return (
        m[0] * (m[5] * m[10] - m[6] * m[9])
        - m[1] * (m[4] * m[10] - m[6] * m[8])
        + m[2] * (m[4] * m[9] - m[5] * m[8])
    )


def _normal_matrix(m: _Mat4) -> tuple[float, ...]:
    """Inverse-transpose of the upper-left 3x3 of `m` (row-major 9 floats) for transforming normals."""
    a, b, c = m[0], m[1], m[2]
    d, e, f = m[4], m[5], m[6]
    g, h, i = m[8], m[9], m[10]
    c00 = e * i - f * h
    c01 = -(d * i - f * g)
    c02 = d * h - e * g
    c10 = -(b * i - c * h)
    c11 = a * i - c * g
    c12 = -(a * h - b * g)
    c20 = b * f - c * e
    c21 = -(a * f - c * d)
    c22 = a * e - b * d
    det = a * c00 + b * c01 + c * c02
    if abs(det) < 1e-18:
        # Degenerate transform: fall back to identity normal transform; callers recompute face normals if needed.
        return (1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0)
    inv_det = 1.0 / det
    # Cofactor matrix divided by det IS inverse-transpose!
    return (
        c00 * inv_det, c01 * inv_det, c02 * inv_det,
        c10 * inv_det, c11 * inv_det, c12 * inv_det,
        c20 * inv_det, c21 * inv_det, c22 * inv_det,
    )


def _transform_normal(nm: tuple[float, ...], n: tuple[float, float, float]) -> tuple[float, float, float]:
    x = nm[0] * n[0] + nm[1] * n[1] + nm[2] * n[2]
    y = nm[3] * n[0] + nm[4] * n[1] + nm[5] * n[2]
    z = nm[6] * n[0] + nm[7] * n[1] + nm[8] * n[2]
    length = math.sqrt(x * x + y * y + z * z)
    if length <= 1e-15 or not math.isfinite(length):
        return (0.0, 0.0, 1.0)
    return (x / length, y / length, z / length)


def _rotate_vec3(
    rot: tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]],
    v: tuple[float, float, float],
) -> tuple[float, float, float]:
    return (
        rot[0][0] * v[0] + rot[0][1] * v[1] + rot[0][2] * v[2],
        rot[1][0] * v[0] + rot[1][1] * v[1] + rot[1][2] * v[2],
        rot[2][0] * v[0] + rot[2][1] * v[1] + rot[2][2] * v[2],
    )


def _compute_bounds(positions: Sequence[tuple[float, float, float]]) -> BoundingBox:
    if not positions:
        raise GlbImportError("mesh contains no vertices")
    xs = [p[0] for p in positions]
    ys = [p[1] for p in positions]
    zs = [p[2] for p in positions]
    return BoundingBox(
        min=Vec3(min(xs), min(ys), min(zs)),
        max=Vec3(max(xs), max(ys), max(zs)),
    )


def _compute_flat_normals(
    positions: Sequence[tuple[float, float, float]],
    indices: Sequence[int],
) -> list[tuple[float, float, float]]:
    """Fallback area-weighted vertex normals when a primitive omits `NORMAL`."""
    acc = [[0.0, 0.0, 0.0] for _ in positions]
    for i in range(0, len(indices), 3):
        ia, ib, ic = indices[i], indices[i + 1], indices[i + 2]
        pa, pb, pc = positions[ia], positions[ib], positions[ic]
        e1x, e1y, e1z = pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]
        e2x, e2y, e2z = pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]
        nx = e1y * e2z - e1z * e2y
        ny = e1z * e2x - e1x * e2z
        nz = e1x * e2y - e1y * e2x
        for idx in (ia, ib, ic):
            acc[idx][0] += nx
            acc[idx][1] += ny
            acc[idx][2] += nz
    out: list[tuple[float, float, float]] = []
    for nx, ny, nz in acc:
        length = math.sqrt(nx * nx + ny * ny + nz * nz)
        if length <= 1e-15 or not math.isfinite(length):
            out.append((0.0, 0.0, 1.0))
        else:
            out.append((nx / length, ny / length, nz / length))
    return out


# --- GLB / glTF parsing -------------------------------------------------------------------------------------------


def _parse_gltf_or_glb(
    data: bytes,
    external_buffers: Mapping[str, bytes] | None = None,
) -> tuple[dict[str, Any], list[bytes]]:
    """Parse `.glb` binary or UTF-8 `.gltf` JSON into `(doc, resolved_buffers)`."""
    if not data:
        raise GlbImportError("input data is empty")

    bin_chunk: bytes | None = None
    if len(data) >= 4 and struct.unpack_from("<I", data, 0)[0] == _GLB_MAGIC:
        if len(data) < 20:
            raise GlbImportError("GLB file too short to contain header and JSON chunk")
        magic, version, total_length = struct.unpack_from("<III", data, 0)
        if magic != _GLB_MAGIC:
            raise GlbImportError("invalid GLB magic")
        if version != _GLB_VERSION:
            raise GlbImportError(f"unsupported GLB version {version}; only glTF 2.0 (version 2) is supported")
        if total_length != len(data):
            raise GlbImportError(f"GLB header length {total_length} does not match byte length {len(data)}")
        offset = 12
        json_chunk: bytes | None = None
        while offset < len(data):
            if offset + 8 > len(data):
                raise GlbImportError("truncated GLB chunk header")
            chunk_len, chunk_type = struct.unpack_from("<II", data, offset)
            if chunk_len % 4 != 0:
                raise GlbImportError(f"GLB chunk length {chunk_len} is not 4-byte aligned")
            if offset + 8 + chunk_len > len(data):
                raise GlbImportError("GLB chunk extends past end of file")
            chunk_bytes = data[offset + 8 : offset + 8 + chunk_len]
            if chunk_type == _CHUNK_JSON and json_chunk is None:
                json_chunk = chunk_bytes
            elif chunk_type == _CHUNK_BIN and bin_chunk is None:
                bin_chunk = chunk_bytes
            offset += 8 + chunk_len
        if json_chunk is None:
            raise GlbImportError("GLB file is missing its JSON chunk")
        try:
            doc = json.loads(json_chunk.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GlbImportError(f"invalid JSON chunk in GLB: {exc}") from None
    else:
        try:
            doc = json.loads(data.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GlbImportError(f"input is neither a valid GLB binary nor a UTF-8 glTF JSON document: {exc}") from None

    if not isinstance(doc, dict):
        raise GlbImportError("glTF root document must be a JSON object")
    asset = doc.get("asset")
    if not isinstance(asset, dict) or not str(asset.get("version", "")).startswith("2."):
        raise GlbImportError(f"unsupported glTF asset.version: {asset!r} (glTF 2.0 required)")

    buffers_spec = doc.get("buffers", [])
    if not isinstance(buffers_spec, list) or not buffers_spec:
        raise GlbImportError("glTF document has no buffers")

    resolved_buffers: list[bytes] = []
    for idx, buf in enumerate(buffers_spec):
        uri = buf.get("uri")
        expected_len = int(buf.get("byteLength", 0))
        if uri is None:
            if idx != 0 or bin_chunk is None:
                raise GlbImportError(f"buffers[{idx}] omits uri but no GLB BIN chunk is present")
            raw_buf = bin_chunk
        elif isinstance(uri, str) and uri.startswith("data:"):
            comma = uri.find(",")
            if comma < 0:
                raise GlbImportError(f"buffers[{idx}] has malformed data URI")
            header, payload_str = uri[:comma], uri[comma + 1 :]
            if ";base64" not in header.lower():
                raise GlbImportError(f"buffers[{idx}] data URI must be base64-encoded")
            try:
                raw_buf = base64.b64decode(payload_str)
            except Exception as exc:
                raise GlbImportError(f"buffers[{idx}] base64 decode failed: {exc}") from None
        elif isinstance(uri, str) and external_buffers is not None and uri in external_buffers:
            raw_buf = external_buffers[uri]
        else:
            raise GlbImportError(
                f"buffers[{idx}] references external uri {uri!r}; provide self-contained GLB, data URI, or external_buffers"
            )
        if len(raw_buf) < expected_len:
            raise GlbImportError(f"buffers[{idx}] byte length {len(raw_buf)} < declared byteLength {expected_len}")
        resolved_buffers.append(raw_buf)

    return doc, resolved_buffers


def _read_accessor(
    doc: Mapping[str, Any],
    buffers: Sequence[bytes],
    accessor_index: int,
) -> list[tuple[float | int, ...]]:
    accessors = doc.get("accessors", [])
    if not (0 <= accessor_index < len(accessors)):
        raise GlbImportError(f"accessor index {accessor_index} out of range")
    acc = accessors[accessor_index]
    if "sparse" in acc:
        raise GlbImportError("sparse glTF accessors are not supported")
    if "bufferView" not in acc:
        raise GlbImportError(f"accessor[{accessor_index}] has no bufferView")
    views = doc.get("bufferViews", [])
    view_idx = acc["bufferView"]
    if not (0 <= view_idx < len(views)):
        raise GlbImportError(f"bufferView index {view_idx} out of range")
    view = views[view_idx]
    buf_idx = view["buffer"]
    if not (0 <= buf_idx < len(buffers)):
        raise GlbImportError(f"buffer index {buf_idx} out of range")
    buf = buffers[buf_idx]

    comp_type = acc["componentType"]
    if comp_type not in _COMPONENT_INFO:
        raise GlbImportError(f"unsupported accessor componentType {comp_type}")
    fmt_char, comp_size = _COMPONENT_INFO[comp_type]

    acc_type = acc["type"]
    if acc_type not in _TYPE_COUNTS:
        raise GlbImportError(f"unsupported accessor type {acc_type!r}")
    n_comp = _TYPE_COUNTS[acc_type]
    count = int(acc["count"])
    if count <= 0:
        raise GlbImportError(f"accessor[{accessor_index}] count must be positive, got {count}")

    elem_size = comp_size * n_comp
    stride = int(view.get("byteStride", elem_size))
    if stride < elem_size:
        raise GlbImportError(f"bufferView[{view_idx}] byteStride {stride} < element size {elem_size}")
    base_offset = int(view.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    last_end = base_offset + (count - 1) * stride + elem_size
    if base_offset < 0 or last_end > len(buf):
        raise GlbImportError(f"accessor[{accessor_index}] exceeds buffer bounds")

    pattern = "<" + fmt_char * n_comp
    values: list[tuple[float | int, ...]] = []
    for i in range(count):
        tup = struct.unpack_from(pattern, buf, base_offset + i * stride)
        if comp_type == _FLOAT and not all(math.isfinite(x) for x in tup):
            raise GlbImportError(f"accessor[{accessor_index}] contains non-finite float value")
        values.append(tup)
    return values


def _extract_scene_primitives(
    doc: Mapping[str, Any],
    buffers: Sequence[bytes],
) -> list[tuple[str, list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]]:
    """Traverse the active scene node graph and return world-baked primitives (still in source units and source axes)."""
    meshes = doc.get("meshes", [])
    if not meshes:
        raise GlbImportError("glTF document contains no meshes")

    nodes = doc.get("nodes", [])
    scenes = doc.get("scenes", [])
    if scenes:
        scene_index = int(doc.get("scene", 0))
        if not (0 <= scene_index < len(scenes)):
            raise GlbImportError(f"scene index {scene_index} out of range")
        root_indices: list[int] = list(scenes[scene_index].get("nodes", []))
    elif nodes:
        referenced = {c for n in nodes for c in n.get("children", ())}
        root_indices = [i for i in range(len(nodes)) if i not in referenced]
    else:
        root_indices = []

    extracted: list[tuple[str, list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]] = []

    def _emit_mesh(mesh_index: int, world_mat: _Mat4, node_name: str) -> None:
        if not (0 <= mesh_index < len(meshes)):
            raise GlbImportError(f"mesh index {mesh_index} out of range")
        mesh = meshes[mesh_index]
        mesh_name = mesh.get("name") or node_name or f"mesh_{mesh_index}"
        det = _mat3_det(world_mat)
        flip_winding = det < 0.0
        n_mat = _normal_matrix(world_mat)

        for p_idx, prim in enumerate(mesh.get("primitives", [])):
            mode = int(prim.get("mode", 4))
            if mode != 4:
                raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} uses mode {mode}; only TRIANGLES (mode=4) supported")
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs:
                raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} is missing POSITION attribute")
            raw_pos = _read_accessor(doc, buffers, int(attrs["POSITION"]))
            if not raw_pos or len(raw_pos[0]) != 3:
                raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} POSITION must be VEC3")
            positions = [_transform_point(world_mat, (float(p[0]), float(p[1]), float(p[2]))) for p in raw_pos]

            if "indices" in prim:
                raw_idx = _read_accessor(doc, buffers, int(prim["indices"]))
                indices = [int(v[0]) for v in raw_idx]
            else:
                indices = list(range(len(positions)))
            if len(indices) < 3 or len(indices) % 3 != 0:
                raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} index count {len(indices)} is not a positive multiple of 3")
            if max(indices) >= len(positions) or min(indices) < 0:
                raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} has out-of-range triangle index")

            if flip_winding:
                for i in range(0, len(indices), 3):
                    indices[i + 1], indices[i + 2] = indices[i + 2], indices[i + 1]

            if "NORMAL" in attrs:
                raw_nor = _read_accessor(doc, buffers, int(attrs["NORMAL"]))
                if len(raw_nor) != len(positions) or len(raw_nor[0]) != 3:
                    raise GlbImportError(f"mesh {mesh_name!r} primitive {p_idx} NORMAL count/type mismatch")
                normals = [_transform_normal(n_mat, (float(n[0]), float(n[1]), float(n[2]))) for n in raw_nor]
            else:
                normals = _compute_flat_normals(positions, indices)

            prim_name = f"{mesh_name}" if len(mesh.get("primitives", [])) == 1 else f"{mesh_name}_prim{p_idx}"
            extracted.append((prim_name, positions, normals, indices))

    if root_indices:
        def _walk(node_idx: int, parent_mat: _Mat4, stack: set[int]) -> None:
            if not (0 <= node_idx < len(nodes)):
                raise GlbImportError(f"node index {node_idx} out of range")
            if node_idx in stack:
                raise GlbImportError(f"cycle detected in glTF node hierarchy at node {node_idx}")
            stack.add(node_idx)
            node = nodes[node_idx]
            world_mat = _mat4_mul(parent_mat, _node_local_matrix(node))
            node_name = node.get("name") or f"node_{node_idx}"
            if "mesh" in node:
                _emit_mesh(int(node["mesh"]), world_mat, node_name)
            for child_idx in node.get("children", ()):
                _walk(int(child_idx), world_mat, stack)
            stack.remove(node_idx)

        for r_idx in root_indices:
            _walk(int(r_idx), _mat4_identity(), set())
    else:
        # glTF with meshes but no scene/nodes: emit meshes directly with identity transform.
        for m_idx in range(len(meshes)):
            _emit_mesh(m_idx, _mat4_identity(), f"mesh_{m_idx}")

    if not extracted:
        raise GlbImportError("glTF scene contains no triangle mesh primitives")
    return extracted


# --- heuristic suggestions & size sanity checks -------------------------------------------------------------------


def _suggest_unit_from_extent(max_extent: float) -> SourceUnit:
    """Heuristic unit suggestion for the wizard UI (never applied silently; user confirms)."""
    if max_extent >= 50.0:
        return SourceUnit.MM
    if max_extent >= 5.0:
        return SourceUnit.CM
    return SourceUnit.M


def _detect_kinetra_frame(doc: Mapping[str, Any]) -> bool:
    for node in doc.get("nodes", ()):
        extras = node.get("extras")
        if isinstance(extras, dict) and "kinetra" in extras:
            return True
    return False


def _size_warnings(bounds: BoundingBox) -> tuple[str, ...]:
    warnings: list[str] = []
    max_ext = bounds.max_extent
    if max_ext < _TINY_EXTENT_M:
        warnings.append(
            f"Normalized max dimension is {max_ext:.6g} m (< 1 mm); check whether the source unit was mm/cm/in."
        )
    elif max_ext > _HUGE_EXTENT_M:
        warnings.append(
            f"Normalized max dimension is {max_ext:.6g} m (> 100 m); check whether the source unit was actually mm or cm."
        )
    s = bounds.size
    for axis_name, extent in (("x", s.x), ("y", s.y), ("z", s.z)):
        if extent <= 1e-9:
            warnings.append(f"Mesh is flat/degenerate along {axis_name} (extent {extent:.6g} m).")
    return tuple(warnings)


# --- GLB deterministic re-packing (matching visual.py conventions) ------------------------------------------------


def _pad4(b: bytes, fill: bytes) -> bytes:
    return b + fill * (-len(b) % 4)


def _pack_normalized_glb(
    asset_name: str,
    primitives: Sequence[NormalizedPrimitive],
    metadata: dict[str, Any],
) -> bytes:
    """Pack normalized `+Z`-up metre primitives into a valid, deterministic glTF 2.0 `.glb`.

    Follows the same structural contract as `kinetra_engine.parts.visual.part_glb`:
    - Vertex data lives in Kinetra part-local `+Z`-up metres.
    - Root node `nodes[0]` carries `_Z_UP_TO_GLTF_Y_UP_QUAT` so external glTF viewers display it upright.
    - Every accessor has 4-byte-aligned views, exact float32 `min`/`max` on `POSITION`, unit normals, and valid indices.
    - One neutral PBR material slot (`materials[0]`) so the GLB is self-contained and passes `gltf-validator`.
    """
    bin_data = bytearray()
    views: list[dict[str, Any]] = []
    accessors: list[dict[str, Any]] = []

    def add_view(payload: bytes, target: int, accessor: dict[str, Any]) -> int:
        offset = len(bin_data)
        bin_data.extend(_pad4(payload, b"\x00"))
        views.append({"buffer": 0, "byteOffset": offset, "byteLength": len(payload), "target": target})
        accessors.append({"bufferView": len(views) - 1, "byteOffset": 0, **accessor})
        return len(accessors) - 1

    meshes: list[dict[str, Any]] = []
    child_indices: list[int] = []
    nodes: list[dict[str, Any]] = [{}]  # node 0 is root

    for prim in primitives:
        flat_pos = [c for p in prim.positions for c in p]
        pos_bytes = struct.pack(f"<{len(flat_pos)}f", *flat_pos)
        stored_pos = struct.unpack(f"<{len(flat_pos)}f", pos_bytes)
        cols = [stored_pos[k::3] for k in range(3)]
        v_count = len(prim.positions)

        pos_acc = add_view(
            pos_bytes,
            _ARRAY_BUFFER,
            {
                "componentType": _FLOAT,
                "count": v_count,
                "type": "VEC3",
                "min": [min(c) for c in cols],
                "max": [max(c) for c in cols],
            },
        )

        # Normalize float32 normals so unit-length invariant holds after f32 quantization.
        norm_flat: list[float] = []
        for nx, ny, nz in prim.normals:
            ln = math.sqrt(nx * nx + ny * ny + nz * nz)
            if ln <= 1e-15:
                norm_flat.extend((0.0, 0.0, 1.0))
            else:
                norm_flat.extend((nx / ln, ny / ln, nz / ln))
        nor_bytes = struct.pack(f"<{len(norm_flat)}f", *norm_flat)
        nor_acc = add_view(
            nor_bytes,
            _ARRAY_BUFFER,
            {"componentType": _FLOAT, "count": v_count, "type": "VEC3"},
        )

        if v_count <= 0xFFFF:
            idx_bytes = struct.pack(f"<{len(prim.indices)}H", *prim.indices)
            idx_comp = _USHORT
        else:
            idx_bytes = struct.pack(f"<{len(prim.indices)}I", *prim.indices)
            idx_comp = _UINT
        idx_acc = add_view(
            idx_bytes,
            _ELEMENT_ARRAY_BUFFER,
            {"componentType": idx_comp, "count": len(prim.indices), "type": "SCALAR"},
        )

        meshes.append(
            {
                "name": prim.name,
                "primitives": [
                    {
                        "attributes": {"POSITION": pos_acc, "NORMAL": nor_acc},
                        "indices": idx_acc,
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        )
        nodes.append({"name": prim.name, "mesh": len(meshes) - 1})
        child_indices.append(len(nodes) - 1)

    nodes[0] = {
        "name": asset_name,
        "rotation": list(_Z_UP_TO_GLTF_Y_UP_QUAT),
        "children": child_indices,
        "extras": {
            "kinetra": {
                "frame": (
                    "vertex data: part-local frame, right-handed, +Z up, metres; "
                    "the root node rotates it to glTF +Y up"
                ),
                "import_normalization": metadata,
            }
        },
    }

    payload = bytes(bin_data)
    document: dict[str, Any] = {
        "asset": {"version": "2.0", "generator": GENERATOR},
        "scene": 0,
        "scenes": [{"name": f"{asset_name}-scene", "nodes": [0]}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": [
            {
                "name": "imported-default",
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

    text = _pad4(json.dumps(document, separators=(",", ":"), ensure_ascii=True, allow_nan=False).encode("ascii"), b" ")
    total = 12 + 8 + len(text) + 8 + len(payload)
    return b"".join(
        (
            struct.pack("<III", _GLB_MAGIC, _GLB_VERSION, total),
            struct.pack("<II", len(text), _CHUNK_JSON),
            text,
            struct.pack("<II", len(payload), _CHUNK_BIN),
            payload,
        )
    )


# --- Public API ---------------------------------------------------------------------------------------------------


def inspect_glb(
    data: bytes,
    *,
    external_buffers: Mapping[str, bytes] | None = None,
) -> GlbInspection:
    """Inspect a `.glb` or `.gltf` byte payload before normalization (wizard step 1).

    Returns raw bounding box, counts, SHA-256 digest, and non-binding unit/axis suggestions for the wizard UI.
    """
    doc, buffers = _parse_gltf_or_glb(data, external_buffers=external_buffers)
    primitives = _extract_scene_primitives(doc, buffers)
    all_positions = [p for _, pos, _, _ in primitives for p in pos]
    raw_bounds = _compute_bounds(all_positions)
    vertex_count = sum(len(pos) for _, pos, _, _ in primitives)
    triangle_count = sum(len(idx) // 3 for _, _, _, idx in primitives)
    detected_kinetra = _detect_kinetra_frame(doc)

    return GlbInspection(
        source_sha256="sha256:" + hashlib.sha256(data).hexdigest(),
        gltf_version=str(doc["asset"]["version"]),
        generator=doc["asset"].get("generator"),
        primitive_count=len(primitives),
        vertex_count=vertex_count,
        triangle_count=triangle_count,
        raw_bounds=raw_bounds,
        detected_kinetra_frame=detected_kinetra,
        suggested_unit=_suggest_unit_from_extent(raw_bounds.max_extent),
        suggested_up_axis=UpAxis.Y_UP,  # glTF 2.0 specification default is +Y up
    )


def normalize_glb(
    data: bytes,
    *,
    config: NormalizationConfig,
    provenance: AssetLicenseProvenance,
    external_buffers: Mapping[str, bytes] | None = None,
) -> NormalizedGlbResult:
    """Normalize an imported `.glb`/`.gltf` into Kinetra metres and right-handed `+Z`-up frame (L-02a).

    Transform pipeline (pure and deterministic):
    1. Bake scene hierarchy transforms into world-space vertices/normals (preserving triangle winding on reflections).
    2. Rotate from `config.source_up_axis` into Kinetra `+Z`-up via a proper rotation (`det = +1`).
    3. Scale by `SOURCE_UNIT_TO_METRES[config.source_unit]`.
    4. Optionally apply `config.target_extent_m` (matching `config.target_extent_axis`) or `config.uniform_scale_override`.
    5. Optionally shift the origin (`KEEP`, `CENTER_XY_GROUND_Z`, or `CENTER_XYZ`).
    6. Record V5 provenance/SPDX license and SHA-256 digests and pack a valid, deterministic normalized `.glb`.

    Never infers mass or inertia from the mesh (issue #182 out-of-scope rule).
    """
    if not isinstance(config, NormalizationConfig):
        raise GlbImportError("config must be a NormalizationConfig instance")
    if not isinstance(provenance, AssetLicenseProvenance):
        raise GlbImportError("provenance must be an AssetLicenseProvenance instance (V5 provenance required)")

    source_sha = "sha256:" + hashlib.sha256(data).hexdigest()
    doc, buffers = _parse_gltf_or_glb(data, external_buffers=external_buffers)
    raw_primitives = _extract_scene_primitives(doc, buffers)

    all_raw_positions = [p for _, pos, _, _ in raw_primitives for p in pos]
    raw_bounds = _compute_bounds(all_raw_positions)

    rot = _UP_AXIS_ROTATION_3X3[config.source_up_axis]
    unit_scale = SOURCE_UNIT_TO_METRES[config.source_unit]

    # Step 1: Rotate to +Z-up and convert source length unit to metres.
    unit_rotated: list[tuple[str, list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]] = []
    for name, pos, nor, idx in raw_primitives:
        r_pos = []
        for p in pos:
            rx, ry, rz = _rotate_vec3(rot, p)
            r_pos.append((rx * unit_scale, ry * unit_scale, rz * unit_scale))
        r_nor = [_rotate_vec3(rot, n) for n in nor]
        unit_rotated.append((name, r_pos, r_nor, idx))

    post_unit_bounds = _compute_bounds([p for _, pos, _, _ in unit_rotated for p in pos])

    # Step 2: Optional bounding-box target extent scale or explicit uniform scale override.
    if config.target_extent_m is not None:
        current_extent = post_unit_bounds.extent_on(config.target_extent_axis)
        if current_extent <= 1e-12:
            raise GlbImportError(
                f"cannot scale axis {config.target_extent_axis.value!r} to {config.target_extent_m} m: "
                f"current extent is {current_extent:.6g} m (degenerate)"
            )
        bbox_scale = config.target_extent_m / current_extent
    elif config.uniform_scale_override is not None:
        bbox_scale = config.uniform_scale_override
    else:
        bbox_scale = 1.0

    total_scale = unit_scale * bbox_scale

    scaled: list[tuple[str, list[tuple[float, float, float]], list[tuple[float, float, float]], list[int]]] = []
    if bbox_scale != 1.0:
        for name, pos, nor, idx in unit_rotated:
            s_pos = [(p[0] * bbox_scale, p[1] * bbox_scale, p[2] * bbox_scale) for p in pos]
            scaled.append((name, s_pos, nor, idx))
    else:
        scaled = unit_rotated

    post_scale_bounds = _compute_bounds([p for _, pos, _, _ in scaled for p in pos])

    # Step 3: Optional origin alignment.
    if config.origin_alignment is OriginAlignment.KEEP:
        offset = Vec3(0.0, 0.0, 0.0)
    elif config.origin_alignment is OriginAlignment.CENTER_XY_GROUND_Z:
        c = post_scale_bounds.center
        offset = Vec3(-c.x, -c.y, -post_scale_bounds.min.z)
    else:  # OriginAlignment.CENTER_XYZ
        c = post_scale_bounds.center
        offset = Vec3(-c.x, -c.y, -c.z)

    ox, oy, oz = offset.x, offset.y, offset.z
    norm_primitives: list[NormalizedPrimitive] = []
    for name, pos, nor, idx in scaled:
        if ox != 0.0 or oy != 0.0 or oz != 0.0:
            shifted = tuple((p[0] + ox, p[1] + oy, p[2] + oz) for p in pos)
        else:
            shifted = tuple(pos)
        norm_primitives.append(
            NormalizedPrimitive(
                name=name,
                positions=shifted,
                normals=tuple(nor),
                indices=tuple(idx),
            )
        )

    normalized_bounds = _compute_bounds([p for prim in norm_primitives for p in prim.positions])
    warnings = _size_warnings(normalized_bounds)

    # Record normalized dimensions as V5 Quantities (user-confirmed wizard outputs carry Badge.DECLARED).
    dim_source = Source(
        ref=(
            f"{_WIZARD_CONVERSION_REF}; source_unit={config.source_unit.value}, "
            f"source_up_axis={config.source_up_axis.value}, total_scale={total_scale:g}; "
            f"asset={provenance.asset_name} ({provenance.license_spdx}); {_DEFAULT_UNIT_SCALE_REF}"
        ),
        declared_by=provenance.declared_by or provenance.author,
    )
    size_v = normalized_bounds.size
    dimensions_m: dict[str, Quantity] = {
        "size_x": Quantity(value=float(size_v.x), unit=Unit.M, badge=Badge.DECLARED, source=dim_source),
        "size_y": Quantity(value=float(size_v.y), unit=Unit.M, badge=Badge.DECLARED, source=dim_source),
        "size_z": Quantity(value=float(size_v.z), unit=Unit.M, badge=Badge.DECLARED, source=dim_source),
    }

    vertex_count = sum(len(p.positions) for p in norm_primitives)
    triangle_count = sum(len(p.indices) // 3 for p in norm_primitives)

    placeholder = NormalizedGlbResult(
        source_sha256=source_sha,
        normalized_sha256="",
        normalized_glb=b"",
        primitives=tuple(norm_primitives),
        raw_bounds=raw_bounds,
        normalized_bounds=normalized_bounds,
        source_unit=config.source_unit,
        source_up_axis=config.source_up_axis,
        origin_alignment=config.origin_alignment,
        unit_scale_factor=unit_scale,
        bbox_scale_factor=bbox_scale,
        total_scale_factor=total_scale,
        origin_offset_m=offset,
        rotation_matrix_3x3=rot,
        vertex_count=vertex_count,
        triangle_count=triangle_count,
        dimensions_m=dimensions_m,
        provenance=provenance,
        size_warnings=warnings,
    )
    packed_glb = _pack_normalized_glb(provenance.asset_name.strip(), norm_primitives, placeholder.metadata_dict())
    norm_sha = "sha256:" + hashlib.sha256(packed_glb).hexdigest()

    return NormalizedGlbResult(
        source_sha256=source_sha,
        normalized_sha256=norm_sha,
        normalized_glb=packed_glb,
        primitives=placeholder.primitives,
        raw_bounds=raw_bounds,
        normalized_bounds=normalized_bounds,
        source_unit=config.source_unit,
        source_up_axis=config.source_up_axis,
        origin_alignment=config.origin_alignment,
        unit_scale_factor=unit_scale,
        bbox_scale_factor=bbox_scale,
        total_scale_factor=total_scale,
        origin_offset_m=offset,
        rotation_matrix_3x3=rot,
        vertex_count=vertex_count,
        triangle_count=triangle_count,
        dimensions_m=dimensions_m,
        provenance=provenance,
        size_warnings=warnings,
    )


def normalize_glb_file(
    path: str | Path,
    *,
    config: NormalizationConfig,
    provenance: AssetLicenseProvenance,
) -> NormalizedGlbResult:
    """Convenience wrapper that reads a `.glb` or `.gltf` file (and adjacent `.bin` buffers if any) from disk."""
    p = Path(path)
    if not p.is_file():
        raise GlbImportError(f"file not found: {p}")
    raw = p.read_bytes()
    external: dict[str, bytes] | None = None
    if p.suffix.lower() == ".gltf":
        try:
            doc = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise GlbImportError(f"invalid glTF JSON in {p}: {exc}") from None
        external = {}
        for buf in doc.get("buffers", []):
            uri = buf.get("uri")
            if isinstance(uri, str) and not uri.startswith("data:"):
                buf_path = (p.parent / uri).resolve()
                if not buf_path.is_file() or not buf_path.is_relative_to(p.parent.resolve()):
                    raise GlbImportError(f"external buffer {uri!r} not found within {p.parent}")
                external[uri] = buf_path.read_bytes()
    return normalize_glb(raw, config=config, provenance=provenance, external_buffers=external)


__all__ = [
    "AssetLicenseProvenance",
    "BoundingBox",
    "GENERATOR",
    "GlbImportError",
    "GlbInspection",
    "IMPORT_SCHEMA_VERSION",
    "NormalizationConfig",
    "NormalizedGlbResult",
    "NormalizedPrimitive",
    "OriginAlignment",
    "SOURCE_UNIT_TO_METRES",
    "ScaleAxis",
    "SourceUnit",
    "UpAxis",
    "Vec3",
    "inspect_glb",
    "normalize_glb",
    "normalize_glb_file",
]
