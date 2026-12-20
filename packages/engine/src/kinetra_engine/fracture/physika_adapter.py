"""Physika (Jolt 5.7.0) fracture backend adapter (PH-01, #838).

Supports TWO explicitly license-guarded execution modes (zero top-level `import physika`
and zero PyPI `physika` dependency in `pyproject.toml`):

1. **Primary MIT/Apache-2.0 native standalone mode (`MIT_STANDALONE_ENGINE`)**:
   - Discovers a clean MIT/Apache-2.0 standalone installation via explicit `physika_home`,
     `KINETRA_PHYSIKA_HOME`, or `~/tools/physika-mit/`.
   - Runs `inspect_physika_installation` + `enforce_physika_license_policy` BEFORE loading
     `physika_vsim.py` or spawning `physika_engine`.
   - Builds a valid Physika intent-2 `.vsim` input directory using Kinetra's own MIT/Apache
     Voronoi pre-fracture (`voronoi.py`) / impact solid tables and `physika_vsim.write(...)`.
   - Invokes `physika_engine INPUT.vsim OUTPUT.vsim --threads N` as an isolated subprocess.
   - Reads `OUTPUT.vsim` poses, broken links, debris count, and sparse 8x8x8 dust density
     tiles via `physika_vsim.Reader` and converts them into `FractureTakeResult`.

2. **Optional Python `Scene`/`Take` adapter mode** (also drives `FakePhysikaModule` in
   offline CI tests and optional `SERVER_INTERNAL_ISOLATED` installations):
   - Duck-typed adapter over `physika.Scene` (`box`/`sphere`/`mesh`/`fracture`/`debris`/
     `smoke`/`bake` -> `Take.poses`/`Take.inspect`/`Take.field`).
   - When driven by an on-disk Python `physika` module, inspects its package directory
     via `physika_license.py` and fail-closed blocks GPL wheels under
     `DeploymentMode.REDISTRIBUTED_ARTIFACT`.

V1 / V5 / CB-03 invariants:
  - Enforces `guard_fracture_safety` on `scene_id` and every body/directive identifier.
  - Loads planetary gravity `(0.0, 0.0, -g)` and ground friction strictly from
    `data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body` (zero literals).
  - Maps Kinetra's 5 cited materials (`kinetra_core.material_catalog`) to Physika
    fracture/debris/smoke presets while retaining V5 provenance.
  - Attaches an 8-component H1 `PlatformTag` (`name="physika_jolt"`, `version="5.7.0"`),
    deterministic SHA-256 `trajectory_hash`, and `"단순화 모델(FEM 아님)"`.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import math
import os
import platform
import struct
import subprocess
import tempfile
import time
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

import numpy as np

from kinetra_core import PlatformTag, load_body
from kinetra_engine.run.platform_tag import _core_commit, _cpu_model, _image_digest, _os_kind

from .backend import (
    DustFieldFrame,
    FractureBackendError,
    FractureBodySpec,
    FractureDirective,
    FractureSceneSpec,
    FractureTakeResult,
    PiecePose,
    compute_take_trajectory_hash,
    normalize_quat_xyzw,
)
from .deformation import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_OUT_OF_MODEL,
    guard_fracture_safety,
    load_fracture_material,
)
from .physika_license import (
    DeploymentMode,
    PhysikaLicenseReport,
    PhysikaLicenseStatus,
    enforce_physika_license_policy,
    inspect_physika_installation,
    resolve_default_physika_home,
)
from .voronoi import MAX_ACTIVE_SHARDS, MIN_ACTIVE_SHARDS, fracture_box_voronoi

PHYSIKA_BACKEND_ID: str = "physika_jolt_5.7.0"
PHYSIKA_MAX_RECOMMENDED_SHARDS: int = 10000
PHYSIKA_JOLT_VERSION: str = "5.7.0"
PHYSIKA_DEFAULT_ITERATIONS: int = 10
PHYSIKA_DEFAULT_THREADS: int = 2
PHYSIKA_SUBPROCESS_TIMEOUT_S: float = 120.0

# Physika intent-2 stream IDs & ID encoding (`(stream << 48) | seq`)
_STREAM_LINKS: int = 1
_STREAM_OBJECTS: int = 2
_STREAM_PIECES: int = 3
_STREAM_DEBRIS_BASE: int = 4

# Physika engine/core/effects.h canonical debris & smoke profiles (MIT OR Apache-2.0)
_DEBRIS_PROFILES: dict[str, dict[str, float]] = {
    "concrete": {
        "length": 0.038,
        "width": 0.74,
        "thickness": 0.49,
        "count": 12.0,
        "launch": 0.43,
        "restitution": 0.31,
        "friction": 0.58,
    },
    "wood": {
        "length": 0.068,
        "width": 0.16,
        "thickness": 0.09,
        "count": 8.0,
        "launch": 0.55,
        "restitution": 0.24,
        "friction": 0.52,
    },
    "glass": {
        "length": 0.043,
        "width": 0.59,
        "thickness": 0.065,
        "count": 17.0,
        "launch": 0.63,
        "restitution": 0.39,
        "friction": 0.38,
    },
}

_SMOKE_PROFILES: dict[str, dict[str, float]] = {
    "concrete_dust": {"area": 0.18, "fall": 0.16, "life": 2.6},
    "wood_dust": {"area": 0.065, "fall": 0.28, "life": 1.7},
    "glass_dust": {"area": 0.018, "fall": 0.55, "life": 0.85},
}

_CHIP_INDEX: dict[str, int] = {"concrete": 0, "wood": 1, "glass": 2}


class PhysikaExecutionMode(StrEnum):
    """Explicit execution mode of `PhysikaFractureBackend`."""

    MIT_STANDALONE_ENGINE = "mit_standalone_engine"
    SERVER_INTERNAL_ISOLATED = "server_internal_isolated"


@dataclass(frozen=True)
class PhysikaMaterialMapping:
    """Mapping from a Kinetra V5 catalog material to Physika fracture & contact parameters."""

    kinetra_material_id: str
    physika_preset: str  # "concrete" | "wood" | "glass"
    smoke_material: str  # "concrete_dust" | "wood_dust" | "glass_dust"
    chip_index: int
    density_kg_m3: float
    strength_pa: float
    toughness_j_m2: float
    friction: float
    restitution: float
    linear_damping: float
    angular_damping: float
    source_badge: str
    source_ref: str


# Material preset mapping: Kinetra's 5 cited materials -> Physika's 3 chip/dust presets
# Restitution & damping are explicit simplified contact-model choices (not material datasheet constants);
# density, strength, elastic modulus, and friction are ALWAYS loaded from `kinetra_core.material_catalog`.
_MATERIAL_PRESET_TABLE: dict[str, tuple[str, float, float, float]] = {
    # material_id: (physika_preset, restitution, linear_damping, angular_damping)
    "cfrp-8552-as4-pw": ("glass", 0.18, 0.04, 0.10),
    "al6061-t6": ("concrete", 0.25, 0.03, 0.08),
    "steel-a36": ("concrete", 0.20, 0.03, 0.08),
    "ti-6al-4v": ("concrete", 0.22, 0.03, 0.08),
    "pom-delrin-150": ("wood", 0.30, 0.05, 0.12),
}


def map_kinetra_material_to_physika(material_id: str) -> PhysikaMaterialMapping:
    """Map a Kinetra 5-material catalog entry to Physika fracture/contact properties with V5 provenance."""
    material, profile = load_fracture_material(material_id)
    preset, restitution, lin_damp, ang_damp = _MATERIAL_PRESET_TABLE.get(
        material.id,
        ("glass" if profile.is_brittle else "concrete", 0.20, 0.04, 0.10),
    )
    sy = float(material.yield_strength.value)
    e_mod = float(material.elastic_modulus.value)
    # Simplified fracture toughness proxy G_c ~ (Sy^2 / E) * L_ref (L_ref = 0.005 m)
    toughness = max(10.0, (sy * sy / max(e_mod, 1.0)) * 0.005)
    return PhysikaMaterialMapping(
        kinetra_material_id=material.id,
        physika_preset=preset,
        smoke_material=f"{preset}_dust",
        chip_index=_CHIP_INDEX[preset],
        density_kg_m3=float(material.density.value),
        strength_pa=sy,
        toughness_j_m2=toughness,
        friction=float(material.friction.value),
        restitution=restitution,
        linear_damping=lin_damp,
        angular_damping=ang_damp,
        source_badge=str(material.density.badge.value),
        source_ref=material.density.source.ref,
    )


def _make_id(stream: int, seq: int) -> int:
    return (int(stream) << 48) | int(seq)


def _box_mesh_vertices_triangles(size_m: tuple[float, float, float]) -> tuple[list[tuple[float, float, float]], list[tuple[int, int, int]]]:
    """Build a closed, outward-wound unit-centered triangulated box mesh for Physika impact fracture."""
    hx, hy, hz = size_m[0] * 0.5, size_m[1] * 0.5, size_m[2] * 0.5
    verts = [
        (-hx, -hy, -hz),
        (hx, -hy, -hz),
        (hx, hy, -hz),
        (-hx, hy, -hz),
        (-hx, -hy, hz),
        (hx, -hy, hz),
        (hx, hy, hz),
        (-hx, hy, hz),
    ]
    tris = [
        (0, 2, 1), (0, 3, 2),  # -Z
        (4, 5, 6), (4, 6, 7),  # +Z
        (0, 1, 5), (0, 5, 4),  # -Y
        (2, 3, 7), (2, 7, 6),  # +Y
        (0, 4, 7), (0, 7, 3),  # -X
        (1, 2, 6), (1, 6, 5),  # +X
    ]
    return verts, tris


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return f"sha256:{h.hexdigest()}"


def _build_physika_platform_tag(
    spec: FractureSceneSpec,
    *,
    threads: int,
    native_engine_path: Path | None,
    execution_mode: PhysikaExecutionMode,
) -> PlatformTag:
    """Build a valid 8-component H1 `PlatformTag` for a Physika (Jolt 5.7.0) run."""
    dt = 1.0 / float(spec.fps * spec.substeps)
    if native_engine_path is not None and native_engine_path.is_file():
        engine_block: dict[str, Any] = {
            "name": "physika_jolt",
            "version": PHYSIKA_JOLT_VERSION,
            "distribution": "custom_build",
            "compiler": "cmake-release-mit-apache-only",
            "build_flags": f"mode={execution_mode.value};binary={_sha256_file(native_engine_path)}",
        }
    else:
        engine_block = {
            "name": "physika_jolt",
            "version": PHYSIKA_JOLT_VERSION,
            "distribution": "custom_build",
            "compiler": "python-adapter",
            "build_flags": f"mode={execution_mode.value}",
        }

    return PlatformTag.model_validate(
        {
            "os": {"kind": _os_kind(), "kernel_release": platform.release()},
            "cpu": {"architecture": platform.machine(), "model": _cpu_model()},
            "image_digest": _image_digest(),
            "engine": engine_block,
            "runtime": {"python": platform.python_version(), "numpy": np.__version__},
            "core_build": {"commit": _core_commit()},
            "compute": {
                "integrator": "jolt_symplectic_euler",
                "timestep_s": float(dt),
                "substeps_per_tick": int(spec.substeps),
                "solver": {
                    "solver": "jolt_pgs",
                    "iterations": float(PHYSIKA_DEFAULT_ITERATIONS),
                    "fps": float(spec.fps),
                },
            },
            "threads": {"physics": int(threads), "solver": int(threads)},
        }
    )


def _load_vsim_module(vsim_path: Path) -> Any:
    """Dynamically load the verified MIT/Apache `physika_vsim.py` without mutating `sys.path`."""
    spec = importlib.util.spec_from_file_location("_kinetra_physika_vsim", str(vsim_path))
    if spec is None or spec.loader is None:
        raise FractureBackendError(f"Could not create module spec for {vsim_path}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _intent2_base_schemas() -> dict[str, list[dict[str, Any]]]:
    """Exact Physika intent-2 table schemas matching `engine/world/rigid.cpp` and `ref_break.vsim`."""
    return {
        "objects": [
            {"name": "id", "type": "u64", "roles": 1, "unit": ""},
            {"name": "key", "type": "u32", "roles": 1, "unit": ""},
            {"name": "owner", "type": "u32", "roles": 1, "unit": ""},
        ],
        "materials": [
            {"name": "strength", "type": "f32", "roles": 1, "unit": "Pa"},
            {"name": "density_kg", "type": "f32", "roles": 1, "unit": "kg/m^3"},
            {"name": "chip", "type": "u32", "roles": 1, "unit": ""},
        ],
        "pieces": [
            {"name": "id", "type": "u64", "roles": 3, "unit": ""},
            {"name": "P", "type": "f32x3", "roles": 3, "unit": "m"},
            {"name": "orient", "type": "f32x4", "roles": 3, "unit": ""},
            {"name": "v", "type": "f32x3", "roles": 3, "unit": "m/s"},
            {"name": "w", "type": "f32x3", "roles": 3, "unit": "rad/s"},
            {"name": "flags", "type": "u32", "roles": 3, "unit": ""},
            {"name": "mass", "type": "f32", "roles": 3, "unit": "kg"},
            {"name": "scale", "type": "f32x3", "roles": 3, "unit": ""},
            {"name": "proto", "type": "u32", "roles": 3, "unit": ""},
            {"name": "material", "type": "u32", "roles": 3, "unit": ""},
            {"name": "turn", "type": "f32x4", "roles": 1, "unit": ""},
            {"name": "rigid.order", "type": "u32", "roles": 0, "unit": ""},
            {"name": "rigid.active", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.mode", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.sleep", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.start_asleep", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.use_margin", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.mask", "type": "u32", "roles": 0, "unit": ""},
            {"name": "rigid.locks", "type": "u32", "roles": 0, "unit": ""},
            {"name": "rigid.parent", "type": "u64", "roles": 0, "unit": ""},
            {"name": "rigid.dynamic", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.friction", "type": "f32", "roles": 0, "unit": ""},
            {"name": "rigid.restitution", "type": "f32", "roles": 0, "unit": ""},
            {"name": "rigid.linear_damping", "type": "f32", "roles": 0, "unit": ""},
            {"name": "rigid.angular_damping", "type": "f32", "roles": 0, "unit": ""},
            {"name": "rigid.margin", "type": "f32", "roles": 0, "unit": "m"},
            {"name": "rigid.linear_sleep", "type": "f32", "roles": 0, "unit": "m/s"},
            {"name": "rigid.angular_sleep", "type": "f32", "roles": 0, "unit": "rad/s"},
        ],
        "links": [
            {"name": "id", "type": "u64", "roles": 3, "unit": ""},
            {"name": "a", "type": "u64", "roles": 3, "unit": ""},
            {"name": "b", "type": "u64", "roles": 3, "unit": ""},
            {"name": "type", "type": "u32", "roles": 3, "unit": ""},
            {"name": "broken", "type": "i64", "roles": 3, "unit": "tick"},
            {"name": "frame_a_P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "frame_a_orient", "type": "f32x4", "roles": 1, "unit": ""},
            {"name": "frame_b_P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "frame_b_orient", "type": "f32x4", "roles": 1, "unit": ""},
            {"name": "break_force", "type": "f32", "roles": 1, "unit": "N"},
            {"name": "area", "type": "f32", "roles": 1, "unit": "m^2"},
            {"name": "material", "type": "u32", "roles": 1, "unit": ""},
            {"name": "rigid.order", "type": "u32", "roles": 0, "unit": ""},
            {"name": "rigid.anchor_P", "type": "f32x3", "roles": 0, "unit": "m"},
            {"name": "rigid.anchor_orient", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.enabled", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.nocoll", "type": "u8", "roles": 0, "unit": ""},
            {"name": "rigid.limit0", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.limit1", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.limit2", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.limit3", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.limit4", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.limit5", "type": "f32x4", "roles": 0, "unit": ""},
            {"name": "rigid.motor_enabled", "type": "u8x2", "roles": 0, "unit": ""},
            {"name": "rigid.motor_velocity", "type": "f32x2", "roles": 0, "unit": ""},
            {"name": "rigid.motor_impulse", "type": "f32x2", "roles": 0, "unit": ""},
        ],
        "events": [
            {"name": "kind", "type": "u32", "roles": 1, "unit": ""},
            {"name": "tick", "type": "i64", "roles": 1, "unit": "tick"},
            {"name": "frac", "type": "f32", "roles": 1, "unit": ""},
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "N", "type": "f32x3", "roles": 1, "unit": ""},
            {"name": "v", "type": "f32x3", "roles": 1, "unit": "m/s"},
            {"name": "impulse", "type": "f32", "roles": 1, "unit": "N*s"},
            {"name": "a", "type": "u64", "roles": 1, "unit": ""},
            {"name": "b", "type": "u64", "roles": 1, "unit": ""},
            {"name": "material", "type": "u32", "roles": 1, "unit": ""},
            {"name": "site_first", "type": "u32", "roles": 1, "unit": ""},
            {"name": "site_count", "type": "u32", "roles": 1, "unit": ""},
            {"name": "link", "type": "u64", "roles": 1, "unit": ""},
            {"name": "rigid.speed", "type": "f32", "roles": 1, "unit": "m/s"},
            {"name": "rigid.yield", "type": "f32", "roles": 1, "unit": ""},
            {"name": "rigid.closing", "type": "f32", "roles": 1, "unit": "m/s"},
            {"name": "rigid.source_v", "type": "f32x3", "roles": 1, "unit": "m/s"},
            {"name": "rigid.emit", "type": "u8", "roles": 1, "unit": ""},
        ],
        "event_sites": [
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "area", "type": "f32", "roles": 1, "unit": "m^2"},
        ],
        "knots": [
            {"name": "id", "type": "u64", "roles": 1, "unit": ""},
            {"name": "frac", "type": "f32", "roles": 1, "unit": ""},
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "orient", "type": "f32x4", "roles": 1, "unit": ""},
            {"name": "v", "type": "f32x3", "roles": 1, "unit": "m/s"},
            {"name": "w", "type": "f32x3", "roles": 1, "unit": "rad/s"},
        ],
        "debris": [
            {"name": "id", "type": "u64", "roles": 1, "unit": ""},
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "rigid.euler", "type": "f32x3", "roles": 1, "unit": "rad"},
            {"name": "scale", "type": "f32x3", "roles": 1, "unit": ""},
            {"name": "material", "type": "u32", "roles": 1, "unit": ""},
            {"name": "rigid.first", "type": "i64", "roles": 1, "unit": "tick"},
            {"name": "rigid.last", "type": "i64", "roles": 1, "unit": "tick"},
        ],
    }


def _impact_schemas() -> dict[str, list[dict[str, Any]]]:
    """Physika intent-2 dynamic impact-fracture schemas (`engine/world/rigid.cpp`)."""
    return {
        "impact.sources": [
            {"name": "id", "type": "u64", "roles": 0, "unit": ""},
            {"name": "minimum", "type": "f32", "roles": 0, "unit": "m"},
            {"name": "stress", "type": "f32", "roles": 0, "unit": "Pa"},
            {"name": "work", "type": "f32", "roles": 0, "unit": ""},
            {"name": "seed", "type": "u32", "roles": 0, "unit": ""},
            {"name": "points", "type": "u32", "roles": 0, "unit": ""},
            {"name": "faces", "type": "u32", "roles": 0, "unit": ""},
        ],
        "impact.points": [
            {"name": "P", "type": "f32x3", "roles": 0, "unit": "m"},
        ],
        "impact.triangles": [
            {"name": "vertices", "type": "u32x3", "roles": 0, "unit": ""},
        ],
        "impact.births": [
            {"name": "id", "type": "u64", "roles": 1, "unit": ""},
            {"name": "parent", "type": "u64", "roles": 1, "unit": ""},
            {"name": "mass", "type": "f32", "roles": 1, "unit": "kg"},
            {"name": "points", "type": "u32", "roles": 1, "unit": ""},
            {"name": "faces", "type": "u32", "roles": 1, "unit": ""},
        ],
        "impact.vertices": [
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
        ],
        "impact.faces": [
            {"name": "vertices", "type": "u32x3", "roles": 1, "unit": ""},
            {"name": "source", "type": "i32", "roles": 1, "unit": ""},
        ],
        "impact.poses": [
            {"name": "id", "type": "u64", "roles": 1, "unit": ""},
            {"name": "P", "type": "f32x3", "roles": 1, "unit": "m"},
            {"name": "orient", "type": "f32x4", "roles": 1, "unit": ""},
        ],
    }


def _pack_col(fmt_char: str, flat_values: list[Any]) -> bytes:
    if not flat_values:
        return b""
    return struct.pack(f"<{len(flat_values)}{fmt_char}", *flat_values)


def _encode_body_shape(vsim: Any, body: FractureBodySpec) -> bytes:
    if body.shape == "box":
        assert body.size_m is not None
        hx, hy, hz = body.size_m[0] * 0.5, body.size_m[1] * 0.5, body.size_m[2] * 0.5
        return vsim.encode_shape({"kind": "BOX", "data": (hx, hy, hz)})
    if body.shape == "sphere":
        assert body.radius_m is not None
        return vsim.encode_shape({"kind": "SPHERE", "data": (float(body.radius_m),)})
    # mesh
    assert body.vertices is not None and body.triangles is not None
    if body.static:
        flat_tris: list[float] = []
        for i0, i1, i2 in body.triangles:
            for idx in (i0, i1, i2):
                flat_tris.extend(float(c) for c in body.vertices[idx])
        return vsim.encode_shape({"kind": "MESH", "data": flat_tris})
    flat_verts = [float(c) for v in body.vertices for c in v]
    return vsim.encode_shape({"kind": "CONVEX_HULL", "data": flat_verts})


def _write_native_vsim_scene(
    vsim: Any,
    input_dir: Path,
    spec: FractureSceneSpec,
    *,
    gravity_vec: tuple[float, float, float],
    ground_friction: float,
) -> tuple[dict[int, str], int]:
    """Write a complete MIT/Apache-2.0 Physika intent-2 `.vsim` scene directory.

    Returns `(piece_id_to_name, initial_shard_count)`.
    """
    directives_by_body: dict[str, FractureDirective] = {d.target_body: d for d in spec.directives}

    # Build deduplicated material table from Kinetra's 5-material catalog
    mat_index_by_id: dict[str, int] = {}
    mat_mappings: list[PhysikaMaterialMapping] = []
    for body in spec.bodies:
        if body.material_id not in mat_index_by_id:
            mat_index_by_id[body.material_id] = len(mat_mappings)
            mat_mappings.append(map_kinetra_material_to_physika(body.material_id))

    assets: dict[str, bytes] = {}
    prototypes: list[dict[str, Any]] = []
    proto_by_hash: dict[str, int] = {}

    def _register_shape(shape_bytes: bytes) -> int:
        key = vsim.digest(shape_bytes)
        if key not in proto_by_hash:
            assets[key] = shape_bytes
            proto_by_hash[key] = len(prototypes)
            prototypes.append(
                {
                    "collision": key,
                    "mesh": None,
                    "com": [0, 0, 0],
                    "inertia": [0, 0, 0, 0, 0, 0, 0, 0, 0],
                }
            )
        return proto_by_hash[key]

    # Object / piece / link registries
    obj_records: list[dict[str, Any]] = []
    slots: list[str] = []
    piece_rows: list[dict[str, Any]] = []
    link_rows: list[dict[str, Any]] = []
    piece_id_to_name: dict[int, str] = {}

    # Lineage spans per stream
    obj_lineage: list[dict[str, Any]] = []
    piece_lineage: list[dict[str, Any]] = []
    link_lineage: list[dict[str, Any]] = []

    obj_seq = 0
    piece_seq = 0
    link_seq = 0

    # Impact fracture source tables (populated if any directive has mode == "impact")
    impact_sources: list[dict[str, Any]] = []
    impact_points: list[float] = []
    impact_tris: list[int] = []

    total_precut_shards = 0

    for body in spec.bodies:
        mat_idx = mat_index_by_id[body.material_id]
        mat_map = mat_mappings[mat_idx]
        directive = directives_by_body.get(body.name)
        eff_friction = ground_friction if body.static else mat_map.friction

        if directive is not None and directive.mode == "precut" and not body.static:
            req_shards = directive.shard_count if directive.shard_count is not None else 12
            # Use Kinetra's own MIT/Apache Voronoi clipper (capped to [MIN_ACTIVE_SHARDS, MAX_ACTIVE_SHARDS])
            voronoi_shards = min(max(req_shards, MIN_ACTIVE_SHARDS), MAX_ACTIVE_SHARDS)
            if body.shape == "box" and body.size_m is not None:
                hx, hy, hz = body.size_m[0] * 0.5, body.size_m[1] * 0.5, body.size_m[2] * 0.5
            elif body.shape == "sphere" and body.radius_m is not None:
                hx = hy = hz = body.radius_m
            else:
                hx = hy = hz = 0.25

            cell_set = fracture_box_voronoi(
                (hx, hy, hz),
                shard_count=voronoi_shards,
                density_kg_m3=mat_map.density_kg_m3,
                seed=directive.seed,
            )
            total_precut_shards += cell_set.shard_count

            # Parent logical object for the fractured body (so debris/smoke can target body.name)
            parent_obj_id = _make_id(_STREAM_OBJECTS, obj_seq)
            obj_seq += 1
            obj_records.append(
                {
                    "key": body.name,
                    "name": body.name,
                    "id": str(parent_obj_id),
                    "parent": "0",
                    "piece": "0",
                    "link": "0",
                }
            )
            obj_lineage.append(
                {
                    "first": str(parent_obj_id),
                    "count": 1,
                    "parent": "0",
                    "root": str(parent_obj_id),
                    "cause": 0,
                    "tick": 0,
                }
            )

            shard_piece_ids: list[int] = []
            shard_world_positions: list[tuple[float, float, float]] = []
            scale_mass = body.mass_kg / max(cell_set.total_shard_mass_kg, 1e-12)

            for shard in cell_set.shards:
                s_name = f"{body.name}_shard_{shard.shard_id}"
                s_obj_id = _make_id(_STREAM_OBJECTS, obj_seq)
                obj_seq += 1
                s_piece_id = _make_id(_STREAM_PIECES, piece_seq)
                piece_seq += 1

                flat_verts = [float(c) for v in shard.vertices for c in v]
                shape_bytes = vsim.encode_shape({"kind": "CONVEX_HULL", "data": flat_verts})
                p_idx = _register_shape(shape_bytes)

                wx = body.position_m[0] + shard.centroid[0]
                wy = body.position_m[1] + shard.centroid[1]
                wz = body.position_m[2] + shard.centroid[2]

                obj_records.append(
                    {
                        "key": s_name,
                        "name": s_name,
                        "id": str(s_obj_id),
                        "parent": str(parent_obj_id),
                        "piece": str(s_piece_id),
                        "link": "0",
                    }
                )
                slots.append(s_name)
                obj_lineage.append(
                    {
                        "first": str(s_obj_id),
                        "count": 1,
                        "parent": str(parent_obj_id),
                        "root": str(parent_obj_id),
                        "cause": 0,
                        "tick": 0,
                    }
                )
                piece_lineage.append(
                    {
                        "first": str(s_piece_id),
                        "count": 1,
                        "parent": str(s_obj_id),
                        "root": str(parent_obj_id),
                        "cause": 0,
                        "tick": 0,
                    }
                )
                piece_id_to_name[s_piece_id] = s_name
                shard_piece_ids.append(s_piece_id)
                shard_world_positions.append((wx, wy, wz))
                piece_rows.append(
                    {
                        "id": s_piece_id,
                        "P": (wx, wy, wz),
                        "orient": body.orient_xyzw,
                        "v": body.velocity_m_s,
                        "w": body.angular_velocity_rad_s,
                        "mass": max(1e-6, float(shard.mass_kg * scale_mass)),
                        "proto": p_idx,
                        "material": mat_idx,
                        "active": 1,
                        "dynamic": 1,
                        "friction": eff_friction,
                        "restitution": mat_map.restitution,
                        "lin_damp": mat_map.linear_damping,
                        "ang_damp": mat_map.angular_damping,
                    }
                )

            # Bond adjacent Voronoi shards with breakable fixed links
            for i_s, j_s in cell_set.adjacent_pairs():
                l_name = f"{body.name}_link_{i_s}_{j_s}"
                l_obj_id = _make_id(_STREAM_OBJECTS, obj_seq)
                obj_seq += 1
                l_id = _make_id(_STREAM_LINKS, link_seq)
                link_seq += 1

                pa = shard_world_positions[i_s]
                pb = shard_world_positions[j_s]
                anchor = ((pa[0] + pb[0]) * 0.5, (pa[1] + pb[1]) * 0.5, (pa[2] + pb[2]) * 0.5)
                # Break threshold scaled from material strength and shard cross-section
                char_area = max(1e-5, (cell_set.original_volume_m3 / cell_set.shard_count) ** (2.0 / 3.0))
                break_force = max(5.0, min(1e6, mat_map.strength_pa * char_area * 1e-4))

                obj_records.append(
                    {
                        "key": l_name,
                        "name": l_name,
                        "id": str(l_obj_id),
                        "parent": str(parent_obj_id),
                        "piece": "0",
                        "link": str(l_id),
                    }
                )
                obj_lineage.append(
                    {
                        "first": str(l_obj_id),
                        "count": 1,
                        "parent": str(parent_obj_id),
                        "root": str(parent_obj_id),
                        "cause": 0,
                        "tick": 0,
                    }
                )
                link_lineage.append(
                    {
                        "first": str(l_id),
                        "count": 1,
                        "parent": str(l_obj_id),
                        "root": str(parent_obj_id),
                        "cause": 0,
                        "tick": 0,
                    }
                )
                link_rows.append(
                    {
                        "id": l_id,
                        "a": shard_piece_ids[i_s],
                        "b": shard_piece_ids[j_s],
                        "anchor": anchor,
                        "break_force": float(break_force),
                        "area": float(char_area),
                        "material": mat_idx,
                    }
                )
        else:
            # Single rigid body (static terrain/floor, impactor, or dynamic impact-fracture source)
            b_obj_id = _make_id(_STREAM_OBJECTS, obj_seq)
            obj_seq += 1
            b_piece_id = _make_id(_STREAM_PIECES, piece_seq)
            piece_seq += 1

            shape_bytes = _encode_body_shape(vsim, body)
            p_idx = _register_shape(shape_bytes)

            obj_records.append(
                {
                    "key": body.name,
                    "name": body.name,
                    "id": str(b_obj_id),
                    "parent": "0",
                    "piece": str(b_piece_id),
                    "link": "0",
                }
            )
            slots.append(body.name)
            obj_lineage.append(
                {
                    "first": str(b_obj_id),
                    "count": 1,
                    "parent": "0",
                    "root": str(b_obj_id),
                    "cause": 0,
                    "tick": 0,
                }
            )
            piece_lineage.append(
                {
                    "first": str(b_piece_id),
                    "count": 1,
                    "parent": str(b_obj_id),
                    "root": str(b_obj_id),
                    "cause": 0,
                    "tick": 0,
                }
            )
            piece_id_to_name[b_piece_id] = body.name
            is_active = 0 if body.static else 1
            piece_rows.append(
                {
                    "id": b_piece_id,
                    "P": body.position_m,
                    "orient": body.orient_xyzw,
                    "v": (0.0, 0.0, 0.0) if body.static else body.velocity_m_s,
                    "w": (0.0, 0.0, 0.0) if body.static else body.angular_velocity_rad_s,
                    "mass": max(1e-6, float(body.mass_kg)),
                    "proto": p_idx,
                    "material": mat_idx,
                    "active": is_active,
                    "dynamic": is_active,
                    "friction": eff_friction,
                    "restitution": mat_map.restitution,
                    "lin_damp": mat_map.linear_damping,
                    "ang_damp": mat_map.angular_damping,
                }
            )

            if directive is not None and directive.mode == "impact" and not body.static:
                if body.shape == "mesh" and body.vertices and body.triangles:
                    verts = list(body.vertices)
                    tris = list(body.triangles)
                elif body.shape == "box" and body.size_m is not None:
                    verts, tris = _box_mesh_vertices_triangles(body.size_m)
                elif body.shape == "sphere" and body.radius_m is not None:
                    d = body.radius_m * 2.0
                    verts, tris = _box_mesh_vertices_triangles((d, d, d))
                else:
                    verts, tris = _box_mesh_vertices_triangles((0.5, 0.5, 0.5))
                for vx, vy, vz in verts:
                    impact_points.extend((float(vx), float(vy), float(vz)))
                for t0, t1, t2 in tris:
                    impact_tris.extend((int(t0), int(t1), int(t2)))
                impact_sources.append(
                    {
                        "id": b_piece_id,
                        "minimum": float(directive.min_size_m or 0.15),
                        "stress": float(mat_map.strength_pa),
                        "work": float(mat_map.toughness_j_m2),
                        "seed": int(directive.seed),
                        "points": len(verts),
                        "faces": len(tris),
                    }
                )

    # Streams dictionary & intent records (debris / smoke)
    streams: dict[str, str] = {
        str(_STREAM_LINKS): "rigid:world/links",
        str(_STREAM_OBJECTS): "rigid:world/objects",
        str(_STREAM_PIECES): "rigid:world/pieces",
    }
    intent_records: list[dict[str, Any]] = []
    grids: dict[str, Any] = {}
    next_stream = _STREAM_DEBRIS_BASE
    smoke_idx = 0

    for d in spec.directives:
        target_body = next(b for b in spec.bodies if b.name == d.target_body)
        mat_map = map_kinetra_material_to_physika(target_body.material_id)
        if d.debris_amount > 0.0:
            streams[str(next_stream)] = f"debris:{d.target_body}/debris"
            next_stream += 1
            intent_records.append(
                {
                    "kind": "debris",
                    "name": d.target_body,
                    "material": mat_map.physika_preset,
                    "targets": [d.target_body],
                    "amount": float(d.debris_amount),
                    "profile": dict(_DEBRIS_PROFILES[mat_map.physika_preset]),
                }
            )
        if d.smoke_voxel_m is not None:
            grid_name = f"dust.{smoke_idx}"
            smoke_idx += 1
            intent_records.append(
                {
                    "kind": "smoke",
                    "name": d.target_body,
                    "material": mat_map.smoke_material,
                    "targets": [d.target_body],
                    "amount": 1.0,
                    "voxel": float(d.smoke_voxel_m),
                    "turbulence": 0.68,
                    "profile": dict(_SMOKE_PROFILES[mat_map.smoke_material]),
                }
            )
            grids[grid_name] = {
                "h": float(d.smoke_voxel_m),
                "fields": [
                    {
                        "name": "density",
                        "type": "f32",
                        "roles": 1,
                        "unit": "1/m",
                        "class": "fog",
                        "background": [0.0],
                    }
                ],
                "clip": None,
            }

    schemas = _intent2_base_schemas()
    if impact_sources:
        schemas.update(_impact_schemas())

    # Pack initial tables
    tables: dict[str, dict[str, bytes]] = {
        "objects": {
            "id": _pack_col("Q", [int(o["id"]) for o in obj_records]),
            "key": _pack_col("I", list(range(len(obj_records)))),
            "owner": _pack_col("I", [0] * len(obj_records)),
        },
        "materials": {
            "strength": _pack_col("f", [m.strength_pa for m in mat_mappings]),
            "density_kg": _pack_col("f", [m.density_kg_m3 for m in mat_mappings]),
            "chip": _pack_col("I", [m.chip_index for m in mat_mappings]),
        },
        "pieces": {
            "id": _pack_col("Q", [r["id"] for r in piece_rows]),
            "P": _pack_col("f", [c for r in piece_rows for c in r["P"]]),
            "orient": _pack_col("f", [c for r in piece_rows for c in r["orient"]]),
            "v": _pack_col("f", [c for r in piece_rows for c in r["v"]]),
            "w": _pack_col("f", [c for r in piece_rows for c in r["w"]]),
            "flags": _pack_col("I", [1] * len(piece_rows)),
            "mass": _pack_col("f", [r["mass"] for r in piece_rows]),
            "scale": _pack_col("f", [1.0, 1.0, 1.0] * len(piece_rows)),
            "proto": _pack_col("I", [r["proto"] for r in piece_rows]),
            "material": _pack_col("I", [r["material"] for r in piece_rows]),
            "turn": _pack_col("f", [0.0, 0.0, 0.0, 1.0] * len(piece_rows)),
            "rigid.order": _pack_col("I", list(range(len(piece_rows)))),
            "rigid.active": _pack_col("B", [r["active"] for r in piece_rows]),
            "rigid.mode": _pack_col("B", [0] * len(piece_rows)),
            "rigid.sleep": _pack_col("B", [0] * len(piece_rows)),
            "rigid.start_asleep": _pack_col("B", [0] * len(piece_rows)),
            "rigid.use_margin": _pack_col("B", [0] * len(piece_rows)),
            "rigid.mask": _pack_col("I", [1] * len(piece_rows)),
            "rigid.locks": _pack_col("I", [0] * len(piece_rows)),
            "rigid.parent": _pack_col("Q", [0] * len(piece_rows)),
            "rigid.dynamic": _pack_col("B", [r["dynamic"] for r in piece_rows]),
            "rigid.friction": _pack_col("f", [r["friction"] for r in piece_rows]),
            "rigid.restitution": _pack_col("f", [r["restitution"] for r in piece_rows]),
            "rigid.linear_damping": _pack_col("f", [r["lin_damp"] for r in piece_rows]),
            "rigid.angular_damping": _pack_col("f", [r["ang_damp"] for r in piece_rows]),
            "rigid.margin": _pack_col("f", [0.0] * len(piece_rows)),
            "rigid.linear_sleep": _pack_col("f", [0.4] * len(piece_rows)),
            "rigid.angular_sleep": _pack_col("f", [0.5] * len(piece_rows)),
        },
        "links": {
            "id": _pack_col("Q", [r["id"] for r in link_rows]),
            "a": _pack_col("Q", [r["a"] for r in link_rows]),
            "b": _pack_col("Q", [r["b"] for r in link_rows]),
            "type": _pack_col("I", [0] * len(link_rows)),  # Link::fixed
            "broken": _pack_col("q", [-1] * len(link_rows)),
            "frame_a_P": _pack_col("f", [0.0, 0.0, 0.0] * len(link_rows)),
            "frame_a_orient": _pack_col("f", [0.0, 0.0, 0.0, 1.0] * len(link_rows)),
            "frame_b_P": _pack_col("f", [0.0, 0.0, 0.0] * len(link_rows)),
            "frame_b_orient": _pack_col("f", [0.0, 0.0, 0.0, 1.0] * len(link_rows)),
            "break_force": _pack_col("f", [r["break_force"] for r in link_rows]),
            "area": _pack_col("f", [r["area"] for r in link_rows]),
            "material": _pack_col("I", [r["material"] for r in link_rows]),
            "rigid.order": _pack_col("I", list(range(len(link_rows)))),
            "rigid.anchor_P": _pack_col("f", [c for r in link_rows for c in r["anchor"]]),
            "rigid.anchor_orient": _pack_col("f", [0.0, 0.0, 0.0, 1.0] * len(link_rows)),
            "rigid.enabled": _pack_col("B", [1] * len(link_rows)),
            "rigid.nocoll": _pack_col("B", [1] * len(link_rows)),
            "rigid.limit0": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.limit1": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.limit2": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.limit3": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.limit4": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.limit5": _pack_col("f", [0.0, 0.0, 0.0, 0.0] * len(link_rows)),
            "rigid.motor_enabled": _pack_col("B", [0, 0] * len(link_rows)),
            "rigid.motor_velocity": _pack_col("f", [0.0, 0.0] * len(link_rows)),
            "rigid.motor_impulse": _pack_col("f", [0.0, 0.0] * len(link_rows)),
        },
    }

    if impact_sources:
        tables["impact.sources"] = {
            "id": _pack_col("Q", [s["id"] for s in impact_sources]),
            "minimum": _pack_col("f", [s["minimum"] for s in impact_sources]),
            "stress": _pack_col("f", [s["stress"] for s in impact_sources]),
            "work": _pack_col("f", [s["work"] for s in impact_sources]),
            "seed": _pack_col("I", [s["seed"] for s in impact_sources]),
            "points": _pack_col("I", [s["points"] for s in impact_sources]),
            "faces": _pack_col("I", [s["faces"] for s in impact_sources]),
        }
        tables["impact.points"] = {"P": _pack_col("f", impact_points)}
        tables["impact.triangles"] = {"vertices": _pack_col("I", impact_tris)}

    lineage: dict[str, list[dict[str, Any]]] = {
        str(_STREAM_OBJECTS): obj_lineage,
        str(_STREAM_PIECES): piece_lineage,
    }
    if link_lineage:
        lineage[str(_STREAM_LINKS)] = link_lineage

    ticks_after_zero = max(1, spec.frames - 1)
    manifest: dict[str, Any] = {
        "vsim": 1,
        "physika": 2,
        "up": "+Z",
        "units": "SI",
        "origin": [0, 0, 0],
        "gravity": [float(gravity_vec[0]), float(gravity_vec[1]), float(gravity_vec[2])],
        "clock": {
            "t0": "0",
            "spans": [{"ticks": int(ticks_after_zero), "dt": f"1/{int(spec.fps)}"}],
        },
        "seed": str(int(spec.seed)),
        "rigid": {
            "substeps": int(spec.substeps),
            "iterations": int(PHYSIKA_DEFAULT_ITERATIONS),
        },
        "intent": intent_records,
        "objects": obj_records,
        "slots": slots,
        "streams": streams,
        "imports": [],
        "dense": [],
        "prototypes": prototypes,
        "schemas": schemas,
        "grids": grids,
        "lineage": lineage,
        "engine": {"build": "", "kernels": {}, "slang": ""},
    }

    vsim.write(input_dir, manifest, tables, assets, [])
    return piece_id_to_name, total_precut_shards


def _extract_dust_frame(
    frame_idx: int,
    voxel_size_m: float,
    keys_bytes: bytes,
    density_bytes: bytes,
) -> DustFieldFrame:
    """Summarize sparse 8x8x8 dust density tiles into a compact `DustFieldFrame`."""
    if not keys_bytes or not density_bytes:
        return DustFieldFrame(
            frame=frame_idx,
            voxel_size_m=voxel_size_m,
            tile_origins_xyz=(),
            max_density=0.0,
            active_voxel_count=0,
        )
    keys = np.frombuffer(keys_bytes, dtype="<i4").reshape(-1, 3)
    densities = np.frombuffer(density_bytes, dtype="<f4")
    origins = tuple((int(k[0]), int(k[1]), int(k[2])) for k in keys)
    active = int(np.count_nonzero(densities > 0.0))
    max_d = float(np.max(densities)) if densities.size else 0.0
    return DustFieldFrame(
        frame=frame_idx,
        voxel_size_m=voxel_size_m,
        tile_origins_xyz=origins,
        max_density=max(0.0, max_d),
        active_voxel_count=active,
    )


class PhysikaFractureBackend:
    """Physika (Jolt 5.7.0) fracture backend with fail-closed GPL containment policy (PH-01).

    Primary mode: `MIT_STANDALONE_ENGINE` (zero GPL files; uses `physika_engine` +
    `physika_vsim.py` discovered at `physika_home` / `KINETRA_PHYSIKA_HOME` / `~/tools/physika-mit`).

    Secondary mode: optional Python `physika` module (e.g. `FakePhysikaModule` in offline tests
    or an internal server installation allowed ONLY under `DeploymentMode.SERVER_INTERNAL_ISOLATED`).
    """

    backend_id: str = PHYSIKA_BACKEND_ID
    supports_impact_fracture: bool = True
    supports_dust_field: bool = True
    max_recommended_shards: int = PHYSIKA_MAX_RECOMMENDED_SHARDS

    def __init__(
        self,
        *,
        physika_home: Path | str | None = None,
        deployment_mode: DeploymentMode = DeploymentMode.REDISTRIBUTED_ARTIFACT,
        physika_module: Any | None = None,
        threads: int = PHYSIKA_DEFAULT_THREADS,
        keep_vsim_dir: Path | str | None = None,
    ) -> None:
        self._explicit_home = Path(physika_home).expanduser() if physika_home is not None else None
        self._deployment_mode = deployment_mode
        self._injected_module = physika_module
        self._threads = max(1, int(threads))
        self._keep_vsim_dir = Path(keep_vsim_dir).expanduser() if keep_vsim_dir is not None else None

    @property
    def deployment_mode(self) -> DeploymentMode:
        return self._deployment_mode

    def inspect_license(self) -> PhysikaLicenseReport:
        """Inspect the active Physika installation (native MIT home or injected Python package)."""
        if self._injected_module is not None:
            mod_file = getattr(self._injected_module, "__file__", None)
            if mod_file:
                pkg_dir = Path(mod_file).resolve().parent
                return inspect_physika_installation(physika_home=None, python_pkg_dir=pkg_dir)
            # Pure in-memory fake/duck-typed module (e.g. FakePhysikaModule in offline CI tests)
            license_hint = getattr(self._injected_module, "__kinetra_license_status__", None)
            if license_hint == PhysikaLicenseStatus.GPL_BUNDLED_WHEEL:
                return PhysikaLicenseReport(
                    status=PhysikaLicenseStatus.GPL_BUNDLED_WHEEL,
                    physika_home=None,
                    python_pkg_dir=None,
                    native_engine_path=None,
                    vsim_module_path=None,
                    spdx_expression="GPL-3.0-or-later AND (MIT OR Apache-2.0)",
                    gpl_markers_found=("in_memory_gpl_module",),
                    scanned_files=0,
                    reasons=("Injected module declared GPL_BUNDLED_WHEEL status.",),
                )
            return PhysikaLicenseReport(
                status=PhysikaLicenseStatus.CLEAN_MIT_APACHE,
                physika_home=None,
                python_pkg_dir=None,
                native_engine_path=None,
                vsim_module_path=None,
                spdx_expression="MIT OR Apache-2.0",
                gpl_markers_found=(),
                scanned_files=0,
                reasons=("In-memory duck-typed Physika module (no GPL files on disk).",),
            )

        home = resolve_default_physika_home(self._explicit_home)
        if home is not None:
            return inspect_physika_installation(physika_home=home)

        # Fallback probe: check if an optional `physika` Python package exists without importing it eagerly
        spec = importlib.util.find_spec("physika")
        if spec is not None and spec.origin:
            pkg_dir = Path(spec.origin).resolve().parent
            return inspect_physika_installation(physika_home=None, python_pkg_dir=pkg_dir)

        return inspect_physika_installation(physika_home=None, python_pkg_dir=None)

    def is_available(self) -> bool:
        """Return True iff a Physika installation is present AND passes license policy."""
        report = self.inspect_license()
        if report.status is PhysikaLicenseStatus.UNAVAILABLE:
            return False
        try:
            enforce_physika_license_policy(report, self._deployment_mode)
        except Exception:
            return False
        return True

    def run(self, spec: FractureSceneSpec) -> FractureTakeResult:
        """Execute `spec` through either MIT standalone `physika_engine` or the Python `Scene`/`Take` adapter."""
        # 1. Re-enforce CB-03 safety guard on scene_id and all body names before touching backend
        for label, val in (("physika.scene_id", spec.scene_id), *((f"physika.body.{b.name}", b.name) for b in spec.bodies)):
            guard_fracture_safety(val, location=label)
            normalized = val.replace("_", " ").replace("-", " ")
            if normalized != val:
                guard_fracture_safety(normalized, location=label)

        # 2. Enforce fail-closed Physika license policy before invoking anything
        report = self.inspect_license()
        enforce_physika_license_policy(report, self._deployment_mode)

        # 3. Load planet gravity & ground friction strictly from data/bodies/*.json (zero literals)
        planet = load_body(spec.planet_id)
        g_mag = float(planet.gravity.value)
        gravity_vec = (0.0, 0.0, -g_mag)
        ground_friction = float(planet.ground_friction.value.value)

        if self._injected_module is not None:
            mode = (
                PhysikaExecutionMode.SERVER_INTERNAL_ISOLATED
                if report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL
                else PhysikaExecutionMode.MIT_STANDALONE_ENGINE
            )
            return self._run_python_scene_adapter(
                self._injected_module,
                spec,
                planet=planet,
                gravity_vec=gravity_vec,
                ground_friction=ground_friction,
                execution_mode=mode,
                license_report=report,
            )

        if report.native_engine_path is not None and report.vsim_module_path is not None:
            return self._run_native_standalone(
                spec,
                planet=planet,
                gravity_vec=gravity_vec,
                ground_friction=ground_friction,
                license_report=report,
            )

        # Optional lazy import of installed Python `physika` (only reached if allowed by license policy)
        if report.python_pkg_dir is not None:
            import importlib

            pk_mod = importlib.import_module("physika")
            mode = (
                PhysikaExecutionMode.SERVER_INTERNAL_ISOLATED
                if report.status is PhysikaLicenseStatus.GPL_BUNDLED_WHEEL
                else PhysikaExecutionMode.MIT_STANDALONE_ENGINE
            )
            return self._run_python_scene_adapter(
                pk_mod,
                spec,
                planet=planet,
                gravity_vec=gravity_vec,
                ground_friction=ground_friction,
                execution_mode=mode,
                license_report=report,
            )

        raise FractureBackendError(
            "Physika backend is not available: install clean MIT/Apache-2.0 engine at KINETRA_PHYSIKA_HOME "
            "or ~/tools/physika-mit/."
        )

    def _run_native_standalone(
        self,
        spec: FractureSceneSpec,
        *,
        planet: Any,
        gravity_vec: tuple[float, float, float],
        ground_friction: float,
        license_report: PhysikaLicenseReport,
    ) -> FractureTakeResult:
        assert license_report.native_engine_path is not None
        assert license_report.vsim_module_path is not None
        vsim = _load_vsim_module(license_report.vsim_module_path)

        ctx_mgr = (
            tempfile.TemporaryDirectory(prefix="kinetra_physika_")
            if self._keep_vsim_dir is None
            else None
        )
        if ctx_mgr is not None:
            work_root = Path(ctx_mgr.name)
        else:
            assert self._keep_vsim_dir is not None
            work_root = self._keep_vsim_dir
            work_root.mkdir(parents=True, exist_ok=True)

        try:
            in_dir = work_root / "input.vsim"
            out_dir = work_root / "output.vsim"

            piece_id_to_name, initial_shards = _write_native_vsim_scene(
                vsim,
                in_dir,
                spec,
                gravity_vec=gravity_vec,
                ground_friction=ground_friction,
            )

            cmd = [
                str(license_report.native_engine_path),
                str(in_dir),
                str(out_dir),
                "--threads",
                str(self._threads),
            ]
            t0 = time.perf_counter()
            proc = subprocess.run(
                cmd,
                capture_output=True,
                text=True,
                timeout=PHYSIKA_SUBPROCESS_TIMEOUT_S,
                check=False,
            )
            wall_time_s = max(time.perf_counter() - t0, 1e-9)

            if proc.returncode != 0:
                raise FractureBackendError(
                    f"physika_engine failed (exit={proc.returncode}): "
                    f"stderr={proc.stderr.strip()!r} stdout={proc.stdout.strip()!r}"
                )

            # Parse DONE report if present
            report_data: dict[str, Any] = {}
            report_path = out_dir / "report.json"
            if report_path.is_file():
                report_data = json.loads(report_path.read_text(encoding="utf-8"))
            else:
                for line in reversed(proc.stdout.splitlines()):
                    if line.startswith("DONE "):
                        report_data = json.loads(line[5:])
                        break

            reader = vsim.Reader(out_dir)
            ticks = list(reader.ticks())
            if not ticks:
                raise FractureBackendError("physika_engine produced zero published ticks")

            poses_by_frame: list[tuple[PiecePose, ...]] = []
            dust_frames: list[DustFieldFrame] = []
            impact_shard_ids: set[int] = set()
            debris_ids: set[int] = set()

            smoke_voxel_by_grid: dict[str, float] = {}
            for gname, gdecl in reader.manifest.get("grids", {}).items():
                smoke_voxel_by_grid[gname] = float(gdecl["h"])

            for k in ticks[: spec.frames]:
                idx = reader.index(k)
                tables_idx = idx.get("tables", {})
                frame_pieces: list[PiecePose] = []

                if "pieces" in tables_idx and tables_idx["pieces"]["count"] > 0:
                    n_p = int(tables_idx["pieces"]["count"])
                    ids = struct.unpack(f"<{n_p}Q", reader.column(k, "pieces", "id"))
                    pos_raw = struct.unpack(f"<{3 * n_p}f", reader.column(k, "pieces", "P"))
                    ori_raw = struct.unpack(f"<{4 * n_p}f", reader.column(k, "pieces", "orient"))
                    for i in range(n_p):
                        pid = ids[i]
                        pname = piece_id_to_name.get(pid, f"piece_{pid}")
                        frame_pieces.append(
                            PiecePose(
                                piece_id=pname,
                                position_m=(float(pos_raw[3 * i]), float(pos_raw[3 * i + 1]), float(pos_raw[3 * i + 2])),
                                orient_xyzw=normalize_quat_xyzw(
                                    (
                                        float(ori_raw[4 * i]),
                                        float(ori_raw[4 * i + 1]),
                                        float(ori_raw[4 * i + 2]),
                                        float(ori_raw[4 * i + 3]),
                                    )
                                ),
                            )
                        )

                if "impact.poses" in tables_idx and tables_idx["impact.poses"]["count"] > 0:
                    n_s = int(tables_idx["impact.poses"]["count"])
                    s_ids = struct.unpack(f"<{n_s}Q", reader.column(k, "impact.poses", "id"))
                    s_pos = struct.unpack(f"<{3 * n_s}f", reader.column(k, "impact.poses", "P"))
                    s_ori = struct.unpack(f"<{4 * n_s}f", reader.column(k, "impact.poses", "orient"))
                    for i in range(n_s):
                        sid = s_ids[i]
                        impact_shard_ids.add(sid)
                        frame_pieces.append(
                            PiecePose(
                                piece_id=f"impact_shard_{sid}",
                                position_m=(float(s_pos[3 * i]), float(s_pos[3 * i + 1]), float(s_pos[3 * i + 2])),
                                orient_xyzw=normalize_quat_xyzw(
                                    (
                                        float(s_ori[4 * i]),
                                        float(s_ori[4 * i + 1]),
                                        float(s_ori[4 * i + 2]),
                                        float(s_ori[4 * i + 3]),
                                    )
                                ),
                            )
                        )

                if "debris" in tables_idx and tables_idx["debris"]["count"] > 0:
                    n_d = int(tables_idx["debris"]["count"])
                    d_ids = struct.unpack(f"<{n_d}Q", reader.column(k, "debris", "id"))
                    debris_ids.update(d_ids)

                poses_by_frame.append(tuple(frame_pieces))

                for gname, ginfo in idx.get("grids", {}).items():
                    voxel_m = smoke_voxel_by_grid.get(gname, 0.1)
                    if ginfo.get("keys") and ginfo.get("fields", {}).get("density"):
                        keys_b = reader.field(k, gname, "keys")
                        dens_b = reader.field(k, gname, "density")
                    else:
                        keys_b, dens_b = b"", b""
                    dust_frames.append(_extract_dust_frame(k, voxel_m, keys_b, dens_b))

            poses_tuple = tuple(poses_by_frame)
            dust_tuple = tuple(dust_frames)
            sim_duration_s = max(0.0, float(max(len(poses_tuple) - 1, 1)) / float(spec.fps))
            rtf = sim_duration_s / wall_time_s
            broken_count = int(report_data.get("broken", 0))
            debris_count = max(int(report_data.get("chips", 0)), len(debris_ids))
            shard_count = max(initial_shards, len(impact_shard_ids))
            traj_hash = compute_take_trajectory_hash(poses_tuple, dust_tuple)

            ptag = _build_physika_platform_tag(
                spec,
                threads=self._threads,
                native_engine_path=license_report.native_engine_path,
                execution_mode=PhysikaExecutionMode.MIT_STANDALONE_ENGINE,
            )

            return FractureTakeResult(
                backend_id=self.backend_id,
                license_mode=f"{PhysikaExecutionMode.MIT_STANDALONE_ENGINE.value}:{license_report.status.value}",
                planet_id=spec.planet_id,
                gravity_m_s2=planet.gravity,
                fps=spec.fps,
                frames=len(poses_tuple),
                shard_count=shard_count,
                broken_count=broken_count,
                poses_by_frame=poses_tuple,
                debris_count=debris_count,
                dust_frames=dust_tuple,
                wall_time_s=wall_time_s,
                rtf=rtf,
                platform_tag=ptag,
                trajectory_hash=traj_hash,
                model_label=FRACTURE_MODEL_LABEL,
                game_physics_disclaimer=FRACTURE_GAME_DISCLAIMER,
                out_of_model=FRACTURE_OUT_OF_MODEL,
            )
        finally:
            if ctx_mgr is not None:
                ctx_mgr.cleanup()

    def _run_python_scene_adapter(
        self,
        pk: Any,
        spec: FractureSceneSpec,
        *,
        planet: Any,
        gravity_vec: tuple[float, float, float],
        ground_friction: float,
        execution_mode: PhysikaExecutionMode,
        license_report: PhysikaLicenseReport,
    ) -> FractureTakeResult:
        """Duck-typed adapter for `physika.Scene` / `Take` (offline FakePhysikaModule & isolated server mode)."""
        scene = pk.Scene(
            fps=spec.fps,
            gravity=gravity_vec,
            substeps=spec.substeps,
            iterations=PHYSIKA_DEFAULT_ITERATIONS,
        )

        handles: dict[str, Any] = {}
        body_materials: dict[str, PhysikaMaterialMapping] = {}

        for body in spec.bodies:
            mat_map = map_kinetra_material_to_physika(body.material_id)
            body_materials[body.name] = mat_map
            eff_friction = ground_friction if body.static else mat_map.friction

            pk_mat = None
            if hasattr(pk, "Material"):
                pk_mat = pk.Material(
                    friction=eff_friction,
                    restitution=mat_map.restitution,
                    linear_damping=mat_map.linear_damping,
                    angular_damping=mat_map.angular_damping,
                )

            common_kwargs: dict[str, Any] = {
                "position": body.position_m,
                "orient": body.orient_xyzw,
                "mass": body.mass_kg,
                "static": body.static,
                "velocity": body.velocity_m_s,
                "angular_velocity": body.angular_velocity_rad_s,
            }
            if pk_mat is not None:
                common_kwargs["material"] = pk_mat

            if body.shape == "box":
                assert body.size_m is not None
                handles[body.name] = scene.box(body.name, body.size_m, **common_kwargs)
            elif body.shape == "sphere":
                assert body.radius_m is not None
                handles[body.name] = scene.sphere(body.name, body.radius_m, **common_kwargs)
            elif body.shape == "mesh":
                assert body.vertices is not None and body.triangles is not None
                handles[body.name] = scene.mesh(
                    body.name,
                    body.vertices,
                    body.triangles,
                    convex=not body.static,
                    **common_kwargs,
                )

        smoke_specs: list[tuple[str, float]] = []
        requested_shards = 0
        for idx, directive in enumerate(spec.directives):
            target_handle = handles[directive.target_body]
            mat_map = body_materials[directive.target_body]
            if directive.mode == "precut":
                count = directive.shard_count if directive.shard_count is not None else 12
                requested_shards += count
                scene.fracture(
                    target_handle,
                    material=mat_map.physika_preset,
                    count=count,
                    seed=directive.seed,
                )
            else:
                scene.fracture(
                    target_handle,
                    material=mat_map.physika_preset,
                    mode="impact",
                    min_size=directive.min_size_m or 0.15,
                    seed=directive.seed,
                )
            if directive.debris_amount > 0.0 and hasattr(scene, "debris"):
                scene.debris(target_handle, amount=directive.debris_amount)
            if directive.smoke_voxel_m is not None and hasattr(scene, "smoke"):
                scene.smoke(target_handle, voxel=directive.smoke_voxel_m)
                smoke_specs.append((f"dust.{len(smoke_specs)}", float(directive.smoke_voxel_m)))

        with tempfile.TemporaryDirectory(prefix="kinetra_physika_py_") as tmpdir:
            out_path = str(Path(tmpdir) / f"{spec.scene_id}.vsim")
            t0 = time.perf_counter()
            take = scene.bake(out_path, frames=spec.frames)
            wall_time_s = max(time.perf_counter() - t0, 1e-9)

            inspect_info = take.inspect() if hasattr(take, "inspect") else {}
            report_section = inspect_info.get("report", inspect_info) if isinstance(inspect_info, dict) else {}

            ticks = list(take.ticks()) if hasattr(take, "ticks") else list(range(spec.frames))
            poses_by_frame: list[tuple[PiecePose, ...]] = []
            dust_frames: list[DustFieldFrame] = []
            max_piece_count = 0

            for frame_idx in ticks[: spec.frames]:
                raw_poses = take.poses(frame_idx)
                frame_pieces: list[PiecePose] = []
                for piece_key, pose_val in sorted(raw_poses.items(), key=lambda kv: str(kv[0])):
                    pos, quat = pose_val
                    frame_pieces.append(
                        PiecePose(
                            piece_id=str(piece_key),
                            position_m=(float(pos[0]), float(pos[1]), float(pos[2])),
                            orient_xyzw=normalize_quat_xyzw(
                                (float(quat[0]), float(quat[1]), float(quat[2]), float(quat[3]))
                            ),
                        )
                    )
                max_piece_count = max(max_piece_count, len(frame_pieces))
                poses_by_frame.append(tuple(frame_pieces))

                if smoke_specs and hasattr(take, "field"):
                    for grid_name, voxel_m in smoke_specs:
                        try:
                            keys_b = take.field(frame_idx, grid_name, "keys")
                            dens_b = take.field(frame_idx, grid_name, "density")
                        except (KeyError, ValueError):
                            keys_b, dens_b = b"", b""
                        dust_frames.append(_extract_dust_frame(frame_idx, voxel_m, keys_b, dens_b))

            poses_tuple = tuple(poses_by_frame)
            dust_tuple = tuple(dust_frames)
            sim_duration_s = max(0.0, float(max(len(poses_tuple) - 1, 1)) / float(spec.fps))
            rtf = sim_duration_s / wall_time_s

            broken_count = int(report_section.get("broken", 0))
            debris_count = int(report_section.get("chips", report_section.get("debris", 0)))
            shard_count = int(report_section.get("shards", max(requested_shards, max_piece_count)))
            traj_hash = compute_take_trajectory_hash(poses_tuple, dust_tuple)

            ptag = _build_physika_platform_tag(
                spec,
                threads=self._threads,
                native_engine_path=None,
                execution_mode=execution_mode,
            )

            return FractureTakeResult(
                backend_id=self.backend_id,
                license_mode=f"{execution_mode.value}:{license_report.status.value}",
                planet_id=spec.planet_id,
                gravity_m_s2=planet.gravity,
                fps=spec.fps,
                frames=len(poses_tuple),
                shard_count=shard_count,
                broken_count=broken_count,
                poses_by_frame=poses_tuple,
                debris_count=debris_count,
                dust_frames=dust_tuple,
                wall_time_s=wall_time_s,
                rtf=rtf,
                platform_tag=ptag,
                trajectory_hash=traj_hash,
                model_label=FRACTURE_MODEL_LABEL,
                game_physics_disclaimer=FRACTURE_GAME_DISCLAIMER,
                out_of_model=FRACTURE_OUT_OF_MODEL,
            )


__all__ = [
    "PHYSIKA_BACKEND_ID",
    "PHYSIKA_DEFAULT_ITERATIONS",
    "PHYSIKA_DEFAULT_THREADS",
    "PHYSIKA_JOLT_VERSION",
    "PHYSIKA_MAX_RECOMMENDED_SHARDS",
    "PhysikaExecutionMode",
    "PhysikaFractureBackend",
    "PhysikaMaterialMapping",
    "map_kinetra_material_to_physika",
]
