"""Server-authoritative multi-actor cooperative building session (N-04, #265)."""

from .models import (
    DEFAULT_LOG_MAX_REVISIONS,
    DEFAULT_PRESENCE_TTL_S,
    DEFAULT_REMEMBERED_COMMANDS_MAX,
    DEFAULT_SOFT_LOCK_TTL_S,
    ActorPresence,
    CoopApplied,
    CoopCommandRecord,
    CoopConflict,
    CoopConflictCode,
    CoopOutcome,
    CoopSnapshot,
    PresenceUpdate,
    Vec3,
)
from .session import CoopSession, CoopSubscription
from .targets import WORLD_PLANET_REF, CommandTargets, conflicting_refs, extract_command_targets, relativize_command

__all__ = [
    "ActorPresence",
    "CommandTargets",
    "CoopApplied",
    "CoopCommandRecord",
    "CoopConflict",
    "CoopConflictCode",
    "CoopOutcome",
    "CoopSession",
    "CoopSnapshot",
    "CoopSubscription",
    "DEFAULT_LOG_MAX_REVISIONS",
    "DEFAULT_PRESENCE_TTL_S",
    "DEFAULT_REMEMBERED_COMMANDS_MAX",
    "DEFAULT_SOFT_LOCK_TTL_S",
    "PresenceUpdate",
    "Vec3",
    "WORLD_PLANET_REF",
    "conflicting_refs",
    "extract_command_targets",
    "relativize_command",
]
