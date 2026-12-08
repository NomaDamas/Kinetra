"""N-04 (#265): Server-authoritative cooperative building session tests.

    uv run pytest packages/engine/tests/test_coop_build.py -q

Verifies:
- Total-order command sequencing with `actor_id` across concurrent threads and asyncio tasks,
  with all subscribers converging to the exact same `Project` state via `apply_changes`.
- Optimistic `base_revision` concurrency: disjoint concurrent edits merge cleanly, while
  conflicting edits (same target, deleted target, overlap, base_revision ahead) are rejected
  with structured `CoopConflict` details and clear Korean conflict messages.
- Command ID idempotency (C6) and ID-reuse rejection.
- Per-actor undo/redo by command ID (and actor-local LIFO) without clobbering other actors'
  unrelated edits, including index-shifted collection insertions, plus honest conflict rejection
  (`UNDO_CONFLICT` / `REDO_CONFLICT`) when another actor modified the same entity afterwards.
- Ephemeral presence (cursor, ray, selection, soft-lock TTL hints) completely isolated from
  document revision, command history, and verdict validity (D5, D7).
"""

from __future__ import annotations

import asyncio
import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest

from kinetra_core import (
    Origin,
    Project,
    ReasonCode,
    Ref,
    RefKind,
    VerdictState,
    apply_changes,
)
from kinetra_engine.collab import (
    CoopConflictCode,
    CoopSession,
    PresenceUpdate,
    Vec3,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


def _load(name: str) -> dict:
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


def _src() -> dict:
    return {
        "ref": "N-04 unit-test fixture",
        "declared_by": "test_coop_build",
        "declared_at": "2026-12-08T00:00:00Z",
    }


def _pose(x: float = 0.0, y: float = 0.0, z: float = 0.05) -> dict:
    return {
        "position": {"x": x, "y": y, "z": z},
        "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        "badge": "declared",
        "source": _src(),
    }


def _move(ident: str, *, x: float, y: float = 0.0, z: float = 0.05) -> dict:
    return {"type": "move_instance", "id": ident, "pose": _pose(x=x, y=y, z=z)}


def _add_instance(ident: str, *, part: str = "wheel", x: float = 1.0, y: float = 0.0, z: float = 0.05) -> dict:
    return {
        "type": "add_instance",
        "instance": {
            "id": ident,
            "part": part,
            "pose": _pose(x=x, y=y, z=z),
            "material": "example-material",
            "parameters": [],
        },
    }


def _box_part(part_id: str, side: float = 0.2) -> dict:
    def _dim(v: float) -> dict:
        return {"offset": v, "terms": []}

    return {
        "id": part_id,
        "name": f"Box {part_id}",
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": _src(),
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _dim(side),
                        "size_y": _dim(side),
                        "size_z": _dim(side),
                    },
                    "position": {"x": _dim(0.0), "y": _dim(0.0), "z": _dim(0.0)},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                }
            ],
        },
    }


@pytest.fixture
def project() -> Project:
    """Four-wheel car parts without joints so individual instances can be moved freely."""
    design = {
        **_load("DesignSpec.four-wheel-car.json"),
        "joints": [],
        "actuators": [],
        "schedule": {"entries": []},
    }
    return Project.model_validate(
        {
            "design": design,
            "world": _load("World.ramp-and-step.json"),
            "assumptions": _load("AssumptionTable.vehicle-mass.json"),
        }
    )


@pytest.fixture
def shaped_project(project: Project) -> Project:
    """Project containing a 0.2 m box part with collision geometry for overlap/placement conflict tests."""
    data = project.model_dump(mode="json")
    data["design"]["parts"].append(_box_part("crate", side=0.2))
    return Project.model_validate(data)


# --- total-order sequencing & subscriber convergence ----------------------------------------------------------


def test_coop_total_order_disjoint_concurrent_edits_converge(project: Project):
    session = CoopSession("car-coop", project, verdict=VerdictState.VALID)
    sub_a = session.subscribe("alice")
    sub_b = session.subscribe("bob")

    # Both actors build their commands off base_revision=0 on disjoint instances.
    out_a = session.publish(
        actor_id="alice",
        command_id="cmd-a1",
        command=_move("wheel-fl", x=0.4),
        base_revision=0,
        origin=Origin.MOUSE,
    )
    out_b = session.publish(
        actor_id="bob",
        command_id="cmd-b1",
        command=_move("wheel-fr", x=0.6),
        base_revision=0,
        origin=Origin.XR,
    )

    assert out_a.accepted and out_a.revision == 1 and out_a.applied is not None
    assert out_b.accepted and out_b.revision == 2 and out_b.applied is not None
    assert out_a.applied.actor_id == "alice" and out_a.applied.origin is Origin.MOUSE
    assert out_b.applied.actor_id == "bob" and out_b.applied.origin is Origin.XR
    assert session.revision == 2
    assert session.verdict is VerdictState.INVALID

    # Every subscriber sees the exact same total order and converges to the authoritative project.
    for sub in (sub_a, sub_b):
        events = sub.drain()
        assert [(e.sequence, e.revision, e.actor_id, e.command_id) for e in events] == [
            (1, 1, "alice", "cmd-a1"),
            (2, 2, "bob", "cmd-b1"),
        ]
        replica = sub.snapshot.project
        for ev in events:
            replica = apply_changes(replica, ev.changes)
        assert replica == session.project


def test_coop_multithreaded_concurrent_publishers_keep_strict_total_order(project: Project):
    session = CoopSession("car-threads", project)
    actors = [f"actor-{i}" for i in range(6)]
    subs = [session.subscribe(a) for a in actors]
    barrier = threading.Barrier(len(actors))

    def worker(idx: int):
        actor = actors[idx]
        barrier.wait()
        outcomes = []
        for step in range(4):
            inst_id = f"part-{idx}-{step}"
            outcomes.append(
                session.publish(
                    actor_id=actor,
                    command_id=f"cmd-{idx}-{step}",
                    command=_add_instance(inst_id, x=2.0 + idx * 0.5 + step * 0.1, y=idx * 0.3),
                    base_revision=0,
                )
            )
        return outcomes

    with ThreadPoolExecutor(max_workers=len(actors)) as pool:
        results = list(pool.map(worker, range(len(actors))))

    all_outcomes = [o for batch in results for o in batch]
    assert len(all_outcomes) == 24
    assert all(o.accepted for o in all_outcomes)
    assert sorted(o.revision for o in all_outcomes) == list(range(1, 25))
    assert session.revision == 24

    # All subscribers saw the exact same sequence and converge identically.
    expected_seq = [(r.sequence, r.command_id, r.actor_id) for r in session.history()]
    assert [r.revision for r in session.history()] == list(range(1, 25))
    for sub in subs:
        events = sub.drain()
        assert [(e.sequence, e.command_id, e.actor_id) for e in events] == expected_seq
        replica = sub.snapshot.project
        for ev in events:
            replica = apply_changes(replica, ev.changes)
        assert replica == session.project


def test_coop_asyncio_concurrent_publish_and_async_subscriber_stream(project: Project):
    async def scenario():
        session = CoopSession("car-async", project)
        sub = session.subscribe("observer")
        queue = sub.attach_async_queue()

        outcomes = await asyncio.gather(
            session.apublish(actor_id="alice", command_id="a1", command=_move("wheel-fl", x=0.35), base_revision=0),
            session.apublish(actor_id="bob", command_id="b1", command=_move("wheel-fr", x=0.45), base_revision=0),
            session.apublish(actor_id="carol", command_id="c1", command=_move("wheel-rl", x=-0.35), base_revision=0),
            session.apublish(actor_id="dave", command_id="d1", command=_move("wheel-rr", x=-0.45), base_revision=0),
        )
        assert all(o.accepted for o in outcomes)
        assert sorted(o.revision for o in outcomes) == [1, 2, 3, 4]

        received = [await asyncio.wait_for(queue.get(), timeout=1.0) for _ in range(4)]
        assert [e.revision for e in received] == [1, 2, 3, 4]
        replica = sub.snapshot.project
        for ev in received:
            replica = apply_changes(replica, ev.changes)
        assert replica == session.project
        sub.close()

    asyncio.run(scenario())


# --- optimistic base_revision conflict detection & Korean conflict messages -----------------------------------


def test_coop_stale_same_target_move_rejected_with_clear_korean_conflict(project: Project):
    session = CoopSession("car-conflict", project)
    out_a = session.publish(
        actor_id="alice",
        command_id="a-move",
        command=_move("wheel-fl", x=0.5),
        base_revision=0,
    )
    assert out_a.accepted and out_a.revision == 1

    # Bob also edits wheel-fl based on stale revision 0 -> must reject with clear Korean reason.
    out_b = session.publish(
        actor_id="bob",
        command_id="b-move",
        command=_move("wheel-fl", x=0.9),
        base_revision=0,
    )
    assert not out_b.accepted
    assert out_b.applied is None
    assert out_b.revision == 1
    assert out_b.reply.type == "rejected"
    assert out_b.conflict is not None
    assert out_b.conflict.code is CoopConflictCode.STALE_TARGET
    assert out_b.conflict.conflict_revision == 1
    assert out_b.conflict.conflicting_actor_id == "alice"
    assert out_b.conflict.conflicting_command_id == "a-move"
    assert Ref(kind=RefKind.INSTANCE, id="wheel-fl") in out_b.conflict.refs
    assert "기준 개정 번호" in out_b.conflict.message
    assert "alice" in out_b.conflict.message
    assert "wheel-fl" in out_b.conflict.message

    # Once Bob syncs to revision 1 and sends a new command ID, the edit succeeds.
    out_b_retry = session.publish(
        actor_id="bob",
        command_id="b-move-v2",
        command=_move("wheel-fl", x=0.9),
        base_revision=1,
    )
    assert out_b_retry.accepted and out_b_retry.revision == 2


def test_coop_stale_edit_against_deleted_instance_and_base_ahead_rejected(project: Project):
    session = CoopSession("car-del", project)
    assert session.publish(
        actor_id="alice",
        command_id="a-del",
        command={"type": "remove_instance", "id": "wheel-fl"},
        base_revision=0,
    ).accepted

    # Bob tries to move wheel-fl from stale base_revision=0.
    stale = session.publish(
        actor_id="bob",
        command_id="b-move-deleted",
        command=_move("wheel-fl", x=0.3),
        base_revision=0,
    )
    assert not stale.accepted and stale.conflict is not None
    assert stale.conflict.code is CoopConflictCode.STALE_TARGET
    assert stale.conflict.conflicting_actor_id == "alice"
    assert "wheel-fl" in stale.conflict.message

    # Base revision ahead of server is rejected with BASE_AHEAD.
    ahead = session.publish(
        actor_id="bob",
        command_id="b-ahead",
        command=_move("wheel-fr", x=0.3),
        base_revision=99,
    )
    assert not ahead.accepted and ahead.conflict is not None
    assert ahead.conflict.code is CoopConflictCode.BASE_AHEAD
    assert "기준 개정 번호" in ahead.conflict.message
    assert session.revision == 1


def test_coop_concurrent_overlapping_placements_rejected_by_validator(shaped_project: Project):
    session = CoopSession("crate-overlap", shaped_project)
    # Alice places crate-a on the ground (z=0.1 for 0.2 m cube) at x=2.0.
    out_a = session.publish(
        actor_id="alice",
        command_id="place-a",
        command=_add_instance("crate-a", part="crate", x=2.0, y=5.0, z=0.1),
        base_revision=0,
    )
    assert out_a.accepted and out_a.revision == 1

    # Bob concurrently places crate-b at base_revision=0 overlapping crate-a's footprint.
    out_b = session.publish(
        actor_id="bob",
        command_id="place-b",
        command=_add_instance("crate-b", part="crate", x=2.05, y=5.0, z=0.1),
        base_revision=0,
    )
    assert not out_b.accepted
    assert out_b.conflict is not None
    assert out_b.conflict.code is CoopConflictCode.STALE_TARGET
    assert out_b.conflict.conflicting_actor_id == "alice"
    assert out_b.reply.reasons[0].code is ReasonCode.OVERLAP
    assert "겹칩니다" in out_b.conflict.message
    assert session.revision == 1

    # Placing crate-b far enough away (x=2.5) at base_revision=0 succeeds without conflict.
    out_b2 = session.publish(
        actor_id="bob",
        command_id="place-b-clear",
        command=_add_instance("crate-b", part="crate", x=2.5, y=5.0, z=0.1),
        base_revision=0,
    )
    assert out_b2.accepted and out_b2.revision == 2


def test_coop_command_id_idempotency_and_reuse_rejection(project: Project):
    session = CoopSession("car-idem", project)
    first = session.publish(actor_id="alice", command_id="dup-1", command=_move("wheel-fl", x=0.4), base_revision=0)
    replay = session.publish(actor_id="alice", command_id="dup-1", command=_move("wheel-fl", x=0.4), base_revision=0)
    assert first.accepted and first.revision == 1
    assert replay.accepted and replay.idempotent_replay and replay.applied is None and replay.revision == 1
    assert session.revision == 1

    reused = session.publish(actor_id="alice", command_id="dup-1", command=_move("wheel-fl", x=0.8), base_revision=0)
    assert not reused.accepted and reused.conflict is not None
    assert reused.conflict.code is CoopConflictCode.ID_REUSED
    assert "이미 다른 명령" in reused.conflict.message
    assert session.revision == 1


def test_coop_noop_edit_does_not_bump_revision_or_invalidate_verdict(project: Project):
    session = CoopSession("car-noop", project, verdict=VerdictState.VALID)
    current_planet = project.world.planet
    out = session.publish(
        actor_id="alice",
        command_id="noop-planet",
        command={"type": "select_planet", "planet": current_planet},
        base_revision=0,
    )
    assert out.accepted and out.noop and out.applied is None
    assert session.revision == 0
    assert session.verdict is VerdictState.VALID


# --- per-actor undo/redo by command ID ------------------------------------------------------------------------


def test_coop_per_actor_undo_and_redo_by_command_id_preserves_other_actors_edits(project: Project):
    session = CoopSession("car-undo", project)
    orig_fl = next(i.pose for i in project.design.instances if i.id == "wheel-fl")

    # Alice moves wheel-fl, Bob moves wheel-fr, Carol adds a new wheel.
    assert session.publish(actor_id="alice", command_id="a1", command=_move("wheel-fl", x=0.75), base_revision=0).accepted
    assert session.publish(actor_id="bob", command_id="b1", command=_move("wheel-fr", x=0.85), base_revision=1).accepted
    assert session.publish(actor_id="carol", command_id="c1", command=_add_instance("spare-1", x=2.0), base_revision=2).accepted

    # Alice undoes her specific command 'a1' without touching Bob's or Carol's edits.
    undo_a = session.undo(actor_id="alice", command_id="a1", request_id="u-a1")
    assert undo_a.accepted and undo_a.revision == 4
    assert undo_a.applied is not None
    assert undo_a.applied.cause == "undo"
    assert undo_a.applied.actor_id == "alice"
    assert undo_a.applied.target_command_id == "a1"

    insts = {i.id: i for i in session.project.design.instances}
    assert insts["wheel-fl"].pose == orig_fl
    assert insts["wheel-fr"].pose.position.x == pytest.approx(0.85)
    assert "spare-1" in insts

    # Alice redoes 'a1' while Bob's and Carol's edits stay intact.
    redo_a = session.redo(actor_id="alice", command_id="a1", request_id="r-a1")
    assert redo_a.accepted and redo_a.revision == 5
    assert redo_a.applied is not None
    assert redo_a.applied.cause == "redo"
    assert redo_a.applied.target_command_id == "a1"

    insts_after = {i.id: i for i in session.project.design.instances}
    assert insts_after["wheel-fl"].pose.position.x == pytest.approx(0.75)
    assert insts_after["wheel-fr"].pose.position.x == pytest.approx(0.85)
    assert "spare-1" in insts_after


def test_coop_per_actor_undo_handles_shifted_collection_indices(project: Project):
    """Removing an instance generates an AddInstance(index=k) inverse; after other actors delete
    unrelated instances, ID-based relativized undo still restores Alice's instance cleanly."""
    session = CoopSession("car-index-shift", project)
    assert session.publish(actor_id="alice", command_id="a-add-1", command=_add_instance("extra-a", x=2.0), base_revision=0).accepted
    assert session.publish(actor_id="bob", command_id="b-add-1", command=_add_instance("extra-b", x=3.0), base_revision=1).accepted
    assert session.publish(actor_id="alice", command_id="a-del-a", command={"type": "remove_instance", "id": "extra-a"}, base_revision=2).accepted
    # Bob deletes wheel-fl and wheel-fr, shrinking `design.instances` below the original index of extra-a.
    assert session.publish(actor_id="bob", command_id="b-del-1", command={"type": "remove_instance", "id": "wheel-fl"}, base_revision=3).accepted
    assert session.publish(actor_id="bob", command_id="b-del-2", command={"type": "remove_instance", "id": "wheel-fr"}, base_revision=4).accepted

    undo_res = session.undo(actor_id="alice", command_id="a-del-a", request_id="u-restore-a")
    assert undo_res.accepted
    ids = {i.id for i in session.project.design.instances}
    assert "extra-a" in ids
    assert "extra-b" in ids
    assert "wheel-fl" not in ids and "wheel-fr" not in ids


def test_coop_per_actor_undo_rejects_when_another_actor_modified_same_entity(project: Project):
    session = CoopSession("car-undo-conflict", project)
    assert session.publish(actor_id="alice", command_id="a1", command=_move("wheel-fl", x=0.4), base_revision=0).accepted
    assert session.publish(actor_id="bob", command_id="b1", command=_move("wheel-fl", x=0.8), base_revision=1).accepted

    # Alice trying to undo 'a1' must NOT overwrite Bob's later edit on wheel-fl.
    undo_a = session.undo(actor_id="alice", command_id="a1", request_id="u-a1")
    assert not undo_a.accepted
    assert undo_a.conflict is not None
    assert undo_a.conflict.code is CoopConflictCode.UNDO_CONFLICT
    assert undo_a.conflict.conflicting_actor_id == "bob"
    assert undo_a.conflict.conflicting_command_id == "b1"
    assert "덮어쓰지 않기 위해" in undo_a.conflict.message
    assert next(i for i in session.project.design.instances if i.id == "wheel-fl").pose.position.x == pytest.approx(0.8)

    # Bob cannot undo Alice's command either (UNAUTHORIZED_ACTOR).
    unauth = session.undo(actor_id="bob", command_id="a1", request_id="u-unauth")
    assert not unauth.accepted and unauth.conflict is not None
    assert unauth.conflict.code is CoopConflictCode.UNAUTHORIZED_ACTOR
    assert "다른 작성자" in unauth.conflict.message

    # Once Bob undoes 'b1', Alice can cleanly undo 'a1' because no active conflicting edit remains.
    assert session.undo(actor_id="bob", command_id="b1", request_id="u-b1").accepted
    undo_a2 = session.undo(actor_id="alice", command_id="a1", request_id="u-a1-retry")
    assert undo_a2.accepted


def test_coop_per_actor_lifo_undo_and_redo_without_explicit_command_id(project: Project):
    session = CoopSession("car-lifo", project)
    assert session.publish(actor_id="alice", command_id="a1", command=_move("wheel-fl", x=0.3), base_revision=0).accepted
    assert session.publish(actor_id="bob", command_id="b1", command=_move("wheel-fr", x=0.6), base_revision=1).accepted
    assert session.publish(actor_id="alice", command_id="a2", command=_move("wheel-rl", x=-0.3), base_revision=2).accepted

    # Alice's implicit undo rolls back 'a2', leaving 'b1' untouched.
    u1 = session.undo(actor_id="alice")
    assert u1.accepted and u1.applied is not None and u1.applied.target_command_id == "a2"
    assert next(i for i in session.project.design.instances if i.id == "wheel-fr").pose.position.x == pytest.approx(0.6)

    # Alice's implicit redo replays 'a2'.
    r1 = session.redo(actor_id="alice")
    assert r1.accepted and r1.applied is not None and r1.applied.target_command_id == "a2"

    # Nothing left on Alice's redo stack now.
    r2 = session.redo(actor_id="alice")
    assert not r2.accepted and r2.conflict is not None
    assert r2.conflict.code is CoopConflictCode.NOTHING_TO_REDO
    assert "다시 실행할 수 있는" in r2.conflict.message


def test_coop_redo_conflict_when_another_actor_modifies_target_after_undo(project: Project):
    session = CoopSession("car-redo-conflict", project)
    assert session.publish(actor_id="alice", command_id="a1", command=_move("wheel-fl", x=0.4), base_revision=0).accepted
    assert session.undo(actor_id="alice", command_id="a1", request_id="u-a1").accepted
    assert session.publish(actor_id="bob", command_id="b1", command=_move("wheel-fl", x=0.9), base_revision=2).accepted

    redo_a = session.redo(actor_id="alice", command_id="a1", request_id="r-a1")
    assert not redo_a.accepted and redo_a.conflict is not None
    assert redo_a.conflict.code is CoopConflictCode.REDO_CONFLICT
    assert redo_a.conflict.conflicting_actor_id == "bob"
    assert "다시 실행할 수 없습니다" in redo_a.conflict.message


# --- ephemeral presence & soft locks (D5, D7) -----------------------------------------------------------------


def test_coop_presence_is_ephemeral_coalesced_and_never_affects_revision_or_verdict(project: Project):
    now = [100.0]
    session = CoopSession(
        "car-presence",
        project,
        verdict=VerdictState.VALID,
        clock=lambda: now[0],
        soft_lock_ttl_s=5.0,
        presence_ttl_s=15.0,
    )
    sub = session.subscribe("observer")
    wheel_ref = Ref(kind=RefKind.INSTANCE, id="wheel-fl")

    p1 = session.update_presence(
        "alice",
        PresenceUpdate(
            display_name="앨리스",
            cursor_world=Vec3(x=1.0, y=2.0, z=0.5),
            selected_refs=(wheel_ref,),
            active_tool="move_gizmo",
            soft_lock_refs=(wheel_ref,),
        ),
    )
    assert p1.actor_id == "alice" and p1.lease_expires_at == pytest.approx(105.0)

    # Coalescing overwrites previous presence rather than queueing history.
    now[0] = 101.0
    p2 = session.update_presence(
        "alice",
        PresenceUpdate(
            display_name="앨리스",
            cursor_world=Vec3(x=1.5, y=2.0, z=0.5),
            selected_refs=(wheel_ref,),
            soft_lock_refs=(wheel_ref,),
        ),
    )
    assert p2.cursor_world == Vec3(x=1.5, y=2.0, z=0.5)
    assert session.revision == 0
    assert session.verdict is VerdictState.VALID
    assert session.history() == ()
    assert sub.drain() == ()
    assert session.active_soft_locks() == {wheel_ref: "alice"}

    # Soft lock is a UX hint only: Bob can still publish a valid edit without being hard-blocked.
    assert session.publish(actor_id="bob", command_id="b-edit", command=_move("wheel-fl", x=0.5), base_revision=0).accepted

    # After 5 s lease TTL, soft lock expires while presence remains alive until 15 s TTL.
    now[0] = 106.5
    assert session.active_soft_locks() == {}
    presences = session.list_presences()
    assert len(presences) == 1 and presences[0].soft_lock_refs == ()

    # After 15 s inactivity TTL, ephemeral presence disappears completely.
    now[0] = 120.0
    assert session.list_presences() == ()

    # Explicit removal works immediately.
    session.update_presence("bob", PresenceUpdate(cursor_world=Vec3(x=0.0, y=0.0, z=0.0)))
    assert len(session.list_presences()) == 1
    assert session.remove_presence("bob") is True
    assert session.list_presences() == ()


def test_coop_resume_after_replays_missed_revisions_and_falls_back_on_epoch_mismatch(project: Project):
    session = CoopSession("car-resume", project, log_max_revisions=2)
    assert session.publish(actor_id="alice", command_id="c1", command=_move("wheel-fl", x=0.2), base_revision=0).accepted
    assert session.publish(actor_id="bob", command_id="c2", command=_move("wheel-fr", x=0.3), base_revision=1).accepted
    assert session.publish(actor_id="alice", command_id="c3", command=_move("wheel-rl", x=-0.2), base_revision=2).accepted

    # Log retains revisions 2 and 3; resuming from 1 succeeds, resuming from 0 requires snapshot.
    missed = session.resume_after(1, session.epoch)
    assert missed is not None and [e.revision for e in missed] == [2, 3]
    assert session.resume_after(0, session.epoch) is None
    assert session.resume_after(2, "wrong-epoch") is None
    assert session.resume_after(3, session.epoch) == ()
