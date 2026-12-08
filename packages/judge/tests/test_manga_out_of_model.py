"""T-04: Out-of-model classification and non-verdict Korean card copy tests."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from kinetra_judge import (
    BLOCKING_OUT_OF_MODEL_KINDS,
    CARD_STYLE_NON_VERDICT_NOTICE,
    FORBIDDEN_OUT_OF_MODEL_VERDICT_PHRASES,
    MODEL_CAPABILITIES_KO,
    MODEL_EXCLUSIONS_KO,
    NO_ORIGINAL_LIKENESS_LABEL,
    OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
    OUT_OF_MODEL_CATALOG,
    OUT_OF_MODEL_NO_SIM_NOTICE,
    OUT_OF_MODEL_NOTICE,
    OUT_OF_MODEL_SCREEN_LABEL,
    PARTIAL_OUT_OF_MODEL_KINDS,
    PLANET_DATA_LABEL,
    MangaOutOfModelReport,
    MangaSceneInput,
    MangaScreenDisposition,
    ModelScopeClass,
    OutOfModelCard,
    OutOfModelKind,
    OutOfModelSeverity,
    build_rigid_scene_bundle,
    classify_manga_out_of_model,
    get_out_of_model_reason,
    list_out_of_model_reasons,
    rigid_scene_ids,
    screen_manga_scene,
)

DECLARED_SRC = {
    "ref": "user prompt: manga thought experiment scene",
    "declared_by": "test-user",
}
ESTIMATE_SRC = {
    "ref": "T-04 test fixture physical estimate",
    "locator": "test_manga_out_of_model",
}


def _qty(value: float, unit: str, badge: str = "declared", source: dict | None = None) -> dict:
    return {
        "value": value,
        "unit": unit,
        "badge": badge,
        "source": source if source is not None else DECLARED_SRC,
    }


def _make_scene(
    *,
    scene_id: str = "car-throw-30m",
    title: str = "사람이 자동차를 30 m 던지기",
    planet: str = "earth",
    scene_kind: str = "throw",
    with_target: bool = True,
    with_kinematics: bool = True,
    out_of_model_flags: list[dict] | None = None,
) -> MangaSceneInput:
    actors = [
        {
            "id": "performer",
            "name": "자체 강체 마네킹",
            "role": "performer",
            "mass": _qty(75.0, "kg", "estimate", ESTIMATE_SRC),
            "characteristic_length": _qty(1.75, "m", "estimate", ESTIMATE_SRC),
        }
    ]
    if with_target:
        actors.append(
            {
                "id": "car-prop",
                "name": "소형 승용차 강체 프록시",
                "role": "projectile",
                "mass": _qty(1300.0, "kg", "estimate", ESTIMATE_SRC),
            }
        )

    kinematics = {}
    if with_kinematics:
        kinematics = {
            "horizontal_distance": _qty(30.0, "m"),
            "height": _qty(1.5, "m", "estimate", ESTIMATE_SRC),
            "duration": _qty(0.4, "s", "estimate", ESTIMATE_SRC),
        }

    payload = {
        "id": scene_id,
        "title": title,
        "planet": planet,
        "actors": actors,
        "claim": {
            "summary": "강체 모델 적용 범위 분류 테스트 장면",
            "scene_kind": scene_kind,
            "subject_actor": "performer",
            "target_actor": "car-prop" if with_target else None,
            "kinematics": kinematics,
        },
        "out_of_model_flags": out_of_model_flags if out_of_model_flags is not None else [],
    }
    return MangaSceneInput.model_validate(payload)


def test_reason_catalog_covers_every_out_of_model_kind_exhaustively():
    all_kinds = set(OutOfModelKind)
    assert set(OUT_OF_MODEL_CATALOG) == all_kinds
    assert BLOCKING_OUT_OF_MODEL_KINDS | PARTIAL_OUT_OF_MODEL_KINDS == all_kinds
    assert BLOCKING_OUT_OF_MODEL_KINDS.isdisjoint(PARTIAL_OUT_OF_MODEL_KINDS)

    ordered = list_out_of_model_reasons()
    assert tuple(spec.kind for spec in ordered) == tuple(OutOfModelKind)

    for kind in OutOfModelKind:
        spec = get_out_of_model_reason(kind)
        assert spec.kind is kind
        expected_sev = (
            OutOfModelSeverity.BLOCKING
            if kind in BLOCKING_OUT_OF_MODEL_KINDS
            else OutOfModelSeverity.PARTIAL
        )
        assert spec.severity is expected_sev
        for text in (
            spec.title_ko,
            spec.short_reason_ko,
            spec.why_out_of_model_ko,
            spec.what_model_cannot_do_ko,
            spec.rigid_body_alternative_ko,
        ):
            assert text.strip()
            for forbidden in FORBIDDEN_OUT_OF_MODEL_VERDICT_PHRASES:
                assert forbidden not in text, f"catalog {kind} leaked verdict phrase {forbidden!r}"


def test_model_in_scene_classification_and_card_copy():
    scene = _make_scene()
    report = classify_manga_out_of_model(scene)

    assert report.scene_id == scene.id
    assert report.planet == "earth"
    assert report.scope is ModelScopeClass.MODEL_IN
    assert report.is_verdict is False
    assert report.verdict is None
    assert report.can_run_necessary_screen is True
    assert report.can_run_rigid_body_sim is True
    assert report.blocking_flags == ()
    assert report.partial_flags == ()
    assert report.excluded_kinds == ()

    card = report.card
    assert card.card_kind == "model_scope_notice"
    assert card.tone == "neutral_info"
    assert card.scope is ModelScopeClass.MODEL_IN
    assert card.is_verdict is False
    assert card.verdict is None
    assert card.non_verdict_notice_ko == OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL
    assert card.reason_lines_ko == ()
    assert card.what_model_evaluates_ko == MODEL_CAPABILITIES_KO
    assert card.what_model_does_not_evaluate_ko == MODEL_EXCLUSIONS_KO
    assert len(card.guidance_ko) >= 2

    assert OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL in report.labels
    assert CARD_STYLE_NON_VERDICT_NOTICE in report.labels
    assert PLANET_DATA_LABEL in report.labels
    assert NO_ORIGINAL_LIKENESS_LABEL in report.labels
    assert OUT_OF_MODEL_NOTICE not in report.labels
    assert OUT_OF_MODEL_SCREEN_LABEL not in report.labels


def test_model_in_scene_with_incomplete_input_blocks_screen_and_adds_guidance():
    scene = _make_scene(with_target=False, with_kinematics=False)
    report = classify_manga_out_of_model(scene)

    assert report.scope is ModelScopeClass.MODEL_IN
    assert report.can_run_necessary_screen is False
    assert report.can_run_rigid_body_sim is False
    assert any("입력 보완" in line for line in report.card.guidance_ko)


@pytest.mark.parametrize("kind", sorted(PARTIAL_OUT_OF_MODEL_KINDS, key=lambda k: k.value))
def test_partial_out_of_model_kinds_allow_rigid_body_scope_with_explicit_boundaries(kind: OutOfModelKind):
    scene = _make_scene(
        scene_id=f"partial-{kind.value.replace('_', '-')}",
        out_of_model_flags=[
            {
                "kind": kind.value,
                "element": "부수적 비강체 연출",
                "reason": "강체 궤적 외 연출 요소",
            }
        ],
    )
    screen = screen_manga_scene(scene)
    report = classify_manga_out_of_model(scene, screen=screen)

    assert screen.disposition is not MangaScreenDisposition.OUT_OF_MODEL
    assert report.scope is ModelScopeClass.PARTIAL
    assert report.is_verdict is False
    assert report.verdict is None
    assert report.can_run_necessary_screen is True
    assert report.can_run_rigid_body_sim is True
    assert report.blocking_flags == ()
    assert len(report.partial_flags) == 1
    assert report.partial_flags[0].kind is kind
    assert report.partial_flags[0].severity is OutOfModelSeverity.PARTIAL
    assert report.excluded_kinds == (kind,)

    card = report.card
    assert card.scope is ModelScopeClass.PARTIAL
    assert card.is_verdict is False
    assert card.verdict is None
    assert len(card.reason_lines_ko) == 1
    assert get_out_of_model_reason(kind).title_ko in card.reason_lines_ko[0]
    assert get_out_of_model_reason(kind).what_model_cannot_do_ko in card.what_model_does_not_evaluate_ko
    assert get_out_of_model_reason(kind).rigid_body_alternative_ko in card.guidance_ko
    assert OUT_OF_MODEL_NOTICE in report.labels
    assert OUT_OF_MODEL_NO_SIM_NOTICE not in report.labels


@pytest.mark.parametrize("kind", sorted(BLOCKING_OUT_OF_MODEL_KINDS, key=lambda k: k.value))
def test_blocking_out_of_model_kinds_never_read_like_a_verdict(kind: OutOfModelKind):
    scene = _make_scene(
        scene_id=f"oom-{kind.value.replace('_', '-')}",
        title="가상 현상 포함 장면",
        out_of_model_flags=[
            {
                "kind": kind.value,
                "element": "핵심 가상 현상",
                "reason": "고전 강체 역학으로 표현할 수 없는 현상",
            }
        ],
    )
    screen = screen_manga_scene(scene)
    report = classify_manga_out_of_model(scene, screen=screen)

    assert screen.disposition is MangaScreenDisposition.OUT_OF_MODEL
    assert report.scope is ModelScopeClass.OUT_OF_MODEL
    assert report.is_verdict is False
    assert report.verdict is None
    assert report.can_run_necessary_screen is False
    assert report.can_run_rigid_body_sim is False
    assert len(report.blocking_flags) == 1
    assert report.blocking_flags[0].kind is kind
    assert report.blocking_flags[0].severity is OutOfModelSeverity.BLOCKING
    assert report.excluded_kinds == (kind,)

    card = report.card
    assert card.card_kind == "model_scope_notice"
    assert card.tone == "neutral_info"
    assert card.scope is ModelScopeClass.OUT_OF_MODEL
    assert card.is_verdict is False
    assert card.verdict is None
    assert card.non_verdict_notice_ko == OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL
    assert len(card.reason_lines_ko) == 1
    assert len(card.what_model_evaluates_ko) >= 1
    assert len(card.what_model_does_not_evaluate_ko) >= len(MODEL_EXCLUSIONS_KO)
    assert len(card.guidance_ko) >= 2

    # Card copy must never claim impossibility or verification
    all_card_copy = (
        card.badge_text,
        card.headline_ko,
        card.summary_ko,
        card.non_verdict_notice_ko,
        *card.reason_lines_ko,
        *card.what_model_evaluates_ko,
        *card.what_model_does_not_evaluate_ko,
        *card.guidance_ko,
    )
    for text in all_card_copy:
        for forbidden in FORBIDDEN_OUT_OF_MODEL_VERDICT_PHRASES:
            assert forbidden not in text, f"out-of-model card contained verdict phrase {forbidden!r}: {text!r}"

    assert OUT_OF_MODEL_NOTICE in report.labels
    assert OUT_OF_MODEL_SCREEN_LABEL in report.labels
    assert OUT_OF_MODEL_NO_SIM_NOTICE in report.labels


def test_mixed_blocking_and_partial_flags_classify_as_out_of_model_and_preserve_both():
    scene = _make_scene(
        scene_id="mixed-oom",
        title="기 방출과 지반 파괴 장면",
        out_of_model_flags=[
            {
                "kind": OutOfModelKind.KI_AURA.value,
                "element": "오라 방출",
                "reason": "기 에너지 파동",
            },
            {
                "kind": OutOfModelKind.NON_RIGID_DESTRUCTION.value,
                "element": "바닥 크레이터",
                "reason": "지반 분쇄 파괴",
            },
            {
                "kind": OutOfModelKind.KI_AURA.value,
                "element": "오라 부양",
                "reason": "중력 무시 부양",
            },
        ],
    )
    report = classify_manga_out_of_model(scene)

    assert report.scope is ModelScopeClass.OUT_OF_MODEL
    assert len(report.blocking_flags) == 2
    assert len(report.partial_flags) == 1
    assert report.excluded_kinds == (OutOfModelKind.KI_AURA, OutOfModelKind.NON_RIGID_DESTRUCTION)
    assert len(report.card.reason_lines_ko) == 3
    assert "오라 방출" in report.card.reason_lines_ko[0]
    assert "오라 부양" in report.card.reason_lines_ko[1]
    assert "바닥 크레이터" in report.card.reason_lines_ko[2]


def test_mismatched_screen_scene_id_is_rejected():
    scene_a = _make_scene(scene_id="scene-a")
    scene_b = _make_scene(scene_id="scene-b")
    screen_b = screen_manga_scene(scene_b)

    with pytest.raises(ValueError, match="does not match"):
        classify_manga_out_of_model(scene_a, screen=screen_b)


def test_out_of_model_card_validator_rejects_verdict_language():
    for bad_phrase in ("불가능", "검증됨", "실현 가능", "p_success"):
        with pytest.raises(ValidationError, match="must not read like a verdict"):
            OutOfModelCard(
                scope=ModelScopeClass.OUT_OF_MODEL,
                badge_text="모델 밖",
                headline_ko=f"이 장면은 {bad_phrase} 상태다",
                summary_ko="모델 한계 안내",
                non_verdict_notice_ko=OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
                reason_lines_ko=(),
                what_model_evaluates_ko=MODEL_CAPABILITIES_KO,
                what_model_does_not_evaluate_ko=MODEL_EXCLUSIONS_KO,
                guidance_ko=("안내 문구",),
            )


def test_t03_rigid_scene_bundles_integrate_with_classifier_deterministically():
    for sid in rigid_scene_ids():
        bundle = build_rigid_scene_bundle(sid, planet="earth")
        screen = screen_manga_scene(bundle.scene_input)
        r1 = classify_manga_out_of_model(bundle.scene_input, screen=screen)
        r2 = classify_manga_out_of_model(bundle.scene_input, screen=screen)

        assert r1 == r2
        # All 5 T-03 archetypes carry NON_RIGID_DESTRUCTION flags -> PARTIAL (rigid-body simulatable)
        assert r1.scope is ModelScopeClass.PARTIAL
        assert r1.can_run_necessary_screen is True
        assert r1.can_run_rigid_body_sim is True
        assert r1.is_verdict is False
        assert r1.verdict is None


def test_report_round_trips_cleanly_as_json():
    scene = _make_scene(
        scene_id="beam-roundtrip",
        title="광선 발사 장면",
        out_of_model_flags=[
            {
                "kind": OutOfModelKind.ENERGY_BEAM.value,
                "element": "고출력 광선",
                "reason": "가상 에너지 빔",
            }
        ],
    )
    report = classify_manga_out_of_model(scene)
    encoded = report.model_dump_json()
    decoded = MangaOutOfModelReport.model_validate_json(encoded)
    assert decoded == report
