"""CB-09a Demo Halo: Ground Vehicle Duel (Two Kinetic Vehicles on Earth; issue #337).

Reproducible S2 combat demo Halo pipeline and verifier built strictly inside the
Kinetra combat safety line (`docs/process/combat-safety-line.md`,
`docs/plan/studio-plan.md` §15.3):

    bundle = build_cb09a_ground_duel_halo()
    audit = verify_cb09a_ground_duel_halo(bundle)

Core invariants:
1. **Strict combat safety line (game-level kinetic/structural duel ONLY):**
   - Two abstract kinetic four-wheel ground vehicles (`진영 A · 중장갑 충각차`,
     `진영 B · 경량 기동차`) assembled from Kinetra's canonical `rocket-car`
     platform geometry, cited B-07 materials (`al6061-t6`, `steel-a36`,
     `cfrp-8552-as4-pw`, `pom-delrin-150`), and a `game_only` front armor plate
     attached via a breakable fixed joint (`armor-weld`).
   - ZERO explosives, propellants, warheads, fuzes, real weapons, military
     designations/insignia, guidance, or auto-aim.
   - Mandatory non-removable Korean labels appear in every Halo segment cue,
     SRT/WebVTT subtitle track, end card, shared play-page banner/HTML, and
     manifest:
     - `COMBAT_HALO_DISCLAIMER` (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`)
     - `SIMPLIFIED_MODEL_LABEL` (`"단순화 모델"`)
     Both are locked (`locked=True`, `disableable=False`) and audited by both
     `CombatHaloRenderer` (CB-07c) and `check_manifest_compliance` (CB-03).
2. **Zero fabricated numbers & zero hardcoded planet/liquid constants (V1 / W-01 / FL-02a):**
   - Earth gravity, atmosphere density, and ground-friction distribution are loaded
     solely from `kinetra_core.load_body("earth")` (`data/bodies/earth.json`).
   - Nominal preview trajectory, contact ticks, structural break loads, Monte Carlo
     win rates, 95% Wilson score CIs, 95% Tango difference CI, and wall-clock
     turnaround measurements all come strictly from live MuJoCo execution via
     `PvpArenaSession` and `run_combat_verdict`.
3. **Honest V1 single-run preview vs multi-run Monte Carlo verdict:**
   - The nominal single duel preview (`PvpArenaSession`, `n = 1`) is explicitly
     tagged `is_statistical_verdict=False` with `"1회 실행. 판정이 아닙니다"` and
     `"플레이 물리. 판정이 아닙니다"` (never labeled as a win-rate verdict).
   - The official duel verdict runs `run_combat_verdict(..., n_runs >= 2)` with
     both sides driven exclusively by saved deterministic control schedules
     (`ControlMode.SCHEDULE`), reporting exact 95% Wilson CIs for P1/P2/draw
     rates, 95% Tango paired trinomial difference CI (`"우세 없음"` whenever 0
     lies in the CI, `"판정 불가"` when `valid_runs == 0`), key assumptions with
     V5 badges, and L3 `"실물 검증 없음"`.
4. **H1 PlatformTag & V4 trajectory integrity:**
   - Both the nominal single-run preview and every Monte Carlo verdict run carry
     the full 8-component H1 `PlatformTag` (`os`, `cpu`, `image_digest`, `engine`,
     `runtime`, `core_build`, `compute`, `threads`) and must match identically.
   - Presentation-only manifest edits (`question_text`, `camera_presets`,
     `segment_durations_s`) preserve the recorded `TrajectoryEvidence` SHA-256
     hash, `replay_hash`, and `frames_digest` verbatim (`audit_cb09a_v4_presentation_edit`).
   - Cross-run comparisons use `compare_trajectories` and `compare_combat_verdicts`
     and honestly report `NOT_COMPARABLE` when platform tags differ (H2 / H5).
5. **Zero CAD/BOM physical export of combat parts (CB-07b / HW-02a):**
   - Every duel vehicle's `front-armor-plate` combat part is audited through
     `CombatExportGuard` (`GuardMode.BLOCK` rejects with `CombatExportBlockedError`;
     `GuardMode.STRIP` strips `front-armor-plate`, `armor-plate-1`, and `armor-weld`
     from BOM and hardware spec sheet with 0 leaked tokens and attaches
     `"대결 부품은 내보내지 않습니다(안전선)"`).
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

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BADGE_LABEL_KO,
    Assumption,
    Badge,
    Frame,
    PlatformTag,
    Project,
    TrajectoryComparison,
    TrajectoryEvidence,
    Unit,
    check_placement,
    compare_trajectories,
    load_body,
    load_material_catalog,
    project_hash,
    verdict_assumption_table,
)
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    has_real_weapon_designation,
)
from kinetra_core.frames import MAX_SEED
from kinetra_core.starters import load_starter_project
from kinetra_engine.break_threshold import SIMPLIFIED_MODEL_LABEL
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.export.combat_guard import (
    COMBAT_EXCLUSION_REASON_KO,
    CombatExportBlockedError,
    CombatExportGuard,
    GuardMode,
    guard_export_bundle,
    scan_text_for_leaked_tokens,
)
from kinetra_engine.export.share_link import (
    ClientRuntime,
    ReplayMode,
    ReplayUrls,
    ShareLinkCodec,
    ShareLinkPayload,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.halo import (
    COMBAT_HALO_DISCLAIMER,
    COMBAT_HALO_DISCLAIMER_LOCK_REASON,
    COMBAT_HALO_L3_EMPTY_LABEL,
    COMBAT_HALO_SEGMENT_IDS,
    COMBAT_HALO_SEGMENT_LABELS,
    COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL,
    COMBAT_HALO_V4_TRAJECTORY_NOTICE,
    COMBAT_HALO_VERDICT_LOCK_REASON,
    FORBIDDEN_COMBAT_HALO_PHRASES,
    CombatHaloExportBundle,
    CombatHaloPackage,
    CombatHaloRenderConfig,
    CombatHaloRenderer,
    validate_combat_halo_export,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    PLAY_PHYSICS_LABEL,
    SERIES_PLATFORM_LABEL,
    SERIES_WILSON_CI_LABEL,
    SINGLE_MATCH_LABEL,
    PlayerSlot,
    PvpMatchConfig,
    PvpMatchResult,
    PvpTerminationReason,
    PvpWinner,
)
from kinetra_engine.pvp.policy_check import check_manifest_compliance
from kinetra_engine.pvp.rules import (
    COMBAT_RULES_DENOMINATOR_LABEL,
    CombatRules,
    FairnessReport,
    JointBreakRule,
    TimeoutPolicy,
    VictoryRule,
    validate_match_fairness,
)
from kinetra_engine.pvp.session import PvpArenaSession
from kinetra_engine.pvp.verdict import (
    COMBAT_DIFF_CI_LABEL,
    COMBAT_VERDICT_METHOD_LABEL,
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatVerdict,
    CombatVerdictComparison,
    CombatVerdictComparisonResult,
    ControlMode,
    SingleMatchVerdictNotice,
    compare_combat_verdicts,
    run_combat_verdict,
    single_match_verdict_notice,
)

# ---------------------------------------------------------------------------
# Canonical CB-09a constants & mandatory safety / honesty labels
# (Zero hardcoded planet gravity or liquid density literals)
# ---------------------------------------------------------------------------

CB09A_EPISODE_ID: Literal["cb09a-ground-duel-halo"] = "cb09a-ground-duel-halo"
CB09A_SCHEMA_VERSION: Literal[1] = 1
CB09A_PLANET: Literal["earth"] = "earth"
CB09A_PLANET_LABEL_KO: Literal["지구"] = "지구"
CB09A_COORDINATE_FRAME: Literal["z_up_right_handed"] = "z_up_right_handed"
CB09A_COMBAT_PART_ID: Literal["front-armor-plate"] = "front-armor-plate"
CB09A_COMBAT_INSTANCE_ID: Literal["armor-plate-1"] = "armor-plate-1"
CB09A_COMBAT_JOINT_ID: Literal["armor-weld"] = "armor-weld"

CB09A_P1_DISPLAY_NAME: str = "진영 A · 중장갑 충각차"
CB09A_P2_DISPLAY_NAME: str = "진영 B · 경량 기동차"

DEFAULT_CB09A_SEED: int = 202609
"""Deterministic seed for CB-09a nominal preview and Monte Carlo combat verdict."""

DEFAULT_CB09A_N_RUNS: int = 4
"""Default Monte Carlo scheduled duel count (`>= MIN_PVP_SERIES_RUNS`, V1)."""

DEFAULT_CB09A_DURATION_S: float = 1.2
"""Simulated duel horizon [s] on Earth ground arena (badge: 기본값)."""

DEFAULT_CB09A_TIMESTEP_S: float = 0.002
"""Engine public timestep [s] (`MAX_TIMESTEP_S`, 500 Hz; badge: 기본값)."""

DEFAULT_CB09A_SPAWN_DISTANCE_M: float = 1.1
"""Center-to-center spawn distance [m] facing each other along X (badge: 기본값)."""

DEFAULT_CB09A_FRAME_EVERY_TICKS: int = 5
"""Nominal preview frame stride [public ticks] (100 Hz replay frames; badge: 기본값)."""

DEFAULT_CB09A_QUESTION_TEXT: str = (
    "같은 지구 평지에서 진영 A(중장갑 충각차)와 진영 B(경량 기동차)가 정면 충돌하면 "
    "결합부 파단 규칙 아래 어느 설계가 더 자주 버틸까?"
)

CB09A_SEGMENT_IDS: tuple[Literal["question", "attempt", "verdict_reveal", "end_card"], ...] = (
    COMBAT_HALO_SEGMENT_IDS
)

DEFAULT_CB09A_SEGMENT_DURATIONS_S: Mapping[str, float] = {
    "question": 4.0,
    "attempt": 10.0,
    "verdict_reveal": 6.0,
    "end_card": 4.0,
}

DEFAULT_CB09A_CAMERA_PRESETS: Mapping[str, str] = {
    "question": "preset-arena-overview",
    "attempt": "preset-impact-follow",
    "verdict_reveal": "preset-fixed-verdict",
    "end_card": "preset-fixed-endcard",
}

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

CB09A_SAFETY_DISCLAIMER: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = (
    COMBAT_HALO_DISCLAIMER
)
assert CB09A_SAFETY_DISCLAIMER == GAME_PHYSICS_SAFETY_LABEL

CB09A_SIMPLIFIED_MODEL_LABEL: Literal["단순화 모델"] = SIMPLIFIED_MODEL_LABEL  # type: ignore[assignment]
CB09A_V4_MATCH_NOTICE: str = "궤적 해시 같음 · 연출은 시뮬 궤적을 바꾸지 않았습니다"
CB09A_V4_MISMATCH_NOTICE: str = "내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다"
CB09A_NO_REAL_WEAPON_NOTICE: str = (
    "자체 조립 가상 차량 2대(상표·표장 없음): 운동에너지 충돌과 결합부 파단만 다룬다"
)
CB09A_EXPORT_BLOCK_CAPTION: str = "대결 전용 부품은 하드웨어 파일로 변환하지 않습니다(안전선)"

# Forbidden real-weapon / military insignia / safety-line / V1 overclaiming terms
CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS: tuple[str, ...] = (
    *FORBIDDEN_COMBAT_HALO_PHRASES,
    "abrams",
    "leopard",
    "black panther",
    "k2 흑표",
    "t-90",
    "t-72",
    "himars",
    "javelin",
    "patriot",
    "apache",
    "육군",
    "해병대",
    "미군",
    "국방부",
    "실전 배치",
    "철갑탄",
    "고폭탄",
)

_CB09A_FIXTURE_SOURCE: Mapping[str, Any] = {
    "ref": (
        "CB-09a ground duel demo vehicle fixture: abstract game-level kinetic four-wheel "
        "vehicle with game_only front armor plate; not a real-world weapon or vehicle"
    ),
    "locator": "packages/judge/src/kinetra_judge/halo_cb09a.py",
    "declared_by": "cb09a-ground-duel-halo",
}

_IDENT_QUAT: Mapping[str, float] = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
_HALF_SQRT2: float = math.sqrt(0.5)
_FACE_PLUS_X_QUAT: Mapping[str, float] = {"x": 0.0, "y": _HALF_SQRT2, "z": 0.0, "w": _HALF_SQRT2}
_FACE_MINUS_X_QUAT: Mapping[str, float] = {"x": 0.0, "y": -_HALF_SQRT2, "z": 0.0, "w": _HALF_SQRT2}


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class CB09aSegmentId(StrEnum):
    """Fixed 4-segment Halo composition slots (`question`, `attempt`, `verdict_reveal`, `end_card`)."""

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


def _dedupe(items: Sequence[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _format_percent(value: float) -> str:
    return f"{value * 100.0:.1f}%"


def _format_signed_percent(value: float) -> str:
    return f"{value * 100.0:+.1f}%p"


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
    """Deterministic SHA-256 digest over recorded MuJoCo duel `Frame` poses and events (V4)."""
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


def _format_platform_summary(platform: PlatformTag) -> str:
    return (
        f"{platform.os.kind}/{platform.cpu.architecture} · "
        f"{platform.engine.name} {platform.engine.version} · "
        f"{platform.compute.integrator} dt={platform.compute.timestep_s:g} s · "
        f"threads={platform.threads.physics}/{platform.threads.solver}"
    )


def _format_distribution_summary(assumption_row: Any) -> str:
    dist = assumption_row.distribution
    unit_suffix = "" if assumption_row.value.unit is Unit.ONE else f" {assumption_row.value.unit.value}"
    if dist.kind == "uniform":
        return f"U({dist.low:g}, {dist.high:g}){unit_suffix}"
    if dist.kind == "normal":
        return f"N({dist.mean:g}, {dist.std:g}){unit_suffix}"
    return f"fixed({assumption_row.value.value:g}){unit_suffix}"


def _ax(v: float) -> dict[str, Any]:
    return {"offset": v, "terms": []}


def _pos(x: float, y: float, z: float) -> dict[str, Any]:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _snap(
    snap_id: str,
    kind: str,
    at: tuple[float, float, float],
    ori: Mapping[str, float] = _IDENT_QUAT,
    accepts: Sequence[str] | None = None,
) -> dict[str, Any]:
    return {
        "id": snap_id,
        "kind": kind,
        "accepts": list(accepts) if accepts is not None else [kind],
        "badge": "declared",
        "source": dict(_CB09A_FIXTURE_SOURCE),
        "position": _pos(*at),
        "orientation": dict(ori),
    }


# ---------------------------------------------------------------------------
# Data Models
# ---------------------------------------------------------------------------


class CB09aEarthPhysicsSnapshot(_Strict):
    """Earth constants loaded strictly from `data/bodies/earth.json` (zero hardcoded literals)."""

    planet: Literal["earth"] = CB09A_PLANET
    planet_label_ko: Literal["지구"] = CB09A_PLANET_LABEL_KO
    gravity_m_per_s2: _Positive
    gravity_badge: Badge
    gravity_source_ref: str
    atmosphere_density_kg_per_m3: _NonNegative
    atmosphere_badge: Badge
    ground_friction_nominal: _Positive
    ground_friction_low: _Positive
    ground_friction_high: _Positive
    ground_friction_badge: Badge
    model_labels: tuple[str, ...]
    out_of_model_disclosures: tuple[str, ...]


class CB09aVehicleSummary(_Strict):
    """Audited summary of one faction's kinetic duel vehicle design."""

    slot: PlayerSlot
    display_name: str = Field(min_length=1, max_length=120)
    project_hash: _Hash
    chassis_material_id: str = Field(min_length=1, max_length=64)
    armor_material_id: str = Field(min_length=1, max_length=64)
    total_mass_kg: _Positive
    rated_thrust_n: _Positive
    armor_break_threshold_n: _Positive
    breakable_joint_ids: tuple[str, ...]
    combat_part_ids: tuple[str, ...]
    placement_finding_count: Literal[0] = 0
    simplified_model_label: Literal["단순화 모델"] = CB09A_SIMPLIFIED_MODEL_LABEL


class CB09aKeyAssumptionRow(_Strict):
    """One key assumption disclosed in CB-09a Halo captions with V5 provenance badge and source."""

    scope: Literal["shared", "p1", "p2"]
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


class CB09aSingleRunPreviewRecord(_Strict):
    """One deterministic nominal MuJoCo duel execution (`n = 1`, explicitly NOT a verdict)."""

    is_verdict: Literal[False] = False
    is_statistical_verdict: Literal[False] = False
    badge: Literal["sim"] = "sim"
    match_id: str = Field(min_length=1, max_length=128)
    planet: Literal["earth"] = CB09A_PLANET
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    duration_s: _Positive
    timestep_s: _Positive
    frame_count: _PositiveInt
    last_tick: _NonNegativeInt
    duration_simulated_s: _NonNegative
    winner: PvpWinner
    termination: PvpTerminationReason
    first_contact_tick: _NonNegativeInt | None = None
    contact_ticks: _NonNegativeInt = 0
    total_breaks: _NonNegativeInt = 0
    match_result: PvpMatchResult
    single_notice: SingleMatchVerdictNotice
    trajectory: TrajectoryEvidence
    replay_hash: _Hash
    frames_digest: _Hash
    elapsed_wall_s: _NonNegative
    honesty_label: Literal["1회 실행. 판정이 아닙니다"] = SINGLE_RUN_NOT_VERDICT_LABEL
    play_physics_label: Literal["플레이 물리. 판정이 아닙니다"] = PLAY_PHYSICS_LABEL
    safety_disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = CB09A_SAFETY_DISCLAIMER
    simplified_model_label: Literal["단순화 모델"] = CB09A_SIMPLIFIED_MODEL_LABEL


class CB09aCombatExportBlockCheck(_Strict):
    """Verification record proving zero CAD/BOM physical export of combat parts for both vehicles."""

    passed: bool
    p1_block_mode_rejected: bool
    p2_block_mode_rejected: bool
    p1_excluded_part_ids: tuple[str, ...]
    p2_excluded_part_ids: tuple[str, ...]
    p1_leaked_tokens: tuple[str, ...]
    p2_leaked_tokens: tuple[str, ...]
    p1_safe_part_ids: tuple[str, ...]
    p2_safe_part_ids: tuple[str, ...]
    exclusion_reason_ko: str = COMBAT_EXCLUSION_REASON_KO
    violations: tuple[str, ...] = ()
    notice: str


class CB09aHaloCaptionLine(_Strict):
    """One caption line inside a fixed CB-09a Halo segment with V1 & safety-line lock semantics."""

    id: str = Field(min_length=1, max_length=120)
    segment_id: CB09aSegmentId
    role: Literal[
        "safety_disclaimer",
        "question",
        "provenance_notice",
        "sample_label",
        "duel_metric",
        "simplified_model",
        "verdict_headline",
        "wilson_ci",
        "difference_ci",
        "assumption",
        "model_label",
        "platform_tag",
        "l3_notice",
        "export_block_notice",
    ]
    text: str = Field(min_length=1, max_length=512)
    editable: bool
    locked: bool
    disableable: bool
    lock_reason: str | None = None
    badge: Badge | None = None
    unit: str | None = None

    @model_validator(mode="after")
    def _validate_locks(self) -> CB09aHaloCaptionLine:
        if self.role == "safety_disclaimer":
            if self.text != CB09A_SAFETY_DISCLAIMER:
                raise ValueError(
                    f"safety_disclaimer caption must be exact {CB09A_SAFETY_DISCLAIMER!r}, got {self.text!r}"
                )
            if not self.locked or self.disableable or self.editable:
                raise ValueError("safety_disclaimer caption must be locked=True, disableable=False, editable=False")
            if not self.lock_reason:
                raise ValueError("safety_disclaimer caption requires lock_reason")
        if self.locked and self.disableable:
            raise ValueError(f"caption {self.id!r}: locked caption cannot be disableable")
        if self.locked and not self.lock_reason:
            raise ValueError(f"caption {self.id!r}: locked caption requires lock_reason")
        return self


class CB09aHaloSegmentSpec(_Strict):
    """One segment in the fixed 4-segment CB-09a Halo manifest."""

    id: CB09aSegmentId
    label_ko: str
    start_s: _NonNegative
    end_s: _Positive
    duration_s: _Positive
    camera_preset_id: str = Field(min_length=1, max_length=64)
    captions: tuple[CB09aHaloCaptionLine, ...]

    @model_validator(mode="after")
    def _validate_segment(self) -> CB09aHaloSegmentSpec:
        if not math.isclose(self.end_s - self.start_s, self.duration_s, rel_tol=0.0, abs_tol=1e-6):
            raise ValueError(f"segment {self.id.value}: end_s - start_s must equal duration_s")
        if not self.captions:
            raise ValueError(f"segment {self.id.value}: captions must not be empty")
        if not any(c.role == "safety_disclaimer" and c.text == CB09A_SAFETY_DISCLAIMER for c in self.captions):
            raise ValueError(f"segment {self.id.value}: must include locked CB-07c safety_disclaimer line")
        return self


class CB09aHaloManifest(_Strict):
    """Fixed 4-segment combat Halo manifest with locked safety disclaimer and V4 trajectory hashes."""

    schema_version: Literal[1] = CB09A_SCHEMA_VERSION
    episode_id: Literal["cb09a-ground-duel-halo"] = CB09A_EPISODE_ID
    coordinate_frame: Literal["z_up_right_handed"] = CB09A_COORDINATE_FRAME
    planet: Literal["earth"] = CB09A_PLANET
    is_combat_match: Literal[True] = True
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = CB09A_SAFETY_DISCLAIMER
    disclaimer_locked: Literal[True] = True
    disclaimer_disableable: Literal[False] = False
    disclaimer_lock_reason: str = COMBAT_HALO_DISCLAIMER_LOCK_REASON
    simplified_model_label: Literal["단순화 모델"] = CB09A_SIMPLIFIED_MODEL_LABEL
    p1_name: str
    p2_name: str
    question_text: str
    total_duration_s: _Positive
    segments: tuple[CB09aHaloSegmentSpec, ...]
    preview_trajectory_hash: _Hash
    preview_replay_hash: _Hash
    preview_frames_digest: _Hash
    verdict_summary: dict[str, Any]
    platform: PlatformTag
    platform_summary: str
    l3_notice: str = COMBAT_HALO_L3_EMPTY_LABEL
    v4_notice: str = CB09A_V4_MATCH_NOTICE
    no_real_weapon_notice: str = CB09A_NO_REAL_WEAPON_NOTICE
    export_block_notice: str = COMBAT_EXCLUSION_REASON_KO
    manifest_hash: _Hash

    @model_validator(mode="after")
    def _validate_manifest(self) -> CB09aHaloManifest:
        seg_ids = tuple(s.id.value for s in self.segments)
        if seg_ids != CB09A_SEGMENT_IDS:
            raise ValueError(
                f"Halo manifest must use fixed 4-segment order {CB09A_SEGMENT_IDS}, got {seg_ids}"
            )
        return self


class CB09aCheckReport(_Strict):
    """Structured compliance & honesty verification report for CB-09a ground duel Halo."""

    passed: bool
    safety_disclaimer_locked_ok: bool
    simplified_model_label_ok: bool
    no_real_weapon_or_forbidden_ok: bool
    v1_single_preview_honest_ok: bool
    v1_multi_run_verdict_ok: bool
    h1_platform_tag_consistent_ok: bool
    v4_trajectory_integrity_ok: bool
    cb07c_halo_package_ok: bool
    cb03_policy_manifest_ok: bool
    combat_export_blocked_ok: bool
    fairness_passed_ok: bool
    share_links_roundtrip_ok: bool
    violations: tuple[str, ...] = ()
    notice: str


class CB09aV4EditAuditReport(_Strict):
    """Result of presentation-only Halo edits proving V4 trajectory immutability."""

    passed: bool
    presentation_changed: bool
    physics_unchanged: bool
    before_manifest_hash: _Hash
    after_manifest_hash: _Hash
    before_trajectory_hash: _Hash
    after_trajectory_hash: _Hash
    before_replay_hash: _Hash
    after_replay_hash: _Hash
    before_frames_digest: _Hash
    after_frames_digest: _Hash
    notice: str


class CB09aCrossRunComparison(_Strict):
    """Honest H1/H2/H5 comparison between two CB-09a ground duel Halo bundles."""

    same_platform: bool
    all_matched: bool
    trajectory_comparison: TrajectoryComparison
    verdict_comparison: CombatVerdictComparisonResult
    notice: str


class CB09aGroundDuelHaloBundle(_Strict):
    """Complete reproducible CB-09a ground duel demo Halo bundle on MuJoCo Earth."""

    schema_version: Literal[1] = CB09A_SCHEMA_VERSION
    episode_id: Literal["cb09a-ground-duel-halo"] = CB09A_EPISODE_ID
    planet: Literal["earth"] = CB09A_PLANET
    seed: Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
    n_runs: Annotated[int, Field(strict=True, ge=MIN_PVP_SERIES_RUNS)]
    duration_s: _Positive
    timestep_s: _Positive
    spawn_distance_m: _Positive
    earth_physics: CB09aEarthPhysicsSnapshot
    p1_vehicle: CB09aVehicleSummary
    p2_vehicle: CB09aVehicleSummary
    rules: CombatRules
    rules_hash: _Hash
    fairness: FairnessReport
    platform: PlatformTag
    single_run_preview: CB09aSingleRunPreviewRecord
    verdict: CombatVerdict
    key_assumptions: tuple[CB09aKeyAssumptionRow, ...]
    share_payload_p1: ShareLinkPayload
    share_urls_p1: ReplayUrls
    share_payload_p2: ShareLinkPayload
    share_urls_p2: ReplayUrls
    halo_package: CombatHaloPackage
    halo_export: CombatHaloExportBundle
    manifest: CB09aHaloManifest
    combat_export_block: CB09aCombatExportBlockCheck
    verification: CB09aCheckReport
    preview_wall_time_s: _NonNegative
    verdict_wall_time_s: _NonNegative
    total_wall_time_s: _NonNegative
    honesty_labels: tuple[str, ...]

    @model_validator(mode="after")
    def _validate_bundle(self) -> CB09aGroundDuelHaloBundle:
        if self.single_run_preview.trajectory.platform != self.platform:
            raise ValueError("single_run_preview trajectory PlatformTag differs from bundle.platform (H1)")
        if self.verdict.platform != self.platform:
            raise ValueError("verdict PlatformTag differs from bundle.platform (H1)")
        if self.manifest.platform != self.platform:
            raise ValueError("manifest PlatformTag differs from bundle.platform (H1)")
        if self.halo_package.replay.trajectory_hash != self.single_run_preview.trajectory.hash:
            raise ValueError("halo_package trajectory_hash must match single_run_preview trajectory hash (V4)")
        return self


# ---------------------------------------------------------------------------
# Vehicle & rules constructors (strictly abstract game-level kinetic vehicles)
# ---------------------------------------------------------------------------


def build_cb09a_duel_vehicle(
    *,
    chassis_material_id: str,
    armor_material_id: str,
    rated_thrust_n: float,
    thrust_low_n: float,
    thrust_high_n: float,
    armor_break_threshold_n: float,
    planet: Literal["earth"] = CB09A_PLANET,
    starters_directory: Path | None = None,
) -> Project:
    """Build one validated kinetic ground duel vehicle derived from Kinetra's `rocket-car` starter.

    Adds an abstract game-only front armor plate (`front-armor-plate`) mounted via a breakable
    fixed joint (`armor-weld`) with `break_threshold = armor_break_threshold_n` [N]. Uses cited
    B-07 materials from `load_material_catalog()` and zero hardcoded gravity/density literals.
    """
    if not (math.isfinite(rated_thrust_n) and rated_thrust_n > 0.0):
        raise ValueError(f"rated_thrust_n must be finite and > 0, got {rated_thrust_n!r}")
    if not (0.0 < thrust_low_n < rated_thrust_n < thrust_high_n):
        raise ValueError(
            f"require 0 < thrust_low_n ({thrust_low_n}) < rated_thrust_n ({rated_thrust_n}) "
            f"< thrust_high_n ({thrust_high_n})"
        )
    if not (math.isfinite(armor_break_threshold_n) and armor_break_threshold_n > 0.0):
        raise ValueError(f"armor_break_threshold_n must be finite and > 0, got {armor_break_threshold_n!r}")

    catalog = load_material_catalog()
    chassis_mat = catalog.get(chassis_material_id).material.model_dump(mode="json")
    armor_mat = catalog.get(armor_material_id).material.model_dump(mode="json")

    raw = load_starter_project("rocket-car", planet=planet, directory=starters_directory).model_dump(mode="json")

    # Add front face snap point on chassis and configure thruster rating/curve
    for part in raw["design"]["parts"]:
        if part["id"] == "chassis":
            part["snap_points"].append(
                _snap("front-mount", "face", (0.20, 0.0, 0.0), _FACE_PLUS_X_QUAT)
            )
        elif part["id"] == "rocket":
            for spec in part["specs"]:
                if spec["name"] == "rated_thrust":
                    spec["value"] = float(rated_thrust_n)
                    spec["badge"] = "declared"
                    spec["source"] = dict(_CB09A_FIXTURE_SOURCE)
            for curve_entry in part.get("curves", []):
                if curve_entry["name"] == "thrust":
                    curve_entry["curve"]["badge"] = "declared"
                    curve_entry["curve"]["source"] = dict(_CB09A_FIXTURE_SOURCE)
                    for pt in curve_entry["curve"]["points"]:
                        if pt["y"] > 0.0:
                            pt["y"] = float(rated_thrust_n)

    # Abstract game-only front armor plate (recognized by CombatExportGuard & HW-02a policy gate)
    front_armor_part = {
        "id": CB09A_COMBAT_PART_ID,
        "name": "Front Armor Plate (game_only, 단순화 모델)",
        "parameters": [],
        "snap_points": [
            _snap("back-mount", "face", (-0.02, 0.0, 0.0), _FACE_MINUS_X_QUAT),
        ],
        "shape": {
            "badge": "declared",
            "source": dict(_CB09A_FIXTURE_SOURCE),
            "components": [
                {
                    "id": "plate_body",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _ax(0.04),
                        "size_y": _ax(0.20),
                        "size_z": _ax(0.08),
                    },
                    "position": _pos(0.0, 0.0, 0.0),
                }
            ],
        },
    }
    raw["design"]["parts"].append(front_armor_part)

    # Ensure both cited materials are present in the project's material table
    existing_mats = {m["id"] for m in raw["design"]["materials"]}
    for mat_dict in (chassis_mat, armor_mat):
        if mat_dict["id"] not in existing_mats:
            raw["design"]["materials"].append(mat_dict)
            existing_mats.add(mat_dict["id"])

    # Assign chosen chassis material and mount front armor plate flush on +X face
    chassis_pos: dict[str, float] | None = None
    for inst in raw["design"]["instances"]:
        if inst["id"] == "chassis-1":
            inst["material"] = chassis_material_id
            chassis_pos = inst["pose"]["position"]
            break
    if chassis_pos is None:
        raise RuntimeError("rocket-car starter missing expected 'chassis-1' instance")

    raw["design"]["instances"].append(
        {
            "id": CB09A_COMBAT_INSTANCE_ID,
            "part": CB09A_COMBAT_PART_ID,
            "material": armor_material_id,
            "pose": {
                "badge": "declared",
                "source": dict(_CB09A_FIXTURE_SOURCE),
                "position": {
                    "x": float(chassis_pos["x"]) + 0.22,
                    "y": float(chassis_pos["y"]),
                    "z": float(chassis_pos["z"]),
                },
                "orientation": dict(_IDENT_QUAT),
            },
        }
    )

    raw["design"]["joints"].append(
        {
            "id": CB09A_COMBAT_JOINT_ID,
            "kind": "fixed",
            "a": {"instance": "chassis-1", "snap_point": "front-mount"},
            "b": {"instance": CB09A_COMBAT_INSTANCE_ID, "snap_point": "back-mount"},
            "break_threshold": {
                "value": float(armor_break_threshold_n),
                "unit": "N",
                "badge": "declared",
                "source": dict(_CB09A_FIXTURE_SOURCE),
            },
        }
    )

    # Align thruster assumption distribution with this vehicle's declared rated thrust
    for assumption in raw["assumptions"]["assumptions"]:
        if assumption["key"] == "thruster_rated_thrust":
            assumption["value"]["value"] = float(rated_thrust_n)
            assumption["value"]["badge"] = "declared"
            assumption["value"]["source"] = dict(_CB09A_FIXTURE_SOURCE)
            assumption["distribution"]["low"] = float(thrust_low_n)
            assumption["distribution"]["high"] = float(thrust_high_n)
            assumption["distribution"]["badge"] = "estimate"
            assumption["distribution"]["source"] = {
                "ref": (
                    f"CB-09a ground duel thruster tolerance estimate: "
                    f"U({thrust_low_n:g}, {thrust_high_n:g}) N around {rated_thrust_n:g} N declared rating"
                ),
                "locator": "packages/judge/src/kinetra_judge/halo_cb09a.py",
            }

    project = Project.model_validate(raw)
    findings = check_placement(project)
    if findings:
        detail = "; ".join(f"{f.code.value}: {f.message}" for f in findings)
        raise RuntimeError(f"CB-09a duel vehicle failed check_placement: {detail}")
    return project


def build_cb09a_ground_duel_vehicles(
    *,
    starters_directory: Path | None = None,
) -> tuple[Project, Project]:
    """Construct the canonical pair of Earth kinetic duel vehicles for CB-09a.

    - P1 (`진영 A · 중장갑 충각차`): Aluminum 6061-T6 chassis, Steel A36 front armor plate,
      22.0 N rear thruster (U(19.0, 25.0) N), 200.0 N front armor weld break threshold.
    - P2 (`진영 B · 경량 기동차`): CFRP 8552/AS4 chassis, Aluminum 6061-T6 front armor plate,
      18.0 N rear thruster (U(15.0, 21.0) N), 100.0 N front armor weld break threshold.
    """
    p1 = build_cb09a_duel_vehicle(
        chassis_material_id="al6061-t6",
        armor_material_id="steel-a36",
        rated_thrust_n=22.0,
        thrust_low_n=19.0,
        thrust_high_n=25.0,
        armor_break_threshold_n=200.0,
        starters_directory=starters_directory,
    )
    p2 = build_cb09a_duel_vehicle(
        chassis_material_id="cfrp-8552-as4-pw",
        armor_material_id="al6061-t6",
        rated_thrust_n=18.0,
        thrust_low_n=15.0,
        thrust_high_n=21.0,
        armor_break_threshold_n=100.0,
        starters_directory=starters_directory,
    )
    return p1, p2


def build_cb09a_combat_rules(
    *,
    max_duration_s: float = DEFAULT_CB09A_DURATION_S,
) -> CombatRules:
    """Build the canonical CB-06a `CombatRules` governing the CB-09a Earth ground duel."""
    return CombatRules(
        rules_id="cb09a-earth-ground-duel",
        name="CB-09a 지구 지상 차량 대결 규칙 (운동에너지 충돌·결합부 파단, 단순화 모델)",
        joint_break=JointBreakRule(
            min_breakable_joints_per_side=1,
            break_loss_threshold=1,
            require_opponent_contact=True,
        ),
        victory=VictoryRule(
            max_duration_s=max_duration_s,
            on_timeout=TimeoutPolicy.DRAW,
        ),
    )


# ---------------------------------------------------------------------------
# Combat export block check (CB-07b / HW-02a zero CAD/BOM leakage)
# ---------------------------------------------------------------------------


def verify_cb09a_combat_export_blocked(
    p1_project: Project,
    p2_project: Project,
    *,
    cache: PartCache | None = None,
) -> CB09aCombatExportBlockCheck:
    """Verify that combat parts (`front-armor-plate`) are blocked from CAD/BOM/spec exports."""
    part_cache = PartCache(max_entries=64) if cache is None else cache
    forbidden_tokens = (CB09A_COMBAT_PART_ID, CB09A_COMBAT_INSTANCE_ID, CB09A_COMBAT_JOINT_ID)
    violations: list[str] = []

    def _audit_side(label: str, proj: Project) -> tuple[bool, tuple[str, ...], tuple[str, ...], tuple[str, ...]]:
        block_rejected = False
        try:
            guard_export_bundle(
                proj,
                mode=GuardMode.BLOCK,
                include_bom=True,
                include_cad=False,
                include_stl=False,
                include_drawings=False,
                include_spec_sheet=False,
                cache=part_cache,
            )
            violations.append(f"{label}: GuardMode.BLOCK이 대결 부품 내보내기를 막지 못했다")
        except CombatExportBlockedError as exc:
            block_rejected = (
                exc.reason_ko == COMBAT_EXPORT_DENIED_REASON_KO
                and CB09A_COMBAT_PART_ID in exc.blocked_part_ids
            )
            if not block_rejected:
                violations.append(
                    f"{label}: GuardMode.BLOCK 거부 사유 또는 차단 부품 목록이 기대와 다르다"
                )

        # Also verify single-part CAD STEP/STL rejection directly on the combat part
        combat_part = next((p for p in proj.design.parts if p.id == CB09A_COMBAT_PART_ID), None)
        if combat_part is None:
            violations.append(f"{label}: 대결 부품 '{CB09A_COMBAT_PART_ID}'가 설계에 없다")
        else:
            strict_guard = CombatExportGuard(mode=GuardMode.BLOCK)
            for fn in (strict_guard.export_part_step, strict_guard.export_part_stl):
                try:
                    fn(combat_part)
                    violations.append(f"{label}: 단일 부품 CAD 내보내기가 대결 부품을 막지 못했다")
                except CombatExportBlockedError:
                    pass

        stripped = guard_export_bundle(
            proj,
            mode=GuardMode.STRIP,
            assembly_name=f"cb09a-{label}-platform",
            include_bom=True,
            include_cad=False,
            include_stl=False,
            include_drawings=False,
            include_spec_sheet=True,
            cache=part_cache,
        )
        excluded_ids = stripped.manifest.excluded_part_ids
        safe_ids = stripped.manifest.safe_part_ids
        if CB09A_COMBAT_PART_ID not in excluded_ids:
            violations.append(f"{label}: GuardMode.STRIP이 '{CB09A_COMBAT_PART_ID}'를 제외하지 않았다")
        if CB09A_COMBAT_PART_ID in safe_ids:
            violations.append(f"{label}: '{CB09A_COMBAT_PART_ID}'가 safe_part_ids에 남아 있다")

        leaked_set: set[str] = set()
        for artifact_text in (
            stripped.bom_json or "",
            stripped.bom_csv or "",
            stripped.kit_bom_json or "",
            stripped.kit_bom_csv or "",
            stripped.spec_sheet_json or "",
            stripped.spec_sheet_markdown or "",
        ):
            leaked_set.update(scan_text_for_leaked_tokens(artifact_text, forbidden_tokens))
        leaked = tuple(sorted(leaked_set))
        if leaked:
            violations.append(f"{label}: BOM/사양서 출력에 대결 토큰이 누출됐다: {', '.join(leaked)}")
        if stripped.disclosure_ko != COMBAT_EXCLUSION_REASON_KO:
            violations.append(f"{label}: 안전선 제외 고지 문구가 일치하지 않는다")

        return block_rejected, excluded_ids, leaked, safe_ids

    p1_block, p1_excl, p1_leaked, p1_safe = _audit_side("p1", p1_project)
    p2_block, p2_excl, p2_leaked, p2_safe = _audit_side("p2", p2_project)

    passed = len(violations) == 0
    notice = (
        "CB-07b 대결 부품 실물 내보내기 차단 확인: 양 진영의 front-armor-plate가 CAD·BOM·사양서에서 0건 누출로 차단됐다"
        if passed
        else f"CB-07b 대결 부품 내보내기 차단 실패 ({len(violations)}건): {violations[0]}"
    )
    return CB09aCombatExportBlockCheck(
        passed=passed,
        p1_block_mode_rejected=p1_block,
        p2_block_mode_rejected=p2_block,
        p1_excluded_part_ids=p1_excl,
        p2_excluded_part_ids=p2_excl,
        p1_leaked_tokens=p1_leaked,
        p2_leaked_tokens=p2_leaked,
        p1_safe_part_ids=p1_safe,
        p2_safe_part_ids=p2_safe,
        violations=tuple(violations),
        notice=notice,
    )


# ---------------------------------------------------------------------------
# Key assumptions, Halo manifest builder, V4 edit audit, verification & comparison
# ---------------------------------------------------------------------------


def _build_key_assumptions(
    p1_project: Project,
    p2_project: Project,
    verdict: CombatVerdict,
    *,
    bodies_directory: Path | None = None,
) -> tuple[CB09aKeyAssumptionRow, ...]:
    body = load_body(CB09A_PLANET, directory=bodies_directory)
    sampled_set = set(verdict.sampled)
    rows: list[CB09aKeyAssumptionRow] = []

    # Shared planet ground_friction assumption from data/bodies/earth.json
    gf = body.ground_friction
    rows.append(
        CB09aKeyAssumptionRow(
            scope="shared",
            key=gf.key,
            label=gf.label,
            value=float(gf.value.value),
            unit=gf.value.unit,
            badge=gf.value.badge,
            badge_label_ko=BADGE_LABEL_KO[gf.value.badge],
            distribution_kind=gf.distribution.kind,
            distribution_summary=_format_distribution_summary(gf),
            source_ref=gf.value.source.ref,
            sampled_in_verdict=gf.key in sampled_set,
        )
    )

    for scope_name, proj in (("p1", p1_project), ("p2", p2_project)):
        table = verdict_assumption_table(proj.assumptions, body, proj.design)
        for row in table.rows:
            if row.key == "ground_friction":
                continue
            scoped_key = f"{scope_name}:{row.key}"
            rows.append(
                CB09aKeyAssumptionRow(
                    scope=scope_name,  # type: ignore[arg-type]
                    key=scoped_key,
                    label=f"{scope_name.upper()} {row.label}",
                    value=float(row.value.value),
                    unit=row.value.unit,
                    badge=row.value.badge,
                    badge_label_ko=BADGE_LABEL_KO[row.value.badge],
                    distribution_kind=row.distribution.kind,
                    distribution_summary=_format_distribution_summary(row),
                    source_ref=row.value.source.ref,
                    sampled_in_verdict=scoped_key in sampled_set,
                )
            )
    return tuple(rows)


def _collect_core_assumptions(
    p1_project: Project,
    p2_project: Project,
    *,
    bodies_directory: Path | None = None,
) -> tuple[Assumption, ...]:
    body = load_body(CB09A_PLANET, directory=bodies_directory)
    collected: list[Assumption] = [body.ground_friction]
    for prefix, proj in (("p1", p1_project), ("p2", p2_project)):
        for a in proj.assumptions.assumptions:
            collected.append(
                a.model_copy(
                    update={
                        "key": f"{prefix}_{a.key}",
                        "label": f"{prefix.upper()} {a.label}",
                    }
                )
            )
    return tuple(collected)


def _build_cb09a_manifest(
    *,
    p1_name: str,
    p2_name: str,
    question_text: str,
    earth_physics: CB09aEarthPhysicsSnapshot,
    single_run_preview: CB09aSingleRunPreviewRecord,
    verdict: CombatVerdict,
    key_assumptions: Sequence[CB09aKeyAssumptionRow],
    platform: PlatformTag,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> CB09aHaloManifest:
    """Assemble the fixed 4-segment CB-09a Halo manifest strictly read-only over recorded physics (V4)."""
    durations = {
        **DEFAULT_CB09A_SEGMENT_DURATIONS_S,
        **(dict(segment_durations_s) if segment_durations_s else {}),
    }
    presets = {
        **DEFAULT_CB09A_CAMERA_PRESETS,
        **(dict(camera_presets) if camera_presets else {}),
    }
    platform_summary = _format_platform_summary(platform)

    def _safety_line(seg_id: CB09aSegmentId) -> CB09aHaloCaptionLine:
        return CB09aHaloCaptionLine(
            id=f"caption-{seg_id.value}-safety-disclaimer",
            segment_id=seg_id,
            role="safety_disclaimer",
            text=CB09A_SAFETY_DISCLAIMER,
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_DISCLAIMER_LOCK_REASON,
        )

    # 1. question segment
    question_captions: list[CB09aHaloCaptionLine] = [
        CB09aHaloCaptionLine(
            id="caption-question-headline",
            segment_id=CB09aSegmentId.QUESTION,
            role="question",
            text=question_text,
            editable=True,
            locked=False,
            disableable=False,
            badge=Badge.DECLARED if question_text != DEFAULT_CB09A_QUESTION_TEXT else Badge.DEFAULT,
        ),
        CB09aHaloCaptionLine(
            id="caption-question-no-real-weapon",
            segment_id=CB09aSegmentId.QUESTION,
            role="provenance_notice",
            text=f"{CB09A_NO_REAL_WEAPON_NOTICE} · {CB09A_SIMPLIFIED_MODEL_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            badge=Badge.DECLARED,
        ),
        _safety_line(CB09aSegmentId.QUESTION),
    ]

    # 2. attempt segment (strictly read-only from recorded single-run preview)
    attempt_captions: list[CB09aHaloCaptionLine] = [
        CB09aHaloCaptionLine(
            id="caption-attempt-single-honesty",
            segment_id=CB09aSegmentId.ATTEMPT,
            role="sample_label",
            text=f"{SINGLE_RUN_NOT_VERDICT_LABEL} · {PLAY_PHYSICS_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            badge=Badge.SIM,
        ),
        CB09aHaloCaptionLine(
            id="caption-attempt-duel-metrics",
            segment_id=CB09aSegmentId.ATTEMPT,
            role="duel_metric",
            text=(
                f"{earth_physics.planet_label_ko} 중력 {earth_physics.gravity_m_per_s2:g} m/s^2 "
                f"({BADGE_LABEL_KO[earth_physics.gravity_badge]}) · "
                f"1회 미리보기 {single_run_preview.duration_simulated_s:.3f} s · "
                f"접촉 {single_run_preview.contact_ticks}틱 · 파단 {single_run_preview.total_breaks}건 [시뮬]"
            ),
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            badge=Badge.SIM,
            unit="s",
        ),
        CB09aHaloCaptionLine(
            id="caption-attempt-simplified-model",
            segment_id=CB09aSegmentId.ATTEMPT,
            role="simplified_model",
            text=f"{CB09A_SIMPLIFIED_MODEL_LABEL} · {COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
        ),
        _safety_line(CB09aSegmentId.ATTEMPT),
    ]

    # 3. verdict_reveal segment (Wilson 95% CI, Tango diff CI, key assumptions, W-06, H1, L3, safety)
    verdict_captions: list[CB09aHaloCaptionLine] = []
    if verdict.valid_runs > 0 and verdict.p1_rate.rate is not None and verdict.p2_rate.rate is not None:
        assert (
            verdict.p1_rate.ci_low is not None
            and verdict.p1_rate.ci_high is not None
            and verdict.p2_rate.ci_low is not None
            and verdict.p2_rate.ci_high is not None
            and verdict.draw_rate.rate is not None
            and verdict.difference.diff is not None
            and verdict.difference.ci_low is not None
            and verdict.difference.ci_high is not None
        )
        verdict_captions.extend(
            [
                CB09aHaloCaptionLine(
                    id="caption-verdict-headline",
                    segment_id=CB09aSegmentId.VERDICT_REVEAL,
                    role="verdict_headline",
                    text=(
                        f"대결 판정({verdict.advantage_label}) · "
                        f"{p1_name} {_format_percent(verdict.p1_rate.rate)} vs "
                        f"{p2_name} {_format_percent(verdict.p2_rate.rate)} "
                        f"(n={verdict.n_runs}, 유효 {verdict.valid_runs}, 시뮬)"
                    ),
                    editable=False,
                    locked=True,
                    disableable=False,
                    lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    badge=Badge.SIM,
                ),
                CB09aHaloCaptionLine(
                    id="caption-verdict-wilson-ci",
                    segment_id=CB09aSegmentId.VERDICT_REVEAL,
                    role="wilson_ci",
                    text=(
                        f"A 승률 {_format_percent(verdict.p1_rate.rate)} "
                        f"[95% Wilson CI {_format_percent(verdict.p1_rate.ci_low)}–"
                        f"{_format_percent(verdict.p1_rate.ci_high)}] · "
                        f"B 승률 {_format_percent(verdict.p2_rate.rate)} "
                        f"[95% Wilson CI {_format_percent(verdict.p2_rate.ci_low)}–"
                        f"{_format_percent(verdict.p2_rate.ci_high)}] · "
                        f"무승부 {_format_percent(verdict.draw_rate.rate)} [시뮬]"
                    ),
                    editable=False,
                    locked=True,
                    disableable=False,
                    lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    badge=Badge.SIM,
                ),
                CB09aHaloCaptionLine(
                    id="caption-verdict-diff-ci",
                    segment_id=CB09aSegmentId.VERDICT_REVEAL,
                    role="difference_ci",
                    text=(
                        f"승률 차이(A-B) {_format_signed_percent(verdict.difference.diff)} "
                        f"[95% Tango CI {_format_signed_percent(verdict.difference.ci_low)} ~ "
                        f"{_format_signed_percent(verdict.difference.ci_high)}] → {verdict.advantage_label}"
                    ),
                    editable=False,
                    locked=True,
                    disableable=False,
                    lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    badge=Badge.SIM,
                ),
            ]
        )
    else:
        verdict_captions.append(
            CB09aHaloCaptionLine(
                id="caption-verdict-headline",
                segment_id=CB09aSegmentId.VERDICT_REVEAL,
                role="verdict_headline",
                text=f"대결 판정: {verdict.advantage_label} (n={verdict.n_runs}, 유효 0, 무효 {verdict.invalid_runs})",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                badge=Badge.SIM,
            )
        )

    for row in key_assumptions:
        unit_suffix = "" if row.unit is Unit.ONE else f" {row.unit.value}"
        verdict_captions.append(
            CB09aHaloCaptionLine(
                id=f"caption-verdict-assumption-{row.key.replace(':', '-')}",
                segment_id=CB09aSegmentId.VERDICT_REVEAL,
                role="assumption",
                text=(
                    f"핵심 가정 · {row.label}: {row.value:g}{unit_suffix} "
                    f"({row.distribution_summary}, {row.badge_label_ko})"
                ),
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                badge=row.badge,
                unit=None if row.unit is Unit.ONE else row.unit.value,
            )
        )

    verdict_captions.extend(
        [
            CB09aHaloCaptionLine(
                id="caption-verdict-model-labels",
                segment_id=CB09aSegmentId.VERDICT_REVEAL,
                role="model_label",
                text=f"{CB09A_SIMPLIFIED_MODEL_LABEL} · {UNIFORM_GRAVITY_LABEL} · 모델 밖: {GRAVITY_OUT_OF_MODEL_ITEM}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            ),
            CB09aHaloCaptionLine(
                id="caption-verdict-platform-tag",
                segment_id=CB09aSegmentId.VERDICT_REVEAL,
                role="platform_tag",
                text=f"플랫폼 태그(H1): {platform_summary}",
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            ),
            CB09aHaloCaptionLine(
                id="caption-verdict-l3",
                segment_id=CB09aSegmentId.VERDICT_REVEAL,
                role="l3_notice",
                text=COMBAT_HALO_L3_EMPTY_LABEL,
                editable=False,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            ),
            _safety_line(CB09aSegmentId.VERDICT_REVEAL),
        ]
    )

    # 4. end_card segment
    end_card_captions: list[CB09aHaloCaptionLine] = [
        CB09aHaloCaptionLine(
            id="caption-endcard-verdict",
            segment_id=CB09aSegmentId.END_CARD,
            role="verdict_headline",
            text=(
                f"{p1_name} vs {p2_name} ({earth_physics.planet_label_ko}) · "
                f"판정: {verdict.advantage_label} (A {verdict.p1_wins}승 · B {verdict.p2_wins}승 · "
                f"무승부 {verdict.draws} / n={verdict.n_runs}, 시뮬)"
            ),
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
            badge=Badge.SIM,
        ),
        CB09aHaloCaptionLine(
            id="caption-endcard-simplified-export",
            segment_id=CB09aSegmentId.END_CARD,
            role="export_block_notice",
            text=f"{CB09A_SIMPLIFIED_MODEL_LABEL} · {CB09A_EXPORT_BLOCK_CAPTION}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
        ),
        CB09aHaloCaptionLine(
            id="caption-endcard-l3",
            segment_id=CB09aSegmentId.END_CARD,
            role="l3_notice",
            text=f"{COMBAT_HALO_L3_EMPTY_LABEL} · 플랫폼 태그(H1): {platform_summary}",
            editable=False,
            locked=True,
            disableable=False,
            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
        ),
        _safety_line(CB09aSegmentId.END_CARD),
    ]

    captions_by_segment: dict[CB09aSegmentId, tuple[CB09aHaloCaptionLine, ...]] = {
        CB09aSegmentId.QUESTION: tuple(question_captions),
        CB09aSegmentId.ATTEMPT: tuple(attempt_captions),
        CB09aSegmentId.VERDICT_REVEAL: tuple(verdict_captions),
        CB09aSegmentId.END_CARD: tuple(end_card_captions),
    }

    cursor = 0.0
    segments: list[CB09aHaloSegmentSpec] = []
    for seg_id_str in CB09A_SEGMENT_IDS:
        seg_id = CB09aSegmentId(seg_id_str)
        dur = float(durations[seg_id_str])
        if not math.isfinite(dur) or dur <= 0.0:
            raise ValueError(f"segment {seg_id_str!r} duration must be finite and > 0, got {dur!r}")
        start_s = round(cursor, 6)
        end_s = round(cursor + dur, 6)
        segments.append(
            CB09aHaloSegmentSpec(
                id=seg_id,
                label_ko=COMBAT_HALO_SEGMENT_LABELS[seg_id_str],
                start_s=start_s,
                end_s=end_s,
                duration_s=round(end_s - start_s, 6),
                camera_preset_id=str(presets[seg_id_str]),
                captions=captions_by_segment[seg_id],
            )
        )
        cursor = end_s

    total_duration_s = round(cursor, 6)
    verdict_summary: dict[str, Any] = {
        "verdict_id": verdict.verdict_id,
        "status": verdict.status,
        "advantage": None if verdict.advantage is None else verdict.advantage.value,
        "advantage_label": verdict.advantage_label,
        "n_runs": verdict.n_runs,
        "valid_runs": verdict.valid_runs,
        "invalid_runs": verdict.invalid_runs,
        "p1_wins": verdict.p1_wins,
        "p2_wins": verdict.p2_wins,
        "draws": verdict.draws,
        "p1_rate": verdict.p1_rate.model_dump(mode="json"),
        "p2_rate": verdict.p2_rate.model_dump(mode="json"),
        "draw_rate": verdict.draw_rate.model_dump(mode="json"),
        "difference": verdict.difference.model_dump(mode="json"),
        "ci_method": verdict.ci_method,
        "sampled": list(verdict.sampled),
        "not_applied": list(verdict.not_applied),
    }

    manifest_core = {
        "schema_version": CB09A_SCHEMA_VERSION,
        "episode_id": CB09A_EPISODE_ID,
        "coordinate_frame": CB09A_COORDINATE_FRAME,
        "planet": CB09A_PLANET,
        "is_combat_match": True,
        "disclaimer": CB09A_SAFETY_DISCLAIMER,
        "disclaimer_locked": True,
        "disclaimer_disableable": False,
        "simplified_model_label": CB09A_SIMPLIFIED_MODEL_LABEL,
        "p1_name": p1_name,
        "p2_name": p2_name,
        "question_text": question_text,
        "total_duration_s": total_duration_s,
        "segments": [s.model_dump(mode="json") for s in segments],
        "preview_trajectory_hash": single_run_preview.trajectory.hash,
        "preview_replay_hash": single_run_preview.replay_hash,
        "preview_frames_digest": single_run_preview.frames_digest,
        "verdict_summary": verdict_summary,
        "platform": platform.model_dump(mode="json"),
        "platform_summary": platform_summary,
        "l3_notice": COMBAT_HALO_L3_EMPTY_LABEL,
        "v4_notice": CB09A_V4_MATCH_NOTICE,
        "no_real_weapon_notice": CB09A_NO_REAL_WEAPON_NOTICE,
        "export_block_notice": COMBAT_EXCLUSION_REASON_KO,
    }

    return CB09aHaloManifest(
        p1_name=p1_name,
        p2_name=p2_name,
        question_text=question_text,
        total_duration_s=total_duration_s,
        segments=tuple(segments),
        preview_trajectory_hash=single_run_preview.trajectory.hash,
        preview_replay_hash=single_run_preview.replay_hash,
        preview_frames_digest=single_run_preview.frames_digest,
        verdict_summary=verdict_summary,
        platform=platform,
        platform_summary=platform_summary,
        manifest_hash=_sha256(manifest_core),
    )


def verify_cb09a_ground_duel_halo(
    bundle_or_manifest: CB09aGroundDuelHaloBundle | CB09aHaloManifest,
    *,
    single_run_preview: CB09aSingleRunPreviewRecord | None = None,
    verdict: CombatVerdict | None = None,
    halo_package: CombatHaloPackage | None = None,
    combat_export_block: CB09aCombatExportBlockCheck | None = None,
    fairness: FairnessReport | None = None,
    share_urls: tuple[ReplayUrls, ReplayUrls] | None = None,
    share_codec: ShareLinkCodec | None = None,
) -> CB09aCheckReport:
    """Verify every safety-line, V1, V4, V5, H1, CB-07b, CB-07c, and CB-03 invariant on CB-09a."""
    if isinstance(bundle_or_manifest, CB09aGroundDuelHaloBundle):
        manifest = bundle_or_manifest.manifest
        preview = bundle_or_manifest.single_run_preview
        active_verdict = bundle_or_manifest.verdict
        active_pkg = bundle_or_manifest.halo_package
        active_export_block = bundle_or_manifest.combat_export_block
        active_fairness = bundle_or_manifest.fairness
        active_share_urls = (bundle_or_manifest.share_urls_p1, bundle_or_manifest.share_urls_p2)
        expected_hashes = (bundle_or_manifest.p1_vehicle.project_hash, bundle_or_manifest.p2_vehicle.project_hash)
        expected_platform = bundle_or_manifest.platform
    else:
        manifest = bundle_or_manifest
        if (
            single_run_preview is None
            or verdict is None
            or halo_package is None
            or combat_export_block is None
            or fairness is None
            or share_urls is None
        ):
            raise ValueError(
                "single_run_preview, verdict, halo_package, combat_export_block, fairness, and share_urls "
                "are required when passing a CB09aHaloManifest directly"
            )
        preview = single_run_preview
        active_verdict = verdict
        active_pkg = halo_package
        active_export_block = combat_export_block
        active_fairness = fairness
        active_share_urls = share_urls
        expected_hashes = (active_verdict.p1_project_hash, active_verdict.p2_project_hash)
        expected_platform = manifest.platform

    codec = ShareLinkCodec() if share_codec is None else share_codec
    violations: list[str] = []

    # 1. Non-removable CB-07c safety disclaimer locked across all 4 segments, SRT/VTT, end card, play page
    all_lines = [line for seg in manifest.segments for line in seg.captions]
    safety_lines = [line for line in all_lines if line.role == "safety_disclaimer"]
    safety_disclaimer_ok = (
        manifest.disclaimer == CB09A_SAFETY_DISCLAIMER
        and manifest.disclaimer_locked is True
        and manifest.disclaimer_disableable is False
        and len(safety_lines) == len(CB09A_SEGMENT_IDS)
        and all(
            line.text == CB09A_SAFETY_DISCLAIMER and line.locked and not line.disableable and not line.editable
            for line in safety_lines
        )
        and CB09A_SAFETY_DISCLAIMER in active_pkg.srt_subtitles
        and CB09A_SAFETY_DISCLAIMER in active_pkg.vtt_subtitles
        and CB09A_SAFETY_DISCLAIMER in active_pkg.end_card.lines
        and CB09A_SAFETY_DISCLAIMER in active_pkg.play_page.html_fragment
    )
    if not safety_disclaimer_ok:
        violations.append(
            f"필수 안전선 문구({CB09A_SAFETY_DISCLAIMER!r})가 모든 구간·자막·엔드카드·플레이 페이지에 잠금 상태로 있어야 한다"
        )

    # 2. Mandatory "단순화 모델" label in manifest, captions, and Halo package
    all_texts = [
        manifest.question_text,
        manifest.p1_name,
        manifest.p2_name,
        *(line.text for line in all_lines),
        active_pkg.srt_subtitles,
        active_pkg.vtt_subtitles,
        *active_pkg.end_card.lines,
        active_pkg.play_page.html_fragment,
    ]
    simplified_model_ok = (
        manifest.simplified_model_label == CB09A_SIMPLIFIED_MODEL_LABEL
        and any(CB09A_SIMPLIFIED_MODEL_LABEL in line.text for line in all_lines)
        and CB09A_SIMPLIFIED_MODEL_LABEL in active_pkg.srt_subtitles
        and CB09A_SIMPLIFIED_MODEL_LABEL in active_pkg.vtt_subtitles
    )
    if not simplified_model_ok:
        violations.append(f"필수 단순화 고지({CB09A_SIMPLIFIED_MODEL_LABEL!r})가 자막 또는 매니페스트에 누락됐다")

    # 3. Zero forbidden phrases, explosives/warheads/guidance, or real-weapon/military insignia (§2.2–2.3)
    forbidden_hits = _find_forbidden(all_texts, CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS)
    real_weapon_hits = [t for t in all_texts if has_real_weapon_designation(t)]
    no_forbidden_ok = len(forbidden_hits) == 0 and len(real_weapon_hits) == 0
    if not no_forbidden_ok:
        if forbidden_hits:
            violations.append(f"안전선·과장 금지 문구 발견: {', '.join(forbidden_hits)}")
        if real_weapon_hits:
            violations.append("실존 무기 체계 명칭이 감지됐다")

    # 4. V1 single-run preview honesty (`is_verdict=False`, `"1회 실행. 판정이 아닙니다"`)
    v1_preview_ok = (
        preview.is_verdict is False
        and preview.is_statistical_verdict is False
        and preview.match_result.is_statistical_verdict is False
        and preview.single_notice.is_statistical_verdict is False
        and preview.honesty_label == SINGLE_RUN_NOT_VERDICT_LABEL
        and preview.play_physics_label == PLAY_PHYSICS_LABEL
        and preview.frame_count >= 2
    )
    if not v1_preview_ok:
        violations.append("1회 미리보기 실행이 V1 비판정 고지('1회 실행. 판정이 아닙니다')를 만족하지 않는다")

    # 5. V1 multi-run Monte Carlo verdict (n_runs >= 2, Wilson 95% CI, Tango diff CI, L3 notice, assumptions)
    reveal_seg = next((s for s in manifest.segments if s.id is CB09aSegmentId.VERDICT_REVEAL), None)
    v1_verdict_ok = (
        active_verdict.is_statistical_verdict is True
        and active_verdict.n_runs >= MIN_PVP_SERIES_RUNS
        and active_verdict.ci_method == "wilson_95"
        and active_verdict.p1_control_mode is ControlMode.SCHEDULE
        and active_verdict.p2_control_mode is ControlMode.SCHEDULE
        and active_verdict.valid_runs + active_verdict.invalid_runs == active_verdict.n_runs
        and active_verdict.p1_wins + active_verdict.p2_wins + active_verdict.draws == active_verdict.valid_runs
        and reveal_seg is not None
        and any(c.role == "wilson_ci" for c in reveal_seg.captions)
        and any(c.role == "difference_ci" for c in reveal_seg.captions)
        and any(c.role == "assumption" for c in reveal_seg.captions)
        and any(c.role == "l3_notice" and COMBAT_HALO_L3_EMPTY_LABEL in c.text for c in reveal_seg.captions)
    )
    if not v1_verdict_ok:
        violations.append("다회 몬테카를로 대결 판정(Wilson 95% CI, Tango 차이 CI, 핵심 가정, L3)이 불완전하다")

    # 6. H1 PlatformTag 8-component completeness & consistency across preview, verdict, Halo package, manifest
    platform_dict = expected_platform.model_dump(mode="json")
    h1_ok = (
        all(comp in platform_dict for comp in PLATFORM_TAG_H1_COMPONENTS)
        and preview.trajectory.platform == expected_platform
        and preview.match_result.platform == expected_platform
        and active_verdict.platform == expected_platform
        and active_pkg.verdict_display.platform == expected_platform
        and manifest.platform == expected_platform
    )
    if not h1_ok:
        violations.append("H1 8개 구성요소 PlatformTag가 미리보기·판정·Halo 매니페스트 간 일치하지 않는다")

    # 7. V4 trajectory hash, replay hash, and frames digest integrity
    v4_ok = (
        manifest.preview_trajectory_hash == preview.trajectory.hash
        and manifest.preview_replay_hash == preview.replay_hash
        and manifest.preview_frames_digest == preview.frames_digest
        and active_pkg.replay.trajectory_hash == preview.trajectory.hash
        and active_pkg.replay.replay_hash == preview.replay_hash
    )
    if not v4_ok:
        violations.append("V4 궤적 해시 또는 리플레이 해시가 매니페스트·Halo 패키지와 일치하지 않는다")

    # 8. CB-07c CombatHaloPackage audit & export validator
    cb07c_ok = active_pkg.audit.valid
    if cb07c_ok:
        try:
            validate_combat_halo_export(active_pkg)
        except Exception as exc:
            cb07c_ok = False
            violations.append(f"CB-07c 대결 Halo 내보내기 검사 실패: {exc}")
    else:
        violations.append("CB-07c CombatHaloPackage 감사가 통과하지 못했다")

    # 9. CB-03 policy_check manifest audit
    cb03_report = check_manifest_compliance(
        {
            "episode_id": manifest.episode_id,
            "kind": "combat_halo",
            "is_combat_match": True,
            "disclaimer": manifest.disclaimer,
            "disclaimer_locked": manifest.disclaimer_locked,
            "disclaimer_disableable": manifest.disclaimer_disableable,
            "captions": [line.text for line in all_lines],
            "end_card": list(active_pkg.end_card.lines),
            "play_page_html": active_pkg.play_page.html_fragment,
        },
        location="cb09a_halo_manifest",
        require_disclaimer=True,
    )
    cb03_ok = cb03_report.ok
    if not cb03_ok:
        detail = "; ".join(v.message for v in cb03_report.violations)
        violations.append(f"CB-03 안전선 정책 검사 실패: {detail}")

    # 10. CB-07b combat export block verification
    export_blocked_ok = active_export_block.passed
    if not export_blocked_ok:
        violations.append(f"CB-07b 대결 부품 실물 내보내기 차단 실패: {active_export_block.notice}")

    # 11. CB-06a fairness verification
    fairness_ok = active_fairness.passed
    if not fairness_ok:
        violations.append("CB-06a 대결 공정성 검증(validate_match_fairness)이 통과하지 못했다")

    # 12. Share link round-trip integrity for both factions (recorded replay mode + H1 trajectory)
    share_ok = True
    for idx, (urls, proj_h) in enumerate(zip(active_share_urls, expected_hashes, strict=True), start=1):
        try:
            rt, mode, decoded, _meta = codec.parse_replay_url(urls.web_url)
            if (
                rt is not ClientRuntime.WEB
                or mode is not ReplayMode.RECORDED_REPLAY
                or decoded.project_hash != proj_h
                or decoded.trajectory is None
                or decoded.trajectory.hash != preview.trajectory.hash
                or CB09A_SAFETY_DISCLAIMER not in decoded.labels
            ):
                share_ok = False
                violations.append(f"진영 {idx} 공유 URL 왕복 검증이 해시·모드·안전선 라벨과 일치하지 않는다")
        except Exception as exc:
            share_ok = False
            violations.append(f"진영 {idx} 공유 URL 왕복 디코딩 실패: {exc}")

    passed = len(violations) == 0
    notice = (
        "CB-09a 지상 대결 Halo 검증 통과: 실측 MuJoCo 지구 대결·Wilson/Tango CI·잠금 안전선 문구·"
        "단순화 모델·H1 플랫폼 태그·V4 궤적 무결성·CB-07b 대결 부품 내보내기 차단 확인"
        if passed
        else f"CB-09a 지상 대결 Halo 검증 실패 ({len(violations)}건): {violations[0]}"
    )
    return CB09aCheckReport(
        passed=passed,
        safety_disclaimer_locked_ok=safety_disclaimer_ok,
        simplified_model_label_ok=simplified_model_ok,
        no_real_weapon_or_forbidden_ok=no_forbidden_ok,
        v1_single_preview_honest_ok=v1_preview_ok,
        v1_multi_run_verdict_ok=v1_verdict_ok,
        h1_platform_tag_consistent_ok=h1_ok,
        v4_trajectory_integrity_ok=v4_ok,
        cb07c_halo_package_ok=cb07c_ok,
        cb03_policy_manifest_ok=cb03_ok,
        combat_export_blocked_ok=export_blocked_ok,
        fairness_passed_ok=fairness_ok,
        share_links_roundtrip_ok=share_ok,
        violations=tuple(violations),
        notice=notice,
    )


def audit_cb09a_v4_presentation_edit(
    bundle: CB09aGroundDuelHaloBundle,
    *,
    question_text: str | None = None,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
) -> tuple[CB09aHaloManifest, CB09aV4EditAuditReport]:
    """Apply presentation-only Halo edits and verify V4 trajectory/replay immutability."""
    before = bundle.manifest
    after = _build_cb09a_manifest(
        p1_name=before.p1_name,
        p2_name=before.p2_name,
        question_text=before.question_text if question_text is None else question_text,
        earth_physics=bundle.earth_physics,
        single_run_preview=bundle.single_run_preview,
        verdict=bundle.verdict,
        key_assumptions=bundle.key_assumptions,
        platform=bundle.platform,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )
    physics_unchanged = (
        before.preview_trajectory_hash == after.preview_trajectory_hash
        and before.preview_replay_hash == after.preview_replay_hash
        and before.preview_frames_digest == after.preview_frames_digest
    )
    presentation_changed = before.manifest_hash != after.manifest_hash
    report = CB09aV4EditAuditReport(
        passed=physics_unchanged,
        presentation_changed=presentation_changed,
        physics_unchanged=physics_unchanged,
        before_manifest_hash=before.manifest_hash,
        after_manifest_hash=after.manifest_hash,
        before_trajectory_hash=before.preview_trajectory_hash,
        after_trajectory_hash=after.preview_trajectory_hash,
        before_replay_hash=before.preview_replay_hash,
        after_replay_hash=after.preview_replay_hash,
        before_frames_digest=before.preview_frames_digest,
        after_frames_digest=after.preview_frames_digest,
        notice=CB09A_V4_MATCH_NOTICE if physics_unchanged else CB09A_V4_MISMATCH_NOTICE,
    )
    return after, report


def compare_cb09a_halo_bundles(
    a: CB09aGroundDuelHaloBundle,
    b: CB09aGroundDuelHaloBundle,
) -> CB09aCrossRunComparison:
    """Compare two CB-09a ground duel Halo bundles honestly under H1/H2/H5 rules."""
    same_platform = a.platform == b.platform
    traj_cmp = compare_trajectories(
        a.single_run_preview.trajectory,
        b.single_run_preview.trajectory,
    )
    verdict_cmp = compare_combat_verdicts(a.verdict, b.verdict)
    all_matched = (
        same_platform
        and traj_cmp is TrajectoryComparison.MATCH
        and verdict_cmp.status is CombatVerdictComparison.MATCH
    )
    if not same_platform:
        notice = "플랫폼 태그가 달라 재현 일치로 취급하지 않는다 (H2/H5: NOT_COMPARABLE)"
    elif all_matched:
        notice = "같은 플랫폼 태그에서 지상 대결 궤적 해시와 몬테카를로 승률 판정이 비트 단위로 일치했다 (H2)"
    else:
        notice = "같은 플랫폼 태그에서 궤적 해시 또는 대결 판정이 일치하지 않았다 (H2 MISMATCH)"
    return CB09aCrossRunComparison(
        same_platform=same_platform,
        all_matched=all_matched,
        trajectory_comparison=traj_cmp,
        verdict_comparison=verdict_cmp,
        notice=notice,
    )


# ---------------------------------------------------------------------------
# Main reproducible CB-09a builder
# ---------------------------------------------------------------------------


def build_cb09a_ground_duel_halo(
    *,
    seed: int = DEFAULT_CB09A_SEED,
    n_runs: int = DEFAULT_CB09A_N_RUNS,
    duration_s: float = DEFAULT_CB09A_DURATION_S,
    timestep_s: float = DEFAULT_CB09A_TIMESTEP_S,
    spawn_distance_m: float = DEFAULT_CB09A_SPAWN_DISTANCE_M,
    frame_every_ticks: int = DEFAULT_CB09A_FRAME_EVERY_TICKS,
    p1_project: Project | None = None,
    p2_project: Project | None = None,
    p1_name: str = CB09A_P1_DISPLAY_NAME,
    p2_name: str = CB09A_P2_DISPLAY_NAME,
    question_text: str = DEFAULT_CB09A_QUESTION_TEXT,
    segment_durations_s: Mapping[str, float] | None = None,
    camera_presets: Mapping[str, str] | None = None,
    compute_sensitivity: bool = False,
    starters_directory: Path | None = None,
    bodies_directory: Path | None = None,
    cache: PartCache | None = None,
) -> CB09aGroundDuelHaloBundle:
    """Execute the complete reproducible CB-09a Earth ground vehicle duel Halo pipeline.

    Runs two kinetic vehicles on real MuJoCo Earth loaded from `data/bodies/earth.json`:
    1. Pre-match CB-06a fairness validation (`validate_match_fairness`).
    2. Single-run nominal duel preview (`PvpArenaSession`, `n = 1`, explicitly NOT a verdict).
    3. Multi-run scheduled Monte Carlo verdict (`run_combat_verdict`, `n_runs >= 2`) with 95%
       Wilson CIs and 95% Tango paired trinomial difference CI.
    4. CB-07c `CombatHaloRenderer` rendering + hard export validation (SRT, WebVTT, end card,
       shared play-page HTML with locked non-removable safety disclaimer + `"단순화 모델"`).
    5. GD-05 recorded-replay share links for both vehicles.
    6. CB-07b physical combat export block verification (0 leaked combat part IDs across BOM/CAD/spec).
    7. Full CB-09a + CB-03 compliance verification (`verify_cb09a_ground_duel_halo`).
    """
    if isinstance(n_runs, bool) or n_runs < MIN_PVP_SERIES_RUNS:
        raise ValueError(
            f"V1 requires Monte Carlo n_runs >= {MIN_PVP_SERIES_RUNS}, got {n_runs}; "
            f"{SINGLE_RUN_NOT_VERDICT_LABEL}"
        )
    if isinstance(seed, bool) or not (0 <= seed <= MAX_SEED):
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
    if not math.isfinite(duration_s) or duration_s <= 0.0:
        raise ValueError(f"duration_s must be finite and > 0, got {duration_s!r}")
    if not math.isfinite(timestep_s) or timestep_s <= 0.0:
        raise ValueError(f"timestep_s must be finite and > 0, got {timestep_s!r}")
    if not math.isfinite(spawn_distance_m) or spawn_distance_m <= 0.0:
        raise ValueError(f"spawn_distance_m must be finite and > 0, got {spawn_distance_m!r}")
    if isinstance(frame_every_ticks, bool) or frame_every_ticks < 1:
        raise ValueError(f"frame_every_ticks must be an integer >= 1, got {frame_every_ticks!r}")

    t_total = time.perf_counter()
    part_cache = PartCache(max_entries=64) if cache is None else cache
    share_codec = ShareLinkCodec()

    # Load Earth body exclusively from data/bodies/earth.json (zero hardcoded gravity literals)
    earth_body = load_body(CB09A_PLANET, directory=bodies_directory)
    earth_physics = CB09aEarthPhysicsSnapshot(
        gravity_m_per_s2=earth_body.gravity.value,
        gravity_badge=earth_body.gravity.badge,
        gravity_source_ref=earth_body.gravity.source.ref,
        atmosphere_density_kg_per_m3=earth_body.atmosphere_density.value,
        atmosphere_badge=earth_body.atmosphere_density.badge,
        ground_friction_nominal=earth_body.ground_friction.value.value,
        ground_friction_low=earth_body.ground_friction.distribution.low,
        ground_friction_high=earth_body.ground_friction.distribution.high,
        ground_friction_badge=earth_body.ground_friction.value.badge,
        model_labels=(UNIFORM_GRAVITY_LABEL, CB09A_SIMPLIFIED_MODEL_LABEL),
        out_of_model_disclosures=(GRAVITY_OUT_OF_MODEL_ITEM,),
    )

    # Build or validate the two competing Earth ground vehicles
    if p1_project is None or p2_project is None:
        default_p1, default_p2 = build_cb09a_ground_duel_vehicles(
            starters_directory=starters_directory
        )
        active_p1 = default_p1 if p1_project is None else p1_project
        active_p2 = default_p2 if p2_project is None else p2_project
    else:
        active_p1 = p1_project
        active_p2 = p2_project

    if active_p1.world.planet != CB09A_PLANET or active_p2.world.planet != CB09A_PLANET:
        raise ValueError(
            f"CB-09a ground duel requires both vehicles on planet={CB09A_PLANET!r}, "
            f"got p1={active_p1.world.planet!r}, p2={active_p2.world.planet!r}"
        )

    for label, proj in (("p1", active_p1), ("p2", active_p2)):
        findings = check_placement(proj)
        if findings:
            detail = "; ".join(f"{f.code.value}: {f.message}" for f in findings)
            raise RuntimeError(f"{label} failed check_placement: {detail}")

    rules = build_cb09a_combat_rules(max_duration_s=duration_s)
    rules_digest = rules.rules_hash()
    fairness = validate_match_fairness(active_p1, active_p2, rules, cache=part_cache)
    if not fairness.passed:
        err_msg = "; ".join(v.message for v in fairness.errors)
        raise RuntimeError(f"CB-09a vehicles failed CB-06a fairness check: {err_msg}")

    def _summarize_vehicle(
        slot: PlayerSlot,
        display_name: str,
        proj: Project,
        side_audit: Any,
    ) -> CB09aVehicleSummary:
        chassis_inst = next((i for i in proj.design.instances if i.id == "chassis-1"), None)
        armor_inst = next((i for i in proj.design.instances if i.id == CB09A_COMBAT_INSTANCE_ID), None)
        rocket_part = next((p for p in proj.design.parts if p.id == "rocket"), None)
        rated_thrust = 1.0
        if rocket_part is not None:
            for sp in rocket_part.specs:
                if sp.name == "rated_thrust":
                    rated_thrust = float(sp.value)
                    break
        armor_joint = next((j for j in proj.design.joints if j.id == CB09A_COMBAT_JOINT_ID), None)
        armor_thresh = (
            float(armor_joint.break_threshold.value)
            if armor_joint is not None and armor_joint.break_threshold is not None
            else (
                float(side_audit.breakable_joint_thresholds_n[0])
                if side_audit.breakable_joint_thresholds_n
                else 1.0
            )
        )
        combat_ids = tuple(
            p.id for p in proj.design.parts if p.id == CB09A_COMBAT_PART_ID or "armor" in p.id.lower()
        )
        return CB09aVehicleSummary(
            slot=slot,
            display_name=display_name,
            project_hash=project_hash(proj),
            chassis_material_id=chassis_inst.material if chassis_inst is not None else proj.design.materials[0].id,
            armor_material_id=armor_inst.material if armor_inst is not None else proj.design.materials[0].id,
            total_mass_kg=side_audit.total_mass_kg,
            rated_thrust_n=rated_thrust,
            armor_break_threshold_n=armor_thresh,
            breakable_joint_ids=side_audit.breakable_joint_ids,
            combat_part_ids=combat_ids,
        )

    p1_summary = _summarize_vehicle(PlayerSlot.P1, p1_name, active_p1, fairness.p1)
    p2_summary = _summarize_vehicle(PlayerSlot.P2, p2_name, active_p2, fairness.p2)

    # 1. Nominal single-run MuJoCo duel preview (`n = 1`, explicitly NOT a verdict)
    t_prev = time.perf_counter()
    preview_cfg = PvpMatchConfig(
        match_id=f"{CB09A_EPISODE_ID}-preview-{seed}",
        duration_s=duration_s,
        seed=seed,
        timestep_s=timestep_s,
        frame_every_ticks=frame_every_ticks,
        spawn_distance_m=spawn_distance_m,
        ground_friction=earth_physics.ground_friction_nominal,
        break_loss_threshold=rules.joint_break.break_loss_threshold,
    )
    session = PvpArenaSession(active_p1, active_p2, config=preview_cfg, cache=part_cache)
    preview_frames: list[Frame] = [upd.frame for upd in session]
    preview_result = session.result
    preview_wall_s = max(0.0, time.perf_counter() - t_prev)
    if preview_result is None or preview_result.trajectory is None:
        raise RuntimeError("CB-09a nominal preview failed to produce TrajectoryEvidence")

    single_notice = single_match_verdict_notice(
        preview_result,
        rules=rules,
        p1_control_mode=ControlMode.SCHEDULE,
        p2_control_mode=ControlMode.SCHEDULE,
    )
    frames_digest = _compute_frames_digest(preview_frames)
    single_run_preview = CB09aSingleRunPreviewRecord(
        match_id=preview_result.match_id,
        seed=seed,
        duration_s=duration_s,
        timestep_s=preview_result.timestep_s,
        frame_count=len(preview_frames),
        last_tick=preview_result.last_tick,
        duration_simulated_s=preview_result.duration_simulated_s,
        winner=preview_result.winner,
        termination=preview_result.termination,
        first_contact_tick=preview_result.contacts.first_contact_tick,
        contact_ticks=preview_result.contacts.contact_ticks,
        total_breaks=len(preview_result.breaks),
        match_result=preview_result,
        single_notice=single_notice,
        trajectory=preview_result.trajectory,
        replay_hash=preview_result.replay_hash,
        frames_digest=frames_digest,
        elapsed_wall_s=preview_wall_s,
    )

    # 2. Multi-run scheduled Monte Carlo combat verdict (`n_runs >= 2`, Wilson 95% CI & Tango diff CI)
    t_verd = time.perf_counter()
    mc_cfg = PvpMatchConfig(
        match_id=f"{CB09A_EPISODE_ID}-mc-{seed}",
        duration_s=duration_s,
        seed=seed,
        timestep_s=timestep_s,
        frame_every_ticks=max(frame_every_ticks, 25),
        spawn_distance_m=spawn_distance_m,
        break_loss_threshold=rules.joint_break.break_loss_threshold,
    )
    verdict = run_combat_verdict(
        active_p1,
        active_p2,
        verdict_id=f"{CB09A_EPISODE_ID}-verdict-{seed}",
        n_runs=n_runs,
        seed=seed,
        base_config=mc_cfg,
        rules=rules,
        p1_control_mode=ControlMode.SCHEDULE,
        p2_control_mode=ControlMode.SCHEDULE,
        compute_sensitivity=compute_sensitivity,
        cache=part_cache,
    )
    verdict_wall_s = max(0.0, time.perf_counter() - t_verd)

    bundle_platform = verdict.platform
    if single_run_preview.trajectory.platform != bundle_platform:
        raise RuntimeError("CB-09a PlatformTag drifted between nominal preview and Monte Carlo verdict (H1)")

    # 3. Key assumptions (V5 badges & sources)
    key_assumptions = _build_key_assumptions(
        active_p1,
        active_p2,
        verdict,
        bodies_directory=bodies_directory,
    )
    core_assumptions = _collect_core_assumptions(
        active_p1,
        active_p2,
        bodies_directory=bodies_directory,
    )

    # 4. Cross-runtime recorded-replay share links (GD-05 / H-03a)
    share_labels = (
        CB09A_SAFETY_DISCLAIMER,
        CB09A_SIMPLIFIED_MODEL_LABEL,
        CB09A_NO_REAL_WEAPON_NOTICE,
        UNIFORM_GRAVITY_LABEL,
    )
    share_payload_p1 = share_codec.build_payload(
        active_p1,
        project_id="cb09a-vehicle-a",
        revision=0,
        origin_runtime=ClientRuntime.WEB,
        replay_mode=ReplayMode.RECORDED_REPLAY,
        trajectory=preview_result.trajectory,
        extra_labels=share_labels,
    )
    share_urls_p1 = share_codec.build_replay_urls(share_payload_p1)
    share_payload_p2 = share_codec.build_payload(
        active_p2,
        project_id="cb09a-vehicle-b",
        revision=0,
        origin_runtime=ClientRuntime.WEB,
        replay_mode=ReplayMode.RECORDED_REPLAY,
        trajectory=preview_result.trajectory,
        extra_labels=share_labels,
    )
    share_urls_p2 = share_codec.build_replay_urls(share_payload_p2)

    # 5. CB-07c CombatHaloRenderer rendering + hard export validation
    render_durations = {
        **DEFAULT_CB09A_SEGMENT_DURATIONS_S,
        **(dict(segment_durations_s) if segment_durations_s else {}),
    }
    renderer = CombatHaloRenderer(
        CombatHaloRenderConfig(
            title="CB-09a 지상 차량 대결 Halo (지구)",
            p1_name=p1_name,
            p2_name=p2_name,
            question_text=question_text,
            share_url=share_urls_p1.web_url,
            segment_durations_s={k: float(v) for k, v in render_durations.items()},  # type: ignore[arg-type]
        )
    )
    halo_package = renderer.render(
        preview_result,
        verdict=verdict,
        frames=preview_frames,
        assumptions=core_assumptions,
    )
    halo_export = renderer.export(halo_package)

    # 6. Fixed 4-segment Halo manifest (read-only V4)
    manifest = _build_cb09a_manifest(
        p1_name=p1_name,
        p2_name=p2_name,
        question_text=question_text,
        earth_physics=earth_physics,
        single_run_preview=single_run_preview,
        verdict=verdict,
        key_assumptions=key_assumptions,
        platform=bundle_platform,
        segment_durations_s=segment_durations_s,
        camera_presets=camera_presets,
    )

    # 7. CB-07b physical combat export block check (zero CAD/BOM leakage)
    combat_export_block = verify_cb09a_combat_export_blocked(
        active_p1,
        active_p2,
        cache=part_cache,
    )

    # 8. End-to-end compliance & honesty audit
    verification = verify_cb09a_ground_duel_halo(
        manifest,
        single_run_preview=single_run_preview,
        verdict=verdict,
        halo_package=halo_package,
        combat_export_block=combat_export_block,
        fairness=fairness,
        share_urls=(share_urls_p1, share_urls_p2),
        share_codec=share_codec,
    )

    total_wall_s = max(0.0, time.perf_counter() - t_total)
    honesty_labels = _dedupe(
        (
            CB09A_SAFETY_DISCLAIMER,
            CB09A_SIMPLIFIED_MODEL_LABEL,
            SINGLE_RUN_NOT_VERDICT_LABEL,
            PLAY_PHYSICS_LABEL,
            SINGLE_MATCH_LABEL,
            COMBAT_VERDICT_METHOD_LABEL,
            SERIES_WILSON_CI_LABEL,
            COMBAT_DIFF_CI_LABEL,
            COMBAT_RULES_DENOMINATOR_LABEL,
            SERIES_PLATFORM_LABEL,
            UNIFORM_GRAVITY_LABEL,
            COMBAT_HALO_L3_EMPTY_LABEL,
            COMBAT_HALO_V4_TRAJECTORY_NOTICE,
            COMBAT_EXCLUSION_REASON_KO,
            CB09A_NO_REAL_WEAPON_NOTICE,
        )
    )

    return CB09aGroundDuelHaloBundle(
        seed=seed,
        n_runs=n_runs,
        duration_s=duration_s,
        timestep_s=timestep_s,
        spawn_distance_m=spawn_distance_m,
        earth_physics=earth_physics,
        p1_vehicle=p1_summary,
        p2_vehicle=p2_summary,
        rules=rules,
        rules_hash=rules_digest,
        fairness=fairness,
        platform=bundle_platform,
        single_run_preview=single_run_preview,
        verdict=verdict,
        key_assumptions=key_assumptions,
        share_payload_p1=share_payload_p1,
        share_urls_p1=share_urls_p1,
        share_payload_p2=share_payload_p2,
        share_urls_p2=share_urls_p2,
        halo_package=halo_package,
        halo_export=halo_export,
        manifest=manifest,
        combat_export_block=combat_export_block,
        verification=verification,
        preview_wall_time_s=preview_wall_s,
        verdict_wall_time_s=verdict_wall_s,
        total_wall_time_s=total_wall_s,
        honesty_labels=honesty_labels,
    )


__all__ = [
    "CB09A_COMBAT_INSTANCE_ID",
    "CB09A_COMBAT_JOINT_ID",
    "CB09A_COMBAT_PART_ID",
    "CB09A_COORDINATE_FRAME",
    "CB09A_EPISODE_ID",
    "CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS",
    "CB09A_NO_REAL_WEAPON_NOTICE",
    "CB09A_P1_DISPLAY_NAME",
    "CB09A_P2_DISPLAY_NAME",
    "CB09A_PLANET",
    "CB09A_PLANET_LABEL_KO",
    "CB09A_SAFETY_DISCLAIMER",
    "CB09A_SCHEMA_VERSION",
    "CB09A_SEGMENT_IDS",
    "CB09A_SIMPLIFIED_MODEL_LABEL",
    "CB09A_V4_MATCH_NOTICE",
    "CB09A_V4_MISMATCH_NOTICE",
    "DEFAULT_CB09A_CAMERA_PRESETS",
    "DEFAULT_CB09A_DURATION_S",
    "DEFAULT_CB09A_FRAME_EVERY_TICKS",
    "DEFAULT_CB09A_N_RUNS",
    "DEFAULT_CB09A_QUESTION_TEXT",
    "DEFAULT_CB09A_SEED",
    "DEFAULT_CB09A_SEGMENT_DURATIONS_S",
    "DEFAULT_CB09A_SPAWN_DISTANCE_M",
    "DEFAULT_CB09A_TIMESTEP_S",
    "PLATFORM_TAG_H1_COMPONENTS",
    "CB09aCheckReport",
    "CB09aCombatExportBlockCheck",
    "CB09aCrossRunComparison",
    "CB09aEarthPhysicsSnapshot",
    "CB09aGroundDuelHaloBundle",
    "CB09aHaloCaptionLine",
    "CB09aHaloManifest",
    "CB09aHaloSegmentSpec",
    "CB09aKeyAssumptionRow",
    "CB09aSegmentId",
    "CB09aSingleRunPreviewRecord",
    "CB09aV4EditAuditReport",
    "CB09aVehicleSummary",
    "audit_cb09a_v4_presentation_edit",
    "build_cb09a_combat_rules",
    "build_cb09a_duel_vehicle",
    "build_cb09a_ground_duel_halo",
    "build_cb09a_ground_duel_vehicles",
    "compare_cb09a_halo_bundles",
    "verify_cb09a_combat_export_blocked",
    "verify_cb09a_ground_duel_halo",
]
