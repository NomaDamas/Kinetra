"""Deterministic Monte Carlo CI ranking and tie-breaking for the asynchronous leaderboard (N-01, #262).

- Every official rank comes strictly from server-resimulated Monte Carlo verdicts (`ServerVerdict`, V1).
- Two deterministic ranking orders are supported:
  - `RankingMode.P_SUCCESS` (default): primary key `p_success` (DoD: "점수는 서버 재시뮬의 p_success로만 나온다"),
    tie-broken by higher 95% Wilson `ci_low`, higher `ci_high`, fewer `n_undetermined`, more determined samples,
    earlier `submitted_at`, and `submission_id`.
  - `RankingMode.WILSON_LOWER_BOUND`: conservative lower-confidence-bound order (`ci_low` first, then `p_success`, ...).
- Entries with zero determined samples (`p_success is None`) always sort after determined entries.
- Each `RankedEntry` explicitly reports `ci_overlaps_above` and `statistically_separated_from_leader` so narrow sample
  differences are never misrepresented as statistically certain separation (V1).
"""

from __future__ import annotations

from collections.abc import Sequence

from .models import LeaderboardEntry, RankedEntry, RankingMode


def ci_overlaps(a: LeaderboardEntry, b: LeaderboardEntry) -> bool:
    """Return True if the 95% Wilson CIs of `a` and `b` overlap (or either has no determined samples)."""
    if a.ci_low is None or a.ci_high is None or b.ci_low is None or b.ci_high is None:
        return True
    return a.ci_low <= b.ci_high and b.ci_low <= a.ci_high


def _sort_key(entry: LeaderboardEntry, mode: RankingMode) -> tuple:
    v = entry.verdict
    determined = v.n_met + v.n_failed
    undetermined_bucket = 1 if v.p_success is None else 0
    p = -1.0 if v.p_success is None else v.p_success
    lo = -1.0 if v.ci_low is None else v.ci_low
    hi = -1.0 if v.ci_high is None else v.ci_high
    submitted_ts = entry.submitted_at.timestamp()
    if mode is RankingMode.WILSON_LOWER_BOUND:
        return (
            undetermined_bucket,
            -lo,
            -p,
            -hi,
            v.n_undetermined,
            -determined,
            submitted_ts,
            entry.submission_id,
        )
    return (
        undetermined_bucket,
        -p,
        -lo,
        -hi,
        v.n_undetermined,
        -determined,
        submitted_ts,
        entry.submission_id,
    )


def rank_entries(
    entries: Sequence[LeaderboardEntry],
    *,
    mode: RankingMode = RankingMode.P_SUCCESS,
    best_per_submitter: bool = False,
) -> tuple[RankedEntry, ...]:
    """Deterministically rank `entries` with Monte Carlo CI tie-breaking and overlap flags."""
    ordered = sorted(entries, key=lambda e: _sort_key(e, mode))
    if best_per_submitter:
        seen: set[str] = set()
        filtered: list[LeaderboardEntry] = []
        for entry in ordered:
            if entry.submitter not in seen:
                seen.add(entry.submitter)
                filtered.append(entry)
        ordered = filtered

    if not ordered:
        return ()

    leader = ordered[0]
    ranked: list[RankedEntry] = []
    for idx, entry in enumerate(ordered):
        overlaps_above = False if idx == 0 else ci_overlaps(ordered[idx - 1], entry)
        separated = (
            idx > 0
            and leader.ci_low is not None
            and entry.ci_high is not None
            and entry.ci_high < leader.ci_low
        )
        ranked.append(
            RankedEntry(
                rank=idx + 1,
                entry=entry,
                ci_overlaps_above=overlaps_above,
                statistically_separated_from_leader=separated,
            )
        )
    return tuple(ranked)
