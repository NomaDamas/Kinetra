"""Verification tests for [A0-03c] idle-machine Jolt multi-body RTF research report (#431).

Verifies without fabricating any benchmark measurements:
1. `docs/research/a003c-idle-jolt-rtf.md` exists, carries issue #431, G1/V1 provenance,
   honest `[확인 필요]` markers for the unexecuted Linux idle rerun, and real observed
   `tacticall-rt05` host hardware/load probe details.
2. Every prior merged A0-03a RTF, step count, joint-release count, load range, and
   determinism hash cited in the report matches the committed JSON artifacts
   `spikes/godot-jolt/results/a0-03a-main.json` and `a0-03a-small.json` verbatim.
3. The live Godot binary probe (`detect_godot_binary()` and `spikes/godot-jolt/scale.py`
   exit code 4 when absent) is consistent with the report's honest blocked state, and
   `load_jolt_a003a_reference` + `evaluate_repository_godot_adapter_fit` keep T1
   undetermined (`hold_pending_evidence`) rather than claiming an idle Jolt pass.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path

import pytest

from kinetra_engine.compat import (
    UNVERIFIED_MARKER,
    AdapterFitStatus,
    detect_godot_binary,
    evaluate_repository_godot_adapter_fit,
)
from kinetra_engine.open_world_budget import (
    TrackDecision,
    load_jolt_a003a_reference,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
REPORT_PATH = REPO_ROOT / "docs" / "research" / "a003c-idle-jolt-rtf.md"
A003A_MAIN_JSON = REPO_ROOT / "spikes" / "godot-jolt" / "results" / "a0-03a-main.json"
A003A_SMALL_JSON = REPO_ROOT / "spikes" / "godot-jolt" / "results" / "a0-03a-small.json"
SCALE_SCRIPT = REPO_ROOT / "spikes" / "godot-jolt" / "scale.py"


@pytest.fixture(scope="module")
def report_text() -> str:
    assert REPORT_PATH.is_file(), f"Missing A0-03c research report: {REPORT_PATH}"
    return REPORT_PATH.read_text(encoding="utf-8")


@pytest.fixture(scope="module")
def a003a_main() -> dict:
    assert A003A_MAIN_JSON.is_file(), f"Missing A0-03a main results JSON: {A003A_MAIN_JSON}"
    return json.loads(A003A_MAIN_JSON.read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def a003a_small() -> dict:
    assert A003A_SMALL_JSON.is_file(), f"Missing A0-03a small results JSON: {A003A_SMALL_JSON}"
    return json.loads(A003A_SMALL_JSON.read_text(encoding="utf-8"))


def test_a003c_report_contains_required_metadata_and_honest_unverified_markers(report_text: str):
    assert "#431" in report_text
    assert "A0-03c" in report_text
    assert "V1 정직한 판정" in report_text
    assert "G1" in report_text
    assert UNVERIFIED_MARKER in report_text
    assert "tacticall-rt05" in report_text
    assert "Intel(R) Core(TM) i7-7700" in report_text
    assert "load average" in report_text
    assert "spikes/godot-jolt/results/a0-03a-main.json" in report_text
    assert "spikes/godot-jolt/results/a0-03a-small.json" in report_text
    assert "hold_pending_evidence" in report_text
    # Ensure every required scene from the A0-03c matrix appears in the report.
    for scene_label in ("pile-200", "pile-1000", "pile-5000", "break-0", "break-1000"):
        assert scene_label in report_text
    # Settled-pile and #332 same-day parity requirements must be tracked explicitly.
    assert "정착 뒤" in report_text
    assert "#332" in report_text


def test_a003c_report_matches_committed_a003a_main_json_verbatim(report_text: str, a003a_main: dict):
    machine = a003a_main["machine"]
    assert machine["cpu"] in report_text
    assert machine["godot_version"] in report_text
    assert machine["godot_binary_sha256"] in report_text

    entries = {entry["label"]: entry for entry in a003a_main["results"]}
    assert set(entries) == {"pile-200", "pile-1000", "pile-5000", "break-0", "break-1000"}

    for label, entry in entries.items():
        assert entry["determinism"]["identical"] is True, label
        assert entry["determinism_threads1_vs_default"]["identical"] is True, label
        first_hash_prefix = entry["runs"][0]["final_hash"][:16]
        assert first_hash_prefix in report_text, f"Missing hash prefix for {label}"

        for run in [*entry["runs"], entry["threads1_run"]]:
            rtf_4dp = f"{run['rtf']:.4f}"
            assert rtf_4dp in report_text, f"Missing RTF {rtf_4dp} for {label} ({run['variant']})"
            load_before_1m = f"{run['loadavg_before'][0]:.1f}"
            load_after_1m = f"{run['loadavg_after'][0]:.1f}"
            assert f"{load_before_1m} → {load_after_1m}" in report_text, (
                f"Missing load average transition for {label} ({run['variant']})"
            )


def test_a003c_report_matches_committed_a003a_small_json_verbatim(report_text: str, a003a_small: dict):
    entries = {entry["label"]: entry for entry in a003a_small["results"]}
    assert set(entries) == {"pile-200", "break-0"}
    for label, entry in entries.items():
        for run in [*entry["runs"], entry["threads1_run"]]:
            rtf_4dp = f"{run['rtf']:.4f}"
            assert rtf_4dp in report_text, f"Missing small-run RTF {rtf_4dp} for {label}"


def test_a003a_reference_loader_and_gd_gate_keep_t1_undetermined():
    jolt_ref = load_jolt_a003a_reference(A003A_MAIN_JSON)
    assert jolt_ref.engine_name == "jolt"
    assert jolt_ref.scene_label == "pile-1000"
    assert jolt_ref.n_bodies == 1000
    assert jolt_ref.rtf_wall_values == (0.134, 0.194)
    assert jolt_ref.rtf_wall_median == pytest.approx(0.164)
    assert jolt_ref.is_idle_measurement is False
    assert jolt_ref.source_badge == "estimate"

    gate = evaluate_repository_godot_adapter_fit(
        REPO_ROOT,
        run_reference_conformance=False,
        s1_go_passed=False,
    )
    assert gate.track_decision is TrackDecision.HOLD_PENDING_EVIDENCE
    assert gate.gd_track_may_open is False
    t1_check = gate.check_by_code("T1")
    assert t1_check.status is AdapterFitStatus.UNVERIFIED
    assert t1_check.unverified_marker is True
    assert UNVERIFIED_MARKER in t1_check.summary


def test_godot_probe_and_scale_driver_missing_binary_exit_code(report_text: str):
    godot_status = detect_godot_binary()
    if not godot_status.available:
        assert godot_status.binary_path is None
        assert UNVERIFIED_MARKER in godot_status.note
        assert "종료 코드 4" in report_text

    # scale.py must fail cleanly with exit code 4 when pointed at an absent binary.
    proc = subprocess.run(
        [sys.executable, str(SCALE_SCRIPT), "--godot", "/nonexistent/godot-bin", "--bodies", "200", "--no-break"],
        capture_output=True,
        text=True,
        check=False,
    )
    assert proc.returncode == 4
    assert "Godot binary not found" in proc.stderr
