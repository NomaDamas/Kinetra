#!/usr/bin/env python3
"""Reproducible H-07 Halo demo MP4 renderer (V-01, V-02, FL-05c, CB-09a, CB-09b).

Runs the five real MuJoCo Halo pipelines from `kinetra_judge`, captures the
exact recorded `Frame` trajectories without modifying any physics (V4), renders
3D perspective replays + honest V1/V4/V5 overlays/captions/end-cards into
1280x720 H.264 MP4 files (<=30 s, <=8 MB each) via PyAV, and emits a verified
manifest at `design/exports/halo/manifest.json`.

Usage (always run heavy renders under resource_guard):
    uv run python tools/dev/resource_guard.py -- \
        uv run python tools/media/render_halo_demos.py \
        --out-dir /tmp/halo-demos-v1

Design notes:
- **Zero fabricated numbers (V1):** Every number shown on screen or written to
  the manifest is read directly from the live `kinetra_judge` Halo bundles and
  their recorded MuJoCo `Frame` poses / Monte Carlo `Verdict` objects.
- **Zero gravity / liquid-density literals (W-01 / FL-02a / V5):** Planet and
  liquid constants come exclusively from `kinetra_core.load_body` and
  `kinetra_core.load_liquid` through the existing Halo pipelines.
- **V4 trajectory immutability:** Every nominal preview trajectory re-run for
  frame capture is verified to match the bundle's `trajectory.hash` and
  `frames_digest` bit-for-bit before rendering begins.
- **PyAV license containment (I-01c / #490):** This file lives in `tools/media/`
  (offline dev rendering tool), outside `packages/*/src/`, keeping product
  runtime modules free of `av` imports.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont
import sys as _sys

_MEDIA_DIR_STR = str(Path(__file__).resolve().parent)
if _MEDIA_DIR_STR not in _sys.path:
    _sys.path.insert(0, _MEDIA_DIR_STR)
import fx_renderer as _fx_renderer
import glb_mesh as _glb_mesh

from kinetra_core import (
    Frame,
    PlatformTag,
    Project,
    RunEnded,
    RunKind,
    load_body,
)
from kinetra_core.liquid_guard import resolve_planetary_liquid
from kinetra_core.starters import load_starter_project
from kinetra_engine.compiler import BodyTree, build_body_tree
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.models import PvpMatchConfig
from kinetra_engine.pvp.session import PvpArenaSession
from kinetra_engine.run import PreviewRun
from kinetra_judge.halo_cb09a import (
    CB09A_EPISODE_ID,
    CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS,
    CB09A_SAFETY_DISCLAIMER,
    CB09A_SIMPLIFIED_MODEL_LABEL,
    DEFAULT_CB09A_DURATION_S,
    DEFAULT_CB09A_FRAME_EVERY_TICKS,
    DEFAULT_CB09A_N_RUNS,
    DEFAULT_CB09A_SEED,
    DEFAULT_CB09A_SPAWN_DISTANCE_M,
    DEFAULT_CB09A_TIMESTEP_S,
    build_cb09a_ground_duel_halo,
    build_cb09a_ground_duel_vehicles,
    verify_cb09a_ground_duel_halo,
)
from kinetra_judge.halo_cb09b import (
    CB09B_EPISODE_ID,
    DEFAULT_CB09B_DURATION_S,
    DEFAULT_CB09B_N_RUNS,
    DEFAULT_CB09B_SEED,
    DEFAULT_CB09B_SPAWN_DISTANCE_M,
    DEFAULT_CB09B_TIMESTEP_S,
    build_cb09b_naval_duel_halo,
    verify_cb09b_naval_duel_halo,
)
from kinetra_judge.halo_fl05c import (
    DEFAULT_FL05C_BASIN_CENTER_X_M,
    DEFAULT_FL05C_BASIN_DEPTH_M,
    DEFAULT_FL05C_BASIN_LENGTH_M,
    DEFAULT_FL05C_BASIN_WIDTH_M,
    DEFAULT_FL05C_DURATION_S,
    DEFAULT_FL05C_N_SAMPLES,
    DEFAULT_FL05C_SEED,
    DEFAULT_FL05C_SURFACE_ELEVATION_M,
    DEFAULT_FL05C_TIMESTEP_S,
    FL05C_EARTH_BASIN_ID,
    FL05C_EARTH_LIQUID_ID,
    FL05C_EPISODE_ID,
    FL05C_MARS_BASIN_ID,
    FL05C_STARTER_ID,
    build_mars_declared_ocean_liquid,
    build_fl05c_ocean_boat_halo,
    verify_fl05c_ocean_boat_halo,
)
from kinetra_judge.halo_v01 import (
    DEFAULT_V01_DURATION_S,
    DEFAULT_V01_N_SAMPLES,
    DEFAULT_V01_SEED,
    DEFAULT_V01_TIMESTEP_S,
    FORBIDDEN_HALO_PHRASES,
    V01_EPISODE_ID,
    V01_PLANET_LABELS_KO,
    V01_PLANET_ORDER,
    V01_STARTER_ID,
    build_v01_rocket_car_halo,
    verify_v01_rocket_car_halo,
)
from kinetra_judge.halo_v02 import (
    DEFAULT_V02_DURATION_S,
    DEFAULT_V02_N_SAMPLES,
    DEFAULT_V02_SEED,
    DEFAULT_V02_TIMESTEP_S,
    V02_EPISODE_ID,
    V02_PLANET_LABELS_KO,
    V02_PLANET_ORDER,
    V02_STARTER_ID,
    build_v02_rover_halo,
    verify_v02_rover_halo,
)
from kinetra_judge.water_verdict import WaterRun, WaterVerdictConfig, build_earth_water_basin

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_MANIFEST_PATH = REPO_ROOT / "design" / "exports" / "halo" / "manifest.json"
DEFAULT_RELEASE_TAG = "halo-demos-v1"
DEFAULT_REPO_SLUG = "NomaDamas/Kinetra"

MANIFEST_SCHEMA_VERSION = 1
DEFAULT_WIDTH = 1280
DEFAULT_HEIGHT = 720
DEFAULT_FPS = 24
MAX_WIDTH = 1280
MAX_HEIGHT = 720
MAX_DURATION_S = 30.0
MAX_BYTES_PER_VIDEO = 8 * 1024 * 1024  # 8 MiB

EPISODE_ORDER: tuple[str, ...] = ("v01", "v02", "fl05c", "cb09a", "cb09b")
SPACE_EPISODE_ORDER: tuple[str, ...] = ("sp06_water_rocket", "sp06_model_rocket", "sp06_two_stage_leo")
FRACTURE_EPISODE_ORDER: tuple[str, ...] = ("fr04_voronoi_3planets", "fr04_arena_crawler")
PHYSIKA_EPISODE_ORDER: tuple[str, ...] = ("ph02_physika_tower_3planets",)
ALL_EPISODE_ORDER: tuple[str, ...] = (*EPISODE_ORDER, *SPACE_EPISODE_ORDER, *FRACTURE_EPISODE_ORDER, *PHYSIKA_EPISODE_ORDER)
SPACE_RELEASE_TAG = "halo-demos-space-v1"
FRACTURE_RELEASE_TAG = "halo-demos-fracture-v1"
FRACTURE_MAX_BYTES_PER_VIDEO = 6 * 1024 * 1024  # 6 MiB (FR-04 budget)"

# Visual theme palette (Kinetra Studio dark engineering surface)
BG_DARK = (15, 19, 26)
PANEL_BG = (22, 28, 38)
PANEL_BORDER = (54, 68, 90)
TEXT_PRIMARY = (238, 243, 250)
TEXT_SECONDARY = (168, 182, 204)
TEXT_ACCENT = (102, 204, 255)
TEXT_WARN = (255, 200, 92)
TEXT_SAFETY = (255, 130, 110)
TEXT_OK = (102, 224, 154)

PLANET_THEMES: Mapping[str, dict[str, tuple[int, int, int]]] = {
    "earth": {
        "sky_top": (26, 52, 86),
        "sky_bot": (54, 88, 120),
        "ground": (46, 72, 52),
        "grid": (76, 108, 82),
        "water": (28, 82, 132),
        "water_line": (110, 190, 240),
        "accent": (92, 196, 255),
    },
    "mars": {
        "sky_top": (64, 34, 26),
        "sky_bot": (112, 62, 42),
        "ground": (118, 58, 38),
        "grid": (150, 86, 62),
        "water": (48, 88, 118),
        "water_line": (146, 198, 228),
        "accent": (244, 142, 92),
    },
    "moon": {
        "sky_top": (10, 12, 18),
        "sky_bot": (22, 26, 34),
        "ground": (78, 82, 88),
        "grid": (110, 115, 124),
        "water": (40, 60, 80),
        "water_line": (120, 150, 180),
        "accent": (200, 210, 226),
    },
}

FONT_CANDIDATES_REGULAR: tuple[str, ...] = (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc",
    "/usr/share/fonts/truetype/noto/NotoSansKR-Regular.ttf",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
)
FONT_CANDIDATES_BOLD: tuple[str, ...] = (
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Black.ttc",
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Medium.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
)


# ---------------------------------------------------------------------------
# Font & text layout helpers
# ---------------------------------------------------------------------------


class FontCache:
    """Loads Noto Sans CJK (KR) with clean fallback for crisp Korean captions."""

    def __init__(self) -> None:
        self._reg_path = self._pick(FONT_CANDIDATES_REGULAR)
        self._bold_path = self._pick(FONT_CANDIDATES_BOLD) or self._reg_path
        self._cache: dict[tuple[bool, int], ImageFont.FreeTypeFont | ImageFont.ImageFont] = {}

    @staticmethod
    def _pick(paths: Sequence[str]) -> str | None:
        for p in paths:
            if os.path.isfile(p):
                return p
        return None

    def get(self, size: int, *, bold: bool = False) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
        key = (bold, size)
        if key not in self._cache:
            path = self._bold_path if bold else self._reg_path
            if path is not None:
                self._cache[key] = ImageFont.truetype(path, size=size)
            else:
                self._cache[key] = ImageFont.load_default()
        return self._cache[key]


_WRAP_CACHE: dict[tuple[int, int, str], list[str]] = {}


def _wrap_text(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    max_width_px: int,
) -> list[str]:
    """Character-aware wrapping that handles Korean + ASCII strings cleanly."""
    cache_key = (id(font), max_width_px, text)
    cached = _WRAP_CACHE.get(cache_key)
    if cached is not None:
        return cached
    lines: list[str] = []
    for para in text.splitlines() or [""]:
        if not para:
            lines.append("")
            continue
        cur = ""
        for ch in para:
            cand = cur + ch
            bbox = draw.textbbox((0, 0), cand, font=font)
            if (bbox[2] - bbox[0]) <= max_width_px or not cur:
                cur = cand
            else:
                sp = cur.rfind(" ")
                if sp > len(cur) // 2:
                    lines.append(cur[:sp].rstrip())
                    cur = cur[sp + 1 :] + ch
                else:
                    lines.append(cur)
                    cur = ch
        if cur:
            lines.append(cur)
    _WRAP_CACHE[cache_key] = lines
    return lines


def _draw_wrapped_lines(
    draw: ImageDraw.ImageDraw,
    x: int,
    y: int,
    lines: Sequence[tuple[str, tuple[int, int, int], int, bool]],
    max_width: int,
    fonts: FontCache,
    line_gap: int = 5,
    max_y: int | None = None,
) -> int:
    cur_y = y
    for text, color, size, bold in lines:
        font = fonts.get(size, bold=bold)
        wrapped = _wrap_text(draw, text, font, max_width)
        for wline in wrapped:
            if max_y is not None and cur_y + size + line_gap > max_y:
                return cur_y
            draw.text((x, cur_y), wline, font=font, fill=color)
            cur_y += size + line_gap
        cur_y += 2
    return cur_y


# ---------------------------------------------------------------------------
# Minimal 3D software renderer over real MuJoCo BodyTree geoms & recorded Frames
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RenderGeom:
    """One rigid primitive attached to a simulated body (read from BodyTree)."""

    kind: str  # "box" | "cylinder"
    size: tuple[float, ...]
    local_pos: np.ndarray  # shape (3,)
    local_rot: np.ndarray  # shape (3, 3)
    color: tuple[int, int, int]


@dataclass(frozen=True)
class StaticBox:
    """Static world prop (e.g., V-02 ramp) rendered in the 3D viewport."""

    center: np.ndarray
    rot: np.ndarray
    half_extents: np.ndarray
    color: tuple[int, int, int]


@dataclass(frozen=True)
class BodyMeshOverride:
    """Visual-only 3D GLB mesh replacement bound to a recorded MuJoCo body pose (V4)."""

    model_key: str
    scale: float
    z_offset_m: float = 0.0
    align_mode: str = "vehicle_x"
    tint_rgb: tuple[int, int, int] | None = None
    tint_strength: float = 0.0
    hide_body_prefixes: tuple[str, ...] = ()
    max_triangles: int = 1100
    yaw_offset_rad: float = 0.0


@dataclass(frozen=True)
class StaticMeshProp:
    """Visual-only static 3D GLB terrain prop (rocks, launch pad) in world coordinates (V4)."""

    model_key: str
    position: tuple[float, float, float]
    scale: float
    yaw_rad: float = 0.0
    tint_rgb: tuple[int, int, int] | None = None
    tint_strength: float = 0.0
    max_triangles: int = 380


@dataclass(frozen=True)
class ThrusterPlumeSpec:
    """Visual-only rear rocket thruster flame attached to a simulated body (V4)."""

    body_id: str
    local_nozzle_offset: tuple[float, float, float] = (-0.28, 0.0, 0.04)
    local_exhaust_dir: tuple[float, float, float] = (-1.0, 0.0, 0.0)
    plume_length_m: float = 0.42
    plume_radius_m: float = 0.055
    burn_start_s: float = 0.0
    burn_end_s: float = 1e6


@dataclass(frozen=True)
class ImpactSparkEvent:
    """Real recorded MuJoCo contact/break event timestamp for impact sparks (V4)."""

    sim_time_s: float
    position: tuple[float, float, float]
    mode: str = "ground"  # "ground" | "naval"
    scale_m: float = 0.55
    duration_s: float = 0.55


@dataclass(frozen=True)
class ViewportScene:
    """One recorded simulation panel rendered inside a viewport rectangle."""

    label: str
    planet: str
    frames: Sequence[Frame]
    body_geoms: Mapping[str, tuple[RenderGeom, ...]]
    primary_body_id: str
    water_elevation_m: float | None = None
    visual_waves: bool = False
    static_boxes: tuple[StaticBox, ...] = ()
    static_meshes: tuple[StaticMeshProp, ...] = ()
    thruster_plumes: tuple[ThrusterPlumeSpec, ...] = ()
    impact_events: tuple[ImpactSparkEvent, ...] = ()
    target_x_m: float | None = None
    status_badge: str = ""
    metric_line: str = ""
    is_duel: bool = False
    cam_distance: float = 2.4
    cam_height: float = 1.05
    cam_azimuth_deg: float = -48.0
    mesh_overrides: Mapping[str, BodyMeshOverride] | None = None


def _quat_wxyz_to_rot(w: float, x: float, y: float, z: float) -> np.ndarray:
    n = math.sqrt(w * w + x * x + y * y + z * z)
    if n <= 1e-12:
        return np.eye(3, dtype=np.float64)
    w, x, y, z = w / n, x / n, y / n, z / n
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
            [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
            [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def _rot_y(angle_rad: float) -> np.ndarray:
    c, s = math.cos(angle_rad), math.sin(angle_rad)
    return np.array([[c, 0.0, s], [0.0, 1.0, 0.0], [-s, 0.0, c]], dtype=np.float64)


def _rot_z(angle_rad: float) -> np.ndarray:
    c, s = math.cos(angle_rad), math.sin(angle_rad)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _geom_color(name: str, *, faction: str | None = None) -> tuple[int, int, int]:
    low = name.lower()
    if faction == "p1":
        if "armor" in low or "fender" in low:
            return (245, 180, 68)
        if "wheel" in low or "tire" in low:
            return (46, 52, 62)
        return (72, 152, 236)
    if faction == "p2":
        if "armor" in low or "fender" in low:
            return (255, 120, 96)
        if "wheel" in low or "tire" in low:
            return (46, 52, 62)
        return (230, 88, 102)
    if "wheel" in low or "tire" in low:
        return (48, 54, 66)
    if "rocket" in low:
        return (242, 118, 66)
    if "motor" in low:
        return (180, 188, 200)
    if "boat" in low or "hull" in low:
        return (232, 146, 62)
    return (96, 178, 238)


def _extract_body_geoms(
    project: Project,
    cache: PartCache,
    *,
    prefix: str = "",
    faction: str | None = None,
) -> dict[str, tuple[RenderGeom, ...]]:
    """Build per-body primitive geom descriptors directly from `build_body_tree`."""
    bt: BodyTree = build_body_tree(project, cache)
    out: dict[str, tuple[RenderGeom, ...]] = {}
    for body in bt.bodies:
        geoms: list[RenderGeom] = []
        for g in body.geoms:
            if "wheel" in body.id and not g.name.endswith("/tire"):
                continue
            local_pos = np.array(g.pos, dtype=np.float64)
            local_rot = _quat_wxyz_to_rot(*g.quat)
            geoms.append(
                RenderGeom(
                    kind=g.type,
                    size=tuple(float(v) for v in g.size),
                    local_pos=local_pos,
                    local_rot=local_rot,
                    color=_geom_color(g.name, faction=faction),
                )
            )
        out[f"{prefix}{body.id}"] = tuple(geoms)
    return out


def _extract_static_props(project: Project) -> tuple[StaticBox, ...]:
    props: list[StaticBox] = []
    for tp in project.world.terrain_props:
        if tp.kind == "ramp":
            length = float(tp.length.value)
            width = float(tp.width.value)
            incline = float(tp.incline.value)
            thickness = 0.04
            cx = float(tp.placement.x)
            cy = float(tp.placement.y)
            center_z = 0.5 * length * math.sin(incline) - 0.5 * thickness * math.cos(incline)
            rot = _rot_z(float(tp.placement.yaw)) @ _rot_y(-incline)
            props.append(
                StaticBox(
                    center=np.array([cx, cy, max(0.02, center_z)], dtype=np.float64),
                    rot=rot,
                    half_extents=np.array([0.5 * length, 0.5 * width, 0.5 * thickness], dtype=np.float64),
                    color=(148, 128, 96),
                )
            )
    return tuple(props)


_BOX_CORNERS = np.array(
    [
        [-1, -1, -1],
        [+1, -1, -1],
        [+1, +1, -1],
        [-1, +1, -1],
        [-1, -1, +1],
        [+1, -1, +1],
        [+1, +1, +1],
        [-1, +1, +1],
    ],
    dtype=np.float64,
)
_BOX_FACES: tuple[tuple[int, int, int, int], ...] = (
    (4, 5, 6, 7),
    (0, 3, 2, 1),
    (1, 2, 6, 5),
    (0, 4, 7, 3),
    (2, 3, 7, 6),
    (0, 1, 5, 4),
)
_BOX_NORMALS = np.array(
    [
        [0, 0, 1],
        [0, 0, -1],
        [1, 0, 0],
        [-1, 0, 0],
        [0, 1, 0],
        [0, -1, 0],
    ],
    dtype=np.float64,
)
_LIGHT_DIR = np.array([0.45, -0.55, 0.70], dtype=np.float64)
_LIGHT_DIR = _LIGHT_DIR / np.linalg.norm(_LIGHT_DIR)


def _camera_basis(cam_pos: np.ndarray, target: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    fwd = target - cam_pos
    fn = np.linalg.norm(fwd)
    if fn <= 1e-9:
        fwd = np.array([1.0, 0.0, 0.0])
    else:
        fwd = fwd / fn
    world_up = np.array([0.0, 0.0, 1.0])
    right = np.cross(fwd, world_up)
    rn = np.linalg.norm(right)
    if rn <= 1e-9:
        right = np.array([0.0, 1.0, 0.0])
    else:
        right = right / rn
    up = np.cross(right, fwd)
    return right, up, fwd


def _project_points(
    pts: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    rect: tuple[int, int, int, int],
    focal: float,
) -> tuple[np.ndarray, np.ndarray]:
    x0, y0, x1, y1 = rect
    cx = 0.5 * (x0 + x1)
    cy = 0.5 * (y0 + y1)
    rel = pts - cam_pos
    z_cam = rel @ fwd
    x_cam = rel @ right
    y_cam = rel @ up
    safe_z = np.where(z_cam > 0.08, z_cam, 0.08)
    sx = cx + focal * (x_cam / safe_z)
    sy = cy - focal * (y_cam / safe_z)
    return np.stack([sx, sy], axis=-1), z_cam


def _sample_frame_at_time(frames: Sequence[Frame], sim_t: float) -> Frame:
    if not frames:
        raise ValueError("empty frame sequence")
    if sim_t <= frames[0].sim_time_s:
        return frames[0]
    if sim_t >= frames[-1].sim_time_s:
        return frames[-1]
    lo, hi = 0, len(frames) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if frames[mid].sim_time_s < sim_t:
            lo = mid + 1
        else:
            hi = mid
    if lo > 0 and abs(frames[lo - 1].sim_time_s - sim_t) <= abs(frames[lo].sim_time_s - sim_t):
        return frames[lo - 1]
    return frames[lo]


def _render_viewport_3d(
    img: Image.Image,
    rect: tuple[int, int, int, int],
    scene: ViewportScene,
    *,
    sim_time_s: float,
    cam_orbit_deg: float,
    fonts: FontCache,
    trail_positions: Sequence[tuple[float, float, float]] = (),
    break_happened: bool = False,
) -> None:
    """Render one 3D perspective viewport of real MuJoCo body poses."""
    x0, y0, x1, y1 = rect
    w = x1 - x0
    h = y1 - y0
    panel = Image.new("RGB", (w, h), BG_DARK)
    draw = ImageDraw.Draw(panel)
    theme = PLANET_THEMES.get(scene.planet, PLANET_THEMES["earth"])

    frame = _sample_frame_at_time(scene.frames, sim_time_s)
    pose_map = {p.body: p for p in frame.poses}

    if scene.is_duel:
        xs = [float(p.position.x) for p in frame.poses]
        zs = [float(p.position.z) for p in frame.poses]
        target = np.array([float(np.mean(xs)), 0.0, max(0.12, float(np.mean(zs)))], dtype=np.float64)
    else:
        primary = pose_map.get(scene.primary_body_id, frame.poses[0])
        target = np.array(
            [float(primary.position.x), float(primary.position.y), max(0.12, float(primary.position.z))],
            dtype=np.float64,
        )

    az_rad = math.radians(scene.cam_azimuth_deg + cam_orbit_deg)
    cam_pos = target + np.array(
        [
            scene.cam_distance * math.cos(az_rad),
            scene.cam_distance * math.sin(az_rad),
            scene.cam_height,
        ],
        dtype=np.float64,
    )
    right, up, fwd = _camera_basis(cam_pos, target)
    local_rect = (0, 0, w, h)
    focal = 0.95 * min(w, h)

    # Full-height sky gradient, then perspective-projected Poly Haven textured ground
    sky_t, sky_b = theme["sky_top"], theme["sky_bot"]
    for row in range(0, h, 2):
        frac = min(1.0, row / max(1.0, h * 0.52))
        col = tuple(int(sky_t[c] + (sky_b[c] - sky_t[c]) * frac) for c in range(3))
        draw.rectangle([0, row, w, min(h, row + 2)], fill=col)

    if scene.water_elevation_m is not None:
        # Build vessel wake sources directly from recorded MuJoCo poses (V4 read-only)
        wake_sources: list[_fx_renderer.VesselWakeSource] = []
        prev_frame = _sample_frame_at_time(scene.frames, max(0.0, sim_time_s - 0.06))
        prev_map = {p.body: p for p in prev_frame.poses}
        dt_vel = max(1e-3, float(frame.sim_time_s) - float(prev_frame.sim_time_s))
        ov_map = scene.mesh_overrides or {}
        wake_body_ids = list(ov_map.keys()) if ov_map else [scene.primary_body_id]
        for bid in wake_body_ids:
            pose_now = pose_map.get(bid)
            if pose_now is None:
                continue
            p_now = np.array([pose_now.position.x, pose_now.position.y, pose_now.position.z], dtype=np.float64)
            r_now = _quat_wxyz_to_rot(
                pose_now.orientation.w, pose_now.orientation.x, pose_now.orientation.y, pose_now.orientation.z
            )
            p_prev = prev_map.get(bid)
            if p_prev is not None and dt_vel > 5e-3:
                vel_xy = np.array(
                    [pose_now.position.x - p_prev.position.x, pose_now.position.y - p_prev.position.y, 0.0],
                    dtype=np.float64,
                ) / dt_vel
                spd = float(np.linalg.norm(vel_xy))
            else:
                vel_xy = np.zeros(3, dtype=np.float64)
                spd = 0.0
            fwd_v = r_now[:, 0].copy()
            fwd_v[2] = 0.0
            if spd > 0.08:
                fwd_v = vel_xy / spd
            elif float(np.linalg.norm(fwd_v)) > 1e-6:
                fwd_v /= float(np.linalg.norm(fwd_v))
            else:
                fwd_v = np.array([1.0, 0.0, 0.0], dtype=np.float64)
            ov_v = ov_map.get(bid)
            hlen = ov_v.scale if ov_v is not None else 0.95
            wake_sources.append(
                _fx_renderer.VesselWakeSource(
                    position=p_now,
                    forward=fwd_v,
                    speed_m_s=max(spd, 0.55 if sim_time_s > 0.02 else 0.18),
                    hull_length_m=hlen,
                    hull_beam_m=hlen * 0.38,
                )
            )

        ocean_ok = _fx_renderer.render_ocean_surface(
            panel,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            focal=focal,
            sim_time_s=sim_time_s,
            water_z=scene.water_elevation_m,
            planet=scene.planet,
            sky_top=sky_t,
            sky_bot=sky_b,
            vessels=wake_sources,
            sun_dir=_LIGHT_DIR,
            fog_distance_m=24.0,
        )
        if not ocean_ok:
            horizon_y = int(h * 0.42)
            draw.rectangle([0, horizon_y, w, h], fill=theme["water"])
    else:
        textured_ok = _glb_mesh.render_textured_ground(
            panel,
            planet=scene.planet,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            focal=focal,
            fog_color=sky_b,
            tile_size_m=1.8,
            fog_distance_m=14.0,
            ground_z=0.0,
        )
        if not textured_ok:
            horizon_y = int(h * 0.42)
            draw.rectangle([0, horizon_y, w, h], fill=theme["ground"])

        gx_center = math.floor(target[0])
        grid_col = theme["grid"]
        for gx in range(gx_center - 6, gx_center + 8):
            p_a = np.array([[float(gx), -3.5, 0.0], [float(gx), 3.5, 0.0]], dtype=np.float64)
            proj, zc = _project_points(p_a, cam_pos, right, up, fwd, local_rect, focal)
            if zc[0] > 0.15 and zc[1] > 0.15:
                draw.line([(proj[0, 0], proj[0, 1]), (proj[1, 0], proj[1, 1])], fill=grid_col, width=1)
        for gy in (-3, -2, -1, 0, 1, 2, 3):
            p_a = np.array([[float(gx_center - 6), float(gy), 0.0], [float(gx_center + 7), float(gy), 0.0]], dtype=np.float64)
            proj, zc = _project_points(p_a, cam_pos, right, up, fwd, local_rect, focal)
            if zc[0] > 0.15 and zc[1] > 0.15:
                draw.line([(proj[0, 0], proj[0, 1]), (proj[1, 0], proj[1, 1])], fill=grid_col, width=1)

    if scene.target_x_m is not None:
        tz = scene.water_elevation_m if scene.water_elevation_m is not None else 0.02
        goal_pts = np.array(
            [[scene.target_x_m, -1.2, tz], [scene.target_x_m, 1.2, tz]],
            dtype=np.float64,
        )
        gp, gzc = _project_points(goal_pts, cam_pos, right, up, fwd, local_rect, focal)
        if gzc[0] > 0.15 and gzc[1] > 0.15:
            draw.line([(gp[0, 0], gp[0, 1]), (gp[1, 0], gp[1, 1])], fill=TEXT_OK, width=3)

    if len(trail_positions) >= 2:
        trail_arr = np.array(trail_positions, dtype=np.float64)
        tp, tzc = _project_points(trail_arr, cam_pos, right, up, fwd, local_rect, focal)
        pts_2d = [(float(tp[i, 0]), float(tp[i, 1])) for i in range(len(trail_positions)) if tzc[i] > 0.15]
        if len(pts_2d) >= 2:
            draw.line(pts_2d, fill=theme["accent"], width=2)

    polygons: list[tuple[float, list[tuple[float, float]], tuple[int, int, int], tuple[int, int, int]]] = []

    def add_box(center: np.ndarray, rot: np.ndarray, half_ext: np.ndarray, base_col: tuple[int, int, int]) -> None:
        world_corners = center + (_BOX_CORNERS * half_ext) @ rot.T
        proj, zc = _project_points(world_corners, cam_pos, right, up, fwd, local_rect, focal)
        world_normals = _BOX_NORMALS @ rot.T
        for face_idx, quad in enumerate(_BOX_FACES):
            if any(zc[idx] <= 0.12 for idx in quad):
                continue
            avg_depth = float(np.mean([zc[idx] for idx in quad]))
            ndotl = max(0.0, float(np.dot(world_normals[face_idx], _LIGHT_DIR)))
            shade = 0.42 + 0.58 * ndotl
            fill = tuple(min(255, int(c * shade)) for c in base_col)
            outline = tuple(max(0, int(c * 0.45)) for c in base_col)
            poly = [(float(proj[idx, 0]), float(proj[idx, 1])) for idx in quad]
            polygons.append((avg_depth, poly, fill, outline))

    for sb in scene.static_boxes:
        add_box(sb.center, sb.rot, sb.half_extents, sb.color)

    mesh_overrides = scene.mesh_overrides or {}
    hidden_prefixes: tuple[str, ...] = tuple(
        pref for ov in mesh_overrides.values() for pref in ov.hide_body_prefixes
    )
    mesh_draws: list[tuple[float, BodyMeshOverride, np.ndarray, np.ndarray]] = []

    for pose in frame.poses:
        b_pos = np.array([pose.position.x, pose.position.y, pose.position.z], dtype=np.float64)
        b_rot = _quat_wxyz_to_rot(pose.orientation.w, pose.orientation.x, pose.orientation.y, pose.orientation.z)
        ov = mesh_overrides.get(pose.body)
        if ov is not None:
            depth = float(np.dot(b_pos - cam_pos, fwd))
            mesh_draws.append((depth, ov, b_pos, b_rot))
            continue
        if hidden_prefixes and any(pose.body.startswith(pref) for pref in hidden_prefixes):
            continue
        geoms = scene.body_geoms.get(pose.body)
        if not geoms:
            continue
        for g in geoms:
            g_pos = b_pos + b_rot @ g.local_pos
            g_rot = b_rot @ g.local_rot
            if g.kind == "box":
                half_ext = np.array(g.size[:3], dtype=np.float64)
            else:
                r = float(g.size[0])
                hl = float(g.size[1]) if len(g.size) > 1 else r
                half_ext = np.array([r, r, hl], dtype=np.float64)
            add_box(g_pos, g_rot, half_ext, g.color)

    polygons.sort(key=lambda item: item[0], reverse=True)
    for _depth, poly, fill, outline in polygons:
        draw.polygon(poly, fill=fill, outline=outline)

    # Render static background terrain props (rocks / pads) back-to-front
    if scene.static_meshes:
        prop_draws: list[tuple[float, StaticMeshProp, np.ndarray]] = []
        for sp in scene.static_meshes:
            sp_pos = np.array(sp.position, dtype=np.float64)
            sp_depth = float(np.dot(sp_pos - cam_pos, fwd))
            if sp_depth > 0.15:
                prop_draws.append((sp_depth, sp, sp_pos))
        prop_draws.sort(key=lambda item: item[0], reverse=True)
        for _d, sp, sp_pos in prop_draws:
            sp_mesh = _glb_mesh.load_named_model(sp.model_key, max_triangles=sp.max_triangles, align_mode="raw_z")
            _glb_mesh.rasterize_glb_mesh(
                draw,
                sp_mesh,
                position=sp_pos,
                rotation=_rot_z(sp.yaw_rad),
                scale=sp.scale,
                cam_pos=cam_pos,
                right=right,
                up=up,
                fwd=fwd,
                rect=local_rect,
                focal=focal,
                tint_rgb=sp.tint_rgb,
                tint_strength=sp.tint_strength,
                light_dir=_LIGHT_DIR,
            )

    # Render realistic GLB meshes back-to-front at exact recorded MuJoCo poses (V4)
    mesh_draws.sort(key=lambda item: item[0], reverse=True)
    for _depth, ov, b_pos, b_rot in mesh_draws:
        mesh_obj = _glb_mesh.load_named_model(
            ov.model_key,
            max_triangles=ov.max_triangles,
            align_mode=ov.align_mode,
        )
        m_rot = b_rot @ _rot_z(ov.yaw_offset_rad) if abs(ov.yaw_offset_rad) > 1e-6 else b_rot
        m_pos = b_pos + b_rot @ np.array([0.0, 0.0, ov.z_offset_m], dtype=np.float64)
        _glb_mesh.rasterize_glb_mesh(
            draw,
            mesh_obj,
            position=m_pos,
            rotation=m_rot,
            scale=ov.scale,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            rect=local_rect,
            focal=focal,
            tint_rgb=ov.tint_rgb,
            tint_strength=ov.tint_strength,
            light_dir=_LIGHT_DIR,
        )

    # Render active rocket thruster plumes & smoke trails (e.g., V-01 rocket car)
    if scene.thruster_plumes and sim_time_s > 0.005:
        for tp_idx, tp in enumerate(scene.thruster_plumes):
            if not (tp.burn_start_s <= sim_time_s <= tp.burn_end_s):
                continue
            tp_pose = pose_map.get(tp.body_id)
            if tp_pose is None:
                continue
            b_pos = np.array([tp_pose.position.x, tp_pose.position.y, tp_pose.position.z], dtype=np.float64)
            b_rot = _quat_wxyz_to_rot(
                tp_pose.orientation.w, tp_pose.orientation.x, tp_pose.orientation.y, tp_pose.orientation.z
            )
            nozzle_world = b_pos + b_rot @ np.array(tp.local_nozzle_offset, dtype=np.float64)
            exhaust_world = b_rot @ np.array(tp.local_exhaust_dir, dtype=np.float64)
            _fx_renderer.render_rocket_plume(
                panel,
                nozzle_pos=nozzle_world,
                exhaust_dir=exhaust_world,
                cam_pos=cam_pos,
                right=right,
                up=up,
                fwd=fwd,
                focal=focal,
                sim_time_s=sim_time_s,
                plume_length_m=tp.plume_length_m,
                plume_radius_m=tp.plume_radius_m,
                intensity=1.0,
                altitude_m=0.0,
                ground_z=0.0,
                include_smoke=(scene.planet != "moon"),
                seed=211 + tp_idx * 37,
            )

    # Render deterministic collision impact sparks, flash & debris/splash at recorded contact/break times
    if scene.impact_events:
        for ev_idx, ev in enumerate(scene.impact_events):
            age_s = sim_time_s - ev.sim_time_s
            if 0.0 <= age_s <= ev.duration_s:
                _fx_renderer.render_impact_sparks(
                    panel,
                    impact_pos=np.array(ev.position, dtype=np.float64),
                    cam_pos=cam_pos,
                    right=right,
                    up=up,
                    fwd=fwd,
                    focal=focal,
                    age_s=age_s,
                    duration_s=ev.duration_s,
                    mode=ev.mode,
                    scale_m=ev.scale_m,
                    seed=707 + ev_idx * 53,
                )

    draw.rectangle([0, 0, w, 34], fill=(12, 16, 23))
    draw.text((10, 6), scene.label, font=fonts.get(16, bold=True), fill=TEXT_PRIMARY)
    t_str = f"t = {frame.sim_time_s:.2f} s"
    t_box = draw.textbbox((0, 0), t_str, font=fonts.get(14))
    draw.text((w - (t_box[2] - t_box[0]) - 10, 8), t_str, font=fonts.get(14), fill=theme["accent"])

    if scene.status_badge:
        badge_col = TEXT_WARN if "선언" in scene.status_badge or "실패" in scene.status_badge else TEXT_OK
        draw.text((10, 38), scene.status_badge, font=fonts.get(13, bold=True), fill=badge_col)

    if break_happened:
        draw.rectangle([10, 58, 220, 82], fill=(135, 32, 32))
        draw.text((18, 62), "결합부 파단 관측 (시뮬)", font=fonts.get(13, bold=True), fill=(255, 240, 236))

    if scene.metric_line:
        draw.rectangle([0, h - 26, w, h], fill=(12, 16, 23))
        draw.text((8, h - 22), scene.metric_line, font=fonts.get(12), fill=TEXT_SECONDARY)

    draw.rectangle([0, 0, w - 1, h - 1], outline=PANEL_BORDER, width=2)
    img.paste(panel, (x0, y0))


# ---------------------------------------------------------------------------
# Episode specification & 4-segment Halo video compositor
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SegmentSpec:
    segment_id: str
    label_ko: str
    start_s: float
    end_s: float
    duration_s: float
    captions: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class EpisodeRenderPlan:
    key: str
    episode_id: str
    filename: str
    title_ko: str
    question_text: str
    is_combat: bool
    safety_disclaimer: str | None
    segments: tuple[SegmentSpec, ...]
    viewports: tuple[ViewportScene, ...]
    platform: PlatformTag
    platform_summary: str
    credits_lines: tuple[str, ...]
    trajectory_hashes: Mapping[str, str]
    frames_digests: Mapping[str, str]
    manifest_hash: str
    verdict_summary: Mapping[str, Any]
    verification_passed: bool
    verification_notice: str
    share_urls: Mapping[str, str]
    seed: int
    n_samples: int
    sim_duration_s: float
    timestep_s: float
    honesty_labels: tuple[str, ...]
    bundle_build_wall_s: float


def _role_color(role: str) -> tuple[int, int, int]:
    if "safety" in role or "disclaimer" in role:
        return TEXT_SAFETY
    if "verdict" in role or "wilson" in role or "diff" in role:
        return TEXT_ACCENT
    if "l3" in role or "sample" in role or "declared" in role or "out_of_model" in role or "fluid" in role:
        return TEXT_WARN
    if "question" in role:
        return TEXT_PRIMARY
    return TEXT_SECONDARY


def _compose_episode_frame(
    plan: EpisodeRenderPlan,
    *,
    video_t: float,
    width: int,
    height: int,
    fonts: FontCache,
    trails: Sequence[list[tuple[float, float, float]]],
    break_times: Sequence[float | None],
) -> Image.Image:
    """Compose one 1280x720 video frame for the active Halo segment."""
    img = Image.new("RGB", (width, height), BG_DARK)
    draw = ImageDraw.Draw(img)

    seg = plan.segments[-1]
    for s in plan.segments:
        if s.start_s <= video_t < s.end_s:
            seg = s
            break
    seg_local_t = max(0.0, video_t - seg.start_s)
    seg_frac = min(1.0, seg_local_t / max(1e-6, seg.duration_s))

    draw.rectangle([0, 0, width, 52], fill=PANEL_BG)
    draw.line([(0, 52), (width, 52)], fill=PANEL_BORDER, width=1)
    draw.text((20, 12), f"Kinetra Halo · {plan.title_ko}", font=fonts.get(22, bold=True), fill=TEXT_PRIMARY)

    pill_x = width - 460
    for s in plan.segments:
        active = s.segment_id == seg.segment_id
        bg = (42, 86, 138) if active else (30, 38, 52)
        fg = TEXT_PRIMARY if active else TEXT_SECONDARY
        draw.rounded_rectangle([pill_x, 11, pill_x + 104, 41], radius=6, fill=bg, outline=PANEL_BORDER)
        tb = draw.textbbox((0, 0), s.label_ko, font=fonts.get(14, bold=active))
        tx = pill_x + (104 - (tb[2] - tb[0])) // 2
        draw.text((tx, 17), s.label_ko, font=fonts.get(14, bold=active), fill=fg)
        pill_x += 110

    top_y = 58
    if plan.is_combat and plan.safety_disclaimer:
        draw.rectangle([16, top_y, width - 16, top_y + 30], fill=(92, 24, 24), outline=(186, 62, 62))
        banner = f"안전선 고지: {plan.safety_disclaimer} · {CB09A_SIMPLIFIED_MODEL_LABEL}"
        draw.text((28, top_y + 6), banner, font=fonts.get(15, bold=True), fill=(255, 224, 218))
        top_y += 36

    footer_y = height - 28
    draw.rectangle([0, footer_y, width, height], fill=(12, 16, 23))
    draw.line([(0, footer_y), (width, footer_y)], fill=PANEL_BORDER, width=1)
    footer_text = f"H1: {plan.platform_summary}  |  V4: 궤적 해시 불변  |  L3 실물 검증 없음"
    draw.text((16, footer_y + 6), footer_text, font=fonts.get(12), fill=TEXT_SECONDARY)

    content_h = footer_y - top_y - 8

    if seg.segment_id in ("question", "attempt"):
        vp_h = int(content_h * 0.62)
        cap_y = top_y + vp_h + 8
        n_vp = len(plan.viewports)
        gap = 12
        vp_w = (width - 32 - gap * (n_vp - 1)) // n_vp

        for idx, vp in enumerate(plan.viewports):
            vx0 = 16 + idx * (vp_w + gap)
            vx1 = vx0 + vp_w
            vy0 = top_y
            vy1 = top_y + vp_h

            last_t = vp.frames[-1].sim_time_s if vp.frames else 0.0
            if seg.segment_id == "question":
                sim_t = 0.0
                orbit = -15.0 + 30.0 * seg_frac
                trail_slice: list[tuple[float, float, float]] = []
                broke = False
            else:
                if vp.impact_events:
                    sim_t = last_t * min(1.0, seg_frac / 0.88)
                    fx_extra_t = max(0.0, (seg_frac - 0.88) / 0.12) * 0.28
                    sim_t_render = sim_t + fx_extra_t
                else:
                    sim_t = last_t * seg_frac
                    sim_t_render = sim_t
                orbit = 6.0 * math.sin(seg_frac * math.pi)
                trail_full = trails[idx]
                cutoff = max(1, int(len(trail_full) * min(1.0, seg_frac / 0.88 if vp.impact_events else seg_frac)))
                trail_slice = trail_full[:cutoff]
                bt = break_times[idx]
                broke = bt is not None and sim_t >= bt

            _render_viewport_3d(
                img,
                (vx0, vy0, vx1, vy1),
                vp,
                sim_time_s=sim_t_render if seg.segment_id == "attempt" else sim_t,
                cam_orbit_deg=orbit,
                fonts=fonts,
                trail_positions=trail_slice,
                break_happened=broke,
            )

        draw.rounded_rectangle([16, cap_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        caption_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            size = 18 if role == "question" else 14
            bold = role in ("question", "sample_label", "safety_disclaimer")
            caption_items.append((txt, _role_color(role), size, bold))
        _draw_wrapped_lines(
            draw,
            28,
            cap_y + 10,
            caption_items,
            width - 56,
            fonts,
            line_gap=4,
            max_y=footer_y - 10,
        )

    elif seg.segment_id == "verdict_reveal":
        left_w = int((width - 44) * 0.36)
        right_x = 16 + left_w + 12
        n_vp = len(plan.viewports)
        v_gap = 8
        each_h = (content_h - v_gap * (n_vp - 1)) // n_vp
        for idx, vp in enumerate(plan.viewports):
            vy0 = top_y + idx * (each_h + v_gap)
            vy1 = vy0 + each_h
            last_t = vp.frames[-1].sim_time_s if vp.frames else 0.0
            bt = break_times[idx]
            _render_viewport_3d(
                img,
                (16, vy0, 16 + left_w, vy1),
                vp,
                sim_time_s=last_t,
                cam_orbit_deg=0.0,
                fonts=fonts,
                trail_positions=trails[idx],
                break_happened=bt is not None,
            )

        draw.rounded_rectangle([right_x, top_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text((right_x + 14, top_y + 10), "정직한 판정 공개 (V1 · 몬테카를로 실측)", font=fonts.get(18, bold=True), fill=TEXT_ACCENT)
        v_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_probability", "verdict_headline", "wilson_ci", "safety_disclaimer", "l3_notice")
            size = 14 if bold else 13
            v_items.append((f"• {txt}", _role_color(role), size, bold))
        _draw_wrapped_lines(
            draw,
            right_x + 14,
            top_y + 40,
            v_items,
            width - right_x - 42,
            fonts,
            line_gap=4,
            max_y=footer_y - 12,
        )

    else:
        draw.rounded_rectangle([16, top_y, width - 16, footer_y - 6], radius=10, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text((32, top_y + 16), f"엔드카드 · {plan.title_ko}", font=fonts.get(24, bold=True), fill=TEXT_PRIMARY)

        ec_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_code", "verdict_headline", "l3_notice", "safety_disclaimer")
            ec_items.append((txt, _role_color(role), 16 if bold else 14, bold))

        ec_items.append(("", TEXT_SECONDARY, 8, False))
        ec_items.append(("출처 및 크레딧 (V5 · assets/LEDGER.csv · CREDITS.md)", TEXT_ACCENT, 15, True))
        for cl in plan.credits_lines:
            ec_items.append((f"· {cl}", TEXT_SECONDARY, 13, False))

        hash_preview = ", ".join(f"{k}={v[:19]}..." for k, v in plan.trajectory_hashes.items())
        ec_items.append((f"V4 궤적 해시: {hash_preview}", TEXT_SECONDARY, 12, False))

        _draw_wrapped_lines(
            draw,
            32,
            top_y + 58,
            ec_items,
            width - 64,
            fonts,
            line_gap=5,
            max_y=footer_y - 14,
        )

    return img


def _encode_episode_mp4(
    plan: EpisodeRenderPlan,
    out_path: Path,
    *,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
) -> dict[str, Any]:
    """Encode a complete Halo episode into H.264 MP4 via PyAV and inspect back."""
    import av  # Lazy local import; tools/media is outside packages/*/src (I-01c guard)

    fonts = FontCache()
    total_duration_s = float(plan.segments[-1].end_s)
    if total_duration_s > MAX_DURATION_S + 1e-6:
        raise ValueError(f"{plan.key}: total_duration_s={total_duration_s} exceeds {MAX_DURATION_S} s")

    trails: list[list[tuple[float, float, float]]] = []
    break_times: list[float | None] = []
    for vp in plan.viewports:
        pts: list[tuple[float, float, float]] = []
        first_break: float | None = None
        for f in vp.frames:
            if first_break is None and any(e.kind == "break" for e in f.events):
                first_break = float(f.sim_time_s)
            pose = next((p for p in f.poses if p.body == vp.primary_body_id), f.poses[0])
            pts.append((float(pose.position.x), float(pose.position.y), float(pose.position.z)))
        trails.append(pts)
        break_times.append(first_break)

    total_frames = int(round(total_duration_s * fps))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()

    with av.open(str(out_path), mode="w", format="mp4") as container:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.options = {
            "crf": str(crf),
            "preset": "medium",
            "movflags": "+faststart",
            "profile": "high",
        }
        static_cache: dict[str, np.ndarray] = {}
        for i in range(total_frames):
            video_t = i / float(fps)
            active_seg_id = plan.segments[-1].segment_id
            for s_spec in plan.segments:
                if s_spec.start_s <= video_t < s_spec.end_s:
                    active_seg_id = s_spec.segment_id
                    break
            if active_seg_id in ("verdict_reveal", "end_card") and active_seg_id in static_cache:
                arr = static_cache[active_seg_id]
            else:
                img = _compose_episode_frame(
                    plan,
                    video_t=video_t,
                    width=width,
                    height=height,
                    fonts=fonts,
                    trails=trails,
                    break_times=break_times,
                )
                arr = np.asarray(img, dtype=np.uint8)
                if active_seg_id in ("verdict_reveal", "end_card"):
                    static_cache[active_seg_id] = arr
            if os.environ.get("KINETRA_SAVE_PREVIEWS_DIR"):
                pdir = Path(os.environ["KINETRA_SAVE_PREVIEWS_DIR"])
                preview_schedule = {
                    "v01": (11.0, "fx-v01-flame.png"),
                    "fl05c": (11.5, "fx-fl05c-ocean.png"),
                    "cb09a": (13.0, "fx-cb09a-sparks.png"),
                    "cb09b": (15.8, "fx-cb09b-naval.png"),
                }
                if plan.key in preview_schedule:
                    target_t, fname = preview_schedule[plan.key]
                    if i == int(round(target_t * fps)):
                        pdir.mkdir(parents=True, exist_ok=True)
                        Image.fromarray(arr, mode="RGB").save(pdir / fname)
            vframe = av.VideoFrame.from_ndarray(arr, format="rgb24")
            for pkt in stream.encode(vframe):
                container.mux(pkt)
        for pkt in stream.encode():
            container.mux(pkt)

    encode_wall_s = time.perf_counter() - t0
    raw_bytes = out_path.read_bytes()
    size_bytes = len(raw_bytes)
    sha256 = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()

    with av.open(str(out_path), mode="r") as probe:
        vs = probe.streams.video[0]
        actual_w = int(vs.width)
        actual_h = int(vs.height)
        codec_name = str(vs.codec_context.name)
        actual_frames = sum(1 for _ in probe.decode(video=0))
        actual_duration_s = (
            round(float(probe.duration) / 1_000_000.0, 4)
            if probe.duration is not None
            else round(actual_frames / float(fps), 4)
        )

    if size_bytes > MAX_BYTES_PER_VIDEO:
        raise RuntimeError(f"{plan.key}: encoded MP4 {size_bytes} B exceeds limit {MAX_BYTES_PER_VIDEO} B")
    if actual_w > MAX_WIDTH or actual_h > MAX_HEIGHT:
        raise RuntimeError(f"{plan.key}: encoded dimensions {actual_w}x{actual_h} exceed {MAX_WIDTH}x{MAX_HEIGHT}")
    if actual_duration_s > MAX_DURATION_S + 0.05:
        raise RuntimeError(f"{plan.key}: encoded duration {actual_duration_s}s exceeds {MAX_DURATION_S}s")

    return {
        "filename": plan.filename,
        "sha256": sha256,
        "size_bytes": size_bytes,
        "width": actual_w,
        "height": actual_h,
        "fps": fps,
        "codec": codec_name,
        "frame_count": actual_frames,
        "duration_s": actual_duration_s,
        "encode_wall_s": round(encode_wall_s, 3),
    }


# ---------------------------------------------------------------------------
# Live MuJoCo builders for the 5 Halo episodes (V4 hash-checked)
# ---------------------------------------------------------------------------


def _build_plan_v01(cache: PartCache, *, n_samples: int) -> EpisodeRenderPlan:
    t0 = time.perf_counter()
    bundle = build_v01_rocket_car_halo(
        seed=DEFAULT_V01_SEED,
        n_samples=n_samples,
        duration_s=DEFAULT_V01_DURATION_S,
        timestep_s=DEFAULT_V01_TIMESTEP_S,
        cache=cache,
    )
    audit = verify_v01_rocket_car_halo(bundle)
    if not audit.passed:
        raise RuntimeError(f"V-01 verification failed: {audit.violations}")

    viewports: list[ViewportScene] = []
    for planet in V01_PLANET_ORDER:
        proj = load_starter_project(V01_STARTER_ID, planet=planet)
        prun = PreviewRun(
            proj,
            run_id=f"{V01_EPISODE_ID}-{planet}-nominal-{DEFAULT_V01_SEED}",
            project_id=V01_STARTER_ID,
            revision=0,
            duration_s=DEFAULT_V01_DURATION_S,
            seed=DEFAULT_V01_SEED,
            kind=RunKind.PREVIEW,
            frame_every_ticks=1,
            cache=cache,
            timestep_s=DEFAULT_V01_TIMESTEP_S,
        )
        stream = list(prun)
        frames: list[Frame] = stream[:-1]
        ended: RunEnded = stream[-1]
        expected_hash = bundle.planets[planet].nominal_preview.trajectory.hash
        if ended.end.trajectory is None or ended.end.trajectory.hash != expected_hash:
            raise RuntimeError(f"V-01 {planet}: V4 trajectory hash mismatch during frame capture")
        res = bundle.planets[planet]
        prev = res.nominal_preview
        viewports.append(
            ViewportScene(
                label=f"{V01_PLANET_LABELS_KO[planet]} ({planet.capitalize()})",
                planet=planet,
                frames=frames,
                body_geoms=_extract_body_geoms(proj, cache),
                primary_body_id="chassis-1",
                target_x_m=2.09,
                status_badge=f"명목 실행: {prev.goal_result.status.label_ko} (표본 중 하나)",
                metric_line=(
                    f"x={prev.final_x_m:.3f}m · vmax={prev.max_speed_m_s:.2f}m/s · "
                    f"g={res.physics.gravity_m_per_s2:g}m/s²"
                ),
                cam_distance=1.55,
                cam_height=0.65,
                cam_azimuth_deg=-55.0,
                static_meshes=(
                    StaticMeshProp(
                        model_key="rock_large_a" if planet == "earth" else "asteroid_rock",
                        position=(0.65, 1.35, 0.10),
                        scale=0.52,
                        yaw_rad=0.4,
                        tint_rgb=(176, 86, 54) if planet == "mars" else ((132, 136, 144) if planet == "moon" else None),
                        tint_strength=0.42 if planet != "earth" else 0.0,
                    ),
                    StaticMeshProp(
                        model_key="asteroid_rock",
                        position=(1.85, -1.45, 0.14),
                        scale=0.44,
                        yaw_rad=1.9,
                        tint_rgb=(168, 82, 52) if planet == "mars" else ((128, 132, 142) if planet == "moon" else (112, 118, 108)),
                        tint_strength=0.36,
                    ),
                    StaticMeshProp(
                        model_key="rock_large_a" if planet == "earth" else "asteroid_rock",
                        position=(2.75, 1.55, 0.12),
                        scale=0.58,
                        yaw_rad=2.6,
                        tint_rgb=(162, 78, 48) if planet == "mars" else ((122, 126, 136) if planet == "moon" else None),
                        tint_strength=0.38 if planet != "earth" else 0.0,
                    ),
                ),
                thruster_plumes=(
                    ThrusterPlumeSpec(
                        body_id="chassis-1",
                        local_nozzle_offset=(-0.30, 0.0, 0.07),
                        local_exhaust_dir=(-1.0, 0.0, 0.0),
                        plume_length_m=0.52,
                        plume_radius_m=0.058,
                        burn_start_s=0.01,
                        burn_end_s=2.05,
                    ),
                ),
                mesh_overrides={
                    "chassis-1": BodyMeshOverride(
                        model_key="toy_car",
                        scale=0.62,
                        z_offset_m=0.04,
                        align_mode="vehicle_x",
                        hide_body_prefixes=("wheel-",),
                        max_triangles=1100,
                    )
                },
            )
        )

    segments = tuple(
        SegmentSpec(
            segment_id=s.id.value,
            label_ko=s.label_ko,
            start_s=float(s.start_s),
            end_s=float(s.end_s),
            duration_s=float(s.duration_s),
            captions=tuple((c.role, c.text) for c in s.captions),
        )
        for s in bundle.manifest.segments
    )
    return EpisodeRenderPlan(
        key="v01",
        episode_id=V01_EPISODE_ID,
        filename="v01-rocket-car-3planets.mp4",
        title_ko="V-01 로켓 자동차 3행성 비교",
        question_text=bundle.manifest.question_text,
        is_combat=False,
        safety_disclaimer=None,
        segments=segments,
        viewports=tuple(viewports),
        platform=bundle.platform,
        platform_summary=bundle.manifest.platform_summary,
        credits_lines=(
            "물리 엔진: MuJoCo 4.0.0 (Google DeepMind, Apache-2.0)",
            "행성 상수: data/bodies/{earth,mars,moon}.json (CODATA/NASA 인용)",
            "3D 시각 에셋(V5): Khronos ToyCar (CC0-1.0) · NASA RQ36 암석 (Public Domain) · Kenney 바위 (CC0-1.0) · Poly Haven 지면 (CC0-1.0)",
        ),
        trajectory_hashes=dict(bundle.manifest.trajectory_hashes),
        frames_digests=dict(bundle.manifest.frames_digests),
        manifest_hash=bundle.manifest.manifest_hash,
        verdict_summary=dict(bundle.manifest.verdict_summary_by_planet),
        verification_passed=audit.passed,
        verification_notice=audit.notice,
        share_urls={p: bundle.planets[p].share_urls.web_url for p in V01_PLANET_ORDER},
        seed=bundle.seed,
        n_samples=bundle.n_samples,
        sim_duration_s=bundle.duration_s,
        timestep_s=bundle.timestep_s,
        honesty_labels=tuple(bundle.honesty_labels),
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


def _build_plan_v02(cache: PartCache, *, n_samples: int) -> EpisodeRenderPlan:
    t0 = time.perf_counter()
    bundle = build_v02_rover_halo(
        seed=DEFAULT_V02_SEED,
        n_samples=n_samples,
        duration_s=DEFAULT_V02_DURATION_S,
        timestep_s=DEFAULT_V02_TIMESTEP_S,
        cache=cache,
    )
    audit = verify_v02_rover_halo(bundle)
    if not audit.passed:
        raise RuntimeError(f"V-02 verification failed: {audit.violations}")

    viewports: list[ViewportScene] = []
    for planet in V02_PLANET_ORDER:
        proj = load_starter_project(V02_STARTER_ID, planet=planet)
        prun = PreviewRun(
            proj,
            run_id=f"{V02_EPISODE_ID}-{planet}-nominal-{DEFAULT_V02_SEED}",
            project_id=V02_STARTER_ID,
            revision=0,
            duration_s=DEFAULT_V02_DURATION_S,
            seed=DEFAULT_V02_SEED,
            kind=RunKind.PREVIEW,
            frame_every_ticks=1,
            cache=cache,
            timestep_s=DEFAULT_V02_TIMESTEP_S,
        )
        stream = list(prun)
        frames: list[Frame] = stream[:-1]
        ended: RunEnded = stream[-1]
        expected_hash = bundle.planets[planet].nominal_preview.trajectory.hash
        if ended.end.trajectory is None or ended.end.trajectory.hash != expected_hash:
            raise RuntimeError(f"V-02 {planet}: V4 trajectory hash mismatch during frame capture")
        res = bundle.planets[planet]
        prev = res.nominal_preview
        viewports.append(
            ViewportScene(
                label=f"{V02_PLANET_LABELS_KO[planet]} ({planet.capitalize()})",
                planet=planet,
                frames=frames,
                body_geoms=_extract_body_geoms(proj, cache),
                primary_body_id="chassis-1",
                static_boxes=_extract_static_props(proj),
                target_x_m=2.45,
                status_badge=f"등판 명목 실행: {prev.goal_result.status.label_ko} (표본 중 하나)",
                metric_line=(
                    f"x={prev.final_x_m:.3f}m · Δz=+{prev.elevation_gain_m:.3f}m · "
                    f"g={res.physics.gravity_m_per_s2:g}m/s²"
                ),
                cam_distance=2.1,
                cam_height=0.85,
                cam_azimuth_deg=-62.0,
                static_meshes=(
                    StaticMeshProp(
                        model_key="asteroid_rock",
                        position=(0.40, 1.45, 0.14),
                        scale=0.48,
                        yaw_rad=0.6,
                        tint_rgb=(176, 86, 54) if planet == "mars" else ((130, 134, 142) if planet == "moon" else (102, 114, 96)),
                        tint_strength=0.40,
                    ),
                    StaticMeshProp(
                        model_key="asteroid_rock",
                        position=(1.65, -1.55, 0.16),
                        scale=0.56,
                        yaw_rad=2.1,
                        tint_rgb=(168, 82, 52) if planet == "mars" else ((124, 128, 136) if planet == "moon" else (96, 108, 92)),
                        tint_strength=0.42,
                    ),
                    StaticMeshProp(
                        model_key="asteroid_rock",
                        position=(2.95, 1.54, 0.15),
                        scale=0.52,
                        yaw_rad=3.55,
                        tint_rgb=(172, 84, 52) if planet == "mars" else ((136, 140, 148) if planet == "moon" else (106, 112, 98)),
                        tint_strength=0.38,
                    ),
                ),
                mesh_overrides={
                    "chassis-1": BodyMeshOverride(
                        model_key="perseverance_rover",
                        scale=0.72,
                        z_offset_m=0.14,
                        align_mode="vehicle_x",
                        hide_body_prefixes=("wheel-",),
                        max_triangles=1100,
                    )
                },
            )
        )

    segments = tuple(
        SegmentSpec(
            segment_id=s.id.value,
            label_ko=s.label_ko,
            start_s=float(s.start_s),
            end_s=float(s.end_s),
            duration_s=float(s.duration_s),
            captions=tuple((c.role, c.text) for c in s.captions),
        )
        for s in bundle.manifest.segments
    )
    return EpisodeRenderPlan(
        key="v02",
        episode_id=V02_EPISODE_ID,
        filename="v02-rover-3planets.mp4",
        title_ko="V-02 4륜 로버 경사로 등판 3행성 비교",
        question_text=bundle.manifest.question_text,
        is_combat=False,
        safety_disclaimer=None,
        segments=segments,
        viewports=tuple(viewports),
        platform=bundle.platform,
        platform_summary=bundle.manifest.platform_summary,
        credits_lines=(
            "물리 엔진: MuJoCo 4.0.0 (Google DeepMind, Apache-2.0)",
            "행성 상수: data/bodies/{earth,mars,moon}.json (CODATA/NASA 인용)",
            "3D 시각 에셋(V5): NASA/JPL Perseverance Rover & RQ36 암석 (Public Domain) · Poly Haven 지면 (CC0-1.0)",
        ),
        trajectory_hashes=dict(bundle.manifest.trajectory_hashes),
        frames_digests=dict(bundle.manifest.frames_digests),
        manifest_hash=bundle.manifest.manifest_hash,
        verdict_summary=dict(bundle.manifest.verdict_summary_by_planet),
        verification_passed=audit.passed,
        verification_notice=audit.notice,
        share_urls={p: bundle.planets[p].share_urls.web_url for p in V02_PLANET_ORDER},
        seed=bundle.seed,
        n_samples=bundle.n_samples,
        sim_duration_s=bundle.duration_s,
        timestep_s=bundle.timestep_s,
        honesty_labels=tuple(bundle.honesty_labels),
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


def _build_plan_fl05c(cache: PartCache, *, n_samples: int) -> EpisodeRenderPlan:
    t0 = time.perf_counter()
    wcfg = WaterVerdictConfig(added_mass_enabled=True)
    bundle = build_fl05c_ocean_boat_halo(
        seed=DEFAULT_FL05C_SEED,
        n_samples=n_samples,
        duration_s=DEFAULT_FL05C_DURATION_S,
        timestep_s=DEFAULT_FL05C_TIMESTEP_S,
        include_mars_comparison=True,
        added_mass_enabled=True,
        visual_waves_enabled=True,
        water_config=wcfg,
        cache=cache,
    )
    audit = verify_fl05c_ocean_boat_halo(bundle)
    if not audit.passed:
        raise RuntimeError(f"FL-05c verification failed: {audit.violations}")

    viewports: list[ViewportScene] = []
    earth_basin = build_earth_water_basin(
        liquid_id=FL05C_EARTH_LIQUID_ID,
        length=DEFAULT_FL05C_BASIN_LENGTH_M,
        width=DEFAULT_FL05C_BASIN_WIDTH_M,
        surface_elevation=DEFAULT_FL05C_SURFACE_ELEVATION_M,
        depth=DEFAULT_FL05C_BASIN_DEPTH_M,
        x=DEFAULT_FL05C_BASIN_CENTER_X_M,
        y=0.0,
        basin_id=FL05C_EARTH_BASIN_ID,
    )
    mars_declared = build_mars_declared_ocean_liquid()
    mars_resolved = resolve_planetary_liquid("mars", mars_declared.id, allow_override=True, declared_liquid=mars_declared)
    mars_basin = earth_basin.__class__(
        id=FL05C_MARS_BASIN_ID,
        liquid_id=mars_resolved.liquid_id,
        density=mars_resolved.density.value,
        x=DEFAULT_FL05C_BASIN_CENTER_X_M,
        y=0.0,
        yaw=0.0,
        length=DEFAULT_FL05C_BASIN_LENGTH_M,
        width=DEFAULT_FL05C_BASIN_WIDTH_M,
        surface_elevation=DEFAULT_FL05C_SURFACE_ELEVATION_M,
        depth=DEFAULT_FL05C_BASIN_DEPTH_M,
    )

    for scene_id, basin in (("earth", earth_basin), ("mars", mars_basin)):
        proj = load_starter_project(FL05C_STARTER_ID, planet=scene_id)
        wrun = WaterRun(
            proj,
            (basin,),
            run_id=f"{FL05C_EPISODE_ID}-{scene_id}-nominal-{DEFAULT_FL05C_SEED}",
            project_id=FL05C_STARTER_ID,
            revision=0,
            duration_s=DEFAULT_FL05C_DURATION_S,
            seed=DEFAULT_FL05C_SEED,
            kind=RunKind.PREVIEW,
            frame_every_ticks=1,
            cache=cache,
            timestep_s=DEFAULT_FL05C_TIMESTEP_S,
            added_mass_enabled=wcfg.added_mass_enabled,
            added_mass_mode=wcfg.added_mass_mode,
            rotational_damping=wcfg.rotational_damping,
        )
        stream = list(wrun)
        frames: list[Frame] = stream[:-1]
        ended: RunEnded = stream[-1]
        expected_hash = bundle.scenes[scene_id].nominal_preview.trajectory.hash
        if ended.end.trajectory is None or ended.end.trajectory.hash != expected_hash:
            raise RuntimeError(f"FL-05c {scene_id}: V4 trajectory hash mismatch during frame capture")
        res = bundle.scenes[scene_id]
        prev = res.nominal_preview
        env = res.environment
        badge_txt = (
            f"지구 해수(ITTC 인용) · 명목 {prev.goal_result.status.label_ko}"
            if scene_id == "earth"
            else f"화성 사용자 선언 수역(자연 액체 근거 없음) · 명목 {prev.goal_result.status.label_ko}"
        )
        viewports.append(
            ViewportScene(
                label=res.scene_label_ko,
                planet=scene_id,
                frames=frames,
                body_geoms=_extract_body_geoms(proj, cache),
                primary_body_id="boat-1",
                water_elevation_m=env.basin_surface_elevation_m,
                visual_waves=bundle.visual_waves_enabled,
                target_x_m=0.85,
                status_badge=badge_txt,
                metric_line=(
                    f"x={prev.final_x_m:.3f}m · vmax={prev.max_speed_m_s:.2f}m/s · "
                    f"ρ={env.liquid_density_kg_per_m3:g}kg/m³ ({env.liquid_density_badge_label_ko})"
                ),
                cam_distance=2.85,
                cam_height=1.18,
                cam_azimuth_deg=-52.0,
                mesh_overrides={
                    "boat-1": BodyMeshOverride(
                        model_key="boat_wsail",
                        scale=1.35,
                        z_offset_m=0.22,
                        align_mode="vehicle_x",
                        max_triangles=1020,
                    )
                },
            )
        )

    segments = tuple(
        SegmentSpec(
            segment_id=s.id.value,
            label_ko=s.label_ko,
            start_s=float(s.start_s),
            end_s=float(s.end_s),
            duration_s=float(s.duration_s),
            captions=tuple((c.role, c.text) for c in s.captions),
        )
        for s in bundle.manifest.segments
    )
    return EpisodeRenderPlan(
        key="fl05c",
        episode_id=FL05C_EPISODE_ID,
        filename="fl05c-ocean-boat.mp4",
        title_ko="FL-05c 지구 바다 보트 항해 (화성 선언 수역 비교)",
        question_text=bundle.manifest.question_text,
        is_combat=False,
        safety_disclaimer=None,
        segments=segments,
        viewports=tuple(viewports),
        platform=bundle.platform,
        platform_summary=bundle.manifest.platform_summary,
        credits_lines=(
            "물리 엔진: MuJoCo 4.0.0 (Apache-2.0) + FL-03a/b/c 부력·수중 항력·부가질량 근사",
            "액체 상수: data/liquids/seawater.json (ITTC 인용) / 화성 수역은 사용자 선언(근거 없음)",
            "3D 시각 에셋(V5): Quaternius BoatWSail (CC0-1.0) · Poly Haven (CC0-1.0) · Gerstner/Fresnel 실사 수면 FX",
        ),
        trajectory_hashes=dict(bundle.manifest.trajectory_hashes),
        frames_digests=dict(bundle.manifest.frames_digests),
        manifest_hash=bundle.manifest.manifest_hash,
        verdict_summary=dict(bundle.manifest.verdict_summary_by_scene),
        verification_passed=audit.passed,
        verification_notice=audit.notice,
        share_urls={sid: bundle.scenes[sid].share_urls.web_url for sid in bundle.scenes},
        seed=bundle.seed,
        n_samples=bundle.n_samples,
        sim_duration_s=bundle.duration_s,
        timestep_s=bundle.timestep_s,
        honesty_labels=tuple(bundle.honesty_labels),
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


def _build_plan_cb09a(cache: PartCache, *, n_runs: int) -> EpisodeRenderPlan:
    t0 = time.perf_counter()
    p1_proj, p2_proj = build_cb09a_ground_duel_vehicles()
    bundle = build_cb09a_ground_duel_halo(
        seed=DEFAULT_CB09A_SEED,
        n_runs=n_runs,
        duration_s=DEFAULT_CB09A_DURATION_S,
        timestep_s=DEFAULT_CB09A_TIMESTEP_S,
        spawn_distance_m=DEFAULT_CB09A_SPAWN_DISTANCE_M,
        frame_every_ticks=DEFAULT_CB09A_FRAME_EVERY_TICKS,
        p1_project=p1_proj,
        p2_project=p2_proj,
        cache=cache,
    )
    audit = verify_cb09a_ground_duel_halo(bundle)
    if not audit.passed:
        raise RuntimeError(f"CB-09a verification failed: {audit.violations}")

    earth_body = load_body("earth")
    cfg = PvpMatchConfig(
        match_id=f"{CB09A_EPISODE_ID}-preview-{DEFAULT_CB09A_SEED}",
        duration_s=DEFAULT_CB09A_DURATION_S,
        seed=DEFAULT_CB09A_SEED,
        timestep_s=DEFAULT_CB09A_TIMESTEP_S,
        frame_every_ticks=DEFAULT_CB09A_FRAME_EVERY_TICKS,
        spawn_distance_m=DEFAULT_CB09A_SPAWN_DISTANCE_M,
        ground_friction=earth_body.ground_friction.value.value,
        break_loss_threshold=1,
    )
    sess = PvpArenaSession(p1_proj, p2_proj, config=cfg, cache=cache)
    frames: list[Frame] = [u.frame for u in sess]
    res_match = sess.result
    if res_match is None or res_match.trajectory is None:
        raise RuntimeError("CB-09a nominal capture failed")
    if res_match.trajectory.hash != bundle.single_run_preview.trajectory.hash:
        raise RuntimeError("CB-09a V4 trajectory hash mismatch during frame capture")

    combined_geoms: dict[str, tuple[RenderGeom, ...]] = {}
    combined_geoms.update(_extract_body_geoms(p1_proj, cache, prefix="p1-", faction="p1"))
    combined_geoms.update(_extract_body_geoms(p2_proj, cache, prefix="p2-", faction="p2"))

    # Derive real collision/break impact locations from recorded MuJoCo frames (V4 read-only)
    cb09a_impacts: list[ImpactSparkEvent] = []
    contact_times = sorted(
        {
            round(float(f.sim_time_s), 3)
            for f in frames
            if any(
                e.kind == "break" or (e.kind == "contact" and getattr(e, "body", "") and "armor" in str(getattr(e, "body", "")))
                for e in f.events
            )
            and f.sim_time_s >= 0.40
        }
    )
    if not contact_times and frames:
        contact_times = [float(frames[-1].sim_time_s) * 0.90]
    for ct in contact_times[:3]:
        cf = _sample_frame_at_time(frames, ct)
        p1_c = next((p for p in cf.poses if p.body == "p1-chassis-1"), cf.poses[0])
        p2_c = next((p for p in cf.poses if p.body == "p2-chassis-1"), cf.poses[-1])
        mid = (
            0.5 * (float(p1_c.position.x) + float(p2_c.position.x)),
            0.5 * (float(p1_c.position.y) + float(p2_c.position.y)),
            max(0.14, 0.5 * (float(p1_c.position.z) + float(p2_c.position.z)) + 0.08),
        )
        cb09a_impacts.append(
            ImpactSparkEvent(sim_time_s=max(0.0, ct - 0.06), position=mid, mode="ground", scale_m=0.52, duration_s=0.45)
        )

    prev = bundle.single_run_preview
    vp = ViewportScene(
        label=f"지구 지상 대결 · 파랑={bundle.p1_vehicle.display_name} vs 빨강={bundle.p2_vehicle.display_name}",
        planet="earth",
        frames=frames,
        body_geoms=combined_geoms,
        primary_body_id="p1-chassis-1",
        static_meshes=(
            StaticMeshProp(model_key="rock_large_a", position=(-1.25, 1.35, 0.12), scale=0.62, yaw_rad=0.5),
            StaticMeshProp(model_key="asteroid_rock", position=(1.30, 1.45, 0.18), scale=0.52, yaw_rad=2.2, tint_rgb=(116, 118, 108), tint_strength=0.35),
            StaticMeshProp(model_key="rock_large_a", position=(0.15, 2.05, 0.14), scale=0.74, yaw_rad=1.4),
        ),
        impact_events=tuple(cb09a_impacts),
        status_badge="1회 미리보기 · 플레이 물리(판정 아님) · 단순화 모델",
        metric_line=(
            f"지속 {prev.duration_simulated_s:.3f}s · 접촉 {prev.contact_ticks}틱 · "
            f"파단 {prev.total_breaks}건 · 승자(1회): {prev.winner.value}"
        ),
        is_duel=True,
        cam_distance=1.75,
        cam_height=0.72,
        cam_azimuth_deg=-78.0,
        mesh_overrides={
            "p1-chassis-1": BodyMeshOverride(
                model_key="toy_car",
                scale=0.62,
                z_offset_m=0.04,
                align_mode="vehicle_x",
                tint_rgb=(68, 156, 245),
                tint_strength=0.48,
                hide_body_prefixes=("p1-wheel-",),
                max_triangles=1000,
            ),
            "p2-chassis-1": BodyMeshOverride(
                model_key="toy_car",
                scale=0.62,
                z_offset_m=0.04,
                align_mode="vehicle_x",
                tint_rgb=(242, 86, 98),
                tint_strength=0.48,
                hide_body_prefixes=("p2-wheel-",),
                max_triangles=1000,
            ),
        },
    )

    segments = tuple(
        SegmentSpec(
            segment_id=s.id.value,
            label_ko=s.label_ko,
            start_s=float(s.start_s),
            end_s=float(s.end_s),
            duration_s=float(s.duration_s),
            captions=tuple((c.role, c.text) for c in s.captions),
        )
        for s in bundle.manifest.segments
    )
    return EpisodeRenderPlan(
        key="cb09a",
        episode_id=CB09A_EPISODE_ID,
        filename="cb09a-ground-duel.mp4",
        title_ko="CB-09a 지상 대결 (가상 차량 2대 충돌)",
        question_text=bundle.manifest.question_text,
        is_combat=True,
        safety_disclaimer=CB09A_SAFETY_DISCLAIMER,
        segments=segments,
        viewports=(vp,),
        platform=bundle.platform,
        platform_summary=bundle.manifest.platform_summary,
        credits_lines=(
            "물리 엔진: MuJoCo 4.0.0 (Apache-2.0) + CB-06 PvpArenaSession / CB-07c CombatHaloRenderer",
            "3D 시각 에셋(V5): Khronos ToyCar (CC0-1.0) · NASA RQ36 암석 (Public Domain) · Kenney 바위 (CC0-1.0) · Poly Haven 지면 (CC0-1.0)",
            "안전선: 게임 레벨 운동에너지·파단 전용, 실존 무기·표장 없음, game_only 부품 하드웨어 내보내기 차단",
        ),
        trajectory_hashes={"preview": bundle.manifest.preview_trajectory_hash},
        frames_digests={"preview": bundle.manifest.preview_frames_digest},
        manifest_hash=bundle.manifest.manifest_hash,
        verdict_summary=dict(bundle.manifest.verdict_summary),
        verification_passed=audit.passed,
        verification_notice=audit.notice,
        share_urls={
            "p1": bundle.share_urls_p1.web_url,
            "p2": bundle.share_urls_p2.web_url,
        },
        seed=bundle.seed,
        n_samples=bundle.n_runs,
        sim_duration_s=bundle.duration_s,
        timestep_s=bundle.timestep_s,
        honesty_labels=tuple(bundle.honesty_labels),
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


def _build_plan_cb09b(cache: PartCache, *, n_runs: int) -> EpisodeRenderPlan:
    t0 = time.perf_counter()
    bundle = build_cb09b_naval_duel_halo(
        seed=DEFAULT_CB09B_SEED,
        n_runs=n_runs,
        duration_s=DEFAULT_CB09B_DURATION_S,
        timestep_s=DEFAULT_CB09B_TIMESTEP_S,
        spawn_distance_m=DEFAULT_CB09B_SPAWN_DISTANCE_M,
        added_mass_enabled=True,
        cache=cache,
    )
    audit = verify_cb09b_naval_duel_halo(bundle)
    if not audit.passed:
        raise RuntimeError(f"CB-09b verification failed: {audit.violations}")

    combined_geoms: dict[str, tuple[RenderGeom, ...]] = {}
    combined_geoms.update(_extract_body_geoms(bundle.p1_project, cache, prefix="p1-", faction="p1"))
    combined_geoms.update(_extract_body_geoms(bundle.p2_project, cache, prefix="p2-", faction="p2"))

    env = bundle.environment
    nm = bundle.nominal_match
    # Real naval impact/break timestamp from nominal match frames (V4 read-only)
    cb09b_impacts: list[ImpactSparkEvent] = []
    if nm.breaks:
        bt_ev = float(nm.breaks[0].sim_time_s)
    elif bundle.nominal_frames:
        bt_ev = float(bundle.nominal_frames[-1].sim_time_s) * 0.92
    else:
        bt_ev = 0.65
    if bundle.nominal_frames:
        cf_b = _sample_frame_at_time(bundle.nominal_frames, bt_ev)
        p1_h = next((p for p in cf_b.poses if p.body == "p1-hull-1"), cf_b.poses[0])
        p2_h = next((p for p in cf_b.poses if p.body == "p2-hull-1"), cf_b.poses[-1])
        mid_b = (
            0.5 * (float(p1_h.position.x) + float(p2_h.position.x)),
            0.5 * (float(p1_h.position.y) + float(p2_h.position.y)),
            max(env.basin_surface_elevation_m + 0.16, 0.5 * (float(p1_h.position.z) + float(p2_h.position.z))),
        )
        cb09b_impacts.append(
            ImpactSparkEvent(
                sim_time_s=max(0.0, bt_ev - 0.10),
                position=mid_b,
                mode="naval",
                scale_m=0.85,
                duration_s=0.55,
            )
        )

    vp = ViewportScene(
        label="지구 바다 해상 대결 · 파랑=진영 A(p1) vs 빨강=진영 B(p2)",
        planet="earth",
        frames=bundle.nominal_frames,
        body_geoms=combined_geoms,
        primary_body_id="p1-hull-1",
        water_elevation_m=env.basin_surface_elevation_m,
        visual_waves=True,
        impact_events=tuple(cb09b_impacts),
        status_badge="1회 미리보기 · 플레이 물리(판정 아님) · 부력/수중항력/부가질량 근사",
        metric_line=(
            f"지속 {nm.duration_simulated_s:.3f}s · 접촉 {nm.contacts.contact_ticks}틱 · "
            f"파단 {len(nm.breaks)}건 · 해수 ρ={env.liquid_density_kg_per_m3:g}kg/m³ (인용)"
        ),
        is_duel=True,
        cam_distance=3.8,
        cam_height=1.55,
        cam_azimuth_deg=-76.0,
        mesh_overrides={
            "p1-hull-1": BodyMeshOverride(
                model_key="sail_ship",
                scale=1.68,
                z_offset_m=0.22,
                align_mode="vehicle_x",
                tint_rgb=(64, 152, 245),
                tint_strength=0.40,
                hide_body_prefixes=("p1-fender-",),
                max_triangles=1120,
            ),
            "p2-hull-1": BodyMeshOverride(
                model_key="ship_cargo_a",
                scale=1.58,
                z_offset_m=0.14,
                align_mode="vehicle_x",
                tint_rgb=(236, 82, 92),
                tint_strength=0.52,
                hide_body_prefixes=("p2-fender-",),
                max_triangles=1058,
            ),
        },
    )

    seg_label_map = {
        "question": "질문",
        "attempt": "시도",
        "verdict_reveal": "판정 공개",
        "end_card": "엔드카드",
    }
    segments = tuple(
        SegmentSpec(
            segment_id=cue.segment_id.value,
            label_ko=seg_label_map[cue.segment_id.value],
            start_s=float(cue.start_s),
            end_s=float(cue.end_s),
            duration_s=float(cue.duration_s),
            captions=tuple((ln.role.value, ln.text) for ln in cue.lines),
        )
        for cue in bundle.manifest.cues
    )
    return EpisodeRenderPlan(
        key="cb09b",
        episode_id=CB09B_EPISODE_ID,
        filename="cb09b-naval-duel.mp4",
        title_ko="CB-09b 해상 대결 (지구 바다 보트 2척)",
        question_text=bundle.manifest.question_text,
        is_combat=True,
        safety_disclaimer=bundle.manifest.disclaimer,
        segments=segments,
        viewports=(vp,),
        platform=bundle.platform,
        platform_summary=bundle.manifest.platform_summary,
        credits_lines=(
            "물리 엔진: MuJoCo 4.0.0 (Apache-2.0) + FL-03a/b/c 유체 근사 + CB-07c CombatHaloRenderer",
            "환경 상수: data/bodies/earth.json (CODATA 인용) · data/liquids/seawater.json (ITTC 인용)",
            "3D 시각 에셋(V5): Quaternius Sail Ship (CC0-1.0) · Kenney Watercraft ship-cargo-a (CC0-1.0) · Gerstner/Fresnel 수면 FX",
            "안전선: 자체 제작 부유 보트 2척, 실존 무기·군 표장 없음, 게임 레벨 충돌·결합부 파단 전용",
        ),
        trajectory_hashes={"preview": bundle.manifest.trajectory_hash},
        frames_digests={"preview": bundle.manifest.frames_digest},
        manifest_hash=bundle.manifest.manifest_hash,
        verdict_summary=dict(bundle.manifest.verdict_summary),
        verification_passed=audit.passed,
        verification_notice=audit.notice,
        share_urls={"duel": bundle.share_urls.web_url},
        seed=bundle.seed,
        n_samples=bundle.n_runs,
        sim_duration_s=bundle.duration_s,
        timestep_s=bundle.timestep_s,
        honesty_labels=(
            bundle.nominal_honesty_label,
            bundle.manifest.disclaimer,
            *bundle.fluid_labels,
        ),
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


def _encode_space_episode_mp4(
    plan: Any,
    out_path: Path,
    *,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
) -> dict[str, Any]:
    """Encode one SP-06 space Halo demo into H.264 MP4 via PyAV and inspect back."""
    import sys
    import av  # Lazy local import; tools/media is outside packages/*/src (I-01c guard)

    media_dir = str(Path(__file__).resolve().parent)
    if media_dir not in sys.path:
        sys.path.insert(0, media_dir)
    from space_halo_builders import compose_space_episode_frame

    fonts = FontCache()
    total_duration_s = float(plan.segments[-1].end_s)
    if total_duration_s > MAX_DURATION_S + 1e-6:
        raise ValueError(f"{plan.key}: total_duration_s={total_duration_s} exceeds {MAX_DURATION_S} s")

    total_frames = int(round(total_duration_s * fps))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()

    with av.open(str(out_path), mode="w", format="mp4") as container:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.options = {
            "crf": str(crf),
            "preset": "medium",
            "movflags": "+faststart",
            "profile": "high",
        }
        static_cache: dict[str, np.ndarray] = {}
        for i in range(total_frames):
            video_t = i / float(fps)
            active_seg_id = plan.segments[-1].segment_id
            for s_spec in plan.segments:
                if s_spec.start_s <= video_t < s_spec.end_s:
                    active_seg_id = s_spec.segment_id
                    break
            if active_seg_id in ("verdict_reveal", "end_card") and active_seg_id in static_cache:
                arr = static_cache[active_seg_id]
            else:
                img = compose_space_episode_frame(
                    plan,
                    video_t=video_t,
                    width=width,
                    height=height,
                    fonts=fonts,
                    planet_themes=PLANET_THEMES,
                    draw_wrapped_lines=_draw_wrapped_lines,
                    role_color=_role_color,
                )
                arr = np.asarray(img, dtype=np.uint8)
                if active_seg_id in ("verdict_reveal", "end_card"):
                    static_cache[active_seg_id] = arr
            if os.environ.get("KINETRA_SAVE_PREVIEWS_DIR"):
                pdir = Path(os.environ["KINETRA_SAVE_PREVIEWS_DIR"])
                # Capture during active powered jet/burn phase inside attempt segment (start_s=4.5)
                space_preview_schedule = {
                    "sp06_water_rocket": (6.75, "fx-sp06-water.png"),
                    "sp06_model_rocket": (6.15, "fx-sp06-model-3p.png"),
                }
                if plan.key in space_preview_schedule:
                    target_t, fname = space_preview_schedule[plan.key]
                    if i == int(round(target_t * fps)):
                        pdir.mkdir(parents=True, exist_ok=True)
                        Image.fromarray(arr, mode="RGB").save(pdir / fname)
            vframe = av.VideoFrame.from_ndarray(arr, format="rgb24")
            for pkt in stream.encode(vframe):
                container.mux(pkt)
        for pkt in stream.encode():
            container.mux(pkt)

    encode_wall_s = time.perf_counter() - t0
    raw_bytes = out_path.read_bytes()
    size_bytes = len(raw_bytes)
    sha256 = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()

    with av.open(str(out_path), mode="r") as probe:
        vs = probe.streams.video[0]
        actual_w = int(vs.width)
        actual_h = int(vs.height)
        codec_name = str(vs.codec_context.name)
        actual_frames = sum(1 for _ in probe.decode(video=0))
        actual_duration_s = (
            round(float(probe.duration) / 1_000_000.0, 4)
            if probe.duration is not None
            else round(actual_frames / float(fps), 4)
        )

    if size_bytes > MAX_BYTES_PER_VIDEO:
        raise RuntimeError(f"{plan.key}: encoded MP4 {size_bytes} B exceeds limit {MAX_BYTES_PER_VIDEO} B")
    if actual_w > MAX_WIDTH or actual_h > MAX_HEIGHT:
        raise RuntimeError(f"{plan.key}: encoded dimensions {actual_w}x{actual_h} exceed {MAX_WIDTH}x{MAX_HEIGHT}")
    if actual_duration_s > MAX_DURATION_S + 0.05:
        raise RuntimeError(f"{plan.key}: encoded duration {actual_duration_s}s exceeds {MAX_DURATION_S}s")

    return {
        "filename": plan.filename,
        "sha256": sha256,
        "size_bytes": size_bytes,
        "width": actual_w,
        "height": actual_h,
        "fps": fps,
        "codec": codec_name,
        "frame_count": actual_frames,
        "duration_s": actual_duration_s,
        "encode_wall_s": round(encode_wall_s, 3),
    }


def _check_no_forbidden_captions(plan: Any) -> None:
    forbidden = (
        (*FORBIDDEN_HALO_PHRASES, *CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS)
        if getattr(plan, "is_combat", False)
        else FORBIDDEN_HALO_PHRASES
    )
    texts = [plan.title_ko, plan.question_text, *(txt for seg in plan.segments for _r, txt in seg.captions)]
    for t in texts:
        folded = t.casefold()
        for bad in forbidden:
            if bad.casefold() in folded:
                raise RuntimeError(f"{plan.key}: forbidden phrase {bad!r} found in rendered caption {t!r}")


def render_all_demos(
    *,
    out_dir: Path,
    manifest_path: Path,
    episodes: Sequence[str] = EPISODE_ORDER,
    storage_mode: str = "github_release",
    release_tag: str = DEFAULT_RELEASE_TAG,
    repo_slug: str = DEFAULT_REPO_SLUG,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
    v01_samples: int = DEFAULT_V01_N_SAMPLES,
    v02_samples: int = DEFAULT_V02_N_SAMPLES,
    fl05c_samples: int = DEFAULT_FL05C_N_SAMPLES,
    cb09a_runs: int = DEFAULT_CB09A_N_RUNS,
    cb09b_runs: int = DEFAULT_CB09B_N_RUNS,
) -> dict[str, Any]:
    """Run all requested Halo pipelines, encode MP4s, and write the manifest."""
    cache = PartCache(max_entries=128)
    builders = {
        "v01": lambda: _build_plan_v01(cache, n_samples=v01_samples),
        "v02": lambda: _build_plan_v02(cache, n_samples=v02_samples),
        "fl05c": lambda: _build_plan_fl05c(cache, n_samples=fl05c_samples),
        "cb09a": lambda: _build_plan_cb09a(cache, n_runs=cb09a_runs),
        "cb09b": lambda: _build_plan_cb09b(cache, n_runs=cb09b_runs),
    }

    entries: list[dict[str, Any]] = []
    common_platform: dict[str, Any] | None = None

    for key in episodes:
        if key not in builders:
            raise ValueError(f"Unknown episode key {key!r}; expected one of {EPISODE_ORDER}")
        print(f"[H-07] Running MuJoCo Halo pipeline: {key} ...", flush=True)
        plan = builders[key]()
        _check_no_forbidden_captions(plan)
        mp4_path = out_dir / plan.filename
        print(
            f"[H-07] Encoding {plan.filename} ({width}x{height} @ {fps} fps, "
            f"{plan.segments[-1].end_s:.1f}s) ...",
            flush=True,
        )
        vid_meta = _encode_episode_mp4(plan, mp4_path, width=width, height=height, fps=fps, crf=crf)
        print(
            f"[H-07] Done {plan.filename}: {vid_meta["size_bytes"]:,} B, "
            f"{vid_meta["frame_count"]} frames, {vid_meta["duration_s"]}s, {vid_meta["sha256"][:20]}...",
            flush=True,
        )

        platform_dict = plan.platform.model_dump(mode="json")
        if common_platform is None:
            common_platform = platform_dict

        if storage_mode == "github_release":
            download_url = f"https://github.com/{repo_slug}/releases/download/{release_tag}/{plan.filename}"
            committed_path = None
        else:
            download_url = None
            committed_path = mp4_path.relative_to(REPO_ROOT).as_posix()

        entries.append(
            {
                "key": plan.key,
                "episode_id": plan.episode_id,
                "title_ko": plan.title_ko,
                "filename": plan.filename,
                "storage_mode": storage_mode,
                "release_tag": release_tag if storage_mode == "github_release" else None,
                "asset_url": download_url,
                "committed_path": committed_path,
                "sha256": vid_meta["sha256"],
                "size_bytes": vid_meta["size_bytes"],
                "width": vid_meta["width"],
                "height": vid_meta["height"],
                "fps": vid_meta["fps"],
                "codec": vid_meta["codec"],
                "frame_count": vid_meta["frame_count"],
                "duration_s": vid_meta["duration_s"],
                "is_combat": plan.is_combat,
                "safety_disclaimer": plan.safety_disclaimer,
                "seed": plan.seed,
                "n_samples": plan.n_samples,
                "sim_duration_s": plan.sim_duration_s,
                "timestep_s": plan.timestep_s,
                "platform_tag": platform_dict,
                "platform_summary": plan.platform_summary,
                "run_hashes": {
                    "trajectory_hashes": dict(plan.trajectory_hashes),
                    "frames_digests": dict(plan.frames_digests),
                    "halo_manifest_hash": plan.manifest_hash,
                },
                "verdict_summary": dict(plan.verdict_summary),
                "segments": [
                    {
                        "id": s.segment_id,
                        "label_ko": s.label_ko,
                        "start_s": s.start_s,
                        "end_s": s.end_s,
                        "duration_s": s.duration_s,
                        "caption_count": len(s.captions),
                        "captions": [{"role": r, "text": t} for r, t in s.captions],
                    }
                    for s in plan.segments
                ],
                "credits": list(plan.credits_lines),
                "honesty_labels": list(plan.honesty_labels),
                "verification": {
                    "passed": plan.verification_passed,
                    "notice": plan.verification_notice,
                },
                "share_urls": dict(plan.share_urls),
                "timings_s": {
                    "bundle_build_wall_s": plan.bundle_build_wall_s,
                    "encode_wall_s": vid_meta["encode_wall_s"],
                },
            }
        )

    manifest: dict[str, Any] = {
        "schema_version": MANIFEST_SCHEMA_VERSION,
        "issue": "H-07",
        "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "generator": "tools/media/render_halo_demos.py",
        "storage": {
            "mode": storage_mode,
            "release_tag": release_tag if storage_mode == "github_release" else None,
            "release_url": (
                f"https://github.com/{repo_slug}/releases/tag/{release_tag}"
                if storage_mode == "github_release"
                else None
            ),
            "rationale": (
                "저장소에 Git LFS나 .mp4 바이너리 저장 규칙이 없어(.gitattributes 없음) "
                "Git 이력 비대화를 막기 위해 5개 실측 H.264 mp4 에셋을 GitHub Release "
                f"`{release_tag}`에 업로드하고, 저장소에는 검증 가능한 매니페스트"
                "(sha256·길이·프레임 수·H1 플랫폼 태그·실행 해시·URL)만 커밋한다."
                if storage_mode == "github_release"
                else "MP4 파일이 저장소에 직접 커밋되었다."
            ),
        },
        "constraints": {
            "max_width": MAX_WIDTH,
            "max_height": MAX_HEIGHT,
            "max_duration_s": MAX_DURATION_S,
            "max_bytes_per_video": MAX_BYTES_PER_VIDEO,
        },
        "platform_tag": common_platform,
        "v5_credits_source": {
            "ledger": "assets/LEDGER.csv",
            "credits": "CREDITS.md",
            "pyav_license_decision": "docs/decisions/pyav-license.md",
            "note": (
                "영상 인코딩에 개발 환경의 PyAV 18.1.0(번들 FFmpeg/libx264)을 오프라인 도구 "
                "`tools/media/render_halo_demos.py`에서만 사용했다. 제품 배포물에는 번들하지 않는다(I-01c #490)."
            ),
        },
        "episodes": entries,
    }

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[H-07] Wrote manifest to {manifest_path}", flush=True)
    return manifest


def render_space_demos(
    *,
    out_dir: Path,
    manifest_path: Path,
    episodes: Sequence[str] = SPACE_EPISODE_ORDER,
    storage_mode: str = "github_release",
    release_tag: str = SPACE_RELEASE_TAG,
    repo_slug: str = DEFAULT_REPO_SLUG,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
    append_manifest: bool = True,
) -> dict[str, Any]:
    """Render SP-06 space demos from live SP-01/SP-02/SP-03 runs, emit trajectory JSONs, and update manifest."""
    import sys

    media_dir = str(Path(__file__).resolve().parent)
    if media_dir not in sys.path:
        sys.path.insert(0, media_dir)
    from space_cameras import serialize_camera_preset
    from space_halo_builders import SPACE_BUILDERS, write_space_trajectory_json

    space_entries: list[dict[str, Any]] = []
    for key in episodes:
        if key not in SPACE_BUILDERS:
            raise ValueError(f"Unknown space episode key {key!r}; expected one of {SPACE_EPISODE_ORDER}")
        print(f"[SP-06] Running space simulation pipeline: {key} ...", flush=True)
        plan = SPACE_BUILDERS[key]()
        _check_no_forbidden_captions(plan)
        traj_out = write_space_trajectory_json(plan, repo_root=REPO_ROOT)
        print(f"[SP-06] Wrote trajectory JSON: {traj_out.relative_to(REPO_ROOT).as_posix()}", flush=True)

        mp4_path = out_dir / plan.filename
        print(
            f"[SP-06] Encoding {plan.filename} ({width}x{height} @ {fps} fps, "
            f"{plan.segments[-1].end_s:.1f}s) ...",
            flush=True,
        )
        vid_meta = _encode_space_episode_mp4(plan, mp4_path, width=width, height=height, fps=fps, crf=crf)
        print(
            f"[SP-06] Done {plan.filename}: {vid_meta['size_bytes']:,} B, "
            f"{vid_meta['frame_count']} frames, {vid_meta['duration_s']}s, {vid_meta['sha256'][:20]}...",
            flush=True,
        )

        platform_dict = plan.platform.model_dump(mode="json")
        if storage_mode == "github_release":
            download_url = f"https://github.com/{repo_slug}/releases/download/{release_tag}/{plan.filename}"
            committed_path = None
        else:
            download_url = None
            committed_path = mp4_path.relative_to(REPO_ROOT).as_posix()

        space_entries.append(
            {
                "key": plan.key,
                "episode_id": plan.episode_id,
                "title_ko": plan.title_ko,
                "filename": plan.filename,
                "storage_mode": storage_mode,
                "release_tag": release_tag if storage_mode == "github_release" else None,
                "asset_url": download_url,
                "committed_path": committed_path,
                "sha256": vid_meta["sha256"],
                "size_bytes": vid_meta["size_bytes"],
                "width": vid_meta["width"],
                "height": vid_meta["height"],
                "fps": vid_meta["fps"],
                "codec": vid_meta["codec"],
                "frame_count": vid_meta["frame_count"],
                "duration_s": vid_meta["duration_s"],
                "is_combat": False,
                "safety_disclaimer": None,
                "seed": plan.seed,
                "n_samples": plan.n_samples,
                "sim_duration_s": plan.sim_duration_s,
                "timestep_s": plan.timestep_s,
                "platform_tag": platform_dict,
                "platform_summary": plan.platform_summary,
                "run_hashes": {
                    "trajectory_hashes": dict(plan.trajectory_hashes),
                    "frames_digests": dict(plan.frames_digests),
                    "halo_manifest_hash": plan.manifest_hash,
                },
                "verdict_summary": dict(plan.verdict_summary),
                "camera_presets": [serialize_camera_preset(p) for p in plan.camera_presets],
                "trajectory_json": plan.trajectory_json_path,
                "segments": [
                    {
                        "id": s.segment_id,
                        "label_ko": s.label_ko,
                        "start_s": s.start_s,
                        "end_s": s.end_s,
                        "duration_s": s.duration_s,
                        "caption_count": len(s.captions),
                        "captions": [{"role": r, "text": t} for r, t in s.captions],
                    }
                    for s in plan.segments
                ],
                "credits": list(plan.credits_lines),
                "honesty_labels": list(plan.honesty_labels),
                "verification": {
                    "passed": plan.verification_passed,
                    "notice": plan.verification_notice,
                },
                "share_urls": dict(plan.share_urls),
                "timings_s": {
                    "bundle_build_wall_s": plan.bundle_build_wall_s,
                    "encode_wall_s": vid_meta["encode_wall_s"],
                },
            }
        )

    if append_manifest and manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        kept = [ep for ep in manifest.get("episodes", []) if ep.get("key") not in set(SPACE_EPISODE_ORDER)]
        manifest["episodes"] = [*kept, *space_entries]
        manifest["space_storage"] = {
            "mode": storage_mode,
            "issue": "SP-06",
            "release_tag": release_tag if storage_mode == "github_release" else None,
            "release_url": (
                f"https://github.com/{repo_slug}/releases/tag/{release_tag}"
                if storage_mode == "github_release"
                else None
            ),
            "trajectories_dir": "design/exports/halo/space-trajectories",
            "rationale": (
                f"SP-06 우주·물로켓 데모 3편 실측 H.264 mp4 에셋을 별도 GitHub Release `{release_tag}`에 업로드하고, "
                "기존 H-07 5편 에셋(`halo-demos-v1`)은 그대로 보존한다. 공유 플레이 페이지 리플레이용 궤적 JSON과 "
                "검증 가능한 sha256·H1 플랫폼 태그·V4 궤적 해시는 저장소에 커밋한다."
            ),
        }
    else:
        manifest = {
            "schema_version": MANIFEST_SCHEMA_VERSION,
            "issue": "H-07",
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "generator": "tools/media/render_halo_demos.py",
            "episodes": space_entries,
        }

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[SP-06] Updated manifest at {manifest_path} ({len(manifest['episodes'])} episodes total)", flush=True)
    return manifest




def _encode_fracture_episode_mp4(
    plan: Any,
    out_path: Path,
    *,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
) -> dict[str, Any]:
    """Encode one FR-04 fracture Halo demo into H.264 MP4 via PyAV and inspect back."""
    import sys
    import av  # Lazy local import; tools/media is outside packages/*/src (I-01c guard)

    media_dir = str(Path(__file__).resolve().parent)
    if media_dir not in sys.path:
        sys.path.insert(0, media_dir)
    from fracture_halo_builders import compose_fracture_episode_frame

    fonts = FontCache()
    total_duration_s = float(plan.segments[-1].end_s)
    if total_duration_s > MAX_DURATION_S + 1e-6:
        raise ValueError(f"{plan.key}: total_duration_s={total_duration_s} exceeds {MAX_DURATION_S} s")

    total_frames = int(round(total_duration_s * fps))
    preview_frame_idx = int(round(float(plan.preview_time_s) * fps))
    out_path.parent.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()

    with av.open(str(out_path), mode="w", format="mp4") as container:
        stream = container.add_stream("libx264", rate=fps)
        stream.width = width
        stream.height = height
        stream.pix_fmt = "yuv420p"
        stream.options = {
            "crf": str(crf),
            "preset": "medium",
            "movflags": "+faststart",
            "profile": "high",
        }
        static_cache: dict[str, np.ndarray] = {}
        for i in range(total_frames):
            video_t = i / float(fps)
            active_seg_id = plan.segments[-1].segment_id
            for s_spec in plan.segments:
                if s_spec.start_s <= video_t < s_spec.end_s:
                    active_seg_id = s_spec.segment_id
                    break
            if active_seg_id in ("verdict_reveal", "end_card") and active_seg_id in static_cache:
                arr = static_cache[active_seg_id]
            else:
                img = compose_fracture_episode_frame(
                    plan,
                    video_t=video_t,
                    width=width,
                    height=height,
                    fonts=fonts,
                    planet_themes=PLANET_THEMES,
                    draw_wrapped_lines=_draw_wrapped_lines,
                    role_color=_role_color,
                )
                arr = np.asarray(img, dtype=np.uint8)
                if active_seg_id in ("verdict_reveal", "end_card"):
                    static_cache[active_seg_id] = arr
            if os.environ.get("KINETRA_SAVE_PREVIEWS_DIR") and i == preview_frame_idx:
                pdir = Path(os.environ["KINETRA_SAVE_PREVIEWS_DIR"])
                pdir.mkdir(parents=True, exist_ok=True)
                Image.fromarray(arr, mode="RGB").save(pdir / plan.preview_filename)
            vframe = av.VideoFrame.from_ndarray(arr, format="rgb24")
            for pkt in stream.encode(vframe):
                container.mux(pkt)
        for pkt in stream.encode():
            container.mux(pkt)

    encode_wall_s = time.perf_counter() - t0
    raw_bytes = out_path.read_bytes()
    size_bytes = len(raw_bytes)
    sha256 = "sha256:" + hashlib.sha256(raw_bytes).hexdigest()

    with av.open(str(out_path), mode="r") as probe:
        vs = probe.streams.video[0]
        actual_w = int(vs.width)
        actual_h = int(vs.height)
        codec_name = str(vs.codec_context.name)
        actual_frames = sum(1 for _ in probe.decode(video=0))
        actual_duration_s = (
            round(float(probe.duration) / 1_000_000.0, 4)
            if probe.duration is not None
            else round(actual_frames / float(fps), 4)
        )

    max_bytes_limit = MAX_BYTES_PER_VIDEO if plan.key in PHYSIKA_EPISODE_ORDER else FRACTURE_MAX_BYTES_PER_VIDEO
    if size_bytes > max_bytes_limit:
        raise RuntimeError(
            f"{plan.key}: encoded MP4 {size_bytes} B exceeds limit {max_bytes_limit} B"
        )
    if actual_w > MAX_WIDTH or actual_h > MAX_HEIGHT:
        raise RuntimeError(f"{plan.key}: encoded dimensions {actual_w}x{actual_h} exceed {MAX_WIDTH}x{MAX_HEIGHT}")
    if actual_duration_s > MAX_DURATION_S + 0.05:
        raise RuntimeError(f"{plan.key}: encoded duration {actual_duration_s}s exceeds {MAX_DURATION_S}s")

    return {
        "filename": plan.filename,
        "sha256": sha256,
        "size_bytes": size_bytes,
        "width": actual_w,
        "height": actual_h,
        "fps": fps,
        "codec": codec_name,
        "frame_count": actual_frames,
        "duration_s": actual_duration_s,
        "encode_wall_s": round(encode_wall_s, 3),
    }


def render_fracture_demos(
    *,
    out_dir: Path,
    manifest_path: Path,
    episodes: Sequence[str] = FRACTURE_EPISODE_ORDER,
    storage_mode: str = "github_release",
    release_tag: str = FRACTURE_RELEASE_TAG,
    repo_slug: str = DEFAULT_REPO_SLUG,
    width: int = DEFAULT_WIDTH,
    height: int = DEFAULT_HEIGHT,
    fps: int = DEFAULT_FPS,
    crf: int = 24,
    append_manifest: bool = True,
) -> dict[str, Any]:
    """Render FR-04 fracture & dent demos from live FR-01 MuJoCo runs and append to manifest."""
    import sys

    media_dir = str(Path(__file__).resolve().parent)
    if media_dir not in sys.path:
        sys.path.insert(0, media_dir)
    from fracture_halo_builders import FRACTURE_BUILDERS

    fracture_entries: list[dict[str, Any]] = []
    for key in episodes:
        if key not in FRACTURE_BUILDERS:
            raise ValueError(
                f"Unknown fracture episode key {key!r}; expected one of {(*FRACTURE_EPISODE_ORDER, *PHYSIKA_EPISODE_ORDER)}"
            )
        tag_lbl = "PH-02" if key in PHYSIKA_EPISODE_ORDER else "FR-04"
        print(f"[{tag_lbl}] Running fracture pipeline: {key} ...", flush=True)
        plan = FRACTURE_BUILDERS[key]()
        _check_no_forbidden_captions(plan)

        mp4_path = out_dir / plan.filename
        print(
            f"[FR-04] Encoding {plan.filename} ({width}x{height} @ {fps} fps, "
            f"{plan.segments[-1].end_s:.1f}s) ...",
            flush=True,
        )
        vid_meta = _encode_fracture_episode_mp4(plan, mp4_path, width=width, height=height, fps=fps, crf=crf)
        print(
            f"[FR-04] Done {plan.filename}: {vid_meta['size_bytes']:,} B, "
            f"{vid_meta['frame_count']} frames, {vid_meta['duration_s']}s, {vid_meta['sha256'][:20]}...",
            flush=True,
        )

        platform_dict = plan.platform.model_dump(mode="json")
        if storage_mode == "github_release":
            download_url = f"https://github.com/{repo_slug}/releases/download/{release_tag}/{plan.filename}"
            committed_path = None
        else:
            download_url = None
            committed_path = mp4_path.relative_to(REPO_ROOT).as_posix()

        entry: dict[str, Any] = {
            "key": plan.key,
            "episode_id": plan.episode_id,
            "title_ko": plan.title_ko,
            "filename": plan.filename,
            "storage_mode": storage_mode,
            "release_tag": release_tag if storage_mode == "github_release" else None,
            "asset_url": download_url,
            "committed_path": committed_path,
            "sha256": vid_meta["sha256"],
            "size_bytes": vid_meta["size_bytes"],
            "width": vid_meta["width"],
            "height": vid_meta["height"],
            "fps": vid_meta["fps"],
            "codec": vid_meta["codec"],
            "frame_count": vid_meta["frame_count"],
            "duration_s": vid_meta["duration_s"],
            "is_combat": plan.is_combat,
            "safety_disclaimer": plan.safety_disclaimer,
            "export_policy": plan.export_policy,
            "seed": plan.seed,
            "n_samples": plan.n_samples,
            "sim_duration_s": plan.sim_duration_s,
            "timestep_s": plan.timestep_s,
            "platform_tag": platform_dict,
            "platform_summary": plan.platform_summary,
            "run_hashes": {
                "trajectory_hashes": dict(plan.trajectory_hashes),
                "frames_digests": dict(plan.frames_digests),
                "halo_manifest_hash": plan.manifest_hash,
            },
            "verdict_summary": dict(plan.verdict_summary),
            "segments": [
                {
                    "id": s.segment_id,
                    "label_ko": s.label_ko,
                    "start_s": s.start_s,
                    "end_s": s.end_s,
                    "duration_s": s.duration_s,
                    "caption_count": len(s.captions),
                    "captions": [{"role": r, "text": t} for r, t in s.captions],
                }
                for s in plan.segments
            ],
            "credits": list(plan.credits_lines),
            "honesty_labels": list(plan.honesty_labels),
            "verification": {
                "passed": plan.verification_passed,
                "notice": plan.verification_notice,
            },
            "share_urls": dict(plan.share_urls),
            "timings_s": {
                "bundle_build_wall_s": plan.bundle_build_wall_s,
                "encode_wall_s": vid_meta["encode_wall_s"],
            },
        }
        fracture_entries.append(entry)

    if append_manifest and manifest_path.is_file():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        replaced_keys = set(episodes)
        kept = [ep for ep in manifest.get("episodes", []) if ep.get("key") not in replaced_keys]
        manifest["episodes"] = [*kept, *fracture_entries]
        if any(k in FRACTURE_EPISODE_ORDER for k in episodes) or "fracture_storage" not in manifest:
            manifest["fracture_storage"] = {
                "mode": storage_mode,
                "issue": "FR-04",
                "release_tag": release_tag if storage_mode == "github_release" else None,
                "release_url": (
                    f"https://github.com/{repo_slug}/releases/tag/{release_tag}"
                    if storage_mode == "github_release"
                    else None
                ),
                "rationale": (
                    f"FR-04 파괴·변형 데모 2편 실측 H.264 mp4 에셋을 별도 GitHub Release `{release_tag}`에 업로드하고, "
                    "기존 H-07 5편(`halo-demos-v1`) 및 SP-06 3편(`halo-demos-space-v1`) 에셋은 그대로 보존한다. "
                    "검증 가능한 sha256·H1 플랫폼 태그·V4 궤적 해시만 저장소 매니페스트에 기록한다."
                ),
            }
    else:
        manifest = {
            "schema_version": MANIFEST_SCHEMA_VERSION,
            "issue": "H-07",
            "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "generator": "tools/media/render_halo_demos.py",
            "episodes": fracture_entries,
        }

    manifest_path.parent.mkdir(parents=True, exist_ok=True)
    manifest_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"[FR-04] Updated manifest at {manifest_path} ({len(manifest['episodes'])} episodes total)", flush=True)
    return manifest


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Render H-07 and SP-06 Halo demo MP4 videos from live engine runs.")
    ap.add_argument(
        "--out-dir",
        type=Path,
        default=Path("/tmp/halo-demos-v1"),
        help="Directory to write rendered .mp4 files (default: /tmp/halo-demos-v1).",
    )
    ap.add_argument(
        "--manifest",
        type=Path,
        default=DEFAULT_MANIFEST_PATH,
        help=f"Output manifest JSON path (default: {DEFAULT_MANIFEST_PATH}).",
    )
    ap.add_argument(
        "--episodes",
        nargs="+",
        choices=ALL_EPISODE_ORDER,
        default=list(EPISODE_ORDER),
        help="Subset of episodes to render (default: H-07 5; use --space-only or sp06_* for SP-06).",
    )
    ap.add_argument("--width", type=int, default=DEFAULT_WIDTH)
    ap.add_argument("--height", type=int, default=DEFAULT_HEIGHT)
    ap.add_argument("--fps", type=int, default=DEFAULT_FPS)
    ap.add_argument("--crf", type=int, default=24)
    ap.add_argument("--storage-mode", choices=("github_release", "repo_committed"), default="github_release")
    ap.add_argument("--release-tag", default=DEFAULT_RELEASE_TAG)
    ap.add_argument("--repo-slug", default=DEFAULT_REPO_SLUG)
    ap.add_argument(
        "--space-only",
        action="store_true",
        help="Render only the 3 SP-06 space demos and append them to the existing manifest (preserving H-07 5).",
    )
    ap.add_argument(
        "--fracture-only",
        action="store_true",
        help="Render only the 2 FR-04 fracture demos and append them to the existing manifest (preserving H-07 5 + SP-06 3).",
    )
    ap.add_argument(
        "--physika-only",
        action="store_true",
        help="Render only the PH-02 Physika 216-piece 3-planet tower demo and append it (preserving existing 10 episodes).",
    )
    return ap.parse_args(argv)


def main(argv: Sequence[str] | None = None) -> int:
    args = parse_args(argv)
    if args.space_only:
        tag = SPACE_RELEASE_TAG if args.release_tag == DEFAULT_RELEASE_TAG else args.release_tag
        out_dir = Path("/tmp/halo-demos-space-v1") if args.out_dir == Path("/tmp/halo-demos-v1") else args.out_dir
        render_space_demos(
            out_dir=out_dir,
            manifest_path=args.manifest,
            episodes=SPACE_EPISODE_ORDER,
            storage_mode=args.storage_mode,
            release_tag=tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
            append_manifest=True,
        )
        return 0

    if args.fracture_only:
        tag = FRACTURE_RELEASE_TAG if args.release_tag == DEFAULT_RELEASE_TAG else args.release_tag
        out_dir = Path("/tmp/halo-demos-fracture-v1") if args.out_dir == Path("/tmp/halo-demos-v1") else args.out_dir
        render_fracture_demos(
            out_dir=out_dir,
            manifest_path=args.manifest,
            episodes=FRACTURE_EPISODE_ORDER,
            storage_mode=args.storage_mode,
            release_tag=tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
            append_manifest=True,
        )
        return 0

    if args.physika_only:
        tag = FRACTURE_RELEASE_TAG if args.release_tag == DEFAULT_RELEASE_TAG else args.release_tag
        out_dir = Path("/tmp/halo-demos-fracture-v1") if args.out_dir == Path("/tmp/halo-demos-v1") else args.out_dir
        render_fracture_demos(
            out_dir=out_dir,
            manifest_path=args.manifest,
            episodes=PHYSIKA_EPISODE_ORDER,
            storage_mode=args.storage_mode,
            release_tag=tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
            append_manifest=True,
        )
        return 0

    h07_eps = [e for e in args.episodes if e in EPISODE_ORDER]
    sp06_eps = [e for e in args.episodes if e in SPACE_EPISODE_ORDER]
    fr04_eps = [e for e in args.episodes if e in (*FRACTURE_EPISODE_ORDER, *PHYSIKA_EPISODE_ORDER)]
    if h07_eps:
        render_all_demos(
            out_dir=args.out_dir,
            manifest_path=args.manifest,
            episodes=h07_eps,
            storage_mode=args.storage_mode,
            release_tag=args.release_tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
        )
    if sp06_eps:
        tag = SPACE_RELEASE_TAG if args.release_tag == DEFAULT_RELEASE_TAG else args.release_tag
        render_space_demos(
            out_dir=args.out_dir,
            manifest_path=args.manifest,
            episodes=sp06_eps,
            storage_mode=args.storage_mode,
            release_tag=tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
            append_manifest=True,
        )
    if fr04_eps:
        tag = FRACTURE_RELEASE_TAG if args.release_tag == DEFAULT_RELEASE_TAG else args.release_tag
        render_fracture_demos(
            out_dir=args.out_dir,
            manifest_path=args.manifest,
            episodes=fr04_eps,
            storage_mode=args.storage_mode,
            release_tag=tag,
            repo_slug=args.repo_slug,
            width=args.width,
            height=args.height,
            fps=args.fps,
            crf=args.crf,
            append_manifest=True,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
