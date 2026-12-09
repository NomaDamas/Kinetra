"""Tests for V-02 Halo Episode 2: Rover Climbing across Earth, Mars, and the Moon (issue #234).

Run with:
    uv run pytest packages/judge/tests/test_halo_v02.py -q
    uv run pytest packages/judge/tests/test_halo_v02.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import math

import pytest
from kinetra_core import (
    BODY_IDS,
    TrajectoryComparison,
    load_body,
)
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.export.share_link import ClientRuntime, ReplayMode, ShareLinkCodec
from kinetra_engine.parts import PartCache
from pydantic import ValidationError

from kinetra_judge.asymmetry import VerdictCategory
from kinetra_judge.halo_v02 import (
    DEFAULT_V02_DURATION_S,
    DEFAULT_V02_SEED,
    FORBIDDEN_HALO_PHRASES,
    FORBIDDEN_TRADEMARK_TERMS,
    HALO_SEGMENT_IDS,
    L3_CAPTION_LINE,
    L3_EMPTY_LABEL,
    ORIGINAL_ROVER_NO_TRADEMARK_LABEL,
    PLATFORM_TAG_H1_COMPONENTS,
    PREVIEW_NOT_VERDICT_LABEL,
    SAMPLE_OF_MANY_LABEL,
    V02_EPISODE_ID,
    V02_PLANET_ORDER,
    V02_RAMP_PROP_ID,
    V02_STARTER_ID,
    HaloSegmentId,
    V02HaloCaptionLine,
    V02RoverHaloBundle,
    audit_v4_presentation_edit,
    build_v02_rover_climb_goal,
    build_v02_rover_halo,
    compare_turnaround_vs_episode1,
    compare_v02_halo_bundles,
    verify_v02_rover_halo,
)
from kinetra_judge.mc import VerdictComparison, wilson_ci


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def v02_bundle(shared_cache: PartCache) -> V02RoverHaloBundle:
    """Real MuJoCo V-02 Episode 2 rover climbing bundle across Earth, Mars, and the Moon (`n_samples=4`)."""
    return build_v02_rover_halo(
        seed=DEFAULT_V02_SEED,
        n_samples=4,
        duration_s=DEFAULT_V02_DURATION_S,
        cache=shared_cache,
    )


def test_v02_runs_real_mujoco_rover_climb_across_three_planets_with_body_data(
    v02_bundle: V02RoverHaloBundle,
):
    """All three planets run real MuJoCo rover climbing simulations using data/bodies/*.json (zero hardcoded constants)."""
    assert v02_bundle.episode_id == V02_EPISODE_ID
    assert v02_bundle.starter_id == V02_STARTER_ID
    assert tuple(v02_bundle.planets.keys()) == V02_PLANET_ORDER == BODY_IDS
    assert v02_bundle.verification.passed is True, v02_bundle.verification.violations
    assert v02_bundle.verification.rover_climb_elevation_observed_ok is True
    assert v02_bundle.total_wall_time_s > 0.0

    # Ramp geometry & L0 static tipover check come directly from the canonical starter
    assert v02_bundle.ramp.prop_id == V02_RAMP_PROP_ID
    assert v02_bundle.ramp.incline_rad == pytest.approx(0.2)
    assert v02_bundle.ramp.length_m == pytest.approx(3.0)
    assert v02_bundle.static_tipover.l0_grade == "L0"
    assert v02_bundle.static_tipover.stable_on_flat_ground is True
    assert v02_bundle.static_tipover.ramp_incline_within_static_tipover is True

    for planet in BODY_IDS:
        body = load_body(planet)
        res = v02_bundle.planets[planet]
        # Planet constants match data/bodies/*.json exactly
        assert res.physics.gravity_m_per_s2 == body.gravity.value
        assert res.physics.atmosphere_density_kg_per_m3 == body.atmosphere_density.value
        assert res.physics.ground_friction_nominal == body.ground_friction.value.value
        assert res.physics.ground_friction_low == body.ground_friction.distribution.low
        assert res.physics.ground_friction_high == body.ground_friction.distribution.high
        assert res.physics.l0_grade == "L0"
        expected_weight = v02_bundle.static_tipover.mass_kg * body.gravity.value
        assert res.physics.rover_weight_n == pytest.approx(expected_weight)
        assert res.physics.ramp_parallel_gravity_n == pytest.approx(
            expected_weight * math.sin(v02_bundle.ramp.incline_rad)
        )
        assert res.physics.ramp_normal_force_n == pytest.approx(
            expected_weight * math.cos(v02_bundle.ramp.incline_rad)
        )

        # Real recorded preview run is explicitly NOT a verdict (V1)
        prev = res.nominal_preview
        assert prev.is_verdict is False
        assert prev.badge == "sim"
        assert prev.honesty_label == PREVIEW_NOT_VERDICT_LABEL
        assert prev.end_reason == "completed"
        assert prev.frame_count == prev.last_tick + 1
        assert prev.final_x_m > prev.start_x_m + 1.5
        assert prev.elevation_gain_m > 0.25
        assert prev.max_z_m > prev.start_z_m + 0.25
        assert prev.max_speed_m_s > 0.5
        assert prev.elapsed_wall_s > 0.0
        assert prev.within_uniform_gravity_scope is True

        # Canonical starter replay hash and zero placement errors
        assert res.project_hash == res.starter_expected_project_hash
        assert res.placement_finding_count == 0

    # Physical cross-planet ordering: Earth gravity > Mars gravity > Moon gravity
    # Higher normal force on Earth yields higher traction on the 0.2 rad ramp than Mars > Moon
    e, m, moon = (v02_bundle.planets[p] for p in BODY_IDS)
    assert e.physics.gravity_m_per_s2 > m.physics.gravity_m_per_s2 > moon.physics.gravity_m_per_s2
    assert e.nominal_preview.final_x_m > m.nominal_preview.final_x_m > moon.nominal_preview.final_x_m
    assert e.nominal_preview.elevation_gain_m > m.nominal_preview.elevation_gain_m > moon.nominal_preview.elevation_gain_m
    # Distinct trajectory SHA-256 hashes across all three planets
    assert len({e.nominal_preview.trajectory.hash, m.nominal_preview.trajectory.hash, moon.nominal_preview.trajectory.hash}) == 3


def test_v02_honest_verdicts_wilson_ci_assumptions_and_w06_labels(
    v02_bundle: V02RoverHaloBundle,
):
    """V1: every planet has an honest Monte Carlo verdict (n >= 2), 95% Wilson CI, key assumptions, and W-06 labels."""
    for planet in BODY_IDS:
        res = v02_bundle.planets[planet]
        v = res.verdict
        assert v.badge == "sim"
        assert v.ci_method == "wilson_95"
        assert v.n_samples == 4
        assert v.n_met + v.n_failed + v.n_undetermined == v.n_samples
        assert v.sampled == ("ground_friction", "chassis_length")
        assert v.not_applied == ()

        determined = v.n_met + v.n_failed
        assert determined == v.n_samples
        assert v.p_success == pytest.approx(v.n_met / determined)
        expected_lo, expected_hi = wilson_ci(v.n_met, determined)
        assert (v.ci_low, v.ci_high) == (expected_lo, expected_hi)

        # J-01d asymmetry matches observed sample counts honestly
        expected_cat = VerdictCategory.FEASIBLE_FOUND if v.n_met > 0 else VerdictCategory.NOT_FOUND_IN_BUDGET
        assert res.asymmetry.category is expected_cat
        assert res.asymmetry.is_verdict is True
        assert res.asymmetry.platform == v.platform

        # W-06 uniform gravity label & out-of-model disclosures always present
        assert UNIFORM_GRAVITY_LABEL in res.model_labels
        assert GRAVITY_OUT_OF_MODEL_ITEM in res.out_of_model_disclosures

        # Key assumptions carry V5 badges, distributions, and non-empty sources
        keys = {row.key for row in res.key_assumptions}
        assert {"ground_friction", "chassis_length"} <= keys
        assert all(row.source_ref.strip() for row in res.key_assumptions)
        assert all(row.sampled_in_verdict for row in res.key_assumptions if row.key in v.sampled)

    # Traction-limited low-gravity climb: Earth achieves >= Mars >= Moon success probability
    e_p = v02_bundle.planets["earth"].verdict.p_success
    m_p = v02_bundle.planets["mars"].verdict.p_success
    moon_p = v02_bundle.planets["moon"].verdict.p_success
    assert e_p is not None and m_p is not None and moon_p is not None
    assert e_p >= m_p >= moon_p
    # On Moon in 3.0 s, traction limits climb below the target zone -> honest NOT_FOUND_IN_BUDGET (weak evidence)
    moon_asym = v02_bundle.planets["moon"].asymmetry
    assert moon_asym.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert moon_asym.is_weak_evidence is True
    assert moon_asym.proves_impossibility is False


def test_v02_four_segment_halo_manifest_captions_and_no_trademarks(
    v02_bundle: V02RoverHaloBundle,
):
    """Fixed 4-segment manifest embeds p_success, CI, key assumptions, L3 notice, H1 PlatformTag, zero trademarks."""
    manifest = v02_bundle.manifest
    assert tuple(seg.id.value for seg in manifest.segments) == HALO_SEGMENT_IDS
    assert manifest.total_duration_s == pytest.approx(sum(s.duration_s for s in manifest.segments))

    # Timings are contiguous from 0 to total_duration_s
    cursor = 0.0
    for seg in manifest.segments:
        assert seg.start_s == pytest.approx(cursor)
        assert seg.end_s == pytest.approx(cursor + seg.duration_s)
        cursor = seg.end_s

    seg_by_id = {s.id: s for s in manifest.segments}
    all_lines = [line for seg in manifest.segments for line in seg.captions]
    all_texts = [line.text for line in all_lines]

    # Mandatory V1 captions cannot be disabled
    for line in all_lines:
        if line.role != "question":
            assert line.locked is True
            assert line.disableable is False
            assert line.lock_reason is not None

    # Attempt segment carries "표본 중 하나", "1회 실행. 판정이 아닙니다", and Moon failure observation
    attempt_lines = seg_by_id[HaloSegmentId.ATTEMPT].captions
    attempt_texts = " ".join(c.text for c in attempt_lines)
    assert SAMPLE_OF_MANY_LABEL in attempt_texts
    assert PREVIEW_NOT_VERDICT_LABEL in attempt_texts
    assert any(c.role == "failure_cause" for c in attempt_lines)

    # Verdict reveal carries p_success, 95% Wilson CI, assumptions, W-06 gravity label, H1 platform tag, L3
    reveal_lines = seg_by_id[HaloSegmentId.VERDICT_REVEAL].captions
    reveal_texts = " ".join(c.text for c in reveal_lines)
    assert "p_success" in reveal_texts
    assert "95% Wilson CI" in reveal_texts
    assert UNIFORM_GRAVITY_LABEL in reveal_texts
    assert "플랫폼 태그(H1)" in reveal_texts
    assert L3_CAPTION_LINE in reveal_texts
    assert any(c.role == "assumption" for c in reveal_lines)

    # End card carries L3 notice & original rover notice
    end_texts = " ".join(c.text for c in seg_by_id[HaloSegmentId.END_CARD].captions)
    assert L3_EMPTY_LABEL in end_texts
    assert ORIGINAL_ROVER_NO_TRADEMARK_LABEL in end_texts

    # Zero forbidden V1 overclaiming phrases or third-party trademarks
    joined = "\n".join(all_texts).casefold()
    for phrase in FORBIDDEN_HALO_PHRASES:
        assert phrase.casefold() not in joined
    for brand in FORBIDDEN_TRADEMARK_TERMS:
        assert brand.casefold() not in joined


def test_v02_h1_platform_tag_and_share_link_roundtrip(
    v02_bundle: V02RoverHaloBundle,
):
    """H1 8-component PlatformTag is identical across all planets and survives GD-05 share-link round-trip."""
    plat_dict = v02_bundle.platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        assert comp in plat_dict

    codec = ShareLinkCodec()
    for planet in BODY_IDS:
        res = v02_bundle.planets[planet]
        assert res.verdict.platform == v02_bundle.platform
        assert res.nominal_preview.trajectory.platform == v02_bundle.platform

        rt, mode, decoded, _meta = codec.parse_replay_url(res.share_urls.web_url)
        assert rt is ClientRuntime.WEB
        assert mode is ReplayMode.RECORDED_REPLAY
        assert decoded.planet == planet
        assert decoded.project_hash == res.project_hash
        assert decoded.verdict is not None
        assert decoded.verdict.platform == v02_bundle.platform
        assert decoded.verdict.p_success == res.verdict.p_success
        assert decoded.trajectory is not None
        assert decoded.trajectory.hash == res.nominal_preview.trajectory.hash
        assert decoded.trajectory.platform == v02_bundle.platform


def test_v02_v4_presentation_edit_preserves_trajectory_hashes_and_detects_tampering(
    v02_bundle: V02RoverHaloBundle,
):
    """V4: editing question copy, segment durations, and camera presets leaves all trajectory hashes identical."""
    edited_manifest, edit_report = audit_v4_presentation_edit(
        v02_bundle,
        question_text="4륜 로버가 0.2 rad 경사로를 지구·화성·달에서 3초 안에 오를 확률은 얼마일까?",
        segment_durations_s={"question": 4.0, "attempt": 10.0, "verdict_reveal": 7.0, "end_card": 3.0},
        camera_presets={"question": "preset-wide", "attempt": "preset-chase"},
    )
    assert edit_report.passed is True
    assert edit_report.presentation_changed is True
    assert edit_report.physics_unchanged is True
    assert edit_report.mismatched_planets == ()
    assert edit_report.before_manifest_hash != edit_report.after_manifest_hash
    assert edit_report.before_trajectory_hashes == edit_report.after_trajectory_hashes

    # Re-running full verification on edited manifest still passes
    recheck = verify_v02_rover_halo(v02_bundle, manifest=edited_manifest)
    assert recheck.passed is True

    # Tampering a trajectory hash in the manifest is caught immediately by verify_v02_rover_halo
    tampered_hashes = dict(edited_manifest.trajectory_hashes)
    tampered_hashes["moon"] = "sha256:" + ("0" * 64)
    tampered_manifest = edited_manifest.model_copy(update={"trajectory_hashes": tampered_hashes})
    tampered_report = verify_v02_rover_halo(v02_bundle, manifest=tampered_manifest)
    assert tampered_report.passed is False
    assert tampered_report.v4_trajectory_integrity_ok is False
    assert any("moon" in v for v in tampered_report.violations)


def test_v02_same_platform_determinism_and_cross_platform_not_comparable(
    v02_bundle: V02RoverHaloBundle,
    shared_cache: PartCache,
):
    """A0-05 H2/H5: same-process rerun matches bit-for-bit; differing PlatformTag reports NOT_COMPARABLE."""
    rerun = build_v02_rover_halo(
        seed=DEFAULT_V02_SEED,
        n_samples=4,
        duration_s=DEFAULT_V02_DURATION_S,
        cache=shared_cache,
    )
    same_cmp = compare_v02_halo_bundles(v02_bundle, rerun)
    assert same_cmp.same_platform is True
    assert same_cmp.all_matched is True
    for planet in BODY_IDS:
        assert same_cmp.trajectory_comparisons[planet] is TrajectoryComparison.MATCH
        assert same_cmp.verdict_comparisons[planet].status is VerdictComparison.MATCH

    # Simulate a differing PlatformTag (e.g. macOS arm64) and verify H2/H5 NOT_COMPARABLE honesty
    other_platform = v02_bundle.platform.model_copy(
        update={
            "os": v02_bundle.platform.os.model_copy(update={"kind": "darwin"}),
            "cpu": v02_bundle.platform.cpu.model_copy(update={"architecture": "arm64"}),
        }
    )
    other_planets = {}
    for planet in BODY_IDS:
        res = v02_bundle.planets[planet]
        other_traj = res.nominal_preview.trajectory.model_copy(update={"platform": other_platform})
        other_prev = res.nominal_preview.model_copy(update={"trajectory": other_traj})
        other_verdict = res.verdict.model_copy(update={"platform": other_platform})
        other_asym = res.asymmetry.model_copy(update={"verdict": other_verdict, "platform": other_platform})
        other_planets[planet] = res.model_copy(
            update={
                "nominal_preview": other_prev,
                "verdict": other_verdict,
                "asymmetry": other_asym,
            }
        )
    other_manifest = v02_bundle.manifest.model_copy(update={"platform": other_platform})
    other_bundle = v02_bundle.model_copy(
        update={"platform": other_platform, "planets": other_planets, "manifest": other_manifest}
    )

    cross_cmp = compare_v02_halo_bundles(v02_bundle, other_bundle)
    assert cross_cmp.same_platform is False
    assert cross_cmp.all_matched is False
    for planet in BODY_IDS:
        assert cross_cmp.trajectory_comparisons[planet] is TrajectoryComparison.NOT_COMPARABLE
        assert cross_cmp.verdict_comparisons[planet].status is VerdictComparison.NOT_COMPARABLE
        assert "platform" in cross_cmp.verdict_comparisons[planet].differs


def test_v02_turnaround_recording_and_episode1_comparison(
    v02_bundle: V02RoverHaloBundle,
):
    """Issue #234 DoD: turnaround times are measured per planet and honestly compared against Episode 1 baseline."""
    tr = v02_bundle.turnaround
    assert tr.total_wall_time_s == v02_bundle.total_wall_time_s
    assert tuple(tr.preview_wall_time_by_planet_s.keys()) == BODY_IDS
    assert tuple(tr.verdict_wall_time_by_planet_s.keys()) == BODY_IDS
    assert tr.baseline_episode1_wall_time_s is None
    assert tr.faster_than_episode1 is None

    slower_baseline = tr.total_wall_time_s + 5.0
    faster_cmp = compare_turnaround_vs_episode1(tr, episode1_wall_time_s=slower_baseline)
    assert faster_cmp.faster_than_episode1 is True
    assert faster_cmp.delta_vs_episode1_s == pytest.approx(-5.0)
    assert "단축" in faster_cmp.note

    faster_baseline = max(0.01, tr.total_wall_time_s * 0.5)
    slower_cmp = compare_turnaround_vs_episode1(tr, episode1_wall_time_s=faster_baseline)
    assert slower_cmp.faster_than_episode1 is False
    assert slower_cmp.delta_vs_episode1_s > 0.0
    assert "단축 미달" in slower_cmp.note

    with pytest.raises(ValueError, match="finite and > 0"):
        compare_turnaround_vs_episode1(tr, episode1_wall_time_s=0.0)


def test_v02_rejects_single_sample_verdict_and_forbidden_copy(
    v02_bundle: V02RoverHaloBundle,
):
    """V1: refuses n_samples < 2, refuses disableable locked captions, and flags forbidden/trademark copy."""
    with pytest.raises(ValueError, match="n_samples >= 2"):
        build_v02_rover_halo(n_samples=1)

    with pytest.raises(ValidationError, match="cannot be disableable"):
        V02HaloCaptionLine(
            id="bad-caption",
            segment_id=HaloSegmentId.VERDICT_REVEAL,
            role="l3_notice",
            text=L3_CAPTION_LINE,
            editable=False,
            locked=True,
            disableable=True,
            lock_reason="locked",
        )

    # Forbidden V1 overclaiming phrase in question text is caught by verifier
    bad_manifest, _ = audit_v4_presentation_edit(
        v02_bundle,
        question_text="이 로버는 현실과 동일하게 성공 확인을 보장한다",
    )
    bad_report = verify_v02_rover_halo(v02_bundle, manifest=bad_manifest)
    assert bad_report.passed is False
    assert bad_report.v1_no_forbidden_phrases_ok is False

    # External rover trademark name in question text is caught by verifier
    brand_manifest, _ = audit_v4_presentation_edit(
        v02_bundle,
        question_text="Perseverance 로버 경사로 등판 비교",
    )
    brand_report = verify_v02_rover_halo(v02_bundle, manifest=brand_manifest)
    assert brand_report.passed is False
    assert brand_report.v5_original_no_trademark_ok is False


def test_v02_supports_custom_unreachable_climb_goal_honestly(shared_cache: PartCache):
    """V1 asymmetry: unreachable climb target produces honest NOT_FOUND_IN_BUDGET across all three planets."""
    hard_goal = build_v02_rover_climb_goal(climb_min_x_m=20.0, climb_max_x_m=30.0, climb_min_z_m=5.0, climb_max_z_m=10.0)
    hard_bundle = build_v02_rover_halo(
        seed=DEFAULT_V02_SEED,
        n_samples=2,
        duration_s=1.5,
        goal=hard_goal,
        cache=shared_cache,
    )
    assert hard_bundle.verification.passed is True, hard_bundle.verification.violations
    for planet in BODY_IDS:
        res = hard_bundle.planets[planet]
        assert res.verdict.n_met == 0
        assert res.verdict.p_success == 0.0
        assert res.asymmetry.category is VerdictCategory.NOT_FOUND_IN_BUDGET
        assert res.asymmetry.is_weak_evidence is True
        assert res.asymmetry.proves_impossibility is False

    attempt_seg = next(s for s in hard_bundle.manifest.segments if s.id is HaloSegmentId.ATTEMPT)
    assert any(c.role == "failure_cause" for c in attempt_seg.captions)
