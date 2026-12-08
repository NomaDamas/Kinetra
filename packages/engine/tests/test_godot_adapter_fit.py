"""Tests for GD-01 Godot + Jolt adapter-fit gate evaluator (#249).

Verifies:
1. All P1/P2/T1/T2/T3 criteria and GD-01 adapter checks evaluate honestly against `engine.md` Section 6.1.
2. Every unmeasured or loaded-only item is marked `AdapterFitStatus.UNVERIFIED` with an explicit `[확인 필요]` marker.
3. No fabricated benchmark numbers are injected; real committed repository snapshot keeps GD track closed (`hold_pending_evidence`).
4. Live C-05c conformance check runs all 15 recorded language-neutral cases against `ReferenceClient` and detects failures honestly.
5. Opening the GD track and passing GD-01 requires P1 + P2 + at least one measured trigger (T1/T2/T3) + available Godot binary + verified 15/15 Godot conformance.
6. No hardcoded gravity or liquid density literals appear in `godot_adapter.py`.
"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_engine.compat import (
    ADAPTER_FIT_SCHEMA_VERSION,
    CONFORMANCE_CASES_REQUIRED,
    GODOT_PLAY_PHYSICS_LABELS,
    UNVERIFIED_MARKER,
    AdapterFitCheck,
    AdapterFitStatus,
    ConformanceCaseResult,
    ConformanceSummary,
    GodotAdapterFitEvaluator,
    GodotAdapterInputs,
    GodotBinaryStatus,
    build_repository_snapshot_inputs,
    detect_godot_binary,
    evaluate_godot_adapter_fit,
    evaluate_repository_godot_adapter_fit,
    render_markdown_summary,
    run_conformance_gate_check,
)
from kinetra_engine.compat import godot_adapter as godot_adapter_module
from kinetra_engine.open_world_budget import (
    ExternalEngineMeasurement,
    LatencyMeasurement,
    TrackDecision,
    XrFrameRateMeasurement,
)
from kinetra_engine.protocol.client import ReferenceClient

REPO_ROOT = Path(__file__).resolve().parents[3]


def _ext(
    engine: str,
    *,
    n_bodies: int = 1000,
    rtf: float = 0.25,
    is_idle: bool = True,
    cores: int = 8,
    load_range: tuple[float, float] = (0.3, 0.5),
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


def _available_godot() -> GodotBinaryStatus:
    return GodotBinaryStatus(
        available=True,
        binary_path="/usr/local/bin/godot4",
        version_output="4.7.2.stable.official",
        note="Godot 바이너리 확인: /usr/local/bin/godot4 (4.7.2.stable.official)",
    )


def _unavailable_godot() -> GodotBinaryStatus:
    return GodotBinaryStatus(
        available=False,
        binary_path=None,
        version_output=None,
        note=f"호스트 PATH에서 Godot 실행 파일을 찾지 못함 {UNVERIFIED_MARKER}",
    )


def _passing_conformance(client_name: str = "godot") -> ConformanceSummary:
    results = tuple(
        ConformanceCaseResult(case_name=name, rules=("G5",), passed=True)
        for name in CONFORMANCE_CASES_REQUIRED
    )
    return ConformanceSummary(
        client_name=client_name,
        cases_total=len(results),
        cases_passed=len(results),
        cases_failed=0,
        missing_required_cases=(),
        results=results,
        verified=True,
        note=f"{client_name}: C-05c 적합성 사례 {len(results)}/{len(results)}건 통과",
    )


def _failing_conformance(client_name: str = "godot") -> ConformanceSummary:
    results = tuple(
        ConformanceCaseResult(
            case_name=name,
            rules=("D2",),
            passed=(name != "10-violation-applied-skips-a-revision"),
            problems=() if name != "10-violation-applied-skips-a-revision" else ("did not raise revision_gap",),
        )
        for name in CONFORMANCE_CASES_REQUIRED
    )
    return ConformanceSummary(
        client_name=client_name,
        cases_total=len(results),
        cases_passed=len(results) - 1,
        cases_failed=1,
        missing_required_cases=(),
        results=results,
        verified=False,
        note=f"{client_name}: C-05c 적합성 미통과 (실패 1건)",
    )


# --- 1. Repository snapshot & explicit [확인 필요] honesty ----------------------------------------------------


def test_repository_snapshot_keeps_gd_track_closed_with_explicit_unverified_markers():
    report = evaluate_repository_godot_adapter_fit(REPO_ROOT, run_reference_conformance=True, s1_go_passed=False)

    assert report.schema_version == ADAPTER_FIT_SCHEMA_VERSION
    assert report.track_decision is TrackDecision.HOLD_PENDING_EVIDENCE
    assert report.adapter_fit_status is AdapterFitStatus.UNVERIFIED
    assert report.gd_track_may_open is False
    assert report.gd01_conformance_passed is False

    # P1 not met, P2 verified via live 15/15 ReferenceClient run
    assert report.check_by_code("P1").status is AdapterFitStatus.FAIL
    assert report.check_by_code("P2").status is AdapterFitStatus.PASS
    assert report.reference_conformance is not None
    assert report.reference_conformance.verified is True
    assert report.reference_conformance.cases_total == len(CONFORMANCE_CASES_REQUIRED) == 15
    assert report.reference_conformance.cases_passed == 15
    assert report.reference_conformance.cases_failed == 0

    # T1 (Jolt loaded-only), T2 (unmeasured), T3 (unmeasured), GD01_CONFORMANCE (unrun) -> all UNVERIFIED with [확인 필요]
    for code in ("T1", "T2", "T3", "GD01_CONFORMANCE"):
        chk = report.check_by_code(code)
        assert chk.status is AdapterFitStatus.UNVERIFIED
        assert chk.unverified_marker is True
        assert UNVERIFIED_MARKER in chk.summary

    assert report.switch_report.mujoco_t1_is_idle is True
    assert report.switch_report.jolt_t1_is_idle is False
    assert len(report.unverified_items) >= 4
    assert all(UNVERIFIED_MARKER in item for item in report.unverified_items)

    # Required V1 play-physics labels are attached verbatim
    assert report.required_play_physics_labels == GODOT_PLAY_PHYSICS_LABELS
    assert report.required_play_physics_labels["play_physics"] == "플레이 물리. 판정이 아닙니다"

    # Canonical JSON round-trip & Markdown table rendering
    canonical = report.to_canonical_json()
    parsed = json.loads(canonical)
    assert parsed["track_decision"] == "hold_pending_evidence"
    assert parsed["gd_track_may_open"] is False

    md = render_markdown_summary(report)
    assert "| **P1** |" in md
    assert "| **P2** |" in md
    assert "| **T1** |" in md
    assert "| **T2** |" in md
    assert "| **T3** |" in md
    assert UNVERIFIED_MARKER in md


def test_unverified_check_model_enforces_honesty_marker():
    with pytest.raises(ValidationError, match="unverified_marker"):
        AdapterFitCheck(
            code="T2",
            category="trigger",
            title="종단 지연",
            status=AdapterFitStatus.UNVERIFIED,
            unverified_marker=True,
            summary="실측 없음",  # missing [확인 필요]
        )

    with pytest.raises(ValidationError, match="available=True"):
        GodotBinaryStatus(available=True, binary_path=None, note="ok")

    with pytest.raises(ValidationError, match=re.escape(UNVERIFIED_MARKER)):
        GodotBinaryStatus(available=False, binary_path=None, note="missing godot without marker")


# --- 2. P1/P2/T1/T2/T3 gate transitions -----------------------------------------------------------------------


def test_gd01_passes_only_when_prereqs_trigger_runtime_and_conformance_all_verified():
    inputs = GodotAdapterInputs(
        s1_go_passed=True,
        s1_go_evidence="V-05 #237 통과",
        headless_conformance_passed=True,
        reference_conformance=_passing_conformance("reference"),
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.2426, is_idle=True),
        jolt_t1=_ext("jolt", n_bodies=1000, rtf=1.42, is_idle=True),
        godot_binary=_available_godot(),
        godot_conformance=_passing_conformance("godot"),
    )
    report = evaluate_godot_adapter_fit(inputs)

    assert report.track_decision is TrackDecision.OPEN_GD_TRACK
    assert report.gd_track_may_open is True
    assert report.gd01_conformance_passed is True
    assert report.adapter_fit_status is AdapterFitStatus.PASS
    assert report.check_by_code("P1").status is AdapterFitStatus.PASS
    assert report.check_by_code("P2").status is AdapterFitStatus.PASS
    assert report.check_by_code("T1").status is AdapterFitStatus.PASS
    assert report.check_by_code("GD01_RUNTIME").status is AdapterFitStatus.PASS
    assert report.check_by_code("GD01_CONFORMANCE").status is AdapterFitStatus.PASS
    # T2 & T3 remain explicitly unverified even when T1 opened the track
    assert report.check_by_code("T2").status is AdapterFitStatus.UNVERIFIED
    assert report.check_by_code("T3").status is AdapterFitStatus.UNVERIFIED


def test_gd01_stays_unverified_when_track_opens_but_godot_conformance_not_run():
    inputs = GodotAdapterInputs(
        s1_go_passed=True,
        headless_conformance_passed=True,
        mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.24, is_idle=True),
        jolt_t1=_ext("jolt", n_bodies=1000, rtf=1.30, is_idle=True),
        godot_binary=_unavailable_godot(),
        godot_conformance=None,
    )
    report = evaluate_godot_adapter_fit(inputs)

    assert report.track_decision is TrackDecision.OPEN_GD_TRACK
    assert report.gd_track_may_open is True
    assert report.gd01_conformance_passed is False
    assert report.adapter_fit_status is AdapterFitStatus.UNVERIFIED
    assert report.check_by_code("GD01_RUNTIME").status is AdapterFitStatus.UNVERIFIED
    assert report.check_by_code("GD01_CONFORMANCE").status is AdapterFitStatus.UNVERIFIED


def test_gd01_fails_when_godot_conformance_fails_or_all_triggers_not_met():
    # Case A: Track opens via T2, but Godot client fails one C-05c case -> overall FAIL
    rep_conf_fail = evaluate_godot_adapter_fit(
        GodotAdapterInputs(
            s1_go_passed=True,
            headless_conformance_passed=True,
            mujoco_latency=LatencyMeasurement(
                engine_name="mujoco",
                includes_real_core=True,
                n_bodies=200,
                p50_ms=95.0,
                p95_ms=145.0,
                source_ref="test://lat/mj",
            ),
            jolt_latency=LatencyMeasurement(
                engine_name="jolt",
                includes_real_core=False,
                n_bodies=200,
                p50_ms=30.0,
                p95_ms=52.0,
                source_ref="test://lat/jt",
            ),
            godot_binary=_available_godot(),
            godot_conformance=_failing_conformance("godot"),
        )
    )
    assert rep_conf_fail.check_by_code("T2").status is AdapterFitStatus.PASS
    assert rep_conf_fail.check_by_code("GD01_CONFORMANCE").status is AdapterFitStatus.FAIL
    assert rep_conf_fail.adapter_fit_status is AdapterFitStatus.FAIL

    # Case B: All triggers measured and none met -> STAY_WEB_ONLY and adapter_fit_status FAIL
    rep_stay = GodotAdapterFitEvaluator().evaluate(
        GodotAdapterInputs(
            s1_go_passed=True,
            headless_conformance_passed=True,
            mujoco_t1=_ext("mujoco", n_bodies=1000, rtf=0.24, is_idle=True),
            jolt_t1=_ext("jolt", n_bodies=1000, rtf=0.70, is_idle=True),
            mujoco_latency=LatencyMeasurement(
                engine_name="mujoco",
                includes_real_core=True,
                n_bodies=200,
                p50_ms=40.0,
                p95_ms=78.0,
                source_ref="test://lat/mj",
            ),
            jolt_latency=LatencyMeasurement(
                engine_name="jolt",
                includes_real_core=False,
                n_bodies=200,
                p50_ms=25.0,
                p95_ms=50.0,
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
            godot_binary=_available_godot(),
        )
    )
    assert rep_stay.track_decision is TrackDecision.STAY_WEB_ONLY
    assert rep_stay.gd_track_may_open is False
    assert rep_stay.adapter_fit_status is AdapterFitStatus.FAIL
    assert rep_stay.check_by_code("T1").status is AdapterFitStatus.FAIL
    assert rep_stay.check_by_code("T2").status is AdapterFitStatus.FAIL
    assert rep_stay.check_by_code("T3").status is AdapterFitStatus.FAIL


def test_t3_real_headset_xr_trigger_opens_gd_track_when_prereqs_met():
    report = evaluate_godot_adapter_fit(
        GodotAdapterInputs(
            s1_go_passed=True,
            headless_conformance_passed=True,
            webxr_real_headset=XrFrameRateMeasurement(
                client_name="webxr",
                headset_model="Quest3",
                target_refresh_hz=90.0,
                achieved_fps_p50=74.0,
                achieved_fps_p05=61.0,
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
            godot_binary=_available_godot(),
            godot_conformance=_passing_conformance("godot"),
        )
    )
    assert report.check_by_code("T3").status is AdapterFitStatus.PASS
    assert report.track_decision is TrackDecision.OPEN_GD_TRACK
    assert report.adapter_fit_status is AdapterFitStatus.PASS


# --- 3. Live C-05c conformance gate runner & binary detection ------------------------------------------------


def test_run_conformance_gate_check_passes_reference_client_and_catches_broken_client():
    ok = asyncio.run(run_conformance_gate_check(ReferenceClient, client_name="reference"))
    assert ok.verified is True
    assert ok.cases_total == 15
    assert ok.cases_passed == 15
    assert ok.cases_failed == 0
    assert ok.missing_required_cases == ()

    class _BrokenClient(ReferenceClient):
        async def _send(self, message):  # type: ignore[override]
            # Corrupt protocol version on hello so cases fail
            if message.get("type") == "hello":
                message = {**message, "protocol": 999}
            await super()._send(message)

    broken = asyncio.run(run_conformance_gate_check(_BrokenClient, client_name="broken"))
    assert broken.verified is False
    assert broken.cases_failed > 0


def test_detect_godot_binary_handles_missing_candidates_honestly():
    status = detect_godot_binary(candidates=("definitely-nonexistent-godot-binary-xyz",))
    assert status.available is False
    assert status.binary_path is None
    assert UNVERIFIED_MARKER in status.note


def test_build_repository_snapshot_inputs_without_running_conformance():
    inputs = build_repository_snapshot_inputs(REPO_ROOT, run_reference_conformance=False)
    assert inputs.s1_go_passed is False
    assert inputs.mujoco_t1 is not None and inputs.mujoco_t1.is_idle_measurement is True
    assert inputs.jolt_t1 is not None and inputs.jolt_t1.is_idle_measurement is False
    assert inputs.mujoco_latency is None
    assert inputs.jolt_latency is None
    assert inputs.webxr_real_headset is None
    assert inputs.godot_openxr_real_headset is None
    assert inputs.godot_conformance is None


# --- 4. Static honesty guard: no hardcoded gravity or liquid density literals --------------------------------


def test_no_hardcoded_gravity_or_liquid_density_literals():
    src = Path(godot_adapter_module.__file__).read_text(encoding="utf-8")
    # Strip docstrings/comments? Check whole file for banned physical literals as numeric tokens
    banned_tokens = ("9.81", "9.80665", "3.72", "3.71", "1.62", "998.2", "1025", "1026")
    for token in banned_tokens:
        assert not re.search(rf"(?<![0-9.]){re.escape(token)}(?![0-9.])", src), f"banned literal {token} found"
