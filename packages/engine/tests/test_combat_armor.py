"""CB-04d (#318): Game-level armor plate part, X-04a break threshold, static-load invariance, & safety line.

Verification command:
    uv run pytest packages/engine/tests/test_combat_armor.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q

Hand-calculated reference values (from `kinetra_core/material_catalog.json` printed strengths):
  - Aluminum 6061-T6 (`al6061-t6`): S_y = 276e6 Pa (TYPICAL), rho = 2700 kg/m^3
    * t = 0.005 m, support_span = 0.20 m -> A = 1.0e-3 m^2 -> P_crit = 276e6 * 1.0e-3 = 276 000 N
    * t = 0.010 m (2x), support_span = 0.20 m -> A = 2.0e-3 m^2 -> P_crit = 552 000 N (exactly 2x)
  - Structural steel ASTM A36 (`steel-a36`): S_y = 248.2e6 Pa (specified MINIMUM), rho = 7849 kg/m^3
    * t = 0.010 m, support_span = 0.30 m -> A = 3.0e-3 m^2 -> P_crit = 248.2e6 * 3.0e-3 = 744 600 N
    * t = 0.020 m (2x), support_span = 0.30 m -> A = 6.0e-3 m^2 -> P_crit = 1 489 200 N (exactly 2x)
  - POM Delrin 150 (`pom-delrin-150`): S_y = 72e6 Pa (TYPICAL), rho = 1420 kg/m^3
    * t = 0.002 m, support_span = 0.10 m -> A = 2.0e-4 m^2 -> P_crit = 72e6 * 2.0e-4 = 14 400 N
    * t = 0.004 m (2x), support_span = 0.10 m -> A = 4.0e-4 m^2 -> P_crit = 28 800 N (exactly 2x)
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BREAK_LOAD_WINDOW_KEY,
    MAX_TIMESTEP_S,
    Badge,
    BreakThreshold,
    Quantity,
    Source,
    Unit,
    load_material_catalog,
)
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    ExportDenialCode,
    ExportPolicy,
    ExportTarget,
    PartCategory,
    filter_exportable_parts,
    filter_project_exportable_parts,
    validate_catalog_part_policy,
)
from kinetra_engine.break_threshold import (
    SIMPLIFIED_MODEL_LABEL,
    LoadMode,
    StrengthBasis,
)
from kinetra_engine.pvp.armor import (
    ARMOR_EXPORT_POLICY,
    ARMOR_GAME_PHYSICS_LABEL,
    ARMOR_PART_CATEGORY,
    ARMOR_RULE_LABEL_KO,
    ARMOR_RULE_SHORT_LABEL_KO,
    ARMOR_SIMPLIFIED_MODEL_LABEL,
    ArmorPlateError,
    ArmorPlateSpec,
    ArmorSupportEdge,
    build_armor_assumption_table,
    build_armor_inspector_view,
    build_armor_plate_part_def,
    build_armor_verdict_assumption_table,
    build_mounted_armor_project,
    compare_armor_load,
    compute_armor_plate_threshold,
    evaluate_armor_export_eligibility,
    make_armor_plate_spec,
    simulate_armor_static_load,
    to_project_part_def,
    verify_mounted_armor_preview_run,
)

TEST_SRC = Source(ref="CB-04d test fixture: explicit declared value for armor plate verification")


def _force(value_n: float) -> Quantity:
    return Quantity(value=value_n, unit=Unit.N, badge=Badge.DECLARED, source=TEST_SRC)


# ---------------------------------------------------------------------------
# 1. DoD Item 1: Material x Thickness x Support Span via X-04a + Hand Calcs
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "material_id, thickness_m, span_m, expected_area_m2, expected_threshold_n, expected_basis",
    [
        ("al6061-t6", 0.005, 0.20, 1.0e-3, 276_000.0, StrengthBasis.TYPICAL),
        ("al6061-t6", 0.010, 0.20, 2.0e-3, 552_000.0, StrengthBasis.TYPICAL),
        ("steel-a36", 0.010, 0.30, 3.0e-3, 744_600.0, StrengthBasis.SPECIFIED_MINIMUM),
        ("steel-a36", 0.020, 0.30, 6.0e-3, 1_489_200.0, StrengthBasis.SPECIFIED_MINIMUM),
        ("pom-delrin-150", 0.002, 0.10, 2.0e-4, 14_400.0, StrengthBasis.TYPICAL),
        ("ti-6al-4v", 0.005, 0.10, 5.0e-4, 414_000.0, StrengthBasis.SPECIFIED_MINIMUM),
        ("cfrp-8552-as4-pw", 0.004, 0.10, 4.0e-4, 331_200.0, StrengthBasis.TYPICAL),
    ],
)
def test_armor_threshold_matches_hand_calculation_and_x04a(
    material_id: str,
    thickness_m: float,
    span_m: float,
    expected_area_m2: float,
    expected_threshold_n: float,
    expected_basis: StrengthBasis,
):
    """DoD 1: critical load [N] = material strength [Pa] x (thickness [m] x support span [m]) via X-04a."""
    spec = make_armor_plate_spec(
        material_id,
        length_m=0.40,
        width_m=span_m,
        thickness_m=thickness_m,
        support_span_m=span_m,
    )
    summary, crit, mprops = compute_armor_plate_threshold(spec)

    assert summary.section_area_m2 == pytest.approx(expected_area_m2, rel=1e-12)
    assert summary.threshold_n == pytest.approx(expected_threshold_n, rel=1e-12)
    assert crit.value == pytest.approx(expected_threshold_n, rel=1e-12)
    assert isinstance(summary.break_threshold, BreakThreshold)
    assert summary.break_threshold.unit is Unit.N
    assert summary.break_threshold.badge is Badge.ESTIMATE
    assert summary.strength_basis is expected_basis

    # Mass comes directly from catalog material density x box volume (no hardcoded densities)
    catalog_mat = load_material_catalog().get(material_id).material
    expected_volume = 0.40 * span_m * thickness_m
    expected_mass = catalog_mat.density.value * expected_volume
    assert mprops.volume.value == pytest.approx(expected_volume, rel=1e-12)
    assert summary.mass_kg == pytest.approx(expected_mass, rel=1e-12)
    assert summary.areal_mass_kg_per_m2 == pytest.approx(catalog_mat.density.value * thickness_m, rel=1e-12)


@pytest.mark.parametrize("material_id", ["al6061-t6", "steel-a36", "pom-delrin-150", "ti-6al-4v", "cfrp-8552-as4-pw"])
def test_armor_doubling_thickness_doubles_threshold_and_mass(material_id: str):
    """DoD 4: doubling thickness doubles the hand-calculated critical load and plate mass."""
    base_spec = make_armor_plate_spec(
        material_id,
        length_m=0.30,
        width_m=0.20,
        thickness_m=0.005,
        support_span_m=0.20,
    )
    double_spec = make_armor_plate_spec(
        material_id,
        length_m=0.30,
        width_m=0.20,
        thickness_m=0.010,
        support_span_m=0.20,
    )
    base_summary, _, _ = compute_armor_plate_threshold(base_spec)
    double_summary, _, _ = compute_armor_plate_threshold(double_spec)

    assert double_summary.section_area_m2 == pytest.approx(2.0 * base_summary.section_area_m2, rel=1e-12)
    assert double_summary.threshold_n == pytest.approx(2.0 * base_summary.threshold_n, rel=1e-12)
    assert double_summary.mass_kg == pytest.approx(2.0 * base_summary.mass_kg, rel=1e-12)
    assert double_summary.areal_mass_kg_per_m2 == pytest.approx(2.0 * base_summary.areal_mass_kg_per_m2, rel=1e-12)


def test_armor_support_edge_selection_and_shear_mode():
    """Support span can follow width, length, or explicit span; X-04a shear mode works for ductile metals and rejects CFRP."""
    spec_w = make_armor_plate_spec("steel-a36", length_m=0.50, width_m=0.25, thickness_m=0.010, support_edge=ArmorSupportEdge.WIDTH)
    spec_l = make_armor_plate_spec("steel-a36", length_m=0.50, width_m=0.25, thickness_m=0.010, support_edge=ArmorSupportEdge.LENGTH)
    sum_w, _, _ = compute_armor_plate_threshold(spec_w)
    sum_l, _, _ = compute_armor_plate_threshold(spec_l)
    assert sum_l.threshold_n == pytest.approx(2.0 * sum_w.threshold_n, rel=1e-12)

    # Single shear on ductile steel via X-04a: 0.577 * Sy * A
    shear_spec = make_armor_plate_spec("steel-a36", width_m=0.20, thickness_m=0.010, load_mode=LoadMode.SHEAR)
    shear_sum, _, _ = compute_armor_plate_threshold(shear_spec)
    assert shear_sum.threshold_n == pytest.approx(0.577 * 248.2e6 * 0.002, rel=1e-9)

    # CFRP has no yield point -> X-04a rejects shear mode honestly
    cfrp_shear = make_armor_plate_spec("cfrp-8552-as4-pw", width_m=0.20, thickness_m=0.004, load_mode=LoadMode.SHEAR)
    with pytest.raises(ArmorPlateError, match="X-04a"):
        compute_armor_plate_threshold(cfrp_shear)


# ---------------------------------------------------------------------------
# 2. DoD Item 2: Compare Force [N] Only — Refuse Impulse [N*s] & Energy [J]
# ---------------------------------------------------------------------------


def test_armor_load_comparison_accepts_force_and_rejects_impulse_and_energy():
    """DoD 2: threshold [N] is compared ONLY against load [N]; impulse [N*s] and kinetic energy [J] are refused."""
    spec = make_armor_plate_spec("pom-delrin-150", length_m=0.20, width_m=0.10, thickness_m=0.002)
    summary, _, _ = compute_armor_plate_threshold(spec)
    assert summary.threshold_n == pytest.approx(14_400.0, rel=1e-12)

    # 0.9x threshold -> holds
    c_hold = compare_armor_load(summary, _force(0.9 * summary.threshold_n))
    assert c_hold.breaks is False
    assert c_hold.load_ratio == pytest.approx(0.9, rel=1e-12)
    assert c_hold.margin_n > 0.0

    # Exact threshold (1.0x) -> holds (X-04b rule: breaks strictly when load > threshold)
    c_exact = compare_armor_load(summary, _force(summary.threshold_n))
    assert c_exact.breaks is False

    # 1.1x threshold -> breaks
    c_break = compare_armor_load(summary, _force(1.1 * summary.threshold_n))
    assert c_break.breaks is True
    assert c_break.load_ratio == pytest.approx(1.1, rel=1e-12)
    assert c_break.margin_n < 0.0

    # Direct comparison with impulse [N*s] MUST fail
    impulse = Quantity(value=500.0, unit=Unit.N_S, badge=Badge.DECLARED, source=TEST_SRC)
    with pytest.raises(ArmorPlateError, match="충격량"):
        compare_armor_load(summary, impulse)

    # Direct comparison with kinetic energy [J] MUST fail
    energy = Quantity(value=25_000.0, unit=Unit.J, badge=Badge.DECLARED, source=TEST_SRC)
    with pytest.raises(ArmorPlateError, match="운동에너지"):
        compare_armor_load(summary, energy)

    # Other non-force units (e.g., Pa, N*m) MUST fail
    pressure = Quantity(value=1.0e6, unit=Unit.PA, badge=Badge.DECLARED, source=TEST_SRC)
    with pytest.raises(ArmorPlateError, match="힘"):
        compare_armor_load(summary, pressure)


# ---------------------------------------------------------------------------
# 3. DoD Item 3: Assumption Table & Inspector Mandatory Labels + V5 Badges
# ---------------------------------------------------------------------------


def test_armor_assumption_table_and_inspector_display_mandatory_game_rule_labels():
    """DoD 3: assumption table and inspector carry exact label '게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)'."""
    spec = make_armor_plate_spec("al6061-t6", length_m=0.30, width_m=0.20, thickness_m=0.005)
    summary, _, _ = compute_armor_plate_threshold(spec)

    assert ARMOR_RULE_LABEL_KO == "게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)"
    assert ARMOR_SIMPLIFIED_MODEL_LABEL == SIMPLIFIED_MODEL_LABEL == "단순화 모델"
    assert summary.rule_label == ARMOR_RULE_LABEL_KO
    assert summary.simplified_model_label == "단순화 모델"
    assert summary.safety_label == ARMOR_GAME_PHYSICS_LABEL
    assert SIMPLIFIED_MODEL_LABEL in summary.x04a_labels

    # Assumption table
    table = build_armor_assumption_table(summary)
    labels = [a.label for a in table.assumptions]
    assert ARMOR_RULE_LABEL_KO in labels
    threshold_row = next(a for a in table.assumptions if a.label == ARMOR_RULE_LABEL_KO)
    assert threshold_row.editable is False
    assert threshold_row.value.unit is Unit.N
    assert threshold_row.value.value == pytest.approx(summary.threshold_n, rel=1e-12)
    assert threshold_row.value.badge is Badge.ESTIMATE
    assert ARMOR_RULE_LABEL_KO in threshold_row.value.source.ref

    # Full VerdictAssumptionTable (with planet ground friction + engine break_load_window + armor rule)
    project, _ = build_mounted_armor_project(spec, planet="earth")
    verdict_table = build_armor_verdict_assumption_table(summary, planet="earth", design=project.design)
    verdict_keys = {a.key for a in verdict_table.rows}
    assert BREAK_LOAD_WINDOW_KEY in verdict_keys
    assert any(a.label == ARMOR_RULE_LABEL_KO for a in verdict_table.rows)

    # Inspector view
    inspector = build_armor_inspector_view(spec, summary)
    assert inspector.rule_label == ARMOR_RULE_LABEL_KO
    assert inspector.rule_short_label == ARMOR_RULE_SHORT_LABEL_KO
    assert inspector.simplified_model_label == "단순화 모델"
    assert inspector.safety_label == ARMOR_GAME_PHYSICS_LABEL
    assert inspector.export_policy is ExportPolicy.GAME_ONLY
    assert inspector.export_policy_notice == COMBAT_EXPORT_DENIED_REASON_KO
    assert ARMOR_RULE_LABEL_KO in inspector.labels
    assert "단순화 모델" in inspector.labels
    field_by_key = {f.key: f for f in inspector.fields}
    assert field_by_key["break_threshold"].label == ARMOR_RULE_LABEL_KO
    assert field_by_key["break_threshold"].unit is Unit.N
    assert field_by_key["material_density"].badge is Badge.CITE
    assert field_by_key["material_strength"].badge is Badge.CITE


# ---------------------------------------------------------------------------
# 4. DoD Item 4: Static Load 0.9x (No Break) vs 1.1x (Break) & Timestep Halving
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("timestep_s", [MAX_TIMESTEP_S, MAX_TIMESTEP_S / 2.0])
def test_armor_static_load_0_9x_holds_and_1_1x_breaks_across_halved_timestep(timestep_s: float):
    """DoD 4: 0.9x threshold produces no break event; 1.1x produces a break event; halving dt preserves both results."""
    spec = make_armor_plate_spec(
        "pom-delrin-150",
        length_m=0.20,
        width_m=0.10,
        thickness_m=0.002,
        support_span_m=0.10,
    )
    summary, _, _ = compute_armor_plate_threshold(spec)
    threshold_n = summary.threshold_n
    assert threshold_n == pytest.approx(14_400.0, rel=1e-12)

    hold = simulate_armor_static_load(
        spec,
        _force(0.9 * threshold_n),
        planet="earth",
        timestep_s=timestep_s,
        duration_s=0.06,
    )
    assert hold.broke is False
    assert hold.break_events == ()
    assert hold.steady_window_load_n == pytest.approx(0.9 * threshold_n, rel=0.02)
    assert ARMOR_RULE_LABEL_KO in hold.model_labels
    assert "단순화 모델" in hold.model_labels

    broken = simulate_armor_static_load(
        spec,
        _force(1.1 * threshold_n),
        planet="earth",
        timestep_s=timestep_s,
        duration_s=0.06,
    )
    assert broken.broke is True
    assert len(broken.break_events) == 1
    ev = broken.break_events[0]
    assert ev.joint == "armor-mount-weld"
    assert ev.reason == "over_threshold"
    assert ev.load.unit is Unit.N
    assert ev.load.value > threshold_n
    assert ev.threshold.value == pytest.approx(threshold_n, rel=1e-12)


def test_armor_static_load_timestep_halving_invariance_comparison():
    """Explicit side-by-side comparison between dt and dt/2 for both 0.9x and 1.1x static loads."""
    spec = make_armor_plate_spec("al6061-t6", length_m=0.20, width_m=0.10, thickness_m=0.002, support_span_m=0.10)
    summary, _, _ = compute_armor_plate_threshold(spec)

    hold_dt = simulate_armor_static_load(spec, _force(0.9 * summary.threshold_n), timestep_s=MAX_TIMESTEP_S, duration_s=0.06)
    hold_half = simulate_armor_static_load(spec, _force(0.9 * summary.threshold_n), timestep_s=MAX_TIMESTEP_S / 2.0, duration_s=0.06)
    assert hold_dt.broke is False and hold_half.broke is False
    assert len(hold_dt.break_events) == len(hold_half.break_events) == 0

    break_dt = simulate_armor_static_load(spec, _force(1.1 * summary.threshold_n), timestep_s=MAX_TIMESTEP_S, duration_s=0.06)
    break_half = simulate_armor_static_load(spec, _force(1.1 * summary.threshold_n), timestep_s=MAX_TIMESTEP_S / 2.0, duration_s=0.06)
    assert break_dt.broke is True and break_half.broke is True
    assert len(break_dt.break_events) == len(break_half.break_events) == 1
    assert break_dt.break_events[0].joint == break_half.break_events[0].joint == "armor-mount-weld"
    # Window load at break agrees closely across dt and dt/2 (well within 5%)
    assert break_half.break_events[0].load.value == pytest.approx(break_dt.break_events[0].load.value, rel=0.05)


def test_armor_static_load_simulation_also_refuses_impulse_and_energy():
    """Runtime simulation entrypoint must also refuse direct impulse [N*s] or energy [J] inputs."""
    spec = make_armor_plate_spec("pom-delrin-150", length_m=0.20, width_m=0.10, thickness_m=0.002)
    with pytest.raises(ArmorPlateError, match="충격량"):
        simulate_armor_static_load(spec, Quantity(value=100.0, unit=Unit.N_S, badge=Badge.DECLARED, source=TEST_SRC))
    with pytest.raises(ArmorPlateError, match="운동에너지"):
        simulate_armor_static_load(spec, Quantity(value=5000.0, unit=Unit.J, badge=Badge.DECLARED, source=TEST_SRC))


def test_armor_mounted_project_runs_through_preview_run():
    """End-to-end check: a mounted armor plate compiles and streams cleanly through PreviewRun."""
    spec = make_armor_plate_spec("steel-a36", length_m=0.30, width_m=0.20, thickness_m=0.010)
    preview, events = verify_mounted_armor_preview_run(spec, planet="earth", duration_s=0.04)
    assert events == ()  # under its own weight alone, 744.6 kN threshold does not break
    assert any("파단" in lbl for lbl in preview.started.model_labels)


# ---------------------------------------------------------------------------
# 5. Safety Line & Export Policy Enforcement (`export_policy="game_only"`)
# ---------------------------------------------------------------------------


def test_armor_plate_export_policy_is_game_only_and_blocked_from_all_physical_exports():
    """Safety line item 5: armor plate MUST have export_policy='game_only' and NEVER export to CAD/BOM/spec/kit."""
    part = build_armor_plate_part_def()
    assert part.export_policy is ExportPolicy.GAME_ONLY
    assert part.category is PartCategory.ARMOR_PLATE
    assert ARMOR_EXPORT_POLICY is ExportPolicy.GAME_ONLY
    assert ARMOR_PART_CATEGORY is PartCategory.ARMOR_PLATE
    assert validate_catalog_part_policy(part) == ()

    for target in (
        ExportTarget.ALL,
        ExportTarget.BOM,
        ExportTarget.CAD_STEP,
        ExportTarget.CAD_STL,
        ExportTarget.SPEC_SHEET,
        ExportTarget.DRAWING,
        ExportTarget.KIT,
    ):
        decision = evaluate_armor_export_eligibility(part, target=target)
        assert decision.allowed is False
        assert decision.is_combat_part is True
        assert decision.policy is ExportPolicy.GAME_ONLY
        assert decision.denial_code is ExportDenialCode.COMBAT_SAFETY_LINE
        assert COMBAT_EXPORT_DENIED_REASON_KO in decision.reason

    # Multi-part filter & project filter exclude the armor plate while keeping normal structural base
    exportable, result = filter_exportable_parts([part], target=ExportTarget.BOM)
    assert exportable == ()
    assert len(result.skipped) == 1
    assert result.skipped[0].part_id == part.id

    spec = make_armor_plate_spec("steel-a36")
    project, _ = build_mounted_armor_project(spec)
    proj_exportable, proj_result = filter_project_exportable_parts(
        project,
        target=ExportTarget.CAD_STEP,
        categories={spec.part_id: PartCategory.ARMOR_PLATE},
    )
    assert all(p.id != spec.part_id for p in proj_exportable)
    assert any(s.part_id == spec.part_id for s in proj_result.skipped)

    # Plain PartDef conversion still preserves the armor-plate identity
    plain = to_project_part_def(part)
    assert plain.id == part.id


def test_armor_spec_cannot_override_export_policy_or_use_real_weapon_or_military_armor_names():
    """Safety line §2.3 & §3: cannot set exportable policy, cannot name after real weapons or military armor specs."""
    # Attempting to override export_policy to exportable fails Pydantic validation
    with pytest.raises(ValidationError):
        ArmorPlateSpec(
            material_id="steel-a36",
            length=Quantity(value=0.30, unit=Unit.M, badge=Badge.DECLARED, source=TEST_SRC),
            width=Quantity(value=0.20, unit=Unit.M, badge=Badge.DECLARED, source=TEST_SRC),
            thickness=Quantity(value=0.010, unit=Unit.M, badge=Badge.DECLARED, source=TEST_SRC),
            support_span=Quantity(value=0.20, unit=Unit.M, badge=Badge.DECLARED, source=TEST_SRC),
            export_policy="exportable",  # type: ignore[arg-type]
        )

    # Real weapon names & military armor terms are rejected
    for bad_id, bad_name in (
        ("m1-abrams-plate", "M1 Abrams front plate"),
        ("armor-rha", "RHA equivalent steel plate"),
        ("armor-chobham", "Chobham composite plate"),
        ("armor-era", "Explosive reactive armor tile"),
        ("armor-stanag", "STANAG 4569 Level 4 plate"),
    ):
        with pytest.raises((ArmorPlateError, ValidationError)):
            build_armor_plate_part_def(part_id=bad_id, name=bad_name)
        with pytest.raises((ArmorPlateError, ValidationError)):
            make_armor_plate_spec("steel-a36", part_id=bad_id, name=bad_name)
