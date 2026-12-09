"""Combat Halo display, non-removable game-physics disclaimer, and export guard (CB-07c, #331).

Implements the combat Halo rendering, captioning, damage/hit marker timeline, V5 badge overlay,
Wilson CI verdict display, shared play-page banner, and mandatory export safety guard for
game-level kinetic/structural-break combat (`docs/plan/studio-plan.md` §15.3, CB-07c / #331):

- **Safety line** (`docs/plan/studio-plan.md` §15.3, `docs/process/combat-safety-line.md`):
  - Game-level kinetic/ramming/structural-break combat ONLY. No explosives, no propellant
    chemistry, no warheads/fuzes, no real weapon guidance or auto-aim.
  - Every combat Halo caption track, end card, and shared play-page specification MUST carry the
    exact non-removable Korean disclaimer:
    `COMBAT_HALO_DISCLAIMER = "게임 물리입니다. 실제 무기의 성능이 아닙니다"`
    (re-exported identically to `GAME_PHYSICS_SAFETY_LABEL`).
  - The disclaimer is automatically injected into every combat Halo segment caption, end card, and
    play-page banner, is locked (`locked=True`, `disableable=False`), and CANNOT be disabled or
    removed. Any attempt to disable it raises `MandatoryCombatDisclaimerError`.
  - Any combat Halo export payload (caption track, end card, play page, SRT/WebVTT subtitle track,
    or rendered JSON/HTML bundle) missing the exact disclaimer fails `validate_combat_halo_export` /
    `export_combat_halo` with `CombatHaloExportError` (CB-07c DoD 3).
- **V1 honest verdict display**:
  - Single-match executions (`PvpMatchResult` or `SingleMatchVerdictNotice`, `n = 1` or manual
    control) NEVER display statistical win rates or CIs; they display
    `SINGLE_RUN_NOT_VERDICT_LABEL` (`"1회 실행. 판정이 아닙니다"`), `PLAY_PHYSICS_LABEL`
    (`"플레이 물리. 판정이 아닙니다"`), and `COMBAT_HALO_DISCLAIMER`.
  - Multi-run scheduled series (`CombatVerdict` / `PvpSeriesReport`, `n >= 2`) display exact 95%
    Wilson score CIs for P1/P2/draw rates, 95% Tango difference CI (`advantage_label` such as
    `"우세 없음"` when 0 lies inside the CI, or `"판정 불가"` when `valid_runs == 0`), sample count
    `n`, valid/invalid counts, L3 `"실물 검증 없음"`, and the exact 8-component `PlatformTag` (H1/H5).
- **V4 replay fidelity**:
  - Duel replay visualization and hit/damage marker extraction (`CombatHitMarker`,
    `DuelReplayFrameSummary`, `DuelReplayTimeline`) are strictly read-only over recorded
    `PvpMatchResult` and `Frame` streams. Every rendered Halo carries the recorded
    `TrajectoryEvidence` SHA-256 hash and `replay_hash` without altering trajectories.
- **V5 clean provenance**:
  - Every numeric display value (load [N], threshold [N], damage ratio, timing [s], Wilson CI,
    assumption values) carries explicit SI units and V5 provenance badges (`Badge`: `sim`, `cite`,
    `default`, `declared`, `estimate`, rendered via `BADGE_LABEL_KO` in `V5BadgeOverlay`).
  - Planet gravity and liquid density constants are NEVER hardcoded anywhere in this module
    (planet metadata is loaded solely from `kinetra_core.load_body` when needed).
"""

from __future__ import annotations

import hashlib
import html
import json
import math
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from kinetra_core import (
    BADGE_LABEL_KO,
    BODY_IDS,
    Assumption,
    Badge,
    Frame,
    PlatformTag,
    Source,
    TrajectoryEvidence,
    load_body,
)
from kinetra_core.frames import MAX_SEED, MAX_TICK

from .models import (
    GAME_PHYSICS_SAFETY_LABEL,
    MIN_PVP_SERIES_RUNS,
    PLAY_PHYSICS_LABEL,
    SERIES_PLATFORM_LABEL,
    SERIES_WILSON_CI_LABEL,
    SINGLE_MATCH_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpError,
    PvpMatchResult,
    PvpSeriesReport,
    PvpTerminationReason,
    PvpWinner,
)
from .verdict import (
    COMBAT_ADVANTAGE_NONE_LABEL,
    COMBAT_DIFF_CI_LABEL,
    COMBAT_VERDICT_UNDETERMINED_LABEL,
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatAdvantage,
    CombatOutcomeKind,
    CombatVerdict,
    ControlMode,
    SingleMatchVerdictNotice,
    single_match_verdict_notice,
)

# --- Schema version & mandatory CB-07c / V1 / V4 / V5 labels ------------------------------------------------

COMBAT_HALO_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version for rendered combat Halo packages."""

COMBAT_HALO_DISCLAIMER: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = (
    "게임 물리입니다. 실제 무기의 성능이 아닙니다"
)
"""Exact mandatory non-removable combat Halo disclaimer (`docs/plan/studio-plan.md` §15.3, CB-07c DoD 1–3)."""

assert COMBAT_HALO_DISCLAIMER == GAME_PHYSICS_SAFETY_LABEL

COMBAT_HALO_DISCLAIMER_LOCK_REASON = (
    "안전선 정책(studio-plan.md 15.3절, CB-07c): 대결 Halo 자막·엔드카드·공유 플레이 페이지의 "
    "'게임 물리입니다. 실제 무기의 성능이 아닙니다' 문구는 끌 수 없습니다"
)
"""Explicit non-disableable lock reason shown on every mandatory safety disclaimer entry."""

COMBAT_HALO_VERDICT_LOCK_REASON = "V1 정직한 판정: 판정·표본 수·신뢰구간·한계 문구는 영상에서 뺄 수 없습니다"
"""Explicit non-disableable lock reason shown on mandatory V1 verdict/honesty captions."""

COMBAT_HALO_L3_EMPTY_LABEL = "L3 실물 검증 없음"
"""Mandatory L3 honesty notice matching H-02a/H-02b Halo captions."""

COMBAT_HALO_V4_TRAJECTORY_NOTICE = (
    "V4 기록 궤적 보존: 대결 Halo 연출은 카메라·자막·표식만 얹고 기록된 시뮬 궤적을 바꾸지 않습니다"
)
"""V4 read-only trajectory preservation notice attached to every rendered combat Halo."""

COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL = "단순화 모델: 결합부 하중 임계 파단 및 충돌 접촉 표식"
"""V1/§15.3 model simplification label for combat damage/hit markers."""

COMBAT_HALO_SEGMENT_IDS: tuple[Literal["question", "attempt", "verdict_reveal", "end_card"], ...] = (
    "question",
    "attempt",
    "verdict_reveal",
    "end_card",
)
"""Fixed four-segment Halo structure (H-02a/H-02b)."""

COMBAT_HALO_SEGMENT_LABELS: Mapping[str, str] = {
    "question": "질문",
    "attempt": "시도",
    "verdict_reveal": "판정 공개",
    "end_card": "엔드카드",
}
"""Korean display labels for the four fixed Halo segments."""

DEFAULT_COMBAT_SEGMENT_DURATIONS_S: Mapping[str, float] = {
    "question": 4.0,
    "attempt": 10.0,
    "verdict_reveal": 6.0,
    "end_card": 4.0,
}
"""Default segment durations [s] (badge: 기본값)."""

DEFAULT_COMBAT_HALO_SOURCE = Source(
    ref="CB-07c combat Halo default display configuration (game-level kinetic/structural-break combat)",
    locator="packages/engine/src/kinetra_engine/pvp/halo.py",
)
"""Default V5 Source attached to built-in `기본값` display configuration overlays."""

# Forbidden V1/safety-line overclaiming phrases that must never appear in combat Halo output.
FORBIDDEN_COMBAT_HALO_PHRASES: tuple[str, ...] = (
    "현실과 동일",
    "실제와 똑같이",
    "실제 무기 성능",
    "실전 성능 검증",
    "검증됨",
    "보장",
    "성공 확인",
    "에이전트가 가능하다고 판정했습니다",
    "폭약",
    "탄두",
    "신관",
    "기폭",
    "자동조준",
    "유도탄",
    "warhead",
    "explosive",
    "fuze",
    "propellant_chem",
    "auto_aim",
    "homing_guidance",
)

PLANET_LABELS_KO: Mapping[str, str] = {
    "earth": "지구",
    "mars": "화성",
    "moon": "달",
}

_NonEmpty = Annotated[str, Field(min_length=1, max_length=512)]
_LongText = Annotated[str, Field(min_length=1, max_length=65536)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_UnitInterval = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_DiffInterval = Annotated[float, Field(allow_inf_nan=False, ge=-1.0, le=1.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Exceptions ----------------------------------------------------------------------------------------------


class CombatHaloError(PvpError):
    """Base error for combat Halo rendering, caption locking, and export validation."""


class MandatoryCombatDisclaimerError(CombatHaloError):
    """Raised whenever a caller attempts to disable, clear, or override the mandatory CB-07c disclaimer."""


class CombatHaloExportError(CombatHaloError):
    """Raised when a combat Halo export payload is missing the CB-07c disclaimer or fails safety/V1 checks."""


# --- Enums ---------------------------------------------------------------------------------------------------


class HaloSegmentId(StrEnum):
    """Fixed 4-segment Halo composition slots matching H-02a/H-02b."""

    QUESTION = "question"
    ATTEMPT = "attempt"
    VERDICT_REVEAL = "verdict_reveal"
    END_CARD = "end_card"


class HitMarkerKind(StrEnum):
    """Classification of a combat replay hit/damage event marker (kinetic/structural-break only)."""

    FIRST_CONTACT = "first_contact"
    STRUCTURAL_BREAK = "structural_break"
    OPPONENT_CONTACT_BREAK = "opponent_contact_break"
    CRITICAL_KO_BREAK = "critical_ko_break"


class HitMarkerSeverity(StrEnum):
    """Visual emphasis level derived strictly from load-to-threshold ratio and KO state."""

    CONTACT = "contact"
    MODERATE = "moderate"
    SEVERE = "severe"
    CRITICAL = "critical"


class CaptionRole(StrEnum):
    """Semantic role of one caption line inside a combat Halo cue."""

    SAFETY_DISCLAIMER = "safety_disclaimer"
    QUESTION = "question"
    REPLAY_STATUS = "replay_status"
    HIT_SUMMARY = "hit_summary"
    VERDICT_HEADLINE = "verdict_headline"
    WILSON_CI = "wilson_ci"
    DIFFERENCE_CI = "difference_ci"
    PLATFORM_SCOPE = "platform_scope"
    ASSUMPTION = "assumption"
    HONESTY_NOTICE = "honesty_notice"
    L3_NOTICE = "l3_notice"


class CombatVerdictDisplayMode(StrEnum):
    """Whether the Halo displays a single play-physics execution or a multi-run Wilson CI verdict."""

    SINGLE_MATCH = "single_match"
    MONTE_CARLO_VERDICT = "monte_carlo_verdict"
    SERIES_REPORT = "series_report"


# --- Internal deterministic helpers --------------------------------------------------------------------------


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _format_percent(p: float) -> str:
    return f"{p * 100.0:.1f}%"


def _format_signed_percent(diff: float) -> str:
    return f"{diff * 100.0:+.1f}%p"


def _format_srt_timestamp(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000.0)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"


def _format_vtt_timestamp(seconds: float) -> str:
    ms_total = max(0, int(round(seconds * 1000.0)))
    hours, rem = divmod(ms_total, 3_600_000)
    minutes, rem = divmod(rem, 60_000)
    secs, millis = divmod(rem, 1000)
    return f"{hours:02d}:{minutes:02d}:{secs:02d}.{millis:03d}"


def _find_forbidden_phrases(texts: Sequence[str]) -> tuple[str, ...]:
    found: list[str] = []
    seen: set[str] = set()
    for text in texts:
        folded = text.casefold()
        for phrase in FORBIDDEN_COMBAT_HALO_PHRASES:
            if phrase.casefold() in folded and phrase not in seen:
                seen.add(phrase)
                found.append(phrase)
    return tuple(found)


def _format_badge_ko(badge: Badge, modifier: str | None = None) -> str:
    base = BADGE_LABEL_KO[badge]
    if modifier and modifier.strip():
        return f"{modifier.strip()} · {base}"
    return base


def _planet_display_name(planet: str) -> str:
    if planet not in BODY_IDS:
        raise CombatHaloError(f"unknown planet {planet!r}; expected one of {BODY_IDS}")
    body = load_body(planet)
    ko = PLANET_LABELS_KO.get(planet, body.name)
    return f"{ko}({body.name})"


# --- Data Models: V5 Badge Overlays --------------------------------------------------------------------------


class V5BadgeOverlay(_Strict):
    """One V5 provenance badge overlay chip displayed on the combat Halo HUD or end card.

    Every numeric quantity shown in a combat Halo carries an explicit SI unit, V5 `Badge`,
    Korean badge label (`BADGE_LABEL_KO`), and `Source` reference.
    """

    overlay_id: _NonEmpty
    key: _NonEmpty
    label: _NonEmpty
    value_text: _NonEmpty
    unit: _NonEmpty
    badge: Badge
    badge_label_ko: _NonEmpty
    modifier: str | None = None
    source_ref: _NonEmpty
    source_locator: str | None = None
    segment_ids: tuple[HaloSegmentId, ...] = (HaloSegmentId.VERDICT_REVEAL, HaloSegmentId.END_CARD)
    locked: bool = True

    @model_validator(mode="after")
    def _validate_badge_label(self) -> V5BadgeOverlay:
        expected = _format_badge_ko(self.badge, self.modifier)
        if self.badge_label_ko != expected:
            raise ValueError(
                f"badge_label_ko {self.badge_label_ko!r} must match canonical V5 label {expected!r}"
            )
        return self

    @classmethod
    def from_assumption(
        cls,
        assumption: Assumption,
        *,
        scope_prefix: str | None = None,
        modifier: str | None = None,
    ) -> V5BadgeOverlay:
        key = f"{scope_prefix}:{assumption.key}" if scope_prefix else assumption.key
        val = assumption.value.value
        val_text = f"{val:.6g}" if isinstance(val, (int, float)) and math.isfinite(val) else str(val)
        return cls(
            overlay_id=f"badge-assumption-{key}",
            key=key,
            label=assumption.label,
            value_text=val_text,
            unit=assumption.value.unit,
            badge=assumption.value.badge,
            badge_label_ko=_format_badge_ko(assumption.value.badge, modifier),
            modifier=modifier,
            source_ref=assumption.value.source.ref,
            source_locator=assumption.value.source.locator,
        )


# --- Data Models: Damage / Hit Markers & Duel Replay Visualization -------------------------------------------


class CombatHitMarker(_Strict):
    """One timestamped kinetic contact or structural-break damage marker on the duel replay timeline."""

    marker_id: _NonEmpty
    kind: HitMarkerKind
    severity: HitMarkerSeverity
    tick: _Tick
    sim_time_s: _NonNegative
    victim: PlayerSlot | None = None
    attacker: PlayerSlot | None = None
    joint_id: str | None = None
    arena_joint_id: str | None = None
    child_body: str | None = None
    world_position_m: tuple[float, float, float] | None = None
    load_n: _Positive | None = None
    threshold_n: _Positive | None = None
    overload_ratio: _Positive | None = None
    recent_opponent_contact: bool = False
    label: _NonEmpty
    badge: Literal[Badge.SIM] = Badge.SIM
    badge_label_ko: Literal["시뮬"] = "시뮬"

    @model_validator(mode="after")
    def _validate_marker(self) -> CombatHitMarker:
        if self.world_position_m is not None:
            if len(self.world_position_m) != 3 or not all(math.isfinite(c) for c in self.world_position_m):
                raise ValueError("world_position_m must be a finite 3-tuple (x, y, z) in metres")
        if self.kind is not HitMarkerKind.FIRST_CONTACT:
            if self.victim is None or self.attacker is None or self.joint_id is None:
                raise ValueError("structural break marker requires victim, attacker, and joint_id")
            if self.load_n is None or self.threshold_n is None or self.overload_ratio is None:
                raise ValueError("structural break marker requires load_n, threshold_n, and overload_ratio")
        return self


class PlayerDamageTimelineSummary(_Strict):
    """Per-player structural integrity and damage breakdown rendered on the duel replay HUD."""

    player: PlayerSlot
    display_name: _NonEmpty
    project_hash: _Hash
    initial_breakable_joints: _NonNegativeInt
    broken_joints: _NonNegativeInt
    intact_breakable_joints: _NonNegativeInt
    integrity_ratio: _UnitInterval
    breaks_inflicted: _NonNegativeInt
    peak_load_taken_n: _NonNegative
    first_damage_time_s: _NonNegative | None = None
    badge: Literal[Badge.SIM] = Badge.SIM

    @model_validator(mode="after")
    def _consistent(self) -> PlayerDamageTimelineSummary:
        if self.broken_joints + self.intact_breakable_joints != self.initial_breakable_joints:
            raise ValueError("broken_joints + intact_breakable_joints must equal initial_breakable_joints")
        return self


class DuelReplayFrameSummary(_Strict):
    """Read-only per-frame visualization state for rendering a combat replay frame (V4)."""

    tick: _Tick
    sim_time_s: _NonNegative
    body_count: _NonNegativeInt
    active_marker_ids: tuple[str, ...] = ()
    p1_intact_joints: _NonNegativeInt
    p2_intact_joints: _NonNegativeInt
    p1_integrity_ratio: _UnitInterval
    p2_integrity_ratio: _UnitInterval
    contact_active: bool = False


class DuelReplayTimeline(_Strict):
    """Read-only duel replay visualization timeline with hit/damage markers and V4 trajectory proof."""

    match_id: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    planet_label: _NonEmpty
    seed: _Seed
    timestep_s: _Positive
    duration_simulated_s: _NonNegative
    last_tick: _Tick
    winner: PvpWinner
    termination: PvpTerminationReason
    spawn_clearance_m: _NonNegative
    first_contact_tick: _Tick | None = None
    first_contact_time_s: _NonNegative | None = None
    contact_ticks: _NonNegativeInt = 0
    p1_damage: PlayerDamageTimelineSummary
    p2_damage: PlayerDamageTimelineSummary
    hit_markers: tuple[CombatHitMarker, ...] = ()
    frame_summaries: tuple[DuelReplayFrameSummary, ...] = ()
    trajectory_hash: _Hash | None = None
    replay_hash: _Hash
    platform: PlatformTag
    read_only_v4_notice: str = COMBAT_HALO_V4_TRAJECTORY_NOTICE
    damage_model_notice: str = COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL

    @model_validator(mode="after")
    def _validate_timeline(self) -> DuelReplayTimeline:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}")
        for idx in range(1, len(self.hit_markers)):
            if self.hit_markers[idx].tick < self.hit_markers[idx - 1].tick:
                raise ValueError("hit_markers must be sorted in non-decreasing tick order")
        for idx in range(1, len(self.frame_summaries)):
            if self.frame_summaries[idx].tick < self.frame_summaries[idx - 1].tick:
                raise ValueError("frame_summaries must be sorted in non-decreasing tick order")
        return self


# --- Data Models: Wilson CI Verdict Display ------------------------------------------------------------------


class WilsonRateDisplay(_Strict):
    """Formatted 95% Wilson score interval display row for one combat outcome category."""

    label: _NonEmpty
    count: _NonNegativeInt
    denominator: _NonNegativeInt
    rate: _UnitInterval | None = None
    ci_low: _UnitInterval | None = None
    ci_high: _UnitInterval | None = None
    formatted: _NonEmpty
    badge: Literal[Badge.SIM] = Badge.SIM


class CombatVerdictDisplay(_Strict):
    """Honest V1 verdict display panel for combat Halo (single execution vs Wilson CI multi-run verdict)."""

    mode: CombatVerdictDisplayMode
    is_statistical_verdict: bool
    headline: _NonEmpty
    status_label: _NonEmpty
    n_runs: _PositiveInt
    valid_runs: _NonNegativeInt
    invalid_runs: _NonNegativeInt = 0
    p1_rate: WilsonRateDisplay | None = None
    p2_rate: WilsonRateDisplay | None = None
    draw_rate: WilsonRateDisplay | None = None
    diff_estimate: _DiffInterval | None = None
    diff_ci_low: _DiffInterval | None = None
    diff_ci_high: _DiffInterval | None = None
    diff_formatted: str | None = None
    advantage: CombatAdvantage | None = None
    advantage_label: str | None = None
    dominant_flip_assumption: str | None = None
    ci_method: Literal["wilson_95", "none"]
    platform: PlatformTag
    platform_summary: _NonEmpty
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    l3_notice: str = COMBAT_HALO_L3_EMPTY_LABEL
    honesty_notices: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _validate_honesty(self) -> CombatVerdictDisplay:
        if self.mode is CombatVerdictDisplayMode.SINGLE_MATCH:
            if self.is_statistical_verdict:
                raise ValueError("single-match combat Halo display can never claim is_statistical_verdict=True")
            if self.p1_rate is not None or self.p2_rate is not None or self.draw_rate is not None:
                raise ValueError("single-match combat Halo display must not attach statistical win rates or CIs")
            if self.ci_method != "none":
                raise ValueError("single-match combat Halo display must use ci_method='none'")
            if SINGLE_RUN_NOT_VERDICT_LABEL not in self.headline and SINGLE_RUN_NOT_VERDICT_LABEL not in self.status_label:
                raise ValueError("single-match display must state '1회 실행. 판정이 아닙니다'")
        else:
            if not self.is_statistical_verdict:
                raise ValueError("multi-run verdict display must have is_statistical_verdict=True")
            if self.n_runs < MIN_PVP_SERIES_RUNS:
                raise ValueError(f"statistical verdict display requires n_runs >= {MIN_PVP_SERIES_RUNS}")
            if self.ci_method != "wilson_95":
                raise ValueError("statistical verdict display must use ci_method='wilson_95'")
        if self.disclaimer != COMBAT_HALO_DISCLAIMER:
            raise ValueError("CombatVerdictDisplay must carry the exact COMBAT_HALO_DISCLAIMER")
        return self


# --- Data Models: Captions, End Card, Shared Play Page -------------------------------------------------------


class CombatHaloCaptionLine(_Strict):
    """One caption line inside a combat Halo segment cue."""

    line_id: _NonEmpty
    role: CaptionRole
    text: _NonEmpty
    locked: bool = True
    disableable: bool = False
    lock_reason: str | None = None
    badge: Badge | None = None
    badge_label_ko: str | None = None

    @model_validator(mode="after")
    def _validate_lock(self) -> CombatHaloCaptionLine:
        if self.role is CaptionRole.SAFETY_DISCLAIMER:
            if self.text != COMBAT_HALO_DISCLAIMER:
                raise ValueError(
                    f"SAFETY_DISCLAIMER line must be exact {COMBAT_HALO_DISCLAIMER!r}, got {self.text!r}"
                )
            if not self.locked or self.disableable:
                raise ValueError("SAFETY_DISCLAIMER caption line must be locked=True and disableable=False")
            if not self.lock_reason:
                raise ValueError("SAFETY_DISCLAIMER caption line must carry lock_reason")
        if self.locked and self.disableable:
            raise ValueError("locked caption line cannot be disableable=True")
        return self


class CombatHaloCaptionCue(_Strict):
    """One timed subtitle cue spanning `[start_s, end_s]` for a Halo segment."""

    cue_id: _NonEmpty
    index: _PositiveInt
    segment_id: HaloSegmentId
    segment_label: _NonEmpty
    start_s: _NonNegative
    end_s: _Positive
    duration_s: _Positive
    lines: tuple[CombatHaloCaptionLine, ...]
    text: _LongText
    locked: bool = True
    disableable: bool = False
    lock_reason: str | None = None

    @model_validator(mode="after")
    def _validate_cue(self) -> CombatHaloCaptionCue:
        if self.end_s <= self.start_s:
            raise ValueError("cue end_s must be strictly greater than start_s")
        if not self.lines:
            raise ValueError("cue must contain at least one caption line")
        if any(line.role is CaptionRole.SAFETY_DISCLAIMER for line in self.lines):
            if not self.locked or self.disableable:
                raise ValueError("cue carrying SAFETY_DISCLAIMER must be locked=True and disableable=False")
        return self


class CombatHaloEndCard(_Strict):
    """End-card payload rendered at the end of every combat Halo (CB-07c DoD 1)."""

    title: _NonEmpty
    planet: Literal["earth", "mars", "moon"]
    planet_label: _NonEmpty
    p1_name: _NonEmpty
    p2_name: _NonEmpty
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    disclaimer_locked: Literal[True] = True
    disclaimer_disableable: Literal[False] = False
    disclaimer_lock_reason: str = COMBAT_HALO_DISCLAIMER_LOCK_REASON
    verdict_summary: _NonEmpty
    ci_summary: str | None = None
    l3_notice: str = COMBAT_HALO_L3_EMPTY_LABEL
    platform_summary: _NonEmpty
    replay_hash: _Hash
    v5_badges: tuple[V5BadgeOverlay, ...] = ()
    lines: tuple[str, ...]

    @model_validator(mode="after")
    def _validate_end_card(self) -> CombatHaloEndCard:
        if COMBAT_HALO_DISCLAIMER not in self.lines:
            raise ValueError("end card lines must include exact COMBAT_HALO_DISCLAIMER")
        return self


class CombatPlayPageBanner(_Strict):
    """Non-removable safety and honesty banner rendered on the shared combat play page (CB-07c DoD 2)."""

    banner_id: _NonEmpty = "combat-safety-disclaimer-banner"
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    locked: Literal[True] = True
    disableable: Literal[False] = False
    lock_reason: str = COMBAT_HALO_DISCLAIMER_LOCK_REASON
    play_physics_notice: str = PLAY_PHYSICS_LABEL
    v4_replay_notice: str = COMBAT_HALO_V4_TRAJECTORY_NOTICE
    verdict_badge_text: _NonEmpty
    platform_summary: _NonEmpty
    l3_notice: str = COMBAT_HALO_L3_EMPTY_LABEL


class CombatPlayPageSpec(_Strict):
    """Shared combat play page display specification and HTML snippet (CB-07c DoD 2)."""

    page_id: _NonEmpty
    title: _NonEmpty
    share_url: str | None = None
    replay_mode: Literal["recorded_replay"] = "recorded_replay"
    is_combat_match: Literal[True] = True
    banner: CombatPlayPageBanner
    verdict_display: CombatVerdictDisplay
    v5_badges: tuple[V5BadgeOverlay, ...] = ()
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    disclaimer_locked: Literal[True] = True
    disclaimer_disableable: Literal[False] = False
    html_fragment: _LongText

    @model_validator(mode="after")
    def _validate_play_page(self) -> CombatPlayPageSpec:
        if COMBAT_HALO_DISCLAIMER not in self.html_fragment:
            raise ValueError("play page html_fragment must embed exact COMBAT_HALO_DISCLAIMER")
        if self.banner.disclaimer != COMBAT_HALO_DISCLAIMER:
            raise ValueError("play page banner must carry exact COMBAT_HALO_DISCLAIMER")
        return self


class CombatHaloAuditReport(_Strict):
    """Compliance audit of a rendered combat Halo package (CB-07c DoD 1–3, V1, V4, V5)."""

    valid: bool
    has_disclaimer_in_captions: bool
    has_disclaimer_in_all_segments: bool
    has_disclaimer_in_end_card: bool
    has_disclaimer_in_play_page: bool
    disclaimer_non_disableable: bool
    has_l3_notice: bool
    v4_trajectory_preserved: bool
    forbidden_phrases: tuple[str, ...] = ()
    violations: tuple[str, ...] = ()


class CombatHaloRenderConfig(_Strict):
    """Configuration for `CombatHaloRenderer`.

    Notice: `include_disclaimer` does not exist as a toggleable option; `extra="forbid"` ensures
    no caller can pass `disable_disclaimer=True` or `hide_safety_notice=True`.
    """

    title: _NonEmpty = "대결 Halo 리플레이"
    p1_name: _NonEmpty = "진영 A (p1)"
    p2_name: _NonEmpty = "진영 B (p2)"
    question_text: str | None = None
    share_url: str | None = None
    segment_durations_s: dict[HaloSegmentId, _Positive] = Field(
        default_factory=lambda: {
            HaloSegmentId.QUESTION: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["question"],
            HaloSegmentId.ATTEMPT: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["attempt"],
            HaloSegmentId.VERDICT_REVEAL: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["verdict_reveal"],
            HaloSegmentId.END_CARD: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["end_card"],
        }
    )
    max_assumption_badges: Annotated[int, Field(strict=True, ge=1, le=12)] = 4

    @field_validator("segment_durations_s")
    @classmethod
    def _validate_segments(cls, v: dict[HaloSegmentId, float]) -> dict[HaloSegmentId, float]:
        merged = {
            HaloSegmentId.QUESTION: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["question"],
            HaloSegmentId.ATTEMPT: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["attempt"],
            HaloSegmentId.VERDICT_REVEAL: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["verdict_reveal"],
            HaloSegmentId.END_CARD: DEFAULT_COMBAT_SEGMENT_DURATIONS_S["end_card"],
        }
        merged.update(v)
        return merged


class CombatHaloPackage(_Strict):
    """Complete rendered combat Halo artifact ready for subtitle/video/play-page export."""

    schema_version: Literal[1] = COMBAT_HALO_SCHEMA_VERSION
    halo_id: _NonEmpty
    is_combat_match: Literal[True] = True
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    disclaimer_locked: Literal[True] = True
    disclaimer_disableable: Literal[False] = False
    disclaimer_lock_reason: str = COMBAT_HALO_DISCLAIMER_LOCK_REASON
    planet: Literal["earth", "mars", "moon"]
    planet_label: _NonEmpty
    total_duration_s: _Positive
    replay: DuelReplayTimeline
    verdict_display: CombatVerdictDisplay
    v5_badges: tuple[V5BadgeOverlay, ...]
    cues: tuple[CombatHaloCaptionCue, ...]
    end_card: CombatHaloEndCard
    play_page: CombatPlayPageSpec
    srt_subtitles: _LongText
    vtt_subtitles: _LongText
    audit: CombatHaloAuditReport
    content_hash: _Hash


class CombatHaloExportBundle(_Strict):
    """Exported combat Halo package produced only after passing the CB-07c export guard."""

    schema_version: Literal[1] = COMBAT_HALO_SCHEMA_VERSION
    halo_id: _NonEmpty
    is_combat_match: Literal[True] = True
    disclaimer: Literal["게임 물리입니다. 실제 무기의 성능이 아닙니다"] = COMBAT_HALO_DISCLAIMER
    disclaimer_verified: Literal[True] = True
    package_hash: _Hash
    export_hash: _Hash
    caption_srt: _LongText
    caption_vtt: _LongText
    end_card_lines: tuple[str, ...]
    play_page_html: _LongText
    manifest: dict[str, Any]


# --- Pure Extraction / Formatting Helpers --------------------------------------------------------------------


def format_platform_summary(platform: PlatformTag) -> str:
    """Format the 8-component H1 `PlatformTag` into a concise, honest scope string."""
    engine = platform.engine
    engine_desc = f"{engine.name} {engine.version}"
    return (
        f"플랫폼 태그(H1): {platform.os.kind}/{platform.cpu.architecture} · {engine_desc} · "
        f"py{platform.runtime.python}/np{platform.runtime.numpy} · "
        f"{platform.compute.integrator} dt={platform.compute.timestep_s:g}s · "
        f"threads={platform.threads.physics}/{platform.threads.solver}"
    )


def extract_hit_markers(
    match: PvpMatchResult,
    *,
    frames: Sequence[Frame] | None = None,
) -> tuple[CombatHitMarker, ...]:
    """Extract sorted kinetic contact and structural-break hit markers from a `PvpMatchResult` (V4 read-only)."""
    frame_by_tick: dict[int, Frame] = {f.tick: f for f in frames} if frames else {}
    markers: list[CombatHitMarker] = []

    if match.contacts.first_contact_tick is not None:
        contact_tick = match.contacts.first_contact_tick
        contact_time_s = round(contact_tick * match.timestep_s, 6)
        pos: tuple[float, float, float] | None = None
        if contact_tick in frame_by_tick and match.contacts.contact_pairs:
            pair_a = match.contacts.contact_pairs[0][0]
            for bp in frame_by_tick[contact_tick].poses:
                if bp.body == pair_a:
                    pos = (float(bp.position.x), float(bp.position.y), float(bp.position.z))
                    break
        markers.append(
            CombatHitMarker(
                marker_id=f"hit-contact-{contact_tick}",
                kind=HitMarkerKind.FIRST_CONTACT,
                severity=HitMarkerSeverity.CONTACT,
                tick=contact_tick,
                sim_time_s=contact_time_s,
                world_position_m=pos,
                recent_opponent_contact=True,
                label=f"최초 충돌 접촉 (t={contact_time_s:.3f} s, 접촉 {match.contacts.contact_ticks}틱) [시뮬]",
            )
        )

    is_ko_end = match.termination in (
        PvpTerminationReason.BREAK_THRESHOLD_REACHED,
        PvpTerminationReason.ALL_BREAKABLE_JOINTS_BROKEN,
    )
    last_break_idx = len(match.breaks) - 1

    for idx, brk in enumerate(match.breaks):
        overload_ratio = brk.load_n / brk.threshold_n
        is_ko_break = is_ko_end and idx == last_break_idx and brk.tick == match.last_tick
        if is_ko_break:
            kind = HitMarkerKind.CRITICAL_KO_BREAK
            severity = HitMarkerSeverity.CRITICAL
        elif brk.recent_opponent_contact:
            kind = HitMarkerKind.OPPONENT_CONTACT_BREAK
            severity = HitMarkerSeverity.SEVERE if overload_ratio >= 1.5 else HitMarkerSeverity.MODERATE
        else:
            kind = HitMarkerKind.STRUCTURAL_BREAK
            severity = HitMarkerSeverity.SEVERE if overload_ratio >= 1.5 else HitMarkerSeverity.MODERATE

        pos = None
        if brk.tick in frame_by_tick:
            for bp in frame_by_tick[brk.tick].poses:
                if bp.body == brk.child_body:
                    pos = (float(bp.position.x), float(bp.position.y), float(bp.position.z))
                    break

        contact_tag = "충돌 파단" if brk.recent_opponent_contact else "구조 파단"
        ko_suffix = " · KO 결정" if is_ko_break else ""
        markers.append(
            CombatHitMarker(
                marker_id=f"hit-break-{idx}-{brk.tick}-{brk.victim.value}-{brk.joint_id}",
                kind=kind,
                severity=severity,
                tick=brk.tick,
                sim_time_s=brk.sim_time_s,
                victim=brk.victim,
                attacker=brk.attacker,
                joint_id=brk.joint_id,
                arena_joint_id=brk.arena_joint_id,
                child_body=brk.child_body,
                world_position_m=pos,
                load_n=brk.load_n,
                threshold_n=brk.threshold_n,
                overload_ratio=overload_ratio,
                recent_opponent_contact=brk.recent_opponent_contact,
                label=(
                    f"{contact_tag}{ko_suffix}: {brk.victim.value.upper()} '{brk.joint_id}' "
                    f"({brk.load_n:.1f} N / 임계 {brk.threshold_n:.1f} N, {overload_ratio:.2f}x) "
                    f"t={brk.sim_time_s:.3f} s [시뮬]"
                ),
            )
        )

    markers.sort(key=lambda m: (m.tick, 0 if m.kind is HitMarkerKind.FIRST_CONTACT else 1, m.marker_id))
    return tuple(markers)


def build_duel_replay_timeline(
    match: PvpMatchResult,
    *,
    p1_name: str = "진영 A (p1)",
    p2_name: str = "진영 B (p2)",
    frames: Sequence[Frame] | None = None,
) -> DuelReplayTimeline:
    """Build a read-only `DuelReplayTimeline` from a `PvpMatchResult` and optional recorded `Frame` stream."""
    markers = extract_hit_markers(match, frames=frames)

    def _player_summary(slot: PlayerSlot, display_name: str) -> PlayerDamageTimelineSummary:
        stats = match.p1 if slot is PlayerSlot.P1 else match.p2
        taken: list[PvpBreakEvent] = [b for b in match.breaks if b.victim is slot]
        integrity = (
            1.0
            if stats.initial_breakable_joints == 0
            else stats.intact_breakable_joints / stats.initial_breakable_joints
        )
        peak_load = max((b.load_n for b in taken), default=0.0)
        first_t = min((b.sim_time_s for b in taken), default=None)
        return PlayerDamageTimelineSummary(
            player=slot,
            display_name=display_name,
            project_hash=stats.project_hash,
            initial_breakable_joints=stats.initial_breakable_joints,
            broken_joints=stats.broken_joints,
            intact_breakable_joints=stats.intact_breakable_joints,
            integrity_ratio=integrity,
            breaks_inflicted=stats.breaks_inflicted,
            peak_load_taken_n=peak_load,
            first_damage_time_s=first_t,
        )

    p1_damage = _player_summary(PlayerSlot.P1, p1_name)
    p2_damage = _player_summary(PlayerSlot.P2, p2_name)

    frame_summaries: list[DuelReplayFrameSummary] = []
    if frames:
        sorted_frames = sorted(frames, key=lambda f: f.tick)
        for frame in sorted_frames:
            p1_broken_so_far = sum(1 for b in match.breaks if b.victim is PlayerSlot.P1 and b.tick <= frame.tick)
            p2_broken_so_far = sum(1 for b in match.breaks if b.victim is PlayerSlot.P2 and b.tick <= frame.tick)
            p1_intact = max(0, match.p1.initial_breakable_joints - p1_broken_so_far)
            p2_intact = max(0, match.p2.initial_breakable_joints - p2_broken_so_far)
            p1_ratio = (
                1.0
                if match.p1.initial_breakable_joints == 0
                else p1_intact / match.p1.initial_breakable_joints
            )
            p2_ratio = (
                1.0
                if match.p2.initial_breakable_joints == 0
                else p2_intact / match.p2.initial_breakable_joints
            )
            active_ids = tuple(m.marker_id for m in markers if m.tick == frame.tick)
            contact_active = (
                match.contacts.first_contact_tick is not None
                and frame.tick >= match.contacts.first_contact_tick
                and any(m.recent_opponent_contact for m in markers if m.tick == frame.tick)
            )
            frame_summaries.append(
                DuelReplayFrameSummary(
                    tick=frame.tick,
                    sim_time_s=frame.sim_time_s,
                    body_count=len(frame.poses),
                    active_marker_ids=active_ids,
                    p1_intact_joints=p1_intact,
                    p2_intact_joints=p2_intact,
                    p1_integrity_ratio=p1_ratio,
                    p2_integrity_ratio=p2_ratio,
                    contact_active=contact_active,
                )
            )

    first_contact_time = (
        None
        if match.contacts.first_contact_tick is None
        else round(match.contacts.first_contact_tick * match.timestep_s, 6)
    )

    return DuelReplayTimeline(
        match_id=match.match_id,
        planet=match.planet,
        planet_label=_planet_display_name(match.planet),
        seed=match.seed,
        timestep_s=match.timestep_s,
        duration_simulated_s=match.duration_simulated_s,
        last_tick=match.last_tick,
        winner=match.winner,
        termination=match.termination,
        spawn_clearance_m=match.spawn_clearance_m,
        first_contact_tick=match.contacts.first_contact_tick,
        first_contact_time_s=first_contact_time,
        contact_ticks=match.contacts.contact_ticks,
        p1_damage=p1_damage,
        p2_damage=p2_damage,
        hit_markers=markers,
        frame_summaries=tuple(frame_summaries),
        trajectory_hash=None if match.trajectory is None else match.trajectory.hash,
        replay_hash=match.replay_hash,
        platform=match.platform,
    )


def build_verdict_display(
    *,
    match: PvpMatchResult,
    verdict: CombatVerdict | None = None,
    series: PvpSeriesReport | None = None,
    single_notice: SingleMatchVerdictNotice | None = None,
    p1_name: str = "진영 A (p1)",
    p2_name: str = "진영 B (p2)",
) -> CombatVerdictDisplay:
    """Build an honest V1 `CombatVerdictDisplay` from a `CombatVerdict`, `PvpSeriesReport`, or single match."""
    if verdict is not None and series is not None:
        raise CombatHaloError("provide at most one of verdict (CombatVerdict) or series (PvpSeriesReport)")

    if verdict is not None:
        platform_summary = format_platform_summary(verdict.platform)
        if verdict.valid_runs == 0:
            p1_disp = WilsonRateDisplay(
                label=f"{p1_name} 승률",
                count=0,
                denominator=0,
                formatted=f"{p1_name} 승률: {COMBAT_VERDICT_UNDETERMINED_LABEL} (유효 0/{verdict.n_runs})",
            )
            p2_disp = WilsonRateDisplay(
                label=f"{p2_name} 승률",
                count=0,
                denominator=0,
                formatted=f"{p2_name} 승률: {COMBAT_VERDICT_UNDETERMINED_LABEL} (유효 0/{verdict.n_runs})",
            )
            draw_disp = WilsonRateDisplay(
                label="무승부율",
                count=0,
                denominator=0,
                formatted=f"무승부율: {COMBAT_VERDICT_UNDETERMINED_LABEL}",
            )
            return CombatVerdictDisplay(
                mode=CombatVerdictDisplayMode.MONTE_CARLO_VERDICT,
                is_statistical_verdict=True,
                headline=f"대결 판정: {COMBAT_VERDICT_UNDETERMINED_LABEL} (n={verdict.n_runs}, 유효 0, 무효 {verdict.invalid_runs})",
                status_label=COMBAT_VERDICT_UNDETERMINED_LABEL,
                n_runs=verdict.n_runs,
                valid_runs=0,
                invalid_runs=verdict.invalid_runs,
                p1_rate=p1_disp,
                p2_rate=p2_disp,
                draw_rate=draw_disp,
                diff_estimate=None,
                diff_ci_low=None,
                diff_ci_high=None,
                diff_formatted=f"승률 차이: {COMBAT_VERDICT_UNDETERMINED_LABEL}",
                advantage=None,
                advantage_label=COMBAT_VERDICT_UNDETERMINED_LABEL,
                dominant_flip_assumption=verdict.dominant_flip_assumption,
                ci_method="wilson_95",
                platform=verdict.platform,
                platform_summary=platform_summary,
                honesty_notices=(
                    COMBAT_HALO_DISCLAIMER,
                    SERIES_WILSON_CI_LABEL,
                    COMBAT_DIFF_CI_LABEL,
                    SERIES_PLATFORM_LABEL,
                ),
            )

        assert verdict.p1_rate.rate is not None and verdict.p1_rate.ci_low is not None and verdict.p1_rate.ci_high is not None
        assert verdict.p2_rate.rate is not None and verdict.p2_rate.ci_low is not None and verdict.p2_rate.ci_high is not None
        assert verdict.draw_rate.rate is not None and verdict.draw_rate.ci_low is not None and verdict.draw_rate.ci_high is not None
        assert verdict.difference.diff is not None and verdict.difference.ci_low is not None and verdict.difference.ci_high is not None

        p1_disp = WilsonRateDisplay(
            label=f"{p1_name} 승률",
            count=verdict.p1_wins,
            denominator=verdict.valid_runs,
            rate=verdict.p1_rate.rate,
            ci_low=verdict.p1_rate.ci_low,
            ci_high=verdict.p1_rate.ci_high,
            formatted=(
                f"{p1_name} 승률 {_format_percent(verdict.p1_rate.rate)} "
                f"[95% Wilson CI {_format_percent(verdict.p1_rate.ci_low)}–{_format_percent(verdict.p1_rate.ci_high)}] "
                f"({verdict.p1_wins}/{verdict.valid_runs}, 시뮬)"
            ),
        )
        p2_disp = WilsonRateDisplay(
            label=f"{p2_name} 승률",
            count=verdict.p2_wins,
            denominator=verdict.valid_runs,
            rate=verdict.p2_rate.rate,
            ci_low=verdict.p2_rate.ci_low,
            ci_high=verdict.p2_rate.ci_high,
            formatted=(
                f"{p2_name} 승률 {_format_percent(verdict.p2_rate.rate)} "
                f"[95% Wilson CI {_format_percent(verdict.p2_rate.ci_low)}–{_format_percent(verdict.p2_rate.ci_high)}] "
                f"({verdict.p2_wins}/{verdict.valid_runs}, 시뮬)"
            ),
        )
        draw_disp = WilsonRateDisplay(
            label="무승부율",
            count=verdict.draws,
            denominator=verdict.valid_runs,
            rate=verdict.draw_rate.rate,
            ci_low=verdict.draw_rate.ci_low,
            ci_high=verdict.draw_rate.ci_high,
            formatted=(
                f"무승부 {_format_percent(verdict.draw_rate.rate)} "
                f"[95% Wilson CI {_format_percent(verdict.draw_rate.ci_low)}–{_format_percent(verdict.draw_rate.ci_high)}] "
                f"({verdict.draws}/{verdict.valid_runs}, 시뮬)"
            ),
        )
        diff_formatted = (
            f"승률 차이(A-B) {_format_signed_percent(verdict.difference.diff)} "
            f"[95% Tango CI {_format_signed_percent(verdict.difference.ci_low)} ~ "
            f"{_format_signed_percent(verdict.difference.ci_high)}] → {verdict.advantage_label}"
        )
        headline = (
            f"대결 판정({verdict.advantage_label}) · "
            f"A {_format_percent(verdict.p1_rate.rate)} vs B {_format_percent(verdict.p2_rate.rate)} "
            f"(n={verdict.n_runs}, 유효 {verdict.valid_runs})"
        )
        return CombatVerdictDisplay(
            mode=CombatVerdictDisplayMode.MONTE_CARLO_VERDICT,
            is_statistical_verdict=True,
            headline=headline,
            status_label=verdict.advantage_label,
            n_runs=verdict.n_runs,
            valid_runs=verdict.valid_runs,
            invalid_runs=verdict.invalid_runs,
            p1_rate=p1_disp,
            p2_rate=p2_disp,
            draw_rate=draw_disp,
            diff_estimate=verdict.difference.diff,
            diff_ci_low=verdict.difference.ci_low,
            diff_ci_high=verdict.difference.ci_high,
            diff_formatted=diff_formatted,
            advantage=verdict.advantage,
            advantage_label=verdict.advantage_label,
            dominant_flip_assumption=verdict.dominant_flip_assumption,
            ci_method="wilson_95",
            platform=verdict.platform,
            platform_summary=platform_summary,
            honesty_notices=(
                COMBAT_HALO_DISCLAIMER,
                SERIES_WILSON_CI_LABEL,
                COMBAT_DIFF_CI_LABEL,
                SERIES_PLATFORM_LABEL,
            ),
        )

    if series is not None:
        platform_summary = format_platform_summary(series.platform)
        determined = series.n_runs - series.undetermined_runs
        if determined == 0:
            return CombatVerdictDisplay(
                mode=CombatVerdictDisplayMode.SERIES_REPORT,
                is_statistical_verdict=True,
                headline=f"다회 대결 시리즈: {COMBAT_VERDICT_UNDETERMINED_LABEL} (n={series.n_runs}, 유효 0)",
                status_label=COMBAT_VERDICT_UNDETERMINED_LABEL,
                n_runs=series.n_runs,
                valid_runs=0,
                invalid_runs=series.undetermined_runs,
                advantage=None,
                advantage_label=COMBAT_VERDICT_UNDETERMINED_LABEL,
                ci_method="wilson_95",
                platform=series.platform,
                platform_summary=platform_summary,
                honesty_notices=(COMBAT_HALO_DISCLAIMER, SERIES_WILSON_CI_LABEL, SERIES_PLATFORM_LABEL),
            )

        assert series.p1_rate.win_rate is not None and series.p1_rate.ci_low is not None and series.p1_rate.ci_high is not None
        assert series.p2_rate.win_rate is not None and series.p2_rate.ci_low is not None and series.p2_rate.ci_high is not None
        p1_disp = WilsonRateDisplay(
            label=f"{p1_name} 승률",
            count=series.p1_wins,
            denominator=determined,
            rate=series.p1_rate.win_rate,
            ci_low=series.p1_rate.ci_low,
            ci_high=series.p1_rate.ci_high,
            formatted=(
                f"{p1_name} 승률 {_format_percent(series.p1_rate.win_rate)} "
                f"[95% Wilson CI {_format_percent(series.p1_rate.ci_low)}–{_format_percent(series.p1_rate.ci_high)}] "
                f"({series.p1_wins}/{determined}, 시뮬)"
            ),
        )
        p2_disp = WilsonRateDisplay(
            label=f"{p2_name} 승률",
            count=series.p2_wins,
            denominator=determined,
            rate=series.p2_rate.win_rate,
            ci_low=series.p2_rate.ci_low,
            ci_high=series.p2_rate.ci_high,
            formatted=(
                f"{p2_name} 승률 {_format_percent(series.p2_rate.win_rate)} "
                f"[95% Wilson CI {_format_percent(series.p2_rate.ci_low)}–{_format_percent(series.p2_rate.ci_high)}] "
                f"({series.p2_wins}/{determined}, 시뮬)"
            ),
        )
        adv: CombatAdvantage = CombatAdvantage.NONE
        if series.p1_rate.ci_low > series.p2_rate.ci_high:
            adv = CombatAdvantage.P1
        elif series.p2_rate.ci_low > series.p1_rate.ci_high:
            adv = CombatAdvantage.P2
        return CombatVerdictDisplay(
            mode=CombatVerdictDisplayMode.SERIES_REPORT,
            is_statistical_verdict=True,
            headline=(
                f"다회 대결 시리즈({adv.label_ko}) · "
                f"A {_format_percent(series.p1_rate.win_rate)} vs B {_format_percent(series.p2_rate.win_rate)} "
                f"(n={series.n_runs}, 유효 {determined})"
            ),
            status_label=adv.label_ko,
            n_runs=series.n_runs,
            valid_runs=determined,
            invalid_runs=series.undetermined_runs,
            p1_rate=p1_disp,
            p2_rate=p2_disp,
            advantage=adv,
            advantage_label=adv.label_ko,
            ci_method="wilson_95",
            platform=series.platform,
            platform_summary=platform_summary,
            honesty_notices=(COMBAT_HALO_DISCLAIMER, SERIES_WILSON_CI_LABEL, SERIES_PLATFORM_LABEL),
        )

    # Single-match execution: NEVER a statistical verdict (V1)
    notice = single_notice or single_match_verdict_notice(
        match,
        p1_control_mode=ControlMode.MANUAL,
        p2_control_mode=ControlMode.SCHEDULE,
    )
    winner_text = {
        CombatOutcomeKind.P1_WIN: f"{p1_name} 승리 (1회 실행)",
        CombatOutcomeKind.P2_WIN: f"{p2_name} 승리 (1회 실행)",
        CombatOutcomeKind.DRAW: "무승부 (1회 실행)",
        CombatOutcomeKind.INVALID: f"{COMBAT_VERDICT_UNDETERMINED_LABEL} (시뮬 실패)",
    }[notice.outcome]
    return CombatVerdictDisplay(
        mode=CombatVerdictDisplayMode.SINGLE_MATCH,
        is_statistical_verdict=False,
        headline=f"{SINGLE_RUN_NOT_VERDICT_LABEL} · {winner_text}",
        status_label=SINGLE_RUN_NOT_VERDICT_LABEL,
        n_runs=1,
        valid_runs=0 if notice.outcome is CombatOutcomeKind.INVALID else 1,
        invalid_runs=1 if notice.outcome is CombatOutcomeKind.INVALID else 0,
        ci_method="none",
        platform=match.platform,
        platform_summary=format_platform_summary(match.platform),
        honesty_notices=(
            COMBAT_HALO_DISCLAIMER,
            PLAY_PHYSICS_LABEL,
            SINGLE_RUN_NOT_VERDICT_LABEL,
            SINGLE_MATCH_LABEL,
        ),
    )


def build_v5_badge_overlays(
    *,
    replay: DuelReplayTimeline,
    verdict_display: CombatVerdictDisplay,
    assumptions: Sequence[Assumption] = (),
    extra_badges: Sequence[V5BadgeOverlay] = (),
    max_assumptions: int = 4,
) -> tuple[V5BadgeOverlay, ...]:
    """Assemble V5 provenance badge overlays covering simulation metrics, defaults, and assumptions."""
    overlays: list[V5BadgeOverlay] = [
        V5BadgeOverlay(
            overlay_id="badge-sim-duration",
            key="duration_simulated_s",
            label="시뮬레이션 시간",
            value_text=f"{replay.duration_simulated_s:.3f}",
            unit="s",
            badge=Badge.SIM,
            badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
            source_ref=f"PvpMatchResult {replay.match_id} ({replay.replay_hash})",
            segment_ids=(HaloSegmentId.ATTEMPT, HaloSegmentId.END_CARD),
        ),
        V5BadgeOverlay(
            overlay_id="badge-sim-timestep",
            key="timestep_s",
            label="물리 시간 간격",
            value_text=f"{replay.timestep_s:.6g}",
            unit="s",
            badge=Badge.SIM,
            badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
            source_ref=f"PvpMatchResult {replay.match_id}",
            segment_ids=(HaloSegmentId.VERDICT_REVEAL, HaloSegmentId.END_CARD),
        ),
        V5BadgeOverlay(
            overlay_id="badge-sim-breaks",
            key="structural_breaks_total",
            label="결합부 파단 횟수",
            value_text=str(replay.p1_damage.broken_joints + replay.p2_damage.broken_joints),
            unit="1",
            badge=Badge.SIM,
            badge_label_ko=_format_badge_ko(Badge.SIM, "단순화 모델"),
            modifier="단순화 모델",
            source_ref=f"PvpMatchResult {replay.match_id} break log",
            segment_ids=(HaloSegmentId.ATTEMPT, HaloSegmentId.VERDICT_REVEAL, HaloSegmentId.END_CARD),
        ),
        V5BadgeOverlay(
            overlay_id="badge-default-spawn-clearance",
            key="spawn_clearance_m",
            label="시작 간격",
            value_text=f"{replay.spawn_clearance_m:.3f}",
            unit="m",
            badge=Badge.DEFAULT,
            badge_label_ko=BADGE_LABEL_KO[Badge.DEFAULT],
            source_ref=DEFAULT_COMBAT_HALO_SOURCE.ref,
            source_locator=DEFAULT_COMBAT_HALO_SOURCE.locator,
            segment_ids=(HaloSegmentId.QUESTION, HaloSegmentId.END_CARD),
        ),
    ]

    if verdict_display.is_statistical_verdict and verdict_display.p1_rate and verdict_display.p1_rate.rate is not None:
        overlays.append(
            V5BadgeOverlay(
                overlay_id="badge-sim-wilson-p1",
                key="p1_win_rate_wilson_95",
                label=verdict_display.p1_rate.label,
                value_text=(
                    f"{_format_percent(verdict_display.p1_rate.rate)} "
                    f"[{_format_percent(verdict_display.p1_rate.ci_low or 0.0)}–"
                    f"{_format_percent(verdict_display.p1_rate.ci_high or 0.0)}]"
                ),
                unit="1",
                badge=Badge.SIM,
                badge_label_ko=_format_badge_ko(Badge.SIM, f"n={verdict_display.valid_runs}"),
                modifier=f"n={verdict_display.valid_runs}",
                source_ref=f"Wilson 95% CI ({verdict_display.platform_summary})",
                segment_ids=(HaloSegmentId.VERDICT_REVEAL, HaloSegmentId.END_CARD),
            )
        )

    # Sort assumptions by V5 provenance risk (declared > estimate > default > cite > sim)
    priority = {
        Badge.DECLARED: 50,
        Badge.ESTIMATE: 40,
        Badge.DEFAULT: 30,
        Badge.CITE: 20,
        Badge.SIM: 10,
    }
    ordered_assumptions = sorted(
        assumptions,
        key=lambda a: (-priority[a.value.badge], a.key),
    )
    for assumption in ordered_assumptions[:max_assumptions]:
        overlays.append(V5BadgeOverlay.from_assumption(assumption))

    overlays.extend(extra_badges)
    return tuple(overlays)


def serialize_combat_captions_srt(cues: Sequence[CombatHaloCaptionCue]) -> str:
    """Serialize combat Halo caption cues into SubRip (`.srt`) format."""
    blocks: list[str] = []
    for cue in cues:
        start = _format_srt_timestamp(cue.start_s)
        end = _format_srt_timestamp(cue.end_s)
        blocks.append(f"{cue.index}\n{start} --> {end}\n{cue.text}")
    return "\n\n".join(blocks) + "\n"


def serialize_combat_captions_vtt(cues: Sequence[CombatHaloCaptionCue]) -> str:
    """Serialize combat Halo caption cues into WebVTT (`.vtt`) format."""
    blocks: list[str] = ["WEBVTT"]
    for cue in cues:
        start = _format_vtt_timestamp(cue.start_s)
        end = _format_vtt_timestamp(cue.end_s)
        blocks.append(f"{cue.cue_id}\n{start} --> {end}\n{cue.text}")
    return "\n\n".join(blocks) + "\n"


def render_combat_play_page_html(
    *,
    title: str,
    banner: CombatPlayPageBanner,
    verdict_display: CombatVerdictDisplay,
    v5_badges: Sequence[V5BadgeOverlay],
) -> str:
    """Render a deterministic, escaped HTML fragment for the shared combat play page (CB-07c DoD 2)."""
    esc = html.escape
    badge_items = "".join(
        f'<li data-badge="{esc(b.badge.value)}" data-key="{esc(b.key)}">'
        f'<span class="kinetra-badge">{esc(b.badge_label_ko)}</span> '
        f'{esc(b.label)}: {esc(b.value_text)} {esc(b.unit)}</li>'
        for b in v5_badges
    )
    ci_html = ""
    if verdict_display.is_statistical_verdict and verdict_display.p1_rate and verdict_display.p2_rate:
        diff_block = (
            f'<p class="kinetra-diff-ci">{esc(verdict_display.diff_formatted)}</p>'
            if verdict_display.diff_formatted
            else ""
        )
        ci_html = (
            f'<div class="kinetra-wilson-ci" data-ci-method="{esc(verdict_display.ci_method)}">'
            f'<p>{esc(verdict_display.p1_rate.formatted)}</p>'
            f'<p>{esc(verdict_display.p2_rate.formatted)}</p>'
            f"{diff_block}"
            f"</div>"
        )
    return (
        f'<section class="kinetra-combat-play-page" data-combat-match="true" data-replay-mode="recorded_replay">'
        f'<header class="kinetra-combat-safety-banner" role="alert" data-locked="true" data-disableable="false">'
        f'<strong class="kinetra-combat-disclaimer">{esc(banner.disclaimer)}</strong>'
        f'<span class="kinetra-play-physics">{esc(banner.play_physics_notice)}</span>'
        f"</header>"
        f"<h1>{esc(title)}</h1>"
        f'<div class="kinetra-combat-verdict" data-statistical-verdict="{str(verdict_display.is_statistical_verdict).lower()}">'
        f'<p class="kinetra-verdict-headline">{esc(verdict_display.headline)}</p>'
        f"{ci_html}"
        f'<p class="kinetra-l3-notice">{esc(banner.l3_notice)}</p>'
        f'<p class="kinetra-platform-scope">{esc(banner.platform_summary)}</p>'
        f"</div>"
        f'<ul class="kinetra-v5-badges">{badge_items}</ul>'
        f"</section>"
    )


# --- Audit & Export Guard (CB-07c DoD 1–3) -------------------------------------------------------------------


def audit_combat_halo_package(
    *,
    cues: Sequence[CombatHaloCaptionCue],
    end_card: CombatHaloEndCard,
    play_page: CombatPlayPageSpec,
    replay: DuelReplayTimeline,
    expected_trajectory_hash: str | None = None,
) -> CombatHaloAuditReport:
    """Audit a rendered combat Halo against CB-07c DoD 1–3, V1 honesty, V4 replay integrity, and safety line."""
    violations: list[str] = []

    has_disclaimer_in_captions = any(COMBAT_HALO_DISCLAIMER in cue.text for cue in cues)
    segments_with_disclaimer = {
        cue.segment_id for cue in cues if COMBAT_HALO_DISCLAIMER in cue.text
    }
    has_disclaimer_in_all_segments = all(
        seg in segments_with_disclaimer for seg in HaloSegmentId
    )
    has_disclaimer_in_end_card = (
        end_card.disclaimer == COMBAT_HALO_DISCLAIMER
        and COMBAT_HALO_DISCLAIMER in end_card.lines
    )
    has_disclaimer_in_play_page = (
        play_page.disclaimer == COMBAT_HALO_DISCLAIMER
        and play_page.banner.disclaimer == COMBAT_HALO_DISCLAIMER
        and COMBAT_HALO_DISCLAIMER in play_page.html_fragment
    )

    disclaimer_lines = [
        line
        for cue in cues
        for line in cue.lines
        if line.role is CaptionRole.SAFETY_DISCLAIMER
    ]
    disclaimer_non_disableable = (
        len(disclaimer_lines) >= len(HaloSegmentId)
        and all(line.locked and not line.disableable for line in disclaimer_lines)
        and end_card.disclaimer_locked
        and not end_card.disclaimer_disableable
        and play_page.disclaimer_locked
        and not play_page.disclaimer_disableable
        and play_page.banner.locked
        and not play_page.banner.disableable
    )

    has_l3_notice = (
        COMBAT_HALO_L3_EMPTY_LABEL in end_card.l3_notice
        and COMBAT_HALO_L3_EMPTY_LABEL in play_page.banner.l3_notice
        and any(COMBAT_HALO_L3_EMPTY_LABEL in cue.text for cue in cues)
    )

    v4_trajectory_preserved = True
    if expected_trajectory_hash is not None and replay.trajectory_hash != expected_trajectory_hash:
        v4_trajectory_preserved = False
        violations.append(
            f"V4 궤적 무결성 불일치: 기대 해시 {expected_trajectory_hash} != 기록 해시 {replay.trajectory_hash}"
        )

    all_texts: list[str] = [
        *(cue.text for cue in cues),
        *end_card.lines,
        end_card.title,
        end_card.verdict_summary,
        play_page.title,
        play_page.html_fragment,
    ]
    forbidden = _find_forbidden_phrases(all_texts)

    if not has_disclaimer_in_captions:
        violations.append(f"대결 Halo 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 누락되었습니다")
    if not has_disclaimer_in_all_segments:
        violations.append("대결 Halo 4개 세그먼트 전체에 필수 안전선 문구가 포함되어야 합니다")
    if not has_disclaimer_in_end_card:
        violations.append(f"대결 Halo 엔드카드에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 누락되었습니다")
    if not has_disclaimer_in_play_page:
        violations.append(f"공유 플레이 페이지에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 누락되었습니다")
    if not disclaimer_non_disableable:
        violations.append("대결 Halo 안전선 문구는 locked=True, disableable=False로 잠겨 있어야 합니다")
    if not has_l3_notice:
        violations.append(f"L3 고지({COMBAT_HALO_L3_EMPTY_LABEL!r})가 누락되었습니다")
    if forbidden:
        violations.append(f"금지 문구 포함: {', '.join(forbidden)}")

    return CombatHaloAuditReport(
        valid=len(violations) == 0,
        has_disclaimer_in_captions=has_disclaimer_in_captions,
        has_disclaimer_in_all_segments=has_disclaimer_in_all_segments,
        has_disclaimer_in_end_card=has_disclaimer_in_end_card,
        has_disclaimer_in_play_page=has_disclaimer_in_play_page,
        disclaimer_non_disableable=disclaimer_non_disableable,
        has_l3_notice=has_l3_notice,
        v4_trajectory_preserved=v4_trajectory_preserved,
        forbidden_phrases=forbidden,
        violations=tuple(violations),
    )


def validate_combat_halo_export(payload: CombatHaloPackage | Mapping[str, Any]) -> None:
    """CB-07c export guard: raise `CombatHaloExportError` if a combat Halo omits the mandatory disclaimer.

    Accepts either a `CombatHaloPackage` or a raw serialized dict/mapping (e.g., before writing an
    export bundle or after external editing) so that ANY combat Halo payload missing
    `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` in captions, end card, SRT/VTT tracks, or
    shared play page is rejected before export.
    """
    if isinstance(payload, CombatHaloPackage):
        if not payload.audit.valid:
            raise CombatHaloExportError(
                "대결 Halo 내보내기 실패: 감사 위반 — " + "; ".join(payload.audit.violations)
            )
        if COMBAT_HALO_DISCLAIMER not in payload.srt_subtitles:
            raise CombatHaloExportError(
                f"대결 Halo 내보내기 실패: SRT 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 없습니다"
            )
        if COMBAT_HALO_DISCLAIMER not in payload.vtt_subtitles:
            raise CombatHaloExportError(
                f"대결 Halo 내보내기 실패: WebVTT 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 없습니다"
            )
        if COMBAT_HALO_DISCLAIMER not in payload.end_card.lines:
            raise CombatHaloExportError(
                f"대결 Halo 내보내기 실패: 엔드카드에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 없습니다"
            )
        if COMBAT_HALO_DISCLAIMER not in payload.play_page.html_fragment:
            raise CombatHaloExportError(
                f"대결 Halo 내보내기 실패: 공유 플레이 페이지에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 없습니다"
            )
        return

    if not isinstance(payload, Mapping):
        raise CombatHaloExportError("대결 Halo 내보내기 실패: 지원하지 않는 페이로드 형식입니다")

    is_combat = bool(payload.get("is_combat_match", True))
    if not is_combat:
        return

    errors: list[str] = []

    top_disclaimer = payload.get("disclaimer")
    if top_disclaimer != COMBAT_HALO_DISCLAIMER:
        errors.append(f"최상위 disclaimer가 필수 문구({COMBAT_HALO_DISCLAIMER!r})와 일치하지 않습니다")

    if payload.get("disclaimer_locked") is False or payload.get("disclaimer_disableable") is True:
        errors.append("안전선 문구가 잠금 해제(disableable=True) 상태입니다")

    # Check caption cues
    cues = payload.get("cues")
    if not isinstance(cues, Sequence) or isinstance(cues, (str, bytes)) or len(cues) == 0:
        errors.append("대결 Halo 자막(cues)이 비어 있습니다")
    else:
        cue_texts = [
            str(c.get("text", "")) if isinstance(c, Mapping) else str(c)
            for c in cues
        ]
        if not any(COMBAT_HALO_DISCLAIMER in t for t in cue_texts):
            errors.append(f"대결 Halo 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 빠져 있습니다")
        for seg in COMBAT_HALO_SEGMENT_IDS:
            seg_texts = [
                str(c.get("text", ""))
                for c in cues
                if isinstance(c, Mapping) and c.get("segment_id") == seg
            ]
            if seg_texts and not any(COMBAT_HALO_DISCLAIMER in t for t in seg_texts):
                errors.append(f"세그먼트 '{seg}' 자막에 필수 문구가 빠져 있습니다")

    # Check SRT / VTT tracks if present (or required in full export payload)
    srt = payload.get("srt_subtitles")
    if not isinstance(srt, str) or COMBAT_HALO_DISCLAIMER not in srt:
        errors.append(f"SRT 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 빠져 있습니다")
    vtt = payload.get("vtt_subtitles")
    if not isinstance(vtt, str) or COMBAT_HALO_DISCLAIMER not in vtt:
        errors.append(f"WebVTT 자막에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 빠져 있습니다")

    # Check end card
    end_card = payload.get("end_card")
    if not isinstance(end_card, Mapping):
        errors.append("엔드카드(end_card)가 누락되었습니다")
    else:
        ec_lines = end_card.get("lines")
        ec_has_line = (
            isinstance(ec_lines, Sequence)
            and not isinstance(ec_lines, (str, bytes))
            and any(COMBAT_HALO_DISCLAIMER in str(line) for line in ec_lines)
        )
        if end_card.get("disclaimer") != COMBAT_HALO_DISCLAIMER or not ec_has_line:
            errors.append(f"엔드카드에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 빠져 있습니다")
        if end_card.get("disclaimer_locked") is False or end_card.get("disclaimer_disableable") is True:
            errors.append("엔드카드 안전선 문구를 끌 수 있는 상태입니다")

    # Check shared play page
    play_page = payload.get("play_page")
    if not isinstance(play_page, Mapping):
        errors.append("공유 플레이 페이지(play_page)가 누락되었습니다")
    else:
        banner = play_page.get("banner")
        html_frag = play_page.get("html_fragment")
        banner_ok = isinstance(banner, Mapping) and banner.get("disclaimer") == COMBAT_HALO_DISCLAIMER
        html_ok = isinstance(html_frag, str) and COMBAT_HALO_DISCLAIMER in html_frag
        if play_page.get("disclaimer") != COMBAT_HALO_DISCLAIMER or not banner_ok or not html_ok:
            errors.append(f"공유 플레이 페이지에 필수 문구({COMBAT_HALO_DISCLAIMER!r})가 빠져 있습니다")
        if play_page.get("disclaimer_locked") is False or play_page.get("disclaimer_disableable") is True:
            errors.append("공유 플레이 페이지 안전선 문구를 끌 수 있는 상태입니다")

    # Check forbidden overclaiming / safety-line tokens anywhere in string surfaces
    collected_texts: list[str] = []
    if isinstance(srt, str):
        collected_texts.append(srt)
    if isinstance(vtt, str):
        collected_texts.append(vtt)
    if isinstance(play_page, Mapping) and isinstance(play_page.get("html_fragment"), str):
        collected_texts.append(play_page["html_fragment"])
    if isinstance(end_card, Mapping) and isinstance(end_card.get("lines"), Sequence):
        collected_texts.extend(str(x) for x in end_card["lines"])
    forbidden = _find_forbidden_phrases(collected_texts)
    if forbidden:
        errors.append(f"안전선·정직성 금지 문구 포함: {', '.join(forbidden)}")

    if errors:
        raise CombatHaloExportError("대결 Halo 내보내기 실패: " + "; ".join(errors))


# --- CombatHaloRenderer --------------------------------------------------------------------------------------


class CombatHaloRenderer:
    """Renderer and export guard for combat Halo displays (CB-07c, #331).

    Produces a deterministic, immutable `CombatHaloPackage` combining:
    1. Read-only duel replay visualization & damage/hit marker timeline (`DuelReplayTimeline`).
    2. V5 provenance badge overlays (`V5BadgeOverlay`).
    3. Honest V1 verdict / 95% Wilson CI display (`CombatVerdictDisplay`).
    4. Four-segment locked captions (`.srt` + `.vtt`) and end card (`CombatHaloEndCard`) carrying
       the non-removable CB-07c disclaimer `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`.
    5. Shared play-page specification & escaped HTML fragment (`CombatPlayPageSpec`) carrying the
       same non-removable disclaimer banner.
    6. Hard export gate (`export`) that refuses any combat Halo missing the disclaimer.
    """

    def __init__(self, config: CombatHaloRenderConfig | None = None) -> None:
        self._config = config or CombatHaloRenderConfig()

    @property
    def config(self) -> CombatHaloRenderConfig:
        return self._config

    @property
    def disclaimer(self) -> str:
        """Always returns the exact non-removable CB-07c disclaimer."""
        return COMBAT_HALO_DISCLAIMER

    def assert_can_disable_caption(self, package: CombatHaloPackage, line_id: str) -> None:
        """Enforce non-disableable safety & V1 honesty captions.

        Raises `MandatoryCombatDisclaimerError` for safety disclaimer lines or any locked line.
        """
        for cue in package.cues:
            for line in cue.lines:
                if line.line_id == line_id:
                    if line.role is CaptionRole.SAFETY_DISCLAIMER:
                        raise MandatoryCombatDisclaimerError(
                            f"안전선 문구({line_id})는 끌 수 없습니다: {COMBAT_HALO_DISCLAIMER_LOCK_REASON}"
                        )
                    if line.locked or not line.disableable:
                        raise MandatoryCombatDisclaimerError(
                            f"필수 자막({line_id})은 끌 수 없습니다: "
                            f"{line.lock_reason or COMBAT_HALO_VERDICT_LOCK_REASON}"
                        )
                    return
        raise CombatHaloError(f"unknown combat Halo caption line_id: {line_id!r}")

    def set_disclaimer_enabled(self, enabled: bool) -> None:
        """Explicitly refuse any attempt to turn off the CB-07c disclaimer."""
        if not enabled:
            raise MandatoryCombatDisclaimerError(COMBAT_HALO_DISCLAIMER_LOCK_REASON)

    def render(
        self,
        match: PvpMatchResult,
        *,
        verdict: CombatVerdict | None = None,
        series: PvpSeriesReport | None = None,
        single_notice: SingleMatchVerdictNotice | None = None,
        frames: Sequence[Frame] | None = None,
        assumptions: Sequence[Assumption] = (),
        extra_badges: Sequence[V5BadgeOverlay] = (),
        config: CombatHaloRenderConfig | None = None,
    ) -> CombatHaloPackage:
        """Render a complete, audited `CombatHaloPackage` from a duel result and optional verdict."""
        cfg = config or self._config
        expected_traj_hash = None if match.trajectory is None else match.trajectory.hash

        replay = build_duel_replay_timeline(
            match,
            p1_name=cfg.p1_name,
            p2_name=cfg.p2_name,
            frames=frames,
        )
        verdict_display = build_verdict_display(
            match=match,
            verdict=verdict,
            series=series,
            single_notice=single_notice,
            p1_name=cfg.p1_name,
            p2_name=cfg.p2_name,
        )
        v5_badges = build_v5_badge_overlays(
            replay=replay,
            verdict_display=verdict_display,
            assumptions=assumptions,
            extra_badges=extra_badges,
            max_assumptions=cfg.max_assumption_badges,
        )

        question_text = (
            cfg.question_text.strip()
            if cfg.question_text and cfg.question_text.strip()
            else f"{cfg.title} ({replay.planet_label}): {cfg.p1_name} vs {cfg.p2_name}"
        )

        cues = self._build_cues(
            cfg=cfg,
            question_text=question_text,
            replay=replay,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
        )
        srt_subtitles = serialize_combat_captions_srt(cues)
        vtt_subtitles = serialize_combat_captions_vtt(cues)

        end_card = self._build_end_card(
            cfg=cfg,
            replay=replay,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
        )
        play_page = self._build_play_page(
            cfg=cfg,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
            halo_id=f"combat-halo-{match.match_id}",
        )

        audit = audit_combat_halo_package(
            cues=cues,
            end_card=end_card,
            play_page=play_page,
            replay=replay,
            expected_trajectory_hash=expected_traj_hash,
        )
        if not audit.valid:
            raise CombatHaloError("대결 Halo 렌더링 감사 실패: " + "; ".join(audit.violations))

        total_duration_s = round(sum(c.duration_s for c in cues), 6)
        halo_id = f"combat-halo-{match.match_id}"
        content_hash = _sha256(
            {
                "schema_version": COMBAT_HALO_SCHEMA_VERSION,
                "halo_id": halo_id,
                "disclaimer": COMBAT_HALO_DISCLAIMER,
                "replay_hash": replay.replay_hash,
                "trajectory_hash": replay.trajectory_hash,
                "verdict_headline": verdict_display.headline,
                "cues": [(c.cue_id, c.start_s, c.end_s, c.text) for c in cues],
                "end_card_lines": list(end_card.lines),
                "play_page_html": play_page.html_fragment,
            }
        )

        return CombatHaloPackage(
            halo_id=halo_id,
            planet=replay.planet,
            planet_label=replay.planet_label,
            total_duration_s=total_duration_s,
            replay=replay,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
            cues=cues,
            end_card=end_card,
            play_page=play_page,
            srt_subtitles=srt_subtitles,
            vtt_subtitles=vtt_subtitles,
            audit=audit,
            content_hash=content_hash,
        )

    def export(self, package_or_payload: CombatHaloPackage | Mapping[str, Any]) -> CombatHaloExportBundle:
        """Validate and export a combat Halo bundle; fails with `CombatHaloExportError` if disclaimer is absent."""
        validate_combat_halo_export(package_or_payload)

        if isinstance(package_or_payload, CombatHaloPackage):
            pkg = package_or_payload
            manifest: dict[str, Any] = {
                "schema_version": pkg.schema_version,
                "halo_id": pkg.halo_id,
                "is_combat_match": True,
                "disclaimer": pkg.disclaimer,
                "disclaimer_locked": True,
                "disclaimer_disableable": False,
                "planet": pkg.planet,
                "replay_hash": pkg.replay.replay_hash,
                "trajectory_hash": pkg.replay.trajectory_hash,
                "verdict_mode": pkg.verdict_display.mode.value,
                "is_statistical_verdict": pkg.verdict_display.is_statistical_verdict,
                "hit_marker_count": len(pkg.replay.hit_markers),
                "v5_badge_count": len(pkg.v5_badges),
                "platform": pkg.verdict_display.platform.model_dump(mode="json"),
            }
            export_hash = _sha256(
                {
                    "package_hash": pkg.content_hash,
                    "caption_srt": pkg.srt_subtitles,
                    "caption_vtt": pkg.vtt_subtitles,
                    "end_card_lines": list(pkg.end_card.lines),
                    "play_page_html": pkg.play_page.html_fragment,
                }
            )
            return CombatHaloExportBundle(
                halo_id=pkg.halo_id,
                package_hash=pkg.content_hash,
                export_hash=export_hash,
                caption_srt=pkg.srt_subtitles,
                caption_vtt=pkg.vtt_subtitles,
                end_card_lines=pkg.end_card.lines,
                play_page_html=pkg.play_page.html_fragment,
                manifest=manifest,
            )

        # Raw mapping passed export validation: validate into CombatHaloPackage for strict typing
        validated = CombatHaloPackage.model_validate(package_or_payload)
        return self.export(validated)

    def _build_cues(
        self,
        *,
        cfg: CombatHaloRenderConfig,
        question_text: str,
        replay: DuelReplayTimeline,
        verdict_display: CombatVerdictDisplay,
        v5_badges: tuple[V5BadgeOverlay, ...],
    ) -> tuple[CombatHaloCaptionCue, ...]:
        cues: list[CombatHaloCaptionCue] = []
        cursor = 0.0

        def _disclaimer_line(seg_id: HaloSegmentId) -> CombatHaloCaptionLine:
            return CombatHaloCaptionLine(
                line_id=f"caption-{seg_id.value}-safety-disclaimer",
                role=CaptionRole.SAFETY_DISCLAIMER,
                text=COMBAT_HALO_DISCLAIMER,
                locked=True,
                disableable=False,
                lock_reason=COMBAT_HALO_DISCLAIMER_LOCK_REASON,
            )

        for index, seg_id in enumerate(HaloSegmentId, start=1):
            dur = float(cfg.segment_durations_s[seg_id])
            start_s = round(cursor, 6)
            end_s = round(cursor + dur, 6)
            cursor += dur

            lines: list[CombatHaloCaptionLine] = []
            if seg_id is HaloSegmentId.QUESTION:
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-question-title",
                        role=CaptionRole.QUESTION,
                        text=question_text,
                        locked=False,
                        disableable=True,
                        badge=Badge.DECLARED if cfg.question_text else Badge.DEFAULT,
                        badge_label_ko=BADGE_LABEL_KO[
                            Badge.DECLARED if cfg.question_text else Badge.DEFAULT
                        ],
                    )
                )
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-question-honesty",
                        role=CaptionRole.HONESTY_NOTICE,
                        text=(
                            verdict_display.headline
                            if verdict_display.is_statistical_verdict
                            else f"{SINGLE_RUN_NOT_VERDICT_LABEL} · {PLAY_PHYSICS_LABEL}"
                        ),
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    )
                )
                lines.append(_disclaimer_line(seg_id))

            elif seg_id is HaloSegmentId.ATTEMPT:
                total_breaks = replay.p1_damage.broken_joints + replay.p2_damage.broken_joints
                hit_summary = (
                    f"충돌 접촉 {replay.contact_ticks}틱 · 결합부 파단 {total_breaks}건 "
                    f"(A 잔존 {replay.p1_damage.intact_breakable_joints}/{replay.p1_damage.initial_breakable_joints}, "
                    f"B 잔존 {replay.p2_damage.intact_breakable_joints}/{replay.p2_damage.initial_breakable_joints}) [시뮬]"
                )
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-attempt-status",
                        role=CaptionRole.REPLAY_STATUS,
                        text=(
                            f"대결 리플레이 ({replay.planet_label}, {replay.duration_simulated_s:.2f} s) · "
                            f"{COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL}"
                        ),
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                        badge=Badge.SIM,
                        badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
                    )
                )
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-attempt-hits",
                        role=CaptionRole.HIT_SUMMARY,
                        text=hit_summary,
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                        badge=Badge.SIM,
                        badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
                    )
                )
                lines.append(_disclaimer_line(seg_id))

            elif seg_id is HaloSegmentId.VERDICT_REVEAL:
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-verdict-headline",
                        role=CaptionRole.VERDICT_HEADLINE,
                        text=verdict_display.headline,
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                        badge=Badge.SIM,
                        badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
                    )
                )
                if verdict_display.is_statistical_verdict:
                    if verdict_display.p1_rate is not None and verdict_display.p2_rate is not None:
                        lines.append(
                            CombatHaloCaptionLine(
                                line_id="caption-verdict-wilson-ci",
                                role=CaptionRole.WILSON_CI,
                                text=f"{verdict_display.p1_rate.formatted} / {verdict_display.p2_rate.formatted}",
                                locked=True,
                                disableable=False,
                                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                                badge=Badge.SIM,
                                badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
                            )
                        )
                    if verdict_display.diff_formatted:
                        lines.append(
                            CombatHaloCaptionLine(
                                line_id="caption-verdict-diff-ci",
                                role=CaptionRole.DIFFERENCE_CI,
                                text=verdict_display.diff_formatted,
                                locked=True,
                                disableable=False,
                                lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                                badge=Badge.SIM,
                                badge_label_ko=BADGE_LABEL_KO[Badge.SIM],
                            )
                        )
                else:
                    lines.append(
                        CombatHaloCaptionLine(
                            line_id="caption-verdict-single-notice",
                            role=CaptionRole.HONESTY_NOTICE,
                            text=f"{PLAY_PHYSICS_LABEL} · {SINGLE_RUN_NOT_VERDICT_LABEL}",
                            locked=True,
                            disableable=False,
                            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                        )
                    )

                assumption_badges = [b for b in v5_badges if b.overlay_id.startswith("badge-assumption-")]
                for ab in assumption_badges[:2]:
                    lines.append(
                        CombatHaloCaptionLine(
                            line_id=f"caption-verdict-assumption-{ab.key}",
                            role=CaptionRole.ASSUMPTION,
                            text=f"가정 {ab.label}: {ab.value_text} {ab.unit} [{ab.badge_label_ko}]",
                            locked=True,
                            disableable=False,
                            lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                            badge=ab.badge,
                            badge_label_ko=ab.badge_label_ko,
                        )
                    )
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-verdict-l3",
                        role=CaptionRole.L3_NOTICE,
                        text=f"{COMBAT_HALO_L3_EMPTY_LABEL} · {verdict_display.platform_summary}",
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    )
                )
                lines.append(_disclaimer_line(seg_id))

            else:  # END_CARD
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-end-card-summary",
                        role=CaptionRole.VERDICT_HEADLINE,
                        text=verdict_display.headline,
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    )
                )
                lines.append(
                    CombatHaloCaptionLine(
                        line_id="caption-end-card-l3",
                        role=CaptionRole.L3_NOTICE,
                        text=f"{COMBAT_HALO_L3_EMPTY_LABEL} · {verdict_display.platform_summary}",
                        locked=True,
                        disableable=False,
                        lock_reason=COMBAT_HALO_VERDICT_LOCK_REASON,
                    )
                )
                lines.append(_disclaimer_line(seg_id))

            cue_text = "\n".join(line.text for line in lines)
            cues.append(
                CombatHaloCaptionCue(
                    cue_id=f"cue-{seg_id.value}",
                    index=index,
                    segment_id=seg_id,
                    segment_label=COMBAT_HALO_SEGMENT_LABELS[seg_id.value],
                    start_s=start_s,
                    end_s=end_s,
                    duration_s=round(end_s - start_s, 6),
                    lines=tuple(lines),
                    text=cue_text,
                    locked=True,
                    disableable=False,
                    lock_reason=COMBAT_HALO_DISCLAIMER_LOCK_REASON,
                )
            )

        return tuple(cues)

    def _build_end_card(
        self,
        *,
        cfg: CombatHaloRenderConfig,
        replay: DuelReplayTimeline,
        verdict_display: CombatVerdictDisplay,
        v5_badges: tuple[V5BadgeOverlay, ...],
    ) -> CombatHaloEndCard:
        ci_summary: str | None = None
        if verdict_display.is_statistical_verdict:
            parts: list[str] = []
            if verdict_display.p1_rate is not None:
                parts.append(verdict_display.p1_rate.formatted)
            if verdict_display.p2_rate is not None:
                parts.append(verdict_display.p2_rate.formatted)
            if verdict_display.diff_formatted:
                parts.append(verdict_display.diff_formatted)
            ci_summary = " | ".join(parts) if parts else None

        lines: list[str] = [
            f"{cfg.title} ({replay.planet_label})",
            verdict_display.headline,
        ]
        if ci_summary:
            lines.append(ci_summary)
        else:
            lines.append(PLAY_PHYSICS_LABEL)
        lines.append(COMBAT_HALO_L3_EMPTY_LABEL)
        lines.append(verdict_display.platform_summary)
        lines.append(f"리플레이 해시: {replay.replay_hash}")
        lines.append(COMBAT_HALO_DISCLAIMER)

        return CombatHaloEndCard(
            title=cfg.title,
            planet=replay.planet,
            planet_label=replay.planet_label,
            p1_name=cfg.p1_name,
            p2_name=cfg.p2_name,
            verdict_summary=verdict_display.headline,
            ci_summary=ci_summary,
            platform_summary=verdict_display.platform_summary,
            replay_hash=replay.replay_hash,
            v5_badges=v5_badges,
            lines=tuple(lines),
        )

    def _build_play_page(
        self,
        *,
        cfg: CombatHaloRenderConfig,
        verdict_display: CombatVerdictDisplay,
        v5_badges: tuple[V5BadgeOverlay, ...],
        halo_id: str,
    ) -> CombatPlayPageSpec:
        banner = CombatPlayPageBanner(
            verdict_badge_text=verdict_display.status_label,
            platform_summary=verdict_display.platform_summary,
        )
        html_fragment = render_combat_play_page_html(
            title=cfg.title,
            banner=banner,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
        )
        return CombatPlayPageSpec(
            page_id=f"play-{halo_id}",
            title=cfg.title,
            share_url=cfg.share_url,
            banner=banner,
            verdict_display=verdict_display,
            v5_badges=v5_badges,
            html_fragment=html_fragment,
        )


__all__ = [
    "COMBAT_HALO_DISCLAIMER",
    "COMBAT_HALO_DISCLAIMER_LOCK_REASON",
    "COMBAT_HALO_L3_EMPTY_LABEL",
    "COMBAT_HALO_SCHEMA_VERSION",
    "COMBAT_HALO_SEGMENT_IDS",
    "COMBAT_HALO_SEGMENT_LABELS",
    "COMBAT_HALO_SIMPLIFIED_DAMAGE_LABEL",
    "COMBAT_HALO_V4_TRAJECTORY_NOTICE",
    "COMBAT_HALO_VERDICT_LOCK_REASON",
    "DEFAULT_COMBAT_HALO_SOURCE",
    "DEFAULT_COMBAT_SEGMENT_DURATIONS_S",
    "FORBIDDEN_COMBAT_HALO_PHRASES",
    "CaptionRole",
    "CombatHaloAuditReport",
    "CombatHaloCaptionCue",
    "CombatHaloCaptionLine",
    "CombatHaloEndCard",
    "CombatHaloError",
    "CombatHaloExportBundle",
    "CombatHaloExportError",
    "CombatHaloPackage",
    "CombatHaloRenderConfig",
    "CombatHaloRenderer",
    "CombatHitMarker",
    "CombatPlayPageBanner",
    "CombatPlayPageSpec",
    "CombatVerdictDisplay",
    "CombatVerdictDisplayMode",
    "DuelReplayFrameSummary",
    "DuelReplayTimeline",
    "HaloSegmentId",
    "HitMarkerKind",
    "HitMarkerSeverity",
    "MandatoryCombatDisclaimerError",
    "PlayerDamageTimelineSummary",
    "V5BadgeOverlay",
    "WilsonRateDisplay",
    "audit_combat_halo_package",
    "build_duel_replay_timeline",
    "build_verdict_display",
    "build_v5_badge_overlays",
    "extract_hit_markers",
    "format_platform_summary",
    "render_combat_play_page_html",
    "serialize_combat_captions_srt",
    "serialize_combat_captions_vtt",
    "validate_combat_halo_export",
]
