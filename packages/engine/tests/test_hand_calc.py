"""HW-03b: structural hand-calculation checks (bracket, plate, bolt) and honest labels.

`uv run pytest packages/engine -q -k hand_calc`

Closed-form hand calculations verified independently below (all material strengths read from
`load_material_catalog()`, never hardcoded as unattributed magic values; gravity always read via
`load_body`, never hardcoded):

1. **Bracket (Al 6061-T6, Sy = 276 MPa typical, default SF = 2.0 -> sigma_allow = 138 MPa,
   tau_allow = 0.577 * 276e6 / 2 = 79.626 MPa):**
   Section width b = 0.040 m, thickness t = 0.008 m, lever_arm L = 0.050 m.
   Loads: F_axial = 1200 N, F_shear = 800 N, M_bend = 15 N*m.
   - A = 0.040 * 0.008 = 3.2e-4 m^2
   - S = 0.040 * 0.008^2 / 6 = 4.2666666667e-7 m^3
   - M_eff = 15 + 800 * 0.050 = 55 N*m
   - sigma_t = 1200 / 3.2e-4 = 3.75 MPa
   - sigma_b = 55 / (4.2666666667e-7) = 128.90625 MPa
   - tau = 1.5 * 800 / 3.2e-4 = 3.75 MPa
   - sigma_n = 3.75 + 128.90625 = 132.65625 MPa
   - sigma_vm = sqrt(132.65625^2 + 3 * 3.75^2) = 132.81515035... MPa
   - All checks <= allowable -> `within_allowable`, NEVER says "안전하다".

2. **Plate (ASTM A36 steel, Sy = 248.2 MPa specified min, default SF = 2.0 -> sigma_allow = 124.1 MPa,
   tau_allow = 0.577 * 248.2e6 / 2 = 71.6057 MPa):**
   Section width b = 0.100 m, thickness t = 0.005 m.
   Loads: F_axial = 5000 N, F_shear = 4000 N, M_bend = 60 N*m.
   - A = 0.100 * 0.005 = 5.0e-4 m^2
   - S = 0.100 * 0.005^2 / 6 = 4.1666666667e-7 m^3
   - sigma_t = 5000 / 5.0e-4 = 10.0 MPa
   - sigma_b = 60 / (4.1666666667e-7) = 144.0 MPa (exceeds 124.1 MPa!)
   - tau = 4000 / 5.0e-4 = 8.0 MPa
   - sigma_n = 154.0 MPa; sigma_vm = sqrt(154^2 + 3 * 8^2) = 154.62211999... MPa
   - Overall status -> `exceeds_allowable`, governing_mode = `von_mises`.

3. **Bolt group (Ti-6Al-4V, Sy = 828 MPa specified min, default SF = 2.0 -> sigma_allow = 414 MPa,
   tau_allow = 0.577 * 828e6 / 2 = 238.878 MPa):**
   4 bolts, d = 0.006 m, double shear (shear_planes = 2), bolt_circle_diameter D_bc = 0.080 m.
   Loads: F_axial = 10000 N, F_shear = 12000 N, M_bend = 200 N*m.
   - A = pi * 0.006^2 / 4 = 2.82743338823e-5 m^2
   - sigma_t = 10000 / (4 * A) = 88.4194128288 MPa
   - sigma_b = 4 * 200 / (4 * 0.080 * A) = 88.4194128288 MPa
   - tau = 12000 / (4 * 2 * A) = 53.0516476973 MPa
   - sigma_n = 176.8388256577 MPa
   - sigma_vm = sqrt(sigma_n^2 + 3 * tau^2) = 199.2869581709 MPa
   - All checks <= allowable -> `within_allowable`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from pydantic import ValidationError
from test_break_runtime import HANGING_KG, swing
from test_static_load import cantilever

from kinetra_core import Badge, JointKind, Project, Quantity, Source, Unit, load_body, load_material_catalog
from kinetra_engine.break_threshold import SHEAR_YIELD_RATIO, StrengthBasis
from kinetra_engine.statics import (
    DEFAULT_SAFETY_FACTOR,
    DEFAULT_SAFETY_FACTOR_VALUE,
    HAND_CALC_GRADE,
    HAND_CALC_GRADE_LABEL,
    HAND_CALC_LABEL,
    HAND_CALC_OUT_OF_SCOPE_LABEL,
    RIGID_CONTACT_SHOCK_LABEL,
    STATUS_LABEL_EXCEEDS_ALLOWABLE,
    STATUS_LABEL_WITHIN_ALLOWABLE,
    BoltGeometry,
    BracketGeometry,
    ComponentKind,
    HandCalcError,
    HandCalcReport,
    HandCalcResult,
    HandCalcStatus,
    JointCheckSpec,
    JointLoadCase,
    LoadChannelStats,
    LoadSelectionKind,
    PlateGeometry,
    QuantileEntry,
    StressMode,
    evaluate_hand_calc,
    evaluate_load_case_table,
    extract_load_cases,
    hand_calc_bolt,
    hand_calc_bracket,
    hand_calc_plate,
)

G_EARTH = load_body("earth").gravity.value
EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
DIM_SRC = Source(ref="HW-03b test: dimension chosen for closed-form hand-calculation comparison")


def _mat(material_id: str):
    return load_material_catalog().get(material_id).material


def _length(value: float, *, badge: Badge = Badge.DECLARED) -> Quantity:
    return Quantity(value=value, unit=Unit.M, badge=badge, source=DIM_SRC)


def _area(value: float, *, badge: Badge = Badge.CITE) -> Quantity:
    src = (
        Source(ref="ISO 898-1 metric tensile stress area", locator="Table 5")
        if badge is Badge.CITE
        else DIM_SRC
    )
    return Quantity(value=value, unit=Unit.M2, badge=badge, source=src)


def _channel(value: float, unit: Unit, *, shock: bool = False) -> LoadChannelStats:
    return LoadChannelStats(
        unit=unit,
        peak=value,
        peak_tick=10,
        peak_time_s=0.02,
        peak_sample_index=0,
        peak_from_rigid_contact=shock,
        quantiles=(
            QuantileEntry(quantile=0.50, value=value * 0.5, unit=unit),
            QuantileEntry(quantile=0.95, value=value * 0.95, unit=unit),
            QuantileEntry(quantile=0.99, value=value, unit=unit),
        ),
    )


def _synthetic_load_case(
    *,
    joint_id: str = "j1",
    axial_n: float = 0.0,
    shear_n: float = 0.0,
    bending_nm: float = 0.0,
    torsion_nm: float = 0.0,
    shock: bool = False,
) -> JointLoadCase:
    f_mag = math.hypot(axial_n, shear_n)
    m_mag = math.hypot(bending_nm, torsion_nm)
    return JointLoadCase(
        joint_id=joint_id,
        kind=JointKind.FIXED,
        instance_a="a",
        instance_b="b",
        snap_a="s1",
        snap_b="s2",
        welded=True,
        n_samples=1,
        n_steps_total=100,
        force_magnitude=_channel(f_mag, Unit.N, shock=shock),
        axial_force=_channel(axial_n, Unit.N, shock=shock),
        shear_force=_channel(shear_n, Unit.N, shock=shock),
        moment_magnitude=_channel(m_mag, Unit.N_M, shock=shock),
        bending_moment=_channel(bending_nm, Unit.N_M, shock=shock),
        torsion_moment=_channel(torsion_nm, Unit.N_M, shock=shock),
        peak_force_world=(shear_n, 0.0, axial_n),
        peak_moment_world=(0.0, bending_nm, torsion_nm),
        peak_force_tick=10,
        peak_moment_tick=10,
        rigid_contact_impact_detected=shock,
        labels=(RIGID_CONTACT_SHOCK_LABEL,) if shock else (),
    )


def _assert_honest_labels(result: HandCalcResult) -> None:
    """Every hand-calc result must carry '수계산: FEA 필요', L0 grade, and never claim '안전하다'."""
    assert result.grade == HAND_CALC_GRADE == "L0"
    assert result.grade_label == HAND_CALC_GRADE_LABEL
    assert result.hand_calc_label == HAND_CALC_LABEL == "수계산: FEA 필요"
    assert HAND_CALC_LABEL in result.labels
    assert HAND_CALC_OUT_OF_SCOPE_LABEL in result.labels

    serialized = result.to_canonical_json()
    assert HAND_CALC_LABEL in serialized
    assert "안전하다" not in serialized
    assert "안전함" not in serialized
    assert "FEA 완료" not in serialized
    assert "안전하다" not in result.status_label
    for chk in result.checks:
        assert "안전하다" not in chk.status_label


# --- 1. Three closed-form hand-calculation comparisons (DoD item 3) --------------------------------------------------


def test_hand_calc_1_bracket_al6061_matches_closed_form():
    """Case 1: Al 6061-T6 cantilever bracket under combined axial, shear (with lever arm), and bending loads."""
    lc = _synthetic_load_case(joint_id="bracket-root", axial_n=1200.0, shear_n=800.0, bending_nm=15.0)
    geom = BracketGeometry(width=_length(0.040), thickness=_length(0.008), lever_arm=_length(0.050))
    res = hand_calc_bracket(lc, geom, _mat("al6061-t6"))

    assert res.component_kind is ComponentKind.BRACKET
    assert res.material_id == "al6061-t6"
    assert res.strength_basis is StrengthBasis.TYPICAL
    assert not res.strength_is_fracture
    assert res.safety_factor.value == DEFAULT_SAFETY_FACTOR_VALUE
    assert res.safety_factor.badge is Badge.DEFAULT
    assert res.status is HandCalcStatus.WITHIN_ALLOWABLE
    assert res.status_label == STATUS_LABEL_WITHIN_ALLOWABLE
    assert res.governing_mode is StressMode.VON_MISES

    sigma_allow = 276.0e6 / 2.0  # 138.0 MPa
    tau_allow = SHEAR_YIELD_RATIO * 276.0e6 / 2.0  # 79.626 MPa
    sigma_t = 1200.0 / (0.040 * 0.008)  # 3.75 MPa
    m_eff = 15.0 + 800.0 * 0.050  # 55.0 N*m
    sigma_b = 6.0 * m_eff / (0.040 * 0.008**2)  # 128.90625 MPa
    tau = 1.5 * 800.0 / (0.040 * 0.008)  # 3.75 MPa
    sigma_n = sigma_t + sigma_b  # 132.65625 MPa
    sigma_vm = math.sqrt(sigma_n**2 + 3.0 * tau**2)

    assert res.check(StressMode.TENSION).stress.value == pytest.approx(sigma_t, rel=1e-12)
    assert res.check(StressMode.TENSION).allowable_stress.value == pytest.approx(sigma_allow, rel=1e-12)
    assert res.check(StressMode.BENDING).stress.value == pytest.approx(sigma_b, rel=1e-12)
    assert res.check(StressMode.BENDING).allowable_stress.value == pytest.approx(sigma_allow, rel=1e-12)
    assert res.check(StressMode.SHEAR).stress.value == pytest.approx(tau, rel=1e-12)
    assert res.check(StressMode.SHEAR).allowable_stress.value == pytest.approx(tau_allow, rel=1e-12)
    assert res.check(StressMode.COMBINED_NORMAL).stress.value == pytest.approx(sigma_n, rel=1e-12)
    assert res.check(StressMode.VON_MISES).stress.value == pytest.approx(sigma_vm, rel=1e-12)
    assert res.max_utilization == pytest.approx(sigma_vm / sigma_allow, rel=1e-12)
    assert res.check(StressMode.VON_MISES).safety_factor_achieved == pytest.approx(276.0e6 / sigma_vm, rel=1e-12)
    assert res.check(StressMode.VON_MISES).margin_of_safety == pytest.approx(sigma_allow / sigma_vm - 1.0, rel=1e-12)

    # Allowable stress badge inherits `default` (weakest of `cite` yield strength and `default` safety factor)
    assert res.check(StressMode.BENDING).allowable_stress.badge is Badge.DEFAULT
    # Stress badge inherits `declared` (weakest of `sim` load and `declared` dimensions)
    assert res.check(StressMode.BENDING).stress.badge is Badge.DECLARED
    _assert_honest_labels(res)


def test_hand_calc_2_plate_steel_a36_exceeds_allowable_matches_closed_form():
    """Case 2: ASTM A36 plate where bending pushes stress past allowable (Sy/SF = 124.1 MPa)."""
    lc = _synthetic_load_case(joint_id="deck-plate", axial_n=5000.0, shear_n=4000.0, bending_nm=60.0)
    geom = PlateGeometry(width=_length(0.100), thickness=_length(0.005))
    res = hand_calc_plate(lc, geom, _mat("steel-a36"))

    assert res.component_kind is ComponentKind.PLATE
    assert res.material_id == "steel-a36"
    assert res.strength_basis is StrengthBasis.SPECIFIED_MINIMUM
    assert res.status is HandCalcStatus.EXCEEDS_ALLOWABLE
    assert res.status_label == STATUS_LABEL_EXCEEDS_ALLOWABLE
    assert res.governing_mode is StressMode.VON_MISES

    sigma_allow = 248.2e6 / 2.0  # 124.1 MPa
    tau_allow = SHEAR_YIELD_RATIO * 248.2e6 / 2.0  # 71.6057 MPa
    sigma_t = 5000.0 / (0.100 * 0.005)  # 10.0 MPa
    sigma_b = 6.0 * 60.0 / (0.100 * 0.005**2)  # 144.0 MPa
    tau = 4000.0 / (0.100 * 0.005)  # 8.0 MPa
    sigma_n = 154.0e6
    sigma_vm = math.sqrt(sigma_n**2 + 3.0 * tau**2)

    assert res.check(StressMode.TENSION).stress.value == pytest.approx(sigma_t, rel=1e-12)
    assert res.check(StressMode.TENSION).status is HandCalcStatus.WITHIN_ALLOWABLE
    assert res.check(StressMode.BENDING).stress.value == pytest.approx(sigma_b, rel=1e-12)
    assert res.check(StressMode.BENDING).allowable_stress.value == pytest.approx(sigma_allow, rel=1e-12)
    assert res.check(StressMode.BENDING).status is HandCalcStatus.EXCEEDS_ALLOWABLE
    assert res.check(StressMode.BENDING).margin_pa == pytest.approx(sigma_allow - sigma_b, rel=1e-12)
    assert res.check(StressMode.BENDING).margin_of_safety < 0.0
    assert res.check(StressMode.SHEAR).stress.value == pytest.approx(tau, rel=1e-12)
    assert res.check(StressMode.SHEAR).allowable_stress.value == pytest.approx(tau_allow, rel=1e-12)
    assert res.check(StressMode.SHEAR).status is HandCalcStatus.WITHIN_ALLOWABLE
    assert res.check(StressMode.VON_MISES).stress.value == pytest.approx(sigma_vm, rel=1e-12)
    assert res.max_utilization == pytest.approx(sigma_vm / sigma_allow, rel=1e-12)
    _assert_honest_labels(res)


def test_hand_calc_3_bolt_group_ti6al4v_matches_closed_form():
    """Case 3: 4x Ti-6Al-4V bolts on an 80 mm bolt circle in double shear under axial, shear, and bending loads."""
    lc = _synthetic_load_case(joint_id="hub-bolts", axial_n=10000.0, shear_n=12000.0, bending_nm=200.0)
    geom = BoltGeometry(
        diameter=_length(0.006),
        count=4,
        shear_planes=2,
        bolt_circle_diameter=_length(0.080),
    )
    res = hand_calc_bolt(lc, geom, _mat("ti-6al-4v"))

    assert res.component_kind is ComponentKind.BOLT
    assert res.material_id == "ti-6al-4v"
    assert res.strength_basis is StrengthBasis.SPECIFIED_MINIMUM
    assert res.status is HandCalcStatus.WITHIN_ALLOWABLE
    assert res.status_label == STATUS_LABEL_WITHIN_ALLOWABLE

    area = math.pi * (0.006**2) / 4.0
    sigma_allow = 828.0e6 / 2.0  # 414.0 MPa
    tau_allow = SHEAR_YIELD_RATIO * 828.0e6 / 2.0  # 238.878 MPa
    sigma_t = 10000.0 / (4 * area)
    sigma_b = (4.0 * 200.0) / (4 * 0.080 * area)
    tau = 12000.0 / (4 * 2 * area)
    sigma_n = sigma_t + sigma_b
    sigma_vm = math.sqrt(sigma_n**2 + 3.0 * tau**2)

    assert res.check(StressMode.TENSION).stress.value == pytest.approx(sigma_t, rel=1e-12)
    assert res.check(StressMode.BENDING).stress.value == pytest.approx(sigma_b, rel=1e-12)
    assert res.check(StressMode.SHEAR).stress.value == pytest.approx(tau, rel=1e-12)
    assert res.check(StressMode.SHEAR).allowable_stress.value == pytest.approx(tau_allow, rel=1e-12)
    assert res.check(StressMode.COMBINED_NORMAL).stress.value == pytest.approx(sigma_n, rel=1e-12)
    assert res.check(StressMode.VON_MISES).stress.value == pytest.approx(sigma_vm, rel=1e-12)
    assert res.check(StressMode.TENSION).allowable_stress.value == pytest.approx(sigma_allow, rel=1e-12)
    _assert_honest_labels(res)


def test_hand_calc_single_bolt_shank_bending_and_tensile_stress_area_override():
    """Single bolt without bolt circle uses shank section modulus pi*d^3/32 and optional ISO tensile stress area."""
    # M8 bolt: d = 8 mm, ISO 898-1 tensile stress area A_s = 36.6 mm^2 = 3.66e-5 m^2
    lc = _synthetic_load_case(joint_id="m8-pin", axial_n=3660.0, shear_n=1830.0, bending_nm=5.0)
    geom = BoltGeometry(
        diameter=_length(0.008),
        count=1,
        shear_planes=1,
        tensile_stress_area=_area(36.6e-6, badge=Badge.CITE),
    )
    res = hand_calc_bolt(lc, geom, _mat("steel-a36"))

    assert res.check(StressMode.TENSION).stress.value == pytest.approx(3660.0 / 36.6e-6, rel=1e-12)
    assert res.check(StressMode.SHEAR).stress.value == pytest.approx(1830.0 / 36.6e-6, rel=1e-12)
    expected_shank_b = 32.0 * 5.0 / (math.pi * 0.008**3)
    assert res.check(StressMode.BENDING).stress.value == pytest.approx(expected_shank_b, rel=1e-12)
    _assert_honest_labels(res)


# --- 2. Labels, badges, fracture materials, shock propagation, quantiles ---------------------------------------------


def test_hand_calc_default_safety_factor_has_default_badge_and_custom_sf_propagates():
    assert DEFAULT_SAFETY_FACTOR.badge is Badge.DEFAULT
    assert DEFAULT_SAFETY_FACTOR.unit is Unit.ONE
    assert DEFAULT_SAFETY_FACTOR.value == 2.0

    lc = _synthetic_load_case(axial_n=1000.0, shear_n=0.0, bending_nm=0.0)
    geom = PlateGeometry(width=_length(0.050, badge=Badge.DEFAULT), thickness=_length(0.010, badge=Badge.DEFAULT))

    r_def = evaluate_hand_calc(lc, geom, _mat("al6061-t6"))
    assert r_def.safety_factor.badge is Badge.DEFAULT
    assert r_def.check(StressMode.TENSION).allowable_stress.badge is Badge.DEFAULT
    assert r_def.check(StressMode.TENSION).allowable_stress.value == pytest.approx(276.0e6 / 2.0, rel=1e-12)

    custom_sf = Quantity(
        value=3.0,
        unit=Unit.ONE,
        badge=Badge.DECLARED,
        source=Source(ref="HW-03b test: user-declared factor of safety 3.0", declared_by="test"),
    )
    r_custom = evaluate_hand_calc(lc, geom, _mat("al6061-t6"), safety_factor=custom_sf)
    assert r_custom.safety_factor.badge is Badge.DECLARED
    assert r_custom.check(StressMode.TENSION).allowable_stress.badge is Badge.DECLARED
    assert r_custom.check(StressMode.TENSION).allowable_stress.value == pytest.approx(276.0e6 / 3.0, rel=1e-12)


def test_hand_calc_cfrp_fracture_strength_allows_normal_only_and_rejects_shear():
    """CFRP has no yield point (fracture strength): normal-only check succeeds with fracture label; nonzero shear fails."""
    cfrp = _mat("cfrp-8552-as4-pw")
    geom = PlateGeometry(width=_length(0.050), thickness=_length(0.004))

    lc_axial_bend = _synthetic_load_case(axial_n=10000.0, shear_n=0.0, bending_nm=5.0)
    res = hand_calc_plate(lc_axial_bend, geom, cfrp)
    assert res.strength_is_fracture
    assert any("파단 강도" in lbl for lbl in res.labels)
    modes = {c.mode for c in res.checks}
    assert modes == {StressMode.TENSION, StressMode.BENDING, StressMode.COMBINED_NORMAL}
    assert res.check(StressMode.TENSION).allowable_stress.value == pytest.approx(828.0e6 / 2.0, rel=1e-12)
    _assert_honest_labels(res)

    lc_with_shear = _synthetic_load_case(axial_n=1000.0, shear_n=500.0, bending_nm=0.0)
    with pytest.raises(HandCalcError, match="fracture strength"):
        hand_calc_plate(lc_with_shear, geom, cfrp)


def test_hand_calc_propagates_rigid_contact_shock_and_supports_quantile_selection():
    lc = _synthetic_load_case(axial_n=1000.0, shear_n=500.0, bending_nm=20.0, torsion_nm=5.0, shock=True)
    geom = BracketGeometry(width=_length(0.040), thickness=_length(0.010))

    r_peak = hand_calc_bracket(lc, geom, _mat("al6061-t6"))
    assert r_peak.rigid_contact_impact_detected
    assert RIGID_CONTACT_SHOCK_LABEL in r_peak.labels
    assert any("비틀림 모멘트" in lbl for lbl in r_peak.labels)
    assert r_peak.loads_used.selection is LoadSelectionKind.PEAK
    assert r_peak.loads_used.quantile is None

    r_p50 = hand_calc_bracket(lc, geom, _mat("al6061-t6"), quantile=0.50)
    assert r_p50.loads_used.selection is LoadSelectionKind.QUANTILE
    assert r_p50.loads_used.quantile == 0.50
    assert r_p50.check(StressMode.BENDING).stress.value == pytest.approx(
        0.5 * r_peak.check(StressMode.BENDING).stress.value, rel=1e-12
    )


def test_hand_calc_zero_load_yields_zero_utilization_and_none_achieved_sf():
    lc = _synthetic_load_case(axial_n=0.0, shear_n=0.0, bending_nm=0.0)
    geom = PlateGeometry(width=_length(0.050), thickness=_length(0.010))
    res = hand_calc_plate(lc, geom, _mat("al6061-t6"))

    assert res.status is HandCalcStatus.WITHIN_ALLOWABLE
    assert res.max_utilization == 0.0
    for chk in res.checks:
        assert chk.stress.value == 0.0
        assert chk.utilization == 0.0
        assert chk.safety_factor_achieved is None
        assert chk.margin_of_safety is None
    _assert_honest_labels(res)


# --- 3. End-to-end integration with HW-03a `extract_load_cases` ------------------------------------------------------


def test_hand_calc_end_to_end_with_simulated_cantilever_and_shock_propagation():
    """Consume real `JointLoadCaseTable` from HW-03a (`extract_load_cases`) for both quiescent cantilever and impact."""
    tree = cantilever(planet="earth")
    proj = Project.model_validate({"design": tree.design.model_dump(mode="json"), "world": {"planet": "earth"}})
    table = extract_load_cases(proj, duration_s=0.2, seed=0)

    specs = [
        JointCheckSpec(
            joint_id="root",
            geometry=BracketGeometry(width=_length(0.050), thickness=_length(0.010)),
            material=_mat("al6061-t6"),
            label="root-bracket",
        ),
        JointCheckSpec(
            joint_id="tip",
            geometry=BoltGeometry(diameter=_length(0.008), count=2, shear_planes=1),
            material=_mat("steel-a36"),
            label="tip-bolts",
        ),
    ]
    report = evaluate_load_case_table(table, specs, quantile=0.50)

    assert report.hand_calc_label == HAND_CALC_LABEL
    assert HAND_CALC_LABEL in report.labels
    assert RIGID_CONTACT_SHOCK_LABEL not in report.labels
    assert report.planet == "earth"
    assert report.n_within_allowable == 2
    assert report.n_exceeds_allowable == 0
    assert report.status is HandCalcStatus.WITHIN_ALLOWABLE
    assert "안전하다" not in report.to_canonical_json()

    # Verify cantilever root bending stress against analytic static moment 2.45 * g
    expected_m = 2.45 * G_EARTH
    expected_sigma_b = 6.0 * expected_m / (0.050 * 0.010**2)
    root_res = report.result("root")
    assert root_res.check(StressMode.BENDING).stress.value == pytest.approx(expected_sigma_b, rel=2e-3)
    _assert_honest_labels(root_res)

    # Deterministic canonical JSON round-trip
    raw1 = report.to_canonical_json()
    raw2 = evaluate_load_case_table(table, list(reversed(specs)), quantile=0.50).to_canonical_json()
    assert raw1 == raw2
    reloaded = HandCalcReport.model_validate(json.loads(raw1))
    assert reloaded == report

    # Impact scene propagates rigid-contact shock warning to the report
    proj_impact = swing(1.0e9, 1.0e9, 1.5 * HANGING_KG * G_EARTH)
    tbl_impact = extract_load_cases(proj_impact, duration_s=0.6, seed=0)
    impact_report = evaluate_load_case_table(
        tbl_impact,
        [
            JointCheckSpec(
                joint_id="weld-tip",
                geometry=PlateGeometry(width=_length(0.040), thickness=_length(0.005)),
                material=_mat("al6061-t6"),
            )
        ],
    )
    assert RIGID_CONTACT_SHOCK_LABEL in impact_report.labels
    assert impact_report.result("weld-tip").rigid_contact_impact_detected
    assert HAND_CALC_LABEL in impact_report.labels


def test_hand_calc_example_rover_project_report():
    """Run HW-03a + HW-03b end-to-end on the example four-wheel car project."""
    proj = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    table = extract_load_cases(proj, duration_s=0.1, seed=0)
    specs = [
        JointCheckSpec(
            joint_id="weld-ml",
            geometry=BracketGeometry(width=_length(0.030), thickness=_length(0.006)),
            material=_mat("al6061-t6"),
        ),
        JointCheckSpec(
            joint_id="axle-fl",
            geometry=BoltGeometry(diameter=_length(0.008), count=1, shear_planes=1),
            material=_mat("steel-a36"),
        ),
    ]
    report = evaluate_load_case_table(table, specs)
    assert len(report.results) == 2
    assert HAND_CALC_LABEL in report.labels
    for r in report.results:
        _assert_honest_labels(r)


# --- 4. Input validation ---------------------------------------------------------------------------------------------


def test_hand_calc_rejects_invalid_inputs():
    lc = _synthetic_load_case(axial_n=100.0)
    with pytest.raises(ValidationError, match="unit 'm'"):
        BracketGeometry(
            width=Quantity(value=0.05, unit=Unit.KG, badge=Badge.DECLARED, source=DIM_SRC),
            thickness=_length(0.01),
        )
    with pytest.raises(ValidationError, match="positive"):
        PlateGeometry(width=_length(0.0), thickness=_length(0.01))
    with pytest.raises(ValidationError, match="count >= 2"):
        BoltGeometry(diameter=_length(0.008), count=1, bolt_circle_diameter=_length(0.050))
    with pytest.raises(HandCalcError, match=">= 1.0"):
        bad_sf = Quantity(value=0.5, unit=Unit.ONE, badge=Badge.DEFAULT, source=DIM_SRC)
        hand_calc_plate(lc, PlateGeometry(width=_length(0.05), thickness=_length(0.01)), _mat("al6061-t6"), safety_factor=bad_sf)
    with pytest.raises(HandCalcError, match="quantile"):
        hand_calc_plate(lc, PlateGeometry(width=_length(0.05), thickness=_length(0.01)), _mat("al6061-t6"), quantile=0.75)

    proj = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    table = extract_load_cases(proj, duration_s=0.05, seed=0)
    with pytest.raises(HandCalcError, match="at least one"):
        evaluate_load_case_table(table, [])
    with pytest.raises(HandCalcError, match="not found"):
        evaluate_load_case_table(
            table,
            [
                JointCheckSpec(
                    joint_id="missing-joint",
                    geometry=PlateGeometry(width=_length(0.05), thickness=_length(0.01)),
                    material=_mat("al6061-t6"),
                )
            ],
        )
