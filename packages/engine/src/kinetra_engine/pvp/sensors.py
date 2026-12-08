"""Abstract sensor detection rules, line-of-sight occlusion, V5 provenance, and sensor fusion state (CB-06b, #325).

Implements game-level abstract detection rules for 2-player kinetic/structural-break PvP arenas
(`docs/plan/studio-plan.md` §15.3, CB-06b / issue #325):

- **Safety line** (`docs/plan/studio-plan.md` §15.3):
  - Game-level abstract detection rules ONLY: range limit, field-of-view (FOV) cone, and geometric
    line-of-sight (occlusion) checks.
  - NO real sensor physics (no RF/radar cross-section, no IR/thermal emission, no acoustic propagation,
    no lidar return modelling), NO explosives, NO propellant chemistry, NO warheads/fuzes, NO auto-aim,
    NO auto-tracking, NO real weapon guidance, and NO target-lock / fire-control outputs.
  - Every `SensorModel`, `DetectionResult`, `SensorFusionState`, and assumption-table entry carries the
    mandatory honesty labels:
    - `DETECTION_ASSUMPTION_LABEL`: `"게임 규칙: 탐지(실제 센서 모델이 아님)"` (CB-06b DoD exact text)
    - `DETECTION_RULE_SHORT_LABEL`: `"게임 규칙: 탐지"` (studio-plan.md §15.3 table)
    - `GAME_PHYSICS_SAFETY_LABEL`: `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`
    - `DETECTION_NO_GUIDANCE_LABEL`: confirms detection outputs are visibility state only, never fed into
      auto-tracking, auto-aim, or projectile guidance.
- **Hard geometric detection gates (CB-06b DoD)**:
  1. **Range gate**: If Euclidean distance `d > max_range_m`, detection is strictly `False`
     (`detection_probability == 0.0`, `blocked_by == DetectionBlockReason.OUT_OF_RANGE`).
  2. **FOV cone gate**: Observer look direction is derived from observer orientation quaternion `(x, y, z, w)`
     applied to the sensor's local boresight axis (default `+X`, matching `kinetra_core` right-handed `+Z` up).
     If horizontal/3D angular offset exceeds `fov_half_angle_rad` (horizontal azimuth and optional vertical
     elevation half-angles), detection is strictly `False` (`detection_probability == 0.0`,
     `blocked_by == DetectionBlockReason.OUT_OF_FOV`).
  3. **Line-of-sight occlusion gate**: Exact 3D ray-segment intersection against all occluders:
     - Axis-aligned boxes (`AabbOccluder`)
     - Oriented boxes (`ObbOccluder`, including `StepProp` terrain obstacles)
     - Spheres (`SphereOccluder`)
     - Triangle meshes / wedges (`TriangleMeshOccluder`, including `RampProp` terrain obstacles)
     - Ground plane occlusion (`z < 0` traversal when `ground_occludes=True`)
     - MuJoCo `ArenaScene` / `TerrainGeom` extraction (`occluders_from_terrain_props`,
       `occluders_from_arena_scene`)
     If ANY occluder intersects the open segment strictly between sensor origin and target (excluding
     excluded/self/target owner IDs), `has_line_of_sight` is `False`, detection is strictly `False`,
     `detection_probability == 0.0`, and `blocked_by == DetectionBlockReason.OCCLUDED`.
- **Abstract game-rule detection probability & V5 value badges (`Badge`, `Quantity`, `Source`)**:
  - Every numeric rule parameter (`max_range_m`, `fov_rad`, `vertical_fov_rad`, `base_detection_prob`,
    `falloff_exponent`, `detection_threshold`, `memory_decay_s`) is explicitly backed by V5 provenance
    (`Badge.DEFAULT` `"기본값"` or `Badge.DECLARED` `"사용자 선언"` — never bare unattributed numbers,
    and never claiming real-world `Badge.CITE` sensor specs).
  - Inside range, inside FOV, and with clear line-of-sight:
    `p = base_detection_prob * (1.0 - (distance / max_range_m) ** falloff_exponent)` (or flat
    `base_detection_prob` when `falloff_exponent` is `None` / `RangeFalloffMode.STEP`), clamped to `[0, 1]`.
    Deterministic decision (`detected = p >= detection_threshold`) or seeded Bernoulli draw using an
    explicit deterministic `seed` (reproducible bit-for-bit).
- **Sensor fusion state (`SensorFusionState`, `SensorFusionTracker`, `FusedTrack`)**:
  - Combines observations from multiple abstract `SensorModel` channels owned by one faction (`PlayerSlot`)
    into a unified per-target fused belief state:
    - Independent noisy-OR probability fusion across clear-LOS sensors:
      `p_fused = 1.0 - prod(1.0 - p_i)` over sensors observing the target at the current tick.
    - When ALL sensors fail range/FOV/occlusion gates, `p_fused == 0.0` for that tick (never fabricating
      instantaneous detections behind cover or beyond range).
    - Optional temporal persistence (`TrackStatus`: `UNDETECTED`, `DETECTED`, `STALE`, `LOST`) with
      explicit last-known position & exponential decay of stale confidence over `memory_decay_s` while
      clearly distinguishing live `currently_detected` from stale memory (`is_live_detection=False`).
    - Produces `Assumption` rows (`detection_assumption_rows`) and an assumption-table summary carrying
      `DETECTION_ASSUMPTION_LABEL` so every match/verdict assumption table honestly discloses the game rule.

No planet gravity constants or liquid density constants are hardcoded anywhere in this module.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from kinetra_core import (
    BADGE_LABEL_KO,
    Assumption,
    Badge,
    BodyPose,
    Confidence,
    FixedDistribution,
    Frame,
    Quantity,
    Quaternion,
    Source,
    TerrainProp,
    Unit,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.compiler.terrain import TerrainGeom, terrain_geoms

from .arena import ArenaScene
from .models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpError,
)

# --- Schema version & mandatory honesty / safety labels (CB-06b, V1, V5, studio-plan.md §15.3) ----------------

SENSOR_DETECTION_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of abstract detection rules, evaluations, and sensor fusion snapshots."""

DETECTION_ASSUMPTION_LABEL = "게임 규칙: 탐지(실제 센서 모델이 아님)"
"""Exact mandatory assumption-table label required by CB-06b (#325) DoD."""

DETECTION_RULE_SHORT_LABEL = "게임 규칙: 탐지"
"""Short display label from `docs/plan/studio-plan.md` §15.3 combat table."""

DETECTION_NO_GUIDANCE_LABEL = (
    "가시성 규칙 전용: 탐지 상태는 시야 판정만 제공하며 자동 추적·유도·자동 조준에 쓰이지 않습니다"
)
"""Safety-line disclosure confirming detection outputs never feed tracking/guidance/auto-aim."""

# --- Default game-rule parameters (all explicitly tagged `기본값` / Badge.DEFAULT with Source) ----------------

DEFAULT_SENSOR_SOURCE = Source(
    ref="CB-06b game-level abstract detection default rule (not a physical sensor specification)",
    locator="packages/engine/src/kinetra_engine/pvp/sensors.py",
)
"""Default V5 `Source` attached to built-in `기본값` detection rule parameters."""

DEFAULT_MAX_RANGE_M = 50.0
"""Default maximum detection distance [m] (badge: 기본값)."""

DEFAULT_FOV_RAD = math.pi
"""Default horizontal field-of-view full cone angle [rad] (180 deg, +/-90 deg from boresight; badge: 기본값)."""

DEFAULT_VERTICAL_FOV_RAD = math.pi
"""Default vertical field-of-view full angle [rad] (180 deg, full vertical hemisphere; badge: 기본값)."""

DEFAULT_BASE_DETECTION_PROB = 1.0
"""Default in-range, in-FOV, clear-LOS base detection probability [dimensionless, 0..1] (badge: 기본값)."""

DEFAULT_RANGE_FALLOFF_EXPONENT = 2.0
"""Default smooth range falloff exponent `k` in `p(d) = p0 * (1 - (d / R)^k)` when smooth falloff is enabled (badge: 기본값)."""

DEFAULT_DETECTION_THRESHOLD = 0.5
"""Default probability threshold above which deterministic detection evaluates to True (badge: 기본값)."""

DEFAULT_MEMORY_DECAY_S = 2.0
"""Default time [s] a fused track retains stale last-known state before becoming LOST (badge: 기본값)."""

DEFAULT_RAY_EPSILON = 1e-6
"""Default geometric ray-segment endpoint tolerance [m] to avoid self-intersection at origin/target (badge: 기본값)."""

# Forbidden safety-line terms rejected in sensor IDs, labels, and tags (no real weapon sensors/guidance).
_FORBIDDEN_SAFETY_TOKENS: tuple[str, ...] = (
    "radar_rcs",
    "radar-rcs",
    "fire_control",
    "fire-control",
    "seeker",
    "homing",
    "guidance",
    "auto_aim",
    "auto-aim",
    "autoaim",
    "auto_track",
    "auto-track",
    "autotrack",
    "target_lock",
    "target-lock",
    "warhead",
    "fuze",
    "explosive",
    "propellant_chem",
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=200)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Prob = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]

Vec3 = tuple[float, float, float]
QuatWXYZ = tuple[float, float, float, float]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class SensorDetectionError(PvpError):
    """Raised when a sensor rule, occluder, evaluation input, or fusion operation is invalid."""


def _reject_forbidden_tokens(text: str, field_name: str) -> str:
    lowered = text.casefold()
    for tok in _FORBIDDEN_SAFETY_TOKENS:
        if tok in lowered:
            raise ValueError(
                f"{field_name} contains safety-line forbidden token {tok!r}: "
                "Kinetra detection is an abstract game visibility rule only, never a real weapon sensor or guidance system"
            )
    return text


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


# --- V5 Quantity helpers for game-rule parameters -------------------------------------------------------------


def _rule_quantity(
    value: float,
    unit: Unit,
    *,
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT,
    source: Source | None = None,
) -> Quantity:
    """Build a V5-badged `Quantity` for an abstract detection rule parameter."""
    if source is None:
        if badge is Badge.DEFAULT:
            source = DEFAULT_SENSOR_SOURCE
        else:
            source = Source(
                ref="User-declared abstract detection game-rule parameter",
                declared_by="user",
            )
    return Quantity(value=float(value), unit=unit, badge=badge, source=source)


# --- Enums ----------------------------------------------------------------------------------------------------


class RangeFalloffMode(StrEnum):
    """How abstract detection probability varies with distance inside `[0, max_range_m]`."""

    STEP = "step"
    """Constant `base_detection_prob` for `0 <= d <= max_range_m`, dropping strictly to 0 for `d > max_range_m`."""

    SMOOTH = "smooth"
    """Smooth monotone decay `base_detection_prob * (1 - (d / max_range_m) ** falloff_exponent)`, 0 for `d > max_range_m`."""


class DetectionBlockReason(StrEnum):
    """Exact reason a target was not detected (or `NONE` when all geometric gates passed)."""

    NONE = "none"
    OUT_OF_RANGE = "out_of_range"
    OUT_OF_FOV = "out_of_fov"
    OCCLUDED = "occluded"
    BELOW_THRESHOLD = "below_threshold"
    STOCHASTIC_MISS = "stochastic_miss"
    DISABLED = "disabled"


class TrackStatus(StrEnum):
    """Fused track lifecycle status across ticks."""

    UNDETECTED = "undetected"
    """Never detected by any sensor of this faction."""

    DETECTED = "detected"
    """Currently detected (clear LOS, within range and FOV of at least one active sensor this tick)."""

    STALE = "stale"
    """Previously detected, not currently visible, retaining decayed last-known pose within `memory_decay_s`."""

    LOST = "lost"
    """Previously detected, stale memory window expired; position is no longer tracked."""


class FusionRule(StrEnum):
    """Probability aggregation rule across multiple active abstract sensors observing the same target."""

    NOISY_OR = "noisy_or"
    """Independent combination `1 - prod(1 - p_i)` over sensors with clear LOS in range and FOV."""

    MAX = "max"
    """Best-sensor probability `max(p_i)` over sensors with clear LOS in range and FOV."""


# --- Small exact 3D vector / quaternion / ray-geometry helpers ------------------------------------------------


def _vsub(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] - b[0], a[1] - b[1], a[2] - b[2])


def _vadd(a: Vec3, b: Vec3) -> Vec3:
    return (a[0] + b[0], a[1] + b[1], a[2] + b[2])


def _vscale(a: Vec3, s: float) -> Vec3:
    return (a[0] * s, a[1] * s, a[2] * s)


def _vdot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _vcross(a: Vec3, b: Vec3) -> Vec3:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _vnorm(a: Vec3) -> float:
    return math.sqrt(a[0] * a[0] + a[1] * a[1] + a[2] * a[2])


def _vunit(a: Vec3) -> Vec3:
    n = _vnorm(a)
    if n <= 1e-12:
        raise SensorDetectionError("cannot normalize zero-length 3D vector")
    return (a[0] / n, a[1] / n, a[2] / n)


def _quat_from_xyzw(q: Quaternion) -> QuatWXYZ:
    n = math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w)
    if n <= 1e-12:
        raise SensorDetectionError("quaternion has zero norm")
    return (q.w / n, q.x / n, q.y / n, q.z / n)


def _quat_conj(q: QuatWXYZ) -> QuatWXYZ:
    return (q[0], -q[1], -q[2], -q[3])


def _quat_rot(q: QuatWXYZ, v: Vec3) -> Vec3:
    """Rotate 3D vector `v` by unit quaternion `q = (w, x, y, z)`."""
    w, qx, qy, qz = q
    vx, vy, vz = v
    tx = 2.0 * (qy * vz - qz * vy)
    ty = 2.0 * (qz * vx - qx * vz)
    tz = 2.0 * (qx * vy - qy * vx)
    return (
        vx + w * tx + (qy * tz - qz * ty),
        vy + w * ty + (qz * tx - qx * tz),
        vz + w * tz + (qx * ty - qy * tx),
    )


def _yaw_quat_wxyz(yaw_rad: float) -> QuatWXYZ:
    half = 0.5 * yaw_rad
    return (math.cos(half), 0.0, 0.0, math.sin(half))


def _ray_aabb_hit(
    origin: Vec3,
    direction: Vec3,
    min_pt: Vec3,
    max_pt: Vec3,
    t_min: float,
    t_max: float,
) -> float | None:
    """Slab method: returns smallest `t in [t_min, t_max]` where `origin + t * direction` hits `[min_pt, max_pt]`, else `None`."""
    lo = t_min
    hi = t_max
    for i in range(3):
        o = origin[i]
        d = direction[i]
        bmin = min_pt[i]
        bmax = max_pt[i]
        if abs(d) < 1e-15:
            if o < bmin or o > bmax:
                return None
        else:
            inv_d = 1.0 / d
            t1 = (bmin - o) * inv_d
            t2 = (bmax - o) * inv_d
            if t1 > t2:
                t1, t2 = t2, t1
            if t1 > lo:
                lo = t1
            if t2 < hi:
                hi = t2
            if lo > hi:
                return None
    return lo


def _ray_sphere_hit(
    origin: Vec3,
    direction: Vec3,
    center: Vec3,
    radius: float,
    t_min: float,
    t_max: float,
) -> float | None:
    """Returns smallest `t in [t_min, t_max]` where `origin + t * direction` hits sphere `(center, radius)`, else `None`."""
    oc = _vsub(origin, center)
    a = _vdot(direction, direction)
    if a <= 1e-18:
        return None
    half_b = _vdot(oc, direction)
    c = _vdot(oc, oc) - radius * radius
    disc = half_b * half_b - a * c
    if disc < 0.0:
        return None
    sqrt_d = math.sqrt(disc)
    t1 = (-half_b - sqrt_d) / a
    t2 = (-half_b + sqrt_d) / a
    if t1 <= t_max and t2 >= t_min:
        return max(t1, t_min)
    return None


def _ray_triangle_hit(
    origin: Vec3,
    direction: Vec3,
    v0: Vec3,
    v1: Vec3,
    v2: Vec3,
    t_min: float,
    t_max: float,
) -> float | None:
    """Möller–Trumbore ray-triangle intersection on `[t_min, t_max]` (two-sided)."""
    e1 = _vsub(v1, v0)
    e2 = _vsub(v2, v0)
    pvec = _vcross(direction, e2)
    det = _vdot(e1, pvec)
    if abs(det) < 1e-15:
        return None
    inv_det = 1.0 / det
    tvec = _vsub(origin, v0)
    u = _vdot(tvec, pvec) * inv_det
    if u < -1e-9 or u > 1.0 + 1e-9:
        return None
    qvec = _vcross(tvec, e1)
    v = _vdot(direction, qvec) * inv_det
    if v < -1e-9 or (u + v) > 1.0 + 1e-9:
        return None
    t = _vdot(e2, qvec) * inv_det
    if t_min <= t <= t_max:
        return t
    return None


def _deterministic_uniform(seed: int, sensor_id: str, target_id: str, tick: int) -> float:
    """Deterministic U(0, 1) draw derived via SHA-256 so stochastic draws are bit-for-bit reproducible."""
    payload = f"kinetra:cb06b:v1:{seed}:{sensor_id}:{target_id}:{tick}".encode("utf-8")
    digest = hashlib.sha256(payload).digest()
    # Use top 53 bits for exact IEEE-754 float64 uniform in [0, 1).
    val = int.from_bytes(digest[:8], "big") >> 11
    return val / float(1 << 53)


# --- Occluder geometry models ---------------------------------------------------------------------------------


class AabbOccluder(_Strict):
    """Axis-aligned box occluder in world frame [m]."""

    kind: Literal["aabb"] = "aabb"
    id: _Id
    min_corner: Vec3
    max_corner: Vec3
    owner_id: str | None = None
    """Optional body or entity ID that owns this occluder (ignored when ray starts or ends on that owner)."""

    @model_validator(mode="after")
    def _valid_bounds(self) -> AabbOccluder:
        for i, axis in enumerate(("x", "y", "z")):
            lo, hi = self.min_corner[i], self.max_corner[i]
            if not (math.isfinite(lo) and math.isfinite(hi)):
                raise ValueError(f"aabb occluder {self.id!r} {axis} bounds must be finite")
            if lo > hi:
                raise ValueError(f"aabb occluder {self.id!r} {axis} min {lo} > max {hi}")
        return self

    def intersect_segment(
        self,
        origin: Vec3,
        direction: Vec3,
        t_min: float,
        t_max: float,
    ) -> float | None:
        return _ray_aabb_hit(origin, direction, self.min_corner, self.max_corner, t_min, t_max)


class ObbOccluder(_Strict):
    """Oriented box occluder in world frame: center [m], half-extents [m], unit orientation quaternion `(w, x, y, z)`."""

    kind: Literal["obb"] = "obb"
    id: _Id
    center: Vec3
    half_extents: Vec3
    quat_wxyz: QuatWXYZ = (1.0, 0.0, 0.0, 0.0)
    owner_id: str | None = None

    @model_validator(mode="after")
    def _valid_obb(self) -> ObbOccluder:
        if any(not math.isfinite(c) for c in self.center):
            raise ValueError(f"obb occluder {self.id!r} center must be finite")
        if any((not math.isfinite(h) or h <= 0.0) for h in self.half_extents):
            raise ValueError(f"obb occluder {self.id!r} half_extents must be finite and > 0")
        qn = math.sqrt(sum(c * c for c in self.quat_wxyz))
        if not math.isfinite(qn) or abs(qn - 1.0) > 1e-3:
            raise ValueError(f"obb occluder {self.id!r} quat_wxyz must be unit norm, got norm={qn}")
        return self

    def intersect_segment(
        self,
        origin: Vec3,
        direction: Vec3,
        t_min: float,
        t_max: float,
    ) -> float | None:
        qn = math.sqrt(sum(c * c for c in self.quat_wxyz))
        q = (
            self.quat_wxyz[0] / qn,
            self.quat_wxyz[1] / qn,
            self.quat_wxyz[2] / qn,
            self.quat_wxyz[3] / qn,
        )
        q_inv = _quat_conj(q)
        local_origin = _quat_rot(q_inv, _vsub(origin, self.center))
        local_dir = _quat_rot(q_inv, direction)
        hx, hy, hz = self.half_extents
        return _ray_aabb_hit(local_origin, local_dir, (-hx, -hy, -hz), (hx, hy, hz), t_min, t_max)


class SphereOccluder(_Strict):
    """Sphere occluder in world frame: center [m], radius [m]."""

    kind: Literal["sphere"] = "sphere"
    id: _Id
    center: Vec3
    radius_m: _Positive
    owner_id: str | None = None

    @model_validator(mode="after")
    def _valid_sphere(self) -> SphereOccluder:
        if any(not math.isfinite(c) for c in self.center):
            raise ValueError(f"sphere occluder {self.id!r} center must be finite")
        return self

    def intersect_segment(
        self,
        origin: Vec3,
        direction: Vec3,
        t_min: float,
        t_max: float,
    ) -> float | None:
        return _ray_sphere_hit(origin, direction, self.center, self.radius_m, t_min, t_max)


class TriangleMeshOccluder(_Strict):
    """Closed or open triangle-mesh occluder in world frame (used e.g. for `RampProp` terrain wedges)."""

    kind: Literal["mesh"] = "mesh"
    id: _Id
    triangles: tuple[tuple[Vec3, Vec3, Vec3], ...] = Field(min_length=1)
    owner_id: str | None = None

    @model_validator(mode="after")
    def _valid_mesh(self) -> TriangleMeshOccluder:
        for tri in self.triangles:
            for pt in tri:
                if any(not math.isfinite(c) for c in pt):
                    raise ValueError(f"mesh occluder {self.id!r} vertex coordinates must be finite")
        return self

    def intersect_segment(
        self,
        origin: Vec3,
        direction: Vec3,
        t_min: float,
        t_max: float,
    ) -> float | None:
        best: float | None = None
        for v0, v1, v2 in self.triangles:
            hit = _ray_triangle_hit(origin, direction, v0, v1, v2, t_min, t_max if best is None else best)
            if hit is not None and (best is None or hit < best):
                best = hit
        return best


Occluder = Annotated[
    Union[AabbOccluder, ObbOccluder, SphereOccluder, TriangleMeshOccluder],
    Field(discriminator="kind"),
]


def _ramp_world_triangles(
    pos: Vec3,
    quat_wxyz: QuatWXYZ,
    local_vertices: tuple[Vec3, ...],
) -> tuple[tuple[Vec3, Vec3, Vec3], ...]:
    """Triangulate the 6-vertex triangular prism returned by `kinetra_engine.compiler.terrain.ramp_vertices`.

    Vertex layout from `ramp_vertices`:
      0: (-lx, -hy, 0)    1: (+lx, -hy, 0)    2: (+lx, -hy, rise)
      3: (-lx, +hy, 0)    4: (+lx, +hy, 0)    5: (+lx, +hy, rise)
    """
    w = tuple(_vadd(pos, _quat_rot(quat_wxyz, v)) for v in local_vertices)
    return (
        # Side faces (triangles at y = -hy and y = +hy)
        (w[0], w[1], w[2]),
        (w[3], w[5], w[4]),
        # Bottom face (z = 0)
        (w[0], w[3], w[4]),
        (w[0], w[4], w[1]),
        # Vertical back wall (x = +lx)
        (w[1], w[4], w[5]),
        (w[1], w[5], w[2]),
        # Sloped top face
        (w[0], w[2], w[5]),
        (w[0], w[5], w[3]),
    )


def occluders_from_terrain_geoms(geoms: Sequence[TerrainGeom]) -> tuple[Occluder, ...]:
    """Convert compiled `TerrainGeom` objects (`StepProp` boxes & `RampProp` wedges) into LOS occluders."""
    out: list[Occluder] = []
    for g in geoms:
        occ_id = f"terrain-{g.prop}"
        if g.type == "box":
            out.append(
                ObbOccluder(
                    id=occ_id,
                    center=g.pos,
                    half_extents=(g.size[0], g.size[1], g.size[2]),
                    quat_wxyz=g.quat,
                )
            )
        else:
            tris = _ramp_world_triangles(g.pos, g.quat, g.vertices)
            out.append(TriangleMeshOccluder(id=occ_id, triangles=tris))
    return tuple(out)


def occluders_from_terrain_props(props: Sequence[TerrainProp]) -> tuple[Occluder, ...]:
    """Convert `World.terrain_props` (`StepProp`, `RampProp`) directly into exact 3D LOS occluders."""
    return occluders_from_terrain_geoms(terrain_geoms(tuple(props)))


def occluders_from_arena_scene(scene: ArenaScene) -> tuple[Occluder, ...]:
    """Extract all static terrain occluders from a compiled `ArenaScene`."""
    return occluders_from_terrain_geoms(scene.tree.terrain)


# --- Observer & target pose models ----------------------------------------------------------------------------


class SensorPose(_Strict):
    """World-frame pose of an observer or target in SI units (`right-handed, +Z up`)."""

    entity_id: _Id
    position: Vec3
    orientation: Quaternion = Field(default_factory=lambda: Quaternion(x=0.0, y=0.0, z=0.0, w=1.0))
    faction: PlayerSlot | None = None

    @model_validator(mode="after")
    def _finite_pos(self) -> SensorPose:
        if any(not math.isfinite(c) for c in self.position):
            raise ValueError(f"entity {self.entity_id!r} position must be finite")
        return self

    @classmethod
    def from_body_pose(
        cls,
        pose: BodyPose,
        *,
        faction: PlayerSlot | None = None,
    ) -> SensorPose:
        """Build a `SensorPose` from a streamed `kinetra_core.Frame` `BodyPose`."""
        return cls(
            entity_id=pose.body,
            position=(pose.position.x, pose.position.y, pose.position.z),
            orientation=pose.orientation,
            faction=faction,
        )

    @classmethod
    def from_position_yaw(
        cls,
        entity_id: str,
        position: Vec3,
        yaw_rad: float = 0.0,
        *,
        faction: PlayerSlot | None = None,
    ) -> SensorPose:
        """Build a `SensorPose` facing `yaw_rad` about `+Z` (0 rad faces `+X`)."""
        if not math.isfinite(yaw_rad):
            raise SensorDetectionError(f"yaw_rad must be finite, got {yaw_rad}")
        half = 0.5 * yaw_rad
        return cls(
            entity_id=entity_id,
            position=position,
            orientation=Quaternion(x=0.0, y=0.0, z=math.sin(half), w=math.cos(half)),
            faction=faction,
        )


# --- Abstract SensorModel (range / FOV / occlusion / V5 badges) -----------------------------------------------


class SensorModel(_Strict):
    """Abstract game-level detection rule (CB-06b, #325; NOT a physical sensor model).

    Enforces:
    1. Range limit: `distance <= max_range_m.value`
    2. Field-of-view cone: horizontal azimuth `<= fov_rad.value / 2` and vertical elevation
       `<= vertical_fov_rad.value / 2` relative to the observer's boresight frame.
    3. Line-of-sight occlusion: zero blocking intersections along the open segment from observer
       origin (plus optional `local_offset_m`) to target.
    4. V5 provenance badges on every numeric rule parameter (`기본값` or `사용자 선언`).
    5. Mandatory honesty labels (`DETECTION_ASSUMPTION_LABEL`, `GAME_PHYSICS_SAFETY_LABEL`).
    """

    schema_version: Literal[1] = SENSOR_DETECTION_SCHEMA_VERSION
    sensor_id: _Id = "sensor-default"
    label: _NonEmpty = "기본 탐지 규칙"
    owner_faction: PlayerSlot | None = None
    enabled: bool = True

    # V5-badged numeric rule parameters (never bare unattributed constants, never claiming physical CITE specs)
    max_range_m: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_MAX_RANGE_M, Unit.M, badge=Badge.DEFAULT)
    )
    fov_rad: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_FOV_RAD, Unit.RAD, badge=Badge.DEFAULT)
    )
    vertical_fov_rad: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_VERTICAL_FOV_RAD, Unit.RAD, badge=Badge.DEFAULT)
    )
    base_detection_prob: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_BASE_DETECTION_PROB, Unit.ONE, badge=Badge.DEFAULT)
    )
    range_falloff_mode: RangeFalloffMode = RangeFalloffMode.STEP
    falloff_exponent: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_RANGE_FALLOFF_EXPONENT, Unit.ONE, badge=Badge.DEFAULT)
    )
    detection_threshold: Quantity = Field(
        default_factory=lambda: _rule_quantity(DEFAULT_DETECTION_THRESHOLD, Unit.ONE, badge=Badge.DEFAULT)
    )

    # Geometric mounting & occlusion options
    local_offset_m: Vec3 = (0.0, 0.0, 0.0)
    """Sensor origin offset in observer's local body frame [m]."""
    local_boresight: Vec3 = (1.0, 0.0, 0.0)
    """Unit boresight direction in observer's local frame (default `+X`)."""
    local_up: Vec3 = (0.0, 0.0, 1.0)
    """Unit up vector in observer's local frame orthogonal to boresight (default `+Z`)."""
    ground_occludes: bool = True
    """When True, line-of-sight rays dipping below the flat ground plane `z = 0` are blocked."""
    ray_epsilon_m: _Positive = DEFAULT_RAY_EPSILON

    # Mandatory V1 / CB-06b honesty & safety labels
    assumption_label: Literal[DETECTION_ASSUMPTION_LABEL] = DETECTION_ASSUMPTION_LABEL
    rule_label: Literal[DETECTION_RULE_SHORT_LABEL] = DETECTION_RULE_SHORT_LABEL
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL
    no_guidance_label: Literal[DETECTION_NO_GUIDANCE_LABEL] = DETECTION_NO_GUIDANCE_LABEL

    @field_validator("sensor_id", "label")
    @classmethod
    def _check_safety_text(cls, v: str, info) -> str:
        return _reject_forbidden_tokens(v, info.field_name)

    @model_validator(mode="after")
    def _validate_parameters(self) -> SensorModel:
        # 1. Verify units and allowed V5 badges (abstract game rules are DEFAULT or DECLARED, never CITE physical sensor specs)
        allowed_badges = (Badge.DEFAULT, Badge.DECLARED)

        def _check_q(q: Quantity, name: str, expected_unit: Unit) -> float:
            if q.unit is not expected_unit:
                raise ValueError(f"{name}.unit must be {expected_unit.value!r}, got {q.unit.value!r}")
            if q.badge not in allowed_badges:
                raise ValueError(
                    f"{name}.badge must be 'default' (기본값) or 'declared' (사용자 선언) for an abstract "
                    f"game detection rule (not a physical sensor model), got {q.badge.value!r}"
                )
            return q.value

        r_max = _check_q(self.max_range_m, "max_range_m", Unit.M)
        if r_max <= 0.0:
            raise ValueError(f"max_range_m must be > 0, got {r_max}")

        fov = _check_q(self.fov_rad, "fov_rad", Unit.RAD)
        if not (0.0 < fov <= 2.0 * math.pi + 1e-12):
            raise ValueError(f"fov_rad must be in (0, 2*pi], got {fov}")

        vfov = _check_q(self.vertical_fov_rad, "vertical_fov_rad", Unit.RAD)
        if not (0.0 < vfov <= math.pi + 1e-12):
            raise ValueError(f"vertical_fov_rad must be in (0, pi], got {vfov}")

        p0 = _check_q(self.base_detection_prob, "base_detection_prob", Unit.ONE)
        if not (0.0 <= p0 <= 1.0):
            raise ValueError(f"base_detection_prob must be in [0, 1], got {p0}")

        exp = _check_q(self.falloff_exponent, "falloff_exponent", Unit.ONE)
        if exp <= 0.0:
            raise ValueError(f"falloff_exponent must be > 0, got {exp}")

        thresh = _check_q(self.detection_threshold, "detection_threshold", Unit.ONE)
        if not (0.0 <= thresh <= 1.0):
            raise ValueError(f"detection_threshold must be in [0, 1], got {thresh}")

        if any(not math.isfinite(c) for c in self.local_offset_m):
            raise ValueError("local_offset_m must be finite")

        if any(not math.isfinite(c) for c in self.local_boresight) or _vnorm(self.local_boresight) <= 1e-9:
            raise ValueError("local_boresight must be a non-zero finite 3D vector")
        if any(not math.isfinite(c) for c in self.local_up) or _vnorm(self.local_up) <= 1e-9:
            raise ValueError("local_up must be a non-zero finite 3D vector")

        b_u = _vunit(self.local_boresight)
        u_u = _vunit(self.local_up)
        if abs(_vdot(b_u, u_u)) > 1.0 - 1e-6:
            raise ValueError("local_up must not be collinear with local_boresight")

        return self

    @classmethod
    def create(
        cls,
        *,
        sensor_id: str = "sensor-default",
        label: str = "기본 탐지 규칙",
        owner_faction: PlayerSlot | None = None,
        max_range_m: float | Quantity = DEFAULT_MAX_RANGE_M,
        fov_rad: float | Quantity = DEFAULT_FOV_RAD,
        vertical_fov_rad: float | Quantity = DEFAULT_VERTICAL_FOV_RAD,
        base_detection_prob: float | Quantity = DEFAULT_BASE_DETECTION_PROB,
        range_falloff_mode: RangeFalloffMode = RangeFalloffMode.STEP,
        falloff_exponent: float | Quantity = DEFAULT_RANGE_FALLOFF_EXPONENT,
        detection_threshold: float | Quantity = DEFAULT_DETECTION_THRESHOLD,
        badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DECLARED,
        source: Source | None = None,
        local_offset_m: Vec3 = (0.0, 0.0, 0.0),
        local_boresight: Vec3 = (1.0, 0.0, 0.0),
        local_up: Vec3 = (0.0, 0.0, 1.0),
        ground_occludes: bool = True,
        enabled: bool = True,
    ) -> SensorModel:
        """Ergonomic factory that wraps bare numeric rule parameters with explicit V5 `Quantity` badges."""

        def _wrap(val: float | Quantity, default_val: float, unit: Unit) -> Quantity:
            if isinstance(val, Quantity):
                return val
            is_default = val == default_val and source is None and badge is Badge.DEFAULT
            b: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT if is_default else badge
            return _rule_quantity(val, unit, badge=b, source=source)

        return cls(
            sensor_id=sensor_id,
            label=label,
            owner_faction=owner_faction,
            enabled=enabled,
            max_range_m=_wrap(max_range_m, DEFAULT_MAX_RANGE_M, Unit.M),
            fov_rad=_wrap(fov_rad, DEFAULT_FOV_RAD, Unit.RAD),
            vertical_fov_rad=_wrap(vertical_fov_rad, DEFAULT_VERTICAL_FOV_RAD, Unit.RAD),
            base_detection_prob=_wrap(base_detection_prob, DEFAULT_BASE_DETECTION_PROB, Unit.ONE),
            range_falloff_mode=range_falloff_mode,
            falloff_exponent=_wrap(falloff_exponent, DEFAULT_RANGE_FALLOFF_EXPONENT, Unit.ONE),
            detection_threshold=_wrap(detection_threshold, DEFAULT_DETECTION_THRESHOLD, Unit.ONE),
            local_offset_m=local_offset_m,
            local_boresight=local_boresight,
            local_up=local_up,
            ground_occludes=ground_occludes,
        )

    def labels(self) -> tuple[str, ...]:
        """Mandatory honesty and safety labels accompanying every detection evaluation."""
        return (
            self.assumption_label,
            self.rule_label,
            self.safety_label,
            self.no_guidance_label,
            PLAY_PHYSICS_LABEL,
        )

    def value_badges(self) -> dict[str, dict[str, str]]:
        """V5 badge & Korean label summary for every numeric rule parameter of this sensor."""
        params: tuple[tuple[str, Quantity], ...] = (
            ("max_range_m", self.max_range_m),
            ("fov_rad", self.fov_rad),
            ("vertical_fov_rad", self.vertical_fov_rad),
            ("base_detection_prob", self.base_detection_prob),
            ("falloff_exponent", self.falloff_exponent),
            ("detection_threshold", self.detection_threshold),
        )
        return {
            name: {
                "badge": q.badge.value,
                "badge_ko": BADGE_LABEL_KO[q.badge],
                "unit": q.unit.value,
                "source_ref": q.source.ref,
            }
            for name, q in params
        }

    def config_hash(self) -> str:
        """Canonical SHA-256 hash of this sensor rule configuration for deterministic replay provenance."""
        return _sha256(self.model_dump(mode="json"))

    def world_origin(self, observer: SensorPose) -> Vec3:
        """Compute the sensor's world-frame origin from `observer` pose and `local_offset_m`."""
        q = _quat_from_xyzw(observer.orientation)
        return _vadd(observer.position, _quat_rot(q, self.local_offset_m))

    def world_basis(self, observer: SensorPose) -> tuple[Vec3, Vec3, Vec3]:
        """Orthonormal right-handed sensor frame `(forward, left, up)` in world coordinates."""
        q = _quat_from_xyzw(observer.orientation)
        fwd = _vunit(_quat_rot(q, _vunit(self.local_boresight)))
        raw_up = _vunit(_quat_rot(q, _vunit(self.local_up)))
        left = _vunit(_vcross(raw_up, fwd))
        up = _vunit(_vcross(fwd, left))
        return fwd, left, up

    def check_range(self, observer: SensorPose, target: SensorPose) -> tuple[bool, float]:
        """Return `(within_range, distance_m)` from sensor world origin to target position."""
        origin = self.world_origin(observer)
        dist = _vnorm(_vsub(target.position, origin))
        return (dist <= self.max_range_m.value + 1e-12, dist)

    def check_fov(self, observer: SensorPose, target: SensorPose) -> tuple[bool, float, float, float]:
        """Return `(in_fov, total_angle_rad, azimuth_rad, elevation_rad)` relative to sensor boresight.

        - `azimuth_rad`: signed horizontal angle in `[-pi, pi]` around sensor `up` (`+` is left).
        - `elevation_rad`: signed vertical angle in `[-pi/2, pi/2]` above the sensor horizontal plane.
        - `total_angle_rad`: 3D cone angle in `[0, pi]` between boresight and target direction.
        - A target coincident with the sensor origin (`distance <= 1e-12`) is trivially in FOV (`0, 0, 0`).
        """
        origin = self.world_origin(observer)
        delta = _vsub(target.position, origin)
        dist = _vnorm(delta)
        if dist <= 1e-12:
            return (True, 0.0, 0.0, 0.0)

        fwd, left, up = self.world_basis(observer)
        dx = _vdot(delta, fwd)
        dy = _vdot(delta, left)
        dz = _vdot(delta, up)

        cos_total = max(-1.0, min(1.0, dx / dist))
        total_angle = math.acos(cos_total)
        azimuth = math.atan2(dy, dx)
        horiz = math.hypot(dx, dy)
        elevation = math.atan2(dz, horiz)

        half_h = 0.5 * self.fov_rad.value + 1e-12
        half_v = 0.5 * self.vertical_fov_rad.value + 1e-12

        # When horizontal FOV is full 360 deg (2*pi), azimuth check always passes; otherwise require |azimuth| <= half_h.
        h_ok = (self.fov_rad.value >= 2.0 * math.pi - 1e-9) or (abs(azimuth) <= half_h)
        # When vertical FOV is full 180 deg (pi), elevation check always passes; otherwise require |elevation| <= half_v.
        v_ok = (self.vertical_fov_rad.value >= math.pi - 1e-9) or (abs(elevation) <= half_v)

        return (h_ok and v_ok, total_angle, azimuth, elevation)

    def check_occlusion(
        self,
        observer: SensorPose,
        target: SensorPose,
        occluders: Sequence[Occluder] = (),
        *,
        ignored_owners: Iterable[str] = (),
    ) -> tuple[bool, str | None, float | None]:
        """Check geometric line-of-sight from sensor origin to target against all `occluders`.

        Returns `(has_line_of_sight, blocking_occluder_id, blocking_distance_m)`.
        Occluders whose `owner_id` matches `observer.entity_id`, `target.entity_id`, or `ignored_owners`
        are ignored so a vehicle's own hull or target's own hull does not self-occlude its center point.
        """
        origin = self.world_origin(observer)
        delta = _vsub(target.position, origin)
        dist = _vnorm(delta)
        if dist <= self.ray_epsilon_m * 2.0:
            return (True, None, None)

        direction = (delta[0] / dist, delta[1] / dist, delta[2] / dist)
        t_min = self.ray_epsilon_m
        t_max = dist - self.ray_epsilon_m

        # Ground plane occlusion (flat z = 0 plane, right-handed +Z up)
        best_t: float | None = None
        best_id: str | None = None
        if self.ground_occludes:
            z0 = origin[2]
            z1 = target.position[2]
            if (z0 < -self.ray_epsilon_m) or (z1 < -self.ray_epsilon_m):
                if abs(direction[2]) > 1e-15:
                    t_ground = -z0 / direction[2]
                    if t_min <= t_ground <= t_max:
                        best_t = t_ground
                        best_id = "ground"
                    elif z0 < -self.ray_epsilon_m and z1 < -self.ray_epsilon_m:
                        best_t = t_min
                        best_id = "ground"
                else:
                    best_t = t_min
                    best_id = "ground"

        excluded = {observer.entity_id, target.entity_id}
        excluded.update(ignored_owners)

        for occ in occluders:
            if occ.owner_id is not None and occ.owner_id in excluded:
                continue
            search_max = t_max if best_t is None else best_t
            hit_t = occ.intersect_segment(origin, direction, t_min, search_max)
            if hit_t is not None and (best_t is None or hit_t < best_t):
                best_t = hit_t
                best_id = occ.id

        if best_id is not None:
            return (False, best_id, best_t)
        return (True, None, None)

    def compute_probability(
        self,
        *,
        distance_m: float,
        in_range: bool,
        in_fov: bool,
        has_line_of_sight: bool,
    ) -> float:
        """Compute abstract game-rule detection probability in `[0.0, 1.0]`.

        Guaranteed zero whenever ANY hard geometric gate (`enabled`, `in_range`, `in_fov`,
        `has_line_of_sight`) fails.
        """
        if not (self.enabled and in_range and in_fov and has_line_of_sight):
            return 0.0
        p0 = self.base_detection_prob.value
        if self.range_falloff_mode is RangeFalloffMode.STEP:
            return max(0.0, min(1.0, p0))
        ratio = min(1.0, max(0.0, distance_m / self.max_range_m.value))
        falloff = max(0.0, 1.0 - (ratio ** self.falloff_exponent.value))
        return max(0.0, min(1.0, p0 * falloff))

    def evaluate(
        self,
        observer: SensorPose,
        target: SensorPose,
        occluders: Sequence[Occluder] = (),
        *,
        tick: int = 0,
        sim_time_s: float = 0.0,
        stochastic: bool = False,
        seed: int = 0,
        ignored_owners: Iterable[str] = (),
    ) -> DetectionResult:
        """Evaluate detection of `target` by `observer` under this abstract `SensorModel`.

        Hard rule guarantees (CB-06b DoD):
        - Out of range (`distance > max_range_m`): `detected=False`, `detection_probability=0.0`,
          `blocked_by=DetectionBlockReason.OUT_OF_RANGE`.
        - Outside FOV cone: `detected=False`, `detection_probability=0.0`,
          `blocked_by=DetectionBlockReason.OUT_OF_FOV`.
        - Blocked by any occluder (or ground): `detected=False`, `detection_probability=0.0`,
          `blocked_by=DetectionBlockReason.OCCLUDED`, `blocking_occluder_id=<id>`.
        """
        if tick < 0 or tick > MAX_TICK:
            raise SensorDetectionError(f"tick must be in [0, {MAX_TICK}], got {tick}")
        if not math.isfinite(sim_time_s) or sim_time_s < 0.0:
            raise SensorDetectionError(f"sim_time_s must be finite and >= 0, got {sim_time_s}")
        if seed < 0 or seed > MAX_SEED:
            raise SensorDetectionError(f"seed must be in [0, {MAX_SEED}], got {seed}")

        in_range, dist = self.check_range(observer, target)
        in_fov, total_angle, azimuth, elevation = self.check_fov(observer, target)
        has_los, blocker_id, blocker_dist = self.check_occlusion(
            observer,
            target,
            occluders,
            ignored_owners=ignored_owners,
        )

        if not self.enabled:
            return DetectionResult(
                tick=tick,
                sim_time_s=sim_time_s,
                sensor_id=self.sensor_id,
                observer_id=observer.entity_id,
                target_id=target.entity_id,
                observer_faction=observer.faction or self.owner_faction,
                target_faction=target.faction,
                distance_m=dist,
                total_angle_rad=total_angle,
                azimuth_rad=azimuth,
                elevation_rad=elevation,
                in_range=in_range,
                in_fov=in_fov,
                has_line_of_sight=has_los,
                blocking_occluder_id=blocker_id,
                blocking_distance_m=blocker_dist,
                detection_probability=0.0,
                detected=False,
                blocked_by=DetectionBlockReason.DISABLED,
                stochastic_draw=None,
                parameter_badges=self.value_badges(),
                labels=self.labels(),
            )

        prob = self.compute_probability(
            distance_m=dist,
            in_range=in_range,
            in_fov=in_fov,
            has_line_of_sight=has_los,
        )

        draw: float | None = None
        if not in_range:
            detected = False
            reason = DetectionBlockReason.OUT_OF_RANGE
        elif not in_fov:
            detected = False
            reason = DetectionBlockReason.OUT_OF_FOV
        elif not has_los:
            detected = False
            reason = DetectionBlockReason.OCCLUDED
        elif stochastic:
            draw = _deterministic_uniform(seed, self.sensor_id, target.entity_id, tick)
            detected = draw < prob
            reason = DetectionBlockReason.NONE if detected else DetectionBlockReason.STOCHASTIC_MISS
        else:
            detected = prob >= self.detection_threshold.value and prob > 0.0
            reason = DetectionBlockReason.NONE if detected else DetectionBlockReason.BELOW_THRESHOLD

        return DetectionResult(
            tick=tick,
            sim_time_s=sim_time_s,
            sensor_id=self.sensor_id,
            observer_id=observer.entity_id,
            target_id=target.entity_id,
            observer_faction=observer.faction or self.owner_faction,
            target_faction=target.faction,
            distance_m=dist,
            total_angle_rad=total_angle,
            azimuth_rad=azimuth,
            elevation_rad=elevation,
            in_range=in_range,
            in_fov=in_fov,
            has_line_of_sight=has_los,
            blocking_occluder_id=blocker_id,
            blocking_distance_m=blocker_dist,
            detection_probability=prob,
            detected=detected,
            blocked_by=reason,
            stochastic_draw=draw,
            parameter_badges=self.value_badges(),
            labels=self.labels(),
        )


# --- Per-sensor detection output model ------------------------------------------------------------------------


class DetectionResult(_Strict):
    """Result of evaluating one abstract `SensorModel` against one target at one tick."""

    schema_version: Literal[1] = SENSOR_DETECTION_SCHEMA_VERSION
    tick: _Tick
    sim_time_s: _NonNegative
    sensor_id: _Id
    observer_id: _Id
    target_id: _Id
    observer_faction: PlayerSlot | None = None
    target_faction: PlayerSlot | None = None

    distance_m: _NonNegative
    total_angle_rad: _NonNegative
    azimuth_rad: _Finite
    elevation_rad: _Finite

    in_range: bool
    in_fov: bool
    has_line_of_sight: bool
    blocking_occluder_id: str | None = None
    blocking_distance_m: _NonNegative | None = None

    detection_probability: _Prob
    detected: bool
    blocked_by: DetectionBlockReason
    stochastic_draw: _Prob | None = None

    parameter_badges: dict[str, dict[str, str]]
    assumption_label: Literal[DETECTION_ASSUMPTION_LABEL] = DETECTION_ASSUMPTION_LABEL
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL
    labels: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _consistent_gates(self) -> DetectionResult:
        if self.detected and not (self.in_range and self.in_fov and self.has_line_of_sight):
            raise ValueError("detected cannot be True when range, FOV, or line-of-sight gate failed")
        if not (self.in_range and self.in_fov and self.has_line_of_sight) and self.detection_probability != 0.0:
            raise ValueError("detection_probability must be 0.0 whenever a geometric gate failed")
        return self


# --- Assumption table integration (CB-06b DoD + V5 badges) ----------------------------------------------------


class DetectionAssumptionRow(_Strict):
    """Structured assumption-table entry disclosing that detection is an abstract game rule, never a physical sensor."""

    key: str
    label: str
    model_label: Literal[DETECTION_ASSUMPTION_LABEL] = DETECTION_ASSUMPTION_LABEL
    rule_label: Literal[DETECTION_RULE_SHORT_LABEL] = DETECTION_RULE_SHORT_LABEL
    quantity: Quantity
    badge_ko: str
    is_physical_sensor_model: Literal[False] = False

    @model_validator(mode="after")
    def _badge_matches(self) -> DetectionAssumptionRow:
        expected = BADGE_LABEL_KO[self.quantity.badge]
        if self.badge_ko != expected:
            raise ValueError(f"badge_ko {self.badge_ko!r} does not match quantity.badge {expected!r}")
        return self


def detection_assumption_rows(sensor: SensorModel) -> tuple[DetectionAssumptionRow, ...]:
    """Return structured assumption-table rows for `sensor` with `DETECTION_ASSUMPTION_LABEL` and V5 badges."""
    prefix = f"detection_{sensor.sensor_id.replace('-', '_')}"
    specs: tuple[tuple[str, str, Quantity], ...] = (
        (f"{prefix}_max_range_m", f"{DETECTION_ASSUMPTION_LABEL} — 최대 탐지 거리", sensor.max_range_m),
        (f"{prefix}_fov_rad", f"{DETECTION_ASSUMPTION_LABEL} — 수평 시야각", sensor.fov_rad),
        (f"{prefix}_vertical_fov_rad", f"{DETECTION_ASSUMPTION_LABEL} — 수직 시야각", sensor.vertical_fov_rad),
        (
            f"{prefix}_base_detection_prob",
            f"{DETECTION_ASSUMPTION_LABEL} — 기본 탐지 확률",
            sensor.base_detection_prob,
        ),
        (
            f"{prefix}_detection_threshold",
            f"{DETECTION_ASSUMPTION_LABEL} — 탐지 판정 임계값",
            sensor.detection_threshold,
        ),
    )
    return tuple(
        DetectionAssumptionRow(
            key=k,
            label=lbl,
            quantity=q,
            badge_ko=BADGE_LABEL_KO[q.badge],
        )
        for k, lbl, q in specs
    )


def detection_core_assumptions(sensor: SensorModel) -> tuple[Assumption, ...]:
    """Export `kinetra_core.Assumption` rows so `AssumptionTable` / verdict cards can display the rule verbatim."""
    prefix = f"detection_{sensor.sensor_id.replace('-', '_')}"
    return (
        Assumption(
            key=f"{prefix}_max_range_m",
            label=f"{DETECTION_ASSUMPTION_LABEL}: 최대 거리",
            value=sensor.max_range_m,
            distribution=FixedDistribution(kind="fixed"),
            confidence=Confidence.LOW,
            editable=True,
        ),
        Assumption(
            key=f"{prefix}_fov_rad",
            label=f"{DETECTION_ASSUMPTION_LABEL}: 시야각",
            value=sensor.fov_rad,
            distribution=FixedDistribution(kind="fixed"),
            confidence=Confidence.LOW,
            editable=True,
        ),
        Assumption(
            key=f"{prefix}_base_prob",
            label=f"{DETECTION_ASSUMPTION_LABEL}: 기본 확률",
            value=sensor.base_detection_prob,
            distribution=FixedDistribution(kind="fixed"),
            confidence=Confidence.LOW,
            editable=True,
        ),
    )


# --- Sensor fusion state & multi-sensor tracker ---------------------------------------------------------------


class FusedTrack(_Strict):
    """Fused per-target visibility & belief state for one faction across all its abstract sensors."""

    target_id: _Id
    target_faction: PlayerSlot | None = None
    status: TrackStatus
    currently_detected: bool
    """True iff at least one active sensor currently detects `target_id` with clear LOS inside range & FOV."""
    fused_probability: _Prob
    """Current-tick fused probability across active sensors (strictly 0.0 when no sensor has clear LOS in range/FOV)."""
    decayed_confidence: _Prob
    """Confidence including decayed stale belief when `status == STALE`; equals `fused_probability` when live."""
    detecting_sensor_ids: tuple[str, ...] = ()
    """IDs of sensors actively detecting `target_id` on this tick."""
    last_known_position: Vec3 | None = None
    """Last observed world position [m] (None if `UNDETECTED` or `LOST`)."""
    last_seen_tick: _Tick | None = None
    last_seen_time_s: _NonNegative | None = None
    time_since_last_seen_s: _NonNegative | None = None
    observations: tuple[DetectionResult, ...] = ()

    @model_validator(mode="after")
    def _consistent_status(self) -> FusedTrack:
        if self.currently_detected and self.status is not TrackStatus.DETECTED:
            raise ValueError("currently_detected=True requires status=TrackStatus.DETECTED")
        if not self.currently_detected and self.status is TrackStatus.DETECTED:
            raise ValueError("status=TrackStatus.DETECTED requires currently_detected=True")
        if self.currently_detected and not self.detecting_sensor_ids:
            raise ValueError("currently_detected=True requires at least one detecting_sensor_ids entry")
        if self.status in (TrackStatus.UNDETECTED, TrackStatus.LOST) and self.last_known_position is not None:
            raise ValueError(f"status={self.status.value} must not expose last_known_position")
        return self


class SensorFusionState(_Strict):
    """Immutable snapshot of a faction's fused abstract-detection visibility state at one tick."""

    schema_version: Literal[1] = SENSOR_DETECTION_SCHEMA_VERSION
    faction: PlayerSlot
    tick: _Tick
    sim_time_s: _NonNegative
    fusion_rule: FusionRule
    memory_decay_s: Quantity
    sensor_ids: tuple[str, ...]
    tracks: dict[str, FusedTrack]
    detected_target_ids: tuple[str, ...]
    stale_target_ids: tuple[str, ...]
    assumption_rows: tuple[DetectionAssumptionRow, ...]
    assumption_label: Literal[DETECTION_ASSUMPTION_LABEL] = DETECTION_ASSUMPTION_LABEL
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL
    labels: tuple[str, ...] = ()

    def is_target_detected(self, target_id: str) -> bool:
        """True iff `target_id` is currently live-detected on this tick."""
        track = self.tracks.get(target_id)
        return track is not None and track.currently_detected

    def state_hash(self) -> str:
        """Deterministic SHA-256 digest of this fusion snapshot for replay verification (V4)."""
        return _sha256(self.model_dump(mode="json"))


class SensorFusionTracker:
    """Stateful multi-sensor visibility tracker for one faction (`PlayerSlot`).

    Aggregates evaluations from one or more `SensorModel` instances owned by `faction` over ticks:
    - Computes instantaneous fused detection probability (`NOISY_OR` or `MAX`) exclusively from
      sensors that passed range, FOV, and LOS occlusion checks.
    - Maintains deterministic stale-track memory decay (`memory_decay_s`) without fabricating live
      detections behind cover or beyond range.
    - Purely observational: never mutates physics state, never produces guidance or auto-aim outputs.
    """

    def __init__(
        self,
        faction: PlayerSlot,
        sensors: Sequence[SensorModel],
        *,
        fusion_rule: FusionRule = FusionRule.NOISY_OR,
        memory_decay_s: float | Quantity = DEFAULT_MEMORY_DECAY_S,
        fused_threshold: float = DEFAULT_DETECTION_THRESHOLD,
        stochastic: bool = False,
        seed: int = 0,
    ) -> None:
        if not sensors:
            raise SensorDetectionError("SensorFusionTracker requires at least one SensorModel")
        seen_ids: set[str] = set()
        for s in sensors:
            if s.sensor_id in seen_ids:
                raise SensorDetectionError(f"duplicate sensor_id {s.sensor_id!r} in SensorFusionTracker")
            if s.owner_faction is not None and s.owner_faction is not faction:
                raise SensorDetectionError(
                    f"sensor {s.sensor_id!r} belongs to {s.owner_faction.value}, not {faction.value}"
                )
            seen_ids.add(s.sensor_id)

        if isinstance(memory_decay_s, Quantity):
            decay_q = memory_decay_s
        else:
            if not math.isfinite(memory_decay_s) or memory_decay_s < 0.0:
                raise SensorDetectionError(f"memory_decay_s must be finite and >= 0, got {memory_decay_s}")
            badge = Badge.DEFAULT if memory_decay_s == DEFAULT_MEMORY_DECAY_S else Badge.DECLARED
            decay_q = _rule_quantity(memory_decay_s, Unit.S, badge=badge)

        if decay_q.unit is not Unit.S or decay_q.value < 0.0:
            raise SensorDetectionError(f"memory_decay_s must be a non-negative Quantity in Unit.S, got {decay_q}")
        if decay_q.badge not in (Badge.DEFAULT, Badge.DECLARED):
            raise SensorDetectionError(
                f"memory_decay_s badge must be default or declared, got {decay_q.badge.value!r}"
            )
        if not math.isfinite(fused_threshold) or not (0.0 <= fused_threshold <= 1.0):
            raise SensorDetectionError(f"fused_threshold must be in [0, 1], got {fused_threshold}")
        if seed < 0 or seed > MAX_SEED:
            raise SensorDetectionError(f"seed must be in [0, {MAX_SEED}], got {seed}")

        self._faction = faction
        self._sensors: tuple[SensorModel, ...] = tuple(sensors)
        self._fusion_rule = fusion_rule
        self._memory_decay_q = decay_q
        self._fused_threshold = fused_threshold
        self._stochastic = stochastic
        self._seed = seed
        self._last_tick: int = -1
        # Track memory: target_id -> (last_pos, last_tick, last_time_s, last_prob, target_faction)
        self._memory: dict[str, tuple[Vec3, int, float, float, PlayerSlot | None]] = {}
        self._latest_state: SensorFusionState | None = None

    @property
    def faction(self) -> PlayerSlot:
        return self._faction

    @property
    def sensors(self) -> tuple[SensorModel, ...]:
        return self._sensors

    @property
    def latest_state(self) -> SensorFusionState | None:
        return self._latest_state

    def reset(self) -> None:
        """Clear all tracked target history and reset tick cursor."""
        self._last_tick = -1
        self._memory.clear()
        self._latest_state = None

    def assumption_rows(self) -> tuple[DetectionAssumptionRow, ...]:
        """All V5-badged assumption rows across this faction's sensors."""
        rows: list[DetectionAssumptionRow] = []
        for s in self._sensors:
            rows.extend(detection_assumption_rows(s))
        rows.append(
            DetectionAssumptionRow(
                key=f"detection_{self._faction.value}_memory_decay_s",
                label=f"{DETECTION_ASSUMPTION_LABEL} — 추적 잔류 시간",
                quantity=self._memory_decay_q,
                badge_ko=BADGE_LABEL_KO[self._memory_decay_q.badge],
            )
        )
        return tuple(rows)

    def update(
        self,
        *,
        tick: int,
        sim_time_s: float,
        observers: Mapping[str, SensorPose] | SensorPose,
        targets: Sequence[SensorPose],
        occluders: Sequence[Occluder] = (),
        ignored_owners: Iterable[str] = (),
    ) -> SensorFusionState:
        """Advance sensor fusion by one tick and return an immutable `SensorFusionState`.

        `observers` may be:
        - A single `SensorPose` (shared by all sensors mounted on that body), or
        - A mapping `sensor_id -> SensorPose` (for multi-body / distributed faction sensors).
        """
        if tick < 0 or tick > MAX_TICK:
            raise SensorDetectionError(f"tick must be in [0, {MAX_TICK}], got {tick}")
        if tick < self._last_tick:
            raise SensorDetectionError(
                f"SensorFusionTracker ticks must be non-decreasing: got {tick} after {self._last_tick}"
            )
        if not math.isfinite(sim_time_s) or sim_time_s < 0.0:
            raise SensorDetectionError(f"sim_time_s must be finite and >= 0, got {sim_time_s}")

        self._last_tick = tick
        ignored_tuple = tuple(ignored_owners)

        # Resolve per-sensor observer pose
        sensor_obs: list[tuple[SensorModel, SensorPose]] = []
        for s in self._sensors:
            if isinstance(observers, SensorPose):
                obs_pose = observers
            else:
                if s.sensor_id not in observers:
                    raise SensorDetectionError(
                        f"missing observer pose for sensor {s.sensor_id!r} in faction {self._faction.value}"
                    )
                obs_pose = observers[s.sensor_id]
            sensor_obs.append((s, obs_pose))

        tracks: dict[str, FusedTrack] = {}
        seen_target_ids: set[str] = set()

        for target in targets:
            if target.entity_id in seen_target_ids:
                raise SensorDetectionError(f"duplicate target entity_id {target.entity_id!r} in update()")
            seen_target_ids.add(target.entity_id)

            obs_results: list[DetectionResult] = []
            probs: list[float] = []
            detecting_ids: list[str] = []

            for sensor, obs_pose in sensor_obs:
                res = sensor.evaluate(
                    obs_pose,
                    target,
                    occluders,
                    tick=tick,
                    sim_time_s=sim_time_s,
                    stochastic=self._stochastic,
                    seed=self._seed,
                    ignored_owners=ignored_tuple,
                )
                obs_results.append(res)
                if res.detection_probability > 0.0:
                    probs.append(res.detection_probability)
                if res.detected:
                    detecting_ids.append(sensor.sensor_id)

            # Fuse probabilities exclusively across sensors with positive (in-range, in-FOV, clear-LOS) probability
            if not probs:
                fused_p = 0.0
            elif self._fusion_rule is FusionRule.NOISY_OR:
                miss_prod = 1.0
                for p in probs:
                    miss_prod *= 1.0 - p
                fused_p = max(0.0, min(1.0, 1.0 - miss_prod))
            else:
                fused_p = max(probs)

            # Determine fused live detection
            if not probs:
                live_detected = False
            elif detecting_ids:
                live_detected = True
            elif not self._stochastic and fused_p >= self._fused_threshold:
                # Multiple weak clear-LOS sensors combined via NOISY_OR can cross fused_threshold
                live_detected = True
                detecting_ids = [r.sensor_id for r in obs_results if r.detection_probability > 0.0]
            else:
                live_detected = False

            if live_detected:
                self._memory[target.entity_id] = (
                    target.position,
                    tick,
                    sim_time_s,
                    fused_p,
                    target.faction,
                )
                tracks[target.entity_id] = FusedTrack(
                    target_id=target.entity_id,
                    target_faction=target.faction,
                    status=TrackStatus.DETECTED,
                    currently_detected=True,
                    fused_probability=fused_p,
                    decayed_confidence=fused_p,
                    detecting_sensor_ids=tuple(detecting_ids),
                    last_known_position=target.position,
                    last_seen_tick=tick,
                    last_seen_time_s=sim_time_s,
                    time_since_last_seen_s=0.0,
                    observations=tuple(obs_results),
                )
            else:
                tracks[target.entity_id] = self._build_non_live_track(
                    target_id=target.entity_id,
                    target_faction=target.faction,
                    sim_time_s=sim_time_s,
                    fused_p=fused_p,
                    observations=tuple(obs_results),
                )

        # Also update previously remembered targets absent from `targets` this tick
        for tid in sorted(self._memory):
            if tid not in tracks:
                _, _, _, _, tfac = self._memory[tid]
                tracks[tid] = self._build_non_live_track(
                    target_id=tid,
                    target_faction=tfac,
                    sim_time_s=sim_time_s,
                    fused_p=0.0,
                    observations=(),
                )

        detected_ids = tuple(sorted(tid for tid, tr in tracks.items() if tr.currently_detected))
        stale_ids = tuple(sorted(tid for tid, tr in tracks.items() if tr.status is TrackStatus.STALE))

        labels = (
            DETECTION_ASSUMPTION_LABEL,
            DETECTION_RULE_SHORT_LABEL,
            GAME_PHYSICS_SAFETY_LABEL,
            DETECTION_NO_GUIDANCE_LABEL,
            PLAY_PHYSICS_LABEL,
        )

        state = SensorFusionState(
            faction=self._faction,
            tick=tick,
            sim_time_s=sim_time_s,
            fusion_rule=self._fusion_rule,
            memory_decay_s=self._memory_decay_q,
            sensor_ids=tuple(s.sensor_id for s in self._sensors),
            tracks=tracks,
            detected_target_ids=detected_ids,
            stale_target_ids=stale_ids,
            assumption_rows=self.assumption_rows(),
            labels=labels,
        )
        self._latest_state = state
        return state

    def _build_non_live_track(
        self,
        *,
        target_id: str,
        target_faction: PlayerSlot | None,
        sim_time_s: float,
        fused_p: float,
        observations: tuple[DetectionResult, ...],
    ) -> FusedTrack:
        mem = self._memory.get(target_id)
        if mem is None:
            return FusedTrack(
                target_id=target_id,
                target_faction=target_faction,
                status=TrackStatus.UNDETECTED,
                currently_detected=False,
                fused_probability=fused_p,
                decayed_confidence=0.0,
                detecting_sensor_ids=(),
                last_known_position=None,
                last_seen_tick=None,
                last_seen_time_s=None,
                time_since_last_seen_s=None,
                observations=observations,
            )

        last_pos, last_tick, last_time_s, last_prob, mem_faction = mem
        dt = max(0.0, sim_time_s - last_time_s)
        decay_window = self._memory_decay_q.value
        if decay_window > 0.0 and dt <= decay_window:
            # Linear-to-zero / smooth confidence decay within memory_decay_s
            decayed = max(0.0, min(1.0, last_prob * (1.0 - dt / decay_window)))
            return FusedTrack(
                target_id=target_id,
                target_faction=target_faction or mem_faction,
                status=TrackStatus.STALE,
                currently_detected=False,
                fused_probability=fused_p,
                decayed_confidence=decayed,
                detecting_sensor_ids=(),
                last_known_position=last_pos,
                last_seen_tick=last_tick,
                last_seen_time_s=last_time_s,
                time_since_last_seen_s=dt,
                observations=observations,
            )

        # Memory expired -> LOST
        return FusedTrack(
            target_id=target_id,
            target_faction=target_faction or mem_faction,
            status=TrackStatus.LOST,
            currently_detected=False,
            fused_probability=fused_p,
            decayed_confidence=0.0,
            detecting_sensor_ids=(),
            last_known_position=None,
            last_seen_tick=last_tick,
            last_seen_time_s=last_time_s,
            time_since_last_seen_s=dt,
            observations=observations,
        )


# --- Arena Frame helper (connects directly to PvpArenaSession frames) -----------------------------------------


def evaluate_arena_frame_detection(
    frame: Frame,
    arena: ArenaScene,
    *,
    p1_tracker: SensorFusionTracker | None = None,
    p2_tracker: SensorFusionTracker | None = None,
    extra_occluders: Sequence[Occluder] = (),
) -> dict[PlayerSlot, SensorFusionState]:
    """Evaluate mutual faction detection on one `PvpArenaSession` `Frame`.

    Extracts each faction's body poses from `frame.poses` using `arena.body_owner`, uses the arena's
    compiled terrain props (`occluders_from_arena_scene(arena)`) plus `extra_occluders` for LOS occlusion,
    and updates the supplied `SensorFusionTracker` instances.
    """
    poses_by_faction: dict[PlayerSlot, list[SensorPose]] = {
        PlayerSlot.P1: [],
        PlayerSlot.P2: [],
    }
    for bp in frame.poses:
        owner = arena.body_owner.get(bp.body)
        if owner is not None:
            poses_by_faction[owner].append(SensorPose.from_body_pose(bp, faction=owner))

    occluders = occluders_from_arena_scene(arena) + tuple(extra_occluders)
    out: dict[PlayerSlot, SensorFusionState] = {}

    for slot, tracker in ((PlayerSlot.P1, p1_tracker), (PlayerSlot.P2, p2_tracker)):
        if tracker is None:
            continue
        if tracker.faction is not slot:
            raise SensorDetectionError(
                f"tracker for {slot.value} has mismatched faction {tracker.faction.value}"
            )
        own_poses = poses_by_faction[slot]
        enemy_poses = poses_by_faction[slot.opponent]
        if not own_poses:
            raise SensorDetectionError(f"no bodies found in frame for faction {slot.value}")
        # Use root (first sorted) body of own faction as default mounting pose
        own_poses_sorted = sorted(own_poses, key=lambda p: p.entity_id)
        enemy_poses_sorted = sorted(enemy_poses, key=lambda p: p.entity_id)
        out[slot] = tracker.update(
            tick=frame.tick,
            sim_time_s=frame.sim_time_s,
            observers=own_poses_sorted[0],
            targets=enemy_poses_sorted,
            occluders=occluders,
        )

    return out


__all__ = [
    "DEFAULT_BASE_DETECTION_PROB",
    "DEFAULT_DETECTION_THRESHOLD",
    "DEFAULT_FOV_RAD",
    "DEFAULT_MAX_RANGE_M",
    "DEFAULT_MEMORY_DECAY_S",
    "DEFAULT_RANGE_FALLOFF_EXPONENT",
    "DEFAULT_RAY_EPSILON",
    "DEFAULT_SENSOR_SOURCE",
    "DEFAULT_VERTICAL_FOV_RAD",
    "DETECTION_ASSUMPTION_LABEL",
    "DETECTION_NO_GUIDANCE_LABEL",
    "DETECTION_RULE_SHORT_LABEL",
    "SENSOR_DETECTION_SCHEMA_VERSION",
    "AabbOccluder",
    "DetectionAssumptionRow",
    "DetectionBlockReason",
    "DetectionResult",
    "FusedTrack",
    "FusionRule",
    "ObbOccluder",
    "Occluder",
    "RangeFalloffMode",
    "SensorDetectionError",
    "SensorFusionState",
    "SensorFusionTracker",
    "SensorModel",
    "SensorPose",
    "SphereOccluder",
    "TrackStatus",
    "TriangleMeshOccluder",
    "detection_assumption_rows",
    "detection_core_assumptions",
    "evaluate_arena_frame_detection",
    "occluders_from_arena_scene",
    "occluders_from_terrain_geoms",
    "occluders_from_terrain_props",
]
