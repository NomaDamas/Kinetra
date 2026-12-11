"""Space-mission Monte Carlo verdict & single-run preview contract (SP-04, issue #806).

Reuses the J-01a Monte Carlo sampling pattern (`kinetra_judge.mc.sample_assumptions`,
`derive_seed`, `wilson_ci`, `is_random`) and SP-01/SP-02/SP-04 physics
(`kinetra_engine.space.mission`) to deliver honest orbit-insertion and Hohmann-transfer
verdicts across Earth, Mars, and Moon:

    default_space_mission_assumptions(planet_id, ...) -> tuple[Assumption, ...]
    run_space_mission_preview(vehicle, planet, pitch_program, ...) -> SpaceMissionPreview
    judge_space_mission(vehicle, planet, pitch_program, *, n=..., seed=..., ...) -> SpaceMissionVerdict

Honesty invariants (V1 / V5):
1. **1회 실행은 판정이 아니다 (V1)**: `run_space_mission_preview` always returns
   `run_kind = "preview"`, `is_verdict = False`, and `preview_notice = "1회 실행. 판정이 아닙니다"`.
   `judge_space_mission` enforces `n >= 2` (a single sample is rejected with `ValueError`) and
   computes `p_success` + 95% Wilson score CI via `kinetra_judge.mc.wilson_ci`.
2. **J-01a independent RNG streams**: Every assumption row (`thrust_scale`, `mass_scale`,
   `drag_scale`, and optionally Mars W-03d `mars_surface_density`) is sampled via
   `kinetra_judge.mc.sample_assumptions(rows, n, seed)`, giving each parameter its own
   `derive_seed(seed, "assumption", key)` stream so adding/removing rows never shifts others.
3. **Failure attribution**: Aggregates per-sample failure causes and per-stage Δv deficit counts
   so users see exactly which stage lacked Δv (and the mean/max estimated Δv deficit across
   failed samples).
4. **Zero planet gravity or liquid density literals**: Planet properties come exclusively from
   `kinetra_engine.space.dynamics.PlanetModel.from_body` (`data/bodies/*.json`).
5. **Non-weapon safety line (CB-03)**: Rejects weapon/missile/launcher/warhead/guidance/chemistry
   names via `reject_weapon_name` + `check_non_weapon_text` with zero bypass flags and zero code
   shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from pathlib import Path
from typing import Any, Literal

from kinetra_core import (
    Assumption,
    Badge,
    Confidence,
    FixedDistribution,
    NormalDistribution,
    Quantity,
    Source,
    UniformDistribution,
    Unit,
)
from kinetra_core.frames import MAX_SEED
from kinetra_core.mars_atmosphere import MARS_BODY_ID, parse_mars_atmosphere_uncertainty
from kinetra_engine.space.dynamics import (
    DragConfig,
    PlanetModel,
    SolarRadiationPressureConfig,
    reject_weapon_name,
)
from kinetra_engine.space.mission import (
    MISSION_MODEL_GRADE,
    PREVIEW_NOT_VERDICT_LABEL,
    SPACE_MISSION_APPROXIMATION_LABELS,
    SPACE_MISSION_OUT_OF_MODEL,
    AscentResult,
    AscentUncertainty,
    HohmannExecutionResult,
    InsertionFailureCause,
    OrbitInsertionEvaluation,
    PitchProgram,
    compute_hohmann_transfer,
    evaluate_orbit_insertion,
    execute_hohmann_transfer,
    simulate_ascent,
)
from kinetra_engine.space.vehicle import Vehicle, check_non_weapon_text
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .mc import (
    CI_LABEL,
    VERDICT_LABEL,
    is_random,
    sample_assumptions,
    wilson_ci,
)

MIN_SPACE_VERDICT_SAMPLES: int = 2
"""Hard V1 lower bound: a single run (`n = 1`) is a preview, never a verdict."""

SPACE_VERDICT_SCHEMA_VERSION: Literal[1] = 1

THRUST_SCALE_KEY = "thrust_scale"
MASS_SCALE_KEY = "mass_scale"
DRAG_SCALE_KEY = "drag_scale"
ISP_SCALE_KEY = "isp_scale"
MARS_SURFACE_DENSITY_KEY = "mars_surface_density"

SPACE_APPLIED_KEYS: frozenset[str] = frozenset(
    {
        THRUST_SCALE_KEY,
        MASS_SCALE_KEY,
        DRAG_SCALE_KEY,
        ISP_SCALE_KEY,
        MARS_SURFACE_DENSITY_KEY,
    }
)

SPACE_MISSION_VERDICT_LABEL = (
    "우주 임무 몬테카를로 판정(V1): 추력·질량·항력 불확실성 분포에서 J-01a 독립 스트림으로 뽑은 "
    "표본마다 SP-01/SP-02 상승·궤도 진입(및 선택적 호만 전이) 시뮬레이션을 실행했다"
)
SPACE_PREVIEW_HONESTY_LABEL = (
    f"{PREVIEW_NOT_VERDICT_LABEL}. 단일 공칭 시뮬레이션은 참고용 미리보기이며 "
    "성공 확률과 신뢰구간은 judge_space_mission(n >= 2) 몬테카를로 판정에서만 산출된다"
)


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _validate_mission_names(mission_name: str, vehicle: Vehicle) -> None:
    reject_weapon_name(mission_name, field="mission_name")
    check_non_weapon_text(mission_name, location="judge.space_mission:mission_name")
    reject_weapon_name(vehicle.id, field="vehicle.id")
    reject_weapon_name(vehicle.name, field="vehicle.name")
    check_non_weapon_text(vehicle.id, vehicle.name, location="judge.space_mission:vehicle")


# ---------------------------------------------------------------------------
# Default J-01a assumption rows for space mission Monte Carlo
# ---------------------------------------------------------------------------


def default_space_mission_assumptions(
    planet: PlanetModel | str,
    *,
    thrust_rel_half_range: float = 0.03,
    mass_rel_half_range: float = 0.02,
    drag_rel_half_range: float = 0.15,
    include_drag: bool = True,
    include_mars_atmosphere: bool = True,
    bodies_directory: Path | None = None,
) -> tuple[Assumption, ...]:
    """Construct J-01a `Assumption` rows for thrust, mass, drag (and Mars W-03d atmosphere) uncertainty.

    All spreads carry explicit `Badge.ESTIMATE` and `Source` provenance (V5).
    On vacuum Moon (``surface_density_kg_m3 == 0``), `drag_scale` uses a `FixedDistribution`
    at `1.0` unless explicitly overridden, or remains fixed when `include_drag=False`.
    """
    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    for name, val in (
        ("thrust_rel_half_range", thrust_rel_half_range),
        ("mass_rel_half_range", mass_rel_half_range),
        ("drag_rel_half_range", drag_rel_half_range),
    ):
        if not (math.isfinite(val) and 0.0 <= val < 0.9):
            raise ValueError(f"{name} must be finite and in [0, 0.9), got {val}")

    rows: list[Assumption] = []

    def _scale_row(key: str, label: str, half_range: float, ref: str) -> Assumption:
        src = Source(ref=ref, locator=f"SP-04 default {key}")
        nom = Quantity(value=1.0, unit=Unit.ONE, badge=Badge.DECLARED, source=src)
        if half_range > 0.0:
            dist: FixedDistribution | UniformDistribution | NormalDistribution = UniformDistribution(
                kind="uniform",
                low=1.0 - half_range,
                high=1.0 + half_range,
                badge=Badge.ESTIMATE,
                source=Source(
                    ref=f"SP-04 uniform +/-{half_range * 100:.1f}% engineering dispersion for {key}",
                    locator=f"SP-04 default {key} spread",
                ),
            )
            conf = Confidence.MED
        else:
            dist = FixedDistribution(kind="fixed")
            conf = Confidence.HIGH
        return Assumption(
            key=key,
            label=label,
            value=nom,
            distribution=dist,
            confidence=conf,
            editable=True,
        )

    rows.append(
        _scale_row(
            THRUST_SCALE_KEY,
            "Engine thrust scale factor",
            thrust_rel_half_range,
            "Nominal rated thrust multiplier (1.0) for SP-04 Monte Carlo dispersion",
        )
    )
    rows.append(
        _scale_row(
            MASS_SCALE_KEY,
            "Structural & payload dry-mass scale factor",
            mass_rel_half_range,
            "Nominal dry/fairing/payload mass multiplier (1.0) for SP-04 Monte Carlo dispersion",
        )
    )

    has_atmo = planet_model.surface_density_kg_m3 > 0.0 and include_drag
    rows.append(
        _scale_row(
            DRAG_SCALE_KEY,
            "Aerodynamic drag coefficient scale factor",
            drag_rel_half_range if has_atmo else 0.0,
            (
                "Nominal lumped aerodynamic drag multiplier (1.0) for SP-04 Monte Carlo dispersion"
                if has_atmo
                else f"No aerodynamic drag dispersion on {planet_model.body_id} (vacuum or drag disabled)"
            ),
        )
    )

    if include_mars_atmosphere and planet_model.body_id == MARS_BODY_ID:
        mars_bounds = parse_mars_atmosphere_uncertainty(planet_model.body)
        rows.append(
            Assumption(
                key=MARS_SURFACE_DENSITY_KEY,
                label="Mars surface atmosphere density (W-03d)",
                value=Quantity(
                    value=mars_bounds.nominal,
                    unit=Unit.KG_PER_M3,
                    badge=planet_model.body.atmosphere_density.badge,
                    source=planet_model.body.atmosphere_density.source,
                ),
                distribution=UniformDistribution(
                    kind="uniform",
                    low=mars_bounds.low,
                    high=mars_bounds.high,
                    badge=Badge.ESTIMATE,
                    source=Source(
                        ref=(
                            f"W-03d Mars surface atmospheric density range "
                            f"[{mars_bounds.low}, {mars_bounds.high}] kg/m^3 from data/bodies/mars.json"
                        ),
                        locator="data/bodies/mars.json atmosphere_density uncertainty",
                        url=planet_model.body.atmosphere_density.source.url,
                    ),
                ),
                confidence=Confidence.LOW,
                editable=False,
            )
        )

    return tuple(rows)


# ---------------------------------------------------------------------------
# Strict Pydantic schemas for preview & Monte Carlo verdict outputs
# ---------------------------------------------------------------------------


class _StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class BadgedMetric(_StrictModel):
    """Serializable V5 badged scalar metric."""

    value: float
    unit: str
    badge: Literal["sim", "cite", "default", "declared", "estimate"]
    source: str


class StageFailureSummary(_StrictModel):
    """Per-stage failure attribution across a single preview or Monte Carlo ensemble."""

    stage_index: int
    stage_id: str
    culprit_count: int
    mean_realized_dv_m_s: float
    mean_ideal_dv_m_s: float
    mean_gravity_loss_m_s: float
    mean_drag_loss_m_s: float
    mean_deficit_when_culprit_m_s: float
    max_deficit_when_culprit_m_s: float


class HohmannMissionGoal(_StrictModel):
    """Optional post-insertion Hohmann transfer goal checked in the mission verdict."""

    target_altitude_m: float = Field(gt=0.0, allow_inf_nan=False)
    available_delta_v_m_s: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    tolerance_altitude_m: float = Field(default=5_000.0, gt=0.0, allow_inf_nan=False)
    steps: int = Field(default=500, ge=20)


class SpaceMissionGoal(_StrictModel):
    """Mission success criteria evaluated on every sample."""

    min_periapsis_altitude_m: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    max_eccentricity: float | None = Field(default=None, ge=0.0, allow_inf_nan=False)
    hohmann_transfer: HohmannMissionGoal | None = None


class SpaceMissionSampleOutcome(_StrictModel):
    """Compact deterministic outcome of one Monte Carlo sample."""

    sample_index: int
    success: bool
    orbit_achieved: bool
    transfer_achieved: bool | None
    periapsis_altitude_m: float
    apoapsis_altitude_m: float | None
    eccentricity: float
    atmosphere_ceiling_m: float
    failure_cause: str
    culprit_stage_id: str | None
    estimated_dv_deficit_m_s: float
    sampled_inputs: dict[str, float]


class SpaceMissionPreview(_StrictModel):
    """Single nominal space-mission preview run (V1: strictly NOT a verdict)."""

    schema_version: Literal[1] = SPACE_VERDICT_SCHEMA_VERSION
    run_kind: Literal["preview"] = "preview"
    is_verdict: Literal[False] = False
    preview_notice: str = PREVIEW_NOT_VERDICT_LABEL
    badge: Literal["sim"] = "sim"
    mission_name: str
    planet: str
    vehicle_id: str
    orbit_achieved: bool
    transfer_achieved: bool | None
    mission_success_preview: bool
    periapsis_altitude: BadgedMetric
    apoapsis_altitude: BadgedMetric | None
    atmosphere_ceiling: BadgedMetric
    eccentricity: BadgedMetric
    failure_cause: str
    culprit_stage_id: str | None
    estimated_dv_deficit: BadgedMetric
    stage_summaries: tuple[StageFailureSummary, ...]
    hohmann_required_dv: BadgedMetric | None = None
    hohmann_shortfall_dv: BadgedMetric | None = None
    summary_ko: str
    model_grade: str = MISSION_MODEL_GRADE
    approximation_labels: tuple[str, ...] = SPACE_MISSION_APPROXIMATION_LABELS
    out_of_model: tuple[str, ...] = SPACE_MISSION_OUT_OF_MODEL
    labels: tuple[str, ...] = (SPACE_PREVIEW_HONESTY_LABEL,)


class SpaceMissionVerdict(_StrictModel):
    """Monte Carlo space-mission verdict (V1: n_samples >= 2, Wilson 95% CI, J-01a streams)."""

    schema_version: Literal[1] = SPACE_VERDICT_SCHEMA_VERSION
    run_kind: Literal["verdict"] = "verdict"
    is_verdict: Literal[True] = True
    badge: Literal["sim"] = "sim"
    mission_name: str
    planet: str
    vehicle_id: str
    request_hash: str
    assumptions_hash: str
    seed: int
    n_samples: int = Field(ge=MIN_SPACE_VERDICT_SAMPLES)
    n_met: int = Field(ge=0)
    n_failed: int = Field(ge=0)
    p_success: float
    ci_low: float
    ci_high: float
    ci_method: Literal["wilson_95"] = "wilson_95"
    atmosphere_ceiling: BadgedMetric
    periapsis_altitude_mean: BadgedMetric
    periapsis_altitude_min: BadgedMetric
    periapsis_altitude_max: BadgedMetric
    failure_cause_counts: dict[str, int]
    primary_culprit_stage_id: str | None
    stage_failure_summaries: tuple[StageFailureSummary, ...]
    sampled: tuple[str, ...]
    sampled_values: dict[str, tuple[float, ...]]
    not_applied: tuple[str, ...]
    sample_outcomes: tuple[SpaceMissionSampleOutcome, ...]
    model_grade: str = MISSION_MODEL_GRADE
    approximation_labels: tuple[str, ...] = SPACE_MISSION_APPROXIMATION_LABELS
    out_of_model: tuple[str, ...] = SPACE_MISSION_OUT_OF_MODEL
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _validate_counts_and_ci(self) -> "SpaceMissionVerdict":
        if self.n_met + self.n_failed != self.n_samples:
            raise ValueError("n_met + n_failed must equal n_samples")
        expected_p = self.n_met / self.n_samples
        expected_lo, expected_hi = wilson_ci(self.n_met, self.n_samples)
        if self.p_success != expected_p or (self.ci_low, self.ci_high) != (expected_lo, expected_hi):
            raise ValueError("p_success and (ci_low, ci_high) must match Wilson 95% CI of n_met / n_samples")
        if len(self.sample_outcomes) != self.n_samples:
            raise ValueError("sample_outcomes length must equal n_samples")
        if set(self.sampled_values) != set(self.sampled) or any(
            len(v) != self.n_samples for v in self.sampled_values.values()
        ):
            raise ValueError("sampled_values must contain n_samples draws for every sampled row")
        return self


def _to_badged_metric(bv: Any) -> BadgedMetric:
    return BadgedMetric(
        value=float(bv.value),
        unit=str(bv.unit),
        badge=bv.badge.value,
        source=str(bv.source),
    )


def _evaluate_sample_once(
    vehicle: Vehicle,
    planet_model: PlanetModel,
    pitch_program: PitchProgram,
    goal: SpaceMissionGoal,
    *,
    mission_name: str,
    drag: DragConfig | None,
    srp: SolarRadiationPressureConfig | None,
    include_j2: bool,
    dt_s: float,
    max_coast_s: float,
    uncertainty: AscentUncertainty,
    bodies_directory: Path | None,
) -> tuple[AscentResult, OrbitInsertionEvaluation, HohmannExecutionResult | None, bool, str, str | None, float]:
    """Run one ascent + orbit evaluation + optional Hohmann transfer check."""
    ascent = simulate_ascent(
        vehicle,
        planet_model,
        pitch_program,
        mission_name=mission_name,
        drag=drag,
        srp=srp,
        include_j2=include_j2,
        dt_s=dt_s,
        max_coast_s=max_coast_s,
        uncertainty=uncertainty,
        bodies_directory=bodies_directory,
    )
    ins = evaluate_orbit_insertion(
        ascent,
        planet_model,
        min_periapsis_altitude_m=goal.min_periapsis_altitude_m,
        max_eccentricity=goal.max_eccentricity,
        bodies_directory=bodies_directory,
    )

    transfer_res: HohmannExecutionResult | None = None
    if goal.hohmann_transfer is None:
        return (
            ascent,
            ins,
            None,
            ins.orbit_achieved,
            ins.failure_cause.value,
            ins.culprit_stage_id,
            ins.estimated_total_dv_deficit_m_s.value,
        )

    if not ins.orbit_achieved:
        return (
            ascent,
            ins,
            None,
            False,
            ins.failure_cause.value,
            ins.culprit_stage_id,
            ins.estimated_total_dv_deficit_m_s.value,
        )

    # Compute remaining upper-stage delta-v if caller did not pass explicit available_delta_v_m_s
    last_stage = vehicle.stages[-1]
    last_tel = ascent.stage_telemetry[-1]
    if goal.hohmann_transfer.available_delta_v_m_s is not None:
        avail_dv = goal.hohmann_transfer.available_delta_v_m_s
    else:
        m_now = ascent.final_state.m
        m_dry = max(1e-9, m_now - last_tel.propellant_remaining_kg)
        ve = last_stage.exhaust_velocity_m_s * uncertainty.isp_scale
        avail_dv = ve * math.log(m_now / m_dry) if m_now > m_dry else 0.0

    r1 = max(planet_model.equatorial_radius_m + 1.0, ascent.orbital_elements.semi_major_axis_m)
    r2 = planet_model.equatorial_radius_m + goal.hohmann_transfer.target_altitude_m
    transfer_res = execute_hohmann_transfer(
        planet_model,
        r1,
        r2,
        spacecraft_mass_kg=ascent.final_state.m,
        available_delta_v_m_s=avail_dv,
        stage_id=last_stage.id,
        steps=goal.hohmann_transfer.steps,
        include_j2=False,
        bodies_directory=bodies_directory,
    )
    transfer_ok = (
        transfer_res.sufficient_delta_v
        and transfer_res.radius_error_m <= goal.hohmann_transfer.tolerance_altitude_m
    )
    if transfer_ok:
        return ascent, ins, transfer_res, True, InsertionFailureCause.NONE.value, None, 0.0
    return (
        ascent,
        ins,
        transfer_res,
        False,
        "hohmann_insufficient_delta_v",
        transfer_res.shortfall_stage_id or last_stage.id,
        transfer_res.shortfall_delta_v_m_s,
    )


def run_space_mission_preview(
    vehicle: Vehicle,
    planet: PlanetModel | str,
    pitch_program: PitchProgram | None = None,
    *,
    goal: SpaceMissionGoal | None = None,
    mission_name: str = "Orbital Ascent Preview",
    drag: DragConfig | None = None,
    srp: SolarRadiationPressureConfig | None = None,
    include_j2: bool = True,
    dt_s: float = 0.5,
    max_coast_s: float = 1_800.0,
    bodies_directory: Path | None = None,
) -> SpaceMissionPreview:
    """Run one deterministic nominal space-mission preview (V1: explicitly NOT a verdict)."""
    _validate_mission_names(mission_name, vehicle)
    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    pp = pitch_program or PitchProgram()
    mission_goal = goal or SpaceMissionGoal()

    ascent, ins, transfer_res, overall_ok, cause, culprit, deficit = _evaluate_sample_once(
        vehicle,
        planet_model,
        pp,
        mission_goal,
        mission_name=mission_name,
        drag=drag,
        srp=srp,
        include_j2=include_j2,
        dt_s=dt_s,
        max_coast_s=max_coast_s,
        uncertainty=AscentUncertainty(),
        bodies_directory=bodies_directory,
    )

    stage_summaries = tuple(
        StageFailureSummary(
            stage_index=sd.stage_index,
            stage_id=sd.stage_id,
            culprit_count=1 if (not overall_ok and sd.stage_id == culprit) else 0,
            mean_realized_dv_m_s=sd.realized_delta_v_m_s,
            mean_ideal_dv_m_s=sd.ideal_delta_v_m_s,
            mean_gravity_loss_m_s=sd.gravity_loss_m_s,
            mean_drag_loss_m_s=sd.drag_loss_m_s,
            mean_deficit_when_culprit_m_s=deficit if (not overall_ok and sd.stage_id == culprit) else 0.0,
            max_deficit_when_culprit_m_s=deficit if (not overall_ok and sd.stage_id == culprit) else 0.0,
        )
        for sd in ins.stage_deficits
    )

    hohmann_req_metric = None
    hohmann_shortfall_metric = None
    transfer_ok_flag: bool | None = None
    if mission_goal.hohmann_transfer is not None:
        if transfer_res is not None:
            transfer_ok_flag = overall_ok
            hohmann_req_metric = _to_badged_metric(transfer_res.plan.total_delta_v_m_s)
            hohmann_shortfall_metric = BadgedMetric(
                value=transfer_res.shortfall_delta_v_m_s,
                unit="m/s",
                badge="sim",
                source="space.mission.execute_hohmann_transfer",
            )
        else:
            transfer_ok_flag = False
            # Compute reference Hohmann Δv from nominal ceiling to target altitude
            r1_ref = planet_model.equatorial_radius_m + max(ins.atmosphere_ceiling_m.value, 100_000.0)
            r2_ref = planet_model.equatorial_radius_m + mission_goal.hohmann_transfer.target_altitude_m
            ref_plan = compute_hohmann_transfer(planet_model, r1_ref, r2_ref)
            hohmann_req_metric = _to_badged_metric(ref_plan.total_delta_v_m_s)

    return SpaceMissionPreview(
        mission_name=mission_name,
        planet=planet_model.body_id,
        vehicle_id=vehicle.id,
        orbit_achieved=ins.orbit_achieved,
        transfer_achieved=transfer_ok_flag,
        mission_success_preview=overall_ok,
        periapsis_altitude=_to_badged_metric(ins.periapsis_altitude_m),
        apoapsis_altitude=None if ins.apoapsis_altitude_m is None else _to_badged_metric(ins.apoapsis_altitude_m),
        atmosphere_ceiling=_to_badged_metric(ins.atmosphere_ceiling_m),
        eccentricity=_to_badged_metric(ins.eccentricity),
        failure_cause=cause,
        culprit_stage_id=culprit,
        estimated_dv_deficit=BadgedMetric(
            value=deficit,
            unit="m/s",
            badge="estimate" if not overall_ok else "sim",
            source="kinetra_judge.space_mission.run_space_mission_preview",
        ),
        stage_summaries=stage_summaries,
        hohmann_required_dv=hohmann_req_metric,
        hohmann_shortfall_dv=hohmann_shortfall_metric,
        summary_ko=ins.summary_ko,
    )


def judge_space_mission(
    vehicle: Vehicle,
    planet: PlanetModel | str,
    pitch_program: PitchProgram | None = None,
    *,
    n: int = 20,
    seed: int = 0,
    goal: SpaceMissionGoal | None = None,
    assumptions: Sequence[Assumption] | None = None,
    mission_name: str = "Orbital Ascent Mission",
    drag: DragConfig | None = None,
    srp: SolarRadiationPressureConfig | None = None,
    include_j2: bool = True,
    dt_s: float = 0.5,
    max_coast_s: float = 1_800.0,
    bodies_directory: Path | None = None,
) -> SpaceMissionVerdict:
    """Run a Monte Carlo verdict over thrust, mass, drag (and Mars atmosphere) uncertainty.

    Uses J-01a `kinetra_judge.mc.sample_assumptions` and `wilson_ci` so every uncertainty
    dimension draws from its own deterministic RNG stream `derive_seed(seed, "assumption", key)`.

    Raises `ValueError` if `n < 2` (V1: 1 run is a preview, never a verdict) or `seed` out of range.
    """
    _validate_mission_names(mission_name, vehicle)
    if isinstance(n, bool) or not isinstance(n, int) or n < MIN_SPACE_VERDICT_SAMPLES:
        raise ValueError(
            f"n must be an integer >= {MIN_SPACE_VERDICT_SAMPLES} for a Monte Carlo verdict "
            f"(1회 실행은 판정이 아닙니다; use run_space_mission_preview for a single preview), got {n!r}"
        )
    if isinstance(seed, bool) or not isinstance(seed, int) or not (0 <= seed <= MAX_SEED):
        raise ValueError(f"seed must be an integer in 0 .. {MAX_SEED}, got {seed!r}")

    planet_model = (
        PlanetModel.from_body(planet, directory=bodies_directory)
        if isinstance(planet, str)
        else planet
    )
    pp = pitch_program or PitchProgram()
    mission_goal = goal or SpaceMissionGoal()
    rows = (
        default_space_mission_assumptions(
            planet_model,
            include_drag=drag is not None and drag.cd > 0.0 and drag.area_m2 > 0.0,
            bodies_directory=bodies_directory,
        )
        if assumptions is None
        else tuple(assumptions)
    )

    # Sample every assumption row independently via J-01a sampler
    drawn = sample_assumptions(rows, n, seed)

    # Determine which random rows actually enter the physics model
    active_applied: set[str] = {THRUST_SCALE_KEY, MASS_SCALE_KEY, ISP_SCALE_KEY}
    if drag is not None and drag.cd > 0.0 and drag.area_m2 > 0.0 and planet_model.surface_density_kg_m3 > 0.0:
        active_applied.add(DRAG_SCALE_KEY)
    if planet_model.body_id == MARS_BODY_ID:
        active_applied.add(MARS_SURFACE_DENSITY_KEY)

    shaken = [r.key for r in rows if is_random(r)]
    sampled_keys = tuple(k for k in shaken if k in active_applied)
    not_applied_keys = tuple(k for k in shaken if k not in active_applied)

    outcomes: list[SpaceMissionSampleOutcome] = []
    failure_counts: dict[str, int] = {}
    peri_alts: list[float] = []

    n_stages = len(vehicle.stages)
    stage_culprit_counts = [0] * n_stages
    stage_realized_sum = [0.0] * n_stages
    stage_ideal_sum = [0.0] * n_stages
    stage_grav_sum = [0.0] * n_stages
    stage_drag_sum = [0.0] * n_stages
    stage_deficit_sum = [0.0] * n_stages
    stage_deficit_max = [0.0] * n_stages
    stage_id_to_idx = {st.id: i for i, st in enumerate(vehicle.stages)}

    last_ceiling_metric: BadgedMetric | None = None
    n_met = 0
    n_failed = 0

    for i in range(n):
        row_vals = {k: drawn[k][i] for k in drawn}
        unc = AscentUncertainty(
            thrust_scale=row_vals.get(THRUST_SCALE_KEY, 1.0),
            mass_scale=row_vals.get(MASS_SCALE_KEY, 1.0),
            drag_scale=row_vals.get(DRAG_SCALE_KEY, 1.0) if DRAG_SCALE_KEY in active_applied else 1.0,
            isp_scale=row_vals.get(ISP_SCALE_KEY, 1.0),
            surface_density_override_kg_m3=(
                row_vals[MARS_SURFACE_DENSITY_KEY]
                if (MARS_SURFACE_DENSITY_KEY in row_vals and planet_model.body_id == MARS_BODY_ID)
                else None
            ),
        )
        ascent, ins, transfer_res, ok, cause, culprit, deficit = _evaluate_sample_once(
            vehicle,
            planet_model,
            pp,
            mission_goal,
            mission_name=mission_name,
            drag=drag,
            srp=srp,
            include_j2=include_j2,
            dt_s=dt_s,
            max_coast_s=max_coast_s,
            uncertainty=unc,
            bodies_directory=bodies_directory,
        )
        last_ceiling_metric = _to_badged_metric(ins.atmosphere_ceiling_m)
        peri_alts.append(ins.periapsis_altitude_m.value)

        if ok:
            n_met += 1
        else:
            n_failed += 1
            failure_counts[cause] = failure_counts.get(cause, 0) + 1
            if culprit is not None and culprit in stage_id_to_idx:
                cidx = stage_id_to_idx[culprit]
                stage_culprit_counts[cidx] += 1
                stage_deficit_sum[cidx] += deficit
                if deficit > stage_deficit_max[cidx]:
                    stage_deficit_max[cidx] = deficit

        for sd in ins.stage_deficits:
            sidx = sd.stage_index
            stage_realized_sum[sidx] += sd.realized_delta_v_m_s
            stage_ideal_sum[sidx] += sd.ideal_delta_v_m_s
            stage_grav_sum[sidx] += sd.gravity_loss_m_s
            stage_drag_sum[sidx] += sd.drag_loss_m_s

        transfer_flag: bool | None = None
        if mission_goal.hohmann_transfer is not None:
            transfer_flag = ok if transfer_res is not None else False

        outcomes.append(
            SpaceMissionSampleOutcome(
                sample_index=i,
                success=ok,
                orbit_achieved=ins.orbit_achieved,
                transfer_achieved=transfer_flag,
                periapsis_altitude_m=ins.periapsis_altitude_m.value,
                apoapsis_altitude_m=None if ins.apoapsis_altitude_m is None else ins.apoapsis_altitude_m.value,
                eccentricity=ins.eccentricity.value,
                atmosphere_ceiling_m=ins.atmosphere_ceiling_m.value,
                failure_cause=cause,
                culprit_stage_id=culprit,
                estimated_dv_deficit_m_s=deficit,
                sampled_inputs={k: row_vals[k] for k in sampled_keys},
            )
        )

    stage_summaries = tuple(
        StageFailureSummary(
            stage_index=i,
            stage_id=st.id,
            culprit_count=stage_culprit_counts[i],
            mean_realized_dv_m_s=stage_realized_sum[i] / n,
            mean_ideal_dv_m_s=stage_ideal_sum[i] / n,
            mean_gravity_loss_m_s=stage_grav_sum[i] / n,
            mean_drag_loss_m_s=stage_drag_sum[i] / n,
            mean_deficit_when_culprit_m_s=(
                stage_deficit_sum[i] / stage_culprit_counts[i] if stage_culprit_counts[i] > 0 else 0.0
            ),
            max_deficit_when_culprit_m_s=stage_deficit_max[i],
        )
        for i, st in enumerate(vehicle.stages)
    )

    primary_culprit: str | None = None
    if n_failed > 0:
        best_stage = max(stage_summaries, key=lambda s: (s.culprit_count, s.mean_deficit_when_culprit_m_s))
        if best_stage.culprit_count > 0:
            primary_culprit = best_stage.stage_id

    p_succ = n_met / n
    ci_lo, ci_hi = wilson_ci(n_met, n)

    a_hash = _sha256({"planet": planet_model.body_id, "rows": [r.model_dump(mode="json") for r in rows]})
    req_hash = _sha256(
        {
            "mission_name": mission_name,
            "planet": planet_model.body_id,
            "vehicle_id": vehicle.id,
            "stages": [
                {
                    "id": s.id,
                    "dry_mass_kg": s.dry_mass_kg,
                    "propellant_mass_kg": s.propellant_mass_kg,
                    "exhaust_velocity_m_s": s.exhaust_velocity_m_s,
                    "peak_thrust_n": s.peak_thrust_n,
                }
                for s in vehicle.stages
            ],
            "goal": mission_goal.model_dump(mode="json"),
            "assumptions_hash": a_hash,
            "dt_s": dt_s,
            "n_samples": n,
            "seed": seed,
        }
    )

    labels = [SPACE_MISSION_VERDICT_LABEL, VERDICT_LABEL, CI_LABEL]
    for key in not_applied_keys:
        labels.append(f"미적용: 가정 '{key}'의 분포는 현재 행성/항력 설정에서 모델이 읽지 않아 흔들지 않았다")

    assert last_ceiling_metric is not None
    src_stat = f"kinetra_judge.space_mission.judge_space_mission({planet_model.body_id}, n={n}, seed={seed})"
    return SpaceMissionVerdict(
        mission_name=mission_name,
        planet=planet_model.body_id,
        vehicle_id=vehicle.id,
        request_hash=req_hash,
        assumptions_hash=a_hash,
        seed=seed,
        n_samples=n,
        n_met=n_met,
        n_failed=n_failed,
        p_success=p_succ,
        ci_low=ci_lo,
        ci_high=ci_hi,
        atmosphere_ceiling=last_ceiling_metric,
        periapsis_altitude_mean=BadgedMetric(value=sum(peri_alts) / n, unit="m", badge="sim", source=src_stat),
        periapsis_altitude_min=BadgedMetric(value=min(peri_alts), unit="m", badge="sim", source=src_stat),
        periapsis_altitude_max=BadgedMetric(value=max(peri_alts), unit="m", badge="sim", source=src_stat),
        failure_cause_counts=failure_counts,
        primary_culprit_stage_id=primary_culprit,
        stage_failure_summaries=stage_summaries,
        sampled=sampled_keys,
        sampled_values={k: drawn[k] for k in sampled_keys},
        not_applied=not_applied_keys,
        sample_outcomes=tuple(outcomes),
        labels=tuple(labels),
    )


__all__ = [
    "DRAG_SCALE_KEY",
    "ISP_SCALE_KEY",
    "MARS_SURFACE_DENSITY_KEY",
    "MASS_SCALE_KEY",
    "MIN_SPACE_VERDICT_SAMPLES",
    "PREVIEW_NOT_VERDICT_LABEL",
    "SPACE_APPLIED_KEYS",
    "SPACE_MISSION_VERDICT_LABEL",
    "SPACE_PREVIEW_HONESTY_LABEL",
    "SPACE_VERDICT_SCHEMA_VERSION",
    "THRUST_SCALE_KEY",
    "BadgedMetric",
    "HohmannMissionGoal",
    "SpaceMissionGoal",
    "SpaceMissionPreview",
    "SpaceMissionSampleOutcome",
    "SpaceMissionVerdict",
    "StageFailureSummary",
    "default_space_mission_assumptions",
    "judge_space_mission",
    "run_space_mission_preview",
]
