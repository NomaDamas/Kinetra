"""Measured-hardware calibration loop for Kinetra hardware kits (K-03).

    calibrate_from_hardware_log(
        project,
        hardware_log,
        *,
        priors=None,
        sample_rate_hz=50,
        duration_s=None,
        recorded_controls=(),
        seed=0,
        ground_friction=None,
        timestep_s=None,
        noise_std_by_channel=None,
        max_nfev=60,
        declared_by="kit-hardware-calibration",
        declared_at=None,
        update_existing_assumptions=True,
        cache=None,
    ) -> CalibrationReport

    calibration_report_to_json(report) -> str

Fits bounded physical residual parameters against real hardware telemetry (`HardwareTelemetryLog`
from K-02 `control_transfer.py`) using Bayesian MAP (Maximum A Posteriori) bounded optimization:

    theta_MAP = argmin_{low <= theta <= high} [
        sum_i ((y_hw,i - y_sim,i(theta)) / sigma_obs,i)^2
        + sum_k ((theta_k - mu_prior,k) / sigma_prior,k)^2
    ]

Because rigid-body contact dynamics can be piecewise smooth with local ripples, optimization uses
a deterministic three-stage bounded solver:
1. Coarse coordinate-wise scan across each enabled parameter's physical bounds to escape local
   contact-chatter ripples.
2. Bounded derivative-free Nelder-Mead simplex search from the best scanned point.
3. Bounded Trust-Region Reflective (`scipy.optimize.least_squares(..., method="trf")`) polish from
   the best point, followed by finite-difference Jacobian Laplace posterior covariance estimation
   `H = (J_data^T J_data) / s^2 + Sigma_prior^{-1}`, clamped cleanly inside each parameter's bounds.

Three calibrated physical residual parameters (enabled/bounded via `CalibrationPriorSpec`):
1. `friction_scale` (`Unit.ONE`, default prior N(1.0, 0.25) clipped to `[0.2, 2.5]`):
   multiplicative scale on contact geom sliding friction coefficients (preserving `min`-priority
   ordering from `compiler/contact.py`, never editing planet gravity or `data/bodies`).
2. `motor_damping_scale` (`Unit.ONE`, default prior N(1.0, 0.25) clipped to `[0.2, 3.0]`):
   multiplicative scale on motor back-EMF / drivetrain viscous damping (`T0 / omega0` on hinge
   DOFs in `compiler/drives.py`).
3. `mass_offset_kg` (`Unit.KG`, default prior N(0.0, 0.35) clipped so total root body mass stays
   strictly positive): additive chassis/payload mass offset [kg] applied to the assembly root
   body (with proportional inertia scaling about its COM and `mj_setConst` propagation).

**V1 / V5 honesty boundaries (issue #270):**
- **Refuses calibration without real hardware telemetry**: if `hardware_log` is `None`, has no
  populated channels, or has no overlapping comparable dynamic channels with the compiled project's
  simulation telemetry, `calibrate_from_hardware_log` raises `CalibrationRefusedError` rather than
  silently fitting synthetic data.
- **Explicit before vs. after disclosure**: returns full `before_comparison` and
  `after_comparison` (`TransferComparisonReport` from K-02) alongside per-channel and aggregate
  RMSE / MAE / residual reduction metrics and an explicit `improved: bool` flag so non-improving
  or bound-limited fits are never disguised as verified improvements.
- **Measured provenance & `Badge.DECLARED`**: every calibrated entry written into
  `updated_assumptions` (`AssumptionTable`) carries `Badge.DECLARED` with `Source` citing the
  hardware log (`hardware_kit_id`, `run_label`, `source_ref`, `recorded_at`, `declared_by`) and
  a `NormalDistribution` carrying the bounded Laplace posterior (`mean`, `std`, `clip_low`,
  `clip_high`) so downstream Monte-Carlo verdicts propagate measured parameter uncertainty.
- **Zero hardcoded planet/liquid constants**: all planet gravity, air density, and nominal ground
  friction come exclusively from `data/bodies` via `compile_project`; calibration never creates
  planet-constant keys in `AssumptionTable`.
- **No robot-learning claims**: explicitly labels output with scope limits (`실물 검증 전 로봇
  학습 정책이 아닙니다`, before/after separation).
"""

from __future__ import annotations

import json
import math
from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from typing import Annotated

import mujoco
import numpy as np
from kinetra_core import (
    BADGE_LABEL_KO,
    Assumption,
    AssumptionTable,
    Badge,
    BlockedOperation,
    Confidence,
    NormalDistribution,
    Project,
    Quantity,
    RecordedControl,
    Source,
    Unit,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core.break_window import MAX_TIMESTEP_S
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from scipy.optimize import least_squares, minimize

from ..compiler import DragRuntime, DriveRuntime, ThrustRun
from ..parts import PartCache
from ..run.preview import CompiledModel, commands_at, compile_project, end_tick
from .bom import BADGE_VERIFY_TAG
from .control_transfer import (
    NO_ROBOT_LEARNING_SCOPE_NOTE,
    ChannelTelemetry,
    HardwareTelemetryLog,
    SimTelemetryLog,
    TelemetryQuantity,
    TelemetrySample,
    TransferComparisonReport,
    _clean_zero,
    _interpolate_series,
    _quantize_time,
    _resolve_duration,
    compare_sim_hardware,
)

CALIBRATION_SCHEMA_VERSION = "1.0.0"
CALIBRATION_FORMAT = "kinetra.kit.calibration.v1"

CALIBRATION_SCOPE_NOTE = (
    "실측 키트 텔레메트리 로그 기반 유계 베이즈(MAP) 계수 보정 결과이다. "
    "보정 전(시뮬 기본값)과 보정 후(실측 보정값) 오차를 분리 공개하며, "
    "보정되지 않은 운용 영역에 대한 일반화나 로봇 학습 정책을 보장하지 않는다."
)

BEFORE_LABEL = "보정 전 · 시뮬 기본 계수 [시뮬]"
AFTER_MEASURED_LABEL = "보정 후 · 실측 텔레메트리 보정 [사용자 선언]"
UNIMPROVED_WARNING_LABEL = f"보정 후 오차 개선 미미/미달 {BADGE_VERIFY_TAG}"

# Stable AssumptionTable keys (never in PLANET_CONSTANT_NAMES or ENGINE_CONSTANT_NAMES)
KEY_FRICTION_SCALE = "kit_calibrated_friction_scale"
KEY_MOTOR_DAMPING_SCALE = "kit_calibrated_motor_damping_scale"
KEY_MASS_OFFSET_KG = "kit_calibrated_mass_offset_kg"

_MIN_ROOT_BODY_MASS_KG = 1e-3
_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]

# Quantities affected by mechanical/motor dynamics (pwm_duty is an input command, not a fitted output)
_FITTED_QUANTITIES = frozenset(
    {
        TelemetryQuantity.JOINT_VELOCITY,
        TelemetryQuantity.MOTOR_TORQUE,
        TelemetryQuantity.JOINT_POSITION,
        TelemetryQuantity.WHEEL_LINEAR_SPEED,
    }
)


class CalibrationError(ValueError):
    """Base error raised for invalid calibration inputs or configuration."""


class CalibrationRefusedError(CalibrationError):
    """Raised when calibration is refused to uphold V1/V5 honesty (e.g., no real hardware log)."""


class CalibrationParameterName(StrEnum):
    """Supported physical residual parameters fitted by K-03 calibration."""

    FRICTION_SCALE = "friction_scale"
    MOTOR_DAMPING_SCALE = "motor_damping_scale"
    MASS_OFFSET_KG = "mass_offset_kg"


class CalibrationStatus(StrEnum):
    """Outcome status of a completed hardware calibration run."""

    IMPROVED = "improved"
    NO_IMPROVEMENT = "no_improvement"
    ALREADY_ALIGNED = "already_aligned"


class ParameterPrior(BaseModel):
    """Bounded Gaussian prior `N(mean, std^2)` truncated to `[low, high]` for one calibration parameter."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    mean: _FINITE
    std: _POSITIVE_FINITE
    low: _FINITE
    high: _FINITE
    enabled: bool = True

    @model_validator(mode="after")
    def _bounds_valid(self) -> "ParameterPrior":
        if self.low >= self.high:
            raise ValueError(f"prior low ({self.low}) must be strictly less than high ({self.high})")
        if not (self.low <= self.mean <= self.high):
            raise ValueError(f"prior mean ({self.mean}) must lie within [{self.low}, {self.high}]")
        return self


class CalibrationPriorSpec(BaseModel):
    """Prior distribution and physical bounds for the three K-03 calibration parameters."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    friction_scale: ParameterPrior = Field(
        default_factory=lambda: ParameterPrior(mean=1.0, std=0.25, low=0.2, high=2.5)
    )
    motor_damping_scale: ParameterPrior = Field(
        default_factory=lambda: ParameterPrior(mean=1.0, std=0.25, low=0.2, high=3.0)
    )
    mass_offset_kg: ParameterPrior = Field(
        default_factory=lambda: ParameterPrior(mean=0.0, std=0.35, low=-0.5, high=2.0)
    )

    @model_validator(mode="after")
    def _at_least_one_enabled(self) -> "CalibrationPriorSpec":
        if not (self.friction_scale.enabled or self.motor_damping_scale.enabled or self.mass_offset_kg.enabled):
            raise ValueError("at least one calibration parameter must be enabled")
        if self.friction_scale.low <= 0.0:
            raise ValueError(f"friction_scale.low must be > 0, got {self.friction_scale.low}")
        if self.motor_damping_scale.low <= 0.0:
            raise ValueError(f"motor_damping_scale.low must be > 0, got {self.motor_damping_scale.low}")
        return self


class CalibratedParameterResult(BaseModel):
    """Before/after parameter estimate and Laplace posterior uncertainty for one fitted parameter."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: CalibrationParameterName
    assumption_key: str
    label: str
    unit: Unit
    enabled: bool
    prior_mean: float
    prior_std: float
    bound_low: float
    bound_high: float
    before_value: float
    after_value: float
    delta: float
    posterior_std: float = Field(ge=0.0)
    ci95_low: float
    ci95_high: float
    hit_bound: bool
    confidence: Confidence
    badge: Badge = Badge.DECLARED


class ChannelResidualImprovement(BaseModel):
    """Before-vs-after residual error breakdown for one aligned hardware telemetry channel."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    channel_id: str
    quantity: TelemetryQuantity
    unit: str
    aligned_sample_count: int = Field(ge=1)
    observation_noise_std: float = Field(gt=0.0)
    before_rmse: float = Field(ge=0.0)
    after_rmse: float = Field(ge=0.0)
    rmse_delta: float
    rmse_reduction_ratio: float | None = None
    before_mae: float = Field(ge=0.0)
    after_mae: float = Field(ge=0.0)
    before_bias: float
    after_bias: float


class CalibrationReport(BaseModel):
    """Complete K-03 measured-hardware calibration result, before/after report, and updated assumptions."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    format: str = CALIBRATION_FORMAT
    schema_version: str = CALIBRATION_SCHEMA_VERSION
    project_hash: str
    planet: str
    status: CalibrationStatus
    improved: bool
    hardware_run_label: str
    hardware_kit_id: str
    hardware_source_ref: str
    hardware_recorded_at: str | None = None
    sample_rate_hz: int = Field(ge=1)
    duration_s: float = Field(gt=0.0)
    seed: int = Field(ge=0)
    fitted_channel_ids: tuple[str, ...]
    total_aligned_samples: int = Field(ge=1)
    optimizer_nfev: int = Field(ge=1)
    optimizer_success: bool
    optimizer_message: str
    before_objective: float = Field(ge=0.0)
    after_objective: float = Field(ge=0.0)
    before_data_loss: float = Field(ge=0.0)
    after_data_loss: float = Field(ge=0.0)
    prior_penalty: float = Field(ge=0.0)
    before_aggregate_rmse: float = Field(ge=0.0)
    after_aggregate_rmse: float = Field(ge=0.0)
    aggregate_rmse_delta: float
    aggregate_rmse_reduction_ratio: float | None = None
    parameters: tuple[CalibratedParameterResult, ...]
    channel_improvements: tuple[ChannelResidualImprovement, ...]
    before_comparison: TransferComparisonReport
    after_comparison: TransferComparisonReport
    calibrated_assumptions: tuple[Assumption, ...]
    updated_assumptions: AssumptionTable
    labels: tuple[str, ...]
    notes: tuple[str, ...]

    @field_validator("hardware_run_label", "hardware_kit_id", "hardware_source_ref")
    @classmethod
    def _non_blank(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("hardware provenance metadata must not be blank")
        return v


# --- internal simulation runner with bounded physical residual parameters -----------------------------------


def _parse_recorded_at(raw: str | None, fallback: datetime | None) -> datetime | None:
    if fallback is not None:
        if fallback.tzinfo is None:
            raise CalibrationError("declared_at must be timezone-aware (e.g. UTC)")
        return fallback
    if raw is None:
        return None
    text = raw.strip()
    if not text:
        return None
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _apply_root_mass_offset(
    model: mujoco.MjModel,
    compiled: CompiledModel,
    mass_offset_kg: float,
    scratch_data: mujoco.MjData,
) -> None:
    """Apply additive mass offset to the assembly's primary root body and propagate via `mj_setConst`."""
    if math.isclose(mass_offset_kg, 0.0, rel_tol=0.0, abs_tol=1e-15) or not compiled.tree.roots:
        return
    root_id = compiled.tree.roots[0].id
    root_bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, root_id)
    base_mass = float(model.body_mass[root_bid])
    new_mass = base_mass + mass_offset_kg
    if new_mass < _MIN_ROOT_BODY_MASS_KG:
        raise CalibrationError(
            f"mass_offset_kg ({mass_offset_kg}) would reduce root body {root_id!r} mass "
            f"({base_mass:.4g} kg) below {_MIN_ROOT_BODY_MASS_KG} kg"
        )
    scale = new_mass / base_mass
    model.body_mass[root_bid] = new_mass
    model.body_inertia[root_bid] = model.body_inertia[root_bid] * scale
    mujoco.mj_setConst(model, scratch_data)


def _prepare_calibrated_model(
    compiled: CompiledModel,
    *,
    friction_scale: float,
    motor_damping_scale: float,
) -> mujoco.MjModel:
    """Clone `compiled.mjcf` and apply bounded friction and motor-damping scales in-place."""
    model = mujoco.MjModel.from_xml_string(compiled.mjcf)

    # 1. Scale sliding friction uniformly across all geoms (preserves `min` contact priority ranking)
    if not math.isclose(friction_scale, 1.0, rel_tol=0.0, abs_tol=1e-15):
        model.geom_friction[:, 0] = np.clip(model.geom_friction[:, 0] * friction_scale, 1e-4, 10.0)

    # 2. Scale motor hinge viscous / back-EMF damping
    if not math.isclose(motor_damping_scale, 1.0, rel_tol=0.0, abs_tol=1e-15):
        for m in compiled.drives.motors:
            jnt_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, m.joint)
            dof = int(model.jnt_dofadr[jnt_id])
            model.dof_damping[dof] = max(1e-9, m.back_emf_damping * motor_damping_scale)

    return model


def _simulate_calibrated_telemetry(
    compiled: CompiledModel,
    project_digest: str,
    *,
    friction_scale: float,
    motor_damping_scale: float,
    mass_offset_kg: float,
    sample_rate_hz: int,
    duration_s: float,
    dt: float,
    seed: int,
    recorded_controls: Sequence[RecordedControl],
) -> SimTelemetryLog:
    """Run the compiled project with calibrated parameters and return a `SimTelemetryLog`.

    Uses the exact `DriveRuntime` + `ThrustRun` + `DragRuntime` stepping sequence from K-02
    `record_sim_telemetry` and `PreviewRun`, with calibrated friction, motor damping, and root mass.
    """
    model = _prepare_calibrated_model(
        compiled,
        friction_scale=friction_scale,
        motor_damping_scale=motor_damping_scale,
    )
    data = mujoco.MjData(model)
    const_scratch = mujoco.MjData(model)
    drives_spec = compiled.drives
    drives = DriveRuntime(model, drives_spec)
    thrust = ThrustRun(compiled.thrust, model, data)
    drag = DragRuntime(model, compiled.drag)

    # Apply root mass offset AFTER ThrustRun.__init__ (which loads initial propellant onto tank bodies)
    # and propagate derived inertial/subtree quantities with `mj_setConst`.
    has_mass_offset = not math.isclose(mass_offset_kg, 0.0, rel_tol=0.0, abs_tol=1e-15)
    root_has_tank = bool(compiled.tree.roots) and any(
        s.body == compiled.tree.roots[0].id for s in compiled.thrust.stores
    )
    if has_mass_offset:
        _apply_root_mass_offset(model, compiled, mass_offset_kg, const_scratch)

    total_ticks = end_tick(duration_s, dt)
    sample_every_ticks = max(1, int(round(1.0 / (sample_rate_hz * dt))))

    ordered_design = compiled.tree.design
    all_actuators = {a.id: a.kind for a in ordered_design.actuators}
    replay_by_tick: dict[int, list[RecordedControl]] = {}
    for rc in recorded_controls:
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
        cmds = commands_at(ordered_design, t_now)
        cmds.update(active_manual)
        return cmds

    def _effective_motor_torque(m_drive, u_cmd: float, omega: float) -> float:
        # MotorDrive.torque uses baseline back_emf_damping; adjust for calibrated damping scale so
        # net torque matches the actual joint damping applied in MuJoCo:
        # tau_cal = ctrl - (damping_scale * back_emf_damping) * omega
        #         = tau_base - (damping_scale - 1.0) * back_emf_damping * omega
        return m_drive.torque(u_cmd, omega) - (motor_damping_scale - 1.0) * m_drive.back_emf_damping * omega

    cmds0 = _cmd_map(0.0)
    for m in drives_spec.motors:
        u0 = max(-1.0, min(1.0, float(cmds0.get(m.actuator, 0.0))))
        w0 = float(data.qvel[dof_by_actuator[m.actuator]])
        tau0 = _effective_motor_torque(m, u0, w0)
        duty_traces[m.actuator].append(TelemetrySample(time_s=0.0, value=_clean_zero(u0), command_duty=_clean_zero(u0)))
        vel_traces[m.actuator].append(TelemetrySample(time_s=0.0, value=_clean_zero(w0), command_duty=_clean_zero(u0)))
        torque_traces[m.actuator].append(
            TelemetrySample(time_s=0.0, value=_clean_zero(tau0), command_duty=_clean_zero(u0))
        )

    for tick in range(1, total_ticks + 1):
        for rc in replay_by_tick.get(tick, ()):
            active_manual[rc.channel] = float(rc.value)
        t_step = (tick - 1) * dt
        cmds = _cmd_map(t_step)
        thruster_overrides = {
            ch: val for ch, val in active_manual.items() if all_actuators[ch].value == "thruster"
        }
        drives.apply(data, cmds, dt)
        prop_before = (
            {i: s.remaining for i, s in thrust.supplies.items()} if (has_mass_offset and root_has_tank) else None
        )
        if thruster_overrides:
            thrust.begin_step(t_step, overrides=thruster_overrides)
        else:
            thrust.begin_step(t_step)
        if prop_before is not None and any(
            thrust.supplies[i].remaining != prop_before[i] for i in prop_before
        ):
            # ThrustRun reloaded dry+propellant mass on the root body; re-apply calibrated offset
            _apply_root_mass_offset(model, compiled, mass_offset_kg, const_scratch)

        mujoco.mj_step1(model, data)
        drag.apply(data)
        mujoco.mj_step2(model, data)
        drag.restore(data)
        thrust.end_step()
        if prop_before is not None and any(
            thrust.supplies[i].remaining != prop_before[i] for i in prop_before
        ):
            _apply_root_mass_offset(model, compiled, mass_offset_kg, const_scratch)

        if tick % sample_every_ticks == 0 or tick == total_ticks:
            t_now = _quantize_time(tick * dt)
            for m in drives_spec.motors:
                u = max(-1.0, min(1.0, float(cmds.get(m.actuator, 0.0))))
                w = float(data.qvel[dof_by_actuator[m.actuator]])
                tau = _effective_motor_torque(m, u, w)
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
                unit="duty",
                limit_abs=1.0,
                samples=tuple(duty_traces[m.actuator]),
            )
        )
        channels.append(
            ChannelTelemetry(
                channel_id=f"{m.actuator}:joint_velocity",
                quantity=TelemetryQuantity.JOINT_VELOCITY,
                unit=Unit.RAD_PER_S.value,
                limit_abs=_clean_zero(m.no_load_speed),
                samples=tuple(vel_traces[m.actuator]),
            )
        )
        channels.append(
            ChannelTelemetry(
                channel_id=f"{m.actuator}:motor_torque",
                quantity=TelemetryQuantity.MOTOR_TORQUE,
                unit=Unit.N_M.value,
                limit_abs=_clean_zero(m.stall_torque),
                samples=tuple(torque_traces[m.actuator]),
            )
        )

    return SimTelemetryLog(
        project_hash=project_digest,
        planet=compiled.tree.planet.planet,
        sample_rate_hz=sample_rate_hz,
        duration_s=duration_s,
        seed=seed,
        channels=tuple(channels),
    )


# --- alignment, uncertainty, and assumption generation helpers ----------------------------------------------


def _default_channel_noise_std(sim_ch: ChannelTelemetry, hw_ch: ChannelTelemetry) -> float:
    """Default observation noise scale [channel unit] for weighting residuals across channels.

    Uses 5% of the channel physical scale (`limit_abs`, or peak magnitude) so joint velocity [rad/s]
    and motor torque [N*m] contribute commensurately to the dimensionless MAP likelihood.
    """
    candidates: list[float] = []
    if sim_ch.limit_abs is not None and sim_ch.limit_abs > 0.0:
        candidates.append(sim_ch.limit_abs)
    elif hw_ch.limit_abs is not None and hw_ch.limit_abs > 0.0:
        candidates.append(hw_ch.limit_abs)
    if sim_ch.samples:
        peak_sim = max(abs(s.value) for s in sim_ch.samples)
        if peak_sim > 0.0:
            candidates.append(peak_sim)
    if hw_ch.samples:
        peak_hw = max(abs(s.value) for s in hw_ch.samples)
        if peak_hw > 0.0:
            candidates.append(peak_hw)
    scale = candidates[0] if candidates else 1.0
    return max(1e-4, 0.05 * scale)


def _confidence_from_posterior(posterior_std: float, prior_std: float, hit_bound: bool, improved: bool) -> Confidence:
    """Honest V1 confidence rating from posterior contraction and bound contact."""
    if hit_bound or not improved:
        return Confidence.LOW
    ratio = posterior_std / prior_std if prior_std > 0.0 else 1.0
    if ratio <= 0.35:
        return Confidence.HIGH
    if ratio <= 0.75:
        return Confidence.MED
    return Confidence.LOW


def _build_calibrated_assumptions(
    *,
    param_results: Sequence[CalibratedParameterResult],
    hardware_log: HardwareTelemetryLog,
    declared_by: str,
    declared_at: datetime | None,
    before_rmse: float,
    after_rmse: float,
) -> tuple[Assumption, ...]:
    """Create V5-compliant `Assumption` rows with `Badge.DECLARED` and measured hardware provenance."""
    assumptions: list[Assumption] = []
    locator = f"hardware_kit={hardware_log.hardware_kit_id}; run={hardware_log.run_label}"
    for pr in param_results:
        if not pr.enabled:
            continue
        ref = (
            f"Measured hardware calibration (K-03 MAP) from {hardware_log.source_ref} "
            f"[kit={hardware_log.hardware_kit_id}, run={hardware_log.run_label}]; "
            f"{pr.name.value}: {pr.before_value:.4g} -> {pr.after_value:.4g} "
            f"(std={pr.posterior_std:.4g}, agg_rmse: {before_rmse:.4g} -> {after_rmse:.4g})"
        )[:500]
        src = Source(
            ref=ref,
            locator=locator[:200],
            declared_by=declared_by,
            declared_at=declared_at,
        )
        qty = Quantity(
            value=_clean_zero(pr.after_value),
            unit=pr.unit,
            badge=Badge.DECLARED,
            source=src,
        )
        dist = NormalDistribution(
            kind="normal",
            mean=_clean_zero(pr.after_value),
            std=_clean_zero(pr.posterior_std),
            clip_low=_clean_zero(pr.bound_low),
            clip_high=_clean_zero(pr.bound_high),
            badge=Badge.DECLARED,
            source=src,
        )
        assumptions.append(
            Assumption(
                key=pr.assumption_key,
                label=pr.label,
                value=qty,
                distribution=dist,
                confidence=pr.confidence,
                editable=True,
                binding=None,
            )
        )
    return tuple(assumptions)


def _merge_assumption_table(
    existing: AssumptionTable,
    calibrated: Sequence[Assumption],
    *,
    update_existing: bool,
) -> AssumptionTable:
    """Merge calibrated assumptions into the project's `AssumptionTable`, preserving unrelated rows."""
    by_key = {a.key: a for a in calibrated}
    merged: list[Assumption] = []
    seen: set[str] = set()
    for row in existing.assumptions:
        if row.key in by_key:
            if update_existing:
                merged.append(by_key[row.key])
            else:
                merged.append(row)
            seen.add(row.key)
        else:
            merged.append(row)
    for row in calibrated:
        if row.key not in seen:
            merged.append(row)
    return AssumptionTable(assumptions=tuple(merged))


# --- public calibration entry point -------------------------------------------------------------------------


def calibrate_from_hardware_log(
    project: Project,
    hardware_log: HardwareTelemetryLog | None,
    *,
    priors: CalibrationPriorSpec | None = None,
    sample_rate_hz: int = 50,
    duration_s: float | None = None,
    recorded_controls: Sequence[RecordedControl] = (),
    seed: int = 0,
    ground_friction: float | None = None,
    timestep_s: float | None = None,
    noise_std_by_channel: Mapping[str, float] | None = None,
    max_nfev: int = 60,
    declared_by: str = "kit-hardware-calibration",
    declared_at: datetime | None = None,
    update_existing_assumptions: bool = True,
    cache: PartCache | None = None,
) -> CalibrationReport:
    """Fit bounded physical residual parameters to a measured `HardwareTelemetryLog` (K-03).

    Refuses calibration (`CalibrationRefusedError`) whenever `hardware_log` is `None`, empty,
    or has no overlapping dynamic response channels with the compiled project — guaranteeing
    that coefficients are NEVER silently fitted to synthetic data when real telemetry is absent.

    Returns a `CalibrationReport` containing:
    - before/after parameter values, bounds, and Laplace posterior uncertainties (`parameters`),
    - before/after `TransferComparisonReport` (`before_comparison`, `after_comparison`),
    - per-channel and aggregate RMSE improvement metrics (`channel_improvements`, `improved`),
    - V5-compliant `Badge.DECLARED` `Assumption` entries and merged `AssumptionTable`.
    """
    # 1. Strict V1/V5 refusal when no real hardware log is provided
    if hardware_log is None:
        raise CalibrationRefusedError(
            f"{BADGE_VERIFY_TAG} 실측 텔레메트리 로그(hardware_log)가 제공되지 않아 보정을 거부한다. "
            "합성 데이터로 계수를 보정하지 않는다."
        )
    if not isinstance(hardware_log, HardwareTelemetryLog):
        raise CalibrationRefusedError(
            f"hardware_log must be a HardwareTelemetryLog instance, got {type(hardware_log).__name__}"
        )
    if not hardware_log.channels or all(len(ch.samples) == 0 for ch in hardware_log.channels):
        raise CalibrationRefusedError(
            f"{BADGE_VERIFY_TAG} 실측 텔레메트리 로그에 측정 샘플이 없어 보정을 수행할 수 없다."
        )

    require_complete(project, BlockedOperation.RUN)

    if not isinstance(sample_rate_hz, int) or isinstance(sample_rate_hz, bool) or sample_rate_hz <= 0:
        raise CalibrationError(f"sample_rate_hz must be a positive integer, got {sample_rate_hz!r}")
    if not isinstance(seed, int) or isinstance(seed, bool) or seed < 0:
        raise CalibrationError(f"seed must be a non-negative integer, got {seed!r}")
    if not isinstance(max_nfev, int) or isinstance(max_nfev, bool) or max_nfev < 5:
        raise CalibrationError(f"max_nfev must be an integer >= 5, got {max_nfev!r}")
    if not declared_by or not declared_by.strip():
        raise CalibrationError("declared_by must not be blank")

    prior_spec = CalibrationPriorSpec() if priors is None else priors
    ordered = canonical_order(project)
    digest = project_hash(ordered)

    dt = MAX_TIMESTEP_S if timestep_s is None else float(timestep_s)
    if not (0.0 < dt <= MAX_TIMESTEP_S):
        raise CalibrationError(f"timestep_s must be in (0, {MAX_TIMESTEP_S}], got {dt!r}")

    resolved_duration = _resolve_duration(ordered, duration_s, recorded_controls, dt)
    if resolved_duration <= 0.0:
        hw_max_t = max((ch.samples[-1].time_s for ch in hardware_log.channels if ch.samples), default=0.0)
        resolved_duration = _clean_zero(hw_max_t)
    if resolved_duration <= 0.0:
        raise CalibrationError("duration_s must be > 0 (or project schedule / hardware log must have non-zero duration)")

    all_actuators = {a.id for a in ordered.design.actuators}
    for rc in recorded_controls:
        if rc.channel not in all_actuators:
            raise CalibrationError(
                f"recorded control channel {rc.channel!r} is not an actuator of this project; "
                f"available channels: {sorted(all_actuators)}"
            )

    compiled = compile_project(ordered, cache=cache, ground_friction=ground_friction, timestep_s=dt)
    if not compiled.drives.motors:
        raise CalibrationRefusedError(
            f"{BADGE_VERIFY_TAG} 프로젝트에 보정 대상 모터 액추에이터가 없어 키트 보정을 수행할 수 없다."
        )

    # Validate mass_offset_kg lower bound against actual root body mass
    if compiled.tree.roots:
        root_id = compiled.tree.roots[0].id
        root_bid = mujoco.mj_name2id(compiled.model, mujoco.mjtObj.mjOBJ_BODY, root_id)
        root_base_mass = float(compiled.model.body_mass[root_bid])
        effective_mass_low = max(prior_spec.mass_offset_kg.low, _MIN_ROOT_BODY_MASS_KG - root_base_mass)
        if effective_mass_low >= prior_spec.mass_offset_kg.high:
            raise CalibrationError(
                f"mass_offset_kg prior bounds [{prior_spec.mass_offset_kg.low}, {prior_spec.mass_offset_kg.high}] "
                f"are incompatible with root body {root_id!r} mass ({root_base_mass:.4g} kg)"
            )
    else:
        effective_mass_low = prior_spec.mass_offset_kg.low

    # 2. Baseline (before calibration) simulation telemetry & alignment check
    baseline_sim = _simulate_calibrated_telemetry(
        compiled,
        digest,
        friction_scale=1.0,
        motor_damping_scale=1.0,
        mass_offset_kg=0.0,
        sample_rate_hz=sample_rate_hz,
        duration_s=resolved_duration,
        dt=dt,
        seed=seed,
        recorded_controls=recorded_controls,
    )

    hw_by_id: dict[str, ChannelTelemetry] = {}
    for ch in hardware_log.channels:
        if ch.channel_id in hw_by_id:
            raise CalibrationError(f"duplicate hardware channel_id: {ch.channel_id!r}")
        hw_by_id[ch.channel_id] = ch

    sim_by_id = {ch.channel_id: ch for ch in baseline_sim.channels}

    # Select aligned dynamic channels present in both sim and hardware logs
    aligned_specs: list[tuple[str, TelemetryQuantity, str, list[float], np.ndarray, float]] = []
    for cid in sorted(sim_by_id):
        sim_ch = sim_by_id[cid]
        if sim_ch.quantity not in _FITTED_QUANTITIES:
            continue
        hw_ch = hw_by_id.get(cid)
        if hw_ch is None or not hw_ch.samples or not sim_ch.samples:
            continue
        if hw_ch.quantity is not sim_ch.quantity or hw_ch.unit != sim_ch.unit:
            raise CalibrationError(
                f"channel {cid!r} unit/quantity mismatch: "
                f"sim=({sim_ch.quantity.value}, {sim_ch.unit!r}) vs hw=({hw_ch.quantity.value}, {hw_ch.unit!r})"
            )
        t_start = max(sim_ch.samples[0].time_s, hw_ch.samples[0].time_s)
        t_end = min(sim_ch.samples[-1].time_s, hw_ch.samples[-1].time_s)
        if t_end < t_start - 1e-12:
            continue
        aligned_times = [s.time_s for s in sim_ch.samples if t_start - 1e-12 <= s.time_s <= t_end + 1e-12]
        if len(aligned_times) < 2:
            continue
        aligned_times = [min(t_end, max(t_start, t)) for t in aligned_times]
        hw_vals = np.asarray(_interpolate_series(hw_ch.samples, aligned_times), dtype=np.float64)

        if noise_std_by_channel is not None and cid in noise_std_by_channel:
            sigma_obs = float(noise_std_by_channel[cid])
            if not math.isfinite(sigma_obs) or sigma_obs <= 0.0:
                raise CalibrationError(f"noise_std_by_channel[{cid!r}] must be finite and > 0, got {sigma_obs!r}")
        else:
            sigma_obs = _default_channel_noise_std(sim_ch, hw_ch)

        aligned_specs.append((cid, sim_ch.quantity, sim_ch.unit, aligned_times, hw_vals, sigma_obs))

    if not aligned_specs:
        raise CalibrationRefusedError(
            f"{BADGE_VERIFY_TAG} 실측 로그와 시뮬레이션 사이에 겹치는 동역학 출력 채널"
            "(joint_velocity, motor_torque 등)이 없어 보정을 수행할 수 없다."
        )

    before_comparison = compare_sim_hardware(baseline_sim, hardware_log)

    # 3. Build active parameter vector, bounds, and Gaussian prior
    param_meta: list[tuple[CalibrationParameterName, str, str, Unit, ParameterPrior, float, float]] = [
        (
            CalibrationParameterName.FRICTION_SCALE,
            KEY_FRICTION_SCALE,
            "실측 보정 마찰 계수 배율",
            Unit.ONE,
            prior_spec.friction_scale,
            prior_spec.friction_scale.low,
            1.0,
        ),
        (
            CalibrationParameterName.MOTOR_DAMPING_SCALE,
            KEY_MOTOR_DAMPING_SCALE,
            "실측 보정 모터 감쇠 배율",
            Unit.ONE,
            prior_spec.motor_damping_scale,
            prior_spec.motor_damping_scale.low,
            1.0,
        ),
        (
            CalibrationParameterName.MASS_OFFSET_KG,
            KEY_MASS_OFFSET_KG,
            "실측 보정 차체 질량 편차",
            Unit.KG,
            prior_spec.mass_offset_kg,
            effective_mass_low,
            0.0,
        ),
    ]

    active_indices = [idx for idx, item in enumerate(param_meta) if item[4].enabled]
    n_active = len(active_indices)
    x0 = np.array([param_meta[i][6] for i in active_indices], dtype=np.float64)
    lower = np.array([param_meta[i][5] for i in active_indices], dtype=np.float64)
    upper = np.array([param_meta[i][4].high for i in active_indices], dtype=np.float64)
    prior_means = np.array([param_meta[i][4].mean for i in active_indices], dtype=np.float64)
    prior_stds = np.array([param_meta[i][4].std for i in active_indices], dtype=np.float64)
    x0 = np.clip(x0, lower, upper)

    def _unpack_full(x_vec: np.ndarray) -> tuple[float, float, float]:
        vals = [1.0, 1.0, 0.0]
        for k, meta_idx in enumerate(active_indices):
            vals[meta_idx] = float(x_vec[k])
        return vals[0], vals[1], vals[2]

    def _data_and_prior_residuals(x_vec: np.ndarray) -> tuple[np.ndarray, np.ndarray, SimTelemetryLog]:
        f_scale, d_scale, m_off = _unpack_full(x_vec)
        sim_log = _simulate_calibrated_telemetry(
            compiled,
            digest,
            friction_scale=f_scale,
            motor_damping_scale=d_scale,
            mass_offset_kg=m_off,
            sample_rate_hz=sample_rate_hz,
            duration_s=resolved_duration,
            dt=dt,
            seed=seed,
            recorded_controls=recorded_controls,
        )
        sim_map = {ch.channel_id: ch for ch in sim_log.channels}
        data_res_parts: list[np.ndarray] = []
        for cid, _qty, _unit, aligned_times, hw_vals, sigma_obs in aligned_specs:
            sim_vals = np.asarray(_interpolate_series(sim_map[cid].samples, aligned_times), dtype=np.float64)
            data_res_parts.append((sim_vals - hw_vals) / sigma_obs)
        data_res = np.concatenate(data_res_parts)
        prior_res = (x_vec - prior_means) / prior_stds
        return data_res, prior_res, sim_log

    # Track best evaluation across all stages deterministically
    eval_count = 0
    best_x = x0.copy()
    base_data_res, base_prior_res, _ = _data_and_prior_residuals(x0)
    eval_count += 1
    before_data_loss = float(np.dot(base_data_res, base_data_res))
    before_prior_penalty = float(np.dot(base_prior_res, base_prior_res))
    before_objective = before_data_loss + before_prior_penalty
    best_obj = before_objective

    def _eval_residuals(x_vec: np.ndarray) -> np.ndarray:
        nonlocal eval_count, best_x, best_obj
        x_clamped = np.clip(np.asarray(x_vec, dtype=np.float64), lower, upper)
        eval_count += 1
        d_res, p_res, _ = _data_and_prior_residuals(x_clamped)
        r = np.concatenate([d_res, p_res])
        obj = float(np.dot(r, r))
        if obj < best_obj:
            best_obj = obj
            best_x = x_clamped.copy()
        return r

    def _eval_objective(x_vec: np.ndarray) -> float:
        r = _eval_residuals(x_vec)
        return float(np.dot(r, r))

    # 4. Three-stage bounded MAP optimizer (coarse coordinate scan -> bounded Nelder-Mead -> TRF polish)
    opt_success = True
    opt_message = "Already aligned at baseline"

    if before_data_loss > 1e-12:
        # Stage A: Coarse coordinate-wise scan across bounds (captures global basin across contact ripples)
        grid_pts = 5 if n_active > 1 else 7
        scan_anchor = best_x.copy()
        for k in range(n_active):
            if eval_count >= max_nfev:
                break
            for g in np.linspace(lower[k], upper[k], grid_pts):
                if eval_count >= max_nfev:
                    break
                if abs(g - scan_anchor[k]) <= 1e-12:
                    continue
                cand = scan_anchor.copy()
                cand[k] = float(g)
                _eval_objective(cand)
            scan_anchor = best_x.copy()

        # Stage B: Bounded derivative-free Nelder-Mead refinement
        remaining_for_nm = max(0, (max_nfev - eval_count) * 2 // 3)
        if remaining_for_nm >= n_active + 3:
            simplex = np.tile(best_x, (n_active + 1, 1))
            for k in range(n_active):
                step = 0.12 * (upper[k] - lower[k])
                if best_x[k] + step <= upper[k]:
                    simplex[k + 1, k] += step
                else:
                    simplex[k + 1, k] -= step
            nm_res = minimize(
                _eval_objective,
                best_x.copy(),
                method="Nelder-Mead",
                bounds=list(zip(lower.tolist(), upper.tolist())),
                options={"initial_simplex": simplex, "maxfev": remaining_for_nm, "xatol": 1e-3, "fatol": 1e-4},
            )
            opt_success = bool(nm_res.success)
            opt_message = str(nm_res.message)

        # Stage C: Bounded Trust-Region Reflective polish from best point so far
        remaining_for_trf = max(4, max_nfev - eval_count)
        trf_res = least_squares(
            _eval_residuals,
            best_x.copy(),
            bounds=(lower, upper),
            method="trf",
            diff_step=0.015,
            ftol=1e-6,
            xtol=1e-6,
            gtol=1e-6,
            max_nfev=remaining_for_trf,
        )
        opt_success = bool(trf_res.success) or (best_obj < before_objective)
        opt_message = str(trf_res.message)

    x_hat = np.clip(best_x.astype(np.float64), lower, upper)
    after_data_res, after_prior_res, after_sim = _data_and_prior_residuals(x_hat)
    after_data_loss = float(np.dot(after_data_res, after_data_res))
    after_prior_penalty = float(np.dot(after_prior_res, after_prior_res))
    after_objective = after_data_loss + after_prior_penalty

    # Guard: if optimization did not improve over x0, revert cleanly to x0
    if after_objective > before_objective + 1e-12:
        x_hat = x0.copy()
        after_data_res = base_data_res
        after_prior_res = base_prior_res
        after_data_loss = before_data_loss
        after_prior_penalty = before_prior_penalty
        after_objective = before_objective
        after_sim = baseline_sim

    after_comparison = compare_sim_hardware(after_sim, hardware_log)

    # 5. Laplace posterior covariance from finite-difference Gauss-Newton precision at x_hat
    # J_data^T J_data / s^2 + diag(1 / sigma_prior^2) is strictly positive definite.
    n_data = len(after_data_res)
    j_data = np.zeros((n_data, n_active), dtype=np.float64)
    for k in range(n_active):
        span = upper[k] - lower[k]
        h = max(1e-3, 0.015 * span)
        if x_hat[k] + h <= upper[k]:
            x_pert = x_hat.copy()
            x_pert[k] += h
            d_pert, _, _ = _data_and_prior_residuals(x_pert)
            j_data[:, k] = (d_pert - after_data_res) / h
        else:
            x_pert = x_hat.copy()
            x_pert[k] -= h
            d_pert, _, _ = _data_and_prior_residuals(x_pert)
            j_data[:, k] = (after_data_res - d_pert) / h

    prior_prec = np.diag(1.0 / (prior_stds**2))
    if np.all(np.isfinite(j_data)):
        dof = max(1, n_data - n_active)
        s2 = max(1.0, after_data_loss / dof)
        precision = (j_data.T @ j_data) / s2 + prior_prec
        try:
            cov = np.linalg.inv(precision)
            post_vars = np.maximum(1e-12, np.diag(cov))
            post_stds = np.minimum(prior_stds, np.sqrt(post_vars))
        except np.linalg.LinAlgError:
            post_stds = prior_stds.copy()
    else:
        post_stds = prior_stds.copy()

    # 6. Per-channel and aggregate residual improvement summary
    before_sim_map = {ch.channel_id: ch for ch in baseline_sim.channels}
    after_sim_map = {ch.channel_id: ch for ch in after_sim.channels}

    channel_improvements: list[ChannelResidualImprovement] = []
    before_rmses: list[float] = []
    after_rmses: list[float] = []
    total_aligned = 0

    for cid, qty, unit, aligned_times, hw_vals, sigma_obs in aligned_specs:
        b_sim_vals = np.asarray(_interpolate_series(before_sim_map[cid].samples, aligned_times), dtype=np.float64)
        a_sim_vals = np.asarray(_interpolate_series(after_sim_map[cid].samples, aligned_times), dtype=np.float64)

        b_diffs = hw_vals - b_sim_vals
        a_diffs = hw_vals - a_sim_vals

        b_rmse = _clean_zero(float(np.sqrt(np.mean(b_diffs**2))))
        a_rmse = _clean_zero(float(np.sqrt(np.mean(a_diffs**2))))
        b_mae = _clean_zero(float(np.mean(np.abs(b_diffs))))
        a_mae = _clean_zero(float(np.mean(np.abs(a_diffs))))
        b_bias = _clean_zero(float(np.mean(b_diffs)))
        a_bias = _clean_zero(float(np.mean(a_diffs)))

        rmse_delta = _clean_zero(a_rmse - b_rmse)
        reduction_ratio = _clean_zero((b_rmse - a_rmse) / b_rmse) if b_rmse > 1e-12 else None

        before_rmses.append(b_rmse)
        after_rmses.append(a_rmse)
        total_aligned += len(aligned_times)

        channel_improvements.append(
            ChannelResidualImprovement(
                channel_id=cid,
                quantity=qty,
                unit=unit,
                aligned_sample_count=len(aligned_times),
                observation_noise_std=_clean_zero(sigma_obs),
                before_rmse=b_rmse,
                after_rmse=a_rmse,
                rmse_delta=rmse_delta,
                rmse_reduction_ratio=reduction_ratio,
                before_mae=b_mae,
                after_mae=a_mae,
                before_bias=b_bias,
                after_bias=a_bias,
            )
        )

    before_agg_rmse = _clean_zero(math.sqrt(math.fsum(r * r for r in before_rmses) / len(before_rmses)))
    after_agg_rmse = _clean_zero(math.sqrt(math.fsum(r * r for r in after_rmses) / len(after_rmses)))
    agg_rmse_delta = _clean_zero(after_agg_rmse - before_agg_rmse)
    agg_reduction = (
        _clean_zero((before_agg_rmse - after_agg_rmse) / before_agg_rmse) if before_agg_rmse > 1e-12 else None
    )

    if before_agg_rmse <= 1e-9 and after_agg_rmse <= 1e-9:
        status = CalibrationStatus.ALREADY_ALIGNED
        improved = True
    elif after_agg_rmse < before_agg_rmse - 1e-9:
        status = CalibrationStatus.IMPROVED
        improved = True
    else:
        status = CalibrationStatus.NO_IMPROVEMENT
        improved = False

    # 7. Assemble per-parameter results
    active_pos = {meta_idx: k for k, meta_idx in enumerate(active_indices)}
    param_results: list[CalibratedParameterResult] = []
    for meta_idx, (p_name, a_key, p_label, p_unit, p_prior, p_low, base_val) in enumerate(param_meta):
        if meta_idx in active_pos:
            k = active_pos[meta_idx]
            after_val = float(x_hat[k])
            p_std = float(post_stds[k])
            span = p_prior.high - p_low
            hit_bound = (after_val - p_low) <= 1e-4 * span or (p_prior.high - after_val) <= 1e-4 * span
            conf = _confidence_from_posterior(p_std, p_prior.std, hit_bound, improved)
        else:
            after_val = base_val
            p_std = p_prior.std
            hit_bound = False
            conf = Confidence.LOW

        ci_lo = max(p_low, after_val - 1.96 * p_std)
        ci_hi = min(p_prior.high, after_val + 1.96 * p_std)

        param_results.append(
            CalibratedParameterResult(
                name=p_name,
                assumption_key=a_key,
                label=p_label,
                unit=p_unit,
                enabled=p_prior.enabled,
                prior_mean=_clean_zero(p_prior.mean),
                prior_std=_clean_zero(p_prior.std),
                bound_low=_clean_zero(p_low),
                bound_high=_clean_zero(p_prior.high),
                before_value=_clean_zero(base_val),
                after_value=_clean_zero(after_val),
                delta=_clean_zero(after_val - base_val),
                posterior_std=_clean_zero(p_std),
                ci95_low=_clean_zero(ci_lo),
                ci95_high=_clean_zero(ci_hi),
                hit_bound=hit_bound,
                confidence=conf,
                badge=Badge.DECLARED,
            )
        )

    # 8. Build V5-compliant Assumption entries and updated AssumptionTable
    resolved_declared_at = _parse_recorded_at(hardware_log.recorded_at, declared_at)
    calibrated_assumptions = _build_calibrated_assumptions(
        param_results=param_results,
        hardware_log=hardware_log,
        declared_by=declared_by.strip(),
        declared_at=resolved_declared_at,
        before_rmse=before_agg_rmse,
        after_rmse=after_agg_rmse,
    )
    updated_table = _merge_assumption_table(
        ordered.assumptions,
        calibrated_assumptions,
        update_existing=update_existing_assumptions,
    )

    labels: list[str] = [BEFORE_LABEL, AFTER_MEASURED_LABEL]
    notes: list[str] = [CALIBRATION_SCOPE_NOTE, NO_ROBOT_LEARNING_SCOPE_NOTE]

    if status is CalibrationStatus.NO_IMPROVEMENT:
        labels.append(UNIMPROVED_WARNING_LABEL)
        notes.append(
            f"{BADGE_VERIFY_TAG} 보정 후 집계 RMSE({after_agg_rmse:.6g})가 보정 전({before_agg_rmse:.6g})보다 개선되지 않았다."
        )
    if any(pr.hit_bound for pr in param_results if pr.enabled):
        hit_names = ", ".join(pr.name.value for pr in param_results if pr.enabled and pr.hit_bound)
        labels.append(f"보정 경계 도달 {BADGE_VERIFY_TAG}")
        notes.append(
            f"{BADGE_VERIFY_TAG} 파라미터 [{hit_names}]가 설정된 물리 경계에 도달했다. "
            "모델 구조 오차 또는 센서 스케일을 점검해야 한다."
        )
    notes.append(
        f"실측 출처 ({BADGE_LABEL_KO[Badge.DECLARED]}): kit={hardware_log.hardware_kit_id}, "
        f"run={hardware_log.run_label}, ref={hardware_log.source_ref}"
    )

    return CalibrationReport(
        project_hash=digest,
        planet=compiled.tree.planet.planet,
        status=status,
        improved=improved,
        hardware_run_label=hardware_log.run_label,
        hardware_kit_id=hardware_log.hardware_kit_id,
        hardware_source_ref=hardware_log.source_ref,
        hardware_recorded_at=hardware_log.recorded_at,
        sample_rate_hz=sample_rate_hz,
        duration_s=_clean_zero(resolved_duration),
        seed=seed,
        fitted_channel_ids=tuple(spec[0] for spec in aligned_specs),
        total_aligned_samples=total_aligned,
        optimizer_nfev=max(1, eval_count),
        optimizer_success=opt_success,
        optimizer_message=opt_message,
        before_objective=_clean_zero(before_objective),
        after_objective=_clean_zero(after_objective),
        before_data_loss=_clean_zero(before_data_loss),
        after_data_loss=_clean_zero(after_data_loss),
        prior_penalty=_clean_zero(after_prior_penalty),
        before_aggregate_rmse=before_agg_rmse,
        after_aggregate_rmse=after_agg_rmse,
        aggregate_rmse_delta=agg_rmse_delta,
        aggregate_rmse_reduction_ratio=agg_reduction,
        parameters=tuple(param_results),
        channel_improvements=tuple(channel_improvements),
        before_comparison=before_comparison,
        after_comparison=after_comparison,
        calibrated_assumptions=calibrated_assumptions,
        updated_assumptions=updated_table,
        labels=tuple(labels),
        notes=tuple(notes),
    )


def calibration_report_to_json(report: CalibrationReport) -> str:
    """Serialize a `CalibrationReport` to canonical deterministic UTF-8 JSON."""
    return json.dumps(report.model_dump(mode="json"), ensure_ascii=False, indent=2, sort_keys=True) + "\n"
