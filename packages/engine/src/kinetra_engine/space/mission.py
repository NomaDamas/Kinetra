"""Spaceflight mission layer: gravity-turn ascent, orbital elements, Hohmann transfer,
orbit-insertion evaluation, and per-stage delta-v deficit diagnostics (SP-04, issue #806).

Reuses SP-01 (`kinetra_engine.space.dynamics`) and SP-02 (`kinetra_engine.space.vehicle`)
directly — no duplicate gravity, drag, thrust, or RK4 physics.

Key capabilities:
- **Atmospheric ceiling from data**: `atmosphere_ceiling_m(planet)` derives the orbital
  entry threshold strictly from the planet's `data/bodies/*.json` surface density and
  scale height (`rho(h) <= RHO_ATMOSPHERE_CEILING_KG_M3`), yielding 0 m on vacuum Moon
  and physically grounded thresholds on Earth (~124 km) and Mars (~96 km), with explicit
  V5 badge/source provenance.
- **Classical orbital elements from 3D PCI state**: `orbital_elements_from_state(state, planet)`
  extracts `(a, e, i, Omega, omega, nu, periapsis_r, apoapsis_r, periapsis_alt, apoapsis_alt,
  period, specific_energy, specific_angular_momentum, regime)` with full degenerate-orbit
  handling (equatorial, circular, parabolic/hyperbolic).
- **Gravity-turn ascent**: `PitchProgram` + `simulate_ascent(vehicle, planet, pitch_program, ...)`
  integrates variable-mass ascent through SP-01's `accel` + `rk4_step` across exact SP-02
  burn, stage-separation, and fairing-jettison boundaries, with optional thrust/mass/drag
  uncertainty multipliers for Monte Carlo sampling.
- **Orbit-insertion evaluation & stage delta-v failure report**: `evaluate_orbit_insertion`
  checks `periapsis_altitude > atmosphere_ceiling` (and optional target periapsis/apoapsis
  requirements) and builds a structured `StageDeltaVDeficitReport` identifying which stage
  ran short of Δv (including liftoff TWR deficiency, per-stage ideal vs. realized Δv,
  gravity/drag losses, and exact deficit attribution).
- **Hohmann transfer**: `compute_hohmann_transfer(planet, r1_m, r2_m)` computes the exact
  analytic two-impulse Δv₁, Δv₂, Δv_total, transfer semi-major axis, eccentricity, and
  half-period time of flight; `execute_hohmann_transfer(...)` applies both burns and
  propagates the transfer arc via SP-01 RK4.
- **V1 honesty**: Single-run mission outputs are explicitly marked `run_kind = "preview"`,
  `is_verdict = False`, and carry `"1회 실행. 판정이 아닙니다"` — verdicts come only from
  Monte Carlo in `kinetra_judge.space_mission`.
- **CB-03 non-weapon safety line**: Rejects weapon/missile/launcher/guidance/warhead/chemistry
  identifiers via SP-01 `reject_weapon_name` and SP-02 `check_non_weapon_text` with zero
  bypass flags and zero code shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Literal

from kinetra_core import Badge, Quantity, Source, Unit

from .dynamics import (
    MODEL_GRADE as DYNAMICS_MODEL_GRADE,
    SPACE_DYNAMICS_APPROXIMATION_LABELS,
    SPACE_DYNAMICS_OUT_OF_MODEL,
    BadgedValue,
    DragConfig,
    PlanetModel,
    SolarRadiationPressureConfig,
    State,
    Vec3,
    WeaponNameRejectedError,
    accel,
    atmosphere_density,
    circular_orbit_speed,
    drag_force,
    reject_weapon_name,
    rk4_step,
    specific_angular_momentum,
    specific_mechanical_energy,
)
from .vehicle import (
    VEHICLE_ASSUMPTIONS,
    VEHICLE_OUT_OF_SCOPE,
    DeltaVReport,
    SpaceSafetyLineError,
    Stage,
    Vehicle,
    check_non_weapon_text,
    delta_v_tsiolkovsky,
)

# ---------------------------------------------------------------------------
# Constants, honesty disclosures (V1 / V5), and atmosphere-ceiling derivation
# ---------------------------------------------------------------------------

MISSION_MODEL_GRADE: str = "L1"
MISSION_MODEL_GRADE_LABEL: str = "3자유도 점질량 중력턴 상승·궤도 진입·호만 전이 임무 시뮬레이션 (SP-04)"

PREVIEW_NOT_VERDICT_LABEL: str = "1회 실행. 판정이 아닙니다"
"""Mandatory V1 notice attached to every single-run mission preview."""

# Reference rarefied-atmosphere threshold [kg/m^3] where aerodynamic drag becomes negligible
# for orbital persistence in the SP-01 isothermal exponential model:
#   h_ceil = H * ln(rho_0 / RHO_ATMOSPHERE_CEILING_KG_M3)
# Derived from `data/bodies/*.json` surface density rho_0 and planet scale height H:
#   - Earth (rho_0=1.217, H=8500 m)  -> ~124.2 km (above 100 km Karman line, near LEO drag boundary)
#   - Mars  (rho_0=0.016, H=11100 m) -> ~114.1 km (Mars entry interface ~125 km, orbital ~100-120 km)
#   - Moon  (rho_0=0.0,   H=0 m)     -> 0.0 m (vacuum body: any periapsis > R_eq clears the surface)
RHO_ATMOSPHERE_CEILING_KG_M3: Quantity = Quantity(
    value=5.5e-7,
    unit=Unit.KG_PER_M3,
    badge=Badge.DEFAULT,
    source=Source(
        ref=(
            "SP-04 orbital atmosphere-ceiling modelling threshold rho_ceil = 5.5e-7 kg/m^3 "
            "applied to SP-01 isothermal exponential atmosphere rho(h) = rho_0 * exp(-h/H) "
            "using rho_0 from data/bodies/*.json. Yields ~124 km on Earth, ~114 km on Mars, "
            "and 0 m on vacuum Moon."
        ),
        locator="SP-04 atmosphere_ceiling_m",
    ),
)

SPACE_MISSION_APPROXIMATION_LABELS: tuple[str, ...] = (
    *SPACE_DYNAMICS_APPROXIMATION_LABELS,
    *VEHICLE_ASSUMPTIONS,
    "근사: 피치 프로그램 기반 개루프 중력턴 상승(폐루프 유도·받음각 공력 모멘트 미포함)",
    "근사: 호만 전이 기동은 근점·원점 순간 속도 변화(impulsive Δv)로 적용 후 SP-01 RK4로 전이 호를 적분한다",
    "근사: 대기 상한 고도는 data/bodies/*.json의 표면 밀도와 등온 지수 대기 척도고도에서 산출한 임계 밀도 기준이다",
)

SPACE_MISSION_OUT_OF_MODEL: tuple[str, ...] = (
    *SPACE_DYNAMICS_OUT_OF_MODEL,
    *VEHICLE_OUT_OF_SCOPE,
    "유한 연소 손실이 포함된 전이 궤도 연소(현재 호만 전이는 순간 Δv 후 RK4 전파)",
    "행성 자전·발사장 위도 최적화 및 폐루프 Q-가이던스 / PEG 유도 알고리즘",
    "열차폐·공력가열(재진입) 및 동압 구조 파괴 한계(Max-Q 파손)",
    "비행종단·요격·표적 유도 등 무기/군사 임무 (CB-03 안전선 범위 밖)",
)


class SpaceMissionError(ValueError):
    """Invalid space mission configuration or numerical state."""


def _validate_mission_name(name: str, *, field: str = "mission_name") -> str:
    """Enforce both SP-01 and SP-02 CB-03 non-weapon safety guards with zero bypass."""
    if not isinstance(name, str) or not name.strip():
        raise SpaceMissionError(f"{field} must be a non-empty string")
    reject_weapon_name(name, field=field)
    check_non_weapon_text(name, location=f"space.mission:{field}")
    return name


def _check_finite(value: float, name: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise SpaceMissionError(f"{name} must be a finite number, got {value!r}")
    f = float(value)
    if not math.isfinite(f):
        raise SpaceMissionError(f"{name} must be finite, got {value!r}")
    return f


def _check_positive(value: float, name: str) -> float:
    f = _check_finite(value, name)
    if f <= 0.0:
        raise SpaceMissionError(f"{name} must be > 0, got {f}")
    return f


def _check_non_negative(value: float, name: str) -> float:
    f = _check_finite(value, name)
    if f < 0.0:
        raise SpaceMissionError(f"{name} must be >= 0, got {f}")
    return f


def _vec_dot(a: Vec3, b: Vec3) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]


def _vec_cross(a: Vec3, b: Vec3) -> Vec3:
    return (
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    )


def _vec_norm(v: Vec3) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _vec_unit(v: Vec3) -> Vec3:
    n = _vec_norm(v)
    if n <= 0.0:
        raise SpaceMissionError("cannot normalize zero vector")
    return (v[0] / n, v[1] / n, v[2] / n)


# ---------------------------------------------------------------------------
# Atmosphere ceiling derived strictly from planet data
# ---------------------------------------------------------------------------


def atmosphere_ceiling_m(
    planet: PlanetModel,
    *,
    density_threshold_kg_m3: float | None = None,
) -> BadgedValue:
    """Derive the orbital atmosphere ceiling altitude [m] from ``planet`` data.

    Uses ``rho_0`` loaded from ``data/bodies/{id}.json`` and ``planet.scale_height_m``:
    - If ``planet.surface_density_kg_m3 <= 0`` or ``planet.scale_height_m <= 0`` (e.g. Moon):
      returns ``0.0`` m (vacuum body; any positive periapsis altitude clears the surface).
    - Otherwise solves ``rho_0 * exp(-h / H) = rho_ceil`` for ``h = max(0, H * ln(rho_0 / rho_ceil))``.
    """
    rho_ceil = (
        RHO_ATMOSPHERE_CEILING_KG_M3.value
        if density_threshold_kg_m3 is None
        else _check_positive(density_threshold_kg_m3, "density_threshold_kg_m3")
    )
    rho0 = planet.surface_density_kg_m3
    scale_h = planet.scale_height_m
    if rho0 <= 0.0 or scale_h <= 0.0:
        return BadgedValue(
            value=0.0,
            unit="m",
            badge=planet.surface_density_badge,
            source=(
                f"data/bodies/{planet.body_id}.json atmosphere_density={rho0} kg/m^3 "
                "(vacuum body: atmosphere ceiling = 0 m)"
            ),
        )
    if rho0 <= rho_ceil:
        h_ceil = 0.0
    else:
        h_ceil = scale_h * math.log(rho0 / rho_ceil)
    badge = Badge.ESTIMATE if planet.surface_density_badge is Badge.ESTIMATE else Badge.DEFAULT
    return BadgedValue(
        value=h_ceil,
        unit="m",
        badge=badge,
        source=(
            f"derived from data/bodies/{planet.body_id}.json rho_0={rho0:.6g} kg/m^3, "
            f"H={scale_h:.6g} m at rho_ceil={rho_ceil:.3e} kg/m^3"
        ),
    )


# ---------------------------------------------------------------------------
# Classical orbital elements from 3D PCI Cartesian state
# ---------------------------------------------------------------------------


class OrbitRegime(StrEnum):
    """Classification of a two-body conic orbit from Cartesian state."""

    ELLIPTIC = "elliptic"
    CIRCULAR = "circular"
    PARABOLIC = "parabolic"
    HYPERBOLIC = "hyperbolic"
    SUBORBITAL_RADIAL = "suborbital_radial"


@dataclass(frozen=True)
class OrbitalElements:
    """Classical Keplerian orbital elements derived from a 3D PCI ``State`` around ``PlanetModel``.

    All angles are in radians in ``[0, 2*pi)`` (inclination in ``[0, pi]``); distances in meters;
    specific energy in J/kg; specific angular momentum in m^2/s.
    """

    planet_id: str
    regime: OrbitRegime
    semi_major_axis_m: float  # inf for parabolic; negative for hyperbolic
    eccentricity: float
    inclination_rad: float
    raan_rad: float  # 0.0 convention for strictly equatorial orbits
    arg_periapsis_rad: float  # 0.0 convention for circular/equatorial orbits
    true_anomaly_rad: float
    periapsis_radius_m: float
    apoapsis_radius_m: float | None  # None for parabolic/hyperbolic escape
    periapsis_altitude_m: float
    apoapsis_altitude_m: float | None
    period_s: float | None  # None for parabolic/hyperbolic escape
    specific_energy_j_kg: float
    specific_angular_momentum_m2_s: float
    radius_m: float
    speed_m_s: float
    altitude_m: float
    badge: Badge = Badge.SIM
    source: str = "space.mission.orbital_elements_from_state"

    @property
    def is_bound(self) -> bool:
        return self.regime in (OrbitRegime.ELLIPTIC, OrbitRegime.CIRCULAR)

    def badged_summary(self) -> dict[str, BadgedValue]:
        out: dict[str, BadgedValue] = {
            "semi_major_axis_m": BadgedValue(self.semi_major_axis_m, "m", self.badge, self.source),
            "eccentricity": BadgedValue(self.eccentricity, "1", self.badge, self.source),
            "inclination_rad": BadgedValue(self.inclination_rad, "rad", self.badge, self.source),
            "raan_rad": BadgedValue(self.raan_rad, "rad", self.badge, self.source),
            "arg_periapsis_rad": BadgedValue(self.arg_periapsis_rad, "rad", self.badge, self.source),
            "true_anomaly_rad": BadgedValue(self.true_anomaly_rad, "rad", self.badge, self.source),
            "periapsis_altitude_m": BadgedValue(self.periapsis_altitude_m, "m", self.badge, self.source),
            "specific_energy_j_kg": BadgedValue(self.specific_energy_j_kg, "J/kg", self.badge, self.source),
        }
        if self.apoapsis_altitude_m is not None:
            out["apoapsis_altitude_m"] = BadgedValue(self.apoapsis_altitude_m, "m", self.badge, self.source)
        if self.period_s is not None:
            out["period_s"] = BadgedValue(self.period_s, "s", self.badge, self.source)
        return out


def orbital_elements_from_state(state: State, planet: PlanetModel) -> OrbitalElements:
    """Compute classical two-body osculating orbital elements from PCI Cartesian ``state``."""
    mu = planet.mu
    req = planet.equatorial_radius_m
    r_vec = state.r
    v_vec = state.v
    r = _vec_norm(r_vec)
    v = _vec_norm(v_vec)
    if r <= 0.0:
        raise SpaceMissionError("position magnitude |r| must be > 0")

    h_vec = specific_angular_momentum(state)
    h = _vec_norm(h_vec)
    eps = specific_mechanical_energy(state, planet, include_j2=False).value
    r_dot_v = _vec_dot(r_vec, v_vec)

    # Eccentricity vector: e_vec = ((v^2 - mu/r)*r - (r.v)*v) / mu
    c1 = (v * v - mu / r) / mu
    c2 = r_dot_v / mu
    e_vec: Vec3 = (
        c1 * r_vec[0] - c2 * v_vec[0],
        c1 * r_vec[1] - c2 * v_vec[1],
        c1 * r_vec[2] - c2 * v_vec[2],
    )
    e = _vec_norm(e_vec)

    # Semi-major axis & regime
    energy_scale = mu / r
    if h <= 1e-9 * math.sqrt(mu * r):
        # Strictly radial trajectory (no angular momentum -> collides with center)
        regime = OrbitRegime.SUBORBITAL_RADIAL
        a = -mu / (2.0 * eps) if abs(eps) > 1e-12 * energy_scale else float("inf")
        rp = 0.0
        ra: float | None = (2.0 * a) if (eps < 0.0 and math.isfinite(a)) else None
        period: float | None = None
        inc = 0.0
        raan = 0.0
        argp = 0.0
        nu = 0.0 if r_dot_v >= 0.0 else math.pi
        return OrbitalElements(
            planet_id=planet.body_id,
            regime=regime,
            semi_major_axis_m=a,
            eccentricity=e,
            inclination_rad=inc,
            raan_rad=raan,
            arg_periapsis_rad=argp,
            true_anomaly_rad=nu,
            periapsis_radius_m=rp,
            apoapsis_radius_m=ra,
            periapsis_altitude_m=rp - req,
            apoapsis_altitude_m=None if ra is None else ra - req,
            period_s=period,
            specific_energy_j_kg=eps,
            specific_angular_momentum_m2_s=h,
            radius_m=r,
            speed_m_s=v,
            altitude_m=r - req,
        )

    if abs(eps) <= 1e-12 * energy_scale:
        regime = OrbitRegime.PARABOLIC
        a = float("inf")
        p_latus = (h * h) / mu
        rp = 0.5 * p_latus
        ra = None
        period = None
    elif eps < 0.0:
        a = -mu / (2.0 * eps)
        regime = OrbitRegime.CIRCULAR if e < 1e-7 else OrbitRegime.ELLIPTIC
        rp = a * (1.0 - e)
        ra = a * (1.0 + e)
        period = 2.0 * math.pi * math.sqrt((a**3) / mu)
    else:
        a = -mu / (2.0 * eps)  # negative for hyperbolic
        regime = OrbitRegime.HYPERBOLIC
        rp = a * (1.0 - e)  # positive since a < 0 and e > 1
        ra = None
        period = None

    # Inclination i in [0, pi]
    cos_i = max(-1.0, min(1.0, h_vec[2] / h))
    inc = math.acos(cos_i)

    # Node vector n = k x h = (-hy, hx, 0)
    n_vec: Vec3 = (-h_vec[1], h_vec[0], 0.0)
    n_norm = math.sqrt(n_vec[0] * n_vec[0] + n_vec[1] * n_vec[1])
    equatorial = n_norm <= 1e-10 * h
    circular = e <= 1e-10

    if equatorial:
        raan = 0.0
    else:
        raan = math.atan2(n_vec[1], n_vec[0]) % (2.0 * math.pi)

    if circular:
        argp = 0.0
        if equatorial:
            # True longitude from +X
            nu = math.atan2(r_vec[1], r_vec[0]) % (2.0 * math.pi)
            if h_vec[2] < 0.0:
                nu = (2.0 * math.pi - nu) % (2.0 * math.pi)
        else:
            # Argument of latitude u from ascending node
            cos_u = max(-1.0, min(1.0, _vec_dot(n_vec, r_vec) / (n_norm * r)))
            u = math.acos(cos_u)
            if r_vec[2] < 0.0:
                u = 2.0 * math.pi - u
            nu = u % (2.0 * math.pi)
    else:
        if equatorial:
            argp = math.atan2(e_vec[1], e_vec[0]) % (2.0 * math.pi)
            if h_vec[2] < 0.0:
                argp = (2.0 * math.pi - argp) % (2.0 * math.pi)
        else:
            cos_w = max(-1.0, min(1.0, _vec_dot(n_vec, e_vec) / (n_norm * e)))
            w = math.acos(cos_w)
            if e_vec[2] < 0.0:
                w = 2.0 * math.pi - w
            argp = w % (2.0 * math.pi)

        cos_nu = max(-1.0, min(1.0, _vec_dot(e_vec, r_vec) / (e * r)))
        nu = math.acos(cos_nu)
        if r_dot_v < 0.0:
            nu = 2.0 * math.pi - nu
        nu = nu % (2.0 * math.pi)

    return OrbitalElements(
        planet_id=planet.body_id,
        regime=regime,
        semi_major_axis_m=a,
        eccentricity=e,
        inclination_rad=inc,
        raan_rad=raan,
        arg_periapsis_rad=argp,
        true_anomaly_rad=nu,
        periapsis_radius_m=rp,
        apoapsis_radius_m=ra,
        periapsis_altitude_m=rp - req,
        apoapsis_altitude_m=None if ra is None else ra - req,
        period_s=period,
        specific_energy_j_kg=eps,
        specific_angular_momentum_m2_s=h,
        radius_m=r,
        speed_m_s=v,
        altitude_m=r - req,
    )


# ---------------------------------------------------------------------------
# Gravity-turn ascent pitch program & simulation (SP-01 + SP-02)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PitchProgram:
    """Open-loop gravity-turn pitch profile for orbital ascent.

    Flight-path pitch angle ``gamma(h)`` is measured from the local horizontal:
      - ``pi/2`` (90 deg): strictly vertical ascent (local radial ``r_hat``)
      - ``0``    (0 deg):  strictly horizontal (local east/prograde ``t_hat``)

    Profile phases:
      1. **Vertical rise**: for ``t < vertical_hold_s`` or ``altitude < turn_start_altitude_m``,
         thrust points strictly radially outward (``gamma = pi/2``) to clear the pad / dense air.
      2. **Gravity-turn pitch-over**: over ``[turn_start_altitude_m, turn_end_altitude_m]``,
         pitch transitions smoothly from ``pi/2 - kick_angle_rad`` down to ``final_pitch_rad``
         using a power law ``frac = ((h - h_start) / (h_end - h_start)) ** turn_exponent``.
      3. **Horizontal / orbital-insertion acceleration**: for ``h >= turn_end_altitude_m``,
         pitch holds ``final_pitch_rad`` (default ``0.0`` rad = local horizontal, optionally
         blended toward inertial prograde when ``follow_prograde_after_turn=True`` and radial
         velocity is positive).

    Optional ``target_apoapsis_altitude_m`` enables realistic two-phase insertion:
      - Once instantaneous osculating apoapsis reaches ``target_apoapsis_altitude_m`` (and
        current altitude is above ``turn_start_altitude_m``), the upper stage can coast to
        apoapsis and execute a circularization burn using its remaining propellant budget,
        provided ``circularize_at_apoapsis=True``.
    """

    turn_start_altitude_m: float = 1_000.0
    turn_end_altitude_m: float = 120_000.0
    kick_angle_rad: float = math.radians(3.0)
    final_pitch_rad: float = 0.0
    turn_exponent: float = 0.7
    vertical_hold_s: float = 5.0
    launch_azimuth_rad: float = math.radians(90.0)  # 90 deg = due East (+Y at equator (R_eq,0,0))
    launch_latitude_rad: float = 0.0
    include_planet_rotation: bool = True
    circularize_at_apoapsis: bool = True
    target_apoapsis_altitude_m: float | None = None
    badge: Badge = Badge.DECLARED

    def __post_init__(self) -> None:
        h0 = _check_non_negative(self.turn_start_altitude_m, "turn_start_altitude_m")
        h1 = _check_positive(self.turn_end_altitude_m, "turn_end_altitude_m")
        if h1 <= h0:
            raise SpaceMissionError(
                f"turn_end_altitude_m ({h1}) must be > turn_start_altitude_m ({h0})"
            )
        kick = _check_non_negative(self.kick_angle_rad, "kick_angle_rad")
        if kick >= 0.5 * math.pi:
            raise SpaceMissionError(f"kick_angle_rad must be in [0, pi/2), got {kick}")
        final = _check_finite(self.final_pitch_rad, "final_pitch_rad")
        if not (-0.25 * math.pi <= final <= 0.5 * math.pi):
            raise SpaceMissionError(f"final_pitch_rad must be in [-pi/4, pi/2], got {final}")
        exp = _check_positive(self.turn_exponent, "turn_exponent")
        _check_non_negative(self.vertical_hold_s, "vertical_hold_s")
        _check_finite(self.launch_azimuth_rad, "launch_azimuth_rad")
        lat = _check_finite(self.launch_latitude_rad, "launch_latitude_rad")
        if not (-0.5 * math.pi <= lat <= 0.5 * math.pi):
            raise SpaceMissionError(f"launch_latitude_rad must be in [-pi/2, pi/2], got {lat}")
        if self.target_apoapsis_altitude_m is not None:
            _check_positive(self.target_apoapsis_altitude_m, "target_apoapsis_altitude_m")
        object.__setattr__(self, "turn_exponent", exp)

    def pitch_from_horizontal_rad(self, altitude_m: float, t_s: float) -> float:
        """Pitch angle above local horizontal [rad] at given altitude [m] and mission elapsed time [s]."""
        if t_s < self.vertical_hold_s or altitude_m <= self.turn_start_altitude_m:
            return 0.5 * math.pi
        if altitude_m >= self.turn_end_altitude_m:
            return self.final_pitch_rad
        start_pitch = 0.5 * math.pi - self.kick_angle_rad
        frac = (altitude_m - self.turn_start_altitude_m) / (self.turn_end_altitude_m - self.turn_start_altitude_m)
        s = frac**self.turn_exponent
        return start_pitch + s * (self.final_pitch_rad - start_pitch)


@dataclass(frozen=True)
class AscentUncertainty:
    """Multiplicative uncertainty factors applied to a single ascent simulation (for Monte Carlo).

    Nominal values are all ``1.0``:
      - ``thrust_scale`` multiplies stage thrust ``F`` (keeping propellant mass fixed, so
        burn time scales as ``1 / thrust_scale`` while effective ``Isp`` stays fixed —
        or alternatively ``isp_scale`` scales effective exhaust velocity ``v_e``).
      - ``mass_scale`` multiplies dry & payload & fairing masses (structural mass growth/savings).
      - ``drag_scale`` multiplies aerodynamic drag ``C_d * A``.
    """

    thrust_scale: float = 1.0
    mass_scale: float = 1.0
    drag_scale: float = 1.0
    isp_scale: float = 1.0
    surface_density_override_kg_m3: float | None = None

    def __post_init__(self) -> None:
        _check_positive(self.thrust_scale, "thrust_scale")
        _check_positive(self.mass_scale, "mass_scale")
        _check_non_negative(self.drag_scale, "drag_scale")
        _check_positive(self.isp_scale, "isp_scale")
        if self.surface_density_override_kg_m3 is not None:
            _check_non_negative(self.surface_density_override_kg_m3, "surface_density_override_kg_m3")


@dataclass(frozen=True)
class StageFlightTelemetry:
    """Observed per-stage ascent telemetry for delta-v accounting and failure attribution."""

    stage_index: int
    stage_id: str
    ignition_s: float
    burnout_s: float
    actual_burn_duration_s: float
    ideal_delta_v_m_s: float
    realized_delta_v_m_s: float
    gravity_loss_m_s: float
    drag_loss_m_s: float
    propellant_used_kg: float
    propellant_remaining_kg: float
    ignition_twr: float
    altitude_at_burnout_m: float
    speed_at_burnout_m_s: float
    cutoff_reason: Literal["depleted", "orbit_achieved", "impact", "time_limit", "not_ignited"]


@dataclass(frozen=True)
class AscentTrajectoryPoint:
    """Downsampled trajectory telemetry point for visualization, replay, and analysis."""

    t_s: float
    r: Vec3
    v: Vec3
    m_kg: float
    altitude_m: float
    speed_m_s: float
    thrust_n: float
    drag_n: float
    pitch_rad: float
    active_stage_id: str | None


@dataclass(frozen=True)
class AscentResult:
    """Result of one deterministic gravity-turn ascent simulation (V1: preview, NOT a verdict)."""

    mission_name: str
    planet_id: str
    vehicle_id: str
    final_state: State
    orbital_elements: OrbitalElements
    atmosphere_ceiling: BadgedValue
    stage_telemetry: tuple[StageFlightTelemetry, ...]
    trajectory: tuple[AscentTrajectoryPoint, ...]
    ideal_delta_v_report: DeltaVReport
    total_propulsive_dv_m_s: float
    total_gravity_loss_m_s: float
    total_drag_loss_m_s: float
    max_altitude_m: float
    max_dynamic_pressure_pa: float
    impacted_surface: bool
    circularization_performed: bool
    circularization_dv_m_s: float
    dt_s: float
    uncertainty: AscentUncertainty
    # V1 honesty metadata: single run is NEVER a verdict
    run_kind: Literal["preview"] = "preview"
    is_verdict: Literal[False] = False
    preview_notice: str = PREVIEW_NOT_VERDICT_LABEL
    model_grade: str = MISSION_MODEL_GRADE
    approximation_labels: tuple[str, ...] = SPACE_MISSION_APPROXIMATION_LABELS
    out_of_model: tuple[str, ...] = SPACE_MISSION_OUT_OF_MODEL


def _apply_vehicle_uncertainty(vehicle: Vehicle, unc: AscentUncertainty) -> Vehicle:
    """Return a scaled copy of ``vehicle`` for Monte Carlo perturbation without mutating the original."""
    if unc.thrust_scale == 1.0 and unc.mass_scale == 1.0 and unc.isp_scale == 1.0:
        return vehicle
    scaled_stages: list[Stage] = []
    for st in vehicle.stages:
        dry_q = Quantity(
            value=st.dry_mass_kg * unc.mass_scale,
            unit=Unit.KG,
            badge=Badge.ESTIMATE,
            source=Source(ref=f"MC mass_scale={unc.mass_scale:.6g} applied to {st.id}.dry_mass"),
        )
        prop_q = Quantity(
            value=st.propellant_mass_kg,
            unit=Unit.KG,
            badge=st.propellant_mass.badge if isinstance(st.propellant_mass, Quantity) else Badge.DECLARED,
            source=st.propellant_mass.source
            if isinstance(st.propellant_mass, Quantity)
            else Source(ref=f"{st.id}.propellant_mass"),
        )
        if st.thrust_curve is not None:
            from .vehicle import ThrustCurveTable

            tc = st.thrust_curve
            scaled_tc = ThrustCurveTable(
                id=tc.id,
                name=tc.name,
                impulse_class=tc.impulse_class,
                times_s=tc.times_s,
                thrusts_n=tuple(f * unc.thrust_scale for f in tc.thrusts_n),
                badge=Badge.ESTIMATE,
                source=Source(ref=f"MC thrust_scale={unc.thrust_scale:.6g} applied to {tc.id}"),
                propellant_mass_kg=tc.propellant_mass_kg,
                dry_mass_kg=None if tc.dry_mass_kg is None else tc.dry_mass_kg * unc.mass_scale,
                diameter_m=tc.diameter_m,
                length_m=tc.length_m,
            )
            eff_isp = st.effective_isp_s * unc.isp_scale
            isp_q = Quantity(
                value=eff_isp,
                unit=Unit.S,
                badge=Badge.ESTIMATE,
                source=Source(ref=f"MC isp_scale={unc.isp_scale:.6g} applied to {st.id}"),
            )
            scaled_stages.append(
                Stage(
                    id=st.id,
                    name=st.name,
                    dry_mass=dry_q,
                    propellant_mass=prop_q,
                    isp_s=isp_q,
                    thrust_curve=scaled_tc,
                    separation_delay_s=st.separation_delay_s,
                    bodies_directory=st.bodies_directory,
                )
            )
        else:
            eff_isp = st.effective_isp_s * unc.isp_scale
            isp_q = Quantity(
                value=eff_isp,
                unit=Unit.S,
                badge=Badge.ESTIMATE,
                source=Source(ref=f"MC isp_scale={unc.isp_scale:.6g} applied to {st.id}.isp_s"),
            )
            thrust_q = Quantity(
                value=st.peak_thrust_n * unc.thrust_scale,
                unit=Unit.N,
                badge=Badge.ESTIMATE,
                source=Source(ref=f"MC thrust_scale={unc.thrust_scale:.6g} applied to {st.id}.rated_thrust_n"),
            )
            scaled_stages.append(
                Stage(
                    id=st.id,
                    name=st.name,
                    dry_mass=dry_q,
                    propellant_mass=prop_q,
                    isp_s=isp_q,
                    rated_thrust_n=thrust_q,
                    separation_delay_s=st.separation_delay_s,
                    bodies_directory=st.bodies_directory,
                )
            )

    scaled_fairing = None
    if vehicle.fairing is not None:
        from .vehicle import Fairing

        scaled_fairing = Fairing(
            id=vehicle.fairing.id,
            name=vehicle.fairing.name,
            mass=Quantity(
                value=vehicle.fairing.mass_kg * unc.mass_scale,
                unit=Unit.KG,
                badge=Badge.ESTIMATE,
                source=Source(ref=f"MC mass_scale={unc.mass_scale:.6g} applied to fairing"),
            ),
            jettison_time_s=vehicle.fairing.jettison_time_s,
        )

    payload_q = Quantity(
        value=vehicle.payload_mass_kg * unc.mass_scale,
        unit=Unit.KG,
        badge=Badge.ESTIMATE,
        source=Source(ref=f"MC mass_scale={unc.mass_scale:.6g} applied to payload"),
    )
    return Vehicle(
        id=vehicle.id,
        name=vehicle.name,
        stages=tuple(scaled_stages),
        fairing=scaled_fairing,
        payload_mass=payload_q,
        bodies_directory=vehicle.bodies_directory,
    )


def _initial_launch_state(
    planet: PlanetModel,
    initial_mass_kg: float,
    pitch_program: PitchProgram,
) -> tuple[State, Vec3]:
    """Compute initial launch-site PCI state and orbital-plane normal vector ``plane_normal``.

    Launch pad sits on the prime meridian at ``launch_latitude_rad`` with radius ``R_eq``.
    The orbital plane is spanned by radial ``r0_hat`` and horizontal downrange direction
    ``d0_hat = cos(az)*north + sin(az)*east``; its normal is ``n_hat = r0_hat x d0_hat``.
    """
    lat = pitch_program.launch_latitude_rad
    az = pitch_program.launch_azimuth_rad
    cos_lat = math.cos(lat)
    sin_lat = math.sin(lat)

    r_hat: Vec3 = (cos_lat, 0.0, sin_lat)
    east_hat: Vec3 = (0.0, 1.0, 0.0)
    north_hat: Vec3 = (-sin_lat, 0.0, cos_lat)
    downrange_hat: Vec3 = (
        math.cos(az) * north_hat[0] + math.sin(az) * east_hat[0],
        math.cos(az) * north_hat[1] + math.sin(az) * east_hat[1],
        math.cos(az) * north_hat[2] + math.sin(az) * east_hat[2],
    )
    plane_normal = _vec_unit(_vec_cross(r_hat, downrange_hat))

    req = planet.equatorial_radius_m
    r0: Vec3 = (req * r_hat[0], req * r_hat[1], req * r_hat[2])
    if pitch_program.include_planet_rotation and planet.rotation_rate_rad_s != 0.0:
        w = planet.rotation_rate_rad_s
        # v_rot = omega_vec x r0 = (-w*y, w*x, 0)
        v0: Vec3 = (-w * r0[1], w * r0[0], 0.0)
    else:
        v0 = (0.0, 0.0, 0.0)
    return State(r=r0, v=v0, m=initial_mass_kg, t=0.0), plane_normal


def _local_thrust_direction(state: State, plane_normal: Vec3, pitch_from_horiz_rad: float) -> Vec3:
    """Unit thrust vector in the launch plane at angle ``pitch_from_horiz_rad`` above local horizontal."""
    r_hat = _vec_unit(state.r)
    # Local horizontal prograde in the launch plane: t_hat = plane_normal x r_hat
    t_raw = _vec_cross(plane_normal, r_hat)
    t_hat = _vec_unit(t_raw)
    sin_g = math.sin(pitch_from_horiz_rad)
    cos_g = math.cos(pitch_from_horiz_rad)
    return _vec_unit(
        (
            sin_g * r_hat[0] + cos_g * t_hat[0],
            sin_g * r_hat[1] + cos_g * t_hat[1],
            sin_g * r_hat[2] + cos_g * t_hat[2],
        )
    )


def _propellant_needed_for_dv(m_start: float, dv: float, exhaust_velocity_m_s: float) -> float:
    """Exact Tsiolkovsky propellant mass [kg] required to produce impulsive ``dv`` [m/s]."""
    if dv <= 0.0:
        return 0.0
    m_end = m_start * math.exp(-dv / exhaust_velocity_m_s)
    return max(0.0, m_start - m_end)


def simulate_ascent(
    vehicle: Vehicle,
    planet: PlanetModel | str,
    pitch_program: PitchProgram | None = None,
    *,
    mission_name: str = "Orbital Ascent",
    drag: DragConfig | None = None,
    srp: SolarRadiationPressureConfig | None = None,
    include_j2: bool = True,
    dt_s: float = 0.5,
    max_coast_s: float = 1_800.0,
    uncertainty: AscentUncertainty | None = None,
    sample_interval_s: float = 5.0,
    bodies_directory: Path | None = None,
) -> AscentResult:
    """Simulate a full multi-stage gravity-turn ascent from the surface of ``planet``.

    Integrates SP-01's ``accel`` + ``rk4_step`` with SP-02's ``Vehicle`` staging, mass flow,
    and fairing jettison. When ``pitch_program.circularize_at_apoapsis`` is enabled and
    ``pitch_program.target_apoapsis_altitude_m`` is set, the final stage shuts down once
    osculating apoapsis reaches the target altitude (SECO-1), coasts to apoapsis under
    SP-01 dynamics, and fires its remaining propellant budget to circularize (SECO-2).
    """
    _validate_mission_name(mission_name, field="mission_name")
    _validate_mission_name(vehicle.id, field="vehicle.id")
    _validate_mission_name(vehicle.name, field="vehicle.name")
    dt = _check_positive(dt_s, "dt_s")
    max_coast = _check_non_negative(max_coast_s, "max_coast_s")
    sample_every = _check_positive(sample_interval_s, "sample_interval_s")

    unc = uncertainty or AscentUncertainty()
    if isinstance(planet, str):
        planet_model = PlanetModel.from_body(
            planet,
            directory=bodies_directory,
            surface_density_override_kg_m3=unc.surface_density_override_kg_m3,
        )
    else:
        if unc.surface_density_override_kg_m3 is not None:
            planet_model = PlanetModel.from_body(
                planet.body_id,
                directory=bodies_directory,
                surface_density_override_kg_m3=unc.surface_density_override_kg_m3,
            )
        else:
            planet_model = planet

    eff_vehicle = _apply_vehicle_uncertainty(vehicle, unc)
    eff_drag: DragConfig | None = None
    if drag is not None:
        eff_drag = DragConfig(
            cd=drag.cd * unc.drag_scale,
            area_m2=drag.area_m2,
            corotate_atmosphere=drag.corotate_atmosphere,
            badge=Badge.ESTIMATE if unc.drag_scale != 1.0 else drag.badge,
        )

    pp = pitch_program or PitchProgram()
    ceil_val = atmosphere_ceiling_m(planet_model)
    ideal_dv_report = delta_v_tsiolkovsky(eff_vehicle)
    assert isinstance(ideal_dv_report, DeltaVReport)

    # Track per-stage propellant remaining & jettisoned status explicitly so upper-stage
    # SECO-1 -> coast -> circularization uses exact SP-02 vehicle physics without violating mass conservation.
    stages = eff_vehicle.stages
    n_stages = len(stages)
    prop_rem = [st.propellant_mass_kg for st in stages]
    stage_attached = [True] * n_stages
    fairing_attached = eff_vehicle.fairing is not None
    fairing_jettison_s = eff_vehicle.fairing.jettison_s if eff_vehicle.fairing is not None else float("inf")

    def current_mass_kg() -> float:
        m = eff_vehicle.payload_mass_kg
        if fairing_attached and eff_vehicle.fairing is not None:
            m += eff_vehicle.fairing.mass_kg
        for idx, st in enumerate(stages):
            if stage_attached[idx]:
                m += st.dry_mass_kg + prop_rem[idx]
        return m

    state, plane_normal = _initial_launch_state(planet_model, current_mass_kg(), pp)

    trajectory: list[AscentTrajectoryPoint] = []
    next_sample_t = 0.0
    max_alt = 0.0
    max_q = 0.0
    impacted = False
    total_prop_dv = 0.0
    total_grav_loss = 0.0
    total_drag_loss = 0.0

    def _record_point(st_cur: State, thrust_n: float, drag_n: float, pitch: float, stage_id: str | None) -> None:
        r_mag = _vec_norm(st_cur.r)
        v_mag = _vec_norm(st_cur.v)
        trajectory.append(
            AscentTrajectoryPoint(
                t_s=st_cur.t,
                r=st_cur.r,
                v=st_cur.v,
                m_kg=st_cur.m,
                altitude_m=r_mag - planet_model.equatorial_radius_m,
                speed_m_s=v_mag,
                thrust_n=thrust_n,
                drag_n=drag_n,
                pitch_rad=pitch,
                active_stage_id=stage_id,
            )
        )

    def _step_physics(
        st_cur: State,
        step_dt: float,
        thrust_n: float,
        mdot_kg_s: float,
        pitch_override: float | None,
        stage_id: str | None,
    ) -> tuple[State, float, float, float, float, float]:
        """Advance one RK4 step via SP-01 dynamics, returning updated state and loss increments."""
        r_mag = _vec_norm(st_cur.r)
        alt = r_mag - planet_model.equatorial_radius_m
        pitch = pitch_override if pitch_override is not None else pp.pitch_from_horizontal_rad(alt, st_cur.t)

        def _force_fn(s: State) -> Vec3:
            if thrust_n <= 0.0:
                return (0.0, 0.0, 0.0)
            s_alt = _vec_norm(s.r) - planet_model.equatorial_radius_m
            p_ang = pitch_override if pitch_override is not None else pp.pitch_from_horizontal_rad(s_alt, s.t)
            u = _local_thrust_direction(s, plane_normal, p_ang)
            return (thrust_n * u[0], thrust_n * u[1], thrust_n * u[2])

        def _accel_fn(s: State) -> Vec3:
            return accel(
                s,
                planet_model,
                _force_fn if thrust_n > 0.0 else None,
                include_j2=include_j2,
                drag=eff_drag,
                srp=srp,
            )

        def _mass_rate(_s: State) -> float:
            return -mdot_kg_s

        # Diagnostic losses over step using midpoint/start values
        rho = atmosphere_density(planet_model, alt)
        if eff_drag is not None and eff_drag.cd > 0.0 and eff_drag.area_m2 > 0.0 and rho > 0.0:
            if eff_drag.corotate_atmosphere and planet_model.rotation_rate_rad_s != 0.0:
                w = planet_model.rotation_rate_rad_s
                v_rel: Vec3 = (
                    st_cur.v[0] + w * st_cur.r[1],
                    st_cur.v[1] - w * st_cur.r[0],
                    st_cur.v[2],
                )
            else:
                v_rel = st_cur.v
            v_rel_mag = _vec_norm(v_rel)
            q_dyn = 0.5 * rho * v_rel_mag * v_rel_mag
            df = drag_force(v_rel, rho, eff_drag.cd, eff_drag.area_m2)
            drag_mag = _vec_norm(df)
        else:
            q_dyn = 0.0
            drag_mag = 0.0

        nxt = rk4_step(st_cur, step_dt, _accel_fn, mass_rate_fn=_mass_rate if mdot_kg_s > 0.0 else None)

        # Propulsive dv, drag loss, gravity loss increments
        m_mid = 0.5 * (st_cur.m + nxt.m)
        dv_prop = (thrust_n / m_mid) * step_dt if thrust_n > 0.0 else 0.0
        dv_drag = (drag_mag / m_mid) * step_dt if drag_mag > 0.0 else 0.0
        # Gravity loss: component of local gravity opposing velocity (or vertical when starting from rest)
        g_local = planet_model.mu / (r_mag * r_mag)
        r_hat = _vec_unit(st_cur.r)
        v_mag = _vec_norm(st_cur.v)
        if v_mag > 1.0:
            sin_gamma = max(0.0, _vec_dot(st_cur.v, r_hat) / v_mag)
        else:
            sin_gamma = math.sin(pitch)
        dv_grav = g_local * sin_gamma * step_dt if thrust_n > 0.0 else 0.0

        return nxt, dv_prop, dv_grav, dv_drag, q_dyn, drag_mag

    _record_point(state, stages[0].thrust_at_local(0.0), 0.0, 0.5 * math.pi, stages[0].id)
    next_sample_t = sample_every

    stage_telemetry: list[StageFlightTelemetry] = []
    seco1_for_circularization = False
    circularization_performed = False
    circularization_dv = 0.0

    # Local burn clock per stage
    for idx, stage in enumerate(stages):
        if impacted:
            stage_telemetry.append(
                StageFlightTelemetry(
                    stage_index=idx,
                    stage_id=stage.id,
                    ignition_s=state.t,
                    burnout_s=state.t,
                    actual_burn_duration_s=0.0,
                    ideal_delta_v_m_s=ideal_dv_report.stages[idx].delta_v.value,
                    realized_delta_v_m_s=0.0,
                    gravity_loss_m_s=0.0,
                    drag_loss_m_s=0.0,
                    propellant_used_kg=0.0,
                    propellant_remaining_kg=prop_rem[idx],
                    ignition_twr=0.0,
                    altitude_at_burnout_m=_vec_norm(state.r) - planet_model.equatorial_radius_m,
                    speed_at_burnout_m_s=_vec_norm(state.v),
                    cutoff_reason="not_ignited",
                )
            )
            continue

        t_ign = state.t
        r_ign = _vec_norm(state.r)
        g_ign = planet_model.mu / (r_ign * r_ign)
        m_ign = current_mass_kg()
        ign_twr = stage.peak_thrust_n / (m_ign * g_ign) if m_ign * g_ign > 0.0 else 0.0

        # Liftoff check on stage 0: if thrust cannot overcome surface gravity, vehicle never lifts off
        if idx == 0 and stage.peak_thrust_n <= m_ign * g_ign:
            stage_telemetry.append(
                StageFlightTelemetry(
                    stage_index=idx,
                    stage_id=stage.id,
                    ignition_s=t_ign,
                    burnout_s=t_ign,
                    actual_burn_duration_s=0.0,
                    ideal_delta_v_m_s=ideal_dv_report.stages[idx].delta_v.value,
                    realized_delta_v_m_s=0.0,
                    gravity_loss_m_s=0.0,
                    drag_loss_m_s=0.0,
                    propellant_used_kg=0.0,
                    propellant_remaining_kg=prop_rem[idx],
                    ignition_twr=ign_twr,
                    altitude_at_burnout_m=0.0,
                    speed_at_burnout_m_s=_vec_norm(state.v),
                    cutoff_reason="impact",
                )
            )
            impacted = True
            continue

        t_local = 0.0
        burn_total = stage.effective_burn_time_s
        stage_dv_prop = 0.0
        stage_dv_grav = 0.0
        stage_dv_drag = 0.0
        stage_prop_used = 0.0
        cutoff_reason: Literal["depleted", "orbit_achieved", "impact", "time_limit", "not_ignited"] = "depleted"
        ve = stage.exhaust_velocity_m_s
        is_final_stage = idx == n_stages - 1

        while t_local < burn_total - 1e-12 and prop_rem[idx] > 1e-9:
            # Respect fairing jettison boundary & stage burnout boundary
            rem_burn = burn_total - t_local
            step_dt = min(dt, rem_burn)
            if fairing_attached and state.t < fairing_jettison_s < state.t + step_dt:
                step_dt = fairing_jettison_s - state.t

            thrust_n = stage.thrust_at_local(t_local + 0.5 * step_dt)
            mdot = thrust_n / ve if ve > 0.0 else 0.0
            if mdot * step_dt > prop_rem[idx] and mdot > 0.0:
                step_dt = prop_rem[idx] / mdot

            if step_dt <= 1e-12:
                break

            nxt, dv_p, dv_g, dv_d, q_dyn, drag_mag = _step_physics(
                state, step_dt, thrust_n, mdot, None, stage.id
            )
            prop_burned_step = min(prop_rem[idx], mdot * step_dt)
            prop_rem[idx] -= prop_burned_step
            stage_prop_used += prop_burned_step
            stage_dv_prop += dv_p
            stage_dv_grav += dv_g
            stage_dv_drag += dv_d
            total_prop_dv += dv_p
            total_grav_loss += dv_g
            total_drag_loss += dv_d
            t_local += step_dt

            # Sync exact mass after step (and apply fairing jettison if reached)
            if fairing_attached and nxt.t >= fairing_jettison_s - 1e-12:
                fairing_attached = False
            exact_m = current_mass_kg()
            state = State(r=nxt.r, v=nxt.v, m=exact_m, t=nxt.t)

            alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
            if alt > max_alt:
                max_alt = alt
            if q_dyn > max_q:
                max_q = q_dyn

            if state.t >= next_sample_t - 1e-9:
                _record_point(state, thrust_n, drag_mag, pp.pitch_from_horizontal_rad(alt, state.t), stage.id)
                next_sample_t = state.t + sample_every

            # Surface impact check (only after initial liftoff grace > 1 s)
            if state.t > 1.0 and alt < -1.0:
                impacted = True
                cutoff_reason = "impact"
                break

            # Optional SECO-1 cutoff on final stage when target apoapsis is reached
            if (
                is_final_stage
                and pp.circularize_at_apoapsis
                and pp.target_apoapsis_altitude_m is not None
                and alt >= max(pp.turn_start_altitude_m, 0.25 * pp.target_apoapsis_altitude_m)
            ):
                oe = orbital_elements_from_state(state, planet_model)
                if oe.is_bound and oe.apoapsis_altitude_m is not None:
                    if oe.apoapsis_altitude_m >= pp.target_apoapsis_altitude_m:
                        # Check if already in target circular orbit (periapsis also above ceiling & close to target)
                        if oe.periapsis_altitude_m > ceil_val.value and oe.periapsis_altitude_m >= 0.9 * pp.target_apoapsis_altitude_m:
                            cutoff_reason = "orbit_achieved"
                            break
                        # Reserve remaining fuel for apoapsis circularization burn
                        seco1_for_circularization = True
                        cutoff_reason = "orbit_achieved"
                        break

        t_bo = state.t
        burnout_alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
        burnout_spd = _vec_norm(state.v)

        # If final stage shut down early for apoapsis circularization, coast to apoapsis & burn
        if is_final_stage and seco1_for_circularization and not impacted:
            coast_elapsed = 0.0
            prev_vr = _vec_dot(state.v, _vec_unit(state.r))
            reached_apoapsis = prev_vr <= 0.0
            while not reached_apoapsis and coast_elapsed < max_coast:
                step_dt = min(dt, max_coast - coast_elapsed)
                if fairing_attached and state.t < fairing_jettison_s < state.t + step_dt:
                    step_dt = fairing_jettison_s - state.t
                nxt, _, _, dv_d, q_dyn, drag_mag = _step_physics(state, step_dt, 0.0, 0.0, 0.0, None)
                total_drag_loss += dv_d
                if fairing_attached and nxt.t >= fairing_jettison_s - 1e-12:
                    fairing_attached = False
                state = State(r=nxt.r, v=nxt.v, m=current_mass_kg(), t=nxt.t)
                coast_elapsed += step_dt

                alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
                if alt > max_alt:
                    max_alt = alt
                if q_dyn > max_q:
                    max_q = q_dyn
                if state.t >= next_sample_t - 1e-9:
                    _record_point(state, 0.0, drag_mag, 0.0, None)
                    next_sample_t = state.t + sample_every
                if alt < -1.0:
                    impacted = True
                    cutoff_reason = "impact"
                    break
                cur_vr = _vec_dot(state.v, _vec_unit(state.r))
                if prev_vr > 0.0 and cur_vr <= 0.0:
                    reached_apoapsis = True
                    break
                prev_vr = cur_vr

            # Execute circularization burn at apoapsis using remaining propellant of final stage
            if reached_apoapsis and not impacted and prop_rem[idx] > 1e-9:
                r_ap = _vec_norm(state.r)
                v_circ = circular_orbit_speed(planet_model, r_ap).value
                r_hat = _vec_unit(state.r)
                t_hat = _vec_unit(_vec_cross(plane_normal, r_hat))
                # Current tangential speed & radial speed
                v_tan = _vec_dot(state.v, t_hat)
                dv_needed = max(0.0, v_circ - v_tan)
                m_now = current_mass_kg()
                m_dry_now = m_now - prop_rem[idx]
                dv_avail = ve * math.log(m_now / m_dry_now) if m_dry_now > 0.0 and m_now > m_dry_now else 0.0

                dv_applied = min(dv_needed, dv_avail)
                if dv_applied > 0.0:
                    prop_used_circ = _propellant_needed_for_dv(m_now, dv_applied, ve)
                    prop_used_circ = min(prop_rem[idx], prop_used_circ)
                    prop_rem[idx] -= prop_used_circ
                    stage_prop_used += prop_used_circ
                    stage_dv_prop += dv_applied
                    total_prop_dv += dv_applied
                    circularization_performed = True
                    circularization_dv = dv_applied

                    # Apply prograde horizontal circularization impulse in the launch plane
                    new_v: Vec3 = (
                        state.v[0] + dv_applied * t_hat[0],
                        state.v[1] + dv_applied * t_hat[1],
                        state.v[2] + dv_applied * t_hat[2],
                    )
                    state = State(r=state.r, v=new_v, m=current_mass_kg(), t=state.t)
                    _record_point(state, stage.peak_thrust_n, 0.0, 0.0, stage.id)
                    if prop_rem[idx] <= 1e-6 and dv_applied < dv_needed - 1e-3:
                        cutoff_reason = "depleted"
                    t_bo = state.t
                    burnout_alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
                    burnout_spd = _vec_norm(state.v)

        stage_telemetry.append(
            StageFlightTelemetry(
                stage_index=idx,
                stage_id=stage.id,
                ignition_s=t_ign,
                burnout_s=t_bo,
                actual_burn_duration_s=t_local,
                ideal_delta_v_m_s=ideal_dv_report.stages[idx].delta_v.value,
                realized_delta_v_m_s=stage_dv_prop,
                gravity_loss_m_s=stage_dv_grav,
                drag_loss_m_s=stage_dv_drag,
                propellant_used_kg=stage_prop_used,
                propellant_remaining_kg=prop_rem[idx],
                ignition_twr=ign_twr,
                altitude_at_burnout_m=burnout_alt,
                speed_at_burnout_m_s=burnout_spd,
                cutoff_reason=cutoff_reason,
            )
        )

        # Inter-stage coast delay + stage separation (for non-final stages)
        if not is_final_stage and not impacted:
            delay = stage.separation_delay_s
            coast_t = 0.0
            while coast_t < delay - 1e-12:
                step_dt = min(dt, delay - coast_t)
                if fairing_attached and state.t < fairing_jettison_s < state.t + step_dt:
                    step_dt = fairing_jettison_s - state.t
                nxt, _, _, dv_d, q_dyn, drag_mag = _step_physics(state, step_dt, 0.0, 0.0, None, None)
                total_drag_loss += dv_d
                if fairing_attached and nxt.t >= fairing_jettison_s - 1e-12:
                    fairing_attached = False
                state = State(r=nxt.r, v=nxt.v, m=current_mass_kg(), t=nxt.t)
                coast_t += step_dt
                alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
                if alt > max_alt:
                    max_alt = alt
                if q_dyn > max_q:
                    max_q = q_dyn
                if alt < -1.0:
                    impacted = True
                    break
            # Instantaneous stage separation (SP-02 contract)
            stage_attached[idx] = False
            prop_rem[idx] = 0.0
            state = State(r=state.r, v=state.v, m=current_mass_kg(), t=state.t)

    # Record final point
    final_alt = _vec_norm(state.r) - planet_model.equatorial_radius_m
    if not trajectory or trajectory[-1].t_s < state.t - 1e-9:
        _record_point(state, 0.0, 0.0, 0.0, None)
    if final_alt > max_alt:
        max_alt = final_alt

    elements = orbital_elements_from_state(state, planet_model)

    return AscentResult(
        mission_name=mission_name,
        planet_id=planet_model.body_id,
        vehicle_id=eff_vehicle.id,
        final_state=state,
        orbital_elements=elements,
        atmosphere_ceiling=ceil_val,
        stage_telemetry=tuple(stage_telemetry),
        trajectory=tuple(trajectory),
        ideal_delta_v_report=ideal_dv_report,
        total_propulsive_dv_m_s=total_prop_dv,
        total_gravity_loss_m_s=total_grav_loss,
        total_drag_loss_m_s=total_drag_loss,
        max_altitude_m=max_alt,
        max_dynamic_pressure_pa=max_q,
        impacted_surface=impacted,
        circularization_performed=circularization_performed,
        circularization_dv_m_s=circularization_dv,
        dt_s=dt,
        uncertainty=unc,
    )


# ---------------------------------------------------------------------------
# Orbit-insertion evaluation & per-stage Δv deficit failure report
# ---------------------------------------------------------------------------


class InsertionFailureCause(StrEnum):
    """Structured failure cause when orbit insertion does not succeed."""

    NONE = "none"
    INSUFFICIENT_LIFTOFF_TWR = "insufficient_liftoff_twr"
    SUBORBITAL_IMPACT = "suborbital_impact"
    PERIAPSIS_BELOW_ATMOSPHERE_CEILING = "periapsis_below_atmosphere_ceiling"
    BELOW_TARGET_PERIAPSIS = "below_target_periapsis"
    UNBOUND_ESCAPE = "unbound_escape"
    EXCESS_ECCENTRICITY = "excess_eccentricity"


@dataclass(frozen=True)
class StageDeltaVDeficit:
    """Per-stage shortfall diagnosis explaining which stage lacked Δv or thrust."""

    stage_index: int
    stage_id: str
    ideal_delta_v_m_s: float
    realized_delta_v_m_s: float
    gravity_loss_m_s: float
    drag_loss_m_s: float
    ignition_twr: float
    propellant_remaining_kg: float
    estimated_deficit_m_s: float
    is_primary_culprit: bool
    diagnosis_ko: str


@dataclass(frozen=True)
class OrbitInsertionEvaluation:
    """Single-run orbit-insertion check + per-stage Δv failure attribution (V1: preview, NOT verdict)."""

    planet_id: str
    orbit_achieved: bool
    periapsis_altitude_m: BadgedValue
    apoapsis_altitude_m: BadgedValue | None
    atmosphere_ceiling_m: BadgedValue
    min_required_periapsis_m: BadgedValue
    eccentricity: BadgedValue
    failure_cause: InsertionFailureCause
    estimated_total_dv_deficit_m_s: BadgedValue
    culprit_stage_id: str | None
    stage_deficits: tuple[StageDeltaVDeficit, ...]
    summary_ko: str
    # V1 honesty metadata
    run_kind: Literal["preview"] = "preview"
    is_verdict: Literal[False] = False
    preview_notice: str = PREVIEW_NOT_VERDICT_LABEL


def evaluate_orbit_insertion(
    ascent: AscentResult,
    planet: PlanetModel | str,
    *,
    min_periapsis_altitude_m: float | None = None,
    max_eccentricity: float | None = None,
    bodies_directory: Path | None = None,
) -> OrbitInsertionEvaluation:
    """Evaluate whether ``ascent`` achieved a stable bound orbit above the atmosphere ceiling.

    Criterion (SP-04 DoD):
      1. Not impacted on surface.
      2. Bound elliptic/circular orbit (``elements.is_bound``).
      3. ``periapsis_altitude_m > atmosphere_ceiling_m(planet)`` (strictly above atmosphere ceiling
         from planet data; on vacuum Moon ceiling is 0 m so ``periapsis_altitude_m > 0``).
      4. If ``min_periapsis_altitude_m`` is specified, ``periapsis_altitude_m >= min_periapsis_altitude_m``.
      5. If ``max_eccentricity`` is specified, ``eccentricity <= max_eccentricity``.

    On failure, estimates the remaining orbital-insertion Δv shortfall and identifies the primary
    stage that lacked Δv (or liftoff TWR).
    """
    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    if min_periapsis_altitude_m is not None:
        _check_non_negative(min_periapsis_altitude_m, "min_periapsis_altitude_m")
    if max_eccentricity is not None:
        _check_non_negative(max_eccentricity, "max_eccentricity")

    ceil_val = ascent.atmosphere_ceiling
    oe = ascent.orbital_elements
    req = planet_model.equatorial_radius_m

    req_peri_alt = ceil_val.value if min_periapsis_altitude_m is None else max(ceil_val.value, min_periapsis_altitude_m)
    req_peri_badge = ceil_val.badge if min_periapsis_altitude_m is None else Badge.DECLARED
    req_peri_val = BadgedValue(
        value=req_peri_alt,
        unit="m",
        badge=req_peri_badge,
        source=f"max(atmosphere_ceiling={ceil_val.value:.1f} m, min_periapsis_altitude_m={min_periapsis_altitude_m})",
    )

    # Determine pass / fail cause
    first_stage_twr_failed = (
        len(ascent.stage_telemetry) > 0
        and ascent.stage_telemetry[0].ignition_twr <= 1.0
        and ascent.stage_telemetry[0].actual_burn_duration_s == 0.0
    )

    if first_stage_twr_failed:
        cause = InsertionFailureCause.INSUFFICIENT_LIFTOFF_TWR
    elif ascent.impacted_surface:
        cause = InsertionFailureCause.SUBORBITAL_IMPACT
    elif not oe.is_bound:
        cause = InsertionFailureCause.UNBOUND_ESCAPE
    elif oe.periapsis_altitude_m <= ceil_val.value:
        cause = InsertionFailureCause.PERIAPSIS_BELOW_ATMOSPHERE_CEILING
    elif min_periapsis_altitude_m is not None and oe.periapsis_altitude_m < min_periapsis_altitude_m:
        cause = InsertionFailureCause.BELOW_TARGET_PERIAPSIS
    elif max_eccentricity is not None and oe.eccentricity > max_eccentricity:
        cause = InsertionFailureCause.EXCESS_ECCENTRICITY
    else:
        cause = InsertionFailureCause.NONE

    achieved = cause is InsertionFailureCause.NONE

    # Estimate remaining Δv shortfall needed to raise periapsis above target/ceiling
    if achieved:
        dv_deficit = 0.0
    elif cause is InsertionFailureCause.UNBOUND_ESCAPE:
        # Excess speed above escape; braking dv to capture into circular orbit at current radius
        v_circ_now = circular_orbit_speed(planet_model, max(req + req_peri_alt, oe.radius_m)).value
        dv_deficit = max(0.0, oe.speed_m_s - v_circ_now)
    else:
        # Target circular orbit speed at max(current apoapsis or target periapsis)
        r_target = req + max(req_peri_alt, 10_000.0 if req_peri_alt == 0.0 else req_peri_alt)
        if oe.is_bound and oe.apoapsis_radius_m is not None and oe.apoapsis_radius_m > r_target:
            # At apoapsis r_a, current speed is sqrt(mu*(2/r_a - 1/a)), needed speed for r_p = r_target is sqrt(mu*(2/r_a - 2/(r_a + r_target)))
            r_a = oe.apoapsis_radius_m
            v_ap_now = math.sqrt(max(0.0, planet_model.mu * (2.0 / r_a - 1.0 / oe.semi_major_axis_m)))
            a_req = 0.5 * (r_a + r_target)
            v_ap_req = math.sqrt(max(0.0, planet_model.mu * (2.0 / r_a - 1.0 / a_req)))
            dv_deficit = max(0.0, v_ap_req - v_ap_now)
        else:
            # Suborbital / never reached orbital altitude: estimate circular speed + gravity/drag margin minus realized dv
            v_circ = circular_orbit_speed(planet_model, r_target).value
            # Account for potential energy deficit from current state to target altitude
            e_target = -planet_model.mu / (2.0 * r_target)
            e_now = oe.specific_energy_j_kg
            de = max(0.0, e_target - e_now)
            # Minimum impulsive speed change from current speed to reach target energy
            v_needed_here = math.sqrt(max(0.0, oe.speed_m_s * oe.speed_m_s + 2.0 * de))
            dv_deficit = max(0.0, v_needed_here - oe.speed_m_s, v_circ - ascent.total_propulsive_dv_m_s + ascent.total_gravity_loss_m_s + ascent.total_drag_loss_m_s)

    # Attribute failure to specific stage
    culprit_id: str | None = None
    if not achieved and ascent.stage_telemetry:
        if cause is InsertionFailureCause.INSUFFICIENT_LIFTOFF_TWR:
            culprit_id = ascent.stage_telemetry[0].stage_id
        else:
            # Find last depleted stage (the stage that ran dry without completing orbit insertion).
            # If booster suffered severe gravity/drag loss (>50% of its ideal Δv) while upper stage
            # still couldn't finish, attribute to the depleted final/upper stage or whichever stage
            # exhausted propellant without reaching orbit.
            depleted = [s for s in ascent.stage_telemetry if s.cutoff_reason == "depleted"]
            if depleted:
                # Primary culprit is the final depleted stage that failed to finish orbital insertion,
                # unless an earlier stage had low TWR (<1.05) causing >60% gravity loss.
                low_twr_early = [
                    s for s in depleted[:-1] if s.ignition_twr < 1.05 and s.gravity_loss_m_s > 0.5 * max(1.0, s.ideal_delta_v_m_s)
                ]
                culprit_id = low_twr_early[0].stage_id if low_twr_early else depleted[-1].stage_id
            else:
                culprit_id = ascent.stage_telemetry[-1].stage_id

    stage_deficits: list[StageDeltaVDeficit] = []
    for st in ascent.stage_telemetry:
        is_culprit = (not achieved) and (st.stage_id == culprit_id)
        st_deficit = dv_deficit if is_culprit else 0.0
        if achieved:
            diag = f"{st.stage_id}: 정상 연소 (실현 Δv {st.realized_delta_v_m_s:.1f} m/s, 잔여 추진제 {st.propellant_remaining_kg:.1f} kg)"
        elif is_culprit and cause is InsertionFailureCause.INSUFFICIENT_LIFTOFF_TWR:
            diag = f"{st.stage_id}: 이륙 추중비(TWR={st.ignition_twr:.3f} <= 1.0) 부족으로 이륙 실패"
        elif is_culprit:
            diag = (
                f"{st.stage_id}: 궤도 진입 Δv 약 {st_deficit:.1f} m/s 부족 "
                f"(실현 Δv {st.realized_delta_v_m_s:.1f} m/s, 중력손실 {st.gravity_loss_m_s:.1f} m/s, "
                f"항력손실 {st.drag_loss_m_s:.1f} m/s, 종료사유={st.cutoff_reason})"
            )
        else:
            diag = (
                f"{st.stage_id}: 실현 Δv {st.realized_delta_v_m_s:.1f} m/s "
                f"(중력손실 {st.gravity_loss_m_s:.1f} m/s, 항력손실 {st.drag_loss_m_s:.1f} m/s)"
            )
        stage_deficits.append(
            StageDeltaVDeficit(
                stage_index=st.stage_index,
                stage_id=st.stage_id,
                ideal_delta_v_m_s=st.ideal_delta_v_m_s,
                realized_delta_v_m_s=st.realized_delta_v_m_s,
                gravity_loss_m_s=st.gravity_loss_m_s,
                drag_loss_m_s=st.drag_loss_m_s,
                ignition_twr=st.ignition_twr,
                propellant_remaining_kg=st.propellant_remaining_kg,
                estimated_deficit_m_s=st_deficit,
                is_primary_culprit=is_culprit,
                diagnosis_ko=diag,
            )
        )

    if achieved:
        summary_ko = (
            f"[{planet_model.body_id}] 궤도 진입 성공 (1회 미리보기): "
            f"근점 고도 {oe.periapsis_altitude_m / 1000.0:.2f} km > 대기 상한 {ceil_val.value / 1000.0:.2f} km, "
            f"원점 고도 {(oe.apoapsis_altitude_m or 0.0) / 1000.0:.2f} km, e={oe.eccentricity:.4f}"
        )
    else:
        summary_ko = (
            f"[{planet_model.body_id}] 궤도 진입 실패 ({cause.value}, 1회 미리보기): "
            f"주원인 단 '{culprit_id}', 추정 부족 Δv {dv_deficit:.1f} m/s "
            f"(근점 고도 {oe.periapsis_altitude_m / 1000.0:.2f} km, 대기 상한 {ceil_val.value / 1000.0:.2f} km)"
        )

    return OrbitInsertionEvaluation(
        planet_id=planet_model.body_id,
        orbit_achieved=achieved,
        periapsis_altitude_m=BadgedValue(oe.periapsis_altitude_m, "m", Badge.SIM, "space.mission.evaluate_orbit_insertion"),
        apoapsis_altitude_m=None
        if oe.apoapsis_altitude_m is None
        else BadgedValue(oe.apoapsis_altitude_m, "m", Badge.SIM, "space.mission.evaluate_orbit_insertion"),
        atmosphere_ceiling_m=ceil_val,
        min_required_periapsis_m=req_peri_val,
        eccentricity=BadgedValue(oe.eccentricity, "1", Badge.SIM, "space.mission.evaluate_orbit_insertion"),
        failure_cause=cause,
        estimated_total_dv_deficit_m_s=BadgedValue(
            dv_deficit, "m/s", Badge.ESTIMATE if not achieved else Badge.SIM, "space.mission.evaluate_orbit_insertion"
        ),
        culprit_stage_id=culprit_id,
        stage_deficits=tuple(stage_deficits),
        summary_ko=summary_ko,
    )


# ---------------------------------------------------------------------------
# Hohmann transfer: analytic Δv calculation + RK4 execution
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class HohmannTransferPlan:
    """Exact analytic two-impulse Hohmann transfer between coplanar circular orbits ``r1`` and ``r2``."""

    planet_id: str
    r1_m: float
    r2_m: float
    altitude1_m: float
    altitude2_m: float
    a_transfer_m: float
    eccentricity_transfer: float
    v_circ1_m_s: BadgedValue
    v_circ2_m_s: BadgedValue
    v_transfer_1_m_s: BadgedValue
    v_transfer_2_m_s: BadgedValue
    delta_v1_m_s: BadgedValue  # signed: positive for raising (r2 > r1), negative for lowering
    delta_v2_m_s: BadgedValue  # signed: positive for raising, negative for lowering
    total_delta_v_m_s: BadgedValue  # |dv1| + |dv2|
    transfer_time_s: BadgedValue  # pi * sqrt(a_t^3 / mu)


@dataclass(frozen=True)
class HohmannExecutionResult:
    """Result of executing a Hohmann transfer via SP-01 RK4 propagation (V1: preview, NOT verdict)."""

    plan: HohmannTransferPlan
    initial_state: State
    post_burn1_state: State
    pre_burn2_state: State
    final_state: State
    final_elements: OrbitalElements
    transfer_trajectory: tuple[State, ...]
    executed_delta_v1_m_s: float
    executed_delta_v2_m_s: float
    executed_total_delta_v_m_s: float
    propellant_used_kg: float
    remaining_propellant_kg: float | None
    sufficient_delta_v: bool
    shortfall_delta_v_m_s: float
    shortfall_stage_id: str | None
    radius_error_m: float
    speed_error_m_s: float
    steps: int
    dt_s: float
    run_kind: Literal["preview"] = "preview"
    is_verdict: Literal[False] = False
    preview_notice: str = PREVIEW_NOT_VERDICT_LABEL


def compute_hohmann_transfer(
    planet: PlanetModel | str,
    r1_m: float,
    r2_m: float,
    *,
    bodies_directory: Path | None = None,
) -> HohmannTransferPlan:
    """Compute exact analytic Hohmann transfer parameters between circular orbital radii ``r1_m`` and ``r2_m``.

    Formulas (two-body vis-viva):
      - ``a_t = (r1 + r2) / 2``
      - ``v_c1 = sqrt(mu / r1)``, ``v_c2 = sqrt(mu / r2)``
      - ``v_t1 = sqrt(mu * (2/r1 - 1/a_t))``, ``v_t2 = sqrt(mu * (2/r2 - 1/a_t))``
      - ``dv1 = v_t1 - v_c1``, ``dv2 = v_c2 - v_t2``
      - ``dv_total = |dv1| + |dv2|``
      - ``T_transfer = pi * sqrt(a_t^3 / mu)``
    """
    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    r1 = _check_positive(r1_m, "r1_m")
    r2 = _check_positive(r2_m, "r2_m")
    mu = planet_model.mu
    req = planet_model.equatorial_radius_m

    a_t = 0.5 * (r1 + r2)
    e_t = abs(r2 - r1) / (r1 + r2)
    v_c1 = math.sqrt(mu / r1)
    v_c2 = math.sqrt(mu / r2)
    v_t1 = math.sqrt(mu * (2.0 / r1 - 1.0 / a_t))
    v_t2 = math.sqrt(mu * (2.0 / r2 - 1.0 / a_t))
    dv1 = v_t1 - v_c1
    dv2 = v_c2 - v_t2
    dv_total = abs(dv1) + abs(dv2)
    t_transfer = math.pi * math.sqrt((a_t**3) / mu)

    src = f"analytic Hohmann transfer around {planet_model.body_id} (r1={r1:.3f} m -> r2={r2:.3f} m)"
    return HohmannTransferPlan(
        planet_id=planet_model.body_id,
        r1_m=r1,
        r2_m=r2,
        altitude1_m=r1 - req,
        altitude2_m=r2 - req,
        a_transfer_m=a_t,
        eccentricity_transfer=e_t,
        v_circ1_m_s=BadgedValue(v_c1, "m/s", Badge.SIM, src),
        v_circ2_m_s=BadgedValue(v_c2, "m/s", Badge.SIM, src),
        v_transfer_1_m_s=BadgedValue(v_t1, "m/s", Badge.SIM, src),
        v_transfer_2_m_s=BadgedValue(v_t2, "m/s", Badge.SIM, src),
        delta_v1_m_s=BadgedValue(dv1, "m/s", Badge.SIM, src),
        delta_v2_m_s=BadgedValue(dv2, "m/s", Badge.SIM, src),
        total_delta_v_m_s=BadgedValue(dv_total, "m/s", Badge.SIM, src),
        transfer_time_s=BadgedValue(t_transfer, "s", Badge.SIM, src),
    )


def execute_hohmann_transfer(
    planet: PlanetModel | str,
    r1_m: float,
    r2_m: float,
    *,
    initial_state: State | None = None,
    spacecraft_mass_kg: float = 1_000.0,
    available_delta_v_m_s: float | None = None,
    propellant_mass_kg: float | None = None,
    isp_s: float | None = None,
    stage_id: str | None = None,
    steps: int = 1_000,
    include_j2: bool = False,
    drag: DragConfig | None = None,
    bodies_directory: Path | None = None,
) -> HohmannExecutionResult:
    """Execute a two-impulse Hohmann transfer and propagate the transfer ellipse via SP-01 RK4.

    If ``available_delta_v_m_s`` or ``(propellant_mass_kg, isp_s)`` is supplied, propellant
    consumption is accounted via Tsiolkovsky and any shortfall is explicitly reported in
    ``sufficient_delta_v``, ``shortfall_delta_v_m_s``, and ``shortfall_stage_id``.
    """
    if stage_id is not None:
        _validate_mission_name(stage_id, field="stage_id")
    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    if steps < 10:
        raise SpaceMissionError(f"steps must be >= 10, got {steps}")

    plan = compute_hohmann_transfer(planet_model, r1_m, r2_m)

    if initial_state is None:
        m0 = _check_positive(spacecraft_mass_kg, "spacecraft_mass_kg")
        s0 = State(r=(plan.r1_m, 0.0, 0.0), v=(0.0, plan.v_circ1_m_s.value, 0.0), m=m0, t=0.0)
    else:
        s0 = initial_state

    # Determine available delta-v budget and exhaust velocity (if propellant-tracked)
    ve: float | None = None
    rem_prop: float | None = None
    if propellant_mass_kg is not None or isp_s is not None:
        if propellant_mass_kg is None or isp_s is None:
            raise SpaceMissionError("specify both propellant_mass_kg and isp_s together")
        rem_prop = _check_non_negative(propellant_mass_kg, "propellant_mass_kg")
        isp_val = _check_positive(isp_s, "isp_s")
        # Standard gravity g0 from data/bodies/earth.json (zero gravity literals)
        g0 = PlanetModel.from_body("earth", directory=bodies_directory).surface_gravity_m_s2
        ve = isp_val * g0
        if rem_prop >= s0.m:
            raise SpaceMissionError("propellant_mass_kg must be strictly less than spacecraft mass")
        prop_dv_budget = ve * math.log(s0.m / (s0.m - rem_prop))
        if available_delta_v_m_s is not None:
            dv_budget = min(_check_non_negative(available_delta_v_m_s, "available_delta_v_m_s"), prop_dv_budget)
        else:
            dv_budget = prop_dv_budget
    elif available_delta_v_m_s is not None:
        dv_budget = _check_non_negative(available_delta_v_m_s, "available_delta_v_m_s")
    else:
        dv_budget = float("inf")

    # Burn 1 along instantaneous velocity direction (prograde if dv1 > 0, retrograde if dv1 < 0)
    dv1_req = plan.delta_v1_m_s.value
    dv1_mag = min(abs(dv1_req), dv_budget)
    dv1_exec = math.copysign(dv1_mag, dv1_req) if dv1_mag > 0.0 else 0.0
    dv_budget_after_1 = dv_budget - dv1_mag

    prop_used = 0.0
    m1 = s0.m
    if ve is not None and rem_prop is not None and dv1_mag > 0.0:
        dm1 = min(rem_prop, _propellant_needed_for_dv(m1, dv1_mag, ve))
        m1 -= dm1
        rem_prop -= dm1
        prop_used += dm1

    v0_hat = _vec_unit(s0.v)
    v_post1: Vec3 = (
        s0.v[0] + dv1_exec * v0_hat[0],
        s0.v[1] + dv1_exec * v0_hat[1],
        s0.v[2] + dv1_exec * v0_hat[2],
    )
    post_burn1 = State(r=s0.r, v=v_post1, m=m1, t=s0.t)

    # Propagate transfer half-ellipse via SP-01 RK4
    dt = plan.transfer_time_s.value / steps if plan.transfer_time_s.value > 0.0 else 1.0
    traj: list[State] = [post_burn1]
    cur = post_burn1

    def _accel_fn(s: State) -> Vec3:
        return accel(s, planet_model, None, include_j2=include_j2, drag=drag)

    if plan.transfer_time_s.value > 0.0:
        for _ in range(steps):
            cur = rk4_step(cur, dt, _accel_fn)
            traj.append(cur)

    pre_burn2 = cur

    # Burn 2 along velocity direction at arrival
    dv2_req = plan.delta_v2_m_s.value
    dv2_mag = min(abs(dv2_req), dv_budget_after_1)
    dv2_exec = math.copysign(dv2_mag, dv2_req) if dv2_mag > 0.0 else 0.0

    m2 = pre_burn2.m
    if ve is not None and rem_prop is not None and dv2_mag > 0.0:
        dm2 = min(rem_prop, _propellant_needed_for_dv(m2, dv2_mag, ve))
        m2 -= dm2
        rem_prop -= dm2
        prop_used += dm2

    v2_hat = _vec_unit(pre_burn2.v)
    v_final: Vec3 = (
        pre_burn2.v[0] + dv2_exec * v2_hat[0],
        pre_burn2.v[1] + dv2_exec * v2_hat[1],
        pre_burn2.v[2] + dv2_exec * v2_hat[2],
    )
    final_state = State(r=pre_burn2.r, v=v_final, m=m2, t=pre_burn2.t)
    final_oe = orbital_elements_from_state(final_state, planet_model)

    executed_total = dv1_mag + dv2_mag
    shortfall = max(0.0, plan.total_delta_v_m_s.value - executed_total)
    sufficient = shortfall <= 1e-9

    radius_err = abs(_vec_norm(final_state.r) - plan.r2_m)
    speed_err = abs(_vec_norm(final_state.v) - plan.v_circ2_m_s.value)

    return HohmannExecutionResult(
        plan=plan,
        initial_state=s0,
        post_burn1_state=post_burn1,
        pre_burn2_state=pre_burn2,
        final_state=final_state,
        final_elements=final_oe,
        transfer_trajectory=tuple(traj),
        executed_delta_v1_m_s=dv1_exec,
        executed_delta_v2_m_s=dv2_exec,
        executed_total_delta_v_m_s=executed_total,
        propellant_used_kg=prop_used,
        remaining_propellant_kg=rem_prop,
        sufficient_delta_v=sufficient,
        shortfall_delta_v_m_s=shortfall,
        shortfall_stage_id=None if sufficient else (stage_id or "transfer_stage"),
        radius_error_m=radius_err,
        speed_error_m_s=speed_err,
        steps=steps,
        dt_s=dt,
    )


__all__ = [
    "DYNAMICS_MODEL_GRADE",
    "MISSION_MODEL_GRADE",
    "MISSION_MODEL_GRADE_LABEL",
    "PREVIEW_NOT_VERDICT_LABEL",
    "RHO_ATMOSPHERE_CEILING_KG_M3",
    "SPACE_MISSION_APPROXIMATION_LABELS",
    "SPACE_MISSION_OUT_OF_MODEL",
    "AscentResult",
    "AscentTrajectoryPoint",
    "AscentUncertainty",
    "HohmannExecutionResult",
    "HohmannTransferPlan",
    "InsertionFailureCause",
    "OrbitInsertionEvaluation",
    "OrbitRegime",
    "OrbitalElements",
    "PitchProgram",
    "SpaceMissionError",
    "SpaceSafetyLineError",
    "StageDeltaVDeficit",
    "StageFlightTelemetry",
    "WeaponNameRejectedError",
    "atmosphere_ceiling_m",
    "compute_hohmann_transfer",
    "evaluate_orbit_insertion",
    "execute_hohmann_transfer",
    "orbital_elements_from_state",
    "simulate_ascent",
]
