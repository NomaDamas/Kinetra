"""CB-06c (#326): Faction control — manual piloting, pre-scheduled command queue, conflict resolution, and replay bindings.

    uv run pytest packages/engine/tests/test_schedule_control.py -q
    uv run pytest packages/engine -q -k sides

Safety line (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break combat ONLY.
No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance, no auto-tracking / auto-aim.
"""

from __future__ import annotations

import math

import pytest
from gltf_samples import catalog_material, library_part

from kinetra_core import (
    ControlSchedule,
    Project,
    TrajectoryComparison,
    check_placement,
    compare_trajectories,
)
from kinetra_engine.pvp.factions import (
    ControlMode,
    FactionControlConfig,
    FactionController,
    ParticipantRole,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpControlInput,
    PvpMatchConfig,
)
from kinetra_engine.pvp.scheduling import (
    AIM_PREVIEW_SINGLE_RUN_LABEL,
    MANUAL_PILOTING_SINGLE_RUN_LABEL,
    NO_GUIDANCE_SAFETY_LABEL,
    SCHEDULE_ONLY_DUEL_LABEL,
    SINGLE_RUN_PREVIEW_TAG,
    CommandSource,
    ConflictPolicy,
    ConflictWinner,
    ScheduleControlConfig,
    ScheduleControlError,
    ScheduleControlErrorCode,
    ScheduleController,
    ScheduledActionKind,
    ScheduledCommand,
    ScheduleReplayBinding,
    preview_scheduled_aim,
    replay_scheduled_match,
)
from kinetra_engine.pvp.session import PvpArenaSession

SRC = {"ref": "CB-06c schedule control test fixture: value chosen by test", "locator": "test_schedule_control.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S = math.sqrt(0.5)
EXHAUST_AFT = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
FACE_PLUS_X = {"x": 0.0, "y": S, "z": 0.0, "w": S}
FACE_MINUS_X = {"x": 0.0, "y": -S, "z": 0.0, "w": S}
MZ = 0.04729059031466532
SEP_LEN = 0.04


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


def _inst(
    iid: str,
    part: str,
    mat: str | None,
    at: tuple[float, float, float],
    ori: dict = IDENT,
    params: list[dict] | None = None,
) -> dict:
    d: dict = {
        "id": iid,
        "part": part,
        "pose": {"badge": "declared", "source": SRC, "position": dict(zip("xyz", at)), "orientation": ori},
    }
    if mat is not None:
        d["material"] = mat
    if params is not None:
        d["parameters"] = params
    return d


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
    left_channel: str = "thrust-l",
    right_channel: str = "thrust-r",
    bumper_threshold_n: float | None = 15.0,
    schedule_entries: list[dict] | None = None,
) -> Project:
    """Two-thruster kinetic rammer sled standing on the ground with configurable schedule entries."""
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
                "schedule": {"entries": list(schedule_entries or [])},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def kinetic_launcher_rig(
    *,
    planet: str = "moon",
    launcher_channel: str = "drive-jet",
    payload_thruster_channel: str | None = None,
    separate_at_s: float | None = None,
    separation_impulse_ns: float = 2.0,
) -> Project:
    """Kinetic launcher base + separator + detachable payload dart (pure impulse separation, no explosives).

    If `payload_thruster_channel` is set, mounts a thruster on the detachable dart body so tests can
    verify that once separated into a free projectile, NO manual or scheduled control input can enter it.
    """
    base = _box_part(
        "base",
        (0.24, 0.20, 0.12),
        (0.0, 0.0, 0.06),
        [
            _snap("front", "surface", (0.12, 0.0, 0.06), FACE_PLUS_X),
            _snap("rear", "face", (-0.12, 0.0, 0.06), EXHAUST_AFT),
        ],
    )
    dart_snaps = [_snap("tail", "surface", (-0.06, 0.0, 0.0), FACE_MINUS_X)]
    if payload_thruster_channel is not None:
        dart_snaps.append(_snap("dart-rear", "face", (0.06, 0.0, 0.0), FACE_PLUS_X))
    dart = _box_part(
        "dart",
        (0.12, 0.10, 0.10),
        (0.0, 0.0, 0.0),
        dart_snaps,
    )
    sep_part = library_part("separator").model_dump(mode="json")
    thruster_part = library_part("thruster-vacco-48003040").model_dump(mode="json")

    # Separator local +Z points along +X when rotated with FACE_PLUS_X:
    # face_a at z = -SEP_LEN/2 -> x = 0.12, center at x = 0.12 + SEP_LEN/2 = 0.14, face_b at x = 0.16.
    sep_x = 0.12 + 0.5 * SEP_LEN
    dart_x = 0.12 + SEP_LEN + 0.06
    jet_x = -0.12 - MZ

    instances = [
        _inst("base", "base", "rig-mat", (0.0, 0.0, 0.0)),
        _inst(
            "launcher-sep",
            "separator",
            None,
            (sep_x, 0.0, 0.06),
            FACE_MINUS_X,
            params=[
                {"name": "mass", **_q(0.4, "kg")},
                {"name": "separation_impulse", **_q(separation_impulse_ns, "N*s")},
            ],
        ),
        _inst("dart", "dart", "dart-mat", (dart_x, 0.0, 0.06)),
        _inst("base-jet", "thruster-vacco-48003040", "steel-a36", (jet_x, 0.0, 0.06), EXHAUST_AFT),
    ]
    joints = [
        _fixed("sep-a", ("base", "front"), ("launcher-sep", "face_a")),
        _fixed("sep-b", ("launcher-sep", "face_b"), ("dart", "tail")),
        _fixed("jet-weld", ("base", "rear"), ("base-jet", "mount")),
    ]
    actuators = [{"id": launcher_channel, "kind": "thruster", "instance": "base-jet"}]

    if payload_thruster_channel is not None:
        dart_jet_x = dart_x + 0.06 + MZ
        instances.append(
            _inst("dart-jet", "thruster-vacco-48003040", "steel-a36", (dart_jet_x, 0.0, 0.06), FACE_PLUS_X)
        )
        joints.append(_fixed("dart-jet-weld", ("dart", "dart-rear"), ("dart-jet", "mount")))
        actuators.append({"id": payload_thruster_channel, "kind": "thruster", "instance": "dart-jet"})

    entries = []
    if separate_at_s is not None:
        entries.append(
            {
                "type": "separate",
                "id": "fire-dart",
                "separator": "launcher-sep",
                "at": separate_at_s,
                "badge": "declared",
                "source": SRC,
            }
        )

    proj = Project.model_validate(
        {
            "design": {
                "materials": [
                    _material("rig-mat", density=500.0, friction=0.05),
                    _material("dart-mat", density=400.0, friction=0.02),
                    catalog_material("steel-a36").model_dump(mode="json"),
                ],
                "parts": [base, dart, sep_part, thruster_part],
                "instances": instances,
                "joints": joints,
                "actuators": actuators,
                "schedule": {"entries": entries},
            },
            "world": {"planet": planet},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def _actuate_entry(eid: str, actuator: str, start: float, end: float, command: float) -> dict:
    return {
        "type": "actuate",
        "id": eid,
        "actuator": actuator,
        "start": start,
        "end": end,
        "command": command,
        "badge": "declared",
        "source": SRC,
    }


# --- 1. Manual vs Saved Schedule AND Both-Sides Saved Schedule (DoD #1, `-k sides`) -------------------------


def test_both_sides_manual_vs_schedule_and_dual_schedule_duel():
    # (A) One faction (P1) manual piloting vs opponent (P2) saved DesignSpec control schedule
    p1_manual = dual_thruster_sled(left_channel="p1-l", right_channel="p1-r", schedule_entries=[])
    p2_saved = dual_thruster_sled(
        left_channel="p2-l",
        right_channel="p2-r",
        schedule_entries=[
            _actuate_entry("p2-burn-l", "p2-l", 0.0, 0.2, 1.0),
            _actuate_entry("p2-burn-r", "p2-r", 0.0, 0.2, 1.0),
        ],
    )
    cfg = PvpMatchConfig(match_id="cb06c-sides-mixed", duration_s=0.14, seed=10, spawn_distance_m=1.4)
    session_mixed = PvpArenaSession(p1_manual, p2_saved, config=cfg)
    ctrl_mixed = ScheduleController(
        session_mixed,
        config=ScheduleControlConfig(p1_mode=ControlMode.MANUAL, p2_mode=ControlMode.SCHEDULE),
    )

    # P1 (MANUAL) cannot enqueue pre-scheduled commands; P2 (SCHEDULE) cannot receive manual overrides
    with pytest.raises(ScheduleControlError) as exc_m:
        ctrl_mixed.enqueue_actuate(
            command_id="bad-p1-sched",
            faction=PlayerSlot.P1,
            channel="p1-l",
            start_s=0.0,
            end_s=0.1,
            value=1.0,
        )
    assert exc_m.value.code is ScheduleControlErrorCode.MANUAL_ONLY_FACTION

    with pytest.raises(ScheduleControlError) as exc_s:
        ctrl_mixed.submit_manual_override(PlayerSlot.P2, "p2-l", 0.5)
    assert exc_s.value.code is ScheduleControlErrorCode.SCHEDULE_ONLY_FACTION

    # Track both sides' root X positions to confirm BOTH sides move under their distinct controllers
    p1_root = next(b.id for b in session_mixed.arena.tree.bodies if b.parent is None and session_mixed.arena.body_owner[b.id] is PlayerSlot.P1)
    p2_root = next(b.id for b in session_mixed.arena.tree.bodies if b.parent is None and session_mixed.arena.body_owner[b.id] is PlayerSlot.P2)
    p1_xs: list[float] = []
    p2_xs: list[float] = []

    def _on_tick(update) -> None:
        for pose in update.frame.poses:
            if pose.body == p1_root:
                p1_xs.append(pose.position.x)
            elif pose.body == p2_root:
                p2_xs.append(pose.position.x)
        if update.frame.tick == 0:
            assert ctrl_mixed.submit_manual_override(PlayerSlot.P1, "p1-l", 1.0, seq=1) == pytest.approx(1.0)
            assert ctrl_mixed.submit_manual_override(PlayerSlot.P1, "p1-r", 1.0, seq=2) == pytest.approx(1.0)

    res_mixed, bind_mixed = ctrl_mixed.run(on_tick=_on_tick)
    assert p1_xs[-1] > p1_xs[0], "manual P1 thruster should accelerate P1 forward (+X)"
    assert p2_xs[-1] < p2_xs[0], "saved-schedule P2 thruster (facing -X) should accelerate P2 toward P1 (-X)"
    assert bind_mixed.any_manual_control is True
    assert bind_mixed.p1_mode is ControlMode.MANUAL
    assert bind_mixed.p2_mode is ControlMode.SCHEDULE
    assert MANUAL_PILOTING_SINGLE_RUN_LABEL in bind_mixed.labels
    assert NO_GUIDANCE_SAFETY_LABEL in bind_mixed.labels
    assert res_mixed.is_statistical_verdict is False

    # (B) Both sides driven purely by saved schedules (DesignSpec schedule + queued ScheduleController commands)
    p1_sched_proj = dual_thruster_sled(
        left_channel="p1-l",
        right_channel="p1-r",
        schedule_entries=[_actuate_entry("p1-burn-l", "p1-l", 0.0, 0.2, 0.9)],
    )
    p2_sched_proj = dual_thruster_sled(
        left_channel="p2-l",
        right_channel="p2-r",
        schedule_entries=[],
    )
    cfg_both = PvpMatchConfig(match_id="cb06c-sides-both-sched", duration_s=0.14, seed=10, spawn_distance_m=1.4)
    session_both = PvpArenaSession(p1_sched_proj, p2_sched_proj, config=cfg_both)
    ctrl_both = ScheduleController(
        session_both,
        config=ScheduleControlConfig(p1_mode=ControlMode.SCHEDULE, p2_mode=ControlMode.SCHEDULE),
    )

    # Import an authored ControlSchedule into P2's command queue
    p2_external_sched = ControlSchedule.model_validate(
        {
            "entries": [
                _actuate_entry("burst-1", "p2-l", 0.0, 0.06, 0.8),
                _actuate_entry("burst-2", "p2-l", 0.06, 0.14, 1.0),
                _actuate_entry("burst-r", "p2-r", 0.02, 0.14, 0.7),
            ]
        }
    )
    imported = ctrl_both.import_control_schedule(PlayerSlot.P2, p2_external_sched)
    assert len(imported) == 3

    p1_b_xs: list[float] = []
    p2_b_xs: list[float] = []

    def _track_both(update) -> None:
        for pose in update.frame.poses:
            if pose.body == p1_root:
                p1_b_xs.append(pose.position.x)
            elif pose.body == p2_root:
                p2_b_xs.append(pose.position.x)

    res_both, bind_both = ctrl_both.run(on_tick=_track_both)
    assert p1_b_xs[-1] > p1_b_xs[0]
    assert p2_b_xs[-1] < p2_b_xs[0]
    assert bind_both.any_manual_control is False
    assert SCHEDULE_ONLY_DUEL_LABEL in bind_both.labels
    assert MANUAL_PILOTING_SINGLE_RUN_LABEL not in bind_both.labels
    assert len(bind_both.scheduled_commands) == 3
    assert res_both.p2.control_count >= 3


# --- 2. Time-Indexed Queue Validation, Overlap Rejection, Cancel, & Faction Isolation ----------------------


def test_time_indexed_queue_validation_ordering_and_isolation():
    p1 = dual_thruster_sled(left_channel="l1", right_channel="r1")
    p2 = dual_thruster_sled(left_channel="l2", right_channel="r2")
    session = PvpArenaSession(p1, p2, config=PvpMatchConfig(match_id="queue-val", duration_s=0.1, spawn_distance_m=1.4))
    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            max_commands_per_faction=3,
        ),
    )

    # Enqueue out of chronological order; `scheduled_commands` must return canonical time order
    c2 = ctrl.enqueue_actuate(command_id="seg-2", faction=PlayerSlot.P1, channel="l1", start_s=0.05, end_s=0.09, value=0.6)
    c1 = ctrl.enqueue_actuate(command_id="seg-1", faction=PlayerSlot.P1, channel="l1", start_s=0.0, end_s=0.05, value=1.5)
    # Thruster value clamped to [0, 1]
    assert c1.value == pytest.approx(1.0)
    assert c2.value == pytest.approx(0.6)
    assert [c.command_id for c in ctrl.scheduled_commands(PlayerSlot.P1)] == ["seg-1", "seg-2"]

    # Query scheduled_value_at across abutting intervals
    assert ctrl.scheduled_value_at(PlayerSlot.P1, "l1", 0.02) == ("seg-1", 1.0)
    assert ctrl.scheduled_value_at(PlayerSlot.P1, "l1", 0.05) == ("seg-2", 0.6)
    assert ctrl.scheduled_value_at(PlayerSlot.P1, "l1", 0.095) == (None, None)

    # Duplicate command ID rejected
    with pytest.raises(ScheduleControlError) as exc_dup:
        ctrl.enqueue_actuate(command_id="seg-1", faction=PlayerSlot.P1, channel="r1", start_s=0.0, end_s=0.05, value=0.5)
    assert exc_dup.value.code is ScheduleControlErrorCode.DUPLICATE_COMMAND_ID

    # Overlapping interval on same `(faction, channel)` rejected
    with pytest.raises(ScheduleControlError) as exc_ov:
        ctrl.enqueue_actuate(command_id="overlap", faction=PlayerSlot.P1, channel="l1", start_s=0.04, end_s=0.06, value=0.3)
    assert exc_ov.value.code is ScheduleControlErrorCode.SCHEDULE_OVERLAP

    # Cross-faction channel rejected
    with pytest.raises(ScheduleControlError) as exc_cf:
        ctrl.enqueue_actuate(command_id="steal", faction=PlayerSlot.P1, channel="l2", start_s=0.0, end_s=0.05, value=0.8)
    assert exc_cf.value.code is ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN

    # Invalid time window rejected
    with pytest.raises(ScheduleControlError) as exc_tw:
        ctrl.enqueue_actuate(command_id="bad-win", faction=PlayerSlot.P1, channel="r1", start_s=0.05, end_s=0.05, value=0.5)
    assert exc_tw.value.code is ScheduleControlErrorCode.INVALID_TIME_WINDOW

    # Capacity limit enforced
    ctrl.enqueue_actuate(command_id="seg-3", faction=PlayerSlot.P1, channel="r1", start_s=0.0, end_s=0.05, value=0.4)
    with pytest.raises(ScheduleControlError) as exc_cap:
        ctrl.enqueue_actuate(command_id="seg-4", faction=PlayerSlot.P1, channel="r1", start_s=0.05, end_s=0.09, value=0.4)
    assert exc_cap.value.code is ScheduleControlErrorCode.SCHEDULE_CAPACITY_EXCEEDED

    # Cancel frees capacity and updates scheduled_value_at
    removed = ctrl.cancel_command("seg-3")
    assert removed.command_id == "seg-3"
    assert ctrl.scheduled_value_at(PlayerSlot.P1, "r1", 0.02) == (None, None)

    with pytest.raises(ScheduleControlError) as exc_nf:
        ctrl.cancel_command("does-not-exist")
    assert exc_nf.value.code is ScheduleControlErrorCode.COMMAND_NOT_FOUND


# --- 3. Conflict Resolution Policies (MANUAL_OVERRIDE, MANUAL_OVERRIDE_HOLD, SCHEDULE_PRIORITY, REJECT) ----


def test_conflict_resolution_manual_override_and_release():
    p1 = dual_thruster_sled(left_channel="l", right_channel="r")
    p2 = dual_thruster_sled(left_channel="l", right_channel="r")
    cfg = PvpMatchConfig(match_id="conflict-override", duration_s=0.12, seed=5, frame_every_ticks=5, spawn_distance_m=1.4)
    session = PvpArenaSession(p1, p2, config=cfg)
    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            p1_conflict_policy=ConflictPolicy.MANUAL_OVERRIDE,
        ),
    )

    # Queue two scheduled segments on P1's left thruster: [0.0, 0.04) @ 1.0 and [0.04, 0.12) @ 0.9
    ctrl.enqueue_actuate(command_id="p1-seg-a", faction=PlayerSlot.P1, channel="l", start_s=0.0, end_s=0.04, value=1.0)
    ctrl.enqueue_actuate(command_id="p1-seg-b", faction=PlayerSlot.P1, channel="l", start_s=0.04, end_s=0.12, value=0.9)

    def _on_tick(update) -> None:
        # At tick 10 (t=0.02s, mid seg-a), pilot overrides manually to 0.25 -> must suppress seg-b transition at t=0.04s
        if update.frame.tick == 10:
            applied = ctrl.submit_manual_override(PlayerSlot.P1, "l", 0.25, seq=1)
            assert applied == pytest.approx(0.25)
            assert ctrl.active_manual_override(PlayerSlot.P1, "l") == pytest.approx(0.25)
        # At tick 30 (t=0.06s, mid seg-b), pilot releases override -> schedule baseline (0.9) restores
        elif update.frame.tick == 30:
            restored = ctrl.release_manual_override(PlayerSlot.P1, "l")
            assert restored == pytest.approx(0.9)
            assert ctrl.active_manual_override(PlayerSlot.P1, "l") is None

    res, binding = ctrl.run(on_tick=_on_tick)
    assert len(binding.conflict_resolutions) >= 2
    assert all(c.winner is ConflictWinner.MANUAL for c in binding.conflict_resolutions)
    # Verify restoration dispatch occurred with SCHEDULE_RESTORE source and value 0.9
    restores = [d for d in binding.dispatched_commands if d.source is CommandSource.SCHEDULE_RESTORE]
    assert len(restores) == 1
    assert restores[0].value == pytest.approx(0.9)
    assert restores[0].command_id == "p1-seg-b"
    assert res.controls == binding.recorded_controls


def test_conflict_resolution_manual_override_hold_auto_restores_schedule():
    p1 = dual_thruster_sled(left_channel="l", right_channel="r")
    p2 = dual_thruster_sled(left_channel="l", right_channel="r")
    cfg = PvpMatchConfig(match_id="conflict-hold", duration_s=0.10, seed=6, frame_every_ticks=5, spawn_distance_m=1.4)
    session = PvpArenaSession(p1, p2, config=cfg)
    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            p1_conflict_policy=ConflictPolicy.MANUAL_OVERRIDE_HOLD,
            override_hold_s=0.02,  # 10 ticks at 0.002s
        ),
    )

    ctrl.enqueue_actuate(command_id="p1-cruise", faction=PlayerSlot.P1, channel="l", start_s=0.0, end_s=0.10, value=0.8)

    def _on_tick(update) -> None:
        if update.frame.tick == 5:
            # Manual override at tick 6 held for 10 ticks -> expires at tick 16 and auto-restores 0.8
            val = ctrl.submit_manual_override(PlayerSlot.P1, "l", 0.1, seq=1)
            assert val == pytest.approx(0.1)

    _, binding = ctrl.run(on_tick=_on_tick)
    assert len(binding.conflict_resolutions) == 1
    rec = binding.conflict_resolutions[0]
    assert rec.policy is ConflictPolicy.MANUAL_OVERRIDE_HOLD
    assert rec.winner is ConflictWinner.MANUAL
    assert rec.hold_until_tick == 16

    restores = [d for d in binding.dispatched_commands if d.source is CommandSource.SCHEDULE_RESTORE]
    assert len(restores) == 1
    assert restores[0].tick == 16
    assert restores[0].value == pytest.approx(0.8)


def test_conflict_resolution_schedule_priority_and_reject_on_conflict():
    p1 = dual_thruster_sled(left_channel="l", right_channel="r")
    p2 = dual_thruster_sled(left_channel="l", right_channel="r")

    # (A) SCHEDULE_PRIORITY ignores manual override during an active scheduled interval and audits winner=SCHEDULE
    sess_sp = PvpArenaSession(p1, p2, config=PvpMatchConfig(match_id="sched-prio", duration_s=0.08, spawn_distance_m=1.4))
    ctrl_sp = ScheduleController(
        sess_sp,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            p1_conflict_policy=ConflictPolicy.SCHEDULE_PRIORITY,
        ),
    )
    ctrl_sp.enqueue_actuate(command_id="p1-hold", faction=PlayerSlot.P1, channel="l", start_s=0.0, end_s=0.08, value=0.75)

    deferred = ctrl_sp.submit_manual_override(PlayerSlot.P1, "l", 0.2)
    assert deferred is None
    assert len(ctrl_sp.conflict_resolutions) == 1
    assert ctrl_sp.conflict_resolutions[0].winner is ConflictWinner.SCHEDULE
    assert ctrl_sp.conflict_resolutions[0].applied_value == pytest.approx(0.75)

    # (B) REJECT_ON_CONFLICT raises ScheduleControlError(CONFLICT_REJECTED) and records winner=REJECTED
    sess_rej = PvpArenaSession(p1, p2, config=PvpMatchConfig(match_id="sched-rej", duration_s=0.08, spawn_distance_m=1.4))
    ctrl_rej = ScheduleController(
        sess_rej,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            p1_conflict_policy=ConflictPolicy.REJECT_ON_CONFLICT,
        ),
    )
    ctrl_rej.enqueue_actuate(command_id="p1-lock", faction=PlayerSlot.P1, channel="l", start_s=0.0, end_s=0.08, value=0.9)

    with pytest.raises(ScheduleControlError) as exc_rej:
        ctrl_rej.submit_manual_override(PlayerSlot.P1, "l", 0.1)
    assert exc_rej.value.code is ScheduleControlErrorCode.CONFLICT_REJECTED
    assert len(ctrl_rej.conflict_resolutions) == 1
    assert ctrl_rej.conflict_resolutions[0].winner is ConflictWinner.REJECTED
    assert ctrl_rej.conflict_resolutions[0].applied_value is None


# --- 4. Safety Line: No Auto-Track / Guidance / Auto-Aim, Zero Control Into Fired Projectiles (DoD #2) -----


def test_sides_safety_no_guidance_and_no_control_into_fired_projectile():
    # P1 has a kinetic launcher with a separator releasing a dart that even carries a thruster channel;
    # once separated (fired), NO manual or scheduled control input can enter the free projectile body!
    p1 = kinetic_launcher_rig(
        launcher_channel="base-drive",
        payload_thruster_channel="dart-motor",
        separate_at_s=0.01,
        separation_impulse_ns=2.5,
    )
    p2 = dual_thruster_sled(left_channel="p2-l", right_channel="p2-r")
    cfg = PvpMatchConfig(match_id="cb06c-projectile-lock", duration_s=0.10, seed=17, frame_every_ticks=1, spawn_distance_m=1.6)
    session = PvpArenaSession(p1, p2, config=cfg)
    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(p1_mode=ControlMode.HYBRID, p2_mode=ControlMode.SCHEDULE),
    )

    # 1. Auto-aim / guidance / homing / seeker / warhead tokens are strictly refused
    for forbidden in ("auto_aim", "auto-track", "homing_ctrl", "target_lock", "guidance_fin", "warhead_arm"):
        with pytest.raises(ScheduleControlError) as exc_safe:
            ctrl.submit_manual_override(PlayerSlot.P1, forbidden, 1.0)
        assert exc_safe.value.code is ScheduleControlErrorCode.SAFETY_VIOLATION

        with pytest.raises(ScheduleControlError) as exc_safe_q:
            ctrl.enqueue_actuate(
                command_id=f"cmd-{forbidden}",
                faction=PlayerSlot.P1,
                channel="base-drive",
                start_s=0.0,
                end_s=0.05,
                value=1.0,
            )
        assert exc_safe_q.value.code is ScheduleControlErrorCode.SAFETY_VIOLATION

    # 2. Explicit projectile target names are always rejected
    for proj_name in ("fired-projectile-1", "kinetic-shell-0", "dart-slug-a"):
        with pytest.raises(ScheduleControlError) as exc_proj:
            ctrl.submit_manual_override(PlayerSlot.P1, proj_name, 1.0)
        assert exc_proj.value.code is ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN

    # 3. Queue a scheduled command attempting to actuate `dart-motor` AFTER separation at t=0.01s ->
    #    once the dart separates, the controller MUST block both scheduled dispatch AND manual override into it.
    ctrl.enqueue_actuate(command_id="post-sep-dart", faction=PlayerSlot.P1, channel="dart-motor", start_s=0.04, end_s=0.08, value=1.0)

    saw_separation = False
    post_sep_manual_blocked = False

    def _on_tick(update) -> None:
        nonlocal saw_separation, post_sep_manual_blocked
        if any(ev.kind == "separation" for ev in update.frame.events):
            saw_separation = True
        if saw_separation and not post_sep_manual_blocked and update.frame.tick >= 10:
            # Detached projectile body must reject live manual control input
            with pytest.raises(ScheduleControlError) as exc_det:
                ctrl.submit_manual_override(PlayerSlot.P1, "dart-motor", 0.8)
            assert exc_det.value.code is ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN
            post_sep_manual_blocked = True

    res, binding = ctrl.run(on_tick=_on_tick)
    assert saw_separation is True
    assert post_sep_manual_blocked is True
    assert "p1-dart" in ctrl.detached_bodies
    # Confirm zero control records ever entered `dart-motor` after separation!
    dart_controls = [c for c in res.controls if c.channel == "dart-motor"]
    assert dart_controls == [], f"fired projectile must receive zero control inputs, got {dart_controls}"
    assert NO_GUIDANCE_SAFETY_LABEL in binding.labels


# --- 5. Deterministic Replay Bindings + JSON Round-Trip + FactionController Integration (V4) ---------------


def test_replay_binding_json_roundtrip_and_bit_for_bit_replay_with_faction_controller():
    p1 = dual_thruster_sled(left_channel="p1-l", right_channel="p1-r", bumper_threshold_n=10.0)
    p2 = dual_thruster_sled(
        left_channel="p2-l",
        right_channel="p2-r",
        bumper_threshold_n=10.0,
        schedule_entries=[
            _actuate_entry("p2-charge-l", "p2-l", 0.0, 0.25, 1.0),
            _actuate_entry("p2-charge-r", "p2-r", 0.0, 0.25, 1.0),
        ],
    )
    cfg = PvpMatchConfig(match_id="cb06c-replay-v4", duration_s=0.14, seed=77, frame_every_ticks=5, spawn_distance_m=1.1)
    session = PvpArenaSession(p1, p2, config=cfg)

    fc = FactionController(
        session,
        config=FactionControlConfig(p1_mode=ControlMode.HYBRID, p2_mode=ControlMode.SCHEDULE),
    )
    fc.assign_participant("pilot-alpha", role=ParticipantRole.PILOT, faction=PlayerSlot.P1, is_host=True)
    fc.assign_participant("spectator-1", role=ParticipantRole.SPECTATOR)

    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(
            p1_mode=ControlMode.HYBRID,
            p2_mode=ControlMode.SCHEDULE,
            p1_conflict_policy=ConflictPolicy.MANUAL_OVERRIDE_HOLD,
            override_hold_s=0.02,
        ),
        faction_controller=fc,
    )
    ctrl.enqueue_actuate(command_id="p1-auto-l", faction=PlayerSlot.P1, channel="p1-l", start_s=0.0, end_s=0.14, value=0.9)
    ctrl.enqueue_actuate(command_id="p1-auto-r", faction=PlayerSlot.P1, channel="p1-r", start_s=0.0, end_s=0.14, value=0.9)

    def _on_tick(update) -> None:
        if update.frame.tick == 10:
            val = ctrl.submit_manual_override(
                PlayerSlot.P1,
                "p1-l",
                0.3,
                participant_id="pilot-alpha",
                seq=1,
            )
            assert val == pytest.approx(0.3)

    orig_result, binding = ctrl.run(on_tick=_on_tick)

    # Round-trip replay binding through JSON
    restored_binding = ScheduleReplayBinding.from_json(binding.to_json())
    assert restored_binding == binding
    assert restored_binding.binding_hash.startswith("sha256:")

    # Replay from binding reproduces exact trajectory bit-for-bit (V4)
    replayed_result, verification = replay_scheduled_match(p1, p2, restored_binding)
    assert verification.comparison is TrajectoryComparison.MATCH
    assert verification.replay_hash_matches is True
    assert verification.controls_match is True
    assert verification.breaks_match is True
    assert verification.winner_matches is True
    assert replayed_result.replay_hash == orig_result.replay_hash
    assert replayed_result.trajectory is not None and orig_result.trajectory is not None
    assert compare_trajectories(orig_result.trajectory, replayed_result.trajectory) is TrajectoryComparison.MATCH

    # Tampered project hash must be rejected on replay
    p1_altered = dual_thruster_sled(left_channel="p1-l", right_channel="p1-r", bumper_threshold_n=99.0)
    with pytest.raises(ScheduleControlError) as exc_mm:
        replay_scheduled_match(p1_altered, p2, restored_binding)
    assert exc_mm.value.code is ScheduleControlErrorCode.REPLAY_MISMATCH


def test_replay_binding_reproduces_queued_scheduled_separation_bit_for_bit():
    p1 = kinetic_launcher_rig(launcher_channel="base-drive", separate_at_s=None, separation_impulse_ns=2.0)
    p2 = dual_thruster_sled(left_channel="p2-l", right_channel="p2-r")
    cfg = PvpMatchConfig(match_id="cb06c-sep-replay", duration_s=0.10, seed=31, frame_every_ticks=5, spawn_distance_m=1.5)
    session = PvpArenaSession(p1, p2, config=cfg)
    ctrl = ScheduleController(
        session,
        config=ScheduleControlConfig(p1_mode=ControlMode.SCHEDULE, p2_mode=ControlMode.SCHEDULE),
    )
    ctrl.enqueue_separate(command_id="sched-fire", faction=PlayerSlot.P1, separator="launcher-sep", at_s=0.02)

    orig_res, binding = ctrl.run()
    assert len(binding.manual_separations) == 1

    replayed_res, verification = replay_scheduled_match(p1, p2, binding)
    assert verification.comparison is TrajectoryComparison.MATCH
    assert verification.replay_hash_matches is True
    assert replayed_res.replay_hash == orig_res.replay_hash


# --- 6. Single-Run Deterministic Aim Preview Line ("1회 실행", DoD #3) --------------------------------------


def test_sides_aim_preview_line_same_model_single_run_labeled():
    p1 = kinetic_launcher_rig(launcher_channel="drive", separate_at_s=0.01, separation_impulse_ns=3.0)
    p2 = dual_thruster_sled(left_channel="p2-l", right_channel="p2-r")

    cmd = ScheduledCommand(
        command_id="aim-burn",
        faction=PlayerSlot.P1,
        kind=ScheduledActionKind.ACTUATE,
        target="drive",
        start_s=0.0,
        end_s=0.08,
        value=1.0,
    )
    cfg = PvpMatchConfig(match_id="cb06c-aim-preview", duration_s=0.10, seed=19, spawn_distance_m=1.6)

    prev_a = preview_scheduled_aim(p1, p2, faction=PlayerSlot.P1, scheduled_commands=[cmd], config=cfg)
    prev_b = preview_scheduled_aim(p1, p2, faction=PlayerSlot.P1, scheduled_commands=[cmd], config=cfg)

    # Explicitly marked "1회 실행" and never a statistical verdict
    assert prev_a.is_single_run is True
    assert prev_a.is_statistical_verdict is False
    assert prev_a.verdict_status == SINGLE_RUN_PREVIEW_TAG
    assert "1회 실행" in AIM_PREVIEW_SINGLE_RUN_LABEL
    assert AIM_PREVIEW_SINGLE_RUN_LABEL in prev_a.labels
    assert PLAY_PHYSICS_LABEL in prev_a.labels
    assert GAME_PHYSICS_SAFETY_LABEL in prev_a.labels
    assert NO_GUIDANCE_SAFETY_LABEL in prev_a.labels

    # Exact same physics model -> bit-for-bit identical trajectory & preview line
    assert prev_a.trajectory_hash is not None
    assert prev_a.trajectory_hash == prev_b.trajectory_hash
    assert prev_a.root_positions == prev_b.root_positions
    assert prev_a.body_tracks == prev_b.body_tracks
    assert len(prev_a.sample_ticks) == len(prev_a.root_positions) >= 2

    # Dart body track is included and moves forward (+X) after separation impulse
    dart_track = next(t for t in prev_a.body_tracks if t.body == "p1-dart")
    assert dart_track.positions[-1][0] > dart_track.positions[0][0]

    # Preview matches an actual ScheduleController run with the exact same model & schedule
    sess_real = PvpArenaSession(p1, p2, config=cfg)
    ctrl_real = ScheduleController(
        sess_real,
        config=ScheduleControlConfig(p1_mode=ControlMode.HYBRID, p2_mode=ControlMode.SCHEDULE),
    )
    ctrl_real.enqueue_command(cmd)
    real_res, _ = ctrl_real.run()
    assert real_res.trajectory is not None
    assert prev_a.trajectory_hash == real_res.trajectory.hash

    # Cross-faction and projectile control attempts are rejected in aim preview
    with pytest.raises(ScheduleControlError) as exc_cf:
        preview_scheduled_aim(
            p1,
            p2,
            faction=PlayerSlot.P1,
            planned_controls=[PvpControlInput(player=PlayerSlot.P2, channel="p2-l", value=1.0)],
            config=cfg,
        )
    assert exc_cf.value.code is ScheduleControlErrorCode.CROSS_FACTION_FORBIDDEN

    with pytest.raises(ScheduleControlError) as exc_proj:
        preview_scheduled_aim(
            p1,
            p2,
            faction=PlayerSlot.P1,
            planned_controls=[PvpControlInput(player=PlayerSlot.P1, channel="fired-projectile", value=1.0)],
            config=cfg,
        )
    assert exc_proj.value.code is ScheduleControlErrorCode.PROJECTILE_CONTROL_FORBIDDEN
