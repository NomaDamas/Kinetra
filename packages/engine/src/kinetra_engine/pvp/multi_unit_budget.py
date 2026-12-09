"""[CB-12] Multi-unit combat performance budget & real MuJoCo 4.0 benchmark harness (#341).

Measures real MuJoCo 4.0.0 multi-unit kinetic/structural combat scaling across unit formations
(2v2, 4v4, 8v8 abstract units) and concurrent kinetic projectile counts, enforces explicit
performance budgets (RTF, step latency, compile time, memory, pose-stream bandwidth), and
generates actionable graceful degradation recommendations and M-05 / `engine.md` Section 6.1
trigger alignment summaries.

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
- Strictly game-level abstract rigid-body vehicles/units (chassis + 4 wheels + welded armor plate
  + abstract launcher block) and kinetic sphere projectiles ONLY.
- NO explosives, NO propellant chemistry or combustion, NO warheads/fuzes, NO real-weapon guidance
  or auto-tracking, NO real-world weapon names or lethality/armor claims, and NO CAD/BOM export.
- Every report carries `GAME_PHYSICS_SAFETY_LABEL` ("게임 물리입니다. 실제 무기의 성능이 아닙니다")
  and `SIMPLIFIED_MODEL_LABEL` ("단순화 모델").

Design rules (G4 / V1 / V4 / V5 / `engine.md` H1–H5 & 6.1):
- **Zero hardcoded gravity or liquid density literals:** Planetary gravity and ground friction are
  loaded exclusively via `kinetra_core.load_body(planet)`.
- **Zero fabricated numbers:** Every step time, RTF, memory usage, contact count, and determinism
  hash comes from real native MuJoCo 4.0.0 execution (`mujoco.MjModel.from_xml_string` +
  `mujoco.mj_step`). Missing or under-measured configurations are marked `UNDETERMINED`
  (`판정 불가`), never extrapolated or guessed.
- **H1 PlatformTag & idle-load gating:** Every benchmark run captures the 8-component `PlatformTag`
  (`kinetra_engine.run.platform_tag`), host `HostLoadSnapshot` before/after execution, and explicit
  idle status (`load_1m < cores_logical`). Runs under host load are transparently labeled `estimate`
  (`[추정]`) instead of idle `sim` evidence.
- **Deterministic scaling & replay integrity (V4):** Deterministic MJCF scene generation from
  `(seed, planet, units_per_side, parts_per_unit, concurrent_projectiles, ...)` with SHA-256
  `qpos` checkpoint verification across repeats on the same `PlatformTag`.
- **M-05 & `engine.md` 6.1 integration:** Every scenario maps directly onto M-05
  `MultiBodyWorkloadBudget` / `evaluate_multibody_workload_budget` and classifies whether the
  workload fits `WEB_CORE`, `WEB_WITH_STREAMING`, or requires `GD_CONDITIONAL_TRACK` /
  `engine.md` D6 slow playback.
"""

from __future__ import annotations

import hashlib
import math
import os
import resource
import sys
import time
from collections.abc import Sequence
from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import BODY_IDS, MAX_TIMESTEP_S, PlatformTag, load_body
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.compiler.contact import CONTACT_PARAMETERS
from kinetra_engine.open_world_budget import (
    DEFAULT_BANDWIDTH_BUDGET_MBPS,
    DEFAULT_COMPILE_BUDGET_S,
    DEFAULT_POSE_RATE_HZ,
    DEFAULT_S1_BODY_THRESHOLD,
    DEFAULT_T1_MIN_BODIES,
    M05_D6_SLOW_PLAYBACK_LABEL,
    POSE_BYTES_PER_BODY,
    QUANTIZED_POSE_BYTES_PER_BODY,
    BudgetStatus,
    HostLoadSnapshot,
    MultiBodyBudgetVerdict,
    MultiBodyWorkloadBudget,
    ScopeOwner,
    estimate_pose_stream_mbps,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL, PLAY_PHYSICS_LABEL
from kinetra_engine.run.platform_tag import platform_tag

# ---------------------------------------------------------------------------
# Constants & mandatory labels (badge: 기본값; zero gravity/density literals)
# ---------------------------------------------------------------------------

CB12_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of CB-12 multi-unit combat performance budget reports."""

SIMPLIFIED_MODEL_LABEL: str = "단순화 모델"
"""Mandatory simplified-model disclosure (`docs/process/combat-safety-line.md` §2.1)."""

CB12_SCOPE_LABEL: str = (
    "단순화 모델: 다수 추상 유닛(차체·바퀴·결합 장갑판·추상 발사체) 운동에너지 충돌 성능 예산 측정. "
    "실제 무기 체계의 성능이나 전술 결과를 예측하지 않습니다"
)
"""Honest V1 + safety-line scope notice attached to every CB-12 report."""

CB12_HONESTY_LABEL: str = (
    "CB-12 다수 유닛 성능 예산: 모든 스텝 시간·실시간 배속(RTF)·메모리는 MuJoCo 4.0 네이티브 실측이며, "
    "H1 플랫폼 태그·호스트 부하(1분 load average/코어 수)·시드와 함께 기록한다. 미측정 구간은 추정하지 않고 판정 불가로 남긴다"
)
"""V1 honest measurement & load-gating notice."""

DEFAULT_PARTS_PER_UNIT: int = 6
"""Rigid bodies per canonical abstract combat unit: 1 chassis + 4 wheels + 1 welded armor plate (badge: 기본값)."""

DEFAULT_WELDS_PER_UNIT: int = 1
"""Breakable structural weld constraints per abstract combat unit (armor plate weld; badge: 기본값)."""

DEFAULT_UNIT_FORMATIONS: tuple[int, ...] = (2, 4, 8)
"""Canonical symmetric multi-unit team sizes: 2v2 (4 units), 4v4 (8 units), 8v8 (16 units) (badge: 기본값)."""

DEFAULT_PROJECTILE_COUNTS: tuple[int, ...] = (0, 8, 32)
"""Canonical concurrent active kinetic sphere projectile counts per formation (badge: 기본값)."""

DEFAULT_TIMESTEP_S: float = MAX_TIMESTEP_S
"""Default public physics timestep [s] (`kinetra_core.MAX_TIMESTEP_S` = 0.002 s; badge: 기본값)."""

DEFAULT_BENCHMARK_STEPS: int = 150
"""Default steps per multi-unit benchmark run (0.30 s simulated combat exchange at 0.002 s; badge: 기본값)."""

DEFAULT_REPEATS: int = 2
"""Default repeat count per scenario for median timing and bit-identical determinism check (badge: 기본값)."""

DEFAULT_PROJECTILE_SPEED_M_S: float = 35.0
"""Default abstract kinetic sphere launch speed [m/s] (below CB-02 cap, non-weapon; badge: 기본값)."""

DEFAULT_PROJECTILE_MASS_KG: float = 0.5
"""Default abstract kinetic sphere mass [kg] (matches CB-04b default; badge: 기본값)."""

DEFAULT_PROJECTILE_RADIUS_M: float = 0.035
"""Default abstract kinetic sphere radius [m] (badge: 기본값)."""

DEFAULT_TARGET_RTF: float = 1.0
"""Default real-time factor floor for interactive multi-unit play (`RTF >= 1.0`; badge: 기본값)."""

DEFAULT_MAX_STEP_MS: float = 2.0
"""Default per-step wall-time budget [ms] corresponding to 1.0x real-time at `dt = 0.002 s` (badge: 기본값)."""

DEFAULT_MAX_STEP_P95_MS: float = 3.0
"""Default p95 per-step wall-time budget [ms] allowing bounded jitter before degradation (badge: 기본값)."""

DEFAULT_MAX_MEMORY_MB: float = 256.0
"""Default per-match MuJoCo model + data + arena + RSS delta memory budget [MB] (badge: 기본값)."""

DEFAULT_MAX_TOTAL_BODIES: int = DEFAULT_S1_BODY_THRESHOLD
"""Default single-core MuJoCo interactive rigid-body cap aligned with M-05 / `engine.md` S1 (200 bodies; badge: 기본값)."""

DEFAULT_MAX_CONCURRENT_PROJECTILES: int = 64
"""Default concurrent active projectile cap per match before projectile pooling/throttling (badge: 기본값)."""

DEFAULT_POSE_STREAM_MBPS_BUDGET: float = DEFAULT_BANDWIDTH_BUDGET_MBPS
"""Default WebSocket pose-stream bandwidth budget [Mbit/s] aligned with M-05 (10.0 Mbit/s; badge: 기본값)."""

DEFAULT_UNIT_CHASSIS_MASS_KG: float = 24.0
"""Default abstract unit chassis mass [kg] (badge: 기본값)."""

DEFAULT_UNIT_WHEEL_MASS_KG: float = 1.5
"""Default abstract unit wheel mass [kg] (badge: 기본값)."""

DEFAULT_UNIT_ARMOR_MASS_KG: float = 6.0
"""Default abstract welded armor plate mass [kg] (badge: 기본값)."""

_CONTACT_PARAM_MAP: dict[str, str] = {p.name: p.value for p in CONTACT_PARAMETERS}
_DEFAULT_SOLREF: str = _CONTACT_PARAM_MAP["solref"]
_DEFAULT_SOLIMP: str = _CONTACT_PARAM_MAP["solimp"]
_DEFAULT_CONDIM: str = _CONTACT_PARAM_MAP["condim"]

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=400)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Sha256Hex = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Enums & configuration models
# ---------------------------------------------------------------------------


class DegradationAction(StrEnum):
    """Graceful degradation levers recommended when a multi-unit combat match breaches budget."""

    NONE = "none"
    """All metrics are within budget; run interactive real-time simulation at full fidelity."""

    CAP_CONCURRENT_PROJECTILES = "cap_concurrent_projectiles"
    """Cap concurrent live projectiles and recycle settled/out-of-bounds spheres."""

    QUANTIZE_AND_AOI_POSE_STREAM = "quantize_and_aoi_pose_stream"
    """Enable 16 B/body quantized pose stream, lower pose broadcast rate, or AOI partial frames."""

    ENABLE_SLEEP_AND_SIMPLIFY_COLLIDERS = "enable_sleep_and_simplify_colliders"
    """Enable MuJoCo island sleeping for stationary debris and merge non-breakable sub-geoms."""

    REDUCE_UNIT_COMPLEXITY_OR_COUNT = "reduce_unit_complexity_or_count"
    """Limit concurrent units per match or reduce rigid bodies per unit below the single-core ceiling."""

    SLOW_PLAYBACK_WITH_RTF_DISPLAY = "slow_playback_with_rtf_display"
    """Apply `engine.md` 4.2 D6: replay authoritative core trajectory at < 1.0x with explicit RTF badge."""

    DEFER_TO_GD_TRACK_WHEN_ELIGIBLE = "defer_to_gd_track_when_eligible"
    """Workload crosses M-05 / `engine.md` 6.1 T1 multi-body threshold; eligible for GD track only after P1/P2/T1 pass."""


class MultiUnitScenarioSpec(_Strict):
    """Deterministic specification for one multi-unit kinetic combat benchmark scenario."""

    scenario_id: _Id
    units_per_side: _PositiveInt
    concurrent_projectiles: _NonNegativeInt = 0
    parts_per_unit: _PositiveInt = DEFAULT_PARTS_PER_UNIT
    welds_per_unit: _NonNegativeInt = DEFAULT_WELDS_PER_UNIT
    planet: _Id = "earth"
    timestep_s: _Positive = DEFAULT_TIMESTEP_S
    substeps_per_tick: _PositiveInt = 1
    steps_target: _PositiveInt = DEFAULT_BENCHMARK_STEPS
    wall_cap_s: _Positive = 20.0
    integrator: Literal["Euler", "implicitfast", "RK4"] = "Euler"
    seed: _Seed = 0
    repeats: _PositiveInt = DEFAULT_REPEATS
    hash_every_steps: _PositiveInt = 25
    projectile_speed_m_s: _NonNegative = DEFAULT_PROJECTILE_SPEED_M_S
    enable_sleep: bool = False
    release_welds_mid_match: bool = True

    @model_validator(mode="after")
    def _validate_scenario(self) -> "MultiUnitScenarioSpec":
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        if self.parts_per_unit < 2:
            raise ValueError("parts_per_unit must be >= 2 (at least chassis + 1 attached component)")
        if self.welds_per_unit > self.parts_per_unit - 1:
            raise ValueError(
                f"welds_per_unit ({self.welds_per_unit}) cannot exceed parts_per_unit - 1 ({self.parts_per_unit - 1})"
            )
        return self

    @property
    def formation_label(self) -> str:
        return f"{self.units_per_side}v{self.units_per_side}"

    @property
    def total_units(self) -> int:
        return 2 * self.units_per_side

    @property
    def expected_unit_bodies(self) -> int:
        return self.total_units * self.parts_per_unit

    @property
    def expected_total_dynamic_bodies(self) -> int:
        return self.expected_unit_bodies + self.concurrent_projectiles

    @property
    def expected_total_welds(self) -> int:
        return self.total_units * self.welds_per_unit


class MultiUnitCombatBudget(_Strict):
    """Explicit performance budget & enforcement thresholds for S4 multi-unit combat (CB-12).

    Default values (`기본값`) align with M-05 (`open_world_budget.py`) and `docs/decisions/engine.md`.
    """

    budget_id: _Id = "cb12_default_budget"
    target_rtf: _Positive = DEFAULT_TARGET_RTF
    max_step_mean_ms: _Positive = DEFAULT_MAX_STEP_MS
    max_step_p95_ms: _Positive = DEFAULT_MAX_STEP_P95_MS
    max_compile_s: _Positive = DEFAULT_COMPILE_BUDGET_S
    max_memory_mb: _Positive = DEFAULT_MAX_MEMORY_MB
    max_bandwidth_mbps: _Positive = DEFAULT_POSE_STREAM_MBPS_BUDGET
    pose_rate_hz: _Positive = DEFAULT_POSE_RATE_HZ
    max_total_bodies: _PositiveInt = DEFAULT_MAX_TOTAL_BODIES
    max_concurrent_projectiles: _PositiveInt = DEFAULT_MAX_CONCURRENT_PROJECTILES
    use_quantized_poses: bool = False
    require_idle_for_pass: bool = False

    @model_validator(mode="after")
    def _validate_budget(self) -> "MultiUnitCombatBudget":
        if self.max_step_p95_ms < self.max_step_mean_ms:
            raise ValueError(
                f"max_step_p95_ms ({self.max_step_p95_ms}) must be >= max_step_mean_ms ({self.max_step_mean_ms})"
            )
        return self

    def to_m05_workload(self, scenario: MultiUnitScenarioSpec) -> MultiBodyWorkloadBudget:
        """Project a CB-12 scenario onto M-05's `MultiBodyWorkloadBudget` schema."""
        return MultiBodyWorkloadBudget(
            workload_id=scenario.scenario_id,
            n_rigid_bodies=scenario.expected_unit_bodies,
            n_projectiles=scenario.concurrent_projectiles,
            n_welds=scenario.expected_total_welds,
            target_rtf=self.target_rtf,
            max_compile_s=self.max_compile_s,
            max_bandwidth_mbps=self.max_bandwidth_mbps,
            pose_rate_hz=self.pose_rate_hz,
        )

    def evaluate_scenario(self, measurement: "MultiUnitMeasurement") -> "MultiUnitBudgetEvaluation":
        """Evaluate a measured MuJoCo multi-unit scenario against this budget."""
        return evaluate_multi_unit_budget(self, measurement)


# ---------------------------------------------------------------------------
# Measurement & evaluation models
# ---------------------------------------------------------------------------


class MultiUnitMemoryMetrics(_Strict):
    """Exact native MuJoCo memory footprint & process RSS metrics for one run."""

    model_buffer_bytes: _NonNegativeInt
    """Compiled `MjModel.nbuffer` size in bytes."""

    data_buffer_bytes: _NonNegativeInt
    """`MjData.nbuffer` size in bytes."""

    data_arena_allocated_bytes: _NonNegativeInt
    """`MjData.narena` pre-allocated arena bytes."""

    data_arena_peak_used_bytes: _NonNegativeInt
    """Peak `MjData.maxuse_arena` bytes actually touched during stepping."""

    data_stack_peak_used_bytes: _NonNegativeInt
    """Peak `MjData.maxuse_stack` bytes actually touched during stepping."""

    mujoco_active_mb: _NonNegative
    """`(model.nbuffer + data.nbuffer + data.maxuse_arena) / 1024^2` [MiB]."""

    process_rss_before_mb: _NonNegative
    """Process resident set size before compiling the scene [MiB]."""

    process_rss_after_mb: _NonNegative
    """Process resident set size after stepping the scene [MiB]."""

    process_rss_delta_mb: _NonNegative
    """Non-negative process RSS growth observed during this run [MiB]."""

    process_peak_rss_mb: _NonNegative
    """Process high-water mark (`VmHWM` or `ru_maxrss`) [MiB]."""


class MultiUnitRunSample(_Strict):
    """Single measured native MuJoCo 4.0 run of a `MultiUnitScenarioSpec`."""

    repeat_index: _NonNegativeInt
    units_per_side: _PositiveInt
    total_units: _PositiveInt
    unit_bodies: _PositiveInt
    concurrent_projectiles: _NonNegativeInt
    total_dynamic_bodies: _PositiveInt
    total_geoms: _PositiveInt
    total_welds: _NonNegativeInt
    welds_released: _NonNegativeInt
    nv: _PositiveInt
    steps_completed: _NonNegativeInt
    steps_target: _PositiveInt
    capped_by_wall: bool
    sim_s: _NonNegative
    wall_s: _Positive
    cpu_s: _NonNegative
    rtf_wall: _NonNegative
    rtf_cpu: _NonNegative
    compile_s: _NonNegative
    step_mean_ms: _NonNegative
    step_p50_ms: _NonNegative
    step_p95_ms: _NonNegative
    step_max_ms: _NonNegative
    ncon_mean: _NonNegative
    ncon_max: _NonNegativeInt
    ncon_final: _NonNegativeInt
    memory: MultiUnitMemoryMetrics
    finite: bool
    warnings_count: _NonNegativeInt
    final_qpos_hash: _Sha256Hex
    checkpoint_hashes: tuple[_Sha256Hex, ...]


class MultiUnitMeasurement(_Strict):
    """Aggregated real MuJoCo 4.0 measurement for one multi-unit combat scenario."""

    scenario: MultiUnitScenarioSpec
    engine_name: Literal["mujoco"] = "mujoco"
    engine_version: _NonEmpty
    measured_at_utc: _NonEmpty
    platform: PlatformTag
    host_load_before: HostLoadSnapshot
    host_load_after: HostLoadSnapshot
    runs: tuple[MultiUnitRunSample, ...]
    rtf_wall_median: _NonNegative
    rtf_wall_min: _NonNegative
    rtf_wall_max: _NonNegative
    rtf_cpu_median: _NonNegative
    compile_s_median: _NonNegative
    step_mean_ms_median: _NonNegative
    step_p95_ms_median: _NonNegative
    step_max_ms_max: _NonNegative
    mujoco_active_mb_max: _NonNegative
    process_rss_delta_mb_max: _NonNegative
    ncon_max: _NonNegativeInt
    deterministic_match: bool
    all_finite: bool
    is_idle_measurement: bool
    source_badge: Literal["sim", "estimate"]
    evidence_note: _NonEmpty

    @model_validator(mode="after")
    def _validate_measurement(self) -> "MultiUnitMeasurement":
        if not self.runs:
            raise ValueError("MultiUnitMeasurement must include at least one run sample")
        return self


class DegradationRecommendation(_Strict):
    """Concrete, actionable graceful-degradation recommendation for a scenario."""

    action: DegradationAction
    priority: Literal["none", "medium", "high", "critical"]
    trigger_metric: _NonEmpty
    rationale: _NonEmpty


class MultiUnitBudgetEvaluation(_Strict):
    """Full budget verdict, M-05 projection, and graceful-degradation plan for one scenario."""

    scenario_id: _Id
    formation_label: _NonEmpty
    total_units: _PositiveInt
    concurrent_projectiles: _NonNegativeInt
    total_dynamic_bodies: _PositiveInt
    estimated_bandwidth_mbps: _NonNegative
    rtf_status: BudgetStatus
    step_time_status: BudgetStatus
    compile_status: BudgetStatus
    memory_status: BudgetStatus
    bandwidth_status: BudgetStatus
    body_cap_status: BudgetStatus
    projectile_cap_status: BudgetStatus
    overall_status: BudgetStatus
    recommended_owner: ScopeOwner
    m05_verdict: MultiBodyBudgetVerdict
    degradation_recommendations: tuple[DegradationRecommendation, ...]
    d6_fallback_required: bool
    notes: tuple[_NonEmpty, ...]


class ScalingSummary(_Strict):
    """Observed empirical scaling summary across measured multi-unit scenarios (zero fabrication)."""

    scenario_count: _PositiveInt
    min_bodies_measured: _PositiveInt
    max_bodies_measured: _PositiveInt
    max_realtime_bodies_observed: _NonNegativeInt
    """Largest dynamic-body count among measured scenarios that achieved `rtf_wall_median >= target_rtf` (0 if none)."""

    max_realtime_formation_observed: str | None = None
    """Formation label (e.g. '4v4') of the largest real-time passing scenario, or None if none passed."""

    min_rtf_observed: _NonNegative
    max_rtf_observed: _NonNegative
    step_ms_per_body_range: tuple[_NonNegative, _NonNegative]
    """Empirical `(min, max)` of `step_mean_ms_median / total_dynamic_bodies` across measured scenarios."""

    mujoco_kb_per_body_range: tuple[_NonNegative, _NonNegative]
    """Empirical `(min, max)` of `(mujoco_active_mb * 1024) / total_dynamic_bodies` across measured scenarios."""

    projectile_rtf_overhead_notes: tuple[_NonEmpty, ...]
    """Observed RTF deltas as concurrent projectiles increase within each unit formation."""

    engine_md_t1_alignment_note: _NonEmpty
    """Honest statement mapping observed multi-unit body counts to M-05 / `engine.md` 6.1 T1 (1,000 bodies)."""


class MultiUnitBenchmarkReport(_Strict):
    """Top-level CB-12 multi-unit combat performance budget benchmark report."""

    schema_version: Literal[1] = CB12_SCHEMA_VERSION
    issue: Literal["CB-12 #341"] = "CB-12 #341"
    generated_at_utc: _NonEmpty
    safety_label: _NonEmpty = GAME_PHYSICS_SAFETY_LABEL
    play_physics_label: _NonEmpty = PLAY_PHYSICS_LABEL
    simplified_model_label: _NonEmpty = SIMPLIFIED_MODEL_LABEL
    scope_label: _NonEmpty = CB12_SCOPE_LABEL
    honesty_label: _NonEmpty = CB12_HONESTY_LABEL
    d6_fallback_label: _NonEmpty = M05_D6_SLOW_PLAYBACK_LABEL
    reference_platform: PlatformTag
    budget: MultiUnitCombatBudget
    measurements: tuple[MultiUnitMeasurement, ...]
    evaluations: tuple[MultiUnitBudgetEvaluation, ...]
    scaling: ScalingSummary
    total_wall_time_s: _NonNegative
    all_deterministic: bool
    all_finite: bool
    all_idle: bool

    @model_validator(mode="after")
    def _validate_report(self) -> "MultiUnitBenchmarkReport":
        if not self.measurements:
            raise ValueError("MultiUnitBenchmarkReport must contain at least one measurement")
        if len(self.measurements) != len(self.evaluations):
            raise ValueError("measurements and evaluations must have the same length")
        return self


# ---------------------------------------------------------------------------
# Memory & statistical helpers
# ---------------------------------------------------------------------------


def _median(values: Sequence[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    mid = n // 2
    if n % 2 == 1:
        return float(ordered[mid])
    return 0.5 * float(ordered[mid - 1] + ordered[mid])


def _percentile(values: Sequence[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    pos = (len(ordered) - 1) * q
    lo = int(math.floor(pos))
    hi = min(len(ordered) - 1, lo + 1)
    frac = pos - lo
    return float(ordered[lo] * (1.0 - frac) + ordered[hi] * frac)


def _read_process_rss_mb() -> tuple[float, float]:
    """Return `(current_rss_mib, peak_rss_mib)` from `/proc/self/status` on Linux or `ru_maxrss` fallback."""
    status_path = Path("/proc/self/status")
    current_kb: float | None = None
    peak_kb: float | None = None
    if status_path.is_file():
        try:
            for line in status_path.read_text(encoding="utf-8", errors="replace").splitlines():
                if line.startswith("VmRSS:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        current_kb = float(parts[1])
                elif line.startswith("VmHWM:"):
                    parts = line.split()
                    if len(parts) >= 2:
                        peak_kb = float(parts[1])
        except OSError:
            pass

    usage_rss = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    # Linux reports ru_maxrss in KiB; macOS reports bytes.
    fallback_peak_mib = usage_rss / (1024.0 * 1024.0) if sys.platform == "darwin" else usage_rss / 1024.0
    peak_mib = (peak_kb / 1024.0) if peak_kb is not None else fallback_peak_mib
    current_mib = (current_kb / 1024.0) if current_kb is not None else peak_mib
    return max(0.0, current_mib), max(0.0, peak_mib)


# ---------------------------------------------------------------------------
# Deterministic MJCF builder (planet gravity & friction via load_body)
# ---------------------------------------------------------------------------


def _unit_xml(
    *,
    unit_name: str,
    faction: Literal["a", "b"],
    cx: float,
    cy: float,
    cz: float,
    facing_sign: float,
    parts_per_unit: int,
    welds_per_unit: int,
    friction_slide: float,
    rng: np.random.Generator,
) -> tuple[str, str, int, int]:
    """Build MJCF XML for one abstract kinetic combat unit (chassis + wheels + welded armor plate(s)).

    Returns `(body_xml, equality_xml, body_count, weld_count)`.
    """
    jitter_x = float(rng.uniform(-0.15, 0.15))
    jitter_y = float(rng.uniform(-0.15, 0.15))
    x0 = cx + jitter_x
    y0 = cy + jitter_y
    z0 = cz

    color = "0.22 0.45 0.78 1" if faction == "a" else "0.78 0.30 0.22 1"
    wheel_color = "0.18 0.18 0.20 1"
    armor_color = "0.52 0.56 0.62 1"

    wheel_offsets = (
        (0.55, 0.48, -0.18),
        (0.55, -0.48, -0.18),
        (-0.55, 0.48, -0.18),
        (-0.55, -0.48, -0.18),
    )

    # Number of extra welded plates/modules beyond chassis + wheels.
    n_wheels = min(4, max(0, parts_per_unit - 1 - welds_per_unit))
    n_plates = max(0, parts_per_unit - 1 - n_wheels)

    # Child wheel bodies attached via hinge joints inside the chassis body
    wheel_blocks: list[str] = []
    for wi in range(n_wheels):
        wx, wy, wz = wheel_offsets[wi % len(wheel_offsets)]
        wheel_blocks.append(
            f'      <body name="{unit_name}_w{wi}" pos="{wx:.4f} {wy:.4f} {wz:.4f}">\n'
            f'        <joint name="{unit_name}_wj{wi}" type="hinge" axis="0 1 0" damping="0.15"/>\n'
            f'        <geom name="{unit_name}_wg{wi}" type="cylinder" size="0.22 0.08" '
            f'quat="0.70710678 0.70710678 0 0" mass="{DEFAULT_UNIT_WHEEL_MASS_KG:.3f}" '
            f'friction="{friction_slide:.6f} 0.005 0.0001" condim="{_DEFAULT_CONDIM}" '
            f'solref="{_DEFAULT_SOLREF}" solimp="{_DEFAULT_SOLIMP}" rgba="{wheel_color}"/>\n'
            f"      </body>"
        )

    wheel_xml = "\n".join(wheel_blocks)
    chassis_xml = (
        f'    <body name="{unit_name}_chassis" pos="{x0:.4f} {y0:.4f} {z0:.4f}">\n'
        f'      <freejoint name="{unit_name}_free"/>\n'
        f'      <geom name="{unit_name}_hull" type="box" size="0.75 0.42 0.20" '
        f'mass="{DEFAULT_UNIT_CHASSIS_MASS_KG:.3f}" '
        f'friction="{friction_slide:.6f} 0.005 0.0001" condim="{_DEFAULT_CONDIM}" '
        f'solref="{_DEFAULT_SOLREF}" solimp="{_DEFAULT_SOLIMP}" rgba="{color}"/>\n'
        f'      <geom name="{unit_name}_launcher_stub" type="cylinder" '
        f'pos="{0.35 * facing_sign:.4f} 0.0 0.28" quat="0.70710678 0 0.70710678 0" '
        f'size="0.05 0.25" mass="2.0" rgba="0.32 0.34 0.38 1"/>\n'
        f"{wheel_xml}\n"
        f"    </body>"
    )

    # Free armor plate bodies welded onto the chassis front/sides so welds can release cleanly
    plate_blocks: list[str] = []
    weld_blocks: list[str] = []
    weld_count = 0
    for pi in range(n_plates):
        rel_x = (0.82 + 0.06 * pi) * facing_sign
        rel_z = 0.04 + 0.05 * pi
        px = x0 + rel_x
        py = y0
        pz = z0 + rel_z
        plate_name = f"{unit_name}_plate{pi}"
        plate_blocks.append(
            f'    <body name="{plate_name}" pos="{px:.4f} {py:.4f} {pz:.4f}">\n'
            f'      <freejoint name="{plate_name}_free"/>\n'
            f'      <geom name="{plate_name}_geom" type="box" size="0.025 0.40 0.22" '
            f'mass="{DEFAULT_UNIT_ARMOR_MASS_KG:.3f}" '
            f'friction="{friction_slide:.6f} 0.005 0.0001" condim="{_DEFAULT_CONDIM}" '
            f'solref="{_DEFAULT_SOLREF}" solimp="{_DEFAULT_SOLIMP}" rgba="{armor_color}"/>\n'
            f"    </body>"
        )
        if weld_count < welds_per_unit:
            weld_blocks.append(
                f'    <weld name="{unit_name}_weld{pi}" body1="{unit_name}_chassis" '
                f'body2="{plate_name}" relpose="{rel_x:.4f} 0.0 {rel_z:.4f} 1 0 0 0" '
                f'solref="0.005 1" solimp="0.95 0.99 0.001"/>'
            )
            weld_count += 1

    body_xml = "\n".join([chassis_xml, *plate_blocks])
    eq_xml = "\n".join(weld_blocks)
    body_count = 1 + n_wheels + n_plates
    return body_xml, eq_xml, body_count, weld_count


def build_multi_unit_mjcf(
    spec: MultiUnitScenarioSpec,
) -> tuple[str, int, int, int, list[tuple[str, float, float, float]]]:
    """Build deterministic MJCF XML for a symmetric multi-unit kinetic combat exchange.

    Planet gravity and ground friction are loaded strictly from `kinetra_core.load_body(spec.planet)`.

    Returns:
        `(xml, unit_bodies, projectile_bodies, total_welds, projectile_initial_velocities)`
        where each velocity tuple is `(freejoint_name, vx, vy, vz)`.
    """
    planet_body = load_body(spec.planet)
    gravity_z = -float(planet_body.gravity.value)
    ground_mu = float(planet_body.ground_friction.value.value)

    rng = np.random.default_rng(spec.seed)
    body_parts: list[str] = []
    weld_parts: list[str] = []
    unit_bodies = 0
    total_welds = 0

    # Arrange two opposing formations along X = -lane_x and X = +lane_x with rows/columns along Y/X
    cols = max(1, math.ceil(math.sqrt(spec.units_per_side)))
    spacing_x = 3.2
    spacing_y = 2.8
    lane_offset_x = 6.5

    unit_positions: list[tuple[Literal["a", "b"], float, float, float]] = []
    for side_idx, faction in enumerate(("a", "b")):
        facing_sign = 1.0 if faction == "a" else -1.0
        base_x = -lane_offset_x if faction == "a" else lane_offset_x
        for u in range(spec.units_per_side):
            row, col = divmod(u, cols)
            ux = base_x - facing_sign * (row * spacing_x)
            uy = (col - 0.5 * (min(cols, spec.units_per_side) - 1)) * spacing_y
            uz = 0.44
            u_body_xml, u_eq_xml, b_cnt, w_cnt = _unit_xml(
                unit_name=f"f{faction}_u{u}",
                faction=faction,
                cx=ux,
                cy=uy,
                cz=uz,
                facing_sign=facing_sign,
                parts_per_unit=spec.parts_per_unit,
                welds_per_unit=spec.welds_per_unit,
                friction_slide=ground_mu,
                rng=rng,
            )
            body_parts.append(u_body_xml)
            if u_eq_xml:
                weld_parts.append(u_eq_xml)
            unit_bodies += b_cnt
            total_welds += w_cnt
            unit_positions.append((faction, ux, uy, uz))

    # Concurrent kinetic sphere projectiles fired from alternating factions across the arena
    proj_vels: list[tuple[str, float, float, float]] = []
    for p_idx in range(spec.concurrent_projectiles):
        shooter_faction, sx, sy, sz = unit_positions[p_idx % len(unit_positions)]
        facing_sign = 1.0 if shooter_faction == "a" else -1.0
        # Spread initial flight positions along the arena lane so projectiles interact over the run
        wave = p_idx // max(1, len(unit_positions))
        px = sx + facing_sign * (1.2 + 0.65 * wave + float(rng.uniform(0.0, 0.4)))
        py = sy + float(rng.uniform(-0.25, 0.25))
        pz = sz + 0.35 + 0.08 * (wave % 4)
        jname = f"proj_{p_idx}_free"
        body_parts.append(
            f'    <body name="proj_{p_idx}" pos="{px:.4f} {py:.4f} {pz:.4f}">\n'
            f'      <freejoint name="{jname}"/>\n'
            f'      <geom name="proj_{p_idx}_geom" type="sphere" size="{DEFAULT_PROJECTILE_RADIUS_M:.4f}" '
            f'mass="{DEFAULT_PROJECTILE_MASS_KG:.4f}" '
            f'friction="{ground_mu:.6f} 0.005 0.0001" condim="{_DEFAULT_CONDIM}" '
            f'solref="{_DEFAULT_SOLREF}" solimp="{_DEFAULT_SOLIMP}" rgba="0.92 0.78 0.18 1"/>\n'
            f"    </body>"
        )
        vx = facing_sign * spec.projectile_speed_m_s
        vy = float(rng.uniform(-1.0, 1.0))
        vz = float(rng.uniform(0.5, 2.5))
        proj_vels.append((jname, vx, vy, vz))

    # Arena perimeter low boundary walls to keep rebounding units & projectiles in play
    arena_half_x = lane_offset_x + max(1, math.ceil(spec.units_per_side / cols)) * spacing_x + 8.0
    arena_half_y = max(8.0, cols * spacing_y * 0.5 + 6.0)
    wall_geoms = (
        f'    <geom name="arena_wall_px" type="box" pos="{arena_half_x:.2f} 0 1.0" '
        f'size="0.25 {arena_half_y:.2f} 1.0" rgba="0.45 0.45 0.48 0.35"/>\n'
        f'    <geom name="arena_wall_nx" type="box" pos="{-arena_half_x:.2f} 0 1.0" '
        f'size="0.25 {arena_half_y:.2f} 1.0" rgba="0.45 0.45 0.48 0.35"/>\n'
        f'    <geom name="arena_wall_py" type="box" pos="0 {arena_half_y:.2f} 1.0" '
        f'size="{arena_half_x:.2f} 0.25 1.0" rgba="0.45 0.45 0.48 0.35"/>\n'
        f'    <geom name="arena_wall_ny" type="box" pos="0 {-arena_half_y:.2f} 1.0" '
        f'size="{arena_half_x:.2f} 0.25 1.0" rgba="0.45 0.45 0.48 0.35"/>'
    )

    internal_dt = spec.timestep_s / float(spec.substeps_per_tick)
    sleep_flag = '<flag sleep="enable"/>' if spec.enable_sleep else ""
    body_block = "\n".join(body_parts)
    eq_block = "\n".join(weld_parts)

    xml = (
        "<mujoco>\n"
        f'  <option timestep="{internal_dt:.8f}" integrator="{spec.integrator}" '
        f'gravity="0 0 {gravity_z:.8f}">{sleep_flag}</option>\n'
        '  <size memory="256M"/>\n'
        "  <worldbody>\n"
        f'    <geom name="ground" type="plane" size="0 0 0.1" '
        f'friction="{ground_mu:.6f} 0.005 0.0001" condim="{_DEFAULT_CONDIM}" '
        f'solref="{_DEFAULT_SOLREF}" solimp="{_DEFAULT_SOLIMP}"/>\n'
        f"{wall_geoms}\n"
        f"{body_block}\n"
        "  </worldbody>\n"
        f"  <equality>\n{eq_block}\n  </equality>\n"
        "</mujoco>\n"
    )
    return xml, unit_bodies, spec.concurrent_projectiles, total_welds, proj_vels


# ---------------------------------------------------------------------------
# Native MuJoCo 4.0 benchmark runner
# ---------------------------------------------------------------------------


def _run_once_multi_unit(
    xml: str,
    spec: MultiUnitScenarioSpec,
    *,
    repeat_index: int,
    unit_bodies: int,
    projectile_bodies: int,
    total_welds: int,
    proj_vels: Sequence[tuple[str, float, float, float]],
) -> tuple[MultiUnitRunSample, mujoco.MjModel]:
    """Compile and execute one native MuJoCo 4.0 multi-unit combat benchmark run."""
    rss_before_mb, _ = _read_process_rss_mb()

    t_compile_0 = time.perf_counter()
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    compile_s = max(time.perf_counter() - t_compile_0, 0.0)

    # Apply deterministic initial forward velocity to units and launched kinetic spheres
    for faction in ("a", "b"):
        vx_unit = 4.0 if faction == "a" else -4.0
        for u in range(spec.units_per_side):
            jid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, f"f{faction}_u{u}_free")
            if jid >= 0:
                dof_adr = int(model.jnt_dofadr[jid])
                data.qvel[dof_adr] = vx_unit

    for jname, vx, vy, vz in proj_vels:
        jid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_JOINT, jname)
        if jid >= 0:
            dof_adr = int(model.jnt_dofadr[jid])
            data.qvel[dof_adr] = vx
            data.qvel[dof_adr + 1] = vy
            data.qvel[dof_adr + 2] = vz

    # Schedule deterministic mid-match weld releases to exercise structural detachment cost
    release_schedule: dict[int, list[int]] = {}
    if spec.release_welds_mid_match and total_welds > 0 and model.neq > 0:
        n_to_release = max(1, min(model.neq, total_welds // 2))
        start_step = max(1, spec.steps_target // 4)
        end_step = max(start_step + 1, (spec.steps_target * 3) // 4)
        span = max(1, end_step - start_step)
        for idx in range(n_to_release):
            step_at = start_step + (idx * span) // max(1, n_to_release)
            release_schedule.setdefault(step_at, []).append(idx)

    hasher = hashlib.sha256()
    checkpoints: list[str] = []
    step_times_ms: list[float] = []
    ncon_sum = 0
    ncon_max = 0
    welds_released = 0
    steps_done = 0
    capped = False

    t_wall_0 = time.perf_counter()
    t_cpu_0 = time.process_time()

    for step in range(1, spec.steps_target + 1):
        if step in release_schedule:
            for eq_idx in release_schedule[step]:
                data.eq_active[eq_idx] = 0
                welds_released += 1

        t_s0 = time.perf_counter()
        for _ in range(spec.substeps_per_tick):
            mujoco.mj_step(model, data)
        step_ms = (time.perf_counter() - t_s0) * 1000.0
        step_times_ms.append(step_ms)

        steps_done = step
        ncon_cur = int(data.ncon)
        ncon_sum += ncon_cur
        if ncon_cur > ncon_max:
            ncon_max = ncon_cur

        if step % spec.hash_every_steps == 0:
            hasher.update(np.ascontiguousarray(data.qpos, dtype=np.float64).tobytes())
            checkpoints.append(hasher.hexdigest())

        if (time.perf_counter() - t_wall_0) >= spec.wall_cap_s:
            capped = step < spec.steps_target
            break

    wall_s = max(time.perf_counter() - t_wall_0, 1e-9)
    cpu_s = max(time.process_time() - t_cpu_0, 0.0)
    sim_s = steps_done * spec.timestep_s

    hasher.update(np.ascontiguousarray(data.qpos, dtype=np.float64).tobytes())
    final_hash = hasher.hexdigest()

    finite = bool(np.all(np.isfinite(data.qpos)) and np.all(np.isfinite(data.qvel)))
    warnings_count = int(sum(int(data.warning[i].number) for i in range(len(data.warning))))

    rss_after_mb, peak_rss_mb = _read_process_rss_mb()
    model_buf = int(model.nbuffer)
    data_buf = int(data.nbuffer)
    arena_alloc = int(data.narena)
    arena_peak = int(data.maxuse_arena)
    stack_peak = int(data.maxuse_stack)
    mujoco_active_mb = (model_buf + data_buf + arena_peak) / (1024.0 * 1024.0)

    memory = MultiUnitMemoryMetrics(
        model_buffer_bytes=model_buf,
        data_buffer_bytes=data_buf,
        data_arena_allocated_bytes=arena_alloc,
        data_arena_peak_used_bytes=arena_peak,
        data_stack_peak_used_bytes=stack_peak,
        mujoco_active_mb=round(mujoco_active_mb, 4),
        process_rss_before_mb=round(rss_before_mb, 3),
        process_rss_after_mb=round(rss_after_mb, 3),
        process_rss_delta_mb=round(max(0.0, rss_after_mb - rss_before_mb), 3),
        process_peak_rss_mb=round(peak_rss_mb, 3),
    )

    step_mean_ms = sum(step_times_ms) / len(step_times_ms) if step_times_ms else 0.0
    step_p50_ms = _median(step_times_ms) if step_times_ms else 0.0
    step_p95_ms = _percentile(step_times_ms, 0.95) if step_times_ms else 0.0
    step_max_ms = max(step_times_ms) if step_times_ms else 0.0
    ncon_mean = ncon_sum / steps_done if steps_done > 0 else 0.0

    sample = MultiUnitRunSample(
        repeat_index=repeat_index,
        units_per_side=spec.units_per_side,
        total_units=spec.total_units,
        unit_bodies=unit_bodies,
        concurrent_projectiles=projectile_bodies,
        total_dynamic_bodies=unit_bodies + projectile_bodies,
        total_geoms=int(model.ngeom),
        total_welds=total_welds,
        welds_released=welds_released,
        nv=max(1, int(model.nv)),
        steps_completed=steps_done,
        steps_target=spec.steps_target,
        capped_by_wall=capped,
        sim_s=round(sim_s, 6),
        wall_s=round(wall_s, 6),
        cpu_s=round(cpu_s, 6),
        rtf_wall=round(sim_s / wall_s, 6),
        rtf_cpu=round(sim_s / cpu_s, 6) if cpu_s > 0 else 0.0,
        compile_s=round(compile_s, 6),
        step_mean_ms=round(step_mean_ms, 5),
        step_p50_ms=round(step_p50_ms, 5),
        step_p95_ms=round(step_p95_ms, 5),
        step_max_ms=round(step_max_ms, 5),
        ncon_mean=round(ncon_mean, 3),
        ncon_max=ncon_max,
        ncon_final=int(data.ncon),
        memory=memory,
        finite=finite,
        warnings_count=warnings_count,
        final_qpos_hash=final_hash,
        checkpoint_hashes=tuple(checkpoints),
    )
    return sample, model


def _runs_match(runs: Sequence[MultiUnitRunSample]) -> bool:
    if len(runs) <= 1:
        return True
    first = runs[0]
    for other in runs[1:]:
        common = min(len(first.checkpoint_hashes), len(other.checkpoint_hashes))
        if first.checkpoint_hashes[:common] != other.checkpoint_hashes[:common]:
            return False
        if first.steps_completed == other.steps_completed and first.final_qpos_hash != other.final_qpos_hash:
            return False
    return True


def run_multi_unit_scenario(spec: MultiUnitScenarioSpec) -> MultiUnitMeasurement:
    """Run one deterministic MuJoCo 4.0 multi-unit combat scenario with H1 `PlatformTag`."""
    xml, unit_bodies, proj_bodies, total_welds, proj_vels = build_multi_unit_mjcf(spec)
    load_before = HostLoadSnapshot.capture()

    samples: list[MultiUnitRunSample] = []
    last_model: mujoco.MjModel | None = None
    for idx in range(spec.repeats):
        sample, last_model = _run_once_multi_unit(
            xml,
            spec,
            repeat_index=idx,
            unit_bodies=unit_bodies,
            projectile_bodies=proj_bodies,
            total_welds=total_welds,
            proj_vels=proj_vels,
        )
        samples.append(sample)

    load_after = HostLoadSnapshot.capture()
    assert last_model is not None
    tag = platform_tag(last_model, substeps_per_tick=spec.substeps_per_tick)

    rtf_walls = [s.rtf_wall for s in samples]
    rtf_cpus = [s.rtf_cpu for s in samples]
    compiles = [s.compile_s for s in samples]
    step_means = [s.step_mean_ms for s in samples]
    step_p95s = [s.step_p95_ms for s in samples]
    step_maxes = [s.step_max_ms for s in samples]
    active_mbs = [s.memory.mujoco_active_mb for s in samples]
    rss_deltas = [s.memory.process_rss_delta_mb for s in samples]

    det_ok = _runs_match(samples)
    all_finite = all(s.finite for s in samples)
    is_idle = load_before.is_idle and load_after.is_idle
    badge: Literal["sim", "estimate"] = "sim" if is_idle else "estimate"
    idle_str = "한가한 머신(load_1m < cores)" if is_idle else "부하 아래 머신(load_1m >= cores, [추정])"

    note = (
        f"MuJoCo {mujoco.__version__} {spec.formation_label} + 투사체 {proj_bodies}개 "
        f"(총 {unit_bodies + proj_bodies} 강체, {total_welds} 결합, planet={spec.planet}, seed={spec.seed}, "
        f"{spec.repeats}회 반복, {idle_str}): "
        f"rtf_wall 중앙값={_median(rtf_walls):.4f}, step 중앙값={_median(step_means):.4f} ms, "
        f"p95={_median(step_p95s):.4f} ms, MuJoCo 활성 메모리={max(active_mbs):.3f} MiB, "
        f"결정론={'일치' if det_ok else '불일치'}"
    )

    return MultiUnitMeasurement(
        scenario=spec,
        engine_name="mujoco",
        engine_version=mujoco.__version__,
        measured_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        platform=tag,
        host_load_before=load_before,
        host_load_after=load_after,
        runs=tuple(samples),
        rtf_wall_median=round(_median(rtf_walls), 6),
        rtf_wall_min=round(min(rtf_walls), 6),
        rtf_wall_max=round(max(rtf_walls), 6),
        rtf_cpu_median=round(_median(rtf_cpus), 6),
        compile_s_median=round(_median(compiles), 6),
        step_mean_ms_median=round(_median(step_means), 5),
        step_p95_ms_median=round(_median(step_p95s), 5),
        step_max_ms_max=round(max(step_maxes), 5),
        mujoco_active_mb_max=round(max(active_mbs), 4),
        process_rss_delta_mb_max=round(max(rss_deltas), 3),
        ncon_max=max(s.ncon_max for s in samples),
        deterministic_match=det_ok,
        all_finite=all_finite,
        is_idle_measurement=is_idle,
        source_badge=badge,
        evidence_note=note,
    )


# ---------------------------------------------------------------------------
# Budget enforcement & graceful degradation recommendations
# ---------------------------------------------------------------------------


def evaluate_multi_unit_budget(
    budget: MultiUnitCombatBudget,
    measurement: MultiUnitMeasurement,
) -> MultiUnitBudgetEvaluation:
    """Enforce `MultiUnitCombatBudget` on a real MuJoCo measurement and produce degradation actions."""
    spec = measurement.scenario
    total_bodies = measurement.runs[0].total_dynamic_bodies
    n_proj = spec.concurrent_projectiles
    bpb = QUANTIZED_POSE_BYTES_PER_BODY if budget.use_quantized_poses else POSE_BYTES_PER_BODY
    bw_mbps = round(estimate_pose_stream_mbps(total_bodies, budget.pose_rate_hz, bytes_per_body=bpb), 4)

    # Individual metric checks
    notes: list[str] = []
    if budget.require_idle_for_pass and not measurement.is_idle_measurement:
        rtf_status = BudgetStatus.UNDETERMINED
        step_status = BudgetStatus.UNDETERMINED
        notes.append("호스트 부하(load_1m >= cores) 상태에서 측정되어 실시간 배속·스텝 시간 예산을 판정 불가로 유지")
    else:
        rtf_status = (
            BudgetStatus.WITHIN_BUDGET
            if measurement.rtf_wall_median >= budget.target_rtf
            else BudgetStatus.EXCEEDED
        )
        step_status = (
            BudgetStatus.WITHIN_BUDGET
            if (
                measurement.step_mean_ms_median <= budget.max_step_mean_ms
                and measurement.step_p95_ms_median <= budget.max_step_p95_ms
            )
            else BudgetStatus.EXCEEDED
        )
        if not measurement.is_idle_measurement:
            notes.append("부하 아래 머신(load_1m >= cores) 측정이므로 배속 수치는 [추정] 배지로 기록한다")

    compile_status = (
        BudgetStatus.WITHIN_BUDGET
        if measurement.compile_s_median <= budget.max_compile_s
        else BudgetStatus.EXCEEDED
    )
    mem_used_mb = max(measurement.mujoco_active_mb_max, measurement.process_rss_delta_mb_max)
    memory_status = (
        BudgetStatus.WITHIN_BUDGET if mem_used_mb <= budget.max_memory_mb else BudgetStatus.EXCEEDED
    )
    bandwidth_status = (
        BudgetStatus.WITHIN_BUDGET if bw_mbps <= budget.max_bandwidth_mbps else BudgetStatus.EXCEEDED
    )
    body_cap_status = (
        BudgetStatus.WITHIN_BUDGET if total_bodies <= budget.max_total_bodies else BudgetStatus.EXCEEDED
    )
    projectile_cap_status = (
        BudgetStatus.WITHIN_BUDGET
        if n_proj <= budget.max_concurrent_projectiles
        else BudgetStatus.EXCEEDED
    )

    all_statuses = (
        rtf_status,
        step_status,
        compile_status,
        memory_status,
        bandwidth_status,
        body_cap_status,
        projectile_cap_status,
    )
    if not measurement.all_finite:
        overall = BudgetStatus.EXCEEDED
        notes.append("시뮬레이션 상태에 비유한 값(NaN/Inf)이 발생하여 예산을 즉시 실패 처리한다")
    elif BudgetStatus.EXCEEDED in all_statuses:
        overall = BudgetStatus.EXCEEDED
    elif BudgetStatus.UNDETERMINED in all_statuses:
        overall = BudgetStatus.UNDETERMINED
    else:
        overall = BudgetStatus.WITHIN_BUDGET

    # Build graceful degradation recommendations
    recs: list[DegradationRecommendation] = []
    if projectile_cap_status is BudgetStatus.EXCEEDED or (
        rtf_status is BudgetStatus.EXCEEDED and n_proj > 0
    ):
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.CAP_CONCURRENT_PROJECTILES,
                priority="high" if projectile_cap_status is BudgetStatus.EXCEEDED else "medium",
                trigger_metric=f"concurrent_projectiles={n_proj} (cap={budget.max_concurrent_projectiles}), rtf={measurement.rtf_wall_median:.3f}",
                rationale=(
                    "동시 활성 투사체 수를 상한 이하로 제한하고 정지·이탈 투사체를 풀(pool)로 회수해 "
                    "브로드페이즈와 접촉 행렬 크기를 줄인다"
                ),
            )
        )

    if bandwidth_status is BudgetStatus.EXCEEDED:
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.QUANTIZE_AND_AOI_POSE_STREAM,
                priority="high",
                trigger_metric=f"pose_bandwidth={bw_mbps:.2f} Mbit/s > {budget.max_bandwidth_mbps:.2f} Mbit/s",
                rationale=(
                    "포즈 스트림을 16 B/체 양자화·관심 영역(AOI) 부분 프레임 또는 30 Hz 스냅샷으로 "
                    "낮춰 네트워크 대역폭 예산 안으로 맞춘다"
                ),
            )
        )

    if body_cap_status is BudgetStatus.EXCEEDED or memory_status is BudgetStatus.EXCEEDED:
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.REDUCE_UNIT_COMPLEXITY_OR_COUNT,
                priority="high",
                trigger_metric=(
                    f"total_dynamic_bodies={total_bodies} (cap={budget.max_total_bodies}), "
                    f"mem={mem_used_mb:.2f} MiB (cap={budget.max_memory_mb:.1f} MiB)"
                ),
                rationale=(
                    "매치당 동시 유닛 수 또는 유닛당 강체 수를 M-05 단일 코어 한도(<= 200 강체) 이하로 "
                    "조정하거나 비파단 보조 형상을 단일 강체로 병합한다"
                ),
            )
        )

    if rtf_status is BudgetStatus.EXCEEDED or step_status is BudgetStatus.EXCEEDED:
        if not spec.enable_sleep:
            recs.append(
                DegradationRecommendation(
                    action=DegradationAction.ENABLE_SLEEP_AND_SIMPLIFY_COLLIDERS,
                    priority="medium",
                    trigger_metric=(
                        f"rtf_wall={measurement.rtf_wall_median:.3f} < {budget.target_rtf:.2f}, "
                        f"step_p95={measurement.step_p95_ms_median:.3f} ms"
                    ),
                    rationale=(
                        "정지한 파편·비교전 유닛에 MuJoCo 슬립(sleep)을 켜고 단순 충돌 형상을 유지해 "
                        "솔버 제약 수(nefc)와 스텝 지연을 낮춘다"
                    ),
                )
            )
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.SLOW_PLAYBACK_WITH_RTF_DISPLAY,
                priority="high",
                trigger_metric=f"rtf_wall={measurement.rtf_wall_median:.3f} < {budget.target_rtf:.2f}",
                rationale=(
                    "engine.md 4.2절 D6에 따라 권위 코어 궤적을 느린 배속으로 재생하고 현재 배속 배지를 "
                    "명시한다(클라이언트 예측을 판정에 사용하지 않음)"
                ),
            )
        )

    if total_bodies >= DEFAULT_T1_MIN_BODIES:
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.DEFER_TO_GD_TRACK_WHEN_ELIGIBLE,
                priority="critical",
                trigger_metric=f"total_dynamic_bodies={total_bodies} >= T1({DEFAULT_T1_MIN_BODIES})",
                rationale=(
                    "M-05 / engine.md 6.1절 T1 기준(1,000+ 강체)을 넘는다. 단, GD 트랙 착수는 전제 P1·P2 및 "
                    "한가한 머신 Jolt >= 1.0 실측 통과 전에는 열지 않는다"
                ),
            )
        )

    if not recs:
        recs.append(
            DegradationRecommendation(
                action=DegradationAction.NONE,
                priority="none",
                trigger_metric=(
                    f"rtf_wall={measurement.rtf_wall_median:.3f} >= {budget.target_rtf:.2f}, "
                    f"step_p95={measurement.step_p95_ms_median:.3f} ms <= {budget.max_step_p95_ms:.2f} ms"
                ),
                rationale="모든 성능 예산(배속·스텝 지연·컴파일·메모리·대역폭) 충족; 실시간 대결 가능",
            )
        )

    # Scope ownership aligned with M-05 (`open_world_budget.py`)
    if total_bodies >= DEFAULT_T1_MIN_BODIES:
        owner = ScopeOwner.GD_CONDITIONAL_TRACK
    elif (
        rtf_status is BudgetStatus.EXCEEDED
        or bandwidth_status is BudgetStatus.EXCEEDED
        or total_bodies > DEFAULT_S1_BODY_THRESHOLD
    ):
        owner = ScopeOwner.WEB_WITH_STREAMING
    else:
        owner = ScopeOwner.WEB_CORE

    m05_workload = budget.to_m05_workload(spec)
    m05_statuses = (rtf_status, compile_status, bandwidth_status)
    if BudgetStatus.EXCEEDED in m05_statuses:
        m05_overall = BudgetStatus.EXCEEDED
    elif BudgetStatus.UNDETERMINED in m05_statuses:
        m05_overall = BudgetStatus.UNDETERMINED
    else:
        m05_overall = BudgetStatus.WITHIN_BUDGET

    m05_verdict = MultiBodyBudgetVerdict(
        workload=m05_workload,
        total_dynamic_bodies=total_bodies,
        measured_rtf_wall=measurement.rtf_wall_median,
        measured_compile_s=measurement.compile_s_median,
        estimated_bandwidth_mbps=bw_mbps,
        rtf_status=rtf_status,
        compile_status=compile_status,
        bandwidth_status=bandwidth_status,
        overall_status=m05_overall,
        recommended_owner=owner,
        notes=tuple(notes) if notes else ("CB-12 MuJoCo 4.0 실측 연동 완료",),
    )

    if rtf_status is BudgetStatus.EXCEEDED:
        notes.append(
            f"실측 배속 {measurement.rtf_wall_median:.4f} < 목표 {budget.target_rtf:.2f} "
            f"(스텝 중앙값 {measurement.step_mean_ms_median:.3f} ms, p95 {measurement.step_p95_ms_median:.3f} ms)"
        )
    if not notes:
        notes.append(
            f"{spec.formation_label} (+투사체 {n_proj}개, 총 {total_bodies}강체) "
            f"RTF={measurement.rtf_wall_median:.3f}, step_p95={measurement.step_p95_ms_median:.3f} ms — 예산 충족"
        )

    return MultiUnitBudgetEvaluation(
        scenario_id=spec.scenario_id,
        formation_label=spec.formation_label,
        total_units=spec.total_units,
        concurrent_projectiles=n_proj,
        total_dynamic_bodies=total_bodies,
        estimated_bandwidth_mbps=bw_mbps,
        rtf_status=rtf_status,
        step_time_status=step_status,
        compile_status=compile_status,
        memory_status=memory_status,
        bandwidth_status=bandwidth_status,
        body_cap_status=body_cap_status,
        projectile_cap_status=projectile_cap_status,
        overall_status=overall,
        recommended_owner=owner,
        m05_verdict=m05_verdict,
        degradation_recommendations=tuple(recs),
        d6_fallback_required=rtf_status is BudgetStatus.EXCEEDED,
        notes=tuple(notes),
    )


# ---------------------------------------------------------------------------
# Full CB-12 benchmark harness (`2v2` / `4v4` / `8v8` x projectile scaling)
# ---------------------------------------------------------------------------


def default_multi_unit_scenarios(
    *,
    formations: Sequence[int] = DEFAULT_UNIT_FORMATIONS,
    projectile_counts: Sequence[int] = DEFAULT_PROJECTILE_COUNTS,
    planet: str = "earth",
    parts_per_unit: int = DEFAULT_PARTS_PER_UNIT,
    welds_per_unit: int = DEFAULT_WELDS_PER_UNIT,
    timestep_s: float = DEFAULT_TIMESTEP_S,
    substeps_per_tick: int = 1,
    steps_target: int = DEFAULT_BENCHMARK_STEPS,
    seed: int = 0,
    repeats: int = DEFAULT_REPEATS,
    enable_sleep: bool = False,
) -> tuple[MultiUnitScenarioSpec, ...]:
    """Generate the canonical CB-12 multi-unit scaling matrix (`2v2` / `4v4` / `8v8` x projectiles)."""
    specs: list[MultiUnitScenarioSpec] = []
    for u in formations:
        for p in projectile_counts:
            specs.append(
                MultiUnitScenarioSpec(
                    scenario_id=f"cb12_{u}v{u}_p{p}",
                    units_per_side=u,
                    concurrent_projectiles=p,
                    parts_per_unit=parts_per_unit,
                    welds_per_unit=welds_per_unit,
                    planet=planet,
                    timestep_s=timestep_s,
                    substeps_per_tick=substeps_per_tick,
                    steps_target=steps_target,
                    seed=seed,
                    repeats=repeats,
                    enable_sleep=enable_sleep,
                )
            )
    return tuple(specs)


def _summarize_scaling(
    measurements: Sequence[MultiUnitMeasurement],
    evaluations: Sequence[MultiUnitBudgetEvaluation],
    budget: MultiUnitCombatBudget,
) -> ScalingSummary:
    body_counts = [m.runs[0].total_dynamic_bodies for m in measurements]
    rtfs = [m.rtf_wall_median for m in measurements]
    ms_per_body = [
        m.step_mean_ms_median / max(1, m.runs[0].total_dynamic_bodies) for m in measurements
    ]
    kb_per_body = [
        (m.mujoco_active_mb_max * 1024.0) / max(1, m.runs[0].total_dynamic_bodies)
        for m in measurements
    ]

    rt_passing = [
        (m.runs[0].total_dynamic_bodies, m.scenario.formation_label)
        for m, ev in zip(measurements, evaluations)
        if ev.rtf_status is BudgetStatus.WITHIN_BUDGET
    ]
    if rt_passing:
        max_rt_bodies, max_rt_form = max(rt_passing, key=lambda x: x[0])
    else:
        max_rt_bodies, max_rt_form = 0, None

    # Projectile RTF overhead notes grouped by formation
    by_formation: dict[str, list[MultiUnitMeasurement]] = {}
    for m in measurements:
        by_formation.setdefault(m.scenario.formation_label, []).append(m)

    proj_notes: list[str] = []
    for form, group in sorted(by_formation.items(), key=lambda kv: kv[1][0].scenario.units_per_side):
        ordered = sorted(group, key=lambda m: m.scenario.concurrent_projectiles)
        if len(ordered) >= 2:
            lo, hi = ordered[0], ordered[-1]
            delta_pct = (
                ((hi.rtf_wall_median - lo.rtf_wall_median) / lo.rtf_wall_median) * 100.0
                if lo.rtf_wall_median > 0
                else 0.0
            )
            proj_notes.append(
                f"{form}: 투사체 {lo.scenario.concurrent_projectiles}→{hi.scenario.concurrent_projectiles}개 "
                f"시 RTF {lo.rtf_wall_median:.3f}→{hi.rtf_wall_median:.3f} ({delta_pct:+.1f}%), "
                f"스텝 중앙값 {lo.step_mean_ms_median:.3f}→{hi.step_mean_ms_median:.3f} ms"
            )
        else:
            only = ordered[0]
            proj_notes.append(
                f"{form}: 투사체 {only.scenario.concurrent_projectiles}개 단독 실측 "
                f"RTF={only.rtf_wall_median:.3f}, 스텝 중앙값={only.step_mean_ms_median:.3f} ms"
            )

    max_b = max(body_counts)
    t1_note = (
        f"측정 범위({min(body_counts)}~{max_b} 강체)는 M-05 / engine.md 6.1절 S1 기준({DEFAULT_S1_BODY_THRESHOLD}체) "
        f"전후이며 T1 전환 기준({DEFAULT_T1_MIN_BODIES}체) 미만이다. 실시간 목표(RTF >= {budget.target_rtf:.2f}) "
        f"최대 통과 실측은 {max_rt_bodies}강체({max_rt_form or '없음'})이며, 초과 구간은 D6 느린 배속 재생·"
        f"투사체 상한·유닛 복잡도 축소로 우선 대응하고 GD 트랙은 P1/P2/T1 충족 전까지 열지 않는다"
    )

    return ScalingSummary(
        scenario_count=len(measurements),
        min_bodies_measured=min(body_counts),
        max_bodies_measured=max_b,
        max_realtime_bodies_observed=max_rt_bodies,
        max_realtime_formation_observed=max_rt_form,
        min_rtf_observed=round(min(rtfs), 6),
        max_rtf_observed=round(max(rtfs), 6),
        step_ms_per_body_range=(round(min(ms_per_body), 5), round(max(ms_per_body), 5)),
        mujoco_kb_per_body_range=(round(min(kb_per_body), 3), round(max(kb_per_body), 3)),
        projectile_rtf_overhead_notes=tuple(proj_notes),
        engine_md_t1_alignment_note=t1_note,
    )


def run_multi_unit_benchmark(
    *,
    scenarios: Sequence[MultiUnitScenarioSpec] | None = None,
    budget: MultiUnitCombatBudget | None = None,
    formations: Sequence[int] = DEFAULT_UNIT_FORMATIONS,
    projectile_counts: Sequence[int] = DEFAULT_PROJECTILE_COUNTS,
    planet: str = "earth",
    parts_per_unit: int = DEFAULT_PARTS_PER_UNIT,
    welds_per_unit: int = DEFAULT_WELDS_PER_UNIT,
    timestep_s: float = DEFAULT_TIMESTEP_S,
    substeps_per_tick: int = 1,
    steps_target: int = DEFAULT_BENCHMARK_STEPS,
    seed: int = 0,
    repeats: int = DEFAULT_REPEATS,
    enable_sleep: bool = False,
) -> MultiUnitBenchmarkReport:
    """Run the full CB-12 multi-unit combat MuJoCo 4.0 benchmark suite and enforce `MultiUnitCombatBudget`.

    Measures real step latency, wall/CPU RTF, MuJoCo buffer/arena memory & process RSS, contact count,
    and deterministic replay hashes across `2v2` / `4v4` / `8v8` abstract units and concurrent projectile
    counts, attaches H1 `PlatformTag`, and produces explicit budget verdicts & degradation recommendations.
    """
    t0 = time.perf_counter()
    active_budget = budget or MultiUnitCombatBudget()
    active_scenarios = (
        tuple(scenarios)
        if scenarios is not None
        else default_multi_unit_scenarios(
            formations=formations,
            projectile_counts=projectile_counts,
            planet=planet,
            parts_per_unit=parts_per_unit,
            welds_per_unit=welds_per_unit,
            timestep_s=timestep_s,
            substeps_per_tick=substeps_per_tick,
            steps_target=steps_target,
            seed=seed,
            repeats=repeats,
            enable_sleep=enable_sleep,
        )
    )
    if not active_scenarios:
        raise ValueError("scenarios must not be empty")

    measurements: list[MultiUnitMeasurement] = []
    evaluations: list[MultiUnitBudgetEvaluation] = []
    for spec in active_scenarios:
        meas = run_multi_unit_scenario(spec)
        ev = evaluate_multi_unit_budget(active_budget, meas)
        measurements.append(meas)
        evaluations.append(ev)

    scaling = _summarize_scaling(measurements, evaluations, active_budget)
    total_wall_s = max(time.perf_counter() - t0, 0.0)

    return MultiUnitBenchmarkReport(
        generated_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        reference_platform=measurements[0].platform,
        budget=active_budget,
        measurements=tuple(measurements),
        evaluations=tuple(evaluations),
        scaling=scaling,
        total_wall_time_s=round(total_wall_s, 4),
        all_deterministic=all(m.deterministic_match for m in measurements),
        all_finite=all(m.all_finite for m in measurements),
        all_idle=all(m.is_idle_measurement for m in measurements),
    )


__all__ = [
    "CB12_HONESTY_LABEL",
    "CB12_SCHEMA_VERSION",
    "CB12_SCOPE_LABEL",
    "DEFAULT_BENCHMARK_STEPS",
    "DEFAULT_MAX_CONCURRENT_PROJECTILES",
    "DEFAULT_MAX_MEMORY_MB",
    "DEFAULT_MAX_STEP_MS",
    "DEFAULT_MAX_STEP_P95_MS",
    "DEFAULT_MAX_TOTAL_BODIES",
    "DEFAULT_PARTS_PER_UNIT",
    "DEFAULT_POSE_STREAM_MBPS_BUDGET",
    "DEFAULT_PROJECTILE_COUNTS",
    "DEFAULT_PROJECTILE_MASS_KG",
    "DEFAULT_PROJECTILE_RADIUS_M",
    "DEFAULT_PROJECTILE_SPEED_M_S",
    "DEFAULT_REPEATS",
    "DEFAULT_TARGET_RTF",
    "DEFAULT_TIMESTEP_S",
    "DEFAULT_UNIT_FORMATIONS",
    "DEFAULT_WELDS_PER_UNIT",
    "SIMPLIFIED_MODEL_LABEL",
    "DegradationAction",
    "DegradationRecommendation",
    "MultiUnitBenchmarkReport",
    "MultiUnitBudgetEvaluation",
    "MultiUnitCombatBudget",
    "MultiUnitMeasurement",
    "MultiUnitMemoryMetrics",
    "MultiUnitRunSample",
    "MultiUnitScenarioSpec",
    "ScalingSummary",
    "build_multi_unit_mjcf",
    "default_multi_unit_scenarios",
    "evaluate_multi_unit_budget",
    "run_multi_unit_benchmark",
    "run_multi_unit_scenario",
]
