"""Real-time 2-player kinetic/structural-break duel session over WebSocket (CB-10, #339).

Implements the server-authoritative real-time 2-player duel layer on top of N-05
(`PvpArenaSession`), CB-06a (`CombatRules`), and CB-06d (`SingleMatchVerdictNotice`),
following `docs/decisions/networking.md` (N-D2, N-D3, N-D4, N-D6, §5.2):

- **Safety line** (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
  duels ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance,
  no auto-aim or projectile control. Safety tokens are rejected at configuration and runtime, and
  every real-time duel result carries `GAME_PHYSICS_SAFETY_LABEL`.
- **V1 honest play-physics reporting**: A real-time 2-player duel (`n = 1` with live human control)
  is ALWAYS labeled `"플레이 물리. 판정이 아닙니다"` (`PLAY_PHYSICS_LABEL`) and
  `"1회 실행. 판정이 아닙니다"` (`SINGLE_RUN_NOT_VERDICT_LABEL`), with
  `is_statistical_verdict = False`. It is NEVER called a statistical verdict or win-rate judgment.
- **V4 replay & platform-tag integrity (H1–H5)**:
  - Every `duel_started`, `clock_sync`, and `duel_verdict` carries the server's exact 8-component
    `PlatformTag`.
  - Every applied live control is recorded with `(tick, player, channel, arena_channel, value,
    seq, client_tick, lead_ticks)` so `replay_realtime_duel(...)` re-runs the exact recorded match
    on the same platform and reproduces the trajectory hash bit-for-bit (`MATCH`).
- **WebSocket live control + per-player isolation + ack flow control**:
  - `RealtimeDuelSession.serve(host, port, allowed_origins=...)` opens a `websockets` server
    (loopback-only unless `allow_remote=True`, matching `kinetra_engine.protocol.Hub.serve`).
  - Two players (`p1`, `p2`) and optional read-only spectators join via JSON handshake (`duel_join`
    -> `duel_welcome`), signal readiness (`duel_ready`), exchange clock sync pings (`clock_ping`
    -> `clock_pong`), send live controls (`control`), manual separations (`separate`), and
    cumulative snapshot acknowledgements (`snapshot_ack`).
  - Strict slot isolation: `p1` can only command `p1`'s channels/separators, `p2` only `p2`'s,
    and spectators are strictly read-only.
  - Lag compensation (`LagCompTracker`): estimates per-player RTT, one-way latency, jitter,
    and clock offset from NTP-style `clock_ping`/`clock_pong` exchanges, maps client-timestamped
    controls onto `[current_tick + 1, current_tick + max_lead_ticks]` with bounded lead clamping
    (refusing unbounded look-ahead spoofing), and computes client interpolation target times
    (`render_time = server_time - interp_delay_s`).
  - Reliable break-event streaming: pose snapshots respect per-player ack-window flow control
    (latest-frame-first coalescing so a slow client never stalls the physics loop or opponent),
    while every `PvpBreakEvent` is assigned a monotonic `event_seq` and streamed reliably without
    drop — both inline in snapshot envelopes and as dedicated `break_event` messages with replay
    buffer support on reconnect/catch-up.
  - Match clock sync (`MatchClockSync`): tracks authoritative server tick, simulated time,
    remaining match time, monotonic wall-clock elapsed time, real-time pace ratio, and per-player
    RTT/offset estimates; broadcasts periodic `clock_sync` ticks and responds immediately to
    `clock_ping`.
  - Platform-tagged duel verdict (`RealtimeDuelVerdict`): produced on match end (KO, all breakable
    joints broken, duration reached, disconnect forfeit, or simulation failure), combining the
    underlying `PvpMatchResult`, optional `CombatRules` adjudication (`CombatOutcome`), CB-06d
    `SingleMatchVerdictNotice`, server `PlatformTag`, trajectory evidence, lag-comp summary,
    clock-sync summary, and mandatory V1/safety labels.

All default operational limits carry explicit `기본값` provenance; no planet gravity or liquid
density literals appear anywhere in this module.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import logging
import math
import ssl as ssl_module
import time
from collections.abc import Awaitable, Callable, Sequence
from dataclasses import dataclass, field
from enum import StrEnum
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_validator
from websockets.asyncio.server import ServerConnection, serve
from websockets.exceptions import ConnectionClosed

from kinetra_core import (
    BODY_IDS,
    Frame,
    PlatformTag,
    Project,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    encode_frame,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.parts import PartCache

from .models import (
    DEFAULT_INTERP_DELAY_S,
    DEFAULT_LAG_COMP_MAX_LEAD_S,
    DEFAULT_SNAPSHOT_ACK_WINDOW,
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    SINGLE_MATCH_LABEL,
    LagCompensationConfig,
    PlayerSlot,
    PvpBreakEvent,
    PvpControlInput,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpRecordedControl,
    PvpSnapshotEnvelope,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
)
from .rules import (
    CombatOutcome,
    CombatRules,
    adjudicate_match_result,
    validate_match_fairness,
)
from .session import PvpArenaSession, PvpTickUpdate, replay_pvp_match
from .verdict import (
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatOutcomeKind,
    ControlMode,
    SingleMatchVerdictNotice,
    classify_match_outcome,
    single_match_verdict_notice,
)

log = logging.getLogger(__name__)

# --- Constants & mandatory V1 / safety labels (all defaults tagged 기본값; no planet/liquid literals) ------

REALTIME_DUEL_PROTOCOL_VERSION: Literal[1] = 1
"""Wire protocol version for CB-10 real-time 2-player duel WebSocket sessions."""

REALTIME_DUEL_PLAY_PHYSICS_LABEL = (
    f"{PLAY_PHYSICS_LABEL} — 실시간 2인 대결(CB-10)은 1회 수동 플레이 실행이며 통계적 승률 판정이 아닙니다"
)
"""Mandatory CB-10 DoD disclosure tying play-physics status to V1 non-verdict semantics."""

REALTIME_DUEL_LAG_COMP_LABEL = (
    "지연 보상 적용: 서버 권위 입력 리드 창과 엔티티 보간 버퍼를 사용하며 파단·승패는 서버 물리가 단독 결정합니다"
)
"""Disclosure documenting server-authoritative lag compensation scope (`docs/decisions/networking.md` 5.2)."""

DEFAULT_CLOCK_SYNC_INTERVAL_S = 0.5
"""Default interval [s] between periodic authoritative `clock_sync` broadcasts (badge: 기본값)."""

DEFAULT_PING_WINDOW_SAMPLES = 16
"""Default sliding window size of RTT/clock-offset samples kept per player (badge: 기본값)."""

DEFAULT_MAX_SPECTATORS = 16
"""Default maximum number of concurrent read-only WebSocket spectators per duel room (badge: 기본값)."""

DEFAULT_MAX_MESSAGE_BYTES = 2**20
"""Maximum incoming WebSocket frame size [bytes], matching `kinetra_engine.protocol.server` (badge: 기본값)."""

DEFAULT_SEND_TIMEOUT_S = 5.0
"""Per-message WebSocket send timeout [s] before treating a peer as stalled (badge: 기본값)."""

DEFAULT_OUTBOUND_QUEUE_MAX = 256
"""Maximum queued outbound frames per connection before dropping stale non-reliable frames (badge: 기본값)."""

DEFAULT_STEP_YIELD_INTERVAL_TICKS = 1
"""Number of simulation updates before yielding control to the asyncio event loop (badge: 기본값)."""

DEFAULT_REALTIME_PACE_SCALE = 0.0
"""Default wall-clock pacing multiplier: 0.0 runs as fast as CPU/event-loop permits (ideal for tests/LAN),
1.0 paces simulation time 1:1 against monotonic wall clock (badge: 기본값)."""

DEFAULT_MAX_BREAK_HISTORY = 1024
"""Maximum number of break events retained in the reliable replay ring for late-joining/reconnecting peers (badge: 기본값)."""

MS_PER_SECOND = 1e3
"""SI millisecond-to-second conversion factor (`1e3 ms/s`)."""

_FORBIDDEN_SAFETY_TOKENS: tuple[str, ...] = (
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
    "auto-aim",
    "autoaim",
    "auto_track",
    "auto-track",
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
_NonEmpty = Annotated[str, Field(min_length=1, max_length=128)]
_ActorId = Annotated[str, Field(min_length=1, max_length=64)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class _WireObj(BaseModel):
    """Wire messages ignore unknown future fields (forward compatibility) and are immutable."""

    model_config = ConfigDict(extra="ignore", frozen=True)


# --- Errors & Enums -----------------------------------------------------------------------------------------


class RealtimeDuelErrorCode(StrEnum):
    """Machine-readable error codes for real-time 2-player duel protocol and runtime rejections."""

    SAFETY_VIOLATION = "safety_violation"
    PROTOCOL_ERROR = "protocol_error"
    SLOT_TAKEN = "slot_taken"
    SPECTATOR_LIMIT_REACHED = "spectator_limit_reached"
    NOT_JOINED = "not_joined"
    ALREADY_JOINED = "already_joined"
    DUEL_NOT_RUNNING = "duel_not_running"
    DUEL_ALREADY_STARTED = "duel_already_started"
    DUEL_FINALIZED = "duel_finalized"
    SPECTATOR_READ_ONLY = "spectator_read_only"
    CROSS_SLOT_FORBIDDEN = "cross_slot_forbidden"
    INVALID_CHANNEL = "invalid_channel"
    INVALID_CONTROL = "invalid_control"
    OUT_OF_ORDER_SEQ = "out_of_order_seq"
    LAG_COMP_REJECTED = "lag_comp_rejected"
    FAIRNESS_VIOLATION = "fairness_violation"
    PLAYERS_NOT_READY = "players_not_ready"


class RealtimeDuelError(PvpError):
    """Structured exception for real-time duel configuration, protocol, or authority violations."""

    def __init__(self, code: RealtimeDuelErrorCode, message: str) -> None:
        self.code = code
        super().__init__(f"[{code.value}] {message}")


class DuelPhase(StrEnum):
    """Lifecycle phase of a `RealtimeDuelSession`."""

    LOBBY = "lobby"
    RUNNING = "running"
    FINISHED = "finished"


class DuelSeat(StrEnum):
    """Connection seat inside a real-time duel room."""

    P1 = "p1"
    P2 = "p2"
    SPECTATOR = "spectator"

    def to_player_slot(self) -> PlayerSlot | None:
        if self is DuelSeat.P1:
            return PlayerSlot.P1
        if self is DuelSeat.P2:
            return PlayerSlot.P2
        return None


def _check_safety_text(text: str, *, field_name: str) -> None:
    lowered = text.lower()
    for token in _FORBIDDEN_SAFETY_TOKENS:
        if token in lowered:
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.SAFETY_VIOLATION,
                f"safety line violation in {field_name}: forbidden term {token!r} is not permitted "
                "(game-level kinetic/structural-break combat only)",
            )


# --- Configuration & State Models ---------------------------------------------------------------------------


class RealtimeDuelConfig(_Strict):
    """Configuration for a CB-10 real-time 2-player WebSocket duel session."""

    match: PvpMatchConfig = Field(default_factory=PvpMatchConfig)
    pace_scale: _NonNegative = DEFAULT_REALTIME_PACE_SCALE
    """Wall-clock pacing factor: 0.0 = unthrottled (max speed / deterministic test speed),
    1.0 = real-time 1:1 pacing against monotonic wall clock (badge: 기본값)."""
    clock_sync_interval_s: _Positive = DEFAULT_CLOCK_SYNC_INTERVAL_S
    """Wall-clock interval [s] between periodic `clock_sync` broadcasts (badge: 기본값)."""
    ping_window_samples: Annotated[int, Field(strict=True, ge=1, le=128)] = DEFAULT_PING_WINDOW_SAMPLES
    """Sliding window size for per-player RTT/jitter/clock-offset estimation (badge: 기본값)."""
    max_spectators: Annotated[int, Field(strict=True, ge=0, le=256)] = DEFAULT_MAX_SPECTATORS
    """Maximum concurrent read-only spectator connections (badge: 기본값)."""
    binary_frames: bool = False
    """When True, also send binary pose frames (`kinetra_core.encode_frame`) alongside JSON control/event frames."""
    require_both_players_ready: bool = True
    """When True, auto-start via WebSocket waits until both P1 and P2 have joined and sent `duel_ready`."""
    enforce_strict_seq: bool = True
    """When True, non-monotonic per-player control `seq` numbers are rejected with `OUT_OF_ORDER_SEQ`."""
    reject_extreme_future_ticks: bool = False
    """When False (default, `networking.md` 5.2), `client_tick` beyond `max_lead_s` is clamped to the lead cap
    and counted as a clamp event. When True, extreme future ticks are rejected outright."""
    forfeit_on_disconnect: bool = False
    """When True, if one player disconnects mid-match while the other stays connected, end the duel early."""
    send_timeout_s: _Positive = DEFAULT_SEND_TIMEOUT_S
    max_message_bytes: Annotated[int, Field(strict=True, ge=1024, le=16 * 1024 * 1024)] = DEFAULT_MAX_MESSAGE_BYTES
    outbound_queue_max: Annotated[int, Field(strict=True, ge=4, le=4096)] = DEFAULT_OUTBOUND_QUEUE_MAX
    validate_rules_strict: bool = True
    """When `rules: CombatRules` is supplied and `validate_rules_strict=True`, pre-match fairness must pass."""

    @model_validator(mode="after")
    def _validate_safety(self) -> RealtimeDuelConfig:
        _check_safety_text(self.match.match_id, field_name="match.match_id")
        return self


class ClockSyncSample(_Strict):
    """One NTP-style client-server clock ping/pong measurement."""

    seq: _NonNegativeInt
    client_send_ms: _Finite
    server_recv_ms: _Finite
    server_send_ms: _Finite
    rtt_ms: _NonNegative
    one_way_ms: _NonNegative
    clock_offset_ms: _Finite
    """Estimated `server_ms - client_ms` [ms] under symmetric path assumption."""


class PlayerLagStats(_Strict):
    """Aggregated lag-compensation and flow-control telemetry for one player."""

    player: PlayerSlot
    ping_samples: _NonNegativeInt = 0
    rtt_ms_latest: _NonNegative | None = None
    rtt_ms_mean: _NonNegative | None = None
    jitter_ms: _NonNegative = 0.0
    one_way_ms: _NonNegative = 0.0
    clock_offset_ms: _Finite = 0.0
    recommended_lead_ticks: _NonNegativeInt = 0
    interp_delay_ms: _NonNegative = DEFAULT_INTERP_DELAY_S * MS_PER_SECOND
    controls_accepted: _NonNegativeInt = 0
    controls_clamped_lead: _NonNegativeInt = 0
    controls_clamped_past: _NonNegativeInt = 0
    controls_rejected: _NonNegativeInt = 0
    snapshots_sent: _NonNegativeInt = 0
    snapshots_dropped: _NonNegativeInt = 0
    last_acked_tick: int = -1
    breaks_delivered: _NonNegativeInt = 0


class MatchClockSnapshot(_Strict):
    """Authoritative server match clock state synchronized to both players and spectators."""

    match_id: _NonEmpty
    phase: DuelPhase
    server_wall_ms: _NonNegative
    match_elapsed_wall_ms: _NonNegative
    server_tick: _Tick
    end_tick: _Tick
    timestep_s: _Positive
    sim_time_s: _NonNegative
    duration_s: _Positive
    remaining_sim_s: _NonNegative
    pace_ratio: _NonNegative
    """`sim_time_s / elapsed_wall_s` (0.0 before first step)."""
    interp_delay_s: _NonNegative
    max_lead_s: _NonNegative
    platform: PlatformTag


class StreamedBreakEvent(_Strict):
    """Reliable sequenced wrapper around `PvpBreakEvent` for loss-free real-time streaming."""

    event_seq: _PositiveInt
    match_id: _NonEmpty
    server_wall_ms: _NonNegative
    event: PvpBreakEvent
    p1_broken_total: _NonNegativeInt
    p2_broken_total: _NonNegativeInt


class LagCompDecision(_Strict):
    """Server-authoritative lag-compensation scheduling audit for one incoming control input."""

    player: PlayerSlot
    channel: _Id
    requested_value: _Finite
    clamped_value: _Finite
    seq: _NonNegativeInt | None = None
    client_tick: _Tick | None = None
    server_tick_at_receipt: _Tick
    scheduled_tick: _Tick
    lead_ticks: int
    was_clamped_future: bool = False
    was_clamped_past: bool = False
    estimated_one_way_ms: _NonNegative = 0.0


class RealtimeDuelVerdict(_Strict):
    """Platform-tagged end-of-duel summary for ONE real-time 2-player match (CB-10, V1/V4/H1–H5).

    ALWAYS enforces V1 play-physics honesty:
    - `is_statistical_verdict` is fixed to `False`.
    - `play_physics_label` is fixed to `PLAY_PHYSICS_LABEL` (`"플레이 물리. 판정이 아닙니다"`).
    - `verdict_label` is fixed to `SINGLE_RUN_NOT_VERDICT_LABEL` (`"1회 실행. 판정이 아닙니다"`).
    - Carries the server's exact 8-component `PlatformTag` and `TrajectoryEvidence` (when completed).
    """

    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    seed: _Seed
    platform: PlatformTag
    winner: PvpWinner
    outcome: CombatOutcomeKind
    decided_by: Literal[
        "ko",
        "simultaneous_ko_draw",
        "timeout",
        "simulation_failed",
        "match_result",
        "disconnect_forfeit",
    ]
    termination: PvpTerminationReason
    forfeited_by: PlayerSlot | None = None
    last_tick: _Tick
    duration_simulated_s: _NonNegative
    elapsed_wall_s: _NonNegative
    rules_id: str | None = None
    rules_hash: _Hash | None = None
    p1_broken_joints: _NonNegativeInt
    p2_broken_joints: _NonNegativeInt
    p1_breaks_inflicted: _NonNegativeInt
    p2_breaks_inflicted: _NonNegativeInt
    total_breaks_streamed: _NonNegativeInt
    p1_lag: PlayerLagStats
    p2_lag: PlayerLagStats
    final_clock: MatchClockSnapshot
    trajectory: TrajectoryEvidence | None = None
    replay_hash: _Hash
    match_result: PvpMatchResult
    combat_outcome: CombatOutcome | None = None
    single_match_notice: SingleMatchVerdictNotice
    is_statistical_verdict: Literal[False] = False
    play_physics_label: Literal[PLAY_PHYSICS_LABEL] = PLAY_PHYSICS_LABEL
    verdict_label: Literal[SINGLE_RUN_NOT_VERDICT_LABEL] = SINGLE_RUN_NOT_VERDICT_LABEL
    safety_label: Literal[GAME_PHYSICS_SAFETY_LABEL] = GAME_PHYSICS_SAFETY_LABEL
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _verify_platform_and_honesty(self) -> RealtimeDuelVerdict:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}")
        if self.match_result.platform != self.platform:
            raise ValueError("match_result.platform must equal verdict.platform (H1)")
        if self.single_match_notice.platform != self.platform:
            raise ValueError("single_match_notice.platform must equal verdict.platform (H1)")
        if self.trajectory is not None and self.trajectory.platform != self.platform:
            raise ValueError("trajectory.platform must equal verdict.platform (H1)")
        if self.final_clock.platform != self.platform:
            raise ValueError("final_clock.platform must equal verdict.platform (H1)")
        if self.PLAY_PHYSICS_REQUIRED_CHECK():
            return self
        return self

    def PLAY_PHYSICS_REQUIRED_CHECK(self) -> bool:
        required = (PLAY_PHYSICS_LABEL, GAME_PHYSICS_SAFETY_LABEL, SINGLE_RUN_NOT_VERDICT_LABEL)
        for lbl in required:
            if lbl not in self.labels:
                raise ValueError(f"mandatory V1/safety label missing from RealtimeDuelVerdict.labels: {lbl!r}")
        return True


# --- Wire Protocol Messages (Client -> Server and Server -> Client) -----------------------------------------


class DuelJoinMessage(_WireObj):
    """Client handshake requesting a seat (`p1`, `p2`, or `spectator`)."""

    type: Literal["duel_join"] = "duel_join"
    protocol: _PositiveInt = REALTIME_DUEL_PROTOCOL_VERSION
    seat: DuelSeat
    participant_id: _ActorId
    display_name: _NonEmpty | None = None
    last_break_seq: _NonNegativeInt = 0
    """Optional reconnect cursor: server replays any reliable break events with `event_seq > last_break_seq`."""


class DuelReadyMessage(_WireObj):
    """Player signals ready to start the live duel."""

    type: Literal["duel_ready"] = "duel_ready"
    ready: bool = True


class DuelControlMessage(_WireObj):
    """Live player actuator input with optional sequence number and client target tick for lag compensation."""

    type: Literal["control"] = "control"
    channel: _Id
    value: _Finite
    seq: _NonNegativeInt | None = None
    client_tick: _Tick | None = None
    client_time_ms: _Finite | None = None
    """Optional client wall-clock timestamp [ms] used when `client_tick` is omitted to infer lead."""


class DuelSeparateMessage(_WireObj):
    """Player request to fire an intentional separator owned by their design."""

    type: Literal["separate"] = "separate"
    separator: _Id


class DuelSnapshotAckMessage(_WireObj):
    """Cumulative client acknowledgement for latest-frame-first flow control (`networking.md` 5.2)."""

    type: Literal["snapshot_ack"] = "snapshot_ack"
    tick: _Tick


class DuelClockPingMessage(_WireObj):
    """Client clock-sync ping carrying client send timestamp [ms] and optionally last observed RTT."""

    type: Literal["clock_ping"] = "clock_ping"
    seq: _NonNegativeInt
    client_send_ms: _Finite
    observed_rtt_ms: _NonNegative | None = None
    """Optional RTT [ms] measured by the client from its previous `clock_pong`."""


class DuelResyncBreaksMessage(_WireObj):
    """Client request to replay all reliable break events with `event_seq > after_seq`."""

    type: Literal["resync_breaks"] = "resync_breaks"
    after_seq: _NonNegativeInt = 0


DuelClientMessage = Annotated[
    Union[
        DuelJoinMessage,
        DuelReadyMessage,
        DuelControlMessage,
        DuelSeparateMessage,
        DuelSnapshotAckMessage,
        DuelClockPingMessage,
        DuelResyncBreaksMessage,
    ],
    Field(discriminator="type"),
]
_CLIENT_ADAPTER: TypeAdapter[DuelClientMessage] = TypeAdapter(DuelClientMessage)


class DuelWelcomeMessage(_WireObj):
    """Server reply to `duel_join` with assigned seat, owned channels, body list, and platform tag."""

    type: Literal["duel_welcome"] = "duel_welcome"
    protocol: Literal[1] = REALTIME_DUEL_PROTOCOL_VERSION
    match_id: _NonEmpty
    seat: DuelSeat
    participant_id: _ActorId
    phase: DuelPhase
    planet: Literal["earth", "mars", "moon"]
    channels: tuple[str, ...]
    separators: tuple[str, ...]
    bodies: tuple[str, ...]
    timestep_s: _Positive
    duration_s: _Positive
    end_tick: _Tick
    lag_comp: LagCompensationConfig
    platform: PlatformTag
    labels: tuple[str, ...]


class DuelStartedMessage(_WireObj):
    """Broadcast when the authoritative simulation begins ticking."""

    type: Literal["duel_started"] = "duel_started"
    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    seed: _Seed
    bodies: tuple[str, ...]
    p1_channels: tuple[str, ...]
    p2_channels: tuple[str, ...]
    clock: MatchClockSnapshot
    platform: PlatformTag
    labels: tuple[str, ...]


class DuelControlAckMessage(_WireObj):
    """Server confirmation of a live control input with its lag-compensated schedule tick."""

    type: Literal["control_ack"] = "control_ack"
    decision: LagCompDecision


class DuelClockPongMessage(_WireObj):
    """Immediate server reply to `clock_ping` carrying server timestamps and current match clock."""

    type: Literal["clock_pong"] = "clock_pong"
    seq: _NonNegativeInt
    client_send_ms: _Finite
    server_recv_ms: _Finite
    server_send_ms: _Finite
    clock: MatchClockSnapshot
    player_lag: PlayerLagStats | None = None


class DuelClockSyncMessage(_WireObj):
    """Periodic authoritative match clock sync broadcast."""

    type: Literal["clock_sync"] = "clock_sync"
    clock: MatchClockSnapshot
    p1_lag: PlayerLagStats
    p2_lag: PlayerLagStats


class DuelSnapshotMessage(_WireObj):
    """Flow-controlled pose snapshot + coalesced reliable break events for one peer."""

    type: Literal["snapshot"] = "snapshot"
    match_id: _NonEmpty
    seat: DuelSeat
    tick: _Tick
    sim_time_s: _NonNegative
    server_wall_ms: _NonNegative
    dropped_intermediate_frames: _NonNegativeInt = 0
    render_time_s: _NonNegative
    """Recommended client interpolation render time (`max(0.0, sim_time_s - interp_delay_s)`)."""
    frame: Frame
    reliable_breaks: tuple[StreamedBreakEvent, ...] = ()


class DuelBreakEventMessage(_WireObj):
    """Dedicated reliable push notification for a structural joint break (never dropped by pose coalescing)."""

    type: Literal["break_event"] = "break_event"
    streamed: StreamedBreakEvent
    replayed: bool = False


class DuelVerdictMessage(_WireObj):
    """Final platform-tagged duel verdict broadcast to all connected players and spectators."""

    type: Literal["duel_verdict"] = "duel_verdict"
    verdict: RealtimeDuelVerdict


class DuelErrorMessage(_WireObj):
    """Structured non-fatal or fatal error sent back to the offending connection."""

    type: Literal["duel_error"] = "duel_error"
    code: RealtimeDuelErrorCode
    message: Annotated[str, Field(min_length=1, max_length=1024)]
    fatal: bool = False


DuelServerMessage = Annotated[
    Union[
        DuelWelcomeMessage,
        DuelStartedMessage,
        DuelControlAckMessage,
        DuelClockPongMessage,
        DuelClockSyncMessage,
        DuelSnapshotMessage,
        DuelBreakEventMessage,
        DuelVerdictMessage,
        DuelErrorMessage,
    ],
    Field(discriminator="type"),
]
_SERVER_ADAPTER: TypeAdapter[DuelServerMessage] = TypeAdapter(DuelServerMessage)


# --- Lag Compensation & Match Clock Trackers ----------------------------------------------------------------


class LagCompTracker:
    """Server-side per-player RTT, jitter, clock-offset, and lag-compensated tick scheduler.

    Implements `docs/decisions/networking.md` §5.2:
    - Measures RTT, one-way delay, RFC-3550-style jitter, and server-minus-client clock offset
      from `clock_ping`/`clock_pong` exchanges.
    - Maps incoming `client_tick` (or `client_time_ms` when `client_tick` is omitted) into the
      authoritative scheduling window `[current_tick + 1, current_tick + max_lead_ticks]`,
      preventing unbounded future look-ahead spoofing while honoring small client lead budgets.
    - Computes recommended client lead ticks (`ceil((one_way_s + jitter_s) / dt)`) clamped to
      `max_lead_ticks` and interpolation target time (`max(0.0, server_sim_time_s - interp_delay_s)`).
    """

    def __init__(
        self,
        player: PlayerSlot,
        *,
        timestep_s: float,
        config: LagCompensationConfig,
        window_samples: int = DEFAULT_PING_WINDOW_SAMPLES,
    ) -> None:
        self.player = player
        self.timestep_s = timestep_s
        self.config = config
        self.max_lead_ticks = max(0, int(round(config.max_lead_s / timestep_s)))
        self._window = window_samples

        self._rtt_samples: list[float] = []
        self._offset_samples: list[float] = []
        self._jitter_ms: float = 0.0
        self._last_rtt_ms: float | None = None
        self._last_seq: int | None = None

        self.controls_accepted: int = 0
        self.controls_clamped_lead: int = 0
        self.controls_clamped_past: int = 0
        self.controls_rejected: int = 0
        self.snapshots_sent: int = 0
        self.snapshots_dropped: int = 0
        self.last_acked_tick: int = -1
        self.breaks_delivered: int = 0

    def record_ping(
        self,
        *,
        seq: int,
        client_send_ms: float,
        server_recv_ms: float,
        server_send_ms: float,
        observed_rtt_ms: float | None = None,
    ) -> ClockSyncSample:
        """Record one ping/pong exchange and update RTT, jitter, and clock-offset estimates."""
        if observed_rtt_ms is not None and math.isfinite(observed_rtt_ms) and observed_rtt_ms >= 0.0:
            rtt_ms = float(observed_rtt_ms)
        else:
            # Server-only processing lower bound when client has not yet echoed its measured RTT.
            rtt_ms = max(0.0, server_send_ms - server_recv_ms)

        one_way_ms = 0.5 * rtt_ms
        # Estimate server_clock - client_clock using symmetric path delay:
        # server_recv ≈ client_send + offset + one_way  =>  offset ≈ server_recv - client_send - one_way
        offset_ms = (server_recv_ms - client_send_ms) - one_way_ms

        if self._last_rtt_ms is not None:
            diff = abs(rtt_ms - self._last_rtt_ms)
            # RFC 3550 smoothed jitter estimator (alpha = 1/16)
            self._jitter_ms += (diff - self._jitter_ms) / 16.0
        self._last_rtt_ms = rtt_ms

        self._rtt_samples.append(rtt_ms)
        self._offset_samples.append(offset_ms)
        if len(self._rtt_samples) > self._window:
            self._rtt_samples.pop(0)
            self._offset_samples.pop(0)

        return ClockSyncSample(
            seq=seq,
            client_send_ms=client_send_ms,
            server_recv_ms=server_recv_ms,
            server_send_ms=server_send_ms,
            rtt_ms=rtt_ms,
            one_way_ms=one_way_ms,
            clock_offset_ms=offset_ms,
        )

    @property
    def mean_rtt_ms(self) -> float | None:
        if not self._rtt_samples:
            return None
        return sum(self._rtt_samples) / len(self._rtt_samples)

    @property
    def one_way_ms(self) -> float:
        mean = self.mean_rtt_ms
        return 0.0 if mean is None else 0.5 * mean

    @property
    def clock_offset_ms(self) -> float:
        if not self._offset_samples:
            return 0.0
        # Median resists one-off spike outliers better than arithmetic mean.
        ordered = sorted(self._offset_samples)
        mid = len(ordered) // 2
        if len(ordered) % 2 == 1:
            return ordered[mid]
        return 0.5 * (ordered[mid - 1] + ordered[mid])

    @property
    def recommended_lead_ticks(self) -> int:
        lead_s = (self.one_way_ms + self._jitter_ms) / MS_PER_SECOND
        if lead_s <= 0.0:
            return 0
        raw = int(math.ceil(lead_s / self.timestep_s))
        return min(self.max_lead_ticks, max(0, raw))

    def render_time_s(self, server_sim_time_s: float) -> float:
        """Client entity-interpolation target time (`networking.md` 5.2(a))."""
        return max(0.0, server_sim_time_s - self.config.interp_delay_s)

    def check_seq(self, seq: int | None, *, strict: bool) -> None:
        """Enforce monotonic control sequence numbers when `strict=True`."""
        if seq is None:
            return
        if strict and self._last_seq is not None and seq <= self._last_seq:
            self.controls_rejected += 1
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.OUT_OF_ORDER_SEQ,
                f"player {self.player.value} control seq {seq} is not strictly greater than last seq {self._last_seq}",
            )
        if self._last_seq is None or seq > self._last_seq:
            self._last_seq = seq

    def resolve_target_tick(
        self,
        *,
        current_tick: int,
        client_tick: int | None,
        client_time_ms: float | None,
        server_wall_ms: float,
        reject_extreme_future: bool = False,
    ) -> tuple[int, int | None, bool, bool]:
        """Compute `(scheduled_tick, effective_client_tick, clamped_future, clamped_past)`.

        Rules (`networking.md` 5.2):
        - Never schedules into the past or the already-executing tick (`min_tick = current_tick + 1`).
        - Caps lead ahead of server at `max_tick = current_tick + max(1, max_lead_ticks)`.
        - If `client_tick` is omitted but `client_time_ms` is supplied and clock sync samples exist,
          infers the intended tick lead from `(client_time_ms + clock_offset_ms) - server_wall_ms`.
        """
        min_tick = current_tick + 1
        max_tick = current_tick + max(1, self.max_lead_ticks)

        effective_client_tick = client_tick
        if effective_client_tick is None and client_time_ms is not None and self._offset_samples:
            est_server_target_ms = client_time_ms + self.clock_offset_ms
            delta_s = (est_server_target_ms - server_wall_ms) / MS_PER_SECOND
            inferred = current_tick + int(round(delta_s / self.timestep_s))
            effective_client_tick = max(0, inferred)

        if effective_client_tick is None:
            return min_tick, None, False, False

        if effective_client_tick < 0:
            self.controls_rejected += 1
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.LAG_COMP_REJECTED,
                f"client_tick must be >= 0, got {effective_client_tick}",
            )

        if effective_client_tick > max_tick:
            if reject_extreme_future:
                self.controls_rejected += 1
                raise RealtimeDuelError(
                    RealtimeDuelErrorCode.LAG_COMP_REJECTED,
                    f"client_tick {effective_client_tick} exceeds lag-comp cap {max_tick} "
                    f"(current_tick={current_tick}, max_lead_ticks={self.max_lead_ticks})",
                )
            self.controls_clamped_lead += 1
            return max_tick, effective_client_tick, True, False

        if effective_client_tick < min_tick:
            self.controls_clamped_past += 1
            return min_tick, effective_client_tick, False, True

        return effective_client_tick, effective_client_tick, False, False

    def snapshot(self) -> PlayerLagStats:
        return PlayerLagStats(
            player=self.player,
            ping_samples=len(self._rtt_samples),
            rtt_ms_latest=self._last_rtt_ms,
            rtt_ms_mean=self.mean_rtt_ms,
            jitter_ms=self._jitter_ms,
            one_way_ms=self.one_way_ms,
            clock_offset_ms=self.clock_offset_ms,
            recommended_lead_ticks=self.recommended_lead_ticks,
            interp_delay_ms=self.config.interp_delay_s * MS_PER_SECOND,
            controls_accepted=self.controls_accepted,
            controls_clamped_lead=self.controls_clamped_lead,
            controls_clamped_past=self.controls_clamped_past,
            controls_rejected=self.controls_rejected,
            snapshots_sent=self.snapshots_sent,
            snapshots_dropped=self.snapshots_dropped,
            last_acked_tick=self.last_acked_tick,
            breaks_delivered=self.breaks_delivered,
        )


class MatchClockSync:
    """Authoritative server match clock tying simulation ticks to monotonic wall clock."""

    def __init__(
        self,
        *,
        match_id: str,
        timestep_s: float,
        duration_s: float,
        end_tick: int,
        lag_comp: LagCompensationConfig,
        platform: PlatformTag,
        clock_fn: Callable[[], float] | None = None,
    ) -> None:
        self._match_id = match_id
        self._timestep_s = timestep_s
        self._duration_s = duration_s
        self._end_tick = end_tick
        self._lag_comp = lag_comp
        self._platform = platform
        self._clock_fn = clock_fn or time.monotonic

        self._origin_s = self._clock_fn()
        self._match_start_s: float | None = None
        self._match_end_s: float | None = None
        self._phase = DuelPhase.LOBBY
        self._server_tick = 0

    def now_wall_ms(self) -> float:
        return max(0.0, (self._clock_fn() - self._origin_s) * MS_PER_SECOND)

    def mark_started(self) -> None:
        self._phase = DuelPhase.RUNNING
        self._match_start_s = self._clock_fn()
        self._match_end_s = None

    def advance_tick(self, tick: int) -> None:
        self._server_tick = tick

    def mark_finished(self, last_tick: int) -> None:
        self._server_tick = last_tick
        self._phase = DuelPhase.FINISHED
        if self._match_start_s is None:
            self._match_start_s = self._clock_fn()
        self._match_end_s = self._clock_fn()

    @property
    def elapsed_wall_s(self) -> float:
        if self._match_start_s is None:
            return 0.0
        end_ref = self._match_end_s if self._match_end_s is not None else self._clock_fn()
        return max(0.0, end_ref - self._match_start_s)

    def snapshot(self) -> MatchClockSnapshot:
        sim_time_s = self._server_tick * self._timestep_s
        remaining_s = max(0.0, self._duration_s - sim_time_s)
        elapsed_s = self.elapsed_wall_s
        pace_ratio = (sim_time_s / elapsed_s) if (elapsed_s > 1e-9 and sim_time_s > 0.0) else 0.0
        return MatchClockSnapshot(
            match_id=self._match_id,
            phase=self._phase,
            server_wall_ms=self.now_wall_ms(),
            match_elapsed_wall_ms=elapsed_s * MS_PER_SECOND,
            server_tick=self._server_tick,
            end_tick=self._end_tick,
            timestep_s=self._timestep_s,
            sim_time_s=sim_time_s,
            duration_s=self._duration_s,
            remaining_sim_s=remaining_s,
            pace_ratio=pace_ratio,
            interp_delay_s=self._lag_comp.interp_delay_s,
            max_lead_s=self._lag_comp.max_lead_s,
            platform=self._platform,
        )


# --- Per-connection WebSocket wrapper -----------------------------------------------------------------------


_CLOSE_SENTINEL = object()


@dataclass(eq=False)
class _PeerConn:
    ws: ServerConnection
    queue_max: int
    send_timeout_s: float
    queue: asyncio.Queue[Any] = field(default_factory=asyncio.Queue)
    seat: DuelSeat | None = None
    participant_id: str | None = None
    display_name: str | None = None
    ready: bool = False
    dropped: bool = False
    last_break_seq_sent: int = 0

    def enqueue_reliable(self, payload: str | bytes) -> bool:
        """Enqueue a reliable message (welcome, break_event, clock_pong, verdict, error).

        If the queue is full of coalescable snapshots, evict the oldest non-reliable message first
        so reliable break events and verdicts are never lost.
        """
        if self.dropped:
            return False
        if self.queue.qsize() >= self.queue_max:
            # Make room by dropping oldest queued snapshot if possible
            evicted = False
            kept: list[Any] = []
            while not self.queue.empty():
                item = self.queue.get_nowait()
                if not evicted and isinstance(item, tuple) and item[0] == "snapshot":
                    evicted = True
                    continue
                kept.append(item)
            for item in kept:
                self.queue.put_nowait(item)
            if not evicted and self.queue.qsize() >= self.queue_max:
                return False
        self.queue.put_nowait(("reliable", payload))
        return True

    def enqueue_snapshot(self, payload: str | bytes) -> bool:
        """Enqueue a pose snapshot; drops if outbound queue is already saturated (latest-frame-first)."""
        if self.dropped:
            return False
        if self.queue.qsize() >= self.queue_max:
            return False
        self.queue.put_nowait(("snapshot", payload))
        return True

    async def pump(self) -> None:
        while True:
            item = await self.queue.get()
            if item is _CLOSE_SENTINEL:
                return
            _, payload = item
            if self.dropped:
                return
            try:
                async with asyncio.timeout(self.send_timeout_s):
                    await self.ws.send(payload)
            except ConnectionClosed:
                self.dropped = True
                return
            except TimeoutError:
                log.warning("realtime duel: peer %s (%s) send timed out; dropping", self.participant_id, self.seat)
                self.dropped = True
                self.ws.transport.abort()
                return

    def close_queue(self) -> None:
        self.queue.put_nowait(_CLOSE_SENTINEL)


def _is_loopback(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


# --- RealtimeDuelSession ------------------------------------------------------------------------------------


class RealtimeDuelSession:
    """Server-authoritative real-time 2-player kinetic/structural-break duel session (CB-10, #339).

    Wraps N-05 `PvpArenaSession` with:
    1. **WebSocket live control** (`serve(...)` + `run_live()`): two players (`p1`, `p2`) and
       optional read-only spectators connect over WebSocket, join seats, ready up, drive their own
       actuators/separators live, and receive flow-controlled pose snapshots.
    2. **Lag compensation** (`LagCompTracker`): NTP-style `clock_ping`/`clock_pong` RTT & offset
       tracking, bounded lead-tick scheduling (`[current_tick + 1, current_tick + max_lead_ticks]`),
       per-player seq monotonicity enforcement, and client interpolation render timestamps.
    3. **Reliable break-event streaming**: every structural joint break is assigned a monotonic
       `event_seq`, pushed immediately as a reliable `break_event` message, coalesced into
       per-player snapshot envelopes (surviving dropped pose frames), and replayable via
       `resync_breaks` or reconnect `last_break_seq`.
    4. **Match clock sync** (`MatchClockSync`): authoritative server tick, simulated time,
       remaining time, elapsed wall time, pace ratio, and periodic `clock_sync` broadcasts.
    5. **Platform-tagged play-physics verdict** (`RealtimeDuelVerdict`): stamped with the server's
       8-component `PlatformTag`, `TrajectoryEvidence`, optional `CombatRules` adjudication,
       CB-06d `SingleMatchVerdictNotice`, and mandatory `"플레이 물리. 판정이 아닙니다"` /
       `"1회 실행. 판정이 아닙니다"` / `GAME_PHYSICS_SAFETY_LABEL` disclosures.

    Can also be driven programmatically in-process (without sockets) via `submit_live_control`,
    `record_clock_ping`, `acknowledge_snapshot`, `step_all`, or `run_live()` while preserving the
    exact same lag-comp, break-event stream, clock sync, and verdict contract.
    """

    def __init__(
        self,
        p1_project: Project,
        p2_project: Project,
        *,
        config: RealtimeDuelConfig | None = None,
        rules: CombatRules | None = None,
        p1_spawn: SpawnTransform | None = None,
        p2_spawn: SpawnTransform | None = None,
        cache: PartCache | None = None,
        clock_fn: Callable[[], float] | None = None,
        on_break: Callable[[StreamedBreakEvent], None] | None = None,
        on_verdict: Callable[[RealtimeDuelVerdict], None] | None = None,
    ) -> None:
        self.config = config or RealtimeDuelConfig()
        self.rules = rules
        self.p1_project = p1_project
        self.p2_project = p2_project
        self._cache = cache
        self._on_break = on_break
        self._on_verdict = on_verdict

        if rules is not None:
            fairness = validate_match_fairness(
                p1_project,
                p2_project,
                rules,
                p1_spawn=p1_spawn,
                p2_spawn=p2_spawn,
                config=self.config.match,
                cache=cache,
                strict=False,
            )
            self.fairness_report = fairness
            if self.config.validate_rules_strict and not fairness.passed:
                summary = "; ".join(f"[{v.code.value}] {v.message}" for v in fairness.errors)
                raise RealtimeDuelError(
                    RealtimeDuelErrorCode.FAIRNESS_VIOLATION,
                    f"pre-match CombatRules validation failed: {summary}",
                )
        else:
            self.fairness_report = None

        self._pvp = PvpArenaSession(
            p1_project,
            p2_project,
            config=self.config.match,
            p1_spawn=p1_spawn,
            p2_spawn=p2_spawn,
            cache=cache,
        )
        self._body_ids: tuple[str, ...] = tuple(b.id for b in self._pvp.arena.tree.bodies)

        self._clock = MatchClockSync(
            match_id=self.config.match.match_id,
            timestep_s=self._pvp.timestep_s,
            duration_s=self.config.match.duration_s,
            end_tick=self._pvp.end_tick,
            lag_comp=self.config.match.lag_comp,
            platform=self._pvp.platform,
            clock_fn=clock_fn,
        )
        self._lag: dict[PlayerSlot, LagCompTracker] = {
            PlayerSlot.P1: LagCompTracker(
                PlayerSlot.P1,
                timestep_s=self._pvp.timestep_s,
                config=self.config.match.lag_comp,
                window_samples=self.config.ping_window_samples,
            ),
            PlayerSlot.P2: LagCompTracker(
                PlayerSlot.P2,
                timestep_s=self._pvp.timestep_s,
                config=self.config.match.lag_comp,
                window_samples=self.config.ping_window_samples,
            ),
        }

        # Reliable break-event streaming log
        self._break_seq: int = 0
        self._break_history: list[StreamedBreakEvent] = []
        self._broken_counts: dict[PlayerSlot, int] = {PlayerSlot.P1: 0, PlayerSlot.P2: 0}
        self._control_decisions: list[LagCompDecision] = []

        # Connected WebSocket peers
        self._player_conns: dict[PlayerSlot, _PeerConn | None] = {PlayerSlot.P1: None, PlayerSlot.P2: None}
        self._spectator_conns: set[_PeerConn] = set()
        self._all_conns: set[_PeerConn] = set()

        # Async coordination state
        self._phase: DuelPhase = DuelPhase.LOBBY
        self._both_ready_event: asyncio.Event | None = None
        self._finished_event: asyncio.Event | None = None
        self._run_task: asyncio.Task[RealtimeDuelVerdict] | None = None
        self._forfeited_by: PlayerSlot | None = None
        self._verdict: RealtimeDuelVerdict | None = None

    # --- Public read-only properties ------------------------------------------------------------------------

    @property
    def match_id(self) -> str:
        return self.config.match.match_id

    @property
    def phase(self) -> DuelPhase:
        return self._phase

    @property
    def platform(self) -> PlatformTag:
        return self._pvp.platform

    @property
    def body_ids(self) -> tuple[str, ...]:
        return self._body_ids

    @property
    def pvp_session(self) -> PvpArenaSession:
        return self._pvp

    @property
    def verdict(self) -> RealtimeDuelVerdict | None:
        return self._verdict

    @property
    def streamed_breaks(self) -> tuple[StreamedBreakEvent, ...]:
        return tuple(self._break_history)

    @property
    def control_decisions(self) -> tuple[LagCompDecision, ...]:
        return tuple(self._control_decisions)

    def channels_for(self, player: PlayerSlot) -> tuple[str, ...]:
        return self._pvp.channels_for(player)

    def separators_for(self, player: PlayerSlot) -> tuple[str, ...]:
        return self._pvp.separators_for(player)

    def clock_snapshot(self) -> MatchClockSnapshot:
        return self._clock.snapshot()

    def lag_stats(self, player: PlayerSlot) -> PlayerLagStats:
        return self._lag[player].snapshot()

    def breaks_since(self, after_seq: int = 0) -> tuple[StreamedBreakEvent, ...]:
        """Return all reliable break events with `event_seq > after_seq` in exact monotonic order."""
        return tuple(ev for ev in self._break_history if ev.event_seq > after_seq)

    def session_labels(self) -> tuple[str, ...]:
        return (
            PLAY_PHYSICS_LABEL,
            SINGLE_RUN_NOT_VERDICT_LABEL,
            GAME_PHYSICS_SAFETY_LABEL,
            REALTIME_DUEL_PLAY_PHYSICS_LABEL,
            REALTIME_DUEL_LAG_COMP_LABEL,
        )

    # --- Direct control, ping, ack, separation APIs (used by WebSocket handler & in-process callers) --------

    def record_clock_ping(
        self,
        player: PlayerSlot,
        *,
        seq: int,
        client_send_ms: float,
        observed_rtt_ms: float | None = None,
    ) -> tuple[ClockSyncSample, DuelClockPongMessage]:
        """Process one NTP-style `clock_ping` for `player`, updating lag stats and returning `clock_pong`."""
        server_recv_ms = self._clock.now_wall_ms()
        server_send_ms = self._clock.now_wall_ms()
        sample = self._lag[player].record_ping(
            seq=seq,
            client_send_ms=client_send_ms,
            server_recv_ms=server_recv_ms,
            server_send_ms=server_send_ms,
            observed_rtt_ms=observed_rtt_ms,
        )
        pong = DuelClockPongMessage(
            seq=seq,
            client_send_ms=client_send_ms,
            server_recv_ms=server_recv_ms,
            server_send_ms=server_send_ms,
            clock=self._clock.snapshot(),
            player_lag=self._lag[player].snapshot(),
        )
        return sample, pong

    def submit_live_control(
        self,
        player: PlayerSlot,
        channel: str,
        value: float,
        *,
        seq: int | None = None,
        client_tick: int | None = None,
        client_time_ms: float | None = None,
    ) -> LagCompDecision:
        """Validate, lag-compensate, and route a live control input for `player`."""
        if self._phase is DuelPhase.FINISHED:
            raise RealtimeDuelError(RealtimeDuelErrorCode.DUEL_FINALIZED, "cannot submit control after duel finished")
        _check_safety_text(channel, field_name="channel")

        tracker = self._lag[player]
        tracker.check_seq(seq, strict=self.config.enforce_strict_seq)

        owned = self._pvp.arena.player_channels[player]
        if channel not in owned:
            tracker.controls_rejected += 1
            other = self._pvp.arena.player_channels[player.opponent]
            if channel in other:
                raise RealtimeDuelError(
                    RealtimeDuelErrorCode.CROSS_SLOT_FORBIDDEN,
                    f"player {player.value} cannot command opponent channel {channel!r}",
                )
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.INVALID_CHANNEL,
                f"unknown channel {channel!r} for {player.value}; available: {sorted(owned)}",
            )

        if not math.isfinite(value):
            tracker.controls_rejected += 1
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.INVALID_CONTROL,
                f"control value must be finite, got {value}",
            )

        current_tick = self._clock.snapshot().server_tick
        scheduled_tick, eff_client_tick, clamped_future, clamped_past = tracker.resolve_target_tick(
            current_tick=current_tick,
            client_tick=client_tick,
            client_time_ms=client_time_ms,
            server_wall_ms=self._clock.now_wall_ms(),
            reject_extreme_future=self.config.reject_extreme_future_ticks,
        )

        try:
            clamped_val = self._pvp.submit_control(
                player,
                channel,
                value,
                seq=seq,
                client_tick=scheduled_tick,
            )
        except PvpError as exc:
            tracker.controls_rejected += 1
            raise RealtimeDuelError(RealtimeDuelErrorCode.INVALID_CONTROL, str(exc)) from exc

        tracker.controls_accepted += 1
        lead_ticks = 0 if eff_client_tick is None else (scheduled_tick - eff_client_tick)
        decision = LagCompDecision(
            player=player,
            channel=channel,
            requested_value=float(value),
            clamped_value=clamped_val,
            seq=seq,
            client_tick=eff_client_tick,
            server_tick_at_receipt=current_tick,
            scheduled_tick=scheduled_tick,
            lead_ticks=lead_ticks,
            was_clamped_future=clamped_future,
            was_clamped_past=clamped_past,
            estimated_one_way_ms=tracker.one_way_ms,
        )
        self._control_decisions.append(decision)
        return decision

    def submit_live_control_input(self, ctrl: PvpControlInput) -> LagCompDecision:
        """Convenience wrapper accepting `PvpControlInput`."""
        return self.submit_live_control(
            ctrl.player,
            ctrl.channel,
            ctrl.value,
            seq=ctrl.seq,
            client_tick=ctrl.client_tick,
        )

    def submit_live_separation(self, player: PlayerSlot, separator: str) -> None:
        """Route a player-owned intentional separation request into the arena session."""
        if self._phase is DuelPhase.FINISHED:
            raise RealtimeDuelError(RealtimeDuelErrorCode.DUEL_FINALIZED, "cannot trigger separation after duel finished")
        _check_safety_text(separator, field_name="separator")
        try:
            self._pvp.request_separation(player, separator)
        except PvpError as exc:
            raise RealtimeDuelError(RealtimeDuelErrorCode.INVALID_CHANNEL, str(exc)) from exc

    def acknowledge_snapshot(self, player: PlayerSlot, tick: int) -> None:
        """Record a player's cumulative snapshot `ack` for flow control."""
        if tick < 0:
            raise RealtimeDuelError(RealtimeDuelErrorCode.PROTOCOL_ERROR, f"ack tick must be >= 0, got {tick}")
        self._pvp.acknowledge_snapshot(player, tick)
        tracker = self._lag[player]
        if tick > tracker.last_acked_tick:
            tracker.last_acked_tick = tick

    # --- Break-event streaming & verdict assembly -----------------------------------------------------------

    def _record_breaks(self, breaks: Sequence[PvpBreakEvent]) -> tuple[StreamedBreakEvent, ...]:
        if not breaks:
            return ()
        now_ms = self._clock.now_wall_ms()
        emitted: list[StreamedBreakEvent] = []
        for bev in breaks:
            self._break_seq += 1
            self._broken_counts[bev.victim] += 1
            wrapped = StreamedBreakEvent(
                event_seq=self._break_seq,
                match_id=self.match_id,
                server_wall_ms=now_ms,
                event=bev,
                p1_broken_total=self._broken_counts[PlayerSlot.P1],
                p2_broken_total=self._broken_counts[PlayerSlot.P2],
            )
            self._break_history.append(wrapped)
            if len(self._break_history) > DEFAULT_MAX_BREAK_HISTORY:
                self._break_history.pop(0)
            emitted.append(wrapped)
            if self._on_break is not None:
                self._on_break(wrapped)
        return tuple(emitted)

    def _build_verdict(self, match_result: PvpMatchResult) -> RealtimeDuelVerdict:
        self._clock.mark_finished(match_result.last_tick)
        self._phase = DuelPhase.FINISHED

        combat_outcome: CombatOutcome | None = None
        rules_id: str | None = None
        rules_hash: str | None = None
        if self.rules is not None:
            combat_outcome = adjudicate_match_result(match_result, self.rules)
            rules_id = combat_outcome.rules_id
            rules_hash = combat_outcome.rules_hash

        # Both sides in a CB-10 real-time duel are manual players -> CB-06d SingleMatchVerdictNotice
        notice = single_match_verdict_notice(
            match_result,
            rules=self.rules,
            p1_control_mode=ControlMode.MANUAL,
            p2_control_mode=ControlMode.MANUAL,
        )
        classified = classify_match_outcome(
            match_result,
            rules=self.rules,
            p1_control_mode=ControlMode.MANUAL,
            p2_control_mode=ControlMode.MANUAL,
        )

        winner = match_result.winner
        outcome = classified.outcome
        decided_by: Literal[
            "ko",
            "simultaneous_ko_draw",
            "timeout",
            "simulation_failed",
            "match_result",
            "disconnect_forfeit",
        ] = classified.decided_by

        if combat_outcome is not None:
            winner = combat_outcome.winner

        if self._forfeited_by is not None and match_result.termination is not PvpTerminationReason.SIMULATION_FAILED:
            winner = PvpWinner.P2 if self._forfeited_by is PlayerSlot.P1 else PvpWinner.P1
            outcome = CombatOutcomeKind.P2_WIN if self._forfeited_by is PlayerSlot.P1 else CombatOutcomeKind.P1_WIN
            decided_by = "disconnect_forfeit"

        labels_list: list[str] = [
            PLAY_PHYSICS_LABEL,
            SINGLE_RUN_NOT_VERDICT_LABEL,
            GAME_PHYSICS_SAFETY_LABEL,
            SINGLE_MATCH_LABEL,
            REALTIME_DUEL_PLAY_PHYSICS_LABEL,
            REALTIME_DUEL_LAG_COMP_LABEL,
        ]
        for lbl in match_result.labels:
            if lbl not in labels_list:
                labels_list.append(lbl)
        if self._forfeited_by is not None:
            labels_list.append(f"연결 종료 기권: {self._forfeited_by.value} 연결 끊김으로 대결이 종료되었습니다")

        verdict = RealtimeDuelVerdict(
            match_id=self.match_id,
            planet=match_result.planet,
            seed=match_result.seed,
            platform=match_result.platform,
            winner=winner,
            outcome=outcome,
            decided_by=decided_by,
            termination=match_result.termination,
            forfeited_by=self._forfeited_by,
            last_tick=match_result.last_tick,
            duration_simulated_s=match_result.duration_simulated_s,
            elapsed_wall_s=self._clock.elapsed_wall_s,
            rules_id=rules_id,
            rules_hash=rules_hash,
            p1_broken_joints=match_result.p1.broken_joints,
            p2_broken_joints=match_result.p2.broken_joints,
            p1_breaks_inflicted=match_result.p1.breaks_inflicted,
            p2_breaks_inflicted=match_result.p2.breaks_inflicted,
            total_breaks_streamed=self._break_seq,
            p1_lag=self._lag[PlayerSlot.P1].snapshot(),
            p2_lag=self._lag[PlayerSlot.P2].snapshot(),
            final_clock=self._clock.snapshot(),
            trajectory=match_result.trajectory,
            replay_hash=match_result.replay_hash,
            match_result=match_result,
            combat_outcome=combat_outcome,
            single_match_notice=notice,
            labels=tuple(labels_list),
        )
        self._verdict = verdict
        if self._on_verdict is not None:
            self._on_verdict(verdict)
        return verdict

    # --- Synchronous in-process runner (no sockets required) ------------------------------------------------

    def run_sync(
        self,
        *,
        on_tick: Callable[[PvpTickUpdate, tuple[StreamedBreakEvent, ...], MatchClockSnapshot], None] | None = None,
        auto_ack: bool = True,
    ) -> RealtimeDuelVerdict:
        """Run the duel synchronously in-process with lag-comp, break streaming, clock sync, and verdict."""
        if self._phase is not DuelPhase.LOBBY:
            raise RealtimeDuelError(
                RealtimeDuelErrorCode.DUEL_ALREADY_STARTED,
                f"duel {self.match_id!r} is already in phase {self._phase.value}",
            )
        self._phase = DuelPhase.RUNNING
        self._clock.mark_started()

        for update in self._pvp:
            self._clock.advance_tick(update.frame.tick)
            streamed = self._record_breaks(update.breaks)
            for slot in (PlayerSlot.P1, PlayerSlot.P2):
                env = update.envelopes.get(slot)
                tracker = self._lag[slot]
                if env is not None:
                    tracker.snapshots_sent += 1
                    tracker.snapshots_dropped += env.dropped_intermediate_frames
                    tracker.breaks_delivered += len(env.reliable_breaks)
                    if auto_ack:
                        self.acknowledge_snapshot(slot, env.tick)
            if on_tick is not None:
                on_tick(update, streamed, self._clock.snapshot())

        assert self._pvp.result is not None
        return self._build_verdict(self._pvp.result)

    # --- Asynchronous WebSocket Server & Live Match Loop ----------------------------------------------------

    def serve(
        self,
        host: str = "127.0.0.1",
        port: int = 0,
        *,
        allowed_origins: Sequence[str | None],
        allow_remote: bool = False,
        ssl: ssl_module.SSLContext | None = None,
    ):
        """Open a WebSocket server for this real-time duel session.

        Usage:
            async with duel.serve("127.0.0.1", 0, allowed_origins=[None]) as server:
                port = server.sockets[0].getsockname()[1]
                ...

        Mirrors `kinetra_engine.protocol.Hub.serve`: loopback-only unless `allow_remote=True`.
        """
        if not allow_remote and not _is_loopback(host):
            raise ValueError(
                f"{host!r} is not a loopback address: pass allow_remote=True to listen on a non-loopback interface"
            )
        return serve(
            self._ws_handler,
            host,
            port,
            origins=list(allowed_origins),
            ssl=ssl,
            max_size=self.config.max_message_bytes,
        )

    def _ensure_async_events(self) -> None:
        if self._both_ready_event is None:
            self._both_ready_event = asyncio.Event()
        if self._finished_event is None:
            self._finished_event = asyncio.Event()

    def _check_both_ready(self) -> bool:
        p1 = self._player_conns[PlayerSlot.P1]
        p2 = self._player_conns[PlayerSlot.P2]
        if p1 is None or p2 is None or p1.dropped or p2.dropped:
            return False
        if not self.config.require_both_players_ready:
            return True
        return p1.ready and p2.ready

    async def wait_for_ready(self, timeout: float | None = None) -> None:
        """Await until both P1 and P2 are connected and ready."""
        self._ensure_async_events()
        assert self._both_ready_event is not None
        if self._check_both_ready():
            self._both_ready_event.set()
        if timeout is None:
            await self._both_ready_event.wait()
        else:
            await asyncio.wait_for(self._both_ready_event.wait(), timeout=timeout)

    async def wait_for_verdict(self, timeout: float | None = None) -> RealtimeDuelVerdict:
        """Await completion of the live duel and return its platform-tagged `RealtimeDuelVerdict`."""
        if self._verdict is not None:
            return self._verdict
        self._ensure_async_events()
        assert self._finished_event is not None
        if timeout is None:
            await self._finished_event.wait()
        else:
            await asyncio.wait_for(self._finished_event.wait(), timeout=timeout)
        assert self._verdict is not None
        return self._verdict

    async def run_live(
        self,
        *,
        wait_for_players: bool = True,
        ready_timeout_s: float | None = None,
        on_tick: Callable[[PvpTickUpdate, tuple[StreamedBreakEvent, ...], MatchClockSnapshot], Awaitable[None] | None]
        | None = None,
    ) -> RealtimeDuelVerdict:
        """Run the authoritative real-time duel loop asynchronously, streaming frames, breaks, and clock sync."""
        self._ensure_async_events()
        if self._phase is DuelPhase.FINISHED:
            assert self._verdict is not None
            return self._verdict
        if self._phase is DuelPhase.RUNNING:
            return await self.wait_for_verdict()

        if wait_for_players:
            await self.wait_for_ready(timeout=ready_timeout_s)

        self._phase = DuelPhase.RUNNING
        self._clock.mark_started()

        started_msg = DuelStartedMessage(
            match_id=self.match_id,
            planet=self._pvp.arena.planet,  # type: ignore[arg-type]
            seed=self.config.match.seed,
            bodies=self._body_ids,
            p1_channels=self.channels_for(PlayerSlot.P1),
            p2_channels=self.channels_for(PlayerSlot.P2),
            clock=self._clock.snapshot(),
            platform=self.platform,
            labels=self.session_labels(),
        )
        self._broadcast_reliable(started_msg)

        last_clock_sync_wall_s = self._clock.elapsed_wall_s
        step_counter = 0

        pvp_iter = iter(self._pvp)
        for update in pvp_iter:
            self._clock.advance_tick(update.frame.tick)
            streamed = self._record_breaks(update.breaks)

            # 1. Push every structural break immediately on the reliable channel to all peers.
            for sb in streamed:
                self._broadcast_break(sb)

            # 2. Deliver per-player flow-controlled snapshots (and spectator snapshots).
            self._dispatch_snapshots(update, streamed)

            # 3. Periodic authoritative clock sync broadcast.
            now_elapsed_s = self._clock.elapsed_wall_s
            if now_elapsed_s - last_clock_sync_wall_s >= self.config.clock_sync_interval_s:
                last_clock_sync_wall_s = now_elapsed_s
                self._broadcast_clock_sync()

            if on_tick is not None:
                maybe = on_tick(update, streamed, self._clock.snapshot())
                if asyncio.iscoroutine(maybe):
                    await maybe

            # 4. Disconnect forfeit check (if configured): stop streaming and drain single iterator cleanly.
            if self._forfeited_by is not None:
                break

            # 5. Pace against monotonic wall clock when pace_scale > 0, else yield to event loop.
            step_counter += 1
            if self.config.pace_scale > 0.0:
                target_wall_s = (update.frame.tick * self._pvp.timestep_s) / self.config.pace_scale
                sleep_s = target_wall_s - self._clock.elapsed_wall_s
                if sleep_s > 0.0:
                    await asyncio.sleep(sleep_s)
                else:
                    await asyncio.sleep(0)
            elif step_counter % DEFAULT_STEP_YIELD_INTERVAL_TICKS == 0:
                await asyncio.sleep(0)

        # If loop broke early due to disconnect forfeit, drain the same iterator so PvpArenaSession finalizes.
        if self._pvp.result is None:
            for _ in pvp_iter:
                pass
        assert self._pvp.result is not None

        # Final clock sync & platform-tagged verdict broadcast.
        self._broadcast_clock_sync()
        verdict = self._build_verdict(self._pvp.result)
        self._broadcast_reliable(DuelVerdictMessage(verdict=verdict))

        assert self._finished_event is not None
        self._finished_event.set()
        return verdict

    # --- Broadcast & Snapshot helpers -----------------------------------------------------------------------

    def _send_reliable(self, conn: _PeerConn, msg: BaseModel) -> None:
        conn.enqueue_reliable(msg.model_dump_json())

    def _broadcast_reliable(self, msg: BaseModel) -> None:
        encoded = msg.model_dump_json()
        for conn in tuple(self._all_conns):
            if conn.seat is not None and not conn.dropped:
                conn.enqueue_reliable(encoded)

    def _broadcast_break(self, streamed: StreamedBreakEvent) -> None:
        msg = DuelBreakEventMessage(streamed=streamed, replayed=False)
        encoded = msg.model_dump_json()
        for conn in tuple(self._all_conns):
            if conn.seat is not None and not conn.dropped:
                if conn.enqueue_reliable(encoded):
                    conn.last_break_seq_sent = max(conn.last_break_seq_sent, streamed.event_seq)

    def _broadcast_clock_sync(self) -> None:
        msg = DuelClockSyncMessage(
            clock=self._clock.snapshot(),
            p1_lag=self._lag[PlayerSlot.P1].snapshot(),
            p2_lag=self._lag[PlayerSlot.P2].snapshot(),
        )
        self._broadcast_reliable(msg)

    def _dispatch_snapshots(
        self,
        update: PvpTickUpdate,
        streamed_this_tick: tuple[StreamedBreakEvent, ...],
    ) -> None:
        now_ms = self._clock.now_wall_ms()
        # Map raw PvpBreakEvent -> StreamedBreakEvent by (tick, arena_joint_id) for coalesced envelope attachment
        by_key = {(sb.event.tick, sb.event.arena_joint_id): sb for sb in self._break_history}
        binary_payload: bytes | None = None
        if self.config.binary_frames:
            binary_payload = encode_frame(update.frame, self._body_ids)

        for slot in (PlayerSlot.P1, PlayerSlot.P2):
            env = update.envelopes.get(slot)
            if env is None:
                continue
            tracker = self._lag[slot]
            tracker.snapshots_sent += 1
            tracker.snapshots_dropped += env.dropped_intermediate_frames
            tracker.breaks_delivered += len(env.reliable_breaks)

            conn = self._player_conns[slot]
            if conn is None or conn.dropped:
                # Auto-ack unconnected slot so opponent/physics is never affected
                self.acknowledge_snapshot(slot, env.tick)
                continue

            reliable_wrapped = tuple(
                by_key[(b.tick, b.arena_joint_id)]
                for b in env.reliable_breaks
                if (b.tick, b.arena_joint_id) in by_key
            )
            snap_msg = DuelSnapshotMessage(
                match_id=self.match_id,
                seat=DuelSeat.P1 if slot is PlayerSlot.P1 else DuelSeat.P2,
                tick=env.tick,
                sim_time_s=env.sim_time_s,
                server_wall_ms=now_ms,
                dropped_intermediate_frames=env.dropped_intermediate_frames,
                render_time_s=tracker.render_time_s(env.sim_time_s),
                frame=update.frame,
                reliable_breaks=reliable_wrapped,
            )
            # Final/break-bearing snapshots use reliable queue so break coalescing is never lost.
            if reliable_wrapped:
                conn.enqueue_reliable(snap_msg.model_dump_json())
            else:
                conn.enqueue_snapshot(snap_msg.model_dump_json())
            if binary_payload is not None:
                conn.enqueue_snapshot(binary_payload)

        # Spectators receive read-only snapshots (coalescable) without stalling players
        if self._spectator_conns:
            spec_render_time = max(0.0, update.frame.sim_time_s - self.config.match.lag_comp.interp_delay_s)
            spec_msg = DuelSnapshotMessage(
                match_id=self.match_id,
                seat=DuelSeat.SPECTATOR,
                tick=update.frame.tick,
                sim_time_s=update.frame.sim_time_s,
                server_wall_ms=now_ms,
                dropped_intermediate_frames=0,
                render_time_s=spec_render_time,
                frame=update.frame,
                reliable_breaks=streamed_this_tick,
            )
            encoded = spec_msg.model_dump_json()
            for sconn in tuple(self._spectator_conns):
                if not sconn.dropped:
                    sconn.enqueue_snapshot(encoded)
                    if binary_payload is not None:
                        sconn.enqueue_snapshot(binary_payload)

    # --- WebSocket connection handler -----------------------------------------------------------------------

    async def _ws_handler(self, ws: ServerConnection) -> None:
        self._ensure_async_events()
        conn = _PeerConn(
            ws=ws,
            queue_max=self.config.outbound_queue_max,
            send_timeout_s=self.config.send_timeout_s,
        )
        self._all_conns.add(conn)
        writer = asyncio.create_task(conn.pump())
        try:
            async for raw in ws:
                self._handle_wire_message(conn, raw)
        except ConnectionClosed:
            pass
        finally:
            self._handle_disconnect(conn)
            conn.close_queue()
            await writer

    def _send_error(self, conn: _PeerConn, code: RealtimeDuelErrorCode, message: str, *, fatal: bool = False) -> None:
        clipped = message if len(message) <= 1024 else message[:1021] + "..."
        self._send_reliable(conn, DuelErrorMessage(code=code, message=clipped or code.value, fatal=fatal))

    def _handle_disconnect(self, conn: _PeerConn) -> None:
        self._all_conns.discard(conn)
        if conn.seat is DuelSeat.SPECTATOR:
            self._spectator_conns.discard(conn)
            return
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is not None and self._player_conns.get(slot) is conn:
            self._player_conns[slot] = None
            if self._phase is DuelPhase.RUNNING and self.config.forfeit_on_disconnect and self._forfeited_by is None:
                self._forfeited_by = slot

    def _handle_wire_message(self, conn: _PeerConn, raw: str | bytes) -> None:
        if isinstance(raw, bytes):
            self._send_error(
                conn,
                RealtimeDuelErrorCode.PROTOCOL_ERROR,
                "client messages must be UTF-8 JSON text frames",
            )
            return
        try:
            msg = _CLIENT_ADAPTER.validate_json(raw)
        except (ValidationError, ValueError) as exc:
            self._send_error(conn, RealtimeDuelErrorCode.PROTOCOL_ERROR, f"invalid message: {exc}")
            return

        if isinstance(msg, DuelJoinMessage):
            self._on_join(conn, msg)
            return

        if conn.seat is None:
            self._send_error(conn, RealtimeDuelErrorCode.NOT_JOINED, "must send duel_join before other messages")
            return

        if isinstance(msg, DuelReadyMessage):
            self._on_ready(conn, msg)
        elif isinstance(msg, DuelClockPingMessage):
            self._on_clock_ping(conn, msg)
        elif isinstance(msg, DuelControlMessage):
            self._on_control(conn, msg)
        elif isinstance(msg, DuelSeparateMessage):
            self._on_separate(conn, msg)
        elif isinstance(msg, DuelSnapshotAckMessage):
            self._on_snapshot_ack(conn, msg)
        elif isinstance(msg, DuelResyncBreaksMessage):
            self._on_resync_breaks(conn, msg)

    def _on_join(self, conn: _PeerConn, msg: DuelJoinMessage) -> None:
        if conn.seat is not None:
            self._send_error(conn, RealtimeDuelErrorCode.ALREADY_JOINED, "connection already joined a seat")
            return
        try:
            _check_safety_text(msg.participant_id, field_name="participant_id")
            if msg.display_name is not None:
                _check_safety_text(msg.display_name, field_name="display_name")
        except RealtimeDuelError as exc:
            self._send_error(conn, exc.code, str(exc), fatal=True)
            return

        slot = msg.seat.to_player_slot()
        if slot is not None:
            existing = self._player_conns[slot]
            if existing is not None and not existing.dropped:
                self._send_error(
                    conn,
                    RealtimeDuelErrorCode.SLOT_TAKEN,
                    f"player slot {slot.value} is already occupied",
                    fatal=True,
                )
                return
            self._player_conns[slot] = conn
            channels = self.channels_for(slot)
            separators = self.separators_for(slot)
        else:
            if len(self._spectator_conns) >= self.config.max_spectators:
                self._send_error(
                    conn,
                    RealtimeDuelErrorCode.SPECTATOR_LIMIT_REACHED,
                    f"spectator limit ({self.config.max_spectators}) reached",
                    fatal=True,
                )
                return
            self._spectator_conns.add(conn)
            channels = ()
            separators = ()

        conn.seat = msg.seat
        conn.participant_id = msg.participant_id
        conn.display_name = msg.display_name or msg.participant_id

        welcome = DuelWelcomeMessage(
            match_id=self.match_id,
            seat=msg.seat,
            participant_id=msg.participant_id,
            phase=self._phase,
            planet=self._pvp.arena.planet,  # type: ignore[arg-type]
            channels=channels,
            separators=separators,
            bodies=self._body_ids,
            timestep_s=self._pvp.timestep_s,
            duration_s=self.config.match.duration_s,
            end_tick=self._pvp.end_tick,
            lag_comp=self.config.match.lag_comp,
            platform=self.platform,
            labels=self.session_labels(),
        )
        self._send_reliable(conn, welcome)

        # Replay any missed reliable break events for late-joining or reconnecting clients.
        for sb in self.breaks_since(msg.last_break_seq):
            self._send_reliable(conn, DuelBreakEventMessage(streamed=sb, replayed=True))
            conn.last_break_seq_sent = max(conn.last_break_seq_sent, sb.event_seq)

        # If duel already finished, deliver the platform-tagged verdict immediately.
        if self._verdict is not None:
            self._send_reliable(conn, DuelVerdictMessage(verdict=self._verdict))

        if self._check_both_ready() and self._both_ready_event is not None:
            self._both_ready_event.set()

    def _on_ready(self, conn: _PeerConn, msg: DuelReadyMessage) -> None:
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is None:
            self._send_error(conn, RealtimeDuelErrorCode.SPECTATOR_READ_ONLY, "spectators cannot toggle duel_ready")
            return
        conn.ready = msg.ready
        if self._check_both_ready() and self._both_ready_event is not None:
            self._both_ready_event.set()

    def _on_clock_ping(self, conn: _PeerConn, msg: DuelClockPingMessage) -> None:
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is not None:
            _, pong = self.record_clock_ping(
                slot,
                seq=msg.seq,
                client_send_ms=msg.client_send_ms,
                observed_rtt_ms=msg.observed_rtt_ms,
            )
            self._send_reliable(conn, pong)
            return
        # Spectators can also sync their display clock without mutating player lag trackers.
        now_ms = self._clock.now_wall_ms()
        pong = DuelClockPongMessage(
            seq=msg.seq,
            client_send_ms=msg.client_send_ms,
            server_recv_ms=now_ms,
            server_send_ms=self._clock.now_wall_ms(),
            clock=self._clock.snapshot(),
            player_lag=None,
        )
        self._send_reliable(conn, pong)

    def _on_control(self, conn: _PeerConn, msg: DuelControlMessage) -> None:
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is None:
            self._send_error(
                conn,
                RealtimeDuelErrorCode.SPECTATOR_READ_ONLY,
                "spectators are read-only and cannot send control inputs",
            )
            return
        try:
            decision = self.submit_live_control(
                slot,
                msg.channel,
                msg.value,
                seq=msg.seq,
                client_tick=msg.client_tick,
                client_time_ms=msg.client_time_ms,
            )
        except RealtimeDuelError as exc:
            self._send_error(conn, exc.code, str(exc))
            return
        self._send_reliable(conn, DuelControlAckMessage(decision=decision))

    def _on_separate(self, conn: _PeerConn, msg: DuelSeparateMessage) -> None:
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is None:
            self._send_error(
                conn,
                RealtimeDuelErrorCode.SPECTATOR_READ_ONLY,
                "spectators are read-only and cannot trigger separations",
            )
            return
        try:
            self.submit_live_separation(slot, msg.separator)
        except RealtimeDuelError as exc:
            self._send_error(conn, exc.code, str(exc))

    def _on_snapshot_ack(self, conn: _PeerConn, msg: DuelSnapshotAckMessage) -> None:
        slot = conn.seat.to_player_slot() if conn.seat is not None else None
        if slot is None:
            return
        try:
            self.acknowledge_snapshot(slot, msg.tick)
        except RealtimeDuelError as exc:
            self._send_error(conn, exc.code, str(exc))

    def _on_resync_breaks(self, conn: _PeerConn, msg: DuelResyncBreaksMessage) -> None:
        for sb in self.breaks_since(msg.after_seq):
            self._send_reliable(conn, DuelBreakEventMessage(streamed=sb, replayed=True))
            conn.last_break_seq_sent = max(conn.last_break_seq_sent, sb.event_seq)


# --- Deterministic V4 Replay Verification Helper ------------------------------------------------------------


def replay_realtime_duel(
    p1_project: Project,
    p2_project: Project,
    prior: RealtimeDuelVerdict,
    *,
    config: PvpMatchConfig | None = None,
    cache: PartCache | None = None,
) -> tuple[PvpMatchResult, TrajectoryComparison | None]:
    """Deterministically replay a completed `RealtimeDuelVerdict` and verify V4/H2 trajectory match.

    Re-runs `prior.match_result` with its exact recorded spawns & lag-compensated server-applied
    controls via `replay_pvp_match` and compares the resulting `TrajectoryEvidence` under H1/H2
    (`TrajectoryComparison.MATCH` on the same platform, `NOT_COMPARABLE` across different platforms).
    """
    replayed = replay_pvp_match(
        p1_project,
        p2_project,
        prior.match_result,
        config=config,
        cache=cache,
    )
    if prior.trajectory is None or replayed.trajectory is None:
        return replayed, None
    cmp = compare_trajectories(prior.trajectory, replayed.trajectory)
    return replayed, cmp


def parse_duel_client_message(raw: str | bytes) -> DuelClientMessage:
    """Validate and parse one JSON wire message sent by a duel client."""
    return _CLIENT_ADAPTER.validate_json(raw)


def parse_duel_server_message(raw: str | bytes) -> DuelServerMessage:
    """Validate and parse one JSON wire message sent by a duel server."""
    return _SERVER_ADAPTER.validate_json(raw)


__all__ = [
    "DEFAULT_CLOCK_SYNC_INTERVAL_S",
    "DEFAULT_INTERP_DELAY_S",
    "DEFAULT_LAG_COMP_MAX_LEAD_S",
    "DEFAULT_MAX_BREAK_HISTORY",
    "DEFAULT_MAX_MESSAGE_BYTES",
    "DEFAULT_MAX_SPECTATORS",
    "DEFAULT_OUTBOUND_QUEUE_MAX",
    "DEFAULT_PING_WINDOW_SAMPLES",
    "DEFAULT_REALTIME_PACE_SCALE",
    "DEFAULT_SEND_TIMEOUT_S",
    "DEFAULT_SNAPSHOT_ACK_WINDOW",
    "REALTIME_DUEL_LAG_COMP_LABEL",
    "REALTIME_DUEL_PLAY_PHYSICS_LABEL",
    "REALTIME_DUEL_PROTOCOL_VERSION",
    "ClockSyncSample",
    "DuelBreakEventMessage",
    "DuelClientMessage",
    "DuelClockPingMessage",
    "DuelClockPongMessage",
    "DuelClockSyncMessage",
    "DuelControlAckMessage",
    "DuelControlMessage",
    "DuelErrorMessage",
    "DuelJoinMessage",
    "DuelPhase",
    "DuelReadyMessage",
    "DuelResyncBreaksMessage",
    "DuelSeat",
    "DuelSeparateMessage",
    "DuelServerMessage",
    "DuelSnapshotAckMessage",
    "DuelSnapshotMessage",
    "DuelStartedMessage",
    "DuelVerdictMessage",
    "DuelWelcomeMessage",
    "LagCompDecision",
    "LagCompTracker",
    "MatchClockSnapshot",
    "MatchClockSync",
    "PlayerLagStats",
    "RealtimeDuelConfig",
    "RealtimeDuelError",
    "RealtimeDuelErrorCode",
    "RealtimeDuelSession",
    "RealtimeDuelVerdict",
    "StreamedBreakEvent",
    "parse_duel_client_message",
    "parse_duel_server_message",
    "replay_realtime_duel",
]
