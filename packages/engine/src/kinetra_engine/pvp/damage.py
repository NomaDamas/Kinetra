r"""[CB-05b] Game-level structural damage model: impact load, joint release, and function loss (`kinetra_engine.pvp.damage`).

Implements the combat damage pipeline for Kinetra's S2 combat mode under the strict safety line
in `docs/process/combat-safety-line.md` and `docs/plan/studio-plan.md` §15.3:

1. **Force-only comparison unified in newtons [N] (CB-05b DoD item 1)**:
   - Joint break load is ALWAYS a force [N] (window-averaged constraint force magnitude
     $\bar{F}_W = \|\frac{1}{W}\int_{t-W}^{t} \mathbf{F}_{\text{joint}}(\tau)\,d\tau\|$),
     compared strictly against an X-04a force threshold $P_{\text{crit}} = S \cdot A$ [N]
     (`kinetra_engine.break_threshold.critical_load` / `kinetra_engine.pvp.armor`).
   - Direct comparison of impulse [N·s] (`Unit.N_S`) or kinetic energy [J] (`Unit.J`) against
     a break threshold [N] is **unconditionally refused** (`DamageModelError`).

2. **Fixed physical averaging window (CB-05b DoD item 2, X-10)**:
   - Impact loads on breakable joints are averaged over Kinetra's fixed physical time window
     `BREAK_LOAD_WINDOW` (0.02 s, `Badge.DEFAULT`, strictly longer than `MAX_TIMESTEP_S` = 0.002 s):
     window impulse $\int_{t-W}^{t} \mathbf{F}\,d\tau$ divided by window length $W$.
   - The window appears as a read-only `기본값` (`Badge.DEFAULT`) row in the assumption table
     (`build_damage_assumption_table` / `build_damage_verdict_assumption_table`).
   - Reuses X-04b / X-10 `BreakWatch`, `release`, `carry_state`, and `BREAK_SUBSTEPS_PER_TICK`
     (= 16 internal substeps per public tick) so joint release happens deterministically on actual
     internal boundaries and remains invariant across timestep halvings ($\Delta t$, $\Delta t/2$,
     $\Delta t/4$).

3. **Subsystem detachment, function loss, and J-02a-format faction loss conditions (CB-05b DoD item 3)**:
   - Tracks per-faction `SubsystemHealthState` across drive actuators (`DRIVE`), launchers
     (`LAUNCHER`), armor plates (`ARMOR`), chassis/structural hubs (`CHASSIS`), and generic
     structural links (`STRUCTURAL`).
   - When a joint breaks (`DamageEvent`), every actuator/subsystem residing on the detached
     subtree (or whose joint was broken) immediately loses function:
     * Broken drive joint / detached drive body → actuator disabled (zero torque/thrust); when all
       drive subsystems of a faction are disabled, `mobility_ko = True` (이동 불가).
     * Broken launcher mount / detached launcher body → launcher disabled (cannot fire); when all
       launchers of a faction are disabled, `firepower_ko = True` (발사 불가).
     * Chassis tilt exceeding `overturn_angle_deg` (`기본값`, 80°) from upright (+Z) →
       `overturned = True` (뒤집힘).
     * Structural KO propagates deterministically when KO criteria are met.
   - Faction-level function-loss predicates (`FactionLossCondition`: `mobility_loss`, `firepower_loss`,
     `overturn`, `no_break`, combined in `FactionLossGoal`) follow J-02a's exact schema convention
     (`kind`, `id`, `faction`, `Status` = `met` | `failed` | `undetermined`, `tick`, `time_s`,
     `measured` dict with unit-suffixed keys, Korean `reason`, and `NOT_VERDICT_LABEL`).

4. **Strict safety line & honest V1/V4/V5 provenance**:
   - Strictly game-level abstract rigid-body collision, joint break, and subsystem disablement ONLY.
   - NO explosives, NO blast/overpressure, NO shrapnel/fragmentation, NO fire/thermal burn,
     NO terminal ballistics (penetration depth, RHA, spalling), NO flexible-body/FEM deformation,
     NO propellant chemistry, NO warheads/fuzes, NO real weapon guidance/names.
   - Every result, event, assumption table, and evaluation carries mandatory labels:
     * `DAMAGE_RULE_LABEL_KO`: `"게임 규칙: 단순화 모델"`
     * `SIMPLIFIED_MODEL_LABEL`: `"단순화 모델"`
     * `GAME_PHYSICS_SAFETY_LABEL`: `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`
   - Deterministic trajectories carry full H1 8-component `PlatformTag` and `TrajectoryEvidence`
     SHA-256 hashes; single runs are explicitly labeled as single executions, not verdicts (V1).
   - Zero hardcoded planet gravity or liquid density literals anywhere in this module; planetary
     gravity is loaded strictly from `kinetra_core.load_body` (or inertial zero-gravity `0 0 0`).
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Collection, Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Literal, Union

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BREAK_LOAD_WINDOW,
    BREAK_LOAD_WINDOW_KEY,
    MAX_TIMESTEP_S,
    Assumption,
    AssumptionTable,
    Badge,
    BreakEvent,
    Confidence,
    FixedDistribution,
    Frame,
    PlatformTag,
    Project,
    Quantity,
    RunCompleted,
    RunEnded,
    RunStarted,
    Source,
    TrajectoryEvidence,
    Unit,
    VerdictAssumptionTable,
    load_body,
    load_material_catalog,
    verdict_assumption_table,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.export_policy import has_real_weapon_designation
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.break_threshold import (
    SIMPLIFIED_MODEL_LABEL,
    CriticalLoad,
    LoadMode,
    Rectangle,
    critical_load,
)
from kinetra_engine.compiler import (
    BREAK_LOAD_SPREAD_LIMIT,
    BREAK_SUBSTEPS_PER_TICK,
    MASS_RATIO_LIMIT,
    OverThreshold,
    TimestepSensitivity,
    carry_state,
)
from kinetra_engine.pvp.armor import (
    ARMOR_RULE_LABEL_KO,
    ArmorPlateSpec,
    ArmorThresholdSummary,
)
from kinetra_engine.pvp.impact_spike import (
    DEFAULT_SPHERE_RADIUS_M,
    KINETRA_DEFAULT_CONDIM,
    KINETRA_DEFAULT_SOLIMP,
    ContactRegime,
)
from kinetra_engine.pvp.launcher import CB02_MAX_LAUNCH_SPEED_M_S
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL, PlayerSlot
from kinetra_engine.pvp.policy_check import check_forbidden_content
from kinetra_engine.run.platform_tag import platform_tag

# ---------------------------------------------------------------------------
# Mandatory labels & game-rule constants (CB-05b DoD, combat-safety-line.md)
# ---------------------------------------------------------------------------

DAMAGE_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version for CB-05b damage model records and condition evaluations."""

DAMAGE_RULE_LABEL_KO: str = "게임 규칙: 단순화 모델"
"""Mandatory CB-05b rule badge (`게임 규칙: 단순화 모델`)."""

DAMAGE_SIMPLIFIED_MODEL_LABEL: str = SIMPLIFIED_MODEL_LABEL
"""Re-exported X-04a/CB-05b `"단순화 모델"` label."""

DAMAGE_SAFETY_LABEL_KO: str = GAME_PHYSICS_SAFETY_LABEL
"""Non-removable combat safety disclaimer (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`)."""

DAMAGE_WINDOW_RULE_LABEL_KO: str = (
    "충돌 결합 하중 [N] = 고정 물리 시간 창(기본값 0.02 s) 안의 구속 충격량 [N·s] ÷ 창 길이 [s]. "
    "충격량 [N·s]이나 운동에너지 [J]를 임계 하중 [N]과 직접 비교하지 않는다"
)
"""V1/V5 disclosure explaining force-only window-averaged break evaluation."""

DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL: str = "1회 실행의 피해·기능 상실 평가이며 통계적 승률 판정이 아닙니다"
"""V1 honesty label matching J-02a `NOT_VERDICT_LABEL`."""

DAMAGE_TIMESTEP_SPREAD_LIMIT: float = BREAK_LOAD_SPREAD_LIMIT
"""Proposed maximum relative window-load spread (10%, [제안]) across dt, dt/2, dt/4 runs (CB-05b DoD item 5)."""

DEFAULT_DAMAGE_WINDOW_S: float = BREAK_LOAD_WINDOW.value.value
"""Fixed physical load averaging window [s] from `kinetra_core.BREAK_LOAD_WINDOW` (0.02 s, badge: 기본값)."""

DEFAULT_OVERTURN_TILT_DEG: float = 80.0
"""Default chassis tilt angle [deg] from +Z upright beyond which a faction is classified as overturned (badge: 기본값)."""

DEFAULT_DAMAGE_SUBSTEPS_PER_TICK: int = BREAK_SUBSTEPS_PER_TICK
"""Fixed internal substeps per public tick (16, badge: 기본값) matching X-10 `PreviewRun`."""

DEFAULT_IMPACT_MAX_SPEED_M_S: float = CB02_MAX_LAUNCH_SPEED_M_S
"""Allowed CB-05a/CB-02 impact speed ceiling [m/s] (300 m/s, badge: 기본값)."""

DEFAULT_IMPACT_MIN_MASS_KG: float = 0.05
"""Minimum allowed projectile/impactor mass [kg] for timestep-invariant damage runs (badge: 기본값)."""

DEFAULT_IMPACT_MAX_MASS_RATIO: float = MASS_RATIO_LIMIT
"""Maximum allowed body mass ratio for timestep-invariant damage runs (X-10 `MASS_RATIO_LIMIT`)."""

DAMAGE_WINDOW_ASSUMPTION_KEY: str = BREAK_LOAD_WINDOW_KEY
"""Key of the break load averaging window assumption (`"break_load_window"`)."""

OVERTURN_TILT_ASSUMPTION_KEY: str = "damage_overturn_tilt_deg"
"""Assumption table key for the game-rule overturn tilt threshold [deg]."""

TIMESTEP_SPREAD_ASSUMPTION_KEY: str = "damage_timestep_spread_limit"
"""Assumption table key for the 10% [제안] timestep convergence spread bound."""

# Forbidden terms outside the safety line (explosives, blast, fire, shrapnel, FEM, real weapons)
_FORBIDDEN_DAMAGE_TERMS: tuple[str, ...] = (
    "explosive",
    "detonat",
    "warhead",
    "fuze",
    "blast_radius",
    "overpressure",
    "shrapnel",
    "fragmentation",
    "spall",
    "incendiary",
    "propellant_chem",
    "penetration_depth",
    "rha",
    "stanag",
    "폭발",
    "파편",
    "화재",
    "신관",
    "탄두",
    "관통 깊이",
)

_DEFAULT_RULE_SOURCE = Source(
    ref=(
        "CB-05b damage model rule (기본값): abstract game-level structural break & subsystem function loss; "
        "not real-world weapon lethality, blast, fragmentation, or FEM analysis"
    ),
    locator="docs/process/combat-safety-line.md §2.1",
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=160)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Exceptions
# ---------------------------------------------------------------------------


class DamageModelError(ValueError):
    """Raised when a damage model input violates unit rules, safety line, or timestep/window bounds."""


class DamageSafetyError(DamageModelError):
    """Raised when a damage rule, subsystem name, or descriptor violates `combat-safety-line.md`."""


# ---------------------------------------------------------------------------
# Enumerations
# ---------------------------------------------------------------------------


class SubsystemKind(StrEnum):
    """Abstract game-level functional subsystem categories attached to rigid bodies / joints."""

    DRIVE = "drive"
    """Locomotion/propulsion actuator (motor or thruster) driving movement."""

    LAUNCHER = "launcher"
    """Kinetic projectile launcher assembly (`export_policy=game_only`)."""

    ARMOR = "armor"
    """Mounted structural armor plate (`export_policy=game_only`)."""

    CHASSIS = "chassis"
    """Primary structural hull/frame whose orientation defines upright/overturn status."""

    STRUCTURAL = "structural"
    """General breakable structural bracket, arm, or mount."""


class SubsystemStatus(StrEnum):
    """Operational state of a tracked subsystem."""

    OPERATIONAL = "operational"
    """Subsystem is attached to its parent chassis/mount and functioning normally."""

    DEGRADED = "degraded"
    """Subsystem experienced elevated structural load (e.g. > 50% threshold) without detaching."""

    DISABLED = "disabled"
    """Subsystem's supporting joint broke or detached; its actuator/function is stopped."""


class DamageCause(StrEnum):
    """Physical cause of a structural damage event (strictly kinetic/structural — no explosives/fire)."""

    OVER_THRESHOLD = "over_threshold"
    """Window-averaged joint constraint force [N] exceeded X-04a break threshold [N]."""

    SUBTREE_DETACHED = "subtree_detached"
    """Parent structural joint broke, detaching this subsystem's body from the chassis."""

    OVERTURNED = "overturned"
    """Chassis body tilted past the game-rule overturn angle threshold [deg]."""


class FunctionLossKind(StrEnum):
    """Faction-level function-loss conditions (CB-05b DoD item 3)."""

    MOBILITY_LOSS = "mobility_loss"
    """All drive subsystems of the faction are disabled (이동 불가)."""

    FIREPOWER_LOSS = "firepower_loss"
    """All launcher subsystems of the faction are disabled (발사 불가)."""

    OVERTURN = "overturn"
    """Faction chassis body tilted beyond `max_tilt_deg` from upright +Z (뒤집힘)."""

    NO_BREAK = "no_break"
    """No listed breakable joint (or any joint if empty) of the faction broke (J-02a parity)."""


class ConditionStatus(StrEnum):
    """Evaluation status matching J-02a `kinetra_judge.goal.Status` verbatim."""

    MET = "met"
    FAILED = "failed"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _STATUS_KO[self]


_STATUS_KO: dict[ConditionStatus, str] = {
    ConditionStatus.MET: "충족",
    ConditionStatus.FAILED: "실패",
    ConditionStatus.UNDETERMINED: "판단 불가",
}


# ---------------------------------------------------------------------------
# Safety-line & unit validation helpers
# ---------------------------------------------------------------------------


def _assert_safe_text(*texts: str) -> None:
    """Reject forbidden weapon/explosive/terminal-ballistics terms (`combat-safety-line.md`)."""
    for text in texts:
        if not text:
            continue
        if has_real_weapon_designation(text):
            raise DamageSafetyError(
                f"identifier/text {text!r} references a real weapon system or military designation "
                "(forbidden by combat-safety-line.md §2.3)"
            )
        lowered = text.casefold()
        for term in _FORBIDDEN_DAMAGE_TERMS:
            if term in lowered:
                raise DamageSafetyError(
                    f"identifier/text {text!r} contains forbidden non-kinetic term {term!r} "
                    "(forbidden by combat-safety-line.md; only kinetic/structural break is permitted)"
                )
        violations = check_forbidden_content(text, location="damage_model")
        if violations:
            raise DamageSafetyError(
                f"damage model text {text!r} violated combat safety policy: {violations[0].message}"
            )


def _validate_force_quantity(qty: Quantity, *, label: str) -> float:
    """Enforce CB-05b DoD item 1: ONLY force [N] may be compared with a break threshold [N]."""
    if qty.unit is Unit.N_S:
        raise DamageModelError(
            f"{label}: 충격량 [N·s]은 임계 하중 [N]과 직접 비교할 수 없습니다. "
            "고정 물리 시간 창 평균 구속력(창 안의 구속 충격량 ÷ 창 길이 [N])으로 환산해야 합니다."
        )
    if qty.unit is Unit.J:
        raise DamageModelError(
            f"{label}: 운동에너지 [J]는 임계 하중 [N]과 직접 비교할 수 없습니다. "
            "결합부 비교량은 힘 [N]으로 통일합니다."
        )
    if qty.unit is not Unit.N:
        raise DamageModelError(
            f"{label}: 결합부 하중과 임계 하중의 비교 단위는 힘('N')이어야 합니다; 입력 단위={qty.unit.value!r}"
        )
    if not (math.isfinite(qty.value) and qty.value >= 0.0):
        raise DamageModelError(f"{label}: force magnitude must be finite and >= 0 [N], got {qty.value!r}")
    return float(qty.value)


def _validate_window_and_timestep(window_s: float, timestep_s: float) -> None:
    """Enforce CB-05b DoD item 2: window_s > MAX_TIMESTEP_S and window_s > timestep_s."""
    if not (math.isfinite(timestep_s) and 0.0 < timestep_s <= MAX_TIMESTEP_S):
        raise DamageModelError(
            f"timestep_s must be in (0, {MAX_TIMESTEP_S}] s, got {timestep_s!r}"
        )
    if not (math.isfinite(window_s) and window_s > MAX_TIMESTEP_S):
        raise DamageModelError(
            f"averaging window_s ({window_s!r} s) must be strictly longer than MAX_TIMESTEP_S "
            f"({MAX_TIMESTEP_S} s) per CB-05b / X-10"
        )
    if not window_s > timestep_s:
        raise DamageModelError(
            f"averaging window_s ({window_s} s) must be strictly longer than timestep_s ({timestep_s} s)"
        )


def compute_window_mean_force(
    impulse_vec_n_s: Sequence[float] | np.ndarray,
    window_s: float = DEFAULT_DAMAGE_WINDOW_S,
    *,
    source: Source | None = None,
    badge: Badge = Badge.SIM,
) -> Quantity:
    """Convert a window-integrated constraint impulse vector [N·s] into mean constraint force [N].

    Implements the CB-05b DoD item 2 formula:
        $\\bar{F}_W = \\|\\mathbf{J}_W\\| / W$ [N]
    where $\\mathbf{J}_W = \\int_{t-W}^{t} \\mathbf{F}_{\\text{joint}}(\\tau)\\,d\\tau$ is the
    constraint impulse vector over the fixed physical window $W$ (`BREAK_LOAD_WINDOW` = 0.02 s).
    """
    if not (math.isfinite(window_s) and window_s > MAX_TIMESTEP_S):
        raise DamageModelError(
            f"window_s ({window_s!r} s) must be finite and strictly longer than MAX_TIMESTEP_S ({MAX_TIMESTEP_S} s)"
        )
    vec = np.asarray(impulse_vec_n_s, dtype=np.float64)
    if vec.shape != (3,) or not np.all(np.isfinite(vec)):
        raise DamageModelError(f"impulse_vec_n_s must be a finite 3-vector [N*s], got {impulse_vec_n_s!r}")
    mean_force_n = float(np.linalg.norm(vec) / window_s)
    src = source or Source(
        ref=(
            f"CB-05b window-averaged constraint force: ||impulse|| / window_s over W={window_s:g} s "
            "(X-10 fixed physical time window)"
        ),
        locator="docs/architecture/break-threshold.md",
    )
    return Quantity(value=mean_force_n, unit=Unit.N, badge=badge, source=src)


# ---------------------------------------------------------------------------
# Subsystem definitions, health state, and impact damage records
# ---------------------------------------------------------------------------


class SubsystemSpec(_Strict):
    """Declaration of a functional subsystem on a faction's design for damage & KO tracking."""

    id: _Id
    faction: PlayerSlot
    kind: SubsystemKind
    body_id: _Id
    """Body id in the design / MuJoCo scene carrying this subsystem."""

    mount_joint_id: _Id | None = None
    """Direct breakable joint holding this subsystem (None if welded directly to root chassis)."""

    ancestor_joint_ids: tuple[_Id, ...] = ()
    """All breakable joints along the kinematic path from chassis root to `body_id` (inclusive of `mount_joint_id`)."""

    actuator_ids: tuple[_Id, ...] = ()
    """Drive or control channel IDs disabled immediately if this subsystem detaches."""

    launcher_id: _Id | None = None
    """Optional launcher part/instance ID disabled if this subsystem detaches."""

    armor_spec: ArmorPlateSpec | None = None
    """Optional CB-04d `ArmorPlateSpec` if `kind == SubsystemKind.ARMOR`."""

    @model_validator(mode="after")
    def _check_safety_and_links(self) -> "SubsystemSpec":
        _assert_safe_text(self.id, self.body_id, self.mount_joint_id or "", self.launcher_id or "")
        for j in self.ancestor_joint_ids:
            _assert_safe_text(j)
        for a in self.actuator_ids:
            _assert_safe_text(a)
        if self.mount_joint_id is not None and self.mount_joint_id not in self.ancestor_joint_ids:
            object.__setattr__(self, "ancestor_joint_ids", (*self.ancestor_joint_ids, self.mount_joint_id))
        return self


class SubsystemHealthState(_Strict):
    """Immutable snapshot of one subsystem's structural & functional health at a point in time."""

    subsystem_id: _Id
    faction: PlayerSlot
    kind: SubsystemKind
    body_id: _Id
    status: SubsystemStatus = SubsystemStatus.OPERATIONAL
    functional: bool = True
    detached: bool = False
    broken_joint_id: _Id | None = None
    disabled_at_tick: _Tick | None = None
    disabled_at_time_s: _NonNegative | None = None
    peak_window_load_n: _NonNegative = 0.0
    threshold_n: _Positive | None = None
    max_load_ratio: _NonNegative = 0.0
    disabled_actuators: tuple[_Id, ...] = ()
    disabled_reason: str | None = None
    rule_label: str = DAMAGE_RULE_LABEL_KO
    simplified_model_label: str = DAMAGE_SIMPLIFIED_MODEL_LABEL
    safety_label: str = DAMAGE_SAFETY_LABEL_KO

    @model_validator(mode="after")
    def _consistent(self) -> "SubsystemHealthState":
        if self.detached and self.functional:
            raise ValueError("a detached subsystem cannot remain functional")
        if self.status is SubsystemStatus.DISABLED and self.functional:
            raise ValueError("a disabled subsystem must have functional=False")
        if self.status is SubsystemStatus.OPERATIONAL and not self.functional:
            raise ValueError("an operational subsystem must have functional=True")
        return self


class DamageEvent(_Strict):
    """Deterministic timestamped record of one structural joint break or subsystem function loss."""

    sequence: Annotated[int, Field(strict=True, ge=1)]
    tick: _Tick
    sim_time_s: _NonNegative
    faction: PlayerSlot
    attacker: PlayerSlot | None = None
    cause: DamageCause
    joint_id: _Id | None = None
    body_id: _Id
    window_load: Quantity | None = None
    """Window-averaged constraint force [N] at the moment of release (strictly `Unit.N`, badge `sim`)."""

    break_threshold: Quantity | None = None
    """X-04a critical load threshold [N] that was exceeded (strictly `Unit.N`)."""

    load_ratio: _NonNegative | None = None
    """`window_load / break_threshold` when caused by `OVER_THRESHOLD`."""

    window_s: _Positive = DEFAULT_DAMAGE_WINDOW_S
    """Fixed physical averaging window [s] used to compute `window_load` (badge: 기본값)."""

    disabled_subsystems: tuple[_Id, ...] = ()
    disabled_actuators: tuple[_Id, ...] = ()
    triggered_kos: tuple[FunctionLossKind, ...] = ()
    note_ko: _NonEmpty
    rule_label: str = DAMAGE_RULE_LABEL_KO
    simplified_model_label: str = DAMAGE_SIMPLIFIED_MODEL_LABEL
    safety_label: str = DAMAGE_SAFETY_LABEL_KO

    @model_validator(mode="after")
    def _validate_force_units(self) -> "DamageEvent":
        if self.window_load is not None:
            _validate_force_quantity(self.window_load, label="DamageEvent.window_load")
        if self.break_threshold is not None:
            _validate_force_quantity(self.break_threshold, label="DamageEvent.break_threshold")
        if self.cause is DamageCause.OVER_THRESHOLD:
            if self.joint_id is None or self.window_load is None or self.break_threshold is None:
                raise ValueError("OVER_THRESHOLD DamageEvent requires joint_id, window_load [N], and break_threshold [N]")
            if not (self.window_load.value > self.break_threshold.value):
                raise ValueError(
                    f"OVER_THRESHOLD requires window_load ({self.window_load.value} N) > "
                    f"break_threshold ({self.break_threshold.value} N)"
                )
        return self


class ImpactDamageEvaluation(_Strict):
    """Result of `evaluate_impact_damage`: force-only comparison against armor/joint threshold [N]."""

    joint_id: _Id
    body_id: _Id
    faction: PlayerSlot
    window_load: Quantity
    break_threshold: Quantity
    window_s: _Positive
    load_ratio: _NonNegative
    margin_n: _Finite
    breaks: bool
    resulting_status: SubsystemStatus
    disabled_subsystems: tuple[_Id, ...]
    disabled_actuators: tuple[_Id, ...]
    overshoot_fraction: _NonNegative
    within_spread_limit: bool
    window_badge: Badge = Badge.DEFAULT
    rule_label: str = DAMAGE_RULE_LABEL_KO
    simplified_model_label: str = DAMAGE_SIMPLIFIED_MODEL_LABEL
    safety_label: str = DAMAGE_SAFETY_LABEL_KO
    labels: tuple[str, ...] = ()


class FactionDamageSummary(_Strict):
    """Per-faction structural & functional status summary at the end of (or during) a run."""

    faction: PlayerSlot
    subsystems: tuple[SubsystemHealthState, ...]
    broken_joints: tuple[_Id, ...]
    disabled_subsystems: tuple[_Id, ...]
    disabled_actuators: tuple[_Id, ...]
    active_actuators: tuple[_Id, ...]
    mobility_ko: bool
    firepower_ko: bool
    overturned: bool
    max_chassis_tilt_deg: _NonNegative
    function_losses: tuple[FunctionLossKind, ...]
    rule_label: str = DAMAGE_RULE_LABEL_KO
    safety_label: str = DAMAGE_SAFETY_LABEL_KO


# ---------------------------------------------------------------------------
# J-02a-format faction function-loss conditions (CB-05b DoD item 3)
# ---------------------------------------------------------------------------


class MobilityLossCondition(_Strict):
    """J-02a-format condition: `faction` loses mobility (all its drive subsystems are disabled / detached).

    Semantics follow J-02a (`kinetra_judge.goal`):
    - `met`: at least one drive subsystem exists and all drive subsystems became disabled (decided at the
      tick when the last operational drive subsystem broke/detached).
    - `failed`: the run completed with at least one drive subsystem still operational.
    - `undetermined`: the faction has zero registered drive subsystems, or the run ended before completing
      without losing mobility.
    """

    kind: Literal["mobility_loss"] = "mobility_loss"
    id: _Id
    faction: PlayerSlot
    required_drive_subsystems: tuple[_Id, ...] = ()
    """Explicit subset of drive subsystem IDs (empty: all `SubsystemKind.DRIVE` subsystems of `faction`)."""


class FirepowerLossCondition(_Strict):
    """J-02a-format condition: `faction` loses firing capability (all its launcher subsystems are disabled).

    - `met`: at least one launcher subsystem exists and all became disabled.
    - `failed`: the run completed with at least one launcher subsystem still operational.
    - `undetermined`: zero launcher subsystems registered, or run ended incomplete without firepower loss.
    """

    kind: Literal["firepower_loss"] = "firepower_loss"
    id: _Id
    faction: PlayerSlot
    required_launcher_subsystems: tuple[_Id, ...] = ()
    """Explicit subset of launcher subsystem IDs (empty: all `SubsystemKind.LAUNCHER` subsystems of `faction`)."""


class OverturnCondition(_Strict):
    """J-02a-format condition: `faction`'s chassis body tilts past `max_tilt_deg` from world +Z upright.

    - `met`: chassis up-vector angle relative to +Z exceeds `max_tilt_deg` at some sampled frame.
    - `failed`: run completed with chassis staying within `max_tilt_deg` on all frames.
    - `undetermined`: chassis body missing from frames, or run incomplete without overturning.
    """

    kind: Literal["overturn"] = "overturn"
    id: _Id
    faction: PlayerSlot
    chassis_body: _Id
    max_tilt_deg: Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=180.0)] = DEFAULT_OVERTURN_TILT_DEG


class FactionNoBreakCondition(_Strict):
    """J-02a-format `no_break` condition scoped to a faction's breakable joints.

    - `met`: run completed without any listed joint of `faction` breaking.
    - `failed`: a listed joint of `faction` broke (decided at the first break tick).
    - `undetermined`: run did not complete and no listed joint broke before stop/failure.
    """

    kind: Literal["no_break"] = "no_break"
    id: _Id
    faction: PlayerSlot
    joints: tuple[_Id, ...] = ()


FactionLossCondition = Annotated[
    Union[MobilityLossCondition, FirepowerLossCondition, OverturnCondition, FactionNoBreakCondition],
    Field(discriminator="kind"),
]


class FactionLossGoal(_Strict):
    """Collection of J-02a-format faction function-loss conditions evaluated over a combat run.

    `require_all=False` (default for KO detection: *any* loss triggers faction incapacitation,
    e.g. mobility loss OR firepower loss OR overturn) or `require_all=True` (J-02a `Goal` AND semantics).
    """

    conditions: Annotated[tuple[FactionLossCondition, ...], Field(min_length=1)]
    require_all: bool = False

    @model_validator(mode="after")
    def _unique_ids(self) -> "FactionLossGoal":
        ids = [c.id for c in self.conditions]
        if len(set(ids)) != len(ids):
            raise ValueError("condition ids must be unique")
        return self


class DamageConditionResult(_Strict):
    """One evaluated condition in J-02a `ConditionResult` format."""

    id: _Id
    kind: str
    faction: PlayerSlot
    status: ConditionStatus
    tick: _Tick | None
    time_s: _NonNegative | None
    measured: dict[str, float]
    reason: str


class FactionLossGoalResult(_Strict):
    """Evaluation of a `FactionLossGoal` on one run, matching J-02a `GoalResult` schema."""

    run_id: str
    badge: Literal["sim"] = "sim"
    status: ConditionStatus
    tick: _Tick | None
    time_s: _NonNegative | None
    sample_interval_s: _Positive
    conditions: tuple[DamageConditionResult, ...]
    labels: tuple[str, ...]
    rule_label: str = DAMAGE_RULE_LABEL_KO
    safety_label: str = DAMAGE_SAFETY_LABEL_KO


# ---------------------------------------------------------------------------
# Assumption table helpers (CB-05b DoD item 2: window_s with Badge.DEFAULT)
# ---------------------------------------------------------------------------


def build_damage_assumptions(
    *,
    window_s: float = DEFAULT_DAMAGE_WINDOW_S,
    overturn_tilt_deg: float = DEFAULT_OVERTURN_TILT_DEG,
    spread_limit: float = DAMAGE_TIMESTEP_SPREAD_LIMIT,
) -> tuple[Assumption, ...]:
    """Build CB-05b game-rule assumption rows with explicit `기본값` (`Badge.DEFAULT`) badges.

    Note: `BREAK_LOAD_WINDOW` (`break_load_window`) is an engine constant key that belongs to
    `VerdictAssumptionTable` (via `verdict_assumption_table` / `build_damage_verdict_assumption_table`),
    while project-level `AssumptionTable` carries editable/non-engine game-rule assumptions.
    """
    _validate_window_and_timestep(window_s, MAX_TIMESTEP_S)
    if not (math.isfinite(overturn_tilt_deg) and 0.0 < overturn_tilt_deg <= 180.0):
        raise DamageModelError(f"overturn_tilt_deg must be in (0, 180], got {overturn_tilt_deg!r}")
    if not (math.isfinite(spread_limit) and 0.0 < spread_limit < 1.0):
        raise DamageModelError(f"spread_limit must be in (0, 1), got {spread_limit!r}")

    return (
        Assumption(
            key=OVERTURN_TILT_ASSUMPTION_KEY,
            label=f"{DAMAGE_RULE_LABEL_KO} — 뒤집힘 판정 각도 (+Z 기준, rad)",
            value=Quantity(
                value=math.radians(float(overturn_tilt_deg)),
                unit=Unit.RAD,
                badge=Badge.DEFAULT,
                source=_DEFAULT_RULE_SOURCE,
            ),
            distribution=FixedDistribution(kind="fixed"),
            confidence=Confidence.LOW,
            editable=True,
        ),
        Assumption(
            key=TIMESTEP_SPREAD_ASSUMPTION_KEY,
            label=f"{DAMAGE_RULE_LABEL_KO} — 시간 간격(1, 1/2, 1/4) 창 평균 하중 허용 차 [제안]",
            value=Quantity(
                value=float(spread_limit),
                unit=Unit.ONE,
                badge=Badge.DEFAULT,
                source=Source(
                    ref=(
                        "CB-05b / X-10 proposed timestep convergence limit (10%): maximum relative spread "
                        "of window-averaged joint break load across dt, dt/2, dt/4 runs [제안]"
                    ),
                    locator="docs/architecture/break-threshold.md",
                ),
            ),
            distribution=FixedDistribution(kind="fixed"),
            confidence=Confidence.LOW,
            editable=False,
        ),
    )


def build_damage_window_assumption(window_s: float = DEFAULT_DAMAGE_WINDOW_S) -> Assumption:
    """Return the `BREAK_LOAD_WINDOW` assumption row (`Badge.DEFAULT`, `editable=False`, `window_s > MAX_TIMESTEP_S`)."""
    _validate_window_and_timestep(window_s, MAX_TIMESTEP_S)
    if abs(window_s - BREAK_LOAD_WINDOW.value.value) <= 1e-12:
        return BREAK_LOAD_WINDOW
    return Assumption(
        key=BREAK_LOAD_WINDOW_KEY,
        label=f"{DAMAGE_RULE_LABEL_KO} — 파단 하중 평균 창",
        value=Quantity(
            value=float(window_s),
            unit=Unit.S,
            badge=Badge.DEFAULT,
            source=Source(
                ref=(
                    f"CB-05b fixed physical load averaging window ({window_s:g} s > MAX_TIMESTEP_S={MAX_TIMESTEP_S:g} s): "
                    "window impulse [N*s] / window length [s] = mean constraint force [N] (badge: 기본값)"
                ),
                locator="docs/architecture/break-threshold.md",
            ),
        ),
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.LOW,
        editable=False,
    )


def build_damage_assumption_table(
    *,
    window_s: float = DEFAULT_DAMAGE_WINDOW_S,
    overturn_tilt_deg: float = DEFAULT_OVERTURN_TILT_DEG,
) -> AssumptionTable:
    """Build project-level `AssumptionTable` for CB-05b damage rules."""
    return AssumptionTable(
        assumptions=build_damage_assumptions(
            window_s=window_s,
            overturn_tilt_deg=overturn_tilt_deg,
        )
    )


def build_damage_verdict_assumption_table(
    project: Project,
    *,
    window_s: float = DEFAULT_DAMAGE_WINDOW_S,
    overturn_tilt_deg: float = DEFAULT_OVERTURN_TILT_DEG,
) -> VerdictAssumptionTable:
    """Compose a read-only `VerdictAssumptionTable` guaranteed to expose `break_load_window` (`기본값`) and planet rows."""
    existing_proj_keys = {a.key for a in project.assumptions.assumptions}
    extra_proj = tuple(
        row
        for row in build_damage_assumptions(window_s=window_s, overturn_tilt_deg=overturn_tilt_deg)
        if row.key not in existing_proj_keys
    )
    merged_table = (
        AssumptionTable(assumptions=(*project.assumptions.assumptions, *extra_proj))
        if extra_proj
        else project.assumptions
    )
    body = load_body(project.world.planet)
    base = verdict_assumption_table(merged_table, body, project.design)
    engine_keys = {a.key for a in base.engine_rows}
    if BREAK_LOAD_WINDOW_KEY in engine_keys:
        return base
    return VerdictAssumptionTable(
        planet=base.planet,
        planet_rows=base.planet_rows,
        engine_rows=(*base.engine_rows, build_damage_window_assumption(window_s)),
        project=base.project,
    )


# ---------------------------------------------------------------------------
# Pure force-only impact damage evaluation (`evaluate_impact_damage`)
# ---------------------------------------------------------------------------


def evaluate_impact_damage(
    *,
    joint_id: str,
    body_id: str,
    window_load: Quantity,
    break_threshold: Quantity | ArmorThresholdSummary | CriticalLoad,
    faction: PlayerSlot = PlayerSlot.P1,
    window_s: float = DEFAULT_DAMAGE_WINDOW_S,
    timestep_s: float = MAX_TIMESTEP_S,
    dependent_subsystems: Sequence[SubsystemSpec] = (),
) -> ImpactDamageEvaluation:
    """Evaluate whether a window-averaged constraint force [N] breaks a joint/armor mount.

    Enforces all CB-05b DoD items 1–3:
    1. Force-only comparison (`Unit.N`): passing impulse (`Unit.N_S`) or energy (`Unit.J`) raises
       `DamageModelError`.
    2. `window_s` must strictly exceed `MAX_TIMESTEP_S` (0.002 s) and `timestep_s`.
    3. Break criterion matches X-04b `BreakWatch` exactly: `breaks = window_load.value > threshold_n`.
    4. Propagates function loss to every subsystem in `dependent_subsystems` whose `mount_joint_id`
       or `ancestor_joint_ids` includes `joint_id`, collecting all disabled actuators.
    """
    _assert_safe_text(joint_id, body_id)
    _validate_window_and_timestep(window_s, timestep_s)
    load_n = _validate_force_quantity(window_load, label="window_load")

    extra_labels: list[str] = []
    if isinstance(break_threshold, ArmorThresholdSummary):
        thresh_q = break_threshold.break_threshold
        extra_labels.append(ARMOR_RULE_LABEL_KO)
        extra_labels.extend(break_threshold.x04a_labels)
    elif isinstance(break_threshold, CriticalLoad):
        thresh_q = break_threshold.quantity
        extra_labels.extend(break_threshold.labels)
    else:
        thresh_q = break_threshold

    thresh_n = _validate_force_quantity(thresh_q, label="break_threshold")
    if thresh_n <= 0.0:
        raise DamageModelError(f"break_threshold must be strictly positive [N], got {thresh_n}")

    ratio = load_n / thresh_n
    margin_n = thresh_n - load_n
    breaks = load_n > thresh_n
    overshoot = max(0.0, (load_n - thresh_n) / thresh_n) if breaks else 0.0
    within_spread = (not breaks) or (overshoot <= DAMAGE_TIMESTEP_SPREAD_LIMIT)

    disabled_subs: list[str] = []
    disabled_acts: list[str] = []
    if breaks:
        for sub in dependent_subsystems:
            if sub.faction is faction and (
                sub.mount_joint_id == joint_id or joint_id in sub.ancestor_joint_ids
            ):
                disabled_subs.append(sub.id)
                disabled_acts.extend(sub.actuator_ids)
        status = SubsystemStatus.DISABLED
    elif ratio >= 0.5:
        status = SubsystemStatus.DEGRADED
    else:
        status = SubsystemStatus.OPERATIONAL

    labels = (
        DAMAGE_RULE_LABEL_KO,
        DAMAGE_SIMPLIFIED_MODEL_LABEL,
        DAMAGE_SAFETY_LABEL_KO,
        DAMAGE_WINDOW_RULE_LABEL_KO,
        *dict.fromkeys(extra_labels),
    )

    return ImpactDamageEvaluation(
        joint_id=joint_id,
        body_id=body_id,
        faction=faction,
        window_load=window_load,
        break_threshold=thresh_q,
        window_s=window_s,
        load_ratio=ratio,
        margin_n=margin_n,
        breaks=breaks,
        resulting_status=status,
        disabled_subsystems=tuple(sorted(set(disabled_subs))),
        disabled_actuators=tuple(sorted(set(disabled_acts))),
        overshoot_fraction=overshoot,
        within_spread_limit=within_spread,
        labels=labels,
    )


# ---------------------------------------------------------------------------
# Stateful `DamageModel` tracker (detachment, function loss, KO propagation)
# ---------------------------------------------------------------------------


def _tilt_deg_from_quat_wxyz(w: float, x: float, y: float, z: float) -> float:
    """Angle [deg] between body +Z axis and world +Z axis from unit quaternion `(w, x, y, z)`."""
    # Third column z-component of rotation matrix R(q): R_22 = 1 - 2*(x^2 + y^2)
    n2 = w * w + x * x + y * y + z * z
    if n2 <= 0.0 or not math.isfinite(n2):
        return 0.0
    r22 = 1.0 - 2.0 * (x * x + y * y) / n2
    clamped = max(-1.0, min(1.0, r22))
    return math.degrees(math.acos(clamped))


class DamageModel:
    """Deterministic runtime damage, joint detachment, and subsystem function-loss tracker (CB-05b).

    Responsibilities:
    - Holds registered subsystems (`SubsystemSpec`) and per-joint force thresholds [N].
    - Updates peak window-averaged constraint loads [N] (refusing impulse/energy units).
    - On joint break (`record_joint_break`), deterministically marks the broken joint, disables
      every subsystem attached via that joint or any descendant in its detached subtree, removes
      their actuators from the allowed control set (`is_actuator_enabled` / `filter_control_commands`),
      checks faction-level mobility KO (`mobility_ko`) and firepower KO (`firepower_ko`), and
      appends an immutable timestamped `DamageEvent`.
    - Tracks chassis upright orientation (`observe_chassis_orientation`) and records `OVERTURNED`
      when chassis tilt exceeds `overturn_tilt_deg`.
    - Evaluates J-02a-format `FactionLossGoal` conditions (`evaluate_loss_goal`).
    """

    def __init__(
        self,
        subsystems: Sequence[SubsystemSpec],
        *,
        joint_thresholds_n: Mapping[str, float] | None = None,
        window_s: float = DEFAULT_DAMAGE_WINDOW_S,
        timestep_s: float = MAX_TIMESTEP_S,
        overturn_tilt_deg: float = DEFAULT_OVERTURN_TILT_DEG,
    ) -> None:
        _validate_window_and_timestep(window_s, timestep_s)
        if not (math.isfinite(overturn_tilt_deg) and 0.0 < overturn_tilt_deg <= 180.0):
            raise DamageModelError(f"overturn_tilt_deg must be in (0, 180], got {overturn_tilt_deg!r}")

        self.window_s = float(window_s)
        self.timestep_s = float(timestep_s)
        self.overturn_tilt_deg = float(overturn_tilt_deg)

        seen_ids: set[str] = set()
        ordered_subs: list[SubsystemSpec] = []
        for sub in sorted(subsystems, key=lambda s: (s.faction.value, s.id)):
            if sub.id in seen_ids:
                raise DamageModelError(f"duplicate subsystem id {sub.id!r}")
            seen_ids.add(sub.id)
            ordered_subs.append(sub)

        self._specs: dict[str, SubsystemSpec] = {s.id: s for s in ordered_subs}
        self._thresholds: dict[str, float] = {}
        if joint_thresholds_n:
            for jid, val in joint_thresholds_n.items():
                _assert_safe_text(jid)
                if not (math.isfinite(val) and val > 0.0):
                    raise DamageModelError(f"joint {jid!r} threshold must be positive finite [N], got {val!r}")
                self._thresholds[jid] = float(val)

        # Initialize immutable health states
        self._states: dict[str, SubsystemHealthState] = {}
        for sub in ordered_subs:
            thresh = self._thresholds.get(sub.mount_joint_id) if sub.mount_joint_id else None
            self._states[sub.id] = SubsystemHealthState(
                subsystem_id=sub.id,
                faction=sub.faction,
                kind=sub.kind,
                body_id=sub.body_id,
                status=SubsystemStatus.OPERATIONAL,
                functional=True,
                detached=False,
                threshold_n=thresh,
            )

        self._broken_joints: dict[tuple[PlayerSlot, str], tuple[int, float, float, float]] = {}
        self._disabled_actuators: set[tuple[PlayerSlot, str]] = set()
        self._disabled_launchers: set[tuple[PlayerSlot, str]] = set()
        self._events: list[DamageEvent] = []
        self._mobility_ko_at: dict[PlayerSlot, tuple[int, float]] = {}
        self._firepower_ko_at: dict[PlayerSlot, tuple[int, float]] = {}
        self._overturned_at: dict[PlayerSlot, tuple[int, float, float]] = {}
        self._max_tilt_deg: dict[PlayerSlot, float] = {PlayerSlot.P1: 0.0, PlayerSlot.P2: 0.0}
        self._peak_joint_load: dict[tuple[PlayerSlot, str], float] = {}

    @property
    def events(self) -> tuple[DamageEvent, ...]:
        """Chronological deterministic log of all recorded `DamageEvent`s."""
        return tuple(self._events)

    @property
    def subsystems(self) -> tuple[SubsystemSpec, ...]:
        return tuple(self._specs.values())

    def subsystem_state(self, subsystem_id: str) -> SubsystemHealthState:
        if subsystem_id not in self._states:
            raise DamageModelError(f"unknown subsystem_id {subsystem_id!r}")
        return self._states[subsystem_id]

    def faction_subsystems(
        self,
        faction: PlayerSlot,
        kind: SubsystemKind | None = None,
    ) -> tuple[SubsystemHealthState, ...]:
        return tuple(
            st
            for st in self._states.values()
            if st.faction is faction and (kind is None or st.kind is kind)
        )

    def broken_joints(self, faction: PlayerSlot | None = None) -> tuple[str, ...]:
        items = [
            jid
            for (fac, jid) in self._broken_joints
            if faction is None or fac is faction
        ]
        return tuple(sorted(items))

    def is_actuator_enabled(self, faction: PlayerSlot, actuator_id: str) -> bool:
        """Return False if any broken/detached subsystem disabled `actuator_id` for `faction`."""
        return (faction, actuator_id) not in self._disabled_actuators

    def is_launcher_enabled(self, faction: PlayerSlot, launcher_id: str) -> bool:
        """Return False if the launcher's mount or supporting structure broke/detached."""
        return (faction, launcher_id) not in self._disabled_launchers

    def filter_control_commands(
        self,
        faction: PlayerSlot,
        commands: Mapping[str, float],
    ) -> dict[str, float]:
        """Zero out control commands targeting actuators whose driving subsystem has broken off.

        Enforces CB-05b DoD item 3: once a drive/actuated component detaches, its actuator output
        is strictly 0.0 so the detached function ceases immediately.
        """
        return {
            ch: (float(val) if self.is_actuator_enabled(faction, ch) else 0.0)
            for ch, val in commands.items()
        }

    def observe_joint_load(
        self,
        *,
        faction: PlayerSlot,
        joint_id: str,
        window_load: Quantity,
    ) -> None:
        """Record a non-breaking window-averaged constraint load [N] observation for health tracking."""
        load_n = _validate_force_quantity(window_load, label=f"joint {joint_id!r} window_load")
        key = (faction, joint_id)
        prev = self._peak_joint_load.get(key, 0.0)
        if load_n > prev:
            self._peak_joint_load[key] = load_n

        for sub_id, spec in self._specs.items():
            if spec.faction is not faction or spec.mount_joint_id != joint_id:
                continue
            cur = self._states[sub_id]
            if cur.detached:
                continue
            peak = max(cur.peak_window_load_n, load_n)
            thresh = cur.threshold_n or self._thresholds.get(joint_id)
            ratio = (peak / thresh) if thresh else cur.max_load_ratio
            new_status = SubsystemStatus.DEGRADED if (thresh and ratio >= 0.5) else cur.status
            self._states[sub_id] = cur.model_copy(
                update={
                    "peak_window_load_n": peak,
                    "threshold_n": thresh,
                    "max_load_ratio": ratio,
                    "status": new_status,
                }
            )

    def record_joint_break(
        self,
        *,
        tick: int,
        sim_time_s: float,
        faction: PlayerSlot,
        joint_id: str,
        body_id: str,
        window_load: Quantity,
        break_threshold: Quantity,
        attacker: PlayerSlot | None = None,
    ) -> DamageEvent:
        """Record a joint break (`window_load [N] > break_threshold [N]`) and propagate function loss.

        - Rejects non-force units (`Unit.N_S`, `Unit.J`) via `_validate_force_quantity`.
        - Disables every subsystem of `faction` whose `mount_joint_id == joint_id` or whose
          `ancestor_joint_ids` includes `joint_id`, plus any subsystem residing on `body_id`.
        - Checks whether `faction` has now lost all drive subsystems (`MOBILITY_LOSS`) or all
          launcher subsystems (`FIREPOWER_LOSS`).
        """
        _assert_safe_text(joint_id, body_id)
        load_n = _validate_force_quantity(window_load, label="window_load")
        thresh_n = _validate_force_quantity(break_threshold, label="break_threshold")
        if thresh_n <= 0.0:
            raise DamageModelError(f"break_threshold must be > 0 N, got {thresh_n}")
        if not (load_n > thresh_n):
            raise DamageModelError(
                f"joint {joint_id!r} cannot break when window_load ({load_n} N) <= break_threshold ({thresh_n} N)"
            )
        if not (math.isfinite(sim_time_s) and sim_time_s >= 0.0):
            raise DamageModelError(f"sim_time_s must be finite and >= 0, got {sim_time_s!r}")

        key = (faction, joint_id)
        if key in self._broken_joints:
            raise DamageModelError(f"joint {joint_id!r} of faction {faction.value!r} was already recorded as broken")
        self._broken_joints[key] = (tick, float(sim_time_s), load_n, thresh_n)
        self._peak_joint_load[key] = max(self._peak_joint_load.get(key, 0.0), load_n)

        disabled_subs: list[str] = []
        disabled_acts: list[str] = []
        ratio = load_n / thresh_n

        for sub_id, spec in self._specs.items():
            if spec.faction is not faction:
                continue
            affected = (
                spec.mount_joint_id == joint_id
                or joint_id in spec.ancestor_joint_ids
                or spec.body_id == body_id
            )
            if not affected:
                continue
            cur = self._states[sub_id]
            if cur.detached:
                continue
            cause_text = (
                f"결합부 {joint_id} 파단(창 평균 하중 {load_n:.3g} N > 임계 {thresh_n:.3g} N)으로 기능 상실"
            )
            sub_acts = tuple(sorted(set(spec.actuator_ids)))
            for act in sub_acts:
                self._disabled_actuators.add((faction, act))
            if spec.launcher_id is not None:
                self._disabled_launchers.add((faction, spec.launcher_id))
            self._states[sub_id] = cur.model_copy(
                update={
                    "status": SubsystemStatus.DISABLED,
                    "functional": False,
                    "detached": True,
                    "broken_joint_id": joint_id,
                    "disabled_at_tick": tick,
                    "disabled_at_time_s": float(sim_time_s),
                    "peak_window_load_n": max(cur.peak_window_load_n, load_n),
                    "threshold_n": thresh_n,
                    "max_load_ratio": max(cur.max_load_ratio, ratio),
                    "disabled_actuators": sub_acts,
                    "disabled_reason": cause_text,
                }
            )
            disabled_subs.append(sub_id)
            disabled_acts.extend(sub_acts)

        # Check faction-level KO propagation
        triggered_kos: list[FunctionLossKind] = []
        drives = self.faction_subsystems(faction, SubsystemKind.DRIVE)
        if drives and all(not d.functional for d in drives) and faction not in self._mobility_ko_at:
            self._mobility_ko_at[faction] = (tick, float(sim_time_s))
            triggered_kos.append(FunctionLossKind.MOBILITY_LOSS)

        launchers = self.faction_subsystems(faction, SubsystemKind.LAUNCHER)
        if launchers and all(not lc.functional for lc in launchers) and faction not in self._firepower_ko_at:
            self._firepower_ko_at[faction] = (tick, float(sim_time_s))
            triggered_kos.append(FunctionLossKind.FIREPOWER_LOSS)

        ko_note = f"; 진영 기능 상실={','.join(k.value for k in triggered_kos)}" if triggered_kos else ""
        note = (
            f"결합부 {joint_id} 파단(창 평균 구속력 {load_n:.4g} N > 임계 {thresh_n:.4g} N, "
            f"창 {self.window_s:g} s){ko_note}"
        )

        event = DamageEvent(
            sequence=len(self._events) + 1,
            tick=tick,
            sim_time_s=float(sim_time_s),
            faction=faction,
            attacker=attacker,
            cause=DamageCause.OVER_THRESHOLD,
            joint_id=joint_id,
            body_id=body_id,
            window_load=window_load,
            break_threshold=break_threshold,
            load_ratio=ratio,
            window_s=self.window_s,
            disabled_subsystems=tuple(sorted(set(disabled_subs))),
            disabled_actuators=tuple(sorted(set(disabled_acts))),
            triggered_kos=tuple(triggered_kos),
            note_ko=note,
        )
        self._events.append(event)
        return event

    def observe_chassis_orientation(
        self,
        *,
        tick: int,
        sim_time_s: float,
        faction: PlayerSlot,
        chassis_body_id: str,
        quat_wxyz: tuple[float, float, float, float],
    ) -> DamageEvent | None:
        """Check chassis tilt relative to +Z upright; emit an `OVERTURNED` event on first crossing."""
        tilt_deg = _tilt_deg_from_quat_wxyz(*quat_wxyz)
        if tilt_deg > self._max_tilt_deg[faction]:
            self._max_tilt_deg[faction] = tilt_deg
        if tilt_deg > self.overturn_tilt_deg and faction not in self._overturned_at:
            self._overturned_at[faction] = (tick, float(sim_time_s), tilt_deg)
            event = DamageEvent(
                sequence=len(self._events) + 1,
                tick=tick,
                sim_time_s=float(sim_time_s),
                faction=faction,
                attacker=None,
                cause=DamageCause.OVERTURNED,
                joint_id=None,
                body_id=chassis_body_id,
                window_load=None,
                break_threshold=None,
                load_ratio=None,
                window_s=self.window_s,
                disabled_subsystems=(),
                disabled_actuators=(),
                triggered_kos=(FunctionLossKind.OVERTURN,),
                note_ko=(
                    f"차체 {chassis_body_id} 뒤집힘: 기울기 {tilt_deg:.1f}° > "
                    f"임계 {self.overturn_tilt_deg:.1f}° (기본값)"
                ),
            )
            self._events.append(event)
            return event
        return None

    def faction_summary(self, faction: PlayerSlot) -> FactionDamageSummary:
        """Build an immutable `FactionDamageSummary` for `faction`."""
        subs = self.faction_subsystems(faction)
        disabled_subs = tuple(sorted(s.subsystem_id for s in subs if not s.functional))
        all_acts = {a for spec in self._specs.values() if spec.faction is faction for a in spec.actuator_ids}
        dis_acts = {a for (fac, a) in self._disabled_actuators if fac is faction}
        act_acts = all_acts - dis_acts
        mob_ko = faction in self._mobility_ko_at
        fp_ko = faction in self._firepower_ko_at
        overturned = faction in self._overturned_at
        losses: list[FunctionLossKind] = []
        if mob_ko:
            losses.append(FunctionLossKind.MOBILITY_LOSS)
        if fp_ko:
            losses.append(FunctionLossKind.FIREPOWER_LOSS)
        if overturned:
            losses.append(FunctionLossKind.OVERTURN)
        return FactionDamageSummary(
            faction=faction,
            subsystems=subs,
            broken_joints=self.broken_joints(faction),
            disabled_subsystems=disabled_subs,
            disabled_actuators=tuple(sorted(dis_acts)),
            active_actuators=tuple(sorted(act_acts)),
            mobility_ko=mob_ko,
            firepower_ko=fp_ko,
            overturned=overturned,
            max_chassis_tilt_deg=self._max_tilt_deg[faction],
            function_losses=tuple(losses),
        )

    def evaluate_loss_goal(
        self,
        goal: FactionLossGoal,
        *,
        run_id: str,
        completed: bool,
        end_tick_num: int,
        end_time_s: float,
        sample_interval_s: float | None = None,
    ) -> FactionLossGoalResult:
        """Evaluate J-02a-format faction function-loss conditions on the recorded damage timeline."""
        interval = self.timestep_s if sample_interval_s is None else float(sample_interval_s)
        results: list[DamageConditionResult] = []
        for cond in goal.conditions:
            results.append(self._eval_condition(cond, completed=completed, end_tick_num=end_tick_num, end_time_s=end_time_s))

        statuses = [r.status for r in results]
        if goal.require_all:
            # J-02a Goal AND semantics
            if all(s is ConditionStatus.MET for s in statuses):
                overall = ConditionStatus.MET
                decided_tick = max((r.tick for r in results if r.tick is not None), default=end_tick_num)
                decided_time = max((r.time_s for r in results if r.time_s is not None), default=end_time_s)
            elif any(s is ConditionStatus.FAILED for s in statuses):
                overall = ConditionStatus.FAILED
                failed = [r for r in results if r.status is ConditionStatus.FAILED and r.tick is not None]
                first = min(failed, key=lambda r: r.tick)  # type: ignore[arg-type]
                decided_tick, decided_time = first.tick, first.time_s
            else:
                overall = ConditionStatus.UNDETERMINED
                decided_tick, decided_time = None, None
        else:
            # KO OR semantics: any function-loss condition met means the faction suffered function loss
            met = [r for r in results if r.status is ConditionStatus.MET and r.tick is not None]
            if met:
                overall = ConditionStatus.MET
                first = min(met, key=lambda r: r.tick)  # type: ignore[arg-type]
                decided_tick, decided_time = first.tick, first.time_s
            elif all(s is ConditionStatus.FAILED for s in statuses):
                overall = ConditionStatus.FAILED
                decided_tick, decided_time = end_tick_num, end_time_s
            else:
                overall = ConditionStatus.UNDETERMINED
                decided_tick, decided_time = None, None

        labels = (
            DAMAGE_RULE_LABEL_KO,
            DAMAGE_SIMPLIFIED_MODEL_LABEL,
            DAMAGE_SAFETY_LABEL_KO,
            DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL,
            DAMAGE_WINDOW_RULE_LABEL_KO,
        )
        return FactionLossGoalResult(
            run_id=run_id,
            badge="sim",
            status=overall,
            tick=decided_tick,
            time_s=decided_time,
            sample_interval_s=interval,
            conditions=tuple(results),
            labels=labels,
        )

    def _eval_condition(
        self,
        cond: FactionLossCondition,
        *,
        completed: bool,
        end_tick_num: int,
        end_time_s: float,
    ) -> DamageConditionResult:
        if isinstance(cond, MobilityLossCondition):
            drives = self.faction_subsystems(cond.faction, SubsystemKind.DRIVE)
            if cond.required_drive_subsystems:
                req = set(cond.required_drive_subsystems)
                drives = tuple(d for d in drives if d.subsystem_id in req)
            total = len(drives)
            disabled = [d for d in drives if not d.functional]
            if total == 0:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.UNDETERMINED,
                    tick=None,
                    time_s=None,
                    measured={"total_drives_count": 0.0, "disabled_drives_count": 0.0},
                    reason=f"{cond.faction.value} 진영에 등록된 구동 부품이 없어 이동 불가를 판단할 수 없다",
                )
            if len(disabled) == total:
                last = max(disabled, key=lambda d: (d.disabled_at_tick or 0))
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.MET,
                    tick=last.disabled_at_tick if last.disabled_at_tick is not None else end_tick_num,
                    time_s=last.disabled_at_time_s if last.disabled_at_time_s is not None else end_time_s,
                    measured={
                        "total_drives_count": float(total),
                        "disabled_drives_count": float(len(disabled)),
                    },
                    reason=(
                        f"{cond.faction.value} 진영 구동 부품 {total}개가 모두 결합 해제되어 이동 불가 상태가 됐다"
                    ),
                )
            if completed:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.FAILED,
                    tick=end_tick_num,
                    time_s=end_time_s,
                    measured={
                        "total_drives_count": float(total),
                        "disabled_drives_count": float(len(disabled)),
                    },
                    reason=(
                        f"{cond.faction.value} 진영 구동 부품 {total - len(disabled)}/{total}개가 작동 상태로 남아 이동 가능하다"
                    ),
                )
            return DamageConditionResult(
                id=cond.id,
                kind=cond.kind,
                faction=cond.faction,
                status=ConditionStatus.UNDETERMINED,
                tick=None,
                time_s=None,
                measured={
                    "total_drives_count": float(total),
                    "disabled_drives_count": float(len(disabled)),
                },
                reason="실행이 끝나기 전에 멈춰 이동 불가 여부를 판단할 수 없다",
            )

        if isinstance(cond, FirepowerLossCondition):
            launchers = self.faction_subsystems(cond.faction, SubsystemKind.LAUNCHER)
            if cond.required_launcher_subsystems:
                req = set(cond.required_launcher_subsystems)
                launchers = tuple(lc for lc in launchers if lc.subsystem_id in req)
            total = len(launchers)
            disabled = [lc for lc in launchers if not lc.functional]
            if total == 0:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.UNDETERMINED,
                    tick=None,
                    time_s=None,
                    measured={"total_launchers_count": 0.0, "disabled_launchers_count": 0.0},
                    reason=f"{cond.faction.value} 진영에 등록된 발사기가 없어 발사 불가를 판단할 수 없다",
                )
            if len(disabled) == total:
                last = max(disabled, key=lambda lc: (lc.disabled_at_tick or 0))
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.MET,
                    tick=last.disabled_at_tick if last.disabled_at_tick is not None else end_tick_num,
                    time_s=last.disabled_at_time_s if last.disabled_at_time_s is not None else end_time_s,
                    measured={
                        "total_launchers_count": float(total),
                        "disabled_launchers_count": float(len(disabled)),
                    },
                    reason=(
                        f"{cond.faction.value} 진영 발사기 {total}개가 모두 결합 해제되어 발사 불가 상태가 됐다"
                    ),
                )
            if completed:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.FAILED,
                    tick=end_tick_num,
                    time_s=end_time_s,
                    measured={
                        "total_launchers_count": float(total),
                        "disabled_launchers_count": float(len(disabled)),
                    },
                    reason=(
                        f"{cond.faction.value} 진영 발사기 {total - len(disabled)}/{total}개가 작동 상태로 남아 발사 가능하다"
                    ),
                )
            return DamageConditionResult(
                id=cond.id,
                kind=cond.kind,
                faction=cond.faction,
                status=ConditionStatus.UNDETERMINED,
                tick=None,
                time_s=None,
                measured={
                    "total_launchers_count": float(total),
                    "disabled_launchers_count": float(len(disabled)),
                },
                reason="실행이 끝나기 전에 멈춰 발사 불가 여부를 판단할 수 없다",
            )

        if isinstance(cond, OverturnCondition):
            max_tilt = self._max_tilt_deg.get(cond.faction, 0.0)
            over = self._overturned_at.get(cond.faction)
            if over is not None and over[2] > cond.max_tilt_deg:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.MET,
                    tick=over[0],
                    time_s=over[1],
                    measured={
                        "max_tilt_deg": max_tilt,
                        "limit_tilt_deg": cond.max_tilt_deg,
                    },
                    reason=(
                        f"{cond.faction.value} 진영 차체 {cond.chassis_body}가 {over[2]:.1f}° 기울어 "
                        f"뒤집힘 기준({cond.max_tilt_deg:.1f}°)을 넘었다"
                    ),
                )
            if max_tilt > cond.max_tilt_deg:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.MET,
                    tick=end_tick_num,
                    time_s=end_time_s,
                    measured={
                        "max_tilt_deg": max_tilt,
                        "limit_tilt_deg": cond.max_tilt_deg,
                    },
                    reason=(
                        f"{cond.faction.value} 진영 차체 {cond.chassis_body}가 {max_tilt:.1f}° 기울어 "
                        f"뒤집힘 기준({cond.max_tilt_deg:.1f}°)을 넘었다"
                    ),
                )
            if completed:
                return DamageConditionResult(
                    id=cond.id,
                    kind=cond.kind,
                    faction=cond.faction,
                    status=ConditionStatus.FAILED,
                    tick=end_tick_num,
                    time_s=end_time_s,
                    measured={
                        "max_tilt_deg": max_tilt,
                        "limit_tilt_deg": cond.max_tilt_deg,
                    },
                    reason=(
                        f"{cond.faction.value} 진영 차체 {cond.chassis_body} 최대 기울기 {max_tilt:.1f}°가 "
                        f"기준 {cond.max_tilt_deg:.1f}° 이내다"
                    ),
                )
            return DamageConditionResult(
                id=cond.id,
                kind=cond.kind,
                faction=cond.faction,
                status=ConditionStatus.UNDETERMINED,
                tick=None,
                time_s=None,
                measured={
                    "max_tilt_deg": max_tilt,
                    "limit_tilt_deg": cond.max_tilt_deg,
                },
                reason="실행이 끝나기 전에 멈춰 뒤집힘 여부를 판단할 수 없다",
            )

        # FactionNoBreakCondition
        watched = set(cond.joints)
        matching = [
            (jid, rec)
            for (fac, jid), rec in self._broken_joints.items()
            if fac is cond.faction and (not watched or jid in watched)
        ]
        if matching:
            jid, (btick, btime, load_n, thresh_n) = min(matching, key=lambda item: (item[1][0], item[0]))
            return DamageConditionResult(
                id=cond.id,
                kind=cond.kind,
                faction=cond.faction,
                status=ConditionStatus.FAILED,
                tick=btick,
                time_s=btime,
                measured={"load_n": load_n, "threshold_n": thresh_n},
                reason=f"{cond.faction.value} 진영 결합부 {jid}가 파단됐다(하중 {load_n:.4g} N > 임계 {thresh_n:.4g} N)",
            )
        if completed:
            return DamageConditionResult(
                id=cond.id,
                kind=cond.kind,
                faction=cond.faction,
                status=ConditionStatus.MET,
                tick=end_tick_num,
                time_s=end_time_s,
                measured={"broken_count": 0.0},
                reason=f"{cond.faction.value} 진영의 감시 결합부가 모두 유지됐다",
            )
        return DamageConditionResult(
            id=cond.id,
            kind=cond.kind,
            faction=cond.faction,
            status=ConditionStatus.UNDETERMINED,
            tick=None,
            time_s=None,
            measured={"broken_count": 0.0},
            reason="실행이 끝나기 전에 멈춰 결합 유지 여부를 판단할 수 없다",
        )


# ---------------------------------------------------------------------------
# J-02a direct stream helper: evaluate function-loss conditions on a Run stream
# ---------------------------------------------------------------------------


def evaluate_faction_loss_from_stream(
    goal: FactionLossGoal,
    subsystems: Sequence[SubsystemSpec],
    started: RunStarted,
    frames: Sequence[Frame],
    ended: RunEnded,
    *,
    faction: PlayerSlot = PlayerSlot.P1,
    overturn_tilt_deg: float = DEFAULT_OVERTURN_TILT_DEG,
) -> FactionLossGoalResult:
    """Evaluate J-02a-format `FactionLossGoal` directly from a standard Kinetra run stream
    (`RunStarted`, `Frame`s, `RunEnded`) produced by `PreviewRun` or `PvpArenaSession`.
    """
    dm = DamageModel(
        subsystems,
        window_s=DEFAULT_DAMAGE_WINDOW_S,
        timestep_s=started.timestep_s,
        overturn_tilt_deg=overturn_tilt_deg,
    )
    chassis_bodies = {
        s.body_id: s.faction
        for s in subsystems
        if s.kind is SubsystemKind.CHASSIS
    }
    for cond in goal.conditions:
        if isinstance(cond, OverturnCondition):
            chassis_bodies.setdefault(cond.chassis_body, cond.faction)

    joint_to_body = {
        s.mount_joint_id: s.body_id
        for s in subsystems
        if s.mount_joint_id is not None
    }

    last_tick = 0
    last_time_s = 0.0
    for frame in frames:
        last_tick = frame.tick
        last_time_s = frame.sim_time_s
        for ev in frame.events:
            if isinstance(ev, BreakEvent):
                body_id = joint_to_body.get(ev.joint, ev.joint)
                ev_time = ev.tick * started.timestep_s
                dm.record_joint_break(
                    tick=ev.tick,
                    sim_time_s=ev_time,
                    faction=faction,
                    joint_id=ev.joint,
                    body_id=body_id,
                    window_load=Quantity(
                        value=ev.load.value,
                        unit=Unit.N,
                        badge=Badge.SIM,
                        source=Source(ref="Run stream BreakEvent window load [N]"),
                    ),
                    break_threshold=Quantity(
                        value=ev.threshold.value,
                        unit=Unit.N,
                        badge=Badge.ESTIMATE,
                        source=Source(ref="Run stream BreakEvent X-04a threshold [N]"),
                    ),
                )
        for body in frame.bodies:
            if body.id in chassis_bodies:
                q = body.pose.orientation
                dm.observe_chassis_orientation(
                    tick=frame.tick,
                    sim_time_s=frame.sim_time_s,
                    faction=chassis_bodies[body.id],
                    chassis_body_id=body.id,
                    quat_wxyz=(q.w, q.x, q.y, q.z),
                )

    completed = isinstance(ended.end, RunCompleted)
    return dm.evaluate_loss_goal(
        goal,
        run_id=started.run_id,
        completed=completed,
        end_tick_num=last_tick,
        end_time_s=last_time_s,
        sample_interval_s=started.timestep_s * started.frame_every_ticks,
    )


# ---------------------------------------------------------------------------
# Real MuJoCo multi-joint impact & function-loss simulation harness (DoD 4 & 5)
# ---------------------------------------------------------------------------


class ImpactJointConfig(_Strict):
    """Configuration for one breakable structural joint in a multi-joint MuJoCo impact scene."""

    joint_id: _Id
    body_id: _Id
    subsystem_id: _Id
    subsystem_kind: SubsystemKind
    mass_kg: _Positive
    size_xyz_m: tuple[_Positive, _Positive, _Positive]
    offset_xyz_m: tuple[_Finite, _Finite, _Finite]
    threshold_n: _Positive
    actuator_ids: tuple[_Id, ...] = ()
    launcher_id: _Id | None = None
    hinge_axis: tuple[_Finite, _Finite, _Finite] | None = None
    motor_torque_n_m: _NonNegative = 0.0
    """Optional drive motor torque [N*m] applied while this joint is intact (stops immediately on break)."""

    @model_validator(mode="after")
    def _safe(self) -> "ImpactJointConfig":
        _assert_safe_text(self.joint_id, self.body_id, self.subsystem_id, self.launcher_id or "")
        for a in self.actuator_ids:
            _assert_safe_text(a)
        if self.hinge_axis is not None:
            norm = math.sqrt(sum(c * c for c in self.hinge_axis))
            if norm < 1e-6:
                raise ValueError("hinge_axis must be non-zero")
        return self


class ImpactSceneSpec(_Strict):
    """Abstract rigid-body impact scene specification for deterministic MuJoCo damage runs.

    Consists of:
    - A target assembly (chassis + attached breakable subsystems: drive wheel/arm, launcher mount,
      armor/shield mount) standing in zero-gravity inertial space or on a planet whose gravity is
      read strictly from `kinetra_core.load_body(planet)`.
    - An abstract rigid sphere impactor launched at initial velocity `(impact_speed_m_s, 0, 0)`
      striking one designated target subsystem at a controlled aim point.
    - Every breakable joint is monitored by a fixed-window (`BREAK_LOAD_WINDOW` = 0.02 s) constraint
      force average matching X-04b / X-10 `BreakWatch`.
    """

    scene_id: _Id = "impact-damage-scene"
    faction: PlayerSlot = PlayerSlot.P2
    attacker: PlayerSlot = PlayerSlot.P1
    planet: str | None = None
    """`None` = zero-gravity inertial space (`0 0 0`); otherwise loaded via `kinetra_core.load_body(planet)`."""

    chassis_body_id: _Id = "target-chassis"
    chassis_mass_kg: _Positive = 80.0
    chassis_size_xyz_m: tuple[_Positive, _Positive, _Positive] = (0.60, 0.50, 0.30)
    chassis_anchored: bool = True
    """If True, chassis is rigidly anchored to worldframe so impact transfers purely across joints."""

    joints: Annotated[tuple[ImpactJointConfig, ...], Field(min_length=1)]
    impactor_mass_kg: _Positive = 1.0
    impactor_radius_m: _Positive = DEFAULT_SPHERE_RADIUS_M
    impact_speed_m_s: _Positive = 20.0
    impactor_aim_yz_m: tuple[_Finite, _Finite] = (0.0, 0.0)
    impactor_clearance_m: _Positive = 0.04
    contact_regime: ContactRegime = ContactRegime.KINETRA_DEFAULT
    window_s: _Positive = DEFAULT_DAMAGE_WINDOW_S
    duration_s: _Positive = 0.12
    overturn_tilt_deg: Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=180.0)] = DEFAULT_OVERTURN_TILT_DEG
    seed: _Seed = 0

    @model_validator(mode="after")
    def _validate_scene(self) -> "ImpactSceneSpec":
        _assert_safe_text(self.scene_id, self.chassis_body_id)
        if not self.window_s > MAX_TIMESTEP_S:
            raise ValueError(f"window_s ({self.window_s}) must exceed MAX_TIMESTEP_S ({MAX_TIMESTEP_S})")
        if self.impact_speed_m_s > DEFAULT_IMPACT_MAX_SPEED_M_S:
            raise ValueError(
                f"impact_speed_m_s ({self.impact_speed_m_s} m/s) exceeds CB-05a/CB-02 allowed ceiling "
                f"{DEFAULT_IMPACT_MAX_SPEED_M_S} m/s"
            )
        if self.impactor_mass_kg < DEFAULT_IMPACT_MIN_MASS_KG:
            raise ValueError(
                f"impactor_mass_kg ({self.impactor_mass_kg} kg) is below allowed minimum "
                f"{DEFAULT_IMPACT_MIN_MASS_KG} kg"
            )
        jids = [j.joint_id for j in self.joints]
        bids = [j.body_id for j in self.joints]
        sids = [j.subsystem_id for j in self.joints]
        if len(set(jids)) != len(jids):
            raise ValueError("joint_id values must be unique")
        if len(set(bids)) != len(bids) or self.chassis_body_id in bids:
            raise ValueError("body_id values must be unique and distinct from chassis_body_id")
        if len(set(sids)) != len(sids):
            raise ValueError("subsystem_id values must be unique")
        masses = [self.chassis_mass_kg, self.impactor_mass_kg, *(j.mass_kg for j in self.joints)]
        if max(masses) / min(masses) > DEFAULT_IMPACT_MAX_MASS_RATIO:
            raise ValueError(
                f"body mass ratio {max(masses) / min(masses):.1f} exceeds X-10 limit {DEFAULT_IMPACT_MAX_MASS_RATIO:g}"
            )
        return self


class ImpactDamageRunResult(_Strict):
    """Complete deterministic outcome of running `simulate_impact_damage` in MuJoCo."""

    scene_id: _Id
    seed: _Seed
    public_timestep_s: _Positive
    substeps_per_tick: Annotated[int, Field(strict=True, ge=1)]
    internal_timestep_s: _Positive
    window_s: _Positive
    duration_s: _Positive
    broken_joints: tuple[_Id, ...]
    peak_window_loads_n: dict[str, float]
    """Per-joint maximum window-averaged constraint force [N] observed during the run."""

    break_loads_n: dict[str, float]
    """Per-broken-joint exact window-averaged constraint force [N] at the step of release."""

    events: tuple[DamageEvent, ...]
    faction_summary: FactionDamageSummary
    loss_goal_result: FactionLossGoalResult
    drive_angular_disp_before_break_rad: dict[str, float]
    drive_torque_after_break_n_m: dict[str, float]
    trajectory: TrajectoryEvidence
    platform: PlatformTag
    within_timestep_bounds: bool
    sensitivity_reasons: tuple[str, ...]
    rule_label: str = DAMAGE_RULE_LABEL_KO
    simplified_model_label: str = DAMAGE_SIMPLIFIED_MODEL_LABEL
    safety_label: str = DAMAGE_SAFETY_LABEL_KO
    not_verdict_label: str = DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL


class TimestepConvergenceCheck(_Strict):
    """CB-05b DoD item 5 verification across `dt`, `dt/2`, and `dt/4` runs."""

    scene_id: _Id
    timesteps_s: tuple[_Positive, ...]
    broken_joint_sets: tuple[tuple[_Id, ...], ...]
    same_broken_set: bool
    peak_window_loads_by_joint_n: dict[str, tuple[float, ...]]
    load_spread_by_joint: dict[str, float]
    max_relative_spread: _NonNegative
    spread_limit: _Positive
    passes_invariance: bool
    runs: tuple[ImpactDamageRunResult, ...]
    rule_label: str = DAMAGE_RULE_LABEL_KO
    safety_label: str = DAMAGE_SAFETY_LABEL_KO


def _build_impact_scene_mjcf(
    spec: ImpactSceneSpec,
    *,
    internal_dt_s: float,
    released_joints: Collection[str],
    impactor_x0_m: float,
) -> str:
    """Compile an `ImpactSceneSpec` into deterministic MJCF XML with `released_joints` freed."""
    if spec.planet is None:
        gz = 0.0
    else:
        gz = -load_body(spec.planet).gravity.value

    solref = spec.contact_regime.solref
    solimp = KINETRA_DEFAULT_SOLIMP
    condim = KINETRA_DEFAULT_CONDIM
    cx, cy, cz = (d / 2.0 for d in spec.chassis_size_xyz_m)

    released_set = set(released_joints)
    chassis_free = "" if spec.chassis_anchored else '<joint name="chassis_free" type="free"/>'

    attached_xml_parts: list[str] = []
    detached_xml_parts: list[str] = []
    actuator_xml_parts: list[str] = []

    for j in spec.joints:
        hx, hy, hz = (d / 2.0 for d in j.size_xyz_m)
        ox, oy, oz = j.offset_xyz_m
        if j.joint_id in released_set:
            detached_xml_parts.append(
                f'    <body name="{j.body_id}" pos="{ox:.12g} {oy:.12g} {oz:.12g}">\n'
                f'      <joint name="{j.body_id}__free" type="free"/>\n'
                f'      <geom name="{j.body_id}_geom" type="box" size="{hx:.12g} {hy:.12g} {hz:.12g}" '
                f'mass="{j.mass_kg:.12g}" condim="{condim}" solref="{solref}" solimp="{solimp}"/>\n'
                f'    </body>'
            )
        else:
            j_xml = ""
            if j.hinge_axis is not None:
                ax, ay, az = j.hinge_axis
                j_xml = (
                    f'        <joint name="{j.joint_id}" type="hinge" '
                    f'axis="{ax:.12g} {ay:.12g} {az:.12g}" damping="0.2"/>\n'
                )
                if j.motor_torque_n_m > 0.0:
                    actuator_xml_parts.append(
                        f'    <motor name="{j.joint_id}_motor" joint="{j.joint_id}" gear="1"/>'
                    )
            attached_xml_parts.append(
                f'      <body name="{j.body_id}" pos="{ox:.12g} {oy:.12g} {oz:.12g}">\n'
                f'{j_xml}'
                f'        <geom name="{j.body_id}_geom" type="box" size="{hx:.12g} {hy:.12g} {hz:.12g}" '
                f'mass="{j.mass_kg:.12g}" condim="{condim}" solref="{solref}" solimp="{solimp}"/>\n'
                f'      </body>'
            )

    attached_block = "\n".join(attached_xml_parts)
    detached_block = "\n".join(detached_xml_parts)
    actuators_block = (
        f"  <actuator>\n" + "\n".join(actuator_xml_parts) + "\n  </actuator>\n"
        if actuator_xml_parts
        else ""
    )

    iy, iz = spec.impactor_aim_yz_m
    return (
        f'<mujoco model="{spec.scene_id}">\n'
        f'  <option timestep="{internal_dt_s:.12g}" gravity="0 0 {gz:.12g}" integrator="Euler"/>\n'
        f'  <worldbody>\n'
        f'    <body name="impactor" pos="{impactor_x0_m:.12g} {iy:.12g} {iz:.12g}">\n'
        f'      <joint name="impactor_free" type="free"/>\n'
        f'      <geom name="impactor_geom" type="sphere" size="{spec.impactor_radius_m:.12g}" '
        f'mass="{spec.impactor_mass_kg:.12g}" condim="{condim}" solref="{solref}" solimp="{solimp}"/>\n'
        f'    </body>\n'
        f'    <body name="{spec.chassis_body_id}" pos="0 0 0">\n'
        f'      {chassis_free}\n'
        f'      <geom name="{spec.chassis_body_id}_geom" type="box" size="{cx:.12g} {cy:.12g} {cz:.12g}" '
        f'mass="{spec.chassis_mass_kg:.12g}" condim="{condim}" solref="{solref}" solimp="{solimp}"/>\n'
        f'{attached_block}\n'
        f'    </body>\n'
        f'{detached_block}\n'
        f'  </worldbody>\n'
        f'{actuators_block}'
        f'</mujoco>\n'
    )


def _carry_impact_scene_state(
    old_model: mujoco.MjModel,
    old_data: mujoco.MjData,
    new_model: mujoco.MjModel,
) -> mujoco.MjData:
    """Carry full world pose and velocity across joint release (identical to `compiler.breaks.carry_state`)."""
    return carry_state(old_model, old_data, new_model)


def _compute_impactor_start_x(spec: ImpactSceneSpec) -> float:
    """Place impactor along `-X` ahead of the leftmost target geom with `spec.impactor_clearance_m` gap."""
    min_x = -spec.chassis_size_xyz_m[0] / 2.0
    for j in spec.joints:
        left_face = j.offset_xyz_m[0] - j.size_xyz_m[0] / 2.0
        if left_face < min_x:
            min_x = left_face
    return min_x - spec.impactor_radius_m - spec.impactor_clearance_m


def simulate_impact_damage(
    spec: ImpactSceneSpec,
    *,
    public_timestep_s: float = MAX_TIMESTEP_S,
    substeps_per_tick: int = DEFAULT_DAMAGE_SUBSTEPS_PER_TICK,
    allow_breaks: bool = True,
) -> ImpactDamageRunResult:
    """Run a real deterministic MuJoCo impact simulation with fixed-window joint breaks & function loss.

    - Uses `substeps_per_tick` (default 16, matching X-10) equal internal steps per `public_timestep_s`.
    - Computes each intact breakable joint's constraint force via `mj_rnePostConstraint` (`cfrc_int[body, 3:6]`)
      averaged over the fixed physical time window `spec.window_s` (`BREAK_LOAD_WINDOW` = 0.02 s).
    - Releases any joint whose window-averaged force [N] strictly exceeds its X-04a threshold [N]
      (`load > threshold`) at the exact internal step boundary, recompiling the MJCF with the child
      body freed and carrying full world pose & velocity via `carry_state`.
    - Immediately disables the broken subsystem's actuators (`DamageModel.filter_control_commands`) so
      motor torque drops to 0.0 after detachment.
    - Evaluates J-02a-format faction loss conditions (`mobility_loss`, `firepower_loss`, `overturn`)
      and emits a SHA-256 `TrajectoryEvidence` tagged with the H1 8-component `PlatformTag`.
    """
    _validate_window_and_timestep(spec.window_s, public_timestep_s)
    if substeps_per_tick < 1:
        raise DamageModelError(f"substeps_per_tick must be >= 1, got {substeps_per_tick}")

    internal_dt = public_timestep_s / substeps_per_tick
    impactor_x0 = _compute_impactor_start_x(spec)

    # Register chassis + all attached subsystems in DamageModel
    sub_specs: list[SubsystemSpec] = [
        SubsystemSpec(
            id=f"{spec.chassis_body_id}-hub",
            faction=spec.faction,
            kind=SubsystemKind.CHASSIS,
            body_id=spec.chassis_body_id,
        )
    ]
    thresholds: dict[str, float] = {}
    for j in spec.joints:
        sub_specs.append(
            SubsystemSpec(
                id=j.subsystem_id,
                faction=spec.faction,
                kind=j.subsystem_kind,
                body_id=j.body_id,
                mount_joint_id=j.joint_id,
                ancestor_joint_ids=(j.joint_id,),
                actuator_ids=j.actuator_ids,
                launcher_id=j.launcher_id,
            )
        )
        thresholds[j.joint_id] = j.threshold_n

    dm = DamageModel(
        sub_specs,
        joint_thresholds_n=thresholds,
        window_s=spec.window_s,
        timestep_s=public_timestep_s,
        overturn_tilt_deg=spec.overturn_tilt_deg,
    )

    released: set[str] = set()
    xml = _build_impact_scene_mjcf(
        spec,
        internal_dt_s=internal_dt,
        released_joints=released,
        impactor_x0_m=impactor_x0,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    tag = platform_tag(model, substeps_per_tick=substeps_per_tick)

    imp_dof = int(model.jnt_dofadr[model.joint("impactor_free").id])
    data.qvel[imp_dof] = spec.impact_speed_m_s
    mujoco.mj_forward(model, data)

    # Fixed-window weights identical to `kinetra_engine.compiler.breaks.BreakWatch`
    steps_exact = spec.window_s / internal_dt
    whole = round(steps_exact) if abs(steps_exact - round(steps_exact)) < 1e-9 else math.floor(steps_exact)
    weights = np.full(whole + 1, internal_dt / spec.window_s, dtype=np.float64)
    weights[whole] = max(0.0, steps_exact - whole) * internal_dt / spec.window_s

    history: dict[str, np.ndarray] = {
        j.joint_id: np.zeros((len(weights), 3), dtype=np.float64)
        for j in spec.joints
    }
    peak_loads: dict[str, float] = {j.joint_id: 0.0 for j in spec.joints}
    break_loads: dict[str, float] = {}
    drive_disp_before_break: dict[str, float] = {}
    drive_torque_after_break: dict[str, float] = {}

    ordered_joints = tuple(sorted(spec.joints, key=lambda j: j.joint_id))
    joint_by_id = {j.joint_id: j for j in ordered_joints}

    sensitivity = TimestepSensitivity(model, public_timestep_s=public_timestep_s)
    hasher = hashlib.sha256()

    def _hash_state(m: mujoco.MjModel, d: mujoco.MjData) -> None:
        mujoco.mj_kinematics(m, d)
        # Hash all body world poses in deterministic body-name order so trajectory stays comparable across releases
        for bname in ("impactor", spec.chassis_body_id, *(j.body_id for j in ordered_joints)):
            bid = mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_BODY, bname)
            hasher.update(np.asarray(d.xpos[bid], dtype="<f8").tobytes())
            hasher.update(np.asarray(d.xquat[bid], dtype="<f8").tobytes())

    _hash_state(model, data)
    n_ticks = int(round(spec.duration_s / public_timestep_s))

    def _apply_drive_motors(m: mujoco.MjModel, d: mujoco.MjData) -> None:
        if m.nu == 0:
            return
        d.ctrl[:] = 0.0
        for j in ordered_joints:
            if j.joint_id in released or j.motor_torque_n_m <= 0.0:
                continue
            raw_cmds = {aid: j.motor_torque_n_m for aid in j.actuator_ids}
            filtered = dm.filter_control_commands(spec.faction, raw_cmds)
            torque = next(iter(filtered.values()), j.motor_torque_n_m) if raw_cmds else j.motor_torque_n_m
            act_id = mujoco.mj_name2id(m, mujoco.mjtObj.mjOBJ_ACTUATOR, f"{j.joint_id}_motor")
            if act_id >= 0:
                d.ctrl[act_id] = torque

    def _record_post_break_drive_torques() -> None:
        for j in ordered_joints:
            if j.joint_id in released and j.motor_torque_n_m > 0.0:
                raw_cmds = {aid: j.motor_torque_n_m for aid in j.actuator_ids}
                filtered = dm.filter_control_commands(spec.faction, raw_cmds)
                drive_torque_after_break[j.joint_id] = (
                    sum(abs(v) for v in filtered.values()) if filtered else 0.0
                )

    for tick in range(1, n_ticks + 1):
        for _ in range(substeps_per_tick):
            _apply_drive_motors(model, data)
            mujoco.mj_step(model, data)
            mujoco.mj_rnePostConstraint(model, data)

            over: list[OverThreshold] = []
            for j in ordered_joints:
                if j.joint_id in released:
                    continue
                bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, j.body_id)
                h = history[j.joint_id]
                h[1:] = h[:-1]
                h[0] = data.cfrc_int[bid, 3:6]
                load_n = float(np.linalg.norm(weights @ h))
                if load_n > peak_loads[j.joint_id]:
                    peak_loads[j.joint_id] = load_n
                dm.observe_joint_load(
                    faction=spec.faction,
                    joint_id=j.joint_id,
                    window_load=Quantity(
                        value=load_n,
                        unit=Unit.N,
                        badge=Badge.SIM,
                        source=Source(ref="CB-05b MuJoCo fixed-window cfrc_int load [N]"),
                    ),
                )
                if allow_breaks and load_n > j.threshold_n:
                    over.append(OverThreshold(j.joint_id, j.body_id, load_n, j.threshold_n))

            if over:
                sensitivity.observe_breaks(over)
                for ev in over:
                    jcfg = joint_by_id[ev.joint]
                    if jcfg.hinge_axis is not None:
                        jid_mj = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, jcfg.joint_id)
                        if jid_mj >= 0:
                            qadr = int(model.jnt_qposadr[jid_mj])
                            drive_disp_before_break[ev.joint] = float(data.qpos[qadr])
                    released.add(ev.joint)
                    break_loads[ev.joint] = ev.load
                    dm.record_joint_break(
                        tick=tick,
                        sim_time_s=float(data.time),
                        faction=spec.faction,
                        attacker=spec.attacker,
                        joint_id=ev.joint,
                        body_id=ev.body,
                        window_load=Quantity(
                            value=ev.load,
                            unit=Unit.N,
                            badge=Badge.SIM,
                            source=Source(
                                ref=f"CB-05b MuJoCo BreakWatch window mean force [N] over W={spec.window_s:g} s"
                            ),
                        ),
                        break_threshold=Quantity(
                            value=ev.threshold,
                            unit=Unit.N,
                            badge=Badge.ESTIMATE,
                            source=Source(ref="CB-05b / X-04a joint break threshold [N]"),
                        ),
                    )
                new_xml = _build_impact_scene_mjcf(
                    spec,
                    internal_dt_s=internal_dt,
                    released_joints=released,
                    impactor_x0_m=impactor_x0,
                )
                new_model = mujoco.MjModel.from_xml_string(new_xml)
                data = _carry_impact_scene_state(model, data, new_model)
                model = new_model
                mujoco.mj_forward(model, data)
                _record_post_break_drive_torques()

            if allow_breaks and len(released) < len(ordered_joints):
                sensitivity.observe(model, data)

        # Observe chassis orientation at public tick
        chassis_bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, spec.chassis_body_id)
        cq = data.xquat[chassis_bid]
        dm.observe_chassis_orientation(
            tick=tick,
            sim_time_s=tick * public_timestep_s,
            faction=spec.faction,
            chassis_body_id=spec.chassis_body_id,
            quat_wxyz=(float(cq[0]), float(cq[1]), float(cq[2]), float(cq[3])),
        )
        _hash_state(model, data)

    # Build canonical J-02a-format faction loss goal covering mobility, firepower, and overturn
    goal_conds: list[FactionLossCondition] = [
        OverturnCondition(
            id=f"{spec.faction.value}-overturn",
            faction=spec.faction,
            chassis_body=spec.chassis_body_id,
            max_tilt_deg=spec.overturn_tilt_deg,
        )
    ]
    if any(j.subsystem_kind is SubsystemKind.DRIVE for j in spec.joints):
        goal_conds.append(MobilityLossCondition(id=f"{spec.faction.value}-mobility-loss", faction=spec.faction))
    if any(j.subsystem_kind is SubsystemKind.LAUNCHER for j in spec.joints):
        goal_conds.append(FirepowerLossCondition(id=f"{spec.faction.value}-firepower-loss", faction=spec.faction))

    loss_goal = FactionLossGoal(conditions=tuple(goal_conds), require_all=False)
    loss_result = dm.evaluate_loss_goal(
        loss_goal,
        run_id=f"{spec.scene_id}-seed-{spec.seed}",
        completed=True,
        end_tick_num=n_ticks,
        end_time_s=n_ticks * public_timestep_s,
        sample_interval_s=public_timestep_s,
    )

    trajectory = TrajectoryEvidence(hash="sha256:" + hasher.hexdigest(), platform=tag)
    reasons = tuple(sensitivity.reasons)
    return ImpactDamageRunResult(
        scene_id=spec.scene_id,
        seed=spec.seed,
        public_timestep_s=public_timestep_s,
        substeps_per_tick=substeps_per_tick,
        internal_timestep_s=internal_dt,
        window_s=spec.window_s,
        duration_s=spec.duration_s,
        broken_joints=tuple(sorted(released)),
        peak_window_loads_n=peak_loads,
        break_loads_n=break_loads,
        events=dm.events,
        faction_summary=dm.faction_summary(spec.faction),
        loss_goal_result=loss_result,
        drive_angular_disp_before_break_rad=drive_disp_before_break,
        drive_torque_after_break_n_m=drive_torque_after_break,
        trajectory=trajectory,
        platform=tag,
        within_timestep_bounds=len(reasons) == 0,
        sensitivity_reasons=reasons,
    )


def verify_damage_timestep_invariance(
    spec: ImpactSceneSpec,
    *,
    timesteps_s: Sequence[float] = (MAX_TIMESTEP_S, MAX_TIMESTEP_S / 2.0, MAX_TIMESTEP_S / 4.0),
    substeps_per_tick: int = DEFAULT_DAMAGE_SUBSTEPS_PER_TICK,
    spread_limit: float = DAMAGE_TIMESTEP_SPREAD_LIMIT,
) -> TimestepConvergenceCheck:
    """Verify CB-05b DoD item 5 across `dt`, `dt/2`, and `dt/4`:

    1. Runs the breaking variant at each timestep in `timesteps_s` and confirms the exact same set
       of joints breaks across all runs.
    2. Runs the unbreakable measurement variant (`allow_breaks=False`) at each timestep to compare
       the full peak window-averaged constraint load [N] of every joint (matching X-10 `test_break_timestep.py`),
       plus verifies that every broken joint's release load spread is within `spread_limit` (10% [제안]).
    """
    if len(timesteps_s) < 2:
        raise DamageModelError("timesteps_s must contain at least 2 timesteps for convergence comparison")
    dt_tuple = tuple(float(dt) for dt in timesteps_s)
    runs = tuple(
        simulate_impact_damage(spec, public_timestep_s=dt, substeps_per_tick=substeps_per_tick, allow_breaks=True)
        for dt in dt_tuple
    )
    measure_runs = tuple(
        simulate_impact_damage(spec, public_timestep_s=dt, substeps_per_tick=substeps_per_tick, allow_breaks=False)
        for dt in dt_tuple
    )

    broken_sets = tuple(r.broken_joints for r in runs)
    same_set = len(set(broken_sets)) == 1

    peak_by_joint: dict[str, tuple[float, ...]] = {}
    spread_by_joint: dict[str, float] = {}
    for j in sorted(spec.joints, key=lambda x: x.joint_id):
        vals = tuple(mr.peak_window_loads_n[j.joint_id] for mr in measure_runs)
        peak_by_joint[j.joint_id] = vals
        lo = min(vals)
        hi = max(vals)
        if hi <= 1e-9:
            spread_by_joint[j.joint_id] = 0.0
        elif lo <= 0.0:
            spread_by_joint[j.joint_id] = float("inf")
        else:
            spread_by_joint[j.joint_id] = (hi - lo) / lo

    # Also check release-load spread for every joint that broke in all runs
    if same_set:
        for jid in broken_sets[0]:
            bvals = tuple(r.break_loads_n[jid] for r in runs)
            blo, bhi = min(bvals), max(bvals)
            bspread = (bhi - blo) / blo if blo > 0.0 else float("inf")
            spread_by_joint[f"{jid}:release"] = bspread

    max_spread = max(spread_by_joint.values(), default=0.0)
    passes = same_set and math.isfinite(max_spread) and (max_spread <= spread_limit)

    return TimestepConvergenceCheck(
        scene_id=spec.scene_id,
        timesteps_s=dt_tuple,
        broken_joint_sets=broken_sets,
        same_broken_set=same_set,
        peak_window_loads_by_joint_n=peak_by_joint,
        load_spread_by_joint=spread_by_joint,
        max_relative_spread=max_spread if math.isfinite(max_spread) else 1e9,
        spread_limit=spread_limit,
        passes_invariance=passes,
        runs=runs,
    )


# ---------------------------------------------------------------------------
# Reference combat impact fixture builder (uses X-04a material thresholds)
# ---------------------------------------------------------------------------


def build_reference_combat_damage_scene(
    *,
    weak_material_id: str = "pom-delrin-150",
    strong_material_id: str = "steel-a36",
    impact_speed_m_s: float = 15.0,
    impactor_mass_kg: float = 2.0,
    planet: str | None = None,
    seed: int = 42,
) -> tuple[ImpactSceneSpec, dict[str, CriticalLoad]]:
    """Build a deterministic multi-joint combat damage scene with X-04a computed break thresholds.

    Three joints attached to a central target chassis:
    - `drive-mount` (`SubsystemKind.DRIVE`, motor-driven hinge): weak POM-Delrin pin positioned directly
      in the impactor path (`y = 0, z = 0`) → X-04a threshold exceeded on impact → breaks, detaches,
      disables drive actuator, triggers `MOBILITY_LOSS`.
    - `launcher-mount` (`SubsystemKind.LAUNCHER`): strong steel bracket offset laterally (`y = +0.45 m`)
      out of the impact line → stays intact, remains functional (`firepower_ko == False`).
    - `armor-mount` (`SubsystemKind.ARMOR`): strong steel mount offset laterally (`y = -0.45 m`) →
      stays intact.
    """
    catalog = load_material_catalog()
    weak_mat = catalog.get(weak_material_id).material
    strong_mat = catalog.get(strong_material_id).material

    src = Source(ref="CB-05b reference combat damage scene section dimensions (badge: 기본값)")
    # Small POM section: 0.002 m x 0.002 m = 4e-6 m^2 -> S_y(72e6 Pa) * 4e-6 = 288 N
    drive_crit = critical_load(
        weak_mat,
        Rectangle(
            width=Quantity(value=0.002, unit=Unit.M, badge=Badge.DEFAULT, source=src),
            height=Quantity(value=0.002, unit=Unit.M, badge=Badge.DEFAULT, source=src),
        ),
        LoadMode.TENSION,
    )
    # Strong steel section: 0.010 m x 0.020 m = 2e-4 m^2 -> S_y(248.2e6 Pa) * 2e-4 = 49,640 N
    strong_section = Rectangle(
        width=Quantity(value=0.020, unit=Unit.M, badge=Badge.DEFAULT, source=src),
        height=Quantity(value=0.010, unit=Unit.M, badge=Badge.DEFAULT, source=src),
    )
    launcher_crit = critical_load(strong_mat, strong_section, LoadMode.TENSION)
    armor_crit = critical_load(strong_mat, strong_section, LoadMode.TENSION)

    spec = ImpactSceneSpec(
        scene_id="cb05b-ref-impact",
        faction=PlayerSlot.P2,
        attacker=PlayerSlot.P1,
        planet=planet,
        chassis_body_id="target-chassis",
        chassis_mass_kg=80.0,
        chassis_size_xyz_m=(0.50, 0.40, 0.30),
        chassis_anchored=True,
        joints=(
            ImpactJointConfig(
                joint_id="drive-mount",
                body_id="drive-wheel",
                subsystem_id="p2-drive-main",
                subsystem_kind=SubsystemKind.DRIVE,
                mass_kg=3.0,
                size_xyz_m=(0.12, 0.24, 0.24),
                offset_xyz_m=(-0.44, 0.0, 0.0),
                threshold_n=drive_crit.value,
                actuator_ids=("drive-motor-1",),
                hinge_axis=(0.0, 1.0, 0.0),
                motor_torque_n_m=2.0,
            ),
            ImpactJointConfig(
                joint_id="launcher-mount",
                body_id="launcher-turret",
                subsystem_id="p2-launcher-main",
                subsystem_kind=SubsystemKind.LAUNCHER,
                mass_kg=5.0,
                size_xyz_m=(0.16, 0.16, 0.16),
                offset_xyz_m=(0.0, 0.45, 0.0),
                threshold_n=launcher_crit.value,
                actuator_ids=("launcher-fire-1",),
                launcher_id="kinetic-launcher-1",
            ),
            ImpactJointConfig(
                joint_id="armor-mount",
                body_id="side-armor-plate",
                subsystem_id="p2-armor-side",
                subsystem_kind=SubsystemKind.ARMOR,
                mass_kg=4.0,
                size_xyz_m=(0.20, 0.04, 0.20),
                offset_xyz_m=(0.0, -0.45, 0.0),
                threshold_n=armor_crit.value,
            ),
        ),
        impactor_mass_kg=impactor_mass_kg,
        impactor_radius_m=DEFAULT_SPHERE_RADIUS_M,
        impact_speed_m_s=impact_speed_m_s,
        impactor_aim_yz_m=(0.0, 0.0),
        impactor_clearance_m=0.04,
        contact_regime=ContactRegime.KINETRA_DEFAULT,
        window_s=DEFAULT_DAMAGE_WINDOW_S,
        duration_s=0.10,
        seed=seed,
    )
    return spec, {
        "drive-mount": drive_crit,
        "launcher-mount": launcher_crit,
        "armor-mount": armor_crit,
    }


__all__ = [
    "DAMAGE_RULE_LABEL_KO",
    "DAMAGE_SAFETY_LABEL_KO",
    "DAMAGE_SCHEMA_VERSION",
    "DAMAGE_SIMPLIFIED_MODEL_LABEL",
    "DAMAGE_SINGLE_RUN_NOT_VERDICT_LABEL",
    "DAMAGE_TIMESTEP_SPREAD_LIMIT",
    "DAMAGE_WINDOW_ASSUMPTION_KEY",
    "DAMAGE_WINDOW_RULE_LABEL_KO",
    "DEFAULT_DAMAGE_SUBSTEPS_PER_TICK",
    "DEFAULT_DAMAGE_WINDOW_S",
    "DEFAULT_IMPACT_MAX_MASS_RATIO",
    "DEFAULT_IMPACT_MAX_SPEED_M_S",
    "DEFAULT_IMPACT_MIN_MASS_KG",
    "DEFAULT_OVERTURN_TILT_DEG",
    "OVERTURN_TILT_ASSUMPTION_KEY",
    "TIMESTEP_SPREAD_ASSUMPTION_KEY",
    "ConditionStatus",
    "DamageCause",
    "DamageConditionResult",
    "DamageEvent",
    "DamageModel",
    "DamageModelError",
    "DamageSafetyError",
    "FactionDamageSummary",
    "FactionLossCondition",
    "FactionLossGoal",
    "FactionLossGoalResult",
    "FactionNoBreakCondition",
    "FirepowerLossCondition",
    "FunctionLossKind",
    "ImpactDamageEvaluation",
    "ImpactDamageRunResult",
    "ImpactJointConfig",
    "ImpactSceneSpec",
    "MobilityLossCondition",
    "OverturnCondition",
    "SubsystemHealthState",
    "SubsystemKind",
    "SubsystemSpec",
    "SubsystemStatus",
    "TimestepConvergenceCheck",
    "build_damage_assumption_table",
    "build_damage_assumptions",
    "build_damage_verdict_assumption_table",
    "build_damage_window_assumption",
    "build_reference_combat_damage_scene",
    "compute_window_mean_force",
    "evaluate_faction_loss_from_stream",
    "evaluate_impact_damage",
    "simulate_impact_damage",
    "verify_damage_timestep_invariance",
]
