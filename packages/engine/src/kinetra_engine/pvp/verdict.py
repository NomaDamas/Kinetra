"""Combat win-rate verdict with 95% Wilson score CIs, Tango difference CI, and V1 honesty (CB-06d, #327).

Implements Monte Carlo & series combat verdict evaluation over `kinetra_engine.pvp`:

- **Safety line** (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
  combat ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance
  or auto-aim. Every single-match notice and multi-run `CombatVerdict` carries
  `GAME_PHYSICS_SAFETY_LABEL`.
- **V1 honest single-match vs multi-run separation**:
  - A single execution (`n = 1`) or ANY match involving manual player control (`ControlMode.MANUAL`)
    is NEVER a statistical verdict: `single_match_verdict_notice(...)` returns a
    `SingleMatchVerdictNotice` with `is_statistical_verdict=False`, `verdict_label=SINGLE_RUN_NOT_VERDICT_LABEL`
    (`"1회 실행. 판정이 아닙니다"`), and `PLAY_PHYSICS_LABEL`.
  - Statistical win-rate verdicts (`CombatVerdict`) require BOTH sides to be driven solely by saved
    deterministic schedules (`ControlMode.SCHEDULE`) and `n_runs >= MIN_PVP_SERIES_RUNS` (2).
- **Per-match classification & CB-06a denominator**:
  - `classify_match_outcome(result, rules=...)` classifies each match into `CombatOutcomeKind`
    (`P1_WIN`, `P2_WIN`, `DRAW`, `INVALID`) using `adjudicate_match_result` when `CombatRules` is
    supplied or the match's own `PvpWinner` / `PvpTerminationReason` otherwise.
  - Denominator is ALL valid matches (`valid_runs = p1_wins + p2_wins + draws`), matching CB-06a.
    Simulation failures (`INVALID` / `UNDETERMINED`) are counted in `invalid_runs` and excluded
    from every rate and CI.
  - When `valid_runs == 0` (all matches failed), `status` is `"판정 불가"`
    (`COMBAT_VERDICT_UNDETERMINED_LABEL`), `advantage` is `None`, and all rates & CIs are `None`.
- **95% Wilson CIs & Win-rate difference CI ("우세" / "우세 없음")**:
  - `p1_win_rate`, `p2_win_rate`, and `draw_rate` each carry a 95% Wilson score confidence interval
    (`wilson_ci(k, valid_runs)`), matching `kinetra_judge.mc.wilson_ci` (`Z_95 = 1.959963984540054`).
  - Win-rate difference `p1_win_rate - p2_win_rate` carries a 95% paired trinomial score CI
    (Tango 1998, `win_rate_diff_ci(p1_wins, p2_wins, draws)`): exact antisymmetry under side swap,
    reduces to `2 * wilson_ci(p1_wins, n) - 1` when `draws == 0`, and stays strictly symmetric
    around 0 when `p1_wins == p2_wins` (including all-draw series).
  - `advantage` is `CombatAdvantage.P1` iff `diff_ci_low > 0`, `CombatAdvantage.P2` iff
    `diff_ci_high < 0`, and `CombatAdvantage.NONE` (`"우세 없음"`) whenever 0 lies inside
    `[diff_ci_low, diff_ci_high]`.
- **Monte Carlo assumption runner & OAT sensitivity ("판정을 뒤집는 가정 1위")**:
  - `run_combat_verdict(...)` draws independent per-assumption RNG streams via `derive_seed`
    (identical to `kinetra_judge.mc.derive_seed`), applies planet `ground_friction` and bound
    per-side project assumptions via `kinetra_core.apply_assumption_values` (never mutating caller
    projects), and executes real `PvpArenaSession` MuJoCo matches.
  - Symmetrical seed pairing: under `swap_sides`, side-scoped assumptions (`p1:<key>` / `p2:<key>`)
    and shared planet assumptions (`ground_friction`) keep exact correspondence so swapping P1 and P2
    with the same seed swaps `p1_wins` and `p2_wins` identically while keeping `draws` equal.
  - One-at-a-time sensitivity (`compute_combat_sensitivity` / `run_combat_verdict(..., compute_sensitivity=True)`)
    pins each shaken applied assumption to its 5% and 95% quantiles under common random numbers
    (same seed & sample indices) and ranks assumptions by `|diff_at_q95 - diff_at_q05|`, identifying
    the top assumption that flips `advantage` (`dominant_flip_assumption`).
- **Platform-tagged comparison (`compare_combat_verdicts`)**:
  - Mirrors `kinetra_judge.mc.compare_verdicts` (engine.md 5.4 H1/H2/H5): two `CombatVerdict`
    records are compared ONLY when their request identity (`COMBAT_REQUEST_FIELDS`) and full
    8-component `PlatformTag` are identical; otherwise `CombatVerdictComparison.NOT_COMPARABLE` is
    returned without claiming rate equality.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Callable, Mapping, Sequence
from enum import StrEnum
from statistics import NormalDist
from typing import Annotated, Any, Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    Assumption,
    FixedDistribution,
    NormalDistribution,
    PlatformTag,
    Project,
    UniformDistribution,
    apply_assumption_values,
    load_body,
    project_hash,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.parts import PartCache

from .models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    PLAY_PHYSICS_LABEL,
    SERIES_PLATFORM_LABEL,
    SERIES_WILSON_CI_LABEL,
    Z_95,
    PlayerSlot,
    PvpError,
    PvpMatchConfig,
    PvpMatchResult,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
    wilson_ci,
)
from .rules import (
    COMBAT_RULES_DENOMINATOR_LABEL,
    COMBAT_RULES_UNDETERMINED_LABEL,
    CombatOutcome,
    CombatRules,
    adjudicate_match_result,
)
from .session import PvpArenaSession

# --- Mandatory V1 / CB-06d Korean honesty & safety labels ----------------------------------------------------

SINGLE_RUN_NOT_VERDICT_LABEL = "1회 실행. 판정이 아닙니다"
"""Exact CB-06d DoD label for any single execution or manual-control combat match."""

COMBAT_VERDICT_UNDETERMINED_LABEL = COMBAT_RULES_UNDETERMINED_LABEL
"""Exact CB-06d DoD status when valid_runs == 0 ("판정 불가")."""

COMBAT_ADVANTAGE_NONE_LABEL = "우세 없음"
"""Exact CB-06d DoD display label when the 95% CI for (p1_win_rate - p2_win_rate) includes 0."""

COMBAT_ADVANTAGE_P1_LABEL = "A 진영(p1) 우세"
"""Display label when diff_ci_low > 0 (95% CI strictly above 0)."""

COMBAT_ADVANTAGE_P2_LABEL = "B 진영(p2) 우세"
"""Display label when diff_ci_high < 0 (95% CI strictly below 0)."""

COMBAT_VERDICT_METHOD_LABEL = (
    "대결 몬테카를로 판정: 두 진영이 모두 저장된 제어 스케줄로 움직일 때 "
    "가정표의 분포에서 표본을 뽑아 다회 시뮬을 돌리고 A 승률·B 승률·무승부율과 95% Wilson 신뢰구간을 산출했다"
)
"""V1 methodology disclosure attached to `CombatVerdict`."""

COMBAT_DIFF_CI_LABEL = (
    "우세 판정은 두 승률 차이(p1 - p2)의 95% Tango 삼항 점수 신뢰구간이 0을 포함하지 않을 때만 표시한다. "
    "0을 포함하면 '우세 없음'이다"
)
"""V1 advantage-threshold disclosure attached to `CombatVerdict`."""

COMBAT_SENSITIVITY_LABEL = (
    "가정 민감도: 적용된 확률 가정 하나씩을 5%·95% 분위수로 고정하고 나머지 가정은 같은 시드로 유지해 "
    "두 승률 차이의 변동폭과 우세 판정 뒤집기 여부를 측정했다 (일변량 국소 비교)"
)
"""V1 disclosure for one-at-a-time combat sensitivity ranking."""

COMBAT_ENGINE_APPLIED = frozenset({"ground_friction"})
"""Shared planet assumptions applied directly by `PvpArenaSession` (`PvpMatchConfig.ground_friction`)."""

COMBAT_REQUEST_FIELDS = (
    "planet",
    "p1_project_hash",
    "p2_project_hash",
    "rules_hash",
    "assumptions_hash",
    "duration_s",
    "timestep_s",
    "n_runs",
    "seed",
)
"""Request-identity fields that must match (alongside `platform`) before two `CombatVerdict`s are compared."""

_NonEmpty = Annotated[str, Field(min_length=1, max_length=160)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_UnitInterval = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_DiffInterval = Annotated[float, Field(allow_inf_nan=False, ge=-1.0, le=1.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class CombatVerdictError(PvpError):
    """Raised when combat verdict inputs violate V1 honesty, platform parity, or schema invariants."""


class ControlMode(StrEnum):
    """How a side's actuators are driven during a combat match (CB-06c / CB-06d)."""

    SCHEDULE = "schedule"
    """Deterministic saved control schedule only (eligible for Monte Carlo `CombatVerdict`)."""

    MANUAL = "manual"
    """Live manual operator control involved (NEVER eligible for statistical `CombatVerdict`; 1회 실행 only)."""


class CombatOutcomeKind(StrEnum):
    """Per-match outcome classification under CB-06a/d denominator semantics."""

    P1_WIN = "p1_win"
    P2_WIN = "p2_win"
    DRAW = "draw"
    INVALID = "invalid"
    """Simulation failure (`SIMULATION_FAILED` / `UNDETERMINED`): counted separately, excluded from denominator."""


class CombatAdvantage(StrEnum):
    """Statistical superiority verdict derived strictly from the 95% difference CI."""

    P1 = "p1"
    P2 = "p2"
    NONE = "none"

    @property
    def label_ko(self) -> str:
        if self is CombatAdvantage.P1:
            return COMBAT_ADVANTAGE_P1_LABEL
        if self is CombatAdvantage.P2:
            return COMBAT_ADVANTAGE_P2_LABEL
        return COMBAT_ADVANTAGE_NONE_LABEL


class CombatVerdictComparison(StrEnum):
    """Platform-tagged reproduction comparison outcome (mirrors `kinetra_judge.mc.VerdictComparison`)."""

    MATCH = "match"
    MISMATCH = "mismatch"
    NOT_COMPARABLE = "not_comparable"


# --- Deterministic hashing & independent per-assumption RNG streams -----------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def derive_seed(seed: int, *tags: Any) -> int:
    """32-bit stream seed from `(seed, tags)` — bit-for-bit identical to `kinetra_judge.mc.derive_seed`."""
    h = hashlib.sha256(f"{int(seed)}|".encode("utf-8") + _canonical_json(list(tags)).encode("utf-8")).hexdigest()
    return int(h[:8], 16)


def _is_random_assumption(a: Assumption) -> bool:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return d.low != d.high
    if isinstance(d, NormalDistribution):
        return d.std != 0.0
    return False


def _sample_assumption_stream(a: Assumption, n: int, seed: int, stream_key: str) -> tuple[float, ...]:
    d = a.distribution
    if isinstance(d, FixedDistribution):
        return (float(a.value.value),) * n
    rng = np.random.default_rng(derive_seed(seed, "assumption", stream_key))
    if isinstance(d, UniformDistribution):
        draws = rng.uniform(d.low, d.high, n)
    elif isinstance(d, NormalDistribution):
        draws = rng.normal(d.mean, d.std, n)
        low = -np.inf if d.clip_low is None else d.clip_low
        high = np.inf if d.clip_high is None else d.clip_high
        draws = np.clip(draws, low, high)
    else:  # pragma: no cover - closed Distribution union
        raise TypeError(f"unsupported distribution {d!r}")
    return tuple(float(v) for v in draws)


def _assumption_quantile(a: Assumption, q: float) -> float:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return float(d.low + q * (d.high - d.low))
    if isinstance(d, NormalDistribution):
        val = NormalDist(mu=d.mean, sigma=d.std).inv_cdf(q)
        if d.clip_low is not None:
            val = max(val, d.clip_low)
        if d.clip_high is not None:
            val = min(val, d.clip_high)
        return float(val)
    raise CombatVerdictError(f"assumption {a.key!r} has no random distribution quantile")


# --- Paired trinomial score CI for win-rate difference (Tango 1998) -----------------------------------------


def _tango_q_mle(w1: int, w2: int, draws: int, delta: float) -> float:
    """Constrained MLE of p2 = q under multinomial `(p1, p2, p_draw) = (q + delta, q, 1 - 2q - delta)`."""
    q_min = max(0.0, -delta)
    q_max = 0.5 * (1.0 - delta)
    if q_max <= q_min + 1e-15:
        return q_min
    if draws == 0:
        return q_max
    if w1 == 0 and w2 == 0:
        return q_min
    if w2 == 0 and delta >= 0.0:
        q = (w1 * (1.0 - delta) - 2.0 * draws * delta) / (2.0 * (w1 + draws))
        return max(q_min, min(q_max, q))
    if w1 == 0 and delta <= 0.0:
        q = (w2 * (1.0 - delta)) / (2.0 * (w2 + draws))
        return max(q_min, min(q_max, q))

    n = w1 + w2 + draws
    a = 2.0 * n
    b = -(w1 + w2) * (1.0 - delta) + 2.0 * (w2 + draws) * delta
    c = -w2 * delta * (1.0 - delta)
    disc = max(0.0, b * b - 4.0 * a * c)
    sqrt_disc = math.sqrt(disc)
    r1 = (-b + sqrt_disc) / (2.0 * a)
    r2 = (-b - sqrt_disc) / (2.0 * a)
    inside = [r for r in (r1, r2) if q_min - 1e-12 <= r <= q_max + 1e-12]
    if len(inside) == 1:
        return max(q_min, min(q_max, inside[0]))

    def _loglik(q: float) -> float:
        total = 0.0
        if w1 > 0:
            total += w1 * math.log(max(1e-300, q + delta))
        if w2 > 0:
            total += w2 * math.log(max(1e-300, q))
        if draws > 0:
            total += draws * math.log(max(1e-300, 1.0 - 2.0 * q - delta))
        return total

    candidates = [q_min, q_max, max(q_min, min(q_max, r1)), max(q_min, min(q_max, r2))]
    return max(candidates, key=_loglik)


def _tango_score(w1: int, w2: int, draws: int, delta: float) -> float:
    n = w1 + w2 + draws
    q = _tango_q_mle(w1, w2, draws, delta)
    var = max(0.0, 2.0 * q + delta * (1.0 - delta))
    num = (w1 - w2) - n * delta
    if var <= 0.0:
        if abs(num) <= 1e-15:
            return 0.0
        return math.copysign(math.inf, num)
    return num / math.sqrt(n * var)


def win_rate_diff_ci(
    p1_wins: int,
    p2_wins: int,
    draws: int,
    *,
    z: float = Z_95,
) -> tuple[float, float]:
    """95% Tango (1998) paired trinomial score CI for `p1_win_rate - p2_win_rate` over `n = p1_wins + p2_wins + draws`.

    Properties:
    - Exact antisymmetry under side swap: `win_rate_diff_ci(w2, w1, d) == (-hi, -lo)`.
    - When `draws == 0`, equals `(2 * wilson_low - 1, 2 * wilson_high - 1)` from `wilson_ci(p1_wins, n)`.
    - When `p1_wins == p2_wins` (including all-draw `w1 = w2 = 0`), the interval is strictly symmetric
      around `0.0` so `0.0` is always strictly inside (unless `n == 0`, which raises `ValueError`).
    """
    if (
        isinstance(p1_wins, bool)
        or isinstance(p2_wins, bool)
        or isinstance(draws, bool)
        or min(p1_wins, p2_wins, draws) < 0
    ):
        raise ValueError(f"counts must be non-negative integers, got ({p1_wins}, {p2_wins}, {draws})")
    n = p1_wins + p2_wins + draws
    if n < 1:
        raise ValueError("need at least 1 valid match to compute win_rate_diff_ci")
    if not (math.isfinite(z) and z > 0.0):
        raise ValueError(f"z must be finite and positive, got {z}")

    est = (p1_wins - p2_wins) / n

    if est <= -1.0:
        lo = -1.0
    elif _tango_score(p1_wins, p2_wins, draws, -1.0) <= z:
        lo = -1.0
    else:
        a, b = -1.0, est
        for _ in range(80):
            mid = 0.5 * (a + b)
            if _tango_score(p1_wins, p2_wins, draws, mid) > z:
                a = mid
            else:
                b = mid
        lo = 0.5 * (a + b)

    if est >= 1.0:
        hi = 1.0
    elif _tango_score(p1_wins, p2_wins, draws, 1.0) >= -z:
        hi = 1.0
    else:
        a, b = est, 1.0
        for _ in range(80):
            mid = 0.5 * (a + b)
            if _tango_score(p1_wins, p2_wins, draws, mid) < -z:
                b = mid
            else:
                a = mid
        hi = 0.5 * (a + b)

    lo = max(-1.0, min(est, lo))
    hi = min(1.0, max(est, hi))
    return lo, hi


def _classify_advantage(diff_ci_low: float | None, diff_ci_high: float | None) -> CombatAdvantage | None:
    if diff_ci_low is None or diff_ci_high is None:
        return None
    if diff_ci_low > 0.0:
        return CombatAdvantage.P1
    if diff_ci_high < 0.0:
        return CombatAdvantage.P2
    return CombatAdvantage.NONE


# --- Per-match classification & V1 single-match / manual notice ---------------------------------------------


class ClassifiedMatch(_Strict):
    """Per-match outcome classification tying a `PvpMatchResult` to CB-06a/d verdict semantics."""

    match_id: _NonEmpty
    seed: _Seed
    outcome: CombatOutcomeKind
    decided_by: Literal["ko", "simultaneous_ko_draw", "timeout", "simulation_failed", "match_result"]
    ko_tick: _Tick | None = None
    p1_breaks_taken: _NonNegativeInt
    p2_breaks_taken: _NonNegativeInt
    duration_simulated_s: _NonNegative
    timestep_s: _Positive
    planet: Literal["earth", "mars", "moon"]
    p1_project_hash: _Hash
    p2_project_hash: _Hash
    p1_control_mode: ControlMode = ControlMode.SCHEDULE
    p2_control_mode: ControlMode = ControlMode.SCHEDULE
    rules_hash: _Hash | None = None
    platform: PlatformTag
    replay_hash: _Hash
    trajectory_hash: _Hash | None = None

    @property
    def is_valid(self) -> bool:
        return self.outcome is not CombatOutcomeKind.INVALID

    @property
    def has_manual_control(self) -> bool:
        return self.p1_control_mode is ControlMode.MANUAL or self.p2_control_mode is ControlMode.MANUAL


def classify_match_outcome(
    result: PvpMatchResult,
    *,
    rules: CombatRules | None = None,
    p1_control_mode: ControlMode = ControlMode.SCHEDULE,
    p2_control_mode: ControlMode = ControlMode.SCHEDULE,
    p1_separator_joints: frozenset[str] = frozenset(),
    p2_separator_joints: frozenset[str] = frozenset(),
) -> ClassifiedMatch:
    """Classify one `PvpMatchResult` into `P1_WIN`, `P2_WIN`, `DRAW`, or `INVALID` (`SIMULATION_FAILED`).

    When `rules` is supplied, delegates break legality & timeout/simultaneous-KO resolution to
    `adjudicate_match_result(result, rules)` (CB-06a). Otherwise uses `result.winner` and
    `result.termination` directly.
    """
    if rules is not None:
        adjudicated: CombatOutcome = adjudicate_match_result(
            result,
            rules,
            p1_separator_joints=p1_separator_joints,
            p2_separator_joints=p2_separator_joints,
        )
        winner = adjudicated.winner
        decided_by: Literal["ko", "simultaneous_ko_draw", "timeout", "simulation_failed", "match_result"] = (
            adjudicated.decided_by
        )
        ko_tick = adjudicated.ko_tick
        p1_breaks = adjudicated.p1_legal_breaks_taken
        p2_breaks = adjudicated.p2_legal_breaks_taken
        rules_h: str | None = adjudicated.rules_hash
    else:
        winner = (
            PvpWinner.UNDETERMINED
            if result.termination is PvpTerminationReason.SIMULATION_FAILED
            else result.winner
        )
        if result.termination is PvpTerminationReason.SIMULATION_FAILED:
            decided_by = "simulation_failed"
            ko_tick = None
        elif result.termination is PvpTerminationReason.DURATION_REACHED:
            decided_by = "timeout"
            ko_tick = None
        else:
            decided_by = "simultaneous_ko_draw" if winner is PvpWinner.DRAW else "ko"
            ko_tick = result.last_tick
        p1_breaks = result.p1.broken_joints
        p2_breaks = result.p2.broken_joints
        rules_h = None

    if winner is PvpWinner.P1:
        outcome = CombatOutcomeKind.P1_WIN
    elif winner is PvpWinner.P2:
        outcome = CombatOutcomeKind.P2_WIN
    elif winner is PvpWinner.DRAW:
        outcome = CombatOutcomeKind.DRAW
    else:
        outcome = CombatOutcomeKind.INVALID

    return ClassifiedMatch(
        match_id=result.match_id,
        seed=result.seed,
        outcome=outcome,
        decided_by=decided_by,
        ko_tick=ko_tick,
        p1_breaks_taken=p1_breaks,
        p2_breaks_taken=p2_breaks,
        duration_simulated_s=result.duration_simulated_s,
        timestep_s=result.timestep_s,
        planet=result.planet,
        p1_project_hash=result.p1.project_hash,
        p2_project_hash=result.p2.project_hash,
        p1_control_mode=p1_control_mode,
        p2_control_mode=p2_control_mode,
        rules_hash=rules_h,
        platform=result.platform,
        replay_hash=result.replay_hash,
        trajectory_hash=None if result.trajectory is None else result.trajectory.hash,
    )


class SingleMatchVerdictNotice(_Strict):
    """Honest V1 notice for a single match (`n = 1`) or any match involving manual control (CB-06d DoD).

    Never produces win rates, confidence intervals, or advantage claims.
    """

    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    p1_project_hash: _Hash
    p2_project_hash: _Hash
    p1_control_mode: ControlMode
    p2_control_mode: ControlMode
    outcome: CombatOutcomeKind
    decided_by: Literal["ko", "simultaneous_ko_draw", "timeout", "simulation_failed", "match_result"]
    is_statistical_verdict: Literal[False] = False
    verdict_label: Literal[SINGLE_RUN_NOT_VERDICT_LABEL] = SINGLE_RUN_NOT_VERDICT_LABEL
    platform: PlatformTag
    replay_hash: _Hash
    labels: tuple[str, ...]


def single_match_verdict_notice(
    result: PvpMatchResult,
    *,
    rules: CombatRules | None = None,
    p1_control_mode: ControlMode = ControlMode.MANUAL,
    p2_control_mode: ControlMode = ControlMode.SCHEDULE,
) -> SingleMatchVerdictNotice:
    """Wrap a single execution or manual-control match in an honest V1 non-verdict notice.

    Always stamps `verdict_label = "1회 실행. 판정이 아닙니다"` and `is_statistical_verdict = False`.
    """
    classified = classify_match_outcome(
        result,
        rules=rules,
        p1_control_mode=p1_control_mode,
        p2_control_mode=p2_control_mode,
    )
    labels: list[str] = [
        SINGLE_RUN_NOT_VERDICT_LABEL,
        PLAY_PHYSICS_LABEL,
        GAME_PHYSICS_SAFETY_LABEL,
    ]
    if classified.has_manual_control:
        labels.append(
            "수동 조종이 포함된 대결은 조종자 변량이 개입되므로 통계적 승률·신뢰구간 판정으로 산출하지 않는다"
        )
    else:
        labels.append(
            f"1회 실행(n=1)은 표본 하나일 뿐이며 승률·신뢰구간 판정에는 최소 {MIN_PVP_SERIES_RUNS}회 이상의 "
            "가정 흔들기 몬테카를로 실행이 필요하다"
        )
    return SingleMatchVerdictNotice(
        match_id=classified.match_id,
        planet=classified.planet,
        p1_project_hash=classified.p1_project_hash,
        p2_project_hash=classified.p2_project_hash,
        p1_control_mode=p1_control_mode,
        p2_control_mode=p2_control_mode,
        outcome=classified.outcome,
        decided_by=classified.decided_by,
        platform=classified.platform,
        replay_hash=classified.replay_hash,
        labels=tuple(labels),
    )


# --- Rate intervals, sensitivity, and CombatVerdict ----------------------------------------------------------


class RateEstimate(_Strict):
    """Point estimate and 95% Wilson score CI for one outcome category over `valid_runs`."""

    count: _NonNegativeInt
    valid_runs: _NonNegativeInt
    rate: _UnitInterval | None = None
    ci_low: _UnitInterval | None = None
    ci_high: _UnitInterval | None = None

    @model_validator(mode="after")
    def _consistent(self) -> RateEstimate:
        if self.count > self.valid_runs:
            raise ValueError(f"count ({self.count}) cannot exceed valid_runs ({self.valid_runs})")
        if self.valid_runs == 0:
            if (self.rate, self.ci_low, self.ci_high) != (None, None, None):
                raise ValueError("rate and CI must be None when valid_runs == 0")
        else:
            expected_rate = self.count / self.valid_runs
            expected_lo, expected_hi = wilson_ci(self.count, self.valid_runs)
            if (self.rate, self.ci_low, self.ci_high) != (expected_rate, expected_lo, expected_hi):
                raise ValueError("rate and CI must match exact Wilson 95% over (count, valid_runs)")
        return self

    @classmethod
    def from_counts(cls, count: int, valid_runs: int) -> RateEstimate:
        if valid_runs == 0:
            return cls(count=count, valid_runs=0)
        lo, hi = wilson_ci(count, valid_runs)
        return cls(
            count=count,
            valid_runs=valid_runs,
            rate=count / valid_runs,
            ci_low=lo,
            ci_high=hi,
        )


class WinRateDifference(_Strict):
    """Difference `p1_win_rate - p2_win_rate` and its 95% Tango paired trinomial score CI."""

    diff: _DiffInterval | None = None
    ci_low: _DiffInterval | None = None
    ci_high: _DiffInterval | None = None
    ci_method: Literal["tango_trinomial_95"] = "tango_trinomial_95"
    includes_zero: bool | None = None

    @model_validator(mode="after")
    def _consistent(self) -> WinRateDifference:
        vals = (self.diff, self.ci_low, self.ci_high, self.includes_zero)
        if all(v is None for v in vals):
            return self
        if any(v is None for v in vals):
            raise ValueError("WinRateDifference fields must all be None or all populated")
        assert self.diff is not None and self.ci_low is not None and self.ci_high is not None
        if not (self.ci_low <= self.diff + 1e-12 and self.diff <= self.ci_high + 1e-12):
            raise ValueError("diff must lie within [ci_low, ci_high]")
        expected_inc = self.ci_low <= 0.0 <= self.ci_high
        if self.includes_zero != expected_inc:
            raise ValueError("includes_zero must match (ci_low <= 0.0 <= ci_high)")
        return self

    @classmethod
    def from_counts(cls, p1_wins: int, p2_wins: int, draws: int) -> WinRateDifference:
        valid = p1_wins + p2_wins + draws
        if valid == 0:
            return cls()
        lo, hi = win_rate_diff_ci(p1_wins, p2_wins, draws)
        return cls(
            diff=(p1_wins - p2_wins) / valid,
            ci_low=lo,
            ci_high=hi,
            includes_zero=(lo <= 0.0 <= hi),
        )


class CombatSensitivityScenario(_Strict):
    """One OAT quantile-pinned counterfactual scenario for a combat assumption."""

    quantile: Annotated[float, Field(strict=True, gt=0.0, lt=1.0, allow_inf_nan=False)]
    value: _Finite
    value_source: Literal["original_assumption_distribution_quantile"] = "original_assumption_distribution_quantile"
    seed: _Seed
    platform: PlatformTag
    n_runs: _PositiveInt
    valid_runs: _NonNegativeInt
    invalid_runs: _NonNegativeInt
    p1_wins: _NonNegativeInt
    p2_wins: _NonNegativeInt
    draws: _NonNegativeInt
    p1_win_rate: _UnitInterval | None = None
    p2_win_rate: _UnitInterval | None = None
    draw_rate: _UnitInterval | None = None
    win_rate_diff: _DiffInterval | None = None
    diff_ci_low: _DiffInterval | None = None
    diff_ci_high: _DiffInterval | None = None
    advantage: CombatAdvantage | None = None
    flips_advantage: bool | None = None


class CombatSensitivityRow(_Strict):
    """One applied random combat assumption ranked by `|high.win_rate_diff - low.win_rate_diff|`."""

    rank: _PositiveInt
    assumption_key: _NonEmpty
    label: _NonEmpty
    unit: _NonEmpty
    low: CombatSensitivityScenario
    high: CombatSensitivityScenario
    effect: Annotated[float, Field(allow_inf_nan=False, ge=-2.0, le=2.0)] | None = None
    """Signed `high.win_rate_diff - low.win_rate_diff`; None when either scenario has 0 valid runs."""
    flips_verdict: bool | None = None
    """True if either pinned scenario changes `advantage` relative to baseline; None if undetermined."""


class CombatSensitivitySummary(_Strict):
    """One-at-a-time sensitivity ranking over applied random assumptions for a `CombatVerdict`."""

    method: Literal["one_at_a_time_q05_q95"] = "one_at_a_time_q05_q95"
    rows: tuple[CombatSensitivityRow, ...] = ()
    dominant_assumption: str | None = None
    """Top-ranked applied assumption by `|effect|` (even if no assumption flips advantage)."""
    dominant_flip_assumption: str | None = None
    """Top-ranked assumption with `flips_verdict is True`, or `None` if no assumption flips advantage."""
    not_applied: tuple[str, ...] = ()
    labels: tuple[str, ...] = (COMBAT_SENSITIVITY_LABEL,)


class CombatVerdict(_Strict):
    """Honest V1 multi-run statistical combat verdict (CB-06d, #327).

    Invariants:
    - Requires `n_runs >= MIN_PVP_SERIES_RUNS` (2) and both sides on `ControlMode.SCHEDULE`.
    - Denominator is ALL valid runs (`valid_runs = p1_wins + p2_wins + draws`).
    - `invalid_runs` (simulation failures) are disclosed and NEVER enter the denominator.
    - When `valid_runs == 0`: `status == "판정 불가"`, `advantage is None`, all rates & CIs are `None`.
    - When `valid_runs > 0`: `status == "determined"`, `p1_rate`/`p2_rate`/`draw_rate` carry exact 95%
      Wilson score CIs, `difference` carries the 95% Tango paired trinomial score CI, and `advantage`
      is `P1` / `P2` ONLY when `0.0` is outside `[difference.ci_low, difference.ci_high]`, else `NONE`
      (`"우세 없음"`).
    - Carries the server's exact 8-component `PlatformTag` (engine.md 5.4 H1).
    """

    badge: Literal["sim"] = "sim"
    verdict_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    p1_project_hash: _Hash
    p2_project_hash: _Hash
    p1_control_mode: Literal[ControlMode.SCHEDULE] = ControlMode.SCHEDULE
    p2_control_mode: Literal[ControlMode.SCHEDULE] = ControlMode.SCHEDULE
    rules_hash: _Hash | None = None
    assumptions_hash: _Hash
    duration_s: _Positive
    timestep_s: _Positive
    seed: _Seed
    n_runs: Annotated[int, Field(strict=True, ge=MIN_PVP_SERIES_RUNS)]
    valid_runs: _NonNegativeInt
    invalid_runs: _NonNegativeInt
    p1_wins: _NonNegativeInt
    p2_wins: _NonNegativeInt
    draws: _NonNegativeInt
    status: Literal["determined", "판정 불가"]
    p1_rate: RateEstimate
    p2_rate: RateEstimate
    draw_rate: RateEstimate
    difference: WinRateDifference
    ci_method: Literal["wilson_95"] = "wilson_95"
    advantage: CombatAdvantage | None = None
    advantage_label: str
    is_statistical_verdict: Literal[True] = True
    platform: PlatformTag
    sampled: tuple[str, ...] = ()
    sampled_values: dict[str, tuple[float, ...]] = Field(default_factory=dict)
    not_applied: tuple[str, ...] = ()
    sensitivity: CombatSensitivitySummary | None = None
    dominant_flip_assumption: str | None = None
    match_replay_hashes: tuple[_Hash, ...]
    outcomes: tuple[ClassifiedMatch, ...]
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent(self) -> CombatVerdict:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}")
        if self.p1_wins + self.p2_wins + self.draws != self.valid_runs:
            raise ValueError("p1_wins + p2_wins + draws must equal valid_runs")
        if self.valid_runs + self.invalid_runs != self.n_runs:
            raise ValueError("valid_runs + invalid_runs must equal n_runs")
        if len(self.match_replay_hashes) != self.n_runs or len(self.outcomes) != self.n_runs:
            raise ValueError("match_replay_hashes and outcomes must have length n_runs")

        expected_p1 = RateEstimate.from_counts(self.p1_wins, self.valid_runs)
        expected_p2 = RateEstimate.from_counts(self.p2_wins, self.valid_runs)
        expected_draw = RateEstimate.from_counts(self.draws, self.valid_runs)
        expected_diff = WinRateDifference.from_counts(self.p1_wins, self.p2_wins, self.draws)
        if self.p1_rate != expected_p1 or self.p2_rate != expected_p2 or self.draw_rate != expected_draw:
            raise ValueError("p1_rate, p2_rate, and draw_rate must match exact 95% Wilson estimates")
        if self.difference != expected_diff:
            raise ValueError("difference must match exact 95% Tango trinomial score CI")

        if self.valid_runs == 0:
            if self.status != COMBAT_VERDICT_UNDETERMINED_LABEL:
                raise ValueError("valid_runs == 0 must have status '판정 불가'")
            if self.advantage is not None:
                raise ValueError("valid_runs == 0 must have advantage=None")
            if self.advantage_label != COMBAT_VERDICT_UNDETERMINED_LABEL:
                raise ValueError("valid_runs == 0 must have advantage_label='판정 불가'")
        else:
            if self.status != "determined":
                raise ValueError("valid_runs > 0 must have status 'determined'")
            expected_adv = _classify_advantage(self.difference.ci_low, self.difference.ci_high)
            if self.advantage is not expected_adv:
                raise ValueError(f"advantage {self.advantage!r} inconsistent with difference CI ({expected_adv!r})")
            assert expected_adv is not None
            if self.advantage_label != expected_adv.label_ko:
                raise ValueError(
                    f"advantage_label {self.advantage_label!r} must match {expected_adv.label_ko!r}"
                )

        if set(self.sampled_values) != set(self.sampled) or any(
            len(v) != self.n_runs for v in self.sampled_values.values()
        ):
            raise ValueError("sampled_values must contain exactly n_runs draws for every sampled key")

        if self.sensitivity is not None and self.dominant_flip_assumption != self.sensitivity.dominant_flip_assumption:
            raise ValueError("dominant_flip_assumption must match sensitivity.dominant_flip_assumption")

        if GAME_PHYSICS_SAFETY_LABEL not in self.labels:
            raise ValueError("CombatVerdict must include GAME_PHYSICS_SAFETY_LABEL")
        return self


# --- Series aggregation --------------------------------------------------------------------------------------


def aggregate_combat_verdict(
    matches: Sequence[PvpMatchResult] | Sequence[ClassifiedMatch],
    *,
    verdict_id: str = "combat-verdict",
    rules: CombatRules | None = None,
    seed: int = 0,
    duration_s: float | None = None,
    assumptions_hash: str | None = None,
    p1_control_mode: ControlMode = ControlMode.SCHEDULE,
    p2_control_mode: ControlMode = ControlMode.SCHEDULE,
    sampled: Sequence[str] = (),
    sampled_values: Mapping[str, Sequence[float]] | None = None,
    not_applied: Sequence[str] = (),
    sensitivity: CombatSensitivitySummary | None = None,
    p1_separator_joints: frozenset[str] = frozenset(),
    p2_separator_joints: frozenset[str] = frozenset(),
) -> CombatVerdict:
    """Aggregate `n >= 2` scheduled combat matches into an honest V1 `CombatVerdict`.

    Refuses:
    - Any manual control (`ControlMode.MANUAL`) — use `single_match_verdict_notice` instead.
    - `len(matches) < MIN_PVP_SERIES_RUNS` (2) — a single run (`n = 1`) is never a statistical verdict.
    - Mixed planets, mixed design pairs, mixed `timestep_s`, mixed `rules_hash`, or mixed `PlatformTag`s
      (engine.md 5.4 H1/H2/H5).
    """
    if p1_control_mode is ControlMode.MANUAL or p2_control_mode is ControlMode.MANUAL:
        raise CombatVerdictError(
            f"V1 정직한 판정 위반: 수동 조종이 낀 대결은 '{SINGLE_RUN_NOT_VERDICT_LABEL}'이며 "
            "통계적 승률 판정(CombatVerdict)으로 집계할 수 없습니다"
        )

    raw_list = tuple(matches)
    if len(raw_list) < MIN_PVP_SERIES_RUNS:
        raise CombatVerdictError(
            f"V1 정직한 판정 위반: 대결 승률 판정에는 최소 {MIN_PVP_SERIES_RUNS}회 이상의 스케줄 실행이 필요합니다 "
            f"(현재 {len(raw_list)}회). '{SINGLE_RUN_NOT_VERDICT_LABEL}'"
        )

    classified: list[ClassifiedMatch] = []
    for item in raw_list:
        if isinstance(item, ClassifiedMatch):
            if item.has_manual_control:
                raise CombatVerdictError(
                    f"V1 정직한 판정 위반: match {item.match_id!r}에 수동 조종이 포함돼 있어 "
                    f"'{SINGLE_RUN_NOT_VERDICT_LABEL}'로만 표시해야 합니다"
                )
            classified.append(item)
        else:
            classified.append(
                classify_match_outcome(
                    item,
                    rules=rules,
                    p1_control_mode=p1_control_mode,
                    p2_control_mode=p2_control_mode,
                    p1_separator_joints=p1_separator_joints,
                    p2_separator_joints=p2_separator_joints,
                )
            )

    first = classified[0]
    expected_rules_hash = rules.rules_hash() if rules is not None else first.rules_hash
    for idx, cm in enumerate(classified[1:], start=1):
        if cm.planet != first.planet:
            raise CombatVerdictError(
                f"match[{idx}] planet {cm.planet!r} differs from match[0] planet {first.planet!r}"
            )
        if cm.p1_project_hash != first.p1_project_hash or cm.p2_project_hash != first.p2_project_hash:
            raise CombatVerdictError(
                f"match[{idx}] design pair differs from match[0]: cannot pool different matchups into one verdict"
            )
        if cm.timestep_s != first.timestep_s:
            raise CombatVerdictError(
                f"match[{idx}] timestep_s={cm.timestep_s} differs from match[0] timestep_s={first.timestep_s}"
            )
        if cm.rules_hash != expected_rules_hash:
            raise CombatVerdictError(
                f"match[{idx}] rules_hash {cm.rules_hash!r} differs from expected {expected_rules_hash!r}"
            )
        if cm.platform != first.platform:
            raise CombatVerdictError(
                f"H2/H5 위반: match[{idx}]의 PlatformTag가 match[0]과 다릅니다. "
                "서로 다른 플랫폼 실행을 하나의 대결 판정으로 합산할 수 없습니다"
            )

    p1_wins = sum(1 for c in classified if c.outcome is CombatOutcomeKind.P1_WIN)
    p2_wins = sum(1 for c in classified if c.outcome is CombatOutcomeKind.P2_WIN)
    draws = sum(1 for c in classified if c.outcome is CombatOutcomeKind.DRAW)
    invalid_runs = sum(1 for c in classified if c.outcome is CombatOutcomeKind.INVALID)
    valid_runs = p1_wins + p2_wins + draws

    p1_rate = RateEstimate.from_counts(p1_wins, valid_runs)
    p2_rate = RateEstimate.from_counts(p2_wins, valid_runs)
    draw_rate = RateEstimate.from_counts(draws, valid_runs)
    difference = WinRateDifference.from_counts(p1_wins, p2_wins, draws)

    if valid_runs == 0:
        status: Literal["determined", "판정 불가"] = COMBAT_VERDICT_UNDETERMINED_LABEL
        advantage: CombatAdvantage | None = None
        advantage_label = COMBAT_VERDICT_UNDETERMINED_LABEL
    else:
        status = "determined"
        advantage = _classify_advantage(difference.ci_low, difference.ci_high)
        assert advantage is not None
        advantage_label = advantage.label_ko

    resolved_duration = (
        float(duration_s)
        if duration_s is not None
        else max((c.duration_simulated_s for c in classified if c.duration_simulated_s > 0.0), default=first.timestep_s)
    )
    resolved_assumptions_hash = (
        assumptions_hash
        if assumptions_hash is not None
        else _sha256({"planet": first.planet, "sampled": list(sampled), "not_applied": list(not_applied)})
    )

    sampled_tuple = tuple(sampled)
    sampled_dict: dict[str, tuple[float, ...]] = (
        {k: tuple(float(v) for v in sampled_values[k]) for k in sampled_tuple}
        if sampled_values is not None
        else {}
    )
    not_applied_tuple = tuple(not_applied)

    labels: list[str] = [
        GAME_PHYSICS_SAFETY_LABEL,
        COMBAT_VERDICT_METHOD_LABEL,
        COMBAT_RULES_DENOMINATOR_LABEL,
        SERIES_WILSON_CI_LABEL,
        COMBAT_DIFF_CI_LABEL,
        SERIES_PLATFORM_LABEL,
    ]
    for key in not_applied_tuple:
        labels.append(f"미적용: 가정 '{key}'의 분포는 시뮬 모델이 읽지 않아 흔들지 않았다")
    if invalid_runs > 0:
        labels.append(
            f"무효 판(시뮬 오류) {invalid_runs}회는 승률·무승부율·95% 신뢰구간의 분모에서 뺐다"
        )
    if valid_runs == 0:
        labels.append(
            f"유효 판이 0회이므로 '{COMBAT_VERDICT_UNDETERMINED_LABEL}'로 표시하고 승률·신뢰구간·우세를 산출하지 않았다"
        )

    return CombatVerdict(
        verdict_id=verdict_id,
        planet=first.planet,
        p1_project_hash=first.p1_project_hash,
        p2_project_hash=first.p2_project_hash,
        rules_hash=expected_rules_hash,
        assumptions_hash=resolved_assumptions_hash,
        duration_s=resolved_duration,
        timestep_s=first.timestep_s,
        seed=seed,
        n_runs=len(classified),
        valid_runs=valid_runs,
        invalid_runs=invalid_runs,
        p1_wins=p1_wins,
        p2_wins=p2_wins,
        draws=draws,
        status=status,
        p1_rate=p1_rate,
        p2_rate=p2_rate,
        draw_rate=draw_rate,
        difference=difference,
        advantage=advantage,
        advantage_label=advantage_label,
        platform=first.platform,
        sampled=sampled_tuple,
        sampled_values=sampled_dict,
        not_applied=not_applied_tuple,
        sensitivity=sensitivity,
        dominant_flip_assumption=None if sensitivity is None else sensitivity.dominant_flip_assumption,
        match_replay_hashes=tuple(c.replay_hash for c in classified),
        outcomes=tuple(classified),
        labels=tuple(labels),
    )


# --- Platform-tagged comparison (engine.md 5.4 H1/H2/H5) -----------------------------------------------------


class CombatVerdictComparisonResult(_Strict):
    """Result of comparing two `CombatVerdict` objects under H1/H2/H5 rules.

    - `NOT_COMPARABLE`: request fields (`COMBAT_REQUEST_FIELDS`) and/or `platform` differ; win rates
      are NEVER compared or called equal.
    - `MATCH`: identical request, identical `PlatformTag`, and identical recorded verdict outcome fields.
    - `MISMATCH`: identical request and `PlatformTag`, but recorded verdict fields differ (names them).
    """

    status: CombatVerdictComparison
    differs: tuple[str, ...] = ()


_COMPARABLE_OUTCOME_FIELDS = (
    "valid_runs",
    "invalid_runs",
    "p1_wins",
    "p2_wins",
    "draws",
    "status",
    "p1_rate",
    "p2_rate",
    "draw_rate",
    "difference",
    "advantage",
    "sampled",
    "sampled_values",
    "not_applied",
    "dominant_flip_assumption",
    "match_replay_hashes",
)


def compare_combat_verdicts(a: CombatVerdict, b: CombatVerdict) -> CombatVerdictComparisonResult:
    """Compare whether `b` reproduces `a` under engine.md 5.4 H1/H2/H5."""
    req_diff = tuple(f for f in COMBAT_REQUEST_FIELDS if getattr(a, f) != getattr(b, f))
    if a.platform != b.platform:
        req_diff += ("platform",)
    if req_diff:
        return CombatVerdictComparisonResult(status=CombatVerdictComparison.NOT_COMPARABLE, differs=req_diff)
    out_diff = tuple(f for f in _COMPARABLE_OUTCOME_FIELDS if getattr(a, f) != getattr(b, f))
    if out_diff:
        return CombatVerdictComparisonResult(status=CombatVerdictComparison.MISMATCH, differs=out_diff)
    return CombatVerdictComparisonResult(status=CombatVerdictComparison.MATCH, differs=())


# --- Monte Carlo combat verdict runner & OAT sensitivity -----------------------------------------------------


class _CombatAssumptionSpec:
    """Internal descriptor of one assumption row participating in a 2-side combat Monte Carlo table."""

    __slots__ = ("key", "scope", "raw_key", "assumption", "applied")

    def __init__(
        self,
        *,
        key: str,
        scope: Literal["shared", "p1", "p2"],
        raw_key: str,
        assumption: Assumption,
        applied: bool,
    ) -> None:
        self.key = key
        self.scope = scope
        self.raw_key = raw_key
        self.assumption = assumption
        self.applied = applied


def _build_combat_assumptions(
    p1_project: Project,
    p2_project: Project,
) -> tuple[tuple[_CombatAssumptionSpec, ...], str]:
    """Assemble the unified assumption list (shared planet rows + per-side project rows) and its hash."""
    if p1_project.world.planet != p2_project.world.planet:
        raise CombatVerdictError(
            f"both sides must compete on the same planet, got p1={p1_project.world.planet!r} "
            f"and p2={p2_project.world.planet!r}"
        )
    body = load_body(p1_project.world.planet)
    planet_table = verdict_assumption_table(p1_project.assumptions, body, p1_project.design)

    specs: list[_CombatAssumptionSpec] = []
    for row in planet_table.planet_rows:
        specs.append(
            _CombatAssumptionSpec(
                key=row.key,
                scope="shared",
                raw_key=row.key,
                assumption=row,
                applied=(row.key in COMBAT_ENGINE_APPLIED),
            )
        )
    for row in p1_project.assumptions.assumptions:
        specs.append(
            _CombatAssumptionSpec(
                key=f"p1:{row.key}",
                scope="p1",
                raw_key=row.key,
                assumption=row,
                applied=(row.binding is not None),
            )
        )
    for row in p2_project.assumptions.assumptions:
        specs.append(
            _CombatAssumptionSpec(
                key=f"p2:{row.key}",
                scope="p2",
                raw_key=row.key,
                assumption=row,
                applied=(row.binding is not None),
            )
        )

    ahash = _sha256(
        {
            "planet": p1_project.world.planet,
            "rows": [
                {
                    "key": s.key,
                    "scope": s.scope,
                    "applied": s.applied,
                    "assumption": s.assumption.model_dump(mode="json"),
                }
                for s in specs
            ],
        }
    )
    return tuple(specs), ahash


def _sample_combat_assumptions(
    specs: Sequence[_CombatAssumptionSpec],
    *,
    n_runs: int,
    seed: int,
    p1_project_hash: str,
    p2_project_hash: str,
    pins: Mapping[str, float] | None = None,
) -> dict[str, tuple[float, ...]]:
    """Sample every assumption row independently; side-scoped streams key by design hash so side-swaps match.

    Why key side-scoped streams by `(design_hash, raw_key)` (with a deterministic disambiguator only when
    the two designs are identical):
    - If Design A is placed in slot P1 and Design B in slot P2, Design A's bound assumption draws use
      `stream_key = f"design:{hash_A}:{raw_key}"` and Design B's use `f"design:{hash_B}:{raw_key}"`.
    - Swapping P1 <-> P2 with the same seed gives Design A and Design B the EXACT same per-sample parameter
      draws in every sample `i`, so `p1_wins` and `p2_wins` swap exactly and `draws` stays identical.
    - Shared planet assumptions (`ground_friction`) use `stream_key = raw_key` (identical regardless of slot).
    """
    pins_map = pins or {}
    same_design = p1_project_hash == p2_project_hash
    out: dict[str, tuple[float, ...]] = {}
    for spec in specs:
        if spec.key in pins_map:
            out[spec.key] = (float(pins_map[spec.key]),) * n_runs
            continue
        if spec.scope == "shared":
            stream_key = spec.raw_key
        elif spec.scope == "p1":
            stream_key = (
                f"same_design:p1:{spec.raw_key}"
                if same_design
                else f"design:{p1_project_hash}:{spec.raw_key}"
            )
        else:
            stream_key = (
                f"same_design:p2:{spec.raw_key}"
                if same_design
                else f"design:{p2_project_hash}:{spec.raw_key}"
            )
        out[spec.key] = _sample_assumption_stream(spec.assumption, n_runs, seed, stream_key)
    return out


MatchRunner = Callable[
    [int, Project, Project, PvpMatchConfig, SpawnTransform | None, SpawnTransform | None, Mapping[str, float]],
    PvpMatchResult,
]
"""Optional sample runner hook for `run_combat_verdict` (defaults to real `PvpArenaSession.run()`)."""


def _default_match_runner(
    sample_index: int,
    p1_proj: Project,
    p2_proj: Project,
    config: PvpMatchConfig,
    p1_spawn: SpawnTransform | None,
    p2_spawn: SpawnTransform | None,
    sample_values: Mapping[str, float],
    *,
    cache: PartCache | None = None,
) -> PvpMatchResult:
    _ = sample_index, sample_values
    session = PvpArenaSession(
        p1_proj,
        p2_proj,
        config=config,
        p1_spawn=p1_spawn,
        p2_spawn=p2_spawn,
        cache=cache,
    )
    return session.run()


def _execute_combat_mc(
    p1_project: Project,
    p2_project: Project,
    specs: Sequence[_CombatAssumptionSpec],
    assumptions_hash: str,
    *,
    verdict_id: str,
    n_runs: int,
    seed: int,
    base_config: PvpMatchConfig,
    rules: CombatRules | None,
    p1_spawn: SpawnTransform | None,
    p2_spawn: SpawnTransform | None,
    pins: Mapping[str, float] | None,
    cache: PartCache | None,
    match_runner: MatchRunner | None,
) -> CombatVerdict:
    p1_h = project_hash(p1_project)
    p2_h = project_hash(p2_project)
    draws = _sample_combat_assumptions(
        specs,
        n_runs=n_runs,
        seed=seed,
        p1_project_hash=p1_h,
        p2_project_hash=p2_h,
        pins=pins,
    )

    p1_bound_keys = [s.raw_key for s in specs if s.scope == "p1" and s.applied]
    p2_bound_keys = [s.raw_key for s in specs if s.scope == "p2" and s.applied]

    results: list[PvpMatchResult] = []
    for i in range(n_runs):
        sample_vals = {k: v[i] for k, v in draws.items()}
        p1_sample_proj = (
            apply_assumption_values(p1_project, {rk: sample_vals[f"p1:{rk}"] for rk in p1_bound_keys})
            if p1_bound_keys
            else p1_project
        )
        p2_sample_proj = (
            apply_assumption_values(p2_project, {rk: sample_vals[f"p2:{rk}"] for rk in p2_bound_keys})
            if p2_bound_keys
            else p2_project
        )
        gf = sample_vals.get("ground_friction", base_config.ground_friction)
        sample_seed = derive_seed(seed, "combat_sample", i) % (MAX_SEED + 1)
        cfg = base_config.model_copy(
            update={
                "match_id": f"{verdict_id}-sample-{i}",
                "seed": sample_seed,
                "ground_friction": gf,
            }
        )
        if match_runner is not None:
            res = match_runner(i, p1_sample_proj, p2_sample_proj, cfg, p1_spawn, p2_spawn, sample_vals)
        else:
            res = _default_match_runner(
                i, p1_sample_proj, p2_sample_proj, cfg, p1_spawn, p2_spawn, sample_vals, cache=cache
            )
        # Keep the nominal base project hashes on the verdict identity so varying bound assumptions
        # across samples still belong to the same base matchup (mirrors `kinetra_judge.mc.run_verdict`).
        if res.p1.project_hash != p1_h or res.p2.project_hash != p2_h:
            res = res.model_copy(
                update={
                    "p1": res.p1.model_copy(update={"project_hash": p1_h}),
                    "p2": res.p2.model_copy(update={"project_hash": p2_h}),
                }
            )
        results.append(res)

    pins_set = set(pins or ())
    shaken = [s for s in specs if _is_random_assumption(s.assumption) and s.key not in pins_set]
    sampled_keys = tuple(s.key for s in shaken if s.applied)
    not_applied_keys = tuple(s.key for s in shaken if not s.applied)

    return aggregate_combat_verdict(
        results,
        verdict_id=verdict_id,
        rules=rules,
        seed=seed,
        duration_s=base_config.duration_s,
        assumptions_hash=assumptions_hash,
        p1_control_mode=ControlMode.SCHEDULE,
        p2_control_mode=ControlMode.SCHEDULE,
        sampled=sampled_keys,
        sampled_values={k: draws[k] for k in sampled_keys},
        not_applied=not_applied_keys,
    )


def _sensitivity_row_order(row: CombatSensitivityRow) -> tuple[bool, float, str]:
    return (row.effect is None, -abs(row.effect or 0.0), row.assumption_key)


def _scenario_from_verdict(
    verdict: CombatVerdict,
    *,
    quantile: float,
    value: float,
    baseline_advantage: CombatAdvantage | None,
) -> CombatSensitivityScenario:
    if baseline_advantage is None or verdict.advantage is None:
        flips: bool | None = None
    else:
        flips = verdict.advantage is not baseline_advantage
    return CombatSensitivityScenario(
        quantile=quantile,
        value=value,
        seed=verdict.seed,
        platform=verdict.platform,
        n_runs=verdict.n_runs,
        valid_runs=verdict.valid_runs,
        invalid_runs=verdict.invalid_runs,
        p1_wins=verdict.p1_wins,
        p2_wins=verdict.p2_wins,
        draws=verdict.draws,
        p1_win_rate=verdict.p1_rate.rate,
        p2_win_rate=verdict.p2_rate.rate,
        draw_rate=verdict.draw_rate.rate,
        win_rate_diff=verdict.difference.diff,
        diff_ci_low=verdict.difference.ci_low,
        diff_ci_high=verdict.difference.ci_high,
        advantage=verdict.advantage,
        flips_advantage=flips,
    )


def run_combat_verdict(
    p1_project: Project,
    p2_project: Project,
    *,
    verdict_id: str = "combat-verdict",
    n_runs: int = 8,
    seed: int = 0,
    base_config: PvpMatchConfig | None = None,
    rules: CombatRules | None = None,
    p1_spawn: SpawnTransform | None = None,
    p2_spawn: SpawnTransform | None = None,
    p1_control_mode: ControlMode = ControlMode.SCHEDULE,
    p2_control_mode: ControlMode = ControlMode.SCHEDULE,
    compute_sensitivity: bool = False,
    cache: PartCache | None = None,
    match_runner: MatchRunner | None = None,
) -> CombatVerdict:
    """Run an `n_runs >= 2` Monte Carlo combat verdict with 95% Wilson CIs, Tango difference CI, and optional OAT sensitivity.

    Enforces V1 / CB-06d invariants:
    - Refuses `ControlMode.MANUAL` on either side (manual matches must use `single_match_verdict_notice`).
    - Refuses `n_runs < MIN_PVP_SERIES_RUNS` (2) and out-of-range seeds.
    - Never mutates `p1_project` or `p2_project`.
    - Uses real MuJoCo `PvpArenaSession` runs by default (`match_runner` is an optional test/injection hook).
    """
    if p1_control_mode is ControlMode.MANUAL or p2_control_mode is ControlMode.MANUAL:
        raise CombatVerdictError(
            f"V1 정직한 판정 위반: 수동 조종이 낀 대결은 '{SINGLE_RUN_NOT_VERDICT_LABEL}'이며 "
            "몬테카를로 승률 판정을 실행할 수 없습니다"
        )
    if isinstance(n_runs, bool) or n_runs < MIN_PVP_SERIES_RUNS:
        raise CombatVerdictError(
            f"V1 정직한 판정 위반: 대결 승률 판정은 최소 {MIN_PVP_SERIES_RUNS}회 실행이 필요합니다 (요청: {n_runs}회)"
        )
    if isinstance(seed, bool) or not (0 <= seed <= MAX_SEED):
        raise CombatVerdictError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")

    cfg = base_config if base_config is not None else (
        rules.to_match_config(match_id=verdict_id, seed=seed) if rules is not None else PvpMatchConfig(match_id=verdict_id, seed=seed)
    )
    specs, ahash = _build_combat_assumptions(p1_project, p2_project)
    baseline = _execute_combat_mc(
        p1_project,
        p2_project,
        specs,
        ahash,
        verdict_id=verdict_id,
        n_runs=n_runs,
        seed=seed,
        base_config=cfg,
        rules=rules,
        p1_spawn=p1_spawn,
        p2_spawn=p2_spawn,
        pins=None,
        cache=cache,
        match_runner=match_runner,
    )

    if not compute_sensitivity:
        return baseline

    spec_by_key = {s.key: s for s in specs}
    measured: list[tuple[_CombatAssumptionSpec, CombatSensitivityScenario, CombatSensitivityScenario]] = []
    for key in baseline.sampled:
        spec = spec_by_key[key]
        scenarios: list[CombatSensitivityScenario] = []
        for q in (0.05, 0.95):
            val = _assumption_quantile(spec.assumption, q)
            cf_hash = _sha256({"baseline": ahash, "pin_key": key, "quantile": q, "value": val})
            cf = _execute_combat_mc(
                p1_project,
                p2_project,
                specs,
                cf_hash,
                verdict_id=f"{verdict_id}-oat-{key}-q{int(round(q * 100)):02d}",
                n_runs=n_runs,
                seed=seed,
                base_config=cfg,
                rules=rules,
                p1_spawn=p1_spawn,
                p2_spawn=p2_spawn,
                pins={key: val},
                cache=cache,
                match_runner=match_runner,
            )
            scenarios.append(
                _scenario_from_verdict(cf, quantile=q, value=val, baseline_advantage=baseline.advantage)
            )
        measured.append((spec, scenarios[0], scenarios[1]))

    raw_rows: list[CombatSensitivityRow] = []
    for spec, low, high in measured:
        effect = (
            high.win_rate_diff - low.win_rate_diff
            if low.win_rate_diff is not None and high.win_rate_diff is not None
            else None
        )
        flips_vals = (low.flips_advantage, high.flips_advantage)
        flips_verdict: bool | None = (
            True
            if any(v is True for v in flips_vals)
            else None
            if any(v is None for v in flips_vals)
            else False
        )
        raw_rows.append(
            CombatSensitivityRow(
                rank=1,
                assumption_key=spec.key,
                label=spec.assumption.label,
                unit=spec.assumption.value.unit.value,
                low=low,
                high=high,
                effect=effect,
                flips_verdict=flips_verdict,
            )
        )

    ranked = tuple(
        row.model_copy(update={"rank": idx})
        for idx, row in enumerate(sorted(raw_rows, key=_sensitivity_row_order), start=1)
    )
    dominant = ranked[0].assumption_key if ranked and ranked[0].effect is not None else None
    dominant_flip = next((r.assumption_key for r in ranked if r.flips_verdict is True), None)

    sens_labels: list[str] = [COMBAT_SENSITIVITY_LABEL]
    for key in baseline.not_applied:
        sens_labels.append(f"미적용: 가정 '{key}'는 모델이 소비하지 않아 민감도를 측정하지 않았다")

    summary = CombatSensitivitySummary(
        rows=ranked,
        dominant_assumption=dominant,
        dominant_flip_assumption=dominant_flip,
        not_applied=baseline.not_applied,
        labels=tuple(sens_labels),
    )
    return baseline.model_copy(
        update={
            "sensitivity": summary,
            "dominant_flip_assumption": dominant_flip,
            "labels": baseline.labels + (COMBAT_SENSITIVITY_LABEL,),
        }
    )


__all__ = [
    "COMBAT_ADVANTAGE_NONE_LABEL",
    "COMBAT_ADVANTAGE_P1_LABEL",
    "COMBAT_ADVANTAGE_P2_LABEL",
    "COMBAT_DIFF_CI_LABEL",
    "COMBAT_ENGINE_APPLIED",
    "COMBAT_REQUEST_FIELDS",
    "COMBAT_SENSITIVITY_LABEL",
    "COMBAT_VERDICT_METHOD_LABEL",
    "COMBAT_VERDICT_UNDETERMINED_LABEL",
    "SINGLE_RUN_NOT_VERDICT_LABEL",
    "ClassifiedMatch",
    "CombatAdvantage",
    "CombatOutcomeKind",
    "CombatSensitivityRow",
    "CombatSensitivityScenario",
    "CombatSensitivitySummary",
    "CombatVerdict",
    "CombatVerdictComparison",
    "CombatVerdictComparisonResult",
    "CombatVerdictError",
    "ControlMode",
    "MatchRunner",
    "RateEstimate",
    "SingleMatchVerdictNotice",
    "WinRateDifference",
    "aggregate_combat_verdict",
    "classify_match_outcome",
    "compare_combat_verdicts",
    "derive_seed",
    "run_combat_verdict",
    "single_match_verdict_notice",
    "wilson_ci",
    "win_rate_diff_ci",
]
