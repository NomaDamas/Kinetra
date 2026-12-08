"""Data models, labels, and honest V1 statistics for N-05 destructible PvP (`kinetra_engine.pvp`).

Implements the server-authoritative 2-player kinetic/ramming/structural-break PvP
architecture decided in `docs/decisions/networking.md` (N-D2, N-D4, N-D6, section 5.2)
and core values V1 / V4 (`docs/plan/values.md`):

- **Safety line**: Game-level kinetic/ramming/structural-break PvP ONLY. No explosives,
  no propellant chemistry, no warheads/fuzes, no real weapon guidance.
- **V1 honest reporting**:
  - A single real-time PvP match (`n = 1`) is explicitly labeled as play physics / single
    execution (`PLAY_PHYSICS_LABEL`, `SINGLE_MATCH_LABEL`), never as a statistical verdict
    or win-rate judgment.
  - Multi-run win-rate reporting (`PvpSeriesReport`) requires `n_runs >= MIN_PVP_SERIES_RUNS`
    (2) server-authoritative matches and computes 95% Wilson score confidence intervals
    over the determined matches, disclosing draws, failed/undetermined runs, and the exact
    8-component `PlatformTag` (H1–H5).
- **V4 replay integrity**: Every completed match records its server `PlatformTag`, exact
  applied `PvpRecordedControl` sequence (with server-applied tick & lag-compensation lead),
  attributed `PvpBreakEvent` log, and deterministic `TrajectoryEvidence` SHA-256 hash so
  replaying on the same platform tag reproduces the trajectory bit-for-bit (`MATCH`).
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
    PlatformTag,
    Project,
    TrajectoryEvidence,
    project_hash,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED, MAX_TICK

Z_95 = 1.959963984540054
"""Two-sided 95% standard normal quantile (Phi^-1(0.975)), matching `kinetra_engine.leaderboard.models.Z_95`."""

MIN_PVP_SERIES_RUNS = 2
"""Hard V1 lower bound for multi-run PvP win-rate reporting: n = 1 is never a statistical verdict."""

DEFAULT_SPAWN_CLEARANCE_M = 0.5
"""Default minimum horizontal clearance [m] between the two players' bounding boxes at spawn (badge: 기본값)."""

DEFAULT_LAG_COMP_MAX_LEAD_S = 0.15
"""Default maximum client-tick lag-compensation window [s] (`docs/decisions/networking.md` 5.2; badge: 기본값)."""

DEFAULT_INTERP_DELAY_S = 0.05
"""Default client entity interpolation buffer delay [s] (30 Hz snapshot 1.5x; `networking.md` 5.2; badge: 기본값)."""

DEFAULT_SNAPSHOT_ACK_WINDOW = 2
"""Default per-player unacked snapshot window `W` for latest-frame-first flow control (`networking.md` 5.2; badge: 기본값)."""

PLAY_PHYSICS_LABEL = "플레이 물리. 판정이 아닙니다"
"""Mandatory label on every real-time PvP match (`docs/decisions/networking.md` N-D4, N-D6)."""

GAME_PHYSICS_SAFETY_LABEL = "게임 물리입니다. 실제 무기의 성능이 아닙니다"
"""Mandatory safety disclaimer on game-level kinetic/ramming PvP (`docs/decisions/networking.md` 7절 H5)."""

SINGLE_MATCH_LABEL = "1회 대전 실행: 통계적 승률 판정이 아닙니다 (승률 산출에는 n >= 2 다회 서버 실행과 95% Wilson 신뢰구간이 필요합니다)"
"""V1 honesty label attached to every single-match `PvpMatchResult`."""

SERIES_WILSON_CI_LABEL = (
    "95% 신뢰구간은 Wilson 점수 구간이다. 다회 실행 표본 수에서 오는 불확실성만 담고 모델의 근사 오차나 조종자 변량은 담지 않는다"
)
"""V1 uncertainty disclosure attached to `PvpSeriesReport`."""

SERIES_PLATFORM_LABEL = (
    "이 승률은 함께 기록한 서버 플랫폼 태그에서 낸 값이다. 태그가 다른 실행의 승률과 같은 값이라고 보지 않는다"
)
"""H1/H5 platform-tag scope label attached to `PvpSeriesReport`."""

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=128)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class PvpError(ValueError):
    """Raised when a PvP arena configuration, design pair, control input, or replay is invalid."""


class PlayerSlot(StrEnum):
    """Fixed two-player slot identifiers in a server-authoritative PvP arena."""

    P1 = "p1"
    P2 = "p2"

    @property
    def opponent(self) -> PlayerSlot:
        return PlayerSlot.P2 if self is PlayerSlot.P1 else PlayerSlot.P1


class PvpTerminationReason(StrEnum):
    """Why a PvP match ended."""

    BREAK_THRESHOLD_REACHED = "break_threshold_reached"
    ALL_BREAKABLE_JOINTS_BROKEN = "all_breakable_joints_broken"
    DURATION_REACHED = "duration_reached"
    SIMULATION_FAILED = "simulation_failed"


class PvpWinner(StrEnum):
    """Match outcome classification."""

    P1 = "p1"
    P2 = "p2"
    DRAW = "draw"
    UNDETERMINED = "undetermined"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def wilson_ci(k: int, n: int, z: float = Z_95) -> tuple[float, float]:
    """95% Wilson score interval for `k` wins in `n` determined trials."""
    if n < 1 or not 0 <= k <= n:
        raise ValueError(f"need 0 <= k <= n and n >= 1, got k={k}, n={n}")
    p = k / n
    denom = 1.0 + z * z / n
    centre = (p + z * z / (2.0 * n)) / denom
    half = z * math.sqrt(p * (1.0 - p) / n + z * z / (4.0 * n * n)) / denom
    return max(0.0, min(p, centre - half)), min(1.0, max(p, centre + half))


class SpawnTransform(_Strict):
    """2D horizontal arena spawn offset `(dx, dy)` [m] and yaw rotation [rad] about +Z applied to one player's design."""

    dx: _Finite
    dy: _Finite
    yaw_rad: _Finite = 0.0


class LagCompensationConfig(_Strict):
    """Server-authoritative lag-compensation and snapshot flow-control policy (`docs/decisions/networking.md` 5.2)."""

    max_lead_s: _NonNegative = DEFAULT_LAG_COMP_MAX_LEAD_S
    interp_delay_s: _NonNegative = DEFAULT_INTERP_DELAY_S
    snapshot_ack_window: Annotated[int, Field(strict=True, ge=1, le=64)] = DEFAULT_SNAPSHOT_ACK_WINDOW


class PvpMatchConfig(_Strict):
    """Configuration for one server-authoritative 2-player kinetic/structural-break PvP match."""

    match_id: _NonEmpty = "pvp-match"
    duration_s: _Positive = 3.0
    seed: _Seed = 0
    timestep_s: _Positive | None = None
    frame_every_ticks: Annotated[int, Field(strict=True, ge=1)] | None = None
    min_spawn_clearance_m: _Positive = DEFAULT_SPAWN_CLEARANCE_M
    spawn_distance_m: _Positive | None = None
    face_each_other: bool = True
    ground_friction: _Positive | None = None
    break_loss_threshold: Annotated[int, Field(strict=True, ge=1)] | None = None
    """If set, a player loses immediately once they suffer at least this many structural joint breaks.
    When `None`, a player loses once all of their breakable joints have broken (or by break count at duration end)."""
    lag_comp: LagCompensationConfig = Field(default_factory=LagCompensationConfig)


class PvpControlInput(_Strict):
    """One player-scoped control command queued for server-authoritative routing with optional client-tick timestamp."""

    player: PlayerSlot
    channel: _Id
    """Original (unprefixed) actuator channel ID from that player's `Project`."""
    value: _Finite
    seq: Annotated[int, Field(strict=True, ge=0)] | None = None
    client_tick: _Tick | None = None
    """Optional client-estimated target tick for lag-compensated scheduling within `lag_comp.max_lead_s`."""


class PvpRecordedControl(_Strict):
    """Server-authoritative applied control entry recorded for deterministic bit-for-bit replay (V4)."""

    tick: _Tick
    player: PlayerSlot
    channel: _Id
    """Original (unprefixed) actuator ID from the player's `Project`."""
    arena_channel: _Id
    """Namespaced actuator ID inside the combined MuJoCo arena scene."""
    value: _Finite
    seq: Annotated[int, Field(strict=True, ge=0)] | None = None
    client_tick: _Tick | None = None
    lead_ticks: Annotated[int, Field(strict=True)] = 0
    """Difference `tick - client_tick` (0 when no `client_tick` was supplied)."""


class PvpBreakEvent(_Strict):
    """One structural joint-break event attributed to its owning player and credited to the opponent."""

    tick: _Tick
    sim_time_s: _NonNegative
    victim: PlayerSlot
    attacker: PlayerSlot
    joint_id: _Id
    """Original (unprefixed) joint ID from `victim`'s `Project`."""
    arena_joint_id: _Id
    """Namespaced joint ID inside the combined arena scene."""
    child_body: _Id
    """Namespaced child body ID released into free-body motion."""
    load_n: _Positive
    threshold_n: _Positive
    recent_opponent_contact: bool = False
    """True if any body of `victim` was in contact with any body of `attacker` on or shortly before the break tick."""


class PvpContactSummary(_Strict):
    """First and total cross-player physical body-to-body contact ticks observed during the match."""

    first_contact_tick: _Tick | None = None
    contact_ticks: Annotated[int, Field(strict=True, ge=0)] = 0
    contact_pairs: tuple[tuple[str, str], ...] = ()


class PvpPlayerStats(_Strict):
    """Per-player structural integrity and break attribution summary for one match."""

    player: PlayerSlot
    project_hash: _Hash
    spawn: SpawnTransform
    initial_breakable_joints: Annotated[int, Field(strict=True, ge=0)]
    broken_joints: Annotated[int, Field(strict=True, ge=0)]
    intact_breakable_joints: Annotated[int, Field(strict=True, ge=0)]
    breaks_inflicted: Annotated[int, Field(strict=True, ge=0)]
    control_count: Annotated[int, Field(strict=True, ge=0)]

    @model_validator(mode="after")
    def _consistent_counts(self) -> PvpPlayerStats:
        if self.broken_joints + self.intact_breakable_joints != self.initial_breakable_joints:
            raise ValueError(
                "broken_joints + intact_breakable_joints must equal initial_breakable_joints "
                f"({self.broken_joints} + {self.intact_breakable_joints} != {self.initial_breakable_joints})"
            )
        return self


class PvpSnapshotEnvelope(_Strict):
    """One per-player snapshot packet produced under latest-frame-first `ack` window flow control (`networking.md` 5.2)."""

    player: PlayerSlot
    tick: _Tick
    sim_time_s: _NonNegative
    dropped_intermediate_frames: Annotated[int, Field(strict=True, ge=0)] = 0
    reliable_breaks: tuple[PvpBreakEvent, ...] = ()
    """Reliable structural break events coalesced across any skipped pose frames (never dropped)."""


class PvpMatchResult(_Strict):
    """Complete server-authoritative outcome of ONE PvP match (`n = 1`: play physics, never a statistical verdict)."""

    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    seed: _Seed
    timestep_s: _Positive
    last_tick: _Tick
    duration_simulated_s: _NonNegative
    termination: PvpTerminationReason
    winner: PvpWinner
    p1: PvpPlayerStats
    p2: PvpPlayerStats
    breaks: tuple[PvpBreakEvent, ...] = ()
    controls: tuple[PvpRecordedControl, ...] = ()
    contacts: PvpContactSummary
    spawn_clearance_m: _NonNegative
    """Actual minimum horizontal separation [m] between the two designs' AABBs at tick 0."""
    platform: PlatformTag
    trajectory: TrajectoryEvidence | None = None
    """SHA-256 trajectory hash over all simulated generalized coordinates, tagged with `platform` (None if failed)."""
    replay_hash: _Hash
    """Deterministic SHA-256 digest covering planet, both project hashes, spawn transforms, config, controls, breaks, and trajectory."""
    is_statistical_verdict: Literal[False] = False
    """V1 invariant: a single PvP match is NEVER a statistical verdict."""
    labels: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _validate_honesty(self) -> PvpMatchResult:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}")
        if self.termination is PvpTerminationReason.SIMULATION_FAILED and self.trajectory is not None:
            raise ValueError("failed simulation must not carry a trajectory hash")
        if self.termination is not PvpTerminationReason.SIMULATION_FAILED and self.trajectory is None:
            raise ValueError("completed match must carry a tagged trajectory hash")
        return self


class PvpWinRateEstimate(_Strict):
    """Win-rate point estimate and 95% Wilson score CI for one player across a multi-run PvP series (`n >= 2`)."""

    player: PlayerSlot
    wins: Annotated[int, Field(strict=True, ge=0)]
    determined_runs: Annotated[int, Field(strict=True, ge=0)]
    win_rate: _NonNegative | None = None
    ci_low: _NonNegative | None = None
    ci_high: _NonNegative | None = None


class PvpSeriesReport(_Strict):
    """Honest V1 multi-run PvP series report (`n_runs >= 2`) with 95% Wilson CIs and platform-tag disclosure."""

    series_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    p1_project_hash: _Hash
    p2_project_hash: _Hash
    n_runs: Annotated[int, Field(strict=True, ge=MIN_PVP_SERIES_RUNS)]
    p1_wins: Annotated[int, Field(strict=True, ge=0)]
    p2_wins: Annotated[int, Field(strict=True, ge=0)]
    draws: Annotated[int, Field(strict=True, ge=0)]
    undetermined_runs: Annotated[int, Field(strict=True, ge=0)]
    p1_rate: PvpWinRateEstimate
    p2_rate: PvpWinRateEstimate
    p1_mean_breaks_taken: _NonNegative
    p2_mean_breaks_taken: _NonNegative
    platform: PlatformTag
    match_replay_hashes: tuple[_Hash, ...]
    labels: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _counts_match(self) -> PvpSeriesReport:
        total = self.p1_wins + self.p2_wins + self.draws + self.undetermined_runs
        if total != self.n_runs:
            raise ValueError(f"outcome counts sum to {total}, expected n_runs={self.n_runs}")
        if len(self.match_replay_hashes) != self.n_runs:
            raise ValueError("match_replay_hashes length must equal n_runs")
        return self


def compute_replay_hash(
    *,
    planet: str,
    p1_project: Project,
    p2_project: Project,
    p1_spawn: SpawnTransform,
    p2_spawn: SpawnTransform,
    config: PvpMatchConfig,
    controls: tuple[PvpRecordedControl, ...],
    breaks: tuple[PvpBreakEvent, ...],
    trajectory: TrajectoryEvidence | None,
    termination: PvpTerminationReason,
    winner: PvpWinner,
) -> str:
    """Compute the canonical SHA-256 replay digest for a PvP match."""
    payload = {
        "planet": planet,
        "p1_project_hash": project_hash(p1_project),
        "p2_project_hash": project_hash(p2_project),
        "p1_spawn": p1_spawn.model_dump(mode="json"),
        "p2_spawn": p2_spawn.model_dump(mode="json"),
        "config": {
            "duration_s": config.duration_s,
            "seed": config.seed,
            "timestep_s": config.timestep_s,
            "min_spawn_clearance_m": config.min_spawn_clearance_m,
            "spawn_distance_m": config.spawn_distance_m,
            "face_each_other": config.face_each_other,
            "ground_friction": config.ground_friction,
            "break_loss_threshold": config.break_loss_threshold,
        },
        "controls": [c.model_dump(mode="json") for c in controls],
        "breaks": [b.model_dump(mode="json") for b in breaks],
        "termination": termination.value,
        "winner": winner.value,
        "trajectory": None if trajectory is None else trajectory.model_dump(mode="json"),
    }
    return _sha256(payload)


def aggregate_pvp_series(
    series_id: str,
    matches: tuple[PvpMatchResult, ...] | list[PvpMatchResult],
) -> PvpSeriesReport:
    """Aggregate `n >= 2` server-authoritative PvP matches into an honest V1 win-rate report with 95% Wilson CIs.

    Refuses `n < MIN_PVP_SERIES_RUNS` (a single match is never a statistical verdict), mixed planets,
    mixed project pairs, or mixed `PlatformTag`s (H1/H2/H5).
    """
    runs = tuple(matches)
    if len(runs) < MIN_PVP_SERIES_RUNS:
        raise PvpError(
            f"V1 정직한 판정 위반: 승률 보고서에는 최소 {MIN_PVP_SERIES_RUNS}회 이상의 서버 실행이 필요합니다 "
            f"(현재 {len(runs)}회). 1회 실행은 통계적 승률 판정이 아닙니다."
        )
    first = runs[0]
    for idx, m in enumerate(runs[1:], start=1):
        if m.planet != first.planet:
            raise PvpError(f"match[{idx}] planet {m.planet!r} differs from match[0] planet {first.planet!r}")
        if m.p1.project_hash != first.p1.project_hash or m.p2.project_hash != first.p2.project_hash:
            raise PvpError(f"match[{idx}] design hashes differ from match[0]: cannot pool different designs")
        if m.platform != first.platform:
            raise PvpError(
                f"H2/H5 위반: match[{idx}]의 PlatformTag가 match[0]과 다릅니다. 서로 다른 플랫폼 실행을 한 승률로 합산할 수 없습니다"
            )

    p1_wins = sum(1 for m in runs if m.winner is PvpWinner.P1)
    p2_wins = sum(1 for m in runs if m.winner is PvpWinner.P2)
    draws = sum(1 for m in runs if m.winner is PvpWinner.DRAW)
    undetermined = sum(1 for m in runs if m.winner is PvpWinner.UNDETERMINED)
    determined = len(runs) - undetermined

    def _rate(player: PlayerSlot, wins: int) -> PvpWinRateEstimate:
        if determined == 0:
            return PvpWinRateEstimate(player=player, wins=wins, determined_runs=0)
        lo, hi = wilson_ci(wins, determined)
        return PvpWinRateEstimate(
            player=player,
            wins=wins,
            determined_runs=determined,
            win_rate=wins / determined,
            ci_low=lo,
            ci_high=hi,
        )

    labels: list[str] = [
        GAME_PHYSICS_SAFETY_LABEL,
        SERIES_WILSON_CI_LABEL,
        SERIES_PLATFORM_LABEL,
    ]
    if draws > 0:
        labels.append(f"무승부 {draws}회는 결정된 실행 분모({determined}회)에 포함해 양측 승률에 반영했다")
    if undetermined > 0:
        labels.append(f"판단 불가(시뮬 실패) {undetermined}회는 승률과 95% 신뢰구간의 분모에서 뺐다")

    return PvpSeriesReport(
        series_id=series_id,
        planet=first.planet,
        p1_project_hash=first.p1.project_hash,
        p2_project_hash=first.p2.project_hash,
        n_runs=len(runs),
        p1_wins=p1_wins,
        p2_wins=p2_wins,
        draws=draws,
        undetermined_runs=undetermined,
        p1_rate=_rate(PlayerSlot.P1, p1_wins),
        p2_rate=_rate(PlayerSlot.P2, p2_wins),
        p1_mean_breaks_taken=sum(m.p1.broken_joints for m in runs) / len(runs),
        p2_mean_breaks_taken=sum(m.p2.broken_joints for m in runs) / len(runs),
        platform=first.platform,
        match_replay_hashes=tuple(m.replay_hash for m in runs),
        labels=tuple(labels),
    )
