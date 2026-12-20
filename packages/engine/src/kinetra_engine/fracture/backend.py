"""Backend-neutral fracture contract, MuJoCo 4.0 adapter, and backend registry (PH-01, #838).

Design invariants:
  - Thin, strictly backend-neutral contract (`FractureSceneSpec` -> `FractureTakeResult`):
    ZERO engine-native objects (`mujoco.MjModel`, `physika.Scene`, Jolt handles, etc.)
    leak across the boundary.
  - Coordinate convention (C-01a): SI units (m, kg, s, rad), right-handed, +Z up,
    unit quaternions stored in XYZW order `(qx, qy, qz, qw)`.
    (MuJoCo internally stores `(w, x, y, z)`; `MujocoFractureBackend` converts cleanly
    to `(x, y, z, w)` at the adapter boundary.)
  - V1 / V5 / CB-03 invariants:
      * Gravity & ground friction are loaded strictly from `data/bodies/{earth,mars,moon}.json`
        via `kinetra_core.load_body` (zero hardcoded gravity/density literals).
      * Every `FractureTakeResult` carries `gravity_m_s2: Quantity` with its original
        `Badge.CITE` and `Source` provenance, `model_label = "단순화 모델(FEM 아님)"`,
        `game_physics_disclaimer`, H1 `PlatformTag`, and deterministic SHA-256 `trajectory_hash`.
      * `guard_fracture_safety` runs on `scene_id`, every body name, material ID, and
        directive target before invoking any physics backend.
  - Studio FR-02 compatibility: `FractureTakeResult.to_studio_json()` serializes
    `schema_version = "kinetra-fracture-take/1"` with compact per-frame piece poses
    (`position`, `quaternion` in XYZW) and optional sparse `dust_frames` directly
    consumable by the Three.js FR-02 `InstancedMesh` debris pool.
"""

from __future__ import annotations

import hashlib
import math
from typing import Any, Literal, Protocol, runtime_checkable

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    PlatformTag,
    Quantity,
    load_body,
)

from .deformation import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_OUT_OF_MODEL,
    guard_fracture_safety,
    load_fracture_material,
)
from .mujoco_shatter import ShatterConfig, run_shatter_simulation
from .voronoi import MAX_ACTIVE_SHARDS, MIN_ACTIVE_SHARDS

FRACTURE_TAKE_SCHEMA_VERSION: str = "kinetra-fracture-take/1"
MUJOCO_BACKEND_ID: str = f"mujoco_{mujoco.__version__}"
MUJOCO_MAX_RECOMMENDED_SHARDS: int = MAX_ACTIVE_SHARDS

PlanetId = Literal["earth", "mars", "moon"]
BodyShapeKind = Literal["box", "sphere", "mesh"]
FractureMode = Literal["precut", "impact"]
BackendName = Literal["auto", "mujoco", "physika"]


class FractureBackendError(RuntimeError):
    """Raised when fracture backend discovery, validation, or execution fails."""


def _guard_identifier(text: str, *, location: str) -> None:
    """Run CB-03 safety guard on both raw identifier and underscore/hyphen-split prose."""
    guard_fracture_safety(text, location=location)
    normalized = text.replace("_", " ").replace("-", " ")
    if normalized != text:
        guard_fracture_safety(normalized, location=location)


def normalize_quat_xyzw(q: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    """Normalize a quaternion `(qx, qy, qz, qw)` to unit length with canonical sign (`qw >= 0`)."""
    qx, qy, qz, qw = (float(q[0]), float(q[1]), float(q[2]), float(q[3]))
    if not all(math.isfinite(c) for c in (qx, qy, qz, qw)):
        raise ValueError(f"Quaternion components must be finite, got {q}")
    norm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
    if norm <= 1e-12:
        raise ValueError(f"Quaternion norm must be > 0, got {q}")
    qx, qy, qz, qw = qx / norm, qy / norm, qz / norm, qw / norm
    # Canonical hemisphere sign for deterministic hashes across q and -q
    if qw < -1e-12 or (abs(qw) <= 1e-12 and (qz < -1e-12 or (abs(qz) <= 1e-12 and (qy < -1e-12 or (abs(qy) <= 1e-12 and qx < 0.0))))):
        qx, qy, qz, qw = -qx, -qy, -qz, -qw
    # Eliminate -0.0
    return (0.0 if qx == 0.0 else qx, 0.0 if qy == 0.0 else qy, 0.0 if qz == 0.0 else qz, 0.0 if qw == 0.0 else qw)


def mujoco_wxyz_to_xyzw(q_wxyz: tuple[float, float, float, float]) -> tuple[float, float, float, float]:
    """Convert MuJoCo `(w, x, y, z)` quaternion to Kinetra C-01a `(x, y, z, w)` unit quaternion."""
    w, x, y, z = q_wxyz
    return normalize_quat_xyzw((x, y, z, w))


class PiecePose(BaseModel):
    """Compact rigid-body/shard pose record in +Z up SI coordinates with XYZW unit quaternion."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    piece_id: str = Field(min_length=1)
    position_m: tuple[float, float, float]
    orient_xyzw: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 1.0)
    scale: tuple[float, float, float] = (1.0, 1.0, 1.0)

    @model_validator(mode="after")
    def _validate_pose(self) -> "PiecePose":
        for label, vec in (("position_m", self.position_m), ("scale", self.scale)):
            if any(not math.isfinite(c) for c in vec):
                raise ValueError(f"{label} must contain finite numbers, got {vec}")
        if any(c <= 0.0 for c in self.scale):
            raise ValueError(f"scale components must be > 0, got {self.scale}")
        object.__setattr__(self, "orient_xyzw", normalize_quat_xyzw(self.orient_xyzw))
        return self


class FractureBodySpec(BaseModel):
    """Backend-neutral rigid body specification (+Z up SI, C-01a XYZW quaternion, V5 material catalog)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(min_length=1)
    shape: BodyShapeKind
    size_m: tuple[float, float, float] | None = None
    """Full XYZ box dimensions [m] when `shape == 'box'`."""
    radius_m: float | None = None
    """Sphere radius [m] when `shape == 'sphere'`."""
    vertices: tuple[tuple[float, float, float], ...] | None = None
    """Local XYZ mesh vertices [m] when `shape == 'mesh'`."""
    triangles: tuple[tuple[int, int, int], ...] | None = None
    """Zero-based outward-wound triangle index triples when `shape == 'mesh'`."""
    position_m: tuple[float, float, float] = (0.0, 0.0, 0.0)
    orient_xyzw: tuple[float, float, float, float] = (0.0, 0.0, 0.0, 1.0)
    mass_kg: float = Field(default=1.0, gt=0.0)
    static: bool = False
    velocity_m_s: tuple[float, float, float] = (0.0, 0.0, 0.0)
    angular_velocity_rad_s: tuple[float, float, float] = (0.0, 0.0, 0.0)
    material_id: str = "cfrp-8552-as4-pw"

    @model_validator(mode="after")
    def _validate_body(self) -> "FractureBodySpec":
        _guard_identifier(self.name, location="fracture_body.name")
        # Validate catalog membership & provenance via load_fracture_material
        load_fracture_material(self.material_id)

        for label, vec in (
            ("position_m", self.position_m),
            ("velocity_m_s", self.velocity_m_s),
            ("angular_velocity_rad_s", self.angular_velocity_rad_s),
        ):
            if any(not math.isfinite(c) for c in vec):
                raise ValueError(f"{label} must contain finite numbers, got {vec}")

        if not math.isfinite(self.mass_kg) or self.mass_kg <= 0.0:
            raise ValueError(f"mass_kg must be finite and > 0, got {self.mass_kg}")

        object.__setattr__(self, "orient_xyzw", normalize_quat_xyzw(self.orient_xyzw))

        if self.shape == "box":
            if self.size_m is None or any((not math.isfinite(c) or c <= 0.0) for c in self.size_m):
                raise ValueError(f"box body {self.name!r} requires positive finite size_m=(lx, ly, lz)")
        elif self.shape == "sphere":
            if self.radius_m is None or not math.isfinite(self.radius_m) or self.radius_m <= 0.0:
                raise ValueError(f"sphere body {self.name!r} requires positive finite radius_m")
        elif self.shape == "mesh":
            if not self.vertices or not self.triangles:
                raise ValueError(f"mesh body {self.name!r} requires non-empty vertices and triangles")
            nv = len(self.vertices)
            for v in self.vertices:
                if any(not math.isfinite(c) for c in v):
                    raise ValueError(f"mesh body {self.name!r} contains non-finite vertex {v}")
            for tri in self.triangles:
                if any(idx < 0 or idx >= nv for idx in tri):
                    raise ValueError(f"mesh body {self.name!r} has out-of-range triangle index {tri} (nv={nv})")
        return self


class FractureDirective(BaseModel):
    """Backend-neutral fracture / debris / dust effect directive targeting one scene body."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    target_body: str = Field(min_length=1)
    mode: FractureMode = "precut"
    shard_count: int | None = Field(default=None, ge=2)
    min_size_m: float | None = Field(default=None, gt=0.0)
    seed: int = Field(default=42, ge=0)
    debris_amount: float = Field(default=0.0, ge=0.0, le=100.0)
    smoke_voxel_m: float | None = Field(default=None, ge=0.01, le=1.0)

    @model_validator(mode="after")
    def _validate_directive(self) -> "FractureDirective":
        _guard_identifier(self.target_body, location="fracture_directive.target_body")
        if self.mode == "precut" and self.shard_count is None:
            object.__setattr__(self, "shard_count", 12)
        if self.mode == "impact" and self.min_size_m is None:
            object.__setattr__(self, "min_size_m", 0.15)
        return self


class FractureSceneSpec(BaseModel):
    """Backend-neutral fracture scene specification."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    scene_id: str = Field(min_length=1)
    planet_id: PlanetId = "earth"
    fps: int = Field(default=30, ge=1, le=1000)
    frames: int = Field(default=30, ge=1, le=100000)
    substeps: int = Field(default=4, ge=1, le=1000)
    bodies: tuple[FractureBodySpec, ...]
    directives: tuple[FractureDirective, ...] = ()
    seed: int = Field(default=42, ge=0)

    @model_validator(mode="after")
    def _validate_scene(self) -> "FractureSceneSpec":
        _guard_identifier(self.scene_id, location="fracture_scene.scene_id")
        if self.planet_id not in BODY_IDS:
            raise ValueError(f"Unknown planet_id {self.planet_id!r}; expected one of {BODY_IDS}")
        if not self.bodies:
            raise ValueError("FractureSceneSpec requires at least one body")
        names = [b.name for b in self.bodies]
        dupes = sorted({n for n in names if names.count(n) > 1})
        if dupes:
            raise ValueError(f"Body names must be unique; duplicates: {dupes}")
        name_set = set(names)
        for directive in self.directives:
            if directive.target_body not in name_set:
                raise ValueError(
                    f"FractureDirective target_body {directive.target_body!r} not found in bodies {sorted(name_set)}"
                )
        return self


class DustFieldFrame(BaseModel):
    """Compact sparse-tile summary of a dust/smoke density field at one frame (Physika 8x8x8 tiles)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    frame: int = Field(ge=0)
    voxel_size_m: float = Field(gt=0.0)
    tile_origins_xyz: tuple[tuple[int, int, int], ...] = ()
    max_density: float = Field(ge=0.0)
    active_voxel_count: int = Field(ge=0)


class FractureTakeResult(BaseModel):
    """Backend-neutral fracture simulation take with V1/V5/H1 provenance and FR-02 JSON export."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: Literal["kinetra-fracture-take/1"] = FRACTURE_TAKE_SCHEMA_VERSION
    backend_id: str = Field(min_length=1)
    license_mode: str = Field(min_length=1)
    planet_id: PlanetId
    gravity_m_s2: Quantity
    fps: int = Field(ge=1)
    frames: int = Field(ge=1)
    shard_count: int = Field(ge=0)
    broken_count: int = Field(ge=0)
    poses_by_frame: tuple[tuple[PiecePose, ...], ...]
    debris_count: int = Field(ge=0)
    dust_frames: tuple[DustFieldFrame, ...] = ()
    wall_time_s: float = Field(gt=0.0)
    rtf: float = Field(ge=0.0)
    platform_tag: PlatformTag
    trajectory_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    model_label: str = FRACTURE_MODEL_LABEL
    game_physics_disclaimer: str = FRACTURE_GAME_DISCLAIMER
    out_of_model: tuple[str, ...] = FRACTURE_OUT_OF_MODEL

    def to_studio_json(self) -> dict[str, Any]:
        """Serialize into `kinetra-fracture-take/1` JSON consumable by Studio FR-02 `InstancedMesh` debris pool."""
        return {
            "schema_version": self.schema_version,
            "backend_id": self.backend_id,
            "license_mode": self.license_mode,
            "planet_id": self.planet_id,
            "coordinate_frame": {
                "up": "+Z",
                "units": "SI",
                "quaternion_order": "xyzw",
            },
            "gravity_m_s2": self.gravity_m_s2.model_dump(mode="json"),
            "fps": self.fps,
            "frames": self.frames,
            "shard_count": self.shard_count,
            "broken_count": self.broken_count,
            "debris_count": self.debris_count,
            "poses_by_frame": [
                {
                    "frame": frame_idx,
                    "time_s": frame_idx / float(self.fps),
                    "pieces": [
                        {
                            "id": pose.piece_id,
                            "position": list(pose.position_m),
                            "quaternion": list(pose.orient_xyzw),
                            "scale": list(pose.scale),
                        }
                        for pose in frame_poses
                    ],
                }
                for frame_idx, frame_poses in enumerate(self.poses_by_frame)
            ],
            "dust_frames": [
                {
                    "frame": df.frame,
                    "voxel_size_m": df.voxel_size_m,
                    "tile_origins_xyz": [list(origin) for origin in df.tile_origins_xyz],
                    "max_density": df.max_density,
                    "active_voxel_count": df.active_voxel_count,
                }
                for df in self.dust_frames
            ],
            "wall_time_s": self.wall_time_s,
            "rtf": self.rtf,
            "platform_tag": self.platform_tag.model_dump(mode="json"),
            "trajectory_hash": self.trajectory_hash,
            "model_label": self.model_label,
            "game_physics_disclaimer": self.game_physics_disclaimer,
            "out_of_model": list(self.out_of_model),
        }


def compute_take_trajectory_hash(
    poses_by_frame: tuple[tuple[PiecePose, ...], ...],
    dust_frames: tuple[DustFieldFrame, ...] = (),
) -> str:
    """Compute a deterministic SHA-256 hex digest over normalized poses (+ optional dust summaries)."""
    h = hashlib.sha256()
    for frame_idx, frame_poses in enumerate(poses_by_frame):
        h.update(f"F:{frame_idx}:".encode("ascii"))
        for pose in sorted(frame_poses, key=lambda p: p.piece_id):
            h.update(pose.piece_id.encode("utf-8"))
            h.update(b"\x00")
            arr = np.array(
                [*pose.position_m, *pose.orient_xyzw, *pose.scale],
                dtype="<f8",
            )
            h.update(arr.tobytes())
    for df in dust_frames:
        h.update(f"D:{df.frame}:{df.active_voxel_count}:".encode("ascii"))
        h.update(np.array([df.voxel_size_m, df.max_density], dtype="<f8").tobytes())
        for ox, oy, oz in df.tile_origins_xyz:
            h.update(np.array([ox, oy, oz], dtype="<i4").tobytes())
    return h.hexdigest()


@runtime_checkable
class FractureBackend(Protocol):
    """Thin backend-neutral protocol shared by MuJoCo 4.0 and Physika fracture backends."""

    backend_id: str
    supports_impact_fracture: bool
    supports_dust_field: bool
    max_recommended_shards: int

    def is_available(self) -> bool:
        """Return True if this backend can run in the current runtime environment."""
        ...

    def run(self, spec: FractureSceneSpec) -> FractureTakeResult:
        """Execute a deterministic fracture simulation and return a backend-neutral take."""
        ...


class MujocoFractureBackend:
    """FR-01 MuJoCo 4.0.0 pre-fractured rigid-body backend wrapping `run_shatter_simulation`."""

    backend_id: str = MUJOCO_BACKEND_ID
    supports_impact_fracture: bool = False
    supports_dust_field: bool = False
    max_recommended_shards: int = MUJOCO_MAX_RECOMMENDED_SHARDS

    def is_available(self) -> bool:
        return True

    def run(self, spec: FractureSceneSpec) -> FractureTakeResult:
        # Validate planet data strictly from data/bodies/{planet}.json (zero literals)
        planet = load_body(spec.planet_id)

        # Select primary fracture directive and target body
        directive = spec.directives[0] if spec.directives else None
        if directive is not None and directive.mode == "impact":
            raise FractureBackendError(
                "MujocoFractureBackend only supports 'precut' Voronoi fracture (supports_impact_fracture=False); "
                "use PhysikaFractureBackend for dynamic 'impact' fracture."
            )

        body_by_name = {b.name: b for b in spec.bodies}
        if directive is not None:
            target_body = body_by_name[directive.target_body]
            requested_shards = directive.shard_count if directive.shard_count is not None else 12
            fracture_seed = directive.seed
        else:
            dynamic_bodies = [b for b in spec.bodies if not b.static]
            target_body = dynamic_bodies[0] if dynamic_bodies else spec.bodies[0]
            requested_shards = 12
            fracture_seed = spec.seed

        if requested_shards < MIN_ACTIVE_SHARDS or requested_shards > MAX_ACTIVE_SHARDS:
            raise FractureBackendError(
                f"MujocoFractureBackend supports shard_count in [{MIN_ACTIVE_SHARDS}, {MAX_ACTIVE_SHARDS}], "
                f"got {requested_shards}"
            )

        # Derive box half-extents for target body
        if target_body.shape == "box" and target_body.size_m is not None:
            half_extents = (
                target_body.size_m[0] * 0.5,
                target_body.size_m[1] * 0.5,
                target_body.size_m[2] * 0.5,
            )
        elif target_body.shape == "sphere" and target_body.radius_m is not None:
            r = target_body.radius_m
            half_extents = (r, r, r)
        elif target_body.shape == "mesh" and target_body.vertices:
            verts = np.asarray(target_body.vertices, dtype=np.float64)
            span = np.maximum((verts.max(axis=0) - verts.min(axis=0)) * 0.5, 0.05)
            half_extents = (float(span[0]), float(span[1]), float(span[2]))
        else:
            half_extents = (0.15, 0.15, 0.15)

        # Identify striker (another dynamic body, preferably with non-zero speed) if present
        other_dynamic = [b for b in spec.bodies if b.name != target_body.name and not b.static]
        if other_dynamic:
            other_dynamic.sort(
                key=lambda b: math.hypot(*b.velocity_m_s),
                reverse=True,
            )
            striker = other_dynamic[0]
            striker_mass = striker.mass_kg
            if striker.shape == "sphere" and striker.radius_m is not None:
                striker_radius = striker.radius_m
            elif striker.shape == "box" and striker.size_m is not None:
                striker_radius = max(0.02, min(striker.size_m) * 0.5)
            else:
                striker_radius = 0.08
            striker_pos = striker.position_m
            striker_vel = striker.velocity_m_s
        else:
            # Synthesize a gentle non-interfering auxiliary striker far from the target
            striker_mass = 1.0
            striker_radius = 0.05
            striker_pos = (target_body.position_m[0] - 5.0, target_body.position_m[1], target_body.position_m[2] + 5.0)
            striker_vel = (0.0, 0.0, 0.0)

        include_ground = any(b.static for b in spec.bodies) or True
        timestep_s = 1.0 / float(spec.fps * spec.substeps)
        # Ensure at least spec.frames recorded snapshots
        duration_s = max(timestep_s, float(max(spec.frames - 1, 1)) / float(spec.fps))

        cfg = ShatterConfig(
            material_id=target_body.material_id,
            shape_kind="box",
            box_half_extents=half_extents,
            shard_count=requested_shards,
            seed=fracture_seed,
            geom_mode="mesh",
            target_center=target_body.position_m,
            striker_mass_kg=striker_mass,
            striker_radius_m=striker_radius,
            striker_initial_pos=striker_pos,
            striker_initial_vel=striker_vel,
            include_ground=include_ground,
            timestep_s=timestep_s,
            duration_s=duration_s,
            record_stride=spec.substeps,
            label=spec.scene_id,
        )

        traj = run_shatter_simulation(spec.planet_id, cfg)

        # Sample exactly spec.frames frames from the MuJoCo trajectory
        raw_frames = traj.frames
        if len(raw_frames) >= spec.frames:
            sampled_frames = raw_frames[: spec.frames]
        else:
            # Pad with final frame if rounding produced fewer frames than requested
            sampled_frames = raw_frames + (raw_frames[-1],) * (spec.frames - len(raw_frames))

        poses_by_frame: list[tuple[PiecePose, ...]] = []
        for fr in sampled_frames:
            pieces: list[PiecePose] = []
            for idx, (pos, quat_wxyz) in enumerate(zip(fr.shard_positions, fr.shard_quaternions)):
                pieces.append(
                    PiecePose(
                        piece_id=f"{target_body.name}_shard_{idx}",
                        position_m=pos,
                        orient_xyzw=mujoco_wxyz_to_xyzw(quat_wxyz),
                    )
                )
            if other_dynamic:
                pieces.append(
                    PiecePose(
                        piece_id=other_dynamic[0].name,
                        position_m=fr.striker_position,
                        orient_xyzw=(0.0, 0.0, 0.0, 1.0),
                    )
                )
            poses_by_frame.append(tuple(pieces))

        poses_tuple = tuple(poses_by_frame)
        traj_hash = compute_take_trajectory_hash(poses_tuple)

        return FractureTakeResult(
            backend_id=self.backend_id,
            license_mode="apache_2_0_mujoco",
            planet_id=spec.planet_id,
            gravity_m_s2=planet.gravity,
            fps=spec.fps,
            frames=len(poses_tuple),
            shard_count=traj.shard_count,
            broken_count=len(traj.cell_set.adjacent_pairs()) if traj.shattered else 0,
            poses_by_frame=poses_tuple,
            debris_count=0,
            dust_frames=(),
            wall_time_s=traj.wall_time_s,
            rtf=traj.measured_rtf,
            platform_tag=traj.platform_tag,
            trajectory_hash=traj_hash,
            model_label=FRACTURE_MODEL_LABEL,
            game_physics_disclaimer=FRACTURE_GAME_DISCLAIMER,
            out_of_model=FRACTURE_OUT_OF_MODEL,
        )


def list_fracture_backends(**physika_kwargs: Any) -> tuple[dict[str, Any], ...]:
    """List registered fracture backends and their live availability/capabilities."""
    from .physika_adapter import PhysikaFractureBackend

    mj = MujocoFractureBackend()
    pk = PhysikaFractureBackend(**physika_kwargs)
    return (
        {
            "name": "mujoco",
            "backend_id": mj.backend_id,
            "available": mj.is_available(),
            "supports_impact_fracture": mj.supports_impact_fracture,
            "supports_dust_field": mj.supports_dust_field,
            "max_recommended_shards": mj.max_recommended_shards,
        },
        {
            "name": "physika",
            "backend_id": pk.backend_id,
            "available": pk.is_available(),
            "supports_impact_fracture": pk.supports_impact_fracture,
            "supports_dust_field": pk.supports_dust_field,
            "max_recommended_shards": pk.max_recommended_shards,
        },
    )


def get_fracture_backend(
    name: BackendName = "auto",
    **kwargs: Any,
) -> FractureBackend:
    """Resolve a `FractureBackend` by name (`'auto'`, `'mujoco'`, or `'physika'`).

    In `'auto'` mode:
      - If `PhysikaFractureBackend(**kwargs)` is available under the configured license policy,
        returns it when high-shard/impact capabilities are available; otherwise falls back to
        `MujocoFractureBackend()` cleanly.
      - Pass `prefer_mujoco=True` to prefer MuJoCo in `'auto'` mode.
    """
    from .physika_adapter import PhysikaFractureBackend

    prefer_mujoco = bool(kwargs.pop("prefer_mujoco", False))

    if name == "mujoco":
        if kwargs:
            raise FractureBackendError(f"Unexpected keyword arguments for mujoco backend: {sorted(kwargs)}")
        return MujocoFractureBackend()

    if name == "physika":
        return PhysikaFractureBackend(**kwargs)

    if name == "auto":
        if prefer_mujoco:
            return MujocoFractureBackend()
        pk = PhysikaFractureBackend(**kwargs)
        if pk.is_available():
            return pk
        return MujocoFractureBackend()

    raise FractureBackendError(f"Unknown fracture backend {name!r}; expected one of 'auto', 'mujoco', 'physika'")


__all__ = [
    "FRACTURE_TAKE_SCHEMA_VERSION",
    "MUJOCO_BACKEND_ID",
    "MUJOCO_MAX_RECOMMENDED_SHARDS",
    "BackendName",
    "BodyShapeKind",
    "DustFieldFrame",
    "FractureBackend",
    "FractureBackendError",
    "FractureBodySpec",
    "FractureDirective",
    "FractureMode",
    "FractureSceneSpec",
    "FractureTakeResult",
    "MujocoFractureBackend",
    "PiecePose",
    "PlanetId",
    "compute_take_trajectory_hash",
    "get_fracture_backend",
    "list_fracture_backends",
    "mujoco_wxyz_to_xyzw",
    "normalize_quat_xyzw",
]
