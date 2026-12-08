"""Hydrostatic buoyancy: submerged volume, center of buoyancy (CoB), and Archimedes force/torque (FL-03a).

    water = WaterColumn.from_water_body(wb)
    sub = submerged_geom(water, geom, world_pos, world_rot)
    wrench = buoyancy_wrench(water, geoms, gravity=load_body(planet).gravity.value, body_com=body_com)

    buoyancy = compile_buoyancy(tree, waters=...)          # Buoyancy: per-body proxy geoms + water columns + g
    runtime = BuoyancyRuntime(model, buoyancy)             # per run, against the model of to_mjcf(tree, ...)
    runtime.step(data)                                     # mj_step1 -> xfrc_applied += buoyancy -> mj_step2 -> restore

**Water region geometry (FL-02b / FL-03a).** A water body is a horizontal `length` x `width` rectangle centred at
`(x, y)` and rotated by `yaw` [rad] about +Z, extruded vertically from `bed_elevation = surface_elevation - depth`
up to the flat physical water surface `surface_elevation`. Outside the lateral walls, below the bed, and above the
free surface is not water.

**Submerged volume and center of buoyancy (CoB).** For each collision proxy geom (`box`, `sphere`, `cylinder`,
`capsule`, or general convex polyhedron) we compute the intersection with the water column in the water column's
local frame, where the column is the axis-aligned box `[-length/2, +length/2] x [-width/2, +width/2] x
[bed_elevation, surface_elevation]`, then transform the centroid back to the world frame:

- **Box and general convex polyhedron:** exact axis-aligned fast path when box axes align with the water column,
  otherwise exact Sutherland-Hodgman half-space clipping against the 6 planes of the water column followed by
  exact signed-tetrahedron volume and centroid integration.
- **Sphere:** exact analytic spherical-cap / spherical-zone formulas when the sphere only crosses the free surface
  and/or bed; when also intersecting lateral walls, exact 2D disk-rectangle intersection integrated via angular
  latitude `theta = asin((z - cz) / r)` Gauss-Legendre quadrature (eliminating pole square-root singularities,
  accurate to machine precision ~1e-15).
- **Cylinder:** exact analytic clipping for vertical cylinders; for tilted / horizontal cylinders, piecewise-smooth
  Gauss-Legendre axial slicing with exact 2D disk-halfplane intersection (Green's theorem) per slice.
- **Capsule:** disjoint union of central cylinder plus two hemispherical end caps, each integrated against the
  6 half-spaces of the water column.
- **Composite rigid body:** sums the submerged volumes `V = sum(V_i)` and volume-weighted centroids
  `CoB = sum(V_i * c_i) / V` over the body's proxy geoms.

**Archimedes force and torque.** For each water column `w` with liquid density `rho_w` [kg/m^3] and planet gravity
magnitude `g` [m/s^2] (read from `kinetra_core.load_liquid` and `kinetra_core.load_body`, never hardcoded):

    F_b = (0, 0, rho_w * g * V_sub)                      [N]   (world frame, +Z up)
    tau_b = (CoB - body_com) x F_b                       [N*m] (world frame, about body COM `xipos`)

**Force delivery and trajectory-hash contract (FL-01 recommendation, `docs/research/fluids/mujoco-water.md` 7.2).**
MuJoCo's built-in medium (`opt.density`, `opt.viscosity`) stays off. Buoyancy is applied per body via
`data.xfrc_applied` between `mj_step1` and `mj_step2` (`mj_step1` -> `BuoyancyRuntime.apply` -> `mj_step2` ->
`BuoyancyRuntime.restore`), using the current step's poses (`data.xpos`, `data.xmat`, `data.xipos`) and preserving
any other forces in `xfrc_applied` (thrust, drag). When combined with `DragRuntime` in `PreviewRun`, the fixed
step order is:
    `mj_step1` -> `drag.apply` -> `buoyancy.apply` -> `mj_step2` -> `buoyancy.restore` -> `drag.restore`.
Because `mjcb_passive` is process-global and can cross-talk across parallel Monte Carlo models, it is never used.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

from kinetra_core import load_body, load_liquid

from ..compiler.bodytree import BodyGeom, BodyTree, Vec, rot

BUOYANCY_LABEL = "근사: 부력(프록시의 잠긴 부피)"
"""The model label shown in the assumption table and `RunStarted.model_labels` whenever a world has water bodies."""

# 8 corners of unit cube [-1, 1]^3: index = 4*ix + 2*iy + iz (0 -> -1, 1 -> +1)
_BOX_SIGNS = np.array(
    [[sx, sy, sz] for sx in (-1.0, 1.0) for sy in (-1.0, 1.0) for sz in (-1.0, 1.0)],
    dtype=np.float64,
)
# Outward-oriented cyclic quad faces of the unit cube
_BOX_FACES: tuple[tuple[int, int, int, int], ...] = (
    (0, 2, 3, 1),  # -x
    (4, 5, 7, 6),  # +x
    (0, 1, 5, 4),  # -y
    (2, 6, 7, 3),  # +y
    (0, 4, 6, 2),  # -z
    (1, 3, 7, 5),  # +z
)

# Precomputed Gauss-Legendre nodes & weights on [-1, 1] for smooth curved intersections
_GL_NODES_64, _GL_WEIGHTS_64 = np.polynomial.legendre.leggauss(64)
_GL_NODES_32, _GL_WEIGHTS_32 = np.polynomial.legendre.leggauss(32)

_VOLUME_EPS = 1e-15


# ---------------------------------------------------------------------------
# Data structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class WaterColumn:
    """Horizontal rectangular water region extruded vertically between `bed_elevation` and `surface_elevation`.

    Frame: world +Z is up. The footprint is a `length` (local X) x `width` (local Y) rectangle centred at `(x, y)`
    and rotated by `yaw` [rad] counter-clockwise about +Z. Vertical water extent is
    `[bed_elevation, surface_elevation]` where `bed_elevation = surface_elevation - depth` (`depth > 0`).
    `density` [kg/m^3] is resolved from `kinetra_core.load_liquid` (or a user-declared liquid's density).
    """

    id: str
    liquid_id: str
    density: float
    x: float
    y: float
    yaw: float
    length: float
    width: float
    surface_elevation: float
    depth: float

    def __post_init__(self) -> None:
        if not (math.isfinite(self.density) and self.density > 0.0):
            raise ValueError(f"water column {self.id!r}: density must be finite and > 0, got {self.density}")
        if not (math.isfinite(self.length) and self.length > 0.0):
            raise ValueError(f"water column {self.id!r}: length must be finite and > 0, got {self.length}")
        if not (math.isfinite(self.width) and self.width > 0.0):
            raise ValueError(f"water column {self.id!r}: width must be finite and > 0, got {self.width}")
        if not (math.isfinite(self.depth) and self.depth > 0.0):
            raise ValueError(f"water column {self.id!r}: depth must be finite and > 0, got {self.depth}")
        if not (
            math.isfinite(self.x)
            and math.isfinite(self.y)
            and math.isfinite(self.yaw)
            and math.isfinite(self.surface_elevation)
        ):
            raise ValueError(f"water column {self.id!r}: pose and surface_elevation must be finite")

    @classmethod
    def from_water_body(
        cls,
        water_body: Any,
        *,
        density: float | None = None,
        liquids_directory: Path | None = None,
    ) -> WaterColumn:
        """Build a `WaterColumn` from a `kinetra_core.world.WaterBody` (FL-02b) or duck-typed equivalent."""
        return water_column_from_water_body(water_body, density=density, liquids_directory=liquids_directory)

    @property
    def bed_elevation(self) -> float:
        """World Z [m] of the bottom of the water column (`surface_elevation - depth`)."""
        return self.surface_elevation - self.depth

    @property
    def local_lo(self) -> np.ndarray:
        """Minimum (x, y, z) corner in the water column's yaw-aligned local frame."""
        return np.array([-0.5 * self.length, -0.5 * self.width, self.bed_elevation], dtype=np.float64)

    @property
    def local_hi(self) -> np.ndarray:
        """Maximum (x, y, z) corner in the water column's yaw-aligned local frame."""
        return np.array([0.5 * self.length, 0.5 * self.width, self.surface_elevation], dtype=np.float64)

    def world_to_local_matrix(self) -> np.ndarray:
        """3x3 orthogonal matrix `R_lw` mapping world vectors into the water column's yaw-aligned local frame."""
        c = math.cos(self.yaw)
        s = math.sin(self.yaw)
        return np.array([[c, s, 0.0], [-s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)

    def local_to_world_matrix(self) -> np.ndarray:
        """3x3 orthogonal matrix `R_wl` mapping local water-column vectors into the world frame."""
        c = math.cos(self.yaw)
        s = math.sin(self.yaw)
        return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)

    def world_to_local_point(self, point: np.ndarray) -> np.ndarray:
        """Transform world point(s) `(..., 3)` into the water column's local frame (z unchanged)."""
        p = np.asarray(point, dtype=np.float64)
        shifted = p - np.array([self.x, self.y, 0.0], dtype=np.float64)
        return shifted @ self.world_to_local_matrix().T

    def local_to_world_point(self, point: np.ndarray) -> np.ndarray:
        """Transform local water-column point(s) `(..., 3)` back into the world frame."""
        p = np.asarray(point, dtype=np.float64)
        return p @ self.local_to_world_matrix().T + np.array([self.x, self.y, 0.0], dtype=np.float64)

    def contains_point(self, point: Vec) -> bool:
        """True iff `point` (world frame) lies inside or on the boundary of this water column."""
        loc = self.world_to_local_point(np.asarray(point, dtype=np.float64))
        return bool(np.all(loc >= self.local_lo) and np.all(loc <= self.local_hi))


def water_column_from_water_body(
    water_body: Any,
    *,
    density: float | None = None,
    liquids_directory: Path | None = None,
) -> WaterColumn:
    """Build a `WaterColumn` from a `kinetra_core.world.WaterBody` (FL-02b) or duck-typed equivalent.

    Reads liquid density via `kinetra_core.load_liquid(water_body.liquid_id)` unless an explicit `density`
    (e.g. a user-declared liquid from FL-02c) is provided.
    """
    liquid_id = str(water_body.liquid_id)
    rho = float(load_liquid(liquid_id, directory=liquids_directory).density.value) if density is None else float(density)
    placement = water_body.placement
    length = float(water_body.length.value if hasattr(water_body.length, "value") else water_body.length)
    width = float(water_body.width.value if hasattr(water_body.width, "value") else water_body.width)
    surface_z = float(
        water_body.surface_elevation.value
        if hasattr(water_body.surface_elevation, "value")
        else water_body.surface_elevation
    )
    depth = float(water_body.depth.value if hasattr(water_body.depth, "value") else water_body.depth)
    return WaterColumn(
        id=str(water_body.id),
        liquid_id=liquid_id,
        density=rho,
        x=float(placement.x),
        y=float(placement.y),
        yaw=float(placement.yaw),
        length=length,
        width=width,
        surface_elevation=surface_z,
        depth=depth,
    )


@dataclass(frozen=True)
class SubmergedVolume:
    """Intersection volume [m^3] and center of buoyancy (centroid) [m, world frame] of a shape with water."""

    volume: float
    center_of_buoyancy: Vec | None  # None when volume == 0.0


@dataclass(frozen=True)
class BuoyancyGeom:
    """One collision proxy geom belonging to a rigid body, in that body's local frame.

    `kind` is one of `"box"`, `"sphere"`, `"cylinder"`, `"capsule"`, `"convex"`:
    - `"box"`: `size = (hx, hy, hz)` half extents [m]
    - `"sphere"`: `size = (r,)` radius [m]
    - `"cylinder"`: `size = (r, half_length)` radius and half length along local +Z [m]
    - `"capsule"`: `size = (r, half_length)` radius and half cylinder length along local +Z [m]
    - `"convex"`: `faces` is a tuple of `(N, 3)` outward-oriented polygon vertex sequences in the geom's local frame
    """

    name: str
    kind: Literal["box", "sphere", "cylinder", "capsule", "convex"]
    size: tuple[float, ...]
    pos: Vec = (0.0, 0.0, 0.0)
    quat: tuple[float, float, float, float] = (1.0, 0.0, 0.0, 0.0)  # (w, x, y, z)
    faces: tuple[tuple[Vec, ...], ...] = ()

    @classmethod
    def from_body_geom(cls, geom: BodyGeom) -> BuoyancyGeom:
        if geom.type not in ("box", "sphere", "cylinder", "capsule"):
            raise ValueError(f"geom {geom.name!r}: unsupported buoyancy proxy type {geom.type!r}")
        return cls(
            name=geom.name,
            kind=geom.type,  # type: ignore[arg-type]
            size=tuple(float(s) for s in geom.size),
            pos=geom.pos,
            quat=geom.quat,
        )


@dataclass(frozen=True)
class BuoyancyWrench:
    """Hydrostatic buoyancy result on one rigid body in the world frame."""

    submerged_volume: float  # [m^3]
    center_of_buoyancy: Vec | None  # [m], world frame (volume-weighted across all water columns)
    force: Vec  # [N], world frame (0, 0, Fz)
    torque: Vec  # [N*m], world frame about body COM (`xipos`)


# ---------------------------------------------------------------------------
# Low-level geometric intersection kernels (all operate in water-local frame)
# ---------------------------------------------------------------------------


def _as_rot_matrix(rotation: Any) -> np.ndarray:
    arr = np.asarray(rotation, dtype=np.float64)
    if arr.shape == (9,):
        return arr.reshape(3, 3)
    if arr.shape == (3, 3):
        return arr
    raise ValueError(f"rotation must have shape (3, 3) or (9,), got {arr.shape}")


def _water_planes(lo: np.ndarray, hi: np.ndarray) -> tuple[tuple[np.ndarray, float], ...]:
    """Six inward-keeping half-spaces `n . x <= c` defining the axis-aligned box `[lo, hi]`."""
    return (
        (np.array([1.0, 0.0, 0.0]), float(hi[0])),
        (np.array([-1.0, 0.0, 0.0]), float(-lo[0])),
        (np.array([0.0, 1.0, 0.0]), float(hi[1])),
        (np.array([0.0, -1.0, 0.0]), float(-lo[1])),
        (np.array([0.0, 0.0, 1.0]), float(hi[2])),
        (np.array([0.0, 0.0, -1.0]), float(-lo[2])),
    )


def _clip_polyhedron_halfspace(faces: list[np.ndarray], n: np.ndarray, c: float) -> list[np.ndarray]:
    """Keep the half-space `n . x <= c` of a convex polyhedron given as polygon faces `(M, 3)`, adding the cap face."""
    eps = 1e-12 * (1.0 + abs(c))
    out: list[np.ndarray] = []
    cut_pts: list[np.ndarray] = []
    capped = False

    for face in faces:
        d = face @ n - c
        if np.all(d <= eps):
            out.append(face)
            if np.all(np.abs(d) <= eps):
                capped = True
            continue
        if np.all(d >= -eps):
            continue

        poly: list[np.ndarray] = []
        m = len(face)
        for i in range(m):
            j = (i + 1) % m
            di, dj = float(d[i]), float(d[j])
            if di <= 0.0:
                poly.append(face[i])
                if abs(di) <= eps:
                    cut_pts.append(face[i])
            if (di < -eps and dj > eps) or (di > eps and dj < -eps):
                t = di / (di - dj)
                p = face[i] + (face[j] - face[i]) * t
                poly.append(p)
                cut_pts.append(p)
        if len(poly) >= 3:
            arr = np.asarray(poly, dtype=np.float64)
            out.append(arr)
            if np.all(np.abs(arr @ n - c) <= eps):
                capped = True

    if not capped and len(cut_pts) >= 3:
        raw = np.asarray(cut_pts, dtype=np.float64)
        unique_pts: list[np.ndarray] = []
        tol2 = (1e-9 * (1.0 + float(np.max(np.abs(raw))))) ** 2
        for pt in raw:
            if not any(float(np.dot(pt - u, pt - u)) <= tol2 for u in unique_pts):
                unique_pts.append(pt)
        if len(unique_pts) >= 3:
            pts = np.asarray(unique_pts, dtype=np.float64)
            ctr = pts.mean(axis=0)
            ref = np.array([1.0, 0.0, 0.0]) if abs(float(n[0])) < 0.9 else np.array([0.0, 1.0, 0.0])
            u = np.cross(n, ref)
            u /= float(np.linalg.norm(u))
            v = np.cross(n, u)
            rel = pts - ctr
            ang = np.arctan2(rel @ v, rel @ u)
            out.append(pts[np.argsort(ang)])
    return out


def _polyhedron_volume_centroid(faces: Sequence[np.ndarray]) -> tuple[float, np.ndarray | None]:
    """Volume and centroid of a convex polyhedron by fanning tetrahedra from an interior reference point."""
    if len(faces) < 4:
        return 0.0, None
    all_pts = np.vstack(faces)
    ref = all_pts.mean(axis=0)
    vol = 0.0
    moment = np.zeros(3, dtype=np.float64)
    for f in faces:
        f0 = f[0] - ref
        for k in range(1, len(f) - 1):
            a = f0
            b = f[k] - ref
            c = f[k + 1] - ref
            v = abs(float(np.dot(a, np.cross(b, c)))) / 6.0
            vol += v
            moment += v * (ref + 0.25 * (a + b + c))
    if vol <= _VOLUME_EPS:
        return 0.0, None
    return vol, moment / vol


def _clip_convex_local(
    faces_local: Sequence[np.ndarray],
    lo: np.ndarray,
    hi: np.ndarray,
) -> tuple[float, np.ndarray | None]:
    """Clip a convex polyhedron (already in water-local frame) against `[lo, hi]`."""
    all_pts = np.vstack(faces_local)
    p_lo = all_pts.min(axis=0)
    p_hi = all_pts.max(axis=0)
    if np.any(p_hi <= lo) or np.any(p_lo >= hi):
        return 0.0, None
    if np.all(p_lo >= lo) and np.all(p_hi <= hi):
        return _polyhedron_volume_centroid(faces_local)

    faces = [np.asarray(f, dtype=np.float64) for f in faces_local]
    for n, c in _water_planes(lo, hi):
        faces = _clip_polyhedron_halfspace(faces, n, c)
        if len(faces) < 4:
            return 0.0, None
    return _polyhedron_volume_centroid(faces)


# --- 2D circle / rectangle & half-space intersection (exact analytic) -----------------------------------------


def _half_circle_strip_area_moments(r: float, x_lo: float, x_hi: float, y_lim: float) -> tuple[float, float, float]:
    """Exact area and (x, y) first moments of `{ (x, y) : x^2 + y^2 <= r^2, x_lo <= x <= x_hi, 0 <= y <= y_lim }`."""
    a = max(-r, min(r, x_lo))
    b = max(-r, min(r, x_hi))
    if b <= a or y_lim <= 0.0:
        return 0.0, 0.0, 0.0
    r2 = r * r

    def _cap_int(u0: float, u1: float) -> tuple[float, float, float]:
        if u1 <= u0:
            return 0.0, 0.0, 0.0
        s0 = math.sqrt(max(0.0, r2 - u0 * u0))
        s1 = math.sqrt(max(0.0, r2 - u1 * u1))
        area = 0.5 * (
            (u1 * s1 + r2 * math.asin(max(-1.0, min(1.0, u1 / r))))
            - (u0 * s0 + r2 * math.asin(max(-1.0, min(1.0, u0 / r))))
        )
        mx = (s0 * s0 * s0 - s1 * s1 * s1) / 3.0
        my = 0.5 * (r2 * (u1 - u0) - (u1 * u1 * u1 - u0 * u0 * u0) / 3.0)
        return area, mx, my

    def _flat_int(u0: float, u1: float) -> tuple[float, float, float]:
        if u1 <= u0:
            return 0.0, 0.0, 0.0
        dx = u1 - u0
        area = y_lim * dx
        mx = 0.5 * y_lim * (u1 * u1 - u0 * u0)
        my = 0.5 * y_lim * y_lim * dx
        return area, mx, my

    if y_lim >= r:
        return _cap_int(a, b)

    x_cut = math.sqrt(max(0.0, r2 - y_lim * y_lim))
    a1, mx1, my1 = _cap_int(a, min(b, -x_cut))
    a2, mx2, my2 = _flat_int(max(a, -x_cut), min(b, x_cut))
    a3, mx3, my3 = _cap_int(max(a, x_cut), b)
    return a1 + a2 + a3, mx1 + mx2 + mx3, my1 + my2 + my3


def _disk_rect_area_moments(
    cx: float,
    cy: float,
    r: float,
    x0: float,
    x1: float,
    y0: float,
    y1: float,
) -> tuple[float, float, float]:
    """Exact area and world-frame (x, y) first moments of disk `|(x-cx, y-cy)| <= r` intersected with `[x0, x1] x [y0, y1]`."""
    if r <= 0.0 or x1 <= x0 or y1 <= y0:
        return 0.0, 0.0, 0.0
    lx0, lx1 = x0 - cx, x1 - cx
    ly0, ly1 = y0 - cy, y1 - cy
    if lx1 <= -r or lx0 >= r or ly1 <= -r or ly0 >= r:
        return 0.0, 0.0, 0.0
    if lx0 <= -r and lx1 >= r and ly0 <= -r and ly1 >= r:
        area = math.pi * r * r
        return area, area * cx, area * cy

    area = 0.0
    mx = 0.0
    my = 0.0
    if ly1 > 0.0:
        a_hi, mx_hi, my_hi = _half_circle_strip_area_moments(r, lx0, lx1, ly1)
        if ly0 > 0.0:
            a_lo, mx_lo, my_lo = _half_circle_strip_area_moments(r, lx0, lx1, ly0)
            a_hi -= a_lo
            mx_hi -= mx_lo
            my_hi -= my_lo
        area += a_hi
        mx += mx_hi
        my += my_hi

    if ly0 < 0.0:
        a_hi, mx_hi, my_hi = _half_circle_strip_area_moments(r, lx0, lx1, -ly0)
        if ly1 < 0.0:
            a_lo, mx_lo, my_lo = _half_circle_strip_area_moments(r, lx0, lx1, -ly1)
            a_hi -= a_lo
            mx_hi -= mx_lo
            my_hi -= my_lo
        area += a_hi
        mx += mx_hi
        my -= my_hi

    if area <= _VOLUME_EPS:
        return 0.0, 0.0, 0.0
    return area, mx + area * cx, my + area * cy


def _triangle_disk_sector_contribution(
    p0: tuple[float, float],
    p1: tuple[float, float],
    r: float,
) -> tuple[float, float, float]:
    """Signed area and (x, y) first moments of `(O, p0, p1) ∩ disk(O, r)`.

    Summing over all CCW edges `(p_i, p_{i+1})` of any simple polygon gives the exact area and first moments
    of `polygon ∩ disk(O, r)` to double precision.
    """
    x0, y0 = p0
    x1, y1 = p1
    cross_01 = x0 * y1 - y0 * x1
    if abs(cross_01) <= 1e-18 * r * r:
        return 0.0, 0.0, 0.0

    def _tri_moments(ax: float, ay: float, bx: float, by: float) -> tuple[float, float, float]:
        a = 0.5 * (ax * by - ay * bx)
        return a, a * (ax + bx) / 3.0, a * (ay + by) / 3.0

    def _arc_moments(ax: float, ay: float, bx: float, by: float) -> tuple[float, float, float]:
        t0 = math.atan2(ay, ax)
        t1 = math.atan2(by, bx)
        dt = t1 - t0
        if dt > math.pi:
            dt -= 2.0 * math.pi
        elif dt < -math.pi:
            dt += 2.0 * math.pi
        area = 0.5 * r * r * dt
        r3_3 = (r * r * r) / 3.0
        mx = r3_3 * (math.sin(t0 + dt) - math.sin(t0))
        my = r3_3 * (math.cos(t0) - math.cos(t0 + dt))
        return area, mx, my

    dx = x1 - x0
    dy = y1 - y0
    a_q = dx * dx + dy * dy
    if a_q <= 1e-24 * r * r:
        return 0.0, 0.0, 0.0
    b_q = 2.0 * (x0 * dx + y0 * dy)
    c_q = x0 * x0 + y0 * y0 - r * r
    disc = b_q * b_q - 4.0 * a_q * c_q

    ts = [0.0]
    if disc > 0.0:
        sq = math.sqrt(disc)
        t_a = (-b_q - sq) / (2.0 * a_q)
        t_b = (-b_q + sq) / (2.0 * a_q)
        if 0.0 < t_a < 1.0:
            ts.append(t_a)
        if 0.0 < t_b < 1.0 and t_b > t_a + 1e-14:
            ts.append(t_b)
    ts.append(1.0)

    total_a = 0.0
    total_mx = 0.0
    total_my = 0.0
    for k in range(len(ts) - 1):
        ta, tb = ts[k], ts[k + 1]
        tm = 0.5 * (ta + tb)
        ax, ay = x0 + ta * dx, y0 + ta * dy
        bx, by = x0 + tb * dx, y0 + tb * dy
        mx_p, my_p = x0 + tm * dx, y0 + tm * dy
        if mx_p * mx_p + my_p * my_p <= r * r:
            da, dmx, dmy = _tri_moments(ax, ay, bx, by)
        else:
            da, dmx, dmy = _arc_moments(ax, ay, bx, by)
        total_a += da
        total_mx += dmx
        total_my += dmy
    return total_a, total_mx, total_my


def _convex_polygon_disk_area_moments(
    poly: Sequence[tuple[float, float]],
    r: float,
) -> tuple[float, float, float]:
    """Exact area and (x, y) first moments of a CCW convex polygon intersected with disk `x^2 + y^2 <= r^2`."""
    n = len(poly)
    if n < 3:
        return 0.0, 0.0, 0.0
    total_a = 0.0
    total_mx = 0.0
    total_my = 0.0
    for i in range(n):
        da, dmx, dmy = _triangle_disk_sector_contribution(poly[i], poly[(i + 1) % n], r)
        total_a += da
        total_mx += dmx
        total_my += dmy
    if total_a <= _VOLUME_EPS:
        return 0.0, 0.0, 0.0
    return total_a, total_mx, total_my


def _disk_clip_halfplanes_area_moments(
    r: float,
    halfplanes: Sequence[tuple[float, float, float]],
) -> tuple[float, float, float]:
    """Exact area and (u, v) first moments of disk `u^2 + v^2 <= r^2` clipped by 2D half-planes `a*u + b*v <= c`."""
    if r <= 0.0:
        return 0.0, 0.0, 0.0

    norm_hp: list[tuple[float, float, float]] = []
    for a, b, c in halfplanes:
        h = math.hypot(a, b)
        if h <= 1e-15:
            if c < -1e-15:
                return 0.0, 0.0, 0.0
            continue
        an, bn, cn = a / h, b / h, c / h
        if cn <= -r + 1e-14:
            return 0.0, 0.0, 0.0
        if cn < r - 1e-14:
            norm_hp.append((an, bn, cn))

    if not norm_hp:
        return math.pi * r * r, 0.0, 0.0

    box = 2.0 * r
    poly: list[tuple[float, float]] = [(-box, -box), (box, -box), (box, box), (-box, box)]
    eps = 1e-13 * r
    for a, b, c in norm_hp:
        new_poly: list[tuple[float, float]] = []
        n_v = len(poly)
        if n_v < 3:
            return 0.0, 0.0, 0.0
        for i in range(n_v):
            x0, y0 = poly[i]
            x1, y1 = poly[(i + 1) % n_v]
            d0 = a * x0 + b * y0 - c
            d1 = a * x1 + b * y1 - c
            if d0 <= eps:
                new_poly.append((x0, y0))
            if (d0 < -eps and d1 > eps) or (d0 > eps and d1 < -eps):
                t = d0 / (d0 - d1)
                new_poly.append((x0 + t * (x1 - x0), y0 + t * (y1 - y0)))
        poly = new_poly
        if len(poly) < 3:
            return 0.0, 0.0, 0.0

    return _convex_polygon_disk_area_moments(poly, r)


# --- Public submerged-volume functions for each primitive & composite -----------------------------------------


def submerged_convex_polyhedron(
    water: WaterColumn,
    faces_local: Sequence[Sequence[Vec]],
    center: Vec,
    rotation: Any,
) -> SubmergedVolume:
    """Exact submerged volume and world-frame CoB of a convex polyhedron in `water`.

    `faces_local` gives each polygon face as a sequence of vertices in the polyhedron's local frame, transformed to
    world coordinates via `p_world = center + R @ p_local`.
    """
    r_mat = _as_rot_matrix(rotation)
    ctr = np.asarray(center, dtype=np.float64)
    r_lw = water.world_to_local_matrix()
    t_lw = water.world_to_local_point(ctr)
    r_eff = r_lw @ r_mat

    faces_in_water = [np.asarray(f, dtype=np.float64) @ r_eff.T + t_lw for f in faces_local]
    vol, cen_loc = _clip_convex_local(faces_in_water, water.local_lo, water.local_hi)
    if cen_loc is None:
        return SubmergedVolume(0.0, None)
    cen_w = water.local_to_world_point(cen_loc)
    return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))


def submerged_box(
    water: WaterColumn,
    center: Vec,
    rotation: Any,
    half_extents: Vec,
) -> SubmergedVolume:
    """Exact submerged volume and world-frame CoB of an oriented box (`half_extents = (hx, hy, hz)`) in `water`."""
    hx, hy, hz = float(half_extents[0]), float(half_extents[1]), float(half_extents[2])
    if hx <= 0.0 or hy <= 0.0 or hz <= 0.0:
        raise ValueError(f"box half_extents must be > 0, got {half_extents}")
    r_mat = _as_rot_matrix(rotation)
    ctr = np.asarray(center, dtype=np.float64)
    half = np.array([hx, hy, hz], dtype=np.float64)

    r_lw = water.world_to_local_matrix()
    ctr_loc = water.world_to_local_point(ctr)
    r_eff = r_lw @ r_mat

    w_lo = water.local_lo
    w_hi = water.local_hi

    # Fast exact O(1) path when the box is axis-aligned with the water column (signed permutation matrix).
    abs_r = np.abs(r_eff)
    if float(np.max(np.abs(abs_r * (1.0 - abs_r)))) <= 1e-12:
        eff_half = abs_r @ half
        inter_lo = np.maximum(ctr_loc - eff_half, w_lo)
        inter_hi = np.minimum(ctr_loc + eff_half, w_hi)
        dims = inter_hi - inter_lo
        if np.any(dims <= 0.0):
            return SubmergedVolume(0.0, None)
        vol = float(dims[0] * dims[1] * dims[2])
        if vol <= _VOLUME_EPS:
            return SubmergedVolume(0.0, None)
        cen_w = water.local_to_world_point(0.5 * (inter_lo + inter_hi))
        return SubmergedVolume(vol, (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))

    corners_loc = ctr_loc + (_BOX_SIGNS * half) @ r_eff.T
    c_lo = corners_loc.min(axis=0)
    c_hi = corners_loc.max(axis=0)

    if np.any(c_hi <= w_lo) or np.any(c_lo >= w_hi):
        return SubmergedVolume(0.0, None)
    if np.all(c_lo >= w_lo) and np.all(c_hi <= w_hi):
        return SubmergedVolume(8.0 * hx * hy * hz, (float(ctr[0]), float(ctr[1]), float(ctr[2])))

    faces = [corners_loc[list(idx)] for idx in _BOX_FACES]
    for n, c in _water_planes(w_lo, w_hi):
        faces = _clip_polyhedron_halfspace(faces, n, c)
        if len(faces) < 4:
            return SubmergedVolume(0.0, None)
    vol, cen_loc = _polyhedron_volume_centroid(faces)
    if cen_loc is None:
        return SubmergedVolume(0.0, None)
    cen_w = water.local_to_world_point(cen_loc)
    return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))


def _sphere_slab_volume_z_moment(r: float, z0: float, z1: float) -> tuple[float, float]:
    """Exact volume and z-moment (about sphere centre) of sphere `x^2 + y^2 + z^2 <= r^2` in slab `z in [z0, z1]`."""
    a = max(-r, min(r, z0))
    b = max(-r, min(r, z1))
    if b <= a:
        return 0.0, 0.0
    r2 = r * r
    vol = math.pi * (r2 * (b - a) - (b * b * b - a * a * a) / 3.0)
    mz = math.pi * (0.5 * r2 * (b * b - a * a) - 0.25 * (b**4 - a**4))
    return vol, mz


def submerged_sphere(
    water: WaterColumn,
    center: Vec,
    radius: float,
) -> SubmergedVolume:
    """Submerged volume and world-frame CoB of a sphere of `radius` centred at `center` in `water`."""
    r = float(radius)
    if r <= 0.0:
        raise ValueError(f"sphere radius must be > 0, got {radius}")
    ctr = np.asarray(center, dtype=np.float64)
    c_loc = water.world_to_local_point(ctr)
    cx, cy, cz = float(c_loc[0]), float(c_loc[1]), float(c_loc[2])
    w_lo = water.local_lo
    w_hi = water.local_hi

    if (
        cx + r <= w_lo[0]
        or cx - r >= w_hi[0]
        or cy + r <= w_lo[1]
        or cy - r >= w_hi[1]
        or cz + r <= w_lo[2]
        or cz - r >= w_hi[2]
    ):
        return SubmergedVolume(0.0, None)

    if (
        cx - r >= w_lo[0]
        and cx + r <= w_hi[0]
        and cy - r >= w_lo[1]
        and cy + r <= w_hi[1]
        and cz - r >= w_lo[2]
        and cz + r <= w_hi[2]
    ):
        vol = (4.0 / 3.0) * math.pi * r * r * r
        return SubmergedVolume(vol, (float(ctr[0]), float(ctr[1]), float(ctr[2])))

    z_a = max(cz - r, float(w_lo[2]))
    z_b = min(cz + r, float(w_hi[2]))
    if z_b <= z_a:
        return SubmergedVolume(0.0, None)

    if cx - r >= w_lo[0] and cx + r <= w_hi[0] and cy - r >= w_lo[1] and cy + r <= w_hi[1]:
        vol, mz_rel = _sphere_slab_volume_z_moment(r, z_a - cz, z_b - cz)
        if vol <= _VOLUME_EPS:
            return SubmergedVolume(0.0, None)
        cen_loc = np.array([cx, cy, cz + mz_rel / vol], dtype=np.float64)
        cen_w = water.local_to_world_point(cen_loc)
        return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))

    # Lateral wall straddling: integrate in angular latitude theta = asin((z - cz) / r) so r_slice = r * cos(theta)
    # and dz = r * cos(theta) dtheta, eliminating sqrt endpoint singularities at the sphere poles.
    x0, x1 = float(w_lo[0]), float(w_hi[0])
    y0, y1 = float(w_lo[1]), float(w_hi[1])
    th_a = math.asin(max(-1.0, min(1.0, (z_a - cz) / r)))
    th_b = math.asin(max(-1.0, min(1.0, (z_b - cz) / r)))
    breaks = {th_a, th_b}
    d_candidates: list[float] = [abs(x0 - cx), abs(x1 - cx), abs(y0 - cy), abs(y1 - cy)]
    for bx in (x0, x1):
        for by in (y0, y1):
            d_candidates.append(math.hypot(bx - cx, by - cy))
    for d in d_candidates:
        if 0.0 < d < r:
            th_c = math.acos(max(-1.0, min(1.0, d / r)))
            for t in (-th_c, th_c):
                if th_a < t < th_b:
                    breaks.add(t)
    sorted_breaks = sorted(breaks)

    vol = 0.0
    mx = 0.0
    my = 0.0
    mz = 0.0
    nodes, weights = _GL_NODES_32, _GL_WEIGHTS_32
    for ta_i, tb_i in zip(sorted_breaks[:-1], sorted_breaks[1:]):
        half_len = 0.5 * (tb_i - ta_i)
        mid = 0.5 * (ta_i + tb_i)
        if half_len <= 1e-15:
            continue
        for node, w in zip(nodes, weights):
            th = mid + half_len * float(node)
            cos_th = math.cos(th)
            r_slice = r * cos_th
            if r_slice <= 0.0:
                continue
            z = cz + r * math.sin(th)
            area, ax, ay = _disk_rect_area_moments(cx, cy, r_slice, x0, x1, y0, y1)
            if area > 0.0:
                dw = half_len * float(w) * r_slice  # dz = r * cos(theta) dtheta
                vol += dw * area
                mx += dw * ax
                my += dw * ay
                mz += dw * area * z

    if vol <= _VOLUME_EPS:
        return SubmergedVolume(0.0, None)
    cen_loc = np.array([mx / vol, my / vol, mz / vol], dtype=np.float64)
    cen_w = water.local_to_world_point(cen_loc)
    return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))


def _cylinder_aabb_local(
    ctr_loc: np.ndarray,
    axis_loc: np.ndarray,
    r: float,
    half_length: float,
) -> tuple[np.ndarray, np.ndarray]:
    """Tight AABB of a cylinder `(ctr_loc, axis_loc, r, half_length)` in local water coordinates."""
    a2 = np.clip(axis_loc * axis_loc, 0.0, 1.0)
    ext = half_length * np.abs(axis_loc) + r * np.sqrt(np.maximum(0.0, 1.0 - a2))
    return ctr_loc - ext, ctr_loc + ext


def _orthonormal_basis_from_axis(axis: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Deterministic right-handed `(u, v)` orthonormal basis perpendicular to unit vector `axis`."""
    ref = np.array([1.0, 0.0, 0.0]) if abs(float(axis[0])) < 0.9 else np.array([0.0, 1.0, 0.0])
    u = np.cross(axis, ref)
    u /= float(np.linalg.norm(u))
    v = np.cross(axis, u)
    return u, v


def _axial_slice_breaks_for_planes(
    ctr_loc: np.ndarray,
    axis_loc: np.ndarray,
    r: float,
    s_min: float,
    s_max: float,
    planes: Sequence[tuple[np.ndarray, float]],
) -> list[float]:
    """Critical axial coordinates `s in [s_min, s_max]` where a plane becomes tangent to a cross-sectional disk."""
    breaks = {s_min, s_max}
    for n, c in planes:
        na = float(np.dot(n, axis_loc))
        if abs(na) <= 1e-12:
            continue
        n_perp_norm = math.sqrt(max(0.0, 1.0 - na * na))
        rhs0 = c - float(np.dot(n, ctr_loc))
        for sign in (-1.0, 0.0, 1.0):
            s_crit = (rhs0 + sign * r * n_perp_norm) / na
            if s_min < s_crit < s_max:
                breaks.add(s_crit)
    return sorted(breaks)


def _integrate_axial_disks(
    ctr_loc: np.ndarray,
    axis_loc: np.ndarray,
    u_vec: np.ndarray,
    v_vec: np.ndarray,
    r: float,
    s_min: float,
    s_max: float,
    planes: Sequence[tuple[np.ndarray, float]],
) -> tuple[float, np.ndarray | None]:
    """Integrate exact disk-clipped-by-halfplanes across axial coordinate `s in [s_min, s_max]`."""
    plane_proj: list[tuple[float, float, float, float]] = []
    for n, c in planes:
        nu = float(np.dot(n, u_vec))
        nv = float(np.dot(n, v_vec))
        na = float(np.dot(n, axis_loc))
        rhs0 = c - float(np.dot(n, ctr_loc))
        n_perp_norm = math.hypot(nu, nv)
        max_rhs = rhs0 - min(na * s_min, na * s_max)
        if max_rhs <= -r * n_perp_norm + 1e-14:
            return 0.0, None
        min_rhs = rhs0 - max(na * s_min, na * s_max)
        if min_rhs >= r * n_perp_norm - 1e-14:
            continue
        plane_proj.append((nu, nv, na, rhs0))

    if not plane_proj:
        length = s_max - s_min
        vol = math.pi * r * r * length
        s_mid = 0.5 * (s_min + s_max)
        return vol, ctr_loc + s_mid * axis_loc

    breaks = _axial_slice_breaks_for_planes(ctr_loc, axis_loc, r, s_min, s_max, planes)
    vol = 0.0
    m_s = 0.0
    m_u = 0.0
    m_v = 0.0
    nodes, weights = _GL_NODES_32, _GL_WEIGHTS_32

    for sa, sb in zip(breaks[:-1], breaks[1:]):
        half_len = 0.5 * (sb - sa)
        mid = 0.5 * (sa + sb)
        if half_len <= 1e-15:
            continue
        for node, w in zip(nodes, weights):
            s = mid + half_len * float(node)
            hps = [(nu, nv, rhs0 - na * s) for nu, nv, na, rhs0 in plane_proj]
            area, mu, mv_val = _disk_clip_halfplanes_area_moments(r, hps)
            if area > 0.0:
                dw = half_len * float(w)
                vol += dw * area
                m_s += dw * area * s
                m_u += dw * mu
                m_v += dw * mv_val

    if vol <= _VOLUME_EPS:
        return 0.0, None
    cen_loc = ctr_loc + (m_s / vol) * axis_loc + (m_u / vol) * u_vec + (m_v / vol) * v_vec
    return vol, cen_loc


def submerged_cylinder(
    water: WaterColumn,
    center: Vec,
    rotation: Any,
    radius: float,
    half_length: float,
) -> SubmergedVolume:
    """Submerged volume and world-frame CoB of a cylinder (local Z axis) in `water`."""
    r = float(radius)
    hl = float(half_length)
    if r <= 0.0 or hl <= 0.0:
        raise ValueError(f"cylinder radius and half_length must be > 0, got radius={radius}, half_length={half_length}")

    r_mat = _as_rot_matrix(rotation)
    ctr = np.asarray(center, dtype=np.float64)
    r_lw = water.world_to_local_matrix()
    ctr_loc = water.world_to_local_point(ctr)
    axis_loc = r_lw @ r_mat[:, 2]
    axis_norm = float(np.linalg.norm(axis_loc))
    if axis_norm <= 1e-15:
        raise ValueError("cylinder rotation matrix has zero Z axis")
    axis_loc = axis_loc / axis_norm

    w_lo = water.local_lo
    w_hi = water.local_hi
    c_lo, c_hi = _cylinder_aabb_local(ctr_loc, axis_loc, r, hl)

    if np.any(c_hi <= w_lo) or np.any(c_lo >= w_hi):
        return SubmergedVolume(0.0, None)

    if np.all(c_lo >= w_lo) and np.all(c_hi <= w_hi):
        vol = math.pi * r * r * (2.0 * hl)
        return SubmergedVolume(vol, (float(ctr[0]), float(ctr[1]), float(ctr[2])))

    if abs(float(axis_loc[2])) >= 1.0 - 1e-12:
        z_a = max(float(ctr_loc[2]) - hl, float(w_lo[2]))
        z_b = min(float(ctr_loc[2]) + hl, float(w_hi[2]))
        if z_b <= z_a:
            return SubmergedVolume(0.0, None)
        area, ax, ay = _disk_rect_area_moments(
            float(ctr_loc[0]),
            float(ctr_loc[1]),
            r,
            float(w_lo[0]),
            float(w_hi[0]),
            float(w_lo[1]),
            float(w_hi[1]),
        )
        if area <= _VOLUME_EPS:
            return SubmergedVolume(0.0, None)
        dz = z_b - z_a
        vol = area * dz
        cen_loc = np.array([ax / area, ay / area, 0.5 * (z_a + z_b)], dtype=np.float64)
        cen_w = water.local_to_world_point(cen_loc)
        return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))

    u_vec, v_vec = _orthonormal_basis_from_axis(axis_loc)
    planes = _water_planes(w_lo, w_hi)
    vol, cen_loc = _integrate_axial_disks(ctr_loc, axis_loc, u_vec, v_vec, r, -hl, hl, planes)
    if cen_loc is None:
        return SubmergedVolume(0.0, None)
    cen_w = water.local_to_world_point(cen_loc)
    return SubmergedVolume(float(vol), (float(cen_w[0]), float(cen_w[1]), float(cen_w[2])))


def _submerged_hemisphere_local(
    cap_center_loc: np.ndarray,
    outward_axis_loc: np.ndarray,
    r: float,
    w_lo: np.ndarray,
    w_hi: np.ndarray,
) -> tuple[float, np.ndarray | None]:
    """Submerged volume and local centroid of hemisphere `{ p : |p - c| <= r, (p - c) . a >= 0 }` inside `[w_lo, w_hi]`."""
    if np.any(cap_center_loc + r <= w_lo) or np.any(cap_center_loc - r >= w_hi):
        return 0.0, None
    if np.all(cap_center_loc - r >= w_lo) and np.all(cap_center_loc + r <= w_hi):
        vol = (2.0 / 3.0) * math.pi * r * r * r
        cen = cap_center_loc + (0.375 * r) * outward_axis_loc
        return vol, cen

    u_vec, v_vec = _orthonormal_basis_from_axis(outward_axis_loc)
    planes = _water_planes(w_lo, w_hi)

    plane_proj: list[tuple[float, float, float, float]] = []
    for n, c in planes:
        nu = float(np.dot(n, u_vec))
        nv = float(np.dot(n, v_vec))
        na = float(np.dot(n, outward_axis_loc))
        rhs0 = c - float(np.dot(n, cap_center_loc))
        plane_proj.append((nu, nv, na, rhs0))

    # Integrate in theta in [0, pi/2] where s = r * sin(theta), r_slice = r * cos(theta), ds = r * cos(theta) dtheta.
    vol = 0.0
    m_s = 0.0
    m_u = 0.0
    m_v = 0.0
    half_len = 0.25 * math.pi
    mid = 0.25 * math.pi
    for node, w in zip(_GL_NODES_64, _GL_WEIGHTS_64):
        th = mid + half_len * float(node)
        r_slice = r * math.cos(th)
        if r_slice <= 0.0:
            continue
        s = r * math.sin(th)
        hps = [(nu, nv, rhs0 - na * s) for nu, nv, na, rhs0 in plane_proj]
        area, mu, mv_val = _disk_clip_halfplanes_area_moments(r_slice, hps)
        if area > 0.0:
            dw = half_len * float(w) * r_slice
            vol += dw * area
            m_s += dw * area * s
            m_u += dw * mu
            m_v += dw * mv_val

    if vol <= _VOLUME_EPS:
        return 0.0, None
    cen_loc = cap_center_loc + (m_s / vol) * outward_axis_loc + (m_u / vol) * u_vec + (m_v / vol) * v_vec
    return vol, cen_loc


def submerged_capsule(
    water: WaterColumn,
    center: Vec,
    rotation: Any,
    radius: float,
    half_length: float,
) -> SubmergedVolume:
    """Submerged volume and world-frame CoB of a capsule (local Z axis) in `water`."""
    r = float(radius)
    hl = float(half_length)
    if r <= 0.0 or hl < 0.0:
        raise ValueError(
            f"capsule requires radius > 0 and half_length >= 0, got radius={radius}, half_length={half_length}"
        )
    if hl == 0.0:
        return submerged_sphere(water, center, r)

    r_mat = _as_rot_matrix(rotation)
    ctr = np.asarray(center, dtype=np.float64)
    r_lw = water.world_to_local_matrix()
    ctr_loc = water.world_to_local_point(ctr)
    axis_loc = r_lw @ r_mat[:, 2]
    axis_loc = axis_loc / float(np.linalg.norm(axis_loc))

    w_lo = water.local_lo
    w_hi = water.local_hi
    ext = hl * np.abs(axis_loc) + r
    if np.any(ctr_loc + ext <= w_lo) or np.any(ctr_loc - ext >= w_hi):
        return SubmergedVolume(0.0, None)
    if np.all(ctr_loc - ext >= w_lo) and np.all(ctr_loc + ext <= w_hi):
        vol = math.pi * r * r * (2.0 * hl) + (4.0 / 3.0) * math.pi * r * r * r
        return SubmergedVolume(vol, (float(ctr[0]), float(ctr[1]), float(ctr[2])))

    cyl_sub = submerged_cylinder(water, center, r_mat, r, hl)
    top_vol, top_cen_loc = _submerged_hemisphere_local(ctr_loc + hl * axis_loc, axis_loc, r, w_lo, w_hi)
    bot_vol, bot_cen_loc = _submerged_hemisphere_local(ctr_loc - hl * axis_loc, -axis_loc, r, w_lo, w_hi)

    total_vol = 0.0
    moment = np.zeros(3, dtype=np.float64)
    if cyl_sub.volume > 0.0 and cyl_sub.center_of_buoyancy is not None:
        total_vol += cyl_sub.volume
        moment += cyl_sub.volume * np.asarray(cyl_sub.center_of_buoyancy, dtype=np.float64)
    for v_cap, c_cap_loc in ((top_vol, top_cen_loc), (bot_vol, bot_cen_loc)):
        if v_cap > 0.0 and c_cap_loc is not None:
            c_cap_w = water.local_to_world_point(c_cap_loc)
            total_vol += v_cap
            moment += v_cap * c_cap_w

    if total_vol <= _VOLUME_EPS:
        return SubmergedVolume(0.0, None)
    cen = moment / total_vol
    return SubmergedVolume(float(total_vol), (float(cen[0]), float(cen[1]), float(cen[2])))


def _quat_to_rot_matrix(q: tuple[float, float, float, float]) -> np.ndarray:
    """Unit quaternion `(w, x, y, z)` to 3x3 rotation matrix."""
    return np.asarray(rot(q), dtype=np.float64)


def submerged_geom(
    water: WaterColumn,
    geom: BuoyancyGeom,
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
) -> SubmergedVolume:
    """Submerged volume and world-frame CoB of one `BuoyancyGeom` attached to a body at `(body_pos, body_rot)`."""
    r_body = np.eye(3, dtype=np.float64) if body_rot is None else _as_rot_matrix(body_rot)
    p_body = np.asarray(body_pos, dtype=np.float64)
    p_geom_world = p_body + r_body @ np.asarray(geom.pos, dtype=np.float64)
    r_geom_world = r_body @ _quat_to_rot_matrix(geom.quat)
    ctr: Vec = (float(p_geom_world[0]), float(p_geom_world[1]), float(p_geom_world[2]))

    if geom.kind == "box":
        return submerged_box(water, ctr, r_geom_world, (geom.size[0], geom.size[1], geom.size[2]))
    if geom.kind == "sphere":
        return submerged_sphere(water, ctr, geom.size[0])
    if geom.kind == "cylinder":
        return submerged_cylinder(water, ctr, r_geom_world, geom.size[0], geom.size[1])
    if geom.kind == "capsule":
        return submerged_capsule(water, ctr, r_geom_world, geom.size[0], geom.size[1])
    if geom.kind == "convex":
        return submerged_convex_polyhedron(water, geom.faces, ctr, r_geom_world)
    raise ValueError(f"unsupported buoyancy geom kind {geom.kind!r}")


def submerged_composite(
    water: WaterColumn,
    geoms: Sequence[BuoyancyGeom],
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
) -> SubmergedVolume:
    """Total submerged volume and volume-weighted world-frame CoB for a composite rigid body of multiple proxy geoms."""
    total_vol = 0.0
    moment = np.zeros(3, dtype=np.float64)
    for g in geoms:
        sub = submerged_geom(water, g, body_pos, body_rot)
        if sub.volume > 0.0 and sub.center_of_buoyancy is not None:
            total_vol += sub.volume
            moment += sub.volume * np.asarray(sub.center_of_buoyancy, dtype=np.float64)
    if total_vol <= _VOLUME_EPS:
        return SubmergedVolume(0.0, None)
    cen = moment / total_vol
    return SubmergedVolume(float(total_vol), (float(cen[0]), float(cen[1]), float(cen[2])))


# ---------------------------------------------------------------------------
# Archimedes buoyancy force & torque
# ---------------------------------------------------------------------------


def buoyancy_wrench(
    waters: WaterColumn | Sequence[WaterColumn],
    geoms: Sequence[BuoyancyGeom],
    *,
    gravity: float,
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
    body_com: Vec | None = None,
) -> BuoyancyWrench:
    """Compute net hydrostatic buoyancy force and torque on a body across one or more disjoint water columns.

    - `gravity`: positive magnitude `g` [m/s^2] read from `kinetra_core.load_body(planet).gravity.value`.
    - `body_com`: world-frame center of mass (`data.xipos[bid]`) about which torque is computed; defaults to `body_pos`.
    """
    if not (math.isfinite(gravity) and gravity > 0.0):
        raise ValueError(f"gravity must be finite and > 0, got {gravity}")
    columns: tuple[WaterColumn, ...] = (waters,) if isinstance(waters, WaterColumn) else tuple(waters)
    com = np.asarray(body_pos if body_com is None else body_com, dtype=np.float64)

    total_vol = 0.0
    vol_moment = np.zeros(3, dtype=np.float64)
    total_fz = 0.0
    total_tau = np.zeros(3, dtype=np.float64)

    for col in columns:
        sub = submerged_composite(col, geoms, body_pos, body_rot)
        if sub.volume <= _VOLUME_EPS or sub.center_of_buoyancy is None:
            continue
        cob = np.asarray(sub.center_of_buoyancy, dtype=np.float64)
        fz = col.density * gravity * sub.volume
        total_vol += sub.volume
        vol_moment += sub.volume * cob
        total_fz += fz
        r_arm = cob - com
        total_tau[0] += r_arm[1] * fz
        total_tau[1] -= r_arm[0] * fz

    if total_vol <= _VOLUME_EPS:
        return BuoyancyWrench(0.0, None, (0.0, 0.0, 0.0), (0.0, 0.0, 0.0))

    net_cob = vol_moment / total_vol
    return BuoyancyWrench(
        submerged_volume=float(total_vol),
        center_of_buoyancy=(float(net_cob[0]), float(net_cob[1]), float(net_cob[2])),
        force=(0.0, 0.0, float(total_fz)),
        torque=(float(total_tau[0]), float(total_tau[1]), float(total_tau[2])),
    )


# ---------------------------------------------------------------------------
# Compiler & MuJoCo runtime integration (FL-01 step1 -> xfrc -> step2 contract)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BodyBuoyancy:
    """Buoyancy proxy geoms for one rigid body of a compiled `BodyTree`."""

    body: str
    geoms: tuple[BuoyancyGeom, ...]


@dataclass(frozen=True)
class Buoyancy:
    """Compiled hydrostatic buoyancy configuration for a run."""

    bodies: tuple[BodyBuoyancy, ...]
    waters: tuple[WaterColumn, ...]
    gravity: float
    planet: str

    @property
    def active(self) -> bool:
        """True iff at least one water column is present."""
        return len(self.waters) > 0


def compile_buoyancy(
    tree: BodyTree,
    waters: Sequence[WaterColumn | Any] = (),
    *,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> Buoyancy:
    """Compile per-body proxy geoms and water columns for hydrostatic buoyancy.

    `waters` accepts `WaterColumn` instances or `WaterBody` objects (resolved via `load_liquid`).
    Gravity is read from `tree.planet.gravity.value` (which comes from `load_body(planet)`).
    """
    resolved_waters: list[WaterColumn] = []
    for w in waters:
        if isinstance(w, WaterColumn):
            resolved_waters.append(w)
        else:
            resolved_waters.append(water_column_from_water_body(w, liquids_directory=liquids_directory))

    bodies = tuple(
        BodyBuoyancy(b.id, tuple(BuoyancyGeom.from_body_geom(g) for g in b.geoms))
        for b in tree.bodies
    )
    gravity = float(
        tree.planet.gravity.value
        if bodies_directory is None
        else load_body(tree.planet.planet, directory=bodies_directory).gravity.value
    )
    return Buoyancy(bodies=bodies, waters=tuple(resolved_waters), gravity=gravity, planet=tree.planet.planet)


def buoyancy_labels(waters: Sequence[Any]) -> tuple[str, ...]:
    """Return `(BUOYANCY_LABEL,)` when at least one water body is present, else `()`."""
    return (BUOYANCY_LABEL,) if len(waters) > 0 else ()


class BuoyancyRuntime:
    """Per-run hydrostatic buoyancy force writer against a compiled MuJoCo model.

    **Step and trajectory-hash contract (FL-01, `docs/research/fluids/mujoco-water.md` 7.2):**
    1. `mujoco.mj_step1(model, data)` — updates `data.xpos`, `data.xmat`, `data.xipos` for the current state.
    2. `runtime.apply(data)` — adds each body's buoyancy force `(0, 0, Fz)` and COM moment `(CoB - xipos) x F`
       into `data.xfrc_applied[bid]`, saving the prior rows it modified.
    3. `mujoco.mj_step2(model, data)` — advances velocity/position with the applied buoyancy wrench.
    4. `runtime.restore(data)` — restores exactly the modified `xfrc_applied` rows, leaving other force writers
       (thrust, drag) untouched and never accumulating across steps.

    When `buoyancy.waters` is empty, `apply` and `restore` touch nothing so dry runs are bit-for-bit identical
    to plain `mj_step`.
    """

    def __init__(self, model: Any, buoyancy: Buoyancy) -> None:
        import mujoco

        self.model = model
        self.buoyancy = buoyancy
        self._rows: list[tuple[int, tuple[BuoyancyGeom, ...]]] = []
        for b in buoyancy.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid < 0:
                raise ValueError(f"body {b.body!r}: the model has no body of that name (compile it from the same tree)")
            self._rows.append((bid, b.geoms))
        self._saved: list[tuple[int, np.ndarray]] | None = None

    def rebind(self, model: Any) -> None:
        """Follow a recompiled model (e.g. after a break or separation) by body name."""
        import mujoco

        self.model = model
        rows: list[tuple[int, tuple[BuoyancyGeom, ...]]] = []
        for b in self.buoyancy.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid >= 0:
                rows.append((bid, b.geoms))
        self._rows = rows
        self._saved = None

    def apply(self, data: Any) -> None:
        """Add hydrostatic buoyancy forces and COM torques into `data.xfrc_applied`. Call after `mj_step1`."""
        if self._saved is not None:
            raise RuntimeError("apply called twice without restore")
        if not self.buoyancy.waters:
            self._saved = []
            return

        saved: list[tuple[int, np.ndarray]] = []
        waters = self.buoyancy.waters
        g = self.buoyancy.gravity

        for bid, geoms in self._rows:
            pos = data.xpos[bid]
            xipos = data.xipos[bid]
            wrench = buoyancy_wrench(
                waters,
                geoms,
                gravity=g,
                body_pos=(float(pos[0]), float(pos[1]), float(pos[2])),
                body_rot=data.xmat[bid],
                body_com=(float(xipos[0]), float(xipos[1]), float(xipos[2])),
            )
            if wrench.submerged_volume <= _VOLUME_EPS:
                continue
            saved.append((bid, data.xfrc_applied[bid].copy()))
            data.xfrc_applied[bid, 0] += wrench.force[0]
            data.xfrc_applied[bid, 1] += wrench.force[1]
            data.xfrc_applied[bid, 2] += wrench.force[2]
            data.xfrc_applied[bid, 3] += wrench.torque[0]
            data.xfrc_applied[bid, 4] += wrench.torque[1]
            data.xfrc_applied[bid, 5] += wrench.torque[2]

        self._saved = saved

    def restore(self, data: Any) -> None:
        """Restore the `xfrc_applied` rows modified by the previous `apply`."""
        if self._saved is None:
            raise RuntimeError("restore called without apply")
        for bid, row in self._saved:
            data.xfrc_applied[bid] = row
        self._saved = None

    def step(self, data: Any) -> None:
        """One simulation step with buoyancy: `mj_step1` -> `apply` -> `mj_step2` -> `restore`."""
        import mujoco

        mujoco.mj_step1(self.model, data)
        self.apply(data)
        mujoco.mj_step2(self.model, data)
        self.restore(data)
