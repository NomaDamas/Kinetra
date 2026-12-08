"""K-03: measured-hardware calibration loop tests.

Verifies:
- Refusal (`CalibrationRefusedError`) when `hardware_log` is `None`, empty, has only non-dynamic
  channels (`pwm_duty` only), has non-overlapping timestamps, or when the project has no motors.
- Refusal of incomplete projects (`ProjectIncomplete`).
- Accurate bounded MAP recovery of:
  1. Motor damping scale (`motor_damping_scale`)
  2. Friction scale (`friction_scale`)
  3. Root mass offset (`mass_offset_kg`)
  4. Joint multi-parameter residual fitting across friction + motor damping + mass offset
  producing substantial before->after RMSE improvement and truthful before/after comparison reports.
- V5 provenance compliance: every calibrated row in `calibrated_assumptions` and
  `updated_assumptions` carries `Badge.DECLARED`, structured `Source` referencing the hardware log
  (`hardware_kit_id`, `run_label`, `source_ref`, `declared_by`, `declared_at`), and a bounded
  `NormalDistribution` whose mean/clip bounds contain the nominal value.
- Existing unrelated `AssumptionTable` entries are preserved; re-calibration updates calibrated keys
  deterministically (and respects `update_existing_assumptions=False`).
- Already-aligned telemetry (`ALREADY_ALIGNED`) stays near baseline with zero/negligible error.
- Bound-hitting behavior triggers explicit `[확인 필요]` label and `Confidence.LOW` honesty guard.
- Determinism: identical inputs and permuted projects with identical `project_hash` produce
  byte-identical `calibration_report_to_json` output.
- Works on both `Project.drive-car.json` (smooth rolling with battery + thruster + motors) and
  `Project.four-wheel-car.json` (high-slip contact regime), without any hardcoded gravity or
  liquid density literals.
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    Confidence,
    NormalDistribution,
    Project,
    ProjectIncomplete,
    RecordedControl,
    Unit,
    canonical_order,
    project_hash,
)
from kinetra_core.break_window import MAX_TIMESTEP_S
from kinetra_engine.kit.bom import BADGE_VERIFY_TAG
from kinetra_engine.kit.calibration import (
    AFTER_MEASURED_LABEL,
    BEFORE_LABEL,
    CALIBRATION_FORMAT,
    CALIBRATION_SCHEMA_VERSION,
    CALIBRATION_SCOPE_NOTE,
    KEY_FRICTION_SCALE,
    KEY_MASS_OFFSET_KG,
    KEY_MOTOR_DAMPING_SCALE,
    CalibrationError,
    CalibrationParameterName,
    CalibrationPriorSpec,
    CalibrationRefusedError,
    CalibrationStatus,
    ParameterPrior,
    _simulate_calibrated_telemetry,
    calibrate_from_hardware_log,
    calibration_report_to_json,
)
from kinetra_engine.kit.control_transfer import (
    NO_ROBOT_LEARNING_SCOPE_NOTE,
    ChannelTelemetry,
    ComparisonStatus,
    HardwareTelemetryLog,
    TelemetryQuantity,
    TelemetrySample,
)
from kinetra_engine.run.preview import compile_project

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"

# Smooth rolling bench duty for drive-car (avoids full-throttle tire spinout so all 3 parameters are identifiable)
_DRIVE_CAR_BENCH_CONTROLS = (
    RecordedControl(tick=0, channel="drive-motor-rl", value=0.35),
    RecordedControl(tick=0, channel="drive-motor-rr", value=0.35),
)


def _load(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


def _reversed_project(project: Project) -> Project:
    data = project.model_dump(mode="json")
    d = data["design"]
    for key in ("materials", "parts", "instances", "joints", "actuators"):
        d[key] = list(reversed(d[key]))
    for part in d["parts"]:
        part["parameters"] = list(reversed(part["parameters"]))
    d["schedule"]["entries"] = list(reversed(d["schedule"]["entries"]))
    return Project.model_validate(data)


def _make_measured_bench_log(
    project: Project,
    *,
    friction_scale: float = 1.0,
    motor_damping_scale: float = 1.0,
    mass_offset_kg: float = 0.0,
    duration_s: float = 0.35,
    sample_rate_hz: int = 50,
    recorded_controls: tuple[RecordedControl, ...] = (),
    run_label: str = "bench-run-01",
    hardware_kit_id: str = "kit-car-alpha",
    source_ref: str = "Bench dynamometer & wheel encoder log #2026-12-08-A",
    recorded_at: str | None = "2026-12-08T09:30:00Z",
    keep_quantities: set[TelemetryQuantity] | None = None,
) -> HardwareTelemetryLog:
    """Generate a deterministic bench-log fixture with known ground-truth parameter perturbations."""
    ordered = canonical_order(project)
    compiled = compile_project(ordered, timestep_s=MAX_TIMESTEP_S)
    sim_truth = _simulate_calibrated_telemetry(
        compiled,
        project_hash(ordered),
        friction_scale=friction_scale,
        motor_damping_scale=motor_damping_scale,
        mass_offset_kg=mass_offset_kg,
        sample_rate_hz=sample_rate_hz,
        duration_s=duration_s,
        dt=MAX_TIMESTEP_S,
        seed=0,
        recorded_controls=recorded_controls,
    )
    channels = (
        tuple(ch for ch in sim_truth.channels if ch.quantity in keep_quantities)
        if keep_quantities is not None
        else sim_truth.channels
    )
    return HardwareTelemetryLog(
        run_label=run_label,
        hardware_kit_id=hardware_kit_id,
        source_ref=source_ref,
        recorded_at=recorded_at,
        sample_rate_hz=float(sample_rate_hz),
        channels=channels,
    )


# --- V1 / V5 refusal tests ----------------------------------------------------------------------------------


def test_refuses_calibration_without_real_hardware_log():
    project = _load("Project.four-wheel-car.json")

    with pytest.raises(CalibrationRefusedError, match=r"\[확인 필요\]"):
        calibrate_from_hardware_log(project, None, duration_s=0.2)

    # Empty channels list
    empty_log = HardwareTelemetryLog(
        run_label="empty-run",
        hardware_kit_id="kit-car-alpha",
        source_ref="Empty test log",
        channels=(),
    )
    with pytest.raises(CalibrationRefusedError, match=r"\[확인 필요\]"):
        calibrate_from_hardware_log(project, empty_log, duration_s=0.2)

    # Channels present but all empty samples
    zero_samples_log = HardwareTelemetryLog(
        run_label="zero-samples",
        hardware_kit_id="kit-car-alpha",
        source_ref="Empty samples log",
        channels=(
            ChannelTelemetry(
                channel_id="drive-motor-l:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit="rad/s",
                samples=(),
            ),
        ),
    )
    with pytest.raises(CalibrationRefusedError, match=r"\[확인 필요\]"):
        calibrate_from_hardware_log(project, zero_samples_log, duration_s=0.2)


def test_refuses_calibration_when_no_dynamic_overlap_or_no_motors():
    project = _load("Project.four-wheel-car.json")

    # Only pwm_duty channel (input command, not dynamic output)
    pwm_only = _make_measured_bench_log(
        project,
        duration_s=0.2,
        keep_quantities={TelemetryQuantity.PWM_DUTY},
    )
    with pytest.raises(CalibrationRefusedError, match="동역학 출력 채널"):
        calibrate_from_hardware_log(project, pwm_only, duration_s=0.2)

    # Non-overlapping time window
    shifted = HardwareTelemetryLog(
        run_label="future-window",
        hardware_kit_id="kit-car-alpha",
        source_ref="Non-overlapping log",
        channels=(
            ChannelTelemetry(
                channel_id="drive-motor-l:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit="rad/s",
                samples=(
                    TelemetrySample(time_s=10.0, value=5.0),
                    TelemetrySample(time_s=10.1, value=6.0),
                ),
            ),
        ),
    )
    with pytest.raises(CalibrationRefusedError, match="동역학 출력 채널"):
        calibrate_from_hardware_log(project, shifted, duration_s=0.2)

    # Project without motors
    skeleton = _load("Project.structural-skeleton.json")
    any_log = _make_measured_bench_log(project, duration_s=0.2)
    with pytest.raises(CalibrationRefusedError, match="모터 액추에이터"):
        calibrate_from_hardware_log(skeleton, any_log, duration_s=0.2)


def test_refuses_incomplete_project_and_invalid_inputs():
    project = _load("Project.four-wheel-car.json")
    hw_log = _make_measured_bench_log(project, duration_s=0.2)

    # Incomplete project refused with ProjectIncomplete
    data = project.model_dump(mode="json")
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != "wheel"]
    incomplete = Project.model_validate(data)
    with pytest.raises(ProjectIncomplete):
        calibrate_from_hardware_log(incomplete, hw_log, duration_s=0.2)

    # Unit/quantity mismatch refused
    bad_unit_log = HardwareTelemetryLog(
        run_label="bad-unit",
        hardware_kit_id="kit-car-alpha",
        source_ref="Bad unit log",
        channels=(
            ChannelTelemetry(
                channel_id="drive-motor-l:joint_velocity",
                quantity=TelemetryQuantity.MOTOR_TORQUE,
                unit="N*m",
                samples=(
                    TelemetrySample(time_s=0.0, value=1.0),
                    TelemetrySample(time_s=0.1, value=1.0),
                ),
            ),
        ),
    )
    with pytest.raises(CalibrationError, match="unit/quantity mismatch"):
        calibrate_from_hardware_log(project, bad_unit_log, duration_s=0.2)

    # All parameters disabled refused by schema
    with pytest.raises(ValidationError, match="at least one calibration parameter"):
        CalibrationPriorSpec(
            friction_scale=ParameterPrior(mean=1.0, std=0.2, low=0.2, high=2.0, enabled=False),
            motor_damping_scale=ParameterPrior(mean=1.0, std=0.2, low=0.2, high=2.0, enabled=False),
            mass_offset_kg=ParameterPrior(mean=0.0, std=0.2, low=-0.4, high=1.0, enabled=False),
        )

    # Invalid sample_rate_hz / declared_at naive datetime / blank declared_by
    with pytest.raises(CalibrationError, match="sample_rate_hz"):
        calibrate_from_hardware_log(project, hw_log, sample_rate_hz=0, duration_s=0.2)
    with pytest.raises(CalibrationError, match="timezone-aware"):
        calibrate_from_hardware_log(project, hw_log, duration_s=0.2, declared_at=datetime(2026, 12, 8, 12, 0, 0))
    with pytest.raises(CalibrationError, match="declared_by"):
        calibrate_from_hardware_log(project, hw_log, duration_s=0.2, declared_by="   ")


# --- single-parameter and joint MAP recovery & before/after improvement ------------------------------------


def test_calibrates_motor_damping_scale_and_reduces_residual():
    project = _load("Project.drive-car.json")
    true_damping_scale = 1.45
    hw_log = _make_measured_bench_log(
        project,
        motor_damping_scale=true_damping_scale,
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
    )

    priors = CalibrationPriorSpec(
        friction_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5, enabled=False),
        motor_damping_scale=ParameterPrior(mean=1.0, std=0.6, low=0.2, high=3.0, enabled=True),
        mass_offset_kg=ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0, enabled=False),
    )

    report = calibrate_from_hardware_log(
        project,
        hw_log,
        priors=priors,
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=40,
    )

    assert report.format == CALIBRATION_FORMAT
    assert report.schema_version == CALIBRATION_SCHEMA_VERSION
    assert report.status is CalibrationStatus.IMPROVED
    assert report.improved is True
    assert report.before_aggregate_rmse > 0.5
    assert report.after_aggregate_rmse < 0.05 * report.before_aggregate_rmse
    assert report.aggregate_rmse_delta < 0.0
    assert report.aggregate_rmse_reduction_ratio is not None and report.aggregate_rmse_reduction_ratio > 0.95

    by_name = {p.name: p for p in report.parameters}
    damp = by_name[CalibrationParameterName.MOTOR_DAMPING_SCALE]
    assert damp.enabled is True
    assert damp.before_value == pytest.approx(1.0)
    assert damp.after_value == pytest.approx(true_damping_scale, abs=0.03)
    assert 0.0 < damp.posterior_std < damp.prior_std
    assert damp.hit_bound is False
    assert damp.badge is Badge.DECLARED

    # Disabled parameters stay at baseline
    assert by_name[CalibrationParameterName.FRICTION_SCALE].after_value == pytest.approx(1.0)
    assert by_name[CalibrationParameterName.MASS_OFFSET_KG].after_value == pytest.approx(0.0)

    # Before & after K-02 comparison reports are explicitly separated and consistent
    assert report.before_comparison.status is ComparisonStatus.COMPARED
    assert report.after_comparison.status is ComparisonStatus.COMPARED
    assert report.before_comparison.aggregate_rmse is not None
    assert report.after_comparison.aggregate_rmse is not None
    assert report.after_comparison.aggregate_rmse < report.before_comparison.aggregate_rmse

    assert BEFORE_LABEL in report.labels
    assert AFTER_MEASURED_LABEL in report.labels
    assert CALIBRATION_SCOPE_NOTE in report.notes
    assert NO_ROBOT_LEARNING_SCOPE_NOTE in report.notes


def test_calibrates_friction_scale_and_mass_offset_individually():
    project = _load("Project.drive-car.json")

    # 1) Friction scale calibration
    true_friction = 0.45
    hw_friction = _make_measured_bench_log(
        project,
        friction_scale=true_friction,
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
    )
    rep_f = calibrate_from_hardware_log(
        project,
        hw_friction,
        priors=CalibrationPriorSpec(
            friction_scale=ParameterPrior(mean=1.0, std=0.6, low=0.2, high=2.5, enabled=True),
            motor_damping_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=3.0, enabled=False),
            mass_offset_kg=ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0, enabled=False),
        ),
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=45,
    )
    f_res = next(p for p in rep_f.parameters if p.name is CalibrationParameterName.FRICTION_SCALE)
    assert rep_f.improved is True
    assert rep_f.after_aggregate_rmse < 0.25 * rep_f.before_aggregate_rmse
    assert f_res.after_value == pytest.approx(true_friction, abs=0.05)

    # 2) Mass offset calibration (verifies mj_setConst propagation even with propellant tank on root body)
    true_mass_offset = 1.2
    hw_mass = _make_measured_bench_log(
        project,
        mass_offset_kg=true_mass_offset,
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
    )
    rep_m = calibrate_from_hardware_log(
        project,
        hw_mass,
        priors=CalibrationPriorSpec(
            friction_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5, enabled=False),
            motor_damping_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=3.0, enabled=False),
            mass_offset_kg=ParameterPrior(mean=0.0, std=2.0, low=-0.5, high=2.0, enabled=True),
        ),
        duration_s=0.35,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=40,
    )
    m_res = next(p for p in rep_m.parameters if p.name is CalibrationParameterName.MASS_OFFSET_KG)
    assert rep_m.improved is True
    assert rep_m.after_aggregate_rmse < 0.15 * rep_m.before_aggregate_rmse
    assert m_res.after_value == pytest.approx(true_mass_offset, abs=0.12)


def test_joint_three_parameter_calibration_and_v5_assumption_table_provenance():
    project = _load("Project.four-wheel-car.json")
    hw_log = _make_measured_bench_log(
        project,
        friction_scale=0.65,
        motor_damping_scale=1.35,
        mass_offset_kg=0.45,
        duration_s=0.35,
        sample_rate_hz=50,
        run_label="field-track-run-07",
        hardware_kit_id="kit-rover-03",
        source_ref="Track bench run #07 wheel encoders + current shunt",
        recorded_at="2026-12-08T10:15:00Z",
    )

    report = calibrate_from_hardware_log(
        project,
        hw_log,
        duration_s=0.35,
        sample_rate_hz=50,
        declared_by="engineer-field-bench",
        max_nfev=60,
    )

    assert report.status is CalibrationStatus.IMPROVED
    assert report.improved is True
    assert report.after_aggregate_rmse < 0.35 * report.before_aggregate_rmse
    assert len(report.calibrated_assumptions) == 3

    # Verify every calibrated assumption row carries Badge.DECLARED, measured provenance, and valid NormalDistribution
    keys = [a.key for a in report.calibrated_assumptions]
    assert keys == [KEY_FRICTION_SCALE, KEY_MOTOR_DAMPING_SCALE, KEY_MASS_OFFSET_KG]

    for row in report.calibrated_assumptions:
        assert row.value.badge is Badge.DECLARED
        assert row.value.source.declared_by == "engineer-field-bench"
        assert row.value.source.declared_at == datetime(2026, 12, 8, 10, 15, 0, tzinfo=timezone.utc)
        assert "kit-rover-03" in row.value.source.ref
        assert "field-track-run-07" in row.value.source.ref
        assert row.value.source.locator is not None and "kit-rover-03" in row.value.source.locator
        assert isinstance(row.distribution, NormalDistribution)
        assert row.distribution.badge is Badge.DECLARED
        assert row.distribution.mean == pytest.approx(row.value.value)
        assert row.distribution.clip_low is not None and row.distribution.clip_high is not None
        assert row.distribution.clip_low <= row.value.value <= row.distribution.clip_high

    # Existing unrelated assumption (`vehicle_mass`) is preserved alongside the 3 new rows
    updated_keys = [a.key for a in report.updated_assumptions.assumptions]
    assert "vehicle_mass" in updated_keys
    for k in (KEY_FRICTION_SCALE, KEY_MOTOR_DAMPING_SCALE, KEY_MASS_OFFSET_KG):
        assert k in updated_keys

    # Units match physical definitions
    by_key = {a.key: a for a in report.calibrated_assumptions}
    assert by_key[KEY_FRICTION_SCALE].value.unit is Unit.ONE
    assert by_key[KEY_MOTOR_DAMPING_SCALE].value.unit is Unit.ONE
    assert by_key[KEY_MASS_OFFSET_KG].value.unit is Unit.KG

    # Project accepts the updated AssumptionTable cleanly
    updated_project = project.model_copy(update={"assumptions": report.updated_assumptions})
    assert Project.model_validate(updated_project.model_dump(mode="json")) == updated_project

    # Re-calibrating with update_existing_assumptions=False keeps prior rows intact
    second_report = calibrate_from_hardware_log(
        updated_project,
        hw_log,
        duration_s=0.35,
        sample_rate_hz=50,
        declared_by="second-operator",
        update_existing_assumptions=False,
        max_nfev=20,
    )
    second_by_key = {a.key: a for a in second_report.updated_assumptions.assumptions}
    assert second_by_key[KEY_FRICTION_SCALE].value.source.declared_by == "engineer-field-bench"


# --- edge cases: already aligned, bound hit, determinism, drive-car -----------------------------------------


def test_already_aligned_hardware_log_reports_already_aligned():
    project = _load("Project.four-wheel-car.json")
    hw_exact = _make_measured_bench_log(
        project,
        friction_scale=1.0,
        motor_damping_scale=1.0,
        mass_offset_kg=0.0,
        duration_s=0.25,
        sample_rate_hz=50,
    )

    report = calibrate_from_hardware_log(project, hw_exact, duration_s=0.25, sample_rate_hz=50, max_nfev=25)
    assert report.status is CalibrationStatus.ALREADY_ALIGNED
    assert report.improved is True
    assert report.before_aggregate_rmse == pytest.approx(0.0, abs=1e-9)
    assert report.after_aggregate_rmse == pytest.approx(0.0, abs=1e-9)
    for p in report.parameters:
        assert p.after_value == pytest.approx(p.before_value, abs=1e-3)


def test_bound_hit_is_flagged_honestly_with_verify_tag_and_low_confidence():
    project = _load("Project.drive-car.json")
    # True damping is 2.2, well above tight upper bound 1.25 -> must hit bound and flag honestly
    hw_extreme = _make_measured_bench_log(
        project,
        motor_damping_scale=2.2,
        duration_s=0.25,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
    )
    tight_priors = CalibrationPriorSpec(
        friction_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5, enabled=False),
        motor_damping_scale=ParameterPrior(mean=1.0, std=0.5, low=0.8, high=1.25, enabled=True),
        mass_offset_kg=ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0, enabled=False),
    )

    report = calibrate_from_hardware_log(
        project,
        hw_extreme,
        priors=tight_priors,
        duration_s=0.25,
        sample_rate_hz=50,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=30,
    )
    damp = next(p for p in report.parameters if p.name is CalibrationParameterName.MOTOR_DAMPING_SCALE)
    assert damp.hit_bound is True
    assert damp.after_value == pytest.approx(1.25, abs=1e-3)
    assert damp.confidence is Confidence.LOW
    assert any(BADGE_VERIFY_TAG in lbl for lbl in report.labels)
    assert any("물리 경계에 도달" in note for note in report.notes)


def test_calibration_is_byte_deterministic_under_project_reordering():
    p1 = _load("Project.drive-car.json")
    p2 = _reversed_project(p1)
    hw_log = _make_measured_bench_log(
        p1,
        motor_damping_scale=1.25,
        duration_s=0.25,
        sample_rate_hz=25,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
    )
    priors = CalibrationPriorSpec(
        friction_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5, enabled=False),
        motor_damping_scale=ParameterPrior(mean=1.0, std=0.5, low=0.2, high=3.0, enabled=True),
        mass_offset_kg=ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0, enabled=False),
    )

    r1 = calibrate_from_hardware_log(
        p1,
        hw_log,
        priors=priors,
        duration_s=0.25,
        sample_rate_hz=25,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=25,
    )
    r2 = calibrate_from_hardware_log(
        p2,
        hw_log,
        priors=priors,
        duration_s=0.25,
        sample_rate_hz=25,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=25,
    )

    assert r1 == r2
    j1 = calibration_report_to_json(r1)
    j2 = calibration_report_to_json(r2)
    assert j1 == j2
    parsed = json.loads(j1)
    assert parsed["project_hash"] == r1.project_hash
    assert parsed["status"] == "improved"


def test_calibration_works_on_drive_car_with_battery_and_thruster():
    project = _load("Project.drive-car.json")
    hw_log = _make_measured_bench_log(
        project,
        motor_damping_scale=1.3,
        duration_s=0.25,
        sample_rate_hz=25,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        run_label="drive-car-bench-01",
        hardware_kit_id="kit-drive-car-v1",
    )
    priors = CalibrationPriorSpec(
        friction_scale=ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5, enabled=False),
        motor_damping_scale=ParameterPrior(mean=1.0, std=0.5, low=0.2, high=3.0, enabled=True),
        mass_offset_kg=ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0, enabled=False),
    )
    report = calibrate_from_hardware_log(
        project,
        hw_log,
        priors=priors,
        duration_s=0.25,
        sample_rate_hz=25,
        recorded_controls=_DRIVE_CAR_BENCH_CONTROLS,
        max_nfev=30,
    )
    assert report.improved is True
    assert report.after_aggregate_rmse < 0.1 * report.before_aggregate_rmse
    damp = next(p for p in report.parameters if p.name is CalibrationParameterName.MOTOR_DAMPING_SCALE)
    assert damp.after_value == pytest.approx(1.3, abs=0.03)
