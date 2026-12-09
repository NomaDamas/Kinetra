"""V-02 Halo Episode 2: Rover Climbing across Three Planets (`earth`, `mars`, `moon`; issue #234).

Reproducible S1 Halo pipeline and verifier built directly on the canonical L-03 four-wheel rover
starter bundle (`data/starters/four-wheel-car.json`, equipped with a 0.2 rad / ~11.46 deg ramp
terrain prop), planetary data (`data/bodies/{earth,mars,moon}.json`), real MuJoCo simulation
(`PreviewRun`), Monte Carlo verdicts (`run_verdict`), J-01d asymmetric verdict classification
(`classify_verdict_asymmetry`), J-06 failure-cause reporting (`classify_failure_causes`), X-03a L0
static tip-over margin & slope angle (`tipover`), W-06 uniform-gravity model disclosures
(`UNIFORM_GRAVITY_LABEL`), and GD-05 / H-03a cross-runtime share links (`ShareLinkCodec`).

    bundle = build_v02_rover_halo()
    audit = verify_v02_rover_halo(bundle)

Core invariants:
1. **Zero fabricated numbers (V1 / V3):** Every trajectory hash, kinematic climb measurement
   (`max_x_m`, `final_x_m`, `start_z_m`, `final_z_m`, `max_z_m`, `elevation_gain_m`,
   `max_speed_m_s`), static tip-over calculation (`tipover`), failure-cause report, Monte Carlo
   `p_success`, 95% Wilson CI, and wall-clock turnaround measurement comes strictly from live
   MuJoCo execution in the current process. No synthetic numbers, mocked physics, or silent
   fallbacks exist.
2. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a / V5):** Planet constants
   (`gravity`, `atmosphere_density`, `ground_friction`) are loaded exclusively via
   `kinetra_core.load_body(planet)` for every planet in `BODY_IDS = ("earth", "mars", "moon")`.
3. **Honest V1 verdicts & non-removable captions:**
   - Nominal preview runs are explicitly marked `is_verdict = False` with `"1회 실행. 판정이 아닙니다"`
     and `"표본 중 하나"` when successful.
   - Official verdicts require Monte Carlo simulation (`n_samples >= 2`, `RunKind.VERDICT_SAMPLE`),
     carry 95% Wilson score CI, key assumptions (`ground_friction`, `chassis_length`) with V5
     provenance badges, W-06 uniform gravity model label, and L3 `"실물 검증 없음"`.
   - Mandatory V1 captions across the fixed 4-segment Halo structure (`question` -> `attempt` ->
     `verdict_reveal` -> `end_card`) are locked (`locked=True`, `disableable=False`) and audited
     against forbidden V1 overclaiming phrases (`FORBIDDEN_HALO_PHRASES`).
4. **V4 presentation-vs-physics separation & H1 PlatformTag:**
   - Every recorded preview trajectory and Monte Carlo verdict carries its full 8-component H1
     `PlatformTag` (`os`, `cpu`, `image_digest`, `engine`, `runtime`, `core_build`, `compute`,
     `threads`).
   - All three planets execute inside the same process and must share an identical `PlatformTag`.
   - Presentation-only manifest edits (`question_text`, `camera_preset`, segment durations) preserve
     every trajectory SHA-256 hash verbatim (`audit_v4_presentation_edit`).
   - Cross-platform comparison uses `compare_trajectories` / `compare_verdicts` and honestly returns
     `NOT_COMPARABLE` when platform tags differ (H2 / H5).
5. **Repeatability & turnaround comparison vs Episode 1 (Issue #234 DoD):**
   - Records observed wall-clock turnaround per stage (planet preview + Monte Carlo verdict +
     assembly) and supports honest comparison against a supplied Episode 1 baseline turnaround
     (`compare_turnaround_vs_episode1`) without fabricating baseline timings.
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
    BODY_IDS,
    Badge,
    Frame,
    PlatformTag,
    Project,
    RunEnded,
    RunKind,
    RunStarted,
    TrajectoryComparison,
    TrajectoryEvidence,
    Unit,
    check_placement,
    compare_trajectories,
    load_body,
    project_hash,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from kinetra_core.starters import (
    StarterProjectBundle,
    load_starter,
    load_starter_project,
)
from kinetra_engine.compiler.bodytree import build_body_tree
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
    assess_trajectory_gravity_scope,
    assumption_table_gravity_labels,
)
from kinetra_engine.export.share_link import (
    ClientRuntime,
    ReplayMode,
    ReplayUrls,
    ShareLinkCodec,
    ShareLinkPayload,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.run import PreviewRun
from kinetra_engine.statics.tipover import tipover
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
    run_verdict,
)

# ---------------------------------------------------------------------------
# Canonical V-02 constants & V1 / V4 / V5 honesty labels (zero gravity/density literals)
# ---------------------------------------------------------------------------

V02_EPISODE_ID: Literal["v02-halo-rover"] = "v02-halo-rover"
V02_SCHEMA_VERSION: Literal[1] = 1
V02_STARTER_ID: Literal["four-wheel-car"] = "four-wheel-car"
V02_CHASSIS_INSTANCE_ID: Literal["chassis-1"] = "chassis-1"
V02_RAMP_PROP_ID: Literal["ramp-1"] = "ramp-1"
V02_COORDINATE_FRAME: Literal["z_up_right_handed"] = "z_up_right_handed"

V02_PLANET_ORDER: tuple[Literal["earth", "mars", "moon"], ...] = ("earth", "mars", "moon")
assert V02_PLANET_ORDER == BODY_IDS

V02_PLANET_LABELS_KO: Mapping[str, str] = {
    "earth": "지구",
    "mars": "화성",
    "moon": "달",
}

DEFAULT_V02_SEED: int = 202602
"""Deterministic seed for V-02 Episode 2 nominal previews and Monte Carlo verdicts."""

DEFAULT_V02_N_SAMPLES: int = 6
"""Default Monte Carlo sample count per planet (`>= 2`, V1)."""

DEFAULT_V02_DURATION_S: float = 3.0
"""Simulated time [s] for the 4-wheel rover to approach and climb `ramp-1` (0.2 rad incline)."""

DEFAULT_V02_TIMESTEP_S: float = 0.002
"""Engine public timestep [s] (`MAX_TIMESTEP_S`, matches `four-wheel-car.json` replay binding)."""

DEFAULT_V02_CLIMB_MIN_X_M: float = 2.45
"""Default ramp-climb forward reach threshold [m] on the 0.2 rad incline (`ramp-1` starts at x=0.5 m)."""

DEFAULT_V02_CLIMB_MAX_X_M: float = 6.0
DEFAULT_V02_CLIMB_HALF_WIDTH_Y_M: float = 0.5
DEFAULT_V02_CLIMB_MIN_Z_M: float = 0.42
"""Default ramp-climb elevation threshold [m] (chassis starts at z=0.05 m; requires genuine uphill climb)."""

DEFAULT_V02_CLIMB_MAX_Z_M: float = 1.5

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
    "verdict_reveal": 6.0,
    "end_card": 4.0,
}

DEFAULT_SEGMENT_CAMERA_PRESETS: Mapping[str, str] = {
    "question": "preset-orbit",
    "attempt": "preset-follow",
    "verdict_reveal": "preset-fixed",
    "end_card": "preset-fixed",
}

V02_DEFAULT_QUESTION_TEXT: str = (
    "같은 4륜 로버(Al 6061-T6 섀시, 후륜 기어모터)가 0.2 rad 경사로를 지구·화성·달에서 오를 수 있을까?"
)

# Canonical V1 / V4 / V5 honesty labels (aligned with apps/studio/src/halo/editor/contract.ts & captions.ts)
PREVIEW_NOT_VERDICT_LABEL: str = "1회 실행. 판정이 아닙니다"
SAMPLE_OF_MANY_LABEL: str = "표본 중 하나"
L3_EMPTY_LABEL: str = "실물 검증 없음"
L3_CAPTION_LINE: str = f"L3 {L3_EMPTY_LABEL}"
CAPTION_LOCKED_REASON: str = "판정의 한계를 영상에서 뺄 수 없습니다"
V4_TRAJECTORY_MATCH_NOTICE: str = "궤적 해시 같음 · 연출은 시뮬 궤적을 바꾸지 않았습니다"
V4_TRAJECTORY_MISMATCH_NOTICE: str = "내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다"
ORIGINAL_ROVER_NO_TRADEMARK_LABEL: str = (
    "자체 제작 로버(상표 없음): L-03 four-wheel-car 기본 형상(Al 6061-T6 섀시·POM 휠·37D 기어모터·경사로)과 "
    "출처가 기록된 재료만 사용했다"
)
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
)
"""Forbidden V1 marketing / overclaiming phrases aligned with `FORBIDDEN_HALO_HONESTY_PHRASES`."""

FORBIDDEN_TRADEMARK_TERMS: tuple[str, ...] = (
    "curiosity",
    "perseverance",
    "ingenuity",
    "sojourner",
    "tesla",
    "cybertruck",
    "rivian",
    "jeep",
    "hummer",
    "boston dynamics",
    "큐리오시티",
    "퍼서비어런스",
    "테슬라",
    "사이버트럭",
)
"""Third-party rover/automotive trademarks prohibited in V-02 Episode 2 assets and copy."""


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
        if item not in seen:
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


def _extract_rover_climb_kinematics(
    frames: Sequence[Frame],
    *,
    body_id: str,
    timestep_s: float,
) -> tuple[float, float, float, float, float, float, float, float, list[tuple[float, float, float]]]:
    """Compute real simulated rover climb kinematics strictly from recorded MuJoCo frames."""
    if not frames:
        raise ValueError("recorded preview frame stream must not be empty")
    positions: list[tuple[float, float, float]] = []
    for f in frames:
        pose = next((p for p in f.poses if p.body == body_id), None)
        if pose is None:
            raise ValueError(f"rover chassis body {body_id!r} missing from frame tick {f.tick}")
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

    start_z = zs[0]
    final_z = zs[-1]
    max_z = max(zs)
    elevation_gain = max_z - start_z
    return xs[0], xs[-1], max(xs), max(abs(y) for y in ys), start_z, final_z, max_z, elevation_gain, max_speed, positions


def _extract_ramp_spec(project: Project) -> tuple[str, float, float, float, float]:
    """Extract the declared ramp terrain prop parameters (`id`, `x`, `length`, `width`, `incline_rad`)."""
    ramp = next((prop for prop in project.world.terrain_props if prop.kind == "ramp"), None)
    if ramp is None:
        raise ValueError("four-wheel-car starter project must contain a ramp terrain prop")
    return (
        ramp.id,
        float(ramp.placement.x),
        float(ramp.length.value),
        float(ramp.width.value),
        float(ramp.incline.value),
    )


# ---------------------------------------------------------------------------
# Data models for V-02 Episode 2 Rover Halo bundle & verification
# ---------------------------------------------------------------------------


class V02KeyAssumptionRow(_Strict):
    """One key assumption disclosed in V-02 Halo captions with V5 provenance badge and source."""

    key: str = Field(min_length=1, max_length=120)
    label: str = Field(min_length=1, max_length=240)
    value: _Finite
    unit: Unit
    badge: Badge
    badge_label_ko: str = Field(min_length=1, max_length=64)
    distribution_kind: str = Field(min_length=1, max_length=32)
    distribution_summary: str = Field(min_length=1, max_length=160)
    source_ref: str = Field(min_length=1, max_length=600)
    sampled_in_verdict: bool


class V02RampGeometrySnapshot(_Strict):
    """Declared ramp geometry read directly from `data/starters/four-wheel-car.json`."""

    prop_id: str
    center_x_m: _Finite
    length_m: _Positive
    width_m: _Positive
    incline_rad: _Positive
    incline_deg: _Positive
    crest_rise_m: _Positive
    badge: Literal["declared"] = "declared"


class V02StaticTipoverSnapshot(_Strict):
    """X-03a L0 static support polygon & tip-over check of the rover on flat ground (not a verdict)."""

    l0_grade: Literal["L0"] = "L0"
    mass_kg: _Positive
    com_height_m: _Positive
    support_kind: str
    margin_m: _Finite
    tipover_angle_rad: _Positive
    tipover_angle_deg: _Positive
    stable_on_flat_ground: bool
    ramp_incline_within_static_tipover: bool
    note: str = "해석 계산(L0): 평지 정역학 전복 각도이며 등판 동역학 판정이 아닙니다"


class V02PlanetPhysicsSnapshot(_Strict):
    """Planet constants loaded directly from `data/bodies/<planet>.json` (zero hardcoded literals)."""

    planet: Literal["earth", "mars", "moon"]
    planet_label_ko: str
    gravity_m_per_s2: _Positive
    gravity_badge: Badge
    gravity_source_ref: str
    atmosphere_density_kg_per_m3: _NonNegative
    atmosphere_badge: Badge
    ground_friction_nominal: _Positive
    ground_friction_low: _Positive
    ground_friction_high: _Positive
    ground_friction_badge: Badge
    rover_weight_n: _Positive
    ramp_parallel_gravity_n: _Positive
    ramp_normal_force_n: _Positive
    l0_grade: Literal["L0"] = "L0"
    l0_climb_force_note: str = (
        "해석 계산(L0): 경사로에서의 중력 성분과 수직항력이며 구동 토크·슬립을 반영한 판정이 아닙니다"
    )


class V02NominalPreviewRecord(_Strict):
    """One deterministic MuJoCo rover climb preview run (`RunKind.PREVIEW`, explicitly NOT a verdict)."""

    is_verdict: Literal[False] = False
    badge: Literal["sim"] = "sim"
    run_id: str
    planet: Literal["earth", "mars", "moon"]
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
    elevation_gain_m: _Finite
    max_speed_m_s: _NonNegative
    goal_result: GoalResult
    failure_causes: FailureCauseReport
    trajectory: TrajectoryEvidence
    frames_digest: _Hash
    gravity_scope_status: str
    within_uniform_gravity_scope: bool
    elapsed_wall_s: _NonNegative
    honesty_label: Literal["1회 실행. 판정이 아닙니다"] = PREVIEW_NOT_VERDICT_LABEL


class V02PlanetEpisodeResult(_Strict):
    """Complete verified MuJoCo climbing evidence for one planet (`earth`, `mars`, or `moon`) in Episode 2."""

    planet: Literal["earth", "mars", "moon"]
    planet_label_ko: str
    project_hash: _Hash
    starter_expected_project_hash: _Hash
    placement_finding_count: Literal[0] = 0
    physics: V02PlanetPhysicsSnapshot
    nominal_preview: V02NominalPreviewRecord
    verdict: Verdict
    asymmetry: VerdictAsymmetry
    key_assumptions: tuple[V02KeyAssumptionRow, ...]
    model_labels: tuple[str, ...]
    out_of_model_disclosures: tuple[str, ...]
    share_payload: ShareLinkPayload
    share_urls: ReplayUrls
    verdict_elapsed_wall_s: _NonNegative

    @model_validator(mode="after")
    def _consistent_planet_evidence(self) -> "V02PlanetEpisodeResult":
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
        if self.nominal_preview.trajectory.platform != self.verdict.platform:
            raise ValueError(f"{self.planet}: preview and verdict PlatformTag must match within one run (H1)")
        if self.asymmetry.verdict is None or self.asymmetry.platform != self.verdict.platform:
            raise ValueError(f"{self.planet}: VerdictAsymmetry must wrap the live Monte Carlo Verdict")
        if UNIFORM_GRAVITY_LABEL not in self.model_labels:
            raise ValueError(f"{self.planet}: missing mandatory W-06 label {UNIFORM_GRAVITY_LABEL!r}")
        if GRAVITY_OUT_OF_MODEL_ITEM not in self.out_of_model_disclosures:
            raise ValueError(f"{self.planet}: missing mandatory W-06 disclosure {GRAVITY_OUT_OF_MODEL_ITEM!r}")
        if self.share_payload.project_hash != self.project_hash:
            raise ValueError(f"{self.planet}: share_payload.project_hash mismatch")
        if self.share_payload.verdict is None or self.share_payload.trajectory is None:
            raise ValueError(f"{self.planet}: share_payload must attach H1 verdict and trajectory evidence")
        if self.share_payload.trajectory.hash != self.nominal_preview.trajectory.hash:
            raise ValueError(f"{self.planet}: share_payload trajectory hash must match recorded preview trajectory")
        return self


class V02HaloCaptionLine(_Strict):
    """One caption line inside a fixed Halo segment with V1 lock semantics."""

    id: str = Field(min_length=1, max_length=120)
    segment_id: HaloSegmentId
    role: Literal[
        "question",
        "sample_label",
        "planet_metric",
        "failure_cause",
        "verdict_probability",
        "verdict_code",
        "assumption",
        "model_label",
        "platform_tag",
        "l3_notice",
        "provenance_notice",
        "attempt_count",
        "project_meta",
    ]
    text: str = Field(min_length=1, max_length=400)
    editable: bool
    locked: bool
    disableable: bool
    lock_reason: str | None = None
    badge: Badge | None = None
    unit: str | None = None

    @model_validator(mode="after")
    def _lock_consistency(self) -> "V02HaloCaptionLine":
        if self.locked and self.disableable:
            raise ValueError(f"caption {self.id!r}: locked V1 caption cannot be disableable")
        if self.locked and not self.lock_reason:
            raise ValueError(f"caption {self.id!r}: locked V1 caption requires lock_reason")
        return self


class V02HaloSegmentSpec(_Strict):
    """One segment in the fixed 4-segment Halo composition (`question`, `attempt`, `verdict_reveal`, `end_card`)."""

    id: HaloSegmentId
    label_ko: str
    start_s: _NonNegative
    end_s: _Positive
    duration_s: _Positive
    camera_preset_id: str = Field(min_length=1, max_length=64)
    captions: tuple[V02HaloCaptionLine, ...]

    @model_validator(mode="after")
    def _timing_consistent(self) -> "V02HaloSegmentSpec":
        if not math.isclose(self.end_s - self.start_s, self.duration_s, rel_tol=0.0, abs_tol=1e-6):
            raise ValueError(f"segment {self.id.value}: end_s - start_s must equal duration_s")
        if not self.captions:
            raise ValueError(f"segment {self.id.value}: must contain at least one caption line")
        return self


class V02HaloManifest(_Strict):
    """Fixed 4-segment Halo bundle manifest ready for H-02d / H-03a export without modifying physics."""

    schema_version: Literal[1] = V02_SCHEMA_VERSION
    episode_id: Literal["v02-halo-rover"] = V02_EPISODE_ID
    coordinate_frame: Literal["z_up_right_handed"] = V02_COORDINATE_FRAME
    starter_id: Literal["four-wheel-car"] = V02_STARTER_ID
    project_name: str
    question_text: str
    total_duration_s: _Positive
    segments: tuple[V02HaloSegmentSpec, ...]
    trajectory_hashes: dict[str, _Hash]
    frames_digests: dict[str, _Hash]
    verdict_summary_by_planet: dict[str, dict[str, Any]]
    platform: PlatformTag
    platform_summary: str
    original_rover_notice: str = ORIGINAL_ROVER_NO_TRADEMARK_LABEL
    l3_notice: str = L3_CAPTION_LINE
    v4_notice: str = V4_TRAJECTORY_MATCH_NOTICE
    manifest_hash: _Hash

    @model_validator(mode="after")
    def _validate_fixed_four_segments(self) -> "V02HaloManifest":
        seg_ids = tuple(s.id.value for s in self.segments)
        if seg_ids != HALO_SEGMENT_IDS:
            raise ValueError(
                f"Halo manifest must use fixed 4-segment order {HALO_SEGMENT_IDS}, got {seg_ids}"
            )
        if tuple(sorted(self.trajectory_hashes)) != tuple(sorted(V02_PLANET_ORDER)):
            raise ValueError("trajectory_hashes must cover earth, mars, and moon")
        if tuple(sorted(self.frames_digests)) != tuple(sorted(V02_PLANET_ORDER)):
            raise ValueError("frames_digests must cover earth, mars, and moon")
        return self


class V02TurnaroundRecord(_Strict):
    """Honest observed turnaround breakdown for V-02 Episode 2 (and optional comparison vs V-01)."""

    total_wall_time_s: _NonNegative
    preview_wall_time_by_planet_s: dict[Literal["earth", "mars", "moon"], _NonNegative]
    verdict_wall_time_by_planet_s: dict[Literal["earth", "mars", "moon"], _NonNegative]
    baseline_episode1_wall_time_s: _Positive | None = None
    delta_vs_episode1_s: _Finite | None = None
    faster_than_episode1: bool | None = None
    note: str


class V02CheckReport(_Strict):
    """Structured V1 / V4 / V5 / H1 verification report for a V-02 Episode 2 bundle."""

    passed: bool
    v1_honest_verdicts_ok: bool
    v1_mandatory_captions_locked_ok: bool
    v1_no_forbidden_phrases_ok: bool
    v4_trajectory_integrity_ok: bool
    v5_original_no_trademark_ok: bool
    v5_clean_provenance_ok: bool
    h1_platform_tag_consistent_ok: bool
    share_links_roundtrip_ok: bool
    all_three_planets_present_ok: bool
    cross_planet_physics_distinct_ok: bool
    rover_climb_elevation_observed_ok: bool
    violations: tuple[str, ...] = ()
    notice: str


class V02V4EditAuditReport(_Strict):
    """Result of applying presentation-only edits and auditing V4 trajectory immutability."""

    passed: bool
    presentation_changed: bool
    physics_unchanged: bool
    before_manifest_hash: _Hash
    after_manifest_hash: _Hash
    before_trajectory_hashes: dict[str, _Hash]
    after_trajectory_hashes: dict[str, _Hash]
    mismatched_planets: tuple[str, ...] = ()
    notice: str


class V02CrossRunComparison(_Strict):
    """Honest H1/H2/H5 comparison between two V-02 Episode 2 bundles."""

    same_platform: bool
    all_matched: bool
    trajectory_comparisons: dict[str, TrajectoryComparison]
    verdict_comparisons: dict[str, VerdictComparisonResult]
    notice: str


class V02RoverHaloBundle(_Strict):
    """Complete reproducible V-02 Episode 2 Rover Halo bundle across Earth, Mars, and the Moon."""

    schema_version: Literal[1] = V02_SCHEMA_VERSION
    episode_id: Literal["v02-halo-rover"] = V02_EPISODE_ID
    starter_id: Literal["four-wheel-car"] = V02_STARTER_ID
    starter_name: str
    ramp: V02RampGeometrySnapshot
    static_tipover: V02StaticTipoverSnapshot
    goal: Goal
    goal_hash: _Hash
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    n_samples: Annotated[int, Field(strict=True, ge=MIN_MONTE_CARLO_SAMPLES)]
    duration_s: _Positive
    timestep_s: _Positive
    platform: PlatformTag
    planets: dict[Literal["earth", "mars", "moon"], V02PlanetEpisodeResult]
    manifest: V02HaloManifest
    verification: V02CheckReport
    turnaround: V02TurnaroundRecord
    total_wall_time_s: _NonNegative
    honesty_labels: tuple[str, ...]

    @model_validator(mode="after")
    def _validate_bundle_consistency(self) -> "V02RoverHaloBundle":
        if tuple(self.planets.keys()) != V02_PLANET_ORDER:
            raise ValueError(f"planets must be ordered as {V02_PLANET_ORDER}")
        for planet, result in self.planets.items():
            if result.verdict.platform != self.platform:
                raise ValueError(f"{planet}: verdict PlatformTag differs from bundle.platform (H1)")
            if result.nominal_preview.trajectory.platform != self.platform:
                raise ValueError(f"{planet}: trajectory PlatformTag differs from bundle.platform (H1)")
        if self.manifest.platform != self.platform:
            raise ValueError("manifest.platform must match bundle.platform (H1)")
        return self


# ---------------------------------------------------------------------------
# Public goal, platform, turnaround, manifest, builder, and verifier functions
# ---------------------------------------------------------------------------


def build_v02_rover_climb_goal(
    *,
    climb_min_x_m: float = DEFAULT_V02_CLIMB_MIN_X_M,
    climb_max_x_m: float = DEFAULT_V02_CLIMB_MAX_X_M,
    half_width_y_m: float = DEFAULT_V02_CLIMB_HALF_WIDTH_Y_M,
    climb_min_z_m: float = DEFAULT_V02_CLIMB_MIN_Z_M,
    climb_max_z_m: float = DEFAULT_V02_CLIMB_MAX_Z_M,
) -> Goal:
    """Build the canonical J-02a ramp-climbing `Goal` evaluated across Earth, Mars, and the Moon for V-02."""
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "climb-ramp-target-zone",
                    "instance": V02_CHASSIS_INSTANCE_ID,
                    "region": {
                        "min": {"x": climb_min_x_m, "y": -half_width_y_m, "z": climb_min_z_m},
                        "max": {"x": climb_max_x_m, "y": half_width_y_m, "z": climb_max_z_m},
                    },
                },
                {"kind": "no_break", "id": "intact-rover"},
            ]
        }
    )


def format_platform_tag_summary(platform: PlatformTag) -> str:
    """Build a concise, deterministic H1 platform-tag summary line for Halo captions."""
    return (
        f"{platform.os.kind}/{platform.cpu.architecture} · "
        f"{platform.engine.name} {platform.engine.version} · "
        f"{platform.compute.integrator} dt={platform.compute.timestep_s:g} s · "
        f"threads={platform.threads.physics}/{platform.threads.solver}"
    )


def compare_turnaround_vs_episode1(
    turnaround: V02TurnaroundRecord,
    *,
    episode1_wall_time_s: float,
) -> V02TurnaroundRecord:
    """Record an honest wall-clock turnaround comparison against an observed Episode 1 timing."""
    if not math.isfinite(episode1_wall_time_s) or episode1_wall_time_s <= 0.0:
        raise ValueError(f"episode1_wall_time_s must be finite and > 0, got {episode1_wall_time_s!r}")
    delta_s = turnaround.total_wall_time_s - episode1_wall_time_s
    faster = delta_s < 0.0
    if faster:
        note = (
            f"실측 소요 시간 비교: V-02 {turnaround.total_wall_time_s:.2f} s vs "
            f"V-01 기준 {episode1_wall_time_s:.2f} s ({abs(delta_s):.2f} s 단축)"
        )
    else:
        note = (
            f"실측 소요 시간 비교: V-02 {turnaround.total_wall_time_s:.2f} s vs "
            f"V-01 기준 {episode1_wall_time_s:.2f} s (+{delta_s:.2f} s 증가; 단축 미달)"
        )
    return turnaround.model_copy(
        update={
            "baseline_episode1_wall_time_s": episode1_wall_time_s,
            "delta_vs_episode1_s": delta_s,
            "faster_than_episode1": faster,
            "note": note,
        }
    )


def _format_distribution_summary(assumption_row: Any) -> str:
    dist = assumption_row.distribution
    unit_suffix = "" if assumption_row.value.unit is Unit.ONE else f" {assumption_row.value.unit.value}"
    if dist.kind == "uniform":
        return f"U({dist.low:g}, {dist.high:g}){unit_suffix}"
    if dist.kind == "normal":
        return f"N({dist.mean:g}, {dist.std:g}){unit_suffix}"
    return f"fixed({assumption_row.value.value:g}){unit_suffix}"


def _build_key_assumptions(
    project: Project,
    planet: str,
    verdict: Verdict,
    *,
    bodies_directory: Path | None = None,
) -> tuple[V02KeyAssumptionRow, ...]:
    body = load_body(planet, directory=bodies_directory)
    table = verdict_assumption_table(project.assumptions, body, project.design)
    sampled_set = set(verdict.sampled)
    rows: list[V02KeyAssumptionRow] = []
    for row in table.rows:
        rows.append(
            V02KeyAssumptionRow(
                key=row.key,
                label=row.label,
                value=float(row.value.value),
                unit=row.value.unit,
                badge=row.value.badge,
                badge_label_ko=BADGE_LABEL_KO[row.value.badge],
                distribution_kind=row.distribution.kind,
                distribution_summary=_format_distribution_summary(row),
                source_ref=row.value.source.ref,
                sampled_in_verdict=row.key in sampled_set,
            )
        )
    return tuple(rows)


def _build_halo_manifest(
    *,
    project_name: str,
    question_text: str,
    ramp: V02RampGeometrySnapshot,
    planets: Mapping[Literal["earth", "mars", "moon"], V02PlanetEpisodeResult],
    platform: PlatformTag,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> V02HaloManifest:
    """Assemble the fixed 4-segment Halo manifest strictly from recorded runs and verdicts (read-only V4)."""
    durations = {**DEFAULT_SEGMENT_DURATIONS_S, **(dict(segment_durations_s) if segment_durations_s else {})}
    presets = {**DEFAULT_SEGMENT_CAMERA_PRESETS, **(dict(camera_presets) if camera_presets else {})}
    platform_summary = format_platform_tag_summary(platform)

    # 1. question segment
    question_captions: list[V02HaloCaptionLine] = [
        V02HaloCaptionLine(
            id="caption-question-headline",
            segment_id=HaloSegmentId.QUESTION,
            role="question",
            text=question_text,
            editable=True,
            locked=False,
            disableable=False,
            badge=Badge.DECLARED if question_text != V02_DEFAULT_QUESTION_TEXT else Badge.DEFAULT,
        ),
        V02HaloCaptionLine(
            id="caption-question-original-rover",
            segment_id=HaloSegmentId.QUESTION,
            role="provenance_notice",
            text=(
                f"{ORIGINAL_ROVER_NO_TRADEMARK_LABEL} · "
                f"경사로 {ramp.incline_rad:g} rad ({ramp.incline_deg:.1f} deg, 길이 {ramp.length_m:g} m, 선언)"
            ),
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.DECLARED,
        ),
    ]

    # 2. attempt segment (all three planets, strictly read-only from recorded preview runs)
    attempt_captions: list[V02HaloCaptionLine] = [
        V02HaloCaptionLine(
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
    for planet in V02_PLANET_ORDER:
        res = planets[planet]
        preview = res.nominal_preview
        attempt_captions.append(
            V02HaloCaptionLine(
                id=f"caption-attempt-metric-{planet}",
                segment_id=HaloSegmentId.ATTEMPT,
                role="planet_metric",
                text=(
                    f"{res.planet_label_ko}: 등판 도달 x={preview.final_x_m:.3f} m, "
                    f"상승고도 +{preview.elevation_gain_m:.3f} m (최고 z={preview.max_z_m:.3f} m), "
                    f"중력 {res.physics.gravity_m_per_s2:g} m/s^2 ({BADGE_LABEL_KO[res.physics.gravity_badge]}), "
                    f"명목 실행 {preview.goal_result.status.label_ko} [{SAMPLE_OF_MANY_LABEL}]"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
                badge=Badge.SIM,
                unit="m",
            )
        )
        if preview.goal_result.status is Status.FAILED:
            if preview.failure_causes.causes:
                c0 = preview.failure_causes.causes[0]
                fc_text = (
                    f"{res.planet_label_ko} 명목 등판 실패 관측: {c0.kind} (t={c0.time_s:.3f} s, "
                    f"여유비 {c0.margin_ratio:.3f}, 시뮬)"
                )
            else:
                fc_text = (
                    f"{res.planet_label_ko} 명목 등판 실패: 경사로 목표 구간 미도달 "
                    f"(t={preview.failure_causes.failure_time_s or preview.duration_s:.3f} s, 시뮬)"
                )
            attempt_captions.append(
                V02HaloCaptionLine(
                    id=f"caption-attempt-failure-{planet}",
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

    # 3. verdict_reveal segment (p_success, 95% Wilson CI, key assumptions, W-06 model label, H1 PlatformTag, L3)
    verdict_captions: list[V02HaloCaptionLine] = []
    for planet in V02_PLANET_ORDER:
        res = planets[planet]
        v = res.verdict
        if v.p_success is not None and v.ci_low is not None and v.ci_high is not None:
            prob_text = (
                f"{res.planet_label_ko} ({res.asymmetry.category.value}): "
                f"p_success = {_format_percent(v.p_success)} "
                f"[95% Wilson CI {_format_percent(v.ci_low)}, {_format_percent(v.ci_high)}] "
                f"(n = {v.n_samples}, 성공 {v.n_met}/{v.n_met + v.n_failed}, 시뮬)"
            )
        else:
            prob_text = (
                f"{res.planet_label_ko} ({res.asymmetry.category.value}): "
                f"p_success 미산출 (판단 불가 {v.n_undetermined}/{v.n_samples}, 시뮬)"
            )
        verdict_captions.append(
            V02HaloCaptionLine(
                id=f"caption-verdict-prob-{planet}",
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

    # Key assumptions (earth default planet rows + ground_friction range across planets)
    earth_assumptions = planets["earth"].key_assumptions
    for row in earth_assumptions:
        unit_suffix = "" if row.unit is Unit.ONE else f" {row.unit.value}"
        verdict_captions.append(
            V02HaloCaptionLine(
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
            V02HaloCaptionLine(
                id="caption-verdict-uniform-gravity",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="model_label",
                text=f"{UNIFORM_GRAVITY_LABEL} · 모델 밖: {GRAVITY_OUT_OF_MODEL_ITEM}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            ),
            V02HaloCaptionLine(
                id="caption-verdict-platform-tag",
                segment_id=HaloSegmentId.VERDICT_REVEAL,
                role="platform_tag",
                text=f"플랫폼 태그(H1): {platform_summary}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=CAPTION_LOCKED_REASON,
            ),
            V02HaloCaptionLine(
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
    total_mc_samples = sum(planets[p].verdict.n_samples for p in V02_PLANET_ORDER)
    total_mc_met = sum(planets[p].verdict.n_met for p in V02_PLANET_ORDER)
    total_mc_failed = sum(planets[p].verdict.n_failed for p in V02_PLANET_ORDER)
    code_summary = " / ".join(
        f"{planets[p].planet_label_ko} {planets[p].asymmetry.category.value}" for p in V02_PLANET_ORDER
    )
    end_card_captions: list[V02HaloCaptionLine] = [
        V02HaloCaptionLine(
            id="caption-endcard-verdict-codes",
            segment_id=HaloSegmentId.END_CARD,
            role="verdict_code",
            text=f"3행성 등판 판정 요약: {code_summary}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
            badge=Badge.SIM,
        ),
        V02HaloCaptionLine(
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
        V02HaloCaptionLine(
            id="caption-endcard-l3",
            segment_id=HaloSegmentId.END_CARD,
            role="l3_notice",
            text=L3_CAPTION_LINE,
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        ),
        V02HaloCaptionLine(
            id="caption-endcard-meta",
            segment_id=HaloSegmentId.END_CARD,
            role="project_meta",
            text=f"{project_name} · 지구·화성·달 등판 비교 · {ORIGINAL_ROVER_NO_TRADEMARK_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=CAPTION_LOCKED_REASON,
        ),
    ]

    captions_by_segment: dict[HaloSegmentId, tuple[V02HaloCaptionLine, ...]] = {
        HaloSegmentId.QUESTION: tuple(question_captions),
        HaloSegmentId.ATTEMPT: tuple(attempt_captions),
        HaloSegmentId.VERDICT_REVEAL: tuple(verdict_captions),
        HaloSegmentId.END_CARD: tuple(end_card_captions),
    }

    cursor = 0.0
    segments: list[V02HaloSegmentSpec] = []
    for seg_id_str in HALO_SEGMENT_IDS:
        seg_id = HaloSegmentId(seg_id_str)
        dur = float(durations[seg_id_str])
        if not math.isfinite(dur) or dur <= 0.0:
            raise ValueError(f"segment {seg_id_str!r} duration must be finite and > 0, got {dur!r}")
        start_s = round(cursor, 6)
        end_s = round(cursor + dur, 6)
        segments.append(
            V02HaloSegmentSpec(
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
    trajectory_hashes = {p: planets[p].nominal_preview.trajectory.hash for p in V02_PLANET_ORDER}
    frames_digests = {p: planets[p].nominal_preview.frames_digest for p in V02_PLANET_ORDER}
    verdict_summary_by_planet = {
        p: {
            "category": planets[p].asymmetry.category.value,
            "p_success": planets[p].verdict.p_success,
            "ci_low": planets[p].verdict.ci_low,
            "ci_high": planets[p].verdict.ci_high,
            "ci_method": planets[p].verdict.ci_method,
            "n_samples": planets[p].verdict.n_samples,
            "n_met": planets[p].verdict.n_met,
            "n_failed": planets[p].verdict.n_failed,
            "n_undetermined": planets[p].verdict.n_undetermined,
            "elevation_gain_m": planets[p].nominal_preview.elevation_gain_m,
            "final_x_m": planets[p].nominal_preview.final_x_m,
            "share_web_url": planets[p].share_urls.web_url,
            "share_payload_hash": planets[p].share_urls.payload_hash,
        }
        for p in V02_PLANET_ORDER
    }

    manifest_core = {
        "schema_version": V02_SCHEMA_VERSION,
        "episode_id": V02_EPISODE_ID,
        "coordinate_frame": V02_COORDINATE_FRAME,
        "starter_id": V02_STARTER_ID,
        "project_name": project_name,
        "question_text": question_text,
        "total_duration_s": total_duration_s,
        "segments": [s.model_dump(mode="json") for s in segments],
        "trajectory_hashes": trajectory_hashes,
        "frames_digests": frames_digests,
        "verdict_summary_by_planet": verdict_summary_by_planet,
        "platform": platform.model_dump(mode="json"),
        "platform_summary": platform_summary,
        "original_rover_notice": ORIGINAL_ROVER_NO_TRADEMARK_LABEL,
        "l3_notice": L3_CAPTION_LINE,
        "v4_notice": V4_TRAJECTORY_MATCH_NOTICE,
    }
    return V02HaloManifest(
        schema_version=V02_SCHEMA_VERSION,
        episode_id=V02_EPISODE_ID,
        coordinate_frame=V02_COORDINATE_FRAME,
        starter_id=V02_STARTER_ID,
        project_name=project_name,
        question_text=question_text,
        total_duration_s=total_duration_s,
        segments=tuple(segments),
        trajectory_hashes=trajectory_hashes,
        frames_digests=frames_digests,
        verdict_summary_by_planet=verdict_summary_by_planet,
        platform=platform,
        platform_summary=platform_summary,
        original_rover_notice=ORIGINAL_ROVER_NO_TRADEMARK_LABEL,
        l3_notice=L3_CAPTION_LINE,
        v4_notice=V4_TRAJECTORY_MATCH_NOTICE,
        manifest_hash=_sha256(manifest_core),
    )


def verify_v02_rover_halo(
    bundle_or_planets: V02RoverHaloBundle | Mapping[Literal["earth", "mars", "moon"], V02PlanetEpisodeResult],
    *,
    manifest: V02HaloManifest | None = None,
    starter: StarterProjectBundle | None = None,
    share_codec: ShareLinkCodec | None = None,
) -> V02CheckReport:
    """Verify every V1, V4, V5, and H1 invariant on a V-02 Episode 2 rover climbing bundle."""
    if isinstance(bundle_or_planets, V02RoverHaloBundle):
        planets = bundle_or_planets.planets
        active_manifest = bundle_or_planets.manifest if manifest is None else manifest
        expected_platform = bundle_or_planets.platform
    else:
        planets = bundle_or_planets
        if manifest is None:
            raise ValueError("manifest is required when passing a planets mapping directly")
        active_manifest = manifest
        expected_platform = manifest.platform

    starter_bundle = load_starter(V02_STARTER_ID) if starter is None else starter
    codec = ShareLinkCodec() if share_codec is None else share_codec

    violations: list[str] = []

    # 1. All three planets present
    all_three_planets_present_ok = tuple(planets.keys()) == V02_PLANET_ORDER
    if not all_three_planets_present_ok:
        violations.append(f"세 행성({V02_PLANET_ORDER}) 결과가 모두 있어야 한다")

    # 2. H1 PlatformTag completeness and uniformity across all previews, verdicts, and manifest
    h1_ok = True
    platform_dict = expected_platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        if comp not in platform_dict:
            h1_ok = False
            violations.append(f"H1 PlatformTag 구성요소 누락: {comp}")
    for planet in V02_PLANET_ORDER:
        if planet not in planets:
            continue
        res = planets[planet]
        if res.verdict.platform != expected_platform or res.nominal_preview.trajectory.platform != expected_platform:
            h1_ok = False
            violations.append(f"{planet}: PlatformTag가 번들 플랫폼 태그와 다르다")

    # 3. V1 honest verdicts (n_samples >= 2, Wilson CI, preview is_verdict=False, W-06 labels)
    v1_verdicts_ok = True
    for planet in V02_PLANET_ORDER:
        if planet not in planets:
            continue
        res = planets[planet]
        if res.nominal_preview.is_verdict is not False:
            v1_verdicts_ok = False
            violations.append(f"{planet}: nominal preview가 is_verdict=False가 아니다")
        if res.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
            v1_verdicts_ok = False
            violations.append(f"{planet}: 몬테카를로 표본 수가 {MIN_MONTE_CARLO_SAMPLES} 미만이다")
        if res.verdict.ci_method != "wilson_95" or res.verdict.badge != "sim":
            v1_verdicts_ok = False
            violations.append(f"{planet}: 판정 배지 또는 95% Wilson CI 형식이 올바르지 않다")
        if UNIFORM_GRAVITY_LABEL not in res.model_labels:
            v1_verdicts_ok = False
            violations.append(f"{planet}: W-06 균일 중력 모델 라벨이 누락됐다")
        if not res.key_assumptions:
            v1_verdicts_ok = False
            violations.append(f"{planet}: 핵심 가정표가 비어 있다")

    # 4. V1 mandatory captions locked & present
    v1_captions_ok = True
    all_lines = [line for seg in active_manifest.segments for line in seg.captions]
    for line in all_lines:
        if line.role != "question" and (not line.locked or line.disableable):
            v1_captions_ok = False
            violations.append(f"필수 V1 자막 '{line.id}'가 잠겨 있지 않거나 끌 수 있다")
    reveal_seg = next((s for s in active_manifest.segments if s.id is HaloSegmentId.VERDICT_REVEAL), None)
    end_seg = next((s for s in active_manifest.segments if s.id is HaloSegmentId.END_CARD), None)
    if reveal_seg is None or not any("p_success" in c.text for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 p_success 자막이 누락됐다")
    if reveal_seg is None or not any(L3_EMPTY_LABEL in c.text for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 L3 '실물 검증 없음' 자막이 누락됐다")
    if end_seg is None or not any(L3_EMPTY_LABEL in c.text for c in end_seg.captions):
        v1_captions_ok = False
        violations.append("end_card 구간에 L3 '실물 검증 없음' 자막이 누락됐다")
    if reveal_seg is None or not any(c.role == "assumption" for c in reveal_seg.captions):
        v1_captions_ok = False
        violations.append("verdict_reveal 구간에 핵심 가정 자막이 누락됐다")

    # 5. V1 no forbidden overclaiming phrases
    all_caption_texts = [line.text for line in all_lines]
    forbidden_hits = _find_forbidden(all_caption_texts, FORBIDDEN_HALO_PHRASES)
    v1_no_forbidden_ok = len(forbidden_hits) == 0
    if not v1_no_forbidden_ok:
        violations.append(f"금지된 V1 과장 문구 발견: {', '.join(forbidden_hits)}")

    # 6. V4 trajectory hash integrity between planet previews and manifest
    v4_ok = True
    for planet in V02_PLANET_ORDER:
        if planet not in planets:
            continue
        res = planets[planet]
        if active_manifest.trajectory_hashes.get(planet) != res.nominal_preview.trajectory.hash:
            v4_ok = False
            violations.append(f"{planet}: 매니페스트 궤적 해시가 기록된 프리뷰 궤적 해시와 다르다")
        if active_manifest.frames_digests.get(planet) != res.nominal_preview.frames_digest:
            v4_ok = False
            violations.append(f"{planet}: 매니페스트 프레임 다이제스트가 기록된 프레임과 다르다")

    # 7. V5 original rover / zero trademark terms + clean provenance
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
    for planet in V02_PLANET_ORDER:
        if planet not in planets:
            continue
        res = planets[planet]
        if res.placement_finding_count != 0:
            v5_provenance_ok = False
            violations.append(f"{planet}: 배치 검사(check_placement)에 오류가 있다")
        for row in res.key_assumptions:
            if not row.source_ref.strip():
                v5_provenance_ok = False
                violations.append(f"{planet}: 가정 '{row.key}' 출처가 비어 있다")

    # 8. Share link round-trip integrity per planet
    share_ok = True
    for planet in V02_PLANET_ORDER:
        if planet not in planets:
            continue
        res = planets[planet]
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
                violations.append(f"{planet}: 공유 URL 왕복 검증이 원본 해시·모드와 일치하지 않는다")
        except Exception as exc:
            share_ok = False
            violations.append(f"{planet}: 공유 URL 왕복 디코딩 실패: {exc}")

    # 9. Cross-planet physics distinction (gravity ordering Earth > Mars > Moon & distinct trajectory hashes)
    cross_planet_ok = False
    climb_elevation_ok = False
    if all_three_planets_present_ok:
        g_earth = planets["earth"].physics.gravity_m_per_s2
        g_mars = planets["mars"].physics.gravity_m_per_s2
        g_moon = planets["moon"].physics.gravity_m_per_s2
        traj_hashes = {planets[p].nominal_preview.trajectory.hash for p in V02_PLANET_ORDER}
        cross_planet_ok = (g_earth > g_mars > g_moon) and (len(traj_hashes) == len(V02_PLANET_ORDER))
        if not cross_planet_ok:
            violations.append("세 행성 중력 순서(지구 > 화성 > 달) 또는 행성별 궤적 해시 구분이 성립하지 않는다")

        climb_elevation_ok = all(planets[p].nominal_preview.elevation_gain_m > 0.0 for p in V02_PLANET_ORDER)
        if not climb_elevation_ok:
            violations.append("세 행성 중 경사로 상승 고도(> 0 m)가 관측되지 않은 실행이 있다")

    passed = len(violations) == 0
    notice = (
        "V-02 Halo 2편 검증 통과: 세 행성 로버 등판 실측 MuJoCo 궤적·정직한 판정·H1 플랫폼 태그·V4 궤적 불변·V5 자체 제작 로버 확인"
        if passed
        else f"V-02 Halo 2편 검증 실패 ({len(violations)}건): {violations[0]}"
    )
    return V02CheckReport(
        passed=passed,
        v1_honest_verdicts_ok=v1_verdicts_ok,
        v1_mandatory_captions_locked_ok=v1_captions_ok,
        v1_no_forbidden_phrases_ok=v1_no_forbidden_ok,
        v4_trajectory_integrity_ok=v4_ok,
        v5_original_no_trademark_ok=v5_original_ok,
        v5_clean_provenance_ok=v5_provenance_ok,
        h1_platform_tag_consistent_ok=h1_ok,
        share_links_roundtrip_ok=share_ok,
        all_three_planets_present_ok=all_three_planets_present_ok,
        cross_planet_physics_distinct_ok=cross_planet_ok,
        rover_climb_elevation_observed_ok=climb_elevation_ok,
        violations=tuple(violations),
        notice=notice,
    )


def audit_v4_presentation_edit(
    bundle: V02RoverHaloBundle,
    *,
    question_text: str | None = None,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> tuple[V02HaloManifest, V02V4EditAuditReport]:
    """Apply presentation-only Halo edits (question copy, segment duration, camera preset) and verify V4 immutability."""
    before = bundle.manifest
    after = _build_halo_manifest(
        project_name=before.project_name,
        question_text=before.question_text if question_text is None else question_text,
        ramp=bundle.ramp,
        planets=bundle.planets,
        platform=bundle.platform,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )
    mismatched = tuple(
        p
        for p in V02_PLANET_ORDER
        if before.trajectory_hashes[p] != after.trajectory_hashes[p]
        or before.frames_digests[p] != after.frames_digests[p]
    )
    physics_unchanged = len(mismatched) == 0
    presentation_changed = before.manifest_hash != after.manifest_hash
    report = V02V4EditAuditReport(
        passed=physics_unchanged,
        presentation_changed=presentation_changed,
        physics_unchanged=physics_unchanged,
        before_manifest_hash=before.manifest_hash,
        after_manifest_hash=after.manifest_hash,
        before_trajectory_hashes=dict(before.trajectory_hashes),
        after_trajectory_hashes=dict(after.trajectory_hashes),
        mismatched_planets=mismatched,
        notice=V4_TRAJECTORY_MATCH_NOTICE if physics_unchanged else V4_TRAJECTORY_MISMATCH_NOTICE,
    )
    return after, report


def compare_v02_halo_bundles(
    a: V02RoverHaloBundle,
    b: V02RoverHaloBundle,
) -> V02CrossRunComparison:
    """Compare two V-02 bundles honestly under A0-05 H1/H2/H5 rules."""
    same_platform = a.platform == b.platform
    traj_cmps = {
        p: compare_trajectories(
            a.planets[p].nominal_preview.trajectory,
            b.planets[p].nominal_preview.trajectory,
        )
        for p in V02_PLANET_ORDER
    }
    verdict_cmps = {
        p: compare_verdicts(a.planets[p].verdict, b.planets[p].verdict)
        for p in V02_PLANET_ORDER
    }
    all_matched = same_platform and all(
        traj_cmps[p] is TrajectoryComparison.MATCH and verdict_cmps[p].status is VerdictComparison.MATCH
        for p in V02_PLANET_ORDER
    )
    if not same_platform:
        notice = "플랫폼 태그가 달라 재현 일치로 취급하지 않는다 (A0-05 H2/H5: NOT_COMPARABLE)"
    elif all_matched:
        notice = "같은 플랫폼 태그에서 세 행성의 궤적 해시와 몬테카를로 판정이 비트 단위로 일치했다 (H2)"
    else:
        notice = "같은 플랫폼 태그에서 일부 행성의 궤적 또는 판정이 일치하지 않았다 (H2 MISMATCH)"
    return V02CrossRunComparison(
        same_platform=same_platform,
        all_matched=all_matched,
        trajectory_comparisons=traj_cmps,
        verdict_comparisons=verdict_cmps,
        notice=notice,
    )


def build_v02_rover_halo(
    *,
    seed: int = DEFAULT_V02_SEED,
    n_samples: int = DEFAULT_V02_N_SAMPLES,
    duration_s: float = DEFAULT_V02_DURATION_S,
    timestep_s: float = DEFAULT_V02_TIMESTEP_S,
    goal: Goal | None = None,
    question_text: str = V02_DEFAULT_QUESTION_TEXT,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
    baseline_episode1_wall_time_s: float | None = None,
    starters_directory: Path | None = None,
    bodies_directory: Path | None = None,
    cache: PartCache | None = None,
) -> V02RoverHaloBundle:
    """Execute the full reproducible V-02 Episode 2 Rover Halo pipeline across Earth, Mars, and the Moon.

    Runs the canonical `data/starters/four-wheel-car.json` rover + ramp project on real MuJoCo
    (`PreviewRun` + `run_verdict`) for every planet in `BODY_IDS = ("earth", "mars", "moon")`,
    attaches H1 `PlatformTag`, V1 honest verdicts & Wilson 95% CIs, J-06 failure causes, X-03a L0
    static tip-over check, W-06 uniform-gravity disclosures, GD-05 static share links, turnaround
    timing (with optional comparison against Episode 1), and a verified 4-segment Halo manifest.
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
    if baseline_episode1_wall_time_s is not None and (
        not math.isfinite(baseline_episode1_wall_time_s) or baseline_episode1_wall_time_s <= 0.0
    ):
        raise ValueError(
            f"baseline_episode1_wall_time_s must be finite and > 0, got {baseline_episode1_wall_time_s!r}"
        )

    t_start = time.perf_counter()
    starter = load_starter(V02_STARTER_ID, directory=starters_directory)
    active_goal = build_v02_rover_climb_goal() if goal is None else goal
    active_goal_hash = goal_hash(active_goal)
    part_cache = PartCache(max_entries=64) if cache is None else cache
    share_codec = ShareLinkCodec()

    # Extract ramp geometry and L0 static tip-over analysis once from the canonical starter.
    prop_id, ramp_x, ramp_len, ramp_width, ramp_incline_rad = _extract_ramp_spec(starter.project)
    ramp_snapshot = V02RampGeometrySnapshot(
        prop_id=prop_id,
        center_x_m=ramp_x,
        length_m=ramp_len,
        width_m=ramp_width,
        incline_rad=ramp_incline_rad,
        incline_deg=math.degrees(ramp_incline_rad),
        crest_rise_m=ramp_len * math.sin(ramp_incline_rad),
    )

    body_tree = build_body_tree(starter.project, cache=part_cache)
    tip = tipover(body_tree)
    if tip.margin is None or tip.tipover_angle is None:
        raise RuntimeError("four-wheel-car starter failed static tipover support check")
    static_tipover = V02StaticTipoverSnapshot(
        mass_kg=tip.mass,
        com_height_m=tip.com_height,
        support_kind=tip.kind,
        margin_m=tip.margin,
        tipover_angle_rad=tip.tipover_angle,
        tipover_angle_deg=math.degrees(tip.tipover_angle),
        stable_on_flat_ground=tip.stable,
        ramp_incline_within_static_tipover=ramp_incline_rad < tip.tipover_angle,
    )

    planet_results: dict[Literal["earth", "mars", "moon"], V02PlanetEpisodeResult] = {}
    preview_wall_by_planet: dict[Literal["earth", "mars", "moon"], float] = {}
    verdict_wall_by_planet: dict[Literal["earth", "mars", "moon"], float] = {}
    bundle_platform: PlatformTag | None = None

    for planet in V02_PLANET_ORDER:
        project = load_starter_project(V02_STARTER_ID, planet=planet, directory=starters_directory)
        p_hash = project_hash(project)
        expected_p_hash = starter.replay.planet_project_hashes[planet]
        if p_hash != expected_p_hash:
            raise RuntimeError(
                f"{planet}: project_hash {p_hash} != starter expected hash {expected_p_hash}"
            )
        placement_findings = check_placement(project)
        if placement_findings:
            summary = "; ".join(f"{f.code.value}: {f.message}" for f in placement_findings)
            raise RuntimeError(f"{planet}: four-wheel-car starter failed placement check: {summary}")

        body = load_body(planet, directory=bodies_directory)
        weight_n = tip.mass * body.gravity.value
        physics = V02PlanetPhysicsSnapshot(
            planet=planet,
            planet_label_ko=V02_PLANET_LABELS_KO[planet],
            gravity_m_per_s2=body.gravity.value,
            gravity_badge=body.gravity.badge,
            gravity_source_ref=body.gravity.source.ref,
            atmosphere_density_kg_per_m3=body.atmosphere_density.value,
            atmosphere_badge=body.atmosphere_density.badge,
            ground_friction_nominal=body.ground_friction.value.value,
            ground_friction_low=body.ground_friction.distribution.low,
            ground_friction_high=body.ground_friction.distribution.high,
            ground_friction_badge=body.ground_friction.value.badge,
            rover_weight_n=weight_n,
            ramp_parallel_gravity_n=weight_n * math.sin(ramp_incline_rad),
            ramp_normal_force_n=weight_n * math.cos(ramp_incline_rad),
        )

        # 1. Deterministic nominal MuJoCo preview run (`RunKind.PREVIEW`, NOT a verdict)
        t_prev = time.perf_counter()
        preview_run = PreviewRun(
            project,
            run_id=f"{V02_EPISODE_ID}-{planet}-nominal-{seed}",
            project_id=V02_STARTER_ID,
            revision=0,
            duration_s=duration_s,
            seed=seed,
            kind=RunKind.PREVIEW,
            frame_every_ticks=1,
            cache=part_cache,
            timestep_s=timestep_s,
        )
        stream = list(preview_run)
        frames: list[Frame] = stream[:-1]
        ended: RunEnded = stream[-1]
        started: RunStarted = preview_run.started
        preview_wall_s = max(0.0, time.perf_counter() - t_prev)
        preview_wall_by_planet[planet] = preview_wall_s
        if ended.end.reason != "completed":
            raise RuntimeError(f"{planet}: nominal preview ended with reason {ended.end.reason!r}")

        nominal_goal_res = evaluate_goal(active_goal, started, frames, ended)
        failure_report = classify_failure_causes(active_goal, started, frames, ended)
        (
            start_x,
            final_x,
            max_x,
            max_abs_y,
            start_z,
            final_z,
            max_z,
            elevation_gain,
            max_speed,
            positions,
        ) = _extract_rover_climb_kinematics(
            frames,
            body_id=V02_CHASSIS_INSTANCE_ID,
            timestep_s=started.timestep_s,
        )
        gravity_scope = assess_trajectory_gravity_scope(
            planet,
            positions,
            bodies_directory=bodies_directory,
        )
        frames_digest = _compute_frames_digest(frames)
        nominal_preview = V02NominalPreviewRecord(
            run_id=started.run_id,
            planet=planet,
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
            elevation_gain_m=elevation_gain,
            max_speed_m_s=max_speed,
            goal_result=nominal_goal_res,
            failure_causes=failure_report,
            trajectory=ended.end.trajectory,
            frames_digest=frames_digest,
            gravity_scope_status=gravity_scope.status.value,
            within_uniform_gravity_scope=gravity_scope.within_validity_scope,
            elapsed_wall_s=preview_wall_s,
        )

        # 2. Honest Monte Carlo verdict (`run_verdict`, real MuJoCo samples with H1 PlatformTag)
        t_verd = time.perf_counter()
        verdict = run_verdict(
            project,
            active_goal,
            n=n_samples,
            seed=seed,
            duration_s=duration_s,
            project_id=V02_STARTER_ID,
            revision=0,
            cache=part_cache,
        )
        verdict_wall_s = max(0.0, time.perf_counter() - t_verd)
        verdict_wall_by_planet[planet] = verdict_wall_s
        asymmetry = classify_verdict_asymmetry(verdict=verdict)

        if bundle_platform is None:
            bundle_platform = verdict.platform
        elif verdict.platform != bundle_platform:
            raise RuntimeError(
                f"{planet}: PlatformTag drifted mid-run relative to earth (H1 invariant violated)"
            )

        # 3. Key assumptions + mandatory W-06 uniform gravity disclosures
        table = verdict_assumption_table(project.assumptions, body, project.design)
        model_labels = assumption_table_gravity_labels(table, existing_labels=verdict.model_labels)
        out_of_model_disclosures = _dedupe((GRAVITY_OUT_OF_MODEL_ITEM, *DEFAULT_MODEL_EXCLUSIONS_KO))
        key_assumptions = _build_key_assumptions(
            project,
            planet,
            verdict,
            bodies_directory=bodies_directory,
        )

        # 4. Cross-runtime static share bundle & URLs (GD-05 / H-03a)
        share_payload = share_codec.build_payload(
            project,
            project_id=V02_STARTER_ID,
            revision=0,
            origin_runtime=ClientRuntime.WEB,
            replay_mode=ReplayMode.RECORDED_REPLAY,
            verdict=verdict,
            trajectory=ended.end.trajectory,
            extra_labels=(ORIGINAL_ROVER_NO_TRADEMARK_LABEL, UNIFORM_GRAVITY_LABEL),
        )
        share_urls = share_codec.build_replay_urls(share_payload)

        planet_results[planet] = V02PlanetEpisodeResult(
            planet=planet,
            planet_label_ko=V02_PLANET_LABELS_KO[planet],
            project_hash=p_hash,
            starter_expected_project_hash=expected_p_hash,
            physics=physics,
            nominal_preview=nominal_preview,
            verdict=verdict,
            asymmetry=asymmetry,
            key_assumptions=key_assumptions,
            model_labels=model_labels,
            out_of_model_disclosures=out_of_model_disclosures,
            share_payload=share_payload,
            share_urls=share_urls,
            verdict_elapsed_wall_s=verdict_wall_s,
        )

    assert bundle_platform is not None
    manifest = _build_halo_manifest(
        project_name=starter.name,
        question_text=question_text,
        ramp=ramp_snapshot,
        planets=planet_results,
        platform=bundle_platform,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )
    verification = verify_v02_rover_halo(
        planet_results,
        manifest=manifest,
        starter=starter,
        share_codec=share_codec,
    )
    total_wall_s = max(0.0, time.perf_counter() - t_start)

    turnaround = V02TurnaroundRecord(
        total_wall_time_s=total_wall_s,
        preview_wall_time_by_planet_s=preview_wall_by_planet,
        verdict_wall_time_by_planet_s=verdict_wall_by_planet,
        note=f"V-02 실측 총 소요 시간 {total_wall_s:.2f} s (V-01 기준 시간 미제공)",
    )
    if baseline_episode1_wall_time_s is not None:
        turnaround = compare_turnaround_vs_episode1(
            turnaround,
            episode1_wall_time_s=baseline_episode1_wall_time_s,
        )

    honesty_labels = _dedupe(
        (
            VERDICT_LABEL,
            CI_LABEL,
            PLATFORM_LABEL,
            UNIFORM_GRAVITY_LABEL,
            PREVIEW_NOT_VERDICT_LABEL,
            L3_CAPTION_LINE,
            ORIGINAL_ROVER_NO_TRADEMARK_LABEL,
            V4_TRAJECTORY_MATCH_NOTICE,
        )
    )
    return V02RoverHaloBundle(
        starter_name=starter.name,
        ramp=ramp_snapshot,
        static_tipover=static_tipover,
        goal=active_goal,
        goal_hash=active_goal_hash,
        seed=seed,
        n_samples=n_samples,
        duration_s=duration_s,
        timestep_s=timestep_s,
        platform=bundle_platform,
        planets=planet_results,
        manifest=manifest,
        verification=verification,
        turnaround=turnaround,
        total_wall_time_s=total_wall_s,
        honesty_labels=honesty_labels,
    )


__all__ = [
    "CAPTION_LOCKED_REASON",
    "DEFAULT_SEGMENT_CAMERA_PRESETS",
    "DEFAULT_SEGMENT_DURATIONS_S",
    "DEFAULT_V02_CLIMB_HALF_WIDTH_Y_M",
    "DEFAULT_V02_CLIMB_MAX_X_M",
    "DEFAULT_V02_CLIMB_MAX_Z_M",
    "DEFAULT_V02_CLIMB_MIN_X_M",
    "DEFAULT_V02_CLIMB_MIN_Z_M",
    "DEFAULT_V02_DURATION_S",
    "DEFAULT_V02_N_SAMPLES",
    "DEFAULT_V02_SEED",
    "DEFAULT_V02_TIMESTEP_S",
    "FORBIDDEN_HALO_PHRASES",
    "FORBIDDEN_TRADEMARK_TERMS",
    "HALO_SEGMENT_IDS",
    "HALO_SEGMENT_LABELS_KO",
    "L3_CAPTION_LINE",
    "L3_EMPTY_LABEL",
    "ORIGINAL_ROVER_NO_TRADEMARK_LABEL",
    "PLATFORM_TAG_H1_COMPONENTS",
    "PREVIEW_NOT_VERDICT_LABEL",
    "SAMPLE_OF_MANY_LABEL",
    "V02_CHASSIS_INSTANCE_ID",
    "V02_COORDINATE_FRAME",
    "V02_DEFAULT_QUESTION_TEXT",
    "V02_EPISODE_ID",
    "V02_PLANET_LABELS_KO",
    "V02_PLANET_ORDER",
    "V02_RAMP_PROP_ID",
    "V02_SCHEMA_VERSION",
    "V02_STARTER_ID",
    "V4_TRAJECTORY_MATCH_NOTICE",
    "V4_TRAJECTORY_MISMATCH_NOTICE",
    "HaloSegmentId",
    "V02CheckReport",
    "V02CrossRunComparison",
    "V02HaloCaptionLine",
    "V02HaloManifest",
    "V02HaloSegmentSpec",
    "V02KeyAssumptionRow",
    "V02NominalPreviewRecord",
    "V02PlanetEpisodeResult",
    "V02PlanetPhysicsSnapshot",
    "V02RampGeometrySnapshot",
    "V02RoverHaloBundle",
    "V02StaticTipoverSnapshot",
    "V02TurnaroundRecord",
    "V02V4EditAuditReport",
    "audit_v4_presentation_edit",
    "build_v02_rover_climb_goal",
    "build_v02_rover_halo",
    "compare_turnaround_vs_episode1",
    "compare_v02_halo_bundles",
    "format_platform_tag_summary",
    "verify_v02_rover_halo",
]
