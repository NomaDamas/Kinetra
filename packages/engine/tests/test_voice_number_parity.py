"""Tests for I-01e: Korean spoken number & SI unit normalization and voice-vs-text parity.

    uv run pytest packages/engine/tests/test_voice_number_parity.py -q
    uv run pytest packages/engine/tests/test_voice_number_parity.py -q -k units

Verifies every DoD item of issue #494:
1. Recognition variants from `docs/decisions/stt-results.json` ("2킬로그램" vs "2kg",
   "500뉴턴" vs "500 뉴턴" vs "500N", "30퍼센트" vs "30%", "네 개" vs "4개", "세 개" vs "3개",
   "15미터" vs "15m", "일만" vs "1만") and spoken Korean numerals normalize to identical SI values
   and produce identical validated `Command` objects as typed text.
2. Normalization lives in one place on the text/command parser path (`number_parity.py`),
   and `kinetra_engine.stt.transcriber` NEVER rewrites numbers or units (`docs/decisions/stt.md` §결론 3).
3. Ambiguous unitless numbers (e.g. `"지붕 질량을 2로 바꿔 줘"`, `"plate-1 오른쪽으로 2 이동해 줘"`)
   are never guessed; they surface an explicit `[확인 필요]` clarification request.
"""

from __future__ import annotations

import inspect
import json
import math
from datetime import datetime, timezone
from pathlib import Path

import pytest

from kinetra_core import CommandBatch, MoveInstance, Project
from kinetra_core.conventions import Unit
from kinetra_engine.agent.edit_tools import EditTools
from kinetra_engine.stt import transcriber
from kinetra_engine.stt.commands import NEEDS_REVIEW_TAG, build_command
from kinetra_engine.stt.number_parity import (
    NORMALIZATION_BOUNDARY,
    commands_have_si_parity,
    extract_normalized_command,
    normalize_spoken_quantities,
    parse_spoken_number,
)
from kinetra_engine.stt.transcriber import Transcript

ROOT = Path(__file__).resolve().parents[3]
STT_RESULTS_PATH = ROOT / "docs" / "decisions" / "stt-results.json"
NOW = datetime(2026, 12, 9, tzinfo=timezone.utc)


def empty_project(planet: str = "earth") -> Project:
    return Project.model_validate({"world": {"planet": planet}})


@pytest.fixture(scope="module")
def tools() -> EditTools:
    return EditTools(clock=lambda: NOW)


@pytest.fixture
def plate_project(tools: EditTools) -> Project:
    res = tools.run(
        empty_project("earth"),
        "add_part",
        {"part": "plate", "place": {"type": "on_ground"}, "material": "al6061-t6"},
    )
    assert res.ok and res.project is not None
    return res.project


def make_transcript(text: str, *, language: str = "ko", duration_s: float = 2.0) -> Transcript:
    return Transcript(text=text, language=language, duration_s=duration_s, model="test-model@rev")


# ---------------------------------------------------------------------------
# 1. Numeral parsing: Sino-Korean, native Korean, hybrid, decimals, English
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "raw, expected",
    [
        # Arabic & decimals
        ("0", 0.0),
        ("2", 2.0),
        ("2.5", 2.5),
        ("0.25", 0.25),
        ("1,500", 1500.0),
        ("-0.5", -0.5),
        # Sino-Korean integers
        ("영", 0.0),
        ("일", 1.0),
        ("이", 2.0),
        ("삼", 3.0),
        ("사", 4.0),
        ("오", 5.0),
        ("십", 10.0),
        ("십오", 15.0),
        ("이십오", 25.0),
        ("구십", 90.0),
        ("백", 100.0),
        ("오백", 500.0),
        ("삼천이백", 3200.0),
        ("일만", 10000.0),
        ("만", 10000.0),
        # Hybrid Arabic + Korean scale units (as emitted by Whisper / GPT-4o / Scribe)
        ("1만", 10000.0),
        ("5백", 500.0),
        ("2천5백", 2500.0),
        # Spoken Korean decimals ("점")
        ("이점오", 2.5),
        ("이 점 오", 2.5),
        ("영점오", 0.5),
        ("영 점 이오", 0.25),
        ("2점5", 2.5),
        ("마이너스 영점오", -0.5),
        # Native Korean cardinals & determiners
        ("하나", 1.0),
        ("한", 1.0),
        ("둘", 2.0),
        ("두", 2.0),
        ("셋", 3.0),
        ("세", 3.0),
        ("넷", 4.0),
        ("네", 4.0),
        ("다섯", 5.0),
        ("열", 10.0),
        ("열두", 12.0),
        ("스물", 20.0),
        ("스물다섯", 25.0),
        # English words
        ("two", 2.0),
        ("forty five", 45.0),
        ("one point five", 1.5),
    ],
)
def test_parse_spoken_number_variants(raw: str, expected: float):
    parsed = parse_spoken_number(raw)
    assert parsed is not None
    assert parsed == pytest.approx(expected)


# ---------------------------------------------------------------------------
# 2. SI unit normalization (mass, length, force, time, angle, ratio, count)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "spoken, expected_kind, expected_si, expected_unit, expected_canon",
    [
        # Mass -> kg
        ("2킬로그램", "mass", 2.0, Unit.KG, "2kg"),
        ("2 kg", "mass", 2.0, Unit.KG, "2kg"),
        ("이 킬로그램", "mass", 2.0, Unit.KG, "2kg"),
        ("이점오 킬로그램", "mass", 2.5, Unit.KG, "2.5kg"),
        ("2.5kg", "mass", 2.5, Unit.KG, "2.5kg"),
        ("500그램", "mass", 0.5, Unit.KG, "0.5kg"),
        ("오백 그램", "mass", 0.5, Unit.KG, "0.5kg"),
        ("500g", "mass", 0.5, Unit.KG, "0.5kg"),
        ("250밀리그램", "mass", 0.00025, Unit.KG, "0.00025kg"),
        ("1.5톤", "mass", 1500.0, Unit.KG, "1500kg"),
        # Length -> m
        ("15미터", "length", 15.0, Unit.M, "15m"),
        ("15m", "length", 15.0, Unit.M, "15m"),
        ("십오 미터", "length", 15.0, Unit.M, "15m"),
        ("50센티미터", "length", 0.5, Unit.M, "0.5m"),
        ("오십 센치", "length", 0.5, Unit.M, "0.5m"),
        ("50cm", "length", 0.5, Unit.M, "0.5m"),
        ("500밀리미터", "length", 0.5, Unit.M, "0.5m"),
        ("오백 밀리미터", "length", 0.5, Unit.M, "0.5m"),
        ("500mm", "length", 0.5, Unit.M, "0.5m"),
        ("영점오 미터", "length", 0.5, Unit.M, "0.5m"),
        ("0.5 m", "length", 0.5, Unit.M, "0.5m"),
        ("2킬로미터", "length", 2000.0, Unit.M, "2000m"),
        # Force -> N
        ("500뉴턴", "force", 500.0, Unit.N, "500N"),
        ("500 뉴턴", "force", 500.0, Unit.N, "500N"),
        ("오백 뉴턴", "force", 500.0, Unit.N, "500N"),
        ("500N", "force", 500.0, Unit.N, "500N"),
        ("2.5킬로뉴턴", "force", 2500.0, Unit.N, "2500N"),
        ("2.5 kN", "force", 2500.0, Unit.N, "2500N"),
        # Time -> s
        ("3초", "time", 3.0, Unit.S, "3s"),
        ("삼 초", "time", 3.0, Unit.S, "3s"),
        ("3 s", "time", 3.0, Unit.S, "3s"),
        ("3 seconds", "time", 3.0, Unit.S, "3s"),
        ("500밀리초", "time", 0.5, Unit.S, "0.5s"),
        ("2분", "time", 120.0, Unit.S, "120s"),
        # Angle -> rad (canonical SI), text form in degrees for command parser
        ("90도", "angle", math.pi / 2, Unit.RAD, "90도"),
        ("구십 도", "angle", math.pi / 2, Unit.RAD, "90도"),
        ("90 deg", "angle", math.pi / 2, Unit.RAD, "90도"),
        ("90°", "angle", math.pi / 2, Unit.RAD, "90도"),
        ("45도", "angle", math.pi / 4, Unit.RAD, "45도"),
        ("사십오 도", "angle", math.pi / 4, Unit.RAD, "45도"),
        # Ratio / percentage -> dimensionless Unit.ONE
        ("30퍼센트", "ratio", 0.30, Unit.ONE, "30%"),
        ("삼십 퍼센트", "ratio", 0.30, Unit.ONE, "30%"),
        ("30프로", "ratio", 0.30, Unit.ONE, "30%"),
        ("30%", "ratio", 0.30, Unit.ONE, "30%"),
        # Count -> dimensionless Unit.ONE
        ("네 개", "count", 4.0, Unit.ONE, "4개"),
        ("4개", "count", 4.0, Unit.ONE, "4개"),
        ("세 개", "count", 3.0, Unit.ONE, "3개"),
        ("3개", "count", 3.0, Unit.ONE, "3개"),
        ("두 개", "count", 2.0, Unit.ONE, "2개"),
        ("스물다섯 개", "count", 25.0, Unit.ONE, "25개"),
    ],
)
def test_normalize_units_to_canonical_si(
    spoken: str,
    expected_kind: str,
    expected_si: float,
    expected_unit: Unit,
    expected_canon: str,
):
    res = normalize_spoken_quantities(spoken)
    assert not res.needs_clarification
    assert len(res.quantities) == 1
    q = res.quantities[0]
    assert q.kind == expected_kind
    assert q.si_unit is expected_unit
    assert q.si_value == pytest.approx(expected_si, rel=1e-9, abs=1e-9)
    assert q.canonical_text == expected_canon
    assert res.normalized_text == expected_canon


# ---------------------------------------------------------------------------
# 3. `docs/decisions/stt-results.json` real recognizer variant parity
# ---------------------------------------------------------------------------


def test_stt_results_json_variants_normalize_to_identical_si_units():
    """Every quantity-bearing case in `docs/decisions/stt-results.json` across all four
    recognizers (local faster-whisper small, whisper-large-v3, gpt-4o-transcribe, scribe-v2)
    must yield the exact same SI `(kind, si_value, si_unit)` as the reference text."""
    assert STT_RESULTS_PATH.is_file(), f"missing {STT_RESULTS_PATH}"
    data = json.loads(STT_RESULTS_PATH.read_text(encoding="utf-8"))
    cases = {c["id"]: c["reference"] for c in data["cases"]}
    systems = data["systems"]

    # Real quantity cases documented in stt-results.json
    expected_quantities: dict[str, tuple[str, float, Unit]] = {
        "cmd01": ("count", 4.0, Unit.ONE),     # "4개" vs "네 개"
        "cmd03": ("mass", 2.0, Unit.KG),       # "2킬로그램" vs "2kg"
        "cmd06": ("ratio", 0.30, Unit.ONE),    # "30퍼센트" vs "30%"
        "cmd08": ("force", 500.0, Unit.N),     # "500뉴턴" vs "500 뉴턴" vs "500N"
        "cmd10": ("count", 3.0, Unit.ONE),     # "3개" vs "세 개"
        "fleurs1883": ("length", 15.0, Unit.M),  # "15미터" vs "15m"
    }

    for case_id, (exp_kind, exp_val, exp_unit) in expected_quantities.items():
        ref_norm = normalize_spoken_quantities(cases[case_id])
        assert len(ref_norm.quantities) == 1, (case_id, ref_norm)
        ref_q = ref_norm.quantities[0]
        assert (ref_q.kind, ref_q.si_unit) == (exp_kind, exp_unit)
        assert ref_q.si_value == pytest.approx(exp_val)

        for sys_name, sys_blob in systems.items():
            rec_text = sys_blob["texts"][case_id]
            rec_norm = normalize_spoken_quantities(rec_text)
            assert len(rec_norm.quantities) == 1, (case_id, sys_name, rec_text, rec_norm)
            rec_q = rec_norm.quantities[0]
            assert rec_q.kind == ref_q.kind, (case_id, sys_name)
            assert rec_q.si_unit is ref_q.si_unit, (case_id, sys_name)
            assert rec_q.si_value == pytest.approx(ref_q.si_value), (case_id, sys_name)

    # Also verify "일만 년" vs "1만 년" from fleurs1701 parses to identical numeric value
    assert parse_spoken_number("일만") == parse_spoken_number("1만") == 10000.0


# ---------------------------------------------------------------------------
# 4. End-to-end voice vs typed text Command parity (same validated Command / SI values)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "voice_utterance, typed_text",
    [
        # Length units: mm / cm / m + Sino-Korean & decimal spoken variants -> identical MoveInstance delta [m]
        ("plate-1 오른쪽으로 오백 밀리미터 이동해 줘", "plate-1 오른쪽으로 0.5m 이동해 줘"),
        ("plate-1 오른쪽으로 500밀리미터 이동해 줘", "plate-1 오른쪽으로 0.5m 이동해 줘"),
        ("plate-1 오른쪽으로 오십 센티미터 이동해 줘", "plate-1 오른쪽으로 0.5m 이동해 줘"),
        ("plate-1 오른쪽으로 50센치 이동해 줘", "plate-1 오른쪽으로 0.5m 이동해 줘"),
        ("plate-1 오른쪽으로 영점오 미터 이동해 줘", "plate-1 오른쪽으로 0.5m 이동해 줘"),
        ("plate-1 왼쪽으로 이 점 오 미터 이동해 줘", "plate-1 왼쪽으로 2.5m 이동해 줘"),
        # Angle units: spoken Korean degrees / deg / ° / radians -> identical MoveInstance quaternion
        ("plate-1을 z축으로 구십 도 회전해 줘", "plate-1을 z축으로 90도 회전해 줘"),
        ("plate-1을 z축으로 90 deg 회전해 줘", "plate-1을 z축으로 90도 회전해 줘"),
        ("plate-1을 z축으로 90° 회전해 줘", "plate-1을 z축으로 90도 회전해 줘"),
        ("plate-1을 z축으로 사십오 도 회전해 줘", "plate-1을 z축으로 45도 회전해 줘"),
        # Count units: native Korean vs digits -> identical AddInstance / CommandBatch count
        ("바퀴 네 개 x=2 y=0에 추가해 줘", "바퀴 4개 x=2 y=0에 추가해 줘"),
        ("바퀴 세 개 x=2 y=0에 추가해 줘", "바퀴 3개 x=2 y=0에 추가해 줘"),
        ("플레이트 두 개 x=2 y=0에 추가해 줘", "플레이트 2개 x=2 y=0에 추가해 줘"),
        # Duplicate count & offset parity (cmd10 variant: "세 개" vs "3개")
        ("선택한 부품을 대칭 복제해서 세 개 더 만들어 줘", "선택한 부품을 대칭 복제해서 3개 더 만들어 줘"),
        ("plate-1 오른쪽으로 오십 센티미터 복제해서 두 개 더 만들어 줘", "plate-1 오른쪽으로 0.5m 복제해서 2개 더 만들어 줘"),
        # Time units: spoken seconds / ms / minutes -> identical run_request duration_s [s]
        ("달 중력에서 삼 초 시뮬레이션 실행해 줘", "달 중력에서 3초 시뮬레이션 실행해 줘"),
        ("달 중력에서 3 seconds 시뮬레이션 실행해 줘", "달 중력에서 3s 시뮬레이션 실행해 줘"),
        ("화성에서 오백 밀리초 시뮬레이션 실행해 줘", "화성에서 0.5s 시뮬레이션 실행해 줘"),
        ("지구에서 이 분 시뮬레이션 실행해 줘", "지구에서 120s 시뮬레이션 실행해 줘"),
    ],
)
def test_voice_and_typed_text_build_identical_validated_commands(
    voice_utterance: str,
    typed_text: str,
    plate_project: Project,
    tools: EditTools,
):
    tr = make_transcript(voice_utterance)
    assert commands_have_si_parity(
        tr,
        typed_text,
        project=plate_project,
        selected_instance="plate-1",
        tools=tools,
    )

    # Also verify built command objects directly for concrete SI fields
    _, v_act = extract_normalized_command(tr, project=plate_project, selected_instance="plate-1")
    _, t_act = extract_normalized_command(typed_text, project=plate_project, selected_instance="plate-1")
    assert v_act.status == t_act.status == "parsed"

    v_built = build_command(plate_project, v_act, tools=tools)
    t_built = build_command(plate_project, t_act, tools=tools)
    assert v_built.ok and t_built.ok
    if isinstance(v_built.command, MoveInstance):
        assert isinstance(t_built.command, MoveInstance)
        vp, tp = v_built.command.pose.position, t_built.command.pose.position
        assert (vp.x, vp.y, vp.z) == pytest.approx((tp.x, tp.y, tp.z), abs=1e-9)
        vo, to = v_built.command.pose.orientation, t_built.command.pose.orientation
        assert (vo.w, vo.x, vo.y, vo.z) == pytest.approx((to.w, to.x, to.y, to.z), abs=1e-9)
    elif isinstance(v_built.command, CommandBatch):
        assert isinstance(t_built.command, CommandBatch)
        assert len(v_built.command.commands) == len(t_built.command.commands)


# ---------------------------------------------------------------------------
# 5. Ambiguity handling: unitless numbers are NEVER guessed (DoD item 3)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "ambiguous_utterance",
    [
        "지붕 질량을 2로 바꿔 줘",
        "질량을 이로 바꿔 줘",
        "plate-1 오른쪽으로 2 이동해 줘",
        "이 부품을 위로 50 올려 줘",
        "하중을 500으로 설정해 줘",
        "plate-1 z축으로 90 회전해 줘",
        "달 중력에서 3 실행해 줘",
    ],
)
def test_unitless_numbers_request_clarification_instead_of_guessing_units(
    ambiguous_utterance: str,
    plate_project: Project,
):
    norm = normalize_spoken_quantities(ambiguous_utterance)
    assert norm.needs_clarification is True
    assert len(norm.ambiguous) >= 1
    assert norm.clarification_prompt.startswith(NEEDS_REVIEW_TAG)
    # Normalization must not silently insert a unit for the ambiguous number
    assert norm.quantities == ()

    # End-to-end command extraction must also refuse to execute and ask the user back
    _, action = extract_normalized_command(
        ambiguous_utterance,
        project=plate_project,
        selected_instance="plate-1",
    )
    assert action.status == "needs_review"
    assert action.is_executable is False
    assert NEEDS_REVIEW_TAG in action.review_prompt


@pytest.mark.parametrize(
    "non_ambiguous_utterance",
    [
        "이 다리가 하중을 견디는지 판정해 줘 시드 7",
        "plate-1 삭제해 줘",
        "강철 빔을 x=0.5 y=-0.2에 놓아 줘",
        "move plate-1 to (1.2, -0.4)",
        "다리 밑 수직 간격은 15m이며 공사는 2011년 8월에 마무리되었다",
    ],
)
def test_legitimate_dimensionless_numbers_are_not_flagged_ambiguous(non_ambiguous_utterance: str):
    """Instance IDs (`plate-1`), seeds (`시드 7`), dates (`2011년 8월`), and explicit coordinates
    must not trigger false-positive unit clarification prompts."""
    norm = normalize_spoken_quantities(non_ambiguous_utterance)
    assert norm.needs_clarification is False
    assert norm.ambiguous == ()


def test_false_positive_korean_words_are_not_corrupted():
    """Ordinary Korean words like `'이 부품'`, `'이 다리'`, `'한 분'` must not be rewritten as SI units."""
    for sentence in (
        "이 부품을 더 가볍게 해 줘",
        "이 다리가 500뉴턴 하중을 견디는지 판정해 줘",
        "한 분만 확인해 주세요",
        "이 분께 전달해 주세요",
    ):
        norm = normalize_spoken_quantities(sentence)
        assert not norm.needs_clarification
        if "500뉴턴" in sentence:
            assert norm.normalized_text == "이 다리가 500N 하중을 견디는지 판정해 줘"
        else:
            assert norm.normalized_text == sentence


# ---------------------------------------------------------------------------
# 6. Architectural boundary: normalization belongs to text path, NOT transcriber.py (DoD item 2)
# ---------------------------------------------------------------------------


def test_transcriber_does_not_normalize_numbers_or_units():
    """`docs/decisions/stt.md` conclusion 3 & I-01e DoD: `transcriber.py` must return verbatim STT
    text and must NOT import or invoke `number_parity` or rewrite spoken units."""
    assert NORMALIZATION_BOUNDARY == "text_command_parser"
    src = inspect.getsource(transcriber)
    assert "number_parity" not in src
    assert "normalize_spoken_quantities" not in src
    assert "킬로그램" not in src
    assert "뉴턴" not in src
