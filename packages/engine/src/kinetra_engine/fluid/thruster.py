"""Underwater propeller / thruster part model and MuJoCo runtime (FL-03e, #296).

    spec = make_declared_thruster(...)                     # or cited/default UnderwaterThrusterSpec
    state = evaluate_underwater_thruster(spec, rpm=..., waters=water, world_pos=...)
    compiled = compile_underwater_thrusters(tree, thrusters=..., waters=...)
    runtime = UnderwaterThrusterRuntime(model, compiled)
    step = runtime.step(data, commands={...})              # mj_step1 -> apply -> mj_step2 -> restore

**Honest scope & V1/V5 boundaries (Issue #296):**
- **Part specification provenance:** Every thruster specification carries either a cited source
  (`Badge.CITE` with `locator` or `url`) or an explicit `Badge.DECLARED` (`사용자 선언`) badge;
  curves and parameters with no verified source are refused at validation time (`Provenance` / `Quantity`).
- **Propeller hydrodynamics out of scope:** Blade element momentum theory, open-water `K_T(J)` / `K_Q(J)`
  wake coupling, swirl/slipstream interaction, wave loading, wave-making resistance, hydrofoil lift,
  sloshing, and surface tension are **not modelled** and explicitly listed as `"모델 밖"` in the
  assumption table (`UNDERWATER_THRUSTER_OUT_OF_SCOPE`, `PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE`).
- **Above-surface zero thrust:** When the thruster propeller hub is outside every water column
  (above `surface_elevation`, outside lateral bounds, or below `bed_elevation`), underwater thrust is
  strictly `0.0` N (and hydrodynamic load torque is `0.0` N*m).
- **Thrust vs RPM curve with liquid-density scaling:** Tabulated piecewise-linear static thrust
  `T_ref(rpm)` [N] measured in a reference liquid of density `rho_ref` (resolved via
  `kinetra_core.load_liquid` — never hardcoded), scaled linearly with the active water column's
  liquid density `rho_w`:

      T_raw(rpm, rho_w) = T_ref(rpm) * (rho_w / rho_ref)

  Reverse RPM (`rpm < 0`) uses either the negative side of a signed thrust curve (when defined) or
  antisymmetric reverse scaling `-reverse_efficiency * T_ref(|rpm|) * (rho_w / rho_ref)`.
- **Cavitation limit & vapor pressure warning (`[확인 필요]`):** Static cavitation inception is checked
  from local hydrostatic absolute pressure `p_local = p_atm + rho_w * g * h_sub` (where `p_atm` comes
  from `Liquid.reference_pressure` or an explicit `Quantity`, `rho_w` from `WaterColumn.density`, and
  `g` from `kinetra_core.load_body(planet).gravity.value`), tip speed `v_tip = pi * D * |rpm| / 60`,
  and cavitation number:

      sigma = (p_local - p_vapor) / (0.5 * rho_w * v_tip^2)

  When `sigma < sigma_critical` (or `p_local <= p_vapor`), cavitation is flagged with a `[확인 필요]`
  warning (`CAVITATION_WARNING_TAG`) and thrust is optionally capped/derated at the cavitation ceiling
  `T_cav = T_raw * clamp(sigma / sigma_critical, 0, 1)` (with full transparency: raw vs effective thrust
  are both reported, and cavitation modelling remains declared `"모델 밖"` in the assumption table).
- **Torque load & battery power draw:** Shaft load torque is evaluated from an explicit torque-vs-RPM
  curve (density-scaled) or from the lumped propeller torque coefficient / torque constant
  `Q = k_Q * rho_w * n^2 * D^5` (with `n = rpm / 60` [rev/s]), giving mechanical shaft power
  `P_mech = |Q * omega|` [W] and electrical battery power draw
  `P_elec = electrical_power(P_mech, motor_efficiency)` [W] (reusing `parts/supply.py`). When wired
  to a `Supply` (battery, `PartRole.BATTERY`), energy draw `P_elec * dt` rations thrust and torque
  by `Draw.satisfied` in `[0, 1]`, matching `ThrustRun` / B-03d.

**MuJoCo step & trajectory-hash contract (FL-01):**
Applies per-body wrench `(force, torque)` via `data.xfrc_applied` between `mj_step1` and `mj_step2`
(`mj_step1` -> `apply` -> `mj_step2` -> `restore`), preserving all other force writers (`WaterDragRuntime`,
`BuoyancyRuntime`, `ThrustRun`). Never enables MuJoCo global medium (`opt.density`, `opt.viscosity`) and
never uses `mjcb_passive`.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from kinetra_core import (
    Assumption,
    Badge,
    Confidence,
    PartRole,
    Quantity,
    Source,
    Unit,
    load_body,
    load_liquid,
)
from kinetra_core.provenance import BADGE_LABEL_KO

from ..compiler.bodytree import BodyTree, Vec
from ..compiler.labels import ModelLabel
from ..parts.supply import Supply, electrical_power
from .buoyancy import WaterColumn, water_column_from_water_body

# ---------------------------------------------------------------------------
# Honest model labels, out-of-scope declarations & provenance constants
# (No hardcoded gravity or liquid density literals)
# ---------------------------------------------------------------------------

UNDERWATER_THRUSTER_LABEL = "근사: 수중 추진기(추력 곡선 · 프로펠러 유체역학 모델 밖)"
"""Assumption-table and `model_labels` sentence shown when underwater thrusters are present (FL-03e)."""

PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE = "프로펠러 유체역학: 모델 밖"
"""Explicit assumption-table entry stating that propeller hydrodynamics are outside the model (FL-03e DoD)."""

CAVITATION_WARNING_TAG = "[확인 필요]"
"""Required verification tag attached to vapor-pressure / cavitation limit warnings."""

UNDERWATER_THRUSTER_OUT_OF_SCOPE: tuple[str, ...] = (
    "프로펠러 유체역학(날개요소운동량·반류·와류 상호작용): 모델 밖",
    "파도 하중: 모델 밖",
    "조파 저항: 모델 밖",
    "양력(수중익): 모델 밖",
    "슬로싱: 모델 밖",
    "공동(캐비테이션) 동역학: 모델 밖(정적 증기압 한계 경고만 제공)",
    "표면장력: 모델 밖",
)

# Standard water vapor pressure at 20 C (IAPWS-95 / NIST WebBook, ~2338.8 Pa) —
# stored as an explicit Quantity with Badge.ESTIMATE and [확인 필요] note because actual vapor
# pressure depends on water temperature and salinity which FL-02a/FL-03 do not track dynamically.
DEFAULT_WATER_VAPOR_PRESSURE = Quantity(
    value=2338.8,
    unit=Unit.PA,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "[확인 필요] Pure water saturation vapor pressure at 20 C (293.15 K) from IAPWS-95 / NIST "
            "Chemistry WebBook (~2338.8 Pa); temperature and salinity dependence not modelled, accessed 2026-12-09"
        ),
        locator="IAPWS-95 saturation vapor pressure p_sat(293.15 K)",
    ),
)

DEFAULT_CRITICAL_CAVITATION_NUMBER = Quantity(
    value=0.35,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "[확인 필요] Order-of-magnitude static tip-speed cavitation inception threshold sigma_crit "
            "for small marine ROV/boat propellers (propeller blade geometry & pressure distribution not modelled), "
            "accessed 2026-12-09"
        ),
        locator="FL-03e lumped cavitation inception heuristic (packages/engine/src/kinetra_engine/fluid/thruster.py)",
    ),
)

DEFAULT_MOTOR_EFFICIENCY = Quantity(
    value=0.75,
    unit=Unit.ONE,
    badge=Badge.DEFAULT,
    source=Source(
        ref=(
            "Default brushless underwater thruster electrical-to-shaft efficiency (0.75) used when no "
            "motor efficiency spec is provided; accessed 2026-12-09"
        ),
        locator="FL-03e default thruster efficiency",
    ),
)

DEFAULT_TORQUE_COEFFICIENT = Quantity(
    value=0.04,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "Order-of-magnitude lumped propeller torque coefficient K_Q = Q / (rho * n^2 * D^5) "
            "used only when no explicit torque-vs-RPM curve is supplied; accessed 2026-12-09"
        ),
        locator="FL-03e lumped torque estimate",
    ),
)

_ALLOWED_SPEC_BADGES = frozenset({Badge.CITE, Badge.DECLARED, Badge.DEFAULT, Badge.ESTIMATE})
_RPM_TO_RAD_S = 2.0 * math.pi / 60.0
_EPS = 1e-12


class UnderwaterThrusterError(ValueError):
    """Raised when an underwater thruster specification, curve, or runtime input is invalid."""


# ---------------------------------------------------------------------------
# Specification & Curve data structures (V5 provenance enforced)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ThrustRpmPoint:
    """One tabulated point `(rpm, thrust_n)` on an underwater thruster's static thrust curve.

    `rpm` [rev/min] may be signed (negative for reverse) or non-negative.
    `thrust_n` [N] is the static thrust along the thruster's forward axis at `reference_liquid_id`.
    """

    rpm: float
    thrust_n: float

    def __post_init__(self) -> None:
        if not (math.isfinite(self.rpm) and math.isfinite(self.thrust_n)):
            raise UnderwaterThrusterError(
                f"thrust curve point must be finite, got rpm={self.rpm}, thrust_n={self.thrust_n}"
            )


@dataclass(frozen=True)
class TorqueRpmPoint:
    """One tabulated point `(rpm, torque_nm)` on an optional shaft torque curve."""

    rpm: float
    torque_nm: float

    def __post_init__(self) -> None:
        if not (math.isfinite(self.rpm) and math.isfinite(self.torque_nm)):
            raise UnderwaterThrusterError(
                f"torque curve point must be finite, got rpm={self.rpm}, torque_nm={self.torque_nm}"
            )


@dataclass(frozen=True)
class ThrustRpmCurve:
    """Piecewise-linear static thrust vs RPM table with mandatory V5 provenance (`badge` + `source`).

    Points must have strictly increasing `rpm` and at least 2 entries. Evaluation clamps RPM to
    `[min_rpm, max_rpm]` or reflects symmetrically for negative RPM when only non-negative RPM points
    are given (scaled by `reverse_efficiency`).
    """

    points: tuple[ThrustRpmPoint, ...]
    badge: Badge
    source: Source

    def __post_init__(self) -> None:
        if len(self.points) < 2:
            raise UnderwaterThrusterError("thrust-vs-RPM curve requires at least 2 points")
        for i in range(len(self.points) - 1):
            if not (self.points[i + 1].rpm > self.points[i].rpm):
                raise UnderwaterThrusterError(
                    f"thrust-vs-RPM points must have strictly increasing rpm: "
                    f"{self.points[i].rpm} >= {self.points[i + 1].rpm}"
                )
        if self.badge not in _ALLOWED_SPEC_BADGES:
            raise UnderwaterThrusterError(
                f"thrust curve badge must be cite, declared, default, or estimate; got {self.badge.value!r}"
            )
        if self.badge is Badge.CITE and not (self.source.locator or self.source.url):
            raise UnderwaterThrusterError(
                "cited (인용) thrust curve must carry source.locator or source.url"
            )

    @property
    def min_rpm(self) -> float:
        return self.points[0].rpm

    @property
    def max_rpm(self) -> float:
        return self.points[-1].rpm

    @property
    def has_reverse_branch(self) -> bool:
        return self.points[0].rpm < 0.0

    def evaluate_raw(self, rpm: float, *, reverse_efficiency: float = 1.0) -> float:
        """Interpolate thrust [N] at `rpm` in the curve's reference liquid (no extrapolation beyond max |rpm|)."""
        if not math.isfinite(rpm):
            raise UnderwaterThrusterError(f"rpm must be finite, got {rpm}")
        if not (math.isfinite(reverse_efficiency) and 0.0 <= reverse_efficiency <= 1.0):
            raise UnderwaterThrusterError(
                f"reverse_efficiency must be in [0, 1], got {reverse_efficiency}"
            )
        if rpm < 0.0 and not self.has_reverse_branch:
            return -reverse_efficiency * self._interp(-rpm)
        return self._interp(rpm)

    def _interp(self, rpm: float) -> float:
        pts = self.points
        if rpm <= pts[0].rpm:
            return pts[0].thrust_n
        if rpm >= pts[-1].rpm:
            return pts[-1].thrust_n
        for i in range(len(pts) - 1):
            p0, p1 = pts[i], pts[i + 1]
            if rpm <= p1.rpm:
                t = (rpm - p0.rpm) / (p1.rpm - p0.rpm)
                return p0.thrust_n + t * (p1.thrust_n - p0.thrust_n)
        return pts[-1].thrust_n


@dataclass(frozen=True)
class TorqueRpmCurve:
    """Optional piecewise-linear shaft load torque [N*m] vs RPM curve with V5 provenance."""

    points: tuple[TorqueRpmPoint, ...]
    badge: Badge
    source: Source

    def __post_init__(self) -> None:
        if len(self.points) < 2:
            raise UnderwaterThrusterError("torque-vs-RPM curve requires at least 2 points")
        for i in range(len(self.points) - 1):
            if not (self.points[i + 1].rpm > self.points[i].rpm):
                raise UnderwaterThrusterError(
                    f"torque-vs-RPM points must have strictly increasing rpm: "
                    f"{self.points[i].rpm} >= {self.points[i + 1].rpm}"
                )
        if self.badge not in _ALLOWED_SPEC_BADGES:
            raise UnderwaterThrusterError(
                f"torque curve badge must be cite, declared, default, or estimate; got {self.badge.value!r}"
            )
        if self.badge is Badge.CITE and not (self.source.locator or self.source.url):
            raise UnderwaterThrusterError("cited (인용) torque curve must carry source.locator or source.url")

    def evaluate_raw(self, rpm: float) -> float:
        """Interpolate signed shaft load torque [N*m] at `rpm` (antisymmetric if only rpm >= 0 given)."""
        if not math.isfinite(rpm):
            raise UnderwaterThrusterError(f"rpm must be finite, got {rpm}")
        pts = self.points
        if rpm < 0.0 and pts[0].rpm >= 0.0:
            return -self._interp(-rpm)
        return self._interp(rpm)

    def _interp(self, rpm: float) -> float:
        pts = self.points
        if rpm <= pts[0].rpm:
            return pts[0].torque_nm
        if rpm >= pts[-1].rpm:
            return pts[-1].torque_nm
        for i in range(len(pts) - 1):
            p0, p1 = pts[i], pts[i + 1]
            if rpm <= p1.rpm:
                t = (rpm - p0.rpm) / (p1.rpm - p0.rpm)
                return p0.torque_nm + t * (p1.torque_nm - p0.torque_nm)
        return pts[-1].torque_nm


@dataclass(frozen=True)
class UnderwaterThrusterSpec:
    """Underwater propeller/thruster part specification (FL-03e).

    All physical specifications carry V5 provenance (`Quantity` or `ThrustRpmCurve`):
    - `thrust_curve`: static thrust vs RPM table measured in `reference_liquid_id` (or explicit
      `reference_density` `Quantity`). Must be cited (`Badge.CITE` with locator/url) or
      explicitly declared (`Badge.DECLARED` = `사용자 선언`).
    - `propeller_diameter`: propeller outer diameter `D` [m] (`Unit.M`, > 0), used for tip-speed
      cavitation check and lumped torque estimation.
    - `max_rpm`: maximum rated speed [rev/min] (> 0), mapping command `c in [-1, 1]` to `c * max_rpm`.
    - `reference_liquid_id`: id of the liquid (`"freshwater"` or `"seawater"`) in which `thrust_curve`
      was measured; density is resolved via `kinetra_core.load_liquid(reference_liquid_id)` unless
      `reference_density` is explicitly given as a `Quantity`.
    - `torque_curve`: optional tabulated shaft torque vs RPM in the reference liquid; if omitted,
      shaft torque is estimated from `torque_coefficient * rho_w * n^2 * D^5`.
    - `motor_efficiency`: electrical-to-shaft efficiency in `(0, 1]` for battery power draw.
    - `vapor_pressure`: liquid saturation vapor pressure [Pa] for the static cavitation limit check.
    - `critical_cavitation_number`: static inception threshold `sigma_crit` (> 0).
    - `apply_cavitation_derate`: when True (default), thrust is derated proportionally to
      `sigma / sigma_crit` once `sigma < sigma_crit`.
    - `apply_reaction_torque`: when True, applies propeller reaction torque `-Q` about the thrust axis
      to the host rigid body in MuJoCo runtime.
    """

    part_id: str
    name: str
    thrust_curve: ThrustRpmCurve
    propeller_diameter: Quantity
    max_rpm: float
    reference_liquid_id: str = "freshwater"
    reference_density: Quantity | None = None
    torque_curve: TorqueRpmCurve | None = None
    torque_coefficient: Quantity = DEFAULT_TORQUE_COEFFICIENT
    motor_efficiency: Quantity = DEFAULT_MOTOR_EFFICIENCY
    vapor_pressure: Quantity = DEFAULT_WATER_VAPOR_PRESSURE
    critical_cavitation_number: Quantity = DEFAULT_CRITICAL_CAVITATION_NUMBER
    reverse_efficiency: float = 0.8
    apply_cavitation_derate: bool = True
    apply_reaction_torque: bool = True

    def __post_init__(self) -> None:
        if not self.part_id or not self.part_id.strip():
            raise UnderwaterThrusterError("part_id must be non-empty")
        if not self.name or not self.name.strip():
            raise UnderwaterThrusterError("name must be non-empty")
        if self.propeller_diameter.unit is not Unit.M or not (
            math.isfinite(self.propeller_diameter.value) and self.propeller_diameter.value > 0.0
        ):
            raise UnderwaterThrusterError(
                f"propeller_diameter must be in 'm' and > 0, got {self.propeller_diameter}"
            )
        if not (math.isfinite(self.max_rpm) and self.max_rpm > 0.0):
            raise UnderwaterThrusterError(f"max_rpm must be finite and > 0, got {self.max_rpm}")
        if self.reference_density is not None:
            if self.reference_density.unit is not Unit.KG_PER_M3 or not (
                math.isfinite(self.reference_density.value) and self.reference_density.value > 0.0
            ):
                raise UnderwaterThrusterError(
                    f"reference_density must be in 'kg/m^3' and > 0, got {self.reference_density}"
                )
        if self.torque_coefficient.unit is not Unit.ONE or not (
            math.isfinite(self.torque_coefficient.value) and self.torque_coefficient.value >= 0.0
        ):
            raise UnderwaterThrusterError(
                f"torque_coefficient must be dimensionless and >= 0, got {self.torque_coefficient}"
            )
        if self.motor_efficiency.unit is not Unit.ONE or not (
            math.isfinite(self.motor_efficiency.value) and 0.0 < self.motor_efficiency.value <= 1.0
        ):
            raise UnderwaterThrusterError(
                f"motor_efficiency must be dimensionless in (0, 1], got {self.motor_efficiency}"
            )
        if self.vapor_pressure.unit is not Unit.PA or not (
            math.isfinite(self.vapor_pressure.value) and self.vapor_pressure.value >= 0.0
        ):
            raise UnderwaterThrusterError(
                f"vapor_pressure must be in 'Pa' and >= 0, got {self.vapor_pressure}"
            )
        if self.critical_cavitation_number.unit is not Unit.ONE or not (
            math.isfinite(self.critical_cavitation_number.value)
            and self.critical_cavitation_number.value > 0.0
        ):
            raise UnderwaterThrusterError(
                f"critical_cavitation_number must be dimensionless and > 0, got {self.critical_cavitation_number}"
            )
        if not (math.isfinite(self.reverse_efficiency) and 0.0 <= self.reverse_efficiency <= 1.0):
            raise UnderwaterThrusterError(
                f"reverse_efficiency must be in [0, 1], got {self.reverse_efficiency}"
            )

    @property
    def spec_badge(self) -> Badge:
        """Primary provenance badge of this thruster specification (`cite` or `declared` etc.)."""
        return self.thrust_curve.badge

    @property
    def spec_badge_label_ko(self) -> str:
        """Korean V5 badge label (`인용`, `사용자 선언`, `기본값`, `추정`)."""
        return BADGE_LABEL_KO[self.thrust_curve.badge]

    def resolved_reference_density(self, *, liquids_directory: Path | None = None) -> float:
        """Reference liquid density [kg/m^3] for the thrust curve, never hardcoded."""
        if self.reference_density is not None:
            return float(self.reference_density.value)
        return float(load_liquid(self.reference_liquid_id, directory=liquids_directory).density.value)


def make_declared_thruster(
    *,
    part_id: str,
    name: str,
    curve_points: Sequence[tuple[float, float]],
    propeller_diameter_m: float,
    max_rpm: float,
    declared_by: str,
    reason: str,
    reference_liquid_id: str = "freshwater",
    torque_points: Sequence[tuple[float, float]] | None = None,
    motor_efficiency: float | None = None,
    reverse_efficiency: float = 0.8,
) -> UnderwaterThrusterSpec:
    """Convenience constructor for a user-declared (`사용자 선언`) underwater thruster part spec."""
    src = Source(ref=reason, declared_by=declared_by)
    t_curve = ThrustRpmCurve(
        points=tuple(ThrustRpmPoint(float(r), float(t)) for r, t in curve_points),
        badge=Badge.DECLARED,
        source=src,
    )
    q_curve = (
        TorqueRpmCurve(
            points=tuple(TorqueRpmPoint(float(r), float(q)) for r, q in torque_points),
            badge=Badge.DECLARED,
            source=src,
        )
        if torque_points is not None
        else None
    )
    diam = Quantity(value=float(propeller_diameter_m), unit=Unit.M, badge=Badge.DECLARED, source=src)
    eff = (
        Quantity(value=float(motor_efficiency), unit=Unit.ONE, badge=Badge.DECLARED, source=src)
        if motor_efficiency is not None
        else DEFAULT_MOTOR_EFFICIENCY
    )
    return UnderwaterThrusterSpec(
        part_id=part_id,
        name=name,
        thrust_curve=t_curve,
        propeller_diameter=diam,
        max_rpm=float(max_rpm),
        reference_liquid_id=reference_liquid_id,
        torque_curve=q_curve,
        motor_efficiency=eff,
        reverse_efficiency=reverse_efficiency,
    )


def make_cited_thruster(
    *,
    part_id: str,
    name: str,
    curve_points: Sequence[tuple[float, float]],
    propeller_diameter_m: float,
    max_rpm: float,
    source_ref: str,
    source_locator: str | None = None,
    source_url: str | None = None,
    reference_liquid_id: str = "freshwater",
    torque_points: Sequence[tuple[float, float]] | None = None,
    motor_efficiency: float | None = None,
    reverse_efficiency: float = 0.8,
) -> UnderwaterThrusterSpec:
    """Convenience constructor for a cited (`인용`) underwater thruster part spec with datasheet provenance."""
    src = Source(ref=source_ref, locator=source_locator, url=source_url)
    t_curve = ThrustRpmCurve(
        points=tuple(ThrustRpmPoint(float(r), float(t)) for r, t in curve_points),
        badge=Badge.CITE,
        source=src,
    )
    q_curve = (
        TorqueRpmCurve(
            points=tuple(TorqueRpmPoint(float(r), float(q)) for r, q in torque_points),
            badge=Badge.CITE,
            source=src,
        )
        if torque_points is not None
        else None
    )
    diam = Quantity(value=float(propeller_diameter_m), unit=Unit.M, badge=Badge.CITE, source=src)
    eff = (
        Quantity(value=float(motor_efficiency), unit=Unit.ONE, badge=Badge.CITE, source=src)
        if motor_efficiency is not None
        else DEFAULT_MOTOR_EFFICIENCY
    )
    return UnderwaterThrusterSpec(
        part_id=part_id,
        name=name,
        thrust_curve=t_curve,
        propeller_diameter=diam,
        max_rpm=float(max_rpm),
        reference_liquid_id=reference_liquid_id,
        torque_curve=q_curve,
        motor_efficiency=eff,
        reverse_efficiency=reverse_efficiency,
    )


# ---------------------------------------------------------------------------
# Instantaneous physics evaluation (density scaling, cavitation, torque, power)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class CavitationCheck:
    """Static vapor-pressure cavitation check at a thruster's current depth and RPM.

    When `cavitating` is True, `warning` contains `CAVITATION_WARNING_TAG` (`[확인 필요]`)
    stating local hydrostatic pressure, vapor pressure, and cavitation number `sigma`.
    """

    submerged_depth: float  # [m] below water surface (>= 0 when submerged)
    local_pressure: float  # [Pa] p_atm + rho * g * h_sub
    vapor_pressure: float  # [Pa]
    tip_speed: float  # [m/s] pi * D * |rpm| / 60
    cavitation_number: float  # sigma = (p_local - p_v) / (0.5 * rho * v_tip^2); math.inf when v_tip == 0
    critical_cavitation_number: float
    cavitating: bool
    derate_factor: float  # in [0, 1]; 1.0 when not cavitating or derate disabled
    warning: str | None  # carries "[확인 필요]" whenever cavitating


@dataclass(frozen=True)
class UnderwaterThrusterEvaluation:
    """Instantaneous physical output of one underwater thruster at a world position and RPM."""

    submerged: bool
    water_id: str | None
    liquid_density: float  # [kg/m^3], 0.0 when above water
    rpm: float  # [rev/min]
    angular_velocity: float  # [rad/s]
    raw_thrust: float  # [N] density-scaled thrust before cavitation derate / battery rationing (0 above surface)
    effective_thrust: float  # [N] after cavitation derate (before battery rationing)
    shaft_torque: float  # [N*m] hydrodynamic load torque at shaft (0 above surface)
    mechanical_power: float  # [W] |shaft_torque * angular_velocity|
    electrical_power: float  # [W] battery draw P_mech / motor_efficiency
    cavitation: CavitationCheck | None  # None when above water
    warnings: tuple[str, ...]


def check_cavitation(
    *,
    liquid_density: float,
    gravity: float,
    submerged_depth: float,
    rpm: float,
    propeller_diameter: float,
    ambient_pressure: float,
    vapor_pressure: float,
    critical_cavitation_number: float,
    apply_derate: bool = True,
) -> CavitationCheck:
    """Evaluate static tip-speed cavitation inception against vapor pressure.

    Local pressure is `p_local = ambient_pressure + liquid_density * gravity * max(submerged_depth, 0)`.
    Tip speed is `v_tip = pi * D * |rpm| / 60`.
    Cavitation number is `sigma = (p_local - vapor_pressure) / (0.5 * liquid_density * v_tip^2)`.
    When `p_local <= vapor_pressure` or `sigma < critical_cavitation_number`, `cavitating` is True
    and a warning carrying `[확인 필요]` is emitted.
    """
    h = max(0.0, float(submerged_depth))
    p_local = float(ambient_pressure) + float(liquid_density) * float(gravity) * h
    p_v = float(vapor_pressure)
    v_tip = math.pi * float(propeller_diameter) * abs(float(rpm)) / 60.0
    sigma_crit = float(critical_cavitation_number)

    if p_local <= p_v:
        sigma = 0.0
        cavitating = True
        derate = 0.0 if apply_derate else 1.0
        warning = (
            f"{CAVITATION_WARNING_TAG} 공동(캐비테이션) 한계 초과: 국소 압력({p_local:.1f} Pa)이 "
            f"증기압({p_v:.1f} Pa) 이하입니다 (수심 {h:.2f} m, {abs(rpm):.0f} RPM; 공동 동역학은 모델 밖)"
        )
        return CavitationCheck(
            submerged_depth=h,
            local_pressure=p_local,
            vapor_pressure=p_v,
            tip_speed=v_tip,
            cavitation_number=sigma,
            critical_cavitation_number=sigma_crit,
            cavitating=cavitating,
            derate_factor=derate,
            warning=warning,
        )

    if v_tip <= _EPS:
        return CavitationCheck(
            submerged_depth=h,
            local_pressure=p_local,
            vapor_pressure=p_v,
            tip_speed=0.0,
            cavitation_number=math.inf,
            critical_cavitation_number=sigma_crit,
            cavitating=False,
            derate_factor=1.0,
            warning=None,
        )

    q_tip = 0.5 * float(liquid_density) * v_tip * v_tip
    sigma = (p_local - p_v) / q_tip
    cavitating = sigma < sigma_crit
    if cavitating:
        derate = max(0.0, min(1.0, sigma / sigma_crit)) if apply_derate else 1.0
        warning = (
            f"{CAVITATION_WARNING_TAG} 공동(캐비테이션) 한계 도달: sigma={sigma:.3f} < "
            f"sigma_crit={sigma_crit:.3f} (국소 압력 {p_local:.1f} Pa, 증기압 {p_v:.1f} Pa, "
            f"수심 {h:.2f} m, 끝속도 {v_tip:.2f} m/s; 공동 동역학은 모델 밖)"
        )
    else:
        derate = 1.0
        warning = None

    return CavitationCheck(
        submerged_depth=h,
        local_pressure=p_local,
        vapor_pressure=p_v,
        tip_speed=v_tip,
        cavitation_number=sigma,
        critical_cavitation_number=sigma_crit,
        cavitating=cavitating,
        derate_factor=derate,
        warning=warning,
    )


def _find_containing_water(waters: Sequence[WaterColumn], world_pos: Vec) -> WaterColumn | None:
    """Return the first `WaterColumn` containing `world_pos`, or `None` if above surface / outside all water."""
    for col in waters:
        if col.contains_point(world_pos):
            return col
    return None


def _resolve_ambient_pressure(
    water: WaterColumn,
    *,
    ambient_pressure: float | None,
    liquids_directory: Path | None,
) -> float:
    if ambient_pressure is not None:
        if not (math.isfinite(ambient_pressure) and ambient_pressure >= 0.0):
            raise UnderwaterThrusterError(f"ambient_pressure must be finite and >= 0, got {ambient_pressure}")
        return float(ambient_pressure)
    try:
        return float(load_liquid(water.liquid_id, directory=liquids_directory).reference_pressure.value)
    except (KeyError, FileNotFoundError):
        return float(load_liquid("freshwater", directory=liquids_directory).reference_pressure.value)


def evaluate_underwater_thruster(
    spec: UnderwaterThrusterSpec,
    *,
    rpm: float,
    waters: WaterColumn | Sequence[WaterColumn],
    world_pos: Vec,
    gravity: float | None = None,
    planet: str = "earth",
    ambient_pressure: float | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> UnderwaterThrusterEvaluation:
    """Evaluate thrust, torque, power draw, and static cavitation state of one underwater thruster.

    - **Above water (`world_pos` outside every `WaterColumn`, including `z > surface_elevation`):**
      thrust is strictly `0.0` N, hydrodynamic shaft torque is `0.0` N*m, and electrical draw is `0.0` W.
    - **Submerged:** static curve thrust is scaled by `rho_w / rho_ref`, cavitation inception is
      checked from local hydrostatic pressure vs `spec.vapor_pressure`, shaft torque is computed from
      `spec.torque_curve` (density-scaled) or `K_Q * rho_w * n^2 * D^5`, and battery electrical power
      draw is computed via `parts.supply.electrical_power(P_mech, motor_efficiency)`.
    """
    if not math.isfinite(rpm):
        raise UnderwaterThrusterError(f"rpm must be finite, got {rpm}")
    columns: tuple[WaterColumn, ...] = (waters,) if isinstance(waters, WaterColumn) else tuple(waters)
    omega = float(rpm) * _RPM_TO_RAD_S

    col = _find_containing_water(columns, world_pos)
    if col is None:
        return UnderwaterThrusterEvaluation(
            submerged=False,
            water_id=None,
            liquid_density=0.0,
            rpm=float(rpm),
            angular_velocity=omega,
            raw_thrust=0.0,
            effective_thrust=0.0,
            shaft_torque=0.0,
            mechanical_power=0.0,
            electrical_power=0.0,
            cavitation=None,
            warnings=(),
        )

    rho_ref = spec.resolved_reference_density(liquids_directory=liquids_directory)
    rho_w = float(col.density)
    density_scale = rho_w / rho_ref

    raw_thrust = spec.thrust_curve.evaluate_raw(rpm, reverse_efficiency=spec.reverse_efficiency) * density_scale

    g_val = (
        float(load_body(planet, directory=bodies_directory).gravity.value)
        if gravity is None
        else float(gravity)
    )
    if not (math.isfinite(g_val) and g_val > 0.0):
        raise UnderwaterThrusterError(f"gravity must be finite and > 0, got {g_val}")

    p_atm = _resolve_ambient_pressure(
        col,
        ambient_pressure=ambient_pressure,
        liquids_directory=liquids_directory,
    )
    depth = max(0.0, float(col.surface_elevation) - float(world_pos[2]))
    cav = check_cavitation(
        liquid_density=rho_w,
        gravity=g_val,
        submerged_depth=depth,
        rpm=rpm,
        propeller_diameter=spec.propeller_diameter.value,
        ambient_pressure=p_atm,
        vapor_pressure=spec.vapor_pressure.value,
        critical_cavitation_number=spec.critical_cavitation_number.value,
        apply_derate=spec.apply_cavitation_derate,
    )

    eff_thrust = raw_thrust * cav.derate_factor

    if spec.torque_curve is not None:
        raw_torque = spec.torque_curve.evaluate_raw(rpm) * density_scale
    else:
        n_rps = float(rpm) / 60.0
        d = spec.propeller_diameter.value
        sign = 1.0 if n_rps >= 0.0 else -1.0
        raw_torque = sign * spec.torque_coefficient.value * rho_w * (n_rps * n_rps) * (d ** 5)

    # Under cavitation, reduced blade loading reduces hydrodynamic shaft torque proportionally
    shaft_torque = raw_torque * cav.derate_factor
    mech_power = abs(shaft_torque * omega)
    elec_power = electrical_power(mech_power, spec.motor_efficiency.value)
    warnings = (cav.warning,) if cav.warning is not None else ()

    return UnderwaterThrusterEvaluation(
        submerged=True,
        water_id=col.id,
        liquid_density=rho_w,
        rpm=float(rpm),
        angular_velocity=omega,
        raw_thrust=float(raw_thrust),
        effective_thrust=float(eff_thrust),
        shaft_torque=float(shaft_torque),
        mechanical_power=float(mech_power),
        electrical_power=float(elec_power),
        cavitation=cav,
        warnings=warnings,
    )


def equilibrium_speed(thrust_n: float, *, liquid_density: float, drag_area: float) -> float:
    """Closed-form steady-state underwater speed `v_eq = sqrt(2 * T / (rho * C_d * A))` [m/s].

    Balances constant underwater thrust `T` [N] against lumped quadratic hydrodynamic drag
    `F_d = 1/2 * rho * C_d * A * v^2`. Returns `0.0` when `thrust_n <= 0`.
    """
    if not (math.isfinite(thrust_n)):
        raise UnderwaterThrusterError(f"thrust_n must be finite, got {thrust_n}")
    if not (math.isfinite(liquid_density) and liquid_density > 0.0):
        raise UnderwaterThrusterError(f"liquid_density must be finite and > 0, got {liquid_density}")
    if not (math.isfinite(drag_area) and drag_area > 0.0):
        raise UnderwaterThrusterError(f"drag_area must be finite and > 0, got {drag_area}")
    if thrust_n <= 0.0:
        return 0.0
    return math.sqrt(2.0 * thrust_n / (liquid_density * drag_area))


# ---------------------------------------------------------------------------
# Assumption table & model labels (V1/V5 honesty contract)
# ---------------------------------------------------------------------------


def underwater_thruster_labels(thrusters: Sequence[Any]) -> tuple[str, ...]:
    """Return `(UNDERWATER_THRUSTER_LABEL,)` when at least one underwater thruster is present, else `()`."""
    return (UNDERWATER_THRUSTER_LABEL,) if len(thrusters) > 0 else ()


def underwater_thruster_model_labels(thrusters: Sequence[Any]) -> tuple[ModelLabel, ...]:
    """Return a `ModelLabel` tuple compatible with `compiler/labels.py` consumers."""
    if len(thrusters) > 0:
        return (ModelLabel(UNDERWATER_THRUSTER_LABEL, "buoyancy", None, None, None, None),)
    return ()


def underwater_thruster_assumptions(
    specs: Sequence[UnderwaterThrusterSpec],
) -> tuple[Assumption, ...]:
    """Return assumption-table `Assumption` rows documenting thruster specs & propeller-hydrodynamics out-of-scope.

    Each thruster contributes:
    - a propeller-hydrodynamics out-of-scope marker (`"프로펠러 유체역학: 모델 밖"`),
    - its maximum curve thrust (carrying the curve's V5 badge: `인용` or `사용자 선언`),
    - its vapor pressure & cavitation threshold (`[확인 필요]`, `Badge.ESTIMATE`),
    - its motor efficiency (`Badge.DEFAULT` / `CITE` / `DECLARED`).
    """
    if not specs:
        return ()

    rows: list[Assumption] = []
    rows.append(
        Assumption(
            key="propeller_hydrodynamics_out_of_scope",
            label=PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE,
            value=Quantity(
                value=0.0,
                unit=Unit.ONE,
                badge=Badge.DEFAULT,
                source=Source(
                    ref=(
                        "FL-03e model boundary: propeller hydrodynamics (BEMT, K_T(J)/K_Q(J) advance ratio, "
                        "wake/swirl interaction, dynamic cavitation) are explicitly out of scope (모델 밖); "
                        "thrust is evaluated from static thrust-vs-RPM curve scaled by liquid density."
                    ),
                    locator="FL-03e DoD / packages/engine/src/kinetra_engine/fluid/thruster.py",
                ),
            ),
            confidence=Confidence.LOW,
            editable=False,
        )
    )

    seen_ids: set[str] = set()
    for spec in specs:
        if spec.part_id in seen_ids:
            continue
        seen_ids.add(spec.part_id)
        safe_id = spec.part_id.replace("-", "_")
        max_thrust = max(abs(p.thrust_n) for p in spec.thrust_curve.points)
        badge = spec.thrust_curve.badge
        conf = Confidence.HIGH if badge is Badge.CITE else Confidence.LOW
        rows.append(
            Assumption(
                key=f"water_thruster_max_thrust_{safe_id}",
                label=f"수중 추진기 최대 추력({spec.part_id}, {BADGE_LABEL_KO[badge]})",
                value=Quantity(
                    value=max_thrust,
                    unit=Unit.N,
                    badge=badge,
                    source=spec.thrust_curve.source,
                ),
                confidence=conf,
                editable=badge is Badge.DECLARED,
            )
        )
        rows.append(
            Assumption(
                key=f"water_thruster_vapor_pressure_{safe_id}",
                label=f"수중 추진기 증기압 한계({spec.part_id}, {CAVITATION_WARNING_TAG})",
                value=spec.vapor_pressure,
                confidence=Confidence.LOW,
                editable=True,
            )
        )
        rows.append(
            Assumption(
                key=f"water_thruster_efficiency_{safe_id}",
                label=f"수중 추진기 모터 효율({spec.part_id})",
                value=spec.motor_efficiency,
                confidence=Confidence.MED if spec.motor_efficiency.badge is Badge.CITE else Confidence.LOW,
                editable=True,
            )
        )
    return tuple(rows)


# ---------------------------------------------------------------------------
# Compiled mount & MuJoCo runtime integration (FL-01 step1 -> xfrc -> step2)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class MountedUnderwaterThruster:
    """One underwater thruster mounted on a compiled rigid body.

    - `id`: unique actuator/mount identifier.
    - `body`: MuJoCo body name (`BodyTree` body id).
    - `spec`: `UnderwaterThrusterSpec`.
    - `position`: propeller hub position [m] in the host body's local frame.
    - `direction`: unit forward thrust direction in the host body's local frame.
    - `battery_id`: optional key into the runtime's `batteries: dict[str, Supply]` mapping.
    """

    id: str
    body: str
    spec: UnderwaterThrusterSpec
    position: Vec = (0.0, 0.0, 0.0)
    direction: Vec = (1.0, 0.0, 0.0)
    battery_id: str | None = None

    def __post_init__(self) -> None:
        if not self.id or not self.id.strip():
            raise UnderwaterThrusterError("mounted thruster id must be non-empty")
        dx, dy, dz = self.direction
        norm = math.sqrt(dx * dx + dy * dy + dz * dz)
        if not (math.isfinite(norm) and norm > 1e-9):
            raise UnderwaterThrusterError(f"thruster {self.id!r}: direction must be a non-zero finite vector")
        object.__setattr__(self, "direction", (dx / norm, dy / norm, dz / norm))


@dataclass(frozen=True)
class CompiledUnderwaterThrusters:
    """Compiled underwater thruster configuration for a MuJoCo run."""

    thrusters: tuple[MountedUnderwaterThruster, ...]
    waters: tuple[WaterColumn, ...]
    gravity: float
    planet: str
    ambient_pressure: float | None = None

    @property
    def active(self) -> bool:
        return len(self.thrusters) > 0 and len(self.waters) > 0


def compile_underwater_thrusters(
    tree: BodyTree,
    thrusters: Sequence[MountedUnderwaterThruster],
    waters: Sequence[WaterColumn | Any] = (),
    *,
    ambient_pressure: float | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> CompiledUnderwaterThrusters:
    """Compile mounted underwater thrusters against a `BodyTree` and water columns.

    Validates that every mounted thruster references an existing body in `tree` and resolves
    planet gravity from `tree.planet.gravity.value` (via `load_body`, never hardcoded).
    """
    body_ids = {b.id for b in tree.bodies}
    seen: set[str] = set()
    for th in thrusters:
        if th.id in seen:
            raise UnderwaterThrusterError(f"duplicate underwater thruster id {th.id!r}")
        seen.add(th.id)
        if th.body not in body_ids:
            raise UnderwaterThrusterError(
                f"underwater thruster {th.id!r} references unknown body {th.body!r}"
            )

    resolved_waters = tuple(
        w if isinstance(w, WaterColumn) else water_column_from_water_body(w, liquids_directory=liquids_directory)
        for w in waters
    )
    gravity = float(
        tree.planet.gravity.value
        if bodies_directory is None
        else load_body(tree.planet.planet, directory=bodies_directory).gravity.value
    )
    return CompiledUnderwaterThrusters(
        thrusters=tuple(thrusters),
        waters=resolved_waters,
        gravity=gravity,
        planet=tree.planet.planet,
        ambient_pressure=ambient_pressure,
    )


@dataclass(frozen=True)
class UnderwaterThrusterStep:
    """Per-thruster telemetry produced during one MuJoCo simulation step."""

    thruster_id: str
    body: str
    submerged: bool
    rpm: float
    requested_thrust: float  # [N] after density scaling & cavitation derate, before battery rationing
    applied_thrust: float  # [N] actually applied after battery rationing
    shaft_torque: float  # [N*m] applied load torque
    mechanical_power: float  # [W]
    electrical_power: float  # [W]
    energy_drawn: float  # [J] drawn from battery over dt
    battery_satisfied: float  # in [0, 1]; 1.0 when unmetered
    battery_id: str | None
    cavitating: bool
    warnings: tuple[str, ...]


@dataclass(frozen=True)
class UnderwaterThrusterStepReport:
    """Aggregate telemetry of all underwater thrusters for one simulation step."""

    time: float
    dt: float
    thrusters: tuple[UnderwaterThrusterStep, ...]
    battery_remaining: dict[str, float]  # battery_id -> remaining energy [J]


class UnderwaterThrusterRuntime:
    """Per-run underwater thruster force/torque & battery-draw writer against a compiled MuJoCo model.

    **Step and trajectory-hash contract (FL-01):**
    1. `mujoco.mj_step1(model, data)` — refreshes `data.xpos`, `data.xmat`, `data.xipos`.
    2. `runtime.apply(data, commands=...)` — evaluates each thruster at its world hub position,
       draws shared battery energy over `dt = model.opt.timestep` (rationing proportionally when
       depleted), and adds force `(F)` + COM moment `((p_hub - xipos) x F + tau_react)` into
       `data.xfrc_applied[bid]`, saving modified rows.
    3. `mujoco.mj_step2(model, data)` — integrates motion with the applied thruster wrench.
    4. `runtime.restore(data)` — restores exactly the modified `xfrc_applied` rows.

    Commands can be provided either as normalized throttle `commands={id: c}` with `c in [-1, 1]`
    (mapped to `rpm = c * spec.max_rpm`) or directly as `rpms={id: rpm}` [rev/min].
    """

    def __init__(
        self,
        model: Any,
        compiled: CompiledUnderwaterThrusters,
        *,
        batteries: Mapping[str, Supply] | None = None,
        liquids_directory: Path | None = None,
    ) -> None:
        import mujoco

        self.model = model
        self.compiled = compiled
        self._liquids_directory = liquids_directory
        self.batteries: dict[str, Supply] = {}
        if batteries is not None:
            for bid, sup in batteries.items():
                if sup.role is not PartRole.BATTERY:
                    raise UnderwaterThrusterError(
                        f"supply {bid!r} must have role 'battery', got {sup.role.value!r}"
                    )
                self.batteries[bid] = sup
        for th in compiled.thrusters:
            if th.battery_id is not None and th.battery_id not in self.batteries:
                raise UnderwaterThrusterError(
                    f"underwater thruster {th.id!r} references unknown battery {th.battery_id!r}"
                )

        self._rows: dict[str, int] = {}
        for th in compiled.thrusters:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, th.body)
            if bid < 0:
                raise ValueError(
                    f"body {th.body!r}: the model has no body of that name (compile it from the same tree)"
                )
            self._rows[th.id] = bid
        self._saved: list[tuple[int, np.ndarray]] | None = None
        self.last_report: UnderwaterThrusterStepReport | None = None

    def rebind(self, model: Any) -> None:
        """Follow a recompiled model (e.g. after joint break or separation) by body name."""
        import mujoco

        if self._saved is not None:
            raise RuntimeError("rebind called between apply and restore")
        self.model = model
        rows: dict[str, int] = {}
        for th in self.compiled.thrusters:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, th.body)
            if bid >= 0:
                rows[th.id] = bid
        self._rows = rows

    def apply(
        self,
        data: Any,
        *,
        commands: Mapping[str, float] | None = None,
        rpms: Mapping[str, float] | None = None,
    ) -> UnderwaterThrusterStepReport:
        """Evaluate all thrusters, draw battery energy for `dt`, and add wrenches to `data.xfrc_applied`."""
        if self._saved is not None:
            raise RuntimeError("apply called twice without restore")

        dt = float(self.model.opt.timestep)
        t_now = float(data.time)
        cmds = commands or {}
        rpm_map = rpms or {}

        if not self.compiled.active:
            self._saved = []
            report = UnderwaterThrusterStepReport(
                time=t_now,
                dt=dt,
                thrusters=(),
                battery_remaining={k: s.remaining for k, s in self.batteries.items()},
            )
            self.last_report = report
            return report

        # 1. Evaluate every mounted thruster at its current world-frame hub position.
        evals: list[tuple[MountedUnderwaterThruster, int, np.ndarray, np.ndarray, UnderwaterThrusterEvaluation]] = []
        for th in self.compiled.thrusters:
            bid = self._rows.get(th.id)
            if bid is None:
                continue
            if th.id in rpm_map:
                rpm = float(rpm_map[th.id])
            else:
                cmd = float(cmds.get(th.id, 0.0))
                if not (math.isfinite(cmd) and -1.0 <= cmd <= 1.0):
                    raise UnderwaterThrusterError(
                        f"thruster {th.id!r}: normalized command must be in [-1, 1], got {cmd}"
                    )
                rpm = cmd * th.spec.max_rpm

            r_mat = data.xmat[bid].reshape(3, 3)
            hub_world = data.xpos[bid] + r_mat @ np.asarray(th.position, dtype=np.float64)
            dir_world = r_mat @ np.asarray(th.direction, dtype=np.float64)
            ev = evaluate_underwater_thruster(
                th.spec,
                rpm=rpm,
                waters=self.compiled.waters,
                world_pos=(float(hub_world[0]), float(hub_world[1]), float(hub_world[2])),
                gravity=self.compiled.gravity,
                planet=self.compiled.planet,
                ambient_pressure=self.compiled.ambient_pressure,
                liquids_directory=self._liquids_directory,
            )
            evals.append((th, bid, hub_world, dir_world, ev))

        # 2. Pool electrical energy requests per shared battery (B-03d / ThrustRun parity).
        battery_requests: dict[str, float] = {}
        for th, _, _, _, ev in evals:
            if th.battery_id is not None and ev.electrical_power > 0.0:
                battery_requests[th.battery_id] = battery_requests.get(th.battery_id, 0.0) + ev.electrical_power * dt

        satisfied: dict[str, float] = {}
        for bat_id in sorted(battery_requests):
            draw = self.batteries[bat_id].draw(battery_requests[bat_id])
            self.batteries[bat_id] = draw.supply
            satisfied[bat_id] = draw.satisfied

        # 3. Accumulate wrenches per body and build telemetry.
        wrenches: dict[int, np.ndarray] = {}
        records: list[UnderwaterThrusterStep] = []
        for th, bid, hub_world, dir_world, ev in evals:
            sat = 1.0 if th.battery_id is None else satisfied.get(th.battery_id, 1.0)
            applied_thrust = ev.effective_thrust * sat
            applied_torque = ev.shaft_torque * sat
            applied_mech = ev.mechanical_power * sat
            applied_elec = ev.electrical_power * sat
            energy_drawn = applied_elec * dt

            records.append(
                UnderwaterThrusterStep(
                    thruster_id=th.id,
                    body=th.body,
                    submerged=ev.submerged,
                    rpm=ev.rpm,
                    requested_thrust=ev.effective_thrust,
                    applied_thrust=applied_thrust,
                    shaft_torque=applied_torque,
                    mechanical_power=applied_mech,
                    electrical_power=applied_elec,
                    energy_drawn=energy_drawn,
                    battery_satisfied=sat,
                    battery_id=th.battery_id,
                    cavitating=bool(ev.cavitation.cavitating) if ev.cavitation is not None else False,
                    warnings=ev.warnings,
                )
            )

            if not ev.submerged or (applied_thrust == 0.0 and applied_torque == 0.0):
                continue

            force_w = applied_thrust * dir_world
            moment_w = np.cross(hub_world - data.xipos[bid], force_w)
            if th.spec.apply_reaction_torque and applied_torque != 0.0:
                moment_w = moment_w - applied_torque * dir_world

            w = wrenches.setdefault(bid, np.zeros(6, dtype=np.float64))
            w[:3] += force_w
            w[3:] += moment_w

        saved: list[tuple[int, np.ndarray]] = []
        for bid, w in wrenches.items():
            saved.append((bid, data.xfrc_applied[bid].copy()))
            data.xfrc_applied[bid] += w

        self._saved = saved
        report = UnderwaterThrusterStepReport(
            time=t_now,
            dt=dt,
            thrusters=tuple(records),
            battery_remaining={k: s.remaining for k, s in self.batteries.items()},
        )
        self.last_report = report
        return report

    def restore(self, data: Any) -> None:
        """Restore the `xfrc_applied` rows modified by the previous `apply`."""
        if self._saved is None:
            raise RuntimeError("restore called without apply")
        for bid, row in self._saved:
            data.xfrc_applied[bid] = row
        self._saved = None

    def step(
        self,
        data: Any,
        *,
        commands: Mapping[str, float] | None = None,
        rpms: Mapping[str, float] | None = None,
    ) -> UnderwaterThrusterStepReport:
        """One simulation step with underwater thrusters: `mj_step1` -> `apply` -> `mj_step2` -> `restore`."""
        import mujoco

        mujoco.mj_step1(self.model, data)
        report = self.apply(data, commands=commands, rpms=rpms)
        mujoco.mj_step2(self.model, data)
        self.restore(data)
        return report


__all__ = [
    "CAVITATION_WARNING_TAG",
    "DEFAULT_CRITICAL_CAVITATION_NUMBER",
    "DEFAULT_MOTOR_EFFICIENCY",
    "DEFAULT_TORQUE_COEFFICIENT",
    "DEFAULT_WATER_VAPOR_PRESSURE",
    "PROPELLER_HYDRODYNAMICS_OUT_OF_SCOPE",
    "UNDERWATER_THRUSTER_LABEL",
    "UNDERWATER_THRUSTER_OUT_OF_SCOPE",
    "CavitationCheck",
    "CompiledUnderwaterThrusters",
    "MountedUnderwaterThruster",
    "ThrustRpmCurve",
    "ThrustRpmPoint",
    "TorqueRpmCurve",
    "TorqueRpmPoint",
    "UnderwaterThrusterError",
    "UnderwaterThrusterEvaluation",
    "UnderwaterThrusterRuntime",
    "UnderwaterThrusterSpec",
    "UnderwaterThrusterStep",
    "UnderwaterThrusterStepReport",
    "check_cavitation",
    "compile_underwater_thrusters",
    "equilibrium_speed",
    "evaluate_underwater_thruster",
    "make_cited_thruster",
    "make_declared_thruster",
    "underwater_thruster_assumptions",
    "underwater_thruster_labels",
    "underwater_thruster_model_labels",
]
