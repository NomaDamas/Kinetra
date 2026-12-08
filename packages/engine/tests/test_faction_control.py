"""CB-06b (#324): Faction control, manual piloting, spectator view, pause/resume, and control authority transfer tests.

    uv run pytest packages/engine/tests/test_faction_control.py -q

Safety line: Game-level kinetic/ramming/structural-break combat ONLY. No explosives, no propellant
chemistry, no warheads/fuzes, no real weapon guidance, no auto-tracking / auto-aim.
"""

from __future__ import annotations

import math
import threading

import pytest
from gltf_samples import catalog_material, library_part

from kinetra_core import Project, TrajectoryComparison, check_placement, compare_trajectories
from kinetra_engine.pvp.factions import (
    AIM_PREVIEW_SINGLE_RUN_LABEL,
    MANUAL_PILOTING_SINGLE_RUN_LABEL,
    NO_GUIDANCE_SAFETY_LABEL,
    AuthorityTransferReason,
    ControlMode,
    FactionControlConfig,
    FactionControlError,
    FactionControlErrorCode,
    FactionController,
    MatchPauseState,
    ParticipantRole,
    SpectatorCameraMode,
    preview_manual_aim,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpControlInput,
    PvpMatchConfig,
)
from kinetra_engine.pvp.session import PvpArenaSession

SRC = {"ref": "CB-06b faction control test fixture: value chosen by test", "locator": "test_faction_control.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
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


def dual_thruster_sled(
    *,
    planet: str = "moon",
    left_channel: str = "thrust-left",
    right_channel: str = "thrust-right",
    bumper_threshold_n: float | None = 12.0,
    schedule_on: bool = False,
) -> Project:
    """Two-thruster kinetic rammer sled with distinct actuator channels for channel-delegation tests."""
    hull = _box_part(
        "hull",
        (0.30, 0.24, 0.12),
        (0.0, 0.0, 0.06),
        [
            _snap("front", "face", (0.15, 0.0, 0.06), FACE_PLUS_X),
            _snap("rear-l", "face", (-0.15, 0.06, 0.06), EXHAUST_AFT),
            _snap("rear-r", "face", (-0.15, -0.06, 0.06), EXHAUST_AFT),
        ],
    )
    bumper = _box_part(
        "bumper",
        (0.06, 0.24, 0.10),
        (0.0, 0.0, 0.0),
        [_snap("mount", "face", (-0.03, 0.0, 0.0), FACE_MINUS_X)],
    )
    thruster_part = library_part("thruster-vacco-48003040").model_dump(mode="json")
    jet_x = -0.15 - MZ

    entries = []
    if schedule_on:
        entries.append(
            {
                "type": "actuate",
                "id": "auto-boost-l",
                "actuator": left_channel,
                "start": 0.0,
                "end": 1.0,
                "command": 1.0,
                "badge": "declared",
                "source": SRC,
            }
        )
        entries.append(
            {
                "type": "actuate",
                "id": "auto-boost-r",
                "actuator": right_channel,
                "start": 0.0,
                "end": 1.0,
                "command": 1.0,
                "badge": "declared",
                "source": SRC,
            }
        )

    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("sled-hull", density=400.0, friction=0.02),
                    _material("sled-bumper", density=400.0, friction=0.02),
                    catalog_material("steel-a36").model_dump(mode="json"),
                ],
                "parts": [hull, bumper, thruster_part],
                "instances": [
                    _inst("hull", "hull", "sled-hull", (0.0, 0.0, 0.0)),
                    _inst("bumper", "bumper", "sled-bumper", (0.18, 0.0, 0.06)),
                    _inst("jet-l", "thruster-vacco-48003040", "steel-a36", (jet_x, 0.06, 0.06), EXHAUST_AFT),
                    _inst("jet-r", "thruster-vacco-48003040", "steel-a36", (jet_x, -0.06, 0.06), EXHAUST_AFT),
                ],
                "joints": [
                    _fixed("bumper-weld", ("hull", "front"), ("bumper", "mount"), bumper_threshold_n),
                    _fixed("jet-l-weld", ("hull", "rear-l"), ("jet-l", "mount"), None),
                    _fixed("jet-r-weld", ("hull", "rear-r"), ("jet-r", "mount"), None),
                ],
                "actuators": [
                    {"id": left_channel, "kind": "thruster", "instance": "jet-l"},
                    {"id": right_channel, "kind": "thruster", "instance": "jet-r"},
                ],
                "schedule": {"entries": entries},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _make_session(
    *,
    p1_sched: bool = False,
    p2_sched: bool = True,
    p1_channels: tuple[str, str] = ("p1-left", "p1-right"),
    p2_channels: tuple[str, str] = ("p2-left", "p2-right"),
    duration_s: float = 0.25,
    bumper_threshold_n: float | None = 12.0,
    seed: int = 42,
) -> PvpArenaSession:
    p1 = dual_thruster_sled(
        left_channel=p1_channels[0],
        right_channel=p1_channels[1],
        bumper_threshold_n=bumper_threshold_n,
        schedule_on=p1_sched,
    )
    p2 = dual_thruster_sled(
        left_channel=p2_channels[0],
        right_channel=p2_channels[1],
        bumper_threshold_n=bumper_threshold_n,
        schedule_on=p2_sched,
    )
    cfg = PvpMatchConfig(
        match_id="cb06b-match",
        duration_s=duration_s,
        seed=seed,
        spawn_distance_m=1.2,
    )
    return PvpArenaSession(p1, p2, config=cfg)


# --- 1. Team assignment & role isolation ---------------------------------------------------------------------


def test_team_assignment_capacity_and_role_isolation():
    session = _make_session()
    ctrl = FactionController(
        session,
        config=FactionControlConfig(
            max_pilots_per_faction=2,
            max_spectators=2,
            p1_mode=ControlMode.MANUAL,
            p2_mode=ControlMode.MANUAL,
        ),
    )

    p1_lead = ctrl.assign_participant("alice", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)
    p1_co = ctrl.assign_participant(
        "bob",
        role=ParticipantRole.COPILOT,
        faction=PlayerSlot.P1,
        delegated_channels=("p1-right",),
    )
    p2_lead = ctrl.assign_participant("carol", role=ParticipantRole.PILOT, faction=PlayerSlot.P2)
    spec = ctrl.assign_participant("dave", role=ParticipantRole.SPECTATOR)

    assert p1_lead.faction is PlayerSlot.P1 and p1_lead.is_host
    assert p1_co.delegated_channels == ("p1-right",)
    assert p2_lead.faction is PlayerSlot.P2
    assert spec.role is ParticipantRole.SPECTATOR and spec.faction is None

    assert ctrl.primary_pilot(PlayerSlot.P1) == "alice"
    assert ctrl.primary_pilot(PlayerSlot.P2) == "carol"
    assert ctrl.channels_for_participant("alice") == ("p1-left",)
    assert ctrl.channels_for_participant("bob") == ("p1-right",)
    assert ctrl.channels_for_participant("carol") == ("p2-left", "p2-right")
    assert ctrl.channels_for_participant("dave") == ()

    # Duplicate participant rejected
    with pytest.raises(FactionControlError) as exc_dup:
        ctrl.assign_participant("alice", role=ParticipantRole.SPECTATOR)
    assert exc_dup.value.code is FactionControlErrorCode.DUPLICATE_PARTICIPANT

    # Faction capacity limit enforced
    with pytest.raises(FactionControlError) as exc_cap:
        ctrl.assign_participant("eve", role=ParticipantRole.COPILOT, faction=PlayerSlot.P1)
    assert exc_cap.value.code is FactionControlErrorCode.FACTION_CAPACITY_EXCEEDED

    # Spectator cannot be assigned to a faction or delegated channels
    with pytest.raises(FactionControlError) as exc_sf:
        ctrl.assign_participant("frank", role=ParticipantRole.SPECTATOR, faction=PlayerSlot.P1)
    assert exc_sf.value.code is FactionControlErrorCode.INVALID_SPECTATOR_VIEW

    with pytest.raises(FactionControlError) as exc_sc:
        ctrl.assign_participant("frank", role=ParticipantRole.SPECTATOR, delegated_channels=("p1-left",))
    assert exc_sc.value.code is FactionControlErrorCode.SPECTATOR_CANNOT_CONTROL

    # Spectator capacity enforced
    ctrl.assign_participant("spec-2", role=ParticipantRole.SPECTATOR)
    with pytest.raises(FactionControlError) as exc_scap:
        ctrl.assign_participant("spec-3", role=ParticipantRole.SPECTATOR)
    assert exc_scap.value.code is FactionControlErrorCode.SPECTATOR_CAPACITY_EXCEEDED


# --- 2. Per-player control channels, manual vs schedule, and safety line ------------------------------------


def test_per_player_control_channel_routing_and_isolation():
    session = _make_session(p1_sched=False, p2_sched=True, duration_s=0.15)
    ctrl = FactionController(
        session,
        config=FactionControlConfig(p1_mode=ControlMode.MANUAL, p2_mode=ControlMode.SCHEDULE),
    )

    ctrl.assign_participant("p1-pilot", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)
    ctrl.assign_participant(
        "p1-copilot",
        role=ParticipantRole.COPILOT,
        faction=PlayerSlot.P1,
        delegated_channels=("p1-right",),
    )
    ctrl.assign_participant("p2-pilot", role=ParticipantRole.PILOT, faction=PlayerSlot.P2)
    ctrl.assign_participant("observer", role=ParticipantRole.SPECTATOR)

    # Primary pilot drives un-delegated channel; co-pilot drives delegated channel
    assert ctrl.submit_manual_control("p1-pilot", "p1-left", 0.85, seq=1) == pytest.approx(0.85)
    assert ctrl.submit_manual_control("p1-copilot", "p1-right", 0.75, seq=1) == pytest.approx(0.75)

    # Primary pilot cannot stomp on co-pilot's delegated channel without revoking/transferring it
    with pytest.raises(FactionControlError) as exc_unauth:
        ctrl.submit_manual_control("p1-pilot", "p1-right", 0.5, seq=2)
    assert exc_unauth.value.code is FactionControlErrorCode.UNAUTHORIZED_PILOT

    # Co-pilot cannot command primary pilot's channel
    with pytest.raises(FactionControlError) as exc_co:
        ctrl.submit_manual_control("p1-copilot", "p1-left", 0.5, seq=2)
    assert exc_co.value.code is FactionControlErrorCode.UNAUTHORIZED_PILOT

    # Cross-faction command is rejected
    with pytest.raises(FactionControlError) as exc_cross:
        ctrl.submit_manual_control("p1-pilot", "p2-left", 1.0, seq=2)
    assert exc_cross.value.code is FactionControlErrorCode.CROSS_FACTION_FORBIDDEN

    # Spectator cannot send controls
    with pytest.raises(FactionControlError) as exc_spec:
        ctrl.submit_manual_control("observer", "p1-left", 1.0)
    assert exc_spec.value.code is FactionControlErrorCode.SPECTATOR_CANNOT_CONTROL

    # Schedule-only faction (P2) rejects manual control
    with pytest.raises(FactionControlError) as exc_sched:
        ctrl.submit_manual_control("p2-pilot", "p2-left", 1.0, seq=1)
    assert exc_sched.value.code is FactionControlErrorCode.SCHEDULE_ONLY_FACTION

    # Stale sequence number rejected
    with pytest.raises(FactionControlError) as exc_seq:
        ctrl.submit_manual_control("p1-pilot", "p1-left", 0.2, seq=1)
    assert exc_seq.value.code is FactionControlErrorCode.STALE_SEQUENCE

    # Channel disable lock blocks inputs until re-enabled
    ctrl.set_channel_enabled("p1-pilot", PlayerSlot.P1, "p1-left", enabled=False)
    with pytest.raises(FactionControlError) as exc_dis:
        ctrl.submit_manual_control("p1-pilot", "p1-left", 0.3, seq=2)
    assert exc_dis.value.code is FactionControlErrorCode.CHANNEL_DISABLED
    ctrl.set_channel_enabled("p1-pilot", PlayerSlot.P1, "p1-left", enabled=True)
    assert ctrl.submit_manual_control("p1-pilot", "p1-left", 1.0, seq=2) == pytest.approx(1.0)

    # Run match: P1 manual + P2 schedule both execute cleanly
    result, summary = ctrl.run()
    assert result.is_statistical_verdict is False
    assert summary.is_statistical_verdict is False
    assert summary.any_manual_control is True
    assert summary.p1_manual_commands == 3
    assert summary.p2_manual_commands == 0
    assert MANUAL_PILOTING_SINGLE_RUN_LABEL in summary.labels
    assert PLAY_PHYSICS_LABEL in summary.labels
    assert GAME_PHYSICS_SAFETY_LABEL in summary.labels
    assert NO_GUIDANCE_SAFETY_LABEL in summary.labels
    assert len(result.controls) == 3


def test_safety_line_forbids_guidance_and_projectile_control():
    session = _make_session(p1_sched=False, p2_sched=True, duration_s=0.1)
    ctrl = FactionController(session, config=FactionControlConfig(p1_mode=ControlMode.MANUAL))
    ctrl.assign_participant("pilot-1", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)

    # Auto-aim / guidance / warhead terms blocked immediately
    for forbidden in ("auto_aim", "homing_seeker", "warhead_trigger", "target_lock"):
        with pytest.raises(FactionControlError) as exc:
            ctrl.submit_manual_control("pilot-1", forbidden, 1.0)
        assert exc.value.code is FactionControlErrorCode.SAFETY_VIOLATION

    # Free projectile / shell targets cannot receive manual control inputs
    for proj_target in ("fired-projectile-1", "kinetic-shell-0"):
        with pytest.raises(FactionControlError) as exc:
            ctrl.submit_manual_control("pilot-1", proj_target, 1.0)
        assert exc.value.code is FactionControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN

    # Detached / broken body tracked at runtime also rejects control input
    ctrl._detached_bodies.add("p1-bumper")
    with pytest.raises(FactionControlError) as exc_det:
        ctrl.submit_manual_control("pilot-1", "bumper", 1.0)
    assert exc_det.value.code is FactionControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN


# --- 3. Spectator view (read-only camera projections + V4 invariance) ---------------------------------------


def test_spectator_view_projections_are_read_only_and_v4_invariant():
    # Run identical baseline without spectators vs with active spectator switching cameras every tick
    sess_base = _make_session(p1_sched=True, p2_sched=True, duration_s=0.15, seed=7)
    res_base = sess_base.run()

    sess_spec = _make_session(p1_sched=True, p2_sched=True, duration_s=0.15, seed=7)
    ctrl = FactionController(
        sess_spec,
        config=FactionControlConfig(p1_mode=ControlMode.SCHEDULE, p2_mode=ControlMode.SCHEDULE),
    )
    ctrl.assign_participant("cam-1", role=ParticipantRole.SPECTATOR)
    ctrl.assign_participant("cam-2", role=ParticipantRole.SPECTATOR)
    ctrl.set_spectator_camera("cam-1", mode=SpectatorCameraMode.FOLLOW_P1)
    ctrl.set_spectator_camera(
        "cam-2",
        mode=SpectatorCameraMode.FREE,
        position=(0.0, -3.0, 1.5),
        look_at=(0.0, 0.0, 0.1),
    )

    views_p1 = []
    views_free = []
    for idx, update in enumerate(ctrl.iter_ticks()):
        if idx == 1:
            ctrl.set_spectator_camera("cam-1", mode=SpectatorCameraMode.FOLLOW_P2)
        views_p1.append(ctrl.spectator_view("cam-1", update=update))
        views_free.append(ctrl.spectator_view("cam-2", update=update))

    assert sess_spec.result is not None
    # V4 guarantee: spectator cameras never alter simulation trajectory
    assert res_base.trajectory is not None and sess_spec.result.trajectory is not None
    assert compare_trajectories(res_base.trajectory, sess_spec.result.trajectory) is TrajectoryComparison.MATCH
    assert res_base.replay_hash == sess_spec.result.replay_hash

    # FOLLOW_P1 on tick 0 contains only P1 bodies; FOLLOW_P2 on tick 1 contains only P2 bodies
    assert views_p1[0].is_read_only is True
    assert views_p1[0].is_statistical_verdict is False
    assert views_p1[0].bodies and all(b.faction is PlayerSlot.P1 for b in views_p1[0].bodies)
    assert views_p1[1].bodies and all(b.faction is PlayerSlot.P2 for b in views_p1[1].bodies)

    # FREE/OVERVIEW contains both factions' bodies
    free_factions = {b.faction for b in views_free[0].bodies}
    assert free_factions == {PlayerSlot.P1, PlayerSlot.P2}
    assert views_free[0].camera.position == (0.0, -3.0, 1.5)
    assert views_free[0].spectator_count == 2

    # Non-spectator cannot call spectator_view
    sess_other = _make_session(duration_s=0.05)
    ctrl2 = FactionController(sess_other)
    ctrl2.assign_participant("pilot", role=ParticipantRole.PILOT, faction=PlayerSlot.P1)
    with pytest.raises(FactionControlError) as exc_ns:
        ctrl2.spectator_view("pilot")
    assert exc_ns.value.code is FactionControlErrorCode.INVALID_SPECTATOR_VIEW


# --- 4. Match pause / resume (determinism, control lock, audit log, thread barrier) ------------------------


def test_match_pause_resume_preserves_determinism_and_blocks_controls():
    fake_now = [100.0]

    def clock() -> float:
        return fake_now[0]

    # Reference unpaused run
    sess_ref = _make_session(p1_sched=True, p2_sched=True, duration_s=0.12, seed=99)
    res_ref = sess_ref.run()

    # Controlled run paused mid-match from another thread and resumed
    sess_paused = _make_session(p1_sched=True, p2_sched=True, duration_s=0.12, seed=99)
    ctrl = FactionController(
        sess_paused,
        config=FactionControlConfig(p1_mode=ControlMode.HYBRID, p2_mode=ControlMode.SCHEDULE, max_pause_count=2),
        clock=clock,
    )
    ctrl.assign_participant("host", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)
    ctrl.assign_participant("watcher", role=ParticipantRole.SPECTATOR)

    # Spectator cannot pause
    with pytest.raises(FactionControlError) as exc_sp:
        ctrl.pause_match("watcher")
    assert exc_sp.value.code is FactionControlErrorCode.UNAUTHORIZED_PILOT

    # Resume while running fails
    with pytest.raises(FactionControlError) as exc_nr:
        ctrl.resume_match("host")
    assert exc_nr.value.code is FactionControlErrorCode.MATCH_NOT_PAUSED

    paused_entered = threading.Event()
    resume_done = threading.Event()

    def _on_tick(update) -> None:
        if update.frame.tick == 0:
            ev = ctrl.pause_match("host", reason="tactical_check")
            assert ev.action == "pause"
            assert ctrl.pause_state is MatchPauseState.PAUSED
            # Controls are blocked while paused
            with pytest.raises(FactionControlError) as exc_p:
                ctrl.submit_manual_control("host", "p1-left", 0.5)
            assert exc_p.value.code is FactionControlErrorCode.MATCH_PAUSED
            # Double pause fails
            with pytest.raises(FactionControlError) as exc_dp:
                ctrl.pause_match("host")
            assert exc_dp.value.code is FactionControlErrorCode.MATCH_ALREADY_PAUSED
            # Spectator view reflects paused status
            view = ctrl.spectator_view("watcher", update=update)
            assert view.pause_state is MatchPauseState.PAUSED
            paused_entered.set()

    def _resumer() -> None:
        assert paused_entered.wait(timeout=5.0)
        fake_now[0] = 104.25
        rev = ctrl.resume_match("host", reason="ready")
        assert rev.action == "resume"
        assert rev.paused_duration_s == pytest.approx(4.25)
        resume_done.set()

    t = threading.Thread(target=_resumer, daemon=True)
    t.start()
    res_paused, summary = ctrl.run(on_tick=_on_tick)
    t.join(timeout=5.0)
    assert resume_done.is_set()

    # Deterministic V4 match: pausing between ticks yields bit-for-bit identical trajectory
    assert res_ref.trajectory is not None and res_paused.trajectory is not None
    assert compare_trajectories(res_ref.trajectory, res_paused.trajectory) is TrajectoryComparison.MATCH
    assert res_ref.replay_hash == res_paused.replay_hash

    assert ctrl.pause_state is MatchPauseState.FINALIZED
    assert len(summary.pause_events) == 2
    assert summary.total_paused_s == pytest.approx(4.25)

    # After match finalization, further pause/control mutations fail cleanly
    with pytest.raises(FactionControlError) as exc_fin:
        ctrl.pause_match("host")
    assert exc_fin.value.code is FactionControlErrorCode.MATCH_FINALIZED


# --- 5. Control authority transfer, co-pilot promotion, disconnect fallback, mode switch ---------------------


def test_control_authority_transfer_and_disconnect_handoff():
    session = _make_session(p1_sched=False, p2_sched=False, duration_s=0.1)
    ctrl = FactionController(
        session,
        config=FactionControlConfig(p1_mode=ControlMode.MANUAL, p2_mode=ControlMode.MANUAL),
    )

    ctrl.assign_participant("host", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)
    ctrl.assign_participant(
        "wingman",
        role=ParticipantRole.COPILOT,
        faction=PlayerSlot.P1,
        delegated_channels=("p1-right",),
    )
    ctrl.assign_participant("rival", role=ParticipantRole.PILOT, faction=PlayerSlot.P2)
    ctrl.assign_participant("bench-spec", role=ParticipantRole.SPECTATOR)

    # Cross-faction transfer is strictly forbidden even by host
    with pytest.raises(FactionControlError) as exc_cf:
        ctrl.transfer_authority(PlayerSlot.P1, to_participant_id="rival", initiated_by="host")
    assert exc_cf.value.code is FactionControlErrorCode.CROSS_FACTION_FORBIDDEN

    # Unauthorized non-host co-pilot cannot seize primary authority
    with pytest.raises(FactionControlError) as exc_unauth:
        ctrl.transfer_authority(PlayerSlot.P1, to_participant_id="wingman", initiated_by="wingman")
    assert exc_unauth.value.code is FactionControlErrorCode.TRANSFER_FORBIDDEN

    # Voluntary primary-pilot handoff from host -> wingman
    tr1 = ctrl.transfer_authority(
        PlayerSlot.P1,
        to_participant_id="wingman",
        initiated_by="host",
        reason=AuthorityTransferReason.VOLUNTARY_HANDOFF,
    )
    assert tr1.previous_controller_id == "host"
    assert tr1.new_controller_id == "wingman"
    assert ctrl.primary_pilot(PlayerSlot.P1) == "wingman"
    assert ctrl.participant("wingman").role is ParticipantRole.PILOT

    # Now wingman controls p1-left, whereas host (no longer primary) cannot
    assert ctrl.submit_manual_control("wingman", "p1-left", 0.6, seq=1) == pytest.approx(0.6)
    with pytest.raises(FactionControlError) as exc_old:
        ctrl.submit_manual_control("host", "p1-left", 0.2, seq=1)
    assert exc_old.value.code is FactionControlErrorCode.UNAUTHORIZED_PILOT

    # Host promotes spectator onto P2 with channel-scoped delegation
    tr2 = ctrl.transfer_authority(
        PlayerSlot.P2,
        to_participant_id="bench-spec",
        initiated_by="host",
        reason=AuthorityTransferReason.HOST_REASSIGNMENT,
        channels=("p2-right",),
        promote_spectator=True,
    )
    assert tr2.channels == ("p2-right",)
    assert ctrl.participant("bench-spec").faction is PlayerSlot.P2
    assert ctrl.participant("bench-spec").role is ParticipantRole.COPILOT
    assert ctrl.submit_manual_control("bench-spec", "p2-right", 0.9, seq=1) == pytest.approx(0.9)

    # Disconnect of P2's primary pilot ("rival") automatically promotes "bench-spec" to P2 primary pilot
    ctrl.remove_participant("rival")
    assert ctrl.primary_pilot(PlayerSlot.P2) == "bench-spec"
    assert ctrl.participant("bench-spec").role is ParticipantRole.PILOT
    assert ctrl.submit_manual_control("bench-spec", "p2-left", 0.4, seq=2) == pytest.approx(0.4)

    # Mode switch: P2 switches to SCHEDULE -> manual inputs now rejected
    tr_mode = ctrl.set_faction_control_mode(PlayerSlot.P2, ControlMode.SCHEDULE, initiated_by="host")
    assert tr_mode.previous_mode is ControlMode.MANUAL
    assert tr_mode.new_mode is ControlMode.SCHEDULE
    with pytest.raises(FactionControlError) as exc_sm:
        ctrl.submit_manual_control("bench-spec", "p2-left", 0.1, seq=3)
    assert exc_sm.value.code is FactionControlErrorCode.SCHEDULE_ONLY_FACTION

    _, summary = ctrl.run()
    assert len(summary.authority_transfers) == 4
    assert summary.audit_hash.startswith("sha256:")


# --- 6. Single-run deterministic aim preview (V1 "1회 실행" disclosure) -------------------------------------


def test_manual_aim_preview_is_deterministic_and_labeled_single_run():
    p1 = dual_thruster_sled(left_channel="l", right_channel="r", schedule_on=False)
    p2 = dual_thruster_sled(left_channel="l", right_channel="r", schedule_on=False)

    plan = [
        PvpControlInput(player=PlayerSlot.P1, channel="l", value=1.0, client_tick=1),
        PvpControlInput(player=PlayerSlot.P1, channel="r", value=1.0, client_tick=1),
    ]
    cfg = PvpMatchConfig(match_id="preview-check", duration_s=0.1, seed=11, spawn_distance_m=1.4)

    prev_a = preview_manual_aim(p1, p2, faction=PlayerSlot.P1, planned_controls=plan, config=cfg)
    prev_b = preview_manual_aim(p1, p2, faction=PlayerSlot.P1, planned_controls=plan, config=cfg)

    assert prev_a.is_single_run is True
    assert prev_a.is_statistical_verdict is False
    assert AIM_PREVIEW_SINGLE_RUN_LABEL in prev_a.labels
    assert NO_GUIDANCE_SAFETY_LABEL in prev_a.labels
    assert prev_a.root_positions == prev_b.root_positions
    assert len(prev_a.root_positions) >= 2
    # Thruster firing along +X moves P1's root forward relative to tick 0
    assert prev_a.root_positions[-1][0] > prev_a.root_positions[0][0]

    # Preview rejects controls targeting the opponent faction
    bad_plan = [PvpControlInput(player=PlayerSlot.P2, channel="l", value=1.0, client_tick=1)]
    with pytest.raises(FactionControlError) as exc_bad:
        preview_manual_aim(p1, p2, faction=PlayerSlot.P1, planned_controls=bad_plan, config=cfg)
    assert exc_bad.value.code is FactionControlErrorCode.CROSS_FACTION_FORBIDDEN
