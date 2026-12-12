"""Pure-Python GLB 2.0 mesh loader + textured ground & 2K planet globe renderers.

Offline visual rendering helper for `tools/media/render_halo_demos.py` and
`tools/media/space_halo_builders.py`. Uses only Python stdlib (`struct`, `json`,
`io`, `math`, `subprocess`), `numpy`, and `PIL` — zero new Python dependencies.

Supports:
- Standard uncompressed glTF 2.0 Binary (`.glb`) meshes (e.g., `saturn_v.glb`,
  `toy_car.glb`) with full node hierarchy transforms (matrix or TRS), triangle
  extraction, and per-triangle colors sampled from embedded baseColorTexture
  (via TEXCOORD_0) or `baseColorFactor`.
- Draco-compressed glTF 2.0 Binary (`.glb`) meshes (`KHR_draco_mesh_compression`,
  e.g., NASA `perseverance_rover.glb`, `apollo_lunar_module.glb`, `iss.glb`) by
  invoking the workspace-installed Three.js Draco WASM decoder via Node once and
  caching the solid decimated mesh in-memory and `/tmp/kinetra-glb-cache/`.
- Solid watertight vertex-clustering mesh simplification (Rossignac-Borrel voxel
  clustering) in pure NumPy so dense 100k-200k triangle GLBs simplify cleanly to
  <= 1,500 gap-free solid triangles instead of sparse strided holes.
- Fast painter's-algorithm + directional Lambert + specular triangle rasterizer
  for crisp 24fps Halo rendering.
- Perspective-projected textured ground plane sampling Poly Haven CC0 textures
  (`assets/scene/{earth,mars,moon}/*_diff_1k.jpg`) with horizon distance fog.
- Vectorized ray-sphere 2K equirectangular textured planet globe renderer
  (`assets/textures/planets/{earth,mars,moon}_2k.jpg`) with directional solar
  Lambert illumination and atmospheric rim glow (Earth/Mars).

V4 guarantee: Purely visual read-only rendering; never modifies any physics
state, simulation parameter, or recorded trajectory.
"""

from __future__ import annotations

import hashlib
import io
import json
import math
import struct
import subprocess
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw

REPO_ROOT = Path(__file__).resolve().parents[2]
CACHE_DIR = Path("/tmp/kinetra-glb-cache")

# Registered real 3D asset paths (assets/LEDGER.csv, V5 verified)
GROUND_TEXTURE_PATHS: Mapping[str, Path] = {
    "earth": REPO_ROOT / "assets" / "scene" / "earth" / "grass_ground_diff_1k.jpg",
    "mars": REPO_ROOT / "assets" / "scene" / "mars" / "terrain_red_01_diff_1k.jpg",
    "moon": REPO_ROOT / "assets" / "scene" / "moon" / "moon_01_diff_1k.jpg",
}

PLANET_TEXTURE_PATHS: Mapping[str, Path] = {
    "earth": REPO_ROOT / "assets" / "textures" / "planets" / "earth_2k.jpg",
    "mars": REPO_ROOT / "assets" / "textures" / "planets" / "mars_2k.jpg",
    "moon": REPO_ROOT / "assets" / "textures" / "planets" / "moon_2k.jpg",
}

MODEL_PATHS: Mapping[str, Path] = {
    "saturn_v": REPO_ROOT / "assets" / "models" / "space" / "saturn_v.glb",
    "explorer_rocket": REPO_ROOT / "assets" / "models" / "space" / "explorer_rocket.glb",
    "mobile_launcher_pad": REPO_ROOT / "assets" / "models" / "space" / "mobile_launcher_pad.glb",
    "perseverance_rover": REPO_ROOT / "assets" / "models" / "space" / "perseverance_rover.glb",
    "apollo_lunar_module": REPO_ROOT / "assets" / "models" / "space" / "apollo_lunar_module.glb",
    "iss": REPO_ROOT / "assets" / "models" / "space" / "iss.glb",
    "toy_car": REPO_ROOT / "assets" / "models" / "vehicles" / "toy_car.glb",
    "boat_wsail": REPO_ROOT / "assets" / "models" / "maritime" / "boat_wsail.glb",
    "sail_ship": REPO_ROOT / "assets" / "models" / "maritime" / "sail_ship.glb",
    "ship_cargo_a": REPO_ROOT / "assets" / "models" / "maritime" / "ship_cargo_a.glb",
    "asteroid_rock": REPO_ROOT / "assets" / "models" / "props" / "asteroid_rock.glb",
    "rock_large_a": REPO_ROOT / "assets" / "models" / "props" / "rock_large_a.glb",
    # A1-04 Kenney CC0-1.0 Game Arena visual skins (export_policy=game_only)
    "arena_turret_single": REPO_ROOT / "assets" / "models" / "arena" / "arena_turret_single.glb",
    "arena_turret_double": REPO_ROOT / "assets" / "models" / "arena" / "arena_turret_double.glb",
    "arena_cannon_classic": REPO_ROOT / "assets" / "models" / "arena" / "arena_cannon_classic.glb",
    "arena_catapult": REPO_ROOT / "assets" / "models" / "arena" / "arena_catapult.glb",
    "arena_ballista": REPO_ROOT / "assets" / "models" / "arena" / "arena_ballista.glb",
    "arena_turret_td": REPO_ROOT / "assets" / "models" / "arena" / "arena_turret_td.glb",
    "arena_kinetic_slug": REPO_ROOT / "assets" / "models" / "arena" / "arena_kinetic_slug.glb",
    "arena_kinetic_pod": REPO_ROOT / "assets" / "models" / "arena" / "arena_kinetic_pod.glb",
    "arena_armored_rover": REPO_ROOT / "assets" / "models" / "arena" / "arena_armored_rover.glb",
    "arena_craft_speeder": REPO_ROOT / "assets" / "models" / "arena" / "arena_craft_speeder.glb",
    # A1-04 Kenney CC0-1.0 Water-rocket & Modular rocket parts
    "water_bottle_prop": REPO_ROOT / "assets" / "models" / "space" / "water_bottle_prop.glb",
    "rocket_modular_base": REPO_ROOT / "assets" / "models" / "space" / "rocket_modular_base.glb",
    "rocket_modular_fins": REPO_ROOT / "assets" / "models" / "space" / "rocket_modular_fins.glb",
    "rocket_modular_fuel": REPO_ROOT / "assets" / "models" / "space" / "rocket_modular_fuel.glb",
    "rocket_modular_top": REPO_ROOT / "assets" / "models" / "space" / "rocket_modular_top.glb",
    # A1-04 Kenney CC0-1.0 Vehicles & Mission/Debris props
    "race_future": REPO_ROOT / "assets" / "models" / "vehicles" / "race_future.glb",
    "debris_plate": REPO_ROOT / "assets" / "models" / "props" / "debris_plate.glb",
    "debris_tire": REPO_ROOT / "assets" / "models" / "props" / "debris_tire.glb",
    "gate_finish": REPO_ROOT / "assets" / "models" / "props" / "gate_finish.glb",
    # FR-03 NASA additional hero spacecraft & crawler
    "ingenuity_helicopter": REPO_ROOT / "assets" / "models" / "space" / "ingenuity_helicopter.glb",
    "crawler_transporter": REPO_ROOT / "assets" / "models" / "space" / "crawler_transporter.glb",
    "mro_orbiter": REPO_ROOT / "assets" / "models" / "space" / "mro_orbiter.glb",
    "eo1_satellite": REPO_ROOT / "assets" / "models" / "space" / "eo1_satellite.glb",
    # FR-03 Quaternius CC0-1.0 stylized tracked game crawlers (export_policy=game_only) & bridge
    "arena_crawler_a": REPO_ROOT / "assets" / "models" / "arena" / "arena_crawler_a.glb",
    "arena_crawler_b": REPO_ROOT / "assets" / "models" / "arena" / "arena_crawler_b.glb",
    "street_bridge": REPO_ROOT / "assets" / "models" / "props" / "street_bridge.glb",
    # FR-03 Kenney CC0-1.0 industrial vehicles & destructible props
    "tractor_shovel": REPO_ROOT / "assets" / "models" / "vehicles" / "tractor_shovel.glb",
    "cargo_truck": REPO_ROOT / "assets" / "models" / "vehicles" / "cargo_truck.glb",
    "shipping_container": REPO_ROOT / "assets" / "models" / "props" / "shipping_container.glb",
    "road_bridge": REPO_ROOT / "assets" / "models" / "props" / "road_bridge.glb",
    "industrial_tank": REPO_ROOT / "assets" / "models" / "props" / "industrial_tank.glb",
    "fence_fortified": REPO_ROOT / "assets" / "models" / "props" / "fence_fortified.glb",
    "brick_stack": REPO_ROOT / "assets" / "models" / "props" / "brick_stack.glb",
    "barrier_damaged": REPO_ROOT / "assets" / "models" / "props" / "barrier_damaged.glb",
}

_COMPONENT_DTYPES: dict[int, np.dtype[Any]] = {
    5120: np.dtype("<i1"),
    5121: np.dtype("<u1"),
    5122: np.dtype("<i2"),
    5123: np.dtype("<u2"),
    5125: np.dtype("<u4"),
    5126: np.dtype("<f4"),
}

_TYPE_COUNTS: dict[str, int] = {
    "SCALAR": 1,
    "VEC2": 2,
    "VEC3": 3,
    "VEC4": 4,
    "MAT2": 4,
    "MAT3": 9,
    "MAT4": 16,
}

_DEFAULT_LIGHT_DIR = np.array([0.45, -0.55, 0.70], dtype=np.float64)
_DEFAULT_LIGHT_DIR /= np.linalg.norm(_DEFAULT_LIGHT_DIR)


@dataclass(frozen=True)
class GlbMesh:
    """Normalized solid triangle mesh ready for fast 3D software rasterization.

    Coordinates are converted to Kinetra's right-handed Z-up convention and
    normalized to fit inside a unit bounding box `[-0.5, +0.5]` along the
    largest extent (centered at origin).
    """

    tri_verts: np.ndarray  # (T, 3, 3) float64
    tri_normals: np.ndarray  # (T, 3) float64 unit face normals
    tri_colors: np.ndarray  # (T, 3) uint8 base RGB colors
    bounds_min: np.ndarray  # (3,) float64
    bounds_max: np.ndarray  # (3,) float64
    source_path: str
    raw_triangle_count: int


_MESH_CACHE: dict[tuple[str, int, str], GlbMesh] = {}
_GROUND_TEX_CACHE: dict[str, np.ndarray] = {}
_PLANET_TEX_CACHE: dict[str, np.ndarray] = {}


def _quat_xyzw_to_mat4(q: list[float]) -> np.ndarray:
    x, y, z, w = float(q[0]), float(q[1]), float(q[2]), float(q[3])
    n = math.sqrt(x * x + y * y + z * z + w * w)
    if n > 1e-12:
        x, y, z, w = x / n, y / n, z / n, w / n
    m = np.eye(4, dtype=np.float64)
    m[0, 0] = 1.0 - 2.0 * (y * y + z * z)
    m[0, 1] = 2.0 * (x * y - z * w)
    m[0, 2] = 2.0 * (x * z + y * w)
    m[1, 0] = 2.0 * (x * y + z * w)
    m[1, 1] = 1.0 - 2.0 * (x * x + z * z)
    m[1, 2] = 2.0 * (y * z - x * w)
    m[2, 0] = 2.0 * (x * z - y * w)
    m[2, 1] = 2.0 * (y * z + x * w)
    m[2, 2] = 1.0 - 2.0 * (x * x + y * y)
    return m


def _node_local_matrix(node: dict[str, Any]) -> np.ndarray:
    if "matrix" in node:
        return np.array(node["matrix"], dtype=np.float64).reshape((4, 4), order="F")
    t = node.get("translation", [0.0, 0.0, 0.0])
    r = node.get("rotation", [0.0, 0.0, 0.0, 1.0])
    s = node.get("scale", [1.0, 1.0, 1.0])
    mt = np.eye(4, dtype=np.float64)
    mt[0, 3], mt[1, 3], mt[2, 3] = float(t[0]), float(t[1]), float(t[2])
    mr = _quat_xyzw_to_mat4(r)
    ms = np.diag([float(s[0]), float(s[1]), float(s[2]), 1.0])
    return mt @ mr @ ms


def _collect_mesh_instances(
    doc: dict[str, Any],
    exclude_node_names: frozenset[str] = frozenset(),
) -> list[tuple[int, np.ndarray]]:
    """Walk the glTF scene graph and return `(mesh_index, world_mat4)` pairs."""
    nodes = doc.get("nodes", [])
    scenes = doc.get("scenes", [])
    if scenes:
        scene_idx = doc.get("scene", 0)
        roots = scenes[scene_idx].get("nodes", [])
    else:
        roots = list(range(len(nodes)))

    out: list[tuple[int, np.ndarray]] = []

    def visit(idx: int, parent_mat: np.ndarray) -> None:
        node = nodes[idx]
        if str(node.get("name", "")) in exclude_node_names:
            return
        world = parent_mat @ _node_local_matrix(node)
        if "mesh" in node:
            out.append((int(node["mesh"]), world))
        for child in node.get("children", ()):
            visit(int(child), world)

    ident = np.eye(4, dtype=np.float64)
    for r in roots:
        visit(int(r), ident)
    return out


def _read_glb_chunks(path: Path) -> tuple[dict[str, Any], bytes]:
    raw = path.read_bytes()
    if len(raw) < 20:
        raise ValueError(f"{path}: GLB file too short")
    magic, version, _total_len = struct.unpack_from("<4sII", raw, 0)
    if magic != b"glTF" or version != 2:
        raise ValueError(f"{path}: invalid GLB header {magic!r} v{version}")
    offset = 12
    json_doc: dict[str, Any] | None = None
    bin_data = b""
    while offset + 8 <= len(raw):
        chunk_len, chunk_type = struct.unpack_from("<I4s", raw, offset)
        offset += 8
        chunk_bytes = raw[offset : offset + chunk_len]
        offset += chunk_len
        if chunk_type == b"JSON":
            json_doc = json.loads(chunk_bytes.decode("utf-8"))
        elif chunk_type == b"BIN\x00":
            bin_data = chunk_bytes
    if json_doc is None:
        raise ValueError(f"{path}: missing JSON chunk")
    return json_doc, bin_data


def _read_accessor(doc: dict[str, Any], bin_data: bytes, acc_idx: int) -> np.ndarray | None:
    acc = doc["accessors"][acc_idx]
    if "bufferView" not in acc:
        return None
    bv = doc["bufferViews"][acc["bufferView"]]
    dtype = _COMPONENT_DTYPES[acc["componentType"]]
    n_comp = _TYPE_COUNTS[acc["type"]]
    count = int(acc["count"])
    base_off = int(bv.get("byteOffset", 0)) + int(acc.get("byteOffset", 0))
    stride = int(bv.get("byteStride", 0))
    elem_bytes = dtype.itemsize * n_comp

    if stride == 0 or stride == elem_bytes:
        arr = np.frombuffer(bin_data, dtype=dtype, count=count * n_comp, offset=base_off)
        arr = arr.reshape((count, n_comp)) if n_comp > 1 else arr.reshape((count,))
    else:
        rows = np.empty((count, n_comp), dtype=dtype)
        for i in range(count):
            off = base_off + i * stride
            rows[i] = np.frombuffer(bin_data, dtype=dtype, count=n_comp, offset=off)
        arr = rows if n_comp > 1 else rows.reshape((count,))

    if acc.get("normalized", False):
        if dtype == np.dtype("<u1"):
            arr = arr.astype(np.float64) / 255.0
        elif dtype == np.dtype("<u2"):
            arr = arr.astype(np.float64) / 65535.0
    return np.array(arr, copy=True)


def _decode_material_textures(
    doc: dict[str, Any],
    bin_data: bytes,
) -> tuple[list[np.ndarray], list[np.ndarray | None]]:
    """Return `(base_colors_rgb, base_textures_rgb_arrays)` indexed by material id."""
    materials = doc.get("materials", [])
    textures = doc.get("textures", [])
    images = doc.get("images", [])
    buffer_views = doc.get("bufferViews", [])

    img_cache: dict[int, np.ndarray | None] = {}

    def load_image(img_idx: int) -> np.ndarray | None:
        if img_idx in img_cache:
            return img_cache[img_idx]
        img_def = images[img_idx]
        if "bufferView" not in img_def:
            img_cache[img_idx] = None
            return None
        bv = buffer_views[img_def["bufferView"]]
        bo = int(bv.get("byteOffset", 0))
        bl = int(bv["byteLength"])
        try:
            im = Image.open(io.BytesIO(bin_data[bo : bo + bl])).convert("RGB")
            if im.width > 256 or im.height > 256:
                im = im.resize((256, 256), Image.Resampling.BILINEAR)
            arr = np.asarray(im, dtype=np.uint8)
        except Exception:
            arr = None
        img_cache[img_idx] = arr
        return arr

    mat_colors: list[np.ndarray] = []
    mat_textures: list[np.ndarray | None] = []
    for mat in materials:
        pbr = mat.get("pbrMetallicRoughness", {})
        bc = pbr.get("baseColorFactor", [0.85, 0.87, 0.90, 1.0])
        rgb = np.array([max(0.0, min(1.0, float(bc[c]))) for c in range(3)], dtype=np.float64)
        tex_arr: np.ndarray | None = None
        bct = pbr.get("baseColorTexture")
        if isinstance(bct, dict) and "index" in bct:
            tex = textures[int(bct["index"])]
            src = tex.get("source")
            if src is None and "extensions" in tex:
                for ext_val in tex["extensions"].values():
                    if isinstance(ext_val, dict) and "source" in ext_val:
                        src = ext_val["source"]
                        break
            if src is not None:
                tex_arr = load_image(int(src))
        # Lift pitch-black panels slightly so shading stays legible on dark space backdrops
        if tex_arr is None and float(np.max(rgb)) < 0.08:
            rgb = np.array([0.18, 0.20, 0.24], dtype=np.float64)
        mat_colors.append(rgb)
        mat_textures.append(tex_arr)
    return mat_colors, mat_textures


def _sample_primitive_colors(
    tri_uvs: np.ndarray | None,
    n_tris: int,
    mat_idx: int | None,
    mat_colors: list[np.ndarray],
    mat_textures: list[np.ndarray | None],
) -> np.ndarray:
    """Compute per-triangle `(n_tris, 3)` uint8 colors from material color & optional texture."""
    if mat_idx is not None and 0 <= mat_idx < len(mat_colors):
        factor = mat_colors[mat_idx]
        tex = mat_textures[mat_idx]
    else:
        factor = np.array([0.84, 0.86, 0.90], dtype=np.float64)
        tex = None

    if tex is not None and tri_uvs is not None and tri_uvs.shape == (n_tris, 3, 2):
        uv_mid = np.mean(tri_uvs, axis=1)
        th, tw = tex.shape[0], tex.shape[1]
        u = np.mod(uv_mid[:, 0], 1.0)
        v = np.mod(uv_mid[:, 1], 1.0)
        px = np.clip((u * (tw - 1)).astype(np.int32), 0, tw - 1)
        py = np.clip((v * (th - 1)).astype(np.int32), 0, th - 1)
        sampled = tex[py, px].astype(np.float64) * factor[None, :]
        # Lift very dark texture patches slightly for readability in software rasterizer
        sampled = np.maximum(sampled, 28.0)
        return np.clip(sampled, 0.0, 255.0).astype(np.uint8)

    if tex is not None:
        avg = tex.reshape((-1, 3)).mean(axis=0) * factor
        col = np.clip(np.maximum(avg, 32.0), 0.0, 255.0).astype(np.uint8)
        return np.broadcast_to(col, (n_tris, 3)).copy()

    col = np.clip(factor * 255.0, 0.0, 255.0).astype(np.uint8)
    return np.broadcast_to(col, (n_tris, 3)).copy()


def _vertex_cluster_decimate(
    tri_verts: np.ndarray,
    tri_colors: np.ndarray,
    target_tris: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Solid watertight vertex-clustering mesh decimation (Rossignac-Borrel).

    Quantizes all triangle vertices onto a 3D voxel grid, merges vertices within
    each voxel to their centroid, discards triangles that collapse to < 3
    distinct voxels, and deduplicates coincident clustered faces. Preserves
    closed solid surfaces without the holes caused by naive index striding!
    """
    n_in = len(tri_verts)
    if n_in <= target_tris:
        return tri_verts, tri_colors

    flat = tri_verts.reshape((-1, 3))
    bmin = flat.min(axis=0)
    bmax = flat.max(axis=0)
    span = max(float(np.max(bmax - bmin)), 1e-9)

    def cluster_at_grid(grid_res: int) -> tuple[np.ndarray, np.ndarray]:
        q = np.floor(((flat - bmin[None, :]) / span) * float(grid_res)).astype(np.int64)
        q = np.clip(q, 0, grid_res)
        # Pack (qx, qy, qz) into a single int64 voxel key
        stride_g = grid_res + 1
        keys = q[:, 0] * (stride_g * stride_g) + q[:, 1] * stride_g + q[:, 2]
        uniq_keys, inv = np.unique(keys, return_inverse=True)
        n_cells = len(uniq_keys)

        # Compute centroid of each occupied voxel
        counts = np.bincount(inv, minlength=n_cells).astype(np.float64)
        cx = np.bincount(inv, weights=flat[:, 0], minlength=n_cells) / counts
        cy = np.bincount(inv, weights=flat[:, 1], minlength=n_cells) / counts
        cz = np.bincount(inv, weights=flat[:, 2], minlength=n_cells) / counts
        centroids = np.stack([cx, cy, cz], axis=-1)

        tri_vids = inv.reshape((n_in, 3))
        # Keep non-degenerate triangles with 3 distinct voxel corners
        non_deg = (tri_vids[:, 0] != tri_vids[:, 1]) & (tri_vids[:, 1] != tri_vids[:, 2]) & (tri_vids[:, 0] != tri_vids[:, 2])
        if not np.any(non_deg):
            return np.empty((0, 3, 3), dtype=np.float64), np.empty((0, 3), dtype=np.uint8)

        kept_vids = tri_vids[non_deg]
        kept_cols = tri_colors[non_deg]

        # Deduplicate unordered voxel-triple faces
        sorted_vids = np.sort(kept_vids, axis=1)
        m = np.int64(n_cells + 1)
        face_keys = sorted_vids[:, 0] * (m * m) + sorted_vids[:, 1] * m + sorted_vids[:, 2]
        _, first_idx = np.unique(face_keys, return_index=True)

        final_vids = kept_vids[first_idx]
        final_cols = kept_cols[first_idx]
        return centroids[final_vids], final_cols

    # Binary search grid resolution in [8, 96] to land close to target_tris without exceeding it much
    lo, hi = 8, 96
    best_v, best_c = None, None
    for _ in range(7):
        mid = (lo + hi) // 2
        cv, cc = cluster_at_grid(mid)
        if len(cv) == 0:
            lo = mid + 1
            continue
        if len(cv) <= target_tris:
            best_v, best_c = cv, cc
            lo = mid + 1
        else:
            if best_v is None or len(cv) < len(best_v):
                best_v, best_c = cv, cc
            hi = mid - 1
        if lo > hi:
            break

    if best_v is None or len(best_v) == 0:
        idx = np.linspace(0, n_in - 1, target_tris, dtype=np.int64)
        return tri_verts[idx], tri_colors[idx]

    # If still slightly above target_tris, keep the largest-area triangles first so silhouette stays solid
    if len(best_v) > target_tris:
        areas = np.linalg.norm(
            np.cross(best_v[:, 1, :] - best_v[:, 0, :], best_v[:, 2, :] - best_v[:, 0, :]),
            axis=1,
        )
        top_idx = np.argpartition(areas, -target_tris)[-target_tris:]
        best_v = best_v[top_idx]
        best_c = best_c[top_idx]
    return best_v, best_c


def _find_draco_dir() -> Path | None:
    """Locate Three.js bundled glTF Draco WASM decoder in workspace node_modules."""
    candidates = [
        REPO_ROOT / "tools" / "gltf-check" / "node_modules" / "three" / "examples" / "jsm" / "libs" / "draco" / "gltf",
        REPO_ROOT / "node_modules" / "three" / "examples" / "jsm" / "libs" / "draco" / "gltf",
    ]
    pnpm_dir = REPO_ROOT / "node_modules" / ".pnpm"
    if pnpm_dir.is_dir():
        for entry in sorted(pnpm_dir.glob("three@*/node_modules/three/examples/jsm/libs/draco/gltf")):
            candidates.append(entry)
    for c in candidates:
        if (c / "draco_decoder.js").is_file() and (c / "draco_decoder.wasm").is_file():
            return c
    return None


# Node helper decodes ALL Draco triangles and performs solid voxel vertex-clustering
# in JS before writing a tiny compact binary cache (~100 KB).
_DRACO_HELPER_JS = r"""
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const [glbPath, dracoDir, outPath, maxTrisStr] = process.argv.slice(2);
const targetTris = parseInt(maxTrisStr || "1400", 10);

const code = fs.readFileSync(path.join(dracoDir, "draco_decoder.js"), "utf8");
const req = createRequire(path.join(dracoDir, "draco_decoder.js"));
const sandbox = {
  require: req,
  __dirname: dracoDir,
  __filename: path.join(dracoDir, "draco_decoder.js"),
  WebAssembly, Buffer, Int8Array, Uint8Array, Int16Array, Uint16Array,
  Int32Array, Uint32Array, Float32Array, Float64Array, ArrayBuffer, DataView,
  Math, Date, Object, Array, Number, String, Boolean, Error, TypeError,
  RangeError, Promise, console, performance, TextDecoder, TextEncoder, process,
  setTimeout, clearTimeout,
};
sandbox.self = sandbox;
vm.runInNewContext(code, sandbox);
const wasmBinary = fs.readFileSync(path.join(dracoDir, "draco_decoder.wasm"));
const draco = await sandbox.DracoDecoderModule({ wasmBinary });

const raw = fs.readFileSync(glbPath);
const jsonLen = raw.readUInt32LE(12);
const doc = JSON.parse(raw.subarray(20, 20 + jsonLen).toString("utf8"));
const binOff = 20 + jsonLen + 8;

function quatToMat4(q) {
  let [x, y, z, w] = q;
  const n = Math.hypot(x, y, z, w) || 1;
  x /= n; y /= n; z /= n; w /= n;
  return [
    1 - 2*(y*y + z*z), 2*(x*y - z*w),     2*(x*z + y*w),     0,
    2*(x*y + z*w),     1 - 2*(x*x + z*z), 2*(y*z - x*w),     0,
    2*(x*z - y*w),     2*(y*z + x*w),     1 - 2*(x*x + y*y), 0,
    0, 0, 0, 1,
  ];
}
function mulMat4(a, b) {
  const out = new Array(16).fill(0);
  for (let r = 0; r < 4; r++)
    for (let c = 0; c < 4; c++) {
      let s = 0;
      for (let k = 0; k < 4; k++) s += a[r*4 + k] * b[k*4 + c];
      out[r*4 + c] = s;
    }
  return out;
}
function nodeMat(node) {
  if (node.matrix) {
    const m = node.matrix;
    return [m[0],m[4],m[8],m[12], m[1],m[5],m[9],m[13], m[2],m[6],m[10],m[14], m[3],m[7],m[11],m[15]];
  }
  const t = node.translation || [0,0,0];
  const r = node.rotation || [0,0,0,1];
  const s = node.scale || [1,1,1];
  return mulMat4(mulMat4([1,0,0,t[0], 0,1,0,t[1], 0,0,1,t[2], 0,0,0,1], quatToMat4(r)), [s[0],0,0,0, 0,s[1],0,0, 0,0,s[2],0, 0,0,0,1]);
}

const nodes = doc.nodes || [];
const scenes = doc.scenes || [];
const roots = scenes.length ? (scenes[doc.scene || 0].nodes || []) : nodes.map((_, i) => i);
const instances = [];
function visit(idx, parent) {
  const n = nodes[idx];
  const w = mulMat4(parent, nodeMat(n));
  if (n.mesh !== undefined) instances.push([n.mesh, w]);
  for (const ch of (n.children || [])) visit(ch, w);
}
for (const r of roots) visit(r, [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]);

// Decode all Draco primitives into typed arrays
const chunks = [];
let totalRawTris = 0;
let minX = Infinity, minY = Infinity, minZ = Infinity;
let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
const decoder = new draco.Decoder();

for (const [mIdx, wmat] of instances) {
  for (const p of (doc.meshes[mIdx].primitives || [])) {
    if ((p.mode ?? 4) !== 4) continue;
    const ext = p.extensions && p.extensions.KHR_draco_mesh_compression;
    if (!ext) continue;
    const bv = doc.bufferViews[ext.bufferView];
    const start = binOff + (bv.byteOffset || 0);
    const slice = raw.subarray(start, start + bv.byteLength);
    const buf = new draco.DecoderBuffer();
    buf.Init(new Int8Array(slice.buffer, slice.byteOffset, slice.byteLength), slice.byteLength);
    const mesh = new draco.Mesh();
    const st = decoder.DecodeBufferToMesh(buf, mesh);
    if (st.ok() && mesh.num_faces() > 0) {
      const posAttr = decoder.GetAttributeByUniqueId(mesh, ext.attributes.POSITION);
      const uvAttr = ext.attributes.TEXCOORD_0 !== undefined ? decoder.GetAttributeByUniqueId(mesh, ext.attributes.TEXCOORD_0) : null;
      const nPts = mesh.num_points();
      const nf = mesh.num_faces();
      totalRawTris += nf;

      const posArr = new draco.DracoFloat32Array();
      decoder.GetAttributeFloatForAllPoints(mesh, posAttr, posArr);
      const wPos = new Float32Array(nPts * 3);
      for (let i = 0; i < nPts; i++) {
        const px = posArr.GetValue(i*3), py = posArr.GetValue(i*3+1), pz = posArr.GetValue(i*3+2);
        const wx = wmat[0]*px + wmat[1]*py + wmat[2]*pz + wmat[3];
        const wy = wmat[4]*px + wmat[5]*py + wmat[6]*pz + wmat[7];
        const wz = wmat[8]*px + wmat[9]*py + wmat[10]*pz + wmat[11];
        wPos[i*3] = wx; wPos[i*3+1] = wy; wPos[i*3+2] = wz;
        if (wx < minX) minX = wx; if (wx > maxX) maxX = wx;
        if (wy < minY) minY = wy; if (wy > maxY) maxY = wy;
        if (wz < minZ) minZ = wz; if (wz > maxZ) maxZ = wz;
      }
      draco.destroy(posArr);

      let uvJS = null;
      if (uvAttr && uvAttr.num_components() >= 2) {
        const uvArr = new draco.DracoFloat32Array();
        decoder.GetAttributeFloatForAllPoints(mesh, uvAttr, uvArr);
        const nc = uvAttr.num_components();
        uvJS = new Float32Array(nPts * 2);
        for (let i = 0; i < nPts; i++) {
          uvJS[i*2] = uvArr.GetValue(i*nc);
          uvJS[i*2+1] = uvArr.GetValue(i*nc+1);
        }
        draco.destroy(uvArr);
      }

      const idxJS = new Uint32Array(nf * 3);
      const face = new draco.DracoInt32Array();
      for (let f = 0; f < nf; f++) {
        decoder.GetFaceFromMesh(mesh, f, face);
        idxJS[f*3] = face.GetValue(0);
        idxJS[f*3+1] = face.GetValue(1);
        idxJS[f*3+2] = face.GetValue(2);
      }
      draco.destroy(face);
      chunks.push({ wPos, uvJS, idxJS, matIdx: p.material ?? -1 });
    }
    draco.destroy(mesh);
    draco.destroy(buf);
  }
}
draco.destroy(decoder);

const span = Math.max(maxX - minX, maxY - minY, maxZ - minZ, 1e-6);

// Solid vertex-clustering decimation in JS
function clusterAt(G) {
  const cellMap = new Map();
  const sumX = [], sumY = [], sumZ = [], cnt = [];
  const strideG = G + 1;
  const strideG2 = strideG * strideG;

  function getCell(x, y, z) {
    let qx = Math.floor(((x - minX) / span) * G); if (qx < 0) qx = 0; else if (qx > G) qx = G;
    let qy = Math.floor(((y - minY) / span) * G); if (qy < 0) qy = 0; else if (qy > G) qy = G;
    let qz = Math.floor(((z - minZ) / span) * G); if (qz < 0) qz = 0; else if (qz > G) qz = G;
    const key = qx * strideG2 + qy * strideG + qz;
    let id = cellMap.get(key);
    if (id === undefined) {
      id = cnt.length;
      cellMap.set(key, id);
      sumX.push(x); sumY.push(y); sumZ.push(z); cnt.push(1);
    } else {
      sumX[id] += x; sumY[id] += y; sumZ[id] += z; cnt[id]++;
    }
    return id;
  }

  const faceSet = new Set();
  const kept = [];
  for (const ch of chunks) {
    const nPts = ch.wPos.length / 3;
    const ptCell = new Int32Array(nPts);
    for (let i = 0; i < nPts; i++) {
      ptCell[i] = getCell(ch.wPos[i*3], ch.wPos[i*3+1], ch.wPos[i*3+2]);
    }
    const nf = ch.idxJS.length / 3;
    for (let f = 0; f < nf; f++) {
      const i0 = ch.idxJS[f*3], i1 = ch.idxJS[f*3+1], i2 = ch.idxJS[f*3+2];
      const c0 = ptCell[i0], c1 = ptCell[i1], c2 = ptCell[i2];
      if (c0 === c1 || c1 === c2 || c0 === c2) continue;
      let a = c0, b = c1, c = c2;
      if (a > b) { const t = a; a = b; b = t; }
      if (b > c) { const t = b; b = c; c = t; }
      if (a > b) { const t = a; a = b; b = t; }
      const fkey = `${a}_${b}_${c}`;
      if (faceSet.has(fkey)) continue;
      faceSet.add(fkey);
      const uvs = ch.uvJS
        ? [ch.uvJS[i0*2], ch.uvJS[i0*2+1], ch.uvJS[i1*2], ch.uvJS[i1*2+1], ch.uvJS[i2*2], ch.uvJS[i2*2+1]]
        : [-1, -1, -1, -1, -1, -1];
      kept.push([c0, c1, c2, ch.matIdx, uvs]);
    }
  }
  const centroids = new Float32Array(cnt.length * 3);
  for (let i = 0; i < cnt.length; i++) {
    centroids[i*3] = sumX[i] / cnt[i];
    centroids[i*3+1] = sumY[i] / cnt[i];
    centroids[i*3+2] = sumZ[i] / cnt[i];
  }
  return { centroids, kept };
}

let lo = 10, hi = 64, best = null;
for (let iter = 0; iter < 6; iter++) {
  const mid = (lo + hi) >> 1;
  const res = clusterAt(mid);
  if (res.kept.length <= targetTris * 1.15) {
    best = res;
    lo = mid + 1;
  } else {
    if (!best || res.kept.length < best.kept.length) best = res;
    hi = mid - 1;
  }
  if (lo > hi) break;
}

const outVerts = [];
const outUvs = [];
const outMats = [];
for (const [c0, c1, c2, matIdx, uvs] of best.kept) {
  outVerts.push(
    best.centroids[c0*3], best.centroids[c0*3+1], best.centroids[c0*3+2],
    best.centroids[c1*3], best.centroids[c1*3+1], best.centroids[c1*3+2],
    best.centroids[c2*3], best.centroids[c2*3+1], best.centroids[c2*3+2],
  );
  outUvs.push(...uvs);
  outMats.push(matIdx);
}

const nTris = outMats.length;
const meta = JSON.stringify({ n_tris: nTris, raw_tris: totalRawTris });
const metaBuf = Buffer.from(meta, "utf8");
const header = Buffer.alloc(4);
header.writeUInt32LE(metaBuf.length, 0);
fs.writeFileSync(outPath, Buffer.concat([
  header,
  metaBuf,
  Buffer.from(new Float32Array(outVerts).buffer),
  Buffer.from(new Float32Array(outUvs).buffer),
  Buffer.from(new Int32Array(outMats).buffer),
]));
"""


def _decode_draco_glb_triangles(
    path: Path,
    doc: dict[str, Any],
    bin_data: bytes,
    max_triangles: int,
) -> tuple[np.ndarray, np.ndarray, int]:
    """Decode & vertex-cluster Draco-compressed GLB triangles via workspace Three.js Draco WASM."""
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    file_sig = hashlib.sha256(f"v2:{path.resolve()}:{path.stat().st_size}:{max_triangles}".encode()).hexdigest()[:16]
    cache_file = CACHE_DIR / f"{path.stem}-{file_sig}.dracocache"

    if not cache_file.is_file():
        draco_dir = _find_draco_dir()
        if draco_dir is None:
            raise RuntimeError(f"Draco decoder not found in workspace node_modules for {path}")
        helper_js = CACHE_DIR / "_decode_draco_v2.mjs"
        helper_js.write_text(_DRACO_HELPER_JS, encoding="utf-8")
        proc = subprocess.run(
            ["node", str(helper_js), str(path), str(draco_dir), str(cache_file), str(max_triangles)],
            capture_output=True,
            text=True,
            timeout=90,
            check=False,
        )
        if proc.returncode != 0 or not cache_file.is_file():
            raise RuntimeError(f"Draco decode failed for {path}: {proc.stderr.strip()}")

    blob = cache_file.read_bytes()
    meta_len = struct.unpack_from("<I", blob, 0)[0]
    meta = json.loads(blob[4 : 4 + meta_len].decode("utf-8"))
    n_tris = int(meta["n_tris"])
    raw_tris = int(meta["raw_tris"])
    off = 4 + meta_len
    v_bytes = n_tris * 9 * 4
    u_bytes = n_tris * 6 * 4
    verts = np.frombuffer(blob, dtype="<f4", count=n_tris * 9, offset=off).reshape((n_tris, 3, 3)).astype(np.float64)
    uvs = np.frombuffer(blob, dtype="<f4", count=n_tris * 6, offset=off + v_bytes).reshape((n_tris, 3, 2)).astype(np.float64)
    mats = np.frombuffer(blob, dtype="<i4", count=n_tris, offset=off + v_bytes + u_bytes)

    mat_colors, mat_textures = _decode_material_textures(doc, bin_data)
    colors = np.empty((n_tris, 3), dtype=np.uint8)
    for m_id in np.unique(mats):
        mask = mats == m_id
        sub_uvs = uvs[mask]
        has_uv = bool(np.all(sub_uvs >= -0.5))
        colors[mask] = _sample_primitive_colors(
            sub_uvs if has_uv else None,
            int(np.sum(mask)),
            int(m_id) if m_id >= 0 else None,
            mat_colors,
            mat_textures,
        )
    return verts, colors, raw_tris


def _extract_uncompressed_triangles(
    doc: dict[str, Any],
    bin_data: bytes,
    max_triangles: int,
    exclude_node_names: frozenset[str] = frozenset(),
) -> tuple[np.ndarray, np.ndarray, int]:
    """Pure-Python GLB triangle extraction + solid vertex-clustering decimation."""
    instances = _collect_mesh_instances(doc, exclude_node_names=exclude_node_names)
    meshes = doc.get("meshes", [])
    mat_colors, mat_textures = _decode_material_textures(doc, bin_data)

    all_verts: list[np.ndarray] = []
    all_colors: list[np.ndarray] = []
    total_raw_tris = 0

    for m_idx, wmat in instances:
        rot_scale = wmat[:3, :3]
        trans = wmat[:3, 3]
        for prim in meshes[m_idx].get("primitives", []):
            if prim.get("mode", 4) != 4:
                continue
            attrs = prim.get("attributes", {})
            if "POSITION" not in attrs:
                continue
            pos = _read_accessor(doc, bin_data, int(attrs["POSITION"]))
            if pos is None or len(pos) < 3:
                continue
            pos_world = pos.astype(np.float64) @ rot_scale.T + trans[None, :]

            uv: np.ndarray | None = None
            if "TEXCOORD_0" in attrs:
                uv_raw = _read_accessor(doc, bin_data, int(attrs["TEXCOORD_0"]))
                if uv_raw is not None and uv_raw.ndim == 2 and uv_raw.shape[1] >= 2:
                    uv = uv_raw[:, :2].astype(np.float64)

            if "indices" in prim:
                idx = _read_accessor(doc, bin_data, int(prim["indices"]))
                if idx is None or len(idx) < 3:
                    continue
                n_tri = len(idx) // 3
                tri_idx = idx[: n_tri * 3].reshape((n_tri, 3))
                tri_v = pos_world[tri_idx]
                tri_uv = uv[tri_idx] if uv is not None else None
            else:
                n_tri = len(pos_world) // 3
                tri_v = pos_world[: n_tri * 3].reshape((n_tri, 3, 3))
                tri_uv = uv[: n_tri * 3].reshape((n_tri, 3, 2)) if uv is not None else None

            if len(tri_v) == 0:
                continue
            total_raw_tris += len(tri_v)
            mat_idx = prim.get("material")
            tri_c = _sample_primitive_colors(
                tri_uv,
                len(tri_v),
                int(mat_idx) if mat_idx is not None else None,
                mat_colors,
                mat_textures,
            )
            all_verts.append(tri_v)
            all_colors.append(tri_c)

    if not all_verts:
        raise ValueError("GLB contains no readable triangles")

    merged_v = np.concatenate(all_verts, axis=0)
    merged_c = np.concatenate(all_colors, axis=0)
    dec_v, dec_c = _vertex_cluster_decimate(merged_v, merged_c, max_triangles)
    return dec_v, dec_c, total_raw_tris


def _convert_y_up_to_z_up(verts: np.ndarray, align_mode: str = "vehicle_x") -> np.ndarray:
    """Convert glTF right-handed Y-up `(x, y, z)` to Kinetra Z-up `(X, Y, Z)`."""
    z_up = np.empty_like(verts)
    z_up[..., 0] = verts[..., 0]
    z_up[..., 1] = -verts[..., 2]
    z_up[..., 2] = verts[..., 1]

    if align_mode in ("vehicle_x", "vehicle_x_flip"):
        flat = z_up.reshape((-1, 3))
        span = flat.max(axis=0) - flat.min(axis=0)
        if span[1] > span[0] * 1.05:
            rot = np.empty_like(z_up)
            rot[..., 0] = -z_up[..., 1]
            rot[..., 1] = z_up[..., 0]
            rot[..., 2] = z_up[..., 2]
            z_up = rot
        if align_mode == "vehicle_x_flip":
            z_up[..., 0] = -z_up[..., 0]
            z_up[..., 1] = -z_up[..., 1]
    return z_up


def load_glb_mesh(
    path: Path | str,
    *,
    max_triangles: int = 1400,
    align_mode: str = "vehicle_x",
    exclude_node_names: tuple[str, ...] = (),
) -> GlbMesh:
    """Load, convert to Z-up, vertex-cluster decimate, and normalize a `.glb` file."""
    p = Path(path)
    ex_set = frozenset(exclude_node_names)
    key = (str(p.resolve()), int(max_triangles), align_mode + ":" + ",".join(sorted(ex_set)))
    if key in _MESH_CACHE:
        return _MESH_CACHE[key]

    doc, bin_data = _read_glb_chunks(p)
    ext_req = set(doc.get("extensionsRequired", ()))
    ext_used = set(doc.get("extensionsUsed", ()))
    uses_draco = "KHR_draco_mesh_compression" in (ext_req | ext_used)

    if uses_draco:
        raw_verts, raw_colors, raw_count = _decode_draco_glb_triangles(p, doc, bin_data, max_triangles)
    else:
        raw_verts, raw_colors, raw_count = _extract_uncompressed_triangles(
            doc, bin_data, max_triangles, exclude_node_names=ex_set
        )

    verts = _convert_y_up_to_z_up(raw_verts, align_mode=align_mode)

    flat = verts.reshape((-1, 3))
    bmin = flat.min(axis=0)
    bmax = flat.max(axis=0)
    center = 0.5 * (bmin + bmax)
    max_span = max(float(np.max(bmax - bmin)), 1e-9)
    verts = (verts - center[None, None, :]) / max_span

    e1 = verts[:, 1, :] - verts[:, 0, :]
    e2 = verts[:, 2, :] - verts[:, 0, :]
    cross = np.cross(e1, e2)
    norms = np.linalg.norm(cross, axis=1, keepdims=True)
    valid = norms[:, 0] > 1e-12
    verts = verts[valid]
    colors = raw_colors[valid]
    normals = cross[valid] / norms[valid]

    nflat = verts.reshape((-1, 3))
    mesh = GlbMesh(
        tri_verts=verts,
        tri_normals=normals,
        tri_colors=colors,
        bounds_min=nflat.min(axis=0),
        bounds_max=nflat.max(axis=0),
        source_path=str(p),
        raw_triangle_count=raw_count,
    )
    _MESH_CACHE[key] = mesh
    return mesh


def load_named_model(name: str, *, max_triangles: int = 1400, align_mode: str = "vehicle_x") -> GlbMesh:
    """Load one of the registered Halo 3D GLB assets by short key."""
    if name not in MODEL_PATHS:
        raise KeyError(f"Unknown model {name!r}; expected one of {tuple(MODEL_PATHS)}")
    ex = ("Fabric",) if name == "toy_car" else ()
    return load_glb_mesh(MODEL_PATHS[name], max_triangles=max_triangles, align_mode=align_mode, exclude_node_names=ex)


def slice_mesh_by_z(mesh: GlbMesh, z_min: float, z_max: float) -> GlbMesh:
    """Return a sub-mesh containing triangles whose centroid Z lies in `[z_min, z_max]`."""
    cz = mesh.tri_verts[:, :, 2].mean(axis=1)
    mask = (cz >= z_min) & (cz <= z_max)
    if not np.any(mask):
        return mesh
    tv = mesh.tri_verts[mask]
    tn = mesh.tri_normals[mask]
    tc = mesh.tri_colors[mask]
    flat = tv.reshape((-1, 3))
    return GlbMesh(
        tri_verts=tv,
        tri_normals=tn,
        tri_colors=tc,
        bounds_min=flat.min(axis=0),
        bounds_max=flat.max(axis=0),
        source_path=mesh.source_path,
        raw_triangle_count=mesh.raw_triangle_count,
    )


def rasterize_glb_mesh(
    draw: ImageDraw.ImageDraw,
    mesh: GlbMesh,
    *,
    position: np.ndarray,
    rotation: np.ndarray,
    scale: float | np.ndarray,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    rect: tuple[int, int, int, int],
    focal: float,
    tint_rgb: tuple[int, int, int] | None = None,
    tint_strength: float = 0.0,
    light_dir: np.ndarray = _DEFAULT_LIGHT_DIR,
    min_z_cam: float = 0.08,
) -> int:
    """Project and rasterize a `GlbMesh` with painter's sort + Lambert/specular shading."""
    if len(mesh.tri_verts) == 0:
        return 0

    x0, y0, x1, y1 = rect
    cx = 0.5 * (x0 + x1)
    cy = 0.5 * (y0 + y1)

    if isinstance(scale, np.ndarray):
        scaled = mesh.tri_verts * scale[None, None, :]
    else:
        scaled = mesh.tri_verts * float(scale)

    world_v = np.einsum("tij,kj->tik", scaled, rotation) + position[None, None, :]
    world_n = mesh.tri_normals @ rotation.T

    rel = world_v - cam_pos[None, None, :]
    z_cam = np.einsum("tik,k->ti", rel, fwd)
    front_mask = np.all(z_cam > min_z_cam, axis=1)
    if not np.any(front_mask):
        return 0

    rel = rel[front_mask]
    z_cam = z_cam[front_mask]
    world_n = world_n[front_mask]
    colors = mesh.tri_colors[front_mask].astype(np.float64)

    x_cam = np.einsum("tik,k->ti", rel, right)
    y_cam = np.einsum("tik,k->ti", rel, up)
    sx = cx + focal * (x_cam / z_cam)
    sy = cy - focal * (y_cam / z_cam)

    in_x = np.any((sx >= x0 - 40) & (sx <= x1 + 40), axis=1)
    in_y = np.any((sy >= y0 - 40) & (sy <= y1 + 40), axis=1)
    vis = in_x & in_y
    if not np.any(vis):
        return 0

    sx = sx[vis]
    sy = sy[vis]
    z_cam = z_cam[vis]
    world_n = world_n[vis]
    colors = colors[vis]

    # Two-sided Lambert diffuse + Blinn-Phong specular highlight
    ndotl = np.abs(world_n @ light_dir)
    half_v = light_dir - fwd
    hn = float(np.linalg.norm(half_v))
    if hn > 1e-9:
        half_v = half_v / hn
    ndoth = np.abs(world_n @ half_v)
    spec = (ndoth ** 18) * 56.0

    if tint_rgb is not None and tint_strength > 0.0:
        t_arr = np.array(tint_rgb, dtype=np.float64)[None, :]
        colors = colors * (1.0 - tint_strength) + t_arr * tint_strength

    diffuse = 0.38 + 0.62 * ndotl
    shaded = np.clip(colors * diffuse[:, None] + spec[:, None], 0.0, 255.0).astype(np.uint8)

    depths = z_cam.mean(axis=1)
    order = np.argsort(depths)[::-1]

    sx_list = sx[order].tolist()
    sy_list = sy[order].tolist()
    sh_list = shaded[order].tolist()
    polygon = draw.polygon

    for i in range(len(order)):
        px = sx_list[i]
        py = sy_list[i]
        c = sh_list[i]
        rgb = (c[0], c[1], c[2])
        # Same-color outline seals subpixel cracks between adjacent clustered triangles
        polygon([(px[0], py[0]), (px[1], py[1]), (px[2], py[2])], fill=rgb, outline=rgb)
    return len(order)


# ---------------------------------------------------------------------------
# Perspective-projected Poly Haven textured ground plane
# ---------------------------------------------------------------------------


def _load_ground_texture(planet: str) -> np.ndarray | None:
    if planet in _GROUND_TEX_CACHE:
        return _GROUND_TEX_CACHE[planet]
    p = GROUND_TEXTURE_PATHS.get(planet)
    if p is None or not p.is_file():
        return None
    im = Image.open(p).convert("RGB")
    if im.width > 512 or im.height > 512:
        im = im.resize((512, 512), Image.Resampling.BILINEAR)
    arr = np.asarray(im, dtype=np.float32)
    _GROUND_TEX_CACHE[planet] = arr
    return arr


def render_textured_ground(
    panel: Image.Image,
    *,
    planet: str,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    focal: float,
    fog_color: tuple[int, int, int],
    tile_size_m: float = 2.2,
    fog_distance_m: float = 18.0,
    ground_z: float = 0.0,
) -> bool:
    """Ray-cast `z = ground_z` plane and sample Poly Haven CC0 albedo texture with fog."""
    tex = _load_ground_texture(planet)
    if tex is None:
        return False
    cam_z_rel = float(cam_pos[2]) - ground_z
    if cam_z_rel <= 1e-4:
        return False

    w, h = panel.size
    cx = 0.5 * w
    cy = 0.5 * h

    sw = max(2, (w + 1) // 2)
    sh = max(2, (h + 1) // 2)
    xs = (np.linspace(0.5, w - 0.5, sw, dtype=np.float32) - np.float32(cx)) / np.float32(focal)
    ys_all = (np.float32(cy) - np.linspace(0.5, h - 0.5, sh, dtype=np.float32)) / np.float32(focal)

    rz_row = np.float32(fwd[2]) + ys_all * np.float32(up[2])
    rx_max_z = abs(float(right[2])) * float(np.max(np.abs(xs)))
    ground_rows = np.nonzero(rz_row - rx_max_z < -1e-4)[0]
    if len(ground_rows) == 0:
        return False

    sy_start = int(ground_rows[0])
    ys_sub = ys_all[sy_start:]

    ray_x = np.float32(fwd[0]) + ys_sub[:, None] * np.float32(up[0]) + xs[None, :] * np.float32(right[0])
    ray_y = np.float32(fwd[1]) + ys_sub[:, None] * np.float32(up[1]) + xs[None, :] * np.float32(right[1])
    ray_z = np.float32(fwd[2]) + ys_sub[:, None] * np.float32(up[2]) + xs[None, :] * np.float32(right[2])

    valid = ray_z < np.float32(-1e-4)
    if not np.any(valid):
        return False

    safe_rz = np.where(valid, ray_z, np.float32(-1.0))
    t = np.float32(-cam_z_rel) / safe_rz

    wx = np.float32(cam_pos[0]) + t * ray_x
    wy = np.float32(cam_pos[1]) + t * ray_y

    th, tw = tex.shape[0], tex.shape[1]
    inv_tile = np.float32(1.0 / max(1e-3, tile_size_m))
    u = np.mod(wx * inv_tile, np.float32(1.0))
    v = np.mod(wy * inv_tile, np.float32(1.0))
    tx = np.clip((u * np.float32(tw - 1)).astype(np.int32), 0, tw - 1)
    ty = np.clip((v * np.float32(th - 1)).astype(np.int32), 0, th - 1)

    sampled = tex[ty, tx]

    fog_alpha = 1.0 - np.exp(-np.clip(t, 0.0, 1e6) / np.float32(max(1.0, fog_distance_m)))
    fog_alpha = np.clip(fog_alpha, 0.0, 0.96)[:, :, None]
    fog_arr = np.array(fog_color, dtype=np.float32)[None, None, :]
    blended = sampled * (np.float32(1.0) - fog_alpha) + fog_arr * fog_alpha
    out_small = np.where(valid[:, :, None], blended, fog_arr)

    y_full = min(h - 1, sy_start * 2)
    nh_full = h - y_full
    ground_img = Image.fromarray(np.clip(out_small, 0.0, 255.0).astype(np.uint8), mode="RGB").resize(
        (w, nh_full), Image.Resampling.BILINEAR
    )
    panel.paste(ground_img, (0, y_full))
    return True


# ---------------------------------------------------------------------------
# Vectorized ray-sphere 2K textured planet globe renderer
# ---------------------------------------------------------------------------


def _load_planet_texture(planet: str) -> np.ndarray | None:
    if planet in _PLANET_TEX_CACHE:
        return _PLANET_TEX_CACHE[planet]
    p = PLANET_TEXTURE_PATHS.get(planet)
    if p is None or not p.is_file():
        return None
    im = Image.open(p).convert("RGB")
    if im.width > 1024 or im.height > 512:
        im = im.resize((1024, 512), Image.Resampling.BILINEAR)
    arr = np.asarray(im, dtype=np.float32)
    _PLANET_TEX_CACHE[planet] = arr
    return arr


def render_textured_planet_globe(
    panel: Image.Image,
    *,
    planet: str,
    cam_pos: np.ndarray,
    right: np.ndarray,
    up: np.ndarray,
    fwd: np.ndarray,
    fov_deg: float,
    radius_m: float,
    sun_dir: np.ndarray | None = None,
    spin_rad: float = 0.35,
) -> bool:
    """Vectorized ray-sphere equirectangular 2K planet globe with sunlight & atmosphere rim."""
    tex = _load_planet_texture(planet)
    if tex is None:
        return False

    w, h = panel.size
    cx = 0.5 * w
    cy = 0.5 * h
    focal = (0.5 * h) / math.tan(math.radians(0.5 * fov_deg))

    rel_c = -cam_pos
    zc = float(np.dot(rel_c, fwd))
    dist = float(np.linalg.norm(cam_pos))
    if zc <= 0.0 or dist <= radius_m * 1.001:
        return False

    xc = float(np.dot(rel_c, right))
    yc = float(np.dot(rel_c, up))
    scx = cx + focal * (xc / zc)
    scy = cy - focal * (yc / zc)
    sin_a = min(0.99, (radius_m * 1.12) / dist)
    r_px = focal * (sin_a / max(0.05, math.sqrt(1.0 - sin_a * sin_a))) + 8.0

    bx0 = max(0, int(math.floor(scx - r_px)))
    by0 = max(0, int(math.floor(scy - r_px)))
    bx1 = min(w, int(math.ceil(scx + r_px)))
    by1 = min(h, int(math.ceil(scy + r_px)))
    if bx1 <= bx0 or by1 <= by0:
        return False

    cam_u = (cam_pos / radius_m).astype(np.float32)
    r_u = right.astype(np.float32)
    u_u = up.astype(np.float32)
    f_u = fwd.astype(np.float32)

    bw = bx1 - bx0
    bh = by1 - by0
    use_half = (bw * bh) > 90_000
    if use_half:
        sw = max(2, (bw + 1) // 2)
        sh = max(2, (bh + 1) // 2)
        xs = (np.linspace(bx0 + 0.5, bx1 - 0.5, sw, dtype=np.float32) - np.float32(cx)) / np.float32(focal)
        ys = (np.float32(cy) - np.linspace(by0 + 0.5, by1 - 0.5, sh, dtype=np.float32)) / np.float32(focal)
    else:
        xs = (np.arange(bx0, bx1, dtype=np.float32) - np.float32(cx)) / np.float32(focal)
        ys = (np.float32(cy) - np.arange(by0, by1, dtype=np.float32)) / np.float32(focal)

    dx = f_u[0] + ys[:, None] * u_u[0] + xs[None, :] * r_u[0]
    dy = f_u[1] + ys[:, None] * u_u[1] + xs[None, :] * r_u[1]
    dz = f_u[2] + ys[:, None] * u_u[2] + xs[None, :] * r_u[2]
    inv_len = np.float32(1.0) / np.sqrt(dx * dx + dy * dy + dz * dz)
    dx *= inv_len
    dy *= inv_len
    dz *= inv_len

    b = cam_u[0] * dx + cam_u[1] * dy + cam_u[2] * dz
    c = float(np.dot(cam_u, cam_u) - 1.0)
    disc = b * b - np.float32(c)

    crop_im = panel.crop((bx0, by0, bx1, by1))
    if use_half:
        sub = np.asarray(crop_im.resize((len(xs), len(ys)), Image.Resampling.BILINEAR), dtype=np.float32).copy()
    else:
        sub = np.asarray(crop_im, dtype=np.float32).copy()

    if planet in ("earth", "mars"):
        atm_r = np.float32(1.065 if planet == "earth" else 1.045)
        c_atm = float(np.dot(cam_u, cam_u) - float(atm_r * atm_r))
        disc_atm = b * b - np.float32(c_atm)
        halo_mask = (disc_atm > 0.0) & (disc <= 0.0)
        if np.any(halo_mask):
            d_perp2 = np.maximum(np.float32(0.0), np.float32(np.dot(cam_u, cam_u)) - b * b)
            d_perp = np.sqrt(d_perp2)
            falloff = np.clip((atm_r - d_perp) / (atm_r - np.float32(1.0)), 0.0, 1.0) ** 2.2
            halo_col = np.array([86.0, 174.0, 255.0] if planet == "earth" else [236.0, 140.0, 96.0], dtype=np.float32)
            alpha = (falloff * np.float32(0.65))[halo_mask, None]
            sub[halo_mask] = sub[halo_mask] * (np.float32(1.0) - alpha) + halo_col[None, :] * alpha

    hit = disc > 0.0
    if not np.any(hit):
        out_im = Image.fromarray(np.clip(sub, 0, 255).astype(np.uint8), mode="RGB")
        if use_half:
            out_im = out_im.resize((bw, bh), Image.Resampling.BILINEAR)
        panel.paste(out_im, (bx0, by0))
        return True

    t_hit = -b[hit] - np.sqrt(disc[hit])
    if not np.any(t_hit > 0.0):
        return False

    nx = cam_u[0] + t_hit * dx[hit]
    ny = cam_u[1] + t_hit * dy[hit]
    nz = cam_u[2] + t_hit * dz[hit]

    lon = np.arctan2(ny, nx) + np.float32(spin_rad)
    lat = np.arcsin(np.clip(nz, np.float32(-1.0), np.float32(1.0)))
    u = np.mod(lon / np.float32(2.0 * math.pi) + np.float32(0.5), np.float32(1.0))
    v = np.float32(0.5) - lat / np.float32(math.pi)

    th, tw = tex.shape[0], tex.shape[1]
    tx = np.clip((u * np.float32(tw - 1)).astype(np.int32), 0, tw - 1)
    ty = np.clip((v * np.float32(th - 1)).astype(np.int32), 0, th - 1)
    albedo = tex[ty, tx]

    if sun_dir is None:
        sdir = np.array([0.62, -0.56, 0.55], dtype=np.float32)
    else:
        sdir = sun_dir.astype(np.float32)
    sdir = sdir / np.float32(max(1e-6, float(np.linalg.norm(sdir))))
    ndotl = np.maximum(np.float32(0.0), nx * sdir[0] + ny * sdir[1] + nz * sdir[2])
    shade = np.float32(0.24) + np.float32(0.84) * ndotl
    lit = albedo * shade[:, None]

    if planet in ("earth", "mars"):
        ndotv = np.maximum(np.float32(0.0), -(nx * dx[hit] + ny * dy[hit] + nz * dz[hit]))
        fresnel = (np.float32(1.0) - ndotv) ** 3.0
        rim_col = np.array([96.0, 186.0, 255.0] if planet == "earth" else [238.0, 146.0, 102.0], dtype=np.float32)
        rim_w = (fresnel * (np.float32(0.32) + np.float32(0.42) * ndotl))[:, None]
        lit = lit * (np.float32(1.0) - rim_w) + rim_col[None, :] * rim_w

    sub[hit] = np.clip(lit, 0.0, 255.0)
    out_im = Image.fromarray(np.clip(sub, 0, 255).astype(np.uint8), mode="RGB")
    if use_half:
        out_im = out_im.resize((bw, bh), Image.Resampling.BILINEAR)
    panel.paste(out_im, (bx0, by0))
    return True
