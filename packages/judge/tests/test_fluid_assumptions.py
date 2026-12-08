"""FL-05a tests: Fluid assumption Monte Carlo sampling, provenance, and sensitivity ranking.

Run with:
    uv run pytest packages/judge/tests/test_fluid_assumptions.py -q
    uv run pytest packages/judge -q -k fluid_assumptions

Covers issue #302 DoD:
1. Liquid density (`fluid_liquid_density`), hydrodynamic drag scale (`fluid_drag_scale`),
   and added-mass scale (`fluid_added_mass_scale`) enter the `VerdictAssumptionTable` as
   distributions with V5 `Badge` and `Source` provenance and are shaken by Monte Carlo.
2. Independent deterministic per-key RNG streams (`derive_seed(seed, "assumption", key)`)
   reproduce samples and verdicts bit-for-bit (`compare_verdicts` -> `MATCH`) and isolate
   each row from adding/removing sibling rows.
3. Widening the drag-scale distribution demonstrably changes `p_success` on a real MuJoCo
   floating-craft verdict (both via `WaterVerdictConfig` and via `FluidDistributionSpec`).
4. Fluid assumptions appear in the J-03 OAT q05/q95 sensitivity ranking (`FluidSensitivityPlan`
   + `run_fluid_sensitivity`), with real MuJoCo verdict flips and honest disclosure of out-of-scope
   phenomena (S3 particle fluids, waves).
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Assumption,
    AssumptionTable,
    Badge,
    Confidence,
    FixedDistribution,
    NormalDistribution,
    Quantity,
    Source,
    UniformDistribution,
    Unit,
    load_liquid,
)
from kinetra_engine.fluid.added_mass import ADDED_MASS_LABEL
from kinetra_engine.fluid.buoyancy import BUOYANCY_LABEL, WaterColumn
from kinetra_engine.fluid.water_drag import WATER_DRAG_LABEL
from kinetra_judge import (
    VerdictComparison,
    compare_verdicts,
)
from kinetra_judge.fluid_assumptions import (
    FLUID_ADDED_MASS_SCALE_KEY,
    FLUID_ASSUMPTION_KEYS,
    FLUID_ASSUMPTION_ORDER,
    FLUID_DRAG_SCALE_KEY,
    FLUID_LIQUID_DENSITY_KEY,
    FLUID_SAMPLER_OUT_OF_SCOPE,
    FLUID_SENSITIVITY_QUANTILES,
    FluidAssumptionSampler,
    FluidDistributionSpec,
    FluidSensitivityPlan,
    build_fluid_assumption_table,
    extract_fluid_ranking,
    fluid_assumption_rows,
    run_fluid_monte_carlo,
    run_fluid_sensitivity,
)
from kinetra_judge.mc import derive_seed, sample_assumptions
from kinetra_judge.water_verdict import (
    WaterVerdictConfig,
    build_earth_water_basin,
    build_floating_box_demo,
    build_floating_craft_demo,
)

SEED = 23

_TEST_SRC = Source(
    ref="FL-05a unit test fluid distribution fixture; accessed 2026-12-09",
    locator="packages/judge/tests/test_fluid_assumptions.py",
)


# ---------------------------------------------------------------------------
# 1. AssumptionTable integration & V5 provenance
# ---------------------------------------------------------------------------


def test_fluid_assumptions_enter_table_as_distributions_with_v5_provenance():
    """Liquid density, drag scale, and added-mass scale enter the assumption table with V5 badges & sources."""
    craft = build_floating_craft_demo(liquid_id="seawater", duration_s=1.5)
    seawater = load_liquid("seawater")

    table = build_fluid_assumption_table(craft.project, craft.waters)
    by_key = {row.key: row for row in table.rows}

    assert set(FLUID_ASSUMPTION_ORDER) <= set(by_key)
    assert set(FLUID_ASSUMPTION_ORDER) == FLUID_ASSUMPTION_KEYS

    rho = by_key[FLUID_LIQUID_DENSITY_KEY]
    assert rho.value.value == seawater.density.value
    assert rho.value.unit is Unit.KG_PER_M3
    assert rho.value.badge is Badge.CITE
    assert rho.distribution.kind == "uniform"
    assert rho.distribution.badge is Badge.ESTIMATE
    assert rho.distribution.low < rho.value.value < rho.distribution.high

    drag = by_key[FLUID_DRAG_SCALE_KEY]
    assert drag.value.value == 1.0
    assert drag.value.unit is Unit.ONE
    assert drag.value.badge is Badge.ESTIMATE
    assert drag.distribution.kind == "uniform"
    assert drag.distribution.low < 1.0 < drag.distribution.high

    am = by_key[FLUID_ADDED_MASS_SCALE_KEY]
    assert am.value.value == 1.0
    assert am.value.unit is Unit.ONE
    assert am.value.badge is Badge.ESTIMATE
    assert am.distribution.kind == "uniform"
    assert am.distribution.low < 1.0 < am.distribution.high

    # Explicit NormalDistribution override preserves V5 provenance and validates support
    spec = FluidDistributionSpec(
        liquid_density=NormalDistribution(
            kind="normal",
            mean=seawater.density.value,
            std=seawater.density.value * 0.01,
            clip_low=seawater.density.value * 0.95,
            clip_high=seawater.density.value * 1.05,
            badge=Badge.ESTIMATE,
            source=_TEST_SRC,
        ),
        drag_scale=UniformDistribution(
            kind="uniform",
            low=0.6,
            high=1.4,
            badge=Badge.ESTIMATE,
            source=_TEST_SRC,
        ),
        added_mass_scale=FixedDistribution(kind="fixed"),
    )
    project_snapshot = craft.project.model_dump(mode="json")
    custom_table = build_fluid_assumption_table(craft.project, craft.waters, distributions=spec)
    assert craft.project.model_dump(mode="json") == project_snapshot  # project never mutated
    assert custom_table.row(FLUID_LIQUID_DENSITY_KEY).distribution.kind == "normal"
    assert custom_table.row(FLUID_DRAG_SCALE_KEY).distribution.low == pytest.approx(0.6)
    assert custom_table.row(FLUID_DRAG_SCALE_KEY).distribution.high == pytest.approx(1.4)
    assert custom_table.row(FLUID_ADDED_MASS_SCALE_KEY).distribution.kind == "fixed"


def test_fluid_assumptions_distribution_spec_rejects_nonphysical_bounds():
    """Negative drag/added-mass or non-positive liquid density distributions fail validation fast."""
    with pytest.raises(ValidationError, match="liquid_density"):
        FluidDistributionSpec(
            liquid_density=UniformDistribution(
                kind="uniform", low=0.0, high=10.0, badge=Badge.ESTIMATE, source=_TEST_SRC
            )
        )
    with pytest.raises(ValidationError, match="drag_scale"):
        FluidDistributionSpec(
            drag_scale=UniformDistribution(
                kind="uniform", low=-0.2, high=1.2, badge=Badge.ESTIMATE, source=_TEST_SRC
            )
        )
    with pytest.raises(ValidationError, match="added_mass_scale"):
        FluidDistributionSpec(
            added_mass_scale=NormalDistribution(
                kind="normal", mean=-0.1, std=0.1, badge=Badge.ESTIMATE, source=_TEST_SRC
            )
        )


def test_fluid_assumptions_custom_declared_liquid_keeps_declared_badge():
    """Custom liquids not in `data/liquids/*.json` carry `Badge.DECLARED`, never `Badge.CITE`."""
    fw = load_liquid("freshwater")
    custom = WaterColumn(
        id="user-tank",
        liquid_id="glycol-mix",
        density=fw.density.value * 1.08,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=10.0,
        width=10.0,
        surface_elevation=1.0,
        depth=1.0,
    )
    rows = {r.key: r for r in fluid_assumption_rows([custom])}
    assert rows[FLUID_LIQUID_DENSITY_KEY].value.badge is Badge.DECLARED
    assert rows[FLUID_LIQUID_DENSITY_KEY].value.value == pytest.approx(fw.density.value * 1.08)
    assert fluid_assumption_rows([]) == ()


# ---------------------------------------------------------------------------
# 2. Deterministic per-sample RNG streams & stream isolation
# ---------------------------------------------------------------------------


def test_fluid_assumptions_sampler_deterministic_per_key_rng_and_stream_isolation():
    """Sampler matches `sample_assumptions` bit-for-bit, reproduces under fixed seed, and isolates per-key streams."""
    craft = build_floating_craft_demo(liquid_id="freshwater", duration_s=1.5)
    sampler = FluidAssumptionSampler.from_project(craft.project, craft.waters)

    batch_a = sampler.sample_batch(n=8, seed=SEED)
    batch_b = sampler.sample_batch(n=8, seed=SEED)
    batch_other_seed = sampler.sample_batch(n=8, seed=SEED + 1)

    assert batch_a == batch_b
    assert batch_a.by_key != batch_other_seed.by_key
    assert set(batch_a.random_fluid_keys) == FLUID_ASSUMPTION_KEYS
    assert batch_a.fixed_fluid_keys == ()

    # Bit-for-bit agreement with core MC `sample_assumptions` and `derive_seed`
    expected_draws = sample_assumptions(sampler.rows, n=8, seed=SEED)
    assert batch_a.by_key == expected_draws
    for key in FLUID_ASSUMPTION_ORDER:
        assert sampler.stream_seed(SEED, key) == derive_seed(SEED, "assumption", key)
        assert sampler.sample_key(key, n=8, seed=SEED) == expected_draws[key]
        assert batch_a.samples[0].stream_seeds[key] == derive_seed(SEED, "assumption", key)

    # Adding an unrelated assumption row MUST NOT shift any fluid key's sampled values
    extra_row = Assumption(
        key="extra_unrelated_knob",
        label="무관한 테스트 가정",
        value=Quantity(value=2.0, unit=Unit.ONE, badge=Badge.ESTIMATE, source=_TEST_SRC),
        distribution=UniformDistribution(
            kind="uniform", low=1.0, high=3.0, badge=Badge.ESTIMATE, source=_TEST_SRC
        ),
        confidence=Confidence.LOW,
    )
    extended_sampler = FluidAssumptionSampler(
        AssumptionTable(assumptions=sampler.fluid_rows + (extra_row,))
    )
    extended_batch = extended_sampler.sample_batch(n=8, seed=SEED)
    for key in FLUID_ASSUMPTION_ORDER:
        assert extended_batch.by_key[key] == batch_a.by_key[key]

    # Disabling added mass fixes `added_mass_scale == 0.0` and excludes it from `applied_fluid_keys`
    cfg_no_am = WaterVerdictConfig(added_mass_enabled=False)
    sampler_no_am = FluidAssumptionSampler.from_project(craft.project, craft.waters, config=cfg_no_am)
    batch_no_am = sampler_no_am.sample_batch(n=4, seed=SEED)
    assert FLUID_ADDED_MASS_SCALE_KEY in batch_no_am.fixed_fluid_keys
    assert FLUID_ADDED_MASS_SCALE_KEY not in sampler_no_am.applied_fluid_keys
    assert all(s.added_mass_scale == 0.0 for s in batch_no_am.samples)


# ---------------------------------------------------------------------------
# 3. FL-05a DoD: seed-fixed reproduction & widening drag spread changes p_success
# ---------------------------------------------------------------------------


def test_fluid_assumptions_seed_reproduction_and_widening_drag_changes_p_success():
    """Issue #302 DoD: fixed-seed reproduction matches bit-for-bit, and widening drag distribution changes p_success."""
    craft = build_floating_craft_demo(
        liquid_id="seawater",
        duration_s=2.5,
        target_x_m=1.10,
        thrust_n=220.0,
    )
    narrow_spec = FluidDistributionSpec(
        liquid_density=FixedDistribution(kind="fixed"),
        drag_scale=UniformDistribution(
            kind="uniform", low=0.95, high=1.05, badge=Badge.ESTIMATE, source=_TEST_SRC
        ),
        added_mass_scale=FixedDistribution(kind="fixed"),
    )
    wide_spec = FluidDistributionSpec(
        liquid_density=FixedDistribution(kind="fixed"),
        drag_scale=UniformDistribution(
            kind="uniform", low=0.50, high=1.50, badge=Badge.ESTIMATE, source=_TEST_SRC
        ),
        added_mass_scale=FixedDistribution(kind="fixed"),
    )

    rep_a = run_fluid_monte_carlo(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fl05a-drag-repro",
        revision=0,
        distributions=narrow_spec,
    )
    rep_b = run_fluid_monte_carlo(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fl05a-drag-repro",
        revision=0,
        distributions=narrow_spec,
    )

    # Exact bit-for-bit seed reproduction
    cmp = compare_verdicts(rep_a.verdict, rep_b.verdict)
    assert cmp.status is VerdictComparison.MATCH
    assert rep_a.verdict.sampled_values[FLUID_DRAG_SCALE_KEY] == rep_b.verdict.sampled_values[FLUID_DRAG_SCALE_KEY]
    assert rep_a.verdict.p_success == 1.0
    assert rep_a.verdict.n_met == 5 and rep_a.verdict.n_failed == 0

    # Widening drag-scale distribution causes high-drag draws to fall short, reducing p_success
    rep_wide = run_fluid_monte_carlo(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fl05a-drag-repro",
        revision=0,
        distributions=wide_spec,
    )
    assert rep_wide.verdict.p_success is not None
    assert rep_wide.verdict.p_success < rep_a.verdict.p_success
    assert rep_wide.verdict.n_failed > 0
    assert rep_wide.verdict.assumptions_hash != rep_a.verdict.assumptions_hash

    # Verify the actual sampled draws in the verdict match FluidAssumptionSampler bit-for-bit
    wide_sampler = FluidAssumptionSampler.from_project(
        craft.project, craft.waters, distributions=wide_spec
    )
    assert (
        rep_wide.verdict.sampled_values[FLUID_DRAG_SCALE_KEY]
        == wide_sampler.sample_key(FLUID_DRAG_SCALE_KEY, n=5, seed=SEED)
    )


def test_fluid_assumptions_all_three_parameters_shaken_in_mc_verdict():
    """Liquid density, drag scale, and added-mass scale are all sampled and recorded in `verdict.sampled_values`."""
    box = build_floating_box_demo(liquid_id="freshwater", duration_s=1.2)
    cfg = WaterVerdictConfig(
        liquid_density_rel_spread=0.03,
        drag_scale_rel_spread=0.25,
        added_mass_scale_rel_spread=0.20,
    )
    report = run_fluid_monte_carlo(
        box.project,
        box.goal,
        box.waters,
        n=4,
        seed=SEED,
        duration_s=box.duration_s,
        project_id="fl05a-three-params",
        revision=0,
        config=cfg,
    )
    assert FLUID_ASSUMPTION_KEYS <= set(report.verdict.sampled)
    assert report.verdict.not_applied == ()
    for key in FLUID_ASSUMPTION_ORDER:
        draws = report.verdict.sampled_values[key]
        assert len(draws) == 4
        assert len(set(draws)) > 1  # actually shaken across samples
    assert BUOYANCY_LABEL in report.verdict.model_labels
    assert WATER_DRAG_LABEL in report.verdict.model_labels
    assert ADDED_MASS_LABEL in report.verdict.model_labels


# ---------------------------------------------------------------------------
# 4. FL-05a DoD: FluidSensitivityPlan & fluid assumptions in sensitivity ranking
# ---------------------------------------------------------------------------


def test_fluid_assumptions_sensitivity_plan_and_ranking_include_fluid_rows():
    """Issue #302 DoD: `FluidSensitivityPlan` schedules q05/q95 pins and `run_fluid_sensitivity` ranks fluid rows."""
    craft = build_floating_craft_demo(
        liquid_id="seawater",
        duration_s=2.5,
        target_x_m=1.13,
        thrust_n=220.0,
        include_thrust_assumption=True,
    )
    cfg = WaterVerdictConfig(
        liquid_density_rel_spread=0.02,
        drag_scale_rel_spread=0.35,
        added_mass_scale_rel_spread=0.25,
    )

    # Plan check before running
    table = build_fluid_assumption_table(craft.project, craft.waters, config=cfg)
    pre_plan = FluidSensitivityPlan.from_table(table, seed=SEED, n_samples=3)
    assert pre_plan.quantiles == FLUID_SENSITIVITY_QUANTILES == (0.05, 0.95)
    assert set(pre_plan.fluid_keys) == FLUID_ASSUMPTION_KEYS
    assert "craft_rated_thrust" in pre_plan.non_fluid_keys
    assert "ground_friction" in pre_plan.non_fluid_keys
    assert pre_plan.total_verdict_runs == 1 + 2 * len(pre_plan.steps)
    assert pre_plan.total_sample_simulations == pre_plan.total_verdict_runs * 3
    for step in pre_plan.steps:
        assert step.q05_value < step.q95_value
        assert step.pinned_low_hash != pre_plan.baseline_assumptions_hash
        assert step.pinned_high_hash != pre_plan.baseline_assumptions_hash
        assert step.pinned_low_hash != step.pinned_high_hash

    # Execute real MuJoCo OAT sensitivity
    result = run_fluid_sensitivity(
        craft.project,
        craft.goal,
        craft.waters,
        n=3,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fl05a-sensitivity",
        revision=0,
        config=cfg,
    )

    assert result.plan.seed == SEED
    assert result.plan.n_samples == 3
    assert set(result.plan.fluid_keys) == FLUID_ASSUMPTION_KEYS
    assert result.ranking == extract_fluid_ranking(result.report)

    ranked_keys = [e.assumption_key for e in result.ranking]
    fluid_ranked_keys = [e.assumption_key for e in result.fluid_ranking]
    assert set(fluid_ranked_keys) == FLUID_ASSUMPTION_KEYS
    assert "craft_rated_thrust" in ranked_keys
    assert "ground_friction" in ranked_keys

    # Fluid drag scale flips the verdict (q05 passes, q95 fails -> negative effect)
    by_key = {e.assumption_key: e for e in result.ranking}
    drag_entry = by_key[FLUID_DRAG_SCALE_KEY]
    assert drag_entry.is_fluid is True
    assert drag_entry.effect is not None and drag_entry.effect < 0.0
    assert drag_entry.flips_verdict is True
    assert result.any_fluid_flips_verdict is True
    assert result.dominant_fluid_assumption in {FLUID_DRAG_SCALE_KEY, FLUID_ADDED_MASS_SCALE_KEY}

    # Global ranking is strictly sorted by |effect| descending with consecutive ranks
    assert [e.rank for e in result.ranking] == list(range(1, len(result.ranking) + 1))
    abs_effects = [e.abs_effect or 0.0 for e in result.ranking]
    assert abs_effects == sorted(abs_effects, reverse=True)

    # Honest FL-05a out-of-scope disclosures (S3 particle fluids & wave-sea verdicts)
    assert result.out_of_scope == FLUID_SAMPLER_OUT_OF_SCOPE
    assert "입자·격자 유체(S3) 결과의 판정 반영" in result.out_of_scope
    assert "파도가 있는 바다의 판정" in result.out_of_scope
    assert BUOYANCY_LABEL in result.labels
    assert WATER_DRAG_LABEL in result.labels
    assert ADDED_MASS_LABEL in result.labels

    # Re-running sensitivity with the same seed reproduces the exact ranking and baseline verdict
    result_repeat = run_fluid_sensitivity(
        craft.project,
        craft.goal,
        craft.waters,
        n=3,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fl05a-sensitivity",
        revision=0,
        config=cfg,
    )
    assert compare_verdicts(
        result.report.sensitivity.baseline,
        result_repeat.report.sensitivity.baseline,
    ).status is VerdictComparison.MATCH
    assert result.ranking == result_repeat.ranking


def test_fluid_assumptions_sensitivity_plan_respects_not_applied_and_fixed_rows():
    """Rows excluded from `applied_keys` stay in `not_applied_keys`; fixed rows stay in `fixed_keys`."""
    basin = build_earth_water_basin(liquid_id="freshwater")
    box = build_floating_box_demo(liquid_id="freshwater", duration_s=1.0)
    cfg = WaterVerdictConfig(
        liquid_density_rel_spread=0.0,  # fixed
        drag_scale_rel_spread=0.25,
        added_mass_scale_rel_spread=0.25,
    )
    table = build_fluid_assumption_table(box.project, [basin], config=cfg)
    plan = FluidSensitivityPlan.from_table(
        table,
        seed=SEED,
        n_samples=4,
        applied_keys={FLUID_DRAG_SCALE_KEY, "ground_friction"},
    )
    assert FLUID_LIQUID_DENSITY_KEY in plan.fixed_keys
    assert FLUID_ADDED_MASS_SCALE_KEY in plan.not_applied_keys
    assert plan.fluid_keys == (FLUID_DRAG_SCALE_KEY,)
    assert plan.non_fluid_keys == ("ground_friction",)
    assert plan.total_verdict_runs == 5
    assert plan.total_sample_simulations == 20
