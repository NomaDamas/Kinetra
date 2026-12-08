"""J-04e: Verdict time budget, sample-count rule, ETA estimation, and progress reporting.

`uv run pytest packages/judge -q -k budget`.

Every engine test here uses real MuJoCo 4.0.0 `PreviewRun` runs (`RunKind.VERDICT_SAMPLE`).
Clock injection (`clock=`) is used only to test time-budget math, ETA calculation, and early-stop boundaries
deterministically without depending on host CPU load; the engine simulations and verdicts themselves are always real.
"""

from __future__ import annotations

import math

import pytest
from kinetra_core import RunKind

from kinetra_judge import (
    DEFAULT_MAX_SAMPLES,
    DEFAULT_MIN_SAMPLES,
    DEFAULT_PROBE_SAMPLES,
    DEFAULT_TARGET_SAMPLES,
    DEFAULT_TARGET_TIME_S,
    BudgetPhase,
    BudgetedVerdict,
    SampleBudgetPlan,
    VerdictComparison,
    VerdictComparisonResult,
    VerdictProgress,
    VerdictTimeBudget,
    choose_sample_count,
    compare_verdicts,
    estimate_monte_carlo_budget,
    estimate_verdict_budget,
    monte_carlo,
    monte_carlo_with_budget,
    run_verdict,
    run_verdict_with_budget,
    wilson_ci,
    worst_case_wilson_half_width,
)
from kinetra_judge.budget import ESTIMATE_TIME_LABEL, MIN_SAMPLE_FLOOR_LABEL

from test_mc import DURATION_S, SEED, block_on_ramp, engine_sample, slid_goal, table_of


# --- sample-count rule and validation --------------------------------------------------------------------------------


def test_budget_defaults_and_bounds():
    b = VerdictTimeBudget()
    assert b.target_time_s == DEFAULT_TARGET_TIME_S == 15.0
    assert b.target_samples == DEFAULT_TARGET_SAMPLES == 30
    assert b.min_samples == DEFAULT_MIN_SAMPLES == 10
    assert b.max_samples == DEFAULT_MAX_SAMPLES == 100
    assert b.probe_samples == DEFAULT_PROBE_SAMPLES == 1
    assert b.stop_on_budget is False

    # V1: min_samples < 2 is rejected (a 1-sample preview is never a verdict)
    with pytest.raises(ValueError):
        VerdictTimeBudget(min_samples=1)
    with pytest.raises(ValueError):
        VerdictTimeBudget(min_samples=20, target_samples=10)
    with pytest.raises(ValueError):
        VerdictTimeBudget(target_samples=50, max_samples=40)
    with pytest.raises(ValueError):
        VerdictTimeBudget(min_samples=5, probe_samples=6)
    with pytest.raises(ValueError):
        VerdictTimeBudget(target_time_s=0.0)
    with pytest.raises(ValueError):
        VerdictTimeBudget(target_time_s=float("inf"))


def test_budget_choose_sample_count_rule_branches():
    b = VerdictTimeBudget(target_time_s=15.0, target_samples=30, min_samples=10, max_samples=100)

    # Fast simulation: 0.2 s/sample -> affordable=75 >= target=30 -> planned=30, fits budget
    fast = choose_sample_count(0.2, b)
    assert fast.time_badge == "estimate"
    assert fast.planned_samples == 30
    assert fast.estimated_total_s == pytest.approx(6.0)
    assert fast.reduced_from_target is False
    assert fast.exceeds_budget is False
    assert fast.worst_case_ci_half_width == pytest.approx(worst_case_wilson_half_width(30))
    assert ESTIMATE_TIME_LABEL in fast.labels
    assert MIN_SAMPLE_FLOOR_LABEL in fast.labels

    # Medium simulation: 0.8 s/sample -> affordable=floor(15/0.8)=18 -> reduced from 30 to 18, fits budget
    medium = choose_sample_count(0.8, b)
    assert medium.planned_samples == 18
    assert medium.estimated_total_s == pytest.approx(14.4)
    assert medium.reduced_from_target is True
    assert medium.exceeds_budget is False
    assert any("목표 30개에서 18개로 줄였다" in label for label in medium.labels)

    # Slow simulation: 2.5 s/sample -> affordable=6 < min_samples=10 -> clamped to 10, exceeds_budget=True
    slow = choose_sample_count(2.5, b)
    assert slow.planned_samples == 10
    assert slow.estimated_total_s == pytest.approx(25.0)
    assert slow.reduced_from_target is True
    assert slow.exceeds_budget is True
    assert any("시간 예산(15 s)을 넘는다" in label for label in slow.labels)

    # Invalid inputs are refused
    for bad in (0.0, -0.5, float("nan"), float("inf"), True):
        with pytest.raises(ValueError):
            choose_sample_count(bad, b)


def test_budget_worst_case_wilson_half_width_matches_closed_form():
    # Closed form at p=0.5: z * sqrt(1/(4n) + z^2/(4n^2)) / (1 + z^2/n)
    # Must match (hi - lo) / 2 of wilson_ci(n // 2, n) for even n
    for n, expected in ((10, 0.263407), (20, 0.200702), (30, 0.168459), (50, 0.133555), (100, 0.096168)):
        lo, hi = wilson_ci(n // 2, n)
        hw = worst_case_wilson_half_width(n)
        assert hw == pytest.approx((hi - lo) / 2.0, abs=1e-12)
        assert hw == pytest.approx(expected, abs=1e-5)
    assert worst_case_wilson_half_width(10) > worst_case_wilson_half_width(30) > worst_case_wilson_half_width(100)


# --- real engine budgeted verdicts & progress ------------------------------------------------------------------------


def test_budget_run_verdict_matches_plain_run_verdict_bit_for_bit():
    """Probe samples are reused as samples 0..probe-1, so BudgetedVerdict.verdict is bit-identical to run_verdict."""
    project = block_on_ramp()
    goal = slid_goal(project)
    budget = VerdictTimeBudget(target_time_s=60.0, target_samples=6, min_samples=4, max_samples=10, probe_samples=2)

    streamed: list[VerdictProgress] = []
    budgeted = run_verdict_with_budget(
        project,
        goal,
        seed=SEED,
        duration_s=DURATION_S,
        project_id="ramp",
        revision=0,
        budget=budget,
        on_progress=streamed.append,
    )
    plain = run_verdict(project, goal, n=budgeted.completed_samples, seed=SEED, duration_s=DURATION_S, project_id="ramp", revision=0)

    assert budgeted.completed_samples == budgeted.planned_samples == 6
    assert budgeted.stopped_early is False
    assert budgeted.verdict.badge == "sim"
    assert budgeted.plan.time_badge == "estimate"
    assert budgeted.verdict == plain
    assert compare_verdicts(budgeted.verdict, plain) == VerdictComparisonResult(status=VerdictComparison.MATCH, differs=())

    # Progress events: 1 PLANNED (at probe=2), 3 RUNNING (3, 4, 5), 1 COMPLETED (6)
    assert tuple(streamed) == budgeted.progress_events
    assert [e.phase for e in streamed] == [
        BudgetPhase.PLANNED,
        BudgetPhase.RUNNING,
        BudgetPhase.RUNNING,
        BudgetPhase.RUNNING,
        BudgetPhase.COMPLETED,
    ]
    assert [e.completed_samples for e in streamed] == [2, 3, 4, 5, 6]
    assert all(e.total_samples == 6 for e in streamed)
    assert all(e.time_badge == "estimate" for e in streamed)
    assert streamed[0].progress == pytest.approx(2 / 6)
    assert streamed[-1].progress == 1.0
    assert streamed[-1].estimated_remaining_s == 0.0
    assert all(streamed[i].progress < streamed[i + 1].progress for i in range(len(streamed) - 1))

    # JSON round-trip preserves exact record
    record = budgeted.model_dump(mode="json")
    assert BudgetedVerdict.model_validate(record) == budgeted


def test_budget_reduces_samples_and_reports_eta_under_tight_budget():
    """With a synthetic clock giving 0.5 s/sample and a 2.6 s budget (target 8, min 3), planned_samples = floor(2.6/0.5) = 5."""
    project = block_on_ramp()
    goal = slid_goal(project)
    table = table_of(project)
    budget = VerdictTimeBudget(target_time_s=2.6, target_samples=8, min_samples=3, max_samples=10, probe_samples=1)

    now = {"t": 0.0}
    real_sample = engine_sample(project, duration_s=0.1)

    def timed_sample(i, values):
        res = real_sample(i, values)
        now["t"] += 0.5
        return res

    events: list[VerdictProgress] = []
    result = monte_carlo_with_budget(
        table,
        goal,
        seed=SEED,
        duration_s=0.1,
        applied=frozenset({"ground_friction"}),
        run_sample=timed_sample,
        budget=budget,
        on_progress=events.append,
        clock=lambda: now["t"],
    )
    assert result.plan.measured_per_sample_s == pytest.approx(0.5)
    assert result.plan.planned_samples == 5
    assert result.plan.estimated_total_s == pytest.approx(2.5)
    assert result.plan.reduced_from_target is True
    assert result.plan.exceeds_budget is False
    assert result.completed_samples == 5
    assert result.stopped_early is False
    assert result.elapsed_s == pytest.approx(2.5)
    assert result.sample_durations_s == (0.5, 0.5, 0.5, 0.5, 0.5)

    # Check ETA progression: after 1/5 -> remaining 2.0s; after 2/5 -> 1.5s; ... after 5/5 -> 0.0s
    assert [(e.completed_samples, e.estimated_remaining_s) for e in events] == [
        (1, pytest.approx(2.0)),
        (2, pytest.approx(1.5)),
        (3, pytest.approx(1.0)),
        (4, pytest.approx(0.5)),
        (5, pytest.approx(0.0)),
    ]

    # Exact verdict equivalence with plain monte_carlo(n=5)
    plain = monte_carlo(
        table, goal, n=5, seed=SEED, duration_s=0.1, applied=frozenset({"ground_friction"}), run_sample=real_sample
    )
    assert result.verdict == plain


def test_budget_enforces_min_samples_floor_and_marks_exceeds_budget():
    """Even when 1 sample already costs more than target_time_s, min_samples is respected and exceeds_budget is True."""
    project = block_on_ramp()
    goal = slid_goal(project)
    table = table_of(project)
    budget = VerdictTimeBudget(target_time_s=1.0, target_samples=6, min_samples=3, max_samples=10, probe_samples=1)

    now = {"t": 0.0}
    real_sample = engine_sample(project, duration_s=0.1)

    def slow_sample(i, values):
        res = real_sample(i, values)
        now["t"] += 1.2
        return res

    result = monte_carlo_with_budget(
        table,
        goal,
        seed=SEED,
        duration_s=0.1,
        applied=frozenset({"ground_friction"}),
        run_sample=slow_sample,
        budget=budget,
        clock=lambda: now["t"],
    )
    assert result.plan.planned_samples == 3
    assert result.plan.estimated_total_s == pytest.approx(3.6)
    assert result.plan.exceeds_budget is True
    assert result.completed_samples == 3
    assert result.stopped_early is False
    assert any("시간 예산(1 s)을 넘는다" in label for label in result.labels)


def test_budget_stop_on_budget_stops_after_min_samples_when_samples_slow_down():
    """If probe was fast (planning 6 samples) but later samples slow down, stop_on_budget halts once >= min_samples and >= budget."""
    project = block_on_ramp()
    goal = slid_goal(project)
    table = table_of(project)
    budget = VerdictTimeBudget(
        target_time_s=2.0,
        target_samples=6,
        min_samples=3,
        max_samples=10,
        probe_samples=1,
        stop_on_budget=True,
    )

    now = {"t": 0.0}
    # Sample 0 (probe) is fast (0.2s -> affordable=10 -> planned=6),
    # samples 1..2 take 1.0s each so elapsed after sample 2 (completed=3 == min_samples) is 2.2s >= 2.0s.
    durations = [0.2, 1.0, 1.0, 1.0, 1.0, 1.0]
    real_sample = engine_sample(project, duration_s=0.1)

    def drifting_sample(i, values):
        res = real_sample(i, values)
        now["t"] += durations[i]
        return res

    result = monte_carlo_with_budget(
        table,
        goal,
        seed=SEED,
        duration_s=0.1,
        applied=frozenset({"ground_friction"}),
        run_sample=drifting_sample,
        budget=budget,
        clock=lambda: now["t"],
    )
    assert result.plan.planned_samples == 6
    assert result.completed_samples == 3  # stopped right after reaching min_samples and budget
    assert result.stopped_early is True
    assert result.verdict.n_samples == 3
    assert result.progress_events[-1].phase == BudgetPhase.STOPPED_AT_BUDGET
    assert result.progress_events[-1].completed_samples == 3
    assert result.progress_events[-1].total_samples == 3
    assert result.progress_events[-1].progress == 1.0
    assert any("3/6개 표본으로 조기 종료했다" in label for label in result.labels)

    # Verdict still reproduces plain monte_carlo(n=3) identically
    plain = monte_carlo(
        table, goal, n=3, seed=SEED, duration_s=0.1, applied=frozenset({"ground_friction"}), run_sample=real_sample
    )
    assert result.verdict == plain


def test_budget_stop_on_budget_never_stops_below_min_samples():
    """Even with stop_on_budget=True, execution does not stop before min_samples completes."""
    project = block_on_ramp()
    goal = slid_goal(project)
    table = table_of(project)
    budget = VerdictTimeBudget(
        target_time_s=0.5,
        target_samples=6,
        min_samples=3,
        max_samples=10,
        probe_samples=1,
        stop_on_budget=True,
    )

    now = {"t": 0.0}
    real_sample = engine_sample(project, duration_s=0.1)

    def slow_sample(i, values):
        res = real_sample(i, values)
        now["t"] += 1.0
        return res

    result = monte_carlo_with_budget(
        table,
        goal,
        seed=SEED,
        duration_s=0.1,
        applied=frozenset({"ground_friction"}),
        run_sample=slow_sample,
        budget=budget,
        clock=lambda: now["t"],
    )
    assert result.plan.planned_samples == 3
    assert result.completed_samples == 3
    assert result.stopped_early is False
    assert result.plan.exceeds_budget is True


def test_budget_estimate_verdict_budget_uses_real_probe_and_refuses_preview():
    project = block_on_ramp()
    goal = slid_goal(project)
    budget = VerdictTimeBudget(target_time_s=15.0, target_samples=20, min_samples=10, max_samples=50, probe_samples=1)
    plan = estimate_verdict_budget(
        project,
        goal,
        seed=SEED,
        duration_s=0.1,
        project_id="ramp",
        revision=0,
        budget=budget,
    )
    assert isinstance(plan, SampleBudgetPlan)
    assert plan.time_badge == "estimate"
    assert plan.measured_per_sample_s > 0.0
    assert plan.probe_samples == 1
    assert budget.min_samples <= plan.planned_samples <= budget.target_samples
    assert math.isclose(plan.estimated_total_s, plan.planned_samples * plan.measured_per_sample_s, rel_tol=1e-9)

    # Refuses non-verdict_sample runs in estimate_monte_carlo_budget too (V1)
    with pytest.raises(ValueError, match="verdict_sample"):
        estimate_monte_carlo_budget(
            table_of(project),
            goal,
            seed=SEED,
            duration_s=0.1,
            run_sample=engine_sample(project, kind=RunKind.PREVIEW, duration_s=0.1),
            budget=budget,
        )


def test_budget_refuses_inconsistent_model_records():
    project = block_on_ramp()
    goal = slid_goal(project)
    budget = VerdictTimeBudget(target_time_s=60.0, target_samples=4, min_samples=2, max_samples=10, probe_samples=1)
    budgeted = run_verdict_with_budget(
        project, goal, seed=SEED, duration_s=0.1, project_id="ramp", revision=0, budget=budget
    )
    rec = budgeted.model_dump(mode="json")

    with pytest.raises(ValueError, match="completed_samples"):
        BudgetedVerdict.model_validate({**rec, "completed_samples": 3})
    with pytest.raises(ValueError, match="sample_durations_s"):
        BudgetedVerdict.model_validate({**rec, "sample_durations_s": [0.1]})
    with pytest.raises(ValueError, match="progress"):
        VerdictProgress.model_validate({**rec["progress_events"][0], "progress": 0.99})
