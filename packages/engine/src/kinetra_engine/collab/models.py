"""Data models for N-04 cooperative building sessions (`kinetra_engine.collab`).

Implements the server-authoritative cooperative editing contract decided in
`docs/decisions/networking.md` (N-D1, section 5.1):
- Total-order command sequencing tagged with `actor_id` and `origin`.
- Optimistic base-revision conflict reporting with clear Korean conflict reasons.
- Per-actor undo/redo by command ID without clobbering other actors' unrelated edits.
- Ephemeral presence (cursor, selection, soft-lock lease hints) isolated from document
  revision, edit history, and verdict validity (rules D5, D7).
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field

from kinetra_core import (
    MAX_COMMAND_ID_LENGTH,
    Accepted,
    Applied,
    Command,
    Origin,
    Project,
    ProjectChanges,
    Reason,
    Ref,
    Rejected,
    Snapshot,
    VerdictState,
)
from kinetra_core.conventions import ID_PATTERN

DEFAULT_SOFT_LOCK_TTL_S = 5.0
"""Default soft-lock presence lease duration in seconds (`docs/decisions/networking.md` 5.1; badge: 기본값)."""

DEFAULT_PRESENCE_TTL_S = 15.0
"""Default ephemeral presence inactivity timeout in seconds (badge: 기본값)."""

DEFAULT_LOG_MAX_REVISIONS = 256
"""Default maximum number of recent `CoopApplied` entries kept for catch-up replay (badge: 기본값)."""

DEFAULT_REMEMBERED_COMMANDS_MAX = 4096
"""Default maximum number of command IDs remembered for C6 idempotency (badge: 기본값)."""

_ActorId = Annotated[str, Field(min_length=1, max_length=64)]
_CommandId = Annotated[str, Field(min_length=1, max_length=MAX_COMMAND_ID_LENGTH)]
_ProjectId = Annotated[str, Field(pattern=ID_PATTERN)]
_Revision = Annotated[int, Field(strict=True, ge=0)]
_FiniteFloat = Annotated[float, Field(allow_inf_nan=False)]


class CoopConflictCode(StrEnum):
    """Machine-readable conflict/rejection categories for cooperative editing."""

    STALE_TARGET = "stale_target"
    BASE_AHEAD = "base_ahead"
    VALIDATION_FAILED = "validation_failed"
    UNDO_CONFLICT = "undo_conflict"
    REDO_CONFLICT = "redo_conflict"
    NOTHING_TO_UNDO = "nothing_to_undo"
    NOTHING_TO_REDO = "nothing_to_redo"
    ID_REUSED = "id_reused"
    UNKNOWN_COMMAND_ID = "unknown_command_id"
    UNAUTHORIZED_ACTOR = "unauthorized_actor"


class CoopConflict(BaseModel):
    """Structured conflict details with a clear Korean explanation for the client UI."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    code: CoopConflictCode
    message: str = Field(min_length=1)
    conflict_revision: _Revision
    conflicting_actor_id: _ActorId | None = None
    conflicting_command_id: _CommandId | None = None
    refs: tuple[Ref, ...] = ()
    reasons: tuple[Reason, ...] = ()


class CoopCommandRecord(BaseModel):
    """One total-order applied revision in a cooperative building session."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    sequence: Annotated[int, Field(strict=True, ge=1)]
    revision: Annotated[int, Field(strict=True, ge=1)]
    command_id: _CommandId
    actor_id: _ActorId
    origin: Origin
    cause: Literal["publish", "undo", "redo"]
    base_revision: _Revision
    command: Command
    inverse: Command
    target_refs: tuple[Ref, ...] = ()
    target_command_id: _CommandId | None = None


class CoopApplied(BaseModel):
    """Server-authoritative broadcast emitted for every accepted state-changing revision."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    sequence: Annotated[int, Field(strict=True, ge=1)]
    revision: Annotated[int, Field(strict=True, ge=1)]
    command_id: _CommandId
    actor_id: _ActorId
    origin: Origin
    cause: Literal["publish", "undo", "redo"]
    command: Command
    changes: ProjectChanges
    verdict: VerdictState
    target_command_id: _CommandId | None = None

    def to_applied(self) -> Applied:
        """Convert to the core protocol `Applied` wire model (`kinetra_core.protocol`)."""
        return Applied(
            type="applied",
            revision=self.revision,
            id=self.command_id,
            cause=self.cause,
            origin=self.origin,
            command=self.command,
            changes=self.changes,
            verdict=self.verdict,
        )


class CoopOutcome(BaseModel):
    """Authoritative result returned to the submitting actor for publish/undo/redo."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    accepted: bool
    command_id: _CommandId
    actor_id: _ActorId
    revision: _Revision
    reply: Accepted | Rejected
    applied: CoopApplied | None = None
    conflict: CoopConflict | None = None
    noop: bool = False
    idempotent_replay: bool = False


class Vec3(BaseModel):
    """3D vector in Kinetra world coordinates (right-handed, +Z up, metres)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    x: _FiniteFloat
    y: _FiniteFloat
    z: _FiniteFloat


class PresenceUpdate(BaseModel):
    """Ephemeral presence payload sent by an actor (cursor, selection, soft-lock hints)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    display_name: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    cursor_world: Vec3 | None = None
    ray_direction: Vec3 | None = None
    selected_refs: tuple[Ref, ...] = ()
    active_tool: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    soft_lock_refs: tuple[Ref, ...] = ()


class ActorPresence(BaseModel):
    """Latest coalesced ephemeral presence snapshot for one actor."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    actor_id: _ActorId
    display_name: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    cursor_world: Vec3 | None = None
    ray_direction: Vec3 | None = None
    selected_refs: tuple[Ref, ...] = ()
    active_tool: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    soft_lock_refs: tuple[Ref, ...] = ()
    lease_expires_at: _FiniteFloat | None = None
    updated_at: _FiniteFloat


class CoopSnapshot(BaseModel):
    """Point-in-time document and presence snapshot for joining or resyncing actors."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    project_id: _ProjectId
    epoch: Annotated[str, Field(min_length=1)]
    revision: _Revision
    verdict: VerdictState
    project: Project
    presences: tuple[ActorPresence, ...] = ()

    def to_protocol_snapshot(self) -> Snapshot:
        """Convert document state to the core protocol `Snapshot` wire model."""
        return Snapshot(
            type="snapshot",
            project_id=self.project_id,
            epoch=self.epoch,
            revision=self.revision,
            verdict=self.verdict,
            project=self.project,
        )
