"""[CB-04b] Abstract kinetic projectile and energy-declared launcher parts (`kinetra_engine.pvp.launcher`).

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
- Strictly game-level abstract rigid-body sphere/cylinder projectiles and energy-declared
  kinetic launchers (`declared_launch_energy` [J]) ONLY.
- Every combat part carries `export_policy = ExportPolicy.GAME_ONLY` (`"game_only"`) and is
  permanently excluded from BOM, STEP/STL CAD, hardware specification sheets, drawings, and
  S5 kit exports (`kinetra_core.export_policy`, `kinetra_engine.pvp.policy_check`).
- NO explosives, NO propellant chemistry or combustion fields, NO warheads/fuzes, NO terminal
  ballistics (penetration depth, fragmentation, spalling), NO real-weapon guidance/tracking,
  and NO real-world weapon system names, calibers, or military designations.
- Every physical specification is a V5 `Quantity` carrying an explicit badge and non-placeholder
  source. `declared_launch_energy` only permits `Badge.DECLARED` (`사용자 선언`) or
  `Badge.DEFAULT` (`기본값`); claiming `cite`, `estimate`, or `sim` for an unmodelled abstract
  energy source is rejected.
- Launch configurations whose speed exceeds the CB-02 tunneling safety cap
  (`docs/research/cb02-impact-spike.md` §5.2) are rejected before simulation.
- Zero hardcoded planet gravity or liquid density literals: planetary environments are read
  solely through `kinetra_core.load_body`, and inertial tests use zero gravity (`0 0 0`).
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated, Any, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from kinetra_core import (
    MAX_TIMESTEP_S,
    Assumption,
    AxisExpr,
    Badge,
    Confidence,
    ParamDef,
    ParamTerm,
    Position,
    Quantity,
    Quaternion,
    Shape,
    ShapeComponent,
    SnapPoint,
    Source,
    SpecDef,
    Sphere,
    Unit,
    load_body,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.export_policy import (
    ExportPolicy,
    PartCategory,
    PolicyPartDef,
    has_real_weapon_designation,
)
from kinetra_core.shape import Cylinder
from kinetra_engine.compiler.drag import CYLINDER_END_CD, DRAG_LABEL, SPHERE_CD
from kinetra_engine.pvp.impact_spike import (
    DEFAULT_SPHERE_RADIUS_M,
    KINETRA_DEFAULT_CONDIM,
    KINETRA_DEFAULT_SOLIMP,
    ContactRegime,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.pvp.policy_check import check_forbidden_content

# ---------------------------------------------------------------------------
# Constants, labels, and CB-02 tunneling speed limits
# ---------------------------------------------------------------------------

LAUNCHER_ENERGY_ALLOWED_BADGES: frozenset[Badge] = frozenset({Badge.DECLARED, Badge.DEFAULT})
"""Allowed V5 badges for `declared_launch_energy`: `사용자 선언` or `기본값` only (CB-04b DoD)."""

LAUNCHER_ASSUMPTION_LABEL: str = "단순화 모델: 선언 발사 에너지"
"""Assumption-table model label for the abstract energy-declared kinetic launcher."""

PROJECTILE_DRAG_MODEL_LABEL: str = DRAG_LABEL
"""Model label attached when lumped aerodynamic drag acts on a launched projectile."""

CB02_MAX_LAUNCH_SPEED_M_S: float = 300.0
"""CB-02 §5.2 recommended S2 combat launch speed ceiling [m/s] (stiff solref + 16x substeps + swept TOI, badge: 기본값)."""

CB02_DEFAULT_SOLREF_MAX_SPEED_M_S: float = 4.0
"""CB-02 §5.1 measured non-tunneling speed ceiling [m/s] under Kinetra default solref='0.02 1' (10 mm plate, badge: 기본값)."""

CB02_STIFF_40X_MAX_SPEED_M_S: float = 800.0
"""CB-02 §5.1 measured non-tunneling speed ceiling [m/s] under stiff solref='0.0001 1' + 40x substeps (badge: 기본값)."""

CB02_DEFAULT_SUBSTEPS_PER_TICK: int = 16
"""CB-02 §5.2 / X-10 substeps per 0.002 s tick (`h = 0.125 ms`, badge: 기본값)."""

CB02_MIN_TARGET_THICKNESS_M: float = 0.010
"""CB-02 reference minimum plate thickness [m] (10 mm, badge: 기본값)."""

DEFAULT_PROJECTILE_MASS_KG: float = 0.5
"""Default abstract projectile mass [kg] (badge: 기본값)."""

DEFAULT_PROJECTILE_DIAMETER_M: float = 2.0 * DEFAULT_SPHERE_RADIUS_M
"""Default abstract sphere projectile diameter [m] (0.05 m, matching CB-02 r=25 mm grid; badge: 기본값)."""

DEFAULT_LAUNCHER_ENERGY_J: float = 250.0
"""Default declared launch energy [J] (~31.6 m/s for 0.5 kg projectile, well within CB-02 limit; badge: 기본값)."""

DEFAULT_FIRE_INTERVAL_S: float = 1.0
"""Default minimum time between shots [s] (badge: 기본값)."""

DEFAULT_AMMO_CAPACITY: int = 10
"""Default projectile count per launcher magazine [1] (badge: 기본값)."""

DEFAULT_LAUNCHER_MASS_KG: float = 15.0
"""Default abstract launcher assembly mass [kg] (badge: 기본값)."""

DEFAULT_BARREL_LENGTH_M: float = 0.4
"""Default abstract launcher cylinder length [m] (badge: 기본값)."""

DEFAULT_BARREL_RADIUS_M: float = 0.04
"""Default abstract launcher cylinder outer radius [m] (badge: 기본값)."""

_AXIS_NORM_TOL: float = 1e-6
_MIN_EFFECTIVE_INV_MASS: float = 1e-12

_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Id = Annotated[str, Field(pattern=ID_PATTERN)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class LauncherError(ValueError):
    """Base error raised for invalid launcher/projectile specifications or launch requests."""


class TunnelingSpeedExceededError(LauncherError):
    """Raised when a launcher+projectile configuration exceeds the CB-02 tunneling speed ceiling."""

    def __init__(
        self,
        *,
        launch_speed_m_s: float,
        max_speed_m_s: float,
        declared_energy_j: float,
        projectile_mass_kg: float,
        detail: str = "",
    ) -> None:
        self.launch_speed_m_s = launch_speed_m_s
        self.max_speed_m_s = max_speed_m_s
        self.declared_energy_j = declared_energy_j
        self.projectile_mass_kg = projectile_mass_kg
        extra = f" ({detail})" if detail else ""
        super().__init__(
            f"launch speed {launch_speed_m_s:.4g} m/s exceeds CB-02 tunneling limit "
            f"{max_speed_m_s:.4g} m/s for declared_launch_energy={declared_energy_j:.4g} J "
            f"and projectile mass={projectile_mass_kg:.4g} kg{extra}"
        )


class LauncherSafetyError(LauncherError):
    """Raised when a launcher or projectile definition violates the combat safety line."""


class LauncherStateError(LauncherError):
    """Raised when firing is requested while ammo is depleted or cooldown has not elapsed."""


# ---------------------------------------------------------------------------
# Enumerations & CB-02 tunneling policy
# ---------------------------------------------------------------------------


class ProjectileShapeKind(StrEnum):
    """Allowed abstract rigid-body projectile shapes (game-level sphere or cylinder ONLY)."""

    SPHERE = "sphere"
    CYLINDER = "cylinder"


class EnergyAllocationMode(StrEnum):
    """How `declared_launch_energy` is converted to launch impulse when the launcher is dynamic.

    - `TWO_BODY_EXACT` (default): Total kinetic energy added to the launcher+projectile system
      (in the pre-launch co-moving frame) equals `declared_launch_energy` via exact generalized
      reduced mass `mu_eff = 1 / (q_unit^T M^-1 q_unit)`. Momentum and angular momentum are
      conserved, and added kinetic energy equals `E` exactly (`v_p -> sqrt(2E/m_p)` as `M_L -> inf`).
    - `PROJECTILE_ENERGY`: Projectile delta-v is `sqrt(2E/m_p)` with impulse `J = sqrt(2 m_p E)`
      applied equal-and-opposite to projectile and launcher (exact momentum conservation; total
      added kinetic energy is `E * (1 + m_p / M_L)` for a free carrier).
    """

    TWO_BODY_EXACT = "two_body_exact"
    PROJECTILE_ENERGY = "projectile_energy"


class TunnelingSpeedLimit(_Strict):
    """CB-02 tunneling speed ceiling configuration (`docs/research/cb02-impact-spike.md` §5)."""

    max_speed_m_s: _Positive = CB02_MAX_LAUNCH_SPEED_M_S
    contact_regime: ContactRegime = ContactRegime.STIFF_HARD
    public_timestep_s: _Positive = MAX_TIMESTEP_S
    substeps_per_tick: Annotated[int, Field(strict=True, ge=1, le=200)] = CB02_DEFAULT_SUBSTEPS_PER_TICK
    min_target_thickness_m: _Positive = CB02_MIN_TARGET_THICKNESS_M
    geometric_safety_factor: Annotated[float, Field(allow_inf_nan=False, ge=1.0)] = 1.0
    source: Source = Field(
        default_factory=lambda: Source(
            ref=(
                "CB-02 impact spike measurement (docs/research/cb02-impact-spike.md §5.1-5.2): "
                "stiff contact solref='0.0001 1' + 16x substeps (h=0.125 ms) + swept TOI pre-check "
                "caps S2 combat launch speed at <= 300 m/s for 10 mm plates and r >= 25 mm"
            ),
            locator="docs/research/cb02-impact-spike.md §5.2",
        )
    )

    @property
    def internal_timestep_s(self) -> float:
        """Internal physics substep `h = dt / substeps_per_tick` [s]."""
        return self.public_timestep_s / float(self.substeps_per_tick)

    def geometric_no_miss_speed_cap_m_s(self, projectile_radius_m: float) -> float:
        """Analytic CB-02 geometric no-miss ceiling: `v <= (T + 2r) / (h * safety_factor)`."""
        if not math.isfinite(projectile_radius_m) or projectile_radius_m <= 0.0:
            raise LauncherError(f"projectile_radius_m must be positive and finite, got {projectile_radius_m}")
        effective_depth = self.min_target_thickness_m + 2.0 * projectile_radius_m
        return effective_depth / (self.internal_timestep_s * self.geometric_safety_factor)

    def effective_speed_cap_m_s(self, projectile_radius_m: float) -> float:
        """Binding speed ceiling [m/s] combining CB-02 measured cap and geometric no-miss bound."""
        return min(self.max_speed_m_s, self.geometric_no_miss_speed_cap_m_s(projectile_radius_m))


DEFAULT_TUNNELING_LIMIT = TunnelingSpeedLimit()
"""Standard S2 CB-02 tunneling speed ceiling (300 m/s under stiff contact + 16x substeps)."""


# ---------------------------------------------------------------------------
# Internal validation helpers
# ---------------------------------------------------------------------------


def _default_source(ref: str) -> Source:
    return Source(ref=ref)


def _check_quantity_unit_and_bounds(
    q: Quantity,
    *,
    field_name: str,
    expected_unit: Unit,
    strictly_positive: bool = True,
    allowed_badges: frozenset[Badge] | None = None,
) -> Quantity:
    if q.unit is not expected_unit:
        raise ValueError(f"{field_name} must use unit {expected_unit.value!r}, got {q.unit.value!r}")
    if strictly_positive and q.value <= 0.0:
        raise ValueError(f"{field_name} must be > 0, got {q.value}")
    if not strictly_positive and q.value < 0.0:
        raise ValueError(f"{field_name} must be >= 0, got {q.value}")
    if allowed_badges is not None and q.badge not in allowed_badges:
        allowed = ", ".join(sorted(b.value for b in allowed_badges))
        raise ValueError(
            f"{field_name} badge must be one of ({allowed}) [사용자 선언 또는 기본값], got {q.badge.value!r}"
        )
    return q


def _check_safe_part_identity(part_id: str, name: str) -> None:
    if has_real_weapon_designation(part_id, name):
        raise ValueError(
            f"combat part {part_id!r} ({name!r}) references a real weapon system or military designation "
            "(forbidden by docs/process/combat-safety-line.md §2.3)"
        )
    violations = check_forbidden_content({"id": part_id, "name": name}, location="combat_part_identity")
    if violations:
        reasons = "; ".join(v.message for v in violations)
        raise ValueError(f"combat part {part_id!r} violates combat safety line: {reasons}")


def _normalize_unit_vec(vec: Sequence[float], *, label: str) -> tuple[float, float, float]:
    if len(vec) != 3:
        raise ValueError(f"{label} must have 3 components, got {len(vec)}")
    x, y, z = float(vec[0]), float(vec[1]), float(vec[2])
    if not (math.isfinite(x) and math.isfinite(y) and math.isfinite(z)):
        raise ValueError(f"{label} components must be finite, got {vec!r}")
    norm = math.sqrt(x * x + y * y + z * z)
    if norm <= _AXIS_NORM_TOL:
        raise ValueError(f"{label} must have non-zero length, got {vec!r}")
    return (x / norm, y / norm, z / norm)


def _identity_quat() -> Quaternion:
    return Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)


def _origin_pos() -> Position:
    return Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0))


def _fixed_param(name: str, q: Quantity, *, min_value: float, max_value: float) -> ParamDef:
    low = min(min_value, q.value)
    high = max(max_value, q.value)
    src = Source(ref=f"CB-04b parameter range for {name} (game-level modelling limit, not a real weapon spec)")
    return ParamDef(
        name=name,
        unit=q.unit,
        default=q,
        min=Quantity(value=low, unit=q.unit, badge=Badge.DEFAULT, source=src),
        max=Quantity(value=high, unit=q.unit, badge=Badge.DEFAULT, source=src),
    )


# ---------------------------------------------------------------------------
# Part definitions: ProjectileSpec & LauncherSpec (`export_policy="game_only"`)
# ---------------------------------------------------------------------------


class ProjectileSpec(_Strict):
    """Game-level abstract rigid-body projectile part definition (CB-04b).

    Only sphere and right-circular-cylinder kinetic rigid bodies are permitted. Every numerical
    specification is a V5 `Quantity` with badge and source, and `export_policy` is locked to
    `ExportPolicy.GAME_ONLY`.
    """

    id: _Id = "kinetic-projectile-sphere"
    name: Annotated[str, Field(min_length=1, max_length=120)] = "Kinetic Sphere Projectile"
    category: Literal[PartCategory.PROJECTILE] = PartCategory.PROJECTILE
    export_policy: Literal[ExportPolicy.GAME_ONLY] = ExportPolicy.GAME_ONLY
    shape_kind: ProjectileShapeKind = ProjectileShapeKind.SPHERE
    mass: Quantity
    diameter: Quantity
    length: Quantity | None = None
    drag_coefficient: Quantity
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL

    @model_validator(mode="after")
    def _validate_projectile(self) -> ProjectileSpec:
        _check_safe_part_identity(self.id, self.name)
        _check_quantity_unit_and_bounds(self.mass, field_name="mass", expected_unit=Unit.KG, strictly_positive=True)
        _check_quantity_unit_and_bounds(
            self.diameter, field_name="diameter", expected_unit=Unit.M, strictly_positive=True
        )
        _check_quantity_unit_and_bounds(
            self.drag_coefficient,
            field_name="drag_coefficient",
            expected_unit=Unit.ONE,
            strictly_positive=False,
        )
        if self.shape_kind is ProjectileShapeKind.SPHERE:
            if self.length is not None:
                raise ValueError("sphere projectile must not set 'length'")
        else:
            if self.length is None:
                raise ValueError("cylinder projectile requires positive 'length' Quantity in metres")
            _check_quantity_unit_and_bounds(
                self.length, field_name="length", expected_unit=Unit.M, strictly_positive=True
            )
        return self

    @property
    def radius_m(self) -> float:
        """Projectile cross-sectional radius `d / 2` [m]."""
        return 0.5 * self.diameter.value

    @property
    def frontal_area_m2(self) -> float:
        """Reference frontal cross-sectional area `pi * r^2` [m^2]."""
        r = self.radius_m
        return math.pi * r * r

    @property
    def drag_area_m2(self) -> float:
        """Lumped aerodynamic drag area `C_d * A` [m^2]."""
        return self.drag_coefficient.value * self.frontal_area_m2

    def spec_badges(self) -> dict[str, Badge]:
        """Map every numeric specification field name to its V5 `Badge`."""
        badges = {
            "mass": self.mass.badge,
            "diameter": self.diameter.badge,
            "drag_coefficient": self.drag_coefficient.badge,
        }
        if self.length is not None:
            badges["length"] = self.length.badge
        return badges

    def to_policy_part_def(self) -> PolicyPartDef:
        """Materialize as a `PolicyPartDef` (`export_policy='game_only'`, `category='projectile'`)."""
        shape_src = Source(ref="CB-04b abstract rigid-body projectile primitive (game-level physics only)")
        params: list[ParamDef] = [
            _fixed_param("mass", self.mass, min_value=0.01, max_value=100.0),
            _fixed_param("diameter", self.diameter, min_value=0.01, max_value=0.5),
        ]
        specs: list[SpecDef] = [
            SpecDef(
                name="drag_coefficient",
                value=self.drag_coefficient.value,
                unit=self.drag_coefficient.unit,
                badge=self.drag_coefficient.badge,
                source=self.drag_coefficient.source,
            )
        ]

        if self.shape_kind is ProjectileShapeKind.SPHERE:
            primitive = Sphere(kind="sphere", radius=AxisExpr(offset=0.0, terms=(ParamTerm(param="diameter", factor=0.5),)))
        else:
            assert self.length is not None
            params.append(_fixed_param("length", self.length, min_value=0.01, max_value=1.0))
            primitive = Cylinder(
                kind="cylinder",
                radius=AxisExpr(offset=0.0, terms=(ParamTerm(param="diameter", factor=0.5),)),
                length=AxisExpr(offset=0.0, terms=(ParamTerm(param="length", factor=1.0),)),
            )

        shape = Shape(
            badge=Badge.DEFAULT,
            source=shape_src,
            components=(
                ShapeComponent(
                    id="body",
                    primitive=primitive,
                    operation="add",
                    position=_origin_pos(),
                    orientation=_identity_quat(),
                ),
            ),
        )
        return PolicyPartDef(
            id=self.id,
            name=self.name,
            category=PartCategory.PROJECTILE,
            export_policy=ExportPolicy.GAME_ONLY,
            parameters=tuple(params),
            specs=tuple(specs),
            shape=shape,
            mass_parameter="mass",
        )

    def to_manifest_record(self) -> dict[str, Any]:
        """Serialize a catalog/policy-check record verified by `kinetra_engine.pvp.policy_check`."""
        record: dict[str, Any] = {
            "id": self.id,
            "name": self.name,
            "category": self.category.value,
            "role": "projectile",
            "export_policy": self.export_policy.value,
            "shape_kind": self.shape_kind.value,
            "safety_label": self.safety_label,
            "specs": {
                "mass": self.mass.model_dump(mode="json"),
                "diameter": self.diameter.model_dump(mode="json"),
                "drag_coefficient": self.drag_coefficient.model_dump(mode="json"),
            },
        }
        if self.length is not None:
            record["specs"]["length"] = self.length.model_dump(mode="json")
        return record


class LauncherSpec(_Strict):
    """Game-level energy-declared kinetic launcher part definition (CB-04b).

    The sole energy parameter is `declared_launch_energy` [J] with badge `declared` (`사용자 선언`)
    or `default` (`기본값`). No propellant, explosive, combustion, chamber pressure, or guidance
    fields exist in this schema (`combat-safety-line.md` §1, §5).
    """

    id: _Id = "kinetic-launcher-standard"
    name: Annotated[str, Field(min_length=1, max_length=120)] = "Kinetic Energy Launcher"
    category: Literal[PartCategory.LAUNCHER] = PartCategory.LAUNCHER
    export_policy: Literal[ExportPolicy.GAME_ONLY] = ExportPolicy.GAME_ONLY
    declared_launch_energy: Quantity
    fire_interval: Quantity
    ammo_capacity: Quantity
    launcher_mass: Quantity
    barrel_length: Quantity
    barrel_radius: Quantity
    muzzle_offset: tuple[_Finite, _Finite, _Finite] | None = None
    launch_axis: tuple[_Finite, _Finite, _Finite] = (0.0, 0.0, 1.0)
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL

    @field_validator("launch_axis")
    @classmethod
    def _validate_launch_axis(cls, v: tuple[float, float, float]) -> tuple[float, float, float]:
        return _normalize_unit_vec(v, label="launch_axis")

    @model_validator(mode="after")
    def _validate_launcher(self) -> LauncherSpec:
        _check_safe_part_identity(self.id, self.name)
        _check_quantity_unit_and_bounds(
            self.declared_launch_energy,
            field_name="declared_launch_energy",
            expected_unit=Unit.J,
            strictly_positive=True,
            allowed_badges=LAUNCHER_ENERGY_ALLOWED_BADGES,
        )
        _check_quantity_unit_and_bounds(
            self.fire_interval,
            field_name="fire_interval",
            expected_unit=Unit.S,
            strictly_positive=True,
        )
        _check_quantity_unit_and_bounds(
            self.ammo_capacity,
            field_name="ammo_capacity",
            expected_unit=Unit.ONE,
            strictly_positive=True,
        )
        if not float(self.ammo_capacity.value).is_integer() or int(self.ammo_capacity.value) < 1:
            raise ValueError(f"ammo_capacity must be a positive integer >= 1, got {self.ammo_capacity.value}")
        _check_quantity_unit_and_bounds(
            self.launcher_mass,
            field_name="launcher_mass",
            expected_unit=Unit.KG,
            strictly_positive=True,
        )
        _check_quantity_unit_and_bounds(
            self.barrel_length,
            field_name="barrel_length",
            expected_unit=Unit.M,
            strictly_positive=True,
        )
        _check_quantity_unit_and_bounds(
            self.barrel_radius,
            field_name="barrel_radius",
            expected_unit=Unit.M,
            strictly_positive=True,
        )
        return self

    @property
    def ammo_count(self) -> int:
        """Integer projectile count per magazine."""
        return int(self.ammo_capacity.value)

    @property
    def resolved_muzzle_offset(self) -> tuple[float, float, float]:
        """Muzzle point in launcher local frame [m]; defaults to the `+launch_axis` tip."""
        if self.muzzle_offset is not None:
            return self.muzzle_offset
        half_len = 0.5 * self.barrel_length.value
        ax = self.launch_axis
        return (ax[0] * half_len, ax[1] * half_len, ax[2] * half_len)

    def spec_badges(self) -> dict[str, Badge]:
        """Map every numeric specification field name to its V5 `Badge`."""
        return {
            "declared_launch_energy": self.declared_launch_energy.badge,
            "fire_interval": self.fire_interval.badge,
            "ammo_capacity": self.ammo_capacity.badge,
            "launcher_mass": self.launcher_mass.badge,
            "barrel_length": self.barrel_length.badge,
            "barrel_radius": self.barrel_radius.badge,
        }

    def assumptions(self) -> tuple[Assumption, ...]:
        """Return V5 assumption-table rows describing the launcher's declared launch energy."""
        confidence = Confidence.MED if self.declared_launch_energy.badge is Badge.DECLARED else Confidence.LOW
        return (
            Assumption(
                key="declared_launch_energy",
                label=LAUNCHER_ASSUMPTION_LABEL,
                value=self.declared_launch_energy,
                confidence=confidence,
            ),
        )

    def to_policy_part_def(self) -> PolicyPartDef:
        """Materialize as a `PolicyPartDef` (`export_policy='game_only'`, `category='launcher'`)."""
        shape_src = Source(ref="CB-04b abstract cylindrical launcher housing (game-level physics only)")
        snap_src = Source(ref="CB-04b launcher mount & muzzle snap convention (+z along launch axis)")
        params = (
            _fixed_param("mass", self.launcher_mass, min_value=0.1, max_value=500.0),
            _fixed_param("barrel_length", self.barrel_length, min_value=0.05, max_value=4.0),
            _fixed_param("barrel_radius", self.barrel_radius, min_value=0.01, max_value=0.5),
        )
        specs = (
            SpecDef(
                name="declared_launch_energy",
                value=self.declared_launch_energy.value,
                unit=self.declared_launch_energy.unit,
                badge=self.declared_launch_energy.badge,
                source=self.declared_launch_energy.source,
            ),
            SpecDef(
                name="fire_interval",
                value=self.fire_interval.value,
                unit=self.fire_interval.unit,
                badge=self.fire_interval.badge,
                source=self.fire_interval.source,
            ),
            SpecDef(
                name="ammo_capacity",
                value=self.ammo_capacity.value,
                unit=self.ammo_capacity.unit,
                badge=self.ammo_capacity.badge,
                source=self.ammo_capacity.source,
            ),
        )
        snaps = (
            SnapPoint(
                id="mount",
                kind="launcher_mount",
                accepts=("frame", "plate", "turret_base"),
                position=Position(
                    x=AxisExpr(offset=0.0),
                    y=AxisExpr(offset=0.0),
                    z=AxisExpr(offset=0.0, terms=(ParamTerm(param="barrel_length", factor=-0.5),)),
                ),
                orientation=_identity_quat(),
                badge=Badge.DEFAULT,
                source=snap_src,
            ),
            SnapPoint(
                id="muzzle",
                kind="launch_exit",
                accepts=(),
                position=Position(
                    x=AxisExpr(offset=0.0),
                    y=AxisExpr(offset=0.0),
                    z=AxisExpr(offset=0.0, terms=(ParamTerm(param="barrel_length", factor=0.5),)),
                ),
                orientation=_identity_quat(),
                badge=Badge.DEFAULT,
                source=snap_src,
            ),
        )
        shape = Shape(
            badge=Badge.DEFAULT,
            source=shape_src,
            components=(
                ShapeComponent(
                    id="housing",
                    primitive=Cylinder(
                        kind="cylinder",
                        radius=AxisExpr(offset=0.0, terms=(ParamTerm(param="barrel_radius", factor=1.0),)),
                        length=AxisExpr(offset=0.0, terms=(ParamTerm(param="barrel_length", factor=1.0),)),
                    ),
                    operation="add",
                    position=_origin_pos(),
                    orientation=_identity_quat(),
                ),
            ),
        )
        return PolicyPartDef(
            id=self.id,
            name=self.name,
            category=PartCategory.LAUNCHER,
            export_policy=ExportPolicy.GAME_ONLY,
            parameters=params,
            specs=specs,
            snap_points=snaps,
            shape=shape,
            mass_parameter="mass",
        )

    def to_manifest_record(self) -> dict[str, Any]:
        """Serialize a catalog/policy-check record verified by `kinetra_engine.pvp.policy_check`."""
        return {
            "id": self.id,
            "name": self.name,
            "category": self.category.value,
            "role": "launcher",
            "export_policy": self.export_policy.value,
            "safety_label": self.safety_label,
            "specs": {
                "declared_launch_energy": self.declared_launch_energy.model_dump(mode="json"),
                "fire_interval": self.fire_interval.model_dump(mode="json"),
                "ammo_capacity": self.ammo_capacity.model_dump(mode="json"),
                "launcher_mass": self.launcher_mass.model_dump(mode="json"),
                "barrel_length": self.barrel_length.model_dump(mode="json"),
                "barrel_radius": self.barrel_radius.model_dump(mode="json"),
            },
        }


# ---------------------------------------------------------------------------
# Factory helpers for default V5-badged combat parts
# ---------------------------------------------------------------------------


def default_projectile_spec(
    *,
    part_id: str = "kinetic-projectile-sphere",
    name: str = "Kinetic Sphere Projectile",
    shape_kind: ProjectileShapeKind = ProjectileShapeKind.SPHERE,
    mass_kg: float = DEFAULT_PROJECTILE_MASS_KG,
    diameter_m: float = DEFAULT_PROJECTILE_DIAMETER_M,
    length_m: float | None = None,
    drag_coefficient: float | None = None,
    badge: Badge = Badge.DEFAULT,
    declared_by: str | None = None,
) -> ProjectileSpec:
    """Create a V5-badged abstract kinetic projectile part (`export_policy='game_only'`)."""
    src_ref = (
        "CB-04b user-declared abstract projectile specification (game-level physics only)"
        if badge is Badge.DECLARED
        else "CB-04b default abstract projectile specification aligned with CB-02 grid (game-level physics only)"
    )
    src = Source(ref=src_ref, declared_by=declared_by if badge is Badge.DECLARED else None)

    if drag_coefficient is None:
        cd_q = SPHERE_CD if shape_kind is ProjectileShapeKind.SPHERE else CYLINDER_END_CD
    else:
        cd_q = Quantity(value=float(drag_coefficient), unit=Unit.ONE, badge=badge, source=src)

    length_q: Quantity | None = None
    if shape_kind is ProjectileShapeKind.CYLINDER:
        resolved_len = float(diameter_m * 2.0 if length_m is None else length_m)
        length_q = Quantity(value=resolved_len, unit=Unit.M, badge=badge, source=src)

    return ProjectileSpec(
        id=part_id,
        name=name,
        shape_kind=shape_kind,
        mass=Quantity(value=float(mass_kg), unit=Unit.KG, badge=badge, source=src),
        diameter=Quantity(value=float(diameter_m), unit=Unit.M, badge=badge, source=src),
        length=length_q,
        drag_coefficient=cd_q,
    )


def default_launcher_spec(
    *,
    part_id: str = "kinetic-launcher-standard",
    name: str = "Kinetic Energy Launcher",
    declared_launch_energy_j: float = DEFAULT_LAUNCHER_ENERGY_J,
    energy_badge: Badge = Badge.DEFAULT,
    declared_by: str | None = None,
    fire_interval_s: float = DEFAULT_FIRE_INTERVAL_S,
    ammo_capacity: int = DEFAULT_AMMO_CAPACITY,
    launcher_mass_kg: float = DEFAULT_LAUNCHER_MASS_KG,
    barrel_length_m: float = DEFAULT_BARREL_LENGTH_M,
    barrel_radius_m: float = DEFAULT_BARREL_RADIUS_M,
    launch_axis: tuple[float, float, float] = (1.0, 0.0, 0.0),
    muzzle_offset: tuple[float, float, float] | None = None,
) -> LauncherSpec:
    """Create a V5-badged abstract kinetic launcher part (`export_policy='game_only'`)."""
    energy_src = Source(
        ref=(
            "CB-04b user-declared launch energy (game-level simplified kinetic model)"
            if energy_badge is Badge.DECLARED
            else "CB-04b default declared launch energy (game-level simplified kinetic model)"
        ),
        declared_by=declared_by if energy_badge is Badge.DECLARED else None,
    )
    default_src = _default_source("CB-04b default abstract kinetic launcher geometry and firing cadence")
    return LauncherSpec(
        id=part_id,
        name=name,
        declared_launch_energy=Quantity(
            value=float(declared_launch_energy_j),
            unit=Unit.J,
            badge=energy_badge,
            source=energy_src,
        ),
        fire_interval=Quantity(value=float(fire_interval_s), unit=Unit.S, badge=Badge.DEFAULT, source=default_src),
        ammo_capacity=Quantity(value=float(ammo_capacity), unit=Unit.ONE, badge=Badge.DEFAULT, source=default_src),
        launcher_mass=Quantity(value=float(launcher_mass_kg), unit=Unit.KG, badge=Badge.DEFAULT, source=default_src),
        barrel_length=Quantity(value=float(barrel_length_m), unit=Unit.M, badge=Badge.DEFAULT, source=default_src),
        barrel_radius=Quantity(value=float(barrel_radius_m), unit=Unit.M, badge=Badge.DEFAULT, source=default_src),
        launch_axis=launch_axis,
        muzzle_offset=muzzle_offset,
    )


# ---------------------------------------------------------------------------
# Analytic energy-to-velocity conversion & CB-02 tunneling guard
# ---------------------------------------------------------------------------


class LaunchKinematics(_Strict):
    """Analytic launch kinematics and recoil impulse derived from declared energy and masses."""

    declared_launch_energy_j: _Positive
    projectile_mass_kg: _Positive
    carrier_mass_kg: _Positive | None
    effective_reduced_mass_kg: _Positive
    nominal_projectile_speed_m_s: _Positive
    projectile_delta_v_m_s: _Positive
    launcher_recoil_delta_v_m_s: _NonNegative
    recoil_impulse_n_s: _Positive
    total_added_kinetic_energy_j: _Positive
    speed_cap_m_s: _Positive
    energy_mode: EnergyAllocationMode
    energy_badge: Badge
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL


def compute_launch_kinematics(
    launcher: LauncherSpec,
    projectile: ProjectileSpec,
    *,
    carrier_mass_kg: float | None = None,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
    energy_mode: EnergyAllocationMode = EnergyAllocationMode.TWO_BODY_EXACT,
) -> LaunchKinematics:
    """Compute launch velocity and recoil impulse from `declared_launch_energy` and validate against CB-02.

    Raises `TunnelingSpeedExceededError` if either the nominal fixed-mount launch speed
    `sqrt(2 E / m_p)` or the resulting projectile delta-v exceeds `speed_limit.effective_speed_cap_m_s(r)`.
    """
    energy_j = launcher.declared_launch_energy.value
    m_p = projectile.mass.value
    nominal_speed = math.sqrt(2.0 * energy_j / m_p)
    cap_m_s = speed_limit.effective_speed_cap_m_s(projectile.radius_m)

    if nominal_speed > cap_m_s:
        raise TunnelingSpeedExceededError(
            launch_speed_m_s=nominal_speed,
            max_speed_m_s=cap_m_s,
            declared_energy_j=energy_j,
            projectile_mass_kg=m_p,
            detail=f"nominal sqrt(2E/m) exceeds {speed_limit.contact_regime.value} limit",
        )

    if carrier_mass_kg is not None:
        if not math.isfinite(carrier_mass_kg) or carrier_mass_kg <= 0.0:
            raise LauncherError(f"carrier_mass_kg must be positive and finite, got {carrier_mass_kg}")
        m_l = float(carrier_mass_kg)
        if energy_mode is EnergyAllocationMode.TWO_BODY_EXACT:
            mu = (m_p * m_l) / (m_p + m_l)
            impulse = math.sqrt(2.0 * mu * energy_j)
            dv_p = impulse / m_p
            dv_l = impulse / m_l
            added_ke = 0.5 * m_p * dv_p * dv_p + 0.5 * m_l * dv_l * dv_l
        else:
            mu = m_p
            dv_p = nominal_speed
            impulse = m_p * dv_p
            dv_l = impulse / m_l
            added_ke = 0.5 * m_p * dv_p * dv_p + 0.5 * m_l * dv_l * dv_l
    else:
        m_l = None
        mu = m_p
        dv_p = nominal_speed
        impulse = m_p * dv_p
        dv_l = 0.0
        added_ke = energy_j

    if dv_p > cap_m_s:
        raise TunnelingSpeedExceededError(
            launch_speed_m_s=dv_p,
            max_speed_m_s=cap_m_s,
            declared_energy_j=energy_j,
            projectile_mass_kg=m_p,
            detail="projectile delta-v exceeds CB-02 ceiling",
        )

    return LaunchKinematics(
        declared_launch_energy_j=energy_j,
        projectile_mass_kg=m_p,
        carrier_mass_kg=m_l,
        effective_reduced_mass_kg=mu,
        nominal_projectile_speed_m_s=nominal_speed,
        projectile_delta_v_m_s=dv_p,
        launcher_recoil_delta_v_m_s=dv_l,
        recoil_impulse_n_s=impulse,
        total_added_kinetic_energy_j=added_ke,
        speed_cap_m_s=cap_m_s,
        energy_mode=energy_mode,
        energy_badge=launcher.declared_launch_energy.badge,
    )


def validate_launcher_projectile_pair(
    launcher: LauncherSpec,
    projectile: ProjectileSpec,
    *,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
) -> LaunchKinematics:
    """Validate that a launcher+projectile pair satisfies safety-line policies and CB-02 speed limits."""
    if launcher.export_policy is not ExportPolicy.GAME_ONLY:
        raise LauncherSafetyError(f"launcher {launcher.id!r} must have export_policy='game_only'")
    if projectile.export_policy is not ExportPolicy.GAME_ONLY:
        raise LauncherSafetyError(f"projectile {projectile.id!r} must have export_policy='game_only'")
    return compute_launch_kinematics(launcher, projectile, speed_limit=speed_limit)


# ---------------------------------------------------------------------------
# Runtime magazine / cooldown state & launch event records
# ---------------------------------------------------------------------------


@dataclass
class LauncherRuntimeState:
    """Mutable per-launcher ammo and cooldown state during a simulation run."""

    launcher: LauncherSpec
    ammo_remaining: int
    shots_fired: int = 0
    last_fire_time_s: float | None = None

    @classmethod
    def create(cls, launcher: LauncherSpec) -> LauncherRuntimeState:
        return cls(launcher=launcher, ammo_remaining=launcher.ammo_count)

    @property
    def next_ready_time_s(self) -> float:
        if self.last_fire_time_s is None:
            return 0.0
        return self.last_fire_time_s + self.launcher.fire_interval.value

    def can_fire(self, sim_time_s: float) -> bool:
        if not math.isfinite(sim_time_s) or sim_time_s < 0.0:
            return False
        if self.ammo_remaining <= 0:
            return False
        if self.last_fire_time_s is None:
            return True
        return sim_time_s + 1e-12 >= self.next_ready_time_s

    def consume_shot(self, sim_time_s: float) -> int:
        """Validate ammo & fire-interval cooldown, decrement ammo, and return 1-based shot index."""
        if not math.isfinite(sim_time_s) or sim_time_s < 0.0:
            raise LauncherStateError(f"sim_time_s must be finite and >= 0, got {sim_time_s}")
        if self.ammo_remaining <= 0:
            raise LauncherStateError(f"launcher {self.launcher.id!r} has no projectiles remaining (0/{self.launcher.ammo_count})")
        if self.last_fire_time_s is not None and sim_time_s + 1e-12 < self.next_ready_time_s:
            raise LauncherStateError(
                f"launcher {self.launcher.id!r} is cooling down until t={self.next_ready_time_s:.6g} s "
                f"(requested at t={sim_time_s:.6g} s, interval={self.launcher.fire_interval.value:.6g} s)"
            )
        self.ammo_remaining -= 1
        self.shots_fired += 1
        self.last_fire_time_s = float(sim_time_s)
        return self.shots_fired


class LaunchEvent(_Strict):
    """Immutable record of one MuJoCo launch impulse with momentum and energy audit fields."""

    shot_index: Annotated[int, Field(strict=True, ge=1)]
    sim_time_s: _NonNegative
    launcher_id: str
    projectile_id: str
    launcher_body: str
    projectile_body: str
    muzzle_world_m: tuple[_Finite, _Finite, _Finite]
    launch_axis_world: tuple[_Finite, _Finite, _Finite]
    declared_launch_energy_j: _Positive
    energy_badge: Badge
    energy_mode: EnergyAllocationMode
    effective_reduced_mass_kg: _Positive
    recoil_impulse_n_s: _Positive
    projectile_vel_before_m_s: tuple[_Finite, _Finite, _Finite]
    projectile_vel_after_m_s: tuple[_Finite, _Finite, _Finite]
    projectile_speed_after_m_s: _NonNegative
    launcher_vel_before_m_s: tuple[_Finite, _Finite, _Finite]
    launcher_vel_after_m_s: tuple[_Finite, _Finite, _Finite]
    launcher_angvel_after_rad_s: tuple[_Finite, _Finite, _Finite]
    total_momentum_before_kg_m_s: tuple[_Finite, _Finite, _Finite]
    total_momentum_after_kg_m_s: tuple[_Finite, _Finite, _Finite]
    momentum_residual_kg_m_s: _NonNegative
    kinetic_energy_before_j: _NonNegative
    kinetic_energy_after_j: _NonNegative
    kinetic_energy_added_j: _Finite
    speed_cap_m_s: _Positive
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    model_labels: tuple[str, ...] = (LAUNCHER_ASSUMPTION_LABEL,)


# ---------------------------------------------------------------------------
# MuJoCo launch impulse helper & MJCF scene builder
# ---------------------------------------------------------------------------


def _body_com_linear_velocity(model: mujoco.MjModel, data: mujoco.MjData, body_id: int) -> np.ndarray:
    """World linear velocity [m/s] of `body_id`'s center of mass."""
    if body_id == 0:
        return np.zeros(3, dtype=np.float64)
    vel6 = np.zeros(6, dtype=np.float64)
    mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, body_id, vel6, 0)
    return vel6[3:6].copy()


def _body_world_angular_velocity(model: mujoco.MjModel, data: mujoco.MjData, body_id: int) -> np.ndarray:
    """World angular velocity [rad/s] of `body_id`."""
    if body_id == 0:
        return np.zeros(3, dtype=np.float64)
    vel6 = np.zeros(6, dtype=np.float64)
    mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, body_id, vel6, 0)
    return vel6[0:3].copy()


def _system_kinetic_energy(model: mujoco.MjModel, data: mujoco.MjData) -> float:
    """Exact generalized kinetic energy `0.5 * qvel^T M(q) qvel` [J]."""
    v = np.asarray(data.qvel, dtype=np.float64)
    mv = np.zeros(model.nv, dtype=np.float64)
    mujoco.mj_mulM(model, data, mv, v)
    return float(0.5 * (v @ mv))


def _pair_linear_momentum(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    launcher_body_id: int,
    projectile_body_id: int,
) -> np.ndarray:
    """Combined linear momentum `m_L v_L + m_p v_p` [kg*m/s] of the launcher and projectile bodies."""
    p = model.body_mass[projectile_body_id] * _body_com_linear_velocity(model, data, projectile_body_id)
    if launcher_body_id != 0 and model.body_dofnum[launcher_body_id] > 0:
        p = p + model.body_mass[launcher_body_id] * _body_com_linear_velocity(model, data, launcher_body_id)
    return p


def _tuple3(arr: np.ndarray) -> tuple[float, float, float]:
    return (float(arr[0]), float(arr[1]), float(arr[2]))


def apply_launch_impulse(
    model: mujoco.MjModel,
    data: mujoco.MjData,
    launcher: LauncherSpec,
    projectile: ProjectileSpec,
    *,
    launcher_body: str,
    projectile_body: str,
    state: LauncherRuntimeState | None = None,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
    energy_mode: EnergyAllocationMode = EnergyAllocationMode.TWO_BODY_EXACT,
    launch_axis_local: Sequence[float] | None = None,
    application_point_world: Sequence[float] | None = None,
) -> LaunchEvent:
    """Apply an instantaneous momentum-conserving launch and recoil impulse in MuJoCo.

    Computes the generalized impulse via `mj_applyFT` and `mj_solveM` at a single shared world
    point (the launcher muzzle by default), imparting `+J * u` on `projectile_body` and
    `-J * u` on `launcher_body`. This guarantees exact conservation of linear and angular
    momentum for any free or articulated launcher body (matching `compiler/separation.py`).

    Before mutating `data.qvel` or `state`, verifies:
    1. `launcher` and `projectile` pass CB-02 nominal speed checks (`validate_launcher_projectile_pair`).
    2. `state` (if supplied) has remaining ammo and has cleared `fire_interval`.
    3. Both the launch delta-v and post-launch world speed of the projectile stay within
       `speed_limit.effective_speed_cap_m_s(projectile.radius_m)`.
    """
    validate_launcher_projectile_pair(launcher, projectile, speed_limit=speed_limit)

    l_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, launcher_body)
    if l_id < 0:
        raise LauncherError(f"launcher body {launcher_body!r} not found in MuJoCo model")
    p_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, projectile_body)
    if p_id < 0:
        raise LauncherError(f"projectile body {projectile_body!r} not found in MuJoCo model")
    if l_id == p_id:
        raise LauncherError("launcher_body and projectile_body must be distinct MuJoCo bodies")
    if model.body_dofnum[p_id] == 0:
        raise LauncherError(f"projectile body {projectile_body!r} has 0 DOFs (must have a free joint)")

    if state is not None and not state.can_fire(float(data.time)):
        # Trigger exact descriptive LauncherStateError without mutating state
        state.consume_shot(float(data.time))

    # Refresh kinematics and factored mass matrix for exact impulse response dv = M^-1 J^T f
    mujoco.mj_kinematics(model, data)
    mujoco.mj_comPos(model, data)
    mujoco.mj_crb(model, data)
    mujoco.mj_factorM(model, data)

    r_launcher = data.xmat[l_id].reshape(3, 3)
    axis_local = (
        _normalize_unit_vec(launch_axis_local, label="launch_axis_local")
        if launch_axis_local is not None
        else launcher.launch_axis
    )
    u_world = r_launcher @ np.asarray(axis_local, dtype=np.float64)
    u_norm = float(np.linalg.norm(u_world))
    if u_norm <= _AXIS_NORM_TOL:
        raise LauncherError("launcher orientation produced degenerate launch axis")
    u_world = u_world / u_norm

    if application_point_world is not None:
        point_world = np.asarray(application_point_world, dtype=np.float64).reshape(3)
    else:
        muzzle_local = np.asarray(launcher.resolved_muzzle_offset, dtype=np.float64)
        point_world = data.xpos[l_id] + r_launcher @ muzzle_local

    # Unit equal-and-opposite impulse response: +u on projectile, -u on launcher at shared point_world
    q_unit = np.zeros(model.nv, dtype=np.float64)
    zero_torque = np.zeros(3, dtype=np.float64)
    mujoco.mj_applyFT(model, data, u_world, zero_torque, point_world, p_id, q_unit)
    if l_id != 0:
        mujoco.mj_applyFT(model, data, -u_world, zero_torque, point_world, l_id, q_unit)

    dv_unit = np.zeros(model.nv, dtype=np.float64)
    mujoco.mj_solveM(model, data, dv_unit.reshape(1, -1), q_unit.reshape(1, -1))

    # Effective inverse mass along launch coordinate: q_unit^T M^-1 q_unit = 1 / mu_eff
    inv_mu_eff = float(q_unit @ dv_unit)
    if not math.isfinite(inv_mu_eff) or inv_mu_eff <= _MIN_EFFECTIVE_INV_MASS:
        raise LauncherError(f"degenerate effective inverse mass ({inv_mu_eff}) for launch impulse")
    mu_eff = 1.0 / inv_mu_eff

    energy_j = launcher.declared_launch_energy.value
    m_p_model = float(model.body_mass[p_id])
    if energy_mode is EnergyAllocationMode.TWO_BODY_EXACT:
        impulse_mag = math.sqrt(2.0 * mu_eff * energy_j)
    else:
        impulse_mag = math.sqrt(2.0 * m_p_model * energy_j)

    dv_total = impulse_mag * dv_unit

    # Snapshot pre-launch velocities, momentum, and kinetic energy
    p_vel_before = _body_com_linear_velocity(model, data, p_id)
    l_vel_before = _body_com_linear_velocity(model, data, l_id)
    mom_before = _pair_linear_momentum(model, data, l_id, p_id)
    ke_before = _system_kinetic_energy(model, data)

    # Preview post-launch velocity to enforce CB-02 speed ceiling atomically
    qvel_backup = data.qvel.copy()
    data.qvel[:] = qvel_backup + dv_total
    mujoco.mj_comVel(model, data)
    p_vel_after = _body_com_linear_velocity(model, data, p_id)
    p_speed_after = float(np.linalg.norm(p_vel_after))
    p_delta_v = float(np.linalg.norm(p_vel_after - p_vel_before))
    cap_m_s = speed_limit.effective_speed_cap_m_s(projectile.radius_m)

    if p_delta_v > cap_m_s + 1e-9 or p_speed_after > cap_m_s + 1e-9:
        data.qvel[:] = qvel_backup
        mujoco.mj_comVel(model, data)
        raise TunnelingSpeedExceededError(
            launch_speed_m_s=max(p_delta_v, p_speed_after),
            max_speed_m_s=cap_m_s,
            declared_energy_j=energy_j,
            projectile_mass_kg=m_p_model,
            detail="post-launch world projectile speed exceeds CB-02 tunneling ceiling",
        )

    l_vel_after = _body_com_linear_velocity(model, data, l_id)
    l_angvel_after = _body_world_angular_velocity(model, data, l_id)
    mom_after = _pair_linear_momentum(model, data, l_id, p_id)
    ke_after = _system_kinetic_energy(model, data)

    # Commit shot state after all physics checks pass
    shot_index = state.consume_shot(float(data.time)) if state is not None else 1

    # Momentum residual is meaningful for free (ungrounded) launcher+projectile pairs
    momentum_residual = float(np.linalg.norm(mom_after - mom_before))

    return LaunchEvent(
        shot_index=shot_index,
        sim_time_s=float(data.time),
        launcher_id=launcher.id,
        projectile_id=projectile.id,
        launcher_body=launcher_body,
        projectile_body=projectile_body,
        muzzle_world_m=_tuple3(point_world),
        launch_axis_world=_tuple3(u_world),
        declared_launch_energy_j=energy_j,
        energy_badge=launcher.declared_launch_energy.badge,
        energy_mode=energy_mode,
        effective_reduced_mass_kg=mu_eff,
        recoil_impulse_n_s=impulse_mag,
        projectile_vel_before_m_s=_tuple3(p_vel_before),
        projectile_vel_after_m_s=_tuple3(p_vel_after),
        projectile_speed_after_m_s=p_speed_after,
        launcher_vel_before_m_s=_tuple3(l_vel_before),
        launcher_vel_after_m_s=_tuple3(l_vel_after),
        launcher_angvel_after_rad_s=_tuple3(l_angvel_after),
        total_momentum_before_kg_m_s=_tuple3(mom_before),
        total_momentum_after_kg_m_s=_tuple3(mom_after),
        momentum_residual_kg_m_s=momentum_residual,
        kinetic_energy_before_j=ke_before,
        kinetic_energy_after_j=ke_after,
        kinetic_energy_added_j=ke_after - ke_before,
        speed_cap_m_s=cap_m_s,
    )


def build_launcher_projectile_mjcf(
    launcher: LauncherSpec,
    projectile: ProjectileSpec,
    *,
    planet_id: str | None = None,
    free_launcher: bool = True,
    carrier_extra_mass_kg: float = 0.0,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
    launcher_pos: tuple[float, float, float] = (0.0, 0.0, 1.0),
    muzzle_clearance_m: float = 0.02,
    include_ground: bool = False,
) -> str:
    """Build a MuJoCo MJCF model containing the abstract launcher and projectile rigid bodies.

    - Gravity is read exclusively from `kinetra_core.load_body(planet_id)` when `planet_id` is
      given, or set to `0 0 0` for zero-gravity inertial verification (never hardcoded).
    - Contact defaults use `speed_limit.contact_regime.solref` and `internal_timestep_s` from CB-02.
    - The projectile is positioned just ahead of the launcher's muzzle along `launcher.launch_axis`
      so initial contact does not interfere with the launch impulse.
    """
    validate_launcher_projectile_pair(launcher, projectile, speed_limit=speed_limit)
    if carrier_extra_mass_kg < 0.0 or not math.isfinite(carrier_extra_mass_kg):
        raise LauncherError(f"carrier_extra_mass_kg must be finite and >= 0, got {carrier_extra_mass_kg}")
    if muzzle_clearance_m <= 0.0 or not math.isfinite(muzzle_clearance_m):
        raise LauncherError(f"muzzle_clearance_m must be positive and finite, got {muzzle_clearance_m}")

    if planet_id is not None:
        body = load_body(planet_id)
        gravity_str = f"0 0 {-body.gravity.value:.12g}"
    else:
        gravity_str = "0 0 0"

    total_launcher_mass = launcher.launcher_mass.value + carrier_extra_mass_kg
    ax = np.asarray(launcher.launch_axis, dtype=np.float64)
    l_pos = np.asarray(launcher_pos, dtype=np.float64)
    muzzle_local = np.asarray(launcher.resolved_muzzle_offset, dtype=np.float64)

    # Place projectile center just outside the muzzle along launch_axis
    proj_half_extent = (
        projectile.radius_m
        if projectile.shape_kind is ProjectileShapeKind.SPHERE
        else 0.5 * projectile.length.value  # type: ignore[union-attr]
    )
    p_pos = l_pos + muzzle_local + ax * (proj_half_extent + muzzle_clearance_m)

    # Align launcher housing cylinder axis (+z) with launch_axis via quaternion if needed
    cyl_half_len = 0.5 * launcher.barrel_length.value
    cyl_r = launcher.barrel_radius.value
    cyl_quat = _z_to_axis_quat_wxyz(ax)

    if projectile.shape_kind is ProjectileShapeKind.SPHERE:
        proj_geom = (
            f'<geom name="projectile_geom" type="sphere" size="{projectile.radius_m:.12g}" '
            f'mass="{projectile.mass.value:.12g}" contype="1" conaffinity="1"/>'
        )
    else:
        assert projectile.length is not None
        proj_geom = (
            f'<geom name="projectile_geom" type="cylinder" '
            f'size="{projectile.radius_m:.12g} {0.5 * projectile.length.value:.12g}" '
            f'quat="{cyl_quat[0]:.12g} {cyl_quat[1]:.12g} {cyl_quat[2]:.12g} {cyl_quat[3]:.12g}" '
            f'mass="{projectile.mass.value:.12g}" contype="1" conaffinity="1"/>'
        )

    launcher_joint = '<freejoint name="launcher_free"/>' if free_launcher else ""
    ground_geom = (
        '<geom name="ground" type="plane" pos="0 0 0" size="500 500 0.1" contype="1" conaffinity="1"/>'
        if include_ground
        else ""
    )

    dt_s = speed_limit.internal_timestep_s
    solref = speed_limit.contact_regime.solref

    return f"""<mujoco model="cb04b_launcher_projectile">
  <option timestep="{dt_s:.12g}" gravity="{gravity_str}" integrator="Euler" cone="elliptic"/>
  <default>
    <geom condim="{KINETRA_DEFAULT_CONDIM}" solref="{solref}" solimp="{KINETRA_DEFAULT_SOLIMP}"/>
  </default>
  <worldbody>
    {ground_geom}
    <body name="launcher_body" pos="{l_pos[0]:.12g} {l_pos[1]:.12g} {l_pos[2]:.12g}">
      {launcher_joint}
      <geom name="launcher_geom" type="cylinder" size="{cyl_r:.12g} {cyl_half_len:.12g}" quat="{cyl_quat[0]:.12g} {cyl_quat[1]:.12g} {cyl_quat[2]:.12g} {cyl_quat[3]:.12g}" mass="{total_launcher_mass:.12g}" contype="2" conaffinity="1"/>
    </body>
    <body name="projectile_body" pos="{p_pos[0]:.12g} {p_pos[1]:.12g} {p_pos[2]:.12g}">
      <freejoint name="projectile_free"/>
      {proj_geom}
    </body>
  </worldbody>
</mujoco>
"""


def _z_to_axis_quat_wxyz(axis: np.ndarray) -> tuple[float, float, float, float]:
    """Shortest-arc unit quaternion `(w, x, y, z)` mapping local `+z` to unit vector `axis`."""
    u = np.asarray(axis, dtype=np.float64)
    u = u / float(np.linalg.norm(u))
    z = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    dot = float(np.dot(z, u))
    if dot > 1.0 - 1e-12:
        return (1.0, 0.0, 0.0, 0.0)
    if dot < -1.0 + 1e-12:
        return (0.0, 1.0, 0.0, 0.0)
    cross = np.cross(z, u)
    w = 1.0 + dot
    q = np.array([w, cross[0], cross[1], cross[2]], dtype=np.float64)
    q = q / float(np.linalg.norm(q))
    return (float(q[0]), float(q[1]), float(q[2]), float(q[3]))


class RecoilVerificationResult(_Strict):
    """Result of a real MuJoCo launch + recoil momentum-conservation verification run."""

    event: LaunchEvent
    analytic: LaunchKinematics
    post_step_sim_time_s: _NonNegative
    post_step_projectile_vel_m_s: tuple[_Finite, _Finite, _Finite]
    post_step_launcher_vel_m_s: tuple[_Finite, _Finite, _Finite]
    post_step_total_momentum_kg_m_s: tuple[_Finite, _Finite, _Finite]
    post_step_momentum_residual_kg_m_s: _NonNegative
    projectile_displacement_m: _NonNegative
    launcher_recoil_displacement_m: _NonNegative
    safety_label: str = GAME_PHYSICS_SAFETY_LABEL
    model_labels: tuple[str, ...] = (LAUNCHER_ASSUMPTION_LABEL,)


def run_launcher_recoil_verification(
    launcher: LauncherSpec,
    projectile: ProjectileSpec,
    *,
    planet_id: str | None = None,
    free_launcher: bool = True,
    carrier_extra_mass_kg: float = 0.0,
    initial_velocity_m_s: tuple[float, float, float] = (0.0, 0.0, 0.0),
    post_launch_steps: int = 80,
    apply_air_drag: bool = False,
    speed_limit: TunnelingSpeedLimit = DEFAULT_TUNNELING_LIMIT,
    energy_mode: EnergyAllocationMode = EnergyAllocationMode.TWO_BODY_EXACT,
) -> RecoilVerificationResult:
    """Run a real MuJoCo launch and step forward to verify launch speed and recoil momentum."""
    total_carrier_mass = (launcher.launcher_mass.value + carrier_extra_mass_kg) if free_launcher else None
    analytic = compute_launch_kinematics(
        launcher,
        projectile,
        carrier_mass_kg=total_carrier_mass,
        speed_limit=speed_limit,
        energy_mode=energy_mode,
    )

    xml = build_launcher_projectile_mjcf(
        launcher,
        projectile,
        planet_id=planet_id,
        free_launcher=free_launcher,
        carrier_extra_mass_kg=carrier_extra_mass_kg,
        speed_limit=speed_limit,
        include_ground=False,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    l_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "launcher_body")
    p_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "projectile_body")

    # Apply shared initial velocity (e.g., moving platform) before firing
    v0 = np.asarray(initial_velocity_m_s, dtype=np.float64)
    p_dof = int(model.body_dofadr[p_id])
    data.qvel[p_dof : p_dof + 3] = v0
    if free_launcher and model.body_dofnum[l_id] >= 3:
        l_dof = int(model.body_dofadr[l_id])
        data.qvel[l_dof : l_dof + 3] = v0

    mujoco.mj_forward(model, data)
    p_pos_start = data.xpos[p_id].copy()
    l_pos_start = data.xpos[l_id].copy()

    # Apply launch impulse at the launcher COM when coaxial so pure translation matches hand calc
    # (or at the muzzle when muzzle_offset is explicitly specified).
    app_point = (
        None
        if launcher.muzzle_offset is not None
        else data.xipos[l_id].copy()
    )

    state = LauncherRuntimeState.create(launcher)
    event = apply_launch_impulse(
        model,
        data,
        launcher,
        projectile,
        launcher_body="launcher_body",
        projectile_body="projectile_body",
        state=state,
        speed_limit=speed_limit,
        energy_mode=energy_mode,
        application_point_world=app_point,
    )

    rho_air = 0.0
    if apply_air_drag and planet_id is not None:
        rho_air = float(load_body(planet_id).atmosphere_density.value)
    cd_a = projectile.drag_area_m2

    for _ in range(post_launch_steps):
        if rho_air > 0.0 and cd_a > 0.0:
            mujoco.mj_step1(model, data)
            v_p = _body_com_linear_velocity(model, data, p_id)
            speed = float(np.linalg.norm(v_p))
            data.xfrc_applied[p_id, :3] = -0.5 * rho_air * cd_a * speed * v_p
            data.xfrc_applied[p_id, 3:] = 0.0
            mujoco.mj_step2(model, data)
        else:
            mujoco.mj_step(model, data)

    mujoco.mj_forward(model, data)
    p_vel_end = _body_com_linear_velocity(model, data, p_id)
    l_vel_end = _body_com_linear_velocity(model, data, l_id)
    mom_end = _pair_linear_momentum(model, data, l_id, p_id)
    mom_before = np.asarray(event.total_momentum_before_kg_m_s, dtype=np.float64)

    labels = [LAUNCHER_ASSUMPTION_LABEL]
    if rho_air > 0.0 and cd_a > 0.0:
        labels.append(PROJECTILE_DRAG_MODEL_LABEL)

    return RecoilVerificationResult(
        event=event,
        analytic=analytic,
        post_step_sim_time_s=float(data.time),
        post_step_projectile_vel_m_s=_tuple3(p_vel_end),
        post_step_launcher_vel_m_s=_tuple3(l_vel_end),
        post_step_total_momentum_kg_m_s=_tuple3(mom_end),
        post_step_momentum_residual_kg_m_s=float(np.linalg.norm(mom_end - mom_before)),
        projectile_displacement_m=float(np.linalg.norm(data.xpos[p_id] - p_pos_start)),
        launcher_recoil_displacement_m=float(np.linalg.norm(data.xpos[l_id] - l_pos_start)),
        model_labels=tuple(labels),
    )


__all__ = [
    "CB02_DEFAULT_SOLREF_MAX_SPEED_M_S",
    "CB02_DEFAULT_SUBSTEPS_PER_TICK",
    "CB02_MAX_LAUNCH_SPEED_M_S",
    "CB02_MIN_TARGET_THICKNESS_M",
    "CB02_STIFF_40X_MAX_SPEED_M_S",
    "DEFAULT_AMMO_CAPACITY",
    "DEFAULT_BARREL_LENGTH_M",
    "DEFAULT_BARREL_RADIUS_M",
    "DEFAULT_FIRE_INTERVAL_S",
    "DEFAULT_LAUNCHER_ENERGY_J",
    "DEFAULT_LAUNCHER_MASS_KG",
    "DEFAULT_PROJECTILE_DIAMETER_M",
    "DEFAULT_PROJECTILE_MASS_KG",
    "DEFAULT_TUNNELING_LIMIT",
    "LAUNCHER_ASSUMPTION_LABEL",
    "LAUNCHER_ENERGY_ALLOWED_BADGES",
    "PROJECTILE_DRAG_MODEL_LABEL",
    "EnergyAllocationMode",
    "LaunchEvent",
    "LaunchKinematics",
    "LauncherError",
    "LauncherRuntimeState",
    "LauncherSafetyError",
    "LauncherSpec",
    "LauncherStateError",
    "ProjectileShapeKind",
    "ProjectileSpec",
    "RecoilVerificationResult",
    "TunnelingSpeedExceededError",
    "TunnelingSpeedLimit",
    "apply_launch_impulse",
    "build_launcher_projectile_mjcf",
    "compute_launch_kinematics",
    "default_launcher_spec",
    "default_projectile_spec",
    "run_launcher_recoil_verification",
    "validate_launcher_projectile_pair",
]
