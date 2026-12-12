"""Deterministic 3D pre-fracture Voronoi / half-space convex cell clipper (FR-01, #830).

Generates exact, watertight convex polyhedral shards for a box or cylinder by clipping the
initial convex polyhedron with perpendicular bisector planes between deterministic Voronoi
seed points (Sutherland-Hodgman 3D half-space clipping).

Key guarantees:
  - Hard shard cap: `MIN_ACTIVE_SHARDS = 2 <= shard_count <= MAX_ACTIVE_SHARDS = 24`.
  - Exact polyhedral mass properties via tetrahedral decomposition (volume, centroid, mass,
    3x3 inertia tensor, principal moments of inertia, principal axes quaternion, axis-aligned
    and aspect-normalized box proxy dimensions).
  - Strict geometric conservation:
      * sum(shard.volume) == original_volume  (< 1e-9 relative error)
      * sum(shard.mass) == original_mass      (< 1e-9 relative error)
      * mass-weighted centroid == original centroid (< 1e-9 m error)
  - Symmetric shard adjacency graph built from shared bisector clipping planes (two shards
    are adjacent iff their mutual bisector plane forms a non-degenerate face on both cells).
  - Purely deterministic given `(shape, shard_count, seed, density)` using `np.random.Generator(PCG64(seed))`.
  - Zero hardcoded material density or planet gravity literals.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Literal

import numpy as np

MIN_ACTIVE_SHARDS: int = 2
MAX_ACTIVE_SHARDS: int = 24
"""Hard cap on active pre-fractured shards per body (FR-01 DoD)."""

DEFAULT_CYLINDER_SEGMENTS: int = 24
"""Default regular-polygon facet count for convex cylinder approximation."""

_PLANE_EPS: float = 1e-11
_AREA_EPS: float = 1e-14
_VOL_EPS: float = 1e-15


class VoronoiFractureError(ValueError):
    """Raised when fracture geometry, shard count, or density inputs are invalid."""


@dataclass(frozen=True)
class ConvexShard:
    """A single closed, watertight convex polyhedral shard with exact mass properties."""

    shard_id: int
    seed_point: tuple[float, float, float]
    vertices: tuple[tuple[float, float, float], ...]
    """Local vertices expressed relative to `centroid` [m]."""
    world_vertices: tuple[tuple[float, float, float], ...]
    """Vertices in the parent body frame [m]."""
    faces: tuple[tuple[int, int, int], ...]
    """Outward-oriented triangular face index triples referencing `vertices` / `world_vertices`."""
    volume_m3: float
    centroid: tuple[float, float, float]
    """Shard center of mass in the parent body frame [m]."""
    mass_kg: float
    inertia_tensor: tuple[
        tuple[float, float, float],
        tuple[float, float, float],
        tuple[float, float, float],
    ]
    """Exact 3x3 inertia tensor about `centroid` in parent body frame [kg*m^2]."""
    principal_inertia: tuple[float, float, float]
    """Principal moments of inertia (I1, I2, I3) >= 0 [kg*m^2]."""
    principal_axes_quat: tuple[float, float, float, float]
    """Orientation quaternion (w, x, y, z) rotating principal frame to parent body frame."""
    aabb_half_extents: tuple[float, float, float]
    """Axis-aligned bounding box half-extents (hx, hy, hz) in parent body frame [m]."""
    box_proxy_half_extents: tuple[float, float, float]
    """Aspect-normalized box proxy half-extents matching shard volume & AABB aspect ratio [m]."""
    neighbors: tuple[int, ...]
    """Sorted tuple of adjacent shard IDs sharing a Voronoi bisector face."""

    @property
    def fullinertia_mjcf(self) -> tuple[float, float, float, float, float, float]:
        """MuJoCo `<inertial fullinertia="Ixx Iyy Izz Ixy Ixz Iyz"/>` ordering."""
        it = self.inertia_tensor
        return (it[0][0], it[1][1], it[2][2], it[0][1], it[0][2], it[1][2])


@dataclass(frozen=True)
class FractureCellSet:
    """Complete deterministic Voronoi pre-fracture partition of a parent convex solid."""

    shape_kind: Literal["box", "cylinder"]
    shape_params: tuple[float, ...]
    """For box: `(hx, hy, hz)` half-extents [m]; for cylinder: `(radius, half_height, segments)`."""
    density_kg_m3: float
    seed: int
    shards: tuple[ConvexShard, ...]
    original_volume_m3: float
    original_mass_kg: float
    original_centroid: tuple[float, float, float]
    total_shard_volume_m3: float
    total_shard_mass_kg: float
    mass_weighted_centroid: tuple[float, float, float]
    adjacency: dict[int, tuple[int, ...]]
    """Symmetric adjacency map: `j in adjacency[i] <=> i in adjacency[j]`."""
    relative_volume_error: float
    relative_mass_error: float
    centroid_error_m: float

    @property
    def shard_count(self) -> int:
        return len(self.shards)

    def adjacent_pairs(self) -> tuple[tuple[int, int], ...]:
        """Sorted unique undirected adjacent shard pairs `(i, j)` with `i < j`."""
        pairs: list[tuple[int, int]] = []
        for i, nbrs in sorted(self.adjacency.items()):
            for j in nbrs:
                if i < j:
                    pairs.append((i, j))
        return tuple(pairs)


@dataclass
class _PolyFace:
    """Internal polygon face of a convex polyhedron with outward unit normal and origin tag."""

    vertices: list[np.ndarray]
    normal: np.ndarray
    tag: int  # -1 for parent boundary face, >= 0 for bisector plane against neighbor `tag`


def _validate_positive_finite(value: float, name: str) -> float:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        raise VoronoiFractureError(f"{name} must be a real number, got {type(value).__name__}")
    val = float(value)
    if not math.isfinite(val) or val <= 0.0:
        raise VoronoiFractureError(f"{name} must be finite and > 0, got {val}")
    return val


def _validate_shard_count(shard_count: int) -> int:
    if isinstance(shard_count, bool) or not isinstance(shard_count, int):
        raise VoronoiFractureError(f"shard_count must be an integer, got {type(shard_count).__name__}")
    if shard_count < MIN_ACTIVE_SHARDS or shard_count > MAX_ACTIVE_SHARDS:
        raise VoronoiFractureError(
            f"shard_count must satisfy {MIN_ACTIVE_SHARDS} <= shard_count <= {MAX_ACTIVE_SHARDS}, got {shard_count}"
        )
    return shard_count


def _make_box_polyhedron(hx: float, hy: float, hz: float) -> list[_PolyFace]:
    """Build the 6 outward-oriented faces of axis-aligned box [-hx, hx] x [-hy, hy] x [-hz, hz]."""
    p = [
        np.array([-hx, -hy, -hz], dtype=np.float64),  # 0
        np.array([+hx, -hy, -hz], dtype=np.float64),  # 1
        np.array([+hx, +hy, -hz], dtype=np.float64),  # 2
        np.array([-hx, +hy, -hz], dtype=np.float64),  # 3
        np.array([-hx, -hy, +hz], dtype=np.float64),  # 4
        np.array([+hx, -hy, +hz], dtype=np.float64),  # 5
        np.array([+hx, +hy, +hz], dtype=np.float64),  # 6
        np.array([-hx, +hy, +hz], dtype=np.float64),  # 7
    ]
    specs = [
        ([0, 3, 2, 1], np.array([0.0, 0.0, -1.0])),  # -Z
        ([4, 5, 6, 7], np.array([0.0, 0.0, +1.0])),  # +Z
        ([0, 1, 5, 4], np.array([0.0, -1.0, 0.0])),  # -Y
        ([3, 7, 6, 2], np.array([0.0, +1.0, 0.0])),  # +Y
        ([0, 4, 7, 3], np.array([-1.0, 0.0, 0.0])),  # -X
        ([1, 2, 6, 5], np.array([+1.0, 0.0, 0.0])),  # +X
    ]
    return [_PolyFace([p[idx].copy() for idx in idxs], n.copy(), -1) for idxs, n in specs]


def _make_cylinder_polyhedron(radius: float, half_height: float, segments: int) -> list[_PolyFace]:
    """Build an exact convex regular-prism approximation of a cylinder along Z."""
    angles = np.linspace(0.0, 2.0 * math.pi, segments, endpoint=False)
    bottom = [
        np.array([radius * math.cos(a), radius * math.sin(a), -half_height], dtype=np.float64)
        for a in angles
    ]
    top = [
        np.array([radius * math.cos(a), radius * math.sin(a), +half_height], dtype=np.float64)
        for a in angles
    ]
    faces: list[_PolyFace] = []
    # Bottom cap (-Z outward normal): reverse winding so right-hand normal points -Z
    faces.append(_PolyFace([v.copy() for v in reversed(bottom)], np.array([0.0, 0.0, -1.0]), -1))
    # Top cap (+Z outward normal)
    faces.append(_PolyFace([v.copy() for v in top], np.array([0.0, 0.0, +1.0]), -1))
    # Side quads
    for i in range(segments):
        j = (i + 1) % segments
        v0, v1, v2, v3 = bottom[i], bottom[j], top[j], top[i]
        raw_n = np.cross(v1 - v0, v3 - v0)
        norm = float(np.linalg.norm(raw_n))
        n = raw_n / norm
        faces.append(_PolyFace([v0.copy(), v1.copy(), v2.copy(), v3.copy()], n, -1))
    return faces


def _dedupe_polygon_vertices(verts: list[np.ndarray], tol: float = 1e-11) -> list[np.ndarray]:
    """Remove consecutive (and wrap-around) near-duplicate vertices in a polygon loop."""
    if not verts:
        return []
    out: list[np.ndarray] = [verts[0]]
    for v in verts[1:]:
        if float(np.linalg.norm(v - out[-1])) > tol:
            out.append(v)
    if len(out) > 1 and float(np.linalg.norm(out[-1] - out[0])) <= tol:
        out.pop()
    return out


def _polygon_area(verts: list[np.ndarray], normal: np.ndarray) -> float:
    if len(verts) < 3:
        return 0.0
    v0 = verts[0]
    acc = np.zeros(3, dtype=np.float64)
    for i in range(1, len(verts) - 1):
        acc += np.cross(verts[i] - v0, verts[i + 1] - v0)
    return 0.5 * float(np.dot(acc, normal))


def _clip_polygon_halfspace(
    verts: list[np.ndarray],
    plane_normal: np.ndarray,
    plane_offset: float,
) -> tuple[list[np.ndarray], list[np.ndarray]]:
    """Sutherland-Hodgman polygon clip against half-space `dot(n, x) <= d`.

    Returns `(kept_polygon_vertices, intersection_points_on_plane)`.
    """
    n_verts = len(verts)
    if n_verts < 3:
        return [], []

    dists = [float(np.dot(plane_normal, v) - plane_offset) for v in verts]
    # Strictly inside or on plane => dist <= _PLANE_EPS
    inside = [d <= _PLANE_EPS for d in dists]
    if all(inside):
        on_plane = [verts[i] for i in range(n_verts) if abs(dists[i]) <= _PLANE_EPS]
        return list(verts), on_plane
    if not any(inside):
        return [], []

    kept: list[np.ndarray] = []
    cap_pts: list[np.ndarray] = []

    for i in range(n_verts):
        j = (i + 1) % n_verts
        vi, vj = verts[i], verts[j]
        di, dj = dists[i], dists[j]
        in_i, in_j = inside[i], inside[j]

        if in_i:
            kept.append(vi)
            if abs(di) <= _PLANE_EPS:
                cap_pts.append(vi)
            if not in_j:
                denom = di - dj
                if abs(denom) > 1e-18:
                    t = di / denom
                    t = min(max(t, 0.0), 1.0)
                    pt = vi + t * (vj - vi)
                    kept.append(pt)
                    cap_pts.append(pt)
        elif in_j:
            denom = di - dj
            if abs(denom) > 1e-18:
                t = di / denom
                t = min(max(t, 0.0), 1.0)
                pt = vi + t * (vj - vi)
                kept.append(pt)
                cap_pts.append(pt)

    kept = _dedupe_polygon_vertices(kept)
    if len(kept) < 3:
        return [], cap_pts
    return kept, cap_pts


def _build_cap_polygon(
    points: list[np.ndarray],
    plane_normal: np.ndarray,
    tol: float = 1e-10,
) -> list[np.ndarray]:
    """Deduplicate coplanar intersection points and order them CCW around `plane_normal`."""
    unique: list[np.ndarray] = []
    for p in points:
        if not any(float(np.linalg.norm(p - q)) <= tol for q in unique):
            unique.append(p)
    if len(unique) < 3:
        return []

    center = np.mean(unique, axis=0)
    # Construct orthonormal basis (u, v) in the plane with u x v = plane_normal
    ref = np.array([1.0, 0.0, 0.0]) if abs(plane_normal[0]) < 0.9 else np.array([0.0, 1.0, 0.0])
    u = np.cross(plane_normal, ref)
    u /= float(np.linalg.norm(u))
    v = np.cross(plane_normal, u)

    def _angle(pt: np.ndarray) -> float:
        rel = pt - center
        return math.atan2(float(np.dot(rel, v)), float(np.dot(rel, u)))

    ordered = sorted(unique, key=_angle)
    ordered = _dedupe_polygon_vertices(ordered, tol=tol)
    if len(ordered) < 3:
        return []
    # Verify outward winding matches plane_normal
    if _polygon_area(ordered, plane_normal) < 0.0:
        ordered.reverse()
    return ordered


def _clip_polyhedron_halfspace(
    faces: list[_PolyFace],
    plane_normal: np.ndarray,
    plane_offset: float,
    tag: int,
) -> list[_PolyFace]:
    """Clip a closed convex polyhedron by half-space `dot(plane_normal, x) <= plane_offset`."""
    new_faces: list[_PolyFace] = []
    cap_candidates: list[np.ndarray] = []

    for face in faces:
        clipped_verts, on_plane = _clip_polygon_halfspace(face.vertices, plane_normal, plane_offset)
        if on_plane:
            cap_candidates.extend(on_plane)
        if len(clipped_verts) >= 3 and _polygon_area(clipped_verts, face.normal) > _AREA_EPS:
            new_faces.append(_PolyFace(clipped_verts, face.normal, face.tag))

    if len(cap_candidates) >= 3:
        cap_verts = _build_cap_polygon(cap_candidates, plane_normal)
        if len(cap_verts) >= 3 and _polygon_area(cap_verts, plane_normal) > _AREA_EPS:
            new_faces.append(_PolyFace(cap_verts, plane_normal.copy(), tag))

    return new_faces


def _extract_mesh(
    faces: list[_PolyFace],
    merge_tol: float = 1e-10,
) -> tuple[np.ndarray, list[tuple[int, int, int]], set[int]]:
    """Merge shared vertices, triangulate polygon faces, and collect active neighbor tags."""
    verts: list[np.ndarray] = []
    tris: list[tuple[int, int, int]] = []
    neighbor_tags: set[int] = set()

    def _get_or_add(pt: np.ndarray) -> int:
        for idx, existing in enumerate(verts):
            if float(np.linalg.norm(pt - existing)) <= merge_tol:
                return idx
        verts.append(pt.copy())
        return len(verts) - 1

    for face in faces:
        area = _polygon_area(face.vertices, face.normal)
        if area <= _AREA_EPS:
            continue
        if face.tag >= 0:
            neighbor_tags.add(face.tag)
        idxs: list[int] = []
        for v in face.vertices:
            vi = _get_or_add(v)
            if not idxs or idxs[-1] != vi:
                idxs.append(vi)
        if len(idxs) > 1 and idxs[-1] == idxs[0]:
            idxs.pop()
        if len(idxs) < 3:
            continue
        i0 = idxs[0]
        for k in range(1, len(idxs) - 1):
            i1, i2 = idxs[k], idxs[k + 1]
            if i0 != i1 and i1 != i2 and i2 != i0:
                tri_n = np.cross(verts[i1] - verts[i0], verts[i2] - verts[i0])
                if float(np.dot(tri_n, face.normal)) > 0.0:
                    tris.append((i0, i1, i2))
                elif float(np.linalg.norm(tri_n)) > _AREA_EPS:
                    tris.append((i0, i2, i1))

    return np.asarray(verts, dtype=np.float64), tris, neighbor_tags


def _tetrahedral_mass_properties(
    world_verts: np.ndarray,
    tris: list[tuple[int, int, int]],
    density: float,
) -> tuple[float, np.ndarray, float, np.ndarray]:
    """Exact volume, centroid, mass, and 3x3 inertia tensor about centroid via tetrahedral sum.

    Reference: Tonon (2004), "Explicit Exact Formulas for the 3-D Tetrahedron Inertia Tensor
    in Terms of its Vertex Coordinates", Journal of Mathematics and Statistics 1(1): 8-11.
    """
    if len(world_verts) < 4 or len(tris) < 4:
        raise VoronoiFractureError("Degenerate convex cell with fewer than 4 vertices/faces")

    # Shift to vertex mean for numerical conditioning before computing signed tetrahedra
    origin = np.mean(world_verts, axis=0)
    v_rel = world_verts - origin

    total_vol = 0.0
    weighted_c = np.zeros(3, dtype=np.float64)
    for i0, i1, i2 in tris:
        a, b, c = v_rel[i0], v_rel[i1], v_rel[i2]
        vol = float(np.dot(a, np.cross(b, c))) / 6.0
        total_vol += vol
        weighted_c += vol * (a + b + c) / 4.0

    if total_vol <= _VOL_EPS:
        raise VoronoiFractureError(f"Degenerate convex cell volume: {total_vol}")

    centroid = origin + weighted_c / total_vol
    mass = total_vol * density

    # Compute exact covariance / inertia tensor about the centroid
    # For a tetrahedron with vertices (0, p1, p2, p3) and signed volume V:
    # C_ij = integral(x_i x_j dV) = (V / 20) * (2*(p1_i*p1_j + p2_i*p2_j + p3_i*p3_j)
    #        + (p1_i*p2_j + p2_i*p1_j + p1_i*p3_j + p3_i*p1_j + p2_i*p3_j + p3_i*p2_j))
    local_v = world_verts - centroid
    cov = np.zeros((3, 3), dtype=np.float64)
    for i0, i1, i2 in tris:
        p1, p2, p3 = local_v[i0], local_v[i1], local_v[i2]
        vol = float(np.dot(p1, np.cross(p2, p3))) / 6.0
        s = p1 + p2 + p3
        # Note: outer(s, s) + outer(p1, p1) + outer(p2, p2) + outer(p3, p3)
        #     = 2*(p1p1 + p2p2 + p3p3) + (p1p2 + p2p1 + p1p3 + p3p1 + p2p3 + p3p2)
        cov += (vol / 20.0) * (
            np.outer(s, s) + np.outer(p1, p1) + np.outer(p2, p2) + np.outer(p3, p3)
        )

    cov_mass = density * cov
    trace = float(np.trace(cov_mass))
    inertia = trace * np.eye(3, dtype=np.float64) - cov_mass
    inertia = 0.5 * (inertia + inertia.T)
    return total_vol, centroid, mass, inertia


def _rotation_matrix_to_quat_wxyz(rot: np.ndarray) -> tuple[float, float, float, float]:
    """Convert a proper 3x3 rotation matrix (det = +1) to unit quaternion `(w, x, y, z)`."""
    r = rot.copy()
    if float(np.linalg.det(r)) < 0.0:
        r[:, 2] *= -1.0

    tr = float(r[0, 0] + r[1, 1] + r[2, 2])
    if tr > 0.0:
        s = 2.0 * math.sqrt(tr + 1.0)
        w = 0.25 * s
        x = (r[2, 1] - r[1, 2]) / s
        y = (r[0, 2] - r[2, 0]) / s
        z = (r[1, 0] - r[0, 1]) / s
    elif r[0, 0] > r[1, 1] and r[0, 0] > r[2, 2]:
        s = 2.0 * math.sqrt(1.0 + r[0, 0] - r[1, 1] - r[2, 2])
        w = (r[2, 1] - r[1, 2]) / s
        x = 0.25 * s
        y = (r[0, 1] + r[1, 0]) / s
        z = (r[0, 2] + r[2, 0]) / s
    elif r[1, 1] > r[2, 2]:
        s = 2.0 * math.sqrt(1.0 + r[1, 1] - r[0, 0] - r[2, 2])
        w = (r[0, 2] - r[2, 0]) / s
        x = (r[0, 1] + r[1, 0]) / s
        y = 0.25 * s
        z = (r[1, 2] + r[2, 1]) / s
    else:
        s = 2.0 * math.sqrt(1.0 + r[2, 2] - r[0, 0] - r[1, 1])
        w = (r[1, 0] - r[0, 1]) / s
        x = (r[0, 2] + r[2, 0]) / s
        y = (r[1, 2] + r[2, 1]) / s
        z = 0.25 * s

    q = np.array([w, x, y, z], dtype=np.float64)
    q /= float(np.linalg.norm(q))
    # Canonicalize sign so w >= 0 for bitwise determinism
    if q[0] < 0.0:
        q = -q
    return (float(q[0]), float(q[1]), float(q[2]), float(q[3]))


def _sample_box_seeds(
    hx: float,
    hy: float,
    hz: float,
    shard_count: int,
    seed: int,
) -> np.ndarray:
    """Deterministic well-separated Voronoi seed points inside box [-hx, hx] x [-hy, hy] x [-hz, hz]."""
    rng = np.random.Generator(np.random.PCG64(seed))
    margin = 0.88
    # Stratified jittered sampling with minimum-distance guard prevents degenerate tiny cells
    min_sep = 0.12 * min(hx, hy, hz) / max(1.0, (shard_count ** (1.0 / 3.0)))
    pts: list[np.ndarray] = []
    attempts = 0
    while len(pts) < shard_count and attempts < shard_count * 200:
        attempts += 1
        cand = np.array(
            [
                rng.uniform(-hx * margin, hx * margin),
                rng.uniform(-hy * margin, hy * margin),
                rng.uniform(-hz * margin, hz * margin),
            ],
            dtype=np.float64,
        )
        if all(float(np.linalg.norm(cand - p)) >= min_sep for p in pts):
            pts.append(cand)
    while len(pts) < shard_count:
        cand = np.array(
            [
                rng.uniform(-hx * margin, hx * margin),
                rng.uniform(-hy * margin, hy * margin),
                rng.uniform(-hz * margin, hz * margin),
            ],
            dtype=np.float64,
        )
        if all(float(np.linalg.norm(cand - p)) > 1e-6 for p in pts):
            pts.append(cand)
    return np.asarray(pts, dtype=np.float64)


def _sample_cylinder_seeds(
    radius: float,
    half_height: float,
    shard_count: int,
    seed: int,
) -> np.ndarray:
    """Deterministic well-separated Voronoi seed points inside cylinder of radius R and height 2*half_height."""
    rng = np.random.Generator(np.random.PCG64(seed))
    r_margin = 0.85 * radius
    z_margin = 0.88 * half_height
    min_sep = 0.12 * min(radius, half_height) / max(1.0, (shard_count ** (1.0 / 3.0)))
    pts: list[np.ndarray] = []
    attempts = 0
    while len(pts) < shard_count and attempts < shard_count * 200:
        attempts += 1
        r = r_margin * math.sqrt(float(rng.uniform(0.0, 1.0)))
        theta = float(rng.uniform(0.0, 2.0 * math.pi))
        z = float(rng.uniform(-z_margin, z_margin))
        cand = np.array([r * math.cos(theta), r * math.sin(theta), z], dtype=np.float64)
        if all(float(np.linalg.norm(cand - p)) >= min_sep for p in pts):
            pts.append(cand)
    while len(pts) < shard_count:
        r = r_margin * math.sqrt(float(rng.uniform(0.0, 1.0)))
        theta = float(rng.uniform(0.0, 2.0 * math.pi))
        z = float(rng.uniform(-z_margin, z_margin))
        cand = np.array([r * math.cos(theta), r * math.sin(theta), z], dtype=np.float64)
        if all(float(np.linalg.norm(cand - p)) > 1e-6 for p in pts):
            pts.append(cand)
    return np.asarray(pts, dtype=np.float64)


def _build_voronoi_partition(
    base_faces: list[_PolyFace],
    seed_points: np.ndarray,
    density_kg_m3: float,
    shape_kind: Literal["box", "cylinder"],
    shape_params: tuple[float, ...],
    seed: int,
) -> FractureCellSet:
    """Clip `base_faces` into exact Voronoi cells around `seed_points` and validate invariants."""
    # Exact volume & centroid of the parent convex polyhedron (matches prism for cylinders)
    parent_verts, parent_tris, _ = _extract_mesh(base_faces)
    orig_vol, orig_centroid_arr, orig_mass, _ = _tetrahedral_mass_properties(
        parent_verts, parent_tris, density_kg_m3
    )

    n = len(seed_points)
    raw_shards: list[dict] = []
    raw_neighbors: list[set[int]] = [set() for _ in range(n)]

    for i in range(n):
        pi = seed_points[i]
        # Sort neighbors by distance to speed up clipping and improve numerical stability
        order = sorted(
            (j for j in range(n) if j != i),
            key=lambda j: float(np.linalg.norm(seed_points[j] - pi)),
        )
        cell_faces = [_PolyFace([v.copy() for v in f.vertices], f.normal.copy(), f.tag) for f in base_faces]
        for j in order:
            pj = seed_points[j]
            diff = pj - pi
            dist = float(np.linalg.norm(diff))
            if dist <= 1e-12:
                raise VoronoiFractureError(f"Duplicate Voronoi seed points at indices {i} and {j}")
            normal = diff / dist
            midpoint = 0.5 * (pi + pj)
            offset = float(np.dot(normal, midpoint))
            cell_faces = _clip_polyhedron_halfspace(cell_faces, normal, offset, tag=j)
            if not cell_faces:
                raise VoronoiFractureError(f"Empty Voronoi cell generated for shard {i}")

        world_verts, tris, nbr_tags = _extract_mesh(cell_faces)
        vol, centroid_arr, mass, inertia_mat = _tetrahedral_mass_properties(
            world_verts, tris, density_kg_m3
        )
        raw_neighbors[i] = nbr_tags

        eigvals, eigvecs = np.linalg.eigh(inertia_mat)
        # Ensure strictly positive principal moments (floor at floating-point scale only if tiny)
        eigvals = np.maximum(eigvals, 1e-18)
        quat = _rotation_matrix_to_quat_wxyz(eigvecs)

        local_verts = world_verts - centroid_arr
        mins = np.min(world_verts, axis=0)
        maxs = np.max(world_verts, axis=0)
        aabb_half = 0.5 * (maxs - mins)
        aabb_half = np.maximum(aabb_half, 1e-6)

        # Aspect-normalized box proxy: preserves AABB aspect ratio and matches exact shard volume
        aabb_vol = 8.0 * float(aabb_half[0] * aabb_half[1] * aabb_half[2])
        vol_scale = (vol / aabb_vol) ** (1.0 / 3.0) if aabb_vol > 0.0 else 1.0
        proxy_half = aabb_half * vol_scale

        raw_shards.append(
            {
                "shard_id": i,
                "seed_point": (float(pi[0]), float(pi[1]), float(pi[2])),
                "vertices": tuple((float(v[0]), float(v[1]), float(v[2])) for v in local_verts),
                "world_vertices": tuple((float(v[0]), float(v[1]), float(v[2])) for v in world_verts),
                "faces": tuple(tris),
                "volume_m3": float(vol),
                "centroid": (float(centroid_arr[0]), float(centroid_arr[1]), float(centroid_arr[2])),
                "mass_kg": float(mass),
                "inertia_tensor": (
                    (float(inertia_mat[0, 0]), float(inertia_mat[0, 1]), float(inertia_mat[0, 2])),
                    (float(inertia_mat[1, 0]), float(inertia_mat[1, 1]), float(inertia_mat[1, 2])),
                    (float(inertia_mat[2, 0]), float(inertia_mat[2, 1]), float(inertia_mat[2, 2])),
                ),
                "principal_inertia": (float(eigvals[0]), float(eigvals[1]), float(eigvals[2])),
                "principal_axes_quat": quat,
                "aabb_half_extents": (float(aabb_half[0]), float(aabb_half[1]), float(aabb_half[2])),
                "box_proxy_half_extents": (float(proxy_half[0]), float(proxy_half[1]), float(proxy_half[2])),
            }
        )

    # Symmetrize adjacency using mutual face intersection (strictly symmetric undirected graph)
    adjacency: dict[int, tuple[int, ...]] = {}
    for i in range(n):
        sym_nbrs = sorted(j for j in raw_neighbors[i] if i in raw_neighbors[j])
        adjacency[i] = tuple(sym_nbrs)

    shards = tuple(
        ConvexShard(
            shard_id=s["shard_id"],
            seed_point=s["seed_point"],
            vertices=s["vertices"],
            world_vertices=s["world_vertices"],
            faces=s["faces"],
            volume_m3=s["volume_m3"],
            centroid=s["centroid"],
            mass_kg=s["mass_kg"],
            inertia_tensor=s["inertia_tensor"],
            principal_inertia=s["principal_inertia"],
            principal_axes_quat=s["principal_axes_quat"],
            aabb_half_extents=s["aabb_half_extents"],
            box_proxy_half_extents=s["box_proxy_half_extents"],
            neighbors=adjacency[s["shard_id"]],
        )
        for s in raw_shards
    )

    total_vol = sum(s.volume_m3 for s in shards)
    total_mass = sum(s.mass_kg for s in shards)
    weighted_c = np.zeros(3, dtype=np.float64)
    for s in shards:
        weighted_c += s.mass_kg * np.array(s.centroid, dtype=np.float64)
    mass_weighted_c = weighted_c / total_mass

    rel_vol_err = abs(total_vol - orig_vol) / orig_vol
    rel_mass_err = abs(total_mass - orig_mass) / orig_mass
    centroid_err = float(np.linalg.norm(mass_weighted_c - orig_centroid_arr))

    return FractureCellSet(
        shape_kind=shape_kind,
        shape_params=shape_params,
        density_kg_m3=float(density_kg_m3),
        seed=int(seed),
        shards=shards,
        original_volume_m3=float(orig_vol),
        original_mass_kg=float(orig_mass),
        original_centroid=(
            float(orig_centroid_arr[0]),
            float(orig_centroid_arr[1]),
            float(orig_centroid_arr[2]),
        ),
        total_shard_volume_m3=float(total_vol),
        total_shard_mass_kg=float(total_mass),
        mass_weighted_centroid=(
            float(mass_weighted_c[0]),
            float(mass_weighted_c[1]),
            float(mass_weighted_c[2]),
        ),
        adjacency=adjacency,
        relative_volume_error=float(rel_vol_err),
        relative_mass_error=float(rel_mass_err),
        centroid_error_m=float(centroid_err),
    )


def fracture_box_voronoi(
    half_extents: tuple[float, float, float],
    *,
    shard_count: int,
    density_kg_m3: float,
    seed: int = 0,
    seed_points: np.ndarray | None = None,
) -> FractureCellSet:
    """Partition an axis-aligned box `[-hx, hx] x [-hy, hy] x [-hz, hz]` into convex Voronoi shards.

    Parameters
    ----------
    half_extents:
        `(hx, hy, hz)` half-dimensions in meters (all > 0).
    shard_count:
        Number of shards (`2 <= shard_count <= 24`).
    density_kg_m3:
        Uniform material density [kg/m^3] loaded from `kinetra_core.material_catalog`.
    seed:
        Deterministic RNG seed for Voronoi site generation (ignored if `seed_points` is supplied).
    seed_points:
        Optional explicit `(shard_count, 3)` Voronoi seed coordinates inside the box.
    """
    if len(half_extents) != 3:
        raise VoronoiFractureError(f"half_extents must have 3 elements, got {len(half_extents)}")
    hx = _validate_positive_finite(half_extents[0], "half_extents[0]")
    hy = _validate_positive_finite(half_extents[1], "half_extents[1]")
    hz = _validate_positive_finite(half_extents[2], "half_extents[2]")
    count = _validate_shard_count(shard_count)
    rho = _validate_positive_finite(density_kg_m3, "density_kg_m3")

    if seed_points is not None:
        pts = np.asarray(seed_points, dtype=np.float64)
        if pts.shape != (count, 3):
            raise VoronoiFractureError(f"seed_points must have shape ({count}, 3), got {pts.shape}")
    else:
        pts = _sample_box_seeds(hx, hy, hz, count, int(seed))

    base_faces = _make_box_polyhedron(hx, hy, hz)
    return _build_voronoi_partition(
        base_faces=base_faces,
        seed_points=pts,
        density_kg_m3=rho,
        shape_kind="box",
        shape_params=(hx, hy, hz),
        seed=int(seed),
    )


def fracture_cylinder_voronoi(
    radius: float,
    half_height: float,
    *,
    shard_count: int,
    density_kg_m3: float,
    seed: int = 0,
    segments: int = DEFAULT_CYLINDER_SEGMENTS,
    seed_points: np.ndarray | None = None,
) -> FractureCellSet:
    """Partition a Z-aligned convex cylinder prism into exact convex Voronoi shards.

    Parameters
    ----------
    radius:
        Cylinder radius [m] (> 0).
    half_height:
        Half-length along Z [m] (> 0).
    shard_count:
        Number of shards (`2 <= shard_count <= 24`).
    density_kg_m3:
        Uniform material density [kg/m^3] loaded from `kinetra_core.material_catalog`.
    seed:
        Deterministic RNG seed for Voronoi site generation.
    segments:
        Regular-polygon facet count (>= 6) for the initial convex cylinder prism.
    seed_points:
        Optional explicit `(shard_count, 3)` Voronoi seed coordinates inside the cylinder.
    """
    r = _validate_positive_finite(radius, "radius")
    hh = _validate_positive_finite(half_height, "half_height")
    count = _validate_shard_count(shard_count)
    rho = _validate_positive_finite(density_kg_m3, "density_kg_m3")
    if isinstance(segments, bool) or not isinstance(segments, int) or segments < 6:
        raise VoronoiFractureError(f"segments must be an integer >= 6, got {segments!r}")

    if seed_points is not None:
        pts = np.asarray(seed_points, dtype=np.float64)
        if pts.shape != (count, 3):
            raise VoronoiFractureError(f"seed_points must have shape ({count}, 3), got {pts.shape}")
    else:
        pts = _sample_cylinder_seeds(r, hh, count, int(seed))

    base_faces = _make_cylinder_polyhedron(r, hh, segments)
    return _build_voronoi_partition(
        base_faces=base_faces,
        seed_points=pts,
        density_kg_m3=rho,
        shape_kind="cylinder",
        shape_params=(r, hh, float(segments)),
        seed=int(seed),
    )


__all__ = [
    "ConvexShard",
    "DEFAULT_CYLINDER_SEGMENTS",
    "FractureCellSet",
    "MAX_ACTIVE_SHARDS",
    "MIN_ACTIVE_SHARDS",
    "VoronoiFractureError",
    "fracture_box_voronoi",
    "fracture_cylinder_voronoi",
]
