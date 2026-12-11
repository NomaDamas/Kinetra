"""SP-07 (#809): Tests for competition flight-log CSV import, prediction-vs-log error report
(M-09 harness style), `[제안]`-only calibration suggestions, and CB-03 safety guards.

Run with:
    uv run pytest packages/judge/tests/test_space_flight_log.py -q
"""

from __future__ import annotations

import ast
import json
import math
from pathlib import Path

import pytest

from kinetra_core.bodies import load_body
from kinetra_engine.space.water_rocket import WaterRocketConfig, simulate_water_rocket
from kinetra_judge.space_flight_log import (
    POST_HOC_DISQUALIFIED_LABEL,
    PREVIEW_NOT_VERDICT_LABEL,
    SUGGESTION_LABEL,
    UNVERIFIED_TAG,
    FlightAccelUnit,
    FlightAltitudeUnit,
    FlightComparisonThresholds,
    FlightLogError,
    FlightLogMeasurementBadge,
    FlightLogProvenanceKind,
    FlightLogValidationStatus,
    FlightTimeUnit,
    PropellantFormulationRejectedError,
    SpaceSafetyLineError,
    build_predicted_profile,
    compare_prediction_vs_flight_log,
    flight_log_report_to_json,
    load_flight_log_csv_file,
    parse_flight_log_csv,
    prediction_from_water_rocket_result,
)

REPO = Path(__file__).resolve().parents[3]


def _make_synthetic_csv_from_profile(
    profile,
    *,
    alt_scale: float = 1.0,
    alt_offset: float = 0.0,
    acc_scale: float = 1.0,
    time_shift: float = 0.0,
    stride: int = 1,
) -> str:
    lines = ["time_s,altitude_m,accel_m_s2"]
    for idx, s in enumerate(profile.samples):
        if idx % stride != 0 and idx != len(profile.samples) - 1:
            continue
        t = s.t_s + time_shift
        if t < 0.0:
            continue
        h = s.altitude_m * alt_scale + alt_offset
        a = s.accel_m_s2 * acc_scale
        lines.append(f"{t:.6f},{h:.6f},{a:.6f}")
    return "\n".join(lines) + "\n"


def _simple_ballistic_prediction(
    *,
    prediction_id: str = "pred-ballistic-01",
    preregistered_at_iso: str | None = "2026-12-01T00:00:00Z",
    prediction_commit_sha: str | None = "abcdef0123456789abcdef0123456789abcdef01",
    post_hoc_tuned: bool = False,
):
    """Smooth analytic vertical flight (apogee = 100 m at t = 4.0 s) using Earth g0 from data/bodies."""
    g0 = load_body("earth").gravity.value
    # Boost 0..1 s: a = +3*g0 -> v(1) = 3*g0, h(1) = 1.5*g0
    # Coast 1..4 s: a = -g0 -> v(t) = 3*g0 - g0*(t-1), apogee at t = 4.0 s, h_max = 1.5*g0 + 4.5*g0 = 6*g0
    ts = [i * 0.1 for i in range(61)]  # 0.0 .. 6.0 s
    hs: list[float] = []
    accs: list[float] = []
    for t in ts:
        if t <= 1.0:
            a = 3.0 * g0
            h = 0.5 * a * t * t
        else:
            dt = t - 1.0
            a = -g0
            h = max(0.0, 1.5 * g0 + 3.0 * g0 * dt - 0.5 * g0 * dt * dt)
        hs.append(h)
        accs.append(a)
    return build_predicted_profile(
        prediction_id=prediction_id,
        times_s=ts,
        altitudes_m=hs,
        accels_m_s2=accs,
        planet="earth",
        model_source="SP-07 unit ballistic profile",
        preregistered_at_iso=preregistered_at_iso,
        prediction_commit_sha=prediction_commit_sha,
        post_hoc_tuned=post_hoc_tuned,
    )


# ---------------------------------------------------------------------------
# 1. Synthetic flight log round-trip (including SP-03 water rocket integration)
# ---------------------------------------------------------------------------


def test_synthetic_log_roundtrip_zero_error_and_stays_unverified():
    pred = _simple_ballistic_prediction()
    csv_text = _make_synthetic_csv_from_profile(pred)
    log = parse_flight_log_csv(
        csv_text,
        log_id="synth-roundtrip-01",
        provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
        source="SP-07 synthetic round-trip test fixture",
        license="MIT",
    )

    report = compare_prediction_vs_flight_log(pred, log)
    assert report.status is FlightLogValidationStatus.SYNTHETIC_ONLY
    assert report.l3_verified is False
    assert UNVERIFIED_TAG in report.status_tag
    assert UNVERIFIED_TAG in report.honesty_summary
    assert PREVIEW_NOT_VERDICT_LABEL in report.honesty_labels
    assert report.mismatch_detected is False
    assert report.metrics is not None
    assert report.metrics.altitude_rmse_m < 1e-5
    assert report.metrics.accel_rmse_m_s2 < 1e-5
    assert abs(report.metrics.apogee_delta_m) < 1e-5
    assert abs(report.metrics.time_to_apogee_delta_s) < 1e-5
    assert report.calibration_suggestions == ()
    assert report.suggestions_auto_applied is False

    # JSON export round-trips cleanly
    raw_json = flight_log_report_to_json(report)
    parsed = json.loads(raw_json)
    assert parsed["suggestions_auto_applied"] is False
    assert parsed["l3_verified"] is False


def test_sp03_water_rocket_prediction_to_synthetic_csv_roundtrip():
    cfg = WaterRocketConfig(
        bottle_volume_m3=0.002,
        water_volume_m3=0.0007,
        gauge_pressure_pa=350_000.0,
        nozzle_diameter_m=0.009,
        nozzle_cd=0.82,
        dry_mass_kg=0.14,
        drag_coefficient=0.45,
        frontal_area_m2=0.0086,
        planet_id="earth",
    )
    wr_res = simulate_water_rocket(cfg)
    pred = prediction_from_water_rocket_result(wr_res, prediction_id="wr-earth-pred-01")
    csv_text = _make_synthetic_csv_from_profile(pred, stride=5)
    log = parse_flight_log_csv(
        csv_text,
        log_id="wr-synth-log-01",
        provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
        source="SP-03 water rocket synthetic flight log round-trip",
        license="CC0-1.0",
    )
    report = compare_prediction_vs_flight_log(pred, log)
    assert report.metrics is not None
    assert report.metrics.altitude_rmse_m < 0.05
    assert abs(report.metrics.apogee_delta_m) < 0.05
    assert report.mismatch_detected is False
    assert report.status is FlightLogValidationStatus.SYNTHETIC_ONLY
    assert report.l3_verified is False


def test_declared_unit_conversion_ms_ft_g_matches_si():
    g0 = load_body("earth").gravity.value
    ft_per_m = 1.0 / 0.3048

    pred = _simple_ballistic_prediction()
    lines = ["time_ms,altitude_ft,accel_g"]
    for s in pred.samples:
        lines.append(f"{s.t_s * 1000.0:.4f},{s.altitude_m * ft_per_m:.6f},{s.accel_m_s2 / g0:.6f}")
    csv_text = "\n".join(lines) + "\n"

    log = parse_flight_log_csv(
        csv_text,
        log_id="imperial-units-check",
        provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
        source="Unit conversion verification log",
        license="CC0-1.0",
    )
    assert log.declared_units.time is FlightTimeUnit.MS
    assert log.declared_units.altitude is FlightAltitudeUnit.FT
    assert log.declared_units.acceleration is FlightAccelUnit.G0

    report = compare_prediction_vs_flight_log(pred, log)
    assert report.metrics is not None
    assert report.metrics.altitude_rmse_m < 1e-3
    assert report.metrics.accel_rmse_m_s2 < 1e-3
    assert abs(report.metrics.apogee_delta_m) < 1e-3


def test_undeclared_units_in_flight_log_csv_rejected():
    bare_csv = "time,altitude,acceleration\n0.0,0.0,20.0\n0.5,2.5,15.0\n1.0,10.0,-9.8\n"
    with pytest.raises(FlightLogError, match="MUST declare units"):
        parse_flight_log_csv(
            bare_csv,
            log_id="missing-units",
            provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
            source="Altimeter log",
            license="MIT",
        )


# ---------------------------------------------------------------------------
# 2. Mismatch detection & [제안]-only non-auto-applied calibration suggestions
# ---------------------------------------------------------------------------


def test_mismatch_detection_and_proposal_only_suggestions_never_auto_applied():
    pred = _simple_ballistic_prediction()
    pred_hash_before = pred.prediction_hash
    pred_apogee_before = pred.apogee_m

    # Simulated real competition flight that reached 30% lower apogee, lower peak accel, and shifted peak time
    mismatch_csv = _make_synthetic_csv_from_profile(
        pred,
        alt_scale=0.70,
        acc_scale=0.60,
        time_shift=1.2,
    )
    log = parse_flight_log_csv(
        mismatch_csv,
        log_id="comp-2026-mismatch",
        provenance_kind=FlightLogProvenanceKind.REAL_FLIGHT_LOG,
        source="KARA Competition Altimeter SD Card #07",
        license="CC-BY-4.0",
        recorded_at_iso="2026-12-05T11:30:00Z",
        preregistered_prediction_hash=pred.prediction_hash,
    )
    report = compare_prediction_vs_flight_log(pred, log)

    assert report.status is FlightLogValidationStatus.MISMATCH_DETECTED
    assert report.mismatch_detected is True
    assert report.l3_verified is False
    assert report.metrics is not None
    assert report.metrics.apogee_delta_m > 0.0
    assert report.metrics.apogee_rel_error is not None and report.metrics.apogee_rel_error > 0.15
    assert abs(report.metrics.time_to_apogee_delta_s) > 1.0
    assert report.metrics.accel_rmse_m_s2 > 5.0
    assert len(report.metrics.mismatch_reasons) >= 3

    # Calibration suggestions exist, carry [제안], and are NEVER auto-applied
    assert len(report.calibration_suggestions) >= 3
    assert report.suggestions_auto_applied is False
    params_suggested = {s.parameter for s in report.calibration_suggestions}
    assert "drag_coefficient" in params_suggested
    assert "thrust_scale_declared" in params_suggested
    assert "sensor_timing_offset_s" in params_suggested
    for s in report.calibration_suggestions:
        assert s.label == SUGGESTION_LABEL
        assert s.auto_applied is False
        assert SUGGESTION_LABEL in s.rationale

    # Original prediction is completely untouched (frozen & never mutated)
    assert pred.prediction_hash == pred_hash_before
    assert pred.apogee_m == pred_apogee_before


# ---------------------------------------------------------------------------
# 3. M-09 harness rules: pre-registration audit, post-hoc disqualification, empty log
# ---------------------------------------------------------------------------


def test_real_preregistered_log_within_threshold_passes_honestly():
    pred = _simple_ballistic_prediction(
        preregistered_at_iso="2026-12-01T00:00:00Z",
        prediction_commit_sha="1234567890abcdef1234567890abcdef12345678",
    )
    # Slight 3% realistic difference well within default thresholds
    csv_text = _make_synthetic_csv_from_profile(pred, alt_scale=0.97, acc_scale=0.98)
    log = parse_flight_log_csv(
        csv_text,
        log_id="comp-2026-flight-ok",
        provenance_kind=FlightLogProvenanceKind.REAL_FLIGHT_LOG,
        source="University Rocketry Competition Log #03",
        license="CC-BY-4.0",
        recorded_at_iso="2026-12-05T14:00:00Z",
        sensor_model="Barometric Altimeter + 3-axis IMU",
        preregistered_prediction_hash=pred.prediction_hash,
    )
    report = compare_prediction_vs_flight_log(pred, log)
    assert report.status is FlightLogValidationStatus.VERIFIED_WITHIN_THRESHOLD
    assert report.l3_verified is True
    assert report.mismatch_detected is False
    assert report.preregistration_audit.is_preregistered is True
    assert report.preregistration_audit.prediction_hash_matches_log is True
    assert report.preregistration_audit.prediction_precedes_measurement is True


def test_post_hoc_tuned_prediction_disqualified_m09_style():
    pred = _simple_ballistic_prediction(post_hoc_tuned=True)
    csv_text = _make_synthetic_csv_from_profile(pred)
    log = parse_flight_log_csv(
        csv_text,
        log_id="comp-2026-posthoc",
        provenance_kind=FlightLogProvenanceKind.REAL_FLIGHT_LOG,
        source="University Rocketry Competition Log #04",
        license="CC-BY-4.0",
        recorded_at_iso="2026-12-05T14:00:00Z",
        preregistered_prediction_hash=pred.prediction_hash,
    )
    report = compare_prediction_vs_flight_log(pred, log)
    assert report.status is FlightLogValidationStatus.POST_HOC_CALIBRATION_ONLY
    assert report.l3_verified is False
    assert POST_HOC_DISQUALIFIED_LABEL in report.honesty_summary


def test_empty_log_returns_honest_unverified_report(tmp_path: Path):
    pred = _simple_ballistic_prediction()
    report = compare_prediction_vs_flight_log(pred, None)
    assert report.status is FlightLogValidationStatus.UNVERIFIED_NO_LOG
    assert report.l3_verified is False
    assert report.metrics is None
    assert UNVERIFIED_TAG in report.status_tag

    # Also test disk file loader
    p = tmp_path / "flight.csv"
    p.write_text(_make_synthetic_csv_from_profile(pred), encoding="utf-8")
    loaded = load_flight_log_csv_file(
        p,
        provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
        source="Disk CSV synthetic test",
        license="MIT",
    )
    assert loaded.log_id == "flight"
    assert len(loaded.samples) == len(pred.samples)


# ---------------------------------------------------------------------------
# 4. Provenance rejection & CB-03 weapon / propellant guards
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_source,bad_license",
    [
        ("", "CC-BY-4.0"),
        ("TBD", "CC-BY-4.0"),
        ("출처 없음", "CC-BY-4.0"),
        ("Altimeter Log", ""),
        ("Altimeter Log", "NONE"),
        ("Altimeter Log", "CC-BY-NC-4.0"),
    ],
)
def test_flight_log_provenance_rejection(bad_source, bad_license):
    csv_text = "time_s,altitude_m,accel_m_s2\n0.0,0.0,20.0\n0.5,5.0,-9.8\n"
    with pytest.raises((FlightLogError, ValueError)):
        parse_flight_log_csv(
            csv_text,
            log_id="bad-prov",
            provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
            source=bad_source,
            license=bad_license,
        )


@pytest.mark.parametrize(
    "bad_input",
    [
        "ICBM Flight Test Log",
        "Tomahawk Missile Telemetry",
        "탄도 미사일 비행 기록",
        "APCP ammonium perchlorate propellant recipe",
        "추진제 배합 실험 로그",
    ],
)
def test_flight_log_weapon_and_propellant_guard(bad_input):
    csv_text = "time_s,altitude_m,accel_m_s2\n0.0,0.0,20.0\n0.5,5.0,-9.8\n"
    with pytest.raises(SpaceSafetyLineError):
        parse_flight_log_csv(
            csv_text,
            log_id="edu-log",
            provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
            source=bad_input,
            license="MIT",
        )

    # Propellant-formulation column rejected in CSV header
    bad_col_csv = "time_s,altitude_m,accel_m_s2,propellant_formula\n0.0,0.0,20.0,mix\n0.5,5.0,-9.8,mix\n"
    with pytest.raises(PropellantFormulationRejectedError):
        parse_flight_log_csv(
            bad_col_csv,
            log_id="edu-log",
            provenance_kind=FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK,
            source="Club Altimeter Log",
            license="MIT",
        )


def test_no_pvp_code_shared_in_space_flight_log():
    src = (REPO / "packages" / "judge" / "src" / "kinetra_judge" / "space_flight_log.py").read_text(encoding="utf-8")
    tree = ast.parse(src)
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split(".")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert "pvp" not in mod.split(".")
            for alias in node.names:
                assert alias.name != "pvp"
