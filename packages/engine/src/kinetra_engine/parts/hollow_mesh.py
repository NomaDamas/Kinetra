"""Hollow and cutout visual mesh generation via build123d / OCCT B-Rep boolean subtraction (B-01g).

Turns a `PartDef.shape` recipe (including `operation: subtract` voids such as bores, blind pockets,
hollow cylinders/tubes, box frames, spherical cavities, overlapping unions, spanning voids, and
protruding cutouts) into a deterministic, closed, outward-wound watertight manifold triangle mesh
using the same build123d / Open CASCADE Technology (OCCT) B-Rep kernel as `kernel_mass_properties`
(B-01e).

    hollow_mesh(part, parameters=None, ...) -> Mesh
    tessellate_solid(solid, ...) -> Mesh
    is_watertight_manifold(mesh) -> bool
    mesh_signed_volume(mesh) -> float
    hollow_part_gltf(part, material, parameters=None, pbr=None, ...) -> (document, bin)
    hollow_part_glb(part, material, parameters=None, pbr=None, ...) -> bytes

For parts whose voids have been subtracted into the geometry, the resulting glTF carries an empty
`extras.kinetra.voids` list (`[]`), so clients no longer trigger the A7 "voids not drawn" warning
(`docs/architecture/client-adapter.md`).

Units are SI (metres) and the vertex frame is the part-local frame (`kinetra_core.conventions`:
right-handed, +Z up).
"""

from __future__ import annotations

import json
import math
import struct
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from kinetra_core import Material, PartDef, PbrSlots, Quantity

from . import _tessellate as tess
from ._shape import ShapeError, resolve_shape
from .kernel import _build_solid_from_resolved, kernel_version_string
from .visual import (
    FRAME_NOTE,
    GENERATOR as _VISUAL_GENERATOR,
    _Binary,
    _CHUNK_BIN,
    _CHUNK_JSON,
    _GLB_MAGIC,
    _GLB_VERSION,
    _ROOT_ROTATION,
    _add_mesh,
    _material_entry,
    _pad4,
)

if TYPE_CHECKING:
    from build123d import Shape as B3DShape

# Default tessellation deflections for OCCT BRepMesh_IncrementalMesh.
# Linear deflection is scaled by the solid's bounding-box diagonal so accuracy is scale-invariant;
# angular deflection (radians) caps chord-angle step on curved faces (~8.6 deg -> ~42 segments/rev,
# giving < 0.2% volume error on cylinders, hollow tubes, and spheres — well inside the 1% DoD bound).
DEFAULT_LINEAR_DEFLECTION_RATIO = 5e-4
DEFAULT_ANGULAR_DEFLECTION_RAD = 0.15
DEFAULT_MIN_LINEAR_DEFLECTION = 1e-7

# Position welding precision (decimal places in metres) for manifold verification,
# matching the 1e-6 m tolerance used by gltf_validate.is_closed_manifold.
_MANIFOLD_WELD_DECIMALS = 6
_DEGENERATE_CROSS_SQ_TOL = 1e-30
_NORMAL_LEN_TOL = 1e-12


@dataclass(frozen=True)
class HollowMeshStats:
    """Watertightness and volume diagnostics of a generated mesh."""

    vertex_count: int
    triangle_count: int
    signed_volume: float
    is_watertight: bool
    open_or_nonmanifold_edges: int
    euler_characteristic: int


def mesh_signed_volume(mesh: tess.Mesh) -> float:
    """Signed volume [m^3] of `mesh` by the divergence theorem; positive for outward CCW winding."""
    pos = mesh.positions
    idx = mesh.indices
    total = 0.0
    for k in range(0, len(idx), 3):
        a, b, c = idx[k] * 3, idx[k + 1] * 3, idx[k + 2] * 3
        ax, ay, az = pos[a], pos[a + 1], pos[a + 2]
        bx, by, bz = pos[b], pos[b + 1], pos[b + 2]
        cx, cy, cz = pos[c], pos[c + 1], pos[c + 2]
        total += (
            ax * (by * cz - bz * cy)
            - ay * (bx * cz - bz * cx)
            + az * (bx * cy - by * cx)
        )
    return total / 6.0


def inspect_mesh_manifold(mesh: tess.Mesh, *, weld_decimals: int = _MANIFOLD_WELD_DECIMALS) -> HollowMeshStats:
    """Inspect watertight manifold topology, signed volume, and Euler characteristic of `mesh`.

    Vertices sharing the same spatial position (split across hard edges for flat/face normals)
    are welded at `weld_decimals` decimal places before checking directed half-edges. A mesh is a
    closed oriented 2-manifold iff every directed half-edge `(u, v)` appears exactly once and its
    opposite `(v, u)` also appears exactly once, with positive signed volume.
    """
    pos = mesh.positions
    idx = mesh.indices
    n_verts = mesh.vertex_count
    n_tris = len(idx) // 3

    weld: dict[tuple[float, float, float], int] = {}
    welded_ids: list[int] = []
    for k in range(0, len(pos), 3):
        key = (
            round(pos[k], weld_decimals),
            round(pos[k + 1], weld_decimals),
            round(pos[k + 2], weld_decimals),
        )
        wid = weld.get(key)
        if wid is None:
            wid = len(weld)
            weld[key] = wid
        welded_ids.append(wid)

    directed: dict[tuple[int, int], int] = {}
    undirected: set[tuple[int, int]] = set()
    used_welded: set[int] = set()
    for k in range(0, len(idx), 3):
        u, v, w = welded_ids[idx[k]], welded_ids[idx[k + 1]], welded_ids[idx[k + 2]]
        used_welded.add(u)
        used_welded.add(v)
        used_welded.add(w)
        for p, q in ((u, v), (v, w), (w, u)):
            directed[(p, q)] = directed.get((p, q), 0) + 1
            undirected.add((p, q) if p < q else (q, p))

    bad_edges = sum(
        1 for (u, v), count in directed.items() if count != 1 or directed.get((v, u)) != 1
    )
    vol = mesh_signed_volume(mesh)
    euler = len(used_welded) - len(undirected) + n_tris
    is_watertight = n_tris > 0 and bad_edges == 0 and vol > 0.0
    return HollowMeshStats(
        vertex_count=n_verts,
        triangle_count=n_tris,
        signed_volume=vol,
        is_watertight=is_watertight,
        open_or_nonmanifold_edges=bad_edges,
        euler_characteristic=euler,
    )


def is_watertight_manifold(mesh: tess.Mesh, *, weld_decimals: int = _MANIFOLD_WELD_DECIMALS) -> bool:
    """Return True iff `mesh` is a closed, outward-oriented watertight 2-manifold."""
    return inspect_mesh_manifold(mesh, weld_decimals=weld_decimals).is_watertight


def _validate_deflection(linear_ratio: float, angular_rad: float) -> None:
    if not (math.isfinite(linear_ratio) and 0.0 < linear_ratio <= 0.1):
        raise ShapeError(f"linear_deflection_ratio must be finite in (0, 0.1], got {linear_ratio}")
    if not (math.isfinite(angular_rad) and 0.0 < angular_rad <= 1.0):
        raise ShapeError(f"angular_deflection_rad must be finite in (0, 1.0], got {angular_rad}")


def tessellate_solid(
    solid: B3DShape,
    *,
    linear_deflection_ratio: float = DEFAULT_LINEAR_DEFLECTION_RATIO,
    angular_deflection_rad: float = DEFAULT_ANGULAR_DEFLECTION_RAD,
) -> tess.Mesh:
    """Tessellate a build123d / OCCT B-Rep solid deterministically into a watertight `Mesh`.

    Runs OCCT `BRepMesh_IncrementalMesh` in single-threaded mode (`inParallel=False`) for
    deterministic output, extracts every face's triangulation in the solid's frame, computes
    exact analytic surface normals via `BRepLProp_SLProps` (falling back to area-weighted face
    normals at singular poles), drops zero-area degenerate triangles, and compacts unused vertices.

    Raises `ShapeError` if `solid` is empty or has no triangulated faces.
    """
    from OCP.BRep import BRep_Tool
    from OCP.BRepAdaptor import BRepAdaptor_Surface
    from OCP.BRepLProp import BRepLProp_SLProps
    from OCP.BRepMesh import BRepMesh_IncrementalMesh
    from OCP.BRepTools import BRepTools
    from OCP.TopAbs import TopAbs_FACE, TopAbs_REVERSED
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopLoc import TopLoc_Location
    from OCP.TopoDS import TopoDS

    _validate_deflection(linear_deflection_ratio, angular_deflection_rad)
    if solid is None or solid.is_empty or not solid.solids():
        raise ShapeError("the voids remove all the material: net volume is not positive")

    bb = solid.bounding_box()
    diag = math.sqrt(
        (bb.max.X - bb.min.X) ** 2
        + (bb.max.Y - bb.min.Y) ** 2
        + (bb.max.Z - bb.min.Z) ** 2
    )
    if not (math.isfinite(diag) and diag > 0.0):
        raise ShapeError("the solid has zero spatial extent")

    lin_deflection = max(diag * linear_deflection_ratio, DEFAULT_MIN_LINEAR_DEFLECTION)

    shape = solid.wrapped
    BRepTools.Clean_s(shape)
    # Single-threaded meshing (theParallel=False) ensures deterministic node/triangle ordering.
    BRepMesh_IncrementalMesh(shape, lin_deflection, False, angular_deflection_rad, False)

    positions: list[float] = []
    normals: list[float] = []
    indices: list[int] = []

    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    while explorer.More():
        face = TopoDS.Face(explorer.Current())
        loc = TopLoc_Location()
        tri = BRep_Tool.Triangulation_s(face, loc)
        if tri is None or tri.NbTriangles() == 0:
            explorer.Next()
            continue

        trsf = loc.Transformation()
        reversed_face = face.Orientation() == TopAbs_REVERSED
        n_nodes = tri.NbNodes()

        face_pos: list[tuple[float, float, float]] = []
        for i in range(1, n_nodes + 1):
            pt = tri.Node(i).Transformed(trsf)
            face_pos.append((float(pt.X()), float(pt.Y()), float(pt.Z())))

        # Filter triangles first so we know which vertices are referenced and can compute
        # area-weighted fallback normals if a UV pole normal is singular.
        face_tris: list[tuple[int, int, int, tuple[float, float, float]]] = []
        used: set[int] = set()
        for t in range(1, tri.NbTriangles() + 1):
            n1, n2, n3 = tri.Triangle(t).Get()
            i1, i2, i3 = n1 - 1, n2 - 1, n3 - 1
            if reversed_face:
                i2, i3 = i3, i2
            if i1 == i2 or i2 == i3 or i1 == i3:
                continue
            p1, p2, p3 = face_pos[i1], face_pos[i2], face_pos[i3]
            e1x, e1y, e1z = p2[0] - p1[0], p2[1] - p1[1], p2[2] - p1[2]
            e2x, e2y, e2z = p3[0] - p1[0], p3[1] - p1[1], p3[2] - p1[2]
            cx = e1y * e2z - e1z * e2y
            cy = e1z * e2x - e1x * e2z
            cz = e1x * e2y - e1y * e2x
            cross_sq = cx * cx + cy * cy + cz * cz
            if cross_sq < _DEGENERATE_CROSS_SQ_TOL:
                continue
            face_tris.append((i1, i2, i3, (cx, cy, cz)))
            used.add(i1)
            used.add(i2)
            used.add(i3)

        if not face_tris:
            explorer.Next()
            continue

        # Evaluate exact surface normals at UV coordinates (BRepAdaptor_Surface includes face location).
        surf = BRepAdaptor_Surface(face)
        has_uv = tri.HasUVNodes()
        face_nor: dict[int, tuple[float, float, float] | None] = {}
        if has_uv:
            for idx_local in used:
                uv = tri.UVNode(idx_local + 1)
                props = BRepLProp_SLProps(surf, uv.X(), uv.Y(), 1, 1e-9)
                if props.IsNormalDefined():
                    d = props.Normal()
                    if reversed_face:
                        d.Reverse()
                    nx, ny, nz = float(d.X()), float(d.Y()), float(d.Z())
                    ln = math.sqrt(nx * nx + ny * ny + nz * nz)
                    face_nor[idx_local] = (nx / ln, ny / ln, nz / ln) if ln > _NORMAL_LEN_TOL else None
                else:
                    face_nor[idx_local] = None
        else:
            for idx_local in used:
                face_nor[idx_local] = None

        # Compute area-weighted fallback normals for any vertex with undefined/singular UV normal.
        if any(v is None for v in face_nor.values()):
            accum: dict[int, list[float]] = {i: [0.0, 0.0, 0.0] for i in used}
            for i1, i2, i3, (cx, cy, cz) in face_tris:
                for idx_local in (i1, i2, i3):
                    a = accum[idx_local]
                    a[0] += cx
                    a[1] += cy
                    a[2] += cz
            for idx_local in used:
                if face_nor[idx_local] is None:
                    ax, ay, az = accum[idx_local]
                    ln = math.sqrt(ax * ax + ay * ay + az * az)
                    face_nor[idx_local] = (ax / ln, ay / ln, az / ln) if ln > _NORMAL_LEN_TOL else (0.0, 0.0, 1.0)

        # Compact referenced vertices into the global arrays in deterministic index order.
        base = len(positions) // 3
        remap: dict[int, int] = {}
        for old_i in sorted(used):
            remap[old_i] = base + len(remap)
            positions.extend(face_pos[old_i])
            nor = face_nor[old_i]
            assert nor is not None
            normals.extend(nor)
        for i1, i2, i3, _ in face_tris:
            indices.extend((remap[i1], remap[i2], remap[i3]))

        explorer.Next()

    if not indices:
        raise ShapeError("B-Rep tessellation produced no triangles")

    return tess.Mesh(tuple(positions), tuple(normals), tuple(indices))


def hollow_mesh(
    part: PartDef,
    parameters: Mapping[str, Quantity] | None = None,
    *,
    check_disjoint: bool = True,
    linear_deflection_ratio: float = DEFAULT_LINEAR_DEFLECTION_RATIO,
    angular_deflection_rad: float = DEFAULT_ANGULAR_DEFLECTION_RAD,
) -> tess.Mesh:
    """Build and tessellate the boolean-subtracted visual mesh of `part` in part-local frame (+Z up, m).

    Evaluates `part.shape` at `parameters` (or defaults), performs the OCCT B-Rep boolean
    (union of all `add` components minus all `subtract` components), and tessellates the net solid
    into a closed, outward-wound watertight triangle mesh.

    With `check_disjoint=True` (default), enforces the same disjoint-sum rules as `mass_properties`
    and `part_gltf`. With `check_disjoint=False`, supports arbitrary overlapping unions, spanning
    voids, and protruding cutouts just like `kernel_mass_properties` (B-01e).
    """
    resolved = resolve_shape(part, parameters, check_disjoint=check_disjoint)
    solid = _build_solid_from_resolved(resolved)
    return tessellate_solid(
        solid,
        linear_deflection_ratio=linear_deflection_ratio,
        angular_deflection_rad=angular_deflection_rad,
    )


def hollow_part_gltf(
    part: PartDef,
    material: Material | None,
    parameters: Mapping[str, Quantity] | None = None,
    pbr: PbrSlots | None = None,
    *,
    check_disjoint: bool = True,
    linear_deflection_ratio: float = DEFAULT_LINEAR_DEFLECTION_RATIO,
    angular_deflection_rad: float = DEFAULT_ANGULAR_DEFLECTION_RAD,
) -> tuple[dict[str, Any], bytes]:
    """Build a glTF 2.0 document and BIN chunk for `part` with all `subtract` voids cut into the mesh.

    Follows the same glTF 2.0 contract as `kinetra_engine.parts.visual.part_gltf` (root Z-up to
    Y-up rotation, single PBR material slot, deterministic bytes, no external URIs), except the
    subtracted voids are physically cut out by the build123d / OCCT B-Rep kernel and
    `nodes[0].extras.kinetra.voids` is empty (`[]`).
    """
    resolved = resolve_shape(part, parameters, check_disjoint=check_disjoint)
    assert part.shape is not None

    solid = _build_solid_from_resolved(resolved)
    mesh = tessellate_solid(
        solid,
        linear_deflection_ratio=linear_deflection_ratio,
        angular_deflection_rad=angular_deflection_rad,
    )

    binary = _Binary()
    attributes = _add_mesh(binary, mesh)
    meshes = [
        {
            "name": part.id,
            "primitives": [
                {
                    "attributes": {"POSITION": attributes["POSITION"], "NORMAL": attributes["NORMAL"]},
                    "indices": attributes["indices"],
                    "material": 0,
                    "mode": 4,
                }
            ],
        }
    ]
    material_entry, uses_ior = _material_entry(material, pbr)
    quantities = resolved.quantities
    kver = kernel_version_string()

    nodes: list[dict[str, Any]] = [
        {
            "name": part.id,
            "rotation": list(_ROOT_ROTATION),
            "children": [1],
            "extras": {
                "kinetra": {
                    "part_id": part.id,
                    "material_id": material.id if material is not None else None,
                    "frame": FRAME_NOTE,
                    "parameters": {n: q.model_dump(mode="json", exclude_none=True) for n, q in quantities.items()},
                    "shape": {
                        "badge": part.shape.badge.value,
                        "source": part.shape.source.model_dump(mode="json", exclude_none=True),
                    },
                    "voids": [],
                    "tessellation": {
                        "method": "build123d-brep-boolean",
                        "kernel_version": kver,
                        "linear_deflection_ratio": linear_deflection_ratio,
                        "angular_deflection_rad": angular_deflection_rad,
                        "note": "OCCT B-Rep boolean solid tessellated with voids physically cut",
                    },
                }
            },
        },
        {
            "name": f"{part.id}-body",
            "mesh": 0,
        },
    ]

    payload = bytes(binary.data)
    document: dict[str, Any] = {
        "asset": {"version": "2.0", "generator": _VISUAL_GENERATOR},
        **({"extensionsUsed": ["KHR_materials_ior"]} if uses_ior else {}),
        "scene": 0,
        "scenes": [{"name": f"{part.id}-scene", "nodes": [0]}],
        "nodes": nodes,
        "meshes": meshes,
        "materials": [material_entry],
        "accessors": binary.accessors,
        "bufferViews": binary.views,
        "buffers": [{"byteLength": len(payload)}],
    }
    return document, payload


def hollow_part_glb(
    part: PartDef,
    material: Material | None,
    parameters: Mapping[str, Quantity] | None = None,
    pbr: PbrSlots | None = None,
    *,
    check_disjoint: bool = True,
    linear_deflection_ratio: float = DEFAULT_LINEAR_DEFLECTION_RATIO,
    angular_deflection_rad: float = DEFAULT_ANGULAR_DEFLECTION_RAD,
) -> bytes:
    """`hollow_part_gltf` packed as one binary glTF (.glb): header, JSON chunk (space padded), BIN chunk (zero padded)."""
    document, payload = hollow_part_gltf(
        part,
        material,
        parameters,
        pbr,
        check_disjoint=check_disjoint,
        linear_deflection_ratio=linear_deflection_ratio,
        angular_deflection_rad=angular_deflection_rad,
    )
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
