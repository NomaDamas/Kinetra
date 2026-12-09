"""Hosted authoring workspace core (M-08, #246).

Provides:
- Session lifecycle management (`HostedWorkspaceManager`) backed by `kinetra_engine.protocol.Document`
  and `kinetra_core.projectfile` canonical persistence.
- Per-session and global resource quota + idle/wall-clock timeout guards (`WorkspaceQuota`,
  `WorkspaceQuotaGuard`).
- Pluggable project persistence adapter (`ProjectPersistenceAdapter`, `InMemoryProjectStore`,
  `FilesystemProjectStore`) using `kinetra_core.projectfile` (`dump_project`/`parse_project`/
  `save_project`/`open_project`) with integrity hash verification and atomic saves.
- H1/H3 pinned Linux x86-64 platform-tag verification (`PinnedPlatformVerifier`,
  `PlatformVerificationReport`, `probe_host_platform_tag`) consistent with
  `docs/decisions/engine.md` 5.4절 and `kinetra_engine.leaderboard.ReferencePlatformSpec`.
- Health (liveness) and readiness probes (`HealthProbeReport`, `ReadinessProbeReport`,
  `ProbeStatus`) reporting explicit status, capacity, and platform-verification checks.
"""

from .workspace import (
    DEFAULT_IDLE_TIMEOUT_S,
    DEFAULT_MAX_ACTIVE_SESSIONS,
    DEFAULT_MAX_CONCURRENT_RUNS,
    DEFAULT_MAX_PROJECT_BYTES,
    DEFAULT_MAX_RUN_DURATION_S,
    DEFAULT_MAX_RUNS_PER_SESSION,
    DEFAULT_MAX_SESSION_WALL_S,
    DEFAULT_MAX_SESSIONS_PER_USER,
    FilesystemProjectStore,
    HealthProbeReport,
    HostedRunRecord,
    HostedWorkspaceError,
    HostedWorkspaceManager,
    InMemoryProjectStore,
    PersistenceError,
    PinnedPlatformVerifier,
    PlatformVerificationError,
    PlatformVerificationReport,
    ProbeCheck,
    ProbeStatus,
    ProjectMetadata,
    ProjectPersistenceAdapter,
    QuotaExceededError,
    QuotaUsageSnapshot,
    ReadinessProbeReport,
    RunTimeoutError,
    SessionExpiredError,
    SessionNotFoundError,
    SessionState,
    WorkspaceQuota,
    WorkspaceQuotaGuard,
    WorkspaceSession,
    WorkspaceSessionSnapshot,
    probe_host_platform_tag,
)

__all__ = [
    "DEFAULT_IDLE_TIMEOUT_S",
    "DEFAULT_MAX_ACTIVE_SESSIONS",
    "DEFAULT_MAX_CONCURRENT_RUNS",
    "DEFAULT_MAX_PROJECT_BYTES",
    "DEFAULT_MAX_RUN_DURATION_S",
    "DEFAULT_MAX_RUNS_PER_SESSION",
    "DEFAULT_MAX_SESSION_WALL_S",
    "DEFAULT_MAX_SESSIONS_PER_USER",
    "FilesystemProjectStore",
    "HealthProbeReport",
    "HostedRunRecord",
    "HostedWorkspaceError",
    "HostedWorkspaceManager",
    "InMemoryProjectStore",
    "PersistenceError",
    "PinnedPlatformVerifier",
    "PlatformVerificationError",
    "PlatformVerificationReport",
    "ProbeCheck",
    "ProbeStatus",
    "ProjectMetadata",
    "ProjectPersistenceAdapter",
    "QuotaExceededError",
    "QuotaUsageSnapshot",
    "ReadinessProbeReport",
    "RunTimeoutError",
    "SessionExpiredError",
    "SessionNotFoundError",
    "SessionState",
    "WorkspaceQuota",
    "WorkspaceQuotaGuard",
    "WorkspaceSession",
    "WorkspaceSessionSnapshot",
    "probe_host_platform_tag",
]
