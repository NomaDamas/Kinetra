"""J-04e: Verdict time budget, sample-count rule, ETA estimation, and progress reporting (`docs/architecture/verdict-budget.md`).

    choose_sample_count(sample_time_s, budget) -> SampleBudgetPlan
    estimate_verdict_budget(project, goal, ..., budget=) -> VerdictBudgetEstimate
    run_verdict_with_budget(project, goal, ..., budget=, on_progress=) -> BudgetedVerdict

All time estimates are labeled `[추정]` (`badge="estimate"`) and derived from actual probe/completed simulation wall
times on the current machine — never fabricated from hardcoded speeds. Wall-clock timings depend on machine load and
CPU; they do not affect simulation determinism or the verdict's own `Verdict` record (`badge="sim"`).

When the budget fits fewer samples than `budget.min_samples` (default 10), `sample_count` is clamped up to
`min_samples` (never reduced to a 1-sample preview, V1) and `exceeds_budget=True` is reported honestly.
"""

from __future__ import annotations

import math
import time
from collections.abc import Callable, Mapping, Sequence, Set
from enum import StrEnum
from typing import Annotated, Literal

from kinetra_core import (
    Frame,
    PlatformTag,
    Project,
    RunEnded,
    RunKind,
    RunStarted,
    VerdictAssumptionTable,
    load_body,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from kinetra_engine.parts import PartCache
from kinetra_engine.run import PreviewRun, end_tick
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .goal import Goal, Status, evaluate_goal
from .mc import (
    CI_LABEL,
    ENGINE_APPLIED,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    RunSample,
    Verdict,
    Z_95,
    _consumed_bindings,
    _not_applied_label,
    _undetermined_label,
    assumptions_hash,
    goal_hash,
    is_random,
    sample_assumptions,
    wilson_ci,
)

DEFAULT_TARGET_TIME_S = 15.0
"""Default interactive verdict wall-time budget [s] (`default`, chosen for Studio iteration; see `verdict-budget.md`)."""

DEFAULT_TARGET_SAMPLES = 30
"""Default target sample count when time budget allows (worst-case 95% Wilson half-width ≈ ±16.8%p at p=0.5)."""

DEFAULT_MIN_SAMPLES = 10
"""Minimum Monte Carlo sample count (`default`, worst-case 95% Wilson half-width ≈ ±26.3%p). Never drops to 1 (V1)."""

DEFAULT_MAX_SAMPLES = 100
"""Upper cap on automatic sample count (`default`, worst-case 95% Wilson half-width ≈ ±9.6%p)."""

DEFAULT_PROBE_SAMPLES = 1
"""Number of real samples measured to estimate per-sample wall time before projecting total duration."""

ESTIMATE_TIME_LABEL = (
    "[추정] 예상 소요 시간은 현재 머신의 실측 표본 1회 이상 벽시계 시간에서 선형 외삽한 값이다. "
    "CPU 부하·배경 작업에 따라 실제 소요 시간과 달라질 수 있으며 물리 판정 결과에는 영향을 주지 않는다"
)
MIN_SAMPLE_FLOOR_LABEL = (
    "표본 수는 최소 표본 규칙(min_samples) 아래로 내리지 않는다. "
    "1회 미리보기 실행을 판정이라 부르지 않으며(V1), 시간 예산을 넘기는 경우에도 이를 숨기지 않고 표시한다"
)
REDUCED_SAMPLES_LABEL_TEMPLATE = (
    "시간 예산({budget_s:g} s)에 맞추기 위해 표본 수를 목표 {target_n}개에서 {planned_n}개로 줄였다 "
    "(최악 95% Wilson 반폭 ±{half_width_pct:.1f}%p, p=0.5 기준)"
)
EXCEEDS_BUDGET_LABEL_TEMPLATE = (
    "최소 표본 수({min_n}개)의 예상 소요 시간({estimated_s:.2f} s)이 시간 예산({budget_s:g} s)을 넘는다"
)
STOPPED_EARLY_LABEL_TEMPLATE = (
    "시간 예산({budget_s:g} s)에 도달해 {completed_n}/{planned_n}개 표본으로 조기 종료했다. "
    "남은 표본은 실행하지 않았으며 p_success와 95% 신뢰구간은 완료된 {completed_n}개 표본만 집계했다"
)

_FinitePositive = Annotated[float, Field(strict=True, gt=0, allow_inf_nan=False)]
_FiniteNonNeg = Annotated[float, Field(strict=True, ge=0, allow_inf_nan=False)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class BudgetPhase(StrEnum):
    """Lifecycle phase of a budgeted verdict progress event."""

    PLANNED = "planned"
    RUNNING = "running"
    COMPLETED = "completed"
    STOPPED_AT_BUDGET = "stopped_at_budget"


class VerdictTimeBudget(_Strict):
    """Rule configuration for selecting sample count and enforcing wall-time budget.

    - `target_time_s`: desired wall-time budget [s] (`default` 15.0 s).
    - `target_samples`: desired sample count when budget permits (`default` 30).
    - `min_samples`: hard lower bound for Monte Carlo verdicts (`default` 10, strictly >= 2 so 1-run preview is never a verdict).
    - `max_samples`: hard upper bound (`default` 100).
    - `probe_samples`: number of initial samples timed before finalizing the plan (`default` 1, <= `min_samples`).
    - `stop_on_budget`: if True, after completing at least `min_samples`, stop before starting the next sample once elapsed
      wall time has reached `target_time_s`; never stops mid-sample or below `min_samples`.
    """

    target_time_s: _FinitePositive = DEFAULT_TARGET_TIME_S
    target_samples: int = Field(default=DEFAULT_TARGET_SAMPLES, strict=True, ge=2)
    min_samples: int = Field(default=DEFAULT_MIN_SAMPLES, strict=True, ge=2)
    max_samples: int = Field(default=DEFAULT_MAX_SAMPLES, strict=True, ge=2)
    probe_samples: int = Field(default=DEFAULT_PROBE_SAMPLES, strict=True, ge=1)
    stop_on_budget: bool = False

    @model_validator(mode="after")
    def _bounds(self) -> "VerdictTimeBudget":
        if self.min_samples > self.target_samples:
            raise ValueError(f"min_samples ({self.min_samples}) must be <= target_samples ({self.target_samples})")
        if self.target_samples > self.max_samples:
            raise ValueError(f"target_samples ({self.target_samples}) must be <= max_samples ({self.max_samples})")
        if self.probe_samples > self.min_samples:
            raise ValueError(f"probe_samples ({self.probe_samples}) must be <= min_samples ({self.min_samples})")
        return self


def worst_case_wilson_half_width(n: int, z: float = Z_95) -> float:
    """Maximum 95% Wilson CI half-width over all k in 0..n (attained at p = 0.5)."""
    if n < 1:
        raise ValueError(f"n must be >= 1, got {n}")
    denom = 1.0 + z * z / n
    return z * math.sqrt(0.25 / n + z * z / (4.0 * n * n)) / denom


class SampleBudgetPlan(_Strict):
    """Deterministic sample-count plan derived from measured per-sample wall time and `VerdictTimeBudget`.

    All projected durations carry `time_badge="estimate"` (`[추정]`).
    """

    time_badge: Literal["estimate"] = "estimate"
    budget: VerdictTimeBudget
    measured_per_sample_s: _FinitePositive
    probe_samples: int = Field(strict=True, ge=1)
    planned_samples: int = Field(strict=True, ge=2)
    estimated_total_s: _FinitePositive
    worst_case_ci_half_width: _FinitePositive
    reduced_from_target: bool
    exceeds_budget: bool
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent(self) -> "SampleBudgetPlan":
        if not self.budget.min_samples <= self.planned_samples <= self.budget.max_samples:
            raise ValueError("planned_samples must lie within [min_samples, max_samples]")
        if self.reduced_from_target != (self.planned_samples < self.budget.target_samples):
            raise ValueError("reduced_from_target must match planned_samples < budget.target_samples")
        if self.exceeds_budget != (self.estimated_total_s > self.budget.target_time_s):
            raise ValueError("exceeds_budget must match estimated_total_s > budget.target_time_s")
        return self


def choose_sample_count(
    measured_per_sample_s: float,
    budget: VerdictTimeBudget | None = None,
    *,
    probe_samples: int | None = None,
) -> SampleBudgetPlan:
    """Apply the J-04e sample-count rule to a measured per-sample wall time [s].

    Rule:
    1. `affordable = floor(target_time_s / measured_per_sample_s)`.
    2. `planned_samples = min(target_samples, max(min_samples, min(max_samples, affordable)))`.
       In words: run `target_samples` when it fits inside `target_time_s`; otherwise shrink to as many samples as fit,
       but never below `min_samples` (and never above `max_samples`).
    3. `estimated_total_s = planned_samples * measured_per_sample_s` (`[추정]`).
    4. `exceeds_budget = estimated_total_s > target_time_s` (happens when even `min_samples` exceeds `target_time_s`).
    """
    b = budget or VerdictTimeBudget()
    if not isinstance(measured_per_sample_s, (int, float)) or isinstance(measured_per_sample_s, bool):
        raise ValueError("measured_per_sample_s must be a positive finite float")
    per_sample = float(measured_per_sample_s)
    if not math.isfinite(per_sample) or per_sample <= 0.0:
        raise ValueError(f"measured_per_sample_s must be finite and > 0, got {measured_per_sample_s!r}")

    used_probes = b.probe_samples if probe_samples is None else probe_samples
    if not isinstance(used_probes, int) or isinstance(used_probes, bool) or used_probes < 1:
        raise ValueError(f"probe_samples must be an int >= 1, got {used_probes!r}")

    affordable = int(math.floor(b.target_time_s / per_sample))
    planned = max(b.min_samples, min(b.target_samples, b.max_samples, affordable))
    estimated_total = planned * per_sample
    reduced = planned < b.target_samples
    exceeds = estimated_total > b.target_time_s
    half_width = worst_case_wilson_half_width(planned)

    labels = [ESTIMATE_TIME_LABEL, MIN_SAMPLE_FLOOR_LABEL]
    if reduced:
        labels.append(
            REDUCED_SAMPLES_LABEL_TEMPLATE.format(
                budget_s=b.target_time_s,
                target_n=b.target_samples,
                planned_n=planned,
                half_width_pct=half_width * 100.0,
            )
        )
    if exceeds:
        labels.append(
            EXCEEDS_BUDGET_LABEL_TEMPLATE.format(
                min_n=b.min_samples,
                estimated_s=estimated_total,
                budget_s=b.target_time_s,
            )
        )

    return SampleBudgetPlan(
        budget=b,
        measured_per_sample_s=per_sample,
        probe_samples=used_probes,
        planned_samples=planned,
        estimated_total_s=estimated_total,
        worst_case_ci_half_width=half_width,
        reduced_from_target=reduced,
        exceeds_budget=exceeds,
        labels=tuple(labels),
    )


class VerdictProgress(_Strict):
    """Progress snapshot emitted while a budgeted verdict runs.

    - `completed_samples` / `total_samples` / `progress` (`0.0 .. 1.0`).
    - `elapsed_s`: actual measured wall time so far [s].
    - `estimated_total_s`, `estimated_remaining_s`: `[추정]` projections (`time_badge="estimate"`) updated from the mean
      wall time of completed samples (or the initial plan before sample 1 completes).
    """

    time_badge: Literal["estimate"] = "estimate"
    phase: BudgetPhase
    completed_samples: int = Field(strict=True, ge=0)
    total_samples: int = Field(strict=True, ge=1)
    progress: float = Field(strict=True, ge=0.0, le=1.0, allow_inf_nan=False)
    elapsed_s: _FiniteNonNeg
    mean_per_sample_s: _FinitePositive
    estimated_total_s: _FinitePositive
    estimated_remaining_s: _FiniteNonNeg
    budget_s: _FinitePositive
    exceeds_budget: bool

    @model_validator(mode="after")
    def _consistent(self) -> "VerdictProgress":
        if self.completed_samples > self.total_samples:
            raise ValueError("completed_samples must be <= total_samples")
        expected_progress = self.completed_samples / self.total_samples
        if not math.isclose(self.progress, expected_progress, rel_tol=0.0, abs_tol=1e-12):
            raise ValueError("progress must equal completed_samples / total_samples")
        return self


class BudgetedVerdict(_Strict):
    """A completed Monte Carlo `Verdict` paired with its time-budget plan, measured timings, and progress trace.

    - `verdict` keeps `badge="sim"` and its exact `Verdict` contract (`n_samples == completed_samples`).
    - Timing projections live in `plan` (`time_badge="estimate"`) and `progress_events` (`time_badge="estimate"`).
    - Measured wall-clock durations (`elapsed_s`, `sample_durations_s`) are recorded alongside `platform` so measurements
      are reproducible in context and never mistaken for platform-independent constants.
    """

    verdict: Verdict
    plan: SampleBudgetPlan
    completed_samples: int = Field(strict=True, ge=1)
    planned_samples: int = Field(strict=True, ge=2)
    stopped_early: bool
    elapsed_s: _FiniteNonNeg
    sample_durations_s: tuple[_FiniteNonNeg, ...]
    mean_per_sample_s: _FiniteNonNeg
    progress_events: tuple[VerdictProgress, ...]
    platform: PlatformTag
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _consistent(self) -> "BudgetedVerdict":
        if self.completed_samples != self.verdict.n_samples:
            raise ValueError("completed_samples must match verdict.n_samples")
        if len(self.sample_durations_s) != self.completed_samples:
            raise ValueError("sample_durations_s must have one entry per completed sample")
        if self.planned_samples != self.plan.planned_samples:
            raise ValueError("planned_samples must match plan.planned_samples")
        if self.completed_samples > self.planned_samples:
            raise ValueError("completed_samples cannot exceed planned_samples")
        if self.stopped_early != (self.completed_samples < self.planned_samples):
            raise ValueError("stopped_early must match completed_samples < planned_samples")
        if self.platform != self.verdict.platform:
            raise ValueError("platform must match verdict.platform")
        if not self.progress_events:
            raise ValueError("progress_events must not be empty")
        return self


ProgressCallback = Callable[[VerdictProgress], None]
Clock = Callable[[], float]


def _make_progress(
    *,
    phase: BudgetPhase,
    completed: int,
    total: int,
    elapsed_s: float,
    mean_per_sample_s: float,
    budget_s: float,
) -> VerdictProgress:
    if phase in (BudgetPhase.COMPLETED, BudgetPhase.STOPPED_AT_BUDGET):
        estimated_total = max(elapsed_s, mean_per_sample_s * total) if completed < total else max(elapsed_s, 1e-9)
        remaining = 0.0
    else:
        remaining_samples = total - completed
        remaining = max(0.0, mean_per_sample_s * remaining_samples)
        estimated_total = max(elapsed_s + remaining, mean_per_sample_s * total)
    return VerdictProgress(
        phase=phase,
        completed_samples=completed,
        total_samples=total,
        progress=completed / total,
        elapsed_s=elapsed_s,
        mean_per_sample_s=mean_per_sample_s,
        estimated_total_s=estimated_total,
        estimated_remaining_s=remaining,
        budget_s=budget_s,
        exceeds_budget=estimated_total > budget_s,
    )


def estimate_monte_carlo_budget(
    table: VerdictAssumptionTable,
    goal: Goal,
    *,
    seed: int,
    duration_s: float,
    run_sample: RunSample,
    budget: VerdictTimeBudget | None = None,
    clock: Clock = time.perf_counter,
) -> SampleBudgetPlan:
    """Measure `budget.probe_samples` real sample runs via `run_sample` and return a `SampleBudgetPlan`."""
    b = budget or VerdictTimeBudget()
    if not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
    values = sample_assumptions(table.rows, b.probe_samples, seed)
    t0 = clock()
    for i in range(b.probe_samples):
        started, frames, ended = run_sample(i, {k: v[i] for k, v in values.items()})
        if started.kind != RunKind.VERDICT_SAMPLE:
            raise ValueError(f"probe sample {i}: run kind {started.kind.value!r}; expected verdict_sample")
        evaluate_goal(goal, started, frames, ended)
        expected = end_tick(duration_s, started.timestep_s)
        if ended.last_tick > expected or (ended.last_tick < expected and ended.end.reason != "failed"):
            raise ValueError(
                f"probe sample {i}: ran to tick {ended.last_tick} ({ended.end.reason}); "
                f"the request is {duration_s:g} s, which ends at tick {expected}"
            )
    elapsed = max(clock() - t0, 1e-9)
    return choose_sample_count(elapsed / b.probe_samples, b, probe_samples=b.probe_samples)


def estimate_verdict_budget(
    project: Project,
    goal: Goal,
    *,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    budget: VerdictTimeBudget | None = None,
    cache: PartCache | None = None,
    clock: Clock = time.perf_counter,
) -> SampleBudgetPlan:
    """Measure `budget.probe_samples` real engine samples for `project` and project sample count and wall time (`[추정]`)."""
    table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)

    def run_sample(i: int, values: Mapping[str, float]) -> tuple[RunStarted, Sequence[Frame], RunEnded]:
        run = PreviewRun(
            project,
            run_id=f"verdict-probe-{seed}-{i}",
            project_id=project_id,
            revision=revision,
            duration_s=duration_s,
            seed=seed,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=1,
            cache=cache,
            ground_friction=values["ground_friction"],
            assumption_values=values,
        )
        stream = list(run)
        return run.started, stream[:-1], stream[-1]

    return estimate_monte_carlo_budget(
        table, goal, seed=seed, duration_s=duration_s, run_sample=run_sample, budget=budget, clock=clock
    )


def monte_carlo_with_budget(
    table: VerdictAssumptionTable,
    goal: Goal,
    *,
    seed: int,
    duration_s: float,
    applied: Set[str],
    run_sample: RunSample,
    budget: VerdictTimeBudget | None = None,
    on_progress: ProgressCallback | None = None,
    clock: Clock = time.perf_counter,
) -> BudgetedVerdict:
    """Run a Monte Carlo verdict under `budget`, reusing the probe samples as samples `0 .. probe_samples - 1`.

    Because `sample_assumptions` uses one independent `np.random.default_rng` stream per assumption row and NumPy draws
    are prefix-consistent, drawing up to `budget.max_samples` and slicing the first `k` samples produces the exact same
    sample values as `monte_carlo(..., n=k, seed=seed)`. Thus the probe samples are never wasted and the resulting
    `Verdict` is bit-identical to `monte_carlo` for the final sample count `completed_samples`.
    """
    b = budget or VerdictTimeBudget()
    if not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")

    rows = table.rows
    # Draw once up to target_samples (planned_samples <= target_samples <= max_samples); NumPy draws are prefix-identical.
    all_values = sample_assumptions(rows, b.target_samples, seed)

    counts = {Status.MET: 0, Status.FAILED: 0, Status.UNDETERMINED: 0}
    first: RunStarted | None = None
    model_labels: dict[str, None] = {}
    sample_durations: list[float] = []
    progress_events: list[VerdictProgress] = []

    def emit(ev: VerdictProgress) -> None:
        progress_events.append(ev)
        if on_progress is not None:
            on_progress(ev)

    def execute_one(i: int) -> float:
        nonlocal first
        t_start = clock()
        started, frames, ended = run_sample(i, {k: v[i] for k, v in all_values.items()})
        if started.kind != RunKind.VERDICT_SAMPLE:
            raise ValueError(f"sample {i}: run kind {started.kind.value!r}; a verdict counts only verdict_sample runs")
        if first is None:
            first = started
            if started.planet != table.planet:
                raise ValueError(f"sample {i}: run on {started.planet!r}, table of {table.planet!r}")
        elif started.platform != first.platform:
            raise ValueError(f"sample {i}: platform tag differs from sample 0; one verdict has one tag (engine.md 5.4 H1)")
        elif (started.definition_hash, started.planet, started.timestep_s) != (
            first.definition_hash,
            first.planet,
            first.timestep_s,
        ):
            raise ValueError(f"sample {i}: a different project, planet or time step than sample 0")
        model_labels.update(dict.fromkeys(started.model_labels))
        result = evaluate_goal(goal, started, frames, ended)
        expected, reason = end_tick(duration_s, started.timestep_s), ended.end.reason
        if ended.last_tick > expected or (ended.last_tick < expected and reason != "failed"):
            raise ValueError(
                f"sample {i}: ran to tick {ended.last_tick} ({ended.last_tick * started.timestep_s:g} s, {reason}); the request is "
                f"{duration_s:g} s, which ends at tick {expected}"
            )
        counts[result.status] += 1
        dt = max(clock() - t_start, 0.0)
        sample_durations.append(dt)
        return dt

    t_run_start = clock()

    # Phase 1: run probe_samples to measure per-sample time and build the plan without discarding work.
    for i in range(b.probe_samples):
        execute_one(i)

    probe_elapsed = max(clock() - t_run_start, 1e-9)
    probe_mean = max(sum(sample_durations) / len(sample_durations), 1e-9)
    plan = choose_sample_count(probe_mean, b, probe_samples=b.probe_samples)
    planned = plan.planned_samples

    emit(
        _make_progress(
            phase=BudgetPhase.PLANNED,
            completed=len(sample_durations),
            total=planned,
            elapsed_s=probe_elapsed,
            mean_per_sample_s=probe_mean,
            budget_s=b.target_time_s,
        )
    )

    stopped_early = False
    for i in range(b.probe_samples, planned):
        elapsed_now = max(clock() - t_run_start, 0.0)
        if b.stop_on_budget and len(sample_durations) >= b.min_samples and elapsed_now >= b.target_time_s:
            stopped_early = True
            break
        execute_one(i)
        completed = len(sample_durations)
        elapsed_after = max(clock() - t_run_start, 0.0)
        mean_now = max(sum(sample_durations) / completed, 1e-9)
        if completed < planned:
            emit(
                _make_progress(
                    phase=BudgetPhase.RUNNING,
                    completed=completed,
                    total=planned,
                    elapsed_s=elapsed_after,
                    mean_per_sample_s=mean_now,
                    budget_s=b.target_time_s,
                )
            )

    completed_n = len(sample_durations)
    total_elapsed = max(clock() - t_run_start, 0.0)
    final_mean = max(sum(sample_durations) / completed_n, 1e-9)
    final_phase = BudgetPhase.STOPPED_AT_BUDGET if stopped_early else BudgetPhase.COMPLETED
    emit(
        _make_progress(
            phase=final_phase,
            completed=completed_n,
            total=completed_n if stopped_early else planned,
            elapsed_s=total_elapsed,
            mean_per_sample_s=final_mean,
            budget_s=b.target_time_s,
        )
    )

    assert first is not None
    met, failed, undetermined = counts[Status.MET], counts[Status.FAILED], counts[Status.UNDETERMINED]
    shaken = [a.key for a in rows if is_random(a)]
    sampled = tuple(k for k in shaken if k in applied)
    not_applied = tuple(k for k in shaken if k not in applied)
    verdict_labels = [VERDICT_LABEL, CI_LABEL, PLATFORM_LABEL]
    verdict_labels += [_not_applied_label(k) for k in not_applied]
    if undetermined:
        verdict_labels.append(_undetermined_label(undetermined))
    determined = met + failed
    p, ci = (met / determined, wilson_ci(met, determined)) if determined else (None, (None, None))

    verdict = Verdict(
        badge="sim",
        planet=first.planet,
        definition_hash=first.definition_hash,
        goal_hash=goal_hash(goal),
        assumptions_hash=assumptions_hash(table),
        duration_s=duration_s,
        timestep_s=first.timestep_s,
        seed=seed,
        n_samples=completed_n,
        n_met=met,
        n_failed=failed,
        n_undetermined=undetermined,
        p_success=p,
        ci_low=ci[0],
        ci_high=ci[1],
        ci_method="wilson_95",
        platform=first.platform,
        sampled=sampled,
        sampled_values={key: all_values[key][:completed_n] for key in sampled},
        not_applied=not_applied,
        model_labels=tuple(model_labels),
        labels=tuple(verdict_labels),
    )

    budget_labels = list(plan.labels)
    if stopped_early:
        budget_labels.append(
            STOPPED_EARLY_LABEL_TEMPLATE.format(
                budget_s=b.target_time_s,
                completed_n=completed_n,
                planned_n=planned,
            )
        )

    return BudgetedVerdict(
        verdict=verdict,
        plan=plan,
        completed_samples=completed_n,
        planned_samples=planned,
        stopped_early=stopped_early,
        elapsed_s=total_elapsed,
        sample_durations_s=tuple(sample_durations),
        mean_per_sample_s=sum(sample_durations) / completed_n,
        progress_events=tuple(progress_events),
        platform=first.platform,
        labels=tuple(budget_labels),
    )


def run_verdict_with_budget(
    project: Project,
    goal: Goal,
    *,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    budget: VerdictTimeBudget | None = None,
    on_progress: ProgressCallback | None = None,
    cache: PartCache | None = None,
    clock: Clock = time.perf_counter,
) -> BudgetedVerdict:
    """Run an engine Monte Carlo verdict under `budget`, reporting planned samples, estimated time (`[추정]`), and progress."""
    table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)
    applied = set(ENGINE_APPLIED) | {a.key for a in project.assumptions.assumptions if a.binding is not None}

    def run_sample(i: int, values: Mapping[str, float]) -> tuple[RunStarted, Sequence[Frame], RunEnded]:
        run = PreviewRun(
            project,
            run_id=f"verdict-{seed}-{i}",
            project_id=project_id,
            revision=revision,
            duration_s=duration_s,
            seed=seed,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=1,
            cache=cache,
            ground_friction=values["ground_friction"],
            assumption_values=values,
        )
        applied.intersection_update(ENGINE_APPLIED | _consumed_bindings(project, run.compiled, duration_s))
        stream = list(run)
        return run.started, stream[:-1], stream[-1]

    return monte_carlo_with_budget(
        table,
        goal,
        seed=seed,
        duration_s=duration_s,
        applied=applied,
        run_sample=run_sample,
        budget=budget,
        on_progress=on_progress,
        clock=clock,
    )
