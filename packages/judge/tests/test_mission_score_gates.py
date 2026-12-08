"""M-03 (#241): Tests for noisy N-seed mission scoring rules, V1/V5 audit, and knowledge-gate review.

`uv run pytest packages/judge/tests/test_mission_score_gates.py -q`

Covers:
1. `MissionScoreRule` schema validation & conversion from M-02 `AuthoringScoringFormula`, enforcing
   `min_samples >= 2` (V1: 1-run preview is never a verdict or score).
2. `audit_score_rule`: flags preview runs (`n=1`), under-sampled verdicts, zero-noise runs, unapplied
   random assumptions, undetermined overruns, bonus dominance over reliability, unbacked bonus weights,
   high `fail_multiplier`, and low reliability threshold with Korean diagnostics (`is_verdict=False`).
3. `evaluate_mission_score`: deterministic scoring over `p_success` and `ci_low`, reliability-scaled
   bonuses strictly from verified budget utilization (V5: unmeasured/over-budget -> `0.0`), no fabricated
   scores when verdict is invalid/undetermined (`score_total is None`), fail multiplier handling.
4. `aggregate_seed_verdicts` & `score_mission_seeds`: pooled N-seed noisy `p_success` and 95% Wilson CI
   over distinct seeds, order independence, duplicate-seed & cross-platform/cross-request rejection, and
   real MuJoCo physics end-to-end test (`block_on_ramp` on Earth via `load_body`, zero hardcoded gravity
   or liquid density literals).
5. `compare_score_evaluations`: H1/H2/H5 `match`, `mismatch`, and `not_comparable` (cross-platform,
   different seeds, different rule hash).
6. Knowledge-gate review decision (`knowledge_gate_decision` + `docs/decisions/score-and-knowledge-gate.md`)
   and optional `PredictionBet` evaluation: hit sharpness scaling, non-blocking miss multiplier, V1 guard
   returning neutral `1.0x` on invalid/preview/zero-noise verdicts, and strict `alters_physical_verdict=False`.
"""

from __future__ import annotations

import math
from pathlib import Path

import numpy as np
import pytest
from kinetra_core import PlatformTag, Project, load_body, project_hash, verdict_assumption_table
from pydantic import ValidationError

from kinetra_judge.goal import Goal
from kinetra_judge.mc import Verdict, goal_hash, sample_assumptions, wilson_ci
from kinetra_judge.mission_authoring import AuthoringScoringFormula, AuthoringVerdictCriterion
from kinetra_judge.mission_score_gates import (
    KNOWLEDGE_GATE_NON_VERDICT_LABEL,
    SCORE_NO_FABRICATION_LABEL,
    SCORE_PLATFORM_LABEL,
    SCORE_V1_NOISY_LABEL,
    KnowledgeGateDisposition,
    MissionScoreRule,
    PredictionBet,
    PredictionBetOutcome,
    PredictionBetSpec,
    ScoreAuditCode,
    ScoreComparisonStatus,
    ScoreReliabilityMetric,
    ScoreStatus,
    aggregate_seed_verdicts,
    audit_score_rule,
    compare_score_evaluations,
    evaluate_mission_score,
    evaluate_prediction_bet,
    knowledge_gate_decision,
    score_mission_seeds,
    score_rule_hash,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
SRC = {"ref": "M-03 test fixture: value chosen by the test", "locator": "test_mission_score_gates.py"}


def _platform(arch: str = "x86_64", os_name: str = "linux") -> PlatformTag:
    return PlatformTag.model_validate(
        {
            "os": {"kind": os_name, "kernel_release": "6.8.0-test"},
            "cpu": {"architecture": arch, "model": "test-cpu"},
            "image_digest": None,
            "engine": {
                "name": "mujoco",
                "version": "4.0.0",
                "distribution": "wheel",
                "artifact_hash": "sha256:" + "a" * 64,
            },
            "runtime": {"python": "3.12.3", "numpy": "2.5.4"},
            "core_build": {"commit": "a" * 40},
            "compute": {
                "integrator": "Euler",
                "timestep_s": 0.002,
                "substeps_per_tick": 1,
                "solver": {"iterations": 100},
            },
            "threads": {"physics": 1, "solver": 1},
        }
    )


def _make_verdict(
    *,
    n_met: int = 8,
    n_failed: int = 2,
    n_undetermined: int = 0,
    seed: int = 0,
    planet: str = "earth",
    definition_hash: str = "sha256:" + "1" * 64,
    goal_hash_val: str = "sha256:" + "2" * 64,
    assumptions_hash_val: str = "sha256:" + "3" * 64,
    duration_s: float = 10.0,
    timestep_s: float = 0.002,
    sampled: tuple[str, ...] = ("ground_friction",),
    not_applied: tuple[str, ...] = (),
    platform: PlatformTag | None = None,
) -> Verdict:
    n_samples = n_met + n_failed + n_undetermined
    determined = n_met + n_failed
    p, ci = (n_met / determined, wilson_ci(n_met, determined)) if determined else (None, (None, None))
    sampled_values = {k: tuple(0.4 + 0.01 * i for i in range(n_samples)) for k in sampled}
    return Verdict(
        badge="sim",
        planet=planet,
        definition_hash=definition_hash,
        goal_hash=goal_hash_val,
        assumptions_hash=assumptions_hash_val,
        duration_s=duration_s,
        timestep_s=timestep_s,
        seed=seed,
        n_samples=n_samples,
        n_met=n_met,
        n_failed=n_failed,
        n_undetermined=n_undetermined,
        p_success=p,
        ci_low=ci[0],
        ci_high=ci[1],
        ci_method="wilson_95",
        platform=platform or _platform(),
        sampled=sampled,
        sampled_values=sampled_values,
        not_applied=not_applied,
        model_labels=(),
        labels=("몬테카를로 판정",),
    )


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _block_on_ramp_project() -> Project:
    """Minimal Earth ramp scene (uses `data/bodies/earth.json` ground_friction U(0.3443, 0.7813); no hardcoded g)."""
    theta = math.radians(30.0)
    side, thick, length = 0.1, 0.02, 3.0
    material = {
        "id": "grip",
        "name": "Test grip material",
        "density": _q(1200.0, "kg/m^3"),
        "yield_strength": _q(1.0e8, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(1.0, "1"),
    }
    part = {
        "id": "plate",
        "name": "plate",
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "c",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _ax(side),
                        "size_y": _ax(side),
                        "size_z": _ax(thick),
                    },
                    "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
                }
            ],
        },
    }
    centre = np.array([0.0, 0.0, length / 2 * math.tan(theta)]) + np.array(
        [-math.sin(theta), 0.0, math.cos(theta)]
    ) * (thick / 2)
    tilt = {"x": 0.0, "y": math.sin(-theta / 2), "z": 0.0, "w": math.cos(-theta / 2)}
    inst = {
        "id": "block1",
        "part": "plate",
        "material": "grip",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": dict(zip("xyz", map(float, centre), strict=True)),
            "orientation": tilt,
        },
    }
    ramp = {
        "id": "ramp1",
        "kind": "ramp",
        "material": None,
        "placement": {"badge": "declared", "source": SRC, "x": 0.0, "y": 0.0, "yaw": 0.0},
        "length": _q(length, "m"),
        "width": _q(1.0, "m"),
        "incline": _q(theta, "rad"),
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": "earth", "terrain_props": [ramp]},
            "assumptions": {"assumptions": []},
        }
    )


def _slide_goal(project: Project) -> Goal:
    x0 = project.design.instances[0].pose.position.x
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "slid",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": x0 - 0.02, "y": 10.0, "z": 10.0},
                    },
                }
            ]
        }
    )


# --- 1. MissionScoreRule validation & authoring bridge -----------------------------------------------------


def test_score_rule_enforces_v1_sample_floor_and_authoring_conversion() -> None:
    with pytest.raises(ValidationError):
        MissionScoreRule(min_samples=1)

    with pytest.raises(ValidationError):
        MissionScoreRule(base_points=0.0)

    with pytest.raises(ValidationError):
        MissionScoreRule(min_reliability_for_clear=0.0)

    formula = AuthoringScoringFormula(
        base_points=100.0,
        reliability_metric=AuthoringVerdictCriterion.CI_LOW,
        mass_bonus_weight=25.0,
        energy_bonus_weight=15.0,
        part_count_bonus_weight=10.0,
        fail_multiplier=0.1,
    )
    rule = MissionScoreRule.from_authoring_formula(formula, min_samples=12, min_seeds=3)
    assert rule.reliability_metric is ScoreReliabilityMetric.CI_LOW
    assert rule.min_samples == 12
    assert rule.min_seeds == 3
    assert rule.total_bonus_weight == pytest.approx(50.0)
    assert rule.max_possible_score == pytest.approx(150.0)
    assert score_rule_hash(rule) == score_rule_hash(rule)
    assert score_rule_hash(rule).startswith("sha256:")


# --- 2. Score-rule audit -----------------------------------------------------------------------------------


def test_audit_score_rule_catches_v1_violations_and_anti_gaming_risks() -> None:
    # Preview run (n=1) + zero noise rejected as ERROR
    strict_rule = MissionScoreRule(min_samples=10, require_applied_noise=True, require_all_random_applied=True)
    preview_verdict = _make_verdict(n_met=1, n_failed=0, sampled=(), not_applied=("motor_torque",))
    report = audit_score_rule(strict_rule, verdict=preview_verdict)
    assert report.compliant is False
    assert report.is_verdict is False
    error_codes = {f.code for f in report.errors}
    assert ScoreAuditCode.PREVIEW_RUN_REJECTED in error_codes
    assert ScoreAuditCode.ZERO_NOISE_NOT_OFFICIAL in error_codes
    assert ScoreAuditCode.UNAPPLIED_RANDOM_ASSUMPTIONS in error_codes
    assert all(f.reason_ko for f in report.findings)
    assert SCORE_V1_NOISY_LABEL in report.labels
    assert KNOWLEDGE_GATE_NON_VERDICT_LABEL in report.labels

    # Anti-gaming warnings: bonus > base_points, high fail_multiplier, low threshold, unbacked bonus, zero-noise mode
    risky_rule = MissionScoreRule(
        base_points=50.0,
        mass_bonus_weight=40.0,
        energy_bonus_weight=30.0,
        fail_multiplier=0.6,
        min_reliability_for_clear=0.3,
        require_applied_noise=False,
    )
    risky_report = audit_score_rule(
        risky_rule,
        budget_limits={"max_mass_kg": 100.0, "max_energy_j": None},
    )
    assert risky_report.compliant is True  # rule warnings without broken verdict
    warn_codes = {f.code for f in risky_report.warnings}
    assert ScoreAuditCode.ZERO_NOISE_NOT_OFFICIAL in warn_codes
    assert ScoreAuditCode.BONUS_DOMINATES_RELIABILITY in warn_codes
    assert ScoreAuditCode.FAIL_MULTIPLIER_HIGH in warn_codes
    assert ScoreAuditCode.RELIABILITY_THRESHOLD_LOW in warn_codes
    assert ScoreAuditCode.BONUS_WITHOUT_BUDGET_LIMIT in warn_codes
    assert any(f.code is ScoreAuditCode.KNOWLEDGE_GATE_IS_OPT_IN for f in risky_report.findings)


def test_audit_score_rule_flags_undetermined_overrun_and_no_determined_samples() -> None:
    rule = MissionScoreRule(min_samples=5, max_undetermined_fraction=0.1)
    verdict = _make_verdict(n_met=0, n_failed=0, n_undetermined=5, sampled=("ground_friction",))
    report = audit_score_rule(rule, verdict=verdict)
    assert report.compliant is False
    codes = {f.code for f in report.errors}
    assert ScoreAuditCode.UNDETERMINED_FRACTION_EXCEEDED in codes
    assert ScoreAuditCode.NO_DETERMINED_SAMPLES in codes


# --- 3. Single-verdict deterministic scoring ---------------------------------------------------------------


def test_evaluate_mission_score_p_success_and_verified_bonuses() -> None:
    rule = MissionScoreRule(
        base_points=100.0,
        reliability_metric=ScoreReliabilityMetric.P_SUCCESS,
        min_samples=10,
        min_reliability_for_clear=0.8,
        mass_bonus_weight=20.0,
        energy_bonus_weight=10.0,
        cost_bonus_weight=15.0,
        scale_bonuses_by_reliability=True,
    )
    verdict = _make_verdict(n_met=9, n_failed=1, sampled=("ground_friction",))
    # mass at 60% of budget (40% savings), energy unmeasured (None -> 0.0, V5!), cost over budget (1.2 -> 0.0)
    ev = evaluate_mission_score(
        rule,
        verdict,
        budget_utilization={"mass_kg": 0.6, "energy_j": None, "cost_usd": 1.2},
    )
    assert ev.status is ScoreStatus.SCORED
    assert ev.cleared is True
    assert ev.badge == "sim"
    assert ev.p_success == pytest.approx(0.9)
    assert ev.reliability_value == pytest.approx(0.9)
    assert ev.base_points == pytest.approx(90.0)
    # mass bonus: 20 * (1 - 0.6) * 0.9 = 7.2; energy & cost strictly 0.0 (no fabrication!)
    assert ev.bonuses["mass_kg"] == pytest.approx(7.2)
    assert ev.bonuses["energy_j"] == 0.0
    assert ev.bonuses["cost_usd"] == 0.0
    assert ev.score_total == pytest.approx(97.2)
    assert ev.applied_multiplier == 1.0
    assert ev.max_possible_score == pytest.approx(145.0)
    assert SCORE_V1_NOISY_LABEL in ev.labels
    assert SCORE_PLATFORM_LABEL in ev.labels
    assert SCORE_NO_FABRICATION_LABEL in ev.labels


def test_evaluate_mission_score_rejects_preview_and_zero_noise_without_fabricating_score() -> None:
    rule = MissionScoreRule(min_samples=10, require_applied_noise=True)

    # 1-run preview
    ev_preview = evaluate_mission_score(rule, _make_verdict(n_met=1, n_failed=0))
    assert ev_preview.status is ScoreStatus.INVALID_VERDICT
    assert ev_preview.cleared is False
    assert ev_preview.score_total is None
    assert ev_preview.base_points is None
    assert any("1회 미리보기" in r for r in ev_preview.reasons_ko)

    # Zero applied noise even with n=10
    ev_zero_noise = evaluate_mission_score(rule, _make_verdict(n_met=10, n_failed=0, sampled=()))
    assert ev_zero_noise.status is ScoreStatus.INVALID_VERDICT
    assert ev_zero_noise.score_total is None
    assert any("잡음" in r for r in ev_zero_noise.reasons_ko)

    # Undetermined trials exceed limit -> UNDETERMINED, score_total is None
    ev_undet = evaluate_mission_score(rule, _make_verdict(n_met=8, n_failed=0, n_undetermined=2))
    assert ev_undet.status is ScoreStatus.UNDETERMINED
    assert ev_undet.score_total is None


def test_evaluate_mission_score_distinguishes_lucky_vs_reliable_under_ci_low_and_fail_multiplier() -> None:
    rule_ci = MissionScoreRule(
        base_points=100.0,
        reliability_metric=ScoreReliabilityMetric.CI_LOW,
        min_samples=4,
        min_reliability_for_clear=0.65,
        fail_multiplier=0.0,
    )
    # 4/4 -> p_success=1.0, but Wilson 95% ci_low = 4 / (4 + z^2) ≈ 0.510 < 0.65 -> fails conservative bar!
    small_lucky = _make_verdict(n_met=4, n_failed=0)
    ev_small = evaluate_mission_score(rule_ci, small_lucky)
    assert ev_small.status is ScoreStatus.FAILED_THRESHOLD
    assert ev_small.cleared is False
    assert ev_small.score_total == 0.0

    # 20/20 -> Wilson 95% ci_low ≈ 0.839 >= 0.65 -> clears with high score
    reliable = _make_verdict(n_met=20, n_failed=0)
    ev_reliable = evaluate_mission_score(rule_ci, reliable)
    assert ev_reliable.status is ScoreStatus.SCORED
    assert ev_reliable.cleared is True
    assert ev_reliable.score_total == pytest.approx(100.0 * reliable.ci_low)
    assert ev_reliable.score_total > ev_small.score_total


# --- 4. Multi-seed aggregation & real MuJoCo noisy simulation ----------------------------------------------


def test_aggregate_seed_verdicts_pools_exact_counts_order_independently_and_guards_homogeneity() -> None:
    rule = MissionScoreRule(min_samples=15, min_seeds=3, min_reliability_for_clear=0.7)
    # Deliberately unequal sample counts across seeds to verify pooling (NOT ratio averaging):
    # seed 1: 2/2 (1.0), seed 2: 5/10 (0.5), seed 3: 8/8 (1.0) -> pooled = 15/20 = 0.75 (avg of ratios would be 0.833!)
    v1 = _make_verdict(n_met=2, n_failed=0, seed=1)
    v2 = _make_verdict(n_met=5, n_failed=5, seed=2)
    v3 = _make_verdict(n_met=8, n_failed=0, seed=3)

    agg_a = aggregate_seed_verdicts(rule, [v3, v1, v2])
    agg_b = aggregate_seed_verdicts(rule, [v1, v2, v3])
    assert agg_a == agg_b
    assert agg_a.seeds == (1, 2, 3)
    assert agg_a.total_samples == 20
    assert agg_a.total_met == 15
    assert agg_a.total_failed == 5
    assert agg_a.pooled_p_success == pytest.approx(15 / 20)
    assert (agg_a.pooled_ci_low, agg_a.pooled_ci_high) == wilson_ci(15, 20)
    assert agg_a.min_seed_p_success == pytest.approx(0.5)
    assert agg_a.max_seed_p_success == pytest.approx(1.0)
    assert agg_a.status is ScoreStatus.SCORED
    assert agg_a.score_total == pytest.approx(75.0)

    # Duplicate seed rejected
    with pytest.raises(ValueError, match="distinct seeds"):
        aggregate_seed_verdicts(rule, [v1, v1])

    # Cross-platform aggregation rejected (H1/H5)
    v_arm = _make_verdict(n_met=5, n_failed=0, seed=9, platform=_platform(arch="arm64", os_name="darwin"))
    with pytest.raises(ValueError, match="PlatformTag"):
        aggregate_seed_verdicts(rule, [v1, v_arm])

    # Insufficient seed count fails cleanly without fabricating a score
    agg_too_few = aggregate_seed_verdicts(rule, [v2, v3])
    assert agg_too_few.status is ScoreStatus.INVALID_VERDICT
    assert agg_too_few.score_total is None


def test_score_mission_seeds_real_mujoco_noisy_physics_matches_hand_calculation() -> None:
    """End-to-end M-03 test with real MuJoCo `PreviewRun` noisy verdicts across 2 distinct seeds."""
    project = _block_on_ramp_project()
    goal = _slide_goal(project)
    theta = math.radians(30.0)
    seeds = (17, 29)
    n_per_seed = 4
    duration_s = 0.6

    # Hand-compute drawn ground_friction from data/bodies/earth.json (no hardcoded planet constants)
    rows = verdict_assumption_table(project.assumptions, load_body("earth"), project.design).rows
    expected_met = 0
    for s in seeds:
        mus = sample_assumptions(rows, n_per_seed, s)["ground_friction"]
        # Ensure every draw is cleanly away from tan(30 deg) so physics matches analytical slip condition
        assert min(abs(m - math.tan(theta)) for m in mus) >= 0.015
        expected_met += sum(m < math.tan(theta) for m in mus)

    rule = MissionScoreRule(
        base_points=100.0,
        reliability_metric=ScoreReliabilityMetric.P_SUCCESS,
        min_samples=len(seeds) * n_per_seed,
        min_seeds=len(seeds),
        min_reliability_for_clear=0.1,
        require_applied_noise=True,
    )
    res_a = score_mission_seeds(
        rule,
        project,
        goal,
        duration_s=duration_s,
        seeds=seeds,
        n_per_seed=n_per_seed,
        project_id="m03-ramp",
        revision=0,
    )
    res_b = score_mission_seeds(
        rule,
        project,
        goal,
        duration_s=duration_s,
        seeds=tuple(reversed(seeds)),
        n_per_seed=n_per_seed,
        project_id="m03-ramp",
        revision=0,
    )
    assert res_a == res_b
    assert res_a.badge == "sim"
    assert res_a.planet == "earth"
    assert res_a.definition_hash == project_hash(project)
    assert res_a.goal_hash == goal_hash(goal)
    assert res_a.sampled_noise_keys == ("ground_friction",)
    assert res_a.total_samples == len(seeds) * n_per_seed
    assert res_a.total_met == expected_met
    assert res_a.pooled_p_success == pytest.approx(expected_met / res_a.total_samples)
    assert (res_a.pooled_ci_low, res_a.pooled_ci_high) == wilson_ci(expected_met, res_a.total_samples)
    assert res_a.score_total == pytest.approx(100.0 * res_a.pooled_p_success)
    assert compare_score_evaluations(res_a, res_b).status is ScoreComparisonStatus.MATCH


# --- 5. Platform-tag comparison (H1/H2/H5, N-01 contract) --------------------------------------------------


def test_compare_score_evaluations_enforces_same_request_and_platform_tag() -> None:
    rule = MissionScoreRule(min_samples=10)
    v_linux = _make_verdict(n_met=9, n_failed=1, seed=7, platform=_platform("x86_64", "linux"))
    v_mac = _make_verdict(n_met=9, n_failed=1, seed=7, platform=_platform("arm64", "darwin"))
    v_other_seed = _make_verdict(n_met=9, n_failed=1, seed=8, platform=_platform("x86_64", "linux"))
    v_diff_result = _make_verdict(n_met=8, n_failed=2, seed=7, platform=_platform("x86_64", "linux"))

    ev_linux = evaluate_mission_score(rule, v_linux)
    ev_linux_copy = evaluate_mission_score(rule, v_linux)
    ev_mac = evaluate_mission_score(rule, v_mac)
    ev_other_seed = evaluate_mission_score(rule, v_other_seed)
    ev_diff_result = evaluate_mission_score(rule, v_diff_result)

    assert compare_score_evaluations(ev_linux, ev_linux_copy).status is ScoreComparisonStatus.MATCH

    cmp_platform = compare_score_evaluations(ev_linux, ev_mac)
    assert cmp_platform.status is ScoreComparisonStatus.NOT_COMPARABLE
    assert "platform" in cmp_platform.differs

    cmp_seed = compare_score_evaluations(ev_linux, ev_other_seed)
    assert cmp_seed.status is ScoreComparisonStatus.NOT_COMPARABLE
    assert "seed" in cmp_seed.differs

    cmp_mismatch = compare_score_evaluations(ev_linux, ev_diff_result)
    assert cmp_mismatch.status is ScoreComparisonStatus.MISMATCH
    assert "score_total" in cmp_mismatch.differs


# --- 6. Knowledge-gate decision record & optional prediction bet -------------------------------------------


def test_knowledge_gate_decision_is_recorded_and_backed_by_decision_doc() -> None:
    decision = knowledge_gate_decision()
    assert decision.issue_id == "M-03"
    assert decision.github_issue == 241
    assert decision.disposition is KnowledgeGateDisposition.OPTIONAL_BET_SEARCH_BUDGET_ONLY
    assert decision.mandatory_gate_enabled is False
    assert decision.optional_prediction_bet_supported is True
    assert decision.alters_physical_verdict is False
    assert decision.bypasses_monte_carlo is False
    assert len(decision.rationale_ko) >= 3
    assert len(decision.revisit_triggers_ko) >= 2

    doc_path = REPO_ROOT / decision.decision_doc_path
    assert doc_path.is_file()
    doc_text = doc_path.read_text(encoding="utf-8")
    assert "optional_bet_search_budget_only" in doc_text
    assert "p_success" in doc_text
    assert "지식 게이트" in doc_text


def test_prediction_bet_rewards_sharp_hits_without_blocking_misses_or_altering_verdicts() -> None:
    spec = PredictionBetSpec(
        base_search_budget=100,
        min_interval_width=0.10,
        max_interval_width=0.50,
        max_hit_budget_multiplier=1.5,
        miss_budget_multiplier=0.75,
        min_samples=10,
    )
    verdict = _make_verdict(n_met=8, n_failed=2, sampled=("ground_friction",))  # p_success = 0.80

    # Sharp hit (width = 0.10 -> sharpness = 1.0 -> 1.5x budget = 150)
    sharp_hit = evaluate_prediction_bet(
        spec,
        PredictionBet(predicted_p_low=0.75, predicted_p_high=0.85, rationale_ko="마찰 분포상 약 80% 예상"),
        verdict,
    )
    assert sharp_hit.outcome is PredictionBetOutcome.HIT
    assert sharp_hit.alters_physical_verdict is False
    assert sharp_hit.sharpness_score == pytest.approx(1.0)
    assert sharp_hit.budget_multiplier == pytest.approx(1.5)
    assert sharp_hit.granted_search_budget == 150
    assert sharp_hit.observed_p_success == pytest.approx(0.8)

    # Wide hit (width = 0.60 >= max 0.50 -> sharpness = 0.0 -> 1.0x neutral budget = 100)
    wide_hit = evaluate_prediction_bet(
        spec,
        PredictionBet(predicted_p_low=0.30, predicted_p_high=0.90),
        verdict,
    )
    assert wide_hit.outcome is PredictionBetOutcome.HIT
    assert wide_hit.sharpness_score == pytest.approx(0.0)
    assert wide_hit.budget_multiplier == pytest.approx(1.0)
    assert wide_hit.granted_search_budget == 100

    # Miss: reduced budget (0.75x = 75), never zero/blocking, physical verdict unchanged
    miss = evaluate_prediction_bet(
        spec,
        PredictionBet(predicted_p_low=0.20, predicted_p_high=0.40),
        verdict,
    )
    assert miss.outcome is PredictionBetOutcome.MISS
    assert miss.alters_physical_verdict is False
    assert miss.budget_multiplier == pytest.approx(0.75)
    assert miss.granted_search_budget == 75

    # Invalid / preview / zero-noise verdict -> UNDETERMINED with neutral 1.0x (never rewards on preview!)
    preview_bet = evaluate_prediction_bet(
        spec,
        PredictionBet(predicted_p_low=0.90, predicted_p_high=1.0),
        _make_verdict(n_met=1, n_failed=0, sampled=("ground_friction",)),
    )
    assert preview_bet.outcome is PredictionBetOutcome.UNDETERMINED
    assert preview_bet.budget_multiplier == pytest.approx(1.0)
    assert preview_bet.granted_search_budget == 100

    zero_noise_bet = evaluate_prediction_bet(
        spec,
        PredictionBet(predicted_p_low=0.75, predicted_p_high=0.85),
        _make_verdict(n_met=8, n_failed=2, sampled=()),
    )
    assert zero_noise_bet.outcome is PredictionBetOutcome.UNDETERMINED
    assert zero_noise_bet.budget_multiplier == pytest.approx(1.0)

    # Invalid bet bounds rejected
    with pytest.raises(ValidationError):
        PredictionBet(predicted_p_low=0.8, predicted_p_high=0.5)
