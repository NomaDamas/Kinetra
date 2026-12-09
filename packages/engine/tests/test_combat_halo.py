"""CB-07c (#331): Combat Halo display, non-removable game-physics disclaimer, and export guard tests.

    uv run pytest packages/engine/tests/test_combat_halo.py -q

Safety line (`docs/plan/studio-plan.md` §15.3): Game-level kinetic/ramming/structural-break
combat ONLY. No explosives, no propellant chemistry, no warheads/fuzes, no real weapon guidance.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

import mujoco
import pytest
from pydantic import ValidationError

from kinetra_core import (
    BADGE_LABEL_KO,
    Assumption,
    Badge,
    BodyPose,
    Confidence,
    Frame,
    PlatformTag,
    Project,
    Quantity,
    Quaternion,
    Source,
    TrajectoryEvidence,
    UniformDistribution,
    WorldPosition,
    check_placement,
)
from kinetra_engine.pvp.halo import (
    COMBAT_HALO_DISCLAIMER,
    COMBAT_HALO_DISCLAIMER_LOCK_REASON,
    COMBAT_HALO_L3_EMPTY_LABEL,
    COMBAT_HALO_SEGMENT_IDS,
    CaptionRole,
    CombatHaloCaptionLine,
    CombatHaloError,
    CombatHaloExportBundle,
    CombatHaloExportError,
    CombatHaloRenderConfig,
    CombatHaloRenderer,
    CombatVerdictDisplayMode,
    HitMarkerKind,
    HitMarkerSeverity,
    MandatoryCombatDisclaimerError,
    V5BadgeOverlay,
    audit_combat_halo_package,
    build_duel_replay_timeline,
    build_verdict_display,
    validate_combat_halo_export,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PlayerSlot,
    PvpBreakEvent,
    PvpContactSummary,
    PvpMatchConfig,
    PvpMatchResult,
    PvpPlayerStats,
    PvpTerminationReason,
    PvpWinner,
    SpawnTransform,
    aggregate_pvp_series,
)
from kinetra_engine.pvp.session import PvpArenaSession
from kinetra_engine.pvp.verdict import (
    COMBAT_ADVANTAGE_NONE_LABEL,
    COMBAT_ADVANTAGE_P1_LABEL,
    COMBAT_VERDICT_UNDETERMINED_LABEL,
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatAdvantage,
    ControlMode,
    aggregate_combat_verdict,
    single_match_verdict_notice,
)
from kinetra_engine.run.platform_tag import platform_tag

SRC = {"ref": "CB-07c combat Halo test fixture: value chosen by test", "locator": "test_combat_halo.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
FLIP_X = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}
SHA_A = "sha256:" + "a" * 64
SHA_B = "sha256:" + "b" * 64
SHA_T = "sha256:" + "c" * 64
SHA_R = "sha256:" + "d" * 64


def _host_platform() -> PlatformTag:
    model = mujoco.MjModel.from_xml_string("<mujoco><worldbody/></mujoco>")
    return platform_tag(model)


def _make_match_result(
    *,
    match_id: str = "duel-001",
    planet: str = "earth",
    seed: int = 42,
    winner: PvpWinner = PvpWinner.P1,
    termination: PvpTerminationReason = PvpTerminationReason.BREAK_THRESHOLD_REACHED,
    p1_broken: int = 0,
    p2_broken: int = 2,
    p1_initial: int = 2,
    p2_initial: int = 2,
    breaks: tuple[PvpBreakEvent, ...] | None = None,
    first_contact_tick: int | None = 120,
    contact_ticks: int = 18,
    last_tick: int = 300,
    timestep_s: float = 0.002,
) -> PvpMatchResult:
    plat = _host_platform()
    failed = termination is PvpTerminationReason.SIMULATION_FAILED
    if breaks is None and not failed:
        breaks = (
            PvpBreakEvent(
                tick=210,
                sim_time_s=0.42,
                victim=PlayerSlot.P2,
                attacker=PlayerSlot.P1,
                joint_id="bumper_weld",
                arena_joint_id="p2__bumper_weld",
                child_body="p2__bumper",
                load_n=185.0,
                threshold_n=100.0,
                recent_opponent_contact=True,
            ),
            PvpBreakEvent(
                tick=last_tick,
                sim_time_s=round(last_tick * timestep_s, 6),
                victim=PlayerSlot.P2,
                attacker=PlayerSlot.P1,
                joint_id="chassis_core",
                arena_joint_id="p2__chassis_core",
                child_body="p2__core",
                load_n=260.0,
                threshold_n=120.0,
                recent_opponent_contact=True,
            ),
        )
    elif breaks is None:
        breaks = ()

    return PvpMatchResult(
        match_id=match_id,
        planet=planet,  # type: ignore[arg-type]
        seed=seed,
        timestep_s=timestep_s,
        last_tick=last_tick,
        duration_simulated_s=round(last_tick * timestep_s, 6),
        termination=termination,
        winner=PvpWinner.UNDETERMINED if failed else winner,
        p1=PvpPlayerStats(
            player=PlayerSlot.P1,
            project_hash=SHA_A,
            spawn=SpawnTransform(dx=-2.0, dy=0.0, yaw_rad=0.0),
            initial_breakable_joints=p1_initial,
            broken_joints=p1_broken,
            intact_breakable_joints=p1_initial - p1_broken,
            breaks_inflicted=p2_broken,
            control_count=4,
        ),
        p2=PvpPlayerStats(
            player=PlayerSlot.P2,
            project_hash=SHA_B,
            spawn=SpawnTransform(dx=2.0, dy=0.0, yaw_rad=math.pi),
            initial_breakable_joints=p2_initial,
            broken_joints=p2_broken,
            intact_breakable_joints=p2_initial - p2_broken,
            breaks_inflicted=p1_broken,
            control_count=4,
        ),
        breaks=breaks,
        controls=(),
        contacts=PvpContactSummary(
            first_contact_tick=first_contact_tick,
            contact_ticks=contact_ticks,
            contact_pairs=(("p1__ram", "p2__bumper"),) if first_contact_tick is not None else (),
        ),
        spawn_clearance_m=1.5,
        platform=plat,
        trajectory=None if failed else TrajectoryEvidence(hash=SHA_T, platform=plat),
        replay_hash=SHA_R,
        labels=(PLAY_PHYSICS_LABEL, GAME_PHYSICS_SAFETY_LABEL),
    )


def _bp(body_id: str, x: float, y: float, z: float) -> BodyPose:
    return BodyPose(
        body=body_id,
        position=WorldPosition(x=x, y=y, z=z),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
    )


def _sample_frames() -> tuple[Frame, ...]:
    return (
        Frame(
            type="frame",
            run_id="duel-001",
            tick=120,
            sim_time_s=0.24,
            poses=(_bp("p1__ram", 0.0, 0.0, 0.2), _bp("p2__bumper", 0.3, 0.0, 0.2)),
        ),
        Frame(
            type="frame",
            run_id="duel-001",
            tick=210,
            sim_time_s=0.42,
            poses=(_bp("p1__ram", 0.1, 0.0, 0.2), _bp("p2__bumper", 0.55, 0.05, 0.25)),
        ),
        Frame(
            type="frame",
            run_id="duel-001",
            tick=300,
            sim_time_s=0.60,
            poses=(_bp("p1__ram", 0.2, 0.0, 0.2), _bp("p2__core", 0.9, -0.1, 0.35)),
        ),
    )


def _sample_assumptions() -> tuple[Assumption, ...]:
    src_declared = Source(
        ref="CB-07c test declared armor break assumption",
        locator="test_combat_halo.py",
        declared_by="test-user",
    )
    src_default = Source(
        ref="CB-07c test default drag assumption",
        locator="test_combat_halo.py",
    )
    return (
        Assumption(
            key="armor_break_n",
            label="장갑 파단 임계",
            value=Quantity(value=120.0, unit="N", badge=Badge.DECLARED, source=src_declared),
            distribution=UniformDistribution(
                kind="uniform", low=100.0, high=140.0, badge=Badge.DECLARED, source=src_declared
            ),
            confidence=Confidence.LOW,
        ),
        Assumption(
            key="drag_coeff",
            label="집중 항력 계수",
            value=Quantity(value=0.47, unit="1", badge=Badge.DEFAULT, source=src_default),
            distribution=UniformDistribution(
                kind="uniform", low=0.4, high=0.55, badge=Badge.DEFAULT, source=src_default
            ),
            confidence=Confidence.MED,
        ),
    )


# --- DoD 1: Disclaimer automatically in captions & end card, non-disableable ---------------------------------


def test_match_caption_disclaimer_auto_inserted_and_non_disableable() -> None:
    """CB-07c DoD 1: Every combat Halo caption segment and end card auto-includes the locked disclaimer."""
    match = _make_match_result()
    renderer = CombatHaloRenderer()
    pkg = renderer.render(match, frames=_sample_frames(), assumptions=_sample_assumptions())

    assert pkg.disclaimer == "게임 물리입니다. 실제 무기의 성능이 아닙니다"
    assert pkg.disclaimer == COMBAT_HALO_DISCLAIMER
    assert pkg.disclaimer_locked is True
    assert pkg.disclaimer_disableable is False

    # Present in all 4 segments, SRT, WebVTT, and End Card
    assert len(pkg.cues) == len(COMBAT_HALO_SEGMENT_IDS)
    for cue in pkg.cues:
        assert COMBAT_HALO_DISCLAIMER in cue.text
        disclaimer_lines = [l for l in cue.lines if l.role is CaptionRole.SAFETY_DISCLAIMER]
        assert len(disclaimer_lines) == 1
        assert disclaimer_lines[0].text == COMBAT_HALO_DISCLAIMER
        assert disclaimer_lines[0].locked is True
        assert disclaimer_lines[0].disableable is False
        assert disclaimer_lines[0].lock_reason == COMBAT_HALO_DISCLAIMER_LOCK_REASON

    assert COMBAT_HALO_DISCLAIMER in pkg.srt_subtitles
    assert COMBAT_HALO_DISCLAIMER in pkg.vtt_subtitles
    assert pkg.end_card.disclaimer == COMBAT_HALO_DISCLAIMER
    assert COMBAT_HALO_DISCLAIMER in pkg.end_card.lines
    assert pkg.end_card.disclaimer_locked is True
    assert pkg.end_card.disclaimer_disableable is False
    assert pkg.audit.valid is True
    assert pkg.audit.has_disclaimer_in_captions is True
    assert pkg.audit.has_disclaimer_in_all_segments is True
    assert pkg.audit.has_disclaimer_in_end_card is True
    assert pkg.audit.disclaimer_non_disableable is True


def test_match_caption_cannot_disable_disclaimer_via_api_or_config() -> None:
    """CB-07c DoD 1: Turning off the safety disclaimer is impossible via config, caption toggle, or model."""
    match = _make_match_result()
    renderer = CombatHaloRenderer()
    pkg = renderer.render(match)

    # Direct toggle refusal
    with pytest.raises(MandatoryCombatDisclaimerError):
        renderer.set_disclaimer_enabled(False)

    # Every SAFETY_DISCLAIMER caption line refuses disable
    for cue in pkg.cues:
        for line in cue.lines:
            if line.role is CaptionRole.SAFETY_DISCLAIMER:
                with pytest.raises(MandatoryCombatDisclaimerError):
                    renderer.assert_can_disable_caption(pkg, line.line_id)

    # Config forbids unknown disable flags (extra="forbid")
    with pytest.raises(ValidationError):
        CombatHaloRenderConfig(disable_disclaimer=True)  # type: ignore[call-arg]

    # CaptionLine model rejects unlocked/disableable SAFETY_DISCLAIMER
    with pytest.raises(ValidationError):
        CombatHaloCaptionLine(
            line_id="bad-safety",
            role=CaptionRole.SAFETY_DISCLAIMER,
            text=COMBAT_HALO_DISCLAIMER,
            locked=False,
            disableable=True,
            lock_reason=COMBAT_HALO_DISCLAIMER_LOCK_REASON,
        )

    # Editable question title line CAN be checked without raising
    renderer.assert_can_disable_caption(pkg, "caption-question-title")


# --- DoD 2: Shared play page carries exact disclaimer --------------------------------------------------------


def test_match_caption_shared_play_page_carries_non_removable_disclaimer() -> None:
    """CB-07c DoD 2: Shared combat play page banner and HTML embed the exact locked disclaimer."""
    match = _make_match_result()
    cfg = CombatHaloRenderConfig(
        title="차량 대결 리플레이",
        share_url="https://play.kinetra.app/play?b=v1z.example",
    )
    pkg = CombatHaloRenderer(cfg).render(match)

    assert pkg.play_page.disclaimer == COMBAT_HALO_DISCLAIMER
    assert pkg.play_page.disclaimer_locked is True
    assert pkg.play_page.disclaimer_disableable is False
    assert pkg.play_page.banner.disclaimer == COMBAT_HALO_DISCLAIMER
    assert pkg.play_page.banner.locked is True
    assert pkg.play_page.banner.disableable is False
    assert COMBAT_HALO_DISCLAIMER in pkg.play_page.html_fragment
    assert 'data-locked="true"' in pkg.play_page.html_fragment
    assert 'data-disableable="false"' in pkg.play_page.html_fragment
    assert pkg.play_page.share_url == "https://play.kinetra.app/play?b=v1z.example"
    assert pkg.audit.has_disclaimer_in_play_page is True


# --- DoD 3: Missing disclaimer fails combat Halo export ------------------------------------------------------


def test_match_caption_export_succeeds_for_valid_combat_halo() -> None:
    """Valid combat Halo passes the export gate and emits verified SRT, VTT, end card, and play page."""
    match = _make_match_result()
    renderer = CombatHaloRenderer()
    pkg = renderer.render(match, frames=_sample_frames(), assumptions=_sample_assumptions())

    bundle = renderer.export(pkg)
    assert isinstance(bundle, CombatHaloExportBundle)
    assert bundle.disclaimer == COMBAT_HALO_DISCLAIMER
    assert bundle.disclaimer_verified is True
    assert COMBAT_HALO_DISCLAIMER in bundle.caption_srt
    assert COMBAT_HALO_DISCLAIMER in bundle.caption_vtt
    assert COMBAT_HALO_DISCLAIMER in bundle.end_card_lines
    assert COMBAT_HALO_DISCLAIMER in bundle.play_page_html
    assert bundle.manifest["disclaimer"] == COMBAT_HALO_DISCLAIMER
    assert bundle.manifest["disclaimer_disableable"] is False


@pytest.mark.parametrize(
    "tamper_kind",
    [
        "strip_top_disclaimer",
        "strip_cue_disclaimer",
        "strip_single_segment_disclaimer",
        "strip_srt_disclaimer",
        "strip_vtt_disclaimer",
        "strip_end_card_disclaimer",
        "strip_play_page_banner",
        "strip_play_page_html",
        "mark_disableable",
        "inject_forbidden_phrase",
    ],
)
def test_match_caption_export_fails_when_disclaimer_missing_or_tampered(tamper_kind: str) -> None:
    """CB-07c DoD 3: Any combat Halo missing the mandatory disclaimer fails export with CombatHaloExportError."""
    match = _make_match_result()
    renderer = CombatHaloRenderer()
    pkg = renderer.render(match)
    raw = pkg.model_dump(mode="json")

    if tamper_kind == "strip_top_disclaimer":
        raw["disclaimer"] = ""
    elif tamper_kind == "strip_cue_disclaimer":
        for cue in raw["cues"]:
            cue["text"] = cue["text"].replace(COMBAT_HALO_DISCLAIMER, "")
    elif tamper_kind == "strip_single_segment_disclaimer":
        raw["cues"][1]["text"] = raw["cues"][1]["text"].replace(COMBAT_HALO_DISCLAIMER, "")
    elif tamper_kind == "strip_srt_disclaimer":
        raw["srt_subtitles"] = raw["srt_subtitles"].replace(COMBAT_HALO_DISCLAIMER, "")
    elif tamper_kind == "strip_vtt_disclaimer":
        raw["vtt_subtitles"] = raw["vtt_subtitles"].replace(COMBAT_HALO_DISCLAIMER, "")
    elif tamper_kind == "strip_end_card_disclaimer":
        raw["end_card"]["lines"] = [
            line for line in raw["end_card"]["lines"] if COMBAT_HALO_DISCLAIMER not in line
        ]
    elif tamper_kind == "strip_play_page_banner":
        raw["play_page"]["banner"]["disclaimer"] = "게임 리플레이"
    elif tamper_kind == "strip_play_page_html":
        raw["play_page"]["html_fragment"] = raw["play_page"]["html_fragment"].replace(
            COMBAT_HALO_DISCLAIMER, ""
        )
    elif tamper_kind == "mark_disableable":
        raw["disclaimer_disableable"] = True
    elif tamper_kind == "inject_forbidden_phrase":
        raw["end_card"]["lines"].append("현실과 동일한 실제 무기 성능 검증됨")

    with pytest.raises(CombatHaloExportError):
        validate_combat_halo_export(raw)
    with pytest.raises(CombatHaloExportError):
        renderer.export(raw)


# --- Duel Replay Visualization & Damage/Hit Markers ----------------------------------------------------------


def test_duel_replay_hit_markers_and_frame_summaries() -> None:
    """Damage/hit markers capture first contact, overload breaks, KO break, world positions, and integrity timeline."""
    match = _make_match_result()
    frames = _sample_frames()
    timeline = build_duel_replay_timeline(match, p1_name="로버 A", p2_name="로버 B", frames=frames)

    assert timeline.first_contact_tick == 120
    assert timeline.first_contact_time_s == pytest.approx(0.24)
    assert timeline.trajectory_hash == SHA_T
    assert timeline.replay_hash == SHA_R

    # 1 contact marker + 2 break markers, sorted by tick
    assert len(timeline.hit_markers) == 3
    m0, m1, m2 = timeline.hit_markers
    assert m0.kind is HitMarkerKind.FIRST_CONTACT
    assert m0.severity is HitMarkerSeverity.CONTACT
    assert m0.world_position_m == (0.0, 0.0, 0.2)

    assert m1.kind is HitMarkerKind.OPPONENT_CONTACT_BREAK
    assert m1.severity is HitMarkerSeverity.SEVERE  # 185 / 100 = 1.85 >= 1.5
    assert m1.victim is PlayerSlot.P2
    assert m1.attacker is PlayerSlot.P1
    assert m1.joint_id == "bumper_weld"
    assert m1.overload_ratio == pytest.approx(1.85)
    assert m1.world_position_m == (0.55, 0.05, 0.25)

    assert m2.kind is HitMarkerKind.CRITICAL_KO_BREAK
    assert m2.severity is HitMarkerSeverity.CRITICAL
    assert m2.joint_id == "chassis_core"
    assert m2.world_position_m == (0.9, -0.1, 0.35)

    # Per-player integrity timeline across recorded frames
    assert timeline.p1_damage.integrity_ratio == pytest.approx(1.0)
    assert timeline.p2_damage.integrity_ratio == pytest.approx(0.0)
    assert timeline.p2_damage.peak_load_taken_n == pytest.approx(260.0)
    assert timeline.p2_damage.first_damage_time_s == pytest.approx(0.42)

    assert len(timeline.frame_summaries) == 3
    f0, f1, f2 = timeline.frame_summaries
    assert f0.p2_intact_joints == 2 and f0.p2_integrity_ratio == pytest.approx(1.0)
    assert f1.p2_intact_joints == 1 and f1.p2_integrity_ratio == pytest.approx(0.5)
    assert f2.p2_intact_joints == 0 and f2.p2_integrity_ratio == pytest.approx(0.0)


# --- V1 Wilson CI Verdict Display & Single-Match Honesty -----------------------------------------------------


def test_single_match_verdict_display_never_fabricates_win_rate_or_ci() -> None:
    """V1: Single execution (n=1) renders '1회 실행. 판정이 아닙니다' with no win rates or Wilson CIs."""
    match = _make_match_result()
    notice = single_match_verdict_notice(
        match,
        p1_control_mode=ControlMode.MANUAL,
        p2_control_mode=ControlMode.SCHEDULE,
    )
    pkg = CombatHaloRenderer().render(match, single_notice=notice)

    vd = pkg.verdict_display
    assert vd.mode is CombatVerdictDisplayMode.SINGLE_MATCH
    assert vd.is_statistical_verdict is False
    assert vd.ci_method == "none"
    assert vd.p1_rate is None and vd.p2_rate is None and vd.draw_rate is None
    assert SINGLE_RUN_NOT_VERDICT_LABEL in vd.headline
    assert PLAY_PHYSICS_LABEL in vd.honesty_notices
    assert COMBAT_HALO_DISCLAIMER in vd.honesty_notices
    assert COMBAT_HALO_L3_EMPTY_LABEL in pkg.end_card.lines
    assert 'data-statistical-verdict="false"' in pkg.play_page.html_fragment


def test_monte_carlo_verdict_display_shows_wilson_ci_tango_diff_and_advantage() -> None:
    """Multi-run scheduled CombatVerdict displays exact 95% Wilson CIs, Tango diff CI, and advantage label."""
    matches = [
        _make_match_result(match_id=f"m-p1-{i}", seed=i, winner=PvpWinner.P1)
        for i in range(9)
    ] + [
        _make_match_result(match_id="m-p2-9", seed=9, winner=PvpWinner.P2, p1_broken=2, p2_broken=0)
    ]
    verdict = aggregate_combat_verdict(matches, verdict_id="v-strong-p1", seed=7)
    pkg = CombatHaloRenderer().render(matches[0], verdict=verdict, assumptions=_sample_assumptions())

    vd = pkg.verdict_display
    assert vd.mode is CombatVerdictDisplayMode.MONTE_CARLO_VERDICT
    assert vd.is_statistical_verdict is True
    assert vd.ci_method == "wilson_95"
    assert vd.n_runs == 10
    assert vd.valid_runs == 10
    assert vd.advantage is CombatAdvantage.P1
    assert vd.advantage_label == COMBAT_ADVANTAGE_P1_LABEL
    assert vd.p1_rate is not None and vd.p1_rate.rate == pytest.approx(0.9)
    assert vd.p1_rate.ci_low == pytest.approx(verdict.p1_rate.ci_low)
    assert vd.p1_rate.ci_high == pytest.approx(verdict.p1_rate.ci_high)
    assert "95% Wilson CI" in vd.p1_rate.formatted
    assert vd.diff_formatted is not None and "95% Tango CI" in vd.diff_formatted
    assert COMBAT_ADVANTAGE_P1_LABEL in vd.diff_formatted
    assert "95% Wilson CI" in pkg.srt_subtitles
    assert "95% Wilson CI" in pkg.play_page.html_fragment
    assert pkg.end_card.ci_summary is not None and "95% Wilson CI" in pkg.end_card.ci_summary


def test_balanced_verdict_displays_no_advantage_and_all_invalid_displays_undetermined() -> None:
    """Equal 50/50 split shows '우세 없음'; all failed runs show '판정 불가' with no fabricated CIs."""
    balanced = [
        _make_match_result(match_id="b-0", seed=0, winner=PvpWinner.P1),
        _make_match_result(match_id="b-1", seed=1, winner=PvpWinner.P2, p1_broken=2, p2_broken=0),
        _make_match_result(match_id="b-2", seed=2, winner=PvpWinner.DRAW, p1_broken=1, p2_broken=1),
        _make_match_result(match_id="b-3", seed=3, winner=PvpWinner.DRAW, p1_broken=1, p2_broken=1),
    ]
    v_bal = aggregate_combat_verdict(balanced, verdict_id="v-balanced")
    pkg_bal = CombatHaloRenderer().render(balanced[0], verdict=v_bal)
    assert pkg_bal.verdict_display.advantage is CombatAdvantage.NONE
    assert pkg_bal.verdict_display.advantage_label == COMBAT_ADVANTAGE_NONE_LABEL
    assert COMBAT_ADVANTAGE_NONE_LABEL in pkg_bal.srt_subtitles

    failed = [
        _make_match_result(
            match_id=f"f-{i}",
            seed=i,
            termination=PvpTerminationReason.SIMULATION_FAILED,
            p1_broken=0,
            p2_broken=0,
        )
        for i in range(2)
    ]
    v_fail = aggregate_combat_verdict(failed, verdict_id="v-failed")
    pkg_fail = CombatHaloRenderer().render(failed[0], verdict=v_fail)
    assert pkg_fail.verdict_display.valid_runs == 0
    assert pkg_fail.verdict_display.status_label == COMBAT_VERDICT_UNDETERMINED_LABEL
    assert pkg_fail.verdict_display.advantage is None
    assert pkg_fail.verdict_display.p1_rate is not None and pkg_fail.verdict_display.p1_rate.rate is None


def test_pvp_series_report_display_and_conflict_guard() -> None:
    """PvpSeriesReport also renders honest 95% Wilson CIs; passing both verdict and series raises."""
    m1 = _make_match_result(match_id="s-1", seed=1, winner=PvpWinner.P1)
    m2 = _make_match_result(match_id="s-2", seed=2, winner=PvpWinner.P1)
    series = aggregate_pvp_series("series-1", [m1, m2])
    verdict = aggregate_combat_verdict([m1, m2], verdict_id="v-1")

    pkg = CombatHaloRenderer().render(m1, series=series)
    assert pkg.verdict_display.mode is CombatVerdictDisplayMode.SERIES_REPORT
    assert pkg.verdict_display.is_statistical_verdict is True
    assert pkg.verdict_display.p1_rate is not None
    assert "95% Wilson CI" in pkg.verdict_display.p1_rate.formatted

    with pytest.raises(CombatHaloError):
        build_verdict_display(match=m1, verdict=verdict, series=series)


# --- V5 Badge Overlays & Determinism -------------------------------------------------------------------------


def test_v5_badge_overlays_preserve_korean_provenance_labels_and_determinism() -> None:
    """V5 badges carry exact Korean provenance labels (시뮬/기본값/사용자 선언) and deterministic hashes."""
    match = _make_match_result()
    assumptions = _sample_assumptions()
    renderer = CombatHaloRenderer()

    pkg1 = renderer.render(match, frames=_sample_frames(), assumptions=assumptions)
    pkg2 = renderer.render(match, frames=_sample_frames(), assumptions=assumptions)

    assert pkg1.content_hash == pkg2.content_hash
    assert pkg1.srt_subtitles == pkg2.srt_subtitles
    assert pkg1.vtt_subtitles == pkg2.vtt_subtitles
    assert pkg1.play_page.html_fragment == pkg2.play_page.html_fragment

    badges_by_key = {b.key: b for b in pkg1.v5_badges}
    assert badges_by_key["duration_simulated_s"].badge is Badge.SIM
    assert badges_by_key["duration_simulated_s"].badge_label_ko == BADGE_LABEL_KO[Badge.SIM]
    assert badges_by_key["spawn_clearance_m"].badge is Badge.DEFAULT
    assert badges_by_key["spawn_clearance_m"].badge_label_ko == BADGE_LABEL_KO[Badge.DEFAULT]
    assert badges_by_key["armor_break_n"].badge is Badge.DECLARED
    assert badges_by_key["armor_break_n"].badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED]

    # V5BadgeOverlay rejects mismatched Korean badge label
    with pytest.raises(ValidationError):
        V5BadgeOverlay(
            overlay_id="bad-badge",
            key="k",
            label="L",
            value_text="1",
            unit="m",
            badge=Badge.DECLARED,
            badge_label_ko="인용",
            source_ref="test",
        )


def test_v4_trajectory_integrity_mismatch_detected_by_audit() -> None:
    """V4: Audit catches trajectory hash tampering."""
    match = _make_match_result()
    pkg = CombatHaloRenderer().render(match)
    tampered_audit = audit_combat_halo_package(
        cues=pkg.cues,
        end_card=pkg.end_card,
        play_page=pkg.play_page,
        replay=pkg.replay,
        expected_trajectory_hash="sha256:" + "f" * 64,
    )
    assert tampered_audit.valid is False
    assert tampered_audit.v4_trajectory_preserved is False


# --- Real MuJoCo PvP Integration Test ------------------------------------------------------------------------


def _simple_box_project(planet: str = "moon") -> Project:
    def q(v: float, unit: str) -> dict:
        return {"value": v, "unit": unit, "badge": "declared", "source": SRC}

    def ax(v: float) -> dict:
        return {"offset": v, "terms": []}

    def pos(x: float, y: float, z: float) -> dict:
        return {"x": ax(x), "y": ax(y), "z": ax(z)}

    def snap(sid: str, at: tuple[float, float, float], ori: dict = IDENT) -> dict:
        return {
            "id": sid,
            "kind": "face",
            "accepts": ["face"],
            "badge": "declared",
            "source": SRC,
            "position": pos(*at),
            "orientation": ori,
        }

    base = {
        "id": "base",
        "name": "base",
        "parameters": [],
        "snap_points": [snap("top", (0.0, 0.0, 0.08), IDENT)],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": ax(0.24), "size_y": ax(0.24), "size_z": ax(0.08)},
                    "position": pos(0.0, 0.0, 0.04),
                }
            ],
        },
    }
    crest = {
        "id": "crest",
        "name": "crest",
        "parameters": [],
        "snap_points": [snap("bottom", (0.0, 0.0, 0.0), FLIP_X)],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "body",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": ax(0.20), "size_y": ax(0.20), "size_z": ax(0.14)},
                    "position": pos(0.0, 0.0, 0.07),
                }
            ],
        },
    }
    mat = {
        "id": "mat-alu",
        "name": "mat-alu",
        "density": q(500.0, "kg/m^3"),
        "yield_strength": q(5.0e7, "Pa"),
        "elastic_modulus": q(2.0e9, "Pa"),
        "friction": q(0.3, "1"),
    }
    proj = Project.model_validate(
        {
            "design": {
                "materials": [mat],
                "parts": [base, crest],
                "instances": [
                    {
                        "id": "base",
                        "part": "base",
                        "material": "mat-alu",
                        "pose": {
                            "badge": "declared",
                            "source": SRC,
                            "position": {"x": 0.0, "y": 0.0, "z": 0.0},
                            "orientation": IDENT,
                        },
                    },
                    {
                        "id": "crest",
                        "part": "crest",
                        "material": "mat-alu",
                        "pose": {
                            "badge": "declared",
                            "source": SRC,
                            "position": {"x": 0.0, "y": 0.0, "z": 0.08},
                            "orientation": IDENT,
                        },
                    },
                ],
                "joints": [
                    {
                        "id": "crest-weld",
                        "kind": "fixed",
                        "a": {"instance": "base", "snap_point": "top"},
                        "b": {"instance": "crest", "snap_point": "bottom"},
                        "break_threshold": q(500.0, "N"),
                    }
                ],
                "actuators": [],
            },
            "world": {"planet": planet},
            "assumptions": {"assumptions": []},
        }
    )
    assert check_placement(proj) == (), check_placement(proj)
    return proj


def test_real_mujoco_pvp_match_renders_and_exports_combat_halo() -> None:
    """End-to-end real MuJoCo PvpArenaSession -> CombatHaloRenderer -> export bundle."""
    p1 = _simple_box_project("moon")
    p2 = _simple_box_project("moon")
    cfg = PvpMatchConfig(match_id="real-mj-duel", duration_s=0.1, seed=11, frame_every_ticks=10)
    session = PvpArenaSession(p1, p2, config=cfg)
    frames: list[Frame] = []
    for update in session:
        frames.append(update.frame)
    result = session.result
    assert result is not None

    renderer = CombatHaloRenderer(CombatHaloRenderConfig(title="달 표면 대결 테스트"))
    pkg = renderer.render(result, frames=frames)
    bundle = renderer.export(pkg)

    assert pkg.planet == "moon"
    assert pkg.replay.trajectory_hash == result.trajectory.hash  # type: ignore[union-attr]
    assert len(pkg.replay.frame_summaries) == len(frames)
    assert COMBAT_HALO_DISCLAIMER in bundle.caption_srt
    assert COMBAT_HALO_DISCLAIMER in bundle.caption_vtt
    assert COMBAT_HALO_DISCLAIMER in bundle.play_page_html
    assert bundle.manifest["replay_hash"] == result.replay_hash


def test_halo_module_contains_no_hardcoded_planet_or_liquid_constants() -> None:
    """Repository guardrail: halo.py must never hardcode planet gravity or liquid density literals."""
    halo_path = Path(__file__).resolve().parents[1] / "src" / "kinetra_engine" / "pvp" / "halo.py"
    src = halo_path.read_text(encoding="utf-8")
    for literal in (r"\b9\.81\b", r"\b9\.80665\b", r"\b3\.72\b", r"\b1\.62\b", r"\b998\.2\b", r"\b1025\b", r"\b1026\b"):
        assert re.search(literal, src) is None, f"forbidden hardcoded constant {literal} found in halo.py"
