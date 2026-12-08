"""Combat rules, resource limits, legal joint-break conditions, and fairness validation (CB-06a, #323).

Defines the strict, immutable `CombatRules` schema and pre-match / runtime validation helpers for
2-player kinetic/structural-break PvP arenas built on `kinetra_engine.pvp`:

- **Safety line** (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
  combat ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance
  or auto-aim. Every `CombatRules` instance carries `GAME_PHYSICS_SAFETY_LABEL` and forbids any
  explosive/chemical/guidance fields (`extra="forbid"`).
- **Resource budgets (`ResourceBudget`)**: Per-side caps on total mass [kg], stored & declared
  energy [J] (battery capacity + declared launcher kinetic energy), discrete kinetic ammo count,
  and simplified thermal/heat budget [J] (with linear dissipation [W] and overheat lockout threshold).
  A design exceeding any budget cannot legally start a match.
- **Spawn separation (`SpawnSeparationRule`)**: Minimum/maximum horizontal AABB clearance [m],
  symmetry tolerance, and planet/terrain parity checks so neither side starts overlapping or with
  a hidden terrain/spawn advantage.
- **Legal joint-break conditions (`JointBreakRule`)**: Minimum breakable joints per side (preventing
  invulnerable designs when break-loss victory is enabled), allowable threshold range [N], optional
  cross-player contact requirement (`require_opponent_contact` with lookback window), self-break /
  intentional-separator attribution rules, and per-match break-loss threshold.
- **Victory, timeout, and denominator semantics (`VictoryRule`, `TimeoutPolicy`)**:
  - One valid match ends in P1 win, P2 win, or draw (never a 4th outcome); simultaneous victory
    conditions in the same step resolve to `PvpWinner.DRAW`.
  - Timeout defaults to `TimeoutPolicy.DRAW` (configurable to `FEWER_BREAKS`, `HIGHER_INTACT_RATIO`,
    or `MORE_BREAKS_INFLICTED`).
  - Win-rate denominator (`WinRateDenominator.ALL_VALID_INCLUDING_DRAWS`) includes draws and
    excludes simulation errors (`UNDETERMINED`); if valid runs == 0, reports `"판정 불가"`.
- **Fairness validation (`validate_match_fairness`, `check_design_budget`)**: Deterministic,
  explainable audit of two compiled `Project` designs (and optional `SpawnTransform`s / `PvpMatchConfig`)
  against `CombatRules`, verifying resource budgets, mass/energy/breakable-joint parity bounds,
  planet/terrain parity, spawn clearance, and safety compliance, plus a canonical SHA-256 `rules_hash`
  for replay/series provenance.

All default thresholds are explicitly tagged `기본값` (`Badge.DEFAULT`) with documented rationale;
planet gravity and liquid constants are never hardcoded (loaded via `kinetra_core.load_body` when
needed).
"""

from __future__ import annotations

import hashlib
import json
import math
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    ActuatorKind,
    Badge,
    BlockedOperation,
    PartRole,
    Project,
    load_body,
    project_hash,
    require_complete,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_engine.compiler import (
    BodyTree,
    Drives,
    ThrustModel,
    compile_drives,
    compile_thrust,
    separator_joints,
)
from kinetra_engine.parts import PartCache

from .arena import _aabb_horizontal_clearance, _tree_aabb2d
from .models import (
    DEFAULT_SPAWN_CLEARANCE_M,
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
    wilson_ci,
)

COMBAT_RULES_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of `CombatRules` payloads."""

# --- Default constants (all explicitly marked badge: 기본값 / Badge.DEFAULT; no planet/liquid constants) ---

DEFAULT_MAX_MASS_KG = 250.0
"""Default per-side total wet+dry design mass cap [kg] for arena combat (badge: 기본값)."""

DEFAULT_MAX_ENERGY_J = 50_000.0
"""Default per-side total stored + declared kinetic energy budget [J] (badge: 기본값)."""

DEFAULT_MAX_AMMO = 20
"""Default per-side discrete kinetic projectile/shot count cap (badge: 기본값)."""

DEFAULT_MAX_HEAT_J = 25_000.0
"""Default per-side simplified thermal heat capacity budget [J] before overheat lockout (badge: 기본값)."""

DEFAULT_HEAT_DISSIPATION_W = 500.0
"""Default per-side simplified linear passive heat dissipation rate [W] (badge: 기본값)."""

DEFAULT_HEAT_RESUME_FRACTION = 0.70
"""Default fraction of `max_heat_j` to which heat must cool before an overheated side may fire again (badge: 기본값)."""

DEFAULT_MIN_SPAWN_SEPARATION_M = DEFAULT_SPAWN_CLEARANCE_M
"""Default minimum horizontal AABB clearance [m] between the two sides at tick 0 (badge: 기본값)."""

DEFAULT_MAX_SPAWN_SEPARATION_M = 50.0
"""Default maximum horizontal AABB clearance [m] between the two sides at tick 0 (badge: 기본값)."""

DEFAULT_SPAWN_SYMMETRY_TOLERANCE_M = 0.25
"""Default max allowed distance asymmetry [m] between P1 and P2 spawn offsets from arena origin (badge: 기본값)."""

DEFAULT_MIN_BREAKABLE_JOINTS = 1
"""Default minimum number of breakable joints each design must expose so victory by structural break is reachable (badge: 기본값)."""

DEFAULT_MIN_BREAK_THRESHOLD_N = 1.0
"""Default minimum legal joint `break_threshold` [N] to prevent trivial zero-load breaks (badge: 기본값)."""

DEFAULT_MAX_BREAK_THRESHOLD_N = 50_000.0
"""Default maximum legal joint `break_threshold` [N] to prevent effectively indestructible joints (badge: 기본값)."""

DEFAULT_CONTACT_LOOKBACK_TICKS = 25
"""Default lookback window [public ticks] (50 ms at 500 Hz) for crediting a break to opponent contact (badge: 기본값)."""

DEFAULT_MAX_MASS_RATIO = 2.0
"""Default fairness cap on `max(m1, m2) / min(m1, m2)` between two competing designs (badge: 기본값)."""

DEFAULT_MAX_ENERGY_RATIO = 2.0
"""Default fairness cap on energy ratio between two competing designs when both carry energy (badge: 기본값)."""

DEFAULT_MAX_BREAK_THRESHOLD_RATIO = 4.0
"""Default fairness cap on median/mean break-threshold ratio between the two sides (badge: 기본값)."""

DEFAULT_MATCH_DURATION_S = 30.0
"""Default combat match time limit [s] (badge: 기본값)."""

# --- Mandatory honesty & safety labels (V1 / V4 / studio-plan.md §15.3) ---

COMBAT_RULES_SIMPLIFIED_HEAT_LABEL = (
    "단순화 열 예산(기본값): 발열량 [J] 누적과 선형 방열 [W] 규칙이며 실제 열전달·연소 모델이 아닙니다"
)
"""V1 honesty label for the simplified game-level heat budget."""

COMBAT_RULES_DENOMINATOR_LABEL = (
    "승률 분모: 무승부를 포함한 유효한 모든 판 (시뮬 오류 판은 무효로 분리해 분모에서 제외; 유효 판 0이면 '판정 불가')"
)
"""CB-06a denominator disclosure attached to combat match outcomes and rules."""

COMBAT_RULES_UNDETERMINED_LABEL = "판정 불가"
"""Exact Korean verdict string when zero valid matches exist (CB-06a DoD)."""

# Forbidden safety-line keywords that must never appear in rule IDs, labels, or custom tags.
_FORBIDDEN_SAFETY_TOKENS = (
    "explosive",
    "detonat",
    "warhead",
    "fuze",
    "propellant_chem",
    "gunpowder",
    "tnt",
    "rdx",
    "c4",
    "homing",
    "seeker",
    "auto_aim",
    "autoaim",
    "fire_control",
    "target_lock",
    "폭약",
    "탄두",
    "신관",
    "기폭",
    "자동조준",
    "유도탄",
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=160)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_Fraction = Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=1.0)]
_RatioGteOne = Annotated[float, Field(allow_inf_nan=False, ge=1.0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class CombatRuleError(PvpError):
    """Raised when a combat ruleset, resource ledger, or pre-match fairness check fails."""


class ViolationSeverity(StrEnum):
    """Severity of a rule or fairness check finding."""

    ERROR = "error"
    WARNING = "warning"


class ViolationCode(StrEnum):
    """Machine-readable code for every combat rule & fairness violation."""

    PLANET_MISMATCH = "planet_mismatch"
    PLANET_NOT_ALLOWED = "planet_not_allowed"
    TERRAIN_MISMATCH = "terrain_mismatch"
    MASS_BUDGET_EXCEEDED = "mass_budget_exceeded"
    ENERGY_BUDGET_EXCEEDED = "energy_budget_exceeded"
    AMMO_BUDGET_EXCEEDED = "ammo_budget_exceeded"
    HEAT_BUDGET_EXCEEDED = "heat_budget_exceeded"
    ACTUATOR_LIMIT_EXCEEDED = "actuator_limit_exceeded"
    SPAWN_TOO_CLOSE = "spawn_too_close"
    SPAWN_TOO_FAR = "spawn_too_far"
    SPAWN_ASYMMETRIC = "spawn_asymmetric"
    INSUFFICIENT_BREAKABLE_JOINTS = "insufficient_breakable_joints"
    BREAK_THRESHOLD_BELOW_MIN = "break_threshold_below_min"
    BREAK_THRESHOLD_ABOVE_MAX = "break_threshold_above_max"
    UNFAIR_MASS_RATIO = "unfair_mass_ratio"
    UNFAIR_ENERGY_RATIO = "unfair_energy_ratio"
    UNFAIR_BREAK_THRESHOLD_RATIO = "unfair_break_threshold_ratio"
    UNFAIR_BREAKABLE_JOINT_COUNT = "unfair_breakable_joint_count"
    DURATION_EXCEEDS_RULE = "duration_exceeds_rule"
    BREAK_LOSS_THRESHOLD_MISMATCH = "break_loss_threshold_mismatch"
    SAFETY_LINE_VIOLATION = "safety_line_violation"


class TimeoutPolicy(StrEnum):
    """How a combat match is decided when `max_duration_s` expires without a KO victory."""

    DRAW = "draw"
    FEWER_BREAKS = "fewer_breaks"
    HIGHER_INTACT_RATIO = "higher_intact_ratio"
    MORE_BREAKS_INFLICTED = "more_breaks_inflicted"


class VictoryMode(StrEnum):
    """Primary KO victory condition during a kinetic/structural-break combat match."""

    STRUCTURAL_BREAK = "structural_break"
    """A side loses once it suffers `break_loss_threshold` legal joint breaks (or all breakable joints)."""

    ZONE_CONTROL = "zone_control"
    """A side wins by occupying the arena control zone for the required hold duration."""

    HYBRID = "hybrid"
    """Either legal structural-break KO or zone-control hold wins; same-tick ties are draws."""


class WinRateDenominator(StrEnum):
    """Denominator policy for combat match-series win-rate statistics (CB-06a DoD)."""

    ALL_VALID_INCLUDING_DRAWS = "all_valid_including_draws"
    """All valid matches (P1 win + P2 win + draw). Simulation errors (`undetermined`) are excluded."""


class BreakAttributionStatus(StrEnum):
    """Classification of a `PvpBreakEvent` under `JointBreakRule`."""

    LEGAL_COMBAT_BREAK = "legal_combat_break"
    IGNORED_NO_OPPONENT_CONTACT = "ignored_no_opponent_contact"
    IGNORED_OUT_OF_THRESHOLD_RANGE = "ignored_out_of_threshold_range"
    IGNORED_SELF_SEPARATION = "ignored_self_separation"
    IGNORED_BEFORE_GRACE_PERIOD = "ignored_before_grace_period"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _check_safety_text(text: str, field_name: str) -> None:
    lowered = text.casefold()
    for token in _FORBIDDEN_SAFETY_TOKENS:
        if token in lowered:
            raise ValueError(
                f"safety-line violation in {field_name}: forbidden term {token!r} "
                "(Kinetra combat is game-level kinetic/structural-break only)"
            )


# --- Schema sub-models ---------------------------------------------------------------------------------------


class ResourceBudget(_Strict):
    """Per-side resource caps enforced before and during a combat match.

    Covers mass [kg], kinetic/stored energy [J], discrete kinetic ammo shots, simplified thermal
    heat budget [J] with linear dissipation [W], and optional actuator count cap.
    """

    max_mass_kg: _Positive = DEFAULT_MAX_MASS_KG
    max_energy_j: _NonNegative = DEFAULT_MAX_ENERGY_J
    max_ammo: _NonNegativeInt = DEFAULT_MAX_AMMO
    max_heat_j: _Positive = DEFAULT_MAX_HEAT_J
    heat_dissipation_w: _NonNegative = DEFAULT_HEAT_DISSIPATION_W
    heat_resume_fraction: _Fraction = DEFAULT_HEAT_RESUME_FRACTION
    max_actuators: _PositiveInt | None = None
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT
    """Provenance badge for these game-rule budget thresholds (`기본값` or `사용자 선언`)."""

    @model_validator(mode="after")
    def _validate_heat_curve(self) -> ResourceBudget:
        if self.heat_resume_fraction <= 0.0 or self.heat_resume_fraction > 1.0:
            raise ValueError("heat_resume_fraction must be in (0, 1]")
        return self


class SpawnSeparationRule(_Strict):
    """Arena spawn clearance and symmetry requirements enforced before tick 0."""

    min_clearance_m: _Positive = DEFAULT_MIN_SPAWN_SEPARATION_M
    max_clearance_m: _Positive = DEFAULT_MAX_SPAWN_SEPARATION_M
    require_facing: bool = True
    require_symmetric_distance: bool = True
    symmetry_tolerance_m: _NonNegative = DEFAULT_SPAWN_SYMMETRY_TOLERANCE_M
    require_same_planet: Literal[True] = True
    require_same_terrain: Literal[True] = True
    allowed_planets: tuple[Literal["earth", "mars", "moon"], ...] = ("earth", "mars", "moon")
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT

    @model_validator(mode="after")
    def _validate_bounds(self) -> SpawnSeparationRule:
        if self.min_clearance_m > self.max_clearance_m:
            raise ValueError(
                f"min_clearance_m ({self.min_clearance_m}) must be <= max_clearance_m ({self.max_clearance_m})"
            )
        if not self.allowed_planets:
            raise ValueError("allowed_planets must contain at least one planet from data/bodies")
        unknown = [p for p in self.allowed_planets if p not in BODY_IDS]
        if unknown:
            raise ValueError(f"unknown planet(s) in allowed_planets: {unknown}")
        if len(set(self.allowed_planets)) != len(self.allowed_planets):
            raise ValueError("allowed_planets must not contain duplicate planet IDs")
        return self


class JointBreakRule(_Strict):
    """Legal structural joint-break conditions and attribution rules (X-04a/b/X-10 + CB-06a).

    Only breaks obeying these rules count toward match victory/loss:
    - Each side must expose at least `min_breakable_joints_per_side` breakable joints (unless set to 0).
    - Every breakable joint's `break_threshold` [N] must lie within `[min_threshold_n, max_threshold_n]`.
    - Optional `require_opponent_contact`: if True, a break only counts as a combat kill/point when
      cross-player contact occurred on or within `contact_lookback_ticks` (self-collision or gravity
      collapse alone can be configured either to count or be ignored).
    - `count_self_breaks`: if False, breaks without recent opponent contact do not count as legal
      combat breaks when `require_opponent_contact=True`.
    - `grace_period_s`: initial settle window [s] after tick 0 during which settling breaks are not
      credited as legal combat breaks (default 0.0 s).
    - `exclude_intentional_separators`: intentional `PartRole.SEPARATOR` releases (X-08) are NEVER
      counted as combat joint breaks (enforced as `Literal[True]`).
    """

    min_breakable_joints_per_side: _NonNegativeInt = DEFAULT_MIN_BREAKABLE_JOINTS
    min_threshold_n: _Positive = DEFAULT_MIN_BREAK_THRESHOLD_N
    max_threshold_n: _Positive = DEFAULT_MAX_BREAK_THRESHOLD_N
    break_loss_threshold: _PositiveInt | None = None
    """If set, a side loses immediately upon suffering `break_loss_threshold` legal combat breaks.
    If None, a side loses when all of its initial breakable joints have legally broken."""
    require_opponent_contact: bool = False
    contact_lookback_ticks: _NonNegativeInt = DEFAULT_CONTACT_LOOKBACK_TICKS
    grace_period_s: _NonNegative = 0.0
    exclude_intentional_separators: Literal[True] = True
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT

    @model_validator(mode="after")
    def _validate_thresholds(self) -> JointBreakRule:
        if self.min_threshold_n > self.max_threshold_n:
            raise ValueError(
                f"min_threshold_n ({self.min_threshold_n}) must be <= max_threshold_n ({self.max_threshold_n})"
            )
        if (
            self.break_loss_threshold is not None
            and self.min_breakable_joints_per_side > 0
            and self.break_loss_threshold > self.min_breakable_joints_per_side
        ):
            # Allowed when designs carry more joints than minimum; warn only if a design lacks enough joints.
            pass
        return self


class FairnessBounds(_Strict):
    """Cross-side parity bounds checked before a match may start (preventing grossly mismatched matchups)."""

    max_mass_ratio: _RatioGteOne | None = DEFAULT_MAX_MASS_RATIO
    max_energy_ratio: _RatioGteOne | None = DEFAULT_MAX_ENERGY_RATIO
    max_break_threshold_ratio: _RatioGteOne | None = DEFAULT_MAX_BREAK_THRESHOLD_RATIO
    require_equal_breakable_joint_count: bool = False
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT


class ZoneControlSpec(_Strict):
    """Optional circular arena zone for `VictoryMode.ZONE_CONTROL` or `VictoryMode.HYBRID`."""

    center_x_m: _Finite = 0.0
    center_y_m: _Finite = 0.0
    radius_m: _Positive = 1.5
    hold_duration_s: _Positive = 5.0
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT


class VictoryRule(_Strict):
    """Victory, timeout, tie-break, and denominator rules for a combat match (CB-06a DoD)."""

    mode: VictoryMode = VictoryMode.STRUCTURAL_BREAK
    max_duration_s: _Positive = DEFAULT_MATCH_DURATION_S
    on_timeout: TimeoutPolicy = TimeoutPolicy.DRAW
    simultaneous_ko_is_draw: Literal[True] = True
    """CB-06a invariant: if both sides satisfy a KO/victory condition on the same step, outcome is DRAW."""
    denominator: WinRateDenominator = WinRateDenominator.ALL_VALID_INCLUDING_DRAWS
    """CB-06a invariant: win-rate denominator includes draws and excludes simulation errors."""
    zone: ZoneControlSpec | None = None
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT

    @model_validator(mode="after")
    def _validate_zone(self) -> VictoryRule:
        if self.mode in (VictoryMode.ZONE_CONTROL, VictoryMode.HYBRID) and self.zone is None:
            raise ValueError(f"victory mode {self.mode.value!r} requires a `zone` specification")
        if self.zone is not None and self.zone.hold_duration_s > self.max_duration_s:
            raise ValueError(
                f"zone.hold_duration_s ({self.zone.hold_duration_s} s) exceeds max_duration_s ({self.max_duration_s} s)"
            )
        return self


class CombatRules(_Strict):
    """Complete immutable rule & resource-limit contract for 2-player kinetic/structural-break PvP (CB-06a).

    Safety line: Game-level kinetic/ramming/structural-break ONLY. No explosives, no propellant
    chemistry, no warheads/fuzes, no real weapon guidance or auto-aim.
    """

    schema_version: Literal[1] = COMBAT_RULES_SCHEMA_VERSION
    rules_id: _Id = "standard-kinetic-pvp"
    name: _NonEmpty = "Standard Kinetic Structural-Break PvP"
    budget: ResourceBudget = Field(default_factory=ResourceBudget)
    spawn: SpawnSeparationRule = Field(default_factory=SpawnSeparationRule)
    joint_break: JointBreakRule = Field(default_factory=JointBreakRule)
    fairness: FairnessBounds = Field(default_factory=FairnessBounds)
    victory: VictoryRule = Field(default_factory=VictoryRule)
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL
    """Mandatory non-removable game-physics safety disclaimer (`studio-plan.md` §15.3)."""

    @model_validator(mode="after")
    def _validate_safety_and_consistency(self) -> CombatRules:
        _check_safety_text(self.rules_id, "rules_id")
        _check_safety_text(self.name, "name")
        if self.joint_break.grace_period_s >= self.victory.max_duration_s:
            raise ValueError(
                f"joint_break.grace_period_s ({self.joint_break.grace_period_s} s) must be strictly "
                f"less than victory.max_duration_s ({self.victory.max_duration_s} s)"
            )
        return self

    def rules_hash(self) -> str:
        """Canonical SHA-256 digest of the complete ruleset for deterministic replay/series records."""
        return _sha256(self.model_dump(mode="json"))

    def labels(self) -> tuple[str, ...]:
        """Mandatory honesty and safety labels accompanying every match governed by these rules."""
        return (
            self.safety_label,
            PLAY_PHYSICS_LABEL,
            COMBAT_RULES_SIMPLIFIED_HEAT_LABEL,
            COMBAT_RULES_DENOMINATOR_LABEL,
        )

    def to_match_config(
        self,
        *,
        match_id: str = "combat-match",
        seed: int = 0,
        duration_s: float | None = None,
        spawn_distance_m: float | None = None,
        timestep_s: float | None = None,
    ) -> PvpMatchConfig:
        """Build a compliant `PvpMatchConfig` derived from this `CombatRules`."""
        dur = self.victory.max_duration_s if duration_s is None else duration_s
        if dur > self.victory.max_duration_s:
            raise CombatRuleError(
                f"requested duration_s={dur} s exceeds rules.victory.max_duration_s={self.victory.max_duration_s} s"
            )
        return PvpMatchConfig(
            match_id=match_id,
            duration_s=dur,
            seed=seed,
            timestep_s=timestep_s,
            min_spawn_clearance_m=self.spawn.min_clearance_m,
            spawn_distance_m=spawn_distance_m,
            face_each_other=self.spawn.require_facing,
            break_loss_threshold=self.joint_break.break_loss_threshold,
        )


# --- Runtime resource ledger (energy / ammo / heat) ----------------------------------------------------------


class ResourceActionResult(_Strict):
    """Outcome of attempting to spend kinetic energy, ammo, and/or generate heat during a match."""

    allowed: bool
    reason: str | None = None
    energy_spent_j: _NonNegative = 0.0
    ammo_spent: _NonNegativeInt = 0
    heat_added_j: _NonNegative = 0.0
    remaining_energy_j: _NonNegative = 0.0
    remaining_ammo: _NonNegativeInt = 0
    current_heat_j: _NonNegative = 0.0
    overheated: bool = False


class SideResourceState(_Strict):
    """Immutable snapshot of one side's live combat resource budgets (energy, ammo, heat).

    Every mutating operation (`spend`, `cool`) returns a new `SideResourceState` so callers can
    step deterministically without hidden shared state.
    """

    player: PlayerSlot
    budget: ResourceBudget
    energy_spent_j: _NonNegative = 0.0
    ammo_spent: _NonNegativeInt = 0
    heat_j: _NonNegative = 0.0
    overheated: bool = False

    @property
    def remaining_energy_j(self) -> float:
        return max(0.0, self.budget.max_energy_j - self.energy_spent_j)

    @property
    def remaining_ammo(self) -> int:
        return max(0, self.budget.max_ammo - self.ammo_spent)

    @property
    def heat_fraction(self) -> float:
        return self.heat_j / self.budget.max_heat_j

    def cool(self, dt_s: float) -> SideResourceState:
        """Apply linear passive cooling `heat_dissipation_w * dt_s` and clear overheat once cooled."""
        if not (math.isfinite(dt_s) and dt_s >= 0.0):
            raise CombatRuleError(f"dt_s must be finite and >= 0, got {dt_s}")
        if dt_s == 0.0 or self.heat_j == 0.0:
            return self
        next_heat = max(0.0, self.heat_j - self.budget.heat_dissipation_w * dt_s)
        resume_limit = self.budget.heat_resume_fraction * self.budget.max_heat_j
        still_overheated = self.overheated and (next_heat > resume_limit + 1e-12)
        return self.model_copy(update={"heat_j": next_heat, "overheated": still_overheated})

    def try_spend(
        self,
        *,
        energy_j: float = 0.0,
        ammo: int = 0,
        heat_j: float = 0.0,
    ) -> tuple[SideResourceState, ResourceActionResult]:
        """Attempt to spend energy/ammo and add heat under `self.budget`.

        Rejects the action atomically (without modifying balances) if:
        - the side is currently locked out by overheat (`self.overheated` is True and `heat_j > 0` or `ammo > 0`),
        - `energy_j` exceeds `remaining_energy_j`,
        - `ammo` exceeds `remaining_ammo`.

        When allowed, if `self.heat_j + heat_j >= budget.max_heat_j`, the action is permitted up to the
        cap and transitions the side into `overheated=True` until cooled to `heat_resume_fraction`.
        If a single action alone would push heat strictly above `budget.max_heat_j`, it is refused.
        """
        if not (math.isfinite(energy_j) and energy_j >= 0.0):
            raise CombatRuleError(f"energy_j must be finite and >= 0, got {energy_j}")
        if not isinstance(ammo, int) or isinstance(ammo, bool) or ammo < 0:
            raise CombatRuleError(f"ammo must be a non-negative integer, got {ammo!r}")
        if not (math.isfinite(heat_j) and heat_j >= 0.0):
            raise CombatRuleError(f"heat_j must be finite and >= 0, got {heat_j}")

        def _deny(reason: str) -> tuple[SideResourceState, ResourceActionResult]:
            return (
                self,
                ResourceActionResult(
                    allowed=False,
                    reason=reason,
                    remaining_energy_j=self.remaining_energy_j,
                    remaining_ammo=self.remaining_ammo,
                    current_heat_j=self.heat_j,
                    overheated=self.overheated,
                ),
            )

        if self.overheated and (heat_j > 0.0 or ammo > 0):
            return _deny(
                f"{self.player.value} is overheated ({self.heat_j:.1f}/{self.budget.max_heat_j:.1f} J); "
                f"must cool to <= {self.budget.heat_resume_fraction * self.budget.max_heat_j:.1f} J"
            )
        if energy_j > self.remaining_energy_j + 1e-9:
            return _deny(
                f"{self.player.value} energy budget exceeded: requested {energy_j:.2f} J, "
                f"remaining {self.remaining_energy_j:.2f} J"
            )
        if ammo > self.remaining_ammo:
            return _deny(
                f"{self.player.value} ammo budget exceeded: requested {ammo}, remaining {self.remaining_ammo}"
            )
        next_heat = self.heat_j + heat_j
        if next_heat > self.budget.max_heat_j + 1e-9:
            return _deny(
                f"{self.player.value} heat budget exceeded: {self.heat_j:.2f} + {heat_j:.2f} J > "
                f"max_heat_j={self.budget.max_heat_j:.2f} J"
            )

        clamped_heat = min(next_heat, self.budget.max_heat_j)
        now_overheated = self.overheated or (
            heat_j > 0.0 and clamped_heat >= self.budget.max_heat_j - 1e-9
        )
        next_energy_spent = min(self.budget.max_energy_j, self.energy_spent_j + energy_j)
        next_ammo_spent = self.ammo_spent + ammo
        next_state = self.model_copy(
            update={
                "energy_spent_j": next_energy_spent,
                "ammo_spent": next_ammo_spent,
                "heat_j": clamped_heat,
                "overheated": now_overheated,
            }
        )
        return (
            next_state,
            ResourceActionResult(
                allowed=True,
                energy_spent_j=energy_j,
                ammo_spent=ammo,
                heat_added_j=heat_j,
                remaining_energy_j=next_state.remaining_energy_j,
                remaining_ammo=next_state.remaining_ammo,
                current_heat_j=next_state.heat_j,
                overheated=next_state.overheated,
            ),
        )


# --- Design inspection & fairness audit results --------------------------------------------------------------


class SideAudit(_Strict):
    """Compiled physical & resource audit summary for one player's `Project` design."""

    player: PlayerSlot
    project_hash: str
    planet: str
    dry_mass_kg: _NonNegative
    propellant_mass_kg: _NonNegative
    total_mass_kg: _NonNegative
    battery_energy_j: _NonNegative
    declared_launch_energy_j: _NonNegative
    total_energy_j: _NonNegative
    declared_ammo: _NonNegativeInt
    declared_peak_heat_j: _NonNegative
    actuator_count: _NonNegativeInt
    breakable_joint_ids: tuple[str, ...]
    breakable_joint_thresholds_n: tuple[float, ...]
    separator_joint_ids: tuple[str, ...]


class RuleViolation(_Strict):
    """One actionable rule or fairness violation discovered during pre-match validation."""

    code: ViolationCode
    severity: ViolationSeverity
    player: PlayerSlot | None = None
    message: str
    observed: float | None = None
    limit: float | None = None


class FairnessReport(_Strict):
    """Complete pre-match compliance and fairness report for two designs under `CombatRules`."""

    rules_id: str
    rules_hash: str
    planet: str
    passed: bool
    p1: SideAudit
    p2: SideAudit
    spawn_clearance_m: _Finite | None = None
    mass_ratio: _Positive | None = None
    energy_ratio: _Positive | None = None
    break_threshold_ratio: _Positive | None = None
    violations: tuple[RuleViolation, ...] = ()
    labels: tuple[str, ...] = ()

    @property
    def errors(self) -> tuple[RuleViolation, ...]:
        return tuple(v for v in self.violations if v.severity is ViolationSeverity.ERROR)

    @property
    def warnings(self) -> tuple[RuleViolation, ...]:
        return tuple(v for v in self.violations if v.severity is ViolationSeverity.WARNING)


class SideLoadout(_Strict):
    """Optional declared kinetic loadout quantities for a side (ammo shots, per-shot kinetic energy, heat).

    Safety line: Strictly game-level declared scalar kinetic energy [J] and shot count (no propellant
    chemistry, explosives, or warhead fields).
    """

    declared_ammo: _NonNegativeInt = 0
    declared_launch_energy_per_shot_j: _NonNegative = 0.0
    declared_heat_per_shot_j: _NonNegative = 0.0
    badge: Literal[Badge.DECLARED, Badge.DEFAULT] = Badge.DECLARED

    @property
    def total_launch_energy_j(self) -> float:
        return self.declared_ammo * self.declared_launch_energy_per_shot_j

    @property
    def peak_burst_heat_j(self) -> float:
        return self.declared_heat_per_shot_j


# --- Design inspection helpers -------------------------------------------------------------------------------


def _compile_side(
    project: Project,
    slot: PlayerSlot,
    *,
    loadout: SideLoadout | None = None,
    cache: PartCache | None = None,
) -> tuple[SideAudit, BodyTree, ThrustModel, Drives]:
    """Validate and compile one player's `Project` to extract exact physical mass, energy, and joint metrics."""
    require_complete(project, BlockedOperation.RUN)
    thrust = compile_thrust(project, cache)
    tree = thrust.tree
    drives = compile_drives(tree)

    dry_mass = sum(b.mass for b in tree.bodies)
    propellant_mass = sum(s.supply.remaining for s in thrust.stores)
    total_mass = dry_mass + propellant_mass

    battery_energy = sum(
        sup.remaining for _, sup in drives.supplies if sup.role is PartRole.BATTERY
    )
    lo = loadout or SideLoadout()
    launch_energy = lo.total_launch_energy_j
    total_energy = battery_energy + launch_energy

    seps = separator_joints(tree.design)
    sep_joint_ids = tuple(sorted(seps.keys()))

    breakable_pairs: list[tuple[str, float]] = []
    for j in tree.design.joints:
        if j.break_threshold is not None and j.id not in seps:
            breakable_pairs.append((j.id, j.break_threshold.value))
    breakable_pairs.sort(key=lambda kv: kv[0])

    audit = SideAudit(
        player=slot,
        project_hash=project_hash(project),
        planet=project.world.planet,
        dry_mass_kg=dry_mass,
        propellant_mass_kg=propellant_mass,
        total_mass_kg=total_mass,
        battery_energy_j=battery_energy,
        declared_launch_energy_j=launch_energy,
        total_energy_j=total_energy,
        declared_ammo=lo.declared_ammo,
        declared_peak_heat_j=lo.peak_burst_heat_j,
        actuator_count=len(tree.design.actuators),
        breakable_joint_ids=tuple(jid for jid, _ in breakable_pairs),
        breakable_joint_thresholds_n=tuple(th for _, th in breakable_pairs),
        separator_joint_ids=sep_joint_ids,
    )
    return audit, tree, thrust, drives


def audit_design_against_rules(
    project: Project,
    rules: CombatRules,
    *,
    player: PlayerSlot = PlayerSlot.P1,
    loadout: SideLoadout | None = None,
    cache: PartCache | None = None,
) -> tuple[SideAudit, tuple[RuleViolation, ...]]:
    """Inspect a single design against `rules` (resource budgets, breakable joints, planet allowlist)."""
    audit, _, _, _ = _compile_side(project, player, loadout=loadout, cache=cache)
    violations = _check_side_violations(audit, rules)
    return audit, tuple(violations)


def _check_side_violations(audit: SideAudit, rules: CombatRules) -> list[RuleViolation]:
    out: list[RuleViolation] = []
    b = rules.budget
    jb = rules.joint_break
    slot = audit.player

    if audit.planet not in rules.spawn.allowed_planets:
        out.append(
            RuleViolation(
                code=ViolationCode.PLANET_NOT_ALLOWED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} planet {audit.planet!r} is not in allowed_planets "
                    f"{rules.spawn.allowed_planets}"
                ),
            )
        )

    # Confirm planet data exists via data/bodies (never hardcoding gravity).
    if audit.planet in BODY_IDS:
        _ = load_body(audit.planet)

    if audit.total_mass_kg > b.max_mass_kg + 1e-9:
        out.append(
            RuleViolation(
                code=ViolationCode.MASS_BUDGET_EXCEEDED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} total mass {audit.total_mass_kg:.3f} kg exceeds "
                    f"max_mass_kg={b.max_mass_kg:.3f} kg"
                ),
                observed=audit.total_mass_kg,
                limit=b.max_mass_kg,
            )
        )

    if audit.total_energy_j > b.max_energy_j + 1e-9:
        out.append(
            RuleViolation(
                code=ViolationCode.ENERGY_BUDGET_EXCEEDED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} total energy {audit.total_energy_j:.2f} J exceeds "
                    f"max_energy_j={b.max_energy_j:.2f} J"
                ),
                observed=audit.total_energy_j,
                limit=b.max_energy_j,
            )
        )

    if audit.declared_ammo > b.max_ammo:
        out.append(
            RuleViolation(
                code=ViolationCode.AMMO_BUDGET_EXCEEDED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} declared ammo {audit.declared_ammo} exceeds max_ammo={b.max_ammo}"
                ),
                observed=float(audit.declared_ammo),
                limit=float(b.max_ammo),
            )
        )

    if audit.declared_peak_heat_j > b.max_heat_j + 1e-9:
        out.append(
            RuleViolation(
                code=ViolationCode.HEAT_BUDGET_EXCEEDED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} single-shot heat {audit.declared_peak_heat_j:.2f} J exceeds "
                    f"max_heat_j={b.max_heat_j:.2f} J"
                ),
                observed=audit.declared_peak_heat_j,
                limit=b.max_heat_j,
            )
        )

    if b.max_actuators is not None and audit.actuator_count > b.max_actuators:
        out.append(
            RuleViolation(
                code=ViolationCode.ACTUATOR_LIMIT_EXCEEDED,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} actuator count {audit.actuator_count} exceeds "
                    f"max_actuators={b.max_actuators}"
                ),
                observed=float(audit.actuator_count),
                limit=float(b.max_actuators),
            )
        )

    n_break = len(audit.breakable_joint_ids)
    required_break = jb.min_breakable_joints_per_side
    if jb.break_loss_threshold is not None:
        required_break = max(required_break, jb.break_loss_threshold)
    if n_break < required_break:
        out.append(
            RuleViolation(
                code=ViolationCode.INSUFFICIENT_BREAKABLE_JOINTS,
                severity=ViolationSeverity.ERROR,
                player=slot,
                message=(
                    f"{slot.value} exposes {n_break} breakable joint(s), fewer than required "
                    f"{required_break}"
                ),
                observed=float(n_break),
                limit=float(required_break),
            )
        )

    for jid, th in zip(audit.breakable_joint_ids, audit.breakable_joint_thresholds_n):
        if th < jb.min_threshold_n - 1e-9:
            out.append(
                RuleViolation(
                    code=ViolationCode.BREAK_THRESHOLD_BELOW_MIN,
                    severity=ViolationSeverity.ERROR,
                    player=slot,
                    message=(
                        f"{slot.value} joint {jid!r} break_threshold {th:.3f} N is below "
                        f"min_threshold_n={jb.min_threshold_n:.3f} N"
                    ),
                    observed=th,
                    limit=jb.min_threshold_n,
                )
            )
        if th > jb.max_threshold_n + 1e-9:
            out.append(
                RuleViolation(
                    code=ViolationCode.BREAK_THRESHOLD_ABOVE_MAX,
                    severity=ViolationSeverity.ERROR,
                    player=slot,
                    message=(
                        f"{slot.value} joint {jid!r} break_threshold {th:.3f} N exceeds "
                        f"max_threshold_n={jb.max_threshold_n:.3f} N"
                    ),
                    observed=th,
                    limit=jb.max_threshold_n,
                )
            )

    return out


def _positive_ratio(a: float, b: float) -> float | None:
    if a <= 0.0 or b <= 0.0:
        return None
    return max(a, b) / min(a, b)


def validate_match_fairness(
    p1_project: Project,
    p2_project: Project,
    rules: CombatRules,
    *,
    p1_loadout: SideLoadout | None = None,
    p2_loadout: SideLoadout | None = None,
    p1_spawn: SpawnTransform | None = None,
    p2_spawn: SpawnTransform | None = None,
    config: PvpMatchConfig | None = None,
    cache: PartCache | None = None,
    strict: bool = False,
) -> FairnessReport:
    """Validate two competing designs (and optional spawns/config) against `CombatRules`.

    Checks:
    1. Planet & terrain parity (`p1.world.planet == p2.world.planet`, identical `terrain_props`).
    2. Per-side resource budgets (mass, stored+declared energy, ammo, heat, actuators).
    3. Per-side legal joint-break requirements (minimum breakable joints, `[min_threshold_n, max_threshold_n]`).
    4. Spawn separation (`[min_clearance_m, max_clearance_m]`) and origin-distance symmetry when spawns are provided.
    5. Cross-side fairness parity bounds (mass ratio, energy ratio, mean break-threshold ratio, equal joint count).
    6. Optional `PvpMatchConfig` alignment (`duration_s <= max_duration_s`, `break_loss_threshold`).

    When `strict=True`, raises `CombatRuleError` if any `ViolationSeverity.ERROR` is found.
    """
    p1_audit, tree1, _, _ = _compile_side(p1_project, PlayerSlot.P1, loadout=p1_loadout, cache=cache)
    p2_audit, tree2, _, _ = _compile_side(p2_project, PlayerSlot.P2, loadout=p2_loadout, cache=cache)

    violations: list[RuleViolation] = []
    violations.extend(_check_side_violations(p1_audit, rules))
    violations.extend(_check_side_violations(p2_audit, rules))

    # Planet & terrain parity
    if p1_project.world.planet != p2_project.world.planet:
        violations.append(
            RuleViolation(
                code=ViolationCode.PLANET_MISMATCH,
                severity=ViolationSeverity.ERROR,
                message=(
                    f"planet mismatch: p1={p1_project.world.planet!r} vs p2={p2_project.world.planet!r}"
                ),
            )
        )
    if p1_project.world.terrain_props != p2_project.world.terrain_props:
        violations.append(
            RuleViolation(
                code=ViolationCode.TERRAIN_MISMATCH,
                severity=ViolationSeverity.ERROR,
                message="p1 and p2 terrain_props differ: combat arena requires shared identical terrain",
            )
        )

    # Spawn separation & symmetry checks
    clearance: float | None = None
    if p1_spawn is not None or p2_spawn is not None:
        if p1_spawn is None or p2_spawn is None:
            raise CombatRuleError("p1_spawn and p2_spawn must both be provided when validating custom spawns")
        box1 = _tree_aabb2d(tree1, p1_spawn)
        box2 = _tree_aabb2d(tree2, p2_spawn)
        clearance = _aabb_horizontal_clearance(box1, box2)
        if clearance < rules.spawn.min_clearance_m - 1e-9:
            violations.append(
                RuleViolation(
                    code=ViolationCode.SPAWN_TOO_CLOSE,
                    severity=ViolationSeverity.ERROR,
                    message=(
                        f"spawn horizontal clearance {clearance:.4f} m is below "
                        f"min_clearance_m={rules.spawn.min_clearance_m:.4f} m"
                    ),
                    observed=clearance,
                    limit=rules.spawn.min_clearance_m,
                )
            )
        if clearance > rules.spawn.max_clearance_m + 1e-9:
            violations.append(
                RuleViolation(
                    code=ViolationCode.SPAWN_TOO_FAR,
                    severity=ViolationSeverity.ERROR,
                    message=(
                        f"spawn horizontal clearance {clearance:.4f} m exceeds "
                        f"max_clearance_m={rules.spawn.max_clearance_m:.4f} m"
                    ),
                    observed=clearance,
                    limit=rules.spawn.max_clearance_m,
                )
            )
        if rules.spawn.require_symmetric_distance:
            r1 = math.hypot(box1.center_x, box1.center_y)
            r2 = math.hypot(box2.center_x, box2.center_y)
            asym = abs(r1 - r2)
            if asym > rules.spawn.symmetry_tolerance_m + 1e-9:
                violations.append(
                    RuleViolation(
                        code=ViolationCode.SPAWN_ASYMMETRIC,
                        severity=ViolationSeverity.ERROR,
                        message=(
                            f"spawn distance asymmetry |r1-r2|={asym:.4f} m exceeds "
                            f"symmetry_tolerance_m={rules.spawn.symmetry_tolerance_m:.4f} m"
                        ),
                        observed=asym,
                        limit=rules.spawn.symmetry_tolerance_m,
                    )
                )

    # Cross-side fairness parity checks
    fb = rules.fairness
    mass_ratio = _positive_ratio(p1_audit.total_mass_kg, p2_audit.total_mass_kg)
    if fb.max_mass_ratio is not None and mass_ratio is not None and mass_ratio > fb.max_mass_ratio + 1e-9:
        violations.append(
            RuleViolation(
                code=ViolationCode.UNFAIR_MASS_RATIO,
                severity=ViolationSeverity.ERROR,
                message=(
                    f"mass ratio {mass_ratio:.3f} (p1={p1_audit.total_mass_kg:.3f} kg, "
                    f"p2={p2_audit.total_mass_kg:.3f} kg) exceeds max_mass_ratio={fb.max_mass_ratio:.3f}"
                ),
                observed=mass_ratio,
                limit=fb.max_mass_ratio,
            )
        )

    energy_ratio = _positive_ratio(p1_audit.total_energy_j, p2_audit.total_energy_j)
    if fb.max_energy_ratio is not None and energy_ratio is not None and energy_ratio > fb.max_energy_ratio + 1e-9:
        violations.append(
            RuleViolation(
                code=ViolationCode.UNFAIR_ENERGY_RATIO,
                severity=ViolationSeverity.ERROR,
                message=(
                    f"energy ratio {energy_ratio:.3f} (p1={p1_audit.total_energy_j:.2f} J, "
                    f"p2={p2_audit.total_energy_j:.2f} J) exceeds max_energy_ratio={fb.max_energy_ratio:.3f}"
                ),
                observed=energy_ratio,
                limit=fb.max_energy_ratio,
            )
        )
    elif (
        fb.max_energy_ratio is not None
        and (p1_audit.total_energy_j > 0.0) != (p2_audit.total_energy_j > 0.0)
    ):
        violations.append(
            RuleViolation(
                code=ViolationCode.UNFAIR_ENERGY_RATIO,
                severity=ViolationSeverity.WARNING,
                message=(
                    f"one-sided energy loadout: p1={p1_audit.total_energy_j:.2f} J vs "
                    f"p2={p2_audit.total_energy_j:.2f} J"
                ),
            )
        )

    mean_th1 = (
        sum(p1_audit.breakable_joint_thresholds_n) / len(p1_audit.breakable_joint_thresholds_n)
        if p1_audit.breakable_joint_thresholds_n
        else 0.0
    )
    mean_th2 = (
        sum(p2_audit.breakable_joint_thresholds_n) / len(p2_audit.breakable_joint_thresholds_n)
        if p2_audit.breakable_joint_thresholds_n
        else 0.0
    )
    break_th_ratio = _positive_ratio(mean_th1, mean_th2)
    if (
        fb.max_break_threshold_ratio is not None
        and break_th_ratio is not None
        and break_th_ratio > fb.max_break_threshold_ratio + 1e-9
    ):
        violations.append(
            RuleViolation(
                code=ViolationCode.UNFAIR_BREAK_THRESHOLD_RATIO,
                severity=ViolationSeverity.ERROR,
                message=(
                    f"mean break-threshold ratio {break_th_ratio:.3f} (p1={mean_th1:.2f} N, "
                    f"p2={mean_th2:.2f} N) exceeds max_break_threshold_ratio={fb.max_break_threshold_ratio:.3f}"
                ),
                observed=break_th_ratio,
                limit=fb.max_break_threshold_ratio,
            )
        )

    if fb.require_equal_breakable_joint_count and len(p1_audit.breakable_joint_ids) != len(
        p2_audit.breakable_joint_ids
    ):
        violations.append(
            RuleViolation(
                code=ViolationCode.UNFAIR_BREAKABLE_JOINT_COUNT,
                severity=ViolationSeverity.ERROR,
                message=(
                    f"breakable joint count mismatch: p1={len(p1_audit.breakable_joint_ids)} vs "
                    f"p2={len(p2_audit.breakable_joint_ids)}"
                ),
                observed=float(abs(len(p1_audit.breakable_joint_ids) - len(p2_audit.breakable_joint_ids))),
                limit=0.0,
            )
        )

    # Optional PvpMatchConfig consistency check
    if config is not None:
        if config.duration_s > rules.victory.max_duration_s + 1e-9:
            violations.append(
                RuleViolation(
                    code=ViolationCode.DURATION_EXCEEDS_RULE,
                    severity=ViolationSeverity.ERROR,
                    message=(
                        f"config.duration_s={config.duration_s:.3f} s exceeds "
                        f"rules.victory.max_duration_s={rules.victory.max_duration_s:.3f} s"
                    ),
                    observed=config.duration_s,
                    limit=rules.victory.max_duration_s,
                )
            )
        if config.min_spawn_clearance_m < rules.spawn.min_clearance_m - 1e-9:
            violations.append(
                RuleViolation(
                    code=ViolationCode.SPAWN_TOO_CLOSE,
                    severity=ViolationSeverity.ERROR,
                    message=(
                        f"config.min_spawn_clearance_m={config.min_spawn_clearance_m:.4f} m is below "
                        f"rules.spawn.min_clearance_m={rules.spawn.min_clearance_m:.4f} m"
                    ),
                    observed=config.min_spawn_clearance_m,
                    limit=rules.spawn.min_clearance_m,
                )
            )
        if (
            rules.joint_break.break_loss_threshold is not None
            and config.break_loss_threshold != rules.joint_break.break_loss_threshold
        ):
            violations.append(
                RuleViolation(
                    code=ViolationCode.BREAK_LOSS_THRESHOLD_MISMATCH,
                    severity=ViolationSeverity.ERROR,
                    message=(
                        f"config.break_loss_threshold={config.break_loss_threshold} does not match "
                        f"rules.joint_break.break_loss_threshold={rules.joint_break.break_loss_threshold}"
                    ),
                )
            )

    has_errors = any(v.severity is ViolationSeverity.ERROR for v in violations)
    report = FairnessReport(
        rules_id=rules.rules_id,
        rules_hash=rules.rules_hash(),
        planet=p1_project.world.planet,
        passed=not has_errors,
        p1=p1_audit,
        p2=p2_audit,
        spawn_clearance_m=clearance,
        mass_ratio=mass_ratio,
        energy_ratio=energy_ratio,
        break_threshold_ratio=break_th_ratio,
        violations=tuple(violations),
        labels=rules.labels(),
    )
    if strict and not report.passed:
        summary = "; ".join(f"[{v.code.value}] {v.message}" for v in report.errors)
        raise CombatRuleError(f"combat rules/fairness validation failed: {summary}")
    return report


# --- Legal joint-break evaluation & match outcome adjudication ----------------------------------------------


class EvaluatedBreak(_Strict):
    """A `PvpBreakEvent` annotated with its legality under `JointBreakRule`."""

    event: PvpBreakEvent
    status: BreakAttributionStatus
    counts_toward_ko: bool


def classify_break_event(
    event: PvpBreakEvent,
    rule: JointBreakRule,
    *,
    separator_joint_ids: frozenset[str] = frozenset(),
) -> EvaluatedBreak:
    """Determine whether one `PvpBreakEvent` is a legal combat joint break under `rule`."""
    if rule.exclude_intentional_separators and event.joint_id in separator_joint_ids:
        return EvaluatedBreak(
            event=event,
            status=BreakAttributionStatus.IGNORED_SELF_SEPARATION,
            counts_toward_ko=False,
        )
    if event.sim_time_s < rule.grace_period_s - 1e-12:
        return EvaluatedBreak(
            event=event,
            status=BreakAttributionStatus.IGNORED_BEFORE_GRACE_PERIOD,
            counts_toward_ko=False,
        )
    if (
        event.threshold_n < rule.min_threshold_n - 1e-9
        or event.threshold_n > rule.max_threshold_n + 1e-9
    ):
        return EvaluatedBreak(
            event=event,
            status=BreakAttributionStatus.IGNORED_OUT_OF_THRESHOLD_RANGE,
            counts_toward_ko=False,
        )
    if rule.require_opponent_contact and not event.recent_opponent_contact:
        return EvaluatedBreak(
            event=event,
            status=BreakAttributionStatus.IGNORED_NO_OPPONENT_CONTACT,
            counts_toward_ko=False,
        )
    return EvaluatedBreak(
        event=event,
        status=BreakAttributionStatus.LEGAL_COMBAT_BREAK,
        counts_toward_ko=True,
    )


class CombatOutcome(_Strict):
    """Adjudicated outcome of a single match under `CombatRules` (CB-06a semantics)."""

    rules_id: str
    rules_hash: str
    winner: PvpWinner
    decided_by: Literal["ko", "simultaneous_ko_draw", "timeout", "simulation_failed"]
    ko_tick: int | None = None
    p1_legal_breaks_taken: _NonNegativeInt = 0
    p2_legal_breaks_taken: _NonNegativeInt = 0
    evaluated_breaks: tuple[EvaluatedBreak, ...] = ()
    labels: tuple[str, ...] = ()


def adjudicate_match_result(
    result: PvpMatchResult,
    rules: CombatRules,
    *,
    p1_separator_joints: frozenset[str] = frozenset(),
    p2_separator_joints: frozenset[str] = frozenset(),
) -> CombatOutcome:
    """Adjudicate a completed `PvpMatchResult` strictly under `rules`.

    Guarantees CB-06a DoD invariants:
    - Simulation failures (`SIMULATION_FAILED`) yield `PvpWinner.UNDETERMINED` (excluded from win-rate denominator).
    - Breaks are replayed in chronological tick order; only breaks passing `classify_break_event` count.
    - If both sides reach their KO break threshold on the **same tick**, the match is a `PvpWinner.DRAW`
      (`decided_by="simultaneous_ko_draw"`).
    - If neither side reaches KO before timeout, `rules.victory.on_timeout` decides (`DRAW` by default).
    """
    if result.termination is PvpTerminationReason.SIMULATION_FAILED:
        return CombatOutcome(
            rules_id=rules.rules_id,
            rules_hash=rules.rules_hash(),
            winner=PvpWinner.UNDETERMINED,
            decided_by="simulation_failed",
            labels=rules.labels(),
        )

    sep_by_slot = {
        PlayerSlot.P1: p1_separator_joints,
        PlayerSlot.P2: p2_separator_joints,
    }
    evaluated = [
        classify_break_event(
            ev,
            rules.joint_break,
            separator_joint_ids=sep_by_slot[ev.victim],
        )
        for ev in sorted(result.breaks, key=lambda e: (e.tick, e.arena_joint_id))
    ]

    p1_limit = (
        rules.joint_break.break_loss_threshold
        if rules.joint_break.break_loss_threshold is not None
        else (result.p1.initial_breakable_joints if result.p1.initial_breakable_joints > 0 else None)
    )
    p2_limit = (
        rules.joint_break.break_loss_threshold
        if rules.joint_break.break_loss_threshold is not None
        else (result.p2.initial_breakable_joints if result.p2.initial_breakable_joints > 0 else None)
    )

    counts = {PlayerSlot.P1: 0, PlayerSlot.P2: 0}
    ko_tick: int | None = None
    ko_winner: PvpWinner | None = None

    # Group legal breaks by tick so simultaneous same-tick KOs are guaranteed to resolve as DRAW.
    ticks = sorted({eb.event.tick for eb in evaluated if eb.counts_toward_ko})
    by_tick: dict[int, list[EvaluatedBreak]] = {t: [] for t in ticks}
    for eb in evaluated:
        if eb.counts_toward_ko:
            by_tick[eb.event.tick].append(eb)

    for t in ticks:
        for eb in by_tick[t]:
            counts[eb.event.victim] += 1
        p1_ko = p1_limit is not None and counts[PlayerSlot.P1] >= p1_limit
        p2_ko = p2_limit is not None and counts[PlayerSlot.P2] >= p2_limit
        if p1_ko and p2_ko:
            ko_tick = t
            ko_winner = PvpWinner.DRAW
            return CombatOutcome(
                rules_id=rules.rules_id,
                rules_hash=rules.rules_hash(),
                winner=PvpWinner.DRAW,
                decided_by="simultaneous_ko_draw",
                ko_tick=ko_tick,
                p1_legal_breaks_taken=counts[PlayerSlot.P1],
                p2_legal_breaks_taken=counts[PlayerSlot.P2],
                evaluated_breaks=tuple(evaluated),
                labels=rules.labels(),
            )
        if p1_ko:
            ko_tick = t
            ko_winner = PvpWinner.P2
            break
        if p2_ko:
            ko_tick = t
            ko_winner = PvpWinner.P1
            break

    if ko_winner is not None:
        return CombatOutcome(
            rules_id=rules.rules_id,
            rules_hash=rules.rules_hash(),
            winner=ko_winner,
            decided_by="ko",
            ko_tick=ko_tick,
            p1_legal_breaks_taken=counts[PlayerSlot.P1],
            p2_legal_breaks_taken=counts[PlayerSlot.P2],
            evaluated_breaks=tuple(evaluated),
            labels=rules.labels(),
        )

    # Timeout adjudication
    p1_b = counts[PlayerSlot.P1]
    p2_b = counts[PlayerSlot.P2]
    policy = rules.victory.on_timeout
    if policy is TimeoutPolicy.DRAW:
        winner = PvpWinner.DRAW
    elif policy in (TimeoutPolicy.FEWER_BREAKS, TimeoutPolicy.MORE_BREAKS_INFLICTED):
        if p2_b > p1_b:
            winner = PvpWinner.P1
        elif p1_b > p2_b:
            winner = PvpWinner.P2
        else:
            winner = PvpWinner.DRAW
    elif policy is TimeoutPolicy.HIGHER_INTACT_RATIO:
        r1 = (
            max(0, result.p1.initial_breakable_joints - p1_b) / result.p1.initial_breakable_joints
            if result.p1.initial_breakable_joints > 0
            else 1.0
        )
        r2 = (
            max(0, result.p2.initial_breakable_joints - p2_b) / result.p2.initial_breakable_joints
            if result.p2.initial_breakable_joints > 0
            else 1.0
        )
        if r1 > r2 + 1e-12:
            winner = PvpWinner.P1
        elif r2 > r1 + 1e-12:
            winner = PvpWinner.P2
        else:
            winner = PvpWinner.DRAW
    else:  # pragma: no cover - exhaustive enum
        winner = PvpWinner.DRAW

    return CombatOutcome(
        rules_id=rules.rules_id,
        rules_hash=rules.rules_hash(),
        winner=winner,
        decided_by="timeout",
        p1_legal_breaks_taken=p1_b,
        p2_legal_breaks_taken=p2_b,
        evaluated_breaks=tuple(evaluated),
        labels=rules.labels(),
    )


# --- Denominator-honest series tally (CB-06a DoD) -----------------------------------------------------------


class CombatSeriesTally(_Strict):
    """Honest win/draw/invalid tally following CB-06a denominator semantics.

    - `valid_runs = p1_wins + p2_wins + draws` (denominator for every rate & 95% Wilson CI).
    - `invalid_runs` (simulation errors) are counted separately and NEVER enter the denominator.
    - When `valid_runs == 0`, `status` is `"판정 불가"` (`COMBAT_RULES_UNDETERMINED_LABEL`) and
      all rates/CIs are `None`.
    """

    rules_id: str
    rules_hash: str
    total_runs: _NonNegativeInt
    valid_runs: _NonNegativeInt
    invalid_runs: _NonNegativeInt
    p1_wins: _NonNegativeInt
    p2_wins: _NonNegativeInt
    draws: _NonNegativeInt
    status: Literal["determined", "판정 불가"]
    p1_win_rate: _NonNegative | None = None
    p1_ci_low: _NonNegative | None = None
    p1_ci_high: _NonNegative | None = None
    p2_win_rate: _NonNegative | None = None
    p2_ci_low: _NonNegative | None = None
    p2_ci_high: _NonNegative | None = None
    draw_rate: _NonNegative | None = None
    labels: tuple[str, ...] = ()


def tally_combat_outcomes(
    outcomes: tuple[CombatOutcome, ...] | list[CombatOutcome],
    rules: CombatRules,
) -> CombatSeriesTally:
    """Compute CB-06a denominator-honest win/draw rates and 95% Wilson CIs over adjudicated outcomes."""
    expected_hash = rules.rules_hash()
    for idx, oc in enumerate(outcomes):
        if oc.rules_hash != expected_hash:
            raise CombatRuleError(
                f"outcome[{idx}] rules_hash {oc.rules_hash} does not match rules {expected_hash}"
            )

    p1_wins = sum(1 for o in outcomes if o.winner is PvpWinner.P1)
    p2_wins = sum(1 for o in outcomes if o.winner is PvpWinner.P2)
    draws = sum(1 for o in outcomes if o.winner is PvpWinner.DRAW)
    invalid = sum(1 for o in outcomes if o.winner is PvpWinner.UNDETERMINED)
    valid = p1_wins + p2_wins + draws

    if valid == 0:
        return CombatSeriesTally(
            rules_id=rules.rules_id,
            rules_hash=expected_hash,
            total_runs=len(outcomes),
            valid_runs=0,
            invalid_runs=invalid,
            p1_wins=0,
            p2_wins=0,
            draws=0,
            status=COMBAT_RULES_UNDETERMINED_LABEL,
            labels=rules.labels(),
        )

    p1_lo, p1_hi = wilson_ci(p1_wins, valid)
    p2_lo, p2_hi = wilson_ci(p2_wins, valid)
    return CombatSeriesTally(
        rules_id=rules.rules_id,
        rules_hash=expected_hash,
        total_runs=len(outcomes),
        valid_runs=valid,
        invalid_runs=invalid,
        p1_wins=p1_wins,
        p2_wins=p2_wins,
        draws=draws,
        status="determined",
        p1_win_rate=p1_wins / valid,
        p1_ci_low=p1_lo,
        p1_ci_high=p1_hi,
        p2_win_rate=p2_wins / valid,
        p2_ci_low=p2_lo,
        p2_ci_high=p2_hi,
        draw_rate=draws / valid,
        labels=rules.labels(),
    )


__all__ = [
    "COMBAT_RULES_DENOMINATOR_LABEL",
    "COMBAT_RULES_SCHEMA_VERSION",
    "COMBAT_RULES_SIMPLIFIED_HEAT_LABEL",
    "COMBAT_RULES_UNDETERMINED_LABEL",
    "DEFAULT_CONTACT_LOOKBACK_TICKS",
    "DEFAULT_HEAT_DISSIPATION_W",
    "DEFAULT_HEAT_RESUME_FRACTION",
    "DEFAULT_MATCH_DURATION_S",
    "DEFAULT_MAX_AMMO",
    "DEFAULT_MAX_BREAK_THRESHOLD_N",
    "DEFAULT_MAX_BREAK_THRESHOLD_RATIO",
    "DEFAULT_MAX_ENERGY_J",
    "DEFAULT_MAX_ENERGY_RATIO",
    "DEFAULT_MAX_HEAT_J",
    "DEFAULT_MAX_MASS_KG",
    "DEFAULT_MAX_MASS_RATIO",
    "DEFAULT_MAX_SPAWN_SEPARATION_M",
    "DEFAULT_MIN_BREAKABLE_JOINTS",
    "DEFAULT_MIN_BREAK_THRESHOLD_N",
    "DEFAULT_MIN_SPAWN_SEPARATION_M",
    "DEFAULT_SPAWN_SYMMETRY_TOLERANCE_M",
    "BreakAttributionStatus",
    "CombatOutcome",
    "CombatRuleError",
    "CombatRules",
    "CombatSeriesTally",
    "EvaluatedBreak",
    "FairnessBounds",
    "FairnessReport",
    "JointBreakRule",
    "ResourceActionResult",
    "ResourceBudget",
    "RuleViolation",
    "SideAudit",
    "SideLoadout",
    "SideResourceState",
    "SpawnSeparationRule",
    "TimeoutPolicy",
    "VictoryMode",
    "VictoryRule",
    "ViolationCode",
    "ViolationSeverity",
    "WinRateDenominator",
    "ZoneControlSpec",
    "adjudicate_match_result",
    "audit_design_against_rules",
    "classify_break_event",
    "tally_combat_outcomes",
    "validate_match_fairness",
]
