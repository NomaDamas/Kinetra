"""M-03 (#241): Noisy N-seed mission scoring rules, score-rule audit, and prediction-bet knowledge-gate review.

    evaluate_mission_score(rule, verdict, *, budget_utilization=None, cleared=..., ...) -> MissionScoreEvaluation
    score_mission_seeds(rule, project, goal, *, seeds, n_per_seed=..., ...) -> MultiSeedScoreEvaluation
    audit_score_rule(rule, *, budget_limits=None, verdict=None) -> ScoreRuleAuditReport
    evaluate_prediction_bet(spec, bet, verdict) -> PredictionBetEvaluation
    knowledge_gate_decision() -> KnowledgeGateDecisionRecord
    compare_score_evaluations(a, b) -> ScoreComparisonResult

G2 / V1 / V2 / V5 contract:
- **Noisy N-seed `p_success` scoring (M-03 DoD):** A mission score is never computed from a single lucky
  preview run (`n = 1`) or fabricated/unverified inputs. Every official score requires a Monte Carlo
  `Verdict` (`badge == "sim"`, `n_samples >= min_samples >= 2`) with at least one applied noise/random
  assumption (`len(verdict.sampled) >= 1`, unless the rule explicitly marks a diagnostic zero-noise mode,
  which fails the official noisy-score audit). Multi-seed aggregation (`score_mission_seeds`) runs distinct
  seeds with the same assumption table and aggregates `p_success` and 95% Wilson CI strictly over the pooled
  determined trials (never averaging ratios across unequal denominators or hiding undetermined trials).
- **Platform-tag honesty (`engine.md` 5.4 H1/H2/H5, N-01 prep):** Every `MissionScoreEvaluation` and
  `MultiSeedScoreEvaluation` carries its `PlatformTag` and request hashes (`definition_hash`, `goal_hash`,
  `assumptions_hash`). `compare_score_evaluations` refuses to treat cross-platform or different-request
  scores as equivalent (`not_comparable`), preparing the exact contract required by downstream N-01.
- **V5 provenance & no fabricated numbers:** Every scoring weight, bonus cap, and reliability statistic is
  explicitly bound to real `Verdict` or declared/computed budget utilization values. Bonus terms without a
  backing budget utilization never award fabricated savings (`0.0` bonus + explicit audit warning/disclosure).
  No planet gravity or liquid density literals exist anywhere in this module; all planet physics come from
  `kinetra_core.load_body` via `verdict_assumption_table`.
- **Knowledge-gate review decision (M-03 DoD):** Records the structured decision on prediction-bet knowledge
  gates (`DEFERRED_OPTIONAL_IN_S2_OPT_IN`): mandatory gating that blocks Studio creation or mission scoring
  is rejected (preserves G1/G2 & `studio-plan.md` §2/§9), while an **optional, non-blocking prediction-bet
  mechanism** (`PredictionBetSpec` / `evaluate_prediction_bet`) is provided strictly as a search-budget
  efficiency multiplier (narrow, accurate prediction intervals shrink exploration budget; never alters
  physical `p_success` or bypasses V1 Monte Carlo verdicts).
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence, Set
from enum import StrEnum
from pathlib import Path
from typing import Any, Literal

from kinetra_core import (
    BODY_IDS,
    Badge,
    BlockedOperation,
    PlatformTag,
    Project,
    canonical_order,
    load_body,
    project_hash,
    require_complete,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from kinetra_engine.parts import PartCache
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .budget import DEFAULT_MIN_SAMPLES
from .goal import Goal
from .mc import (
    CI_LABEL,
    ENGINE_APPLIED,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    RunSample,
    Verdict,
    assumptions_hash,
    goal_hash,
    monte_carlo,
    run_verdict,
    wilson_ci,
)
from .mission_authoring import AuthoringScoringFormula, AuthoringVerdictCriterion

SCORE_RULES_SCHEMA_VERSION: Literal[1] = 1
"""Schema version of M-03 scoring rule & knowledge-gate evaluation artifacts."""

MIN_NOISY_SCORE_SAMPLES: int = 2
"""Hard V1 lower bound: a single preview run (`n = 1`) is never a valid score basis."""

DEFAULT_NOISY_SCORE_SAMPLES: int = DEFAULT_MIN_SAMPLES
"""Default sample count per score evaluation (`default`, matches J-04e `DEFAULT_MIN_SAMPLES` = 10)."""

DEFAULT_MULTI_SEED_COUNT: int = 3
"""Default number of distinct seeds for multi-seed robustness scoring (`default`)."""

SCORE_V1_NOISY_LABEL = (
    "점수 규칙(M-03 / V1): 점수는 잡음(랜덤 가정)을 넣은 N회 시뮬레이션 몬테카를로 판정(n >= 2)의 "
    "p_success 및 95% Wilson 신뢰구간으로만 산출한다. 1회 미리보기 실행은 점수 근거로 쓰지 않는다"
)
SCORE_PLATFORM_LABEL = (
    "점수 플랫폼 태그(H1/H2/H5): 이 점수는 함께 기록한 PlatformTag에서 나온 시뮬 판정 값이다. "
    "플랫폼 태그가 다른 실행의 점수와 동일 재현으로 비교하지 않는다"
)
SCORE_NO_FABRICATION_LABEL = (
    "출처·정직성(V5): 예산 절감 보너스는 실제 측정된 예산 활용률(0..1)이 확인된 항목에만 부여하며, "
    "미측정·근거 없는 항목은 0점으로 처리한다"
)
KNOWLEDGE_GATE_NON_VERDICT_LABEL = (
    "지식 게이트 원칙(M-03): 선택형 예측 내기는 탐색 예산 효율 규칙일 뿐이며, "
    "물리 판정(p_success·95% CI)을 바꾸거나 몬테카를로 판정을 우회하지 않는다"
)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ScoreReliabilityMetric(StrEnum):
    """Monte Carlo reliability statistic used as the primary score factor."""

    P_SUCCESS = "p_success"
    CI_LOW = "ci_low"


class AuditSeverity(StrEnum):
    """Severity of a score-rule or knowledge-gate audit finding."""

    ERROR = "error"
    WARNING = "warning"
    INFO = "info"


class ScoreAuditCode(StrEnum):
    """Machine-readable diagnostic codes emitted by `audit_score_rule`."""

    PREVIEW_RUN_REJECTED = "preview_run_rejected"
    ZERO_NOISE_NOT_OFFICIAL = "zero_noise_not_official"
    INSUFFICIENT_SAMPLES = "insufficient_samples"
    UNAPPLIED_RANDOM_ASSUMPTIONS = "unapplied_random_assumptions"
    UNDETERMINED_FRACTION_EXCEEDED = "undetermined_fraction_exceeded"
    NO_DETERMINED_SAMPLES = "no_determined_samples"
    BONUS_DOMINATES_RELIABILITY = "bonus_dominates_reliability"
    BONUS_WITHOUT_BUDGET_LIMIT = "bonus_without_budget_limit"
    FAIL_MULTIPLIER_HIGH = "fail_multiplier_high"
    RELIABILITY_THRESHOLD_LOW = "reliability_threshold_low"
    KNOWLEDGE_GATE_IS_OPT_IN = "knowledge_gate_is_opt_in"
    SINGLE_SEED_RECOMMENDATION = "single_seed_recommendation"


class ScoreAuditFinding(_Strict):
    """One Korean audit finding on a mission score rule or candidate verdict."""

    code: ScoreAuditCode
    severity: AuditSeverity
    field: str = Field(min_length=1, max_length=120)
    reason_ko: str = Field(min_length=1, max_length=500)


class MissionScoreRule(_Strict):
    """M-03 deterministic mission scoring rule grounded in noisy N-seed Monte Carlo `p_success`.

    Notes on V1/V5 invariants:
    - `min_samples >= 2` is hard-enforced (`1`-run preview is never a score basis).
    - `require_applied_noise=True` (default) requires at least one applied random assumption in
      `Verdict.sampled` so a zero-noise deterministic run cannot masquerade as a robust noisy score.
    - `reliability_metric` defaults to `p_success` (per M-03 DoD: "점수는 잡음을 넣은 N회 시드의
      p_success로 매긴다"), and supports `ci_low` for conservative leaderboard / high-reliability modes.
    - Efficiency bonuses (`mass_kg`, `energy_j`, `power_w`, `cost_usd`, `parts`) are strictly gated by
      `reliability` when `scale_bonuses_by_reliability=True` (default) so a lucky or low-reliability
      lightweight craft cannot outscore a reliable design.
    """

    schema_version: Literal[1] = SCORE_RULES_SCHEMA_VERSION
    base_points: float = Field(default=100.0, allow_inf_nan=False, gt=0.0)
    reliability_metric: ScoreReliabilityMetric = ScoreReliabilityMetric.P_SUCCESS
    min_samples: int = Field(default=DEFAULT_NOISY_SCORE_SAMPLES, strict=True, ge=MIN_NOISY_SCORE_SAMPLES)
    min_seeds: int = Field(default=1, strict=True, ge=1)
    min_reliability_for_clear: float = Field(default=0.8, allow_inf_nan=False, gt=0.0, le=1.0)
    max_undetermined_fraction: float = Field(default=0.0, allow_inf_nan=False, ge=0.0, le=1.0)
    require_applied_noise: bool = True
    require_all_random_applied: bool = False
    scale_bonuses_by_reliability: bool = True
    mass_bonus_weight: float = Field(default=0.0, allow_inf_nan=False, ge=0.0)
    energy_bonus_weight: float = Field(default=0.0, allow_inf_nan=False, ge=0.0)
    power_bonus_weight: float = Field(default=0.0, allow_inf_nan=False, ge=0.0)
    cost_bonus_weight: float = Field(default=0.0, allow_inf_nan=False, ge=0.0)
    part_count_bonus_weight: float = Field(default=0.0, allow_inf_nan=False, ge=0.0)
    fail_multiplier: float = Field(default=0.0, allow_inf_nan=False, ge=0.0, le=1.0)

    @property
    def total_bonus_weight(self) -> float:
        return math.fsum(
            (
                self.mass_bonus_weight,
                self.energy_bonus_weight,
                self.power_bonus_weight,
                self.cost_bonus_weight,
                self.part_count_bonus_weight,
            )
        )

    @property
    def max_possible_score(self) -> float:
        return math.fsum((self.base_points, self.total_bonus_weight))

    @classmethod
    def from_authoring_formula(
        cls,
        formula: AuthoringScoringFormula,
        *,
        min_samples: int = DEFAULT_NOISY_SCORE_SAMPLES,
        min_seeds: int = 1,
        min_reliability_for_clear: float = 0.8,
        max_undetermined_fraction: float = 0.0,
        require_applied_noise: bool = True,
        require_all_random_applied: bool = False,
        scale_bonuses_by_reliability: bool = True,
    ) -> "MissionScoreRule":
        """Build a `MissionScoreRule` from an M-02 `AuthoringScoringFormula` (or wire-compatible M-01 formula)."""
        metric = (
            ScoreReliabilityMetric.P_SUCCESS
            if formula.reliability_metric is AuthoringVerdictCriterion.P_SUCCESS
            else ScoreReliabilityMetric.CI_LOW
        )
        return cls(
            base_points=formula.base_points,
            reliability_metric=metric,
            min_samples=min_samples,
            min_seeds=min_seeds,
            min_reliability_for_clear=min_reliability_for_clear,
            max_undetermined_fraction=max_undetermined_fraction,
            require_applied_noise=require_applied_noise,
            require_all_random_applied=require_all_random_applied,
            scale_bonuses_by_reliability=scale_bonuses_by_reliability,
            mass_bonus_weight=formula.mass_bonus_weight,
            energy_bonus_weight=formula.energy_bonus_weight,
            power_bonus_weight=formula.power_bonus_weight,
            cost_bonus_weight=formula.cost_bonus_weight,
            part_count_bonus_weight=formula.part_count_bonus_weight,
            fail_multiplier=formula.fail_multiplier,
        )


def score_rule_hash(rule: MissionScoreRule) -> str:
    """Deterministic SHA-256 hash of a `MissionScoreRule`."""
    raw = json.dumps(rule.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    return "sha256:" + hashlib.sha256(raw.encode("utf-8")).hexdigest()


class ScoreStatus(StrEnum):
    """Outcome of scoring a `Verdict` under a `MissionScoreRule`."""

    SCORED = "scored"
    FAILED_THRESHOLD = "failed_threshold"
    INVALID_VERDICT = "invalid_verdict"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _SCORE_STATUS_KO[self]


_SCORE_STATUS_KO = {
    ScoreStatus.SCORED: "점수 산출 완료",
    ScoreStatus.FAILED_THRESHOLD: "신뢰도 기준 미달",
    ScoreStatus.INVALID_VERDICT: "판정 요건 미충족(점수 불가)",
    ScoreStatus.UNDETERMINED: "판단 불가(점수 보류)",
}


class ScoreRuleAuditReport(_Strict):
    """Audit report checking a `MissionScoreRule` (and optionally budget limits / a verdict) for V1/V5 compliance."""

    rule_hash: str
    compliant: bool
    is_verdict: Literal[False] = False
    findings: tuple[ScoreAuditFinding, ...]
    labels: tuple[str, ...]

    @property
    def errors(self) -> tuple[ScoreAuditFinding, ...]:
        return tuple(f for f in self.findings if f.severity is AuditSeverity.ERROR)

    @property
    def warnings(self) -> tuple[ScoreAuditFinding, ...]:
        return tuple(f for f in self.findings if f.severity is AuditSeverity.WARNING)


class MissionScoreEvaluation(_Strict):
    """Deterministic score computed from a real Monte Carlo `Verdict` (`badge == 'sim'`).

    When the verdict fails V1 eligibility (`n_samples < rule.min_samples`, missing applied noise when
    `require_applied_noise=True`, or undetermined samples exceeding tolerance), `score_total` is `None`
    rather than a fabricated zero or heuristic number.
    """

    badge: Literal["sim"] = "sim"
    status: ScoreStatus
    cleared: bool
    rule_hash: str
    planet: str
    definition_hash: str
    goal_hash: str
    assumptions_hash: str
    duration_s: float
    timestep_s: float
    seed: int
    n_samples: int
    n_met: int
    n_failed: int
    n_undetermined: int
    p_success: float | None
    ci_low: float | None
    ci_high: float | None
    reliability_metric: ScoreReliabilityMetric
    reliability_value: float | None
    base_points: float | None
    bonuses: dict[str, float]
    applied_multiplier: float | None
    score_total: float | None
    max_possible_score: float
    sampled_noise_keys: tuple[str, ...]
    not_applied_noise_keys: tuple[str, ...]
    platform: PlatformTag
    reasons_ko: tuple[str, ...]
    labels: tuple[str, ...]


class SeedScoreSummary(_Strict):
    """Per-seed slice recorded inside `MultiSeedScoreEvaluation`."""

    seed: int
    n_samples: int
    n_met: int
    n_failed: int
    n_undetermined: int
    p_success: float | None
    ci_low: float | None
    ci_high: float | None
    sampled_noise_keys: tuple[str, ...]
    not_applied_noise_keys: tuple[str, ...]


class MultiSeedScoreEvaluation(_Strict):
    """Aggregated N-seed noisy Monte Carlo score (`M-03` DoD: 잡음을 넣은 N회 시드의 p_success).

    All seeds must share the exact same `PlatformTag`, `planet`, `definition_hash`, `goal_hash`,
    `assumptions_hash`, `duration_s`, and `timestep_s` (H1/H2/H5). Pooled `p_success` and 95% Wilson CI
    are computed strictly from `(sum(n_met), sum(n_met + n_failed))`, never by averaging ratios.
    """

    badge: Literal["sim"] = "sim"
    status: ScoreStatus
    cleared: bool
    rule_hash: str
    planet: str
    definition_hash: str
    goal_hash: str
    assumptions_hash: str
    duration_s: float
    timestep_s: float
    seeds: tuple[int, ...]
    seed_summaries: tuple[SeedScoreSummary, ...]
    total_samples: int
    total_met: int
    total_failed: int
    total_undetermined: int
    pooled_p_success: float | None
    pooled_ci_low: float | None
    pooled_ci_high: float | None
    min_seed_p_success: float | None
    max_seed_p_success: float | None
    reliability_metric: ScoreReliabilityMetric
    reliability_value: float | None
    base_points: float | None
    bonuses: dict[str, float]
    applied_multiplier: float | None
    score_total: float | None
    max_possible_score: float
    sampled_noise_keys: tuple[str, ...]
    not_applied_noise_keys: tuple[str, ...]
    platform: PlatformTag
    reasons_ko: tuple[str, ...]
    labels: tuple[str, ...]


class ScoreComparisonStatus(StrEnum):
    """Comparison outcome between two score evaluations (mirrors `VerdictComparison`, H2/H5)."""

    MATCH = "match"
    MISMATCH = "mismatch"
    NOT_COMPARABLE = "not_comparable"


class ScoreComparisonResult(_Strict):
    """Whether two score evaluations reproduce one another under the same request and `PlatformTag`."""

    status: ScoreComparisonStatus
    differs: tuple[str, ...]
    reason_ko: str


# --- Score-rule audit & deterministic scoring --------------------------------------------------------------


_BONUS_METRIC_PAIRS: tuple[tuple[str, str, str], ...] = (
    ("mass_bonus_weight", "mass_kg", "max_mass_kg"),
    ("energy_bonus_weight", "energy_j", "max_energy_j"),
    ("power_bonus_weight", "power_w", "max_power_w"),
    ("cost_bonus_weight", "cost_usd", "max_cost_usd"),
    ("part_count_bonus_weight", "parts", "max_parts"),
)


def audit_score_rule(
    rule: MissionScoreRule,
    *,
    budget_limits: Mapping[str, float | int | None] | None = None,
    verdict: Verdict | None = None,
) -> ScoreRuleAuditReport:
    """Audit a `MissionScoreRule` (and optionally mission budget limits and a `Verdict`) for V1/V5 integrity.

    Checks:
    1. V1 noisy-sample floor (`require_applied_noise`, `min_samples >= 2`, verdict sample count & applied noise).
    2. Anti-gaming balance: warns if efficiency bonus weights exceed `base_points`, or if `fail_multiplier`
       is high enough to reward failing builds, or if `min_reliability_for_clear < 0.5`.
    3. V5 budget backing: if `budget_limits` is supplied, warns when a nonzero bonus weight has no backing limit.
    4. Verdict integrity (when `verdict` is supplied): flags `n_samples == 1` (preview run), insufficient
       samples, missing applied noise, undetermined sample overrun, or unapplied random assumptions.
    """
    findings: list[ScoreAuditFinding] = []

    if not rule.require_applied_noise:
        findings.append(
            ScoreAuditFinding(
                code=ScoreAuditCode.ZERO_NOISE_NOT_OFFICIAL,
                severity=AuditSeverity.WARNING,
                field="require_applied_noise",
                reason_ko=(
                    "require_applied_noise=False 설정이다: 잡음 없는 단일 조건 실행은 "
                    "M-03 공식 점수 기준(잡음을 넣은 N회 시드 p_success)을 충족하지 않는다"
                ),
            )
        )

    if rule.total_bonus_weight > rule.base_points:
        findings.append(
            ScoreAuditFinding(
                code=ScoreAuditCode.BONUS_DOMINATES_RELIABILITY,
                severity=AuditSeverity.WARNING,
                field="scoring.bonuses",
                reason_ko=(
                    f"효율 보너스 합계({rule.total_bonus_weight:g})가 기본 신뢰도 점수({rule.base_points:g})보다 크다: "
                    "신뢰도가 낮은 우연 성공 설계가 더 높은 점수를 받을 위험이 있다"
                ),
            )
        )

    if rule.fail_multiplier > 0.25:
        findings.append(
            ScoreAuditFinding(
                code=ScoreAuditCode.FAIL_MULTIPLIER_HIGH,
                severity=AuditSeverity.WARNING,
                field="fail_multiplier",
                reason_ko=(
                    f"실패 시 점수 배수 fail_multiplier({rule.fail_multiplier:g})가 0.25보다 크다: "
                    "통과 기준 미달 설계에 과도한 부분 점수가 부여될 수 있다"
                ),
            )
        )

    if rule.min_reliability_for_clear < 0.5:
        findings.append(
            ScoreAuditFinding(
                code=ScoreAuditCode.RELIABILITY_THRESHOLD_LOW,
                severity=AuditSeverity.WARNING,
                field="min_reliability_for_clear",
                reason_ko=(
                    f"통과 기준 min_reliability_for_clear({rule.min_reliability_for_clear:g})가 0.5 미만이다: "
                    "절반 이상 실패하는 설계가 통과로 판정될 수 있다"
                ),
            )
        )

    if rule.min_seeds == 1:
        findings.append(
            ScoreAuditFinding(
                code=ScoreAuditCode.SINGLE_SEED_RECOMMENDATION,
                severity=AuditSeverity.INFO,
                field="min_seeds",
                reason_ko=(
                    "단일 시드(min_seeds=1) 설정이다. N회 독립 시드 집계(score_mission_seeds)를 쓰면 "
                    "시드 우연성을 더 줄일 수 있다"
                ),
            )
        )

    if budget_limits is not None:
        for weight_field, _metric_key, limit_field in _BONUS_METRIC_PAIRS:
            weight = getattr(rule, weight_field)
            if weight > 0.0 and budget_limits.get(limit_field) is None:
                findings.append(
                    ScoreAuditFinding(
                        code=ScoreAuditCode.BONUS_WITHOUT_BUDGET_LIMIT,
                        severity=AuditSeverity.WARNING,
                        field=weight_field,
                        reason_ko=(
                            f"보너스 가중치 {weight_field}({weight:g})가 설정됐으나 "
                            f"대응 예산 한도({limit_field})가 없어 보너스는 항상 0점이 된다"
                        ),
                    )
                )

    if verdict is not None:
        if verdict.n_samples < MIN_NOISY_SCORE_SAMPLES:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.PREVIEW_RUN_REJECTED,
                    severity=AuditSeverity.ERROR,
                    field="verdict.n_samples",
                    reason_ko=(
                        f"표본 수가 {verdict.n_samples}회다: 1회 미리보기 실행은 판정도 점수도 아니다(V1)"
                    ),
                )
            )
        elif verdict.n_samples < rule.min_samples:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.INSUFFICIENT_SAMPLES,
                    severity=AuditSeverity.ERROR,
                    field="verdict.n_samples",
                    reason_ko=(
                        f"표본 수({verdict.n_samples})가 규칙 최소 표본 수({rule.min_samples})보다 적다"
                    ),
                )
            )

        if rule.require_applied_noise and not verdict.sampled:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.ZERO_NOISE_NOT_OFFICIAL,
                    severity=AuditSeverity.ERROR,
                    field="verdict.sampled",
                    reason_ko=(
                        "모델에 실제 적용된 잡음(랜덤 가정) 표본이 0개다: "
                        "잡음을 넣은 몬테카를로 실행만 공식 점수로 인정한다(M-03 / V1)"
                    ),
                )
            )

        if rule.require_all_random_applied and verdict.not_applied:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.UNAPPLIED_RANDOM_ASSUMPTIONS,
                    severity=AuditSeverity.ERROR,
                    field="verdict.not_applied",
                    reason_ko=(
                        f"모델에 적용되지 않은 랜덤 가정이 남아 있다: {', '.join(verdict.not_applied)}"
                    ),
                )
            )

        undetermined_frac = verdict.n_undetermined / verdict.n_samples
        if undetermined_frac > rule.max_undetermined_fraction + 1e-12:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.UNDETERMINED_FRACTION_EXCEEDED,
                    severity=AuditSeverity.ERROR,
                    field="verdict.n_undetermined",
                    reason_ko=(
                        f"판단 불가 표본 비율({undetermined_frac:.3f})이 허용 한도({rule.max_undetermined_fraction:.3f})를 넘었다"
                    ),
                )
            )

        if verdict.p_success is None or verdict.ci_low is None:
            findings.append(
                ScoreAuditFinding(
                    code=ScoreAuditCode.NO_DETERMINED_SAMPLES,
                    severity=AuditSeverity.ERROR,
                    field="verdict.p_success",
                    reason_ko="확정된 표본(met + failed)이 0개여서 p_success와 95% 신뢰구간을 산출할 수 없다",
                )
            )

    findings.append(
        ScoreAuditFinding(
            code=ScoreAuditCode.KNOWLEDGE_GATE_IS_OPT_IN,
            severity=AuditSeverity.INFO,
            field="knowledge_gate",
            reason_ko=(
                "M-03 결정: 필수 지식 게이트는 도입하지 않으며, 선택형 예측 내기는 탐색 예산 효율 규칙으로만 동작한다"
            ),
        )
    )

    compliant = not any(f.severity is AuditSeverity.ERROR for f in findings)
    return ScoreRuleAuditReport(
        rule_hash=score_rule_hash(rule),
        compliant=compliant,
        findings=tuple(findings),
        labels=(SCORE_V1_NOISY_LABEL, SCORE_NO_FABRICATION_LABEL, KNOWLEDGE_GATE_NON_VERDICT_LABEL),
    )


def _compute_bonuses(
    rule: MissionScoreRule,
    reliability: float,
    budget_utilization: Mapping[str, float | None] | None,
) -> dict[str, float]:
    """Compute efficiency bonuses strictly from verified budget utilization in [0, 1].

    Unmeasured (`None`), missing, or over-budget (`> 1.0`) entries yield exactly `0.0` (V5: never fabricated).
    """
    util_map = budget_utilization or {}
    rel_factor = reliability if rule.scale_bonuses_by_reliability else 1.0
    out: dict[str, float] = {}
    for weight_field, metric_key, _limit_field in _BONUS_METRIC_PAIRS:
        weight = getattr(rule, weight_field)
        raw_util = util_map.get(metric_key)
        if weight == 0.0 or raw_util is None:
            out[metric_key] = 0.0
            continue
        if isinstance(raw_util, bool) or not isinstance(raw_util, (int, float)) or not math.isfinite(raw_util):
            raise ValueError(f"budget_utilization[{metric_key!r}] must be a finite float or None, got {raw_util!r}")
        if raw_util < 0.0:
            raise ValueError(f"budget_utilization[{metric_key!r}] cannot be negative, got {raw_util!r}")
        if raw_util > 1.0 + 1e-12:
            out[metric_key] = 0.0
            continue
        savings = max(0.0, min(1.0, 1.0 - float(raw_util)))
        out[metric_key] = weight * savings * rel_factor
    return out


def _reliability_of(metric: ScoreReliabilityMetric, p_success: float | None, ci_low: float | None) -> float | None:
    return p_success if metric is ScoreReliabilityMetric.P_SUCCESS else ci_low


def evaluate_mission_score(
    rule: MissionScoreRule,
    verdict: Verdict,
    *,
    budget_utilization: Mapping[str, float | None] | None = None,
    constraints_passed: bool = True,
    budget_passed: bool = True,
) -> MissionScoreEvaluation:
    """Deterministically score a single Monte Carlo `Verdict` under `rule` (M-03 / V1 / V5).

    - Rejects preview runs (`n_samples < 2`) and under-sampled or zero-noise verdicts without fabricating a score.
    - Reports `UNDETERMINED` (with `score_total=None`) if undetermined trials exceed `max_undetermined_fraction`,
      if no determined trials exist, or if `require_all_random_applied` is violated.
    - Computes deterministic `base_points` + verified `bonuses` scaled by reliability (`p_success` or `ci_low`)
      and `fail_multiplier` when not cleared.
    """
    r_hash = score_rule_hash(rule)
    reasons: list[str] = []
    invalid = False
    undetermined = False

    if verdict.n_samples < MIN_NOISY_SCORE_SAMPLES:
        invalid = True
        reasons.append(f"표본 수({verdict.n_samples})가 2 미만이다: 1회 미리보기 실행은 점수 근거가 아니다(V1)")
    elif verdict.n_samples < rule.min_samples:
        invalid = True
        reasons.append(f"표본 수({verdict.n_samples})가 규칙 최소 표본 수({rule.min_samples})보다 적다")

    if rule.require_applied_noise and not verdict.sampled:
        invalid = True
        reasons.append("모델에 적용된 잡음(랜덤 가정)이 없어 M-03 잡음 기반 점수를 산출할 수 없다")

    undetermined_fraction = verdict.n_undetermined / verdict.n_samples
    if undetermined_fraction > rule.max_undetermined_fraction + 1e-12:
        undetermined = True
        reasons.append(
            f"판단 불가 표본 비율({undetermined_fraction:.3f})이 허용 한도({rule.max_undetermined_fraction:.3f})를 초과했다"
        )

    if rule.require_all_random_applied and verdict.not_applied:
        undetermined = True
        reasons.append(f"모델에 적용되지 않은 랜덤 가정이 남아 있다: {', '.join(verdict.not_applied)}")

    rel_val = _reliability_of(rule.reliability_metric, verdict.p_success, verdict.ci_low)
    if rel_val is None:
        undetermined = True
        reasons.append("확정된 표본이 없어 p_success / 95% 신뢰구간을 계산할 수 없다")

    labels = tuple(
        dict.fromkeys(
            (
                SCORE_V1_NOISY_LABEL,
                SCORE_PLATFORM_LABEL,
                SCORE_NO_FABRICATION_LABEL,
                VERDICT_LABEL,
                CI_LABEL,
                PLATFORM_LABEL,
                *verdict.labels,
            )
        )
    )

    empty_bonuses = {metric_key: 0.0 for _, metric_key, _ in _BONUS_METRIC_PAIRS}

    if invalid or undetermined:
        return MissionScoreEvaluation(
            status=ScoreStatus.INVALID_VERDICT if invalid else ScoreStatus.UNDETERMINED,
            cleared=False,
            rule_hash=r_hash,
            planet=verdict.planet,
            definition_hash=verdict.definition_hash,
            goal_hash=verdict.goal_hash,
            assumptions_hash=verdict.assumptions_hash,
            duration_s=verdict.duration_s,
            timestep_s=verdict.timestep_s,
            seed=verdict.seed,
            n_samples=verdict.n_samples,
            n_met=verdict.n_met,
            n_failed=verdict.n_failed,
            n_undetermined=verdict.n_undetermined,
            p_success=verdict.p_success,
            ci_low=verdict.ci_low,
            ci_high=verdict.ci_high,
            reliability_metric=rule.reliability_metric,
            reliability_value=rel_val,
            base_points=None,
            bonuses=empty_bonuses,
            applied_multiplier=None,
            score_total=None,
            max_possible_score=rule.max_possible_score,
            sampled_noise_keys=verdict.sampled,
            not_applied_noise_keys=verdict.not_applied,
            platform=verdict.platform,
            reasons_ko=tuple(reasons),
            labels=labels,
        )

    assert rel_val is not None
    meets_reliability = rel_val + 1e-12 >= rule.min_reliability_for_clear
    if not meets_reliability:
        reasons.append(
            f"신뢰도 지표 {rule.reliability_metric.value}={rel_val:.4f}가 통과 기준 "
            f"{rule.min_reliability_for_clear:.4f}에 못 미쳤다"
        )
    if not constraints_passed:
        reasons.append("미션 환경·시작 제약을 충족하지 못했다")
    if not budget_passed:
        reasons.append("미션 자원 예산을 초과했다")

    cleared = meets_reliability and constraints_passed and budget_passed
    base = rule.base_points * rel_val
    bonuses = _compute_bonuses(rule, rel_val, budget_utilization)
    raw_total = math.fsum((base, *bonuses.values()))
    multiplier = 1.0 if cleared else rule.fail_multiplier
    total = raw_total * multiplier

    if cleared:
        reasons.append(
            f"잡음 포함 {verdict.n_samples}회 판정 통과: "
            f"{rule.reliability_metric.value}={rel_val:.4f} "
            f"(p_success={verdict.p_success:.4f}, 95% CI [{verdict.ci_low:.4f}, {verdict.ci_high:.4f}]), "
            f"총점 {total:.2f}/{rule.max_possible_score:.2f}"
        )

    return MissionScoreEvaluation(
        status=ScoreStatus.SCORED if cleared else ScoreStatus.FAILED_THRESHOLD,
        cleared=cleared,
        rule_hash=r_hash,
        planet=verdict.planet,
        definition_hash=verdict.definition_hash,
        goal_hash=verdict.goal_hash,
        assumptions_hash=verdict.assumptions_hash,
        duration_s=verdict.duration_s,
        timestep_s=verdict.timestep_s,
        seed=verdict.seed,
        n_samples=verdict.n_samples,
        n_met=verdict.n_met,
        n_failed=verdict.n_failed,
        n_undetermined=verdict.n_undetermined,
        p_success=verdict.p_success,
        ci_low=verdict.ci_low,
        ci_high=verdict.ci_high,
        reliability_metric=rule.reliability_metric,
        reliability_value=rel_val,
        base_points=base,
        bonuses=bonuses,
        applied_multiplier=multiplier,
        score_total=total,
        max_possible_score=rule.max_possible_score,
        sampled_noise_keys=verdict.sampled,
        not_applied_noise_keys=verdict.not_applied,
        platform=verdict.platform,
        reasons_ko=tuple(reasons),
        labels=labels,
    )


def aggregate_seed_verdicts(
    rule: MissionScoreRule,
    verdicts: Sequence[Verdict],
    *,
    budget_utilization: Mapping[str, float | None] | None = None,
    constraints_passed: bool = True,
    budget_passed: bool = True,
) -> MultiSeedScoreEvaluation:
    """Aggregate multiple distinct-seed `Verdict`s into one pooled noisy N-seed mission score.

    Enforces H1/H2/H5 homogeneity: all verdicts must come from the same `PlatformTag`, `planet`,
    `definition_hash`, `goal_hash`, `assumptions_hash`, `duration_s`, and `timestep_s`, and must have
    distinct seeds (duplicate seeds would double-count identical Monte Carlo draws).
    """
    if not verdicts:
        raise ValueError("verdicts must contain at least one Verdict")

    ordered = sorted(verdicts, key=lambda v: v.seed)
    seeds = tuple(v.seed for v in ordered)
    if len(set(seeds)) != len(seeds):
        raise ValueError(f"verdicts must have distinct seeds to avoid double-counting identical draws, got {seeds}")

    first = ordered[0]
    for v in ordered[1:]:
        if v.platform != first.platform:
            raise ValueError("cannot aggregate verdicts with different PlatformTag values (engine.md 5.4 H1/H5)")
        if (
            v.planet != first.planet
            or v.definition_hash != first.definition_hash
            or v.goal_hash != first.goal_hash
            or v.assumptions_hash != first.assumptions_hash
            or not math.isclose(v.duration_s, first.duration_s, rel_tol=0.0, abs_tol=1e-9)
            or not math.isclose(v.timestep_s, first.timestep_s, rel_tol=0.0, abs_tol=1e-12)
        ):
            raise ValueError(
                "cannot aggregate verdicts from different project, planet, goal, assumption table, duration, or timestep"
            )

    total_samples = sum(v.n_samples for v in ordered)
    total_met = sum(v.n_met for v in ordered)
    total_failed = sum(v.n_failed for v in ordered)
    total_undetermined = sum(v.n_undetermined for v in ordered)
    determined = total_met + total_failed
    pooled_p, pooled_ci = (total_met / determined, wilson_ci(total_met, determined)) if determined else (None, (None, None))

    seed_p_values = [v.p_success for v in ordered if v.p_success is not None]
    min_seed_p = min(seed_p_values) if seed_p_values else None
    max_seed_p = max(seed_p_values) if seed_p_values else None

    sampled_keys = tuple(sorted(set().union(*(v.sampled for v in ordered))))
    not_applied_keys = tuple(sorted(set().union(*(v.not_applied for v in ordered))))

    summaries = tuple(
        SeedScoreSummary(
            seed=v.seed,
            n_samples=v.n_samples,
            n_met=v.n_met,
            n_failed=v.n_failed,
            n_undetermined=v.n_undetermined,
            p_success=v.p_success,
            ci_low=v.ci_low,
            ci_high=v.ci_high,
            sampled_noise_keys=v.sampled,
            not_applied_noise_keys=v.not_applied,
        )
        for v in ordered
    )

    r_hash = score_rule_hash(rule)
    reasons: list[str] = []
    invalid = False
    undetermined = False

    if len(ordered) < rule.min_seeds:
        invalid = True
        reasons.append(f"시드 개수({len(ordered)})가 규칙 최소 시드 수({rule.min_seeds})보다 적다")

    if total_samples < MIN_NOISY_SCORE_SAMPLES:
        invalid = True
        reasons.append(f"총 표본 수({total_samples})가 2 미만이다: 1회 미리보기 실행은 점수 근거가 아니다(V1)")
    elif total_samples < rule.min_samples:
        invalid = True
        reasons.append(f"총 표본 수({total_samples})가 규칙 최소 표본 수({rule.min_samples})보다 적다")

    if rule.require_applied_noise and not sampled_keys:
        invalid = True
        reasons.append("모델에 적용된 잡음(랜덤 가정)이 없어 M-03 잡음 기반 점수를 산출할 수 없다")

    undetermined_fraction = total_undetermined / total_samples
    if undetermined_fraction > rule.max_undetermined_fraction + 1e-12:
        undetermined = True
        reasons.append(
            f"판단 불가 표본 비율({undetermined_fraction:.3f})이 허용 한도({rule.max_undetermined_fraction:.3f})를 초과했다"
        )

    if rule.require_all_random_applied and not_applied_keys:
        undetermined = True
        reasons.append(f"모델에 적용되지 않은 랜덤 가정이 남아 있다: {', '.join(not_applied_keys)}")

    rel_val = _reliability_of(rule.reliability_metric, pooled_p, pooled_ci[0])
    if rel_val is None:
        undetermined = True
        reasons.append("확정된 표본이 없어 통합 p_success / 95% 신뢰구간을 계산할 수 없다")

    verdict_labels = [lbl for v in ordered for lbl in v.labels]
    labels = tuple(
        dict.fromkeys(
            (
                SCORE_V1_NOISY_LABEL,
                SCORE_PLATFORM_LABEL,
                SCORE_NO_FABRICATION_LABEL,
                VERDICT_LABEL,
                CI_LABEL,
                PLATFORM_LABEL,
                *verdict_labels,
            )
        )
    )
    empty_bonuses = {metric_key: 0.0 for _, metric_key, _ in _BONUS_METRIC_PAIRS}

    if invalid or undetermined:
        return MultiSeedScoreEvaluation(
            status=ScoreStatus.INVALID_VERDICT if invalid else ScoreStatus.UNDETERMINED,
            cleared=False,
            rule_hash=r_hash,
            planet=first.planet,
            definition_hash=first.definition_hash,
            goal_hash=first.goal_hash,
            assumptions_hash=first.assumptions_hash,
            duration_s=first.duration_s,
            timestep_s=first.timestep_s,
            seeds=seeds,
            seed_summaries=summaries,
            total_samples=total_samples,
            total_met=total_met,
            total_failed=total_failed,
            total_undetermined=total_undetermined,
            pooled_p_success=pooled_p,
            pooled_ci_low=pooled_ci[0],
            pooled_ci_high=pooled_ci[1],
            min_seed_p_success=min_seed_p,
            max_seed_p_success=max_seed_p,
            reliability_metric=rule.reliability_metric,
            reliability_value=rel_val,
            base_points=None,
            bonuses=empty_bonuses,
            applied_multiplier=None,
            score_total=None,
            max_possible_score=rule.max_possible_score,
            sampled_noise_keys=sampled_keys,
            not_applied_noise_keys=not_applied_keys,
            platform=first.platform,
            reasons_ko=tuple(reasons),
            labels=labels,
        )

    assert rel_val is not None
    meets_reliability = rel_val + 1e-12 >= rule.min_reliability_for_clear
    if not meets_reliability:
        reasons.append(
            f"통합 신뢰도 {rule.reliability_metric.value}={rel_val:.4f}가 통과 기준 "
            f"{rule.min_reliability_for_clear:.4f}에 못 미쳤다"
        )
    if not constraints_passed:
        reasons.append("미션 환경·시작 제약을 충족하지 못했다")
    if not budget_passed:
        reasons.append("미션 자원 예산을 초과했다")

    cleared = meets_reliability and constraints_passed and budget_passed
    base = rule.base_points * rel_val
    bonuses = _compute_bonuses(rule, rel_val, budget_utilization)
    raw_total = math.fsum((base, *bonuses.values()))
    multiplier = 1.0 if cleared else rule.fail_multiplier
    total = raw_total * multiplier

    if cleared:
        reasons.append(
            f"잡음 포함 {len(ordered)}개 시드(총 {total_samples}회) 통합 판정 통과: "
            f"{rule.reliability_metric.value}={rel_val:.4f} "
            f"(pooled p_success={pooled_p:.4f}, 95% CI [{pooled_ci[0]:.4f}, {pooled_ci[1]:.4f}]), "
            f"총점 {total:.2f}/{rule.max_possible_score:.2f}"
        )

    return MultiSeedScoreEvaluation(
        status=ScoreStatus.SCORED if cleared else ScoreStatus.FAILED_THRESHOLD,
        cleared=cleared,
        rule_hash=r_hash,
        planet=first.planet,
        definition_hash=first.definition_hash,
        goal_hash=first.goal_hash,
        assumptions_hash=first.assumptions_hash,
        duration_s=first.duration_s,
        timestep_s=first.timestep_s,
        seeds=seeds,
        seed_summaries=summaries,
        total_samples=total_samples,
        total_met=total_met,
        total_failed=total_failed,
        total_undetermined=total_undetermined,
        pooled_p_success=pooled_p,
        pooled_ci_low=pooled_ci[0],
        pooled_ci_high=pooled_ci[1],
        min_seed_p_success=min_seed_p,
        max_seed_p_success=max_seed_p,
        reliability_metric=rule.reliability_metric,
        reliability_value=rel_val,
        base_points=base,
        bonuses=bonuses,
        applied_multiplier=multiplier,
        score_total=total,
        max_possible_score=rule.max_possible_score,
        sampled_noise_keys=sampled_keys,
        not_applied_noise_keys=not_applied_keys,
        platform=first.platform,
        reasons_ko=tuple(reasons),
        labels=labels,
    )


def score_mission_seeds(
    rule: MissionScoreRule,
    project: Project,
    goal: Goal,
    *,
    duration_s: float,
    seeds: Sequence[int],
    n_per_seed: int | None = None,
    project_id: str = "mission-score",
    revision: int = 0,
    budget_utilization: Mapping[str, float | None] | None = None,
    constraints_passed: bool = True,
    budget_passed: bool = True,
    run_sample: RunSample | None = None,
    applied: Set[str] | None = None,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> MultiSeedScoreEvaluation:
    """Execute noisy Monte Carlo verdicts over `seeds` and return the pooled `MultiSeedScoreEvaluation`.

    Uses `kinetra_core.load_body(project.world.planet)` via `verdict_assumption_table` (zero hardcoded
    planet constants) and either the real MuJoCo engine (`run_verdict`) or a caller-injected `run_sample`.
    """
    require_complete(project, BlockedOperation.VERDICT)
    canon = canonical_order(project)
    if canon.world.planet not in BODY_IDS:
        raise ValueError(f"알 수 없는 행성 '{canon.world.planet}'이다; 지원 행성: {', '.join(BODY_IDS)}")
    if not isinstance(duration_s, (int, float)) or isinstance(duration_s, bool) or not math.isfinite(duration_s) or duration_s <= 0.0:
        raise ValueError(f"duration_s must be finite and > 0, got {duration_s!r}")
    if not seeds:
        raise ValueError("seeds must not be empty")
    seed_list = list(seeds)
    for s in seed_list:
        if not isinstance(s, int) or isinstance(s, bool) or not 0 <= s <= MAX_SEED:
            raise ValueError(f"seed must be an int in 0 .. {MAX_SEED}, got {s!r}")
    if len(set(seed_list)) != len(seed_list):
        raise ValueError(f"seeds must be distinct, got {seed_list!r}")

    if n_per_seed is None:
        per_seed = max(1, math.ceil(rule.min_samples / len(seed_list)))
        if len(seed_list) == 1:
            per_seed = max(MIN_NOISY_SCORE_SAMPLES, per_seed)
    else:
        if not isinstance(n_per_seed, int) or isinstance(n_per_seed, bool) or n_per_seed < 1:
            raise ValueError(f"n_per_seed must be an int >= 1, got {n_per_seed!r}")
        per_seed = n_per_seed

    if per_seed * len(seed_list) < MIN_NOISY_SCORE_SAMPLES:
        raise ValueError(
            f"총 표본 수({per_seed * len(seed_list)})가 {MIN_NOISY_SCORE_SAMPLES} 미만이다 (V1: 1회 미리보기 실행은 점수 근거가 아니다)"
        )

    verdicts: list[Verdict] = []
    if run_sample is not None:
        body = load_body(canon.world.planet, directory=bodies_directory)
        table = verdict_assumption_table(canon.assumptions, body, canon.design)
        applied_keys = ENGINE_APPLIED if applied is None else applied
        for s in sorted(seed_list):
            verdicts.append(
                monte_carlo(
                    table,
                    goal,
                    n=per_seed,
                    seed=s,
                    duration_s=duration_s,
                    applied=applied_keys,
                    run_sample=run_sample,
                )
            )
    else:
        for s in sorted(seed_list):
            verdicts.append(
                run_verdict(
                    canon,
                    goal,
                    n=per_seed,
                    seed=s,
                    duration_s=duration_s,
                    project_id=project_id,
                    revision=revision,
                    cache=cache,
                )
            )

    # Confirm definition hash stability on canonical project
    expected_def = project_hash(canon)
    expected_goal = goal_hash(goal)
    for v in verdicts:
        if v.definition_hash != expected_def or v.goal_hash != expected_goal:
            raise ValueError("verdict stream did not match canonical project definition_hash or goal_hash")

    return aggregate_seed_verdicts(
        rule,
        verdicts,
        budget_utilization=budget_utilization,
        constraints_passed=constraints_passed,
        budget_passed=budget_passed,
    )


_SCORE_COMPARE_REQUEST_FIELDS = (
    "rule_hash",
    "planet",
    "definition_hash",
    "goal_hash",
    "assumptions_hash",
    "duration_s",
    "timestep_s",
)


def compare_score_evaluations(
    a: MissionScoreEvaluation | MultiSeedScoreEvaluation,
    b: MissionScoreEvaluation | MultiSeedScoreEvaluation,
) -> ScoreComparisonResult:
    """Compare two score evaluations under H1/H2/H5 rules (same request + same `PlatformTag` only).

    Prepares the N-01 asynchronous leaderboard contract: cross-platform or different-request scores are
    always `not_comparable`, never silently treated as a reproduction.
    """
    if type(a) is not type(b):
        return ScoreComparisonResult(
            status=ScoreComparisonStatus.NOT_COMPARABLE,
            differs=("evaluation_type",),
            reason_ko="단일 시드 점수 평가와 다중 시드 점수 평가는 직접 동일 비교할 수 없다",
        )

    differs: list[str] = [f for f in _SCORE_COMPARE_REQUEST_FIELDS if getattr(a, f) != getattr(b, f)]
    if isinstance(a, MissionScoreEvaluation) and isinstance(b, MissionScoreEvaluation):
        if a.seed != b.seed:
            differs.append("seed")
        if a.n_samples != b.n_samples:
            differs.append("n_samples")
    elif isinstance(a, MultiSeedScoreEvaluation) and isinstance(b, MultiSeedScoreEvaluation):
        if a.seeds != b.seeds:
            differs.append("seeds")
        if a.total_samples != b.total_samples:
            differs.append("total_samples")
    if a.platform != b.platform:
        differs.append("platform")

    if differs:
        return ScoreComparisonResult(
            status=ScoreComparisonStatus.NOT_COMPARABLE,
            differs=tuple(differs),
            reason_ko=f"요청 조건 또는 플랫폼 태그가 달라 동일 재현 비교 대상이 아니다: {', '.join(differs)}",
        )

    recorded_differs = tuple(
        f for f in type(a).model_fields if getattr(a, f) != getattr(b, f)
    )
    if recorded_differs:
        return ScoreComparisonResult(
            status=ScoreComparisonStatus.MISMATCH,
            differs=recorded_differs,
            reason_ko=f"같은 요청과 플랫폼 태그에서 점수 결과가 일치하지 않았다: {', '.join(recorded_differs)}",
        )
    return ScoreComparisonResult(
        status=ScoreComparisonStatus.MATCH,
        differs=(),
        reason_ko="같은 요청과 플랫폼 태그에서 점수·신뢰도·표본 결과가 완전히 일치했다",
    )


# --- M-03 Knowledge-Gate Review Decision & Optional Prediction-Bet Mechanism -------------------------------


class KnowledgeGateDisposition(StrEnum):
    """Formal M-03 product/architecture disposition on prediction-bet knowledge gates."""

    MANDATORY_BLOCKING_REJECTED = "mandatory_blocking_rejected"
    OPTIONAL_BET_SEARCH_BUDGET_ONLY = "optional_bet_search_budget_only"


class KnowledgeGateDecisionRecord(_Strict):
    """Machine-readable record of the M-03 knowledge-gate re-evaluation decision (`docs/decisions/score-and-knowledge-gate.md`)."""

    issue_id: Literal["M-03"] = "M-03"
    github_issue: Literal[241] = 241
    disposition: KnowledgeGateDisposition = KnowledgeGateDisposition.OPTIONAL_BET_SEARCH_BUDGET_ONLY
    mandatory_gate_enabled: Literal[False] = False
    optional_prediction_bet_supported: Literal[True] = True
    alters_physical_verdict: Literal[False] = False
    bypasses_monte_carlo: Literal[False] = False
    summary_ko: str
    rationale_ko: tuple[str, ...]
    revisit_triggers_ko: tuple[str, ...]
    decision_doc_path: str = "docs/decisions/score-and-knowledge-gate.md"


def knowledge_gate_decision() -> KnowledgeGateDecisionRecord:
    """Return the canonical M-03 decision record on prediction-bet knowledge gates."""
    return KnowledgeGateDecisionRecord(
        summary_ko=(
            "필수 진행 차단형 지식 게이트는 S2 미션에 넣지 않는다. "
            "대신 사용자가 원할 때만 참여하는 '예측 내기(Prediction Bet)'를 탐색 예산 배율 규칙으로만 허용하며, "
            "물리 판정(p_success·95% CI)이나 공식 점수의 진실성(V1)은 건드리지 않는다."
        ),
        rationale_ko=(
            "G1/G2 정합성: 필수 지식 게이트와 진행 잠금은 studio-plan.md 2절·9절 및 KSP 벤치마크 D4~D6 결정에서 "
            "'누구나 어디서든 상상한 물건을 만든다'는 북극성을 막는 요소로 이미 폐기·회피됐다.",
            "V1 정직한 판정: 지식 게이트 결과가 물리 판정(p_success)을 대체하거나 몬테카를로 표본 수를 줄이면 "
            "판정 정직성이 깨진다. 따라서 예측 내기는 탐색 예산(후보 평가 횟수)에만 연결하고 판정 모델에는 연결하지 않는다.",
            "재미·학습 절충: 예측 구간을 좁고 정확하게 맞힐수록 탐색 예산 효율 보너스를 얻는 선택형 규칙으로 두면 "
            "숙제 느낌 없이 물리 직관을 게임 자원으로 시험할 수 있으며, 교육 트랙이나 대회 모드에서 opt-in으로 켤 수 있다.",
        ),
        revisit_triggers_ko=(
            "교육·수업 전용 트랙 또는 학교 대회(S4 N-01/N-03 이후)에서 교사·학생 플레이테스트로 선택형 예측 내기 참여율과 학습 효과가 실측될 때 재검토한다.",
            "비동기 리더보드(N-01)에서 별도 '예측 챌린지' 분과를 열 필요가 생길 때 점수 보너스가 아니라 별도 뱃지/탐색 예산 제약으로 재검토한다.",
        ),
    )


class PredictionBetOutcome(StrEnum):
    """Outcome of checking a user's prediction-bet interval against a real Monte Carlo `Verdict`."""

    HIT = "hit"
    MISS = "miss"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _BET_OUTCOME_KO[self]


_BET_OUTCOME_KO = {
    PredictionBetOutcome.HIT: "예측 적중",
    PredictionBetOutcome.MISS: "예측 빗나감",
    PredictionBetOutcome.UNDETERMINED: "예측 판정 불가",
}


class PredictionBetSpec(_Strict):
    """Opt-in prediction-bet rule attached to a mission's search budget (never alters physical verdicts).

    - `base_search_budget`: baseline optimizer evaluation budget when no prediction bet is placed.
    - `min_interval_width`: minimum allowed width of the predicted `p_success` interval `[low, high]`.
    - `max_interval_width`: maximum width eligible for a sharpness reward; wider intervals earn `1.0x`.
    - `max_hit_budget_multiplier`: cap on search-budget multiplier when a narrow bet hits (`>= 1.0`).
    - `miss_budget_multiplier`: search-budget multiplier when a bet misses (`(0, 1.0]`, never `0` so the
      user is never hard-locked out of iterating).
    - `min_samples`: V1 floor for validating a prediction bet (`>= 2`, default `DEFAULT_NOISY_SCORE_SAMPLES`).
    """

    base_search_budget: int = Field(default=60, strict=True, ge=1)
    min_interval_width: float = Field(default=0.05, allow_inf_nan=False, gt=0.0, le=1.0)
    max_interval_width: float = Field(default=0.50, allow_inf_nan=False, gt=0.0, le=1.0)
    max_hit_budget_multiplier: float = Field(default=1.5, allow_inf_nan=False, ge=1.0, le=3.0)
    miss_budget_multiplier: float = Field(default=0.75, allow_inf_nan=False, gt=0.0, le=1.0)
    min_samples: int = Field(default=DEFAULT_NOISY_SCORE_SAMPLES, strict=True, ge=MIN_NOISY_SCORE_SAMPLES)
    require_applied_noise: bool = True

    @model_validator(mode="after")
    def _consistent(self) -> "PredictionBetSpec":
        if self.min_interval_width > self.max_interval_width:
            raise ValueError("min_interval_width must be <= max_interval_width")
        return self


class PredictionBet(_Strict):
    """A player's optional prior prediction on `p_success` before running a noisy Monte Carlo verdict."""

    predicted_p_low: float = Field(allow_inf_nan=False, ge=0.0, le=1.0)
    predicted_p_high: float = Field(allow_inf_nan=False, ge=0.0, le=1.0)
    rationale_ko: str = Field(default="", max_length=400)

    @model_validator(mode="after")
    def _ordered(self) -> "PredictionBet":
        if self.predicted_p_low > self.predicted_p_high:
            raise ValueError(
                f"predicted_p_low({self.predicted_p_low:g}) must be <= predicted_p_high({self.predicted_p_high:g})"
            )
        return self

    @property
    def width(self) -> float:
        return self.predicted_p_high - self.predicted_p_low


class PredictionBetEvaluation(_Strict):
    """Result of evaluating an opt-in `PredictionBet` against a real noisy Monte Carlo `Verdict`.

    Explicitly records `alters_physical_verdict=False` and `badge="sim"` (grounded in the `Verdict`).
    """

    badge: Literal["sim"] = "sim"
    alters_physical_verdict: Literal[False] = False
    outcome: PredictionBetOutcome
    predicted_p_low: float
    predicted_p_high: float
    interval_width: float
    sharpness_score: float
    observed_p_success: float | None
    observed_ci_low: float | None
    observed_ci_high: float | None
    budget_multiplier: float
    granted_search_budget: int
    platform: PlatformTag
    reason_ko: str
    labels: tuple[str, ...]


def evaluate_prediction_bet(
    spec: PredictionBetSpec,
    bet: PredictionBet,
    verdict: Verdict,
) -> PredictionBetEvaluation:
    """Evaluate an opt-in `PredictionBet` against a noisy Monte Carlo `Verdict`.

    Rules:
    - Requires a V1-valid verdict (`n_samples >= spec.min_samples`, `p_success is not None`, and at least
      one applied random assumption when `spec.require_applied_noise=True`). Otherwise returns
      `UNDETERMINED` with neutral multiplier `1.0` (never rewards or penalizes on invalid/preview runs).
    - Sharpness in `[0, 1]`:
      - width <= `min_interval_width` -> sharpness `1.0` (clamped so degenerate width 0 doesn't explode)
      - width >= `max_interval_width` -> sharpness `0.0` (too wide to demonstrate physical intuition)
      - linear interpolation in between.
    - Hit (`predicted_p_low <= verdict.p_success <= predicted_p_high`):
      `budget_multiplier = 1.0 + sharpness * (max_hit_budget_multiplier - 1.0)`.
    - Miss:
      `budget_multiplier = miss_budget_multiplier` (strictly > 0 so exploration is never hard-blocked).
    - Never alters `verdict.p_success`, `verdict.ci_low`, or mission pass/fail status.
    """
    width = bet.width
    if width <= spec.min_interval_width:
        sharpness = 1.0
    elif width >= spec.max_interval_width:
        sharpness = 0.0
    else:
        span = spec.max_interval_width - spec.min_interval_width
        sharpness = (spec.max_interval_width - width) / span

    labels = (
        KNOWLEDGE_GATE_NON_VERDICT_LABEL,
        SCORE_V1_NOISY_LABEL,
        SCORE_PLATFORM_LABEL,
    )

    if (
        verdict.n_samples < spec.min_samples
        or verdict.p_success is None
        or (spec.require_applied_noise and not verdict.sampled)
    ):
        return PredictionBetEvaluation(
            outcome=PredictionBetOutcome.UNDETERMINED,
            predicted_p_low=bet.predicted_p_low,
            predicted_p_high=bet.predicted_p_high,
            interval_width=width,
            sharpness_score=sharpness,
            observed_p_success=verdict.p_success,
            observed_ci_low=verdict.ci_low,
            observed_ci_high=verdict.ci_high,
            budget_multiplier=1.0,
            granted_search_budget=spec.base_search_budget,
            platform=verdict.platform,
            reason_ko=(
                "예측 내기를 채점할 잡음 기반 몬테카를로 판정 요건이 충족되지 않아 "
                "탐색 예산을 기본 배율(1.0x)로 유지한다"
            ),
            labels=labels,
        )

    observed = verdict.p_success
    hit = (bet.predicted_p_low - 1e-12) <= observed <= (bet.predicted_p_high + 1e-12)
    if hit:
        multiplier = 1.0 + sharpness * (spec.max_hit_budget_multiplier - 1.0)
        granted = max(1, int(round(spec.base_search_budget * multiplier)))
        return PredictionBetEvaluation(
            outcome=PredictionBetOutcome.HIT,
            predicted_p_low=bet.predicted_p_low,
            predicted_p_high=bet.predicted_p_high,
            interval_width=width,
            sharpness_score=sharpness,
            observed_p_success=observed,
            observed_ci_low=verdict.ci_low,
            observed_ci_high=verdict.ci_high,
            budget_multiplier=multiplier,
            granted_search_budget=granted,
            platform=verdict.platform,
            reason_ko=(
                f"예측 구간 [{bet.predicted_p_low:.2f}, {bet.predicted_p_high:.2f}]에 "
                f"관측 p_success={observed:.4f}가 적중했다 "
                f"(정밀도 {sharpness:.2f}, 탐색 예산 {multiplier:.2f}x → {granted}회; 물리 판정은 불변)"
            ),
            labels=labels,
        )

    multiplier = spec.miss_budget_multiplier
    granted = max(1, int(round(spec.base_search_budget * multiplier)))
    return PredictionBetEvaluation(
        outcome=PredictionBetOutcome.MISS,
        predicted_p_low=bet.predicted_p_low,
        predicted_p_high=bet.predicted_p_high,
        interval_width=width,
        sharpness_score=sharpness,
        observed_p_success=observed,
        observed_ci_low=verdict.ci_low,
        observed_ci_high=verdict.ci_high,
        budget_multiplier=multiplier,
        granted_search_budget=granted,
        platform=verdict.platform,
        reason_ko=(
            f"예측 구간 [{bet.predicted_p_low:.2f}, {bet.predicted_p_high:.2f}]에서 "
            f"관측 p_success={observed:.4f}가 벗어났다 "
            f"(탐색 예산 {multiplier:.2f}x → {granted}회; 물리 판정은 불변이며 차단하지 않는다)"
        ),
        labels=labels,
    )


__all__ = [
    "AuditSeverity",
    "DEFAULT_MULTI_SEED_COUNT",
    "DEFAULT_NOISY_SCORE_SAMPLES",
    "KNOWLEDGE_GATE_NON_VERDICT_LABEL",
    "KnowledgeGateDecisionRecord",
    "KnowledgeGateDisposition",
    "MIN_NOISY_SCORE_SAMPLES",
    "MissionScoreEvaluation",
    "MissionScoreRule",
    "MultiSeedScoreEvaluation",
    "PredictionBet",
    "PredictionBetEvaluation",
    "PredictionBetOutcome",
    "PredictionBetSpec",
    "SCORE_NO_FABRICATION_LABEL",
    "SCORE_PLATFORM_LABEL",
    "SCORE_RULES_SCHEMA_VERSION",
    "SCORE_V1_NOISY_LABEL",
    "ScoreAuditCode",
    "ScoreAuditFinding",
    "ScoreComparisonResult",
    "ScoreComparisonStatus",
    "ScoreReliabilityMetric",
    "ScoreRuleAuditReport",
    "ScoreStatus",
    "SeedScoreSummary",
    "aggregate_seed_verdicts",
    "audit_score_rule",
    "compare_score_evaluations",
    "evaluate_mission_score",
    "evaluate_prediction_bet",
    "knowledge_gate_decision",
    "score_mission_seeds",
    "score_rule_hash",
]
