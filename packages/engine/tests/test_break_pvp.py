"""N-05 (#266): Server-authoritative 2-player kinetic/ramming/structural-break PvP tests.

    uv run pytest packages/engine/tests/test_break_pvp.py -q

Safety line: Game-level kinetic/ramming/structural-break PvP ONLY. No explosives, no
propellant chemistry, no warheads/fuzes, no real weapon guidance.

Fixtures (all validated through `check_placement` and `build_body_tree` on their own):
- `rammer_sled`: A low-friction sled chassis (`hull`, 0.30 x 0.20 x 0.12 m) standing on the ground
  with a library thruster (`thruster-vacco-48003040`) mounted on its rear (`-X` exhaust -> `+X`
  forward thrust) and a breakable front bumper (`bumper`) welded onto its front face (`+X`) with
  a configurable `break_threshold` [N].
- `breakable_target`: A standing two-block kinetic target (`base` + breakable `crest` on top)
  that can be rammed by the opponent to exceed its `crest-weld` break threshold.
"""

from __future__ import annotations

import math

import pytest
from gltf_samples import catalog_material, library_part

from kinetra_core import (
    Project,
    TrajectoryComparison,
    check_placement,
    compare_trajectories,
)
from kinetra_engine.pvp import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    SERIES_PLATFORM_LABEL,
    SERIES_WILSON_CI_LABEL,
    SINGLE_MATCH_LABEL,
    LagCompensationConfig,
    PlayerSlot,
    PvpArenaSession,
    PvpError,
    PvpMatchConfig,
    PvpRecordedControl,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
    aggregate_pvp_series,
    build_pvp_arena,
    replay_pvp_match,
    run_pvp_series,
)

SRC = {"ref": "N-05 kinetic/ramming PvP test fixture: value chosen by the test", "locator": "test_break_pvp.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
# Rotate thruster (+Z exhaust) by -90 deg about Y -> exhaust points -X, thrust pushes +X.
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
# Rotate +Z by +90 deg about Y -> +X
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
# Rotate +Z by -90 deg about Y -> -X
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}

# Library thruster mount/nozzle offset along its local z axis (`thruster-vacco-48003040`)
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
    schedule_on: bool = False,
) -> Project:
    """Thruster-driven kinetic ramming sled standing at z=0, pushing along +X.

    - `hull`: 0.30 x 0.20 x 0.12 m (bottom at z=0, top at z=0.12).
    - `bumper`: 0.06 x 0.20 x 0.10 m mounted on front face (`+X`) via breakable fixed joint `bumper-weld`.
    - `jet`: library `thruster-vacco-48003040` mounted on rear face (`-X`), exhaust pointing `-X`, thrust `+X`.
    """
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
    # With EXHAUST_AFT (-90 deg about Y): local +Z -> world -X, so local -Z (`mount` at z=-MZ) -> world +X.
    # Therefore thruster center sits at x = -0.15 - MZ so its `mount` snap lands at x = -0.15.
    jet_x = -0.15 - MZ

    entries = []
    if schedule_on:
        entries.append(
            {
                "type": "actuate",
                "id": "boost-sched",
                "actuator": "thrust",
                "start": 0.0,
                "end": 1.5,
                "command": 1.0,
                "badge": "declared",
                "source": SRC,
            }
        )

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
                "actuators": [{"id": "thrust", "kind": "thruster", "instance": "jet"}],
                "schedule": {"entries": entries},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def breakable_target(
    *,
    planet: str = "moon",
    crest_threshold_n: float = 5.0,
    friction: float = 0.05,
) -> Project:
    """Two-block target structure standing on the ground: heavy `base` + breakable `crest` on top."""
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


# --- 1. Arena combination & safe spawn separation -------------------------------------------------------------


def test_pvp_arena_combines_two_designs_with_safe_spawn_separation_and_rejects_overlap():
    p1 = rammer_sled(bumper_threshold_n=60.0)
    p2 = breakable_target(crest_threshold_n=6.0)

    arena = build_pvp_arena(p1, p2, min_spawn_clearance_m=0.4)
    assert arena.planet == "moon"
    assert arena.spawn_clearance_m >= 0.4 - 1e-9
    # Two independent root bodies exist in one combined BodyTree (no shared joint between players).
    assert len(arena.tree.roots) == 2
    assert set(arena.body_owner.values()) == {PlayerSlot.P1, PlayerSlot.P2}
    assert arena.player_channels[PlayerSlot.P1] == {"thrust": "p1-thrust"}
    assert arena.player_channels[PlayerSlot.P2] == {}

    # Unsafe custom spawn (overlapping at origin) must be refused.
    with pytest.raises(PvpError, match="unsafe spawn separation"):
        build_pvp_arena(
            p1,
            p2,
            min_spawn_clearance_m=0.3,
            p1_spawn=SpawnTransform(dx=0.0, dy=0.0, yaw_rad=0.0),
            p2_spawn=SpawnTransform(dx=0.05, dy=0.0, yaw_rad=math.pi),
        )

    # Mismatched planets must be refused.
    earth_sled = rammer_sled(planet="earth")
    with pytest.raises(PvpError, match="same planet"):
        build_pvp_arena(earth_sled, p2)


# --- 2. Real MuJoCo kinetic ramming, joint-break attribution & match termination ------------------------------


def test_pvp_live_ramming_breaks_opponent_joint_with_accurate_attribution_and_termination():
    """P1 fires live thruster control, physically rams P2's breakable structure in MuJoCo, breaks P2's
    `crest-weld`, attributes victim=P2 / attacker=P1 with cross-player contact, and terminates with P1 winning."""
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0)  # sturdy rammer
    p2 = breakable_target(crest_threshold_n=4.0)  # fragile target crest

    cfg = PvpMatchConfig(
        match_id="ram-vs-target",
        duration_s=1.2,
        seed=42,
        min_spawn_clearance_m=0.25,
        break_loss_threshold=1,
    )
    session = PvpArenaSession(p1, p2, config=cfg)
    assert session.channels_for(PlayerSlot.P1) == ("thrust",)
    assert session.channels_for(PlayerSlot.P2) == ()

    sent_boost = False
    for upd in session:
        if not sent_boost and upd.frame.tick >= 0:
            assert session.submit_control(PlayerSlot.P1, "thrust", 1.0, seq=1) == 1.0
            sent_boost = True
        for slot, env in upd.envelopes.items():
            session.acknowledge_snapshot(slot, env.tick)

    result = session.result
    assert result is not None
    assert result.termination is PvpTerminationReason.BREAK_THRESHOLD_REACHED
    assert result.winner is PvpWinner.P1
    assert result.contacts.first_contact_tick is not None
    assert result.contacts.contact_ticks >= 1
    assert len(result.contacts.contact_pairs) >= 1
    assert result.p2.broken_joints == 1
    assert result.p2.intact_breakable_joints == 0
    assert result.p1.broken_joints == 0
    assert result.p1.breaks_inflicted == 1
    assert result.p2.breaks_inflicted == 0

    assert len(result.breaks) == 1
    bev = result.breaks[0]
    assert bev.victim is PlayerSlot.P2
    assert bev.attacker is PlayerSlot.P1
    assert bev.joint_id == "crest-weld"
    assert bev.arena_joint_id == "p2-crest-weld"
    assert bev.load_n > bev.threshold_n
    assert bev.recent_opponent_contact is True

    # V1 honesty labels & non-verdict flag on single match
    assert result.is_statistical_verdict is False
    assert PLAY_PHYSICS_LABEL in result.labels
    assert GAME_PHYSICS_SAFETY_LABEL in result.labels
    assert SINGLE_MATCH_LABEL in result.labels


# --- 3. Per-player control isolation & lag-compensation scheduling -------------------------------------------


def test_pvp_per_player_control_routing_isolation_and_lag_compensation_clamping():
    """Each player can command only their own actuators; opponent/unknown channels raise `PvpError`.
    `client_tick` schedules within `lag_comp.max_lead_s` and clamps excessive lead."""
    p1 = rammer_sled(bumper_threshold_n=250.0)
    p2 = rammer_sled(bumper_threshold_n=250.0)
    cfg = PvpMatchConfig(
        match_id="ctrl-routing",
        duration_s=0.15,
        timestep_s=0.002,
        min_spawn_clearance_m=0.5,
        lag_comp=LagCompensationConfig(max_lead_s=0.02, snapshot_ack_window=2),  # 10 ticks max lead
    )
    session = PvpArenaSession(p1, p2, config=cfg)

    # Unknown channel rejected
    with pytest.raises(PvpError, match="unknown control channel"):
        session.submit_control(PlayerSlot.P1, "nonexistent", 1.0)

    # Thruster clamps negative values to 0.0
    assert session.submit_control(PlayerSlot.P1, "thrust", -0.5, seq=1, client_tick=4) == 0.0
    # Excessive client_tick (1000) is clamped to current_tick(0) + max_lead_ticks(10) = 10
    assert session.submit_control(PlayerSlot.P2, "thrust", 0.8, seq=2, client_tick=1000) == 0.8

    result = session.run()
    assert len(result.controls) == 2
    c_p1 = next(c for c in result.controls if c.player is PlayerSlot.P1)
    c_p2 = next(c for c in result.controls if c.player is PlayerSlot.P2)
    assert (c_p1.channel, c_p1.arena_channel, c_p1.tick, c_p1.value, c_p1.lead_ticks) == (
        "thrust",
        "p1-thrust",
        4,
        0.0,
        0,
    )
    assert (c_p2.channel, c_p2.arena_channel, c_p2.tick, c_p2.value) == (
        "thrust",
        "p2-thrust",
        10,
        0.8,
    )
    assert c_p2.client_tick == 1000 and c_p2.lead_ticks == 10 - 1000


def test_pvp_cannot_command_opponent_unique_channel():
    """When P1 has actuator `thrust` and P2 has no actuators, P2 attempting to send `thrust` is explicitly refused."""
    p1 = rammer_sled(bumper_threshold_n=250.0)
    p2 = breakable_target(crest_threshold_n=10.0)
    session = PvpArenaSession(p1, p2, config=PvpMatchConfig(duration_s=0.05))
    with pytest.raises(PvpError, match="cannot command opponent channel"):
        session.submit_control(PlayerSlot.P2, "thrust", 1.0)


# --- 4. Deterministic replay hash & bit-for-bit trajectory match (V4 / H2) -----------------------------------


def test_pvp_deterministic_replay_matches_trajectory_and_replay_hash_bit_for_bit():
    """Two-sled head-on kinetic ramming with live controls replays bit-for-bit with identical
    `TrajectoryEvidence` (`MATCH`), identical break events, and identical `replay_hash`."""
    p1 = rammer_sled(bumper_threshold_n=120.0, hull_density=650.0)  # heavier sturdy sled
    p2 = rammer_sled(bumper_threshold_n=6.0, hull_density=350.0)  # lighter sled with fragile bumper

    cfg = PvpMatchConfig(
        match_id="head-on-replay",
        duration_s=1.0,
        seed=7,
        min_spawn_clearance_m=0.3,
        break_loss_threshold=1,
    )
    live = PvpArenaSession(p1, p2, config=cfg)

    sent = False
    for upd in live:
        if not sent and upd.frame.tick >= 0:
            live.submit_control(PlayerSlot.P1, "thrust", 1.0, seq=1, client_tick=5)
            live.submit_control(PlayerSlot.P2, "thrust", 0.9, seq=1, client_tick=5)
            sent = True
        for slot, env in upd.envelopes.items():
            live.acknowledge_snapshot(slot, env.tick)

    first = live.result
    assert first is not None
    assert first.trajectory is not None
    assert first.p2.broken_joints >= 1
    assert first.winner is PvpWinner.P1

    # Replay with exact recorded controls
    replayed = replay_pvp_match(p1, p2, first, config=cfg)
    assert replayed.trajectory is not None
    assert compare_trajectories(first.trajectory, replayed.trajectory) is TrajectoryComparison.MATCH
    assert replayed.replay_hash == first.replay_hash
    assert replayed.breaks == first.breaks
    assert replayed.controls == first.controls
    assert replayed.winner is first.winner
    assert replayed.termination is first.termination

    # Changing one control value produces a different trajectory & replay hash
    altered_controls = tuple(
        PvpRecordedControl(
            tick=c.tick,
            player=c.player,
            channel=c.channel,
            arena_channel=c.arena_channel,
            value=0.1 if c.player is PlayerSlot.P1 else c.value,
            seq=c.seq,
            client_tick=c.client_tick,
            lead_ticks=c.lead_ticks,
        )
        for c in first.controls
    )
    altered = PvpArenaSession(
        p1,
        p2,
        config=cfg,
        p1_spawn=first.p1.spawn,
        p2_spawn=first.p2.spawn,
        controls=altered_controls,
    ).run()
    assert altered.trajectory is not None
    assert compare_trajectories(first.trajectory, altered.trajectory) is TrajectoryComparison.MISMATCH
    assert altered.replay_hash != first.replay_hash


# --- 5. Per-player latest-frame-first flow control & reliable break delivery ----------------------------------


def test_pvp_slow_client_skips_pose_frames_without_stalling_opponent_or_dropping_breaks():
    """P1 acks every frame while P2 never acks until the end:
    - Server simulation still runs to completion without stalling P1.
    - P2's intermediate pose frames are skipped once window W=2 fills.
    - Every break event is still reliably delivered to P2 on the final flush (zero dropped breaks)."""
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0, schedule_on=True)
    p2 = breakable_target(crest_threshold_n=4.0)

    cfg = PvpMatchConfig(
        match_id="flow-ctrl",
        duration_s=1.2,
        min_spawn_clearance_m=0.25,
        frame_every_ticks=5,
        break_loss_threshold=1,
        lag_comp=LagCompensationConfig(snapshot_ack_window=2),
    )
    session = PvpArenaSession(p1, p2, config=cfg)

    p1_envelopes = []
    p2_envelopes = []
    for upd in session:
        if PlayerSlot.P1 in upd.envelopes:
            env1 = upd.envelopes[PlayerSlot.P1]
            p1_envelopes.append(env1)
            session.acknowledge_snapshot(PlayerSlot.P1, env1.tick)
        if PlayerSlot.P2 in upd.envelopes:
            # P2 intentionally does NOT acknowledge snapshots (simulating a stalled client)
            p2_envelopes.append(upd.envelopes[PlayerSlot.P2])

    res = session.result
    assert res is not None and len(res.breaks) == 1
    # P1 received all frames with 0 drops; P2 received only W=2 initial frames + final flush with drops > 0
    assert len(p1_envelopes) > len(p2_envelopes)
    assert all(e.dropped_intermediate_frames == 0 for e in p1_envelopes)
    assert p2_envelopes[-1].dropped_intermediate_frames > 0
    # Reliable break delivery: both players received the exact break event
    p1_delivered_breaks = [b for e in p1_envelopes for b in e.reliable_breaks]
    p2_delivered_breaks = [b for e in p2_envelopes for b in e.reliable_breaks]
    assert p1_delivered_breaks == list(res.breaks)
    assert p2_delivered_breaks == list(res.breaks)


# --- 6. Honest V1 reporting: single match vs multi-run win-rate series ----------------------------------------


def test_pvp_v1_honesty_refuses_single_match_win_rate_and_reports_multi_run_wilson_ci():
    """V1: n = 1 is refused by `aggregate_pvp_series` and `run_pvp_series`.
    Multi-run `run_pvp_series(n_runs=3)` returns honest win rates with 95% Wilson CIs & platform tag."""
    p1 = rammer_sled(bumper_threshold_n=250.0, hull_density=500.0, schedule_on=True)
    p2 = breakable_target(crest_threshold_n=4.0)
    base_cfg = PvpMatchConfig(
        duration_s=1.2,
        min_spawn_clearance_m=0.25,
        break_loss_threshold=1,
    )

    with pytest.raises(PvpError, match="V1"):
        run_pvp_series(p1, p2, series_id="too-small", n_runs=1, base_config=base_cfg)

    single = PvpArenaSession(p1, p2, config=base_cfg).run()
    with pytest.raises(PvpError, match="V1"):
        aggregate_pvp_series("single-refused", [single])

    # Run 3 matches across valid friction samples inside Moon's data/bodies ground_friction distribution [0.4142, 0.9004]
    frictions = (0.45, 0.65, 0.85)
    report, matches = run_pvp_series(
        p1,
        p2,
        series_id="moon-ram-series",
        n_runs=3,
        base_config=base_cfg,
        ground_frictions=frictions,
    )
    assert len(matches) == 3
    assert report.n_runs == 3
    assert report.p1_wins == 3
    assert report.p2_wins == 0
    assert report.draws == 0
    assert report.undetermined_runs == 0
    assert report.p1_rate.win_rate == pytest.approx(1.0)
    assert report.p1_rate.ci_low is not None and report.p1_rate.ci_high is not None
    # Wilson 95% CI for 3/3 is strictly below 1.0 on the lower bound (~0.4385) — never overconfident 1.0..1.0
    assert 0.35 < report.p1_rate.ci_low < 0.60
    assert report.p1_rate.ci_high == pytest.approx(1.0)
    assert report.p2_rate.win_rate == pytest.approx(0.0)
    assert report.p2_rate.ci_low == pytest.approx(0.0)
    assert report.p2_rate.ci_high is not None and 0.40 < report.p2_rate.ci_high < 0.65
    assert report.p2_mean_breaks_taken == pytest.approx(1.0)
    assert report.p1_mean_breaks_taken == pytest.approx(0.0)
    assert report.platform == matches[0].platform
    assert SERIES_WILSON_CI_LABEL in report.labels
    assert SERIES_PLATFORM_LABEL in report.labels
    assert GAME_PHYSICS_SAFETY_LABEL in report.labels
