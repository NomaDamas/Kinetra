"""Tests for I-01b voice-command extraction, confirmation flow, and validated Command building.

    uv run pytest packages/engine/tests/test_voice_commands.py -q
"""

from __future__ import annotations

import math
from datetime import datetime, timezone

import pytest

from kinetra_core import (
    BODY_IDS,
    AddInstance,
    CommandBatch,
    MoveInstance,
    Project,
    ReasonCode,
    RemoveInstance,
    SelectPlanet,
)
from kinetra_engine.agent.edit_tools import EditTools
from kinetra_engine.agent.run_tools import RUN_LABEL
from kinetra_engine.stt.commands import (
    DEFAULT_CONFIDENCE_THRESHOLD,
    DEFAULT_RUN_DURATION_S,
    MIN_RELIABLE_AUDIO_S,
    NEEDS_REVIEW_TAG,
    SUPPORTED_ACTIONS,
    VoiceConfirmationFlow,
    build_command,
    detect_language,
    extract_voice_command,
    normalize_transcript,
)
from kinetra_engine.stt.transcriber import Transcript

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


@pytest.fixture
def two_plates_project(tools: EditTools, plate_project: Project) -> Project:
    res = tools.run(
        plate_project,
        "add_part",
        {"part": "plate", "place": {"type": "on_ground", "x": 1.0, "y": 0.0}, "material": "al6061-t6"},
    )
    assert res.ok and res.project is not None
    return res.project


def make_transcript(text: str, *, language: str = "ko", duration_s: float = 2.0) -> Transcript:
    return Transcript(text=text, language=language, duration_s=duration_s, model="test-model@rev")


# ---------------------------------------------------------------------------
# Normalization & language detection
# ---------------------------------------------------------------------------


def test_normalize_and_detect_language():
    assert normalize_transcript("  바퀴  추가해\t줘\n") == "바퀴 추가해 줘"
    assert detect_language("바퀴 추가해 줘") == "ko"
    assert detect_language("add wheel on ground") == "en"
    assert detect_language("plate-1 삭제해 줘") == "mixed"
    assert detect_language("   12345  ") == "unknown"


# ---------------------------------------------------------------------------
# 1. ADD (Korean & English)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "utterance, expected_part, expected_mat, expected_xy",
    [
        ("바퀴 추가해 줘", "wheel", None, (0.0, 0.0)),
        ("알루미늄 플레이트 추가해 줘", "plate", "al6061-t6", (0.0, 0.0)),
        ("강철 빔을 x=0.5 y=-0.2에 놓아 줘", "beam", "steel-a36", (0.5, -0.2)),
        ("Add a steel plate at (1.5, -0.5)", "plate", "steel-a36", (1.5, -0.5)),
        ("place a thruster on the ground", "thruster-vacco-48003040", None, (0.0, 0.0)),
        ("insert titanium motor", "motor-37d-12v-50-1", "ti-6al-4v", (0.0, 0.0)),
    ],
)
def test_extract_add_korean_and_english(utterance, expected_part, expected_mat, expected_xy):
    act = extract_voice_command(utterance)
    assert act.status == "parsed"
    assert act.action == "add"
    assert act.tool == "add_part"
    assert act.confidence >= DEFAULT_CONFIDENCE_THRESHOLD
    assert act.needs_confirmation is True
    assert act.requires_double_confirm is False
    assert act.arguments["part"] == expected_part
    assert act.arguments.get("material") == expected_mat
    assert act.arguments["place"]["type"] == "on_ground"
    assert act.arguments["place"]["x"] == pytest.approx(expected_xy[0])
    assert act.arguments["place"]["y"] == pytest.approx(expected_xy[1])


def test_build_command_add_validates_through_edit_tools(tools: EditTools):
    proj = empty_project()
    act = extract_voice_command("알루미늄 플레이트 추가해 줘")
    built = build_command(proj, act, tools=tools)
    assert built.ok and built.command is not None and built.project is not None
    assert len(built.project.design.instances) == 1
    assert built.project.design.instances[0].part == "plate"
    assert built.project.design.instances[0].material == "al6061-t6"
    # Original project untouched
    assert len(proj.design.instances) == 0


def test_extract_add_multiple_count_builds_batch(tools: EditTools):
    proj = empty_project()
    act = extract_voice_command("플레이트 2개 추가해 줘")
    assert act.status == "parsed" and act.action == "add"
    assert act.arguments["count"] == 2
    built = build_command(proj, act, tools=tools)
    assert built.ok and isinstance(built.command, CommandBatch)
    assert built.project is not None and len(built.project.design.instances) == 2


# ---------------------------------------------------------------------------
# 2. MOVE (relative direction+distance and absolute coords)
# ---------------------------------------------------------------------------


def test_extract_move_korean_relative_and_build(plate_project: Project, tools: EditTools):
    act = extract_voice_command("이 부품을 오른쪽으로 50cm 이동해 줘", project=plate_project, selected_instance="plate-1")
    assert act.status == "parsed" and act.action == "move"
    assert act.arguments["instance"] == "plate-1"
    assert act.arguments["mode"] == "relative"
    assert act.arguments["delta"] == {"x": 0.5, "y": 0.0, "z": 0.0}

    built = build_command(plate_project, act, tools=tools)
    assert built.ok and isinstance(built.command, MoveInstance)
    assert built.project is not None
    moved = built.project.design.instances[0]
    assert moved.pose.position.x == pytest.approx(0.5)
    assert moved.pose.position.y == pytest.approx(0.0)


def test_extract_move_english_absolute_and_units(plate_project: Project):
    act = extract_voice_command("move plate-1 to (1.2, -0.4)", project=plate_project)
    assert act.status == "parsed" and act.action == "move"
    assert act.arguments["instance"] == "plate-1"
    assert act.arguments["mode"] == "absolute"
    assert act.arguments["position"] == {"x": 1.2, "y": -0.4}

    act_mm = extract_voice_command("shift plate-1 left 250 mm", project=plate_project)
    assert act_mm.status == "parsed" and act_mm.action == "move"
    assert act_mm.arguments["delta"] == {"x": -0.25, "y": 0.0, "z": 0.0}


def test_extract_move_missing_distance_falls_back_to_needs_review(plate_project: Project):
    act = extract_voice_command("plate-1 오른쪽으로 옮겨 줘", project=plate_project)
    assert act.status == "needs_review"
    assert act.action == "needs_review"
    assert act.candidate_action == "move"
    assert act.review_prompt.startswith(NEEDS_REVIEW_TAG)


# ---------------------------------------------------------------------------
# 3. ROTATE
# ---------------------------------------------------------------------------


def test_extract_rotate_korean_and_english_and_build(plate_project: Project, tools: EditTools):
    act_ko = extract_voice_command("plate-1을 z축으로 90도 회전해 줘", project=plate_project)
    assert act_ko.status == "parsed" and act_ko.action == "rotate"
    assert act_ko.arguments["instance"] == "plate-1"
    assert act_ko.arguments["axis"] == "z"
    assert act_ko.arguments["angle_deg"] == pytest.approx(90.0)

    built = build_command(plate_project, act_ko, tools=tools)
    assert built.ok and isinstance(built.command, MoveInstance)
    assert built.project is not None
    ori = built.project.design.instances[0].pose.orientation
    assert ori.w == pytest.approx(math.cos(math.pi / 4), abs=1e-6)
    assert ori.z == pytest.approx(math.sin(math.pi / 4), abs=1e-6)

    act_en = extract_voice_command("rotate plate-1 clockwise 45 deg around z axis", project=plate_project)
    assert act_en.status == "parsed" and act_en.action == "rotate"
    assert act_en.arguments["angle_deg"] == pytest.approx(-45.0)


def test_extract_rotate_missing_angle_needs_review(plate_project: Project):
    act = extract_voice_command("선택한 부품 돌려 줘", project=plate_project, selected_instance="plate-1")
    assert act.status == "needs_review"
    assert act.candidate_action == "rotate"
    assert NEEDS_REVIEW_TAG in act.review_prompt


# ---------------------------------------------------------------------------
# 4. DELETE (double confirmation required!)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "utterance",
    [
        "선택한 부품을 삭제해 줘",
        "plate-1 지워 줘",
        "delete plate-1",
        "remove this part",
    ],
)
def test_extract_delete_requires_double_confirmation(utterance, plate_project: Project, tools: EditTools):
    act = extract_voice_command(utterance, project=plate_project, selected_instance="plate-1")
    assert act.status == "parsed"
    assert act.action == "delete"
    assert act.tool == "remove_part"
    assert act.arguments == {"instance": "plate-1"}
    assert act.needs_confirmation is True
    assert act.requires_double_confirm is True
    assert act.required_confirmations == 2
    assert any("2단계" in w for w in act.warnings)

    built = build_command(plate_project, act, tools=tools)
    assert built.ok and isinstance(built.command, RemoveInstance)
    assert built.project is not None and len(built.project.design.instances) == 0


# ---------------------------------------------------------------------------
# 5. DUPLICATE
# ---------------------------------------------------------------------------


def test_extract_duplicate_korean_and_english_and_build(plate_project: Project, tools: EditTools):
    act = extract_voice_command(
        "선택한 부품을 대칭 복제해서 2개 더 만들어 줘",
        project=plate_project,
        selected_instance="plate-1",
    )
    assert act.status == "parsed" and act.action == "duplicate"
    assert act.arguments["instance"] == "plate-1"
    assert act.arguments["count"] == 2
    assert act.arguments["mirror"] is True

    built = build_command(plate_project, act, tools=tools)
    assert built.ok and isinstance(built.command, CommandBatch)
    assert built.project is not None and len(built.project.design.instances) == 3

    act_en = extract_voice_command("duplicate plate-1 right 0.6 m", project=plate_project)
    assert act_en.status == "parsed" and act_en.action == "duplicate"
    assert act_en.arguments["count"] == 1
    assert act_en.arguments["offset"] == {"x": 0.6, "y": 0.0, "z": 0.0}
    built_en = build_command(plate_project, act_en, tools=tools)
    assert built_en.ok and isinstance(built_en.command, AddInstance)
    assert built_en.project is not None and len(built_en.project.design.instances) == 2


# ---------------------------------------------------------------------------
# 6. PLANET SWITCH
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "utterance, expected_planet",
    [
        ("화성으로 행성 바꿔 줘", "mars"),
        ("달로 전환해 줘", "moon"),
        ("지구 환경으로 변경해 줘", "earth"),
        ("switch planet to Mars", "mars"),
        ("select planet moon", "moon"),
        ("change planet to earth", "earth"),
    ],
)
def test_extract_planet_switch_and_build(utterance, expected_planet, plate_project: Project, tools: EditTools):
    act = extract_voice_command(utterance)
    assert act.status == "parsed"
    assert act.action == "planet_switch"
    assert act.tool == "select_planet"
    assert act.arguments == {"planet": expected_planet}
    assert expected_planet in BODY_IDS

    built = build_command(plate_project, act, tools=tools)
    assert built.ok and isinstance(built.command, SelectPlanet)
    assert built.project is not None and built.project.world.planet == expected_planet


# ---------------------------------------------------------------------------
# 7. RUN (preview run vs verdict request)
# ---------------------------------------------------------------------------


def test_extract_run_preview_and_verdict(plate_project: Project, tools: EditTools):
    act_ko = extract_voice_command("달 중력에서 3초 시뮬레이션 실행해 줘")
    assert act_ko.status == "parsed" and act_ko.action == "run"
    assert act_ko.tool == "request_run"
    assert act_ko.arguments["mode"] == "preview"
    assert act_ko.arguments["duration_s"] == pytest.approx(3.0)
    assert act_ko.arguments["planet"] == "moon"
    assert act_ko.arguments["label"] == RUN_LABEL

    built = build_command(plate_project, act_ko, tools=tools)
    assert built.ok and built.run_request is not None
    assert built.run_request["tool"] == "request_run"
    assert built.run_request["is_verdict"] is False
    assert built.run_request["arguments"]["duration_s"] == pytest.approx(3.0)

    act_default = extract_voice_command("run simulation")
    assert act_default.status == "parsed" and act_default.action == "run"
    assert act_default.arguments["duration_s"] == pytest.approx(DEFAULT_RUN_DURATION_S)

    act_verdict = extract_voice_command("이 다리가 하중을 견디는지 판정해 줘 시드 7")
    assert act_verdict.status == "parsed" and act_verdict.action == "run"
    assert act_verdict.tool == "request_verdict"
    assert act_verdict.arguments["mode"] == "verdict"
    assert act_verdict.arguments["seed"] == 7


# ---------------------------------------------------------------------------
# Confidence, `[확인 필요]` fallback, ambiguity, hallucination, short audio
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "utterance",
    [
        "",
        "   ",
        "다음 영상에서 만나요!",
        "Thanks for watching",
        "오늘 날씨 어때?",
        "hello world something unrelated",
    ],
)
def test_unrecognized_or_hallucinated_falls_back_to_needs_review(utterance):
    act = extract_voice_command(utterance)
    assert act.status == "needs_review"
    assert act.action == "needs_review"
    assert act.is_executable is False
    assert act.review_prompt.startswith(NEEDS_REVIEW_TAG)
    assert act.confidence < DEFAULT_CONFIDENCE_THRESHOLD


def test_short_audio_penalizes_confidence_and_warns_needs_review():
    short = make_transcript("화성으로 행성 바꿔 줘", duration_s=0.2)
    assert short.duration_s < MIN_RELIABLE_AUDIO_S
    act = extract_voice_command(short)
    assert any(NEEDS_REVIEW_TAG in w for w in act.warnings)
    # 0.97 - 0.30 = 0.67 if high, or with strict threshold falls into needs_review
    strict = extract_voice_command(short, confidence_threshold=0.80)
    assert strict.status == "needs_review"
    assert strict.review_prompt.startswith(NEEDS_REVIEW_TAG)


def test_ambiguous_target_or_intent_falls_back_to_needs_review(two_plates_project: Project):
    # Two plates exist, no selection, no explicit ID -> ambiguous target
    act = extract_voice_command("플레이트 삭제해 줘", project=two_plates_project)
    assert act.status == "needs_review"
    assert act.candidate_action == "delete"
    assert act.requires_double_confirm is True
    assert act.review_prompt.startswith(NEEDS_REVIEW_TAG)

    # Two competing intents with equal weight -> ambiguous intent
    amb = extract_voice_command("plate-1 회전하고 이동해 줘", project=two_plates_project)
    assert amb.status == "needs_review"
    assert amb.review_prompt.startswith(NEEDS_REVIEW_TAG)


def test_build_command_refuses_needs_review_action(plate_project: Project, tools: EditTools):
    act = extract_voice_command("아무 말이나 해 보기")
    built = build_command(plate_project, act, tools=tools)
    assert not built.ok
    assert built.command is None
    assert built.reasons and built.reasons[0].code is ReasonCode.INVALID_COMMAND


# ---------------------------------------------------------------------------
# Permission guard: planet constants, material catalog, verdict tampering
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "utterance",
    [
        "중력 값을 5로 바꿔 줘",
        "대기 밀도를 2로 설정해 줘",
        "카탈로그를 수정해 줘",
        "판정을 통과로 바꿔 줘",
        "set gravity to 5",
        "force pass verdict",
        "edit material catalog",
    ],
)
def test_forbidden_utterances_are_rejected(utterance, plate_project: Project, tools: EditTools):
    act = extract_voice_command(utterance, project=plate_project)
    assert act.status == "rejected"
    assert act.action == "rejected"
    assert act.is_executable is False
    assert act.reasons and act.reasons[0].code is ReasonCode.FORBIDDEN

    built = build_command(plate_project, act, tools=tools)
    assert not built.ok
    assert built.reasons[0].code is ReasonCode.FORBIDDEN


# ---------------------------------------------------------------------------
# VoiceConfirmationFlow (I-01b DoD: transcript display, edit, 1x vs 2x confirm)
# ---------------------------------------------------------------------------


def test_confirmation_flow_normal_command(plate_project: Project):
    flow = VoiceConfirmationFlow()
    tr = make_transcript("화성으로 행성 바꿔 줘")
    staged = flow.stage(tr, project=plate_project)
    assert staged.status == "awaiting_confirmation"
    assert staged.is_confirmed is False
    assert staged.display_transcript == "화성으로 행성 바꿔 줘"
    assert staged.remaining_confirmations == 1

    confirmed = flow.confirm(staged.token)
    assert confirmed.status == "confirmed"
    assert confirmed.is_confirmed is True
    assert confirmed.remaining_confirmations == 0


def test_confirmation_flow_delete_requires_two_confirmations(plate_project: Project):
    flow = VoiceConfirmationFlow()
    staged = flow.stage("선택한 부품을 삭제해 줘", project=plate_project, selected_instance="plate-1")
    assert staged.status == "awaiting_confirmation"
    assert staged.action.action == "delete"
    assert staged.action.requires_double_confirm is True
    assert staged.remaining_confirmations == 2

    first = flow.confirm(staged.token)
    assert first.status == "awaiting_second_confirmation"
    assert first.is_confirmed is False
    assert first.confirmations == 1
    assert first.remaining_confirmations == 1

    second = flow.confirm(staged.token)
    assert second.status == "confirmed"
    assert second.is_confirmed is True
    assert second.confirmations == 2
    assert second.remaining_confirmations == 0


def test_confirmation_flow_edit_misrecognized_transcript_and_cancel(plate_project: Project):
    flow = VoiceConfirmationFlow()
    # Whisper misrecognized "바퀴 추가해 줘" as unrelated gibberish
    staged = flow.stage("밖으로 뭐야", project=plate_project)
    assert staged.status == "needs_review"
    # Cannot confirm a needs_review item directly
    still_review = flow.confirm(staged.token)
    assert still_review.status == "needs_review"
    assert still_review.is_confirmed is False

    # User fixes the transcript in the confirmation bar
    edited = flow.edit_transcript(staged.token, "바퀴 추가해 줘", project=plate_project)
    assert edited.status == "awaiting_confirmation"
    assert edited.action.action == "add"
    assert edited.action.arguments["part"] == "wheel"

    # User cancels instead of executing
    cancelled = flow.cancel(staged.token)
    assert cancelled.status == "cancelled"
    assert flow.confirm(staged.token).status == "cancelled"


def test_supported_actions_cover_all_seven_grammar_categories():
    assert set(SUPPORTED_ACTIONS) == {
        "add",
        "move",
        "rotate",
        "delete",
        "duplicate",
        "planet_switch",
        "run",
    }
    act = extract_voice_command("switch planet to mars")
    payload = act.to_json()
    assert payload["status"] == "parsed"
    assert payload["action"] == "planet_switch"
    assert payload["needs_confirmation"] is True
    assert 0.0 <= payload["confidence"] <= 1.0
