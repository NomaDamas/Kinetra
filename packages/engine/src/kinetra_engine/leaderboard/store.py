"""JSON persistence store for the server-resimulated asynchronous leaderboard (N-01, #262).

Uses atomic write-and-replace (`os.replace`) so a crash mid-write never corrupts persisted leaderboard state.
Every load validates the full Pydantic schema (`LeaderboardSnapshot`), rejecting tampered or untagged entries.
"""

from __future__ import annotations

import json
import os
import tempfile
import threading
from pathlib import Path

from .models import (
    ChallengeSpec,
    LeaderboardEntry,
    LeaderboardSnapshot,
    RankedEntry,
    RankingMode,
    SubmissionError,
)
from .ranking import rank_entries


class JsonLeaderboardStore:
    """Thread-safe JSON-backed persistence for leaderboard challenges and server-verified entries."""

    def __init__(self, path: str | Path | None = None) -> None:
        self._path = None if path is None else Path(path)
        self._lock = threading.RLock()
        self._challenges: dict[str, ChallengeSpec] = {}
        self._entries: dict[str, LeaderboardEntry] = {}
        if self._path is not None and self._path.exists():
            self.reload()

    @property
    def path(self) -> Path | None:
        return self._path

    def register_challenge(self, challenge: ChallengeSpec) -> ChallengeSpec:
        """Register an immutable challenge definition. Identical re-registration is idempotent; conflicting defs raise."""
        with self._lock:
            existing = self._challenges.get(challenge.challenge_id)
            if existing is not None:
                if existing == challenge:
                    return existing
                raise SubmissionError(
                    f"challenge {challenge.challenge_id!r} already registered with a different specification"
                )
            self._challenges[challenge.challenge_id] = challenge
            self._persist_locked()
            return challenge

    def get_challenge(self, challenge_id: str) -> ChallengeSpec:
        with self._lock:
            try:
                return self._challenges[challenge_id]
            except KeyError:
                raise SubmissionError(f"unknown challenge {challenge_id!r}") from None

    def list_challenges(self) -> tuple[ChallengeSpec, ...]:
        with self._lock:
            return tuple(self._challenges[k] for k in sorted(self._challenges))

    def add_entry(self, entry: LeaderboardEntry) -> LeaderboardEntry:
        """Persist a verified leaderboard entry (must reference a registered challenge and have a unique submission_id)."""
        with self._lock:
            if entry.challenge_id not in self._challenges:
                raise SubmissionError(f"cannot persist entry for unknown challenge {entry.challenge_id!r}")
            if entry.submission_id in self._entries:
                raise SubmissionError(f"duplicate submission_id {entry.submission_id!r}")
            self._entries[entry.submission_id] = entry
            self._persist_locked()
            return entry

    def get_entry(self, submission_id: str) -> LeaderboardEntry | None:
        with self._lock:
            return self._entries.get(submission_id)

    def entries(self, *, challenge_id: str | None = None) -> tuple[LeaderboardEntry, ...]:
        with self._lock:
            items = self._entries.values()
            if challenge_id is not None:
                items = (e for e in items if e.challenge_id == challenge_id)
            return tuple(sorted(items, key=lambda e: (e.submitted_at, e.submission_id)))

    def ranked(
        self,
        challenge_id: str,
        *,
        mode: RankingMode = RankingMode.P_SUCCESS,
        best_per_submitter: bool = False,
    ) -> tuple[RankedEntry, ...]:
        with self._lock:
            if challenge_id not in self._challenges:
                raise SubmissionError(f"unknown challenge {challenge_id!r}")
            matching = [e for e in self._entries.values() if e.challenge_id == challenge_id]
        return rank_entries(matching, mode=mode, best_per_submitter=best_per_submitter)

    def snapshot(self) -> LeaderboardSnapshot:
        with self._lock:
            challenges = {k: self._challenges[k] for k in sorted(self._challenges)}
            entries = tuple(sorted(self._entries.values(), key=lambda e: (e.submitted_at, e.submission_id)))
            return LeaderboardSnapshot(challenges=challenges, entries=entries)

    def to_json(self, *, indent: int = 2) -> str:
        return json.dumps(self.snapshot().model_dump(mode="json"), indent=indent, ensure_ascii=False, sort_keys=True) + "\n"

    def save(self, path: str | Path | None = None) -> Path:
        """Atomically write the full leaderboard snapshot to `path` (or the store's configured path)."""
        target = self._path if path is None else Path(path)
        if target is None:
            raise ValueError("no path configured for JsonLeaderboardStore.save()")
        with self._lock:
            return self._write_atomic_locked(target)

    def reload(self) -> LeaderboardSnapshot:
        """Reload and validate the leaderboard snapshot from disk."""
        if self._path is None:
            raise ValueError("no path configured for JsonLeaderboardStore.reload()")
        with self._lock:
            text = self._path.read_text(encoding="utf-8")
            snap = LeaderboardSnapshot.model_validate_json(text)
            self._challenges = dict(snap.challenges)
            self._entries = {e.submission_id: e for e in snap.entries}
            if len(self._entries) != len(snap.entries):
                raise ValueError("persisted leaderboard contains duplicate submission_id values")
            for entry in snap.entries:
                if entry.challenge_id not in self._challenges:
                    raise ValueError(
                        f"persisted entry {entry.submission_id!r} references unknown challenge {entry.challenge_id!r}"
                    )
            return snap

    @classmethod
    def load(cls, path: str | Path) -> JsonLeaderboardStore:
        """Load an existing JSON leaderboard store from disk."""
        store = cls(path=path)
        if not Path(path).exists():
            raise FileNotFoundError(f"leaderboard file not found: {path}")
        return store

    def _persist_locked(self) -> None:
        if self._path is not None:
            self._write_atomic_locked(self._path)

    def _write_atomic_locked(self, target: Path) -> Path:
        target.parent.mkdir(parents=True, exist_ok=True)
        payload = self.to_json()
        fd, tmp_name = tempfile.mkstemp(prefix=f".{target.name}.", suffix=".tmp", dir=str(target.parent))
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_name, target)
        except Exception:
            try:
                os.unlink(tmp_name)
            except OSError:
                pass
            raise
        return target
