"""Pre-run hydrostatic floatation and initial stability check (FL-03d).

    result = hydrostatics(tree, water=water_column)
    result = hydrostatics(tree, liquid_id="freshwater")
    result = check_hydrostatics(geoms, mass=m, center_of_mass=com, liquid_density=rho)

An **L0 analytic check** (`docs/plan/studio-plan.md` 4.5, 15.2): computed before a simulation run from
rigid-body mass properties and collision proxy geometry. It is **never** a simulation verdict (`is_verdict = False`).

**What it computes (SI units: kg, m, m^2, m^3, kg/m^3; world frame, +Z up):**

1. **Floatability (mean density):** compares total mass `m` divided by total proxy volume `V_total`
   against the liquid density `rho_liquid` (read from `kinetra_core.load_liquid` or a `WaterColumn` /
   user-declared liquid; never hardcoded):
   - `mean_density = m / V_total`
   - `density_ratio = mean_density / rho_liquid`
   - If `mean_density > rho_liquid`, the design sinks (`floats = False`, warning `"가라앉음"`).
2. **Equilibrium draft and reserve buoyancy / freeboard:** solves `V_sub(T) = m / rho_liquid` for
   draft `T in [0, H]` above the lowest proxy point (`z_keel`), using the exact same submerged-volume
   kernels as FL-03a (`fluid/buoyancy.py`):
   - `equilibrium_draft = T` [m]
   - `freeboard = H - T` [m] where `H = z_deck - z_keel`
   - `reserve_buoyancy_volume = max(0, V_total - V_displaced)` [m^3]
   - `reserve_buoyancy_ratio = (V_total - m / rho_liquid) / V_total`
3. **Center of Gravity (CoG) vs Center of Buoyancy (CoB):**
   - `KG = z_CoG - z_keel` [m]
   - `KB = z_CoB - z_keel` [m] at equilibrium draft (or fully submerged when sinking)
   - `horizontal_cob_offset = (x_CoB - x_CoG, y_CoB - y_CoG)` [m]
4. **Initial stability (metacentric height approximation):** from the horizontal waterplane section
   at equilibrium draft (`z = z_keel + T`):
   - Waterplane area `A_wp`, center of flotation `CF`, and central second moments `I_xx` (about X,
     resisting roll), `I_yy` (about Y, resisting pitch), `I_xy`, and principal `I_min <= I_max`.
   - Metacentric radii `BM_roll = I_xx / V_sub`, `BM_pitch = I_yy / V_sub`, `BM_min = I_min / V_sub`.
   - Metacentric heights `GM = KB + BM - KG` (`gm_roll`, `gm_pitch`, `gm_min`, `gm_max`).
   - When `gm_min < 0` on a floating body, initial equilibrium is unstable and a `"뒤집힐 수 있음"`
     L0 warning is emitted.

**Out of scope (FL-03d):** wave loading, wave-making resistance, hydrofoil lift, sloshing, cavitation,
surface tension, large-angle GZ curves, and dynamic capsizing.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

from kinetra_core import load_liquid

from ..compiler.bodytree import BodyTree, Vec, mv, qmul, rot, vadd
from .buoyancy import (
    BuoyancyGeom,
    WaterColumn,
    _as_rot_matrix,
    _polyhedron_volume_centroid,
    _quat_to_rot_matrix,
    submerged_composite,
    water_column_from_water_body,
)

# ---------------------------------------------------------------------------
# Honest L0 labels & constants (no gravity or liquid density literals)
# ---------------------------------------------------------------------------

HYDROSTATICS_GRADE: Literal["L0"] = "L0"
HYDROSTATICS_GRADE_LABEL = "L0 해석 계산 (판정이 아닙니다)"
HYDROSTATICS_LABEL = "근사: 부유 정역학(L0 해석 계산, 판정 아님)"

WARNING_SINKS = "가라앉음"
WARNING_CAPSIZE = "뒤집힐 수 있음"
WARNING_NEUTRAL_STABILITY = "중립 복원성(작은 외란으로 뒤집힐 수 있음)"
WARNING_ZERO_FREEBOARD = "여유 건현 없음(중립 부력)"
WARNING_GROUNDING = "수심보다 평형 흘수가 커 바닥에 닿음"
WARNING_TRIM_OFFSET = "무게중심과 부심의 수평 위치가 어긋나 초기 자세에서 기울어질 수 있음"

HYDROSTATICS_ASSUMPTIONS: tuple[str, ...] = (
    "등급: L0 해석 계산이며 시뮬레이션·몬테카를로 판정이 아닙니다",
    "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 설계 전체가 하나의 강체입니다",
    "가정: 충돌 프록시 형상과 잔잔한 평면 수면으로 잠긴 부피·수선면 관성모멘트를 근사합니다",
    "가정: 초기 복원성(GM = KB + BM - KG)은 수직 평형 근처의 미소 경사각 선형 근사이며 대각도 복원정(GZ) 곡선을 대체하지 않습니다",
    "가정: 수선면 관성모멘트는 프록시 지오메트리 단면의 합으로 계산하며 프록시끼리 겹치지 않는다고 가정합니다",
)

HYDROSTATICS_OUT_OF_SCOPE: tuple[str, ...] = (
    "파도 하중",
    "조파 저항",
    "양력(수중익)",
    "슬로싱",
    "공동",
    "표면장력",
)

WarningCode = Literal[
    "sinks",
    "capsize_risk",
    "neutral_stability",
    "zero_freeboard",
    "grounding",
    "trim_offset",
]
WarningSeverity = Literal["warning", "caution"]
FloatStatus = Literal["floats_stable", "floats_unstable", "floats_neutral", "sinks"]

_EPS = 1e-12
_GM_TOL = 1e-9
_TRIM_OFFSET_REL_TOL = 1e-3
_CURVED_SLICE_SEGMENTS = 96


class HydrostaticsError(ValueError):
    """Raised when hydrostatic analysis cannot be performed on invalid geometry, mass, or liquid input."""


# ---------------------------------------------------------------------------
# Result data structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class HydrostaticWarning:
    """One pre-run L0 hydrostatic warning. Always explicitly marked L0 and never a simulation verdict."""

    code: WarningCode
    severity: WarningSeverity
    headline: str
    message: str
    grade: Literal["L0"] = HYDROSTATICS_GRADE
    grade_label: str = HYDROSTATICS_GRADE_LABEL
    is_verdict: Literal[False] = False


@dataclass(frozen=True)
class WaterplaneProperties:
    """Horizontal waterplane cross-section properties at the equilibrium waterline [SI: m, m^2, m^4]."""

    waterline_z: float
    area: float
    center_of_flotation: tuple[float, float]
    ixx: float  # integral of (y - y_cf)^2 dA  (resists roll about world X)
    iyy: float  # integral of (x - x_cf)^2 dA  (resists pitch about world Y)
    ixy: float  # integral of (x - x_cf)(y - y_cf) dA
    i_min: float  # minimum principal second moment of area
    i_max: float  # maximum principal second moment of area


@dataclass(frozen=True)
class HydrostaticCheck:
    """Complete L0 hydrostatic floatation and initial stability report.

    All lengths are in metres [m], volumes in [m^3], masses in [kg], densities in [kg/m^3].
    Coordinates are expressed in the design's reference world frame (+Z up).
    """

    # Floatability & bulk properties
    mass: float
    total_volume: float
    mean_density: float
    liquid_id: str
    liquid_density: float
    density_ratio: float  # mean_density / liquid_density
    floats: bool
    initially_stable: bool
    status: FloatStatus

    # Hull vertical geometry & equilibrium draft / freeboard / reserve buoyancy
    keel_z: float
    deck_z: float
    hull_height: float
    equilibrium_draft: float | None  # None when sinking
    freeboard: float | None  # None when sinking
    waterline_z: float | None  # keel_z + equilibrium_draft in stored frame; None when sinking
    equilibrium_heave_offset: float | None  # shift along +Z to place waterline on surface_elevation
    displaced_volume: float  # m / rho_liquid when floating, total_volume when sinking
    reserve_buoyancy_volume: float  # max(0, total_volume - m / rho_liquid)
    reserve_buoyancy_ratio: float  # (total_volume - m / rho_liquid) / total_volume (negative when sinking)
    water_depth: float | None
    surface_elevation: float

    # Center of Gravity vs Center of Buoyancy (heights measured from keel_z)
    center_of_gravity: Vec
    center_of_buoyancy: Vec
    kg: float  # CoG height above keel [m]
    kb: float  # CoB height above keel [m]
    horizontal_cob_offset: tuple[float, float]  # (CoB.x - CoG.x, CoB.y - CoG.y) [m]

    # Waterplane & metacentric stability (GM = KB + BM - KG)
    waterplane: WaterplaneProperties | None  # None when sinking or zero waterplane area
    bm_roll: float  # I_xx / V_displaced [m] (0 when submerged/sinking)
    bm_pitch: float  # I_yy / V_displaced [m]
    bm_min: float  # I_min / V_displaced [m]
    bm_max: float  # I_max / V_displaced [m]
    gm_roll: float  # KB + BM_roll - KG [m]
    gm_pitch: float  # KB + BM_pitch - KG [m]
    gm_min: float  # KB + BM_min - KG [m] (governing minimum initial stability)
    gm_max: float  # KB + BM_max - KG [m]

    # Honest L0 warnings & metadata (never a verdict)
    warnings: tuple[HydrostaticWarning, ...]
    grade: Literal["L0"] = HYDROSTATICS_GRADE
    grade_label: str = HYDROSTATICS_GRADE_LABEL
    model_label: str = HYDROSTATICS_LABEL
    is_verdict: Literal[False] = False
    assumptions: tuple[str, ...] = HYDROSTATICS_ASSUMPTIONS
    out_of_scope: tuple[str, ...] = HYDROSTATICS_OUT_OF_SCOPE

    @property
    def has_sinking_warning(self) -> bool:
        return any(w.code == "sinks" for w in self.warnings)

    @property
    def has_capsize_warning(self) -> bool:
        return any(w.code in ("capsize_risk", "neutral_stability") for w in self.warnings)


# ---------------------------------------------------------------------------
# Internal geometry helpers (world-placed proxy geoms)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _WorldGeom:
    geom: BuoyancyGeom
    center: np.ndarray  # (3,)
    rotation: np.ndarray  # (3, 3)


def _place_geoms_in_world(
    geoms: Sequence[BuoyancyGeom],
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
) -> tuple[list[_WorldGeom], list[BuoyancyGeom]]:
    """Transform body-local `BuoyancyGeom`s to world poses and identity-body `BuoyancyGeom` wrappers."""
    r_body = np.eye(3, dtype=np.float64) if body_rot is None else _as_rot_matrix(body_rot)
    p_body = np.asarray(body_pos, dtype=np.float64)
    world_geoms: list[_WorldGeom] = []
    buoy_geoms: list[BuoyancyGeom] = []

    for g in geoms:
        p_w = p_body + r_body @ np.asarray(g.pos, dtype=np.float64)
        r_w = r_body @ _quat_to_rot_matrix(g.quat)
        world_geoms.append(_WorldGeom(g, p_w, r_w))
        buoy_geoms.append(
            BuoyancyGeom(
                name=g.name,
                kind=g.kind,
                size=g.size,
                pos=(float(p_w[0]), float(p_w[1]), float(p_w[2])),
                quat=_rot_matrix_to_quat(r_w),
                faces=g.faces,
            )
        )
    return world_geoms, buoy_geoms


def _rot_matrix_to_quat(r: np.ndarray) -> tuple[float, float, float, float]:
    """Convert a 3x3 proper rotation matrix to unit quaternion `(w, x, y, z)`."""
    tr = float(r[0, 0] + r[1, 1] + r[2, 2])
    if tr > 0.0:
        s = 2.0 * math.sqrt(tr + 1.0)
        w = 0.25 * s
        x = (float(r[2, 1]) - float(r[1, 2])) / s
        y = (float(r[0, 2]) - float(r[2, 0])) / s
        z = (float(r[1, 0]) - float(r[0, 1])) / s
    elif r[0, 0] > r[1, 1] and r[0, 0] > r[2, 2]:
        s = 2.0 * math.sqrt(1.0 + float(r[0, 0]) - float(r[1, 1]) - float(r[2, 2]))
        w = (float(r[2, 1]) - float(r[1, 2])) / s
        x = 0.25 * s
        y = (float(r[0, 1]) + float(r[1, 0])) / s
        z = (float(r[0, 2]) + float(r[2, 0])) / s
    elif r[1, 1] > r[2, 2]:
        s = 2.0 * math.sqrt(1.0 + float(r[1, 1]) - float(r[0, 0]) - float(r[2, 2]))
        w = (float(r[0, 2]) - float(r[2, 0])) / s
        x = (float(r[0, 1]) + float(r[1, 0])) / s
        y = 0.25 * s
        z = (float(r[1, 2]) + float(r[2, 1])) / s
    else:
        s = 2.0 * math.sqrt(1.0 + float(r[2, 2]) - float(r[0, 0]) - float(r[1, 1]))
        w = (float(r[1, 0]) - float(r[0, 1])) / s
        x = (float(r[0, 2]) + float(r[2, 0])) / s
        y = (float(r[1, 2]) + float(r[2, 1])) / s
        z = 0.25 * s
    n = math.sqrt(w * w + x * x + y * y + z * z)
    return (w / n, x / n, y / n, z / n)


def _geom_volume(wg: _WorldGeom) -> float:
    g = wg.geom
    if g.kind == "box":
        hx, hy, hz = float(g.size[0]), float(g.size[1]), float(g.size[2])
        if hx <= 0.0 or hy <= 0.0 or hz <= 0.0:
            raise HydrostaticsError(f"box geom {g.name!r}: half extents must be > 0")
        return 8.0 * hx * hy * hz
    if g.kind == "sphere":
        r = float(g.size[0])
        if r <= 0.0:
            raise HydrostaticsError(f"sphere geom {g.name!r}: radius must be > 0")
        return (4.0 / 3.0) * math.pi * r * r * r
    if g.kind == "cylinder":
        r, hl = float(g.size[0]), float(g.size[1])
        if r <= 0.0 or hl <= 0.0:
            raise HydrostaticsError(f"cylinder geom {g.name!r}: radius and half_length must be > 0")
        return math.pi * r * r * (2.0 * hl)
    if g.kind == "capsule":
        r, hl = float(g.size[0]), float(g.size[1])
        if r <= 0.0 or hl < 0.0:
            raise HydrostaticsError(f"capsule geom {g.name!r}: radius must be > 0 and half_length >= 0")
        return math.pi * r * r * (2.0 * hl) + (4.0 / 3.0) * math.pi * r * r * r
    if g.kind == "convex":
        if not g.faces:
            raise HydrostaticsError(f"convex geom {g.name!r}: faces must not be empty")
        faces = [np.asarray(f, dtype=np.float64) for f in g.faces]
        vol, _ = _polyhedron_volume_centroid(faces)
        return float(vol)
    raise HydrostaticsError(f"unsupported geom kind {g.kind!r}")


def _geom_aabb(wg: _WorldGeom) -> tuple[np.ndarray, np.ndarray]:
    """Tight world-frame axis-aligned bounding box `(lo, hi)` of one world-placed geom."""
    g = wg.geom
    c = wg.center
    r_mat = wg.rotation
    if g.kind == "box":
        half = np.array([float(g.size[0]), float(g.size[1]), float(g.size[2])], dtype=np.float64)
        ext = np.abs(r_mat) @ half
        return c - ext, c + ext
    if g.kind == "sphere":
        rad = float(g.size[0])
        ext = np.array([rad, rad, rad], dtype=np.float64)
        return c - ext, c + ext
    if g.kind == "cylinder":
        rad, hl = float(g.size[0]), float(g.size[1])
        axis = r_mat[:, 2]
        axis = axis / float(np.linalg.norm(axis))
        a2 = np.clip(axis * axis, 0.0, 1.0)
        ext = hl * np.abs(axis) + rad * np.sqrt(np.maximum(0.0, 1.0 - a2))
        return c - ext, c + ext
    if g.kind == "capsule":
        rad, hl = float(g.size[0]), float(g.size[1])
        axis = r_mat[:, 2]
        axis = axis / float(np.linalg.norm(axis))
        ext = hl * np.abs(axis) + rad
        return c - ext, c + ext
    if g.kind == "convex":
        pts = np.vstack([np.asarray(f, dtype=np.float64) @ r_mat.T + c for f in g.faces])
        return pts.min(axis=0), pts.max(axis=0)
    raise HydrostaticsError(f"unsupported geom kind {g.kind!r}")


# ---------------------------------------------------------------------------
# Exact 2D waterplane cross-section moments per geom
# ---------------------------------------------------------------------------


def _polygon_2d_area_centroid_inertia(
    pts: Sequence[tuple[float, float]],
) -> tuple[float, float, float, float, float, float]:
    """Exact `(area, cx, cy, ixx_central, iyy_central, ixy_central)` of a simple 2D polygon (CCW or CW).

    Here `ixx = integral (y - cy)^2 dA` (roll stiffness about X), `iyy = integral (x - cx)^2 dA`
    (pitch stiffness about Y), `ixy = integral (x - cx)(y - cy) dA`.
    """
    n = len(pts)
    if n < 3:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    area2 = 0.0
    cx_num = 0.0
    cy_num = 0.0
    ixx0 = 0.0
    iyy0 = 0.0
    ixy0 = 0.0
    for i in range(n):
        x0, y0 = pts[i]
        x1, y1 = pts[(i + 1) % n]
        cross = x0 * y1 - x1 * y0
        area2 += cross
        cx_num += (x0 + x1) * cross
        cy_num += (y0 + y1) * cross
        ixx0 += (y0 * y0 + y0 * y1 + y1 * y1) * cross
        iyy0 += (x0 * x0 + x0 * x1 + x1 * x1) * cross
        ixy0 += (x0 * y1 + 2.0 * x0 * y0 + 2.0 * x1 * y1 + x1 * y0) * cross

    if abs(area2) <= 1e-18:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    sign = 1.0 if area2 > 0.0 else -1.0
    area = 0.5 * abs(area2)
    cx = cx_num / (3.0 * area2)
    cy = cy_num / (3.0 * area2)
    ixx_origin = sign * ixx0 / 12.0
    iyy_origin = sign * iyy0 / 12.0
    ixy_origin = sign * ixy0 / 24.0
    ixx = max(0.0, ixx_origin - area * cy * cy)
    iyy = max(0.0, iyy_origin - area * cx * cx)
    ixy = ixy_origin - area * cx * cy
    return area, cx, cy, ixx, iyy, ixy


def _convex_hull_2d(points: Sequence[tuple[float, float]]) -> list[tuple[float, float]]:
    """Monotone-chain 2D convex hull in CCW order."""
    if len(points) < 3:
        return []
    scale = max(1.0, max(max(abs(x), abs(y)) for x, y in points))
    tol = 1e-11 * scale
    uniq: list[tuple[float, float]] = []
    for p in sorted(points):
        if not any(math.hypot(p[0] - q[0], p[1] - q[1]) <= tol for q in uniq):
            uniq.append(p)
    if len(uniq) < 3:
        return []

    def cross(o: tuple[float, float], a: tuple[float, float], b: tuple[float, float]) -> float:
        return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])

    lower: list[tuple[float, float]] = []
    for p in uniq:
        while len(lower) >= 2 and cross(lower[-2], lower[-1], p) <= 0.0:
            lower.pop()
        lower.append(p)
    upper: list[tuple[float, float]] = []
    for p in reversed(uniq):
        while len(upper) >= 2 and cross(upper[-2], upper[-1], p) <= 0.0:
            upper.pop()
        upper.append(p)
    return lower[:-1] + upper[:-1]


def _slice_polyhedron_z(faces_world: Sequence[np.ndarray], z_wl: float) -> list[tuple[float, float]]:
    """Intersect a convex polyhedron's faces with horizontal plane `z = z_wl` and return CCW 2D polygon."""
    pts: list[tuple[float, float]] = []
    eps = 1e-12 * (1.0 + abs(z_wl))
    for face in faces_world:
        m = len(face)
        for i in range(m):
            p0 = face[i]
            p1 = face[(i + 1) % m]
            d0 = float(p0[2]) - z_wl
            d1 = float(p1[2]) - z_wl
            if abs(d0) <= eps:
                pts.append((float(p0[0]), float(p0[1])))
            if (d0 < -eps and d1 > eps) or (d0 > eps and d1 < -eps):
                t = -d0 / (d1 - d0)
                x = float(p0[0]) + t * (float(p1[0]) - float(p0[0]))
                y = float(p0[1]) + t * (float(p1[1]) - float(p0[1]))
                pts.append((x, y))
    return _convex_hull_2d(pts)


def _disk_slice_moments(cx: float, cy: float, r: float) -> tuple[float, float, float, float, float, float]:
    """Exact area, centroid, and central second moments of a 2D disk of radius `r` centred at `(cx, cy)`."""
    if r <= 0.0:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    area = math.pi * r * r
    i_disk = 0.25 * math.pi * (r**4)
    return area, cx, cy, i_disk, i_disk, 0.0


def _rotated_rect_moments(
    cx: float,
    cy: float,
    half_u: float,
    half_v: float,
    ux: float,
    uy: float,
) -> tuple[float, float, float, float, float, float]:
    """Exact area, centroid, and central `(ixx, iyy, ixy)` of a rectangle with half-sizes `(half_u, half_v)`
    aligned with unit 2D vector `(ux, uy)` and perpendicular `(-uy, ux)`."""
    if half_u <= 0.0 or half_v <= 0.0:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    area = 4.0 * half_u * half_v
    # In local (u, v) axes: int u^2 dA = area * half_u^2 / 3, int v^2 dA = area * half_v^2 / 3
    iu2 = area * (half_u * half_u) / 3.0
    iv2 = area * (half_v * half_v) / 3.0
    vx, vy = -uy, ux
    # x = u*ux + v*vx, y = u*uy + v*vy
    iyy = iu2 * (ux * ux) + iv2 * (vx * vx)
    ixx = iu2 * (uy * uy) + iv2 * (vy * vy)
    ixy = iu2 * (ux * uy) + iv2 * (vx * vy)
    return area, cx, cy, ixx, iyy, ixy


def _slice_cylinder_z(
    center: np.ndarray,
    axis: np.ndarray,
    r: float,
    half_length: float,
    z_wl: float,
) -> tuple[float, float, float, float, float, float]:
    """Horizontal cross-section moments of a finite cylinder `(center, unit axis, r, half_length)` at `z = z_wl`."""
    az = float(axis[2])
    dz = z_wl - float(center[2])

    # Vertical cylinder fast path
    if abs(az) >= 1.0 - 1e-12:
        if abs(dz) <= half_length + 1e-12:
            return _disk_slice_moments(float(center[0]), float(center[1]), r)
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    # Horizontal cylinder fast path: exact rectangle
    if abs(az) <= 1e-12:
        if abs(dz) >= r:
            return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
        half_w = math.sqrt(max(0.0, r * r - dz * dz))
        horiz = math.hypot(float(axis[0]), float(axis[1]))
        ux, uy = float(axis[0]) / horiz, float(axis[1]) / horiz
        return _rotated_rect_moments(float(center[0]), float(center[1]), half_length, half_w, ux, uy)

    # General tilted cylinder: sample points on the ellipse `z = z_wl` where |s| <= half_length,
    # plus exact intersections with the two end-cap planes `s = +-half_length`.
    # Cylinder points: p(s, phi) = center + s*axis + r*(cos(phi)*u + sin(phi)*v)
    # Choose u perpendicular to axis with u_z = 0 (horizontal), so v = axis x u has v_z != 0.
    horiz = math.hypot(float(axis[0]), float(axis[1]))
    u = np.array([-float(axis[1]) / horiz, float(axis[0]) / horiz, 0.0], dtype=np.float64)
    v = np.cross(axis, u)
    vz = float(v[2])

    # At z = z_wl: s * az + r * sin(phi) * vz = dz  =>  s(phi) = (dz - r * vz * sin(phi)) / az
    pts: list[tuple[float, float]] = []
    for k in range(_CURVED_SLICE_SEGMENTS):
        phi = 2.0 * math.pi * k / _CURVED_SLICE_SEGMENTS
        s = (dz - r * vz * math.sin(phi)) / az
        if -half_length - 1e-12 <= s <= half_length + 1e-12:
            p = center + s * axis + r * (math.cos(phi) * u + math.sin(phi) * v)
            pts.append((float(p[0]), float(p[1])))

    # Add exact boundary points where the slice hits the end caps s = +-half_length
    for s_cap in (-half_length, half_length):
        sin_val = (dz - s_cap * az) / (r * vz)
        if abs(sin_val) <= 1.0:
            cos_val = math.sqrt(max(0.0, 1.0 - sin_val * sin_val))
            for sign in (-1.0, 1.0):
                p = center + s_cap * axis + r * (sign * cos_val * u + sin_val * v)
                pts.append((float(p[0]), float(p[1])))

    hull = _convex_hull_2d(pts)
    return _polygon_2d_area_centroid_inertia(hull)


def _slice_hemisphere_z(
    cap_center: np.ndarray,
    outward_axis: np.ndarray,
    r: float,
    z_wl: float,
) -> tuple[float, float, float, float, float, float]:
    """Horizontal cross-section moments of hemisphere `{|p - c| <= r, (p - c) . a >= 0}` at `z = z_wl`."""
    dz = z_wl - float(cap_center[2])
    if abs(dz) >= r:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
    r_slice = math.sqrt(max(0.0, r * r - dz * dz))
    if r_slice <= 1e-15:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    # Constraint on disk (x - cx, y - cy) of radius r_slice:
    # ax * dx + ay * dy + az * dz >= 0  =>  ax * dx + ay * dy >= -az * dz
    ax, ay, az = float(outward_axis[0]), float(outward_axis[1]), float(outward_axis[2])
    h_norm = math.hypot(ax, ay)
    if h_norm <= 1e-12:
        if az * dz >= -1e-12:
            return _disk_slice_moments(float(cap_center[0]), float(cap_center[1]), r_slice)
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    # Signed threshold along unit horizontal direction (ux, uy) = (ax, ay) / h_norm:
    # u >= u_min where u_min = -az * dz / h_norm
    u_min = -az * dz / h_norm
    if u_min <= -r_slice + 1e-14:
        return _disk_slice_moments(float(cap_center[0]), float(cap_center[1]), r_slice)
    if u_min >= r_slice - 1e-14:
        return 0.0, 0.0, 0.0, 0.0, 0.0, 0.0

    # Exact circular segment `{u^2 + v^2 <= r_slice^2, u >= u_min}` sampled finely on arc + chord
    ux, uy = ax / h_norm, ay / h_norm
    vx, vy = -uy, ux
    th_lim = math.acos(max(-1.0, min(1.0, u_min / r_slice)))
    cx, cy = float(cap_center[0]), float(cap_center[1])
    pts: list[tuple[float, float]] = []
    n_arc = max(16, _CURVED_SLICE_SEGMENTS)
    for k in range(n_arc + 1):
        th = -th_lim + (2.0 * th_lim) * (k / n_arc)
        u_val = r_slice * math.cos(th)
        v_val = r_slice * math.sin(th)
        pts.append((cx + u_val * ux + v_val * vx, cy + u_val * uy + v_val * vy))
    return _polygon_2d_area_centroid_inertia(pts)


def _geom_waterplane_slice(wg: _WorldGeom, z_wl: float) -> list[tuple[float, float, float, float, float, float]]:
    """Return one or more disjoint 2D slice contributions `(area, cx, cy, ixx, iyy, ixy)` at `z = z_wl`."""
    g = wg.geom
    c = wg.center
    r_mat = wg.rotation

    if g.kind == "box":
        hx, hy, hz = float(g.size[0]), float(g.size[1]), float(g.size[2])
        # Fast exact path for upright box (local Z aligned with world +-Z)
        if abs(float(r_mat[2, 2])) >= 1.0 - 1e-12:
            if abs(z_wl - float(c[2])) <= hz + 1e-12:
                return [
                    _rotated_rect_moments(
                        float(c[0]),
                        float(c[1]),
                        hx,
                        hy,
                        float(r_mat[0, 0]),
                        float(r_mat[1, 0]),
                    )
                ]
            return []
        signs = np.array(
            [[sx, sy, sz] for sx in (-1.0, 1.0) for sy in (-1.0, 1.0) for sz in (-1.0, 1.0)],
            dtype=np.float64,
        )
        half = np.array([hx, hy, hz], dtype=np.float64)
        corners = c + (signs * half) @ r_mat.T
        face_idx = (
            (0, 2, 3, 1),
            (4, 5, 7, 6),
            (0, 1, 5, 4),
            (2, 6, 7, 3),
            (0, 4, 6, 2),
            (1, 3, 7, 5),
        )
        faces_w = [corners[list(idx)] for idx in face_idx]
        poly = _slice_polyhedron_z(faces_w, z_wl)
        if not poly:
            return []
        return [_polygon_2d_area_centroid_inertia(poly)]

    if g.kind == "sphere":
        rad = float(g.size[0])
        dz = z_wl - float(c[2])
        if abs(dz) >= rad:
            return []
        r_slice = math.sqrt(max(0.0, rad * rad - dz * dz))
        return [_disk_slice_moments(float(c[0]), float(c[1]), r_slice)]

    if g.kind == "cylinder":
        rad, hl = float(g.size[0]), float(g.size[1])
        axis = r_mat[:, 2]
        axis = axis / float(np.linalg.norm(axis))
        return [_slice_cylinder_z(c, axis, rad, hl, z_wl)]

    if g.kind == "capsule":
        rad, hl = float(g.size[0]), float(g.size[1])
        if hl == 0.0:
            dz = z_wl - float(c[2])
            if abs(dz) >= rad:
                return []
            return [_disk_slice_moments(float(c[0]), float(c[1]), math.sqrt(max(0.0, rad * rad - dz * dz)))]
        axis = r_mat[:, 2]
        axis = axis / float(np.linalg.norm(axis))
        parts = [
            _slice_cylinder_z(c, axis, rad, hl, z_wl),
            _slice_hemisphere_z(c + hl * axis, axis, rad, z_wl),
            _slice_hemisphere_z(c - hl * axis, -axis, rad, z_wl),
        ]
        return [p for p in parts if p[0] > 1e-18]

    if g.kind == "convex":
        faces_w = [np.asarray(f, dtype=np.float64) @ r_mat.T + c for f in g.faces]
        poly = _slice_polyhedron_z(faces_w, z_wl)
        if not poly:
            return []
        return [_polygon_2d_area_centroid_inertia(poly)]

    raise HydrostaticsError(f"unsupported geom kind {g.kind!r}")


def _compute_waterplane(world_geoms: Sequence[_WorldGeom], z_wl: float) -> WaterplaneProperties | None:
    """Combine horizontal waterplane slices of all geoms via Steiner's parallel-axis theorem."""
    pieces: list[tuple[float, float, float, float, float, float]] = []
    for wg in world_geoms:
        for contrib in _geom_waterplane_slice(wg, z_wl):
            if contrib[0] > 1e-18:
                pieces.append(contrib)

    total_area = math.fsum(p[0] for p in pieces)
    if total_area <= 1e-15:
        return None

    x_cf = math.fsum(p[0] * p[1] for p in pieces) / total_area
    y_cf = math.fsum(p[0] * p[2] for p in pieces) / total_area

    ixx = math.fsum(p[3] + p[0] * (p[2] - y_cf) ** 2 for p in pieces)
    iyy = math.fsum(p[4] + p[0] * (p[1] - x_cf) ** 2 for p in pieces)
    ixy = math.fsum(p[5] + p[0] * (p[1] - x_cf) * (p[2] - y_cf) for p in pieces)

    avg = 0.5 * (ixx + iyy)
    rad = math.hypot(0.5 * (ixx - iyy), ixy)
    i_min = max(0.0, avg - rad)
    i_max = max(0.0, avg + rad)

    return WaterplaneProperties(
        waterline_z=float(z_wl),
        area=float(total_area),
        center_of_flotation=(float(x_cf), float(y_cf)),
        ixx=float(ixx),
        iyy=float(iyy),
        ixy=float(ixy),
        i_min=float(i_min),
        i_max=float(i_max),
    )


# ---------------------------------------------------------------------------
# Draft equilibrium solver (consistent with FL-03a submerged_composite)
# ---------------------------------------------------------------------------


def _make_unbounded_water(
    lo_xyz: np.ndarray,
    hi_xyz: np.ndarray,
    *,
    liquid_id: str,
    liquid_density: float,
    surface_elevation: float,
) -> WaterColumn:
    """Auxiliary wide/deep `WaterColumn` covering the full body footprint up to `surface_elevation`."""
    cx = 0.5 * (float(lo_xyz[0]) + float(hi_xyz[0]))
    cy = 0.5 * (float(lo_xyz[1]) + float(hi_xyz[1]))
    span_x = max(1.0, float(hi_xyz[0]) - float(lo_xyz[0]))
    span_y = max(1.0, float(hi_xyz[1]) - float(lo_xyz[1]))
    span_z = max(1.0, float(hi_xyz[2]) - float(lo_xyz[2]))
    margin = 4.0 * max(span_x, span_y, span_z)
    depth = max(1.0, (surface_elevation - float(lo_xyz[2])) + margin)
    return WaterColumn(
        id="__hydrostatics_aux__",
        liquid_id=liquid_id,
        density=liquid_density,
        x=cx,
        y=cy,
        yaw=0.0,
        length=span_x + 2.0 * margin,
        width=span_y + 2.0 * margin,
        surface_elevation=surface_elevation,
        depth=depth,
    )


def _solve_equilibrium_draft(
    buoy_geoms: Sequence[BuoyancyGeom],
    lo_xyz: np.ndarray,
    hi_xyz: np.ndarray,
    *,
    target_volume: float,
    liquid_id: str,
    liquid_density: float,
) -> tuple[float, float, Vec]:
    """Solve `V_sub(keel_z + T) = target_volume` for `T in [0, hull_height]` via bisection.

    Returns `(draft, submerged_volume, center_of_buoyancy)`.
    """
    keel_z = float(lo_xyz[2])
    hull_height = float(hi_xyz[2]) - keel_z

    def _eval(draft: float):
        col = _make_unbounded_water(
            lo_xyz,
            hi_xyz,
            liquid_id=liquid_id,
            liquid_density=liquid_density,
            surface_elevation=keel_z + draft,
        )
        return submerged_composite(col, buoy_geoms)

    lo = 0.0
    hi = hull_height
    sub_hi = _eval(hi)
    if target_volume >= sub_hi.volume * (1.0 - _EPS):
        assert sub_hi.center_of_buoyancy is not None
        return hull_height, sub_hi.volume, sub_hi.center_of_buoyancy

    sub_mid = sub_hi
    mid = 0.5 * (lo + hi)
    for _ in range(80):
        mid = 0.5 * (lo + hi)
        sub_mid = _eval(mid)
        if abs(sub_mid.volume - target_volume) <= 1e-13 * max(target_volume, sub_hi.volume):
            break
        if hi - lo <= 1e-13 * max(1.0, hull_height):
            break
        if sub_mid.volume < target_volume:
            lo = mid
        else:
            hi = mid

    if sub_mid.center_of_buoyancy is None:
        # Degenerate tiny target volume: evaluate slightly above zero draft
        sub_mid = _eval(max(mid, 1e-9 * max(1.0, hull_height)))
    assert sub_mid.center_of_buoyancy is not None
    return float(mid), float(sub_mid.volume), sub_mid.center_of_buoyancy


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def check_hydrostatics(
    geoms: Sequence[BuoyancyGeom],
    *,
    mass: float,
    center_of_mass: Vec,
    liquid_density: float,
    liquid_id: str = "declared",
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
    surface_elevation: float = 0.0,
    water_depth: float | None = None,
) -> HydrostaticCheck:
    """Run L0 hydrostatic floatation and initial metacentric stability check on proxy geoms.

    - `geoms`: collision proxy geoms of the rigid body/assembly in the body frame.
    - `mass`: total rigid mass [kg] (> 0).
    - `center_of_mass`: world-frame Center of Gravity `(x, y, z)` [m].
    - `liquid_density`: liquid density [kg/m^3] (> 0), from `load_liquid` or user-declared liquid.
    - `surface_elevation`: world Z [m] of the water surface (used for `equilibrium_heave_offset`).
    - `water_depth`: optional water depth [m] (> 0); if equilibrium draft exceeds depth, emits a grounding warning.
    """
    if not geoms:
        raise HydrostaticsError("at least one proxy geom is required for hydrostatics check")
    if not (math.isfinite(mass) and mass > 0.0):
        raise HydrostaticsError(f"mass must be finite and > 0, got {mass}")
    if not (math.isfinite(liquid_density) and liquid_density > 0.0):
        raise HydrostaticsError(f"liquid_density must be finite and > 0, got {liquid_density}")
    if not math.isfinite(surface_elevation):
        raise HydrostaticsError(f"surface_elevation must be finite, got {surface_elevation}")
    if water_depth is not None and not (math.isfinite(water_depth) and water_depth > 0.0):
        raise HydrostaticsError(f"water_depth must be finite and > 0, got {water_depth}")

    cog: Vec = (float(center_of_mass[0]), float(center_of_mass[1]), float(center_of_mass[2]))
    if not all(math.isfinite(v) for v in cog):
        raise HydrostaticsError(f"center_of_mass must be finite, got {center_of_mass}")

    world_geoms, buoy_geoms = _place_geoms_in_world(geoms, body_pos=body_pos, body_rot=body_rot)

    total_volume = math.fsum(_geom_volume(wg) for wg in world_geoms)
    if total_volume <= 1e-15:
        raise HydrostaticsError("total proxy volume must be > 0")

    aabbs = [_geom_aabb(wg) for wg in world_geoms]
    lo_xyz = np.min(np.vstack([a[0] for a in aabbs]), axis=0)
    hi_xyz = np.max(np.vstack([a[1] for a in aabbs]), axis=0)
    keel_z = float(lo_xyz[2])
    deck_z = float(hi_xyz[2])
    hull_height = deck_z - keel_z
    if hull_height <= 1e-15:
        raise HydrostaticsError("hull height must be > 0")

    mean_density = mass / total_volume
    density_ratio = mean_density / liquid_density
    required_volume = mass / liquid_density
    reserve_volume = max(0.0, total_volume - required_volume)
    reserve_ratio = (total_volume - required_volume) / total_volume
    kg = cog[2] - keel_z

    warnings: list[HydrostaticWarning] = []

    # Case 1: Sinks (mean density strictly exceeds liquid density)
    if density_ratio > 1.0 + _EPS:
        full_water = _make_unbounded_water(
            lo_xyz,
            hi_xyz,
            liquid_id=liquid_id,
            liquid_density=liquid_density,
            surface_elevation=deck_z + 1.0,
        )
        sub_full = submerged_composite(full_water, buoy_geoms)
        assert sub_full.center_of_buoyancy is not None
        cob = sub_full.center_of_buoyancy
        kb = cob[2] - keel_z
        gm_submerged = kb - kg  # BM = 0 when fully submerged (no waterplane)
        horiz_offset = (cob[0] - cog[0], cob[1] - cog[1])

        warnings.append(
            HydrostaticWarning(
                code="sinks",
                severity="warning",
                headline=WARNING_SINKS,
                message=(
                    f"{WARNING_SINKS}: 평균 밀도 {mean_density:.1f} kg/m³가 액체 밀도 "
                    f"{liquid_density:.1f} kg/m³보다 큽니다(밀도비 {density_ratio:.3f}). "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )
        return HydrostaticCheck(
            mass=float(mass),
            total_volume=float(total_volume),
            mean_density=float(mean_density),
            liquid_id=liquid_id,
            liquid_density=float(liquid_density),
            density_ratio=float(density_ratio),
            floats=False,
            initially_stable=False,
            status="sinks",
            keel_z=keel_z,
            deck_z=deck_z,
            hull_height=hull_height,
            equilibrium_draft=None,
            freeboard=None,
            waterline_z=None,
            equilibrium_heave_offset=None,
            displaced_volume=float(total_volume),
            reserve_buoyancy_volume=0.0,
            reserve_buoyancy_ratio=float(reserve_ratio),
            water_depth=water_depth,
            surface_elevation=float(surface_elevation),
            center_of_gravity=cog,
            center_of_buoyancy=cob,
            kg=float(kg),
            kb=float(kb),
            horizontal_cob_offset=horiz_offset,
            waterplane=None,
            bm_roll=0.0,
            bm_pitch=0.0,
            bm_min=0.0,
            bm_max=0.0,
            gm_roll=float(gm_submerged),
            gm_pitch=float(gm_submerged),
            gm_min=float(gm_submerged),
            gm_max=float(gm_submerged),
            warnings=tuple(warnings),
        )

    # Case 2: Neutrally buoyant or floating
    is_neutral_buoyancy = density_ratio >= 1.0 - _EPS
    if is_neutral_buoyancy:
        draft = hull_height
        freeboard = 0.0
        wl_z = deck_z
        full_water = _make_unbounded_water(
            lo_xyz,
            hi_xyz,
            liquid_id=liquid_id,
            liquid_density=liquid_density,
            surface_elevation=deck_z + 1.0,
        )
        sub_eq = submerged_composite(full_water, buoy_geoms)
        assert sub_eq.center_of_buoyancy is not None
        displaced_vol = sub_eq.volume
        cob = sub_eq.center_of_buoyancy
        wp = None
        warnings.append(
            HydrostaticWarning(
                code="zero_freeboard",
                severity="caution",
                headline=WARNING_ZERO_FREEBOARD,
                message=(
                    f"{WARNING_ZERO_FREEBOARD}: 평균 밀도({mean_density:.1f} kg/m³)와 액체 밀도"
                    f"({liquid_density:.1f} kg/m³)가 같아 예비 부력과 여유 건현이 0입니다. "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )
    else:
        draft, displaced_vol, cob = _solve_equilibrium_draft(
            buoy_geoms,
            lo_xyz,
            hi_xyz,
            target_volume=required_volume,
            liquid_id=liquid_id,
            liquid_density=liquid_density,
        )
        freeboard = max(0.0, hull_height - draft)
        wl_z = keel_z + draft
        wp = _compute_waterplane(world_geoms, wl_z)

    kb = cob[2] - keel_z
    horiz_offset = (cob[0] - cog[0], cob[1] - cog[1])
    heave_offset = float(surface_elevation) - wl_z

    if wp is not None and displaced_vol > 1e-15:
        bm_roll = wp.ixx / displaced_vol
        bm_pitch = wp.iyy / displaced_vol
        bm_min = wp.i_min / displaced_vol
        bm_max = wp.i_max / displaced_vol
    else:
        bm_roll = 0.0
        bm_pitch = 0.0
        bm_min = 0.0
        bm_max = 0.0

    gm_roll = kb + bm_roll - kg
    gm_pitch = kb + bm_pitch - kg
    gm_min = kb + bm_min - kg
    gm_max = kb + bm_max - kg

    if gm_min < -_GM_TOL:
        initially_stable = False
        status: FloatStatus = "floats_unstable"
        warnings.append(
            HydrostaticWarning(
                code="capsize_risk",
                severity="warning",
                headline=WARNING_CAPSIZE,
                message=(
                    f"{WARNING_CAPSIZE}: 최소 메타센터 높이 GM = {gm_min:.4f} m < 0 "
                    f"(KB={kb:.4f} m, BM_min={bm_min:.4f} m, KG={kg:.4f} m). "
                    f"무게중심이 메타센터보다 높아 작은 기울기에서도 복원 모멘트가 생기지 않습니다. "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )
    elif gm_min <= _GM_TOL:
        initially_stable = False
        status = "floats_neutral"
        warnings.append(
            HydrostaticWarning(
                code="neutral_stability",
                severity="caution",
                headline=WARNING_NEUTRAL_STABILITY,
                message=(
                    f"{WARNING_NEUTRAL_STABILITY}: 최소 메타센터 높이 GM = {gm_min:.4f} m ≈ 0 "
                    f"(KB={kb:.4f} m, BM_min={bm_min:.4f} m, KG={kg:.4f} m). "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )
    else:
        initially_stable = True
        status = "floats_stable"

    if water_depth is not None and draft > water_depth + _EPS:
        warnings.append(
            HydrostaticWarning(
                code="grounding",
                severity="caution",
                headline=WARNING_GROUNDING,
                message=(
                    f"{WARNING_GROUNDING}: 평형 흘수 {draft:.4f} m가 수심 {water_depth:.4f} m보다 큽니다. "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )

    char_span = max(
        1e-6,
        float(hi_xyz[0] - lo_xyz[0]),
        float(hi_xyz[1] - lo_xyz[1]),
        hull_height,
    )
    if math.hypot(horiz_offset[0], horiz_offset[1]) > _TRIM_OFFSET_REL_TOL * char_span:
        warnings.append(
            HydrostaticWarning(
                code="trim_offset",
                severity="caution",
                headline=WARNING_TRIM_OFFSET,
                message=(
                    f"{WARNING_TRIM_OFFSET}: 수평 편차 dx={horiz_offset[0]:.4f} m, dy={horiz_offset[1]:.4f} m. "
                    f"[{HYDROSTATICS_GRADE_LABEL}]"
                ),
            )
        )

    return HydrostaticCheck(
        mass=float(mass),
        total_volume=float(total_volume),
        mean_density=float(mean_density),
        liquid_id=liquid_id,
        liquid_density=float(liquid_density),
        density_ratio=float(density_ratio),
        floats=True,
        initially_stable=initially_stable,
        status=status,
        keel_z=keel_z,
        deck_z=deck_z,
        hull_height=hull_height,
        equilibrium_draft=float(draft),
        freeboard=float(freeboard),
        waterline_z=float(wl_z),
        equilibrium_heave_offset=float(heave_offset),
        displaced_volume=float(displaced_vol),
        reserve_buoyancy_volume=float(reserve_volume),
        reserve_buoyancy_ratio=float(reserve_ratio),
        water_depth=water_depth,
        surface_elevation=float(surface_elevation),
        center_of_gravity=cog,
        center_of_buoyancy=cob,
        kg=float(kg),
        kb=float(kb),
        horizontal_cob_offset=horiz_offset,
        waterplane=wp,
        bm_roll=float(bm_roll),
        bm_pitch=float(bm_pitch),
        bm_min=float(bm_min),
        bm_max=float(bm_max),
        gm_roll=float(gm_roll),
        gm_pitch=float(gm_pitch),
        gm_min=float(gm_min),
        gm_max=float(gm_max),
        warnings=tuple(warnings),
    )


def hydrostatics(
    tree: BodyTree,
    *,
    water: WaterColumn | Any | None = None,
    liquid_id: str | None = None,
    liquid_density: float | None = None,
    surface_elevation: float | None = None,
    water_depth: float | None = None,
    liquids_directory: Path | None = None,
) -> HydrostaticCheck:
    """Run L0 hydrostatic floatation and initial stability check on a compiled `BodyTree`.

    Every joint is held at its stored coordinate (0) and the assembly is treated as one rigid body
    (the same L0 convention as `statics.tipover`).

    Liquid resolution order (no hardcoded water density):
    1. `water` (`WaterColumn` or FL-02b `WaterBody`-like object),
    2. `liquid_id` resolved via `kinetra_core.load_liquid(liquid_id)`,
    3. explicit `liquid_density` (e.g. a user-declared liquid from FL-02c),
    4. `tree.water_bodies[0]` if attached to the compiled tree.
    """
    resolved_water: WaterColumn | None = None
    if water is not None:
        resolved_water = (
            water
            if isinstance(water, WaterColumn)
            else water_column_from_water_body(water, density=liquid_density, liquids_directory=liquids_directory)
        )
    elif liquid_id is None and liquid_density is None:
        tree_waters = getattr(tree, "water_bodies", ())
        if tree_waters:
            first = tree_waters[0]
            resolved_water = (
                first
                if isinstance(first, WaterColumn)
                else water_column_from_water_body(first, liquids_directory=liquids_directory)
            )

    if resolved_water is not None:
        eff_liquid_id = resolved_water.liquid_id
        eff_density = resolved_water.density if liquid_density is None else float(liquid_density)
        eff_surface = resolved_water.surface_elevation if surface_elevation is None else float(surface_elevation)
        eff_depth = resolved_water.depth if water_depth is None else float(water_depth)
    elif liquid_id is not None:
        eff_liquid_id = str(liquid_id)
        eff_density = (
            float(load_liquid(eff_liquid_id, directory=liquids_directory).density.value)
            if liquid_density is None
            else float(liquid_density)
        )
        eff_surface = 0.0 if surface_elevation is None else float(surface_elevation)
        eff_depth = water_depth
    elif liquid_density is not None:
        eff_liquid_id = "declared"
        eff_density = float(liquid_density)
        eff_surface = 0.0 if surface_elevation is None else float(surface_elevation)
        eff_depth = water_depth
    else:
        raise HydrostaticsError(
            "a liquid reference is required: provide `water`, `liquid_id`, or `liquid_density`"
        )

    if not tree.bodies:
        raise HydrostaticsError("BodyTree has no bodies")

    frames = {inst.instance: (inst.position, inst.orientation) for inst in tree.instances}
    weighted_com: list[tuple[float, Vec]] = []
    world_buoy_geoms: list[BuoyancyGeom] = []

    for body in tree.bodies:
        tb, qb = frames[body.id]
        rb = rot(qb)
        com_w = vadd(mv(rb, body.com), tb)
        weighted_com.append((body.mass, com_w))
        for g in body.geoms:
            bg = BuoyancyGeom.from_body_geom(g)
            g_pos_w = vadd(mv(rb, bg.pos), tb)
            g_quat_w = qmul(qb, bg.quat)
            world_buoy_geoms.append(
                BuoyancyGeom(
                    name=bg.name,
                    kind=bg.kind,
                    size=bg.size,
                    pos=g_pos_w,
                    quat=g_quat_w,
                    faces=bg.faces,
                )
            )

    total_mass = math.fsum(m for m, _ in weighted_com)
    if total_mass <= 0.0:
        raise HydrostaticsError(f"total assembly mass must be > 0, got {total_mass}")
    com_total: Vec = (
        math.fsum(m * c[0] for m, c in weighted_com) / total_mass,
        math.fsum(m * c[1] for m, c in weighted_com) / total_mass,
        math.fsum(m * c[2] for m, c in weighted_com) / total_mass,
    )

    return check_hydrostatics(
        world_buoy_geoms,
        mass=total_mass,
        center_of_mass=com_total,
        liquid_density=eff_density,
        liquid_id=eff_liquid_id,
        surface_elevation=eff_surface,
        water_depth=eff_depth,
    )


__all__ = [
    "HYDROSTATICS_ASSUMPTIONS",
    "HYDROSTATICS_GRADE",
    "HYDROSTATICS_GRADE_LABEL",
    "HYDROSTATICS_LABEL",
    "HYDROSTATICS_OUT_OF_SCOPE",
    "WARNING_CAPSIZE",
    "WARNING_GROUNDING",
    "WARNING_NEUTRAL_STABILITY",
    "WARNING_SINKS",
    "WARNING_TRIM_OFFSET",
    "WARNING_ZERO_FREEBOARD",
    "FloatStatus",
    "HydrostaticCheck",
    "HydrostaticWarning",
    "HydrostaticsError",
    "WarningCode",
    "WarningSeverity",
    "WaterplaneProperties",
    "check_hydrostatics",
    "hydrostatics",
]
