"""Strict necessary-condition upper bounds for thruster designs (J-01b follow-up, issue #577).

    thruster_impulse_budget(model, seconds=None) -> ThrusterImpulseBudget
    thruster_necessary_screen(project, goal, *, bodies_directory=None, cache=None) -> ThrusterBoundScreen
    classify_thruster_infeasibility(project, goal, *, bodies_directory=None, cache=None) -> VerdictAsymmetry | None

Derives sound, closed-form upper bounds for thruster-propelled rigid-body assemblies directly from the
compiled engine model (`compile_thrust`, X-01c; `build_body_tree`, X-01a; `compile_drag`, W-03b) and the
planet constants loaded from `data/bodies/*.json` (`load_body`, W-01 / W-03a — zero hardcoded gravity or
liquid-density literals).

Why J-01b (`necessary.py`) left thruster designs `not_applicable` and how this module closes the gap:
1. **Velocity-dependent thrust work:** thrust power `F(t) · v_nozzle(t)` grows with velocity, so fixed
   energy caps (like battery capacity for motors) do not apply. Using Cauchy-Schwarz on the variable-mass
   rigid-body kinetic + potential energy `E(t) = K(t) + U(t)` yields an exact Bihari-LaSalle / Grönwall
   bound on `sqrt(2 E(t))`:
       d/dt sqrt(2 E(t)) <= sum_i F_i(t) * sqrt(1 / m_{b_i}(t) + r_i^2 / I_{min, b_i})
   where `I_{min, b_i}` is the smallest principal inertia of the dry body (removing propellant strictly
   decreases or preserves the inertia tensor in Loewner PSD order by Steiner's parallel-axis theorem),
   and `r_i = max_v |(p_i - v) x d_i|` is the maximum perpendicular moment arm from the thrust line to
   the convex hull of dry and tank COM vertices (exact `0` for axial thrust through the COM).
   Because flat ground contact (`z = 0`), passive joints, and lumped drag do non-positive work
   (`P_ground <= 0`, `P_drag <= 0`), this energy-momentum bound holds for **every** attitude, tipping,
   tumbling, or ground-bounce trajectory.
2. **Exact impulse & Tsiolkovsky delta-v:** each tank `k` supplies at most
   `J_k(T) = min(v_{e,max}(k) * m_{p,k}, sum_{i in k} F_{max,i} * T)` impulse and burns at most
   `dm_k(T) = min(m_{p,k}, sum_{i in k} (F_{max,i} / v_{e,i}) * T)` propellant. Ordering tanks by ascending
   `v_{e,max}(k)` (worst-case / most favorable burn order: low-v_e tanks burned at high mass, high-v_e
   tanks burned at low mass) yields the exact multi-tank Tsiolkovsky delta-v upper bound.
3. **1D vertical Goddard / gravity-loss reference:** for diagnostics and vertical-ascent analysis, the
   module also computes the exact optimal bang-coast vertical height with gravity loss:
       z_burn + v_b^2 / (2 g) = dv^2 / (2 g) - (v_e / mdot_max) * (m_lo * ln(m_lo / m_b) - (m_lo - m_b))
   where `m_lo = min(m_0, F_max / g)`. Because a body on flat ground with `dry_twr <= 1` can still tip
   or convert horizontal kinetic energy via ground contact, strict `INFEASIBLE_NECESSARY_CONDITION`
   certification never relies on the 1D vertical-only formula alone; it requires violating the full 3D
   energy-momentum / impulse / kinematic bounds (with an explicit conservative compliance & step-margin
   allowance so false negatives cannot occur).
4. **Horizontal reach with ground reaction + downforce + drag:** integrates the vertical momentum balance
   including downward thrust (`F_{T,z} >= -F_T`, covering downforce-assisted traction) and variable mass
   (`int_0^T m(t) v_z(t) dt <= m_0 * (z_{com,max} - z_0)`), evaluated at the favorable upper end of the
   planet's `ground_friction` distribution, and takes the tighter of the impulse-friction bound and the
   passive-ground energy-speed integral bound.
5. **Rotation with time limit:** bounds `|omega_b(t)| <= sqrt(2 E_max(t) / I_{min, b})` and integrates
   the exact piecewise-linear-then-capped envelope over `[0, T]`, covering both off-axis thrust torque
   and ground-contact tumbling torque.

When every soundness precondition holds (no motors, no pushing separators, no breakable joints, no terrain
props, no bound random project assumptions outside the evaluated set) and a goal condition strictly exceeds
the certified conservative upper bound, `thruster_necessary_screen` attaches a `CertifiedNecessaryProof`
compatible with `kinetra_judge.asymmetry.classify_verdict_asymmetry` (`INFEASIBLE_NECESSARY_CONDITION`).
"""

from __future__ import annotations

import math
from collections.abc import Callable
from enum import StrEnum
from pathlib import Path
from typing import Literal

import numpy as np
from kinetra_core import (
    Assumption,
    FixedDistribution,
    NormalDistribution,
    PartRole,
    Project,
    UniformDistribution,
    load_body,
)
from kinetra_engine.compiler import (
    Body,
    BodyTree,
    CompiledThruster,
    PropellantStore,
    ThrustModel,
    compile_drag,
    compile_drives,
    compile_thrust,
)
from kinetra_engine.compiler.bodytree import mv, rot, vadd, vsub
from kinetra_engine.parts import PartCache, separator_from_part
from pydantic import BaseModel, ConfigDict, Field

from .asymmetry import (
    CertifiedNecessaryProof,
    VerdictAsymmetry,
    VerdictCategory,
    classify_verdict_asymmetry,
)
from .goal import Goal, ReachCondition, RotationCondition, TimeLimitCondition
from .necessary import FRICTION_KEY, unapplied_label

# ----------------------------------------------------------------------------------------------------------------------
# Conservative certification margins (documented, never hidden; zero gravity or liquid-density literals)
# ----------------------------------------------------------------------------------------------------------------------

DEFAULT_CONTACT_PENETRATION_MARGIN_M: float = 0.05
"""Conservative soft-contact ground penetration allowance [m] added to initial potential energy `U_0`
when certifying `INFEASIBLE_NECESSARY_CONDITION` (covers compliant MuJoCo floor indentation at `z = 0`)."""

DEFAULT_DISCRETE_MARGIN_FRAC: float = 0.01
"""Conservative relative margin (1%) applied to the continuous upper bound before certifying
`INFEASIBLE_NECESSARY_CONDITION`, absorbing finite-timestep midpoint-mass integration and rounding."""

# ----------------------------------------------------------------------------------------------------------------------
# Korean disclosure labels (V1 honesty)
# ----------------------------------------------------------------------------------------------------------------------

THRUSTER_BOUND_SCREEN_LABEL = (
    "추력기 엄격 필요조건 상한(J-01b 후속): 가변질량 강체 에너지-운동량 상한, 치올콥스키 델타-V 상한, "
    "지면 반력·항력 충격량 상한을 data/bodies 행성 중력·마찰 분포의 유리한 끝에서 계산한다"
)
THRUSTER_CERTIFIED_MARGIN_LABEL = (
    "인증 상한(INFEASIBLE_NECESSARY_CONDITION)은 소프트 접촉 지면 파고듦 여유(0.05 m)와 "
    "이산 스텝 적분 여유(1%)를 연속 상한에 보수적으로 더한 뒤에만 발행하며, 통과는 가능의 증명이 아니다"
)
THRUSTER_GODDARD_NOTE_LABEL = (
    "1차원 수직 고다드·중력손실 고도는 참고 진단값이며, 지면 전복·반발 경로를 배제하지 않기 위해 "
    "불가능 증명(INFEASIBLE_NECESSARY_CONDITION)은 전방향 3차원 에너지-운동량·운동학 상한만 사용한다"
)
THRUSTER_GROUND_LABEL = (
    "지면은 z = 0 평면이며 지면 접촉·마찰·집중 항력은 계에 양의 일을 하지 않는 수동 외력으로 본다"
)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ThrusterBoundStatus(StrEnum):
    """Outcome of one strict necessary-condition check for a thruster design."""

    PASSED = "passed"
    """Requirement is within the sound upper bound (necessary condition not violated; proves nothing)."""

    INFEASIBLE = "infeasible"
    """Requirement strictly exceeds the certified conservative upper bound (sound impossibility proof)."""

    ANALYTICAL_EXCEEDED_UNCERTIFIED = "analytical_exceeded_uncertified"
    """Requirement exceeds the ideal continuous bound but sits inside the conservative certification
    margin or has uncertified side assumptions; NOT promoted to `INFEASIBLE_NECESSARY_CONDITION` (V1)."""

    NOT_APPLICABLE = "not_applicable"
    """The design or condition falls outside the provable model scope; no guessed bound is issued."""


class TankImpulseBudget(_Strict):
    """Sound propellant, impulse, and exhaust-velocity budget for one propellant tank."""

    tank_instance: str
    body: str
    thrusters: tuple[str, ...]
    initial_propellant_kg: float = Field(ge=0.0, allow_inf_nan=False)
    max_propellant_burned_kg: float = Field(ge=0.0, allow_inf_nan=False)
    max_exhaust_velocity_m_s: float = Field(gt=0.0, allow_inf_nan=False)
    peak_total_thrust_n: float = Field(ge=0.0, allow_inf_nan=False)
    max_mass_flow_kg_s: float = Field(ge=0.0, allow_inf_nan=False)
    fuel_limited_impulse_n_s: float = Field(ge=0.0, allow_inf_nan=False)
    time_limited_impulse_n_s: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    impulse_bound_n_s: float = Field(ge=0.0, allow_inf_nan=False)


class VerticalGravityLossSummary(_Strict):
    """Exact 1D vertical Tsiolkovsky + Goddard gravity-loss diagnostic (loaded from `data/bodies/*.json`).

    Reported for engineering transparency alongside the 3D sound bounds; never used alone to certify
    `INFEASIBLE_NECESSARY_CONDITION` when horizontal-to-vertical ground tumbling is possible.
    """

    planet: str
    gravity_m_s2: float = Field(gt=0.0, allow_inf_nan=False)
    wet_mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    min_mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    peak_total_thrust_n: float = Field(ge=0.0, allow_inf_nan=False)
    wet_twr: float = Field(ge=0.0, allow_inf_nan=False)
    dry_twr: float = Field(ge=0.0, allow_inf_nan=False)
    tsiolkovsky_delta_v_m_s: float = Field(ge=0.0, allow_inf_nan=False)
    impulsive_height_gain_m: float = Field(ge=0.0, allow_inf_nan=False)
    gravity_loss_m: float = Field(ge=0.0, allow_inf_nan=False)
    goddard_height_gain_m: float = Field(ge=0.0, allow_inf_nan=False)
    burn_time_s: float = Field(ge=0.0, allow_inf_nan=False)


class ThrusterImpulseBudget(_Strict):
    """Aggregate impulse, mass-ratio, and Tsiolkovsky delta-v upper bound of a compiled `ThrustModel`."""

    planet: str
    gravity_m_s2: float = Field(gt=0.0, allow_inf_nan=False)
    seconds: float | None = Field(default=None, gt=0.0, allow_inf_nan=False)
    dry_mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    initial_propellant_kg: float = Field(ge=0.0, allow_inf_nan=False)
    wet_mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    min_mass_kg: float = Field(gt=0.0, allow_inf_nan=False)
    max_propellant_burned_kg: float = Field(ge=0.0, allow_inf_nan=False)
    peak_total_thrust_n: float = Field(ge=0.0, allow_inf_nan=False)
    unmetered_thrusters: tuple[str, ...]
    unbounded_reason: str | None = None
    total_impulse_bound_n_s: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    tsiolkovsky_delta_v_m_s: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    tanks: tuple[TankImpulseBudget, ...]
    vertical_reference: VerticalGravityLossSummary | None = None


class ThrusterBoundCheck(_Strict):
    """One strict necessary-condition check on one goal condition."""

    name: Literal["thruster_height", "thruster_horizontal", "thruster_rotation"]
    kind: Literal["height", "horizontal", "rotation"]
    condition: str
    status: ThrusterBoundStatus
    required: float | None
    available: float | None
    certified_available: float | None
    nominal_available: float | None
    unit: str
    favorable: dict[str, float]
    reason_ko: str
    proof: CertifiedNecessaryProof | None = None


class ThrusterBoundScreen(_Strict):
    """Full thruster necessary-condition analysis for a project and goal.

    `verdict_category` is `VerdictCategory.INFEASIBLE_NECESSARY_CONDITION` if and only if at least one
    check produced a sound `CertifiedNecessaryProof`; otherwise `None` (simulation is still required).
    """

    planet: str
    gravity_m_s2: float = Field(gt=0.0, allow_inf_nan=False)
    verdict_category: Literal[VerdictCategory.INFEASIBLE_NECESSARY_CONDITION] | None = None
    certified_proof: CertifiedNecessaryProof | None = None
    budget: ThrusterImpulseBudget
    checks: tuple[ThrusterBoundCheck, ...]
    labels: tuple[str, ...]


# ----------------------------------------------------------------------------------------------------------------------
# Exact elementary physics primitives (pure functions, unit-testable against hand calculations)
# ----------------------------------------------------------------------------------------------------------------------


def tsiolkovsky_delta_v(m_wet: float, m_final: float, exhaust_velocity_m_s: float) -> float:
    """Exact Tsiolkovsky ideal delta-v [m/s]: `v_e * ln(m_wet / m_final)`.

    Requires `m_wet >= m_final > 0` and `exhaust_velocity_m_s > 0`.
    """
    if not (math.isfinite(m_wet) and math.isfinite(m_final) and math.isfinite(exhaust_velocity_m_s)):
        raise ValueError("tsiolkovsky_delta_v inputs must be finite")
    if m_final <= 0.0 or m_wet < m_final:
        raise ValueError(f"require m_wet >= m_final > 0, got m_wet={m_wet}, m_final={m_final}")
    if exhaust_velocity_m_s <= 0.0:
        raise ValueError(f"exhaust_velocity_m_s must be positive, got {exhaust_velocity_m_s}")
    if m_wet == m_final:
        return 0.0
    return exhaust_velocity_m_s * math.log(m_wet / m_final)


def _sqrt_inv_mass_plus_alpha_antideriv(m: float, alpha: float) -> float:
    """Exact antiderivative of `sqrt(1/m + alpha)` w.r.t. `m` for `m > 0`, `alpha >= 0`.

    At `alpha = 0`: `2 * sqrt(m)`.
    For `alpha > 0`: `sqrt(m * (1 + alpha * m)) + asinh(sqrt(alpha * m)) / sqrt(alpha)`.
    """
    if alpha <= 0.0:
        return 2.0 * math.sqrt(m)
    root_alpha = math.sqrt(alpha)
    return math.sqrt(m * (1.0 + alpha * m)) + math.asinh(root_alpha * math.sqrt(m)) / root_alpha


def energy_momentum_integral(m_before: float, m_after: float, alpha: float) -> float:
    """Exact integral `int_{m_after}^{m_before} sqrt(1/m + alpha) dm` [kg^(1/2)] for `m_before >= m_after > 0`."""
    if m_after <= 0.0 or m_before < m_after:
        raise ValueError(f"require m_before >= m_after > 0, got {m_before}, {m_after}")
    if m_before == m_after:
        return 0.0
    return _sqrt_inv_mass_plus_alpha_antideriv(m_before, alpha) - _sqrt_inv_mass_plus_alpha_antideriv(m_after, alpha)


def goddard_vertical_height_bound(
    *,
    m_wet: float,
    m_final: float,
    peak_thrust_n: float,
    exhaust_velocity_m_s: float,
    gravity_m_s2: float,
    seconds: float | None = None,
) -> tuple[float, float, float, float]:
    """Exact 1D optimal vertical ascent height gain [m] with Tsiolkovsky variable mass and gravity loss.

    Returns `(goddard_height_gain_m, impulsive_height_gain_m, gravity_loss_m, burn_time_s)`.

    In 1D vertical free ascent (no air drag, uniform `gravity_m_s2` loaded from `data/bodies/*.json`),
    maximum altitude is achieved by burning at peak thrust `peak_thrust_n` as soon as `TWR >= 1`
    (`m <= m_lo = min(m_wet, peak_thrust_n / g)`) and then coasting to apex:
    - If `peak_thrust_n <= m_final * g` (`dry_twr <= 1`), the rocket can never accelerate upward against
      gravity in 1D vertical flight: `goddard_height_gain_m = 0.0`.
    - Otherwise, burning from `m_lo` down to `m_b = max(m_final, m_lo - mdot_max * seconds)` over
      `t_b = (m_lo - m_b) / mdot_max` gives exact burnout height + coast height:
          z_burn = (v_e / mdot_max) * (m_lo - m_b - m_b * ln(m_lo / m_b)) - 0.5 * g * t_b^2
          v_b    = v_e * ln(m_lo / m_b) - g * t_b
          z_apex = z_burn + max(v_b, 0)^2 / (2 * g)   (clipped to `seconds` if a time limit cuts coasting).
    """
    if gravity_m_s2 <= 0.0:
        raise ValueError(f"gravity_m_s2 must be positive, got {gravity_m_s2}")
    if m_final <= 0.0 or m_wet < m_final:
        raise ValueError(f"require m_wet >= m_final > 0, got {m_wet}, {m_final}")
    if peak_thrust_n < 0.0 or exhaust_velocity_m_s <= 0.0:
        raise ValueError("peak_thrust_n must be >= 0 and exhaust_velocity_m_s > 0")

    dv_all = tsiolkovsky_delta_v(m_wet, m_final, exhaust_velocity_m_s)
    impulsive_h = (dv_all * dv_all) / (2.0 * gravity_m_s2)

    if peak_thrust_n <= 0.0 or m_wet == m_final:
        return 0.0, impulsive_h, impulsive_h, 0.0

    mdot_max = peak_thrust_n / exhaust_velocity_m_s
    # Liftoff can begin only once mass <= peak_thrust_n / g
    m_lo = min(m_wet, peak_thrust_n / gravity_m_s2)
    if m_lo <= m_final:
        return 0.0, impulsive_h, impulsive_h, 0.0

    dm_avail = m_lo - m_final
    t_burn_full = dm_avail / mdot_max
    if seconds is not None:
        t_burn = min(t_burn_full, seconds)
        m_b = m_lo - mdot_max * t_burn
    else:
        t_burn = t_burn_full
        m_b = m_final

    ln_ratio = math.log(m_lo / m_b) if m_b < m_lo else 0.0
    v_burnout = exhaust_velocity_m_s * ln_ratio - gravity_m_s2 * t_burn
    z_burn = (exhaust_velocity_m_s / mdot_max) * (m_lo - m_b - m_b * ln_ratio) - 0.5 * gravity_m_s2 * t_burn * t_burn
    z_burn = max(0.0, z_burn)

    if v_burnout > 0.0:
        t_coast_apex = v_burnout / gravity_m_s2
        if seconds is not None:
            t_coast = min(t_coast_apex, max(0.0, seconds - t_burn))
            z_coast = v_burnout * t_coast - 0.5 * gravity_m_s2 * t_coast * t_coast
        else:
            z_coast = (v_burnout * v_burnout) / (2.0 * gravity_m_s2)
    else:
        z_coast = 0.0

    z_total = max(0.0, z_burn + z_coast)
    gravity_loss = max(0.0, impulsive_h - z_total)
    return z_total, impulsive_h, gravity_loss, t_burn


def _trapezoid_capped_integral(y0: float, slope: float, y_cap: float, duration: float) -> float:
    """Exact integral `int_0^{duration} min(y0 + slope * t, y_cap) dt` for `y0 >= 0`, `slope >= 0`, `duration >= 0`."""
    if duration <= 0.0:
        return 0.0
    if y0 >= y_cap or slope <= 0.0:
        return min(y0, y_cap) * duration
    t_hit = (y_cap - y0) / slope
    if t_hit >= duration:
        return y0 * duration + 0.5 * slope * duration * duration
    return y0 * t_hit + 0.5 * slope * t_hit * t_hit + y_cap * (duration - t_hit)


# ----------------------------------------------------------------------------------------------------------------------
# Model inspection helpers (body geometry, inertia, assumptions)
# ----------------------------------------------------------------------------------------------------------------------


def _min_principal_inertia(inertia: tuple[float, float, float, float, float, float]) -> float:
    ixx, iyy, izz, ixy, ixz, iyz = inertia
    return float(np.linalg.eigvalsh(np.array([[ixx, ixy, ixz], [ixy, iyy, iyz], [ixz, iyz, izz]]))[0])


def _support(a: Assumption) -> tuple[float, ...]:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return (d.low, d.high)
    if isinstance(d, NormalDistribution):
        return (-math.inf if d.clip_low is None else d.clip_low, math.inf if d.clip_high is None else d.clip_high)
    return (a.value.value,)


def _has_random_bound_assumptions(project: Project) -> list[str]:
    """Return keys of project assumptions that have a typed binding AND a non-fixed distribution."""
    random_bound: list[str] = []
    for a in project.assumptions.assumptions:
        if a.binding is None:
            continue
        d = a.distribution
        if isinstance(d, FixedDistribution):
            continue
        if isinstance(d, UniformDistribution) and d.low == d.high:
            continue
        if isinstance(d, NormalDistribution) and d.std == 0.0:
            continue
        random_bound.append(a.key)
    return random_bound


def _body_world_frame(tree: BodyTree, body: Body) -> tuple[tuple[float, float, float], tuple]:
    ci = next(c for c in tree.instances if c.instance == body.id)
    return ci.position, rot(ci.orientation)


def _world_point(tree: BodyTree, body: Body, p: tuple[float, float, float]) -> tuple[float, float, float]:
    t, r = _body_world_frame(tree, body)
    return vadd(t, mv(r, p))


def _region_distance_xy(c: ReachCondition, p: tuple[float, float, float]) -> float:
    dx = max(c.region.min.x - p[0], 0.0, p[0] - c.region.max.x)
    dy = max(c.region.min.y - p[1], 0.0, p[1] - c.region.max.y)
    return math.hypot(dx, dy)


def _cross_norm(a: tuple[float, float, float], b: tuple[float, float, float]) -> float:
    cx = a[1] * b[2] - a[2] * b[1]
    cy = a[2] * b[0] - a[0] * b[2]
    cz = a[0] * b[1] - a[1] * b[0]
    return math.sqrt(cx * cx + cy * cy + cz * cz)


def _body_com_vertices(body: Body, stores: tuple[PropellantStore, ...]) -> tuple[tuple[float, float, float], ...]:
    """Convex-hull vertices of all possible body COM positions (body frame) as tanks drain in `[0, full]`.

    Since `c(m_p) = (m_dry * c_dry + sum_k m_{p,k} * c_k) / (m_dry + sum_k m_{p,k})` is a convex combination
    of `c_dry` and each tank centroid `c_k` on this body, any convex function of COM (such as Euclidean
    distance to a nozzle or reference origin) achieves its supremum at one of these vertices.
    """
    pts: list[tuple[float, float, float]] = [body.com]
    for s in stores:
        if s.body == body.id and s.supply.remaining > 0.0:
            pts.append(s.centroid)
    return tuple(pts)


def _max_distance_to_com_hull(
    point: tuple[float, float, float],
    body: Body,
    stores: tuple[PropellantStore, ...],
) -> float:
    return max(math.dist(point, v) for v in _body_com_vertices(body, stores))


def _max_thrust_moment_arm(
    position: tuple[float, float, float],
    direction: tuple[float, float, float],
    body: Body,
    stores: tuple[PropellantStore, ...],
) -> float:
    """Maximum perpendicular moment arm `|(position - c) x direction|` [m] over all tank fill states.

    Since `|(p - c) x d|` is convex in `c`, its supremum over the convex hull of `{c_dry, c_tank_1, ...}`
    is attained at a vertex. For axial thrust whose line of action passes through every COM vertex this is 0.
    """
    return max(_cross_norm(vsub(position, v), direction) for v in _body_com_vertices(body, stores))


def _reach_radius(
    tree: BodyTree,
    ref_body: Body,
    origin_world: tuple[float, float, float],
    stores: tuple[PropellantStore, ...],
    total_min_mass: float,
    body_max_mass: dict[str, float],
) -> float | str:
    """Upper bound [m] on distance from `ref_body`'s reference origin to the assembly's COM in any valid pose
    and any tank fill state. Returns a Korean reason string when unbounded (limitless slider or loose body)."""
    by_id = {b.id: b for b in tree.bodies}
    links: dict[str, list[tuple[str, tuple[float, float, float], float]]] = {b.id: [] for b in tree.bodies}
    for b in tree.bodies:
        if b.parent is None:
            continue
        j = b.joint
        travel = 0.0
        if j.kind.value == "slider":
            if j.range is None:
                return "한계가 없는 슬라이더가 있어 기준점과 무게중심의 거리가 묶이지 않는다"
            travel = max(abs(j.range[0]), abs(j.range[1]))
        anchor = _world_point(tree, b, j.pos)
        links[b.id].append((b.parent, anchor, travel))
        links[b.parent].append((b.id, anchor, travel))

    # For each body b, find the max chain distance from origin_world through joint anchors to any vertex of b's COM hull
    rho: dict[str, float] = {}
    stack = [(ref_body.id, origin_world, 0.0)]
    seen = {ref_body.id}
    while stack:
        bid, point, length = stack.pop()
        b = by_id[bid]
        body_max_com_dist = max(math.dist(point, _world_point(tree, b, v)) for v in _body_com_vertices(b, stores))
        rho[bid] = length + body_max_com_dist
        for other, anchor, travel in links[bid]:
            if other not in seen:
                seen.add(other)
                stack.append((other, anchor, length + math.dist(point, anchor) + travel))

    loose = [b.id for b in tree.bodies if b.id not in rho]
    if loose:
        return f"결합 사슬로 이어지지 않은 몸({', '.join(loose)})이 있어 기준점과 무게중심의 거리가 묶이지 않는다"

    if len(tree.bodies) == 1:
        return rho[ref_body.id]

    return min(
        max(rho.values()),
        math.fsum(body_max_mass[b.id] * rho[b.id] for b in tree.bodies) / total_min_mass,
    )


# ----------------------------------------------------------------------------------------------------------------------
# Impulse & Tsiolkovsky budget
# ----------------------------------------------------------------------------------------------------------------------


def _peak_thrust(th: CompiledThruster) -> float:
    return max(th.thruster.thrusts)


def thruster_impulse_budget(
    model: ThrustModel,
    seconds: float | None = None,
    *,
    bodies_directory: Path | None = None,
) -> ThrusterImpulseBudget:
    """Compute the sound propellant, impulse, and Tsiolkovsky delta-v upper bound of a compiled `ThrustModel`.

    Planet gravity `g` is always loaded from `data/bodies/<planet>.json` via `load_body`.
    """
    if seconds is not None and not (math.isfinite(seconds) and seconds > 0.0):
        raise ValueError(f"seconds must be positive and finite, got {seconds}")

    planet_id = model.tree.planet.planet
    planet_body = load_body(planet_id, directory=bodies_directory)
    g = float(planet_body.gravity.value)

    dry_mass = math.fsum(b.mass for b in model.tree.bodies)
    init_propellant = math.fsum(s.supply.remaining for s in model.stores)
    wet_mass = dry_mass + init_propellant

    unmetered = tuple(th.actuator for th in model.thrusters if th.supply is None)

    tanks: list[TankImpulseBudget] = []
    for store in model.stores:
        users = tuple(th for th in model.thrusters if th.supply == store.instance)
        if not users:
            continue
        m_p = float(store.supply.remaining)
        v_e_max = max(th.thruster.exhaust_velocity for th in users)
        f_peak_sum = math.fsum(_peak_thrust(th) for th in users)
        mdot_max_sum = math.fsum(_peak_thrust(th) / th.thruster.exhaust_velocity for th in users)
        fuel_imp = v_e_max * m_p
        if seconds is not None:
            time_imp: float | None = f_peak_sum * seconds
            imp_bound = min(fuel_imp, time_imp)
            dm_max = min(m_p, mdot_max_sum * seconds)
        else:
            time_imp = None
            imp_bound = fuel_imp
            dm_max = m_p
        tanks.append(
            TankImpulseBudget(
                tank_instance=store.instance,
                body=store.body,
                thrusters=tuple(th.actuator for th in users),
                initial_propellant_kg=m_p,
                max_propellant_burned_kg=dm_max,
                max_exhaust_velocity_m_s=v_e_max,
                peak_total_thrust_n=f_peak_sum,
                max_mass_flow_kg_s=mdot_max_sum,
                fuel_limited_impulse_n_s=fuel_imp,
                time_limited_impulse_n_s=time_imp,
                impulse_bound_n_s=imp_bound,
            )
        )

    peak_total_thrust = math.fsum(_peak_thrust(th) for th in model.thrusters)
    max_burned = math.fsum(t.max_propellant_burned_kg for t in tanks)
    min_mass = max(dry_mass, wet_mass - max_burned)

    if unmetered and seconds is None:
        return ThrusterImpulseBudget(
            planet=planet_id,
            gravity_m_s2=g,
            seconds=seconds,
            dry_mass_kg=dry_mass,
            initial_propellant_kg=init_propellant,
            wet_mass_kg=wet_mass,
            min_mass_kg=min_mass,
            max_propellant_burned_kg=max_burned,
            peak_total_thrust_n=peak_total_thrust,
            unmetered_thrusters=unmetered,
            unbounded_reason=(
                f"탱크가 연결되지 않은 추력기({', '.join(unmetered)})는 시간 한도가 없으면 "
                "충격량과 델타-V 상한이 묶이지 않는다"
            ),
            total_impulse_bound_n_s=None,
            tsiolkovsky_delta_v_m_s=None,
            tanks=tuple(tanks),
            vertical_reference=None,
        )

    unmetered_imp = (
        math.fsum(_peak_thrust(th) * seconds for th in model.thrusters if th.supply is None)
        if seconds is not None
        else 0.0
    )
    metered_imp = math.fsum(t.impulse_bound_n_s for t in tanks)
    total_imp = metered_imp + unmetered_imp

    # Exact favorable-order multi-tank Tsiolkovsky delta-v: burn ascending by v_{e,max}(k)
    m_cur = wet_mass
    dv_metered = 0.0
    for tk in sorted(tanks, key=lambda t: t.max_exhaust_velocity_m_s):
        dm = tk.max_propellant_burned_kg
        if dm <= 0.0:
            continue
        m_next = max(dry_mass, m_cur - dm)
        dv_from_mass = tsiolkovsky_delta_v(m_cur, m_next, tk.max_exhaust_velocity_m_s)
        dv_from_imp = tk.impulse_bound_n_s / m_next
        dv_metered += min(dv_from_mass, dv_from_imp)
        m_cur = m_next
    dv_total = min(dv_metered + (unmetered_imp / min_mass), total_imp / min_mass)

    # 1D Goddard vertical gravity-loss reference (for diagnostics)
    v_e_eff = (
        max(th.thruster.exhaust_velocity for th in model.thrusters)
        if model.thrusters
        else 1.0
    )
    if model.thrusters and not unmetered and max_burned > 0.0:
        z_god, z_imp, z_loss, t_b = goddard_vertical_height_bound(
            m_wet=wet_mass,
            m_final=min_mass,
            peak_thrust_n=peak_total_thrust,
            exhaust_velocity_m_s=v_e_eff,
            gravity_m_s2=g,
            seconds=seconds,
        )
        vert_ref: VerticalGravityLossSummary | None = VerticalGravityLossSummary(
            planet=planet_id,
            gravity_m_s2=g,
            wet_mass_kg=wet_mass,
            min_mass_kg=min_mass,
            peak_total_thrust_n=peak_total_thrust,
            wet_twr=peak_total_thrust / (wet_mass * g),
            dry_twr=peak_total_thrust / (min_mass * g),
            tsiolkovsky_delta_v_m_s=dv_total,
            impulsive_height_gain_m=z_imp,
            gravity_loss_m=z_loss,
            goddard_height_gain_m=z_god,
            burn_time_s=t_b,
        )
    elif model.thrusters:
        vert_ref = VerticalGravityLossSummary(
            planet=planet_id,
            gravity_m_s2=g,
            wet_mass_kg=wet_mass,
            min_mass_kg=min_mass,
            peak_total_thrust_n=peak_total_thrust,
            wet_twr=peak_total_thrust / (wet_mass * g),
            dry_twr=peak_total_thrust / (min_mass * g),
            tsiolkovsky_delta_v_m_s=dv_total,
            impulsive_height_gain_m=(dv_total * dv_total) / (2.0 * g),
            gravity_loss_m=0.0,
            goddard_height_gain_m=(dv_total * dv_total) / (2.0 * g),
            burn_time_s=seconds or 0.0,
        )
    else:
        vert_ref = None

    return ThrusterImpulseBudget(
        planet=planet_id,
        gravity_m_s2=g,
        seconds=seconds,
        dry_mass_kg=dry_mass,
        initial_propellant_kg=init_propellant,
        wet_mass_kg=wet_mass,
        min_mass_kg=min_mass,
        max_propellant_burned_kg=max_burned,
        peak_total_thrust_n=peak_total_thrust,
        unmetered_thrusters=unmetered,
        unbounded_reason=None,
        total_impulse_bound_n_s=total_imp,
        tsiolkovsky_delta_v_m_s=dv_total,
        tanks=tuple(tanks),
        vertical_reference=vert_ref,
    )


# ----------------------------------------------------------------------------------------------------------------------
# Internal compiled design context for strict thruster checks
# ----------------------------------------------------------------------------------------------------------------------


class _ThrusterDesign:
    """Precomputed compiled state for strict thruster necessary-condition bounds."""

    def __init__(
        self,
        project: Project,
        *,
        bodies_directory: Path | None = None,
        cache: PartCache | None = None,
    ) -> None:
        self.project = project
        self.bodies_directory = bodies_directory
        self.model: ThrustModel = compile_thrust(project, cache=cache)
        self.tree: BodyTree = self.model.tree
        # Always load planet constants through data/bodies loader (W-01 / W-03a)
        planet_body = load_body(self.tree.planet.planet, directory=bodies_directory)
        self.planet = planet_body.id
        self.g = float(planet_body.gravity.value)
        self.density = float(planet_body.atmosphere_density.value)
        self.friction: Assumption = planet_body.ground_friction

        self.instances = {ci.instance: ci for ci in self.tree.instances}
        design = self.tree.design
        parts = {p.id: p for p in design.parts}

        self.drives = compile_drives(self.tree)
        self.motors = self.drives.motors
        self.separators = [i.id for i in design.instances if parts[i.part].role is PartRole.SEPARATOR]
        self.pushing_separators = [
            i.id
            for i in design.instances
            if parts[i.part].role is PartRole.SEPARATOR
            and separator_from_part(parts[i.part], {p.name: p for p in i.parameters}).impulse.value > 0.0
        ]
        self.breakable = [j.id for j in design.joints if j.break_threshold is not None]
        self.terrain = bool(project.world.terrain_props)
        self.random_bound_assumptions = _has_random_bound_assumptions(project)
        self.drag_area = {b.body: b.area for b in compile_drag(self.tree).bodies}

        # Per-body initial wet mass, dry mass, dry min principal inertia, initial world COM, initial potential energy
        init_prop_map = {s.instance: s.supply.remaining for s in self.model.stores}
        self.body_dry_mass: dict[str, float] = {}
        self.body_wet_mass: dict[str, float] = {}
        self.body_min_inertia: dict[str, float] = {}
        self.body_init_com_world: dict[str, tuple[float, float, float]] = {}
        self.body_potential_0: dict[str, float] = {}
        for b in self.tree.bodies:
            m_wet, com_local, _ = self.model.mass_of(b.id, init_prop_map)
            com_world = _world_point(self.tree, b, com_local)
            self.body_dry_mass[b.id] = b.mass
            self.body_wet_mass[b.id] = m_wet
            self.body_min_inertia[b.id] = _min_principal_inertia(b.inertia)
            self.body_init_com_world[b.id] = com_world
            self.body_potential_0[b.id] = m_wet * self.g * max(0.0, com_world[2])

        self.total_wet_mass = math.fsum(self.body_wet_mass.values())
        self.total_dry_mass = math.fsum(self.body_dry_mass.values())
        self.total_potential_0 = math.fsum(self.body_potential_0.values())
        self.total_init_com_world = tuple(
            math.fsum(self.body_wet_mass[b.id] * self.body_init_com_world[b.id][k] for b in self.tree.bodies)
            / self.total_wet_mass
            for k in range(3)
        )

        # Per-thruster perpendicular moment arm bound & rotational coupling alpha_i = r_i^2 / I_{min, b_i}
        self.thruster_lever_arm: dict[str, float] = {}
        self.thruster_alpha: dict[str, float] = {}
        for th in self.model.thrusters:
            b = self.tree.body(th.body)
            r_max = _max_thrust_moment_arm(th.position, th.direction, b, self.model.stores)
            self.thruster_lever_arm[th.actuator] = r_max
            self.thruster_alpha[th.actuator] = (r_max * r_max) / self.body_min_inertia[th.body]

    def body_min_mass_for_budget(self, budget: ThrusterImpulseBudget) -> dict[str, float]:
        burned_on_body: dict[str, float] = {b.id: 0.0 for b in self.tree.bodies}
        for tk in budget.tanks:
            burned_on_body[tk.body] += tk.max_propellant_burned_kg
        return {
            b.id: max(self.body_dry_mass[b.id], self.body_wet_mass[b.id] - burned_on_body[b.id])
            for b in self.tree.bodies
        }

    def applicability_blocker(self, budget: ThrusterImpulseBudget, *, require_no_separators: bool = False) -> str | None:
        if not self.model.thrusters:
            return "설계에 추력기 액추에이터가 없어 추력기 필요조건 상한을 적용하지 않는다"
        if self.motors:
            motor_ids = ", ".join(m.actuator for m in self.motors)
            return f"모터({motor_ids})가 함께 있어 순수 추력기 필요조건 상한으로 묶지 못한다"
        if self.pushing_separators:
            return f"분리 충격량이 있는 분리기({', '.join(self.pushing_separators)})가 있어 추력기 상한으로 묶지 못한다"
        if self.breakable:
            return f"끊어질 수 있는 결합({', '.join(self.breakable)})이 있어 목표 몸과 질량 구성이 달라질 수 있으므로 묶지 못한다"
        if require_no_separators and self.separators:
            return f"분리기({', '.join(self.separators)})가 있어 조각 분리 후 기준점과 무게중심의 거리가 묶이지 않는다"
        if self.terrain:
            return "지형 소품이 있어 평면 지면(z = 0) 수동 접촉 가정이 성립하지 않아 묶지 못한다"
        if budget.unbounded_reason is not None:
            return budget.unbounded_reason
        return None

    def energy_momentum_increment(
        self,
        budget: ThrusterImpulseBudget,
        body_min_mass: dict[str, float],
    ) -> tuple[float, float]:
        """Return `(delta_s_total, s_dot_max)` for the Bihari-LaSalle bound on `sqrt(2 E(t))`:
            sqrt(2 E(t)) <= min(sqrt(2 U_0) + s_dot_max * t, sqrt(2 U_0) + delta_s_total).

        Exact per-tank integration when all thrusters on tank `k` sit on tank `k`'s body; conservative
        `J_k * sqrt(1/m_{b_i,min} + alpha_i)` when a thruster draws from a tank on another body.
        """
        by_tank: dict[str, list[CompiledThruster]] = {}
        for th in self.model.thrusters:
            if th.supply is not None:
                by_tank.setdefault(th.supply, []).append(th)

        body_cur_mass = dict(self.body_wet_mass)
        delta_s = 0.0

        def _tank_sort_key(tk: TankImpulseBudget) -> float:
            users = by_tank.get(tk.tank_instance, [])
            if not users:
                return 0.0
            alpha_max = max(self.thruster_alpha[th.actuator] for th in users)
            return tk.max_exhaust_velocity_m_s * math.sqrt(1.0 + alpha_max * body_cur_mass[tk.body])

        for tk in sorted(budget.tanks, key=_tank_sort_key):
            users = by_tank.get(tk.tank_instance, [])
            if not users:
                continue
            same_body = all(th.body == tk.body for th in users)
            max_coeff_at_min = max(
                math.sqrt(1.0 / body_min_mass[th.body] + self.thruster_alpha[th.actuator]) for th in users
            )
            imp_bound_ds = tk.impulse_bound_n_s * max_coeff_at_min
            if same_body and tk.max_propellant_burned_kg > 0.0:
                alpha_max = max(self.thruster_alpha[th.actuator] for th in users)
                m_before = body_cur_mass[tk.body]
                m_after = max(body_min_mass[tk.body], m_before - tk.max_propellant_burned_kg)
                exact_ds = tk.max_exhaust_velocity_m_s * energy_momentum_integral(m_before, m_after, alpha_max)
                delta_s += min(exact_ds, imp_bound_ds)
                body_cur_mass[tk.body] = m_after
            else:
                delta_s += imp_bound_ds

        if budget.seconds is not None:
            for th in self.model.thrusters:
                if th.supply is None:
                    coeff = math.sqrt(1.0 / body_min_mass[th.body] + self.thruster_alpha[th.actuator])
                    delta_s += _peak_thrust(th) * budget.seconds * coeff

        s_dot_max = math.fsum(
            _peak_thrust(th) * math.sqrt(1.0 / body_min_mass[th.body] + self.thruster_alpha[th.actuator])
            for th in self.model.thrusters
        )
        return delta_s, s_dot_max


# ----------------------------------------------------------------------------------------------------------------------
# Check constructors & certification helper
# ----------------------------------------------------------------------------------------------------------------------


def _build_certified_proof(
    *,
    proof_id: str,
    theorem_ko: str,
    evidence_ko: str,
    required_value: float,
    upper_bound_value: float,
    unit: str,
    planet: str,
    gravity_m_s2: float,
    extra_assumptions: tuple[str, ...] = (),
) -> CertifiedNecessaryProof:
    assumptions = (
        f"행성 {planet}의 중력 g = {gravity_m_s2:.6g} m/s^2 및 지면 마찰 분포를 data/bodies/{planet}.json에서 읽었다",
        "평면 지면(z = 0) 접촉·마찰·집중 항력은 계에 양의 일을 하지 않는 수동 외력이다",
        "추력기는 X-01c/B-03c 모델의 최대 추력·추진제 유량·탱크 잔량 제약을 따른다",
        (
            f"소프트 접촉 파고듦 여유({DEFAULT_CONTACT_PENETRATION_MARGIN_M:g} m)와 "
            f"이산 스텝 적분 여유({DEFAULT_DISCRETE_MARGIN_FRAC * 100.0:g}%)를 보수적으로 더한 인증 상한이다"
        ),
        *extra_assumptions,
    )
    return CertifiedNecessaryProof(
        proof_id=proof_id,
        theorem_ko=theorem_ko,
        evidence_ko=evidence_ko,
        required_value=required_value,
        upper_bound_value=upper_bound_value,
        unit=unit,
        assumptions_ko=assumptions,
    )


def _evaluate_bound(
    *,
    name: Literal["thruster_height", "thruster_horizontal", "thruster_rotation"],
    kind: Literal["height", "horizontal", "rotation"],
    condition_id: str,
    required: float,
    available: float,
    certified_available: float,
    nominal_available: float | None,
    unit: str,
    favorable: dict[str, float],
    can_certify: bool,
    uncertifiable_reason: str | None,
    pass_reason_ko: str,
    uncertified_reason_ko: str,
    infeasible_reason_ko: str,
    proof_factory: Callable[[], CertifiedNecessaryProof],
) -> ThrusterBoundCheck:
    if required <= available:
        return ThrusterBoundCheck(
            name=name,
            kind=kind,
            condition=condition_id,
            status=ThrusterBoundStatus.PASSED,
            required=required,
            available=available,
            certified_available=certified_available,
            nominal_available=nominal_available,
            unit=unit,
            favorable=favorable,
            reason_ko=pass_reason_ko,
            proof=None,
        )
    if can_certify and required > certified_available:
        proof = proof_factory()
        return ThrusterBoundCheck(
            name=name,
            kind=kind,
            condition=condition_id,
            status=ThrusterBoundStatus.INFEASIBLE,
            required=required,
            available=available,
            certified_available=certified_available,
            nominal_available=nominal_available,
            unit=unit,
            favorable=favorable,
            reason_ko=infeasible_reason_ko,
            proof=proof,
        )
    suffix = f" ({uncertifiable_reason})" if uncertifiable_reason else ""
    return ThrusterBoundCheck(
        name=name,
        kind=kind,
        condition=condition_id,
        status=ThrusterBoundStatus.ANALYTICAL_EXCEEDED_UNCERTIFIED,
        required=required,
        available=available,
        certified_available=certified_available,
        nominal_available=nominal_available,
        unit=unit,
        favorable=favorable,
        reason_ko=f"{uncertified_reason_ko}{suffix}",
        proof=None,
    )


def _na_check(
    name: Literal["thruster_height", "thruster_horizontal", "thruster_rotation"],
    kind: Literal["height", "horizontal", "rotation"],
    condition_id: str,
    unit: str,
    reason_ko: str,
) -> ThrusterBoundCheck:
    return ThrusterBoundCheck(
        name=name,
        kind=kind,
        condition=condition_id,
        status=ThrusterBoundStatus.NOT_APPLICABLE,
        required=None,
        available=None,
        certified_available=None,
        nominal_available=None,
        unit=unit,
        favorable={},
        reason_ko=reason_ko,
        proof=None,
    )


# ----------------------------------------------------------------------------------------------------------------------
# Individual strict checks
# ----------------------------------------------------------------------------------------------------------------------


def _check_thruster_height(
    c: ReachCondition,
    d: _ThrusterDesign,
    budget: ThrusterImpulseBudget,
    seconds: float | None,
    *,
    contact_margin_m: float,
    discrete_margin_frac: float,
) -> ThrusterBoundCheck:
    if c.instance not in d.instances:
        raise ValueError(f"condition {c.id!r} names instance {c.instance!r}, which is not in the design")
    blocker = d.applicability_blocker(budget, require_no_separators=False)
    if blocker is not None:
        return _na_check("thruster_height", "height", c.id, "m", blocker)

    body = d.tree.body_of(c.instance)
    if any(i in d.separators for i in body.instances):
        return _na_check(
            "thruster_height",
            "height",
            c.id,
            "m",
            "목표 몸에 분리기가 있어 분리 뒤 기준 인스턴스와 질량 구성을 단일 강체 상한으로 묶지 못한다",
        )

    body_min_mass = d.body_min_mass_for_budget(budget)
    delta_s, s_dot_max = d.energy_momentum_increment(budget, body_min_mass)
    m_target_min = body_min_mass[body.id]
    ref_origin_local = (0.0, 0.0, 0.0)  # body frame origin IS the smallest-id instance origin (X-01a / J-02a)
    d_ref = _max_distance_to_com_hull(ref_origin_local, body, d.model.stores)
    z0_target = d.body_init_com_world[body.id][2]

    def _height_bound(u0: float, margin_scale: float) -> float:
        s0 = math.sqrt(2.0 * u0)
        s_max = s0 + delta_s
        e_max = 0.5 * s_max * s_max
        z_energy = e_max / (m_target_min * d.g) + d_ref
        if seconds is not None:
            disp_kin = _trapezoid_capped_integral(s0, s_dot_max, s_max, seconds) / math.sqrt(m_target_min)
            z_kin = z0_target + disp_kin + d_ref
            raw = min(z_energy, z_kin)
        else:
            raw = z_energy
        return raw * margin_scale

    available = _height_bound(d.total_potential_0, 1.0)
    u0_certified = d.total_potential_0 + d.total_wet_mass * d.g * contact_margin_m
    certified_available = _height_bound(u0_certified, 1.0 + discrete_margin_frac)
    required = float(c.region.min.z)

    can_certify = not d.random_bound_assumptions
    uncert_reason = (
        f"분포가 있는 바인딩 가정({', '.join(d.random_bound_assumptions)})의 끝값을 반영하지 않았다"
        if d.random_bound_assumptions
        else None
    )

    return _evaluate_bound(
        name="thruster_height",
        kind="height",
        condition_id=c.id,
        required=required,
        available=available,
        certified_available=certified_available,
        nominal_available=available,
        unit="m",
        favorable={},
        can_certify=can_certify,
        uncertifiable_reason=uncert_reason,
        pass_reason_ko=(
            f"기준 인스턴스 {body.id}의 목표 고도({required:.4g} m)가 가변질량 에너지-운동량·운동학 상한"
            f"({available:.4g} m) 안이다(통과가 가능을 증명하지는 않는다)"
        ),
        uncertified_reason_ko=(
            f"기준 인스턴스 {body.id}의 목표 고도({required:.4g} m)가 이상 연속 상한({available:.4g} m)을 넘지만 "
            f"보수적 인증 상한({certified_available:.4g} m)을 넘지 못해 불가능 증명으로 승격하지 않았다"
        ),
        infeasible_reason_ko=(
            f"기준 인스턴스 {body.id}의 목표 고도({required:.4g} m)가 가변질량 에너지-운동량·운동학 인증 상한"
            f"({certified_available:.4g} m)을 엄격히 초과한다(INFEASIBLE_NECESSARY_CONDITION)"
        ),
        proof_factory=lambda: _build_certified_proof(
            proof_id=f"thruster_height:{c.id}",
            theorem_ko=(
                "가변질량 강체 에너지-운동량 상한(Bihari-LaSalle)과 평면 지면 수동 접촉 정리에 의해 "
                "어떤 제어 스케줄과 자세 경로로도 목표 고도에 도달할 수 없다"
            ),
            evidence_ko=(
                f"조건 '{c.id}'의 요구 고도 {required:.6g} m > 인증 상한 {certified_available:.6g} m "
                f"(이상 연속 상한 {available:.6g} m, 델타-V 상한 {budget.tsiolkovsky_delta_v_m_s:.6g} m/s, "
                f"행성 {d.planet} g = {d.g:.6g} m/s^2)"
            ),
            required_value=required,
            upper_bound_value=certified_available,
            unit="m",
            planet=d.planet,
            gravity_m_s2=d.g,
        ),
    )


def _check_thruster_horizontal(
    c: ReachCondition,
    d: _ThrusterDesign,
    budget: ThrusterImpulseBudget,
    seconds: float,
    *,
    contact_margin_m: float,
    discrete_margin_frac: float,
) -> ThrusterBoundCheck:
    if c.instance not in d.instances:
        raise ValueError(f"condition {c.id!r} names instance {c.instance!r}, which is not in the design")
    blocker = d.applicability_blocker(budget, require_no_separators=True)
    if blocker is not None:
        return _na_check("thruster_horizontal", "horizontal", c.id, "m", blocker)

    body = d.tree.body_of(c.instance)
    body_min_mass = d.body_min_mass_for_budget(budget)
    origin_world = d.instances[body.id].position
    radius = _reach_radius(d.tree, body, origin_world, d.model.stores, budget.min_mass_kg, d.body_wet_mass)
    if isinstance(radius, str):
        return _na_check("thruster_horizontal", "horizontal", c.id, "m", radius)

    required = max(0.0, _region_distance_xy(c, d.total_init_com_world) - radius)
    delta_s, s_dot_max = d.energy_momentum_increment(budget, body_min_mass)
    assert budget.total_impulse_bound_n_s is not None and budget.tsiolkovsky_delta_v_m_s is not None
    j_total = budget.total_impulse_bound_n_s
    dv_total = budget.tsiolkovsky_delta_v_m_s
    m_wet = budget.wet_mass_kg
    m_min = budget.min_mass_kg
    dm_total = budget.max_propellant_burned_kg
    z0_com = d.total_init_com_world[2]

    def _horizontal_bound(mu: float, u0: float, margin_scale: float) -> float:
        s0 = math.sqrt(2.0 * u0)
        s_max = s0 + delta_s
        e_max = 0.5 * s_max * s_max
        # Sound energy-speed bound (holds even for mu = inf because flat-ground friction does <= 0 work)
        disp_energy = _trapezoid_capped_integral(s0, s_dot_max, s_max, seconds) / math.sqrt(m_min)

        if math.isinf(mu):
            return disp_energy * margin_scale

        # Sound momentum-friction-downforce-drag bound:
        # m_min * |v_xy(t)| <= m_min * dv_thrust(t) + mu * int_0^t N_z + K_drag * t
        v_max = s_max / math.sqrt(m_min)
        z_com_max = e_max / (m_min * d.g)
        k_drag = math.fsum(d.density * d.drag_area[b.id] * e_max / body_min_mass[b.id] for b in d.tree.bodies)

        disp_thrust = _trapezoid_capped_integral(0.0, budget.peak_total_thrust_n / m_min, dv_total, seconds)
        int_j = _trapezoid_capped_integral(0.0, budget.peak_total_thrust_n, j_total, seconds)
        normal_double_int = (
            0.5 * m_wet * d.g * seconds * seconds
            + m_wet * max(0.0, z_com_max - z0_com)
            + dm_total * v_max * seconds
            + int_j
            + 0.5 * k_drag * seconds * seconds
        )
        disp_impulse = disp_thrust + (mu * normal_double_int + 0.5 * k_drag * seconds * seconds) / m_min
        return min(disp_energy, disp_impulse) * margin_scale

    ends = [mu for mu in _support(d.friction) if mu >= 0.0]
    mu_nom = float(d.friction.value.value)
    mu_fav = max(ends, key=lambda mu: (_horizontal_bound(mu, d.total_potential_0, 1.0), mu))

    available = _horizontal_bound(mu_fav, d.total_potential_0, 1.0)
    nominal_available = _horizontal_bound(mu_nom, d.total_potential_0, 1.0)
    u0_certified = d.total_potential_0 + m_wet * d.g * contact_margin_m
    certified_available = _horizontal_bound(mu_fav, u0_certified, 1.0 + discrete_margin_frac)

    can_certify = not d.random_bound_assumptions
    uncert_reason = (
        f"분포가 있는 바인딩 가정({', '.join(d.random_bound_assumptions)})의 끝값을 반영하지 않았다"
        if d.random_bound_assumptions
        else None
    )

    return _evaluate_bound(
        name="thruster_horizontal",
        kind="horizontal",
        condition_id=c.id,
        required=required,
        available=available,
        certified_available=certified_available,
        nominal_available=nominal_available,
        unit="m",
        favorable={FRICTION_KEY: mu_fav},
        can_certify=can_certify,
        uncertifiable_reason=uncert_reason,
        pass_reason_ko=(
            f"시간 한도({seconds:g} s) 내 수평 이동 요구량({required:.4g} m)이 지면 마찰 유리한 끝"
            f"(mu={mu_fav:.4g})에서의 추력·마찰·에너지 상한({available:.4g} m) 안이다"
        ),
        uncertified_reason_ko=(
            f"시간 한도({seconds:g} s) 내 수평 이동 요구량({required:.4g} m)이 이상 연속 상한({available:.4g} m)을 넘지만 "
            f"보수적 인증 상한({certified_available:.4g} m)을 넘지 못해 불가능 증명으로 승격하지 않았다"
        ),
        infeasible_reason_ko=(
            f"시간 한도({seconds:g} s) 내 수평 이동 요구량({required:.4g} m)이 지면 마찰 유리한 끝"
            f"(mu={mu_fav:.4g})에서의 인증 상한({certified_available:.4g} m)을 엄격히 초과한다(INFEASIBLE_NECESSARY_CONDITION)"
        ),
        proof_factory=lambda: _build_certified_proof(
            proof_id=f"thruster_horizontal:{c.id}",
            theorem_ko=(
                "가변질량 추력 충격량·하향력 포함 지면 마찰 상한 및 수동 지면 에너지-속도 상한에 의해 "
                "시간 한도 내에 목표 수평 영역에 도달할 수 없다"
            ),
            evidence_ko=(
                f"조건 '{c.id}'의 수평 요구 이동 {required:.6g} m > 인증 상한 {certified_available:.6g} m "
                f"(유리한 끝 mu={mu_fav:.4g} 이상 상한 {available:.6g} m, 명목 mu={mu_nom:.4g} 상한 "
                f"{nominal_available:.6g} m, 시간 한도 {seconds:g} s, 행성 {d.planet} g = {d.g:.6g} m/s^2)"
            ),
            required_value=required,
            upper_bound_value=certified_available,
            unit="m",
            planet=d.planet,
            gravity_m_s2=d.g,
            extra_assumptions=(
                f"행성 지면 마찰 가정({FRICTION_KEY})을 분포 지지의 유리한 끝 mu = {mu_fav:.4g}에서 평가했다",
            ),
        ),
    )


def _check_thruster_rotation(
    c: RotationCondition,
    d: _ThrusterDesign,
    budget: ThrusterImpulseBudget,
    seconds: float,
    *,
    contact_margin_m: float,
    discrete_margin_frac: float,
) -> ThrusterBoundCheck:
    if c.instance not in d.instances:
        raise ValueError(f"condition {c.id!r} names instance {c.instance!r}, which is not in the design")
    blocker = d.applicability_blocker(budget, require_no_separators=False)
    if blocker is not None:
        return _na_check("thruster_rotation", "rotation", c.id, "deg", blocker)

    body = d.tree.body_of(c.instance)
    if any(i in d.separators for i in body.instances):
        return _na_check(
            "thruster_rotation",
            "rotation",
            c.id,
            "deg",
            "목표 몸에 분리기가 있어 분리 뒤 관성 모멘트를 단일 강체 상한으로 묶지 못한다",
        )

    body_min_mass = d.body_min_mass_for_budget(budget)
    delta_s, s_dot_max = d.energy_momentum_increment(budget, body_min_mass)
    i_min = d.body_min_inertia[body.id]

    def _rotation_bound_deg(u0: float, margin_scale: float) -> float:
        s0 = math.sqrt(2.0 * u0)
        s_max = s0 + delta_s
        rad = _trapezoid_capped_integral(s0, s_dot_max, s_max, seconds) / math.sqrt(i_min)
        return math.degrees(rad) * margin_scale

    available = _rotation_bound_deg(d.total_potential_0, 1.0)
    u0_certified = d.total_potential_0 + d.total_wet_mass * d.g * contact_margin_m
    certified_available = _rotation_bound_deg(u0_certified, 1.0 + discrete_margin_frac)
    required = float(c.angle_deg)

    can_certify = not d.random_bound_assumptions
    uncert_reason = (
        f"분포가 있는 바인딩 가정({', '.join(d.random_bound_assumptions)})의 끝값을 반영하지 않았다"
        if d.random_bound_assumptions
        else None
    )

    return _evaluate_bound(
        name="thruster_rotation",
        kind="rotation",
        condition_id=c.id,
        required=required,
        available=available,
        certified_available=certified_available,
        nominal_available=available,
        unit="deg",
        favorable={},
        can_certify=can_certify,
        uncertifiable_reason=uncert_reason,
        pass_reason_ko=(
            f"시간 한도({seconds:g} s) 내 회전 목표({required:.4g} deg)가 가변질량 회전 에너지 상한"
            f"({available:.4g} deg) 안이다"
        ),
        uncertified_reason_ko=(
            f"시간 한도({seconds:g} s) 내 회전 목표({required:.4g} deg)가 이상 연속 상한({available:.4g} deg)을 넘지만 "
            f"보수적 인증 상한({certified_available:.4g} deg)을 넘지 못해 불가능 증명으로 승격하지 않았다"
        ),
        infeasible_reason_ko=(
            f"시간 한도({seconds:g} s) 내 회전 목표({required:.4g} deg)가 건조 최소 주관성모멘트 기준 인증 상한"
            f"({certified_available:.4g} deg)을 엄격히 초과한다(INFEASIBLE_NECESSARY_CONDITION)"
        ),
        proof_factory=lambda: _build_certified_proof(
            proof_id=f"thruster_rotation:{c.id}",
            theorem_ko=(
                "가변질량 에너지-운동량 상한과 슈타이너 평행축 정리(추진제 소모 시 관성 텐서 단조 감소: "
                "I(t) >= I_dry)에 의해 시간 한도 내에 목표 회전 각도에 도달할 수 없다"
            ),
            evidence_ko=(
                f"조건 '{c.id}'의 요구 회전 {required:.6g} deg > 인증 상한 {certified_available:.6g} deg "
                f"(이상 연속 상한 {available:.6g} deg, 최소 주관성 {i_min:.6g} kg*m^2, 시간 한도 {seconds:g} s)"
            ),
            required_value=required,
            upper_bound_value=certified_available,
            unit="deg",
            planet=d.planet,
            gravity_m_s2=d.g,
        ),
    )


# ----------------------------------------------------------------------------------------------------------------------
# Public entry points
# ----------------------------------------------------------------------------------------------------------------------


def thruster_necessary_screen(
    project: Project,
    goal: Goal,
    *,
    bodies_directory: Path | None = None,
    cache: PartCache | None = None,
    contact_penetration_margin_m: float = DEFAULT_CONTACT_PENETRATION_MARGIN_M,
    discrete_margin_frac: float = DEFAULT_DISCRETE_MARGIN_FRAC,
) -> ThrusterBoundScreen:
    """Run all strict thruster necessary-condition bounds for `project` against `goal`.

    - Loads planet gravity `g`, atmosphere density, and `ground_friction` strictly from `data/bodies/*.json`.
    - Raises `CompileError` / `ProjectIncomplete` when the project does not compile, and `ValueError` when
      a goal condition names an instance absent from the design.
    - Sets `verdict_category = VerdictCategory.INFEASIBLE_NECESSARY_CONDITION` and attaches
      `certified_proof` if and only if at least one sound necessary-condition check is strictly violated
      beyond the conservative certification margin.
    """
    if not (math.isfinite(contact_penetration_margin_m) and contact_penetration_margin_m >= 0.0):
        raise ValueError(f"contact_penetration_margin_m must be finite and >= 0, got {contact_penetration_margin_m}")
    if not (math.isfinite(discrete_margin_frac) and discrete_margin_frac >= 0.0):
        raise ValueError(f"discrete_margin_frac must be finite and >= 0, got {discrete_margin_frac}")

    d = _ThrusterDesign(project, bodies_directory=bodies_directory, cache=cache)
    limit = next((c.seconds for c in goal.conditions if isinstance(c, TimeLimitCondition)), None)
    budget = thruster_impulse_budget(d.model, seconds=limit, bodies_directory=bodies_directory)

    checks: list[ThrusterBoundCheck] = []
    for c in goal.conditions:
        if isinstance(c, ReachCondition):
            checks.append(
                _check_thruster_height(
                    c,
                    d,
                    budget,
                    limit,
                    contact_margin_m=contact_penetration_margin_m,
                    discrete_margin_frac=discrete_margin_frac,
                )
            )
            if limit is not None:
                checks.append(
                    _check_thruster_horizontal(
                        c,
                        d,
                        budget,
                        limit,
                        contact_margin_m=contact_penetration_margin_m,
                        discrete_margin_frac=discrete_margin_frac,
                    )
                )
        elif isinstance(c, RotationCondition) and limit is not None:
            checks.append(
                _check_thruster_rotation(
                    c,
                    d,
                    budget,
                    limit,
                    contact_margin_m=contact_penetration_margin_m,
                    discrete_margin_frac=discrete_margin_frac,
                )
            )

    infeasible_check = next(
        (chk for chk in checks if chk.status is ThrusterBoundStatus.INFEASIBLE and chk.proof is not None),
        None,
    )
    verdict_category = (
        VerdictCategory.INFEASIBLE_NECESSARY_CONDITION if infeasible_check is not None else None
    )
    certified_proof = infeasible_check.proof if infeasible_check is not None else None

    labels = [
        THRUSTER_BOUND_SCREEN_LABEL,
        THRUSTER_CERTIFIED_MARGIN_LABEL,
        THRUSTER_GODDARD_NOTE_LABEL,
        THRUSTER_GROUND_LABEL,
        *(unapplied_label(a.key) for a in project.assumptions.assumptions if a.binding is None),
    ]
    return ThrusterBoundScreen(
        planet=d.planet,
        gravity_m_s2=d.g,
        verdict_category=verdict_category,
        certified_proof=certified_proof,
        budget=budget,
        checks=tuple(checks),
        labels=tuple(labels),
    )


def classify_thruster_infeasibility(
    project: Project,
    goal: Goal,
    *,
    bodies_directory: Path | None = None,
    cache: PartCache | None = None,
) -> VerdictAsymmetry | None:
    """Return a J-01d `VerdictAsymmetry` (`INFEASIBLE_NECESSARY_CONDITION`) when `thruster_necessary_screen`
    produces a sound `CertifiedNecessaryProof`, or `None` when simulation is still required."""
    screen = thruster_necessary_screen(project, goal, bodies_directory=bodies_directory, cache=cache)
    if screen.certified_proof is None:
        return None
    return classify_verdict_asymmetry(certified_proof=screen.certified_proof)


__all__ = [
    "DEFAULT_CONTACT_PENETRATION_MARGIN_M",
    "DEFAULT_DISCRETE_MARGIN_FRAC",
    "THRUSTER_BOUND_SCREEN_LABEL",
    "THRUSTER_CERTIFIED_MARGIN_LABEL",
    "THRUSTER_GODDARD_NOTE_LABEL",
    "THRUSTER_GROUND_LABEL",
    "TankImpulseBudget",
    "ThrusterBoundCheck",
    "ThrusterBoundScreen",
    "ThrusterBoundStatus",
    "ThrusterImpulseBudget",
    "VerticalGravityLossSummary",
    "classify_thruster_infeasibility",
    "energy_momentum_integral",
    "goddard_vertical_height_bound",
    "thruster_impulse_budget",
    "thruster_necessary_screen",
    "tsiolkovsky_delta_v",
]
