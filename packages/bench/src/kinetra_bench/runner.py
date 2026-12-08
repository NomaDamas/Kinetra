"""Monte Carlo N-run benchmark runner (V1: never a 1-run verdict).

Computes:
- Defense Success Rate + 95% Wilson CI (reusing `kinetra_judge.mc.wilson_ci`)
- E2E Latency p50 / p95 / p99 (ms)
- Deadline Miss Rate
- Sensor Degradation Delta (ideal sensor baseline vs configured degraded sensors)
- Hardware Efficiency (Score/Watt, Score/USD) with explicit `[추정]`/`estimate` vs `measured` provenance badges
- Reproducibility hash covering scenario, sensor config, hardware profile, mode, seed, N, and trial trajectory hashes.
"""

from __future__ import annotations

import hashlib
import json
import platform
from typing import Literal

import numpy as np
from kinetra_judge.mc import wilson_ci
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .hil import (
    DefenseAgent,
    ExecutionMode,
    HardwareProfile,
    HilBridge,
    HilTransportAdapter,
    LatencyProfile,
    REFERENCE_HARDWARE_PROFILES,
)
from .scenarios import DefenseEpisode, EpisodeOutcome, ScenarioSpec, ScenarioTier
from .sensors import SensorConfig, SensorSuite

MIN_MONTE_CARLO_RUNS = 5
"""V1 honest verdict floor: a single preview run is never accepted as a benchmark verdict."""


def _canonical_json(obj: object) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _percentiles(values: list[float]) -> tuple[float, float, float]:
    if not values:
        return (0.0, 0.0, 0.0)
    arr = np.asarray(values, dtype=np.float64)
    p50, p95, p99 = np.percentile(arr, [50.0, 95.0, 99.0])
    return (round(float(p50), 4), round(float(p95), 4), round(float(p99), 4))


class LatencyStats(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    p50_ms: float = Field(ge=0.0)
    p95_ms: float = Field(ge=0.0)
    p99_ms: float = Field(ge=0.0)
    mean_ms: float = Field(ge=0.0)
    max_ms: float = Field(ge=0.0)
    mean_injected_delay_ticks: float = Field(ge=0.0)
    deadline_ms: float = Field(gt=0.0)
    deadline_miss_rate: float = Field(ge=0.0, le=1.0)
    total_ticks: int = Field(ge=0)
    measurement_badge: Literal["sim", "measured", "estimate"]


class HardwareEfficiency(BaseModel):
    """Score per Watt and Score per USD with explicit value badges (`[추정]`/`measured`/`sim`)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    composite_score: float = Field(ge=0.0, le=100.0)
    score_per_watt: float = Field(ge=0.0)
    score_per_usd: float = Field(ge=0.0)
    power_watts: float = Field(gt=0.0)
    unit_cost_usd: float = Field(gt=0.0)
    power_badge: Literal["estimate", "measured", "cite"]
    cost_badge: Literal["estimate", "measured", "cite"]
    efficiency_badge_ko: Literal["[추정]", "[실측]", "[인용]"]


class TrialRecord(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    outcome: EpisodeOutcome
    latency_p50_ms: float
    latency_p95_ms: float
    latency_p99_ms: float
    deadline_miss_rate: float
    frames_dropped: int
    frames_generated: int


class BenchmarkReport(BaseModel):
    """Honest Monte Carlo benchmark report (V1/V4/V5 compliant)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    badge: Literal["sim"] = "sim"
    scenario_id: str
    scenario_name: str
    tier: ScenarioTier
    agent_name: str
    execution_mode: ExecutionMode
    hardware_profile: HardwareProfile
    platform_summary: str
    seed: int = Field(ge=0)
    n_runs: int = Field(ge=MIN_MONTE_CARLO_RUNS)
    n_success: int = Field(ge=0)
    success_rate: float = Field(ge=0.0, le=1.0)
    ci_low: float = Field(ge=0.0, le=1.0)
    ci_high: float = Field(ge=0.0, le=1.0)
    ci_method: Literal["wilson_95"] = "wilson_95"
    false_alarm_rate: float = Field(ge=0.0)
    intercept_ratio: float = Field(ge=0.0, le=1.0)
    latency: LatencyStats
    sensor_config: SensorConfig
    ideal_baseline_success_rate: float | None = Field(default=None, ge=0.0, le=1.0)
    sensor_degradation_delta: float | None = None
    """`ideal_baseline_success_rate - success_rate` (positive means degradation lowered success rate)."""
    efficiency: HardwareEfficiency
    reproducibility_hash: str
    labels: tuple[str, ...]
    trials: tuple[TrialRecord, ...]

    @model_validator(mode="after")
    def _validate_counts(self) -> "BenchmarkReport":
        if self.n_success > self.n_runs:
            raise ValueError("n_success cannot exceed n_runs")
        if len(self.trials) != self.n_runs:
            raise ValueError("trials length must equal n_runs")
        expected_ci = wilson_ci(self.n_success, self.n_runs)
        if not (abs(self.ci_low - expected_ci[0]) < 1e-9 and abs(self.ci_high - expected_ci[1]) < 1e-9):
            raise ValueError("ci_low/ci_high must match 95% Wilson CI")
        return self


def _run_trials(
    scenario: ScenarioSpec,
    *,
    bridge: HilBridge,
    sensor_config: SensorConfig,
    n_runs: int,
    seed: int,
) -> tuple[list[TrialRecord], list[float], list[int], int]:
    trials: list[TrialRecord] = []
    all_latencies: list[float] = []
    all_delays: list[int] = []
    deadline_misses = 0

    for idx in range(n_runs):
        episode = DefenseEpisode(scenario, seed=seed, trial_index=idx)
        sensors = SensorSuite(sensor_config, timestep_s=scenario.timestep_s, seed=seed, trial_index=idx)
        bridge.reset_episode(seed=seed, trial_index=idx)

        while not episode.is_done():
            frame = sensors.observe(episode)
            cmd, _ = bridge.step(frame)
            episode.step(cmd)

        outcome = episode.outcome()
        ep_lat = [t.latency_ms for t in bridge.telemetry]
        ep_delays = [t.injected_delay_ticks for t in bridge.telemetry]
        ep_misses = sum(1 for t in bridge.telemetry if t.deadline_missed)
        p50, p95, p99 = _percentiles(ep_lat)
        miss_rate = ep_misses / max(len(ep_lat), 1)

        all_latencies.extend(ep_lat)
        all_delays.extend(ep_delays)
        deadline_misses += ep_misses

        trials.append(
            TrialRecord(
                outcome=outcome,
                latency_p50_ms=p50,
                latency_p95_ms=p95,
                latency_p99_ms=p99,
                deadline_miss_rate=round(miss_rate, 6),
                frames_dropped=sensors.frames_dropped,
                frames_generated=sensors.frames_generated,
            )
        )

    return trials, all_latencies, all_delays, deadline_misses


def _compute_composite_score(success_rate: float, deadline_miss_rate: float, intercept_ratio: float) -> float:
    """0-100 composite score weighting defense success, deadline adherence, and intercept ratio."""
    raw = 100.0 * (0.70 * success_rate + 0.15 * (1.0 - deadline_miss_rate) + 0.15 * intercept_ratio)
    return round(max(0.0, min(100.0, raw)), 4)


def run_benchmark(
    scenario: ScenarioSpec,
    *,
    agent: DefenseAgent | None = None,
    transport: HilTransportAdapter | None = None,
    mode: ExecutionMode = ExecutionMode.SOFTWARE_FIXED,
    n_runs: int = 20,
    seed: int = 0,
    sensor_config: SensorConfig | None = None,
    hardware_profile: HardwareProfile | None = None,
    latency_profile: LatencyProfile | None = None,
    fixed_latency_ms: float = 0.0,
    compute_degradation_delta: bool = True,
    agent_name: str | None = None,
) -> BenchmarkReport:
    """Execute a Monte Carlo N-run defense benchmark and return a verified `BenchmarkReport`.

    Enforces `n_runs >= MIN_MONTE_CARLO_RUNS` (never accepts a 1-run preview as a verdict, V1).
    """
    if n_runs < MIN_MONTE_CARLO_RUNS:
        raise ValueError(
            f"V1 requires Monte Carlo multi-run evaluation (n_runs >= {MIN_MONTE_CARLO_RUNS}); "
            f"got n_runs={n_runs}. A single run is never a benchmark verdict."
        )

    hw = hardware_profile or REFERENCE_HARDWARE_PROFILES["software_sim"]
    scfg = sensor_config or SensorConfig.from_scenario_defaults(scenario.sensor_defaults)
    resolved_agent_name = agent_name or (agent.name if agent is not None else f"hil:{hw.profile_id}")

    bridge = HilBridge(
        mode=mode,
        timestep_s=scenario.timestep_s,
        deadline_ms=scenario.control_deadline_ms,
        agent=agent,
        transport=transport,
        latency_profile=latency_profile,
        fixed_latency_ms=fixed_latency_ms,
        hardware_profile=hw,
    )

    trials, all_latencies, all_delays, deadline_misses = _run_trials(
        scenario,
        bridge=bridge,
        sensor_config=scfg,
        n_runs=n_runs,
        seed=seed,
    )

    n_success = sum(1 for t in trials if t.outcome.success)
    success_rate = n_success / n_runs
    ci_low, ci_high = wilson_ci(n_success, n_runs)
    total_targets = sum(t.outcome.total_targets for t in trials)
    total_intercepted = sum(t.outcome.intercepted_count for t in trials)
    intercept_ratio = total_intercepted / max(total_targets, 1)
    total_ticks = max(sum(t.outcome.ticks_simulated for t in trials), 1)
    false_alarm_rate = sum(t.outcome.false_alarm_commands for t in trials) / total_ticks

    p50, p95, p99 = _percentiles(all_latencies)
    mean_lat = round(float(np.mean(all_latencies)) if all_latencies else 0.0, 4)
    max_lat = round(float(np.max(all_latencies)) if all_latencies else 0.0, 4)
    mean_delay_ticks = round(float(np.mean(all_delays)) if all_delays else 0.0, 4)
    miss_rate = round(deadline_misses / max(len(all_latencies), 1), 6)

    if mode is ExecutionMode.HIL_REALTIME:
        lat_badge: Literal["sim", "measured", "estimate"] = "measured"
    elif mode is ExecutionMode.LATENCY_PROFILE_REPLAY and latency_profile is not None:
        lat_badge = latency_profile.badge
    else:
        lat_badge = "sim"

    latency_stats = LatencyStats(
        p50_ms=p50,
        p95_ms=p95,
        p99_ms=p99,
        mean_ms=mean_lat,
        max_ms=max_lat,
        mean_injected_delay_ticks=mean_delay_ticks,
        deadline_ms=scenario.control_deadline_ms,
        deadline_miss_rate=miss_rate,
        total_ticks=len(all_latencies),
        measurement_badge=lat_badge,
    )

    # Optional Sensor Degradation Delta: compare ideal sensors under the exact same agent/mode/seed
    ideal_success: float | None = None
    degradation_delta: float | None = None
    if compute_degradation_delta:
        ideal_cfg = SensorConfig.ideal()
        if scfg == ideal_cfg:
            ideal_success = success_rate
            degradation_delta = 0.0
        else:
            ideal_bridge = HilBridge(
                mode=mode,
                timestep_s=scenario.timestep_s,
                deadline_ms=scenario.control_deadline_ms,
                agent=agent,
                transport=transport,
                latency_profile=latency_profile,
                fixed_latency_ms=fixed_latency_ms,
                hardware_profile=hw,
            )
            ideal_trials, _, _, _ = _run_trials(
                scenario,
                bridge=ideal_bridge,
                sensor_config=ideal_cfg,
                n_runs=n_runs,
                seed=seed,
            )
            ideal_success = sum(1 for t in ideal_trials if t.outcome.success) / n_runs
            degradation_delta = round(ideal_success - success_rate, 6)

    composite = _compute_composite_score(success_rate, miss_rate, intercept_ratio)
    eff_badge_ko: Literal["[추정]", "[실측]", "[인용]"]
    if hw.power_badge == "measured" and hw.cost_badge == "measured":
        eff_badge_ko = "[실측]"
    elif hw.power_badge == "cite" and hw.cost_badge == "cite":
        eff_badge_ko = "[인용]"
    else:
        eff_badge_ko = "[추정]"

    efficiency = HardwareEfficiency(
        composite_score=composite,
        score_per_watt=round(composite / hw.power_watts, 4),
        score_per_usd=round(composite / hw.unit_cost_usd, 6),
        power_watts=hw.power_watts,
        unit_cost_usd=hw.unit_cost_usd,
        power_badge=hw.power_badge,
        cost_badge=hw.cost_badge,
        efficiency_badge_ko=eff_badge_ko,
    )

    repro_payload = {
        "scenario_hash": scenario.config_hash(),
        "sensor_config": scfg.model_dump(mode="json"),
        "hardware_profile_id": hw.profile_id,
        "execution_mode": mode.value,
        "agent_name": resolved_agent_name,
        "seed": seed,
        "n_runs": n_runs,
        "fixed_latency_ms": fixed_latency_ms,
        "latency_profile": latency_profile.model_dump(mode="json") if latency_profile is not None else None,
        "trial_hashes": [t.outcome.trajectory_hash for t in trials],
    }
    repro_hash = "sha256:" + hashlib.sha256(_canonical_json(repro_payload).encode()).hexdigest()

    labels = (
        f"몬테카를로 N={n_runs}회 판정 (V1: 1회 실행 판정 금지, 95% Wilson CI)",
        f"시뮬레이션 추상 방어 평가 전용 (badge=sim, mode={mode.value})",
        f"하드웨어 효율 배지: {eff_badge_ko} (power={hw.power_badge}, cost={hw.cost_badge})",
    )

    return BenchmarkReport(
        scenario_id=scenario.scenario_id,
        scenario_name=scenario.name,
        tier=scenario.tier,
        agent_name=resolved_agent_name,
        execution_mode=mode,
        hardware_profile=hw,
        platform_summary=f"{platform.system().lower()}/{platform.machine()}/py{platform.python_version()}",
        seed=seed,
        n_runs=n_runs,
        n_success=n_success,
        success_rate=success_rate,
        ci_low=ci_low,
        ci_high=ci_high,
        false_alarm_rate=round(false_alarm_rate, 6),
        intercept_ratio=round(intercept_ratio, 6),
        latency=latency_stats,
        sensor_config=scfg,
        ideal_baseline_success_rate=None if ideal_success is None else round(ideal_success, 6),
        sensor_degradation_delta=degradation_delta,
        efficiency=efficiency,
        reproducibility_hash=repro_hash,
        labels=labels,
        trials=tuple(trials),
    )
