"""PH-01 (#838): Pluggable FractureBackend conformance tests (MuJoCo 4.0 + FakePhysika + live MIT Physika).

    uv run pytest packages/engine/tests/test_fracture_backend.py -q

Verifies:
  1. `assert_backend_conformance(backend, spec)` runs identically on:
       - `MujocoFractureBackend` (real MuJoCo 4.0.0)
       - `PhysikaFractureBackend(physika_module=FakePhysikaModule())` (offline CI deterministic)
       - `PhysikaFractureBackend` against live `~/tools/physika-mit/` (if installed on host;
         gracefully skipped on GitHub CI when absent)
  2. Coordinate invariants: +Z up SI, XYZW unit quaternion normalization (`||q|| == 1`, `qw >= 0`).
  3. 3-planet data gravity injection strictly via `kinetra_core.load_body` (Earth/Mars/Moon, zero literals),
     confirming `gravity_m_s2` carries V5 `Badge.CITE` provenance and physically distinct planet trajectories.
  4. `to_studio_json()` exports valid `kinetra-fracture-take/1` JSON consumable by Studio FR-02
     `InstancedMesh` debris pool, including sparse 8x8x8 `dust_frames` summaries.
  5. CB-03 safety guard rejects forbidden terms & real military weapon designations before
     touching any backend, and every result carries `"단순화 모델(FEM 아님)"`.
  6. Registry (`get_fracture_backend`, `list_fracture_backends`) and license fail-closed rejection
     on GPL-marked injected modules.
"""

from __future__ import annotations

import json
import math
import struct
from dataclasses import dataclass, field
from typing import Any

import numpy as np
import pytest
from pydantic import ValidationError

from kinetra_core import Badge, load_body
from kinetra_engine.fracture import (
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_TAKE_SCHEMA_VERSION,
    MUJOCO_BACKEND_ID,
    PHYSIKA_BACKEND_ID,
    DeploymentMode,
    FractureBackend,
    FractureBackendError,
    FractureBodySpec,
    FractureDirective,
    FractureSafetyError,
    FractureSceneSpec,
    FractureTakeResult,
    MujocoFractureBackend,
    PhysikaFractureBackend,
    PhysikaLicensePolicyError,
    PhysikaLicenseStatus,
    catalog_material_ids,
    get_fracture_backend,
    list_fracture_backends,
    map_kinetra_material_to_physika,
    mujoco_wxyz_to_xyzw,
    normalize_quat_xyzw,
    resolve_default_physika_home,
)


# ------------------------------------------------------------------ Offline FakePhysikaModule


@dataclass
class _FakeMaterial:
    friction: float = 0.5
    restitution: float = 0.0
    linear_damping: float = 0.04
    angular_damping: float = 0.1


@dataclass
class _FakeBodyHandle:
    name: str
    kind: str
    position: tuple[float, float, float]
    orient: tuple[float, float, float, float]
    mass: float
    static: bool
    velocity: tuple[float, float, float]
    angular_velocity: tuple[float, float, float]
    material: _FakeMaterial | None = None


class _FakeTake:
    def __init__(
        self,
        *,
        fps: int,
        frames: int,
        gravity: tuple[float, float, float],
        bodies: list[_FakeBodyHandle],
        fractures: list[dict[str, Any]],
        debris_calls: list[dict[str, Any]],
        smoke_calls: list[dict[str, Any]],
    ) -> None:
        self._fps = fps
        self._frames = frames
        self._gravity = gravity
        self._bodies = bodies
        self._fractures = fractures
        self._debris_calls = debris_calls
        self._smoke_calls = smoke_calls

        # Expand pieces deterministically based on fracture directives
        self._pieces: list[tuple[str, tuple[float, float, float], tuple[float, float, float], bool]] = []
        frac_by_name = {f["target"]: f for f in fractures}
        for b in bodies:
            if b.name in frac_by_name:
                f = frac_by_name[b.name]
                count = int(f.get("count") or 8)
                rng = np.random.default_rng(int(f.get("seed", 42)))
                for idx in range(count):
                    offset = rng.uniform(-0.1, 0.1, size=3)
                    pos0 = (b.position[0] + float(offset[0]), b.position[1] + float(offset[1]), b.position[2] + float(offset[2]))
                    vel0 = (
                        b.velocity[0] + float(offset[0]) * 6.0 + 1.5,
                        b.velocity[1] + float(offset[1]) * 6.0,
                        b.velocity[2] + abs(float(offset[2])) * 4.0 + 0.8,
                    )
                    self._pieces.append((f"{b.name}_piece_{idx}", pos0, vel0, False))
            else:
                self._pieces.append((b.name, b.position, b.velocity, b.static))

        self._shard_count = sum(int(f.get("count") or 8) for f in fractures) or len(self._pieces)
        self._broken_count = max(1, self._shard_count - 1) if fractures else 0
        self._chip_count = int(sum(max(1.0, c["amount"] * 20.0) for c in debris_calls)) if debris_calls else 0

    def ticks(self):
        return iter(range(self._frames))

    def inspect(self) -> dict[str, Any]:
        return {
            "report": {
                "broken": self._broken_count,
                "chips": self._chip_count,
                "shards": self._shard_count,
            }
        }

    def poses(self, k: int) -> dict[str, tuple[tuple[float, float, float], tuple[float, float, float, float]]]:
        t = k / float(self._fps)
        gx, gy, gz = self._gravity
        out: dict[str, tuple[tuple[float, float, float], tuple[float, float, float, float]]] = {}
        for idx, (pid, (x0, y0, z0), (vx, vy, vz), is_static) in enumerate(self._pieces):
            if is_static:
                pos = (x0, y0, z0)
                quat = (0.0, 0.0, 0.0, 1.0)
            else:
                px = x0 + vx * t + 0.5 * gx * t * t
                py = y0 + vy * t + 0.5 * gy * t * t
                pz = max(0.05, z0 + vz * t + 0.5 * gz * t * t)
                angle = 0.25 * t * (idx + 1)
                quat = (0.0, math.sin(angle * 0.5), 0.0, math.cos(angle * 0.5))
                pos = (px, py, pz)
            out[pid] = (pos, quat)
        return out

    def field(self, k: int, grid: str, name: str) -> bytes:
        if not self._smoke_calls or grid != "dust.0":
            raise KeyError(grid)
        if k == 0:
            return b""
        # Emit two deterministic 8x8x8 sparse dust tiles
        if name == "keys":
            return struct.pack("<6i", 0, 0, 1, 1, 0, 1)
        if name == "density":
            tile_a = np.zeros((8, 8, 8), dtype="<f4")
            tile_b = np.zeros((8, 8, 8), dtype="<f4")
            tile_a[2:5, 2:5, 2:5] = np.float32(0.45 / max(1, k))
            tile_b[1:3, 1:3, 1:3] = np.float32(0.20 / max(1, k))
            return tile_a.tobytes() + tile_b.tobytes()
        raise KeyError(name)


class _FakeScene:
    def __init__(self, *, fps: int = 24, gravity=(0.0, 0.0, -9.81), substeps: int = 10, iterations: int = 10) -> None:
        self.fps = fps
        self.gravity = tuple(float(c) for c in gravity)
        self.substeps = substeps
        self.iterations = iterations
        self.bodies: list[_FakeBodyHandle] = []
        self.fractures: list[dict[str, Any]] = []
        self.debris_calls: list[dict[str, Any]] = []
        self.smoke_calls: list[dict[str, Any]] = []

    def _add(self, name: str, kind: str, **kwargs: Any) -> _FakeBodyHandle:
        h = _FakeBodyHandle(
            name=name,
            kind=kind,
            position=tuple(float(c) for c in kwargs.get("position", (0.0, 0.0, 0.0))),
            orient=tuple(float(c) for c in kwargs.get("orient", (0.0, 0.0, 0.0, 1.0))),
            mass=float(kwargs.get("mass", 1.0)),
            static=bool(kwargs.get("static", False)),
            velocity=tuple(float(c) for c in kwargs.get("velocity", (0.0, 0.0, 0.0))),
            angular_velocity=tuple(float(c) for c in kwargs.get("angular_velocity", (0.0, 0.0, 0.0))),
            material=kwargs.get("material"),
        )
        self.bodies.append(h)
        return h

    def box(self, name: str, size: tuple[float, float, float], **kwargs: Any) -> _FakeBodyHandle:
        return self._add(name, "box", **kwargs)

    def sphere(self, name: str, radius: float, **kwargs: Any) -> _FakeBodyHandle:
        return self._add(name, "sphere", **kwargs)

    def mesh(self, name: str, vertices: Any, triangles: Any, **kwargs: Any) -> _FakeBodyHandle:
        return self._add(name, "mesh", **kwargs)

    def fracture(self, target: _FakeBodyHandle, **kwargs: Any) -> None:
        self.fractures.append({"target": target.name, **kwargs})

    def debris(self, target: _FakeBodyHandle, *, amount: float = 0.3) -> None:
        self.debris_calls.append({"target": target.name, "amount": float(amount)})

    def smoke(self, target: _FakeBodyHandle, *, voxel: float = 0.1) -> None:
        self.smoke_calls.append({"target": target.name, "voxel": float(voxel)})

    def bake(self, path: str, *, frames: int = 24) -> _FakeTake:
        return _FakeTake(
            fps=self.fps,
            frames=frames,
            gravity=self.gravity,
            bodies=self.bodies,
            fractures=self.fractures,
            debris_calls=self.debris_calls,
            smoke_calls=self.smoke_calls,
        )


class FakePhysikaModule:
    """Offline deterministic duck-typed stand-in for `physika` (`Scene`, `Material`, `Take`)."""

    Material = _FakeMaterial

    def __init__(self, *, license_status: PhysikaLicenseStatus = PhysikaLicenseStatus.CLEAN_MIT_APACHE) -> None:
        self.__kinetra_license_status__ = license_status
        self.last_scene: _FakeScene | None = None

    def Scene(self, **kwargs: Any) -> _FakeScene:
        self.last_scene = _FakeScene(**kwargs)
        return self.last_scene


# ------------------------------------------------------------------ Shared conformance helper


def _standard_precut_spec(
    *,
    planet_id: str = "earth",
    shard_count: int = 8,
    frames: int = 12,
    debris_amount: float = 0.0,
    smoke_voxel_m: float | None = None,
) -> FractureSceneSpec:
    return FractureSceneSpec(
        scene_id=f"conformance_{planet_id}_precut",
        planet_id=planet_id,  # type: ignore[arg-type]
        fps=30,
        frames=frames,
        substeps=4,
        bodies=(
            FractureBodySpec(
                name="ground_pad",
                shape="box",
                size_m=(10.0, 10.0, 0.4),
                position_m=(0.0, 0.0, -0.2),
                mass_kg=1000.0,
                static=True,
                material_id="steel-a36",
            ),
            FractureBodySpec(
                name="target_block",
                shape="box",
                size_m=(0.30, 0.30, 0.30),
                position_m=(0.0, 0.0, 0.50),
                mass_kg=3.0,
                static=False,
                material_id="cfrp-8552-as4-pw",
            ),
            FractureBodySpec(
                name="kinetic_impactor",
                shape="sphere",
                radius_m=0.08,
                position_m=(-0.45, 0.0, 0.50),
                mass_kg=4.0,
                static=False,
                velocity_m_s=(32.0, 0.0, 2.0),
                material_id="steel-a36",
            ),
        ),
        directives=(
            FractureDirective(
                target_body="target_block",
                mode="precut",
                shard_count=shard_count,
                seed=42,
                debris_amount=debris_amount,
                smoke_voxel_m=smoke_voxel_m,
            ),
        ),
        seed=42,
    )


def assert_backend_conformance(backend: FractureBackend, spec: FractureSceneSpec) -> FractureTakeResult:
    """Common conformance suite executed identically across MuJoCo, FakePhysika, and live MIT Physika."""
    assert isinstance(backend, FractureBackend)
    assert backend.is_available() is True
    assert backend.backend_id
    assert backend.max_recommended_shards >= 2

    res_a = backend.run(spec)
    res_b = backend.run(spec)

    # Backend-neutral result contract & V1/V5/H1 invariants
    assert isinstance(res_a, FractureTakeResult)
    assert res_a.schema_version == FRACTURE_TAKE_SCHEMA_VERSION
    assert res_a.backend_id == backend.backend_id
    assert res_a.planet_id == spec.planet_id
    expected_planet = load_body(spec.planet_id)
    assert res_a.gravity_m_s2 == expected_planet.gravity
    assert res_a.gravity_m_s2.badge is Badge.CITE
    assert res_a.fps == spec.fps
    assert res_a.frames == len(res_a.poses_by_frame) == spec.frames
    assert res_a.shard_count >= 1
    assert res_a.wall_time_s > 0.0 and math.isfinite(res_a.wall_time_s)
    assert res_a.rtf >= 0.0 and math.isfinite(res_a.rtf)
    assert res_a.model_label == FRACTURE_MODEL_LABEL == "단순화 모델(FEM 아님)"
    assert res_a.game_physics_disclaimer == FRACTURE_GAME_DISCLAIMER
    assert len(res_a.out_of_model) >= 1
    assert res_a.platform_tag.engine.name in ("mujoco", "physika_jolt")

    # Determinism on repeat
    assert len(res_a.trajectory_hash) == 64
    assert res_a.trajectory_hash == res_b.trajectory_hash

    # Coordinate (+Z up SI) & XYZW unit quaternion invariants on every recorded pose
    for frame_poses in res_a.poses_by_frame:
        assert len(frame_poses) >= 1
        for pose in frame_poses:
            assert all(math.isfinite(c) for c in pose.position_m)
            qx, qy, qz, qw = pose.orient_xyzw
            norm = math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw)
            assert abs(norm - 1.0) < 1e-6, f"Non-unit quaternion {pose.orient_xyzw}"
            assert qw >= -1e-12

    # Studio FR-02 JSON export contract (`kinetra-fracture-take/1`)
    studio_payload = res_a.to_studio_json()
    roundtripped = json.loads(json.dumps(studio_payload))
    assert roundtripped["schema_version"] == "kinetra-fracture-take/1"
    assert roundtripped["coordinate_frame"] == {"up": "+Z", "units": "SI", "quaternion_order": "xyzw"}
    assert roundtripped["model_label"] == "단순화 모델(FEM 아님)"
    assert roundtripped["trajectory_hash"] == res_a.trajectory_hash
    assert len(roundtripped["poses_by_frame"]) == res_a.frames
    first_piece = roundtripped["poses_by_frame"][0]["pieces"][0]
    assert set(first_piece.keys()) == {"id", "position", "quaternion", "scale"}
    assert len(first_piece["position"]) == 3
    assert len(first_piece["quaternion"]) == 4

    return res_a


# ------------------------------------------------------------------ 1. Conformance on MuJoCo & FakePhysika


def test_conformance_mujoco_real_backend():
    """Real MuJoCo 4.0.0 backend satisfies full `assert_backend_conformance` contract."""
    backend = MujocoFractureBackend()
    assert backend.backend_id == MUJOCO_BACKEND_ID
    assert backend.supports_impact_fracture is False
    assert backend.supports_dust_field is False
    assert backend.max_recommended_shards == 24

    spec = _standard_precut_spec(planet_id="earth", shard_count=8, frames=10)
    res = assert_backend_conformance(backend, spec)
    assert res.license_mode == "apache_2_0_mujoco"
    assert res.dust_frames == ()
    assert res.debris_count == 0


def test_conformance_physika_fake_module_precut_debris_and_dust():
    """Offline PhysikaFractureBackend with FakePhysikaModule satisfies conformance, debris, and sparse dust tiles."""
    fake_mod = FakePhysikaModule()
    backend = PhysikaFractureBackend(physika_module=fake_mod)
    assert backend.backend_id == PHYSIKA_BACKEND_ID
    assert backend.supports_impact_fracture is True
    assert backend.supports_dust_field is True
    assert backend.max_recommended_shards == 10000

    spec = _standard_precut_spec(
        planet_id="mars",
        shard_count=16,
        frames=8,
        debris_amount=0.35,
        smoke_voxel_m=0.12,
    )
    res = assert_backend_conformance(backend, spec)

    assert res.debris_count > 0
    assert res.broken_count > 0
    assert len(res.dust_frames) == spec.frames
    # Frame 0 has empty dust; frames >= 1 have active 8x8x8 sparse tiles
    assert res.dust_frames[0].active_voxel_count == 0
    assert res.dust_frames[1].voxel_size_m == pytest.approx(0.12)
    assert res.dust_frames[1].tile_origins_xyz == ((0, 0, 1), (1, 0, 1))
    assert res.dust_frames[1].active_voxel_count == 35  # 3*3*3 + 2*2*2
    assert res.dust_frames[1].max_density > 0.0

    # Verify exact data/bodies/mars.json gravity was injected into Physika Scene
    assert fake_mod.last_scene is not None
    expected_g = load_body("mars").gravity.value
    assert fake_mod.last_scene.gravity == (0.0, 0.0, -expected_g)

    # Studio JSON includes dust_frames
    studio_json = res.to_studio_json()
    assert len(studio_json["dust_frames"]) == spec.frames
    assert studio_json["dust_frames"][1]["tile_origins_xyz"] == [[0, 0, 1], [1, 0, 1]]


def test_physika_impact_fracture_mode_and_mujoco_impact_rejection():
    """Physika supports dynamic `mode='impact'`, while MuJoCo explicitly rejects it."""
    impact_spec = FractureSceneSpec(
        scene_id="impact_wall_test",
        planet_id="moon",
        fps=24,
        frames=6,
        substeps=4,
        bodies=(
            FractureBodySpec(
                name="floor",
                shape="box",
                size_m=(8.0, 8.0, 0.4),
                position_m=(0.0, 0.0, -0.2),
                mass_kg=1000.0,
                static=True,
                material_id="steel-a36",
            ),
            FractureBodySpec(
                name="wall",
                shape="box",
                size_m=(2.0, 0.25, 1.2),
                position_m=(0.0, 0.0, 0.6),
                mass_kg=400.0,
                static=False,
                material_id="al6061-t6",
            ),
            FractureBodySpec(
                name="impactor",
                shape="sphere",
                radius_m=0.25,
                position_m=(-1.2, 0.0, 0.6),
                mass_kg=80.0,
                static=False,
                velocity_m_s=(15.0, 0.0, 0.0),
                material_id="ti-6al-4v",
            ),
        ),
        directives=(
            FractureDirective(
                target_body="wall",
                mode="impact",
                min_size_m=0.15,
                seed=7,
            ),
        ),
        seed=7,
    )

    with pytest.raises(FractureBackendError, match="impact"):
        MujocoFractureBackend().run(impact_spec)

    fake_mod = FakePhysikaModule()
    res = assert_backend_conformance(PhysikaFractureBackend(physika_module=fake_mod), impact_spec)
    assert fake_mod.last_scene is not None
    assert fake_mod.last_scene.fractures[0]["mode"] == "impact"
    assert fake_mod.last_scene.fractures[0]["min_size"] == pytest.approx(0.15)
    assert res.planet_id == "moon"


# ------------------------------------------------------------------ 2. Three-planet gravity injection & coordinates


def test_three_planets_data_gravity_injection_and_distinct_hashes():
    """Earth, Mars, and Moon gravities are injected strictly from `data/bodies/*.json` on both backends."""
    fake_mod = FakePhysikaModule()
    pk_backend = PhysikaFractureBackend(physika_module=fake_mod)
    mj_backend = MujocoFractureBackend()

    pk_hashes: dict[str, str] = {}
    mj_hashes: dict[str, str] = {}
    for planet_id in ("earth", "mars", "moon"):
        expected_body = load_body(planet_id)
        spec = _standard_precut_spec(planet_id=planet_id, shard_count=6, frames=10)

        pk_res = pk_backend.run(spec)
        assert pk_res.gravity_m_s2 == expected_body.gravity
        assert fake_mod.last_scene is not None
        assert fake_mod.last_scene.gravity == (0.0, 0.0, -expected_body.gravity.value)
        pk_hashes[planet_id] = pk_res.trajectory_hash

        mj_res = mj_backend.run(spec)
        assert mj_res.gravity_m_s2 == expected_body.gravity
        mj_hashes[planet_id] = mj_res.trajectory_hash

    assert len(set(pk_hashes.values())) == 3
    assert len(set(mj_hashes.values())) == 3


def test_quaternion_normalization_and_mujoco_wxyz_to_xyzw_conversion():
    """Quaternion helpers enforce unit length, canonical sign, and exact WXYZ -> XYZW conversion."""
    q_xyzw = mujoco_wxyz_to_xyzw((math.cos(0.4), 0.0, 0.0, math.sin(0.4)))
    assert q_xyzw == pytest.approx((0.0, 0.0, math.sin(0.4), math.cos(0.4)), abs=1e-12)

    # Opposite sign quaternions canonicalize to identical XYZW tuple
    q_pos = normalize_quat_xyzw((0.1, 0.2, 0.3, 0.9))
    q_neg = normalize_quat_xyzw((-0.1, -0.2, -0.3, -0.9))
    assert q_pos == pytest.approx(q_neg, abs=1e-12)
    assert math.isclose(sum(c * c for c in q_pos), 1.0, abs_tol=1e-12)


def test_all_five_catalog_materials_map_to_physika_with_provenance():
    """Every material in `kinetra_core.material_catalog` maps cleanly with V5 provenance."""
    mat_ids = catalog_material_ids()
    assert len(mat_ids) == 5
    for mid in mat_ids:
        mapped = map_kinetra_material_to_physika(mid)
        assert mapped.kinetra_material_id == mid
        assert mapped.physika_preset in ("concrete", "wood", "glass")
        assert mapped.density_kg_m3 > 0.0
        assert mapped.strength_pa > 0.0
        assert mapped.friction > 0.0
        assert mapped.source_badge
        assert mapped.source_ref


# ------------------------------------------------------------------ 3. CB-03 safety, registry & GPL license block


@pytest.mark.parametrize(
    "unsafe_name",
    [
        "M1A2 Abrams turret",
        "T-72 hull",
        "F-16 wing",
        "explosive_block",
        "warhead_casing",
        "shrapnel_test",
    ],
)
def test_cb03_safety_guard_rejects_unsafe_scene_and_body_names(unsafe_name: str):
    """CB-03 safety guard blocks forbidden terms and real military designations in specs and backend entry."""
    with pytest.raises(ValidationError, match="CB-03"):
        FractureBodySpec(
            name=unsafe_name,
            shape="box",
            size_m=(0.3, 0.3, 0.3),
            material_id="steel-a36",
        )

    with pytest.raises(ValidationError, match="CB-03"):
        FractureSceneSpec(
            scene_id=unsafe_name,
            planet_id="earth",
            bodies=(
                FractureBodySpec(
                    name="safe_block",
                    shape="box",
                    size_m=(0.3, 0.3, 0.3),
                    material_id="steel-a36",
                ),
            ),
        )

    # Even if a caller bypasses Pydantic validators via model_construct, PhysikaFractureBackend.run() rejects directly
    safe_body = FractureBodySpec(name="safe_block", shape="box", size_m=(0.3, 0.3, 0.3), material_id="steel-a36")
    bypassed_spec = FractureSceneSpec.model_construct(
        scene_id=unsafe_name,
        planet_id="earth",
        fps=30,
        frames=4,
        substeps=2,
        bodies=(safe_body,),
        directives=(),
        seed=1,
    )
    with pytest.raises(FractureSafetyError):
        PhysikaFractureBackend(physika_module=FakePhysikaModule()).run(bypassed_spec)


def test_physika_adapter_blocks_gpl_module_in_redistributed_mode_and_allows_isolated():
    """PhysikaFractureBackend fail-closed blocks GPL-marked module under REDISTRIBUTED_ARTIFACT."""
    gpl_fake = FakePhysikaModule(license_status=PhysikaLicenseStatus.GPL_BUNDLED_WHEEL)
    spec = _standard_precut_spec(planet_id="earth", shard_count=6, frames=4)

    redist_backend = PhysikaFractureBackend(
        physika_module=gpl_fake,
        deployment_mode=DeploymentMode.REDISTRIBUTED_ARTIFACT,
    )
    assert redist_backend.is_available() is False
    with pytest.raises(PhysikaLicensePolicyError):
        redist_backend.run(spec)

    isolated_backend = PhysikaFractureBackend(
        physika_module=gpl_fake,
        deployment_mode=DeploymentMode.SERVER_INTERNAL_ISOLATED,
    )
    assert isolated_backend.is_available() is True
    res = isolated_backend.run(spec)
    assert "server_internal_isolated" in res.license_mode


def test_registry_get_and_list_fracture_backends():
    """`get_fracture_backend` and `list_fracture_backends` resolve explicit and auto modes cleanly."""
    listed = list_fracture_backends(physika_module=FakePhysikaModule())
    names = [entry["name"] for entry in listed]
    assert names == ["mujoco", "physika"]
    assert all(entry["available"] is True for entry in listed)

    mj = get_fracture_backend("mujoco")
    assert isinstance(mj, MujocoFractureBackend)

    pk = get_fracture_backend("physika", physika_module=FakePhysikaModule())
    assert isinstance(pk, PhysikaFractureBackend)

    auto_prefer_mj = get_fracture_backend("auto", prefer_mujoco=True)
    assert isinstance(auto_prefer_mj, MujocoFractureBackend)

    # When Physika home does not exist, auto falls back cleanly to MuJoCo
    auto_fallback = get_fracture_backend("auto", physika_home="/nonexistent/kinetra/physika")
    assert isinstance(auto_fallback, MujocoFractureBackend)


# ------------------------------------------------------------------ 4. Live MIT standalone integration smoke test


def test_live_mit_standalone_physika_engine_roundtrip_if_installed():
    """Live integration smoke test against `~/tools/physika-mit` (skips cleanly on CI when absent)."""
    home = resolve_default_physika_home(None)
    if home is None or not (home / "physika_engine").is_file():
        pytest.skip("Standalone MIT Physika engine not installed on this runner (expected in GitHub CI).")

    backend = PhysikaFractureBackend(
        physika_home=home,
        deployment_mode=DeploymentMode.REDISTRIBUTED_ARTIFACT,
        threads=2,
    )
    report = backend.inspect_license()
    assert report.status is PhysikaLicenseStatus.CLEAN_MIT_APACHE

    spec = _standard_precut_spec(
        planet_id="mars",
        shard_count=8,
        frames=8,
        debris_amount=0.25,
        smoke_voxel_m=0.15,
    )
    res = assert_backend_conformance(backend, spec)
    assert res.license_mode == "mit_standalone_engine:clean_mit_apache"
    assert res.platform_tag.engine.name == "physika_jolt"
    assert res.platform_tag.engine.version == "5.7.0"
    assert res.shard_count == 8
    assert len(res.dust_frames) == spec.frames
