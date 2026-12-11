"""SP-07 (#809): Competition / field flight-log CSV comparison & error-report harness (M-09 style).

Compares a simulated spaceflight trajectory prediction (`PredictedFlightProfile`, e.g., from SP-01
`dynamics.py`, SP-02 `vehicle.py`, or SP-03 `water_rocket.py`) against an imported flight-log CSV
(`time`, `altitude`, `acceleration` with explicitly declared units) and emits an honest
`FlightLogComparisonReport`:

    flight_log = parse_flight_log_csv(
        csv_text,
        log_id="comp-2026-flight-01",
        provenance_kind=FlightLogProvenanceKind.REAL_FLIGHT_LOG,
        source="Team Altimeter Logbook #12",
        license="CC-BY-4.0",
    )
    report = compare_prediction_vs_flight_log(prediction, flight_log)

Core V1 / V5 / M-09 / CB-03 invariants:
1. **Honest provenance & M-09 harness semantics (V1 / V5):**
   - Distinguishes `REAL_FLIGHT_LOG` (`badge="measured"`) from `SYNTHETIC_HARNESS_CHECK`
     (`badge="declared"`) and `UNCOLLECTED`. Synthetic logs are supported for deterministic
     round-trip and mismatch-detection tests, yet ALWAYS remain `FlightLogValidationStatus.SYNTHETIC_ONLY`
     (`l3_verified=False`, carrying `[확인 필요]`) so synthetic tests are never mistaken for real L3 flight validation.
   - Pre-registration audit (`PreregistrationAudit`): checks `post_hoc_tuned=False`, prediction hash
     match, and timestamp ordering (`preregistered_at_iso < recorded_at_iso`). Post-hoc tuned runs
     are flagged `POST_HOC_CALIBRATION_ONLY` ("보정 뒤 수치를 검증이라 부르지 않는다").
   - Single nominal predictions are explicitly tagged `is_verdict=False` ("1회 실행. 판정이 아닙니다").
2. **Declared units & zero gravity/density literals (W-01 / FL-02a):**
   - CSV columns MUST declare their units via header (`time_s`/`time_ms`, `altitude_m`/`altitude_ft`,
     `accel_m_s2`/`accel_g`) or explicit unit parameters. Standard `g0` for `accel_g -> m/s^2`
     conversion is loaded strictly from `data/bodies/earth.json` (`load_body("earth").gravity.value`).
3. **Prediction-vs-log error metrics:**
   - Computes time-aligned altitude RMSE (`m`), altitude MAE (`m`), altitude max absolute error (`m`),
     acceleration RMSE (`m/s^2`), acceleration MAE (`m/s^2`), signed & absolute apogee delta
     (`predicted_apogee_m - observed_apogee_m`, relative error), signed & absolute time-to-apogee
     delta (`predicted_t_apogee_s - observed_t_apogee_s`), and peak acceleration delta.
   - Detects significant mismatch (`MISMATCH_DETECTED` / `EXCEEDS_THRESHOLD`) cleanly and deterministically.
4. **Calibration suggestions are `[제안]` only and NEVER auto-applied:**
   - Every `CalibrationSuggestion` carries `label="[제안]"` and `auto_applied: Literal[False] = False`.
   - Suggestions NEVER mutate the prediction, vehicle, or simulation parameters and NEVER propose
     propellant-formulation or chemical changes.
5. **Non-weapon & non-propellant-formulation safety line (CB-03):**
   - Rejects weapon/missile/launcher/guidance/warhead names and propellant-formulation/chemistry
     fields or text in CSV headers, metadata, source, notes, and serialized output.
   - Zero code shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import csv
import hashlib
import io
import json
import math
import re
from collections.abc import Mapping, Sequence
from datetime import datetime
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import Badge, Unit, load_body
from kinetra_core.bodies import BODY_IDS
from kinetra_core.spdx import SpdxError, check_spdx
from kinetra_engine.space.dynamics import PlanetModel, State
from kinetra_engine.space.thrust_curve_import import (
    PLACEHOLDER_PROVENANCE_TOKENS,
    PropellantFormulationRejectedError,
    check_no_propellant_formulation_key,
    check_no_propellant_formulation_text,
)
from kinetra_engine.space.vehicle import SpaceSafetyLineError
from kinetra_engine.space.water_rocket import WaterRocketResult
from pydantic import BaseModel, ConfigDict, Field, model_validator

# ---------------------------------------------------------------------------
# Constants, labels, and closed unit vocabularies (zero gravity/density literals)
# ---------------------------------------------------------------------------

SP07_SCHEMA_VERSION: Literal[1] = 1
SUGGESTION_LABEL: Literal["[제안]"] = "[제안]"
UNVERIFIED_TAG: Literal["[확인 필요]"] = "[확인 필요]"
PREVIEW_NOT_VERDICT_LABEL: str = "1회 실행. 판정이 아닙니다"
POST_HOC_DISQUALIFIED_LABEL: str = (
    "보정 뒤 수치를 검증이라 부르지 않는다(M-09 / V1): 실측 이후 파라미터를 조정한 예측은 "
    "사전 등록(pre-registered) 검증이 아니라 사후 보정 참고치로만 기록한다"
)
CALIBRATION_PROPOSAL_ONLY_NOTICE: str = (
    "보정 제안은 [제안] 라벨이 붙은 참고 항목일 뿐이며 시뮬레이션 입력·가정표에 자동 적용되지 않는다"
)
SYNTHETIC_LOG_HONESTY_LABEL: str = (
    "[확인 필요] 합성 테스트 로그 대조 결과입니다. 실제 대회·현장 비행 로그(real_flight_log)가 아니므로 "
    "L3 실물 검증 완료로 간주하지 않는다"
)
SP07_MODEL_LIMITATION_LABEL: str = (
    "모델 한계 고지(V1): 1D/3-DOF 점질량·집중 항력·무풍 근사와 센서 오차(기압 고도계 지연·IMU 축 오정렬·"
    "표본화 지터)의 차이는 오차 리포트에 함께 섞일 수 있다"
)

# Exact international foot definition (NIST SP 811: 1 ft = 0.3048 m exact)
_FT_TO_M: float = 0.3048
_MS_TO_S: float = 1e-3

# Proposed default mismatch thresholds (explicitly marked [제안], user-configurable)
DEFAULT_APOGEE_REL_ERROR_THRESHOLD: float = 0.15
DEFAULT_ALTITUDE_RMSE_REL_THRESHOLD: float = 0.10
DEFAULT_TIME_TO_APOGEE_DELTA_THRESHOLD_S: float = 1.0
DEFAULT_ACCEL_RMSE_THRESHOLD_M_S2: float = 5.0


class FlightLogError(ValueError):
    """Raised when a flight-log CSV, prediction profile, or provenance record is invalid."""


class FlightLogProvenanceKind(StrEnum):
    """Distinguishes real field/competition flight logs from synthetic test fixtures (M-09 style)."""

    REAL_FLIGHT_LOG = "real_flight_log"
    SYNTHETIC_HARNESS_CHECK = "synthetic_harness_check"
    UNCOLLECTED = "uncollected"


class FlightLogMeasurementBadge(StrEnum):
    """Provenance badge for flight-log samples."""

    MEASURED = "measured"
    DECLARED = "declared"


class FlightLogValidationStatus(StrEnum):
    """Honest disposition of a prediction-vs-flight-log comparison."""

    VERIFIED_WITHIN_THRESHOLD = "VERIFIED_WITHIN_THRESHOLD"
    MISMATCH_DETECTED = "MISMATCH_DETECTED"
    POST_HOC_CALIBRATION_ONLY = "POST_HOC_CALIBRATION_ONLY"
    SYNTHETIC_ONLY = "SYNTHETIC_ONLY"
    UNVERIFIED_NO_LOG = "UNVERIFIED_NO_LOG"


class FlightTimeUnit(StrEnum):
    """Closed declared time units for flight-log CSV import."""

    S = "s"
    MS = "ms"


class FlightAltitudeUnit(StrEnum):
    """Closed declared altitude units for flight-log CSV import."""

    M = "m"
    FT = "ft"


class FlightAccelUnit(StrEnum):
    """Closed declared acceleration units for flight-log CSV import."""

    M_S2 = "m/s^2"
    G0 = "g"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


# ---------------------------------------------------------------------------
# Internal deterministic helpers
# ---------------------------------------------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _is_placeholder(value: str | None) -> bool:
    if value is None:
        return True
    cleaned = re.sub(r"\s+", " ", value.strip().casefold())
    return cleaned in PLACEHOLDER_PROVENANCE_TOKENS


def _parse_iso_datetime(value: str, field_name: str) -> datetime:
    text = value.strip()
    if not text:
        raise FlightLogError(f"{field_name} must be a non-empty ISO-8601 timestamp")
    normalized = text[:-1] + "+00:00" if text.endswith(("Z", "z")) else text
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError as exc:
        raise FlightLogError(
            f"{field_name} must be a valid ISO-8601 timestamp with timezone, got {value!r}"
        ) from exc
    if dt.tzinfo is None:
        raise FlightLogError(
            f"{field_name} must include a timezone offset (e.g., 'Z' or '+09:00'), got {value!r}"
        )
    return dt


def _standard_gravity_m_s2(bodies_directory: Path | None = None) -> float:
    """Load CODATA standard gravity from `data/bodies/earth.json` (zero hardcoded gravity literals)."""
    return load_body("earth", directory=bodies_directory).gravity.value


def _convert_time_to_s(val: float, unit: FlightTimeUnit) -> float:
    if unit is FlightTimeUnit.S:
        return val
    if unit is FlightTimeUnit.MS:
        return val * _MS_TO_S
    raise FlightLogError(f"unsupported time unit: {unit!r}")


def _convert_altitude_to_m(val: float, unit: FlightAltitudeUnit) -> float:
    if unit is FlightAltitudeUnit.M:
        return val
    if unit is FlightAltitudeUnit.FT:
        return val * _FT_TO_M
    raise FlightLogError(f"unsupported altitude unit: {unit!r}")


def _convert_accel_to_m_s2(
    val: float,
    unit: FlightAccelUnit,
    *,
    bodies_directory: Path | None = None,
) -> float:
    if unit is FlightAccelUnit.M_S2:
        return val
    if unit is FlightAccelUnit.G0:
        return val * _standard_gravity_m_s2(bodies_directory)
    raise FlightLogError(f"unsupported acceleration unit: {unit!r}")


def _parse_finite_float(raw: str, *, field_name: str, row_idx: int) -> float:
    text = raw.strip()
    if not text:
        raise FlightLogError(f"CSV row {row_idx}: missing numeric value for {field_name}")
    try:
        val = float(text)
    except ValueError as exc:
        raise FlightLogError(f"CSV row {row_idx}: invalid float for {field_name}: {raw!r}") from exc
    if not math.isfinite(val):
        raise FlightLogError(f"CSV row {row_idx}: non-finite value for {field_name}: {raw!r}")
    return val


def _interpolate_linear(xs: Sequence[float], ys: Sequence[float], x: float) -> float:
    """Exact piecewise-linear interpolation on strictly increasing `xs` (clamped at endpoints)."""
    if x <= xs[0]:
        return ys[0]
    if x >= xs[-1]:
        return ys[-1]
    lo, hi = 0, len(xs) - 1
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if xs[mid] <= x:
            lo = mid
        else:
            hi = mid
    x0, x1 = xs[lo], xs[hi]
    frac = (x - x0) / (x1 - x0)
    return ys[lo] * (1.0 - frac) + ys[hi] * frac


# ---------------------------------------------------------------------------
# Data models: flight log samples, prediction profile, audit, suggestions, report
# ---------------------------------------------------------------------------


class FlightLogSample(_Strict):
    """One SI-normalized flight-log data point (`t_s`, `altitude_m`, `accel_m_s2`)."""

    t_s: _NonNegative
    altitude_m: _Finite
    accel_m_s2: _Finite


class FlightLogUnits(_Strict):
    """Declared original CSV units before SI normalization."""

    time: FlightTimeUnit
    altitude: FlightAltitudeUnit
    acceleration: FlightAccelUnit


class FlightLogDataset(_Strict):
    """Imported flight-log CSV time series with mandatory declared units, provenance, and safety checks."""

    schema_version: Literal[1] = SP07_SCHEMA_VERSION
    log_id: str = Field(min_length=1, max_length=128)
    planet: Literal["earth", "mars", "moon"] = "earth"
    provenance_kind: FlightLogProvenanceKind
    badge: FlightLogMeasurementBadge
    source: str = Field(min_length=1, max_length=500)
    license: str = Field(min_length=1, max_length=200)
    declared_units: FlightLogUnits
    recorded_at_iso: str | None = None
    sensor_model: str | None = None
    altitude_uncertainty_m: _NonNegative | None = None
    accel_uncertainty_m_s2: _NonNegative | None = None
    preregistered_prediction_hash: _Hash | None = None
    samples: tuple[FlightLogSample, ...]
    notes: str | None = None
    dataset_hash: _Hash

    @model_validator(mode="after")
    def _validate_dataset(self) -> "FlightLogDataset":
        if self.planet not in BODY_IDS:
            raise ValueError(f"planet must be one of {BODY_IDS}, got {self.planet!r}")
        if _is_placeholder(self.log_id):
            raise ValueError("log_id must not be a placeholder")
        if _is_placeholder(self.source):
            raise ValueError("source must not be a placeholder (V5)")
        if _is_placeholder(self.license):
            raise ValueError("license must not be a placeholder (V5)")
        try:
            check_spdx(self.license, notes=self.source)
        except SpdxError as exc:
            raise ValueError(f"license failed SPDX check: {exc}") from exc

        check_no_propellant_formulation_text(
            self.log_id,
            self.source,
            self.license,
            self.sensor_model or "",
            self.notes or "",
            location=f"flight_log:{self.log_id}",
        )

        if self.recorded_at_iso is not None:
            _parse_iso_datetime(self.recorded_at_iso, "recorded_at_iso")

        if self.provenance_kind is FlightLogProvenanceKind.REAL_FLIGHT_LOG:
            if self.badge is not FlightLogMeasurementBadge.MEASURED:
                raise ValueError("real_flight_log must use badge='measured' (V5)")
            if len(self.samples) < 2:
                raise ValueError("real_flight_log must contain at least 2 time samples")
        elif self.provenance_kind is FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK:
            if len(self.samples) < 2:
                raise ValueError("synthetic_harness_check must contain at least 2 time samples")

        for idx in range(1, len(self.samples)):
            if not (self.samples[idx].t_s > self.samples[idx - 1].t_s):
                raise ValueError(
                    f"flight log timestamps must be strictly increasing at index {idx}: "
                    f"{self.samples[idx - 1].t_s} -> {self.samples[idx].t_s}"
                )
        return self

    @property
    def apogee_m(self) -> float:
        return max(s.altitude_m for s in self.samples)

    @property
    def time_to_apogee_s(self) -> float:
        best = max(self.samples, key=lambda s: s.altitude_m)
        return best.t_s

    @property
    def peak_accel_m_s2(self) -> float:
        return max(s.accel_m_s2 for s in self.samples)


class PredictedFlightProfile(_Strict):
    """Pre-registered simulated flight trajectory (`time`, `altitude`, `acceleration`) in SI units."""

    schema_version: Literal[1] = SP07_SCHEMA_VERSION
    prediction_id: str = Field(min_length=1, max_length=128)
    planet: Literal["earth", "mars", "moon"] = "earth"
    model_source: str = Field(min_length=1, max_length=300)
    badge: Badge = Badge.SIM
    is_verdict: Literal[False] = False
    honesty_label: str = PREVIEW_NOT_VERDICT_LABEL
    preregistered_at_iso: str | None = None
    prediction_commit_sha: str | None = None
    post_hoc_tuned: bool = False
    samples: tuple[FlightLogSample, ...]
    prediction_hash: _Hash

    @model_validator(mode="after")
    def _validate_prediction(self) -> "PredictedFlightProfile":
        if self.planet not in BODY_IDS:
            raise ValueError(f"planet must be one of {BODY_IDS}, got {self.planet!r}")
        if _is_placeholder(self.prediction_id):
            raise ValueError("prediction_id must not be a placeholder")
        if _is_placeholder(self.model_source):
            raise ValueError("model_source must not be a placeholder")
        check_no_propellant_formulation_text(
            self.prediction_id,
            self.model_source,
            location=f"prediction:{self.prediction_id}",
        )
        if self.preregistered_at_iso is not None:
            _parse_iso_datetime(self.preregistered_at_iso, "preregistered_at_iso")
        if len(self.samples) < 2:
            raise ValueError("prediction profile requires at least 2 time samples")
        for idx in range(1, len(self.samples)):
            if not (self.samples[idx].t_s > self.samples[idx - 1].t_s):
                raise ValueError(
                    f"prediction timestamps must be strictly increasing at index {idx}: "
                    f"{self.samples[idx - 1].t_s} -> {self.samples[idx].t_s}"
                )
        return self

    @property
    def apogee_m(self) -> float:
        return max(s.altitude_m for s in self.samples)

    @property
    def time_to_apogee_s(self) -> float:
        best = max(self.samples, key=lambda s: s.altitude_m)
        return best.t_s

    @property
    def peak_accel_m_s2(self) -> float:
        return max(s.accel_m_s2 for s in self.samples)


class FlightComparisonThresholds(_Strict):
    """Configurable mismatch thresholds (marked `[제안]` by default)."""

    max_apogee_rel_error: _Positive = DEFAULT_APOGEE_REL_ERROR_THRESHOLD
    max_altitude_rmse_rel_to_apogee: _Positive = DEFAULT_ALTITUDE_RMSE_REL_THRESHOLD
    max_time_to_apogee_delta_s: _Positive = DEFAULT_TIME_TO_APOGEE_DELTA_THRESHOLD_S
    max_accel_rmse_m_s2: _Positive = DEFAULT_ACCEL_RMSE_THRESHOLD_M_S2


class FlightErrorMetrics(_Strict):
    """Prediction-vs-log error summary over the overlapping time window."""

    overlap_start_s: _NonNegative
    overlap_end_s: _NonNegative
    aligned_sample_count: _PositiveInt
    altitude_rmse_m: _NonNegative
    altitude_mae_m: _NonNegative
    altitude_max_abs_error_m: _NonNegative
    altitude_bias_m: _Finite
    """Mean signed error `mean(pred_alt - obs_alt)` [m]; positive = model over-predicted altitude."""
    accel_rmse_m_s2: _NonNegative
    accel_mae_m_s2: _NonNegative
    accel_max_abs_error_m_s2: _NonNegative
    accel_bias_m_s2: _Finite
    """Mean signed error `mean(pred_accel - obs_accel)` [m/s^2]."""
    predicted_apogee_m: _Finite
    observed_apogee_m: _Finite
    apogee_delta_m: _Finite
    """Signed `predicted_apogee_m - observed_apogee_m` [m]."""
    apogee_abs_delta_m: _NonNegative
    apogee_rel_error: _NonNegative | None
    """`|apogee_delta_m| / |observed_apogee_m|` when `|observed_apogee_m| > 0`."""
    predicted_time_to_apogee_s: _NonNegative
    observed_time_to_apogee_s: _NonNegative
    time_to_apogee_delta_s: _Finite
    """Signed `predicted_time_to_apogee_s - observed_time_to_apogee_s` [s]."""
    time_to_apogee_abs_delta_s: _NonNegative
    predicted_peak_accel_m_s2: _Finite
    observed_peak_accel_m_s2: _Finite
    peak_accel_delta_m_s2: _Finite
    mismatch_detected: bool
    mismatch_reasons: tuple[str, ...] = ()
    units: dict[str, str] = Field(
        default_factory=lambda: {
            "altitude_rmse_m": Unit.M.value,
            "altitude_mae_m": Unit.M.value,
            "apogee_delta_m": Unit.M.value,
            "time_to_apogee_delta_s": Unit.S.value,
            "accel_rmse_m_s2": Unit.M_PER_S2.value,
            "peak_accel_delta_m_s2": Unit.M_PER_S2.value,
        }
    )


class FlightPreregistrationAudit(_Strict):
    """M-09 style audit checking that prediction preceded flight measurement and was not post-hoc tuned."""

    is_preregistered: bool
    post_hoc_tuned: bool
    prediction_hash_matches_log: bool | None = None
    preregistered_at_iso: str | None = None
    recorded_at_iso: str | None = None
    prediction_precedes_measurement: bool | None = None
    prediction_commit_sha: str | None = None
    violations: tuple[str, ...] = ()
    summary: str


class CalibrationSuggestion(_Strict):
    """Non-destructive, strictly `[제안]`-labelled calibration suggestion (NEVER auto-applied)."""

    label: Literal["[제안]"] = SUGGESTION_LABEL
    auto_applied: Literal[False] = False
    parameter: Literal[
        "drag_coefficient",
        "nozzle_cd",
        "dry_mass_kg",
        "thrust_scale_declared",
        "sensor_timing_offset_s",
        "launch_rail_friction",
    ]
    direction: Literal["increase", "decrease", "inspect"]
    rationale: str = Field(min_length=1, max_length=500)
    estimated_magnitude_note: str = Field(min_length=1, max_length=300)
    badge: Literal["estimate"] = Badge.ESTIMATE.value

    @model_validator(mode="after")
    def _validate_suggestion(self) -> "CalibrationSuggestion":
        if SUGGESTION_LABEL not in self.rationale:
            raise ValueError(f"suggestion rationale must include {SUGGESTION_LABEL!r}")
        check_no_propellant_formulation_text(
            self.parameter,
            self.rationale,
            self.estimated_magnitude_note,
            location=f"calibration_suggestion:{self.parameter}",
        )
        return self


class FlightLogComparisonReport(_Strict):
    """Complete SP-07 prediction-vs-flight-log error report (M-09 harness style)."""

    schema_version: Literal[1] = SP07_SCHEMA_VERSION
    issue_id: Literal["SP-07"] = "SP-07"
    issue_number: Literal[809] = 809
    planet: Literal["earth", "mars", "moon"]
    status: FlightLogValidationStatus
    status_tag: str
    l3_verified: bool
    mismatch_detected: bool
    provenance_kind: FlightLogProvenanceKind
    prediction_id: str
    prediction_hash: _Hash
    log_id: str | None = None
    log_hash: _Hash | None = None
    log_source: str | None = None
    log_license: str | None = None
    thresholds: FlightComparisonThresholds
    metrics: FlightErrorMetrics | None = None
    preregistration_audit: FlightPreregistrationAudit
    calibration_suggestions: tuple[CalibrationSuggestion, ...] = ()
    suggestions_auto_applied: Literal[False] = False
    honesty_summary: str
    honesty_labels: tuple[str, ...]
    report_hash: _Hash

    @model_validator(mode="after")
    def _enforce_honesty_invariants(self) -> "FlightLogComparisonReport":
        if self.suggestions_auto_applied is not False:
            raise ValueError("calibration suggestions must NEVER be auto-applied")
        for s in self.calibration_suggestions:
            if s.label != SUGGESTION_LABEL or s.auto_applied is not False:
                raise ValueError("every calibration suggestion must carry label='[제안]' and auto_applied=False")
        if self.provenance_kind is not FlightLogProvenanceKind.REAL_FLIGHT_LOG:
            if self.l3_verified is not False:
                raise ValueError("non-real flight logs must NEVER produce l3_verified=True")
            if UNVERIFIED_TAG not in self.status_tag or UNVERIFIED_TAG not in self.honesty_summary:
                raise ValueError(f"non-real flight log report must include {UNVERIFIED_TAG!r}")
        if self.status is FlightLogValidationStatus.POST_HOC_CALIBRATION_ONLY and self.l3_verified is not False:
            raise ValueError("POST_HOC_CALIBRATION_ONLY must have l3_verified=False")
        return self


# ---------------------------------------------------------------------------
# Builders: PredictedFlightProfile from SP-01 / SP-03 / explicit series
# ---------------------------------------------------------------------------


def build_predicted_profile(
    *,
    prediction_id: str,
    times_s: Sequence[float],
    altitudes_m: Sequence[float],
    accels_m_s2: Sequence[float],
    planet: Literal["earth", "mars", "moon"] = "earth",
    model_source: str = "kinetra_engine.space",
    preregistered_at_iso: str | None = None,
    prediction_commit_sha: str | None = None,
    post_hoc_tuned: bool = False,
) -> PredictedFlightProfile:
    """Build a hashed `PredictedFlightProfile` from SI time, altitude, and acceleration sequences."""
    if not (len(times_s) == len(altitudes_m) == len(accels_m_s2)) or len(times_s) < 2:
        raise FlightLogError("times_s, altitudes_m, and accels_m_s2 must have equal length >= 2")
    samples = tuple(
        FlightLogSample(t_s=float(t), altitude_m=float(h), accel_m_s2=float(a))
        for t, h, a in zip(times_s, altitudes_m, accels_m_s2)
    )
    payload = {
        "prediction_id": prediction_id,
        "planet": planet,
        "model_source": model_source,
        "preregistered_at_iso": preregistered_at_iso,
        "prediction_commit_sha": prediction_commit_sha,
        "post_hoc_tuned": post_hoc_tuned,
        "samples": [s.model_dump(mode="json") for s in samples],
    }
    return PredictedFlightProfile(
        prediction_id=prediction_id,
        planet=planet,
        model_source=model_source,
        preregistered_at_iso=preregistered_at_iso,
        prediction_commit_sha=prediction_commit_sha,
        post_hoc_tuned=post_hoc_tuned,
        samples=samples,
        prediction_hash=_sha256(payload),
    )


def prediction_from_water_rocket_result(
    result: WaterRocketResult,
    *,
    prediction_id: str,
    planet: Literal["earth", "mars", "moon"] = "earth",
    preregistered_at_iso: str | None = None,
    prediction_commit_sha: str | None = None,
    post_hoc_tuned: bool = False,
) -> PredictedFlightProfile:
    """Convert an SP-03 `WaterRocketResult` directly into a `PredictedFlightProfile` (no physics duplication)."""
    hist = result.time_history
    if len(hist) < 2:
        raise FlightLogError("WaterRocketResult.time_history must contain at least 2 samples")
    times: list[float] = []
    alts: list[float] = []
    accels: list[float] = []
    # Deduplicate identical phase-boundary timestamps while preserving strictly increasing time
    for idx, sample in enumerate(hist):
        if times and sample.t_s <= times[-1]:
            continue
        # Central / forward / backward finite difference of vertical velocity vz for vertical acceleration
        if idx == 0:
            nxt = hist[idx + 1]
            dt = nxt.t_s - sample.t_s
            az = (nxt.vz_m_s - sample.vz_m_s) / dt if dt > 0.0 else 0.0
        elif idx == len(hist) - 1:
            prv = hist[idx - 1]
            dt = sample.t_s - prv.t_s
            az = (sample.vz_m_s - prv.vz_m_s) / dt if dt > 0.0 else 0.0
        else:
            prv, nxt = hist[idx - 1], hist[idx + 1]
            dt = nxt.t_s - prv.t_s
            az = (nxt.vz_m_s - prv.vz_m_s) / dt if dt > 0.0 else 0.0
        times.append(sample.t_s)
        alts.append(sample.z_m)
        accels.append(az)
    return build_predicted_profile(
        prediction_id=prediction_id,
        times_s=times,
        altitudes_m=alts,
        accels_m_s2=accels,
        planet=planet,
        model_source="kinetra_engine.space.water_rocket.simulate_water_rocket",
        preregistered_at_iso=preregistered_at_iso,
        prediction_commit_sha=prediction_commit_sha,
        post_hoc_tuned=post_hoc_tuned,
    )


def prediction_from_dynamics_states(
    states: Sequence[State],
    planet: PlanetModel,
    *,
    prediction_id: str,
    preregistered_at_iso: str | None = None,
    prediction_commit_sha: str | None = None,
    post_hoc_tuned: bool = False,
) -> PredictedFlightProfile:
    """Convert an SP-01 `dynamics.propagate` state history into a `PredictedFlightProfile`."""
    if len(states) < 2:
        raise FlightLogError("dynamics state history must contain at least 2 states")
    times: list[float] = []
    alts: list[float] = []
    radial_speeds: list[float] = []
    for st in states:
        r_norm = math.sqrt(st.r[0] ** 2 + st.r[1] ** 2 + st.r[2] ** 2)
        alt = r_norm - planet.equatorial_radius_m
        vr = (st.r[0] * st.v[0] + st.r[1] * st.v[1] + st.r[2] * st.v[2]) / r_norm if r_norm > 0.0 else 0.0
        times.append(st.t)
        alts.append(alt)
        radial_speeds.append(vr)

    accels: list[float] = []
    n = len(times)
    for i in range(n):
        if i == 0:
            accels.append((radial_speeds[1] - radial_speeds[0]) / (times[1] - times[0]))
        elif i == n - 1:
            accels.append((radial_speeds[n - 1] - radial_speeds[n - 2]) / (times[n - 1] - times[n - 2]))
        else:
            accels.append((radial_speeds[i + 1] - radial_speeds[i - 1]) / (times[i + 1] - times[i - 1]))

    return build_predicted_profile(
        prediction_id=prediction_id,
        times_s=times,
        altitudes_m=alts,
        accels_m_s2=accels,
        planet=planet.body_id,  # type: ignore[arg-type]
        model_source="kinetra_engine.space.dynamics.propagate",
        preregistered_at_iso=preregistered_at_iso,
        prediction_commit_sha=prediction_commit_sha,
        post_hoc_tuned=post_hoc_tuned,
    )


# ---------------------------------------------------------------------------
# Flight log CSV parser (declared units, provenance, weapon/propellant guard)
# ---------------------------------------------------------------------------

_TIME_HEADERS: Mapping[str, FlightTimeUnit] = {
    "time_s": FlightTimeUnit.S,
    "t_s": FlightTimeUnit.S,
    "time(s)": FlightTimeUnit.S,
    "time [s]": FlightTimeUnit.S,
    "time_ms": FlightTimeUnit.MS,
    "t_ms": FlightTimeUnit.MS,
    "time(ms)": FlightTimeUnit.MS,
    "time [ms]": FlightTimeUnit.MS,
}

_ALT_HEADERS: Mapping[str, FlightAltitudeUnit] = {
    "altitude_m": FlightAltitudeUnit.M,
    "alt_m": FlightAltitudeUnit.M,
    "z_m": FlightAltitudeUnit.M,
    "altitude(m)": FlightAltitudeUnit.M,
    "altitude [m]": FlightAltitudeUnit.M,
    "altitude_ft": FlightAltitudeUnit.FT,
    "alt_ft": FlightAltitudeUnit.FT,
    "altitude(ft)": FlightAltitudeUnit.FT,
    "altitude [ft]": FlightAltitudeUnit.FT,
}

_ACCEL_HEADERS: Mapping[str, FlightAccelUnit] = {
    "accel_m_s2": FlightAccelUnit.M_S2,
    "acceleration_m_s2": FlightAccelUnit.M_S2,
    "az_m_s2": FlightAccelUnit.M_S2,
    "a_m_s2": FlightAccelUnit.M_S2,
    "acceleration(m/s^2)": FlightAccelUnit.M_S2,
    "accel(m/s^2)": FlightAccelUnit.M_S2,
    "accel_g": FlightAccelUnit.G0,
    "acceleration_g": FlightAccelUnit.G0,
    "a_g": FlightAccelUnit.G0,
    "accel(g)": FlightAccelUnit.G0,
}

_GENERIC_TIME_COLS = frozenset({"time", "t"})
_GENERIC_ALT_COLS = frozenset({"altitude", "alt", "z"})
_GENERIC_ACCEL_COLS = frozenset({"acceleration", "accel", "a", "az"})


def parse_flight_log_csv(
    csv_text: str,
    *,
    log_id: str,
    provenance_kind: FlightLogProvenanceKind,
    source: str,
    license: str,
    planet: Literal["earth", "mars", "moon"] = "earth",
    badge: FlightLogMeasurementBadge | None = None,
    time_unit: FlightTimeUnit | str | None = None,
    altitude_unit: FlightAltitudeUnit | str | None = None,
    accel_unit: FlightAccelUnit | str | None = None,
    recorded_at_iso: str | None = None,
    sensor_model: str | None = None,
    altitude_uncertainty_m: float | None = None,
    accel_uncertainty_m_s2: float | None = None,
    preregistered_prediction_hash: str | None = None,
    notes: str | None = None,
    bodies_directory: Path | None = None,
) -> FlightLogDataset:
    """Parse a flight-log CSV (`time`, `altitude`, `acceleration`) with declared units and V5 provenance.

    Units MUST be declared either in the CSV column headers (`time_s,altitude_m,accel_m_s2`,
    `time_ms,altitude_ft,accel_g`, etc.) or explicitly via `time_unit`, `altitude_unit`, `accel_unit`.
    Ambiguous bare headers (`time,altitude,acceleration`) without explicit units are rejected.
    """
    if not isinstance(csv_text, str) or not csv_text.strip():
        raise FlightLogError("flight log CSV input must be non-empty")

    check_no_propellant_formulation_text(
        log_id,
        source,
        license,
        sensor_model or "",
        notes or "",
        location=f"flight_log_csv:{log_id}",
    )

    body_lines: list[str] = []
    for line_no, line in enumerate(csv_text.splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith(("#", ";")):
            check_no_propellant_formulation_text(
                stripped,
                location=f"flight_log_csv:{log_id}:comment:{line_no}",
            )
            continue
        body_lines.append(line)

    if len(body_lines) < 3:
        raise FlightLogError("flight log CSV must contain a header row and at least 2 sample rows")

    reader = csv.DictReader(io.StringIO("\n".join(body_lines)))
    if not reader.fieldnames:
        raise FlightLogError("flight log CSV is missing a header row")

    raw_headers = [h.strip() for h in reader.fieldnames if h is not None]
    for h in raw_headers:
        check_no_propellant_formulation_key(h, location=f"flight_log_csv:{log_id}.header")
        check_no_propellant_formulation_text(h, location=f"flight_log_csv:{log_id}.header")

    time_col: str | None = None
    alt_col: str | None = None
    accel_col: str | None = None
    inferred_t: FlightTimeUnit | None = None
    inferred_alt: FlightAltitudeUnit | None = None
    inferred_acc: FlightAccelUnit | None = None

    for orig_col in reader.fieldnames:
        if orig_col is None:
            continue
        cf = orig_col.strip().casefold()
        if cf in _TIME_HEADERS:
            if time_col is not None:
                raise FlightLogError(f"duplicate time column in flight log CSV: {raw_headers!r}")
            time_col = orig_col
            inferred_t = _TIME_HEADERS[cf]
        elif cf in _GENERIC_TIME_COLS:
            if time_col is not None:
                raise FlightLogError(f"duplicate time column in flight log CSV: {raw_headers!r}")
            time_col = orig_col
        elif cf in _ALT_HEADERS:
            if alt_col is not None:
                raise FlightLogError(f"duplicate altitude column in flight log CSV: {raw_headers!r}")
            alt_col = orig_col
            inferred_alt = _ALT_HEADERS[cf]
        elif cf in _GENERIC_ALT_COLS:
            if alt_col is not None:
                raise FlightLogError(f"duplicate altitude column in flight log CSV: {raw_headers!r}")
            alt_col = orig_col
        elif cf in _ACCEL_HEADERS:
            if accel_col is not None:
                raise FlightLogError(f"duplicate acceleration column in flight log CSV: {raw_headers!r}")
            accel_col = orig_col
            inferred_acc = _ACCEL_HEADERS[cf]
        elif cf in _GENERIC_ACCEL_COLS:
            if accel_col is not None:
                raise FlightLogError(f"duplicate acceleration column in flight log CSV: {raw_headers!r}")
            accel_col = orig_col
        elif cf in {"velocity_m_s", "vz_m_s", "pressure_pa", "temperature_c", "event", "phase", "notes"}:
            # Benign optional flight-computer telemetry columns (text-scanned per row)
            continue
        else:
            raise FlightLogError(
                f"unrecognized flight log CSV column {orig_col!r}; "
                "expected time, altitude, and acceleration columns with declared units"
            )

    if time_col is None or alt_col is None or accel_col is None:
        raise FlightLogError(
            "flight log CSV requires time, altitude, and acceleration columns "
            f"(e.g. 'time_s,altitude_m,accel_m_s2'), got {raw_headers!r}"
        )

    exp_t = None if time_unit is None else FlightTimeUnit(time_unit)
    exp_alt = None if altitude_unit is None else FlightAltitudeUnit(altitude_unit)
    exp_acc = None if accel_unit is None else FlightAccelUnit(accel_unit)

    if inferred_t is not None and exp_t is not None and inferred_t is not exp_t:
        raise FlightLogError(f"conflicting time units: header={inferred_t.value!r}, param={exp_t.value!r}")
    if inferred_alt is not None and exp_alt is not None and inferred_alt is not exp_alt:
        raise FlightLogError(f"conflicting altitude units: header={inferred_alt.value!r}, param={exp_alt.value!r}")
    if inferred_acc is not None and exp_acc is not None and inferred_acc is not exp_acc:
        raise FlightLogError(f"conflicting accel units: header={inferred_acc.value!r}, param={exp_acc.value!r}")

    resolved_t = exp_t or inferred_t
    resolved_alt = exp_alt or inferred_alt
    resolved_acc = exp_acc or inferred_acc
    if resolved_t is None or resolved_alt is None or resolved_acc is None:
        raise FlightLogError(
            "flight log CSV MUST declare units for time, altitude, and acceleration "
            "(either via header like 'time_s,altitude_m,accel_m_s2' or explicit unit arguments)"
        )

    samples: list[FlightLogSample] = []
    for row_idx, row in enumerate(reader, start=2):
        if None in row and row[None]:
            raise FlightLogError(f"CSV row {row_idx} has extra unheaded cells: {row[None]!r}")
        if not any((v or "").strip() for v in row.values()):
            continue
        for col_name, cell in row.items():
            if col_name not in (time_col, alt_col, accel_col) and cell:
                check_no_propellant_formulation_text(
                    cell,
                    location=f"flight_log_csv:{log_id}:row{row_idx}.{col_name}",
                )
        t_val = _parse_finite_float(row[time_col] or "", field_name=time_col, row_idx=row_idx)
        alt_val = _parse_finite_float(row[alt_col] or "", field_name=alt_col, row_idx=row_idx)
        acc_val = _parse_finite_float(row[accel_col] or "", field_name=accel_col, row_idx=row_idx)
        t_s = _convert_time_to_s(t_val, resolved_t)
        if t_s < 0.0:
            raise FlightLogError(f"CSV row {row_idx}: time must be >= 0, got {t_s}")
        samples.append(
            FlightLogSample(
                t_s=t_s,
                altitude_m=_convert_altitude_to_m(alt_val, resolved_alt),
                accel_m_s2=_convert_accel_to_m_s2(acc_val, resolved_acc, bodies_directory=bodies_directory),
            )
        )

    if len(samples) < 2:
        raise FlightLogError("flight log CSV must contain at least 2 valid data rows")

    resolved_badge = (
        badge
        if badge is not None
        else (
            FlightLogMeasurementBadge.MEASURED
            if provenance_kind is FlightLogProvenanceKind.REAL_FLIGHT_LOG
            else FlightLogMeasurementBadge.DECLARED
        )
    )
    units_obj = FlightLogUnits(time=resolved_t, altitude=resolved_alt, acceleration=resolved_acc)
    hash_payload = {
        "log_id": log_id.strip(),
        "planet": planet,
        "provenance_kind": provenance_kind.value,
        "badge": resolved_badge.value,
        "source": source.strip(),
        "license": license.strip(),
        "declared_units": units_obj.model_dump(mode="json"),
        "recorded_at_iso": recorded_at_iso,
        "samples": [s.model_dump(mode="json") for s in samples],
    }
    return FlightLogDataset(
        log_id=log_id.strip(),
        planet=planet,
        provenance_kind=provenance_kind,
        badge=resolved_badge,
        source=source.strip(),
        license=license.strip(),
        declared_units=units_obj,
        recorded_at_iso=recorded_at_iso,
        sensor_model=sensor_model,
        altitude_uncertainty_m=altitude_uncertainty_m,
        accel_uncertainty_m_s2=accel_uncertainty_m_s2,
        preregistered_prediction_hash=preregistered_prediction_hash,
        samples=tuple(samples),
        notes=notes,
        dataset_hash=_sha256(hash_payload),
    )


def load_flight_log_csv_file(
    path: Path | str,
    *,
    log_id: str | None = None,
    provenance_kind: FlightLogProvenanceKind,
    source: str,
    license: str,
    planet: Literal["earth", "mars", "moon"] = "earth",
    badge: FlightLogMeasurementBadge | None = None,
    time_unit: FlightTimeUnit | str | None = None,
    altitude_unit: FlightAltitudeUnit | str | None = None,
    accel_unit: FlightAccelUnit | str | None = None,
    recorded_at_iso: str | None = None,
    sensor_model: str | None = None,
    altitude_uncertainty_m: float | None = None,
    accel_uncertainty_m_s2: float | None = None,
    preregistered_prediction_hash: str | None = None,
    notes: str | None = None,
    bodies_directory: Path | None = None,
) -> FlightLogDataset:
    """Load a flight-log CSV from disk and validate units, provenance, and safety rules."""
    file_path = Path(path)
    if not file_path.is_file():
        raise FlightLogError(f"flight log CSV file not found: {file_path}")
    return parse_flight_log_csv(
        file_path.read_text(encoding="utf-8"),
        log_id=log_id or file_path.stem,
        provenance_kind=provenance_kind,
        source=source,
        license=license,
        planet=planet,
        badge=badge,
        time_unit=time_unit,
        altitude_unit=altitude_unit,
        accel_unit=accel_unit,
        recorded_at_iso=recorded_at_iso,
        sensor_model=sensor_model,
        altitude_uncertainty_m=altitude_uncertainty_m,
        accel_uncertainty_m_s2=accel_uncertainty_m_s2,
        preregistered_prediction_hash=preregistered_prediction_hash,
        notes=notes,
        bodies_directory=bodies_directory,
    )


# ---------------------------------------------------------------------------
# Comparison engine, M-09 audit, and [제안]-only calibration suggestions
# ---------------------------------------------------------------------------


def _audit_preregistration(
    prediction: PredictedFlightProfile,
    flight_log: FlightLogDataset | None,
) -> FlightPreregistrationAudit:
    violations: list[str] = []
    if prediction.post_hoc_tuned:
        violations.append("예측 모델이 실측 이후 보정(post_hoc_tuned=True)되어 사전 등록 검증 자격을 잃었다")

    hash_matches: bool | None = None
    precedes: bool | None = None
    recorded_iso = None if flight_log is None else flight_log.recorded_at_iso

    if flight_log is not None and flight_log.preregistered_prediction_hash is not None:
        hash_matches = flight_log.preregistered_prediction_hash == prediction.prediction_hash
        if not hash_matches:
            violations.append(
                f"비행 로그에 기록된 사전 등록 해시({flight_log.preregistered_prediction_hash})가 "
                f"현재 예측 해시({prediction.prediction_hash})와 다르다"
            )
    elif flight_log is not None and flight_log.provenance_kind is FlightLogProvenanceKind.REAL_FLIGHT_LOG:
        violations.append("실측 비행 로그에 사전 등록 prediction_hash가 기록되지 않았다")

    if flight_log is not None and flight_log.provenance_kind is FlightLogProvenanceKind.REAL_FLIGHT_LOG:
        if prediction.preregistered_at_iso is None:
            violations.append("예측 레코드에 사전 등록 시각(preregistered_at_iso)이 기록되지 않았다")
        elif recorded_iso is None:
            violations.append("실측 비행 로그에 기록 시각(recorded_at_iso)이 없어 선행성을 확인할 수 없다")
        else:
            pred_dt = _parse_iso_datetime(prediction.preregistered_at_iso, "preregistered_at_iso")
            rec_dt = _parse_iso_datetime(recorded_iso, "recorded_at_iso")
            precedes = pred_dt < rec_dt
            if not precedes:
                violations.append(
                    f"사전 등록 시각({prediction.preregistered_at_iso})이 비행 기록 시각({recorded_iso})보다 앞서지 않는다"
                )
        if _is_placeholder(prediction.prediction_commit_sha):
            violations.append("예측 레코드에 사전 등록 커밋 SHA(prediction_commit_sha)가 기록되지 않았다")

    is_prereg = (not prediction.post_hoc_tuned) and len(violations) == 0
    if flight_log is None or flight_log.provenance_kind is not FlightLogProvenanceKind.REAL_FLIGHT_LOG:
        summary = (
            POST_HOC_DISQUALIFIED_LABEL
            if prediction.post_hoc_tuned
            else f"사전 등록 검증 대기 {UNVERIFIED_TAG}: 실제 비행 로그 제출 시 예측 해시·시각 선행성·커밋 SHA를 감사한다"
        )
    elif is_prereg:
        summary = (
            f"사전 등록 확인: 커밋 {prediction.prediction_commit_sha}, "
            f"예측 시각({prediction.preregistered_at_iso}) < 비행 시각({recorded_iso}), 예측 해시 일치"
        )
    else:
        summary = f"사전 등록 위반({len(violations)}건): {violations[0]}"

    return FlightPreregistrationAudit(
        is_preregistered=is_prereg,
        post_hoc_tuned=prediction.post_hoc_tuned,
        prediction_hash_matches_log=hash_matches,
        preregistered_at_iso=prediction.preregistered_at_iso,
        recorded_at_iso=recorded_iso,
        prediction_precedes_measurement=precedes,
        prediction_commit_sha=prediction.prediction_commit_sha,
        violations=tuple(violations),
        summary=summary,
    )


def _compute_error_metrics(
    prediction: PredictedFlightProfile,
    flight_log: FlightLogDataset,
    thresholds: FlightComparisonThresholds,
) -> FlightErrorMetrics:
    pred_t = [s.t_s for s in prediction.samples]
    pred_h = [s.altitude_m for s in prediction.samples]
    pred_a = [s.accel_m_s2 for s in prediction.samples]

    obs_t = [s.t_s for s in flight_log.samples]
    obs_h = [s.altitude_m for s in flight_log.samples]
    obs_a = [s.accel_m_s2 for s in flight_log.samples]

    overlap_start = max(pred_t[0], obs_t[0])
    overlap_end = min(pred_t[-1], obs_t[-1])
    if overlap_end <= overlap_start:
        raise FlightLogError(
            f"prediction time span [{pred_t[0]}, {pred_t[-1]}] and flight log time span "
            f"[{obs_t[0]}, {obs_t[-1]}] do not overlap"
        )

    # Evaluate on every observed timestamp within the overlapping window (deterministic, no resampling distortion)
    eval_indices = [i for i, t in enumerate(obs_t) if overlap_start <= t <= overlap_end]
    if len(eval_indices) < 2:
        # Fall back to union grid endpoints inside overlap if log was coarser than prediction window
        grid = sorted(
            {overlap_start, overlap_end}
            | {t for t in pred_t if overlap_start <= t <= overlap_end}
            | {t for t in obs_t if overlap_start <= t <= overlap_end}
        )
        alt_errs = [_interpolate_linear(pred_t, pred_h, t) - _interpolate_linear(obs_t, obs_h, t) for t in grid]
        acc_errs = [_interpolate_linear(pred_t, pred_a, t) - _interpolate_linear(obs_t, obs_a, t) for t in grid]
    else:
        alt_errs = [_interpolate_linear(pred_t, pred_h, obs_t[i]) - obs_h[i] for i in eval_indices]
        acc_errs = [_interpolate_linear(pred_t, pred_a, obs_t[i]) - obs_a[i] for i in eval_indices]

    n = len(alt_errs)
    alt_rmse = math.sqrt(sum(e * e for e in alt_errs) / n)
    alt_mae = sum(abs(e) for e in alt_errs) / n
    alt_max_abs = max(abs(e) for e in alt_errs)
    alt_bias = sum(alt_errs) / n

    acc_rmse = math.sqrt(sum(e * e for e in acc_errs) / n)
    acc_mae = sum(abs(e) for e in acc_errs) / n
    acc_max_abs = max(abs(e) for e in acc_errs)
    acc_bias = sum(acc_errs) / n

    pred_apogee = prediction.apogee_m
    obs_apogee = flight_log.apogee_m
    apogee_delta = pred_apogee - obs_apogee
    apogee_abs_delta = abs(apogee_delta)
    apogee_rel = apogee_abs_delta / abs(obs_apogee) if abs(obs_apogee) > 1e-9 else None

    pred_t_apogee = prediction.time_to_apogee_s
    obs_t_apogee = flight_log.time_to_apogee_s
    t_apogee_delta = pred_t_apogee - obs_t_apogee
    t_apogee_abs_delta = abs(t_apogee_delta)

    pred_peak_a = prediction.peak_accel_m_s2
    obs_peak_a = flight_log.peak_accel_m_s2
    peak_a_delta = pred_peak_a - obs_peak_a

    reasons: list[str] = []
    if apogee_rel is not None and apogee_rel > thresholds.max_apogee_rel_error:
        reasons.append(
            f"정점 고도 상대 오차 {apogee_rel * 100.0:.1f}%가 기준 {thresholds.max_apogee_rel_error * 100.0:.1f}%를 초과한다"
        )
    if abs(obs_apogee) > 1e-9:
        alt_rmse_rel = alt_rmse / abs(obs_apogee)
        if alt_rmse_rel > thresholds.max_altitude_rmse_rel_to_apogee:
            reasons.append(
                f"고도 RMSE({alt_rmse:.2f} m, 정점 대비 {alt_rmse_rel * 100.0:.1f}%)가 "
                f"기준({thresholds.max_altitude_rmse_rel_to_apogee * 100.0:.1f}%)을 초과한다"
            )
    if t_apogee_abs_delta > thresholds.max_time_to_apogee_delta_s:
        reasons.append(
            f"정점 도달 시간 오차({t_apogee_delta:+.2f} s)가 기준(±{thresholds.max_time_to_apogee_delta_s:.2f} s)을 초과한다"
        )
    if acc_rmse > thresholds.max_accel_rmse_m_s2:
        reasons.append(
            f"가속도 RMSE({acc_rmse:.2f} m/s^2)가 기준({thresholds.max_accel_rmse_m_s2:.2f} m/s^2)을 초과한다"
        )

    return FlightErrorMetrics(
        overlap_start_s=overlap_start,
        overlap_end_s=overlap_end,
        aligned_sample_count=n,
        altitude_rmse_m=alt_rmse,
        altitude_mae_m=alt_mae,
        altitude_max_abs_error_m=alt_max_abs,
        altitude_bias_m=alt_bias,
        accel_rmse_m_s2=acc_rmse,
        accel_mae_m_s2=acc_mae,
        accel_max_abs_error_m_s2=acc_max_abs,
        accel_bias_m_s2=acc_bias,
        predicted_apogee_m=pred_apogee,
        observed_apogee_m=obs_apogee,
        apogee_delta_m=apogee_delta,
        apogee_abs_delta_m=apogee_abs_delta,
        apogee_rel_error=apogee_rel,
        predicted_time_to_apogee_s=pred_t_apogee,
        observed_time_to_apogee_s=obs_t_apogee,
        time_to_apogee_delta_s=t_apogee_delta,
        time_to_apogee_abs_delta_s=t_apogee_abs_delta,
        predicted_peak_accel_m_s2=pred_peak_a,
        observed_peak_accel_m_s2=obs_peak_a,
        peak_accel_delta_m_s2=peak_a_delta,
        mismatch_detected=len(reasons) > 0,
        mismatch_reasons=tuple(reasons),
    )


def _generate_calibration_suggestions(
    metrics: FlightErrorMetrics,
    thresholds: FlightComparisonThresholds,
) -> tuple[CalibrationSuggestion, ...]:
    """Generate diagnostic `[제안]` calibration suggestions ONLY — never auto-applied."""
    suggestions: list[CalibrationSuggestion] = []

    # 1. Apogee & altitude bias -> drag_coefficient / dry_mass inspection
    apogee_exceeded = (
        metrics.apogee_rel_error is not None and metrics.apogee_rel_error > thresholds.max_apogee_rel_error
    )
    if apogee_exceeded or (
        abs(metrics.observed_apogee_m) > 1e-9
        and metrics.altitude_rmse_m / abs(metrics.observed_apogee_m) > thresholds.max_altitude_rmse_rel_to_apogee
    ):
        if metrics.apogee_delta_m > 0.0:
            # Model over-predicted apogee
            rel_pct = (metrics.apogee_rel_error or 0.0) * 100.0
            suggestions.append(
                CalibrationSuggestion(
                    parameter="drag_coefficient",
                    direction="increase",
                    rationale=(
                        f"{SUGGESTION_LABEL} 예측 정점 고도가 실측보다 {metrics.apogee_delta_m:+.2f} m "
                        f"({rel_pct:.1f}%) 높으므로 공력 항력계수(Cd) 상향 검토를 제안한다(자동 적용 안 함)"
                    ),
                    estimated_magnitude_note=(
                        f"예측 정점 {metrics.predicted_apogee_m:.2f} m vs 관측 {metrics.observed_apogee_m:.2f} m; "
                        "풍동·활공 감속 구간 대조 후 사용자가 직접 조정 결정"
                    ),
                )
            )
            suggestions.append(
                CalibrationSuggestion(
                    parameter="dry_mass_kg",
                    direction="inspect",
                    rationale=(
                        f"{SUGGESTION_LABEL} 이륙 전 건조질량·탑재체 질량 실측치(전자저울)가 입력값보다 "
                        "크지 않았는지 재확인을 제안한다(자동 적용 안 함)"
                    ),
                    estimated_magnitude_note="비행 후 회수 질량 재측정 권장",
                )
            )
        else:
            # Model under-predicted apogee
            rel_pct = (metrics.apogee_rel_error or 0.0) * 100.0
            suggestions.append(
                CalibrationSuggestion(
                    parameter="drag_coefficient",
                    direction="decrease",
                    rationale=(
                        f"{SUGGESTION_LABEL} 예측 정점 고도가 실측보다 {metrics.apogee_delta_m:+.2f} m "
                        f"({rel_pct:.1f}%) 낮으므로 공력 항력계수(Cd) 하향 검토를 제안한다(자동 적용 안 함)"
                    ),
                    estimated_magnitude_note=(
                        f"예측 정점 {metrics.predicted_apogee_m:.2f} m vs 관측 {metrics.observed_apogee_m:.2f} m; "
                        "사용자가 직접 검토 후 별도 사전 등록 실행으로 확인"
                    ),
                )
            )

    # 2. Acceleration mismatch -> declared thrust scale or nozzle_cd inspection (never propellant chemistry!)
    if metrics.accel_rmse_m_s2 > thresholds.max_accel_rmse_m_s2:
        direction: Literal["increase", "decrease"] = "decrease" if metrics.peak_accel_delta_m_s2 > 0.0 else "increase"
        verb = "과대 예측" if metrics.peak_accel_delta_m_s2 > 0.0 else "과소 예측"
        suggestions.append(
            CalibrationSuggestion(
                parameter="thrust_scale_declared",
                direction=direction,
                rationale=(
                    f"{SUGGESTION_LABEL} 가속도 RMSE가 {metrics.accel_rmse_m_s2:.2f} m/s^2이고 최대 가속도가 "
                    f"{metrics.peak_accel_delta_m_s2:+.2f} m/s^2({verb})이므로 선언된 추력곡선 배율 또는 "
                    "물로켓 노즐 유량계수(nozzle_cd) 점검을 제안한다(자동 적용 안 함)"
                ),
                estimated_magnitude_note=(
                    f"예측 최대 가속도 {metrics.predicted_peak_accel_m_s2:.2f} m/s^2 vs "
                    f"관측 {metrics.observed_peak_accel_m_s2:.2f} m/s^2"
                ),
            )
        )

    # 3. Time-to-apogee mismatch -> sensor timing offset / launch rail friction inspection
    if metrics.time_to_apogee_abs_delta_s > thresholds.max_time_to_apogee_delta_s:
        suggestions.append(
            CalibrationSuggestion(
                parameter="sensor_timing_offset_s",
                direction="inspect",
                rationale=(
                    f"{SUGGESTION_LABEL} 정점 도달 시간 차이가 {metrics.time_to_apogee_delta_s:+.2f} s이므로 "
                    "이륙 시점(t=0) 동기화·기압 고도계 지연·발사 레일 이탈 시각 점검을 제안한다(자동 적용 안 함)"
                ),
                estimated_magnitude_note=(
                    f"예측 t_apogee {metrics.predicted_time_to_apogee_s:.2f} s vs "
                    f"관측 {metrics.observed_time_to_apogee_s:.2f} s"
                ),
            )
        )

    return tuple(suggestions)


def compare_prediction_vs_flight_log(
    prediction: PredictedFlightProfile,
    flight_log: FlightLogDataset | None = None,
    *,
    thresholds: FlightComparisonThresholds | None = None,
) -> FlightLogComparisonReport:
    """Compare a pre-registered flight prediction against an imported flight log CSV (M-09 harness style).

    - Never mutates `prediction` or `flight_log`.
    - Calibration suggestions are labelled `[제안]` only and NEVER auto-applied.
    - Synthetic logs stay `SYNTHETIC_ONLY` with `l3_verified=False` and `[확인 필요]`.
    - Post-hoc tuned predictions are disqualified as `POST_HOC_CALIBRATION_ONLY`.
    """
    th = thresholds or FlightComparisonThresholds()
    audit = _audit_preregistration(prediction, flight_log)

    if flight_log is None or flight_log.provenance_kind is FlightLogProvenanceKind.UNCOLLECTED:
        honesty_labels = (
            PREVIEW_NOT_VERDICT_LABEL,
            SP07_MODEL_LIMITATION_LABEL,
            CALIBRATION_PROPOSAL_ONLY_NOTICE,
        )
        summary = (
            f"{UNVERIFIED_TAG} 실측 비행 로그가 아직 제출되지 않아 예측과 대조할 수 없다. "
            "시뮬레이션 예측만으로는 L3 실물 검증을 대체하지 않는다."
        )
        payload = {
            "prediction_hash": prediction.prediction_hash,
            "status": FlightLogValidationStatus.UNVERIFIED_NO_LOG.value,
            "thresholds": th.model_dump(mode="json"),
        }
        return FlightLogComparisonReport(
            planet=prediction.planet,
            status=FlightLogValidationStatus.UNVERIFIED_NO_LOG,
            status_tag=f"{UNVERIFIED_TAG} 실측 비행 로그 없음",
            l3_verified=False,
            mismatch_detected=False,
            provenance_kind=FlightLogProvenanceKind.UNCOLLECTED,
            prediction_id=prediction.prediction_id,
            prediction_hash=prediction.prediction_hash,
            thresholds=th,
            metrics=None,
            preregistration_audit=audit,
            calibration_suggestions=(),
            honesty_summary=summary,
            honesty_labels=honesty_labels,
            report_hash=_sha256(payload),
        )

    if prediction.planet != flight_log.planet:
        raise FlightLogError(
            f"planet mismatch between prediction ({prediction.planet!r}) and flight_log ({flight_log.planet!r})"
        )

    metrics = _compute_error_metrics(prediction, flight_log, th)
    suggestions = _generate_calibration_suggestions(metrics, th)

    if flight_log.provenance_kind is FlightLogProvenanceKind.SYNTHETIC_HARNESS_CHECK:
        status = FlightLogValidationStatus.SYNTHETIC_ONLY
        status_tag = f"{UNVERIFIED_TAG} 합성 로그 대조" + (" (불일치 감지)" if metrics.mismatch_detected else " (일치)")
        l3_verified = False
        honesty_summary = (
            f"{SYNTHETIC_LOG_HONESTY_LABEL} "
            f"(고도 RMSE {metrics.altitude_rmse_m:.3f} m, 정점 오차 {metrics.apogee_delta_m:+.3f} m, "
            f"정점 시각 오차 {metrics.time_to_apogee_delta_s:+.3f} s)."
        )
        honesty_labels = (
            PREVIEW_NOT_VERDICT_LABEL,
            SYNTHETIC_LOG_HONESTY_LABEL,
            CALIBRATION_PROPOSAL_ONLY_NOTICE,
            SP07_MODEL_LIMITATION_LABEL,
        )
    elif prediction.post_hoc_tuned or not audit.is_preregistered:
        status = FlightLogValidationStatus.POST_HOC_CALIBRATION_ONLY
        status_tag = "사후 보정 참고 (검증 아님)"
        l3_verified = False
        honesty_summary = (
            f"{POST_HOC_DISQUALIFIED_LABEL} "
            f"사전 등록 감사 결과: {audit.summary}."
        )
        honesty_labels = (
            PREVIEW_NOT_VERDICT_LABEL,
            POST_HOC_DISQUALIFIED_LABEL,
            CALIBRATION_PROPOSAL_ONLY_NOTICE,
            SP07_MODEL_LIMITATION_LABEL,
        )
    elif metrics.mismatch_detected:
        status = FlightLogValidationStatus.MISMATCH_DETECTED
        status_tag = "예측-실측 불일치 감지"
        l3_verified = False
        honesty_summary = (
            f"사전 등록 예측과 실측 비행 로그 사이에 허용 기준을 넘는 오차가 감지되었다: "
            f"{'; '.join(metrics.mismatch_reasons)}. 보정 항목은 {SUGGESTION_LABEL}으로만 제시하며 자동 적용하지 않는다."
        )
        honesty_labels = (
            PREVIEW_NOT_VERDICT_LABEL,
            CALIBRATION_PROPOSAL_ONLY_NOTICE,
            SP07_MODEL_LIMITATION_LABEL,
        )
    else:
        status = FlightLogValidationStatus.VERIFIED_WITHIN_THRESHOLD
        status_tag = "사전 등록 예측 기준 이내"
        l3_verified = True
        honesty_summary = (
            f"사전 등록 예측과 실측 비행 로그의 오차가 설정 기준 이내다 "
            f"(고도 RMSE {metrics.altitude_rmse_m:.3f} m, 정점 오차 {metrics.apogee_delta_m:+.3f} m, "
            f"정점 시각 오차 {metrics.time_to_apogee_delta_s:+.3f} s). "
            "단일 비행 대조 결과이며, 확률적 판정에는 몬테카를로 실행이 필요하다(V1)."
        )
        honesty_labels = (
            PREVIEW_NOT_VERDICT_LABEL,
            CALIBRATION_PROPOSAL_ONLY_NOTICE,
            SP07_MODEL_LIMITATION_LABEL,
        )

    report_payload = {
        "prediction_hash": prediction.prediction_hash,
        "log_hash": flight_log.dataset_hash,
        "status": status.value,
        "metrics": metrics.model_dump(mode="json"),
        "suggestions": [s.model_dump(mode="json") for s in suggestions],
        "audit": audit.model_dump(mode="json"),
    }
    return FlightLogComparisonReport(
        planet=prediction.planet,
        status=status,
        status_tag=status_tag,
        l3_verified=l3_verified,
        mismatch_detected=metrics.mismatch_detected,
        provenance_kind=flight_log.provenance_kind,
        prediction_id=prediction.prediction_id,
        prediction_hash=prediction.prediction_hash,
        log_id=flight_log.log_id,
        log_hash=flight_log.dataset_hash,
        log_source=flight_log.source,
        log_license=flight_log.license,
        thresholds=th,
        metrics=metrics,
        preregistration_audit=audit,
        calibration_suggestions=suggestions,
        honesty_summary=honesty_summary,
        honesty_labels=honesty_labels,
        report_hash=_sha256(report_payload),
    )


def flight_log_report_to_json(report: FlightLogComparisonReport) -> str:
    """Serialize a `FlightLogComparisonReport` to deterministic canonical JSON (output-scanned)."""
    text = report.model_dump_json(indent=2)
    check_no_propellant_formulation_text(text, location="flight_log_report.output")
    return text


__all__ = [
    "CALIBRATION_PROPOSAL_ONLY_NOTICE",
    "DEFAULT_ACCEL_RMSE_THRESHOLD_M_S2",
    "DEFAULT_ALTITUDE_RMSE_REL_THRESHOLD",
    "DEFAULT_APOGEE_REL_ERROR_THRESHOLD",
    "DEFAULT_TIME_TO_APOGEE_DELTA_THRESHOLD_S",
    "POST_HOC_DISQUALIFIED_LABEL",
    "PREVIEW_NOT_VERDICT_LABEL",
    "SP07_MODEL_LIMITATION_LABEL",
    "SP07_SCHEMA_VERSION",
    "SUGGESTION_LABEL",
    "SYNTHETIC_LOG_HONESTY_LABEL",
    "UNVERIFIED_TAG",
    "CalibrationSuggestion",
    "FlightAccelUnit",
    "FlightAltitudeUnit",
    "FlightComparisonThresholds",
    "FlightErrorMetrics",
    "FlightLogComparisonReport",
    "FlightLogDataset",
    "FlightLogError",
    "FlightLogMeasurementBadge",
    "FlightLogProvenanceKind",
    "FlightLogSample",
    "FlightLogUnits",
    "FlightLogValidationStatus",
    "FlightPreregistrationAudit",
    "FlightTimeUnit",
    "PredictedFlightProfile",
    "PropellantFormulationRejectedError",
    "SpaceSafetyLineError",
    "build_predicted_profile",
    "compare_prediction_vs_flight_log",
    "flight_log_report_to_json",
    "load_flight_log_csv_file",
    "parse_flight_log_csv",
    "prediction_from_dynamics_states",
    "prediction_from_water_rocket_result",
]
