"""Server-authoritative multi-actor cooperative building session (N-04, #265).

Design (`docs/decisions/networking.md` N-D1, section 5.1):
- Single authoritative `Project` owned by `CoopSession`; every edit passes through
  `kinetra_core.validate_command` (C1, C4) in a strict total order protected by a lock.
- Optimistic concurrency on `base_revision`:
  - `base_revision > revision` -> rejected (`BASE_AHEAD`) with a Korean explanation.
  - `base_revision < revision` -> checks intervening revisions for entity-level WW/WR/RW
    conflicts (`STALE_TARGET`) before validating against the current document; disjoint
    concurrent edits apply cleanly without conflict.
- Per-actor undo/redo by command ID (or actor-local LIFO when `command_id` is omitted):
  - Never silently clobbers another actor's subsequent edits to the same entity.
  - Strips fragile absolute list indices when unrelated edits have occurred since the
    original command, then validates the inverse/re-applied command against the current
    project so global physics/geometry invariants (overlap, floating, snap) always hold.
- Ephemeral presence (cursor, ray, selection, soft-lock hints):
  - Coalesced per actor with TTL expiry, never mutating document revision, history, or
    verdict validity (D5, D7).
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import re
import threading
import time
import uuid
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass

from pydantic import TypeAdapter

from kinetra_core import (
    Accepted,
    Command,
    CommandRejected,
    Origin,
    Project,
    Reason,
    ReasonCode,
    Ref,
    Rejected,
    VerdictState,
    changes_between,
    validate_command,
)
from kinetra_core.conventions import ID_PATTERN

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
)
from .targets import WORLD_PLANET_REF, CommandTargets, conflicting_refs, extract_command_targets, relativize_command

_COMMAND_ADAPTER = TypeAdapter(Command)

_REASON_KOREAN_SUMMARY: dict[ReasonCode, str] = {
    ReasonCode.UNKNOWN_ID: "참조한 대상이 현재 프로젝트에 없습니다",
    ReasonCode.DUPLICATE_ID: "같은 ID의 항목이 이미 존재합니다",
    ReasonCode.IN_USE: "다른 항목이 참조 중이어서 삭제할 수 없습니다",
    ReasonCode.INDEX_OUT_OF_RANGE: "지정한 목록 위치가 현재 범위를 벗어났습니다",
    ReasonCode.INVALID_COMMAND: "명령 형식이 올바르지 않습니다",
    ReasonCode.INVALID_PROJECT: "명령 적용 결과가 프로젝트 무결성 규칙을 위반합니다",
    ReasonCode.NOT_EDITABLE: "편집할 수 없는 항목입니다",
    ReasonCode.FORBIDDEN: "허용되지 않은 시스템 값(행성 상수·재료 카탈로그·판정)은 변경할 수 없습니다",
    ReasonCode.MISSING_DEFINITION: "정의가 없는 부품 또는 재료 참조가 발생합니다",
    ReasonCode.INVALID_SNAP: "결합 스냅 지점이 일치하지 않거나 호환되지 않습니다",
    ReasonCode.OVERLAP: "다른 부품·지면·지형물과 겹칩니다",
    ReasonCode.FLOATING: "지면 또는 지형물에 지지되지 않고 공중에 떠 있습니다",
    ReasonCode.NOTHING_TO_UNDO: "되돌릴 명령이 없습니다",
    ReasonCode.NOTHING_TO_REDO: "다시 실행할 명령이 없습니다",
}

_REF_KIND_KOREAN: dict[str, str] = {
    "instance": "인스턴스",
    "joint": "결합",
    "actuator": "구동기",
    "part": "부품 정의",
    "material": "재료 정의",
    "snap_point": "스냅 지점",
    "schedule_entry": "제어 일정",
    "assumption": "가정",
    "parameter": "파라미터",
    "planet": "행성",
    "prop": "지형물",
}


def _format_refs_ko(refs: tuple[Ref, ...]) -> str:
    if not refs:
        return "대상 항목"
    labels: list[str] = []
    for ref in refs:
        if ref == WORLD_PLANET_REF:
            labels.append("행성 설정")
        else:
            kind_label = _REF_KIND_KOREAN.get(ref.kind.value, ref.kind.value)
            labels.append(f"{kind_label} '{ref.id}'")
    return ", ".join(labels)


def _format_reasons_ko(reasons: tuple[Reason, ...]) -> str:
    if not reasons:
        return "검증에 실패했습니다."
    parts: list[str] = []
    for reason in reasons:
        summary = _REASON_KOREAN_SUMMARY.get(reason.code, f"검증 오류({reason.code.value})")
        if reason.ids:
            parts.append(f"{summary} ({_format_refs_ko(reason.ids)})")
        else:
            parts.append(summary)
    return "; ".join(parts)


def _fingerprint(payload: dict) -> bytes:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).digest()


@dataclass
class _HistorySlot:
    """Mutable internal lifecycle of one published command for per-actor undo/redo."""

    command_id: str
    actor_id: str
    origin: Origin
    command: Command
    inverse: Command
    targets: CommandTargets
    original_revision: int
    latest_applied_revision: int
    active: bool = True
    last_undone_revision: int | None = None


class CoopSubscription:
    """Ordered broadcast subscription for one actor connected to a `CoopSession`."""

    def __init__(self, actor_id: str, snapshot: CoopSnapshot, *, unsubscribe_fn: Callable[[], None]):
        self.actor_id = actor_id
        self.snapshot = snapshot
        self._events: deque[CoopApplied] = deque()
        self._lock = threading.Lock()
        self._unsubscribe_fn = unsubscribe_fn
        self._closed = False
        self._async_queues: list[tuple[asyncio.AbstractEventLoop, asyncio.Queue[CoopApplied]]] = []

    def _deliver(self, event: CoopApplied) -> None:
        with self._lock:
            if self._closed:
                return
            self._events.append(event)
            async_queues = list(self._async_queues)
        for loop, queue in async_queues:
            if not loop.is_closed():
                loop.call_soon_threadsafe(queue.put_nowait, event)

    def drain(self) -> tuple[CoopApplied, ...]:
        """Pop and return all queued `CoopApplied` events in total revision order."""
        with self._lock:
            items = tuple(self._events)
            self._events.clear()
            return items

    def attach_async_queue(self) -> asyncio.Queue[CoopApplied]:
        """Create an `asyncio.Queue` bound to the running loop and seeded with pending events."""
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue[CoopApplied] = asyncio.Queue()
        with self._lock:
            for item in self._events:
                queue.put_nowait(item)
            self._events.clear()
            self._async_queues.append((loop, queue))
        return queue

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
            self._async_queues.clear()
        self._unsubscribe_fn()


class CoopSession:
    """Server-authoritative multi-actor cooperative building session (N-04).

    Thread-safe and asyncio-friendly: every mutating operation (`publish`, `undo`, `redo`)
    acquires the session lock and produces a single total order of revisions shared by all
    subscribed actors.
    """

    def __init__(
        self,
        project_id: str,
        project: Project,
        *,
        verdict: VerdictState = VerdictState.NONE,
        clock: Callable[[], float] = time.monotonic,
        soft_lock_ttl_s: float = DEFAULT_SOFT_LOCK_TTL_S,
        presence_ttl_s: float = DEFAULT_PRESENCE_TTL_S,
        log_max_revisions: int = DEFAULT_LOG_MAX_REVISIONS,
        remembered_commands_max: int = DEFAULT_REMEMBERED_COMMANDS_MAX,
    ):
        if not re.fullmatch(ID_PATTERN, project_id):
            raise ValueError(f"project_id {project_id!r} does not match {ID_PATTERN}")
        if soft_lock_ttl_s <= 0:
            raise ValueError("soft_lock_ttl_s must be positive")
        if presence_ttl_s <= 0:
            raise ValueError("presence_ttl_s must be positive")

        self.project_id = project_id
        self.epoch = uuid.uuid4().hex
        self._project = project
        self._verdict = verdict
        self._revision = 0
        self._clock = clock
        self._soft_lock_ttl_s = soft_lock_ttl_s
        self._presence_ttl_s = presence_ttl_s
        self._log_max_revisions = log_max_revisions
        self._remembered_commands_max = remembered_commands_max

        self._lock = threading.RLock()
        self._records: list[CoopCommandRecord] = []
        self._record_targets: list[CommandTargets] = []
        self._applied_log: deque[CoopApplied] = deque()
        self._slots_by_id: dict[str, _HistorySlot] = {}
        self._actor_redo_stack: dict[str, list[str]] = {}
        self._replies: dict[str, tuple[bytes, CoopOutcome]] = {}
        self._presences: dict[str, ActorPresence] = {}
        self._subscribers: set[CoopSubscription] = set()

    # --- read-only properties ---------------------------------------------------------------------------------

    @property
    def project(self) -> Project:
        with self._lock:
            return self._project

    @property
    def revision(self) -> int:
        with self._lock:
            return self._revision

    @property
    def verdict(self) -> VerdictState:
        with self._lock:
            return self._verdict

    def history(self) -> tuple[CoopCommandRecord, ...]:
        """Return the complete total-order log of applied commands, undos, and redos."""
        with self._lock:
            return tuple(self._records)

    def actor_command_ids(self, actor_id: str, *, active_only: bool = True) -> tuple[str, ...]:
        """Return published command IDs authored by `actor_id` in original application order."""
        with self._lock:
            return tuple(
                slot.command_id
                for slot in self._slots_by_id.values()
                if slot.actor_id == actor_id and (not active_only or slot.active)
            )

    def snapshot(self, *, now: float | None = None) -> CoopSnapshot:
        """Return a consistent snapshot of the document and active ephemeral presences."""
        with self._lock:
            presences = self._active_presences_locked(self._now(now))
            return CoopSnapshot(
                project_id=self.project_id,
                epoch=self.epoch,
                revision=self._revision,
                verdict=self._verdict,
                project=self._project,
                presences=presences,
            )

    def subscribe(self, actor_id: str, *, now: float | None = None) -> CoopSubscription:
        """Atomically take a snapshot and register an ordered broadcast subscription."""
        self._validate_actor_id(actor_id)
        with self._lock:
            snap = self.snapshot(now=now)
            sub: CoopSubscription | None = None

            def _unsub() -> None:
                with self._lock:
                    if sub is not None:
                        self._subscribers.discard(sub)

            sub = CoopSubscription(actor_id, snap, unsubscribe_fn=_unsub)
            self._subscribers.add(sub)
            return sub

    def resume_after(self, after_revision: int, epoch: str | None) -> tuple[CoopApplied, ...] | None:
        """Return missed `CoopApplied` events after `after_revision`, or `None` if a snapshot is required."""
        with self._lock:
            if epoch != self.epoch or after_revision < 0 or after_revision > self._revision:
                return None
            if after_revision == self._revision:
                return ()
            if not self._applied_log or self._applied_log[0].revision > after_revision + 1:
                return None
            return tuple(ev for ev in self._applied_log if ev.revision > after_revision)

    # --- publish ----------------------------------------------------------------------------------------------

    def publish(
        self,
        *,
        actor_id: str,
        command_id: str,
        command: Command | dict,
        base_revision: int,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        """Apply `command` from `actor_id` in total server order with optimistic conflict detection."""
        self._validate_actor_id(actor_id)
        self._validate_command_id(command_id)
        parsed = _COMMAND_ADAPTER.validate_python(command) if isinstance(command, dict) else command
        fp = _fingerprint(
            {
                "kind": "publish",
                "actor_id": actor_id,
                "base_revision": base_revision,
                "origin": origin.value,
                "command": parsed.model_dump(mode="json"),
            }
        )

        with self._lock:
            seen = self._check_seen_locked(command_id, actor_id, fp)
            if seen is not None:
                return seen

            if base_revision < 0 or base_revision > self._revision:
                conflict = CoopConflict(
                    code=CoopConflictCode.BASE_AHEAD,
                    message=(
                        f"요청한 기준 개정 번호(base_revision={base_revision})가 현재 서버 개정 번호"
                        f"({self._revision})보다 앞서 있거나 올바르지 않아 명령을 적용할 수 없습니다. "
                        "최신 스냅샷을 동기화한 뒤 다시 시도하세요."
                    ),
                    conflict_revision=self._revision,
                )
                return self._remember_outcome_locked(
                    command_id, fp, self._reject_outcome(command_id, actor_id, ReasonCode.INVALID_COMMAND, conflict)
                )

            incoming_targets = extract_command_targets(parsed, self._project)

            if base_revision < self._revision:
                conflict = self._detect_stale_conflict_locked(base_revision, incoming_targets)
                if conflict is not None:
                    return self._remember_outcome_locked(
                        command_id, fp, self._reject_outcome(command_id, actor_id, ReasonCode.INVALID_COMMAND, conflict)
                    )

            try:
                applied_result = validate_command(self._project, parsed)
            except CommandRejected as err:
                conflict = self._validation_conflict_locked(base_revision, err.reasons)
                return self._remember_outcome_locked(
                    command_id,
                    fp,
                    self._reject_outcome(command_id, actor_id, err.reasons[0].code, conflict, reasons=err.reasons),
                )

            if applied_result.project == self._project:
                outcome = CoopOutcome(
                    accepted=True,
                    command_id=command_id,
                    actor_id=actor_id,
                    revision=self._revision,
                    reply=Accepted(type="accepted", id=command_id, revision=self._revision),
                    applied=None,
                    conflict=None,
                    noop=True,
                )
                return self._remember_outcome_locked(command_id, fp, outcome)

            applied = self._commit_locked(
                command_id=command_id,
                actor_id=actor_id,
                origin=origin,
                cause="publish",
                base_revision=base_revision,
                command=parsed,
                inverse=applied_result.inverse,
                new_project=applied_result.project,
                targets=incoming_targets,
                target_command_id=None,
            )
            self._slots_by_id[command_id] = _HistorySlot(
                command_id=command_id,
                actor_id=actor_id,
                origin=origin,
                command=parsed,
                inverse=applied_result.inverse,
                targets=incoming_targets,
                original_revision=applied.revision,
                latest_applied_revision=applied.revision,
                active=True,
            )
            # Standard per-actor editor UX: actor's own new edit clears only this actor's implicit redo stack.
            self._actor_redo_stack.pop(actor_id, None)

            outcome = CoopOutcome(
                accepted=True,
                command_id=command_id,
                actor_id=actor_id,
                revision=applied.revision,
                reply=Accepted(type="accepted", id=command_id, revision=applied.revision),
                applied=applied,
                conflict=None,
            )
            self._remember_outcome_locked(command_id, fp, outcome)
            self._broadcast_locked(applied)
            return outcome

    async def apublish(
        self,
        *,
        actor_id: str,
        command_id: str,
        command: Command | dict,
        base_revision: int,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        """Async wrapper around `publish` for concurrent coroutine callers."""
        return self.publish(
            actor_id=actor_id,
            command_id=command_id,
            command=command,
            base_revision=base_revision,
            origin=origin,
        )

    # --- per-actor undo / redo --------------------------------------------------------------------------------

    def undo(
        self,
        *,
        actor_id: str,
        command_id: str | None = None,
        request_id: str | None = None,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        """Undo `actor_id`'s target command (or latest active command) without clobbering other actors."""
        self._validate_actor_id(actor_id)
        req_id = request_id or f"undo-{uuid.uuid4().hex}"
        self._validate_command_id(req_id)
        fp = _fingerprint(
            {
                "kind": "undo",
                "actor_id": actor_id,
                "command_id": command_id,
                "origin": origin.value,
            }
        )

        with self._lock:
            seen = self._check_seen_locked(req_id, actor_id, fp)
            if seen is not None:
                return seen

            slot, err_outcome = self._resolve_undo_slot_locked(actor_id, command_id, req_id)
            if err_outcome is not None or slot is None:
                assert err_outcome is not None
                return self._remember_outcome_locked(req_id, fp, err_outcome)

            # Check if any active edit applied after `slot.latest_applied_revision` touches the same entities.
            blocker = self._find_active_conflict_after_locked(slot.latest_applied_revision, slot.targets, exclude_id=slot.command_id)
            if blocker is not None:
                overlap = conflicting_refs(slot.targets, blocker.targets)
                conflict = CoopConflict(
                    code=CoopConflictCode.UNDO_CONFLICT,
                    message=(
                        f"명령 '{slot.command_id}'을(를) 되돌릴 수 없습니다: "
                        f"개정 {blocker.latest_applied_revision}에서 작성자 '{blocker.actor_id}'이(가) "
                        f"{_format_refs_ko(overlap)}을(를) 이후에 수정했습니다. "
                        "다른 작성자의 변경을 덮어쓰지 않기 위해 되돌리기를 거부했습니다."
                    ),
                    conflict_revision=blocker.latest_applied_revision,
                    conflicting_actor_id=blocker.actor_id,
                    conflicting_command_id=blocker.command_id,
                    refs=overlap,
                )
                return self._remember_outcome_locked(
                    req_id, fp, self._reject_outcome(req_id, actor_id, ReasonCode.INVALID_COMMAND, conflict)
                )

            inverse_cmd = slot.inverse if slot.latest_applied_revision == self._revision else relativize_command(slot.inverse)

            try:
                applied_result = validate_command(self._project, inverse_cmd)
            except CommandRejected as err:
                conflict = self._undo_validation_conflict_locked(slot, err.reasons)
                return self._remember_outcome_locked(
                    req_id,
                    fp,
                    self._reject_outcome(req_id, actor_id, err.reasons[0].code, conflict, reasons=err.reasons),
                )

            applied = self._commit_locked(
                command_id=req_id,
                actor_id=actor_id,
                origin=origin,
                cause="undo",
                base_revision=self._revision,
                command=inverse_cmd,
                inverse=applied_result.inverse,
                new_project=applied_result.project,
                targets=slot.targets,
                target_command_id=slot.command_id,
            )
            slot.active = False
            slot.last_undone_revision = applied.revision
            stack = self._actor_redo_stack.setdefault(actor_id, [])
            if slot.command_id in stack:
                stack.remove(slot.command_id)
            stack.append(slot.command_id)

            outcome = CoopOutcome(
                accepted=True,
                command_id=req_id,
                actor_id=actor_id,
                revision=applied.revision,
                reply=Accepted(type="accepted", id=req_id, revision=applied.revision),
                applied=applied,
                conflict=None,
            )
            self._remember_outcome_locked(req_id, fp, outcome)
            self._broadcast_locked(applied)
            return outcome

    def redo(
        self,
        *,
        actor_id: str,
        command_id: str | None = None,
        request_id: str | None = None,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        """Redo `actor_id`'s target undone command (or latest undone command) safely."""
        self._validate_actor_id(actor_id)
        req_id = request_id or f"redo-{uuid.uuid4().hex}"
        self._validate_command_id(req_id)
        fp = _fingerprint(
            {
                "kind": "redo",
                "actor_id": actor_id,
                "command_id": command_id,
                "origin": origin.value,
            }
        )

        with self._lock:
            seen = self._check_seen_locked(req_id, actor_id, fp)
            if seen is not None:
                return seen

            slot, err_outcome = self._resolve_redo_slot_locked(actor_id, command_id, req_id)
            if err_outcome is not None or slot is None:
                assert err_outcome is not None
                return self._remember_outcome_locked(req_id, fp, err_outcome)

            undone_rev = slot.last_undone_revision or 0
            blocker = self._find_active_conflict_after_locked(undone_rev, slot.targets, exclude_id=slot.command_id)
            if blocker is not None:
                overlap = conflicting_refs(slot.targets, blocker.targets)
                conflict = CoopConflict(
                    code=CoopConflictCode.REDO_CONFLICT,
                    message=(
                        f"명령 '{slot.command_id}'을(를) 다시 실행할 수 없습니다: "
                        f"개정 {blocker.latest_applied_revision}에서 작성자 '{blocker.actor_id}'이(가) "
                        f"{_format_refs_ko(overlap)}을(를) 이후에 수정했습니다."
                    ),
                    conflict_revision=blocker.latest_applied_revision,
                    conflicting_actor_id=blocker.actor_id,
                    conflicting_command_id=blocker.command_id,
                    refs=overlap,
                )
                return self._remember_outcome_locked(
                    req_id, fp, self._reject_outcome(req_id, actor_id, ReasonCode.INVALID_COMMAND, conflict)
                )

            redo_cmd = slot.command if undone_rev == self._revision else relativize_command(slot.command)
            redo_targets = extract_command_targets(redo_cmd, self._project)

            try:
                applied_result = validate_command(self._project, redo_cmd)
            except CommandRejected as err:
                conflict = CoopConflict(
                    code=CoopConflictCode.REDO_CONFLICT,
                    message=(
                        f"명령 '{slot.command_id}'을(를) 현재 상태에 다시 실행할 수 없습니다: "
                        f"{_format_reasons_ko(err.reasons)}"
                    ),
                    conflict_revision=self._revision,
                    refs=tuple(r for reason in err.reasons for r in reason.ids),
                    reasons=err.reasons,
                )
                return self._remember_outcome_locked(
                    req_id,
                    fp,
                    self._reject_outcome(req_id, actor_id, err.reasons[0].code, conflict, reasons=err.reasons),
                )

            applied = self._commit_locked(
                command_id=req_id,
                actor_id=actor_id,
                origin=origin,
                cause="redo",
                base_revision=self._revision,
                command=redo_cmd,
                inverse=applied_result.inverse,
                new_project=applied_result.project,
                targets=redo_targets,
                target_command_id=slot.command_id,
            )
            slot.active = True
            slot.inverse = applied_result.inverse
            slot.targets = redo_targets
            slot.latest_applied_revision = applied.revision
            slot.last_undone_revision = None
            stack = self._actor_redo_stack.get(actor_id)
            if stack and slot.command_id in stack:
                stack.remove(slot.command_id)

            outcome = CoopOutcome(
                accepted=True,
                command_id=req_id,
                actor_id=actor_id,
                revision=applied.revision,
                reply=Accepted(type="accepted", id=req_id, revision=applied.revision),
                applied=applied,
                conflict=None,
            )
            self._remember_outcome_locked(req_id, fp, outcome)
            self._broadcast_locked(applied)
            return outcome

    async def aundo(
        self,
        *,
        actor_id: str,
        command_id: str | None = None,
        request_id: str | None = None,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        return self.undo(actor_id=actor_id, command_id=command_id, request_id=request_id, origin=origin)

    async def aredo(
        self,
        *,
        actor_id: str,
        command_id: str | None = None,
        request_id: str | None = None,
        origin: Origin = Origin.MOUSE,
    ) -> CoopOutcome:
        return self.redo(actor_id=actor_id, command_id=command_id, request_id=request_id, origin=origin)

    # --- ephemeral presence (D5, D7) --------------------------------------------------------------------------

    def update_presence(
        self,
        actor_id: str,
        update: PresenceUpdate,
        *,
        now: float | None = None,
        soft_lock_ttl_s: float | None = None,
    ) -> ActorPresence:
        """Coalesce latest ephemeral cursor/selection/soft-lock presence for `actor_id`.

        Never bumps `revision`, never enters command history, and never invalidates `verdict`.
        """
        self._validate_actor_id(actor_id)
        ts = self._now(now)
        ttl = self._soft_lock_ttl_s if soft_lock_ttl_s is None else soft_lock_ttl_s
        if ttl <= 0:
            raise ValueError("soft_lock_ttl_s must be positive")
        lease_expires = ts + ttl if update.soft_lock_refs else None
        presence = ActorPresence(
            actor_id=actor_id,
            display_name=update.display_name,
            cursor_world=update.cursor_world,
            ray_direction=update.ray_direction,
            selected_refs=update.selected_refs,
            active_tool=update.active_tool,
            soft_lock_refs=update.soft_lock_refs,
            lease_expires_at=lease_expires,
            updated_at=ts,
        )
        with self._lock:
            self._presences[actor_id] = presence
        return presence

    def remove_presence(self, actor_id: str) -> bool:
        """Remove an actor's ephemeral presence on disconnect."""
        with self._lock:
            return self._presences.pop(actor_id, None) is not None

    def list_presences(self, *, now: float | None = None) -> tuple[ActorPresence, ...]:
        """Return all non-expired actor presences (with expired soft-lock leases cleared)."""
        with self._lock:
            return self._active_presences_locked(self._now(now))

    def active_soft_locks(self, *, now: float | None = None) -> dict[Ref, str]:
        """Return currently active soft-lock UX hints (`Ref -> actor_id`)."""
        ts = self._now(now)
        locks: dict[Ref, str] = {}
        with self._lock:
            for presence in self._active_presences_locked(ts):
                if presence.lease_expires_at is not None and presence.lease_expires_at > ts:
                    for ref in presence.soft_lock_refs:
                        locks[ref] = presence.actor_id
        return locks

    # --- internals --------------------------------------------------------------------------------------------

    def _now(self, override: float | None) -> float:
        return self._clock() if override is None else override

    @staticmethod
    def _validate_actor_id(actor_id: str) -> None:
        if not isinstance(actor_id, str) or not (1 <= len(actor_id) <= 64):
            raise ValueError("actor_id must be a non-empty string of at most 64 characters")

    @staticmethod
    def _validate_command_id(command_id: str) -> None:
        if not isinstance(command_id, str) or not (1 <= len(command_id) <= 128):
            raise ValueError("command_id must be a non-empty string of at most 128 characters")

    def _active_presences_locked(self, now: float) -> tuple[ActorPresence, ...]:
        expired_actors = [aid for aid, p in self._presences.items() if now - p.updated_at > self._presence_ttl_s]
        for aid in expired_actors:
            del self._presences[aid]
        out: list[ActorPresence] = []
        for aid in sorted(self._presences):
            p = self._presences[aid]
            if p.soft_lock_refs and (p.lease_expires_at is None or p.lease_expires_at <= now):
                p = p.model_copy(update={"soft_lock_refs": (), "lease_expires_at": None})
                self._presences[aid] = p
            out.append(p)
        return tuple(out)

    def _check_seen_locked(self, command_id: str, actor_id: str, fp: bytes) -> CoopOutcome | None:
        known = self._replies.get(command_id)
        if known is None:
            return None
        stored_fp, stored_outcome = known
        if stored_fp == fp:
            return stored_outcome.model_copy(update={"applied": None, "idempotent_replay": True})
        conflict = CoopConflict(
            code=CoopConflictCode.ID_REUSED,
            message=(
                f"명령 ID '{command_id}'은(는) 이미 다른 명령에 사용되었습니다. "
                "새 편집에는 고유한 명령 ID를 사용하세요."
            ),
            conflict_revision=self._revision,
            conflicting_command_id=command_id,
        )
        return self._reject_outcome(command_id, actor_id, ReasonCode.INVALID_COMMAND, conflict)

    def _remember_outcome_locked(self, command_id: str, fp: bytes, outcome: CoopOutcome) -> CoopOutcome:
        self._replies[command_id] = (fp, outcome)
        while len(self._replies) > self._remembered_commands_max:
            del self._replies[next(iter(self._replies))]
        return outcome

    def _reject_outcome(
        self,
        command_id: str,
        actor_id: str,
        reason_code: ReasonCode,
        conflict: CoopConflict,
        *,
        reasons: tuple[Reason, ...] | None = None,
    ) -> CoopOutcome:
        wire_reasons = reasons if reasons else (Reason(code=reason_code, message=conflict.message, ids=conflict.refs),)
        return CoopOutcome(
            accepted=False,
            command_id=command_id,
            actor_id=actor_id,
            revision=self._revision,
            reply=Rejected(type="rejected", id=command_id, reasons=wire_reasons),
            applied=None,
            conflict=conflict,
        )

    def _detect_stale_conflict_locked(self, base_revision: int, incoming_targets: CommandTargets) -> CoopConflict | None:
        # Walk newest-to-oldest in (base_revision, current_revision] so the latest conflicting change is reported.
        for idx in range(len(self._records) - 1, base_revision - 1, -1):
            rec = self._records[idx]
            overlap = conflicting_refs(incoming_targets, self._record_targets[idx])
            if overlap:
                return CoopConflict(
                    code=CoopConflictCode.STALE_TARGET,
                    message=(
                        f"기준 개정 번호(base_revision={base_revision})가 오래되어 편집 충돌이 발생했습니다: "
                        f"개정 {rec.revision}에서 작성자 '{rec.actor_id}'이(가) {_format_refs_ko(overlap)}을(를) "
                        "이미 변경했습니다. 최신 상태를 반영한 뒤 다시 시도하세요."
                    ),
                    conflict_revision=rec.revision,
                    conflicting_actor_id=rec.actor_id,
                    conflicting_command_id=rec.command_id,
                    refs=overlap,
                )
        return None

    def _validation_conflict_locked(self, base_revision: int, reasons: tuple[Reason, ...]) -> CoopConflict:
        refs = tuple(r for reason in reasons for r in reason.ids)
        conflict_rev = self._revision
        conflict_actor: str | None = None
        conflict_cmd: str | None = None
        code = CoopConflictCode.VALIDATION_FAILED

        if base_revision < self._revision and refs:
            ref_set = set(refs)
            for idx in range(len(self._records) - 1, base_revision - 1, -1):
                rec = self._records[idx]
                touched = self._record_targets[idx].writes | self._record_targets[idx].reads
                if ref_set & touched:
                    code = CoopConflictCode.STALE_TARGET
                    conflict_rev = rec.revision
                    conflict_actor = rec.actor_id
                    conflict_cmd = rec.command_id
                    break

        summary_ko = _format_reasons_ko(reasons)
        if conflict_actor is not None:
            message = (
                f"기준 개정 번호(base_revision={base_revision}) 이후 개정 {conflict_rev}에서 "
                f"작성자 '{conflict_actor}'의 변경과 충돌했습니다: {summary_ko}."
            )
        else:
            message = f"명령 검증에 실패했습니다: {summary_ko}."

        return CoopConflict(
            code=code,
            message=message,
            conflict_revision=conflict_rev,
            conflicting_actor_id=conflict_actor,
            conflicting_command_id=conflict_cmd,
            refs=refs,
            reasons=reasons,
        )

    def _undo_validation_conflict_locked(self, slot: _HistorySlot, reasons: tuple[Reason, ...]) -> CoopConflict:
        refs = tuple(r for reason in reasons for r in reason.ids)
        conflict_rev = self._revision
        conflict_actor: str | None = None
        conflict_cmd: str | None = None
        if refs:
            ref_set = set(refs)
            for idx in range(len(self._records) - 1, slot.latest_applied_revision - 1, -1):
                rec = self._records[idx]
                if rec.command_id == slot.command_id:
                    continue
                touched = self._record_targets[idx].writes | self._record_targets[idx].reads
                if ref_set & touched:
                    conflict_rev = rec.revision
                    conflict_actor = rec.actor_id
                    conflict_cmd = rec.command_id
                    break
        summary_ko = _format_reasons_ko(reasons)
        if conflict_actor is not None:
            message = (
                f"명령 '{slot.command_id}'을(를) 되돌릴 수 없습니다: "
                f"개정 {conflict_rev}의 작성자 '{conflict_actor}' 변경과 물리·배치 규칙이 충돌합니다 "
                f"({summary_ko})."
            )
        else:
            message = f"명령 '{slot.command_id}'을(를) 현재 상태에 되돌릴 수 없습니다: {summary_ko}."
        return CoopConflict(
            code=CoopConflictCode.UNDO_CONFLICT,
            message=message,
            conflict_revision=conflict_rev,
            conflicting_actor_id=conflict_actor,
            conflicting_command_id=conflict_cmd,
            refs=refs,
            reasons=reasons,
        )

    def _resolve_undo_slot_locked(
        self, actor_id: str, command_id: str | None, req_id: str
    ) -> tuple[_HistorySlot | None, CoopOutcome | None]:
        if command_id is None:
            candidates = [slot for slot in self._slots_by_id.values() if slot.actor_id == actor_id and slot.active]
            if not candidates:
                conflict = CoopConflict(
                    code=CoopConflictCode.NOTHING_TO_UNDO,
                    message=f"작성자 '{actor_id}'이(가) 되돌릴 수 있는 활성 명령이 없습니다.",
                    conflict_revision=self._revision,
                )
                return None, self._reject_outcome(req_id, actor_id, ReasonCode.NOTHING_TO_UNDO, conflict)
            return max(candidates, key=lambda s: s.latest_applied_revision), None

        slot = self._slots_by_id.get(command_id)
        if slot is None:
            conflict = CoopConflict(
                code=CoopConflictCode.UNKNOWN_COMMAND_ID,
                message=f"되돌릴 명령 ID '{command_id}'을(를) 이력에서 찾을 수 없습니다.",
                conflict_revision=self._revision,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.UNKNOWN_ID, conflict)
        if slot.actor_id != actor_id:
            conflict = CoopConflict(
                code=CoopConflictCode.UNAUTHORIZED_ACTOR,
                message=(
                    f"명령 '{command_id}'은(는) 다른 작성자('{slot.actor_id}')의 편집이므로 "
                    f"작성자 '{actor_id}'이(가) 되돌릴 수 없습니다."
                ),
                conflict_revision=slot.latest_applied_revision,
                conflicting_actor_id=slot.actor_id,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.FORBIDDEN, conflict)
        if not slot.active:
            conflict = CoopConflict(
                code=CoopConflictCode.NOTHING_TO_UNDO,
                message=f"명령 '{command_id}'은(는) 이미 되돌려진 상태입니다.",
                conflict_revision=slot.last_undone_revision or self._revision,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.NOTHING_TO_UNDO, conflict)
        return slot, None

    def _resolve_redo_slot_locked(
        self, actor_id: str, command_id: str | None, req_id: str
    ) -> tuple[_HistorySlot | None, CoopOutcome | None]:
        if command_id is None:
            stack = self._actor_redo_stack.get(actor_id, [])
            while stack:
                cid = stack[-1]
                slot = self._slots_by_id.get(cid)
                if slot is not None and not slot.active:
                    return slot, None
                stack.pop()
            conflict = CoopConflict(
                code=CoopConflictCode.NOTHING_TO_REDO,
                message=f"작성자 '{actor_id}'이(가) 다시 실행할 수 있는 되돌린 명령이 없습니다.",
                conflict_revision=self._revision,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.NOTHING_TO_REDO, conflict)

        slot = self._slots_by_id.get(command_id)
        if slot is None:
            conflict = CoopConflict(
                code=CoopConflictCode.UNKNOWN_COMMAND_ID,
                message=f"다시 실행할 명령 ID '{command_id}'을(를) 이력에서 찾을 수 없습니다.",
                conflict_revision=self._revision,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.UNKNOWN_ID, conflict)
        if slot.actor_id != actor_id:
            conflict = CoopConflict(
                code=CoopConflictCode.UNAUTHORIZED_ACTOR,
                message=(
                    f"명령 '{command_id}'은(는) 다른 작성자('{slot.actor_id}')의 편집이므로 "
                    f"작성자 '{actor_id}'이(가) 다시 실행할 수 없습니다."
                ),
                conflict_revision=slot.last_undone_revision or slot.latest_applied_revision,
                conflicting_actor_id=slot.actor_id,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.FORBIDDEN, conflict)
        if slot.active:
            conflict = CoopConflict(
                code=CoopConflictCode.NOTHING_TO_REDO,
                message=f"명령 '{command_id}'은(는) 이미 적용된 상태입니다.",
                conflict_revision=slot.latest_applied_revision,
                conflicting_command_id=command_id,
            )
            return None, self._reject_outcome(req_id, actor_id, ReasonCode.NOTHING_TO_REDO, conflict)
        return slot, None

    def _find_active_conflict_after_locked(
        self,
        after_revision: int,
        targets: CommandTargets,
        *,
        exclude_id: str,
    ) -> _HistorySlot | None:
        blockers = [
            slot
            for slot in self._slots_by_id.values()
            if slot.active
            and slot.command_id != exclude_id
            and slot.latest_applied_revision > after_revision
            and conflicting_refs(targets, slot.targets)
        ]
        if not blockers:
            return None
        return max(blockers, key=lambda s: s.latest_applied_revision)

    def _commit_locked(
        self,
        *,
        command_id: str,
        actor_id: str,
        origin: Origin,
        cause: str,
        base_revision: int,
        command: Command,
        inverse: Command,
        new_project: Project,
        targets: CommandTargets,
        target_command_id: str | None,
    ) -> CoopApplied:
        revision = self._revision + 1
        verdict = VerdictState.INVALID if self._verdict is VerdictState.VALID else self._verdict
        changes = changes_between(self._project, new_project)
        record = CoopCommandRecord(
            sequence=revision,
            revision=revision,
            command_id=command_id,
            actor_id=actor_id,
            origin=origin,
            cause=cause,  # type: ignore[arg-type]
            base_revision=base_revision,
            command=command,
            inverse=inverse,
            target_refs=targets.all_refs,
            target_command_id=target_command_id,
        )
        applied = CoopApplied(
            sequence=revision,
            revision=revision,
            command_id=command_id,
            actor_id=actor_id,
            origin=origin,
            cause=cause,  # type: ignore[arg-type]
            command=command,
            changes=changes,
            verdict=verdict,
            target_command_id=target_command_id,
        )
        self._project = new_project
        self._revision = revision
        self._verdict = verdict
        self._records.append(record)
        self._record_targets.append(targets)
        self._applied_log.append(applied)
        while len(self._applied_log) > self._log_max_revisions:
            self._applied_log.popleft()
        return applied

    def _broadcast_locked(self, applied: CoopApplied) -> None:
        for subscriber in tuple(self._subscribers):
            subscriber._deliver(applied)
