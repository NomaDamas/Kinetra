"""Tests for FL-05c Demo Halo: Earth Ocean Boat Navigation & Mars Declared-Water Comparison (issue #304).

Run with:
    uv run pytest packages/judge/tests/test_halo_fl05c.py -q
    uv run pytest packages/judge/tests/test_halo_fl05c.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import pytest
from kinetra_core import (
    Badge,
    TrajectoryComparison,
    load_body,
    load_liquid,
)
from kinetra_core.liquid_guard import (
    NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
    UNVERIFIED_TAG_KO,
)
from kinetra_engine.compiler.gravity_label import (
    GRAVITY_OUT_OF_MODEL_ITEM,
    UNIFORM_GRAVITY_LABEL,
)
from kinetra_engine.export.share_link import ClientRuntime, ReplayMode, ShareLinkCodec
from kinetra_engine.fluid.model_labels import (
    FLUID_ADDED_MASS_LABEL,
    FLUID_BUOYANCY_LABEL,
    FLUID_OUT_OF_MODEL_HEADING,
    FLUID_OUT_OF_MODEL_ITEMS,
    FLUID_OUT_OF_MODEL_SUMMARY,
    FLUID_VISUAL_WAVES_LABEL,
    FLUID_VISUAL_WAVES_NOTICE,
    FLUID_WATER_DRAG_LABEL,
)
from kinetra_engine.parts import PartCache
from pydantic import ValidationError

from kinetra_judge.asymmetry import VerdictCategory
from kinetra_judge.halo_fl05c import (
    DEFAULT_FL05C_DURATION_S,
    DEFAULT_FL05C_SEED,
    FL05C_EPISODE_ID,
    FL05C_MARS_DECLARED_LIQUID_ID,
    FL05C_SCENE_ORDER,
    FL05C_STARTER_ID,
    FORBIDDEN_HALO_PHRASES,
    FORBIDDEN_TRADEMARK_TERMS,
    HALO_SEGMENT_IDS,
    L3_CAPTION_LINE,
    L3_EMPTY_LABEL,
    MARS_DECLARED_WATER_TAG_KO,
    ORIGINAL_BOAT_NO_TRADEMARK_LABEL,
    PLATFORM_TAG_H1_COMPONENTS,
    PREVIEW_NOT_VERDICT_LABEL,
    SAMPLE_OF_MANY_LABEL,
    FL05cHaloCaptionLine,
    FL05cOceanBoatHaloBundle,
    HaloSegmentId,
    audit_fl05c_v4_presentation_edit,
    build_fl05c_ocean_boat_goal,
    build_fl05c_ocean_boat_halo,
    compare_fl05c_halo_bundles,
    verify_fl05c_ocean_boat_halo,
)
from kinetra_judge.mc import VerdictComparison, wilson_ci
from kinetra_judge.water_verdict import (
    FLUID_ADDED_MASS_SCALE_KEY,
    FLUID_DRAG_SCALE_KEY,
    FLUID_LIQUID_DENSITY_KEY,
)


@pytest.fixture(scope="module")
def shared_cache() -> PartCache:
    return PartCache(max_entries=64)


@pytest.fixture(scope="module")
def fl05c_bundle(shared_cache: PartCache) -> FL05cOceanBoatHaloBundle:
    """Real MuJoCo FL-05c ocean boat Halo bundle on Earth seawater + Mars declared water (`n_samples=3`)."""
    return build_fl05c_ocean_boat_halo(
        seed=DEFAULT_FL05C_SEED,
        n_samples=3,
        duration_s=DEFAULT_FL05C_DURATION_S,
        include_mars_comparison=True,
        added_mass_enabled=True,
        visual_waves_enabled=True,
        cache=shared_cache,
    )


def test_fl05c_runs_real_mujoco_earth_seawater_and_mars_declared_water(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """Real MuJoCo fluid simulation uses data/bodies/{earth,mars}.json & data/liquids/seawater.json (zero literals)."""
    assert fl05c_bundle.episode_id == FL05C_EPISODE_ID
    assert fl05c_bundle.starter_id == FL05C_STARTER_ID
    assert tuple(fl05c_bundle.scenes.keys()) == FL05C_SCENE_ORDER
    assert fl05c_bundle.mars_comparison is not None
    assert fl05c_bundle.verification.passed is True, fl05c_bundle.verification.violations
    assert fl05c_bundle.total_wall_time_s > 0.0

    earth_body = load_body("earth")
    mars_body = load_body("mars")
    seawater = load_liquid("seawater")

    earth_res = fl05c_bundle.earth_scene
    assert earth_res.environment.gravity_m_per_s2 == earth_body.gravity.value
    assert earth_res.environment.atmosphere_density_kg_per_m3 == earth_body.atmosphere_density.value
    assert earth_res.environment.liquid_id == "seawater"
    assert earth_res.environment.liquid_density_kg_per_m3 == seawater.density.value
    assert earth_res.environment.liquid_density_badge is Badge.CITE
    assert earth_res.environment.is_natural_surface_liquid is True
    assert earth_res.environment.non_natural_liquid_notice is None

    mars_res = fl05c_bundle.mars_comparison
    assert mars_res.environment.gravity_m_per_s2 == mars_body.gravity.value
    assert mars_res.environment.atmosphere_density_kg_per_m3 == mars_body.atmosphere_density.value
    assert mars_res.environment.liquid_id == FL05C_MARS_DECLARED_LIQUID_ID
    assert mars_res.environment.liquid_density_kg_per_m3 == seawater.density.value
    assert mars_res.environment.liquid_density_badge is Badge.DECLARED
    assert mars_res.environment.is_natural_surface_liquid is False
    assert mars_res.environment.override_applied is True
    assert mars_res.environment.non_natural_liquid_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert any(UNVERIFIED_TAG_KO in w for w in mars_res.environment.liquid_warnings)

    for sid in FL05C_SCENE_ORDER:
        res = fl05c_bundle.scenes[sid]
        assert res.project_hash == res.starter_expected_project_hash
        assert res.placement_finding_count == 0
        # L0 hydrostatics precheck is strictly separated from verdicts
        assert res.hydrostatics.grade == "L0"
        assert res.hydrostatics.is_verdict is False
        assert res.hydrostatics.floats is True
        assert res.hydrostatics.initially_stable is True
        assert res.hydrostatics.gm_min > 0.0

        # Real recorded preview run is explicitly NOT a verdict (V1)
        prev = res.nominal_preview
        assert prev.is_verdict is False
        assert prev.badge == "sim"
        assert prev.honesty_label == PREVIEW_NOT_VERDICT_LABEL
        assert prev.end_reason == "completed"
        assert prev.frame_count == prev.last_tick + 1
        assert prev.final_x_m > prev.start_x_m + 0.5
        assert prev.max_z_m > prev.start_z_m + 0.5
        assert prev.max_speed_m_s > 0.3
        assert prev.elapsed_wall_s > 0.0
        assert prev.within_uniform_gravity_scope is True

    # Physical cross-planet distinction: Earth gravity > Mars gravity & distinct trajectory SHA-256 hashes
    assert earth_res.environment.gravity_m_per_s2 > mars_res.environment.gravity_m_per_s2
    assert earth_res.nominal_preview.trajectory.hash != mars_res.nominal_preview.trajectory.hash


def test_fl05c_honest_verdicts_wilson_ci_and_fl04b_fluid_disclosures(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """V1 + FL-04b: every scene carries Monte Carlo Wilson 95% CI, fluid assumptions, and mandatory fluid labels."""
    for sid in FL05C_SCENE_ORDER:
        res = fl05c_bundle.scenes[sid]
        v = res.verdict
        assert v.badge == "sim"
        assert v.ci_method == "wilson_95"
        assert v.n_samples == 3
        assert v.n_met + v.n_failed + v.n_undetermined == v.n_samples
        assert v.not_applied == ()
        for fluid_key in (FLUID_LIQUID_DENSITY_KEY, FLUID_DRAG_SCALE_KEY, FLUID_ADDED_MASS_SCALE_KEY):
            assert fluid_key in v.sampled
        assert "hull_density" in v.sampled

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

        # FL-04b mandatory fluid labels + W-06 uniform gravity label + out-of-model disclosures
        assert FLUID_BUOYANCY_LABEL in res.model_labels
        assert FLUID_WATER_DRAG_LABEL in res.model_labels
        assert FLUID_ADDED_MASS_LABEL in res.model_labels
        assert FLUID_VISUAL_WAVES_LABEL in res.model_labels
        assert UNIFORM_GRAVITY_LABEL in res.model_labels
        assert res.out_of_model_heading == FLUID_OUT_OF_MODEL_HEADING
        for item in FLUID_OUT_OF_MODEL_ITEMS:
            assert item in res.fluid_out_of_model_items
            assert item in res.out_of_model_disclosures
        assert GRAVITY_OUT_OF_MODEL_ITEM in res.out_of_model_disclosures
        assert FLUID_OUT_OF_MODEL_SUMMARY in v.labels
        assert FLUID_VISUAL_WAVES_NOTICE in v.labels

        # Key assumptions carry V5 provenance badges, distributions, and non-empty source refs
        keys = {row.key for row in res.key_assumptions}
        assert {
            "hull_density",
            FLUID_LIQUID_DENSITY_KEY,
            FLUID_DRAG_SCALE_KEY,
            FLUID_ADDED_MASS_SCALE_KEY,
        } <= keys
        assert all(row.source_ref.strip() for row in res.key_assumptions)
        assert all(row.sampled_in_verdict for row in res.key_assumptions if row.key in v.sampled)

    # Mars verdict explicitly carries FL-02c non-natural liquid disclosure
    assert fl05c_bundle.mars_comparison is not None
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in fl05c_bundle.mars_comparison.verdict.labels


def test_fl05c_four_segment_halo_manifest_captions_mars_declared_and_no_trademarks(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """Fixed 4-segment Halo manifest embeds fluid labels, p_success/CI, Mars '사용자 선언', H1 tag, L3, zero trademarks."""
    manifest = fl05c_bundle.manifest
    assert tuple(seg.id.value for seg in manifest.segments) == HALO_SEGMENT_IDS
    assert manifest.total_duration_s == pytest.approx(sum(s.duration_s for s in manifest.segments))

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

    # Attempt segment carries "표본 중 하나", "1회 실행. 판정이 아닙니다", L0 hydrostatics, Mars declared water, visual waves
    attempt_texts = " ".join(c.text for c in seg_by_id[HaloSegmentId.ATTEMPT].captions)
    assert SAMPLE_OF_MANY_LABEL in attempt_texts
    assert PREVIEW_NOT_VERDICT_LABEL in attempt_texts
    assert "L0 정역학 사전 점검" in attempt_texts
    assert MARS_DECLARED_WATER_TAG_KO in attempt_texts
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in attempt_texts
    assert FLUID_VISUAL_WAVES_NOTICE in attempt_texts

    # Verdict reveal carries p_success, 95% Wilson CI, FL-04b labels, 4 out-of-model items, assumptions, Mars notice, H1, L3
    reveal_lines = seg_by_id[HaloSegmentId.VERDICT_REVEAL].captions
    reveal_texts = " ".join(c.text for c in reveal_lines)
    assert "p_success" in reveal_texts
    assert "95% Wilson CI" in reveal_texts
    assert FLUID_BUOYANCY_LABEL in reveal_texts
    assert FLUID_WATER_DRAG_LABEL in reveal_texts
    assert FLUID_ADDED_MASS_LABEL in reveal_texts
    assert FLUID_VISUAL_WAVES_LABEL in reveal_texts
    assert FLUID_VISUAL_WAVES_NOTICE in reveal_texts
    for item in FLUID_OUT_OF_MODEL_ITEMS:
        assert item in reveal_texts
    assert MARS_DECLARED_WATER_TAG_KO in reveal_texts
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in reveal_texts
    assert UNIFORM_GRAVITY_LABEL in reveal_texts
    assert "플랫폼 태그(H1)" in reveal_texts
    assert L3_CAPTION_LINE in reveal_texts
    assert any(c.role == "assumption" for c in reveal_lines)

    # End card carries L3 notice & original boat notice
    end_texts = " ".join(c.text for c in seg_by_id[HaloSegmentId.END_CARD].captions)
    assert L3_EMPTY_LABEL in end_texts
    assert ORIGINAL_BOAT_NO_TRADEMARK_LABEL in end_texts

    # Zero forbidden V1 overclaiming phrases or third-party marine trademarks
    joined = "\n".join(all_texts).casefold()
    for phrase in FORBIDDEN_HALO_PHRASES:
        assert phrase.casefold() not in joined
    for brand in FORBIDDEN_TRADEMARK_TERMS:
        assert brand.casefold() not in joined


def test_fl05c_h1_platform_tag_and_share_link_roundtrip(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """H1 8-component PlatformTag is identical across scenes and survives GD-05 share-link round-trip."""
    plat_dict = fl05c_bundle.platform.model_dump(mode="json")
    for comp in PLATFORM_TAG_H1_COMPONENTS:
        assert comp in plat_dict

    codec = ShareLinkCodec()
    for sid in FL05C_SCENE_ORDER:
        res = fl05c_bundle.scenes[sid]
        assert res.verdict.platform == fl05c_bundle.platform
        assert res.nominal_preview.trajectory.platform == fl05c_bundle.platform

        rt, mode, decoded, _meta = codec.parse_replay_url(res.share_urls.web_url)
        assert rt is ClientRuntime.WEB
        assert mode is ReplayMode.RECORDED_REPLAY
        assert decoded.planet == sid
        assert decoded.project_hash == res.project_hash
        assert decoded.verdict is not None
        assert decoded.verdict.platform == fl05c_bundle.platform
        assert decoded.verdict.p_success == res.verdict.p_success
        assert decoded.trajectory is not None
        assert decoded.trajectory.hash == res.nominal_preview.trajectory.hash
        assert decoded.trajectory.platform == fl05c_bundle.platform


def test_fl05c_v4_presentation_edit_and_visual_wave_toggle_preserve_trajectories(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """V4 + FL-04a: editing question copy, durations, camera presets, and visual waves preserves trajectory hashes."""
    edited_manifest, edit_report = audit_fl05c_v4_presentation_edit(
        fl05c_bundle,
        question_text="지구 해수에서 부유 보트가 목표 지점에 도달할 확률과 화성 선언 수역 비교 결과는?",
        segment_durations_s={"question": 4.0, "attempt": 10.0, "verdict_reveal": 8.0, "end_card": 3.0},
        camera_presets={"question": "preset-wide", "attempt": "preset-chase"},
        visual_waves_enabled=False,
    )
    assert edit_report.passed is True
    assert edit_report.presentation_changed is True
    assert edit_report.physics_unchanged is True
    assert edit_report.mismatched_scenes == ()
    assert edit_report.before_manifest_hash != edit_report.after_manifest_hash
    assert edit_report.before_trajectory_hashes == edit_report.after_trajectory_hashes

    recheck = verify_fl05c_ocean_boat_halo(fl05c_bundle, manifest=edited_manifest)
    assert recheck.passed is True

    # Tampering a trajectory hash in the manifest is caught immediately
    tampered_hashes = dict(edited_manifest.trajectory_hashes)
    tampered_hashes["earth"] = "sha256:" + ("0" * 64)
    tampered_manifest = edited_manifest.model_copy(update={"trajectory_hashes": tampered_hashes})
    tampered_report = verify_fl05c_ocean_boat_halo(fl05c_bundle, manifest=tampered_manifest)
    assert tampered_report.passed is False
    assert tampered_report.v4_trajectory_integrity_ok is False
    assert any("earth" in v for v in tampered_report.violations)


def test_fl05c_same_platform_determinism_and_cross_platform_not_comparable(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
    shared_cache: PartCache,
):
    """A0-05 H2/H5: same-process rerun matches bit-for-bit; differing PlatformTag reports NOT_COMPARABLE."""
    rerun = build_fl05c_ocean_boat_halo(
        seed=DEFAULT_FL05C_SEED,
        n_samples=3,
        duration_s=DEFAULT_FL05C_DURATION_S,
        include_mars_comparison=True,
        added_mass_enabled=True,
        visual_waves_enabled=True,
        cache=shared_cache,
    )
    same_cmp = compare_fl05c_halo_bundles(fl05c_bundle, rerun)
    assert same_cmp.same_platform is True
    assert same_cmp.all_matched is True
    for sid in FL05C_SCENE_ORDER:
        assert same_cmp.trajectory_comparisons[sid] is TrajectoryComparison.MATCH
        assert same_cmp.verdict_comparisons[sid].status is VerdictComparison.MATCH

    other_platform = fl05c_bundle.platform.model_copy(
        update={
            "os": fl05c_bundle.platform.os.model_copy(update={"kind": "darwin"}),
            "cpu": fl05c_bundle.platform.cpu.model_copy(update={"architecture": "arm64"}),
        }
    )
    other_scenes = {}
    for sid in FL05C_SCENE_ORDER:
        res = fl05c_bundle.scenes[sid]
        other_traj = res.nominal_preview.trajectory.model_copy(update={"platform": other_platform})
        other_prev = res.nominal_preview.model_copy(update={"trajectory": other_traj})
        other_verdict = res.verdict.model_copy(update={"platform": other_platform})
        other_wvr = res.water_verdict_report.model_copy(update={"verdict": other_verdict})
        other_asym = res.asymmetry.model_copy(update={"verdict": other_verdict, "platform": other_platform})
        other_scenes[sid] = res.model_copy(
            update={
                "nominal_preview": other_prev,
                "verdict": other_verdict,
                "water_verdict_report": other_wvr,
                "asymmetry": other_asym,
            }
        )
    other_manifest = fl05c_bundle.manifest.model_copy(update={"platform": other_platform})
    other_bundle = fl05c_bundle.model_copy(
        update={
            "platform": other_platform,
            "earth_scene": other_scenes["earth"],
            "mars_comparison": other_scenes["mars"],
            "scenes": other_scenes,
            "manifest": other_manifest,
        }
    )

    cross_cmp = compare_fl05c_halo_bundles(fl05c_bundle, other_bundle)
    assert cross_cmp.same_platform is False
    assert cross_cmp.all_matched is False
    for sid in FL05C_SCENE_ORDER:
        assert cross_cmp.trajectory_comparisons[sid] is TrajectoryComparison.NOT_COMPARABLE
        assert cross_cmp.verdict_comparisons[sid].status is VerdictComparison.NOT_COMPARABLE
        assert "platform" in cross_cmp.verdict_comparisons[sid].differs


def test_fl05c_rejects_single_sample_verdict_and_forbidden_copy(
    fl05c_bundle: FL05cOceanBoatHaloBundle,
):
    """V1: refuses n_samples < 2, refuses disableable locked captions, and flags forbidden/trademark copy."""
    with pytest.raises(ValueError, match="n_samples >= 2"):
        build_fl05c_ocean_boat_halo(n_samples=1)

    with pytest.raises(ValidationError, match="cannot be disableable"):
        FL05cHaloCaptionLine(
            id="bad-caption",
            segment_id=HaloSegmentId.VERDICT_REVEAL,
            role="l3_notice",
            text=L3_CAPTION_LINE,
            editable=False,
            locked=True,
            disableable=True,
            lock_reason="locked",
        )

    bad_manifest, _ = audit_fl05c_v4_presentation_edit(
        fl05c_bundle,
        question_text="이 보트는 실제 바다와 동일하게 성공 확인을 보장한다",
    )
    bad_report = verify_fl05c_ocean_boat_halo(fl05c_bundle, manifest=bad_manifest)
    assert bad_report.passed is False
    assert bad_report.v1_no_forbidden_phrases_ok is False

    brand_manifest, _ = audit_fl05c_v4_presentation_edit(
        fl05c_bundle,
        question_text="Yamaha 제트 보트 비교 시뮬레이션",
    )
    brand_report = verify_fl05c_ocean_boat_halo(fl05c_bundle, manifest=brand_manifest)
    assert brand_report.passed is False
    assert brand_report.v5_original_no_trademark_ok is False


def test_fl05c_supports_unreachable_target_honestly_and_earth_only_mode(shared_cache: PartCache):
    """V1 asymmetry: unreachable ocean waypoint yields honest NOT_FOUND_IN_BUDGET with failure caption."""
    hard_goal = build_fl05c_ocean_boat_goal(target_min_x_m=30.0, target_max_x_m=45.0)
    hard_bundle = build_fl05c_ocean_boat_halo(
        seed=DEFAULT_FL05C_SEED,
        n_samples=2,
        duration_s=1.0,
        goal=hard_goal,
        include_mars_comparison=False,
        visual_waves_enabled=False,
        cache=shared_cache,
    )
    assert hard_bundle.mars_comparison is None
    assert tuple(hard_bundle.scenes.keys()) == ("earth",)
    assert hard_bundle.verification.passed is True, hard_bundle.verification.violations
    earth = hard_bundle.earth_scene
    assert earth.verdict.n_met == 0
    assert earth.verdict.p_success == 0.0
    assert earth.asymmetry.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert earth.asymmetry.is_weak_evidence is True
    assert earth.asymmetry.proves_impossibility is False

    attempt_seg = next(s for s in hard_bundle.manifest.segments if s.id is HaloSegmentId.ATTEMPT)
    assert any(c.role == "failure_cause" for c in attempt_seg.captions)
