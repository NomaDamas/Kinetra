"""Collision proxy generation for imported normalized GLB/glTF meshes (L-02b).

Imported 3D meshes normalized by `kinetra_engine.parts.glb_import` (L-02a) have visual geometry only and no
physics collision shape. This module generates user-selectable, engine-neutral collision proxies from a
normalized mesh (`NormalizedGlbResult` or `NormalizedPrimitive` sequence) without ever using the raw visual
triangle mesh for collision:

1. **Bounding Box (`ProxyMode.BOUNDING_BOX`)**:
   Single axis-aligned box enclosing the normalized mesh in Kinetra's right-handed `+Z`-up metre frame.
   Maps directly to one MuJoCo `type="box"` geom with half-extents `(size_x/2, size_y/2, size_z/2)`.
2. **Convex Hull (`ProxyMode.CONVEX_HULL`)**:
   Single 3D convex hull of the mesh vertices computed via `scipy.spatial.ConvexHull` (Qhull, BSD-3-Clause)
   with a pure-Python deterministic fallback when vertices are coplanar/degenerate (thickened into a minimal
   convex prism with explicit disclosure). Maps to one MuJoCo convex `<mesh>` asset + `<geom type="mesh"/>`.
3. **Multi-Hull Convex Decomposition (`ProxyMode.MULTI_HULL`)**:
   Recursive concavity-guided BSP/axis-aligned plane splitting (`kinetra_engine.parts.collision_proxy` built-in
   pure-Python + SciPy/Qhull decomposer, Apache-2.0 + BSD-3-Clause/Qhull) that partitions non-convex meshes
   (such as L-brackets, U-channels, hollow frames, or multi-primitive assemblies) into up to `max_hulls`
   convex hulls until the volume overestimation / concavity target is met. Every hull maps to its own MuJoCo
   `<mesh>` asset + `<geom type="mesh"/>` (MuJoCo automatically computes convex hulls on `<mesh vertex="..."/>`,
   never raw concave triangle soup).

Honesty & V5 provenance guarantees:
- **Visual mesh is NEVER used for collision**: every proxy geom is either an analytic `box` or an explicit
  convex hull polytope (`convex_hull`), never the input visual triangle mesh (`is_visual_mesh_used == False`).
- **Volume & Approximation Error Disclosure (V1)**:
  - Computes the signed closed-mesh volume (when closed manifold) or clearly flags open/non-manifold meshes
    and discloses the uncertainty instead of fabricating a watertight volume.
  - Reports `mesh_volume_m3`, `proxy_volume_m3`, `volume_diff_m3` (`proxy - mesh`), signed `volume_error_ratio`
    (`(proxy - mesh) / mesh`), and symmetric Hausdorff / one-sided surface approximation distances
    (`hausdorff_distance_m`, `mesh_to_proxy_max_m`, `proxy_to_mesh_max_m`) as V5 `Quantity` values.
  - Also exposes a user-facing comparison table across all candidate modes (`build_proxy_candidates`) so the
    import wizard UI can present box / convex hull / multi-hull options side by side and let the user choose.
- **V5 Badge & Decomposition Tool License Recording**:
  - Every physical scalar carries a V5 `Badge` (`Badge.SIM` for computed geometric metrics, `Badge.DECLARED`
    for user-chosen mode/parameters, `Badge.DEFAULT` for default thresholds) and `Source`.
  - Records the exact SPDX license of every decomposition/hull library used (`ToolLicenseRecord`, validated
    through `kinetra_core.spdx.check_spdx`), including SciPy (`BSD-3-Clause`) and Qhull (`LicenseRef-Qhull`
    with explicit `LicenseRef 사유: ...`).
- **Out-of-scope guard (issue #183)**:
  - Mass and inertia are NEVER inferred from mesh or proxy volume (mass declaration with `Badge.DECLARED` is
    L-02c; `inertiafromgeom="false"` is enforced in MuJoCo XML snippets).
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Any
from xml.sax.saxutils import quoteattr

import numpy as np
from scipy.spatial import ConvexHull, QhullError

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    COORDINATE_FRAME,
    Dimension,
    Provenance,
    ProxyGeom,
    Quantity,
    Quaternion,
    Source,
    Unit,
)
from kinetra_core.spdx import SpdxError, check_spdx

from .glb_import import (
    AssetLicenseProvenance,
    BoundingBox,
    NormalizedGlbResult,
    NormalizedPrimitive,
    Vec3,
)

PROXY_SCHEMA_VERSION = 1
GENERATOR = "kinetra_engine.parts.collision_proxy"

# Default parameters for multi-hull decomposition (chosen engineering defaults, badge=Badge.DEFAULT)
DEFAULT_MAX_HULLS = 8
DEFAULT_CONCAVITY_THRESHOLD = 0.05  # stop splitting when (hull_vol - mesh_vol) / mesh_vol <= 5%
DEFAULT_MAX_HULL_VERTICES = 64  # cap vertices per convex hull for fast MuJoCo GJK/EPA contact
DEFAULT_MIN_THICKNESS_M = 1e-4  # 0.1 mm minimum thickness for flat/degenerate meshes (disclosed)
DEFAULT_HAUSDORFF_SAMPLES = 256  # deterministic surface sample budget per side for Hausdorff bound

_MAX_ALLOWED_HULLS = 32
_MIN_ALLOWED_HULL_VERTICES = 4
_MAX_ALLOWED_HULL_VERTICES = 256
_EPS = 1e-12
_COPLANAR_TOL = 1e-9

_DEFAULT_PARAM_SOURCE_REF = (
    "kinetra_engine.parts.collision_proxy chosen default threshold (not derived from a physical standard)"
)
_COMPUTED_BY = "kinetra_engine.parts.collision_proxy deterministic geometric proxy computation"
_MASS_POLICY_NOTE = (
    "Collision proxy defines contact geometry only; mass, centre of mass, and inertia are NEVER inferred "
    "from mesh or proxy volume (user-declared mass with Badge.DECLARED is L-02c; MuJoCo inertiafromgeom='false')."
)


class CollisionProxyError(ValueError):
    """Raised when input mesh, proxy configuration, or tool license provenance is invalid."""


class ProxyMode(StrEnum):
    """User-selectable collision proxy strategy for an imported mesh."""

    BOUNDING_BOX = "bounding_box"
    CONVEX_HULL = "convex_hull"
    MULTI_HULL = "multi_hull"


class ProxyGeomKind(StrEnum):
    """Engine-neutral collision geometry kind. Visual triangle meshes (`mesh`/`trimesh`) are strictly excluded."""

    BOX = "box"
    CONVEX_HULL = "convex_hull"


@dataclass(frozen=True)
class ToolLicenseRecord:
    """V5 license provenance for a convex hull or convex decomposition algorithm/tool."""

    tool_name: str
    version: str
    license_spdx: str
    url: str
    role: str
    notes: str = ""

    def __post_init__(self) -> None:
        if not self.tool_name or not self.tool_name.strip():
            raise CollisionProxyError("tool_name must be a non-empty string")
        if not self.version or not self.version.strip():
            raise CollisionProxyError("version must be a non-empty string")
        if not self.license_spdx or not self.license_spdx.strip():
            raise CollisionProxyError("license_spdx must be a non-empty SPDX expression")
        if not self.url or not self.url.startswith(("http://", "https://")):
            raise CollisionProxyError(f"tool url must be http(s), got {self.url!r}")
        if not self.role or not self.role.strip():
            raise CollisionProxyError("role must be a non-empty string")
        try:
            check_spdx(self.license_spdx.strip(), notes=self.notes)
        except SpdxError as exc:
            raise CollisionProxyError(f"invalid tool SPDX license {self.license_spdx!r}: {exc}") from None

    def to_provenance(self) -> Provenance:
        ref = f"{self.tool_name} {self.version} ({self.role})"
        if self.notes:
            ref = f"{ref}; {self.notes}"
        return Provenance(
            badge=Badge.CITE,
            source=Source(
                ref=ref,
                locator=self.role,
                url=self.url,
                license=self.license_spdx.strip(),
            ),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "tool_name": self.tool_name,
            "version": self.version,
            "license_spdx": self.license_spdx.strip(),
            "url": self.url,
            "role": self.role,
            "notes": self.notes,
        }


def _scipy_version() -> str:
    import scipy

    return str(getattr(scipy, "__version__", "unknown"))


def _builtin_tool_licenses(mode: ProxyMode, *, used_qhull: bool) -> tuple[ToolLicenseRecord, ...]:
    """Return V5 SPDX-validated license records for every algorithm/tool used in proxy generation."""
    records: list[ToolLicenseRecord] = [
        ToolLicenseRecord(
            tool_name="kinetra_engine.parts.collision_proxy",
            version=f"schema-v{PROXY_SCHEMA_VERSION}",
            license_spdx="Apache-2.0",
            url="https://github.com/NomaDamas/Kinetra",
            role=(
                "axis-aligned bounding box generator"
                if mode is ProxyMode.BOUNDING_BOX
                else (
                    "convex hull wrapper and approximation metrics"
                    if mode is ProxyMode.CONVEX_HULL
                    else "recursive plane-splitting convex decomposition and approximation metrics"
                )
            ),
        )
    ]
    if used_qhull:
        records.append(
            ToolLicenseRecord(
                tool_name="SciPy (scipy.spatial.ConvexHull / bundled Qhull)",
                version=_scipy_version(),
                license_spdx="BSD-3-Clause AND LicenseRef-Qhull",
                url="https://scipy.org/",
                role="3D convex hull computation (Quickhull algorithm)",
                notes="LicenseRef 사유: SciPy에 내장된 Qhull(C.B. Barber) BSD 계열 허용적 라이선스",
            )
        )
    return tuple(records)


@dataclass(frozen=True)
class ProxyGenerationConfig:
    """Configuration for generating an imported mesh collision proxy (user-chosen or defaults)."""

    mode: ProxyMode = ProxyMode.CONVEX_HULL
    max_hulls: int = DEFAULT_MAX_HULLS
    concavity_threshold: float = DEFAULT_CONCAVITY_THRESHOLD
    max_vertices_per_hull: int = DEFAULT_MAX_HULL_VERTICES
    hausdorff_samples: int = DEFAULT_HAUSDORFF_SAMPLES
    declared_by: str | None = None
    mode_is_user_declared: bool = True

    def __post_init__(self) -> None:
        if not isinstance(self.mode, ProxyMode):
            raise CollisionProxyError(f"mode must be a ProxyMode, got {self.mode!r}")
        if not isinstance(self.max_hulls, int) or isinstance(self.max_hulls, bool):
            raise CollisionProxyError(f"max_hulls must be an int, got {self.max_hulls!r}")
        if not (1 <= self.max_hulls <= _MAX_ALLOWED_HULLS):
            raise CollisionProxyError(f"max_hulls must be in [1, {_MAX_ALLOWED_HULLS}], got {self.max_hulls}")
        if not math.isfinite(self.concavity_threshold) or not (0.0 <= self.concavity_threshold <= 1.0):
            raise CollisionProxyError(
                f"concavity_threshold must be finite in [0, 1], got {self.concavity_threshold!r}"
            )
        if not isinstance(self.max_vertices_per_hull, int) or isinstance(self.max_vertices_per_hull, bool):
            raise CollisionProxyError(
                f"max_vertices_per_hull must be an int, got {self.max_vertices_per_hull!r}"
            )
        if not (_MIN_ALLOWED_HULL_VERTICES <= self.max_vertices_per_hull <= _MAX_ALLOWED_HULL_VERTICES):
            raise CollisionProxyError(
                f"max_vertices_per_hull must be in [{_MIN_ALLOWED_HULL_VERTICES}, {_MAX_ALLOWED_HULL_VERTICES}], "
                f"got {self.max_vertices_per_hull}"
            )
        if not isinstance(self.hausdorff_samples, int) or isinstance(self.hausdorff_samples, bool):
            raise CollisionProxyError(f"hausdorff_samples must be an int, got {self.hausdorff_samples!r}")
        if self.hausdorff_samples < 16:
            raise CollisionProxyError(f"hausdorff_samples must be >= 16, got {self.hausdorff_samples}")


@dataclass(frozen=True)
class BoxProxyShape:
    """Analytic axis-aligned box collision primitive in part-local `+Z`-up metres."""

    id: str
    center: tuple[float, float, float]
    size: tuple[float, float, float]  # full extents (size_x, size_y, size_z) in metres
    orientation: Quaternion = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
    volume_m3: float = 0.0

    @property
    def kind(self) -> ProxyGeomKind:
        return ProxyGeomKind.BOX

    @property
    def half_extents(self) -> tuple[float, float, float]:
        return (self.size[0] * 0.5, self.size[1] * 0.5, self.size[2] * 0.5)

    def to_core_proxy_geom(self, component_id: str) -> ProxyGeom:
        """Convert to `kinetra_core.ProxyGeom` (identical convention to recipe-based proxies)."""
        sx, sy, sz = self.size
        return ProxyGeom(
            id=self.id,
            component=component_id,
            primitive="box",
            dimensions=(
                Dimension(name="size_x", value=sx),
                Dimension(name="size_y", value=sy),
                Dimension(name="size_z", value=sz),
            ),
            center=self.center,
            orientation=self.orientation,
            volume=self.volume_m3,
        )

    def to_mujoco_spec(self) -> dict[str, Any]:
        """MuJoCo geom parameters: `type="box"`, `size="hx hy hz"`, `pos`, `quat="w x y z"`."""
        q = self.orientation
        return {
            "name": self.id,
            "type": "box",
            "size": list(self.half_extents),
            "pos": list(self.center),
            "quat": [q.w, q.x, q.y, q.z],
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind.value,
            "center_m": list(self.center),
            "size_m": list(self.size),
            "orientation_xyzw": [self.orientation.x, self.orientation.y, self.orientation.z, self.orientation.w],
            "volume_m3": self.volume_m3,
            "mujoco": self.to_mujoco_spec(),
        }


@dataclass(frozen=True)
class ConvexHullProxyShape:
    """One convex hull polytope in part-local `+Z`-up metres, MuJoCo `<mesh>` compatible."""

    id: str
    vertices: tuple[tuple[float, float, float], ...]
    faces: tuple[tuple[int, int, int], ...]  # outward-oriented CCW triangles referencing `vertices`
    plane_normals: tuple[tuple[float, float, float], ...]  # outward unit normals per half-space
    plane_offsets: tuple[float, ...]  # d in n . x <= d
    centroid: tuple[float, float, float]
    bounds: BoundingBox
    volume_m3: float
    surface_area_m2: float
    was_thickened: bool = False

    @property
    def kind(self) -> ProxyGeomKind:
        return ProxyGeomKind.CONVEX_HULL

    @property
    def vertex_count(self) -> int:
        return len(self.vertices)

    @property
    def face_count(self) -> int:
        return len(self.faces)

    def to_mujoco_spec(self, mesh_name: str | None = None) -> dict[str, Any]:
        """MuJoCo asset + geom specification.

        MuJoCo builds a convex hull directly from `<mesh name="..." vertex="x0 y0 z0 ..."/>` and uses
        it for collision when referenced by `<geom type="mesh" mesh="..."/>` (visual mesh is never referenced).
        """
        m_name = mesh_name or f"__kinetra_hull_{self.id}"
        flat_verts = [c for v in self.vertices for c in v]
        return {
            "asset_mesh": {
                "name": m_name,
                "vertex": flat_verts,
            },
            "geom": {
                "name": self.id,
                "type": "mesh",
                "mesh": m_name,
                "pos": [0.0, 0.0, 0.0],
                "quat": [1.0, 0.0, 0.0, 0.0],
            },
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "kind": self.kind.value,
            "vertex_count": self.vertex_count,
            "face_count": self.face_count,
            "vertices_m": [list(v) for v in self.vertices],
            "faces": [list(f) for f in self.faces],
            "centroid_m": list(self.centroid),
            "bounds_m": self.bounds.to_dict(),
            "volume_m3": self.volume_m3,
            "surface_area_m2": self.surface_area_m2,
            "was_thickened": self.was_thickened,
            "mujoco": self.to_mujoco_spec(),
        }


ProxyShape = BoxProxyShape | ConvexHullProxyShape


@dataclass(frozen=True)
class VolumeAndErrorMetrics:
    """Honest V1/V5 volume difference and geometric approximation error disclosure."""

    mesh_is_closed_manifold: bool
    mesh_volume_reliable: bool
    mesh_volume_m3: Quantity
    proxy_volume_m3: Quantity
    volume_diff_m3: Quantity  # signed: proxy_volume - mesh_volume
    volume_error_ratio: Quantity  # signed: (proxy_volume - mesh_volume) / mesh_volume (or 0 if open/zero)
    volume_error_percent: float
    hausdorff_distance_m: Quantity  # symmetric max(mesh->proxy, proxy->mesh)
    mesh_to_proxy_max_m: Quantity  # max distance from mesh surface to proxy volume (0 if proxy covers mesh)
    proxy_to_mesh_max_m: Quantity  # max distance from proxy outer surface to mesh surface (bloat/overhang)
    disclosure_label_ko: str
    assumptions: tuple[str, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "mesh_is_closed_manifold": self.mesh_is_closed_manifold,
            "mesh_volume_reliable": self.mesh_volume_reliable,
            "mesh_volume_m3": self.mesh_volume_m3.model_dump(mode="json", exclude_none=True),
            "proxy_volume_m3": self.proxy_volume_m3.model_dump(mode="json", exclude_none=True),
            "volume_diff_m3": self.volume_diff_m3.model_dump(mode="json", exclude_none=True),
            "volume_error_ratio": self.volume_error_ratio.model_dump(mode="json", exclude_none=True),
            "volume_error_percent": self.volume_error_percent,
            "hausdorff_distance_m": self.hausdorff_distance_m.model_dump(mode="json", exclude_none=True),
            "mesh_to_proxy_max_m": self.mesh_to_proxy_max_m.model_dump(mode="json", exclude_none=True),
            "proxy_to_mesh_max_m": self.proxy_to_mesh_max_m.model_dump(mode="json", exclude_none=True),
            "disclosure_label_ko": self.disclosure_label_ko,
            "assumptions": list(self.assumptions),
        }


@dataclass(frozen=True)
class ImportedCollisionProxy:
    """Complete collision proxy result for an imported normalized GLB mesh (L-02b)."""

    asset_name: str
    source_mesh_sha256: str
    proxy_sha256: str
    mode: ProxyMode
    mode_provenance: Provenance  # Badge.DECLARED when user-chosen, Badge.DEFAULT when default
    shapes: tuple[ProxyShape, ...]
    metrics: VolumeAndErrorMetrics
    tool_licenses: tuple[ToolLicenseRecord, ...]
    asset_provenance: AssetLicenseProvenance | None
    bounds_m: BoundingBox
    coordinate_frame: str = COORDINATE_FRAME
    is_visual_mesh_used: bool = False  # Always False; visual mesh is never used for collision
    mass_policy_note: str = _MASS_POLICY_NOTE

    @property
    def shape_count(self) -> int:
        return len(self.shapes)

    @property
    def badge(self) -> Badge:
        return self.mode_provenance.badge

    @property
    def badge_label_ko(self) -> str:
        return BADGE_LABEL_KO[self.mode_provenance.badge]

    def to_mujoco_xml_fragment(
        self,
        *,
        body_name: str = "imported_part",
        mesh_prefix: str | None = None,
        friction: float = 0.5,
    ) -> tuple[str, str]:
        """Return `(asset_xml, geoms_xml)` fragments compatible with MuJoCo 4.0 MJCF.

        Note: these fragments carry geometry only (no density, no `<inertial>`); callers assembling a full
        MJCF MUST set `<compiler inertiafromgeom="false"/>` and supply user-declared `<inertial>` (L-02c).
        """
        prefix = mesh_prefix or f"__kinetra_import_{body_name}"
        asset_lines: list[str] = []
        geom_lines: list[str] = []
        for idx, shape in enumerate(self.shapes):
            if isinstance(shape, BoxProxyShape):
                spec = shape.to_mujoco_spec()
                size_s = " ".join(repr(float(v) + 0.0) for v in spec["size"])
                pos_s = " ".join(repr(float(v) + 0.0) for v in spec["pos"])
                quat_s = " ".join(repr(float(v) + 0.0) for v in spec["quat"])
                geom_lines.append(
                    f"<geom name={quoteattr(spec['name'])} type=\"box\" size={quoteattr(size_s)} "
                    f"pos={quoteattr(pos_s)} quat={quoteattr(quat_s)} friction={quoteattr(repr(float(friction)))}/>"
                )
            else:
                m_name = f"{prefix}_h{idx}"
                spec = shape.to_mujoco_spec(mesh_name=m_name)
                verts = " ".join(repr(float(v) + 0.0) for v in spec["asset_mesh"]["vertex"])
                asset_lines.append(f"<mesh name={quoteattr(m_name)} vertex={quoteattr(verts)}/>")
                geom_lines.append(
                    f"<geom name={quoteattr(spec['geom']['name'])} type=\"mesh\" mesh={quoteattr(m_name)} "
                    f"pos=\"0 0 0\" quat=\"1 0 0 0\" friction={quoteattr(repr(float(friction)))}/>"
                )
        return ("\n".join(asset_lines), "\n".join(geom_lines))

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": PROXY_SCHEMA_VERSION,
            "generator": GENERATOR,
            "coordinate_frame": self.coordinate_frame,
            "asset_name": self.asset_name,
            "source_mesh_sha256": self.source_mesh_sha256,
            "proxy_sha256": self.proxy_sha256,
            "mode": self.mode.value,
            "mode_provenance": self.mode_provenance.model_dump(mode="json", exclude_none=True),
            "badge_label_ko": self.badge_label_ko,
            "is_visual_mesh_used": self.is_visual_mesh_used,
            "shape_count": self.shape_count,
            "shapes": [s.to_dict() for s in self.shapes],
            "metrics": self.metrics.to_dict(),
            "tool_licenses": [t.to_dict() for t in self.tool_licenses],
            "asset_provenance": None if self.asset_provenance is None else self.asset_provenance.to_dict(),
            "bounds_m": self.bounds_m.to_dict(),
            "mass_policy_note": self.mass_policy_note,
        }


@dataclass(frozen=True)
class ProxyCandidateSummary:
    """Wizard choice summary comparing Box vs Convex Hull vs Multi-Hull for user selection."""

    mode: ProxyMode
    shape_count: int
    proxy_volume_m3: float
    mesh_volume_m3: float
    volume_diff_m3: float
    volume_error_percent: float
    hausdorff_distance_m: float
    disclosure_label_ko: str
    tool_licenses: tuple[ToolLicenseRecord, ...]
    proxy: ImportedCollisionProxy


@dataclass(frozen=True)
class ProxySelectionCatalog:
    """All candidate collision proxies generated for user selection in the import wizard."""

    asset_name: str
    source_mesh_sha256: str
    candidates: tuple[ProxyCandidateSummary, ...]
    recommended_mode: ProxyMode
    recommendation_reason: str

    def select(self, mode: ProxyMode, *, declared_by: str | None = None) -> ImportedCollisionProxy:
        """Select a candidate mode as the user's declared collision proxy."""
        for cand in self.candidates:
            if cand.mode is mode:
                if declared_by is None and cand.proxy.mode_provenance.badge is Badge.DECLARED:
                    return cand.proxy
                prov = Provenance(
                    badge=Badge.DECLARED,
                    source=Source(
                        ref=f"User selected collision proxy mode '{mode.value}' for imported asset '{self.asset_name}'",
                        declared_by=declared_by
                        or (cand.proxy.asset_provenance.author if cand.proxy.asset_provenance else "studio_user"),
                    ),
                )
                return ImportedCollisionProxy(
                    asset_name=cand.proxy.asset_name,
                    source_mesh_sha256=cand.proxy.source_mesh_sha256,
                    proxy_sha256=cand.proxy.proxy_sha256,
                    mode=cand.proxy.mode,
                    mode_provenance=prov,
                    shapes=cand.proxy.shapes,
                    metrics=cand.proxy.metrics,
                    tool_licenses=cand.proxy.tool_licenses,
                    asset_provenance=cand.proxy.asset_provenance,
                    bounds_m=cand.proxy.bounds_m,
                    coordinate_frame=cand.proxy.coordinate_frame,
                    is_visual_mesh_used=False,
                    mass_policy_note=cand.proxy.mass_policy_note,
                )
        raise CollisionProxyError(f"proxy mode {mode.value!r} not present in selection catalog")


# --- Mesh geometry extraction & volume / manifold checks ---------------------------------------------------------


def _extract_mesh_arrays(
    primitives: Sequence[NormalizedPrimitive],
) -> tuple[np.ndarray, np.ndarray]:
    """Flatten `NormalizedPrimitive` sequence into `(vertices [N, 3], triangles [M, 3])` float64/int64 arrays."""
    if not primitives:
        raise CollisionProxyError("primitives must be non-empty")
    verts_list: list[tuple[float, float, float]] = []
    tris_list: list[tuple[int, int, int]] = []
    offset = 0
    for prim in primitives:
        if not prim.positions:
            continue
        if len(prim.indices) % 3 != 0:
            raise CollisionProxyError(f"primitive {prim.name!r} index count must be a multiple of 3")
        n_pos = len(prim.positions)
        for p in prim.positions:
            if len(p) != 3 or not all(math.isfinite(float(c)) for c in p):
                raise CollisionProxyError(f"primitive {prim.name!r} contains non-finite vertex position")
            verts_list.append((float(p[0]), float(p[1]), float(p[2])))
        for k in range(0, len(prim.indices), 3):
            a, b, c = int(prim.indices[k]), int(prim.indices[k + 1]), int(prim.indices[k + 2])
            if not (0 <= a < n_pos and 0 <= b < n_pos and 0 <= c < n_pos):
                raise CollisionProxyError(f"primitive {prim.name!r} triangle index out of range")
            if a == b or b == c or a == c:
                continue  # skip zero-area degenerate index triples
            tris_list.append((offset + a, offset + b, offset + c))
        offset += n_pos

    if not verts_list or not tris_list:
        raise CollisionProxyError("normalized mesh contains no valid triangles")

    verts = np.asarray(verts_list, dtype=np.float64)
    tris = np.asarray(tris_list, dtype=np.int64)
    return verts, tris


def _bounds_from_points(points: np.ndarray) -> BoundingBox:
    lo = np.min(points, axis=0)
    hi = np.max(points, axis=0)
    return BoundingBox(
        min=Vec3(float(lo[0]), float(lo[1]), float(lo[2])),
        max=Vec3(float(hi[0]), float(hi[1]), float(hi[2])),
    )


def _mesh_signed_volume_and_area(verts: np.ndarray, tris: np.ndarray) -> tuple[float, float]:
    """Signed volume (m^3) via divergence theorem and total surface area (m^2)."""
    v0 = verts[tris[:, 0]]
    v1 = verts[tris[:, 1]]
    v2 = verts[tris[:, 2]]
    cross = np.cross(v1, v2)
    signed_vol = float(np.sum(np.einsum("ij,ij->i", v0, cross)) / 6.0)
    edge_cross = np.cross(v1 - v0, v2 - v0)
    area = float(0.5 * np.sum(np.linalg.norm(edge_cross, axis=1)))
    return signed_vol, area


def _is_closed_manifold(verts: np.ndarray, tris: np.ndarray, quant: float = 1e-6) -> bool:
    """Check whether the triangle mesh forms a closed 2-manifold (every welded edge appears twice with opposite orientation)."""
    if len(tris) < 4:
        return False
    keys = [
        (round(float(v[0]) / quant), round(float(v[1]) / quant), round(float(v[2]) / quant))
        for v in verts
    ]
    directed: dict[tuple[tuple[int, int, int], tuple[int, int, int]], int] = {}
    undirected: dict[tuple[tuple[int, int, int], tuple[int, int, int]], int] = {}
    for tri in tris:
        ka, kb, kc = keys[int(tri[0])], keys[int(tri[1])], keys[int(tri[2])]
        if ka == kb or kb == kc or ka == kc:
            continue
        for u, v in ((ka, kb), (kb, kc), (kc, ka)):
            directed[(u, v)] = directed.get((u, v), 0) + 1
            e = (u, v) if u < v else (v, u)
            undirected[e] = undirected.get(e, 0) + 1
    if not undirected:
        return False
    if any(count != 2 for count in undirected.values()):
        return False
    return all(directed.get((v, u), 0) == count for (u, v), count in directed.items())


# --- Convex Hull construction (SciPy/Qhull + degenerate fallback + vertex cap) -----------------------------------


def _box_hull_from_bounds(
    bounds: BoundingBox,
    hull_id: str,
    *,
    min_thickness: float = DEFAULT_MIN_THICKNESS_M,
) -> ConvexHullProxyShape:
    """Create a 6-face, 8-vertex convex hull polytope matching `bounds` (thickened if degenerate)."""
    min_x, min_y, min_z = bounds.min.x, bounds.min.y, bounds.min.z
    max_x, max_y, max_z = bounds.max.x, bounds.max.y, bounds.max.z
    thickened = False
    if max_x - min_x < min_thickness:
        mid = 0.5 * (min_x + max_x)
        min_x, max_x = mid - 0.5 * min_thickness, mid + 0.5 * min_thickness
        thickened = True
    if max_y - min_y < min_thickness:
        mid = 0.5 * (min_y + max_y)
        min_y, max_y = mid - 0.5 * min_thickness, mid + 0.5 * min_thickness
        thickened = True
    if max_z - min_z < min_thickness:
        mid = 0.5 * (min_z + max_z)
        min_z, max_z = mid - 0.5 * min_thickness, mid + 0.5 * min_thickness
        thickened = True

    verts = (
        (min_x, min_y, min_z),
        (max_x, min_y, min_z),
        (max_x, max_y, min_z),
        (min_x, max_y, min_z),
        (min_x, min_y, max_z),
        (max_x, min_y, max_z),
        (max_x, max_y, max_z),
        (min_x, max_y, max_z),
    )
    faces = (
        (0, 2, 1), (0, 3, 2),  # -Z
        (4, 5, 6), (4, 6, 7),  # +Z
        (0, 1, 5), (0, 5, 4),  # -Y
        (2, 3, 7), (2, 7, 6),  # +Y
        (0, 4, 7), (0, 7, 3),  # -X
        (1, 2, 6), (1, 6, 5),  # +X
    )
    plane_normals = (
        (-1.0, 0.0, 0.0), (1.0, 0.0, 0.0),
        (0.0, -1.0, 0.0), (0.0, 1.0, 0.0),
        (0.0, 0.0, -1.0), (0.0, 0.0, 1.0),
    )
    plane_offsets = (-min_x, max_x, -min_y, max_y, -min_z, max_z)
    sx, sy, sz = max_x - min_x, max_y - min_y, max_z - min_z
    vol = sx * sy * sz
    area = 2.0 * (sx * sy + sy * sz + sz * sx)
    centroid = (0.5 * (min_x + max_x), 0.5 * (min_y + max_y), 0.5 * (min_z + max_z))
    b = BoundingBox(min=Vec3(min_x, min_y, min_z), max=Vec3(max_x, max_y, max_z))
    return ConvexHullProxyShape(
        id=hull_id,
        vertices=verts,
        faces=faces,
        plane_normals=plane_normals,
        plane_offsets=plane_offsets,
        centroid=centroid,
        bounds=b,
        volume_m3=vol,
        surface_area_m2=area,
        was_thickened=thickened,
    )


def _downsample_extremal_points(points: np.ndarray, max_vertices: int) -> np.ndarray:
    """Deterministically select `max_vertices` well-distributed hull points via farthest-point sampling (FPS).

    Starts from the lexicographically extreme AABB anchor pair and iteratively picks the point maximizing
    minimum Euclidean distance to already-selected points (deterministic tie-break by index). This distributes
    vertices uniformly over cylinders, spheres, and elongated hulls without polar clustering.
    """
    if len(points) <= max_vertices:
        return points
    # Seed with the 2 farthest endpoints along the axis of largest extent
    spans = np.ptp(points, axis=0)
    main_axis = int(np.argmax(spans))
    first = int(np.argmin(points[:, main_axis]))
    chosen = [first]
    min_dist2 = np.sum((points - points[first]) ** 2, axis=1)
    min_dist2[first] = -1.0

    while len(chosen) < max_vertices:
        nxt = int(np.argmax(min_dist2))
        if min_dist2[nxt] <= 0.0:
            break
        chosen.append(nxt)
        d2 = np.sum((points - points[nxt]) ** 2, axis=1)
        min_dist2 = np.minimum(min_dist2, d2)
        min_dist2[nxt] = -1.0
    return points[chosen]


def _build_convex_hull(
    points: np.ndarray,
    hull_id: str,
    *,
    max_vertices: int = DEFAULT_MAX_HULL_VERTICES,
    min_thickness: float = DEFAULT_MIN_THICKNESS_M,
) -> tuple[ConvexHullProxyShape, bool]:
    """Compute a 3D convex hull via `scipy.spatial.ConvexHull`, returning `(shape, used_qhull)`."""
    if len(points) == 0:
        raise CollisionProxyError("cannot compute convex hull of empty point set")
    unique_pts = np.unique(np.round(points, decimals=10), axis=0)
    bounds = _bounds_from_points(unique_pts)
    if len(unique_pts) < 4:
        return _box_hull_from_bounds(bounds, hull_id, min_thickness=min_thickness), False

    centered = unique_pts - np.mean(unique_pts, axis=0)
    singular_vals = np.linalg.svd(centered, compute_uv=False)
    if len(singular_vals) < 3 or singular_vals[2] <= _COPLANAR_TOL * max(1.0, singular_vals[0]):
        return _box_hull_from_bounds(bounds, hull_id, min_thickness=min_thickness), False

    try:
        hull = ConvexHull(unique_pts, qhull_options="QJ")
    except QhullError:
        return _box_hull_from_bounds(bounds, hull_id, min_thickness=min_thickness), False

    hull_pts = unique_pts[hull.vertices]
    if len(hull_pts) > max_vertices:
        reduced = _downsample_extremal_points(hull_pts, max_vertices)
        if len(reduced) >= 4:
            try:
                hull = ConvexHull(reduced, qhull_options="QJ")
                unique_pts = reduced
                hull_pts = unique_pts[hull.vertices]
            except QhullError:
                pass

    if hull.volume <= _EPS:
        return _box_hull_from_bounds(bounds, hull_id, min_thickness=min_thickness), True

    raw_verts = [tuple(float(c) for c in unique_pts[int(vi)]) for vi in hull.vertices]
    order = sorted(range(len(raw_verts)), key=lambda i: raw_verts[i])
    old_to_new = {int(hull.vertices[orig_i]): new_i for new_i, orig_i in enumerate(order)}
    compact_verts = tuple(raw_verts[orig_i] for orig_i in order)
    compact_arr = np.asarray(compact_verts, dtype=np.float64)
    center = np.mean(compact_arr, axis=0)

    faces_list: list[tuple[int, int, int]] = []
    normals_list: list[tuple[float, float, float]] = []
    offsets_list: list[float] = []
    seen_planes: list[tuple[np.ndarray, float]] = []

    for simp in hull.simplices:
        i0, i1, i2 = old_to_new[int(simp[0])], old_to_new[int(simp[1])], old_to_new[int(simp[2])]
        if i0 == i1 or i1 == i2 or i0 == i2:
            continue
        p0, p1, p2 = compact_arr[i0], compact_arr[i1], compact_arr[i2]
        n = np.cross(p1 - p0, p2 - p0)
        ln = float(np.linalg.norm(n))
        if ln <= _EPS:
            continue
        n = n / ln
        if float(np.dot(n, p0 - center)) < 0.0:
            i1, i2 = i2, i1
            n = -n
        d = float(np.max(compact_arr @ n))
        faces_list.append((i0, i1, i2))
        is_dup = False
        for pn, pd in seen_planes:
            if float(np.dot(pn, n)) > 1.0 - 1e-7 and abs(pd - d) <= 1e-7 * max(1.0, abs(d)):
                is_dup = True
                break
        if not is_dup:
            seen_planes.append((n, d))
            normals_list.append((float(n[0]), float(n[1]), float(n[2])))
            offsets_list.append(d)

    faces_list.sort()
    faces_arr = np.asarray(faces_list, dtype=np.int64)
    vol, area = _mesh_signed_volume_and_area(compact_arr, faces_arr)
    vol = abs(vol)
    v0 = compact_arr[faces_arr[:, 0]]
    v1 = compact_arr[faces_arr[:, 1]]
    v2 = compact_arr[faces_arr[:, 2]]
    tet_vols = np.einsum("ij,ij->i", v0, np.cross(v1, v2)) / 6.0
    total_v = float(np.sum(tet_vols))
    if abs(total_v) > _EPS:
        tet_centroids = (v0 + v1 + v2) / 4.0
        centroid_vec = np.sum(tet_centroids * tet_vols[:, None], axis=0) / total_v
        centroid = (float(centroid_vec[0]), float(centroid_vec[1]), float(centroid_vec[2]))
    else:
        centroid = (float(center[0]), float(center[1]), float(center[2]))

    hull_bounds = _bounds_from_points(compact_arr)
    return (
        ConvexHullProxyShape(
            id=hull_id,
            vertices=compact_verts,
            faces=tuple(faces_list),
            plane_normals=tuple(normals_list),
            plane_offsets=tuple(offsets_list),
            centroid=centroid,
            bounds=hull_bounds,
            volume_m3=vol,
            surface_area_m2=area,
            was_thickened=False,
        ),
        True,
    )


# --- Multi-hull convex decomposition (deterministic recursive plane-clipping BSP) --------------------------------


def _clip_triangle_by_plane(
    tri: tuple[np.ndarray, np.ndarray, np.ndarray],
    axis: int,
    plane_val: float,
) -> tuple[list[tuple[np.ndarray, np.ndarray, np.ndarray]], list[tuple[np.ndarray, np.ndarray, np.ndarray]]]:
    """Split a triangle by coordinate plane `x[axis] == plane_val` into `(neg_tris, pos_tris)`.

    Coplanar faces lying entirely on `x[axis] == plane_val` are routed to the side opposite their outward
    normal (so a wall whose outward normal points in `+axis` belongs to the `neg` half-space, preventing
    empty-side boundary bleed across re-entrant concave steps).
    """
    pts = [tri[0], tri[1], tri[2]]
    dists = [float(p[axis]) - plane_val for p in pts]
    plane_eps = 1e-9

    if all(abs(d) <= plane_eps for d in dists):
        normal = np.cross(pts[1] - pts[0], pts[2] - pts[0])
        n_comp = float(normal[axis])
        if n_comp > 0.0:
            return ([tri], [])
        if n_comp < 0.0:
            return ([], [tri])
        return ([], [])

    if all(d <= plane_eps for d in dists):
        return ([tri], [])
    if all(d >= -plane_eps for d in dists):
        return ([], [tri])

    neg_poly: list[np.ndarray] = []
    pos_poly: list[np.ndarray] = []
    for i in range(3):
        j = (i + 1) % 3
        pi, pj = pts[i], pts[j]
        di, dj = dists[i], dists[j]
        if di <= 0.0:
            neg_poly.append(pi)
        if di >= 0.0:
            pos_poly.append(pi)
        if (di < 0.0 and dj > 0.0) or (di > 0.0 and dj < 0.0):
            t = di / (di - dj)
            inter = pi + t * (pj - pi)
            inter[axis] = plane_val
            neg_poly.append(inter)
            pos_poly.append(inter)

    def _fan(poly: list[np.ndarray]) -> list[tuple[np.ndarray, np.ndarray, np.ndarray]]:
        clean: list[np.ndarray] = []
        for p in poly:
            if not clean or float(np.linalg.norm(p - clean[-1])) > 1e-12:
                clean.append(p)
        if len(clean) >= 2 and float(np.linalg.norm(clean[0] - clean[-1])) <= 1e-12:
            clean.pop()
        if len(clean) < 3:
            return []
        out: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
        p0 = clean[0]
        for k in range(1, len(clean) - 1):
            a, b = clean[k], clean[k + 1]
            if float(np.linalg.norm(np.cross(a - p0, b - p0))) > 1e-15:
                out.append((p0, a, b))
        return out

    return _fan(neg_poly), _fan(pos_poly)


def _split_mesh_by_plane(
    tri_list: list[tuple[np.ndarray, np.ndarray, np.ndarray]],
    axis: int,
    plane_val: float,
) -> tuple[list[tuple[np.ndarray, np.ndarray, np.ndarray]], list[tuple[np.ndarray, np.ndarray, np.ndarray]]]:
    neg: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
    pos: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
    for tri in tri_list:
        n_t, p_t = _clip_triangle_by_plane(tri, axis, plane_val)
        neg.extend(n_t)
        pos.extend(p_t)
    return neg, pos


def _tri_list_points(tri_list: list[tuple[np.ndarray, np.ndarray, np.ndarray]]) -> np.ndarray:
    arr = np.empty((len(tri_list) * 3, 3), dtype=np.float64)
    for idx, (a, b, c) in enumerate(tri_list):
        base = idx * 3
        arr[base] = a
        arr[base + 1] = b
        arr[base + 2] = c
    return arr


def _hull_volume_fast(tri_list: list[tuple[np.ndarray, np.ndarray, np.ndarray]]) -> float:
    if not tri_list:
        return 0.0
    pts = np.unique(np.round(_tri_list_points(tri_list), decimals=9), axis=0)
    if len(pts) < 4:
        return 0.0
    centered = pts - np.mean(pts, axis=0)
    sv = np.linalg.svd(centered, compute_uv=False)
    if len(sv) < 3 or sv[2] <= _COPLANAR_TOL * max(1.0, sv[0]):
        return 0.0
    try:
        return float(ConvexHull(pts, qhull_options="QJ").volume)
    except QhullError:
        return 0.0


def _connected_triangle_components(
    verts: np.ndarray,
    tris: np.ndarray,
    quant: float = 1e-6,
) -> list[list[tuple[np.ndarray, np.ndarray, np.ndarray]]]:
    """Partition triangles into vertex-connected components (handles multi-part disconnected meshes cleanly)."""
    n_tris = len(tris)
    vert_to_tris: dict[tuple[int, int, int], list[int]] = {}
    tri_keys: list[tuple[tuple[int, int, int], tuple[int, int, int], tuple[int, int, int]]] = []
    for t_idx, tri in enumerate(tris):
        ks = tuple(
            (round(float(verts[int(v), 0]) / quant), round(float(verts[int(v), 1]) / quant), round(float(verts[int(v), 2]) / quant))
            for v in tri
        )
        tri_keys.append(ks)  # type: ignore[arg-type]
        for k in ks:
            vert_to_tris.setdefault(k, []).append(t_idx)

    visited = [False] * n_tris
    components: list[list[tuple[np.ndarray, np.ndarray, np.ndarray]]] = []
    for start in range(n_tris):
        if visited[start]:
            continue
        stack = [start]
        visited[start] = True
        comp: list[tuple[np.ndarray, np.ndarray, np.ndarray]] = []
        while stack:
            cur = stack.pop()
            a, b, c = tris[cur]
            comp.append((verts[int(a)].copy(), verts[int(b)].copy(), verts[int(c)].copy()))
            for k in tri_keys[cur]:
                for nb in vert_to_tris[k]:
                    if not visited[nb]:
                        visited[nb] = True
                        stack.append(nb)
        components.append(comp)
    components.sort(key=lambda c: tuple(float(x) for x in np.mean(_tri_list_points(c), axis=0)))
    return components


def _best_split_plane(
    tri_list: list[tuple[np.ndarray, np.ndarray, np.ndarray]],
    parent_hull_vol: float,
) -> tuple[list[tuple[np.ndarray, np.ndarray, np.ndarray]], list[tuple[np.ndarray, np.ndarray, np.ndarray]], float] | None:
    """Search candidate axis-aligned cutting planes (vertex coordinate + uniform grid) minimizing child hull volume sum."""
    pts = _tri_list_points(tri_list)
    lo = np.min(pts, axis=0)
    hi = np.max(pts, axis=0)
    ext = hi - lo

    best_vol_sum = parent_hull_vol
    best_split: tuple[list[tuple[np.ndarray, np.ndarray, np.ndarray]], list[tuple[np.ndarray, np.ndarray, np.ndarray]], float] | None = None

    for axis in range(3):
        if ext[axis] <= 1e-9:
            continue
        coords = np.unique(np.round(pts[:, axis], decimals=7))
        interior = coords[(coords > lo[axis] + 0.05 * ext[axis]) & (coords < hi[axis] - 0.05 * ext[axis])]
        candidates: list[float] = []
        if len(interior) > 0:
            if len(interior) <= 9:
                candidates.extend(float(v) for v in interior)
            else:
                idxs = np.linspace(0, len(interior) - 1, 9, dtype=int)
                candidates.extend(float(interior[i]) for i in idxs)
        for frac in (0.2, 0.35, 0.5, 0.65, 0.8):
            candidates.append(float(lo[axis] + frac * ext[axis]))

        candidates.sort()
        dedup: list[float] = []
        for c in candidates:
            if not dedup or abs(c - dedup[-1]) > 1e-4 * ext[axis]:
                dedup.append(c)

        for plane_val in dedup:
            neg, pos = _split_mesh_by_plane(tri_list, axis, plane_val)
            if not neg or not pos:
                continue
            v_neg = _hull_volume_fast(neg)
            v_pos = _hull_volume_fast(pos)
            if v_neg <= _EPS or v_pos <= _EPS:
                continue
            vol_sum = v_neg + v_pos
            if vol_sum < best_vol_sum * (1.0 - 1e-4):
                best_vol_sum = vol_sum
                best_split = (neg, pos, vol_sum)

    return best_split


def _decompose_multi_hull(
    verts: np.ndarray,
    tris: np.ndarray,
    *,
    max_hulls: int,
    concavity_threshold: float,
    max_vertices_per_hull: int,
    mesh_volume_ref: float,
) -> tuple[tuple[ConvexHullProxyShape, ...], bool]:
    """Deterministically decompose a mesh into up to `max_hulls` convex hulls."""
    components = _connected_triangle_components(verts, tris)
    while len(components) > max_hulls:
        components.sort(key=len)
        merged = components[0] + components[1]
        components = [merged] + components[2:]

    parts: list[tuple[list[tuple[np.ndarray, np.ndarray, np.ndarray]], float]] = [
        (comp, _hull_volume_fast(comp)) for comp in components
    ]

    while len(parts) < max_hulls:
        total_hull_vol = sum(v for _, v in parts)
        if mesh_volume_ref > _EPS:
            rel_excess = (total_hull_vol - mesh_volume_ref) / mesh_volume_ref
            if rel_excess <= concavity_threshold:
                break

        best_idx = -1
        best_gain = 0.0
        best_children: tuple[
            list[tuple[np.ndarray, np.ndarray, np.ndarray]],
            list[tuple[np.ndarray, np.ndarray, np.ndarray]],
        ] | None = None

        for idx, (tri_list, h_vol) in enumerate(parts):
            if h_vol <= _EPS or len(tri_list) < 2:
                continue
            split = _best_split_plane(tri_list, h_vol)
            if split is None:
                continue
            neg, pos, child_vol_sum = split
            gain = h_vol - child_vol_sum
            if gain > best_gain:
                best_gain = gain
                best_idx = idx
                best_children = (neg, pos)

        if best_idx < 0 or best_children is None or best_gain <= 0.005 * max(total_hull_vol, _EPS):
            break

        neg, pos = best_children
        v_neg = _hull_volume_fast(neg)
        v_pos = _hull_volume_fast(pos)
        parts.pop(best_idx)
        parts.append((neg, v_neg))
        parts.append((pos, v_pos))

    built: list[ConvexHullProxyShape] = []
    any_qhull = False
    for idx, (tri_list, _) in enumerate(parts):
        pts = _tri_list_points(tri_list)
        shape, used_qhull = _build_convex_hull(
            pts,
            f"hull_{idx}",
            max_vertices=max_vertices_per_hull,
        )
        any_qhull = any_qhull or used_qhull
        built.append(shape)

    built.sort(key=lambda h: (round(h.centroid[0], 6), round(h.centroid[1], 6), round(h.centroid[2], 6)))
    ordered = tuple(
        ConvexHullProxyShape(
            id=f"hull_{i}",
            vertices=h.vertices,
            faces=h.faces,
            plane_normals=h.plane_normals,
            plane_offsets=h.plane_offsets,
            centroid=h.centroid,
            bounds=h.bounds,
            volume_m3=h.volume_m3,
            surface_area_m2=h.surface_area_m2,
            was_thickened=h.was_thickened,
        )
        for i, h in enumerate(built)
    )
    return ordered, any_qhull


# --- Deterministic surface sampling & Hausdorff / distance approximation metrics ---------------------------------


def _halton(index: int, base: int) -> float:
    f = 1.0
    r = 0.0
    i = index
    while i > 0:
        f /= base
        r += f * (i % base)
        i //= base
    return r


def _sample_triangle_surface(
    verts: np.ndarray,
    tris: np.ndarray,
    target_samples: int,
) -> np.ndarray:
    """Deterministic area-weighted surface point set (vertices + stratified Halton barycentrics)."""
    v0 = verts[tris[:, 0]]
    v1 = verts[tris[:, 1]]
    v2 = verts[tris[:, 2]]
    areas = 0.5 * np.linalg.norm(np.cross(v1 - v0, v2 - v0), axis=1)
    total_area = float(np.sum(areas))
    if total_area <= _EPS:
        return verts.copy()

    uniq_verts = np.unique(np.round(verts, decimals=9), axis=0)
    pts: list[np.ndarray] = []
    if len(uniq_verts) <= target_samples:
        pts.append(uniq_verts)
    else:
        idxs = np.linspace(0, len(uniq_verts) - 1, target_samples, dtype=int)
        pts.append(uniq_verts[idxs])

    cdf = np.cumsum(areas) / total_area
    extra: list[np.ndarray] = []
    for k in range(1, target_samples + 1):
        u_tri = (k - 0.5) / target_samples
        t_idx = int(np.searchsorted(cdf, u_tri, side="right"))
        if t_idx >= len(tris):
            t_idx = len(tris) - 1
        r1 = _halton(k, 2)
        r2 = _halton(k, 3)
        sr1 = math.sqrt(r1)
        b0 = 1.0 - sr1
        b1 = sr1 * (1.0 - r2)
        b2 = sr1 * r2
        extra.append(b0 * v0[t_idx] + b1 * v1[t_idx] + b2 * v2[t_idx])
    if extra:
        pts.append(np.asarray(extra, dtype=np.float64))
    return np.vstack(pts)


def _point_to_triangles_min_dist(points: np.ndarray, verts: np.ndarray, tris: np.ndarray) -> np.ndarray:
    """Exact Euclidean distance from each point `[P, 3]` to the closest triangle in `(verts, tris)`."""
    a = verts[tris[:, 0]]
    b = verts[tris[:, 1]]
    c = verts[tris[:, 2]]
    ab = b - a
    ac = c - a

    out = np.empty(len(points), dtype=np.float64)
    for idx, p in enumerate(points):
        ap = p - a
        d1 = np.einsum("ij,ij->i", ab, ap)
        d2 = np.einsum("ij,ij->i", ac, ap)

        bp = p - b
        d3 = np.einsum("ij,ij->i", ab, bp)
        d4 = np.einsum("ij,ij->i", ac, bp)

        cp = p - c
        d5 = np.einsum("ij,ij->i", ab, cp)
        d6 = np.einsum("ij,ij->i", ac, cp)

        closest = np.empty_like(a)

        m_a = (d1 <= 0.0) & (d2 <= 0.0)
        closest[m_a] = a[m_a]

        m_b = (~m_a) & (d3 >= 0.0) & (d4 <= d3)
        closest[m_b] = b[m_b]

        vc = d1 * d4 - d3 * d2
        m_ab = (~m_a) & (~m_b) & (vc <= 0.0) & (d1 >= 0.0) & (d3 <= 0.0)
        if np.any(m_ab):
            denom = d1[m_ab] - d3[m_ab]
            v = np.where(np.abs(denom) > _EPS, d1[m_ab] / np.where(np.abs(denom) > _EPS, denom, 1.0), 0.0)
            closest[m_ab] = a[m_ab] + v[:, None] * ab[m_ab]

        done = m_a | m_b | m_ab
        m_c = (~done) & (d6 >= 0.0) & (d5 <= d6)
        closest[m_c] = c[m_c]

        done = done | m_c
        vb = d5 * d2 - d1 * d6
        m_ac = (~done) & (vb <= 0.0) & (d2 >= 0.0) & (d6 <= 0.0)
        if np.any(m_ac):
            denom = d2[m_ac] - d6[m_ac]
            w = np.where(np.abs(denom) > _EPS, d2[m_ac] / np.where(np.abs(denom) > _EPS, denom, 1.0), 0.0)
            closest[m_ac] = a[m_ac] + w[:, None] * ac[m_ac]

        done = done | m_ac
        va = d3 * d6 - d5 * d4
        m_bc = (~done) & (va <= 0.0) & ((d4 - d3) >= 0.0) & ((d5 - d6) >= 0.0)
        if np.any(m_bc):
            num = d4[m_bc] - d3[m_bc]
            denom = num + (d5[m_bc] - d6[m_bc])
            w = np.where(np.abs(denom) > _EPS, num / np.where(np.abs(denom) > _EPS, denom, 1.0), 0.0)
            closest[m_bc] = b[m_bc] + w[:, None] * (c[m_bc] - b[m_bc])

        m_int = ~(done | m_bc)
        if np.any(m_int):
            denom = va[m_int] + vb[m_int] + vc[m_int]
            safe_d = np.where(np.abs(denom) > _EPS, denom, 1.0)
            v = vb[m_int] / safe_d
            w = vc[m_int] / safe_d
            closest[m_int] = a[m_int] + v[:, None] * ab[m_int] + w[:, None] * ac[m_int]

        diff = closest - p
        dist2 = np.einsum("ij,ij->i", diff, diff)
        out[idx] = math.sqrt(float(np.min(dist2)))
    return out


def _shape_surface_mesh(shape: ProxyShape) -> tuple[np.ndarray, np.ndarray]:
    """Return boundary `(verts, tris)` for a `BoxProxyShape` or `ConvexHullProxyShape`."""
    if isinstance(shape, BoxProxyShape):
        hx, hy, hz = shape.half_extents
        cx, cy, cz = shape.center
        b = BoundingBox(
            min=Vec3(cx - hx, cy - hy, cz - hz),
            max=Vec3(cx + hx, cy + hy, cz + hz),
        )
        box_hull = _box_hull_from_bounds(b, shape.id, min_thickness=0.0)
        return (
            np.asarray(box_hull.vertices, dtype=np.float64),
            np.asarray(box_hull.faces, dtype=np.int64),
        )
    return (
        np.asarray(shape.vertices, dtype=np.float64),
        np.asarray(shape.faces, dtype=np.int64),
    )


def _point_inside_shape(points: np.ndarray, shape: ProxyShape, tol: float = 1e-7) -> np.ndarray:
    """Boolean mask of whether each point `[P, 3]` lies inside the convex `shape`."""
    if isinstance(shape, BoxProxyShape):
        c = np.asarray(shape.center, dtype=np.float64)
        h = np.asarray(shape.half_extents, dtype=np.float64) + tol
        return np.all(np.abs(points - c) <= h, axis=1)
    normals = np.asarray(shape.plane_normals, dtype=np.float64)
    offsets = np.asarray(shape.plane_offsets, dtype=np.float64) + tol
    return np.all(points @ normals.T <= offsets[None, :], axis=1)


def _sample_shape_outer_surface(
    shape: ProxyShape,
    other_shapes: Sequence[ProxyShape],
    target_samples: int,
) -> np.ndarray:
    """Sample only the exterior surface of `shape`, skipping faces/points shared with `other_shapes`."""
    sv, st = _shape_surface_mesh(shape)
    if not other_shapes:
        return _sample_triangle_surface(sv, st, target_samples)

    # Sample with per-face outward normals so shared cut-plane seam faces are detected by pushing slightly
    # along the outward normal into the neighbouring hull (and points inside another hull are also excluded).
    v0 = sv[st[:, 0]]
    v1 = sv[st[:, 1]]
    v2 = sv[st[:, 2]]
    cross = np.cross(v1 - v0, v2 - v0)
    norms = np.linalg.norm(cross, axis=1)
    areas = 0.5 * norms
    total_area = float(np.sum(areas))
    if total_area <= _EPS:
        return sv.copy()
    unit_normals = cross / np.where(norms > _EPS, norms, 1.0)[:, None]

    # Sample triangle interiors along with their triangle's outward normal
    cdf = np.cumsum(areas) / total_area
    pts_list: list[np.ndarray] = []
    nor_list: list[np.ndarray] = []
    for k in range(1, target_samples + 1):
        u_tri = (k - 0.5) / target_samples
        t_idx = int(np.searchsorted(cdf, u_tri, side="right"))
        if t_idx >= len(st):
            t_idx = len(st) - 1
        r1 = _halton(k, 2)
        r2 = _halton(k, 3)
        sr1 = math.sqrt(r1)
        b0 = 1.0 - sr1
        b1 = sr1 * (1.0 - r2)
        b2 = sr1 * r2
        pts_list.append(b0 * v0[t_idx] + b1 * v1[t_idx] + b2 * v2[t_idx])
        nor_list.append(unit_normals[t_idx])

    pts = np.asarray(pts_list, dtype=np.float64)
    nors = np.asarray(nor_list, dtype=np.float64)
    # A point on an internal seam between two abutting hulls moves INSIDE the neighbour when nudged +eps along normal.
    probe = pts + 1e-5 * nors
    is_internal = np.zeros(len(pts), dtype=bool)
    for other in other_shapes:
        is_internal |= _point_inside_shape(pts, other, tol=-1e-6)
        is_internal |= _point_inside_shape(probe, other, tol=1e-7)
    outer_pts = pts[~is_internal]

    # Also include unique outer vertices not strictly inside another hull
    uniq_v = np.unique(np.round(sv, decimals=9), axis=0)
    v_in_other = np.zeros(len(uniq_v), dtype=bool)
    for other in other_shapes:
        v_in_other |= _point_inside_shape(uniq_v, other, tol=-1e-6)
    outer_v = uniq_v[~v_in_other]

    if len(outer_pts) > 0 and len(outer_v) > 0:
        return np.vstack([outer_v, outer_pts])
    if len(outer_pts) > 0:
        return outer_pts
    return outer_v


def _compute_hausdorff_distances(
    mesh_verts: np.ndarray,
    mesh_tris: np.ndarray,
    shapes: Sequence[ProxyShape],
    *,
    sample_count: int,
) -> tuple[float, float, float]:
    """Compute `(symmetric_hausdorff_m, mesh_to_proxy_max_m, proxy_to_mesh_max_m)`.

    - `mesh_to_proxy_max_m`: max over sampled mesh surface points of distance to the union of proxy solids
      (0 if the proxy completely encloses the mesh, as for AABB or full convex hull).
    - `proxy_to_mesh_max_m`: max over sampled proxy outer boundary points (excluding internal seam faces
      abutting another hull) of distance to the mesh surface.
    """
    mesh_pts = _sample_triangle_surface(mesh_verts, mesh_tris, sample_count)

    proxy_verts_list: list[np.ndarray] = []
    proxy_tris_list: list[np.ndarray] = []
    v_off = 0
    for s in shapes:
        sv, st = _shape_surface_mesh(s)
        proxy_verts_list.append(sv)
        proxy_tris_list.append(st + v_off)
        v_off += len(sv)
    all_proxy_verts = np.vstack(proxy_verts_list)
    all_proxy_tris = np.vstack(proxy_tris_list)

    # 1. Mesh -> Proxy solid distance (points inside any proxy shape have distance 0)
    inside_any = np.zeros(len(mesh_pts), dtype=bool)
    for s in shapes:
        inside_any |= _point_inside_shape(mesh_pts, s)
    outside_mesh_pts = mesh_pts[~inside_any]
    if len(outside_mesh_pts) == 0:
        mesh_to_proxy = 0.0
    else:
        dists = _point_to_triangles_min_dist(outside_mesh_pts, all_proxy_verts, all_proxy_tris)
        mesh_to_proxy = float(np.max(dists))

    # 2. Proxy outer surface -> Mesh surface distance
    per_shape_samples = max(32, sample_count // max(1, len(shapes)))
    proxy_sample_chunks: list[np.ndarray] = []
    for idx, s in enumerate(shapes):
        others = [other for j, other in enumerate(shapes) if j != idx]
        s_pts = _sample_shape_outer_surface(s, others, per_shape_samples)
        if len(s_pts) > 0:
            proxy_sample_chunks.append(s_pts)

    if not proxy_sample_chunks:
        proxy_to_mesh = 0.0
    else:
        proxy_pts = np.vstack(proxy_sample_chunks)
        p_dists = _point_to_triangles_min_dist(proxy_pts, mesh_verts, mesh_tris)
        proxy_to_mesh = float(np.max(p_dists))

    return (max(mesh_to_proxy, proxy_to_mesh), mesh_to_proxy, proxy_to_mesh)


# --- Public API --------------------------------------------------------------------------------------------------


def _proxy_content_hash(
    source_mesh_sha256: str,
    mode: ProxyMode,
    shapes: Sequence[ProxyShape],
) -> str:
    payload = {
        "schema_version": PROXY_SCHEMA_VERSION,
        "source_mesh_sha256": source_mesh_sha256,
        "mode": mode.value,
        "shapes": [s.to_dict() for s in shapes],
    }
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def _format_disclosure_label_ko(
    mode: ProxyMode,
    shape_count: int,
    volume_error_percent: float,
    hausdorff_m: float,
    mesh_volume_reliable: bool,
) -> str:
    mode_ko = {
        ProxyMode.BOUNDING_BOX: "경계 상자(1개)",
        ProxyMode.CONVEX_HULL: "단일 볼록 껍질(1개)",
        ProxyMode.MULTI_HULL: f"다중 볼록 분해({shape_count}개)",
    }[mode]
    if not mesh_volume_reliable:
        return (
            f"근사: 충돌 프록시({mode_ko}, 시각 메시 미사용) — 원본 메시가 열린 곡면/비다양체여서 "
            f"부피 오차 산출 불가, 최대 표면 편차 {hausdorff_m * 1e3:.2f} mm"
        )
    sign = "+" if volume_error_percent >= 0.0 else ""
    return (
        f"근사: 충돌 프록시({mode_ko}, 시각 메시 미사용) — "
        f"부피 차이 {sign}{volume_error_percent:.1f}%, 최대 표면 편차 {hausdorff_m * 1e3:.2f} mm"
    )


def generate_collision_proxy(
    mesh: NormalizedGlbResult | Sequence[NormalizedPrimitive],
    *,
    config: ProxyGenerationConfig | None = None,
    asset_name: str | None = None,
    source_mesh_sha256: str | None = None,
    asset_provenance: AssetLicenseProvenance | None = None,
) -> ImportedCollisionProxy:
    """Generate a collision proxy (box, convex hull, or multi-hull) from a normalized GLB mesh (L-02b).

    Never uses the raw visual triangle mesh for collision and never infers mass from mesh or proxy volume.
    """
    cfg = config if config is not None else ProxyGenerationConfig()
    if not isinstance(cfg, ProxyGenerationConfig):
        raise CollisionProxyError("config must be a ProxyGenerationConfig instance")

    if isinstance(mesh, NormalizedGlbResult):
        primitives = mesh.primitives
        resolved_name = asset_name or mesh.provenance.asset_name.strip()
        resolved_sha = source_mesh_sha256 or mesh.normalized_sha256
        resolved_prov = asset_provenance or mesh.provenance
    else:
        primitives = tuple(mesh)
        resolved_name = (asset_name or "imported_mesh").strip()
        if not resolved_name:
            raise CollisionProxyError("asset_name must be non-empty")
        resolved_prov = asset_provenance
        if source_mesh_sha256 is not None:
            resolved_sha = source_mesh_sha256
        else:
            raw_sig = json.dumps(
                [(p.name, p.positions, p.indices) for p in primitives],
                separators=(",", ":"),
            ).encode("utf-8")
            resolved_sha = "sha256:" + hashlib.sha256(raw_sig).hexdigest()

    verts, tris = _extract_mesh_arrays(primitives)
    mesh_bounds = _bounds_from_points(verts)
    signed_vol, _mesh_area = _mesh_signed_volume_and_area(verts, tris)
    closed_manifold = _is_closed_manifold(verts, tris)
    mesh_vol = abs(signed_vol) if closed_manifold else 0.0
    mesh_vol_reliable = closed_manifold and mesh_vol > _EPS

    used_qhull = False
    shapes: tuple[ProxyShape, ...]
    assumptions: list[str] = [
        "Visual mesh triangles are NEVER used for physics collision; only convex proxy geoms are emitted.",
        _MASS_POLICY_NOTE,
    ]

    if cfg.mode is ProxyMode.BOUNDING_BOX:
        sx = max(mesh_bounds.size.x, DEFAULT_MIN_THICKNESS_M)
        sy = max(mesh_bounds.size.y, DEFAULT_MIN_THICKNESS_M)
        sz = max(mesh_bounds.size.z, DEFAULT_MIN_THICKNESS_M)
        thickened = (
            mesh_bounds.size.x < DEFAULT_MIN_THICKNESS_M
            or mesh_bounds.size.y < DEFAULT_MIN_THICKNESS_M
            or mesh_bounds.size.z < DEFAULT_MIN_THICKNESS_M
        )
        c = mesh_bounds.center
        box = BoxProxyShape(
            id="bbox_0",
            center=(c.x, c.y, c.z),
            size=(sx, sy, sz),
            orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            volume_m3=sx * sy * sz,
        )
        shapes = (box,)
        proxy_vol = box.volume_m3
        assumptions.append("Axis-aligned bounding box encloses all mesh vertices in part-local +Z-up frame.")
        if thickened:
            assumptions.append(
                f"Degenerate axis thickened to minimum {DEFAULT_MIN_THICKNESS_M:g} m so MuJoCo box geom has positive volume."
            )
    elif cfg.mode is ProxyMode.CONVEX_HULL:
        hull, used_qhull = _build_convex_hull(
            verts,
            "hull_0",
            max_vertices=cfg.max_vertices_per_hull,
        )
        shapes = (hull,)
        proxy_vol = hull.volume_m3
        assumptions.append(
            f"Single 3D convex hull (vertices capped at {cfg.max_vertices_per_hull}); concavities and holes are filled."
        )
        if hull.was_thickened:
            assumptions.append(
                f"Input vertices were coplanar/degenerate; thickened to minimum {DEFAULT_MIN_THICKNESS_M:g} m box hull."
            )
    else:  # ProxyMode.MULTI_HULL
        hulls, used_qhull = _decompose_multi_hull(
            verts,
            tris,
            max_hulls=cfg.max_hulls,
            concavity_threshold=cfg.concavity_threshold,
            max_vertices_per_hull=cfg.max_vertices_per_hull,
            mesh_volume_ref=mesh_vol if mesh_vol_reliable else 0.0,
        )
        shapes = hulls
        proxy_vol = sum(h.volume_m3 for h in hulls)
        assumptions.append(
            f"Multi-hull convex decomposition via deterministic plane-splitting BSP "
            f"(hulls={len(hulls)}, max_hulls={cfg.max_hulls}, concavity_threshold={cfg.concavity_threshold:g}, "
            f"max_vertices_per_hull={cfg.max_vertices_per_hull})."
        )
        if any(h.was_thickened for h in hulls):
            assumptions.append(
                f"One or more thin/coplanar sub-hulls were thickened to minimum {DEFAULT_MIN_THICKNESS_M:g} m."
            )

    if not mesh_vol_reliable:
        assumptions.append(
            "Input mesh is not a closed 2-manifold (or has zero signed volume); mesh_volume_m3 is reported as 0.0 "
            "with badge 'estimate' and volume_error_ratio is 0.0 (unreliable). Refer to hausdorff_distance_m."
        )

    hausdorff_m, mesh_to_proxy_m, proxy_to_mesh_m = _compute_hausdorff_distances(
        verts,
        tris,
        shapes,
        sample_count=cfg.hausdorff_samples,
    )

    vol_diff = proxy_vol - mesh_vol if mesh_vol_reliable else proxy_vol
    vol_err_ratio = ((proxy_vol - mesh_vol) / mesh_vol) if mesh_vol_reliable else 0.0
    vol_err_pct = vol_err_ratio * 100.0

    sim_source = Source(ref=_COMPUTED_BY, locator=f"asset {resolved_name} ({cfg.mode.value})")
    mesh_vol_badge = Badge.SIM if mesh_vol_reliable else Badge.ESTIMATE
    mesh_vol_source = (
        sim_source
        if mesh_vol_reliable
        else Source(
            ref=f"{_COMPUTED_BY}; input mesh is open/non-manifold so closed volume cannot be computed exactly",
            locator=f"asset {resolved_name}",
        )
    )

    metrics = VolumeAndErrorMetrics(
        mesh_is_closed_manifold=closed_manifold,
        mesh_volume_reliable=mesh_vol_reliable,
        mesh_volume_m3=Quantity(value=float(mesh_vol), unit=Unit.M3, badge=mesh_vol_badge, source=mesh_vol_source),
        proxy_volume_m3=Quantity(value=float(proxy_vol), unit=Unit.M3, badge=Badge.SIM, source=sim_source),
        volume_diff_m3=Quantity(value=float(vol_diff), unit=Unit.M3, badge=mesh_vol_badge, source=mesh_vol_source),
        volume_error_ratio=Quantity(
            value=float(vol_err_ratio), unit=Unit.ONE, badge=mesh_vol_badge, source=mesh_vol_source
        ),
        volume_error_percent=float(vol_err_pct),
        hausdorff_distance_m=Quantity(value=float(hausdorff_m), unit=Unit.M, badge=Badge.SIM, source=sim_source),
        mesh_to_proxy_max_m=Quantity(value=float(mesh_to_proxy_m), unit=Unit.M, badge=Badge.SIM, source=sim_source),
        proxy_to_mesh_max_m=Quantity(value=float(proxy_to_mesh_m), unit=Unit.M, badge=Badge.SIM, source=sim_source),
        disclosure_label_ko=_format_disclosure_label_ko(
            cfg.mode, len(shapes), vol_err_pct, hausdorff_m, mesh_vol_reliable
        ),
        assumptions=tuple(assumptions),
    )

    if cfg.mode_is_user_declared:
        author = cfg.declared_by or (resolved_prov.author if resolved_prov is not None else "studio_user")
        mode_prov = Provenance(
            badge=Badge.DECLARED,
            source=Source(
                ref=f"User selected collision proxy mode '{cfg.mode.value}' for imported asset '{resolved_name}'",
                declared_by=author,
            ),
        )
    else:
        mode_prov = Provenance(
            badge=Badge.DEFAULT,
            source=Source(
                ref=f"{_DEFAULT_PARAM_SOURCE_REF}; mode={cfg.mode.value}",
            ),
        )

    tool_licenses = _builtin_tool_licenses(cfg.mode, used_qhull=used_qhull)
    proxy_sha = _proxy_content_hash(resolved_sha, cfg.mode, shapes)

    all_mins: list[tuple[float, float, float]] = []
    all_maxs: list[tuple[float, float, float]] = []
    for s in shapes:
        if isinstance(s, BoxProxyShape):
            hx, hy, hz = s.half_extents
            cx, cy, cz = s.center
            all_mins.append((cx - hx, cy - hy, cz - hz))
            all_maxs.append((cx + hx, cy + hy, cz + hz))
        else:
            all_mins.append(s.bounds.min.as_tuple())
            all_maxs.append(s.bounds.max.as_tuple())
    proxy_bounds = BoundingBox(
        min=Vec3(min(m[0] for m in all_mins), min(m[1] for m in all_mins), min(m[2] for m in all_mins)),
        max=Vec3(max(m[0] for m in all_maxs), max(m[1] for m in all_maxs), max(m[2] for m in all_maxs)),
    )

    return ImportedCollisionProxy(
        asset_name=resolved_name,
        source_mesh_sha256=resolved_sha,
        proxy_sha256=proxy_sha,
        mode=cfg.mode,
        mode_provenance=mode_prov,
        shapes=shapes,
        metrics=metrics,
        tool_licenses=tool_licenses,
        asset_provenance=resolved_prov,
        bounds_m=proxy_bounds,
        coordinate_frame=COORDINATE_FRAME,
        is_visual_mesh_used=False,
        mass_policy_note=_MASS_POLICY_NOTE,
    )


def build_proxy_candidates(
    mesh: NormalizedGlbResult | Sequence[NormalizedPrimitive],
    *,
    max_hulls: int = DEFAULT_MAX_HULLS,
    concavity_threshold: float = DEFAULT_CONCAVITY_THRESHOLD,
    max_vertices_per_hull: int = DEFAULT_MAX_HULL_VERTICES,
    hausdorff_samples: int = DEFAULT_HAUSDORFF_SAMPLES,
    asset_name: str | None = None,
    source_mesh_sha256: str | None = None,
    asset_provenance: AssetLicenseProvenance | None = None,
) -> ProxySelectionCatalog:
    """Generate all three proxy options (bounding box, convex hull, multi-hull) for user comparison and selection."""
    proxies: dict[ProxyMode, ImportedCollisionProxy] = {}
    summaries: list[ProxyCandidateSummary] = []
    for mode in (ProxyMode.BOUNDING_BOX, ProxyMode.CONVEX_HULL, ProxyMode.MULTI_HULL):
        proxy = generate_collision_proxy(
            mesh,
            config=ProxyGenerationConfig(
                mode=mode,
                max_hulls=max_hulls,
                concavity_threshold=concavity_threshold,
                max_vertices_per_hull=max_vertices_per_hull,
                hausdorff_samples=hausdorff_samples,
                mode_is_user_declared=False,
            ),
            asset_name=asset_name,
            source_mesh_sha256=source_mesh_sha256,
            asset_provenance=asset_provenance,
        )
        proxies[mode] = proxy
        summaries.append(
            ProxyCandidateSummary(
                mode=mode,
                shape_count=proxy.shape_count,
                proxy_volume_m3=proxy.metrics.proxy_volume_m3.value,
                mesh_volume_m3=proxy.metrics.mesh_volume_m3.value,
                volume_diff_m3=proxy.metrics.volume_diff_m3.value,
                volume_error_percent=proxy.metrics.volume_error_percent,
                hausdorff_distance_m=proxy.metrics.hausdorff_distance_m.value,
                disclosure_label_ko=proxy.metrics.disclosure_label_ko,
                tool_licenses=proxy.tool_licenses,
                proxy=proxy,
            )
        )

    bbox_p = proxies[ProxyMode.BOUNDING_BOX]
    hull_p = proxies[ProxyMode.CONVEX_HULL]
    multi_p = proxies[ProxyMode.MULTI_HULL]

    if bbox_p.metrics.mesh_volume_reliable and abs(bbox_p.metrics.volume_error_ratio.value) <= 0.02:
        rec = ProxyMode.BOUNDING_BOX
        reason = "Mesh is nearly box-shaped (<= 2% volume difference); a single box geom is fastest and exact."
    elif (
        multi_p.shape_count > 1
        and multi_p.metrics.mesh_volume_reliable
        and hull_p.metrics.volume_error_ratio.value - multi_p.metrics.volume_error_ratio.value >= 0.05
    ):
        rec = ProxyMode.MULTI_HULL
        reason = (
            f"Mesh is significantly concave (single hull error {hull_p.metrics.volume_error_percent:+.1f}% vs "
            f"multi-hull {multi_p.metrics.volume_error_percent:+.1f}% with {multi_p.shape_count} hulls)."
        )
    else:
        rec = ProxyMode.CONVEX_HULL
        reason = "Single convex hull provides tight fit with minimal collision geometry overhead."

    return ProxySelectionCatalog(
        asset_name=bbox_p.asset_name,
        source_mesh_sha256=bbox_p.source_mesh_sha256,
        candidates=tuple(summaries),
        recommended_mode=rec,
        recommendation_reason=reason,
    )


__all__ = [
    "BoxProxyShape",
    "CollisionProxyError",
    "ConvexHullProxyShape",
    "DEFAULT_CONCAVITY_THRESHOLD",
    "DEFAULT_HAUSDORFF_SAMPLES",
    "DEFAULT_MAX_HULLS",
    "DEFAULT_MAX_HULL_VERTICES",
    "DEFAULT_MIN_THICKNESS_M",
    "GENERATOR",
    "ImportedCollisionProxy",
    "PROXY_SCHEMA_VERSION",
    "ProxyCandidateSummary",
    "ProxyGenerationConfig",
    "ProxyGeomKind",
    "ProxyMode",
    "ProxySelectionCatalog",
    "ProxyShape",
    "ToolLicenseRecord",
    "VolumeAndErrorMetrics",
    "build_proxy_candidates",
    "generate_collision_proxy",
]
