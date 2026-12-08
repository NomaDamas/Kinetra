"""Tests for offline fluid research evidence grades and non-verdict isolation guards (FL-07, #306)."""

from __future__ import annotations

import json
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest
from kinetra_core import Badge, Quantity, Source, Unit, load_body, load_liquid
from pydantic import ValidationError

from kinetra_engine.fluid.research_grade import (
    BENCHMARK_NONE_NOTICE_KO,
    CONVERGENCE_NOT_MET_NOTICE_KO,
    CONVERGENCE_UNCHECKED_NOTICE_KO,
    FLUID_RESEARCH_BANNER_KO,
    FLUID_RESEARCH_GRADE_LABELS_KO,
    FLUID_RESEARCH_OUT_OF_SCOPE_KO,
    NON_MONTE_CARLO_NOTICE_KO,
    NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO,
    BenchmarkComparisonRef,
    FluidConvergenceInfo,
    FluidCouplingMode,
    FluidDiscretizationInfo,
    FluidEngineInfo,
    FluidPlatformTag,
    FluidPrecision,
    FluidPropertiesProvenance,
    FluidResearchGrade,
    FluidResearchGuardError,
    FluidResearchMetadata,
    FluidSolverMethod,
    ResolutionSample,
    assert_not_verdict_promoted,
    classify_fluid_research_grade,
    grade_label_ko,
    guard_verdict_inputs,
    reject_fluid_research_as_verdict,
)


def _sample_engine() -> FluidEngineInfo:
    return FluidEngineInfo(
        name="genesis-world",
        version="1.5.0",
        solver_method=FluidSolverMethod.DFSPH,
        coupling_mode=FluidCouplingMode.ONE_WAY_KINEMATIC,
        license_spdx="Apache-2.0",
    )


def _sample_discretization() -> FluidDiscretizationInfo:
    return FluidDiscretizationInfo(
        particle_spacing_m=0.02,
        particle_count=48_000,
        dt_s=0.001,
        substeps=4,
        total_time_s=2.0,
    )


def _sample_platform() -> FluidPlatformTag:
    return FluidPlatformTag(
        os="Linux-6.8-x86_64",
        arch="x86_64",
        backend="cpu",
        device_name="Intel Core i7-7700",
        driver_version=None,
        python_version="3.12.7",
    )


def _sample_earth_props() -> FluidPropertiesProvenance:
    return FluidPropertiesProvenance.from_core(planet_id="earth", liquid_id="freshwater")


def _sample_converged() -> FluidConvergenceInfo:
    return FluidConvergenceInfo.from_two_resolutions(
        metric_name="dam_break_front_z_over_a",
        metric_unit="1",
        coarse=ResolutionSample(
            label="dx_coarse",
            particle_spacing_m=0.02,
            particle_count=24_000,
            metric_value=2.40,
        ),
        fine=ResolutionSample(
            label="dx_fine",
            particle_spacing_m=0.01,
            particle_count=192_000,
            metric_value=2.45,
        ),
        threshold_pct=5.0,
    )


def _sample_benchmark() -> BenchmarkComparisonRef:
    return BenchmarkComparisonRef(
        benchmark_id="B1-martin-moyce-1952",
        title="Dry-bed 2D/3D Dam Break Front Propagation",
        metric_name="dimensionless_front_position_Z_over_a",
        relative_error_pct=6.4,
        source=Source(
            ref="Martin & Moyce (1952), Phil. Trans. R. Soc. A 244(882):312-324 (accessed 2026-12-08)",
            locator="Table 1 & Fig. 4",
            url="https://doi.org/10.1098/rsta.1952.0006",
        ),
        report_ref="docs/research/fluid/offline-fluid-research.md#81",
    )


# --- Grade classification (R-FL-0, R-FL-1, R-FL-2) ------------------------------------------------------------


def test_classify_r_fl_0_when_convergence_unchecked():
    conv = FluidConvergenceInfo.unchecked()
    assert conv.checked is False
    assert conv.is_converged is False
    assert CONVERGENCE_UNCHECKED_NOTICE_KO in conv.status_ko
    assert classify_fluid_research_grade(convergence=conv) is FluidResearchGrade.R_FL_0


def test_classify_r_fl_0_when_convergence_not_met_even_with_benchmark():
    conv = FluidConvergenceInfo.from_two_resolutions(
        metric_name="peak_impact_pressure_pa",
        coarse=ResolutionSample(label="coarse", particle_spacing_m=0.04, particle_count=10_000, metric_value=1200.0),
        fine=ResolutionSample(label="fine", particle_spacing_m=0.02, particle_count=80_000, metric_value=1500.0),
        threshold_pct=5.0,
    )
    assert conv.checked is True
    assert conv.is_converged is False
    assert conv.relative_diff_pct == pytest.approx(20.0)
    assert CONVERGENCE_NOT_MET_NOTICE_KO in conv.status_ko
    # Cannot skip R-FL-1 to reach R-FL-2 if resolution convergence failed.
    assert (
        classify_fluid_research_grade(convergence=conv, benchmark_reference=_sample_benchmark())
        is FluidResearchGrade.R_FL_0
    )


def test_classify_r_fl_1_when_converged_without_benchmark():
    conv = _sample_converged()
    assert conv.is_converged is True
    assert classify_fluid_research_grade(convergence=conv) is FluidResearchGrade.R_FL_1
    assert (
        classify_fluid_research_grade(
            convergence=conv,
            benchmark_reference=_sample_benchmark(),
            has_reproducibility_metadata=False,
        )
        is FluidResearchGrade.R_FL_1
    )


def test_classify_r_fl_2_when_converged_and_benchmarked():
    conv = _sample_converged()
    bench = _sample_benchmark()
    assert classify_fluid_research_grade(convergence=conv, benchmark_reference=bench) is FluidResearchGrade.R_FL_2


def test_grade_korean_labels_match_spec_and_always_deny_verdict():
    assert FLUID_RESEARCH_BANNER_KO == "연구 실행(유체): 판정이 아닙니다"
    assert grade_label_ko(FluidResearchGrade.R_FL_0) == "연구 실행(유체 · 미검증 해상도): 판정이 아닙니다"
    assert grade_label_ko(FluidResearchGrade.R_FL_1) == "연구 실행(유체 · 해상도 수렴 확인): 판정이 아닙니다"
    assert grade_label_ko(FluidResearchGrade.R_FL_2) == "연구 실행(유체 · 공개 사례 대조 완료): 판정이 아닙니다"
    for g in FluidResearchGrade:
        assert "판정이 아닙니다" in FLUID_RESEARCH_GRADE_LABELS_KO[g]


# --- FluidResearchMetadata schema & card serialization --------------------------------------------------------


def test_metadata_create_for_all_three_grades_and_card_fields():
    # R-FL-0
    meta0 = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=FluidConvergenceInfo.unchecked(),
        run_count=1,
        seed=42,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    )
    assert meta0.grade is FluidResearchGrade.R_FL_0
    assert meta0.is_verdict is False
    assert meta0.verdict is None
    assert meta0.banner_ko == "연구 실행(유체): 판정이 아닙니다"
    assert meta0.benchmark_status_ko == BENCHMARK_NONE_NOTICE_KO
    assert meta0.out_of_scope == FLUID_RESEARCH_OUT_OF_SCOPE_KO
    assert meta0.non_monte_carlo_notice_ko == NON_MONTE_CARLO_NOTICE_KO
    assert_not_verdict_promoted(meta0)

    card0 = meta0.to_card_dict()
    assert card0["banner_ko"] == "연구 실행(유체): 판정이 아닙니다"
    assert card0["is_verdict"] is False
    assert card0["verdict"] is None
    assert "p_success" not in card0
    assert card0["card_summary"]["resolution_spacing_m"] == 0.02
    assert card0["card_summary"]["particle_count"] == 48_000
    assert card0["card_summary"]["run_count"] == 1
    assert card0["card_summary"]["convergence_checked"] is False
    assert card0["card_summary"]["convergence_met"] is False
    assert CONVERGENCE_UNCHECKED_NOTICE_KO in card0["card_summary"]["convergence_status_ko"]
    assert_not_verdict_promoted(card0)

    # R-FL-1
    meta1 = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=2,
        seed=42,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    )
    assert meta1.grade is FluidResearchGrade.R_FL_1
    assert meta1.is_verdict is False
    assert meta1.verdict is None
    assert meta1.benchmark_status_ko == BENCHMARK_NONE_NOTICE_KO
    assert_not_verdict_promoted(meta1)

    # R-FL-2 — even with benchmark comparison, remains strictly non-verdict
    meta2 = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=3,
        seed=42,
        precision=FluidPrecision.FLOAT64,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
        benchmark_reference=_sample_benchmark(),
    )
    assert meta2.grade is FluidResearchGrade.R_FL_2
    assert meta2.is_verdict is False
    assert meta2.verdict is None
    assert meta2.banner_ko == "연구 실행(유체): 판정이 아닙니다"
    assert "B1-martin-moyce-1952" in meta2.benchmark_status_ko
    assert_not_verdict_promoted(meta2)

    # JSON round-trip preserves structure and remains valid
    roundtrip = FluidResearchMetadata.model_validate(json.loads(meta2.to_json()))
    assert roundtrip == meta2


def test_metadata_prevents_grade_inflation():
    # Claiming R-FL-1 on unchecked convergence must fail
    with pytest.raises(ValidationError, match="exceeds evidence-supported grade"):
        FluidResearchMetadata(
            grade=FluidResearchGrade.R_FL_1,
            engine=_sample_engine(),
            discretization=_sample_discretization(),
            convergence=FluidConvergenceInfo.unchecked(),
            run_count=1,
            seed=0,
            precision=FluidPrecision.FLOAT32,
            platform_tag=_sample_platform(),
            fluid_properties=_sample_earth_props(),
        )

    # Claiming R-FL-2 without benchmark_reference must fail
    with pytest.raises(ValidationError, match="exceeds evidence-supported grade"):
        FluidResearchMetadata(
            grade=FluidResearchGrade.R_FL_2,
            engine=_sample_engine(),
            discretization=_sample_discretization(),
            convergence=_sample_converged(),
            run_count=2,
            seed=0,
            precision=FluidPrecision.FLOAT32,
            platform_tag=_sample_platform(),
            fluid_properties=_sample_earth_props(),
            benchmark_reference=None,
        )

    # Conservative downgrade (e.g. recording R-FL-0 despite converged data) is allowed
    downgraded = FluidResearchMetadata(
        grade=FluidResearchGrade.R_FL_0,
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=2,
        seed=0,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    )
    assert downgraded.grade is FluidResearchGrade.R_FL_0


# --- Structural non-verdict guards (L2 & p_success isolation) -------------------------------------------------


@pytest.mark.parametrize("ladder_code", ["L0", "L1", "L2", "L3", "l2"])
def test_metadata_rejects_verdict_ladder_codes(ladder_code: str):
    payload = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=FluidConvergenceInfo.unchecked(),
        run_count=1,
        seed=0,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    ).model_dump(mode="json")
    payload["grade"] = ladder_code

    with pytest.raises(ValidationError, match="verdict ladder code"):
        FluidResearchMetadata.model_validate(payload)
    with pytest.raises(FluidResearchGuardError, match="invalid fluid research grade"):
        assert_not_verdict_promoted(payload)


@pytest.mark.parametrize(
    "forbidden_key,value",
    [
        ("p_success", 0.85),
        ("ci_low", 0.75),
        ("ci_high", 0.92),
        ("verdict_status", "FEASIBLE_FOUND"),
        ("l2_verdict", {"p_success": 0.9}),
        ("n_met", 10),
    ],
)
def test_metadata_and_guard_reject_p_success_and_verdict_fields(forbidden_key: str, value):
    payload = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=2,
        seed=7,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    ).model_dump(mode="json")
    payload[forbidden_key] = value

    with pytest.raises(ValidationError, match="forbidden|cannot contain"):
        FluidResearchMetadata.model_validate(payload)
    with pytest.raises(FluidResearchGuardError, match="forbidden"):
        assert_not_verdict_promoted(payload)


def test_guard_detects_nested_p_success_in_payload():
    payload = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=2,
        seed=7,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    ).to_card_dict()
    payload["card_summary"]["p_success"] = 0.5

    with pytest.raises(FluidResearchGuardError, match="p_success"):
        assert_not_verdict_promoted(payload)


def test_metadata_rejects_is_verdict_true_or_non_none_verdict_or_altered_banner():
    base = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=FluidConvergenceInfo.unchecked(),
        run_count=1,
        seed=1,
        precision=FluidPrecision.FLOAT32,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
    ).model_dump(mode="json")

    bad_verdict_flag = {**base, "is_verdict": True}
    with pytest.raises(ValidationError, match="is_verdict=True"):
        FluidResearchMetadata.model_validate(bad_verdict_flag)
    with pytest.raises(FluidResearchGuardError, match="is_verdict=False"):
        assert_not_verdict_promoted(bad_verdict_flag)

    bad_verdict_val = {**base, "verdict": "FEASIBLE_FOUND"}
    with pytest.raises(ValidationError, match="non-None verdict"):
        FluidResearchMetadata.model_validate(bad_verdict_val)
    with pytest.raises(FluidResearchGuardError, match="verdict=None"):
        assert_not_verdict_promoted(bad_verdict_val)

    bad_banner = {**base, "banner_ko": "유체 시뮬 판정 결과"}
    with pytest.raises(ValidationError):
        FluidResearchMetadata.model_validate(bad_banner)
    with pytest.raises(FluidResearchGuardError, match="banner_ko"):
        assert_not_verdict_promoted(bad_banner)


def test_reject_fluid_research_as_verdict_blocks_direct_dict_nested_and_duck_typed():
    meta2 = FluidResearchMetadata.create(
        engine=_sample_engine(),
        discretization=_sample_discretization(),
        convergence=_sample_converged(),
        run_count=2,
        seed=0,
        precision=FluidPrecision.FLOAT64,
        platform_tag=_sample_platform(),
        fluid_properties=_sample_earth_props(),
        benchmark_reference=_sample_benchmark(),
    )

    # 1. Direct FluidResearchMetadata (even R-FL-2)
    with pytest.raises(FluidResearchGuardError, match="R-FL-2"):
        reject_fluid_research_as_verdict(meta2)

    # 2. Serialized dict payload
    with pytest.raises(FluidResearchGuardError, match="R-FL-2"):
        reject_fluid_research_as_verdict(meta2.to_card_dict())

    # 3. Smuggled inside a Monte Carlo / verdict container
    smuggled = {
        "verdict_type": "L2",
        "samples": [{"run_id": "ok-mujoco"}, {"research_output": meta2.model_dump(mode="json")}],
    }
    with pytest.raises(FluidResearchGuardError, match="samples"):
        reject_fluid_research_as_verdict(smuggled)

    # 4. Duck-typed wrapper object
    wrapped = SimpleNamespace(research_metadata=meta2, frames=[])
    with pytest.raises(FluidResearchGuardError, match="FluidResearchMetadata"):
        reject_fluid_research_as_verdict(wrapped)

    # 5. Collection guard rejects batch containing a fluid research item
    normal_mc_sample = {"run_kind": "verdict_sample", "grade": "L2", "met": True}
    guard_verdict_inputs([normal_mc_sample])  # Allowed (not a fluid research output)
    with pytest.raises(FluidResearchGuardError, match=r"\[1\]"):
        guard_verdict_inputs([normal_mc_sample, meta2])


# --- V5 provenance & planetary surface liquid guard (FL-02c) --------------------------------------------------


def test_earth_fluid_properties_load_from_core_without_warning():
    earth = load_body("earth")
    fresh = load_liquid("freshwater")
    props = FluidPropertiesProvenance.from_core(planet_id="earth", liquid_id="freshwater")

    assert props.gravity.value == earth.gravity.value
    assert props.gravity.badge is Badge.CITE
    assert props.density.value == fresh.density.value
    assert props.density.badge is Badge.CITE
    assert props.dynamic_viscosity.value == fresh.dynamic_viscosity.value
    assert props.planet_liquid_warning_ko is None


def test_mars_and_moon_require_declared_liquid_and_emit_warning():
    fresh = load_liquid("freshwater")
    now = datetime(2026, 12, 8, 12, 0, tzinfo=timezone.utc)
    declared_src = Source(
        ref="User-declared thought-experiment water basin on Mars/Moon",
        declared_by="founder-test",
        declared_at=now,
    )
    declared_rho = Quantity(
        value=fresh.density.value,
        unit=Unit.KG_PER_M3,
        badge=Badge.DECLARED,
        source=declared_src,
    )
    declared_mu = Quantity(
        value=fresh.dynamic_viscosity.value,
        unit=Unit.PA_S,
        badge=Badge.DECLARED,
        source=declared_src,
    )

    # Cited Earth liquid on Mars without Badge.DECLARED must fail (FL-02c)
    with pytest.raises(ValidationError, match="Badge.DECLARED"):
        FluidPropertiesProvenance.from_core(planet_id="mars", liquid_id="freshwater")

    # Declared liquid on Mars and Moon succeeds and attaches mandatory warning
    for planet in ("mars", "moon"):
        props = FluidPropertiesProvenance.from_core(
            planet_id=planet,
            liquid_id="freshwater",
            declared_density=declared_rho,
            declared_viscosity=declared_mu,
        )
        assert props.density.badge is Badge.DECLARED
        assert props.dynamic_viscosity.badge is Badge.DECLARED
        assert props.planet_liquid_warning_ko is not None
        assert NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO in props.planet_liquid_warning_ko


def test_fluid_properties_rejects_sim_badge():
    fresh = load_liquid("freshwater")
    earth = load_body("earth")
    sim_src = Source(ref="run-001")
    with pytest.raises(ValidationError, match="cite/declared/estimate/default"):
        FluidPropertiesProvenance(
            planet_id="earth",
            liquid_id="freshwater",
            density=Quantity(value=fresh.density.value, unit=Unit.KG_PER_M3, badge=Badge.SIM, source=sim_src),
            dynamic_viscosity=Quantity(
                value=fresh.dynamic_viscosity.value,
                unit=Unit.PA_S,
                badge=fresh.dynamic_viscosity.badge,
                source=fresh.dynamic_viscosity.source,
            ),
            gravity=Quantity(
                value=earth.gravity.value,
                unit=Unit.M_PER_S2,
                badge=earth.gravity.badge,
                source=earth.gravity.source,
            ),
        )


def test_convergence_validation_errors():
    # Checked convergence needs >= 2 distinct particle spacings
    s1 = ResolutionSample(label="r1", particle_spacing_m=0.02, particle_count=20_000, metric_value=1.0)
    s2 = ResolutionSample(label="r2", particle_spacing_m=0.02, particle_count=20_000, metric_value=1.0)
    with pytest.raises(ValidationError, match="distinct particle_spacing_m"):
        FluidConvergenceInfo(
            checked=True,
            metric_name="draft",
            resolutions=(s1, s2),
            relative_diff_pct=0.0,
        )

    # Unchecked convergence with custom status lacking mandatory phrase fails
    with pytest.raises(ValidationError, match=CONVERGENCE_UNCHECKED_NOTICE_KO):
        FluidConvergenceInfo(checked=False, status_ko="수렴 괜찮아 보임")

    # Non-verdict token inside out_of_scope fails
    with pytest.raises(ValidationError, match="FEASIBLE_FOUND"):
        FluidResearchMetadata.create(
            engine=_sample_engine(),
            discretization=_sample_discretization(),
            convergence=FluidConvergenceInfo.unchecked(),
            run_count=1,
            seed=0,
            precision=FluidPrecision.FLOAT32,
            platform_tag=_sample_platform(),
            fluid_properties=_sample_earth_props(),
            out_of_scope="완전 CFD 아님 · FEASIBLE_FOUND",
        )
