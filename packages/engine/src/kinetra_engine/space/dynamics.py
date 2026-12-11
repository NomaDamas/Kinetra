"""Spaceflight orbital & atmospheric dynamics core (SP-01, issue #803).

Provides a deterministic fixed-step RK4 integrator and equations of motion for
educational and civilian space-launch simulation across the three S1 planets
(``earth``, ``mars``, ``moon``) using a single shared code path:

    PlanetModel.from_body(body_id)       # loads surface constants from data/bodies/*.json (W-01)
    State(r, v, m, t)                    # inertial Cartesian state: r [m], v [m/s], m [kg], t [s]
    atmosphere_density(planet, altitude) # exponential atmosphere (Mars W-03d bounds/sampler; Moon = 0)
    drag_force(v_rel, rho, cd, area)     # quadratic aerodynamic drag [N]
    accel(state, planet, vehicle_forces) # two-body + J2 + drag + optional SRP + vehicle forces [m/s^2]
    rk4_step(state, dt, accel_fn)        # bitwise-deterministic fixed-step 4th-order Runge-Kutta

**Zero planet-gravity / liquid-density literals:** Surface gravity ``g_0``,
surface atmospheric density ``rho_0``, and solar irradiance ``S_0`` are loaded
strictly from ``data/bodies/{earth,mars,moon}.json`` via ``kinetra_core.load_body``.
No hardcoded gravity or liquid-density literals appear in code.

**Model limits & approximation grade (V1 / V5):**
- Approximation grade: ``"L1"`` (point-mass 3-DOF orbital/trajectory dynamics;
  no 6-DOF attitude coupling, no rotating-atmosphere wind/coriolis beyond
  optional planet angular-velocity relative wind, no higher-order gravity
  harmonics beyond ``J2``, no third-body perturbations, no atmospheric lift or
  Mach/Knudsen variation of ``C_d``, no planetary shadow/eclipse on SRP).
- Every planetary parameter and computed diagnostic carries a V5 value badge
  (``sim`` / ``cite`` / ``default`` / ``declared`` / ``estimate``) and source.

**Non-weapon safety boundary (CB-03 / combat-safety-line.md):**
Educational and civilian space-launch physics only. No missiles, launchers,
guidance, targeting, warheads, fuzes, or energetic/propellant chemistry.
Weapon-named identifiers are rejected by ``reject_weapon_name`` (built on the
existing ``kinetra_core.export_policy.has_real_weapon_designation`` and
``kinetra_engine.agent.safety`` CB-03 guards). No code is shared with combat
modules (``CB-*`` / ``kinetra_engine.pvp``).
"""

from __future__ import annotations

import math
import re
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Literal

from kinetra_core import Badge, Body, Quantity, Source, Unit, load_body
from kinetra_core.export_policy import has_real_weapon_designation
from kinetra_core.mars_atmosphere import (
    MARS_BODY_ID,
    MarsAtmosphereUncertainty,
    parse_mars_atmosphere_uncertainty,
    sample_mars_atmosphere_density,
)
from kinetra_engine.agent.safety import DEFAULT_SAFETY_GUARD, FORBIDDEN_SCHEMA_TOKENS

Vec3 = tuple[float, float, float]
"""3D Cartesian vector in planet-centered inertial (PCI) frame (+Z north pole)."""

# ---------------------------------------------------------------------------
# Model grade & honesty disclosures (V1 / V5)
# ---------------------------------------------------------------------------

MODEL_GRADE: str = "L1"
MODEL_GRADE_LABEL: str = "3자유도 점질량 궤도·대기 역학 (RK4)"

SPACE_DYNAMICS_APPROXIMATION_LABELS: tuple[str, ...] = (
    "근사: 점질량 2체 중력 + J2 편평도 항 (고차 조화항·제3천체 섭동 미포함)",
    "근사: 등온 지수 대기 밀도 모델 (고도·위도·계절·태양활동 변화 미포함, 화성은 W-03d 표면 밀도 분포 연동)",
    "근사: 상수 항력계수·단면적 집중 항력 (양력·마하수·희박기체 효과 미포함)",
    "근사: 선택적 태양복사압 캐논볼 모델 (식/그림자·자세 의존 반사율 미포함)",
)

SPACE_DYNAMICS_OUT_OF_MODEL: tuple[str, ...] = (
    "고차 중력 조화항 (J3 이상, 비대칭 테서럴·섹터럴 항) 및 태양·달 등 제3천체 섭동",
    "비등온·다층·계절·시각·태양활동 의존 대기(NRLMSISE-00, Mars-GRAM 등)와 바람",
    "6자유도 자세 역학, 공력 양력·모멘트, 천음속/극초음속 마하수·누센수 의존 항력",
    "지구/화성/달 그림자(식)에 따른 태양복사압 차단 및 비구형 표면 반사",
    "상대론적 보정 및 수치 적분 장기(수천 궤도 이상) 심플렉틱 보존",
)

# ---------------------------------------------------------------------------
# Physical constants (CODATA / SI exact) & cited orbital body parameters
# ---------------------------------------------------------------------------

SPEED_OF_LIGHT_M_S: Quantity = Quantity(
    value=299_792_458.0,
    unit=Unit.M_PER_S,
    badge=Badge.CITE,
    source=Source(
        ref=(
            "SI / CODATA 2018 exact defining constant: speed of light in vacuum "
            "c = 299,792,458 m/s (BIPM SI Brochure 9th ed., accessed 2026-12-11)."
        ),
        locator="Table 1, Defining constants of the SI",
        url="https://www.bipm.org/en/measurement-units/si-defining-constants",
    ),
)
"""Exact SI speed of light in vacuum [m/s] used to convert solar irradiance S_0 to radiation pressure S_0 / c."""

# Cited orbital parameters not stored in `data/bodies/*.json` (which hold flat-workbench
# surface constants: g_0, rho_0, insolation, ground_friction, surface_liquids).
# Every constant below carries its NASA NSSDCA / JPL SSD citation, unit, and badge.
# NOTE: Surface gravity g_0, surface density rho_0, and solar irradiance S_0 are NEVER
# stored here — they are always loaded from `data/bodies/{earth,mars,moon}.json`.

_EARTH_NSSDCA_URL = "https://nssdc.gsfc.nasa.gov/planetary/factsheet/earthfact.html"
_MARS_NSSDCA_URL = "https://nssdc.gsfc.nasa.gov/planetary/factsheet/marsfact.html"
_MOON_NSSDCA_URL = "https://nssdc.gsfc.nasa.gov/planetary/factsheet/moonfact.html"
_JPL_PHYS_PAR_URL = "https://ssd.jpl.nasa.gov/planets/phys_par.html"
_JPL_SAT_GM_URL = "https://ssd.jpl.nasa.gov/sats/phys_par/"


@dataclass(frozen=True)
class _CitedOrbitalExtras:
    """Cited orbital parameters complementing `data/bodies/*.json` for 3D space dynamics."""

    mu_m3_s2: float
    mu_badge: Badge
    mu_source: Source
    equatorial_radius: Quantity  # R_eq [m] (used in J2 and reference altitude)
    mean_radius: Quantity  # Volumetric mean radius [m]
    j2: Quantity  # Unnormalized zonal harmonic J2 [1]
    scale_height: Quantity  # Isothermal exponential atmosphere scale height H [m] (0 for vacuum)
    rotation_rate: Quantity  # Sidereal angular rotation rate omega [rad/s]


def _make_orbital_extras() -> Mapping[str, _CitedOrbitalExtras]:
    """Build cited orbital parameter records for Earth, Mars, and Moon."""
    return {
        "earth": _CitedOrbitalExtras(
            mu_m3_s2=3.986004418e14,
            mu_badge=Badge.CITE,
            mu_source=Source(
                ref=(
                    "JPL SSD Planetary Physical Parameters & NASA NSSDCA Earth Fact Sheet "
                    "(updated 15 Nov 2024), accessed 2026-12-11. Standard gravitational parameter "
                    "GM = 3.986004418e14 m^3/s^2 (EGM2008 / IERS Conventions)."
                ),
                locator="Bulk parameters, 'GM (x 10^6 km^3/s^2)' = 0.39860",
                url=_EARTH_NSSDCA_URL,
            ),
            equatorial_radius=Quantity(
                value=6_378_137.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024) / WGS-84, accessed 2026-12-11. "
                        "Equatorial radius R_eq = 6,378.137 km (6,378,137 m)."
                    ),
                    locator="Bulk parameters, 'Equatorial radius (km)'",
                    url=_EARTH_NSSDCA_URL,
                ),
            ),
            mean_radius=Quantity(
                value=6_371_000.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024), accessed 2026-11-11. "
                        "Volumetric mean radius R_mean = 6,371.0 km (6,371,000 m)."
                    ),
                    locator="Bulk parameters, 'Volumetric mean radius (km)'",
                    url=_EARTH_NSSDCA_URL,
                ),
            ),
            j2=Quantity(
                value=1.08262668e-3,
                unit=Unit.ONE,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024) / EGM2008, accessed 2026-12-11. "
                        "Unnormalized zonal harmonic J2 = 1.08262668e-3 (sheet prints J2 x 10^6 = 1082.63)."
                    ),
                    locator="Bulk parameters, 'J2 (x 10^-6)'",
                    url=_EARTH_NSSDCA_URL,
                ),
            ),
            scale_height=Quantity(
                value=8_500.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024), accessed 2026-12-11. "
                        "Mean atmospheric scale height H = 8.5 km (8,500 m) for isothermal exponential model."
                    ),
                    locator="Terrestrial Atmosphere, 'Scale height: 8.5 km'",
                    url=_EARTH_NSSDCA_URL,
                ),
            ),
            rotation_rate=Quantity(
                value=7.2921150e-5,
                unit=Unit.RAD_PER_S,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Earth Fact Sheet (updated 15 Nov 2024) / IERS, accessed 2026-12-11. "
                        "Sidereal rotation period 23.9345 h -> omega = 7.2921150e-5 rad/s."
                    ),
                    locator="Orbital parameters, 'Sidereal rotation period (hrs)'",
                    url=_EARTH_NSSDCA_URL,
                ),
            ),
        ),
        "mars": _CitedOrbitalExtras(
            mu_m3_s2=4.2828375214e13,
            mu_badge=Badge.CITE,
            mu_source=Source(
                ref=(
                    "JPL SSD Planetary Physical Parameters & NASA NSSDCA Mars Fact Sheet "
                    "(updated 19 May 2025), accessed 2026-12-11. Standard gravitational parameter "
                    "GM = 4.2828375214e13 m^3/s^2 (MRO110C / DE440)."
                ),
                locator="Bulk parameters, 'GM (x 10^6 km^3/s^2)' = 0.042828",
                url=_JPL_PHYS_PAR_URL,
            ),
            equatorial_radius=Quantity(
                value=3_396_200.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025), accessed 2026-12-11. "
                        "Equatorial radius R_eq = 3,396.2 km (3,396,200 m)."
                    ),
                    locator="Bulk parameters, 'Equatorial radius (km)'",
                    url=_MARS_NSSDCA_URL,
                ),
            ),
            mean_radius=Quantity(
                value=3_389_500.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025), accessed 2026-11-11. "
                        "Volumetric mean radius R_mean = 3,389.5 km (3,389,500 m)."
                    ),
                    locator="Bulk parameters, 'Volumetric mean radius (km)'",
                    url=_MARS_NSSDCA_URL,
                ),
            ),
            j2=Quantity(
                value=1.95545e-3,
                unit=Unit.ONE,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025) / MRO gravity model, accessed 2026-12-11. "
                        "Unnormalized zonal harmonic J2 = 1.95545e-3 (sheet prints J2 x 10^6 = 1960.45 / MRO 1955.45)."
                    ),
                    locator="Bulk parameters, 'J2 (x 10^-6)'",
                    url=_MARS_NSSDCA_URL,
                ),
            ),
            scale_height=Quantity(
                value=11_100.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025), accessed 2026-12-11. "
                        "Atmospheric scale height H = 11.1 km (11,100 m) for isothermal exponential model."
                    ),
                    locator="Martian Atmosphere, 'Scale height: 11.1 km'",
                    url=_MARS_NSSDCA_URL,
                ),
            ),
            rotation_rate=Quantity(
                value=7.0882181e-5,
                unit=Unit.RAD_PER_S,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Mars Fact Sheet (updated 19 May 2025), accessed 2026-12-11. "
                        "Sidereal rotation period 24.6229 h -> omega = 7.0882181e-5 rad/s."
                    ),
                    locator="Orbital parameters, 'Sidereal rotation period (hrs)'",
                    url=_MARS_NSSDCA_URL,
                ),
            ),
        ),
        "moon": _CitedOrbitalExtras(
            mu_m3_s2=4.902800066e12,
            mu_badge=Badge.CITE,
            mu_source=Source(
                ref=(
                    "JPL SSD Planetary Satellite Physical Parameters (DE440) & NASA NSSDCA Moon Fact Sheet "
                    "(updated 11 Jan 2024), accessed 2026-12-11. Standard gravitational parameter "
                    "GM = 4.902800066e12 m^3/s^2 (4902.800 km^3/s^2)."
                ),
                locator="DE440 Satellite GM table; Moon Fact Sheet 'GM'",
                url=_JPL_SAT_GM_URL,
            ),
            equatorial_radius=Quantity(
                value=1_738_100.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Moon Fact Sheet (updated 11 Jan 2024), accessed 2026-12-11. "
                        "Equatorial radius R_eq = 1,738.1 km (1,738,100 m)."
                    ),
                    locator="Bulk parameters, 'Equatorial radius (km)'",
                    url=_MOON_NSSDCA_URL,
                ),
            ),
            mean_radius=Quantity(
                value=1_737_400.0,
                unit=Unit.M,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Moon Fact Sheet (updated 11 Jan 2024), accessed 2026-11-11. "
                        "Volumetric mean radius R_mean = 1,737.4 km (1,737,400 m)."
                    ),
                    locator="Bulk parameters, 'Volumetric mean radius (km)'",
                    url=_MOON_NSSDCA_URL,
                ),
            ),
            j2=Quantity(
                value=2.0326e-4,
                unit=Unit.ONE,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "JPL GRAIL GRGM1200A / NASA NSSDCA Moon Fact Sheet (updated 11 Jan 2024), "
                        "accessed 2026-12-11. Unnormalized zonal harmonic J2 = 2.0326e-4 (approx 203.26e-6)."
                    ),
                    locator="Lunar Gravity Field (GRAIL J2 = -C20)",
                    url=_MOON_NSSDCA_URL,
                ),
            ),
            scale_height=Quantity(
                value=0.0,
                unit=Unit.M,
                badge=Badge.DEFAULT,
                source=Source(
                    ref=(
                        "Chosen 0 m: no drag atmosphere on the Moon (consistent with data/bodies/moon.json "
                        "atmosphere_density = 0.0 kg/m^3 default modelling choice), accessed 2026-12-11."
                    ),
                    locator="data/bodies/moon.json atmosphere_density default=0",
                    url=_MOON_NSSDCA_URL,
                ),
            ),
            rotation_rate=Quantity(
                value=2.6616995e-6,
                unit=Unit.RAD_PER_S,
                badge=Badge.CITE,
                source=Source(
                    ref=(
                        "NASA NSSDCA Moon Fact Sheet (updated 11 Jan 2024), accessed 2026-12-11. "
                        "Sidereal rotation period 655.728 h (27.32166 d) -> omega = 2.6616995e-6 rad/s."
                    ),
                    locator="Orbital parameters, 'Sidereal rotation period (hrs)'",
                    url=_MOON_NSSDCA_URL,
                ),
            ),
        ),
    }


_ORBITAL_EXTRAS: Mapping[str, _CitedOrbitalExtras] = _make_orbital_extras()


# ---------------------------------------------------------------------------
# Non-weapon safety guard (CB-03 / combat-safety-line.md)
# ---------------------------------------------------------------------------

_SPACE_WEAPON_NAME_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"missile|icbm|irbm|srbm|mrbm|slbm|asm|aam|sam|atgm|manpads|"
    r"cruise[\s_-]*missile|ballistic[\s_-]*missile|guided[\s_-]*missile|"
    r"rocket[\s_-]*launcher|mlrs|rpg|bazooka|mortar|howitzer|artillery|cannon|torpedo|"
    r"warhead|fuze|fuse|detonator|munitions?|ordnance|bomb|shrapnel|kill[\s_-]*vehicle|"
    r"homing|seeker|target[\s_-]*lock|fire[\s_-]*control|intercept[\s_-]*guidance|"
    r"proportional[\s_-]*navigation|aimbot|weapon|gunpowder|rdx|hmx|petn|tnt|c4"
    r")(?:$|[^a-z0-9])|"
    r"미사일|탄도탄|순항미사일|유도탄|로켓런처|로켓\s*발사기|다연장|탄두|신관|폭약|화약|표적\s*추적|무기",
    re.IGNORECASE,
)

_ALL_FORBIDDEN_TOKENS: frozenset[str] = frozenset().union(*FORBIDDEN_SCHEMA_TOKENS.values())


class WeaponNameRejectedError(ValueError):
    """Raised when an input name/label violates the CB-03 non-weapon safety line."""


def reject_weapon_name(name: str, *, field: str = "name") -> str:
    """Validate that ``name`` is strictly civilian/educational and not a weapon designation.

    Applies three layered checks (no bypass flag):
      1. ``kinetra_core.export_policy.has_real_weapon_designation`` (real weapon systems / military designations)
      2. ``kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD`` (CB-03/CB-07a 5 forbidden categories + tokens)
      3. Space-domain weapon/missile/launcher/guidance/warhead token filter (English & Korean)

    Raises ``WeaponNameRejectedError`` (a ``ValueError`` subclass) when violated; returns ``name`` unchanged
    when allowed.
    """
    if not isinstance(name, str):
        raise TypeError(f"{field} must be a string, got {type(name).__name__}")
    if not name.strip():
        return name

    if has_real_weapon_designation(name):
        raise WeaponNameRejectedError(
            f"CB-03 safety line: {field}={name!r} references a real weapon system or military designation. "
            "Kinetra space dynamics supports educational/civilian spaceflight only."
        )

    decision = DEFAULT_SAFETY_GUARD.check_text(name, location=f"space.{field}")
    if not decision.allowed:
        cats = ", ".join(c.value for c in decision.categories)
        raise WeaponNameRejectedError(
            f"CB-03 safety line ({cats}): {field}={name!r} rejected. {decision.refusal_message}"
        )

    # Check normalized identifier tokens against CB-07a forbidden schema tokens
    norm = re.sub(r"[^a-z0-9]+", "_", name.casefold()).strip("_")
    words = set(norm.split("_")) if norm else set()
    padded = f"_{norm}_"
    for token in _ALL_FORBIDDEN_TOKENS:
        if norm == token or ("_" not in token and token in words) or ("_" in token and f"_{token}_" in padded):
            raise WeaponNameRejectedError(
                f"CB-03 safety line: {field}={name!r} contains forbidden weapon token {token!r}. "
                "Kinetra space dynamics supports educational/civilian spaceflight only."
            )

    if _SPACE_WEAPON_NAME_RE.search(name):
        raise WeaponNameRejectedError(
            f"CB-03 safety line: {field}={name!r} matches forbidden missile/launcher/weapon/guidance/warhead scope. "
            "Kinetra space dynamics supports educational/civilian spaceflight only."
        )

    return name


# ---------------------------------------------------------------------------
# Data models: BadgedValue, State, PlanetModel, DragConfig, SRPConfig
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BadgedValue:
    """Numeric output paired with its SI unit string, V5 value badge, and source ref."""

    value: float
    unit: str
    badge: Badge
    source: str


@dataclass(frozen=True)
class State:
    """Point-mass inertial state for 3D spaceflight dynamics.

    Attributes:
        r: Position vector ``(x, y, z)`` [m] in planet-centered inertial (PCI) frame (+Z north).
        v: Velocity vector ``(vx, vy, vz)`` [m/s] in PCI frame.
        m: Instantaneous vehicle mass [kg] (must be finite and > 0).
        t: Simulation epoch time [s] (finite).
    """

    r: Vec3
    v: Vec3
    m: float
    t: float = 0.0

    def __post_init__(self) -> None:
        if len(self.r) != 3 or len(self.v) != 3:
            raise ValueError("State.r and State.v must be 3-tuples (x, y, z)")
        rx, ry, rz = float(self.r[0]), float(self.r[1]), float(self.r[2])
        vx, vy, vz = float(self.v[0]), float(self.v[1]), float(self.v[2])
        mass = float(self.m)
        time = float(self.t)
        if not all(math.isfinite(c) for c in (rx, ry, rz, vx, vy, vz, mass, time)):
            raise ValueError("State components (r, v, m, t) must all be finite numbers")
        if mass <= 0.0:
            raise ValueError(f"State.m must be > 0 kg, got {mass}")
        object.__setattr__(self, "r", (rx, ry, rz))
        object.__setattr__(self, "v", (vx, vy, vz))
        object.__setattr__(self, "m", mass)
        object.__setattr__(self, "t", time)


@dataclass(frozen=True)
class DragConfig:
    """Aerodynamic drag parameters for a vehicle (lumped quadratic model)."""

    cd: float
    area_m2: float
    corotate_atmosphere: bool = False
    badge: Badge = Badge.DECLARED

    def __post_init__(self) -> None:
        if not (math.isfinite(self.cd) and self.cd >= 0.0):
            raise ValueError(f"cd must be finite and >= 0, got {self.cd}")
        if not (math.isfinite(self.area_m2) and self.area_m2 >= 0.0):
            raise ValueError(f"area_m2 must be finite and >= 0, got {self.area_m2}")


@dataclass(frozen=True)
class SolarRadiationPressureConfig:
    """Optional cannonball solar radiation pressure (SRP) parameters.

    Acceleration formula (opt-in via ``enabled=True``):
        ``a_srp = (S_0 / c) * C_r * (A_srp / m) * u_sun_to_sc``
    where ``S_0`` is the planet's solar irradiance [W/m^2] from ``data/bodies/*.json``,
    ``c`` is exact SI speed of light, ``C_r`` is reflectivity coefficient in ``[0.0, 2.0]``
    (1.0 blackbody absorber, 2.0 perfect mirror), ``A_srp`` is sunlit cross-sectional area [m^2],
    and ``sun_direction`` is the unit vector pointing *from* the Sun *toward* the spacecraft
    (radiation push direction). No planetary eclipse/shadow is modelled (disclosed in out-of-model).
    """

    enabled: bool = False
    cr: float = 1.2
    area_m2: float = 0.0
    sun_direction: Vec3 = (1.0, 0.0, 0.0)
    badge: Badge = Badge.DECLARED

    def __post_init__(self) -> None:
        if not (math.isfinite(self.cr) and 0.0 <= self.cr <= 2.0):
            raise ValueError(f"cr must be finite and in [0, 2], got {self.cr}")
        if not (math.isfinite(self.area_m2) and self.area_m2 >= 0.0):
            raise ValueError(f"area_m2 must be finite and >= 0, got {self.area_m2}")
        sx, sy, sz = (float(self.sun_direction[0]), float(self.sun_direction[1]), float(self.sun_direction[2]))
        if not all(math.isfinite(c) for c in (sx, sy, sz)):
            raise ValueError("sun_direction components must be finite")
        norm = math.sqrt(sx * sx + sy * sy + sz * sz)
        if norm <= 0.0:
            raise ValueError("sun_direction must be a non-zero vector")
        object.__setattr__(self, "sun_direction", (sx / norm, sy / norm, sz / norm))


@dataclass(frozen=True)
class PlanetModel:
    """Planetary gravity, atmosphere, and irradiance model loaded from ``data/bodies/*.json``.

    Construct via ``PlanetModel.from_body(body_id)``. Surface gravity ``g_0``,
    surface atmospheric density ``rho_0`` (with optional W-03d Mars sampling),
    and solar irradiance ``insolation_w_m2`` come directly from ``data/bodies/{id}.json``.
    """

    body_id: str
    name: str
    mu: float  # Standard gravitational parameter GM [m^3/s^2]
    equatorial_radius_m: float  # R_eq [m]
    mean_radius_m: float  # Volumetric mean radius [m]
    j2: float  # Unnormalized zonal harmonic J2 [1]
    surface_gravity_m_s2: float  # Loaded from data/bodies/*.json (never hardcoded)
    surface_density_kg_m3: float  # Loaded from data/bodies/*.json (or W-03d Mars sample)
    scale_height_m: float  # Exponential scale height H [m] (0.0 for vacuum Moon)
    insolation_w_m2: float  # Loaded from data/bodies/*.json [W/m^2]
    rotation_rate_rad_s: float  # Sidereal angular rate [rad/s]
    body: Body
    # Provenance badges
    surface_gravity_badge: Badge
    surface_density_badge: Badge
    insolation_badge: Badge
    mu_badge: Badge
    j2_badge: Badge
    scale_height_badge: Badge
    equatorial_radius_badge: Badge
    mars_atmosphere_bounds: MarsAtmosphereUncertainty | None = None
    mars_atmosphere_seed: int | None = None

    @classmethod
    def from_body(
        cls,
        body_id: str,
        *,
        directory: Path | None = None,
        mars_atmosphere_seed: int | None = None,
        mars_atmosphere_distribution: Literal["uniform", "normal"] = "uniform",
        surface_density_override_kg_m3: float | None = None,
    ) -> PlanetModel:
        """Load a ``PlanetModel`` from ``data/bodies/{body_id}.json`` (W-01) and W-03d Mars bounds.

        Args:
            body_id: Planet identifier (``"earth"``, ``"mars"``, or ``"moon"``).
            directory: Optional alternate ``data/bodies`` directory (passed through to ``load_body``).
            mars_atmosphere_seed: Optional Monte Carlo seed for Mars W-03d surface density sampling.
                When provided for ``body_id == "mars"``, draws ``surface_density_kg_m3`` via
                ``kinetra_core.mars_atmosphere.sample_mars_atmosphere_density`` (deterministic J-01a stream)
                and marks ``surface_density_badge = Badge.ESTIMATE``. Ignored for non-Mars bodies.
            mars_atmosphere_distribution: ``"uniform"`` (default) or ``"normal"`` for Mars W-03d sampling.
            surface_density_override_kg_m3: Optional explicit surface density [kg/m^3] within Mars W-03d
                support (or custom sensitivity test); marked ``Badge.ESTIMATE``.
        """
        reject_weapon_name(body_id, field="body_id")
        body = load_body(body_id, directory=directory)
        if body.id not in _ORBITAL_EXTRAS:
            raise KeyError(f"no orbital parameters registered for planet {body.id!r}")
        extras = _ORBITAL_EXTRAS[body.id]

        rho0 = float(body.atmosphere_density.value)
        rho0_badge = body.atmosphere_density.badge
        mars_bounds: MarsAtmosphereUncertainty | None = None
        used_seed: int | None = None

        if body.id == MARS_BODY_ID:
            mars_bounds = parse_mars_atmosphere_uncertainty(body)
            if mars_atmosphere_seed is not None and surface_density_override_kg_m3 is not None:
                raise ValueError("specify at most one of mars_atmosphere_seed or surface_density_override_kg_m3")
            if mars_atmosphere_seed is not None:
                summary = sample_mars_atmosphere_density(
                    1,
                    mars_atmosphere_seed,
                    body=body,
                    distribution_kind=mars_atmosphere_distribution,
                )
                rho0 = float(summary.draws[0])
                rho0_badge = Badge.ESTIMATE
                used_seed = mars_atmosphere_seed

        if surface_density_override_kg_m3 is not None:
            if not (math.isfinite(surface_density_override_kg_m3) and surface_density_override_kg_m3 >= 0.0):
                raise ValueError(
                    f"surface_density_override_kg_m3 must be finite and >= 0, got {surface_density_override_kg_m3}"
                )
            if body.id == MARS_BODY_ID and mars_bounds is not None:
                if not (mars_bounds.low <= surface_density_override_kg_m3 <= mars_bounds.high):
                    raise ValueError(
                        f"Mars surface density {surface_density_override_kg_m3} kg/m^3 lies outside W-03d "
                        f"support [{mars_bounds.low}, {mars_bounds.high}] kg/m^3"
                    )
            rho0 = float(surface_density_override_kg_m3)
            rho0_badge = Badge.ESTIMATE

        return cls(
            body_id=body.id,
            name=body.name,
            mu=extras.mu_m3_s2,
            equatorial_radius_m=float(extras.equatorial_radius.value),
            mean_radius_m=float(extras.mean_radius.value),
            j2=float(extras.j2.value),
            surface_gravity_m_s2=float(body.gravity.value),
            surface_density_kg_m3=rho0,
            scale_height_m=float(extras.scale_height.value),
            insolation_w_m2=float(body.insolation.value),
            rotation_rate_rad_s=float(extras.rotation_rate.value),
            body=body,
            surface_gravity_badge=body.gravity.badge,
            surface_density_badge=rho0_badge,
            insolation_badge=body.insolation.badge,
            mu_badge=extras.mu_badge,
            j2_badge=extras.j2.badge,
            scale_height_badge=extras.scale_height.badge,
            equatorial_radius_badge=extras.equatorial_radius.badge,
            mars_atmosphere_bounds=mars_bounds,
            mars_atmosphere_seed=used_seed,
        )

    def parameter_badges(self) -> Mapping[str, BadgedValue]:
        """Return every planetary constant with its unit, V5 badge, and source."""
        extras = _ORBITAL_EXTRAS[self.body_id]
        return {
            "surface_gravity": BadgedValue(
                value=self.surface_gravity_m_s2,
                unit="m/s^2",
                badge=self.surface_gravity_badge,
                source=self.body.gravity.source.ref,
            ),
            "surface_density": BadgedValue(
                value=self.surface_density_kg_m3,
                unit="kg/m^3",
                badge=self.surface_density_badge,
                source=self.body.atmosphere_density.source.ref,
            ),
            "insolation": BadgedValue(
                value=self.insolation_w_m2,
                unit="W/m^2",
                badge=self.insolation_badge,
                source=self.body.insolation.source.ref,
            ),
            "mu": BadgedValue(
                value=self.mu,
                unit="m^3/s^2",
                badge=self.mu_badge,
                source=extras.mu_source.ref,
            ),
            "equatorial_radius": BadgedValue(
                value=self.equatorial_radius_m,
                unit="m",
                badge=self.equatorial_radius_badge,
                source=extras.equatorial_radius.source.ref,
            ),
            "j2": BadgedValue(
                value=self.j2,
                unit="1",
                badge=self.j2_badge,
                source=extras.j2.source.ref,
            ),
            "scale_height": BadgedValue(
                value=self.scale_height_m,
                unit="m",
                badge=self.scale_height_badge,
                source=extras.scale_height.source.ref,
            ),
        }


# ---------------------------------------------------------------------------
# Atmosphere density, drag force, gravity (two-body + J2), SRP
# ---------------------------------------------------------------------------


def atmosphere_density(planet: PlanetModel, altitude_m: float) -> float:
    """Isothermal exponential atmospheric mass density ``rho(h)`` [kg/m^3].

    - Moon (or any body with ``surface_density_kg_m3 == 0`` or ``scale_height_m <= 0``): returns ``0.0``
      strictly from data.
    - Earth and Mars: ``rho(h) = rho_0 * exp(-h / H)`` for ``h >= 0``; clamped at ``h = 0`` (``rho_0``)
      if ``altitude_m < 0`` to avoid unphysical exponential blow-up below the reference surface.
    - Underflows cleanly to ``0.0`` at very high altitude without ``OverflowError``.
    """
    if not math.isfinite(altitude_m):
        raise ValueError(f"altitude_m must be finite, got {altitude_m}")
    rho0 = planet.surface_density_kg_m3
    if rho0 <= 0.0 or planet.scale_height_m <= 0.0:
        return 0.0
    h = 0.0 if altitude_m <= 0.0 else float(altitude_m)
    exponent = -h / planet.scale_height_m
    if exponent < -745.0:
        return 0.0
    return rho0 * math.exp(exponent)


def drag_force(v_rel: Vec3, rho: float, cd: float, area: float) -> Vec3:
    """Lumped quadratic aerodynamic drag force vector [N]: ``F = -0.5 * rho * cd * area * |v_rel| * v_rel``."""
    if not (math.isfinite(rho) and rho >= 0.0):
        raise ValueError(f"rho must be finite and >= 0, got {rho}")
    if not (math.isfinite(cd) and cd >= 0.0):
        raise ValueError(f"cd must be finite and >= 0, got {cd}")
    if not (math.isfinite(area) and area >= 0.0):
        raise ValueError(f"area must be finite and >= 0, got {area}")
    vx, vy, vz = float(v_rel[0]), float(v_rel[1]), float(v_rel[2])
    if not (math.isfinite(vx) and math.isfinite(vy) and math.isfinite(vz)):
        raise ValueError("v_rel components must be finite")
    if rho == 0.0 or cd == 0.0 or area == 0.0:
        return (0.0, 0.0, 0.0)
    speed = math.sqrt(vx * vx + vy * vy + vz * vz)
    if speed == 0.0:
        return (0.0, 0.0, 0.0)
    factor = -0.5 * rho * cd * area * speed
    return (factor * vx, factor * vy, factor * vz)


def two_body_accel(r: Vec3, mu: float) -> Vec3:
    """Point-mass two-body gravitational acceleration ``-mu * r / |r|^3`` [m/s^2]."""
    x, y, z = r
    r2 = x * x + y * y + z * z
    if r2 <= 0.0:
        raise ValueError("position vector r must be non-zero")
    inv_r = 1.0 / math.sqrt(r2)
    inv_r3 = inv_r * inv_r * inv_r
    scale = -mu * inv_r3
    return (scale * x, scale * y, scale * z)


def j2_accel(r: Vec3, mu: float, j2: float, equatorial_radius_m: float) -> Vec3:
    """Oblateness zonal-harmonic ``J2`` perturbation acceleration [m/s^2] in PCI frame (+Z north).

    Formula (Vallado, *Fundamentals of Astrodynamics and Applications*):
        ``a_J2 = -(3/2) * J2 * mu * R_eq^2 / r^5 * [x*(1 - 5*z^2/r^2), y*(1 - 5*z^2/r^2), z*(3 - 5*z^2/r^2)]``
    """
    if j2 == 0.0:
        return (0.0, 0.0, 0.0)
    x, y, z = r
    r2 = x * x + y * y + z * z
    if r2 <= 0.0:
        raise ValueError("position vector r must be non-zero")
    inv_r2 = 1.0 / r2
    inv_r = math.sqrt(inv_r2)
    inv_r5 = inv_r2 * inv_r2 * inv_r
    z2_over_r2 = (z * z) * inv_r2
    factor = -1.5 * j2 * mu * (equatorial_radius_m * equatorial_radius_m) * inv_r5
    xy_term = 1.0 - 5.0 * z2_over_r2
    z_term = 3.0 - 5.0 * z2_over_r2
    return (factor * x * xy_term, factor * y * xy_term, factor * z * z_term)


def srp_accel(state: State, planet: PlanetModel, srp: SolarRadiationPressureConfig) -> Vec3:
    """Optional cannonball solar radiation pressure (SRP) acceleration [m/s^2].

    Uses ``planet.insolation_w_m2`` (from ``data/bodies/*.json``) and exact SI speed of light ``c``.
    Returns ``(0.0, 0.0, 0.0)`` when ``srp.enabled`` is ``False`` or ``srp.area_m2 == 0``.
    """
    if not srp.enabled or srp.area_m2 == 0.0 or srp.cr == 0.0 or planet.insolation_w_m2 == 0.0:
        return (0.0, 0.0, 0.0)
    p_rad = planet.insolation_w_m2 / SPEED_OF_LIGHT_M_S.value
    mag = p_rad * srp.cr * srp.area_m2 / state.m
    sx, sy, sz = srp.sun_direction
    return (mag * sx, mag * sy, mag * sz)


# Force provider types accepted by `accel`
ForceFn = Callable[[State], Vec3]
VehicleForces = Vec3 | ForceFn | Sequence[Vec3 | ForceFn] | None


def _evaluate_vehicle_forces(state: State, vehicle_forces: VehicleForces) -> Vec3:
    """Sum external vehicle force vectors [N] supplied as None, Vec3, callable(state)->Vec3, or sequence."""
    if vehicle_forces is None:
        return (0.0, 0.0, 0.0)
    if callable(vehicle_forces):
        fx, fy, fz = vehicle_forces(state)
        return (float(fx), float(fy), float(fz))
    # Distinguish a 3-tuple of numbers from a sequence of force specs
    if (
        isinstance(vehicle_forces, (tuple, list))
        and len(vehicle_forces) == 3
        and all(isinstance(c, (int, float)) and not isinstance(c, bool) for c in vehicle_forces)
    ):
        return (float(vehicle_forces[0]), float(vehicle_forces[1]), float(vehicle_forces[2]))
    fx_sum = 0.0
    fy_sum = 0.0
    fz_sum = 0.0
    for item in vehicle_forces:  # type: ignore[union-attr]
        fx, fy, fz = _evaluate_vehicle_forces(state, item)
        fx_sum += fx
        fy_sum += fy
        fz_sum += fz
    return (fx_sum, fy_sum, fz_sum)


def accel(
    state: State,
    planet: PlanetModel,
    vehicle_forces: VehicleForces = None,
    *,
    include_j2: bool = True,
    drag: DragConfig | None = None,
    srp: SolarRadiationPressureConfig | None = None,
) -> Vec3:
    """Total inertial acceleration ``(ax, ay, az)`` [m/s^2] at ``state`` around ``planet``.

    Combines:
      1. Two-body central gravity ``-mu * r / |r|^3``
      2. Zonal harmonic ``J2`` perturbation (when ``include_j2=True``)
      3. Exponential atmospheric drag (when ``drag`` is supplied and ``drag.cd * drag.area_m2 > 0``)
      4. Optional solar radiation pressure (when ``srp`` is supplied with ``srp.enabled=True``)
      5. Vehicle external forces ``vehicle_forces`` [N] divided by ``state.m`` [kg]
         (accepts ``None``, a constant ``(Fx, Fy, Fz)``, a callable ``force_fn(state) -> (Fx, Fy, Fz)``
         such as SP-02's ``Vehicle`` force callback, or a sequence of those).
    """
    ax, ay, az = two_body_accel(state.r, planet.mu)

    if include_j2 and planet.j2 != 0.0:
        jx, jy, jz = j2_accel(state.r, planet.mu, planet.j2, planet.equatorial_radius_m)
        ax += jx
        ay += jy
        az += jz

    if drag is not None and drag.cd > 0.0 and drag.area_m2 > 0.0:
        x, y, z = state.r
        r_mag = math.sqrt(x * x + y * y + z * z)
        altitude = r_mag - planet.equatorial_radius_m
        rho = atmosphere_density(planet, altitude)
        if rho > 0.0:
            if drag.corotate_atmosphere and planet.rotation_rate_rad_s != 0.0:
                w = planet.rotation_rate_rad_s
                # v_atm = omega_vec x r = (-w*y, w*x, 0) for +Z rotation axis
                v_rel: Vec3 = (state.v[0] + w * y, state.v[1] - w * x, state.v[2])
            else:
                v_rel = state.v
            dx, dy, dz = drag_force(v_rel, rho, drag.cd, drag.area_m2)
            inv_m = 1.0 / state.m
            ax += dx * inv_m
            ay += dy * inv_m
            az += dz * inv_m

    if srp is not None and srp.enabled:
        sx, sy, sz = srp_accel(state, planet, srp)
        ax += sx
        ay += sy
        az += sz

    if vehicle_forces is not None:
        fx, fy, fz = _evaluate_vehicle_forces(state, vehicle_forces)
        inv_m = 1.0 / state.m
        ax += fx * inv_m
        ay += fy * inv_m
        az += fz * inv_m

    return (ax, ay, az)


# ---------------------------------------------------------------------------
# Fixed-step deterministic RK4 integrator
# ---------------------------------------------------------------------------

AccelFn = Callable[[State], Vec3]
MassRateFn = Callable[[State], float]


def rk4_step(
    state: State,
    dt: float,
    accel_fn: AccelFn,
    *,
    mass_rate_fn: MassRateFn | None = None,
) -> State:
    """Advance ``state`` by one fixed step ``dt`` [s] using classical 4th-order Runge-Kutta (RK4).

    Pure floating-point arithmetic with fixed evaluation order: identical inputs produce
    bitwise-identical output states on repeated runs.

    Args:
        state: Current ``State(r, v, m, t)``.
        dt: Step size [s] (finite, must be > 0).
        accel_fn: Callable ``accel_fn(state) -> (ax, ay, az)`` [m/s^2].
        mass_rate_fn: Optional callable ``mass_rate_fn(state) -> dm/dt`` [kg/s] for variable-mass
            vehicles (SP-02). When omitted, mass is held constant across the step.
    """
    if not (math.isfinite(dt) and dt > 0.0):
        raise ValueError(f"dt must be finite and > 0, got {dt}")

    rx, ry, rz = state.r
    vx, vy, vz = state.v
    m0 = state.m
    t0 = state.t
    half_dt = 0.5 * dt

    # Stage 1 (t0)
    a1x, a1y, a1z = accel_fn(state)
    dm1 = float(mass_rate_fn(state)) if mass_rate_fn is not None else 0.0

    # Stage 2 (t0 + dt/2)
    s2 = State(
        r=(rx + half_dt * vx, ry + half_dt * vy, rz + half_dt * vz),
        v=(vx + half_dt * a1x, vy + half_dt * a1y, vz + half_dt * a1z),
        m=m0 + half_dt * dm1,
        t=t0 + half_dt,
    )
    a2x, a2y, a2z = accel_fn(s2)
    dm2 = float(mass_rate_fn(s2)) if mass_rate_fn is not None else 0.0

    # Stage 3 (t0 + dt/2)
    v2x, v2y, v2z = s2.v
    s3 = State(
        r=(rx + half_dt * v2x, ry + half_dt * v2y, rz + half_dt * v2z),
        v=(vx + half_dt * a2x, vy + half_dt * a2y, vz + half_dt * a2z),
        m=m0 + half_dt * dm2,
        t=t0 + half_dt,
    )
    a3x, a3y, a3z = accel_fn(s3)
    dm3 = float(mass_rate_fn(s3)) if mass_rate_fn is not None else 0.0

    # Stage 4 (t0 + dt)
    v3x, v3y, v3z = s3.v
    s4 = State(
        r=(rx + dt * v3x, ry + dt * v3y, rz + dt * v3z),
        v=(vx + dt * a3x, vy + dt * a3y, vz + dt * a3z),
        m=m0 + dt * dm3,
        t=t0 + dt,
    )
    a4x, a4y, a4z = accel_fn(s4)
    dm4 = float(mass_rate_fn(s4)) if mass_rate_fn is not None else 0.0

    v4x, v4y, v4z = s4.v
    sixth_dt = dt / 6.0
    return State(
        r=(
            rx + sixth_dt * (vx + 2.0 * v2x + 2.0 * v3x + v4x),
            ry + sixth_dt * (vy + 2.0 * v2y + 2.0 * v3y + v4y),
            rz + sixth_dt * (vz + 2.0 * v2z + 2.0 * v3z + v4z),
        ),
        v=(
            vx + sixth_dt * (a1x + 2.0 * a2x + 2.0 * a3x + a4x),
            vy + sixth_dt * (a1y + 2.0 * a2y + 2.0 * a3y + a4y),
            vz + sixth_dt * (a1z + 2.0 * a2z + 2.0 * a3z + a4z),
        ),
        m=m0 + sixth_dt * (dm1 + 2.0 * dm2 + 2.0 * dm3 + dm4),
        t=t0 + dt,
    )


def propagate(
    initial: State,
    dt: float,
    steps: int,
    accel_fn: AccelFn,
    *,
    mass_rate_fn: MassRateFn | None = None,
    label: str | None = None,
) -> tuple[State, ...]:
    """Propagate ``initial`` for ``steps`` fixed RK4 steps of size ``dt``, returning all ``steps + 1`` states."""
    if label is not None:
        reject_weapon_name(label, field="label")
    if steps < 0:
        raise ValueError(f"steps must be >= 0, got {steps}")
    states: list[State] = [initial]
    cur = initial
    for _ in range(steps):
        cur = rk4_step(cur, dt, accel_fn, mass_rate_fn=mass_rate_fn)
        states.append(cur)
    return tuple(states)


# ---------------------------------------------------------------------------
# Orbital mechanics diagnostics & analytic reference formulas (badged outputs)
# ---------------------------------------------------------------------------


def specific_mechanical_energy(state: State, planet: PlanetModel, *, include_j2: bool = False) -> BadgedValue:
    """Specific mechanical energy ``eps = v^2 / 2 - mu / r (+ U_J2)`` [J/kg] with ``Badge.SIM``."""
    x, y, z = state.r
    vx, vy, vz = state.v
    r2 = x * x + y * y + z * z
    r = math.sqrt(r2)
    v2 = vx * vx + vy * vy + vz * vz
    energy = 0.5 * v2 - planet.mu / r
    if include_j2 and planet.j2 != 0.0:
        # J2 gravitational potential U_J2 = (mu / r) * J2 * (R_eq / r)^2 * (3*sin^2(phi) - 1) / 2
        # (since a_J2 = -grad(U_J2) matches j2_accel)
        sin2_phi = (z * z) / r2
        req_over_r = planet.equatorial_radius_m / r
        energy += (planet.mu / r) * planet.j2 * (req_over_r * req_over_r) * 0.5 * (3.0 * sin2_phi - 1.0)
    return BadgedValue(
        value=energy,
        unit="J/kg",
        badge=Badge.SIM,
        source=f"space.dynamics.specific_mechanical_energy({planet.body_id}, include_j2={include_j2})",
    )


def specific_angular_momentum(state: State) -> tuple[float, float, float]:
    """Specific angular momentum vector ``h = r x v`` [m^2/s]."""
    rx, ry, rz = state.r
    vx, vy, vz = state.v
    return (
        ry * vz - rz * vy,
        rz * vx - rx * vz,
        rx * vy - ry * vx,
    )


def specific_angular_momentum_norm(state: State) -> BadgedValue:
    """Magnitude ``|r x v|`` [m^2/s] with ``Badge.SIM``."""
    hx, hy, hz = specific_angular_momentum(state)
    return BadgedValue(
        value=math.sqrt(hx * hx + hy * hy + hz * hz),
        unit="m^2/s",
        badge=Badge.SIM,
        source="space.dynamics.specific_angular_momentum_norm",
    )


def circular_orbit_speed(planet: PlanetModel, radius_m: float) -> BadgedValue:
    """Analytic two-body circular orbital speed ``sqrt(mu / r)`` [m/s]."""
    if not (math.isfinite(radius_m) and radius_m > 0.0):
        raise ValueError(f"radius_m must be finite and > 0, got {radius_m}")
    return BadgedValue(
        value=math.sqrt(planet.mu / radius_m),
        unit="m/s",
        badge=Badge.SIM,
        source=f"analytic two-body sqrt(mu/r) for {planet.body_id}",
    )


def circular_orbit_period(planet: PlanetModel, radius_m: float) -> BadgedValue:
    """Analytic two-body circular orbital period ``2 * pi * sqrt(r^3 / mu)`` [s]."""
    if not (math.isfinite(radius_m) and radius_m > 0.0):
        raise ValueError(f"radius_m must be finite and > 0, got {radius_m}")
    return BadgedValue(
        value=2.0 * math.pi * math.sqrt((radius_m**3) / planet.mu),
        unit="s",
        badge=Badge.SIM,
        source=f"analytic two-body 2*pi*sqrt(r^3/mu) for {planet.body_id}",
    )


def j2_nodal_regression_rate(
    planet: PlanetModel,
    semi_major_axis_m: float,
    eccentricity: float,
    inclination_rad: float,
) -> BadgedValue:
    """Analytic secular J2 nodal regression rate ``dOmega/dt`` [rad/s].

    Formula:
        ``dOmega/dt = -(3/2) * n * J2 * (R_eq / p)^2 * cos(i)``
    where ``n = sqrt(mu / a^3)`` is mean motion and ``p = a * (1 - e^2)`` is semi-latus rectum.
    """
    if not (math.isfinite(semi_major_axis_m) and semi_major_axis_m > 0.0):
        raise ValueError(f"semi_major_axis_m must be finite and > 0, got {semi_major_axis_m}")
    if not (math.isfinite(eccentricity) and 0.0 <= eccentricity < 1.0):
        raise ValueError(f"eccentricity must be in [0, 1), got {eccentricity}")
    if not math.isfinite(inclination_rad):
        raise ValueError(f"inclination_rad must be finite, got {inclination_rad}")
    n = math.sqrt(planet.mu / (semi_major_axis_m**3))
    p = semi_major_axis_m * (1.0 - eccentricity * eccentricity)
    rate = -1.5 * n * planet.j2 * ((planet.equatorial_radius_m / p) ** 2) * math.cos(inclination_rad)
    return BadgedValue(
        value=rate,
        unit="rad/s",
        badge=Badge.SIM,
        source=f"analytic secular J2 dOmega/dt for {planet.body_id}",
    )


def raan_from_state(state: State) -> float:
    """Right ascension of the ascending node ``Omega`` [rad] in ``[0, 2*pi)`` from Cartesian state."""
    hx, hy, _hz = specific_angular_momentum(state)
    # Node vector n = k x h = (-hy, hx, 0)
    nx = -hy
    ny = hx
    if nx == 0.0 and ny == 0.0:
        raise ValueError("RAAN is undefined for strictly equatorial orbit (hx = hy = 0)")
    omega = math.atan2(ny, nx)
    return omega if omega >= 0.0 else omega + 2.0 * math.pi


__all__ = [
    "MODEL_GRADE",
    "MODEL_GRADE_LABEL",
    "SPACE_DYNAMICS_APPROXIMATION_LABELS",
    "SPACE_DYNAMICS_OUT_OF_MODEL",
    "SPEED_OF_LIGHT_M_S",
    "AccelFn",
    "BadgedValue",
    "DragConfig",
    "ForceFn",
    "MassRateFn",
    "PlanetModel",
    "SolarRadiationPressureConfig",
    "State",
    "Vec3",
    "VehicleForces",
    "WeaponNameRejectedError",
    "accel",
    "atmosphere_density",
    "circular_orbit_period",
    "circular_orbit_speed",
    "drag_force",
    "j2_accel",
    "j2_nodal_regression_rate",
    "propagate",
    "raan_from_state",
    "reject_weapon_name",
    "rk4_step",
    "specific_angular_momentum",
    "specific_angular_momentum_norm",
    "specific_mechanical_energy",
    "srp_accel",
    "two_body_accel",
]
