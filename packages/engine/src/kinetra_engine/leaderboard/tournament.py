"""Combat tournament bracket, server-resimulated match execution, and leaderboard (CB-11, #340).

Implements the server-authoritative combat tournament & leaderboard system built on top of:
- `kinetra_engine.leaderboard` (N-01, #262): H1–H5 platform tagging, `ReferencePlatformSpec` (strict H3),
  95% Wilson CI, deterministic tie-breaking, and cross-platform `"비교"` isolation.
- `kinetra_engine.pvp.verdict` (CB-06d, #327): Schedule-only Monte Carlo `CombatVerdict` (`n_runs >= 2`),
  95% Wilson score CIs, Tango paired trinomial win-rate difference CI, and platform-tagged reproduction
  (`compare_combat_verdicts`).
- `kinetra_engine.pvp.rules` (CB-06a, #323): Fixed `CombatRules` (`MatchDef`) validation and safety line.

Core invariants:
- **Safety line (`docs/plan/studio-plan.md` §15.3)**: Game-level kinetic/ramming/structural-break combat
  ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance or auto-aim.
  Every tournament verdict, match record, and leaderboard carries `GAME_PHYSICS_SAFETY_LABEL`.
- **V1 Honest judgment**:
  - Every official tournament match runs `n_runs >= MIN_PVP_SERIES_RUNS` (2) server-side scheduled
    Monte Carlo simulations (`ControlMode.SCHEDULE` vs `ControlMode.SCHEDULE`) via `run_combat_verdict`.
  - A single preview run (`n = 1`) or manual-control run is NEVER accepted as a tournament score.
  - Client-reported scores are NEVER trusted or copied into official standings.
  - Standings report per-entrant aggregate wins/losses/draws/valid_runs with exact 95% Wilson score CIs
    and explicit `ci_overlaps_above` / `statistically_separated_from_leader` flags so overlapping CIs are
    never misrepresented as statistically certain separation.
- **H1–H5 Platform-tagged verification (`docs/decisions/engine.md` 5.4, `docs/decisions/networking.md` N-D6)**:
  - Every `TournamentMatchResult` carries its server `PlatformTag` (H1) and must pass
    `ReferencePlatformSpec.require_match(...)` (H3) before being recorded as official.
  - Re-simulation verification (`verify_tournament_match` / `verify_tournament_resimulation`):
    - Compares two runs ONLY when their `MatchDef` request identity and all 8 `PlatformTag` components
      are identical (`VerificationStatus.VERIFIED_MATCH` / `MISMATCH`).
    - Differing platform tags yield `VerificationStatus.CROSS_PLATFORM_COMPARISON` (`"비교"`) with
      `CombatVerdictComparison.NOT_COMPARABLE` (H2/H4/H5) — never claiming equality across platforms.
- **Double-elimination bracket (`TournamentBracket`)**:
  - Deterministic power-of-two seeding (standard NCAA/tournament fold: 1 vs N, 2 vs N-1, ... with BYEs
    for top seeds when `2 <= len(entrants) < next_pow2`).
  - Full upper (winners) bracket, lower (losers) bracket (with alternating drop-in order to avoid
    immediate rematches), grand final, and automatic grand-final bracket reset if the lower-bracket
    champion hands the upper-bracket champion their first loss.
  - Deterministic match winner resolution from `CombatVerdict` (higher win count / rate, then explicit
    tie-break by seed order with `decided_by` disclosure so bracket advancement is always deterministic
    while preserving full V1 honesty on whether statistical advantage held).
  - Match scheduling (`pending_matches()`, `next_match()`, `schedule_matches()`), full bracket execution
    (`run_match()`, `run_all()`), Wilson-CI leaderboard ranking (`leaderboard()`), and JSON snapshot
    persistence (`TournamentSnapshot`, `to_json()`, `from_json()`).
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import tempfile
from collections.abc import Callable, Mapping, Sequence
from datetime import datetime
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    PlatformTag,
    Project,
    UntaggedTrajectory,
    project_hash,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    SERIES_PLATFORM_LABEL,
    SERIES_WILSON_CI_LABEL,
    PlayerSlot,
    PvpMatchConfig,
    SpawnTransform,
)
from kinetra_engine.pvp.rules import (
    COMBAT_RULES_DENOMINATOR_LABEL,
    CombatRules,
    validate_match_fairness,
)
from kinetra_engine.pvp.verdict import (
    COMBAT_DIFF_CI_LABEL,
    CombatAdvantage,
    CombatVerdict,
    CombatVerdictComparison,
    ControlMode,
    MatchRunner,
    compare_combat_verdicts,
    derive_seed,
    run_combat_verdict,
)

from .models import (
    CI_LABEL,
    CROSS_PLATFORM_COMPARISON_LABEL,
    PLATFORM_TAG_LABEL,
    SAME_PLATFORM_MATCH_LABEL,
    SAME_PLATFORM_MISMATCH_LABEL,
    SERVER_VERDICT_LABEL,
    RankingMode,
    ReferencePlatformError,
    ReferencePlatformSpec,
    VerificationStatus,
    platform_tag_diff,
    utc_now,
    wilson_ci,
)

# --- Constants & Mandatory V1 / H1–H5 / Safety Labels -------------------------------------------------------

TOURNAMENT_SCHEMA_FORMAT: Literal["kinetra.combat_tournament"] = "kinetra.combat_tournament"
TOURNAMENT_SCHEMA_VERSION: Literal[1] = 1

MIN_TOURNAMENT_ENTRANTS = 2
"""Minimum number of competing designs required to form a tournament bracket."""

DEFAULT_TOURNAMENT_RUNS_PER_MATCH = 6
"""Default Monte Carlo runs per bracket matchup (badge: 기본값; >= MIN_PVP_SERIES_RUNS = 2)."""

TOURNAMENT_VERDICT_LABEL = (
    "대회 서버 재시뮬 판정: 고정된 MatchDef 아래 제출된 설계를 기준 플랫폼에서 다회 스케줄 몬테카를로로 "
    "직접 실행해 승률·95% Wilson 신뢰구간과 순위를 산출했다"
)
"""V1 methodology disclosure attached to tournament results and leaderboards."""

TOURNAMENT_RESIM_LABEL = (
    "재시뮬 일치 100% 기준: 기준 플랫폼의 8요소 PlatformTag가 동일한 실행끼리만 궤적·판정 일치를 확인한다 "
    "(engine.md 5.4 H1–H5, 6.1절)"
)
"""A0-05 / H1–H5 re-simulation disclosure attached to tournament verification reports."""

TOURNAMENT_TIEBREAK_LABEL = (
    "대진표 진출 동률 해소: 통계적 우세('우세 없음') 또는 승수 동률일 때 대진표 진행을 위해 "
    "결정론적 시드 순위로 진출자를 정하되, 통계적 우세 여부와 신뢰구간은 그대로 공개한다"
)
"""V1 honesty label explaining bracket tie-breaking without fabricating statistical superiority."""

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=160)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_UnitInterval = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _next_power_of_two(n: int) -> int:
    if n <= 1:
        return 1
    return 1 << (n - 1).bit_length()


def _seed_order_fold(bracket_size: int) -> list[int]:
    """Standard tournament bracket seeding order of length `bracket_size` (power of 2).

    For `bracket_size = 8`, returns `[1, 8, 4, 5, 2, 7, 3, 6]` so Round 1 pairs are
    `(1, 8), (4, 5), (2, 7), (3, 6)` and top seeds meet as late as possible.
    """
    if bracket_size < 2 or (bracket_size & (bracket_size - 1)) != 0:
        raise ValueError(f"bracket_size must be a power of 2 >= 2, got {bracket_size}")
    order = [1, 2]
    while len(order) < bracket_size:
        next_sum = len(order) * 2 + 1
        expanded: list[int] = []
        for s in order:
            expanded.append(s)
            expanded.append(next_sum - s)
        order = expanded
    return order


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class TournamentError(ValueError):
    """Raised when tournament definition, seeding, scheduling, or execution violates protocol invariants."""


class BracketSection(StrEnum):
    """Which sub-bracket a scheduled match belongs to in double-elimination."""

    UPPER = "upper"
    LOWER = "lower"
    GRAND_FINAL = "grand_final"
    GRAND_FINAL_RESET = "grand_final_reset"


class MatchStatus(StrEnum):
    """Execution lifecycle state of a bracket match."""

    WAITING = "waiting"
    """One or both entrant slots depend on earlier unfinished matches."""

    READY = "ready"
    """Both entrants are known and the match is schedulable for server simulation."""

    BYE = "bye"
    """Upper-bracket Round 1 automatic advancement due to non-power-of-two entrant count."""

    COMPLETED = "completed"
    """Server Monte Carlo re-simulation completed and winner/loser recorded."""

    SKIPPED = "skipped"
    """Not needed (e.g., grand-final reset when the upper-bracket finalist wins Grand Final 1)."""


class MatchDecidedBy(StrEnum):
    """Honest explanation of how a bracket match's advancing winner was chosen."""

    STATISTICAL_ADVANTAGE = "statistical_advantage"
    """95% Tango difference CI strictly excluded 0 (true V1 statistical advantage)."""

    HIGHER_WIN_COUNT = "higher_win_count"
    """One side won more valid Monte Carlo matches, though the 95% difference CI still overlapped 0."""

    SEED_TIEBREAK = "seed_tiebreak"
    """Exact tie in valid wins (or 0 valid runs); higher seed (lower seed number) advanced deterministically."""

    BYE = "bye"
    """Automatic advancement in Round 1 when entrant count is not a power of two."""


class SeedingPolicy(StrEnum):
    """How entrants are ordered into bracket seeds `1 .. N`."""

    EXPLICIT = "explicit"
    """Use caller-provided `seed_rank` values (or registration order if omitted)."""

    PRIOR_WIN_RATE = "prior_win_rate"
    """Order by optional `prior_win_rate` descending (then `prior_ci_low`, `entrant_id`)."""

    ENTRANT_ID = "entrant_id"
    """Lexicographic by `entrant_id`."""


# --- Fixed MatchDef & Tournament Entrant Models --------------------------------------------------------------


class MatchDef(_Strict):
    """Fixed combat tournament specification (`MatchDef` for CB-11).

    Every entrant submitted to the tournament is evaluated under this identical planet, `CombatRules`,
    simulation duration, sample count (`n_runs >= 2`), spawn geometry, and base seed.
    """

    match_def_id: _Id
    title: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    rules: CombatRules = Field(default_factory=CombatRules)
    duration_s: _Positive
    n_runs: Annotated[int, Field(strict=True, ge=MIN_PVP_SERIES_RUNS)] = DEFAULT_TOURNAMENT_RUNS_PER_MATCH
    base_seed: _Seed = 0
    timestep_s: _Positive | None = None
    spawn_distance_m: _Positive | None = None
    p1_spawn: SpawnTransform | None = None
    p2_spawn: SpawnTransform | None = None
    enforce_fairness: bool = False
    """If True, run `validate_match_fairness(..., strict=True)` before simulating every matchup."""

    @model_validator(mode="after")
    def _validate(self) -> MatchDef:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        if self.duration_s > self.rules.victory.max_duration_s:
            raise ValueError(
                f"duration_s ({self.duration_s} s) exceeds rules.victory.max_duration_s "
                f"({self.rules.victory.max_duration_s} s)"
            )
        if (self.p1_spawn is None) != (self.p2_spawn is None):
            raise ValueError("p1_spawn and p2_spawn must either both be set or both be None")
        return self

    def match_def_hash(self) -> str:
        """Canonical SHA-256 digest of this immutable `MatchDef`."""
        return _sha256(self.model_dump(mode="json"))

    def build_match_config(self, *, match_id: str, seed: int) -> PvpMatchConfig:
        """Build the compliant `PvpMatchConfig` for one tournament matchup."""
        return self.rules.to_match_config(
            match_id=match_id,
            seed=seed,
            duration_s=self.duration_s,
            spawn_distance_m=self.spawn_distance_m,
            timestep_s=self.timestep_s,
        )


class TournamentEntrant(_Strict):
    """One submitted design participating in a combat tournament."""

    entrant_id: _Id
    submitter: _NonEmpty
    design_name: _NonEmpty
    project: Project
    seed_rank: _PositiveInt | None = None
    prior_win_rate: _UnitInterval | None = None
    prior_ci_low: _UnitInterval | None = None
    submitted_at: datetime | None = None

    @property
    def definition_hash(self) -> str:
        return project_hash(self.project)


class SeededEntrant(_Strict):
    """An entrant assigned its immutable bracket seed `1 .. N` (stored in snapshots without raw `Project` bloat)."""

    seed: _PositiveInt
    entrant_id: _Id
    submitter: _NonEmpty
    design_name: _NonEmpty
    definition_hash: _Hash
    planet: Literal["earth", "mars", "moon"]
    submitted_at: datetime


class MatchSlotRef(_Strict):
    """Describes where an entrant slot of a bracket match comes from."""

    source: Literal["seed", "winner_of", "loser_of", "bye"]
    seed: _PositiveInt | None = None
    match_id: _NonEmpty | None = None

    @model_validator(mode="after")
    def _consistent(self) -> MatchSlotRef:
        if self.source == "seed" and self.seed is None:
            raise ValueError("source='seed' requires seed")
        if self.source in ("winner_of", "loser_of") and self.match_id is None:
            raise ValueError(f"source={self.source!r} requires match_id")
        return self


class TournamentMatch(_Strict):
    """Scheduled or completed bracket match node in the double-elimination DAG."""

    match_id: _NonEmpty
    section: BracketSection
    round_number: _PositiveInt
    slot_index: _NonNegativeInt
    p1_source: MatchSlotRef
    p2_source: MatchSlotRef
    p1_entrant_id: _Id | None = None
    p2_entrant_id: _Id | None = None
    match_seed: _Seed
    status: MatchStatus = MatchStatus.WAITING
    winner_id: _Id | None = None
    loser_id: _Id | None = None
    decided_by: MatchDecidedBy | None = None
    verdict: CombatVerdict | None = None
    completed_at: datetime | None = None

    @property
    def is_schedulable(self) -> bool:
        return self.status is MatchStatus.READY and self.p1_entrant_id is not None and self.p2_entrant_id is not None


class MatchVerificationResult(_Strict):
    """Platform-tagged re-simulation verification result for one bracket match (H1–H5, A0-05)."""

    match_id: _NonEmpty
    status: VerificationStatus
    label_ko: _NonEmpty
    comparison: CombatVerdictComparison
    reference_platform: PlatformTag
    observed_platform: PlatformTag
    platform_differs: tuple[str, ...] = ()
    verdict_differs: tuple[str, ...] = ()
    p1_win_rate_delta: Annotated[float, Field(allow_inf_nan=False)] | None = None
    p2_win_rate_delta: Annotated[float, Field(allow_inf_nan=False)] | None = None
    replay_hashes_match: bool | None = None
    note: _NonEmpty

    @model_validator(mode="after")
    def _consistent(self) -> MatchVerificationResult:
        if self.label_ko != self.status.label_ko:
            raise ValueError(f"label_ko {self.label_ko!r} must match status.label_ko {self.status.label_ko!r}")
        if self.status is VerificationStatus.CROSS_PLATFORM_COMPARISON:
            if self.comparison is not CombatVerdictComparison.NOT_COMPARABLE:
                raise ValueError("cross-platform verification must have comparison='not_comparable' (H2/H4)")
            if not self.platform_differs:
                raise ValueError("cross-platform verification must record differing platform components")
            if self.replay_hashes_match is not None:
                raise ValueError("cross-platform verification must not claim replay hash comparison (H2)")
        return self


class TournamentVerificationReport(_Strict):
    """Aggregate server re-simulation verification report across all completed bracket matches."""

    tournament_id: _Id
    match_def_hash: _Hash
    checked_matches: _NonNegativeInt
    matched_matches: _NonNegativeInt
    mismatched_matches: _NonNegativeInt
    cross_platform_matches: _NonNegativeInt
    match_rate_same_platform: _UnitInterval | None = None
    """Exact fraction of same-platform checked matches that reproduced bit-for-bit (`1.0` = 100%)."""
    all_same_platform_matched: bool
    results: tuple[MatchVerificationResult, ...]
    labels: tuple[str, ...] = (
        GAME_PHYSICS_SAFETY_LABEL,
        TOURNAMENT_RESIM_LABEL,
        PLATFORM_TAG_LABEL,
    )


class EntrantStanding(_Strict):
    """Aggregated server-verified combat record and 95% Wilson CI for one tournament entrant."""

    rank: _PositiveInt
    seed: _PositiveInt
    entrant_id: _Id
    submitter: _NonEmpty
    design_name: _NonEmpty
    definition_hash: _Hash
    eliminated: bool
    eliminated_in_match: _NonEmpty | None = None
    placement: _PositiveInt | None = None
    """Final double-elimination placement (1 = champion, 2 = runner-up, ...) once resolved."""
    series_played: _NonNegativeInt
    series_won: _NonNegativeInt
    series_lost: _NonNegativeInt
    valid_runs: _NonNegativeInt
    invalid_runs: _NonNegativeInt
    run_wins: _NonNegativeInt
    run_losses: _NonNegativeInt
    run_draws: _NonNegativeInt
    win_rate: _UnitInterval | None = None
    ci_low: _UnitInterval | None = None
    ci_high: _UnitInterval | None = None
    ci_method: Literal["wilson_95"] = "wilson_95"
    ci_overlaps_above: bool = False
    statistically_separated_from_leader: bool = False
    platform: PlatformTag | None = None


class TournamentLeaderboard(_Strict):
    """Ranked combat tournament leaderboard with 95% Wilson CIs and mandatory V1/H1–H5 labels."""

    tournament_id: _Id
    match_def_id: _Id
    match_def_hash: _Hash
    planet: Literal["earth", "mars", "moon"]
    ranking_mode: RankingMode
    is_complete: bool
    champion_id: _Id | None = None
    platform: PlatformTag | None = None
    standings: tuple[EntrantStanding, ...]
    labels: tuple[str, ...] = (
        GAME_PHYSICS_SAFETY_LABEL,
        TOURNAMENT_VERDICT_LABEL,
        SERVER_VERDICT_LABEL,
        COMBAT_RULES_DENOMINATOR_LABEL,
        CI_LABEL,
        SERIES_WILSON_CI_LABEL,
        COMBAT_DIFF_CI_LABEL,
        SERIES_PLATFORM_LABEL,
        PLATFORM_TAG_LABEL,
        TOURNAMENT_TIEBREAK_LABEL,
    )


class TournamentSnapshot(_Strict):
    """Serializable JSON document for persisting and auditing a `TournamentBracket`."""

    format: Literal["kinetra.combat_tournament"] = TOURNAMENT_SCHEMA_FORMAT
    schema_version: Literal[1] = TOURNAMENT_SCHEMA_VERSION
    tournament_id: _Id
    match_def: MatchDef
    match_def_hash: _Hash
    bracket_size: _PositiveInt
    seeding_policy: SeedingPolicy
    entrants: tuple[SeededEntrant, ...]
    matches: tuple[TournamentMatch, ...]
    is_complete: bool
    champion_id: _Id | None = None
    platform: PlatformTag | None = None
    labels: tuple[str, ...] = (
        GAME_PHYSICS_SAFETY_LABEL,
        TOURNAMENT_VERDICT_LABEL,
        TOURNAMENT_RESIM_LABEL,
    )


# --- Verification & Ranking Helpers --------------------------------------------------------------------------


def _wilson_ci_overlaps(a_lo: float | None, a_hi: float | None, b_lo: float | None, b_hi: float | None) -> bool:
    if a_lo is None or a_hi is None or b_lo is None or b_hi is None:
        return True
    return a_lo <= b_hi and b_lo <= a_hi


def verify_verdict_pair(
    match_id: str,
    reference: CombatVerdict,
    observed: CombatVerdict,
) -> MatchVerificationResult:
    """Compare a server re-simulated `observed` `CombatVerdict` against `reference` under H1–H5 rules.

    - Different `PlatformTag` components -> `VerificationStatus.CROSS_PLATFORM_COMPARISON` (`"비교"`),
      `CombatVerdictComparison.NOT_COMPARABLE` (hashes are NEVER compared across platforms).
    - Identical `PlatformTag` -> uses `compare_combat_verdicts(reference, observed)`; reports
      `VerificationStatus.VERIFIED_MATCH` (`"일치"`) iff request identity, platform tag, outcomes,
      rates, CIs, and all match replay hashes match bit-for-bit.
    """
    if reference.platform is None or observed.platform is None:  # pragma: no cover - Pydantic enforces non-None
        raise UntaggedTrajectory("combat verdict without PlatformTag is not evidence (engine.md 5.4 H1)")

    p1_delta = (
        None
        if reference.p1_rate.rate is None or observed.p1_rate.rate is None
        else observed.p1_rate.rate - reference.p1_rate.rate
    )
    p2_delta = (
        None
        if reference.p2_rate.rate is None or observed.p2_rate.rate is None
        else observed.p2_rate.rate - reference.p2_rate.rate
    )

    tag_diffs = platform_tag_diff(reference.platform, observed.platform)
    if tag_diffs:
        return MatchVerificationResult(
            match_id=match_id,
            status=VerificationStatus.CROSS_PLATFORM_COMPARISON,
            label_ko=VerificationStatus.CROSS_PLATFORM_COMPARISON.label_ko,
            comparison=CombatVerdictComparison.NOT_COMPARABLE,
            reference_platform=reference.platform,
            observed_platform=observed.platform,
            platform_differs=tag_diffs,
            verdict_differs=(),
            p1_win_rate_delta=p1_delta,
            p2_win_rate_delta=p2_delta,
            replay_hashes_match=None,
            note=CROSS_PLATFORM_COMPARISON_LABEL,
        )

    cmp = compare_combat_verdicts(reference, observed)
    replays_match = reference.match_replay_hashes == observed.match_replay_hashes
    if cmp.status is CombatVerdictComparison.MATCH and replays_match:
        return MatchVerificationResult(
            match_id=match_id,
            status=VerificationStatus.VERIFIED_MATCH,
            label_ko=VerificationStatus.VERIFIED_MATCH.label_ko,
            comparison=CombatVerdictComparison.MATCH,
            reference_platform=reference.platform,
            observed_platform=observed.platform,
            platform_differs=(),
            verdict_differs=(),
            p1_win_rate_delta=p1_delta,
            p2_win_rate_delta=p2_delta,
            replay_hashes_match=True,
            note=SAME_PLATFORM_MATCH_LABEL,
        )

    return MatchVerificationResult(
        match_id=match_id,
        status=VerificationStatus.MISMATCH,
        label_ko=VerificationStatus.MISMATCH.label_ko,
        comparison=cmp.status,
        reference_platform=reference.platform,
        observed_platform=observed.platform,
        platform_differs=(),
        verdict_differs=cmp.differs,
        p1_win_rate_delta=p1_delta,
        p2_win_rate_delta=p2_delta,
        replay_hashes_match=replays_match,
        note=SAME_PLATFORM_MISMATCH_LABEL,
    )


def seed_entrants(
    entrants: Sequence[TournamentEntrant],
    *,
    planet: str,
    policy: SeedingPolicy = SeedingPolicy.EXPLICIT,
) -> tuple[tuple[SeededEntrant, TournamentEntrant], ...]:
    """Validate and deterministically assign bracket seeds `1 .. N` to `entrants`."""
    items = list(entrants)
    if len(items) < MIN_TOURNAMENT_ENTRANTS:
        raise TournamentError(
            f"tournament requires at least {MIN_TOURNAMENT_ENTRANTS} entrants, got {len(items)}"
        )

    seen_ids: set[str] = set()
    for ent in items:
        if ent.entrant_id in seen_ids:
            raise TournamentError(f"duplicate entrant_id {ent.entrant_id!r}")
        seen_ids.add(ent.entrant_id)
        if ent.project.world.planet != planet:
            raise TournamentError(
                f"entrant {ent.entrant_id!r} planet {ent.project.world.planet!r} "
                f"does not match MatchDef planet {planet!r}"
            )

    if policy is SeedingPolicy.EXPLICIT:
        explicit_ranks = [e.seed_rank for e in items if e.seed_rank is not None]
        if len(explicit_ranks) != len(set(explicit_ranks)):
            raise TournamentError("duplicate explicit seed_rank values among entrants")
        indexed = list(enumerate(items))
        ordered_pairs = sorted(
            indexed,
            key=lambda pair: (
                pair[1].seed_rank is None,
                pair[1].seed_rank if pair[1].seed_rank is not None else 0,
                pair[0],
            ),
        )
        ordered = [e for _, e in ordered_pairs]
    elif policy is SeedingPolicy.PRIOR_WIN_RATE:
        ordered = sorted(
            items,
            key=lambda e: (
                e.prior_win_rate is None,
                -(e.prior_win_rate if e.prior_win_rate is not None else -1.0),
                -(e.prior_ci_low if e.prior_ci_low is not None else -1.0),
                e.entrant_id,
            ),
        )
    elif policy is SeedingPolicy.ENTRANT_ID:
        ordered = sorted(items, key=lambda e: e.entrant_id)
    else:  # pragma: no cover - closed enum
        raise TournamentError(f"unsupported seeding policy {policy!r}")

    now = utc_now()
    seeded: list[tuple[SeededEntrant, TournamentEntrant]] = []
    for seed_num, ent in enumerate(ordered, start=1):
        meta = SeededEntrant(
            seed=seed_num,
            entrant_id=ent.entrant_id,
            submitter=ent.submitter,
            design_name=ent.design_name,
            definition_hash=ent.definition_hash,
            planet=ent.project.world.planet,
            submitted_at=now if ent.submitted_at is None else ent.submitted_at,
        )
        seeded.append((meta, ent))
    return tuple(seeded)


def _derive_match_seed(match_def_hash: str, base_seed: int, match_id: str) -> int:
    return derive_seed(base_seed, "cb11_match", match_def_hash, match_id) % (MAX_SEED + 1)


def _resolve_match_outcome(
    verdict: CombatVerdict,
    p1_id: str,
    p2_id: str,
    seed_by_id: Mapping[str, int],
) -> tuple[str, str, MatchDecidedBy]:
    """Deterministically select bracket winner & loser from `CombatVerdict`, preserving V1 honesty."""
    if verdict.advantage is CombatAdvantage.P1:
        return p1_id, p2_id, MatchDecidedBy.STATISTICAL_ADVANTAGE
    if verdict.advantage is CombatAdvantage.P2:
        return p2_id, p1_id, MatchDecidedBy.STATISTICAL_ADVANTAGE
    if verdict.p1_wins > verdict.p2_wins:
        return p1_id, p2_id, MatchDecidedBy.HIGHER_WIN_COUNT
    if verdict.p2_wins > verdict.p1_wins:
        return p2_id, p1_id, MatchDecidedBy.HIGHER_WIN_COUNT
    # Exact tie in wins (including all-draw or 0 valid runs): higher seed (smaller seed number) advances.
    if seed_by_id[p1_id] <= seed_by_id[p2_id]:
        return p1_id, p2_id, MatchDecidedBy.SEED_TIEBREAK
    return p2_id, p1_id, MatchDecidedBy.SEED_TIEBREAK


# --- Double-Elimination Bracket Construction & Execution -----------------------------------------------------


class TournamentBracket:
    """Double-elimination combat tournament bracket with server Monte Carlo execution & Wilson CI ranking.

    Bracket topology for `N >= 2` entrants (padded to `B = next_power_of_two(N)`, `R = log2(B)` upper rounds):
    - **Upper Bracket (Winners)**:
      - Round 1 (`UB-R1-M1 .. UB-R1-M{B/2}`): standard folded seeding `(1 vs B), (4 vs 5), ...`.
        Any slot with `seed > N` is a BYE; the opponent advances immediately with `MatchStatus.BYE`.
      - Rounds `2 .. R` (`UB-R{r}-M{m}`): winners of adjacent pairs from `UB-R{r-1}`.
    - **Lower Bracket (Losers)** (present when `B >= 4`; for `B == 2`, `UB-R1-M1` loser enters Grand Final
      directly or wait — for `N == 2`, double-elimination has `UB-R1-M1` -> `GF-1` -> optional `GF-2`,
      or cleaner: in `N == 2` double elimination, entrant loses UB-R1-M1 (1st loss) and faces UB winner in
      Grand Final 1; if LB challenger wins GF-1, both have 1 loss so GF-2 reset decides the champion!):
      - For `B >= 4` (`R >= 2` upper rounds), there are `2 * (R - 1)` lower rounds:
        - `LB-R1`: pairs losers of `UB-R1` (`B/4` matches). If a UB-R1 match was a BYE, it has no loser
          (propagated as a lower-bracket BYE so no ghost entrant is ever simulated).
        - For each upper round `u = 2 .. R`:
          - `LB-R{2*(u-1)}` (drop-in round): winners of previous LB round paired against losers of `UB-R{u}`
            in reversed order on even upper rounds to avoid immediate rematches.
          - If `u < R`, `LB-R{2*(u-1)+1}` (consolidation round): pairs adjacent winners of `LB-R{2*(u-1)}`.
    - **Grand Final**:
      - `GF-1`: winner of `UB-R{R}-M1` (0 losses) vs winner of final LB round (1 loss; or loser of `UB-R1-M1`
        when `B == 2`).
      - `GF-2` (Bracket Reset): if the 0-loss upper-bracket finalist wins `GF-1`, `GF-2` is marked `SKIPPED`
        and the upper finalist is champion. If the 1-loss lower-bracket finalist wins `GF-1`, both finalists
        now have 1 loss and `GF-2` becomes `READY` to decide the champion.
    """

    def __init__(
        self,
        *,
        tournament_id: str,
        match_def: MatchDef,
        entrants: Sequence[TournamentEntrant],
        reference_platform: ReferencePlatformSpec,
        seeding_policy: SeedingPolicy = SeedingPolicy.EXPLICIT,
        cache: PartCache | None = None,
        match_runner: MatchRunner | None = None,
    ) -> None:
        if not tournament_id or len(tournament_id) > 128:
            raise TournamentError(f"invalid tournament_id {tournament_id!r}")
        self._tournament_id = tournament_id
        self._match_def = match_def
        self._match_def_hash = match_def.match_def_hash()
        self._reference_platform = reference_platform
        self._seeding_policy = seeding_policy
        self._cache = cache
        self._match_runner = match_runner

        seeded_pairs = seed_entrants(entrants, planet=match_def.planet, policy=seeding_policy)
        self._entrants: tuple[SeededEntrant, ...] = tuple(meta for meta, _ in seeded_pairs)
        self._projects: dict[str, Project] = {ent.entrant_id: ent.project for _, ent in seeded_pairs}
        self._seed_by_id: dict[str, int] = {meta.entrant_id: meta.seed for meta in self._entrants}
        self._meta_by_id: dict[str, SeededEntrant] = {meta.entrant_id: meta for meta in self._entrants}
        self._id_by_seed: dict[int, str] = {meta.seed: meta.entrant_id for meta in self._entrants}

        self._bracket_size = _next_power_of_two(len(self._entrants))
        self._matches: dict[str, TournamentMatch] = {}
        self._match_order: list[str] = []
        self._losses: dict[str, int] = {meta.entrant_id: 0 for meta in self._entrants}
        self._eliminated_in: dict[str, str | None] = {meta.entrant_id: None for meta in self._entrants}
        self._elimination_seq: list[str] = []
        self._platform: PlatformTag | None = None

        self._build_double_elimination_bracket()
        self._propagate()

    # --- Properties ------------------------------------------------------------------------------------------

    @property
    def tournament_id(self) -> str:
        return self._tournament_id

    @property
    def match_def(self) -> MatchDef:
        return self._match_def

    @property
    def match_def_hash(self) -> str:
        return self._match_def_hash

    @property
    def reference_platform(self) -> ReferencePlatformSpec:
        return self._reference_platform

    @property
    def bracket_size(self) -> int:
        return self._bracket_size

    @property
    def seeding_policy(self) -> SeedingPolicy:
        return self._seeding_policy

    @property
    def entrants(self) -> tuple[SeededEntrant, ...]:
        return self._entrants

    @property
    def platform(self) -> PlatformTag | None:
        return self._platform

    @property
    def is_complete(self) -> bool:
        gf1 = self._matches["GF-1"]
        gf2 = self._matches["GF-2"]
        if gf1.status is not MatchStatus.COMPLETED:
            return False
        return gf2.status in (MatchStatus.COMPLETED, MatchStatus.SKIPPED)

    @property
    def champion_id(self) -> str | None:
        if not self.is_complete:
            return None
        gf2 = self._matches["GF-2"]
        if gf2.status is MatchStatus.COMPLETED:
            return gf2.winner_id
        return self._matches["GF-1"].winner_id

    # --- Bracket Topology Construction -----------------------------------------------------------------------

    def _add_match(
        self,
        *,
        match_id: str,
        section: BracketSection,
        round_number: int,
        slot_index: int,
        p1_source: MatchSlotRef,
        p2_source: MatchSlotRef,
    ) -> None:
        match_seed = _derive_match_seed(self._match_def_hash, self._match_def.base_seed, match_id)
        m = TournamentMatch(
            match_id=match_id,
            section=section,
            round_number=round_number,
            slot_index=slot_index,
            p1_source=p1_source,
            p2_source=p2_source,
            match_seed=match_seed,
        )
        self._matches[match_id] = m
        self._match_order.append(match_id)

    def _build_double_elimination_bracket(self) -> None:
        b = self._bracket_size
        n_entrants = len(self._entrants)
        n_upper_rounds = int(math.log2(b))
        seed_slots = _seed_order_fold(b)

        # 1. Upper bracket rounds 1 .. R
        upper_rounds: list[list[str]] = []
        r1_ids: list[str] = []
        for idx in range(0, b, 2):
            s1, s2 = seed_slots[idx], seed_slots[idx + 1]
            mid = f"UB-R1-M{idx // 2 + 1}"
            p1_ref = MatchSlotRef(source="seed", seed=s1) if s1 <= n_entrants else MatchSlotRef(source="bye")
            p2_ref = MatchSlotRef(source="seed", seed=s2) if s2 <= n_entrants else MatchSlotRef(source="bye")
            self._add_match(
                match_id=mid,
                section=BracketSection.UPPER,
                round_number=1,
                slot_index=idx // 2,
                p1_source=p1_ref,
                p2_source=p2_ref,
            )
            r1_ids.append(mid)
        upper_rounds.append(r1_ids)

        for r in range(2, n_upper_rounds + 1):
            prev = upper_rounds[-1]
            cur: list[str] = []
            for m_idx in range(len(prev) // 2):
                mid = f"UB-R{r}-M{m_idx + 1}"
                self._add_match(
                    match_id=mid,
                    section=BracketSection.UPPER,
                    round_number=r,
                    slot_index=m_idx,
                    p1_source=MatchSlotRef(source="winner_of", match_id=prev[2 * m_idx]),
                    p2_source=MatchSlotRef(source="winner_of", match_id=prev[2 * m_idx + 1]),
                )
                cur.append(mid)
            upper_rounds.append(cur)

        ub_final_id = upper_rounds[-1][0]

        # 2. Lower bracket (when B >= 4)
        if b == 2:
            # 2-entrant double elimination: UB-R1-M1 loser gets a second chance in GF-1.
            lb_champion_ref = MatchSlotRef(source="loser_of", match_id=ub_final_id)
        else:
            lb_rounds: list[list[str]] = []
            # LB-R1: pair losers of UB-R1
            lb_r1: list[str] = []
            for m_idx in range(len(upper_rounds[0]) // 2):
                mid = f"LB-R1-M{m_idx + 1}"
                self._add_match(
                    match_id=mid,
                    section=BracketSection.LOWER,
                    round_number=1,
                    slot_index=m_idx,
                    p1_source=MatchSlotRef(source="loser_of", match_id=upper_rounds[0][2 * m_idx]),
                    p2_source=MatchSlotRef(source="loser_of", match_id=upper_rounds[0][2 * m_idx + 1]),
                )
                lb_r1.append(mid)
            lb_rounds.append(lb_r1)

            lb_round_num = 1
            for u_idx in range(1, n_upper_rounds):
                # Drop-in round: LB survivors vs UB losers from upper round (u_idx + 1).
                # Reverse UB loser order on odd u_idx to avoid immediate rematches.
                lb_round_num += 1
                prev_lb = lb_rounds[-1]
                ub_losers = list(upper_rounds[u_idx])
                if u_idx % 2 == 1 and len(ub_losers) > 1:
                    ub_losers.reverse()
                assert len(prev_lb) == len(ub_losers)
                drop_round: list[str] = []
                for m_idx, (lb_prev_id, ub_drop_id) in enumerate(zip(prev_lb, ub_losers, strict=True)):
                    mid = f"LB-R{lb_round_num}-M{m_idx + 1}"
                    self._add_match(
                        match_id=mid,
                        section=BracketSection.LOWER,
                        round_number=lb_round_num,
                        slot_index=m_idx,
                        p1_source=MatchSlotRef(source="winner_of", match_id=lb_prev_id),
                        p2_source=MatchSlotRef(source="loser_of", match_id=ub_drop_id),
                    )
                    drop_round.append(mid)
                lb_rounds.append(drop_round)

                # Consolidation round (if more than 1 match remains in LB)
                if len(drop_round) > 1:
                    lb_round_num += 1
                    cons_round: list[str] = []
                    for m_idx in range(len(drop_round) // 2):
                        mid = f"LB-R{lb_round_num}-M{m_idx + 1}"
                        self._add_match(
                            match_id=mid,
                            section=BracketSection.LOWER,
                            round_number=lb_round_num,
                            slot_index=m_idx,
                            p1_source=MatchSlotRef(source="winner_of", match_id=drop_round[2 * m_idx]),
                            p2_source=MatchSlotRef(source="winner_of", match_id=drop_round[2 * m_idx + 1]),
                        )
                        cons_round.append(mid)
                    lb_rounds.append(cons_round)

            lb_champion_ref = MatchSlotRef(source="winner_of", match_id=lb_rounds[-1][0])

        # 3. Grand Final & conditional Bracket Reset
        self._add_match(
            match_id="GF-1",
            section=BracketSection.GRAND_FINAL,
            round_number=1,
            slot_index=0,
            p1_source=MatchSlotRef(source="winner_of", match_id=ub_final_id),
            p2_source=lb_champion_ref,
        )
        self._add_match(
            match_id="GF-2",
            section=BracketSection.GRAND_FINAL_RESET,
            round_number=2,
            slot_index=0,
            p1_source=MatchSlotRef(source="winner_of", match_id="GF-1"),
            p2_source=MatchSlotRef(source="loser_of", match_id="GF-1"),
        )

    def _resolve_slot(self, ref: MatchSlotRef) -> tuple[bool, str | None]:
        """Return `(resolved, entrant_id_or_None)`. `(True, None)` denotes a BYE / absent loser."""
        if ref.source == "bye":
            return True, None
        if ref.source == "seed":
            assert ref.seed is not None
            return True, self._id_by_seed.get(ref.seed)
        assert ref.match_id is not None
        src = self._matches[ref.match_id]
        if src.status not in (MatchStatus.COMPLETED, MatchStatus.BYE):
            return False, None
        if ref.source == "winner_of":
            return True, src.winner_id
        # loser_of: BYE matches have no loser (`loser_id is None`), which propagates as a LB BYE.
        return True, src.loser_id

    def _propagate(self) -> None:
        """Advance resolved slots, BYEs, and Grand Final Reset eligibility to a fixed point."""
        changed = True
        while changed:
            changed = False
            for mid in self._match_order:
                m = self._matches[mid]
                if m.status in (MatchStatus.COMPLETED, MatchStatus.BYE, MatchStatus.SKIPPED):
                    continue

                if m.section is BracketSection.GRAND_FINAL_RESET:
                    gf1 = self._matches["GF-1"]
                    if gf1.status is not MatchStatus.COMPLETED:
                        continue
                    # Upper finalist is always GF-1 p1; if they won GF-1, they have 0 losses -> tournament over.
                    if gf1.winner_id == gf1.p1_entrant_id:
                        self._matches[mid] = m.model_copy(update={"status": MatchStatus.SKIPPED})
                        changed = True
                        continue
                    # Lower finalist won GF-1: both finalists now have 1 loss -> GF-2 is READY.
                    # Keep the original UB finalist in p1 and LB finalist in p2 (or swap? keep deterministic:
                    # p1 = GF-1 p1 (UB finalist), p2 = GF-1 p2 (LB finalist)).
                    if m.status is not MatchStatus.READY:
                        self._matches[mid] = m.model_copy(
                            update={
                                "p1_entrant_id": gf1.p1_entrant_id,
                                "p2_entrant_id": gf1.p2_entrant_id,
                                "status": MatchStatus.READY,
                            }
                        )
                        changed = True
                    continue

                r1, e1 = self._resolve_slot(m.p1_source)
                r2, e2 = self._resolve_slot(m.p2_source)

                updates: dict[str, Any] = {}
                if r1 and m.p1_entrant_id != e1:
                    updates["p1_entrant_id"] = e1
                if r2 and m.p2_entrant_id != e2:
                    updates["p2_entrant_id"] = e2

                if r1 and r2:
                    if e1 is not None and e2 is not None:
                        if m.status is not MatchStatus.READY:
                            updates["status"] = MatchStatus.READY
                    elif e1 is not None or e2 is not None:
                        winner = e1 if e1 is not None else e2
                        updates.update(
                            {
                                "status": MatchStatus.BYE,
                                "winner_id": winner,
                                "loser_id": None,
                                "decided_by": MatchDecidedBy.BYE,
                            }
                        )
                    else:
                        # Double-BYE (e.g., LB-R1 slot receiving two UB-R1 BYEs) -> empty BYE with no winner.
                        updates.update(
                            {
                                "status": MatchStatus.BYE,
                                "winner_id": None,
                                "loser_id": None,
                                "decided_by": MatchDecidedBy.BYE,
                            }
                        )

                if updates:
                    self._matches[mid] = m.model_copy(update=updates)
                    changed = True

    # --- Scheduling & Introspection --------------------------------------------------------------------------

    def matches(self, *, section: BracketSection | None = None) -> tuple[TournamentMatch, ...]:
        """All matches in deterministic bracket order (optionally filtered by section)."""
        out = [self._matches[mid] for mid in self._match_order]
        if section is not None:
            out = [m for m in out if m.section is section]
        return tuple(out)

    def get_match(self, match_id: str) -> TournamentMatch:
        try:
            return self._matches[match_id]
        except KeyError:
            raise TournamentError(f"unknown match_id {match_id!r}") from None

    def pending_matches(self) -> tuple[TournamentMatch, ...]:
        """All matches currently `READY` for server execution, in deterministic bracket schedule order."""
        return tuple(self._matches[mid] for mid in self._match_order if self._matches[mid].is_schedulable)

    def schedule_matches(self, *, max_count: int | None = None) -> tuple[TournamentMatch, ...]:
        """Return the next schedulable batch of `READY` matches (up to `max_count` if specified)."""
        ready = self.pending_matches()
        if max_count is not None:
            if max_count < 1:
                raise TournamentError(f"max_count must be >= 1, got {max_count}")
            return ready[:max_count]
        return ready

    def next_match(self) -> TournamentMatch | None:
        """Return the next single `READY` match, or `None` if the bracket is complete."""
        ready = self.pending_matches()
        return ready[0] if ready else None

    # --- Server Re-simulation Execution ----------------------------------------------------------------------

    def _simulate_match(self, m: TournamentMatch) -> CombatVerdict:
        assert m.p1_entrant_id is not None and m.p2_entrant_id is not None
        p1_proj = self._projects[m.p1_entrant_id]
        p2_proj = self._projects[m.p2_entrant_id]

        cfg = self._match_def.build_match_config(match_id=m.match_id, seed=m.match_seed)
        if self._match_def.enforce_fairness:
            validate_match_fairness(
                p1_proj,
                p2_proj,
                self._match_def.rules,
                p1_spawn=self._match_def.p1_spawn,
                p2_spawn=self._match_def.p2_spawn,
                config=cfg,
                cache=self._cache,
                strict=True,
            )

        verdict = run_combat_verdict(
            p1_proj,
            p2_proj,
            verdict_id=f"{self._tournament_id}-{m.match_id}",
            n_runs=self._match_def.n_runs,
            seed=m.match_seed,
            base_config=cfg,
            rules=self._match_def.rules,
            p1_spawn=self._match_def.p1_spawn,
            p2_spawn=self._match_def.p2_spawn,
            p1_control_mode=ControlMode.SCHEDULE,
            p2_control_mode=ControlMode.SCHEDULE,
            cache=self._cache,
            match_runner=self._match_runner,
        )

        # H3 gate: refuse non-reference server hosts before accepting an official tournament match verdict.
        self._reference_platform.require_match(verdict.platform)
        if self._platform is not None and verdict.platform != self._platform:
            raise ReferencePlatformError(
                "H1/H3 violation: match executed on a different PlatformTag than earlier matches in this tournament",
                mismatched_components=platform_tag_diff(self._platform, verdict.platform),
            )
        return verdict

    def run_match(self, match_id: str) -> TournamentMatch:
        """Execute one `READY` bracket match on the H3 reference server and advance the bracket."""
        m = self.get_match(match_id)
        if not m.is_schedulable:
            raise TournamentError(
                f"match {match_id!r} is not ready to run (status={m.status.value!r}, "
                f"p1={m.p1_entrant_id!r}, p2={m.p2_entrant_id!r})"
            )
        assert m.p1_entrant_id is not None and m.p2_entrant_id is not None

        verdict = self._simulate_match(m)
        winner_id, loser_id, decided_by = _resolve_match_outcome(
            verdict, m.p1_entrant_id, m.p2_entrant_id, self._seed_by_id
        )

        if self._platform is None:
            self._platform = verdict.platform

        completed = m.model_copy(
            update={
                "status": MatchStatus.COMPLETED,
                "winner_id": winner_id,
                "loser_id": loser_id,
                "decided_by": decided_by,
                "verdict": verdict,
                "completed_at": utc_now(),
            }
        )
        self._matches[match_id] = completed

        # Track double-elimination losses & elimination order
        self._losses[loser_id] += 1
        if m.section in (BracketSection.LOWER, BracketSection.GRAND_FINAL_RESET) or (
            m.section is BracketSection.GRAND_FINAL and winner_id == m.p1_entrant_id
        ):
            # In LB, GF-2, or when the UB finalist beats the 1-loss LB finalist in GF-1, loser is eliminated.
            if self._eliminated_in[loser_id] is None:
                self._eliminated_in[loser_id] = match_id
                self._elimination_seq.append(loser_id)

        self._propagate()
        return self._matches[match_id]

    def run_all(
        self,
        *,
        on_match_complete: Callable[[TournamentMatch], None] | None = None,
    ) -> TournamentLeaderboard:
        """Run every remaining bracket match to completion and return the final `TournamentLeaderboard`."""
        while True:
            nxt = self.next_match()
            if nxt is None:
                break
            done = self.run_match(nxt.match_id)
            if on_match_complete is not None:
                on_match_complete(done)
        return self.leaderboard()

    # --- Platform-Tagged Re-simulation Verification (A0-05 / H1–H5) ------------------------------------------

    def verify_match_resimulation(
        self,
        match_id: str,
        *,
        match_runner: MatchRunner | None = None,
        enforce_reference_platform: bool = False,
    ) -> MatchVerificationResult:
        """Re-simulate completed match `match_id` from scratch and verify H1–H5 / A0-05 reproduction."""
        m = self.get_match(match_id)
        if m.status is not MatchStatus.COMPLETED or m.verdict is None:
            raise TournamentError(f"cannot verify match {match_id!r}: status={m.status.value!r}")
        assert m.p1_entrant_id is not None and m.p2_entrant_id is not None

        cfg = self._match_def.build_match_config(match_id=m.match_id, seed=m.match_seed)
        replayed = run_combat_verdict(
            self._projects[m.p1_entrant_id],
            self._projects[m.p2_entrant_id],
            verdict_id=f"{self._tournament_id}-{m.match_id}",
            n_runs=self._match_def.n_runs,
            seed=m.match_seed,
            base_config=cfg,
            rules=self._match_def.rules,
            p1_spawn=self._match_def.p1_spawn,
            p2_spawn=self._match_def.p2_spawn,
            p1_control_mode=ControlMode.SCHEDULE,
            p2_control_mode=ControlMode.SCHEDULE,
            cache=self._cache,
            match_runner=self._match_runner if match_runner is None else match_runner,
        )
        if enforce_reference_platform:
            self._reference_platform.require_match(replayed.platform)
        return verify_verdict_pair(match_id, m.verdict, replayed)

    def verify_all_resimulations(
        self,
        *,
        match_runner: MatchRunner | None = None,
        enforce_reference_platform: bool = False,
    ) -> TournamentVerificationReport:
        """Re-simulate every completed bracket match and aggregate same-platform reproduction rate (100% target)."""
        results: list[MatchVerificationResult] = []
        for mid in self._match_order:
            m = self._matches[mid]
            if m.status is MatchStatus.COMPLETED:
                results.append(
                    self.verify_match_resimulation(
                        mid,
                        match_runner=match_runner,
                        enforce_reference_platform=enforce_reference_platform,
                    )
                )

        matched = sum(1 for r in results if r.status is VerificationStatus.VERIFIED_MATCH)
        mismatched = sum(1 for r in results if r.status is VerificationStatus.MISMATCH)
        cross_plat = sum(1 for r in results if r.status is VerificationStatus.CROSS_PLATFORM_COMPARISON)
        same_plat_total = matched + mismatched
        match_rate = None if same_plat_total == 0 else matched / same_plat_total
        all_matched = same_plat_total > 0 and mismatched == 0

        return TournamentVerificationReport(
            tournament_id=self._tournament_id,
            match_def_hash=self._match_def_hash,
            checked_matches=len(results),
            matched_matches=matched,
            mismatched_matches=mismatched,
            cross_platform_matches=cross_plat,
            match_rate_same_platform=match_rate,
            all_same_platform_matched=all_matched,
            results=tuple(results),
        )

    # --- Wilson CI Win-Rate Leaderboard Ranking --------------------------------------------------------------

    def _placements(self) -> dict[str, int | None]:
        placements: dict[str, int | None] = {e.entrant_id: None for e in self._entrants}
        if not self.is_complete:
            return placements
        champ = self.champion_id
        assert champ is not None
        placements[champ] = 1
        # Elimination order is earliest-eliminated -> latest-eliminated (runner-up is last eliminated).
        remaining_ids = [eid for eid in reversed(self._elimination_seq) if eid != champ]
        for idx, eid in enumerate(remaining_ids, start=2):
            placements[eid] = idx
        return placements

    def leaderboard(self, *, mode: RankingMode = RankingMode.P_SUCCESS) -> TournamentLeaderboard:
        """Compute deterministic Wilson-CI combat tournament standings across all entrants.

        - Denominator per entrant: ALL valid Monte Carlo runs across completed matches played by that entrant
          (`valid_runs = run_wins + run_losses + run_draws`; invalid simulation-error runs excluded, CB-06a).
        - `RankingMode.P_SUCCESS` (default): orders by `win_rate` desc, `ci_low` desc, `ci_high` desc,
          `series_won` desc, `series_lost` asc, `invalid_runs` asc, `valid_runs` desc, `seed` asc.
        - `RankingMode.WILSON_LOWER_BOUND`: orders by conservative `ci_low` desc first, then `win_rate` desc, ...
        - Every `EntrantStanding` reports `ci_overlaps_above` and `statistically_separated_from_leader` (V1).
        """
        stats: dict[str, dict[str, int]] = {
            e.entrant_id: {
                "series_played": 0,
                "series_won": 0,
                "series_lost": 0,
                "valid_runs": 0,
                "invalid_runs": 0,
                "run_wins": 0,
                "run_losses": 0,
                "run_draws": 0,
            }
            for e in self._entrants
        }

        for mid in self._match_order:
            m = self._matches[mid]
            if m.status is not MatchStatus.COMPLETED or m.verdict is None:
                continue
            assert m.p1_entrant_id is not None and m.p2_entrant_id is not None
            v = m.verdict
            s1 = stats[m.p1_entrant_id]
            s2 = stats[m.p2_entrant_id]

            s1["series_played"] += 1
            s2["series_played"] += 1
            if m.winner_id == m.p1_entrant_id:
                s1["series_won"] += 1
                s2["series_lost"] += 1
            elif m.winner_id == m.p2_entrant_id:
                s2["series_won"] += 1
                s1["series_lost"] += 1

            s1["valid_runs"] += v.valid_runs
            s1["invalid_runs"] += v.invalid_runs
            s1["run_wins"] += v.p1_wins
            s1["run_losses"] += v.p2_wins
            s1["run_draws"] += v.draws

            s2["valid_runs"] += v.valid_runs
            s2["invalid_runs"] += v.invalid_runs
            s2["run_wins"] += v.p2_wins
            s2["run_losses"] += v.p1_wins
            s2["run_draws"] += v.draws

        placements = self._placements()
        raw_rows: list[EntrantStanding] = []
        for meta in self._entrants:
            st = stats[meta.entrant_id]
            vr = st["valid_runs"]
            if vr > 0:
                wr = st["run_wins"] / vr
                lo, hi = wilson_ci(st["run_wins"], vr)
            else:
                wr, lo, hi = None, None, None
            raw_rows.append(
                EntrantStanding(
                    rank=1,
                    seed=meta.seed,
                    entrant_id=meta.entrant_id,
                    submitter=meta.submitter,
                    design_name=meta.design_name,
                    definition_hash=meta.definition_hash,
                    eliminated=self._eliminated_in[meta.entrant_id] is not None,
                    eliminated_in_match=self._eliminated_in[meta.entrant_id],
                    placement=placements[meta.entrant_id],
                    series_played=st["series_played"],
                    series_won=st["series_won"],
                    series_lost=st["series_lost"],
                    valid_runs=vr,
                    invalid_runs=st["invalid_runs"],
                    run_wins=st["run_wins"],
                    run_losses=st["run_losses"],
                    run_draws=st["run_draws"],
                    win_rate=wr,
                    ci_low=lo,
                    ci_high=hi,
                    platform=self._platform if st["series_played"] > 0 else None,
                )
            )

        def _sort_key(row: EntrantStanding) -> tuple:
            undetermined = 1 if row.win_rate is None else 0
            wr = -1.0 if row.win_rate is None else row.win_rate
            lo = -1.0 if row.ci_low is None else row.ci_low
            hi = -1.0 if row.ci_high is None else row.ci_high
            if mode is RankingMode.WILSON_LOWER_BOUND:
                primary = (undetermined, -lo, -wr, -hi)
            else:
                primary = (undetermined, -wr, -lo, -hi)
            return (
                *primary,
                -row.series_won,
                row.series_lost,
                row.invalid_runs,
                -row.valid_runs,
                row.seed,
                row.entrant_id,
            )

        ordered = sorted(raw_rows, key=_sort_key)
        leader = ordered[0]
        ranked: list[EntrantStanding] = []
        for idx, row in enumerate(ordered):
            overlaps_above = (
                False
                if idx == 0
                else _wilson_ci_overlaps(ordered[idx - 1].ci_low, ordered[idx - 1].ci_high, row.ci_low, row.ci_high)
            )
            separated = (
                idx > 0
                and leader.ci_low is not None
                and row.ci_high is not None
                and row.ci_high < leader.ci_low
            )
            ranked.append(
                row.model_copy(
                    update={
                        "rank": idx + 1,
                        "ci_overlaps_above": overlaps_above,
                        "statistically_separated_from_leader": separated,
                    }
                )
            )

        return TournamentLeaderboard(
            tournament_id=self._tournament_id,
            match_def_id=self._match_def.match_def_id,
            match_def_hash=self._match_def_hash,
            planet=self._match_def.planet,
            ranking_mode=mode,
            is_complete=self.is_complete,
            champion_id=self.champion_id,
            platform=self._platform,
            standings=tuple(ranked),
        )

    # --- Persistence Snapshot --------------------------------------------------------------------------------

    def snapshot(self) -> TournamentSnapshot:
        """Export an immutable, schema-validated `TournamentSnapshot` for storage and audit."""
        return TournamentSnapshot(
            tournament_id=self._tournament_id,
            match_def=self._match_def,
            match_def_hash=self._match_def_hash,
            bracket_size=self._bracket_size,
            seeding_policy=self._seeding_policy,
            entrants=self._entrants,
            matches=self.matches(),
            is_complete=self.is_complete,
            champion_id=self.champion_id,
            platform=self._platform,
        )

    def to_json(self, *, indent: int = 2) -> str:
        return json.dumps(self.snapshot().model_dump(mode="json"), indent=indent, ensure_ascii=False, sort_keys=True) + "\n"

    def save(self, path: str | Path) -> Path:
        """Atomically persist the tournament snapshot JSON to `path`."""
        target = Path(path)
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

    @staticmethod
    def load_snapshot(path: str | Path) -> TournamentSnapshot:
        """Load and strictly validate a persisted `TournamentSnapshot` from disk."""
        text = Path(path).read_text(encoding="utf-8")
        return TournamentSnapshot.model_validate_json(text)


__all__ = [
    "DEFAULT_TOURNAMENT_RUNS_PER_MATCH",
    "MIN_TOURNAMENT_ENTRANTS",
    "TOURNAMENT_RESIM_LABEL",
    "TOURNAMENT_SCHEMA_FORMAT",
    "TOURNAMENT_SCHEMA_VERSION",
    "TOURNAMENT_TIEBREAK_LABEL",
    "TOURNAMENT_VERDICT_LABEL",
    "BracketSection",
    "EntrantStanding",
    "MatchDecidedBy",
    "MatchDef",
    "MatchSlotRef",
    "MatchStatus",
    "MatchVerificationResult",
    "SeededEntrant",
    "SeedingPolicy",
    "TournamentBracket",
    "TournamentEntrant",
    "TournamentError",
    "TournamentLeaderboard",
    "TournamentMatch",
    "TournamentSnapshot",
    "TournamentVerificationReport",
    "seed_entrants",
    "verify_verdict_pair",
]
