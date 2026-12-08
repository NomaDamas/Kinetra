"""Tests for GD-05 cross-runtime share-link codec & H1 compatibility validator (#253).

Covers:
1. Canonical encoding/decoding of `Project` + `MissionSpec` (`MissionDef`) + `Verdict` + `TrajectoryEvidence`
   hashes across Web and Godot runtimes (both compressed `v1z.` and plain `v1j.` tokens).
2. Order independence: permuting unordered collections in `Project` or `MissionSpec` produces identical
   canonical project/mission hashes and byte-identical share tokens.
3. Exact hash parity between `share_link.hash_mission_definition` / `hash_goal_mapping` and
   `kinetra_judge.mission_authoring.canonical_mission_hash` / `kinetra_judge.mc.goal_hash`.
4. Strict H1 8-component `PlatformTag` validation and comparison:
   - Untagged verdict or trajectory raises `UntaggedEvidenceError`.
   - Changing any single one of the 8 H1 components yields explicit `CompatStatus.NOT_COMPARABLE`
     (`"not_comparable"`, `"비교 불가"`) naming the exact differing component, without equating hashes or `p_success`.
   - Equal H1 platform tags compare hashes strictly (`match` vs `mismatch`).
5. V1 honesty enforcement: refuses `n_samples < 2`, `badge != "sim"`, cross-project and cross-planet verdict
   attachment, and embedded planet-constant keys.
6. Replay URL builder & parser for both static Web play page (`https://...`) and Godot client (`kinetra://...`),
   verifying Godot-authored bundles open cleanly in Web recorded-replay mode while rejecting mismatched modes
   (`play_physics` on Web, `wasm_preview` on Godot) and tampered query metadata.
7. Corruption / version / duplicate-key / NaN / oversized payload defenses.
8. Static guard: zero hardcoded gravity or liquid density literals in `share_link.py`.
"""

from __future__ import annotations

import base64
import json
import re
import zlib
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from kinetra_core import (
    ComputeTag,
    CoreBuildTag,
    CpuTag,
    CustomBuildEngine,
    OsTag,
    PlatformTag,
    Project,
    RuntimeTag,
    ThreadTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    WasmEngine,
    WheelEngine,
    project_hash,
)
from kinetra_engine.export import share_link as share_link_module
from kinetra_engine.export.share_link import (
    DEFAULT_GODOT_SCHEME_URL,
    DEFAULT_WEB_PLAY_BASE_URL,
    PLATFORM_COMPONENTS,
    SHARE_GODOT_PLAY_PHYSICS_LABEL,
    SHARE_LINK_FORMAT,
    SHARE_NO_VERDICT_LABEL,
    SHARE_PLATFORM_TAG_LABEL,
    SHARE_REPLAY_ONLY_LABEL,
    SHARE_WASM_PREVIEW_LABEL,
    TOKEN_PREFIX_PLAIN,
    TOKEN_PREFIX_ZLIB,
    ClientRuntime,
    CompatStatus,
    ReplayMode,
    ShareLinkCodec,
    ShareLinkDecodeError,
    ShareLinkError,
    ShareLinkVersionError,
    UntaggedEvidenceError,
    compare_platform_tags,
    compare_verdict_refs,
    hash_goal_mapping,
    hash_mission_definition,
    hash_verdict_record,
    mission_ref_from_spec,
    verdict_ref_from_verdict,
)
from kinetra_judge.goal import Box, Goal, NoBreakCondition, Point, ReachCondition
from kinetra_judge.mc import Verdict, goal_hash, wilson_ci
from kinetra_judge.mission_authoring import MissionBuilder, canonical_mission_hash

REPO_ROOT = Path(__file__).resolve().parents[3]
CAR_EXAMPLE = REPO_ROOT / "schemas" / "examples" / "Project.four-wheel-car.json"
ROCKET_EXAMPLE = REPO_ROOT / "schemas" / "examples" / "Project.rocket-car-skeleton.json"


# --- Fixtures ------------------------------------------------------------------------------------------------


def _load_car_project() -> Project:
    return Project.model_validate_json(CAR_EXAMPLE.read_text(encoding="utf-8"))


def _load_rocket_project() -> Project:
    return Project.model_validate_json(ROCKET_EXAMPLE.read_text(encoding="utf-8"))


def _linux_native_platform(
    *,
    os_kind: str = "linux",
    kernel_release: str = "6.8.0-45-generic",
    cpu_arch: str = "x86_64",
    cpu_model: str = "AMD EPYC 7763",
    image_digest: str | None = "sha256:" + "1" * 64,
    engine: Any | None = None,
    python_ver: str = "3.12.3",
    numpy_ver: str = "2.4.1",
    commit: str = "a" * 40,
    timestep_s: float = 0.002,
    substeps: int = 1,
    physics_threads: int = 1,
    solver_threads: int = 1,
) -> PlatformTag:
    return PlatformTag(
        os=OsTag(kind=os_kind, kernel_release=kernel_release),
        cpu=CpuTag(architecture=cpu_arch, model=cpu_model),
        image_digest=image_digest,
        engine=engine
        or WheelEngine(
            name="mujoco",
            version="4.0.0",
            distribution="wheel",
            artifact_hash="sha256:" + "2" * 64,
        ),
        runtime=RuntimeTag(python=python_ver, numpy=numpy_ver),
        core_build=CoreBuildTag(commit=commit),
        compute=ComputeTag(
            integrator="implicitfast",
            timestep_s=timestep_s,
            substeps_per_tick=substeps,
            solver={"iterations": 100},
        ),
        threads=ThreadTag(physics=physics_threads, solver=solver_threads),
    )


def _wasm_browser_platform() -> PlatformTag:
    return _linux_native_platform(
        os_kind="browser",
        kernel_release="chromium-132",
        cpu_arch="wasm32",
        cpu_model="wasm-simd",
        image_digest=None,
        engine=WasmEngine(
            name="mujoco",
            version="4.0.0",
            distribution="wasm_package",
            artifact_hash="sha256:" + "3" * 64,
        ),
    )


def _godot_jolt_platform() -> PlatformTag:
    return _linux_native_platform(
        os_kind="macos",
        kernel_release="24.6.0",
        cpu_arch="arm64",
        cpu_model="Apple M2 Pro",
        image_digest=None,
        engine=CustomBuildEngine(
            name="godot-jolt",
            version="4.7.2",
            distribution="custom_build",
            compiler="clang-16",
            build_flags="-O3",
        ),
    )


def _sample_mission(
    planet: str = "earth",
    *,
    reversed_start_order: bool = False,
    reversed_goal_order: bool = False,
):
    reach = ReachCondition(
        kind="reach",
        id="reach-zone",
        instance="chassis-1",
        region=Box(min=Point(x=1.0, y=-1.0, z=0.0), max=Point(x=3.0, y=1.0, z=1.5)),
    )
    no_break = NoBreakCondition(kind="no_break", id="stay-intact", joints=("axle-fl", "axle-fr"))
    conds = (no_break, reach) if reversed_goal_order else (reach, no_break)
    req_insts = ("wheel-fr", "chassis-1") if reversed_start_order else ("chassis-1", "wheel-fr")

    builder = (
        MissionBuilder(id="car-ramp-sprint", title="4륜차 주행 미션", planet=planet)
        .with_description("Godot와 웹 간 공유 링크 호환성 검증용 미션")
        .with_start(required_instances=req_insts)
        .with_verdict(min_samples=10, min_p_success=0.8, duration_s=5.0)
    )
    for c in conds:
        builder.add_condition(c)
    return builder.build()


def _sample_verdict(
    project: Project,
    goal: Goal,
    platform: PlatformTag,
    *,
    n_samples: int = 10,
    n_met: int = 9,
    seed: int = 42,
) -> Verdict:
    n_failed = n_samples - n_met
    ci_low, ci_high = wilson_ci(n_met, n_samples)
    return Verdict(
        badge="sim",
        planet=project.world.planet,
        definition_hash=project_hash(project),
        goal_hash=goal_hash(goal),
        assumptions_hash="sha256:" + "4" * 64,
        duration_s=5.0,
        timestep_s=0.002,
        seed=seed,
        n_samples=n_samples,
        n_met=n_met,
        n_failed=n_failed,
        n_undetermined=0,
        p_success=n_met / n_samples,
        ci_low=ci_low,
        ci_high=ci_high,
        ci_method="wilson_95",
        platform=platform,
        sampled=("ground_friction",),
        sampled_values={"ground_friction": tuple(0.75 + 0.01 * i for i in range(n_samples))},
        not_applied=(),
        model_labels=(),
        labels=("몬테카를로 판정",),
    )


def _sample_trajectory(platform: PlatformTag, digest_hex_char: str = "9") -> TrajectoryEvidence:
    return TrajectoryEvidence(hash="sha256:" + digest_hex_char * 64, platform=platform)


# --- 1. Canonical encoding, decoding, and cross-package hash parity ------------------------------------------


def test_godot_project_mission_verdict_round_trip_opens_on_web():
    codec = ShareLinkCodec()
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    platform = _linux_native_platform()
    verdict = _sample_verdict(car, mission.goal, platform)
    traj = _sample_trajectory(platform, "a")

    payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        replay_mode=ReplayMode.RECORDED_REPLAY,
        revision=7,
        mission=mission,
        verdict=verdict,
        trajectory=traj,
    )

    assert payload.format == SHARE_LINK_FORMAT
    assert payload.origin_runtime is ClientRuntime.GODOT
    assert payload.project_hash == project_hash(car)
    assert payload.mission is not None
    assert payload.mission.mission_hash == canonical_mission_hash(mission)
    assert payload.mission.goal_hash == goal_hash(mission.goal)
    assert payload.verdict is not None
    assert payload.verdict.verdict_hash == hash_verdict_record(verdict)
    assert payload.verdict.platform == platform
    assert SHARE_REPLAY_ONLY_LABEL in payload.labels
    assert SHARE_PLATFORM_TAG_LABEL in payload.labels

    # Compressed & uncompressed tokens both decode to an equal payload
    tok_z = codec.encode(payload, compress=True)
    tok_j = codec.encode(payload, compress=False)
    assert tok_z.startswith(TOKEN_PREFIX_ZLIB)
    assert tok_j.startswith(TOKEN_PREFIX_PLAIN)
    assert len(tok_z) < len(tok_j)
    assert codec.decode(tok_z) == payload
    assert codec.decode(tok_j) == payload

    # Opening Godot-created bundle on Web play page validates cleanly with identical H1 platform
    res = codec.validate_compatibility(
        tok_z,
        target_runtime=ClientRuntime.WEB,
        local_project=car,
        local_mission=mission,
        local_verdict=verdict,
        local_trajectory=traj,
        local_platform=platform,
    )
    assert res.compatible is True
    assert res.can_open_in_target is True
    assert res.status is CompatStatus.MATCH
    assert res.project_hash_matches is True
    assert res.mission_hash_matches is True
    assert res.verdict_comparison is CompatStatus.MATCH
    assert res.trajectory_comparison is TrajectoryComparison.MATCH
    assert res.platform_comparison is CompatStatus.MATCH
    assert res.differing_platform_components == ()
    assert res.errors == ()
    # Cross-runtime notice recorded in warnings
    assert any("godot -> web" in w for w in res.warnings)


def test_order_independence_of_project_and_mission_produces_identical_token():
    codec = ShareLinkCodec()
    car_a = _load_car_project()
    # Permute instances, joints, materials, and parts in reverse order
    car_b = car_a.model_copy(
        update={
            "design": car_a.design.model_copy(
                update={
                    "materials": tuple(reversed(car_a.design.materials)),
                    "parts": tuple(reversed(car_a.design.parts)),
                    "instances": tuple(reversed(car_a.design.instances)),
                    "joints": tuple(reversed(car_a.design.joints)),
                }
            )
        }
    )
    # Permuting unordered start.required_instances yields identical mission_hash AND identical goal_hash -> identical token
    mission_a = _sample_mission(planet=car_a.world.planet, reversed_start_order=False)
    mission_b = _sample_mission(planet=car_b.world.planet, reversed_start_order=True)
    # Permuting goal.conditions still produces the exact same canonical mission_hash (parity with canonical_mission_hash)
    mission_reordered_goal = _sample_mission(
        planet=car_a.world.planet, reversed_start_order=True, reversed_goal_order=True
    )

    assert hash_mission_definition(mission_a) == canonical_mission_hash(mission_a)
    assert hash_mission_definition(mission_a) == hash_mission_definition(mission_b)
    assert hash_mission_definition(mission_a) == hash_mission_definition(mission_reordered_goal)
    assert canonical_mission_hash(mission_a) == canonical_mission_hash(mission_reordered_goal)

    payload_a = codec.build_payload(
        car_a,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        mission=mission_a,
    )
    payload_b = codec.build_payload(
        car_b,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        mission=mission_b,
    )

    assert payload_a.project_hash == payload_b.project_hash
    assert payload_a.definition_hashes == payload_b.definition_hashes
    assert payload_a.mission == payload_b.mission
    assert codec.encode(payload_a) == codec.encode(payload_b)
    assert codec.payload_hash(payload_a) == codec.payload_hash(payload_b)


def test_mission_hash_parity_with_dict_and_goal_hash():
    mission = _sample_mission("earth")
    as_dict = mission.model_dump(mode="json")
    assert hash_mission_definition(as_dict) == canonical_mission_hash(mission)
    assert hash_goal_mapping(mission.goal) == goal_hash(mission.goal)
    assert hash_goal_mapping(mission.goal.model_dump(mode="json")) == goal_hash(mission.goal)

    ref_from_model = mission_ref_from_spec(mission)
    ref_from_dict = mission_ref_from_spec(as_dict)
    assert ref_from_model == ref_from_dict


# --- 2. H1 platform-tag comparison & explicit `not_comparable` -----------------------------------------------


@pytest.mark.parametrize(
    ("component", "overrides"),
    [
        ("os", {"os_kind": "macos", "kernel_release": "24.6.0"}),
        ("cpu", {"cpu_model": "Intel Xeon Platinum 8375C"}),
        ("image_digest", {"image_digest": None}),
        (
            "engine",
            {
                "engine": WasmEngine(
                    name="mujoco",
                    version="4.0.0",
                    distribution="wasm_package",
                    artifact_hash="sha256:" + "8" * 64,
                )
            },
        ),
        ("runtime", {"numpy_ver": "2.5.0"}),
        ("core_build", {"commit": "b" * 40}),
        ("compute", {"timestep_s": 0.001, "substeps": 2}),
        ("threads", {"solver_threads": 4}),
    ],
)
def test_h1_every_single_platform_component_triggers_not_comparable(component: str, overrides: dict[str, Any]):
    base = _linux_native_platform()
    other = _linux_native_platform(**overrides)

    status, differs = compare_platform_tags(base, other)
    assert status is CompatStatus.NOT_COMPARABLE
    assert status.value == "not_comparable"
    assert status.label_ko == "비교 불가"
    assert differs == (component,)


def test_cross_platform_verdict_and_trajectory_yield_not_comparable_without_equating():
    codec = ShareLinkCodec()
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    native_tag = _linux_native_platform()
    wasm_tag = _wasm_browser_platform()
    godot_tag = _godot_jolt_platform()

    native_verdict = _sample_verdict(car, mission.goal, native_tag, n_met=10)
    # Even if p_success is drastically different (e.g., 5/10 vs 10/10), H5 says NOT_COMPARABLE (never MISMATCH)
    wasm_verdict = _sample_verdict(car, mission.goal, wasm_tag, n_met=5)
    native_traj = _sample_trajectory(native_tag, "c")
    wasm_traj = _sample_trajectory(wasm_tag, "d")

    godot_payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        mission=mission,
        verdict=native_verdict,
        trajectory=native_traj,
    )
    token = codec.encode(godot_payload)

    res = codec.validate_compatibility(
        token,
        target_runtime=ClientRuntime.WEB,
        local_project=car,
        local_mission=mission,
        local_verdict=wasm_verdict,
        local_trajectory=wasm_traj,
        local_platform=wasm_tag,
    )
    assert res.compatible is True
    assert res.can_open_in_target is True
    assert res.requires_recorded_replay_only is True
    assert res.status is CompatStatus.NOT_COMPARABLE
    assert res.verdict_comparison is CompatStatus.NOT_COMPARABLE
    assert res.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
    assert res.platform_comparison is CompatStatus.NOT_COMPARABLE
    assert "os" in res.differing_platform_components
    assert "cpu" in res.differing_platform_components
    assert "image_digest" in res.differing_platform_components
    assert "engine" in res.differing_platform_components
    assert "platform" in res.differing_fields
    assert "not_comparable" in res.reason_ko

    # Comparing two bundles authored on Godot (native verdict) vs Web (Jolt/local platform) also reports not_comparable
    web_payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.WEB,
        mission=mission,
        verdict=_sample_verdict(car, mission.goal, godot_tag, n_met=7),
        trajectory=_sample_trajectory(godot_tag, "e"),
    )
    bundle_cmp = codec.compare_bundles(godot_payload, web_payload)
    assert bundle_cmp.status is CompatStatus.NOT_COMPARABLE
    assert bundle_cmp.project_hash_matches is True
    assert bundle_cmp.mission_hash_matches is True
    assert bundle_cmp.verdict_comparison is CompatStatus.NOT_COMPARABLE
    assert bundle_cmp.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
    assert set(bundle_cmp.differing_platform_components) == {"os", "cpu", "image_digest", "engine"}


def test_same_platform_hash_divergence_is_mismatch():
    codec = ShareLinkCodec()
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    tag = _linux_native_platform()

    v_a = _sample_verdict(car, mission.goal, tag, n_met=9)
    v_b = _sample_verdict(car, mission.goal, tag, n_met=8)
    t_a = _sample_trajectory(tag, "a")
    t_b = _sample_trajectory(tag, "b")

    status, differs, plat_diff = compare_verdict_refs(verdict_ref_from_verdict(v_a), verdict_ref_from_verdict(v_b))
    assert status is CompatStatus.MISMATCH
    assert plat_diff == ()
    assert "verdict_hash" in differs
    assert "p_success" in differs

    payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        mission=mission,
        verdict=v_a,
        trajectory=t_a,
    )
    res = codec.validate_compatibility(
        payload,
        target_runtime=ClientRuntime.WEB,
        local_project=car,
        local_mission=mission,
        local_verdict=v_b,
        local_trajectory=t_b,
    )
    assert res.compatible is False
    assert res.status is CompatStatus.MISMATCH
    assert res.verdict_comparison is CompatStatus.MISMATCH
    assert res.trajectory_comparison is TrajectoryComparison.MISMATCH
    assert res.platform_comparison is CompatStatus.MATCH


def test_different_request_fields_on_same_platform_yield_not_comparable():
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    tag = _linux_native_platform()
    v_seed_42 = verdict_ref_from_verdict(_sample_verdict(car, mission.goal, tag, seed=42))
    v_seed_99 = verdict_ref_from_verdict(_sample_verdict(car, mission.goal, tag, seed=99))

    status, differs, plat_diff = compare_verdict_refs(v_seed_42, v_seed_99)
    assert status is CompatStatus.NOT_COMPARABLE
    assert differs == ("seed",)
    assert plat_diff == ()


# --- 3. V1 & H1 refusal rules --------------------------------------------------------------------------------


def test_untagged_verdict_and_trajectory_are_refused():
    codec = ShareLinkCodec()
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    tag = _linux_native_platform()
    verdict_dict = _sample_verdict(car, mission.goal, tag).model_dump(mode="json")
    verdict_dict["platform"] = None

    with pytest.raises(UntaggedEvidenceError):
        hash_verdict_record(verdict_dict)

    with pytest.raises(UntaggedEvidenceError):
        verdict_ref_from_verdict(verdict_dict)

    with pytest.raises(UntaggedEvidenceError):
        codec.build_payload(
            car,
            project_id="four-wheel-car",
            trajectory={"hash": "sha256:" + "f" * 64, "platform": None},
        )

    # Also refused when injected directly into a raw token
    valid = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        trajectory=_sample_trajectory(tag),
    )
    raw = json.loads(codec.canonical_json(valid))
    raw["trajectory"]["platform"] = None
    forged = TOKEN_PREFIX_PLAIN + base64.urlsafe_b64encode(json.dumps(raw).encode("utf-8")).rstrip(b"=").decode()
    with pytest.raises(UntaggedEvidenceError):
        codec.decode(forged)


def test_v1_rejects_single_sample_verdict_and_project_hash_mismatch():
    codec = ShareLinkCodec()
    car = _load_car_project()
    rocket = _load_rocket_project()
    mission = _sample_mission(planet=car.world.planet)
    tag = _linux_native_platform()

    # n_samples=1 (preview masquerading as verdict) rejected
    bad_verdict = _sample_verdict(car, mission.goal, tag).model_dump(mode="json")
    bad_verdict["n_samples"] = 1
    bad_verdict["n_met"] = 1
    bad_verdict["n_failed"] = 0
    bad_verdict["p_success"] = 1.0
    bad_verdict["ci_low"], bad_verdict["ci_high"] = wilson_ci(1, 1)
    with pytest.raises(ValidationError):
        verdict_ref_from_verdict(bad_verdict)

    # Cross-planet verdict (rocket on moon) cannot be attached to earth car share bundle
    rocket_mission = _sample_mission(planet=rocket.world.planet)
    rocket_verdict = _sample_verdict(rocket, rocket_mission.goal, tag)
    with pytest.raises(ValidationError, match="판정 행성"):
        codec.build_payload(car, project_id="four-wheel-car", verdict=rocket_verdict)

    # Same-planet verdict from a different project_hash is also rejected
    rocket_on_earth = rocket.model_copy(update={"world": rocket.world.model_copy(update={"planet": car.world.planet})})
    rocket_earth_verdict = _sample_verdict(rocket_on_earth, mission.goal, tag)
    with pytest.raises(ValidationError, match="project_hash"):
        codec.build_payload(car, project_id="four-wheel-car", verdict=rocket_earth_verdict)

    # Bundle without verdict carries explicit SHARE_NO_VERDICT_LABEL
    no_verdict_payload = codec.build_payload(car, project_id="four-wheel-car", origin_runtime=ClientRuntime.GODOT)
    assert SHARE_NO_VERDICT_LABEL in no_verdict_payload.labels


def test_rejects_embedded_planet_constants():
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    raw_mission = mission.model_dump(mode="json")
    raw_mission["gravity"] = 1.0
    with pytest.raises(ValueError, match="행성 상수"):
        mission_ref_from_spec(raw_mission)


# --- 4. Replay URL builder & parser (Web & Godot) ------------------------------------------------------------


def test_replay_url_builder_and_parser_for_web_and_godot():
    codec = ShareLinkCodec()
    car = _load_car_project()
    mission = _sample_mission(planet=car.world.planet)
    tag = _linux_native_platform()
    verdict = _sample_verdict(car, mission.goal, tag)

    godot_play_payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.GODOT,
        replay_mode=ReplayMode.PLAY_PHYSICS,
        mission=mission,
        verdict=verdict,
        trajectory=_sample_trajectory(tag),
    )
    assert SHARE_GODOT_PLAY_PHYSICS_LABEL in godot_play_payload.labels

    urls = codec.build_replay_urls(godot_play_payload, autoplay=True, start_tick=16)
    assert urls.web_url.startswith(DEFAULT_WEB_PLAY_BASE_URL)
    assert urls.godot_url.startswith(DEFAULT_GODOT_SCHEME_URL)
    assert urls.token_length == len(urls.token)
    assert urls.exceeds_url_advisory_limit is False

    # Web URL defaults to recorded_replay (F3/H8) even when bundle originated from Godot play_physics
    w_rt, w_mode, w_payload, w_meta = codec.parse_replay_url(urls.web_url)
    assert w_rt is ClientRuntime.WEB
    assert w_mode is ReplayMode.RECORDED_REPLAY
    assert w_payload == godot_play_payload
    assert w_meta["origin"] == "godot"
    assert w_meta["autoplay"] == "1"
    assert w_meta["tick"] == "16"

    # Godot URL preserves play_physics mode and carries the exact same canonical token
    g_rt, g_mode, g_payload, g_meta = codec.parse_replay_url(urls.godot_url)
    assert g_rt is ClientRuntime.GODOT
    assert g_mode is ReplayMode.PLAY_PHYSICS
    assert g_payload == godot_play_payload
    assert g_meta["planet"] == car.world.planet

    # Web WASM preview URL is allowed and labeled
    wasm_url = codec.build_web_replay_url(godot_play_payload, replay_mode=ReplayMode.WASM_PREVIEW)
    rt2, mode2, payload2, _ = codec.parse_replay_url(wasm_url)
    assert rt2 is ClientRuntime.WEB
    assert mode2 is ReplayMode.WASM_PREVIEW
    assert payload2 == godot_play_payload

    # Direct decode() also accepts full replay URLs
    assert codec.decode(urls.web_url) == godot_play_payload
    assert codec.decode(urls.godot_url) == godot_play_payload

    # Web play_physics and Godot wasm_preview are rejected
    with pytest.raises(ShareLinkError, match="play_physics"):
        codec.build_web_replay_url(godot_play_payload, replay_mode=ReplayMode.PLAY_PHYSICS)
    with pytest.raises(ShareLinkError, match="wasm_preview"):
        codec.build_godot_replay_url(godot_play_payload, replay_mode=ReplayMode.WASM_PREVIEW)

    # Tampered query metadata (e.g. changing planet in URL query) is rejected
    tampered = urls.web_url.replace(f"planet={car.world.planet}", "planet=mars")
    with pytest.raises(ShareLinkDecodeError, match="planet"):
        codec.parse_replay_url(tampered)


def test_wasm_preview_payload_carries_non_verdict_label():
    codec = ShareLinkCodec()
    car = _load_car_project()
    payload = codec.build_payload(
        car,
        project_id="four-wheel-car",
        origin_runtime=ClientRuntime.WEB,
        replay_mode=ReplayMode.WASM_PREVIEW,
    )
    assert SHARE_WASM_PREVIEW_LABEL in payload.labels


# --- 5. Incompatible project/mission and decode error handling -----------------------------------------------


def test_incompatible_project_and_corrupt_tokens_handled_cleanly():
    codec = ShareLinkCodec()
    car = _load_car_project()
    rocket = _load_rocket_project()

    token = codec.encode(codec.build_payload(car, project_id="four-wheel-car", origin_runtime=ClientRuntime.GODOT))

    # Opening car bundle against rocket project reports INCOMPATIBLE
    res = codec.validate_compatibility(token, target_runtime=ClientRuntime.WEB, local_project=rocket)
    assert res.compatible is False
    assert res.can_open_in_target is False
    assert res.status is CompatStatus.INCOMPATIBLE
    assert res.project_hash_matches is False
    assert "project_hash" in res.differing_fields

    # Corrupt token returns INCOMPATIBLE via validate_compatibility and raises via decode()
    corrupt_res = codec.validate_compatibility("v1z.!!!not-valid-base64!!!", target_runtime=ClientRuntime.WEB)
    assert corrupt_res.compatible is False
    assert corrupt_res.status is CompatStatus.INCOMPATIBLE
    assert corrupt_res.can_open_in_target is False

    with pytest.raises(ShareLinkDecodeError):
        codec.decode("v1z.not_zlib_data")
    with pytest.raises(ShareLinkDecodeError):
        codec.decode("unknown-prefix.abc")
    with pytest.raises(ShareLinkDecodeError):
        codec.decode("https://play.kinetra.app/play?rt=web")

    # Unsupported future schema version raises ShareLinkVersionError
    future_json = json.dumps({"format": SHARE_LINK_FORMAT, "version": 2}).encode("utf-8")
    future_tok = TOKEN_PREFIX_PLAIN + base64.urlsafe_b64encode(future_json).rstrip(b"=").decode()
    with pytest.raises(ShareLinkVersionError):
        codec.decode(future_tok)

    # Duplicate keys in JSON are rejected
    dup_tok = (
        TOKEN_PREFIX_PLAIN
        + base64.urlsafe_b64encode(b'{"format":"kinetra-share-bundle","format":"kinetra-share-bundle","version":1}')
        .rstrip(b"=")
        .decode()
    )
    with pytest.raises(ShareLinkDecodeError, match="중복"):
        codec.decode(dup_tok)

    # Oversized decompression bomb is rejected
    bomb = zlib.compress(b" " * (share_link_module.MAX_DECOMPRESSED_BYTES + 1024), level=9)
    bomb_tok = TOKEN_PREFIX_ZLIB + base64.urlsafe_b64encode(bomb).rstrip(b"=").decode()
    with pytest.raises(ShareLinkDecodeError, match="최대 허용"):
        codec.decode(bomb_tok)


# --- 6. Static honesty guard: zero hardcoded gravity or liquid density literals ------------------------------


def test_no_hardcoded_gravity_or_liquid_density_literals():
    src = Path(share_link_module.__file__).read_text(encoding="utf-8")
    banned_tokens = ("9.81", "9.80665", "3.72", "3.71", "1.62", "998.2", "1025", "1026", "1000")
    for token in banned_tokens:
        assert not re.search(rf"(?<![0-9.]){re.escape(token)}(?![0-9.])", src), (
            f"banned physical literal {token!r} found in share_link.py"
        )
    assert len(PLATFORM_COMPONENTS) == 8
