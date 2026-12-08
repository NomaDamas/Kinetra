"""Open-world map & multi-body performance budget evaluator and `engine.md` trigger re-evaluation (M-05, #243).

Evaluates multi-kilometre open-world map budgets (large-coordinate float32 precision & floating-origin
tiling, active-zone streaming, pose-stream bandwidth, multi-body physics real-time factor) and runs
reproducible native MuJoCo benchmarks against the `docs/decisions/engine.md` Section 6.1 GD-track
switch conditions (P1, P2, T1, T2, T3) plus CB-12 unit/projectile budgets.

Design rules (G2 / V1 / V2 / V5 / `engine.md` H1-H5):
- **No hardcoded planet/liquid constants:** Every physics benchmark loads planet gravity and ground
  friction through `kinetra_core.load_body(planet)`.
- **Honest platform tagging & load gating (H1, T1):** Every measurement captures the 8-component
  `PlatformTag` (via `kinetra_engine.run.platform_tag`), host load average (`os.getloadavg()`), and
  logical CPU core count (`os.cpu_count()`). A measurement is marked idle (`is_idle = load_1m < cores`)
  explicitly; loaded runs are never promoted as idle T1 evidence.
- **No fabricated engine data:** If Jolt (or XR / end-to-end latency) measurements are absent or
  taken under load, `evaluate_switch_conditions` reports `TriggerStatus.UNDETERMINED` (`판정 불가`)
  and keeps the GD track closed rather than guessing.
- **Deterministic scene generation & replay hashing:** Every benchmark scene is built deterministically
  from `(seed, planet, n_bodies, n_welds, map_extent_m, ...)` and hashes `qpos` checkpoints with
  SHA-256 so repeated runs on the same platform tag can be checked for bit-identical determinism.
- **Explicit Web vs. GD scope boundary:** `classify_open_world_scope` separates what the Web +
  MuJoCo core client can serve within budget (zone-streamed active islands, quantized/partial pose
  streams, floating-origin coordinates, slow-motion replay with RTF display per `engine.md` D6) from
  workloads that exceed budget and would belong to the conditional GD track once T1/T2/T3 + P1/P2
  are satisfied.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import time
from collections.abc import Sequence
from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import BODY_IDS, PlatformTag, load_body
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.run.platform_tag import platform_tag

OPEN_WORLD_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of M-05 open-world budget & re-evaluation reports."""

# --- protocol & engine.md constants (explicitly documented, never planet/liquid constants) --------------------

POSE_BYTES_PER_BODY = 28
"""Binary pose stream payload per rigid body (`client-adapter.md` 3.3, `frames.py`: 7 x float32 = 28 B)."""

QUANTIZED_POSE_BYTES_PER_BODY = 16
"""Estimated compact pose payload per active body: 3x int32 mm offset (12 B) + smallest-three int16 quat (4 B) [estimate]."""

BINARY_FRAME_HEADER_BYTES = 16
"""Per-frame binary header overhead (tick u32, count u32, sim_time f64 = 16 B) [estimate]."""

FLOAT32_MANTISSA_BITS = 23
"""IEEE 754 binary32 significand precision bits (ULP at coordinate R is 2**(floor(log2(R)) - 23))."""

DEFAULT_FLOAT32_PRECISION_LIMIT_M = 1e-3
"""Default maximum acceptable world-coordinate float32 ULP (1.0 mm) before floating-origin rebasing is required [default]."""

DEFAULT_POSE_RATE_HZ = 60.0
"""Default live pose-stream update frequency (`engine.md` 3.2(나): 60 Hz) [default]."""

DEFAULT_BANDWIDTH_BUDGET_MBPS = 10.0
"""Default web client pose-stream bandwidth budget (Mbit/s) for interactive play [default]."""

DEFAULT_T1_MIN_BODIES = 1000
"""`engine.md` 6.1 trigger T1 threshold: open-world reference scene has at least 1,000 contacting rigid bodies."""

DEFAULT_T1_RTF_THRESHOLD = 1.0
"""`engine.md` 6.1 trigger T1 real-time factor threshold (1.0 = real time)."""

DEFAULT_S1_BODY_THRESHOLD = 200
"""`engine.md` 3.5 S1 multi-body reference count (200 rigid bodies)."""

DEFAULT_T2_LATENCY_P95_MS = 100.0
"""`engine.md` 6.1 trigger T2 end-to-end input-to-pixel p95 latency threshold (100 ms)."""

DEFAULT_COMPILE_BUDGET_S = 2.0
"""Interactive open-world zone compile / recompile budget (seconds) [default]."""

DEFAULT_BODY_BOX_HALF_M = 0.05
"""Half-edge length of the canonical 0.1 m contact box matching A0-01a / A0-03a (`spikes/mujoco-limits/scale.py`)."""

DEFAULT_BOX_DENSITY_KG_M3 = 850.0
"""Structural timber/composite reference box density [kg/m^3] for synthetic multi-body contact scenes (`default`)."""

# --- honest labels (V1 / V5 / engine.md) ----------------------------------------------------------------------

M05_HONESTY_LABEL = (
    "M-05 다물체 성능 예산: 모든 실측 배속은 플랫폼 태그(H1)·호스트 부하(1분 load average/코어 수)·"
    "시드와 함께 기록하며, 측정 없는 엔진 항목은 추정하지 않고 '판정 불가'로 남긴다"
)
M05_D6_SLOW_PLAYBACK_LABEL = (
    "실시간 배속(RTF < 1.0) 미달 구간에서는 코어 궤적을 느린 배속으로 재생하고 현재 배속을 표시한다 "
    "(engine.md 4.2절 D6; 클라이언트 예측/플레이 물리를 판정에 쓰지 않음)"
)
M05_FLOAT32_ORIGIN_LABEL = (
    "수 km 열린 세계 좌표는 float32 정밀도 한계를 넘기므로 활성 청크 중심 기준 부동 원점(floating origin) "
    "재기준화와 영역 스트리밍(부분 프레임)을 적용한다"
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=300)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Sha256Hex = Annotated[str, Field(pattern=r"^[0-9a-f]{64}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- enums ----------------------------------------------------------------------------------------------------


class SceneKind(StrEnum):
    """Canonical multi-body open-world benchmark scene archetypes."""

    PILE = "pile"
    """Free rigid boxes with contacts dropped into a bounded terrain bin (A0-01a / T1 contact scene)."""

    CLUSTERED_ISLANDS = "clustered_islands"
    """Contacting multi-body islands distributed across a multi-km open-world map (tests large coords + wide broadphase)."""

    BREAK_PLUS_PILE = "break_plus_pile"
    """Welded columns that progressively break (weld deactivation) alongside contacting free bodies."""


class BudgetStatus(StrEnum):
    """Outcome of a single budget check."""

    WITHIN_BUDGET = "within_budget"
    EXCEEDED = "exceeded"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _BUDGET_STATUS_KO[self]


_BUDGET_STATUS_KO = {
    BudgetStatus.WITHIN_BUDGET: "예산 충족",
    BudgetStatus.EXCEEDED: "예산 초과",
    BudgetStatus.UNDETERMINED: "판정 불가",
}


class TriggerStatus(StrEnum):
    """Evaluation state of an `engine.md` Section 6.1 prerequisite or switch trigger."""

    MET = "met"
    NOT_MET = "not_met"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _TRIGGER_STATUS_KO[self]


_TRIGGER_STATUS_KO = {
    TriggerStatus.MET: "충족",
    TriggerStatus.NOT_MET: "미충족",
    TriggerStatus.UNDETERMINED: "판정 불가",
}


class TrackDecision(StrEnum):
    """Resulting engineering track decision from re-evaluating `engine.md` Section 6.1."""

    STAY_WEB_ONLY = "stay_web_only"
    """Keep Web + MuJoCo core as the sole client; do not open the GD track."""

    OPEN_GD_TRACK = "open_gd_track"
    """Prerequisites P1 & P2 and at least one trigger (T1/T2/T3) are verified by measurement."""

    HOLD_PENDING_EVIDENCE = "hold_pending_evidence"
    """Do not open GD track yet; required idle/comparative measurements or prerequisites are incomplete."""

    @property
    def label_ko(self) -> str:
        return _TRACK_DECISION_KO[self]


_TRACK_DECISION_KO = {
    TrackDecision.STAY_WEB_ONLY: "웹 단독 유지 (GD 미착수)",
    TrackDecision.OPEN_GD_TRACK: "GD 병행 트랙 착수 조건 충족",
    TrackDecision.HOLD_PENDING_EVIDENCE: "보류 (GD 미착수 · 추가 측정/전제 필요)",
}


class ScopeOwner(StrEnum):
    """Which client/runtime scope owns a given open-world workload."""

    WEB_CORE = "web_core"
    """Served by Web (three.js/R3F) + MuJoCo core (with zone streaming, floating origin, or D6 slow playback)."""

    WEB_WITH_STREAMING = "web_with_streaming"
    """Served by Web + MuJoCo core only when active-zone streaming, floating-origin rebasing, and partial frames are enabled."""

    GD_CONDITIONAL_TRACK = "gd_conditional_track"
    """Exceeds Web + MuJoCo interactive multi-body budget; target scope for the conditional GD (Godot + Jolt) track."""


# --- open-world map & budget specifications -------------------------------------------------------------------


class OpenWorldMapSpec(_Strict):
    """Specification of a multi-kilometre open-world map and streaming configuration."""

    map_id: _Id
    planet: _Id = "earth"
    extent_x_m: _Positive = 4000.0
    extent_y_m: _Positive = 4000.0
    max_elevation_m: _NonNegative = 500.0
    chunk_size_m: _Positive = 250.0
    active_radius_chunks: _PositiveInt = 2
    total_world_bodies: _PositiveInt = 1000
    active_sim_bodies: _PositiveInt = 200
    pose_rate_hz: _Positive = DEFAULT_POSE_RATE_HZ
    use_floating_origin: bool = True
    use_partial_frames: bool = True
    use_quantized_poses: bool = False
    float32_precision_limit_m: _Positive = DEFAULT_FLOAT32_PRECISION_LIMIT_M
    bandwidth_budget_mbps: _Positive = DEFAULT_BANDWIDTH_BUDGET_MBPS
    compile_budget_s: _Positive = DEFAULT_COMPILE_BUDGET_S

    @model_validator(mode="after")
    def _validate_map(self) -> "OpenWorldMapSpec":
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        if self.active_sim_bodies > self.total_world_bodies:
            raise ValueError(
                f"active_sim_bodies ({self.active_sim_bodies}) cannot exceed "
                f"total_world_bodies ({self.total_world_bodies})"
            )
        if self.chunk_size_m > max(self.extent_x_m, self.extent_y_m):
            raise ValueError(
                f"chunk_size_m ({self.chunk_size_m}) cannot exceed max map extent "
                f"({max(self.extent_x_m, self.extent_y_m)})"
            )
        return self

    @property
    def max_coord_m(self) -> float:
        """Largest coordinate magnitude from map center (world origin at center)."""
        return max(self.extent_x_m / 2.0, self.extent_y_m / 2.0, self.max_elevation_m)

    @property
    def chunk_grid_shape(self) -> tuple[int, int]:
        """Number of chunks along (X, Y) covering the map."""
        return (
            math.ceil(self.extent_x_m / self.chunk_size_m),
            math.ceil(self.extent_y_m / self.chunk_size_m),
        )

    @property
    def total_chunks(self) -> int:
        nx, ny = self.chunk_grid_shape
        return nx * ny

    @property
    def active_chunk_count(self) -> int:
        """Number of chunks in the square active neighborhood around the camera/player."""
        span = 2 * self.active_radius_chunks + 1
        nx, ny = self.chunk_grid_shape
        return min(nx, span) * min(ny, span)


class CoordinatePrecisionReport(_Strict):
    """IEEE 754 float32 spatial resolution analysis for large open-world coordinates."""

    max_world_coord_m: _NonNegative
    world_origin_ulp_m: _NonNegative
    floating_origin_max_offset_m: _NonNegative
    floating_origin_ulp_m: _NonNegative
    precision_limit_m: _Positive
    requires_floating_origin: bool
    status: BudgetStatus
    note: _NonEmpty


class BandwidthBudgetReport(_Strict):
    """Pose-stream network bandwidth estimate for full vs. streamed/partial frames."""

    pose_rate_hz: _Positive
    full_world_bodies: _PositiveInt
    streamed_bodies: _PositiveInt
    bytes_per_body: _PositiveInt
    full_world_mbps: _NonNegative
    streamed_mbps: _NonNegative
    bandwidth_budget_mbps: _Positive
    compression_ratio: _Positive
    status: BudgetStatus
    note: _NonEmpty


class OpenWorldMapBudgetReport(_Strict):
    """Analytical resource budget for an open-world map configuration (no physics run required)."""

    map_spec: OpenWorldMapSpec
    chunk_grid_x: _PositiveInt
    chunk_grid_y: _PositiveInt
    total_chunks: _PositiveInt
    active_chunks: _PositiveInt
    coordinate_precision: CoordinatePrecisionReport
    bandwidth: BandwidthBudgetReport
    estimated_replay_mb_per_min: _NonNegative
    scope_owner: ScopeOwner
    honesty_label: _NonEmpty = M05_FLOAT32_ORIGIN_LABEL


# --- host load & benchmark measurement models -----------------------------------------------------------------


class HostLoadSnapshot(_Strict):
    """Host CPU count and load average snapshot recorded alongside a benchmark."""

    cores_logical: _PositiveInt
    load_1m: _NonNegative
    load_5m: _NonNegative
    load_15m: _NonNegative
    is_idle: bool
    """True iff `load_1m < cores_logical` (`engine.md` 6.1 T1 definition of an idle machine)."""

    @classmethod
    def capture(cls) -> "HostLoadSnapshot":
        cores = os.cpu_count() or 1
        try:
            l1, l5, l15 = os.getloadavg()
        except (AttributeError, OSError):
            l1, l5, l15 = 0.0, 0.0, 0.0
        return cls(
            cores_logical=cores,
            load_1m=round(max(0.0, float(l1)), 4),
            load_5m=round(max(0.0, float(l5)), 4),
            load_15m=round(max(0.0, float(l15)), 4),
            is_idle=float(l1) < float(cores),
        )


class BenchmarkSceneSpec(_Strict):
    """Deterministic specification for a multi-body open-world benchmark scene."""

    label: _NonEmpty
    scene_kind: SceneKind
    planet: _Id = "earth"
    n_bodies: _PositiveInt = 200
    n_welds: _NonNegativeInt = 0
    map_extent_m: _Positive = 2000.0
    n_islands: _PositiveInt = 1
    timestep_s: _Positive = 0.002
    steps_target: _PositiveInt = 250
    wall_cap_s: _Positive = 30.0
    integrator: Literal["Euler", "implicitfast", "RK4"] = "Euler"
    seed: _Seed = 0
    repeats: _PositiveInt = 2
    hash_every_steps: _PositiveInt = 25
    enable_sleep: bool = False
    box_half_m: _Positive = DEFAULT_BODY_BOX_HALF_M
    box_density_kg_m3: _Positive = DEFAULT_BOX_DENSITY_KG_M3

    @model_validator(mode="after")
    def _validate_scene(self) -> "BenchmarkSceneSpec":
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        if self.scene_kind is SceneKind.BREAK_PLUS_PILE and self.n_welds < 1:
            raise ValueError("BREAK_PLUS_PILE scene requires n_welds >= 1")
        if self.scene_kind is SceneKind.CLUSTERED_ISLANDS and self.n_islands > self.n_bodies:
            raise ValueError("n_islands cannot exceed n_bodies")
        return self


class MultiBodyRunSample(_Strict):
    """Single measured native MuJoCo run of a `BenchmarkSceneSpec`."""

    repeat_index: _NonNegativeInt
    n_bodies_total: _PositiveInt
    n_welds_total: _NonNegativeInt
    n_welds_released: _NonNegativeInt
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
    ncon_max: _NonNegativeInt
    ncon_final: _NonNegativeInt
    finite: bool
    warnings_count: _NonNegativeInt
    final_qpos_hash: _Sha256Hex
    checkpoint_hashes: tuple[_Sha256Hex, ...]
    max_body_coord_m: _NonNegative


class MultiBodyMeasurement(_Strict):
    """Aggregated multi-body benchmark measurement with platform tag, host load, and determinism proof."""

    engine_name: Literal["mujoco", "jolt"]
    engine_version: _NonEmpty
    scene: BenchmarkSceneSpec
    measured_at_utc: _NonEmpty
    platform: PlatformTag | None = None
    host_load_before: HostLoadSnapshot
    host_load_after: HostLoadSnapshot
    runs: tuple[MultiBodyRunSample, ...]
    rtf_wall_median: _NonNegative
    rtf_wall_min: _NonNegative
    rtf_wall_max: _NonNegative
    rtf_cpu_median: _NonNegative
    compile_s_median: _NonNegative
    deterministic_match: bool
    """True when all repeats completed the same step prefix with bit-identical `qpos` hashes."""

    is_idle_measurement: bool
    """True iff both before- and after-run snapshots satisfy `load_1m < cores_logical`."""

    source_badge: Literal["sim", "estimate"] = "sim"
    evidence_note: _NonEmpty

    @model_validator(mode="after")
    def _validate_runs(self) -> "MultiBodyMeasurement":
        if not self.runs:
            raise ValueError("measurement must include at least one run sample")
        if self.engine_name == "mujoco" and self.platform is None:
            raise ValueError("H1: MuJoCo measurement must carry a PlatformTag")
        return self


class ExternalEngineMeasurement(_Strict):
    """Summary measurement imported from another engine or prior spike (e.g. Godot + Jolt A0-03a)."""

    engine_name: Literal["mujoco", "jolt"]
    engine_version: _NonEmpty
    scene_label: _NonEmpty
    n_bodies: _PositiveInt
    rtf_wall_values: tuple[_NonNegative, ...]
    rtf_wall_median: _NonNegative
    build_or_compile_s: _NonNegative | None = None
    cores_logical: _PositiveInt
    load_1m_range: tuple[_NonNegative, _NonNegative]
    is_idle_measurement: bool
    source_badge: Literal["sim", "estimate", "cite"]
    source_ref: _NonEmpty

    @model_validator(mode="after")
    def _validate_values(self) -> "ExternalEngineMeasurement":
        if not self.rtf_wall_values:
            raise ValueError("rtf_wall_values must not be empty")
        if self.load_1m_range[0] > self.load_1m_range[1]:
            raise ValueError("load_1m_range must be ordered (min, max)")
        # Guard honesty: cannot claim idle if recorded upper load >= cores_logical.
        if self.is_idle_measurement and self.load_1m_range[1] >= float(self.cores_logical):
            raise ValueError(
                f"cannot mark measurement as idle when load_1m max ({self.load_1m_range[1]}) >= "
                f"cores_logical ({self.cores_logical})"
            )
        return self


# --- engine.md Section 6.1 switch condition re-evaluation models ----------------------------------------------


class LatencyMeasurement(_Strict):
    """Optional end-to-end control input-to-pixel latency evidence for Trigger T2."""

    engine_name: Literal["mujoco", "jolt"]
    includes_real_core: bool
    n_bodies: _PositiveInt
    p50_ms: _Positive
    p95_ms: _Positive
    source_ref: _NonEmpty


class XrFrameRateMeasurement(_Strict):
    """Optional real headset XR frame-rate evidence for Trigger T3."""

    client_name: Literal["webxr", "godot_openxr"]
    headset_model: _NonEmpty
    target_refresh_hz: _Positive
    achieved_fps_p50: _Positive
    achieved_fps_p05: _Positive
    after_xr06_optimization: bool
    source_ref: _NonEmpty


class ConditionEvaluation(_Strict):
    """Evaluation result of one prerequisite (P1/P2) or trigger (T1/T2/T3) from `engine.md` 6.1."""

    code: Literal["P1", "P2", "T1", "T2", "T3"]
    name: _NonEmpty
    kind: Literal["prerequisite", "trigger"]
    status: TriggerStatus
    summary: _NonEmpty
    evidence_refs: tuple[_NonEmpty, ...] = ()


class ScopeAssignment(_Strict):
    """Explicit scope allocation between Web + MuJoCo core and the conditional GD track."""

    workload_id: _Id
    title: _NonEmpty
    owner: ScopeOwner
    body_count_range: _NonEmpty
    map_extent_range: _NonEmpty
    rationale: _NonEmpty
    mitigation_or_gate: _NonEmpty


class SwitchReevaluationReport(_Strict):
    """Complete M-05 re-evaluation of `docs/decisions/engine.md` Section 6.1 and Web vs. GD scope."""

    schema_version: Literal[1] = OPEN_WORLD_SCHEMA_VERSION
    evaluated_at_utc: _NonEmpty
    decision: TrackDecision
    prerequisites: tuple[ConditionEvaluation, ...]
    triggers: tuple[ConditionEvaluation, ...]
    scope_matrix: tuple[ScopeAssignment, ...]
    mujoco_t1_rtf_wall: _NonNegative | None = None
    mujoco_t1_is_idle: bool = False
    jolt_t1_rtf_wall: _NonNegative | None = None
    jolt_t1_is_idle: bool = False
    honesty_label: _NonEmpty = M05_HONESTY_LABEL
    d6_fallback_label: _NonEmpty = M05_D6_SLOW_PLAYBACK_LABEL
    next_actions: tuple[_NonEmpty, ...] = ()


# --- CB-12 compatible unit/projectile multi-body budget check -------------------------------------------------


class MultiBodyWorkloadBudget(_Strict):
    """Target interactive performance budget for a multi-body scene or multi-unit combat match (M-05 / CB-12)."""

    workload_id: _Id
    n_rigid_bodies: _PositiveInt
    n_projectiles: _NonNegativeInt = 0
    n_welds: _NonNegativeInt = 0
    target_rtf: _Positive = 1.0
    max_compile_s: _Positive = DEFAULT_COMPILE_BUDGET_S
    max_bandwidth_mbps: _Positive = DEFAULT_BANDWIDTH_BUDGET_MBPS
    pose_rate_hz: _Positive = DEFAULT_POSE_RATE_HZ


class MultiBodyBudgetVerdict(_Strict):
    """Outcome of checking a `MultiBodyWorkloadBudget` against measured MuJoCo performance."""

    workload: MultiBodyWorkloadBudget
    total_dynamic_bodies: _PositiveInt
    measured_rtf_wall: _NonNegative | None
    measured_compile_s: _NonNegative | None
    estimated_bandwidth_mbps: _NonNegative
    rtf_status: BudgetStatus
    compile_status: BudgetStatus
    bandwidth_status: BudgetStatus
    overall_status: BudgetStatus
    recommended_owner: ScopeOwner
    notes: tuple[_NonEmpty, ...]


# --- analytical calculations ----------------------------------------------------------------------------------


def float32_ulp_at(coord_m: float) -> float:
    """Return IEEE 754 binary32 spacing (ULP in metres) at coordinate magnitude `|coord_m|`."""
    r = abs(float(coord_m))
    if not math.isfinite(r):
        raise ValueError(f"coord_m must be finite, got {coord_m!r}")
    if r == 0.0:
        return 0.0
    exp = math.floor(math.log2(r))
    return math.ldexp(1.0, exp - FLOAT32_MANTISSA_BITS)


def evaluate_coordinate_precision(spec: OpenWorldMapSpec) -> CoordinatePrecisionReport:
    """Evaluate float32 spatial ULP at world origin vs. floating-origin chunk center."""
    world_coord = spec.max_coord_m
    world_ulp = float32_ulp_at(world_coord)
    # With floating origin centered on the active chunk, the farthest active body is within
    # (active_radius_chunks + 0.5) * chunk_size_m along X/Y (or max_elevation_m along Z).
    local_coord = max(
        (spec.active_radius_chunks + 0.5) * spec.chunk_size_m,
        spec.max_elevation_m,
    )
    local_ulp = float32_ulp_at(local_coord)
    requires_fo = world_ulp > spec.float32_precision_limit_m

    effective_ulp = local_ulp if spec.use_floating_origin else world_ulp
    if effective_ulp <= spec.float32_precision_limit_m:
        status = BudgetStatus.WITHIN_BUDGET
        if spec.use_floating_origin and requires_fo:
            note = (
                f"월드 원점 끝단({world_coord:.0f} m) float32 ULP={world_ulp * 1000:.4f} mm로 "
                f"한계({spec.float32_precision_limit_m * 1000:.3f} mm)를 넘지만, 부동 원점 적용 시 "
                f"활성 반경({local_coord:.0f} m) ULP={local_ulp * 1000:.4f} mm로 예산 충족"
            )
        else:
            note = (
                f"유효 최대 좌표 {local_coord if spec.use_floating_origin else world_coord:.0f} m에서 "
                f"float32 ULP={effective_ulp * 1000:.4f} mm <= 한계 {spec.float32_precision_limit_m * 1000:.3f} mm"
            )
    else:
        status = BudgetStatus.EXCEEDED
        note = (
            f"유효 최대 좌표 {local_coord if spec.use_floating_origin else world_coord:.0f} m에서 "
            f"float32 ULP={effective_ulp * 1000:.4f} mm > 한계 {spec.float32_precision_limit_m * 1000:.3f} mm "
            "(부동 원점 활성화 또는 청크 반경 축소 필요)"
        )

    return CoordinatePrecisionReport(
        max_world_coord_m=world_coord,
        world_origin_ulp_m=world_ulp,
        floating_origin_max_offset_m=local_coord,
        floating_origin_ulp_m=local_ulp,
        precision_limit_m=spec.float32_precision_limit_m,
        requires_floating_origin=requires_fo,
        status=status,
        note=note,
    )


def estimate_pose_stream_mbps(
    n_bodies: int,
    pose_rate_hz: float = DEFAULT_POSE_RATE_HZ,
    *,
    bytes_per_body: int = POSE_BYTES_PER_BODY,
    header_bytes: int = BINARY_FRAME_HEADER_BYTES,
) -> float:
    """Calculate raw binary pose stream bitrate in megabits per second (Mbit/s)."""
    if n_bodies < 0:
        raise ValueError(f"n_bodies must be >= 0, got {n_bodies}")
    if pose_rate_hz <= 0 or not math.isfinite(pose_rate_hz):
        raise ValueError(f"pose_rate_hz must be positive finite, got {pose_rate_hz}")
    frame_bytes = header_bytes + n_bodies * bytes_per_body
    return (frame_bytes * pose_rate_hz * 8.0) / 1_000_000.0


def evaluate_open_world_map_budget(spec: OpenWorldMapSpec) -> OpenWorldMapBudgetReport:
    """Compute analytical coordinate precision, streaming bandwidth, replay size, and scope for an open-world map."""
    coord_report = evaluate_coordinate_precision(spec)

    bytes_per_body = QUANTIZED_POSE_BYTES_PER_BODY if spec.use_quantized_poses else POSE_BYTES_PER_BODY
    full_mbps = estimate_pose_stream_mbps(
        spec.total_world_bodies,
        spec.pose_rate_hz,
        bytes_per_body=POSE_BYTES_PER_BODY,
    )
    streamed_bodies = spec.active_sim_bodies if spec.use_partial_frames else spec.total_world_bodies
    streamed_mbps = estimate_pose_stream_mbps(
        streamed_bodies,
        spec.pose_rate_hz,
        bytes_per_body=bytes_per_body,
    )
    ratio = full_mbps / streamed_mbps if streamed_mbps > 0 else 1.0

    bw_status = (
        BudgetStatus.WITHIN_BUDGET
        if streamed_mbps <= spec.bandwidth_budget_mbps
        else BudgetStatus.EXCEEDED
    )
    bw_note = (
        f"전체 {spec.total_world_bodies}개({full_mbps:.2f} Mbit/s) → "
        f"전송 {streamed_bodies}개({bytes_per_body} B/체, {streamed_mbps:.2f} Mbit/s, "
        f"예산 {spec.bandwidth_budget_mbps:.2f} Mbit/s)"
    )

    bw_report = BandwidthBudgetReport(
        pose_rate_hz=spec.pose_rate_hz,
        full_world_bodies=spec.total_world_bodies,
        streamed_bodies=streamed_bodies,
        bytes_per_body=bytes_per_body,
        full_world_mbps=round(full_mbps, 4),
        streamed_mbps=round(streamed_mbps, 4),
        bandwidth_budget_mbps=spec.bandwidth_budget_mbps,
        compression_ratio=round(ratio, 3),
        status=bw_status,
        note=bw_note,
    )

    # Uncompressed binary replay storage per minute of simulated time (MB, 10^6 bytes)
    frame_bytes = BINARY_FRAME_HEADER_BYTES + streamed_bodies * bytes_per_body
    replay_mb_per_min = (frame_bytes * spec.pose_rate_hz * 60.0) / 1_000_000.0

    # Determine analytical scope ownership before physics RTF is added
    if spec.active_sim_bodies >= DEFAULT_T1_MIN_BODIES or bw_status is BudgetStatus.EXCEEDED:
        owner = ScopeOwner.GD_CONDITIONAL_TRACK
    elif spec.total_world_bodies > DEFAULT_S1_BODY_THRESHOLD or coord_report.requires_floating_origin:
        owner = ScopeOwner.WEB_WITH_STREAMING
    else:
        owner = ScopeOwner.WEB_CORE

    nx, ny = spec.chunk_grid_shape
    return OpenWorldMapBudgetReport(
        map_spec=spec,
        chunk_grid_x=nx,
        chunk_grid_y=ny,
        total_chunks=spec.total_chunks,
        active_chunks=spec.active_chunk_count,
        coordinate_precision=coord_report,
        bandwidth=bw_report,
        estimated_replay_mb_per_min=round(replay_mb_per_min, 3),
        scope_owner=owner,
    )


# --- deterministic MJCF scene builder (reads gravity & friction from data/bodies via load_body) ---------------


def _euler_to_quat_wxyz(rng: np.random.Generator) -> tuple[float, float, float, float]:
    """Deterministic random yaw + small roll/pitch tilt, returning a unit `(w, x, y, z)` quaternion for MJCF."""
    yaw = float(rng.uniform(0.0, 2.0 * math.pi))
    roll = float(rng.uniform(-0.15, 0.15))
    pitch = float(rng.uniform(-0.15, 0.15))
    cr, sr = math.cos(roll * 0.5), math.sin(roll * 0.5)
    cp, sp = math.cos(pitch * 0.5), math.sin(pitch * 0.5)
    cy, sy = math.cos(yaw * 0.5), math.sin(yaw * 0.5)
    return (
        cr * cp * cy + sr * sp * sy,
        sr * cp * cy - cr * sp * sy,
        cr * sp * cy + sr * cp * sy,
        cr * cp * sy - sr * sp * cy,
    )


def _pile_island_xml(
    *,
    prefix: str,
    n_boxes: int,
    rng: np.random.Generator,
    center_x: float,
    center_y: float,
    box_half: float,
    box_density: float,
    friction_slide: float,
) -> tuple[str, float]:
    """Generate MJCF XML for `n_boxes` free contacting cubes in a walled bin centered at `(center_x, center_y)`."""
    layers = 5
    pitch_xy = box_half * 3.6
    pitch_z = box_half * 3.0
    wall_h = 1.0
    nx = max(1, math.ceil(math.sqrt(n_boxes / layers)))
    ny = max(1, math.ceil(n_boxes / (layers * nx)))
    half_x = nx * pitch_xy * 0.5 + 0.1
    half_y = ny * pitch_xy * 0.5 + 0.1
    jitter = box_half * 0.2

    parts: list[str] = []
    for i in range(n_boxes):
        layer, rem = divmod(i, nx * ny)
        row, col = divmod(rem, nx)
        x = center_x + (col - (nx - 1) * 0.5) * pitch_xy + float(rng.uniform(-jitter, jitter))
        y = center_y + (row - (ny - 1) * 0.5) * pitch_xy + float(rng.uniform(-jitter, jitter))
        z = box_half + 0.02 + layer * pitch_z
        qw, qx, qy, qz = _euler_to_quat_wxyz(rng)
        parts.append(
            f'<body name="{prefix}_b{i}" pos="{x:.6f} {y:.6f} {z:.6f}" '
            f'quat="{qw:.8f} {qx:.8f} {qy:.8f} {qz:.8f}">'
            f"<freejoint/>"
            f'<geom type="box" size="{box_half:.6f} {box_half:.6f} {box_half:.6f}" '
            f'density="{box_density:.3f}" friction="{friction_slide:.6f} 0.005 0.0001"/></body>'
        )

    t = 0.05
    walls = (
        (center_x + half_x + t, center_y, t, half_y + 2.0 * t),
        (center_x - half_x - t, center_y, t, half_y + 2.0 * t),
        (center_x, center_y + half_y + t, half_x + 2.0 * t, t),
        (center_x, center_y - half_y - t, half_x + 2.0 * t, t),
    )
    for idx, (wx, wy, sx, sy) in enumerate(walls):
        parts.append(
            f'<geom name="{prefix}_w{idx}" type="box" '
            f'pos="{wx:.6f} {wy:.6f} {wall_h * 0.5:.6f}" '
            f'size="{sx:.6f} {sy:.6f} {wall_h * 0.5:.6f}" '
            f'friction="{friction_slide:.6f} 0.005 0.0001"/>'
        )
    return "\n    ".join(parts), half_x


def _break_columns_xml(
    *,
    n_welds: int,
    x_offset: float,
    box_half: float,
    box_density: float,
    friction_slide: float,
) -> tuple[str, str]:
    """Generate welded box columns with `n_welds` total equality weld constraints."""
    col_height = 10
    gap = 0.002
    bodies: list[str] = []
    welds: list[str] = []
    created = 0
    col = 0
    while created < n_welds:
        rows_in_col = min(col_height, n_welds - created)
        x = x_offset + col * (box_half * 6.0)
        for r in range(rows_in_col):
            z = 0.5 + box_half + r * (2.0 * box_half + gap)
            name = f"brk_c{col}_r{r}"
            bodies.append(
                f'<body name="{name}" pos="{x:.6f} 0.000000 {z:.6f}"><freejoint/>'
                f'<geom type="box" size="{box_half:.6f} {box_half:.6f} {box_half:.6f}" '
                f'density="{box_density:.3f}" friction="{friction_slide:.6f} 0.005 0.0001"/></body>'
            )
            if r > 0:
                below = f"brk_c{col}_r{r - 1}"
                welds.append(f'<weld name="e_c{col}_r{r}" body1="{name}" body2="{below}"/>')
            else:
                welds.append(f'<weld name="e_c{col}_r{r}" body1="{name}"/>')
            created += 1
        col += 1
    return "\n    ".join(bodies), "\n    ".join(welds)


def build_benchmark_mjcf(spec: BenchmarkSceneSpec) -> tuple[str, int, int]:
    """Build deterministic MJCF XML for `spec`, reading planet gravity & ground friction from `data/bodies`.

    Returns `(mjcf_xml, n_bodies_total, n_welds_total)`.
    """
    body_data = load_body(spec.planet)
    gravity_z = -float(body_data.gravity.value)
    ground_mu = float(body_data.ground_friction.value.value)
    rng = np.random.default_rng(spec.seed)

    world_parts: list[str] = []
    weld_xml = ""
    n_bodies_total = 0
    n_welds_total = 0

    if spec.scene_kind is SceneKind.PILE:
        pile_xml, _ = _pile_island_xml(
            prefix="pile",
            n_boxes=spec.n_bodies,
            rng=rng,
            center_x=0.0,
            center_y=0.0,
            box_half=spec.box_half_m,
            box_density=spec.box_density_kg_m3,
            friction_slide=ground_mu,
        )
        world_parts.append(pile_xml)
        n_bodies_total = spec.n_bodies

    elif spec.scene_kind is SceneKind.CLUSTERED_ISLANDS:
        n_islands = spec.n_islands
        base_per_island, rem = divmod(spec.n_bodies, n_islands)
        grid_side = max(1, math.ceil(math.sqrt(n_islands)))
        half_span = spec.map_extent_m * 0.5
        step = (spec.map_extent_m / grid_side) if grid_side > 1 else 0.0
        for idx in range(n_islands):
            count = base_per_island + (1 if idx < rem else 0)
            if count == 0:
                continue
            gy, gx = divmod(idx, grid_side)
            cx = -half_span + (gx + 0.5) * step if grid_side > 1 else 0.0
            cy = -half_span + (gy + 0.5) * step if grid_side > 1 else 0.0
            island_xml, _ = _pile_island_xml(
                prefix=f"isl{idx}",
                n_boxes=count,
                rng=rng,
                center_x=cx,
                center_y=cy,
                box_half=spec.box_half_m,
                box_density=spec.box_density_kg_m3,
                friction_slide=ground_mu,
            )
            world_parts.append(island_xml)
            n_bodies_total += count

    elif spec.scene_kind is SceneKind.BREAK_PLUS_PILE:
        pile_xml, half_x = _pile_island_xml(
            prefix="pile",
            n_boxes=spec.n_bodies,
            rng=rng,
            center_x=0.0,
            center_y=0.0,
            box_half=spec.box_half_m,
            box_density=spec.box_density_kg_m3,
            friction_slide=ground_mu,
        )
        brk_xml, weld_xml = _break_columns_xml(
            n_welds=spec.n_welds,
            x_offset=half_x + 1.0,
            box_half=spec.box_half_m,
            box_density=spec.box_density_kg_m3,
            friction_slide=ground_mu,
        )
        world_parts.append(pile_xml)
        world_parts.append(brk_xml)
        n_bodies_total = spec.n_bodies + spec.n_welds
        n_welds_total = spec.n_welds

    sleep_flag = '<flag sleep="enable"/>' if spec.enable_sleep else ""
    body_block = "\n    ".join(world_parts)
    xml = (
        "<mujoco>\n"
        f'  <option timestep="{spec.timestep_s}" integrator="{spec.integrator}" '
        f'gravity="0 0 {gravity_z:.8f}">{sleep_flag}</option>\n'
        '  <size memory="2G"/>\n'
        "  <worldbody>\n"
        f'    <geom name="ground" type="plane" size="0 0 0.1" friction="{ground_mu:.6f} 0.005 0.0001"/>\n'
        f"    {body_block}\n"
        "  </worldbody>\n"
        f"  <equality>\n    {weld_xml}\n  </equality>\n"
        "</mujoco>\n"
    )
    return xml, n_bodies_total, n_welds_total


# --- native MuJoCo benchmark runner ---------------------------------------------------------------------------


def _run_once_mujoco(
    xml: str,
    spec: BenchmarkSceneSpec,
    *,
    repeat_index: int,
    n_bodies_total: int,
    n_welds_total: int,
) -> tuple[MultiBodyRunSample, mujoco.MjModel]:
    """Compile and execute one native MuJoCo run, returning `(sample, compiled_model)`."""
    t_compile_0 = time.perf_counter()
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)
    compile_s = time.perf_counter() - t_compile_0

    # Schedule weld releases evenly over the middle 80% of target steps
    release_schedule: dict[int, list[int]] = {}
    if n_welds_total > 0 and model.neq > 0:
        start_step = max(1, spec.steps_target // 10)
        end_step = max(start_step + 1, (spec.steps_target * 9) // 10)
        span = max(1, end_step - start_step)
        for eq_idx in range(min(n_welds_total, model.neq)):
            step_at = start_step + (eq_idx * span) // max(1, n_welds_total)
            release_schedule.setdefault(step_at, []).append(eq_idx)

    hasher = hashlib.sha256()
    checkpoints: list[str] = []
    n_welds_released = 0
    ncon_max = 0
    steps_done = 0
    capped = False

    t_wall_0 = time.perf_counter()
    t_cpu_0 = time.process_time()

    for step in range(1, spec.steps_target + 1):
        if step in release_schedule:
            for eq_idx in release_schedule[step]:
                data.eq_active[eq_idx] = 0
                n_welds_released += 1
        mujoco.mj_step(model, data)
        steps_done = step
        if data.ncon > ncon_max:
            ncon_max = int(data.ncon)
        if step % spec.hash_every_steps == 0:
            hasher.update(np.ascontiguousarray(data.qpos, dtype=np.float64).tobytes())
            checkpoints.append(hasher.hexdigest())
        if (time.perf_counter() - t_wall_0) >= spec.wall_cap_s:
            capped = step < spec.steps_target
            break

    wall_s = max(time.perf_counter() - t_wall_0, 1e-9)
    cpu_s = max(time.process_time() - t_cpu_0, 0.0)
    sim_s = steps_done * spec.timestep_s

    # Always include final qpos digest
    hasher.update(np.ascontiguousarray(data.qpos, dtype=np.float64).tobytes())
    final_hash = hasher.hexdigest()

    finite = bool(np.all(np.isfinite(data.qpos)) and np.all(np.isfinite(data.qvel)))
    warnings_count = int(sum(int(data.warning[i].number) for i in range(len(data.warning))))
    max_coord = float(np.max(np.abs(data.xpos[1:]))) if model.nbody > 1 else 0.0

    sample = MultiBodyRunSample(
        repeat_index=repeat_index,
        n_bodies_total=n_bodies_total,
        n_welds_total=n_welds_total,
        n_welds_released=n_welds_released,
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
        ncon_max=ncon_max,
        ncon_final=int(data.ncon),
        finite=finite,
        warnings_count=warnings_count,
        final_qpos_hash=final_hash,
        checkpoint_hashes=tuple(checkpoints),
        max_body_coord_m=round(max_coord, 4),
    )
    return sample, model


def _median(values: Sequence[float]) -> float:
    ordered = sorted(values)
    n = len(ordered)
    mid = n // 2
    if n % 2 == 1:
        return ordered[mid]
    return 0.5 * (ordered[mid - 1] + ordered[mid])


def _runs_deterministically_match(runs: Sequence[MultiBodyRunSample]) -> bool:
    """Return True if all repeats match on their common checkpoint prefix (and final hash when steps match)."""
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


def run_mujoco_multibody_benchmark(spec: BenchmarkSceneSpec) -> MultiBodyMeasurement:
    """Run a reproducible native MuJoCo multi-body benchmark with H1 platform tag & idle-load check."""
    xml, n_bodies_total, n_welds_total = build_benchmark_mjcf(spec)
    load_before = HostLoadSnapshot.capture()

    samples: list[MultiBodyRunSample] = []
    last_model: mujoco.MjModel | None = None
    for idx in range(spec.repeats):
        sample, last_model = _run_once_mujoco(
            xml,
            spec,
            repeat_index=idx,
            n_bodies_total=n_bodies_total,
            n_welds_total=n_welds_total,
        )
        samples.append(sample)

    load_after = HostLoadSnapshot.capture()
    assert last_model is not None
    tag = platform_tag(last_model)

    rtf_walls = [s.rtf_wall for s in samples]
    rtf_cpus = [s.rtf_cpu for s in samples]
    compiles = [s.compile_s for s in samples]
    is_idle = load_before.is_idle and load_after.is_idle
    det_ok = _runs_deterministically_match(samples)

    badge: Literal["sim", "estimate"] = "sim" if is_idle else "estimate"
    idle_text = "한가한 머신(load_1m < cores)" if is_idle else "부하 아래 머신(load_1m >= cores, [추정])"
    note = (
        f"MuJoCo {mujoco.__version__} {spec.label} ({n_bodies_total}체, {n_welds_total}결합, "
        f"planet={spec.planet}, seed={spec.seed}, {spec.repeats}회 반복, {idle_text}): "
        f"rtf_wall 중앙값={_median(rtf_walls):.4f}, 결정론={'일치' if det_ok else '불일치'}"
    )

    return MultiBodyMeasurement(
        engine_name="mujoco",
        engine_version=mujoco.__version__,
        scene=spec,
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
        deterministic_match=det_ok,
        is_idle_measurement=is_idle,
        source_badge=badge,
        evidence_note=note,
    )


# --- engine.md Section 6.1 switch condition re-evaluation -----------------------------------------------------


def build_default_scope_matrix(
    *,
    mujoco_200_rtf: float | None = None,
    mujoco_1000_rtf: float | None = None,
    gd_track_open: bool = False,
) -> tuple[ScopeAssignment, ...]:
    """Build the explicit Web vs. GD open-world scope boundary table required by M-05 DoD."""
    rtf200_txt = f"실측 RTF={mujoco_200_rtf:.3f}" if mujoco_200_rtf is not None else "미측정"
    rtf1000_txt = f"실측 RTF={mujoco_1000_rtf:.4f}" if mujoco_1000_rtf is not None else "미측정"
    gd_state = "GD 트랙 착수 가능" if gd_track_open else "GD 트랙 보류(조건 미충족 · 웹에서 D6 느린 재생으로 대체)"

    return (
        ScopeAssignment(
            workload_id="s1_vehicle_and_small_scene",
            title="단일·소규모 조립체와 공유 리플레이 (<= 200 강체)",
            owner=ScopeOwner.WEB_CORE,
            body_count_range="1 ~ 200 강체",
            map_extent_range="<= 1 km",
            rationale=(
                f"웹(three.js/R3F) + MuJoCo 코어 재생(구성 A)으로 판정과 화면이 일치하며 "
                f"공유 링크 번들이 가볍다(brotli ~233 kB). 200체 기준 {rtf200_txt}."
            ),
            mitigation_or_gate=(
                "200체 밀집 접촉에서 RTF < 1.0이면 engine.md D6에 따라 느린 배속으로 재생하고 배속을 표시한다."
            ),
        ),
        ScopeAssignment(
            workload_id="open_world_streamed_zones",
            title="수 km 열린 세계 맵(절차적/DEM 지형 + 활성 구역 스트리밍)",
            owner=ScopeOwner.WEB_WITH_STREAMING,
            body_count_range="전체 <= 5,000 (활성 섬 <= 200 강체)",
            map_extent_range="2 km ~ 10 km",
            rationale=(
                "정적 지형·원거리 오브젝트는 청크 단위로 스트리밍하고, 활성 구역(<= 200 강체)만 "
                "부동 원점(floating origin) 좌표와 부분 프레임으로 전송하면 대역폭(<= 10 Mbit/s)과 "
                "float32 정밀도(<= 1 mm)를 웹 클라이언트 안에서 감당한다."
            ),
            mitigation_or_gate=(
                "부동 원점 재기준화, 관심 영역(AOI) 부분 프레임, 청크 단위 점진 컴파일 필수."
            ),
        ),
        ScopeAssignment(
            workload_id="open_world_dense_multibody_1000_plus",
            title="동시 접촉 1,000+ 강체 실시간 열린 세계 · 대규모 파괴(1,000+ 체 + 결합 해제)",
            owner=ScopeOwner.GD_CONDITIONAL_TRACK,
            body_count_range="동시 활성 접촉 >= 1,000 강체",
            map_extent_range="2 km ~ 10 km+",
            rationale=(
                f"동시 접촉 1,000 강체 이상은 MuJoCo 단일 코어 실시간 배속({rtf1000_txt})과 "
                "5,000체 컴파일(42~47 s) 한계를 넘는다. 플레이 물리 클라이언트 분리가 필요한 영역이다."
            ),
            mitigation_or_gate=(
                f"{gd_state}. GD 착수는 engine.md 6.1절 전제(P1·P2)와 한가한 머신 T1(Jolt >= 1.0) "
                "실측 통과가 모두 확인될 때만 연다."
            ),
        ),
        ScopeAssignment(
            workload_id="verdict_and_share_link",
            title="공식 판정(몬테카를로 V1), 서버 재시뮬, 무설치 공유 링크",
            owner=ScopeOwner.WEB_CORE,
            body_count_range="판정 대상 설계 전체",
            map_extent_range="제한 없음(기록 재생)",
            rationale=(
                "불변 결정 3(판정은 MuJoCo 네이티브 코어만)과 GD-05(공유 페이지는 웹 유지, "
                "Godot 웹 ~39 MB 대비 웹 ~233 kB)에 따라 GD 트랙이 열려도 웹·코어 영역에 남는다."
            ),
            mitigation_or_gate="H1~H8 플랫폼 태그 기록 및 기록 기반 재생(F3).",
        ),
    )


def evaluate_switch_conditions(
    *,
    s1_go_passed: bool,
    headless_conformance_passed: bool,
    mujoco_t1: MultiBodyMeasurement | ExternalEngineMeasurement | None = None,
    jolt_t1: MultiBodyMeasurement | ExternalEngineMeasurement | None = None,
    mujoco_200: MultiBodyMeasurement | ExternalEngineMeasurement | None = None,
    mujoco_latency: LatencyMeasurement | None = None,
    jolt_latency: LatencyMeasurement | None = None,
    webxr_real_headset: XrFrameRateMeasurement | None = None,
    godot_openxr_real_headset: XrFrameRateMeasurement | None = None,
    s1_go_evidence: str = "V-05 #237 미종료",
    conformance_evidence: str = "C-05c #74 적합성 테스트 상태",
) -> SwitchReevaluationReport:
    """Re-evaluate `docs/decisions/engine.md` Section 6.1 prerequisites (P1, P2) and triggers (T1, T2, T3).

    Honesty rules:
    - T1 requires BOTH MuJoCo and Jolt measurements at >= 1,000 rigid bodies on an idle machine
      (`is_idle_measurement == True`). If either is missing or taken under load, T1 is `UNDETERMINED`.
    - T1 is `MET` iff MuJoCo idle RTF < 1.0 AND Jolt idle RTF >= 1.0.
    - T1 is `NOT_MET` iff both are idle and either MuJoCo >= 1.0 or Jolt < 1.0.
    - GD track opens (`OPEN_GD_TRACK`) ONLY when P1 == MET, P2 == MET, and at least one of T1/T2/T3 == MET.
    """
    # --- Prerequisites P1, P2 ---
    p1 = ConditionEvaluation(
        code="P1",
        name="S1 Go 통과 (V-05)",
        kind="prerequisite",
        status=TriggerStatus.MET if s1_go_passed else TriggerStatus.NOT_MET,
        summary="S1 Go 집계 통과" if s1_go_passed else "S1 Go 미통과(V-05 미완료)",
        evidence_refs=(s1_go_evidence,),
    )
    p2 = ConditionEvaluation(
        code="P2",
        name="헤드리스 참조 클라이언트 적합성 통과 (C-05c)",
        kind="prerequisite",
        status=TriggerStatus.MET if headless_conformance_passed else TriggerStatus.NOT_MET,
        summary=(
            "헤드리스 참조 클라이언트 적합성 통과"
            if headless_conformance_passed
            else "헤드리스 참조 클라이언트 적합성 미통과"
        ),
        evidence_refs=(conformance_evidence,),
    )

    # --- Trigger T1: Multi-body >= 1,000 bodies on idle machine ---
    def _extract_t1(m: MultiBodyMeasurement | ExternalEngineMeasurement | None) -> tuple[int, float, bool, str] | None:
        if m is None:
            return None
        if isinstance(m, MultiBodyMeasurement):
            return (
                m.runs[0].n_bodies_total,
                m.rtf_wall_median,
                m.is_idle_measurement,
                m.evidence_note,
            )
        return (m.n_bodies, m.rtf_wall_median, m.is_idle_measurement, m.source_ref)

    mj_info = _extract_t1(mujoco_t1)
    jt_info = _extract_t1(jolt_t1)
    t1_refs: list[str] = []
    if mj_info is not None:
        t1_refs.append(mj_info[3])
    if jt_info is not None:
        t1_refs.append(jt_info[3])

    if mj_info is None or jt_info is None:
        missing = []
        if mj_info is None:
            missing.append("MuJoCo 1,000+체 실측")
        if jt_info is None:
            missing.append("Jolt 1,000+체 실측")
        t1_status = TriggerStatus.UNDETERMINED
        mj_desc = f"MuJoCo RTF={mj_info[1]:.4f}({'idle' if mj_info[2] else 'loaded'})" if mj_info else "MuJoCo 미측정"
        jt_desc = f"Jolt RTF={jt_info[1]:.4f}({'idle' if jt_info[2] else 'loaded'})" if jt_info else "Jolt 미측정"
        t1_summary = f"판정 불가: {', '.join(missing)} 부재 ({mj_desc}; {jt_desc})"
    elif mj_info[0] < DEFAULT_T1_MIN_BODIES or jt_info[0] < DEFAULT_T1_MIN_BODIES:
        t1_status = TriggerStatus.UNDETERMINED
        t1_summary = (
            f"판정 불가: 기준 강체 수({DEFAULT_T1_MIN_BODIES}개) 미만 "
            f"(MuJoCo {mj_info[0]}개, Jolt {jt_info[0]}개)"
        )
    elif not mj_info[2] or not jt_info[2]:
        t1_status = TriggerStatus.UNDETERMINED
        t1_summary = (
            f"판정 불가: 한가한 머신(load_1m < cores) 조건 미충족 "
            f"(MuJoCo RTF={mj_info[1]:.4f} idle={mj_info[2]}; Jolt RTF={jt_info[1]:.4f} idle={jt_info[2]})"
        )
    elif mj_info[1] < DEFAULT_T1_RTF_THRESHOLD and jt_info[1] >= DEFAULT_T1_RTF_THRESHOLD:
        t1_status = TriggerStatus.MET
        t1_summary = (
            f"충족: 한가한 머신 1,000+체에서 MuJoCo RTF={mj_info[1]:.4f} (< 1.0) 및 "
            f"Jolt RTF={jt_info[1]:.4f} (>= 1.0)"
        )
    else:
        t1_status = TriggerStatus.NOT_MET
        t1_summary = (
            f"미충족: 한가한 머신 1,000+체에서 MuJoCo RTF={mj_info[1]:.4f}, Jolt RTF={jt_info[1]:.4f} "
            "(MuJoCo < 1.0 및 Jolt >= 1.0 동시 충족 실패)"
        )

    t1 = ConditionEvaluation(
        code="T1",
        name="다물체 1,000+ 강체 실시간 배속 (한가한 머신)",
        kind="trigger",
        status=t1_status,
        summary=t1_summary,
        evidence_refs=tuple(t1_refs),
    )

    # --- Trigger T2: End-to-end input latency p95 > 100 ms on core, < 100 ms on Jolt ---
    t2_refs: list[str] = []
    if mujoco_latency is not None:
        t2_refs.append(mujoco_latency.source_ref)
    if jolt_latency is not None:
        t2_refs.append(jolt_latency.source_ref)

    if mujoco_latency is None or jolt_latency is None or not mujoco_latency.includes_real_core:
        t2_status = TriggerStatus.UNDETERMINED
        t2_summary = (
            "판정 불가: 실제 MuJoCo 코어 종단 입력 지연과 같은 장면의 Jolt 클라이언트 지연 실측이 모두 필요하다"
        )
    elif mujoco_latency.p95_ms > DEFAULT_T2_LATENCY_P95_MS and jolt_latency.p95_ms < DEFAULT_T2_LATENCY_P95_MS:
        t2_status = TriggerStatus.MET
        t2_summary = (
            f"충족: 실제 코어 종단 p95={mujoco_latency.p95_ms:.1f} ms (> 100 ms), "
            f"Jolt p95={jolt_latency.p95_ms:.1f} ms (< 100 ms)"
        )
    else:
        t2_status = TriggerStatus.NOT_MET
        t2_summary = (
            f"미충족: 실제 코어 종단 p95={mujoco_latency.p95_ms:.1f} ms, "
            f"Jolt p95={jolt_latency.p95_ms:.1f} ms"
        )

    t2 = ConditionEvaluation(
        code="T2",
        name="실제 코어 종단 조종 지연 p95 > 100 ms 대 Jolt < 100 ms",
        kind="trigger",
        status=t2_status,
        summary=t2_summary,
        evidence_refs=tuple(t2_refs),
    )

    # --- Trigger T3: Real headset XR frame rate ---
    t3_refs: list[str] = []
    if webxr_real_headset is not None:
        t3_refs.append(webxr_real_headset.source_ref)
    if godot_openxr_real_headset is not None:
        t3_refs.append(godot_openxr_real_headset.source_ref)

    if webxr_real_headset is None or godot_openxr_real_headset is None or not webxr_real_headset.after_xr06_optimization:
        t3_status = TriggerStatus.UNDETERMINED
        t3_summary = "판정 불가: 헤드셋 실기에서 XR-06 경량화 후 WebXR과 Godot OpenXR 양쪽 실측이 없다"
    elif (
        webxr_real_headset.achieved_fps_p05 < webxr_real_headset.target_refresh_hz
        and godot_openxr_real_headset.achieved_fps_p05 >= godot_openxr_real_headset.target_refresh_hz
    ):
        t3_status = TriggerStatus.MET
        t3_summary = (
            f"충족: {webxr_real_headset.headset_model} ({webxr_real_headset.target_refresh_hz:.0f} Hz)에서 "
            f"WebXR p05={webxr_real_headset.achieved_fps_p05:.1f} fps 미달, "
            f"Godot OpenXR p05={godot_openxr_real_headset.achieved_fps_p05:.1f} fps 충족"
        )
    else:
        t3_status = TriggerStatus.NOT_MET
        t3_summary = (
            f"미충족: WebXR p05={webxr_real_headset.achieved_fps_p05:.1f} fps, "
            f"Godot OpenXR p05={godot_openxr_real_headset.achieved_fps_p05:.1f} fps "
            f"(목표 {webxr_real_headset.target_refresh_hz:.0f} Hz)"
        )

    t3 = ConditionEvaluation(
        code="T3",
        name="헤드셋 실기 XR 주사율 (WebXR 미달 대 Godot OpenXR 충족)",
        kind="trigger",
        status=t3_status,
        summary=t3_summary,
        evidence_refs=tuple(t3_refs),
    )

    prerequisites = (p1, p2)
    triggers = (t1, t2, t3)

    all_prereq_met = all(c.status is TriggerStatus.MET for c in prerequisites)
    any_trigger_met = any(t.status is TriggerStatus.MET for t in triggers)
    any_trigger_undetermined = any(t.status is TriggerStatus.UNDETERMINED for t in triggers)

    if all_prereq_met and any_trigger_met:
        decision = TrackDecision.OPEN_GD_TRACK
    elif any_trigger_undetermined or not all_prereq_met:
        decision = TrackDecision.HOLD_PENDING_EVIDENCE
    else:
        decision = TrackDecision.STAY_WEB_ONLY

    next_actions: list[str] = []
    if p1.status is not TriggerStatus.MET:
        next_actions.append("V-05(#237) S1 Go 집계 완료 확인")
    if p2.status is not TriggerStatus.MET:
        next_actions.append("C-05c(#74) 헤드리스 참조 클라이언트 적합성 통과 확인")
    if t1.status is TriggerStatus.UNDETERMINED:
        if jt_info is None or not jt_info[2]:
            next_actions.append(
                "A0-03c(#431) 한가한 머신(load_1m < cores)에서 Godot + Jolt 1,000체 재측정 실행"
            )
        if mj_info is None or not mj_info[2]:
            next_actions.append(
                "A0-01d(#332) 한가한 머신(load_1m < cores)에서 MuJoCo 1,000체 재측정 실행"
            )
    if t2.status is TriggerStatus.UNDETERMINED:
        next_actions.append("실제 MuJoCo 코어를 붙인 종단 입력 지연 p95(X-02a/X-02c) 실측")
    if t3.status is TriggerStatus.UNDETERMINED:
        next_actions.append("헤드셋 확보 후 XR-06 경량화 및 실기 프레임률(XR-07a) 실측")

    mj200_rtf = None
    if mujoco_200 is not None:
        mj200_rtf = mujoco_200.rtf_wall_median

    scope_matrix = build_default_scope_matrix(
        mujoco_200_rtf=mj200_rtf,
        mujoco_1000_rtf=mj_info[1] if mj_info is not None else None,
        gd_track_open=decision is TrackDecision.OPEN_GD_TRACK,
    )

    return SwitchReevaluationReport(
        evaluated_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        decision=decision,
        prerequisites=prerequisites,
        triggers=triggers,
        scope_matrix=scope_matrix,
        mujoco_t1_rtf_wall=mj_info[1] if mj_info is not None else None,
        mujoco_t1_is_idle=mj_info[2] if mj_info is not None else False,
        jolt_t1_rtf_wall=jt_info[1] if jt_info is not None else None,
        jolt_t1_is_idle=jt_info[2] if jt_info is not None else False,
        next_actions=tuple(next_actions),
    )


def evaluate_multibody_workload_budget(
    workload: MultiBodyWorkloadBudget,
    *,
    measurement: MultiBodyMeasurement | None = None,
    use_quantized_poses: bool = False,
) -> MultiBodyBudgetVerdict:
    """Check a multi-body workload (open-world island or CB-12 multi-unit match) against performance budgets."""
    total_bodies = workload.n_rigid_bodies + workload.n_projectiles
    bpb = QUANTIZED_POSE_BYTES_PER_BODY if use_quantized_poses else POSE_BYTES_PER_BODY
    bw_mbps = round(estimate_pose_stream_mbps(total_bodies, workload.pose_rate_hz, bytes_per_body=bpb), 4)
    bw_status = (
        BudgetStatus.WITHIN_BUDGET if bw_mbps <= workload.max_bandwidth_mbps else BudgetStatus.EXCEEDED
    )

    notes: list[str] = []
    if measurement is None:
        rtf_status = BudgetStatus.UNDETERMINED
        compile_status = BudgetStatus.UNDETERMINED
        measured_rtf = None
        measured_compile = None
        notes.append("실측 MuJoCo 측정값이 없어 배속 및 컴파일 예산은 판정 불가로 남긴다")
    else:
        measured_rtf = measurement.rtf_wall_median
        measured_compile = measurement.compile_s_median
        if measurement.runs[0].n_bodies_total < total_bodies:
            rtf_status = BudgetStatus.UNDETERMINED
            compile_status = BudgetStatus.UNDETERMINED
            notes.append(
                f"측정 강체 수({measurement.runs[0].n_bodies_total})가 목표 강체 수({total_bodies})보다 작아 판정 불가"
            )
        else:
            rtf_status = (
                BudgetStatus.WITHIN_BUDGET if measured_rtf >= workload.target_rtf else BudgetStatus.EXCEEDED
            )
            compile_status = (
                BudgetStatus.WITHIN_BUDGET
                if measured_compile <= workload.max_compile_s
                else BudgetStatus.EXCEEDED
            )
            if rtf_status is BudgetStatus.EXCEEDED:
                notes.append(
                    f"실측 배속 {measured_rtf:.4f} < 목표 {workload.target_rtf:.2f} "
                    "(웹에서는 D6 느린 배속 재생 또는 활성 구역 분할 필요)"
                )
            if not measurement.is_idle_measurement:
                notes.append("부하 아래 머신에서 잰 값이므로 [추정]으로 취급한다")

    if bw_status is BudgetStatus.EXCEEDED:
        notes.append(
            f"포즈 스트림 대역폭 {bw_mbps:.2f} Mbit/s > 예산 {workload.max_bandwidth_mbps:.2f} Mbit/s "
            "(부분 프레임/양자화 필요)"
        )

    statuses = (rtf_status, compile_status, bw_status)
    if BudgetStatus.EXCEEDED in statuses:
        overall = BudgetStatus.EXCEEDED
    elif BudgetStatus.UNDETERMINED in statuses:
        overall = BudgetStatus.UNDETERMINED
    else:
        overall = BudgetStatus.WITHIN_BUDGET

    if total_bodies >= DEFAULT_T1_MIN_BODIES or rtf_status is BudgetStatus.EXCEEDED:
        owner = ScopeOwner.GD_CONDITIONAL_TRACK if total_bodies >= DEFAULT_T1_MIN_BODIES else ScopeOwner.WEB_WITH_STREAMING
    elif bw_status is BudgetStatus.EXCEEDED:
        owner = ScopeOwner.WEB_WITH_STREAMING
    else:
        owner = ScopeOwner.WEB_CORE

    return MultiBodyBudgetVerdict(
        workload=workload,
        total_dynamic_bodies=total_bodies,
        measured_rtf_wall=measured_rtf,
        measured_compile_s=measured_compile,
        estimated_bandwidth_mbps=bw_mbps,
        rtf_status=rtf_status,
        compile_status=compile_status,
        bandwidth_status=bw_status,
        overall_status=overall,
        recommended_owner=owner,
        notes=tuple(notes),
    )


def report_to_canonical_json(report: BaseModel) -> str:
    """Serialize any M-05 model deterministically with sorted keys for snapshot/evidence files."""
    return json.dumps(report.model_dump(mode="json"), ensure_ascii=False, sort_keys=True, indent=2) + "\n"


def save_report_json(report: BaseModel, path: Path) -> Path:
    """Write a canonical JSON report to `path`, creating parent directories as needed."""
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(report_to_canonical_json(report), encoding="utf-8")
    return path


def load_jolt_a003a_reference(json_path: Path) -> ExternalEngineMeasurement:
    """Parse the committed A0-03a Godot + Jolt `pile-1000` measurement JSON as honest `ExternalEngineMeasurement`."""
    raw = json.loads(json_path.read_text(encoding="utf-8"))
    machine = raw.get("machine", {})
    cores = int(machine.get("cores_logical") or 1)
    godot_ver = str(machine.get("godot_version") or "unknown")
    pile_1000 = next((item for item in raw.get("results", []) if item.get("label") == "pile-1000"), None)
    if pile_1000 is None:
        raise ValueError(f"{json_path}: missing 'pile-1000' entry")
    runs = pile_1000.get("runs", [])
    if not runs:
        raise ValueError(f"{json_path}: 'pile-1000' has no runs")
    rtfs = tuple(float(r["rtf"]) for r in runs)
    build_s_vals = [float(r["build_s"]) for r in runs if "build_s" in r]
    # A0-03a report documents load average 36~74 on 10-core Apple M2 Pro (`docs/decisions/engine.md` 3.1).
    # Extract load if present in json, else use documented conservative loaded bounds from engine.md 3.1.
    load_vals = [float(r["load_1m"]) for r in runs if "load_1m" in r]
    if load_vals:
        load_range = (min(load_vals), max(load_vals))
        is_idle = max(load_vals) < float(cores)
    else:
        # `spikes/godot-jolt/REPORT.md` & `docs/decisions/engine.md` 3.1: load average 36~74 on 10 cores.
        load_range = (36.0, 74.0)
        is_idle = False
    return ExternalEngineMeasurement(
        engine_name="jolt",
        engine_version=f"godot-{godot_ver}+jolt",
        scene_label="pile-1000",
        n_bodies=int(runs[0].get("n_bodies", 1000)),
        rtf_wall_values=rtfs,
        rtf_wall_median=round(_median(rtfs), 6),
        build_or_compile_s=round(_median(build_s_vals), 6) if build_s_vals else None,
        cores_logical=cores,
        load_1m_range=load_range,
        is_idle_measurement=is_idle,
        source_badge="estimate" if not is_idle else "sim",
        source_ref=f"{json_path.as_posix()} (A0-03a, engine.md 3.1 load 36~74 / {cores} cores)",
    )
