"""M-09: L3 Earth physical-experiment comparison harness (issue #247).

Compares a pre-registered Earth MuJoCo simulation prediction (loaded strictly from
`data/bodies/earth.json`, zero hardcoded gravity or liquid density literals) against
ingested real physical measurements (CSV or JSON) with explicit sensor uncertainty and
calibration metadata.

    harness = EarthPhysicalValidation()
    prediction = harness.run_preregistered_prediction()        # real MuJoCo Earth simulation
    pending = harness.evaluate()                               # L3_UNVERIFIED + [확인 필요] (zero lab data)
    report = harness.evaluate(lab_dataset)                     # residual bounds + 15% Go-gate check

Core V1 / V2 / V5 / H1 honesty invariants:
1. **Zero fabricated physical measurements:** This module NEVER invents, simulates, or
   substitutes physical lab measurements. Without genuine lab trial data (explicitly
   marked `provenance_kind=PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB` with
   `badge=PhysicalMeasurementBadge.MEASURED` and non-empty calibration & provenance),
   every report stays `L3ValidationStatus.L3_UNVERIFIED` with the mandatory
   `[확인 필요]` marker and `L3_EMPTY_NOTICE = "L3 실물 검증 없음"`.
2. **Pre-registration integrity (issue #247 DoD):** A physical validation comparison
   checks that the pre-registered simulation prediction (`prediction_commit_sha`,
   `preregistered_at_iso`, `prediction_hash`) precedes physical measurement
   (`measured_at_iso`) and was NOT tuned/calibrated after observing physical results
   (`post_hoc_tuned=False`). Post-hoc tuned runs are explicitly flagged as
   `L3ValidationStatus.POST_HOC_CALIBRATION_ONLY` ("보정 뒤 수치를 검증이라 부르지 않는다")
   and NEVER pass the L3 validation Go criterion.
3. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a):** Earth gravity,
   atmosphere density, and ground friction bounds are loaded exclusively from
   `kinetra_core.load_body("earth")` (`data/bodies/earth.json`).
4. **H1 PlatformTag & Monte Carlo honesty (V1):** Every simulated prediction runs live
   MuJoCo (`PreviewRun` + Monte Carlo `run_verdict` with `n_samples >= 2`), attaches its
   8-component `PlatformTag`, 95% Wilson score CI, and W-06 uniform-gravity disclosures.
   Nominal single runs are explicitly marked `is_verdict=False` ("1회 실행. 판정이 아닙니다").
5. **Sensor uncertainty & residual bounds:** Physical trials carry sensor uncertainty
   (incline angle sensor `±deg`, distance/position `±m`, mass scale `±kg`, calibration
   metadata). Residual comparisons propagate both the simulation uncertainty band and
   physical measurement uncertainty (RSS combined uncertainty + worst-case bound) and
   evaluate the proposed S2 Go threshold (`MAX_RELATIVE_ERROR_PROPOSED = 0.15`, 15%).
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import time
from collections.abc import Mapping, Sequence
from datetime import datetime
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import (
    Badge,
    PlatformTag,
    Project,
    RunKind,
    TrajectoryEvidence,
    check_placement,
    load_body,
    project_hash,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from kinetra_core.starters import load_starter_project
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
    assumption_table_gravity_labels,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.run import PreviewRun
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .asymmetry import MIN_MONTE_CARLO_SAMPLES, VerdictAsymmetry, classify_verdict_asymmetry
from .goal import Goal, GoalResult, evaluate_goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    Verdict,
    goal_hash,
    run_verdict,
    wilson_ci,
)

# ---------------------------------------------------------------------------
# Canonical M-09 constants & V1 / V2 / V5 honesty labels
# (Zero gravity or liquid density literals; Earth physics come from data/bodies/earth.json)
# ---------------------------------------------------------------------------

M09_SCHEMA_VERSION: Literal[1] = 1
M09_PLANET: Literal["earth"] = "earth"
M09_DEFAULT_STARTER_ID: Literal["four-wheel-car"] = "four-wheel-car"
M09_DEFAULT_CHASSIS_ID: Literal["chassis-1"] = "chassis-1"
M09_DEFAULT_RAMP_PROP_ID: Literal["ramp-1"] = "ramp-1"

M09_DEFAULT_SEED: int = 202609
M09_DEFAULT_N_SAMPLES: int = 4
M09_DEFAULT_DURATION_S: float = 2.5
M09_DEFAULT_TIMESTEP_S: float = 0.002

M09_DEFAULT_INCLINES_DEG: tuple[float, ...] = (10.0, 14.0, 16.0, 20.0)
"""Default pre-registered incline sweep [deg] bracketing the four-wheel-car climb limit on Earth."""

M09_DEFAULT_CLIMB_MIN_X_M: float = 1.5
M09_DEFAULT_CLIMB_MAX_X_M: float = 4.0
M09_DEFAULT_CLIMB_HALF_WIDTH_Y_M: float = 0.5
M09_DEFAULT_CLIMB_MIN_Z_M: float = 0.15
M09_DEFAULT_CLIMB_MAX_Z_M: float = 3.0

MAX_RELATIVE_ERROR_PROPOSED: float = 0.15
"""Issue #247 / studio-plan.md S2 proposed Go criterion: pre-registered prediction vs physical error <= 15%."""

MIN_PHYSICAL_TRIALS_PER_ANGLE: int = 3
"""Minimum repeated physical runs recommended per incline angle for Wilson CI & repeatability."""

UNVERIFIED_TAG: Literal["[확인 필요]"] = "[확인 필요]"
L3_EMPTY_NOTICE: str = "L3 실물 검증 없음"
PREVIEW_NOT_VERDICT_LABEL: str = "1회 실행. 판정이 아닙니다"

L3_UNVERIFIED_HONESTY_LABEL: str = (
    "[확인 필요] L3 실물 검증 없음: 실제 차량 실측 데이터(CSV/JSON)와 교정 기록이 아직 제출되지 않았다. "
    "시뮬레이션 예측만으로는 실물 검증을 대체할 수 없으며, 실측 수치를 임의로 채우지 않는다"
)
L3_POST_HOC_DISQUALIFIED_LABEL: str = (
    "보정 뒤 수치를 검증이라 부르지 않는다(M-09 / V1): 실측 이후 파라미터를 조정한 실행은 "
    "사전 등록(pre-registered) L3 검증이 아니라 사후 보정(post-hoc calibration)으로만 기록한다"
)
L3_PREREGISTRATION_RULE_LABEL: str = (
    "사전 등록 원칙(M-09): 시뮬레이션 등판 한계 예측 해시와 커밋 시각이 실제 차량 실측 시각보다 앞서야 "
    "정직한 L3 검증으로 인정한다"
)
L3_SIM_ONLY_LIMITATION_LABEL: str = (
    "모델 한계 고지(V1): 강체·균일 중력·집중 마찰 근사만 포함하며 타이어 변형, 노면 미세 요철, "
    "배터리 전압 강하, 기어박스 백래시·열손실은 모델 밖이다"
)
L3_GO_THRESHOLD_PROPOSED_LABEL: str = (
    "Go 기준 [제안]: 사전 등록된 예측과 실측의 상대 오차 15% 이하 (issue #247)"
)

PLACEHOLDER_TOKENS: frozenset[str] = frozenset(
    {"", "tbd", "todo", "n/a", "na", "none", "null", "미정", "없음", "출처 없음", "[확인 필요]"}
)

REQUIRED_CSV_COLUMNS: tuple[str, ...] = (
    "trial_id",
    "incline_deg",
    "incline_uncertainty_deg",
    "climbed",
    "max_distance_m",
    "distance_uncertainty_m",
    "elevation_gain_m",
    "elevation_uncertainty_m",
    "measured_at_iso",
)

SensorUnit = Literal["deg", "rad", "m", "kg", "N*m", "V", "1"]
"""Closed sensor calibration unit vocabulary for physical lab instruments (includes `deg` for inclinometers)."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class L3ValidationStatus(StrEnum):
    """Honest L3 physical validation disposition (issue #247)."""

    L3_UNVERIFIED = "L3_UNVERIFIED"
    """No real physical lab measurements provided yet (or dataset explicitly marked unverified/placeholder)."""

    L3_VERIFIED_WITHIN_GO = "L3_VERIFIED_WITHIN_GO"
    """Pre-registered prediction compared against real physical trials; relative error <= Go threshold (15%)."""

    L3_FAILED_EXCEEDS_GO = "L3_FAILED_EXCEEDS_GO"
    """Pre-registered prediction compared against real physical trials; relative error > Go threshold (15%)."""

    L3_INCOMPLETE_MEASUREMENT = "L3_INCOMPLETE_MEASUREMENT"
    """Real physical data provided, but climb-limit bracket or angle overlap is insufficient to determine error."""

    POST_HOC_CALIBRATION_ONLY = "POST_HOC_CALIBRATION_ONLY"
    """Disqualified as validation: model was tuned after measurement or prediction timestamp does not precede measurement."""


class PhysicalDataProvenanceKind(StrEnum):
    """Distinguishes real physical lab data from synthetic/dry-run test fixtures."""

    REAL_PHYSICAL_LAB = "real_physical_lab"
    SYNTHETIC_HARNESS_CHECK = "synthetic_harness_check"
    UNCOLLECTED = "uncollected"


class PhysicalMeasurementBadge(StrEnum):
    """L3 physical dataset provenance badge (separate from `kinetra_core.Badge` project badges)."""

    MEASURED = "measured"
    DECLARED = "declared"


# ---------------------------------------------------------------------------
# Internal deterministic helpers
# ---------------------------------------------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _parse_iso_datetime(value: str, field_name: str) -> datetime:
    text = value.strip()
    if not text:
        raise ValueError(f"{field_name} must be a non-empty ISO-8601 timestamp")
    normalized = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise ValueError(f"{field_name} must be a valid ISO-8601 timestamp with timezone, got {value!r}") from exc
    if dt.tzinfo is None:
        raise ValueError(f"{field_name} must include a timezone offset (e.g., 'Z' or '+09:00'), got {value!r}")
    return dt


def _is_placeholder(text: str | None) -> bool:
    if text is None:
        return True
    cleaned = text.strip().casefold()
    return cleaned in PLACEHOLDER_TOKENS


def _dedupe(items: Sequence[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _parse_bool_cell(raw: str, *, field_name: str, row_idx: int) -> bool:
    folded = raw.strip().casefold()
    if folded in {"true", "1", "yes", "y", "pass", "met"}:
        return True
    if folded in {"false", "0", "no", "n", "fail", "failed"}:
        return False
    raise ValueError(f"row {row_idx}: {field_name} must be a boolean ('true'/'false'/'1'/'0'), got {raw!r}")


def _parse_float_cell(raw: str, *, field_name: str, row_idx: int) -> float:
    text = raw.strip()
    if not text:
        raise ValueError(f"row {row_idx}: missing numeric value for {field_name}")
    try:
        val = float(text)
    except ValueError as exc:
        raise ValueError(f"row {row_idx}: invalid float for {field_name}: {raw!r}") from exc
    if not math.isfinite(val):
        raise ValueError(f"row {row_idx}: non-finite value for {field_name}: {raw!r}")
    return val


def _extract_chassis_kinematics(
    frames: Sequence[Any],
    *,
    body_id: str,
    timestep_s: float,
) -> tuple[float, float, float, float, float, float, float]:
    """Extract real simulated chassis kinematics strictly from MuJoCo `Frame` output."""
    if not frames:
        raise ValueError("recorded frame stream must not be empty")
    positions: list[tuple[float, float, float]] = []
    for frame in frames:
        pose = next((p for p in frame.poses if p.body == body_id), None)
        if pose is None:
            raise ValueError(f"chassis body {body_id!r} missing from frame tick {frame.tick}")
        positions.append((float(pose.position.x), float(pose.position.y), float(pose.position.z)))
    xs = [p[0] for p in positions]
    zs = [p[2] for p in positions]
    max_speed = 0.0
    for idx in range(1, len(positions)):
        dt = (frames[idx].tick - frames[idx - 1].tick) * timestep_s
        if dt > 0.0:
            dx = positions[idx][0] - positions[idx - 1][0]
            dy = positions[idx][1] - positions[idx - 1][1]
            dz = positions[idx][2] - positions[idx - 1][2]
            spd = math.hypot(dx, dy, dz) / dt
            if spd > max_speed:
                max_speed = spd
    return xs[0], xs[-1], max(xs), zs[0], zs[-1], max(zs), max_speed


# ---------------------------------------------------------------------------
# Earth physics & pre-registered MuJoCo prediction models
# ---------------------------------------------------------------------------


class EarthBodySnapshot(_Strict):
    """Earth physical constants loaded strictly from `data/bodies/earth.json` (zero literals)."""

    planet: Literal["earth"] = "earth"
    gravity_m_per_s2: _Positive
    gravity_badge: Badge
    gravity_source_ref: str = Field(min_length=1)
    atmosphere_density_kg_per_m3: _NonNegative
    atmosphere_badge: Badge
    ground_friction_nominal: _Positive
    ground_friction_low: _Positive
    ground_friction_high: _Positive
    ground_friction_badge: Badge


class EarthInclineSimulationPoint(_Strict):
    """Real MuJoCo nominal preview + Monte Carlo verdict at one ramp incline on Earth."""

    incline_deg: Annotated[float, Field(allow_inf_nan=False, gt=0.0, lt=90.0)]
    incline_rad: Annotated[float, Field(allow_inf_nan=False, gt=0.0, lt=math.pi / 2.0)]
    project_hash: _Hash
    nominal_is_verdict: Literal[False] = False
    nominal_honesty_label: Literal["1회 실행. 판정이 아닙니다"] = PREVIEW_NOT_VERDICT_LABEL
    nominal_end_reason: str
    nominal_start_x_m: _Finite
    nominal_final_x_m: _Finite
    nominal_max_x_m: _Finite
    nominal_start_z_m: _Finite
    nominal_final_z_m: _Finite
    nominal_max_z_m: _Finite
    nominal_elevation_gain_m: _Finite
    nominal_max_speed_m_s: _NonNegative
    nominal_goal_result: GoalResult
    nominal_trajectory: TrajectoryEvidence
    verdict: Verdict
    asymmetry: VerdictAsymmetry
    elapsed_wall_s: _NonNegative

    @model_validator(mode="after")
    def _validate_point(self) -> "EarthInclineSimulationPoint":
        if self.verdict.planet != M09_PLANET:
            raise ValueError(f"expected Earth verdict, got planet={self.verdict.planet!r}")
        if self.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
            raise ValueError(f"V1 requires Monte Carlo n_samples >= {MIN_MONTE_CARLO_SAMPLES}")
        if self.nominal_trajectory.platform != self.verdict.platform:
            raise ValueError("nominal preview and Monte Carlo verdict PlatformTag must match (H1)")
        if not math.isclose(math.radians(self.incline_deg), self.incline_rad, rel_tol=0.0, abs_tol=1e-9):
            raise ValueError("incline_rad must equal math.radians(incline_deg)")
        return self


class ClimbLimitBracket(_Strict):
    """Bracketing estimate of maximum climbable incline angle [deg] from a sweep."""

    highest_pass_deg: _Finite | None = None
    lowest_fail_deg: _Finite | None = None
    midpoint_deg: _Finite | None = None
    half_width_deg: _NonNegative | None = None
    threshold_p_success: Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=1.0)] = 0.5
    bracketed: bool = False
    note: str

    @model_validator(mode="after")
    def _check_bracket(self) -> "ClimbLimitBracket":
        if self.bracketed:
            if (
                self.highest_pass_deg is None
                or self.lowest_fail_deg is None
                or self.midpoint_deg is None
                or self.half_width_deg is None
            ):
                raise ValueError("bracketed=True requires highest_pass_deg, lowest_fail_deg, midpoint_deg, half_width_deg")
            if self.lowest_fail_deg <= self.highest_pass_deg:
                raise ValueError("lowest_fail_deg must exceed highest_pass_deg when bracketed=True")
        return self


class EarthPreregisteredPrediction(_Strict):
    """Pre-registered Earth MuJoCo prediction record committed BEFORE physical measurements."""

    schema_version: Literal[1] = M09_SCHEMA_VERSION
    planet: Literal["earth"] = M09_PLANET
    prediction_id: str = Field(min_length=1, max_length=128)
    starter_id: str = Field(min_length=1, max_length=128)
    preregistered_at_iso: str | None = None
    prediction_commit_sha: str | None = None
    post_hoc_tuned: bool = False
    earth_body: EarthBodySnapshot
    goal: Goal
    goal_hash: _Hash
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    n_samples: Annotated[int, Field(strict=True, ge=MIN_MONTE_CARLO_SAMPLES)]
    duration_s: _Positive
    timestep_s: _Positive
    platform: PlatformTag
    incline_points: tuple[EarthInclineSimulationPoint, ...]
    predicted_climb_limit: ClimbLimitBracket
    model_labels: tuple[str, ...]
    out_of_model_disclosures: tuple[str, ...]
    prediction_hash: _Hash
    total_wall_time_s: _NonNegative

    @model_validator(mode="after")
    def _validate_prediction(self) -> "EarthPreregisteredPrediction":
        if not self.incline_points:
            raise ValueError("incline_points must not be empty")
        angles = [pt.incline_deg for pt in self.incline_points]
        if angles != sorted(angles) or len(set(angles)) != len(angles):
            raise ValueError("incline_points must be strictly sorted by incline_deg without duplicates")
        for pt in self.incline_points:
            if pt.verdict.platform != self.platform:
                raise ValueError("all incline simulation points must share the same PlatformTag (H1)")
        if self.preregistered_at_iso is not None:
            _parse_iso_datetime(self.preregistered_at_iso, "preregistered_at_iso")
        if UNIFORM_GRAVITY_LABEL not in self.model_labels:
            raise ValueError(f"missing mandatory W-06 label {UNIFORM_GRAVITY_LABEL!r}")
        if GRAVITY_OUT_OF_MODEL_ITEM not in self.out_of_model_disclosures:
            raise ValueError(f"missing mandatory W-06 disclosure {GRAVITY_OUT_OF_MODEL_ITEM!r}")
        return self


# ---------------------------------------------------------------------------
# Physical measurement ingestion models (calibration + sensor uncertainty)
# ---------------------------------------------------------------------------


class SensorCalibrationRecord(_Strict):
    """Calibration & specification metadata for one physical test instrument."""

    sensor_id: str = Field(min_length=1, max_length=120)
    quantity: Literal["incline_angle", "distance", "elevation", "mass", "motor_torque", "battery_voltage", "friction"]
    instrument_model: str = Field(min_length=1, max_length=200)
    unit: SensorUnit
    accuracy_abs: _NonNegative
    resolution_abs: _NonNegative
    calibrated_at_iso: str
    calibration_method: str = Field(min_length=1, max_length=400)
    certificate_or_log_ref: str | None = None

    @model_validator(mode="after")
    def _validate_calibration(self) -> "SensorCalibrationRecord":
        _parse_iso_datetime(self.calibrated_at_iso, "calibrated_at_iso")
        for fname in ("sensor_id", "instrument_model", "calibration_method"):
            if _is_placeholder(getattr(self, fname)):
                raise ValueError(f"calibration.{fname} must not be a placeholder")
        return self


class PhysicalEnvironmentMetadata(_Strict):
    """Measured laboratory/field test environment metadata for an Earth experiment."""

    location: str = Field(min_length=1, max_length=200)
    surface_material: str = Field(min_length=1, max_length=200)
    ambient_temperature_c: _Finite | None = None
    relative_humidity_pct: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=100.0)] | None = None
    vehicle_measured_mass_kg: _Positive | None = None
    vehicle_mass_uncertainty_kg: _NonNegative | None = None
    battery_voltage_start_v: _Positive | None = None
    battery_voltage_end_v: _Positive | None = None
    measured_surface_friction_mu: _Positive | None = None
    surface_friction_uncertainty: _NonNegative | None = None


class PhysicalTrialMeasurement(_Strict):
    """One physical trial measurement at a specific ramp incline angle with sensor uncertainty."""

    trial_id: str = Field(min_length=1, max_length=120)
    incline_deg: Annotated[float, Field(allow_inf_nan=False, gt=0.0, lt=90.0)]
    incline_uncertainty_deg: _NonNegative
    climbed: bool
    max_distance_m: _Finite
    distance_uncertainty_m: _NonNegative
    elevation_gain_m: _Finite
    elevation_uncertainty_m: _NonNegative
    measured_at_iso: str
    run_duration_s: _Positive | None = None
    video_ref: str | None = None
    notes: str | None = None

    @model_validator(mode="after")
    def _validate_trial(self) -> "PhysicalTrialMeasurement":
        _parse_iso_datetime(self.measured_at_iso, "measured_at_iso")
        if _is_placeholder(self.trial_id):
            raise ValueError("trial_id must not be a placeholder")
        return self


class PhysicalMeasurementDataset(_Strict):
    """Structured real-world Earth experiment dataset ingested from CSV or JSON.

    Strict V1/V5 guardrails:
    - `provenance_kind` MUST be `PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB` to ever leave
      `L3_UNVERIFIED`. Datasets marked `SYNTHETIC_HARNESS_CHECK` or `UNCOLLECTED` are accepted
      for harness inspection/testing but ALWAYS stay `L3_UNVERIFIED` with `[확인 필요]`.
    - Real physical datasets must include `badge=PhysicalMeasurementBadge.MEASURED`, non-empty
      `operator`, `vehicle_build_id`, at least one `SensorCalibrationRecord` covering
      `"incline_angle"`, and raw artifact/video references.
    """

    schema_version: Literal[1] = M09_SCHEMA_VERSION
    dataset_id: str = Field(min_length=1, max_length=128)
    planet: Literal["earth"] = M09_PLANET
    provenance_kind: PhysicalDataProvenanceKind = PhysicalDataProvenanceKind.UNCOLLECTED
    badge: PhysicalMeasurementBadge = PhysicalMeasurementBadge.DECLARED
    operator: str | None = None
    vehicle_build_id: str | None = None
    preregistered_prediction_hash: _Hash | None = None
    environment: PhysicalEnvironmentMetadata | None = None
    calibrations: tuple[SensorCalibrationRecord, ...] = ()
    raw_artifact_refs: tuple[str, ...] = ()
    trials: tuple[PhysicalTrialMeasurement, ...] = ()
    notes: str | None = None

    @model_validator(mode="after")
    def _validate_dataset(self) -> "PhysicalMeasurementDataset":
        seen_ids: set[str] = set()
        for trial in self.trials:
            if trial.trial_id in seen_ids:
                raise ValueError(f"duplicate trial_id {trial.trial_id!r}")
            seen_ids.add(trial.trial_id)

        if self.provenance_kind is PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB:
            if self.badge is not PhysicalMeasurementBadge.MEASURED:
                raise ValueError("real_physical_lab dataset must use badge='measured' (V5)")
            if _is_placeholder(self.operator):
                raise ValueError("real_physical_lab dataset requires non-empty operator name")
            if _is_placeholder(self.vehicle_build_id):
                raise ValueError("real_physical_lab dataset requires non-empty vehicle_build_id")
            if not self.trials:
                raise ValueError("real_physical_lab dataset must include at least one trial measurement")
            if not self.calibrations:
                raise ValueError("real_physical_lab dataset requires sensor calibration metadata")
            quantities = {c.quantity for c in self.calibrations}
            if "incline_angle" not in quantities:
                raise ValueError("real_physical_lab dataset requires an 'incline_angle' calibration record")
            if self.environment is None:
                raise ValueError("real_physical_lab dataset requires PhysicalEnvironmentMetadata")
            if not self.raw_artifact_refs or any(_is_placeholder(r) for r in self.raw_artifact_refs):
                raise ValueError("real_physical_lab dataset requires non-empty raw_artifact_refs (e.g. raw log/video)")
        return self

    def earliest_measurement_time(self) -> datetime | None:
        if not self.trials:
            return None
        return min(_parse_iso_datetime(t.measured_at_iso, "measured_at_iso") for t in self.trials)

    def dataset_hash(self) -> str:
        return _sha256(self.model_dump(mode="json"))


# ---------------------------------------------------------------------------
# Residual comparison & honesty report models
# ---------------------------------------------------------------------------


class InclineAngleComparison(_Strict):
    """Per-angle comparison between simulated Earth MuJoCo output and physical trials."""

    incline_deg: _Positive
    incline_uncertainty_deg: _NonNegative
    sim_n_samples: _PositiveInt
    sim_p_success: float | None
    sim_ci_low: float | None
    sim_ci_high: float | None
    sim_nominal_max_x_m: _Finite
    sim_nominal_elevation_gain_m: _Finite
    physical_n_trials: _PositiveInt
    physical_n_climbed: _NonNegativeInt
    physical_p_success: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    physical_ci_low: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    physical_ci_high: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    physical_mean_max_distance_m: _Finite
    physical_distance_uncertainty_m: _NonNegative
    physical_mean_elevation_gain_m: _Finite
    physical_elevation_uncertainty_m: _NonNegative
    p_success_residual: float | None
    """`sim_p_success - physical_p_success`."""
    p_success_ci_overlaps: bool
    distance_residual_m: _Finite
    """`sim_nominal_max_x_m - physical_mean_max_distance_m`."""
    distance_within_sensor_bound: bool
    elevation_residual_m: _Finite
    """`sim_nominal_elevation_gain_m - physical_mean_elevation_gain_m`."""
    elevation_within_sensor_bound: bool
    sufficient_repeat_trials: bool


class ResidualBoundsSummary(_Strict):
    """Climb-limit residual and uncertainty bounds comparing pre-registered prediction vs physical data."""

    predicted_limit_deg: _Finite | None = None
    predicted_half_width_deg: _NonNegative | None = None
    physical_limit_deg: _Finite | None = None
    physical_bracket_half_width_deg: _NonNegative | None = None
    physical_sensor_uncertainty_deg: _NonNegative | None = None
    combined_uncertainty_rss_deg: _NonNegative | None = None
    combined_uncertainty_worst_case_deg: _NonNegative | None = None
    signed_residual_deg: _Finite | None = None
    """`predicted_limit_deg - physical_limit_deg` (positive = simulation over-predicted climb limit)."""
    abs_residual_deg: _NonNegative | None = None
    relative_error: _NonNegative | None = None
    """`|predicted_limit_deg - physical_limit_deg| / physical_limit_deg`."""
    relative_error_lower_bound: _NonNegative | None = None
    """Optimistic relative error bound accounting for combined uncertainty."""
    relative_error_upper_bound: _NonNegative | None = None
    """Conservative worst-case relative error bound accounting for combined uncertainty."""
    go_threshold_relative_error: _Positive = MAX_RELATIVE_ERROR_PROPOSED
    within_go_threshold_point: bool | None = None
    within_go_threshold_worst_case: bool | None = None
    residual_within_combined_uncertainty: bool | None = None
    note: str


class PreregistrationAudit(_Strict):
    """Audit proving (or rejecting) that the simulation prediction preceded physical measurement."""

    is_preregistered: bool
    post_hoc_tuned: bool
    prediction_hash_matches_dataset: bool | None = None
    preregistered_at_iso: str | None = None
    earliest_measurement_at_iso: str | None = None
    prediction_precedes_measurement: bool | None = None
    prediction_commit_sha: str | None = None
    violations: tuple[str, ...] = ()
    summary: str


class EarthPhysicalValidationReport(_Strict):
    """Complete M-09 L3 Earth physical-experiment comparison & honesty report."""

    schema_version: Literal[1] = M09_SCHEMA_VERSION
    issue_id: Literal["M-09"] = "M-09"
    issue_number: Literal[247] = 247
    planet: Literal["earth"] = M09_PLANET
    status: L3ValidationStatus
    status_tag: str
    """Strictly contains `[확인 필요]` whenever `status` is `L3_UNVERIFIED` or `L3_INCOMPLETE_MEASUREMENT`."""
    l3_verified: bool
    go_criterion_passed: bool | None
    provenance_kind: PhysicalDataProvenanceKind
    prediction: EarthPreregisteredPrediction
    dataset_id: str | None = None
    dataset_hash: _Hash | None = None
    physical_trial_count: _NonNegativeInt = 0
    physical_climb_limit: ClimbLimitBracket | None = None
    angle_comparisons: tuple[InclineAngleComparison, ...] = ()
    residual_bounds: ResidualBoundsSummary
    preregistration_audit: PreregistrationAudit
    honesty_summary: str
    honesty_labels: tuple[str, ...]
    next_actions: tuple[str, ...] = ()
    report_hash: _Hash

    @model_validator(mode="after")
    def _enforce_honesty_invariants(self) -> "EarthPhysicalValidationReport":
        if self.status is L3ValidationStatus.L3_UNVERIFIED:
            if self.l3_verified is not False:
                raise ValueError("L3_UNVERIFIED report must have l3_verified=False")
            if self.go_criterion_passed is not None:
                raise ValueError("L3_UNVERIFIED report must have go_criterion_passed=None")
            if UNVERIFIED_TAG not in self.status_tag or UNVERIFIED_TAG not in self.honesty_summary:
                raise ValueError(f"L3_UNVERIFIED report must carry {UNVERIFIED_TAG!r} in status_tag and honesty_summary")
            if L3_EMPTY_NOTICE not in self.honesty_summary:
                raise ValueError(f"L3_UNVERIFIED report must carry {L3_EMPTY_NOTICE!r}")
        if self.status is L3ValidationStatus.POST_HOC_CALIBRATION_ONLY:
            if self.l3_verified is not False:
                raise ValueError("POST_HOC_CALIBRATION_ONLY must have l3_verified=False")
            if self.go_criterion_passed is not False:
                raise ValueError("POST_HOC_CALIBRATION_ONLY must have go_criterion_passed=False")
        if self.provenance_kind is not PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB:
            if self.status is not L3ValidationStatus.L3_UNVERIFIED or self.l3_verified:
                raise ValueError("non-real physical data must NEVER produce a verified L3 status")
        return self


# ---------------------------------------------------------------------------
# CSV / JSON ingestion helpers
# ---------------------------------------------------------------------------


def parse_physical_measurements_csv(
    csv_text: str,
    *,
    dataset_id: str,
    provenance_kind: PhysicalDataProvenanceKind,
    badge: PhysicalMeasurementBadge = PhysicalMeasurementBadge.MEASURED,
    operator: str | None = None,
    vehicle_build_id: str | None = None,
    preregistered_prediction_hash: str | None = None,
    environment: PhysicalEnvironmentMetadata | Mapping[str, Any] | None = None,
    calibrations: Sequence[SensorCalibrationRecord | Mapping[str, Any]] = (),
    raw_artifact_refs: Sequence[str] = (),
    notes: str | None = None,
) -> PhysicalMeasurementDataset:
    """Parse physical experiment trial rows from CSV text alongside calibration & provenance metadata."""
    reader = csv.DictReader(io.StringIO(csv_text.strip()))
    if reader.fieldnames is None:
        raise ValueError("CSV input has no header row")
    header = {col.strip() for col in reader.fieldnames if col is not None}
    missing = [col for col in REQUIRED_CSV_COLUMNS if col not in header]
    if missing:
        raise ValueError(f"CSV missing required columns: {', '.join(missing)}")

    trials: list[PhysicalTrialMeasurement] = []
    for idx, raw_row in enumerate(reader, start=2):
        row = {k.strip(): (v.strip() if v is not None else "") for k, v in raw_row.items() if k is not None}
        if not any(row.values()):
            continue
        run_dur_raw = row.get("run_duration_s", "")
        run_duration_s = (
            _parse_float_cell(run_dur_raw, field_name="run_duration_s", row_idx=idx) if run_dur_raw else None
        )
        trials.append(
            PhysicalTrialMeasurement(
                trial_id=row["trial_id"],
                incline_deg=_parse_float_cell(row["incline_deg"], field_name="incline_deg", row_idx=idx),
                incline_uncertainty_deg=_parse_float_cell(
                    row["incline_uncertainty_deg"], field_name="incline_uncertainty_deg", row_idx=idx
                ),
                climbed=_parse_bool_cell(row["climbed"], field_name="climbed", row_idx=idx),
                max_distance_m=_parse_float_cell(row["max_distance_m"], field_name="max_distance_m", row_idx=idx),
                distance_uncertainty_m=_parse_float_cell(
                    row["distance_uncertainty_m"], field_name="distance_uncertainty_m", row_idx=idx
                ),
                elevation_gain_m=_parse_float_cell(
                    row["elevation_gain_m"], field_name="elevation_gain_m", row_idx=idx
                ),
                elevation_uncertainty_m=_parse_float_cell(
                    row["elevation_uncertainty_m"], field_name="elevation_uncertainty_m", row_idx=idx
                ),
                measured_at_iso=row["measured_at_iso"],
                run_duration_s=run_duration_s,
                video_ref=row.get("video_ref") or None,
                notes=row.get("notes") or None,
            )
        )

    env_model = (
        None
        if environment is None
        else environment
        if isinstance(environment, PhysicalEnvironmentMetadata)
        else PhysicalEnvironmentMetadata.model_validate(environment)
    )
    cal_models = tuple(
        c if isinstance(c, SensorCalibrationRecord) else SensorCalibrationRecord.model_validate(c)
        for c in calibrations
    )
    return PhysicalMeasurementDataset(
        dataset_id=dataset_id,
        provenance_kind=provenance_kind,
        badge=badge,
        operator=operator,
        vehicle_build_id=vehicle_build_id,
        preregistered_prediction_hash=preregistered_prediction_hash,
        environment=env_model,
        calibrations=cal_models,
        raw_artifact_refs=tuple(raw_artifact_refs),
        trials=tuple(trials),
        notes=notes,
    )


def parse_physical_measurements_json(raw: str | bytes | Mapping[str, Any]) -> PhysicalMeasurementDataset:
    """Validate a JSON string, bytes, or dict as a `PhysicalMeasurementDataset`."""
    if isinstance(raw, (str, bytes)):
        return PhysicalMeasurementDataset.model_validate_json(raw)
    return PhysicalMeasurementDataset.model_validate(raw)


def load_physical_measurements_file(
    path: str | Path,
    *,
    metadata_path: str | Path | None = None,
) -> PhysicalMeasurementDataset:
    """Load a physical experiment dataset from `.json` or `.csv` (+ companion metadata JSON for CSV)."""
    file_path = Path(path)
    suffix = file_path.suffix.lower()
    if suffix == ".json":
        return parse_physical_measurements_json(file_path.read_text(encoding="utf-8"))
    if suffix == ".csv":
        if metadata_path is None:
            raise ValueError("loading a CSV trial log requires metadata_path with calibration and provenance fields")
        meta = json.loads(Path(metadata_path).read_text(encoding="utf-8"))
        return parse_physical_measurements_csv(
            file_path.read_text(encoding="utf-8"),
            dataset_id=meta["dataset_id"],
            provenance_kind=PhysicalDataProvenanceKind(meta["provenance_kind"]),
            badge=PhysicalMeasurementBadge(meta.get("badge", PhysicalMeasurementBadge.MEASURED.value)),
            operator=meta.get("operator"),
            vehicle_build_id=meta.get("vehicle_build_id"),
            preregistered_prediction_hash=meta.get("preregistered_prediction_hash"),
            environment=meta.get("environment"),
            calibrations=meta.get("calibrations", ()),
            raw_artifact_refs=meta.get("raw_artifact_refs", ()),
            notes=meta.get("notes"),
        )
    raise ValueError(f"unsupported measurement file extension {suffix!r}; expected '.json' or '.csv'")


def create_unverified_dataset_template(
    *,
    dataset_id: str = "earth-m09-pending",
    preregistered_prediction_hash: str | None = None,
) -> PhysicalMeasurementDataset:
    """Return an honest empty `[확인 필요]` dataset template containing zero fabricated trials."""
    return PhysicalMeasurementDataset(
        dataset_id=dataset_id,
        provenance_kind=PhysicalDataProvenanceKind.UNCOLLECTED,
        badge=PhysicalMeasurementBadge.DECLARED,
        operator=None,
        vehicle_build_id=None,
        preregistered_prediction_hash=preregistered_prediction_hash,
        environment=None,
        calibrations=(),
        raw_artifact_refs=(),
        trials=(),
        notes=f"{UNVERIFIED_TAG} 실물 차량 실측 미수행 상태 템플릿 — 실제 시험 전까지 trials를 임의로 채우지 않는다.",
    )


# ---------------------------------------------------------------------------
# Bracket, residual, and pre-registration analysis helpers
# ---------------------------------------------------------------------------


def build_earth_climb_goal(
    *,
    chassis_instance_id: str = M09_DEFAULT_CHASSIS_ID,
    min_x_m: float = M09_DEFAULT_CLIMB_MIN_X_M,
    max_x_m: float = M09_DEFAULT_CLIMB_MAX_X_M,
    half_width_y_m: float = M09_DEFAULT_CLIMB_HALF_WIDTH_Y_M,
    min_z_m: float = M09_DEFAULT_CLIMB_MIN_Z_M,
    max_z_m: float = M09_DEFAULT_CLIMB_MAX_Z_M,
) -> Goal:
    """Build the canonical ramp-climb Goal evaluated across incline angles on Earth."""
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "climb-ramp",
                    "instance": chassis_instance_id,
                    "region": {
                        "min": {"x": min_x_m, "y": -half_width_y_m, "z": min_z_m},
                        "max": {"x": max_x_m, "y": half_width_y_m, "z": max_z_m},
                    },
                },
                {"kind": "no_break", "id": "intact"},
            ]
        }
    )


def compute_climb_limit_bracket(
    angle_success_rates: Sequence[tuple[float, float | None]],
    *,
    threshold_p_success: float = 0.5,
) -> ClimbLimitBracket:
    """Bracket the climb-limit angle between the highest passing angle (`p >= threshold`) and lowest failing angle (`p < threshold`)."""
    valid = sorted(
        [(float(deg), p) for deg, p in angle_success_rates if p is not None],
        key=lambda item: item[0],
    )
    if not valid:
        return ClimbLimitBracket(
            threshold_p_success=threshold_p_success,
            bracketed=False,
            note="유효한 성공률 측정점이 없어 등판 한계를 구간화할 수 없다",
        )

    pass_angles = [deg for deg, p in valid if p >= threshold_p_success]
    fail_angles = [deg for deg, p in valid if p < threshold_p_success]
    highest_pass = max(pass_angles) if pass_angles else None
    lowest_fail_above = (
        min((deg for deg in fail_angles if deg > highest_pass), default=None)
        if highest_pass is not None
        else (min(fail_angles) if fail_angles else None)
    )

    if highest_pass is not None and lowest_fail_above is not None:
        mid = 0.5 * (highest_pass + lowest_fail_above)
        half = 0.5 * (lowest_fail_above - highest_pass)
        return ClimbLimitBracket(
            highest_pass_deg=highest_pass,
            lowest_fail_deg=lowest_fail_above,
            midpoint_deg=mid,
            half_width_deg=half,
            threshold_p_success=threshold_p_success,
            bracketed=True,
            note=(
                f"등판 한계 구간 [{highest_pass:.2f}°, {lowest_fail_above:.2f}°] "
                f"(중간값 {mid:.2f}° ± {half:.2f}°, 기준 p_success >= {threshold_p_success:.2f})"
            ),
        )
    if highest_pass is not None:
        return ClimbLimitBracket(
            highest_pass_deg=highest_pass,
            lowest_fail_deg=None,
            midpoint_deg=None,
            half_width_deg=None,
            threshold_p_success=threshold_p_success,
            bracketed=False,
            note=(
                f"최대 시험 각도 {highest_pass:.2f}°까지 모두 등판 성공 — "
                "등판 실패 경사를 추가로 시험해야 한계 구간이 닫힌다"
            ),
        )
    return ClimbLimitBracket(
        highest_pass_deg=None,
        lowest_fail_deg=lowest_fail_above,
        midpoint_deg=None,
        half_width_deg=None,
        threshold_p_success=threshold_p_success,
        bracketed=False,
        note=(
            f"최소 시험 각도 {lowest_fail_above:.2f}°에서도 등판 실패 — "
            "더 완만한 경사를 시험해야 한계 구간이 닫힌다"
        ),
    )


def _compute_residual_bounds(
    *,
    sim_bracket: ClimbLimitBracket,
    phys_bracket: ClimbLimitBracket | None,
    phys_sensor_uncertainty_deg: float | None,
    go_threshold: float,
) -> ResidualBoundsSummary:
    if (
        phys_bracket is None
        or not sim_bracket.bracketed
        or not phys_bracket.bracketed
        or sim_bracket.midpoint_deg is None
        or sim_bracket.half_width_deg is None
        or phys_bracket.midpoint_deg is None
        or phys_bracket.half_width_deg is None
    ):
        return ResidualBoundsSummary(
            predicted_limit_deg=sim_bracket.midpoint_deg,
            predicted_half_width_deg=sim_bracket.half_width_deg,
            physical_limit_deg=None if phys_bracket is None else phys_bracket.midpoint_deg,
            physical_bracket_half_width_deg=None if phys_bracket is None else phys_bracket.half_width_deg,
            physical_sensor_uncertainty_deg=phys_sensor_uncertainty_deg,
            go_threshold_relative_error=go_threshold,
            note="예측 또는 실측 등판 한계 구간이 닫히지 않아 상대 오차와 잔차 한계를 확정할 수 없다",
        )

    sensor_u = 0.0 if phys_sensor_uncertainty_deg is None else phys_sensor_uncertainty_deg
    sim_u = sim_bracket.half_width_deg
    phys_u = phys_bracket.half_width_deg

    rss_u = math.sqrt(sim_u * sim_u + phys_u * phys_u + sensor_u * sensor_u)
    worst_u = sim_u + phys_u + sensor_u

    signed_res = sim_bracket.midpoint_deg - phys_bracket.midpoint_deg
    abs_res = abs(signed_res)

    phys_mid = phys_bracket.midpoint_deg
    rel_err = abs_res / phys_mid

    sim_lo = max(sim_bracket.midpoint_deg - sim_u, 1e-9)
    sim_hi = sim_bracket.midpoint_deg + sim_u
    phys_lo = max(phys_bracket.midpoint_deg - phys_u - sensor_u, 1e-9)
    phys_hi = phys_bracket.midpoint_deg + phys_u + sensor_u

    if sim_hi >= phys_lo and phys_hi >= sim_lo:
        rel_lo = 0.0
    elif sim_lo > phys_hi:
        rel_lo = (sim_lo - phys_hi) / phys_hi
    else:
        rel_lo = (phys_lo - sim_hi) / phys_lo

    rel_hi = max(
        abs(sim_hi - phys_lo) / phys_lo,
        abs(sim_lo - phys_hi) / phys_hi,
        abs(sim_lo - phys_lo) / phys_lo,
        abs(sim_hi - phys_hi) / phys_hi,
    )

    return ResidualBoundsSummary(
        predicted_limit_deg=sim_bracket.midpoint_deg,
        predicted_half_width_deg=sim_u,
        physical_limit_deg=phys_mid,
        physical_bracket_half_width_deg=phys_u,
        physical_sensor_uncertainty_deg=sensor_u,
        combined_uncertainty_rss_deg=rss_u,
        combined_uncertainty_worst_case_deg=worst_u,
        signed_residual_deg=signed_res,
        abs_residual_deg=abs_res,
        relative_error=rel_err,
        relative_error_lower_bound=rel_lo,
        relative_error_upper_bound=rel_hi,
        go_threshold_relative_error=go_threshold,
        within_go_threshold_point=rel_err <= go_threshold,
        within_go_threshold_worst_case=rel_hi <= go_threshold,
        residual_within_combined_uncertainty=abs_res <= worst_u,
        note=(
            f"예측 {sim_bracket.midpoint_deg:.2f}° (±{sim_u:.2f}°) vs "
            f"실측 {phys_mid:.2f}° (±{phys_u:.2f}° 구간, 센서 ±{sensor_u:.2f}°): "
            f"잔차 {signed_res:+.2f}°, 점 상대오차 {rel_err * 100.0:.1f}% "
            f"(불확실성 포함 구간 {rel_lo * 100.0:.1f}% ~ {rel_hi * 100.0:.1f}%, "
            f"Go 기준 [제안] <= {go_threshold * 100.0:.0f}%)"
        ),
    )


def _audit_preregistration(
    prediction: EarthPreregisteredPrediction,
    dataset: PhysicalMeasurementDataset | None,
) -> PreregistrationAudit:
    violations: list[str] = []
    if prediction.post_hoc_tuned:
        violations.append("예측 모델이 실측 이후 보정(post_hoc_tuned=True)되어 사전 등록 검증 자격을 잃었다")

    earliest_dt = None if dataset is None else dataset.earliest_measurement_time()
    earliest_iso = None if earliest_dt is None else earliest_dt.isoformat()

    hash_matches: bool | None = None
    if dataset is not None and dataset.preregistered_prediction_hash is not None:
        hash_matches = dataset.preregistered_prediction_hash == prediction.prediction_hash
        if not hash_matches:
            violations.append(
                f"실측 데이터에 기록된 사전 등록 예측 해시({dataset.preregistered_prediction_hash})가 "
                f"현재 예측 해시({prediction.prediction_hash})와 다르다"
            )
    elif dataset is not None and dataset.provenance_kind is PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB:
        violations.append("실측 데이터셋에 사전 등록 prediction_hash가 기록되지 않았다")

    precedes: bool | None = None
    if dataset is not None and dataset.provenance_kind is PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB:
        if prediction.preregistered_at_iso is None:
            violations.append("예측 레코드에 사전 등록 시각(preregistered_at_iso)이 기록되지 않았다")
        elif earliest_dt is not None:
            pred_dt = _parse_iso_datetime(prediction.preregistered_at_iso, "preregistered_at_iso")
            precedes = pred_dt < earliest_dt
            if not precedes:
                violations.append(
                    f"사전 등록 시각({prediction.preregistered_at_iso})이 최초 실측 시각({earliest_iso})보다 "
                    "앞서지 않는다"
                )
        if _is_placeholder(prediction.prediction_commit_sha):
            violations.append("예측 레코드에 사전 등록 커밋 SHA(prediction_commit_sha)가 기록되지 않았다")

    is_prereg = (not prediction.post_hoc_tuned) and len(violations) == 0
    if dataset is None or dataset.provenance_kind is not PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB:
        summary = (
            "사전 등록 검증 대기 [확인 필요]: 실제 차량 실측 데이터 제출 시 커밋 SHA, 시각 선행성, 예측 해시 일치를 감사한다"
            if not prediction.post_hoc_tuned
            else L3_POST_HOC_DISQUALIFIED_LABEL
        )
    elif is_prereg:
        summary = (
            f"사전 등록 확인: 커밋 {prediction.prediction_commit_sha}, "
            f"예측 시각({prediction.preregistered_at_iso}) < 최초 실측({earliest_iso}), 예측 해시 일치"
        )
    else:
        summary = f"사전 등록 위반({len(violations)}건): {violations[0]}"

    return PreregistrationAudit(
        is_preregistered=is_prereg,
        post_hoc_tuned=prediction.post_hoc_tuned,
        prediction_hash_matches_dataset=hash_matches,
        preregistered_at_iso=prediction.preregistered_at_iso,
        earliest_measurement_at_iso=earliest_iso,
        prediction_precedes_measurement=precedes,
        prediction_commit_sha=prediction.prediction_commit_sha,
        violations=tuple(violations),
        summary=summary,
    )


# ---------------------------------------------------------------------------
# Main harness: EarthPhysicalValidation
# ---------------------------------------------------------------------------


class EarthPhysicalValidation:
    """M-09 L3 Earth physical-experiment comparison harness (issue #247).

    Runs live Earth MuJoCo simulations using `data/bodies/earth.json` (zero gravity/density
    literals), computes pre-registered climb-limit predictions with Monte Carlo 95% Wilson CI,
    ingests physical CSV/JSON measurements with sensor uncertainty & calibration metadata,
    and produces an honest `EarthPhysicalValidationReport` that strictly remains
    `L3_UNVERIFIED` / `[확인 필요]` until genuine pre-registered lab data is provided.
    """

    def __init__(
        self,
        *,
        starter_id: str = M09_DEFAULT_STARTER_ID,
        ramp_prop_id: str = M09_DEFAULT_RAMP_PROP_ID,
        chassis_instance_id: str = M09_DEFAULT_CHASSIS_ID,
        inclines_deg: Sequence[float] = M09_DEFAULT_INCLINES_DEG,
        seed: int = M09_DEFAULT_SEED,
        n_samples: int = M09_DEFAULT_N_SAMPLES,
        duration_s: float = M09_DEFAULT_DURATION_S,
        timestep_s: float = M09_DEFAULT_TIMESTEP_S,
        go_relative_error_threshold: float = MAX_RELATIVE_ERROR_PROPOSED,
        angle_match_tolerance_deg: float = 0.5,
        starters_directory: Path | None = None,
        bodies_directory: Path | None = None,
        cache: PartCache | None = None,
    ) -> None:
        if n_samples < MIN_MONTE_CARLO_SAMPLES:
            raise ValueError(
                f"V1 requires Monte Carlo n_samples >= {MIN_MONTE_CARLO_SAMPLES}, got {n_samples}; "
                "a 1-sample preview run is never a verdict"
            )
        if not (0 <= seed <= MAX_SEED):
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
        if not math.isfinite(duration_s) or duration_s <= 0.0:
            raise ValueError(f"duration_s must be finite and > 0, got {duration_s!r}")
        if not math.isfinite(timestep_s) or timestep_s <= 0.0:
            raise ValueError(f"timestep_s must be finite and > 0, got {timestep_s!r}")
        if not math.isfinite(go_relative_error_threshold) or not (0.0 < go_relative_error_threshold <= 1.0):
            raise ValueError(f"go_relative_error_threshold must be in (0, 1], got {go_relative_error_threshold!r}")
        cleaned_angles = tuple(sorted(float(a) for a in inclines_deg))
        if not cleaned_angles or any(not math.isfinite(a) or not (0.0 < a < 90.0) for a in cleaned_angles):
            raise ValueError("inclines_deg must contain finite angles strictly between 0 and 90 degrees")
        if len(set(cleaned_angles)) != len(cleaned_angles):
            raise ValueError("inclines_deg must not contain duplicate angles")

        self.starter_id = starter_id
        self.ramp_prop_id = ramp_prop_id
        self.chassis_instance_id = chassis_instance_id
        self.inclines_deg = cleaned_angles
        self.seed = seed
        self.n_samples = n_samples
        self.duration_s = duration_s
        self.timestep_s = timestep_s
        self.go_relative_error_threshold = go_relative_error_threshold
        self.angle_match_tolerance_deg = angle_match_tolerance_deg
        self.starters_directory = starters_directory
        self.bodies_directory = bodies_directory
        self.cache = PartCache(max_entries=64) if cache is None else cache

    def load_earth_body_snapshot(self) -> EarthBodySnapshot:
        """Load Earth physical parameters strictly from `data/bodies/earth.json`."""
        body = load_body(M09_PLANET, directory=self.bodies_directory)
        return EarthBodySnapshot(
            gravity_m_per_s2=body.gravity.value,
            gravity_badge=body.gravity.badge,
            gravity_source_ref=body.gravity.source.ref,
            atmosphere_density_kg_per_m3=body.atmosphere_density.value,
            atmosphere_badge=body.atmosphere_density.badge,
            ground_friction_nominal=body.ground_friction.value.value,
            ground_friction_low=body.ground_friction.distribution.low,
            ground_friction_high=body.ground_friction.distribution.high,
            ground_friction_badge=body.ground_friction.value.badge,
        )

    def build_project_for_incline(
        self,
        incline_deg: float,
        *,
        base_project: Project | None = None,
    ) -> Project:
        """Return an Earth `Project` with the target ramp prop set to `incline_deg`."""
        if not math.isfinite(incline_deg) or not (0.0 < incline_deg < 90.0):
            raise ValueError(f"incline_deg must be in (0, 90), got {incline_deg!r}")
        project = (
            load_starter_project(self.starter_id, planet=M09_PLANET, directory=self.starters_directory)
            if base_project is None
            else base_project
        )
        if project.world.planet != M09_PLANET:
            raise ValueError(f"EarthPhysicalValidation requires planet='earth', got {project.world.planet!r}")

        raw = project.model_dump(mode="json")
        props = raw["world"]["terrain_props"]
        updated = False
        for prop in props:
            if prop.get("id") == self.ramp_prop_id and prop.get("kind") == "ramp":
                prop["incline"]["value"] = math.radians(incline_deg)
                updated = True
                break
        if not updated:
            raise ValueError(f"ramp terrain prop {self.ramp_prop_id!r} not found in project")

        built = Project.model_validate(raw)
        findings = check_placement(built)
        if findings:
            summary = "; ".join(f"{f.code.value}: {f.message}" for f in findings)
            raise RuntimeError(f"Earth ramp incline {incline_deg:.2f} deg failed check_placement: {summary}")
        return built

    def run_preregistered_prediction(
        self,
        *,
        prediction_id: str = "m09-earth-four-wheel-car-climb",
        preregistered_at_iso: str | None = None,
        prediction_commit_sha: str | None = None,
        post_hoc_tuned: bool = False,
        base_project: Project | None = None,
        goal: Goal | None = None,
    ) -> EarthPreregisteredPrediction:
        """Execute live Earth MuJoCo simulations across all configured incline angles.

        Uses `data/bodies/earth.json` exclusively via `kinetra_core.load_body("earth")` and
        `PreviewRun` / `run_verdict`. Returns an immutable `EarthPreregisteredPrediction`
        with SHA-256 `prediction_hash`, H1 `PlatformTag`, and climb-limit bracket.
        """
        t_total_start = time.perf_counter()
        raw_earth_body = load_body(M09_PLANET, directory=self.bodies_directory)
        earth_body = self.load_earth_body_snapshot()
        active_goal = build_earth_climb_goal(chassis_instance_id=self.chassis_instance_id) if goal is None else goal
        active_goal_hash = goal_hash(active_goal)

        points: list[EarthInclineSimulationPoint] = []
        bundle_platform: PlatformTag | None = None
        all_model_labels: list[str] = [UNIFORM_GRAVITY_LABEL]

        for idx, deg in enumerate(self.inclines_deg):
            t_pt = time.perf_counter()
            proj = self.build_project_for_incline(deg, base_project=base_project)
            p_hash = project_hash(proj)

            run = PreviewRun(
                proj,
                run_id=f"{prediction_id}-nominal-{idx}-{self.seed}",
                project_id=prediction_id,
                revision=0,
                duration_s=self.duration_s,
                seed=self.seed,
                kind=RunKind.PREVIEW,
                frame_every_ticks=1,
                cache=self.cache,
                timestep_s=self.timestep_s,
            )
            stream = list(run)
            frames, ended = stream[:-1], stream[-1]
            start_x, final_x, max_x, start_z, final_z, max_z, max_speed = _extract_chassis_kinematics(
                frames, body_id=self.chassis_instance_id, timestep_s=self.timestep_s
            )
            nom_goal_res = evaluate_goal(active_goal, run.started, frames, ended)

            verdict = run_verdict(
                proj,
                active_goal,
                n=self.n_samples,
                seed=self.seed,
                duration_s=self.duration_s,
                project_id=prediction_id,
                revision=0,
                cache=self.cache,
            )
            asymmetry = classify_verdict_asymmetry(verdict=verdict)
            if bundle_platform is None:
                bundle_platform = verdict.platform
            elif verdict.platform != bundle_platform:
                raise RuntimeError("PlatformTag changed mid-sweep within one process (H1 violation)")
            table = verdict_assumption_table(proj.assumptions, raw_earth_body, proj.design)
            all_model_labels.extend(assumption_table_gravity_labels(table, existing_labels=verdict.model_labels))

            points.append(
                EarthInclineSimulationPoint(
                    incline_deg=deg,
                    incline_rad=math.radians(deg),
                    project_hash=p_hash,
                    nominal_end_reason=ended.end.reason,
                    nominal_start_x_m=start_x,
                    nominal_final_x_m=final_x,
                    nominal_max_x_m=max_x,
                    nominal_start_z_m=start_z,
                    nominal_final_z_m=final_z,
                    nominal_max_z_m=max_z,
                    nominal_elevation_gain_m=max_z - start_z,
                    nominal_max_speed_m_s=max_speed,
                    nominal_goal_result=nom_goal_res,
                    nominal_trajectory=ended.end.trajectory,
                    verdict=verdict,
                    asymmetry=asymmetry,
                    elapsed_wall_s=max(time.perf_counter() - t_pt, 0.0),
                )
            )

        assert bundle_platform is not None
        sim_bracket = compute_climb_limit_bracket([(pt.incline_deg, pt.verdict.p_success) for pt in points])
        out_of_model = (
            GRAVITY_OUT_OF_MODEL_ITEM,
            "타이어·바퀴 탄성 변형 및 슬립 비율 모델",
            "노면 미세 요철 및 국소 마찰 변화",
            "실물 배터리 전압 강하, 기어박스 백래시 및 모터 열손실",
        )
        deduped_model_labels = _dedupe(all_model_labels)

        hash_payload = {
            "schema_version": M09_SCHEMA_VERSION,
            "planet": M09_PLANET,
            "prediction_id": prediction_id,
            "starter_id": self.starter_id,
            "goal_hash": active_goal_hash,
            "seed": self.seed,
            "n_samples": self.n_samples,
            "duration_s": self.duration_s,
            "timestep_s": self.timestep_s,
            "earth_body": earth_body.model_dump(mode="json"),
            "points": [
                {
                    "incline_deg": pt.incline_deg,
                    "project_hash": pt.project_hash,
                    "nominal_trajectory_hash": pt.nominal_trajectory.hash,
                    "verdict_p_success": pt.verdict.p_success,
                    "verdict_ci_low": pt.verdict.ci_low,
                    "verdict_ci_high": pt.verdict.ci_high,
                    "verdict_n_samples": pt.verdict.n_samples,
                }
                for pt in points
            ],
            "predicted_climb_limit": sim_bracket.model_dump(mode="json"),
        }

        return EarthPreregisteredPrediction(
            prediction_id=prediction_id,
            starter_id=self.starter_id,
            preregistered_at_iso=preregistered_at_iso,
            prediction_commit_sha=prediction_commit_sha,
            post_hoc_tuned=post_hoc_tuned,
            earth_body=earth_body,
            goal=active_goal,
            goal_hash=active_goal_hash,
            seed=self.seed,
            n_samples=self.n_samples,
            duration_s=self.duration_s,
            timestep_s=self.timestep_s,
            platform=bundle_platform,
            incline_points=tuple(points),
            predicted_climb_limit=sim_bracket,
            model_labels=deduped_model_labels,
            out_of_model_disclosures=out_of_model,
            prediction_hash=_sha256(hash_payload),
            total_wall_time_s=max(time.perf_counter() - t_total_start, 0.0),
        )

    def compare(
        self,
        prediction: EarthPreregisteredPrediction,
        dataset: PhysicalMeasurementDataset | None = None,
    ) -> EarthPhysicalValidationReport:
        """Compare a pre-registered Earth prediction against an optional physical dataset.

        Honesty contract:
        - `dataset is None`, `dataset.trials == ()`, or `dataset.provenance_kind != REAL_PHYSICAL_LAB`:
          ALWAYS returns `L3ValidationStatus.L3_UNVERIFIED` with `[확인 필요]` and `"L3 실물 검증 없음"`.
          Never fabricates physical measurements.
        - `prediction.post_hoc_tuned` or failed pre-registration audit on real data:
          Returns `L3ValidationStatus.POST_HOC_CALIBRATION_ONLY` ("보정 뒤 수치를 검증이라 부르지 않는다").
        - Pre-registered real data with closed climb-limit bracket:
          Evaluates residual bounds and `relative_error <= go_relative_error_threshold` (proposed 15%).
        """
        prereg_audit = _audit_preregistration(prediction, dataset)
        provenance_kind = (
            PhysicalDataProvenanceKind.UNCOLLECTED if dataset is None else dataset.provenance_kind
        )

        if (
            dataset is None
            or not dataset.trials
            or dataset.provenance_kind is not PhysicalDataProvenanceKind.REAL_PHYSICAL_LAB
        ):
            residual_bounds = _compute_residual_bounds(
                sim_bracket=prediction.predicted_climb_limit,
                phys_bracket=None,
                phys_sensor_uncertainty_deg=None,
                go_threshold=self.go_relative_error_threshold,
            )
            extra_reason = (
                "합성/드라이런 데이터셋은 L3 실물 검증으로 인정하지 않는다"
                if dataset is not None and dataset.provenance_kind is PhysicalDataProvenanceKind.SYNTHETIC_HARNESS_CHECK
                else "실물 차량 시험 데이터가 아직 제출되지 않았다"
            )
            status_tag = f"{UNVERIFIED_TAG} {L3_EMPTY_NOTICE}"
            honesty_summary = (
                f"{UNVERIFIED_TAG} {L3_EMPTY_NOTICE} — {extra_reason}. "
                f"사전 등록 지구 MuJoCo 예측({prediction.predicted_climb_limit.note})만 준비되었으며, "
                "실측 수치를 임의로 생성하지 않는다."
            )
            honesty_labels = _dedupe(
                (
                    L3_UNVERIFIED_HONESTY_LABEL,
                    L3_PREREGISTRATION_RULE_LABEL,
                    L3_SIM_ONLY_LIMITATION_LABEL,
                    L3_GO_THRESHOLD_PROPOSED_LABEL,
                    VERDICT_LABEL,
                    CI_LABEL,
                    PLATFORM_LABEL,
                )
            )
            next_actions = (
                "1. 실제 키트 차량 선정 및 질량·휠·모터 실측표 작성(docs/process/earth-physical-validation.md)",
                "2. 실측 전 `run_preregistered_prediction()` 결과를 커밋 SHA·시각과 함께 Git에 사전 등록",
                "3. 각 경사각당 3회 이상 실차 등판 시험 수행 및 경사계·줄자 교정 기록 + 영상 확보",
                "4. 실측 CSV/JSON을 `EarthPhysicalValidation.compare()`에 입력해 15% Go 기준 대조",
            )
            return self._finalize_report(
                status=L3ValidationStatus.L3_UNVERIFIED,
                status_tag=status_tag,
                l3_verified=False,
                go_criterion_passed=None,
                provenance_kind=provenance_kind,
                prediction=prediction,
                dataset_id=None if dataset is None else dataset.dataset_id,
                dataset_hash=None if dataset is None else dataset.dataset_hash(),
                physical_trial_count=0 if dataset is None else len(dataset.trials),
                physical_climb_limit=None,
                angle_comparisons=(),
                residual_bounds=residual_bounds,
                preregistration_audit=prereg_audit,
                honesty_summary=honesty_summary,
                honesty_labels=honesty_labels,
                next_actions=next_actions,
            )

        angle_groups: dict[float, list[PhysicalTrialMeasurement]] = {}
        for trial in dataset.trials:
            key = round(trial.incline_deg, 2)
            angle_groups.setdefault(key, []).append(trial)

        phys_rates: list[tuple[float, float]] = []
        angle_comparisons: list[InclineAngleComparison] = []
        max_angle_sensor_u = max(
            [t.incline_uncertainty_deg for t in dataset.trials]
            + [c.accuracy_abs for c in dataset.calibrations if c.quantity == "incline_angle"]
        )

        for angle_deg in sorted(angle_groups):
            group = angle_groups[angle_deg]
            n_trials = len(group)
            n_climbed = sum(1 for t in group if t.climbed)
            p_phys = n_climbed / n_trials
            ci_lo, ci_hi = wilson_ci(n_climbed, n_trials)
            phys_rates.append((angle_deg, p_phys))

            matched_sim = min(
                prediction.incline_points,
                key=lambda pt: abs(pt.incline_deg - angle_deg),
            )
            if abs(matched_sim.incline_deg - angle_deg) <= self.angle_match_tolerance_deg:
                mean_dist = sum(t.max_distance_m for t in group) / n_trials
                dist_u = max(t.distance_uncertainty_m for t in group)
                mean_elev = sum(t.elevation_gain_m for t in group) / n_trials
                elev_u = max(t.elevation_uncertainty_m for t in group)
                inc_u = max(t.incline_uncertainty_deg for t in group)

                sim_p = matched_sim.verdict.p_success
                p_res = None if sim_p is None else sim_p - p_phys
                ci_overlaps = (
                    matched_sim.verdict.ci_low is not None
                    and matched_sim.verdict.ci_high is not None
                    and matched_sim.verdict.ci_high >= ci_lo
                    and ci_hi >= matched_sim.verdict.ci_low
                )
                dist_res = matched_sim.nominal_max_x_m - mean_dist
                elev_res = matched_sim.nominal_elevation_gain_m - mean_elev

                angle_comparisons.append(
                    InclineAngleComparison(
                        incline_deg=angle_deg,
                        incline_uncertainty_deg=inc_u,
                        sim_n_samples=matched_sim.verdict.n_samples,
                        sim_p_success=sim_p,
                        sim_ci_low=matched_sim.verdict.ci_low,
                        sim_ci_high=matched_sim.verdict.ci_high,
                        sim_nominal_max_x_m=matched_sim.nominal_max_x_m,
                        sim_nominal_elevation_gain_m=matched_sim.nominal_elevation_gain_m,
                        physical_n_trials=n_trials,
                        physical_n_climbed=n_climbed,
                        physical_p_success=p_phys,
                        physical_ci_low=ci_lo,
                        physical_ci_high=ci_hi,
                        physical_mean_max_distance_m=mean_dist,
                        physical_distance_uncertainty_m=dist_u,
                        physical_mean_elevation_gain_m=mean_elev,
                        physical_elevation_uncertainty_m=elev_u,
                        p_success_residual=p_res,
                        p_success_ci_overlaps=ci_overlaps,
                        distance_residual_m=dist_res,
                        distance_within_sensor_bound=abs(dist_res) <= dist_u,
                        elevation_residual_m=elev_res,
                        elevation_within_sensor_bound=abs(elev_res) <= elev_u,
                        sufficient_repeat_trials=n_trials >= MIN_PHYSICAL_TRIALS_PER_ANGLE,
                    )
                )

        phys_bracket = compute_climb_limit_bracket(phys_rates)
        residual_bounds = _compute_residual_bounds(
            sim_bracket=prediction.predicted_climb_limit,
            phys_bracket=phys_bracket,
            phys_sensor_uncertainty_deg=max_angle_sensor_u,
            go_threshold=self.go_relative_error_threshold,
        )

        if not prereg_audit.is_preregistered:
            honesty_labels = _dedupe(
                (
                    L3_POST_HOC_DISQUALIFIED_LABEL,
                    L3_PREREGISTRATION_RULE_LABEL,
                    L3_SIM_ONLY_LIMITATION_LABEL,
                    L3_GO_THRESHOLD_PROPOSED_LABEL,
                    VERDICT_LABEL,
                    CI_LABEL,
                    PLATFORM_LABEL,
                )
            )
            return self._finalize_report(
                status=L3ValidationStatus.POST_HOC_CALIBRATION_ONLY,
                status_tag="사후 보정 전용 (검증 불가)",
                l3_verified=False,
                go_criterion_passed=False,
                provenance_kind=provenance_kind,
                prediction=prediction,
                dataset_id=dataset.dataset_id,
                dataset_hash=dataset.dataset_hash(),
                physical_trial_count=len(dataset.trials),
                physical_climb_limit=phys_bracket,
                angle_comparisons=tuple(angle_comparisons),
                residual_bounds=residual_bounds,
                preregistration_audit=prereg_audit,
                honesty_summary=f"{L3_POST_HOC_DISQUALIFIED_LABEL}. {prereg_audit.summary}. {residual_bounds.note}",
                honesty_labels=honesty_labels,
                next_actions=(
                    "사후 보정한 모델은 새 커밋으로 고정한 뒤 별도의 미관측 실측 시험을 사전 등록하여 재검증한다",
                ),
            )

        if residual_bounds.relative_error is None or residual_bounds.within_go_threshold_point is None:
            honesty_labels = _dedupe(
                (
                    L3_PREREGISTRATION_RULE_LABEL,
                    L3_SIM_ONLY_LIMITATION_LABEL,
                    L3_GO_THRESHOLD_PROPOSED_LABEL,
                    VERDICT_LABEL,
                    CI_LABEL,
                    PLATFORM_LABEL,
                )
            )
            return self._finalize_report(
                status=L3ValidationStatus.L3_INCOMPLETE_MEASUREMENT,
                status_tag=f"{UNVERIFIED_TAG} 실측 등판 한계 구간 미완성",
                l3_verified=False,
                go_criterion_passed=None,
                provenance_kind=provenance_kind,
                prediction=prediction,
                dataset_id=dataset.dataset_id,
                dataset_hash=dataset.dataset_hash(),
                physical_trial_count=len(dataset.trials),
                physical_climb_limit=phys_bracket,
                angle_comparisons=tuple(angle_comparisons),
                residual_bounds=residual_bounds,
                preregistration_audit=prereg_audit,
                honesty_summary=(
                    f"{UNVERIFIED_TAG} 사전 등록 실측이 제출되었으나 등판 성공/실패 경계가 닫히지 않았다. "
                    f"{phys_bracket.note}"
                ),
                honesty_labels=honesty_labels,
                next_actions=(
                    "등판 성공 경사와 실패 경사를 모두 포함하도록 추가 경사각 실측을 수행한다",
                ),
            )

        passed_go = bool(residual_bounds.within_go_threshold_point)
        status = (
            L3ValidationStatus.L3_VERIFIED_WITHIN_GO
            if passed_go
            else L3ValidationStatus.L3_FAILED_EXCEEDS_GO
        )
        status_tag = (
            "L3 지구 실측 통과 (Go 기준 15% 이하)"
            if passed_go
            else "L3 지구 실측 초과 (Go 기준 15% 초과)"
        )
        honesty_labels = _dedupe(
            (
                L3_PREREGISTRATION_RULE_LABEL,
                L3_SIM_ONLY_LIMITATION_LABEL,
                L3_GO_THRESHOLD_PROPOSED_LABEL,
                VERDICT_LABEL,
                CI_LABEL,
                PLATFORM_LABEL,
            )
        )
        honesty_summary = (
            f"{status_tag}: {prereg_audit.summary}. {residual_bounds.note}. "
            "지구 1건 실측 결과이며 화성·달 중력 환경이나 미측정 차량 설계로의 외삽을 보장하지 않는다."
        )
        next_actions = (
            ("실측 오차와 센서 불확실성을 K-03 보정 이력에 기록하되 사전 등록 원본 수치를 덮어쓰지 않는다",)
            if passed_go
            else (
                "실측-시뮬 오차 원인(타이어 마찰, 모터 토크 곡선, 무게중심, 구동 손실)을 분해하고 "
                "보정 모델은 새 사전 등록 검증으로 다시 시험한다",
            )
        )
        return self._finalize_report(
            status=status,
            status_tag=status_tag,
            l3_verified=True,
            go_criterion_passed=passed_go,
            provenance_kind=provenance_kind,
            prediction=prediction,
            dataset_id=dataset.dataset_id,
            dataset_hash=dataset.dataset_hash(),
            physical_trial_count=len(dataset.trials),
            physical_climb_limit=phys_bracket,
            angle_comparisons=tuple(angle_comparisons),
            residual_bounds=residual_bounds,
            preregistration_audit=prereg_audit,
            honesty_summary=honesty_summary,
            honesty_labels=honesty_labels,
            next_actions=next_actions,
        )

    def evaluate(
        self,
        dataset: PhysicalMeasurementDataset | None = None,
        *,
        prediction_id: str = "m09-earth-four-wheel-car-climb",
        preregistered_at_iso: str | None = None,
        prediction_commit_sha: str | None = None,
        post_hoc_tuned: bool = False,
        base_project: Project | None = None,
        goal: Goal | None = None,
    ) -> EarthPhysicalValidationReport:
        """Convenience end-to-end entry point: run real Earth MuJoCo prediction and compare."""
        prediction = self.run_preregistered_prediction(
            prediction_id=prediction_id,
            preregistered_at_iso=preregistered_at_iso,
            prediction_commit_sha=prediction_commit_sha,
            post_hoc_tuned=post_hoc_tuned,
            base_project=base_project,
            goal=goal,
        )
        return self.compare(prediction, dataset)

    @staticmethod
    def _finalize_report(
        *,
        status: L3ValidationStatus,
        status_tag: str,
        l3_verified: bool,
        go_criterion_passed: bool | None,
        provenance_kind: PhysicalDataProvenanceKind,
        prediction: EarthPreregisteredPrediction,
        dataset_id: str | None,
        dataset_hash: str | None,
        physical_trial_count: int,
        physical_climb_limit: ClimbLimitBracket | None,
        angle_comparisons: tuple[InclineAngleComparison, ...],
        residual_bounds: ResidualBoundsSummary,
        preregistration_audit: PreregistrationAudit,
        honesty_summary: str,
        honesty_labels: tuple[str, ...],
        next_actions: tuple[str, ...],
    ) -> EarthPhysicalValidationReport:
        core = {
            "schema_version": M09_SCHEMA_VERSION,
            "issue_id": "M-09",
            "issue_number": 247,
            "planet": M09_PLANET,
            "status": status.value,
            "status_tag": status_tag,
            "l3_verified": l3_verified,
            "go_criterion_passed": go_criterion_passed,
            "provenance_kind": provenance_kind.value,
            "prediction_hash": prediction.prediction_hash,
            "dataset_id": dataset_id,
            "dataset_hash": dataset_hash,
            "physical_trial_count": physical_trial_count,
            "residual_bounds": residual_bounds.model_dump(mode="json"),
            "preregistration_audit": preregistration_audit.model_dump(mode="json"),
        }
        return EarthPhysicalValidationReport(
            status=status,
            status_tag=status_tag,
            l3_verified=l3_verified,
            go_criterion_passed=go_criterion_passed,
            provenance_kind=provenance_kind,
            prediction=prediction,
            dataset_id=dataset_id,
            dataset_hash=dataset_hash,
            physical_trial_count=physical_trial_count,
            physical_climb_limit=physical_climb_limit,
            angle_comparisons=angle_comparisons,
            residual_bounds=residual_bounds,
            preregistration_audit=preregistration_audit,
            honesty_summary=honesty_summary,
            honesty_labels=honesty_labels,
            next_actions=next_actions,
            report_hash=_sha256(core),
        )


__all__ = [
    "L3_EMPTY_NOTICE",
    "L3_GO_THRESHOLD_PROPOSED_LABEL",
    "L3_POST_HOC_DISQUALIFIED_LABEL",
    "L3_PREREGISTRATION_RULE_LABEL",
    "L3_SIM_ONLY_LIMITATION_LABEL",
    "L3_UNVERIFIED_HONESTY_LABEL",
    "M09_DEFAULT_CHASSIS_ID",
    "M09_DEFAULT_CLIMB_HALF_WIDTH_Y_M",
    "M09_DEFAULT_CLIMB_MAX_X_M",
    "M09_DEFAULT_CLIMB_MAX_Z_M",
    "M09_DEFAULT_CLIMB_MIN_X_M",
    "M09_DEFAULT_CLIMB_MIN_Z_M",
    "M09_DEFAULT_DURATION_S",
    "M09_DEFAULT_INCLINES_DEG",
    "M09_DEFAULT_N_SAMPLES",
    "M09_DEFAULT_RAMP_PROP_ID",
    "M09_DEFAULT_SEED",
    "M09_DEFAULT_STARTER_ID",
    "M09_DEFAULT_TIMESTEP_S",
    "M09_PLANET",
    "M09_SCHEMA_VERSION",
    "MAX_RELATIVE_ERROR_PROPOSED",
    "MIN_PHYSICAL_TRIALS_PER_ANGLE",
    "PREVIEW_NOT_VERDICT_LABEL",
    "REQUIRED_CSV_COLUMNS",
    "UNVERIFIED_TAG",
    "ClimbLimitBracket",
    "EarthBodySnapshot",
    "EarthInclineSimulationPoint",
    "EarthPhysicalValidation",
    "EarthPhysicalValidationReport",
    "EarthPreregisteredPrediction",
    "InclineAngleComparison",
    "L3ValidationStatus",
    "PhysicalDataProvenanceKind",
    "PhysicalEnvironmentMetadata",
    "PhysicalMeasurementBadge",
    "PhysicalMeasurementDataset",
    "PhysicalTrialMeasurement",
    "PreregistrationAudit",
    "ResidualBoundsSummary",
    "SensorCalibrationRecord",
    "SensorUnit",
    "build_earth_climb_goal",
    "compute_climb_limit_bracket",
    "create_unverified_dataset_template",
    "load_physical_measurements_file",
    "parse_physical_measurements_csv",
    "parse_physical_measurements_json",
]
