"""Tests for the M-08 hosted authoring workspace (`kinetra_engine.hosting.workspace`, #246).

Covers:
1. H1/H3 pinned Linux x86-64 platform-tag verification (strict H3 image_digest, OS/arch/thread/
   engine/runtime/core_build drift detection, missing probe failure, live host probe).
2. Resource quota and timeout guards (global/per-user active sessions, project payload byte cap,
   per-session run cap, simulated duration cap, concurrent run cap, idle TTL, hard wall-clock TTL,
   wall-clock run timeout).
3. Project persistence adapters (`InMemoryProjectStore`, `FilesystemProjectStore` atomic
   `.kinetra.json` round-trip, hash-tamper detection, path-traversal prevention, health check).
4. Hosted workspace session lifecycle (create, load from store, `Publish`/`Request` editing,
   save, auto-persist, close, reopen, expiration reaping, real MuJoCo `PreviewRun` execution with
   H1 tagged trajectory and V1 preview honesty).
5. Health (liveness) and readiness probes (healthy, draining, unverified platform, broken storage,
   capacity exhausted).
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from kinetra_core import (
    PlatformTag,
    Project,
    Publish,
    Request,
    RunKind,
    VerdictState,
    dump_project,
    project_hash,
)
from kinetra_core.frames import ComputeTag, CoreBuildTag, CpuTag, WheelEngine, OsTag, RuntimeTag, ThreadTag
from kinetra_engine.hosting import (
    FilesystemProjectStore,
    HostedRunRecord,
    HostedWorkspaceError,
    HostedWorkspaceManager,
    InMemoryProjectStore,
    PersistenceError,
    PinnedPlatformVerifier,
    PlatformVerificationError,
    ProbeCheck,
    ProbeStatus,
    QuotaExceededError,
    RunTimeoutError,
    SessionExpiredError,
    SessionNotFoundError,
    SessionState,
    WorkspaceQuota,
    WorkspaceQuotaGuard,
    probe_host_platform_tag,
)
from kinetra_engine.leaderboard.models import ReferencePlatformSpec
from kinetra_engine.run.platform_tag import PlatformUnknown

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
PINNED_IMAGE_DIGEST = "sha256:" + "a" * 64
ALT_IMAGE_DIGEST = "sha256:" + "b" * 64


class FakeClock:
    def __init__(self, start: float = 100.0) -> None:
        self._now = start

    def __call__(self) -> float:
        return self._now

    def advance(self, delta_s: float) -> float:
        self._now += delta_s
        return self._now


def _load_example(name: str) -> dict:
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


@pytest.fixture
def editable_project() -> Project:
    """Four-wheel car without joints so single-wheel move commands pass placement checks."""
    design = {**_load_example("DesignSpec.four-wheel-car.json"), "joints": [], "actuators": [], "schedule": {"entries": []}}
    return Project.model_validate(
        {
            "design": design,
            "world": _load_example("World.ramp-and-step.json"),
            "assumptions": _load_example("AssumptionTable.vehicle-mass.json"),
        }
    )


@pytest.fixture
def runnable_project() -> Project:
    """Full compilable four-wheel car project for real MuJoCo PreviewRun tests."""
    return Project.model_validate(_load_example("Project.four-wheel-car.json"))


def _move_wheel(command_id: str, x: float, base_revision: int = 0) -> Publish:
    return Publish.model_validate(
        {
            "type": "publish",
            "id": command_id,
            "base_revision": base_revision,
            "origin": "mouse",
            "command": {
                "type": "move_instance",
                "id": "wheel-fl",
                "pose": {
                    "position": {"x": x, "y": 0.1, "z": 0.05},
                    "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
                    "badge": "declared",
                    "source": {
                        "ref": "hosted workspace test fixture",
                        "declared_by": "test_hosted_workspace",
                        "declared_at": "2026-12-09T00:00:00Z",
                    },
                },
            },
        }
    )


def _synthetic_tag(
    *,
    os_kind: str = "linux",
    kernel_release: str = "6.8.0-pinned",
    arch: str = "x86_64",
    cpu_model: str = "Pinned Xeon",
    image_digest: str | None = PINNED_IMAGE_DIGEST,
    python_ver: str = "3.12.3",
    numpy_ver: str = "2.5.4",
    commit: str = "3d0575db12b2d4346ede997faf3fcf14a1750443",
    physics_threads: int = 1,
    solver_threads: int = 1,
) -> PlatformTag:
    return PlatformTag(
        os=OsTag(kind=os_kind, kernel_release=kernel_release),
        cpu=CpuTag(architecture=arch, model=cpu_model),
        image_digest=image_digest,
        engine=WheelEngine(
            name="mujoco",
            version="4.0.0",
            distribution="wheel",
            artifact_hash="sha256:" + "1" * 64,
        ),
        runtime=RuntimeTag(python=python_ver, numpy=numpy_ver),
        core_build=CoreBuildTag(commit=commit),
        compute=ComputeTag(
            integrator="euler",
            timestep_s=0.002,
            substeps_per_tick=1,
            solver={"solver": "newton", "iterations": 100.0},
        ),
        threads=ThreadTag(physics=physics_threads, solver=solver_threads),
    )


def _pinned_host_tag_with_digest(monkeypatch: pytest.MonkeyPatch, digest: str = PINNED_IMAGE_DIGEST) -> PlatformTag:
    """Configure `KINETRA_IMAGE_DIGEST` and clear `_fixed` cache so real `PreviewRun` carries a pinned digest."""
    import importlib
    pt_mod = importlib.import_module("kinetra_engine.run.platform_tag")

    monkeypatch.setenv("KINETRA_IMAGE_DIGEST", digest)
    pt_mod._fixed.cache_clear()
    try:
        return probe_host_platform_tag()
    finally:
        pass


# --- 1. H1 / H3 Pinned Linux x86-64 Platform-Tag Verification -------------------------------------------------


def test_platform_verifier_accepts_strict_h3_linux_x86_64_tag():
    ref = _synthetic_tag()
    clock = FakeClock(250.0)
    verifier = PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref, clock=clock)

    report = verifier.verify_host()
    assert report.verified is True
    assert report.component_count == len(PlatformTag.model_fields) == 8
    assert report.expected_os_kind == "linux"
    assert report.expected_cpu_architecture == "x86_64"
    assert report.require_image_digest is True
    assert report.mismatched_components == ()
    assert report.reasons == ()
    assert report.observed_tag == ref
    assert report.checked_at_s == 250.0


@pytest.mark.parametrize(
    "overrides,expected_component",
    [
        ({"os_kind": "macos"}, "os"),
        ({"kernel_release": "6.9.0-other"}, "os"),
        ({"arch": "arm64"}, "cpu"),
        ({"cpu_model": "Other CPU"}, "cpu"),
        ({"image_digest": None}, "image_digest"),
        ({"image_digest": ALT_IMAGE_DIGEST}, "image_digest"),
        ({"python_ver": "3.11.9"}, "runtime"),
        ({"commit": "0" * 40}, "core_build"),
        ({"physics_threads": 2}, "threads"),
    ],
)
def test_platform_verifier_detects_every_h1_component_drift(overrides, expected_component):
    ref = _synthetic_tag()
    drifted = _synthetic_tag(**overrides)
    verifier = PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: drifted)

    report = verifier.verify_host()
    assert report.verified is False
    assert expected_component in report.mismatched_components
    assert len(report.reasons) >= 1

    with pytest.raises(PlatformVerificationError) as exc_info:
        verifier.require_verified()
    assert expected_component in exc_info.value.mismatched_components


def test_platform_verifier_rejects_non_linux_x86_64_spec_construction():
    with pytest.raises(ValueError, match="Linux x86_64"):
        PinnedPlatformVerifier(ReferencePlatformSpec(os_kind="macos", cpu_architecture="arm64"))

    macos_tag = _synthetic_tag(os_kind="macos", arch="arm64")
    with pytest.raises(PlatformVerificationError) as exc_info:
        PinnedPlatformVerifier.strict_h3_from_tag(macos_tag)
    assert "os" in exc_info.value.mismatched_components
    assert "cpu" in exc_info.value.mismatched_components


def test_platform_verifier_reports_probe_failure_honestly_without_guessing():
    ref = _synthetic_tag()

    def broken_probe() -> PlatformTag:
        raise PlatformUnknown("uv.lock missing")

    verifier = PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=broken_probe)
    report = verifier.verify_host()
    assert report.verified is False
    assert report.observed_tag is None
    assert report.mismatched_components == ("platform_probe",)
    assert "uv.lock missing" in report.reasons[0]


def test_platform_verifier_live_host_probe_on_linux_x86_64(monkeypatch):
    import importlib
    pt_mod = importlib.import_module("kinetra_engine.run.platform_tag")

    try:
        tag = _pinned_host_tag_with_digest(monkeypatch, PINNED_IMAGE_DIGEST)
        assert tag.os.kind == "linux"
        assert tag.cpu.architecture == "x86_64"
        assert tag.image_digest == PINNED_IMAGE_DIGEST
        assert tag.threads == ThreadTag(physics=1, solver=1)

        verifier = PinnedPlatformVerifier.from_host(require_image_digest=True)
        report = verifier.verify_host()
        assert report.verified is True
        assert report.observed_tag == tag
    finally:
        monkeypatch.delenv("KINETRA_IMAGE_DIGEST", raising=False)
        pt_mod._fixed.cache_clear()


# --- 2. Project Persistence Adapters --------------------------------------------------------------------------


def test_in_memory_project_store_roundtrip_and_isolation(editable_project):
    clock = FakeClock(10.0)
    store = InMemoryProjectStore(clock=clock)

    meta = store.save("user-alice", "rover-1", editable_project, revision=3)
    assert meta.owner_id == "user-alice"
    assert meta.project_id == "rover-1"
    assert meta.project_hash == project_hash(editable_project)
    assert meta.revision == 3
    assert meta.saved_at_s == 10.0

    loaded = store.load("user-alice", "rover-1")
    assert loaded.project == editable_project
    assert loaded.project_hash == meta.project_hash

    # Owner isolation: Bob cannot read Alice's project
    with pytest.raises(PersistenceError, match="not found"):
        store.load("user-bob", "rover-1")

    assert [m.project_id for m in store.list_projects("user-alice")] == ["rover-1"]
    assert store.list_projects("user-bob") == ()
    assert store.check_health().ok is True

    assert store.delete("user-alice", "rover-1") is True
    assert store.delete("user-alice", "rover-1") is False


def test_filesystem_project_store_atomic_roundtrip_tamper_detection_and_traversal_guard(tmp_path, editable_project):
    clock = FakeClock(55.0)
    store = FilesystemProjectStore(tmp_path / "projects", clock=clock)

    meta = store.save("alice@example.com", "car-alpha", editable_project, revision=2)
    assert meta.project_hash == project_hash(editable_project)
    assert meta.size_bytes == len(dump_project(editable_project))

    loaded = store.load("alice@example.com", "car-alpha")
    assert loaded.project == editable_project
    assert [m.project_id for m in store.list_projects("alice@example.com")] == ["car-alpha"]
    assert store.check_health().ok is True

    # Tampering with persisted JSON breaks canonical hash verification on load
    stored_files = list((tmp_path / "projects").rglob("*.kinetra.json"))
    assert len(stored_files) == 1
    raw = stored_files[0].read_text(encoding="utf-8")
    # Flip last hex char of project_hash cleanly
    data = json.loads(raw)
    last = data["project_hash"][-1]
    data["project_hash"] = data["project_hash"][:-1] + ("0" if last != "0" else "1")
    stored_files[0].write_text(json.dumps(data, indent=2), encoding="utf-8")
    with pytest.raises(PersistenceError, match="hash_mismatch"):
        store.load("alice@example.com", "car-alpha")

    # Path traversal IDs rejected strictly by ID_PATTERN / owner validation
    with pytest.raises(ValueError, match="invalid project_id"):
        store.save("alice@example.com", "../escape", editable_project)
    with pytest.raises(ValueError, match="invalid owner_id"):
        store.save("../root", "car-alpha", editable_project)


def test_persistence_rejects_oversized_project(editable_project):
    size = len(dump_project(editable_project))
    store = InMemoryProjectStore(max_project_bytes=size - 1)
    with pytest.raises(QuotaExceededError) as exc_info:
        store.save("alice", "car-big", editable_project)
    assert exc_info.value.code == "project_too_large"


# --- 3. Resource Quota & Timeout Guards -----------------------------------------------------------------------


def test_quota_model_validation_rejects_invalid_bounds():
    with pytest.raises(ValueError, match="max_sessions_per_user"):
        WorkspaceQuota(max_active_sessions=2, max_sessions_per_user=3)
    with pytest.raises(ValueError, match="idle_timeout_s"):
        WorkspaceQuota(idle_timeout_s=500.0, max_session_wall_s=100.0)
    with pytest.raises(ValueError, match="run_wall_timeout_s"):
        WorkspaceQuota(run_wall_timeout_s=0.1)


def test_session_quotas_global_and_per_user_limits(editable_project):
    ref = _synthetic_tag()
    clock = FakeClock(0.0)
    quota = WorkspaceQuota(max_active_sessions=3, max_sessions_per_user=2)
    mgr = HostedWorkspaceManager(
        quota=quota,
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref, clock=clock),
        clock=clock,
    )

    s1 = mgr.create_session(owner_id="alice", project_id="p1", project=editable_project)
    s2 = mgr.create_session(owner_id="alice", project_id="p2", project=editable_project)

    # 3rd session for Alice exceeds per-user cap (2)
    with pytest.raises(QuotaExceededError) as exc_info:
        mgr.create_session(owner_id="alice", project_id="p3", project=editable_project)
    assert exc_info.value.code == "max_sessions_per_user"

    # Bob takes the 3rd global slot
    mgr.create_session(owner_id="bob", project_id="p1", project=editable_project)

    # Carol is blocked by global active session cap (3)
    with pytest.raises(QuotaExceededError) as exc_info:
        mgr.create_session(owner_id="carol", project_id="p1", project=editable_project)
    assert exc_info.value.code == "max_active_sessions"

    # Closing one of Alice's sessions frees both her quota and a global slot
    closed = mgr.close_session(s1.session_id)
    assert closed.state is SessionState.CLOSED
    s3 = mgr.create_session(owner_id="carol", project_id="p1", project=editable_project)
    assert s3.state is SessionState.ACTIVE
    assert mgr.get_session(s2.session_id).state is SessionState.ACTIVE


def test_session_idle_and_wall_clock_expiration_and_auto_save_on_reap(tmp_path, editable_project):
    ref = _synthetic_tag()
    clock = FakeClock(1000.0)
    store = FilesystemProjectStore(tmp_path / "store", clock=clock)
    quota = WorkspaceQuota(idle_timeout_s=60.0, max_session_wall_s=150.0)
    mgr = HostedWorkspaceManager(
        persistence=store,
        quota=quota,
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref, clock=clock),
        clock=clock,
    )

    snap = mgr.create_session(owner_id="alice", project_id="car-idle", project=editable_project)
    # Apply an unsaved edit at t=1030
    clock.advance(30.0)
    out = mgr.apply_message(snap.session_id, _move_wheel("cmd-1", x=0.25, base_revision=0), auto_persist=False)
    assert out.reply.type == "accepted" and out.reply.revision == 1
    assert mgr.get_session(snap.session_id).persisted_revision == 0

    # Advance 60s without activity -> idle expiration; reaping persists dirty changes first
    clock.advance(60.0)
    reaped = mgr.reap_expired_sessions()
    assert reaped == (snap.session_id,)
    expired_snap = mgr.get_session(snap.session_id)
    assert expired_snap.state is SessionState.EXPIRED_IDLE
    assert expired_snap.persisted_revision == 1
    assert store.load("alice", "car-idle").project_hash == expired_snap.project_hash

    with pytest.raises(SessionExpiredError):
        mgr.touch_session(snap.session_id)

    # Wall-clock expiration triggers even when session is actively touched every 40s
    s_wall = mgr.create_session(owner_id="alice", project_id="car-wall", project=editable_project)
    for _ in range(3):
        clock.advance(40.0)
        mgr.touch_session(s_wall.session_id)
    clock.advance(35.0)  # total elapsed = 155s >= 150s wall cap, idle = 35s < 60s
    assert mgr.get_session(s_wall.session_id).state is SessionState.EXPIRED_WALL


# --- 4. Hosted Session Lifecycle & Guarded PreviewRun Execution -----------------------------------------------


def test_workspace_session_edit_save_close_and_reopen_from_persistence(tmp_path, editable_project):
    ref = _synthetic_tag()
    clock = FakeClock(50.0)
    store = FilesystemProjectStore(tmp_path / "ws", clock=clock)
    mgr = HostedWorkspaceManager(
        persistence=store,
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref, clock=clock),
        clock=clock,
    )

    s1 = mgr.create_session(owner_id="alice", project_id="rover-a", project=editable_project)
    assert s1.revision == 0
    assert s1.platform_verified is True

    # Edit via Publish and verify snapshot + undo via Request
    out1 = mgr.apply_message(s1.session_id, _move_wheel("c1", x=0.35, base_revision=0), auto_persist=True)
    assert out1.reply.type == "accepted" and out1.reply.revision == 1
    doc_snap = mgr.document_snapshot(s1.session_id)
    assert doc_snap.revision == 1
    assert doc_snap.verdict is VerdictState.NONE

    out2 = mgr.apply_message(s1.session_id, Request(type="request", id="u1", action="undo", origin="mouse"))
    assert out2.reply.type == "accepted" and out2.reply.revision == 2

    out3 = mgr.apply_message(s1.session_id, Request(type="request", id="r1", action="redo", origin="mouse"))
    assert out3.reply.type == "accepted" and out3.reply.revision == 3

    saved_meta = mgr.save_session(s1.session_id)
    assert saved_meta.revision == 3
    mgr.close_session(s1.session_id)

    # Reopen from persistence without passing `project`
    s2 = mgr.create_session(owner_id="alice", project_id="rover-a", project=None)
    assert s2.project_hash == saved_meta.project_hash
    assert s2.persisted_revision == 0
    assert mgr.list_sessions(owner_id="alice") == (s2,)

    with pytest.raises(SessionNotFoundError):
        mgr.get_session("ws-doesnotexist")


def test_workspace_run_preview_with_real_mujoco_h1_tag_and_run_quotas(monkeypatch, runnable_project):
    import importlib
    pt_mod = importlib.import_module("kinetra_engine.run.platform_tag")

    try:
        host_tag = _pinned_host_tag_with_digest(monkeypatch, PINNED_IMAGE_DIGEST)
        verifier = PinnedPlatformVerifier.strict_h3_from_tag(host_tag)
        quota = WorkspaceQuota(max_runs_per_session=2, max_run_duration_s=1.0, max_concurrent_runs=1)
        mgr = HostedWorkspaceManager(quota=quota, platform_verifier=verifier)

        s = mgr.create_session(owner_id="alice", project_id="car-run", project=runnable_project)

        # Exceeding max_run_duration_s is refused before stepping MuJoCo
        with pytest.raises(QuotaExceededError) as exc_info:
            mgr.run_preview(s.session_id, duration_s=2.0)
        assert exc_info.value.code == "max_run_duration_s"

        # Two deterministic short preview runs produce identical H1-tagged trajectory hashes
        r1 = mgr.run_preview(s.session_id, run_id="r-det-1", duration_s=0.1, seed=42, frame_every_ticks=5)
        r2 = mgr.run_preview(s.session_id, run_id="r-det-2", duration_s=0.1, seed=42, frame_every_ticks=5)

        assert isinstance(r1, HostedRunRecord)
        assert r1.kind is RunKind.PREVIEW
        assert r1.is_authoritative_verdict is False  # V1 honesty
        assert r1.end_reason == "completed"
        assert r1.trajectory is not None
        assert r1.platform == r2.platform
        assert r1.trajectory.platform == r1.platform
        assert verifier.verify_tag(r1.platform).verified is True
        assert r1.trajectory.hash == r2.trajectory.hash
        assert r1.frame_count >= 2
        assert mgr.quota_usage().total_runs_executed == 2

        # Third run exceeds max_runs_per_session=2
        with pytest.raises(QuotaExceededError) as exc_info:
            mgr.run_preview(s.session_id, run_id="r-det-3", duration_s=0.1, seed=42)
        assert exc_info.value.code == "max_runs_per_session"
    finally:
        monkeypatch.delenv("KINETRA_IMAGE_DIGEST", raising=False)
        pt_mod._fixed.cache_clear()


def test_workspace_run_preview_enforces_wall_clock_timeout(monkeypatch, runnable_project):
    import importlib
    pt_mod = importlib.import_module("kinetra_engine.run.platform_tag")

    class AdvancingClock:
        def __init__(self) -> None:
            self.t = 10.0
            self.calls = 0

        def __call__(self) -> float:
            self.calls += 1
            # Advance rapidly once preview starts stepping
            if self.calls > 6:
                self.t += 5.0
            return self.t

    try:
        clock = AdvancingClock()
        host_tag = _pinned_host_tag_with_digest(monkeypatch, PINNED_IMAGE_DIGEST)
        verifier = PinnedPlatformVerifier.strict_h3_from_tag(host_tag, clock=clock)
        quota = WorkspaceQuota(run_wall_timeout_s=2.0, max_run_duration_s=5.0)
        mgr = HostedWorkspaceManager(quota=quota, platform_verifier=verifier, clock=clock)

        s = mgr.create_session(owner_id="alice", project_id="car-timeout", project=runnable_project)
        with pytest.raises(RunTimeoutError, match="exceeded wall-clock timeout"):
            mgr.run_preview(s.session_id, duration_s=1.0, seed=7, frame_every_ticks=1)

        # Slot is released cleanly after timeout
        assert mgr.quota_usage().active_runs == 0
    finally:
        monkeypatch.delenv("KINETRA_IMAGE_DIGEST", raising=False)
        pt_mod._fixed.cache_clear()


def test_quota_guard_blocks_concurrent_runs_beyond_cap(editable_project):
    quota = WorkspaceQuota(max_concurrent_runs=1)
    guard = WorkspaceQuotaGuard(quota)
    ref = _synthetic_tag()
    mgr = HostedWorkspaceManager(
        quota=quota,
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref),
    )
    s1 = mgr.create_session(owner_id="alice", project_id="p1", project=editable_project)
    s2 = mgr.create_session(owner_id="bob", project_id="p2", project=editable_project)
    raw_s1 = mgr._sessions[s1.session_id]
    raw_s2 = mgr._sessions[s2.session_id]

    guard.acquire_run_slot(raw_s1, run_id="r1", duration_s=1.0)
    with pytest.raises(QuotaExceededError) as exc_same:
        guard.acquire_run_slot(raw_s1, run_id="r2", duration_s=1.0)
    assert exc_same.value.code == "session_run_in_progress"

    with pytest.raises(QuotaExceededError) as exc_global:
        guard.acquire_run_slot(raw_s2, run_id="r3", duration_s=1.0)
    assert exc_global.value.code == "max_concurrent_runs"

    guard.release_run_slot(raw_s1)
    guard.acquire_run_slot(raw_s2, run_id="r3", duration_s=1.0)
    guard.release_run_slot(raw_s2)
    assert guard.active_runs == 0
    assert guard.total_runs_executed == 2


# --- 5. Health (Liveness) and Readiness Probes ----------------------------------------------------------------


def test_health_and_readiness_probes_reflect_platform_storage_capacity_and_drain(editable_project):
    ref = _synthetic_tag()
    current_tag = [ref]
    clock = FakeClock(100.0)
    quota = WorkspaceQuota(max_active_sessions=1, max_sessions_per_user=1)
    mgr = HostedWorkspaceManager(
        quota=quota,
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(
            ref, tag_provider=lambda: current_tag[0], clock=clock
        ),
        clock=clock,
    )

    clock.advance(25.0)
    live = mgr.liveness_probe()
    assert live.status is ProbeStatus.HEALTHY
    assert live.uptime_s == 25.0
    assert live.draining is False

    ready = mgr.readiness_probe()
    assert ready.ready is True
    assert ready.status is ProbeStatus.READY
    assert ready.platform.verified is True
    assert all(c.ok for c in ready.checks)

    # 1. Capacity exhausted -> readiness becomes NOT_READY while liveness remains HEALTHY
    s1 = mgr.create_session(owner_id="alice", project_id="p1", project=editable_project)
    ready_full = mgr.readiness_probe()
    assert ready_full.ready is False
    assert ready_full.status is ProbeStatus.NOT_READY
    assert any(c.name == "capacity" and not c.ok for c in ready_full.checks)
    assert mgr.liveness_probe().status is ProbeStatus.HEALTHY
    mgr.close_session(s1.session_id)
    assert mgr.readiness_probe().ready is True

    # 2. Drain mode -> liveness DEGRADED, readiness NOT_READY, new sessions blocked
    mgr.begin_drain()
    assert mgr.liveness_probe().status is ProbeStatus.DEGRADED
    ready_drain = mgr.readiness_probe()
    assert ready_drain.ready is False
    assert any(c.name == "drain" and not c.ok for c in ready_drain.checks)
    with pytest.raises(HostedWorkspaceError, match="draining"):
        mgr.create_session(owner_id="alice", project_id="p2", project=editable_project)
    mgr.resume_accepting()
    assert mgr.readiness_probe().ready is True

    # 3. Platform drift -> readiness NOT_READY and session creation blocked
    current_tag[0] = _synthetic_tag(image_digest=ALT_IMAGE_DIGEST)
    ready_drift = mgr.readiness_probe()
    assert ready_drift.ready is False
    assert ready_drift.platform.verified is False
    assert any(c.name == "platform_h1_h3" and not c.ok for c in ready_drift.checks)
    with pytest.raises(PlatformVerificationError):
        mgr.create_session(owner_id="alice", project_id="p2", project=editable_project)


def test_readiness_probe_fails_closed_when_persistence_unhealthy():
    ref = _synthetic_tag()

    class UnhealthyStore(InMemoryProjectStore):
        def check_health(self) -> ProbeCheck:
            return ProbeCheck(name="persistence", ok=False, detail="disk full")

    mgr = HostedWorkspaceManager(
        persistence=UnhealthyStore(),
        platform_verifier=PinnedPlatformVerifier.strict_h3_from_tag(ref, tag_provider=lambda: ref),
    )
    ready = mgr.readiness_probe()
    assert ready.ready is False
    assert ready.status is ProbeStatus.NOT_READY
    assert any(c.name == "persistence" and not c.ok for c in ready.checks)


def test_hosted_run_record_rejects_v1_and_h1_violations():
    ref = _synthetic_tag()
    with pytest.raises(ValueError, match="V1"):
        HostedRunRecord(
            run_id="r1",
            session_id="ws-1234",
            project_id="car",
            revision=0,
            kind=RunKind.PREVIEW,
            seed=0,
            duration_s=1.0,
            wall_elapsed_s=0.1,
            frame_count=1,
            last_tick=0,
            end_reason="failed",
            trajectory=None,
            platform=ref,
            is_authoritative_verdict=True,
        )
    with pytest.raises(ValueError, match="H1"):
        HostedRunRecord(
            run_id="r2",
            session_id="ws-1234",
            project_id="car",
            revision=0,
            kind=RunKind.PREVIEW,
            seed=0,
            duration_s=1.0,
            wall_elapsed_s=0.1,
            frame_count=1,
            last_tick=0,
            end_reason="completed",
            trajectory=None,
            platform=ref,
        )
