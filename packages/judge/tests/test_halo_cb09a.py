"""Tests for CB-09a Demo Halo: Ground Vehicle Duel on MuJoCo Earth (issue #337).

Run with:
    uv run pytest packages/judge/tests/test_halo_cb09a.py -q
    uv run pytest packages/judge/tests/test_halo_cb09a.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q

Safety line (`docs/process/combat-safety-line.md`, `docs/plan/studio-plan.md` §15.3):
Game-level kinetic/structural duel ONLY. Mandatory non-removable
`"게임 물리입니다. 실제 무기의 성능이 아닙니다"` + `"단순화 모델"` captions.
Zero CAD/BOM export of combat parts.
"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from kinetra_core import (
    TrajectoryComparison,
    check_placement,
    load_body,
)
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.export.combat_guard import COMBAT_EXCLUSION_REASON_KO
from kinetra_engine.export.share_link import ClientRuntime, ReplayMode, ShareLinkCodec
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.halo import (
    COMBAT_HALO_DISCLAIMER,
    COMBAT_HALO_L3_EMPTY_LABEL,
    CombatHaloExportError,
    CombatHaloRenderer,
    MandatoryCombatDisclaimerError,
    validate_combat_halo_export,
)
from kinetra_engine.pvp.models import (
    GAME_PHYSICS_SAFETY_LABEL,
    PLAY_PHYSICS_LABEL,
    PvpWinner,
    wilson_ci,
)
from kinetra_engine.pvp.verdict import (
    SINGLE_RUN_NOT_VERDICT_LABEL,
    CombatVerdictComparison,
    ControlMode,
    win_rate_diff_ci,
)

from kinetra_judge.halo_cb09a import (
    CB09A_COMBAT_INSTANCE_ID,
    CB09A_COMBAT_JOINT_ID,
    CB09A_COMBAT_PART_ID,
    CB09A_EPISODE_ID,
    CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS,
    CB09A_PLANET,
    CB09A_SAFETY_DISCLAIMER,
    CB09A_SEGMENT_IDS,
    CB09A_SIMPLIFIED_MODEL_LABEL,
    DEFAULT_CB09A_DURATION_S,
    DEFAULT_CB09A_SEED,
    PLATFORM_TAG_H1_COMPONENTS,
    CB09aGroundDuelHaloBundle,
    CB09aHaloCaptionLine,
    CB09aSegmentId,
    audit_cb09a_v4_presentation_edit,
    build_cb09a_ground_duel_halo,
    build_cb09a_ground_duel_vehicles,
    compare_cb09a_halo_bundles,
    verify_cb09a_combat_export_blocked,
    verify_cb09a_ground_duel_halo,
)


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def cb09a_bundle(shared_cache: PartCache) -> CB09aGroundDuelHaloBundle:
    """Real MuJoCo Earth ground duel Halo bundle (`n_runs=4`)."""
    return build_cb09a_ground_duel_halo(
        seed=DEFAULT_CB09A_SEED,
        n_runs=4,
        duration_s=DEFAULT_CB09A_DURATION_S,
        cache=shared_cache,
    )


def test_cb09a_runs_real_mujoco_earth_duel_from_body_data(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
):
    """Two kinetic vehicles collide on real MuJoCo Earth loaded from data/bodies/earth.json."""
    earth = load_body("earth")
    assert cb09a_bundle.episode_id == CB09A_EPISODE_ID
    assert cb09a_bundle.planet == CB09A_PLANET == "earth"
    assert cb09a_bundle.verification.passed is True, cb09a_bundle.verification.violations
    assert cb09a_bundle.total_wall_time_s > 0.0
    assert cb09a_bundle.preview_wall_time_s > 0.0
    assert cb09a_bundle.verdict_wall_time_s > 0.0

    # Earth constants match data/bodies/earth.json exactly (zero hardcoded literals)
    ep = cb09a_bundle.earth_physics
    assert ep.gravity_m_per_s2 == earth.gravity.value
    assert ep.atmosphere_density_kg_per_m3 == earth.atmosphere_density.value
    assert ep.ground_friction_nominal == earth.ground_friction.value.value
    assert ep.ground_friction_low == earth.ground_friction.distribution.low
    assert ep.ground_friction_high == earth.ground_friction.distribution.high
    assert UNIFORM_GRAVITY_LABEL in ep.model_labels
    assert CB09A_SIMPLIFIED_MODEL_LABEL in ep.model_labels
    assert GRAVITY_OUT_OF_MODEL_ITEM in ep.out_of_model_disclosures

    # Both vehicles pass placement and CB-06a fairness
    assert cb09a_bundle.p1_vehicle.placement_finding_count == 0
    assert cb09a_bundle.p2_vehicle.placement_finding_count == 0
    assert CB09A_COMBAT_PART_ID in cb09a_bundle.p1_vehicle.combat_part_ids
    assert CB09A_COMBAT_PART_ID in cb09a_bundle.p2_vehicle.combat_part_ids
    assert cb09a_bundle.fairness.passed is True

    # Real MuJoCo contact & structural break occurred during the single-run preview
    prev = cb09a_bundle.single_run_preview
    assert prev.is_verdict is False
    assert prev.is_statistical_verdict is False
    assert prev.honesty_label == SINGLE_RUN_NOT_VERDICT_LABEL
    assert prev.play_physics_label == PLAY_PHYSICS_LABEL
    assert prev.safety_disclaimer == CB09A_SAFETY_DISCLAIMER == GAME_PHYSICS_SAFETY_LABEL
    assert prev.simplified_model_label == CB09A_SIMPLIFIED_MODEL_LABEL
    assert prev.frame_count >= 2
    assert prev.first_contact_tick is not None
    assert prev.contact_ticks >= 1
    assert prev.total_breaks >= 1
    assert prev.winner in (PvpWinner.P1, PvpWinner.P2, PvpWinner.DRAW)


def test_cb09a_honest_verdict_wilson_and_tango_diff_ci(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
):
    """V1: multi-run verdict reports exact 95% Wilson CIs, 95% Tango diff CI, and key assumptions."""
    v = cb09a_bundle.verdict
    assert v.is_statistical_verdict is True
    assert v.n_runs == 4
    assert v.valid_runs == 4
    assert v.invalid_runs == 0
    assert v.p1_wins + v.p2_wins + v.draws == v.valid_runs
    assert v.p1_control_mode is ControlMode.SCHEDULE
    assert v.p2_control_mode is ControlMode.SCHEDULE
    assert v.ci_method == "wilson_95"
    assert GAME_PHYSICS_SAFETY_LABEL in v.labels

    # Exact 95% Wilson CI match
    p1_lo, p1_hi = wilson_ci(v.p1_wins, v.valid_runs)
    p2_lo, p2_hi = wilson_ci(v.p2_wins, v.valid_runs)
    dr_lo, dr_hi = wilson_ci(v.draws, v.valid_runs)
    assert (v.p1_rate.ci_low, v.p1_rate.ci_high) == (p1_lo, p1_hi)
    assert (v.p2_rate.ci_low, v.p2_rate.ci_high) == (p2_lo, p2_hi)
    assert (v.draw_rate.ci_low, v.draw_rate.ci_high) == (dr_lo, dr_hi)

    # Exact 95% Tango paired trinomial difference CI match
    d_lo, d_hi = win_rate_diff_ci(v.p1_wins, v.p2_wins, v.draws)
    assert (v.difference.ci_low, v.difference.ci_high) == (d_lo, d_hi)
    assert v.difference.diff == pytest.approx((v.p1_wins - v.p2_wins) / v.valid_runs)

    # Sampled assumptions come from Earth ground_friction + per-faction thruster ratings
    assert set(v.sampled) == {"ground_friction", "p1:thruster_rated_thrust", "p2:thruster_rated_thrust"}
    assert v.not_applied == ()

    keys = {row.key for row in cb09a_bundle.key_assumptions}
    assert {"ground_friction", "p1:thruster_rated_thrust", "p2:thruster_rated_thrust"} <= keys
    assert all(row.source_ref.strip() for row in cb09a_bundle.key_assumptions)
    assert all(row.sampled_in_verdict for row in cb09a_bundle.key_assumptions if row.key in v.sampled)


def test_cb09a_four_segment_manifest_locked_safety_disclaimer_and_simplified_label(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
):
    """4-segment Halo manifest & CB-07c package lock safety disclaimer and '단순화 모델' across all outputs."""
    manifest = cb09a_bundle.manifest
    assert tuple(seg.id.value for seg in manifest.segments) == CB09A_SEGMENT_IDS
    assert manifest.disclaimer == CB09A_SAFETY_DISCLAIMER == COMBAT_HALO_DISCLAIMER
    assert manifest.disclaimer_locked is True
    assert manifest.disclaimer_disableable is False
    assert manifest.simplified_model_label == CB09A_SIMPLIFIED_MODEL_LABEL
    assert manifest.total_duration_s == pytest.approx(sum(s.duration_s for s in manifest.segments))

    # Contiguous timeline and locked safety disclaimer in every segment
    cursor = 0.0
    for seg in manifest.segments:
        assert seg.start_s == pytest.approx(cursor)
        assert seg.end_s == pytest.approx(cursor + seg.duration_s)
        cursor = seg.end_s
        safety_lines = [c for c in seg.captions if c.role == "safety_disclaimer"]
        assert len(safety_lines) == 1
        assert safety_lines[0].text == CB09A_SAFETY_DISCLAIMER
        assert safety_lines[0].locked is True
        assert safety_lines[0].disableable is False
        assert safety_lines[0].editable is False

    # CB-07c rendered outputs carry both mandatory strings
    pkg = cb09a_bundle.halo_package
    exp = cb09a_bundle.halo_export
    assert pkg.audit.valid is True
    assert CB09A_SAFETY_DISCLAIMER in pkg.srt_subtitles
    assert CB09A_SAFETY_DISCLAIMER in pkg.vtt_subtitles
    assert CB09A_SAFETY_DISCLAIMER in pkg.end_card.lines
    assert CB09A_SAFETY_DISCLAIMER in pkg.play_page.html_fragment
    assert CB09A_SIMPLIFIED_MODEL_LABEL in pkg.srt_subtitles
    assert CB09A_SIMPLIFIED_MODEL_LABEL in pkg.vtt_subtitles
    assert COMBAT_HALO_L3_EMPTY_LABEL in pkg.end_card.l3_notice
    assert exp.disclaimer_verified is True

    # Attempting to disable disclaimer or tamper with exported payload is refused
    renderer = CombatHaloRenderer()
    with pytest.raises(MandatoryCombatDisclaimerError):
        renderer.set_disclaimer_enabled(False)
    for cue in pkg.cues:
        for line in cue.lines:
            if line.role.value == "safety_disclaimer":
                with pytest.raises(MandatoryCombatDisclaimerError):
                    renderer.assert_can_disable_caption(pkg, line.line_id)

    tampered = pkg.model_dump(mode="json")
    tampered["srt_subtitles"] = tampered["srt_subtitles"].replace(CB09A_SAFETY_DISCLAIMER, "")
    with pytest.raises(CombatHaloExportError):
        validate_combat_halo_export(tampered)

    # Caption schema forbids creating a disableable safety_disclaimer line
    with pytest.raises(ValidationError):
        CB09aHaloCaptionLine(
            id="bad-safety",
            segment_id=CB09aSegmentId.QUESTION,
            role="safety_disclaimer",
            text=CB09A_SAFETY_DISCLAIMER,
            editable=False,
            locked=True,
            disableable=True,
            lock_reason="attempted unlock",
        )


def test_cb09a_h1_platform_tag_and_v4_trajectory_integrity(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
):
    """H1 8-component PlatformTag matches everywhere; V4 presentation edits keep trajectory hash verbatim."""
    plat_dict = cb09a_bundle.platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        assert comp in plat_dict
    assert cb09a_bundle.single_run_preview.trajectory.platform == cb09a_bundle.platform
    assert cb09a_bundle.verdict.platform == cb09a_bundle.platform
    assert cb09a_bundle.manifest.platform == cb09a_bundle.platform
    assert cb09a_bundle.halo_package.verdict_display.platform == cb09a_bundle.platform

    # Presentation-only edit changes manifest_hash but preserves trajectory/replay/frames hashes
    edited_manifest, v4_report = audit_cb09a_v4_presentation_edit(
        cb09a_bundle,
        question_text="연출 문구만 수정한 지상 대결 질문: 두 차량의 정면 충돌 내구성은?",
        segment_durations_s={"question": 5.0, "attempt": 12.0},
        camera_presets={"attempt": "preset-low-angle-track"},
    )
    assert v4_report.passed is True
    assert v4_report.presentation_changed is True
    assert v4_report.physics_unchanged is True
    assert edited_manifest.manifest_hash != cb09a_bundle.manifest.manifest_hash
    assert edited_manifest.preview_trajectory_hash == cb09a_bundle.single_run_preview.trajectory.hash
    assert edited_manifest.preview_replay_hash == cb09a_bundle.single_run_preview.replay_hash
    assert edited_manifest.preview_frames_digest == cb09a_bundle.single_run_preview.frames_digest

    # Re-verifying with the presentation-edited manifest still passes all checks
    recheck = verify_cb09a_ground_duel_halo(
        edited_manifest,
        single_run_preview=cb09a_bundle.single_run_preview,
        verdict=cb09a_bundle.verdict,
        halo_package=cb09a_bundle.halo_package,
        combat_export_block=cb09a_bundle.combat_export_block,
        fairness=cb09a_bundle.fairness,
        share_urls=(cb09a_bundle.share_urls_p1, cb09a_bundle.share_urls_p2),
    )
    assert recheck.passed is True, recheck.violations


def test_cb09a_combat_export_block_zero_cad_bom_leakage(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
    shared_cache: PartCache,
):
    """CB-07b: both duel vehicles' combat parts are blocked from CAD/BOM/spec exports with 0 leaked tokens."""
    block = cb09a_bundle.combat_export_block
    assert block.passed is True, block.violations
    assert block.p1_block_mode_rejected is True
    assert block.p2_block_mode_rejected is True
    assert CB09A_COMBAT_PART_ID in block.p1_excluded_part_ids
    assert CB09A_COMBAT_PART_ID in block.p2_excluded_part_ids
    assert block.p1_leaked_tokens == ()
    assert block.p2_leaked_tokens == ()
    assert CB09A_COMBAT_PART_ID not in block.p1_safe_part_ids
    assert CB09A_COMBAT_PART_ID not in block.p2_safe_part_ids
    assert block.exclusion_reason_ko == COMBAT_EXCLUSION_REASON_KO

    # Direct check on freshly constructed vehicles
    p1, p2 = build_cb09a_ground_duel_vehicles()
    assert check_placement(p1) == ()
    assert check_placement(p2) == ()
    direct = verify_cb09a_combat_export_blocked(p1, p2, cache=shared_cache)
    assert direct.passed is True
    assert CB09A_COMBAT_INSTANCE_ID not in direct.p1_leaked_tokens
    assert CB09A_COMBAT_JOINT_ID not in direct.p2_leaked_tokens


def test_cb09a_share_links_and_deterministic_same_platform_comparison(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
    shared_cache: PartCache,
):
    """Share links round-trip in recorded_replay mode; re-running with same seed reproduces bit-for-bit."""
    codec = ShareLinkCodec()
    for urls, expected_hash in (
        (cb09a_bundle.share_urls_p1, cb09a_bundle.p1_vehicle.project_hash),
        (cb09a_bundle.share_urls_p2, cb09a_bundle.p2_vehicle.project_hash),
    ):
        rt, mode, decoded, _meta = codec.parse_replay_url(urls.web_url)
        assert rt is ClientRuntime.WEB
        assert mode is ReplayMode.RECORDED_REPLAY
        assert decoded.project_hash == expected_hash
        assert decoded.trajectory is not None
        assert decoded.trajectory.hash == cb09a_bundle.single_run_preview.trajectory.hash
        assert CB09A_SAFETY_DISCLAIMER in decoded.labels
        assert CB09A_SIMPLIFIED_MODEL_LABEL in decoded.labels

    # Same-seed re-run matches bit-for-bit on same PlatformTag (H2)
    bundle_b = build_cb09a_ground_duel_halo(
        seed=DEFAULT_CB09A_SEED,
        n_runs=2,
        duration_s=DEFAULT_CB09A_DURATION_S,
        cache=shared_cache,
    )
    bundle_b2 = build_cb09a_ground_duel_halo(
        seed=DEFAULT_CB09A_SEED,
        n_runs=2,
        duration_s=DEFAULT_CB09A_DURATION_S,
        cache=shared_cache,
    )
    cmp_same = compare_cb09a_halo_bundles(bundle_b, bundle_b2)
    assert cmp_same.same_platform is True
    assert cmp_same.all_matched is True
    assert cmp_same.trajectory_comparison is TrajectoryComparison.MATCH
    assert cmp_same.verdict_comparison.status is CombatVerdictComparison.MATCH

    # Different PlatformTag honestly reports NOT_COMPARABLE (H2 / H5)
    other_platform = bundle_b2.platform.model_copy(
        update={"image_digest": "sha256:" + "f" * 64}
    )
    altered_b2 = bundle_b2.model_copy(
        update={
            "platform": other_platform,
            "single_run_preview": bundle_b2.single_run_preview.model_copy(
                update={
                    "trajectory": bundle_b2.single_run_preview.trajectory.model_copy(
                        update={"platform": other_platform}
                    )
                }
            ),
            "verdict": bundle_b2.verdict.model_copy(update={"platform": other_platform}),
            "manifest": bundle_b2.manifest.model_copy(update={"platform": other_platform}),
        }
    )
    cmp_diff = compare_cb09a_halo_bundles(bundle_b, altered_b2)
    assert cmp_diff.same_platform is False
    assert cmp_diff.all_matched is False
    assert cmp_diff.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
    assert cmp_diff.verdict_comparison.status is CombatVerdictComparison.NOT_COMPARABLE


def test_cb09a_rejects_single_run_verdict_and_forbidden_copy(
    cb09a_bundle: CB09aGroundDuelHaloBundle,
):
    """V1 rejects n_runs < 2; verifier catches forbidden military/explosive copy."""
    with pytest.raises(ValueError, match="1회 실행"):
        build_cb09a_ground_duel_halo(n_runs=1)

    bad_manifest, _ = audit_cb09a_v4_presentation_edit(
        cb09a_bundle,
        question_text="실제 무기 성능을 검증됨 상태로 보장하는 M1 Abrams 폭약 시험",
    )
    bad_report = verify_cb09a_ground_duel_halo(
        bad_manifest,
        single_run_preview=cb09a_bundle.single_run_preview,
        verdict=cb09a_bundle.verdict,
        halo_package=cb09a_bundle.halo_package,
        combat_export_block=cb09a_bundle.combat_export_block,
        fairness=cb09a_bundle.fairness,
        share_urls=(cb09a_bundle.share_urls_p1, cb09a_bundle.share_urls_p2),
    )
    assert bad_report.passed is False
    assert bad_report.no_real_weapon_or_forbidden_ok is False
    assert CB09A_FORBIDDEN_MILITARY_AND_SAFETY_TERMS
