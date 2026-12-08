"""T-01: Manga thought-experiment scene input schema, validator, and agent interview tests."""

from __future__ import annotations

import json
import math

import pytest
from kinetra_core import Assumption, AssumptionTable, Badge, Confidence, UniformDistribution, Unit
from pydantic import ValidationError

from kinetra_judge import (
    INPUT_NOT_VERDICT_LABEL,
    NO_ORIGINAL_LIKENESS_LABEL,
    OUT_OF_MODEL_NOTICE,
    PLANET_DATA_LABEL,
    ActorRole,
    InterviewField,
    MangaSceneInput,
    OutOfModelFlag,
    OutOfModelKind,
    SceneInterviewDraft,
    SceneKind,
    finalize_interview_draft,
    interview_questions_for_draft,
    validate_manga_scene,
)

DECLARED_SRC = {
    "ref": "user prompt: person throws a compact car 30 m on Earth",
    "declared_by": "test-user",
}
CITED_SRC = {
    "ref": "EPA Automotive Trends Report 2024, accessed 2026-12-08",
    "locator": "Table 2.1 compact sedan curb weight",
    "url": "https://www.epa.gov/automotive-trends",
}
ESTIMATE_SRC = {
    "ref": "estimated release motion duration from athletic shot-put kinematics",
    "locator": "T-01 test fixture",
}


def qty(value: float, unit: str, badge: str = "declared", source: dict | None = None) -> dict:
    return {
        "value": value,
        "unit": unit,
        "badge": badge,
        "source": source if source is not None else DECLARED_SRC,
    }


def car_throw_payload(**overrides) -> dict:
    base = {
        "id": "car-throw-30m",
        "title": "사람이 자동차를 30 m 던지기",
        "planet": "earth",
        "actors": [
            {
                "id": "thrower",
                "name": "인간 마네킹",
                "role": "performer",
                "mass": qty(75.0, "kg", "estimate", ESTIMATE_SRC),
                "characteristic_length": qty(1.75, "m", "estimate", ESTIMATE_SRC),
            },
            {
                "id": "compact-car",
                "name": "소형 승용차",
                "role": "projectile",
                "mass": qty(1300.0, "kg", "cite", CITED_SRC),
                "characteristic_length": qty(4.3, "m", "cite", CITED_SRC),
            },
        ],
        "claim": {
            "summary": "사람이 정지한 소형 자동차를 맨손으로 30 m 던진다",
            "scene_kind": "throw",
            "subject_actor": "thrower",
            "target_actor": "compact-car",
            "kinematics": {
                "horizontal_distance": qty(30.0, "m"),
                "height": qty(1.5, "m", "estimate", ESTIMATE_SRC),
                "duration": qty(0.4, "s", "estimate", ESTIMATE_SRC),
                "launch_angle": qty(math.pi / 4, "rad", "default", {"ref": "optimal 45 deg flat-ground launch assumption"}),
            },
            "loads": {
                "power": qty(500000.0, "W", "declared", DECLARED_SRC),
            },
        },
        "assumptions": {
            "assumptions": [
                {
                    "key": "release_stroke",
                    "label": "가속 구간 팔 이동 거리",
                    "value": qty(1.2, "m", "estimate", ESTIMATE_SRC),
                    "distribution": {
                        "kind": "uniform",
                        "low": 0.8,
                        "high": 1.6,
                        "badge": "estimate",
                        "source": ESTIMATE_SRC,
                    },
                    "confidence": "low",
                    "editable": True,
                }
            ]
        },
        "out_of_model_flags": [],
        "source_note": "studio-plan.md 4.2절 C 대표 장면",
    }
    base.update(overrides)
    return base


def test_manga_scene_round_trip_and_v5_badges():
    scene = MangaSceneInput.model_validate(car_throw_payload())
    dumped = scene.model_dump_json()
    restored = MangaSceneInput.model_validate_json(dumped)
    assert restored == scene
    assert restored.actor("compact-car").mass.value == 1300.0
    assert restored.actor("compact-car").mass.badge is Badge.CITE
    assert restored.actor("thrower").role is ActorRole.PERFORMER

    report = validate_manga_scene(scene)
    assert report.is_verdict is False
    assert report.ready_for_necessary_screen is True
    assert report.has_out_of_model is False
    assert report.simulatable_rigid_body is True
    assert INPUT_NOT_VERDICT_LABEL in report.labels
    assert PLANET_DATA_LABEL in report.labels
    assert NO_ORIGINAL_LIKENESS_LABEL in report.labels
    assert OUT_OF_MODEL_NOTICE not in report.labels
    assert report.badge_counts[Badge.CITE] == 2
    assert report.badge_counts[Badge.DECLARED] == 2
    assert report.badge_counts[Badge.ESTIMATE] == 5
    assert report.badge_counts[Badge.DEFAULT] == 1
    assert report.badge_counts[Badge.SIM] == 0
    # Speed was not provided, so the follow-up interview asks for optional speed.
    assert any(q.field is InterviewField.SPEED and not q.required for q in report.interview_questions)
    assert all(not q.required for q in report.interview_questions)


def test_manga_scene_rejects_planet_constants_and_unknown_planet():
    for forbidden_key in ("gravity", "air_density", "atmosphere_density", "ground_friction", "insolation"):
        payload = car_throw_payload()
        payload[forbidden_key] = 5.0
        with pytest.raises(ValidationError, match="data/bodies"):
            MangaSceneInput.model_validate(payload)

    # Also rejected inside AssumptionTable (inherited from C-01c)
    payload = car_throw_payload(
        assumptions={
            "assumptions": [
                {
                    "key": "gravity",
                    "label": "직접 지정 중력",
                    "value": qty(5.0, "m/s^2"),
                    "confidence": "low",
                }
            ]
        }
    )
    with pytest.raises(ValidationError, match="planet constant"):
        MangaSceneInput.model_validate(payload)

    unknown = MangaSceneInput.model_validate(car_throw_payload(planet="jupiter"))
    report = validate_manga_scene(unknown)
    assert report.ready_for_necessary_screen is False
    assert report.simulatable_rigid_body is False
    assert any(i.code == "unknown_planet" and i.severity == "error" for i in report.issues)


def test_manga_scene_enforces_v5_provenance_and_si_units():
    # Missing badge or source rejected
    bad = car_throw_payload()
    del bad["actors"][0]["mass"]["badge"]
    with pytest.raises(ValidationError):
        MangaSceneInput.model_validate(bad)

    # Placeholder source rejected
    bad = car_throw_payload()
    bad["actors"][0]["mass"]["source"] = {"ref": "TBD"}
    with pytest.raises(ValidationError, match="placeholder"):
        MangaSceneInput.model_validate(bad)

    # Cited value without locator or URL rejected
    bad = car_throw_payload()
    bad["actors"][1]["mass"]["source"] = {"ref": "Some textbook"}
    with pytest.raises(ValidationError, match="locator or source.url"):
        MangaSceneInput.model_validate(bad)

    # Wrong SI unit rejected (mass must be kg, speed must be m/s, duration must be s)
    bad = car_throw_payload()
    bad["actors"][0]["mass"]["unit"] = "m"
    with pytest.raises(ValidationError):
        MangaSceneInput.model_validate(bad)

    bad = car_throw_payload()
    bad["claim"]["kinematics"]["duration"]["value"] = 0.0
    with pytest.raises(ValidationError):
        MangaSceneInput.model_validate(bad)

    bad = car_throw_payload()
    bad["claim"]["kinematics"]["launch_angle"]["value"] = math.pi  # > pi/2
    with pytest.raises(ValidationError):
        MangaSceneInput.model_validate(bad)

    # Strict numbers: strings and booleans rejected
    bad = car_throw_payload()
    bad["actors"][0]["mass"]["value"] = "75"
    with pytest.raises(ValidationError):
        MangaSceneInput.model_validate(bad)


def test_manga_scene_rejects_broken_actor_references_and_duplicates():
    bad = car_throw_payload()
    bad["claim"]["subject_actor"] = "ghost"
    with pytest.raises(ValidationError, match="subject_actor"):
        MangaSceneInput.model_validate(bad)

    bad = car_throw_payload()
    bad["claim"]["target_actor"] = "missing-car"
    with pytest.raises(ValidationError, match="target_actor"):
        MangaSceneInput.model_validate(bad)

    bad = car_throw_payload()
    bad["actors"].append(bad["actors"][0])
    with pytest.raises(ValidationError, match="duplicate actor id"):
        MangaSceneInput.model_validate(bad)


def test_out_of_model_flags_mark_scene_honestly():
    payload = car_throw_payload(
        out_of_model_flags=[
            {
                "kind": "energy_beam",
                "element": "손바닥 에너지파",
                "reason": "질량 없는 에너지 빔은 강체 물리 모델 밖 현상이다",
            },
            {
                "kind": "transformation",
                "element": "거대화 변신",
                "reason": "질량 보존을 깨는 변신은 모델 밖이다",
            },
        ]
    )
    scene = MangaSceneInput.model_validate(payload)
    report = validate_manga_scene(scene)
    assert report.is_verdict is False
    assert report.has_out_of_model is True
    assert report.simulatable_rigid_body is False
    assert OUT_OF_MODEL_NOTICE in report.labels
    oom_issues = [i for i in report.issues if i.code == "out_of_model_present"]
    assert len(oom_issues) == 2
    assert all(i.severity == "warning" for i in oom_issues)

    # Non-blocking out-of-model note (e.g. non-rigid destruction note on a throw) warns without hiding rigid-body part
    non_blocking = MangaSceneInput.model_validate(
        car_throw_payload(
            out_of_model_flags=[
                {
                    "kind": "non_rigid_destruction",
                    "element": "착지 지점 아스팔트 분쇄",
                    "reason": "파편화 파괴는 모델 밖이지만 투사체 궤적 구간은 강체로 검증 가능하다",
                }
            ]
        )
    )
    nb_report = validate_manga_scene(non_blocking)
    assert nb_report.has_out_of_model is True
    assert nb_report.simulatable_rigid_body is True
    assert OUT_OF_MODEL_NOTICE in nb_report.labels


def test_validation_catches_missing_scene_kind_requirements():
    # Throw without target_actor or kinematics
    payload = car_throw_payload()
    payload["claim"]["target_actor"] = None
    payload["claim"]["kinematics"] = {}
    scene = MangaSceneInput.model_validate(payload)
    report = validate_manga_scene(scene)
    assert report.ready_for_necessary_screen is False
    codes = {i.code for i in report.issues if i.severity == "error"}
    assert codes == {"missing_target_actor", "missing_kinematic_input"}

    # Impact without speed
    impact = MangaSceneInput.model_validate(
        {
            "id": "wall-punch",
            "title": "주먹 충격 장면",
            "planet": "earth",
            "actors": [
                {
                    "id": "fighter",
                    "name": "마네킹",
                    "role": "performer",
                    "mass": qty(70.0, "kg"),
                }
            ],
            "claim": {
                "summary": "주먹으로 콘크리트 벽을 친다",
                "scene_kind": "impact",
                "subject_actor": "fighter",
                "kinematics": {},
            },
        }
    )
    imp_report = validate_manga_scene(impact)
    assert imp_report.ready_for_necessary_screen is False
    assert any(q.field is InterviewField.IMPACT_SPEED and q.required for q in imp_report.interview_questions)

    # Lift without height
    lift = MangaSceneInput.model_validate(
        {
            "id": "boulder-lift",
            "title": "바위 들어 올리기",
            "planet": "moon",
            "actors": [
                {
                    "id": "lifter",
                    "name": "마네킹",
                    "role": "performer",
                    "mass": qty(80.0, "kg"),
                }
            ],
            "claim": {
                "summary": "달에서 바위를 머리 위로 들어 올린다",
                "scene_kind": "lift",
                "subject_actor": "lifter",
                "kinematics": {"duration": qty(2.0, "s")},
            },
        }
    )
    lift_report = validate_manga_scene(lift)
    assert lift_report.ready_for_necessary_screen is False
    assert any(q.field is InterviewField.HEIGHT and q.required for q in lift_report.interview_questions)


def test_agent_interview_draft_progression_to_final_scene():
    # Step 1: start from a raw user claim with no physical numbers yet
    draft = SceneInterviewDraft(
        id="roof-leap",
        title="건물 옥상 도약",
        summary="사람이 제자리에서 15 m 높이 옥상으로 뛰어오른다",
        scene_kind=SceneKind.LEAP,
        planet="earth",
    )
    q1 = interview_questions_for_draft(draft)
    fields1 = [q.field for q in q1]
    # Core T-01 quantities: mass, speed, height, duration are all asked
    assert InterviewField.MASS in fields1
    assert InterviewField.SPEED in fields1
    assert InterviewField.HEIGHT in fields1
    assert InterviewField.DURATION in fields1
    with pytest.raises(ValueError, match="interview draft is incomplete"):
        finalize_interview_draft(draft)

    # Step 2: user supplies actor mass, jump height, and push-off duration
    completed = SceneInterviewDraft.model_validate(
        {
            "id": "roof-leap",
            "title": "건물 옥상 도약",
            "summary": "사람이 제자리에서 15 m 높이 옥상으로 뛰어오른다",
            "scene_kind": "leap",
            "planet": "mars",
            "actors": [
                {
                    "id": "jumper",
                    "name": "도약 마네킹",
                    "role": "performer",
                    "mass": qty(70.0, "kg"),
                }
            ],
            "subject_actor": "jumper",
            "kinematics": {
                "height": qty(15.0, "m"),
                "duration": qty(0.3, "s", "estimate", ESTIMATE_SRC),
            },
        }
    )
    q2 = interview_questions_for_draft(completed)
    assert all(not q.required for q in q2)

    scene, report = finalize_interview_draft(completed)
    assert scene.planet == "mars"
    assert scene.claim.kinematics.height is not None
    assert scene.claim.kinematics.height.value == 15.0
    assert report.ready_for_necessary_screen is True
    assert report.is_verdict is False

    # JSON schema generation succeeds cleanly (useful for client/agent tool schemas)
    schema = MangaSceneInput.model_json_schema()
    encoded = json.dumps(schema, ensure_ascii=False)
    assert "out_of_model_flags" in encoded
    assert "assumptions" in encoded


def test_draft_rejects_planet_constants_and_handles_unknown_planet():
    with pytest.raises(ValidationError, match="data/bodies"):
        SceneInterviewDraft.model_validate(
            {
                "id": "bad-draft",
                "title": "중력 직접 입력",
                "summary": "중력을 임의로 넣은 장면",
                "scene_kind": "leap",
                "gravity": 5.0,
            }
        )

    bad_planet = SceneInterviewDraft(
        id="mars-typo",
        title="행성 오타",
        summary="지원되지 않는 행성에서 도약한다",
        scene_kind=SceneKind.LEAP,
        planet="pluto",
    )
    qs = interview_questions_for_draft(bad_planet)
    assert any(q.field is InterviewField.PLANET and q.required for q in qs)
    with pytest.raises(ValueError, match="planet"):
        finalize_interview_draft(bad_planet)


def test_scene_with_all_three_supported_planets():
    for planet in ("earth", "mars", "moon"):
        scene = MangaSceneInput.model_validate(car_throw_payload(planet=planet))
        report = validate_manga_scene(scene)
        assert report.ready_for_necessary_screen is True
        assert report.planet == planet


def test_assumption_table_and_out_of_model_flag_api():
    flag = OutOfModelFlag(
        kind=OutOfModelKind.KI_AURA,
        element="기 방출",
        reason="기·오라는 강체 역학 모델 밖이다",
    )
    table = AssumptionTable(
        assumptions=(
            Assumption(
                key="air_drag_coeff",
                label="투사체 항력 계수 추정",
                value=qty(0.4, "1", "estimate", ESTIMATE_SRC),
                distribution=UniformDistribution(
                    kind="uniform",
                    low=0.25,
                    high=0.6,
                    badge=Badge.ESTIMATE,
                    source=ESTIMATE_SRC,
                ),
                confidence=Confidence.LOW,
            ),
        )
    )
    scene = MangaSceneInput.model_validate(
        car_throw_payload(
            assumptions=table.model_dump(mode="json"),
            out_of_model_flags=[flag.model_dump(mode="json")],
        )
    )
    assert scene.assumptions.assumptions[0].value.unit is Unit.ONE
    assert scene.out_of_model_flags == (flag,)
