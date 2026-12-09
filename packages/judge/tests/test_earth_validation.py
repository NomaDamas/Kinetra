"""Tests for M-09 L3 Earth physical-experiment comparison harness (issue #247).

Run with:
    uv run pytest packages/judge/tests/test_earth_validation.py -q
    uv run pytest packages/judge/tests/test_earth_validation.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from kinetra_core import load_body
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.parts import PartCache
from pydantic import ValidationError

from kinetra_judge.earth_validation import (
    L3_EMPTY_NOTICE,
    L3_POST_HOC_DISQUALIFIED_LABEL,
    L3_UNVERIFIED_HONESTY_LABEL,
    M09_DEFAULT_DURATION_S,
    M09_DEFAULT_INCLINES_DEG,
    M09_DEFAULT_SEED,
    MAX_RELATIVE_ERROR_PROPOSED,
    PREVIEW_NOT_VERDICT_LABEL,
    UNVERIFIED_TAG,
    EarthPhysicalValidation,
    EarthPreregisteredPrediction,
    L3ValidationStatus,
    PhysicalDataProvenanceKind,
    PhysicalEnvironmentMetadata,
    PhysicalMeasurementBadge,
    SensorCalibrationRecord,
    compute_climb_limit_bracket,
    create_unverified_dataset_template,
    load_physical_measurements_file,
    parse_physical_measurements_csv,
    parse_physical_measurements_json,
)


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def earth_harness(shared_cache: PartCache) -> EarthPhysicalValidation:
    return EarthPhysicalValidation(
        inclines_deg=M09_DEFAULT_INCLINES_DEG,
        seed=M09_DEFAULT_SEED,
        n_samples=3,
        duration_s=M09_DEFAULT_DURATION_S,
        cache=shared_cache,
    )


@pytest.fixture(scope="module")
def earth_prediction(earth_harness: EarthPhysicalValidation) -> EarthPreregisteredPrediction:
    """Real MuJoCo Earth simulation prediction loaded strictly from data/bodies/earth.json."""
    return earth_harness.run_preregistered_prediction(
        prediction_id="m09-test-prereg",
        preregistered_at_iso="2026-12-01T00:00:00Z",
        prediction_commit_sha="3d0575d000000000000000000000000000000000",
        post_hoc_tuned=False,
    )


def _sample_calibration() -> SensorCalibrationRecord:
    return SensorCalibrationRecord(
        sensor_id="inclinometer-01",
        quantity="incline_angle",
        instrument_model="Digital Level DL-01",
        unit="deg",
        accuracy_abs=0.2,
        resolution_abs=0.05,
        calibrated_at_iso="2026-12-08T09:00:00Z",
        calibration_method="Zeroed on granite surface plate and 180-deg flip verified",
        certificate_or_log_ref="logs/cal-2026-12-08.json",
    )


def _sample_environment() -> PhysicalEnvironmentMetadata:
    return PhysicalEnvironmentMetadata(
        location="Test bench indoor concrete bay",
        surface_material="Anodized aluminum ramp plate",
        ambient_temperature_c=21.5,
        relative_humidity_pct=45.0,
        vehicle_measured_mass_kg=1.42,
        vehicle_mass_uncertainty_kg=0.005,
        battery_voltage_start_v=12.4,
        battery_voltage_end_v=12.1,
    )


def _build_csv_rows(rows: list[dict[str, str]]) -> str:
    cols = [
        "trial_id",
        "incline_deg",
        "incline_uncertainty_deg",
        "climbed",
        "max_distance_m",
        "distance_uncertainty_m",
        "elevation_gain_m",
        "elevation_uncertainty_m",
        "measured_at_iso",
        "run_duration_s",
        "video_ref",
        "notes",
    ]
    lines = [",".join(cols)]
    for r in rows:
        lines.append(",".join(r.get(c, "") for c in cols))
    return "\n".join(lines) + "\n"


def _make_trial_rows(
    *,
    angle_outcomes: list[tuple[float, list[bool]]],
    measured_at_iso: str = "2026-12-08T10:00:00Z",
) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    counter = 0
    for deg, outcomes in angle_outcomes:
        for ok in outcomes:
            counter += 1
            dist = 2.05 if ok else 0.90
            elev = 0.34 if ok else 0.12
            rows.append(
                {
                    "trial_id": f"trial-{counter:02d}",
                    "incline_deg": f"{deg:.2f}",
                    "incline_uncertainty_deg": "0.20",
                    "climbed": "true" if ok else "false",
                    "max_distance_m": f"{dist:.3f}",
                    "distance_uncertainty_m": "0.02",
                    "elevation_gain_m": f"{elev:.3f}",
                    "elevation_uncertainty_m": "0.01",
                    "measured_at_iso": measured_at_iso,
                    "run_duration_s": "2.5",
                    "video_ref": f"videos/run-{counter:02d}.mp4",
                    "notes": "harness unit test row",
                }
            )
    return rows


# ---------------------------------------------------------------------------
# 1. Real MuJoCo Earth simulation prediction tests (zero hardcoded literals)
# ---------------------------------------------------------------------------


def test_preregistered_prediction_uses_earth_body_data_and_real_mujoco(
    earth_prediction: EarthPreregisteredPrediction,
):
    """Prediction reads Earth gravity/atmosphere/friction strictly from data/bodies/earth.json and runs live MuJoCo."""
    earth = load_body("earth")
    assert earth_prediction.planet == "earth"
    assert earth_prediction.earth_body.gravity_m_per_s2 == earth.gravity.value
    assert earth_prediction.earth_body.atmosphere_density_kg_per_m3 == earth.atmosphere_density.value
    assert earth_prediction.earth_body.ground_friction_nominal == earth.ground_friction.value.value
    assert earth_prediction.earth_body.ground_friction_low == earth.ground_friction.distribution.low
    assert earth_prediction.earth_body.ground_friction_high == earth.ground_friction.distribution.high

    assert UNIFORM_GRAVITY_LABEL in earth_prediction.model_labels
    assert GRAVITY_OUT_OF_MODEL_ITEM in earth_prediction.out_of_model_disclosures
    assert earth_prediction.prediction_hash.startswith("sha256:")
    assert earth_prediction.total_wall_time_s > 0.0

    # Real MuJoCo sweep brackets the climb limit between passing lower angles and failing steeper angles
    assert len(earth_prediction.incline_points) == len(M09_DEFAULT_INCLINES_DEG)
    for pt in earth_prediction.incline_points:
        assert pt.nominal_is_verdict is False
        assert pt.nominal_honesty_label == PREVIEW_NOT_VERDICT_LABEL
        assert pt.nominal_end_reason == "completed"
        assert pt.verdict.n_samples == 3
        assert pt.verdict.platform == earth_prediction.platform
        assert pt.nominal_trajectory.platform == earth_prediction.platform

    bracket = earth_prediction.predicted_climb_limit
    assert bracket.bracketed is True
    assert bracket.highest_pass_deg == pytest.approx(14.0)
    assert bracket.lowest_fail_deg == pytest.approx(16.0)
    assert bracket.midpoint_deg == pytest.approx(15.0)
    assert bracket.half_width_deg == pytest.approx(1.0)


# ---------------------------------------------------------------------------
# 2. Honesty invariant: strictly L3_UNVERIFIED / [확인 필요] without real lab data
# ---------------------------------------------------------------------------


def test_without_physical_data_strictly_reports_l3_unverified_and_confirm_needed(
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """Without physical measurements, harness NEVER fabricates trials and reports L3_UNVERIFIED + [확인 필요]."""
    report = earth_harness.compare(earth_prediction, None)
    assert report.status is L3ValidationStatus.L3_UNVERIFIED
    assert report.l3_verified is False
    assert report.go_criterion_passed is None
    assert report.physical_trial_count == 0
    assert report.physical_climb_limit is None
    assert report.angle_comparisons == ()
    assert UNVERIFIED_TAG in report.status_tag
    assert L3_EMPTY_NOTICE in report.status_tag
    assert UNVERIFIED_TAG in report.honesty_summary
    assert L3_EMPTY_NOTICE in report.honesty_summary
    assert L3_UNVERIFIED_HONESTY_LABEL in report.honesty_labels
    assert report.residual_bounds.relative_error is None
    assert report.report_hash.startswith("sha256:")

    # Empty unverified template also remains strictly L3_UNVERIFIED
    tpl = create_unverified_dataset_template(preregistered_prediction_hash=earth_prediction.prediction_hash)
    assert tpl.trials == ()
    assert tpl.provenance_kind is PhysicalDataProvenanceKind.UNCOLLECTED
    report_tpl = earth_harness.compare(earth_prediction, tpl)
    assert report_tpl.status is L3ValidationStatus.L3_UNVERIFIED
    assert report_tpl.l3_verified is False
    assert UNVERIFIED_TAG in report_tpl.status_tag


def test_synthetic_dataset_can_never_become_l3_verified(
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """A dataset tagged synthetic_harness_check ALWAYS remains L3_UNVERIFIED with [확인 필요]."""
    csv_text = _build_csv_rows(
        _make_trial_rows(
            angle_outcomes=[(10.0, [True, True, True]), (14.0, [True, True, True]), (16.0, [False, False, False])]
        )
    )
    synthetic = parse_physical_measurements_csv(
        csv_text,
        dataset_id="synthetic-dry-run",
        provenance_kind=PhysicalDataProvenanceKind.SYNTHETIC_HARNESS_CHECK,
        badge=PhysicalMeasurementBadge.DECLARED,
        preregistered_prediction_hash=earth_prediction.prediction_hash,
    )
    report = earth_harness.compare(earth_prediction, synthetic)
    assert report.status is L3ValidationStatus.L3_UNVERIFIED
    assert report.l3_verified is False
    assert report.go_criterion_passed is None
    assert UNVERIFIED_TAG in report.status_tag
    assert L3_EMPTY_NOTICE in report.honesty_summary


# ---------------------------------------------------------------------------
# 3. CSV / JSON ingestion, calibration & schema validation
# ---------------------------------------------------------------------------


def test_csv_and_json_file_ingestion_and_residual_bounds_within_go(
    tmp_path: Path,
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """Ingests CSV (+ metadata JSON) and standalone JSON, computes uncertainty bounds, and checks 15% Go gate."""
    csv_text = _build_csv_rows(
        _make_trial_rows(
            angle_outcomes=[
                (10.0, [True, True, True]),
                (14.0, [True, True, True]),
                (16.0, [False, False, False]),
                (20.0, [False, False, False]),
            ]
        )
    )
    csv_file = tmp_path / "lab_trials.csv"
    meta_file = tmp_path / "lab_meta.json"
    csv_file.write_text(csv_text, encoding="utf-8")
    meta_payload = {
        "dataset_id": "earth-lab-session-01",
        "provenance_kind": "real_physical_lab",
        "badge": "measured",
        "operator": "lab-engineer",
        "vehicle_build_id": "kit-4wd-build-01",
        "preregistered_prediction_hash": earth_prediction.prediction_hash,
        "environment": _sample_environment().model_dump(mode="json"),
        "calibrations": [_sample_calibration().model_dump(mode="json")],
        "raw_artifact_refs": ["videos/session-01.mp4", "logs/lab_trials.csv"],
    }
    meta_file.write_text(json.dumps(meta_payload), encoding="utf-8")

    ds_csv = load_physical_measurements_file(csv_file, metadata_path=meta_file)
    assert len(ds_csv.trials) == 12
    assert ds_csv.badge is PhysicalMeasurementBadge.MEASURED

    json_file = tmp_path / "lab_dataset.json"
    json_file.write_text(ds_csv.model_dump_json(), encoding="utf-8")
    ds_json = load_physical_measurements_file(json_file)
    assert ds_json.dataset_hash() == ds_csv.dataset_hash()
    assert parse_physical_measurements_json(ds_csv.model_dump_json()) == ds_csv

    report = earth_harness.compare(earth_prediction, ds_json)
    assert report.status is L3ValidationStatus.L3_VERIFIED_WITHIN_GO
    assert report.l3_verified is True
    assert report.go_criterion_passed is True
    assert report.preregistration_audit.is_preregistered is True
    assert report.preregistration_audit.prediction_precedes_measurement is True
    assert report.preregistration_audit.prediction_hash_matches_dataset is True
    assert len(report.angle_comparisons) == 4
    assert all(cmp.sufficient_repeat_trials for cmp in report.angle_comparisons)

    rb = report.residual_bounds
    assert rb.predicted_limit_deg == pytest.approx(15.0)
    assert rb.physical_limit_deg == pytest.approx(15.0)
    assert rb.signed_residual_deg == pytest.approx(0.0)
    assert rb.relative_error == pytest.approx(0.0)
    assert rb.physical_sensor_uncertainty_deg == pytest.approx(0.2)
    assert rb.combined_uncertainty_rss_deg == pytest.approx(math.sqrt(2.04))
    assert rb.combined_uncertainty_worst_case_deg == pytest.approx(2.2)
    assert rb.within_go_threshold_point is True
    assert rb.residual_within_combined_uncertainty is True
    assert rb.go_threshold_relative_error == pytest.approx(MAX_RELATIVE_ERROR_PROPOSED)


def test_exceeding_15_percent_go_threshold_reports_l3_failed(
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """When physical climb limit differs by > 15% from pre-registered prediction, reports L3_FAILED_EXCEEDS_GO."""
    csv_text = _build_csv_rows(
        _make_trial_rows(
            angle_outcomes=[
                (10.0, [True, True, True]),
                (12.0, [False, False, False]),
                (14.0, [False, False, False]),
            ]
        )
    )
    ds = parse_physical_measurements_csv(
        csv_text,
        dataset_id="earth-lab-exceeds-go",
        provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB,
        badge=PhysicalMeasurementBadge.MEASURED,
        operator="lab-engineer",
        vehicle_build_id="kit-4wd-build-02",
        preregistered_prediction_hash=earth_prediction.prediction_hash,
        environment=_sample_environment(),
        calibrations=(_sample_calibration(),),
        raw_artifact_refs=("videos/session-02.mp4",),
    )
    report = earth_harness.compare(earth_prediction, ds)
    assert report.status is L3ValidationStatus.L3_FAILED_EXCEEDS_GO
    assert report.l3_verified is True
    assert report.go_criterion_passed is False
    assert report.residual_bounds.relative_error == pytest.approx(4.0 / 11.0)
    assert report.residual_bounds.within_go_threshold_point is False
    assert report.residual_bounds.signed_residual_deg == pytest.approx(4.0)


def test_incomplete_physical_bracket_reports_l3_incomplete_with_confirm_needed(
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """If physical trials all pass (no failing angle observed), climb limit is unbracketed -> L3_INCOMPLETE_MEASUREMENT."""
    csv_text = _build_csv_rows(_make_trial_rows(angle_outcomes=[(10.0, [True, True, True])]))
    ds = parse_physical_measurements_csv(
        csv_text,
        dataset_id="earth-lab-unbracketed",
        provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB,
        badge=PhysicalMeasurementBadge.MEASURED,
        operator="lab-engineer",
        vehicle_build_id="kit-4wd-build-03",
        preregistered_prediction_hash=earth_prediction.prediction_hash,
        environment=_sample_environment(),
        calibrations=(_sample_calibration(),),
        raw_artifact_refs=("videos/session-03.mp4",),
    )
    report = earth_harness.compare(earth_prediction, ds)
    assert report.status is L3ValidationStatus.L3_INCOMPLETE_MEASUREMENT
    assert report.l3_verified is False
    assert report.go_criterion_passed is None
    assert UNVERIFIED_TAG in report.status_tag


# ---------------------------------------------------------------------------
# 4. Pre-registration integrity: "보정 뒤 수치를 검증이라 부르지 않는다"
# ---------------------------------------------------------------------------


def test_post_hoc_tuned_or_late_prediction_disqualified_from_l3_validation(
    earth_harness: EarthPhysicalValidation,
    earth_prediction: EarthPreregisteredPrediction,
):
    """Post-hoc tuned predictions or predictions timestamped after measurement are disqualified as POST_HOC_CALIBRATION_ONLY."""
    csv_text = _build_csv_rows(
        _make_trial_rows(
            angle_outcomes=[(10.0, [True, True, True]), (14.0, [True, True, True]), (16.0, [False, False, False])],
            measured_at_iso="2026-12-08T10:00:00Z",
        )
    )
    base_kwargs = dict(
        dataset_id="earth-lab-prereg-test",
        provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB,
        badge=PhysicalMeasurementBadge.MEASURED,
        operator="lab-engineer",
        vehicle_build_id="kit-4wd-build-04",
        environment=_sample_environment(),
        calibrations=(_sample_calibration(),),
        raw_artifact_refs=("videos/session-04.mp4",),
    )

    # Case A: prediction explicitly flagged post_hoc_tuned=True
    tuned_pred = earth_prediction.model_copy(update={"post_hoc_tuned": True})
    ds_a = parse_physical_measurements_csv(
        csv_text, preregistered_prediction_hash=tuned_pred.prediction_hash, **base_kwargs
    )
    rep_a = earth_harness.compare(tuned_pred, ds_a)
    assert rep_a.status is L3ValidationStatus.POST_HOC_CALIBRATION_ONLY
    assert rep_a.l3_verified is False
    assert rep_a.go_criterion_passed is False
    assert L3_POST_HOC_DISQUALIFIED_LABEL in rep_a.honesty_labels

    # Case B: prediction timestamp is AFTER physical measurement
    late_pred = earth_prediction.model_copy(update={"preregistered_at_iso": "2026-12-09T12:00:00Z"})
    ds_b = parse_physical_measurements_csv(
        csv_text, preregistered_prediction_hash=late_pred.prediction_hash, **base_kwargs
    )
    rep_b = earth_harness.compare(late_pred, ds_b)
    assert rep_b.status is L3ValidationStatus.POST_HOC_CALIBRATION_ONLY
    assert rep_b.preregistration_audit.prediction_precedes_measurement is False
    assert rep_b.l3_verified is False

    # Case C: dataset prediction_hash mismatch
    ds_c = parse_physical_measurements_csv(
        csv_text,
        preregistered_prediction_hash="sha256:" + "0" * 64,
        **base_kwargs,
    )
    rep_c = earth_harness.compare(earth_prediction, ds_c)
    assert rep_c.status is L3ValidationStatus.POST_HOC_CALIBRATION_ONLY
    assert rep_c.preregistration_audit.prediction_hash_matches_dataset is False


# ---------------------------------------------------------------------------
# 5. Strict validation errors & helper edge cases
# ---------------------------------------------------------------------------


def test_real_lab_dataset_rejects_missing_calibration_or_placeholders():
    """real_physical_lab datasets MUST supply calibration for incline_angle, badge='measured', and non-placeholder provenance."""
    csv_text = _build_csv_rows(_make_trial_rows(angle_outcomes=[(10.0, [True])]))
    with pytest.raises(ValidationError, match="calibration"):
        parse_physical_measurements_csv(
            csv_text,
            dataset_id="bad-no-cal",
            provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB,
            badge=PhysicalMeasurementBadge.MEASURED,
            operator="engineer",
            vehicle_build_id="car-1",
            environment=_sample_environment(),
            calibrations=(),
            raw_artifact_refs=("video.mp4",),
        )
    with pytest.raises(ValidationError, match="measured"):
        parse_physical_measurements_csv(
            csv_text,
            dataset_id="bad-badge",
            provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB,
            badge=PhysicalMeasurementBadge.DECLARED,
            operator="engineer",
            vehicle_build_id="car-1",
            environment=_sample_environment(),
            calibrations=(_sample_calibration(),),
            raw_artifact_refs=("video.mp4",),
        )
    with pytest.raises(ValueError, match="missing required columns"):
        parse_physical_measurements_csv(
            "trial_id,incline_deg\nt1,10.0\n",
            dataset_id="bad-cols",
            provenance_kind=PhysicalDataProvenanceKind.SYNTHETIC_HARNESS_CHECK,
            badge=PhysicalMeasurementBadge.DECLARED,
        )


def test_compute_climb_limit_bracket_edge_cases():
    b_empty = compute_climb_limit_bracket([])
    assert b_empty.bracketed is False
    b_all_fail = compute_climb_limit_bracket([(5.0, 0.0), (10.0, 0.0)])
    assert b_all_fail.bracketed is False and b_all_fail.lowest_fail_deg == pytest.approx(5.0)
    b_all_pass = compute_climb_limit_bracket([(5.0, 1.0), (10.0, 0.75)])
    assert b_all_pass.bracketed is False and b_all_pass.highest_pass_deg == pytest.approx(10.0)
    b_ok = compute_climb_limit_bracket([(10.0, 1.0), (12.0, 0.67), (15.0, 0.33), (20.0, 0.0)])
    assert b_ok.bracketed is True
    assert b_ok.highest_pass_deg == pytest.approx(12.0)
    assert b_ok.lowest_fail_deg == pytest.approx(15.0)
    assert b_ok.midpoint_deg == pytest.approx(13.5)
    assert b_ok.half_width_deg == pytest.approx(1.5)


def test_protocol_doc_exists_and_contains_honesty_markers():
    repo_root = Path(__file__).resolve().parents[3]
    doc_path = repo_root / "docs" / "process" / "earth-physical-validation.md"
    assert doc_path.is_file()
    text = doc_path.read_text(encoding="utf-8")
    assert "[확인 필요]" in text
    assert "L3_UNVERIFIED" in text
    assert "보정 뒤 수치를 검증이라 부르지 않는다" in text
    assert "data/bodies/earth.json" in text
    assert "15%" in text
