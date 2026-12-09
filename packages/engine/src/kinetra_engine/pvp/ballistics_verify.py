"""[CB-04c] Game-level abstract projectile trajectory verification (`kinetra_engine.pvp.ballistics_verify`).

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
- Strictly game-level abstract rigid-body sphere trajectory verification ONLY:
  vacuum parabola under uniform planetary gravity (`Moon`, and drag-off baseline on `Earth`/`Mars`)
  and W-03b lumped quadratic aerodynamic drag (`F = -0.5 * rho * C_d * A * |v| * v`) using
  `kinetra_engine.compiler.drag.DragRuntime` and planetary constants loaded exclusively from
  `data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body` / `planet_physics`.
- NO real-world weapon ballistics, NO explosives/propellants/combustion chemistry, NO warheads or
  fuzes, NO terminal ballistics (penetration depth, spalling, fragmentation), NO real-weapon
  guidance/tracking/fire-control, and NO CAD/BOM/hardware export.
- Every verification report attaches:
  1. `GAME_PHYSICS_SAFETY_LABEL` (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`),
  2. `BALLISTICS_DRAG_ASSUMPTION_LABEL` (`"근사: 집중 항력. 회전, 양력, 바람 없음"`),
  3. W-03b `DRAG_LABEL` (`"근사: 집중 항력"`, when `rho > 0`) and W-06 `UNIFORM_GRAVITY_LABEL`
     (`"근사: 균일 중력(행성별 g 하나)"`),
  4. Full H1 8-component `PlatformTag` (`kinetra_engine.run.platform_tag.platform_tag`) and
     SHA-256 `TrajectoryEvidence` hashes for deterministic replay verification.
- Zero hardcoded planetary gravity literals or liquid density literals anywhere in this module.
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Sequence
from enum import StrEnum
from typing import Annotated, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    MAX_TIMESTEP_S,
    Assumption,
    Badge,
    Confidence,
    PlatformTag,
    Quantity,
    Source,
    TrajectoryEvidence,
    Unit,
    load_body,
)
from kinetra_core.export_policy import ExportPolicy
from kinetra_engine.compiler.bodytree import BodyGeom
from kinetra_engine.compiler.drag import (
    DRAG_LABEL,
    SPHERE_CD,
    BodyDrag,
    Drag,
    DragRuntime,
    drag_force,
    geom_drag_area,
    planet_medium,
)
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.compiler.planet import PlanetPhysics, planet_physics
from kinetra_engine.pvp.launcher import (
    DEFAULT_TUNNELING_LIMIT,
    LAUNCHER_ASSUMPTION_LABEL,
    EnergyAllocationMode,
    LaunchEvent,
    LauncherError,
    LauncherSpec,
    ProjectileShapeKind,
    ProjectileSpec,
    TunnelingSpeedLimit,
    apply_launch_impulse,
    compute_launch_kinematics,
    default_launcher_spec,
    default_projectile_spec,
    validate_launcher_projectile_pair,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.run.platform_tag import platform_tag

# ---------------------------------------------------------------------------
# Canonical CB-04c labels, out-of-model disclosures, and verification defaults
# ---------------------------------------------------------------------------

BALLISTICS_DRAG_ASSUMPTION_LABEL: str = "근사: 집중 항력. 회전, 양력, 바람 없음"
"""Mandatory CB-04c DoD assumption-table label for lumped-drag projectile trajectories."""

BALLISTICS_OUT_OF_MODEL_ITEMS: tuple[str, ...] = (
    "회전(마그누스 효과) 없음",
    "양력 없음",
    "바람 및 고도별 대기 밀도 변화 없음",
    GRAVITY_OUT_OF_MODEL_ITEM,
    "종말탄도(관통 깊이, 파편, 폭발) 없음 — 게임 물리 범위",
)
"""Explicit V1 out-of-model disclosures for CB-04c ballistics verification."""

DEFAULT_VERIFICATION_TIMESTEP_S: float = MAX_TIMESTEP_S
"""Default public simulation timestep [s] (0.002 s, Kinetra standard `MAX_TIMESTEP_S`, badge: 기본값)."""

DEFAULT_VERIFICATION_SUBSTEPS: int = 1
"""Default MuJoCo substeps per public tick for free-flight trajectory integration (badge: 기본값)."""

DEFAULT_RK4_DT_S: float = 0.0005
"""Reference RK4 integration step [s] for quadratic-drag trajectory verification (badge: 기본값)."""

DEFAULT_ELEVATION_DEG: float = 45.0
"""Default launch elevation angle [deg] for three-planet comparison (badge: 기본값)."""

DEFAULT_LAUNCH_HEIGHT_M: float = 0.0
"""Default initial projectile COM height [m] above landing plane `z = 0` (badge: 기본값)."""

DEFAULT_MAX_FLIGHT_TIME_S: float = 120.0
"""Safety cap on simulated flight duration [s] to prevent unbounded runs (badge: 기본값)."""

DEFAULT_VACUUM_RANGE_REL_TOL: float = 0.005
"""Default relative tolerance (0.5%) comparing MuJoCo vacuum trajectory against closed-form parabola."""

DEFAULT_DRAG_RANGE_REL_TOL: float = 0.005
"""Default relative tolerance (0.5%) comparing MuJoCo W-03b drag trajectory against RK4 reference."""

DEFAULT_MOON_VACUUM_REL_TOL: float = 0.005
"""Default relative tolerance (0.5%) comparing Moon DragRuntime trajectory against closed-form parabola."""

_MIN_LAUNCH_ANGLE_DEG: float = 1.0
_MAX_LAUNCH_ANGLE_DEG: float = 89.0
_DEFAULT_TRAJECTORY_SAMPLE_STRIDE: int = 10

_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Exceptions & Enums
# ---------------------------------------------------------------------------


class BallisticsVerificationError(ValueError):
    """Raised when ballistics verification inputs or simulation bounds are invalid."""


class BallisticsRegime(StrEnum):
    """Flight physics regime of a trajectory run."""

    VACUUM = "vacuum"
    LUMPED_DRAG = "lumped_drag"


# ---------------------------------------------------------------------------
# Analytic vacuum parabola & RK4 quadratic-drag reference models
# ---------------------------------------------------------------------------


class TrajectoryPoint(_Strict):
    """Single sampled 2D-plane (x, z) state of a projectile trajectory."""

    t_s: _NonNegative
    x_m: _Finite
    z_m: _Finite
    vx_m_s: _Finite
    vz_m_s: _Finite


class ReferenceTrajectorySummary(_Strict):
    """Reference trajectory metrics from closed-form vacuum parabola or RK4 numerical integration."""

    regime: BallisticsRegime
    method: Literal["closed_form_vacuum_parabola", "rk4_quadratic_drag"]
    planet: str
    gravity_m_s2: _Positive
    atmosphere_density_kg_m3: _NonNegative
    drag_area_m2: _NonNegative
    projectile_mass_kg: _Positive
    launch_speed_m_s: _Positive
    elevation_deg: _Finite
    launch_height_m: _NonNegative
    ground_z_m: _Finite
    flight_time_s: _Positive
    horizontal_range_m: _NonNegative
    apex_time_s: _NonNegative
    apex_height_m: _Finite
    impact_vx_m_s: _Finite
    impact_vz_m_s: _Finite
    impact_speed_m_s: _Positive
    rk4_dt_s: _Positive | None = None


def solve_vacuum_parabola(
    *,
    planet: str,
    launch_speed_m_s: float,
    elevation_deg: float,
    projectile_mass_kg: float,
    drag_area_m2: float = 0.0,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    ground_z_m: float = 0.0,
) -> ReferenceTrajectorySummary:
    """Compute exact closed-form vacuum parabolic trajectory metrics on `planet`.

    Gravity is read strictly from `data/bodies/{planet}.json` via `planet_physics(planet)`.
    """
    _validate_launch_kinematics_inputs(
        launch_speed_m_s=launch_speed_m_s,
        elevation_deg=elevation_deg,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
    )
    if not math.isfinite(projectile_mass_kg) or projectile_mass_kg <= 0.0:
        raise BallisticsVerificationError(f"projectile_mass_kg must be positive and finite, got {projectile_mass_kg}")

    phys = planet_physics(planet)
    g = float(phys.gravity.value)
    theta = math.radians(elevation_deg)
    vx0 = launch_speed_m_s * math.cos(theta)
    vz0 = launch_speed_m_s * math.sin(theta)
    dz0 = launch_height_m - ground_z_m

    disc = vz0 * vz0 + 2.0 * g * dz0
    flight_time = (vz0 + math.sqrt(disc)) / g
    horizontal_range = vx0 * flight_time
    apex_time = max(0.0, vz0 / g)
    apex_height = launch_height_m + (max(0.0, vz0) ** 2) / (2.0 * g)
    impact_vx = vx0
    impact_vz = vz0 - g * flight_time
    impact_speed = math.hypot(impact_vx, impact_vz)

    return ReferenceTrajectorySummary(
        regime=BallisticsRegime.VACUUM,
        method="closed_form_vacuum_parabola",
        planet=phys.planet,
        gravity_m_s2=g,
        atmosphere_density_kg_m3=0.0,
        drag_area_m2=float(drag_area_m2),
        projectile_mass_kg=float(projectile_mass_kg),
        launch_speed_m_s=float(launch_speed_m_s),
        elevation_deg=float(elevation_deg),
        launch_height_m=float(launch_height_m),
        ground_z_m=float(ground_z_m),
        flight_time_s=flight_time,
        horizontal_range_m=horizontal_range,
        apex_time_s=apex_time,
        apex_height_m=apex_height,
        impact_vx_m_s=impact_vx,
        impact_vz_m_s=impact_vz,
        impact_speed_m_s=impact_speed,
        rk4_dt_s=None,
    )


def vacuum_position_at(
    *,
    t_s: float,
    launch_speed_m_s: float,
    elevation_deg: float,
    gravity_m_s2: float,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
) -> tuple[float, float, float, float]:
    """Closed-form vacuum `(x, z, vx, vz)` at time `t_s` [s]."""
    theta = math.radians(elevation_deg)
    vx0 = launch_speed_m_s * math.cos(theta)
    vz0 = launch_speed_m_s * math.sin(theta)
    x = vx0 * t_s
    z = launch_height_m + vz0 * t_s - 0.5 * gravity_m_s2 * t_s * t_s
    vz = vz0 - gravity_m_s2 * t_s
    return (x, z, vx0, vz)


def _drag_ode_rhs(
    vx: float,
    vz: float,
    *,
    g: float,
    k_over_m: float,
) -> tuple[float, float, float, float]:
    """RHS `(dx/dt, dz/dt, dvx/dt, dvz/dt)` for lumped quadratic drag + uniform `-Z` gravity."""
    speed = math.hypot(vx, vz)
    drag_scale = -k_over_m * speed
    return (vx, vz, drag_scale * vx, -g + drag_scale * vz)


def _rk4_step(
    x: float,
    z: float,
    vx: float,
    vz: float,
    dt: float,
    *,
    g: float,
    k_over_m: float,
) -> tuple[float, float, float, float]:
    """Single classical 4th-order Runge-Kutta step for 2D quadratic-drag point-mass flight."""
    k1x, k1z, k1vx, k1vz = _drag_ode_rhs(vx, vz, g=g, k_over_m=k_over_m)
    k2x, k2z, k2vx, k2vz = _drag_ode_rhs(
        vx + 0.5 * dt * k1vx, vz + 0.5 * dt * k1vz, g=g, k_over_m=k_over_m
    )
    k3x, k3z, k3vx, k3vz = _drag_ode_rhs(
        vx + 0.5 * dt * k2vx, vz + 0.5 * dt * k2vz, g=g, k_over_m=k_over_m
    )
    k4x, k4z, k4vx, k4vz = _drag_ode_rhs(
        vx + dt * k3vx, vz + dt * k3vz, g=g, k_over_m=k_over_m
    )
    c = dt / 6.0
    return (
        x + c * (k1x + 2.0 * k2x + 2.0 * k3x + k4x),
        z + c * (k1z + 2.0 * k2z + 2.0 * k3z + k4z),
        vx + c * (k1vx + 2.0 * k2vx + 2.0 * k3vx + k4vx),
        vz + c * (k1vz + 2.0 * k2vz + 2.0 * k3vz + k4vz),
    )


def integrate_quadratic_drag_rk4(
    *,
    planet: str,
    launch_speed_m_s: float,
    elevation_deg: float,
    projectile_mass_kg: float,
    drag_area_m2: float,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    ground_z_m: float = 0.0,
    rk4_dt_s: float = DEFAULT_RK4_DT_S,
    max_flight_time_s: float = DEFAULT_MAX_FLIGHT_TIME_S,
    sample_times_s: Sequence[float] | None = None,
) -> tuple[ReferenceTrajectorySummary, dict[float, tuple[float, float]]]:
    """Integrate the W-03b quadratic-drag trajectory ODE via RK4 until landing at `z == ground_z_m`.

    Uses `planet_physics(planet)` (`data/bodies/{planet}.json`) for gravity `g` and surface
    atmosphere density `rho`, and lumped quadratic drag `F = -0.5 * rho * (C_d * A) * |v| * v`.
    Returns `(summary, sampled_xz_by_time)` where `sampled_xz_by_time` maps each requested
    `sample_times_s` timestamp within the flight to `(x, z)` via linear interpolation across the
    bracketing RK4 step.
    """
    _validate_launch_kinematics_inputs(
        launch_speed_m_s=launch_speed_m_s,
        elevation_deg=elevation_deg,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
    )
    if not math.isfinite(projectile_mass_kg) or projectile_mass_kg <= 0.0:
        raise BallisticsVerificationError(f"projectile_mass_kg must be positive and finite, got {projectile_mass_kg}")
    if not math.isfinite(drag_area_m2) or drag_area_m2 < 0.0:
        raise BallisticsVerificationError(f"drag_area_m2 must be finite and >= 0, got {drag_area_m2}")
    if not math.isfinite(rk4_dt_s) or rk4_dt_s <= 0.0:
        raise BallisticsVerificationError(f"rk4_dt_s must be positive and finite, got {rk4_dt_s}")
    if not math.isfinite(max_flight_time_s) or max_flight_time_s <= 0.0:
        raise BallisticsVerificationError(f"max_flight_time_s must be positive and finite, got {max_flight_time_s}")

    phys = planet_physics(planet)
    g = float(phys.gravity.value)
    rho = float(phys.atmosphere_density.value)
    k_over_m = 0.5 * rho * drag_area_m2 / projectile_mass_kg

    theta = math.radians(elevation_deg)
    x = 0.0
    z = float(launch_height_m)
    vx = launch_speed_m_s * math.cos(theta)
    vz = launch_speed_m_s * math.sin(theta)
    t = 0.0

    apex_height = z
    apex_time = 0.0

    sorted_samples = sorted(float(ts) for ts in sample_times_s) if sample_times_s else []
    sample_idx = 0
    sampled: dict[float, tuple[float, float]] = {}
    while sample_idx < len(sorted_samples) and sorted_samples[sample_idx] <= 0.0:
        sampled[sorted_samples[sample_idx]] = (x, z)
        sample_idx += 1

    max_steps = int(math.ceil(max_flight_time_s / rk4_dt_s))
    landed = False
    flight_time = 0.0
    horizontal_range = 0.0
    impact_vx = vx
    impact_vz = vz

    for _ in range(max_steps):
        nx, nz, nvx, nvz = _rk4_step(x, z, vx, vz, rk4_dt_s, g=g, k_over_m=k_over_m)
        nt = t + rk4_dt_s

        # Refine apex when vertical velocity crosses zero from + to -
        if vz > 0.0 and nvz <= 0.0:
            frac_apex = vz / (vz - nvz) if (vz - nvz) > 0.0 else 0.0
            ax, az, _, _ = _rk4_step(x, z, vx, vz, frac_apex * rk4_dt_s, g=g, k_over_m=k_over_m)
            if az >= apex_height:
                apex_height = az
                apex_time = t + frac_apex * rk4_dt_s
        elif nz > apex_height:
            apex_height = nz
            apex_time = nt

        # Record requested sample timestamps falling inside (t, nt]
        while sample_idx < len(sorted_samples) and sorted_samples[sample_idx] <= nt + 1e-12:
            ts = sorted_samples[sample_idx]
            if ts >= t:
                alpha = (ts - t) / rk4_dt_s
                sampled[ts] = (x + alpha * (nx - x), z + alpha * (nz - z))
            sample_idx += 1

        # Detect downward crossing of ground_z_m after launch
        if nt > 0.0 and nz <= ground_z_m and (t > 0.0 or nvz < 0.0):
            # Bisect RK4 sub-step to refine exact landing root z(t + s) == ground_z_m
            lo, hi = 0.0, rk4_dt_s
            for _ in range(28):
                mid = 0.5 * (lo + hi)
                _, mz, _, _ = _rk4_step(x, z, vx, vz, mid, g=g, k_over_m=k_over_m)
                if mz > ground_z_m:
                    lo = mid
                else:
                    hi = mid
            dt_land = 0.5 * (lo + hi)
            lx, _, lvx, lvz = _rk4_step(x, z, vx, vz, dt_land, g=g, k_over_m=k_over_m)
            flight_time = t + dt_land
            horizontal_range = lx
            impact_vx = lvx
            impact_vz = lvz
            landed = True
            break

        x, z, vx, vz, t = nx, nz, nvx, nvz, nt

    if not landed:
        raise BallisticsVerificationError(
            f"RK4 projectile trajectory on {planet!r} did not land within max_flight_time_s={max_flight_time_s}"
        )

    regime = BallisticsRegime.LUMPED_DRAG if (rho > 0.0 and drag_area_m2 > 0.0) else BallisticsRegime.VACUUM
    summary = ReferenceTrajectorySummary(
        regime=regime,
        method="rk4_quadratic_drag",
        planet=phys.planet,
        gravity_m_s2=g,
        atmosphere_density_kg_m3=rho,
        drag_area_m2=float(drag_area_m2),
        projectile_mass_kg=float(projectile_mass_kg),
        launch_speed_m_s=float(launch_speed_m_s),
        elevation_deg=float(elevation_deg),
        launch_height_m=float(launch_height_m),
        ground_z_m=float(ground_z_m),
        flight_time_s=flight_time,
        horizontal_range_m=horizontal_range,
        apex_time_s=apex_time,
        apex_height_m=apex_height,
        impact_vx_m_s=impact_vx,
        impact_vz_m_s=impact_vz,
        impact_speed_m_s=math.hypot(impact_vx, impact_vz),
        rk4_dt_s=rk4_dt_s,
    )
    return summary, sampled


# ---------------------------------------------------------------------------
# Assumption table & V1/V5 model labels for CB-04c
# ---------------------------------------------------------------------------


class BallisticsAssumptionSummary(_Strict):
    """Structured assumption table and model labels emitted with CB-04c ballistics verification."""

    planet: str
    drag_assumption_label: Literal[BALLISTICS_DRAG_ASSUMPTION_LABEL] = BALLISTICS_DRAG_ASSUMPTION_LABEL
    model_labels: tuple[str, ...]
    out_of_model_items: tuple[str, ...] = BALLISTICS_OUT_OF_MODEL_ITEMS
    assumptions: tuple[Assumption, ...]
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL


def build_ballistics_assumptions(
    *,
    planet: str,
    projectile: ProjectileSpec,
    launcher: LauncherSpec | None = None,
    drag_enabled: bool = True,
) -> BallisticsAssumptionSummary:
    """Build the V1/V5 assumption table and model labels for a projectile trajectory run.

    Always includes:
    - `BALLISTICS_DRAG_ASSUMPTION_LABEL` (`"근사: 집중 항력. 회전, 양력, 바람 없음"`)
    - W-06 `UNIFORM_GRAVITY_LABEL` (`"근사: 균일 중력(행성별 g 하나)"`)
    - W-03b `DRAG_LABEL` (`"근사: 집중 항력"`) whenever `drag_enabled` and `atmosphere_density > 0`
    - `LAUNCHER_ASSUMPTION_LABEL` when a `LauncherSpec` is supplied
    - `GAME_PHYSICS_SAFETY_LABEL` (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`)
    """
    body = load_body(planet)
    rho = float(body.atmosphere_density.value)

    labels: list[str] = [UNIFORM_GRAVITY_LABEL]
    if drag_enabled and rho > 0.0:
        labels.append(DRAG_LABEL)
    labels.append(BALLISTICS_DRAG_ASSUMPTION_LABEL)
    if launcher is not None:
        labels.append(LAUNCHER_ASSUMPTION_LABEL)

    rows: list[Assumption] = [
        Assumption(
            key="projectile_drag_coefficient",
            label=BALLISTICS_DRAG_ASSUMPTION_LABEL,
            value=projectile.drag_coefficient,
            confidence=Confidence.HIGH if projectile.drag_coefficient.badge is Badge.CITE else Confidence.MED,
            editable=False,
        ),
        Assumption(
            key="projectile_drag_area",
            label="투사체 집중 항력 면적 (C_d * A)",
            value=Quantity(
                value=projectile.drag_area_m2,
                unit=Unit.M2,
                badge=projectile.drag_coefficient.badge,
                source=Source(
                    ref=(
                        f"CB-04c lumped drag area C_d*A = {projectile.drag_coefficient.value:.4g} * pi * r^2 "
                        "using W-03b sphere drag area (no spin, no lift, no wind)"
                    ),
                    locator=projectile.drag_coefficient.source.locator,
                    url=projectile.drag_coefficient.source.url,
                    declared_by=projectile.drag_coefficient.source.declared_by,
                ),
            ),
            confidence=Confidence.HIGH if projectile.drag_coefficient.badge is Badge.CITE else Confidence.MED,
            editable=False,
        ),
    ]
    if launcher is not None:
        rows.extend(launcher.assumptions())

    return BallisticsAssumptionSummary(
        planet=body.id,
        model_labels=tuple(labels),
        assumptions=tuple(rows),
    )


# ---------------------------------------------------------------------------
# MuJoCo 4.0 trajectory simulation using W-03b DragRuntime
# ---------------------------------------------------------------------------


class SimulatedBallisticsRun(_Strict):
    """Result of one real MuJoCo 4.0 abstract sphere projectile trajectory run."""

    planet: str
    regime: BallisticsRegime
    drag_enabled: bool
    projectile_id: str
    launcher_id: str | None = None
    gravity_m_s2: _Positive
    atmosphere_density_kg_m3: _NonNegative
    drag_area_m2: _NonNegative
    projectile_mass_kg: _Positive
    projectile_radius_m: _Positive
    launch_speed_m_s: _Positive
    elevation_deg: _Finite
    launch_height_m: _NonNegative
    ground_z_m: _Finite
    timestep_s: _Positive
    substeps_per_tick: Annotated[int, Field(strict=True, ge=1, le=200)]
    steps_taken: Annotated[int, Field(strict=True, ge=1)]
    flight_time_s: _Positive
    horizontal_range_m: _NonNegative
    apex_time_s: _NonNegative
    apex_height_m: _Finite
    impact_vx_m_s: _Finite
    impact_vz_m_s: _Finite
    impact_speed_m_s: _Positive
    max_lateral_drift_m: _NonNegative
    mujoco_medium_density: _NonNegative
    mujoco_medium_viscosity: _NonNegative
    launch_event: LaunchEvent | None = None
    samples: tuple[TrajectoryPoint, ...]
    trajectory: TrajectoryEvidence
    platform: PlatformTag
    assumptions: BallisticsAssumptionSummary
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL

    @model_validator(mode="after")
    def _validate_invariants(self) -> SimulatedBallisticsRun:
        if self.mujoco_medium_density != 0.0 or self.mujoco_medium_viscosity != 0.0:
            raise ValueError(
                "MuJoCo global medium (opt.density, opt.viscosity) must remain 0.0; "
                "CB-04c uses W-03b DragRuntime exclusively"
            )
        if self.trajectory.platform != self.platform:
            raise ValueError("trajectory.platform must equal run.platform (H1)")
        return self


def _validate_launch_kinematics_inputs(
    *,
    launch_speed_m_s: float,
    elevation_deg: float,
    launch_height_m: float,
    ground_z_m: float,
) -> None:
    if not math.isfinite(launch_speed_m_s) or launch_speed_m_s <= 0.0:
        raise BallisticsVerificationError(f"launch_speed_m_s must be positive and finite, got {launch_speed_m_s}")
    if not math.isfinite(elevation_deg) or not (_MIN_LAUNCH_ANGLE_DEG <= elevation_deg <= _MAX_LAUNCH_ANGLE_DEG):
        raise BallisticsVerificationError(
            f"elevation_deg must be in [{_MIN_LAUNCH_ANGLE_DEG}, {_MAX_LAUNCH_ANGLE_DEG}], got {elevation_deg}"
        )
    if not math.isfinite(launch_height_m) or not math.isfinite(ground_z_m):
        raise BallisticsVerificationError("launch_height_m and ground_z_m must be finite")
    if launch_height_m < ground_z_m:
        raise BallisticsVerificationError(
            f"launch_height_m ({launch_height_m}) must be >= ground_z_m ({ground_z_m})"
        )


def _validate_sphere_projectile(projectile: ProjectileSpec) -> float:
    """Validate that `projectile` is a `game_only` sphere and return its W-03b drag area `C_d * A`."""
    if projectile.export_policy is not ExportPolicy.GAME_ONLY:
        raise BallisticsVerificationError("projectile must carry export_policy='game_only'")
    if projectile.shape_kind is not ProjectileShapeKind.SPHERE:
        raise BallisticsVerificationError(
            f"CB-04c ballistics verification requires an abstract sphere projectile, got {projectile.shape_kind.value!r}"
        )
    # Cross-check W-03b geom_drag_area when using the cited sphere C_d
    w03b_geom = BodyGeom(
        name="projectile_geom",
        instance=projectile.id,
        proxy_geom=projectile.id,
        type="sphere",
        size=(projectile.radius_m,),
        pos=(0.0, 0.0, 0.0),
        quat=(1.0, 0.0, 0.0, 0.0),
    )
    w03b_area = geom_drag_area(w03b_geom)
    if math.isclose(projectile.drag_coefficient.value, SPHERE_CD.value, rel_tol=1e-12, abs_tol=1e-15):
        return w03b_area
    return projectile.drag_area_m2


def build_ballistics_mjcf(
    *,
    planet: str,
    projectile: ProjectileSpec,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    timestep_s: float = DEFAULT_VERIFICATION_TIMESTEP_S,
    substeps_per_tick: int = DEFAULT_VERIFICATION_SUBSTEPS,
    include_fixed_launcher: bool = False,
) -> tuple[str, PlanetPhysics]:
    """Build a MuJoCo 4.0 MJCF XML for free-flight abstract sphere verification on `planet`.

    - Gravity is read exclusively from `data/bodies/{planet}.json` via `planet_physics(planet)`.
    - MuJoCo's global medium is explicitly disabled (`density="0" viscosity="0"`), matching W-03a/W-03b.
    - Contact is disabled via `contype="0" conaffinity="0"` on the sphere so landing at `z == ground_z_m`
      is measured cleanly by COM plane crossing without ground-contact bounce distortion.
    """
    _validate_sphere_projectile(projectile)
    if not math.isfinite(timestep_s) or timestep_s <= 0.0:
        raise BallisticsVerificationError(f"timestep_s must be positive and finite, got {timestep_s}")
    if not isinstance(substeps_per_tick, int) or substeps_per_tick < 1 or substeps_per_tick > 200:
        raise BallisticsVerificationError(f"substeps_per_tick must be int in [1, 200], got {substeps_per_tick}")

    phys = planet_physics(planet)
    gx, gy, gz = phys.gravity_vector
    internal_dt = timestep_s / float(substeps_per_tick)
    r = projectile.radius_m
    m = projectile.mass.value

    launcher_xml = ""
    if include_fixed_launcher:
        # Static world-grounded launcher mount positioned cleanly behind the launch origin
        launcher_xml = (
            f'    <body name="launcher_body" pos="0 0 {launch_height_m:.12g}">\n'
            f'      <geom name="launcher_geom" type="sphere" size="0.01" mass="1.0" contype="0" conaffinity="0"/>\n'
            f"    </body>\n"
        )

    xml = (
        f'<mujoco model="cb04c_ballistics_{phys.planet}">\n'
        f'  <option timestep="{internal_dt:.12g}" gravity="{gx:.12g} {gy:.12g} {gz:.12g}" '
        f'density="0" viscosity="0" integrator="Euler" cone="elliptic"/>\n'
        f"  <worldbody>\n"
        f"{launcher_xml}"
        f'    <body name="projectile_body" pos="0 0 {launch_height_m:.12g}">\n'
        f'      <freejoint name="projectile_free"/>\n'
        f'      <geom name="projectile_geom" type="sphere" size="{r:.12g}" mass="{m:.12g}" '
        f'contype="0" conaffinity="0"/>\n'
        f"    </body>\n"
        f"  </worldbody>\n"
        f"</mujoco>\n"
    )
    return xml, phys


def run_ballistics_simulation(
    *,
    planet: str,
    projectile: ProjectileSpec | None = None,
    launcher: LauncherSpec | None = None,
    launch_speed_m_s: float | None = None,
    elevation_deg: float = DEFAULT_ELEVATION_DEG,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    ground_z_m: float = 0.0,
    drag_enabled: bool = True,
    timestep_s: float = DEFAULT_VERIFICATION_TIMESTEP_S,
    substeps_per_tick: int = DEFAULT_VERIFICATION_SUBSTEPS,
    max_flight_time_s: float = DEFAULT_MAX_FLIGHT_TIME_S,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
    sample_stride: int = _DEFAULT_TRAJECTORY_SAMPLE_STRIDE,
) -> SimulatedBallisticsRun:
    """Run a real MuJoCo 4.0 abstract sphere projectile trajectory on `planet`.

    Launch velocity can be supplied either via a CB-04b `LauncherSpec` (which fires through
    `apply_launch_impulse` at `elevation_deg` with CB-02 tunneling speed checks) or directly via
    `launch_speed_m_s` (also checked against `speed_limit.effective_speed_cap_m_s(r)`).

    When `drag_enabled=True`, steps exclusively through W-03b `DragRuntime.step(data)` using
    `planet_medium(phys)`. On the Moon (`atmosphere_density == 0.0`), `DragRuntime` applies zero
    force and produces a trajectory bit-for-bit identical to plain `mj_step`.
    """
    proj = projectile if projectile is not None else default_projectile_spec()
    cd_a = _validate_sphere_projectile(proj)

    if launcher is not None and launch_speed_m_s is not None:
        raise BallisticsVerificationError("specify either 'launcher' or 'launch_speed_m_s', not both")
    if launcher is None and launch_speed_m_s is None:
        launcher = default_launcher_spec()

    if sample_stride < 1:
        raise BallisticsVerificationError(f"sample_stride must be >= 1, got {sample_stride}")
    if not math.isfinite(max_flight_time_s) or max_flight_time_s <= 0.0:
        raise BallisticsVerificationError(f"max_flight_time_s must be positive and finite, got {max_flight_time_s}")

    # Validate elevation / height bounds up front
    if launcher is not None:
        kin = validate_launcher_projectile_pair(launcher, proj, speed_limit=speed_limit)
        expected_speed = kin.nominal_projectile_speed_m_s
    else:
        assert launch_speed_m_s is not None
        expected_speed = float(launch_speed_m_s)
        cap = speed_limit.effective_speed_cap_m_s(proj.radius_m)
        if expected_speed > cap:
            raise LauncherError(
                f"launch_speed_m_s {expected_speed:.4g} m/s exceeds CB-02 tunneling speed ceiling {cap:.4g} m/s"
            )

    _validate_launch_kinematics_inputs(
        launch_speed_m_s=expected_speed,
        elevation_deg=elevation_deg,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
    )

    xml, phys = build_ballistics_mjcf(
        planet=planet,
        projectile=proj,
        launch_height_m=launch_height_m,
        timestep_s=timestep_s,
        substeps_per_tick=substeps_per_tick,
        include_fixed_launcher=(launcher is not None),
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    tag = platform_tag(model, substeps_per_tick=substeps_per_tick)

    p_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "projectile_body")
    p_qpos = int(model.body_jntadr[p_id])
    qpos_adr = int(model.jnt_qposadr[p_qpos])
    dof_adr = int(model.jnt_dofadr[p_qpos])

    theta = math.radians(elevation_deg)
    launch_axis = (math.cos(theta), 0.0, math.sin(theta))
    launch_event: LaunchEvent | None = None

    if launcher is not None:
        mujoco.mj_forward(model, data)
        launch_event = apply_launch_impulse(
            model,
            data,
            launcher,
            proj,
            launcher_body="launcher_body",
            projectile_body="projectile_body",
            speed_limit=speed_limit,
            energy_mode=EnergyAllocationMode.TWO_BODY_EXACT,
            launch_axis_local=launch_axis,
            application_point_world=(0.0, 0.0, launch_height_m),
        )
        actual_launch_speed = launch_event.projectile_speed_after_m_s
    else:
        data.qvel[dof_adr] = expected_speed * launch_axis[0]
        data.qvel[dof_adr + 1] = 0.0
        data.qvel[dof_adr + 2] = expected_speed * launch_axis[2]
        mujoco.mj_forward(model, data)
        actual_launch_speed = float(np.linalg.norm(data.qvel[dof_adr : dof_adr + 3]))

    # Construct W-03b DragRuntime strictly from planet_medium(phys)
    drag_runtime: DragRuntime | None = None
    if drag_enabled:
        drag_spec = Drag(
            bodies=(BodyDrag(body="projectile_body", area=cd_a),),
            medium_density=planet_medium(phys),
            planet=phys,
        )
        drag_runtime = DragRuntime(model, drag_spec)

    traj_hasher = hashlib.sha256(data.qpos.tobytes())
    internal_dt = float(model.opt.timestep)
    max_steps = int(math.ceil(max_flight_time_s / internal_dt))

    x_prev = float(data.qpos[qpos_adr])
    y_prev = float(data.qpos[qpos_adr + 1])
    z_prev = float(data.qpos[qpos_adr + 2])
    vx_prev = float(data.qvel[dof_adr])
    vz_prev = float(data.qvel[dof_adr + 2])
    t_prev = float(data.time)

    apex_height = z_prev
    apex_time = t_prev
    max_lateral_drift = abs(y_prev)

    samples: list[TrajectoryPoint] = [
        TrajectoryPoint(t_s=t_prev, x_m=x_prev, z_m=z_prev, vx_m_s=vx_prev, vz_m_s=vz_prev)
    ]

    landed = False
    flight_time = 0.0
    horizontal_range = 0.0
    impact_vx = vx_prev
    impact_vz = vz_prev
    steps_taken = 0

    for step_idx in range(1, max_steps + 1):
        if drag_runtime is not None:
            drag_runtime.step(data)
        else:
            mujoco.mj_step(model, data)

        traj_hasher.update(data.qpos.tobytes())
        steps_taken = step_idx

        x_cur = float(data.qpos[qpos_adr])
        y_cur = float(data.qpos[qpos_adr + 1])
        z_cur = float(data.qpos[qpos_adr + 2])
        vx_cur = float(data.qvel[dof_adr])
        vz_cur = float(data.qvel[dof_adr + 2])
        t_cur = float(data.time)

        if abs(y_cur) > max_lateral_drift:
            max_lateral_drift = abs(y_cur)

        if z_cur > apex_height:
            apex_height = z_cur
            apex_time = t_cur
        elif vz_prev > 0.0 and vz_cur <= 0.0:
            # Interpolate exact apex inside the step
            frac = vz_prev / (vz_prev - vz_cur) if (vz_prev - vz_cur) > 0.0 else 0.0
            dt_step = t_cur - t_prev
            z_apex = z_prev + vz_prev * (frac * dt_step) - 0.5 * (vz_prev - vz_cur) / dt_step * (frac * dt_step) ** 2
            if z_apex > apex_height:
                apex_height = z_apex
                apex_time = t_prev + frac * dt_step

        if step_idx % sample_stride == 0:
            samples.append(TrajectoryPoint(t_s=t_cur, x_m=x_cur, z_m=z_cur, vx_m_s=vx_cur, vz_m_s=vz_cur))

        if z_cur <= ground_z_m and (step_idx > 1 or vz_cur < 0.0):
            # Linear interpolation of ground crossing between (t_prev, z_prev) and (t_cur, z_cur)
            dz = z_prev - z_cur
            alpha = (z_prev - ground_z_m) / dz if dz > 0.0 else 1.0
            alpha = min(max(alpha, 0.0), 1.0)
            flight_time = t_prev + alpha * (t_cur - t_prev)
            horizontal_range = x_prev + alpha * (x_cur - x_prev)
            impact_vx = vx_prev + alpha * (vx_cur - vx_prev)
            impact_vz = vz_prev + alpha * (vz_cur - vz_prev)
            if samples[-1].t_s != t_cur:
                samples.append(TrajectoryPoint(t_s=t_cur, x_m=x_cur, z_m=z_cur, vx_m_s=vx_cur, vz_m_s=vz_cur))
            landed = True
            break

        x_prev, y_prev, z_prev = x_cur, y_cur, z_cur
        vx_prev, vz_prev, t_prev = vx_cur, vz_cur, t_cur

    if not landed:
        raise BallisticsVerificationError(
            f"MuJoCo projectile on {planet!r} did not land within max_flight_time_s={max_flight_time_s}"
        )

    rho = float(phys.atmosphere_density.value)
    effective_regime = (
        BallisticsRegime.LUMPED_DRAG if (drag_enabled and rho > 0.0 and cd_a > 0.0) else BallisticsRegime.VACUUM
    )
    assumptions = build_ballistics_assumptions(
        planet=phys.planet,
        projectile=proj,
        launcher=launcher,
        drag_enabled=drag_enabled,
    )
    traj_evidence = TrajectoryEvidence(
        hash="sha256:" + traj_hasher.hexdigest(),
        platform=tag,
    )

    return SimulatedBallisticsRun(
        planet=phys.planet,
        regime=effective_regime,
        drag_enabled=drag_enabled,
        projectile_id=proj.id,
        launcher_id=launcher.id if launcher is not None else None,
        gravity_m_s2=float(phys.gravity.value),
        atmosphere_density_kg_m3=rho,
        drag_area_m2=cd_a,
        projectile_mass_kg=proj.mass.value,
        projectile_radius_m=proj.radius_m,
        launch_speed_m_s=actual_launch_speed,
        elevation_deg=float(elevation_deg),
        launch_height_m=float(launch_height_m),
        ground_z_m=float(ground_z_m),
        timestep_s=float(timestep_s),
        substeps_per_tick=substeps_per_tick,
        steps_taken=steps_taken,
        flight_time_s=flight_time,
        horizontal_range_m=horizontal_range,
        apex_time_s=apex_time,
        apex_height_m=apex_height,
        impact_vx_m_s=impact_vx,
        impact_vz_m_s=impact_vz,
        impact_speed_m_s=math.hypot(impact_vx, impact_vz),
        max_lateral_drift_m=max_lateral_drift,
        mujoco_medium_density=float(model.opt.density),
        mujoco_medium_viscosity=float(model.opt.viscosity),
        launch_event=launch_event,
        samples=tuple(samples),
        trajectory=traj_evidence,
        platform=tag,
        assumptions=assumptions,
    )


# ---------------------------------------------------------------------------
# Comparison & multi-planet verification reports
# ---------------------------------------------------------------------------


class TrajectoryErrorMetrics(_Strict):
    """Error metrics comparing a MuJoCo trajectory run against its analytical or RK4 reference."""

    range_abs_error_m: _NonNegative
    range_rel_error: _NonNegative
    flight_time_abs_error_s: _NonNegative
    flight_time_rel_error: _NonNegative
    apex_height_abs_error_m: _NonNegative
    apex_height_rel_error: _NonNegative
    impact_speed_abs_error_m_s: _NonNegative
    impact_speed_rel_error: _NonNegative
    max_sample_position_error_m: _NonNegative
    passed: bool
    range_rel_tolerance: _Positive


class PlanetBallisticsVerification(_Strict):
    """Complete CB-04c ballistics verification report for one planet (vacuum + lumped drag)."""

    planet: str
    gravity_m_s2: _Positive
    atmosphere_density_kg_m3: _NonNegative
    vacuum_reference: ReferenceTrajectorySummary
    vacuum_sim: SimulatedBallisticsRun
    vacuum_error: TrajectoryErrorMetrics
    drag_reference: ReferenceTrajectorySummary
    drag_sim: SimulatedBallisticsRun
    drag_error: TrajectoryErrorMetrics
    drag_range_reduction_m: _Finite
    drag_range_reduction_ratio: _Finite
    moon_bit_for_bit_vacuum_match: bool | None = None
    assumptions: BallisticsAssumptionSummary
    platform: PlatformTag
    passed: bool
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL


class ThreePlanetBallisticsReport(_Strict):
    """Aggregated CB-04c ballistics verification across Earth, Mars, and Moon."""

    planets: tuple[PlanetBallisticsVerification, ...]
    platform: PlatformTag
    all_passed: bool
    drag_range_ordering_ok: bool
    vacuum_range_ordering_ok: bool
    drag_reduction_ordering_ok: bool
    assumption_label: Literal[BALLISTICS_DRAG_ASSUMPTION_LABEL] = BALLISTICS_DRAG_ASSUMPTION_LABEL
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL

    def by_planet(self, planet: str) -> PlanetBallisticsVerification:
        for entry in self.planets:
            if entry.planet == planet:
                return entry
        raise KeyError(f"planet {planet!r} not present in report")


def _rel_err(measured: float, reference: float) -> float:
    denom = max(abs(reference), 1e-12)
    return abs(measured - reference) / denom


def _compute_error_metrics(
    sim: SimulatedBallisticsRun,
    ref: ReferenceTrajectorySummary,
    *,
    ref_samples: dict[float, tuple[float, float]] | None = None,
    range_rel_tolerance: float,
) -> TrajectoryErrorMetrics:
    range_abs = abs(sim.horizontal_range_m - ref.horizontal_range_m)
    range_rel = _rel_err(sim.horizontal_range_m, ref.horizontal_range_m)
    time_abs = abs(sim.flight_time_s - ref.flight_time_s)
    time_rel = _rel_err(sim.flight_time_s, ref.flight_time_s)
    apex_abs = abs(sim.apex_height_m - ref.apex_height_m)
    apex_rel = _rel_err(sim.apex_height_m, ref.apex_height_m)
    speed_abs = abs(sim.impact_speed_m_s - ref.impact_speed_m_s)
    speed_rel = _rel_err(sim.impact_speed_m_s, ref.impact_speed_m_s)

    max_pos_err = 0.0
    for pt in sim.samples:
        if pt.t_s > ref.flight_time_s:
            continue
        if ref.method == "closed_form_vacuum_parabola":
            rx, rz, _, _ = vacuum_position_at(
                t_s=pt.t_s,
                launch_speed_m_s=ref.launch_speed_m_s,
                elevation_deg=ref.elevation_deg,
                gravity_m_s2=ref.gravity_m_s2,
                launch_height_m=ref.launch_height_m,
            )
        elif ref_samples is not None and pt.t_s in ref_samples:
            rx, rz = ref_samples[pt.t_s]
        else:
            continue
        err = math.hypot(pt.x_m - rx, pt.z_m - rz)
        if err > max_pos_err:
            max_pos_err = err

    passed = (
        range_rel <= range_rel_tolerance
        and time_rel <= range_rel_tolerance
        and apex_rel <= range_rel_tolerance
        and speed_rel <= range_rel_tolerance
    )
    return TrajectoryErrorMetrics(
        range_abs_error_m=range_abs,
        range_rel_error=range_rel,
        flight_time_abs_error_s=time_abs,
        flight_time_rel_error=time_rel,
        apex_height_abs_error_m=apex_abs,
        apex_height_rel_error=apex_rel,
        impact_speed_abs_error_m_s=speed_abs,
        impact_speed_rel_error=speed_rel,
        max_sample_position_error_m=max_pos_err,
        passed=passed,
        range_rel_tolerance=range_rel_tolerance,
    )


def verify_planet_ballistics(
    planet: str,
    *,
    projectile: ProjectileSpec | None = None,
    launcher: LauncherSpec | None = None,
    launch_speed_m_s: float | None = None,
    elevation_deg: float = DEFAULT_ELEVATION_DEG,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    ground_z_m: float = 0.0,
    timestep_s: float = DEFAULT_VERIFICATION_TIMESTEP_S,
    substeps_per_tick: int = DEFAULT_VERIFICATION_SUBSTEPS,
    rk4_dt_s: float = DEFAULT_RK4_DT_S,
    max_flight_time_s: float = DEFAULT_MAX_FLIGHT_TIME_S,
    vacuum_range_rel_tol: float = DEFAULT_VACUUM_RANGE_REL_TOL,
    drag_range_rel_tol: float = DEFAULT_DRAG_RANGE_REL_TOL,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
) -> PlanetBallisticsVerification:
    """Verify real MuJoCo vacuum and W-03b lumped-drag projectile trajectories on `planet`.

    Compares:
    1. Drag-disabled MuJoCo simulation against closed-form vacuum parabola (`solve_vacuum_parabola`).
    2. W-03b `DragRuntime` MuJoCo simulation against RK4 quadratic-drag integration
       (`integrate_quadratic_drag_rk4`), or closed-form vacuum parabola on Moon where `rho == 0`
       (plus exact bit-for-bit trajectory hash equality between `DragRuntime` and plain `mj_step`).
    """
    proj = projectile if projectile is not None else default_projectile_spec()
    cd_a = _validate_sphere_projectile(proj)
    phys = planet_physics(planet)

    vac_sim = run_ballistics_simulation(
        planet=phys.planet,
        projectile=proj,
        launcher=launcher,
        launch_speed_m_s=launch_speed_m_s,
        elevation_deg=elevation_deg,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
        drag_enabled=False,
        timestep_s=timestep_s,
        substeps_per_tick=substeps_per_tick,
        max_flight_time_s=max_flight_time_s,
        speed_limit=speed_limit,
    )
    drag_sim = run_ballistics_simulation(
        planet=phys.planet,
        projectile=proj,
        launcher=launcher,
        launch_speed_m_s=launch_speed_m_s,
        elevation_deg=elevation_deg,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
        drag_enabled=True,
        timestep_s=timestep_s,
        substeps_per_tick=substeps_per_tick,
        max_flight_time_s=max_flight_time_s,
        speed_limit=speed_limit,
    )

    if vac_sim.platform != drag_sim.platform:
        raise BallisticsVerificationError(
            f"{phys.planet}: vacuum and drag runs produced different H1 PlatformTag within one process"
        )

    vac_ref = solve_vacuum_parabola(
        planet=phys.planet,
        launch_speed_m_s=vac_sim.launch_speed_m_s,
        elevation_deg=elevation_deg,
        projectile_mass_kg=proj.mass.value,
        drag_area_m2=0.0,
        launch_height_m=launch_height_m,
        ground_z_m=ground_z_m,
    )
    vac_err = _compute_error_metrics(
        vac_sim,
        vac_ref,
        range_rel_tolerance=vacuum_range_rel_tol,
    )

    rho = float(phys.atmosphere_density.value)
    if rho == 0.0:
        # Moon: zero atmosphere density -> exact vacuum parabola reference & bit-for-bit equality
        drag_ref = solve_vacuum_parabola(
            planet=phys.planet,
            launch_speed_m_s=drag_sim.launch_speed_m_s,
            elevation_deg=elevation_deg,
            projectile_mass_kg=proj.mass.value,
            drag_area_m2=cd_a,
            launch_height_m=launch_height_m,
            ground_z_m=ground_z_m,
        )
        drag_err = _compute_error_metrics(
            drag_sim,
            drag_ref,
            range_rel_tolerance=min(drag_range_rel_tol, DEFAULT_MOON_VACUUM_REL_TOL),
        )
        moon_match: bool | None = (
            drag_sim.trajectory.hash == vac_sim.trajectory.hash
            and drag_sim.horizontal_range_m == vac_sim.horizontal_range_m
        )
    else:
        sample_times = [pt.t_s for pt in drag_sim.samples]
        drag_ref, rk4_samples = integrate_quadratic_drag_rk4(
            planet=phys.planet,
            launch_speed_m_s=drag_sim.launch_speed_m_s,
            elevation_deg=elevation_deg,
            projectile_mass_kg=proj.mass.value,
            drag_area_m2=cd_a,
            launch_height_m=launch_height_m,
            ground_z_m=ground_z_m,
            rk4_dt_s=rk4_dt_s,
            max_flight_time_s=max_flight_time_s,
            sample_times_s=sample_times,
        )
        drag_err = _compute_error_metrics(
            drag_sim,
            drag_ref,
            ref_samples=rk4_samples,
            range_rel_tolerance=drag_range_rel_tol,
        )
        moon_match = None

    range_reduction = vac_sim.horizontal_range_m - drag_sim.horizontal_range_m
    reduction_ratio = range_reduction / max(vac_sim.horizontal_range_m, 1e-12)

    passed = vac_err.passed and drag_err.passed and (moon_match is not False)

    return PlanetBallisticsVerification(
        planet=phys.planet,
        gravity_m_s2=float(phys.gravity.value),
        atmosphere_density_kg_m3=rho,
        vacuum_reference=vac_ref,
        vacuum_sim=vac_sim,
        vacuum_error=vac_err,
        drag_reference=drag_ref,
        drag_sim=drag_sim,
        drag_error=drag_err,
        drag_range_reduction_m=range_reduction,
        drag_range_reduction_ratio=reduction_ratio,
        moon_bit_for_bit_vacuum_match=moon_match,
        assumptions=drag_sim.assumptions,
        platform=drag_sim.platform,
        passed=passed,
    )


def verify_three_planet_ballistics(
    *,
    projectile: ProjectileSpec | None = None,
    launcher: LauncherSpec | None = None,
    launch_speed_m_s: float | None = None,
    elevation_deg: float = DEFAULT_ELEVATION_DEG,
    launch_height_m: float = DEFAULT_LAUNCH_HEIGHT_M,
    ground_z_m: float = 0.0,
    timestep_s: float = DEFAULT_VERIFICATION_TIMESTEP_S,
    substeps_per_tick: int = DEFAULT_VERIFICATION_SUBSTEPS,
    rk4_dt_s: float = DEFAULT_RK4_DT_S,
    max_flight_time_s: float = DEFAULT_MAX_FLIGHT_TIME_S,
    vacuum_range_rel_tol: float = DEFAULT_VACUUM_RANGE_REL_TOL,
    drag_range_rel_tol: float = DEFAULT_DRAG_RANGE_REL_TOL,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
) -> ThreePlanetBallisticsReport:
    """Run CB-04c ballistics verification across all three S1/S2 planets (`earth`, `mars`, `moon`)."""
    results: list[PlanetBallisticsVerification] = []
    for planet_id in BODY_IDS:
        res = verify_planet_ballistics(
            planet_id,
            projectile=projectile,
            launcher=launcher,
            launch_speed_m_s=launch_speed_m_s,
            elevation_deg=elevation_deg,
            launch_height_m=launch_height_m,
            ground_z_m=ground_z_m,
            timestep_s=timestep_s,
            substeps_per_tick=substeps_per_tick,
            rk4_dt_s=rk4_dt_s,
            max_flight_time_s=max_flight_time_s,
            vacuum_range_rel_tol=vacuum_range_rel_tol,
            drag_range_rel_tol=drag_range_rel_tol,
            speed_limit=speed_limit,
        )
        results.append(res)

    shared_platform = results[0].platform
    for res in results[1:]:
        if res.platform != shared_platform:
            raise BallisticsVerificationError(
                f"{res.planet}: H1 PlatformTag differs from {results[0].planet} within one process"
            )

    by_id = {r.planet: r for r in results}
    earth, mars, moon = by_id["earth"], by_id["mars"], by_id["moon"]

    # Lower gravity -> longer vacuum range: Moon > Mars > Earth
    vacuum_ordering = (
        moon.vacuum_sim.horizontal_range_m
        > mars.vacuum_sim.horizontal_range_m
        > earth.vacuum_sim.horizontal_range_m
    )
    # Lower gravity & thinner air -> longer drag range: Moon > Mars > Earth
    drag_ordering = (
        moon.drag_sim.horizontal_range_m
        > mars.drag_sim.horizontal_range_m
        > earth.drag_sim.horizontal_range_m
    )
    # Relative drag range reduction increases with atmosphere density: Earth > Mars > Moon == 0
    reduction_ordering = (
        earth.drag_range_reduction_ratio
        > mars.drag_range_reduction_ratio
        > moon.drag_range_reduction_ratio
        == 0.0
    )

    all_passed = all(r.passed for r in results) and vacuum_ordering and drag_ordering and reduction_ordering

    return ThreePlanetBallisticsReport(
        planets=tuple(results),
        platform=shared_platform,
        all_passed=all_passed,
        drag_range_ordering_ok=drag_ordering,
        vacuum_range_ordering_ok=vacuum_ordering,
        drag_reduction_ordering_ok=reduction_ordering,
    )


__all__ = [
    "BALLISTICS_DRAG_ASSUMPTION_LABEL",
    "BALLISTICS_OUT_OF_MODEL_ITEMS",
    "DEFAULT_DRAG_RANGE_REL_TOL",
    "DEFAULT_ELEVATION_DEG",
    "DEFAULT_LAUNCH_HEIGHT_M",
    "DEFAULT_MAX_FLIGHT_TIME_S",
    "DEFAULT_MOON_VACUUM_REL_TOL",
    "DEFAULT_RK4_DT_S",
    "DEFAULT_VACUUM_RANGE_REL_TOL",
    "DEFAULT_VERIFICATION_SUBSTEPS",
    "DEFAULT_VERIFICATION_TIMESTEP_S",
    "BallisticsAssumptionSummary",
    "BallisticsRegime",
    "BallisticsVerificationError",
    "PlanetBallisticsVerification",
    "ReferenceTrajectorySummary",
    "SimulatedBallisticsRun",
    "ThreePlanetBallisticsReport",
    "TrajectoryErrorMetrics",
    "TrajectoryPoint",
    "build_ballistics_assumptions",
    "build_ballistics_mjcf",
    "drag_force",
    "integrate_quadratic_drag_rk4",
    "run_ballistics_simulation",
    "solve_vacuum_parabola",
    "vacuum_position_at",
    "verify_planet_ballistics",
    "verify_three_planet_ballistics",
]
