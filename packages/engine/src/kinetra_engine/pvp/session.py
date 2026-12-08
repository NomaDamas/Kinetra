"""Server-authoritative 2-player destructible PvP match runner (`PvpArenaSession`, N-05 / #266).

Implements the server-authoritative state streaming + lag-compensation design from
`docs/decisions/networking.md` (N-D2, N-D4, N-D6, section 5.2):

1. **Combined single MuJoCo world**: Both validated designs are compiled into one `ArenaScene`
   with safe spawn separation (`min_spawn_clearance_m`) so they physically ram, collide, and
   transfer impulse across each other's breakable joints.
2. **Per-player live control routing & isolation**:
   - `submit_control(player, channel, value, seq=..., client_tick=...)` accepts only channels
     owned by `player` (original unprefixed actuator IDs) and routes them to that player's
     namespaced actuator in the combined scene. Attempting to command an opponent's channel
     or an unknown channel raises `PvpError`.
   - Lag-compensation scheduling: if `client_tick` is provided within `[current_tick + 1, current_tick + max_lead_ticks]`,
     the control is scheduled at `client_tick`; if `client_tick <= current_tick`, it applies on the next
     physics tick (`current_tick + 1`); if `client_tick` is further ahead than `max_lead_s`, it is
     clamped to `current_tick + max_lead_ticks` (preventing unbounded look-ahead spoofing).
   - Every applied control is recorded as `PvpRecordedControl` for bit-for-bit deterministic replay.
3. **Structural break attribution (`BreakWatch` + `release` + `carry_state`)**:
   - Reuses the exact fixed 16-substep break-refinement path (`BREAK_SUBSTEPS_PER_TICK`,
     `BreakWatch`, `release`, `carry_state`, `TimestepSensitivity`) from `kinetra_engine.compiler.breaks`.
   - Every broken joint is attributed to `victim = joint_owner[joint_id]`, `attacker = victim.opponent`,
     recording the original unprefixed `joint_id`, peak window load [N], threshold [N], and whether
     cross-player body contact occurred on or shortly before the break tick.
4. **Per-player latest-frame-first `ack` flow control (`networking.md` 5.2)**:
   - Each player maintains an independent unacked frame counter (`window = lag_comp.snapshot_ack_window`).
   - When a slow player's window is full, intermediate pose snapshots are coalesced/skipped while
     **reliable `PvpBreakEvent`s are buffered and delivered without loss** on the next snapshot.
   - A slow player never stalls the server simulation or the opponent's snapshot stream.
5. **Match termination, deterministic replay hash, and honest V1 reporting**:
   - Terminates early when a player reaches `break_loss_threshold` (or loses all of their breakable
     joints when both/either side has breakable joints and `break_loss_threshold` is None and
     `terminate_on_all_broken=True`), or at `duration_s`, or on simulation instability (`SIMULATION_FAILED`).
   - Every completed match produces a `TrajectoryEvidence` (SHA-256 over all generalized positions
     tagged with the server's actual 8-component `PlatformTag`) and a `replay_hash`.
   - `replay(...)` re-runs the exact recorded controls and reproduces the trajectory hash bit-for-bit
     on the same platform (`compare_trajectories(...) is TrajectoryComparison.MATCH`).
   - Single-match results carry `is_statistical_verdict=False`, `PLAY_PHYSICS_LABEL`,
     `GAME_PHYSICS_SAFETY_LABEL`, and `SINGLE_MATCH_LABEL`. Multi-run win-rate reporting uses
     `run_pvp_series(...)` -> `PvpSeriesReport` (`n_runs >= 2`, 95% Wilson CI).

Safety line: Game-level kinetic/ramming/structural-break PvP ONLY. No explosives, no propellant
chemistry, no warheads/fuzes, no real weapon guidance.
"""

from __future__ import annotations

import hashlib
import math
import threading
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass

import mujoco
import numpy as np

from kinetra_core import (
    ActuatorKind,
    Frame,
    Project,
    TrajectoryEvidence,
    project_hash,
)
from kinetra_core.break_window import BREAK_LOAD_WINDOW, MAX_TIMESTEP_S
from kinetra_engine.compiler import (
    BREAK_LABEL,
    BREAK_SUBSTEPS_PER_TICK,
    SEPARATION_LABEL,
    BreakWatch,
    DragRuntime,
    DriveRuntime,
    SeparationSchedule,
    ThrustRun,
    TimestepSensitivity,
    breakable_joints,
    carry_state,
    model_labels,
    push_apart,
    release,
    to_mjcf,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.run.contacts import ContactWatch
from kinetra_engine.run.platform_tag import platform_tag
from kinetra_engine.run.preview import commands_at, default_frame_every_ticks, end_tick, environment_labels

from .arena import ArenaScene, build_pvp_arena
from .models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    PLAY_PHYSICS_LABEL,
    SINGLE_MATCH_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpContactSummary,
    PvpControlInput,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpPlayerStats,
    PvpRecordedControl,
    PvpSeriesReport,
    PvpSnapshotEnvelope,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
    aggregate_pvp_series,
    compute_replay_hash,
)

_UNSTABLE = (mujoco.mjtWarning.mjWARN_BADQPOS, mujoco.mjtWarning.mjWARN_BADQVEL, mujoco.mjtWarning.mjWARN_BADQACC)
_CONTACT_ATTRIBUTION_LOOKBACK_TICKS = 25
"""Recent contact lookback window [public ticks] (50 ms at 500 Hz; badge: 기본값) for marking `recent_opponent_contact`."""


@dataclass
class _PlayerStreamState:
    """Independent per-player snapshot flow-control state (`networking.md` 5.2, ack window W)."""

    last_sent_tick: int = -1
    last_acked_tick: int = -1
    in_flight_ticks: list[int] | None = None
    dropped_since_last_send: int = 0
    pending_reliable_breaks: list[PvpBreakEvent] | None = None

    def __post_init__(self) -> None:
        if self.in_flight_ticks is None:
            self.in_flight_ticks = []
        if self.pending_reliable_breaks is None:
            self.pending_reliable_breaks = []


@dataclass(frozen=True)
class PvpTickUpdate:
    """One yielded update from iterating `PvpArenaSession` (frame poses + per-player flow-controlled envelopes)."""

    frame: Frame
    breaks: tuple[PvpBreakEvent, ...]
    envelopes: dict[PlayerSlot, PvpSnapshotEnvelope]


class PvpArenaSession:
    """Server-authoritative 2-player kinetic/ramming/structural-break PvP match runner (N-05)."""

    def __init__(
        self,
        p1_project: Project,
        p2_project: Project,
        *,
        config: PvpMatchConfig | None = None,
        p1_spawn: SpawnTransform | None = None,
        p2_spawn: SpawnTransform | None = None,
        controls: Sequence[PvpRecordedControl] = (),
        cache: PartCache | None = None,
    ) -> None:
        self.config = config or PvpMatchConfig()
        self.p1_project = p1_project
        self.p2_project = p2_project

        public_dt = MAX_TIMESTEP_S if self.config.timestep_s is None else float(self.config.timestep_s)
        if not 0.0 < public_dt <= MAX_TIMESTEP_S:
            raise PvpError(f"timestep_s {public_dt} s must be in (0, {MAX_TIMESTEP_S}]")
        self.timestep_s = public_dt
        self.end_tick = end_tick(self.config.duration_s, public_dt)
        self.frame_every_ticks = (
            self.config.frame_every_ticks
            if self.config.frame_every_ticks is not None
            else default_frame_every_ticks(public_dt)
        )

        self.arena: ArenaScene = build_pvp_arena(
            p1_project,
            p2_project,
            min_spawn_clearance_m=self.config.min_spawn_clearance_m,
            spawn_distance_m=self.config.spawn_distance_m,
            face_each_other=self.config.face_each_other,
            p1_spawn=p1_spawn,
            p2_spawn=p2_spawn,
            cache=cache,
        )

        has_breaks = bool(breakable_joints(self.arena.tree))
        self._substeps = BREAK_SUBSTEPS_PER_TICK if has_breaks else 1
        self._internal_dt = public_dt / self._substeps
        self._ground_friction = self.config.ground_friction

        mjcf = to_mjcf(
            self.arena.tree,
            name=self.config.match_id,
            drives=self.arena.drives,
            ground_friction=self._ground_friction,
            timestep_s=self._internal_dt,
        )
        self._model = mujoco.MjModel.from_xml_string(mjcf)
        self._body_ids = [b.id for b in self.arena.tree.bodies]
        self._follow(self._model)
        self.platform = platform_tag(self._model, substeps_per_tick=self._substeps)

        # Initial breakable joint inventory per player
        self._initial_breakables: dict[PlayerSlot, set[str]] = {PlayerSlot.P1: set(), PlayerSlot.P2: set()}
        for bj in breakable_joints(self.arena.tree):
            owner = self.arena.joint_owner[bj.joint]
            self._initial_breakables[owner].add(bj.joint)

        # Control routing & lag-compensation scheduling state
        self._lock = threading.Lock()
        self._current_tick = 0
        self._max_lead_ticks = max(0, int(round(self.config.lag_comp.max_lead_s / public_dt)))
        self._scheduled_live: dict[int, list[tuple[PlayerSlot, str, str, float, int | None, int | None]]] = {}
        self._replay_by_tick: dict[int, list[PvpRecordedControl]] = {}
        self._recorded_controls: list[PvpRecordedControl] = []
        self._pending_separations: list[tuple[PlayerSlot, str]] = []
        self._separated: set[str] = set()

        for rec in controls:
            arena_ch = self._resolve_player_channel(rec.player, rec.channel)
            if rec.arena_channel != arena_ch:
                raise PvpError(
                    f"recorded control arena_channel {rec.arena_channel!r} does not match "
                    f"expected {arena_ch!r} for {rec.player.value}:{rec.channel!r}"
                )
            clamped = self._clamp_channel(arena_ch, rec.value)
            normalized = PvpRecordedControl(
                tick=rec.tick,
                player=rec.player,
                channel=rec.channel,
                arena_channel=arena_ch,
                value=clamped,
                seq=rec.seq,
                client_tick=rec.client_tick,
                lead_ticks=rec.lead_ticks,
            )
            self._replay_by_tick.setdefault(rec.tick, []).append(normalized)

        # Per-player snapshot flow control (ack window W)
        self._stream_state: dict[PlayerSlot, _PlayerStreamState] = {
            PlayerSlot.P1: _PlayerStreamState(),
            PlayerSlot.P2: _PlayerStreamState(),
        }

        self._iterated = False
        self._result: PvpMatchResult | None = None

    # --- Public metadata & live control / ack APIs ------------------------------------------------------------

    @property
    def result(self) -> PvpMatchResult | None:
        """Final `PvpMatchResult` once iteration/run completes, else `None`."""
        return self._result

    @property
    def recorded_controls(self) -> tuple[PvpRecordedControl, ...]:
        """Exact server-authoritative applied controls recorded during this match."""
        return tuple(self._recorded_controls)

    def channels_for(self, player: PlayerSlot) -> tuple[str, ...]:
        """Original (unprefixed) actuator channel IDs owned by `player`, in sorted order."""
        return tuple(sorted(self.arena.player_channels[player]))

    def separators_for(self, player: PlayerSlot) -> tuple[str, ...]:
        """Original (unprefixed) separator instance IDs owned by `player`, in sorted order."""
        return tuple(sorted(self.arena.player_separators[player]))

    def submit_control(
        self,
        player: PlayerSlot,
        channel: str,
        value: float,
        *,
        seq: int | None = None,
        client_tick: int | None = None,
    ) -> float:
        """Queue a live control input for `player`'s own actuator `channel` (thread-safe).

        Refuses unknown channels or channels belonging to the opponent (`PvpError`).
        Applies lag-compensation target-tick scheduling clamped to `[current_tick + 1, current_tick + max_lead_ticks]`.
        Returns the clamped actuator value.
        """
        arena_ch = self._resolve_player_channel(player, channel)
        clamped = self._clamp_channel(arena_ch, value)
        with self._lock:
            min_tick = self._current_tick + 1
            if client_tick is None:
                target_tick = min_tick
            else:
                if client_tick < 0:
                    raise PvpError(f"client_tick must be >= 0, got {client_tick}")
                max_tick = self._current_tick + max(1, self._max_lead_ticks)
                target_tick = max(min_tick, min(client_tick, max_tick))
            self._scheduled_live.setdefault(target_tick, []).append(
                (player, channel, arena_ch, clamped, seq, client_tick)
            )
        return clamped

    def submit_control_input(self, ctrl: PvpControlInput) -> float:
        """Convenience wrapper accepting a `PvpControlInput` model."""
        return self.submit_control(
            ctrl.player,
            ctrl.channel,
            ctrl.value,
            seq=ctrl.seq,
            client_tick=ctrl.client_tick,
        )

    def request_separation(self, player: PlayerSlot, separator: str) -> None:
        """Queue an intended manual separation for one of `player`'s own separators (thread-safe)."""
        seps = self.arena.player_separators[player]
        if separator not in seps:
            raise PvpError(
                f"{player.value} does not own separator {separator!r}; available separators: {sorted(seps)}"
            )
        arena_sep = seps[separator]
        with self._lock:
            if arena_sep in self._separated or any(s == arena_sep for _, s in self._pending_separations):
                raise PvpError(f"separator {separator!r} of {player.value} is already separated or queued")
            self._pending_separations.append((player, arena_sep))

    def acknowledge_snapshot(self, player: PlayerSlot, tick: int) -> None:
        """Cumulative client `ack` for `player` up to `tick` (`networking.md` 5.2 flow control)."""
        if tick < 0:
            raise PvpError(f"ack tick must be >= 0, got {tick}")
        with self._lock:
            st = self._stream_state[player]
            if tick > st.last_acked_tick:
                st.last_acked_tick = tick
                assert st.in_flight_ticks is not None
                st.in_flight_ticks = [t for t in st.in_flight_ticks if t > tick]

    def run(
        self,
        *,
        on_tick: Callable[[PvpTickUpdate], None] | None = None,
        auto_ack: bool = True,
    ) -> PvpMatchResult:
        """Step the full PvP match to completion and return `PvpMatchResult`."""
        for update in self:
            if on_tick is not None:
                on_tick(update)
            if auto_ack:
                for slot, env in update.envelopes.items():
                    self.acknowledge_snapshot(slot, env.tick)
        assert self._result is not None
        return self._result

    # --- Internal helpers -------------------------------------------------------------------------------------

    def _resolve_player_channel(self, player: PlayerSlot, channel: str) -> str:
        owned = self.arena.player_channels[player]
        if channel not in owned:
            other = self.arena.player_channels[player.opponent]
            if channel in other:
                raise PvpError(
                    f"player {player.value} cannot command opponent channel {channel!r}; "
                    f"{player.value} channels are {sorted(owned)}"
                )
            raise PvpError(
                f"unknown control channel {channel!r} for {player.value}; available channels are {sorted(owned)}"
            )
        return owned[channel]

    def _clamp_channel(self, arena_channel: str, value: float) -> float:
        if not math.isfinite(value):
            raise PvpError(f"control channel {arena_channel!r}: value must be finite, got {value}")
        kind = self.arena.actuator_kinds[arena_channel]
        lo = 0.0 if kind is ActuatorKind.THRUSTER else -1.0
        return max(lo, min(1.0, float(value)))

    def _follow(self, model: mujoco.MjModel) -> None:
        self._model = model
        self._rows = np.array([mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b) for b in self._body_ids])

    def _frame(self, data: mujoco.MjData, tick: int, events: list[dict]) -> Frame:
        mujoco.mj_kinematics(self._model, data)
        poses = [
            {
                "body": body,
                "position": {"x": float(p[0]), "y": float(p[1]), "z": float(p[2])},
                "orientation": {"x": float(q[1]), "y": float(q[2]), "z": float(q[3]), "w": float(q[0])},
            }
            for body, p, q in zip(self._body_ids, data.xpos[self._rows], data.xquat[self._rows])
        ]
        return Frame.model_validate(
            {
                "type": "frame",
                "run_id": self.config.match_id,
                "tick": tick,
                "sim_time_s": tick * self.timestep_s,
                "poses": poses,
                "events": events,
            }
        )

    def _drain_controls(self, tick: int, active: dict[str, float], events: list[dict]) -> None:
        replay = self._replay_by_tick.pop(tick, ())
        with self._lock:
            self._current_tick = tick
            live = self._scheduled_live.pop(tick, [])

        for entry in replay:
            active[entry.arena_channel] = entry.value
            self._recorded_controls.append(entry)
            ev: dict[str, object] = {
                "kind": "control",
                "tick": tick,
                "channel": entry.arena_channel,
                "value": entry.value,
            }
            if entry.seq is not None:
                ev["seq"] = entry.seq
            events.append(ev)

        for player, orig_ch, arena_ch, value, seq, client_tick in live:
            active[arena_ch] = value
            lead = 0 if client_tick is None else (tick - client_tick)
            rec = PvpRecordedControl(
                tick=tick,
                player=player,
                channel=orig_ch,
                arena_channel=arena_ch,
                value=value,
                seq=seq,
                client_tick=client_tick,
                lead_ticks=lead,
            )
            self._recorded_controls.append(rec)
            ev = {
                "kind": "control",
                "tick": tick,
                "channel": arena_ch,
                "value": value,
            }
            if seq is not None:
                ev["seq"] = seq
            events.append(ev)

    def _build_envelopes(
        self,
        tick: int,
        new_breaks: Sequence[PvpBreakEvent],
        *,
        final: bool,
    ) -> dict[PlayerSlot, PvpSnapshotEnvelope]:
        """Produce per-player snapshots obeying latest-frame-first `ack` window flow control.

        - Reliable break events are NEVER dropped: if a player's window is full, breaks accumulate
          in `pending_reliable_breaks` and flush on the next delivered (or final) snapshot.
        - `final=True` always flushes to both players so match termination and final breaks arrive.
        """
        window = self.config.lag_comp.snapshot_ack_window
        out: dict[PlayerSlot, PvpSnapshotEnvelope] = {}
        with self._lock:
            for slot in (PlayerSlot.P1, PlayerSlot.P2):
                st = self._stream_state[slot]
                assert st.in_flight_ticks is not None and st.pending_reliable_breaks is not None
                if new_breaks:
                    st.pending_reliable_breaks.extend(new_breaks)
                if not final and len(st.in_flight_ticks) >= window:
                    st.dropped_since_last_send += 1
                    continue
                env = PvpSnapshotEnvelope(
                    player=slot,
                    tick=tick,
                    sim_time_s=tick * self.timestep_s,
                    dropped_intermediate_frames=st.dropped_since_last_send,
                    reliable_breaks=tuple(st.pending_reliable_breaks),
                )
                st.dropped_since_last_send = 0
                st.pending_reliable_breaks.clear()
                st.last_sent_tick = tick
                st.in_flight_ticks.append(tick)
                out[slot] = env
        return out

    def _check_termination(
        self,
        broken_by_victim: dict[PlayerSlot, int],
    ) -> PvpTerminationReason | None:
        thresh = self.config.break_loss_threshold
        if thresh is not None:
            if broken_by_victim[PlayerSlot.P1] >= thresh or broken_by_victim[PlayerSlot.P2] >= thresh:
                return PvpTerminationReason.BREAK_THRESHOLD_REACHED
            return None

        # When no explicit threshold is given, terminate if a player who started with breakable joints loses all of them.
        for slot in (PlayerSlot.P1, PlayerSlot.P2):
            initial = len(self._initial_breakables[slot])
            if initial > 0 and broken_by_victim[slot] >= initial:
                return PvpTerminationReason.ALL_BREAKABLE_JOINTS_BROKEN
        return None

    def _decide_winner(
        self,
        termination: PvpTerminationReason,
        broken_by_victim: dict[PlayerSlot, int],
    ) -> PvpWinner:
        if termination is PvpTerminationReason.SIMULATION_FAILED:
            return PvpWinner.UNDETERMINED

        p1_broken = broken_by_victim[PlayerSlot.P1]
        p2_broken = broken_by_victim[PlayerSlot.P2]
        p1_init = len(self._initial_breakables[PlayerSlot.P1])
        p2_init = len(self._initial_breakables[PlayerSlot.P2])

        if termination is PvpTerminationReason.BREAK_THRESHOLD_REACHED:
            assert self.config.break_loss_threshold is not None
            t = self.config.break_loss_threshold
            p1_ko = p1_broken >= t
            p2_ko = p2_broken >= t
            if p1_ko and not p2_ko:
                return PvpWinner.P2
            if p2_ko and not p1_ko:
                return PvpWinner.P1

        if termination is PvpTerminationReason.ALL_BREAKABLE_JOINTS_BROKEN:
            p1_ko = p1_init > 0 and p1_broken >= p1_init
            p2_ko = p2_init > 0 and p2_broken >= p2_init
            if p1_ko and not p2_ko:
                return PvpWinner.P2
            if p2_ko and not p1_ko:
                return PvpWinner.P1

        # Tie-break / duration-end decision: player who suffered FEWER breaks (equivalently inflicted more) wins.
        if p2_broken > p1_broken:
            return PvpWinner.P1
        if p1_broken > p2_broken:
            return PvpWinner.P2
        return PvpWinner.DRAW

    def _record_cross_player_contacts(
        self,
        model: mujoco.MjModel,
        data: mujoco.MjData,
        tick: int,
        cross_contact_pairs: set[tuple[str, str]],
        last_contact_tick: list[int | None],
        first_contact_tick: list[int | None],
        contact_tick_count: list[int],
    ) -> None:
        """Inspect MuJoCo's current contact list for physical body-to-body contacts between P1 and P2."""
        mujoco.mj_kinematics(model, data)
        mujoco.mj_collision(model, data)
        n = data.ncon
        if not n:
            return
        found_this_tick = False
        con = data.contact
        touching = np.flatnonzero(con.dist[:n] <= 0.0)
        for g1, g2 in zip(con.geom1[touching], con.geom2[touching]):
            b1 = int(model.geom_bodyid[int(g1)])
            b2 = int(model.geom_bodyid[int(g2)])
            if b1 == 0 or b2 == 0:
                continue
            name1 = model.body(b1).name
            name2 = model.body(b2).name
            o1 = self.arena.body_owner.get(name1)
            o2 = self.arena.body_owner.get(name2)
            if o1 is not None and o2 is not None and o1 is not o2:
                found_this_tick = True
                pair = (name1, name2) if o1 is PlayerSlot.P1 else (name2, name1)
                cross_contact_pairs.add(pair)
        if found_this_tick:
            if first_contact_tick[0] is None:
                first_contact_tick[0] = tick
            last_contact_tick[0] = tick
            contact_tick_count[0] += 1

    def _finalize(
        self,
        *,
        last_tick: int,
        termination: PvpTerminationReason,
        all_breaks: list[PvpBreakEvent],
        broken_by_victim: dict[PlayerSlot, int],
        first_contact_tick: int | None,
        contact_ticks: int,
        cross_contact_pairs: set[tuple[str, str]],
        trajectory_hash_hex: str | None,
        sensitivity: TimestepSensitivity | None,
        model: mujoco.MjModel,
    ) -> PvpMatchResult:
        winner = self._decide_winner(termination, broken_by_victim)
        trajectory = (
            None
            if trajectory_hash_hex is None
            else TrajectoryEvidence(hash="sha256:" + trajectory_hash_hex, platform=self.platform)
        )
        breaks_tuple = tuple(all_breaks)
        controls_tuple = tuple(self._recorded_controls)
        p1_ctrl_count = sum(1 for c in controls_tuple if c.player is PlayerSlot.P1)
        p2_ctrl_count = sum(1 for c in controls_tuple if c.player is PlayerSlot.P2)

        p1_init = len(self._initial_breakables[PlayerSlot.P1])
        p2_init = len(self._initial_breakables[PlayerSlot.P2])
        p1_broken = broken_by_victim[PlayerSlot.P1]
        p2_broken = broken_by_victim[PlayerSlot.P2]

        p1_stats = PvpPlayerStats(
            player=PlayerSlot.P1,
            project_hash=project_hash(self.p1_project),
            spawn=self.arena.p1_spawn,
            initial_breakable_joints=p1_init,
            broken_joints=p1_broken,
            intact_breakable_joints=p1_init - p1_broken,
            breaks_inflicted=p2_broken,
            control_count=p1_ctrl_count,
        )
        p2_stats = PvpPlayerStats(
            player=PlayerSlot.P2,
            project_hash=project_hash(self.p2_project),
            spawn=self.arena.p2_spawn,
            initial_breakable_joints=p2_init,
            broken_joints=p2_broken,
            intact_breakable_joints=p2_init - p2_broken,
            breaks_inflicted=p1_broken,
            control_count=p2_ctrl_count,
        )

        replay_digest = compute_replay_hash(
            planet=self.arena.planet,
            p1_project=self.p1_project,
            p2_project=self.p2_project,
            p1_spawn=self.arena.p1_spawn,
            p2_spawn=self.arena.p2_spawn,
            config=self.config,
            controls=controls_tuple,
            breaks=breaks_tuple,
            trajectory=trajectory,
            termination=termination,
            winner=winner,
        )

        labels: list[str] = [
            PLAY_PHYSICS_LABEL,
            GAME_PHYSICS_SAFETY_LABEL,
            SINGLE_MATCH_LABEL,
        ]
        labels.extend(label.text for label in model_labels(self.arena.tree))
        labels.extend(environment_labels(self.p1_project, model))
        if p1_init + p2_init > 0:
            labels.append(BREAK_LABEL)
        if self.arena.separators:
            labels.append(SEPARATION_LABEL)
        if sensitivity is not None:
            sens_label = sensitivity.label()
            if sens_label is not None:
                labels.append(sens_label)

        result = PvpMatchResult(
            match_id=self.config.match_id,
            planet=self.arena.planet,  # type: ignore[arg-type]
            seed=self.config.seed,
            timestep_s=self.timestep_s,
            last_tick=last_tick,
            duration_simulated_s=last_tick * self.timestep_s,
            termination=termination,
            winner=winner,
            p1=p1_stats,
            p2=p2_stats,
            breaks=breaks_tuple,
            controls=controls_tuple,
            contacts=PvpContactSummary(
                first_contact_tick=first_contact_tick,
                contact_ticks=contact_ticks,
                contact_pairs=tuple(sorted(cross_contact_pairs)),
            ),
            spawn_clearance_m=self.arena.spawn_clearance_m,
            platform=self.platform,
            trajectory=trajectory,
            replay_hash=replay_digest,
            is_statistical_verdict=False,
            labels=tuple(labels),
        )
        self._result = result
        return result

    # --- Main simulation iterator -----------------------------------------------------------------------------

    def __iter__(self) -> Iterator[PvpTickUpdate]:
        if self._iterated:
            raise RuntimeError("a PvpArenaSession is iterated once")
        self._iterated = True

        model = self._model
        data = mujoco.MjData(model)
        tree = self.arena.tree
        drive_spec = self.arena.drives
        drives = DriveRuntime(model, drive_spec)
        thrust = ThrustRun(self.arena.thrust, model, data)
        drag = DragRuntime(model, self.arena.drag)
        watch = BreakWatch(tree, model, BREAK_LOAD_WINDOW.value.value)
        sensitivity = TimestepSensitivity(model, public_timestep_s=self.timestep_s) if watch.joints else None
        schedule = SeparationSchedule(tree.design)
        contacts = ContactWatch(model)
        design, dt, every = tree.design, self.timestep_s, self.frame_every_ticks

        all_breaks: list[PvpBreakEvent] = []
        broken_by_victim: dict[PlayerSlot, int] = {PlayerSlot.P1: 0, PlayerSlot.P2: 0}
        cross_contact_pairs: set[tuple[str, str]] = set()
        first_contact_tick: list[int | None] = [None]
        last_contact_tick: list[int | None] = [None]
        contact_tick_count: list[int] = [0]

        def released(joints: list[str]) -> None:
            nonlocal tree, drive_spec, model, data, drag
            tree, drive_spec = release(tree, joints), drive_spec.without_joints(joints)
            new_model = mujoco.MjModel.from_xml_string(
                to_mjcf(
                    tree,
                    name=self.config.match_id,
                    drives=drive_spec,
                    ground_friction=self._ground_friction,
                    timestep_s=self._internal_dt,
                )
            )
            data = carry_state(model, data, new_model)
            model = new_model
            drives.rebind(model, drive_spec)
            thrust.rebind(model, data)
            drag = DragRuntime(model, self.arena.drag)
            watch.bind(tree, model)
            contacts.bind(model)
            self._follow(model)

        active_controls: dict[str, float] = {}
        frame_events: list[dict] = []
        frame_breaks: list[PvpBreakEvent] = []

        self._drain_controls(0, active_controls, frame_events)
        trajectory = hashlib.sha256(data.qpos.tobytes())
        last_good = data.qpos.copy()
        frame_events.extend(contacts.events(model, data, 0))
        self._record_cross_player_contacts(
            model, data, 0, cross_contact_pairs, last_contact_tick, first_contact_tick, contact_tick_count
        )
        frame0 = self._frame(data, 0, frame_events)
        frame_events = []
        envelopes0 = self._build_envelopes(0, (), final=self.end_tick == 0)
        yield PvpTickUpdate(frame=frame0, breaks=(), envelopes=envelopes0)
        sent = 0

        for tick in range(1, self.end_tick + 1):
            self._drain_controls(tick, active_controls, frame_events)

            with self._lock:
                manual_seps = list(self._pending_separations)
                self._pending_separations.clear()
            asked = [(e.separator, e.id) for e in schedule.due((tick - 1) * dt)] + [(s, None) for _, s in manual_seps]
            held = {b.joint.id for b in tree.bodies if b.joint is not None}
            going = []
            for sep_id, entry in asked:
                if sep_id in self._separated:
                    continue
                self._separated.add(sep_id)
                sep = self.arena.separators[sep_id]
                if sep.joint in held:
                    going.append((sep, entry))
            if going:
                released([sep.joint for sep, _ in going])
                for sep, entry in going:
                    push_apart(model, data, tree, sep)
                    frame_events.append(
                        {
                            "kind": "separation",
                            "tick": tick,
                            "reason": "intended_separation",
                            "separator": sep.separator,
                            "joint": sep.joint,
                            "entry": entry,
                            "impulse": {"value": sep.impulse, "unit": "N*s"},
                        }
                    )
                last_good = data.qpos.copy()

            np.copyto(last_good, data.qpos)
            checkpoint = None
            if self._substeps > 1:
                saved_data = mujoco.MjData(model)
                mujoco.mj_copyData(saved_data, model, data)
                mass_state = {
                    name: getattr(model, name).copy()
                    for name in ("body_mass", "body_ipos", "body_inertia", "body_iquat")
                }
                checkpoint = (
                    model,
                    tree,
                    drive_spec,
                    saved_data,
                    dict(drives.supplies),
                    dict(drives.energy),
                    dict(thrust.supplies),
                    dict(thrust._manual_on),
                    mass_state,
                    dict(sensitivity._found) if sensitivity is not None else {},
                    len(frame_events),
                    len(frame_breaks),
                    len(all_breaks),
                    dict(broken_by_victim),
                )

            motor_overrides = {
                ch: val for ch, val in active_controls.items() if self.arena.actuator_kinds[ch] is ActuatorKind.MOTOR
            }
            thruster_overrides = {
                ch: val for ch, val in active_controls.items() if self.arena.actuator_kinds[ch] is ActuatorKind.THRUSTER
            }

            tick_breaks: list[PvpBreakEvent] = []
            for substep in range(self._substeps):
                step_time = ((tick - 1) * self._substeps + substep) * self._internal_dt
                step_commands = commands_at(design, step_time)
                if motor_overrides:
                    step_commands = {**step_commands, **motor_overrides}
                drives.apply(data, step_commands, self._internal_dt)
                thrust.begin_step(step_time, overrides=thruster_overrides if thruster_overrides else None)
                mujoco.mj_step1(model, data)
                drag.apply(data)
                mujoco.mj_step2(model, data)
                over = watch.over(model, data)
                if sensitivity is not None and watch.joints:
                    sensitivity.observe(model, data)
                drag.restore(data)
                thrust.end_step()

                if any(data.warning[w].number for w in _UNSTABLE) or not np.isfinite(data.qpos).all():
                    good = tick - 1
                    if checkpoint is not None:
                        (
                            model,
                            tree,
                            drive_spec,
                            data,
                            drive_supplies,
                            drive_energy,
                            thrust_supplies,
                            thrust_manual_on,
                            mass_state,
                            sensitivity_found,
                            ev_count,
                            fb_count,
                            ab_count,
                            bbv_snap,
                        ) = checkpoint
                        drives = DriveRuntime(model, drive_spec, supplies=drive_supplies)
                        drives.energy = drive_energy
                        thrust = ThrustRun(self.arena.thrust, model, data)
                        thrust.supplies = thrust_supplies
                        thrust._manual_on = thrust_manual_on
                        thrust.rebind(model, data)
                        for name, values in mass_state.items():
                            getattr(model, name)[:] = values
                        watch.bind(tree, model)
                        contacts.bind(model)
                        self._follow(model)
                        if sensitivity is not None:
                            sensitivity._found = sensitivity_found
                        del frame_events[ev_count:]
                        del frame_breaks[fb_count:]
                        del all_breaks[ab_count:]
                        broken_by_victim = bbv_snap
                    elif good != sent:
                        data.qpos[:] = last_good

                    if good != sent:
                        frame = self._frame(data, good, frame_events)
                        envelopes = self._build_envelopes(good, tuple(frame_breaks), final=True)
                        yield PvpTickUpdate(frame=frame, breaks=tuple(frame_breaks), envelopes=envelopes)
                    self._finalize(
                        last_tick=good,
                        termination=PvpTerminationReason.SIMULATION_FAILED,
                        all_breaks=all_breaks,
                        broken_by_victim=broken_by_victim,
                        first_contact_tick=first_contact_tick[0],
                        contact_ticks=contact_tick_count[0],
                        cross_contact_pairs=cross_contact_pairs,
                        trajectory_hash_hex=None,
                        sensitivity=sensitivity,
                        model=model,
                    )
                    return

                if over:
                    # Check cross-player contact right before releasing so ramming impact at this substep is captured.
                    self._record_cross_player_contacts(
                        model, data, tick, cross_contact_pairs, last_contact_tick, first_contact_tick, contact_tick_count
                    )
                    if sensitivity is not None:
                        sensitivity.observe_breaks(over)
                    broken_ids = [o.joint for o in over]
                    released(broken_ids)
                    last_good = data.qpos.copy()
                    for o in over:
                        victim = self.arena.joint_owner[o.joint]
                        recent_contact = (
                            last_contact_tick[0] is not None
                            and (tick - last_contact_tick[0]) <= _CONTACT_ATTRIBUTION_LOOKBACK_TICKS
                        )
                        bev = PvpBreakEvent(
                            tick=tick,
                            sim_time_s=tick * dt,
                            victim=victim,
                            attacker=victim.opponent,
                            joint_id=self.arena.joint_original_id[o.joint],
                            arena_joint_id=o.joint,
                            child_body=o.body,
                            load_n=o.load,
                            threshold_n=o.threshold,
                            recent_opponent_contact=recent_contact,
                        )
                        tick_breaks.append(bev)
                        all_breaks.append(bev)
                        frame_breaks.append(bev)
                        broken_by_victim[victim] += 1
                        frame_events.append(
                            {
                                "kind": "break",
                                "tick": tick,
                                "reason": "over_threshold",
                                "joint": o.joint,
                                "load": {"value": o.load, "unit": "N"},
                                "threshold": {"value": o.threshold, "unit": "N"},
                            }
                        )

            frame_events.extend(contacts.events(model, data, tick))
            self._record_cross_player_contacts(
                model, data, tick, cross_contact_pairs, last_contact_tick, first_contact_tick, contact_tick_count
            )
            trajectory.update(data.qpos.tobytes())

            early_term = self._check_termination(broken_by_victim)
            final = (tick == self.end_tick) or (early_term is not None)
            if final or tick % every == 0 or tick_breaks:
                frame = self._frame(data, tick, frame_events)
                envelopes = self._build_envelopes(tick, tuple(frame_breaks), final=final)
                yield PvpTickUpdate(frame=frame, breaks=tuple(frame_breaks), envelopes=envelopes)
                frame_events = []
                frame_breaks = []
                sent = tick

            if early_term is not None:
                self._finalize(
                    last_tick=tick,
                    termination=early_term,
                    all_breaks=all_breaks,
                    broken_by_victim=broken_by_victim,
                    first_contact_tick=first_contact_tick[0],
                    contact_ticks=contact_tick_count[0],
                    cross_contact_pairs=cross_contact_pairs,
                    trajectory_hash_hex=trajectory.hexdigest(),
                    sensitivity=sensitivity,
                    model=model,
                )
                return

        self._finalize(
            last_tick=self.end_tick,
            termination=PvpTerminationReason.DURATION_REACHED,
            all_breaks=all_breaks,
            broken_by_victim=broken_by_victim,
            first_contact_tick=first_contact_tick[0],
            contact_ticks=contact_tick_count[0],
            cross_contact_pairs=cross_contact_pairs,
            trajectory_hash_hex=trajectory.hexdigest(),
            sensitivity=sensitivity,
            model=model,
        )


def replay_pvp_match(
    p1_project: Project,
    p2_project: Project,
    prior: PvpMatchResult,
    *,
    config: PvpMatchConfig | None = None,
    cache: PartCache | None = None,
) -> PvpMatchResult:
    """Deterministically replay a prior `PvpMatchResult` using its exact recorded spawns & controls (V4)."""
    cfg = config or PvpMatchConfig(
        match_id=prior.match_id,
        duration_s=max(prior.duration_simulated_s, prior.timestep_s),
        seed=prior.seed,
        timestep_s=prior.timestep_s,
    )
    session = PvpArenaSession(
        p1_project,
        p2_project,
        config=cfg,
        p1_spawn=prior.p1.spawn,
        p2_spawn=prior.p2.spawn,
        controls=prior.controls,
        cache=cache,
    )
    return session.run()


def run_pvp_series(
    p1_project: Project,
    p2_project: Project,
    *,
    series_id: str = "pvp-series",
    n_runs: int = 5,
    base_config: PvpMatchConfig | None = None,
    controls_per_run: Sequence[Sequence[PvpRecordedControl]] | None = None,
    ground_frictions: Sequence[float | None] | None = None,
    p1_spawns: Sequence[SpawnTransform | None] | None = None,
    p2_spawns: Sequence[SpawnTransform | None] | None = None,
    cache: PartCache | None = None,
) -> tuple[PvpSeriesReport, tuple[PvpMatchResult, ...]]:
    """Run `n_runs >= 2` server-authoritative PvP matches and aggregate an honest V1 `PvpSeriesReport`.

    Refuses `n_runs < MIN_PVP_SERIES_RUNS` (2) so a single match is never presented as a win-rate verdict.
    Supports per-run ground friction samples, spawn perturbations, or recorded control scripts.
    """
    if n_runs < MIN_PVP_SERIES_RUNS:
        raise PvpError(
            f"V1 정직한 판정 위반: 다회 대전 승률 보고는 최소 {MIN_PVP_SERIES_RUNS}회 실행이 필요합니다 (요청: {n_runs}회)"
        )
    if controls_per_run is not None and len(controls_per_run) != n_runs:
        raise PvpError(f"controls_per_run length {len(controls_per_run)} != n_runs {n_runs}")
    if ground_frictions is not None and len(ground_frictions) != n_runs:
        raise PvpError(f"ground_frictions length {len(ground_frictions)} != n_runs {n_runs}")
    if p1_spawns is not None and len(p1_spawns) != n_runs:
        raise PvpError(f"p1_spawns length {len(p1_spawns)} != n_runs {n_runs}")
    if p2_spawns is not None and len(p2_spawns) != n_runs:
        raise PvpError(f"p2_spawns length {len(p2_spawns)} != n_runs {n_runs}")

    base = base_config or PvpMatchConfig()
    results: list[PvpMatchResult] = []
    for idx in range(n_runs):
        gf = base.ground_friction if ground_frictions is None else ground_frictions[idx]
        cfg = base.model_copy(
            update={
                "match_id": f"{series_id}-run-{idx}",
                "seed": base.seed + idx,
                "ground_friction": gf,
            }
        )
        ctrl = () if controls_per_run is None else controls_per_run[idx]
        sp1 = None if p1_spawns is None else p1_spawns[idx]
        sp2 = None if p2_spawns is None else p2_spawns[idx]
        session = PvpArenaSession(
            p1_project,
            p2_project,
            config=cfg,
            p1_spawn=sp1,
            p2_spawn=sp2,
            controls=ctrl,
            cache=cache,
        )
        results.append(session.run())

    report = aggregate_pvp_series(series_id, results)
    return report, tuple(results)
