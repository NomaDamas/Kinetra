"""Reproducible validation for [I-01d] local STT model size and speed comparison (#493).

Checks that:
1. `docs/decisions/stt-results.json` recomputes to the exact CER/WER figures documented in
   `docs/decisions/stt.md` and `docs/research/stt-model-comparison.md` (no drift or fabricated numbers).
2. The FLEURS-3 fixture subset (`packages/engine/tests/fixtures/stt/expected.json`) matches the
   exact `small` baseline CER/WER (4.72% / 45.00%) and SHA-256 digests referenced in the report.
3. The pinned model in `kinetra_engine.stt.transcriber` remains consistent with the keep-small
   decision recorded in `docs/research/stt-model-comparison.md`.
4. `docs/research/stt-model-comparison.md` documents all 4 local Whisper tiers (`small`, `medium`,
   `large-v3-turbo`, `large-v3`), value badges (`시뮬`, `추정`, `인용`), and explicit `[확인 필요]`
   markers for unmeasured items (macOS synthetic 10 commands on larger tiers, idle-host latency, MPS).
5. The benchmark scoring helper faithfully computes micro-CER, micro-WER, and exact-match counts
   across multiple model tiers without requiring network access or downloaded model weights.
"""

from __future__ import annotations

import hashlib
import json
import statistics
from pathlib import Path

import pytest

from kinetra_engine.stt import score, transcriber

REPO_ROOT = Path(__file__).resolve().parents[3]
STT_RESULTS_PATH = REPO_ROOT / "docs" / "decisions" / "stt-results.json"
STT_DECISION_PATH = REPO_ROOT / "docs" / "decisions" / "stt.md"
STT_COMPARE_REPORT_PATH = REPO_ROOT / "docs" / "research" / "stt-model-comparison.md"
FIXTURES_DIR = Path(__file__).parent / "fixtures" / "stt"
EXPECTED_JSON_PATH = FIXTURES_DIR / "expected.json"

FLEURS3_IDS = ("fleurs1701", "fleurs1929", "fleurs1883")

# Measured FLEURS-3 transcripts from the 2026-12-10 tacticall-rt05 Linux x86_64 CPU int8 benchmark.
# Kept here so micro-CER/WER derivations in `docs/research/stt-model-comparison.md` stay machine-checked.
MEASURED_FLEURS3_TRANSCRIPTS: dict[str, dict[str, str]] = {
    "small": {
        "fleurs1701": "염소사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다.",
        "fleurs1929": "델포트로가 2세트에서 먼저 어드벤티즈를 얻었지만 6대6이 된 후 다시 타이브레이크가 필요했다.",
        "fleurs1883": "다리미 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행 금지는 2017년 3월까지이다.",
    },
    "medium": {
        "fleurs1701": "염소사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다.",
        "fleurs1929": "델포트로가 2세트에서 먼저 어드벤티즈를 얻었지만 6대6이 된 후 다시 타이브레이크가 필요했다.",
        "fleurs1883": "다리 및 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행금지는 2017년 3월까지이다.",
    },
    "large-v3-turbo": {
        "fleurs1701": "염소사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다.",
        "fleurs1929": "델포트로가 2세트에서 먼저 어드벤티즈를 얻었지만 6대6이 된 후 다시 타이 브레이크가 필요했다.",
        "fleurs1883": "다리 및 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행금지는 2017년 3월까지이다.",
    },
    "large-v3": {
        "fleurs1701": "염소 사육은 대략 1만 년 전에 이란의 자그로스 산맥에서 시작한 것으로 보입니다.",
        "fleurs1929": "델포트로가 2세트에서 먼저 어드밴티즈를 얻었지만 6대6이 된 후 다시 타이 브레이크가 필요했다.",
        "fleurs1883": "다리 및 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었으며 해당 다리의 통행금지는 2017년 3월까지이다.",
    },
}


def _fleurs3_subset(data: dict) -> dict:
    ids = set(FLEURS3_IDS)
    return {
        "cases": [c for c in data["cases"] if c["id"] in ids],
        "systems": {
            name: {
                "texts": {cid: sys_data["texts"][cid] for cid in FLEURS3_IDS},
                "wall_s": {cid: sys_data["wall_s"][cid] for cid in FLEURS3_IDS},
            }
            for name, sys_data in data["systems"].items()
        },
    }


def test_stt_results_json_recomputes_documented_i01a_metrics():
    """Verify docs/decisions/stt-results.json reproduces the exact I-01a CER/WER numbers."""
    data = score.load(STT_RESULTS_PATH)
    scores = score.score_results(data)

    cmd_group = "명령(macOS 합성음)"
    fleurs_group = "FLEURS ko_kr(사람 낭독)"

    small_cmd = scores["local-faster-whisper-small"][cmd_group]
    small_fleurs = scores["local-faster-whisper-small"][fleurs_group]
    assert small_cmd["n"] == 10
    assert small_fleurs["n"] == 5
    assert small_cmd["cer"] * 100 == pytest.approx(10.3, abs=0.06)
    assert small_cmd["wer"] * 100 == pytest.approx(46.6, abs=0.06)
    assert small_cmd["exact"] == 1
    assert small_fleurs["cer"] * 100 == pytest.approx(3.9, abs=0.06)
    assert small_fleurs["wer"] * 100 == pytest.approx(35.2, abs=0.06)
    assert small_fleurs["exact"] == 0

    api_v3_cmd = scores["api:openai/whisper-large-v3"][cmd_group]
    api_v3_fleurs = scores["api:openai/whisper-large-v3"][fleurs_group]
    assert api_v3_cmd["cer"] * 100 == pytest.approx(6.9, abs=0.06)
    assert api_v3_fleurs["cer"] * 100 == pytest.approx(1.7, abs=0.06)


def test_stt_fleurs3_subset_matches_fixtures_and_darwin_linux_small_parity():
    """FLEURS-3 fixtures match expected.json hashes and small produces identical text across Darwin/Linux."""
    orig = score.load(STT_RESULTS_PATH)
    expected = json.loads(EXPECTED_JSON_PATH.read_text(encoding="utf-8"))

    assert len(expected["cases"]) == 3
    for case in expected["cases"]:
        cid = f"fleurs{case['fleurs_id']}"
        assert cid in FLEURS3_IDS
        digest = hashlib.sha256((FIXTURES_DIR / case["file"]).read_bytes()).hexdigest()
        assert digest == case["sha256"]
        assert orig["systems"]["local-faster-whisper-small"]["texts"][cid] == case["recognized"]
        assert MEASURED_FLEURS3_TRANSCRIPTS["small"][cid] == case["recognized"]

    subset = _fleurs3_subset(orig)
    subset_scores = score.score_results(subset)
    group = "FLEURS ko_kr(사람 낭독)"

    assert subset_scores["local-faster-whisper-small"][group]["cer"] * 100 == pytest.approx(4.72, abs=0.01)
    assert subset_scores["local-faster-whisper-small"][group]["wer"] * 100 == pytest.approx(45.00, abs=0.01)
    assert subset_scores["api:openai/whisper-large-v3"][group]["cer"] * 100 == pytest.approx(3.15, abs=0.01)
    assert subset_scores["api:openai/whisper-large-v3"][group]["wer"] * 100 == pytest.approx(17.50, abs=0.01)
    assert subset_scores["api:openai/gpt-4o-transcribe"][group]["cer"] * 100 == pytest.approx(3.94, abs=0.01)
    assert subset_scores["api:elevenlabs/scribe-v2"][group]["cer"] * 100 == pytest.approx(2.36, abs=0.01)

    small_walls = list(subset["systems"]["local-faster-whisper-small"]["wall_s"].values())
    assert statistics.median(small_walls) == pytest.approx(3.999, abs=0.001)
    assert max(small_walls) == pytest.approx(5.290, abs=0.001)


def test_stt_four_local_tiers_micro_cer_and_wer_recomputation():
    """Verify the 4-tier local FLEURS-3 CER/WER table in docs/research/stt-model-comparison.md."""
    orig = score.load(STT_RESULTS_PATH)
    cases = [c for c in orig["cases"] if c["id"] in set(FLEURS3_IDS)]
    synthetic_results = {
        "cases": cases,
        "systems": {tier: {"texts": texts} for tier, texts in MEASURED_FLEURS3_TRANSCRIPTS.items()},
    }
    scored = score.score_results(synthetic_results)
    group = "FLEURS ko_kr(사람 낭독)"

    expected_metrics = {
        "small": (4.72, 45.00),
        "medium": (4.72, 37.50),
        "large-v3-turbo": (4.72, 32.50),
        "large-v3": (3.94, 27.50),
    }
    for tier, (exp_cer, exp_wer) in expected_metrics.items():
        got = scored[tier][group]
        assert got["n"] == 3
        assert got["exact"] == 0
        assert got["cer"] * 100 == pytest.approx(exp_cer, abs=0.01)
        assert got["wer"] * 100 == pytest.approx(exp_wer, abs=0.01)

    # Confirm CER does not improve for medium or large-v3-turbo over small on FLEURS-3
    assert scored["medium"][group]["cer"] == pytest.approx(scored["small"][group]["cer"])
    assert scored["large-v3-turbo"][group]["cer"] == pytest.approx(scored["small"][group]["cer"])
    assert scored["large-v3"][group]["cer"] < scored["small"][group]["cer"]


def test_stt_comparison_report_structure_badges_and_honesty_markers():
    """Verify docs/research/stt-model-comparison.md has all tiers, badges, pinned hashes, and [확인 필요]."""
    assert STT_COMPARE_REPORT_PATH.is_file()
    assert STT_DECISION_PATH.is_file()
    report = STT_COMPARE_REPORT_PATH.read_text(encoding="utf-8")

    # Links to issue #493, goal G1, core values, and prior decision
    for token in (
        "#493",
        "G1",
        "V2 상상에서 현실까지",
        "docs/decisions/stt.md",
        "docs/decisions/stt-results.json",
    ):
        assert token in report, f"missing reference token: {token}"

    # All 4 local model tiers with exact repos and revisions
    for token in (
        "Systran/faster-whisper-small",
        "536b0662742c02347bc0e980a01041f333bce120",
        "Systran/faster-whisper-medium",
        "08e178d48790749d25932bbc082711ddcfdfbc4f",
        "mobiuslabsgmbh/faster-whisper-large-v3-turbo",
        "0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf",
        "Systran/faster-whisper-large-v3",
        "edaa852ec7e145841d8ffdb056a99866b5f0a478",
    ):
        assert token in report, f"missing tier metadata: {token}"

    # Keep-small decision stays aligned with transcriber.py pins
    assert transcriber.MODEL_REPO in report
    assert transcriber.MODEL_REVISION in report
    assert transcriber.MODEL_HASHES["model.bin"][:16] in report

    # Value badges and explicit [확인 필요] markers for unmeasured scopes
    for badge in ("`시뮬`", "`추정`", "`인용`"):
        assert badge in report, f"missing value badge: {badge}"
    assert report.count("[확인 필요]") >= 4

    # Recorded micro-CER / WER figures appear verbatim in the report
    for metric in ("4.72%", "3.94%", "45.00%", "37.50%", "32.50%", "27.50%"):
        assert metric in report, f"missing measured metric: {metric}"
