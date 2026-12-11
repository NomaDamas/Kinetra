"""Tests for V-05 S1 Go Criteria Aggregator & Decision Record (issue #237).

Run with:
    uv run pytest packages/judge/tests/test_s1_go.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

from pathlib import Path

import pytest
from kinetra_core import BODY_IDS
from kinetra_engine.parts import PartCache
from pydantic import ValidationError

from kinetra_judge.halo_v01 import (
    DEFAULT_V01_DURATION_S,
    DEFAULT_V01_SEED,
    PLATFORM_TAG_H1_COMPONENTS,
    V01RocketCarHaloBundle,
    build_v01_rocket_car_halo,
)
from kinetra_judge.halo_v02 import (
    DEFAULT_V02_DURATION_S,
    DEFAULT_V02_SEED,
    V02RoverHaloBundle,
    build_v02_rover_halo,
)
from kinetra_judge.s1_go import (
    FORBIDDEN_S1_GO_PHRASES,
    HEADSET_UNAVAILABLE_LIMITATION_KO,
    REAL_WORLD_ZERO_LIMITATION_KO,
    UNVERIFIED_TAG,
    AgentEvalEvidence,
    ConformanceEvidence,
    CriterionStatus,
    DriveLatencyEvidence,
    FounderE2eEvidence,
    GdTrackStatus,
    MultibodyBenchmarkEvidence,
    PrerequisiteState,
    S1GoDecision,
    S1GoInputs,
    ShareLinkFirstFrameEvidence,
    StabilizationEvidence,
    UsabilityEvidence,
    XrHardwareEvidence,
    evaluate_s1_go,
    render_s1_go_markdown,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
DECISION_DOC_PATH = REPO_ROOT / "docs" / "decisions" / "s1-go.md"


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def v01_bundle(shared_cache: PartCache) -> V01RocketCarHaloBundle:
    return build_v01_rocket_car_halo(
        seed=DEFAULT_V01_SEED,
        n_samples=4,
        duration_s=DEFAULT_V01_DURATION_S,
        cache=shared_cache,
    )


@pytest.fixture(scope="module")
def v02_bundle(shared_cache: PartCache) -> V02RoverHaloBundle:
    return build_v02_rover_halo(
        seed=DEFAULT_V02_SEED,
        n_samples=4,
        duration_s=DEFAULT_V02_DURATION_S,
        cache=shared_cache,
    )


def _all_human_and_hardware_verified_inputs(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
) -> S1GoInputs:
    """Synthetic fully-verified evidence set used ONLY to test GO transition logic."""
    return S1GoInputs(
        v01_bundle=v01_bundle,
        v02_bundle=v02_bundle,
        agent_eval=AgentEvalEvidence(fabricated_numbers=0, verdict_leaks=0, label_missing=0),
        conformance=ConformanceEvidence(passed=True, cases_passed=15, cases_total=15, tests_passed=63),
        multibody=MultibodyBenchmarkEvidence(
            mujoco_200_rtf=0.45,  # Shortfall (< 1.0) MUST NOT block S1 Go per founder decision
            mujoco_1000_rtf=0.12,
            jolt_1000_rtf=0.80,
            machine_idle_verified=True,
            a0_01d_issue_closed=True,
            a0_03c_issue_closed=True,
        ),
        drive_latency=DriveLatencyEvidence(measured=True, median_ms=21.55, p95_ms=30.0, max_ms=30.3),
        share_first_frame=ShareLinkFirstFrameEvidence(
            v01_fast_4g_s=1.2,
            v01_slow_4g_s=4.1,
            v02_fast_4g_s=1.4,
            v02_slow_4g_s=4.8,
        ),
        xr=XrHardwareEvidence(
            headset_procured=True,
            headset_model="Meta Quest 3",
            target_refresh_rate_hz=90.0,
            emulator_baseline_passed=True,
            physical_assembly_passed=True,
            physical_voice_edit_passed=True,
            physical_mean_fps=90.0,
            physical_p99_frame_ms=11.0,
            godot_openxr_meets_refresh_rate=True,
            xr07b_open_p0_count=0,
            xr07b_closed=True,
        ),
        usability=UsabilityEvidence(
            protocol_and_smoke_ready=True,
            human_sessions_recorded=3,
            non_developers_succeeded_within_30m=2,
            open_usability_p0_count=0,
            v03_issue_closed=True,
        ),
        stabilization=StabilizationEvidence(
            v04_issue_closed=True,
            open_p0_bug_count=0,
            p0_regression_tests_passed=True,
        ),
        founder=FounderE2eEvidence(
            no_code_halo_completed=True,
            share_link_reopened_without_install=True,
            founder_decision_comment_url="https://github.com/NomaDamas/Kinetra/issues/237#issuecomment-1",
            founder_decision="GO",
            physical_world_validations_count=0,
        ),
    )


def test_default_s1_go_returns_conditional_hold_and_never_fabricates_go(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """Real V-01/V-02 bundles pass automated checks, but missing human/headset/founder evidence yields CONDITIONAL_HOLD."""
    report = evaluate_s1_go(S1GoInputs(v01_bundle=v01_bundle, v02_bundle=v02_bundle))

    assert report.decision is S1GoDecision.CONDITIONAL_HOLD
    assert report.automated_checks_passed is True
    assert report.blocking_failures == ()
    assert len(report.blocking_unverified) >= 6
    assert "s10_v03_non_developer_usability" in report.blocking_unverified
    assert "s9_xr_headset_assembly_voice" in report.blocking_unverified
    assert "prereq_v04_p0_stabilization" in report.blocking_unverified
    assert "founder_decision_signoff" in report.blocking_unverified
    assert report.founder_decision_recorded is False
    assert UNVERIFIED_TAG in report.decision_label_ko

    # Real MuJoCo V-01 & V-02 verdicts & H1 8-component PlatformTag compliance
    assert report.v01.verification_passed is True
    assert report.v02.verification_passed is True
    assert report.v01.h1_platform_tag_complete is True
    assert report.v02.h1_platform_tag_complete is True
    assert report.h1_audit.cross_episode_tag_match is True
    assert report.h1_audit.comparison_status == "MATCH"
    dumped_platform = report.v01.platform.model_dump(mode="json")
    for component in PLATFORM_TAG_H1_COMPONENTS:
        assert component in dumped_platform
    assert tuple(report.v01.trajectory_hashes.keys()) == BODY_IDS
    assert tuple(report.v02.trajectory_hashes.keys()) == BODY_IDS

    # Mandatory honest limitations
    assert HEADSET_UNAVAILABLE_LIMITATION_KO in report.limitations
    assert REAL_WORLD_ZERO_LIMITATION_KO in report.limitations

    # Prerequisite statuses reflect real repo state
    prereq_by_id = {p.issue_id: p for p in report.prerequisites}
    assert prereq_by_id["V-01"].state is PrerequisiteState.CLOSED_VERIFIED
    assert prereq_by_id["V-02"].state is PrerequisiteState.CLOSED_VERIFIED
    assert prereq_by_id["G-06"].state is PrerequisiteState.CLOSED_VERIFIED
    assert prereq_by_id["V-03"].state is PrerequisiteState.IMPLEMENTED_AWAITING_HUMAN
    assert prereq_by_id["XR-07b"].state is PrerequisiteState.IMPLEMENTED_AWAITING_HUMAN
    assert prereq_by_id["V-04"].state is PrerequisiteState.OPEN

    # A0-05 3.4 missing evidence, 3.5 thresholds, and 6.1 GD track
    assert len(report.engine_34_evidence) == 12
    assert any(UNVERIFIED_TAG in item.current_value_ko for item in report.engine_34_evidence)

    t35 = {r.id: r for r in report.engine_35_thresholds}
    assert t35["t35_multibody_200"].blocks_s1_go is False
    assert t35["t35_multibody_200"].status is CriterionStatus.NON_BLOCKING_SHORTFALL
    assert t35["t35_drive_latency"].status is CriterionStatus.PASS
    assert t35["t35_share_first_frame"].status is CriterionStatus.UNVERIFIED
    assert t35["t35_xr_framerate"].status is CriterionStatus.UNVERIFIED
    assert t35["t35_determinism_h1"].status is CriterionStatus.PASS

    assert report.gd_track.open_gd_track is False
    gd_by_code = {c.code: c for c in (*report.gd_track.premises, *report.gd_track.triggers)}
    assert gd_by_code["P1"].status is GdTrackStatus.NOT_SATISFIED
    assert gd_by_code["P2"].status is GdTrackStatus.SATISFIED
    assert gd_by_code["T1"].status is GdTrackStatus.UNDETERMINED
    assert gd_by_code["T2"].status is GdTrackStatus.NOT_SATISFIED
    assert gd_by_code["T3"].status is GdTrackStatus.UNDETERMINED


def test_go_only_when_every_blocking_human_hardware_and_founder_criterion_passes(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """GO is achieved ONLY when every blocking criterion passes, even if multibody 200 RTF is < 1.0 (founder decision)."""
    inputs = _all_human_and_hardware_verified_inputs(v01_bundle, v02_bundle)
    report = evaluate_s1_go(inputs)

    assert report.decision is S1GoDecision.GO
    assert report.automated_checks_passed is True
    assert report.blocking_failures == ()
    assert report.blocking_unverified == ()
    assert report.founder_decision_recorded is True

    # Founder decision: multibody 200 shortfall does NOT block GO
    t35 = {r.id: r for r in report.engine_35_thresholds}
    assert t35["t35_multibody_200"].status is CriterionStatus.NON_BLOCKING_SHORTFALL
    assert t35["t35_multibody_200"].blocks_s1_go is False
    assert len(report.non_blocking_notes) == 1

    # GD track still stays closed because T1 (Jolt 0.80 < 1.0), T2 (30ms <= 100ms), T3 (WebXR 90 >= 90) are NOT_SATISFIED
    assert report.gd_track.open_gd_track is False
    gd_by_code = {c.code: c for c in (*report.gd_track.premises, *report.gd_track.triggers)}
    assert gd_by_code["P1"].status is GdTrackStatus.SATISFIED
    assert gd_by_code["P2"].status is GdTrackStatus.SATISFIED
    assert gd_by_code["T1"].status is GdTrackStatus.NOT_SATISFIED
    assert gd_by_code["T2"].status is GdTrackStatus.NOT_SATISFIED
    assert gd_by_code["T3"].status is GdTrackStatus.NOT_SATISFIED


def test_gd_track_opens_only_when_both_premises_and_one_trigger_are_measured_true(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """engine.md 6.1: P1 + P2 satisfied AND T1 (MuJoCo < 1.0 and Jolt >= 1.0 idle) opens GD track."""
    base = _all_human_and_hardware_verified_inputs(v01_bundle, v02_bundle)
    updated = base.model_copy(
        update={
            "multibody": MultibodyBenchmarkEvidence(
                mujoco_200_rtf=0.45,
                mujoco_1000_rtf=0.15,
                jolt_1000_rtf=1.25,
                machine_idle_verified=True,
                a0_01d_issue_closed=True,
                a0_03c_issue_closed=True,
            )
        }
    )
    report = evaluate_s1_go(updated)
    assert report.decision is S1GoDecision.GO
    assert report.gd_track.open_gd_track is True
    t1 = next(c for c in report.gd_track.triggers if c.code == "T1")
    assert t1.status is GdTrackStatus.SATISFIED


def test_blocking_failures_trigger_no_go(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """Fabricated agent numbers, open V-04 P0 bugs, usability < 2/3, or latency > 100 ms trigger NO_GO."""
    bad_agent = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            agent_eval=AgentEvalEvidence(fabricated_numbers=1),
        )
    )
    assert bad_agent.decision is S1GoDecision.NO_GO
    assert "s10_agent_zero_fabricated" in bad_agent.blocking_failures

    bad_usability = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            usability=UsabilityEvidence(
                human_sessions_recorded=3,
                non_developers_succeeded_within_30m=1,
            ),
        )
    )
    assert bad_usability.decision is S1GoDecision.NO_GO
    assert "s10_v03_non_developer_usability" in bad_usability.blocking_failures

    bad_v04 = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            stabilization=StabilizationEvidence(open_p0_bug_count=2),
        )
    )
    assert bad_v04.decision is S1GoDecision.NO_GO
    assert "prereq_v04_p0_stabilization" in bad_v04.blocking_failures

    bad_latency = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            drive_latency=DriveLatencyEvidence(measured=True, median_ms=80.0, p95_ms=115.0, max_ms=130.0),
        )
    )
    assert bad_latency.decision is S1GoDecision.NO_GO
    assert "a0_05_t35_drive_latency" in bad_latency.blocking_failures


def test_xr_hardware_model_rejects_fabricated_physical_claims_without_headset():
    """V1/V3 guard: physical FPS or assembly pass cannot be recorded when headset_procured is False."""
    with pytest.raises(ValidationError, match="headset_procured=False"):
        XrHardwareEvidence(headset_procured=False, physical_mean_fps=90.0)
    with pytest.raises(ValidationError, match="headset_procured=False"):
        XrHardwareEvidence(headset_procured=False, physical_assembly_passed=True)
    with pytest.raises(ValidationError, match="기록된 실사용 세션 수"):
        UsabilityEvidence(human_sessions_recorded=1, non_developers_succeeded_within_30m=2)


def test_h1_cross_episode_platform_tag_mismatch_flagged_not_comparable(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """H2/H5 rule: differing H1 PlatformTag between V-01 and V-02 yields NOT_COMPARABLE and NO_GO."""
    alt_platform = v02_bundle.platform.model_copy(
        update={"core_build": v02_bundle.platform.core_build.model_copy(update={"commit": "0" * 40})}
    )
    alt_planets = {}
    for planet, res in v02_bundle.planets.items():
        alt_traj = res.nominal_preview.trajectory.model_copy(update={"platform": alt_platform})
        alt_preview = res.nominal_preview.model_copy(update={"trajectory": alt_traj})
        alt_verdict = res.verdict.model_copy(update={"platform": alt_platform})
        alt_asym = res.asymmetry.model_copy(update={"verdict": alt_verdict, "platform": alt_platform})
        alt_share_payload = res.share_payload.model_copy(
            update={"trajectory": alt_traj, "verdict": alt_verdict}
        )
        alt_planets[planet] = res.model_copy(
            update={
                "nominal_preview": alt_preview,
                "verdict": alt_verdict,
                "asymmetry": alt_asym,
                "share_payload": alt_share_payload,
            }
        )
    alt_manifest = v02_bundle.manifest.model_copy(update={"platform": alt_platform})
    alt_v02 = v02_bundle.model_copy(
        update={"platform": alt_platform, "planets": alt_planets, "manifest": alt_manifest}
    )
    report = evaluate_s1_go(S1GoInputs(v01_bundle=v01_bundle, v02_bundle=alt_v02))

    assert report.h1_audit.cross_episode_tag_match is False
    assert report.h1_audit.comparison_status == "NOT_COMPARABLE"
    assert report.decision is S1GoDecision.NO_GO
    assert "s9_determinism_h1_tag" in report.blocking_failures


def test_founder_conditional_go_approval_transitions_without_fabricating_unverified_items(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """Founder CONDITIONAL_GO approval yields CONDITIONAL_GO while preserving unverified human/hardware items and P1=NOT_SATISFIED."""
    report = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            founder=FounderE2eEvidence(
                founder_decision_comment_url="창업자 승인(채팅, 2026-12-11)",
                founder_decision="CONDITIONAL_GO",
                physical_world_validations_count=0,
            ),
        )
    )
    assert report.decision is S1GoDecision.CONDITIONAL_GO
    assert report.automated_checks_passed is True
    assert report.blocking_failures == ()
    assert report.founder_decision_recorded is True
    assert "founder_decision_signoff" not in report.blocking_unverified
    assert "s10_v03_non_developer_usability" in report.blocking_unverified
    assert "s9_xr_headset_assembly_voice" in report.blocking_unverified
    assert UNVERIFIED_TAG in report.decision_label_ko
    # CONDITIONAL_GO does not fabricate full GO or unlock GD track premise P1
    assert report.gd_track.open_gd_track is False
    p1 = next(c for c in report.gd_track.premises if c.code == "P1")
    assert p1.status is GdTrackStatus.NOT_SATISFIED


def test_rendered_markdown_and_committed_decision_doc_are_honest_and_complete(
    v01_bundle: V01RocketCarHaloBundle,
    v02_bundle: V02RoverHaloBundle,
):
    """Rendered markdown and committed `docs/decisions/s1-go.md` include all DoD sections and zero forbidden claims."""
    hold_report = evaluate_s1_go(S1GoInputs(v01_bundle=v01_bundle, v02_bundle=v02_bundle))
    rendered_hold = render_s1_go_markdown(hold_report, recorded_date="2026-12-09")

    cond_go_report = evaluate_s1_go(
        S1GoInputs(
            v01_bundle=v01_bundle,
            v02_bundle=v02_bundle,
            founder=FounderE2eEvidence(
                founder_decision_comment_url="창업자 승인(채팅, 2026-12-11)",
                founder_decision="CONDITIONAL_GO",
                physical_world_validations_count=0,
            ),
        )
    )
    rendered_cond_go = render_s1_go_markdown(cond_go_report, recorded_date="2026-12-11")

    assert DECISION_DOC_PATH.is_file(), "docs/decisions/s1-go.md must exist"
    committed = DECISION_DOC_PATH.read_text(encoding="utf-8")

    assert "CONDITIONAL_HOLD" in rendered_hold
    assert "CONDITIONAL_GO" in rendered_cond_go
    assert "CONDITIONAL_GO" in committed
    assert "창업자 승인(채팅, 2026-12-11)" in committed
    assert "미실시(창업자 면제, [확인 필요])" in committed

    for doc_name, text in (
        ("rendered_hold", rendered_hold),
        ("rendered_cond_go", rendered_cond_go),
        ("committed", committed),
    ):
        assert UNVERIFIED_TAG in text, doc_name
        assert "실물 검증 0건" in text, doc_name
        assert "헤드셋 실기 미확보" in text, doc_name
        assert "3.4절" in text, doc_name
        assert "3.5절" in text, doc_name
        assert "6.1절" in text, doc_name
        assert "P1" in text and "P2" in text and "T1" in text and "T2" in text and "T3" in text, doc_name
        assert "sha256:" in text, doc_name
        assert "V4 보여줄 수 있는 결과" in text, doc_name
        assert "V3 한 번에 100%" in text, doc_name
        for forbidden in FORBIDDEN_S1_GO_PHRASES:
            assert forbidden not in text, f"{doc_name} contains forbidden phrase {forbidden!r}"
