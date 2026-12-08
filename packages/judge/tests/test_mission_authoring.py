"""Tests for M-02 code-free mission authoring, interview, diagnostics, and canonical JSON (#240)."""

from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from kinetra_core import BODY_IDS, Badge, PartRole, Provenance, Source
from pydantic import ValidationError

from kinetra_judge.goal import (
    Box,
    LandingCondition,
    NoBreakCondition,
    Point,
    ReachCondition,
    RotationCondition,
    TimeLimitCondition,
)
from kinetra_judge.mission_authoring import (
    AUTHORING_NOT_VERDICT_LABEL,
    AUTHORING_PLANET_DATA_LABEL,
    AUTHORING_V1_SAMPLES_LABEL,
    DEFAULT_VERDICT_SAMPLES,
    MIN_VERDICT_SAMPLES,
    MISSION_AUTHORING_SCHEMA_VERSION,
    AuthoringVerdictCriterion,
    DiagnosticSeverity,
    MissionBuilder,
    MissionDiagnosticCode,
    MissionDraftInterview,
    MissionInterviewSlot,
    MissionSpec,
    canonical_mission_hash,
    canonical_mission_json,
    load_mission_json,
    save_mission_json,
    validate_mission_spec,
)


def _sample_builder() -> MissionBuilder:
    return (
        MissionBuilder(
            id="mars-ramp-climb",
            title="화성 경사로 등판",
            planet="mars",
            description="화성 평지에 놓인 경사로를 넘어 목표 구역에 도달한다",
        )
        .with_start(
            spawn_box=((-2.0, -2.0, 0.0), (2.0, 2.0, 2.0)),
            required_instances=("chassis",),
            required_roles=(PartRole.MOTOR, PartRole.BATTERY),
            forbidden_roles=(PartRole.THRUSTER,),
        )
        .with_terrain(
            required_prop_ids=("ramp-main",),
            allowed_kinds=("ramp",),
            max_props=2,
            max_ramp_incline_rad=0.35,
            forbid_custom_props=False,
        )
        .with_water(mode="forbidden")
        .with_budget(
            max_parts=20,
            max_unique_parts=8,
            max_mass_kg=120.0,
            max_wet_mass_kg=150.0,
            max_energy_j=180000.0,
            max_power_w=2500.0,
            max_actuators=4,
        )
        .add_reach(
            id="reach-summit",
            instance="chassis",
            min_point=(8.0, -2.0, 1.0),
            max_point=(12.0, 2.0, 4.0),
        )
        .add_time_limit(id="finish-fast", seconds=12.0)
        .add_no_break(id="stay-intact", joints=("wheel-fl", "wheel-fr"))
        .with_verdict(
            duration_s=15.0,
            min_samples=15,
            min_p_success=0.8,
            criterion=AuthoringVerdictCriterion.CI_LOW,
        )
        .with_scoring(
            base_points=100.0,
            mass_bonus_weight=20.0,
            energy_bonus_weight=15.0,
            part_count_bonus_weight=10.0,
        )
        .with_provenance(
            badge=Badge.DECLARED,
            ref="M-02 unit test mission",
            declared_by="mission-author",
        )
    )


def test_mission_builder_round_trip_and_file_save(tmp_path: Path) -> None:
    spec = _sample_builder().build()
    assert spec.schema_version == MISSION_AUTHORING_SCHEMA_VERSION
    assert spec.id == "mars-ramp-climb"
    assert spec.planet == "mars"
    assert spec.verdict.min_samples == 15
    assert spec.scoring.max_possible_score == pytest.approx(145.0)

    report = validate_mission_spec(spec)
    assert report.valid is True
    assert report.is_verdict is False
    assert report.errors == ()
    assert report.warnings == ()
    assert report.canonical_hash == canonical_mission_hash(spec)
    assert AUTHORING_NOT_VERDICT_LABEL in report.labels
    assert AUTHORING_PLANET_DATA_LABEL in report.labels
    assert AUTHORING_V1_SAMPLES_LABEL in report.labels

    out_path = save_mission_json(spec, tmp_path / "mars-ramp-climb.json")
    restored = load_mission_json(out_path.read_text(encoding="utf-8"))
    assert restored.id == spec.id
    assert restored.planet == spec.planet
    assert set(restored.start.required_roles) == set(spec.start.required_roles)
    assert {c.id for c in restored.goal.conditions} == {c.id for c in spec.goal.conditions}
    assert load_mission_json(canonical_mission_json(restored)) == restored
    assert canonical_mission_json(restored) == canonical_mission_json(spec)
    assert canonical_mission_hash(restored) == canonical_mission_hash(spec)


def test_mission_builder_from_spec_allows_code_free_remix() -> None:
    base = _sample_builder().build()
    remixed = (
        MissionBuilder.from_spec(base)
        .with_planet("moon")
        .with_title("달 경사로 등판")
        .with_budget(max_mass_kg=95.0, max_energy_j=140000.0, max_parts=16)
        .build()
    )
    assert remixed.planet == "moon"
    assert remixed.budget.max_mass_kg == 95.0
    assert base.planet == "mars"  # original spec remains immutable
    assert canonical_mission_hash(remixed) != canonical_mission_hash(base)


def test_mission_builder_supports_all_goal_condition_kinds() -> None:
    spec = (
        MissionBuilder(id="earth-stunt", title="지구 점프 착지", planet="earth")
        .with_budget(max_mass_kg=1500.0)
        .add_reach(id="c-reach", instance="car", min_point=(5.0, -2.0, 0.0), max_point=(15.0, 2.0, 6.0))
        .add_rotation(id="c-flip", instance="car", axis="y", angle_deg=360.0)
        .add_landing(id="c-land", instance="car", max_tilt_deg=20.0, max_speed_m_s=4.5, touch=("wheel-b", "wheel-a"))
        .add_time_limit(id="c-time", seconds=8.0)
        .add_no_break(id="c-intact", joints=("j-b", "j-a"))
        .with_verdict(duration_s=10.0)
        .build()
    )
    kinds = {c.kind for c in spec.goal.conditions}
    assert kinds == {"reach", "rotation", "landing", "time_limit", "no_break"}


def test_canonical_json_is_deterministic_across_reordered_collections_and_timezones() -> None:
    ts_utc = datetime(2026, 12, 8, 12, 0, 0, tzinfo=timezone.utc)
    ts_kst = ts_utc.astimezone(timezone(timedelta(hours=9)))

    spec_a = MissionSpec(
        id="canon-check",
        title="정규화 검증",
        planet="earth",
        start={
            "required_instances": ("b-inst", "a-inst"),
            "required_roles": (PartRole.WHEEL, PartRole.MOTOR),
            "forbidden_roles": (PartRole.SEPARATOR, PartRole.THRUSTER),
        },
        terrain={
            "required_prop_ids": ("ramp-2", "ramp-1"),
            "allowed_kinds": ("step", "ramp"),
        },
        water={
            "mode": "required",
            "allowed_liquids": ("seawater", "freshwater"),
            "min_depth_m": 2.0,
            "max_depth_m": 8.0,
        },
        budget={"max_mass_kg": 50.0},
        goal={
            "conditions": (
                NoBreakCondition(kind="no_break", id="z-intact", joints=("j-2", "j-1")),
                LandingCondition(
                    kind="landing",
                    id="a-land",
                    instance="a-inst",
                    max_tilt_deg=15.0,
                    max_speed_m_s=3.0,
                    touch=("b-inst", "a-inst"),
                ),
                ReachCondition(
                    kind="reach",
                    id="m-reach",
                    instance="a-inst",
                    region=Box(min=Point(x=-0.0, y=0.0, z=0.0), max=Point(x=5.0, y=5.0, z=5.0)),
                ),
            )
        },
        verdict={"duration_s": 10.0, "min_samples": 10},
        provenance=Provenance(
            badge=Badge.DECLARED,
            source=Source(ref="canon test", declared_by="tester", declared_at=ts_utc),
        ),
    )

    spec_b = MissionSpec(
        id="canon-check",
        title="정규화 검증",
        planet="earth",
        start={
            "required_instances": ("a-inst", "b-inst"),
            "required_roles": (PartRole.MOTOR, PartRole.WHEEL),
            "forbidden_roles": (PartRole.THRUSTER, PartRole.SEPARATOR),
        },
        terrain={
            "required_prop_ids": ("ramp-1", "ramp-2"),
            "allowed_kinds": ("ramp", "step"),
        },
        water={
            "mode": "required",
            "allowed_liquids": ("freshwater", "seawater"),
            "min_depth_m": 2.0,
            "max_depth_m": 8.0,
        },
        budget={"max_mass_kg": 50.0},
        goal={
            "conditions": (
                ReachCondition(
                    kind="reach",
                    id="m-reach",
                    instance="a-inst",
                    region=Box(min=Point(x=0.0, y=0.0, z=0.0), max=Point(x=5.0, y=5.0, z=5.0)),
                ),
                LandingCondition(
                    kind="landing",
                    id="a-land",
                    instance="a-inst",
                    max_tilt_deg=15.0,
                    max_speed_m_s=3.0,
                    touch=("a-inst", "b-inst"),
                ),
                NoBreakCondition(kind="no_break", id="z-intact", joints=("j-1", "j-2")),
            )
        },
        verdict={"duration_s": 10.0, "min_samples": 10},
        provenance=Provenance(
            badge=Badge.DECLARED,
            source=Source(ref="canon test", declared_by="tester", declared_at=ts_kst),
        ),
    )

    json_a = canonical_mission_json(spec_a)
    json_b = canonical_mission_json(spec_b)
    assert json_a == json_b
    assert canonical_mission_hash(spec_a) == canonical_mission_hash(spec_b)

    parsed = json.loads(json_a)
    assert parsed["start"]["required_instances"] == ["a-inst", "b-inst"]
    assert parsed["terrain"]["required_prop_ids"] == ["ramp-1", "ramp-2"]
    assert parsed["water"]["allowed_liquids"] == ["freshwater", "seawater"]
    assert [c["id"] for c in parsed["goal"]["conditions"]] == ["a-land", "m-reach", "z-intact"]
    assert parsed["goal"]["conditions"][0]["touch"] == ["a-inst", "b-inst"]
    assert parsed["goal"]["conditions"][2]["joints"] == ["j-1", "j-2"]
    assert parsed["provenance"]["source"]["declared_at"] == "2026-12-08T12:00:00Z"


def test_interview_guides_through_planet_terrain_goals_budgets_and_verdict() -> None:
    interview = MissionDraftInterview()

    # Initially all required authoring slots are asked in order
    initial_qs = interview.next_questions()
    required_slots = [q.slot for q in initial_qs if q.required]
    assert required_slots == [
        MissionInterviewSlot.IDENTITY,
        MissionInterviewSlot.PLANET,
        MissionInterviewSlot.TERRAIN,
        MissionInterviewSlot.GOAL,
        MissionInterviewSlot.BUDGET,
        MissionInterviewSlot.VERDICT,
    ]
    assert all(q.prompt_ko and q.reason_ko for q in initial_qs)

    planet_q = next(q for q in initial_qs if q.slot is MissionInterviewSlot.PLANET)
    assert set(planet_q.choices) == set(BODY_IDS)

    # Finalizing early raises a Korean error naming missing slots
    with pytest.raises(ValueError, match="미션 인터뷰 초안이 아직 완성되지 않았다"):
        interview.finalize()

    # Step-by-step answers
    interview.answer_identity(
        id="moon-hopper",
        title="달 호퍼 착지",
        description="달 평지에서 5 m 이동 후 부드럽게 착지한다",
    )
    assert MissionInterviewSlot.IDENTITY not in [q.slot for q in interview.next_questions()]

    interview.answer_planet("moon")
    assert MissionInterviewSlot.PLANET not in [q.slot for q in interview.next_questions()]

    interview.answer_terrain(max_props=0, forbid_custom_props=True)
    assert MissionInterviewSlot.TERRAIN not in [q.slot for q in interview.next_questions()]

    interview.answer_goal(
        [
            ReachCondition(
                kind="reach",
                id="target-pad",
                instance="hopper",
                region=Box(min=Point(x=4.0, y=-1.5, z=0.0), max=Point(x=6.0, y=1.5, z=2.0)),
            ),
            LandingCondition(
                kind="landing",
                id="soft-touchdown",
                instance="hopper",
                max_tilt_deg=12.0,
                max_speed_m_s=2.0,
            ),
        ]
    )
    assert MissionInterviewSlot.GOAL not in [q.slot for q in interview.next_questions()]

    interview.answer_budget(max_mass_kg=80.0, max_wet_mass_kg=120.0, max_parts=14)
    assert MissionInterviewSlot.BUDGET not in [q.slot for q in interview.next_questions()]

    # V1 guard: 1-run preview rejected in interview
    with pytest.raises(ValueError, match="1회 미리보기 실행은 판정이 아니다"):
        interview.answer_verdict(duration_s=12.0, min_samples=1)

    interview.answer_verdict(duration_s=12.0, min_samples=DEFAULT_VERDICT_SAMPLES, min_p_success=0.85)
    assert [q for q in interview.next_questions() if q.required] == []

    # Optional slots remain available until answered
    optional_slots = {q.slot for q in interview.next_questions() if not q.required}
    assert optional_slots == {
        MissionInterviewSlot.WATER,
        MissionInterviewSlot.SCORING,
        MissionInterviewSlot.PROVENANCE,
    }

    interview.answer_water(mode="forbidden")
    interview.answer_scoring(base_points=100.0, mass_bonus_weight=25.0)
    interview.answer_provenance(badge=Badge.DECLARED, ref="interview author", declared_by="founder")
    assert interview.next_questions() == ()

    spec, report = interview.finalize()
    assert report.valid is True
    assert report.is_verdict is False
    assert spec.id == "moon-hopper"
    assert spec.planet == "moon"
    assert spec.terrain.forbid_custom_props is True
    assert spec.budget.max_mass_kg == 80.0
    assert spec.verdict.min_samples == DEFAULT_VERDICT_SAMPLES


def test_interview_rejects_unknown_planet_and_inline_planet_constants() -> None:
    interview = MissionDraftInterview()
    with pytest.raises(ValueError, match="알 수 없는 행성"):
        interview.answer_planet("jupiter")
    with pytest.raises(ValueError, match="행성 상수"):
        interview.answer_planet({"gravity": 5.0})  # type: ignore[arg-type]


def test_diagnostics_report_korean_reasons_for_invalid_missions() -> None:
    # 1. Invalid JSON syntax
    bad_json = validate_mission_spec("{not valid json")
    assert bad_json.valid is False
    assert bad_json.is_verdict is False
    assert bad_json.errors[0].code is MissionDiagnosticCode.SCHEMA_INVALID
    assert "JSON 구문 오류" in bad_json.errors[0].reason_ko

    # 2. Inline planet constants rejected
    with_gravity = _sample_builder().build().model_dump(mode="json")
    with_gravity["gravity"] = 5.0
    rep_grav = validate_mission_spec(with_gravity)
    assert rep_grav.valid is False
    assert any(d.code is MissionDiagnosticCode.PLANET_CONSTANT_FORBIDDEN for d in rep_grav.errors)
    assert any("행성 상수" in d.reason_ko for d in rep_grav.errors)

    # 3. Unknown planet rejected
    bad_planet = _sample_builder().build().model_dump(mode="json")
    bad_planet["planet"] = "pluto"
    rep_planet = validate_mission_spec(bad_planet)
    assert rep_planet.valid is False
    assert any(d.code is MissionDiagnosticCode.UNKNOWN_PLANET for d in rep_planet.errors)
    assert any("행성" in d.reason_ko for d in rep_planet.errors)

    # 4. V1 min_samples < 2 rejected
    one_sample = _sample_builder().build().model_dump(mode="json")
    one_sample["verdict"]["min_samples"] = 1
    rep_v1 = validate_mission_spec(one_sample)
    assert rep_v1.valid is False
    assert any(d.code is MissionDiagnosticCode.VERDICT_SAMPLES_TOO_LOW for d in rep_v1.errors)
    assert any("1회 미리보기 실행은 판정이 아니다" in d.reason_ko for d in rep_v1.errors)

    # 5. time_limit without achievement rejected
    bad_goal = _sample_builder().build().model_dump(mode="json")
    bad_goal["goal"] = {"conditions": [{"kind": "time_limit", "id": "t1", "seconds": 5.0}]}
    rep_goal = validate_mission_spec(bad_goal)
    assert rep_goal.valid is False
    assert any(d.code is MissionDiagnosticCode.TIME_LIMIT_WITHOUT_ACHIEVEMENT for d in rep_goal.errors)
    assert any("시간 제한" in d.reason_ko for d in rep_goal.errors)

    # 6. time_limit > verdict.duration_s semantic error
    long_limit_builder = (
        MissionBuilder(id="long-limit", title="시간 초과 설정", planet="earth")
        .add_reach(id="r1", instance="body", min_point=(1.0, -1.0, 0.0), max_point=(2.0, 1.0, 2.0))
        .add_time_limit(id="t1", seconds=20.0)
        .with_verdict(duration_s=10.0)
    )
    rep_long = long_limit_builder.diagnose()
    assert rep_long.valid is False
    assert any(d.code is MissionDiagnosticCode.TIME_LIMIT_EXCEEDS_DURATION for d in rep_long.errors)
    assert any("판정 시뮬레이션 시간" in d.reason_ko for d in rep_long.errors)
    with pytest.raises(ValueError, match="판정 시뮬레이션 시간"):
        long_limit_builder.build()


def test_diagnostics_warn_on_unbacked_bonus_empty_budget_and_unlisted_goal_instance() -> None:
    spec = (
        MissionBuilder(id="warn-mission", title="경고 확인", planet="earth")
        .with_start(required_instances=("chassis",))
        .add_reach(id="r1", instance="payload", min_point=(2.0, -1.0, 0.0), max_point=(4.0, 1.0, 2.0))
        .with_verdict(duration_s=10.0, min_samples=MIN_VERDICT_SAMPLES)
        .with_scoring(base_points=100.0, mass_bonus_weight=30.0)
        .build()
    )
    report = validate_mission_spec(spec)
    assert report.valid is True
    warning_codes = {d.code for d in report.warnings}
    assert MissionDiagnosticCode.MISSING_BUDGET in warning_codes
    assert MissionDiagnosticCode.BONUS_WITHOUT_BUDGET_LIMIT in warning_codes
    assert MissionDiagnosticCode.GOAL_INSTANCE_NOT_IN_START in warning_codes
    assert any(d.code is MissionDiagnosticCode.MISSING_PROVENANCE for d in report.diagnostics)
    assert all(d.reason_ko for d in report.diagnostics)


def test_non_natural_surface_liquid_rules_use_core_body_data() -> None:
    # Mars has no natural surface liquid -> rejected unless allow_non_natural_surface_liquid=True
    with pytest.raises(ValidationError, match="자연 액체가 없다"):
        MissionSpec(
            id="mars-water-bad",
            title="화성 수역 거부",
            planet="mars",
            water={"mode": "required", "allowed_liquids": ("freshwater",)},
            goal={
                "conditions": (
                    RotationCondition(kind="rotation", id="spin", instance="boat", axis="z", angle_deg=90.0),
                )
            },
            verdict={"duration_s": 10.0, "min_samples": 10},
        )

    # Explicitly declared non-natural water on Mars is allowed with disclosure label + info diagnostic
    spec = (
        MissionBuilder(id="mars-pool-declared", title="화성 인공 수조", planet="mars")
        .with_water(mode="required", allowed_liquids=("freshwater",), min_depth_m=1.5, allow_non_natural_surface_liquid=True)
        .with_budget(max_mass_kg=60.0)
        .add_rotation(id="spin", instance="boat", axis="z", angle_deg=90.0)
        .with_verdict(duration_s=10.0)
        .build()
    )
    report = validate_mission_spec(spec)
    assert report.valid is True
    assert any(d.code is MissionDiagnosticCode.NON_NATURAL_WATER_DISCLOSURE for d in report.diagnostics)
    assert any(d.severity is DiagnosticSeverity.INFO for d in report.diagnostics)
    assert any("비자연 수역 허용" in label for label in report.labels)
