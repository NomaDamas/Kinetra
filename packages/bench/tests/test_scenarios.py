"""Tests for Tier 1-4 abstract defense scenarios, deterministic trajectories, and protected-zone evaluation."""

from __future__ import annotations

import pytest

from kinetra_bench import (
    BUILTIN_SCENARIOS,
    DefenseCommand,
    DefenseEpisode,
    PredictiveDefenderAgent,
    ScenarioTier,
    SensorConfig,
    SensorSuite,
    TargetStatus,
    generate_targets,
    get_scenario,
    tier1_single_target,
    tier2_maneuver_degraded,
    tier3_swarm_defense,
    tier4_hil_stress,
)


def test_builtin_scenarios_cover_tiers_1_to_4():
    assert len(BUILTIN_SCENARIOS) == 4
    tiers = {s.tier for s in BUILTIN_SCENARIOS.values()}
    assert tiers == {
        ScenarioTier.TIER1_SINGLE,
        ScenarioTier.TIER2_MANEUVER_DEGRADED,
        ScenarioTier.TIER3_SWARM,
        ScenarioTier.TIER4_HIL_STRESS,
    }
    for tier in ScenarioTier:
        sc = get_scenario(tier)
        assert sc.tier is tier
        assert sc.badge == "sim"
        assert get_scenario(sc.scenario_id) == sc


def test_target_generation_is_deterministic_per_seed_and_trial():
    sc = tier3_swarm_defense()
    a = generate_targets(sc, seed=123, trial_index=2)
    b = generate_targets(sc, seed=123, trial_index=2)
    c = generate_targets(sc, seed=123, trial_index=3)
    d = generate_targets(sc, seed=124, trial_index=2)
    assert a == b
    assert a != c
    assert a != d
    assert len(a) == sc.target_count


def test_idle_defender_allows_protected_zone_breach():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=7, trial_index=0)
    while not ep.is_done():
        ep.step(DefenseCommand(accel_cmd=(0.0, 0.0, 0.0), tick=ep.tick))
    outcome = ep.outcome()
    assert outcome.success is False
    assert outcome.breached_count == 1
    assert outcome.intercepted_count == 0
    assert outcome.min_zone_clearance_m <= 0.0


@pytest.mark.parametrize(
    "factory",
    [
        tier1_single_target,
        tier2_maneuver_degraded,
        tier3_swarm_defense,
        tier4_hil_stress,
    ],
)
def test_episode_trajectory_hash_is_reproducible_across_all_tiers(factory):
    sc = factory()

    def run_once():
        ep = DefenseEpisode(sc, seed=42, trial_index=1)
        sensors = SensorSuite(SensorConfig.from_scenario_defaults(sc.sensor_defaults), timestep_s=sc.timestep_s, seed=42, trial_index=1)
        agent = PredictiveDefenderAgent()
        agent.reset()
        while not ep.is_done():
            frame = sensors.observe(ep)
            cmd = agent.act(frame)
            ep.step(cmd)
        return ep.outcome()

    out1 = run_once()
    out2 = run_once()
    assert out1 == out2
    assert out1.trajectory_hash.startswith("sha256:")
    assert out1.ticks_simulated > 0


def test_predictive_defender_intercepts_tier1_target_before_breach():
    sc = tier1_single_target()
    ep = DefenseEpisode(sc, seed=10, trial_index=0)
    sensors = SensorSuite(SensorConfig.from_scenario_defaults(sc.sensor_defaults), timestep_s=sc.timestep_s, seed=10, trial_index=0)
    agent = PredictiveDefenderAgent()
    agent.reset()
    while not ep.is_done():
        frame = sensors.observe(ep)
        ep.step(agent.act(frame))
    outcome = ep.outcome()
    assert outcome.success is True
    assert outcome.breached_count == 0
    assert outcome.intercepted_count == 1
    assert ep.targets["tgt-00"].status is TargetStatus.INTERCEPTED
    assert outcome.min_zone_clearance_m > 0.0
