"""Pre-scheduled command layer, manual-override conflict resolution, and replay bindings (CB-06c, #326).

Implements the time-indexed command scheduling and manual-vs-schedule arbitration layer on top of
`kinetra_engine.pvp.session.PvpArenaSession` and `kinetra_engine.pvp.factions.FactionController`:

- **Safety line** (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
  combat ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance,
  no auto-tracking / auto-aim / AI targeting controllers. Fired/separated free projectiles never
  receive manual or scheduled control inputs (`PROJECTILE_CONTROL_FORBIDDEN`).
- **Dual-faction control combinations**:
  - One faction under live manual piloting (`ControlMode.MANUAL` or `ControlMode.HYBRID`) against
    an opponent driven by a saved control schedule (`ControlMode.SCHEDULE`).
  - Both factions driven purely by saved control schedules (`ControlMode.SCHEDULE` vs
    `ControlMode.SCHEDULE`), suitable for deterministic comparison and multi-run verdicts (CB-06d).
  - Hybrid factions (`ControlMode.HYBRID`) running a time-indexed pre-scheduled command queue as
    baseline with live manual overrides and explicit conflict resolution.
- **Time-indexed command queue (`ScheduledCommand`, `ScheduleController`)**:
  - Stores actuation intervals `[start_s, end_s)` and one-shot separation commands (`at_s`) per
    faction, validated against the arena's owned channels and separators, with strict faction
    isolation and safety-line screening.
  - Supports importing a `kinetra_core.ControlSchedule` directly (`import_control_schedule`) and
    reflects built-in `DesignSpec.schedule` entries without duplicating native `PvpArenaSession`
    sub-tick ramp integration.
- **Conflict resolution with manual override (`ConflictPolicy`, `ConflictResolutionRecord`)**:
  - `MANUAL_OVERRIDE`: Live manual command immediately overrides an active/scheduled command on
    that `(faction, channel)` until the override is explicitly released or expires.
  - `MANUAL_OVERRIDE_HOLD`: Live manual command latches for `override_hold_ticks` (default from
    `DEFAULT_MANUAL_OVERRIDE_HOLD_S`, badge: `기본값`), suppressing conflicting scheduled commands
    during the hold window and restoring the active schedule baseline afterward.
  - `SCHEDULE_PRIORITY`: Active scheduled command retains priority on conflict; manual override
    is deferred/ignored and audited.
  - `REJECT_ON_CONFLICT`: Raises `ScheduleControlError(CONFLICT_REJECTED)` when a manual override
    collides with an active or same-tick scheduled command.
- **Deterministic replay bindings (`ScheduleReplayBinding`, `replay_scheduled_match`)**:
  - Captures immutable, SHA-256-hashed bindings of both factions' control modes, project hashes,
    spawn transforms, schedule digests, queued commands, conflict resolutions, exact server-applied
    `PvpRecordedControl` sequence, break events, winner, platform tag, and trajectory hash.
  - Replaying a `ScheduleReplayBinding` reproduces the simulation trajectory bit-for-bit on the
    same platform (`TrajectoryComparison.MATCH`, V4).
- **Single-run deterministic aim preview (`preview_scheduled_aim`, `ScheduleAimPreview`)**:
  - Runs the exact same `PvpArenaSession` physics model once for a faction's schedule and/or
    planned manual controls and returns body/projectile preview lines explicitly tagged `"1회 실행"`
    (`AIM_PREVIEW_SINGLE_RUN_LABEL`, `is_single_run=True`, `is_statistical_verdict=False`, V1).

All default numeric limits carry explicit `기본값` (`Badge.DEFAULT`) provenance; no planet gravity
or liquid density constants are hardcoded anywhere in this module.
"""

from __future__ import annotations

import hashlib
import heapq
import json
import math
import threading
from collections.abc import Callable, Iterator, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    ActuateEntry,
    ActuatorKind,
    Badge,
    ControlSchedule,
    PlatformTag,
    Project,
    SeparateEntry,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    project_hash,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.parts import PartCache

from .factions import (
    AIM_PREVIEW_SINGLE_RUN_LABEL,
    MANUAL_PILOTING_SINGLE_RUN_LABEL,
    NO_GUIDANCE_SAFETY_LABEL,
    ControlMode,
    FactionController,
)
from .models import (
    DEFAULT_SPAWN_CLEARANCE_M,
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    SINGLE_MATCH_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpControlInput,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpRecordedControl,
    PvpWinner,
    SpawnTransform,
)
from .session import PvpArenaSession, PvpTickUpdate, replay_pvp_match

# --- Labels & defaults (badge: 기본값; no planet gravity or liquid density literals) -----------------------

SCHEDULE_CONTROL_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of `ScheduleReplayBinding` and schedule-control audit payloads."""

SINGLE_RUN_PREVIEW_TAG: Literal["1회 실행"] = "1회 실행"
"""Explicit V1 single-run badge required on every aim preview trajectory."""

SCHEDULE_ONLY_DUEL_LABEL = "양 진영 사전 스케줄 실행: 1회 실행 결과 (통계적 승률 판정은 CB-06d 다회 몬테카를로가 담당)"
"""V1 disclosure attached to a single schedule-vs-schedule match run."""

DEFAULT_MAX_COMMANDS_PER_FACTION = 2048
"""Default maximum number of queued scheduled commands per faction (badge: 기본값)."""

DEFAULT_MANUAL_OVERRIDE_HOLD_S = 0.25
"""Default hold duration [s] for `ConflictPolicy.MANUAL_OVERRIDE_HOLD` before restoring schedule baseline (badge: 기본값)."""

_FORBIDDEN_SAFETY_TOKENS: tuple[str, ...] = (
    "auto_aim",
    "auto-aim",
    "autoaim",
    "auto_track",
    "auto-track",
    "autotrack",
    "homing",
    "seeker",
    "guidance",
    "warhead",
    "fuze",
    "explosive",
    "propellant_chem",
    "target_lock",
    "target-lock",
    "ai_pilot",
    "ai-pilot",
    "autopilot_aim",
)

_PROJECTILE_TARGET_TOKENS: tuple[str, ...] = (
    "projectile",
    "shell",
    "bullet",
    "slug",
    "warhead",
    "round",
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=128)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Enums & Exceptions --------------------------------------------------------------------------------------


class ScheduleControlErrorCode(StrEnum):
    """Machine-readable error codes for scheduled command queuing, conflict arbitration, and replay."""

    SAFETY_VIOLATION = "safety_violation"
    PROJECTILE_CONTROL_FORBIDDEN = "projectile_control_forbidden"
    CROSS_FACTION_FORBIDDEN = "cross_faction_forbidden"
    UNKNOWN_CHANNEL = "unknown_channel"
    UNKNOWN_SEPARATOR = "unknown_separator"
    DUPLICATE_COMMAND_ID = "duplicate_command_id"
    COMMAND_NOT_FOUND = "command_not_found"
    SCHEDULE_OVERLAP = "schedule_overlap"
    SCHEDULE_CAPACITY_EXCEEDED = "schedule_capacity_exceeded"
    SCHEDULE_ONLY_FACTION = "schedule_only_faction"
    MANUAL_ONLY_FACTION = "manual_only_faction"
    CONFLICT_REJECTED = "conflict_rejected"
    INVALID_TIME_WINDOW = "invalid_time_window"
    INVALID_CONTROL_VALUE = "invalid_control_value"
    MATCH_ALREADY_STARTED = "match_already_started"
    MATCH_FINALIZED = "match_finalized"
    REPLAY_MISMATCH = "replay_mismatch"


class ScheduleControlError(PvpError):
    """Raised when a scheduled command, manual override, aim preview, or replay check is rejected."""

    def __init__(self, code: ScheduleControlErrorCode, message: str) -> None:
        super().__init__(f"[{code.value}] {message}")
        self.code = code
        self.detail = message


class ScheduledActionKind(StrEnum):
    """Kind of scheduled action in the time-indexed command queue."""

    ACTUATE = "actuate"
    """Drive a faction's owned actuator (`motor` or `thruster`) over `[start_s, end_s)`."""

    SEPARATE = "separate"
    """Trigger one of a faction's owned `separator` parts once at `start_s`."""


class ConflictPolicy(StrEnum):
    """How conflicts between a pre-scheduled command and a live manual override are resolved."""

    MANUAL_OVERRIDE = "manual_override"
    """Live manual input overrides the schedule on that channel until explicitly released or replaced."""

    MANUAL_OVERRIDE_HOLD = "manual_override_hold"
    """Live manual input overrides the schedule for `override_hold_s`, then restores the active schedule baseline."""

    SCHEDULE_PRIORITY = "schedule_priority"
    """An active scheduled command takes priority over a conflicting live manual input (audited, not applied)."""

    REJECT_ON_CONFLICT = "reject_on_conflict"
    """Rejects a live manual input with `CONFLICT_REJECTED` whenever a scheduled command is active on that channel."""


class ConflictWinner(StrEnum):
    """Which input source won a schedule-vs-manual arbitration event."""

    MANUAL = "manual"
    SCHEDULE = "schedule"
    REJECTED = "rejected"


class CommandSource(StrEnum):
    """Origin of a dispatched command for audit and replay traceability."""

    DESIGN_SCHEDULE = "design_schedule"
    QUEUED_SCHEDULE = "queued_schedule"
    MANUAL_OVERRIDE = "manual_override"
    SCHEDULE_RESTORE = "schedule_restore"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _check_safety_text(text: str, field_name: str) -> None:
    lowered = text.casefold()
    for token in _FORBIDDEN_SAFETY_TOKENS:
        if token in lowered:
            raise ScheduleControlError(
                ScheduleControlErrorCode.SAFETY_VIOLATION,
                f"안전선 위반 ({field_name}): 금칙어 {token!r}는 허용되지 않습니다 "
                "(게임 수준 운동에너지·충돌·결합 파단 및 수동/사전 스케줄 제어만 허용; 자동 추적·유도·자동 조준 금지)",
            )


def _looks_like_projectile_target(target: str) -> bool:
    lowered = target.casefold()
    return any(tok in lowered for tok in _PROJECTILE_TARGET_TOKENS)


def _time_to_start_tick(time_s: float, timestep_s: float) -> int:
    """First public physics tick (>= 1) whose step `[(tick - 1) * dt, tick * dt)` starts at or after `time_s`."""
    if time_s <= 0.0:
        return 1
    raw = time_s / timestep_s
    k = math.floor(raw + 1e-9)
    if k * timestep_s < time_s - 1e-12:
        k += 1
    return max(1, min(MAX_TICK, k + 1))


def _time_to_end_tick(end_s: float, timestep_s: float) -> int:
    """First public physics tick (>= 1) whose step start `(tick - 1) * dt` is at or after `end_s` (exclusive end)."""
    return _time_to_start_tick(end_s, timestep_s)


# --- Immutable Models ----------------------------------------------------------------------------------------


class ScheduleControlConfig(_Strict):
    """Policy configuration for one `ScheduleController` instance."""

    p1_mode: ControlMode = ControlMode.MANUAL
    p2_mode: ControlMode = ControlMode.SCHEDULE
    p1_conflict_policy: ConflictPolicy = ConflictPolicy.MANUAL_OVERRIDE
    p2_conflict_policy: ConflictPolicy = ConflictPolicy.MANUAL_OVERRIDE
    override_hold_s: _NonNegative = DEFAULT_MANUAL_OVERRIDE_HOLD_S
    """Hold window [s] used when a faction's conflict policy is `MANUAL_OVERRIDE_HOLD` (badge: 기본값)."""
    max_commands_per_faction: _PositiveInt = DEFAULT_MAX_COMMANDS_PER_FACTION
    """Per-faction queued scheduled command cap (badge: 기본값)."""
    allow_live_schedule_edits: bool = False
    """When False (default), queued pre-scheduled commands are frozen once stepping starts."""
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT


class ScheduledCommand(_Strict):
    """One time-indexed command entry in a faction's pre-scheduled command queue."""

    command_id: _Id
    faction: PlayerSlot
    kind: ScheduledActionKind
    target: _Id
    """Original (unprefixed) actuator channel ID (`ACTUATE`) or separator instance ID (`SEPARATE`)."""
    start_s: _NonNegative
    end_s: _NonNegative | None = None
    """Exclusive end time [s] for `ACTUATE` intervals; must be `None` for one-shot `SEPARATE`."""
    value: _Finite | None = None
    """Normalized command value for `ACTUATE` (motor in [-1, 1], thruster in [0, 1]); `None` for `SEPARATE`."""
    source_entry_id: str | None = None
    """Optional provenance ID linking back to a `ControlSchedule` entry."""
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DECLARED

    @model_validator(mode="after")
    def _validate_command(self) -> ScheduledCommand:
        _check_safety_text(self.command_id, "command_id")
        _check_safety_text(self.target, "target")
        if self.source_entry_id is not None:
            _check_safety_text(self.source_entry_id, "source_entry_id")
        if self.kind is ScheduledActionKind.ACTUATE:
            if self.end_s is None:
                raise ValueError("ACTUATE scheduled command requires end_s > start_s")
            if not self.start_s < self.end_s:
                raise ValueError(f"ACTUATE requires start_s < end_s, got {self.start_s} and {self.end_s}")
            if self.value is None:
                raise ValueError("ACTUATE scheduled command requires a finite value")
        else:
            if self.end_s is not None:
                raise ValueError("SEPARATE scheduled command must not specify end_s")
            if self.value is not None:
                raise ValueError("SEPARATE scheduled command must not specify value")
        return self


class ConflictResolutionRecord(_Strict):
    """Immutable audit record emitted whenever a live manual override encounters a scheduled command."""

    conflict_index: _PositiveInt
    tick: _Tick
    sim_time_s: _NonNegative
    faction: PlayerSlot
    channel: _Id
    policy: ConflictPolicy
    winner: ConflictWinner
    scheduled_command_id: str | None = None
    scheduled_value: _Finite | None = None
    manual_value: _Finite
    applied_value: _Finite | None = None
    actor_id: str | None = None
    hold_until_tick: _Tick | None = None


class DispatchedCommandRecord(_Strict):
    """Immutable record of one command actually dispatched into `PvpArenaSession`."""

    dispatch_index: _PositiveInt
    tick: _Tick
    sim_time_s: _NonNegative
    faction: PlayerSlot
    kind: ScheduledActionKind
    target: _Id
    value: _Finite | None = None
    source: CommandSource
    command_id: str | None = None
    actor_id: str | None = None


class ScheduleReplayBinding(_Strict):
    """Deterministic, self-verifying replay binding for a scheduled / manual-override PvP match (V4).

    Serializes cleanly to/from JSON (`to_json` / `from_json`) and binds the exact applied server
    controls, spawns, schedule digests, conflict resolutions, breaks, winner, platform tag, and
    trajectory hash so `replay_scheduled_match(...)` reproduces the trajectory bit-for-bit.
    """

    schema_version: Literal[1] = SCHEDULE_CONTROL_SCHEMA_VERSION
    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    seed: _Seed
    duration_s: _Positive
    timestep_s: _Positive
    config_timestep_s: _Positive | None = None
    min_spawn_clearance_m: _Positive = DEFAULT_SPAWN_CLEARANCE_M
    spawn_distance_m: _Positive | None = None
    face_each_other: bool = True
    ground_friction: _Positive | None = None
    break_loss_threshold: _PositiveInt | None = None
    p1_mode: ControlMode
    p2_mode: ControlMode
    p1_conflict_policy: ConflictPolicy
    p2_conflict_policy: ConflictPolicy
    p1_project_hash: _Hash
    p2_project_hash: _Hash
    p1_spawn: SpawnTransform
    p2_spawn: SpawnTransform
    p1_schedule_hash: _Hash
    p2_schedule_hash: _Hash
    scheduled_commands: tuple[ScheduledCommand, ...] = ()
    dispatched_commands: tuple[DispatchedCommandRecord, ...] = ()
    conflict_resolutions: tuple[ConflictResolutionRecord, ...] = ()
    recorded_controls: tuple[PvpRecordedControl, ...] = ()
    manual_separations: tuple[tuple[_Tick, PlayerSlot, _Id], ...] = ()
    """Exact `(tick, faction, original_separator_id)` tuples for any queued/manual separations triggered."""
    recorded_breaks: tuple[PvpBreakEvent, ...] = ()
    winner: PvpWinner
    platform: PlatformTag
    trajectory_hash: _Hash | None = None
    replay_hash: _Hash
    any_manual_control: bool
    is_statistical_verdict: Literal[False] = False
    labels: tuple[str, ...]
    binding_hash: _Hash

    def to_json(self) -> str:
        """Serialize this replay binding to canonical JSON."""
        return self.model_dump_json()

    @classmethod
    def from_json(cls, payload: str) -> ScheduleReplayBinding:
        """Deserialize and validate a `ScheduleReplayBinding` from JSON."""
        return cls.model_validate_json(payload)


class ReplayVerificationResult(_Strict):
    """Result of replaying a `ScheduleReplayBinding` and checking V4 bit-for-bit trajectory integrity."""

    comparison: TrajectoryComparison
    replay_hash_matches: bool
    controls_match: bool
    breaks_match: bool
    winner_matches: bool
    original_replay_hash: _Hash
    replayed_replay_hash: _Hash
    original_trajectory_hash: _Hash | None
    replayed_trajectory_hash: _Hash | None


class BodyPreviewTrack(_Strict):
    """Sampled 3D world trajectory of one body in a single-run deterministic aim preview."""

    body: str
    faction: PlayerSlot | None
    positions: tuple[tuple[_Finite, _Finite, _Finite], ...]


class ScheduleAimPreview(_Strict):
    """Single-run deterministic aim preview line generated from the exact same physics model (V1).

    Always explicitly marked `"1회 실행"` (`verdict_status`, `AIM_PREVIEW_SINGLE_RUN_LABEL`) and
    `is_statistical_verdict=False`. Never presented as a statistical verdict.
    """

    schema_version: Literal[1] = SCHEDULE_CONTROL_SCHEMA_VERSION
    faction: PlayerSlot
    planet: Literal["earth", "mars", "moon"]
    duration_s: _Positive
    timestep_s: _Positive
    sample_ticks: tuple[_Tick, ...]
    sample_times_s: tuple[_NonNegative, ...]
    root_body: str
    root_positions: tuple[tuple[_Finite, _Finite, _Finite], ...]
    body_tracks: tuple[BodyPreviewTrack, ...]
    """Per-body preview trajectories (includes any separated free kinetic projectile)."""
    scheduled_commands: tuple[ScheduledCommand, ...] = ()
    planned_controls: tuple[PvpRecordedControl, ...] = ()
    platform: PlatformTag
    trajectory_hash: _Hash | None = None
    is_single_run: Literal[True] = True
    is_statistical_verdict: Literal[False] = False
    verdict_status: Literal["1회 실행"] = SINGLE_RUN_PREVIEW_TAG
    labels: tuple[str, ...] = (
        AIM_PREVIEW_SINGLE_RUN_LABEL,
        PLAY_PHYSICS_LABEL,
        GAME_PHYSICS_SAFETY_LABEL,
        NO_GUIDANCE_SAFETY_LABEL,
    )


# --- Internal runtime structures ----------------------------------------------------------------------------


class _QueuedEvent:
    """One tick-indexed dispatch event in the min-heap queue."""

    __slots__ = (
        "tick",
        "order",
        "faction",
        "kind",
        "target",
        "command_id",
        "value",
        "is_interval_end",
    )

    def __init__(
        self,
        *,
        tick: int,
        order: int,
        faction: PlayerSlot,
        kind: ScheduledActionKind,
        target: str,
        command_id: str,
        value: float | None,
        is_interval_end: bool,
    ) -> None:
        self.tick = tick
        self.order = order
        self.faction = faction
        self.kind = kind
        self.target = target
        self.command_id = command_id
        self.value = value
        self.is_interval_end = is_interval_end

    def sort_key(self) -> tuple[int, int, str, str, int]:
        # Interval-end resets sort BEFORE new interval starts at the same boundary tick so abutting
        # segments `[0, t)` and `[t, t2)` transition cleanly to the new command without glitching to 0.
        return (self.tick, 0 if self.is_interval_end else 1, self.faction.value, self.target, self.order)


class _ManualOverrideState:
    """Active live manual override on one `(faction, channel)`."""

    __slots__ = ("value", "set_tick", "expires_tick", "actor_id", "seq")

    def __init__(
        self,
        *,
        value: float,
        set_tick: int,
        expires_tick: int | None,
        actor_id: str | None,
        seq: int | None,
    ) -> None:
        self.value = value
        self.set_tick = set_tick
        self.expires_tick = expires_tick
        self.actor_id = actor_id
        self.seq = seq


# --- Main Controller -----------------------------------------------------------------------------------------


class ScheduleController:
    """Time-indexed pre-scheduled command layer with manual-override conflict resolution and replay bindings.

    Wraps a `PvpArenaSession` (and optionally a `FactionController` for participant/role enforcement)
    to orchestrate:
    1. **Time-indexed command queue**: Per-faction `ACTUATE` intervals `[start_s, end_s)` and
       one-shot `SEPARATE` triggers `at_s`, validated for safety, ownership, and non-overlap.
    2. **Manual-vs-schedule conflict resolution**: Per-faction `ConflictPolicy` arbitration
       (`MANUAL_OVERRIDE`, `MANUAL_OVERRIDE_HOLD`, `SCHEDULE_PRIORITY`, `REJECT_ON_CONFLICT`) with
       full audit logging (`ConflictResolutionRecord`).
    3. **Projectile / detached-body protection**: Rejects any manual or scheduled control targeting
       a fired/separated projectile or broken free body (`PROJECTILE_CONTROL_FORBIDDEN`), and
       forbids all auto-aim / auto-track / guidance terms (`SAFETY_VIOLATION`).
    4. **Deterministic V4 replay bindings**: Produces a canonical `ScheduleReplayBinding` that
       reproduces the exact trajectory via `replay_scheduled_match(...)`.
    """

    def __init__(
        self,
        session: PvpArenaSession,
        *,
        config: ScheduleControlConfig | None = None,
        faction_controller: FactionController | None = None,
    ) -> None:
        self._session = session
        self._faction_controller = faction_controller
        if config is None and faction_controller is not None:
            self._config = ScheduleControlConfig(
                p1_mode=faction_controller.control_mode(PlayerSlot.P1),
                p2_mode=faction_controller.control_mode(PlayerSlot.P2),
            )
        else:
            self._config = config or ScheduleControlConfig()

        self._lock = threading.RLock()
        self._started = False
        self._finalized = False
        self._latest_tick = 0
        self._dispatched_up_to_tick = 0

        # Faction control modes & conflict policies
        self._modes: dict[PlayerSlot, ControlMode] = {
            PlayerSlot.P1: self._config.p1_mode,
            PlayerSlot.P2: self._config.p2_mode,
        }
        self._policies: dict[PlayerSlot, ConflictPolicy] = {
            PlayerSlot.P1: self._config.p1_conflict_policy,
            PlayerSlot.P2: self._config.p2_conflict_policy,
        }
        self._override_hold_ticks = max(1, int(round(self._config.override_hold_s / session.timestep_s)))

        # Map each original actuator channel to the body it sits on so we can detect if its host
        # body detaches (breaks or separates into a free projectile).
        self._channel_body: dict[tuple[PlayerSlot, str], str] = {}
        inst_to_body = {ci.instance: ci.body for ci in session.arena.tree.instances}
        for act in session.arena.tree.design.actuators:
            owner = session.arena.actuator_owner[act.id]
            orig_ch = session.arena.actuator_original_id[act.id]
            body = inst_to_body.get(act.instance)
            if body is not None:
                self._channel_body[(owner, orig_ch)] = body

        # Index built-in DesignSpec schedules per faction for conflict awareness & baseline restoration
        self._design_actuations: dict[PlayerSlot, dict[str, tuple[ActuateEntry, ...]]] = {
            PlayerSlot.P1: self._index_design_actuations(session.p1_project),
            PlayerSlot.P2: self._index_design_actuations(session.p2_project),
        }
        self._design_separations: dict[PlayerSlot, tuple[SeparateEntry, ...]] = {
            PlayerSlot.P1: session.p1_project.design.schedule.separations,
            PlayerSlot.P2: session.p2_project.design.schedule.separations,
        }

        # Queued external scheduled commands per faction
        self._commands: dict[str, ScheduledCommand] = {}
        self._faction_command_order: dict[PlayerSlot, list[str]] = {
            PlayerSlot.P1: [],
            PlayerSlot.P2: [],
        }
        self._heap: list[tuple[tuple[int, int, str, str, int], _QueuedEvent]] = []
        self._heap_dirty = False
        self._next_order = 0

        # Active queued-schedule command per `(faction, channel)`: `(command_id, value)`
        self._active_queued: dict[tuple[PlayerSlot, str], tuple[str, float]] = {}
        # Active manual override per `(faction, channel)`
        self._manual_overrides: dict[tuple[PlayerSlot, str], _ManualOverrideState] = {}
        # Already-dispatched future queued-schedule ticks per `(faction, channel)`
        self._buffered_schedule_ticks: dict[tuple[PlayerSlot, str], set[int]] = {}

        # Detached / released free bodies & fired projectiles (never controllable)
        self._detached_bodies: set[str] = set()
        self._separated_seps: set[tuple[PlayerSlot, str]] = set()
        self._manual_separations: list[tuple[int, PlayerSlot, str]] = []

        # Audit logs
        self._conflicts: list[ConflictResolutionRecord] = []
        self._dispatched: list[DispatchedCommandRecord] = []
        self._manual_used: dict[PlayerSlot, bool] = {PlayerSlot.P1: False, PlayerSlot.P2: False}

    # --- Properties & inspection ----------------------------------------------------------------------------

    @property
    def session(self) -> PvpArenaSession:
        return self._session

    @property
    def config(self) -> ScheduleControlConfig:
        return self._config

    @property
    def faction_controller(self) -> FactionController | None:
        return self._faction_controller

    @property
    def current_tick(self) -> int:
        with self._lock:
            return self._latest_tick

    def control_mode(self, faction: PlayerSlot) -> ControlMode:
        with self._lock:
            if self._faction_controller is not None:
                return self._faction_controller.control_mode(faction)
            return self._modes[faction]

    def conflict_policy(self, faction: PlayerSlot) -> ConflictPolicy:
        with self._lock:
            return self._policies[faction]

    def set_conflict_policy(self, faction: PlayerSlot, policy: ConflictPolicy) -> None:
        """Update the manual-vs-schedule conflict policy for `faction`."""
        with self._lock:
            self._require_not_finalized()
            self._policies[faction] = policy

    @property
    def conflict_resolutions(self) -> tuple[ConflictResolutionRecord, ...]:
        with self._lock:
            return tuple(self._conflicts)

    @property
    def dispatched_commands(self) -> tuple[DispatchedCommandRecord, ...]:
        with self._lock:
            return tuple(self._dispatched)

    @property
    def detached_bodies(self) -> frozenset[str]:
        """Namespaced body IDs that have detached via structural break or intended separation."""
        with self._lock:
            return frozenset(self._detached_bodies)

    def scheduled_commands(self, faction: PlayerSlot | None = None) -> tuple[ScheduledCommand, ...]:
        """Return queued scheduled commands in canonical time order, optionally filtered by `faction`."""
        with self._lock:
            cmds = [
                c
                for c in self._commands.values()
                if faction is None or c.faction is faction
            ]
            cmds.sort(key=lambda c: (c.start_s, c.faction.value, c.target, c.command_id))
            return tuple(cmds)

    def active_manual_override(self, faction: PlayerSlot, channel: str) -> float | None:
        """Return the currently latched manual override value for `(faction, channel)`, or `None`."""
        with self._lock:
            ov = self._manual_overrides.get((faction, channel))
            return None if ov is None else ov.value

    def scheduled_value_at(self, faction: PlayerSlot, channel: str, sim_time_s: float) -> tuple[str | None, float | None]:
        """Return `(command_id, value)` of any scheduled actuation covering `(faction, channel)` at `sim_time_s`.

        Checks queued `ScheduledCommand`s first, then built-in `DesignSpec.schedule` actuations.
        """
        with self._lock:
            return self._scheduled_value_at_unlocked(faction, channel, sim_time_s)

    # --- 1. Time-Indexed Command Queue Management -----------------------------------------------------------

    def enqueue_command(self, cmd: ScheduledCommand) -> ScheduledCommand:
        """Validate and add a time-indexed `ScheduledCommand` to `cmd.faction`'s queue."""
        with self._lock:
            self._require_not_finalized()
            if self._started and not self._config.allow_live_schedule_edits:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.MATCH_ALREADY_STARTED,
                    "대결이 이미 시작되어 사전 스케줄 큐를 수정할 수 없습니다 (allow_live_schedule_edits=False)",
                )

            mode = self.control_mode(cmd.faction)
            if mode is ControlMode.MANUAL:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.MANUAL_ONLY_FACTION,
                    f"진영 {cmd.faction.value}은(는) 수동 전용(manual) 모드입니다. "
                    "사전 스케줄 명령을 넣으려면 schedule 또는 hybrid 모드를 사용하세요",
                )

            if cmd.command_id in self._commands:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.DUPLICATE_COMMAND_ID,
                    f"중복된 스케줄 명령 ID {cmd.command_id!r}입니다",
                )

            if len(self._faction_command_order[cmd.faction]) >= self._config.max_commands_per_faction:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.SCHEDULE_CAPACITY_EXCEEDED,
                    f"진영 {cmd.faction.value}의 스케줄 명령 상한({self._config.max_commands_per_faction}개)을 초과했습니다",
                )

            if cmd.kind is ScheduledActionKind.ACTUATE:
                self._validate_faction_channel(cmd.faction, cmd.target)
                assert cmd.value is not None and cmd.end_s is not None
                clamped = self._validate_and_clamp_value(cmd.faction, cmd.target, cmd.value)
                for existing_id in self._faction_command_order[cmd.faction]:
                    ex = self._commands[existing_id]
                    if ex.kind is ScheduledActionKind.ACTUATE and ex.target == cmd.target:
                        assert ex.end_s is not None
                        if cmd.start_s < ex.end_s and ex.start_s < cmd.end_s:
                            raise ScheduleControlError(
                                ScheduleControlErrorCode.SCHEDULE_OVERLAP,
                                f"진영 {cmd.faction.value} 채널 {cmd.target!r}에서 명령 {cmd.command_id!r} "
                                f"[{cmd.start_s:g}, {cmd.end_s:g})가 기존 명령 {ex.command_id!r} "
                                f"[{ex.start_s:g}, {ex.end_s:g})와 겹칩니다",
                            )
                normalized = cmd.model_copy(update={"value": clamped})
            else:
                self._validate_faction_separator(cmd.faction, cmd.target)
                for existing_id in self._faction_command_order[cmd.faction]:
                    ex = self._commands[existing_id]
                    if ex.kind is ScheduledActionKind.SEPARATE and ex.target == cmd.target:
                        raise ScheduleControlError(
                            ScheduleControlErrorCode.SCHEDULE_OVERLAP,
                            f"진영 {cmd.faction.value} 분리기 {cmd.target!r}는 이미 {ex.command_id!r}에 예약되어 있습니다",
                        )
                normalized = cmd

            self._commands[normalized.command_id] = normalized
            self._faction_command_order[normalized.faction].append(normalized.command_id)
            self._heap_dirty = True
            return normalized

    def enqueue_actuate(
        self,
        *,
        command_id: str,
        faction: PlayerSlot,
        channel: str,
        start_s: float,
        end_s: float,
        value: float,
        source_entry_id: str | None = None,
        badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DECLARED,
    ) -> ScheduledCommand:
        """Convenience helper to enqueue a time-indexed actuation interval `[start_s, end_s)`."""
        _check_safety_text(command_id, "command_id")
        _check_safety_text(channel, "channel")
        if not (math.isfinite(start_s) and math.isfinite(end_s) and start_s >= 0.0 and start_s < end_s):
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_TIME_WINDOW,
                f"유효하지 않은 시간 구간 [{start_s!r}, {end_s!r})입니다 (0 <= start_s < end_s 필요)",
            )
        if not math.isfinite(value):
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_CONTROL_VALUE,
                f"제어 값 {value!r}은(는) 유한 실수여야 합니다",
            )
        cmd = ScheduledCommand(
            command_id=command_id,
            faction=faction,
            kind=ScheduledActionKind.ACTUATE,
            target=channel,
            start_s=start_s,
            end_s=end_s,
            value=value,
            source_entry_id=source_entry_id,
            badge=badge,
        )
        return self.enqueue_command(cmd)

    def enqueue_separate(
        self,
        *,
        command_id: str,
        faction: PlayerSlot,
        separator: str,
        at_s: float,
        source_entry_id: str | None = None,
        badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DECLARED,
    ) -> ScheduledCommand:
        """Convenience helper to enqueue a one-shot scheduled separation at `at_s`."""
        _check_safety_text(command_id, "command_id")
        _check_safety_text(separator, "separator")
        if not (math.isfinite(at_s) and at_s >= 0.0):
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_TIME_WINDOW,
                f"유효하지 않은 분리 시각 {at_s!r}입니다 (at_s >= 0 필요)",
            )
        cmd = ScheduledCommand(
            command_id=command_id,
            faction=faction,
            kind=ScheduledActionKind.SEPARATE,
            target=separator,
            start_s=at_s,
            source_entry_id=source_entry_id,
            badge=badge,
        )
        return self.enqueue_command(cmd)

    def import_control_schedule(
        self,
        faction: PlayerSlot,
        schedule: ControlSchedule,
        *,
        id_prefix: str | None = None,
    ) -> tuple[ScheduledCommand, ...]:
        """Import a `kinetra_core.ControlSchedule` into `faction`'s time-indexed command queue."""
        prefix = f"{faction.value}-" if id_prefix is None else id_prefix
        added: list[ScheduledCommand] = []
        with self._lock:
            for entry in schedule.entries:
                cmd_id = f"{prefix}{entry.id}" if prefix else entry.id
                if isinstance(entry, ActuateEntry):
                    added.append(
                        self.enqueue_actuate(
                            command_id=cmd_id,
                            faction=faction,
                            channel=entry.actuator,
                            start_s=entry.start,
                            end_s=entry.end,
                            value=entry.command,
                            source_entry_id=entry.id,
                            badge=Badge.DEFAULT if entry.badge is Badge.DEFAULT else Badge.DECLARED,
                        )
                    )
                elif isinstance(entry, SeparateEntry):
                    added.append(
                        self.enqueue_separate(
                            command_id=cmd_id,
                            faction=faction,
                            separator=entry.separator,
                            at_s=entry.at,
                            source_entry_id=entry.id,
                            badge=Badge.DEFAULT if entry.badge is Badge.DEFAULT else Badge.DECLARED,
                        )
                    )
        return tuple(added)

    def cancel_command(self, command_id: str) -> ScheduledCommand:
        """Remove a queued `ScheduledCommand` by `command_id` before the match starts."""
        with self._lock:
            self._require_not_finalized()
            if self._started and not self._config.allow_live_schedule_edits:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.MATCH_ALREADY_STARTED,
                    "대결이 이미 시작되어 사전 스케줄 명령을 취소할 수 없습니다",
                )
            cmd = self._commands.pop(command_id, None)
            if cmd is None:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.COMMAND_NOT_FOUND,
                    f"알 수 없는 스케줄 명령 ID {command_id!r}입니다",
                )
            self._faction_command_order[cmd.faction].remove(command_id)
            self._heap_dirty = True
            return cmd

    def clear_faction_schedule(self, faction: PlayerSlot) -> int:
        """Clear all queued external scheduled commands for `faction` before the match starts."""
        with self._lock:
            self._require_not_finalized()
            if self._started and not self._config.allow_live_schedule_edits:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.MATCH_ALREADY_STARTED,
                    "대결이 이미 시작되어 사전 스케줄을 비울 수 없습니다",
                )
            ids = list(self._faction_command_order[faction])
            for cid in ids:
                self._commands.pop(cid, None)
            self._faction_command_order[faction].clear()
            self._heap_dirty = True
            return len(ids)

    # --- 2. Live Manual Override & Conflict Resolution ------------------------------------------------------

    def submit_manual_override(
        self,
        faction: PlayerSlot,
        channel: str,
        value: float,
        *,
        participant_id: str | None = None,
        seq: int | None = None,
        client_tick: int | None = None,
        hold_ticks: int | None = None,
    ) -> float | None:
        """Submit a live manual control input and arbitrate any conflict with `faction`'s schedule.

        Returns the clamped value applied to `PvpArenaSession`, or `None` when `ConflictPolicy.SCHEDULE_PRIORITY`
        defers the manual input in favor of an active scheduled command.

        Enforces:
        - Safety line (`SAFETY_VIOLATION`) and projectile/detached-body lock (`PROJECTILE_CONTROL_FORBIDDEN`).
        - Mode check: `ControlMode.SCHEDULE` rejects live manual inputs (`SCHEDULE_ONLY_FACTION`).
        - Faction isolation: rejects opponent or unknown channels.
        - Optional `FactionController` authorization when `faction_controller` is attached and
          `participant_id` is supplied.
        """
        _check_safety_text(channel, "channel")
        if not math.isfinite(value):
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_CONTROL_VALUE,
                f"수동 제어 값 {value!r}은(는) 유한 실수여야 합니다",
            )
        if hold_ticks is not None and hold_ticks < 1:
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_TIME_WINDOW,
                f"hold_ticks는 1 이상이어야 합니다 (받은 값: {hold_ticks})",
            )

        with self._lock:
            self._require_not_finalized()

            mode = self.control_mode(faction)
            if mode is ControlMode.SCHEDULE:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.SCHEDULE_ONLY_FACTION,
                    f"진영 {faction.value}은(는) 사전 스케줄 전용(schedule) 모드입니다. 수동 입력을 받을 수 없습니다",
                )

            self._validate_faction_channel(faction, channel)
            clamped = self._validate_and_clamp_value(faction, channel, value)

            target_tick = self._resolve_manual_target_tick(client_tick)
            sim_time_s = (target_tick - 1) * self._session.timestep_s
            sched_id, sched_val = self._scheduled_value_at_unlocked(faction, channel, sim_time_s)
            has_conflict = sched_id is not None

            policy = self._policies[faction]
            if has_conflict and policy is ConflictPolicy.REJECT_ON_CONFLICT:
                self._record_conflict(
                    tick=target_tick,
                    faction=faction,
                    channel=channel,
                    policy=policy,
                    winner=ConflictWinner.REJECTED,
                    scheduled_command_id=sched_id,
                    scheduled_value=sched_val,
                    manual_value=clamped,
                    applied_value=None,
                    actor_id=participant_id,
                    hold_until_tick=None,
                )
                raise ScheduleControlError(
                    ScheduleControlErrorCode.CONFLICT_REJECTED,
                    f"진영 {faction.value} 채널 {channel!r} tick={target_tick}에서 스케줄 명령 {sched_id!r}과 "
                    "수동 입력이 충돌해 정책(reject_on_conflict)에 따라 거부되었습니다",
                )

            if has_conflict and policy is ConflictPolicy.SCHEDULE_PRIORITY:
                self._record_conflict(
                    tick=target_tick,
                    faction=faction,
                    channel=channel,
                    policy=policy,
                    winner=ConflictWinner.SCHEDULE,
                    scheduled_command_id=sched_id,
                    scheduled_value=sched_val,
                    manual_value=clamped,
                    applied_value=sched_val,
                    actor_id=participant_id,
                    hold_until_tick=None,
                )
                return None

            expires_tick: int | None = None
            if policy is ConflictPolicy.MANUAL_OVERRIDE_HOLD:
                span = self._override_hold_ticks if hold_ticks is None else hold_ticks
                expires_tick = min(MAX_TICK, target_tick + span)
            elif hold_ticks is not None:
                expires_tick = min(MAX_TICK, target_tick + hold_ticks)

            # Route through FactionController when attached + participant_id provided (enforces roles/pause/seq)
            if self._faction_controller is not None and participant_id is not None:
                applied = self._faction_controller.submit_manual_control(
                    participant_id,
                    channel,
                    clamped,
                    faction=faction,
                    seq=seq,
                    client_tick=client_tick,
                )
            else:
                applied = self._session.submit_control(
                    faction,
                    channel,
                    clamped,
                    seq=seq,
                    client_tick=client_tick,
                )

            key = (faction, channel)
            self._manual_overrides[key] = _ManualOverrideState(
                value=applied,
                set_tick=target_tick,
                expires_tick=expires_tick,
                actor_id=participant_id,
                seq=seq,
            )
            self._manual_used[faction] = True

            # If a previous frame already pushed future queued-schedule ticks for this channel, re-assert
            # the manual override on those ticks so manual control always wins cleanly.
            buffered = self._buffered_schedule_ticks.get(key)
            if buffered:
                for bt in sorted(buffered):
                    if bt > target_tick and (expires_tick is None or bt < expires_tick):
                        self._session.submit_control(faction, channel, applied, client_tick=bt)

            self._record_dispatch(
                tick=target_tick,
                faction=faction,
                kind=ScheduledActionKind.ACTUATE,
                target=channel,
                value=applied,
                source=CommandSource.MANUAL_OVERRIDE,
                command_id=None,
                actor_id=participant_id,
            )

            if has_conflict:
                self._record_conflict(
                    tick=target_tick,
                    faction=faction,
                    channel=channel,
                    policy=policy,
                    winner=ConflictWinner.MANUAL,
                    scheduled_command_id=sched_id,
                    scheduled_value=sched_val,
                    manual_value=applied,
                    applied_value=applied,
                    actor_id=participant_id,
                    hold_until_tick=expires_tick,
                )

            return applied

    def release_manual_override(self, faction: PlayerSlot, channel: str) -> float | None:
        """Release an active manual override on `(faction, channel)` and restore the active schedule value."""
        with self._lock:
            self._require_not_finalized()
            self._validate_faction_channel(faction, channel)
            key = (faction, channel)
            prev = self._manual_overrides.pop(key, None)
            if prev is None:
                return None

            restore_tick = min(MAX_TICK, self._latest_tick + 1)
            sim_time_s = (restore_tick - 1) * self._session.timestep_s
            sched_id, sched_val = self._scheduled_value_at_unlocked(faction, channel, sim_time_s)
            restored = 0.0 if sched_val is None else sched_val
            clamped = self._validate_and_clamp_value(faction, channel, restored)
            self._session.submit_control(faction, channel, clamped, client_tick=restore_tick)
            self._record_dispatch(
                tick=restore_tick,
                faction=faction,
                kind=ScheduledActionKind.ACTUATE,
                target=channel,
                value=clamped,
                source=CommandSource.SCHEDULE_RESTORE,
                command_id=sched_id,
                actor_id=None,
            )
            return clamped

    def submit_manual_separation(
        self,
        faction: PlayerSlot,
        separator: str,
        *,
        participant_id: str | None = None,
    ) -> None:
        """Request an intended live manual separation for `faction`'s own separator."""
        _check_safety_text(separator, "separator")
        with self._lock:
            self._require_not_finalized()
            mode = self.control_mode(faction)
            if mode is ControlMode.SCHEDULE:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.SCHEDULE_ONLY_FACTION,
                    f"진영 {faction.value}은(는) 사전 스케줄 전용(schedule) 모드입니다",
                )
            self._validate_faction_separator(faction, separator)
            if (faction, separator) in self._separated_seps:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN,
                    f"분리기 {separator!r}는 이미 분리되었습니다",
                )
            if self._faction_controller is not None and participant_id is not None:
                self._faction_controller.submit_manual_separation(participant_id, separator, faction=faction)
            else:
                self._session.request_separation(faction, separator)
            self._separated_seps.add((faction, separator))
            self._manual_used[faction] = True
            dispatch_tick = min(MAX_TICK, self._latest_tick + 1)
            self._manual_separations.append((dispatch_tick, faction, separator))
            self._record_dispatch(
                tick=dispatch_tick,
                faction=faction,
                kind=ScheduledActionKind.SEPARATE,
                target=separator,
                value=None,
                source=CommandSource.MANUAL_OVERRIDE,
                command_id=None,
                actor_id=participant_id,
            )

    # --- 3. Controlled Stepping & Replay Binding Generation -------------------------------------------------

    def iter_ticks(self, *, auto_ack: bool = True) -> Iterator[PvpTickUpdate]:
        """Step the PvP match, dispatching queued scheduled commands and honoring manual overrides."""
        with self._lock:
            if self._started:
                raise RuntimeError("ScheduleController.iter_ticks() can only be iterated once")
            self._started = True
            self._rebuild_heap_unlocked()

        source_iter = (
            self._faction_controller.iter_ticks(auto_ack=auto_ack)
            if self._faction_controller is not None
            else iter(self._session)
        )

        try:
            for update in source_iter:
                tick = update.frame.tick
                with self._lock:
                    self._latest_tick = tick
                    self._observe_tick_events_unlocked(update)

                if self._faction_controller is None and auto_ack:
                    for slot, env in update.envelopes.items():
                        self._session.acknowledge_snapshot(slot, env.tick)

                # Yield BEFORE dispatching the next window so `on_tick` / manual pilots at `tick`
                # can submit live overrides that resolve against the upcoming scheduled window.
                yield update

                with self._lock:
                    self._dispatch_window_after_tick_unlocked(tick)
        finally:
            with self._lock:
                self._finalized = True

    def run(
        self,
        *,
        on_tick: Callable[[PvpTickUpdate], None] | None = None,
        auto_ack: bool = True,
    ) -> tuple[PvpMatchResult, ScheduleReplayBinding]:
        """Run the match to completion and return `(PvpMatchResult, ScheduleReplayBinding)`."""
        for update in self.iter_ticks(auto_ack=auto_ack):
            if on_tick is not None:
                on_tick(update)
        assert self._session.result is not None
        return self._session.result, self.build_replay_binding()

    def build_replay_binding(self) -> ScheduleReplayBinding:
        """Build an immutable, SHA-256-hashed `ScheduleReplayBinding` from the completed match."""
        result = self._session.result
        if result is None:
            raise ScheduleControlError(
                ScheduleControlErrorCode.MATCH_FINALIZED,
                "대결이 완료된 뒤에만 ScheduleReplayBinding을 생성할 수 있습니다",
            )
        with self._lock:
            p1_mode = self.control_mode(PlayerSlot.P1)
            p2_mode = self.control_mode(PlayerSlot.P2)
            p1_cmds = self.scheduled_commands(PlayerSlot.P1)
            p2_cmds = self.scheduled_commands(PlayerSlot.P2)
            all_cmds = self.scheduled_commands()

            p1_sched_hash = _sha256(
                {
                    "design_schedule": self._session.p1_project.design.schedule.model_dump(mode="json"),
                    "queued_commands": [c.model_dump(mode="json") for c in p1_cmds],
                }
            )
            p2_sched_hash = _sha256(
                {
                    "design_schedule": self._session.p2_project.design.schedule.model_dump(mode="json"),
                    "queued_commands": [c.model_dump(mode="json") for c in p2_cmds],
                }
            )

            any_manual = (
                self._manual_used[PlayerSlot.P1]
                or self._manual_used[PlayerSlot.P2]
                or p1_mode is not ControlMode.SCHEDULE
                or p2_mode is not ControlMode.SCHEDULE
            )

            labels: list[str] = [
                PLAY_PHYSICS_LABEL,
                GAME_PHYSICS_SAFETY_LABEL,
                SINGLE_MATCH_LABEL,
                NO_GUIDANCE_SAFETY_LABEL,
            ]
            if any_manual:
                labels.insert(0, MANUAL_PILOTING_SINGLE_RUN_LABEL)
            else:
                labels.insert(0, SCHEDULE_ONLY_DUEL_LABEL)

            traj_hash = None if result.trajectory is None else result.trajectory.hash
            dispatched_tuple = tuple(self._dispatched)
            conflicts_tuple = tuple(self._conflicts)
            manual_seps_tuple = tuple(self._manual_separations)

            digest_payload = {
                "schema_version": SCHEDULE_CONTROL_SCHEMA_VERSION,
                "match_id": result.match_id,
                "planet": result.planet,
                "seed": result.seed,
                "duration_s": self._session.config.duration_s,
                "timestep_s": result.timestep_s,
                "p1_mode": p1_mode.value,
                "p2_mode": p2_mode.value,
                "p1_conflict_policy": self._policies[PlayerSlot.P1].value,
                "p2_conflict_policy": self._policies[PlayerSlot.P2].value,
                "p1_project_hash": result.p1.project_hash,
                "p2_project_hash": result.p2.project_hash,
                "p1_spawn": result.p1.spawn.model_dump(mode="json"),
                "p2_spawn": result.p2.spawn.model_dump(mode="json"),
                "p1_schedule_hash": p1_sched_hash,
                "p2_schedule_hash": p2_sched_hash,
                "scheduled_commands": [c.model_dump(mode="json") for c in all_cmds],
                "conflict_resolutions": [r.model_dump(mode="json") for r in conflicts_tuple],
                "recorded_controls": [c.model_dump(mode="json") for c in result.controls],
                "manual_separations": [[t, f.value, s] for t, f, s in manual_seps_tuple],
                "recorded_breaks": [b.model_dump(mode="json") for b in result.breaks],
                "winner": result.winner.value,
                "platform": result.platform.model_dump(mode="json"),
                "trajectory_hash": traj_hash,
                "replay_hash": result.replay_hash,
            }

            return ScheduleReplayBinding(
                match_id=result.match_id,
                planet=result.planet,
                seed=result.seed,
                duration_s=self._session.config.duration_s,
                timestep_s=result.timestep_s,
                config_timestep_s=self._session.config.timestep_s,
                min_spawn_clearance_m=self._session.config.min_spawn_clearance_m,
                spawn_distance_m=self._session.config.spawn_distance_m,
                face_each_other=self._session.config.face_each_other,
                ground_friction=self._session.config.ground_friction,
                break_loss_threshold=self._session.config.break_loss_threshold,
                p1_mode=p1_mode,
                p2_mode=p2_mode,
                p1_conflict_policy=self._policies[PlayerSlot.P1],
                p2_conflict_policy=self._policies[PlayerSlot.P2],
                p1_project_hash=result.p1.project_hash,
                p2_project_hash=result.p2.project_hash,
                p1_spawn=result.p1.spawn,
                p2_spawn=result.p2.spawn,
                p1_schedule_hash=p1_sched_hash,
                p2_schedule_hash=p2_sched_hash,
                scheduled_commands=all_cmds,
                dispatched_commands=dispatched_tuple,
                conflict_resolutions=conflicts_tuple,
                recorded_controls=result.controls,
                manual_separations=manual_seps_tuple,
                recorded_breaks=result.breaks,
                winner=result.winner,
                platform=result.platform,
                trajectory_hash=traj_hash,
                replay_hash=result.replay_hash,
                any_manual_control=any_manual,
                labels=tuple(labels),
                binding_hash=_sha256(digest_payload),
            )

    # --- Internal helpers -----------------------------------------------------------------------------------

    @staticmethod
    def _index_design_actuations(project: Project) -> dict[str, tuple[ActuateEntry, ...]]:
        by_ch: dict[str, list[ActuateEntry]] = {}
        for entry in project.design.schedule.actuations:
            by_ch.setdefault(entry.actuator, []).append(entry)
        return {ch: tuple(sorted(items, key=lambda e: (e.start, e.id))) for ch, items in by_ch.items()}

    def _require_not_finalized(self) -> None:
        if self._finalized:
            raise ScheduleControlError(
                ScheduleControlErrorCode.MATCH_FINALIZED,
                "이미 종료된 대결에서는 스케줄이나 수동 제어를 변경할 수 없습니다",
            )

    def _is_detached_or_projectile_unlocked(self, faction: PlayerSlot, target: str) -> bool:
        if _looks_like_projectile_target(target):
            return True
        if target in self._detached_bodies:
            return True
        prefixed = f"{faction.value}-{target}"
        if prefixed in self._detached_bodies:
            return True
        host_body = self._channel_body.get((faction, target))
        if host_body is not None and host_body in self._detached_bodies:
            return True
        return False

    def _validate_faction_channel(self, faction: PlayerSlot, channel: str) -> str:
        _check_safety_text(channel, "channel")
        if self._is_detached_or_projectile_unlocked(faction, channel):
            raise ScheduleControlError(
                ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN,
                f"발사·분리된 투사체 또는 파단 자유 물체({channel!r})에는 제어 입력을 넣을 수 없습니다 "
                "(자동 추적·유도·발사 후 제어 금지)",
            )
        owned = self._session.arena.player_channels[faction]
        if channel not in owned:
            other = self._session.arena.player_channels[faction.opponent]
            if channel in other:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"진영 {faction.value}은(는) 상대 진영({faction.opponent.value}) 채널 {channel!r}을(를) 제어할 수 없습니다",
                )
            raise ScheduleControlError(
                ScheduleControlErrorCode.UNKNOWN_CHANNEL,
                f"진영 {faction.value}에 알 수 없는 제어 채널 {channel!r}입니다 (사용 가능: {sorted(owned)})",
            )
        return owned[channel]

    def _validate_faction_separator(self, faction: PlayerSlot, separator: str) -> str:
        _check_safety_text(separator, "separator")
        owned = self._session.arena.player_separators[faction]
        if separator not in owned:
            other = self._session.arena.player_separators[faction.opponent]
            if separator in other:
                raise ScheduleControlError(
                    ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"진영 {faction.value}은(는) 상대 진영({faction.opponent.value}) 분리기 {separator!r}을(를) 작동할 수 없습니다",
                )
            raise ScheduleControlError(
                ScheduleControlErrorCode.UNKNOWN_SEPARATOR,
                f"진영 {faction.value}에 알 수 없는 분리기 {separator!r}입니다 (사용 가능: {sorted(owned)})",
            )
        return owned[separator]

    def _validate_and_clamp_value(self, faction: PlayerSlot, channel: str, value: float) -> float:
        if not math.isfinite(value):
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_CONTROL_VALUE,
                f"제어 값 {value!r}은(는) 유한 실수여야 합니다",
            )
        arena_ch = self._session.arena.player_channels[faction][channel]
        kind = self._session.arena.actuator_kinds[arena_ch]
        lo = 0.0 if kind is ActuatorKind.THRUSTER else -1.0
        return max(lo, min(1.0, float(value)))

    def _resolve_manual_target_tick(self, client_tick: int | None) -> int:
        min_tick = self._latest_tick + 1
        if client_tick is None:
            return min(MAX_TICK, min_tick)
        if client_tick < 0:
            raise ScheduleControlError(
                ScheduleControlErrorCode.INVALID_TIME_WINDOW,
                f"client_tick은 0 이상이어야 합니다 (받은 값: {client_tick})",
            )
        max_lead = max(1, int(round(self._session.config.lag_comp.max_lead_s / self._session.timestep_s)))
        max_tick = min(MAX_TICK, self._latest_tick + max_lead)
        return max(min_tick, min(client_tick, max_tick))

    def _scheduled_value_at_unlocked(
        self,
        faction: PlayerSlot,
        channel: str,
        sim_time_s: float,
    ) -> tuple[str | None, float | None]:
        for cid in self._faction_command_order[faction]:
            cmd = self._commands[cid]
            if cmd.kind is ScheduledActionKind.ACTUATE and cmd.target == channel:
                assert cmd.end_s is not None and cmd.value is not None
                if cmd.start_s - 1e-12 <= sim_time_s < cmd.end_s - 1e-12:
                    return cmd.command_id, cmd.value
        for entry in self._design_actuations[faction].get(channel, ()):
            if entry.start - 1e-12 <= sim_time_s < entry.end - 1e-12:
                return entry.id, entry.command
        return None, None

    def _rebuild_heap_unlocked(self) -> None:
        self._heap.clear()
        dt = self._session.timestep_s
        for faction in (PlayerSlot.P1, PlayerSlot.P2):
            for cid in self._faction_command_order[faction]:
                cmd = self._commands[cid]
                start_tick = _time_to_start_tick(cmd.start_s, dt)
                if start_tick > self._session.end_tick:
                    continue
                if cmd.kind is ScheduledActionKind.ACTUATE:
                    assert cmd.end_s is not None and cmd.value is not None
                    ev_start = _QueuedEvent(
                        tick=start_tick,
                        order=self._next_order,
                        faction=faction,
                        kind=ScheduledActionKind.ACTUATE,
                        target=cmd.target,
                        command_id=cmd.command_id,
                        value=cmd.value,
                        is_interval_end=False,
                    )
                    self._next_order += 1
                    heapq.heappush(self._heap, (ev_start.sort_key(), ev_start))

                    end_tick_idx = _time_to_end_tick(cmd.end_s, dt)
                    if end_tick_idx <= self._session.end_tick:
                        ev_end = _QueuedEvent(
                            tick=end_tick_idx,
                            order=self._next_order,
                            faction=faction,
                            kind=ScheduledActionKind.ACTUATE,
                            target=cmd.target,
                            command_id=cmd.command_id,
                            value=None,
                            is_interval_end=True,
                        )
                        self._next_order += 1
                        heapq.heappush(self._heap, (ev_end.sort_key(), ev_end))
                else:
                    ev_sep = _QueuedEvent(
                        tick=start_tick,
                        order=self._next_order,
                        faction=faction,
                        kind=ScheduledActionKind.SEPARATE,
                        target=cmd.target,
                        command_id=cmd.command_id,
                        value=None,
                        is_interval_end=False,
                    )
                    self._next_order += 1
                    heapq.heappush(self._heap, (ev_sep.sort_key(), ev_sep))
        self._heap_dirty = False

    def _observe_tick_events_unlocked(self, update: PvpTickUpdate) -> None:
        """Track newly detached bodies from breaks or separations so fired projectiles stay uncontrollable."""
        if update.breaks:
            for bev in update.breaks:
                self._detached_bodies.add(bev.child_body)
        for ev in update.frame.events:
            if ev.kind == "separation":
                sep_id = getattr(ev, "separator", None)
                if isinstance(sep_id, str):
                    self._detached_bodies.add(sep_id)
                    sep = self._session.arena.separators.get(sep_id)
                    if sep is not None:
                        self._detached_bodies.add(sep.joint)
                        inst_to_body = {ci.instance: ci.body for ci in self._session.arena.tree.instances}
                        held_body = inst_to_body.get(sep.held)
                        if held_body is not None:
                            self._detached_bodies.add(held_body)
                        owner = self._session.arena.separator_owner.get(sep_id)
                        if owner is not None:
                            for orig, arena_sep in self._session.arena.player_separators[owner].items():
                                if arena_sep == sep_id:
                                    self._separated_seps.add((owner, orig))

    def _dispatch_window_after_tick_unlocked(self, current_tick: int) -> None:
        """Dispatch scheduled events & override expirations covering the ticks until the next frame yield."""
        if current_tick >= self._session.end_tick:
            return
        if self._heap_dirty:
            self._rebuild_heap_unlocked()

        every = self._session.frame_every_ticks
        next_frame_tick = min(self._session.end_tick, ((current_tick // every) + 1) * every)
        max_lead = max(1, int(round(self._session.config.lag_comp.max_lead_s / self._session.timestep_s)))
        horizon = min(self._session.end_tick, next_frame_tick, current_tick + max_lead)

        start_scan = max(current_tick + 1, self._dispatched_up_to_tick + 1)
        if start_scan > horizon:
            return

        # Check for manual override hold expirations in [start_scan, horizon]
        expired_by_tick: dict[int, list[tuple[PlayerSlot, str]]] = {}
        for key, ov in list(self._manual_overrides.items()):
            if ov.expires_tick is not None and start_scan <= ov.expires_tick <= horizon:
                expired_by_tick.setdefault(ov.expires_tick, []).append(key)

        for t in range(start_scan, horizon + 1):
            for faction, channel in expired_by_tick.get(t, ()):
                self._manual_overrides.pop((faction, channel), None)
                if not self._is_detached_or_projectile_unlocked(faction, channel):
                    sim_time_s = (t - 1) * self._session.timestep_s
                    sched_id, sched_val = self._scheduled_value_at_unlocked(faction, channel, sim_time_s)
                    restored = 0.0 if sched_val is None else sched_val
                    clamped = self._validate_and_clamp_value(faction, channel, restored)
                    self._session.submit_control(faction, channel, clamped, client_tick=t)
                    self._record_dispatch(
                        tick=t,
                        faction=faction,
                        kind=ScheduledActionKind.ACTUATE,
                        target=channel,
                        value=clamped,
                        source=CommandSource.SCHEDULE_RESTORE,
                        command_id=sched_id,
                        actor_id=None,
                    )

            due_events: list[_QueuedEvent] = []
            while self._heap and self._heap[0][1].tick <= t:
                _, ev = heapq.heappop(self._heap)
                due_events.append(ev)

            pending_actuate: dict[tuple[PlayerSlot, str], tuple[str | None, float]] = {}
            for ev in due_events:
                if ev.kind is ScheduledActionKind.SEPARATE:
                    sep_key = (ev.faction, ev.target)
                    if sep_key in self._separated_seps:
                        continue
                    # `PvpArenaSession.request_separation` triggers on the immediately following physics tick
                    # (`current_tick + 1`), so record the exact tick the session applies it for V4 replay.
                    applied_sep_tick = min(MAX_TICK, current_tick + 1)
                    self._session.request_separation(ev.faction, ev.target)
                    self._separated_seps.add(sep_key)
                    self._manual_separations.append((applied_sep_tick, ev.faction, ev.target))
                    self._record_dispatch(
                        tick=applied_sep_tick,
                        faction=ev.faction,
                        kind=ScheduledActionKind.SEPARATE,
                        target=ev.target,
                        value=None,
                        source=CommandSource.QUEUED_SCHEDULE,
                        command_id=ev.command_id,
                        actor_id=None,
                    )
                    continue

                key = (ev.faction, ev.target)
                if ev.is_interval_end:
                    cur = self._active_queued.get(key)
                    if cur is not None and cur[0] == ev.command_id:
                        self._active_queued.pop(key, None)
                    sim_time_s = (t - 1) * self._session.timestep_s
                    base_id, base_val = self._scheduled_value_at_unlocked(ev.faction, ev.target, sim_time_s)
                    pending_actuate[key] = (base_id, 0.0 if base_val is None else base_val)
                else:
                    assert ev.value is not None
                    self._active_queued[key] = (ev.command_id, ev.value)
                    pending_actuate[key] = (ev.command_id, ev.value)

            for (faction, channel), (cmd_id, val) in pending_actuate.items():
                if self._is_detached_or_projectile_unlocked(faction, channel):
                    continue

                ov = self._manual_overrides.get((faction, channel))
                if ov is not None and (ov.expires_tick is None or t < ov.expires_tick):
                    policy = self._policies[faction]
                    if policy in (ConflictPolicy.MANUAL_OVERRIDE, ConflictPolicy.MANUAL_OVERRIDE_HOLD):
                        self._record_conflict(
                            tick=t,
                            faction=faction,
                            channel=channel,
                            policy=policy,
                            winner=ConflictWinner.MANUAL,
                            scheduled_command_id=cmd_id,
                            scheduled_value=val,
                            manual_value=ov.value,
                            applied_value=ov.value,
                            actor_id=ov.actor_id,
                            hold_until_tick=ov.expires_tick,
                        )
                        continue
                    if policy is ConflictPolicy.SCHEDULE_PRIORITY:
                        self._manual_overrides.pop((faction, channel), None)
                        self._record_conflict(
                            tick=t,
                            faction=faction,
                            channel=channel,
                            policy=policy,
                            winner=ConflictWinner.SCHEDULE,
                            scheduled_command_id=cmd_id,
                            scheduled_value=val,
                            manual_value=ov.value,
                            applied_value=val,
                            actor_id=ov.actor_id,
                            hold_until_tick=None,
                        )

                clamped = self._validate_and_clamp_value(faction, channel, val)
                self._session.submit_control(faction, channel, clamped, client_tick=t)
                self._buffered_schedule_ticks.setdefault((faction, channel), set()).add(t)
                self._record_dispatch(
                    tick=t,
                    faction=faction,
                    kind=ScheduledActionKind.ACTUATE,
                    target=channel,
                    value=clamped,
                    source=CommandSource.QUEUED_SCHEDULE,
                    command_id=cmd_id,
                    actor_id=None,
                )

        self._dispatched_up_to_tick = horizon

    def _record_conflict(
        self,
        *,
        tick: int,
        faction: PlayerSlot,
        channel: str,
        policy: ConflictPolicy,
        winner: ConflictWinner,
        scheduled_command_id: str | None,
        scheduled_value: float | None,
        manual_value: float,
        applied_value: float | None,
        actor_id: str | None,
        hold_until_tick: int | None,
    ) -> ConflictResolutionRecord:
        rec = ConflictResolutionRecord(
            conflict_index=len(self._conflicts) + 1,
            tick=tick,
            sim_time_s=tick * self._session.timestep_s,
            faction=faction,
            channel=channel,
            policy=policy,
            winner=winner,
            scheduled_command_id=scheduled_command_id,
            scheduled_value=scheduled_value,
            manual_value=manual_value,
            applied_value=applied_value,
            actor_id=actor_id,
            hold_until_tick=hold_until_tick,
        )
        self._conflicts.append(rec)
        return rec

    def _record_dispatch(
        self,
        *,
        tick: int,
        faction: PlayerSlot,
        kind: ScheduledActionKind,
        target: str,
        value: float | None,
        source: CommandSource,
        command_id: str | None,
        actor_id: str | None,
    ) -> DispatchedCommandRecord:
        rec = DispatchedCommandRecord(
            dispatch_index=len(self._dispatched) + 1,
            tick=tick,
            sim_time_s=tick * self._session.timestep_s,
            faction=faction,
            kind=kind,
            target=target,
            value=value,
            source=source,
            command_id=command_id,
            actor_id=actor_id,
        )
        self._dispatched.append(rec)
        return rec


# --- Deterministic Replay & Verification --------------------------------------------------------------------


def replay_scheduled_match(
    p1_project: Project,
    p2_project: Project,
    binding: ScheduleReplayBinding,
    *,
    cache: PartCache | None = None,
    verify: bool = True,
) -> tuple[PvpMatchResult, ReplayVerificationResult]:
    """Deterministically replay a match from its `ScheduleReplayBinding` and verify V4 integrity.

    Validates that both projects match `binding.p1_project_hash` / `binding.p2_project_hash`,
    replays the exact recorded controls and manual separations at their exact server ticks, and
    checks bit-for-bit trajectory equality on matching `PlatformTag`s.
    """
    actual_p1 = project_hash(p1_project)
    actual_p2 = project_hash(p2_project)
    if actual_p1 != binding.p1_project_hash:
        raise ScheduleControlError(
            ScheduleControlErrorCode.REPLAY_MISMATCH,
            f"P1 프로젝트 해시가 리플레이 바인딩과 다릅니다 ({actual_p1} != {binding.p1_project_hash})",
        )
    if actual_p2 != binding.p2_project_hash:
        raise ScheduleControlError(
            ScheduleControlErrorCode.REPLAY_MISMATCH,
            f"P2 프로젝트 해시가 리플레이 바인딩과 다릅니다 ({actual_p2} != {binding.p2_project_hash})",
        )

    cfg = PvpMatchConfig(
        match_id=binding.match_id,
        duration_s=binding.duration_s,
        seed=binding.seed,
        timestep_s=binding.config_timestep_s,
        frame_every_ticks=1 if binding.manual_separations else None,
        min_spawn_clearance_m=binding.min_spawn_clearance_m,
        spawn_distance_m=binding.spawn_distance_m,
        face_each_other=binding.face_each_other,
        ground_friction=binding.ground_friction,
        break_loss_threshold=binding.break_loss_threshold,
    )

    if not binding.manual_separations:
        session = PvpArenaSession(
            p1_project,
            p2_project,
            config=cfg,
            p1_spawn=binding.p1_spawn,
            p2_spawn=binding.p2_spawn,
            controls=binding.recorded_controls,
            cache=cache,
        )
        replayed = session.run()
    else:
        seps_by_tick: dict[int, list[tuple[PlayerSlot, str]]] = {}
        for sep_tick, slot, sep_id in binding.manual_separations:
            seps_by_tick.setdefault(sep_tick, []).append((slot, sep_id))

        session = PvpArenaSession(
            p1_project,
            p2_project,
            config=cfg,
            p1_spawn=binding.p1_spawn,
            p2_spawn=binding.p2_spawn,
            controls=binding.recorded_controls,
            cache=cache,
        )
        for update in session:
            next_tick = update.frame.tick + 1
            for slot, sep_id in seps_by_tick.get(next_tick, ()):
                session.request_separation(slot, sep_id)
            for slot, env in update.envelopes.items():
                session.acknowledge_snapshot(slot, env.tick)
        assert session.result is not None
        replayed = session.result

    replayed_traj_hash = None if replayed.trajectory is None else replayed.trajectory.hash
    if binding.trajectory_hash is not None and replayed.trajectory is not None:
        orig_ev = TrajectoryEvidence(hash=binding.trajectory_hash, platform=binding.platform)
        comp = compare_trajectories(orig_ev, replayed.trajectory)
    else:
        comp = TrajectoryComparison.NOT_COMPARABLE

    verification = ReplayVerificationResult(
        comparison=comp,
        replay_hash_matches=(replayed.replay_hash == binding.replay_hash),
        controls_match=(replayed.controls == binding.recorded_controls),
        breaks_match=(replayed.breaks == binding.recorded_breaks),
        winner_matches=(replayed.winner is binding.winner),
        original_replay_hash=binding.replay_hash,
        replayed_replay_hash=replayed.replay_hash,
        original_trajectory_hash=binding.trajectory_hash,
        replayed_trajectory_hash=replayed_traj_hash,
    )

    if verify and comp is TrajectoryComparison.MISMATCH:
        raise ScheduleControlError(
            ScheduleControlErrorCode.REPLAY_MISMATCH,
            f"동일 플랫폼에서 리플레이 궤적 해시가 일치하지 않습니다 "
            f"({binding.trajectory_hash} != {replayed_traj_hash})",
        )

    return replayed, verification


# --- Single-Run Deterministic Aim Preview (V1 "1회 실행") ---------------------------------------------------


def preview_scheduled_aim(
    p1_project: Project,
    p2_project: Project,
    *,
    faction: PlayerSlot,
    scheduled_commands: Sequence[ScheduledCommand] = (),
    planned_controls: Sequence[PvpControlInput] = (),
    config: PvpMatchConfig | None = None,
    p1_spawn: SpawnTransform | None = None,
    p2_spawn: SpawnTransform | None = None,
    cache: PartCache | None = None,
) -> ScheduleAimPreview:
    """Run ONE deterministic preview of `faction`'s schedule / planned controls using the exact same physics model.

    Always returns a `ScheduleAimPreview` explicitly tagged `"1회 실행"` (`verdict_status`,
    `AIM_PREVIEW_SINGLE_RUN_LABEL`), `is_single_run=True`, and `is_statistical_verdict=False`.
    Rejects any opponent-faction command, safety-line violation, or projectile control attempt.
    """
    for cmd in scheduled_commands:
        if cmd.faction is not faction:
            raise ScheduleControlError(
                ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN,
                f"조준 미리보기는 {faction.value} 진영의 스케줄 명령만 포함할 수 있습니다 (받은 진영: {cmd.faction.value})",
            )
    for ctrl in planned_controls:
        _check_safety_text(ctrl.channel, "channel")
        if _looks_like_projectile_target(ctrl.channel):
            raise ScheduleControlError(
                ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN,
                f"발사·분리된 투사체({ctrl.channel!r})에는 조준 제어 입력을 넣을 수 없습니다",
            )
        if ctrl.player is not faction:
            raise ScheduleControlError(
                ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN,
                f"조준 미리보기는 {faction.value} 진영의 입력만 포함할 수 있습니다 (받은 진영: {ctrl.player.value})",
            )

    cfg = config or PvpMatchConfig(match_id="schedule-aim-preview", duration_s=1.0)
    session = PvpArenaSession(
        p1_project,
        p2_project,
        config=cfg,
        p1_spawn=p1_spawn,
        p2_spawn=p2_spawn,
        cache=cache,
    )

    sched_cfg = ScheduleControlConfig(
        p1_mode=ControlMode.HYBRID if faction is PlayerSlot.P1 else ControlMode.SCHEDULE,
        p2_mode=ControlMode.HYBRID if faction is PlayerSlot.P2 else ControlMode.SCHEDULE,
    )
    controller = ScheduleController(session, config=sched_cfg)
    for cmd in scheduled_commands:
        controller.enqueue_command(cmd)
    for ctrl in planned_controls:
        controller.submit_manual_override(
            ctrl.player,
            ctrl.channel,
            ctrl.value,
            seq=ctrl.seq,
            client_tick=ctrl.client_tick,
        )

    root_body = next(
        b.id for b in session.arena.tree.bodies if b.parent is None and session.arena.body_owner[b.id] is faction
    )
    faction_bodies = [b.id for b in session.arena.tree.bodies if session.arena.body_owner[b.id] is faction]
    sample_ticks: list[int] = []
    sample_times_s: list[float] = []
    tracks: dict[str, list[tuple[float, float, float]]] = {bid: [] for bid in faction_bodies}

    for update in controller.iter_ticks():
        sample_ticks.append(update.frame.tick)
        sample_times_s.append(update.frame.sim_time_s)
        pose_map = {p.body: (p.position.x, p.position.y, p.position.z) for p in update.frame.poses}
        for bid in faction_bodies:
            if bid in pose_map:
                tracks[bid].append(pose_map[bid])

    assert session.result is not None
    traj_hash = None if session.result.trajectory is None else session.result.trajectory.hash
    body_tracks = tuple(
        BodyPreviewTrack(
            body=bid,
            faction=session.arena.body_owner.get(bid),
            positions=tuple(tracks[bid]),
        )
        for bid in faction_bodies
    )

    return ScheduleAimPreview(
        faction=faction,
        planet=session.arena.planet,  # type: ignore[arg-type]
        duration_s=cfg.duration_s,
        timestep_s=session.timestep_s,
        sample_ticks=tuple(sample_ticks),
        sample_times_s=tuple(sample_times_s),
        root_body=root_body,
        root_positions=tuple(tracks[root_body]),
        body_tracks=body_tracks,
        scheduled_commands=controller.scheduled_commands(faction),
        planned_controls=session.recorded_controls,
        platform=session.platform,
        trajectory_hash=traj_hash,
    )


__all__ = [
    "AIM_PREVIEW_SINGLE_RUN_LABEL",
    "DEFAULT_MANUAL_OVERRIDE_HOLD_S",
    "DEFAULT_MAX_COMMANDS_PER_FACTION",
    "MANUAL_PILOTING_SINGLE_RUN_LABEL",
    "NO_GUIDANCE_SAFETY_LABEL",
    "SCHEDULE_CONTROL_SCHEMA_VERSION",
    "SCHEDULE_ONLY_DUEL_LABEL",
    "SINGLE_RUN_PREVIEW_TAG",
    "BodyPreviewTrack",
    "CommandSource",
    "ConflictPolicy",
    "ConflictResolutionRecord",
    "ConflictWinner",
    "DispatchedCommandRecord",
    "ReplayVerificationResult",
    "ScheduleAimPreview",
    "ScheduleControlConfig",
    "ScheduleControlError",
    "ScheduleControlErrorCode",
    "ScheduleController",
    "ScheduleReplayBinding",
    "ScheduledActionKind",
    "ScheduledCommand",
    "preview_scheduled_aim",
    "replay_pvp_match",
    "replay_scheduled_match",
]
