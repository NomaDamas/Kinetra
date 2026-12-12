"""Real MuJoCo 4.0.0 pre-fractured rigid-body shatter & dent simulation (FR-01, #830).

Builds and executes a deterministic MuJoCo 4.0.0 simulation of a pre-fractured Voronoi
rigid body struck by a kinetic impactor (striker) on Earth, Mars, or the Moon (or in
free-space zero-gravity for linear momentum conservation verification).

Architecture & Key Mitigations:
  1. **Pre-fractured Voronoi shards (`voronoi.py`)**:
     Up to `MAX_ACTIVE_SHARDS = 24` convex polyhedral shards, each represented as its own
     freejoint MuJoCo body with exact polyhedral mass, center of mass, and full 3x3 inertia
     tensor (`fullinertia`). Shard collision geometry uses exact convex mesh geoms (`type="mesh"`,
     using the closed watertight Voronoi cell vertices) or aspect-normalized box proxy geoms
     (`geom_mode="mesh"` default, `"box_proxy"` optional).
  2. **Pre-impact weld bonding (`<equality><weld>`)**:
     Adjacent shards in the Voronoi adjacency graph (or spanning tree + reinforcing edges)
     are bound together by `<equality><weld>` constraints so the intact target moves as a
     single rigid body prior to shatter.
  3. **`mujoco#525` mitigation (zero interpenetration blow-up on weld release)**:
     Adjacent shards share exact coplanar Voronoi bisector faces. If MuJoCo evaluates
     contact between initially adjacent shards at the instant `data.eq_active[:] = 0`
     releases the welds, solver constraint error can cause artificial penetration spikes
     and numerical blow-up (upstream issue `mujoco#525`).
     Mitigation:
       - Every initially welded adjacent shard pair `(i, j)` receives an explicit
         `<contact><exclude body1="shard_i" body2="shard_j"/>` entry AND all shards use
         dedicated bitmask isolation (`contype=SHARD_BIT`, `conaffinity=ENV_BIT | STRIKER_BIT`)
         so initially touching shards NEVER generate bogus interpenetration impulses against
         one another while EVERY shard collides cleanly with the ground plane, optional back
         wall, and kinetic impactor!
  4. **Material-linked shatter & dent evaluation (`deformation.py`)**:
     At every step prior to shatter, contact forces between the impactor and target shards
     are measured via `mujoco.mj_contactForce` and accumulated into normal contact impulse.
     `evaluate_impact_response(...)` classifies the impact using the cited B-07 catalog
     material properties:
       - `SHATTER`: disables all weld constraints (`data.eq_active[:] = 0`) at the exact
         impact step so shards immediately fly, tumble, and bounce cleanly.
       - `PLASTIC_DENT`: records a permanent `DentEvent` while welds remain active.
  5. **Strict planetary data provenance & zero literals**:
     Planetary gravity and ground friction are loaded strictly from
     `data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body(body_id)`.
     `body_id="free_space"` uses zero gravity (`0 0 0`) and disables ground/walls for
     exact linear momentum conservation verification.
  6. **V1 / V4 / H1 evidence**:
     Records full `ShardTrajectory` with per-step shard & striker poses/velocities,
     shatter timestamp/step, dent events, pre/post total mass, pre/post total linear
     momentum, measured wall time & real-time factor (RTF), full 8-component H1
     `PlatformTag` (`kinetra_engine.run.platform_tag`), and bitwise-deterministic
     trajectory SHA-256 hash.
"""

from __future__ import annotations

import hashlib
import math
import time
from dataclasses import dataclass
from typing import Literal
from xml.sax.saxutils import escape

import mujoco
import numpy as np

from kinetra_core import BODY_IDS, PlatformTag, load_body
from kinetra_engine.run.platform_tag import platform_tag as build_platform_tag

from .deformation import (
    DEFAULT_IMPACT_DURATION_S,
    FRACTURE_GAME_DISCLAIMER,
    FRACTURE_MODEL_LABEL,
    FRACTURE_OUT_OF_MODEL,
    DentEvent,
    ImpactResponse,
    ImpactResponseKind,
    evaluate_impact_response,
    guard_fracture_safety,
    load_fracture_material,
)
from .voronoi import (
    MAX_ACTIVE_SHARDS,
    MIN_ACTIVE_SHARDS,
    FractureCellSet,
    fracture_box_voronoi,
    fracture_cylinder_voronoi,
)

# Collision bitmask constants for mujoco#525 adjacent-shard contact isolation
_BIT_SHARD: int = 1  # bit 0: pre-fractured shards
_BIT_ENV: int = 2  # bit 1: ground plane & back wall
_BIT_STRIKER: int = 4  # bit 2: kinetic impactor

DEFAULT_TIMESTEP_S: float = 0.002
DEFAULT_DURATION_S: float = 1.2
DEFAULT_RECORD_STRIDE: int = 1


class ShatterSimulationError(ValueError):
    """Raised when shatter simulation configuration or runtime invariants fail."""


@dataclass(frozen=True)
class ShatterConfig:
    """Configuration for a deterministic MuJoCo 4.0.0 pre-fractured rigid-body impact run."""

    material_id: str = "cfrp-8552-as4-pw"
    shape_kind: Literal["box", "cylinder"] = "box"
    box_half_extents: tuple[float, float, float] = (0.15, 0.15, 0.15)
    cylinder_radius: float = 0.14
    cylinder_half_height: float = 0.18
    shard_count: int = 12
    seed: int = 42
    geom_mode: Literal["mesh", "box_proxy"] = "mesh"
    # Target placement [m] in world frame
    target_center: tuple[float, float, float] = (0.0, 0.0, 0.45)
    # Kinetic impactor (striker) parameters
    striker_mass_kg: float = 2.5
    striker_radius_m: float = 0.08
    striker_initial_pos: tuple[float, float, float] = (-0.55, 0.0, 0.45)
    striker_initial_vel: tuple[float, float, float] = (24.0, 0.0, 0.0)
    # Contact patch area proxy [m^2] used by deformation.py (if None, pi * (0.25 * striker_radius)^2)
    contact_area_m2: float | None = None
    impact_duration_s: float = DEFAULT_IMPACT_DURATION_S
    # Environment options
    include_ground: bool = True
    include_back_wall: bool = False
    back_wall_x: float = 1.2
    # Integration & recording
    timestep_s: float = DEFAULT_TIMESTEP_S
    duration_s: float = DEFAULT_DURATION_S
    record_stride: int = DEFAULT_RECORD_STRIDE
    # Optional human label checked by CB-03 guard
    label: str = "kinetic_shatter_test"


@dataclass(frozen=True)
class ShardPoseFrame:
    """Per-step kinematic snapshot of all shards and the kinetic impactor."""

    step: int
    time_s: float
    welds_active: bool
    shard_positions: tuple[tuple[float, float, float], ...]
    shard_quaternions: tuple[tuple[float, float, float, float], ...]
    shard_linear_velocities: tuple[tuple[float, float, float], ...]
    shard_angular_velocities: tuple[tuple[float, float, float], ...]
    striker_position: tuple[float, float, float]
    striker_linear_velocity: tuple[float, float, float]


@dataclass(frozen=True)
class ShardTrajectory:
    """Complete deterministic trajectory & verification evidence of a MuJoCo shatter run."""

    body_id: str
    gravity_m_s2: tuple[float, float, float]
    material_id: str
    shard_count: int
    seed: int
    timestep_s: float
    total_steps: int
    sim_duration_s: float
    shattered: bool
    shatter_step: int | None
    shatter_time_s: float | None
    peak_impact_impulse_n_s: float
    impact_response: ImpactResponse | None
    dent_events: tuple[DentEvent, ...]
    total_mass_pre_kg: float
    total_mass_post_kg: float
    mass_conservation_error_kg: float
    linear_momentum_pre_kg_m_s: tuple[float, float, float]
    linear_momentum_post_kg_m_s: tuple[float, float, float]
    linear_momentum_relative_error: float
    max_shard_speed_m_s: float
    max_shard_horizontal_travel_m: float
    max_shard_height_m: float
    wall_time_s: float
    measured_rtf: float
    platform_tag: PlatformTag
    trajectory_sha256: str
    frames: tuple[ShardPoseFrame, ...]
    cell_set: FractureCellSet
    model_label: str = FRACTURE_MODEL_LABEL
    game_physics_disclaimer: str = FRACTURE_GAME_DISCLAIMER
    out_of_model: tuple[str, ...] = FRACTURE_OUT_OF_MODEL


def _validate_config(body_id: str, config: ShatterConfig) -> None:
    guard_fracture_safety(config.label, location="shatter_config.label")
    guard_fracture_safety(config.material_id, location="shatter_config.material_id")
    if body_id != "free_space" and body_id not in BODY_IDS:
        valid = ", ".join((*BODY_IDS, "free_space"))
        raise ShatterSimulationError(f"Unknown body_id {body_id!r}; expected one of: {valid}")
    if config.shard_count < MIN_ACTIVE_SHARDS or config.shard_count > MAX_ACTIVE_SHARDS:
        raise ShatterSimulationError(
            f"shard_count must be in [{MIN_ACTIVE_SHARDS}, {MAX_ACTIVE_SHARDS}], got {config.shard_count}"
        )
    if config.geom_mode not in ("mesh", "box_proxy"):
        raise ShatterSimulationError(f"Invalid geom_mode {config.geom_mode!r}")
    if config.timestep_s <= 0.0 or not math.isfinite(config.timestep_s):
        raise ShatterSimulationError(f"timestep_s must be finite and > 0, got {config.timestep_s}")
    if config.duration_s <= 0.0 or not math.isfinite(config.duration_s):
        raise ShatterSimulationError(f"duration_s must be finite and > 0, got {config.duration_s}")
    if config.striker_mass_kg <= 0.0 or not math.isfinite(config.striker_mass_kg):
        raise ShatterSimulationError(f"striker_mass_kg must be > 0, got {config.striker_mass_kg}")
    if config.striker_radius_m <= 0.0 or not math.isfinite(config.striker_radius_m):
        raise ShatterSimulationError(f"striker_radius_m must be > 0, got {config.striker_radius_m}")
    if config.record_stride < 1:
        raise ShatterSimulationError(f"record_stride must be >= 1, got {config.record_stride}")


def _resolve_planet_params(body_id: str) -> tuple[tuple[float, float, float], float]:
    """Load gravity vector and ground friction strictly from `data/bodies/*.json` (zero literals)."""
    if body_id == "free_space":
        return (0.0, 0.0, 0.0), 0.0
    body = load_body(body_id)
    g_mag = float(body.gravity.value)
    ground_mu = float(body.ground_friction.value.value)
    return (0.0, 0.0, -g_mag), ground_mu


def _build_cell_set(config: ShatterConfig, density_kg_m3: float) -> FractureCellSet:
    if config.shape_kind == "box":
        return fracture_box_voronoi(
            config.box_half_extents,
            shard_count=config.shard_count,
            density_kg_m3=density_kg_m3,
            seed=config.seed,
        )
    if config.shape_kind == "cylinder":
        return fracture_cylinder_voronoi(
            config.cylinder_radius,
            config.cylinder_half_height,
            shard_count=config.shard_count,
            density_kg_m3=density_kg_m3,
            seed=config.seed,
        )
    raise ShatterSimulationError(f"Unsupported shape_kind {config.shape_kind!r}")


def _format_vec(vals: tuple[float, ...] | list[float]) -> str:
    return " ".join(f"{v:.12g}" for v in vals)


def _select_weld_pairs(cell_set: FractureCellSet) -> tuple[tuple[int, int], ...]:
    """Select weld pairs from the symmetric Voronoi adjacency graph (guaranteed connected)."""
    pairs = list(cell_set.adjacent_pairs())
    if pairs:
        # Verify full connectivity; connect any isolated component if geometry is unusual
        parent = list(range(cell_set.shard_count))

        def _find(x: int) -> int:
            while parent[x] != x:
                parent[x] = parent[parent[x]]
                x = parent[x]
            return x

        for i, j in pairs:
            ri, rj = _find(i), _find(j)
            if ri != rj:
                parent[rj] = ri

        roots = {_find(i) for i in range(cell_set.shard_count)}
        if len(roots) > 1:
            sorted_roots = sorted(roots)
            for k in range(len(sorted_roots) - 1):
                pairs.append((sorted_roots[k], sorted_roots[k + 1]))
        return tuple(pairs)

    return tuple((i, i + 1) for i in range(cell_set.shard_count - 1))


def build_shatter_mjcf(
    cell_set: FractureCellSet,
    *,
    gravity_vec: tuple[float, float, float],
    ground_friction: float,
    material_friction: float,
    config: ShatterConfig,
    include_ground: bool,
    include_back_wall: bool,
) -> str:
    """Construct the MJCF XML for pre-fractured Voronoi shards, welds, striker, and environment."""
    tx, ty, tz = config.target_center
    sx, sy, sz = config.striker_initial_pos

    # Combine sliding friction using geometric mean bounded to positive range
    slide_mu = max(0.05, math.sqrt(max(ground_friction, 0.05) * max(material_friction, 0.05)))
    spin_mu = 0.005
    roll_mu = 0.0001
    friction_str = f"{slide_mu:.6g} {spin_mu:.6g} {roll_mu:.6g}"

    # Mesh assets (when geom_mode == "mesh")
    mesh_lines: list[str] = []
    if config.geom_mode == "mesh":
        for shard in cell_set.shards:
            flat_verts = " ".join(
                f"{vx:.10g} {vy:.10g} {vz:.10g}" for (vx, vy, vz) in shard.vertices
            )
            mesh_lines.append(f'    <mesh name="shard_mesh_{shard.shard_id}" vertex="{flat_verts}"/>')

    # Environment geoms
    env_lines: list[str] = []
    if include_ground:
        env_lines.append(
            f'    <geom name="ground" type="plane" pos="0 0 0" size="25 25 0.1" '
            f'contype="{_BIT_ENV}" conaffinity="{_BIT_SHARD | _BIT_STRIKER}" '
            f'friction="{friction_str}" solref="0.008 0.85" solimp="0.9 0.95 0.001"/>'
        )
    if include_back_wall:
        wx = float(config.back_wall_x)
        env_lines.append(
            f'    <geom name="back_wall" type="box" pos="{wx:.10g} 0 1.5" size="0.05 4.0 1.5" '
            f'contype="{_BIT_ENV}" conaffinity="{_BIT_SHARD | _BIT_STRIKER}" '
            f'friction="{friction_str}" solref="0.008 0.85" solimp="0.9 0.95 0.001"/>'
        )

    # Shard bodies: each body origin is placed at target_center + shard.centroid so inertial pos="0 0 0"
    shard_lines: list[str] = []
    for shard in cell_set.shards:
        cx, cy, cz = shard.centroid
        bx, by, bz = tx + cx, ty + cy, tz + cz
        full_i = _format_vec(shard.fullinertia_mjcf)
        if config.geom_mode == "mesh":
            geom_xml = (
                f'<geom name="shard_geom_{shard.shard_id}" type="mesh" '
                f'mesh="shard_mesh_{shard.shard_id}" '
                f'contype="{_BIT_SHARD}" conaffinity="{_BIT_ENV | _BIT_STRIKER}" '
                f'friction="{friction_str}" solref="0.008 0.85" solimp="0.9 0.95 0.001"/>'
            )
        else:
            px, py, pz = shard.box_proxy_half_extents
            geom_xml = (
                f'<geom name="shard_geom_{shard.shard_id}" type="box" '
                f'size="{px:.10g} {py:.10g} {pz:.10g}" '
                f'contype="{_BIT_SHARD}" conaffinity="{_BIT_ENV | _BIT_STRIKER}" '
                f'friction="{friction_str}" solref="0.008 0.85" solimp="0.9 0.95 0.001"/>'
            )
        shard_lines.append(
            f'    <body name="shard_{shard.shard_id}" pos="{bx:.12g} {by:.12g} {bz:.12g}">\n'
            f'      <freejoint name="shard_jnt_{shard.shard_id}"/>\n'
            f'      <inertial pos="0 0 0" mass="{shard.mass_kg:.12g}" fullinertia="{full_i}"/>\n'
            f'      {geom_xml}\n'
            f'    </body>'
        )

    # Kinetic impactor (striker) body
    r_s = config.striker_radius_m
    i_sphere = 0.4 * config.striker_mass_kg * r_s * r_s
    striker_xml = (
        f'    <body name="striker" pos="{sx:.12g} {sy:.12g} {sz:.12g}">\n'
        f'      <freejoint name="striker_jnt"/>\n'
        f'      <inertial pos="0 0 0" mass="{config.striker_mass_kg:.12g}" '
        f'diaginertia="{i_sphere:.12g} {i_sphere:.12g} {i_sphere:.12g}"/>\n'
        f'      <geom name="striker_geom" type="sphere" size="{r_s:.10g}" '
        f'contype="{_BIT_STRIKER}" conaffinity="{_BIT_SHARD | _BIT_ENV}" '
        f'friction="{friction_str}" solref="0.006 0.85" solimp="0.9 0.95 0.001"/>\n'
        f'    </body>'
    )

    # mujoco#525 explicit contact exclusions for every initially adjacent Voronoi shard pair
    exclude_lines: list[str] = []
    for i, j in cell_set.adjacent_pairs():
        exclude_lines.append(f'    <exclude body1="shard_{i}" body2="shard_{j}"/>')

    # Weld equality constraints binding adjacent shards together prior to shatter
    weld_pairs = _select_weld_pairs(cell_set)
    weld_lines: list[str] = []
    for idx, (i, j) in enumerate(weld_pairs):
        weld_lines.append(
            f'    <weld name="weld_{idx}_{i}_{j}" body1="shard_{i}" body2="shard_{j}" '
            f'solref="0.006 1.0" solimp="0.95 0.99 0.001"/>'
        )

    asset_block = ""
    if mesh_lines:
        asset_block = "  <asset>\n" + "\n".join(mesh_lines) + "\n  </asset>\n"

    contact_block = ""
    if exclude_lines:
        contact_block = "  <contact>\n" + "\n".join(exclude_lines) + "\n  </contact>\n"

    equality_block = ""
    if weld_lines:
        equality_block = "  <equality>\n" + "\n".join(weld_lines) + "\n  </equality>\n"

    model_name = escape(f"kinetra_fracture_{config.label}")
    gx, gy, gz = gravity_vec
    env_xml = "\n".join(env_lines)
    shards_xml = "\n".join(shard_lines)

    return (
        f'<mujoco model="{model_name}">\n'
        f'  <compiler angle="radian" inertiafromgeom="false"/>\n'
        f'  <option timestep="{config.timestep_s:.12g}" gravity="{gx:.12g} {gy:.12g} {gz:.12g}" '
        f'integrator="implicitfast" solver="Newton" iterations="80" tolerance="1e-10"/>\n'
        f'{asset_block}'
        f'  <worldbody>\n'
        f'{env_xml}\n'
        f'{shards_xml}\n'
        f'{striker_xml}\n'
        f'  </worldbody>\n'
        f'{contact_block}'
        f'{equality_block}'
        f'</mujoco>\n'
    )


def _compute_total_linear_momentum(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    shard_body_ids: list[int],
    striker_body_id: int,
    shard_vel_addrs: list[int],
    striker_vel_addr: int,
) -> np.ndarray:
    """Compute exact total linear momentum `sum(m_i * v_i)` [kg*m/s] of all shards + striker."""
    p = np.zeros(3, dtype=np.float64)
    for bid, vaddr in zip(shard_body_ids, shard_vel_addrs):
        m = float(model.body_mass[bid])
        v = data.qvel[vaddr : vaddr + 3]
        p += m * v
    ms = float(model.body_mass[striker_body_id])
    vs = data.qvel[striker_vel_addr : striker_vel_addr + 3]
    p += ms * vs
    return p


def _measure_striker_contact(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    striker_geom_id: int,
    shard_geom_ids: set[int],
    dt: float,
) -> tuple[float, np.ndarray, np.ndarray]:
    """Sum normal contact impulse [N*s] and force-weighted contact point/normal between striker & shards."""
    total_normal_force = 0.0
    weighted_pos = np.zeros(3, dtype=np.float64)
    weighted_nrm = np.zeros(3, dtype=np.float64)
    cf = np.zeros(6, dtype=np.float64)

    for ci in range(data.ncon):
        con = data.contact[ci]
        g1 = int(con.geom1)
        g2 = int(con.geom2)
        if not ((g1 == striker_geom_id and g2 in shard_geom_ids) or (g2 == striker_geom_id and g1 in shard_geom_ids)):
            continue
        mujoco.mj_contactForce(model, data, ci, cf)
        fn = max(0.0, float(cf[0]))
        if fn <= 0.0:
            continue
        total_normal_force += fn
        pos = np.asarray(con.pos, dtype=np.float64)
        # Contact frame row 0 is normal pointing from geom1 to geom2
        frame = np.asarray(con.frame, dtype=np.float64).reshape(3, 3)
        nrm = frame[0]
        if g2 == striker_geom_id:
            nrm = -nrm
        weighted_pos += fn * pos
        weighted_nrm += fn * nrm

    if total_normal_force <= 0.0:
        return 0.0, np.zeros(3, dtype=np.float64), np.array([1.0, 0.0, 0.0], dtype=np.float64)

    avg_pos = weighted_pos / total_normal_force
    nrm_norm = float(np.linalg.norm(weighted_nrm))
    avg_nrm = weighted_nrm / nrm_norm if nrm_norm > 1e-12 else np.array([1.0, 0.0, 0.0], dtype=np.float64)
    return total_normal_force * dt, avg_pos, avg_nrm


def _capture_frame(
    step: int,
    data: mujoco.MjData,
    shard_qpos_addrs: list[int],
    shard_qvel_addrs: list[int],
    striker_qpos_addr: int,
    striker_qvel_addr: int,
    welds_active: bool,
) -> ShardPoseFrame:
    positions = []
    quaternions = []
    lin_vels = []
    ang_vels = []
    for pa, va in zip(shard_qpos_addrs, shard_qvel_addrs):
        p = data.qpos[pa : pa + 3]
        q = data.qpos[pa + 3 : pa + 7]
        lv = data.qvel[va : va + 3]
        av = data.qvel[va + 3 : va + 6]
        positions.append((float(p[0]), float(p[1]), float(p[2])))
        quaternions.append((float(q[0]), float(q[1]), float(q[2]), float(q[3])))
        lin_vels.append((float(lv[0]), float(lv[1]), float(lv[2])))
        ang_vels.append((float(av[0]), float(av[1]), float(av[2])))

    sp = data.qpos[striker_qpos_addr : striker_qpos_addr + 3]
    sv = data.qvel[striker_qvel_addr : striker_qvel_addr + 3]
    return ShardPoseFrame(
        step=step,
        time_s=float(data.time),
        welds_active=welds_active,
        shard_positions=tuple(positions),
        shard_quaternions=tuple(quaternions),
        shard_linear_velocities=tuple(lin_vels),
        shard_angular_velocities=tuple(ang_vels),
        striker_position=(float(sp[0]), float(sp[1]), float(sp[2])),
        striker_linear_velocity=(float(sv[0]), float(sv[1]), float(sv[2])),
    )


def _hash_frames(frames: list[ShardPoseFrame]) -> str:
    """Compute a bitwise-deterministic SHA-256 digest over recorded IEEE-754 double poses & velocities."""
    h = hashlib.sha256()
    for fr in frames:
        buf = np.array(
            [
                float(fr.step),
                fr.time_s,
                1.0 if fr.welds_active else 0.0,
                *fr.striker_position,
                *fr.striker_linear_velocity,
                *(c for p in fr.shard_positions for c in p),
                *(c for q in fr.shard_quaternions for c in q),
                *(c for v in fr.shard_linear_velocities for c in v),
                *(c for w in fr.shard_angular_velocities for c in w),
            ],
            dtype="<f8",
        )
        h.update(buf.tobytes())
    return h.hexdigest()


def run_shatter_simulation(
    body_id: str,
    config: ShatterConfig | None = None,
) -> ShardTrajectory:
    """Run a deterministic MuJoCo 4.0.0 pre-fractured shatter/dent simulation.

    Parameters
    ----------
    body_id:
        Planet ID (`"earth"`, `"mars"`, `"moon"`) loaded via `kinetra_core.load_body`,
        or `"free_space"` (zero gravity, no ground/wall) for isolated momentum verification.
    config:
        Optional `ShatterConfig` specifying material, geometry, shard count (<= 24),
        striker initial state, and integration duration.
    """
    cfg = config if config is not None else ShatterConfig()
    _validate_config(body_id, cfg)

    material, _ = load_fracture_material(cfg.material_id)
    gravity_vec, ground_mu = _resolve_planet_params(body_id)
    cell_set = _build_cell_set(cfg, density_kg_m3=material.density.value)

    include_ground = cfg.include_ground and (body_id != "free_space")
    include_back_wall = cfg.include_back_wall and (body_id != "free_space")

    mjcf = build_shatter_mjcf(
        cell_set,
        gravity_vec=gravity_vec,
        ground_friction=ground_mu,
        material_friction=material.friction.value,
        config=cfg,
        include_ground=include_ground,
        include_back_wall=include_back_wall,
    )

    model = mujoco.MjModel.from_xml_string(mjcf)
    data = mujoco.MjData(model)
    ptag = build_platform_tag(model, substeps_per_tick=1)

    shard_body_ids = [
        mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, f"shard_{i}")
        for i in range(cell_set.shard_count)
    ]
    shard_geom_ids = {
        mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, f"shard_geom_{i}")
        for i in range(cell_set.shard_count)
    }
    shard_qpos_addrs = [
        int(model.jnt_qposadr[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, f"shard_jnt_{i}")])
        for i in range(cell_set.shard_count)
    ]
    shard_qvel_addrs = [
        int(model.jnt_dofadr[mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, f"shard_jnt_{i}")])
        for i in range(cell_set.shard_count)
    ]
    striker_body_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "striker")
    striker_geom_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, "striker_geom")
    striker_jnt_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, "striker_jnt")
    striker_qpos_addr = int(model.jnt_qposadr[striker_jnt_id])
    striker_qvel_addr = int(model.jnt_dofadr[striker_jnt_id])

    # Set initial kinetic striker velocity
    data.qvel[striker_qvel_addr : striker_qvel_addr + 3] = np.asarray(cfg.striker_initial_vel, dtype=np.float64)
    mujoco.mj_forward(model, data)

    # Pre-impact mass & total linear momentum
    total_mass_pre = float(sum(model.body_mass[bid] for bid in shard_body_ids))
    p_pre = _compute_total_linear_momentum(
        model, data, shard_body_ids, striker_body_id, shard_qvel_addrs, striker_qvel_addr
    )

    # Effective contact patch area & body size for deformation.py
    if cfg.contact_area_m2 is not None:
        contact_area = float(cfg.contact_area_m2)
    else:
        r_patch = 0.25 * cfg.striker_radius_m
        contact_area = math.pi * r_patch * r_patch

    if cfg.shape_kind == "box":
        hx, hy, hz = cfg.box_half_extents
        body_size = (2.0 * hx, 2.0 * hy, 2.0 * hz)
    else:
        d = 2.0 * cfg.cylinder_radius
        body_size = (d, d, 2.0 * cfg.cylinder_half_height)

    total_steps = max(1, int(round(cfg.duration_s / cfg.timestep_s)))
    frames: list[ShardPoseFrame] = [
        _capture_frame(
            0,
            data,
            shard_qpos_addrs,
            shard_qvel_addrs,
            striker_qpos_addr,
            striker_qvel_addr,
            welds_active=bool(model.neq > 0 and np.any(data.eq_active)),
        )
    ]

    shattered = False
    shatter_step: int | None = None
    shatter_time_s: float | None = None
    impact_response: ImpactResponse | None = None
    dent_events: list[DentEvent] = []

    accumulated_impulse = 0.0
    peak_impulse = 0.0
    in_contact_episode = False
    episode_pos = np.zeros(3, dtype=np.float64)
    episode_nrm = np.array([1.0, 0.0, 0.0], dtype=np.float64)

    target_xy = np.array(cfg.target_center[:2], dtype=np.float64)
    max_shard_speed = 0.0
    max_horiz_travel = 0.0
    max_height = float(cfg.target_center[2])

    t0 = time.perf_counter()
    for step in range(1, total_steps + 1):
        mujoco.mj_step(model, data)

        # Guard against NaN / numerical explosion
        if not (np.all(np.isfinite(data.qpos)) and np.all(np.isfinite(data.qvel))):
            raise ShatterSimulationError(f"Non-finite state encountered at step {step} (t={data.time:.4f}s)")

        if not shattered:
            step_imp, c_pos, c_nrm = _measure_striker_contact(
                model, data, striker_geom_id, shard_geom_ids, cfg.timestep_s
            )
            if step_imp > 0.0:
                in_contact_episode = True
                accumulated_impulse += step_imp
                episode_pos = c_pos
                episode_nrm = c_nrm
                if accumulated_impulse > peak_impulse:
                    peak_impulse = accumulated_impulse

                rel_pt = (
                    float(episode_pos[0] - cfg.target_center[0]),
                    float(episode_pos[1] - cfg.target_center[1]),
                    float(episode_pos[2] - cfg.target_center[2]),
                )
                resp = evaluate_impact_response(
                    material_id=cfg.material_id,
                    impact_impulse_n_s=accumulated_impulse,
                    contact_area_m2=contact_area,
                    impact_point=rel_pt,
                    impact_normal=(float(episode_nrm[0]), float(episode_nrm[1]), float(episode_nrm[2])),
                    body_size=body_size,
                    impact_duration_s=cfg.impact_duration_s,
                    label=cfg.label,
                )
                impact_response = resp
                if resp.triggers_weld_release:
                    # Release all Voronoi shard weld constraints at the exact impact step
                    data.eq_active[:] = 0
                    shattered = True
                    shatter_step = step
                    shatter_time_s = float(data.time)
            elif in_contact_episode:
                # Contact pulse concluded without triggering shatter -> record dent if plastic
                if impact_response is not None and impact_response.dent is not None:
                    dent_events.append(impact_response.dent)
                in_contact_episode = False
                accumulated_impulse = 0.0

        # Track kinematics across all shards
        for pa, va in zip(shard_qpos_addrs, shard_qvel_addrs):
            pos = data.qpos[pa : pa + 3]
            vel = data.qvel[va : va + 3]
            spd = float(np.linalg.norm(vel))
            if spd > max_shard_speed:
                max_shard_speed = spd
            horiz = float(np.linalg.norm(pos[:2] - target_xy))
            if horiz > max_horiz_travel:
                max_horiz_travel = horiz
            if float(pos[2]) > max_height:
                max_height = float(pos[2])

        if step % cfg.record_stride == 0 or step == total_steps or step == shatter_step:
            frames.append(
                _capture_frame(
                    step,
                    data,
                    shard_qpos_addrs,
                    shard_qvel_addrs,
                    striker_qpos_addr,
                    striker_qvel_addr,
                    welds_active=bool(model.neq > 0 and np.any(data.eq_active)),
                )
            )

    # Flush trailing plastic dent episode if simulation ended while still in contact
    if not shattered and in_contact_episode and impact_response is not None and impact_response.dent is not None:
        dent_events.append(impact_response.dent)

    wall_time = max(time.perf_counter() - t0, 1e-9)
    sim_duration = float(data.time)
    measured_rtf = sim_duration / wall_time

    total_mass_post = float(sum(model.body_mass[bid] for bid in shard_body_ids))
    mass_err = abs(total_mass_post - total_mass_pre)

    p_post = _compute_total_linear_momentum(
        model, data, shard_body_ids, striker_body_id, shard_qvel_addrs, striker_qvel_addr
    )
    p_pre_norm = float(np.linalg.norm(p_pre))
    p_rel_err = float(np.linalg.norm(p_post - p_pre) / p_pre_norm) if p_pre_norm > 1e-12 else float(np.linalg.norm(p_post - p_pre))

    traj_hash = _hash_frames(frames)

    return ShardTrajectory(
        body_id=body_id,
        gravity_m_s2=gravity_vec,
        material_id=cfg.material_id,
        shard_count=cell_set.shard_count,
        seed=cfg.seed,
        timestep_s=cfg.timestep_s,
        total_steps=total_steps,
        sim_duration_s=sim_duration,
        shattered=shattered,
        shatter_step=shatter_step,
        shatter_time_s=shatter_time_s,
        peak_impact_impulse_n_s=float(peak_impulse),
        impact_response=impact_response,
        dent_events=tuple(dent_events),
        total_mass_pre_kg=total_mass_pre,
        total_mass_post_kg=total_mass_post,
        mass_conservation_error_kg=mass_err,
        linear_momentum_pre_kg_m_s=(float(p_pre[0]), float(p_pre[1]), float(p_pre[2])),
        linear_momentum_post_kg_m_s=(float(p_post[0]), float(p_post[1]), float(p_post[2])),
        linear_momentum_relative_error=p_rel_err,
        max_shard_speed_m_s=max_shard_speed,
        max_shard_horizontal_travel_m=max_horiz_travel,
        max_shard_height_m=max_height,
        wall_time_s=wall_time,
        measured_rtf=measured_rtf,
        platform_tag=ptag,
        trajectory_sha256=traj_hash,
        frames=tuple(frames),
        cell_set=cell_set,
    )


__all__ = [
    "DEFAULT_DURATION_S",
    "DEFAULT_RECORD_STRIDE",
    "DEFAULT_TIMESTEP_S",
    "ShardPoseFrame",
    "ShardTrajectory",
    "ShatterConfig",
    "ShatterSimulationError",
    "build_shatter_mjcf",
    "run_shatter_simulation",
]
