"""Tests for V-01 Halo Episode 1: Rocket Car across Earth, Mars, and the Moon (issue #233).

Run with:
    uv run pytest packages/judge/tests/test_halo_v01.py -q
    uv run pytest packages/judge/tests/test_halo_v01.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import pytest
from kinetra_core import (
    BODY_IDS,
    Badge,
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
from kinetra_judge.halo_v01 import (
    DEFAULT_V01_DURATION_S,
    DEFAULT_V01_SEED,
    FORBIDDEN_HALO_PHRASES,
    FORBIDDEN_TRADEMARK_TERMS,
    HALO_SEGMENT_IDS,
    L3_CAPTION_LINE,
    L3_EMPTY_LABEL,
    ORIGINAL_CHASSIS_NO_TRADEMARK_LABEL,
    PLATFORM_TAG_H1_COMPONENTS,
    PREVIEW_NOT_VERDICT_LABEL,
    SAMPLE_OF_MANY_LABEL,
    V01_EPISODE_ID,
    V01_PLANET_ORDER,
    V01_STARTER_ID,
    HaloSegmentId,
    V01HaloCaptionLine,
    V01RocketCarHaloBundle,
    audit_v4_presentation_edit,
    build_v01_rocket_car_goal,
    build_v01_rocket_car_halo,
    compare_v01_halo_bundles,
    verify_v01_rocket_car_halo,
)
from kinetra_judge.mc import VerdictComparison, wilson_ci


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def v01_bundle(shared_cache: PartCache) -> V01RocketCarHaloBundle:
    """Real MuJoCo V-01 Episode 1 bundle across Earth, Mars, and the Moon (`n_samples=4`)."""
    return build_v01_rocket_car_halo(
        seed=DEFAULT_V01_SEED,
        n_samples=4,
        duration_s=DEFAULT_V01_DURATION_S,
        cache=shared_cache,
    )


def test_v01_runs_real_mujoco_across_three_planets_with_body_data(
    v01_bundle: V01RocketCarHaloBundle,
):
    """All three planets run real MuJoCo simulations using data/bodies/*.json (zero hardcoded constants)."""
    assert v01_bundle.episode_id == V01_EPISODE_ID
    assert v01_bundle.starter_id == V01_STARTER_ID
    assert tuple(v01_bundle.planets.keys()) == V01_PLANET_ORDER == BODY_IDS
    assert v01_bundle.verification.passed is True, v01_bundle.verification.violations
    assert v01_bundle.total_wall_time_s > 0.0

    for planet in BODY_IDS:
        body = load_body(planet)
        res = v01_bundle.planets[planet]
        # Planet constants match data/bodies/*.json exactly
        assert res.physics.gravity_m_per_s2 == body.gravity.value
        assert res.physics.atmosphere_density_kg_per_m3 == body.atmosphere_density.value
        assert res.physics.ground_friction_nominal == body.ground_friction.value.value
        assert res.physics.ground_friction_low == body.ground_friction.distribution.low
        assert res.physics.ground_friction_high == body.ground_friction.distribution.high
        assert res.physics.l0_twr_grade == "L0"
        assert res.physics.l0_twr_ratio > 0.0

        # Real recorded preview run is explicitly NOT a verdict (V1)
        prev = res.nominal_preview
        assert prev.is_verdict is False
        assert prev.badge == "sim"
        assert prev.honesty_label == PREVIEW_NOT_VERDICT_LABEL
        assert prev.end_reason == "completed"
        assert prev.frame_count == prev.last_tick + 1
        assert prev.final_x_m > prev.start_x_m + 1.5
        assert prev.max_speed_m_s > 1.0
        assert prev.elapsed_wall_s > 0.0
        assert prev.within_uniform_gravity_scope is True

        # Canonical starter replay hash and zero placement errors
        assert res.project_hash == res.starter_expected_project_hash
        assert res.placement_finding_count == 0

    # Physical cross-planet ordering: Earth gravity > Mars gravity > Moon gravity
    e, m, moon = (v01_bundle.planets[p] for p in BODY_IDS)
    assert e.physics.gravity_m_per_s2 > m.physics.gravity_m_per_s2 > moon.physics.gravity_m_per_s2
    # Lower atmospheric drag & gravity on Mars/Moon yield greater forward displacement than Earth
    assert moon.nominal_preview.final_x_m > m.nominal_preview.final_x_m > e.nominal_preview.final_x_m
    # Distinct trajectory SHA-256 hashes across all three planets
    assert len({e.nominal_preview.trajectory.hash, m.nominal_preview.trajectory.hash, moon.nominal_preview.trajectory.hash}) == 3


def test_v01_honest_verdicts_wilson_ci_assumptions_and_w06_labels(
    v01_bundle: V01RocketCarHaloBundle,
):
    """V1: every planet has an honest Monte Carlo verdict (n >= 2), 95% Wilson CI, key assumptions, and W-06 labels."""
    for planet in BODY_IDS:
        res = v01_bundle.planets[planet]
        v = res.verdict
        assert v.badge == "sim"
        assert v.ci_method == "wilson_95"
        assert v.n_samples == 4
        assert v.n_met + v.n_failed + v.n_undetermined == v.n_samples
        assert v.sampled == ("ground_friction", "thruster_rated_thrust")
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
        assert {"ground_friction", "thruster_rated_thrust"} <= keys
        assert all(row.source_ref.strip() for row in res.key_assumptions)
        assert all(row.sampled_in_verdict for row in res.key_assumptions if row.key in v.sampled)


def test_v01_four_segment_halo_manifest_captions_and_no_trademarks(
    v01_bundle: V01RocketCarHaloBundle,
):
    """Fixed 4-segment manifest embeds p_success, CI, key assumptions, L3 notice, H1 PlatformTag, zero trademarks."""
    manifest = v01_bundle.manifest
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

    # Attempt segment carries "표본 중 하나" & "1회 실행. 판정이 아닙니다"
    attempt_texts = " ".join(c.text for c in seg_by_id[HaloSegmentId.ATTEMPT].captions)
    assert SAMPLE_OF_MANY_LABEL in attempt_texts
    assert PREVIEW_NOT_VERDICT_LABEL in attempt_texts

    # Verdict reveal carries p_success, 95% Wilson CI, assumptions, W-06 gravity label, H1 platform tag, L3
    reveal_lines = seg_by_id[HaloSegmentId.VERDICT_REVEAL].captions
    reveal_texts = " ".join(c.text for c in reveal_lines)
    assert "p_success" in reveal_texts
    assert "95% Wilson CI" in reveal_texts
    assert UNIFORM_GRAVITY_LABEL in reveal_texts
    assert "플랫폼 태그(H1)" in reveal_texts
    assert L3_CAPTION_LINE in reveal_texts
    assert any(c.role == "assumption" for c in reveal_lines)

    # End card carries L3 notice & original chassis notice
    end_texts = " ".join(c.text for c in seg_by_id[HaloSegmentId.END_CARD].captions)
    assert L3_EMPTY_LABEL in end_texts
    assert ORIGINAL_CHASSIS_NO_TRADEMARK_LABEL in end_texts

    # Zero forbidden V1 overclaiming phrases or third-party trademarks
    joined = "\n".join(all_texts).casefold()
    for phrase in FORBIDDEN_HALO_PHRASES:
        assert phrase.casefold() not in joined
    for brand in FORBIDDEN_TRADEMARK_TERMS:
        assert brand.casefold() not in joined


def test_v01_h1_platform_tag_and_share_link_roundtrip(
    v01_bundle: V01RocketCarHaloBundle,
):
    """H1 8-component PlatformTag is identical across all planets and survives GD-05 share-link round-trip."""
    plat_dict = v01_bundle.platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        assert comp in plat_dict

    codec = ShareLinkCodec()
    for planet in BODY_IDS:
        res = v01_bundle.planets[planet]
        assert res.verdict.platform == v01_bundle.platform
        assert res.nominal_preview.trajectory.platform == v01_bundle.platform

        rt, mode, decoded, _meta = codec.parse_replay_url(res.share_urls.web_url)
        assert rt is ClientRuntime.WEB
        assert mode is ReplayMode.RECORDED_REPLAY
        assert decoded.planet == planet
        assert decoded.project_hash == res.project_hash
        assert decoded.verdict is not None
        assert decoded.verdict.platform == v01_bundle.platform
        assert decoded.verdict.p_success == res.verdict.p_success
        assert decoded.trajectory is not None
        assert decoded.trajectory.hash == res.nominal_preview.trajectory.hash
        assert decoded.trajectory.platform == v01_bundle.platform


def test_v01_v4_presentation_edit_preserves_trajectory_hashes_and_detects_tampering(
    v01_bundle: V01RocketCarHaloBundle,
):
    """V4: editing question copy, segment durations, and camera presets leaves all trajectory hashes identical."""
    edited_manifest, edit_report = audit_v4_presentation_edit(
        v01_bundle,
        question_text="로켓 자동차가 세 행성에서 2.09 m 이상 달릴 확률은 얼마일까?",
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
    recheck = verify_v01_rocket_car_halo(v01_bundle, manifest=edited_manifest)
    assert recheck.passed is True

    # Tampering a trajectory hash in the manifest is caught immediately by verify_v01_rocket_car_halo
    tampered_hashes = dict(edited_manifest.trajectory_hashes)
    tampered_hashes["mars"] = "sha256:" + ("0" * 64)
    tampered_manifest = edited_manifest.model_copy(update={"trajectory_hashes": tampered_hashes})
    tampered_report = verify_v01_rocket_car_halo(v01_bundle, manifest=tampered_manifest)
    assert tampered_report.passed is False
    assert tampered_report.v4_trajectory_integrity_ok is False
    assert any("mars" in v for v in tampered_report.violations)


def test_v01_same_platform_determinism_and_cross_platform_not_comparable(
    v01_bundle: V01RocketCarHaloBundle,
    shared_cache: PartCache,
):
    """A0-05 H2/H5: same-process rerun matches bit-for-bit; differing PlatformTag reports NOT_COMPARABLE."""
    rerun = build_v01_rocket_car_halo(
        seed=DEFAULT_V01_SEED,
        n_samples=4,
        duration_s=DEFAULT_V01_DURATION_S,
        cache=shared_cache,
    )
    same_cmp = compare_v01_halo_bundles(v01_bundle, rerun)
    assert same_cmp.same_platform is True
    assert same_cmp.all_matched is True
    for planet in BODY_IDS:
        assert same_cmp.trajectory_comparisons[planet] is TrajectoryComparison.MATCH
        assert same_cmp.verdict_comparisons[planet].status is VerdictComparison.MATCH

    # Simulate a differing PlatformTag (e.g. macOS arm64) and verify H2/H5 NOT_COMPARABLE honesty
    other_platform = v01_bundle.platform.model_copy(
        update={
            "os": v01_bundle.platform.os.model_copy(update={"kind": "darwin"}),
            "cpu": v01_bundle.platform.cpu.model_copy(update={"architecture": "arm64"}),
        }
    )
    other_planets = {}
    for planet in BODY_IDS:
        res = v01_bundle.planets[planet]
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
    other_manifest = v01_bundle.manifest.model_copy(update={"platform": other_platform})
    other_bundle = v01_bundle.model_copy(
        update={"platform": other_platform, "planets": other_planets, "manifest": other_manifest}
    )

    cross_cmp = compare_v01_halo_bundles(v01_bundle, other_bundle)
    assert cross_cmp.same_platform is False
    assert cross_cmp.all_matched is False
    for planet in BODY_IDS:
        assert cross_cmp.trajectory_comparisons[planet] is TrajectoryComparison.NOT_COMPARABLE
        assert cross_cmp.verdict_comparisons[planet].status is VerdictComparison.NOT_COMPARABLE
        assert "platform" in cross_cmp.verdict_comparisons[planet].differs


def test_v01_rejects_single_sample_verdict_and_forbidden_copy(
    v01_bundle: V01RocketCarHaloBundle,
):
    """V1: refuses n_samples < 2, refuses disableable locked captions, and flags forbidden/trademark copy."""
    with pytest.raises(ValueError, match="n_samples >= 2"):
        build_v01_rocket_car_halo(n_samples=1)

    with pytest.raises(ValidationError, match="cannot be disableable"):
        V01HaloCaptionLine(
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
        v01_bundle,
        question_text="이 로켓 자동차는 현실과 동일하게 성공 확인을 보장한다",
    )
    bad_report = verify_v01_rocket_car_halo(v01_bundle, manifest=bad_manifest)
    assert bad_report.passed is False
    assert bad_report.v1_no_forbidden_phrases_ok is False

    # External trademark name in question text is caught by verifier
    brand_manifest, _ = audit_v4_presentation_edit(
        v01_bundle,
        question_text="Tesla Roadster 스타일 로켓 자동차",
    )
    brand_report = verify_v01_rocket_car_halo(v01_bundle, manifest=brand_manifest)
    assert brand_report.passed is False
    assert brand_report.v5_original_no_trademark_ok is False


def test_v01_supports_not_found_in_budget_honestly(shared_cache: PartCache):
    """V1 asymmetry: unreachable target produces honest NOT_FOUND_IN_BUDGET (weak evidence) with failure caption."""
    hard_goal = build_v01_rocket_car_goal(target_min_x_m=50.0, target_max_x_m=100.0)
    hard_bundle = build_v01_rocket_car_halo(
        seed=DEFAULT_V01_SEED,
        n_samples=2,
        duration_s=1.0,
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
