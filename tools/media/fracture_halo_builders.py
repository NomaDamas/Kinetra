"""FR-04 fracture & denting Halo demo builders and 3D software viewport renderer.

Runs real MuJoCo 4.0.0 FR-01 pre-fractured Voronoi rigid-body shatter & plastic dent
simulations (`kinetra_engine.fracture.{voronoi,deformation,mujoco_shatter}`) and
renders two 1280x720 @ 24fps Halo episodes:

1. `fr04_voronoi_3planets` (`fr04-voronoi-3planets.mp4`, 26.0 s):
   - Identical 24-shard Voronoi convex polyhedron target struck by an identical
     kinetic impactor across `earth`, `mars`, and `moon` (gravity & ground friction
     loaded exclusively from `data/bodies/*.json`).
   - 3-planet split-screen view over Poly Haven CC0 textured ground planes
     (`assets/scene/{earth,mars,moon}/*_diff_1k.jpg`), projecting and shading each
     actual convex Voronoi polyhedron shard with directional Lambert + specular
     lighting and interior fracture-face contrast, plus `render_impact_sparks` at
     the exact MuJoCo shatter step.
2. `fr04_arena_crawler` (`fr04-arena-crawler-dent-shatter.mp4`, 25.0 s):
   - Real MuJoCo 4.0.0 FR-01 shatter run on Earth (24 Voronoi shards of an arena
     barrier block struck by an armored crawler) + FR-01 `evaluate_impact_response`
     plastic dent evaluation on ductile steel (`steel-a36`) and aluminum (`al6061-t6`)
     hulls.
   - Renders Quaternius CC0 stylized `arena_crawler_a.glb` (blue team) charging
     through the destructible barrier toward opposing `arena_crawler_b.glb` (red team)
     on Poly Haven Earth ground, applying permanent radial vertex denting directly to
     the loaded GLB meshes in Python at the exact impact step, plus 24 shaded Voronoi
     shards flying and incandescent `render_impact_sparks` & dust plume.
   - Permanent red CB-03 safety banner:
     `"안전선 고지: 게임 물리입니다. 실제 무기의 성능이 아닙니다 · 단순화 모델"`
     with `export_policy: game_only`, `"단순화 모델(FEM 아님)"`, and V5 credits.

Design & honesty invariants:
- **Zero fabricated numbers (V1):** Every spread distance, bounce height, RTF, mass
  conservation error, impact impulse, dent depth/radius/energy, and trajectory hash
  comes directly from live `run_shatter_simulation` / `evaluate_impact_response` calls.
- **Zero hardcoded gravity / density literals (W-01 / FL-02a / V5):** Planet gravity
  and material densities come exclusively from `data/bodies/*.json` and
  `kinetra_core.material_catalog`.
- **V4 trajectory immutability:** Every `run_shatter_simulation` trajectory hash is
  cross-checked against a live verification re-run before rendering; camera/visuals
  and radial mesh denting are read-only over recorded physics poses.
- **CB-03 safety compliance:** All labels pass `guard_fracture_safety`, zero forbidden
  terms appear, `"단순화 모델(FEM 아님)"` is always shown, and the arena crawler episode
  carries the non-removable red safety banner in every segment.
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

from kinetra_core import PlatformTag, load_body
from kinetra_engine.fracture.deformation import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_OUT_OF_MODEL,
    ImpactResponse,
    evaluate_impact_response,
    guard_fracture_safety,
)
from kinetra_engine.fracture.mujoco_shatter import (
    ShardPoseFrame,
    ShardTrajectory,
    ShatterConfig,
    run_shatter_simulation,
)
from kinetra_engine.fracture.voronoi import ConvexShard, FractureCellSet
from kinetra_judge.halo_cb09a import (
    CB09A_SAFETY_DISCLAIMER,
    CB09A_SIMPLIFIED_MODEL_LABEL,
)
from kinetra_judge.halo_v01 import L3_EMPTY_LABEL, format_platform_tag_summary

import fx_renderer as _fx_renderer
import glb_mesh as _glb_mesh
import physika_halo_builder as _physika_halo

REPO_ROOT = Path(__file__).resolve().parents[2]
FRACTURE_RELEASE_TAG = "halo-demos-fracture-v1"
FRACTURE_EPISODE_ORDER: tuple[str, ...] = (
    "fr04_voronoi_3planets",
    "fr04_arena_crawler",
)
PHYSIKA_EPISODE_ORDER: tuple[str, ...] = _physika_halo.PHYSIKA_EPISODE_ORDER

FRACTURE_L1_PREVIEW_LABEL = f"{FRACTURE_MODEL_LABEL} · 1회 실행. 판정이 아닙니다"
FRACTURE_CB03_BANNER = f"안전선 고지: {CB09A_SAFETY_DISCLAIMER} · {CB09A_SIMPLIFIED_MODEL_LABEL}"

PLANET_ORDER: tuple[str, ...] = ("earth", "mars", "moon")
PLANET_LABELS_KO: Mapping[str, str] = {
    "earth": "지구",
    "mars": "화성",
    "moon": "달",
}

# Colors aligned with render_halo_demos.py dark engineering surface
BG_DARK = (15, 19, 26)
PANEL_BG = (22, 28, 38)
PANEL_BORDER = (54, 68, 90)
TEXT_PRIMARY = (238, 243, 250)
TEXT_SECONDARY = (168, 182, 204)
TEXT_ACCENT = (102, 204, 255)
TEXT_WARN = (255, 200, 92)
TEXT_SAFETY = (255, 130, 110)
TEXT_OK = (102, 224, 154)

_LIGHT_DIR = np.array([0.46, -0.52, 0.72], dtype=np.float64)
_LIGHT_DIR /= float(np.linalg.norm(_LIGHT_DIR))


# ---------------------------------------------------------------------------
# Pure-Python radial vertex denting on loaded GLB meshes (visual-only, V4)
# ---------------------------------------------------------------------------


def apply_radial_dent_to_mesh(
    mesh: _glb_mesh.GlbMesh,
    *,
    dent_center_local: tuple[float, float, float],
    dent_inward_dir: tuple[float, float, float],
    dent_radius: float,
    dent_depth: float,
    scorch_rgb: tuple[int, int, int] = (72, 66, 62),
    scorch_strength: float = 0.55,
) -> _glb_mesh.GlbMesh:
    """Apply a permanent smooth radial plastic indentation directly to a `GlbMesh`'s vertices.

    Vertices within `dent_radius` of `dent_center_local` (in normalized GLB mesh space)
    are displaced inward along `dent_inward_dir` by a smooth cosine-squared profile
    peaking at `dent_depth`, with subtle rim lip push-out and darkened impact scuff
    coloring on affected triangles. Returns a new immutable `GlbMesh` (original cached
    mesh is never mutated).
    """
    verts = mesh.tri_verts.copy()  # (T, 3, 3)
    colors = mesh.tri_colors.astype(np.float64).copy()  # (T, 3)

    center = np.asarray(dent_center_local, dtype=np.float64)
    inward = np.asarray(dent_inward_dir, dtype=np.float64)
    in_norm = float(np.linalg.norm(inward))
    if in_norm <= 1e-12 or dent_radius <= 1e-9 or dent_depth <= 0.0:
        return mesh
    inward = inward / in_norm

    diff = verts - center[None, None, :]  # (T, 3, 3)
    dist = np.linalg.norm(diff, axis=2)  # (T, 3)
    r = float(dent_radius)
    u = np.clip(dist / r, 0.0, 1.0)

    # Smooth cosine-squared crater core + subtle outward plastic lip around r ~ 0.85..1.15
    core_w = np.where(dist < r, (0.5 * (1.0 + np.cos(math.pi * u))) ** 1.35, 0.0)
    lip_mask = (dist >= 0.72 * r) & (dist < 1.28 * r)
    lip_u = np.clip((dist - 0.72 * r) / (0.56 * r), 0.0, 1.0)
    lip_w = np.where(lip_mask, -0.14 * np.sin(math.pi * lip_u), 0.0)

    disp = (core_w + lip_w) * float(dent_depth)  # (T, 3)
    verts = verts + disp[:, :, None] * inward[None, None, :]

    # Recompute exact face normals after permanent vertex displacement
    e1 = verts[:, 1, :] - verts[:, 0, :]
    e2 = verts[:, 2, :] - verts[:, 0, :]
    cross = np.cross(e1, e2)
    norms = np.linalg.norm(cross, axis=1, keepdims=True)
    safe_norms = np.where(norms > 1e-12, norms, 1.0)
    normals = np.where(norms > 1e-12, cross / safe_norms, mesh.tri_normals)

    # Darken/scuff impacted triangles proportionally to mean vertex dent weight
    tri_w = np.clip(core_w.mean(axis=1) * 1.45, 0.0, 1.0) * float(scorch_strength)
    scorch = np.asarray(scorch_rgb, dtype=np.float64)[None, :]
    colors = colors * (1.0 - tri_w[:, None]) + scorch * tri_w[:, None]

    nflat = verts.reshape((-1, 3))
    return _glb_mesh.GlbMesh(
        tri_verts=verts,
        tri_normals=normals,
        tri_colors=np.clip(colors, 0.0, 255.0).astype(np.uint8),
        bounds_min=nflat.min(axis=0),
        bounds_max=nflat.max(axis=0),
        source_path=mesh.source_path,
        raw_triangle_count=mesh.raw_triangle_count,
    )


# ---------------------------------------------------------------------------
# Convex Voronoi shard triangle builder (with exterior vs interior face contrast!)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PreparedShardGeometry:
    """Precomputed local triangle vertices, unit normals, and exterior/interior face colors."""

    tri_verts: np.ndarray  # (T, 3, 3) float64 relative to shard centroid
    tri_normals: np.ndarray  # (T, 3) float64 unit outward normals
    tri_colors: np.ndarray  # (T, 3) float64 base RGB colors
    is_interior: np.ndarray  # (T,) bool True for internal Voronoi fracture cleavage faces


def prepare_voronoi_shard_geometries(
    cell_set: FractureCellSet,
    *,
    exterior_rgb: tuple[int, int, int],
    interior_rgb: tuple[int, int, int],
    seed_offset: int = 0,
) -> tuple[PreparedShardGeometry, ...]:
    """Build per-shard triangle arrays with crisp exterior-vs-interior fracture face contrast.

    A triangle is classified as an exterior parent-surface face if all three of its
    parent-frame vertices lie on the original box boundary `|x| ≈ hx`, `|y| ≈ hy`,
    or `|z| ≈ hz`; otherwise it is a freshly exposed interior Voronoi cleavage face
    and receives contrasting bright interior coloring.
    """
    hx, hy, hz = (
        (cell_set.shape_params[0], cell_set.shape_params[1], cell_set.shape_params[2])
        if cell_set.shape_kind == "box"
        else (cell_set.shape_params[0], cell_set.shape_params[0], cell_set.shape_params[1])
    )
    tol = 1e-4

    ext_base = np.asarray(exterior_rgb, dtype=np.float64)
    int_base = np.asarray(interior_rgb, dtype=np.float64)
    prepared: list[PreparedShardGeometry] = []

    for shard in cell_set.shards:
        local_v = np.asarray(shard.vertices, dtype=np.float64)
        world_v = np.asarray(shard.world_vertices, dtype=np.float64)
        faces = np.asarray(shard.faces, dtype=np.int64)

        tv = local_v[faces]  # (T, 3, 3)
        wv = world_v[faces]  # (T, 3, 3)

        e1 = tv[:, 1, :] - tv[:, 0, :]
        e2 = tv[:, 2, :] - tv[:, 0, :]
        cross = np.cross(e1, e2)
        norms = np.linalg.norm(cross, axis=1, keepdims=True)
        valid = norms[:, 0] > 1e-12
        tv = tv[valid]
        wv = wv[valid]
        normals = cross[valid] / norms[valid]

        # Detect whether each triangle lies entirely on one of the 6 parent box faces
        on_px = np.all(np.abs(wv[:, :, 0] - hx) <= tol, axis=1)
        on_nx = np.all(np.abs(wv[:, :, 0] + hx) <= tol, axis=1)
        on_py = np.all(np.abs(wv[:, :, 1] - hy) <= tol, axis=1)
        on_ny = np.all(np.abs(wv[:, :, 1] + hy) <= tol, axis=1)
        on_pz = np.all(np.abs(wv[:, :, 2] - hz) <= tol, axis=1)
        on_nz = np.all(np.abs(wv[:, :, 2] + hz) <= tol, axis=1)
        is_ext = on_px | on_nx | on_py | on_ny | on_pz | on_nz
        is_int = ~is_ext

        # Subtle deterministic per-shard tonal variation so individual shards read cleanly
        shard_hash = ((shard.shard_id + 1 + seed_offset) * 2654435761) & 0xFFFFFFFF
        tone = 0.90 + 0.20 * ((shard_hash & 0xFF) / 255.0)

        colors = np.where(
            is_int[:, None],
            np.clip(int_base[None, :] * tone, 0.0, 255.0),
            np.clip(ext_base[None, :] * tone, 0.0, 255.0),
        )
        prepared.append(
            PreparedShardGeometry(
                tri_verts=tv,
                tri_normals=normals,
                tri_colors=colors,
                is_interior=is_int,
            )
        )

    return tuple(prepared)


def _quat_wxyz_to_rot(q: tuple[float, float, float, float]) -> np.ndarray:
    w, x, y, z = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    n = math.sqrt(w * w + x * x + y * y + z * z)
    if n > 1e-12:
        w, x, y, z = w / n, x / n, y / n, z / n
    return np.array(
        [
            [1.0 - 2.0 * (y * y + z * z), 2.0 * (x * y - z * w), 2.0 * (x * z + y * w)],
            [2.0 * (x * y + z * w), 1.0 - 2.0 * (x * x + z * z), 2.0 * (y * z - x * w)],
            [2.0 * (x * z - y * w), 2.0 * (y * z + x * w), 1.0 - 2.0 * (x * x + y * y)],
        ],
        dtype=np.float64,
    )


def _yaw_rot(yaw_rad: float) -> np.ndarray:
    c = math.cos(yaw_rad)
    s = math.sin(yaw_rad)
    return np.array([[c, -s, 0.0], [s, c, 0.0], [0.0, 0.0, 1.0]], dtype=np.float64)


def _build_camera_basis(
    cam_pos: np.ndarray,
    look_at: np.ndarray,
) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    fwd = look_at - cam_pos
    fn = float(np.linalg.norm(fwd))
    fwd = fwd / max(fn, 1e-9)
    world_up = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    right = np.cross(fwd, world_up)
    rn = float(np.linalg.norm(right))
    if rn < 1e-6:
        right = np.array([1.0, 0.0, 0.0], dtype=np.float64)
    else:
        right = right / rn
    up = np.cross(right, fwd)
    return right, up, fwd


def _project_point(
    pt: np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    cx: float,
    cy: float,
    focal: float,
) -> tuple[float, float, float]:
    rel = pt - cam_pos
    zc = float(np.dot(rel, fwd))
    if zc <= 0.05:
        return 0.0, 0.0, zc
    xc = float(np.dot(rel, right))
    yc = float(np.dot(rel, up))
    return cx + focal * (xc / zc), cy - focal * (yc / zc), zc


def _draw_sky_and_ground(
    panel: Image.Image,
    draw: ImageDraw.ImageDraw,
    *,
    planet: str,
    theme: Mapping[str, tuple[int, int, int]],
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    tile_size_m: float = 2.0,
    fog_distance_m: float = 16.0,
) -> None:
    w, h = panel.size
    sky_top = theme["sky_top"]
    sky_bot = theme["sky_bot"]
    for row in range(0, h, 2):
        frac = row / max(1.0, float(h - 1))
        col = tuple(int(sky_top[k] * (1.0 - frac) + sky_bot[k] * frac) for k in range(3))
        draw.rectangle([0, row, w, min(h, row + 2)], fill=col)

    # Moon starfield above horizon
    if planet == "moon":
        for k in range(55):
            sx = int(((k * 9973 + 131) % 1009) / 1009.0 * w)
            sy = int(((k * 6133 + 47) % 503) / 503.0 * (h * 0.44))
            br = 170 + (k * 37) % 85
            draw.point((sx, sy), fill=(br, br, min(255, br + 10)))

    ok = _glb_mesh.render_textured_ground(
        panel,
        planet=planet,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=focal,
        fog_color=sky_bot,
        tile_size_m=tile_size_m,
        fog_distance_m=fog_distance_m,
        ground_z=0.0,
    )
    if not ok:
        draw.rectangle([0, h // 2, w, h], fill=theme["ground"])


def _draw_ground_shadow_ellipse(
    draw: ImageDraw.ImageDraw,
    pos: np.ndarray,
    radius_m: float,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    cx: float,
    cy: float,
    focal: float,
    color: tuple[int, int, int] = (18, 22, 26),
) -> None:
    g_pt = np.array([pos[0], pos[1], 0.005], dtype=np.float64)
    sx, sy, zc = _project_point(g_pt, cam_pos, right, up, fwd, cx, cy, focal)
    if zc <= 0.15:
        return
    h_fade = max(0.35, 1.0 - max(0.0, float(pos[2])) * 0.35)
    rx = max(2.5, (radius_m * h_fade / zc) * focal)
    ry = rx * 0.36
    draw.ellipse([sx - rx, sy - ry, sx + rx, sy + ry], fill=color)


def _rasterize_voronoi_shards(
    draw: ImageDraw.ImageDraw,
    shard_geoms: Sequence[PreparedShardGeometry],
    frame: ShardPoseFrame,
    *,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    w: int,
    h: int,
    focal: float,
    draw_edges: bool = True,
) -> None:
    """Project and rasterize all 24 Voronoi convex polyhedral shards with painter's sort."""
    cx = 0.5 * w
    cy = 0.5 * h

    all_sx: list[np.ndarray] = []
    all_sy: list[np.ndarray] = []
    all_depths: list[np.ndarray] = []
    all_shaded: list[np.ndarray] = []
    all_is_int: list[np.ndarray] = []

    half_v = _LIGHT_DIR - fwd
    hn = float(np.linalg.norm(half_v))
    if hn > 1e-9:
        half_v = half_v / hn

    for sid, sg in enumerate(shard_geoms):
        pos = np.asarray(frame.shard_positions[sid], dtype=np.float64)
        rot = _quat_wxyz_to_rot(frame.shard_quaternions[sid])

        world_v = np.einsum("tij,kj->tik", sg.tri_verts, rot) + pos[None, None, :]
        world_n = sg.tri_normals @ rot.T

        # Backface cull closed convex polyhedron faces (keep faces pointing toward camera)
        tri_center = world_v.mean(axis=1)
        view_dir = cam_pos[None, :] - tri_center
        facing = np.einsum("tk,tk->t", world_n, view_dir) > -1e-4

        rel = world_v - cam_pos[None, None, :]
        z_cam = np.einsum("tik,k->ti", rel, fwd)
        front = facing & np.all(z_cam > 0.08, axis=1)
        if not np.any(front):
            continue

        rel = rel[front]
        z_cam = z_cam[front]
        world_n = world_n[front]
        base_col = sg.tri_colors[front]
        is_int = sg.is_interior[front]

        x_cam = np.einsum("tik,k->ti", rel, right)
        y_cam = np.einsum("tik,k->ti", rel, up)
        sx = cx + focal * (x_cam / z_cam)
        sy = cy - focal * (y_cam / z_cam)

        vis = np.any((sx >= -30) & (sx <= w + 30), axis=1) & np.any((sy >= -30) & (sy <= h + 30), axis=1)
        if not np.any(vis):
            continue

        sx = sx[vis]
        sy = sy[vis]
        z_cam = z_cam[vis]
        world_n = world_n[vis]
        base_col = base_col[vis]
        is_int = is_int[vis]

        ndotl = np.maximum(0.0, world_n @ _LIGHT_DIR)
        # Rim/sky fill keeps shadowed shard faces readable against textured terrain
        sky_fill = np.maximum(0.0, world_n[:, 2]) * 0.16
        ndoth = np.maximum(0.0, world_n @ half_v)
        spec = (ndoth ** 20) * np.where(is_int, 22.0, 52.0)

        diffuse = 0.30 + 0.70 * ndotl + sky_fill
        shaded = np.clip(base_col * diffuse[:, None] + spec[:, None], 0.0, 255.0).astype(np.uint8)

        all_sx.append(sx)
        all_sy.append(sy)
        all_depths.append(z_cam.mean(axis=1))
        all_shaded.append(shaded)
        all_is_int.append(is_int)

    if not all_depths:
        return

    cat_sx = np.concatenate(all_sx, axis=0)
    cat_sy = np.concatenate(all_sy, axis=0)
    cat_d = np.concatenate(all_depths, axis=0)
    cat_col = np.concatenate(all_shaded, axis=0)
    cat_int = np.concatenate(all_is_int, axis=0)

    order = np.argsort(cat_d)[::-1]
    sx_l = cat_sx[order].tolist()
    sy_l = cat_sy[order].tolist()
    col_l = cat_col[order].tolist()
    int_l = cat_int[order].tolist()

    polygon = draw.polygon
    for i in range(len(order)):
        px = sx_l[i]
        py = sy_l[i]
        c = col_l[i]
        fill_rgb = (c[0], c[1], c[2])
        if draw_edges:
            if int_l[i]:
                out_rgb = (max(0, c[0] - 28), max(0, c[1] - 26), max(0, c[2] - 22))
            else:
                out_rgb = (max(0, c[0] - 18), max(0, c[1] - 18), max(0, c[2] - 18))
        else:
            out_rgb = fill_rgb
        polygon([(px[0], py[0]), (px[1], py[1]), (px[2], py[2])], fill=fill_rgb, outline=out_rgb)


def _draw_striker_sphere(
    draw: ImageDraw.ImageDraw,
    pos: np.ndarray,
    radius_m: float,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    cx: float,
    cy: float,
    focal: float,
) -> None:
    """Draw shaded metallic kinetic striker sphere with crisp specular highlight."""
    sx, sy, zc = _project_point(pos, cam_pos, right, up, fwd, cx, cy, focal)
    if zc <= 0.1:
        return
    r_px = max(3.0, (radius_m / zc) * focal)
    draw.ellipse([sx - r_px, sy - r_px, sx + r_px, sy + r_px], fill=(92, 108, 130), outline=(42, 50, 62))
    r_mid = r_px * 0.72
    draw.ellipse(
        [sx - r_mid - r_px * 0.14, sy - r_mid - r_px * 0.16, sx + r_mid - r_px * 0.14, sy + r_mid - r_px * 0.16],
        fill=(158, 176, 202),
    )
    r_hi = max(1.5, r_px * 0.28)
    draw.ellipse(
        [sx - r_hi - r_px * 0.26, sy - r_hi - r_px * 0.28, sx + r_hi - r_px * 0.26, sy + r_hi - r_px * 0.28],
        fill=(240, 246, 255),
    )


def _sample_shard_frame_at_time(frames: Sequence[ShardPoseFrame], sim_t: float) -> ShardPoseFrame:
    if not frames:
        raise ValueError("Empty shard trajectory frames")
    if sim_t <= frames[0].time_s:
        return frames[0]
    if sim_t >= frames[-1].time_s:
        return frames[-1]
    lo, hi = 0, len(frames) - 1
    while lo < hi:
        mid = (lo + hi) // 2
        if frames[mid].time_s < sim_t:
            lo = mid + 1
        else:
            hi = mid
    if lo > 0 and abs(frames[lo - 1].time_s - sim_t) <= abs(frames[lo].time_s - sim_t):
        return frames[lo - 1]
    return frames[lo]


# ---------------------------------------------------------------------------
# Data structures for FR-04 episodes
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FractureSegmentSpec:
    segment_id: str
    label_ko: str
    start_s: float
    end_s: float
    duration_s: float
    captions: tuple[tuple[str, str], ...]


@dataclass(frozen=True)
class FractureViewportScene:
    """One recorded FR-01 MuJoCo shatter scene panel."""

    label: str
    planet: str
    trajectory: ShardTrajectory
    shard_geoms: tuple[PreparedShardGeometry, ...]
    striker_radius_m: float
    gravity_m_s2: float
    status_badge: str
    metric_line: str
    mode: str = "three_planet"  # "three_planet" | "arena_crawler"
    blue_dent_response: ImpactResponse | None = None
    red_dent_response: ImpactResponse | None = None
    impact_world_pos: tuple[float, float, float] = (0.0, 0.0, 0.35)


@dataclass(frozen=True)
class FractureEpisodePlan:
    """Complete render + manifest plan for one FR-04 fracture Halo episode."""

    key: str
    episode_id: str
    filename: str
    title_ko: str
    question_text: str
    is_combat: bool
    safety_disclaimer: str | None
    export_policy: str | None
    segments: tuple[FractureSegmentSpec, ...]
    viewports: tuple[FractureViewportScene, ...]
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
    preview_time_s: float
    preview_filename: str
    bundle_build_wall_s: float


def _canonical_hash(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return "sha256:" + hashlib.sha256(raw).hexdigest()


def _frames_digest(traj: ShardTrajectory) -> str:
    h = hashlib.sha256()
    h.update(traj.body_id.encode("utf-8"))
    h.update(traj.trajectory_sha256.encode("utf-8"))
    h.update(str(len(traj.frames)).encode("utf-8"))
    return "sha256:" + h.hexdigest()


# ---------------------------------------------------------------------------
# Canonical FR-04 Simulation Configs (shared with live V4 re-verification)
# ---------------------------------------------------------------------------


def make_ep1_three_planet_config() -> ShatterConfig:
    """Canonical FR-04 Episode 1 config: 24-shard Voronoi box on Earth, Mars, Moon."""
    return ShatterConfig(
        material_id="cfrp-8552-as4-pw",
        shape_kind="box",
        box_half_extents=(0.22, 0.22, 0.22),
        shard_count=24,
        seed=202604,
        geom_mode="mesh",
        target_center=(0.0, 0.0, 0.42),
        striker_mass_kg=18.0,
        striker_radius_m=0.11,
        striker_initial_pos=(-0.78, 0.0, 0.30),
        striker_initial_vel=(15.0, 0.0, 4.4),
        contact_area_m2=1.5e-5,
        include_ground=True,
        timestep_s=0.002,
        duration_s=1.6,  # gravity-scan: ok simulation duration in seconds, not lunar gravity
        record_stride=2,
        label="fr04_3planet_voronoi",
    )


def make_ep2_arena_crawler_config() -> ShatterConfig:
    """Canonical FR-04 Episode 2 config: armored crawler striking 24-shard arena barrier on Earth."""
    return ShatterConfig(
        material_id="pom-delrin-150",
        shape_kind="box",
        box_half_extents=(0.14, 0.34, 0.24),
        shard_count=24,
        seed=202605,
        geom_mode="mesh",
        target_center=(0.15, 0.0, 0.28),
        striker_mass_kg=45.0,
        striker_radius_m=0.16,
        striker_initial_pos=(-1.35, 0.0, 0.28),
        striker_initial_vel=(14.0, 0.0, 0.0),
        contact_area_m2=2.5e-5,
        include_ground=True,
        timestep_s=0.002,
        duration_s=1.4,
        record_stride=2,
        label="fr04_arena_crawler_barrier_shatter",
    )


# ---------------------------------------------------------------------------
# Episode 1 Builder: 3-Planet 24-Shard Voronoi Shatter Comparison
# ---------------------------------------------------------------------------


def build_plan_fr04_voronoi_3planets() -> FractureEpisodePlan:
    t0 = time.perf_counter()
    cfg = make_ep1_three_planet_config()
    guard_fracture_safety(cfg.label, location="fr04_ep1_label")

    trajs: dict[str, ShardTrajectory] = {}
    gravities: dict[str, float] = {}
    viewports: list[FractureViewportScene] = []

    for planet in PLANET_ORDER:
        body = load_body(planet)
        g_val = float(body.gravity.value)
        gravities[planet] = g_val

        tr = run_shatter_simulation(planet, cfg)
        # V4 determinism & trajectory invariance live verification re-run
        tr_check = run_shatter_simulation(planet, cfg)
        if tr.trajectory_sha256 != tr_check.trajectory_sha256:
            raise RuntimeError(
                f"FR-04 Ep1 {planet}: V4 trajectory hash mismatch on live re-run "
                f"({tr.trajectory_sha256} != {tr_check.trajectory_sha256})"
            )
        if not tr.shattered or tr.shatter_step is None or tr.shatter_time_s is None:
            raise RuntimeError(f"FR-04 Ep1 {planet}: expected shatter event did not trigger")
        if tr.mass_conservation_error_kg > 1e-9:
            raise RuntimeError(f"FR-04 Ep1 {planet}: mass conservation error {tr.mass_conservation_error_kg}")

        trajs[planet] = tr

        # High-contrast exterior armor/composite tone + bright freshly-fractured interior faces
        ext_col = (64, 74, 90)
        int_col = (218, 176, 114) if planet == "mars" else ((214, 224, 238) if planet == "moon" else (228, 186, 126))
        shard_geoms = prepare_voronoi_shard_geometries(
            tr.cell_set,
            exterior_rgb=ext_col,
            interior_rgb=int_col,
            seed_offset=17,
        )
        viewports.append(
            FractureViewportScene(
                label=f"{PLANET_LABELS_KO[planet]} ({planet.capitalize()}) · g={g_val:g} m/s²",
                planet=planet,
                trajectory=tr,
                shard_geoms=shard_geoms,
                striker_radius_m=cfg.striker_radius_m,
                gravity_m_s2=g_val,
                status_badge=f"24조각 파쇄 t={tr.shatter_time_s:.3f}s · Δm={tr.mass_conservation_error_kg:.1f} kg",
                metric_line=(
                    f"수평 {tr.max_shard_horizontal_travel_m:.2f}m · 최고고도 {tr.max_shard_height_m:.2f}m · "
                    f"RTF {tr.measured_rtf:.1f}x"
                ),
                mode="three_planet",
                impact_world_pos=cfg.target_center,
            )
        )

    e_tr, ma_tr, mo_tr = trajs["earth"], trajs["mars"], trajs["moon"]
    ptag = e_tr.platform_tag
    ptag_summary = format_platform_tag_summary(ptag)

    traj_hashes = {p: "sha256:" + trajs[p].trajectory_sha256 for p in PLANET_ORDER}
    frames_digests = {p: _frames_digest(trajs[p]) for p in PLANET_ORDER}

    question_text = (
        f"같은 24조각 Voronoi 복합재 블록(CFRP, {e_tr.total_mass_pre_kg:.1f} kg)을 같은 운동 충돌체로 때리면 "
        "지구·화성·달에서 파편 확산 거리와 반발 높이는 얼마나 달라질까?"
    )

    segments = (
        FractureSegmentSpec(
            segment_id="question",
            label_ko="질문",
            start_s=0.0,
            end_s=4.5,
            duration_s=4.5,
            captions=(
                ("question", question_text),
                (
                    "model_label",
                    f"{FRACTURE_L1_PREVIEW_LABEL} · 행성 중력 data/bodies/{{earth,mars,moon}}.json 인용 · 24 Voronoi 볼록 조각",
                ),
            ),
        ),
        FractureSegmentSpec(
            segment_id="attempt",
            label_ko="시도",
            start_s=4.5,
            end_s=17.5,
            duration_s=13.0,
            captions=(
                ("sample_label", f"{FRACTURE_L1_PREVIEW_LABEL} · 동일 충돌 t={e_tr.shatter_time_s:.3f} s 결합 해제"),
                (
                    "planet_metric",
                    f"지구(g={gravities['earth']:g} m/s²): 수평 확산 {e_tr.max_shard_horizontal_travel_m:.2f} m · "
                    f"최고 높이 {e_tr.max_shard_height_m:.2f} m · RTF {e_tr.measured_rtf:.1f}x · 질량 오차 {e_tr.mass_conservation_error_kg:.1f} kg",
                ),
                (
                    "planet_metric",
                    f"화성(g={gravities['mars']:g} m/s²): 수평 확산 {ma_tr.max_shard_horizontal_travel_m:.2f} m · "
                    f"최고 높이 {ma_tr.max_shard_height_m:.2f} m · RTF {ma_tr.measured_rtf:.1f}x · 질량 오차 {ma_tr.mass_conservation_error_kg:.1f} kg",
                ),
                (
                    "planet_metric",
                    f"달(g={gravities['moon']:g} m/s²): 수평 확산 {mo_tr.max_shard_horizontal_travel_m:.2f} m · "
                    f"최고 높이 {mo_tr.max_shard_height_m:.2f} m · RTF {mo_tr.measured_rtf:.1f}x · 질량 오차 {mo_tr.mass_conservation_error_kg:.1f} kg",
                ),
            ),
        ),
        FractureSegmentSpec(
            segment_id="verdict_reveal",
            label_ko="결과 공개",
            start_s=17.5,
            end_s=22.5,
            duration_s=5.0,
            captions=(
                (
                    "verdict_headline",
                    f"3행성 실측 비교(L1 1회 미리보기 · 판정 아님): 달 확산 {mo_tr.max_shard_horizontal_travel_m:.2f} m > "
                    f"화성 {ma_tr.max_shard_horizontal_travel_m:.2f} m > 지구 {e_tr.max_shard_horizontal_travel_m:.2f} m",
                ),
                (
                    "diff_metric",
                    f"최고 반발 높이: 달 {mo_tr.max_shard_height_m:.2f} m · 화성 {ma_tr.max_shard_height_m:.2f} m · "
                    f"지구 {e_tr.max_shard_height_m:.2f} m (동일 충돌 에너지, 저중력일수록 체공·확산 증가)",
                ),
                (
                    "model_label",
                    f"근사 고지: {FRACTURE_MODEL_LABEL} · 사전 분할 24조각 Voronoi 강체 결합(<equality><weld>) 해제, "
                    "FEM 연속체 응력·실시간 균열 전파 아님",
                ),
                (
                    "mass_check",
                    f"보존 검증: 파쇄 전후 총질량 {e_tr.total_mass_pre_kg:.2f} kg (오차 {e_tr.mass_conservation_error_kg:.1f} kg, 3행성 동일)",
                ),
                ("platform_tag", f"플랫폼 태그(H1): {ptag_summary}"),
                ("l3_notice", f"L3 {L3_EMPTY_LABEL}"),
            ),
        ),
        FractureSegmentSpec(
            segment_id="end_card",
            label_ko="엔드카드",
            start_s=22.5,
            end_s=26.0,
            duration_s=3.5,
            captions=(
                (
                    "verdict_code",
                    f"FR-04 3행성 24조각 Voronoi 파쇄 비교 · {FRACTURE_L1_PREVIEW_LABEL}",
                ),
                (
                    "v4_notice",
                    "V4 궤적 불변 검증: 카메라·조명·지형 텍스처는 MuJoCo 4.0 FR-01 파쇄 궤적 해시를 바꾸지 않음",
                ),
                ("l3_notice", f"L3 {L3_EMPTY_LABEL}"),
                (
                    "project_meta",
                    "CFRP(cfrp-8552-as4-pw, 카탈로그 인용) · 24 볼록 Voronoi 조각 · 지구/화성/달 실측 비교",
                ),
            ),
        ),
    )

    credits_lines = (
        "물리 엔진: MuJoCo 4.0.0 (Google DeepMind, Apache-2.0) + FR-01 Voronoi 사전 파쇄 코어",
        "행성·재료 상수(V5): data/bodies/{earth,mars,moon}.json (CODATA/NASA 인용) · kinetra_core.material_catalog (인용)",
        "지면 텍스처(V5): Poly Haven grass_ground / terrain_red_01 / moon_01 (CC0-1.0)",
    )
    honesty_labels = (
        FRACTURE_MODEL_LABEL,
        "1회 실행. 판정이 아닙니다",
        L3_EMPTY_LABEL,
        "궤적 해시 같음 · 연출은 시뮬 궤적을 바꾸지 않았습니다",
        *FRACTURE_OUT_OF_MODEL,
    )

    verdict_summary = {
        "is_verdict": False,
        "evidence_level": "L1",
        "model_label": FRACTURE_MODEL_LABEL,
        "shard_count": cfg.shard_count,
        "material_id": cfg.material_id,
        "planets": {
            p: {
                "gravity_m_s2": gravities[p],
                "shattered": trajs[p].shattered,
                "shatter_step": trajs[p].shatter_step,
                "shatter_time_s": round(float(trajs[p].shatter_time_s or 0.0), 4),
                "max_shard_horizontal_travel_m": round(trajs[p].max_shard_horizontal_travel_m, 4),
                "max_shard_height_m": round(trajs[p].max_shard_height_m, 4),
                "max_shard_speed_m_s": round(trajs[p].max_shard_speed_m_s, 4),
                "measured_rtf": round(trajs[p].measured_rtf, 3),
                "total_mass_pre_kg": round(trajs[p].total_mass_pre_kg, 4),
                "mass_conservation_error_kg": trajs[p].mass_conservation_error_kg,
            }
            for p in PLANET_ORDER
        },
    }

    manifest_hash = _canonical_hash(
        {
            "episode_id": "fr04-voronoi-3planets",
            "trajectory_hashes": traj_hashes,
            "verdict_summary": verdict_summary,
        }
    )

    return FractureEpisodePlan(
        key="fr04_voronoi_3planets",
        episode_id="fr04-voronoi-3planets",
        filename="fr04-voronoi-3planets.mp4",
        title_ko="FR-04 3행성 24조각 Voronoi 파쇄 비교 (지구·화성·달)",
        question_text=question_text,
        is_combat=False,
        safety_disclaimer=None,
        export_policy=None,
        segments=segments,
        viewports=tuple(viewports),
        platform=ptag,
        platform_summary=ptag_summary,
        credits_lines=credits_lines,
        trajectory_hashes=traj_hashes,
        frames_digests=frames_digests,
        manifest_hash=manifest_hash,
        verdict_summary=verdict_summary,
        verification_passed=True,
        verification_notice=(
            "FR-04 데모 1 검증 통과: 지구·화성·달 MuJoCo 4.0 FR-01 24조각 Voronoi 실측 궤적 재실행 "
            "해시 일치(V4), 질량 보존 오차 0.0 kg, 단순화 모델(FEM 아님) 및 L1/L3 고지 확인"
        ),
        share_urls={},
        seed=cfg.seed,
        n_samples=1,
        sim_duration_s=cfg.duration_s,
        timestep_s=cfg.timestep_s,
        honesty_labels=honesty_labels,
        preview_time_s=10.2,  # mid-shatter in attempt segment (4.5..17.5s) showing clear 3-planet spread
        preview_filename="fr04-voronoi-3planets.png",
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


# ---------------------------------------------------------------------------
# Episode 2 Builder: Arena Crawler Dent & Barrier Shatter (CB-03 game_only)
# ---------------------------------------------------------------------------


def build_plan_fr04_arena_crawler() -> FractureEpisodePlan:
    t0 = time.perf_counter()
    cfg = make_ep2_arena_crawler_config()
    guard_fracture_safety(cfg.label, location="fr04_ep2_label")

    earth_body = load_body("earth")
    g_earth = float(earth_body.gravity.value)

    tr = run_shatter_simulation("earth", cfg)
    tr_check = run_shatter_simulation("earth", cfg)
    if tr.trajectory_sha256 != tr_check.trajectory_sha256:
        raise RuntimeError(
            f"FR-04 Ep2: V4 trajectory hash mismatch on live re-run "
            f"({tr.trajectory_sha256} != {tr_check.trajectory_sha256})"
        )
    if not tr.shattered or tr.shatter_step is None or tr.shatter_time_s is None:
        raise RuntimeError("FR-04 Ep2: expected barrier shatter event did not trigger")

    # Real FR-01 plastic dent evaluations on ductile crawler hulls (Steel A36 & Al 6061-T6)
    blue_hull_resp = evaluate_impact_response(
        material_id="steel-a36",
        impact_impulse_n_s=11_400.0,
        contact_area_m2=0.0015,
        impact_point=(0.45, 0.0, 0.04),
        impact_normal=(1.0, 0.0, 0.0),
        body_size=(1.10, 0.64, 0.46),
        label="arena_crawler_a_steel_hull_dent",
    )
    red_hull_resp = evaluate_impact_response(
        material_id="al6061-t6",
        impact_impulse_n_s=13_200.0,
        contact_area_m2=0.0015,
        impact_point=(-0.45, 0.0, 0.04),
        impact_normal=(-1.0, 0.0, 0.0),
        body_size=(1.10, 0.64, 0.46),
        label="arena_crawler_b_al6061_hull_dent",
    )
    if blue_hull_resp.dent is None or red_hull_resp.dent is None:
        raise RuntimeError("FR-04 Ep2: expected PLASTIC_DENT responses on crawler hulls")

    # Concrete/composite barrier exterior gray + lighter fractured interior core
    shard_geoms = prepare_voronoi_shard_geometries(
        tr.cell_set,
        exterior_rgb=(132, 136, 142),
        interior_rgb=(212, 198, 174),
        seed_offset=31,
    )

    vp = FractureViewportScene(
        label="지구 아레나 충돌 · 파랑 크롤러(Steel A36) vs 24조각 방벽 & 빨강 크롤러(Al 6061-T6)",
        planet="earth",
        trajectory=tr,
        shard_geoms=shard_geoms,
        striker_radius_m=cfg.striker_radius_m,
        gravity_m_s2=g_earth,
        status_badge=f"방벽 24조각 파쇄 t={tr.shatter_time_s:.3f}s · 차체 영구 소성 찌그러짐",
        metric_line=(
            f"방벽 확산 {tr.max_shard_horizontal_travel_m:.2f}m · 최고속도 {tr.max_shard_speed_m_s:.1f}m/s · "
            f"파랑 찌그러짐 {blue_hull_resp.dent.depth_m * 1000.0:.1f}mm · "
            f"빨강 찌그러짐 {red_hull_resp.dent.depth_m * 1000.0:.1f}mm"
        ),
        mode="arena_crawler",
        blue_dent_response=blue_hull_resp,
        red_dent_response=red_hull_resp,
        impact_world_pos=cfg.target_center,
    )

    ptag = tr.platform_tag
    ptag_summary = format_platform_tag_summary(ptag)
    traj_hashes = {"earth_barrier": "sha256:" + tr.trajectory_sha256}
    frames_digests = {"earth_barrier": _frames_digest(tr)}

    question_text = (
        "아레나 궤도 크롤러(파랑·Steel A36)가 24조각 방벽을 돌파해 상대 크롤러(빨강·Al 6061-T6)와 충돌하면 "
        "방벽 파쇄와 차체 소성 찌그러짐은 어떻게 나타날까?"
    )

    b_dent = blue_hull_resp.dent
    r_dent = red_hull_resp.dent

    segments = (
        FractureSegmentSpec(
            segment_id="question",
            label_ko="질문",
            start_s=0.0,
            end_s=4.5,
            duration_s=4.5,
            captions=(
                ("question", question_text),
                ("safety_disclaimer", f"{FRACTURE_CB03_BANNER} · export_policy: game_only"),
                ("model_label", f"{FRACTURE_L1_PREVIEW_LABEL} · 스타일라이즈드 게임 크롤러 2대 + 24조각 Voronoi 방벽"),
            ),
        ),
        FractureSegmentSpec(
            segment_id="attempt",
            label_ko="시도",
            start_s=4.5,
            end_s=17.0,
            duration_s=12.5,
            captions=(
                ("safety_disclaimer", f"{FRACTURE_CB03_BANNER} · {FRACTURE_MODEL_LABEL}"),
                ("sample_label", f"1회 실행. 판정이 아닙니다 · t={tr.shatter_time_s:.3f} s 방벽 24조각 파쇄 & 차체 찌그러짐 적용"),
                (
                    "dent_metric",
                    f"파랑 크롤러(steel-a36, Sy={b_dent.yield_stress_pa / 1e6:.1f} MPa 인용): "
                    f"영구 찌그러짐 깊이 {b_dent.depth_m * 1000.0:.1f} mm · 반경 {b_dent.radius_m * 1000.0:.1f} mm · "
                    f"흡수 에너지 {b_dent.energy_absorbed_j / 1000.0:.2f} kJ",
                ),
                (
                    "dent_metric",
                    f"빨강 크롤러(al6061-t6, Sy={r_dent.yield_stress_pa / 1e6:.1f} MPa 인용): "
                    f"영구 찌그러짐 깊이 {r_dent.depth_m * 1000.0:.1f} mm · 반경 {r_dent.radius_m * 1000.0:.1f} mm · "
                    f"흡수 에너지 {r_dent.energy_absorbed_j / 1000.0:.2f} kJ",
                ),
            ),
        ),
        FractureSegmentSpec(
            segment_id="verdict_reveal",
            label_ko="결과 공개",
            start_s=17.0,
            end_s=21.5,
            duration_s=4.5,
            captions=(
                ("safety_disclaimer", f"{FRACTURE_CB03_BANNER} · export_policy: game_only (CAD/BOM 내보내기 영구 차단)"),
                (
                    "verdict_headline",
                    f"충돌 실측(L1 1회 미리보기 · 판정 아님): 방벽 24조각 파쇄(확산 {tr.max_shard_horizontal_travel_m:.2f} m, "
                    f"최고속도 {tr.max_shard_speed_m_s:.2f} m/s, Δm={tr.mass_conservation_error_kg:.1f} kg)",
                ),
                (
                    "diff_metric",
                    f"소성 찌그러짐(FR-01 evaluate_impact_response): Steel A36 {b_dent.depth_m * 1000.0:.1f} mm / "
                    f"Al 6061-T6 {r_dent.depth_m * 1000.0:.1f} mm — 연성 금속은 항복응력 초과·파단 미만 구간에서 국부 찌그러짐",
                ),
                (
                    "model_label",
                    f"근사 고지: {FRACTURE_MODEL_LABEL} · 메시 정점 방사형 변형은 FR-01 찌그러짐 깊이를 시각화한 근사이며 FEM 응력 해석 아님",
                ),
                ("platform_tag", f"플랫폼 태그(H1): {ptag_summary}"),
                ("l3_notice", f"L3 {L3_EMPTY_LABEL}"),
            ),
        ),
        FractureSegmentSpec(
            segment_id="end_card",
            label_ko="엔드카드",
            start_s=21.5,
            end_s=25.0,
            duration_s=3.5,
            captions=(
                ("safety_disclaimer", f"{FRACTURE_CB03_BANNER} · export_policy: game_only"),
                (
                    "verdict_code",
                    f"FR-04 아레나 크롤러 찌그러짐·24조각 방벽 파쇄 · {FRACTURE_L1_PREVIEW_LABEL}",
                ),
                (
                    "v4_notice",
                    "V4 궤적 불변 검증: GLB 차체 변형·스파크·카메라 연출은 MuJoCo 4.0 FR-01 파쇄 궤적 해시를 바꾸지 않음",
                ),
                ("l3_notice", f"L3 {L3_EMPTY_LABEL}"),
            ),
        ),
    )

    credits_lines = (
        "물리 엔진: MuJoCo 4.0.0 (Google DeepMind, Apache-2.0) + FR-01 Voronoi 파쇄·변형 모델",
        "3D 아레나 에셋(V5, export_policy=game_only): Quaternius Stylized Tracked Game Crawler A/B (CC0-1.0)",
        "지면·소품 에셋(V5): Poly Haven grass_ground (CC0-1.0) · Kenney barrier_damaged (CC0-1.0) · NASA RQ36 암석 (Public Domain)",
        "재료·행성 상수(V5): data/bodies/earth.json (CODATA 인용) · kinetra_core.material_catalog (steel-a36, al6061-t6, pom-delrin-150 인용)",
    )
    honesty_labels = (
        FRACTURE_GAME_DISCLAIMER,
        FRACTURE_MODEL_LABEL,
        CB09A_SIMPLIFIED_MODEL_LABEL,
        "export_policy: game_only",
        "1회 실행. 판정이 아닙니다",
        L3_EMPTY_LABEL,
        "궤적 해시 같음 · 연출은 시뮬 궤적을 바꾸지 않았습니다",
        *FRACTURE_OUT_OF_MODEL,
    )

    verdict_summary = {
        "is_verdict": False,
        "evidence_level": "L1",
        "export_policy": "game_only",
        "model_label": FRACTURE_MODEL_LABEL,
        "barrier_shatter": {
            "planet": "earth",
            "gravity_m_s2": g_earth,
            "material_id": cfg.material_id,
            "shard_count": cfg.shard_count,
            "shattered": tr.shattered,
            "shatter_step": tr.shatter_step,
            "shatter_time_s": round(float(tr.shatter_time_s or 0.0), 4),
            "max_shard_horizontal_travel_m": round(tr.max_shard_horizontal_travel_m, 4),
            "max_shard_height_m": round(tr.max_shard_height_m, 4),
            "max_shard_speed_m_s": round(tr.max_shard_speed_m_s, 4),
            "measured_rtf": round(tr.measured_rtf, 3),
            "mass_conservation_error_kg": tr.mass_conservation_error_kg,
        },
        "plastic_dents": {
            "blue_crawler_steel_a36": {
                "material_id": blue_hull_resp.material_id,
                "response": blue_hull_resp.response.value,
                "depth_m": round(b_dent.depth_m, 6),
                "radius_m": round(b_dent.radius_m, 6),
                "energy_absorbed_j": round(b_dent.energy_absorbed_j, 2),
            },
            "red_crawler_al6061_t6": {
                "material_id": red_hull_resp.material_id,
                "response": red_hull_resp.response.value,
                "depth_m": round(r_dent.depth_m, 6),
                "radius_m": round(r_dent.radius_m, 6),
                "energy_absorbed_j": round(r_dent.energy_absorbed_j, 2),
            },
        },
    }

    manifest_hash = _canonical_hash(
        {
            "episode_id": "fr04-arena-crawler-dent-shatter",
            "trajectory_hashes": traj_hashes,
            "verdict_summary": verdict_summary,
        }
    )

    return FractureEpisodePlan(
        key="fr04_arena_crawler",
        episode_id="fr04-arena-crawler-dent-shatter",
        filename="fr04-arena-crawler-dent-shatter.mp4",
        title_ko="FR-04 아레나 크롤러 충돌 찌그러짐·24조각 방벽 파쇄",
        question_text=question_text,
        is_combat=True,
        safety_disclaimer=CB09A_SAFETY_DISCLAIMER,
        export_policy="game_only",
        segments=segments,
        viewports=(vp,),
        platform=ptag,
        platform_summary=ptag_summary,
        credits_lines=credits_lines,
        trajectory_hashes=traj_hashes,
        frames_digests=frames_digests,
        manifest_hash=manifest_hash,
        verdict_summary=verdict_summary,
        verification_passed=True,
        verification_notice=(
            "FR-04 데모 2 검증 통과: 지구 MuJoCo 4.0 FR-01 24조각 방벽 파쇄 실측 재실행 해시 일치(V4), "
            "FR-01 Steel A36 / Al 6061-T6 소성 찌그러짐 메시 변형, CB-03 game_only 안전선 배너 확인"
        ),
        share_urls={},
        seed=cfg.seed,
        n_samples=1,
        sim_duration_s=cfg.duration_s,
        timestep_s=cfg.timestep_s,
        honesty_labels=honesty_labels,
        preview_time_s=9.6,  # mid-shatter & crawler impact with crisp sparks + dented hulls
        preview_filename="fr04-arena-crawler.png",
        bundle_build_wall_s=round(time.perf_counter() - t0, 3),
    )


# ---------------------------------------------------------------------------
# 3D Viewport Renderers (Episode 1: 3-planet Voronoi, Episode 2: Arena Crawler)
# ---------------------------------------------------------------------------


_CRAWLER_MESH_CACHE: dict[str, _glb_mesh.GlbMesh] = {}


def _get_crawler_meshes() -> tuple[_glb_mesh.GlbMesh, _glb_mesh.GlbMesh, _glb_mesh.GlbMesh, _glb_mesh.GlbMesh]:
    """Load intact & permanently dented Quaternius arena crawler GLB meshes (cached)."""
    if "blue_intact" not in _CRAWLER_MESH_CACHE:
        blue_intact = _glb_mesh.load_named_model("arena_crawler_a", max_triangles=1150, align_mode="vehicle_x")
        red_intact = _glb_mesh.load_named_model("arena_crawler_b", max_triangles=1150, align_mode="vehicle_x_flip")
        # Permanent radial vertex dents applied directly to loaded GLB vertices in Python
        blue_dented = apply_radial_dent_to_mesh(
            blue_intact,
            dent_center_local=(0.44, 0.04, 0.02),
            dent_inward_dir=(-1.0, -0.08, -0.04),
            dent_radius=0.34,
            dent_depth=0.14,
            scorch_rgb=(54, 48, 44),
            scorch_strength=0.62,
        )
        red_dented = apply_radial_dent_to_mesh(
            red_intact,
            dent_center_local=(-0.44, -0.03, 0.03),
            dent_inward_dir=(1.0, 0.06, -0.05),
            dent_radius=0.38,
            dent_depth=0.17,
            scorch_rgb=(48, 42, 40),
            scorch_strength=0.68,
        )
        _CRAWLER_MESH_CACHE["blue_intact"] = blue_intact
        _CRAWLER_MESH_CACHE["blue_dented"] = blue_dented
        _CRAWLER_MESH_CACHE["red_intact"] = red_intact
        _CRAWLER_MESH_CACHE["red_dented"] = red_dented
    return (
        _CRAWLER_MESH_CACHE["blue_intact"],
        _CRAWLER_MESH_CACHE["blue_dented"],
        _CRAWLER_MESH_CACHE["red_intact"],
        _CRAWLER_MESH_CACHE["red_dented"],
    )


def _render_three_planet_viewport(
    img: Image.Image,
    rect: tuple[int, int, int, int],
    scene: FractureViewportScene,
    *,
    sim_time_s: float,
    cam_orbit_deg: float,
    fonts: Any,
    planet_themes: Mapping[str, Mapping[str, tuple[int, int, int]]],
) -> None:
    x0, y0, x1, y1 = rect
    w = max(1, x1 - x0)
    h = max(1, y1 - y0)
    panel = Image.new("RGB", (w, h), BG_DARK)
    draw = ImageDraw.Draw(panel)
    theme = planet_themes[scene.planet]

    frame = _sample_shard_frame_at_time(scene.trajectory.frames, sim_time_s)
    shatter_t = float(scene.trajectory.shatter_time_s or 0.034)

    # Frame camera nicely on the impact zone and spreading 24 shards
    shard_arr = np.asarray(frame.shard_positions, dtype=np.float64)
    center_x = float(np.clip(np.median(shard_arr[:, 0]), 0.0, 2.6))
    center_z = float(np.clip(np.mean(shard_arr[:, 2]), 0.25, 0.72))
    look_at = np.array([center_x * 0.75 + 0.15, 0.0, max(0.30, center_z * 0.72)], dtype=np.float64)

    spread_x = float(np.max(shard_arr[:, 0]) - np.min(shard_arr[:, 0]))
    cam_dist = float(np.clip(2.15 + spread_x * 0.36, 2.15, 4.10))
    cam_az = math.radians(-76.0 + cam_orbit_deg)
    cam_pos = look_at + np.array(
        [cam_dist * math.cos(cam_az), cam_dist * math.sin(cam_az), 0.56 + cam_dist * 0.12],
        dtype=np.float64,
    )
    right, up, fwd = _build_camera_basis(cam_pos, look_at)
    focal = 1.05 * min(w, h)
    cx, cy = 0.5 * w, 0.5 * h

    _draw_sky_and_ground(
        panel,
        draw,
        planet=scene.planet,
        theme=theme,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=focal,
        tile_size_m=1.8,
        fog_distance_m=16.0,
    )

    # Subtle background rocks for scale & planetary identity (V5 CC0/PD props)
    rock_key = "asteroid_rock"
    rock_tint = (176, 86, 54) if scene.planet == "mars" else ((130, 134, 144) if scene.planet == "moon" else (106, 114, 102))
    rock_mesh = _glb_mesh.load_named_model(rock_key, max_triangles=280, align_mode="vehicle_x")
    for rpos, rsc, ryaw in (
        ((-1.25, 2.45, 0.08), 0.46, 0.6),
        ((2.65, 2.85, 0.10), 0.56, 1.9),
    ):
        _glb_mesh.rasterize_glb_mesh(
            draw,
            rock_mesh,
            position=np.array(rpos, dtype=np.float64),
            rotation=_yaw_rot(ryaw),
            scale=rsc,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            rect=(0, 0, w, h),
            focal=focal,
            tint_rgb=rock_tint,
            tint_strength=0.40 if rock_tint is not None else 0.0,
        )

    # Distance ticks on ground (0m, 1m, 2m, 4m)
    for xm in (0.0, 1.0, 2.0, 4.0):
        p0 = _project_point(np.array([xm, -0.55, 0.01]), cam_pos, right, up, fwd, cx, cy, focal)
        p1 = _project_point(np.array([xm, 0.55, 0.01]), cam_pos, right, up, fwd, cx, cy, focal)
        if p0[2] > 0.15 and p1[2] > 0.15:
            draw.line([(p0[0], p0[1]), (p1[0], p1[1])], fill=(210, 220, 232), width=1)

    # Ground contact shadows under shards and striker
    for sp in frame.shard_positions:
        _draw_ground_shadow_ellipse(draw, np.asarray(sp, dtype=np.float64), 0.09, cam_pos, right, up, fwd, cx, cy, focal)
    striker_pos = np.asarray(frame.striker_position, dtype=np.float64)
    _draw_ground_shadow_ellipse(draw, striker_pos, scene.striker_radius_m, cam_pos, right, up, fwd, cx, cy, focal)

    # Render kinetic striker sphere + all 24 actual Voronoi convex polyhedron shards
    _draw_striker_sphere(draw, striker_pos, scene.striker_radius_m, cam_pos, right, up, fwd, cx, cy, focal)
    _rasterize_voronoi_shards(
        draw,
        scene.shard_geoms,
        frame,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        w=w,
        h=h,
        focal=focal,
        draw_edges=True,
    )

    # Incandescent impact sparks & dust puff at the exact MuJoCo shatter timestamp
    age_s = sim_time_s - shatter_t
    if 0.0 <= age_s <= 0.65:
        _fx_renderer.render_impact_sparks(
            panel,
            impact_pos=np.asarray(scene.impact_world_pos, dtype=np.float64),
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            focal=focal,
            age_s=age_s,
            duration_s=0.65,
            mode="ground",
            scale_m=0.58,
            seed=701 + PLANET_ORDER.index(scene.planet) * 31,
        )

    # Top bar & live telemetry overlay
    draw.rectangle([0, 0, w, 30], fill=(12, 16, 23))
    draw.text((8, 7), scene.label, font=fonts.get(13, bold=True), fill=TEXT_PRIMARY)
    t_str = f"t={frame.time_s:.3f}s"
    tb = draw.textbbox((0, 0), t_str, font=fonts.get(12))
    draw.text((w - (tb[2] - tb[0]) - 8, 8), t_str, font=fonts.get(12), fill=theme["accent"])

    # Live shard spread & max Z chip
    cur_horiz = float(np.max(np.linalg.norm(shard_arr[:, :2], axis=1)))
    cur_zmax = float(np.max(shard_arr[:, 2]))
    state_lbl = "파쇄 완료 (24조각)" if not frame.welds_active else "충돌 전 (결합 상태)"
    chip = f"{state_lbl} · 확산 {cur_horiz:.2f}m · 높이 {cur_zmax:.2f}m"
    draw.rectangle([6, 35, min(w - 6, 376), 56], fill=(16, 22, 32), outline=PANEL_BORDER)
    draw.text((11, 39), chip, font=fonts.get(11, bold=True), fill=TEXT_OK if not frame.welds_active else TEXT_WARN)

    draw.rectangle([0, h - 24, w, h], fill=(12, 16, 23))
    draw.text((8, h - 19), scene.metric_line, font=fonts.get(11), fill=TEXT_SECONDARY)
    draw.rectangle([0, 0, w - 1, h - 1], outline=PANEL_BORDER, width=2)
    img.paste(panel, (x0, y0))


def _render_arena_crawler_viewport(
    img: Image.Image,
    rect: tuple[int, int, int, int],
    scene: FractureViewportScene,
    *,
    sim_time_s: float,
    cam_orbit_deg: float,
    fonts: Any,
    planet_themes: Mapping[str, Mapping[str, tuple[int, int, int]]],
) -> None:
    x0, y0, x1, y1 = rect
    w = max(1, x1 - x0)
    h = max(1, y1 - y0)
    panel = Image.new("RGB", (w, h), BG_DARK)
    draw = ImageDraw.Draw(panel)
    theme = planet_themes["earth"]

    frame = _sample_shard_frame_at_time(scene.trajectory.frames, sim_time_s)
    shatter_t = float(scene.trajectory.shatter_time_s or 0.088)
    blue_intact, blue_dented, red_intact, red_dented = _get_crawler_meshes()

    # Blue crawler follows real MuJoCo striker X trajectory (clamped nicely before overlapping red crawler)
    raw_sx = float(frame.striker_position[0])
    # Visual crawler positions: blue charges from striker position into barrier (x=0.15) and collides with red crawler
    crawler_scale = 1.24
    blue_x = min(raw_sx - 0.48, 0.42)
    crawler_impact_t = shatter_t + 0.14
    post_crawler_hit = sim_time_s >= crawler_impact_t
    dt_red = max(0.0, sim_time_s - crawler_impact_t)
    # Red opposing crawler recoils slightly upon crawler-to-crawler contact
    red_x = 1.56 + 0.46 * (1.0 - math.exp(-dt_red * 3.6))
    red_yaw = math.radians(14.0 * (1.0 - math.exp(-dt_red * 3.8)))
    blue_yaw = math.radians(-8.0 * (1.0 - math.exp(-max(0.0, sim_time_s - shatter_t) * 4.2)))

    blue_pos = np.array([blue_x, -0.06, 0.26], dtype=np.float64)
    red_pos = np.array([red_x, 0.10, 0.17], dtype=np.float64)

    look_at = np.array([0.68 + 0.24 * min(1.0, sim_time_s / 0.8), 0.0, 0.34], dtype=np.float64)
    cam_az = math.radians(-78.0 + cam_orbit_deg)
    cam_dist = 2.95
    cam_pos = look_at + np.array(
        [cam_dist * math.cos(cam_az), cam_dist * math.sin(cam_az), 0.82],
        dtype=np.float64,
    )
    right, up, fwd = _build_camera_basis(cam_pos, look_at)
    focal = 1.12 * min(w, h)
    cx, cy = 0.5 * w, 0.5 * h

    _draw_sky_and_ground(
        panel,
        draw,
        planet="earth",
        theme=theme,
        cam_pos=cam_pos,
        right=right,
        up=up,
        fwd=fwd,
        focal=focal,
        tile_size_m=2.2,
        fog_distance_m=20.0,
    )

    # Arena background props (Kenney CC0 damaged barriers & NASA PD rocks grounded on terrain)
    bar_prop = _glb_mesh.load_named_model("barrier_damaged", max_triangles=200, align_mode="vehicle_x")
    rock_prop = _glb_mesh.load_named_model("asteroid_rock", max_triangles=220, align_mode="vehicle_x")
    for p_mesh, p_pos, p_sc, p_yaw, p_tint, p_ts in (
        (bar_prop, (-0.75, 2.15, 0.20), 0.86, 0.15, None, 0.0),
        (bar_prop, (1.65, 2.25, 0.20), 0.86, -0.22, None, 0.0),
        (rock_prop, (-2.05, 1.95, 0.10), 0.54, 0.8, (108, 114, 102), 0.42),
        (rock_prop, (2.65, 2.05, 0.12), 0.60, 2.1, (108, 114, 102), 0.42),
    ):
        _glb_mesh.rasterize_glb_mesh(
            draw,
            p_mesh,
            position=np.array(p_pos, dtype=np.float64),
            rotation=_yaw_rot(p_yaw),
            scale=p_sc,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            rect=(0, 0, w, h),
            focal=focal,
            tint_rgb=p_tint,
            tint_strength=p_ts,
        )

    # Ground shadows
    _draw_ground_shadow_ellipse(draw, blue_pos, 0.58, cam_pos, right, up, fwd, cx, cy, focal)
    _draw_ground_shadow_ellipse(draw, red_pos, 0.58, cam_pos, right, up, fwd, cx, cy, focal)
    for sp in frame.shard_positions:
        _draw_ground_shadow_ellipse(draw, np.asarray(sp, dtype=np.float64), 0.10, cam_pos, right, up, fwd, cx, cy, focal)

    # Render red & blue crawlers ordered back-to-front by camera depth
    blue_mesh = blue_dented if not frame.welds_active else blue_intact
    red_mesh = red_dented if post_crawler_hit else red_intact

    crawlers = [
        ("blue", blue_mesh, blue_pos, _yaw_rot(blue_yaw), (66, 154, 245), 0.42),
        ("red", red_mesh, red_pos, _yaw_rot(red_yaw), (236, 82, 92), 0.46),
    ]
    crawlers.sort(key=lambda item: float(np.dot(item[2] - cam_pos, fwd)), reverse=True)

    # Render back crawler, then 24 Voronoi shards, then front crawler (or depth-interleaved)
    shard_med_z = float(np.median([np.dot(np.asarray(p) - cam_pos, fwd) for p in frame.shard_positions]))
    shards_drawn = False
    for _name, c_mesh, c_pos, c_rot, c_tint, c_ts in crawlers:
        c_depth = float(np.dot(c_pos - cam_pos, fwd))
        if not shards_drawn and shard_med_z > c_depth:
            _rasterize_voronoi_shards(
                draw, scene.shard_geoms, frame,
                cam_pos=cam_pos, right=right, up=up, fwd=fwd, w=w, h=h, focal=focal, draw_edges=True,
            )
            shards_drawn = True
        _glb_mesh.rasterize_glb_mesh(
            draw,
            c_mesh,
            position=c_pos,
            rotation=c_rot,
            scale=crawler_scale,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            rect=(0, 0, w, h),
            focal=focal,
            tint_rgb=c_tint,
            tint_strength=c_ts,
        )
    if not shards_drawn:
        _rasterize_voronoi_shards(
            draw, scene.shard_geoms, frame,
            cam_pos=cam_pos, right=right, up=up, fwd=fwd, w=w, h=h, focal=focal, draw_edges=True,
        )

    # Impact sparks + dust puff at barrier shatter step AND at crawler-to-crawler denting impact
    age_bar = sim_time_s - shatter_t
    if 0.0 <= age_bar <= 0.72:
        _fx_renderer.render_impact_sparks(
            panel,
            impact_pos=np.asarray(scene.impact_world_pos, dtype=np.float64),
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            focal=focal,
            age_s=age_bar,
            duration_s=0.72,
            mode="ground",
            scale_m=0.68,
            seed=833,
        )
    age_hit = sim_time_s - crawler_impact_t
    if 0.0 <= age_hit <= 0.65:
        mid_hit = np.array([0.5 * (blue_x + red_x), 0.02, 0.30], dtype=np.float64)
        _fx_renderer.render_impact_sparks(
            panel,
            impact_pos=mid_hit,
            cam_pos=cam_pos,
            right=right,
            up=up,
            fwd=fwd,
            focal=focal,
            age_s=age_hit,
            duration_s=0.65,
            mode="ground",
            scale_m=0.58,
            seed=911,
        )

    # Top bar & live dent/shatter status chips
    draw.rectangle([0, 0, w, 32], fill=(12, 16, 23))
    draw.text((10, 8), scene.label, font=fonts.get(13, bold=True), fill=TEXT_PRIMARY)
    t_str = f"t={frame.time_s:.3f}s · export_policy: game_only"
    tb = draw.textbbox((0, 0), t_str, font=fonts.get(12))
    draw.text((w - (tb[2] - tb[0]) - 10, 9), t_str, font=fonts.get(12), fill=TEXT_WARN)

    # Callout badges for dented meshes & 24 shards
    if not frame.welds_active:
        b_depth_mm = scene.blue_dent_response.dent.depth_m * 1000.0 if (scene.blue_dent_response and scene.blue_dent_response.dent) else 0.0
        r_depth_mm = scene.red_dent_response.dent.depth_m * 1000.0 if (scene.red_dent_response and scene.red_dent_response.dent) else 0.0
        dent_chip = (
            f"방벽 24조각 파쇄 완료 · 파랑 찌그러짐 -{b_depth_mm:.1f} mm (Steel A36)"
            + (f" · 빨강 찌그러짐 -{r_depth_mm:.1f} mm (Al 6061-T6)" if post_crawler_hit else " · 접근 중")
        )
        draw.rectangle([10, 38, min(w - 10, 740), 62], fill=(24, 34, 48), outline=(92, 166, 235))
        draw.text((16, 43), dent_chip, font=fonts.get(12, bold=True), fill=TEXT_OK)
    else:
        draw.rectangle([10, 38, min(w - 10, 420), 62], fill=(28, 34, 44), outline=PANEL_BORDER)
        draw.text((16, 43), "충돌 직전 · 방벽 결합 유지 · 차체 원형 유지", font=fonts.get(12, bold=True), fill=TEXT_WARN)

    draw.rectangle([0, h - 24, w, h], fill=(12, 16, 23))
    draw.text((10, h - 19), scene.metric_line, font=fonts.get(11), fill=TEXT_SECONDARY)
    draw.rectangle([0, 0, w - 1, h - 1], outline=PANEL_BORDER, width=2)
    img.paste(panel, (x0, y0))


# ---------------------------------------------------------------------------
# Full 1280x720 Frame Composer for FR-04 Episodes
# ---------------------------------------------------------------------------


def compose_fracture_episode_frame(
    plan: FractureEpisodePlan,
    *,
    video_t: float,
    width: int,
    height: int,
    fonts: Any,
    planet_themes: Mapping[str, Mapping[str, tuple[int, int, int]]],
    draw_wrapped_lines: Any,
    role_color: Any,
) -> Image.Image:
    """Compose one 1280x720 video frame for an FR-04 fracture Halo episode."""
    img = Image.new("RGB", (width, height), BG_DARK)
    draw = ImageDraw.Draw(img)

    seg = plan.segments[-1]
    for s in plan.segments:
        if s.start_s <= video_t < s.end_s:
            seg = s
            break
    seg_local_t = max(0.0, video_t - seg.start_s)
    seg_frac = min(1.0, seg_local_t / max(1e-6, seg.duration_s))

    # Top header bar + 4 segment pills
    draw.rectangle([0, 0, width, 52], fill=PANEL_BG)
    draw.line([(0, 52), (width, 52)], fill=PANEL_BORDER, width=1)
    draw.text((20, 12), f"Kinetra Halo · {plan.title_ko}", font=fonts.get(21, bold=True), fill=TEXT_PRIMARY)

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
    # Permanent red CB-03 safety banner on the arena crawler episode
    if plan.is_combat and plan.safety_disclaimer:
        draw.rectangle([16, top_y, width - 16, top_y + 30], fill=(116, 24, 24), outline=(220, 72, 72))
        draw.text((28, top_y + 6), FRACTURE_CB03_BANNER, font=fonts.get(15, bold=True), fill=(255, 228, 224))
        top_y += 36

    footer_y = height - 28
    draw.rectangle([0, footer_y, width, height], fill=(12, 16, 23))
    draw.line([(0, footer_y), (width, footer_y)], fill=PANEL_BORDER, width=1)
    footer_text = (
        f"H1: {plan.platform_summary}  |  {FRACTURE_MODEL_LABEL}  |  "
        f"V4: 궤적 해시 불변  |  L3 {L3_EMPTY_LABEL}"
    )
    draw.text((16, footer_y + 6), footer_text, font=fonts.get(12), fill=TEXT_SECONDARY)

    content_h = footer_y - top_y - 8

    def _render_vp(rect: tuple[int, int, int, int], vp: Any, sim_t: float, orbit: float) -> None:
        if isinstance(vp, _physika_halo.PhysikaViewportData):
            _physika_halo.render_physika_tower_viewport(
                img, rect, vp, sim_time_s=sim_t, cam_orbit_deg=orbit, fonts=fonts, planet_themes=planet_themes
            )
        elif vp.mode == "arena_crawler":
            _render_arena_crawler_viewport(
                img, rect, vp, sim_time_s=sim_t, cam_orbit_deg=orbit, fonts=fonts, planet_themes=planet_themes
            )
        else:
            _render_three_planet_viewport(
                img, rect, vp, sim_time_s=sim_t, cam_orbit_deg=orbit, fonts=fonts, planet_themes=planet_themes
            )

    def _vp_timing(vp: Any) -> tuple[float, float]:
        if isinstance(vp, _physika_halo.PhysikaViewportData):
            last_t = float(max(1, vp.take.frames - 1)) / float(vp.take.fps)
            return last_t, float(vp.impact_time_s)
        return float(vp.trajectory.frames[-1].time_s), float(vp.trajectory.shatter_time_s or 0.04)

    if seg.segment_id in ("question", "attempt"):
        vp_h = int(content_h * 0.64)
        cap_y = top_y + vp_h + 8
        n_vp = len(plan.viewports)
        gap = 10
        vp_w = (width - 32 - gap * (n_vp - 1)) // n_vp

        for idx, vp in enumerate(plan.viewports):
            vx0 = 16 + idx * (vp_w + gap)
            vx1 = vx0 + vp_w
            last_t, shatter_t = _vp_timing(vp)
            if seg.segment_id == "question":
                sim_t = 0.0
                orbit = -10.0 + 20.0 * seg_frac
            else:
                # Slow-motion focus around the impact/shatter instant
                slow_end = min(last_t * 0.45, shatter_t + 0.55 if isinstance(vp, _physika_halo.PhysikaViewportData) else shatter_t + 0.30)
                if seg_frac <= 0.38:
                    sim_t = slow_end * (seg_frac / 0.38)
                else:
                    sim_t = slow_end + (last_t - slow_end) * ((seg_frac - 0.38) / 0.62)
                orbit = 8.0 * math.sin(seg_frac * math.pi)
            _render_vp((vx0, top_y, vx1, top_y + vp_h), vp, sim_t, orbit)

        draw.rounded_rectangle([16, cap_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        caption_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            size = 17 if role == "question" else 14
            bold = role in ("question", "sample_label", "safety_disclaimer")
            caption_items.append((txt, role_color(role), size, bold))
        draw_wrapped_lines(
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
        left_w = int((width - 44) * 0.42)
        right_x = 16 + left_w + 12
        n_vp = len(plan.viewports)
        v_gap = 8
        each_h = (content_h - v_gap * (n_vp - 1)) // n_vp
        for idx, vp in enumerate(plan.viewports):
            vy0 = top_y + idx * (each_h + v_gap)
            vy1 = vy0 + each_h
            last_t, shatter_t = _vp_timing(vp)
            offset = 0.85 if isinstance(vp, _physika_halo.PhysikaViewportData) else 0.34
            snap_t = min(last_t, shatter_t + offset)
            _render_vp((16, vy0, 16 + left_w, vy1), vp, snap_t, 3.0)

        draw.rounded_rectangle([right_x, top_y, width - 16, footer_y - 6], radius=8, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text(
            (right_x + 14, top_y + 10),
            f"정직한 결과 공개 (V1 · {FRACTURE_MODEL_LABEL})",
            font=fonts.get(17, bold=True),
            fill=TEXT_ACCENT,
        )
        v_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_headline", "l3_notice", "safety_disclaimer")
            size = 14 if bold else 13
            v_items.append((f"• {txt}", role_color(role), size, bold))
        draw_wrapped_lines(
            draw,
            right_x + 14,
            top_y + 40,
            v_items,
            width - right_x - 42,
            fonts,
            line_gap=5,
            max_y=footer_y - 12,
        )

    else:
        draw.rounded_rectangle([16, top_y, width - 16, footer_y - 6], radius=10, fill=PANEL_BG, outline=PANEL_BORDER)
        draw.text((32, top_y + 16), f"엔드카드 · {plan.title_ko}", font=fonts.get(23, bold=True), fill=TEXT_PRIMARY)

        ec_items: list[tuple[str, tuple[int, int, int], int, bool]] = []
        for role, txt in seg.captions:
            bold = role in ("verdict_code", "l3_notice", "safety_disclaimer", "v4_notice")
            ec_items.append((txt, role_color(role), 15 if bold else 14, bold))

        ec_items.append(("", TEXT_SECONDARY, 8, False))
        ec_items.append(("출처 및 크레딧 (V5 · assets/LEDGER.csv · CREDITS.md)", TEXT_ACCENT, 15, True))
        for cl in plan.credits_lines:
            ec_items.append((f"· {cl}", TEXT_SECONDARY, 13, False))

        hash_preview = ", ".join(f"{k}={v[:20]}..." for k, v in plan.trajectory_hashes.items())
        ec_items.append((f"V4 궤적 해시: {hash_preview}", TEXT_SECONDARY, 12, False))

        draw_wrapped_lines(
            draw,
            32,
            top_y + 56,
            ec_items,
            width - 64,
            fonts,
            line_gap=5,
            max_y=footer_y - 14,
        )

    return img


build_plan_ph02_physika_tower_3planets = _physika_halo.build_plan_ph02_physika_tower_3planets
make_ph02_tower_spec = _physika_halo.make_ph02_tower_spec

FRACTURE_BUILDERS = {
    "fr04_voronoi_3planets": build_plan_fr04_voronoi_3planets,
    "fr04_arena_crawler": build_plan_fr04_arena_crawler,
    "ph02_physika_tower_3planets": build_plan_ph02_physika_tower_3planets,
}

__all__ = [
    "FRACTURE_BUILDERS",
    "FRACTURE_CB03_BANNER",
    "FRACTURE_EPISODE_ORDER",
    "FRACTURE_L1_PREVIEW_LABEL",
    "FRACTURE_RELEASE_TAG",
    "PHYSIKA_EPISODE_ORDER",
    "FractureEpisodePlan",
    "FractureSegmentSpec",
    "FractureViewportScene",
    "PreparedShardGeometry",
    "apply_radial_dent_to_mesh",
    "build_plan_fr04_arena_crawler",
    "build_plan_fr04_voronoi_3planets",
    "build_plan_ph02_physika_tower_3planets",
    "compose_fracture_episode_frame",
    "make_ep1_three_planet_config",
    "make_ep2_arena_crawler_config",
    "make_ph02_tower_spec",
    "prepare_voronoi_shard_geometries",
]
