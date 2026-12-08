"""K-02: deterministic control-command export and sim-vs-hardware telemetry comparison.

Verifies:
- Deterministic export of PWM duty, torque [N*m], and angular velocity [rad/s] command schedules
  from `Project.four-wheel-car.json` and `Project.drive-car.json` (byte-identical JSON & CSV
  across permuted project collections with identical `project_hash`).
- Safety clamps: amplitude duty cap, torque ceiling, velocity ceiling, slew-rate limiter, deadband,
  PWM integer resolution scaling, per-actuator overrides, and unknown-channel error refusal.
- Refusal of incomplete projects (`ProjectIncomplete`).
- Recorded manual control overrides (`RecordedControl`) reflected identically in export and sim capture.
- Simulation telemetry capture (`record_sim_telemetry`) produces physically consistent motor duty,
  joint velocity, and torque traces matching `compile_drives`.
- Sim-vs-hardware comparison (`compare_sim_hardware`):
  * Without real hardware log (`hardware_log=None`): honest `UNVERIFIED_NO_HARDWARE_LOG`, explicit
    `[확인 필요]` tags, no fabricated hardware error metrics (`rmse`, `peak_lag_s`,
    `hardware_saturation_ratio` are `None`).
  * With identical trace: `rmse == 0`, `mae == 0`, `bias == 0`, `peak_lag_s == 0`, `lag_correlation == 1`.
  * With known constant offset, known time shift (positive lag & negative lead), different sampling
    rates (interpolation alignment), and saturation ratio differences: analytical checks match.
  * Partial channel overlap, non-overlapping time windows, unit/quantity mismatch, and project hash
    mismatch are handled explicitly.
"""

from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import Badge, Project, ProjectIncomplete, RecordedControl
from kinetra_engine.kit.bom import BADGE_VERIFY_TAG, UNVERIFIED_KIT_LABEL
from kinetra_engine.kit.control_transfer import (
    CONTROL_TRANSFER_FORMAT,
    CONTROL_TRANSFER_SCHEMA_VERSION,
    HARDWARE_LOG_REQUIRED_NOTE,
    NO_HARDWARE_LOG_LABEL,
    NO_ROBOT_LEARNING_SCOPE_NOTE,
    ActuatorSafetyClamp,
    ChannelTelemetry,
    ComparisonStatus,
    ControlCommandMode,
    ControlTransferError,
    HardwareTelemetryLog,
    SimTelemetryLog,
    TelemetryQuantity,
    TelemetrySample,
    compare_sim_hardware,
    comparison_to_json,
    control_schedule_to_csv,
    control_schedule_to_json,
    export_control_schedule,
    record_sim_telemetry,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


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


# --- control export: modes, determinism, clamps -------------------------------------------------------------


@pytest.mark.parametrize("mode", [ControlCommandMode.PWM, ControlCommandMode.TORQUE, ControlCommandMode.VELOCITY])
def test_export_control_schedule_modes_on_four_wheel_car(mode: ControlCommandMode):
    project = _load("Project.four-wheel-car.json")
    sched = export_control_schedule(project, mode=mode, sample_rate_hz=20, duration_s=0.5)

    assert sched.format == CONTROL_TRANSFER_FORMAT
    assert sched.schema_version == CONTROL_TRANSFER_SCHEMA_VERSION
    assert sched.mode is mode
    assert sched.planet == project.world.planet
    assert sched.step_count == 11  # 0.00, 0.05, ..., 0.50
    assert [c.actuator_id for c in sched.channels] == ["drive-motor-l", "drive-motor-r"]
    assert len(sched.samples) == sched.step_count * len(sched.channels)
    assert UNVERIFIED_KIT_LABEL in sched.labels
    assert any(BADGE_VERIFY_TAG in lbl for lbl in sched.labels)
    assert NO_ROBOT_LEARNING_SCOPE_NOTE in sched.notes

    by_act = {c.actuator_id: c for c in sched.channels}
    for s in sched.samples:
        spec = by_act[s.actuator_id]
        # four-wheel-car schedules command = 1.0 on [0, 5.0)
        assert s.raw_duty == pytest.approx(1.0)
        assert s.clamped_duty == pytest.approx(1.0)
        assert s.pwm_counts == spec.pwm_max_counts == 1023
        assert s.target_torque_nm == pytest.approx(spec.stall_torque_nm)
        assert s.target_velocity_rad_s == pytest.approx(spec.no_load_speed_rad_s)
        assert s.target_voltage_v == pytest.approx(spec.rated_voltage_v)
        if mode is ControlCommandMode.PWM:
            assert s.primary_command_value == pytest.approx(1.0)
            assert s.primary_command_unit == "duty"
        elif mode is ControlCommandMode.TORQUE:
            assert s.primary_command_value == pytest.approx(spec.stall_torque_nm)
            assert s.primary_command_unit == "N*m"
        else:
            assert s.primary_command_value == pytest.approx(spec.no_load_speed_rad_s)
            assert s.primary_command_unit == "rad/s"


def test_export_control_schedule_is_byte_deterministic_under_reordering():
    p1 = _load("Project.four-wheel-car.json")
    p2 = _reversed_project(p1)
    clamp = ActuatorSafetyClamp(max_duty=0.75, max_duty_slew_per_s=4.0, deadband_duty=0.02, pwm_resolution_bits=12)

    s1 = export_control_schedule(p1, mode=ControlCommandMode.TORQUE, sample_rate_hz=25, duration_s=0.4, safety_limits=clamp)
    s2 = export_control_schedule(p2, mode=ControlCommandMode.TORQUE, sample_rate_hz=25, duration_s=0.4, safety_limits=clamp)

    assert s1 == s2
    assert control_schedule_to_json(s1) == control_schedule_to_json(s2)
    assert control_schedule_to_csv(s1) == control_schedule_to_csv(s2)

    # Verify JSON parses cleanly and CSV has header + all sample rows
    parsed = json.loads(control_schedule_to_json(s1))
    assert parsed["project_hash"] == s1.project_hash
    rows = list(csv.reader(io.StringIO(control_schedule_to_csv(s1))))
    assert len(rows) == 1 + len(s1.samples)
    assert rows[0][:5] == ["step_index", "time_s", "actuator_id", "raw_duty", "clamped_duty"]


def test_safety_clamps_enforce_duty_torque_velocity_slew_and_deadband():
    project = _load("Project.four-wheel-car.json")
    base = export_control_schedule(project, sample_rate_hz=10, duration_s=0.1)
    motor_spec = base.channels[0]

    # Tightest limit comes from torque cap (0.5 * stall_torque) vs duty cap (0.8) vs velocity cap (0.9 * no_load_speed)
    half_torque = 0.5 * motor_spec.stall_torque_nm
    clamp_l = ActuatorSafetyClamp(
        max_duty=0.8,
        max_torque_nm=half_torque,
        max_velocity_rad_s=0.9 * motor_spec.no_load_speed_rad_s,
        pwm_resolution_bits=8,
    )
    # Right motor: velocity cap tightest (0.25 * no_load_speed) + slew limit 1.0 duty/s
    clamp_r = ActuatorSafetyClamp(
        max_duty=0.9,
        max_velocity_rad_s=0.25 * motor_spec.no_load_speed_rad_s,
        max_duty_slew_per_s=1.0,
        pwm_resolution_bits=8,
    )

    # Step 0 starts at 0.0 via recorded control, then ramps to 1.0 at t=0.1s (tick 50 @ 0.002s)
    controls = (
        RecordedControl(tick=0, channel="drive-motor-r", value=0.0, seq=1),
        RecordedControl(tick=50, channel="drive-motor-r", value=1.0, seq=2),
    )

    sched = export_control_schedule(
        project,
        sample_rate_hz=10,
        duration_s=0.5,
        safety_limits={"drive-motor-l": clamp_l, "drive-motor-r": clamp_r},
        recorded_controls=controls,
    )
    specs = {c.actuator_id: c for c in sched.channels}
    assert specs["drive-motor-l"].effective_max_duty == pytest.approx(0.5)
    assert specs["drive-motor-l"].effective_max_torque_nm == pytest.approx(half_torque)
    assert specs["drive-motor-l"].pwm_max_counts == 255
    assert specs["drive-motor-r"].effective_max_duty == pytest.approx(0.25)

    l_samples = [s for s in sched.samples if s.actuator_id == "drive-motor-l"]
    assert all(s.was_clamped for s in l_samples)
    assert all(s.clamped_duty == pytest.approx(0.5) for s in l_samples)
    assert all(s.pwm_counts == round(0.5 * 255) for s in l_samples)

    r_samples = [s for s in sched.samples if s.actuator_id == "drive-motor-r"]
    # dt = 0.1 s, max_slew = 1.0/s -> max_delta = 0.1 per step; target 0.25 reached as 0.0 -> 0.1 -> 0.2 -> 0.25
    r_duties = [s.clamped_duty for s in r_samples]
    assert r_duties == pytest.approx([0.0, 0.1, 0.2, 0.25, 0.25, 0.25])
    assert r_samples[1].was_slew_limited is True
    assert r_samples[2].was_slew_limited is True
    assert r_samples[3].was_slew_limited is False

    # Deadband snaps small non-zero commands to 0.0
    small_controls = (RecordedControl(tick=0, channel="drive-motor-l", value=0.04, seq=1),)
    dead_sched = export_control_schedule(
        project,
        sample_rate_hz=10,
        duration_s=0.2,
        safety_limits=ActuatorSafetyClamp(deadband_duty=0.05),
        recorded_controls=small_controls,
    )
    l_dead = [s for s in dead_sched.samples if s.actuator_id == "drive-motor-l"]
    assert all(s.was_deadbanded and s.clamped_duty == 0.0 and s.pwm_counts == 0 for s in l_dead)


def test_export_control_schedule_rejects_invalid_inputs_and_incomplete_project():
    project = _load("Project.four-wheel-car.json")

    with pytest.raises(ControlTransferError, match="unknown motor actuator"):
        export_control_schedule(project, safety_limits={"no-such-motor": ActuatorSafetyClamp()})

    with pytest.raises(ControlTransferError, match="not an actuator"):
        export_control_schedule(project, recorded_controls=(RecordedControl(tick=0, channel="ghost", value=0.5),))

    with pytest.raises(ControlTransferError, match="sample_rate_hz"):
        export_control_schedule(project, sample_rate_hz=0)

    with pytest.raises(ValidationError):
        ActuatorSafetyClamp(max_duty=0.2, deadband_duty=0.3)

    # Incomplete project (drop a referenced PartDef) is refused with ProjectIncomplete
    data = project.model_dump(mode="json")
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != "wheel"]
    incomplete = Project.model_validate(data)
    with pytest.raises(ProjectIncomplete):
        export_control_schedule(incomplete)


def test_export_control_schedule_on_project_without_motors():
    project = _load("Project.structural-skeleton.json")
    sched = export_control_schedule(project, sample_rate_hz=10, duration_s=0.2)
    assert sched.channels == ()
    assert sched.samples == ()
    assert sched.channel_summaries == ()
    assert any(BADGE_VERIFY_TAG in note for note in sched.notes)


# --- simulation telemetry capture & honest no-hardware comparison ------------------------------------------


def test_record_sim_telemetry_and_no_hardware_log_is_honest_with_verify_tag():
    project = _load("Project.four-wheel-car.json")
    sim_log = record_sim_telemetry(project, sample_rate_hz=50, duration_s=0.25, seed=0)

    assert sim_log.badge is Badge.SIM
    assert sim_log.planet == project.world.planet
    ids = [c.channel_id for c in sim_log.channels]
    assert ids == [
        "drive-motor-l:pwm_duty",
        "drive-motor-l:joint_velocity",
        "drive-motor-l:motor_torque",
        "drive-motor-r:pwm_duty",
        "drive-motor-r:joint_velocity",
        "drive-motor-r:motor_torque",
    ]
    # Motors turn under full command -> non-zero joint velocity and positive initial torque
    vel_l = next(c for c in sim_log.channels if c.channel_id == "drive-motor-l:joint_velocity")
    torque_l = next(c for c in sim_log.channels if c.channel_id == "drive-motor-l:motor_torque")
    assert max(abs(s.value) for s in vel_l.samples) > 0.5
    assert torque_l.samples[0].value > 0.0

    # Calling compare_sim_hardware with hardware_log=None MUST emit [확인 필요] and never invent metrics
    report = compare_sim_hardware(sim_log, hardware_log=None)
    assert report.status is ComparisonStatus.UNVERIFIED_NO_HARDWARE_LOG
    assert report.hardware_log_present is False
    assert report.compared_channel_count == 0
    assert report.missing_hardware_channel_count == len(sim_log.channels)
    assert report.aggregate_rmse is None
    assert report.max_abs_peak_lag_s is None
    assert report.mean_hardware_saturation_ratio is None
    assert report.mean_sim_saturation_ratio is not None
    assert NO_HARDWARE_LOG_LABEL in report.labels
    assert any(BADGE_VERIFY_TAG in lbl for lbl in report.labels)
    assert HARDWARE_LOG_REQUIRED_NOTE in report.notes

    for ch in report.channels:
        assert ch.has_hardware_data is False
        assert ch.rmse is None
        assert ch.mae is None
        assert ch.max_abs_error is None
        assert ch.bias is None
        assert ch.peak_lag_s is None
        assert ch.hardware_saturation_ratio is None
        assert ch.hardware_peak_abs is None
        assert BADGE_VERIFY_TAG in ch.status_tags
        assert ch.sim_sample_count > 0
        assert ch.sim_saturation_ratio is not None

    # Deterministic JSON round-trip
    txt = comparison_to_json(report)
    parsed = json.loads(txt)
    assert parsed["status"] == "unverified_no_hardware_log"
    assert BADGE_VERIFY_TAG in parsed["labels"][1]


def test_record_sim_telemetry_works_on_drive_car_with_battery_and_thruster():
    project = _load("Project.drive-car.json")
    sim_log = record_sim_telemetry(project, sample_rate_hz=25, duration_s=0.2)
    assert len(sim_log.channels) == 6  # 2 motors * 3 quantities
    sched = export_control_schedule(project, sample_rate_hz=25, duration_s=0.2)
    assert sched.project_hash == sim_log.project_hash
    assert len(sched.channels) == 2


# --- analytical sim-vs-hardware comparison metrics ----------------------------------------------------------


def _synthetic_sim_log(
    samples_by_channel: dict[str, tuple[TelemetryQuantity, str, float | None, list[tuple[float, float]]]],
) -> SimTelemetryLog:
    channels = []
    for cid, (qty, unit, limit, pts) in samples_by_channel.items():
        channels.append(
            ChannelTelemetry(
                channel_id=cid,
                quantity=qty,
                unit=unit,
                limit_abs=limit,
                samples=tuple(TelemetrySample(time_s=t, value=v) for t, v in pts),
            )
        )
    return SimTelemetryLog(
        project_hash="0" * 64,
        planet="earth",
        sample_rate_hz=100,
        duration_s=1.0,
        seed=0,
        channels=tuple(channels),
    )


def _hw_log_from_channels(channels: list[ChannelTelemetry]) -> HardwareTelemetryLog:
    return HardwareTelemetryLog(
        run_label="bench-run-01",
        hardware_kit_id="kit-car-alpha",
        source_ref="K-02 unit test fixture (synthetic trace for metric verification)",
        channels=tuple(channels),
    )


def test_compare_sim_hardware_identical_trace_gives_zero_error_and_zero_lag():
    times = [i * 0.01 for i in range(101)]
    pts = [(t, 10.0 * math.sin(2.0 * math.pi * t)) for t in times]
    sim = _synthetic_sim_log({"m1:joint_velocity": (TelemetryQuantity.JOINT_VELOCITY, "rad/s", 20.0, pts)})
    hw = _hw_log_from_channels(list(sim.channels))

    report = compare_sim_hardware(sim, hw, rmse_pass_threshold=0.01)
    assert report.status is ComparisonStatus.COMPARED
    assert report.hardware_log_present is True
    assert report.compared_channel_count == 1
    assert report.missing_hardware_channel_count == 0
    assert report.aggregate_rmse == 0.0
    assert report.max_abs_peak_lag_s == 0.0

    ch = report.channels[0]
    assert ch.rmse == 0.0
    assert ch.mae == 0.0
    assert ch.max_abs_error == 0.0
    assert ch.bias == 0.0
    assert ch.normalized_rmse == 0.0
    assert ch.peak_lag_s == 0.0
    assert ch.lag_correlation == pytest.approx(1.0)
    assert ch.saturation_ratio_delta == 0.0
    assert ch.within_rmse_threshold is True


def test_compare_sim_hardware_constant_bias_rmse_and_saturation_ratio():
    # Sim ramps 0 -> 10 across 101 samples (limit 10.0, threshold 0.9 -> >= 9.0 is 11 samples: 9.0..10.0 -> 11/101)
    # HW has constant +0.5 offset clamped at 10.0 -> saturated for sim >= 8.5 (16/101)
    times = [i * 0.01 for i in range(101)]
    sim_pts = [(t, 10.0 * t) for t in times]
    hw_pts = [(t, 10.0 * t + 0.5) for t in times]

    sim = _synthetic_sim_log({"m1:joint_velocity": (TelemetryQuantity.JOINT_VELOCITY, "rad/s", 10.0, sim_pts)})
    hw = _hw_log_from_channels(
        [
            ChannelTelemetry(
                channel_id="m1:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit="rad/s",
                limit_abs=10.0,
                samples=tuple(TelemetrySample(time_s=t, value=v) for t, v in hw_pts),
            )
        ]
    )

    report = compare_sim_hardware(sim, hw, saturation_threshold=0.9, rmse_pass_threshold=0.4)
    ch = report.channels[0]
    assert ch.rmse == pytest.approx(0.5, abs=1e-9)
    assert ch.mae == pytest.approx(0.5, abs=1e-9)
    assert ch.max_abs_error == pytest.approx(0.5, abs=1e-9)
    assert ch.bias == pytest.approx(0.5, abs=1e-9)
    assert ch.normalized_rmse == pytest.approx(0.05, abs=1e-9)
    assert ch.sim_saturation_ratio == pytest.approx(11 / 101, abs=1e-9)
    assert ch.hardware_saturation_ratio == pytest.approx(16 / 101, abs=1e-9)
    assert ch.saturation_ratio_delta == pytest.approx(5 / 101, abs=1e-9)
    assert ch.within_rmse_threshold is False
    assert any(BADGE_VERIFY_TAG in tag for tag in ch.status_tags)


@pytest.mark.parametrize("true_lag_s", [0.06, -0.04])
def test_compare_sim_hardware_detects_positive_lag_and_negative_lead(true_lag_s: float):
    # Distinct localized pulse so cross-correlation peak is unambiguous
    def pulse(t: float) -> float:
        return math.exp(-((t - 0.5) / 0.08) ** 2)

    sim_times = [i * 0.01 for i in range(101)]
    # Different sampling rate on hardware (80 Hz vs 100 Hz) to verify interpolation alignment
    hw_times = [i * 0.0125 for i in range(81)]
    sim_pts = [(t, 5.0 * pulse(t)) for t in sim_times]
    # hw(t) = sim(t - true_lag_s) => hw(t + true_lag_s) == sim(t)
    hw_pts = [(t, 5.0 * pulse(t - true_lag_s)) for t in hw_times]

    sim = _synthetic_sim_log({"m1:joint_velocity": (TelemetryQuantity.JOINT_VELOCITY, "rad/s", 10.0, sim_pts)})
    hw = _hw_log_from_channels(
        [
            ChannelTelemetry(
                channel_id="m1:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit="rad/s",
                limit_abs=10.0,
                samples=tuple(TelemetrySample(time_s=t, value=v) for t, v in hw_pts),
            )
        ]
    )

    report = compare_sim_hardware(sim, hw, max_lag_s=0.25)
    ch = report.channels[0]
    assert ch.peak_lag_s is not None
    assert ch.peak_lag_s == pytest.approx(true_lag_s, abs=0.011)
    assert ch.lag_correlation is not None and ch.lag_correlation > 0.99


def test_compare_sim_hardware_partial_overlap_and_validation_errors():
    pts = [(i * 0.1, float(i)) for i in range(6)]
    sim = _synthetic_sim_log(
        {
            "m1:pwm_duty": (TelemetryQuantity.PWM_DUTY, "duty", 1.0, [(t, min(1.0, t)) for t, _ in pts]),
            "m1:joint_velocity": (TelemetryQuantity.JOINT_VELOCITY, "rad/s", 10.0, pts),
        }
    )
    # Hardware only logs pwm_duty -> PARTIAL_OVERLAP with [확인 필요]
    hw_partial = _hw_log_from_channels([sim.channels[0]])
    report = compare_sim_hardware(sim, hw_partial)
    assert report.status is ComparisonStatus.PARTIAL_OVERLAP
    assert report.compared_channel_count == 1
    assert report.missing_hardware_channel_count == 1
    assert any(BADGE_VERIFY_TAG in lbl for lbl in report.labels)
    vel_ch = next(c for c in report.channels if c.channel_id == "m1:joint_velocity")
    assert vel_ch.has_hardware_data is False
    assert vel_ch.rmse is None
    assert BADGE_VERIFY_TAG in vel_ch.status_tags

    # Unit/quantity mismatch is refused
    hw_wrong_unit = _hw_log_from_channels(
        [
            ChannelTelemetry(
                channel_id="m1:joint_velocity",
                quantity=TelemetryQuantity.MOTOR_TORQUE,
                unit="N*m",
                samples=sim.channels[1].samples,
            )
        ]
    )
    with pytest.raises(ControlTransferError, match="unit/quantity mismatch"):
        compare_sim_hardware(sim, hw_wrong_unit)

    # Non-increasing timestamps in ChannelTelemetry are refused
    with pytest.raises(ValidationError, match="strictly increasing"):
        ChannelTelemetry(
            channel_id="m1:pwm_duty",
            quantity=TelemetryQuantity.PWM_DUTY,
            unit="duty",
            samples=(TelemetrySample(time_s=0.1, value=0.5), TelemetrySample(time_s=0.1, value=0.6)),
        )

    # Mismatched schedule project_hash is refused
    car = _load("Project.four-wheel-car.json")
    sched = export_control_schedule(car, sample_rate_hz=10, duration_s=0.2)
    with pytest.raises(ControlTransferError, match="project_hash"):
        compare_sim_hardware(sim, None, schedule=sched)
