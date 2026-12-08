"""Tests for M-05 open-world map & multi-body performance budget and `engine.md` trigger re-evaluation (#243)."""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import load_body
from kinetra_engine.open_world_budget import (
    BINARY_FRAME_HEADER_BYTES,
    DEFAULT_BANDWIDTH_BUDGET_MBPS,
    DEFAULT_POSE_RATE_HZ,
    POSE_BYTES_PER_BODY,
    QUANTIZED_POSE_BYTES_PER_BODY,
    BenchmarkSceneSpec,
    BudgetStatus,
    ExternalEngineMeasurement,
    HostLoadSnapshot,
    LatencyMeasurement,
    MultiBodyMeasurement,
    MultiBodyRunSample,
    MultiBodyWorkloadBudget,
    OpenWorldMapSpec,
    SceneKind,
    ScopeOwner,
    TrackDecision,
    TriggerStatus,
    XrFrameRateMeasurement,
    build_benchmark_mjcf,
    estimate_pose_stream_mbps,
    evaluate_coordinate_precision,
    evaluate_multibody_workload_budget,
    evaluate_open_world_map_budget,
    evaluate_switch_conditions,
    float32_ulp_at,
    load_jolt_a003a_reference,
    report_to_canonical_json,
    run_mujoco_multibody_benchmark,
    save_report_json,
)

REPO_ROOT = Path(__file__).resolve().parents[3]


# --- 1. Analytical coordinate precision & open-world map budgets ----------------------------------------------


def test_float32_ulp_matches_ieee754_binary32_powers_of_two():
    assert float32_ulp_at(0.0) == 0.0
    # At 1.0 m: 2^-23
    assert float32_ulp_at(1.0) == pytest.approx(2.0**-23)
    # At 2,000 m (2^10 <= 2000 < 2^11 -> exp=10): ULP = 2^(10-23) = 2^-13 ≈ 0.12207 mm
    assert float32_ulp_at(2000.0) == pytest.approx(2.0**-13)
    # At 16,384 m (2^14): ULP = 2^(14-23) = 2^-9 ≈ 1.953125 mm (> 1 mm)
    assert float32_ulp_at(16384.0) == pytest.approx(2.0**-9)
    assert float32_ulp_at(-16384.0) == float32_ulp_at(16384.0)
    with pytest.raises(ValueError):
        float32_ulp_at(math.nan)


def test_coordinate_precision_flags_large_map_without_floating_origin_and_passes_with_it():
    # 40 km x 40 km map -> max world coord = 20,000 m -> world ULP = 2^(14-23) ≈ 1.953 mm > 1 mm limit
    spec_raw = OpenWorldMapSpec(
        map_id="huge_raw",
        extent_x_m=40000.0,
        extent_y_m=40000.0,
        chunk_size_m=250.0,
        active_radius_chunks=2,
        total_world_bodies=2000,
        active_sim_bodies=200,
        use_floating_origin=False,
    )
    rep_raw = evaluate_coordinate_precision(spec_raw)
    assert rep_raw.requires_floating_origin is True
    assert rep_raw.world_origin_ulp_m > spec_raw.float32_precision_limit_m
    assert rep_raw.status is BudgetStatus.EXCEEDED

    spec_fo = spec_raw.model_copy(update={"map_id": "huge_fo", "use_floating_origin": True})
    rep_fo = evaluate_coordinate_precision(spec_fo)
    assert rep_fo.requires_floating_origin is True
    assert rep_fo.floating_origin_ulp_m <= spec_fo.float32_precision_limit_m
    assert rep_fo.status is BudgetStatus.WITHIN_BUDGET


def test_pose_stream_bandwidth_matches_engine_md_values_and_streaming_reduces_bitrate():
    # engine.md 3.2(나): 60 Hz, 28 B/body -> 200 ~ 2.70 Mbps, 1000 ~ 13.45 Mbps, 5000 ~ 67.21 Mbps
    bw_200 = estimate_pose_stream_mbps(200, DEFAULT_POSE_RATE_HZ, bytes_per_body=POSE_BYTES_PER_BODY)
    bw_1000 = estimate_pose_stream_mbps(1000, DEFAULT_POSE_RATE_HZ, bytes_per_body=POSE_BYTES_PER_BODY)
    bw_5000 = estimate_pose_stream_mbps(5000, DEFAULT_POSE_RATE_HZ, bytes_per_body=POSE_BYTES_PER_BODY)
    assert bw_200 == pytest.approx((BINARY_FRAME_HEADER_BYTES + 200 * 28) * 60 * 8 / 1e6)
    assert 2.68 <= bw_200 <= 2.72
    assert 13.40 <= bw_1000 <= 13.50
    assert 67.15 <= bw_5000 <= 67.25

    bw_200_q = estimate_pose_stream_mbps(200, DEFAULT_POSE_RATE_HZ, bytes_per_body=QUANTIZED_POSE_BYTES_PER_BODY)
    assert bw_200_q < bw_200

    with pytest.raises(ValueError):
        estimate_pose_stream_mbps(-1)
    with pytest.raises(ValueError):
        estimate_pose_stream_mbps(10, 0.0)


def test_open_world_map_budget_streaming_vs_raw_and_validation():
    raw_spec = OpenWorldMapSpec(
        map_id="map_4km_full",
        planet="earth",
        extent_x_m=4000.0,
        extent_y_m=4000.0,
        chunk_size_m=250.0,
        active_radius_chunks=2,
        total_world_bodies=1000,
        active_sim_bodies=1000,
        use_floating_origin=True,
        use_partial_frames=False,
    )
    raw_rep = evaluate_open_world_map_budget(raw_spec)
    assert raw_rep.chunk_grid_x == 16 and raw_rep.chunk_grid_y == 16
    assert raw_rep.total_chunks == 256
    assert raw_rep.active_chunks == 25
    assert raw_rep.bandwidth.status is BudgetStatus.EXCEEDED
    assert raw_rep.scope_owner is ScopeOwner.GD_CONDITIONAL_TRACK

    streamed_spec = OpenWorldMapSpec(
        map_id="map_4km_stream",
        planet="mars",
        extent_x_m=4000.0,
        extent_y_m=4000.0,
        chunk_size_m=250.0,
        active_radius_chunks=2,
        total_world_bodies=1000,
        active_sim_bodies=200,
        use_floating_origin=True,
        use_partial_frames=True,
    )
    streamed_rep = evaluate_open_world_map_budget(streamed_spec)
    assert streamed_rep.bandwidth.status is BudgetStatus.WITHIN_BUDGET
    assert streamed_rep.bandwidth.streamed_mbps <= DEFAULT_BANDWIDTH_BUDGET_MBPS
    assert streamed_rep.bandwidth.compression_ratio > 4.5
    assert streamed_rep.scope_owner is ScopeOwner.WEB_WITH_STREAMING

    small_spec = OpenWorldMapSpec(
        map_id="map_small",
        planet="moon",
        extent_x_m=500.0,
        extent_y_m=500.0,
        chunk_size_m=250.0,
        active_radius_chunks=1,
        total_world_bodies=100,
        active_sim_bodies=100,
    )
    assert evaluate_open_world_map_budget(small_spec).scope_owner is ScopeOwner.WEB_CORE

    # Validation invariants
    with pytest.raises(ValidationError):
        OpenWorldMapSpec(map_id="bad_planet", planet="pluto")
    with pytest.raises(ValidationError):
        OpenWorldMapSpec(map_id="bad_counts", total_world_bodies=100, active_sim_bodies=150)
    with pytest.raises(ValidationError):
        OpenWorldMapSpec(map_id="bad_chunk", extent_x_m=200.0, extent_y_m=200.0, chunk_size_m=500.0)


# --- 2. Deterministic MJCF builder (reads gravity/friction from data/bodies) & real MuJoCo runner -------------


@pytest.mark.parametrize("planet", ["earth", "mars", "moon"])
def test_build_benchmark_mjcf_reads_planet_gravity_and_friction_from_data_bodies(planet: str):
    body_data = load_body(planet)
    spec = BenchmarkSceneSpec(
        label=f"check-{planet}",
        scene_kind=SceneKind.PILE,
        planet=planet,
        n_bodies=10,
        seed=42,
        steps_target=20,
    )
    xml_a, n_bodies_a, n_welds_a = build_benchmark_mjcf(spec)
    xml_b, n_bodies_b, n_welds_b = build_benchmark_mjcf(spec)
    assert xml_a == xml_b
    assert (n_bodies_a, n_welds_a) == (10, 0)
    expected_g = f'gravity="0 0 {-float(body_data.gravity.value):.8f}"'
    expected_mu = f'friction="{float(body_data.ground_friction.value.value):.6f} 0.005 0.0001"'
    assert expected_g in xml_a
    assert expected_mu in xml_a


def test_run_mujoco_multibody_benchmark_pile_islands_and_break_are_deterministic_and_tagged():
    # 1. Pile scene
    pile_spec = BenchmarkSceneSpec(
        label="test-pile-30",
        scene_kind=SceneKind.PILE,
        planet="earth",
        n_bodies=30,
        timestep_s=0.002,
        steps_target=40,
        seed=7,
        repeats=2,
        hash_every_steps=10,
    )
    pile_m = run_mujoco_multibody_benchmark(pile_spec)
    assert pile_m.engine_name == "mujoco"
    assert pile_m.platform is not None
    assert pile_m.platform.engine.name == "mujoco"
    assert pile_m.deterministic_match is True
    assert len(pile_m.runs) == 2
    assert pile_m.runs[0].final_qpos_hash == pile_m.runs[1].final_qpos_hash
    assert pile_m.runs[0].finite is True
    assert pile_m.runs[0].ncon_max > 0
    assert pile_m.rtf_wall_median > 0.0

    # 2. Clustered open-world islands across 4 km map
    island_spec = BenchmarkSceneSpec(
        label="test-islands-4km-40",
        scene_kind=SceneKind.CLUSTERED_ISLANDS,
        planet="mars",
        n_bodies=40,
        n_islands=4,
        map_extent_m=4000.0,
        timestep_s=0.002,
        steps_target=30,
        seed=3,
        repeats=2,
        hash_every_steps=10,
    )
    island_m = run_mujoco_multibody_benchmark(island_spec)
    assert island_m.deterministic_match is True
    assert island_m.runs[0].n_bodies_total == 40
    assert island_m.runs[0].max_body_coord_m >= 900.0
    assert island_m.runs[0].finite is True

    # 3. Break + pile scene verifies weld deactivation
    brk_spec = BenchmarkSceneSpec(
        label="test-break20-pile20",
        scene_kind=SceneKind.BREAK_PLUS_PILE,
        planet="moon",
        n_bodies=20,
        n_welds=20,
        timestep_s=0.002,
        steps_target=50,
        seed=0,
        repeats=2,
        hash_every_steps=25,
    )
    brk_m = run_mujoco_multibody_benchmark(brk_spec)
    assert brk_m.deterministic_match is True
    assert brk_m.runs[0].n_bodies_total == 40
    assert brk_m.runs[0].n_welds_total == 20
    assert brk_m.runs[0].n_welds_released == 20
    assert brk_m.runs[0].finite is True


# --- 3. engine.md Section 6.1 switch condition re-evaluation --------------------------------------------------


def _ext(
    engine: str,
    *,
    n_bodies: int = 1000,
    rtf: float = 0.25,
    is_idle: bool = True,
    cores: int = 8,
    load_range: tuple[float, float] = (0.4, 0.6),
) -> ExternalEngineMeasurement:
    return ExternalEngineMeasurement(
        engine_name=engine,  # type: ignore[arg-type]
        engine_version=f"{engine}-test",
        scene_label=f"pile-{n_bodies}",
        n_bodies=n_bodies,
        rtf_wall_values=(rtf, rtf),
        rtf_wall_median=rtf,
        build_or_compile_s=0.1,
        cores_logical=cores,
        load_1m_range=load_range,
        is_idle_measurement=is_idle,
        source_badge="sim" if is_idle else "estimate",
        source_ref=f"test://{engine}/pile-{n_bodies}",
    )


def test_switch_conditions_reject_idle_claim_when_load_exceeds_cores():
    with pytest.raises(ValidationError, match="cannot mark measurement as idle"):
        _ext("jolt", is_idle=True, cores=8, load_range=(2.0, 12.0))


def test_switch_conditions_hold_when_jolt_is_loaded_or_missing():
    # Current real repository state: MuJoCo idle measured < 1.0, Jolt only loaded (A0-03a)
    jolt_ref = load_jolt_a003a_reference(REPO_ROOT / "spikes/godot-jolt/results/a0-03a-main.json")
    assert jolt_ref.is_idle_measurement is False
    assert jolt_ref.n_bodies == 1000
    assert jolt_ref.rtf_wall_median < 1.0

    rep = evaluate_switch_conditions(
        s1_go_passed=False,
        headless_conformance_passed=True,
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.2426, is_idle=True),
        jolt_t1=jolt_ref,
        mujoco_200=_ext("mujoco", n_bodies=200, rtf=1.3016, is_idle=True),
    )
    assert rep.decision is TrackDecision.HOLD_PENDING_EVIDENCE
    by_code = {c.code: c for c in (*rep.prerequisites, *rep.triggers)}
    assert by_code["P1"].status is TriggerStatus.NOT_MET
    assert by_code["P2"].status is TriggerStatus.MET
    assert by_code["T1"].status is TriggerStatus.UNDETERMINED
    assert by_code["T2"].status is TriggerStatus.UNDETERMINED
    assert by_code["T3"].status is TriggerStatus.UNDETERMINED
    assert rep.mujoco_t1_is_idle is True
    assert rep.jolt_t1_is_idle is False
    assert len(rep.scope_matrix) == 4
    assert any("A0-03c" in action for action in rep.next_actions)


def test_switch_conditions_open_gd_only_when_prereqs_and_measured_trigger_hold():
    # Case A: T1 met on idle machine, but P1 not met -> HOLD, never OPEN
    rep_no_p1 = evaluate_switch_conditions(
        s1_go_passed=False,
        headless_conformance_passed=True,
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.24, is_idle=True),
        jolt_t1=_ext("jolt", n_bodies=1000, rtf=1.35, is_idle=True),
    )
    assert {c.code: c.status for c in rep_no_p1.triggers}["T1"] is TriggerStatus.MET
    assert rep_no_p1.decision is TrackDecision.HOLD_PENDING_EVIDENCE

    # Case B: P1 & P2 met AND T1 met on idle machine -> OPEN_GD_TRACK
    rep_open = evaluate_switch_conditions(
        s1_go_passed=True,
        headless_conformance_passed=True,
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.24, is_idle=True),
        jolt_t1=_ext("jolt", n_bodies=1000, rtf=1.35, is_idle=True),
    )
    assert rep_open.decision is TrackDecision.OPEN_GD_TRACK

    # Case C: P1 & P2 met, all triggers measured and NOT_MET -> STAY_WEB_ONLY
    rep_stay = evaluate_switch_conditions(
        s1_go_passed=True,
        headless_conformance_passed=True,
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.24, is_idle=True),
        jolt_t1=_ext("jolt", n_bodies=1000, rtf=0.65, is_idle=True),
        mujoco_latency=LatencyMeasurement(
            engine_name="mujoco",
            includes_real_core=True,
            n_bodies=200,
            p50_ms=40.0,
            p95_ms=72.0,
            source_ref="test://lat/mj",
        ),
        jolt_latency=LatencyMeasurement(
            engine_name="jolt",
            includes_real_core=False,
            n_bodies=200,
            p50_ms=25.0,
            p95_ms=45.0,
            source_ref="test://lat/jt",
        ),
        webxr_real_headset=XrFrameRateMeasurement(
            client_name="webxr",
            headset_model="Quest3",
            target_refresh_hz=72.0,
            achieved_fps_p50=72.0,
            achieved_fps_p05=72.0,
            after_xr06_optimization=True,
            source_ref="test://xr/web",
        ),
        godot_openxr_real_headset=XrFrameRateMeasurement(
            client_name="godot_openxr",
            headset_model="Quest3",
            target_refresh_hz=72.0,
            achieved_fps_p50=72.0,
            achieved_fps_p05=72.0,
            after_xr06_optimization=True,
            source_ref="test://xr/godot",
        ),
    )
    assert rep_stay.decision is TrackDecision.STAY_WEB_ONLY
    assert all(t.status is TriggerStatus.NOT_MET for t in rep_stay.triggers)


def test_switch_conditions_t2_and_t3_trigger_correctly():
    # T2 requires includes_real_core=True
    rep_synth = evaluate_switch_conditions(
        s1_go_passed=True,
        headless_conformance_passed=True,
        mujoco_latency=LatencyMeasurement(
            engine_name="mujoco",
            includes_real_core=False,
            n_bodies=200,
            p50_ms=80.0,
            p95_ms=130.0,
            source_ref="test://synth",
        ),
        jolt_latency=LatencyMeasurement(
            engine_name="jolt",
            includes_real_core=False,
            n_bodies=200,
            p50_ms=20.0,
            p95_ms=35.0,
            source_ref="test://jt",
        ),
    )
    assert {t.code: t.status for t in rep_synth.triggers}["T2"] is TriggerStatus.UNDETERMINED

    # Real core p95 > 100 ms & Jolt < 100 ms -> T2 MET -> OPEN_GD_TRACK
    rep_t2 = evaluate_switch_conditions(
        s1_go_passed=True,
        headless_conformance_passed=True,
        mujoco_latency=LatencyMeasurement(
            engine_name="mujoco",
            includes_real_core=True,
            n_bodies=200,
            p50_ms=70.0,
            p95_ms=125.0,
            source_ref="test://real",
        ),
        jolt_latency=LatencyMeasurement(
            engine_name="jolt",
            includes_real_core=False,
            n_bodies=200,
            p50_ms=20.0,
            p95_ms=42.0,
            source_ref="test://jt",
        ),
    )
    assert {t.code: t.status for t in rep_t2.triggers}["T2"] is TriggerStatus.MET
    assert rep_t2.decision is TrackDecision.OPEN_GD_TRACK

    # T3 MET when WebXR misses refresh after XR-06 and Godot OpenXR meets it
    rep_t3 = evaluate_switch_conditions(
        s1_go_passed=True,
        headless_conformance_passed=True,
        webxr_real_headset=XrFrameRateMeasurement(
            client_name="webxr",
            headset_model="Quest3",
            target_refresh_hz=90.0,
            achieved_fps_p50=74.0,
            achieved_fps_p05=58.0,
            after_xr06_optimization=True,
            source_ref="test://xr/web",
        ),
        godot_openxr_real_headset=XrFrameRateMeasurement(
            client_name="godot_openxr",
            headset_model="Quest3",
            target_refresh_hz=90.0,
            achieved_fps_p50=90.0,
            achieved_fps_p05=90.0,
            after_xr06_optimization=True,
            source_ref="test://xr/godot",
        ),
    )
    assert {t.code: t.status for t in rep_t3.triggers}["T3"] is TriggerStatus.MET
    assert rep_t3.decision is TrackDecision.OPEN_GD_TRACK


# --- 4. CB-12 / multi-body workload budget evaluation & canonical JSON serialization -------------------------


def test_multibody_workload_budget_evaluation_and_canonical_json_roundtrip(tmp_path: Path):
    m = run_mujoco_multibody_benchmark(
        BenchmarkSceneSpec(
            label="test-cb12-40",
            scene_kind=SceneKind.PILE,
            planet="earth",
            n_bodies=40,
            timestep_s=0.002,
            steps_target=30,
            seed=0,
            repeats=2,
            hash_every_steps=15,
        )
    )

    # Small workload covered by 40-body measurement -> WITHIN_BUDGET
    w_ok = MultiBodyWorkloadBudget(
        workload_id="combat_small",
        n_rigid_bodies=30,
        n_projectiles=10,
        target_rtf=0.5,
        max_compile_s=2.0,
        max_bandwidth_mbps=10.0,
    )
    verdict_ok = evaluate_multibody_workload_budget(w_ok, measurement=m)
    assert verdict_ok.total_dynamic_bodies == 40
    assert verdict_ok.overall_status is BudgetStatus.WITHIN_BUDGET
    assert verdict_ok.recommended_owner is ScopeOwner.WEB_CORE

    # Larger workload than measurement -> UNDETERMINED (honest, never extrapolates)
    w_big = MultiBodyWorkloadBudget(
        workload_id="combat_large",
        n_rigid_bodies=1000,
        n_projectiles=200,
        target_rtf=1.0,
    )
    verdict_big = evaluate_multibody_workload_budget(w_big, measurement=m)
    assert verdict_big.rtf_status is BudgetStatus.UNDETERMINED
    assert verdict_big.bandwidth_status is BudgetStatus.EXCEEDED
    assert verdict_big.overall_status is BudgetStatus.EXCEEDED
    assert verdict_big.recommended_owner is ScopeOwner.GD_CONDITIONAL_TRACK

    # Canonical JSON persistence
    out_path = save_report_json(m, tmp_path / "m05_report.json")
    loaded = MultiBodyMeasurement.model_validate_json(out_path.read_text(encoding="utf-8"))
    assert report_to_canonical_json(loaded) == report_to_canonical_json(m)
    parsed = json.loads(out_path.read_text(encoding="utf-8"))
    assert parsed["engine_name"] == "mujoco"
    assert parsed["deterministic_match"] is True
