"""Deterministic control-command export and sim-vs-hardware telemetry comparison (K-02).

    export_control_schedule(
        project,
        *,
        mode=ControlCommandMode.PWM,
        sample_rate_hz=50,
        duration_s=None,
        safety_limits=None,
        recorded_controls=(),
        cache=None,
        bodies_directory=None,
    ) -> ControlTransferSchedule
    control_schedule_to_json(schedule) -> str
    control_schedule_to_csv(schedule) -> str

    record_sim_telemetry(
        project,
        *,
        sample_rate_hz=50,
        duration_s=None,
        recorded_controls=(),
        seed=0,
        ground_friction=None,
        cache=None,
    ) -> SimTelemetryLog

    compare_sim_hardware(
        sim_log,
        hardware_log=None,
        *,
        schedule=None,
        saturation_threshold=0.95,
        max_lag_s=0.5,
        rmse_pass_threshold=None,
    ) -> TransferComparisonReport
    comparison_to_json(report) -> str

Transfers motor control schedules from a compiled Kinetra `Project` (`BodyTree` + `Drives`) into a
deterministic hardware-kit command table (PWM duty, torque [N*m], or angular velocity [rad/s] targets)
with explicit physical and safety clamps, and compares simulation telemetry against optional measured
hardware telemetry logs.

**V1 / V5 honesty boundaries (issue #269):**
- **No fabricated hardware telemetry**: when `hardware_log` is `None` (no physical bench/kit run
  supplied), `compare_sim_hardware` NEVER invents synthetic real-world traces or claims validation.
  Instead it marks `status = ComparisonStatus.UNVERIFIED_NO_HARDWARE_LOG`, includes the explicit
  `[확인 필요]` tag, sets hardware-comparison error metrics (`rmse`, `mae`, `max_abs_error`,
  `bias`, `peak_lag_s`, `hardware_saturation_ratio`, `hardware_peak_abs`) to `None`, and retains
  only the simulation-side summary (`sim_saturation_ratio`, `sim_peak_abs`, `sim_mean`).
- **Explicit scope**: control export is open-loop / reference-target transfer only (`실물 검증 없음 ·
  로봇 학습 정책이 아닙니다`); no sim-to-real guarantee or trained robot policy is claimed.
- **Zero hardcoded planet/liquid constants**: all environment metadata and motor curves come from
  `data/bodies` and the project's `PartDef` specs/curves (`compile_drives`).
- **Determinism**: canonicalizes the project (`canonical_order`, `project_hash`) so reordered
  projects with identical `project_hash` emit byte-for-byte identical schedule JSON and CSV.
"""

from __future__ import annotations

import csv
import io
import json
import math
from collections.abc import Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated

import mujoco
from kinetra_core import (
    ActuateEntry,
    ActuatorKind,
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    Project,
    RecordedControl,
    Unit,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core.break_window import MAX_TIMESTEP_S
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..compiler import (
    DriveRuntime,
    DragRuntime,
    MotorDrive,
    ThrustRun,
    build_body_tree,
    compile_drives,
)
from ..parts import PartCache
from ..run.preview import commands_at, compile_project, end_tick
from .bom import BADGE_VERIFY_TAG, UNVERIFIED_KIT_LABEL

CONTROL_TRANSFER_SCHEMA_VERSION = "1.0.0"
CONTROL_TRANSFER_FORMAT = "kinetra.kit.control_transfer.v1"

NO_HARDWARE_LOG_LABEL = f"실측 로그 없음 · 실물 비교 불가 {BADGE_VERIFY_TAG}"
NO_ROBOT_LEARNING_SCOPE_NOTE = (
    "시뮬레이션에서 추출한 결정적 제어 명령표 및 텔레메트리 대조 결과만 제공한다. "
    "실물 검증 전 로봇 학습 정책이나 sim-to-real 보장을 약속하지 않는다."
)
HARDWARE_LOG_REQUIRED_NOTE = (
    f"{BADGE_VERIFY_TAG} 실제 키트 차량의 계측 텔레메트리 로그(hardware_log)가 제공되지 않아 "
    "예측과 실측의 오차(RMSE, 피크 지연, 실측 포화율)를 산출할 수 없다."
)

DEFAULT_SATURATION_THRESHOLD = 0.95
"""Fraction of clamp limit at or above which a sample counts as saturated (dimensionless)."""

_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_UNIT_FRACTION = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0, le=1.0)]
_DUTY_BOUND = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0, le=1.0)]


class ControlTransferError(ValueError):
    """Raised when control export or sim-vs-hardware comparison receives invalid inputs."""


class ControlCommandMode(StrEnum):
    """Physical representation emitted in a kit control command schedule."""

    PWM = "pwm"
    TORQUE = "torque"
    VELOCITY = "velocity"


class TelemetryQuantity(StrEnum):
    """Comparable physical channel types between simulation and hardware logs."""

    PWM_DUTY = "pwm_duty"
    JOINT_VELOCITY = "joint_velocity"
    JOINT_POSITION = "joint_position"
    MOTOR_TORQUE = "motor_torque"
    WHEEL_LINEAR_SPEED = "wheel_linear_speed"


class ComparisonStatus(StrEnum):
    """Overall honest verification status of a sim-vs-hardware comparison report."""

    UNVERIFIED_NO_HARDWARE_LOG = "unverified_no_hardware_log"
    COMPARED = "compared"
    PARTIAL_OVERLAP = "partial_overlap"


_MODE_UNIT: dict[ControlCommandMode, str] = {
    ControlCommandMode.PWM: "duty",
    ControlCommandMode.TORQUE: Unit.N_M.value,
    ControlCommandMode.VELOCITY: Unit.RAD_PER_S.value,
}

_QUANTITY_UNIT: dict[TelemetryQuantity, str] = {
    TelemetryQuantity.PWM_DUTY: "duty",
    TelemetryQuantity.JOINT_VELOCITY: Unit.RAD_PER_S.value,
    TelemetryQuantity.JOINT_POSITION: Unit.RAD.value,
    TelemetryQuantity.MOTOR_TORQUE: Unit.N_M.value,
    TelemetryQuantity.WHEEL_LINEAR_SPEED: Unit.M_PER_S.value,
}


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _quantize_time(t: float) -> float:
    """Round timestamps to microsecond precision to avoid float drift in keys/CSV."""
    return _clean_zero(round(float(t), 9))


class ActuatorSafetyClamp(BaseModel):
    """Per-actuator safety clamp policy applied during control-command export.

    All limits are tightest-bound (min of motor datasheet limit and safety clamp):
    - `max_duty`: symmetric PWM duty ceiling in `[0, 1]` (default `1.0`).
    - `max_torque_nm`: optional torque ceiling [N*m] (bounded by motor `stall_torque`).
    - `max_velocity_rad_s`: optional angular speed ceiling [rad/s] (bounded by motor `no_load_speed`).
    - `max_duty_slew_per_s`: optional maximum `|du/dt|` [duty/s] slew-rate limiter to protect
      drivetrains and motor drivers from instantaneous full-scale reversals.
    - `deadband_duty`: optional duty deadband `[0, max_duty]` below which commands snap to `0.0`.
    - `pwm_resolution_bits`: optional integer hardware PWM resolution (e.g., 8 -> 0..255, 10 -> 0..1023,
      12 -> 0..4095) used to compute deterministic signed integer PWM ticks (`pwm_counts`).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    max_duty: _DUTY_BOUND = 1.0
    max_torque_nm: _POSITIVE_FINITE | None = None
    max_velocity_rad_s: _POSITIVE_FINITE | None = None
    max_duty_slew_per_s: _POSITIVE_FINITE | None = None
    deadband_duty: _DUTY_BOUND = 0.0
    pwm_resolution_bits: int = Field(default=10, strict=True, ge=1, le=16)

    @model_validator(mode="after")
    def _deadband_within_max(self) -> "ActuatorSafetyClamp":
        if self.deadband_duty > self.max_duty:
            raise ValueError(
                f"deadband_duty ({self.deadband_duty}) must be <= max_duty ({self.max_duty})"
            )
        return self

    @property
    def pwm_max_counts(self) -> int:
        return (1 << self.pwm_resolution_bits) - 1


class MotorChannelSpec(BaseModel):
    """Compiled motor actuator characteristics and effective safety bounds for export."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    actuator_id: str
    joint_id: str
    instance_id: str
    part_id: str
    supply_instance_id: str | None
    stall_torque_nm: float
    no_load_speed_rad_s: float
    rated_voltage_v: float
    back_emf_damping_nm_s_per_rad: float
    effective_max_duty: float
    effective_max_torque_nm: float
    effective_max_velocity_rad_s: float
    max_duty_slew_per_s: float | None
    deadband_duty: float
    pwm_resolution_bits: int
    pwm_max_counts: int
    provenance_badges: tuple[Badge, ...]
    status_tags: tuple[str, ...]


class ControlCommandSample(BaseModel):
    """One deterministic control sample at timestamp `time_s` for one motor actuator."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    step_index: int = Field(ge=0)
    time_s: float = Field(ge=0.0)
    actuator_id: str
    raw_duty: float
    clamped_duty: float
    pwm_counts: int
    target_torque_nm: float
    target_velocity_rad_s: float
    target_voltage_v: float
    primary_command_value: float
    primary_command_unit: str
    was_clamped: bool
    was_slew_limited: bool
    was_deadbanded: bool


class ActuatorCommandSummary(BaseModel):
    """Per-actuator aggregate statistics for an exported control schedule."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    actuator_id: str
    sample_count: int = Field(ge=0)
    clamped_count: int = Field(ge=0)
    slew_limited_count: int = Field(ge=0)
    deadbanded_count: int = Field(ge=0)
    saturation_ratio: float = Field(ge=0.0, le=1.0)
    peak_abs_duty: float = Field(ge=0.0)
    peak_abs_torque_nm: float = Field(ge=0.0)
    peak_abs_velocity_rad_s: float = Field(ge=0.0)


class ControlTransferSchedule(BaseModel):
    """Complete deterministic control-command export package for a hardware kit."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    format: str = CONTROL_TRANSFER_FORMAT
    schema_version: str = CONTROL_TRANSFER_SCHEMA_VERSION
    project_hash: str
    planet: str
    mode: ControlCommandMode
    sample_rate_hz: int = Field(ge=1)
    dt_s: float = Field(gt=0.0)
    duration_s: float = Field(ge=0.0)
    step_count: int = Field(ge=1)
    channels: tuple[MotorChannelSpec, ...]
    samples: tuple[ControlCommandSample, ...]
    channel_summaries: tuple[ActuatorCommandSummary, ...]
    labels: tuple[str, ...]
    notes: tuple[str, ...]


class TelemetrySample(BaseModel):
    """One timestamped telemetry reading on a single actuator/joint channel."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    time_s: _NON_NEGATIVE_FINITE
    value: _FINITE
    command_duty: float | None = Field(default=None, strict=True, allow_inf_nan=False, ge=-1.0, le=1.0)


class ChannelTelemetry(BaseModel):
    """Strictly time-ordered telemetry trace for one actuator/joint channel."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    channel_id: str = Field(min_length=1, max_length=128)
    quantity: TelemetryQuantity
    unit: str = Field(min_length=1, max_length=32)
    limit_abs: _POSITIVE_FINITE | None = None
    samples: tuple[TelemetrySample, ...] = ()

    @model_validator(mode="after")
    def _strictly_increasing_time(self) -> "ChannelTelemetry":
        for i in range(1, len(self.samples)):
            if self.samples[i].time_s <= self.samples[i - 1].time_s:
                raise ValueError(
                    f"channel {self.channel_id!r}: timestamps must be strictly increasing "
                    f"(index {i - 1}: {self.samples[i - 1].time_s}, index {i}: {self.samples[i].time_s})"
                )
        return self


class SimTelemetryLog(BaseModel):
    """Simulation telemetry captured from running a compiled `Project`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    project_hash: str
    planet: str
    sample_rate_hz: int = Field(ge=1)
    duration_s: float = Field(ge=0.0)
    seed: int = Field(ge=0)
    badge: Badge = Badge.SIM
    channels: tuple[ChannelTelemetry, ...]


class HardwareTelemetryLog(BaseModel):
    """Measured telemetry log from a real kit vehicle bench or field run.

    Carries explicit source/provenance metadata so every real-world comparison is traceable (V5).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    run_label: str = Field(min_length=1, max_length=128)
    hardware_kit_id: str = Field(min_length=1, max_length=128)
    source_ref: str = Field(min_length=1, max_length=512)
    recorded_at: str | None = None
    sample_rate_hz: float | None = Field(default=None, strict=True, allow_inf_nan=False, gt=0.0)
    channels: tuple[ChannelTelemetry, ...]
    notes: tuple[str, ...] = ()

    @field_validator("run_label", "hardware_kit_id", "source_ref")
    @classmethod
    def _not_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("field must not be blank")
        return v


class ChannelComparisonMetrics(BaseModel):
    """Quantitative sim-vs-hardware comparison metrics for one channel.

    When no hardware telemetry is available for this channel, all hardware-dependent error metrics
    are `None` and `status_tags` explicitly carries `[확인 필요]`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    channel_id: str
    quantity: TelemetryQuantity
    unit: str
    has_hardware_data: bool
    sim_sample_count: int = Field(ge=0)
    hardware_sample_count: int = Field(ge=0)
    aligned_sample_count: int = Field(ge=0)
    overlap_duration_s: float = Field(ge=0.0)
    rmse: float | None = None
    mae: float | None = None
    max_abs_error: float | None = None
    bias: float | None = None
    normalized_rmse: float | None = None
    peak_lag_s: float | None = None
    lag_correlation: float | None = None
    sim_saturation_ratio: float | None = None
    hardware_saturation_ratio: float | None = None
    saturation_ratio_delta: float | None = None
    sim_peak_abs: float | None = None
    hardware_peak_abs: float | None = None
    within_rmse_threshold: bool | None = None
    status_tags: tuple[str, ...]
    notes: tuple[str, ...]


class TransferComparisonReport(BaseModel):
    """Top-level K-02 sim-vs-hardware control transfer comparison report."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = CONTROL_TRANSFER_SCHEMA_VERSION
    project_hash: str
    planet: str
    status: ComparisonStatus
    hardware_log_present: bool
    hardware_run_label: str | None = None
    hardware_kit_id: str | None = None
    hardware_source_ref: str | None = None
    saturation_threshold: float = Field(gt=0.0, le=1.0)
    max_lag_s: float = Field(ge=0.0)
    rmse_pass_threshold: float | None = None
    compared_channel_count: int = Field(ge=0)
    missing_hardware_channel_count: int = Field(ge=0)
    aggregate_rmse: float | None = None
    max_abs_peak_lag_s: float | None = None
    mean_sim_saturation_ratio: float | None = None
    mean_hardware_saturation_ratio: float | None = None
    channels: tuple[ChannelComparisonMetrics, ...]
    labels: tuple[str, ...]
    notes: tuple[str, ...]


# --- control export -----------------------------------------------------------------------------------------


def _motor_provenance_badges(m: MotorDrive) -> tuple[Badge, ...]:
    badges: list[Badge] = []
    for sp in m.part.specs:
        badges.append(sp.badge)
    for curve in m.part.curves:
        badges.append(curve.curve.badge)
    seen: list[Badge] = []
    for b in badges:
        if b not in seen:
            seen.append(b)
    return tuple(seen)


def _resolve_duration(project: Project, duration_s: float | None, recorded_controls: Sequence[RecordedControl], timestep_s: float) -> float:
    if duration_s is not None:
        if not math.isfinite(duration_s) or duration_s < 0.0:
            raise ControlTransferError(f"duration_s must be finite and >= 0, got {duration_s!r}")
        return _clean_zero(duration_s)
    ends: list[float] = [e.end for e in project.design.schedule.actuations]
    if recorded_controls:
        ends.append(max(c.tick for c in recorded_controls) * timestep_s)
    if not ends:
        return 0.0
    return _clean_zero(max(ends))


def _resolve_raw_command(
    t: float,
    actuator_id: str,
    actuations: Sequence[ActuateEntry],
    recorded_by_actuator: Mapping[str, Sequence[tuple[float, float]]],
) -> float:
    """Resolve raw normalized duty in [-1, 1] at time `t` from schedule + recorded manual controls.

    Mirrors `PreviewRun`: manual controls (`recorded_controls`) override the schedule once active,
    holding their latest value at or before `t`.
    """
    manual_events = recorded_by_actuator.get(actuator_id)
    if manual_events:
        latest: float | None = None
        for ev_t, ev_val in manual_events:
            if ev_t <= t + 1e-12:
                latest = ev_val
            else:
                break
        if latest is not None:
            return latest
    for entry in actuations:
        if entry.actuator == actuator_id and entry.start <= t < entry.end:
            return float(entry.command)
    return 0.0


def _build_channel_spec(m: MotorDrive, clamp: ActuatorSafetyClamp) -> MotorChannelSpec:
    eff_torque = m.stall_torque if clamp.max_torque_nm is None else min(m.stall_torque, clamp.max_torque_nm)
    eff_vel = m.no_load_speed if clamp.max_velocity_rad_s is None else min(m.no_load_speed, clamp.max_velocity_rad_s)
    torque_duty_cap = eff_torque / m.stall_torque
    vel_duty_cap = eff_vel / m.no_load_speed
    eff_duty = min(clamp.max_duty, torque_duty_cap, vel_duty_cap)
    badges = _motor_provenance_badges(m)
    tags = [BADGE_LABEL_KO[b] for b in badges]
    if m.supply is None:
        tags.append(f"배터리 미연결 {BADGE_VERIFY_TAG}")
    return MotorChannelSpec(
        actuator_id=m.actuator,
        joint_id=m.joint,
        instance_id=m.instance,
        part_id=m.part.id,
        supply_instance_id=m.supply,
        stall_torque_nm=_clean_zero(m.stall_torque),
        no_load_speed_rad_s=_clean_zero(m.no_load_speed),
        rated_voltage_v=_clean_zero(m.rated_voltage),
        back_emf_damping_nm_s_per_rad=_clean_zero(m.back_emf_damping),
        effective_max_duty=_clean_zero(eff_duty),
        effective_max_torque_nm=_clean_zero(eff_duty * m.stall_torque),
        effective_max_velocity_rad_s=_clean_zero(eff_duty * m.no_load_speed),
        max_duty_slew_per_s=None if clamp.max_duty_slew_per_s is None else _clean_zero(clamp.max_duty_slew_per_s),
        deadband_duty=_clean_zero(clamp.deadband_duty),
        pwm_resolution_bits=clamp.pwm_resolution_bits,
        pwm_max_counts=clamp.pwm_max_counts,
        provenance_badges=badges,
        status_tags=tuple(dict.fromkeys(tags)),
    )


def export_control_schedule(
    project: Project,
    *,
    mode: ControlCommandMode = ControlCommandMode.PWM,
    sample_rate_hz: int = 50,
    duration_s: float | None = None,
    safety_limits: ActuatorSafetyClamp | Mapping[str, ActuatorSafetyClamp] | None = None,
    recorded_controls: Sequence[RecordedControl] = (),
    recorded_timestep_s: float = MAX_TIMESTEP_S,
    saturation_threshold: float = DEFAULT_SATURATION_THRESHOLD,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> ControlTransferSchedule:
    """Export a deterministic hardware-kit motor control schedule with safety clamps.

    - Refuses incomplete projects (`ProjectIncomplete`) and invalid assemblies (`CompileError`).
    - Canonicalizes the project first (`canonical_order`) so input collection order never changes output.
    - Every sample carries normalized duty, signed integer PWM counts, target stall-equivalent torque [N*m],
      target no-load-equivalent angular velocity [rad/s], and target PWM average voltage [V], all strictly
      bounded by the tightest of datasheet specs and `safety_limits`.
    - When `safety_limits` is a mapping, keys must match motor actuator ids in the project (unknown keys
      raise `ControlTransferError`).
    """
    require_complete(project, BlockedOperation.COMPILE)
    if not isinstance(sample_rate_hz, int) or isinstance(sample_rate_hz, bool) or sample_rate_hz <= 0:
        raise ControlTransferError(f"sample_rate_hz must be a positive integer, got {sample_rate_hz!r}")
    if not math.isfinite(recorded_timestep_s) or recorded_timestep_s <= 0.0:
        raise ControlTransferError(f"recorded_timestep_s must be finite and > 0, got {recorded_timestep_s!r}")
    if not math.isfinite(saturation_threshold) or not (0.0 < saturation_threshold <= 1.0):
        raise ControlTransferError(f"saturation_threshold must be in (0, 1], got {saturation_threshold!r}")

    ordered = canonical_order(project)
    digest = project_hash(ordered)
    tree = build_body_tree(ordered, cache=cache, bodies_directory=bodies_directory)
    drives = compile_drives(tree)

    motor_ids = {m.actuator for m in drives.motors}
    clamps_by_id: dict[str, ActuatorSafetyClamp] = {}
    if safety_limits is None:
        default_clamp = ActuatorSafetyClamp()
        for m in drives.motors:
            clamps_by_id[m.actuator] = default_clamp
    elif isinstance(safety_limits, ActuatorSafetyClamp):
        for m in drives.motors:
            clamps_by_id[m.actuator] = safety_limits
    else:
        unknown = sorted(set(safety_limits.keys()) - motor_ids)
        if unknown:
            raise ControlTransferError(
                f"safety_limits names unknown motor actuator(s): {unknown}; available motors: {sorted(motor_ids)}"
            )
        default_clamp = ActuatorSafetyClamp()
        for m in drives.motors:
            clamps_by_id[m.actuator] = safety_limits.get(m.actuator, default_clamp)

    # Validate recorded_controls channels against project actuators
    all_actuator_ids = {a.id for a in ordered.design.actuators}
    recorded_by_actuator: dict[str, list[tuple[float, float]]] = {}
    for rc in recorded_controls:
        if rc.channel not in all_actuator_ids:
            raise ControlTransferError(
                f"recorded control channel {rc.channel!r} is not an actuator of this project; "
                f"available channels: {sorted(all_actuator_ids)}"
            )
        if rc.channel in motor_ids:
            recorded_by_actuator.setdefault(rc.channel, []).append((rc.tick * recorded_timestep_s, float(rc.value)))
    for evs in recorded_by_actuator.values():
        evs.sort(key=lambda pair: pair[0])

    resolved_duration = _resolve_duration(ordered, duration_s, recorded_controls, recorded_timestep_s)
    dt_s = _clean_zero(1.0 / sample_rate_hz)
    step_count = max(1, int(math.floor(resolved_duration * sample_rate_hz + 1e-9)) + 1)

    channel_specs = tuple(_build_channel_spec(m, clamps_by_id[m.actuator]) for m in drives.motors)
    spec_by_id = {c.actuator_id: c for c in channel_specs}

    actuations = ordered.design.schedule.actuations
    prev_duty: dict[str, float] = {m.actuator: 0.0 for m in drives.motors}
    samples: list[ControlCommandSample] = []

    counts_clamped: dict[str, int] = {m.actuator: 0 for m in drives.motors}
    counts_slew: dict[str, int] = {m.actuator: 0 for m in drives.motors}
    counts_deadband: dict[str, int] = {m.actuator: 0 for m in drives.motors}
    counts_saturated: dict[str, int] = {m.actuator: 0 for m in drives.motors}
    peak_duty: dict[str, float] = {m.actuator: 0.0 for m in drives.motors}
    peak_torque: dict[str, float] = {m.actuator: 0.0 for m in drives.motors}
    peak_vel: dict[str, float] = {m.actuator: 0.0 for m in drives.motors}

    primary_unit = _MODE_UNIT[mode]

    for step in range(step_count):
        t = _quantize_time(step * dt_s)
        for m in drives.motors:
            spec = spec_by_id[m.actuator]
            raw = _clean_zero(_resolve_raw_command(t, m.actuator, actuations, recorded_by_actuator))
            raw = max(-1.0, min(1.0, raw))

            # 1. Amplitude safety clamp (tightest of max_duty, torque limit, velocity limit)
            bound = spec.effective_max_duty
            clamped = max(-bound, min(bound, raw))
            was_clamped = not math.isclose(clamped, raw, abs_tol=1e-12)

            # 2. Optional slew-rate limit (step > 0 limits delta from previous step; step 0 from 0.0)
            was_slew_limited = False
            if spec.max_duty_slew_per_s is not None and step > 0:
                max_delta = spec.max_duty_slew_per_s * dt_s
                prev = prev_duty[m.actuator]
                delta = clamped - prev
                if abs(delta) > max_delta + 1e-12:
                    clamped = prev + math.copysign(max_delta, delta)
                    clamped = max(-bound, min(bound, clamped))
                    was_slew_limited = True

            # 3. Optional deadband
            was_deadbanded = False
            if spec.deadband_duty > 0.0 and 0.0 < abs(clamped) < spec.deadband_duty:
                clamped = 0.0
                was_deadbanded = True

            clamped = _clean_zero(clamped)
            prev_duty[m.actuator] = clamped

            pwm_counts = int(round(clamped * spec.pwm_max_counts))
            target_torque = _clean_zero(clamped * m.stall_torque)
            target_vel = _clean_zero(clamped * m.no_load_speed)
            target_voltage = _clean_zero(clamped * m.rated_voltage)

            if mode is ControlCommandMode.PWM:
                primary_val = clamped
            elif mode is ControlCommandMode.TORQUE:
                primary_val = target_torque
            else:
                primary_val = target_vel

            if was_clamped:
                counts_clamped[m.actuator] += 1
            if was_slew_limited:
                counts_slew[m.actuator] += 1
            if was_deadbanded:
                counts_deadband[m.actuator] += 1
            if bound > 0.0 and abs(clamped) >= saturation_threshold * bound - 1e-12:
                counts_saturated[m.actuator] += 1

            peak_duty[m.actuator] = max(peak_duty[m.actuator], abs(clamped))
            peak_torque[m.actuator] = max(peak_torque[m.actuator], abs(target_torque))
            peak_vel[m.actuator] = max(peak_vel[m.actuator], abs(target_vel))

            samples.append(
                ControlCommandSample(
                    step_index=step,
                    time_s=t,
                    actuator_id=m.actuator,
                    raw_duty=raw,
                    clamped_duty=clamped,
                    pwm_counts=pwm_counts,
                    target_torque_nm=target_torque,
                    target_velocity_rad_s=target_vel,
                    target_voltage_v=target_voltage,
                    primary_command_value=_clean_zero(primary_val),
                    primary_command_unit=primary_unit,
                    was_clamped=was_clamped,
                    was_slew_limited=was_slew_limited,
                    was_deadbanded=was_deadbanded,
                )
            )

    summaries: list[ActuatorCommandSummary] = []
    for m in drives.motors:
        sat_ratio = _clean_zero(counts_saturated[m.actuator] / step_count) if step_count > 0 else 0.0
        summaries.append(
            ActuatorCommandSummary(
                actuator_id=m.actuator,
                sample_count=step_count,
                clamped_count=counts_clamped[m.actuator],
                slew_limited_count=counts_slew[m.actuator],
                deadbanded_count=counts_deadband[m.actuator],
                saturation_ratio=sat_ratio,
                peak_abs_duty=_clean_zero(peak_duty[m.actuator]),
                peak_abs_torque_nm=_clean_zero(peak_torque[m.actuator]),
                peak_abs_velocity_rad_s=_clean_zero(peak_vel[m.actuator]),
            )
        )

    labels = [
        UNVERIFIED_KIT_LABEL,
        f"제어 이식 명령표 ({mode.value}, {sample_rate_hz} Hz) {BADGE_VERIFY_TAG}",
    ]
    notes = [NO_ROBOT_LEARNING_SCOPE_NOTE]
    if not drives.motors:
        notes.append(f"{BADGE_VERIFY_TAG} 프로젝트에 모터 구동기가 없어 제어 명령 샘플이 비어 있다.")

    return ControlTransferSchedule(
        project_hash=digest,
        planet=tree.planet.planet,
        mode=mode,
        sample_rate_hz=sample_rate_hz,
        dt_s=dt_s,
        duration_s=resolved_duration,
        step_count=step_count,
        channels=channel_specs,
        samples=tuple(samples),
        channel_summaries=tuple(summaries),
        labels=tuple(labels),
        notes=tuple(notes),
    )


def control_schedule_to_json(schedule: ControlTransferSchedule) -> str:
    """Serialize `ControlTransferSchedule` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = schedule.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def control_schedule_to_csv(schedule: ControlTransferSchedule) -> str:
    """Serialize `ControlTransferSchedule` command samples to deterministic CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "step_index",
            "time_s",
            "actuator_id",
            "raw_duty",
            "clamped_duty",
            "pwm_counts",
            "target_torque_nm",
            "target_velocity_rad_s",
            "target_voltage_v",
            "primary_command_value",
            "primary_command_unit",
            "was_clamped",
            "was_slew_limited",
            "was_deadbanded",
        ]
    )
    for s in schedule.samples:
        writer.writerow(
            [
                s.step_index,
                repr(s.time_s),
                s.actuator_id,
                repr(s.raw_duty),
                repr(s.clamped_duty),
                s.pwm_counts,
                repr(s.target_torque_nm),
                repr(s.target_velocity_rad_s),
                repr(s.target_voltage_v),
                repr(s.primary_command_value),
                s.primary_command_unit,
                str(s.was_clamped).lower(),
                str(s.was_slew_limited).lower(),
                str(s.was_deadbanded).lower(),
            ]
        )
    return buf.getvalue()


# --- simulation telemetry capture ---------------------------------------------------------------------------


def record_sim_telemetry(
    project: Project,
    *,
    sample_rate_hz: int = 50,
    duration_s: float | None = None,
    recorded_controls: Sequence[RecordedControl] = (),
    seed: int = 0,
    ground_friction: float | None = None,
    timestep_s: float | None = None,
    cache: PartCache | None = None,
) -> SimTelemetryLog:
    """Run `project` deterministically in MuJoCo and capture per-motor telemetry channels.

    Captures three channels per motor actuator (in canonical actuator id order):
    - `<actuator_id>:pwm_duty` (`TelemetryQuantity.PWM_DUTY`, limit `1.0`)
    - `<actuator_id>:joint_velocity` (`TelemetryQuantity.JOINT_VELOCITY`, limit `no_load_speed`)
    - `<actuator_id>:motor_torque` (`TelemetryQuantity.MOTOR_TORQUE`, limit `stall_torque`)

    Uses the exact compiled `DriveRuntime`, `ThrustRun`, and `DragRuntime` stack from `kinetra_engine`
    so the simulation telemetry matches `PreviewRun` physics without introducing a second engine path.
    """
    require_complete(project, BlockedOperation.RUN)
    if not isinstance(sample_rate_hz, int) or isinstance(sample_rate_hz, bool) or sample_rate_hz <= 0:
        raise ControlTransferError(f"sample_rate_hz must be a positive integer, got {sample_rate_hz!r}")
    if not isinstance(seed, int) or isinstance(seed, bool) or seed < 0:
        raise ControlTransferError(f"seed must be a non-negative integer, got {seed!r}")

    ordered = canonical_order(project)
    digest = project_hash(ordered)
    dt = MAX_TIMESTEP_S if timestep_s is None else float(timestep_s)
    if not (0.0 < dt <= MAX_TIMESTEP_S):
        raise ControlTransferError(f"timestep_s must be in (0, {MAX_TIMESTEP_S}], got {dt!r}")

    resolved_duration = _resolve_duration(ordered, duration_s, recorded_controls, dt)
    if resolved_duration <= 0.0:
        raise ControlTransferError("duration_s must be > 0 (or project schedule must have non-zero duration)")

    compiled = compile_project(ordered, cache=cache, ground_friction=ground_friction, timestep_s=dt)
    model = compiled.model
    data = mujoco.MjData(model)
    drives_spec = compiled.drives
    drives = DriveRuntime(model, drives_spec)
    thrust = ThrustRun(compiled.thrust, model, data)
    drag = DragRuntime(model, compiled.drag)

    total_ticks = end_tick(resolved_duration, dt)
    sample_every_ticks = max(1, int(round(1.0 / (sample_rate_hz * dt))))

    all_actuators = {a.id: a.kind for a in ordered.design.actuators}
    replay_by_tick: dict[int, list[RecordedControl]] = {}
    for rc in recorded_controls:
        if rc.channel not in all_actuators:
            raise ControlTransferError(
                f"recorded control channel {rc.channel!r} is not an actuator of this project; "
                f"available channels: {sorted(all_actuators)}"
            )
        replay_by_tick.setdefault(rc.tick, []).append(rc)

    dof_by_actuator: dict[str, int] = {}
    for m in drives_spec.motors:
        jnt_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, m.joint)
        dof_by_actuator[m.actuator] = int(model.jnt_dofadr[jnt_id])

    duty_traces: dict[str, list[TelemetrySample]] = {m.actuator: [] for m in drives_spec.motors}
    vel_traces: dict[str, list[TelemetrySample]] = {m.actuator: [] for m in drives_spec.motors}
    torque_traces: dict[str, list[TelemetrySample]] = {m.actuator: [] for m in drives_spec.motors}

    active_manual: dict[str, float] = {}
    for rc in replay_by_tick.get(0, ()):
        active_manual[rc.channel] = float(rc.value)

    def _cmd_map(t_now: float) -> dict[str, float]:
        cmds = commands_at(ordered.design, t_now)
        cmds.update(active_manual)
        return cmds

    # Tick 0 snapshot
    cmds0 = _cmd_map(0.0)
    for m in drives_spec.motors:
        u0 = max(-1.0, min(1.0, float(cmds0.get(m.actuator, 0.0))))
        w0 = float(data.qvel[dof_by_actuator[m.actuator]])
        tau0 = m.torque(u0, w0)
        duty_traces[m.actuator].append(TelemetrySample(time_s=0.0, value=_clean_zero(u0), command_duty=_clean_zero(u0)))
        vel_traces[m.actuator].append(TelemetrySample(time_s=0.0, value=_clean_zero(w0), command_duty=_clean_zero(u0)))
        torque_traces[m.actuator].append(TelemetrySample(time_s=0.0, value=_clean_zero(tau0), command_duty=_clean_zero(u0)))

    for tick in range(1, total_ticks + 1):
        for rc in replay_by_tick.get(tick, ()):
            active_manual[rc.channel] = float(rc.value)
        t_step = (tick - 1) * dt
        cmds = _cmd_map(t_step)
        thruster_overrides = {
            ch: val for ch, val in active_manual.items() if all_actuators[ch] is ActuatorKind.THRUSTER
        }
        drives.apply(data, cmds, dt)
        if thruster_overrides:
            thrust.begin_step(t_step, overrides=thruster_overrides)
        else:
            thrust.begin_step(t_step)
        mujoco.mj_step1(model, data)
        drag.apply(data)
        mujoco.mj_step2(model, data)
        drag.restore(data)
        thrust.end_step()

        if tick % sample_every_ticks == 0 or tick == total_ticks:
            t_now = _quantize_time(tick * dt)
            for m in drives_spec.motors:
                u = max(-1.0, min(1.0, float(cmds.get(m.actuator, 0.0))))
                w = float(data.qvel[dof_by_actuator[m.actuator]])
                tau = m.torque(u, w)
                duty_traces[m.actuator].append(
                    TelemetrySample(time_s=t_now, value=_clean_zero(u), command_duty=_clean_zero(u))
                )
                vel_traces[m.actuator].append(
                    TelemetrySample(time_s=t_now, value=_clean_zero(w), command_duty=_clean_zero(u))
                )
                torque_traces[m.actuator].append(
                    TelemetrySample(time_s=t_now, value=_clean_zero(tau), command_duty=_clean_zero(u))
                )

    channels: list[ChannelTelemetry] = []
    for m in drives_spec.motors:
        channels.append(
            ChannelTelemetry(
                channel_id=f"{m.actuator}:pwm_duty",
                quantity=TelemetryQuantity.PWM_DUTY,
                unit=_QUANTITY_UNIT[TelemetryQuantity.PWM_DUTY],
                limit_abs=1.0,
                samples=tuple(duty_traces[m.actuator]),
            )
        )
        channels.append(
            ChannelTelemetry(
                channel_id=f"{m.actuator}:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit=_QUANTITY_UNIT[TelemetryQuantity.JOINT_VELOCITY],
                limit_abs=_clean_zero(m.no_load_speed),
                samples=tuple(vel_traces[m.actuator]),
            )
        )
        channels.append(
            ChannelTelemetry(
                channel_id=f"{m.actuator}:motor_torque",
                quantity=TelemetryQuantity.MOTOR_TORQUE,
                unit=_QUANTITY_UNIT[TelemetryQuantity.MOTOR_TORQUE],
                limit_abs=_clean_zero(m.stall_torque),
                samples=tuple(torque_traces[m.actuator]),
            )
        )

    return SimTelemetryLog(
        project_hash=digest,
        planet=compiled.tree.planet.planet,
        sample_rate_hz=sample_rate_hz,
        duration_s=resolved_duration,
        seed=seed,
        channels=tuple(channels),
    )


# --- sim-vs-hardware comparison metrics ---------------------------------------------------------------------


def _interpolate_series(samples: Sequence[TelemetrySample], query_times: Sequence[float]) -> list[float]:
    """Piecewise linear interpolation of a strictly increasing `TelemetrySample` trace at `query_times`.

    Caller must ensure every `t` in `query_times` lies within `[samples[0].time_s, samples[-1].time_s]`.
    """
    out: list[float] = []
    idx = 0
    n = len(samples)
    for t in query_times:
        while idx + 1 < n and samples[idx + 1].time_s < t:
            idx += 1
        s0 = samples[idx]
        if idx + 1 >= n or abs(t - s0.time_s) <= 1e-12:
            out.append(float(s0.value))
            continue
        s1 = samples[idx + 1]
        if abs(t - s1.time_s) <= 1e-12:
            out.append(float(s1.value))
            continue
        alpha = (t - s0.time_s) / (s1.time_s - s0.time_s)
        out.append(float(s0.value + alpha * (s1.value - s0.value)))
    return out


def _saturation_ratio(
    samples: Sequence[TelemetrySample],
    limit_abs: float | None,
    threshold: float,
) -> float | None:
    if not samples or limit_abs is None or limit_abs <= 0.0:
        return None
    cutoff = threshold * limit_abs - 1e-12
    sat = sum(1 for s in samples if abs(s.value) >= cutoff)
    return _clean_zero(sat / len(samples))


def _estimate_peak_lag(
    sim_samples: Sequence[TelemetrySample],
    hw_samples: Sequence[TelemetrySample],
    t_start: float,
    t_end: float,
    max_lag_s: float,
) -> tuple[float | None, float | None]:
    """Estimate lag `tau` [s] such that `hw(t + tau) ~= sim(t)` via normalized cross-correlation.

    Positive `peak_lag_s` means hardware lags behind simulation (hardware responds later than sim);
    negative means hardware leads simulation. Returns `(None, None)` when signals have fewer than 3
    samples or zero variance (constant signals have undefined phase lag).
    """
    duration = t_end - t_start
    if duration <= 0.0 or len(sim_samples) < 3 or len(hw_samples) < 3:
        return None, None

    # Use the finer median sample interval of the two traces to build a uniform correlation grid
    sim_dts = [sim_samples[i].time_s - sim_samples[i - 1].time_s for i in range(1, len(sim_samples))]
    hw_dts = [hw_samples[i].time_s - hw_samples[i - 1].time_s for i in range(1, len(hw_samples))]
    sim_dt = sorted(sim_dts)[len(sim_dts) // 2]
    hw_dt = sorted(hw_dts)[len(hw_dts) // 2]
    dt = min(sim_dt, hw_dt)
    if dt <= 0.0:
        return None, None

    # Bound grid size for deterministic O(N * K) speed while preserving fine resolution
    n_grid = int(round(duration / dt)) + 1
    if n_grid > 2001:
        n_grid = 2001
        dt = duration / (n_grid - 1)
    if n_grid < 3:
        return None, None

    grid = [t_start + i * dt for i in range(n_grid)]
    grid[-1] = t_end  # avoid float overshoot past t_end
    sim_vals = _interpolate_series(sim_samples, grid)
    hw_vals = _interpolate_series(hw_samples, grid)

    sim_mean = math.fsum(sim_vals) / n_grid
    hw_mean = math.fsum(hw_vals) / n_grid
    sim_c = [v - sim_mean for v in sim_vals]
    hw_c = [v - hw_mean for v in hw_vals]

    sim_energy = math.fsum(v * v for v in sim_c)
    hw_energy = math.fsum(v * v for v in hw_c)
    if sim_energy <= 1e-24 or hw_energy <= 1e-24:
        return 0.0, None

    max_shift = min(n_grid // 2, int(round(max_lag_s / dt)))
    best_shift = 0
    best_corr = -2.0

    for shift in range(-max_shift, max_shift + 1):
        # hw[i + shift] aligned with sim[i]: positive shift means hw occurs later (lags sim)
        if shift >= 0:
            s_slice = sim_c[: n_grid - shift]
            h_slice = hw_c[shift:]
        else:
            s_slice = sim_c[-shift:]
            h_slice = hw_c[: n_grid + shift]
        if len(s_slice) < 2:
            continue
        num = math.fsum(a * b for a, b in zip(s_slice, h_slice))
        den_s = math.fsum(a * a for a in s_slice)
        den_h = math.fsum(b * b for b in h_slice)
        if den_s <= 1e-24 or den_h <= 1e-24:
            continue
        corr = num / math.sqrt(den_s * den_h)
        # Tie-break deterministically toward smaller |shift|
        if corr > best_corr + 1e-12 or (abs(corr - best_corr) <= 1e-12 and abs(shift) < abs(best_shift)):
            best_corr = corr
            best_shift = shift

    if best_corr < -1.5:
        return None, None
    return _clean_zero(best_shift * dt), _clean_zero(max(-1.0, min(1.0, best_corr)))


def _schedule_limit_lookup(schedule: ControlTransferSchedule | None) -> dict[str, float]:
    if schedule is None:
        return {}
    limits: dict[str, float] = {}
    for ch in schedule.channels:
        limits[f"{ch.actuator_id}:pwm_duty"] = ch.effective_max_duty
        limits[f"{ch.actuator_id}:motor_torque"] = ch.effective_max_torque_nm
        limits[f"{ch.actuator_id}:joint_velocity"] = ch.effective_max_velocity_rad_s
    return limits


def compare_sim_hardware(
    sim_log: SimTelemetryLog,
    hardware_log: HardwareTelemetryLog | None = None,
    *,
    schedule: ControlTransferSchedule | None = None,
    saturation_threshold: float = DEFAULT_SATURATION_THRESHOLD,
    max_lag_s: float = 0.5,
    rmse_pass_threshold: float | None = None,
) -> TransferComparisonReport:
    """Compare simulation telemetry against an optional real hardware kit telemetry log.

    - When `hardware_log` is `None`: returns an honest `UNVERIFIED_NO_HARDWARE_LOG` report tagged with
      `[확인 필요]`. Never fabricates hardware error numbers (`rmse`, `peak_lag_s`,
      `hardware_saturation_ratio` are `None`).
    - When `hardware_log` is provided: aligns matching channels over their common time overlap via
      piecewise linear interpolation on the simulation timestamps inside the overlap, and computes:
      * `rmse`, `mae`, `max_abs_error`, `bias` (mean of `hw - sim`), `normalized_rmse` (`rmse / limit_abs`
        or `rmse / sim_peak_abs`),
      * `peak_lag_s` and `lag_correlation` (positive lag = hardware lags simulation),
      * `sim_saturation_ratio`, `hardware_saturation_ratio`, `saturation_ratio_delta`.
    """
    if not math.isfinite(saturation_threshold) or not (0.0 < saturation_threshold <= 1.0):
        raise ControlTransferError(f"saturation_threshold must be in (0, 1], got {saturation_threshold!r}")
    if not math.isfinite(max_lag_s) or max_lag_s < 0.0:
        raise ControlTransferError(f"max_lag_s must be finite and >= 0, got {max_lag_s!r}")
    if rmse_pass_threshold is not None and (not math.isfinite(rmse_pass_threshold) or rmse_pass_threshold < 0.0):
        raise ControlTransferError(f"rmse_pass_threshold must be finite and >= 0, got {rmse_pass_threshold!r}")
    if schedule is not None and schedule.project_hash != sim_log.project_hash:
        raise ControlTransferError(
            f"schedule project_hash ({schedule.project_hash}) does not match sim_log project_hash ({sim_log.project_hash})"
        )

    sched_limits = _schedule_limit_lookup(schedule)
    hw_by_id: dict[str, ChannelTelemetry] = {}
    if hardware_log is not None:
        for ch in hardware_log.channels:
            if ch.channel_id in hw_by_id:
                raise ControlTransferError(f"duplicate hardware channel_id: {ch.channel_id!r}")
            hw_by_id[ch.channel_id] = ch

    channel_reports: list[ChannelComparisonMetrics] = []
    compared_count = 0
    missing_hw_count = 0
    all_rmses: list[float] = []
    all_abs_lags: list[float] = []
    all_sim_sats: list[float] = []
    all_hw_sats: list[float] = []

    for sim_ch in sorted(sim_log.channels, key=lambda c: c.channel_id):
        limit_abs = sched_limits.get(sim_ch.channel_id, sim_ch.limit_abs)
        sim_sat = _saturation_ratio(sim_ch.samples, limit_abs, saturation_threshold)
        sim_peak = _clean_zero(max((abs(s.value) for s in sim_ch.samples), default=0.0)) if sim_ch.samples else None
        if sim_sat is not None:
            all_sim_sats.append(sim_sat)

        hw_ch = hw_by_id.get(sim_ch.channel_id)
        if hardware_log is None or hw_ch is None or not hw_ch.samples:
            missing_hw_count += 1
            reason = (
                HARDWARE_LOG_REQUIRED_NOTE
                if hardware_log is None
                else f"{BADGE_VERIFY_TAG} 실측 로그에 채널 {sim_ch.channel_id!r} 데이터가 없다."
            )
            channel_reports.append(
                ChannelComparisonMetrics(
                    channel_id=sim_ch.channel_id,
                    quantity=sim_ch.quantity,
                    unit=sim_ch.unit,
                    has_hardware_data=False,
                    sim_sample_count=len(sim_ch.samples),
                    hardware_sample_count=0 if hw_ch is None else len(hw_ch.samples),
                    aligned_sample_count=0,
                    overlap_duration_s=0.0,
                    sim_saturation_ratio=sim_sat,
                    sim_peak_abs=sim_peak,
                    status_tags=(BADGE_LABEL_KO[Badge.SIM], BADGE_VERIFY_TAG),
                    notes=(reason,),
                )
            )
            continue

        if hw_ch.quantity is not sim_ch.quantity or hw_ch.unit != sim_ch.unit:
            raise ControlTransferError(
                f"channel {sim_ch.channel_id!r} unit/quantity mismatch: "
                f"sim=({sim_ch.quantity.value}, {sim_ch.unit!r}) vs hw=({hw_ch.quantity.value}, {hw_ch.unit!r})"
            )

        hw_limit = limit_abs if limit_abs is not None else hw_ch.limit_abs
        hw_sat = _saturation_ratio(hw_ch.samples, hw_limit, saturation_threshold)
        hw_peak = _clean_zero(max(abs(s.value) for s in hw_ch.samples))
        if hw_sat is not None:
            all_hw_sats.append(hw_sat)

        if not sim_ch.samples:
            missing_hw_count += 1
            channel_reports.append(
                ChannelComparisonMetrics(
                    channel_id=sim_ch.channel_id,
                    quantity=sim_ch.quantity,
                    unit=sim_ch.unit,
                    has_hardware_data=True,
                    sim_sample_count=0,
                    hardware_sample_count=len(hw_ch.samples),
                    aligned_sample_count=0,
                    overlap_duration_s=0.0,
                    hardware_saturation_ratio=hw_sat,
                    hardware_peak_abs=hw_peak,
                    status_tags=(BADGE_VERIFY_TAG,),
                    notes=(f"{BADGE_VERIFY_TAG} 시뮬레이션 채널 샘플이 비어 비교할 수 없다.",),
                )
            )
            continue

        t_start = max(sim_ch.samples[0].time_s, hw_ch.samples[0].time_s)
        t_end = min(sim_ch.samples[-1].time_s, hw_ch.samples[-1].time_s)
        if t_end < t_start - 1e-12:
            missing_hw_count += 1
            channel_reports.append(
                ChannelComparisonMetrics(
                    channel_id=sim_ch.channel_id,
                    quantity=sim_ch.quantity,
                    unit=sim_ch.unit,
                    has_hardware_data=True,
                    sim_sample_count=len(sim_ch.samples),
                    hardware_sample_count=len(hw_ch.samples),
                    aligned_sample_count=0,
                    overlap_duration_s=0.0,
                    sim_saturation_ratio=sim_sat,
                    hardware_saturation_ratio=hw_sat,
                    sim_peak_abs=sim_peak,
                    hardware_peak_abs=hw_peak,
                    status_tags=(BADGE_VERIFY_TAG,),
                    notes=(f"{BADGE_VERIFY_TAG} 시뮬레이션과 실측 로그의 시간 구간이 겹치지 않는다.",),
                )
            )
            continue

        # Align on simulation timestamps inside the overlap (plus exact overlap endpoints if needed)
        aligned_times = [s.time_s for s in sim_ch.samples if t_start - 1e-12 <= s.time_s <= t_end + 1e-12]
        if not aligned_times:
            aligned_times = [t_start] if abs(t_end - t_start) <= 1e-12 else [t_start, t_end]
        aligned_times = [min(t_end, max(t_start, t)) for t in aligned_times]

        sim_aligned = _interpolate_series(sim_ch.samples, aligned_times)
        hw_aligned = _interpolate_series(hw_ch.samples, aligned_times)
        n_aligned = len(aligned_times)

        diffs = [h - s for h, s in zip(hw_aligned, sim_aligned)]
        sq_err = math.fsum(d * d for d in diffs)
        abs_err = math.fsum(abs(d) for d in diffs)
        rmse = _clean_zero(math.sqrt(sq_err / n_aligned))
        mae = _clean_zero(abs_err / n_aligned)
        max_abs = _clean_zero(max(abs(d) for d in diffs))
        bias = _clean_zero(math.fsum(diffs) / n_aligned)

        denom = limit_abs if (limit_abs is not None and limit_abs > 0.0) else (sim_peak or 0.0)
        nrmse = _clean_zero(rmse / denom) if denom > 0.0 else None

        peak_lag_s, lag_corr = _estimate_peak_lag(sim_ch.samples, hw_ch.samples, t_start, t_end, max_lag_s)
        sat_delta = (
            None if (sim_sat is None or hw_sat is None) else _clean_zero(hw_sat - sim_sat)
        )
        within_thresh = None if rmse_pass_threshold is None else (rmse <= rmse_pass_threshold)

        compared_count += 1
        all_rmses.append(rmse)
        if peak_lag_s is not None:
            all_abs_lags.append(abs(peak_lag_s))

        ch_tags: list[str] = [BADGE_LABEL_KO[Badge.SIM], "실측 대조"]
        ch_notes: list[str] = []
        if within_thresh is False:
            ch_tags.append(f"임계 초과 {BADGE_VERIFY_TAG}")
            ch_notes.append(f"RMSE {rmse:.6g} > 기준 {rmse_pass_threshold:.6g}")

        channel_reports.append(
            ChannelComparisonMetrics(
                channel_id=sim_ch.channel_id,
                quantity=sim_ch.quantity,
                unit=sim_ch.unit,
                has_hardware_data=True,
                sim_sample_count=len(sim_ch.samples),
                hardware_sample_count=len(hw_ch.samples),
                aligned_sample_count=n_aligned,
                overlap_duration_s=_clean_zero(max(0.0, t_end - t_start)),
                rmse=rmse,
                mae=mae,
                max_abs_error=max_abs,
                bias=bias,
                normalized_rmse=nrmse,
                peak_lag_s=peak_lag_s,
                lag_correlation=lag_corr,
                sim_saturation_ratio=sim_sat,
                hardware_saturation_ratio=hw_sat,
                saturation_ratio_delta=sat_delta,
                sim_peak_abs=sim_peak,
                hardware_peak_abs=hw_peak,
                within_rmse_threshold=within_thresh,
                status_tags=tuple(dict.fromkeys(ch_tags)),
                notes=tuple(ch_notes),
            )
        )

    if hardware_log is None:
        status = ComparisonStatus.UNVERIFIED_NO_HARDWARE_LOG
    elif compared_count == len(channel_reports) and compared_count > 0:
        status = ComparisonStatus.COMPARED
    else:
        status = ComparisonStatus.PARTIAL_OVERLAP

    agg_rmse = _clean_zero(math.sqrt(math.fsum(r * r for r in all_rmses) / len(all_rmses))) if all_rmses else None
    max_lag_abs = _clean_zero(max(all_abs_lags)) if all_abs_lags else None
    mean_sim_sat = _clean_zero(math.fsum(all_sim_sats) / len(all_sim_sats)) if all_sim_sats else None
    mean_hw_sat = _clean_zero(math.fsum(all_hw_sats) / len(all_hw_sats)) if all_hw_sats else None

    labels: list[str] = []
    notes: list[str] = [NO_ROBOT_LEARNING_SCOPE_NOTE]
    if status is ComparisonStatus.UNVERIFIED_NO_HARDWARE_LOG:
        labels.append(UNVERIFIED_KIT_LABEL)
        labels.append(NO_HARDWARE_LOG_LABEL)
        notes.append(HARDWARE_LOG_REQUIRED_NOTE)
    elif status is ComparisonStatus.PARTIAL_OVERLAP:
        labels.append(f"일부 채널 실측 누락 ({missing_hw_count}/{len(channel_reports)}) {BADGE_VERIFY_TAG}")
        notes.append(f"{BADGE_VERIFY_TAG} 모든 시뮬레이션 채널이 실측 로그와 대조되지 않았다.")
    else:
        labels.append("시뮬·실측 텔레메트리 대조 완료 (단일 계측 로그 기준)")

    return TransferComparisonReport(
        project_hash=sim_log.project_hash,
        planet=sim_log.planet,
        status=status,
        hardware_log_present=hardware_log is not None,
        hardware_run_label=None if hardware_log is None else hardware_log.run_label,
        hardware_kit_id=None if hardware_log is None else hardware_log.hardware_kit_id,
        hardware_source_ref=None if hardware_log is None else hardware_log.source_ref,
        saturation_threshold=_clean_zero(saturation_threshold),
        max_lag_s=_clean_zero(max_lag_s),
        rmse_pass_threshold=None if rmse_pass_threshold is None else _clean_zero(rmse_pass_threshold),
        compared_channel_count=compared_count,
        missing_hardware_channel_count=missing_hw_count,
        aggregate_rmse=agg_rmse,
        max_abs_peak_lag_s=max_lag_abs,
        mean_sim_saturation_ratio=mean_sim_sat,
        mean_hardware_saturation_ratio=mean_hw_sat,
        channels=tuple(channel_reports),
        labels=tuple(labels),
        notes=tuple(notes),
    )


def comparison_to_json(report: TransferComparisonReport) -> str:
    """Serialize `TransferComparisonReport` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = report.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
