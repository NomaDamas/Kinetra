"""Hosted authoring workspace core (M-08, #246).

Implements the server-side core for browser-based authoring without local installation:

1. **H1/H3 pinned Linux x86-64 platform-tag verification (`PinnedPlatformVerifier`)**:
   - Reads the running process's 8-component `PlatformTag` (`kinetra_engine.run.platform_tag`)
     and validates it against the pinned H3 reference platform specification
     (`linux` + `x86_64` + pinned `image_digest` + single-threaded `(1, 1)` physics/solver +
     pinned engine/runtime/core_build).
   - Never fabricates or guesses missing components (`PlatformUnknown` fails verification).
   - Reuses `kinetra_engine.leaderboard.ReferencePlatformSpec` so hosted workspace runs and
     official leaderboard/tournament re-simulations share one H1/H3 invariant.

2. **Resource quota and timeout guard (`WorkspaceQuota`, `WorkspaceQuotaGuard`)**:
   - Enforces global active session limit, per-user active session limit, per-session and global
     concurrent simulation run limits, per-session run count and simulated-duration caps,
     project payload byte-size caps, idle inactivity TTL, and maximum session wall-clock lifetime.
   - All limits are explicit engineering defaults (value badge: `기본값`), configurable by the
     operator, never silently bypassed.

3. **Project persistence adapter (`ProjectPersistenceAdapter`)**:
   - Clean protocol with two concrete implementations: `InMemoryProjectStore` (for ephemeral/test
     deployments) and `FilesystemProjectStore` (atomic write-and-replace via
     `kinetra_core.projectfile.save_project` / `open_project`).
   - Serializes via `kinetra_core.projectfile` (`.kinetra.json`) with canonical SHA-256 integrity
     hashes (`project_hash` + `definitions`), rejecting corrupted/tampered payloads and path
     traversal IDs (`ID_PATTERN` enforced).

4. **Hosted workspace session manager (`HostedWorkspaceManager`)**:
   - Creates, loads, edits (`Publish` / `Request` through `kinetra_engine.protocol.Document`),
     persists, executes guarded preview runs (`PreviewRun`), and closes/evicts sessions.
   - Records every run's `PlatformTag` and `TrajectoryEvidence` (H1: never returns an untagged hash)
     and marks single-run previews honestly as previews (V1: never claims verdict authority).

5. **Health and readiness probes (`HealthProbeReport`, `ReadinessProbeReport`)**:
   - Liveness (`liveness_probe`): checks process/manager liveness and active counters.
   - Readiness (`readiness_probe`): checks H1/H3 platform verification, persistence adapter
     health, capacity headroom, and drain state. Fails closed (`NOT_READY`) when the host fails
     pinned platform verification, storage is unreachable, or the manager is draining/at capacity.
"""

from __future__ import annotations

import hashlib
import math
import os
import re
import secrets
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Protocol, runtime_checkable

import mujoco
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    PlatformTag,
    Project,
    Publish,
    Request,
    RunCompleted,
    RunEnded,
    RunKind,
    RunStopped,
    Snapshot,
    TrajectoryEvidence,
    VerdictState,
    dump_project,
    open_project,
    parse_project,
    project_hash,
    save_project,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.projectfile import PROJECT_FILE_SUFFIX, ProjectFile, ProjectFileError

from ..leaderboard.models import ReferencePlatformError, ReferencePlatformSpec
from ..protocol.document import Document, Outcome
from ..run.platform_tag import PlatformUnknown, platform_tag
from ..run.preview import PreviewRun

# --- Engineering default limits (value badge: 기본값) ---------------------------------------------------------

DEFAULT_MAX_ACTIVE_SESSIONS = 32
"""Default cap on concurrent active hosted sessions on one node (badge: 기본값)."""

DEFAULT_MAX_SESSIONS_PER_USER = 4
"""Default cap on concurrent active sessions owned by one user (badge: 기본값)."""

DEFAULT_MAX_CONCURRENT_RUNS = 4
"""Default cap on simultaneous simulation runs across all sessions on one node (badge: 기본값)."""

DEFAULT_MAX_RUNS_PER_SESSION = 64
"""Default cumulative simulation runs allowed in one session before renewal (badge: 기본값)."""

DEFAULT_MAX_RUN_DURATION_S = 30.0
"""Default cap on simulated duration (seconds) of a single hosted preview run (badge: 기본값)."""

DEFAULT_MAX_PROJECT_BYTES = 4 * 1024 * 1024
"""Default maximum serialized `.kinetra.json` size in bytes per project (4 MiB; badge: 기본값)."""

DEFAULT_IDLE_TIMEOUT_S = 1800.0
"""Default inactivity timeout before a hosted session expires (30 min; badge: 기본값)."""

DEFAULT_MAX_SESSION_WALL_S = 14400.0
"""Default hard wall-clock lifetime of a hosted session (4 h; badge: 기본값)."""

_MIN_RUN_WALL_TIMEOUT_S = 1.0
DEFAULT_RUN_WALL_TIMEOUT_S = 60.0
"""Default wall-clock deadline (seconds) for one preview simulation execution (badge: 기본값)."""

_OWNER_ID_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$")
_SESSION_ID_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{3,63}$")
_PROJECT_ID_RE = re.compile(ID_PATTERN)
_MINIMAL_PROBE_MJCF = "<mujoco model='kinetra_platform_probe'><worldbody/></mujoco>"

_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveFloat = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegativeFloat = Annotated[float, Field(allow_inf_nan=False, ge=0)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=256)]
_Sha256 = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Errors ---------------------------------------------------------------------------------------------------


class HostedWorkspaceError(Exception):
    """Base error for the hosted workspace subsystem."""


class QuotaExceededError(HostedWorkspaceError):
    """A session, user, payload, or simulation resource quota was exceeded."""

    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(f"[{code}] {message}")


class SessionNotFoundError(HostedWorkspaceError):
    """The requested hosted workspace session does not exist."""


class SessionExpiredError(HostedWorkspaceError):
    """The session has expired (idle or wall-clock timeout) or been closed."""


class RunTimeoutError(HostedWorkspaceError):
    """A hosted simulation run exceeded its wall-clock deadline."""


class PersistenceError(HostedWorkspaceError):
    """A project persistence operation failed (I/O, corruption, or integrity check)."""


class PlatformVerificationError(HostedWorkspaceError):
    """The host runtime failed H1/H3 pinned Linux x86-64 platform-tag verification."""

    def __init__(self, message: str, *, mismatched_components: tuple[str, ...] = ()) -> None:
        self.mismatched_components = mismatched_components
        super().__init__(message)


# --- Enums & Pydantic data models -----------------------------------------------------------------------------


class SessionState(StrEnum):
    ACTIVE = "active"
    EXPIRED_IDLE = "expired_idle"
    EXPIRED_WALL = "expired_wall"
    CLOSED = "closed"


class ProbeStatus(StrEnum):
    HEALTHY = "healthy"
    DEGRADED = "degraded"
    UNHEALTHY = "unhealthy"
    READY = "ready"
    NOT_READY = "not_ready"


class WorkspaceQuota(_Strict):
    """Configurable resource and timeout guardrails for a hosted workspace node (badge: 기본값)."""

    max_active_sessions: _PositiveInt = DEFAULT_MAX_ACTIVE_SESSIONS
    max_sessions_per_user: _PositiveInt = DEFAULT_MAX_SESSIONS_PER_USER
    max_concurrent_runs: _PositiveInt = DEFAULT_MAX_CONCURRENT_RUNS
    max_runs_per_session: _PositiveInt = DEFAULT_MAX_RUNS_PER_SESSION
    max_run_duration_s: _PositiveFloat = DEFAULT_MAX_RUN_DURATION_S
    run_wall_timeout_s: _PositiveFloat = DEFAULT_RUN_WALL_TIMEOUT_S
    max_project_bytes: _PositiveInt = DEFAULT_MAX_PROJECT_BYTES
    idle_timeout_s: _PositiveFloat = DEFAULT_IDLE_TIMEOUT_S
    max_session_wall_s: _PositiveFloat = DEFAULT_MAX_SESSION_WALL_S

    @model_validator(mode="after")
    def _validate_bounds(self) -> WorkspaceQuota:
        if self.max_sessions_per_user > self.max_active_sessions:
            raise ValueError(
                f"max_sessions_per_user ({self.max_sessions_per_user}) cannot exceed "
                f"max_active_sessions ({self.max_active_sessions})"
            )
        if self.idle_timeout_s > self.max_session_wall_s:
            raise ValueError(
                f"idle_timeout_s ({self.idle_timeout_s}) cannot exceed "
                f"max_session_wall_s ({self.max_session_wall_s})"
            )
        if self.run_wall_timeout_s < _MIN_RUN_WALL_TIMEOUT_S:
            raise ValueError(f"run_wall_timeout_s must be >= {_MIN_RUN_WALL_TIMEOUT_S}")
        return self


class QuotaUsageSnapshot(_Strict):
    """Instantaneous resource usage across the hosted workspace manager."""

    active_sessions: _NonNegativeInt
    max_active_sessions: _PositiveInt
    active_runs: _NonNegativeInt
    max_concurrent_runs: _PositiveInt
    distinct_owners: _NonNegativeInt
    total_sessions_created: _NonNegativeInt
    total_sessions_expired: _NonNegativeInt
    total_runs_executed: _NonNegativeInt


class ProjectMetadata(_Strict):
    """Metadata for a persisted project stored in a `ProjectPersistenceAdapter`."""

    owner_id: _NonEmpty
    project_id: Annotated[str, Field(pattern=ID_PATTERN)]
    project_hash: _Sha256
    size_bytes: _PositiveInt
    revision: _NonNegativeInt
    saved_at_s: _NonNegativeFloat


class HostedRunRecord(_Strict):
    """Outcome of a single hosted preview run (V1: preview only, never an authoritative verdict)."""

    run_id: _NonEmpty
    session_id: _NonEmpty
    project_id: Annotated[str, Field(pattern=ID_PATTERN)]
    revision: _NonNegativeInt
    kind: RunKind
    seed: int
    duration_s: _PositiveFloat
    wall_elapsed_s: _NonNegativeFloat
    frame_count: _PositiveInt
    last_tick: _NonNegativeInt
    end_reason: str
    trajectory: TrajectoryEvidence | None
    platform: PlatformTag
    is_authoritative_verdict: bool = False

    @model_validator(mode="after")
    def _validate_honesty(self) -> HostedRunRecord:
        if self.is_authoritative_verdict:
            raise ValueError("Hosted single-run preview cannot be marked as an authoritative verdict (V1)")
        if self.end_reason in {"completed", "stopped"} and self.trajectory is None:
            raise ValueError("H1 requires a tagged TrajectoryEvidence on completed/stopped runs")
        if self.trajectory is not None and self.trajectory.platform != self.platform:
            raise ValueError("H1 violation: trajectory.platform must equal run platform")
        return self


class WorkspaceSessionSnapshot(_Strict):
    """Immutable view of a hosted workspace session's state and resource usage."""

    session_id: _NonEmpty
    owner_id: _NonEmpty
    project_id: Annotated[str, Field(pattern=ID_PATTERN)]
    state: SessionState
    revision: _NonNegativeInt
    verdict: VerdictState
    project_hash: _Sha256
    project_bytes: _PositiveInt
    created_at_s: _NonNegativeFloat
    last_activity_at_s: _NonNegativeFloat
    idle_expires_at_s: _NonNegativeFloat
    wall_expires_at_s: _NonNegativeFloat
    runs_executed: _NonNegativeInt
    active_run_id: str | None
    persisted_revision: _NonNegativeInt | None
    platform_verified: bool


class PlatformVerificationReport(_Strict):
    """Result of H1/H3 pinned Linux x86-64 platform-tag verification."""

    verified: bool
    checked_at_s: _NonNegativeFloat
    expected_os_kind: str
    expected_cpu_architecture: str
    require_image_digest: bool
    observed_tag: PlatformTag | None
    mismatched_components: tuple[str, ...]
    reasons: tuple[str, ...]
    component_count: int = len(PlatformTag.model_fields)


class ProbeCheck(_Strict):
    """One named check inside a liveness or readiness probe report."""

    name: _NonEmpty
    ok: bool
    detail: _NonEmpty


class HealthProbeReport(_Strict):
    """Liveness probe response for orchestrators (Kubernetes/systemd/reverse proxy)."""

    status: ProbeStatus
    checked_at_s: _NonNegativeFloat
    uptime_s: _NonNegativeFloat
    draining: bool
    usage: QuotaUsageSnapshot
    checks: tuple[ProbeCheck, ...]


class ReadinessProbeReport(_Strict):
    """Readiness probe response; `READY` only when platform, persistence, and capacity checks pass."""

    status: ProbeStatus
    ready: bool
    checked_at_s: _NonNegativeFloat
    draining: bool
    platform: PlatformVerificationReport
    usage: QuotaUsageSnapshot
    checks: tuple[ProbeCheck, ...]


# --- Validation helpers ---------------------------------------------------------------------------------------


def _validate_owner_id(owner_id: str) -> str:
    if not isinstance(owner_id, str) or not _OWNER_ID_RE.fullmatch(owner_id):
        raise ValueError(f"invalid owner_id {owner_id!r}")
    return owner_id


def _validate_project_id(project_id: str) -> str:
    if not isinstance(project_id, str) or not _PROJECT_ID_RE.fullmatch(project_id):
        raise ValueError(f"invalid project_id {project_id!r}: must match {ID_PATTERN}")
    return project_id


def _validate_session_id(session_id: str) -> str:
    if not isinstance(session_id, str) or not _SESSION_ID_RE.fullmatch(session_id):
        raise ValueError(f"invalid session_id {session_id!r}")
    return session_id


def _owner_storage_key(owner_id: str) -> str:
    """Collision-free, filesystem-safe directory slug derived from `owner_id` (prevents traversal)."""
    digest = hashlib.sha256(owner_id.encode("utf-8")).hexdigest()[:32]
    return f"owner-{digest}"


# --- H1 / H3 Pinned Linux x86-64 Platform-Tag Verifier --------------------------------------------------------


def probe_host_platform_tag(*, substeps_per_tick: int = 1) -> PlatformTag:
    """Inspect the running process and return its real 8-component H1 `PlatformTag`.

    Compiles a minimal empty MJCF model so component ⑦ (`compute`) is read directly from the
    installed MuJoCo binary without inventing any value. Raises `PlatformUnknown` if any
    required component cannot be read.
    """
    model = mujoco.MjModel.from_xml_string(_MINIMAL_PROBE_MJCF)
    return platform_tag(model, substeps_per_tick=substeps_per_tick)


class PinnedPlatformVerifier:
    """Verifies that a hosted worker satisfies the H1/H3 pinned Linux x86-64 platform contract.

    By default enforces strict H3 (`os.kind == 'linux'`, `cpu.architecture == 'x86_64'`,
    pinned `KINETRA_IMAGE_DIGEST`, `threads == (1, 1)`), plus optional pinning of exact
    kernel release, CPU model, `image_digest`, `engine`, `runtime`, and `core_build` via
    `ReferencePlatformSpec`.
    """

    def __init__(
        self,
        spec: ReferencePlatformSpec | None = None,
        *,
        tag_provider: Callable[[], PlatformTag] = probe_host_platform_tag,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._spec = spec if spec is not None else ReferencePlatformSpec(
            os_kind="linux",
            cpu_architecture="x86_64",
            require_image_digest=True,
        )
        if self._spec.os_kind != "linux" or self._spec.cpu_architecture != "x86_64":
            raise ValueError(
                "Hosted workspace H1/H3 verifier only supports Linux x86_64 reference specs "
                f"(got os_kind={self._spec.os_kind!r}, cpu_architecture={self._spec.cpu_architecture!r})"
            )
        self._tag_provider = tag_provider
        self._clock = clock

    @classmethod
    def strict_h3_from_tag(
        cls,
        reference_tag: PlatformTag,
        *,
        pin_cpu_model: bool = True,
        tag_provider: Callable[[], PlatformTag] = probe_host_platform_tag,
        clock: Callable[[], float] = time.monotonic,
    ) -> PinnedPlatformVerifier:
        """Build a strict H3 verifier pinned to all components ①–⑥ and ⑧ of `reference_tag`."""
        try:
            spec = ReferencePlatformSpec.strict_h3(reference_tag, pin_cpu_model=pin_cpu_model)
        except ReferencePlatformError as e:
            raise PlatformVerificationError(str(e), mismatched_components=e.mismatched_components) from None
        return cls(spec, tag_provider=tag_provider, clock=clock)

    @classmethod
    def from_host(
        cls,
        *,
        require_image_digest: bool = True,
        pin_cpu_model: bool = True,
        tag_provider: Callable[[], PlatformTag] = probe_host_platform_tag,
        clock: Callable[[], float] = time.monotonic,
    ) -> PinnedPlatformVerifier:
        """Pin to the currently running Linux x86-64 host's observed platform tag."""
        try:
            observed = tag_provider()
        except PlatformUnknown as e:
            raise PlatformVerificationError(f"cannot probe host platform tag: {e}") from None
        if observed.os.kind != "linux" or observed.cpu.architecture != "x86_64":
            mismatched = tuple(
                c
                for c, bad in (("os", observed.os.kind != "linux"), ("cpu", observed.cpu.architecture != "x86_64"))
                if bad
            )
            raise PlatformVerificationError(
                f"host platform ({observed.os.kind}/{observed.cpu.architecture}) is not Linux x86_64",
                mismatched_components=mismatched,
            )
        try:
            spec = (
                ReferencePlatformSpec.strict_h3(observed, pin_cpu_model=pin_cpu_model)
                if require_image_digest
                else ReferencePlatformSpec.from_platform_tag(
                    observed, pin_cpu_model=pin_cpu_model, require_image_digest=False
                )
            )
        except ReferencePlatformError as e:
            raise PlatformVerificationError(str(e), mismatched_components=e.mismatched_components) from None
        return cls(spec, tag_provider=tag_provider, clock=clock)

    @property
    def spec(self) -> ReferencePlatformSpec:
        return self._spec

    def verify_tag(self, observed: PlatformTag) -> PlatformVerificationReport:
        """Verify an observed `PlatformTag` against the pinned Linux x86-64 reference spec."""
        now = self._clock()
        mismatched = list(self._spec.check(observed))
        reasons: list[str] = []

        if observed.os.kind != "linux":
            reasons.append(f"os.kind={observed.os.kind!r} (expected 'linux')")
        elif self._spec.kernel_release is not None and observed.os.kernel_release != self._spec.kernel_release:
            reasons.append(
                f"os.kernel_release={observed.os.kernel_release!r} (expected {self._spec.kernel_release!r})"
            )

        if observed.cpu.architecture != "x86_64":
            reasons.append(f"cpu.architecture={observed.cpu.architecture!r} (expected 'x86_64')")
        elif self._spec.cpu_model is not None and observed.cpu.model != self._spec.cpu_model:
            reasons.append(f"cpu.model={observed.cpu.model!r} (expected {self._spec.cpu_model!r})")

        if self._spec.require_image_digest and observed.image_digest is None:
            reasons.append("image_digest is missing (KINETRA_IMAGE_DIGEST required for H3 pinned container)")
        elif self._spec.image_digest is not None and observed.image_digest != self._spec.image_digest:
            reasons.append(f"image_digest={observed.image_digest!r} (expected {self._spec.image_digest!r})")

        if self._spec.engine is not None and observed.engine != self._spec.engine:
            reasons.append("engine component does not match pinned reference")
        if self._spec.runtime is not None and observed.runtime != self._spec.runtime:
            reasons.append("runtime component does not match pinned reference")
        if self._spec.core_build is not None and observed.core_build != self._spec.core_build:
            reasons.append("core_build commit does not match pinned reference")
        if observed.threads != self._spec.threads:
            reasons.append(
                f"threads=({observed.threads.physics}, {observed.threads.solver}) "
                f"(expected ({self._spec.threads.physics}, {self._spec.threads.solver}))"
            )

        return PlatformVerificationReport(
            verified=len(mismatched) == 0,
            checked_at_s=now,
            expected_os_kind=self._spec.os_kind,
            expected_cpu_architecture=self._spec.cpu_architecture,
            require_image_digest=self._spec.require_image_digest,
            observed_tag=observed,
            mismatched_components=tuple(mismatched),
            reasons=tuple(reasons),
        )

    def verify_host(self) -> PlatformVerificationReport:
        """Probe the current host and verify its `PlatformTag`."""
        now = self._clock()
        try:
            observed = self._tag_provider()
        except PlatformUnknown as e:
            return PlatformVerificationReport(
                verified=False,
                checked_at_s=now,
                expected_os_kind=self._spec.os_kind,
                expected_cpu_architecture=self._spec.cpu_architecture,
                require_image_digest=self._spec.require_image_digest,
                observed_tag=None,
                mismatched_components=("platform_probe",),
                reasons=(f"platform tag probe failed: {e}",),
            )
        return self.verify_tag(observed)

    def require_verified(self, observed: PlatformTag | None = None) -> PlatformVerificationReport:
        """Verify `observed` (or probe the host) and raise `PlatformVerificationError` on mismatch."""
        report = self.verify_host() if observed is None else self.verify_tag(observed)
        if not report.verified:
            raise PlatformVerificationError(
                "H1/H3 pinned Linux x86-64 platform verification failed: " + "; ".join(report.reasons),
                mismatched_components=report.mismatched_components,
            )
        return report


# --- Project Persistence Adapter ------------------------------------------------------------------------------


@runtime_checkable
class ProjectPersistenceAdapter(Protocol):
    """Storage boundary for hosted workspace projects (`.kinetra.json` canonical envelope)."""

    def save(
        self,
        owner_id: str,
        project_id: str,
        project: Project,
        *,
        revision: int = 0,
    ) -> ProjectMetadata: ...

    def load(self, owner_id: str, project_id: str) -> ProjectFile: ...

    def delete(self, owner_id: str, project_id: str) -> bool: ...

    def list_projects(self, owner_id: str) -> tuple[ProjectMetadata, ...]: ...

    def check_health(self) -> ProbeCheck: ...


class InMemoryProjectStore:
    """Thread-safe in-memory project persistence adapter using canonical `.kinetra.json` bytes."""

    def __init__(
        self,
        *,
        max_project_bytes: int = DEFAULT_MAX_PROJECT_BYTES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_project_bytes < 1:
            raise ValueError("max_project_bytes must be >= 1")
        self._max_project_bytes = max_project_bytes
        self._clock = clock
        self._lock = threading.RLock()
        self._blobs: dict[tuple[str, str], tuple[bytes, ProjectMetadata]] = {}

    def save(
        self,
        owner_id: str,
        project_id: str,
        project: Project,
        *,
        revision: int = 0,
    ) -> ProjectMetadata:
        _validate_owner_id(owner_id)
        _validate_project_id(project_id)
        if revision < 0:
            raise ValueError("revision must be >= 0")
        raw = dump_project(project)
        if len(raw) > self._max_project_bytes:
            raise QuotaExceededError(
                "project_too_large",
                f"serialized project is {len(raw)} bytes (limit: {self._max_project_bytes} bytes)",
            )
        parsed = parse_project(raw)
        meta = ProjectMetadata(
            owner_id=owner_id,
            project_id=project_id,
            project_hash=parsed.project_hash,
            size_bytes=len(raw),
            revision=revision,
            saved_at_s=self._clock(),
        )
        with self._lock:
            self._blobs[(owner_id, project_id)] = (raw, meta)
        return meta

    def load(self, owner_id: str, project_id: str) -> ProjectFile:
        _validate_owner_id(owner_id)
        _validate_project_id(project_id)
        with self._lock:
            entry = self._blobs.get((owner_id, project_id))
        if entry is None:
            raise PersistenceError(f"project {project_id!r} not found for owner {owner_id!r}")
        raw, _ = entry
        try:
            return parse_project(raw)
        except ProjectFileError as e:
            raise PersistenceError(f"corrupted persisted project {project_id!r}: {e}") from None

    def delete(self, owner_id: str, project_id: str) -> bool:
        _validate_owner_id(owner_id)
        _validate_project_id(project_id)
        with self._lock:
            return self._blobs.pop((owner_id, project_id), None) is not None

    def list_projects(self, owner_id: str) -> tuple[ProjectMetadata, ...]:
        _validate_owner_id(owner_id)
        with self._lock:
            items = [meta for (oid, _), (_, meta) in self._blobs.items() if oid == owner_id]
        items.sort(key=lambda m: m.project_id)
        return tuple(items)

    def check_health(self) -> ProbeCheck:
        with self._lock:
            count = len(self._blobs)
        return ProbeCheck(name="persistence", ok=True, detail=f"in-memory store ready ({count} projects)")


class FilesystemProjectStore:
    """Filesystem-backed project persistence adapter using atomic `kinetra_core.projectfile` saves.

    Layout: `<root>/<owner-sha256-slug>/<project_id>.kinetra.json`
    """

    def __init__(
        self,
        root: str | os.PathLike[str],
        *,
        max_project_bytes: int = DEFAULT_MAX_PROJECT_BYTES,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if max_project_bytes < 1:
            raise ValueError("max_project_bytes must be >= 1")
        self._root = Path(root).resolve()
        self._root.mkdir(parents=True, exist_ok=True)
        self._max_project_bytes = max_project_bytes
        self._clock = clock
        self._lock = threading.RLock()
        self._revisions: dict[tuple[str, str], tuple[int, float]] = {}

    @property
    def root(self) -> Path:
        return self._root

    def _project_path(self, owner_id: str, project_id: str) -> Path:
        _validate_owner_id(owner_id)
        _validate_project_id(project_id)
        owner_dir = (self._root / _owner_storage_key(owner_id)).resolve()
        target = (owner_dir / f"{project_id}{PROJECT_FILE_SUFFIX}").resolve()
        if not target.is_relative_to(self._root):
            raise PersistenceError(f"resolved path escapes persistence root for project {project_id!r}")
        return target

    def save(
        self,
        owner_id: str,
        project_id: str,
        project: Project,
        *,
        revision: int = 0,
    ) -> ProjectMetadata:
        if revision < 0:
            raise ValueError("revision must be >= 0")
        raw = dump_project(project)
        if len(raw) > self._max_project_bytes:
            raise QuotaExceededError(
                "project_too_large",
                f"serialized project is {len(raw)} bytes (limit: {self._max_project_bytes} bytes)",
            )
        target = self._project_path(owner_id, project_id)
        with self._lock:
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                pfile = save_project(project, target)
            except OSError as e:
                raise PersistenceError(f"failed to save project {project_id!r}: {e}") from None
            saved_at = self._clock()
            self._revisions[(owner_id, project_id)] = (revision, saved_at)
            size_bytes = target.stat().st_size
        return ProjectMetadata(
            owner_id=owner_id,
            project_id=project_id,
            project_hash=pfile.project_hash,
            size_bytes=size_bytes,
            revision=revision,
            saved_at_s=saved_at,
        )

    def load(self, owner_id: str, project_id: str) -> ProjectFile:
        target = self._project_path(owner_id, project_id)
        with self._lock:
            if not target.is_file():
                raise PersistenceError(f"project {project_id!r} not found for owner {owner_id!r}")
            size_bytes = target.stat().st_size
            if size_bytes > self._max_project_bytes:
                raise QuotaExceededError(
                    "project_too_large",
                    f"persisted project {project_id!r} is {size_bytes} bytes (limit: {self._max_project_bytes} bytes)",
                )
            try:
                return open_project(target)
            except (OSError, ProjectFileError) as e:
                raise PersistenceError(f"failed to load project {project_id!r}: {e}") from None

    def delete(self, owner_id: str, project_id: str) -> bool:
        target = self._project_path(owner_id, project_id)
        with self._lock:
            self._revisions.pop((owner_id, project_id), None)
            try:
                target.unlink()
                return True
            except FileNotFoundError:
                return False
            except OSError as e:
                raise PersistenceError(f"failed to delete project {project_id!r}: {e}") from None

    def list_projects(self, owner_id: str) -> tuple[ProjectMetadata, ...]:
        _validate_owner_id(owner_id)
        owner_dir = (self._root / _owner_storage_key(owner_id)).resolve()
        if not owner_dir.is_dir():
            return ()
        results: list[ProjectMetadata] = []
        with self._lock:
            for path in sorted(owner_dir.glob(f"*{PROJECT_FILE_SUFFIX}")):
                if not path.is_file():
                    continue
                pid = path.name.removesuffix(PROJECT_FILE_SUFFIX)
                if not _PROJECT_ID_RE.fullmatch(pid):
                    continue
                try:
                    pfile = open_project(path)
                except (OSError, ProjectFileError):
                    continue
                rev, saved_at = self._revisions.get((owner_id, pid), (0, 0.0))
                results.append(
                    ProjectMetadata(
                        owner_id=owner_id,
                        project_id=pid,
                        project_hash=pfile.project_hash,
                        size_bytes=path.stat().st_size,
                        revision=rev,
                        saved_at_s=saved_at,
                    )
                )
        return tuple(results)

    def check_health(self) -> ProbeCheck:
        try:
            if not self._root.is_dir():
                return ProbeCheck(name="persistence", ok=False, detail=f"persistence root missing: {self._root}")
            probe_file = self._root / f".health-{secrets.token_hex(6)}.tmp"
            fd = os.open(probe_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            try:
                os.write(fd, b"ok")
            finally:
                os.close(fd)
            probe_file.unlink(missing_ok=True)
            return ProbeCheck(name="persistence", ok=True, detail=f"filesystem store writable at {self._root}")
        except OSError as e:
            return ProbeCheck(name="persistence", ok=False, detail=f"filesystem store unavailable: {e}")


# --- Resource Quota & Timeout Guard ---------------------------------------------------------------------------


class WorkspaceQuotaGuard:
    """Tracks and enforces session, user, payload, concurrency, and timeout limits."""

    def __init__(
        self,
        quota: WorkspaceQuota | None = None,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._quota = quota if quota is not None else WorkspaceQuota()
        self._clock = clock
        self._lock = threading.RLock()
        self._active_runs: int = 0
        self._session_active_run: dict[str, str] = {}
        self._total_runs_executed: int = 0

    @property
    def quota(self) -> WorkspaceQuota:
        return self._quota

    @property
    def active_runs(self) -> int:
        with self._lock:
            return self._active_runs

    @property
    def total_runs_executed(self) -> int:
        with self._lock:
            return self._total_runs_executed

    def check_project_size(self, project: Project) -> int:
        """Return serialized `.kinetra.json` byte size or raise `QuotaExceededError`."""
        size = len(dump_project(project))
        if size > self._quota.max_project_bytes:
            raise QuotaExceededError(
                "project_too_large",
                f"project payload is {size} bytes (max {self._quota.max_project_bytes} bytes)",
            )
        return size

    def check_session_admission(
        self,
        owner_id: str,
        *,
        active_sessions_total: int,
        active_sessions_for_owner: int,
    ) -> None:
        if active_sessions_total >= self._quota.max_active_sessions:
            raise QuotaExceededError(
                "max_active_sessions",
                f"node active session limit reached ({active_sessions_total}/{self._quota.max_active_sessions})",
            )
        if active_sessions_for_owner >= self._quota.max_sessions_per_user:
            raise QuotaExceededError(
                "max_sessions_per_user",
                f"owner {owner_id!r} active session limit reached "
                f"({active_sessions_for_owner}/{self._quota.max_sessions_per_user})",
            )

    def check_session_expiration(self, session: WorkspaceSession, *, now: float | None = None) -> SessionState:
        """Return `ACTIVE` or the specific expiration state if idle or wall-clock TTL elapsed."""
        if session.state is not SessionState.ACTIVE:
            return session.state
        t = self._clock() if now is None else now
        if t - session.created_at_s >= self._quota.max_session_wall_s:
            return SessionState.EXPIRED_WALL
        if t - session.last_activity_at_s >= self._quota.idle_timeout_s:
            return SessionState.EXPIRED_IDLE
        return SessionState.ACTIVE

    def acquire_run_slot(
        self,
        session: WorkspaceSession,
        *,
        run_id: str,
        duration_s: float,
    ) -> None:
        if not math.isfinite(duration_s) or duration_s <= 0:
            raise ValueError(f"duration_s must be finite and > 0 (got {duration_s!r})")
        if duration_s > self._quota.max_run_duration_s:
            raise QuotaExceededError(
                "max_run_duration_s",
                f"requested duration_s={duration_s} exceeds cap {self._quota.max_run_duration_s}s",
            )
        with self._lock:
            if session.runs_executed >= self._quota.max_runs_per_session:
                raise QuotaExceededError(
                    "max_runs_per_session",
                    f"session {session.session_id!r} reached max runs ({self._quota.max_runs_per_session})",
                )
            if session.session_id in self._session_active_run:
                raise QuotaExceededError(
                    "session_run_in_progress",
                    f"session {session.session_id!r} already has an active run "
                    f"{self._session_active_run[session.session_id]!r}",
                )
            if self._active_runs >= self._quota.max_concurrent_runs:
                raise QuotaExceededError(
                    "max_concurrent_runs",
                    f"node concurrent run limit reached ({self._active_runs}/{self._quota.max_concurrent_runs})",
                )
            self._active_runs += 1
            self._session_active_run[session.session_id] = run_id

    def release_run_slot(self, session: WorkspaceSession, *, counted: bool = True) -> None:
        with self._lock:
            if self._session_active_run.pop(session.session_id, None) is not None:
                self._active_runs = max(0, self._active_runs - 1)
            if counted:
                self._total_runs_executed += 1

    def active_run_id_for(self, session_id: str) -> str | None:
        with self._lock:
            return self._session_active_run.get(session_id)


# --- Hosted Workspace Session & Manager -----------------------------------------------------------------------


@dataclass
class WorkspaceSession:
    """Mutable server-side state for one active hosted authoring session."""

    session_id: str
    owner_id: str
    project_id: str
    document: Document
    created_at_s: float
    last_activity_at_s: float
    project_bytes: int
    state: SessionState = SessionState.ACTIVE
    runs_executed: int = 0
    persisted_revision: int | None = None
    last_run: HostedRunRecord | None = None
    platform_verified: bool = False


class HostedWorkspaceManager:
    """Hosted authoring workspace orchestrator (M-08, #246).

    Combines session management, quota/timeout enforcement, canonical project persistence,
    H1/H3 pinned Linux x86-64 platform verification, and liveness/readiness probes.
    """

    def __init__(
        self,
        *,
        persistence: ProjectPersistenceAdapter | None = None,
        quota: WorkspaceQuota | None = None,
        platform_verifier: PinnedPlatformVerifier | None = None,
        require_verified_platform: bool = True,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._clock = clock
        self._started_at_s = self._clock()
        self._quota_guard = WorkspaceQuotaGuard(quota, clock=clock)
        self._persistence: ProjectPersistenceAdapter = (
            persistence
            if persistence is not None
            else InMemoryProjectStore(max_project_bytes=self._quota_guard.quota.max_project_bytes, clock=clock)
        )
        self._platform_verifier = (
            platform_verifier if platform_verifier is not None else PinnedPlatformVerifier(clock=clock)
        )
        self._require_verified_platform = require_verified_platform
        self._lock = threading.RLock()
        self._sessions: dict[str, WorkspaceSession] = {}
        self._draining = False
        self._total_sessions_created = 0
        self._total_sessions_expired = 0

    @property
    def quota(self) -> WorkspaceQuota:
        return self._quota_guard.quota

    @property
    def persistence(self) -> ProjectPersistenceAdapter:
        return self._persistence

    @property
    def platform_verifier(self) -> PinnedPlatformVerifier:
        return self._platform_verifier

    @property
    def draining(self) -> bool:
        with self._lock:
            return self._draining

    def begin_drain(self) -> None:
        """Stop accepting new sessions/runs and mark readiness probe `NOT_READY`."""
        with self._lock:
            self._draining = True

    def resume_accepting(self) -> None:
        """Exit drain mode and resume accepting new sessions/runs."""
        with self._lock:
            self._draining = False

    def verify_platform(self) -> PlatformVerificationReport:
        """Run the H1/H3 pinned Linux x86-64 platform-tag verification check."""
        return self._platform_verifier.verify_host()

    def create_session(
        self,
        *,
        owner_id: str,
        project_id: str,
        project: Project | None = None,
        session_id: str | None = None,
        persist_initial: bool = True,
    ) -> WorkspaceSessionSnapshot:
        """Open a new hosted authoring session, either from `project` or loaded from persistence."""
        _validate_owner_id(owner_id)
        _validate_project_id(project_id)
        sid = f"ws-{secrets.token_hex(8)}" if session_id is None else _validate_session_id(session_id)

        with self._lock:
            if self._draining:
                raise HostedWorkspaceError("hosted workspace is draining and not accepting new sessions")
            self._reap_expired_locked()
            if sid in self._sessions:
                raise HostedWorkspaceError(f"session_id {sid!r} already exists")

            if self._require_verified_platform:
                platform_report = self._platform_verifier.require_verified()
            else:
                platform_report = self._platform_verifier.verify_host()

            active = [s for s in self._sessions.values() if s.state is SessionState.ACTIVE]
            owner_active = sum(1 for s in active if s.owner_id == owner_id)
            self._quota_guard.check_session_admission(
                owner_id,
                active_sessions_total=len(active),
                active_sessions_for_owner=owner_active,
            )

            loaded_from_store = False
            if project is None:
                pfile = self._persistence.load(owner_id, project_id)
                resolved_project = pfile.project
                loaded_from_store = True
            else:
                resolved_project = project

            size_bytes = self._quota_guard.check_project_size(resolved_project)
            now = self._clock()
            doc = Document(project_id, resolved_project)
            persisted_rev: int | None = 0 if loaded_from_store else None
            if persist_initial and not loaded_from_store:
                self._persistence.save(owner_id, project_id, resolved_project, revision=0)
                persisted_rev = 0

            session = WorkspaceSession(
                session_id=sid,
                owner_id=owner_id,
                project_id=project_id,
                document=doc,
                created_at_s=now,
                last_activity_at_s=now,
                project_bytes=size_bytes,
                persisted_revision=persisted_rev,
                platform_verified=platform_report.verified,
            )
            self._sessions[sid] = session
            self._total_sessions_created += 1
            return self._snapshot_locked(session)

    def get_session(self, session_id: str) -> WorkspaceSessionSnapshot:
        """Return a snapshot of `session_id` (reflecting any expiration)."""
        with self._lock:
            session = self._get_or_raise_locked(session_id)
            self._refresh_state_locked(session)
            return self._snapshot_locked(session)

    def list_sessions(
        self,
        *,
        owner_id: str | None = None,
        include_inactive: bool = False,
    ) -> tuple[WorkspaceSessionSnapshot, ...]:
        """List hosted sessions, reaping expired sessions first."""
        if owner_id is not None:
            _validate_owner_id(owner_id)
        with self._lock:
            self._reap_expired_locked()
            out: list[WorkspaceSessionSnapshot] = []
            for sid in sorted(self._sessions):
                s = self._sessions[sid]
                if owner_id is not None and s.owner_id != owner_id:
                    continue
                if not include_inactive and s.state is not SessionState.ACTIVE:
                    continue
                out.append(self._snapshot_locked(s))
            return tuple(out)

    def touch_session(self, session_id: str) -> WorkspaceSessionSnapshot:
        """Extend the session's idle deadline (never extends the hard wall-clock deadline)."""
        with self._lock:
            session = self._require_active_locked(session_id)
            session.last_activity_at_s = self._clock()
            return self._snapshot_locked(session)

    def document_snapshot(self, session_id: str) -> Snapshot:
        """Return the protocol `Snapshot` for the active session's document."""
        with self._lock:
            session = self._require_active_locked(session_id)
            session.last_activity_at_s = self._clock()
            return session.document.snapshot()

    def apply_message(
        self,
        session_id: str,
        message: Publish | Request,
        *,
        auto_persist: bool = False,
    ) -> Outcome:
        """Apply a `Publish` or `Request` command to the session's document with quota checks."""
        with self._lock:
            session = self._require_active_locked(session_id)
            previous_project = session.document.project
            outcome = (
                session.document.publish(message)
                if isinstance(message, Publish)
                else session.document.request(message)
            )
            now = self._clock()
            session.last_activity_at_s = now

            if outcome.applied is not None:
                size_bytes = len(dump_project(session.document.project))
                if size_bytes > self._quota_guard.quota.max_project_bytes:
                    # Roll back by restoring the pre-edit document revision cleanly when an edit blows past the cap.
                    # This guarantees persisted and in-memory projects never violate `max_project_bytes`.
                    restored = Document(session.project_id, previous_project)
                    session.document = restored
                    raise QuotaExceededError(
                        "project_too_large",
                        f"edit resulted in {size_bytes} bytes (max {self._quota_guard.quota.max_project_bytes} bytes)",
                    )
                session.project_bytes = size_bytes
                if auto_persist:
                    self._persistence.save(
                        session.owner_id,
                        session.project_id,
                        session.document.project,
                        revision=session.document.revision,
                    )
                    session.persisted_revision = session.document.revision
            return outcome

    def save_session(self, session_id: str) -> ProjectMetadata:
        """Persist the active session's current `Project` via the configured persistence adapter."""
        with self._lock:
            session = self._require_active_locked(session_id)
            meta = self._persistence.save(
                session.owner_id,
                session.project_id,
                session.document.project,
                revision=session.document.revision,
            )
            session.persisted_revision = session.document.revision
            session.project_bytes = meta.size_bytes
            session.last_activity_at_s = self._clock()
            return meta

    def close_session(self, session_id: str, *, persist: bool = True) -> WorkspaceSessionSnapshot:
        """Gracefully close a session, optionally persisting unsaved changes first."""
        with self._lock:
            session = self._get_or_raise_locked(session_id)
            self._refresh_state_locked(session)
            if session.state is SessionState.ACTIVE:
                if persist and session.persisted_revision != session.document.revision:
                    self._persistence.save(
                        session.owner_id,
                        session.project_id,
                        session.document.project,
                        revision=session.document.revision,
                    )
                    session.persisted_revision = session.document.revision
                session.state = SessionState.CLOSED
                session.last_activity_at_s = self._clock()
            return self._snapshot_locked(session)

    def reap_expired_sessions(self, *, persist_dirty: bool = True) -> tuple[str, ...]:
        """Expire all sessions past their idle or wall-clock TTL; returns expired session IDs."""
        with self._lock:
            return self._reap_expired_locked(persist_dirty=persist_dirty)

    def run_preview(
        self,
        session_id: str,
        *,
        run_id: str | None = None,
        duration_s: float = 1.0,
        seed: int = 0,
        frame_every_ticks: int = 1,
        wall_timeout_s: float | None = None,
    ) -> HostedRunRecord:
        """Execute a quota- and timeout-guarded single-run preview (`RunKind.PREVIEW`) for `session_id`.

        Enforces:
        - Active (non-expired) session and node not draining.
        - H1/H3 pinned Linux x86-64 platform-tag verification on the run's actual `PlatformTag`
          when `require_verified_platform=True`.
        - Per-session and node-global concurrency, run-count, simulated-duration, and wall-clock
          timeout caps.
        - V1 honesty: `is_authoritative_verdict` is always `False`.
        """
        rid = f"run-{secrets.token_hex(6)}" if run_id is None else run_id
        effective_wall_timeout = (
            self._quota_guard.quota.run_wall_timeout_s if wall_timeout_s is None else wall_timeout_s
        )
        if not math.isfinite(effective_wall_timeout) or effective_wall_timeout <= 0:
            raise ValueError(f"wall_timeout_s must be finite and > 0 (got {effective_wall_timeout!r})")
        effective_wall_timeout = min(effective_wall_timeout, self._quota_guard.quota.run_wall_timeout_s)

        with self._lock:
            if self._draining:
                raise HostedWorkspaceError("hosted workspace is draining and not accepting new runs")
            session = self._require_active_locked(session_id)
            self._quota_guard.acquire_run_slot(session, run_id=rid, duration_s=duration_s)
            project = session.document.project
            project_id = session.project_id
            revision = session.document.revision
            session.last_activity_at_s = self._clock()

        start_wall = self._clock()
        counted = False
        try:
            preview = PreviewRun(
                project,
                run_id=rid,
                project_id=project_id,
                revision=revision,
                kind=RunKind.PREVIEW,
                duration_s=duration_s,
                seed=seed,
                frame_every_ticks=frame_every_ticks,
            )
            run_platform = preview.started.platform
            if self._require_verified_platform:
                self._platform_verifier.require_verified(run_platform)

            frame_count = 0
            run_ended: RunEnded | None = None
            for item in preview:
                if self._clock() - start_wall > effective_wall_timeout:
                    raise RunTimeoutError(
                        f"run {rid!r} exceeded wall-clock timeout ({effective_wall_timeout:.2f}s)"
                    )
                if isinstance(item, RunEnded):
                    run_ended = item
                else:
                    frame_count += 1

            if run_ended is None:
                raise HostedWorkspaceError(f"run {rid!r} terminated without emitting RunEnded")

            trajectory: TrajectoryEvidence | None = None
            if isinstance(run_ended.end, (RunCompleted, RunStopped)):
                trajectory = run_ended.end.trajectory

            elapsed_s = max(0.0, self._clock() - start_wall)
            record = HostedRunRecord(
                run_id=rid,
                session_id=session_id,
                project_id=project_id,
                revision=revision,
                kind=RunKind.PREVIEW,
                seed=seed,
                duration_s=duration_s,
                wall_elapsed_s=elapsed_s,
                frame_count=frame_count,
                last_tick=run_ended.last_tick,
                end_reason=run_ended.end.reason,
                trajectory=trajectory,
                platform=run_platform,
                is_authoritative_verdict=False,
            )
            counted = True
            with self._lock:
                session.runs_executed += 1
                session.last_run = record
                session.last_activity_at_s = self._clock()
            return record
        finally:
            self._quota_guard.release_run_slot(session, counted=counted)

    def quota_usage(self) -> QuotaUsageSnapshot:
        """Return live quota consumption counters."""
        with self._lock:
            self._reap_expired_locked()
            active = [s for s in self._sessions.values() if s.state is SessionState.ACTIVE]
            return QuotaUsageSnapshot(
                active_sessions=len(active),
                max_active_sessions=self._quota_guard.quota.max_active_sessions,
                active_runs=self._quota_guard.active_runs,
                max_concurrent_runs=self._quota_guard.quota.max_concurrent_runs,
                distinct_owners=len({s.owner_id for s in active}),
                total_sessions_created=self._total_sessions_created,
                total_sessions_expired=self._total_sessions_expired,
                total_runs_executed=self._quota_guard.total_runs_executed,
            )

    def liveness_probe(self) -> HealthProbeReport:
        """Health (liveness) probe: verifies the workspace manager loop and internal state are alive."""
        now = self._clock()
        usage = self.quota_usage()
        with self._lock:
            draining = self._draining
        checks = (
            ProbeCheck(name="process", ok=True, detail="hosted workspace manager alive"),
            ProbeCheck(
                name="sessions",
                ok=True,
                detail=f"{usage.active_sessions}/{usage.max_active_sessions} active sessions",
            ),
            ProbeCheck(
                name="runs",
                ok=True,
                detail=f"{usage.active_runs}/{usage.max_concurrent_runs} concurrent runs",
            ),
        )
        status = ProbeStatus.DEGRADED if draining else ProbeStatus.HEALTHY
        return HealthProbeReport(
            status=status,
            checked_at_s=now,
            uptime_s=max(0.0, now - self._started_at_s),
            draining=draining,
            usage=usage,
            checks=checks,
        )

    def readiness_probe(self) -> ReadinessProbeReport:
        """Readiness probe: `READY` only when not draining, platform verified, storage healthy, and capacity available."""
        now = self._clock()
        usage = self.quota_usage()
        with self._lock:
            draining = self._draining

        platform_report = self._platform_verifier.verify_host()
        persistence_check = self._persistence.check_health()
        has_session_capacity = usage.active_sessions < usage.max_active_sessions
        platform_ok = platform_report.verified if self._require_verified_platform else True

        checks = (
            ProbeCheck(
                name="drain",
                ok=not draining,
                detail="accepting traffic" if not draining else "node is draining",
            ),
            ProbeCheck(
                name="platform_h1_h3",
                ok=platform_ok,
                detail=(
                    "pinned Linux x86_64 platform verified"
                    if platform_report.verified
                    else (
                        "platform verification bypassed (require_verified_platform=False): "
                        + "; ".join(platform_report.reasons)
                        if not self._require_verified_platform
                        else "platform verification failed: " + "; ".join(platform_report.reasons)
                    )
                ),
            ),
            persistence_check,
            ProbeCheck(
                name="capacity",
                ok=has_session_capacity,
                detail=(
                    f"{usage.max_active_sessions - usage.active_sessions} session slots available"
                    if has_session_capacity
                    else f"session capacity exhausted ({usage.active_sessions}/{usage.max_active_sessions})"
                ),
            ),
        )
        ready = all(c.ok for c in checks)
        return ReadinessProbeReport(
            status=ProbeStatus.READY if ready else ProbeStatus.NOT_READY,
            ready=ready,
            checked_at_s=now,
            draining=draining,
            platform=platform_report,
            usage=usage,
            checks=checks,
        )

    # --- Internal locked helpers ------------------------------------------------------------------------------

    def _get_or_raise_locked(self, session_id: str) -> WorkspaceSession:
        session = self._sessions.get(session_id)
        if session is None:
            raise SessionNotFoundError(f"unknown hosted workspace session {session_id!r}")
        return session

    def _refresh_state_locked(self, session: WorkspaceSession, *, persist_dirty: bool = True) -> bool:
        """Update `session.state` if expired; returns True iff it transitioned out of ACTIVE."""
        if session.state is not SessionState.ACTIVE:
            return False
        new_state = self._quota_guard.check_session_expiration(session)
        if new_state is SessionState.ACTIVE:
            return False
        if persist_dirty and session.persisted_revision != session.document.revision:
            try:
                self._persistence.save(
                    session.owner_id,
                    session.project_id,
                    session.document.project,
                    revision=session.document.revision,
                )
                session.persisted_revision = session.document.revision
            except HostedWorkspaceError:
                pass
        session.state = new_state
        self._total_sessions_expired += 1
        return True

    def _reap_expired_locked(self, *, persist_dirty: bool = True) -> tuple[str, ...]:
        expired: list[str] = []
        for sid, session in self._sessions.items():
            if self._refresh_state_locked(session, persist_dirty=persist_dirty):
                expired.append(sid)
        expired.sort()
        return tuple(expired)

    def _require_active_locked(self, session_id: str) -> WorkspaceSession:
        session = self._get_or_raise_locked(session_id)
        self._refresh_state_locked(session)
        if session.state is not SessionState.ACTIVE:
            raise SessionExpiredError(
                f"hosted workspace session {session_id!r} is not active (state={session.state.value})"
            )
        return session

    def _snapshot_locked(self, session: WorkspaceSession) -> WorkspaceSessionSnapshot:
        return WorkspaceSessionSnapshot(
            session_id=session.session_id,
            owner_id=session.owner_id,
            project_id=session.project_id,
            state=session.state,
            revision=session.document.revision,
            verdict=session.document.verdict,
            project_hash=project_hash(session.document.project),
            project_bytes=session.project_bytes,
            created_at_s=session.created_at_s,
            last_activity_at_s=session.last_activity_at_s,
            idle_expires_at_s=session.last_activity_at_s + self._quota_guard.quota.idle_timeout_s,
            wall_expires_at_s=session.created_at_s + self._quota_guard.quota.max_session_wall_s,
            runs_executed=session.runs_executed,
            active_run_id=self._quota_guard.active_run_id_for(session.session_id),
            persisted_revision=session.persisted_revision,
            platform_verified=session.platform_verified,
        )
