"""Tests for Monte Carlo N-run benchmark runner (V1), Wilson CI, Degradation Delta, and Leaderboard export."""

from __future__ import annotations

import json

import pytest
from kinetra_judge.mc import wilson_ci

from kinetra_bench import (
    ExecutionMode,
    LatencyProfile,
    Leaderboard,
    LeaderboardTrack,
    MIN_MONTE_CARLO_RUNS,
    PredictiveDefenderAgent,
    ProportionalDefenderAgent,
    REFERENCE_HARDWARE_PROFILES,
    run_benchmark,
    tier1_single_target,
    tier2_maneuver_degraded,
    tier3_swarm_defense,
    tier4_hil_stress,
)


def test_v1_rejects_single_run_verdict():
    sc = tier1_single_target()
    with pytest.raises(ValueError, match="V1"):
        run_benchmark(sc, agent=PredictiveDefenderAgent(), n_runs=1, seed=0)
    with pytest.raises(ValueError, match="V1"):
        run_benchmark(sc, agent=PredictiveDefenderAgent(), n_runs=MIN_MONTE_CARLO_RUNS - 1, seed=0)


def test_monte_carlo_report_ci_degradation_delta_and_badges():
    sc = tier2_maneuver_degraded()
    report = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(),
        mode=ExecutionMode.SOFTWARE_FIXED,
        n_runs=10,
        seed=7,
        compute_degradation_delta=True,
    )
    assert report.badge == "sim"
    assert report.n_runs == 10
    expected_low, expected_high = wilson_ci(report.n_success, report.n_runs)
    assert report.ci_low == pytest.approx(expected_low, abs=1e-6)
    assert report.ci_high == pytest.approx(expected_high, abs=1e-6)
    assert report.ideal_baseline_success_rate is not None
    assert report.sensor_degradation_delta == pytest.approx(
        report.ideal_baseline_success_rate - report.success_rate, abs=1e-6
    )
    assert report.efficiency.efficiency_badge_ko == "[추정]"
    assert report.reproducibility_hash.startswith("sha256:")


def test_tiers_3_and_4_run_end_to_end_monte_carlo():
    for sc in (tier3_swarm_defense(), tier4_hil_stress()):
        rep = run_benchmark(
            sc,
            agent=PredictiveDefenderAgent(),
            mode=ExecutionMode.SOFTWARE_FIXED,
            n_runs=6,
            seed=12,
            compute_degradation_delta=False,
        )
        assert rep.n_runs == 6
        assert rep.tier is sc.tier
        assert len(rep.trials) == 6
        assert 0.0 <= rep.success_rate <= 1.0


def test_leaderboard_tracks_json_and_markdown_export():
    sc = tier1_single_target()
    sw_pred = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(),
        mode=ExecutionMode.SOFTWARE_FIXED,
        n_runs=8,
        seed=5,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["software_sim"],
        compute_degradation_delta=False,
    )
    sw_prop = run_benchmark(
        sc,
        agent=ProportionalDefenderAgent(),
        mode=ExecutionMode.SOFTWARE_FIXED,
        n_runs=8,
        seed=5,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["software_sim"],
        compute_degradation_delta=False,
    )
    jetson = run_benchmark(
        sc,
        agent=PredictiveDefenderAgent(name="jetson-predictive"),
        mode=ExecutionMode.LATENCY_PROFILE_REPLAY,
        n_runs=8,
        seed=5,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["jetson_orin_nano"],
        latency_profile=LatencyProfile(profile_name="jetson-orin-5ms", mean_ms=5.0, std_ms=1.2, badge="estimate"),
        compute_degradation_delta=False,
    )
    mcu = run_benchmark(
        sc,
        agent=ProportionalDefenderAgent(name="mcu-proportional"),
        mode=ExecutionMode.LATENCY_PROFILE_REPLAY,
        n_runs=8,
        seed=5,
        hardware_profile=REFERENCE_HARDWARE_PROFILES["arduino_mega"],
        latency_profile=LatencyProfile(profile_name="mcu-uart-35ms", mean_ms=35.0, std_ms=4.0, badge="estimate"),
        compute_degradation_delta=False,
    )

    lb = Leaderboard([sw_pred, sw_prop, jetson, mcu])
    snap = lb.snapshot()
    assert len(snap.overall) == 4
    assert len(snap.by_track[LeaderboardTrack.SOFTWARE_ONLY]) == 2
    assert len(snap.by_track[LeaderboardTrack.HARDWARE_EDGE_AI]) == 1
    assert len(snap.by_track[LeaderboardTrack.HARDWARE_MCU]) == 1

    # Verify JSON export round-trips cleanly
    raw_json = lb.to_json()
    parsed = json.loads(raw_json)
    assert parsed["badge"] == "sim"
    assert parsed["min_monte_carlo_runs"] == MIN_MONTE_CARLO_RUNS
    assert len(parsed["overall"]) == 4

    # Verify Markdown export contains badges, Wilson CI, and track sections
    md = lb.to_markdown()
    assert "# Kinetra Defense Physical AI & HIL Leaderboard (`sim`)" in md
    assert "[추정]" in md
    assert "Software-Only Track" in md
    assert "Edge AI (NVIDIA Jetson)" in md
    assert "MCU (Arduino / STM32)" in md
