"""Tests for [CB-12] multi-unit combat performance budget & real MuJoCo 4.0 benchmark harness (#341).

Verifies with real MuJoCo 4.0.0 runs:
1. Safety-line & mandatory simplified-model / honest-measurement labels on every report.
2. Full 2v2 / 4v4 / 8v8 abstract unit & concurrent projectile scaling matrix with real MuJoCo
   step latency (mean/p50/p95/max), wall & CPU RTF, MuJoCo buffer/arena memory + RSS, contact
   counts, mid-match weld release, and bit-identical SHA-256 determinism across repeats.
3. Full H1 8-component `PlatformTag` and host load gating (`HostLoadSnapshot`).
4. Explicit `MultiUnitCombatBudget` enforcement (RTF, step latency, compile, memory, bandwidth,
   body cap, projectile cap) and concrete graceful degradation recommendations (`DegradationAction`),
   including D6 slow playback fallback and M-05 `MultiBodyBudgetVerdict` / `ScopeOwner` alignment.
5. Planetary gravity & ground friction loaded exclusively via `kinetra_core.load_body` (earth/mars/moon).
6. Research report presence (`docs/research/cb12-multi-unit-budget.md`) with mandatory safety labels.
"""

from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import PlatformTag, load_body
from kinetra_engine.open_world_budget import (
    BudgetStatus,
    HostLoadSnapshot,
    ScopeOwner,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL, PLAY_PHYSICS_LABEL
from kinetra_engine.pvp.multi_unit_budget import (
    CB12_HONESTY_LABEL,
    CB12_SCOPE_LABEL,
    DEFAULT_PARTS_PER_UNIT,
    SIMPLIFIED_MODEL_LABEL,
    DegradationAction,
    MultiUnitCombatBudget,
    MultiUnitScenarioSpec,
    build_multi_unit_mjcf,
    default_multi_unit_scenarios,
    evaluate_multi_unit_budget,
    run_multi_unit_benchmark,
    run_multi_unit_scenario,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


@pytest.fixture(scope="module")
def scaling_report():
    """Run real MuJoCo 4.0 multi-unit benchmark across 2v2 / 4v4 / 8v8 x (0, 16) projectiles once."""
    return run_multi_unit_benchmark(
        formations=(2, 4, 8),
        projectile_counts=(0, 16),
        planet="earth",
        steps_target=60,
        seed=0,
        repeats=2,
        budget=MultiUnitCombatBudget(),
    )


def test_cb12_report_labels_platform_tag_and_formation_coverage(scaling_report):
    report = scaling_report
    assert report.issue == "CB-12 #341"
    assert report.safety_label == GAME_PHYSICS_SAFETY_LABEL
    assert report.play_physics_label == PLAY_PHYSICS_LABEL
    assert report.simplified_model_label == SIMPLIFIED_MODEL_LABEL
    assert SIMPLIFIED_MODEL_LABEL in report.scope_label
    assert report.scope_label == CB12_SCOPE_LABEL
    assert report.honesty_label == CB12_HONESTY_LABEL
    assert report.total_wall_time_s > 0.0
    assert report.all_finite is True
    assert report.all_deterministic is True

    # H1 PlatformTag carries all 8 components from real MuJoCo 4.0
    tag = report.reference_platform
    assert isinstance(tag, PlatformTag)
    assert tag.engine.name == "mujoco"
    assert tag.engine.version.startswith("4.")
    assert tag.threads.physics == 1 and tag.threads.solver == 1
    assert tag.compute.timestep_s == pytest.approx(0.002)

    # 3 formations (2v2, 4v4, 8v8) x 2 projectile counts (0, 16) = 6 scenarios
    assert len(report.measurements) == 6
    assert len(report.evaluations) == 6
    assert {ev.formation_label for ev in report.evaluations} == {"2v2", "4v4", "8v8"}
    assert {ev.concurrent_projectiles for ev in report.evaluations} == {0, 16}

    for m, ev in zip(report.measurements, report.evaluations):
        assert len(m.runs) == 2
        assert m.deterministic_match is True
        assert m.all_finite is True
        assert m.rtf_wall_median > 0.0
        assert m.rtf_cpu_median > 0.0
        assert m.step_mean_ms_median > 0.0
        assert m.step_p95_ms_median >= m.step_mean_ms_median * 0.5
        assert m.mujoco_active_mb_max > 0.0
        assert m.runs[0].memory.model_buffer_bytes > 0
        assert m.runs[0].memory.data_buffer_bytes > 0
        assert m.runs[0].memory.data_arena_peak_used_bytes > 0
        assert m.runs[0].welds_released >= 1
        assert ev.total_dynamic_bodies == m.scenario.expected_total_dynamic_bodies
        assert ev.m05_verdict.total_dynamic_bodies == ev.total_dynamic_bodies


def test_cb12_scaling_trends_bodies_memory_and_step_time(scaling_report):
    """More units & projectiles monotonically increase body count and MuJoCo active memory."""
    by_key = {
        (m.scenario.units_per_side, m.scenario.concurrent_projectiles): m
        for m in scaling_report.measurements
    }
    m_2v2_0 = by_key[(2, 0)]
    m_4v4_0 = by_key[(4, 0)]
    m_8v8_0 = by_key[(8, 0)]
    m_8v8_16 = by_key[(8, 16)]

    # Dynamic body counts follow exact formation * parts + projectiles
    assert m_2v2_0.runs[0].total_dynamic_bodies == 4 * DEFAULT_PARTS_PER_UNIT
    assert m_4v4_0.runs[0].total_dynamic_bodies == 8 * DEFAULT_PARTS_PER_UNIT
    assert m_8v8_0.runs[0].total_dynamic_bodies == 16 * DEFAULT_PARTS_PER_UNIT
    assert m_8v8_16.runs[0].total_dynamic_bodies == 16 * DEFAULT_PARTS_PER_UNIT + 16

    # MuJoCo active memory grows with dynamic body count
    assert m_2v2_0.mujoco_active_mb_max < m_4v4_0.mujoco_active_mb_max < m_8v8_0.mujoco_active_mb_max
    assert m_8v8_0.mujoco_active_mb_max < m_8v8_16.mujoco_active_mb_max

    # Step time increases from 2v2 to 8v8 (and RTF drops accordingly)
    assert m_8v8_0.step_mean_ms_median > m_2v2_0.step_mean_ms_median
    assert m_8v8_0.rtf_wall_median < m_2v2_0.rtf_wall_median

    # Scaling summary matches observed bounds with zero fabricated data
    s = scaling_report.scaling
    assert s.scenario_count == 6
    assert s.min_bodies_measured == m_2v2_0.runs[0].total_dynamic_bodies
    assert s.max_bodies_measured == m_8v8_16.runs[0].total_dynamic_bodies
    assert s.min_rtf_observed <= s.max_rtf_observed
    assert s.step_ms_per_body_range[0] > 0.0
    assert s.mujoco_kb_per_body_range[0] > 0.0
    assert len(s.projectile_rtf_overhead_notes) == 3


def test_cb12_budget_enforcement_and_graceful_degradation_recommendations(scaling_report):
    """Tight budgets trigger explicit EXCEEDED statuses and actionable DegradationAction entries."""
    m_8v8_16 = next(
        m for m in scaling_report.measurements if m.scenario.scenario_id == "cb12_8v8_p16"
    )

    # 1. Generous budget passes cleanly with DegradationAction.NONE
    generous = MultiUnitCombatBudget(
        budget_id="generous_budget",
        target_rtf=0.1,
        max_step_mean_ms=50.0,
        max_step_p95_ms=100.0,
        max_compile_s=10.0,
        max_memory_mb=512.0,
        max_bandwidth_mbps=20.0,
        max_total_bodies=200,
        max_concurrent_projectiles=64,
    )
    ev_ok = generous.evaluate_scenario(m_8v8_16)
    assert ev_ok.overall_status is BudgetStatus.WITHIN_BUDGET
    assert ev_ok.d6_fallback_required is False
    assert ev_ok.recommended_owner is ScopeOwner.WEB_CORE
    assert [r.action for r in ev_ok.degradation_recommendations] == [DegradationAction.NONE]

    # 2. Strict budget breaching RTF, step time, body cap, projectile cap, and bandwidth
    strict = MultiUnitCombatBudget(
        budget_id="strict_budget",
        target_rtf=1000.0,
        max_step_mean_ms=0.001,
        max_step_p95_ms=0.002,
        max_compile_s=2.0,
        max_memory_mb=256.0,
        max_bandwidth_mbps=0.1,
        max_total_bodies=50,
        max_concurrent_projectiles=4,
    )
    ev_fail = evaluate_multi_unit_budget(strict, m_8v8_16)
    assert ev_fail.overall_status is BudgetStatus.EXCEEDED
    assert ev_fail.rtf_status is BudgetStatus.EXCEEDED
    assert ev_fail.step_time_status is BudgetStatus.EXCEEDED
    assert ev_fail.bandwidth_status is BudgetStatus.EXCEEDED
    assert ev_fail.body_cap_status is BudgetStatus.EXCEEDED
    assert ev_fail.projectile_cap_status is BudgetStatus.EXCEEDED
    assert ev_fail.d6_fallback_required is True
    assert ev_fail.recommended_owner is ScopeOwner.WEB_WITH_STREAMING
    actions = {r.action for r in ev_fail.degradation_recommendations}
    assert DegradationAction.CAP_CONCURRENT_PROJECTILES in actions
    assert DegradationAction.QUANTIZE_AND_AOI_POSE_STREAM in actions
    assert DegradationAction.REDUCE_UNIT_COMPLEXITY_OR_COUNT in actions
    assert DegradationAction.ENABLE_SLEEP_AND_SIMPLIFY_COLLIDERS in actions
    assert DegradationAction.SLOW_PLAYBACK_WITH_RTF_DISPLAY in actions

    # 3. Loaded measurement with require_idle_for_pass=True yields UNDETERMINED (honest V1 gate)
    loaded_snap = HostLoadSnapshot(
        cores_logical=4, load_1m=12.0, load_5m=10.0, load_15m=8.0, is_idle=False
    )
    loaded_meas = m_8v8_16.model_copy(
        update={
            "host_load_before": loaded_snap,
            "host_load_after": loaded_snap,
            "is_idle_measurement": False,
            "source_badge": "estimate",
        }
    )
    idle_required_budget = generous.model_copy(update={"require_idle_for_pass": True})
    ev_loaded = idle_required_budget.evaluate_scenario(loaded_meas)
    assert ev_loaded.rtf_status is BudgetStatus.UNDETERMINED
    assert ev_loaded.step_time_status is BudgetStatus.UNDETERMINED
    assert ev_loaded.overall_status is BudgetStatus.UNDETERMINED


def test_cb12_substep_overhead_and_non_earth_planets_use_load_body():
    """Verify real MuJoCo runs on Mars/Moon load gravity from data/bodies and 16x substeps increase cost."""
    spec_mars = MultiUnitScenarioSpec(
        scenario_id="cb12_2v2_mars",
        units_per_side=2,
        concurrent_projectiles=4,
        planet="mars",
        steps_target=30,
        seed=0,
        repeats=2,
    )
    xml_mars, u_bodies, p_bodies, welds, _ = build_multi_unit_mjcf(spec_mars)
    mars_g = -float(load_body("mars").gravity.value)
    assert f'gravity="0 0 {mars_g:.8f}"' in xml_mars
    assert u_bodies == 4 * DEFAULT_PARTS_PER_UNIT
    assert p_bodies == 4
    assert welds == 4

    meas_mars = run_multi_unit_scenario(spec_mars)
    assert meas_mars.all_finite is True
    assert meas_mars.deterministic_match is True
    assert meas_mars.platform.compute.substeps_per_tick == 1

    # 16x substeps on same formation increases step time and records substeps_per_tick=16 in PlatformTag
    spec_sub16 = spec_mars.model_copy(
        update={"scenario_id": "cb12_2v2_mars_sub16", "substeps_per_tick": 16}
    )
    meas_sub16 = run_multi_unit_scenario(spec_sub16)
    assert meas_sub16.all_finite is True
    assert meas_sub16.deterministic_match is True
    assert meas_sub16.platform.compute.substeps_per_tick == 16
    assert meas_sub16.step_mean_ms_median > meas_mars.step_mean_ms_median


def test_cb12_validation_guards_reject_invalid_specs_and_budgets():
    with pytest.raises(ValidationError):
        MultiUnitScenarioSpec(scenario_id="bad_planet", units_per_side=2, planet="jupiter")
    with pytest.raises(ValidationError):
        MultiUnitScenarioSpec(scenario_id="bad_parts", units_per_side=2, parts_per_unit=1)
    with pytest.raises(ValidationError):
        MultiUnitScenarioSpec(
            scenario_id="bad_welds", units_per_side=2, parts_per_unit=3, welds_per_unit=3
        )
    with pytest.raises(ValidationError):
        MultiUnitCombatBudget(max_step_mean_ms=5.0, max_step_p95_ms=2.0)

    specs = default_multi_unit_scenarios(formations=(2, 4, 8), projectile_counts=(0, 8, 32))
    assert len(specs) == 9
    assert [s.formation_label for s in specs[:3]] == ["2v2", "2v2", "2v2"]


def test_cb12_research_report_exists_with_mandatory_safety_and_honesty_labels():
    report_path = REPO_ROOT / "docs" / "research" / "cb12-multi-unit-budget.md"
    assert report_path.is_file(), f"missing CB-12 research report at {report_path}"
    text = report_path.read_text(encoding="utf-8")
    assert GAME_PHYSICS_SAFETY_LABEL in text
    assert SIMPLIFIED_MODEL_LABEL in text
    assert "2v2" in text and "4v4" in text and "8v8" in text
    assert "PlatformTag" in text or "플랫폼 태그" in text
    assert "M-05" in text and "engine.md" in text
