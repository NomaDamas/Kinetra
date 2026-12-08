"""Faction control, per-player manual piloting, spectator views, pause/resume, and control authority transfer (CB-06b, #324).

Implements the server-authoritative faction & manual piloting layer on top of
`kinetra_engine.pvp.session.PvpArenaSession`:

- **Safety line** (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
  combat ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance,
  no auto-tracking / auto-aim / AI targeting controllers. Fired/separated free projectiles never
  receive manual control inputs (only actuators bound to a faction's design channels can be driven).
- **V1 honest reporting**: Manual piloting matches are always explicitly tagged as a single play
  execution (`MANUAL_PILOTING_SINGLE_RUN_LABEL`, `PLAY_PHYSICS_LABEL`, `GAME_PHYSICS_SAFETY_LABEL`),
  never as a statistical verdict. Aim/trajectory preview runs are single-run deterministic previews
  tagged with `AIM_PREVIEW_SINGLE_RUN_LABEL` ("1회 실행").
- **Faction & team assignment (`Faction`, `ParticipantRole`, `ControlMode`)**:
  - Supports two competing factions (`PlayerSlot.P1`, `PlayerSlot.P2`) plus neutral spectators
    (`ParticipantRole.SPECTATOR`).
  - Each faction may be driven in `ControlMode.MANUAL` (human pilot), `ControlMode.SCHEDULE`
    (pre-authored `DesignSpec` control schedule only), or `ControlMode.HYBRID` (schedule baseline
    with live manual overrides).
  - Enforces strict faction isolation: a participant assigned to one faction cannot command the
    opponent's actuators or separators; spectators are strictly read-only and cannot issue control
    commands, separations, or unauthorized authority changes.
- **Per-player control channels**:
  - Tracks per-channel ownership, active pilot, enable/disable locks, rate-independent latest value,
    and channel-level or faction-level sub-delegation (e.g., co-pilots assigned disjoint channel sets
    on the same team without ever crossing faction boundaries).
  - Routes validated commands into `PvpArenaSession.submit_control` (or records/validates them in
    standalone mode) with sequence monotonicity checks and lag-comp `client_tick` pass-through.
  - Explicitly rejects any attempt to drive released/separated free bodies or projectiles
    (`is_projectile_or_detached_target` / unknown channel -> `FactionControlError`).
- **Spectator view (`SpectatorView`, `SpectatorCameraMode`)**:
  - Read-only projections (`FREE`, `FOLLOW_P1`, `FOLLOW_P2`, `OVERVIEW`) computed from `PvpTickUpdate`
    frames and session state: body poses grouped by faction, active pilots, control modes, pause
    state, break events, and match honesty labels — never mutating simulation state or physics.
- **Match pause / resume (`MatchPauseState`)**:
  - Supports pausing and resuming an active match with recorded audit trail (`PauseEvent`),
    blocking live manual control inputs while paused (optional queue rejection), tracking total
    paused wall-clock duration, and preserving deterministic simulation tick continuity on resume
    (pausing freezes stepping without altering physics trajectories — V4).
- **Control authority transfer (`AuthorityTransferRecord`)**:
  - Transfers active piloting authority for a faction (or a specific channel subset) to another
    participant on the same faction (or promotes a spectator to an open faction seat when
    authorized by host/current controller), or hands off between `MANUAL` and `SCHEDULE` modes.
  - Rejects unauthorized transfers, cross-faction hijacking, transfers while match is finalized,
    and duplicate/no-op transfers with structured `FactionControlError`.

All default numeric limits carry explicit `기본값` (`Badge.DEFAULT`) provenance; no planet gravity
or liquid density constants are hardcoded anywhere in this module.
"""

from __future__ import annotations

import hashlib
import json
import math
import threading
import time
from collections.abc import Callable, Iterator, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import Badge, Frame, Project
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_TICK

from .models import (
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
    SpawnTransform,
)
from .session import PvpArenaSession, PvpTickUpdate

# --- Labels & constants (badge: 기본값; no planet gravity or liquid density literals) -----------------------

FACTION_CONTROL_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of faction-control snapshots and audit payloads."""

MANUAL_PILOTING_SINGLE_RUN_LABEL = "수동 조종 대결: 1회 실행. 판정이 아닙니다"
"""V1 honesty label attached whenever any faction uses manual piloting."""

AIM_PREVIEW_SINGLE_RUN_LABEL = "조준 미리보기: 같은 모델의 1회 실행 (판정이 아닙니다)"
"""V1 honesty label attached to single-run manual aim/trajectory previews."""

NO_GUIDANCE_SAFETY_LABEL = "자동 추적·유도·자동 조준 없음: 발사된 투사체에는 제어 입력이 들어가지 않습니다"
"""Safety-line disclosure confirming manual/schedule control only and zero projectile guidance."""

DEFAULT_MAX_PILOTS_PER_FACTION = 4
"""Default maximum number of human participants assignable to a single faction (badge: 기본값)."""

DEFAULT_MAX_SPECTATORS = 32
"""Default maximum number of read-only spectators in one match room (badge: 기본값)."""

DEFAULT_MAX_PAUSE_COUNT = 20
"""Default maximum number of pause/resume cycles allowed in a match (badge: 기본값)."""

DEFAULT_MAX_AUTHORITY_TRANSFERS = 64
"""Default maximum number of recorded control-authority transfers per match (badge: 기본값)."""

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
)

_ActorId = Annotated[str, Field(min_length=1, max_length=64)]
_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=128)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Exceptions & Enums --------------------------------------------------------------------------------------


class FactionControlErrorCode(StrEnum):
    """Machine-readable error codes for faction assignment, piloting, pause, and transfer rejections."""

    SAFETY_VIOLATION = "safety_violation"
    UNKNOWN_PARTICIPANT = "unknown_participant"
    DUPLICATE_PARTICIPANT = "duplicate_participant"
    FACTION_CAPACITY_EXCEEDED = "faction_capacity_exceeded"
    SPECTATOR_CAPACITY_EXCEEDED = "spectator_capacity_exceeded"
    SPECTATOR_CANNOT_CONTROL = "spectator_cannot_control"
    CROSS_FACTION_FORBIDDEN = "cross_faction_forbidden"
    UNAUTHORIZED_PILOT = "unauthorized_pilot"
    CHANNEL_NOT_OWNED = "channel_not_owned"
    CHANNEL_DISABLED = "channel_disabled"
    PROJECTILE_CONTROL_FORBIDDEN = "projectile_control_forbidden"
    SCHEDULE_ONLY_FACTION = "schedule_only_faction"
    MATCH_PAUSED = "match_paused"
    MATCH_NOT_PAUSED = "match_not_paused"
    MATCH_ALREADY_PAUSED = "match_already_paused"
    MATCH_FINALIZED = "match_finalized"
    PAUSE_LIMIT_EXCEEDED = "pause_limit_exceeded"
    TRANSFER_FORBIDDEN = "transfer_forbidden"
    TRANSFER_LIMIT_EXCEEDED = "transfer_limit_exceeded"
    STALE_SEQUENCE = "stale_sequence"
    INVALID_CONTROL_VALUE = "invalid_control_value"
    NO_ACTIVE_SESSION = "no_active_session"
    INVALID_SPECTATOR_VIEW = "invalid_spectator_view"


class FactionControlError(PvpError):
    """Raised when a faction control, piloting, spectator, pause, or transfer operation is rejected."""

    def __init__(self, code: FactionControlErrorCode, message: str) -> None:
        super().__init__(f"[{code.value}] {message}")
        self.code = code
        self.detail = message


class ParticipantRole(StrEnum):
    """Role of a connected participant in a PvP match room."""

    PILOT = "pilot"
    """Active controller for their assigned faction (or specific channels within that faction)."""

    COPILOT = "copilot"
    """Secondary team member on a faction; controls only explicitly delegated channels unless promoted."""

    SPECTATOR = "spectator"
    """Strictly read-only observer; cannot send actuator inputs or separate joints."""


class ControlMode(StrEnum):
    """How a faction's actuators are driven during a match."""

    MANUAL = "manual"
    """Human participant(s) submit live manual control inputs; single-run play physics (not a verdict)."""

    SCHEDULE = "schedule"
    """Driven purely by the DesignSpec's pre-authored control schedule; live manual inputs are rejected."""

    HYBRID = "hybrid"
    """Pre-authored schedule runs as baseline while authorized pilot(s) may submit live manual overrides."""


class MatchPauseState(StrEnum):
    """Runtime execution state of the controlled PvP match."""

    RUNNING = "running"
    PAUSED = "paused"
    FINALIZED = "finalized"


class SpectatorCameraMode(StrEnum):
    """Read-only camera projection mode for a spectator (V4: camera only, never alters trajectories)."""

    OVERVIEW = "overview"
    FOLLOW_P1 = "follow_p1"
    FOLLOW_P2 = "follow_p2"
    FREE = "free"


class AuthorityTransferReason(StrEnum):
    """Auditable reason for transferring control authority."""

    VOLUNTARY_HANDOFF = "voluntary_handoff"
    HOST_REASSIGNMENT = "host_reassignment"
    PILOT_DISCONNECT = "pilot_disconnect"
    COPILOT_PROMOTION = "copilot_promotion"
    MODE_SWITCH = "mode_switch"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _check_safety_text(text: str, field_name: str) -> None:
    lowered = text.casefold()
    for token in _FORBIDDEN_SAFETY_TOKENS:
        if token in lowered:
            raise FactionControlError(
                FactionControlErrorCode.SAFETY_VIOLATION,
                f"안전선 위반 ({field_name}): 금칙어 {token!r}는 허용되지 않습니다 "
                "(게임 수준 운동에너지·충돌·결합 파단 및 수동/스케줄 제어만 허용)",
            )


# --- Immutable Data Models -----------------------------------------------------------------------------------


class FactionControlConfig(_Strict):
    """Policy limits for one `FactionController` match room."""

    max_pilots_per_faction: _PositiveInt = DEFAULT_MAX_PILOTS_PER_FACTION
    max_spectators: _NonNegativeInt = DEFAULT_MAX_SPECTATORS
    max_pause_count: _NonNegativeInt = DEFAULT_MAX_PAUSE_COUNT
    max_authority_transfers: _NonNegativeInt = DEFAULT_MAX_AUTHORITY_TRANSFERS
    allow_pilot_pause: bool = True
    """When True, any active faction primary pilot (in addition to the room host) may pause/resume."""
    enforce_monotonic_seq: bool = True
    """When True, strictly rejects out-of-order/duplicate `seq` numbers per participant."""
    p1_mode: ControlMode = ControlMode.MANUAL
    p2_mode: ControlMode = ControlMode.SCHEDULE
    badge: Literal[Badge.DEFAULT, Badge.DECLARED] = Badge.DEFAULT


class ParticipantInfo(_Strict):
    """Snapshot of one participant registered with `FactionController`."""

    participant_id: _ActorId
    display_name: _NonEmpty
    role: ParticipantRole
    faction: PlayerSlot | None = None
    is_host: bool = False
    delegated_channels: tuple[str, ...] = ()
    """Explicit subset of original channel IDs for a `COPILOT` (empty for `PILOT` = all faction channels, or `SPECTATOR`)."""
    last_seq: int | None = None
    connected: bool = True

    @model_validator(mode="after")
    def _validate_role_faction(self) -> ParticipantInfo:
        _check_safety_text(self.participant_id, "participant_id")
        _check_safety_text(self.display_name, "display_name")
        if self.role is ParticipantRole.SPECTATOR:
            if self.faction is not None:
                raise ValueError("spectator must not be assigned to a faction")
            if self.delegated_channels:
                raise ValueError("spectator must not hold delegated channels")
        else:
            if self.faction is None:
                raise ValueError(f"role {self.role.value!r} requires a faction (p1 or p2)")
        return self


class ChannelControlState(_Strict):
    """Per-player/per-faction control channel status and routing metadata."""

    faction: PlayerSlot
    channel: _Id
    arena_channel: _Id
    enabled: bool = True
    owner_participant_id: _ActorId | None = None
    """Specific participant assigned to this channel (None = faction's active primary pilot)."""
    last_value: _Finite | None = None
    last_tick: _Tick | None = None
    last_actor_id: _ActorId | None = None
    command_count: _NonNegativeInt = 0


class PauseEvent(_Strict):
    """Immutable audit record of a match pause or resume transition."""

    event_index: _PositiveInt
    action: Literal["pause", "resume"]
    actor_id: _ActorId
    sim_tick: _Tick
    wall_time_s: _NonNegative
    reason: _NonEmpty
    paused_duration_s: _NonNegative = 0.0
    """Non-zero only on `resume` events: wall-clock seconds elapsed during the preceding pause."""


class AuthorityTransferRecord(_Strict):
    """Immutable audit record of a control-authority transfer within a faction or mode switch."""

    transfer_index: _PositiveInt
    faction: PlayerSlot
    previous_controller_id: _ActorId | None
    new_controller_id: _ActorId | None
    initiated_by: _ActorId
    reason: AuthorityTransferReason
    sim_tick: _Tick
    channels: tuple[str, ...] = ()
    """Empty tuple means full faction primary-pilot authority; non-empty means channel-scoped delegation."""
    previous_mode: ControlMode
    new_mode: ControlMode


class FactionStateSnapshot(_Strict):
    """Read-only summary of one faction's control assignment and channels."""

    faction: PlayerSlot
    control_mode: ControlMode
    primary_pilot_id: _ActorId | None
    member_ids: tuple[_ActorId, ...]
    channels: tuple[ChannelControlState, ...]
    separators: tuple[str, ...]
    manual_command_count: _NonNegativeInt
    manual_control_used: bool


class SpectatorCamera(_Strict):
    """Per-spectator read-only camera preference (V4: camera/view only, never modifies trajectories)."""

    spectator_id: _ActorId
    mode: SpectatorCameraMode = SpectatorCameraMode.OVERVIEW
    focus_body: str | None = None
    position: tuple[_Finite, _Finite, _Finite] | None = None
    look_at: tuple[_Finite, _Finite, _Finite] | None = None


class SpectatorBodyPose(_Strict):
    """One body pose projected into a read-only spectator frame."""

    body: str
    faction: PlayerSlot | None
    position: tuple[_Finite, _Finite, _Finite]
    orientation: tuple[_Finite, _Finite, _Finite, _Finite]


class SpectatorView(_Strict):
    """Immutable read-only spectator projection of a live or paused PvP match tick.

    Guarantees V4 (camera/view projection only; trajectories untouched) and V1 honesty labels.
    """

    schema_version: Literal[1] = FACTION_CONTROL_SCHEMA_VERSION
    spectator_id: _ActorId
    camera: SpectatorCamera
    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    tick: _Tick
    sim_time_s: _NonNegative
    pause_state: MatchPauseState
    total_paused_s: _NonNegative
    p1: FactionStateSnapshot
    p2: FactionStateSnapshot
    bodies: tuple[SpectatorBodyPose, ...]
    recent_breaks: tuple[PvpBreakEvent, ...]
    spectator_count: _NonNegativeInt
    is_read_only: Literal[True] = True
    is_statistical_verdict: Literal[False] = False
    labels: tuple[str, ...] = ()


class AimPreviewTrajectory(_Strict):
    """Single-run deterministic aim/trajectory preview for a faction's planned control sequence (V1).

    Explicitly marked as a single preview run (`AIM_PREVIEW_SINGLE_RUN_LABEL`), never a verdict.
    """

    faction: PlayerSlot
    planet: Literal["earth", "mars", "moon"]
    duration_s: _Finite
    timestep_s: _Finite
    sample_ticks: tuple[_Tick, ...]
    root_positions: tuple[tuple[_Finite, _Finite, _Finite], ...]
    planned_controls: tuple[PvpRecordedControl, ...]
    is_single_run: Literal[True] = True
    is_statistical_verdict: Literal[False] = False
    labels: tuple[str, ...] = (
        AIM_PREVIEW_SINGLE_RUN_LABEL,
        PLAY_PHYSICS_LABEL,
        GAME_PHYSICS_SAFETY_LABEL,
        NO_GUIDANCE_SAFETY_LABEL,
    )


class FactionMatchSummary(_Strict):
    """Auditable control & governance summary attached alongside a completed `PvpMatchResult`."""

    schema_version: Literal[1] = FACTION_CONTROL_SCHEMA_VERSION
    match_id: _NonEmpty
    p1_mode: ControlMode
    p2_mode: ControlMode
    any_manual_control: bool
    p1_manual_commands: _NonNegativeInt
    p2_manual_commands: _NonNegativeInt
    pause_events: tuple[PauseEvent, ...]
    total_paused_s: _NonNegative
    authority_transfers: tuple[AuthorityTransferRecord, ...]
    spectators_seen: tuple[_ActorId, ...]
    is_statistical_verdict: Literal[False] = False
    labels: tuple[str, ...]
    audit_hash: Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]


# --- Internal mutable bookkeeping ---------------------------------------------------------------------------


class _ParticipantRecord:
    __slots__ = (
        "participant_id",
        "display_name",
        "role",
        "faction",
        "is_host",
        "delegated_channels",
        "last_seq",
        "connected",
    )

    def __init__(
        self,
        participant_id: str,
        display_name: str,
        role: ParticipantRole,
        faction: PlayerSlot | None,
        is_host: bool,
        delegated_channels: set[str],
    ) -> None:
        self.participant_id = participant_id
        self.display_name = display_name
        self.role = role
        self.faction = faction
        self.is_host = is_host
        self.delegated_channels = set(delegated_channels)
        self.last_seq: int | None = None
        self.connected = True

    def snapshot(self) -> ParticipantInfo:
        return ParticipantInfo(
            participant_id=self.participant_id,
            display_name=self.display_name,
            role=self.role,
            faction=self.faction,
            is_host=self.is_host,
            delegated_channels=tuple(sorted(self.delegated_channels)),
            last_seq=self.last_seq,
            connected=self.connected,
        )


class _ChannelRecord:
    __slots__ = (
        "faction",
        "channel",
        "arena_channel",
        "enabled",
        "owner_participant_id",
        "last_value",
        "last_tick",
        "last_actor_id",
        "command_count",
    )

    def __init__(self, faction: PlayerSlot, channel: str, arena_channel: str) -> None:
        self.faction = faction
        self.channel = channel
        self.arena_channel = arena_channel
        self.enabled = True
        self.owner_participant_id: str | None = None
        self.last_value: float | None = None
        self.last_tick: int | None = None
        self.last_actor_id: str | None = None
        self.command_count = 0

    def snapshot(self) -> ChannelControlState:
        return ChannelControlState(
            faction=self.faction,
            channel=self.channel,
            arena_channel=self.arena_channel,
            enabled=self.enabled,
            owner_participant_id=self.owner_participant_id,
            last_value=self.last_value,
            last_tick=self.last_tick,
            last_actor_id=self.last_actor_id,
            command_count=self.command_count,
        )


# --- Main Controller -----------------------------------------------------------------------------------------


class FactionController:
    """Server-authoritative faction control, manual piloting, spectator view, pause/resume, and authority transfer.

    Wraps a `PvpArenaSession` (preserving deterministic stepping, lag compensation, and V4 replay
    integrity) while adding multi-participant governance:

    1. **Team / faction assignment**: Assign participants to `PlayerSlot.P1`, `PlayerSlot.P2`, or
       read-only `ParticipantRole.SPECTATOR`, with optional per-channel `COPILOT` delegation.
    2. **Per-player control channels**: Route validated manual inputs to each faction's own actuator
       channels only; forbid cross-faction commands, spectator commands, disabled channels, and any
       input aimed at separated/free projectiles.
    3. **Spectator view**: Generate immutable read-only `SpectatorView` snapshots with per-spectator
       camera preferences (`OVERVIEW`, `FOLLOW_P1`, `FOLLOW_P2`, `FREE`).
    4. **Match pause / resume**: Pause and resume stepping deterministically (blocking manual control
       while paused, tracking wall-clock pause durations, and emitting auditable `PauseEvent`s).
    5. **Control authority transfer**: Hand off primary pilot authority, delegate/revoke specific
       channels, promote spectators or co-pilots, or switch a faction between `MANUAL`, `SCHEDULE`,
       and `HYBRID` modes with full audit trail.
    """

    def __init__(
        self,
        session: PvpArenaSession,
        *,
        config: FactionControlConfig | None = None,
        clock: Callable[[], float] | None = None,
    ) -> None:
        self._session = session
        self._config = config or FactionControlConfig()
        self._clock: Callable[[], float] = clock or time.monotonic
        self._lock = threading.RLock()

        # Faction control modes & active primary pilots
        self._modes: dict[PlayerSlot, ControlMode] = {
            PlayerSlot.P1: self._config.p1_mode,
            PlayerSlot.P2: self._config.p2_mode,
        }
        self._primary_pilot: dict[PlayerSlot, str | None] = {
            PlayerSlot.P1: None,
            PlayerSlot.P2: None,
        }
        self._manual_cmd_counts: dict[PlayerSlot, int] = {
            PlayerSlot.P1: 0,
            PlayerSlot.P2: 0,
        }
        self._manual_control_used: dict[PlayerSlot, bool] = {
            PlayerSlot.P1: False,
            PlayerSlot.P2: False,
        }

        # Participants & spectator cameras
        self._participants: dict[str, _ParticipantRecord] = {}
        self._spectator_cameras: dict[str, SpectatorCamera] = {}
        self._spectators_seen: set[str] = set()

        # Per-faction channel registry built directly from the compiled ArenaScene
        self._channels: dict[PlayerSlot, dict[str, _ChannelRecord]] = {
            PlayerSlot.P1: {},
            PlayerSlot.P2: {},
        }
        for slot in (PlayerSlot.P1, PlayerSlot.P2):
            for orig_ch, arena_ch in sorted(session.arena.player_channels[slot].items()):
                self._channels[slot][orig_ch] = _ChannelRecord(slot, orig_ch, arena_ch)

        # Pause / resume state & audit log
        self._pause_state: MatchPauseState = MatchPauseState.RUNNING
        self._paused_at_wall_s: float | None = None
        self._total_paused_s: float = 0.0
        self._pause_events: list[PauseEvent] = []
        self._pause_count: int = 0
        self._pause_cond = threading.Condition(self._lock)

        # Control authority transfer audit log
        self._transfers: list[AuthorityTransferRecord] = []

        # Track latest tick / frame / breaks for read-only spectator views
        self._latest_tick: int = 0
        self._latest_update: PvpTickUpdate | None = None
        self._all_breaks: list[PvpBreakEvent] = []
        # Track bodies released from joints (e.g., broken parts or separated projectiles) so any
        # control attempt targeting them is explicitly rejected with PROJECTILE_CONTROL_FORBIDDEN.
        self._detached_bodies: set[str] = set()

    # --- Properties ------------------------------------------------------------------------------------------

    @property
    def session(self) -> PvpArenaSession:
        return self._session

    @property
    def config(self) -> FactionControlConfig:
        return self._config

    @property
    def pause_state(self) -> MatchPauseState:
        with self._lock:
            return self._pause_state

    @property
    def is_paused(self) -> bool:
        with self._lock:
            return self._pause_state is MatchPauseState.PAUSED

    @property
    def total_paused_s(self) -> float:
        with self._lock:
            extra = 0.0
            if self._pause_state is MatchPauseState.PAUSED and self._paused_at_wall_s is not None:
                extra = max(0.0, self._clock() - self._paused_at_wall_s)
            return self._total_paused_s + extra

    @property
    def pause_events(self) -> tuple[PauseEvent, ...]:
        with self._lock:
            return tuple(self._pause_events)

    @property
    def authority_transfers(self) -> tuple[AuthorityTransferRecord, ...]:
        with self._lock:
            return tuple(self._transfers)

    @property
    def current_tick(self) -> int:
        with self._lock:
            return self._latest_tick

    def control_mode(self, faction: PlayerSlot) -> ControlMode:
        with self._lock:
            return self._modes[faction]

    def primary_pilot(self, faction: PlayerSlot) -> str | None:
        with self._lock:
            return self._primary_pilot[faction]

    # --- 1. Team / Faction Assignment -----------------------------------------------------------------------

    def assign_participant(
        self,
        participant_id: str,
        *,
        role: ParticipantRole,
        faction: PlayerSlot | None = None,
        display_name: str | None = None,
        is_host: bool = False,
        delegated_channels: Sequence[str] = (),
    ) -> ParticipantInfo:
        """Register a participant as a faction `PILOT`, `COPILOT`, or read-only `SPECTATOR`.

        - The first `PILOT` assigned to a faction automatically becomes that faction's primary pilot.
        - Assigning a second `PILOT` to a faction with an existing primary pilot demotes the new
          entrant only if explicitly requested via `transfer_authority`; otherwise both are team
          members and only the primary pilot holds default faction-wide authority.
        - `COPILOT` must specify (or later be delegated) channels belonging strictly to `faction`.
        - `SPECTATOR` must have `faction=None` and `delegated_channels=()`.
        """
        _check_safety_text(participant_id, "participant_id")
        name = display_name or participant_id
        _check_safety_text(name, "display_name")

        if role is ParticipantRole.SPECTATOR:
            if faction is not None:
                raise FactionControlError(
                    FactionControlErrorCode.INVALID_SPECTATOR_VIEW,
                    "관전자(spectator)는 특정 진영(p1/p2)에 배정할 수 없습니다",
                )
            if delegated_channels:
                raise FactionControlError(
                    FactionControlErrorCode.SPECTATOR_CANNOT_CONTROL,
                    "관전자(spectator)에게는 제어 채널을 위임할 수 없습니다",
                )
        else:
            if faction is None:
                raise FactionControlError(
                    FactionControlErrorCode.UNAUTHORIZED_PILOT,
                    f"역할 {role.value!r}은(는) 진영(p1 또는 p2) 배정이 필요합니다",
                )

        with self._lock:
            self._require_not_finalized()
            if participant_id in self._participants:
                raise FactionControlError(
                    FactionControlErrorCode.DUPLICATE_PARTICIPANT,
                    f"참가자 {participant_id!r}는 이미 등록되어 있습니다",
                )

            if role is ParticipantRole.SPECTATOR:
                cur_specs = sum(1 for p in self._participants.values() if p.role is ParticipantRole.SPECTATOR)
                if cur_specs >= self._config.max_spectators:
                    raise FactionControlError(
                        FactionControlErrorCode.SPECTATOR_CAPACITY_EXCEEDED,
                        f"관전자 상한({self._config.max_spectators}명)을 초과했습니다",
                    )
                rec = _ParticipantRecord(
                    participant_id=participant_id,
                    display_name=name,
                    role=ParticipantRole.SPECTATOR,
                    faction=None,
                    is_host=is_host,
                    delegated_channels=set(),
                )
                self._participants[participant_id] = rec
                self._spectator_cameras[participant_id] = SpectatorCamera(spectator_id=participant_id)
                self._spectators_seen.add(participant_id)
                return rec.snapshot()

            assert faction is not None
            cur_team = sum(1 for p in self._participants.values() if p.faction is faction)
            if cur_team >= self._config.max_pilots_per_faction:
                raise FactionControlError(
                    FactionControlErrorCode.FACTION_CAPACITY_EXCEEDED,
                    f"진영 {faction.value}의 최대 참가자 수({self._config.max_pilots_per_faction}명)를 초과했습니다",
                )

            delegated: set[str] = set()
            for ch in delegated_channels:
                self._validate_faction_channel(faction, ch)
                delegated.add(ch)

            rec = _ParticipantRecord(
                participant_id=participant_id,
                display_name=name,
                role=role,
                faction=faction,
                is_host=is_host,
                delegated_channels=delegated,
            )
            self._participants[participant_id] = rec

            if role is ParticipantRole.PILOT and self._primary_pilot[faction] is None:
                self._primary_pilot[faction] = participant_id

            for ch in delegated:
                self._channels[faction][ch].owner_participant_id = participant_id

            return rec.snapshot()

    def remove_participant(
        self,
        participant_id: str,
        *,
        fallback_pilot_id: str | None = None,
    ) -> ParticipantInfo:
        """Remove (disconnect) a participant, safely handing off primary pilot authority if needed."""
        with self._lock:
            rec = self._require_participant(participant_id)
            snap = rec.snapshot()
            faction = rec.faction

            # Release any channel-specific ownership held by this participant
            if faction is not None:
                for ch_rec in self._channels[faction].values():
                    if ch_rec.owner_participant_id == participant_id:
                        ch_rec.owner_participant_id = None

            del self._participants[participant_id]
            self._spectator_cameras.pop(participant_id, None)

            if faction is not None and self._primary_pilot[faction] == participant_id:
                new_primary: str | None = None
                if fallback_pilot_id is not None:
                    fb = self._require_participant(fallback_pilot_id)
                    if fb.faction is not faction:
                        raise FactionControlError(
                            FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                            f"대체 조종자 {fallback_pilot_id!r}는 진영 {faction.value} 소속이 아닙니다",
                        )
                    fb.role = ParticipantRole.PILOT
                    new_primary = fallback_pilot_id
                else:
                    # Pick another pilot on the same faction, or promote a co-pilot if available
                    candidates = [
                        p
                        for p in self._participants.values()
                        if p.faction is faction and p.role is ParticipantRole.PILOT
                    ]
                    if not candidates:
                        candidates = [
                            p
                            for p in self._participants.values()
                            if p.faction is faction and p.role is ParticipantRole.COPILOT
                        ]
                    if candidates:
                        candidates.sort(key=lambda p: p.participant_id)
                        chosen = candidates[0]
                        chosen.role = ParticipantRole.PILOT
                        new_primary = chosen.participant_id

                prev_mode = self._modes[faction]
                self._primary_pilot[faction] = new_primary
                # If no human remains on a MANUAL faction, keep mode explicit or fall back safely in audit
                self._record_transfer(
                    faction=faction,
                    previous_controller_id=participant_id,
                    new_controller_id=new_primary,
                    initiated_by=participant_id,
                    reason=AuthorityTransferReason.PILOT_DISCONNECT,
                    channels=(),
                    previous_mode=prev_mode,
                    new_mode=prev_mode,
                )

            return snap

    def participant(self, participant_id: str) -> ParticipantInfo:
        """Return immutable info snapshot for one registered participant."""
        with self._lock:
            return self._require_participant(participant_id).snapshot()

    def participants(self, *, faction: PlayerSlot | None = None, role: ParticipantRole | None = None) -> tuple[ParticipantInfo, ...]:
        """List registered participants filtered optionally by `faction` and/or `role`."""
        with self._lock:
            out = [
                p.snapshot()
                for p in self._participants.values()
                if (faction is None or p.faction is faction) and (role is None or p.role is role)
            ]
            out.sort(key=lambda info: info.participant_id)
            return tuple(out)

    def faction_state(self, faction: PlayerSlot) -> FactionStateSnapshot:
        """Return an immutable snapshot of `faction`'s control mode, pilots, and channels."""
        with self._lock:
            members = tuple(sorted(p.participant_id for p in self._participants.values() if p.faction is faction))
            channels = tuple(ch.snapshot() for _, ch in sorted(self._channels[faction].items()))
            return FactionStateSnapshot(
                faction=faction,
                control_mode=self._modes[faction],
                primary_pilot_id=self._primary_pilot[faction],
                member_ids=members,
                channels=channels,
                separators=self._session.separators_for(faction),
                manual_command_count=self._manual_cmd_counts[faction],
                manual_control_used=self._manual_control_used[faction],
            )

    # --- 2. Per-Player Control Channels & Manual Piloting ---------------------------------------------------

    def channels_for_participant(self, participant_id: str) -> tuple[str, ...]:
        """Return the original channel IDs that `participant_id` is currently authorized to drive."""
        with self._lock:
            rec = self._require_participant(participant_id)
            if rec.role is ParticipantRole.SPECTATOR or rec.faction is None:
                return ()
            faction = rec.faction
            if self._modes[faction] is ControlMode.SCHEDULE:
                return ()
            authorized: list[str] = []
            for ch_id, ch_rec in sorted(self._channels[faction].items()):
                if not ch_rec.enabled:
                    continue
                if self._can_control_channel(rec, ch_rec):
                    authorized.append(ch_id)
            return tuple(authorized)

    def set_channel_enabled(
        self,
        actor_id: str,
        faction: PlayerSlot,
        channel: str,
        *,
        enabled: bool,
    ) -> ChannelControlState:
        """Enable or disable a specific control channel for `faction` (host or faction primary pilot only)."""
        with self._lock:
            self._require_not_finalized()
            actor = self._require_participant(actor_id)
            if not (actor.is_host or (actor.faction is faction and self._primary_pilot[faction] == actor_id)):
                raise FactionControlError(
                    FactionControlErrorCode.UNAUTHORIZED_PILOT,
                    f"참가자 {actor_id!r}는 진영 {faction.value} 채널 {channel!r} 잠금 권한이 없습니다",
                )
            ch_rec = self._validate_faction_channel(faction, channel)
            ch_rec.enabled = enabled
            return ch_rec.snapshot()

    def submit_manual_control(
        self,
        participant_id: str,
        channel: str,
        value: float,
        *,
        faction: PlayerSlot | None = None,
        seq: int | None = None,
        client_tick: int | None = None,
    ) -> float:
        """Validate and route a live manual actuator command from `participant_id` into `PvpArenaSession`.

        Enforces:
        - Safety line: forbids guidance/auto-aim terms and rejects detached/free projectile targets.
        - Match state: rejects commands while match is paused or finalized.
        - Role isolation: spectators cannot control; participants cannot command opponent channels.
        - Mode isolation: `ControlMode.SCHEDULE` factions reject all manual inputs.
        - Authority: only the channel's delegated owner (or the faction's primary pilot for
          un-delegated channels) may command `channel`.
        - Monotonic sequence numbers (if `enforce_monotonic_seq=True` and `seq` provided).
        """
        _check_safety_text(channel, "channel")
        if not math.isfinite(value):
            raise FactionControlError(
                FactionControlErrorCode.INVALID_CONTROL_VALUE,
                f"제어 값 {value!r}은(는) 유한 실수여야 합니다",
            )

        with self._lock:
            self._require_not_finalized()
            if self._pause_state is MatchPauseState.PAUSED:
                raise FactionControlError(
                    FactionControlErrorCode.MATCH_PAUSED,
                    "대결이 일시정지 상태입니다. 재개(resume) 전에는 수동 제어 입력을 보낼 수 없습니다",
                )

            rec = self._require_participant(participant_id)
            if rec.role is ParticipantRole.SPECTATOR or rec.faction is None:
                raise FactionControlError(
                    FactionControlErrorCode.SPECTATOR_CANNOT_CONTROL,
                    f"관전자 {participant_id!r}는 수동 제어 입력을 보낼 수 없습니다",
                )

            actor_faction = rec.faction
            if faction is not None and faction is not actor_faction:
                raise FactionControlError(
                    FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"진영 {actor_faction.value} 참가자 {participant_id!r}는 상대 진영 {faction.value}을(를) 제어할 수 없습니다",
                )

            if self._modes[actor_faction] is ControlMode.SCHEDULE:
                raise FactionControlError(
                    FactionControlErrorCode.SCHEDULE_ONLY_FACTION,
                    f"진영 {actor_faction.value}은(는) 사전 스케줄 전용 모드입니다. 수동 입력을 받을 수 없습니다",
                )

            # Reject detached bodies / separated free projectiles explicitly (safety line + CB-06c DoD)
            if self._is_detached_or_projectile_target(actor_faction, channel):
                raise FactionControlError(
                    FactionControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN,
                    f"발사·분리된 투사체 또는 파단 자유 물체({channel!r})에는 제어 입력을 넣을 수 없습니다 "
                    "(자동 추적·유도·발사 후 제어 금지)",
                )

            # Check opponent channel collision before unknown-channel error for crisp cross-faction diagnostics
            if channel not in self._channels[actor_faction]:
                if channel in self._channels[actor_faction.opponent]:
                    raise FactionControlError(
                        FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                        f"참가자 {participant_id!r}({actor_faction.value})는 상대 진영 채널 {channel!r}을(를) 제어할 수 없습니다",
                    )
                raise FactionControlError(
                    FactionControlErrorCode.CHANNEL_NOT_OWNED,
                    f"진영 {actor_faction.value}에 알 수 없는 제어 채널 {channel!r}입니다 "
                    f"(사용 가능: {sorted(self._channels[actor_faction])})",
                )

            ch_rec = self._channels[actor_faction][channel]
            if not ch_rec.enabled:
                raise FactionControlError(
                    FactionControlErrorCode.CHANNEL_DISABLED,
                    f"채널 {channel!r}은(는) 비활성화되어 있습니다",
                )

            if not self._can_control_channel(rec, ch_rec):
                raise FactionControlError(
                    FactionControlErrorCode.UNAUTHORIZED_PILOT,
                    f"참가자 {participant_id!r}는 진영 {actor_faction.value} 채널 {channel!r}의 제어 권한이 없습니다",
                )

            if seq is not None:
                if seq < 0:
                    raise FactionControlError(
                        FactionControlErrorCode.STALE_SEQUENCE,
                        f"seq는 0 이상이어야 합니다 (받은 값: {seq})",
                    )
                if self._config.enforce_monotonic_seq and rec.last_seq is not None and seq <= rec.last_seq:
                    raise FactionControlError(
                        FactionControlErrorCode.STALE_SEQUENCE,
                        f"참가자 {participant_id!r}의 seq={seq}가 이전 seq={rec.last_seq}보다 크지 않습니다",
                    )

            clamped = self._session.submit_control(
                actor_faction,
                channel,
                value,
                seq=seq,
                client_tick=client_tick,
            )

            if seq is not None:
                rec.last_seq = seq
            ch_rec.last_value = clamped
            ch_rec.last_tick = self._latest_tick + 1 if client_tick is None else max(self._latest_tick + 1, client_tick)
            ch_rec.last_actor_id = participant_id
            ch_rec.command_count += 1
            self._manual_cmd_counts[actor_faction] += 1
            self._manual_control_used[actor_faction] = True
            return clamped

    def submit_manual_input(self, participant_id: str, ctrl: PvpControlInput) -> float:
        """Convenience wrapper accepting a `PvpControlInput` model."""
        return self.submit_manual_control(
            participant_id,
            ctrl.channel,
            ctrl.value,
            faction=ctrl.player,
            seq=ctrl.seq,
            client_tick=ctrl.client_tick,
        )

    def submit_manual_separation(self, participant_id: str, separator: str, *, faction: PlayerSlot | None = None) -> None:
        """Queue an intended manual separation for `participant_id`'s faction (primary pilot only)."""
        _check_safety_text(separator, "separator")
        with self._lock:
            self._require_not_finalized()
            if self._pause_state is MatchPauseState.PAUSED:
                raise FactionControlError(
                    FactionControlErrorCode.MATCH_PAUSED,
                    "대결이 일시정지 상태에서는 분리기 명령을 보낼 수 없습니다",
                )
            rec = self._require_participant(participant_id)
            if rec.role is ParticipantRole.SPECTATOR or rec.faction is None:
                raise FactionControlError(
                    FactionControlErrorCode.SPECTATOR_CANNOT_CONTROL,
                    f"관전자 {participant_id!r}는 분리기 명령을 보낼 수 없습니다",
                )
            actor_faction = rec.faction
            if faction is not None and faction is not actor_faction:
                raise FactionControlError(
                    FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"참가자 {participant_id!r}는 상대 진영 분리기 {separator!r}을(를) 작동할 수 없습니다",
                )
            if self._modes[actor_faction] is ControlMode.SCHEDULE:
                raise FactionControlError(
                    FactionControlErrorCode.SCHEDULE_ONLY_FACTION,
                    f"진영 {actor_faction.value}은(는) 사전 스케줄 전용 모드입니다",
                )
            if self._primary_pilot[actor_faction] != participant_id:
                raise FactionControlError(
                    FactionControlErrorCode.UNAUTHORIZED_PILOT,
                    f"분리기 작동은 진영 {actor_faction.value}의 주 조종자만 요청할 수 있습니다",
                )
            if separator not in self._session.arena.player_separators[actor_faction]:
                if separator in self._session.arena.player_separators[actor_faction.opponent]:
                    raise FactionControlError(
                        FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                        f"상대 진영 분리기 {separator!r}은(는) 작동할 수 없습니다",
                    )
                raise FactionControlError(
                    FactionControlErrorCode.CHANNEL_NOT_OWNED,
                    f"진영 {actor_faction.value}에 알 수 없는 분리기 {separator!r}입니다",
                )
            self._session.request_separation(actor_faction, separator)
            self._manual_cmd_counts[actor_faction] += 1
            self._manual_control_used[actor_faction] = True

    # --- 3. Spectator View (Read-Only Projection) -----------------------------------------------------------

    def set_spectator_camera(
        self,
        spectator_id: str,
        *,
        mode: SpectatorCameraMode,
        focus_body: str | None = None,
        position: tuple[float, float, float] | None = None,
        look_at: tuple[float, float, float] | None = None,
    ) -> SpectatorCamera:
        """Update a spectator's read-only camera preference (V4: camera only, zero effect on physics)."""
        with self._lock:
            rec = self._require_participant(spectator_id)
            if rec.role is not ParticipantRole.SPECTATOR:
                raise FactionControlError(
                    FactionControlErrorCode.INVALID_SPECTATOR_VIEW,
                    f"참가자 {spectator_id!r}는 관전자가 아닙니다 (역할: {rec.role.value})",
                )
            if focus_body is not None and focus_body not in self._session.arena.body_owner:
                raise FactionControlError(
                    FactionControlErrorCode.INVALID_SPECTATOR_VIEW,
                    f"알 수 없는 관전 대상 물체 {focus_body!r}입니다",
                )
            cam = SpectatorCamera(
                spectator_id=spectator_id,
                mode=mode,
                focus_body=focus_body,
                position=position,
                look_at=look_at,
            )
            self._spectator_cameras[spectator_id] = cam
            return cam

    def spectator_view(
        self,
        spectator_id: str,
        *,
        update: PvpTickUpdate | None = None,
    ) -> SpectatorView:
        """Build an immutable read-only `SpectatorView` for `spectator_id` from `update` or latest tick."""
        with self._lock:
            rec = self._require_participant(spectator_id)
            if rec.role is not ParticipantRole.SPECTATOR:
                raise FactionControlError(
                    FactionControlErrorCode.INVALID_SPECTATOR_VIEW,
                    f"참가자 {spectator_id!r}는 관전자가 아닙니다 (역할: {rec.role.value})",
                )
            cam = self._spectator_cameras[spectator_id]
            src = update or self._latest_update
            bodies: list[SpectatorBodyPose] = []
            tick = self._latest_tick
            sim_time_s = tick * self._session.timestep_s
            recent_breaks: tuple[PvpBreakEvent, ...] = tuple(self._all_breaks)

            if src is not None:
                tick = src.frame.tick
                sim_time_s = src.frame.sim_time_s
                bodies = self._project_frame_bodies(src.frame, cam.mode)
                recent_breaks = src.breaks if src.breaks else tuple(self._all_breaks)

            spectator_count = sum(1 for p in self._participants.values() if p.role is ParticipantRole.SPECTATOR)
            labels = self._honesty_labels()

            return SpectatorView(
                spectator_id=spectator_id,
                camera=cam,
                match_id=self._session.config.match_id,
                planet=self._session.arena.planet,  # type: ignore[arg-type]
                tick=tick,
                sim_time_s=sim_time_s,
                pause_state=self._pause_state,
                total_paused_s=self.total_paused_s,
                p1=self.faction_state(PlayerSlot.P1),
                p2=self.faction_state(PlayerSlot.P2),
                bodies=tuple(bodies),
                recent_breaks=recent_breaks,
                spectator_count=spectator_count,
                labels=labels,
            )

    def _project_frame_bodies(self, frame: Frame, mode: SpectatorCameraMode) -> list[SpectatorBodyPose]:
        body_owner = self._session.arena.body_owner
        projected: list[SpectatorBodyPose] = []
        for pose in frame.poses:
            owner = body_owner.get(pose.body)
            if mode is SpectatorCameraMode.FOLLOW_P1 and owner is not PlayerSlot.P1:
                continue
            if mode is SpectatorCameraMode.FOLLOW_P2 and owner is not PlayerSlot.P2:
                continue
            projected.append(
                SpectatorBodyPose(
                    body=pose.body,
                    faction=owner,
                    position=(pose.position.x, pose.position.y, pose.position.z),
                    orientation=(pose.orientation.x, pose.orientation.y, pose.orientation.z, pose.orientation.w),
                )
            )
        return projected

    # --- 4. Match Pause / Resume ----------------------------------------------------------------------------

    def pause_match(self, actor_id: str, *, reason: str = "manual_pause") -> PauseEvent:
        """Pause the match cleanly between physics ticks.

        Only the room host or (when `config.allow_pilot_pause=True`) an active faction primary pilot
        may pause. Spectators and non-primary co-pilots are rejected.
        """
        _check_safety_text(reason, "reason")
        with self._lock:
            self._require_not_finalized()
            self._require_pause_authority(actor_id)
            if self._pause_state is MatchPauseState.PAUSED:
                raise FactionControlError(
                    FactionControlErrorCode.MATCH_ALREADY_PAUSED,
                    "대결이 이미 일시정지 상태입니다",
                )
            if self._pause_count >= self._config.max_pause_count:
                raise FactionControlError(
                    FactionControlErrorCode.PAUSE_LIMIT_EXCEEDED,
                    f"일시정지 횟수 상한({self._config.max_pause_count}회)을 초과했습니다",
                )
            now = max(0.0, float(self._clock()))
            self._pause_state = MatchPauseState.PAUSED
            self._paused_at_wall_s = now
            self._pause_count += 1
            ev = PauseEvent(
                event_index=len(self._pause_events) + 1,
                action="pause",
                actor_id=actor_id,
                sim_tick=self._latest_tick,
                wall_time_s=now,
                reason=reason,
                paused_duration_s=0.0,
            )
            self._pause_events.append(ev)
            self._pause_cond.notify_all()
            return ev

    def resume_match(self, actor_id: str, *, reason: str = "manual_resume") -> PauseEvent:
        """Resume a paused match without altering simulation tick or physics trajectory."""
        _check_safety_text(reason, "reason")
        with self._lock:
            self._require_not_finalized()
            self._require_pause_authority(actor_id)
            if self._pause_state is not MatchPauseState.PAUSED:
                raise FactionControlError(
                    FactionControlErrorCode.MATCH_NOT_PAUSED,
                    "대결이 일시정지 상태가 아닙니다",
                )
            now = max(0.0, float(self._clock()))
            paused_delta = 0.0 if self._paused_at_wall_s is None else max(0.0, now - self._paused_at_wall_s)
            self._total_paused_s += paused_delta
            self._paused_at_wall_s = None
            self._pause_state = MatchPauseState.RUNNING
            ev = PauseEvent(
                event_index=len(self._pause_events) + 1,
                action="resume",
                actor_id=actor_id,
                sim_tick=self._latest_tick,
                wall_time_s=now,
                reason=reason,
                paused_duration_s=paused_delta,
            )
            self._pause_events.append(ev)
            self._pause_cond.notify_all()
            return ev

    def wait_if_paused(self, *, timeout_s: float | None = None) -> bool:
        """Block until the match is no longer paused. Returns True when running/finalized, False on timeout."""
        with self._pause_cond:
            if self._pause_state is not MatchPauseState.PAUSED:
                return True
            return self._pause_cond.wait_for(
                lambda: self._pause_state is not MatchPauseState.PAUSED,
                timeout=timeout_s,
            )

    # --- 5. Control Authority Transfer & Mode Switching -----------------------------------------------------

    def transfer_authority(
        self,
        faction: PlayerSlot,
        *,
        to_participant_id: str,
        initiated_by: str,
        reason: AuthorityTransferReason = AuthorityTransferReason.VOLUNTARY_HANDOFF,
        channels: Sequence[str] = (),
        promote_spectator: bool = False,
    ) -> AuthorityTransferRecord:
        """Transfer full faction primary-pilot authority or channel-scoped delegation to `to_participant_id`.

        Authorization rules:
        - `initiated_by` must be either the room host OR the current primary pilot of `faction`.
        - Target `to_participant_id` must belong to `faction`, EXCEPT when `promote_spectator=True`
          and `initiated_by` is the room host promoting a registered `SPECTATOR` into `faction`.
        - Cross-faction hijacking (transferring `faction` control to an opponent-faction member)
          is ALWAYS forbidden (`CROSS_FACTION_FORBIDDEN`).
        - If `channels` is empty, transfers primary-pilot authority for `faction` (and promotes a
          `COPILOT` to `PILOT`). If `channels` is non-empty, delegates those specific channels on
          `faction` to `to_participant_id` without removing the primary pilot.
        """
        with self._lock:
            self._require_not_finalized()
            if len(self._transfers) >= self._config.max_authority_transfers:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_LIMIT_EXCEEDED,
                    f"제어 권한 이양 상한({self._config.max_authority_transfers}회)을 초과했습니다",
                )

            initiator = self._require_participant(initiated_by)
            target = self._require_participant(to_participant_id)

            is_authorized = initiator.is_host or (
                initiator.faction is faction and self._primary_pilot[faction] == initiated_by
            )
            if not is_authorized:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_FORBIDDEN,
                    f"참가자 {initiated_by!r}는 진영 {faction.value} 제어 권한을 이양할 수 없습니다",
                )

            # Enforce strict faction boundary
            if target.faction is faction.opponent:
                raise FactionControlError(
                    FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"상대 진영({faction.opponent.value}) 참가자 {to_participant_id!r}에게 "
                    f"진영 {faction.value}의 제어 권한을 넘길 수 없습니다",
                )

            if target.role is ParticipantRole.SPECTATOR:
                if not (promote_spectator and initiator.is_host):
                    raise FactionControlError(
                        FactionControlErrorCode.TRANSFER_FORBIDDEN,
                        "관전자를 조종자로 승격하려면 방장(host) 권한과 promote_spectator=True가 필요합니다",
                    )
                cur_team = sum(1 for p in self._participants.values() if p.faction is faction)
                if cur_team >= self._config.max_pilots_per_faction:
                    raise FactionControlError(
                        FactionControlErrorCode.FACTION_CAPACITY_EXCEEDED,
                        f"진영 {faction.value}의 최대 참가자 수({self._config.max_pilots_per_faction}명)를 초과했습니다",
                    )
                target.faction = faction
                target.role = ParticipantRole.COPILOT if channels else ParticipantRole.PILOT
                self._spectator_cameras.pop(to_participant_id, None)

            prev_mode = self._modes[faction]

            if channels:
                channel_list = tuple(sorted(set(channels)))
                for ch in channel_list:
                    self._validate_faction_channel(faction, ch)

                # Clear previous owner references on these channels and assign to target
                prev_owners: set[str] = set()
                for ch in channel_list:
                    ch_rec = self._channels[faction][ch]
                    if ch_rec.owner_participant_id is not None:
                        prev_owners.add(ch_rec.owner_participant_id)
                        old = self._participants.get(ch_rec.owner_participant_id)
                        if old is not None:
                            old.delegated_channels.discard(ch)
                    ch_rec.owner_participant_id = to_participant_id
                    target.delegated_channels.add(ch)

                prev_ctrl = next(iter(sorted(prev_owners))) if len(prev_owners) == 1 else self._primary_pilot[faction]
                return self._record_transfer(
                    faction=faction,
                    previous_controller_id=prev_ctrl,
                    new_controller_id=to_participant_id,
                    initiated_by=initiated_by,
                    reason=reason,
                    channels=channel_list,
                    previous_mode=prev_mode,
                    new_mode=prev_mode,
                )

            # Full primary-pilot transfer
            prev_primary = self._primary_pilot[faction]
            if prev_primary == to_participant_id:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_FORBIDDEN,
                    f"참가자 {to_participant_id!r}는 이미 진영 {faction.value}의 주 조종자입니다",
                )

            target.role = ParticipantRole.PILOT
            self._primary_pilot[faction] = to_participant_id
            return self._record_transfer(
                faction=faction,
                previous_controller_id=prev_primary,
                new_controller_id=to_participant_id,
                initiated_by=initiated_by,
                reason=reason,
                channels=(),
                previous_mode=prev_mode,
                new_mode=prev_mode,
            )

    def set_faction_control_mode(
        self,
        faction: PlayerSlot,
        mode: ControlMode,
        *,
        initiated_by: str,
    ) -> AuthorityTransferRecord:
        """Switch a faction between `MANUAL`, `SCHEDULE`, and `HYBRID` modes with an audit record."""
        with self._lock:
            self._require_not_finalized()
            if len(self._transfers) >= self._config.max_authority_transfers:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_LIMIT_EXCEEDED,
                    f"제어 권한 이양 상한({self._config.max_authority_transfers}회)을 초과했습니다",
                )
            initiator = self._require_participant(initiated_by)
            is_authorized = initiator.is_host or (
                initiator.faction is faction and self._primary_pilot[faction] == initiated_by
            )
            if not is_authorized:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_FORBIDDEN,
                    f"참가자 {initiated_by!r}는 진영 {faction.value} 제어 모드를 바꿀 권한이 없습니다",
                )
            prev_mode = self._modes[faction]
            if prev_mode is mode:
                raise FactionControlError(
                    FactionControlErrorCode.TRANSFER_FORBIDDEN,
                    f"진영 {faction.value}은(는) 이미 {mode.value!r} 모드입니다",
                )
            self._modes[faction] = mode
            cur_primary = self._primary_pilot[faction]
            return self._record_transfer(
                faction=faction,
                previous_controller_id=cur_primary,
                new_controller_id=None if mode is ControlMode.SCHEDULE else cur_primary,
                initiated_by=initiated_by,
                reason=AuthorityTransferReason.MODE_SWITCH,
                channels=(),
                previous_mode=prev_mode,
                new_mode=mode,
            )

    # --- 6. Controlled Match Stepping & Summary -------------------------------------------------------------

    def iter_ticks(self, *, auto_ack: bool = True) -> Iterator[PvpTickUpdate]:
        """Iterate the underlying `PvpArenaSession`, honoring pause/resume gates and updating spectator state.

        If the match is paused between ticks, `iter_ticks` blocks on `wait_if_paused()` before
        advancing to the next physics tick, preserving exact deterministic tick continuity (V4).
        """
        session_iter = iter(self._session)
        while True:
            self.wait_if_paused()
            try:
                update = next(session_iter)
            except StopIteration:
                with self._lock:
                    if self._pause_state is MatchPauseState.PAUSED and self._paused_at_wall_s is not None:
                        self._total_paused_s += max(0.0, self._clock() - self._paused_at_wall_s)
                        self._paused_at_wall_s = None
                    self._pause_state = MatchPauseState.FINALIZED
                    self._pause_cond.notify_all()
                return

            with self._lock:
                self._latest_tick = update.frame.tick
                self._latest_update = update
                if update.breaks:
                    self._all_breaks.extend(update.breaks)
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

            if auto_ack:
                for slot, env in update.envelopes.items():
                    self._session.acknowledge_snapshot(slot, env.tick)

            yield update

    def run(
        self,
        *,
        on_tick: Callable[[PvpTickUpdate], None] | None = None,
        auto_ack: bool = True,
    ) -> tuple[PvpMatchResult, FactionMatchSummary]:
        """Run the controlled PvP match to completion and return `(PvpMatchResult, FactionMatchSummary)`."""
        for update in self.iter_ticks(auto_ack=auto_ack):
            if on_tick is not None:
                on_tick(update)
        assert self._session.result is not None
        return self._session.result, self.build_summary()

    def build_summary(self) -> FactionMatchSummary:
        """Build an immutable, hashed audit summary of control modes, pauses, and authority transfers."""
        with self._lock:
            any_manual = (
                self._manual_control_used[PlayerSlot.P1]
                or self._manual_control_used[PlayerSlot.P2]
                or self._modes[PlayerSlot.P1] is not ControlMode.SCHEDULE
                or self._modes[PlayerSlot.P2] is not ControlMode.SCHEDULE
            )
            labels = self._honesty_labels()
            payload = {
                "schema_version": FACTION_CONTROL_SCHEMA_VERSION,
                "match_id": self._session.config.match_id,
                "p1_mode": self._modes[PlayerSlot.P1].value,
                "p2_mode": self._modes[PlayerSlot.P2].value,
                "any_manual_control": any_manual,
                "p1_manual_commands": self._manual_cmd_counts[PlayerSlot.P1],
                "p2_manual_commands": self._manual_cmd_counts[PlayerSlot.P2],
                "pause_events": [e.model_dump(mode="json") for e in self._pause_events],
                "authority_transfers": [t.model_dump(mode="json") for t in self._transfers],
                "spectators_seen": sorted(self._spectators_seen),
            }
            return FactionMatchSummary(
                match_id=self._session.config.match_id,
                p1_mode=self._modes[PlayerSlot.P1],
                p2_mode=self._modes[PlayerSlot.P2],
                any_manual_control=any_manual,
                p1_manual_commands=self._manual_cmd_counts[PlayerSlot.P1],
                p2_manual_commands=self._manual_cmd_counts[PlayerSlot.P2],
                pause_events=tuple(self._pause_events),
                total_paused_s=self.total_paused_s,
                authority_transfers=tuple(self._transfers),
                spectators_seen=tuple(sorted(self._spectators_seen)),
                labels=labels,
                audit_hash=_sha256(payload),
            )

    # --- Internal helpers -----------------------------------------------------------------------------------

    def _require_not_finalized(self) -> None:
        if self._pause_state is MatchPauseState.FINALIZED:
            raise FactionControlError(
                FactionControlErrorCode.MATCH_FINALIZED,
                "이미 종료된 대결에서는 제어·배정·일시정지 변경을 할 수 없습니다",
            )

    def _require_participant(self, participant_id: str) -> _ParticipantRecord:
        rec = self._participants.get(participant_id)
        if rec is None:
            raise FactionControlError(
                FactionControlErrorCode.UNKNOWN_PARTICIPANT,
                f"등록되지 않은 참가자 {participant_id!r}입니다",
            )
        return rec

    def _validate_faction_channel(self, faction: PlayerSlot, channel: str) -> _ChannelRecord:
        ch_rec = self._channels[faction].get(channel)
        if ch_rec is None:
            if channel in self._channels[faction.opponent]:
                raise FactionControlError(
                    FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                    f"채널 {channel!r}은(는) 상대 진영({faction.opponent.value}) 소유입니다",
                )
            raise FactionControlError(
                FactionControlErrorCode.CHANNEL_NOT_OWNED,
                f"진영 {faction.value}에 알 수 없는 채널 {channel!r}입니다",
            )
        return ch_rec

    def _can_control_channel(self, rec: _ParticipantRecord, ch_rec: _ChannelRecord) -> bool:
        if rec.faction is not ch_rec.faction:
            return False
        if ch_rec.owner_participant_id is not None:
            return ch_rec.owner_participant_id == rec.participant_id
        return rec.role is ParticipantRole.PILOT and self._primary_pilot[ch_rec.faction] == rec.participant_id

    def _require_pause_authority(self, actor_id: str) -> None:
        actor = self._require_participant(actor_id)
        if actor.is_host:
            return
        if (
            self._config.allow_pilot_pause
            and actor.role is ParticipantRole.PILOT
            and actor.faction is not None
            and self._primary_pilot[actor.faction] == actor_id
        ):
            return
        raise FactionControlError(
            FactionControlErrorCode.UNAUTHORIZED_PILOT,
            f"참가자 {actor_id!r}는 대결 일시정지/재개 권한이 없습니다",
        )

    def _is_detached_or_projectile_target(self, faction: PlayerSlot, target: str) -> bool:
        """Detect attempts to command a detached body, broken piece, or separated free projectile."""
        lowered = target.casefold()
        if "projectile" in lowered or "shell" in lowered or "bullet" in lowered:
            return True
        if target in self._detached_bodies:
            return True
        prefixed = f"{faction.value}-{target}"
        if prefixed in self._detached_bodies:
            return True
        return False

    def _record_transfer(
        self,
        *,
        faction: PlayerSlot,
        previous_controller_id: str | None,
        new_controller_id: str | None,
        initiated_by: str,
        reason: AuthorityTransferReason,
        channels: tuple[str, ...],
        previous_mode: ControlMode,
        new_mode: ControlMode,
    ) -> AuthorityTransferRecord:
        rec = AuthorityTransferRecord(
            transfer_index=len(self._transfers) + 1,
            faction=faction,
            previous_controller_id=previous_controller_id,
            new_controller_id=new_controller_id,
            initiated_by=initiated_by,
            reason=reason,
            sim_tick=self._latest_tick,
            channels=channels,
            previous_mode=previous_mode,
            new_mode=new_mode,
        )
        self._transfers.append(rec)
        return rec

    def _honesty_labels(self) -> tuple[str, ...]:
        labels: list[str] = [
            PLAY_PHYSICS_LABEL,
            GAME_PHYSICS_SAFETY_LABEL,
            SINGLE_MATCH_LABEL,
            NO_GUIDANCE_SAFETY_LABEL,
        ]
        if (
            self._manual_control_used[PlayerSlot.P1]
            or self._manual_control_used[PlayerSlot.P2]
            or self._modes[PlayerSlot.P1] is not ControlMode.SCHEDULE
            or self._modes[PlayerSlot.P2] is not ControlMode.SCHEDULE
        ):
            labels.insert(0, MANUAL_PILOTING_SINGLE_RUN_LABEL)
        return tuple(labels)


# --- Single-run deterministic aim preview helper (V1: explicitly tagged "1회 실행") -------------------------


def preview_manual_aim(
    p1_project: Project,
    p2_project: Project,
    *,
    faction: PlayerSlot,
    planned_controls: Sequence[PvpControlInput] = (),
    config: PvpMatchConfig | None = None,
    p1_spawn: SpawnTransform | None = None,
    p2_spawn: SpawnTransform | None = None,
) -> AimPreviewTrajectory:
    """Run a single deterministic preview of `faction`'s planned manual controls using the exact same physics model.

    Always returns an `AimPreviewTrajectory` explicitly tagged with `AIM_PREVIEW_SINGLE_RUN_LABEL`
    ("1회 실행") and `is_statistical_verdict=False`. Rejects controls targeting the opponent faction.
    """
    cfg = config or PvpMatchConfig(match_id="aim-preview", duration_s=1.0)
    session = PvpArenaSession(
        p1_project,
        p2_project,
        config=cfg,
        p1_spawn=p1_spawn,
        p2_spawn=p2_spawn,
    )
    for ctrl in planned_controls:
        _check_safety_text(ctrl.channel, "channel")
        if ctrl.player is not faction:
            raise FactionControlError(
                FactionControlErrorCode.CROSS_FACTION_FORBIDDEN,
                f"조준 미리보기는 {faction.value} 진영의 입력만 포함할 수 있습니다 (받은 진영: {ctrl.player.value})",
            )
        session.submit_control_input(ctrl)

    root_body = next(b.id for b in session.arena.tree.bodies if b.parent is None and session.arena.body_owner[b.id] is faction)
    sample_ticks: list[int] = []
    root_positions: list[tuple[float, float, float]] = []

    for update in session:
        sample_ticks.append(update.frame.tick)
        for pose in update.frame.poses:
            if pose.body == root_body:
                root_positions.append((pose.position.x, pose.position.y, pose.position.z))
                break
        for slot, env in update.envelopes.items():
            session.acknowledge_snapshot(slot, env.tick)

    return AimPreviewTrajectory(
        faction=faction,
        planet=session.arena.planet,  # type: ignore[arg-type]
        duration_s=cfg.duration_s,
        timestep_s=session.timestep_s,
        sample_ticks=tuple(sample_ticks),
        root_positions=tuple(root_positions),
        planned_controls=session.recorded_controls,
    )


__all__ = [
    "AIM_PREVIEW_SINGLE_RUN_LABEL",
    "DEFAULT_MAX_AUTHORITY_TRANSFERS",
    "DEFAULT_MAX_PAUSE_COUNT",
    "DEFAULT_MAX_PILOTS_PER_FACTION",
    "DEFAULT_MAX_SPECTATORS",
    "FACTION_CONTROL_SCHEMA_VERSION",
    "MANUAL_PILOTING_SINGLE_RUN_LABEL",
    "NO_GUIDANCE_SAFETY_LABEL",
    "AimPreviewTrajectory",
    "AuthorityTransferReason",
    "AuthorityTransferRecord",
    "ChannelControlState",
    "ControlMode",
    "FactionControlConfig",
    "FactionControlError",
    "FactionControlErrorCode",
    "FactionController",
    "FactionMatchSummary",
    "FactionStateSnapshot",
    "MatchPauseState",
    "ParticipantInfo",
    "ParticipantRole",
    "PauseEvent",
    "SpectatorBodyPose",
    "SpectatorCamera",
    "SpectatorCameraMode",
    "SpectatorView",
    "preview_manual_aim",
]
