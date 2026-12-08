"""Procedural terrain and public DEM heightfield package (M-04, #242).

Single heightfield source of truth for both physics (MuJoCo ``<hfield>``) and visual
rendering (indexed triangle mesh using the exact same diagonal split as MuJoCo), so
collision and visual surfaces share identical elevations up to float32 storage precision.

Exports:
    - Specs & provenance:
        ``TerrainLicenseStatus``, ``DemProvenance``, ``ProceduralNoiseSpec``,
        ``SlopeRampFeature``, ``ProceduralTerrainSpec``, ``DemImportSpec``
    - Core grid & sampling:
        ``TerrainHeightfield``, ``TerrainSample``, ``TerrainMesh``,
        ``TerrainHfieldAsset``
    - Generators & loaders:
        ``generate_procedural_terrain``, ``sample_fractal_noise``,
        ``load_dem_ascii_grid``, ``load_dem_array``, ``blend_dem_with_procedural``
    - Physics & visual projection:
        ``build_terrain_mesh``, ``compile_terrain_hfield``,
        ``terrain_hfield_mjcf_fragments``, ``verify_physics_visual_parity``
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from typing import Any, Literal, Sequence
from xml.sax.saxutils import quoteattr

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core.provenance import Badge, Provenance, Source
from kinetra_core.spdx import SpdxError, check_spdx

TERRAIN_HFIELD_PREFIX = "__kinetra_terrain_"
"""Prefix for compiled MuJoCo ``<hfield>`` asset and world geom names."""

DEFAULT_HFIELD_BASE_Z_M = 1.0
"""Default MuJoCo hfield base slab thickness [m] below the minimum elevation."""

MAX_ALLOWED_TERRAIN_GRID_CELLS = 4096 * 4096
"""Safety upper bound on total heightfield vertices to prevent accidental OOM."""

Vec2 = tuple[float, float]
Vec3 = tuple[float, float, float]


# ---------------------------------------------------------------------------
# Provenance & specification models (V5 clean provenance + honest licensing)
# ---------------------------------------------------------------------------


class DemProvenance(BaseModel):
    """Provenance and license verification metadata for a public DEM dataset (V5).

    Every imported DEM must carry a verified SPDX license expression from Kinetra's
    allowlist (`kinetra_core.spdx.check_spdx`, which rejects NC/NOASSERTION/NONE/UNKNOWN
    and requires ``LicenseRef 사유: <reason>`` for ``LicenseRef-*`` expressions), a
    source URL or locator, and explicit vertical/horizontal datum notes.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    dataset_id: str = Field(min_length=1, max_length=128)
    title: str = Field(min_length=1, max_length=300)
    badge: Literal[Badge.CITE, Badge.DECLARED] = Badge.CITE
    source: Source
    vertical_datum: str = Field(default="local_meters", min_length=1, max_length=120)
    horizontal_crs: str = Field(default="local_cartesian_m", min_length=1, max_length=120)
    terms_verified: bool = Field(
        default=False,
        description="True only after confirming public DEM redistribution/commercial usage terms.",
    )
    resolution_m: float | None = Field(default=None, gt=0.0, allow_inf_nan=False)

    @model_validator(mode="after")
    def _validate_provenance(self) -> "DemProvenance":
        # Reuse Provenance validation rules (cite requires locator/url, license only on cite, etc.)
        Provenance(badge=self.badge, source=self.source)
        if self.badge is Badge.CITE:
            if not self.source.license:
                raise ValueError(
                    "public DEM with badge='cite' requires an explicit SPDX source.license"
                )
            try:
                check_spdx(self.source.license, notes=self.source.ref)
            except SpdxError as exc:
                raise ValueError(f"DEM license rejected: {exc}") from None
            if not self.terms_verified:
                raise ValueError(
                    "public DEM usage terms must be verified (terms_verified=True) before loading"
                )
        return self


class ProceduralNoiseSpec(BaseModel):
    """Seeded multi-octave fractal gradient noise specification (deterministic)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    seed: int = Field(ge=0, le=2**32 - 1, description="32-bit unsigned deterministic seed")
    octaves: int = Field(default=4, ge=1, le=12)
    base_wavelength_m: float = Field(default=20.0, gt=0.0, allow_inf_nan=False)
    amplitude_m: float = Field(default=1.5, ge=0.0, allow_inf_nan=False)
    lacunarity: float = Field(default=2.0, gt=1.0, le=8.0, allow_inf_nan=False)
    persistence: float = Field(default=0.5, gt=0.0, lt=1.0, allow_inf_nan=False)
    ridge_weight: float = Field(
        default=0.0,
        ge=0.0,
        le=1.0,
        allow_inf_nan=False,
        description="0 = standard fBm, 1 = ridged multifractal, intermediate = linear blend.",
    )


class SlopeRampFeature(BaseModel):
    """Analytic slope/ramp feature layered onto a procedural or DEM terrain.

    Footprint is a rectangle of ``length_m`` (along local +x) by ``width_m`` (along local y)
    centred at ``(center_x_m, center_y_m)`` and rotated by ``yaw_rad`` counter-clockwise about +Z.
    Within the footprint, height increases linearly from ``base_height_m`` at ``local_x = -length_m/2``
    at slope ``tan(incline_rad)`` up to ``base_height_m + length_m * tan(incline_rad)`` at
    ``local_x = +length_m/2``. Outside the footprint, an optional cosine feather of width
    ``blend_margin_m`` blends smoothly back to zero.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(min_length=1, max_length=64)
    center_x_m: float = Field(default=0.0, allow_inf_nan=False)
    center_y_m: float = Field(default=0.0, allow_inf_nan=False)
    yaw_rad: float = Field(default=0.0, allow_inf_nan=False)
    length_m: float = Field(gt=0.0, allow_inf_nan=False)
    width_m: float = Field(gt=0.0, allow_inf_nan=False)
    incline_rad: float = Field(gt=-math.pi / 2, lt=math.pi / 2, allow_inf_nan=False)
    base_height_m: float = Field(default=0.0, allow_inf_nan=False)
    blend_margin_m: float = Field(default=0.0, ge=0.0, allow_inf_nan=False)
    mode: Literal["add", "max", "replace"] = "add"


class ProceduralTerrainSpec(BaseModel):
    """Complete deterministic specification for a procedural heightfield."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(default="procedural", min_length=1, max_length=64)
    rows: int = Field(ge=2, le=4096)
    cols: int = Field(ge=2, le=4096)
    x_min_m: float = Field(allow_inf_nan=False)
    x_max_m: float = Field(allow_inf_nan=False)
    y_min_m: float = Field(allow_inf_nan=False)
    y_max_m: float = Field(allow_inf_nan=False)
    base_elevation_m: float = Field(default=0.0, allow_inf_nan=False)
    global_slope_x: float = Field(
        default=0.0,
        allow_inf_nan=False,
        description="Global constant slope dz/dx [m/m] anchored at footprint centre.",
    )
    global_slope_y: float = Field(
        default=0.0,
        allow_inf_nan=False,
        description="Global constant slope dz/dy [m/m] anchored at footprint centre.",
    )
    noise: ProceduralNoiseSpec | None = None
    ramps: tuple[SlopeRampFeature, ...] = ()
    badge: Literal[Badge.DECLARED, Badge.DEFAULT] = Badge.DECLARED
    source: Source = Field(
        default_factory=lambda: Source(
            ref="Kinetra M-04 deterministic procedural terrain generator",
            locator="kinetra_engine.compiler.terrain_field",
        )
    )

    @model_validator(mode="after")
    def _check_bounds(self) -> "ProceduralTerrainSpec":
        if self.x_max_m <= self.x_min_m:
            raise ValueError("x_max_m must be strictly greater than x_min_m")
        if self.y_max_m <= self.y_min_m:
            raise ValueError("y_max_m must be strictly greater than y_min_m")
        if self.rows * self.cols > MAX_ALLOWED_TERRAIN_GRID_CELLS:
            raise ValueError(
                f"terrain grid too large ({self.rows}x{self.cols} > {MAX_ALLOWED_TERRAIN_GRID_CELLS})"
            )
        ramp_ids = [r.id for r in self.ramps]
        if len(set(ramp_ids)) != len(ramp_ids):
            raise ValueError("duplicate ramp feature id")
        return self


# ---------------------------------------------------------------------------
# Deterministic 2D seeded gradient noise (pure NumPy, cross-platform identical)
# ---------------------------------------------------------------------------


def _hash_grid_2d(ix: np.ndarray, iy: np.ndarray, seed: int) -> np.ndarray:
    """Deterministic SplitMix-inspired integer hash for 2D lattice coordinates -> uint32."""
    # Use int64 arithmetic masked to 32-bit unsigned so results are identical across platforms.
    h = (
        (ix.astype(np.int64) * 374761393)
        ^ (iy.astype(np.int64) * 668265263)
        ^ (np.int64(seed) * 1442695041)
    ) & 0xFFFFFFFF
    h = ((h ^ (h >> 13)) * 1274126177) & 0xFFFFFFFF
    h = (h ^ (h >> 16)) & 0xFFFFFFFF
    return h


# 16 evenly spaced unit gradient vectors around the circle (table indexed by hash & 15).
_GRAD_ANGLES = np.linspace(0.0, 2.0 * math.pi, 16, endpoint=False, dtype=np.float64)
_GRAD_X = np.cos(_GRAD_ANGLES)
_GRAD_Y = np.sin(_GRAD_ANGLES)


def _fade(t: np.ndarray) -> np.ndarray:
    """Perlin quintic smoothstep: 6 t^5 - 15 t^4 + 10 t^3 (C2-continuous)."""
    return t * t * t * (t * (t * 6.0 - 15.0) + 10.0)


def _gradient_noise_2d(x: np.ndarray, y: np.ndarray, seed: int) -> np.ndarray:
    """Single-octave 2D Perlin-style gradient noise in approximately [-1, 1]."""
    x0 = np.floor(x).astype(np.int64)
    y0 = np.floor(y).astype(np.int64)
    fx = x - x0
    fy = y - y0

    u = _fade(fx)
    v = _fade(fy)

    h00 = _hash_grid_2d(x0, y0, seed) & 15
    h10 = _hash_grid_2d(x0 + 1, y0, seed) & 15
    h01 = _hash_grid_2d(x0, y0 + 1, seed) & 15
    h11 = _hash_grid_2d(x0 + 1, y0 + 1, seed) & 15

    d00 = _GRAD_X[h00] * fx + _GRAD_Y[h00] * fy
    d10 = _GRAD_X[h10] * (fx - 1.0) + _GRAD_Y[h10] * fy
    d01 = _GRAD_X[h01] * fx + _GRAD_Y[h01] * (fy - 1.0)
    d11 = _GRAD_X[h11] * (fx - 1.0) + _GRAD_Y[h11] * (fy - 1.0)

    nx0 = d00 + u * (d10 - d00)
    nx1 = d01 + u * (d11 - d01)
    # Scale by sqrt(2) so theoretical peak magnitude is 1.0
    return (nx0 + v * (nx1 - nx0)) * math.sqrt(2.0)


def sample_fractal_noise(
    x: np.ndarray,
    y: np.ndarray,
    spec: ProceduralNoiseSpec,
) -> np.ndarray:
    """Evaluate deterministic multi-octave fractal noise at world coordinates ``(x, y)`` [m].

    Returns an array of elevations [m] with the broadcast shape of ``(x, y)``.
    Normalized by total octave weight so output magnitude stays bounded by ``amplitude_m``.
    """
    x_arr = np.asarray(x, dtype=np.float64)
    y_arr = np.asarray(y, dtype=np.float64)
    if spec.amplitude_m == 0.0:
        return np.zeros(np.broadcast_shapes(x_arr.shape, y_arr.shape), dtype=np.float64)

    total = np.zeros(np.broadcast_shapes(x_arr.shape, y_arr.shape), dtype=np.float64)
    freq = 1.0 / spec.base_wavelength_m
    amp = 1.0
    norm = 0.0

    for octave in range(spec.octaves):
        octave_seed = (spec.seed + octave * 1013904223) & 0xFFFFFFFF
        raw = _gradient_noise_2d(x_arr * freq, y_arr * freq, octave_seed)
        if spec.ridge_weight > 0.0:
            ridged = 1.0 - 2.0 * np.abs(raw)
            val = (1.0 - spec.ridge_weight) * raw + spec.ridge_weight * ridged
        else:
            val = raw
        total += amp * val
        norm += amp
        freq *= spec.lacunarity
        amp *= spec.persistence

    return (total / norm) * spec.amplitude_m


def _eval_ramp_feature(x: np.ndarray, y: np.ndarray, feature: SlopeRampFeature) -> tuple[np.ndarray, np.ndarray]:
    """Return ``(elevation_m, weight)`` for a ``SlopeRampFeature`` over coordinates ``(x, y)``.

    ``weight`` is 1.0 inside the rectangle, smoothly cosine-feathered to 0.0 over ``blend_margin_m``,
    and 0.0 outside.
    """
    dx = x - feature.center_x_m
    dy = y - feature.center_y_m
    c = math.cos(feature.yaw_rad)
    s = math.sin(feature.yaw_rad)
    lx = c * dx + s * dy
    ly = -s * dx + c * dy

    half_l = feature.length_m / 2.0
    half_w = feature.width_m / 2.0

    ox = np.maximum(np.abs(lx) - half_l, 0.0)
    oy = np.maximum(np.abs(ly) - half_w, 0.0)
    dist = np.hypot(ox, oy)

    if feature.blend_margin_m > 0.0:
        t = np.clip(dist / feature.blend_margin_m, 0.0, 1.0)
        weight = 0.5 * (1.0 + np.cos(math.pi * t))
    else:
        weight = (dist == 0.0).astype(np.float64)

    clamped_lx = np.clip(lx, -half_l, half_l)
    run = clamped_lx + half_l  # 0 at low end (-half_l), length_m at high end (+half_l)
    ramp_z = feature.base_height_m + run * math.tan(feature.incline_rad)
    return ramp_z, weight


# ---------------------------------------------------------------------------
# Heightfield container, exact triangle interpolation, normals & slope
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TerrainSample:
    """Single-point terrain query result at world ``(x, y)``."""

    x_m: float
    y_m: float
    height_m: float
    normal: Vec3
    slope_rad: float
    in_bounds: bool


@dataclass(frozen=True)
class TerrainMesh:
    """Visual indexed triangle mesh with the exact triangulation of MuJoCo's ``<hfield>``.

    ``vertices`` has shape ``(rows * cols, 3)`` (float64 world coordinates ``(x, y, z)`` [m]),
    ``normals`` has shape ``(rows * cols, 3)`` (unit vertex normals),
    ``indices`` has shape ``(2 * (rows - 1) * (cols - 1), 3)`` (CCW triangles facing +Z).
    """

    vertices: np.ndarray
    normals: np.ndarray
    indices: np.ndarray
    content_hash: str


@dataclass(frozen=True)
class TerrainHfieldAsset:
    """Compiled MuJoCo ``<hfield>`` asset + static world ``<geom>`` representation.

    Coordinate convention verified against MuJoCo 4.0.0:
      - ``size = (radius_x, radius_y, elevation_z, base_z)``
      - ``pos = (center_x, center_y, z_min)``
      - ``xml_elevations`` stores rows flipped in Y (row 0 = ``y_max``, row ``rows - 1`` = ``y_min``)
        and normalized to ``[0, 1]`` (or all ``0.0`` when terrain is completely flat) so MuJoCo's
        internal ``z = pos_z + elevation_z * hfield_data`` matches the visual mesh verbatim.
    """

    terrain_id: str
    asset_name: str
    geom_name: str
    nrow: int
    ncol: int
    size: tuple[float, float, float, float]
    pos: Vec3
    z_min_m: float
    z_max_m: float
    is_flat: bool
    xml_elevations: np.ndarray  # shape (nrow, ncol), row 0 = y_max, normalized [0, 1]
    content_hash: str


class TerrainHeightfield:
    """Immutable 2D regular heightfield grid in world Cartesian coordinates (+Z up).

    Grid indexing convention:
      - ``heights`` has shape ``(rows, cols)``, dtype ``float64``.
      - Row ``r`` maps to ``y = y_min_m + r * dy`` (``r = 0`` at ``y_min_m``, ``r = rows - 1`` at ``y_max_m``).
      - Col ``c`` maps to ``x = x_min_m + c * dx`` (``c = 0`` at ``x_min_m``, ``c = cols - 1`` at ``x_max_m``).
      - Each cell ``[c, c+1] x [r, r+1]`` is split into two triangles along the diagonal
        ``(c, r) -- (c+1, r+1)`` (lower-right triangle ``fu >= fv``, upper-left triangle ``fu < fv``),
        which matches MuJoCo 4.0.0's ``mju_rayHfield`` and ``mj_collideHfield`` triangulation.
    """

    def __init__(
        self,
        *,
        terrain_id: str,
        heights: np.ndarray,
        x_min_m: float,
        x_max_m: float,
        y_min_m: float,
        y_max_m: float,
        kind: Literal["procedural", "dem", "hybrid"],
        badge: Badge,
        source: Source,
        dem_provenance: DemProvenance | None = None,
        seed: int | None = None,
    ) -> None:
        arr = np.asarray(heights, dtype=np.float64)
        if arr.ndim != 2:
            raise ValueError(f"heights must be a 2D array, got shape {arr.shape}")
        rows, cols = arr.shape
        if rows < 2 or cols < 2:
            raise ValueError(f"heightfield must be at least 2x2, got {rows}x{cols}")
        if rows * cols > MAX_ALLOWED_TERRAIN_GRID_CELLS:
            raise ValueError(
                f"heightfield too large ({rows}x{cols} > {MAX_ALLOWED_TERRAIN_GRID_CELLS})"
            )
        if not np.all(np.isfinite(arr)):
            raise ValueError("heightfield contains NaN or infinite elevation values")
        if not (math.isfinite(x_min_m) and math.isfinite(x_max_m) and x_max_m > x_min_m):
            raise ValueError("x_max_m must be finite and strictly greater than x_min_m")
        if not (math.isfinite(y_min_m) and math.isfinite(y_max_m) and y_max_m > y_min_m):
            raise ValueError("y_max_m must be finite and strictly greater than y_min_m")
        if not terrain_id or not terrain_id.strip():
            raise ValueError("terrain_id must be non-empty")

        # Validate provenance strictly (V5)
        Provenance(badge=badge, source=source)

        copied = np.array(arr, dtype=np.float64, copy=True)
        copied.setflags(write=False)

        self._terrain_id = terrain_id
        self._heights = copied
        self._rows = rows
        self._cols = cols
        self._x_min = float(x_min_m)
        self._x_max = float(x_max_m)
        self._y_min = float(y_min_m)
        self._y_max = float(y_max_m)
        self._dx = (self._x_max - self._x_min) / (cols - 1)
        self._dy = (self._y_max - self._y_min) / (rows - 1)
        self._kind = kind
        self._badge = badge
        self._source = source
        self._dem_provenance = dem_provenance
        self._seed = seed
        self._hash = self._compute_hash()

    def _compute_hash(self) -> str:
        h = hashlib.sha256()
        h.update(self._terrain_id.encode("utf-8"))
        h.update(f"|{self._rows}x{self._cols}|{self._x_min!r}|{self._x_max!r}|{self._y_min!r}|{self._y_max!r}|".encode("utf-8"))
        # Canonicalize -0.0 -> +0.0 before hashing for byte-identical determinism
        canonical = np.ascontiguousarray(self._heights + 0.0, dtype="<f8")
        h.update(canonical.tobytes())
        return h.hexdigest()

    @property
    def terrain_id(self) -> str:
        return self._terrain_id

    @property
    def heights(self) -> np.ndarray:
        """Read-only ``(rows, cols)`` float64 elevation array [m] (row 0 = ``y_min_m``)."""
        return self._heights

    @property
    def rows(self) -> int:
        return self._rows

    @property
    def cols(self) -> int:
        return self._cols

    @property
    def x_min_m(self) -> float:
        return self._x_min

    @property
    def x_max_m(self) -> float:
        return self._x_max

    @property
    def y_min_m(self) -> float:
        return self._y_min

    @property
    def y_max_m(self) -> float:
        return self._y_max

    @property
    def dx_m(self) -> float:
        return self._dx

    @property
    def dy_m(self) -> float:
        return self._dy

    @property
    def center_x_m(self) -> float:
        return 0.5 * (self._x_min + self._x_max)

    @property
    def center_y_m(self) -> float:
        return 0.5 * (self._y_min + self._y_max)

    @property
    def radius_x_m(self) -> float:
        return 0.5 * (self._x_max - self._x_min)

    @property
    def radius_y_m(self) -> float:
        return 0.5 * (self._y_max - self._y_min)

    @property
    def z_min_m(self) -> float:
        return float(np.min(self._heights))

    @property
    def z_max_m(self) -> float:
        return float(np.max(self._heights))

    @property
    def kind(self) -> Literal["procedural", "dem", "hybrid"]:
        return self._kind

    @property
    def badge(self) -> Badge:
        return self._badge

    @property
    def source(self) -> Source:
        return self._source

    @property
    def dem_provenance(self) -> DemProvenance | None:
        return self._dem_provenance

    @property
    def seed(self) -> int | None:
        return self._seed

    @property
    def content_hash(self) -> str:
        return self._hash

    def grid_coordinates(self) -> tuple[np.ndarray, np.ndarray]:
        """Return 1D coordinate arrays ``(xs, ys)`` matching columns and rows."""
        xs = np.linspace(self._x_min, self._x_max, self._cols, dtype=np.float64)
        ys = np.linspace(self._y_min, self._y_max, self._rows, dtype=np.float64)
        return xs, ys

    def _locate_cell(
        self, x_m: float, y_m: float, *, clamp: bool
    ) -> tuple[int, int, float, float, bool]:
        if not (math.isfinite(x_m) and math.isfinite(y_m)):
            raise ValueError(f"query coordinates must be finite, got ({x_m}, {y_m})")
        in_bounds = (self._x_min <= x_m <= self._x_max) and (self._y_min <= y_m <= self._y_max)
        if not in_bounds and not clamp:
            raise ValueError(
                f"coordinates ({x_m}, {y_m}) outside terrain bounds "
                f"[{self._x_min}, {self._x_max}] x [{self._y_min}, {self._y_max}]"
            )
        xc = min(max(x_m, self._x_min), self._x_max)
        yc = min(max(y_m, self._y_min), self._y_max)
        u = (xc - self._x_min) / self._dx
        v = (yc - self._y_min) / self._dy
        c0 = min(max(int(math.floor(u)), 0), self._cols - 2)
        r0 = min(max(int(math.floor(v)), 0), self._rows - 2)
        fu = min(max(u - c0, 0.0), 1.0)
        fv = min(max(v - r0, 0.0), 1.0)
        return r0, c0, fu, fv, in_bounds

    def height_at(self, x_m: float, y_m: float, *, clamp: bool = True) -> float:
        """Exact piecewise-linear triangle elevation [m] at ``(x_m, y_m)``.

        Matches both the compiled MuJoCo ``<hfield>`` surface and the visual triangle mesh
        using the shared ``(c, r) -- (c+1, r+1)`` cell diagonal.
        """
        r0, c0, fu, fv, _ = self._locate_cell(x_m, y_m, clamp=clamp)
        z00 = float(self._heights[r0, c0])
        z10 = float(self._heights[r0, c0 + 1])
        z01 = float(self._heights[r0 + 1, c0])
        z11 = float(self._heights[r0 + 1, c0 + 1])
        if fu >= fv:
            return z00 + fu * (z10 - z00) + fv * (z11 - z10)
        return z00 + fv * (z01 - z00) + fu * (z11 - z01)

    def heights_at(self, xs: np.ndarray, ys: np.ndarray, *, clamp: bool = True) -> np.ndarray:
        """Vectorized exact piecewise-linear triangle elevation query [m]."""
        x_arr = np.asarray(xs, dtype=np.float64)
        y_arr = np.asarray(ys, dtype=np.float64)
        x_b, y_b = np.broadcast_arrays(x_arr, y_arr)
        if not (np.all(np.isfinite(x_b)) and np.all(np.isfinite(y_b))):
            raise ValueError("query coordinates must be finite")
        if not clamp:
            if (
                np.any(x_b < self._x_min)
                or np.any(x_b > self._x_max)
                or np.any(y_b < self._y_min)
                or np.any(y_b > self._y_max)
            ):
                raise ValueError("one or more query coordinates lie outside terrain bounds")

        xc = np.clip(x_b, self._x_min, self._x_max)
        yc = np.clip(y_b, self._y_min, self._y_max)
        u = (xc - self._x_min) / self._dx
        v = (yc - self._y_min) / self._dy
        c0 = np.clip(np.floor(u).astype(np.int64), 0, self._cols - 2)
        r0 = np.clip(np.floor(v).astype(np.int64), 0, self._rows - 2)
        fu = np.clip(u - c0, 0.0, 1.0)
        fv = np.clip(v - r0, 0.0, 1.0)

        z00 = self._heights[r0, c0]
        z10 = self._heights[r0, c0 + 1]
        z01 = self._heights[r0 + 1, c0]
        z11 = self._heights[r0 + 1, c0 + 1]

        lower = z00 + fu * (z10 - z00) + fv * (z11 - z10)
        upper = z00 + fv * (z01 - z00) + fu * (z11 - z01)
        return np.where(fu >= fv, lower, upper)

    def normal_at(
        self,
        x_m: float,
        y_m: float,
        *,
        method: Literal["triangle", "central_diff"] = "triangle",
        clamp: bool = True,
    ) -> Vec3:
        """Unit surface normal ``(nx, ny, nz)`` with ``nz > 0`` at ``(x_m, y_m)``.

        - ``method="triangle"`` (default): exact face normal of the cell triangle containing
          ``(x_m, y_m)`` — matches the MuJoCo contact normal and flat-shaded visual triangle.
        - ``method="central_diff"``: smooth finite-difference gradient estimate over step
          ``min(dx, dy) / 2`` (useful for smooth shading / terrain analysis).
        """
        r0, c0, fu, fv, _ = self._locate_cell(x_m, y_m, clamp=clamp)
        if method == "triangle":
            z00 = float(self._heights[r0, c0])
            z10 = float(self._heights[r0, c0 + 1])
            z01 = float(self._heights[r0 + 1, c0])
            z11 = float(self._heights[r0 + 1, c0 + 1])
            if fu >= fv:
                dz_dx = (z10 - z00) / self._dx
                dz_dy = (z11 - z10) / self._dy
            else:
                dz_dx = (z11 - z01) / self._dx
                dz_dy = (z01 - z00) / self._dy
        elif method == "central_diff":
            xc = min(max(x_m, self._x_min), self._x_max)
            yc = min(max(y_m, self._y_min), self._y_max)
            hx = 0.5 * self._dx
            hy = 0.5 * self._dy
            x_lo = max(self._x_min, xc - hx)
            x_hi = min(self._x_max, xc + hx)
            y_lo = max(self._y_min, yc - hy)
            y_hi = min(self._y_max, yc + hy)
            dz_dx = (self.height_at(x_hi, yc) - self.height_at(x_lo, yc)) / (x_hi - x_lo)
            dz_dy = (self.height_at(xc, y_hi) - self.height_at(xc, y_lo)) / (y_hi - y_lo)
        else:
            raise ValueError(f"unknown normal method: {method!r}")

        inv_len = 1.0 / math.sqrt(dz_dx * dz_dx + dz_dy * dz_dy + 1.0)
        return (-dz_dx * inv_len, -dz_dy * inv_len, inv_len)

    def sample(
        self,
        x_m: float,
        y_m: float,
        *,
        normal_method: Literal["triangle", "central_diff"] = "triangle",
        clamp: bool = True,
    ) -> TerrainSample:
        """Query elevation, unit normal, slope angle [rad], and bounds flag at ``(x_m, y_m)``."""
        _, _, _, _, in_bounds = self._locate_cell(x_m, y_m, clamp=clamp)
        h = self.height_at(x_m, y_m, clamp=clamp)
        n = self.normal_at(x_m, y_m, method=normal_method, clamp=clamp)
        slope = math.acos(min(max(n[2], -1.0), 1.0))
        return TerrainSample(
            x_m=float(x_m),
            y_m=float(y_m),
            height_m=h,
            normal=n,
            slope_rad=slope,
            in_bounds=in_bounds,
        )

    def to_summary_dict(self) -> dict[str, Any]:
        """JSON-serializable summary metadata (with provenance badge & hash)."""
        summary: dict[str, Any] = {
            "terrain_id": self._terrain_id,
            "kind": self._kind,
            "rows": self._rows,
            "cols": self._cols,
            "x_min_m": self._x_min,
            "x_max_m": self._x_max,
            "y_min_m": self._y_min,
            "y_max_m": self._y_max,
            "dx_m": self._dx,
            "dy_m": self._dy,
            "z_min_m": self.z_min_m,
            "z_max_m": self.z_max_m,
            "seed": self._seed,
            "badge": self._badge.value,
            "source": self._source.model_dump(mode="json", exclude_none=True),
            "content_hash": self._hash,
        }
        if self._dem_provenance is not None:
            summary["dem_provenance"] = self._dem_provenance.model_dump(
                mode="json", exclude_none=True
            )
        return summary


# ---------------------------------------------------------------------------
# Procedural generation & public DEM ingestion
# ---------------------------------------------------------------------------


def generate_procedural_terrain(spec: ProceduralTerrainSpec) -> TerrainHeightfield:
    """Deterministically generate a ``TerrainHeightfield`` from ``spec``.

    Combines base elevation, global slope, seeded multi-octave fractal noise, and
    analytic ramp/slope features in canonical order (independent of input ramp order
    for ``add``/``max`` or ordered by ramp ``id``).
    """
    xs = np.linspace(spec.x_min_m, spec.x_max_m, spec.cols, dtype=np.float64)
    ys = np.linspace(spec.y_min_m, spec.y_max_m, spec.rows, dtype=np.float64)
    X, Y = np.meshgrid(xs, ys)

    cx = 0.5 * (spec.x_min_m + spec.x_max_m)
    cy = 0.5 * (spec.y_min_m + spec.y_max_m)

    heights = (
        np.full((spec.rows, spec.cols), spec.base_elevation_m, dtype=np.float64)
        + spec.global_slope_x * (X - cx)
        + spec.global_slope_y * (Y - cy)
    )

    if spec.noise is not None:
        heights = heights + sample_fractal_noise(X, Y, spec.noise)

    for ramp in sorted(spec.ramps, key=lambda r: r.id):
        ramp_z, weight = _eval_ramp_feature(X, Y, ramp)
        if ramp.mode == "add":
            heights = heights + weight * ramp_z
        elif ramp.mode == "max":
            heights = np.where(weight > 0.0, np.maximum(heights, heights * (1.0 - weight) + ramp_z * weight), heights)
        elif ramp.mode == "replace":
            heights = heights * (1.0 - weight) + ramp_z * weight

    return TerrainHeightfield(
        terrain_id=spec.id,
        heights=heights,
        x_min_m=spec.x_min_m,
        x_max_m=spec.x_max_m,
        y_min_m=spec.y_min_m,
        y_max_m=spec.y_max_m,
        kind="procedural",
        badge=spec.badge,
        source=spec.source,
        seed=spec.noise.seed if spec.noise is not None else None,
    )


def _fill_nodata(grid: np.ndarray, nodata_mask: np.ndarray) -> np.ndarray:
    """Fill NODATA cells deterministically via nearest valid neighbour (or raise if all invalid)."""
    if not np.any(nodata_mask):
        return grid
    if np.all(nodata_mask):
        raise ValueError("DEM contains only NODATA cells")
    out = np.array(grid, dtype=np.float64, copy=True)
    valid_coords = np.argwhere(~nodata_mask)
    missing_coords = np.argwhere(nodata_mask)
    for r, c in missing_coords:
        dists = (valid_coords[:, 0] - r) ** 2 + (valid_coords[:, 1] - c) ** 2
        nearest = valid_coords[int(np.argmin(dists))]
        out[r, c] = grid[nearest[0], nearest[1]]
    return out


def load_dem_ascii_grid(
    text: str,
    *,
    provenance: DemProvenance,
    terrain_id: str | None = None,
    vertical_scale: float = 1.0,
    vertical_offset_m: float = 0.0,
    recenter_xy: bool = True,
) -> TerrainHeightfield:
    """Parse an ESRI ASCII Grid (``.asc``) DEM into a ``TerrainHeightfield``.

    Standard ESRI ASCII Grid header fields:
      ``ncols``, ``nrows``, ``xllcorner`` or ``xllcenter``, ``yllcorner`` or ``yllcenter``,
      ``cellsize``, optional ``NODATA_value``.
    Data rows in ESRI ASCII Grid are ordered north-to-south (top row = ``y_max``), so
    they are flipped to Kinetra's canonical ``row 0 = y_min`` ordering on load.

    Requires verified ``DemProvenance`` (V5: SPDX license allowlist & ``terms_verified=True``).
    """
    if not math.isfinite(vertical_scale) or vertical_scale <= 0.0:
        raise ValueError("vertical_scale must be finite and > 0")
    if not math.isfinite(vertical_offset_m):
        raise ValueError("vertical_offset_m must be finite")

    lines = [line.strip() for line in text.splitlines() if line.strip()]
    header: dict[str, float] = {}
    data_start = 0
    header_keys = {"ncols", "nrows", "xllcorner", "yllcorner", "xllcenter", "yllcenter", "cellsize", "nodata_value"}

    for idx, line in enumerate(lines):
        parts = line.split()
        if len(parts) == 2 and parts[0].lower() in header_keys:
            header[parts[0].lower()] = float(parts[1])
            data_start = idx + 1
        else:
            break

    for required in ("ncols", "nrows", "cellsize"):
        if required not in header:
            raise ValueError(f"DEM ASCII grid missing required header '{required}'")

    ncols = int(header["ncols"])
    nrows = int(header["nrows"])
    cellsize = float(header["cellsize"])
    if ncols < 2 or nrows < 2:
        raise ValueError(f"DEM grid must be at least 2x2, got {nrows}x{ncols}")
    if cellsize <= 0.0 or not math.isfinite(cellsize):
        raise ValueError(f"DEM cellsize must be finite and > 0, got {cellsize}")
    if nrows * ncols > MAX_ALLOWED_TERRAIN_GRID_CELLS:
        raise ValueError(f"DEM grid too large ({nrows}x{ncols})")

    if "xllcenter" in header:
        x0 = header["xllcenter"]
    elif "xllcorner" in header:
        x0 = header["xllcorner"] + 0.5 * cellsize
    else:
        raise ValueError("DEM ASCII grid missing xllcorner / xllcenter")

    if "yllcenter" in header:
        y0 = header["yllcenter"]
    elif "yllcorner" in header:
        y0 = header["yllcorner"] + 0.5 * cellsize
    else:
        raise ValueError("DEM ASCII grid missing yllcorner / yllcenter")

    nodata = header.get("nodata_value")

    tokens: list[float] = []
    for line in lines[data_start:]:
        for tok in line.split():
            tokens.append(float(tok))

    expected = nrows * ncols
    if len(tokens) != expected:
        raise ValueError(f"DEM ASCII grid expected {expected} values, got {len(tokens)}")

    # ESRI ASCII grid: first row is north (y_max), last row is south (y_min). Flip to row 0 = y_min.
    raw = np.asarray(tokens, dtype=np.float64).reshape((nrows, ncols))[::-1, :]
    if nodata is not None:
        mask = np.isclose(raw, nodata, rtol=0.0, atol=1e-9) | ~np.isfinite(raw)
        raw = _fill_nodata(raw, mask)
    elif not np.all(np.isfinite(raw)):
        raise ValueError("DEM contains non-finite values without NODATA_value")

    heights = raw * vertical_scale + vertical_offset_m
    span_x = (ncols - 1) * cellsize
    span_y = (nrows - 1) * cellsize
    if recenter_xy:
        x_min, x_max = -0.5 * span_x, 0.5 * span_x
        y_min, y_max = -0.5 * span_y, 0.5 * span_y
    else:
        x_min, x_max = x0, x0 + span_x
        y_min, y_max = y0, y0 + span_y

    return TerrainHeightfield(
        terrain_id=terrain_id or provenance.dataset_id,
        heights=heights,
        x_min_m=x_min,
        x_max_m=x_max,
        y_min_m=y_min,
        y_max_m=y_max,
        kind="dem",
        badge=provenance.badge,
        source=provenance.source,
        dem_provenance=provenance,
    )


def load_dem_array(
    heights: Sequence[Sequence[float]] | np.ndarray,
    *,
    cellsize_m: float,
    provenance: DemProvenance,
    terrain_id: str | None = None,
    north_up: bool = True,
    nodata_value: float | None = None,
    vertical_scale: float = 1.0,
    vertical_offset_m: float = 0.0,
) -> TerrainHeightfield:
    """Create a provenance-checked DEM ``TerrainHeightfield`` from a 2D elevation matrix.

    ``north_up=True`` (default, matching GeoTIFF/ASC conventions) flips row 0 (north) to ``y_max``.
    """
    if cellsize_m <= 0.0 or not math.isfinite(cellsize_m):
        raise ValueError("cellsize_m must be finite and > 0")
    if vertical_scale <= 0.0 or not math.isfinite(vertical_scale):
        raise ValueError("vertical_scale must be finite and > 0")
    arr = np.asarray(heights, dtype=np.float64)
    if arr.ndim != 2 or arr.shape[0] < 2 or arr.shape[1] < 2:
        raise ValueError(f"DEM array must be 2D with shape >= (2, 2), got {arr.shape}")
    if north_up:
        arr = arr[::-1, :]
    if nodata_value is not None:
        mask = np.isclose(arr, nodata_value, rtol=0.0, atol=1e-9) | ~np.isfinite(arr)
        arr = _fill_nodata(arr, mask)
    arr = arr * vertical_scale + vertical_offset_m
    nrows, ncols = arr.shape
    half_x = 0.5 * (ncols - 1) * cellsize_m
    half_y = 0.5 * (nrows - 1) * cellsize_m
    return TerrainHeightfield(
        terrain_id=terrain_id or provenance.dataset_id,
        heights=arr,
        x_min_m=-half_x,
        x_max_m=half_x,
        y_min_m=-half_y,
        y_max_m=half_y,
        kind="dem",
        badge=provenance.badge,
        source=provenance.source,
        dem_provenance=provenance,
    )


def blend_dem_with_procedural(
    dem: TerrainHeightfield,
    *,
    detail_noise: ProceduralNoiseSpec | None = None,
    ramps: Sequence[SlopeRampFeature] = (),
    terrain_id: str | None = None,
) -> TerrainHeightfield:
    """Layer deterministic procedural micro-relief and/or ramps onto an imported DEM.

    Preserves the DEM's ``dem_provenance`` while marking ``kind="hybrid"`` and recording
    the procedural detail seed for reproducibility.
    """
    xs, ys = dem.grid_coordinates()
    X, Y = np.meshgrid(xs, ys)
    heights = np.array(dem.heights, dtype=np.float64, copy=True)

    if detail_noise is not None:
        heights = heights + sample_fractal_noise(X, Y, detail_noise)

    for ramp in sorted(ramps, key=lambda r: r.id):
        ramp_z, weight = _eval_ramp_feature(X, Y, ramp)
        if ramp.mode == "add":
            heights = heights + weight * ramp_z
        elif ramp.mode == "max":
            heights = np.where(
                weight > 0.0,
                np.maximum(heights, heights * (1.0 - weight) + ramp_z * weight),
                heights,
            )
        elif ramp.mode == "replace":
            heights = heights * (1.0 - weight) + ramp_z * weight

    return TerrainHeightfield(
        terrain_id=terrain_id or f"{dem.terrain_id}_hybrid",
        heights=heights,
        x_min_m=dem.x_min_m,
        x_max_m=dem.x_max_m,
        y_min_m=dem.y_min_m,
        y_max_m=dem.y_max_m,
        kind="hybrid",
        badge=dem.badge,
        source=dem.source,
        dem_provenance=dem.dem_provenance,
        seed=detail_noise.seed if detail_noise is not None else dem.seed,
    )


# ---------------------------------------------------------------------------
# Visual mesh & MuJoCo <hfield> compilation (guaranteed shared height surface)
# ---------------------------------------------------------------------------


def build_terrain_mesh(field: TerrainHeightfield) -> TerrainMesh:
    """Build an indexed visual triangle mesh with identical surface geometry to MuJoCo ``<hfield>``.

    Each grid cell ``(r, c)`` emits two counter-clockwise (+Z-facing) triangles split along
    diagonal ``(r, c) -- (r+1, c+1)``:
      - Triangle 1 (lower-right, ``fu >= fv``): ``(v00, v10, v11)``
      - Triangle 2 (upper-left,  ``fu <  fv``): ``(v00, v11, v01)``
    Vertex normals are area-weighted averages of adjacent triangle normals, normalized to unit length.
    """
    xs, ys = field.grid_coordinates()
    X, Y = np.meshgrid(xs, ys)
    Z = field.heights

    vertices = np.column_stack((X.ravel(), Y.ravel(), Z.ravel())).astype(np.float64, copy=False)

    rows, cols = field.rows, field.cols
    r_idx = np.arange(rows - 1, dtype=np.int32)[:, None]
    c_idx = np.arange(cols - 1, dtype=np.int32)[None, :]

    v00 = (r_idx * cols + c_idx).ravel()
    v10 = v00 + 1
    v01 = v00 + cols
    v11 = v01 + 1

    tri1 = np.stack((v00, v10, v11), axis=1)
    tri2 = np.stack((v00, v11, v01), axis=1)
    indices = np.empty((2 * tri1.shape[0], 3), dtype=np.int32)
    indices[0::2] = tri1
    indices[1::2] = tri2

    # Compute area-weighted vertex normals
    p0 = vertices[indices[:, 0]]
    p1 = vertices[indices[:, 1]]
    p2 = vertices[indices[:, 2]]
    face_normals = np.cross(p1 - p0, p2 - p0)

    vertex_normals = np.zeros_like(vertices)
    np.add.at(vertex_normals, indices[:, 0], face_normals)
    np.add.at(vertex_normals, indices[:, 1], face_normals)
    np.add.at(vertex_normals, indices[:, 2], face_normals)
    lengths = np.linalg.norm(vertex_normals, axis=1, keepdims=True)
    vertex_normals = np.divide(
        vertex_normals,
        np.where(lengths > 0.0, lengths, 1.0),
    )

    vertices.setflags(write=False)
    vertex_normals.setflags(write=False)
    indices.setflags(write=False)
    return TerrainMesh(
        vertices=vertices,
        normals=vertex_normals,
        indices=indices,
        content_hash=field.content_hash,
    )


def compile_terrain_hfield(
    field: TerrainHeightfield,
    *,
    base_z_m: float = DEFAULT_HFIELD_BASE_Z_M,
) -> TerrainHfieldAsset:
    """Compile a ``TerrainHeightfield`` into a MuJoCo ``<hfield>`` asset + world geom spec.

    Because MuJoCo flips XML elevation rows in Y (row 0 = ``+radius_y``, row ``nrow-1`` = ``-radius_y``)
    and normalizes non-constant inline ``elevation`` arrays to ``[0, 1]``, we explicitly flip rows and
    normalize by ``z_span = z_max - z_min`` while positioning the geom at ``z = z_min``. When the
    terrain is completely flat (``z_max == z_min``), ``xml_elevations`` is all zeros and
    ``elevation_z = 1.0`` (positive as required by MuJoCo) so the surface lies cleanly at ``z = z_min``.
    """
    if not math.isfinite(base_z_m) or base_z_m <= 0.0:
        raise ValueError(f"base_z_m must be finite and > 0, got {base_z_m}")

    z_min = field.z_min_m
    z_max = field.z_max_m
    z_span = z_max - z_min
    is_flat = z_span <= 1e-12

    flipped = field.heights[::-1, :]
    if is_flat:
        xml_elev = np.zeros_like(flipped, dtype=np.float64)
        elev_scale = 1.0
    else:
        xml_elev = (flipped - z_min) / z_span
        elev_scale = float(z_span)

    xml_elev.setflags(write=False)
    name = TERRAIN_HFIELD_PREFIX + field.terrain_id
    return TerrainHfieldAsset(
        terrain_id=field.terrain_id,
        asset_name=name,
        geom_name=name,
        nrow=field.rows,
        ncol=field.cols,
        size=(field.radius_x_m, field.radius_y_m, elev_scale, float(base_z_m)),
        pos=(field.center_x_m, field.center_y_m, z_min),
        z_min_m=z_min,
        z_max_m=z_max,
        is_flat=is_flat,
        xml_elevations=xml_elev,
        content_hash=field.content_hash,
    )


def _fmt_floats(values: Sequence[float] | np.ndarray) -> str:
    return " ".join(repr(float(v) + 0.0) for v in values)


def terrain_hfield_mjcf_fragments(
    asset: TerrainHfieldAsset,
    *,
    friction_mu: float,
    priority: int = 0,
) -> tuple[str, str]:
    """Return deterministic ``(asset_xml_line, geom_xml_line)`` MJCF fragments for ``asset``.

    ``friction_mu`` should come from ``kinetra_core.load_body(planet).ground_friction`` (or a
    sampled Monte Carlo value / material friction) — never hardcoded.
    """
    if not math.isfinite(friction_mu) or friction_mu < 0.0:
        raise ValueError(f"friction_mu must be finite and >= 0, got {friction_mu}")
    elev_str = _fmt_floats(asset.xml_elevations.ravel())
    asset_line = (
        f"    <hfield name={quoteattr(asset.asset_name)} "
        f"nrow={quoteattr(str(asset.nrow))} ncol={quoteattr(str(asset.ncol))} "
        f"size={quoteattr(_fmt_floats(asset.size))} "
        f"elevation={quoteattr(elev_str)}/>"
    )
    geom_line = (
        f"    <geom name={quoteattr(asset.geom_name)} type=\"hfield\" "
        f"hfield={quoteattr(asset.asset_name)} pos={quoteattr(_fmt_floats(asset.pos))} "
        f"friction={quoteattr(_fmt_floats([friction_mu]))} "
        f"priority={quoteattr(str(int(priority)))}/>"
    )
    return asset_line, geom_line


def build_standalone_terrain_mjcf(
    field: TerrainHeightfield,
    *,
    gravity_vector: Vec3,
    friction_mu: float,
    model_name: str = "kinetra_terrain",
    base_z_m: float = DEFAULT_HFIELD_BASE_Z_M,
    extra_worldbody_xml: str = "",
) -> str:
    """Build a complete deterministic MJCF document containing ``field`` as an ``<hfield>``.

    ``gravity_vector`` and ``friction_mu`` must be supplied from ``data/bodies`` (via
    ``planet_physics`` / ``load_body``); this function never defaults to planet constants.
    """
    from .contact import CONTACT_PARAMETERS

    asset = compile_terrain_hfield(field, base_z_m=base_z_m)
    asset_line, geom_line = terrain_hfield_mjcf_fragments(asset, friction_mu=friction_mu, priority=1)
    params = {p.name: p.value for p in CONTACT_PARAMETERS}
    lines = [
        f"<mujoco model={quoteattr(model_name)}>",
        '  <compiler angle="radian" inertiafromgeom="false"/>',
        f"  <option gravity={quoteattr(_fmt_floats(gravity_vector))} density=\"0\" viscosity=\"0\" cone={quoteattr(params['cone'])}/>",
        "  <default>",
        f"    <geom condim={quoteattr(params['condim'])} solref={quoteattr(params['solref'])} solimp={quoteattr(params['solimp'])}/>",
        "  </default>",
        "  <asset>",
        asset_line,
        "  </asset>",
        "  <worldbody>",
        geom_line,
    ]
    if extra_worldbody_xml.strip():
        lines.append(extra_worldbody_xml.rstrip())
    lines.extend(["  </worldbody>", "</mujoco>", ""])
    return "\n".join(lines)


def verify_physics_visual_parity(
    field: TerrainHeightfield,
    *,
    gravity_vector: Vec3,
    friction_mu: float,
    probe_grid: int = 21,
) -> tuple[float, float]:
    """Cross-check MuJoCo ``<hfield>`` raycast elevations against the visual mesh & sampler.

    Returns ``(max_abs_error_m, rms_error_m)`` across ``probe_grid * probe_grid`` interior points.
    MuJoCo stores ``hfield_data`` in single precision (float32), so parity is expected within
    ``~1e-6 * max(1, z_span)`` m.
    """
    import mujoco

    if probe_grid < 2:
        raise ValueError("probe_grid must be >= 2")
    xml = build_standalone_terrain_mjcf(
        field,
        gravity_vector=gravity_vector,
        friction_mu=friction_mu,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)

    eps_x = min(0.01 * field.dx_m, 1e-3 * (field.x_max_m - field.x_min_m))
    eps_y = min(0.01 * field.dy_m, 1e-3 * (field.y_max_m - field.y_min_m))
    xs = np.linspace(field.x_min_m + eps_x, field.x_max_m - eps_x, probe_grid)
    ys = np.linspace(field.y_min_m + eps_y, field.y_max_m - eps_y, probe_grid)
    z_top = field.z_max_m + max(10.0, field.z_max_m - field.z_min_m + 10.0)
    ray_dir = np.array([0.0, 0.0, -1.0], dtype=np.float64)
    geomid = np.array([-1], dtype=np.int32)

    errs: list[float] = []
    for y in ys:
        for x in xs:
            pnt = np.array([float(x), float(y), z_top], dtype=np.float64)
            dist = float(mujoco.mj_ray(model, data, pnt, ray_dir, None, 1, -1, geomid))
            if dist < 0.0:
                raise RuntimeError(f"MuJoCo hfield ray missed terrain at ({x}, {y})")
            z_physics = z_top - dist
            z_visual = field.height_at(float(x), float(y))
            errs.append(abs(z_physics - z_visual))

    err_arr = np.asarray(errs, dtype=np.float64)
    return float(np.max(err_arr)), float(np.sqrt(np.mean(err_arr * err_arr)))


__all__ = [
    "DEFAULT_HFIELD_BASE_Z_M",
    "MAX_ALLOWED_TERRAIN_GRID_CELLS",
    "TERRAIN_HFIELD_PREFIX",
    "DemProvenance",
    "ProceduralNoiseSpec",
    "ProceduralTerrainSpec",
    "SlopeRampFeature",
    "TerrainHeightfield",
    "TerrainHfieldAsset",
    "TerrainMesh",
    "TerrainSample",
    "Vec2",
    "Vec3",
    "blend_dem_with_procedural",
    "build_standalone_terrain_mjcf",
    "build_terrain_mesh",
    "compile_terrain_hfield",
    "generate_procedural_terrain",
    "load_dem_array",
    "load_dem_ascii_grid",
    "sample_fractal_noise",
    "terrain_hfield_mjcf_fragments",
    "verify_physics_visual_parity",
]
