"""[CB-02] High-speed rigid-body impact & tunneling stability spike (`kinetra_engine.pvp.impact_spike`).

Safety line (`docs/process/combat-safety-line.md`, studio-plan.md §15.3):
- Strictly game-level abstract rigid-body collision physics (abstract spheres hitting abstract
  structural box plates in MuJoCo 4.0.0).
- NO real-world weapon ballistics, NO propellant/explosive chemistry, NO warheads/fuzes,
  NO terminal ballistics (penetration depth, spalling, fragmentation), NO real weapon guidance,
  and NO CAD/BOM/hardware export.
- Every numerical grid point (masses 0.1 / 1 / 10 kg, speeds 50 / 200 / 800 m/s, plate
  thicknesses 10 / 50 mm) is an abstract measurement grid (`기본값`), NOT a specification of
  any real-world weapon system.
- Gravity is never hardcoded (all impact tests run in zero-gravity inertial space `0 0 0` or
  read from `kinetra_core.load_body`); no liquid density literals appear in this module.

What this benchmark measures (Issue #312 DoD & S0/S2 physics stability spike):
1. **Discrete tunneling & contact-impulse grid (`run_tunneling_grid`)**:
   Abstract rigid spheres (masses 0.1, 1.0, 10.0 kg; radius 0.025 m default) colliding with
   structural box plates (thickness 10 mm and 50 mm) at speeds 50, 200, 800 m/s across
   timesteps/substeps and contact-stiffness regimes:
   - Kinetra default soft contact (`solref="0.02 1"`, `CONTACT_PARAMETERS`) vs stiff high-speed
     contact (`solref="0.0005 1"` and `solref="0.0001 1"`).
   - Evaluates multiple sub-step phase offsets (seeded by `seed`) to expose phase-dependent
     tunneling, measuring tunneling rate, contact detection rate, integrated contact impulse
     [N*s], peak instantaneous contact force [N], momentum residual, and kinetic-energy ratio
     (checking passive dissipation `KE_final <= KE_initial` and momentum conservation on a free
     plate).
   - Explicitly separates **geometric miss** (no contact ever detected because `v * h > T + 2r`)
     from **soft-contact pass-through** (contact detected, but MuJoCo's soft `solref` constraint
     cannot decelerate the sphere within the plate half-thickness `T/2 + r`).
2. **Breakable-joint release determinism & contact-force timestep sensitivity
   (`run_joint_break_stability`)**:
   A dynamic plate welded to a fixed structural base via a breakable joint (`cfrc_int` averaged
   over Kinetra's `BREAK_LOAD_WINDOW` = 0.02 s, mirroring `BreakWatch` in `compiler/breaks.py`).
   - Measures repeated-run SHA-256 trajectory hash agreement with full H1 8-component
     `PlatformTag` (via `platform_tag(model, substeps_per_tick=...)` and `compare_trajectories`).
   - Compares how peak instantaneous contact force [N] vs fixed-window mean contact force [N]
     changes when timestep is halved (`0.002 -> 0.001 -> 0.0005 -> 0.00025 s`).
3. **Countermeasure evaluation (`evaluate_countermeasures`)**:
   Compares (a) fixed substepping (`substeps_per_tick` reducing internal step `h = dt / N` +
   stiffened `solref`) and (b) analytic continuous swept sphere-vs-AABB time-of-impact (TOI)
   pre-check (`swept_sphere_box_toi`) that catches every geometric pass-through in O(1) per
   projectile-plate pair regardless of `v * dt`.
"""

from __future__ import annotations

import hashlib
import math
import time
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field

from kinetra_core import (
    BREAK_LOAD_WINDOW,
    MAX_TIMESTEP_S,
    PlatformTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
)
from kinetra_engine.compiler.contact import CONTACT_PARAMETERS
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.run.platform_tag import platform_tag

# ---------------------------------------------------------------------------
# Benchmark grid defaults (abstract measurement grid, badge: 기본값)
# ---------------------------------------------------------------------------

DEFAULT_SPHERE_RADIUS_M: float = 0.025
"""Abstract rigid sphere radius [m] (diameter 50 mm; badge: 기본값, measurement grid)."""

DEFAULT_MASSES_KG: tuple[float, ...] = (0.1, 1.0, 10.0)
"""Issue #312 DoD abstract sphere mass grid [kg] (badge: 기본값, not a real weapon spec)."""

DEFAULT_SPEEDS_M_S: tuple[float, ...] = (50.0, 200.0, 800.0)
"""Issue #312 DoD abstract impact speed grid [m/s] (badge: 기본값, not a real weapon spec)."""

DEFAULT_THICKNESSES_M: tuple[float, ...] = (0.010, 0.050)
"""Issue #312 DoD abstract plate thickness grid [m] (10 mm and 50 mm; badge: 기본값)."""

DEFAULT_PUBLIC_TIMESTEPS_S: tuple[float, ...] = (
    MAX_TIMESTEP_S,
    MAX_TIMESTEP_S / 2.0,
    MAX_TIMESTEP_S / 4.0,
)
"""Standard Kinetra timestep halving ladder [s]: 0.002, 0.001, 0.0005 s (badge: 기본값)."""

DEFAULT_SUBSTEP_COUNTS: tuple[int, ...] = (1, 4, 16, 40)
"""Substeps per 0.002 s tick evaluated for high-speed stability (h = 2ms, 0.5ms, 0.125ms, 0.05ms)."""

DEFAULT_BREAK_WINDOW_S: float = BREAK_LOAD_WINDOW.value.value
"""Fixed physical averaging window [s] from `kinetra_core.BREAK_LOAD_WINDOW` (0.02 s, badge: 기본값)."""

DEFAULT_PLATE_MASS_KG: float = 10.0
"""Dynamic plate mass [kg] for free-plate momentum/energy conservation and breakable-joint tests (badge: 기본값)."""

DEFAULT_PLATE_HALF_EXTENT_YZ_M: float = 1.0
"""Half-width and half-height [m] of the structural target plate (2 m x 2 m face; badge: 기본값)."""

SPIKE_NON_VERDICT_LABEL: str = (
    "연구 스파이크(CB-02): 추상 강체 구·판 충돌 수치 안정성 측정이며 실물 탄도/관통 예측이 아닙니다"
)
"""Honest V1 + safety-line scope label attached to every CB-02 benchmark report."""

_CONTACT_PARAM_MAP: dict[str, str] = {p.name: p.value for p in CONTACT_PARAMETERS}
KINETRA_DEFAULT_SOLREF: str = _CONTACT_PARAM_MAP["solref"]
KINETRA_DEFAULT_SOLIMP: str = _CONTACT_PARAM_MAP["solimp"]
KINETRA_DEFAULT_CONDIM: str = _CONTACT_PARAM_MAP["condim"]

STIFF_SOLREF_MEDIUM: str = "0.0005 1"
"""Stiffer critically-damped contact time constant (0.5 ms) for high-speed sub-millisecond impact study (badge: 기본값)."""

STIFF_SOLREF_HARD: str = "0.0001 1"
"""Very stiff critically-damped contact time constant (0.1 ms) requiring h <= 0.05 ms (badge: 기본값)."""


_Finite = Annotated[float, Field(allow_inf_nan=False)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class TunnelingCause(StrEnum):
    """Root cause classification of an impact outcome in MuJoCo."""

    STOPPED = "stopped"
    """Sphere was arrested or rebounded on the front side of the plate (no tunneling)."""

    GEOMETRIC_MISS = "geometric_miss"
    """Discrete step jumped completely across the plate with zero contact detected (`ncon == 0`)."""

    SOFT_CONTACT_PASSTHROUGH = "soft_contact_passthrough"
    """Contact was detected (`ncon > 0`), but soft `solref` contact force could not stop the sphere within the plate."""


class ContactRegime(StrEnum):
    """Named contact-stiffness regimes compared in CB-02."""

    KINETRA_DEFAULT = "kinetra_default"
    STIFF_MEDIUM = "stiff_medium"
    STIFF_HARD = "stiff_hard"

    @property
    def solref(self) -> str:
        if self is ContactRegime.KINETRA_DEFAULT:
            return KINETRA_DEFAULT_SOLREF
        if self is ContactRegime.STIFF_MEDIUM:
            return STIFF_SOLREF_MEDIUM
        return STIFF_SOLREF_HARD

    @property
    def timeconst_s(self) -> float:
        return float(self.solref.split()[0])


class TunnelingPhaseTrial(_Strict):
    """Single MuJoCo run at one sub-step phase offset."""

    phase_fraction: Annotated[float, Field(allow_inf_nan=False, ge=0.0, lt=1.0)]
    tunneled: bool
    had_contact: bool
    cause: TunnelingCause
    contact_steps: Annotated[int, Field(ge=0)]
    contact_impulse_n_s: _NonNegative
    peak_contact_force_n: _NonNegative
    momentum_change_n_s: _Finite
    impulse_momentum_residual_rel: _NonNegative
    kinetic_energy_ratio: _NonNegative
    initial_speed_m_s: _Positive
    final_vx_m_s: _Finite
    final_x_m: _Finite


class TunnelingGridRow(_Strict):
    """Aggregated result across phase offsets for one `(mass, speed, thickness, dt, substeps, regime)` point."""

    mass_kg: _Positive
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    sphere_radius_m: _Positive
    public_timestep_s: _Positive
    substeps_per_tick: Annotated[int, Field(ge=1)]
    internal_timestep_s: _Positive
    step_displacement_m: _Positive
    regime: ContactRegime
    solref: str
    phase_count: Annotated[int, Field(ge=1)]
    tunneled_count: Annotated[int, Field(ge=0)]
    tunneling_rate: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    geometric_miss_count: Annotated[int, Field(ge=0)]
    soft_passthrough_count: Annotated[int, Field(ge=0)]
    contact_detected_count: Annotated[int, Field(ge=0)]
    mean_impulse_n_s: _NonNegative
    min_impulse_n_s: _NonNegative
    max_impulse_n_s: _NonNegative
    mean_peak_force_n: _NonNegative
    max_peak_force_n: _NonNegative
    max_impulse_momentum_residual_rel: _NonNegative
    max_kinetic_energy_ratio: _NonNegative
    swept_toi_detected_count: Annotated[int, Field(ge=0)]
    platform: PlatformTag
    trials: tuple[TunnelingPhaseTrial, ...]


class FreePlateConservationRow(_Strict):
    """Two-body free-plate collision measuring linear momentum conservation & energy passivity."""

    mass_kg: _Positive
    plate_mass_kg: _Positive
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    internal_timestep_s: _Positive
    substeps_per_tick: Annotated[int, Field(ge=1)]
    regime: ContactRegime
    tunneled: bool
    had_contact: bool
    contact_impulse_n_s: _NonNegative
    peak_contact_force_n: _NonNegative
    initial_momentum_n_s: _Positive
    final_momentum_n_s: _Finite
    momentum_residual_rel: _NonNegative
    initial_kinetic_energy_j: _Positive
    final_kinetic_energy_j: _NonNegative
    kinetic_energy_ratio: _NonNegative
    energy_passive: bool
    sphere_final_vx_m_s: _Finite
    plate_final_vx_m_s: _Finite
    platform: PlatformTag


class BreakDeterminismRow(_Strict):
    """Breakable plate-weld run at one `(public_timestep_s, substeps_per_tick)` with H1 replay check."""

    public_timestep_s: _Positive
    substeps_per_tick: Annotated[int, Field(ge=1)]
    internal_timestep_s: _Positive
    window_s: _Positive
    regime: ContactRegime
    threshold_n: _Positive
    broken: bool
    break_time_s: float | None = None
    break_load_n: float | None = None
    unbroken_peak_instant_contact_force_n: _NonNegative
    unbroken_peak_window_contact_force_n: _NonNegative
    unbroken_peak_instant_joint_force_n: _NonNegative
    unbroken_peak_window_joint_force_n: _NonNegative
    unbroken_impulse_n_s: _NonNegative
    repeat_count: Annotated[int, Field(ge=2)]
    all_hashes_match: bool
    comparison: TrajectoryComparison
    evidence: TrajectoryEvidence


class BreakTimestepStabilityReport(_Strict):
    """Comparison of peak instantaneous force vs fixed-window mean force across timesteps + H1 hash checks."""

    mass_kg: _Positive
    plate_mass_kg: _Positive
    speed_m_s: _Positive
    plate_thickness_m: _Positive
    threshold_n: _Positive
    window_s: _Positive
    regime: ContactRegime
    rows: tuple[BreakDeterminismRow, ...]
    instant_contact_force_spread_rel: _NonNegative
    window_contact_force_spread_rel: _NonNegative
    instant_joint_force_spread_rel: _NonNegative
    window_joint_force_spread_rel: _NonNegative
    all_repeats_deterministic: bool


class CountermeasureSummary(_Strict):
    """Comparison of tunneling countermeasures on the full grid."""

    baseline_tunneled_cells: Annotated[int, Field(ge=0)]
    baseline_total_cells: Annotated[int, Field(ge=1)]
    substep_only_tunneled_cells: Annotated[int, Field(ge=0)]
    substep_plus_stiff_tunneled_cells: Annotated[int, Field(ge=0)]
    swept_toi_missed_cells: Annotated[int, Field(ge=0)]
    safe_speed_limit_kinetra_default_m_s: _NonNegative
    safe_speed_limit_stiff_substep_m_s: _NonNegative
    analytic_no_miss_formula: str
    analytic_soft_stop_note: str


class ImpactSpikeReport(_Strict):
    """Complete CB-02 spike report with machine/platform evidence, safety labels, and all tables."""

    issue: Literal["CB-02 #312"] = "CB-02 #312"
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    scope_label: str = SPIKE_NON_VERDICT_LABEL
    seed: Annotated[int, Field(strict=True, ge=0)]
    sphere_radius_m: _Positive
    reference_platform: PlatformTag
    wall_time_s: _NonNegative
    default_regime_grid: tuple[TunnelingGridRow, ...]
    stiff_regime_grid: tuple[TunnelingGridRow, ...]
    free_plate_conservation: tuple[FreePlateConservationRow, ...]
    break_stability_kinetra_default: BreakTimestepStabilityReport
    break_stability_stiff: BreakTimestepStabilityReport
    countermeasures: CountermeasureSummary


# ---------------------------------------------------------------------------
# Analytic continuous swept sphere-vs-AABB time-of-impact (countermeasure B)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SweptHit:
    """Result of an analytic continuous swept sphere-vs-AABB intersection check."""

    hit: bool
    toi_fraction: float | None
    """Normalized time of impact in `[0.0, 1.0]` along the step segment, or `None` if no hit."""
    hit_point: tuple[float, float, float] | None
    normal: tuple[float, float, float] | None


def swept_sphere_box_toi(
    start_pos: Sequence[float],
    end_pos: Sequence[float],
    sphere_radius: float,
    box_center: Sequence[float],
    box_half_extents: Sequence[float],
) -> SweptHit:
    """Continuous swept sphere vs axis-aligned box intersection (Minkowski-expanded slab test).

    Expands the box AABB by `sphere_radius` along each axis (conservative AABB envelope; exact
    on face impacts, slightly conservative on sharp edges/corners within `sphere_radius`) and
    computes the exact ray-slab entry parameter `t in [0, 1]` for the sphere center segment.

    This is the O(1) continuous collision detection (CCD) pre-check candidate evaluated in CB-02:
    it catches 100% of geometric pass-throughs regardless of `v * dt`.
    """
    if sphere_radius < 0.0 or not math.isfinite(sphere_radius):
        raise ValueError(f"sphere_radius must be finite and >= 0, got {sphere_radius}")

    p0 = (float(start_pos[0]), float(start_pos[1]), float(start_pos[2]))
    p1 = (float(end_pos[0]), float(end_pos[1]), float(end_pos[2]))
    bc = (float(box_center[0]), float(box_center[1]), float(box_center[2]))
    bh = (float(box_half_extents[0]), float(box_half_extents[1]), float(box_half_extents[2]))

    lo = (bc[0] - bh[0] - sphere_radius, bc[1] - bh[1] - sphere_radius, bc[2] - bh[2] - sphere_radius)
    hi = (bc[0] + bh[0] + sphere_radius, bc[1] + bh[1] + sphere_radius, bc[2] + bh[2] + sphere_radius)

    d = (p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2])

    t_min = 0.0
    t_max = 1.0
    hit_axis = -1
    hit_sign = 0.0

    for axis in range(3):
        if abs(d[axis]) < 1e-15:
            if p0[axis] < lo[axis] or p0[axis] > hi[axis]:
                return SweptHit(hit=False, toi_fraction=None, hit_point=None, normal=None)
            continue
        inv_d = 1.0 / d[axis]
        t1 = (lo[axis] - p0[axis]) * inv_d
        t2 = (hi[axis] - p0[axis]) * inv_d
        axis_sign = -1.0 if d[axis] > 0.0 else 1.0
        if t1 > t2:
            t1, t2 = t2, t1
        if t1 > t_min:
            t_min = t1
            hit_axis = axis
            hit_sign = axis_sign
        if t2 < t_max:
            t_max = t2
        if t_min > t_max:
            return SweptHit(hit=False, toi_fraction=None, hit_point=None, normal=None)

    if t_min < 0.0 or t_min > 1.0:
        return SweptHit(hit=False, toi_fraction=None, hit_point=None, normal=None)

    hit_pt = (p0[0] + d[0] * t_min, p0[1] + d[1] * t_min, p0[2] + d[2] * t_min)
    if hit_axis >= 0:
        n = [0.0, 0.0, 0.0]
        n[hit_axis] = hit_sign
        normal = (n[0], n[1], n[2])
    else:
        # Already overlapping at t=0
        normal = (-1.0 if d[0] >= 0.0 else 1.0, 0.0, 0.0)
    return SweptHit(hit=True, toi_fraction=t_min, hit_point=hit_pt, normal=normal)


def required_substeps_for_no_geometric_miss(
    speed_m_s: float,
    plate_thickness_m: float,
    sphere_radius_m: float,
    public_timestep_s: float,
    *,
    safety_factor: float = 2.0,
) -> int:
    """Minimum integer substeps per tick so one internal step moves at most `(T + 2r) / safety_factor`.

    Note: preventing geometric miss is necessary but NOT sufficient when MuJoCo's contact `solref`
    time constant is much larger than the traversal time `(T + 2r) / v` (see CB-02 report §3).
    """
    if speed_m_s <= 0.0 or plate_thickness_m <= 0.0 or sphere_radius_m <= 0.0 or public_timestep_s <= 0.0:
        raise ValueError("speed, plate_thickness, sphere_radius, and public_timestep must all be positive")
    if safety_factor < 1.0:
        raise ValueError(f"safety_factor must be >= 1.0, got {safety_factor}")
    effective_depth = plate_thickness_m + 2.0 * sphere_radius_m
    max_step_disp = effective_depth / safety_factor
    step_disp = speed_m_s * public_timestep_s
    return max(1, math.ceil(step_disp / max_step_disp))


# ---------------------------------------------------------------------------
# MJCF builders (zero-gravity inertial space: no hardcoded gravity literals)
# ---------------------------------------------------------------------------


def _static_plate_xml(
    *,
    mass_kg: float,
    sphere_radius_m: float,
    plate_thickness_m: float,
    x0_m: float,
    internal_dt_s: float,
    solref: str,
) -> str:
    half_t = plate_thickness_m / 2.0
    half_yz = DEFAULT_PLATE_HALF_EXTENT_YZ_M
    return f"""<mujoco model="cb02_static_plate_impact">
  <option timestep="{internal_dt_s:.12g}" gravity="0 0 0" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{solref}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
    <geom name="plate" type="box" pos="0 0 0" size="{half_t:.12g} {half_yz:.12g} {half_yz:.12g}" friction="0.5 0.005 0.0001"/>
    <body name="sphere_body" pos="{x0_m:.12g} 0 0">
      <freejoint name="sphere_j"/>
      <geom name="sphere" type="sphere" size="{sphere_radius_m:.12g}" mass="{mass_kg:.12g}" friction="0.5 0.005 0.0001"/>
    </body>
  </worldbody>
</mujoco>
"""


def _free_plate_xml(
    *,
    mass_kg: float,
    plate_mass_kg: float,
    sphere_radius_m: float,
    plate_thickness_m: float,
    x0_m: float,
    internal_dt_s: float,
    solref: str,
) -> str:
    half_t = plate_thickness_m / 2.0
    half_yz = DEFAULT_PLATE_HALF_EXTENT_YZ_M
    return f"""<mujoco model="cb02_free_plate_impact">
  <option timestep="{internal_dt_s:.12g}" gravity="0 0 0" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{solref}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
    <body name="plate_body" pos="0 0 0">
      <freejoint name="plate_j"/>
      <geom name="plate" type="box" size="{half_t:.12g} {half_yz:.12g} {half_yz:.12g}" mass="{plate_mass_kg:.12g}" friction="0.5 0.005 0.0001"/>
    </body>
    <body name="sphere_body" pos="{x0_m:.12g} 0 0">
      <freejoint name="sphere_j"/>
      <geom name="sphere" type="sphere" size="{sphere_radius_m:.12g}" mass="{mass_kg:.12g}" friction="0.5 0.005 0.0001"/>
    </body>
  </worldbody>
</mujoco>
"""


def _breakable_plate_xml(
    *,
    mass_kg: float,
    plate_mass_kg: float,
    sphere_radius_m: float,
    plate_thickness_m: float,
    x0_m: float,
    internal_dt_s: float,
    solref: str,
    broken: bool,
) -> str:
    half_t = plate_thickness_m / 2.0
    half_yz = 0.5
    if broken:
        plate_xml = (
            f'    <body name="plate_body" pos="0 0 0">\n'
            f'      <freejoint name="plate_j"/>\n'
            f'      <geom name="plate" type="box" size="{half_t:.12g} {half_yz:.12g} {half_yz:.12g}" '
            f'mass="{plate_mass_kg:.12g}" friction="0.5 0.005 0.0001"/>\n'
            f"    </body>"
        )
    else:
        plate_xml = (
            f'    <body name="base_body" pos="0 0 0">\n'
            f'      <body name="plate_body" pos="0 0 0">\n'
            f'        <geom name="plate" type="box" size="{half_t:.12g} {half_yz:.12g} {half_yz:.12g}" '
            f'mass="{plate_mass_kg:.12g}" friction="0.5 0.005 0.0001"/>\n'
            f"      </body>\n"
            f"    </body>"
        )
    return f"""<mujoco model="cb02_breakable_plate_impact">
  <option timestep="{internal_dt_s:.12g}" gravity="0 0 0" integrator="Euler" cone="elliptic"/>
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


# ---------------------------------------------------------------------------
# Core MuJoCo benchmark runners
# ---------------------------------------------------------------------------


def _phase_offsets(phase_count: int, seed: int) -> tuple[float, ...]:
    """Deterministic phase offsets in `[0, 1)`: exact `0.0` plus stratified seeded offsets."""
    if phase_count < 1:
        raise ValueError(f"phase_count must be >= 1, got {phase_count}")
    if phase_count == 1:
        return (0.0,)
    rng = np.random.default_rng(seed)
    # Stratified sampling across [0, 1) with phase 0 anchored at 0.0 for deterministic edge test
    offsets = [0.0]
    for i in range(1, phase_count):
        low = i / phase_count
        high = (i + 1) / phase_count
        val = float(rng.uniform(low, high))
        offsets.append(min(val, math.nextafter(1.0, 0.0)))
    return tuple(offsets)


def run_single_impact_trial(
    *,
    mass_kg: float,
    speed_m_s: float,
    plate_thickness_m: float,
    public_timestep_s: float,
    substeps_per_tick: int = 1,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    regime: ContactRegime = ContactRegime.KINETRA_DEFAULT,
    phase_fraction: float = 0.0,
) -> tuple[TunnelingPhaseTrial, bool, PlatformTag]:
    """Run one real MuJoCo 4.0 sphere-vs-static-plate collision trial.

    Returns `(trial, swept_hit_detected, platform_tag)`.
    """
    if substeps_per_tick < 1:
        raise ValueError(f"substeps_per_tick must be >= 1, got {substeps_per_tick}")
    internal_dt = public_timestep_s / substeps_per_tick
    half_t = plate_thickness_m / 2.0
    step_disp = speed_m_s * internal_dt
    clearance = max(0.05, step_disp * 3.0) + phase_fraction * step_disp
    x0 = -(half_t + sphere_radius_m + clearance)

    xml = _static_plate_xml(
        mass_kg=mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        internal_dt_s=internal_dt,
        solref=regime.solref,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    tag = platform_tag(model, substeps_per_tick=substeps_per_tick)

    qpos_adr = int(model.jnt_qposadr[model.joint("sphere_j").id])
    qvel_adr = int(model.jnt_dofadr[model.joint("sphere_j").id])
    data.qvel[qvel_adr] = speed_m_s
    mujoco.mj_forward(model, data)

    # Flight time to reach front face + follow-through to resolve contact or clear back face
    t_hit = clearance / speed_m_s
    t_clear = (plate_thickness_m + 2.0 * sphere_radius_m) / speed_m_s
    # Enough follow-through for both soft-contact deceleration and fast pass-through
    follow_through_s = max(0.03, 2.5 * regime.timeconst_s, t_clear * 2.0, 12.0 * internal_dt)
    n_steps = int(math.ceil((t_hit + follow_through_s) / internal_dt))

    cforce = np.zeros(6, dtype=np.float64)
    impulse = 0.0
    peak_force = 0.0
    contact_steps = 0
    swept_detected = False
    box_half = (half_t, DEFAULT_PLATE_HALF_EXTENT_YZ_M, DEFAULT_PLATE_HALF_EXTENT_YZ_M)

    prev_pos = (float(data.qpos[qpos_adr]), float(data.qpos[qpos_adr + 1]), float(data.qpos[qpos_adr + 2]))
    for _ in range(n_steps):
        mujoco.mj_step(model, data)
        curr_pos = (float(data.qpos[qpos_adr]), float(data.qpos[qpos_adr + 1]), float(data.qpos[qpos_adr + 2]))
        if not swept_detected:
            sw = swept_sphere_box_toi(prev_pos, curr_pos, sphere_radius_m, (0.0, 0.0, 0.0), box_half)
            if sw.hit:
                swept_detected = True
        prev_pos = curr_pos

        if data.ncon > 0:
            step_force = 0.0
            for ci in range(data.ncon):
                mujoco.mj_contactForce(model, data, ci, cforce)
                step_force += float(np.linalg.norm(cforce[:3]))
            if step_force > 0.0:
                contact_steps += 1
            if step_force > peak_force:
                peak_force = step_force
            impulse += step_force * internal_dt

    final_x = float(data.qpos[qpos_adr])
    final_vx = float(data.qvel[qvel_adr])
    had_contact = contact_steps > 0
    tunneled = final_x > (half_t + sphere_radius_m)

    if not tunneled:
        cause = TunnelingCause.STOPPED
    elif not had_contact:
        cause = TunnelingCause.GEOMETRIC_MISS
    else:
        cause = TunnelingCause.SOFT_CONTACT_PASSTHROUGH

    dp_actual = mass_kg * (speed_m_s - final_vx)
    p0 = mass_kg * speed_m_s
    # Impulse-momentum theorem: |J_contact - Delta_p| / p0
    impulse_residual_rel = abs(impulse - dp_actual) / p0
    ke0 = 0.5 * mass_kg * speed_m_s * speed_m_s
    ke_final = 0.5 * mass_kg * (
        float(data.qvel[qvel_adr]) ** 2
        + float(data.qvel[qvel_adr + 1]) ** 2
        + float(data.qvel[qvel_adr + 2]) ** 2
    )
    ke_ratio = ke_final / ke0

    trial = TunnelingPhaseTrial(
        phase_fraction=phase_fraction,
        tunneled=tunneled,
        had_contact=had_contact,
        cause=cause,
        contact_steps=contact_steps,
        contact_impulse_n_s=impulse,
        peak_contact_force_n=peak_force,
        momentum_change_n_s=dp_actual,
        impulse_momentum_residual_rel=impulse_residual_rel,
        kinetic_energy_ratio=ke_ratio,
        initial_speed_m_s=speed_m_s,
        final_vx_m_s=final_vx,
        final_x_m=final_x,
    )
    return trial, swept_detected, tag


def run_tunneling_grid(
    *,
    masses_kg: Sequence[float] = DEFAULT_MASSES_KG,
    speeds_m_s: Sequence[float] = DEFAULT_SPEEDS_M_S,
    thicknesses_m: Sequence[float] = DEFAULT_THICKNESSES_M,
    timestep_substep_pairs: Sequence[tuple[float, int]] = (
        (0.002, 1),
        (0.001, 1),
        (0.0005, 1),
        (0.002, 16),
        (0.002, 40),
    ),
    regime: ContactRegime = ContactRegime.KINETRA_DEFAULT,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    phase_count: int = 3,
    seed: int = 0,
) -> tuple[TunnelingGridRow, ...]:
    """Run the full CB-02 tunneling & impulse grid for a given contact stiffness regime."""
    phases = _phase_offsets(phase_count, seed)
    rows: list[TunnelingGridRow] = []

    for plate_thickness_m in thicknesses_m:
        for public_dt, substeps in timestep_substep_pairs:
            internal_dt = public_dt / substeps
            for speed_m_s in speeds_m_s:
                for mass_kg in masses_kg:
                    trials: list[TunnelingPhaseTrial] = []
                    swept_hits = 0
                    row_tag: PlatformTag | None = None
                    for pf in phases:
                        trial, swept_hit, tag = run_single_impact_trial(
                            mass_kg=mass_kg,
                            speed_m_s=speed_m_s,
                            plate_thickness_m=plate_thickness_m,
                            public_timestep_s=public_dt,
                            substeps_per_tick=substeps,
                            sphere_radius_m=sphere_radius_m,
                            regime=regime,
                            phase_fraction=pf,
                        )
                        trials.append(trial)
                        if swept_hit:
                            swept_hits += 1
                        row_tag = tag
                    assert row_tag is not None
                    tun_cnt = sum(1 for t in trials if t.tunneled)
                    miss_cnt = sum(1 for t in trials if t.cause is TunnelingCause.GEOMETRIC_MISS)
                    soft_cnt = sum(1 for t in trials if t.cause is TunnelingCause.SOFT_CONTACT_PASSTHROUGH)
                    con_cnt = sum(1 for t in trials if t.had_contact)
                    impulses = [t.contact_impulse_n_s for t in trials]
                    peaks = [t.peak_contact_force_n for t in trials]
                    rows.append(
                        TunnelingGridRow(
                            mass_kg=mass_kg,
                            speed_m_s=speed_m_s,
                            plate_thickness_m=plate_thickness_m,
                            sphere_radius_m=sphere_radius_m,
                            public_timestep_s=public_dt,
                            substeps_per_tick=substeps,
                            internal_timestep_s=internal_dt,
                            step_displacement_m=speed_m_s * internal_dt,
                            regime=regime,
                            solref=regime.solref,
                            phase_count=len(trials),
                            tunneled_count=tun_cnt,
                            tunneling_rate=tun_cnt / len(trials),
                            geometric_miss_count=miss_cnt,
                            soft_passthrough_count=soft_cnt,
                            contact_detected_count=con_cnt,
                            mean_impulse_n_s=float(np.mean(impulses)),
                            min_impulse_n_s=float(np.min(impulses)),
                            max_impulse_n_s=float(np.max(impulses)),
                            mean_peak_force_n=float(np.mean(peaks)),
                            max_peak_force_n=float(np.max(peaks)),
                            max_impulse_momentum_residual_rel=max(
                                t.impulse_momentum_residual_rel for t in trials
                            ),
                            max_kinetic_energy_ratio=max(t.kinetic_energy_ratio for t in trials),
                            swept_toi_detected_count=swept_hits,
                            platform=row_tag,
                            trials=tuple(trials),
                        )
                    )
    return tuple(rows)


def run_free_plate_conservation(
    *,
    mass_kg: float = 1.0,
    plate_mass_kg: float = DEFAULT_PLATE_MASS_KG,
    speeds_m_s: Sequence[float] = (50.0, 200.0, 800.0),
    plate_thickness_m: float = 0.050,
    timestep_substep_pairs: Sequence[tuple[float, int]] = (
        (0.002, 1),
        (0.001, 1),
        (0.0005, 1),
        (0.002, 40),
    ),
    regime: ContactRegime = ContactRegime.STIFF_HARD,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
) -> tuple[FreePlateConservationRow, ...]:
    """Measure two-body linear momentum conservation and kinetic-energy passivity on a free plate."""
    rows: list[FreePlateConservationRow] = []
    half_t = plate_thickness_m / 2.0

    for public_dt, substeps in timestep_substep_pairs:
        internal_dt = public_dt / substeps
        for speed_m_s in speeds_m_s:
            clearance = max(0.05, speed_m_s * internal_dt * 3.0)
            x0 = -(half_t + sphere_radius_m + clearance)
            xml = _free_plate_xml(
                mass_kg=mass_kg,
                plate_mass_kg=plate_mass_kg,
                sphere_radius_m=sphere_radius_m,
                plate_thickness_m=plate_thickness_m,
                x0_m=x0,
                internal_dt_s=internal_dt,
                solref=regime.solref,
            )
            model = mujoco.MjModel.from_xml_string(xml)
            data = mujoco.MjData(model)
            tag = platform_tag(model, substeps_per_tick=substeps)

            p_qpos = int(model.jnt_qposadr[model.joint("plate_j").id])
            p_qvel = int(model.jnt_dofadr[model.joint("plate_j").id])
            s_qpos = int(model.jnt_qposadr[model.joint("sphere_j").id])
            s_qvel = int(model.jnt_dofadr[model.joint("sphere_j").id])

            data.qvel[s_qvel] = speed_m_s
            mujoco.mj_forward(model, data)

            p0 = mass_kg * speed_m_s
            ke0 = 0.5 * mass_kg * speed_m_s * speed_m_s
            t_hit = clearance / speed_m_s
            follow_s = max(0.03, 2.5 * regime.timeconst_s, 15.0 * internal_dt)
            n_steps = int(math.ceil((t_hit + follow_s) / internal_dt))

            cf = np.zeros(6, dtype=np.float64)
            impulse = 0.0
            peak_force = 0.0
            had_contact = False

            for _ in range(n_steps):
                mujoco.mj_step(model, data)
                if data.ncon > 0:
                    sf = 0.0
                    for ci in range(data.ncon):
                        mujoco.mj_contactForce(model, data, ci, cf)
                        sf += float(np.linalg.norm(cf[:3]))
                    if sf > 0.0:
                        had_contact = True
                    if sf > peak_force:
                        peak_force = sf
                    impulse += sf * internal_dt

            vs = float(data.qvel[s_qvel])
            vp = float(data.qvel[p_qvel])
            p_final = mass_kg * vs + plate_mass_kg * vp
            ke_final = 0.5 * mass_kg * float(np.dot(data.qvel[s_qvel : s_qvel + 3], data.qvel[s_qvel : s_qvel + 3])) + (
                0.5 * plate_mass_kg * float(np.dot(data.qvel[p_qvel : p_qvel + 3], data.qvel[p_qvel : p_qvel + 3]))
            )
            p_res_rel = abs(p_final - p0) / p0
            ke_ratio = ke_final / ke0
            tunneled = float(data.qpos[s_qpos]) > float(data.qpos[p_qpos]) + half_t + sphere_radius_m

            rows.append(
                FreePlateConservationRow(
                    mass_kg=mass_kg,
                    plate_mass_kg=plate_mass_kg,
                    speed_m_s=speed_m_s,
                    plate_thickness_m=plate_thickness_m,
                    internal_timestep_s=internal_dt,
                    substeps_per_tick=substeps,
                    regime=regime,
                    tunneled=tunneled,
                    had_contact=had_contact,
                    contact_impulse_n_s=impulse,
                    peak_contact_force_n=peak_force,
                    initial_momentum_n_s=p0,
                    final_momentum_n_s=p_final,
                    momentum_residual_rel=p_res_rel,
                    initial_kinetic_energy_j=ke0,
                    final_kinetic_energy_j=ke_final,
                    kinetic_energy_ratio=ke_ratio,
                    energy_passive=ke_ratio <= 1.0 + 1e-6,
                    sphere_final_vx_m_s=vs,
                    plate_final_vx_m_s=vp,
                    platform=tag,
                )
            )
    return tuple(rows)


def _run_breakable_plate_once(
    *,
    mass_kg: float,
    plate_mass_kg: float,
    speed_m_s: float,
    plate_thickness_m: float,
    public_timestep_s: float,
    substeps_per_tick: int,
    window_s: float,
    threshold_n: float | None,
    regime: ContactRegime,
    sphere_radius_m: float,
    duration_s: float = 0.06,
) -> dict:
    """Execute one deterministic MuJoCo run of a sphere striking a plate held by a breakable weld.

    Mirrors Kinetra's `BreakWatch` (`compiler/breaks.py`):
    - Joint load is `||mean(cfrc_int[plate_body, 3:])||` over a fixed physical time window `window_s`.
    - When `threshold_n` is set and `load > threshold_n`, the weld releases, the model recompiles
      with a free plate body, and state (`qpos`, `qvel`, `time`) is carried over deterministically.
    - Public ticks hash `(tick, broken, sphere_qpos, sphere_qvel, plate_xpos, plate_xquat)` into
      a SHA-256 trajectory hash paired with the H1 8-component `PlatformTag`.
    """
    internal_dt = public_timestep_s / substeps_per_tick
    if not window_s > internal_dt:
        raise ValueError(f"window_s ({window_s}) must exceed internal_dt ({internal_dt})")

    half_t = plate_thickness_m / 2.0
    clearance = 0.05
    x0 = -(half_t + sphere_radius_m + clearance)

    xml_intact = _breakable_plate_xml(
        mass_kg=mass_kg,
        plate_mass_kg=plate_mass_kg,
        sphere_radius_m=sphere_radius_m,
        plate_thickness_m=plate_thickness_m,
        x0_m=x0,
        internal_dt_s=internal_dt,
        solref=regime.solref,
        broken=False,
    )
    model = mujoco.MjModel.from_xml_string(xml_intact)
    data = mujoco.MjData(model)
    tag = platform_tag(model, substeps_per_tick=substeps_per_tick)

    s_qpos = int(model.jnt_qposadr[model.joint("sphere_j").id])
    s_qvel = int(model.jnt_dofadr[model.joint("sphere_j").id])
    plate_bid = int(model.body("plate_body").id)
    data.qvel[s_qvel] = speed_m_s
    mujoco.mj_forward(model, data)

    win_steps_exact = window_s / internal_dt
    whole = round(win_steps_exact) if abs(win_steps_exact - round(win_steps_exact)) < 1e-9 else math.floor(win_steps_exact)
    rem_frac = max(0.0, win_steps_exact - whole)
    buf_len = whole + (1 if rem_frac > 0.0 else 0)

    j_buf = np.zeros((buf_len, 3), dtype=np.float64)
    c_buf = np.zeros((buf_len, 3), dtype=np.float64)
    ptr = 0

    def _window_mean_norm(buf: np.ndarray, head: int) -> float:
        # Elements ordered from newest (head) backwards
        total = np.zeros(3, dtype=np.float64)
        for k in range(whole):
            total += buf[(head - k) % buf_len]
        if rem_frac > 0.0:
            total += rem_frac * buf[(head - whole) % buf_len]
        return float(np.linalg.norm(total / win_steps_exact))

    cf = np.zeros(6, dtype=np.float64)
    hasher = hashlib.sha256()

    broken = False
    break_time_s: float | None = None
    break_load_n: float | None = None
    peak_inst_contact = 0.0
    peak_win_contact = 0.0
    peak_inst_joint = 0.0
    peak_win_joint = 0.0
    contact_impulse = 0.0

    n_ticks = int(round(duration_s / public_timestep_s))
    for tick in range(n_ticks):
        for _ in range(substeps_per_tick):
            mujoco.mj_step(model, data)
            mujoco.mj_rnePostConstraint(model, data)

            step_cf_vec = np.zeros(3, dtype=np.float64)
            step_cf_mag = 0.0
            for ci in range(data.ncon):
                mujoco.mj_contactForce(model, data, ci, cf)
                step_cf_vec += cf[:3]
                step_cf_mag += float(np.linalg.norm(cf[:3]))
            if step_cf_mag > peak_inst_contact:
                peak_inst_contact = step_cf_mag
            contact_impulse += step_cf_mag * internal_dt

            c_buf[ptr] = step_cf_vec
            win_c = _window_mean_norm(c_buf, ptr)
            if win_c > peak_win_contact:
                peak_win_contact = win_c

            if not broken:
                f_joint = data.cfrc_int[plate_bid, 3:].copy()
                inst_j = float(np.linalg.norm(f_joint))
                if inst_j > peak_inst_joint:
                    peak_inst_joint = inst_j
                j_buf[ptr] = f_joint
                win_j = _window_mean_norm(j_buf, ptr)
                if win_j > peak_win_joint:
                    peak_win_joint = win_j

                if threshold_n is not None and win_j > threshold_n:
                    broken = True
                    break_time_s = float(data.time)
                    break_load_n = win_j
                    # Recompile with released free plate & carry full kinematic state
                    old_qpos = data.qpos[s_qpos : s_qpos + 7].copy()
                    old_qvel = data.qvel[s_qvel : s_qvel + 6].copy()
                    old_time = float(data.time)
                    xml_broken = _breakable_plate_xml(
                        mass_kg=mass_kg,
                        plate_mass_kg=plate_mass_kg,
                        sphere_radius_m=sphere_radius_m,
                        plate_thickness_m=plate_thickness_m,
                        x0_m=x0,
                        internal_dt_s=internal_dt,
                        solref=regime.solref,
                        broken=True,
                    )
                    model = mujoco.MjModel.from_xml_string(xml_broken)
                    data = mujoco.MjData(model)
                    s_qpos = int(model.jnt_qposadr[model.joint("sphere_j").id])
                    s_qvel = int(model.jnt_dofadr[model.joint("sphere_j").id])
                    plate_bid = int(model.body("plate_body").id)
                    data.qpos[s_qpos : s_qpos + 7] = old_qpos
                    data.qvel[s_qvel : s_qvel + 6] = old_qvel
                    data.time = old_time
                    mujoco.mj_forward(model, data)

            ptr = (ptr + 1) % buf_len

        # Hash observable public tick state (IEEE-754 little-endian float64 bytes)
        hasher.update(int(tick).to_bytes(8, "little"))
        hasher.update(b"\x01" if broken else b"\x00")
        hasher.update(np.asarray(data.qpos[s_qpos : s_qpos + 7], dtype="<f8").tobytes())
        hasher.update(np.asarray(data.qvel[s_qvel : s_qvel + 6], dtype="<f8").tobytes())
        hasher.update(np.asarray(data.xpos[plate_bid], dtype="<f8").tobytes())
        hasher.update(np.asarray(data.xquat[plate_bid], dtype="<f8").tobytes())

    evidence = TrajectoryEvidence(hash=f"sha256:{hasher.hexdigest()}", platform=tag)
    return {
        "broken": broken,
        "break_time_s": break_time_s,
        "break_load_n": break_load_n,
        "peak_inst_contact": peak_inst_contact,
        "peak_win_contact": peak_win_contact,
        "peak_inst_joint": peak_inst_joint,
        "peak_win_joint": peak_win_joint,
        "contact_impulse": contact_impulse,
        "evidence": evidence,
    }


def _relative_spread(values: Sequence[float]) -> float:
    lo = min(values)
    hi = max(values)
    if lo <= 0.0:
        return 0.0 if hi <= 0.0 else float("inf")
    return (hi - lo) / lo


def run_joint_break_stability(
    *,
    mass_kg: float = 1.0,
    plate_mass_kg: float = DEFAULT_PLATE_MASS_KG,
    speed_m_s: float = 50.0,
    plate_thickness_m: float = 0.050,
    threshold_n: float = 1000.0,
    window_s: float = DEFAULT_BREAK_WINDOW_S,
    timestep_substep_pairs: Sequence[tuple[float, int]] = (
        (0.002, 1),
        (0.001, 1),
        (0.0005, 1),
        (0.00025, 1),
    ),
    regime: ContactRegime = ContactRegime.STIFF_MEDIUM,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    repeat_count: int = 3,
) -> BreakTimestepStabilityReport:
    """Measure repeated-run H1 hash determinism for joint release and force sensitivity across timesteps."""
    if repeat_count < 2:
        raise ValueError(f"repeat_count must be >= 2 for determinism check, got {repeat_count}")

    rows: list[BreakDeterminismRow] = []
    for public_dt, substeps in timestep_substep_pairs:
        # 1) Unbroken reference run for pure peak instantaneous vs window-averaged force comparison
        unbroken = _run_breakable_plate_once(
            mass_kg=mass_kg,
            plate_mass_kg=plate_mass_kg,
            speed_m_s=speed_m_s,
            plate_thickness_m=plate_thickness_m,
            public_timestep_s=public_dt,
            substeps_per_tick=substeps,
            window_s=window_s,
            threshold_n=None,
            regime=regime,
            sphere_radius_m=sphere_radius_m,
        )
        # 2) Break-enabled runs repeated `repeat_count` times to check H1 bit-for-bit determinism
        break_runs = [
            _run_breakable_plate_once(
                mass_kg=mass_kg,
                plate_mass_kg=plate_mass_kg,
                speed_m_s=speed_m_s,
                plate_thickness_m=plate_thickness_m,
                public_timestep_s=public_dt,
                substeps_per_tick=substeps,
                window_s=window_s,
                threshold_n=threshold_n,
                regime=regime,
                sphere_radius_m=sphere_radius_m,
            )
            for _ in range(repeat_count)
        ]
        first = break_runs[0]
        comparisons = [compare_trajectories(first["evidence"], r["evidence"]) for r in break_runs[1:]]
        all_match = all(c is TrajectoryComparison.MATCH for c in comparisons)
        summary_cmp = TrajectoryComparison.MATCH if all_match else comparisons[0]

        rows.append(
            BreakDeterminismRow(
                public_timestep_s=public_dt,
                substeps_per_tick=substeps,
                internal_timestep_s=public_dt / substeps,
                window_s=window_s,
                regime=regime,
                threshold_n=threshold_n,
                broken=first["broken"],
                break_time_s=first["break_time_s"],
                break_load_n=first["break_load_n"],
                unbroken_peak_instant_contact_force_n=unbroken["peak_inst_contact"],
                unbroken_peak_window_contact_force_n=unbroken["peak_win_contact"],
                unbroken_peak_instant_joint_force_n=unbroken["peak_inst_joint"],
                unbroken_peak_window_joint_force_n=unbroken["peak_win_joint"],
                unbroken_impulse_n_s=unbroken["contact_impulse"],
                repeat_count=repeat_count,
                all_hashes_match=all_match,
                comparison=summary_cmp,
                evidence=first["evidence"],
            )
        )

    return BreakTimestepStabilityReport(
        mass_kg=mass_kg,
        plate_mass_kg=plate_mass_kg,
        speed_m_s=speed_m_s,
        plate_thickness_m=plate_thickness_m,
        threshold_n=threshold_n,
        window_s=window_s,
        regime=regime,
        rows=tuple(rows),
        instant_contact_force_spread_rel=_relative_spread(
            [r.unbroken_peak_instant_contact_force_n for r in rows]
        ),
        window_contact_force_spread_rel=_relative_spread(
            [r.unbroken_peak_window_contact_force_n for r in rows]
        ),
        instant_joint_force_spread_rel=_relative_spread(
            [r.unbroken_peak_instant_joint_force_n for r in rows]
        ),
        window_joint_force_spread_rel=_relative_spread(
            [r.unbroken_peak_window_joint_force_n for r in rows]
        ),
        all_repeats_deterministic=all(r.all_hashes_match for r in rows),
    )


def probe_safe_speed_limit(
    *,
    plate_thickness_m: float = 0.010,
    public_timestep_s: float = MAX_TIMESTEP_S,
    substeps_per_tick: int = 1,
    regime: ContactRegime = ContactRegime.KINETRA_DEFAULT,
    mass_kg: float = 1.0,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    candidate_speeds_m_s: Sequence[float] = (
        2.0,
        5.0,
        10.0,
        20.0,
        50.0,
        100.0,
        200.0,
        400.0,
        800.0,
    ),
    phase_count: int = 3,
    seed: int = 0,
) -> float:
    """Highest speed in `candidate_speeds_m_s` with zero tunneling across all phases."""
    phases = _phase_offsets(phase_count, seed)
    safe = 0.0
    for speed in sorted(candidate_speeds_m_s):
        any_tunneled = False
        for pf in phases:
            trial, _, _ = run_single_impact_trial(
                mass_kg=mass_kg,
                speed_m_s=speed,
                plate_thickness_m=plate_thickness_m,
                public_timestep_s=public_timestep_s,
                substeps_per_tick=substeps_per_tick,
                sphere_radius_m=sphere_radius_m,
                regime=regime,
                phase_fraction=pf,
            )
            if trial.tunneled:
                any_tunneled = True
                break
        if not any_tunneled:
            safe = float(speed)
        else:
            break
    return safe


def run_cb02_impact_spike(
    *,
    seed: int = 0,
    masses_kg: Sequence[float] = DEFAULT_MASSES_KG,
    speeds_m_s: Sequence[float] = DEFAULT_SPEEDS_M_S,
    thicknesses_m: Sequence[float] = DEFAULT_THICKNESSES_M,
    sphere_radius_m: float = DEFAULT_SPHERE_RADIUS_M,
    phase_count: int = 3,
    repeat_count: int = 3,
) -> ImpactSpikeReport:
    """Run the complete CB-02 high-speed rigid-body impact & tunneling spike benchmark."""
    t0 = time.perf_counter()

    # Grid 1: Kinetra default contact (`solref="0.02 1"`) across standard timesteps and substeps
    default_grid = run_tunneling_grid(
        masses_kg=masses_kg,
        speeds_m_s=speeds_m_s,
        thicknesses_m=thicknesses_m,
        timestep_substep_pairs=(
            (0.002, 1),
            (0.001, 1),
            (0.0005, 1),
            (0.002, 16),
            (0.002, 40),
        ),
        regime=ContactRegime.KINETRA_DEFAULT,
        sphere_radius_m=sphere_radius_m,
        phase_count=phase_count,
        seed=seed,
    )

    # Grid 2: Stiff high-speed contact (`solref="0.0001 1"`) across same timesteps & 40x substep (h=50 us)
    stiff_grid = run_tunneling_grid(
        masses_kg=masses_kg,
        speeds_m_s=speeds_m_s,
        thicknesses_m=thicknesses_m,
        timestep_substep_pairs=(
            (0.002, 1),
            (0.001, 1),
            (0.0005, 1),
            (0.002, 16),
            (0.002, 40),
        ),
        regime=ContactRegime.STIFF_HARD,
        sphere_radius_m=sphere_radius_m,
        phase_count=phase_count,
        seed=seed,
    )

    # Conservation check on a 2-body free plate
    free_plate = run_free_plate_conservation(
        mass_kg=1.0,
        plate_mass_kg=DEFAULT_PLATE_MASS_KG,
        speeds_m_s=speeds_m_s,
        plate_thickness_m=0.050,
        timestep_substep_pairs=((0.002, 1), (0.001, 1), (0.0005, 1), (0.002, 40)),
        regime=ContactRegime.STIFF_HARD,
        sphere_radius_m=sphere_radius_m,
    )

    # Breakable weld determinism + instantaneous vs windowed contact force sensitivity
    # (a) Kinetra default solref="0.02 1" at moderate speed where default contact does not tunnel (5 m/s)
    break_default = run_joint_break_stability(
        mass_kg=1.0,
        plate_mass_kg=DEFAULT_PLATE_MASS_KG,
        speed_m_s=5.0,
        plate_thickness_m=0.050,
        threshold_n=200.0,
        window_s=DEFAULT_BREAK_WINDOW_S,
        timestep_substep_pairs=((0.002, 1), (0.001, 1), (0.0005, 1), (0.00025, 1)),
        regime=ContactRegime.KINETRA_DEFAULT,
        sphere_radius_m=sphere_radius_m,
        repeat_count=repeat_count,
    )
    # (b) Stiff contact solref="0.0005 1" at high speed (50 m/s) where instantaneous force scales as 1/dt
    break_stiff = run_joint_break_stability(
        mass_kg=1.0,
        plate_mass_kg=DEFAULT_PLATE_MASS_KG,
        speed_m_s=50.0,
        plate_thickness_m=0.050,
        threshold_n=1000.0,
        window_s=DEFAULT_BREAK_WINDOW_S,
        timestep_substep_pairs=((0.002, 1), (0.001, 1), (0.0005, 1), (0.00025, 1)),
        regime=ContactRegime.STIFF_MEDIUM,
        sphere_radius_m=sphere_radius_m,
        repeat_count=repeat_count,
    )

    # Countermeasure comparison on the 0.002 s baseline vs 40x substep vs 40x substep + stiff vs swept TOI
    baseline_rows = [r for r in default_grid if r.public_timestep_s == 0.002 and r.substeps_per_tick == 1]
    substep_only_rows = [r for r in default_grid if r.public_timestep_s == 0.002 and r.substeps_per_tick == 40]
    substep_stiff_rows = [r for r in stiff_grid if r.public_timestep_s == 0.002 and r.substeps_per_tick == 40]

    safe_default = probe_safe_speed_limit(
        plate_thickness_m=0.010,
        public_timestep_s=0.002,
        substeps_per_tick=1,
        regime=ContactRegime.KINETRA_DEFAULT,
        sphere_radius_m=sphere_radius_m,
        phase_count=phase_count,
        seed=seed,
    )
    safe_stiff_substep = probe_safe_speed_limit(
        plate_thickness_m=0.010,
        public_timestep_s=0.002,
        substeps_per_tick=40,
        regime=ContactRegime.STIFF_HARD,
        sphere_radius_m=sphere_radius_m,
        phase_count=phase_count,
        seed=seed,
    )

    countermeasures = CountermeasureSummary(
        baseline_tunneled_cells=sum(1 for r in baseline_rows if r.tunneled_count > 0),
        baseline_total_cells=len(baseline_rows),
        substep_only_tunneled_cells=sum(1 for r in substep_only_rows if r.tunneled_count > 0),
        substep_plus_stiff_tunneled_cells=sum(1 for r in substep_stiff_rows if r.tunneled_count > 0),
        swept_toi_missed_cells=sum(1 for r in baseline_rows if r.swept_toi_detected_count < r.phase_count),
        safe_speed_limit_kinetra_default_m_s=safe_default,
        safe_speed_limit_stiff_substep_m_s=safe_stiff_substep,
        analytic_no_miss_formula="v * h <= (T + 2*r) / 2  (geometric no-miss necessary condition)",
        analytic_soft_stop_note=(
            "With MuJoCo critically-damped contact solref=(tau, 1), peak penetration scales as "
            "x_max ~ v * tau / e; stopping inside a plate of thickness T requires v * tau / e < T/2 + r "
            "(so default tau=0.02 s limits 10 mm plate + 25 mm sphere to ~4-5 m/s even with tiny h)."
        ),
    )

    wall_time = time.perf_counter() - t0
    return ImpactSpikeReport(
        seed=seed,
        sphere_radius_m=sphere_radius_m,
        reference_platform=default_grid[0].platform,
        wall_time_s=wall_time,
        default_regime_grid=default_grid,
        stiff_regime_grid=stiff_grid,
        free_plate_conservation=free_plate,
        break_stability_kinetra_default=break_default,
        break_stability_stiff=break_stiff,
        countermeasures=countermeasures,
    )


__all__ = [
    "DEFAULT_BREAK_WINDOW_S",
    "DEFAULT_MASSES_KG",
    "DEFAULT_PLATE_HALF_EXTENT_YZ_M",
    "DEFAULT_PLATE_MASS_KG",
    "DEFAULT_PUBLIC_TIMESTEPS_S",
    "DEFAULT_SPEEDS_M_S",
    "DEFAULT_SPHERE_RADIUS_M",
    "DEFAULT_SUBSTEP_COUNTS",
    "DEFAULT_THICKNESSES_M",
    "KINETRA_DEFAULT_CONDIM",
    "KINETRA_DEFAULT_SOLIMP",
    "KINETRA_DEFAULT_SOLREF",
    "SPIKE_NON_VERDICT_LABEL",
    "STIFF_SOLREF_HARD",
    "STIFF_SOLREF_MEDIUM",
    "BreakDeterminismRow",
    "BreakTimestepStabilityReport",
    "ContactRegime",
    "CountermeasureSummary",
    "FreePlateConservationRow",
    "ImpactSpikeReport",
    "SweptHit",
    "TunnelingCause",
    "TunnelingGridRow",
    "TunnelingPhaseTrial",
    "probe_safe_speed_limit",
    "required_substeps_for_no_geometric_miss",
    "run_cb02_impact_spike",
    "run_free_plate_conservation",
    "run_joint_break_stability",
    "run_single_impact_trial",
    "run_tunneling_grid",
    "swept_sphere_box_toi",
]
