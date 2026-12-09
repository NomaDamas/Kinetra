"""Tests for CB-09b Demo Halo: naval duel of two boats in Earth seawater (issue #338).

    uv run pytest packages/judge/tests/test_halo_cb09b.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import pytest
from kinetra_core import Badge, TrajectoryComparison, compare_trajectories, load_body, load_liquid
from kinetra_core.export_policy import COMBAT_PART_CATEGORIES, infer_part_category
from kinetra_engine.compiler.gravity_label import GRAVITY_OUT_OF_MODEL_ITEM, UNIFORM_GRAVITY_LABEL
from kinetra_engine.export.share_link import ClientRuntime, ReplayMode, ShareLinkCodec
from kinetra_engine.fluid.model_labels import (
    FLUID_ADDED_MASS_LABEL,
    FLUID_BUOYANCY_LABEL,
    FLUID_OUT_OF_MODEL_ITEMS,
    FLUID_WATER_DRAG_LABEL,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.pvp.halo import (
    COMBAT_HALO_DISCLAIMER,
    CaptionRole,
    CombatHaloExportError,
    CombatHaloRenderer,
    HaloSegmentId,
    MandatoryCombatDisclaimerError,
    validate_combat_halo_export,
)
from kinetra_engine.pvp.models import PlayerSlot, PvpError, PvpTerminationReason, PvpWinner, wilson_ci
from kinetra_engine.pvp.verdict import CombatAdvantage, WinRateDifference

from kinetra_judge.halo_cb09b import (
    BOAT_A_BOW_BREAK_THRESHOLD_N,
    BOAT_B_BOW_BREAK_THRESHOLD_N,
    CB09B_BLOCKED_POINTS,
    DEFAULT_CB09B_SEED,
    NAVAL_FLUID_FORCE_HOLD_LABEL,
    ORIGINAL_BOATS_NOTICE,
    SHARE_VERDICT_MAPPING_LABEL,
    CB09bNavalDuelHaloBundle,
    NavalDuelSession,
    audit_cb09b_v4_presentation_edit,
    build_cb09b_naval_boat,
    build_cb09b_naval_boats,
    build_cb09b_naval_duel_halo,
    replay_cb09b_nominal_duel,
    verify_cb09b_naval_duel_halo,
)
from kinetra_judge.halo_fl05c import PREVIEW_NOT_VERDICT_LABEL
from kinetra_judge.mc import sample_assumptions

N_RUNS = 3


@pytest.fixture(scope="module")
def cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def bundle(cache: PartCache) -> CB09bNavalDuelHaloBundle:
    """Real MuJoCo naval duel Halo: nominal replay + 3 Monte Carlo duels in Earth seawater."""
    return build_cb09b_naval_duel_halo(seed=DEFAULT_CB09B_SEED, n_runs=N_RUNS, cache=cache)


def test_cb09b_real_mujoco_naval_duel_in_earth_seawater(bundle: CB09bNavalDuelHaloBundle):
    """Two boats float in seawater loaded from data files, ram, and the weaker bow weld breaks (real physics)."""
    assert bundle.verification.passed is True, bundle.verification.violations

    earth = load_body("earth")
    seawater = load_liquid("seawater")
    env = bundle.environment
    assert env.gravity_m_per_s2 == earth.gravity.value
    assert env.atmosphere_density_kg_per_m3 == earth.atmosphere_density.value
    assert env.liquid_density_kg_per_m3 == seawater.density.value
    assert env.liquid_density_badge is Badge.CITE
    assert env.is_natural_surface_liquid is True

    # L0 hydrostatics: both boats float, explicitly not a verdict
    for side in bundle.sides:
        assert side.hydrostatics.grade == "L0"
        assert side.hydrostatics.is_verdict is False
        assert side.hydrostatics.floats is True
        assert side.hydrostatics.gm_min > 0.0
        assert side.combat_part_ids == ()
    assert bundle.sides[0].bow_break_threshold_n == BOAT_A_BOW_BREAK_THRESHOLD_N
    assert bundle.sides[1].bow_break_threshold_n == BOAT_B_BOW_BREAK_THRESHOLD_N

    match = bundle.nominal_match
    assert match.planet == "earth"
    assert match.is_statistical_verdict is False
    assert bundle.nominal_honesty_label == PREVIEW_NOT_VERDICT_LABEL
    assert match.trajectory is not None
    assert match.contacts.first_contact_tick is not None
    assert match.termination is PvpTerminationReason.ALL_BREAKABLE_JOINTS_BROKEN
    assert match.winner is PvpWinner.P1
    assert len(match.breaks) >= 1
    brk = match.breaks[0]
    assert brk.victim is PlayerSlot.P2 and brk.joint_id == "bow-weld"
    assert brk.recent_opponent_contact is True
    assert brk.load_n > brk.threshold_n == BOAT_B_BOW_BREAK_THRESHOLD_N

    # Buoyancy lifts both hulls off the basin bed before they meet
    first, last = bundle.nominal_frames[0], bundle.nominal_frames[-1]
    for hull in ("p1-hull-1", "p2-hull-1"):
        z0 = next(p.position.z for p in first.poses if p.body == hull)
        z1 = next(p.position.z for p in last.poses if p.body == hull)
        assert z1 > z0 + 0.2

    for label in (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL, NAVAL_FLUID_FORCE_HOLD_LABEL):
        assert label in match.labels
    assert COMBAT_HALO_DISCLAIMER in match.labels

    assert bundle.run_log.total_wall_s > 0.0
    assert bundle.run_log.blocked_points == CB09B_BLOCKED_POINTS


def test_cb09b_wilson_and_tango_verdict_with_sampled_fluid(bundle: CB09bNavalDuelHaloBundle):
    """V1: n >= 2 scheduled duels, exact Wilson CIs, Tango difference CI, fluid draws from seeded streams."""
    v = bundle.combat_verdict
    assert v.n_runs == N_RUNS
    assert v.is_statistical_verdict is True
    assert v.ci_method == "wilson_95"
    assert v.valid_runs + v.invalid_runs == N_RUNS
    assert v.valid_runs > 0
    assert (v.p1_rate.ci_low, v.p1_rate.ci_high) == wilson_ci(v.p1_wins, v.valid_runs)
    assert (v.p2_rate.ci_low, v.p2_rate.ci_high) == wilson_ci(v.p2_wins, v.valid_runs)
    assert v.difference == WinRateDifference.from_counts(v.p1_wins, v.p2_wins, v.draws)
    assert v.difference.ci_method == "tango_trinomial_95"
    if v.difference.ci_low > 0.0:
        assert v.advantage is CombatAdvantage.P1
    elif v.difference.ci_high < 0.0:
        assert v.advantage is CombatAdvantage.P2
    else:
        assert v.advantage is CombatAdvantage.NONE
    assert {"p1:hull_density", "p2:hull_density"} <= set(v.sampled)
    assert all(o.platform == bundle.platform for o in v.outcomes)
    assert len(set(v.match_replay_hashes)) == N_RUNS

    rows = bundle.fluid_assumption_table
    draws = sample_assumptions(rows, N_RUNS, DEFAULT_CB09B_SEED)
    assert {r.key for r in bundle.fluid_assumptions} == {"fluid_liquid_density", "fluid_drag_scale", "fluid_added_mass_scale"}
    for row in bundle.fluid_assumptions:
        assert row.sampled_values == draws[row.key]
        assert row.source_ref.strip()
    density_row = next(r for r in bundle.fluid_assumptions if r.key == "fluid_liquid_density")
    assert density_row.nominal == load_liquid("seawater").density.value
    assert density_row.badge is Badge.CITE


def test_cb09b_halo_has_locked_disclaimer_fluid_labels_and_ci(bundle: CB09bNavalDuelHaloBundle):
    """4 segments, locked game-physics disclaimer everywhere, FL-04b labels, Wilson/Tango CI, export guard."""
    cues = bundle.manifest.cues
    assert tuple(c.segment_id for c in cues) == tuple(HaloSegmentId)
    for cue in cues:
        safety = [ln for ln in cue.lines if ln.role is CaptionRole.SAFETY_DISCLAIMER]
        assert len(safety) == 1
        assert safety[0].text == COMBAT_HALO_DISCLAIMER
        assert safety[0].locked is True and safety[0].disableable is False
        assert cue.lines[-1].role is CaptionRole.SAFETY_DISCLAIMER

    by_seg = {c.segment_id: c.text for c in cues}
    assert ORIGINAL_BOATS_NOTICE in by_seg[HaloSegmentId.QUESTION]
    assert "L0 정역학 사전 점검(판정 아님)" in by_seg[HaloSegmentId.ATTEMPT]
    assert PREVIEW_NOT_VERDICT_LABEL in by_seg[HaloSegmentId.ATTEMPT]
    reveal = by_seg[HaloSegmentId.VERDICT_REVEAL]
    assert "95% Wilson CI" in reveal
    assert "95% Tango CI" in reveal
    for label in (FLUID_BUOYANCY_LABEL, FLUID_WATER_DRAG_LABEL, FLUID_ADDED_MASS_LABEL, NAVAL_FLUID_FORCE_HOLD_LABEL):
        assert label in reveal
    for item in FLUID_OUT_OF_MODEL_ITEMS:
        assert item in reveal
    assert UNIFORM_GRAVITY_LABEL in reveal and GRAVITY_OUT_OF_MODEL_ITEM in reveal
    assert "플랫폼 태그(H1)" in reveal
    assert "L3 실물 검증 없음" in by_seg[HaloSegmentId.END_CARD]

    export = bundle.export_bundle
    assert COMBAT_HALO_DISCLAIMER in export.caption_srt
    assert COMBAT_HALO_DISCLAIMER in export.caption_vtt
    assert COMBAT_HALO_DISCLAIMER in export.end_card_lines
    assert COMBAT_HALO_DISCLAIMER in export.play_page_html
    assert FLUID_BUOYANCY_LABEL in export.caption_srt

    renderer = CombatHaloRenderer()
    with pytest.raises(MandatoryCombatDisclaimerError):
        renderer.set_disclaimer_enabled(False)
    with pytest.raises(MandatoryCombatDisclaimerError):
        renderer.assert_can_disable_caption(bundle.halo_package, "caption-verdict_reveal-safety-disclaimer")
    stripped = bundle.halo_package.model_dump(mode="json")
    stripped["srt_subtitles"] = stripped["srt_subtitles"].replace(COMBAT_HALO_DISCLAIMER, "")
    with pytest.raises(CombatHaloExportError):
        validate_combat_halo_export(stripped)

    # No combat-category part exists, so nothing could reach CAD/BOM/spec export.
    for proj in (bundle.p1_project, bundle.p2_project):
        assert all(infer_part_category(p) not in COMBAT_PART_CATEGORIES for p in proj.design.parts)


def test_cb09b_share_link_roundtrip_and_h1_platform(bundle: CB09bNavalDuelHaloBundle):
    """GD-05 recorded replay link carries the duel trajectory, A-win verdict summary, and the safety disclaimer."""
    plat = bundle.platform.model_dump(mode="json")
    for comp in ("os", "cpu", "image_digest", "engine", "runtime", "core_build", "compute", "threads"):
        assert comp in plat
    rt, mode, decoded, _meta = ShareLinkCodec().parse_replay_url(bundle.share_urls.web_url)
    assert rt is ClientRuntime.WEB
    assert mode is ReplayMode.RECORDED_REPLAY
    assert decoded.planet == "earth"
    assert decoded.trajectory is not None
    assert decoded.trajectory.hash == bundle.nominal_match.trajectory.hash
    assert decoded.verdict is not None
    v = bundle.combat_verdict
    assert decoded.verdict.n_samples == v.n_runs
    assert decoded.verdict.n_met == v.p1_wins
    assert decoded.verdict.p_success == v.p1_rate.rate
    assert decoded.verdict.platform == bundle.platform
    assert COMBAT_HALO_DISCLAIMER in decoded.labels
    assert SHARE_VERDICT_MAPPING_LABEL in decoded.labels


def test_cb09b_v4_presentation_edits_keep_trajectory_and_guards_catch_tampering(
    bundle: CB09bNavalDuelHaloBundle,
):
    """V4: copy/timing/camera edits keep the recorded duel hash; tampering and forbidden copy fail verification."""
    edited, report = audit_cb09b_v4_presentation_edit(
        bundle,
        question_text="같은 바다, 다른 뱃머리: 어느 쪽 결합부가 버틸까?",
        segment_durations_s={"attempt": 15.0},
        camera_presets={"attempt": "preset-chase"},
    )
    assert report.passed is True
    assert report.presentation_changed is True
    assert report.physics_unchanged is True
    assert edited.trajectory_hash == bundle.manifest.trajectory_hash
    assert verify_cb09b_naval_duel_halo(bundle, manifest=edited).passed is True

    tampered = edited.model_copy(update={"trajectory_hash": "sha256:" + "0" * 64})
    bad = verify_cb09b_naval_duel_halo(bundle, manifest=tampered)
    assert bad.passed is False and bad.v4_trajectory_integrity_ok is False

    with pytest.raises(PvpError, match="금지 문구"):
        audit_cb09b_v4_presentation_edit(bundle, question_text="폭약을 실은 배로 실전 성능 검증")
    forbidden = bundle.manifest.model_copy(update={"question_text": "이 배의 실전 성능 검증"})
    forbidden_report = verify_cb09b_naval_duel_halo(bundle, manifest=forbidden)
    assert forbidden_report.passed is False
    assert forbidden_report.safety_no_forbidden_ok is False


def test_cb09b_same_platform_replay_matches_and_other_platform_is_not_comparable(
    bundle: CB09bNavalDuelHaloBundle,
    cache: PartCache,
):
    """H2/H5: replaying the nominal duel on the same platform matches bit for bit; another tag is not comparable."""
    rerun, cmp = replay_cb09b_nominal_duel(bundle, cache=cache)
    assert cmp is TrajectoryComparison.MATCH
    assert rerun.replay_hash == bundle.nominal_match.replay_hash

    prior = bundle.nominal_match.trajectory
    other = prior.model_copy(
        update={"platform": prior.platform.model_copy(update={"os": prior.platform.os.model_copy(update={"kind": "darwin"})})}
    )
    assert compare_trajectories(prior, other) is TrajectoryComparison.NOT_COMPARABLE


def test_cb09b_rejects_single_duel_verdict_sinking_boats_and_dry_arena():
    """V1 and model scope: n=1 is never a verdict, hulls must float, and the naval session needs water."""
    with pytest.raises(ValueError, match="n_runs >= 2"):
        build_cb09b_naval_duel_halo(n_runs=1)
    with pytest.raises(ValueError, match="floats"):
        build_cb09b_naval_boat(hull_density_ratio=1.2, rated_thrust_n=1000.0, bow_break_threshold_n=1000.0)
    a, b = build_cb09b_naval_boats()
    with pytest.raises(PvpError, match="water column"):
        NavalDuelSession(a, b, waters=())
