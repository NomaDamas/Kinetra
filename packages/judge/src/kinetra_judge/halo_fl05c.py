"""FL-05c Demo Halo: Earth Ocean Boat Navigation & Mars Declared-Water Comparison (issue #304).

Reproducible S2 fluid Halo pipeline and verifier built directly on the canonical L-03 floating-boat
starter (`data/starters/floating-boat.json`), planetary data (`data/bodies/earth.json`,
`data/bodies/mars.json`), cited seawater data (`data/liquids/seawater.json`), real MuJoCo fluid
simulation (`WaterRun` + `run_water_verdict`: FL-03a buoyancy, FL-03b underwater drag, FL-03c added
mass, FL-03d L0 hydrostatics precheck), FL-02c planetary liquid availability guard
(`resolve_planetary_liquid` / `DeclaredLiquid`), FL-04b mandatory fluid approximation labels &
out-of-model disclosures (`build_fluid_model_labels` / `attach_fluid_disclosures_to_verdict` /
`require_fluid_model_labels`), J-01d asymmetric verdict classification, J-06 failure-cause
reporting, W-06 uniform-gravity disclosures, and GD-05 / H-03a cross-runtime share links
(`ShareLinkCodec`).

    bundle = build_fl05c_ocean_boat_halo()
    audit = verify_fl05c_ocean_boat_halo(bundle)

Core invariants:
1. **Zero fabricated numbers (V1 / V3):** Every trajectory hash, kinematic measurement (`start_x_m`,
   `final_x_m`, `max_x_m`, `max_abs_y_m`, `start_z_m`, `final_z_m`, `max_z_m`, `max_speed_m_s`),
   L0 hydrostatics precheck (`equilibrium_draft`, `gm_min`, `freeboard`), failure-cause report,
   Monte Carlo `p_success`, 95% Wilson CI, and wall-clock turnaround comes strictly from live MuJoCo
   execution in the current process. No synthetic numbers, mocked physics, or silent fallbacks.
2. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a / V5):** Planet constants
   (`gravity`, `atmosphere_density`, `ground_friction`, `surface_liquids`) are loaded exclusively via
   `kinetra_core.load_body`, and seawater constants (`density`, `dynamic_viscosity`) are loaded
   exclusively via `kinetra_core.load_liquid("seawater")`.
3. **FL-04b mandatory fluid labels & out-of-model disclosures (V1 / Issue #299 / #304):**
   - Every water verdict and Halo manifest carries `FLUID_BUOYANCY_LABEL`, `FLUID_WATER_DRAG_LABEL`,
     `FLUID_ADDED_MASS_LABEL` (when added mass is active), optional `FLUID_VISUAL_WAVES_LABEL` +
     `FLUID_VISUAL_WAVES_NOTICE` (visual-only, zero physics impact), and all four mandatory
     `이 모델이 보지 않는 것` items (`파도 하중`, `조파 저항`, `슬로싱`, `공동`), validated via
     `require_fluid_model_labels`.
   - L0 hydrostatics precheck is explicitly marked `grade = "L0"` and `is_verdict = False`.
4. **FL-02c Mars declared-water comparison honesty (V5 / Issue #290 / #304 DoD):**
   - The side-by-side Mars water comparison passes through `resolve_planetary_liquid("mars", ...)`
     with an explicit `DeclaredLiquid` (`Badge.DECLARED`), never shadowing cited Earth seawater.
   - Its verdict card and Halo captions carry the exact FL-02c disclosure
     `"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"` (containing `"사용자 선언"`)
     and a `[확인 필요]` warning citing Mars's `surface_liquids.note`.
5. **V4 presentation-vs-physics separation & H1 PlatformTag:**
   - Every recorded preview trajectory and Monte Carlo verdict carries its full 8-component H1
     `PlatformTag` (`os`, `cpu`, `image_digest`, `engine`, `runtime`, `core_build`, `compute`,
     `threads`), identical across Earth and Mars scenes in one run.
   - Presentation-only manifest edits (`question_text`, `camera_preset`, segment durations, visual
     wave overlay toggle) preserve every recorded trajectory SHA-256 hash verbatim
     (`audit_fl05c_v4_presentation_edit`).
   - Cross-platform comparison uses `compare_trajectories` / `compare_verdicts` and honestly returns
     `NOT_COMPARABLE` when platform tags differ (H2 / H5).
"""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections.abc import Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    Frame,
    PlatformTag,
    Project,
    RunEnded,
    RunKind,
    RunStarted,
    Source,
    TrajectoryComparison,
    TrajectoryEvidence,
    Unit,
    check_placement,
    compare_trajectories,
    load_body,
    load_liquid,
    project_hash,
)
from kinetra_core.frames import MAX_SEED
from kinetra_core.liquid_guard import (
    NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
    UNVERIFIED_TAG_KO,
    DeclaredDynamicViscosity,
    DeclaredLiquid,
    DeclaredLiquidDensity,
    ResolvedSurfaceLiquid,
    resolve_planetary_liquid,
)
from kinetra_core.starters import (
    StarterProjectBundle,
    load_starter,
    load_starter_project,
)
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
    assess_trajectory_gravity_scope,
)
from kinetra_engine.export.share_link import (
    ClientRuntime,
    ReplayMode,
    ReplayUrls,
    ShareLinkCodec,
    ShareLinkPayload,
)
from kinetra_engine.fluid.buoyancy import WaterColumn
from kinetra_engine.fluid.model_labels import (
    FLUID_ADDED_MASS_LABEL,
    FLUID_BUOYANCY_LABEL,
    FLUID_OUT_OF_MODEL_HEADING,
    FLUID_OUT_OF_MODEL_ITEMS,
    FLUID_OUT_OF_MODEL_SUMMARY,
    FLUID_VISUAL_WAVES_LABEL,
    FLUID_VISUAL_WAVES_NOTICE,
    FLUID_WATER_DRAG_LABEL,
    FluidLabelDisclosureError,
    attach_fluid_disclosures_to_verdict,
    build_fluid_model_labels,
    require_fluid_model_labels,
)
from kinetra_engine.parts import PartCache
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .asymmetry import (
    DEFAULT_MODEL_EXCLUSIONS_KO,
    MIN_MONTE_CARLO_SAMPLES,
    VerdictAsymmetry,
    classify_verdict_asymmetry,
)
from .failure_cause import FailureCauseReport, classify_failure_causes
from .goal import Goal, GoalResult, Status, evaluate_goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    Verdict,
    VerdictComparison,
    VerdictComparisonResult,
    compare_verdicts,
    goal_hash,
)
from .water_verdict import (
    FLUID_ASSUMPTION_KEYS,
    WATER_FLUID_APPROXIMATION_LABEL,
    WATER_HYDROSTATICS_PRECHECK_LABEL,
    WATER_OUT_OF_MODEL_LABEL,
    HydrostaticPrecheckSummary,
    WaterRun,
    WaterVerdictConfig,
    WaterVerdictReport,
    build_earth_water_basin,
    run_water_verdict,
)

# ---------------------------------------------------------------------------
# Canonical FL-05c constants & V1 / V4 / V5 honesty labels (zero gravity/density literals)
# ---------------------------------------------------------------------------

FL05C_EPISODE_ID: Literal["fl05c-halo-ocean-boat"] = "fl05c-halo-ocean-boat"
FL05C_SCHEMA_VERSION: Literal[1] = 1
FL05C_STARTER_ID: Literal["floating-boat"] = "floating-boat"
FL05C_BOAT_INSTANCE_ID: Literal["boat-1"] = "boat-1"
FL05C_COORDINATE_FRAME: Literal["z_up_right_handed"] = "z_up_right_handed"

FL05C_EARTH_LIQUID_ID: Literal["seawater"] = "seawater"
FL05C_EARTH_BASIN_ID: Literal["earth-seawater-basin"] = "earth-seawater-basin"
FL05C_MARS_DECLARED_LIQUID_ID: Literal["mars-declared-ocean"] = "mars-declared-ocean"
FL05C_MARS_BASIN_ID: Literal["mars-declared-ocean-basin"] = "mars-declared-ocean-basin"

FL05C_SCENE_ORDER: tuple[Literal["earth", "mars"], ...] = ("earth", "mars")

FL05C_SCENE_LABELS_KO: Mapping[str, str] = {
    "earth": "지구 바다(해수)",
    "mars": "화성 선언 수역(비교)",
}

FL05C_PLANET_LABELS_KO: Mapping[str, str] = {
    "earth": "지구",
    "mars": "화성",
}

DEFAULT_FL05C_SEED: int = 202604
"""Deterministic seed for FL-05c nominal previews and Monte Carlo verdicts."""

DEFAULT_FL05C_N_SAMPLES: int = 4
"""Default Monte Carlo sample count per scene (`>= 2`, V1)."""

DEFAULT_FL05C_DURATION_S: float = 2.5
"""Simulated time [s] for the floating-boat starter to rise to waterline and cruise forward."""

DEFAULT_FL05C_TIMESTEP_S: float = 0.002
"""Engine public timestep [s] (`MAX_TIMESTEP_S`, matches `floating-boat.json` replay binding)."""

DEFAULT_FL05C_BASIN_LENGTH_M: float = 60.0
DEFAULT_FL05C_BASIN_WIDTH_M: float = 20.0
DEFAULT_FL05C_BASIN_CENTER_X_M: float = 20.0
DEFAULT_FL05C_SURFACE_ELEVATION_M: float = 1.2
DEFAULT_FL05C_BASIN_DEPTH_M: float = 1.2

DEFAULT_FL05C_TARGET_MIN_X_M: float = 0.85
"""Default forward waypoint threshold [m] placed inside the real 2.5 s floating-boat cruise band."""

DEFAULT_FL05C_TARGET_MAX_X_M: float = 45.0
DEFAULT_FL05C_TARGET_HALF_WIDTH_Y_M: float = 5.0
DEFAULT_FL05C_TARGET_MIN_Z_M: float = 0.4
DEFAULT_FL05C_TARGET_MAX_Z_M: float = 3.0

HALO_SEGMENT_IDS: tuple[Literal["question", "attempt", "verdict_reveal", "end_card"], ...] = (
    "question",
    "attempt",
    "verdict_reveal",
    "end_card",
)
"""Fixed four-segment Halo structure aligned with `apps/studio/src/halo/editor/contract.ts`."""

HALO_SEGMENT_LABELS_KO: Mapping[str, str] = {
    "question": "질문",
    "attempt": "시도",
    "verdict_reveal": "판정 공개",
    "end_card": "엔드카드",
}

DEFAULT_SEGMENT_DURATIONS_S: Mapping[str, float] = {
    "question": 5.0,
    "attempt": 12.0,
    "verdict_reveal": 7.0,
    "end_card": 4.0,
}

DEFAULT_SEGMENT_CAMERA_PRESETS: Mapping[str, str] = {
    "question": "preset-orbit",
    "attempt": "preset-follow",
    "verdict_reveal": "preset-fixed",
    "end_card": "preset-fixed",
}

FL05C_DEFAULT_QUESTION_TEXT: str = (
    "부유 보트(선미 추력기 240 N)가 지구 바다에서 목표 지점까지 갈 수 있을까? "
    "(화성 사용자 선언 수역 비교 포함)"
)

# Canonical V1 / V4 / V5 honesty labels
PREVIEW_NOT_VERDICT_LABEL: str = "1회 실행. 판정이 아닙니다"
SAMPLE_OF_MANY_LABEL: str = "표본 중 하나"
L3_EMPTY_LABEL: str = "실물 검증 없음"
L3_CAPTION_LINE: str = f"L3 {L3_EMPTY_LABEL}"
CAPTION_LOCKED_REASON: str = "판정의 한계와 유체 근사 라벨을 영상에서 뺄 수 없습니다"
V4_TRAJECTORY_MATCH_NOTICE: str = "궤적 해시 같음 · 연출(시각 파도 포함)은 시뮬 궤적을 바꾸지 않았습니다"
V4_TRAJECTORY_MISMATCH_NOTICE: str = "내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다"
ORIGINAL_BOAT_NO_TRADEMARK_LABEL: str = (
    "자체 제작 보트(상표 없음): L-03 floating-boat 기본 형상(부유 선체 박스·선미 추력기)과 "
    "출처가 기록된 지구 해수(ITTC) 및 화성 사용자 선언 수역만 사용했다"
)
MARS_DECLARED_WATER_TAG_KO: str = "사용자 선언"

PLATFORM_TAG_H1_COMPONENTS: tuple[str, ...] = (
    "os",
    "cpu",
    "image_digest",
    "engine",
    "runtime",
    "core_build",
    "compute",
    "threads",
)

FORBIDDEN_HALO_PHRASES: tuple[str, ...] = (
    "현실과 동일",
    "실제와 똑같이",
    "검증됨",
    "보장",
    "성공 확인",
    "에이전트가 가능하다고 판정했습니다",
    "실제 바다와 동일",
    "파도까지 시뮬",
)
"""Forbidden V1 overclaiming phrases for fluid Halo episodes."""

FORBIDDEN_TRADEMARK_TERMS: tuple[str, ...] = (
    "boston whaler",
    "yamaha",
    "mercury marine",
    "sea-doo",
    "zodiac",
    "bayliner",
    "야마하",
    "시두",
)
"""Third-party marine trademarks prohibited in FL-05c assets and copy."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class HaloSegmentId(StrEnum):
    """Fixed 4-segment Halo structure (SC-08 / H-02a)."""

    QUESTION = "question"
    ATTEMPT = "attempt"
    VERDICT_REVEAL = "verdict_reveal"
    END_CARD = "end_card"


# ---------------------------------------------------------------------------
# Internal deterministic helpers
# ---------------------------------------------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _format_percent(value: float) -> str:
    return f"{value * 100.0:.1f}%"


def _dedupe(items: Sequence[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item and item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _find_forbidden(texts: Sequence[str], forbidden: Sequence[str]) -> tuple[str, ...]:
    hits: list[str] = []
    seen: set[str] = set()
    for text in texts:
        folded = text.casefold()
        for phrase in forbidden:
            if phrase.casefold() in folded and phrase not in seen:
                seen.add(phrase)
                hits.append(phrase)
    return tuple(hits)


def _compute_frames_digest(frames: Sequence[Frame]) -> str:
    """Deterministic SHA-256 digest over a recorded `Frame` stream for V4 immutability auditing."""
    payload = [
        {
            "run_id": f.run_id,
            "tick": f.tick,
            "sim_time_s": f.sim_time_s,
            "poses": [
                {
                    "body": p.body,
                    "position": {"x": p.position.x, "y": p.position.y, "z": p.position.z},
                    "orientation": {
                        "x": p.orientation.x,
                        "y": p.orientation.y,
                        "z": p.orientation.z,
                        "w": p.orientation.w,
                    },
                }
                for p in f.poses
            ],
            "events": [e.model_dump(mode="json") for e in f.events],
        }
        for f in frames
    ]
    return _sha256(payload)


def _extract_boat_kinematics(
    frames: Sequence[Frame],
    *,
    body_id: str,
    timestep_s: float,
) -> tuple[float, float, float, float, float, float, float, float, list[tuple[float, float, float]]]:
    """Compute real simulated boat kinematics strictly from recorded MuJoCo frames."""
    if not frames:
        raise ValueError("recorded preview frame stream must not be empty")
    positions: list[tuple[float, float, float]] = []
    for f in frames:
        pose = next((p for p in f.poses if p.body == body_id), None)
        if pose is None:
            raise ValueError(f"boat body {body_id!r} missing from frame tick {f.tick}")
        positions.append((float(pose.position.x), float(pose.position.y), float(pose.position.z)))

    xs = [p[0] for p in positions]
    ys = [p[1] for p in positions]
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

    return (
        xs[0],
        xs[-1],
        max(xs),
        max(abs(y) for y in ys),
        zs[0],
        zs[-1],
        max(zs),
        max_speed,
        positions,
    )


def _format_distribution_summary(assumption_row: Any) -> str:
    dist = assumption_row.distribution
    unit_suffix = "" if assumption_row.value.unit is Unit.ONE else f" {assumption_row.value.unit.value}"
    if dist.kind == "uniform":
        return f"U({dist.low:g}, {dist.high:g}){unit_suffix}"
    if dist.kind == "normal":
        return f"N({dist.mean:g}, {dist.std:g}){unit_suffix}"
    return f"fixed({assumption_row.value.value:g}){unit_suffix}"


# ---------------------------------------------------------------------------
# Data models for FL-05c Ocean Boat Halo bundle & verification
# ---------------------------------------------------------------------------


class FL05cKeyAssumptionRow(_Strict):
    """One key assumption disclosed in FL-05c Halo captions with V5 provenance badge and source."""

    key: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=240)
    value: _Finite
    unit: Unit
    badge: Badge
    badge_label_ko: str = Field(min_length=1, max_length=64)
    distribution_kind: str = Field(min_length=1, max_length=32)
    distribution_summary: str = Field(min_length=1, max_length=160)
    source_ref: str = Field(min_length=1, max_length=600)
    is_fluid: bool
    sampled_in_verdict: bool


class FL05cEnvironmentSnapshot(_Strict):
    """Planet + surface liquid constants loaded from `data/bodies/*.json` and `data/liquids/*.json` / user declaration."""

    planet: Literal["earth", "mars"]
    planet_label_ko: str
    scene_label_ko: str
    gravity_m_per_s2: _Positive
    gravity_badge: Badge
    gravity_source_ref: str
    atmosphere_density_kg_per_m3: _NonNegative
    atmosphere_badge: Badge
    ground_friction_nominal: _Positive
    ground_friction_low: _Positive
    ground_friction_high: _Positive
    ground_friction_badge: Badge
    liquid_id: str
    liquid_name: str
    liquid_density_kg_per_m3: _Positive
    liquid_density_badge: Badge
    liquid_density_badge_label_ko: str
    liquid_density_source_ref: str
    liquid_dynamic_viscosity_pa_s: _Positive
    is_natural_surface_liquid: bool
    override_applied: bool
    planet_surface_liquid_note: str
    non_natural_liquid_notice: str | None = None
    liquid_warnings: tuple[str, ...] = ()
    basin_id: str
    basin_surface_elevation_m: _Positive
    basin_depth_m: _Positive
    basin_length_m: _Positive
    basin_width_m: _Positive

    @model_validator(mode="after")
    def _validate_liquid_honesty(self) -> "FL05cEnvironmentSnapshot":
        if not self.is_natural_surface_liquid:
            if self.liquid_density_badge is not Badge.DECLARED:
                raise ValueError(f"{self.planet}: non-natural surface liquid must carry Badge.DECLARED")
            if self.non_natural_liquid_notice != NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO:
                raise ValueError(
                    f"{self.planet}: non-natural surface liquid must carry FL-02c notice "
                    f"{NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO!r}"
                )
            if not any(UNVERIFIED_TAG_KO in w for w in self.liquid_warnings):
                raise ValueError(f"{self.planet}: non-natural surface liquid must carry a {UNVERIFIED_TAG_KO} warning")
        return self


class FL05cNominalPreviewRecord(_Strict):
    """One deterministic MuJoCo fluid preview run (`RunKind.PREVIEW`, explicitly NOT a verdict)."""

    is_verdict: Literal[False] = False
    badge: Literal["sim"] = "sim"
    run_id: str
    planet: Literal["earth", "mars"]
    liquid_id: str
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    duration_s: _Positive
    timestep_s: _Positive
    frame_count: _PositiveInt
    last_tick: _NonNegativeInt
    end_reason: str
    start_x_m: _Finite
    final_x_m: _Finite
    max_x_m: _Finite
    max_abs_y_m: _NonNegative
    start_z_m: _Finite
    final_z_m: _Finite
    max_z_m: _Finite
    max_speed_m_s: _NonNegative
    goal_result: GoalResult
    failure_causes: FailureCauseReport
    trajectory: TrajectoryEvidence
    frames_digest: _Hash
    gravity_scope_status: str
    within_uniform_gravity_scope: bool
    elapsed_wall_s: _NonNegative
    honesty_label: Literal["1회 실행. 판정이 아닙니다"] = PREVIEW_NOT_VERDICT_LABEL


class FL05cSceneResult(_Strict):
    """Complete verified MuJoCo fluid evidence for one ocean scene (`earth` seawater or `mars` declared water)."""

    scene_id: Literal["earth", "mars"]
    planet: Literal["earth", "mars"]
    scene_label_ko: str
    project_hash: _Hash
    starter_expected_project_hash: _Hash
    placement_finding_count: Literal[0] = 0
    environment: FL05cEnvironmentSnapshot
    hydrostatics: HydrostaticPrecheckSummary
    nominal_preview: FL05cNominalPreviewRecord
    verdict: Verdict
    water_verdict_report: WaterVerdictReport
    asymmetry: VerdictAsymmetry
    key_assumptions: tuple[FL05cKeyAssumptionRow, ...]
    fluid_labels: tuple[str, ...]
    model_labels: tuple[str, ...]
    out_of_model_heading: str = FLUID_OUT_OF_MODEL_HEADING
    out_of_model_disclosures: tuple[str, ...]
    fluid_out_of_model_items: tuple[str, ...]
    visual_waves_enabled: bool
    visual_wave_notice: str | None = None
    share_payload: ShareLinkPayload
    share_urls: ReplayUrls
    verdict_elapsed_wall_s: _NonNegative

    @model_validator(mode="after")
    def _consistent_scene_evidence(self) -> "FL05cSceneResult":
        if self.scene_id != self.planet:
            raise ValueError(f"scene_id {self.scene_id!r} must match planet {self.planet!r}")
        if self.project_hash != self.starter_expected_project_hash:
            raise ValueError(
                f"{self.planet}: project_hash {self.project_hash} does not match starter replay hash "
                f"{self.starter_expected_project_hash}"
            )
        if self.verdict.planet != self.planet or self.nominal_preview.planet != self.planet:
            raise ValueError(f"{self.planet}: planet mismatch across preview/verdict records")
        if self.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
            raise ValueError(f"{self.planet}: V1 requires Monte Carlo n_samples >= {MIN_MONTE_CARLO_SAMPLES}")
        if self.verdict.definition_hash != self.project_hash:
            raise ValueError(f"{self.planet}: verdict.definition_hash must match project_hash")
        if self.hydrostatics.is_verdict is not False or self.hydrostatics.grade != "L0":
            raise ValueError(f"{self.planet}: hydrostatics precheck must remain L0 and is_verdict=False")
        if self.nominal_preview.trajectory.platform != self.verdict.platform:
            raise ValueError(f"{self.planet}: preview and verdict PlatformTag must match within one run (H1)")
        if self.asymmetry.verdict is None or self.asymmetry.platform != self.verdict.platform:
            raise ValueError(f"{self.planet}: VerdictAsymmetry must wrap the live Monte Carlo Verdict")
        if UNIFORM_GRAVITY_LABEL not in self.model_labels:
            raise ValueError(f"{self.planet}: missing mandatory W-06 label {UNIFORM_GRAVITY_LABEL!r}")
        if GRAVITY_OUT_OF_MODEL_ITEM not in self.out_of_model_disclosures:
            raise ValueError(f"{self.planet}: missing mandatory W-06 disclosure {GRAVITY_OUT_OF_MODEL_ITEM!r}")
        require_fluid_model_labels(
            self.model_labels + self.verdict.labels,
            self.fluid_out_of_model_items,
            has_water=True,
            added_mass_enabled=self.water_verdict_report.added_mass_enabled,
            visual_waves_enabled=self.visual_waves_enabled,
            non_natural_planet_liquid=not self.environment.is_natural_surface_liquid,
        )
        if self.share_payload.project_hash != self.project_hash:
            raise ValueError(f"{self.planet}: share_payload.project_hash mismatch")
        if self.share_payload.verdict is None or self.share_payload.trajectory is None:
            raise ValueError(f"{self.planet}: share_payload must attach H1 verdict and trajectory evidence")
        if self.share_payload.trajectory.hash != self.nominal_preview.trajectory.hash:
            raise ValueError(f"{self.planet}: share_payload trajectory hash must match recorded preview trajectory")
        return self


class FL05cHaloCaptionLine(_Strict):
    """One caption line inside a fixed 4-segment Halo composition with V1 lock semantics."""

    id: str = Field(min_length=1, max_length=120)
    segment_id: HaloSegmentId
    role: Literal[
        "question",
        "sample_label",
        "scene_metric",
        "hydrostatics_l0",
        "failure_cause",
        "verdict_probability",
        "verdict_code",
        "assumption",
        "fluid_model_label",
        "fluid_out_of_model",
        "declared_water_notice",
        "visual_wave_notice",
        "gravity_model_label",
        "platform_tag",
        "l3_notice",
        "provenance_notice",
        "attempt_count",
        "project_meta",
    ]
    text: str = Field(min_length=1, max_length=500)
    editable: bool
    locked: bool
    disableable: bool
    lock_reason: str | None = None
    badge: Badge | None = None
    unit: str | None = None

    @model_validator(mode="after")
    def _lock_consistency(self) -> "FL05cHaloCaptionLine":
        if self.locked and self.disableable:
            raise ValueError(f"caption {self.id!r}: locked V1 caption cannot be disableable")
        if self.locked and not self.lock_reason:
            raise ValueError(f"caption {self.id!r}: locked V1 caption requires lock_reason")
        return self


class FL05cHaloSegmentSpec(_Strict):
    """One segment in the fixed 4-segment Halo composition (`question`, `attempt`, `verdict_reveal`, `end_card`)."""

    id: HaloSegmentId
    label_ko: str
    start_s: _NonNegative
    end_s: _Positive
    duration_s: _Positive
    camera_preset_id: str = Field(min_length=1, max_length=64)
    captions: tuple[FL05cHaloCaptionLine, ...]

    @model_validator(mode="after")
    def _timing_consistent(self) -> "FL05cHaloSegmentSpec":
        if not math.isclose(self.end_s - self.start_s, self.duration_s, rel_tol=0.0, abs_tol=1e-6):
            raise ValueError(f"segment {self.id.value}: end_s - start_s must equal duration_s")
        if not self.captions:
            raise ValueError(f"segment {self.id.value}: must contain at least one caption line")
        return self


class FL05cHaloManifest(_Strict):
    """Fixed 4-segment fluid Halo bundle manifest ready for H-02d / H-03a export without modifying physics."""

    schema_version: Literal[1] = FL05C_SCHEMA_VERSION
    episode_id: Literal["fl05c-halo-ocean-boat"] = FL05C_EPISODE_ID
    coordinate_frame: Literal["z_up_right_handed"] = FL05C_COORDINATE_FRAME
    starter_id: Literal["floating-boat"] = FL05C_STARTER_ID
    project_name: str
    question_text: str
    visual_waves_enabled: bool
    total_duration_s: _Positive
    segments: tuple[FL05cHaloSegmentSpec, ...]
    trajectory_hashes: dict[str, _Hash]
    frames_digests: dict[str, _Hash]
    verdict_summary_by_scene: dict[str, dict[str, Any]]
    platform: PlatformTag
    platform_summary: str
    original_boat_notice: str = ORIGINAL_BOAT_NO_TRADEMARK_LABEL
    l3_notice: str = L3_CAPTION_LINE
    v4_notice: str = V4_TRAJECTORY_MATCH_NOTICE
    manifest_hash: _Hash

    @model_validator(mode="after")
    def _validate_fixed_four_segments(self) -> "FL05cHaloManifest":
        seg_ids = tuple(s.id.value for s in self.segments)
        if seg_ids != HALO_SEGMENT_IDS:
            raise ValueError(
                f"Halo manifest must use fixed 4-segment order {HALO_SEGMENT_IDS}, got {seg_ids}"
            )
        if "earth" not in self.trajectory_hashes or "earth" not in self.frames_digests:
            raise ValueError("trajectory_hashes and frames_digests must cover the earth ocean scene")
        return self


class FL05cCheckReport(_Strict):
    """Structured V1 / V4 / V5 / H1 / FL-04b / FL-02c verification report for an FL-05c bundle."""

    passed: bool
    earth_ocean_present_ok: bool
    mars_comparison_present_ok: bool
    v1_honest_verdicts_ok: bool
    v1_mandatory_captions_locked_ok: bool
    v1_no_forbidden_phrases_ok: bool
    fl04b_fluid_labels_ok: bool
    fl02c_mars_declared_water_ok: bool
    v4_trajectory_integrity_ok: bool
    v5_original_no_trademark_ok: bool
    v5_clean_provenance_ok: bool
    h1_platform_tag_consistent_ok: bool
    share_links_roundtrip_ok: bool
    cross_scene_physics_distinct_ok: bool
    violations: tuple[str, ...] = ()
    notice: str


class FL05cV4EditAuditReport(_Strict):
    """Result of applying presentation-only edits (including visual wave toggle) and auditing V4 trajectory immutability."""

    passed: bool
    presentation_changed: bool
    physics_unchanged: bool
    before_manifest_hash: _Hash
    after_manifest_hash: _Hash
    before_trajectory_hashes: dict[str, _Hash]
    after_trajectory_hashes: dict[str, _Hash]
    mismatched_scenes: tuple[str, ...] = ()
    notice: str


class FL05cCrossRunComparison(_Strict):
    """Honest H1/H2/H5 comparison between two FL-05c ocean boat Halo bundles."""

    same_platform: bool
    all_matched: bool
    trajectory_comparisons: dict[str, TrajectoryComparison]
    verdict_comparisons: dict[str, VerdictComparisonResult]
    notice: str


class FL05cOceanBoatHaloBundle(_Strict):
    """Complete reproducible FL-05c ocean boat Halo bundle (Earth seawater + optional Mars declared-water comparison)."""

    schema_version: Literal[1] = FL05C_SCHEMA_VERSION
    episode_id: Literal["fl05c-halo-ocean-boat"] = FL05C_EPISODE_ID
    starter_id: Literal["floating-boat"] = FL05C_STARTER_ID
    starter_name: str
    goal: Goal
    goal_hash: _Hash
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    n_samples: Annotated[int, Field(strict=True, ge=MIN_MONTE_CARLO_SAMPLES)]
    duration_s: _Positive
    timestep_s: _Positive
    added_mass_enabled: bool
    visual_waves_enabled: bool
    platform: PlatformTag
    earth_scene: FL05cSceneResult
    mars_comparison: FL05cSceneResult | None
    scenes: dict[Literal["earth", "mars"], FL05cSceneResult]
    manifest: FL05cHaloManifest
    verification: FL05cCheckReport
    total_wall_time_s: _NonNegative
    honesty_labels: tuple[str, ...]

    @model_validator(mode="after")
    def _validate_bundle_consistency(self) -> "FL05cOceanBoatHaloBundle":
        if "earth" not in self.scenes or self.scenes["earth"] != self.earth_scene:
            raise ValueError("scenes['earth'] must match earth_scene")
        if self.mars_comparison is not None:
            if "mars" not in self.scenes or self.scenes["mars"] != self.mars_comparison:
                raise ValueError("scenes['mars'] must match mars_comparison")
        elif "mars" in self.scenes:
            raise ValueError("scenes['mars'] present when mars_comparison is None")
        for scene_id, result in self.scenes.items():
            if result.verdict.platform != self.platform:
                raise ValueError(f"{scene_id}: verdict PlatformTag differs from bundle.platform (H1)")
            if result.nominal_preview.trajectory.platform != self.platform:
                raise ValueError(f"{scene_id}: trajectory PlatformTag differs from bundle.platform (H1)")
        if self.manifest.platform != self.platform:
            raise ValueError("manifest.platform must match bundle.platform (H1)")
        return self


# ---------------------------------------------------------------------------
# Public goal, liquid, platform, manifest, builder, and verifier functions
# ---------------------------------------------------------------------------


def build_fl05c_ocean_boat_goal(
    *,
    target_min_x_m: float = DEFAULT_FL05C_TARGET_MIN_X_M,
    target_max_x_m: float = DEFAULT_FL05C_TARGET_MAX_X_M,
    half_width_y_m: float = DEFAULT_FL05C_TARGET_HALF_WIDTH_Y_M,
    min_z_m: float = DEFAULT_FL05C_TARGET_MIN_Z_M,
    max_z_m: float = DEFAULT_FL05C_TARGET_MAX_Z_M,
) -> Goal:
    """Build the canonical J-02a `Goal` for FL-05c ocean boat waypoint navigation."""
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "reach-ocean-waypoint",
                    "instance": FL05C_BOAT_INSTANCE_ID,
                    "region": {
                        "min": {"x": target_min_x_m, "y": -half_width_y_m, "z": min_z_m},
                        "max": {"x": target_max_x_m, "y": half_width_y_m, "z": max_z_m},
                    },
                },
                {"kind": "no_break", "id": "hull-intact"},
            ]
        }
    )


def build_mars_declared_ocean_liquid(
    *,
    liquids_directory: Path | None = None,
    declared_by: str = "kinetra-fl05c-demo",
    declared_at: str = "2026-12-09T00:00:00Z",
) -> DeclaredLiquid:
    """Construct the user-declared Mars comparison liquid (`Badge.DECLARED`, zero hardcoded density literals).

    Reads seawater's physical magnitude dynamically from `data/liquids/seawater.json` so the Mars
    comparison holds the fluid properties equal to Earth's seawater while explicitly tagging the
    Mars liquid as `Badge.DECLARED` (`사용자 선언`) with non-cited provenance per FL-02c.
    """
    ref_seawater = load_liquid(FL05C_EARTH_LIQUID_ID, directory=liquids_directory)
    decl_source = Source(
        ref=(
            "User-declared hypothetical surface liquid on Mars for FL-05c side-by-side comparison "
            "(properties matched by user declaration to compare planetary gravity effects)"
        ),
        declared_by=declared_by,
        declared_at=declared_at,
    )
    return DeclaredLiquid(
        id=FL05C_MARS_DECLARED_LIQUID_ID,
        name="화성 사용자 선언 수역 액체",
        density=DeclaredLiquidDensity(
            value=ref_seawater.density.value,
            unit=Unit.KG_PER_M3,
            badge=Badge.DECLARED,
            source=decl_source,
        ),
        dynamic_viscosity=DeclaredDynamicViscosity(
            value=ref_seawater.dynamic_viscosity.value,
            unit=Unit.PA_S,
            badge=Badge.DECLARED,
            source=decl_source,
        ),
        note="화성 표면에 자연 액체 바다가 없으므로 비교 장면을 위해 사용자가 직접 선언한 수역이다",
    )


def format_platform_tag_summary(platform: PlatformTag) -> str:
    """Build a concise, deterministic H1 platform-tag summary line for Halo captions."""
    return (
        f"{platform.os.kind}/{platform.cpu.architecture} · "
        f"{platform.engine.name} {platform.engine.version} · "
        f"{platform.compute.integrator} dt={platform.compute.timestep_s:g} s · "
        f"threads={platform.threads.physics}/{platform.threads.solver}"
    )


def _build_key_assumptions(
    water_report: WaterVerdictReport,
) -> tuple[FL05cKeyAssumptionRow, ...]:
    sampled_set = set(water_report.verdict.sampled)
    rows: list[FL05cKeyAssumptionRow] = []
    for row in water_report.assumptions:
        rows.append(
            FL05cKeyAssumptionRow(
                key=row.key,
                label=row.label,
                value=float(row.value.value),
                unit=row.value.unit,
                badge=row.value.badge,
                badge_label_ko=BADGE_LABEL_KO[row.value.badge],
                distribution_kind=row.distribution.kind,
                distribution_summary=_format_distribution_summary(row),
                source_ref=row.value.source.ref,
                is_fluid=row.key in FLUID_ASSUMPTION_KEYS,
                sampled_in_verdict=row.key in sampled_set,
            )
        )
    return tuple(rows)


def _build_halo_manifest(
    *,
    project_name: str,
    question_text: str,
    scenes: Mapping[Literal["earth", "mars"], FL05cSceneResult],
    platform: PlatformTag,
    visual_waves_enabled: bool,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> FL05cHaloManifest:
    """Assemble the fixed 4-segment fluid Halo manifest strictly from recorded runs & verdicts (read-only V4)."""
    durations = {**DEFAULT_SEGMENT_DURATIONS_S, **(dict(segment_durations_s) if segment_durations_s else {})}
    presets = {**DEFAULT_SEGMENT_CAMERA_PRESETS, **(dict(camera_presets) if camera_presets else {})}
    platform_summary = format_platform_tag_summary(platform)
    ordered_scene_ids = tuple(sid for sid in FL05C_SCENE_ORDER if sid in scenes)
    earth = scenes["earth"]
    mars = scenes.get("mars")

    # 1. question segment
    question_captions: list[FL05cHaloCaptionLine] = [
        FL05cHaloCaptionLine(
            id="caption-question-headline",
            segment_id=HaloSegmentId.QUESTION,
            role="question",
            text=question_text,
            editable=True,
            locked=False,
            disableable=False,
            badge=Badge.DECLARED if question_text != FL05C_DEFAULT_QUESTION_TEXT else Badge.DEFAULT,
        ),
        FL05cHaloCaptionLine(
            id="caption-question-original-boat",
            segment_id=HaloSegmentId.QUESTION,
            role="provenance_notice",
            text=ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.DECLARED,
        ),
    ]
    if mars is not None:
        question_captions.append(
            FL05cHaloCaptionLine(
                id="caption-question-mars-declared-water",
                segment_id=HaloSegmentId.QUESTION,
                role="declared_water_notice",
                text=(
                    f"화성 비교 수역({MARS_DECLARED_WATER_TAG_KO}): "
                    f"{NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO}"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.DECLARED,
            )
        )

    # 2. attempt segment (Earth seawater + optional Mars declared-water comparison)
    attempt_captions: list[FL05cHaloCaptionLine] = [
        FL05cHaloCaptionLine(
            id="caption-attempt-sample-honesty",
            segment_id=HaloSegmentId.ATTEMPT,
            role="sample_label",
            text=f"{SAMPLE_OF_MANY_LABEL} · {PREVIEW_NOT_VERDICT_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.SIM,
        ),
    ]
    for scene_id in ordered_scene_ids:
        res = scenes[scene_id]
        prev = res.nominal_preview
        env = res.environment
        hydro = res.hydrostatics
        attempt_captions.append(
            FL05cHaloCaptionLine(
                id=f"caption-attempt-metric-{scene_id}",
                segment_id=HaloSegmentId.ATTEMPT,
                role="scene_metric",
                text=(
                    f"{res.scene_label_ko}: 이동 x={prev.final_x_m:.3f} m (최대 {prev.max_x_m:.3f} m), "
                    f"최고속도 {prev.max_speed_m_s:.2f} m/s, "
                    f"중력 {env.gravity_m_per_s2:g} m/s^2 ({BADGE_LABEL_KO[env.gravity_badge]}), "
                    f"액체 밀도 {env.liquid_density_kg_per_m3:g} kg/m^3 ({env.liquid_density_badge_label_ko}), "
                    f"명목 실행 {prev.goal_result.status.label_ko} [{SAMPLE_OF_MANY_LABEL}]"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.SIM,
                unit="m",
            )
        )
        draft_txt = "없음" if hydro.equilibrium_draft is None else f"{hydro.equilibrium_draft:.3f} m"
        attempt_captions.append(
            FL05cHaloCaptionLine(
                id=f"caption-attempt-hydrostatics-{scene_id}",
                segment_id=HaloSegmentId.ATTEMPT,
                role="hydrostatics_l0",
                text=(
                    f"{res.scene_label_ko} L0 정역학 사전 점검(판정 아님): "
                    f"부양={'가능' if hydro.floats else '침몰'}, 평형 흘수 {draft_txt}, "
                    f"최소 경심높이 GM={hydro.gm_min:.3f} m"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.DECLARED,
                unit="m",
            )
        )
        if not env.is_natural_surface_liquid and env.non_natural_liquid_notice is not None:
            attempt_captions.append(
                FL05cHaloCaptionLine(
                    id=f"caption-attempt-declared-water-{scene_id}",
                    segment_id=HaloSegmentId.ATTEMPT,
                    role="declared_water_notice",
                    text=f"{res.scene_label_ko}: {env.non_natural_liquid_notice}",
                    editable=False,
                    locked=True,
                    disableable=False,
                    lock_reason=CAPTION_LOCKED_REASON,
                    badge=Badge.DECLARED,
                )
            )
        if prev.goal_result.status is Status.FAILED:
            if prev.failure_causes.causes:
                c0 = prev.failure_causes.causes[0]
                fc_text = (
                    f"{res.scene_label_ko} 명목 실패 관측: {c0.kind} (t={c0.time_s:.3f} s, "
                    f"여유비 {c0.margin_ratio:.3f}, 시뮬)"
                )
            else:
                fc_text = (
                    f"{res.scene_label_ko} 명목 실패: 목표 수역 지점 미도달 "
                    f"(t={prev.failure_causes.failure_time_s or prev.duration_s:.3f} s, 시뮬)"
                )
            attempt_captions.append(
                FL05cHaloCaptionLine(
                    id=f"caption-attempt-failure-{scene_id}",
                    segment_id=HaloSegmentId.ATTEMPT,
                    role="failure_cause",
                    text=fc_text,
                    editable=False,
                    locked=True,
                    disableable=False,
                    lock_reason=CAPTION_LOCKED_REASON,
                    badge=Badge.SIM,
                    unit="s",
                )
            )
    if visual_waves_enabled:
        attempt_captions.append(
            FL05cHaloCaptionLine(
                id="caption-attempt-visual-waves",
                segment_id=HaloSegmentId.ATTEMPT,
                role="visual_wave_notice",
                text=f"{FLUID_VISUAL_WAVES_LABEL} · {FLUID_VISUAL_WAVES_NOTICE}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            )
        )

    # 3. verdict_reveal segment (p_success, 95% Wilson CI, fluid labels, out-of-model, assumptions, H1, L3)
    verdict_captions: list[FL05cHaloCaptionLine] = []
    for scene_id in ordered_scene_ids:
        res = scenes[scene_id]
        v = res.verdict
        if v.p_success is not None and v.ci_low is not None and v.ci_high is not None:
            prob_text = (
                f"{res.scene_label_ko} ({res.asymmetry.category.value}): "
                f"p_success = {_format_percent(v.p_success)} "
                f"[95% Wilson CI {_format_percent(v.ci_low)}, {_format_percent(v.ci_high)}] "
                f"(n = {v.n_samples}, 성공 {v.n_met}/{v.n_met + v.n_failed}, 시뮬)"
            )
        else:
            prob_text = (
                f"{res.scene_label_ko} ({res.asymmetry.category.value}): "
                f"p_success 미산출 (판단 불가 {v.n_undetermined}/{v.n_samples}, 시뮬)"
            )
        verdict_captions.append(
            FL05cHaloCaptionLine(
                id=f"caption-verdict-prob-{scene_id}",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="verdict_probability",
                text=prob_text,
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.SIM,
            )
        )

    # Mandatory FL-04b fluid approximation labels
    fluid_label_parts = list(earth.fluid_labels)
    if visual_waves_enabled and FLUID_VISUAL_WAVES_LABEL not in fluid_label_parts:
        fluid_label_parts.append(FLUID_VISUAL_WAVES_LABEL)
    verdict_captions.append(
        FL05cHaloCaptionLine(
            id="caption-verdict-fluid-labels",
            segment_id=HaloSegmentId.VERDICT_REVEAL,
            role="fluid_model_label",
            text=" · ".join(fluid_label_parts),
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        )
    )
    verdict_captions.append(
        FL05cHaloCaptionLine(
            id="caption-verdict-fluid-out-of-model",
            segment_id=HaloSegmentId.VERDICT_REVEAL,
            role="fluid_out_of_model",
            text=FLUID_OUT_OF_MODEL_SUMMARY,
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        )
    )
    if visual_waves_enabled:
        verdict_captions.append(
            FL05cHaloCaptionLine(
                id="caption-verdict-visual-waves",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="visual_wave_notice",
                text=FLUID_VISUAL_WAVES_NOTICE,
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            )
        )
    if mars is not None:
        verdict_captions.append(
            FL05cHaloCaptionLine(
                id="caption-verdict-mars-declared-water",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="declared_water_notice",
                text=(
                    f"화성 비교 수역({MARS_DECLARED_WATER_TAG_KO}): "
                    f"{NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO}"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.DECLARED,
            )
        )

    # Key assumptions (Earth seawater scene: hull_density + fluid assumptions + ground_friction)
    for row in earth.key_assumptions:
        unit_suffix = "" if row.unit is Unit.ONE else f" {row.unit.value}"
        verdict_captions.append(
            FL05cHaloCaptionLine(
                id=f"caption-verdict-assumption-{row.key}",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="assumption",
                text=(
                    f"핵심 가정 · {row.label}: {row.value:g}{unit_suffix} "
                    f"({row.distribution_summary}, {row.badge_label_ko})"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=row.badge,
                unit=None if row.unit is Unit.ONE else row.unit.value,
            )
        )

    verdict_captions.extend(
        [
            FL05cHaloCaptionLine(
                id="caption-verdict-uniform-gravity",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="gravity_model_label",
                text=f"{UNIFORM_GRAVITY_LABEL} · 모델 밖: {GRAVITY_OUT_OF_MODEL_ITEM}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            ),
            FL05cHaloCaptionLine(
                id="caption-verdict-platform-tag",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="platform_tag",
                text=f"플랫폼 태그(H1): {platform_summary}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            ),
            FL05cHaloCaptionLine(
                id="caption-verdict-l3",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="l3_notice",
                text=L3_CAPTION_LINE,
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            ),
        ]
    )

    # 4. end_card segment
    total_mc_samples = sum(scenes[sid].verdict.n_samples for sid in ordered_scene_ids)
    total_mc_met = sum(scenes[sid].verdict.n_met for sid in ordered_scene_ids)
    total_mc_failed = sum(scenes[sid].verdict.n_failed for sid in ordered_scene_ids)
    code_summary = " / ".join(
        f"{scenes[sid].scene_label_ko} {scenes[sid].asymmetry.category.value}" for sid in ordered_scene_ids
    )
    end_card_captions: list[FL05cHaloCaptionLine] = [
        FL05cHaloCaptionLine(
            id="caption-endcard-verdict-codes",
            segment_id=HaloSegmentId.END_CARD,
            role="verdict_code",
            text=f"해양 보트 판정 요약: {code_summary}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.SIM,
        ),
        FL05cHaloCaptionLine(
            id="caption-endcard-attempt-count",
            segment_id=HaloSegmentId.END_CARD,
            role="attempt_count",
            text=(
                f"총 몬테카를로 표본 {total_mc_samples}건 "
                f"(성공 {total_mc_met}건 · 실패 {total_mc_failed}건, 시뮬)"
            ),
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.SIM,
            unit="건",
        ),
        FL05cHaloCaptionLine(
            id="caption-endcard-fluid-approx",
            segment_id=HaloSegmentId.END_CARD,
            role="fluid_model_label",
            text=f"{WATER_FLUID_APPROXIMATION_LABEL} · {FLUID_OUT_OF_MODEL_SUMMARY}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        ),
        FL05cHaloCaptionLine(
            id="caption-endcard-l3",
            segment_id=HaloSegmentId.END_CARD,
            role="l3_notice",
            text=L3_CAPTION_LINE,
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        ),
        FL05cHaloCaptionLine(
            id="caption-endcard-meta",
            segment_id=HaloSegmentId.END_CARD,
            role="project_meta",
            text=f"{project_name} · 지구 해수 + 화성 사용자 선언 수역 비교 · {ORIGINAL_BOAT_NO_TRADEMARK_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        ),
    ]

    captions_by_segment: dict[HaloSegmentId, tuple[FL05cHaloCaptionLine, ...]] = {
        HaloSegmentId.QUESTION: tuple(question_captions),
        HaloSegmentId.ATTEMPT: tuple(attempt_captions),
        HaloSegmentId.VERDICT_REVEAL: tuple(verdict_captions),
        HaloSegmentId.END_CARD: tuple(end_card_captions),
    }

    cursor = 0.0
    segments: list[FL05cHaloSegmentSpec] = []
    for seg_id_str in HALO_SEGMENT_IDS:
        seg_id = HaloSegmentId(seg_id_str)
        dur = float(durations[seg_id_str])
        if not math.isfinite(dur) or dur <= 0.0:
            raise ValueError(f"segment {seg_id_str!r} duration must be finite and > 0, got {dur!r}")
        start_s = round(cursor, 6)
        end_s = round(cursor + dur, 6)
        segments.append(
            FL05cHaloSegmentSpec(
                id=seg_id,
                label_ko=HALO_SEGMENT_LABELS_KO[seg_id_str],
                start_s=start_s,
                end_s=end_s,
                duration_s=round(end_s - start_s, 6),
                camera_preset_id=str(presets[seg_id_str]),
                captions=captions_by_segment[seg_id],
            )
        )
        cursor = end_s

    total_duration_s = round(cursor, 6)
    trajectory_hashes = {sid: scenes[sid].nominal_preview.trajectory.hash for sid in ordered_scene_ids}
    frames_digests = {sid: scenes[sid].nominal_preview.frames_digest for sid in ordered_scene_ids}
    verdict_summary_by_scene = {
        sid: {
            "planet": scenes[sid].planet,
            "liquid_id": scenes[sid].environment.liquid_id,
            "is_natural_surface_liquid": scenes[sid].environment.is_natural_surface_liquid,
            "liquid_badge": scenes[sid].environment.liquid_density_badge.value,
            "category": scenes[sid].asymmetry.category.value,
            "p_success": scenes[sid].verdict.p_success,
            "ci_low": scenes[sid].verdict.ci_low,
            "ci_high": scenes[sid].verdict.ci_high,
            "ci_method": scenes[sid].verdict.ci_method,
            "n_samples": scenes[sid].verdict.n_samples,
            "n_met": scenes[sid].verdict.n_met,
            "n_failed": scenes[sid].verdict.n_failed,
            "n_undetermined": scenes[sid].verdict.n_undetermined,
            "final_x_m": scenes[sid].nominal_preview.final_x_m,
            "share_web_url": scenes[sid].share_urls.web_url,
            "share_payload_hash": scenes[sid].share_urls.payload_hash,
        }
        for sid in ordered_scene_ids
    }

    manifest_core = {
        "schema_version": FL05C_SCHEMA_VERSION,
        "episode_id": FL05C_EPISODE_ID,
        "coordinate_frame": FL05C_COORDINATE_FRAME,
        "starter_id": FL05C_STARTER_ID,
        "project_name": project_name,
        "question_text": question_text,
        "visual_waves_enabled": visual_waves_enabled,
        "total_duration_s": total_duration_s,
        "segments": [s.model_dump(mode="json") for s in segments],
        "trajectory_hashes": trajectory_hashes,
        "frames_digests": frames_digests,
        "verdict_summary_by_scene": verdict_summary_by_scene,
        "platform": platform.model_dump(mode="json"),
        "platform_summary": platform_summary,
        "original_boat_notice": ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
        "l3_notice": L3_CAPTION_LINE,
        "v4_notice": V4_TRAJECTORY_MATCH_NOTICE,
    }
    return FL05cHaloManifest(
        schema_version=FL05C_SCHEMA_VERSION,
        episode_id=FL05C_EPISODE_ID,
        coordinate_frame=FL05C_COORDINATE_FRAME,
        starter_id=FL05C_STARTER_ID,
        project_name=project_name,
        question_text=question_text,
        visual_waves_enabled=visual_waves_enabled,
        total_duration_s=total_duration_s,
        segments=tuple(segments),
        trajectory_hashes=trajectory_hashes,
        frames_digests=frames_digests,
        verdict_summary_by_scene=verdict_summary_by_scene,
        platform=platform,
        platform_summary=platform_summary,
        original_boat_notice=ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
        l3_notice=L3_CAPTION_LINE,
        v4_notice=V4_TRAJECTORY_MATCH_NOTICE,
        manifest_hash=_sha256(manifest_core),
    )


def verify_fl05c_ocean_boat_halo(
    bundle_or_scenes: FL05cOceanBoatHaloBundle | Mapping[Literal["earth", "mars"], FL05cSceneResult],
    *,
    manifest: FL05cHaloManifest | None = None,
    starter: StarterProjectBundle | None = None,
    share_codec: ShareLinkCodec | None = None,
    require_mars_comparison: bool = True,
) -> FL05cCheckReport:
    """Verify every V1, V4, V5, H1, FL-04b, and FL-02c invariant on an FL-05c ocean boat Halo bundle."""
    if isinstance(bundle_or_scenes, FL05cOceanBoatHaloBundle):
        scenes = bundle_or_scenes.scenes
        active_manifest = bundle_or_scenes.manifest if manifest is None else manifest
        expected_platform = bundle_or_scenes.platform
    else:
        scenes = bundle_or_scenes
        if manifest is None:
            raise ValueError("manifest is required when passing a scenes mapping directly")
        active_manifest = manifest
        expected_platform = manifest.platform

    starter_bundle = load_starter(FL05C_STARTER_ID) if starter is None else starter
    codec = ShareLinkCodec() if share_codec is None else share_codec

    violations: list[str] = []

    # 1. Earth ocean scene present & Mars comparison check
    earth_present_ok = "earth" in scenes
    if not earth_present_ok:
        violations.append("지구 바다(earth) 시뮬레이션 장면이 누락됐다")

    mars_present_ok = "mars" in scenes if require_mars_comparison else True
    if require_mars_comparison and "mars" not in scenes:
        violations.append("화성 선언 수역 비교 장면(mars)이 누락됐다")

    # 2. H1 PlatformTag completeness and uniformity across all scenes and manifest
    h1_ok = True
    platform_dict = expected_platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        if comp not in platform_dict:
            h1_ok = False
            violations.append(f"H1 PlatformTag 구성요소 누락: {comp}")
    for sid, res in scenes.items():
        if res.verdict.platform != expected_platform or res.nominal_preview.trajectory.platform != expected_platform:
            h1_ok = False
            violations.append(f"{sid}: PlatformTag가 번들 플랫폼 태그와 다르다")
    if active_manifest.platform != expected_platform:
        h1_ok = False
        violations.append("manifest.platform이 번들 플랫폼 태그와 다르다")

    # 3. V1 honest verdicts (n_samples >= 2, Wilson CI, preview is_verdict=False, L0 hydrostatics not verdict)
    v1_verdicts_ok = True
    for sid, res in scenes.items():
        if res.nominal_preview.is_verdict is not False:
            v1_verdicts_ok = False
            violations.append(f"{sid}: nominal preview가 is_verdict=False가 아니다")
        if res.hydrostatics.is_verdict is not False or res.hydrostatics.grade != "L0":
            v1_verdicts_ok = False
            violations.append(f"{sid}: L0 정역학 사전 점검이 판정과 분리돼 있지 않다")
        if res.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
            v1_verdicts_ok = False
            violations.append(f"{sid}: 몬테카를로 표본 수가 {MIN_MONTE_CARLO_SAMPLES} 미만이다")
        if res.verdict.ci_method != "wilson_95" or res.verdict.badge != "sim":
            v1_verdicts_ok = False
            violations.append(f"{sid}: 판정 배지 또는 95% Wilson CI 형식이 올바르지 않다")
        if UNIFORM_GRAVITY_LABEL not in res.model_labels:
            v1_verdicts_ok = False
            violations.append(f"{sid}: W-06 균일 중력 모델 라벨이 누락됐다")
        if not res.key_assumptions:
            v1_verdicts_ok = False
            violations.append(f"{sid}: 핵심 가정표가 비어 있다")

    # 4. FL-04b mandatory fluid labels & out-of-model disclosures across scenes and manifest
    fl04b_ok = True
    all_lines = [line for seg in active_manifest.segments for line in seg.captions]
    all_caption_texts = [line.text for line in all_lines]
    reveal_seg = next((s for s in active_manifest.segments if s.id is HaloSegmentId.VERDICT_REVEAL), None)
    end_seg = next((s for s in active_manifest.segments if s.id is HaloSegmentId.END_CARD), None)
    reveal_texts = [c.text for c in reveal_seg.captions] if reveal_seg is not None else []

    for sid, res in scenes.items():
        try:
            require_fluid_model_labels(
                res.model_labels + res.verdict.labels,
                res.fluid_out_of_model_items,
                has_water=True,
                added_mass_enabled=res.water_verdict_report.added_mass_enabled,
                visual_waves_enabled=res.visual_waves_enabled,
                non_natural_planet_liquid=not res.environment.is_natural_surface_liquid,
            )
        except FluidLabelDisclosureError as exc:
            fl04b_ok = False
            violations.append(f"{sid}: FL-04b 유체 라벨·모델 밖 공시 누락: {exc}")

    earth_added_mass = scenes["earth"].water_verdict_report.added_mass_enabled if "earth" in scenes else True
    try:
        require_fluid_model_labels(
            reveal_texts,
            reveal_texts,
            has_water=True,
            added_mass_enabled=earth_added_mass,
            visual_waves_enabled=active_manifest.visual_waves_enabled,
            non_natural_planet_liquid="mars" in scenes,
        )
    except FluidLabelDisclosureError as exc:
        fl04b_ok = False
        violations.append(f"verdict_reveal 자막 FL-04b 공시 누락: {exc}")

    if active_manifest.visual_waves_enabled and not any(FLUID_VISUAL_WAVES_NOTICE in t for t in all_caption_texts):
        fl04b_ok = False
        violations.append(f"시각 전용 파도 고지 '{FLUID_VISUAL_WAVES_NOTICE}'가 자막에 누락됐다")

    # 5. FL-02c Mars declared-water disclosure ("사용자 선언" + exact FL-02c notice)
    fl02c_ok = True
    if "mars" in scenes:
        mars_res = scenes["mars"]
        if mars_res.environment.is_natural_surface_liquid is not False:
            fl02c_ok = False
            violations.append("화성 비교 수역이 자연 액체로 잘못 표시됐다")
        if mars_res.environment.liquid_density_badge is not Badge.DECLARED:
            fl02c_ok = False
            violations.append("화성 비교 수역 밀도 배지가 '사용자 선언'(Badge.DECLARED)이 아니다")
        if mars_res.environment.non_natural_liquid_notice != NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO:
            fl02c_ok = False
            violations.append("화성 비교 수역에 FL-02c 비자연 액체 고지 문구가 누락됐다")
        if not any(MARS_DECLARED_WATER_TAG_KO in t and NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in t for t in all_caption_texts):
            fl02c_ok = False
            violations.append("Halo 자막에 화성 비교 수역의 '사용자 선언' 및 FL-02c 근거 없음 고지가 누락됐다")

    # 6. V1 mandatory captions locked & present
    v1_captions_ok = True
    for line in all_lines:
        if line.role != "question" and (not line.locked or line.disableable):
            v1_captions_ok = False
            violations.append(f"필수 V1 자막 '{line.id}'가 잠겨 있지 않거나 끌 수 있다")
    if reveal_seg is None or not any("p_success" in c.text and "95% Wilson CI" in c.text for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 p_success 및 95% Wilson CI 자막이 누락됐다")
    if reveal_seg is None or not any(L3_EMPTY_LABEL in c.text for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 L3 '실물 검증 없음' 자막이 누락됐다")
    if end_seg is None or not any(L3_EMPTY_LABEL in c.text for c in end_seg.captions):
        v1_captions_ok = False
        violations.append("end_card 구간에 L3 '실물 검증 없음' 자막이 누락됐다")
    if reveal_seg is None or not any(c.role == "assumption" for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 핵심 가정 자막이 누락됐다")

    # 7. V1 no forbidden overclaiming phrases
    forbidden_hits = _find_forbidden(all_caption_texts, FORBIDDEN_HALO_PHRASES)
    v1_no_forbidden_ok = len(forbidden_hits) == 0
    if not v1_no_forbidden_ok:
        violations.append(f"금지된 V1 과장 문구 발견: {', '.join(forbidden_hits)}")

    # 8. V4 trajectory hash integrity between recorded scenes and manifest
    v4_ok = True
    for sid, res in scenes.items():
        if active_manifest.trajectory_hashes.get(sid) != res.nominal_preview.trajectory.hash:
            v4_ok = False
            violations.append(f"{sid}: 매니페스트 궤적 해시가 기록된 프리뷰 궤적 해시와 다르다")
        if active_manifest.frames_digests.get(sid) != res.nominal_preview.frames_digest:
            v4_ok = False
            violations.append(f"{sid}: 매니페스트 프레임 다이제스트가 기록된 프레임과 다르다")

    # 9. V5 original boat / zero trademarks + clean provenance
    trademark_haystack = [
        starter_bundle.starter_id,
        starter_bundle.name,
        starter_bundle.summary,
        *(p.id for p in starter_bundle.project.design.parts),
        *(p.name for p in starter_bundle.project.design.parts),
        active_manifest.project_name,
        active_manifest.question_text,
        *all_caption_texts,
    ]
    trademark_hits = _find_forbidden(trademark_haystack, FORBIDDEN_TRADEMARK_TERMS)
    v5_original_ok = len(trademark_hits) == 0
    if not v5_original_ok:
        violations.append(f"외부 상표 문자열 발견: {', '.join(trademark_hits)}")

    v5_provenance_ok = True
    for sid, res in scenes.items():
        if res.placement_finding_count != 0:
            v5_provenance_ok = False
            violations.append(f"{sid}: 배치 검사(check_placement)에 오류가 있다")
        if not res.environment.gravity_source_ref.strip() or not res.environment.liquid_density_source_ref.strip():
            v5_provenance_ok = False
            violations.append(f"{sid}: 행성 중력 또는 액체 밀도 출처가 비어 있다")
        for row in res.key_assumptions:
            if not row.source_ref.strip():
                v5_provenance_ok = False
                violations.append(f"{sid}: 가정 '{row.key}' 출처가 비어 있다")

    # 10. Share link round-trip integrity per scene
    share_ok = True
    for sid, res in scenes.items():
        try:
            rt, mode, decoded, _meta = codec.parse_replay_url(res.share_urls.web_url)
            if (
                rt is not ClientRuntime.WEB
                or mode is not ReplayMode.RECORDED_REPLAY
                or decoded.project_hash != res.project_hash
                or decoded.verdict is None
                or decoded.trajectory is None
                or decoded.trajectory.hash != res.nominal_preview.trajectory.hash
            ):
                share_ok = False
                violations.append(f"{sid}: 공유 URL 왕복 검증이 원본 해시·모드와 일치하지 않는다")
        except Exception as exc:
            share_ok = False
            violations.append(f"{sid}: 공유 URL 왕복 디코딩 실패: {exc}")

    # 11. Cross-scene physics distinction (Earth gravity > Mars gravity & distinct trajectory hashes)
    cross_scene_ok = True
    if "earth" in scenes and "mars" in scenes:
        g_earth = scenes["earth"].environment.gravity_m_per_s2
        g_mars = scenes["mars"].environment.gravity_m_per_s2
        h_earth = scenes["earth"].nominal_preview.trajectory.hash
        h_mars = scenes["mars"].nominal_preview.trajectory.hash
        cross_scene_ok = (g_earth > g_mars) and (h_earth != h_mars)
        if not cross_scene_ok:
            violations.append("지구 > 화성 중력 순서 또는 지구/화성 유체 궤적 해시 구분이 성립하지 않는다")

    passed = len(violations) == 0
    notice = (
        "FL-05c 지구 바다 보트 Halo 검증 통과: 실측 MuJoCo 유체 궤적·FL-04b 유체 근사/모델 밖 공시·"
        "화성 사용자 선언 수역 고지·H1 플랫폼 태그·V4 궤적 불변 확인"
        if passed
        else f"FL-05c 지구 바다 보트 Halo 검증 실패 ({len(violations)}건): {violations[0]}"
    )
    return FL05cCheckReport(
        passed=passed,
        earth_ocean_present_ok=earth_present_ok,
        mars_comparison_present_ok=mars_present_ok,
        v1_honest_verdicts_ok=v1_verdicts_ok,
        v1_mandatory_captions_locked_ok=v1_captions_ok,
        v1_no_forbidden_phrases_ok=v1_no_forbidden_ok,
        fl04b_fluid_labels_ok=fl04b_ok,
        fl02c_mars_declared_water_ok=fl02c_ok,
        v4_trajectory_integrity_ok=v4_ok,
        v5_original_no_trademark_ok=v5_original_ok,
        v5_clean_provenance_ok=v5_provenance_ok,
        h1_platform_tag_consistent_ok=h1_ok,
        share_links_roundtrip_ok=share_ok,
        cross_scene_physics_distinct_ok=cross_scene_ok,
        violations=tuple(violations),
        notice=notice,
    )


def audit_fl05c_v4_presentation_edit(
    bundle: FL05cOceanBoatHaloBundle,
    *,
    question_text: str | None = None,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
    visual_waves_enabled: bool | None = None,
) -> tuple[FL05cHaloManifest, FL05cV4EditAuditReport]:
    """Apply presentation-only Halo edits (question, durations, cameras, visual-only waves) and audit V4 immutability."""
    before = bundle.manifest
    after = _build_halo_manifest(
        project_name=before.project_name,
        question_text=before.question_text if question_text is None else question_text,
        scenes=bundle.scenes,
        platform=bundle.platform,
        visual_waves_enabled=(
            before.visual_waves_enabled if visual_waves_enabled is None else visual_waves_enabled
        ),
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )
    mismatched = tuple(
        sid
        for sid in bundle.scenes
        if before.trajectory_hashes[sid] != after.trajectory_hashes[sid]
        or before.frames_digests[sid] != after.frames_digests[sid]
    )
    physics_unchanged = len(mismatched) == 0
    presentation_changed = before.manifest_hash != after.manifest_hash
    report = FL05cV4EditAuditReport(
        passed=physics_unchanged,
        presentation_changed=presentation_changed,
        physics_unchanged=physics_unchanged,
        before_manifest_hash=before.manifest_hash,
        after_manifest_hash=after.manifest_hash,
        before_trajectory_hashes=dict(before.trajectory_hashes),
        after_trajectory_hashes=dict(after.trajectory_hashes),
        mismatched_scenes=mismatched,
        notice=V4_TRAJECTORY_MATCH_NOTICE if physics_unchanged else V4_TRAJECTORY_MISMATCH_NOTICE,
    )
    return after, report


def compare_fl05c_halo_bundles(
    a: FL05cOceanBoatHaloBundle,
    b: FL05cOceanBoatHaloBundle,
) -> FL05cCrossRunComparison:
    """Compare two FL-05c ocean boat Halo bundles honestly under A0-05 H1/H2/H5 rules."""
    same_platform = a.platform == b.platform
    common_scenes = tuple(sid for sid in FL05C_SCENE_ORDER if sid in a.scenes and sid in b.scenes)
    traj_cmps = {
        sid: compare_trajectories(
            a.scenes[sid].nominal_preview.trajectory,
            b.scenes[sid].nominal_preview.trajectory,
        )
        for sid in common_scenes
    }
    verdict_cmps = {
        sid: compare_verdicts(a.scenes[sid].verdict, b.scenes[sid].verdict)
        for sid in common_scenes
    }
    all_matched = (
        same_platform
        and set(a.scenes.keys()) == set(b.scenes.keys())
        and all(
            traj_cmps[sid] is TrajectoryComparison.MATCH and verdict_cmps[sid].status is VerdictComparison.MATCH
            for sid in common_scenes
        )
    )
    if not same_platform:
        notice = "플랫폼 태그가 달라 재현 일치로 취급하지 않는다 (A0-05 H2/H5: NOT_COMPARABLE)"
    elif all_matched:
        notice = "같은 플랫폼 태그에서 유체 보트 궤적 해시와 몬테카를로 판정이 비트 단위로 일치했다 (H2)"
    else:
        notice = "같은 플랫폼 태그에서 일부 장면의 궤적 또는 판정이 일치하지 않았다 (H2 MISMATCH)"
    return FL05cCrossRunComparison(
        same_platform=same_platform,
        all_matched=all_matched,
        trajectory_comparisons=traj_cmps,
        verdict_comparisons=verdict_cmps,
        notice=notice,
    )


def _run_fl05c_scene(
    *,
    scene_id: Literal["earth", "mars"],
    starter: StarterProjectBundle,
    project: Project,
    resolved_liquid: ResolvedSurfaceLiquid,
    basin: WaterColumn,
    goal: Goal,
    seed: int,
    n_samples: int,
    duration_s: float,
    timestep_s: float,
    water_config: WaterVerdictConfig,
    visual_waves_enabled: bool,
    share_codec: ShareLinkCodec,
    part_cache: PartCache,
    bodies_directory: Path | None,
    liquids_directory: Path | None,
) -> FL05cSceneResult:
    p_hash = project_hash(project)
    expected_p_hash = starter.replay.planet_project_hashes[scene_id]
    if p_hash != expected_p_hash:
        raise RuntimeError(
            f"{scene_id}: project_hash {p_hash} != starter expected hash {expected_p_hash}"
        )
    placement_findings = check_placement(project)
    if placement_findings:
        summary = "; ".join(f"{f.code.value}: {f.message}" for f in placement_findings)
        raise RuntimeError(f"{scene_id}: floating-boat starter failed placement check: {summary}")

    body = load_body(scene_id, directory=bodies_directory)
    env = FL05cEnvironmentSnapshot(
        planet=scene_id,
        planet_label_ko=FL05C_PLANET_LABELS_KO[scene_id],
        scene_label_ko=FL05C_SCENE_LABELS_KO[scene_id],
        gravity_m_per_s2=body.gravity.value,
        gravity_badge=body.gravity.badge,
        gravity_source_ref=body.gravity.source.ref,
        atmosphere_density_kg_per_m3=body.atmosphere_density.value,
        atmosphere_badge=body.atmosphere_density.badge,
        ground_friction_nominal=body.ground_friction.value.value,
        ground_friction_low=body.ground_friction.distribution.low,
        ground_friction_high=body.ground_friction.distribution.high,
        ground_friction_badge=body.ground_friction.value.badge,
        liquid_id=resolved_liquid.liquid_id,
        liquid_name=resolved_liquid.name,
        liquid_density_kg_per_m3=resolved_liquid.density.value,
        liquid_density_badge=resolved_liquid.density.badge,
        liquid_density_badge_label_ko=resolved_liquid.provenance_label_ko,
        liquid_density_source_ref=resolved_liquid.density.source.ref,
        liquid_dynamic_viscosity_pa_s=resolved_liquid.dynamic_viscosity.value,
        is_natural_surface_liquid=resolved_liquid.is_natural_surface_liquid,
        override_applied=resolved_liquid.override_applied,
        planet_surface_liquid_note=resolved_liquid.planet_surface_note,
        non_natural_liquid_notice=resolved_liquid.verdict_card_notice,
        liquid_warnings=resolved_liquid.warnings,
        basin_id=basin.id,
        basin_surface_elevation_m=basin.surface_elevation,
        basin_depth_m=basin.depth,
        basin_length_m=basin.length,
        basin_width_m=basin.width,
    )

    waters = (basin,)

    # 1. Deterministic nominal MuJoCo fluid preview run (`RunKind.PREVIEW`, NOT a verdict)
    t_prev = time.perf_counter()
    preview_run = WaterRun(
        project,
        waters,
        run_id=f"{FL05C_EPISODE_ID}-{scene_id}-nominal-{seed}",
        project_id=FL05C_STARTER_ID,
        revision=0,
        duration_s=duration_s,
        seed=seed,
        kind=RunKind.PREVIEW,
        frame_every_ticks=1,
        cache=part_cache,
        timestep_s=timestep_s,
        added_mass_enabled=water_config.added_mass_enabled,
        added_mass_mode=water_config.added_mass_mode,
        rotational_damping=water_config.rotational_damping,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )
    stream = list(preview_run)
    frames: list[Frame] = stream[:-1]
    ended: RunEnded = stream[-1]
    started: RunStarted = preview_run.started
    preview_wall_s = max(0.0, time.perf_counter() - t_prev)
    if ended.end.reason != "completed":
        raise RuntimeError(f"{scene_id}: nominal fluid preview ended with reason {ended.end.reason!r}")

    nominal_goal_res = evaluate_goal(goal, started, frames, ended)
    failure_report = classify_failure_causes(goal, started, frames, ended)
    start_x, final_x, max_x, max_abs_y, start_z, final_z, max_z, max_speed, positions = (
        _extract_boat_kinematics(
            frames,
            body_id=FL05C_BOAT_INSTANCE_ID,
            timestep_s=started.timestep_s,
        )
    )
    gravity_scope = assess_trajectory_gravity_scope(
        scene_id,
        positions,
        bodies_directory=bodies_directory,
    )
    frames_digest = _compute_frames_digest(frames)
    nominal_preview = FL05cNominalPreviewRecord(
        run_id=started.run_id,
        planet=scene_id,
        liquid_id=resolved_liquid.liquid_id,
        seed=seed,
        duration_s=duration_s,
        timestep_s=started.timestep_s,
        frame_count=len(frames),
        last_tick=ended.last_tick,
        end_reason=ended.end.reason,
        start_x_m=start_x,
        final_x_m=final_x,
        max_x_m=max_x,
        max_abs_y_m=max_abs_y,
        start_z_m=start_z,
        final_z_m=final_z,
        max_z_m=max_z,
        max_speed_m_s=max_speed,
        goal_result=nominal_goal_res,
        failure_causes=failure_report,
        trajectory=ended.end.trajectory,
        frames_digest=frames_digest,
        gravity_scope_status=gravity_scope.status.value,
        within_uniform_gravity_scope=gravity_scope.within_validity_scope,
        elapsed_wall_s=preview_wall_s,
    )

    # 2. Honest Monte Carlo fluid verdict (`run_water_verdict`: L0 hydrostatics + real MuJoCo MC)
    t_verd = time.perf_counter()
    raw_report = run_water_verdict(
        project,
        goal,
        waters,
        n=n_samples,
        seed=seed,
        duration_s=duration_s,
        project_id=FL05C_STARTER_ID,
        revision=0,
        config=water_config,
        cache=part_cache,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )
    verdict_wall_s = max(0.0, time.perf_counter() - t_verd)
    if raw_report.hydrostatics is None:
        raise RuntimeError(f"{scene_id}: WaterVerdictReport missing L0 hydrostatics precheck")

    # 3. Attach mandatory FL-04b fluid approximation labels & out-of-model disclosures
    fluid_disclosure = attach_fluid_disclosures_to_verdict(
        raw_report,
        waters,
        added_mass_enabled=water_config.added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        planet=scene_id,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )
    disclosed_report: WaterVerdictReport = fluid_disclosure.verdict
    disclosed_verdict: Verdict = disclosed_report.verdict
    asymmetry = classify_verdict_asymmetry(verdict=disclosed_verdict)

    label_bundle = build_fluid_model_labels(
        waters,
        added_mass_enabled=water_config.added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        planet=scene_id,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )
    combined_model_labels = _dedupe(
        (
            *disclosed_verdict.model_labels,
            *label_bundle.required_verdict_label_texts,
            UNIFORM_GRAVITY_LABEL,
        )
    )
    out_of_model_disclosures = _dedupe(
        (
            *label_bundle.out_of_model_codes,
            GRAVITY_OUT_OF_MODEL_ITEM,
            *DEFAULT_MODEL_EXCLUSIONS_KO,
        )
    )
    key_assumptions = _build_key_assumptions(disclosed_report)

    # 4. Cross-runtime static share link bundle (GD-05 / H-03a)
    extra_share_labels: list[str] = [
        ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
        UNIFORM_GRAVITY_LABEL,
        *label_bundle.required_verdict_label_texts,
        FLUID_OUT_OF_MODEL_SUMMARY,
    ]
    if label_bundle.visual_wave_notice is not None:
        extra_share_labels.append(label_bundle.visual_wave_notice)
    if resolved_liquid.verdict_card_notice is not None:
        extra_share_labels.append(resolved_liquid.verdict_card_notice)

    share_payload = share_codec.build_payload(
        project,
        project_id=FL05C_STARTER_ID,
        revision=0,
        origin_runtime=ClientRuntime.WEB,
        replay_mode=ReplayMode.RECORDED_REPLAY,
        verdict=disclosed_verdict,
        trajectory=ended.end.trajectory,
        extra_labels=_dedupe(extra_share_labels),
    )
    share_urls = share_codec.build_replay_urls(share_payload)

    return FL05cSceneResult(
        scene_id=scene_id,
        planet=scene_id,
        scene_label_ko=FL05C_SCENE_LABELS_KO[scene_id],
        project_hash=p_hash,
        starter_expected_project_hash=expected_p_hash,
        environment=env,
        hydrostatics=disclosed_report.hydrostatics,
        nominal_preview=nominal_preview,
        verdict=disclosed_verdict,
        water_verdict_report=disclosed_report,
        asymmetry=asymmetry,
        key_assumptions=key_assumptions,
        fluid_labels=disclosed_report.fluid_labels,
        model_labels=combined_model_labels,
        out_of_model_heading=FLUID_OUT_OF_MODEL_HEADING,
        out_of_model_disclosures=out_of_model_disclosures,
        fluid_out_of_model_items=label_bundle.out_of_model_codes,
        visual_waves_enabled=visual_waves_enabled,
        visual_wave_notice=label_bundle.visual_wave_notice,
        share_payload=share_payload,
        share_urls=share_urls,
        verdict_elapsed_wall_s=verdict_wall_s,
    )


def build_fl05c_ocean_boat_halo(
    *,
    seed: int = DEFAULT_FL05C_SEED,
    n_samples: int = DEFAULT_FL05C_N_SAMPLES,
    duration_s: float = DEFAULT_FL05C_DURATION_S,
    timestep_s: float = DEFAULT_FL05C_TIMESTEP_S,
    goal: Goal | None = None,
    include_mars_comparison: bool = True,
    added_mass_enabled: bool = True,
    visual_waves_enabled: bool = True,
    question_text: str = FL05C_DEFAULT_QUESTION_TEXT,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
    water_config: WaterVerdictConfig | None = None,
    starters_directory: Path | None = None,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
    cache: PartCache | None = None,
) -> FL05cOceanBoatHaloBundle:
    """Execute the full reproducible FL-05c ocean boat Halo pipeline (issue #304).

    Runs `data/starters/floating-boat.json` in Earth seawater loaded from `data/bodies/earth.json`
    and `data/liquids/seawater.json` on real MuJoCo + fluid buoyancy/drag/added-mass/thruster, and
    (by default) runs the side-by-side Mars declared-water comparison scene through FL-02c
    `resolve_planetary_liquid(..., allow_override=True, declared_liquid=...)`. Attaches FL-04b
    mandatory fluid labels & out-of-model disclosures, H1 `PlatformTag`, Wilson 95% CI verdicts,
    L0 hydrostatics precheck, GD-05 share links, and a verified 4-segment Halo manifest.
    """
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

    t_start = time.perf_counter()
    starter = load_starter(FL05C_STARTER_ID, directory=starters_directory)
    active_goal = build_fl05c_ocean_boat_goal() if goal is None else goal
    active_goal_hash = goal_hash(active_goal)
    part_cache = PartCache(max_entries=64) if cache is None else cache
    share_codec = ShareLinkCodec()

    if water_config is None:
        cfg = WaterVerdictConfig(
            added_mass_enabled=added_mass_enabled,
            timestep_s=timestep_s,
        )
    else:
        cfg = water_config

    # 1. Earth seawater scene (cited natural surface liquid from data/bodies/earth.json + data/liquids/seawater.json)
    earth_project = load_starter_project(FL05C_STARTER_ID, planet="earth", directory=starters_directory)
    earth_liquid = resolve_planetary_liquid(
        "earth",
        FL05C_EARTH_LIQUID_ID,
        bodies_dir=bodies_directory,
        liquids_dir=liquids_directory,
    )
    earth_basin = build_earth_water_basin(
        liquid_id=FL05C_EARTH_LIQUID_ID,
        length=DEFAULT_FL05C_BASIN_LENGTH_M,
        width=DEFAULT_FL05C_BASIN_WIDTH_M,
        surface_elevation=DEFAULT_FL05C_SURFACE_ELEVATION_M,
        depth=DEFAULT_FL05C_BASIN_DEPTH_M,
        x=DEFAULT_FL05C_BASIN_CENTER_X_M,
        y=0.0,
        basin_id=FL05C_EARTH_BASIN_ID,
        liquids_directory=liquids_directory,
    )
    earth_scene = _run_fl05c_scene(
        scene_id="earth",
        starter=starter,
        project=earth_project,
        resolved_liquid=earth_liquid,
        basin=earth_basin,
        goal=active_goal,
        seed=seed,
        n_samples=n_samples,
        duration_s=duration_s,
        timestep_s=timestep_s,
        water_config=cfg,
        visual_waves_enabled=visual_waves_enabled,
        share_codec=share_codec,
        part_cache=part_cache,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )
    bundle_platform = earth_scene.verdict.platform
    scenes: dict[Literal["earth", "mars"], FL05cSceneResult] = {"earth": earth_scene}

    # 2. Optional Mars declared-water comparison scene (FL-02c explicit user declaration + honesty notice)
    mars_scene: FL05cSceneResult | None = None
    if include_mars_comparison:
        mars_project = load_starter_project(FL05C_STARTER_ID, planet="mars", directory=starters_directory)
        mars_declared = build_mars_declared_ocean_liquid(liquids_directory=liquids_directory)
        mars_liquid = resolve_planetary_liquid(
            "mars",
            mars_declared.id,
            allow_override=True,
            declared_liquid=mars_declared,
            bodies_dir=bodies_directory,
            liquids_dir=liquids_directory,
        )
        mars_basin = WaterColumn(
            id=FL05C_MARS_BASIN_ID,
            liquid_id=mars_liquid.liquid_id,
            density=mars_liquid.density.value,
            x=DEFAULT_FL05C_BASIN_CENTER_X_M,
            y=0.0,
            yaw=0.0,
            length=DEFAULT_FL05C_BASIN_LENGTH_M,
            width=DEFAULT_FL05C_BASIN_WIDTH_M,
            surface_elevation=DEFAULT_FL05C_SURFACE_ELEVATION_M,
            depth=DEFAULT_FL05C_BASIN_DEPTH_M,
        )
        mars_scene = _run_fl05c_scene(
            scene_id="mars",
            starter=starter,
            project=mars_project,
            resolved_liquid=mars_liquid,
            basin=mars_basin,
            goal=active_goal,
            seed=seed,
            n_samples=n_samples,
            duration_s=duration_s,
            timestep_s=timestep_s,
            water_config=cfg,
            visual_waves_enabled=visual_waves_enabled,
            share_codec=share_codec,
            part_cache=part_cache,
            bodies_directory=bodies_directory,
            liquids_directory=liquids_directory,
        )
        if mars_scene.verdict.platform != bundle_platform:
            raise RuntimeError(
                "mars: PlatformTag drifted mid-run relative to earth (H1 invariant violated)"
            )
        scenes["mars"] = mars_scene

    manifest = _build_halo_manifest(
        project_name=starter.name,
        question_text=question_text,
        scenes=scenes,
        platform=bundle_platform,
        visual_waves_enabled=visual_waves_enabled,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )
    verification = verify_fl05c_ocean_boat_halo(
        scenes,
        manifest=manifest,
        starter=starter,
        share_codec=share_codec,
        require_mars_comparison=include_mars_comparison,
    )
    total_wall_s = max(0.0, time.perf_counter() - t_start)

    honesty_items: list[str] = [
        VERDICT_LABEL,
        CI_LABEL,
        PLATFORM_LABEL,
        UNIFORM_GRAVITY_LABEL,
        FLUID_BUOYANCY_LABEL,
        FLUID_WATER_DRAG_LABEL,
        *(
            (FLUID_ADDED_MASS_LABEL,)
            if cfg.added_mass_enabled
            else ()
        ),
        *(
            (FLUID_VISUAL_WAVES_LABEL, FLUID_VISUAL_WAVES_NOTICE)
            if visual_waves_enabled
            else ()
        ),
        WATER_FLUID_APPROXIMATION_LABEL,
        WATER_HYDROSTATICS_PRECHECK_LABEL,
        WATER_OUT_OF_MODEL_LABEL,
        FLUID_OUT_OF_MODEL_SUMMARY,
        PREVIEW_NOT_VERDICT_LABEL,
        L3_CAPTION_LINE,
        ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
        V4_TRAJECTORY_MATCH_NOTICE,
    ]
    if include_mars_comparison:
        honesty_items.append(NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO)

    return FL05cOceanBoatHaloBundle(
        starter_name=starter.name,
        goal=active_goal,
        goal_hash=active_goal_hash,
        seed=seed,
        n_samples=n_samples,
        duration_s=duration_s,
        timestep_s=timestep_s,
        added_mass_enabled=cfg.added_mass_enabled,
        visual_waves_enabled=visual_waves_enabled,
        platform=bundle_platform,
        earth_scene=earth_scene,
        mars_comparison=mars_scene,
        scenes=scenes,
        manifest=manifest,
        verification=verification,
        total_wall_time_s=total_wall_s,
        honesty_labels=_dedupe(honesty_items),
    )


__all__ = [
    "CAPTION_LOCKED_REASON",
    "DEFAULT_FL05C_BASIN_CENTER_X_M",
    "DEFAULT_FL05C_BASIN_DEPTH_M",
    "DEFAULT_FL05C_BASIN_LENGTH_M",
    "DEFAULT_FL05C_BASIN_WIDTH_M",
    "DEFAULT_FL05C_DURATION_S",
    "DEFAULT_FL05C_N_SAMPLES",
    "DEFAULT_FL05C_SEED",
    "DEFAULT_FL05C_SURFACE_ELEVATION_M",
    "DEFAULT_FL05C_TARGET_HALF_WIDTH_Y_M",
    "DEFAULT_FL05C_TARGET_MAX_X_M",
    "DEFAULT_FL05C_TARGET_MAX_Z_M",
    "DEFAULT_FL05C_TARGET_MIN_X_M",
    "DEFAULT_FL05C_TARGET_MIN_Z_M",
    "DEFAULT_FL05C_TIMESTEP_S",
    "DEFAULT_SEGMENT_CAMERA_PRESETS",
    "DEFAULT_SEGMENT_DURATIONS_S",
    "FL05C_BOAT_INSTANCE_ID",
    "FL05C_COORDINATE_FRAME",
    "FL05C_DEFAULT_QUESTION_TEXT",
    "FL05C_EARTH_BASIN_ID",
    "FL05C_EARTH_LIQUID_ID",
    "FL05C_EPISODE_ID",
    "FL05C_MARS_BASIN_ID",
    "FL05C_MARS_DECLARED_LIQUID_ID",
    "FL05C_PLANET_LABELS_KO",
    "FL05C_SCENE_LABELS_KO",
    "FL05C_SCENE_ORDER",
    "FL05C_SCHEMA_VERSION",
    "FL05C_STARTER_ID",
    "FLUID_ADDED_MASS_LABEL",
    "FLUID_BUOYANCY_LABEL",
    "FLUID_OUT_OF_MODEL_HEADING",
    "FLUID_OUT_OF_MODEL_ITEMS",
    "FLUID_OUT_OF_MODEL_SUMMARY",
    "FLUID_VISUAL_WAVES_LABEL",
    "FLUID_VISUAL_WAVES_NOTICE",
    "FLUID_WATER_DRAG_LABEL",
    "FORBIDDEN_HALO_PHRASES",
    "FORBIDDEN_TRADEMARK_TERMS",
    "HALO_SEGMENT_IDS",
    "HALO_SEGMENT_LABELS_KO",
    "L3_CAPTION_LINE",
    "L3_EMPTY_LABEL",
    "MARS_DECLARED_WATER_TAG_KO",
    "NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO",
    "ORIGINAL_BOAT_NO_TRADEMARK_LABEL",
    "PLATFORM_TAG_H1_COMPONENTS",
    "PREVIEW_NOT_VERDICT_LABEL",
    "SAMPLE_OF_MANY_LABEL",
    "V4_TRAJECTORY_MATCH_NOTICE",
    "V4_TRAJECTORY_MISMATCH_NOTICE",
    "FL05cCheckReport",
    "FL05cCrossRunComparison",
    "FL05cEnvironmentSnapshot",
    "FL05cHaloCaptionLine",
    "FL05cHaloManifest",
    "FL05cHaloSegmentSpec",
    "FL05cKeyAssumptionRow",
    "FL05cNominalPreviewRecord",
    "FL05cOceanBoatHaloBundle",
    "FL05cSceneResult",
    "FL05cV4EditAuditReport",
    "HaloSegmentId",
    "audit_fl05c_v4_presentation_edit",
    "build_fl05c_ocean_boat_goal",
    "build_fl05c_ocean_boat_halo",
    "build_mars_declared_ocean_liquid",
    "compare_fl05c_halo_bundles",
    "format_platform_tag_summary",
    "verify_fl05c_ocean_boat_halo",
]
