"""FL-05: Water-environment Monte Carlo verdict, fluid sensitivity, L0 hydrostatics precheck, and demo fixtures.

Run with:
    uv run pytest packages/judge/tests/test_water_verdict.py -q
    uv run pytest packages/judge -q -k fluid
    uv run pytest packages/judge -q -k water

Every verdict and sensitivity report here runs real MuJoCo simulations (`WaterRun` of kind
`verdict_sample`, keeping MuJoCo's built-in global `opt.density`/`opt.viscosity` off and stepping
FL-03a buoyancy + FL-03b water drag + FL-03c added mass in the FL-01 fixed order).

Covers:
1. L0 hydrostatics precheck integration (`grade="L0"`, `is_verdict=False`, floats/sinks/capsize warnings).
2. Explicit fluid approximation labels (`BUOYANCY_LABEL`, `WATER_DRAG_LABEL`, `ADDED_MASS_LABEL`) and
   out-of-model disclosures (`WATER_OUT_OF_SCOPE`: waves, wave-making resistance, lift, sloshing, cavitation,
   surface tension), plus validation failure if labels are omitted.
3. Fluid assumptions (`fluid_liquid_density`, `fluid_drag_scale`, `fluid_added_mass_scale`) with V5 badges
   and sources, sampled per-row from independent deterministic streams (`derive_seed`), seed-fixed exact
   reproduction (`compare_verdicts` -> `MATCH`), and trajectory-hash determinism.
4. Drag-scale distribution widening demonstrably changing `p_success` (FL-05a DoD).
5. One-at-a-time sensitivity ranking (`run_water_sensitivity`) ranking fluid assumptions (`fluid_drag_scale`,
   `fluid_added_mass_scale`, `fluid_liquid_density`) alongside project/planet assumptions with real
   q05/q95 counterfactual flips.
6. Added-mass toggle (`added_mass_enabled=False`) omitting `ADDED_MASS_LABEL`, fixing `fluid_added_mass_scale`,
   and increasing craft displacement vs `added_mass_enabled=True`.
7. Demo fixtures on Earth water basins (`build_floating_box_demo` in freshwater, `build_floating_craft_demo`
   in seawater & freshwater) passing real MuJoCo verdicts and sinking-hull negative control.
"""

from __future__ import annotations

import math

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    Project,
    RunKind,
    load_body,
    load_liquid,
)
from kinetra_engine.fluid.added_mass import ADDED_MASS_LABEL
from kinetra_engine.fluid.buoyancy import BUOYANCY_LABEL, WaterColumn
from kinetra_engine.fluid.hydrostatics import HYDROSTATICS_GRADE, HYDROSTATICS_LABEL, WARNING_SINKS
from kinetra_engine.fluid.water_drag import WATER_DRAG_LABEL
from kinetra_judge import (
    Goal,
    Status,
    VerdictComparison,
    compare_verdicts,
    evaluate_goal,
)
from kinetra_judge.water_verdict import (
    FLUID_ADDED_MASS_SCALE_KEY,
    FLUID_DRAG_SCALE_KEY,
    FLUID_LIQUID_DENSITY_KEY,
    WATER_FLUID_APPROXIMATION_LABEL,
    WATER_HYDROSTATICS_PRECHECK_LABEL,
    WATER_OUT_OF_MODEL_LABEL,
    WATER_OUT_OF_SCOPE,
    WaterRun,
    WaterVerdictConfig,
    WaterVerdictReport,
    build_earth_water_basin,
    build_floating_box_demo,
    build_floating_craft_demo,
    build_water_assumption_table,
    fluid_model_labels,
    run_water_sensitivity,
    run_water_verdict,
    water_verdict_assumptions,
)

SEED = 17


# ---------------------------------------------------------------------------
# 1. Fluid assumptions, V5 provenance, and explicit approximation labels
# ---------------------------------------------------------------------------


def test_fluid_assumptions_carry_v5_badges_and_reference_liquid_density():
    """Liquid density is read from `load_liquid` (`cite` badge); drag & added-mass scales carry `estimate` badges."""
    basin = build_earth_water_basin(liquid_id="seawater")
    seawater = load_liquid("seawater")
    assert basin.density == seawater.density.value

    rows = water_verdict_assumptions([basin], config=WaterVerdictConfig())
    by_key = {r.key: r for r in rows}
    assert set(by_key) == {
        FLUID_LIQUID_DENSITY_KEY,
        FLUID_DRAG_SCALE_KEY,
        FLUID_ADDED_MASS_SCALE_KEY,
    }

    rho_row = by_key[FLUID_LIQUID_DENSITY_KEY]
    assert rho_row.value.value == seawater.density.value
    assert rho_row.value.badge is Badge.CITE
    assert rho_row.distribution.kind == "uniform"
    assert rho_row.distribution.badge is Badge.ESTIMATE
    assert rho_row.distribution.low < rho_row.value.value < rho_row.distribution.high

    drag_row = by_key[FLUID_DRAG_SCALE_KEY]
    assert drag_row.value.value == 1.0
    assert drag_row.value.badge is Badge.ESTIMATE
    assert drag_row.distribution.kind == "uniform"
    assert drag_row.distribution.low == pytest.approx(0.75)
    assert drag_row.distribution.high == pytest.approx(1.25)

    am_row = by_key[FLUID_ADDED_MASS_SCALE_KEY]
    assert am_row.value.value == 1.0
    assert am_row.value.badge is Badge.ESTIMATE
    assert am_row.distribution.kind == "uniform"

    # Custom user-declared liquid gets `declared` badge
    custom = WaterColumn(
        id="custom-brine",
        liquid_id="brine",
        density=seawater.density.value * 1.15,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=10.0,
        width=10.0,
        surface_elevation=1.0,
        depth=1.0,
    )
    custom_rows = {r.key: r for r in water_verdict_assumptions([custom])}
    assert custom_rows[FLUID_LIQUID_DENSITY_KEY].value.badge is Badge.DECLARED

    # Empty waters produces no fluid rows or labels
    assert water_verdict_assumptions([]) == ()
    assert fluid_model_labels([]) == ()


def test_fluid_labels_and_water_verdict_report_refuse_missing_disclosures():
    """Approximation labels and L0 precheck cannot be silently dropped from a `WaterVerdictReport`."""
    basin = build_earth_water_basin(liquid_id="freshwater")
    labels_on = fluid_model_labels([basin], added_mass_enabled=True)
    assert labels_on == (BUOYANCY_LABEL, WATER_DRAG_LABEL, ADDED_MASS_LABEL)

    labels_off = fluid_model_labels([basin], added_mass_enabled=False)
    assert labels_off == (BUOYANCY_LABEL, WATER_DRAG_LABEL)
    assert ADDED_MASS_LABEL not in labels_off

    # Real 1-sample verdict on floating box demo
    box = build_floating_box_demo(duration_s=1.0)
    report = run_water_verdict(
        box.project,
        box.goal,
        box.waters,
        n=1,
        seed=SEED,
        duration_s=1.0,
        project_id="box-label-check",
        revision=0,
    )
    assert BUOYANCY_LABEL in report.fluid_labels
    assert WATER_DRAG_LABEL in report.fluid_labels
    assert ADDED_MASS_LABEL in report.fluid_labels
    assert BUOYANCY_LABEL in report.verdict.model_labels
    assert WATER_DRAG_LABEL in report.verdict.model_labels
    assert ADDED_MASS_LABEL in report.verdict.model_labels
    assert WATER_FLUID_APPROXIMATION_LABEL in report.labels
    assert WATER_HYDROSTATICS_PRECHECK_LABEL in report.labels
    assert WATER_OUT_OF_MODEL_LABEL in report.labels
    for excluded in ("파도 하중", "조파 저항", "슬로싱", "공동"):
        assert excluded in report.out_of_scope
        assert excluded in WATER_OUT_OF_MODEL_LABEL

    # Attempting to construct a WaterVerdictReport with stripped fluid labels or missing hydrostatics fails
    dumped = report.model_dump()
    with pytest.raises(ValidationError, match="BUOYANCY_LABEL"):
        WaterVerdictReport.model_validate({**dumped, "fluid_labels": (WATER_DRAG_LABEL, ADDED_MASS_LABEL)})
    with pytest.raises(ValidationError, match="hydrostatics"):
        WaterVerdictReport.model_validate({**dumped, "hydrostatics": None})
    with pytest.raises(ValidationError, match="out_of_scope"):
        WaterVerdictReport.model_validate({**dumped, "out_of_scope": ()})


# ---------------------------------------------------------------------------
# 2. WaterRun physics: buoyancy + water drag + added mass + determinism
# ---------------------------------------------------------------------------


def test_water_run_deterministic_hash_and_added_mass_reduces_forward_travel():
    """Repeated `WaterRun` calls yield identical trajectory hashes, and enabling added mass slows acceleration."""
    craft = build_floating_craft_demo(duration_s=1.2, target_x_m=0.4)

    def _run_once(*, added_mass_enabled: bool, drag_scale: float = 1.0):
        run = WaterRun(
            craft.project,
            craft.waters,
            run_id=f"det-{added_mass_enabled}-{drag_scale}",
            project_id="det",
            revision=0,
            duration_s=1.2,
            seed=SEED,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=50,
            added_mass_enabled=added_mass_enabled,
            assumption_values={FLUID_DRAG_SCALE_KEY: drag_scale},
        )
        # Verify MuJoCo built-in medium is strictly disabled (FL-01)
        assert float(run.compiled.model.opt.density) == 0.0
        assert float(run.compiled.model.opt.viscosity) == 0.0
        stream = list(run)
        return run.started, stream[:-1], stream[-1]

    s1, f1, e1 = _run_once(added_mass_enabled=True)
    s2, f2, e2 = _run_once(added_mass_enabled=True)
    assert e1.end.reason == "completed"
    assert e1.end.trajectory is not None and e2.end.trajectory is not None
    assert e1.end.trajectory.hash == e2.end.trajectory.hash
    assert ADDED_MASS_LABEL in s1.model_labels

    # Disabling added mass drops ADDED_MASS_LABEL and lets the craft accelerate farther
    s_no_am, f_no_am, e_no_am = _run_once(added_mass_enabled=False)
    assert e_no_am.end.reason == "completed"
    assert ADDED_MASS_LABEL not in s_no_am.model_labels
    assert BUOYANCY_LABEL in s_no_am.model_labels
    assert WATER_DRAG_LABEL in s_no_am.model_labels
    x_with_am = f1[-1].poses[0].position.x
    x_no_am = f_no_am[-1].poses[0].position.x
    assert x_no_am > x_with_am > 0.0

    # Higher drag scale reduces forward displacement monotonically
    _, f_hi_drag, _ = _run_once(added_mass_enabled=True, drag_scale=1.5)
    _, f_lo_drag, _ = _run_once(added_mass_enabled=True, drag_scale=0.5)
    assert f_lo_drag[-1].poses[0].position.x > x_with_am > f_hi_drag[-1].poses[0].position.x


# ---------------------------------------------------------------------------
# 3. Demo fixtures: floating box & floating craft on Earth water basins (FL-05b)
# ---------------------------------------------------------------------------


def test_water_fixtures_floating_box_and_craft_pass_verdicts_and_hydrostatics():
    """Both FL-05b fixtures (floating box + propelled small craft) pass L0 hydrostatics and MC verdict."""
    # (a) Floating box on Earth freshwater basin
    box = build_floating_box_demo(liquid_id="freshwater", duration_s=1.5)
    box_before = box.project.model_dump(mode="json")
    box_report = run_water_verdict(
        box.project,
        box.goal,
        box.waters,
        n=3,
        seed=SEED,
        duration_s=box.duration_s,
        project_id="fixture-floating-box",
        revision=0,
    )
    assert box.project.model_dump(mode="json") == box_before  # never mutates project
    assert box_report.hydrostatics is not None
    assert box_report.hydrostatics.grade == HYDROSTATICS_GRADE
    assert box_report.hydrostatics.is_verdict is False
    assert box_report.hydrostatics.floats is True
    assert box_report.hydrostatics.initially_stable is True
    assert box_report.hydrostatics.gm_min > 0.0
    assert box_report.hydrostatics.liquid_id == "freshwater"
    assert box_report.hydrostatics.liquid_density == load_liquid("freshwater").density.value
    assert box_report.verdict.badge == "sim"
    assert box_report.verdict.n_samples == 3
    assert box_report.verdict.p_success == 1.0
    assert box_report.verdict.ci_low is not None and box_report.verdict.ci_high == 1.0

    # (b) Propelled small floating craft on Earth seawater basin
    craft = build_floating_craft_demo(liquid_id="seawater", duration_s=2.5, target_x_m=1.0)
    craft_report = run_water_verdict(
        craft.project,
        craft.goal,
        craft.waters,
        n=3,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="fixture-floating-craft",
        revision=0,
    )
    assert craft_report.hydrostatics is not None
    assert craft_report.hydrostatics.floats is True
    assert craft_report.hydrostatics.initially_stable is True
    assert craft_report.hydrostatics.gm_min > 0.0
    assert craft_report.hydrostatics.liquid_id == "seawater"
    assert craft_report.hydrostatics.liquid_density == load_liquid("seawater").density.value
    assert craft_report.verdict.p_success == 1.0
    assert set(craft_report.verdict.sampled) == {
        "ground_friction",
        FLUID_LIQUID_DENSITY_KEY,
        FLUID_DRAG_SCALE_KEY,
        FLUID_ADDED_MASS_SCALE_KEY,
    }


def test_water_verdict_heavy_hull_emits_l0_sinking_warning_and_fails_surface_goal():
    """A hull denser than water gets an L0 '가라앉음' warning and fails the floating-surface goal (p_success == 0)."""
    heavy = build_floating_box_demo(liquid_id="freshwater", hull_density_ratio=1.35, duration_s=1.0)
    report = run_water_verdict(
        heavy.project,
        heavy.goal,
        heavy.waters,
        n=2,
        seed=SEED,
        duration_s=1.0,
        project_id="heavy-sinker",
        revision=0,
    )
    assert report.hydrostatics is not None
    assert report.hydrostatics.is_verdict is False
    assert report.hydrostatics.floats is False
    assert report.hydrostatics.status == "sinks"
    assert "sinks" in report.hydrostatics.warning_codes
    assert WARNING_SINKS in report.hydrostatics.warning_headlines
    assert report.verdict.n_met == 0 and report.verdict.n_failed == 2
    assert report.verdict.p_success == 0.0


# ---------------------------------------------------------------------------
# 4. FL-05a DoD: seed reproduction, widening drag spread changes p_success,
#    and fluid assumptions appear in OAT sensitivity ranking
# ---------------------------------------------------------------------------


def test_fluid_assumptions_seed_reproducible_and_wider_drag_spread_changes_p_success():
    """FL-05a DoD: fixed-seed reproduction matches bit-for-bit, and widening `fluid_drag_scale` changes `p_success`."""
    # Threshold placed just below nominal displacement (~1.13 m at t=2.5 s) so narrow spread passes all samples
    # while wide drag spread causes high-drag draws to fall short of the waypoint.
    craft = build_floating_craft_demo(liquid_id="seawater", duration_s=2.5, target_x_m=1.10, thrust_n=220.0)

    narrow_cfg = WaterVerdictConfig(
        liquid_density_rel_spread=0.0,
        drag_scale_rel_spread=0.05,
        added_mass_scale_rel_spread=0.0,
    )
    wide_cfg = WaterVerdictConfig(
        liquid_density_rel_spread=0.0,
        drag_scale_rel_spread=0.50,
        added_mass_scale_rel_spread=0.0,
    )

    rep_narrow_a = run_water_verdict(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="drag-spread",
        revision=0,
        config=narrow_cfg,
    )
    rep_narrow_b = run_water_verdict(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="drag-spread",
        revision=0,
        config=narrow_cfg,
    )
    # Exact seed reproduction
    cmp = compare_verdicts(rep_narrow_a.verdict, rep_narrow_b.verdict)
    assert cmp.status is VerdictComparison.MATCH
    assert rep_narrow_a.verdict.p_success == 1.0
    assert FLUID_DRAG_SCALE_KEY in rep_narrow_a.verdict.sampled

    rep_wide = run_water_verdict(
        craft.project,
        craft.goal,
        craft.waters,
        n=5,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="drag-spread",
        revision=0,
        config=wide_cfg,
    )
    # Widening the drag coefficient spread causes some samples to miss the waypoint, lowering p_success
    assert rep_wide.verdict.p_success is not None
    assert rep_wide.verdict.p_success < rep_narrow_a.verdict.p_success
    assert rep_wide.verdict.n_failed > 0
    assert rep_wide.verdict.assumptions_hash != rep_narrow_a.verdict.assumptions_hash


def test_fluid_assumptions_appear_in_sensitivity_ranking_with_real_flips():
    """FL-05a DoD: fluid assumptions (`fluid_drag_scale`, `fluid_added_mass_scale`, `fluid_liquid_density`)
    appear in the OAT sensitivity ranking and fluid drag/added-mass flip the craft verdict."""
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
    report = run_water_sensitivity(
        craft.project,
        craft.goal,
        craft.waters,
        n=3,
        seed=SEED,
        duration_s=craft.duration_s,
        project_id="craft-sensitivity",
        revision=0,
        config=cfg,
    )

    sens = report.sensitivity
    assert sens.badge == "sim"
    assert report.hydrostatics is not None and report.hydrostatics.is_verdict is False
    assert BUOYANCY_LABEL in report.fluid_labels
    assert WATER_DRAG_LABEL in report.fluid_labels
    assert ADDED_MASS_LABEL in report.fluid_labels

    ranked_keys = [row.assumption_key for row in sens.rows]
    # Every active fluid assumption and the bound thruster spec are ranked
    assert FLUID_DRAG_SCALE_KEY in ranked_keys
    assert FLUID_ADDED_MASS_SCALE_KEY in ranked_keys
    assert FLUID_LIQUID_DENSITY_KEY in ranked_keys
    assert "craft_rated_thrust" in ranked_keys
    assert "ground_friction" in ranked_keys

    by_key = {row.assumption_key: row for row in sens.rows}
    # Higher drag or higher added mass slows the craft: q05 meets more, q95 meets fewer -> negative effect
    drag_row = by_key[FLUID_DRAG_SCALE_KEY]
    assert drag_row.effect is not None and drag_row.effect < 0.0
    assert drag_row.flips_verdict is True
    assert drag_row.low.p_success == 1.0 and drag_row.high.p_success == 0.0

    am_row = by_key[FLUID_ADDED_MASS_SCALE_KEY]
    assert am_row.effect is not None and am_row.effect < 0.0
    assert am_row.low.p_success is not None and am_row.high.p_success is not None
    assert am_row.low.p_success > am_row.high.p_success

    # Higher thrust helps the craft: positive effect
    thrust_row = by_key["craft_rated_thrust"]
    assert thrust_row.effect is not None and thrust_row.effect > 0.0

    # Dominant flip assumption is identified and is one of the high-impact physical inputs
    assert sens.dominant_flip_assumption in {
        FLUID_ADDED_MASS_SCALE_KEY,
        FLUID_DRAG_SCALE_KEY,
        "craft_rated_thrust",
    }
    # Every rank is consecutive and sorted by |effect| descending
    assert [r.rank for r in sens.rows] == list(range(1, len(sens.rows) + 1))
    effects = [abs(r.effect or 0.0) for r in sens.rows]
    assert effects == sorted(effects, reverse=True)


def test_water_verdict_config_validation_rejects_invalid_spreads_and_modes():
    """Invalid uncertainty spreads, modes, or timesteps fail fast."""
    with pytest.raises(ValueError, match="drag_scale_rel_spread"):
        WaterVerdictConfig(drag_scale_rel_spread=-0.1)
    with pytest.raises(ValueError, match="drag_scale_rel_spread"):
        WaterVerdictConfig(drag_scale_rel_spread=1.0)
    with pytest.raises(ValueError, match="added_mass_mode"):
        WaterVerdictConfig(added_mass_mode="invalid")  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="timestep_s"):
        WaterVerdictConfig(timestep_s=0.0)
