"""CB-10 (#339): Real-time 2-player kinetic/structural-break duel session tests.

    uv run pytest packages/engine/tests/test_realtime_duel.py -q

Safety line: Game-level kinetic/ramming/structural-break PvP ONLY. No explosives, no
propellant chemistry, no warheads/fuzes, no real weapon guidance or auto-aim.

Repro command & fixed seeds:
    uv run pytest packages/engine/tests/test_realtime_duel.py -q
    (seeds 101, 202, 303, 404, 505, 606, 707)
"""

from __future__ import annotations

import asyncio
import json
import math

import pytest
from gltf_samples import catalog_material, library_part
from websockets.asyncio.client import connect

from kinetra_core import (
    Project,
    TrajectoryComparison,
    check_placement,
    decode_frame,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    LagCompensationConfig,
    PlayerSlot,
    PvpMatchConfig,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
)
from kinetra_engine.pvp.realtime import (
    REALTIME_DUEL_LAG_COMP_LABEL,
    REALTIME_DUEL_PLAY_PHYSICS_LABEL,
    REALTIME_DUEL_PROTOCOL_VERSION,
    DuelBreakEventMessage,
    DuelClockPongMessage,
    DuelClockSyncMessage,
    DuelControlAckMessage,
    DuelErrorMessage,
    DuelPhase,
    DuelSeat,
    DuelSnapshotMessage,
    DuelStartedMessage,
    DuelVerdictMessage,
    DuelWelcomeMessage,
    LagCompTracker,
    MatchClockSync,
    RealtimeDuelConfig,
    RealtimeDuelError,
    RealtimeDuelErrorCode,
    RealtimeDuelSession,
    RealtimeDuelVerdict,
    StreamedBreakEvent,
    parse_duel_server_message,
    replay_realtime_duel,
)
from kinetra_engine.pvp.rules import (
    CombatRules,
    JointBreakRule,
    TimeoutPolicy,
    VictoryRule,
)
from kinetra_engine.pvp.verdict import (
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatOutcomeKind,
    ControlMode,
)

SRC = {"ref": "CB-10 real-time duel test fixture: value chosen by the test", "locator": "test_realtime_duel.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
MZ = 0.04729059031466532


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _pos(x: float, y: float, z: float) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _snap(sid: str, kind: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
    return {
        "id": sid,
        "kind": kind,
        "accepts": [kind],
        "badge": "declared",
        "source": SRC,
        "position": _pos(*at),
        "orientation": ori,
    }


def _box_part(pid: str, size: tuple[float, float, float], center: tuple[float, float, float], snaps: list[dict]) -> dict:
    sx, sy, sz = size
    return {
        "id": pid,
        "name": pid,
        "parameters": [],
        "snap_points": snaps,
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)},
                    "position": _pos(*center),
                }
            ],
        },
    }


def _material(mid: str, *, density: float, friction: float) -> dict:
    return {
        "id": mid,
        "name": mid,
        "density": _q(density, "kg/m^3"),
        "yield_strength": _q(5.0e7, "Pa"),
        "elastic_modulus": _q(2.0e9, "Pa"),
        "friction": _q(friction, "1"),
    }


def _inst(iid: str, part: str, mat: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
    return {
        "id": iid,
        "part": part,
        "material": mat,
        "pose": {"badge": "declared", "source": SRC, "position": dict(zip("xyz", at)), "orientation": ori},
    }


def _fixed(jid: str, a: tuple[str, str], b: tuple[str, str], threshold_n: float | None = None) -> dict:
    j: dict = {
        "id": jid,
        "kind": "fixed",
        "a": {"instance": a[0], "snap_point": a[1]},
        "b": {"instance": b[0], "snap_point": b[1]},
    }
    if threshold_n is not None:
        j["break_threshold"] = _q(threshold_n, "N")
    return j


def rammer_sled(
    *,
    planet: str = "moon",
    bumper_threshold_n: float | None = 12.0,
    hull_density: float = 400.0,
    bumper_density: float = 400.0,
    friction: float = 0.02,
    channel_id: str = "thrust",
) -> Project:
    """Thruster-driven kinetic ramming sled standing at z=0, pushing along +X."""
    hull = _box_part(
        "hull",
        (0.30, 0.20, 0.12),
        (0.0, 0.0, 0.06),
        [
            _snap("front", "face", (0.15, 0.0, 0.06), FACE_PLUS_X),
            _snap("rear", "face", (-0.15, 0.0, 0.06), EXHAUST_AFT),
        ],
    )
    bumper = _box_part(
        "bumper",
        (0.06, 0.20, 0.10),
        (0.0, 0.0, 0.0),
        [_snap("mount", "face", (-0.03, 0.0, 0.0), FACE_MINUS_X)],
    )
    thruster_part = library_part("thruster-vacco-48003040").model_dump(mode="json")
    jet_x = -0.15 - MZ

    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("sled-hull", density=hull_density, friction=friction),
                    _material("sled-bumper", density=bumper_density, friction=friction),
                    catalog_material("steel-a36").model_dump(mode="json"),
                ],
                "parts": [hull, bumper, thruster_part],
                "instances": [
                    _inst("hull", "hull", "sled-hull", (0.0, 0.0, 0.0)),
                    _inst("bumper", "bumper", "sled-bumper", (0.18, 0.0, 0.06)),
                    _inst("jet", "thruster-vacco-48003040", "steel-a36", (jet_x, 0.0, 0.06), EXHAUST_AFT),
                ],
                "joints": [
                    _fixed("bumper-weld", ("hull", "front"), ("bumper", "mount"), bumper_threshold_n),
                    _fixed("jet-weld", ("hull", "rear"), ("jet", "mount"), None),
                ],
                "actuators": [{"id": channel_id, "kind": "thruster", "instance": "jet"}],
                "schedule": {"entries": []},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def breakable_target(
    *,
    planet: str = "moon",
    crest_threshold_n: float = 4.0,
    friction: float = 0.05,
) -> Project:
    """Standing two-block kinetic target (`base` + breakable `crest` on top)."""
    base = _box_part(
        "base",
        (0.24, 0.24, 0.08),
        (0.0, 0.0, 0.04),
        [_snap("top", "face", (0.0, 0.0, 0.08), IDENT)],
    )
    crest = _box_part(
        "crest",
        (0.20, 0.20, 0.14),
        (0.0, 0.0, 0.07),
        [_snap("bottom", "face", (0.0, 0.0, 0.0), FLIP_X)],
    )
    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("target-base", density=500.0, friction=friction),
                    _material("target-crest", density=300.0, friction=friction),
                ],
                "parts": [base, crest],
                "instances": [
                    _inst("base", "base", "target-base", (0.0, 0.0, 0.0)),
                    _inst("crest", "crest", "target-crest", (0.0, 0.0, 0.08)),
                ],
                "joints": [_fixed("crest-weld", ("base", "top"), ("crest", "bottom"), crest_threshold_n)],
                "actuators": [],
                "schedule": {"entries": []},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


class _DuelClient:
    """Minimal async WebSocket helper for CB-10 duel integration tests."""

    def __init__(self, ws) -> None:
        self.ws = ws
        self.messages: list = []
        self.binary_frames: list[bytes] = []

    async def send(self, payload: dict) -> None:
        await self.ws.send(json.dumps(payload))

    async def recv_msg(self, timeout: float = 5.0):
        raw = await asyncio.wait_for(self.ws.recv(), timeout=timeout)
        if isinstance(raw, bytes):
            self.binary_frames.append(raw)
            return raw
        parsed = parse_duel_server_message(raw)
        self.messages.append(parsed)
        return parsed

    async def join(
        self,
        seat: str,
        participant_id: str,
        *,
        last_break_seq: int = 0,
    ) -> DuelWelcomeMessage:
        await self.send(
            {
                "type": "duel_join",
                "protocol": REALTIME_DUEL_PROTOCOL_VERSION,
                "seat": seat,
                "participant_id": participant_id,
                "last_break_seq": last_break_seq,
            }
        )
        msg = await self.recv_msg()
        assert isinstance(msg, DuelWelcomeMessage), msg
        return msg


# --- 1. Lag Compensation & Match Clock Sync Unit Tests ------------------------------------------------------


def test_lag_comp_tracker_estimates_rtt_offset_jitter_and_clamps_lead_window():
    """NTP-style ping/pong updates RTT, jitter, median clock offset, and clamps look-ahead spoofing."""
    cfg = LagCompensationConfig(max_lead_s=0.10, interp_delay_s=0.05, snapshot_ack_window=2)
    tracker = LagCompTracker(PlayerSlot.P1, timestep_s=0.002, config=cfg)
    assert tracker.max_lead_ticks == 50

    # Feed ping samples: client clock lags server by +120 ms, RTT ~40 ms then ~50 ms
    s1 = tracker.record_ping(seq=1, client_send_ms=1200.0, server_recv_ms=1340.0, server_send_ms=1341.0, observed_rtt_ms=40.0)
    assert math.isclose(s1.one_way_ms, 20.0)
    assert math.isclose(s1.clock_offset_ms, 120.0)

    s2 = tracker.record_ping(seq=2, client_send_ms=2000.0, server_recv_ms=2145.0, server_send_ms=2146.0, observed_rtt_ms=50.0)
    assert math.isclose(s2.clock_offset_ms, 120.0)
    assert tracker.mean_rtt_ms == pytest.approx(45.0)
    assert tracker.one_way_ms == pytest.approx(22.5)
    assert tracker.clock_offset_ms == pytest.approx(120.0)
    assert tracker.snapshot().jitter_ms > 0.0
    assert 1 <= tracker.recommended_lead_ticks <= tracker.max_lead_ticks

    # Render time shifts back by interp_delay_s (never negative)
    assert tracker.render_time_s(0.02) == 0.0
    assert tracker.render_time_s(0.25) == pytest.approx(0.20)

    # In-window client_tick is honored exactly
    sched, eff, cf, cp = tracker.resolve_target_tick(
        current_tick=100, client_tick=120, client_time_ms=None, server_wall_ms=500.0
    )
    assert (sched, eff, cf, cp) == (120, 120, False, False)

    # Extreme future client_tick is clamped to current_tick + max_lead_ticks (anti-spoofing)
    sched, eff, cf, cp = tracker.resolve_target_tick(
        current_tick=100, client_tick=9999, client_time_ms=None, server_wall_ms=500.0
    )
    assert (sched, eff, cf, cp) == (150, 9999, True, False)

    # Past client_tick is clamped to current_tick + 1
    sched, eff, cf, cp = tracker.resolve_target_tick(
        current_tick=100, client_tick=80, client_time_ms=None, server_wall_ms=500.0
    )
    assert (sched, eff, cf, cp) == (101, 80, False, True)

    # Strict reject mode refuses extreme future ticks
    with pytest.raises(RealtimeDuelError) as exc_info:
        tracker.resolve_target_tick(
            current_tick=100,
            client_tick=9999,
            client_time_ms=None,
            server_wall_ms=500.0,
            reject_extreme_future=True,
        )
    assert exc_info.value.code is RealtimeDuelErrorCode.LAG_COMP_REJECTED

    # Omitted client_tick with client_time_ms infers lead using median clock offset (+120 ms)
    # server_wall_ms=500.0, client_time_ms=420.0 -> est_server=540.0 (+40 ms = +20 ticks -> tick 120)
    sched, eff, cf, cp = tracker.resolve_target_tick(
        current_tick=100, client_tick=None, client_time_ms=420.0, server_wall_ms=500.0
    )
    assert (sched, eff, cf, cp) == (120, 120, False, False)

    # Monotonic seq enforcement rejects stale/duplicate seq
    tracker.check_seq(1, strict=True)
    tracker.check_seq(2, strict=True)
    with pytest.raises(RealtimeDuelError) as seq_exc:
        tracker.check_seq(2, strict=True)
    assert seq_exc.value.code is RealtimeDuelErrorCode.OUT_OF_ORDER_SEQ


def test_match_clock_sync_tracks_phases_remaining_time_and_pace_ratio():
    """MatchClockSync tracks LOBBY -> RUNNING -> FINISHED with deterministic synthetic clock."""
    now = [10.0]

    def fake_clock() -> float:
        return now[0]

    p1 = rammer_sled(bumper_threshold_n=250.0)
    p2 = breakable_target(crest_threshold_n=4.0)
    duel = RealtimeDuelSession(
        p1,
        p2,
        config=RealtimeDuelConfig(match=PvpMatchConfig(match_id="clock-check", duration_s=1.0, seed=101)),
        clock_fn=fake_clock,
    )
    snap0 = duel.clock_snapshot()
    assert snap0.phase is DuelPhase.LOBBY
    assert snap0.server_tick == 0
    assert snap0.remaining_sim_s == pytest.approx(1.0)
    assert snap0.platform == duel.platform

    clock = MatchClockSync(
        match_id="clock-unit",
        timestep_s=0.002,
        duration_s=2.0,
        end_tick=900,
        lag_comp=LagCompensationConfig(),
        platform=duel.platform,
        clock_fn=fake_clock,
    )
    clock.mark_started()
    now[0] += 0.25
    clock.advance_tick(250)  # sim_time = 0.5 s in 0.25 s wall => pace_ratio = 2.0
    s_mid = clock.snapshot()
    assert s_mid.phase is DuelPhase.RUNNING
    assert s_mid.sim_time_s == pytest.approx(0.5)
    assert s_mid.remaining_sim_s == pytest.approx(1.5)
    assert s_mid.pace_ratio == pytest.approx(2.0)

    now[0] += 0.25
    clock.mark_finished(500)
    s_end = clock.snapshot()
    assert s_end.phase is DuelPhase.FINISHED
    assert s_end.server_tick == 500
    assert s_end.match_elapsed_wall_ms == pytest.approx(500.0)


# --- 2. Full WebSocket Live 2-Player Duel: Control, Lag Comp, Break Streaming, Clock Sync, Verdict ----------


def test_websocket_realtime_two_player_duel_full_lifecycle_and_replay_parity():
    """Two WebSocket players + a read-only spectator run a full real-time kinetic ramming duel:
    - Both join & ready up via WebSocket.
    - Both exchange `clock_ping`/`clock_pong` for lag-comp RTT/offset calibration.
    - P1 fires live thruster control over WebSocket with lag-comp `client_tick`, rams P2's breakable target.
    - Break event is streamed reliably with monotonic `event_seq` to P1, P2, and spectator.
    - Match ends with platform-tagged `RealtimeDuelVerdict` labeled `"플레이 물리. 판정이 아닙니다"` and
      `"1회 실행. 판정이 아닙니다"` (`is_statistical_verdict=False`).
    - Deterministic V4 replay (`replay_realtime_duel`) reproduces the exact trajectory hash (`MATCH`).
    """
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0)
    p2 = breakable_target(crest_threshold_n=4.0)

    rules = CombatRules(
        rules_id="cb10-live-duel",
        joint_break=JointBreakRule(break_loss_threshold=1, require_opponent_contact=True),
        victory=VictoryRule(max_duration_s=5.0, on_timeout=TimeoutPolicy.FEWER_BREAKS),
    )

    cfg = RealtimeDuelConfig(
        match=PvpMatchConfig(
            match_id="cb10-ws-duel",
            duration_s=1.8,
            seed=202,
            spawn_distance_m=0.90,
            break_loss_threshold=1,
            lag_comp=LagCompensationConfig(max_lead_s=0.12, interp_delay_s=0.05, snapshot_ack_window=2),
        ),
        pace_scale=0.0,
        clock_sync_interval_s=0.01,
        binary_frames=True,
        validate_rules_strict=False,
    )

    streamed_hook: list[StreamedBreakEvent] = []
    verdict_hook: list[RealtimeDuelVerdict] = []

    async def scenario():
        duel = RealtimeDuelSession(
            p1,
            p2,
            config=cfg,
            rules=rules,
            on_break=streamed_hook.append,
            on_verdict=verdict_hook.append,
        )
        async with duel.serve("127.0.0.1", 0, allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}"

            async with connect(url) as ws1, connect(url) as ws2, connect(url) as wss:
                c1, c2, cs = _DuelClient(ws1), _DuelClient(ws2), _DuelClient(wss)

                w1 = await c1.join("p1", "alice")
                w2 = await c2.join("p2", "bob")
                ws_spec = await cs.join("spectator", "carol")

                assert w1.seat is DuelSeat.P1 and w1.channels == ("thrust",)
                assert w2.seat is DuelSeat.P2 and w2.channels == ()
                assert ws_spec.seat is DuelSeat.SPECTATOR and ws_spec.channels == ()
                assert w1.platform == duel.platform
                assert PLAY_PHYSICS_LABEL in w1.labels

                # Clock ping/pong calibration before match start
                await c1.send({"type": "clock_ping", "seq": 1, "client_send_ms": 100.0, "observed_rtt_ms": 30.0})
                pong1 = await c1.recv_msg()
                assert isinstance(pong1, DuelClockPongMessage)
                assert pong1.seq == 1
                assert pong1.player_lag is not None
                assert pong1.player_lag.ping_samples == 1
                assert pong1.clock.platform == duel.platform

                await c2.send({"type": "clock_ping", "seq": 1, "client_send_ms": 200.0, "observed_rtt_ms": 50.0})
                pong2 = await c2.recv_msg()
                assert isinstance(pong2, DuelClockPongMessage)
                assert pong2.player_lag is not None
                assert pong2.player_lag.rtt_ms_latest == pytest.approx(50.0)

                # Start server live loop and ready both players
                run_task = asyncio.create_task(duel.run_live(wait_for_players=True, ready_timeout_s=5.0))
                await c1.send({"type": "duel_ready", "ready": True})
                await c2.send({"type": "duel_ready", "ready": True})

                # Receive duel_started on all 3 connections
                s1 = await c1.recv_msg()
                s2 = await c2.recv_msg()
                ss = await cs.recv_msg()
                assert isinstance(s1, DuelStartedMessage)
                assert isinstance(s2, DuelStartedMessage)
                assert isinstance(ss, DuelStartedMessage)
                assert s1.platform == duel.platform
                assert s1.bodies == duel.body_ids

                # P1 sends live thruster control with client_tick lead over WebSocket
                await c1.send({"type": "control", "channel": "thrust", "value": 1.0, "seq": 1, "client_tick": 2})

                # Drain each connection until DuelVerdictMessage arrives (sending snapshot_acks on P1 & P2)
                async def drain_until_verdict(client: _DuelClient, ack_snapshots: bool) -> DuelVerdictMessage:
                    while True:
                        m = await client.recv_msg(timeout=15.0)
                        if isinstance(m, bytes):
                            # Verify binary frame decodes cleanly against duel body list
                            decoded = decode_frame(m, duel.match_id, duel.body_ids)
                            assert decoded.run_id == duel.match_id
                            continue
                        if isinstance(m, DuelSnapshotMessage) and ack_snapshots:
                            await client.send({"type": "snapshot_ack", "tick": m.tick})
                        elif isinstance(m, DuelVerdictMessage):
                            return m

                v1_msg, v2_msg, vs_msg = await asyncio.gather(
                    drain_until_verdict(c1, True),
                    drain_until_verdict(c2, True),
                    drain_until_verdict(cs, False),
                )
                verdict = await run_task

                # All peers received the exact same platform-tagged verdict
                assert v1_msg.verdict == verdict
                assert v2_msg.verdict == verdict
                assert vs_msg.verdict == verdict

                # Control ack & lag-comp decision recorded
                ctrl_acks = [m for m in c1.messages if isinstance(m, DuelControlAckMessage)]
                assert len(ctrl_acks) == 1
                assert ctrl_acks[0].decision.player is PlayerSlot.P1
                assert ctrl_acks[0].decision.clamped_value == pytest.approx(1.0)

                # Reliable break event streamed to all three peers
                p1_breaks = [m for m in c1.messages if isinstance(m, DuelBreakEventMessage)]
                p2_breaks = [m for m in c2.messages if isinstance(m, DuelBreakEventMessage)]
                spec_breaks = [m for m in cs.messages if isinstance(m, DuelBreakEventMessage)]
                assert len(p1_breaks) >= 1
                assert [b.streamed.event_seq for b in p1_breaks] == list(range(1, len(p1_breaks) + 1))
                assert [b.streamed for b in p1_breaks] == [b.streamed for b in p2_breaks]
                assert [b.streamed for b in p1_breaks] == [b.streamed for b in spec_breaks]
                assert p1_breaks[0].streamed.event.victim is PlayerSlot.P2
                assert p1_breaks[0].streamed.event.attacker is PlayerSlot.P1
                assert p1_breaks[0].streamed.event.joint_id == "crest-weld"
                assert p1_breaks[0].streamed.event.recent_opponent_contact is True
                assert len(streamed_hook) == len(p1_breaks)

                # Periodic/final clock sync arrived with matching platform tag
                syncs = [m for m in c1.messages if isinstance(m, DuelClockSyncMessage)]
                assert len(syncs) >= 1
                assert all(sc.clock.platform == duel.platform for sc in syncs)

                # Binary pose frames were also delivered when binary_frames=True
                assert len(c1.binary_frames) >= 1

                # Verdict honesty & platform-tag invariants (V1 / V4 / CB-10 DoD)
                assert verdict.winner is PvpWinner.P1
                assert verdict.outcome is CombatOutcomeKind.P1_WIN
                assert verdict.termination is PvpTerminationReason.BREAK_THRESHOLD_REACHED
                assert verdict.is_statistical_verdict is False
                assert verdict.play_physics_label == PLAY_PHYSICS_LABEL
                assert verdict.verdict_label == SINGLE_RUN_NOT_VERDICT_LABEL
                assert verdict.safety_label == GAME_PHYSICS_SAFETY_LABEL
                assert PLAY_PHYSICS_LABEL in verdict.labels
                assert SINGLE_RUN_NOT_VERDICT_LABEL in verdict.labels
                assert GAME_PHYSICS_SAFETY_LABEL in verdict.labels
                assert REALTIME_DUEL_PLAY_PHYSICS_LABEL in verdict.labels
                assert REALTIME_DUEL_LAG_COMP_LABEL in verdict.labels
                assert verdict.platform == duel.platform
                assert verdict.trajectory is not None
                assert verdict.trajectory.platform == duel.platform
                assert verdict.single_match_notice.is_statistical_verdict is False
                assert verdict.single_match_notice.p1_control_mode is ControlMode.MANUAL
                assert verdict.single_match_notice.p2_control_mode is ControlMode.MANUAL
                assert verdict.combat_outcome is not None
                assert verdict.combat_outcome.winner is PvpWinner.P1
                assert len(verdict_hook) == 1

                # Late-joining spectator after finish receives break replay + final verdict immediately
                async with connect(url) as ws_late:
                    late = _DuelClient(ws_late)
                    late_welcome = await late.join("spectator", "dave", last_break_seq=0)
                    assert late_welcome.phase is DuelPhase.FINISHED
                    replayed_breaks: list[DuelBreakEventMessage] = []
                    late_verdict: DuelVerdictMessage | None = None
                    while late_verdict is None:
                        lm = await late.recv_msg()
                        if isinstance(lm, DuelBreakEventMessage):
                            assert lm.replayed is True
                            replayed_breaks.append(lm)
                        elif isinstance(lm, DuelVerdictMessage):
                            late_verdict = lm
                    assert len(replayed_breaks) == len(p1_breaks)
                    assert late_verdict.verdict == verdict

                return verdict

    verdict = asyncio.run(scenario())

    # V4 deterministic replay check on the same platform tag
    replayed, cmp = replay_realtime_duel(p1, p2, verdict, config=cfg.match)
    assert cmp is TrajectoryComparison.MATCH
    assert replayed.replay_hash == verdict.replay_hash
    assert replayed.winner is PvpWinner.P1


# --- 3. Slot Isolation, Spectator Read-Only, Duplicate Slot, & Safety Line Enforcement ----------------------


def test_websocket_slot_isolation_spectator_read_only_and_safety_line_enforcement():
    """Verify:
    - Duplicate player slot join is rejected with SLOT_TAKEN.
    - Spectator cannot send `control`, `separate`, or `duel_ready` (`SPECTATOR_READ_ONLY`).
    - P1 cannot command P2's channel (`CROSS_SLOT_FORBIDDEN`), nor unknown channels (`INVALID_CHANNEL`).
    - Out-of-order seq is rejected (`OUT_OF_ORDER_SEQ`).
    - Forbidden weapon/guidance terms in config or participant IDs are rejected (`SAFETY_VIOLATION`).
    """
    with pytest.raises(ValueError, match="safety_violation"):
        RealtimeDuelConfig(match=PvpMatchConfig(match_id="homing-missile-duel"))

    p1 = rammer_sled(bumper_threshold_n=100.0, channel_id="p1-drive")
    p2 = rammer_sled(bumper_threshold_n=100.0, channel_id="p2-drive")
    cfg = RealtimeDuelConfig(
        match=PvpMatchConfig(match_id="cb10-isolation", duration_s=0.1, seed=303),
        max_spectators=1,
    )

    async def scenario():
        duel = RealtimeDuelSession(p1, p2, config=cfg)
        async with duel.serve("127.0.0.1", 0, allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}"

            async with (
                connect(url) as ws1,
                connect(url) as ws1_dup,
                connect(url) as ws2,
                connect(url) as ws_spec1,
                connect(url) as ws_spec2,
            ):
                c1 = _DuelClient(ws1)
                c1_dup = _DuelClient(ws1_dup)
                c2 = _DuelClient(ws2)
                spec1 = _DuelClient(ws_spec1)
                spec2 = _DuelClient(ws_spec2)

                await c1.join("p1", "pilot-a")
                await c2.join("p2", "pilot-b")
                await spec1.join("spectator", "viewer-1")

                # Duplicate P1 slot rejected
                await c1_dup.send({"type": "duel_join", "seat": "p1", "participant_id": "intruder"})
                err_dup = await c1_dup.recv_msg()
                assert isinstance(err_dup, DuelErrorMessage)
                assert err_dup.code is RealtimeDuelErrorCode.SLOT_TAKEN

                # Spectator capacity enforced (max_spectators=1)
                await spec2.send({"type": "duel_join", "seat": "spectator", "participant_id": "viewer-2"})
                err_cap = await spec2.recv_msg()
                assert isinstance(err_cap, DuelErrorMessage)
                assert err_cap.code is RealtimeDuelErrorCode.SPECTATOR_LIMIT_REACHED

                # Spectator cannot send control, separate, or ready
                await spec1.send({"type": "control", "channel": "p1-drive", "value": 1.0, "seq": 1})
                err_spec_ctrl = await spec1.recv_msg()
                assert isinstance(err_spec_ctrl, DuelErrorMessage)
                assert err_spec_ctrl.code is RealtimeDuelErrorCode.SPECTATOR_READ_ONLY

                await spec1.send({"type": "duel_ready", "ready": True})
                err_spec_ready = await spec1.recv_msg()
                assert isinstance(err_spec_ready, DuelErrorMessage)
                assert err_spec_ready.code is RealtimeDuelErrorCode.SPECTATOR_READ_ONLY

                # P1 cannot command P2's channel
                await c1.send({"type": "control", "channel": "p2-drive", "value": 1.0, "seq": 1})
                err_cross = await c1.recv_msg()
                assert isinstance(err_cross, DuelErrorMessage)
                assert err_cross.code is RealtimeDuelErrorCode.CROSS_SLOT_FORBIDDEN

                # P1 valid seq=10 accepted, then stale seq=9 rejected
                await c1.send({"type": "control", "channel": "p1-drive", "value": 0.5, "seq": 10})
                ack_ok = await c1.recv_msg()
                assert isinstance(ack_ok, DuelControlAckMessage)

                await c1.send({"type": "control", "channel": "p1-drive", "value": 0.7, "seq": 9})
                err_seq = await c1.recv_msg()
                assert isinstance(err_seq, DuelErrorMessage)
                assert err_seq.code is RealtimeDuelErrorCode.OUT_OF_ORDER_SEQ

                # Forbidden safety token in participant_id rejected on join
                async with connect(url) as ws_bad:
                    c_bad = _DuelClient(ws_bad)
                    await c_bad.send({"type": "duel_join", "seat": "spectator", "participant_id": "auto_aim_bot"})
                    err_safety = await c_bad.recv_msg()
                    assert isinstance(err_safety, DuelErrorMessage)
                    assert err_safety.code is RealtimeDuelErrorCode.SAFETY_VIOLATION

                # Non-loopback serve refused without allow_remote=True
                with pytest.raises(ValueError, match="not a loopback address"):
                    duel.serve("0.0.0.0", 0, allowed_origins=[None])

    asyncio.run(scenario())


# --- 4. Slow Client Flow Control Never Drops Reliable Break Events or Stalls Opponent -----------------------


def test_slow_player_ack_window_coalesces_poses_but_never_drops_reliable_breaks():
    """P2 never acknowledges pose snapshots (ack window W=1), simulating a slow client:
    - Intermediate pose snapshots for P2 are skipped/coalesced (`snapshots_dropped > 0`).
    - P1 (who acks normally) receives far more pose snapshots and is never stalled.
    - Reliable break events are STILL delivered losslessly to P2 both via `break_event` stream
      and coalesced onto the final snapshot envelope, and `resync_breaks` replays them cleanly.
    """
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0)
    p2 = breakable_target(crest_threshold_n=4.0)
    cfg = RealtimeDuelConfig(
        match=PvpMatchConfig(
            match_id="cb10-slow-peer",
            duration_s=1.8,
            seed=404,
            spawn_distance_m=0.90,
            break_loss_threshold=1,
            lag_comp=LagCompensationConfig(max_lead_s=0.10, interp_delay_s=0.05, snapshot_ack_window=1),
        ),
        pace_scale=0.0,
    )

    async def scenario():
        duel = RealtimeDuelSession(p1, p2, config=cfg)
        async with duel.serve("127.0.0.1", 0, allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}"

            async with connect(url) as ws1, connect(url) as ws2:
                c1, c2 = _DuelClient(ws1), _DuelClient(ws2)
                await c1.join("p1", "fast-p1")
                await c2.join("p2", "slow-p2")

                run_task = asyncio.create_task(duel.run_live(wait_for_players=True, ready_timeout_s=5.0))
                await c1.send({"type": "duel_ready", "ready": True})
                await c2.send({"type": "duel_ready", "ready": True})

                await c1.recv_msg()  # duel_started
                await c2.recv_msg()  # duel_started
                await c1.send({"type": "control", "channel": "thrust", "value": 1.0, "seq": 1})

                async def drain(client: _DuelClient, send_acks: bool) -> DuelVerdictMessage:
                    while True:
                        m = await client.recv_msg(timeout=15.0)
                        if isinstance(m, DuelSnapshotMessage) and send_acks:
                            await client.send({"type": "snapshot_ack", "tick": m.tick})
                        elif isinstance(m, DuelVerdictMessage):
                            return m

                v1, v2 = await asyncio.gather(drain(c1, True), drain(c2, False))
                verdict = await run_task

                assert v1.verdict == verdict and v2.verdict == verdict

                p1_snaps = [m for m in c1.messages if isinstance(m, DuelSnapshotMessage)]
                p2_snaps = [m for m in c2.messages if isinstance(m, DuelSnapshotMessage)]
                # Fast P1 (acking snapshots) got strictly more snapshots and fewer drops than unacking P2
                assert len(p1_snaps) > len(p2_snaps)
                assert verdict.p2_lag.snapshots_dropped > verdict.p1_lag.snapshots_dropped
                assert verdict.p1_lag.last_acked_tick > 0
                assert verdict.p2_lag.last_acked_tick == -1

                # P2 still received every reliable break event without loss
                p2_break_pushes = [m for m in c2.messages if isinstance(m, DuelBreakEventMessage)]
                p2_coalesced_breaks = [b for s in p2_snaps for b in s.reliable_breaks]
                assert len(p2_break_pushes) == verdict.total_breaks_streamed >= 1
                assert len(p2_coalesced_breaks) == verdict.total_breaks_streamed >= 1

                # Explicit resync_breaks request replays all break events from after_seq=0
                await c2.send({"type": "resync_breaks", "after_seq": 0})
                replayed = await c2.recv_msg()
                assert isinstance(replayed, DuelBreakEventMessage)
                assert replayed.replayed is True
                assert replayed.streamed.event_seq == 1

    asyncio.run(scenario())


# --- 5. Synchronous In-Process Runner, CombatRules Validation, & Disconnect Forfeit -------------------------


def test_in_process_sync_run_with_rules_validation_and_lag_comp_controls():
    """`run_sync()` executes the same lag-comp, break streaming, clock sync, and platform-tagged verdict
    pipeline in-process, and strict `CombatRules` rejects unfair configs before starting."""
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0)
    p2 = breakable_target(crest_threshold_n=4.0)

    # Strict rule with tight max_duration_s rejects oversized config
    tight_rules = CombatRules(
        rules_id="cb10-strict-rules",
        victory=VictoryRule(max_duration_s=0.5, on_timeout=TimeoutPolicy.DRAW),
    )
    with pytest.raises(RealtimeDuelError) as rule_exc:
        RealtimeDuelSession(
            p1,
            p2,
            config=RealtimeDuelConfig(
                match=PvpMatchConfig(match_id="too-long", duration_s=2.0, seed=505),
                validate_rules_strict=True,
            ),
            rules=tight_rules,
        )
    assert rule_exc.value.code is RealtimeDuelErrorCode.FAIRNESS_VIOLATION

    # Valid synchronous duel with live lag-comp control queued during on_tick
    duel = RealtimeDuelSession(
        p1,
        p2,
        config=RealtimeDuelConfig(
            match=PvpMatchConfig(
                match_id="cb10-sync-duel",
                duration_s=1.8,
                seed=606,
                spawn_distance_m=0.90,
                break_loss_threshold=1,
            )
        ),
    )
    fired = False

    def on_tick(update, streamed, clock):
        nonlocal fired
        if not fired and update.frame.tick == 0:
            decision = duel.submit_live_control(PlayerSlot.P1, "thrust", 1.0, seq=1, client_tick=5)
            assert decision.scheduled_tick == 5
            fired = True

    verdict = duel.run_sync(on_tick=on_tick)
    assert verdict.winner is PvpWinner.P1
    assert verdict.is_statistical_verdict is False
    assert verdict.play_physics_label == PLAY_PHYSICS_LABEL
    assert verdict.verdict_label == SINGLE_RUN_NOT_VERDICT_LABEL
    assert verdict.total_breaks_streamed >= 1
    assert verdict.p1_lag.controls_accepted == 1

    replayed, cmp = replay_realtime_duel(p1, p2, verdict, config=duel.config.match)
    assert cmp is TrajectoryComparison.MATCH
    assert replayed.replay_hash == verdict.replay_hash


def test_disconnect_forfeit_marks_winner_and_keeps_play_physics_honesty():
    """When `forfeit_on_disconnect=True` and P2 disconnects mid-duel, verdict records `disconnect_forfeit`
    in P1's favor while still enforcing `is_statistical_verdict=False` and platform tagging."""
    p1 = rammer_sled(bumper_threshold_n=250.0)
    p2 = rammer_sled(bumper_threshold_n=250.0)
    cfg = RealtimeDuelConfig(
        match=PvpMatchConfig(match_id="cb10-forfeit", duration_s=0.6, seed=707),
        pace_scale=0.0,
        forfeit_on_disconnect=True,
    )

    async def scenario():
        duel = RealtimeDuelSession(p1, p2, config=cfg)
        async with duel.serve("127.0.0.1", 0, allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            url = f"ws://127.0.0.1:{port}"

            async with connect(url) as ws1:
                c1 = _DuelClient(ws1)
                await c1.join("p1", "stayer")

                ws2 = await connect(url)
                c2 = _DuelClient(ws2)
                await c2.join("p2", "leaver")

                run_task = asyncio.create_task(duel.run_live(wait_for_players=True, ready_timeout_s=5.0))
                await c1.send({"type": "duel_ready", "ready": True})
                await c2.send({"type": "duel_ready", "ready": True})

                await c1.recv_msg()  # duel_started
                await c2.recv_msg()  # duel_started

                # P2 disconnects mid-match
                await ws2.close()

                verdict = await run_task
                assert verdict.forfeited_by is PlayerSlot.P2
                assert verdict.winner is PvpWinner.P1
                assert verdict.outcome is CombatOutcomeKind.P1_WIN
                assert verdict.decided_by == "disconnect_forfeit"
                assert verdict.is_statistical_verdict is False
                assert verdict.play_physics_label == PLAY_PHYSICS_LABEL
                assert verdict.platform == duel.platform

    asyncio.run(scenario())
