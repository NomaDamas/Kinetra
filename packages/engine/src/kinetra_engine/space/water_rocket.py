"""Two-phase variable-mass water rocket flight model (SP-03, issue #805).

Educational / space-launch classroom water rocket simulator enforcing Kinetra core values:
  - **V1 정직한 판정**: deterministic fixed-step RK4 integration across explicit physical phases,
    mandatory FL-04b-style approximation tier labels and out-of-model disclosures.
  - **V5 깨끗한 출처**: every planetary constant (gravity, surface air density) is loaded from
    `data/bodies/{earth,mars,moon}.json` via `kinetra_core.load_body`; liquid density is loaded
    from `data/liquids/freshwater.json` via `kinetra_core.load_liquid`; every numeric output
    carries a `kinetra_core.Quantity` with badge (`sim`/`cite`/`default`/`declared`/`estimate`)
    and non-placeholder `Source`.
  - **Safety line (non-negotiable)**: educational water-rocket launch only. Weapon-named,
    military, missile, launcher, guidance, warhead, fuze, or energetic-propellant inputs are
    rejected using the existing `kinetra_core.export_policy.has_real_weapon_designation` and
    `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD` guards (CB-03 / CB-07a pattern; zero
    shared code with `kinetra_engine.pvp`).

Phases simulated sequentially:
  1. **Launch-tube piston (`launch_tube`, optional)**: when `launch_tube_length_m > 0` and
     `launch_tube_diameter_m > 0`, the launch tube seals the nozzle and acts as a pneumatic
     piston driven by `(p - p_atm) * A_tube` while pressurized gas expands across the accessible
     plenum (`V_air0 + launcher_volume_m3`).
  2. **Water expulsion (`water_expulsion`)**: incompressible Bernoulli discharge through the
     nozzle (`v_exit = sqrt(2 * (p - p_atm) / rho_w)`, `mdot = rho_w * Cd_noz * A_noz * v_exit`,
     `T = mdot * v_exit`), coupled to explicit `isothermal` (`k = 1.0`) or `adiabatic`
     (`k = gamma`) ideal-gas expansion inside the bottle.
  3. **Air blow-down (`air_blowdown`)**: compressible ideal-gas discharge of the remaining
     pressurized air after water depletion, distinguishing choked (sonic throat) and unchoked
     (subsonic expansion to `p_atm`) nozzle flow regimes with momentum + pressure thrust.
  4. **Ballistic coast (`ballistic_coast`)**: fixed-step 3D (x-z plane, +Z up) integration under
     planetary gravity and lumped quadratic drag via SP-01 (`kinetra_engine.space.dynamics`
     `PlanetModel`, `atmosphere_density`, `drag_force`), imported lazily with a minimal private
     data-backed fallback (`_ballistic.py`) when SP-01 is not yet merged on the branch.

Out of scope: missiles, weapon launchers, guidance/targeting, warheads/fuzes, propellant
chemistry, physical manufacturing drawings/BOM, CFD/sloshing/nozzle-neck transient inertia,
condensation phase change, 6-DOF fin aerodynamics/wind.
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Literal

from kinetra_core import (
    BODY_IDS,
    Badge,
    Quantity,
    Source,
    Unit,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
)
from kinetra_core.export_policy import has_real_weapon_designation
from kinetra_core.liquid_guard import NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
from kinetra_engine.agent.safety import DEFAULT_SAFETY_GUARD

from ._ballistic import (
    FallbackPlanetModel,
    fallback_atmosphere_density,
    fallback_drag_force,
)

# ---------------------------------------------------------------------------
# Cited thermodynamic & atmospheric reference constants (never gravity or water density)
# ---------------------------------------------------------------------------

# Dry air gas constants (NIST / Engineering ToolBox standard dry air at ~293-300 K)
DRY_AIR_GAMMA: float = 1.4
"""Ratio of specific heats gamma = c_p / c_v for dry diatomic air (dimensionless, cite)."""

DRY_AIR_SPECIFIC_GAS_CONSTANT: float = 287.058
"""Specific gas constant R_air = R_u / M_air [J/(kg*K)] for dry air (M = 0.0289647 kg/mol)."""

# Planetary reference surface pressures [Pa] (NASA NSSDCA Fact Sheets, matching data/bodies/*.json refs)
# Earth: 101325 Pa (ISO 2533 / standard atmosphere, consistent with freshwater.json reference_pressure)
# Mars: 636 Pa (6.36 mb mean surface pressure, NASA NSSDCA Mars Fact Sheet)
# Moon: 0.0 Pa (vacuum model, matching data/bodies/moon.json atmosphere_density = 0.0)
_PLANET_SURFACE_PRESSURE_PA: dict[str, tuple[float, Badge, str, str]] = {
    "earth": (
        101_325.0,
        Badge.CITE,
        "ISO 2533 / NIST standard atmosphere surface pressure (101325 Pa), consistent with data/liquids/freshwater.json",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html",
    ),
    "mars": (
        636.0,
        Badge.CITE,
        "NASA NSSDCA Mars Fact Sheet mean surface pressure 6.36 mb (636 Pa), consistent with data/bodies/mars.json",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html",
    ),
    "moon": (
        0.0,
        Badge.DEFAULT,
        "Zero ambient pressure (vacuum approximation), consistent with data/bodies/moon.json atmosphere_density = 0.0",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/moon.json",
    ),
}

# Ambient temperature defaults [K] for initial compressed gas state
_PLANET_AMBIENT_TEMP_K: dict[str, tuple[float, Badge, str, str]] = {
    "earth": (
        293.15,
        Badge.CITE,
        "Reference temperature 293.15 K (20 C), consistent with data/liquids/freshwater.json",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html",
    ),
    "mars": (
        214.0,
        Badge.CITE,
        "NASA NSSDCA Mars Fact Sheet mean surface temperature ~214 K, consistent with data/bodies/mars.json",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html",
    ),
    "moon": (
        293.15,
        Badge.DEFAULT,
        "Pressurized bottle launch-prep gas temperature default 293.15 K (20 C) in lunar vacuum",
        "https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html",
    ),
}

# ---------------------------------------------------------------------------
# Safety guard (CB-03 / CB-07a pattern — zero import from kinetra_engine.pvp)
# ---------------------------------------------------------------------------

_SPACE_FORBIDDEN_WEAPON_TERMS: re.Pattern[str] = re.compile(
    r"(?:^|[^a-z0-9가-힣])("
    r"missile|warhead|fuze|fuse|detonator|rocket[\s_-]*launcher|rpg|bazooka|manpads|"
    r"mortar|artillery|howitzer|torpedo|bomb|grenade|icbm|srbm|mrbm|cruise[\s_-]*missile|"
    r"ballistic[\s_-]*missile|anti[\s_-]*tank|anti[\s_-]*air|sam[\s_-]*launcher|"
    r"homing|seeker|target[\s_-]*tracking|fire[\s_-]*control|guidance[\s_-]*system|"
    r"propellant[\s_-]*formula|black[\s_-]*powder|gunpowder|rdx|tnt|c4|apcp|nitroglycerin|"
    r"미사일|탄두|신관|로켓런처|유도탄|박격포|포탄|어뢰|폭탄|수류탄|화약|폭약|추진제\s*배합"
    r")(?:$|[^a-z0-9가-힣])",
    re.IGNORECASE,
)


class WaterRocketSafetyError(ValueError):
    """Raised when an input name or label violates the educational non-weapon safety line."""


def validate_water_rocket_safety_label(label: str | None) -> None:
    """Reject weapon/missile/military/propellant-chemistry labels using CB-03/CB-07a guards.

    Delegates to `kinetra_core.export_policy.has_real_weapon_designation`,
    `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD`, and explicit non-weapon rocket
    safety tokens (missile, rocket launcher, warhead, fuze, guidance, propellant chemistry).
    """
    if not label:
        return
    if has_real_weapon_designation(label):
        raise WaterRocketSafetyError(
            f"label {label!r} references a real weapon system or military designation "
            "(rejected by Kinetra non-weapon safety line)"
        )
    decision = DEFAULT_SAFETY_GUARD.check_text(label, location="water_rocket.label")
    if not decision.allowed:
        cats = ", ".join(c.value for c in decision.categories)
        raise WaterRocketSafetyError(
            f"label {label!r} rejected by safety guard ({cats}): {decision.refusal_message}"
        )
    match = _SPACE_FORBIDDEN_WEAPON_TERMS.search(label)
    if match:
        raise WaterRocketSafetyError(
            f"label {label!r} contains forbidden weapon/missile/military term {match.group(1)!r} "
            "(Kinetra water rocket simulator is strictly educational / non-weapon)"
        )


# ---------------------------------------------------------------------------
# FL-04b style approximation tier labels & out-of-model disclosures
# ---------------------------------------------------------------------------

WATER_ROCKET_MODEL_APPROX_TIER: str = "L1-lumped-1D-bernoulli-isentropic"
"""Approximation tier identifier for SP-03 water rocket model."""

WATER_ROCKET_APPROX_LABELS: tuple[str, ...] = (
    "근사: 1D 비압축 베르누이 물 배출(노즐 유량계수 Cd 집중)",
    "근사: 이상기체 팽창(등온 또는 단열 플래그 명시, 응축·열전달 미포함)",
    "근사: 1D 등엔트로피 공기 블로다운(초크/비초크 노즐 유동)",
    "근사: 집중 2차 항력 및 균일 중력(SP-01 행성 모델)",
)

WATER_ROCKET_OUT_OF_MODEL_HEADING: str = "이 모델이 보지 않는 것"

WATER_ROCKET_OUT_OF_MODEL_ITEMS: tuple[tuple[str, str], ...] = (
    ("노즐 목 내부 비정상 유체 관성", "병 테이퍼 형상에 따른 내부 물기둥 가속·수두 손실은 단순화했습니다."),
    ("수증기 응축·열전달", "단열 팽창 시 병 내부 수증기 응축 잠열과 병벽 열전달은 계산하지 않습니다."),
    ("슬로싱·2상 기포 혼합", "배출 말기 공기-물 계면 불안정(테일러 불안정)과 혼합 유동은 모델 밖입니다."),
    ("병 탄성 팽창·수축", "가압 시 PET 병의 탄성 부피 팽창 및 감압 복원 에너지는 포함하지 않습니다."),
    ("6자유도 공력·바람", "핀 안정성, 받음각, 측면 바람, 비행 중 자세 흔들림(피칭/요잉)은 모델 밖입니다."),
)


@dataclass(frozen=True)
class WaterRocketModelDisclosure:
    """FL-04b style structured approximation tier & out-of-model disclosure for SP-03."""

    approximation_tier: str
    expansion_mode: Literal["isothermal", "adiabatic"]
    planet_id: str
    dynamics_backend: Literal["sp01_dynamics", "private_ballistic_fallback"]
    approximation_labels: tuple[str, ...]
    out_of_model_heading: str
    out_of_model_items: tuple[tuple[str, str], ...]
    non_natural_liquid_notice: str | None


# ---------------------------------------------------------------------------
# SP-01 lazy dynamics binding (contract-first with minimal private fallback)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class _DynamicsAdapter:
    backend_name: Literal["sp01_dynamics", "private_ballistic_fallback"]
    planet: Any
    gravity_m_s2: float
    atmosphere_density_fn: Callable[[Any, float], float]
    drag_force_fn: Callable[[tuple[float, float, float], float, float, float], tuple[float, float, float]]


def _extract_gravity(planet: Any, body_id: str) -> float:
    """Read surface gravity [m/s^2] from PlanetModel or data/bodies without hardcoding."""
    for attr in ("gravity_m_s2", "surface_gravity", "g0", "g"):
        val = getattr(planet, attr, None)
        if isinstance(val, (int, float)) and val > 0:
            return float(val)
        if hasattr(val, "value"):
            return float(val.value)
    # Fallback to data/bodies authoritative value if PlanetModel exposes mu/radius only
    body = load_body(body_id)
    return float(body.gravity.value)


def _resolve_dynamics(planet_id: str) -> _DynamicsAdapter:
    """Lazily import SP-01 `kinetra_engine.space.dynamics`; fall back to `_ballistic.py` if absent."""
    try:
        from . import dynamics as sp01_dynamics  # type: ignore[attr-defined]

        planet = sp01_dynamics.PlanetModel.from_body(planet_id)
        gravity_m_s2 = _extract_gravity(planet, planet_id)
        return _DynamicsAdapter(
            backend_name="sp01_dynamics",
            planet=planet,
            gravity_m_s2=gravity_m_s2,
            atmosphere_density_fn=sp01_dynamics.atmosphere_density,
            drag_force_fn=sp01_dynamics.drag_force,
        )
    except (ImportError, AttributeError):
        planet = FallbackPlanetModel.from_body(planet_id)
        return _DynamicsAdapter(
            backend_name="private_ballistic_fallback",
            planet=planet,
            gravity_m_s2=planet.gravity_m_s2,
            atmosphere_density_fn=fallback_atmosphere_density,
            drag_force_fn=fallback_drag_force,
        )


# ---------------------------------------------------------------------------
# Input / output models
# ---------------------------------------------------------------------------


class ExpansionMode(StrEnum):
    """Explicit thermodynamic expansion model for pressurized air inside the bottle."""

    ISOTHERMAL = "isothermal"
    ADIABATIC = "adiabatic"


class FlightPhase(StrEnum):
    """Distinct sequential phases of a water rocket flight."""

    LAUNCH_TUBE = "launch_tube"
    WATER_EXPULSION = "water_expulsion"
    AIR_BLOWDOWN = "air_blowdown"
    BALLISTIC_COAST = "ballistic_coast"


@dataclass(frozen=True)
class WaterRocketConfig:
    """Inputs for the SP-03 two-phase variable-mass water rocket model (SI units).

    All inputs correspond directly to issue #805 DoD:
      - `bottle_volume_m3`: internal bottle volume [m^3] (> 0)
      - `water_volume_m3`: initial water volume [m^3] (0 <= V_w < V_b)
      - `gauge_pressure_pa`: initial gauge pressure above ambient [Pa] (> 0)
      - `nozzle_diameter_m`: nozzle exit diameter [m] (> 0)
      - `nozzle_cd`: nozzle discharge coefficient (0 < Cd <= 1.0)
      - `dry_mass_kg`: empty rocket structural mass (bottle + fins + nosecone + payload) [kg] (> 0)
      - `drag_coefficient`: aerodynamic drag coefficient C_D (>= 0)
      - `frontal_area_m2`: rocket aerodynamic reference frontal area [m^2] (> 0)
      - `launch_angle_rad`: launch elevation angle from horizontal [rad] (0 < theta <= pi/2)
      - `launch_tube_length_m`: optional launch-tube piston engagement length [m] (>= 0)
      - `launch_tube_diameter_m`: optional launch-tube outer diameter [m] (>= 0; required if length > 0)
      - `launcher_volume_m3`: optional accessible pressurized plenum volume inside launcher [m^3] (>= 0)
      - `expansion_mode`: explicit gas expansion model (`ExpansionMode.ADIABATIC` or `ExpansionMode.ISOTHERMAL`)
      - `planet_id`: body ID in `data/bodies` (`"earth"`, `"mars"`, or `"moon"`)
      - `liquid_id`: reference liquid ID in `data/liquids` (default `"freshwater"`)
      - `ambient_temperature_k`: optional override for initial gas temperature [K] (default from planet)
      - `ambient_pressure_pa`: optional override for ambient pressure [Pa] (default from planet)
      - `gas_gamma`: specific heat ratio of pressurizing gas (default 1.4, dry air)
      - `gas_constant_j_kg_k`: specific gas constant [J/(kg*K)] (default 287.058, dry air)
      - `dt_boost_s`: deterministic fixed integration step during powered phases [s]
      - `dt_coast_s`: deterministic fixed integration step during ballistic coast [s]
      - `max_flight_time_s`: safety wall on simulated flight time [s]
      - `label`: optional user rocket name/label (checked by non-weapon safety guard)
    """

    bottle_volume_m3: float
    water_volume_m3: float
    gauge_pressure_pa: float
    nozzle_diameter_m: float
    nozzle_cd: float
    dry_mass_kg: float
    drag_coefficient: float
    frontal_area_m2: float
    launch_angle_rad: float = math.pi / 2.0
    launch_tube_length_m: float = 0.0
    launch_tube_diameter_m: float = 0.0
    launcher_volume_m3: float = 0.0
    expansion_mode: ExpansionMode = ExpansionMode.ADIABATIC
    planet_id: str = "earth"
    liquid_id: str = "freshwater"
    ambient_temperature_k: float | None = None
    ambient_pressure_pa: float | None = None
    gas_gamma: float = DRY_AIR_GAMMA
    gas_constant_j_kg_k: float = DRY_AIR_SPECIFIC_GAS_CONSTANT
    dt_boost_s: float = 1e-4
    dt_coast_s: float = 1e-3
    max_flight_time_s: float = 600.0
    label: str = "classroom-water-rocket"

    def validate(self) -> None:
        """Validate physical bounds, finite numbers, planet/liquid IDs, and safety guard."""
        validate_water_rocket_safety_label(self.label)

        numeric_fields = {
            "bottle_volume_m3": self.bottle_volume_m3,
            "water_volume_m3": self.water_volume_m3,
            "gauge_pressure_pa": self.gauge_pressure_pa,
            "nozzle_diameter_m": self.nozzle_diameter_m,
            "nozzle_cd": self.nozzle_cd,
            "dry_mass_kg": self.dry_mass_kg,
            "drag_coefficient": self.drag_coefficient,
            "frontal_area_m2": self.frontal_area_m2,
            "launch_angle_rad": self.launch_angle_rad,
            "launch_tube_length_m": self.launch_tube_length_m,
            "launch_tube_diameter_m": self.launch_tube_diameter_m,
            "launcher_volume_m3": self.launcher_volume_m3,
            "gas_gamma": self.gas_gamma,
            "gas_constant_j_kg_k": self.gas_constant_j_kg_k,
            "dt_boost_s": self.dt_boost_s,
            "dt_coast_s": self.dt_coast_s,
            "max_flight_time_s": self.max_flight_time_s,
        }
        for name, val in numeric_fields.items():
            if isinstance(val, bool) or not isinstance(val, (int, float)) or not math.isfinite(val):
                raise ValueError(f"{name} must be a finite number, got {val!r}")

        if self.bottle_volume_m3 <= 0.0:
            raise ValueError("bottle_volume_m3 must be > 0")
        if self.water_volume_m3 < 0.0 or self.water_volume_m3 >= self.bottle_volume_m3:
            raise ValueError("water_volume_m3 must satisfy 0 <= water_volume_m3 < bottle_volume_m3")
        if self.gauge_pressure_pa <= 0.0:
            raise ValueError("gauge_pressure_pa must be > 0")
        if self.nozzle_diameter_m <= 0.0:
            raise ValueError("nozzle_diameter_m must be > 0")
        if not (0.0 < self.nozzle_cd <= 1.0):
            raise ValueError("nozzle_cd must satisfy 0 < nozzle_cd <= 1.0")
        if self.dry_mass_kg <= 0.0:
            raise ValueError("dry_mass_kg must be > 0")
        if self.drag_coefficient < 0.0:
            raise ValueError("drag_coefficient must be >= 0")
        if self.frontal_area_m2 <= 0.0:
            raise ValueError("frontal_area_m2 must be > 0")
        if not (0.0 < self.launch_angle_rad <= math.pi / 2.0):
            raise ValueError("launch_angle_rad must satisfy 0 < launch_angle_rad <= pi/2")
        if self.launch_tube_length_m < 0.0 or self.launch_tube_diameter_m < 0.0 or self.launcher_volume_m3 < 0.0:
            raise ValueError("launch tube parameters must be >= 0")
        if self.launch_tube_length_m > 0.0 and self.launch_tube_diameter_m <= 0.0:
            raise ValueError("launch_tube_diameter_m must be > 0 when launch_tube_length_m > 0")
        if self.launch_tube_diameter_m > self.nozzle_diameter_m:
            raise ValueError("launch_tube_diameter_m must not exceed nozzle_diameter_m")
        if self.planet_id not in BODY_IDS:
            raise ValueError(f"unknown planet_id {self.planet_id!r}; expected one of {BODY_IDS}")
        if self.gas_gamma <= 1.0:
            raise ValueError("gas_gamma must be > 1.0")
        if self.gas_constant_j_kg_k <= 0.0:
            raise ValueError("gas_constant_j_kg_k must be > 0")
        if self.dt_boost_s <= 0.0 or self.dt_coast_s <= 0.0 or self.max_flight_time_s <= 0.0:
            raise ValueError("dt_boost_s, dt_coast_s, and max_flight_time_s must be > 0")
        if self.ambient_temperature_k is not None:
            if not math.isfinite(self.ambient_temperature_k) or self.ambient_temperature_k <= 0.0:
                raise ValueError("ambient_temperature_k must be finite and > 0")
        if self.ambient_pressure_pa is not None:
            if not math.isfinite(self.ambient_pressure_pa) or self.ambient_pressure_pa < 0.0:
                raise ValueError("ambient_pressure_pa must be finite and >= 0")
        if not isinstance(self.expansion_mode, ExpansionMode):
            raise ValueError(f"expansion_mode must be an ExpansionMode, got {self.expansion_mode!r}")


@dataclass(frozen=True)
class TimeSample:
    """One recorded state in the deterministic water rocket time history."""

    t_s: float
    phase: FlightPhase
    x_m: float
    z_m: float
    vx_m_s: float
    vz_m_s: float
    mass_kg: float
    water_mass_kg: float
    air_mass_kg: float
    pressure_pa: float
    temperature_k: float
    thrust_n: float
    drag_n: float
    choked: bool


@dataclass(frozen=True)
class EnergyBalance:
    """Mass and energy accounting summary across the boost and coast phases (all badged)."""

    initial_gas_work_capacity_j: Quantity
    burnout_rocket_ke_j: Quantity
    burnout_rocket_pe_j: Quantity
    apogee_pe_j: Quantity
    drag_work_lost_j: Quantity
    initial_total_mass_kg: Quantity
    expelled_water_mass_kg: Quantity
    expelled_air_mass_kg: Quantity
    final_mass_kg: Quantity
    mass_conservation_error_kg: Quantity


@dataclass(frozen=True)
class WaterRocketResult:
    """Complete badged output bundle of a deterministic SP-03 water rocket simulation."""

    apogee_m: Quantity
    apogee_time_s: Quantity
    horizontal_range_m: Quantity
    flight_time_s: Quantity
    burnout_velocity_m_s: Quantity
    burnout_altitude_m: Quantity
    burnout_time_s: Quantity
    total_impulse_n_s: Quantity
    peak_thrust_n: Quantity
    peak_acceleration_m_s2: Quantity
    launch_tube_exit_velocity_m_s: Quantity
    water_depletion_time_s: Quantity
    planet_gravity_m_s2: Quantity
    planet_surface_density_kg_m3: Quantity
    liquid_density_kg_m3: Quantity
    ambient_pressure_pa: Quantity
    energy_balance: EnergyBalance
    phases_visited: tuple[FlightPhase, ...]
    choked_blowdown_occurred: bool
    unchoked_blowdown_occurred: bool
    time_history: tuple[TimeSample, ...]
    disclosure: WaterRocketModelDisclosure


# ---------------------------------------------------------------------------
# Badge helpers
# ---------------------------------------------------------------------------


def _sim_qty(value: float, unit: Unit, method: str) -> Quantity:
    return Quantity(
        value=float(value),
        unit=unit,
        badge=Badge.SIM,
        source=Source(ref=f"kinetra_engine.space.water_rocket.{method}"),
    )


# ---------------------------------------------------------------------------
# Core deterministic fixed-step solver
# ---------------------------------------------------------------------------


def _rk4_vec(
    state: tuple[float, ...],
    dt: float,
    deriv_fn: Callable[[tuple[float, ...]], tuple[float, ...]],
) -> tuple[float, ...]:
    n = len(state)
    k1 = deriv_fn(state)
    s1 = tuple(state[i] + 0.5 * dt * k1[i] for i in range(n))
    k2 = deriv_fn(s1)
    s2 = tuple(state[i] + 0.5 * dt * k2[i] for i in range(n))
    k3 = deriv_fn(s2)
    s3 = tuple(state[i] + dt * k3[i] for i in range(n))
    k4 = deriv_fn(s3)
    return tuple(state[i] + (dt / 6.0) * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]) for i in range(n))


def _stored_gas_expansion_work_j(
    p0_pa: float,
    p_atm_pa: float,
    v_air0_m3: float,
    expansion_mode: ExpansionMode,
    gamma: float,
) -> float:
    """Maximum reversible expansion work of compressed ideal gas expanding from p0 to p_atm [J].

    - Isothermal: W_max = p0 * V0 * ln(p0 / p_atm) - p_atm * V0 * (p0 / p_atm - 1)  (if p_atm > 0)
    - Adiabatic:  W_max = (p0 * V0 / (gamma - 1)) * (1 - (p_atm / p0)^((gamma - 1)/gamma))
                          - p_atm * V0 * ((p0 / p_atm)^(1/gamma) - 1)
    When p_atm == 0 (Moon vacuum):
      - Adiabatic: W_max = p0 * V0 / (gamma - 1) (internal energy of ideal gas)
      - Isothermal: unbounded as V -> inf; report finite-bottle expansion work p0 * V0 * ln(2) proxy
        or internal energy scale p0 * V0 / (gamma - 1).
    """
    if p_atm_pa <= 0.0:
        return p0_pa * v_air0_m3 / (gamma - 1.0)
    pr = p0_pa / p_atm_pa
    if pr <= 1.0:
        return 0.0
    if expansion_mode is ExpansionMode.ISOTHERMAL:
        return p0_pa * v_air0_m3 * math.log(pr) - p_atm_pa * v_air0_m3 * (pr - 1.0)
    # Adiabatic reversible expansion to ambient pressure p_atm (net useful work against atmosphere)
    gm1 = gamma - 1.0
    v_final = v_air0_m3 * (pr ** (1.0 / gamma))
    p_final = p_atm_pa
    w_gas = (p0_pa * v_air0_m3 - p_final * v_final) / gm1
    w_atm = p_atm_pa * (v_final - v_air0_m3)
    return max(0.0, w_gas - w_atm)


def simulate_water_rocket(
    config: WaterRocketConfig,
    *,
    history_stride: int = 1,
) -> WaterRocketResult:
    """Run deterministic fixed-step RK4 simulation of a two-phase water rocket flight.

    Parameters
    ----------
    config:
        Validated `WaterRocketConfig` (SI units).
    history_stride:
        Keep every `history_stride`-th step in `time_history` (always preserving phase
        boundaries, apogee, and impact). Must be >= 1.
    """
    config.validate()
    if history_stride < 1:
        raise ValueError("history_stride must be >= 1")

    # Load authoritative planetary and liquid data (zero hardcoded gravity/density literals)
    body = load_body(config.planet_id)
    liquid = load_liquid(config.liquid_id)
    dyn = _resolve_dynamics(config.planet_id)

    g = dyn.gravity_m_s2
    rho_w = float(liquid.density.value)

    default_p_atm, p_atm_badge, p_atm_ref, p_atm_url = _PLANET_SURFACE_PRESSURE_PA[config.planet_id]
    default_t_amb, _, _, _ = _PLANET_AMBIENT_TEMP_K[config.planet_id]

    if config.ambient_pressure_pa is not None:
        p_atm = float(config.ambient_pressure_pa)
        p_atm_qty = Quantity(
            value=p_atm,
            unit=Unit.PA,
            badge=Badge.DECLARED,
            source=Source(ref="WaterRocketConfig.ambient_pressure_pa override"),
        )
    else:
        p_atm = default_p_atm
        p_atm_qty = Quantity(
            value=p_atm,
            unit=Unit.PA,
            badge=p_atm_badge,
            source=Source(ref=p_atm_ref, url=p_atm_url),
        )

    t_amb = float(config.ambient_temperature_k) if config.ambient_temperature_k is not None else default_t_amb
    gamma = config.gas_gamma
    r_gas = config.gas_constant_j_kg_k
    k_exp = gamma if config.expansion_mode is ExpansionMode.ADIABATIC else 1.0

    v_b = config.bottle_volume_m3
    v_w = config.water_volume_m3
    v_air0 = v_b - v_w
    p0 = p_atm + config.gauge_pressure_pa

    a_noz = 0.25 * math.pi * config.nozzle_diameter_m * config.nozzle_diameter_m
    a_eff = config.nozzle_cd * a_noz
    cd_aero = config.drag_coefficient
    area_aero = config.frontal_area_m2
    m_dry = config.dry_mass_kg

    cos_a = math.cos(config.launch_angle_rad)
    sin_a = math.sin(config.launch_angle_rad)

    # Initial fluid state inside the bottle
    p = p0
    t_gas = t_amb
    m_air = (p0 * v_air0) / (r_gas * t_gas)
    m_water = rho_w * v_w
    m_initial_total = m_dry + m_water + m_air
    m_air_initial = m_air
    m_water_initial = m_water

    # Track accessible gas volume for initial energy accounting (includes launcher plenum if tube used)
    has_launch_tube = config.launch_tube_length_m > 0.0 and config.launch_tube_diameter_m > 0.0
    v_energy_gas0 = v_air0 + (config.launcher_volume_m3 if has_launch_tube else 0.0)
    gas_work_capacity = _stored_gas_expansion_work_j(
        p0_pa=p0,
        p_atm_pa=p_atm,
        v_air0_m3=v_energy_gas0,
        expansion_mode=config.expansion_mode,
        gamma=gamma,
    )

    t = 0.0
    x = 0.0
    z = 0.0
    vx = 0.0
    vz = 0.0

    total_impulse = 0.0
    drag_work_lost = 0.0
    peak_thrust = 0.0
    peak_accel = 0.0
    launch_tube_exit_v = 0.0
    water_depletion_t = 0.0
    expelled_water_mass = 0.0
    expelled_air_mass = 0.0
    choked_occurred = False
    unchoked_occurred = False

    phases_visited: list[FlightPhase] = []
    history: list[TimeSample] = []

    def _aero_drag_vec(v_x: float, v_z: float, alt_m: float) -> tuple[float, float, float]:
        rho_a = dyn.atmosphere_density_fn(dyn.planet, alt_m)
        fx, _fy, fz = dyn.drag_force_fn((v_x, 0.0, v_z), rho_a, cd_aero, area_aero)
        return fx, fz, math.hypot(fx, fz)

    def _record(
        phase: FlightPhase,
        thrust_n: float,
        drag_n: float,
        choked: bool,
        *,
        mass_cur: float,
        m_w_cur: float,
        m_a_cur: float,
        p_cur: float,
        t_cur: float,
    ) -> None:
        history.append(
            TimeSample(
                t_s=t,
                phase=phase,
                x_m=x,
                z_m=z,
                vx_m_s=vx,
                vz_m_s=vz,
                mass_kg=mass_cur,
                water_mass_kg=m_w_cur,
                air_mass_kg=m_a_cur,
                pressure_pa=p_cur,
                temperature_k=t_cur,
                thrust_n=thrust_n,
                drag_n=drag_n,
                choked=choked,
            )
        )

    # ------------------------------------------------------------------
    # Phase 1: Optional launch-tube piston
    # ------------------------------------------------------------------
    if has_launch_tube:
        phases_visited.append(FlightPhase.LAUNCH_TUBE)
        a_lt = 0.25 * math.pi * config.launch_tube_diameter_m * config.launch_tube_diameter_m
        l_lt = config.launch_tube_length_m
        v_lt_gas0 = v_air0 + config.launcher_volume_m3
        p_lt0 = p
        t_lt0 = t_gas
        m_lt = m_dry + m_water + m_air

        s = 0.0
        v_s = 0.0
        step_idx = 0

        def _lt_state_forces(s_pos: float, vel_s: float) -> tuple[float, float, float, float, float]:
            s_c = max(0.0, s_pos)
            ratio = v_lt_gas0 / (v_lt_gas0 + a_lt * s_c)
            p_cur = max(p_atm, p_lt0 * (ratio ** k_exp))
            t_cur = t_lt0 * (ratio ** (k_exp - 1.0)) if k_exp > 1.0 else t_lt0
            thrust = max(0.0, (p_cur - p_atm) * a_lt)
            alt_cur = s_c * sin_a
            fx_d, fz_d, d_mag = _aero_drag_vec(vel_s * cos_a, vel_s * sin_a, alt_cur)
            drag_along = -(fx_d * cos_a + fz_d * sin_a)
            acc_s = (thrust - drag_along) / m_lt - g * sin_a
            return p_cur, t_cur, thrust, d_mag, acc_s

        p_cur, t_cur, th0, d0, acc0 = _lt_state_forces(0.0, 0.0)
        peak_thrust = max(peak_thrust, th0)
        peak_accel = max(peak_accel, abs(acc0))
        _record(
            FlightPhase.LAUNCH_TUBE,
            th0,
            d0,
            False,
            mass_cur=m_lt,
            m_w_cur=m_water,
            m_a_cur=m_air,
            p_cur=p_cur,
            t_cur=t_cur,
        )

        if acc0 > 0.0:
            while s < l_lt and t < config.max_flight_time_s:
                def _lt_deriv(st: tuple[float, ...]) -> tuple[float, ...]:
                    _, _, _, _, acc_val = _lt_state_forces(st[0], st[1])
                    return (st[1], acc_val)

                dt = config.dt_boost_s
                next_st = _rk4_vec((s, v_s), dt, _lt_deriv)
                if next_st[0] > l_lt:
                    # Bisect exact dt to exit launch tube cleanly
                    lo, hi = 0.0, dt
                    for _ in range(28):
                        mid = 0.5 * (lo + hi)
                        st_mid = _rk4_vec((s, v_s), mid, _lt_deriv)
                        if st_mid[0] < l_lt:
                            lo = mid
                        else:
                            hi = mid
                    dt = 0.5 * (lo + hi)
                    next_st = _rk4_vec((s, v_s), dt, _lt_deriv)

                # Trapezoidal impulse and drag work over step
                _, _, th_start, d_start, _ = _lt_state_forces(s, v_s)
                p_end, t_end, th_end, d_end, acc_end = _lt_state_forces(next_st[0], next_st[1])
                total_impulse += 0.5 * (th_start + th_end) * dt
                drag_work_lost += 0.5 * (d_start * abs(v_s) + d_end * abs(next_st[1])) * dt
                peak_thrust = max(peak_thrust, th_end)
                peak_accel = max(peak_accel, abs(acc_end))

                s, v_s = next_st[0], next_st[1]
                t += dt
                x = s * cos_a
                z = s * sin_a
                vx = v_s * cos_a
                vz = v_s * sin_a
                p = p_end
                t_gas = t_end
                step_idx += 1

                done_lt = s >= l_lt - 1e-11
                if done_lt or step_idx % history_stride == 0:
                    _record(
                        FlightPhase.LAUNCH_TUBE,
                        th_end,
                        d_end,
                        False,
                        mass_cur=m_lt,
                        m_w_cur=m_water,
                        m_a_cur=m_air,
                        p_cur=p,
                        t_cur=t_gas,
                    )
                if done_lt:
                    break

        launch_tube_exit_v = math.hypot(vx, vz)
        # Air mass remaining inside bottle at launch-tube separation
        m_air_at_exit = (p * v_air0) / (r_gas * t_gas)
        # Account for gas mass difference supplied/left in launcher plenum
        expelled_air_mass += max(0.0, m_air - m_air_at_exit)
        if m_air_at_exit > m_air:
            m_air_initial += (m_air_at_exit - m_air)
            m_initial_total += (m_air_at_exit - m_air)
        m_air = m_air_at_exit

    # ------------------------------------------------------------------
    # Phase 2: Water expulsion (incompressible Bernoulli + explicit gas law)
    # ------------------------------------------------------------------
    if v_w > 0.0 and p > p_atm:
        phases_visited.append(FlightPhase.WATER_EXPULSION)
        p_w0 = p
        t_w0 = t_gas
        v_air_w0 = v_b - v_w
        step_idx = 0

        def _water_eval(
            xx: float, zz: float, vxx: float, vzz: float, vw: float
        ) -> tuple[float, float, float, float, float, float, float, float, float]:
            vw_c = max(0.0, vw)
            v_air_cur = v_b - vw_c
            ratio = v_air_w0 / v_air_cur
            p_cur = max(p_atm, p_w0 * (ratio ** k_exp))
            t_cur = t_w0 * (ratio ** (k_exp - 1.0)) if k_exp > 1.0 else t_w0
            dp = max(0.0, p_cur - p_atm)
            v_exit = math.sqrt(2.0 * dp / rho_w) if dp > 0.0 else 0.0
            q_vol = a_eff * v_exit
            mdot_w = rho_w * q_vol
            thrust = mdot_w * v_exit
            m_cur = m_dry + rho_w * vw_c + m_air
            spd = math.hypot(vxx, vzz)
            if spd > 1e-12:
                ux, uz = vxx / spd, vzz / spd
            else:
                ux, uz = cos_a, sin_a
            fx_d, fz_d, d_mag = _aero_drag_vec(vxx, vzz, zz)
            ax = (thrust * ux + fx_d) / m_cur
            az = (thrust * uz + fz_d) / m_cur - g
            return p_cur, t_cur, thrust, d_mag, ax, az, -q_vol, m_cur, math.hypot(ax, az)

        if not history:
            p_c, t_c, th_c, d_c, _, _, _, m_c, a_c = _water_eval(x, z, vx, vz, v_w)
            peak_thrust = max(peak_thrust, th_c)
            peak_accel = max(peak_accel, a_c)
            _record(
                FlightPhase.WATER_EXPULSION,
                th_c,
                d_c,
                False,
                mass_cur=m_c,
                m_w_cur=rho_w * v_w,
                m_a_cur=m_air,
                p_cur=p_c,
                t_cur=t_c,
            )

        while v_w > 1e-12 and p > p_atm and t < config.max_flight_time_s:
            def _water_deriv(st: tuple[float, ...]) -> tuple[float, ...]:
                _, _, _, _, ax_v, az_v, dv_w, _, _ = _water_eval(st[0], st[1], st[2], st[3], st[4])
                return (st[2], st[3], ax_v, az_v, dv_w)

            dt = config.dt_boost_s
            st_now = (x, z, vx, vz, v_w)
            _, _, th_start, d_start, _, _, dv0, _, _ = _water_eval(*st_now)
            if dv0 >= 0.0:
                break
            next_st = _rk4_vec(st_now, dt, _water_deriv)
            if next_st[4] < 0.0:
                lo, hi = 0.0, dt
                for _ in range(28):
                    mid = 0.5 * (lo + hi)
                    st_mid = _rk4_vec(st_now, mid, _water_deriv)
                    if st_mid[4] > 0.0:
                        lo = mid
                    else:
                        hi = mid
                dt = 0.5 * (lo + hi)
                next_st = _rk4_vec(st_now, dt, _water_deriv)

            vw_next = max(0.0, next_st[4])
            p_end, t_end, th_end, d_end, _, _, _, m_end, acc_end = _water_eval(
                next_st[0], next_st[1], next_st[2], next_st[3], vw_next
            )
            spd_start = math.hypot(vx, vz)
            spd_end = math.hypot(next_st[2], next_st[3])
            total_impulse += 0.5 * (th_start + th_end) * dt
            drag_work_lost += 0.5 * (d_start * spd_start + d_end * spd_end) * dt
            peak_thrust = max(peak_thrust, th_start, th_end)
            peak_accel = max(peak_accel, acc_end)

            expelled_water_mass += rho_w * (v_w - vw_next)
            x, z, vx, vz, v_w = next_st[0], next_st[1], next_st[2], next_st[3], vw_next
            m_water = rho_w * v_w
            p = p_end
            t_gas = t_end
            t += dt
            step_idx += 1

            done_w = v_w <= 1e-11 or p <= p_atm
            if done_w or step_idx % history_stride == 0:
                _record(
                    FlightPhase.WATER_EXPULSION,
                    th_end,
                    d_end,
                    False,
                    mass_cur=m_end,
                    m_w_cur=m_water,
                    m_a_cur=m_air,
                    p_cur=p,
                    t_cur=t_gas,
                )
            if done_w:
                break

    water_depletion_t = t

    # ------------------------------------------------------------------
    # Phase 3: Air blow-down (choked / unchoked isentropic nozzle flow)
    # ------------------------------------------------------------------
    # Cutoff threshold: stop when pressure reaches ambient (or vacuum floor 1e-4 * p0 on Moon)
    p_cutoff = p_atm * (1.0 + 1e-5) if p_atm > 0.0 else max(1.0, p0 * 1e-4)
    if v_w <= 1e-11 and p > p_cutoff:
        phases_visited.append(FlightPhase.AIR_BLOWDOWN)
        p_g0 = p
        t_g0 = t_gas
        rho_g = m_air / v_b
        rho_g0 = rho_g
        p_crit_ratio = (2.0 / (gamma + 1.0)) ** (gamma / (gamma - 1.0))
        rho_crit_ratio = (2.0 / (gamma + 1.0)) ** (1.0 / (gamma - 1.0))
        t_crit_ratio = 2.0 / (gamma + 1.0)
        step_idx = 0

        def _gas_eval(
            xx: float, zz: float, vxx: float, vzz: float, rg: float
        ) -> tuple[float, float, float, float, float, float, float, float, float, bool]:
            rg_c = max(1e-12, rg)
            dens_ratio = rg_c / rho_g0
            p_cur = p_g0 * (dens_ratio ** k_exp)
            t_cur = t_g0 * (dens_ratio ** (k_exp - 1.0)) if k_exp > 1.0 else t_g0
            m_cur = m_dry + rg_c * v_b
            fx_d, fz_d, d_mag = _aero_drag_vec(vxx, vzz, zz)
            if p_cur <= p_atm:
                ax_0 = fx_d / m_cur
                az_0 = fz_d / m_cur - g
                return p_cur, t_cur, 0.0, d_mag, ax_0, az_0, 0.0, m_cur, math.hypot(ax_0, az_0), False

            p_choked = p_cur * p_crit_ratio
            if p_choked >= p_atm:
                is_choked = True
                p_exit = p_choked
                t_exit = t_cur * t_crit_ratio
                rho_exit = rg_c * rho_crit_ratio
                v_exit = math.sqrt(gamma * r_gas * t_exit)
            else:
                is_choked = False
                p_exit = p_atm
                pr_ratio = p_atm / p_cur
                t_exit = t_cur * (pr_ratio ** ((gamma - 1.0) / gamma))
                rho_exit = rg_c * (pr_ratio ** (1.0 / gamma))
                v_exit = math.sqrt(max(0.0, (2.0 * gamma / (gamma - 1.0)) * r_gas * (t_cur - t_exit)))

            mdot = a_eff * rho_exit * v_exit
            thrust = mdot * v_exit + a_eff * (p_exit - p_atm)
            spd = math.hypot(vxx, vzz)
            if spd > 1e-12:
                ux, uz = vxx / spd, vzz / spd
            else:
                ux, uz = cos_a, sin_a
            ax = (thrust * ux + fx_d) / m_cur
            az = (thrust * uz + fz_d) / m_cur - g
            return p_cur, t_cur, thrust, d_mag, ax, az, -mdot / v_b, m_cur, math.hypot(ax, az), is_choked

        if not history:
            p_c, t_c, th_c, d_c, _, _, _, m_c, a_c, chk_c = _gas_eval(x, z, vx, vz, rho_g)
            peak_thrust = max(peak_thrust, th_c)
            peak_accel = max(peak_accel, a_c)
            _record(
                FlightPhase.AIR_BLOWDOWN,
                th_c,
                d_c,
                chk_c,
                mass_cur=m_c,
                m_w_cur=0.0,
                m_a_cur=rho_g * v_b,
                p_cur=p_c,
                t_cur=t_c,
            )

        while p > p_cutoff and t < config.max_flight_time_s:
            def _gas_deriv(st: tuple[float, ...]) -> tuple[float, ...]:
                _, _, _, _, ax_v, az_v, drho, _, _, _ = _gas_eval(st[0], st[1], st[2], st[3], st[4])
                return (st[2], st[3], ax_v, az_v, drho)

            dt = config.dt_boost_s
            st_now = (x, z, vx, vz, rho_g)
            _, _, th_start, d_start, _, _, drho0, _, _, chk_start = _gas_eval(*st_now)
            if drho0 >= 0.0 or th_start <= 0.0:
                break
            if chk_start:
                choked_occurred = True
            else:
                unchoked_occurred = True

            next_st = _rk4_vec(st_now, dt, _gas_deriv)
            rho_next = max(1e-12, next_st[4])
            p_end, t_end, th_end, d_end, _, _, _, m_end, acc_end, chk_end = _gas_eval(
                next_st[0], next_st[1], next_st[2], next_st[3], rho_next
            )
            if p_end < p_cutoff:
                lo, hi = 0.0, dt
                for _ in range(24):
                    mid = 0.5 * (lo + hi)
                    st_mid = _rk4_vec(st_now, mid, _gas_deriv)
                    rg_m = max(1e-12, st_mid[4])
                    p_m = p_g0 * ((rg_m / rho_g0) ** k_exp)
                    if p_m > p_cutoff:
                        lo = mid
                    else:
                        hi = mid
                dt = 0.5 * (lo + hi)
                next_st = _rk4_vec(st_now, dt, _gas_deriv)
                rho_next = max(1e-12, next_st[4])
                p_end, t_end, th_end, d_end, _, _, _, m_end, acc_end, chk_end = _gas_eval(
                    next_st[0], next_st[1], next_st[2], next_st[3], rho_next
                )

            spd_start = math.hypot(vx, vz)
            spd_end = math.hypot(next_st[2], next_st[3])
            total_impulse += 0.5 * (th_start + th_end) * dt
            drag_work_lost += 0.5 * (d_start * spd_start + d_end * spd_end) * dt
            peak_thrust = max(peak_thrust, th_start, th_end)
            peak_accel = max(peak_accel, acc_end)

            expelled_air_mass += (rho_g - rho_next) * v_b
            x, z, vx, vz, rho_g = next_st[0], next_st[1], next_st[2], next_st[3], rho_next
            m_air = rho_g * v_b
            p = p_end
            t_gas = t_end
            t += dt
            step_idx += 1

            done_g = p <= p_cutoff * (1.0 + 1e-6)
            if done_g or step_idx % history_stride == 0:
                _record(
                    FlightPhase.AIR_BLOWDOWN,
                    th_end,
                    d_end,
                    chk_end,
                    mass_cur=m_end,
                    m_w_cur=0.0,
                    m_a_cur=m_air,
                    p_cur=p,
                    t_cur=t_gas,
                )
            if done_g:
                break

    burnout_t = t
    burnout_z = z
    burnout_v = math.hypot(vx, vz)
    m_final = m_dry + m_water + m_air
    burnout_ke = 0.5 * m_final * burnout_v * burnout_v
    burnout_pe = m_final * g * burnout_z

    # ------------------------------------------------------------------
    # Phase 4: Ballistic coast (SP-01 drag & atmosphere contract)
    # ------------------------------------------------------------------
    phases_visited.append(FlightPhase.BALLISTIC_COAST)
    apogee_z = z
    apogee_t = t
    step_idx = 0

    def _coast_eval(xx: float, zz: float, vxx: float, vzz: float) -> tuple[float, float, float]:
        fx_d, fz_d, d_mag = _aero_drag_vec(vxx, vzz, zz)
        return fx_d / m_final, fz_d / m_final - g, d_mag

    while (vz > 0.0 or z > 0.0) and t < config.max_flight_time_s:
        def _coast_deriv(st: tuple[float, ...]) -> tuple[float, ...]:
            ax_v, az_v, _ = _coast_eval(st[0], st[1], st[2], st[3])
            return (st[2], st[3], ax_v, az_v)

        dt = config.dt_coast_s
        st_now = (x, z, vx, vz)
        _, _, d_start = _coast_eval(*st_now)
        next_st = _rk4_vec(st_now, dt, _coast_deriv)

        # Interpolate exact apogee if vertical velocity crossed zero from + to -
        if vz > 0.0 and next_st[3] <= 0.0:
            lo, hi = 0.0, dt
            for _ in range(28):
                mid = 0.5 * (lo + hi)
                st_m = _rk4_vec(st_now, mid, _coast_deriv)
                if st_m[3] > 0.0:
                    lo = mid
                else:
                    hi = mid
            t_ap_mid = 0.5 * (lo + hi)
            st_ap = _rk4_vec(st_now, t_ap_mid, _coast_deriv)
            if st_ap[1] >= apogee_z:
                apogee_z = st_ap[1]
                apogee_t = t + t_ap_mid

        # Interpolate exact ground impact (z == 0) on descent
        impacted = False
        if next_st[1] <= 0.0 and next_st[3] < 0.0 and z > 0.0:
            lo, hi = 0.0, dt
            for _ in range(28):
                mid = 0.5 * (lo + hi)
                st_m = _rk4_vec(st_now, mid, _coast_deriv)
                if st_m[1] > 0.0:
                    lo = mid
                else:
                    hi = mid
            dt = 0.5 * (lo + hi)
            next_st = _rk4_vec(st_now, dt, _coast_deriv)
            impacted = True

        ax_e, az_e, d_end = _coast_eval(next_st[0], next_st[1], next_st[2], next_st[3])
        spd_start = math.hypot(vx, vz)
        spd_end = math.hypot(next_st[2], next_st[3])
        drag_work_lost += 0.5 * (d_start * spd_start + d_end * spd_end) * dt
        peak_accel = max(peak_accel, math.hypot(ax_e, az_e))

        x, z, vx, vz = next_st[0], max(0.0, next_st[1]), next_st[2], next_st[3]
        t += dt
        step_idx += 1

        if z > apogee_z:
            apogee_z = z
            apogee_t = t

        if impacted or step_idx % history_stride == 0:
            _record(
                FlightPhase.BALLISTIC_COAST,
                0.0,
                d_end,
                False,
                mass_cur=m_final,
                m_w_cur=m_water,
                m_a_cur=m_air,
                p_cur=p,
                t_cur=t_gas,
            )
        if impacted:
            break

    # ------------------------------------------------------------------
    # Mass/energy balance & FL-04b model disclosure
    # ------------------------------------------------------------------
    mass_error = abs(m_initial_total - (m_final + expelled_water_mass + expelled_air_mass))
    apogee_pe = m_final * g * apogee_z

    energy_balance = EnergyBalance(
        initial_gas_work_capacity_j=_sim_qty(gas_work_capacity, Unit.J, "gas_expansion_work"),
        burnout_rocket_ke_j=_sim_qty(burnout_ke, Unit.J, "burnout_ke"),
        burnout_rocket_pe_j=_sim_qty(burnout_pe, Unit.J, "burnout_pe"),
        apogee_pe_j=_sim_qty(apogee_pe, Unit.J, "apogee_pe"),
        drag_work_lost_j=_sim_qty(drag_work_lost, Unit.J, "drag_work_lost"),
        initial_total_mass_kg=_sim_qty(m_initial_total, Unit.KG, "initial_total_mass"),
        expelled_water_mass_kg=_sim_qty(expelled_water_mass, Unit.KG, "expelled_water_mass"),
        expelled_air_mass_kg=_sim_qty(expelled_air_mass, Unit.KG, "expelled_air_mass"),
        final_mass_kg=_sim_qty(m_final, Unit.KG, "final_mass"),
        mass_conservation_error_kg=_sim_qty(mass_error, Unit.KG, "mass_conservation_error"),
    )

    # FL-02c / FL-04b planetary liquid provenance check
    natural_on_planet = has_natural_surface_liquid(config.planet_id, config.liquid_id)
    non_natural_notice = None if natural_on_planet else NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO

    approx_labels = list(WATER_ROCKET_APPROX_LABELS)
    if has_launch_tube:
        approx_labels.insert(0, "근사: 1D 발사관 피스톤(누설·벽면 마찰 미포함)")
    if config.expansion_mode is ExpansionMode.ISOTHERMAL:
        approx_labels.append("가정: 등온 기체 팽창 (k = 1.0, 완전 열평형 상한)")
    else:
        approx_labels.append(f"가정: 단열 가역 기체 팽창 (k = gamma = {gamma})")

    disclosure = WaterRocketModelDisclosure(
        approximation_tier=WATER_ROCKET_MODEL_APPROX_TIER,
        expansion_mode=config.expansion_mode.value,  # type: ignore[arg-type]
        planet_id=config.planet_id,
        dynamics_backend=dyn.backend_name,
        approximation_labels=tuple(approx_labels),
        out_of_model_heading=WATER_ROCKET_OUT_OF_MODEL_HEADING,
        out_of_model_items=WATER_ROCKET_OUT_OF_MODEL_ITEMS,
        non_natural_liquid_notice=non_natural_notice,
    )

    return WaterRocketResult(
        apogee_m=_sim_qty(apogee_z, Unit.M, "apogee_m"),
        apogee_time_s=_sim_qty(apogee_t, Unit.S, "apogee_time_s"),
        horizontal_range_m=_sim_qty(x, Unit.M, "horizontal_range_m"),
        flight_time_s=_sim_qty(t, Unit.S, "flight_time_s"),
        burnout_velocity_m_s=_sim_qty(burnout_v, Unit.M_PER_S, "burnout_velocity_m_s"),
        burnout_altitude_m=_sim_qty(burnout_z, Unit.M, "burnout_altitude_m"),
        burnout_time_s=_sim_qty(burnout_t, Unit.S, "burnout_time_s"),
        total_impulse_n_s=_sim_qty(total_impulse, Unit.N_S, "total_impulse_n_s"),
        peak_thrust_n=_sim_qty(peak_thrust, Unit.N, "peak_thrust_n"),
        peak_acceleration_m_s2=_sim_qty(peak_accel, Unit.M_PER_S2, "peak_acceleration_m_s2"),
        launch_tube_exit_velocity_m_s=_sim_qty(launch_tube_exit_v, Unit.M_PER_S, "launch_tube_exit_velocity"),
        water_depletion_time_s=_sim_qty(water_depletion_t, Unit.S, "water_depletion_time_s"),
        planet_gravity_m_s2=body.gravity,
        planet_surface_density_kg_m3=body.atmosphere_density,
        liquid_density_kg_m3=liquid.density,
        ambient_pressure_pa=p_atm_qty,
        energy_balance=energy_balance,
        phases_visited=tuple(phases_visited),
        choked_blowdown_occurred=choked_occurred,
        unchoked_blowdown_occurred=unchoked_occurred,
        time_history=tuple(history),
        disclosure=disclosure,
    )


__all__ = [
    "DRY_AIR_GAMMA",
    "DRY_AIR_SPECIFIC_GAS_CONSTANT",
    "WATER_ROCKET_APPROX_LABELS",
    "WATER_ROCKET_MODEL_APPROX_TIER",
    "WATER_ROCKET_OUT_OF_MODEL_HEADING",
    "WATER_ROCKET_OUT_OF_MODEL_ITEMS",
    "EnergyBalance",
    "ExpansionMode",
    "FlightPhase",
    "TimeSample",
    "WaterRocketConfig",
    "WaterRocketModelDisclosure",
    "WaterRocketResult",
    "WaterRocketSafetyError",
    "simulate_water_rocket",
    "validate_water_rocket_safety_label",
]
