"""SP-06 space camera presets (tracking & orbit-overview) with V4 trajectory-hash invariance.

Provides strictly read-only camera preset definitions and deterministic viewpoint
evaluators for educational spaceflight / water-rocket Halo replays:

- `tracking` (`추적`): follows the rocket/spacecraft in local ascent or orbital
  inertial coordinates, framing both the vehicle and its velocity/thrust tangent
  without ever mutating the recorded trajectory samples.
- `orbit_overview` (`궤도 전경`): frames the planet globe and the full orbital
  ellipse / suborbital arc from an inclined orbital vantage point, optionally
  revolving smoothly in azimuth during playback.

Core invariants:
- **V4 (보여줄 수 있는 결과)**: Camera evaluation accepts immutable trajectory
  samples and verifies SHA-256 trajectory-hash invariance (`compute_space_trajectory_hash`,
  `verify_space_trajectory_unchanged`) across preset switches and camera motion.
- **V5 (깨끗한 출처)**: Every built-in preset carries an explicit provenance badge
  (`"default"` or `"declared"`) and non-placeholder `source`. Zero hardcoded
  planetary gravity or liquid density literals exist in this module.
- **CB-03 non-weapon safety line**: Camera preset labels and trajectory labels
  are checked via `kinetra_engine.space.dynamics.reject_weapon_name`.
  Zero code is shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Any, Literal

import numpy as np

from kinetra_engine.space.dynamics import reject_weapon_name

SpaceCameraPresetKind = Literal["tracking", "orbit_overview"]
SpaceCoordinateFrame = Literal["local_xz", "pci_3d"]

SPACE_CAMERA_V4_HONESTY_NOTICE: str = "카메라는 궤적을 바꾸지 않습니다"
SPACE_CAMERA_SCHEMA_VERSION: int = 1

SPACE_CAMERA_PRESET_LABELS_KO: dict[SpaceCameraPresetKind, str] = {
    "tracking": "추적 카메라",
    "orbit_overview": "궤도 전경 카메라",
}


@dataclass(frozen=True)
class SpaceTrajectorySample:
    """One immutable recorded sample of a spaceflight or water-rocket trajectory.

    - In `local_xz` frame (water rocket, suborbital model rocket): `position_m` is
      `(downrange_x_m, crossrange_y_m, altitude_z_m)` in metres (+Z local up).
    - In `pci_3d` frame (orbital launcher): `position_m` is planet-centered inertial
      Cartesian `(x_m, y_m, z_m)` in metres (+Z planet north pole).
    """

    t_s: float
    position_m: tuple[float, float, float]
    velocity_m_s: tuple[float, float, float]
    altitude_m: float
    speed_m_s: float
    mass_kg: float
    thrust_n: float
    phase: str


@dataclass(frozen=True)
class SpaceCameraPreset:
    """Read-only space camera preset (tracking or orbit-overview) with V5 provenance."""

    preset_id: str
    kind: SpaceCameraPresetKind
    label_ko: str
    coordinate_frame: SpaceCoordinateFrame
    distance_scale: float
    min_distance_m: float
    azimuth_deg: float
    elevation_deg: float
    orbit_sweep_deg: float
    fov_deg: float
    lead_fraction: float
    badge: Literal["default", "declared"]
    source_ref: str

    def __post_init__(self) -> None:
        reject_weapon_name(self.preset_id, field="preset_id")
        reject_weapon_name(self.label_ko, field="label_ko")
        if self.kind not in ("tracking", "orbit_overview"):
            raise ValueError(f"Unsupported space camera kind: {self.kind!r}")
        if not (math.isfinite(self.distance_scale) and self.distance_scale > 0.0):
            raise ValueError(f"distance_scale must be positive, got {self.distance_scale}")
        if not (math.isfinite(self.min_distance_m) and self.min_distance_m > 0.0):
            raise ValueError(f"min_distance_m must be positive, got {self.min_distance_m}")
        if not (10.0 <= self.fov_deg <= 120.0):
            raise ValueError(f"fov_deg must be in [10, 120], got {self.fov_deg}")
        if not self.source_ref.strip():
            raise ValueError("source_ref must be non-empty (V5)")


@dataclass(frozen=True)
class SpaceCameraPose:
    """Evaluated 3D camera pose and orthonormal basis for one video frame."""

    preset_id: str
    kind: SpaceCameraPresetKind
    position: tuple[float, float, float]
    target: tuple[float, float, float]
    right: tuple[float, float, float]
    up: tuple[float, float, float]
    forward: tuple[float, float, float]
    fov_deg: float
    distance_m: float


# Built-in SP-06 space camera presets (V5 provenance attached, zero gravity/density literals)
TRACKING_LOCAL_PRESET = SpaceCameraPreset(
    preset_id="space-tracking-local",
    kind="tracking",
    label_ko="추적 카메라 (발사·상승)",
    coordinate_frame="local_xz",
    distance_scale=0.55,
    min_distance_m=18.0,
    azimuth_deg=-72.0,
    elevation_deg=14.0,
    orbit_sweep_deg=14.0,
    fov_deg=48.0,
    lead_fraction=0.12,
    badge="default",
    source_ref="Kinetra SP-06 built-in tracking camera preset for local ascent/ballistic replay (V4 read-only)",
)

TRACKING_ORBITAL_PRESET = SpaceCameraPreset(
    preset_id="space-tracking-orbital",
    kind="tracking",
    label_ko="추적 카메라 (우주선 근접)",
    coordinate_frame="pci_3d",
    distance_scale=0.34,
    min_distance_m=850_000.0,
    azimuth_deg=-52.0,
    elevation_deg=22.0,
    orbit_sweep_deg=28.0,
    fov_deg=46.0,
    lead_fraction=0.05,
    badge="default",
    source_ref="Kinetra SP-06 built-in spacecraft tracking camera preset in PCI inertial coordinates (V4 read-only)",
)

ORBIT_OVERVIEW_LOCAL_PRESET = SpaceCameraPreset(
    preset_id="space-overview-local",
    kind="orbit_overview",
    label_ko="전경 카메라 (비행 궤적 전체)",
    coordinate_frame="local_xz",
    distance_scale=1.65,
    min_distance_m=35.0,
    azimuth_deg=-86.0,
    elevation_deg=11.0,
    orbit_sweep_deg=12.0,
    fov_deg=46.0,
    lead_fraction=0.0,
    badge="default",
    source_ref="Kinetra SP-06 built-in flight-arc overview camera preset (V4 read-only)",
)

ORBIT_OVERVIEW_PCI_PRESET = SpaceCameraPreset(
    preset_id="space-orbit-overview",
    kind="orbit_overview",
    label_ko="궤도 전경 카메라 (행성·궤도 전체)",
    coordinate_frame="pci_3d",
    distance_scale=2.75,
    min_distance_m=14_000_000.0,
    azimuth_deg=-38.0,
    elevation_deg=34.0,
    orbit_sweep_deg=42.0,
    fov_deg=44.0,
    lead_fraction=0.0,
    badge="default",
    source_ref="Kinetra SP-06 built-in planet + full orbit overview camera preset (V4 read-only)",
)

BUILTIN_SPACE_CAMERA_PRESETS: dict[str, SpaceCameraPreset] = {
    TRACKING_LOCAL_PRESET.preset_id: TRACKING_LOCAL_PRESET,
    TRACKING_ORBITAL_PRESET.preset_id: TRACKING_ORBITAL_PRESET,
    ORBIT_OVERVIEW_LOCAL_PRESET.preset_id: ORBIT_OVERVIEW_LOCAL_PRESET,
    ORBIT_OVERVIEW_PCI_PRESET.preset_id: ORBIT_OVERVIEW_PCI_PRESET,
}


def compute_space_trajectory_hash(samples: Sequence[SpaceTrajectorySample]) -> str:
    """Compute canonical SHA-256 digest over recorded space trajectory samples (V4).

    Uses canonical rounded-free float formatting via `json.dumps` with exact IEEE-754
    representation (`repr(float)`) so any physics perturbation changes the digest.
    """
    if not samples:
        raise ValueError("Cannot hash an empty space trajectory")
    payload = [
        [
            float(s.t_s),
            float(s.position_m[0]),
            float(s.position_m[1]),
            float(s.position_m[2]),
            float(s.velocity_m_s[0]),
            float(s.velocity_m_s[1]),
            float(s.velocity_m_s[2]),
            float(s.altitude_m),
            float(s.speed_m_s),
            float(s.mass_kg),
            float(s.thrust_n),
            str(s.phase),
        ]
        for s in samples
    ]
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def compute_space_frames_digest(samples: Sequence[SpaceTrajectorySample]) -> str:
    """Compute SHA-256 digest over position+time frame records (parallels H-07 frames_digest)."""
    if not samples:
        raise ValueError("Cannot digest an empty space trajectory")
    payload = [
        [float(s.t_s), float(s.position_m[0]), float(s.position_m[1]), float(s.position_m[2])]
        for s in samples
    ]
    raw = json.dumps(payload, separators=(",", ":"), ensure_ascii=True).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def sample_space_trajectory_at_time(
    samples: Sequence[SpaceTrajectorySample],
    sim_time_s: float,
) -> SpaceTrajectorySample:
    """Read-only linear interpolation of a recorded space trajectory at `sim_time_s`."""
    if not samples:
        raise ValueError("samples must be non-empty")
    if sim_time_s <= samples[0].t_s:
        return samples[0]
    if sim_time_s >= samples[-1].t_s:
        return samples[-1]
    lo, hi = 0, len(samples) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if samples[mid].t_s < sim_time_s:
            lo = mid + 1
        else:
            hi = mid
    if lo == 0:
        return samples[0]
    left = samples[lo - 1]
    right = samples[lo]
    span = right.t_s - left.t_s
    if span <= 1e-12:
        return right
    alpha = max(0.0, min(1.0, (sim_time_s - left.t_s) / span))
    return SpaceTrajectorySample(
        t_s=left.t_s + alpha * span,
        position_m=(
            left.position_m[0] + alpha * (right.position_m[0] - left.position_m[0]),
            left.position_m[1] + alpha * (right.position_m[1] - left.position_m[1]),
            left.position_m[2] + alpha * (right.position_m[2] - left.position_m[2]),
        ),
        velocity_m_s=(
            left.velocity_m_s[0] + alpha * (right.velocity_m_s[0] - left.velocity_m_s[0]),
            left.velocity_m_s[1] + alpha * (right.velocity_m_s[1] - left.velocity_m_s[1]),
            left.velocity_m_s[2] + alpha * (right.velocity_m_s[2] - left.velocity_m_s[2]),
        ),
        altitude_m=left.altitude_m + alpha * (right.altitude_m - left.altitude_m),
        speed_m_s=left.speed_m_s + alpha * (right.speed_m_s - left.speed_m_s),
        mass_kg=left.mass_kg + alpha * (right.mass_kg - left.mass_kg),
        thrust_n=left.thrust_n + alpha * (right.thrust_n - left.thrust_n),
        phase=left.phase if alpha < 0.5 else right.phase,
    )


def _build_camera_basis(cam_pos: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    fwd = target - cam_pos
    fn = float(np.linalg.norm(fwd))
    if fn <= 1e-9:
        fwd = np.array([1.0, 0.0, 0.0], dtype=np.float64)
    else:
        fwd = fwd / fn
    world_up = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    right = np.cross(fwd, world_up)
    rn = float(np.linalg.norm(right))
    if rn <= 1e-9:
        right = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    else:
        right = right / rn
    up = np.cross(right, fwd)
    return right, up, fwd


def evaluate_space_camera(
    preset: SpaceCameraPreset,
    samples: Sequence[SpaceTrajectorySample],
    *,
    sim_time_s: float,
    progress_fraction: float = 0.0,
    planet_radius_m: float = 0.0,
) -> SpaceCameraPose:
    """Evaluate a strictly read-only `SpaceCameraPose` for `preset` at `sim_time_s`.

    Never mutates `samples`.
    """
    if not samples:
        raise ValueError("samples must be non-empty")
    frac = max(0.0, min(1.0, float(progress_fraction)))
    cur = sample_space_trajectory_at_time(samples, sim_time_s)
    pts = np.array([s.position_m for s in samples], dtype=np.float64)
    mins = pts.min(axis=0)
    maxs = pts.max(axis=0)
    span_vec = maxs - mins
    scene_span = max(float(np.linalg.norm(span_vec)), 1.0)
    center = 0.5 * (mins + maxs)

    if preset.kind == "tracking":
        cur_pos = np.array(cur.position_m, dtype=np.float64)
        cur_vel = np.array(cur.velocity_m_s, dtype=np.float64)
        vel_norm = float(np.linalg.norm(cur_vel))
        lead_dist = preset.lead_fraction * max(scene_span * 0.15, 2.0)
        lead_vec = (cur_vel / vel_norm) * lead_dist if vel_norm > 1e-6 else np.zeros(3, dtype=np.float64)
        target = cur_pos + lead_vec
        if preset.coordinate_frame == "pci_3d":
            base_dist = max(preset.min_distance_m, planet_radius_m * preset.distance_scale)
        else:
            base_dist = max(preset.min_distance_m, scene_span * preset.distance_scale)
    else:
        if preset.coordinate_frame == "pci_3d":
            target = np.zeros(3, dtype=np.float64)
            max_r = max(float(np.max(np.linalg.norm(pts, axis=1))), planet_radius_m)
            base_dist = max(preset.min_distance_m, max_r * preset.distance_scale)
        else:
            target = center
            base_dist = max(preset.min_distance_m, scene_span * preset.distance_scale)

    az_rad = math.radians(preset.azimuth_deg + preset.orbit_sweep_deg * (frac - 0.5))
    el_rad = math.radians(preset.elevation_deg)
    horiz = base_dist * math.cos(el_rad)
    offset = np.array(
        [
            horiz * math.cos(az_rad),
            horiz * math.sin(az_rad),
            base_dist * math.sin(el_rad),
        ],
        dtype=np.float64,
    )
    cam_pos = target + offset
    right, up, fwd = _build_camera_basis(cam_pos, target)
    return SpaceCameraPose(
        preset_id=preset.preset_id,
        kind=preset.kind,
        position=(float(cam_pos[0]), float(cam_pos[1]), float(cam_pos[2])),
        target=(float(target[0]), float(target[1]), float(target[2])),
        right=(float(right[0]), float(right[1]), float(right[2])),
        up=(float(up[0]), float(up[1]), float(up[2])),
        forward=(float(fwd[0]), float(fwd[1]), float(fwd[2])),
        fov_deg=preset.fov_deg,
        distance_m=float(base_dist),
    )


def project_space_points(
    points_3d: np.ndarray,
    pose: SpaceCameraPose,
    rect: tuple[int, int, int, int],
) -> tuple[np.ndarray, np.ndarray]:
    """Project `(N, 3)` points into 2D screen coordinates inside `rect = (x0, y0, x1, y1)`."""
    x0, y0, x1, y1 = rect
    w = max(1, x1 - x0)
    h = max(1, y1 - y0)
    cx = 0.5 * (x0 + x1)
    cy = 0.5 * (y0 + y1)
    focal = (0.5 * h) / math.tan(math.radians(0.5 * pose.fov_deg))

    cam_pos = np.array(pose.position, dtype=np.float64)
    right = np.array(pose.right, dtype=np.float64)
    up = np.array(pose.up, dtype=np.float64)
    fwd = np.array(pose.forward, dtype=np.float64)

    rel = points_3d - cam_pos
    z_cam = rel @ fwd
    x_cam = rel @ right
    y_cam = rel @ up
    min_z = max(1e-3, pose.distance_m * 1e-4)
    safe_z = np.where(z_cam > min_z, z_cam, min_z)
    sx = cx + focal * (x_cam / safe_z)
    sy = cy - focal * (y_cam / safe_z)
    return np.stack([sx, sy], axis=-1), z_cam


def verify_space_trajectory_unchanged(
    samples: Sequence[SpaceTrajectorySample],
    presets: Sequence[SpaceCameraPreset],
    *,
    planet_radius_m: float = 0.0,
) -> tuple[bool, str, str]:
    """Verify V4 trajectory-hash invariance across all camera presets and evaluation times.

    Returns `(unchanged, hash_before, hash_after)`.
    """
    hash_before = compute_space_trajectory_hash(samples)
    t_start = samples[0].t_s
    t_end = samples[-1].t_s
    for preset in presets:
        for frac in (0.0, 0.25, 0.5, 0.75, 1.0):
            t = t_start + frac * (t_end - t_start)
            _ = evaluate_space_camera(
                preset,
                samples,
                sim_time_s=t,
                progress_fraction=frac,
                planet_radius_m=planet_radius_m,
            )
    hash_after = compute_space_trajectory_hash(samples)
    return (hash_before == hash_after, hash_before, hash_after)


def serialize_camera_preset(preset: SpaceCameraPreset) -> dict[str, Any]:
    """Serialize a `SpaceCameraPreset` to JSON-compatible dict for manifest / share records."""
    return {
        "preset_id": preset.preset_id,
        "kind": preset.kind,
        "label_ko": preset.label_ko,
        "coordinate_frame": preset.coordinate_frame,
        "fov_deg": preset.fov_deg,
        "badge": preset.badge,
        "source_ref": preset.source_ref,
        "v4_notice": SPACE_CAMERA_V4_HONESTY_NOTICE,
    }


__all__ = [
    "BUILTIN_SPACE_CAMERA_PRESETS",
    "ORBIT_OVERVIEW_LOCAL_PRESET",
    "ORBIT_OVERVIEW_PCI_PRESET",
    "SPACE_CAMERA_PRESET_LABELS_KO",
    "SPACE_CAMERA_SCHEMA_VERSION",
    "SPACE_CAMERA_V4_HONESTY_NOTICE",
    "TRACKING_LOCAL_PRESET",
    "TRACKING_ORBITAL_PRESET",
    "SpaceCameraPose",
    "SpaceCameraPreset",
    "SpaceCameraPresetKind",
    "SpaceCoordinateFrame",
    "SpaceTrajectorySample",
    "compute_space_frames_digest",
    "compute_space_trajectory_hash",
    "evaluate_space_camera",
    "project_space_points",
    "sample_space_trajectory_at_time",
    "serialize_camera_preset",
    "verify_space_trajectory_unchanged",
]
