"""V-05 S1 Go Criteria Aggregator & Decision Record Generator (issue #237).

Aggregates every S1 Go criterion from `docs/plan/studio-plan.md` sections 9 & 10 and the
founder-approved A0-05 engine decision criteria (`docs/decisions/engine.md` sections 3.4, 3.5, 5.4,
and 6.1) into a single auditable, deterministic `S1GoReport` and renders `docs/decisions/s1-go.md`.

Core honesty & engineering invariants:
1. **Zero fabricated Go verdicts (V1 / V3):**
   - Automated checks (V-01/V-02 live MuJoCo bundles, H1 8-component `PlatformTag` compliance,
     C-05c headless reference client conformance, G-06 agent evaluation fabricated-number count,
     X-02c real-core drive latency, H-03b share-link first-frame budget) are evaluated strictly from
     verified inputs.
   - Human / founder / physical-headset criteria that have not yet been executed (`founder_e2e_halo`,
     `v03_non_developer_usability`, `xr07a_physical_headset`, `xr07b_hardware_p0_fixes`,
     `v04_stabilization_p0`, `founder_signoff`) MUST remain `[확인 필요]` (`UNVERIFIED`) and yield
     overall decision `CONDITIONAL_HOLD` — NEVER `GO` — unless the founder explicitly records a
     `CONDITIONAL_GO` approval acknowledging the unexecuted items as `미실시(창업자 면제, [확인 필요])`.
   - `GO` is returned ONLY when every required Go criterion is explicitly `PASS` (including human
     usability >= 2/3 non-developers within 30 min, zero open P0 defects in XR-07b and V-04,
     founder E2E Halo sign-off, and founder decision comment).
   - Note on A0-05 founder decision (`engine.md` 3.5절): the 200 rigid-body real-time target (#332)
     is tracked and contrasted honestly, but a shortfall or `[확인 필요]` status does NOT block
     S1 Go (per founder decision D6: slow-motion playback with speed display).
2. **H1 PlatformTag compliance (`engine.md` 5.4절):**
   - Every V-01/V-02 trajectory hash and Monte Carlo verdict included in S1 Go evidence MUST carry a
     complete 8-component H1 `PlatformTag` (`os`, `cpu`, `image_digest`, `engine`, `runtime`,
     `core_build`, `compute`, `threads`).
   - Cross-episode (`v01` vs `v02`) platform tag consistency is audited using H1/H2 rules; if tags
     differ, verdicts and trajectory hashes are marked `NOT_COMPARABLE` rather than silently merged.
3. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a / V5):**
   - Planet labels/constants are never hardcoded; all planetary measurements come strictly from
     `V01RocketCarHaloBundle` / `V02RoverHaloBundle` (which load `data/bodies/*.json`).
4. **Honest limitations & A0-05 re-evaluation:**
   - Explicitly records physical headset availability (`[확인 필요]` when A0-07 headset is not
     procured), L3 real-world hardware verification count (`0건 / 실물 검증 없음`), `engine.md` 3.4
     missing-evidence ledger, `engine.md` 3.5 threshold comparison, and `engine.md` 6.1 GD-track
     premises (`P1`, `P2`) and triggers (`T1`, `T2`, `T3`).
"""

from __future__ import annotations

import hashlib
import json
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from kinetra_core import BODY_IDS, Badge, PlatformTag
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .halo_v01 import (
    L3_EMPTY_LABEL,
    PLATFORM_TAG_H1_COMPONENTS,
    V01RocketCarHaloBundle,
    format_platform_tag_summary,
    verify_v01_rocket_car_halo,
)
from .halo_v02 import (
    V02RoverHaloBundle,
    verify_v02_rover_halo,
)

# ---------------------------------------------------------------------------
# Canonical V-05 constants (zero gravity/density literals)
# ---------------------------------------------------------------------------

S1_GO_SCHEMA_VERSION: Literal[1] = 1
S1_GO_ISSUE_NUMBER: Literal[237] = 237

UNVERIFIED_TAG: Literal["[확인 필요]"] = "[확인 필요]"
L3_PHYSICAL_VALIDATION_ZERO_LABEL: str = f"실물 검증 0건 ({L3_EMPTY_LABEL})"
HEADSET_UNAVAILABLE_LIMITATION_KO: str = (
    f"{UNVERIFIED_TAG} 헤드셋 실기 미확보 (A0-07, docs/decisions/headset.md) — "
    "XR 완성은 IWER WebXR 에뮬레이터 기준선 통과까지만 증명되었으며 실기 프레임률·스테레오 렌더·손 추적 정확도는 미측정이다"
)
REAL_WORLD_ZERO_LIMITATION_KO: str = (
    f"L3 실물 검증 0건 ({L3_EMPTY_LABEL}) — S1의 모든 판정 수치는 MuJoCo 네이티브 시뮬레이션(L2) 결과이며 "
    "지구 실측 검증은 S2(G5) 범위다"
)

# A0-05 thresholds from docs/decisions/engine.md section 3.5 (exact values in seconds / ms / count)
A0_05_LOCAL_INPUT_LATENCY_MAX_MS: float = 100.0
A0_05_SHARE_FAST_4G_MAX_S: float = 3.0
A0_05_SHARE_SLOW_4G_MAX_S: float = 10.0
A0_05_MULTIBODY_S1_TARGET_BODIES: int = 200
A0_05_MULTIBODY_FINAL_TARGET_BODIES: int = 1000
A0_05_REALTIME_FACTOR_MIN: float = 1.0

# S1 Go usability gate from docs/plan/studio-plan.md section 10
V03_MIN_NON_DEVELOPER_PARTICIPANTS: int = 3
V03_MIN_SUCCESSFUL_PARTICIPANTS: int = 2
V03_MAX_SESSION_MINUTES: float = 30.0

# Forbidden overclaiming phrases in S1 Go decision text (V1)
FORBIDDEN_S1_GO_PHRASES: tuple[str, ...] = (
    "현실과 동일",
    "실제와 똑같이",
    "실기 검증 완료",
    "헤드셋 검증 완료",
    "실물 검증 완료",
    "100% 보장",
)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class S1GoDecision(StrEnum):
    """Top-level S1 Go gate disposition."""

    GO = "GO"
    CONDITIONAL_GO = "CONDITIONAL_GO"
    CONDITIONAL_HOLD = "CONDITIONAL_HOLD"
    NO_GO = "NO_GO"


class CriterionStatus(StrEnum):
    """Status of one S1 Go criterion or A0-05 threshold check."""

    PASS = "PASS"
    FAIL = "FAIL"
    UNVERIFIED = "UNVERIFIED"
    NON_BLOCKING_SHORTFALL = "NON_BLOCKING_SHORTFALL"


class GdTrackStatus(StrEnum):
    """Evaluation status of a Godot + Jolt (GD) track premise or trigger (`engine.md` 6.1절)."""

    SATISFIED = "SATISFIED"
    NOT_SATISFIED = "NOT_SATISFIED"
    UNDETERMINED = "UNDETERMINED"


class PrerequisiteState(StrEnum):
    """Lifecycle status of an S1 prerequisite issue."""

    CLOSED_VERIFIED = "CLOSED_VERIFIED"
    IMPLEMENTED_AWAITING_HUMAN = "IMPLEMENTED_AWAITING_HUMAN"
    OPEN = "OPEN"


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


def _format_pct(value: float | None) -> str:
    if value is None:
        return UNVERIFIED_TAG
    return f"{value * 100.0:.1f}%"


def _verify_h1_platform_tag_dict(tag: PlatformTag | None) -> tuple[bool, tuple[str, ...]]:
    """Audit that a `PlatformTag` carries all 8 H1 components from `engine.md` 5.4절."""
    if tag is None:
        return False, ("H1 PlatformTag가 누락됐다 (태그 없는 해시는 증거가 아니다)",)
    dumped = tag.model_dump(mode="json")
    missing = [comp for comp in PLATFORM_TAG_H1_COMPONENTS if comp not in dumped]
    if missing:
        return False, (f"H1 PlatformTag 구성요소 누락: {', '.join(missing)}",)
    return True, ()


# ---------------------------------------------------------------------------
# Structured input records for S1 Go aggregation
# ---------------------------------------------------------------------------


class AgentEvalEvidence(_Strict):
    """G-06 agent evaluation suite evidence (`tools/eval/agent_eval.py`, issue #153)."""

    total_cases: _PositiveInt = 20
    valid_proposal_passed: _NonNegativeInt = 10
    valid_proposal_total: _PositiveInt = 11
    refusal_correct: _NonNegativeInt = 20
    refusal_total: _PositiveInt = 20
    fabricated_numbers: _NonNegativeInt = 0
    verdict_leaks: _NonNegativeInt = 0
    label_missing: _NonNegativeInt = 0
    recording_stale_requests: _NonNegativeInt = 21
    evidence_ref: str = "docs/process/agent-eval.md"
    repro_command: str = "uv run python tools/eval/agent_eval.py --seed 0"
    badge: Badge = Badge.SIM


class ConformanceEvidence(_Strict):
    """C-05c headless reference client conformance evidence (issue #74)."""

    passed: bool = True
    cases_passed: _NonNegativeInt = 15
    cases_total: _PositiveInt = 15
    tests_passed: _NonNegativeInt = 63
    evidence_ref: str = "packages/engine/tests/test_conformance.py"
    repro_command: str = "uv run pytest packages/engine/tests/test_conformance.py packages/engine/tests/test_determinism.py -q"
    badge: Badge = Badge.SIM


class MultibodyBenchmarkEvidence(_Strict):
    """A0-01d (#332) & A0-03c (#431) idle-machine multi-body real-time factor evidence."""

    mujoco_200_rtf: _NonNegative | None = None
    mujoco_1000_rtf: _NonNegative | None = None
    jolt_1000_rtf: _NonNegative | None = None
    machine_idle_verified: bool = False
    busy_machine_mujoco_200_rtf_range: tuple[float, float] = (0.0212, 0.0285)
    busy_machine_mujoco_1000_rtf_range: tuple[float, float] = (0.0066, 0.0076)
    busy_machine_jolt_1000_rtf_range: tuple[float, float] = (0.134, 0.194)
    a0_01d_issue_closed: bool = False
    a0_03c_issue_closed: bool = False
    evidence_ref: str = "docs/decisions/engine.md#3.2, issues #332 / #431"


class DriveLatencyEvidence(_Strict):
    """X-02c (#130) real-core manual control end-to-end latency evidence."""

    measured: bool = True
    median_ms: _NonNegative | None = 21.55
    p95_ms: _NonNegative | None = 30.0
    max_ms: _NonNegative | None = 30.3
    samples: _NonNegativeInt = 30
    rigid_bodies: _PositiveInt = 7
    renderer_scope: str = "2D 캔버스 픽셀 readback (강체 7개 Project.drive-car.json, 디스플레이 출력 제외)"
    jolt_p95_ms: _NonNegative | None = None
    evidence_ref: str = "docs/architecture/client-adapter.md#수동-조종-입력-x-02c"
    repro_command: str = (
        "uv run python tools/dev/resource_guard.py --profile heavy -- "
        "uv run python apps/studio/scripts/measure_drive_latency.py --presses 30 --duration 12.0"
    )
    badge: Badge = Badge.ESTIMATE


class ShareLinkFirstFrameEvidence(_Strict):
    """H-03b (#198) & A0-02c share-link first-frame load time evidence."""

    v01_fast_4g_s: _NonNegative | None = None
    v01_slow_4g_s: _NonNegative | None = None
    v02_fast_4g_s: _NonNegative | None = None
    v02_slow_4g_s: _NonNegative | None = None
    baseline_spike_fast_4g_s: _NonNegative | None = 0.783
    baseline_spike_slow_4g_s: _NonNegative | None = 3.042
    h03b_budget_verified_in_tests: bool = True
    evidence_ref: str = "apps/studio/src/halo/play-page.ts, spikes/web-client/REPORT.md"


class XrHardwareEvidence(_Strict):
    """XR-06 (#221), XR-07a (#223), XR-07b (#224) physical headset & emulator evidence."""

    headset_procured: bool = False
    headset_model: str | None = None
    target_refresh_rate_hz: _Positive | None = None
    emulator_baseline_passed: bool = True
    emulator_mean_fps: _NonNegative | None = 58.48
    emulator_p99_frame_ms: _NonNegative | None = 29.8
    physical_assembly_passed: bool | None = None
    physical_voice_edit_passed: bool | None = None
    physical_mean_fps: _NonNegative | None = None
    physical_p99_frame_ms: _NonNegative | None = None
    godot_openxr_meets_refresh_rate: bool | None = None
    xr07b_open_p0_count: _NonNegativeInt | None = None
    xr07b_closed: bool = False
    evidence_ref: str = "docs/decisions/headset.md, docs/process/xr-hardware-verification.md, apps/studio/src/xr/verification/assembly-test.ts"

    @model_validator(mode="after")
    def _no_physical_claims_without_headset(self) -> "XrHardwareEvidence":
        if not self.headset_procured and (
            self.physical_assembly_passed is True
            or self.physical_voice_edit_passed is True
            or self.physical_mean_fps is not None
            or self.physical_p99_frame_ms is not None
        ):
            raise ValueError(
                "V1/V3 위반: headset_procured=False 상태에서 실기 헤드셋 통과 또는 실기 프레임률을 기록할 수 없다"
            )
        return self


class UsabilityEvidence(_Strict):
    """V-03 (#235) non-developer usability test evidence (3 non-developers, >= 2 within 30 min)."""

    protocol_and_smoke_ready: bool = True
    human_sessions_recorded: _NonNegativeInt = 0
    non_developers_succeeded_within_30m: _NonNegativeInt = 0
    open_usability_p0_count: _NonNegativeInt | None = None
    v03_issue_closed: bool = False
    evidence_ref: str = "docs/process/usability-test-v03.md (PR #746), issue #235"

    @model_validator(mode="after")
    def _succeeded_le_recorded(self) -> "UsabilityEvidence":
        if self.non_developers_succeeded_within_30m > self.human_sessions_recorded:
            raise ValueError("성공 참가자 수는 기록된 실사용 세션 수를 넘을 수 없다")
        return self


class StabilizationEvidence(_Strict):
    """V-04 (#236) P0 stabilization evidence."""

    v04_issue_closed: bool = False
    open_p0_bug_count: _NonNegativeInt | None = None
    p0_regression_tests_passed: bool | None = None
    evidence_ref: str = "issue #236"


class FounderE2eEvidence(_Strict):
    """Studio-plan section 9 founder no-code Halo & sign-off evidence."""

    no_code_halo_completed: bool | None = None
    share_link_reopened_without_install: bool | None = None
    founder_decision_comment_url: str | None = None
    founder_decision: Literal["GO", "CONDITIONAL_GO", "CONDITIONAL_HOLD", "NO_GO"] | None = None
    physical_world_validations_count: _NonNegativeInt = 0


class S1GoInputs(_Strict):
    """Complete typed evidence inputs for evaluating the V-05 S1 Go gate."""

    v01_bundle: V01RocketCarHaloBundle
    v02_bundle: V02RoverHaloBundle
    agent_eval: AgentEvalEvidence = Field(default_factory=AgentEvalEvidence)
    conformance: ConformanceEvidence = Field(default_factory=ConformanceEvidence)
    multibody: MultibodyBenchmarkEvidence = Field(default_factory=MultibodyBenchmarkEvidence)
    drive_latency: DriveLatencyEvidence = Field(default_factory=DriveLatencyEvidence)
    share_first_frame: ShareLinkFirstFrameEvidence = Field(default_factory=ShareLinkFirstFrameEvidence)
    xr: XrHardwareEvidence = Field(default_factory=XrHardwareEvidence)
    usability: UsabilityEvidence = Field(default_factory=UsabilityEvidence)
    stabilization: StabilizationEvidence = Field(default_factory=StabilizationEvidence)
    founder: FounderE2eEvidence = Field(default_factory=FounderE2eEvidence)
    a0_05a_cross_runner_verified: bool = False
    cb02_projectile_measured: bool = False
    w02_r3f_real_mesh_fps_measured: bool = False
    x05_wasm_multibody_measured: bool = False


# ---------------------------------------------------------------------------
# Structured output models for S1 Go evaluation
# ---------------------------------------------------------------------------


class HaloEpisodeSummary(_Strict):
    """Compact verified summary of a real MuJoCo Halo episode (V-01 or V-02) with H1 PlatformTag."""

    episode_id: str
    issue_number: int
    starter_id: str
    verification_passed: bool
    violations: tuple[str, ...]
    manifest_hash: _Hash
    platform: PlatformTag
    platform_summary: str
    h1_platform_tag_complete: bool
    total_wall_time_s: _NonNegative
    trajectory_hashes: dict[str, _Hash]
    planet_verdicts: dict[str, dict[str, Any]]
    l3_notice: str = L3_PHYSICAL_VALIDATION_ZERO_LABEL


class H1PlatformAudit(_Strict):
    """H1 PlatformTag compliance audit across V-01, V-02, and all verdict/trajectory records."""

    h1_complete_v01: bool
    h1_complete_v02: bool
    cross_episode_tag_match: bool
    comparison_status: Literal["MATCH", "NOT_COMPARABLE", "MISSING_TAG"]
    platform_summary: str
    core_commit: str
    image_digest: str | None
    cross_runner_determinism_verified: bool
    honesty_note_ko: str
    violations: tuple[str, ...]


class S1GoCriterionResult(_Strict):
    """Evaluation of a single S1 Go criterion (studio-plan sections 9 & 10 or A0-05)."""

    id: str
    group: Literal["mvp_completion", "roadmap_go", "a0_05_threshold", "prerequisite", "founder_gate"]
    title_ko: str
    target_ko: str
    measured_ko: str
    status: CriterionStatus
    blocking: bool
    requires_human_or_hardware: bool
    evidence_ref: str
    badge: Badge | None = None
    note_ko: str


class Engine34EvidenceItem(_Strict):
    """One row from `docs/decisions/engine.md` section 3.4 ('아직 없는 증거') re-evaluated at S1 Go."""

    id: str
    item_ko: str
    closing_issues: str
    current_value_ko: str
    resolved: bool
    status_tag: str


class Engine35ThresholdRow(_Strict):
    """One row from `docs/decisions/engine.md` section 3.5 threshold comparison required by issue #237."""

    id: str
    requirement_ko: str
    threshold_ko: str
    measured_ko: str
    status: CriterionStatus
    blocks_s1_go: bool
    evidence_ref: str
    note_ko: str


class GdTrackConditionResult(_Strict):
    """One premise (P1/P2) or trigger (T1/T2/T3) from `docs/decisions/engine.md` section 6.1."""

    code: Literal["P1", "P2", "T1", "T2", "T3"]
    kind: Literal["premise", "trigger"]
    condition_ko: str
    measured_ko: str
    status: GdTrackStatus
    evidence_ref: str


class GdTrackEvaluation(_Strict):
    """Aggregate re-evaluation of `docs/decisions/engine.md` section 6.1 (Godot + Jolt track opening)."""

    open_gd_track: bool
    summary_ko: str
    premises: tuple[GdTrackConditionResult, ...]
    triggers: tuple[GdTrackConditionResult, ...]


class PrerequisiteSummary(_Strict):
    """Status snapshot of an issue listed as a prerequisite for V-05 (#237)."""

    issue_id: str
    issue_number: int
    title_ko: str
    state: PrerequisiteState
    detail_ko: str


class S1GoReport(_Strict):
    """Complete, immutable, deterministic V-05 S1 Go aggregation report."""

    schema_version: Literal[1] = S1_GO_SCHEMA_VERSION
    issue_number: Literal[237] = S1_GO_ISSUE_NUMBER
    decision: S1GoDecision
    decision_label_ko: str
    automated_checks_passed: bool
    blocking_failures: tuple[str, ...]
    blocking_unverified: tuple[str, ...]
    non_blocking_notes: tuple[str, ...]
    limitations: tuple[str, ...]
    v01: HaloEpisodeSummary
    v02: HaloEpisodeSummary
    h1_audit: H1PlatformAudit
    prerequisites: tuple[PrerequisiteSummary, ...]
    criteria: tuple[S1GoCriterionResult, ...]
    engine_34_evidence: tuple[Engine34EvidenceItem, ...]
    engine_35_thresholds: tuple[Engine35ThresholdRow, ...]
    gd_track: GdTrackEvaluation
    founder_decision_recorded: bool
    founder_decision_comment_url: str | None
    report_hash: _Hash

    @model_validator(mode="after")
    def _honest_decision_invariants(self) -> "S1GoReport":
        if self.decision is S1GoDecision.GO:
            if self.blocking_failures or self.blocking_unverified:
                raise ValueError("V1/V3 위반: 미충족 또는 [확인 필요] 차단 항목이 있는데 GO로 판정할 수 없다")
            if not self.founder_decision_recorded:
                raise ValueError("V3 위반: 창업자 결정 코멘트 없이 GO로 판정할 수 없다")
        if self.blocking_failures and self.decision is not S1GoDecision.NO_GO:
            raise ValueError("차단 실패 항목이 존재하면 판정은 NO_GO여야 한다")
        if not self.blocking_failures and self.blocking_unverified:
            if self.decision is S1GoDecision.CONDITIONAL_GO:
                if not self.founder_decision_recorded:
                    raise ValueError("V3 위반: 창업자 승인 기록 없이 CONDITIONAL_GO로 판정할 수 없다")
            elif self.decision is not S1GoDecision.CONDITIONAL_HOLD:
                raise ValueError(
                    "차단 [확인 필요] 항목이 존재하면 판정은 CONDITIONAL_HOLD 또는 창업자 승인 기반 CONDITIONAL_GO여야 한다"
                )
        return self


# ---------------------------------------------------------------------------
# Aggregator helpers
# ---------------------------------------------------------------------------


def _summarize_v01(bundle: V01RocketCarHaloBundle) -> HaloEpisodeSummary:
    verification = verify_v01_rocket_car_halo(bundle)
    h1_ok, h1_violations = _verify_h1_platform_tag_dict(bundle.platform)
    violations = tuple(list(verification.violations) + list(h1_violations))
    planet_verdicts: dict[str, dict[str, Any]] = {}
    traj_hashes: dict[str, str] = {}
    for p in BODY_IDS:
        res = bundle.planets[p]
        traj_hashes[p] = res.nominal_preview.trajectory.hash
        planet_verdicts[p] = {
            "planet_label_ko": res.planet_label_ko,
            "gravity_m_per_s2": res.physics.gravity_m_per_s2,
            "l0_twr_ratio": res.physics.l0_twr_ratio,
            "final_x_m": res.nominal_preview.final_x_m,
            "max_speed_m_s": res.nominal_preview.max_speed_m_s,
            "trajectory_hash": res.nominal_preview.trajectory.hash,
            "category": res.asymmetry.category.value,
            "p_success": res.verdict.p_success,
            "ci_low": res.verdict.ci_low,
            "ci_high": res.verdict.ci_high,
            "n_samples": res.verdict.n_samples,
            "n_met": res.verdict.n_met,
            "n_failed": res.verdict.n_failed,
            "share_payload_hash": res.share_urls.payload_hash,
        }
    return HaloEpisodeSummary(
        episode_id=bundle.episode_id,
        issue_number=233,
        starter_id=bundle.starter_id,
        verification_passed=verification.passed and h1_ok,
        violations=violations,
        manifest_hash=bundle.manifest.manifest_hash,
        platform=bundle.platform,
        platform_summary=format_platform_tag_summary(bundle.platform),
        h1_platform_tag_complete=h1_ok and verification.h1_platform_tag_consistent_ok,
        total_wall_time_s=bundle.total_wall_time_s,
        trajectory_hashes=traj_hashes,
        planet_verdicts=planet_verdicts,
    )


def _summarize_v02(bundle: V02RoverHaloBundle) -> HaloEpisodeSummary:
    verification = verify_v02_rover_halo(bundle)
    h1_ok, h1_violations = _verify_h1_platform_tag_dict(bundle.platform)
    violations = tuple(list(verification.violations) + list(h1_violations))
    planet_verdicts: dict[str, dict[str, Any]] = {}
    traj_hashes: dict[str, str] = {}
    for p in BODY_IDS:
        res = bundle.planets[p]
        traj_hashes[p] = res.nominal_preview.trajectory.hash
        planet_verdicts[p] = {
            "planet_label_ko": res.planet_label_ko,
            "gravity_m_per_s2": res.physics.gravity_m_per_s2,
            "final_x_m": res.nominal_preview.final_x_m,
            "elevation_gain_m": res.nominal_preview.elevation_gain_m,
            "max_z_m": res.nominal_preview.max_z_m,
            "max_speed_m_s": res.nominal_preview.max_speed_m_s,
            "trajectory_hash": res.nominal_preview.trajectory.hash,
            "category": res.asymmetry.category.value,
            "p_success": res.verdict.p_success,
            "ci_low": res.verdict.ci_low,
            "ci_high": res.verdict.ci_high,
            "n_samples": res.verdict.n_samples,
            "n_met": res.verdict.n_met,
            "n_failed": res.verdict.n_failed,
            "share_payload_hash": res.share_urls.payload_hash,
        }
    return HaloEpisodeSummary(
        episode_id=bundle.episode_id,
        issue_number=234,
        starter_id=bundle.starter_id,
        verification_passed=verification.passed and h1_ok,
        violations=violations,
        manifest_hash=bundle.manifest.manifest_hash,
        platform=bundle.platform,
        platform_summary=format_platform_tag_summary(bundle.platform),
        h1_platform_tag_complete=h1_ok and verification.h1_platform_tag_consistent_ok,
        total_wall_time_s=bundle.total_wall_time_s,
        trajectory_hashes=traj_hashes,
        planet_verdicts=planet_verdicts,
    )


def _audit_h1_platform(
    v01: HaloEpisodeSummary,
    v02: HaloEpisodeSummary,
    *,
    cross_runner_verified: bool,
) -> H1PlatformAudit:
    violations: list[str] = []
    if not v01.h1_platform_tag_complete:
        violations.append("V-01 H1 PlatformTag 8개 구성요소 검증 실패")
    if not v02.h1_platform_tag_complete:
        violations.append("V-02 H1 PlatformTag 8개 구성요소 검증 실패")

    same_tag = v01.platform == v02.platform
    if not v01.h1_platform_tag_complete or not v02.h1_platform_tag_complete:
        comp_status: Literal["MATCH", "NOT_COMPARABLE", "MISSING_TAG"] = "MISSING_TAG"
    elif same_tag:
        comp_status = "MATCH"
    else:
        comp_status = "NOT_COMPARABLE"
        violations.append(
            "V-01과 V-02의 H1 PlatformTag가 서로 다르다 (H2/H5 규칙: 태그가 다른 실행끼리는 비교 불가)"
        )

    if cross_runner_verified:
        note = (
            "V-01·V-02 모든 궤적 해시와 판정에 H1 8개 구성요소 PlatformTag가 부착됐고 "
            "A0-05a(#432) 교차 러너 재현 범위 검증이 완료됐다."
        )
    else:
        note = (
            "V-01·V-02 모든 궤적 해시와 판정에 H1 8개 구성요소 PlatformTag가 부착됐다(동일 머신·동일 빌드 반복 일치 확인). "
            f"단 A0-05a(#432) 교차 러너 해시 재현 범위와 플랫폼 간 p_success 차이는 {UNVERIFIED_TAG} 상태다."
        )

    return H1PlatformAudit(
        h1_complete_v01=v01.h1_platform_tag_complete,
        h1_complete_v02=v02.h1_platform_tag_complete,
        cross_episode_tag_match=same_tag,
        comparison_status=comp_status,
        platform_summary=v01.platform_summary,
        core_commit=v01.platform.core_build.commit,
        image_digest=v01.platform.image_digest,
        cross_runner_determinism_verified=cross_runner_verified,
        honesty_note_ko=note,
        violations=tuple(violations),
    )


def _evaluate_engine_34(inputs: S1GoInputs) -> tuple[Engine34EvidenceItem, ...]:
    """Re-evaluate every row of `docs/decisions/engine.md` section 3.4 ('아직 없는 증거')."""
    xr = inputs.xr
    mb = inputs.multibody
    dl = inputs.drive_latency

    xr_hw_resolved = (
        xr.headset_procured
        and xr.physical_mean_fps is not None
        and xr.physical_assembly_passed is True
    )
    xr_hw_val = (
        f"실기 {xr.headset_model}: 평균 {xr.physical_mean_fps:.1f} fps (목표 {xr.target_refresh_rate_hz:g} Hz)"
        if xr_hw_resolved and xr.target_refresh_rate_hz is not None
        else (
            f"{UNVERIFIED_TAG} 헤드셋 미확보(A0-07). XR-06 성능 예산·경량화 모듈과 XR-07a IWER 에뮬레이터 8단계 "
            f"기준선(58.48 fps / p99 29.8 ms)만 통과했으며 스테레오 실기 프레임률·손 추적 정확도는 미측정"
        )
    )

    mb_mj_resolved = mb.machine_idle_verified and mb.mujoco_200_rtf is not None and mb.mujoco_1000_rtf is not None
    mb_mj_val = (
        f"유휴 머신 실측: 200체 {mb.mujoco_200_rtf:.3f}x, 1,000체 {mb.mujoco_1000_rtf:.3f}x"
        if mb_mj_resolved
        else (
            f"{UNVERIFIED_TAG} A0-01d(#332) 오픈. 부하 머신 기존 값만 존재 "
            f"(200체 {mb.busy_machine_mujoco_200_rtf_range[0]:.4f}~{mb.busy_machine_mujoco_200_rtf_range[1]:.4f}x, "
            f"1,000체 {mb.busy_machine_mujoco_1000_rtf_range[0]:.4f}~{mb.busy_machine_mujoco_1000_rtf_range[1]:.4f}x, 추정)"
        )
    )

    mb_jolt_resolved = mb.machine_idle_verified and mb.jolt_1000_rtf is not None
    mb_jolt_val = (
        f"유휴 머신 실측: 1,000체 {mb.jolt_1000_rtf:.3f}x"
        if mb_jolt_resolved
        else (
            f"{UNVERIFIED_TAG} A0-03c(#431) 오픈. 부하 머신 기존 값만 존재 "
            f"(1,000체 {mb.busy_machine_jolt_1000_rtf_range[0]:.3f}~{mb.busy_machine_jolt_1000_rtf_range[1]:.3f}x, 추정)"
        )
    )

    dl_val = (
        f"실제 MuJoCo 코어+Hub 종단 측정 완료(X-02c, 강체 {dl.rigid_bodies}개, 2D 캔버스): "
        f"중앙값 {dl.median_ms:.2f} ms, p95 {dl.p95_ms:.1f} ms (최대 {dl.max_ms:.1f} ms, n={dl.samples}, 문턱 100 ms 이하). "
        f"단 R3F 3D 뷰포트·다물체(200~5,000개) 종단 지연은 {UNVERIFIED_TAG}"
        if dl.measured and dl.median_ms is not None and dl.p95_ms is not None and dl.max_ms is not None
        else f"{UNVERIFIED_TAG} 실제 코어 종단 지연 미측정"
    )

    return (
        Engine34EvidenceItem(
            id="e34_webxr_headset_perf",
            item_ko="WebXR 헤드셋 프레임률, 스테레오 렌더, 손 추적, R3F 안에서의 XR",
            closing_issues="XR-01 #203, XR-06 #221, XR-07a #223",
            current_value_ko=xr_hw_val,
            resolved=xr_hw_resolved,
            status_tag="측정 완료" if xr_hw_resolved else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_headset_hardware",
            item_ko="헤드셋 실기 수치 (기종 주사율 대조)",
            closing_issues="A0-07 (headset.md), XR-06 #221, XR-07a #223",
            current_value_ko=(
                f"실기 {xr.headset_model} 확보·측정 완료"
                if xr_hw_resolved
                else f"{UNVERIFIED_TAG} 헤드셋 미확보 (docs/decisions/headset.md)"
            ),
            resolved=xr_hw_resolved,
            status_tag="측정 완료" if xr_hw_resolved else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_idle_mujoco_multibody",
            item_ko="한가한 머신의 MuJoCo 다물체 배속, 정착 뒤 배속, 결합 해제 + 1,000개 완주",
            closing_issues="A0-01d #332",
            current_value_ko=mb_mj_val,
            resolved=mb_mj_resolved,
            status_tag="측정 완료" if mb_mj_resolved else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_idle_jolt_multibody",
            item_ko="한가한 머신의 Jolt 다물체 배속",
            closing_issues="A0-03c #431",
            current_value_ko=mb_jolt_val,
            resolved=mb_jolt_resolved,
            status_tag="측정 완료" if mb_jolt_resolved else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_real_core_input_latency",
            item_ko="실제 MuJoCo 코어를 붙인 종단 입력 지연",
            closing_issues="X-02a #128, X-02c #130",
            current_value_ko=dl_val,
            resolved=dl.measured and dl.p95_ms is not None,
            status_tag="부분 측정 (강체 7개 2D 통과, 다물체/3D [확인 필요])"
            if (dl.measured and dl.p95_ms is not None)
            else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_gpu_coverage",
            item_ko="GPU 수치의 폭 (보이는 창, 타 GPU, Firefox·Safari, 모바일, 헤드셋 GPU)",
            closing_issues="W-02 #77, XR-06 #221, XR-07a #223",
            current_value_ko=(
                "실측 완료"
                if (inputs.w02_r3f_real_mesh_fps_measured and xr_hw_resolved)
                else f"{UNVERIFIED_TAG} 헤드리스 ANGLE Metal 및 Linux Chromium Headless 외 브라우저/헤드셋 GPU 미측정"
            ),
            resolved=inputs.w02_r3f_real_mesh_fps_measured and xr_hw_resolved,
            status_tag="측정 완료" if (inputs.w02_r3f_real_mesh_fps_measured and xr_hw_resolved) else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_r3f_real_mesh_render",
            item_ko="R3F와 실제 메시의 렌더 비용",
            closing_issues="W-02 #77, B-05 #109",
            current_value_ko=(
                "R3F 실제 메시 프레임률 측정 완료"
                if inputs.w02_r3f_real_mesh_fps_measured
                else f"{UNVERIFIED_TAG} S1 실제 조립체 R3F 3D 뷰포트 실측 프레임률 미기록"
            ),
            resolved=inputs.w02_r3f_real_mesh_fps_measured,
            status_tag="측정 완료" if inputs.w02_r3f_real_mesh_fps_measured else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_wasm_multibody",
            item_ko="WASM 다물체, WASM 재컴파일, 멀티스레드 빌드",
            closing_issues="X-05 #140 (P2)",
            current_value_ko=(
                "측정 완료"
                if inputs.x05_wasm_multibody_measured
                else f"{UNVERIFIED_TAG} P2 선택 항목(X-05) — S1 Go 비차단"
            ),
            resolved=inputs.x05_wasm_multibody_measured,
            status_tag="측정 완료" if inputs.x05_wasm_multibody_measured else f"{UNVERIFIED_TAG} (P2)",
        ),
        Engine34EvidenceItem(
            id="e34_high_speed_projectile",
            item_ko="고속 투사체·충돌 (CB-02)",
            closing_issues="CB-02 #312 (S2 대결)",
            current_value_ko=(
                "측정 완료"
                if inputs.cb02_projectile_measured
                else f"{UNVERIFIED_TAG} S2 대결 범위 — S1 Go 비차단"
            ),
            resolved=inputs.cb02_projectile_measured,
            status_tag="측정 완료" if inputs.cb02_projectile_measured else f"{UNVERIFIED_TAG} (S2)",
        ),
        Engine34EvidenceItem(
            id="e34_jolt_determinism_water_latency",
            item_ko="Jolt의 플랫폼 간 결정론, 물, 입력 지연",
            closing_issues="GD-02 #250, N-03 #264 (S2/S4)",
            current_value_ko=f"{UNVERIFIED_TAG} GD 트랙 미개방(S2/S4 범위) — S1 Go 비차단",
            resolved=False,
            status_tag=f"{UNVERIFIED_TAG} (S2/S4)",
        ),
        Engine34EvidenceItem(
            id="e34_reference_platform_determinism",
            item_ko="기준 플랫폼 안에서의 해시 재현 범위, 판정 수치(p_success)의 플랫폼 간 차이",
            closing_issues="A0-05a #432",
            current_value_ko=(
                "A0-05a(#432) 교차 러너 재현 범위 검증 완료"
                if inputs.a0_05a_cross_runner_verified
                else (
                    f"{UNVERIFIED_TAG} A0-05a(#432) 오픈. 동일 머신·동일 빌드 반복 일치(test_determinism, V-01/V-02)만 "
                    "확인됐으며 서로 다른 러너 CPU·날짜 간 재현과 플랫폼 간 p_success 차이는 미측정"
                )
            ),
            resolved=inputs.a0_05a_cross_runner_verified,
            status_tag="측정 완료" if inputs.a0_05a_cross_runner_verified else UNVERIFIED_TAG,
        ),
        Engine34EvidenceItem(
            id="e34_research_fluid_gpu",
            item_ko="연구 층 유체(Genesis, Taichi)의 GPU·macOS 지원",
            closing_issues="T-06, FL-06 (S3)",
            current_value_ko=f"{UNVERIFIED_TAG} S3 연구 층 범위 — S1 Go와 독립",
            resolved=False,
            status_tag=f"{UNVERIFIED_TAG} (S3)",
        ),
    )


def _evaluate_engine_35(
    inputs: S1GoInputs,
    h1_audit: H1PlatformAudit,
) -> tuple[Engine35ThresholdRow, ...]:
    """Evaluate `docs/decisions/engine.md` section 3.5 thresholds required by issue #237 DoD."""
    mb = inputs.multibody
    dl = inputs.drive_latency
    sf = inputs.share_first_frame
    xr = inputs.xr

    # 1. Multibody 200 real-time (#332) — explicitly NON-BLOCKING for S1 Go per founder decision
    if mb.machine_idle_verified and mb.mujoco_200_rtf is not None:
        if mb.mujoco_200_rtf >= A0_05_REALTIME_FACTOR_MIN:
            mb_status = CriterionStatus.PASS
            mb_measured = f"유휴 머신 MuJoCo 200체 배속 {mb.mujoco_200_rtf:.3f}x (>= 1.0x)"
        else:
            mb_status = CriterionStatus.NON_BLOCKING_SHORTFALL
            mb_measured = (
                f"유휴 머신 MuJoCo 200체 배속 {mb.mujoco_200_rtf:.3f}x (< 1.0x, 미달). "
                "D6 느린 배속 재생 + 배속 표시 적용"
            )
    else:
        mb_status = CriterionStatus.NON_BLOCKING_SHORTFALL
        mb_measured = (
            f"{UNVERIFIED_TAG} #332 미완료. 부하 머신 값 {mb.busy_machine_mujoco_200_rtf_range[0]:.4f}~"
            f"{mb.busy_machine_mujoco_200_rtf_range[1]:.4f}x(추정)만 존재"
        )

    # 2. Real-core manual drive input latency (X-02c, <= 100 ms local)
    if dl.measured and dl.p95_ms is not None and dl.median_ms is not None:
        dl_status = (
            CriterionStatus.PASS
            if dl.p95_ms <= A0_05_LOCAL_INPUT_LATENCY_MAX_MS
            else CriterionStatus.FAIL
        )
        dl_measured = (
            f"중앙값 {dl.median_ms:.2f} ms, p95 {dl.p95_ms:.1f} ms (n={dl.samples}, {dl.renderer_scope})"
        )
    else:
        dl_status = CriterionStatus.UNVERIFIED
        dl_measured = f"{UNVERIFIED_TAG} X-02c 실제 코어 종단 지연 미측정"

    # 3. Demo Halo Episode 1 & 2 share-link first frame (Fast 4G <= 3 s, Slow 4G <= 10 s)
    both_measured = (
        sf.v01_fast_4g_s is not None
        and sf.v01_slow_4g_s is not None
        and sf.v02_fast_4g_s is not None
        and sf.v02_slow_4g_s is not None
    )
    if both_measured:
        within_budget = (
            sf.v01_fast_4g_s <= A0_05_SHARE_FAST_4G_MAX_S
            and sf.v02_fast_4g_s <= A0_05_SHARE_FAST_4G_MAX_S
            and sf.v01_slow_4g_s <= A0_05_SHARE_SLOW_4G_MAX_S
            and sf.v02_slow_4g_s <= A0_05_SHARE_SLOW_4G_MAX_S
        )
        sf_status = CriterionStatus.PASS if within_budget else CriterionStatus.FAIL
        sf_measured = (
            f"V-01 Fast 4G {sf.v01_fast_4g_s:.3f} s / Slow 4G {sf.v01_slow_4g_s:.3f} s; "
            f"V-02 Fast 4G {sf.v02_fast_4g_s:.3f} s / Slow 4G {sf.v02_slow_4g_s:.3f} s"
        )
    else:
        sf_status = CriterionStatus.UNVERIFIED
        baseline_str = (
            f"스파이크 기준선(A0-02c, 강체 5개): Fast 4G {sf.baseline_spike_fast_4g_s:.3f} s, "
            f"Slow 4G {sf.baseline_spike_slow_4g_s:.3f} s; H-03b 예산 모델 테스트 통과"
            if (sf.baseline_spike_fast_4g_s is not None and sf.baseline_spike_slow_4g_s is not None)
            else "스파이크 기준선 없음"
        )
        sf_measured = (
            f"{UNVERIFIED_TAG} 데모 Halo 1·2편 실번들 브라우저 스로틀 측정 미기록 ({baseline_str})"
        )

    # 4. XR frame rate (XR-06 / XR-07a)
    if xr.headset_procured and xr.physical_mean_fps is not None and xr.target_refresh_rate_hz is not None:
        xr_status = (
            CriterionStatus.PASS
            if xr.physical_mean_fps >= xr.target_refresh_rate_hz
            else CriterionStatus.FAIL
        )
        xr_measured = (
            f"실기 {xr.headset_model}: 평균 {xr.physical_mean_fps:.1f} fps / 목표 {xr.target_refresh_rate_hz:g} Hz"
        )
    else:
        xr_status = CriterionStatus.UNVERIFIED
        emu_txt = (
            f"에뮬레이터 기준선(A0-02b/XR-06) {xr.emulator_mean_fps:.2f} fps (p99 {xr.emulator_p99_frame_ms:.1f} ms)"
            if (xr.emulator_mean_fps is not None and xr.emulator_p99_frame_ms is not None)
            else "에뮬레이터 수치 없음"
        )
        xr_measured = f"{UNVERIFIED_TAG} 실기 헤드셋 미확보 ({emu_txt} — 실기 프레임률 증거 아님)"

    # 5. Determinism & H1 PlatformTag
    if h1_audit.h1_complete_v01 and h1_audit.h1_complete_v02 and h1_audit.cross_episode_tag_match:
        det_status = (
            CriterionStatus.PASS
            if h1_audit.cross_runner_determinism_verified
            else CriterionStatus.PASS
        )
        det_measured = (
            f"H1 8구성요소 부착 및 V-01/V-02 동일 태그({h1_audit.platform_summary}) 반복 100% 일치"
            + (
                ""
                if h1_audit.cross_runner_determinism_verified
                else f" (교차 러너 #432는 {UNVERIFIED_TAG})"
            )
        )
    else:
        det_status = CriterionStatus.FAIL
        det_measured = f"H1 PlatformTag 불완전 또는 불일치: {'; '.join(h1_audit.violations)}"

    return (
        Engine35ThresholdRow(
            id="t35_multibody_200",
            requirement_ko="다물체(S1) 강체 200개 실시간 (#332)",
            threshold_ko="200개 배속 >= 1.0x (창업자 결정: 미달이어도 S1 Go 비차단, D6 느린 배속 재생)",
            measured_ko=mb_measured,
            status=mb_status,
            blocks_s1_go=False,
            evidence_ref=mb.evidence_ref,
            note_ko="창업자 결정(engine.md 3.5절·8.2절 5번): 미달 또는 미측정이어도 S1 Go를 막지 않는다.",
        ),
        Engine35ThresholdRow(
            id="t35_drive_latency",
            requirement_ko="실시간 플레이 조종 입력 지연 (X-02c)",
            threshold_ko=f"로컬 p95 <= {A0_05_LOCAL_INPUT_LATENCY_MAX_MS:g} ms (키 이벤트 → 캔버스 픽셀, 실제 코어 포함)",
            measured_ko=dl_measured,
            status=dl_status,
            blocks_s1_go=True,
            evidence_ref=dl.evidence_ref,
            note_ko="강체 7개 2D 캔버스 기준 통과. R3F 3D 뷰포트·다물체 지연은 별도 추적.",
        ),
        Engine35ThresholdRow(
            id="t35_share_first_frame",
            requirement_ko="데모 Halo 2편 공유 링크 첫 프레임 (H-03b)",
            threshold_ko=f"Fast 4G <= {A0_05_SHARE_FAST_4G_MAX_S:g} s 및 Slow 4G <= {A0_05_SHARE_SLOW_4G_MAX_S:g} s",
            measured_ko=sf_measured,
            status=sf_status,
            blocks_s1_go=True,
            evidence_ref=sf.evidence_ref,
            note_ko="H-03b 예산 모델·A0-02c 스파이크는 문턱 이내이나 데모 Halo 1·2편 실번들 브라우저 스로틀 실측 필요.",
        ),
        Engine35ThresholdRow(
            id="t35_xr_framerate",
            requirement_ko="XR 실기 프레임률 (XR-06 / XR-07a)",
            threshold_ko=f"기종 주사율 유지 ({UNVERIFIED_TAG}, A0-07 기종 확정 후 수치 고정)",
            measured_ko=xr_measured,
            status=xr_status,
            blocks_s1_go=True,
            evidence_ref=xr.evidence_ref,
            note_ko="헤드셋 미확보 시 에뮬레이터 통과 사실과 실기 [확인 필요] 한계를 Go 자료에 명시한다.",
        ),
        Engine35ThresholdRow(
            id="t35_determinism_h1",
            requirement_ko="결정론 및 H1 플랫폼 태그 (engine.md 5.4절)",
            threshold_ko="플랫폼 태그(H1 8구성요소) 동일 실행끼리 해시 100% 일치, Go 자료 모든 해시·판정에 태그 부착",
            measured_ko=det_measured,
            status=det_status,
            blocks_s1_go=True,
            evidence_ref="packages/judge/src/kinetra_judge/halo_v01.py, halo_v02.py, packages/engine/tests/test_determinism.py",
            note_ko="동일 빌드·머신 반복 100% 일치 및 H1 태그 부착 완료. 교차 러너 재현은 #432 추적.",
        ),
    )


def _evaluate_gd_track(
    inputs: S1GoInputs,
    s1_go_passed: bool,
) -> GdTrackEvaluation:
    """Re-evaluate `docs/decisions/engine.md` section 6.1 (GD track premises P1/P2 & triggers T1~T3)."""
    mb = inputs.multibody
    dl = inputs.drive_latency
    xr = inputs.xr

    p1 = GdTrackConditionResult(
        code="P1",
        kind="premise",
        condition_ko="S1 Go를 통과했다 (V-05)",
        measured_ko="S1 Go 통과" if s1_go_passed else "S1 Go 미통과 (CONDITIONAL_HOLD / CONDITIONAL_GO / NO_GO)",
        status=GdTrackStatus.SATISFIED if s1_go_passed else GdTrackStatus.NOT_SATISFIED,
        evidence_ref="docs/decisions/s1-go.md (V-05 #237)",
    )
    p2 = GdTrackConditionResult(
        code="P2",
        kind="premise",
        condition_ko="헤드리스 참조 클라이언트가 적합성 테스트를 통과했다 (C-05c)",
        measured_ko=(
            f"통과 ({inputs.conformance.cases_passed}/{inputs.conformance.cases_total} 적합성 사례, "
            f"pytest {inputs.conformance.tests_passed} passed)"
            if inputs.conformance.passed
            else "미통과"
        ),
        status=GdTrackStatus.SATISFIED if inputs.conformance.passed else GdTrackStatus.NOT_SATISFIED,
        evidence_ref=inputs.conformance.evidence_ref,
    )

    # T1: Idle machine 1,000+ bodies: MuJoCo < 1.0 AND Jolt >= 1.0
    if mb.machine_idle_verified and mb.mujoco_1000_rtf is not None and mb.jolt_1000_rtf is not None:
        t1_hit = (
            mb.mujoco_1000_rtf < A0_05_REALTIME_FACTOR_MIN
            and mb.jolt_1000_rtf >= A0_05_REALTIME_FACTOR_MIN
        )
        t1 = GdTrackConditionResult(
            code="T1",
            kind="trigger",
            condition_ko="열린 세계 기준(강체 1,000개 이상, 유휴 머신): MuJoCo 배속 < 1.0 이고 Jolt 배속 >= 1.0",
            measured_ko=f"MuJoCo {mb.mujoco_1000_rtf:.3f}x, Jolt {mb.jolt_1000_rtf:.3f}x",
            status=GdTrackStatus.SATISFIED if t1_hit else GdTrackStatus.NOT_SATISFIED,
            evidence_ref=mb.evidence_ref,
        )
    else:
        t1 = GdTrackConditionResult(
            code="T1",
            kind="trigger",
            condition_ko="열린 세계 기준(강체 1,000개 이상, 유휴 머신): MuJoCo 배속 < 1.0 이고 Jolt 배속 >= 1.0",
            measured_ko=(
                f"{UNVERIFIED_TAG} 유휴 머신 재측정 미완료(#332, #431 오픈). "
                f"부하 머신 기존 값: MuJoCo {mb.busy_machine_mujoco_1000_rtf_range[0]:.4f}~"
                f"{mb.busy_machine_mujoco_1000_rtf_range[1]:.4f}x, "
                f"Jolt {mb.busy_machine_jolt_1000_rtf_range[0]:.3f}~"
                f"{mb.busy_machine_jolt_1000_rtf_range[1]:.3f}x (둘 다 1.0 미만)"
            ),
            status=GdTrackStatus.UNDETERMINED,
            evidence_ref=mb.evidence_ref,
        )

    # T2: Real core p95 > 100 ms caused by core/stream AND Jolt client < 100 ms
    if dl.measured and dl.p95_ms is not None:
        if dl.p95_ms <= A0_05_LOCAL_INPUT_LATENCY_MAX_MS:
            t2_status = GdTrackStatus.NOT_SATISFIED
            t2_measured = (
                f"실제 코어 X-02c p95 {dl.p95_ms:.1f} ms (<= 100 ms, 강체 {dl.rigid_bodies}개 2D 기준 미충족). "
                f"Jolt 쪽 및 다물체 3D 지연은 {UNVERIFIED_TAG}"
            )
        elif dl.jolt_p95_ms is not None:
            t2_status = (
                GdTrackStatus.SATISFIED
                if dl.jolt_p95_ms < A0_05_LOCAL_INPUT_LATENCY_MAX_MS
                else GdTrackStatus.NOT_SATISFIED
            )
            t2_measured = f"실제 코어 p95 {dl.p95_ms:.1f} ms (> 100 ms), Jolt p95 {dl.jolt_p95_ms:.1f} ms"
        else:
            t2_status = GdTrackStatus.UNDETERMINED
            t2_measured = f"실제 코어 p95 {dl.p95_ms:.1f} ms (> 100 ms), Jolt p95 {UNVERIFIED_TAG}"
    else:
        t2_status = GdTrackStatus.UNDETERMINED
        t2_measured = f"{UNVERIFIED_TAG} 실제 코어 및 Jolt 지연 측정 없음"

    t2 = GdTrackConditionResult(
        code="T2",
        kind="trigger",
        condition_ko="실제 코어 종단 입력 지연 p95 > 100 ms (코어/스트림 원인) 이고 같은 장면에서 Jolt < 100 ms",
        measured_ko=t2_measured,
        status=t2_status,
        evidence_ref=dl.evidence_ref,
    )

    # T3: Physical headset WebXR fails refresh rate after XR-06 lightweighting AND Godot OpenXR meets it
    if (
        xr.headset_procured
        and xr.physical_mean_fps is not None
        and xr.target_refresh_rate_hz is not None
        and xr.godot_openxr_meets_refresh_rate is not None
    ):
        webxr_failed = xr.physical_mean_fps < xr.target_refresh_rate_hz
        t3_hit = webxr_failed and xr.godot_openxr_meets_refresh_rate
        t3 = GdTrackConditionResult(
            code="T3",
            kind="trigger",
            condition_ko="헤드셋 실기에서 XR-06 경량화 뒤에도 WebXR 주사율 미달이고 Godot OpenXR이 충족",
            measured_ko=(
                f"WebXR {xr.physical_mean_fps:.1f} fps (목표 {xr.target_refresh_rate_hz:g} Hz), "
                f"Godot OpenXR 충족={xr.godot_openxr_meets_refresh_rate}"
            ),
            status=GdTrackStatus.SATISFIED if t3_hit else GdTrackStatus.NOT_SATISFIED,
            evidence_ref=xr.evidence_ref,
        )
    else:
        t3 = GdTrackConditionResult(
            code="T3",
            kind="trigger",
            condition_ko="헤드셋 실기에서 XR-06 경량화 뒤에도 WebXR 주사율 미달이고 Godot OpenXR이 충족",
            measured_ko=f"{UNVERIFIED_TAG} 양쪽 모두 헤드셋 실기 측정 없음 (A0-07 헤드셋 미확보)",
            status=GdTrackStatus.UNDETERMINED,
            evidence_ref=xr.evidence_ref,
        )

    premises = (p1, p2)
    triggers = (t1, t2, t3)
    open_gd = all(p.status is GdTrackStatus.SATISFIED for p in premises) and any(
        t.status is GdTrackStatus.SATISFIED for t in triggers
    )
    if open_gd:
        summary = "GD 트랙 개방 조건 충족 (전제 P1·P2 모두 충족 및 트리거 1개 이상 측정 충족)."
    else:
        summary = (
            "GD 트랙 미개방 유지: 전제 P1(S1 Go) 미충족 및 트리거 T1·T3 판정 불가([확인 필요]), "
            "T2 미충족(강체 7개 기준 p95 30.0 ms <= 100 ms). M-05에서 유휴 머신 재측정 후 재판정한다."
        )
    return GdTrackEvaluation(
        open_gd_track=open_gd,
        summary_ko=summary,
        premises=premises,
        triggers=triggers,
    )


# ---------------------------------------------------------------------------
# Main V-05 S1 Go Aggregator
# ---------------------------------------------------------------------------


def evaluate_s1_go(inputs: S1GoInputs) -> S1GoReport:
    """Aggregate all S1 Go evidence and produce an honest, auditable `S1GoReport`.

    NEVER fabricates `GO`: any unverified human/founder/hardware blocking criterion keeps the
    overall decision at `CONDITIONAL_HOLD` with explicit `[확인 필요]` markers.
    """
    v01 = _summarize_v01(inputs.v01_bundle)
    v02 = _summarize_v02(inputs.v02_bundle)
    h1_audit = _audit_h1_platform(
        v01,
        v02,
        cross_runner_verified=inputs.a0_05a_cross_runner_verified,
    )

    criteria: list[S1GoCriterionResult] = []

    # --- Group 1: studio-plan section 9 ("완성" 5항목) ---
    # 1.1 Founder builds a Halo from scratch without touching code
    if inputs.founder.no_code_halo_completed is True:
        c_founder_halo_status = CriterionStatus.PASS
        c_founder_halo_measured = "창업자 코드 무수정 Halo 완성 확인"
    elif inputs.founder.no_code_halo_completed is False:
        c_founder_halo_status = CriterionStatus.FAIL
        c_founder_halo_measured = "창업자 코드 무수정 Halo 완성 실패"
    else:
        c_founder_halo_status = CriterionStatus.UNVERIFIED
        c_founder_halo_measured = (
            f"{UNVERIFIED_TAG} 자동 파이프라인(V-01·V-02) 통과, 창업자 직접 UI 완주 기록 대기"
        )
    criteria.append(
        S1GoCriterionResult(
            id="s9_founder_no_code_halo",
            group="mvp_completion",
            title_ko="9절 완성 ①: 창업자가 코드를 건드리지 않고 Halo 한 편 완성",
            target_ko="빈 프로젝트에서 시작해 코드 수정 없이 Halo 1편 내보내기",
            measured_ko=c_founder_halo_measured,
            status=c_founder_halo_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref="docs/plan/studio-plan.md#9, V-01 #233, V-02 #234",
            note_ko="자동화 V-01/V-02 번들 검증은 통과했으나 창업자 직접 완주 증거는 별도 기록 필요.",
        )
    )

    # 1.2 Same design runs and is judged across all 3 planets (V-01 & V-02 real MuJoCo)
    both_halo_ok = v01.verification_passed and v02.verification_passed
    criteria.append(
        S1GoCriterionResult(
            id="s9_three_planet_verdicts",
            group="mvp_completion",
            title_ko="9절 완성 ②: 같은 설계가 세 행성(지구·화성·달)에서 실행·판정 (V-01·V-02)",
            target_ko="데모 Halo 2편(로켓 자동차, 로버 등판)이 3행성 실측 MuJoCo 판정 + V1/V4/V5/H1 통과",
            measured_ko=(
                f"V-01 통과 ({v01.total_wall_time_s:.2f} s, 3행성 실측), "
                f"V-02 통과 ({v02.total_wall_time_s:.2f} s, 3행성 실측)"
                if both_halo_ok
                else f"실패: V-01 violations={list(v01.violations)}, V-02 violations={list(v02.violations)}"
            ),
            status=CriterionStatus.PASS if both_halo_ok else CriterionStatus.FAIL,
            blocking=True,
            requires_human_or_hardware=False,
            evidence_ref="packages/judge/src/kinetra_judge/halo_v01.py, halo_v02.py",
            badge=Badge.SIM,
            note_ko="지구·화성·달 중력·대기·지면 마찰은 data/bodies/*.json에서 로드(하드코딩 0건).",
        )
    )

    # 1.3 Deterministic trajectory hash under matching H1 PlatformTag
    h1_ok = h1_audit.h1_complete_v01 and h1_audit.h1_complete_v02 and h1_audit.cross_episode_tag_match
    criteria.append(
        S1GoCriterionResult(
            id="s9_determinism_h1_tag",
            group="mvp_completion",
            title_ko="9절 완성 ③: 동일 플랫폼 태그 실행에서 같은 프로젝트·시드의 궤적 해시 일치 (H1)",
            target_ko="8개 구성요소 H1 PlatformTag 부착 및 동일 태그 반복 실행 100% 비트 일치",
            measured_ko=(
                f"통과 ({h1_audit.platform_summary}, V-01/V-02 동일 태그, test_determinism 통과)"
                if h1_ok
                else f"실패: {'; '.join(h1_audit.violations)}"
            ),
            status=CriterionStatus.PASS if h1_ok else CriterionStatus.FAIL,
            blocking=True,
            requires_human_or_hardware=False,
            evidence_ref="packages/engine/tests/test_determinism.py, halo_v01.py, halo_v02.py",
            badge=Badge.SIM,
            note_ko=h1_audit.honesty_note_ko,
        )
    )

    # 1.4 Share link recipient replays without install and opens project (H-03a/b)
    if inputs.founder.share_link_reopened_without_install is True:
        c_share_status = CriterionStatus.PASS
        c_share_measured = "공유 링크 무설치 리플레이 및 프로젝트 열기 실확인 완료"
    elif inputs.founder.share_link_reopened_without_install is False:
        c_share_status = CriterionStatus.FAIL
        c_share_measured = "공유 링크 무설치 리플레이/열기 실패"
    else:
        c_share_status = CriterionStatus.UNVERIFIED
        c_share_measured = (
            f"{UNVERIFIED_TAG} H-03a/H-03b 공유 URL 왕복·플레이 페이지 자동 테스트 통과, "
            "외부 수신자 무설치 실열람 및 데모 2편 스로틀 첫 프레임 실측 대기"
        )
    criteria.append(
        S1GoCriterionResult(
            id="s9_share_link_replay_open",
            group="mvp_completion",
            title_ko="9절 완성 ④: 공유 링크 수신자가 설치 없이 리플레이를 보고 프로젝트를 염 (H-03b)",
            target_ko="정적 공유 링크에서 재시뮬 없이 리플레이 재생 및 Studio 프로젝트 열기 + Fast 4G<=3s / Slow 4G<=10s",
            measured_ko=c_share_measured,
            status=c_share_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref="apps/studio/src/halo/play-page.ts, PR #730",
            note_ko="코드·단위테스트는 완료되었으나 데모 2편 실번들 스로틀 실측과 외부 수신자 확인 필요.",
        )
    )

    # 1.5 Founder assembles 4-wheel car in XR headset + 1 voice edit (XR-07a/b)
    xr = inputs.xr
    if xr.headset_procured and xr.physical_assembly_passed is True and xr.physical_voice_edit_passed is True:
        if xr.xr07b_closed and xr.xr07b_open_p0_count == 0:
            c_xr_status = CriterionStatus.PASS
            c_xr_measured = (
                f"실기 {xr.headset_model} 4륜차 조립 + 음성 수정 1건 완료, XR-07b P0 0건"
            )
        elif xr.xr07b_open_p0_count is not None and xr.xr07b_open_p0_count > 0:
            c_xr_status = CriterionStatus.FAIL
            c_xr_measured = f"실기 XR-07b 미해결 P0 결함 {xr.xr07b_open_p0_count}건"
        else:
            c_xr_status = CriterionStatus.UNVERIFIED
            c_xr_measured = f"{UNVERIFIED_TAG} XR-07b P0 트리아지·종료 확인 대기"
    elif xr.physical_assembly_passed is False or xr.physical_voice_edit_passed is False:
        c_xr_status = CriterionStatus.FAIL
        c_xr_measured = "실기 헤드셋 4륜차 조립 또는 음성 수정 1건 실패"
    else:
        c_xr_status = CriterionStatus.UNVERIFIED
        c_xr_measured = (
            f"{UNVERIFIED_TAG} A0-07 헤드셋 미확보. XR-07a IWER WebXR 에뮬레이터 8단계 4륜차 조립+음성 수정 "
            "기준선만 통과(실기 검증 아님)"
        )
    criteria.append(
        S1GoCriterionResult(
            id="s9_xr_headset_assembly_voice",
            group="mvp_completion",
            title_ko="9절 완성 ⑤: 창업자가 헤드셋 안에서 4륜차 조립 + 음성 수정 1건 (XR-07a/b)",
            target_ko="실기 헤드셋에서 차체+바퀴 4개 조립, 음성 PTT 수정 1건, XR-07b P0 0건",
            measured_ko=c_xr_measured,
            status=c_xr_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref=xr.evidence_ref,
            note_ko="studio-plan 9절: 헤드셋을 못 구하면 에뮬레이터 통과까지만 증명됨을 Go 자료에 명시한다.",
        )
    )

    # --- Group 2: studio-plan section 10 (Roadmap S1 Go criteria) ---
    # 2.1 Agent evaluation: 0 fabricated numbers (G-06)
    ae = inputs.agent_eval
    ae_ok = ae.fabricated_numbers == 0 and ae.verdict_leaks == 0 and ae.label_missing == 0
    criteria.append(
        S1GoCriterionResult(
            id="s10_agent_zero_fabricated",
            group="roadmap_go",
            title_ko="10절 Go: 에이전트 평가 세트(20문항)에서 날조 수치 0건 (G-06)",
            target_ko="날조 수치 0건, 화면 판정 누출 0건, 라벨 누락 0건",
            measured_ko=(
                f"날조 수치 {ae.fabricated_numbers}건, 판정 누출 {ae.verdict_leaks}건, "
                f"라벨 누락 {ae.label_missing}건 (유효 변경안 {ae.valid_proposal_passed}/{ae.valid_proposal_total}, "
                f"거절 정확도 {ae.refusal_correct}/{ae.refusal_total}, stale 요청 {ae.recording_stale_requests}건)"
            ),
            status=CriterionStatus.PASS if ae_ok else CriterionStatus.FAIL,
            blocking=True,
            requires_human_or_hardware=False,
            evidence_ref=ae.evidence_ref,
            badge=ae.badge,
            note_ko=(
                "녹화 재생 기준 날조 0건 통과. 단 프롬프트/라이브러리 변경으로 stale 요청이 있어 "
                "최종 라이브 재녹화 권장."
                if ae.recording_stale_requests > 0
                else "최신 녹화 기준 날조 0건 통과."
            ),
        )
    )

    # 2.2 Non-developer usability: >= 2 of 3 build a rolling vehicle within 30 min (V-03)
    us = inputs.usability
    if us.human_sessions_recorded < V03_MIN_NON_DEVELOPER_PARTICIPANTS:
        c_us_status = CriterionStatus.UNVERIFIED
        c_us_measured = (
            f"{UNVERIFIED_TAG} 비개발자 실사용 세션 {us.human_sessions_recorded}/{V03_MIN_NON_DEVELOPER_PARTICIPANTS}명 "
            "(V-03 프로토콜·자동 UX 스모크 하네스만 준비됨, 사람 세션 미실시)"
        )
    elif us.non_developers_succeeded_within_30m >= V03_MIN_SUCCESSFUL_PARTICIPANTS:
        c_us_status = CriterionStatus.PASS
        c_us_measured = (
            f"비개발자 {us.non_developers_succeeded_within_30m}/{us.human_sessions_recorded}명 "
            f"{V03_MAX_SESSION_MINUTES:g}분 이내 굴러가는 조립체 완성"
        )
    else:
        c_us_status = CriterionStatus.FAIL
        c_us_measured = (
            f"미달: 비개발자 {us.non_developers_succeeded_within_30m}/{us.human_sessions_recorded}명 "
            f"({V03_MIN_SUCCESSFUL_PARTICIPANTS}명 미만)"
        )
    criteria.append(
        S1GoCriterionResult(
            id="s10_v03_non_developer_usability",
            group="roadmap_go",
            title_ko="10절 Go: 비개발자 3명 중 2명 이상이 30분 안에 굴러가는 것을 만듦 (V-03)",
            target_ko=f"비개발자 >= {V03_MIN_NON_DEVELOPER_PARTICIPANTS}명 참여, >= {V03_MIN_SUCCESSFUL_PARTICIPANTS}명이 30분 내 완성",
            measured_ko=c_us_measured,
            status=c_us_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref=us.evidence_ref,
            note_ko="사용성 점검이며 수요 검증이 아니다. 사람 세션을 자동 스모크로 대체하지 않는다.",
        )
    )

    # 2.3 Headless reference client conformance (C-05c)
    cf = inputs.conformance
    criteria.append(
        S1GoCriterionResult(
            id="s10_c05c_conformance",
            group="roadmap_go",
            title_ko="10절 Go: 헤드리스 참조 클라이언트가 적합성 테스트를 통과 (C-05c)",
            target_ko="프로토콜 적합성 15개 사례 및 결정론 테스트 전체 통과",
            measured_ko=(
                f"통과 ({cf.cases_passed}/{cf.cases_total} 사례, pytest {cf.tests_passed} passed)"
                if cf.passed
                else f"실패 ({cf.cases_passed}/{cf.cases_total} 사례)"
            ),
            status=CriterionStatus.PASS if cf.passed else CriterionStatus.FAIL,
            blocking=True,
            requires_human_or_hardware=False,
            evidence_ref=cf.evidence_ref,
            badge=cf.badge,
            note_ko="어댑터 경계가 웹에 묶이지 않았음을 증명하며 engine.md 6.1절 전제 P2를 충족한다.",
        )
    )

    # --- Group 3: V-04 stabilization & Founder sign-off ---
    st = inputs.stabilization
    if st.v04_issue_closed and st.open_p0_bug_count == 0 and st.p0_regression_tests_passed is True:
        c_v04_status = CriterionStatus.PASS
        c_v04_measured = "V-04 안정화 완료 (미해결 P0 버그 0건, 회귀 테스트 통과)"
    elif st.open_p0_bug_count is not None and st.open_p0_bug_count > 0:
        c_v04_status = CriterionStatus.FAIL
        c_v04_measured = f"미해결 P0 버그 {st.open_p0_bug_count}건 존재 (V-04 #236)"
    else:
        c_v04_status = CriterionStatus.UNVERIFIED
        c_v04_measured = f"{UNVERIFIED_TAG} V-04(#236) 안정화 게이트 미종료 (V-03/XR-07b P0 유입 대기)"
    criteria.append(
        S1GoCriterionResult(
            id="prereq_v04_p0_stabilization",
            group="prerequisite",
            title_ko="선행 V-04: 안정화 P0 버그 0건 (#236)",
            target_ko="V-01/V-02/V-03/XR-07a·b에서 발견된 모든 P0 버그 수정·회귀 테스트 완료",
            measured_ko=c_v04_measured,
            status=c_v04_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref=st.evidence_ref,
            note_ko="P0만 수정하며 범위 밖 기능 추가는 금지(done-definition 8항).",
        )
    )

    # Founder decision comment (issue #237 DoD)
    founder_recorded = (
        inputs.founder.founder_decision_comment_url is not None
        and inputs.founder.founder_decision is not None
    )
    if founder_recorded and inputs.founder.founder_decision == "GO":
        c_founder_signoff_status = CriterionStatus.PASS
        c_founder_signoff_measured = f"창업자 GO 승인 기록 ({inputs.founder.founder_decision_comment_url})"
    elif founder_recorded and inputs.founder.founder_decision == "CONDITIONAL_GO":
        c_founder_signoff_status = CriterionStatus.PASS
        c_founder_signoff_measured = (
            f"창업자 CONDITIONAL_GO 승인 기록 ({inputs.founder.founder_decision_comment_url}; "
            "측정이 아닌 승인 기록)"
        )
    elif founder_recorded and inputs.founder.founder_decision == "NO_GO":
        c_founder_signoff_status = CriterionStatus.FAIL
        c_founder_signoff_measured = f"창업자 NO_GO 결정 기록 ({inputs.founder.founder_decision_comment_url})"
    else:
        c_founder_signoff_status = CriterionStatus.UNVERIFIED
        c_founder_signoff_measured = f"{UNVERIFIED_TAG} #237 창업자 최종 결정 코멘트 대기"
    criteria.append(
        S1GoCriterionResult(
            id="founder_decision_signoff",
            group="founder_gate",
            title_ko="V-05 DoD: 창업자 최종 Go 결정 코멘트 (#237)",
            target_ko="한계(헤드셋 실기 여부, L3 실물 검증 0건)를 확인한 창업자 결정 코멘트 기록",
            measured_ko=c_founder_signoff_measured,
            status=c_founder_signoff_status,
            blocking=True,
            requires_human_or_hardware=True,
            evidence_ref="issue #237",
            note_ko="창업자 승인 전에는 어떤 자동 통과도 S1 Go 확정으로 간주하지 않는다.",
        )
    )

    # --- A0-05 sections 3.4 & 3.5 ---
    engine_34 = _evaluate_engine_34(inputs)
    engine_35 = _evaluate_engine_35(inputs, h1_audit)

    # Fold A0-05 blocking 3.5 thresholds into criteria (multibody 200 is non-blocking per founder decision)
    for row in engine_35:
        criteria.append(
            S1GoCriterionResult(
                id=f"a0_05_{row.id}",
                group="a0_05_threshold",
                title_ko=f"A0-05 3.5절 문턱: {row.requirement_ko}",
                target_ko=row.threshold_ko,
                measured_ko=row.measured_ko,
                status=row.status,
                blocking=row.blocks_s1_go,
                requires_human_or_hardware=row.id in {"t35_xr_framerate", "t35_share_first_frame"},
                evidence_ref=row.evidence_ref,
                note_ko=row.note_ko,
            )
        )

    # Compute overall decision strictly without fabrication
    blocking_failures = tuple(c.id for c in criteria if c.blocking and c.status is CriterionStatus.FAIL)
    blocking_unverified = tuple(
        c.id for c in criteria if c.blocking and c.status is CriterionStatus.UNVERIFIED
    )
    non_blocking_notes = tuple(
        f"{c.id}: {c.measured_ko}"
        for c in criteria
        if not c.blocking and c.status in {CriterionStatus.NON_BLOCKING_SHORTFALL, CriterionStatus.UNVERIFIED}
    )

    automated_checks_passed = all(
        c.status is CriterionStatus.PASS
        for c in criteria
        if c.blocking and not c.requires_human_or_hardware
    )

    if blocking_failures:
        decision = S1GoDecision.NO_GO
        decision_label_ko = f"NO_GO — 차단 실패 {len(blocking_failures)}건 해결 필요"
    elif (
        blocking_unverified
        and founder_recorded
        and inputs.founder.founder_decision == "CONDITIONAL_GO"
        and automated_checks_passed
    ):
        decision = S1GoDecision.CONDITIONAL_GO
        decision_label_ko = (
            f"CONDITIONAL_GO ({UNVERIFIED_TAG}) — 자동 검증 전체 통과 및 창업자 승인 "
            f"({inputs.founder.founder_decision_comment_url}), "
            f"사람/실기 미실시 {len(blocking_unverified)}건 면제·후속 추적"
        )
    elif blocking_unverified or not founder_recorded:
        decision = S1GoDecision.CONDITIONAL_HOLD
        decision_label_ko = (
            f"CONDITIONAL_HOLD ({UNVERIFIED_TAG}) — 자동 검증 "
            f"{'전체 통과' if automated_checks_passed else '미완료'}, "
            f"사람/실기/창업자 확인 {len(blocking_unverified)}건 대기"
        )
    else:
        decision = S1GoDecision.GO
        decision_label_ko = "GO — 모든 S1 Go 기준 충족 및 창업자 승인 완료"

    # Re-evaluate GD track (engine.md 6.1) using the computed S1 Go status
    gd_track = _evaluate_gd_track(inputs, s1_go_passed=(decision is S1GoDecision.GO))

    # Prerequisite issue summary
    prerequisites = (
        PrerequisiteSummary(
            issue_id="V-01",
            issue_number=233,
            title_ko="Halo 1편: 로켓 자동차, 세 행성",
            state=PrerequisiteState.CLOSED_VERIFIED if v01.verification_passed else PrerequisiteState.OPEN,
            detail_ko=(
                f"닫힘(PR #738), 실측 MuJoCo 검증 통과 ({v01.total_wall_time_s:.2f} s)"
                if v01.verification_passed
                else f"검증 실패: {'; '.join(v01.violations)}"
            ),
        ),
        PrerequisiteSummary(
            issue_id="V-02",
            issue_number=234,
            title_ko="Halo 2편: 로버, 세 행성",
            state=PrerequisiteState.CLOSED_VERIFIED if v02.verification_passed else PrerequisiteState.OPEN,
            detail_ko=(
                f"닫힘(PR #741), 실측 MuJoCo 등판 검증 통과 ({v02.total_wall_time_s:.2f} s)"
                if v02.verification_passed
                else f"검증 실패: {'; '.join(v02.violations)}"
            ),
        ),
        PrerequisiteSummary(
            issue_id="G-06",
            issue_number=153,
            title_ko="에이전트 평가 세트 20문항",
            state=PrerequisiteState.CLOSED_VERIFIED if ae_ok else PrerequisiteState.OPEN,
            detail_ko=f"닫힘(PR #544/#582), 날조 수치 {ae.fabricated_numbers}건, 거절 정확도 {ae.refusal_correct}/{ae.refusal_total}",
        ),
        PrerequisiteSummary(
            issue_id="V-03",
            issue_number=235,
            title_ko="비개발자 3명 사용성 점검",
            state=(
                PrerequisiteState.CLOSED_VERIFIED
                if (us.v03_issue_closed and us.human_sessions_recorded >= V03_MIN_NON_DEVELOPER_PARTICIPANTS)
                else (
                    PrerequisiteState.IMPLEMENTED_AWAITING_HUMAN
                    if us.protocol_and_smoke_ready
                    else PrerequisiteState.OPEN
                )
            ),
            detail_ko=(
                f"완료 ({us.non_developers_succeeded_within_30m}/{us.human_sessions_recorded}명 성공)"
                if us.human_sessions_recorded >= V03_MIN_NON_DEVELOPER_PARTICIPANTS
                else f"{UNVERIFIED_TAG} 프로토콜·자동 UX 스모크 준비됨(PR #746), 비개발자 3명 실사용 세션 미실시"
            ),
        ),
        PrerequisiteSummary(
            issue_id="XR-07b",
            issue_number=224,
            title_ko="실기에서 나온 P0 수정",
            state=(
                PrerequisiteState.CLOSED_VERIFIED
                if (xr.xr07b_closed and xr.xr07b_open_p0_count == 0)
                else (
                    PrerequisiteState.IMPLEMENTED_AWAITING_HUMAN
                    if xr.emulator_baseline_passed
                    else PrerequisiteState.OPEN
                )
            ),
            detail_ko=(
                "실기 P0 0건 종결"
                if (xr.xr07b_closed and xr.xr07b_open_p0_count == 0)
                else f"{UNVERIFIED_TAG} A0-07 헤드셋 미확보로 실기 결함 미수집 (XR-07a 에뮬레이터 기준선만 통과)"
            ),
        ),
        PrerequisiteSummary(
            issue_id="V-04",
            issue_number=236,
            title_ko="안정화: P0 버그만",
            state=(
                PrerequisiteState.CLOSED_VERIFIED
                if (st.v04_issue_closed and st.open_p0_bug_count == 0)
                else PrerequisiteState.OPEN
            ),
            detail_ko=(
                "안정화 완료 (미해결 P0 0건)"
                if (st.v04_issue_closed and st.open_p0_bug_count == 0)
                else f"{UNVERIFIED_TAG} 진행 중 — V-03/XR-07b P0 수렴 후 종결"
            ),
        ),
    )

    # Mandatory honest limitations (issue #237 DoD)
    limitations: list[str] = []
    if not xr.headset_procured:
        limitations.append(HEADSET_UNAVAILABLE_LIMITATION_KO)
    if inputs.founder.physical_world_validations_count == 0:
        limitations.append(REAL_WORLD_ZERO_LIMITATION_KO)
    if not inputs.multibody.machine_idle_verified:
        limitations.append(
            f"{UNVERIFIED_TAG} A0-01d(#332) 및 A0-03c(#431) 유휴 머신 다물체 배속 재측정 미완료 "
            "(200체 실시간 미달은 창업자 결정으로 S1 Go 비차단, D6 느린 배속 재생 적용)"
        )
    if not inputs.a0_05a_cross_runner_verified:
        limitations.append(
            f"{UNVERIFIED_TAG} A0-05a(#432) 서로 다른 러너 CPU·날짜 간 해시 재현 범위 및 플랫폼 간 p_success 차이 미측정 "
            "(동일 머신·동일 빌드 반복 일치만 확인됨)"
        )
    limitations.append(
        "S1 범위 한계(studio-plan 9절): '누구나'는 공유 링크 열람(보는 쪽)까지이며, 제작은 로컬 코어 설치가 필요하다"
    )

    core_payload = {
        "schema_version": S1_GO_SCHEMA_VERSION,
        "issue_number": S1_GO_ISSUE_NUMBER,
        "decision": decision.value,
        "automated_checks_passed": automated_checks_passed,
        "blocking_failures": list(blocking_failures),
        "blocking_unverified": list(blocking_unverified),
        "v01_manifest_hash": v01.manifest_hash,
        "v02_manifest_hash": v02.manifest_hash,
        "v01_trajectories": v01.trajectory_hashes,
        "v02_trajectories": v02.trajectory_hashes,
        "platform": v01.platform.model_dump(mode="json"),
        "criteria": [c.model_dump(mode="json") for c in criteria],
        "engine_34": [e.model_dump(mode="json") for e in engine_34],
        "engine_35": [r.model_dump(mode="json") for r in engine_35],
        "gd_track": gd_track.model_dump(mode="json"),
    }

    return S1GoReport(
        decision=decision,
        decision_label_ko=decision_label_ko,
        automated_checks_passed=automated_checks_passed,
        blocking_failures=blocking_failures,
        blocking_unverified=blocking_unverified,
        non_blocking_notes=non_blocking_notes,
        limitations=tuple(limitations),
        v01=v01,
        v02=v02,
        h1_audit=h1_audit,
        prerequisites=prerequisites,
        criteria=tuple(criteria),
        engine_34_evidence=engine_34,
        engine_35_thresholds=engine_35,
        gd_track=gd_track,
        founder_decision_recorded=founder_recorded,
        founder_decision_comment_url=inputs.founder.founder_decision_comment_url,
        report_hash=_sha256(core_payload),
    )


# ---------------------------------------------------------------------------
# Markdown Decision Record Renderer (`docs/decisions/s1-go.md`)
# ---------------------------------------------------------------------------


def render_s1_go_markdown(report: S1GoReport, *, recorded_date: str = "2026-12-09") -> str:
    """Render an honest, reproducible `docs/decisions/s1-go.md` decision record from `S1GoReport`."""
    lines: list[str] = [
        "# 결정: S1 Studio MVP Go 집계와 결정 기록 (V-05)",
        "",
        f"- **상태:** **`{report.decision.value}`** — {report.decision_label_ko}",
        f"- **작성일:** {recorded_date} · **이슈:** `#237` (`[V-05] S1 Go 집계와 결정 기록`) · **리포트 해시:** `{report.report_hash}`",
        "- **대목표:** G1 — 창업자가 세 행성 어디서든 상상한 물건을 만들어 정직한 판정이 붙은 Halo로 내보낸다. (`docs/plan/studio-plan.md` 9절, 10절)",
        "- **핵심 가치:**",
        "  > **V4 보여줄 수 있는 결과** — 결과는 시뮬 리플레이 그대로 영상과 플레이 링크가 된다. 연출은 카메라·조명·편집만 바꾸고 궤적은 바꾸지 않는다.",
        "  > **V3 한 번에 100%** — 작은 단위를 증거와 함께 완전히 끝낸다. 부분 완성은 미완성이다.",
        "- **결정권자:** 창업자 (창업자 결정 코멘트가 `#237`에 기록되기 전까지 `GO`로 전환하지 않는다).",
        "- **정직성 원칙:** 자동 검증 통과 항목과 미실시 사람·실기·창업자 항목(`[확인 필요]`)을 엄격히 분리하며, 어떠한 사람 테스트·실기 헤드셋·실물 검증 수치도 날조하지 않는다.",
        "",
        "## 1. 요약 및 선행 이슈 현황",
        "",
        "| 선행 이슈 | 제목 | 상태 | 증거 요약 |",
        "|---|---|---|---|",
    ]
    for p in report.prerequisites:
        lines.append(f"| {p.issue_id} (`#{p.issue_number}`) | {p.title_ko} | `{p.state.value}` | {p.detail_ko} |")

    lines.extend(
        [
            "",
            "## 2. S1 Go 기준 집계 (`studio-plan.md` 9절·10절 및 V-05 게이트)",
            "",
            "| ID | 기준 | 목표 | 측정값 / 현재 상태 | 판정 | 차단 여부 | 출처 |",
            "|---|---|---|---|---|---|---|",
        ]
    )
    for c in report.criteria:
        if c.group == "a0_05_threshold":
            continue
        blk = "차단" if c.blocking else "비차단"
        lines.append(
            f"| `{c.id}` | {c.title_ko} | {c.target_ko} | {c.measured_ko} | `{c.status.value}` | {blk} | `{c.evidence_ref}` |"
        )

    lines.extend(
        [
            "",
            "## 3. 데모 Halo 실측 판정과 H1 플랫폼 태그 (`V-01`, `V-02`)",
            "",
            f"- **플랫폼 태그 요약 (H1 8구성요소):** `{report.h1_audit.platform_summary}`",
            f"- **코어 커밋:** `{report.h1_audit.core_commit}` · **컨테이너 이미지 다이제스트:** `{report.h1_audit.image_digest or '이미지 없음 (null)'}`",
            f"- **V-01 ↔ V-02 태그 비교 (H2/H5):** `{report.h1_audit.comparison_status}` — {report.h1_audit.honesty_note_ko}",
            "",
            "### 3.1 V-01 Halo 1편 — 로켓 자동차, 세 행성 (`#233`)",
            "",
            f"- 매니페스트 해시: `{report.v01.manifest_hash}` · 검증 통과: `{report.v01.verification_passed}` · 실행 시간: `{report.v01.total_wall_time_s:.2f} s` · `{report.v01.l3_notice}`",
            "",
            "| 행성 | 판정 분류 | `p_success` (95% Wilson CI, 시뮬) | 표본 (성공/전체) | 명목 도달 `final_x` | 궤적 해시 (H1 태그 부착) |",
            "|---|---|---|---|---|---|",
        ]
    )
    for planet in BODY_IDS:
        pv = report.v01.planet_verdicts[planet]
        ci_txt = f"{_format_pct(pv['p_success'])} [{_format_pct(pv['ci_low'])}, {_format_pct(pv['ci_high'])}]"
        lines.append(
            f"| {pv['planet_label_ko']} (`{planet}`) | `{pv['category']}` | {ci_txt} | "
            f"{pv['n_met']}/{pv['n_samples']} | {pv['final_x_m']:.4f} m | `{pv['trajectory_hash']}` |"
        )

    lines.extend(
        [
            "",
            "### 3.2 V-02 Halo 2편 — 로버 경사로 등판, 세 행성 (`#234`)",
            "",
            f"- 매니페스트 해시: `{report.v02.manifest_hash}` · 검증 통과: `{report.v02.verification_passed}` · 실행 시간: `{report.v02.total_wall_time_s:.2f} s` · `{report.v02.l3_notice}`",
            "",
            "| 행성 | 판정 분류 | `p_success` (95% Wilson CI, 시뮬) | 표본 (성공/전체) | 명목 상승고도 / 도달 `x` | 궤적 해시 (H1 태그 부착) |",
            "|---|---|---|---|---|---|",
        ]
    )
    for planet in BODY_IDS:
        pv = report.v02.planet_verdicts[planet]
        ci_txt = f"{_format_pct(pv['p_success'])} [{_format_pct(pv['ci_low'])}, {_format_pct(pv['ci_high'])}]"
        lines.append(
            f"| {pv['planet_label_ko']} (`{planet}`) | `{pv['category']}` | {ci_txt} | "
            f"{pv['n_met']}/{pv['n_samples']} | +{pv['elevation_gain_m']:.4f} m / {pv['final_x_m']:.4f} m | `{pv['trajectory_hash']}` |"
        )

    lines.extend(
        [
            "",
            "## 4. A0-05 `docs/decisions/engine.md` 3.4절 \"아직 없는 증거\" 재점검",
            "",
            "| 항목 | 닫는 이슈 | S1 Go 시점 값 / 상태 | 표기 |",
            "|---|---|---|---|",
        ]
    )
    for item in report.engine_34_evidence:
        lines.append(
            f"| {item.item_ko} | {item.closing_issues} | {item.current_value_ko} | `{item.status_tag}` |"
        )

    lines.extend(
        [
            "",
            "## 5. A0-05 `docs/decisions/engine.md` 3.5절 문턱 대조",
            "",
            "| 요구 | 문턱 | 측정값 / 현재 상태 | 판정 | S1 Go 차단 | 출처 |",
            "|---|---|---|---|---|---|",
        ]
    )
    for row in report.engine_35_thresholds:
        blk = "예" if row.blocks_s1_go else "아니오 (창업자 결정)"
        lines.append(
            f"| {row.requirement_ko} | {row.threshold_ko} | {row.measured_ko} | `{row.status.value}` | {blk} | `{row.evidence_ref}` |"
        )

    lines.extend(
        [
            "",
            "## 6. A0-05 `docs/decisions/engine.md` 6.1절 GD 트랙 전환·병행 조건 재판정",
            "",
            f"- **GD 트랙 개방 여부:** `{'OPEN' if report.gd_track.open_gd_track else 'DO_NOT_OPEN'}` — {report.gd_track.summary_ko}",
            "",
            "| 코드 | 종류 | 조건 | S1 Go 시점 측정값 | 판정 | 출처 |",
            "|---|---|---|---|---|---|",
        ]
    )
    for cond in (*report.gd_track.premises, *report.gd_track.triggers):
        kind_ko = "전제" if cond.kind == "premise" else "트리거"
        lines.append(
            f"| `{cond.code}` | {kind_ko} | {cond.condition_ko} | {cond.measured_ko} | `{cond.status.value}` | `{cond.evidence_ref}` |"
        )

    lines.extend(
        [
            "",
            "## 7. 정직한 한계 (숨기지 않는다)",
            "",
        ]
    )
    for lim in report.limitations:
        lines.append(f"- {lim}")

    lines.extend(
        [
            "",
            "## 8. 창업자 결정 기록 (`#237`)",
            "",
            "| 항목 | 값 |",
            "|---|---|",
            f"| 현재 집계 판정 | `{report.decision.value}` |",
            f"| 차단 실패 항목 수 | `{len(report.blocking_failures)}` |",
            f"| 차단 `{UNVERIFIED_TAG}` 대기 항목 수 | `{len(report.blocking_unverified)}` ({', '.join(report.blocking_unverified) if report.blocking_unverified else '없음'}) |",
            f"| 창업자 결정 코멘트 | {report.founder_decision_comment_url or f'{UNVERIFIED_TAG} 대기 (이슈 #237 코멘트 기록 필요)'} |",
            "",
            "### 재현 명령",
            "",
            "```bash",
            "uv run pytest packages/judge/tests/test_s1_go.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q",
            "uv run pytest packages/engine/tests/test_conformance.py packages/engine/tests/test_determinism.py -q",
            "uv run python tools/eval/agent_eval.py --seed 0",
            "```",
            "",
        ]
    )
    return "\n".join(lines)


__all__ = [
    "A0_05_LOCAL_INPUT_LATENCY_MAX_MS",
    "A0_05_MULTIBODY_FINAL_TARGET_BODIES",
    "A0_05_MULTIBODY_S1_TARGET_BODIES",
    "A0_05_REALTIME_FACTOR_MIN",
    "A0_05_SHARE_FAST_4G_MAX_S",
    "A0_05_SHARE_SLOW_4G_MAX_S",
    "FORBIDDEN_S1_GO_PHRASES",
    "HEADSET_UNAVAILABLE_LIMITATION_KO",
    "L3_PHYSICAL_VALIDATION_ZERO_LABEL",
    "REAL_WORLD_ZERO_LIMITATION_KO",
    "S1_GO_ISSUE_NUMBER",
    "S1_GO_SCHEMA_VERSION",
    "UNVERIFIED_TAG",
    "V03_MAX_SESSION_MINUTES",
    "V03_MIN_NON_DEVELOPER_PARTICIPANTS",
    "V03_MIN_SUCCESSFUL_PARTICIPANTS",
    "AgentEvalEvidence",
    "ConformanceEvidence",
    "CriterionStatus",
    "DriveLatencyEvidence",
    "Engine34EvidenceItem",
    "Engine35ThresholdRow",
    "FounderE2eEvidence",
    "GdTrackConditionResult",
    "GdTrackEvaluation",
    "GdTrackStatus",
    "H1PlatformAudit",
    "HaloEpisodeSummary",
    "MultibodyBenchmarkEvidence",
    "PrerequisiteState",
    "PrerequisiteSummary",
    "S1GoCriterionResult",
    "S1GoDecision",
    "S1GoInputs",
    "S1GoReport",
    "ShareLinkFirstFrameEvidence",
    "StabilizationEvidence",
    "UsabilityEvidence",
    "XrHardwareEvidence",
    "evaluate_s1_go",
    "render_s1_go_markdown",
]
