"""[CB-05a] Production high-speed rigid-body impact stabilizer (`kinetra_engine.pvp.impact_stabilizer`).

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
- Strictly game-level abstract rigid-body collision stabilization in MuJoCo 4.0:
  1. **Analytic swept sphere-vs-box TOI pre-check** (world-frame OBB via body rotation
     `xmat` + Minkowski-expanded slab intersection, reusing `swept_sphere_box_toi` from CB-02).
  2. **Adaptive local substepping** triggered only on ticks where a fast projectile's swept
     segment (with relative target velocity and configurable proximity margin) intersects or
     touches a tracked target plate, or while contact is active (`ncon > 0`). Non-impact cruise
     ticks run at the base public timestep (`substeps = 1`), avoiding global 40x slowdown.
  3. **CB-02 stiff-contact regime enforcement** (`ContactRegime.STIFF_HARD`, `solref="0.0001 1"`
     by default) applied to projectile and target geoms so soft-contact pass-through cannot
     occur (`docs/research/cb02-impact-spike.md` §1, §5.2).
  4. **CB-02 speed cap guard** (`CB02_MAX_LAUNCH_SPEED_M_S = 300.0 m/s` default) refusing
     speeds outside the verified stabilized range unless an explicit higher-cap configuration
     is declared.
  5. **Impulse-momentum residual & kinetic-energy passivity audit** using exact world-frame
     contact force integration (`c.frame.T @ cf[:3]`) and exact H1 8-component `PlatformTag`
     deterministic trajectory hashing (`TrajectoryEvidence`, `compare_trajectories`).
- NO real-world weapon ballistics, NO explosives/propellant chemistry, NO warheads/fuzes,
  NO terminal ballistics (penetration depth, spalling, fragmentation, FEM, fire), NO real
  weapon guidance, and NO physical export (BOM/STEP/STL/hardware kit).
- Zero hardcoded planet gravity or liquid density literals: planetary environments are read
  solely via `kinetra_core.load_body`, and inertial verification runs use zero gravity (`0 0 0`).
"""

from __future__ import annotations

import hashlib
import math
import time
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Annotated, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field

from kinetra_core import (
    MAX_TIMESTEP_S,
    PlatformTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    load_body,
)
from kinetra_engine.pvp.impact_spike import (
    DEFAULT_PLATE_HALF_EXTENT_YZ_M,
    DEFAULT_PLATE_MASS_KG,
    DEFAULT_SPHERE_RADIUS_M,
    KINETRA_DEFAULT_CONDIM,
    KINETRA_DEFAULT_SOLIMP,
    ContactRegime,
    SweptHit,
    TunnelingCause,
    required_substeps_for_no_geometric_miss,
    swept_sphere_box_toi,
)
from kinetra_engine.pvp.launcher import (
    CB02_DEFAULT_SUBSTEPS_PER_TICK,
    CB02_MAX_LAUNCH_SPEED_M_S,
    CB02_MIN_TARGET_THICKNESS_M,
    DEFAULT_TUNNELING_LIMIT,
    TunnelingSpeedLimit,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.run.platform_tag import platform_tag

# ---------------------------------------------------------------------------
# Constants & V1 honest labels (badge: 기본값 / 단순화 모델)
# ---------------------------------------------------------------------------

STABILIZER_MODEL_LABEL: str = (
    "단순화 모델: 고속 충돌 안정화(스윕 TOI 사전 검사 + 충돌 틱 적응 서브스텝 + CB-02 강성 접촉)"
)
"""Assumption-table model label attached to every stabilized fast-contact run."""

DEFAULT_SWEEP_MARGIN_M: float = 1e-3
"""Extra conservative padding [m] added to sphere radius in swept proximity pre-check (badge: 기본값)."""

DEFAULT_SUBSTEP_SAFETY_FACTOR: float = 2.5
"""Minimum internal step subdivisions across `(T + 2r)` on impact ticks so `v*h <= (T + 2r)/2.5` (badge: 기본값)."""

DEFAULT_MIN_IMPACT_SUBSTEPS: int = CB02_DEFAULT_SUBSTEPS_PER_TICK
"""Baseline minimum substeps on an impact tick (`16`, matching CB-02 §5.2 / X-10; badge: 기본값)."""

DEFAULT_MAX_IMPACT_SUBSTEPS: int = 80
"""Upper bound on adaptive substeps per tick for very thin plates or small radii (badge: 기본값)."""

DEFAULT_STIFF_SOLREF_MAX_TIMECONST_S: float = ContactRegime.STIFF_HARD.timeconst_s
"""Maximum permitted contact `solref` time constant [s] for stabilized high-speed geoms (`0.0001 s`; badge: 기본값)."""

DEFAULT_STABILIZED_SPEED_GRID_M_S: tuple[float, ...] = (5.0, 20.0, 50.0, 150.0, 300.0)
"""Default verification speed grid [m/s] spanning slow impact up to CB-02 300 m/s ceiling (badge: 기본값)."""

DEFAULT_STABILIZED_THICKNESS_GRID_M: tuple[float, ...] = (0.010, 0.025, 0.050)
"""Default verification plate thickness grid [m]: 10 mm, 25 mm, 50 mm (badge: 기본값)."""

DEFAULT_STABILIZED_MASS_GRID_KG: tuple[float, ...] = (0.1, 1.0, 10.0)
"""Default verification projectile mass grid [kg] matching CB-02 abstract grid (badge: 기본값)."""

_SPEED_EPS: float = 1e-12
_MOMENTUM_EPS: float = 1e-12
_KE_EPS: float = 1e-12

_Finite = Annotated[float, Field(allow_inf_nan=False)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class ImpactStabilizerError(ValueError):
    """Base error raised by `ImpactStabilizer` on invalid setup or violated physics guards."""


class SpeedCapViolationError(ImpactStabilizerError):
    """Raised when a tracked projectile exceeds the configured CB-02 speed cap."""

    def __init__(self, *, body_name: str, speed_m_s: float, max_speed_m_s: float) -> None:
        self.body_name = body_name
        self.speed_m_s = speed_m_s
        self.max_speed_m_s = max_speed_m_s
        super().__init__(
            f"projectile body {body_name!r} speed {speed_m_s:.4g} m/s exceeds CB-02 stabilized cap "
            f"{max_speed_m_s:.4g} m/s"
        )


class ContactStiffnessViolationError(ImpactStabilizerError):
    """Raised when a model geom violates the required CB-02 stiff-contact regime."""

    def __init__(self, *, geom_name: str, timeconst_s: float, max_timeconst_s: float) -> None:
        self.geom_name = geom_name
        self.timeconst_s = timeconst_s
        self.max_timeconst_s = max_timeconst_s
        super().__init__(
            f"geom {geom_name!r} contact solref timeconst={timeconst_s:.6g} s exceeds stiff-contact "
            f"ceiling {max_timeconst_s:.6g} s (soft-contact pass-through risk, CB-02 §1)"
        )


# ---------------------------------------------------------------------------
# Configuration & tracked entity descriptors
# ---------------------------------------------------------------------------


class ImpactStabilizerConfig(_Strict):
    """Configuration for adaptive high-speed rigid-body impact stabilization (CB-05a)."""

    public_timestep_s: _Positive = MAX_TIMESTEP_S
    max_speed_m_s: _Positive = CB02_MAX_LAUNCH_SPEED_M_S
    contact_regime: ContactRegime = ContactRegime.STIFF_HARD
    min_impact_substeps: Annotated[int, Field(strict=True, ge=1, le=200)] = DEFAULT_MIN_IMPACT_SUBSTEPS
    max_impact_substeps: Annotated[int, Field(strict=True, ge=1, le=400)] = DEFAULT_MAX_IMPACT_SUBSTEPS
    substep_safety_factor: Annotated[float, Field(allow_inf_nan=False, ge=1.0)] = DEFAULT_SUBSTEP_SAFETY_FACTOR
    sweep_margin_m: _NonNegative = DEFAULT_SWEEP_MARGIN_M
    min_target_thickness_m: _Positive = CB02_MIN_TARGET_THICKNESS_M
    enforce_stiff_regime: bool = True
    auto_apply_stiff_solref: bool = True
    strict_speed_cap: bool = True
    cooldown_ticks_after_contact: Annotated[int, Field(strict=True, ge=0, le=5)] = 1
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    model_label: str = STABILIZER_MODEL_LABEL

    def model_post_init(self, __context: object) -> None:
        if self.max_impact_substeps < self.min_impact_substeps:
            raise ValueError(
                f"max_impact_substeps ({self.max_impact_substeps}) must be >= "
                f"min_impact_substeps ({self.min_impact_substeps})"
            )
        if self.enforce_stiff_regime and self.contact_regime is ContactRegime.KINETRA_DEFAULT:
            raise ValueError(
                "enforce_stiff_regime=True forbids ContactRegime.KINETRA_DEFAULT (solref='0.02 1' "
                "causes soft-contact pass-through above ~4 m/s per CB-02 §1)"
            )

    @classmethod
    def from_tunneling_limit(
        cls,
        limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
        *,
        max_impact_substeps: int = DEFAULT_MAX_IMPACT_SUBSTEPS,
        substep_safety_factor: float = DEFAULT_SUBSTEP_SAFETY_FACTOR,
    ) -> ImpactStabilizerConfig:
        """Construct a stabilizer config directly aligned with a CB-04b `TunnelingSpeedLimit`."""
        return cls(
            public_timestep_s=limit.public_timestep_s,
            max_speed_m_s=limit.max_speed_m_s,
            contact_regime=limit.contact_regime,
            min_impact_substeps=limit.substeps_per_tick,
            max_impact_substeps=max(max_impact_substeps, limit.substeps_per_tick),
            substep_safety_factor=max(substep_safety_factor, limit.geometric_safety_factor),
            min_target_thickness_m=limit.min_target_thickness_m,
        )


@dataclass(frozen=True)
class TrackedProjectile:
    """Resolved MuJoCo handles for a fast kinetic projectile body/geom."""

    body_name: str
    geom_name: str
    body_id: int
    geom_id: int
    radius_m: float
    mass_kg: float


@dataclass(frozen=True)
class TrackedPlate:
    """Resolved MuJoCo handles for a structural box plate geom."""

    geom_name: str
    geom_id: int
    body_id: int
    half_extents_m: tuple[float, float, float]
    min_thickness_m: float


# ---------------------------------------------------------------------------
# Audit & result schemas (frozen Pydantic models)
# ---------------------------------------------------------------------------


class SweptProximityEvent(_Strict):
    """One swept sphere-vs-oriented-box TOI trigger recorded before a tick executes."""

    tick: Annotated[int, Field(ge=0)]
    projectile_body: str
    plate_geom: str
    toi_fraction: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    relative_speed_m_s: _NonNegative
    hit_point_world_m: tuple[_Finite, _Finite, _Finite]
    normal_world: tuple[_Finite, _Finite, _Finite]
    required_substeps: Annotated[int, Field(ge=1)]


class StabilizedTickResult(_Strict):
    """Per-public-tick diagnostic summary from `ImpactStabilizer.step_tick`."""

    tick: Annotated[int, Field(ge=0)]
    sim_time_s: _NonNegative
    public_timestep_s: _Positive
    substeps_used: Annotated[int, Field(ge=1)]
    internal_timestep_s: _Positive
    refined: bool
    refinement_reason: Literal["cruise", "swept_toi", "active_contact", "post_contact_cooldown"]
    swept_hits: tuple[SweptProximityEvent, ...]
    contact_substeps: Annotated[int, Field(ge=0)]
    tick_impulse_n_s: _NonNegative
    tick_peak_force_n: _NonNegative
    max_projectile_speed_m_s: _NonNegative


class ImpulseMomentumAudit(_Strict):
    """Impulse-momentum theorem and kinetic-energy passivity audit over a stabilized run."""

    projectile_body: str
    mass_kg: _Positive
    initial_momentum_world_n_s: tuple[_Finite, _Finite, _Finite]
    final_momentum_world_n_s: tuple[_Finite, _Finite, _Finite]
    momentum_change_world_n_s: tuple[_Finite, _Finite, _Finite]
    integrated_contact_impulse_world_n_s: tuple[_Finite, _Finite, _Finite]
    integrated_contact_impulse_mag_n_s: _NonNegative
    peak_contact_force_n: _NonNegative
    impulse_momentum_residual_n_s: _NonNegative
    impulse_momentum_residual_rel: _NonNegative
    initial_kinetic_energy_j: _NonNegative
    final_kinetic_energy_j: _NonNegative
    kinetic_energy_ratio: _NonNegative
    energy_passive: bool
    two_body_momentum_residual_rel: _NonNegative | None = None
    two_body_energy_passive: bool | None = None


class StabilizedImpactRun(_Strict):
    """Complete result of one stabilized high-speed impact simulation with H1 PlatformTag evidence."""

    mass_kg: _Positive
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    sphere_radius_m: _Positive
    oblique_angle_deg: Annotated[float, Field(allow_inf_nan=False, ge=0.0, lt=90.0)]
    phase_fraction: Annotated[float, Field(allow_inf_nan=False, ge=0.0, lt=1.0)]
    free_plate: bool
    planet_id: str | None
    public_timestep_s: _Positive
    total_ticks: Annotated[int, Field(ge=1)]
    refined_ticks: Annotated[int, Field(ge=0)]
    total_internal_steps: Annotated[int, Field(ge=1)]
    max_substeps_used: Annotated[int, Field(ge=1)]
    swept_trigger_count: Annotated[int, Field(ge=0)]
    tunneled: bool
    had_contact: bool
    cause: TunnelingCause
    final_x_m: _Finite
    final_vx_m_s: _Finite
    plate_final_vx_m_s: _Finite
    wall_time_s: _NonNegative
    audit: ImpulseMomentumAudit
    evidence: TrajectoryEvidence
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    model_label: str = STABILIZER_MODEL_LABEL


class StabilizedGridCell(_Strict):
    """Aggregated zero-tunneling & determinism cell for one `(mass, speed, thickness)` grid point."""

    mass_kg: _Positive
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    sphere_radius_m: _Positive
    phase_count: Annotated[int, Field(ge=1)]
    tunneled_count: Annotated[int, Field(ge=0)]
    tunneling_rate: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    contact_detected_count: Annotated[int, Field(ge=0)]
    swept_triggered_count: Annotated[int, Field(ge=0)]
    max_substeps_used: Annotated[int, Field(ge=1)]
    mean_refined_tick_fraction: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    max_impulse_momentum_residual_rel: _NonNegative
    max_kinetic_energy_ratio: _NonNegative
    all_energy_passive: bool
    repeat_count: Annotated[int, Field(ge=2)]
    all_hashes_match: bool
    comparison: TrajectoryComparison
    evidence: TrajectoryEvidence
    runs: tuple[StabilizedImpactRun, ...]


class RuntimeOverheadSummary(_Strict):
    """Measured runtime overhead of adaptive stabilization vs unstabilized baseline & global fixed substep."""

    scenario_description: str
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    public_timestep_s: _Positive
    total_ticks: Annotated[int, Field(ge=1)]
    repeat_runs: Annotated[int, Field(ge=1)]
    baseline_wall_time_s: _NonNegative
    baseline_internal_steps: Annotated[int, Field(ge=1)]
    baseline_tunneled: bool
    adaptive_wall_time_s: _NonNegative
    adaptive_internal_steps: Annotated[int, Field(ge=1)]
    adaptive_refined_ticks: Annotated[int, Field(ge=0)]
    adaptive_tunneled: bool
    global_substep_wall_time_s: _NonNegative
    global_substep_internal_steps: Annotated[int, Field(ge=1)]
    global_substep_factor: Annotated[int, Field(ge=1)]
    global_substep_tunneled: bool
    adaptive_vs_baseline_wall_ratio: _NonNegative
    adaptive_vs_baseline_step_ratio: _NonNegative
    adaptive_vs_global_wall_ratio: _NonNegative
    adaptive_vs_global_step_ratio: _NonNegative
    platform: PlatformTag


class StabilizedGridReport(_Strict):
    """Full CB-05a verification grid report with zero-tunneling proof, H1 determinism, and runtime overhead."""

    issue: Literal["CB-05a #320"] = "CB-05a #320"
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    model_label: str = STABILIZER_MODEL_LABEL
    seed: Annotated[int, Field(strict=True, ge=0)]
    sphere_radius_m: _Positive
    config: ImpactStabilizerConfig
    cells: tuple[StabilizedGridCell, ...]
    total_trials: Annotated[int, Field(ge=1)]
    total_tunneled: Annotated[int, Field(ge=0)]
    all_cells_zero_tunneling: bool
    all_cells_deterministic: bool
    max_impulse_momentum_residual_rel: _NonNegative
    all_energy_passive: bool
    overhead: RuntimeOverheadSummary
    reference_platform: PlatformTag
    wall_time_s: _NonNegative


# ---------------------------------------------------------------------------
# Oriented box swept TOI & adaptive substep calculation
# ---------------------------------------------------------------------------


def swept_sphere_oriented_box_toi(
    start_pos_world: Sequence[float],
    end_pos_world: Sequence[float],
    sphere_radius: float,
    box_center_world: Sequence[float],
    box_rot_world: np.ndarray,
    box_half_extents: Sequence[float],
) -> SweptHit:
    """Continuous swept sphere vs arbitrarily oriented box (OBB) time-of-impact check.

    Transforms the sphere center segment into the box's local frame using `box_rot_world.T`,
    delegates to CB-02's `swept_sphere_box_toi`, and transforms hit point & normal back to world.
    """
    rot = np.asarray(box_rot_world, dtype=np.float64).reshape(3, 3)
    bc = np.asarray(box_center_world, dtype=np.float64).reshape(3)
    p0_w = np.asarray(start_pos_world, dtype=np.float64).reshape(3)
    p1_w = np.asarray(end_pos_world, dtype=np.float64).reshape(3)

    p0_l = rot.T @ (p0_w - bc)
    p1_l = rot.T @ (p1_w - bc)

    local_hit = swept_sphere_box_toi(p0_l, p1_l, sphere_radius, (0.0, 0.0, 0.0), box_half_extents)
    if not local_hit.hit:
        return local_hit

    assert local_hit.hit_point is not None and local_hit.normal is not None
    hit_w = bc + rot @ np.asarray(local_hit.hit_point, dtype=np.float64)
    norm_w = rot @ np.asarray(local_hit.normal, dtype=np.float64)
    n_len = float(np.linalg.norm(norm_w))
    if n_len > 0.0:
        norm_w = norm_w / n_len
    return SweptHit(
        hit=True,
        toi_fraction=local_hit.toi_fraction,
        hit_point=(float(hit_w[0]), float(hit_w[1]), float(hit_w[2])),
        normal=(float(norm_w[0]), float(norm_w[1]), float(norm_w[2])),
    )


def compute_adaptive_substeps(
    *,
    relative_speed_m_s: float,
    plate_thickness_m: float,
    sphere_radius_m: float,
    public_timestep_s: float,
    min_substeps: int = DEFAULT_MIN_IMPACT_SUBSTEPS,
    max_substeps: int = DEFAULT_MAX_IMPACT_SUBSTEPS,
    safety_factor: float = DEFAULT_SUBSTEP_SAFETY_FACTOR,
) -> int:
    """Compute required integer substeps per tick for zero tunneling on an impact tick.

    Guarantees two independent bounds:
    1. Geometric & impulse resolution bound: `v_rel * (dt / N) <= (T + 2r) / safety_factor`.
    2. Baseline CB-02 stiff-contact resolution floor: `N >= min_substeps` (default 16 at dt=2 ms,
       ensuring `h <= 0.125 ms` matches `solref="0.0001 1"`).
    """
    if not math.isfinite(relative_speed_m_s) or relative_speed_m_s < 0.0:
        raise ImpactStabilizerError(f"relative_speed_m_s must be finite and >= 0, got {relative_speed_m_s}")
    if relative_speed_m_s <= _SPEED_EPS:
        return min_substeps
    geom_needed = required_substeps_for_no_geometric_miss(
        speed_m_s=relative_speed_m_s,
        plate_thickness_m=plate_thickness_m,
        sphere_radius_m=sphere_radius_m,
        public_timestep_s=public_timestep_s,
        safety_factor=safety_factor,
    )
    return min(max_substeps, max(min_substeps, geom_needed))


# ---------------------------------------------------------------------------
# MuJoCo helpers (kinematics, stiff-contact enforcement, exact world impulse)
# ---------------------------------------------------------------------------


def _body_world_com_velocity(model: mujoco.MjModel, data: mujoco.MjData, body_id: int) -> np.ndarray:
    if body_id == 0:
        return np.zeros(3, dtype=np.float64)
    vel6 = np.zeros(6, dtype=np.float64)
    mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, body_id, vel6, 0)
    return vel6[3:6].copy()


def _geom_bounding_radius(model: mujoco.MjModel, geom_id: int) -> float:
    gtype = int(model.geom_type[geom_id])
    size = model.geom_size[geom_id]
    if gtype == int(mujoco.mjtGeom.mjGEOM_SPHERE):
        return float(size[0])
    if gtype in (int(mujoco.mjtGeom.mjGEOM_CAPSULE), int(mujoco.mjtGeom.mjGEOM_CYLINDER)):
        return float(size[0])
    if gtype == int(mujoco.mjtGeom.mjGEOM_BOX):
        return float(min(size[0], size[1], size[2]))
    return float(model.geom_rbound[geom_id])


def enforce_stiff_contact_regime(
    model: mujoco.MjModel,
    geom_ids: Sequence[int],
    *,
    regime: ContactRegime = ContactRegime.STIFF_HARD,
    auto_apply: bool = True,
) -> None:
    """Enforce CB-02 stiff contact (`solref`) on tracked projectile/target geoms.

    When `auto_apply=True`, updates `model.geom_solref[gid]` to `(regime.timeconst_s, dampratio)`
    for any tracked geom whose time constant is softer than `regime.timeconst_s`.
    When `auto_apply=False`, raises `ContactStiffnessViolationError` if any tracked geom is softer.
    """
    if regime is ContactRegime.KINETRA_DEFAULT:
        raise ImpactStabilizerError("enforce_stiff_contact_regime requires a stiff ContactRegime (not KINETRA_DEFAULT)")
    parts = regime.solref.split()
    target_tau = float(parts[0])
    target_damp = float(parts[1])

    for gid in geom_ids:
        cur_tau = float(model.geom_solref[gid, 0])
        # Negative solref[0] encodes direct (-stiffness, -damping); positive encodes (timeconst, dampratio)
        if cur_tau <= 0.0:
            continue
        if cur_tau > target_tau + 1e-12:
            if auto_apply:
                model.geom_solref[gid, 0] = target_tau
                model.geom_solref[gid, 1] = target_damp
            else:
                gname = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, gid) or f"geom#{gid}"
                raise ContactStiffnessViolationError(
                    geom_name=gname,
                    timeconst_s=cur_tau,
                    max_timeconst_s=target_tau,
                )


def _body_kinetic_energy(model: mujoco.MjModel, data: mujoco.MjData, body_id: int) -> float:
    """Rigid-body kinetic energy `0.5 m ||v||^2 + 0.5 w^T I w` [J] for a single free/rigid body."""
    if body_id == 0 or model.body_dofnum[body_id] == 0:
        return 0.0
    vel6 = np.zeros(6, dtype=np.float64)
    # flg_local=1 returns angular velocity [0:3] and linear velocity [3:6] in the body's inertial frame
    mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, body_id, vel6, 1)
    omega_i = vel6[0:3]
    v_i = vel6[3:6]
    mass = float(model.body_mass[body_id])
    inertia = np.asarray(model.body_inertia[body_id], dtype=np.float64)
    return float(0.5 * mass * float(np.dot(v_i, v_i)) + 0.5 * float(np.dot(omega_i * inertia, omega_i)))


def _contact_force_world_on_geom(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    contact_idx: int,
    target_geom_id: int,
    cf_buf: np.ndarray,
) -> np.ndarray | None:
    """Return 3D world-frame contact force [N] acting ON `target_geom_id`, or None if uninvolved."""
    c = data.contact[contact_idx]
    if c.geom1 != target_geom_id and c.geom2 != target_geom_id:
        return None
    mujoco.mj_contactForce(model, data, contact_idx, cf_buf)
    frame = np.asarray(c.frame, dtype=np.float64).reshape(3, 3)
    # MuJoCo convention: cf[:3] is force in contact frame exerted by geom1 ON geom2;
    # rows of `frame` are the contact frame basis vectors in world coordinates, so world = frame.T @ cf[:3].
    f_world_on_g2 = frame.T @ cf_buf[:3]
    if c.geom2 == target_geom_id:
        return f_world_on_g2
    return -f_world_on_g2


# ---------------------------------------------------------------------------
# Production ImpactStabilizer
# ---------------------------------------------------------------------------


class ImpactStabilizer:
    """Production high-speed rigid-body impact stabilizer for MuJoCo 4.0 (CB-05a).

    Operates on any compiled `mujoco.MjModel` + `mujoco.MjData` with registered kinetic
    projectiles and structural box plates:
    - Enforces CB-02 stiff contact (`solref`) on tracked projectile/plate geoms at bind time.
    - Before each public tick (`step_tick`), performs an O(P * B) swept sphere-vs-OBB TOI
      pre-check accounting for both projectile and moving-plate velocities plus `sweep_margin_m`.
    - When a swept hit is imminent or contact is currently active (or in short post-contact
      cooldown), switches `model.opt.timestep` locally to `public_dt / N_adaptive`, runs all
      `N_adaptive` internal steps deterministically, and restores `model.opt.timestep = public_dt`
      before returning. Cruise ticks run at 1 step per public tick.
    - Tracks exact world-frame contact impulse, peak contact force, momentum change, kinetic
      energy passivity, and a deterministic SHA-256 trajectory hash bound to H1 `PlatformTag`.
    """

    def __init__(
        self,
        model: mujoco.MjModel,
        data: mujoco.MjData,
        *,
        projectile_bodies: Sequence[str],
        plate_geoms: Sequence[str],
        config: ImpactStabilizerConfig | None = None,
    ) -> None:
        if not projectile_bodies:
            raise ImpactStabilizerError("projectile_bodies must contain at least one body name")
        if not plate_geoms:
            raise ImpactStabilizerError("plate_geoms must contain at least one geom name")

        self.model = model
        self.data = data
        self.config = config or ImpactStabilizerConfig()

        # Resolve projectiles (each body's primary collision geom)
        projectiles: list[TrackedProjectile] = []
        seen_proj: set[int] = set()
        for bname in projectile_bodies:
            bid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, bname))
            if bid <= 0:
                raise ImpactStabilizerError(f"projectile body {bname!r} not found (or is world body)")
            if bid in seen_proj:
                raise ImpactStabilizerError(f"duplicate projectile body {bname!r}")
            if int(model.body_dofnum[bid]) == 0:
                raise ImpactStabilizerError(f"projectile body {bname!r} has 0 DOFs")
            geom_num = int(model.body_geomnum[bid])
            if geom_num < 1:
                raise ImpactStabilizerError(f"projectile body {bname!r} has no geoms")
            gid = int(model.body_geomadr[bid])
            gname = mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_GEOM, gid) or f"{bname}_geom"
            radius = _geom_bounding_radius(model, gid)
            mass = float(model.body_mass[bid])
            if radius <= 0.0 or mass <= 0.0:
                raise ImpactStabilizerError(
                    f"projectile body {bname!r} has non-positive radius ({radius}) or mass ({mass})"
                )
            projectiles.append(
                TrackedProjectile(
                    body_name=bname,
                    geom_name=gname,
                    body_id=bid,
                    geom_id=gid,
                    radius_m=radius,
                    mass_kg=mass,
                )
            )
            seen_proj.add(bid)
        self.projectiles: tuple[TrackedProjectile, ...] = tuple(projectiles)

        # Resolve target box plates
        plates: list[TrackedPlate] = []
        seen_plates: set[int] = set()
        for gname in plate_geoms:
            gid = int(mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, gname))
            if gid < 0:
                raise ImpactStabilizerError(f"plate geom {gname!r} not found in MuJoCo model")
            if gid in seen_plates:
                raise ImpactStabilizerError(f"duplicate plate geom {gname!r}")
            if int(model.geom_type[gid]) != int(mujoco.mjtGeom.mjGEOM_BOX):
                raise ImpactStabilizerError(f"plate geom {gname!r} must be a box geom for swept box TOI")
            size = model.geom_size[gid]
            half_ext = (float(size[0]), float(size[1]), float(size[2]))
            min_thick = 2.0 * min(half_ext)
            if min_thick <= 0.0:
                raise ImpactStabilizerError(f"plate geom {gname!r} has non-positive dimensions {half_ext}")
            plates.append(
                TrackedPlate(
                    geom_name=gname,
                    geom_id=gid,
                    body_id=int(model.geom_bodyid[gid]),
                    half_extents_m=half_ext,
                    min_thickness_m=min_thick,
                )
            )
            seen_plates.add(gid)
        self.plates: tuple[TrackedPlate, ...] = tuple(plates)

        # Enforce CB-02 stiff-contact regime on all tracked geoms
        tracked_gids = [p.geom_id for p in self.projectiles] + [pl.geom_id for pl in self.plates]
        if self.config.enforce_stiff_regime:
            enforce_stiff_contact_regime(
                model,
                tracked_gids,
                regime=self.config.contact_regime,
                auto_apply=self.config.auto_apply_stiff_solref,
            )

        # Ensure base model timestep matches configured public_timestep_s
        self.model.opt.timestep = self.config.public_timestep_s
        mujoco.mj_forward(self.model, self.data)

        # Capture H1 PlatformTag at the configured public timestep
        self._platform_tag: PlatformTag = platform_tag(self.model, substeps_per_tick=1)

        # Runtime counters and per-projectile impulse/momentum accumulators
        self._tick: int = 0
        self._refined_ticks: int = 0
        self._total_internal_steps: int = 0
        self._max_substeps_used: int = 1
        self._swept_trigger_count: int = 0
        self._cooldown_remaining: int = 0
        self._cf_buf = np.zeros(6, dtype=np.float64)
        self._hasher = hashlib.sha256()

        # Initial momentum & energy snapshots for exact audit
        self._initial_p: dict[str, np.ndarray] = {}
        self._initial_ke: dict[str, float] = {}
        self._accum_impulse: dict[str, np.ndarray] = {}
        self._accum_impulse_mag: dict[str, float] = {}
        self._peak_force: dict[str, float] = {}
        self._had_contact: dict[str, bool] = {}

        for proj in self.projectiles:
            v0 = _body_world_com_velocity(self.model, self.data, proj.body_id)
            self._initial_p[proj.body_name] = proj.mass_kg * v0
            self._initial_ke[proj.body_name] = _body_kinetic_energy(self.model, self.data, proj.body_id)
            self._accum_impulse[proj.body_name] = np.zeros(3, dtype=np.float64)
            self._accum_impulse_mag[proj.body_name] = 0.0
            self._peak_force[proj.body_name] = 0.0
            self._had_contact[proj.body_name] = False

        # Snapshot initial dynamic plate momentum & energy for optional 2-body conservation check
        dynamic_plate_bids = sorted({pl.body_id for pl in self.plates if pl.body_id > 0 and int(model.body_dofnum[pl.body_id]) > 0})
        self._dynamic_plate_bids: tuple[int, ...] = tuple(dynamic_plate_bids)
        self._initial_system_p = np.zeros(3, dtype=np.float64)
        self._initial_system_ke = 0.0
        for proj in self.projectiles:
            self._initial_system_p += self._initial_p[proj.body_name]
            self._initial_system_ke += self._initial_ke[proj.body_name]
        for bid in self._dynamic_plate_bids:
            v_pl = _body_world_com_velocity(self.model, self.data, bid)
            self._initial_system_p += float(self.model.body_mass[bid]) * v_pl
            self._initial_system_ke += _body_kinetic_energy(self.model, self.data, bid)

    @property
    def platform(self) -> PlatformTag:
        """H1 8-component `PlatformTag` captured from the bound MuJoCo model."""
        return self._platform_tag

    @property
    def ticks_completed(self) -> int:
        return self._tick

    @property
    def refined_ticks(self) -> int:
        return self._refined_ticks

    @property
    def total_internal_steps(self) -> int:
        return self._total_internal_steps

    @property
    def max_substeps_used(self) -> int:
        return self._max_substeps_used

    @property
    def swept_trigger_count(self) -> int:
        return self._swept_trigger_count

    def _has_tracked_contact(self) -> bool:
        proj_gids = {p.geom_id for p in self.projectiles}
        for ci in range(int(self.data.ncon)):
            c = self.data.contact[ci]
            if int(c.geom1) in proj_gids or int(c.geom2) in proj_gids:
                return True
        return False

    def _predict_swept_hits(self) -> tuple[list[SweptProximityEvent], int, float]:
        """Run O(P * B) swept sphere-vs-OBB proximity pre-check for the upcoming public tick."""
        dt = self.config.public_timestep_s
        g_vec = np.asarray(self.model.opt.gravity, dtype=np.float64)
        events: list[SweptProximityEvent] = []
        max_req_substeps = 1
        max_proj_speed = 0.0

        for proj in self.projectiles:
            p_pos = np.asarray(self.data.geom_xpos[proj.geom_id], dtype=np.float64).copy()
            p_vel = _body_world_com_velocity(self.model, self.data, proj.body_id)
            p_speed = float(np.linalg.norm(p_vel))
            if p_speed > max_proj_speed:
                max_proj_speed = p_speed
            if self.config.strict_speed_cap and p_speed > self.config.max_speed_m_s + 1e-6:
                raise SpeedCapViolationError(
                    body_name=proj.body_name,
                    speed_m_s=p_speed,
                    max_speed_m_s=self.config.max_speed_m_s,
                )

            # Half-step gravitational displacement term ensures curved trajectories never miss a thin plate
            p_disp = p_vel * dt + 0.5 * g_vec * (dt * dt)

            for plate in self.plates:
                pl_pos = np.asarray(self.data.geom_xpos[plate.geom_id], dtype=np.float64).copy()
                pl_rot = np.asarray(self.data.geom_xmat[plate.geom_id], dtype=np.float64).reshape(3, 3)
                pl_vel = _body_world_com_velocity(self.model, self.data, plate.body_id)
                pl_disp = pl_vel * dt + (0.5 * g_vec * (dt * dt) if plate.body_id > 0 and int(self.model.body_dofnum[plate.body_id]) > 0 else 0.0)

                rel_disp = p_disp - pl_disp
                rel_vel = p_vel - pl_vel
                rel_speed = float(np.linalg.norm(rel_vel))

                # Sweep in plate's co-moving frame: start at p_pos, end at p_pos + rel_disp
                sw = swept_sphere_oriented_box_toi(
                    p_pos,
                    p_pos + rel_disp,
                    proj.radius_m + self.config.sweep_margin_m,
                    pl_pos,
                    pl_rot,
                    plate.half_extents_m,
                )
                if sw.hit:
                    assert sw.toi_fraction is not None and sw.hit_point is not None and sw.normal is not None
                    req_sub = compute_adaptive_substeps(
                        relative_speed_m_s=max(rel_speed, p_speed),
                        plate_thickness_m=min(plate.min_thickness_m, self.config.min_target_thickness_m)
                        if plate.min_thickness_m < self.config.min_target_thickness_m
                        else plate.min_thickness_m,
                        sphere_radius_m=proj.radius_m,
                        public_timestep_s=dt,
                        min_substeps=self.config.min_impact_substeps,
                        max_substeps=self.config.max_impact_substeps,
                        safety_factor=self.config.substep_safety_factor,
                    )
                    if req_sub > max_req_substeps:
                        max_req_substeps = req_sub
                    events.append(
                        SweptProximityEvent(
                            tick=self._tick,
                            projectile_body=proj.body_name,
                            plate_geom=plate.geom_name,
                            toi_fraction=sw.toi_fraction,
                            relative_speed_m_s=rel_speed,
                            hit_point_world_m=sw.hit_point,
                            normal_world=sw.normal,
                            required_substeps=req_sub,
                        )
                    )

        return events, max_req_substeps, max_proj_speed

    def _record_substep_contacts(self, internal_dt: float) -> tuple[bool, float, float]:
        """Accumulate exact world-frame contact impulses and peak force for the substep just taken."""
        any_contact = False
        substep_impulse = 0.0
        substep_peak = 0.0
        if int(self.data.ncon) == 0:
            return False, 0.0, 0.0

        for proj in self.projectiles:
            net_force = np.zeros(3, dtype=np.float64)
            sum_mag = 0.0
            for ci in range(int(self.data.ncon)):
                f_w = _contact_force_world_on_geom(self.model, self.data, ci, proj.geom_id, self._cf_buf)
                if f_w is not None:
                    net_force += f_w
                    sum_mag += float(np.linalg.norm(f_w))
            if sum_mag > 0.0:
                any_contact = True
                self._had_contact[proj.body_name] = True
                self._accum_impulse[proj.body_name] += net_force * internal_dt
                self._accum_impulse_mag[proj.body_name] += sum_mag * internal_dt
                if sum_mag > self._peak_force[proj.body_name]:
                    self._peak_force[proj.body_name] = sum_mag
                substep_impulse += sum_mag * internal_dt
                if sum_mag > substep_peak:
                    substep_peak = sum_mag

        return any_contact, substep_impulse, substep_peak

    def _hash_public_tick(self, substeps_used: int) -> None:
        """Update the H1 deterministic SHA-256 trajectory digest on public tick boundary."""
        self._hasher.update(int(self._tick).to_bytes(8, "little"))
        self._hasher.update(int(substeps_used).to_bytes(4, "little"))
        self._hasher.update(np.asarray(self.data.qpos, dtype="<f8").tobytes())
        self._hasher.update(np.asarray(self.data.qvel, dtype="<f8").tobytes())

    def step_tick(self) -> StabilizedTickResult:
        """Advance the MuJoCo simulation by exactly one `public_timestep_s` with adaptive substepping."""
        dt = self.config.public_timestep_s
        # Synchronize geom poses & spatial velocities to current (qpos, qvel) before swept TOI
        mujoco.mj_kinematics(self.model, self.data)
        mujoco.mj_comPos(self.model, self.data)
        mujoco.mj_comVel(self.model, self.data)
        swept_events, swept_substeps, max_speed = self._predict_swept_hits()
        active_contact = self._has_tracked_contact()

        if swept_events:
            substeps = swept_substeps
            reason: Literal["cruise", "swept_toi", "active_contact", "post_contact_cooldown"] = "swept_toi"
            self._swept_trigger_count += len(swept_events)
        elif active_contact:
            # Maintain fine resolution while contact constraint is unloading
            substeps = compute_adaptive_substeps(
                relative_speed_m_s=max_speed,
                plate_thickness_m=min(pl.min_thickness_m for pl in self.plates),
                sphere_radius_m=min(p.radius_m for p in self.projectiles),
                public_timestep_s=dt,
                min_substeps=self.config.min_impact_substeps,
                max_substeps=self.config.max_impact_substeps,
                safety_factor=self.config.substep_safety_factor,
            )
            reason = "active_contact"
        elif self._cooldown_remaining > 0:
            substeps = self.config.min_impact_substeps
            reason = "post_contact_cooldown"
            self._cooldown_remaining -= 1
        else:
            substeps = 1
            reason = "cruise"

        refined = substeps > 1
        if refined:
            self._refined_ticks += 1
        if substeps > self._max_substeps_used:
            self._max_substeps_used = substeps

        internal_dt = dt / float(substeps)
        self.model.opt.timestep = internal_dt

        contact_substeps = 0
        tick_impulse = 0.0
        tick_peak_force = 0.0

        try:
            for _ in range(substeps):
                mujoco.mj_step(self.model, self.data)
                self._total_internal_steps += 1
                had_c, sub_imp, sub_peak = self._record_substep_contacts(internal_dt)
                if had_c:
                    contact_substeps += 1
                    tick_impulse += sub_imp
                    if sub_peak > tick_peak_force:
                        tick_peak_force = sub_peak
        finally:
            self.model.opt.timestep = dt

        # Synchronize derived kinematics & velocities to the post-tick (qpos, qvel) state
        mujoco.mj_kinematics(self.model, self.data)
        mujoco.mj_comPos(self.model, self.data)
        mujoco.mj_comVel(self.model, self.data)

        if contact_substeps > 0:
            self._cooldown_remaining = self.config.cooldown_ticks_after_contact

        tick_idx = self._tick
        self._hash_public_tick(substeps)
        self._tick += 1

        return StabilizedTickResult(
            tick=tick_idx,
            sim_time_s=float(self.data.time),
            public_timestep_s=dt,
            substeps_used=substeps,
            internal_timestep_s=internal_dt,
            refined=refined,
            refinement_reason=reason,
            swept_hits=tuple(swept_events),
            contact_substeps=contact_substeps,
            tick_impulse_n_s=tick_impulse,
            tick_peak_force_n=tick_peak_force,
            max_projectile_speed_m_s=max_speed,
        )

    def trajectory_evidence(self) -> TrajectoryEvidence:
        """Return the H1 `PlatformTag`-bound SHA-256 trajectory digest for deterministic replay checks."""
        return TrajectoryEvidence(hash=f"sha256:{self._hasher.hexdigest()}", platform=self._platform_tag)

    def audit_projectile(self, body_name: str) -> ImpulseMomentumAudit:
        """Compute exact impulse-momentum residual and kinetic-energy passivity for a tracked projectile."""
        proj = next((p for p in self.projectiles if p.body_name == body_name), None)
        if proj is None:
            raise ImpactStabilizerError(f"projectile body {body_name!r} is not tracked by this stabilizer")

        mujoco.mj_kinematics(self.model, self.data)
        mujoco.mj_comPos(self.model, self.data)
        mujoco.mj_comVel(self.model, self.data)
        v_final = _body_world_com_velocity(self.model, self.data, proj.body_id)
        p0 = self._initial_p[body_name]
        pf = proj.mass_kg * v_final
        dp = pf - p0
        j_vec = self._accum_impulse[body_name]
        residual_vec = j_vec - dp
        residual_abs = float(np.linalg.norm(residual_vec))
        p0_mag = float(np.linalg.norm(p0))
        residual_rel = residual_abs / p0_mag if p0_mag > _MOMENTUM_EPS else residual_abs

        ke0 = self._initial_ke[body_name]
        kef = _body_kinetic_energy(self.model, self.data, proj.body_id)
        ke_ratio = kef / ke0 if ke0 > _KE_EPS else (0.0 if kef <= _KE_EPS else float("inf"))

        two_body_p_rel: float | None = None
        two_body_passive: bool | None = None
        if self._dynamic_plate_bids and float(np.linalg.norm(self.model.opt.gravity)) == 0.0:
            sys_pf = np.zeros(3, dtype=np.float64)
            sys_kef = 0.0
            for pr in self.projectiles:
                v_pr = _body_world_com_velocity(self.model, self.data, pr.body_id)
                sys_pf += pr.mass_kg * v_pr
                sys_kef += _body_kinetic_energy(self.model, self.data, pr.body_id)
            for bid in self._dynamic_plate_bids:
                v_pl = _body_world_com_velocity(self.model, self.data, bid)
                sys_pf += float(self.model.body_mass[bid]) * v_pl
                sys_kef += _body_kinetic_energy(self.model, self.data, bid)
            sys_p0_mag = float(np.linalg.norm(self._initial_system_p))
            sys_dp_mag = float(np.linalg.norm(sys_pf - self._initial_system_p))
            two_body_p_rel = sys_dp_mag / sys_p0_mag if sys_p0_mag > _MOMENTUM_EPS else sys_dp_mag
            two_body_passive = (
                sys_kef <= self._initial_system_ke * (1.0 + 1e-6) + 1e-12
                if self._initial_system_ke > _KE_EPS
                else sys_kef <= 1e-12
            )

        return ImpulseMomentumAudit(
            projectile_body=body_name,
            mass_kg=proj.mass_kg,
            initial_momentum_world_n_s=(float(p0[0]), float(p0[1]), float(p0[2])),
            final_momentum_world_n_s=(float(pf[0]), float(pf[1]), float(pf[2])),
            momentum_change_world_n_s=(float(dp[0]), float(dp[1]), float(dp[2])),
            integrated_contact_impulse_world_n_s=(float(j_vec[0]), float(j_vec[1]), float(j_vec[2])),
            integrated_contact_impulse_mag_n_s=self._accum_impulse_mag[body_name],
            peak_contact_force_n=self._peak_force[body_name],
            impulse_momentum_residual_n_s=residual_abs,
            impulse_momentum_residual_rel=residual_rel,
            initial_kinetic_energy_j=ke0,
            final_kinetic_energy_j=kef,
            kinetic_energy_ratio=ke_ratio,
            energy_passive=ke_ratio <= 1.0 + 1e-6,
            two_body_momentum_residual_rel=two_body_p_rel,
            two_body_energy_passive=two_body_passive,
        )

    def projectile_had_contact(self, body_name: str) -> bool:
        return self._had_contact.get(body_name, False)


# ---------------------------------------------------------------------------
# MJCF scene builder & verification runners (zero hardcoded gravity literals)
# ---------------------------------------------------------------------------


def _stabilized_plate_xml(
    *,
    mass_kg: float,
    sphere_radius_m: float,
    plate_thickness_m: float,
    x0_m: float,
    public_dt_s: float,
    solref: str,
    free_plate: bool = False,
    plate_mass_kg: float = DEFAULT_PLATE_MASS_KG,
    plate_half_yz_m: float = DEFAULT_PLATE_HALF_EXTENT_YZ_M,
    plate_yaw_rad: float = 0.0,
    gravity_z_m_s2: float = 0.0,
) -> str:
    half_t = plate_thickness_m / 2.0
    qw = math.cos(0.5 * plate_yaw_rad)
    qz = math.sin(0.5 * plate_yaw_rad)
    quat_str = f"{qw:.12g} 0 0 {qz:.12g}"
    if free_plate:
        plate_xml = (
            f'    <body name="plate_body" pos="0 0 0" quat="{quat_str}">\n'
            f'      <freejoint name="plate_j"/>\n'
            f'      <geom name="plate" type="box" size="{half_t:.12g} {plate_half_yz_m:.12g} {plate_half_yz_m:.12g}" '
            f'mass="{plate_mass_kg:.12g}" friction="0.5 0.005 0.0001"/>\n'
            f"    </body>"
        )
    else:
        plate_xml = (
            f'    <geom name="plate" type="box" pos="0 0 0" quat="{quat_str}" '
            f'size="{half_t:.12g} {plate_half_yz_m:.12g} {plate_half_yz_m:.12g}" '
            f'friction="0.5 0.005 0.0001"/>'
        )
    return f"""<mujoco model="cb05a_stabilized_impact">
  <option timestep="{public_dt_s:.12g}" gravity="0 0 {gravity_z_m_s2:.12g}" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{solref}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
{plate_xml}
    <body name="sphere_body" pos="{x0_m:.12g} 0 0">
      <freejoint name="sphere_j"/>
      <geom name="sphere" type="sphere" size="{sphere_radius_m:.12g}" mass="{mass_kg:.12g}" friction="0.5 0.005 0.0001"/>
    </body>
  </worldbody>
</mujoco>
"""


def _phase_offsets(phase_count: int, seed: int) -> tuple[float, ...]:
    if phase_count < 1:
        raise ImpactStabilizerError(f"phase_count must be >= 1, got {phase_count}")
    if phase_count == 1:
        return (0.0,)
    rng = np.random.default_rng(seed)
    offsets = [0.0]
    for idx in range(1, phase_count):
        low = idx / phase_count
        high = (idx + 1) / phase_count
        val = float(rng.uniform(low, high))
        offsets.append(min(val, math.nextafter(1.0, 0.0)))
    return tuple(offsets)


def run_stabilized_impact(
    *,
    mass_kg: float = 1.0,
    speed_m_s: float = 200.0,
    plate_thickness_m: float = 0.010,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    oblique_angle_deg: float = 0.0,
    phase_fraction: float = 0.0,
    free_plate: bool = False,
    plate_mass_kg: float = DEFAULT_PLATE_MASS_KG,
    planet_id: str | None = None,
    clearance_m: float | None = None,
    config: ImpactStabilizerConfig | None = None,
) -> StabilizedImpactRun:
    """Run one real MuJoCo 4.0 stabilized sphere-vs-plate impact and return full audit & H1 evidence."""
    cfg = config or ImpactStabilizerConfig()
    if cfg.strict_speed_cap and speed_m_s > cfg.max_speed_m_s + 1e-6:
        raise SpeedCapViolationError(
            body_name="sphere_body",
            speed_m_s=speed_m_s,
            max_speed_m_s=cfg.max_speed_m_s,
        )
    if not (0.0 <= oblique_angle_deg < 90.0):
        raise ImpactStabilizerError(f"oblique_angle_deg must be in [0, 90), got {oblique_angle_deg}")

    gravity_z = -load_body(planet_id).gravity.value if planet_id is not None else 0.0

    half_t = plate_thickness_m / 2.0
    ang_rad = math.radians(oblique_angle_deg)
    vx0 = speed_m_s * math.cos(ang_rad)
    vy0 = speed_m_s * math.sin(ang_rad)
    step_disp = vx0 * cfg.public_timestep_s
    # Keep approach distance modest enough that cruise ticks are exercised before impact
    base_clearance = clearance_m if clearance_m is not None else max(0.08, step_disp * 2.5)
    actual_clearance = base_clearance + phase_fraction * step_disp
    x0 = -(half_t + sphere_radius_m + actual_clearance)

    # Enlarge plate face laterally if oblique or under gravity so projectile hits the plate face cleanly
    half_yz = max(DEFAULT_PLATE_HALF_EXTENT_YZ_M, abs(vy0 * (actual_clearance / vx0 + 0.03)) + 0.5)

    xml = _stabilized_plate_xml(
        mass_kg=mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        public_dt_s=cfg.public_timestep_s,
        solref=cfg.contact_regime.solref,
        free_plate=free_plate,
        plate_mass_kg=plate_mass_kg,
        plate_half_yz_m=half_yz,
        gravity_z_m_s2=gravity_z,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    s_qpos = int(model.jnt_qposadr[model.joint("sphere_j").id])
    s_qvel = int(model.jnt_dofadr[model.joint("sphere_j").id])
    data.qvel[s_qvel] = vx0
    data.qvel[s_qvel + 1] = vy0
    mujoco.mj_forward(model, data)

    stabilizer = ImpactStabilizer(
        model,
        data,
        projectile_bodies=("sphere_body",),
        plate_geoms=("plate",),
        config=cfg,
    )

    t_hit = actual_clearance / vx0
    t_clear = (plate_thickness_m + 2.0 * sphere_radius_m) / vx0
    follow_through_s = max(0.025, 2.5 * cfg.contact_regime.timeconst_s, t_clear * 2.0, 6.0 * cfg.public_timestep_s)
    n_ticks = max(2, int(math.ceil((t_hit + follow_through_s) / cfg.public_timestep_s)))

    t_start = time.perf_counter()
    for _ in range(n_ticks):
        stabilizer.step_tick()
    wall_s = time.perf_counter() - t_start

    final_x = float(data.qpos[s_qpos])
    final_vx = float(data.qvel[s_qvel])
    if free_plate:
        p_qpos = int(model.jnt_qposadr[model.joint("plate_j").id])
        p_qvel = int(model.jnt_dofadr[model.joint("plate_j").id])
        plate_x = float(data.qpos[p_qpos])
        plate_vx = float(data.qvel[p_qvel])
    else:
        plate_x = 0.0
        plate_vx = 0.0

    had_contact = stabilizer.projectile_had_contact("sphere_body")
    tunneled = final_x > (plate_x + half_t + sphere_radius_m)
    if not tunneled:
        cause = TunnelingCause.STOPPED
    elif not had_contact:
        cause = TunnelingCause.GEOMETRIC_MISS
    else:
        cause = TunnelingCause.SOFT_CONTACT_PASSTHROUGH

    audit = stabilizer.audit_projectile("sphere_body")
    evidence = stabilizer.trajectory_evidence()

    return StabilizedImpactRun(
        mass_kg=mass_kg,
        speed_m_s=speed_m_s,
        plate_thickness_m=plate_thickness_m,
        sphere_radius_m=sphere_radius_m,
        oblique_angle_deg=oblique_angle_deg,
        phase_fraction=phase_fraction,
        free_plate=free_plate,
        planet_id=planet_id,
        public_timestep_s=cfg.public_timestep_s,
        total_ticks=stabilizer.ticks_completed,
        refined_ticks=stabilizer.refined_ticks,
        total_internal_steps=stabilizer.total_internal_steps,
        max_substeps_used=stabilizer.max_substeps_used,
        swept_trigger_count=stabilizer.swept_trigger_count,
        tunneled=tunneled,
        had_contact=had_contact,
        cause=cause,
        final_x_m=final_x,
        final_vx_m_s=final_vx,
        plate_final_vx_m_s=plate_vx,
        wall_time_s=wall_s,
        audit=audit,
        evidence=evidence,
    )


def measure_stabilization_overhead(
    *,
    mass_kg: float = 1.0,
    speed_m_s: float = 200.0,
    plate_thickness_m: float = 0.010,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    flight_distance_m: float = 10.0,
    repeat_runs: int = 5,
    config: ImpactStabilizerConfig | None = None,
) -> RuntimeOverheadSummary:
    """Measure wall-time and step-count overhead: unstabilized baseline vs adaptive vs global fixed substep.

    Simulates a representative S2 combat flight (`flight_distance_m` cruise + impact follow-through)
    so cruise ticks vs impact-tick adaptive substepping are measured honestly.
    """
    if repeat_runs < 1:
        raise ImpactStabilizerError(f"repeat_runs must be >= 1, got {repeat_runs}")
    cfg = config or ImpactStabilizerConfig()
    dt = cfg.public_timestep_s
    half_t = plate_thickness_m / 2.0
    x0 = -(half_t + sphere_radius_m + flight_distance_m)
    t_flight = flight_distance_m / speed_m_s
    follow_s = 0.03
    n_ticks = max(10, int(math.ceil((t_flight + follow_s) / dt)))

    global_sub = compute_adaptive_substeps(
        relative_speed_m_s=speed_m_s,
        plate_thickness_m=plate_thickness_m,
        sphere_radius_m=sphere_radius_m,
        public_timestep_s=dt,
        min_substeps=cfg.min_impact_substeps,
        max_substeps=cfg.max_impact_substeps,
        safety_factor=cfg.substep_safety_factor,
    )

    xml_base = _stabilized_plate_xml(
        mass_kg=mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        public_dt_s=dt,
        solref=ContactRegime.KINETRA_DEFAULT.solref,
    )
    xml_stiff = _stabilized_plate_xml(
        mass_kg=mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        public_dt_s=dt,
        solref=cfg.contact_regime.solref,
    )
    xml_global = _stabilized_plate_xml(
        mass_kg=mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        public_dt_s=dt / float(global_sub),
        solref=cfg.contact_regime.solref,
    )

    # 1) Unstabilized baseline (1 step/tick, Kinetra default solref)
    m_base = mujoco.MjModel.from_xml_string(xml_base)
    tag = platform_tag(m_base, substeps_per_tick=1)
    s_qpos_b = int(m_base.jnt_qposadr[m_base.joint("sphere_j").id])
    s_qvel_b = int(m_base.jnt_dofadr[m_base.joint("sphere_j").id])
    base_tun = False
    base_wall_total = 0.0
    for _ in range(repeat_runs):
        d = mujoco.MjData(m_base)
        d.qvel[s_qvel_b] = speed_m_s
        mujoco.mj_forward(m_base, d)
        t_step0 = time.perf_counter()
        for _ in range(n_ticks):
            mujoco.mj_step(m_base, d)
        base_wall_total += time.perf_counter() - t_step0
        base_tun = float(d.qpos[s_qpos_b]) > half_t + sphere_radius_m
    base_wall = base_wall_total / repeat_runs

    # 2) Adaptive stabilizer (CB-05a: swept TOI + local substeps + stiff solref)
    m_adapt = mujoco.MjModel.from_xml_string(xml_stiff)
    s_qpos_a = int(m_adapt.jnt_qposadr[m_adapt.joint("sphere_j").id])
    s_qvel_a = int(m_adapt.jnt_dofadr[m_adapt.joint("sphere_j").id])
    adapt_tun = False
    adapt_steps = 0
    adapt_refined = 0
    adapt_wall_total = 0.0
    for _ in range(repeat_runs):
        d = mujoco.MjData(m_adapt)
        d.qvel[s_qvel_a] = speed_m_s
        mujoco.mj_forward(m_adapt, d)
        stab = ImpactStabilizer(
            m_adapt,
            d,
            projectile_bodies=("sphere_body",),
            plate_geoms=("plate",),
            config=cfg,
        )
        t_step0 = time.perf_counter()
        for _ in range(n_ticks):
            stab.step_tick()
        adapt_wall_total += time.perf_counter() - t_step0
        adapt_tun = float(d.qpos[s_qpos_a]) > half_t + sphere_radius_m
        adapt_steps = stab.total_internal_steps
        adapt_refined = stab.refined_ticks
    adapt_wall = adapt_wall_total / repeat_runs

    # 3) Global fixed substepping (stiff solref + global_sub every tick)
    m_glob = mujoco.MjModel.from_xml_string(xml_global)
    s_qpos_g = int(m_glob.jnt_qposadr[m_glob.joint("sphere_j").id])
    s_qvel_g = int(m_glob.jnt_dofadr[m_glob.joint("sphere_j").id])
    glob_steps = n_ticks * global_sub
    glob_tun = False
    glob_wall_total = 0.0
    for _ in range(repeat_runs):
        d = mujoco.MjData(m_glob)
        d.qvel[s_qvel_g] = speed_m_s
        mujoco.mj_forward(m_glob, d)
        t_step0 = time.perf_counter()
        for _ in range(glob_steps):
            mujoco.mj_step(m_glob, d)
        glob_wall_total += time.perf_counter() - t_step0
        glob_tun = float(d.qpos[s_qpos_g]) > half_t + sphere_radius_m
    glob_wall = glob_wall_total / repeat_runs

    return RuntimeOverheadSummary(
        scenario_description=(
            f"{mass_kg:g} kg sphere (r={sphere_radius_m * 1e3:g} mm) at {speed_m_s:g} m/s "
            f"across {flight_distance_m:g} m flight onto {plate_thickness_m * 1e3:g} mm plate "
            f"({n_ticks} public ticks at dt={dt:g} s)"
        ),
        speed_m_s=speed_m_s,
        plate_thickness_m=plate_thickness_m,
        public_timestep_s=dt,
        total_ticks=n_ticks,
        repeat_runs=repeat_runs,
        baseline_wall_time_s=base_wall,
        baseline_internal_steps=n_ticks,
        baseline_tunneled=base_tun,
        adaptive_wall_time_s=adapt_wall,
        adaptive_internal_steps=adapt_steps,
        adaptive_refined_ticks=adapt_refined,
        adaptive_tunneled=adapt_tun,
        global_substep_wall_time_s=glob_wall,
        global_substep_internal_steps=glob_steps,
        global_substep_factor=global_sub,
        global_substep_tunneled=glob_tun,
        adaptive_vs_baseline_wall_ratio=adapt_wall / base_wall if base_wall > 0.0 else 0.0,
        adaptive_vs_baseline_step_ratio=adapt_steps / float(n_ticks),
        adaptive_vs_global_wall_ratio=adapt_wall / glob_wall if glob_wall > 0.0 else 0.0,
        adaptive_vs_global_step_ratio=adapt_steps / float(glob_steps),
        platform=tag,
    )


def run_stabilized_verification_grid(
    *,
    masses_kg: Sequence[float] = DEFAULT_STABILIZED_MASS_GRID_KG,
    speeds_m_s: Sequence[float] = DEFAULT_STABILIZED_SPEED_GRID_M_S,
    thicknesses_m: Sequence[float] = DEFAULT_STABILIZED_THICKNESS_GRID_M,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    phase_count: int = 3,
    repeat_count: int = 2,
    seed: int = 0,
    config: ImpactStabilizerConfig | None = None,
) -> StabilizedGridReport:
    """Run the full CB-05a DoD verification grid: zero tunneling + H1 repeat hash equality + overhead."""
    if repeat_count < 2:
        raise ImpactStabilizerError(f"repeat_count must be >= 2 for determinism check, got {repeat_count}")
    cfg = config or ImpactStabilizerConfig()
    phases = _phase_offsets(phase_count, seed)

    t0 = time.perf_counter()
    cells: list[StabilizedGridCell] = []
    total_trials = 0
    total_tunneled = 0

    for plate_thickness_m in thicknesses_m:
        for speed_m_s in speeds_m_s:
            for mass_kg in masses_kg:
                runs: list[StabilizedImpactRun] = []
                for pf in phases:
                    runs.append(
                        run_stabilized_impact(
                            mass_kg=mass_kg,
                            speed_m_s=speed_m_s,
                            plate_thickness_m=plate_thickness_m,
                            sphere_radius_m=sphere_radius_m,
                            phase_fraction=pf,
                            config=cfg,
                        )
                    )

                # Repeat phase 0 `(repeat_count - 1)` additional times to verify H1 bit-for-bit determinism
                first_run = runs[0]
                repeat_comparisons: list[TrajectoryComparison] = []
                for _ in range(repeat_count - 1):
                    rep = run_stabilized_impact(
                        mass_kg=mass_kg,
                        speed_m_s=speed_m_s,
                        plate_thickness_m=plate_thickness_m,
                        sphere_radius_m=sphere_radius_m,
                        phase_fraction=phases[0],
                        config=cfg,
                    )
                    repeat_comparisons.append(compare_trajectories(first_run.evidence, rep.evidence))

                all_match = all(c is TrajectoryComparison.MATCH for c in repeat_comparisons)
                summary_cmp = TrajectoryComparison.MATCH if all_match else repeat_comparisons[0]

                tun_cnt = sum(1 for r in runs if r.tunneled)
                con_cnt = sum(1 for r in runs if r.had_contact)
                sw_cnt = sum(1 for r in runs if r.swept_trigger_count > 0)
                total_trials += len(runs)
                total_tunneled += tun_cnt

                cells.append(
                    StabilizedGridCell(
                        mass_kg=mass_kg,
                        speed_m_s=speed_m_s,
                        plate_thickness_m=plate_thickness_m,
                        sphere_radius_m=sphere_radius_m,
                        phase_count=len(runs),
                        tunneled_count=tun_cnt,
                        tunneling_rate=tun_cnt / len(runs),
                        contact_detected_count=con_cnt,
                        swept_triggered_count=sw_cnt,
                        max_substeps_used=max(r.max_substeps_used for r in runs),
                        mean_refined_tick_fraction=float(
                            np.mean([r.refined_ticks / r.total_ticks for r in runs])
                        ),
                        max_impulse_momentum_residual_rel=max(
                            r.audit.impulse_momentum_residual_rel for r in runs
                        ),
                        max_kinetic_energy_ratio=max(r.audit.kinetic_energy_ratio for r in runs),
                        all_energy_passive=all(r.audit.energy_passive for r in runs),
                        repeat_count=repeat_count,
                        all_hashes_match=all_match,
                        comparison=summary_cmp,
                        evidence=first_run.evidence,
                        runs=tuple(runs),
                    )
                )

    overhead = measure_stabilization_overhead(
        mass_kg=1.0,
        speed_m_s=min(200.0, cfg.max_speed_m_s),
        plate_thickness_m=min(thicknesses_m),
        sphere_radius_m=sphere_radius_m,
        config=cfg,
    )
    wall_s = time.perf_counter() - t0

    return StabilizedGridReport(
        seed=seed,
        sphere_radius_m=sphere_radius_m,
        config=cfg,
        cells=tuple(cells),
        total_trials=total_trials,
        total_tunneled=total_tunneled,
        all_cells_zero_tunneling=total_tunneled == 0,
        all_cells_deterministic=all(c.all_hashes_match for c in cells),
        max_impulse_momentum_residual_rel=max(c.max_impulse_momentum_residual_rel for c in cells),
        all_energy_passive=all(c.all_energy_passive for c in cells),
        overhead=overhead,
        reference_platform=cells[0].evidence.platform,
        wall_time_s=wall_s,
    )
