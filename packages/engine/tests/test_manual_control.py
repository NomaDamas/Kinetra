"""X-02c: live manual control inputs over the protocol and exact replay from recorded inputs (`client-adapter.md` 3.3, 3.5 I5, F5).

    uv run pytest packages/engine/tests/test_manual_control.py -q
"""

from __future__ import annotations

import asyncio
import json
import math

import pytest
from pydantic import TypeAdapter, ValidationError
from test_actuator import motor_rig
from test_thrust import rocket
from websockets.asyncio.client import connect

from kinetra_core import (
    PROTOCOL_VERSION,
    ClientMessage,
    ControlAppliedEvent,
    ControlMessage,
    Frame,
    Project,
    RecordedControl,
    RunCompleted,
    RunEnded,
    RunRequest,
    RunStarted,
    ServerMessage,
    TrajectoryComparison,
    check_run,
    compare_trajectories,
    decode_frame,
)
from kinetra_engine.protocol import Hub
from kinetra_engine.run import PreviewRun

CLIENT = TypeAdapter(ClientMessage)
SERVER = TypeAdapter(ServerMessage)


def _qmul(a, b):
    ax_, ay, az, aw = a
    bx, by, bz, bw = b
    return (
        aw * bx + ax_ * bw + ay * bz - az * by,
        aw * by - ax_ * bz + ay * bw + az * bx,
        aw * bz + ax_ * by - ay * bx + az * bw,
        aw * bw - ax_ * bx - ay * by - az * bz,
    )


def _relative(frame, a, b):
    qa, qb = (next(p.orientation for p in frame.poses if p.body == x) for x in (a, b))
    return _qmul((-qa.x, -qa.y, -qa.z, qa.w), (qb.x, qb.y, qb.z, qb.w))


def _turned(frames, a, b):
    total, previous = 0.0, _relative(frames[0], a, b)
    for frame in frames[1:]:
        current = _relative(frame, a, b)
        step = _qmul((-previous[0], -previous[1], -previous[2], previous[3]), current)
        total += 2.0 * math.acos(min(1.0, abs(step[3])))
        previous = current
    return total


def _airless(project: Project) -> Project:
    return project.model_copy(update={"world": project.world.model_copy(update={"planet": "moon"})})


def test_control_message_and_event_schema_validation():
    msg = CLIENT.validate_python(
        {"type": "control", "run_id": "run-1", "channel": "drive", "value": 0.75, "seq": 4}
    )
    assert isinstance(msg, ControlMessage)
    assert (msg.run_id, msg.channel, msg.value, msg.seq) == ("run-1", "drive", 0.75, 4)

    with pytest.raises(ValidationError):
        CLIENT.validate_python({"type": "control", "run_id": "run-1", "channel": "drive", "value": 1.5})
    with pytest.raises(ValidationError):
        CLIENT.validate_python({"type": "control", "run_id": "run-1", "channel": "drive", "value": float("nan")})

    req = RunRequest.model_validate(
        {
            "type": "run",
            "id": "replay-1",
            "duration_s": 0.2,
            "controls": [{"tick": 5, "channel": "drive", "value": 1.0, "seq": 1}],
        }
    )
    assert len(req.controls) == 1 and req.controls[0] == RecordedControl(tick=5, channel="drive", value=1.0, seq=1)


def test_manual_motor_control_drives_actuator_and_replays_bit_for_bit():
    """Live manual control on motor `drive` turns the hinge and records the exact tick; replaying `recorded_controls`
    produces the exact same trajectory hash (F5)."""
    project = motor_rig(supply=True)
    live = PreviewRun(project, run_id="live-motor", project_id="rig", revision=0, duration_s=0.2, seed=3)
    assert live.channels == ("drive",)
    stream = iter(live)
    frames: list[Frame] = []
    ended: RunEnded | None = None
    sent_on = False
    sent_off = False
    for item in stream:
        if isinstance(item, RunEnded):
            ended = item
            break
        frames.append(item)
        if not sent_on and item.tick >= 9:
            assert live.set_control("drive", 1.0, seq=1) == 1.0
            sent_on = True
        elif not sent_off and item.tick >= 45:
            assert live.set_control("drive", 0.0, seq=2) == 0.0
            sent_off = True

    assert ended is not None and isinstance(ended.end, RunCompleted)
    check_run(live.started, frames, ended)
    bodies = [b.id for b in live.started.bodies]
    assert _turned(frames, *bodies) > 0.5

    applied_events = [e for f in frames for e in f.events if isinstance(e, ControlAppliedEvent)]
    assert [(e.channel, e.value, e.seq) for e in applied_events] == [("drive", 1.0, 1), ("drive", 0.0, 2)]
    assert len(live.recorded_controls) == 2

    # Idle run without control does not spin
    idle = PreviewRun(project, run_id="idle-motor", project_id="rig", revision=0, duration_s=0.2, seed=3)
    *idle_frames, idle_end = list(idle)
    assert _turned(idle_frames, *bodies) < 1e-6
    assert isinstance(idle_end.end, RunCompleted)
    assert compare_trajectories(ended.end.trajectory, idle_end.end.trajectory) is TrajectoryComparison.MISMATCH

    # Replay run with the recorded manual controls matches bit-for-bit
    replay = PreviewRun(
        project,
        run_id="replay-motor",
        project_id="rig",
        revision=0,
        duration_s=0.2,
        seed=3,
        controls=live.recorded_controls,
    )
    *replay_frames, replay_end = list(replay)
    check_run(replay.started, replay_frames, replay_end)
    assert isinstance(replay_end.end, RunCompleted)
    assert compare_trajectories(ended.end.trajectory, replay_end.end.trajectory) is TrajectoryComparison.MATCH


def test_manual_thruster_control_clamps_negative_and_replays_bit_for_bit():
    """Live manual control on a thruster lifts the rocket, clamps negative values to 0, and replays bit-for-bit."""
    project = _airless(rocket([]))
    live = PreviewRun(project, run_id="live-jet", project_id="jet", revision=0, duration_s=0.25, seed=0)
    assert live.channels == ("main",)
    assert live.set_control("main", -0.5, seq=1) == 0.0  # thruster clamps to [0, 1]

    frames: list[Frame] = []
    ended: RunEnded | None = None
    fired = False
    for item in live:
        if isinstance(item, RunEnded):
            ended = item
            break
        frames.append(item)
        if not fired and item.tick >= 9:
            assert live.set_control("main", 1.0, seq=2) == 1.0
            fired = True

    assert ended is not None and isinstance(ended.end, RunCompleted)
    check_run(live.started, frames, ended)

    coasting = PreviewRun(project, run_id="coast", project_id="jet", revision=0, duration_s=0.25, seed=0)
    *coast_frames, _ = list(coasting)
    assert frames[-1].poses[0].position.z - coast_frames[-1].poses[0].position.z > 0.02

    replay = PreviewRun(
        project,
        run_id="replay-jet",
        project_id="jet",
        revision=0,
        duration_s=0.25,
        seed=0,
        controls=live.recorded_controls,
    )
    *replay_frames, replay_end = list(replay)
    check_run(replay.started, replay_frames, replay_end)
    assert isinstance(replay_end.end, RunCompleted)
    assert compare_trajectories(ended.end.trajectory, replay_end.end.trajectory) is TrajectoryComparison.MATCH


def test_live_websocket_control_and_replay_over_protocol():
    """End-to-end WebSocket: client sends `control` during a paced run, receives `ControlAppliedEvent` in binary
    frames, does not mutate the Project revision (I5), and replays the recorded controls to get the exact same hash."""
    project = motor_rig(supply=True)

    async def scenario():
        hub = Hub({"rig": project})
        async with hub.serve(allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            async with connect(f"ws://127.0.0.1:{port}") as ws:
                await ws.send(json.dumps({"type": "hello", "protocol": PROTOCOL_VERSION}))
                await ws.recv()
                await ws.send(json.dumps({"type": "subscribe", "project": "rig"}))
                snap = SERVER.validate_json(await ws.recv())
                assert snap.type == "snapshot" and snap.revision == 0

                # Start live run paced at 0.5x so control messages arrive mid-run
                await ws.send(json.dumps({"type": "run", "id": "live-ws", "duration_s": 0.2, "seed": 5, "speed": 0.5}))
                started = None
                live_frames: list[Frame] = []
                live_ended: RunEnded | None = None
                sent_on = False
                sent_off = False
                while live_ended is None:
                    raw = await asyncio.wait_for(ws.recv(), timeout=30)
                    if isinstance(raw, bytes):
                        assert started is not None
                        frame = decode_frame(raw, started.run_id, [b.id for b in started.bodies])
                        live_frames.append(frame)
                        if not sent_on and frame.tick >= 9:
                            await ws.send(
                                json.dumps(
                                    {"type": "control", "run_id": "live-ws", "channel": "drive", "value": 1.0, "seq": 1}
                                )
                            )
                            sent_on = True
                        elif not sent_off and frame.tick >= 54:
                            await ws.send(
                                json.dumps(
                                    {"type": "control", "run_id": "live-ws", "channel": "drive", "value": 0.0, "seq": 2}
                                )
                            )
                            sent_off = True
                    else:
                        msg = SERVER.validate_json(raw)
                        if isinstance(msg, RunStarted):
                            started = msg
                        elif isinstance(msg, RunEnded):
                            live_ended = msg

                assert started is not None and live_ended is not None
                check_run(started, live_frames, live_ended)
                assert hub.documents["rig"].revision == 0  # I5: manual control does not mutate Project

                recorded = [
                    {"tick": e.tick, "channel": e.channel, "value": e.value, "seq": e.seq}
                    for f in live_frames
                    for e in f.events
                    if isinstance(e, ControlAppliedEvent)
                ]
                assert len(recorded) == 2

                # Replay with recorded controls at full speed
                await ws.send(
                    json.dumps(
                        {
                            "type": "run",
                            "id": "replay-ws",
                            "duration_s": 0.2,
                            "seed": 5,
                            "speed": 0,
                            "controls": recorded,
                        }
                    )
                )
                r_started = None
                r_frames: list[Frame] = []
                r_ended: RunEnded | None = None
                while r_ended is None:
                    raw = await asyncio.wait_for(ws.recv(), timeout=30)
                    if isinstance(raw, bytes):
                        assert r_started is not None
                        r_frames.append(decode_frame(raw, r_started.run_id, [b.id for b in r_started.bodies]))
                    else:
                        msg = SERVER.validate_json(raw)
                        if isinstance(msg, RunStarted):
                            r_started = msg
                        elif isinstance(msg, RunEnded):
                            r_ended = msg

                assert r_started is not None and r_ended is not None
                check_run(r_started, r_frames, r_ended)
                return live_ended, r_ended, live_frames, started

    live_ended, replay_ended, live_frames, started = asyncio.run(scenario())
    bodies = [b.id for b in started.bodies]
    assert _turned(live_frames, *bodies) > 0.3
    assert isinstance(live_ended.end, RunCompleted) and isinstance(replay_ended.end, RunCompleted)
    assert compare_trajectories(live_ended.end.trajectory, replay_ended.end.trajectory) is TrajectoryComparison.MATCH


def test_control_for_unknown_run_or_channel_returns_non_fatal_error():
    project = motor_rig(supply=True)

    async def scenario():
        hub = Hub({"rig": project})
        async with hub.serve(allowed_origins=[None]) as server:
            port = server.sockets[0].getsockname()[1]
            async with connect(f"ws://127.0.0.1:{port}") as ws:
                await ws.send(json.dumps({"type": "hello", "protocol": PROTOCOL_VERSION}))
                await ws.recv()
                await ws.send(json.dumps({"type": "subscribe", "project": "rig"}))
                await ws.recv()
                await ws.send(json.dumps({"type": "control", "run_id": "no-run", "channel": "drive", "value": 1.0}))
                err = SERVER.validate_json(await ws.recv())
                assert err.type == "error" and err.fatal is False
                # Connection remains alive and usable
                await ws.send(json.dumps({"type": "run", "id": "ok-run", "duration_s": 0.04, "speed": 0}))
                while True:
                    raw = await asyncio.wait_for(ws.recv(), timeout=30)
                    if isinstance(raw, str):
                        msg = SERVER.validate_json(raw)
                        if isinstance(msg, RunEnded):
                            return msg

    ended = asyncio.run(scenario())
    assert ended.run_id == "ok-run" and isinstance(ended.end, RunCompleted)
