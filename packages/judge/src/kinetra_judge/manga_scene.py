"""Manga thought-experiment scene input schema, validator, and agent interview (T-01).

Translates a fictional/manga scene claim (e.g. "Can a person throw a car 30 m?") into explicit SI
physical quantities with V5 provenance badges, explicit assumptions, planet reference, and
out-of-model flags so downstream necessary-condition screens (T-02) and rigid-body scene builders
(T-03) have a structured, honest input contract.

Design rules:
- V1 (Honest verdict): validating a scene input or collecting interview answers is never a verdict
  (`is_verdict` is always `False`). Out-of-model phenomena (energy beams, ki/aura, transformations,
  non-rigid destruction, etc.) are flagged explicitly rather than silently approximated.
- V5 (Clean provenance): every physical number is a `kinetra_core.Quantity` carrying a closed SI
  `Unit`, a `Badge` (`sim`, `cite`, `default`, `declared`, `estimate`), and a non-placeholder
  `Source`.
- Planet constants (W-01 / C4): gravity, air density, ground friction and insolation are never
  fields on `MangaSceneInput`; only the planet `id` is stored, and planet-constant keys are
  rejected with a clear error pointing to `data/bodies`.
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from enum import StrEnum
from typing import Annotated, Any, Literal

from kinetra_core import (
    BODY_IDS,
    PLANET_CONSTANT_NAMES,
    AssumptionTable,
    Badge,
    Quantity,
    Unit,
)
from kinetra_core.conventions import ID_PATTERN
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Finite = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_Positive = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0)]

INPUT_NOT_VERDICT_LABEL = "장면 입력 검증 및 인터뷰 결과이며 물리 판정이 아닙니다"
PLANET_DATA_LABEL = "행성 중력과 대기는 입력에 직접 넣지 않고 data/bodies의 행성 데이터에서 읽는다"
OUT_OF_MODEL_NOTICE = (
    "모델 밖 요소가 표시됐다: 에너지 빔·기·변신·비강체 파괴 등 모델 밖 현상은 시뮬레이션이나 판정 대상으로 삼지 않으며, "
    "강체로 표현 가능한 구간만 별도 검증한다"
)
NO_ORIGINAL_LIKENESS_LABEL = "원작 캐릭터의 외형과 화면은 쓰지 않고 질량·크기 기반의 자체 표현만 사용한다"


def _non_blank(value: str, field_name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must not be blank")
    return stripped


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- SI-typed Quantity wrappers (all inherit V5 badge + Source validation from Quantity) ---


class MassQuantity(Quantity):
    """Mass [kg], strictly positive."""

    value: _Positive
    unit: Literal[Unit.KG]


class SpeedQuantity(Quantity):
    """Speed [m/s], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.M_PER_S]


class LengthQuantity(Quantity):
    """Length, height or horizontal distance [m], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.M]


class PositiveLengthQuantity(Quantity):
    """Characteristic dimension or stopping distance [m], strictly positive."""

    value: _Positive
    unit: Literal[Unit.M]


class DurationQuantity(Quantity):
    """Elapsed or interaction duration [s], strictly positive."""

    value: _Positive
    unit: Literal[Unit.S]


class EnergyQuantity(Quantity):
    """Claimed energy [J], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.J]


class PowerQuantity(Quantity):
    """Claimed mechanical power [W], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.W]


class ForceQuantity(Quantity):
    """Claimed force [N], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.N]


class ImpulseQuantity(Quantity):
    """Claimed impulse [N*s], non-negative."""

    value: _NonNegative
    unit: Literal[Unit.N_S]


class AngleQuantity(Quantity):
    """Launch or motion elevation angle [rad], in [-pi/2, pi/2]."""

    value: Annotated[float, Field(strict=True, allow_inf_nan=False, ge=-math.pi / 2, le=math.pi / 2)]
    unit: Literal[Unit.RAD]


# --- Scene enums and core models ---


class SceneKind(StrEnum):
    """Broad physical family of the scene claim (used by T-02 screens and T-03 scene templates)."""

    THROW = "throw"
    LEAP = "leap"
    IMPACT = "impact"
    LIFT = "lift"
    OTHER = "other"


class ActorRole(StrEnum):
    """Role of a rigid body or actor participating in the scene."""

    PERFORMER = "performer"
    PROJECTILE = "projectile"
    TARGET = "target"
    OBSTACLE = "obstacle"
    PROP = "prop"


class OutOfModelKind(StrEnum):
    """Phenomena outside Kinetra's rigid-body physics model (studio-plan 4.2 C, T-04)."""

    ENERGY_BEAM = "energy_beam"
    KI_AURA = "ki_aura"
    TRANSFORMATION = "transformation"
    TELEPORTATION = "teleportation"
    MAGIC_OR_SUPERPOWER = "magic_or_superpower"
    NON_RIGID_DESTRUCTION = "non_rigid_destruction"
    FLUID_DOMINATED = "fluid_dominated"
    ORIGINAL_CHARACTER_LIKENESS = "original_character_likeness"
    OTHER = "other"


class OutOfModelFlag(_Strict):
    """Explicit marker for a scene element that lies outside the rigid-body model."""

    kind: OutOfModelKind
    element: str = Field(min_length=1, max_length=120)
    reason: str = Field(min_length=1, max_length=500)

    @field_validator("element", "reason")
    @classmethod
    def _check_text(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)


class SceneActor(_Strict):
    """One actor or body in the manga scene, reduced to rigid-body physical parameters."""

    id: _Id
    name: str = Field(min_length=1, max_length=100)
    role: ActorRole
    mass: MassQuantity
    characteristic_length: PositiveLengthQuantity | None = None
    notes: str | None = Field(default=None, max_length=300)

    @field_validator("name")
    @classmethod
    def _check_name(cls, v: str) -> str:
        return _non_blank(v, "name")

    @field_validator("notes")
    @classmethod
    def _check_notes(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "notes")


class ClaimedKinematics(_Strict):
    """Claimed motion parameters of the scene (mass lives on `SceneActor`)."""

    speed: SpeedQuantity | None = None
    height: LengthQuantity | None = None
    horizontal_distance: LengthQuantity | None = None
    duration: DurationQuantity | None = None
    launch_angle: AngleQuantity | None = None
    impact_speed: SpeedQuantity | None = None
    stopping_distance: PositiveLengthQuantity | None = None
    stopping_time: DurationQuantity | None = None

    def present_fields(self) -> tuple[str, ...]:
        return tuple(
            name
            for name in (
                "speed",
                "height",
                "horizontal_distance",
                "duration",
                "launch_angle",
                "impact_speed",
                "stopping_distance",
                "stopping_time",
            )
            if getattr(self, name) is not None
        )


class ClaimedLoads(_Strict):
    """Optional claimed energy, power, force or impulse figures stated by the scene or user."""

    energy: EnergyQuantity | None = None
    power: PowerQuantity | None = None
    force: ForceQuantity | None = None
    impulse: ImpulseQuantity | None = None


class SceneClaim(_Strict):
    """What the manga scene claims happens, linked to the actors involved."""

    summary: str = Field(min_length=1, max_length=300)
    scene_kind: SceneKind
    subject_actor: _Id
    target_actor: _Id | None = None
    kinematics: ClaimedKinematics
    loads: ClaimedLoads = Field(default_factory=ClaimedLoads)

    @field_validator("summary")
    @classmethod
    def _check_summary(cls, v: str) -> str:
        return _non_blank(v, "summary")


class MangaSceneInput(_Strict):
    """Validated input specification for a manga thought-experiment scene (T-01).

    Carries:
    - `claim`: what happens, which actors are involved, claimed kinematics and optional loads.
    - `actors`: rigid bodies/actors with V5-badged masses and optional characteristic lengths.
    - `planet`: planet id (`data/bodies/<planet>.json`), never inline gravity or air density.
    - `assumptions`: explicit `AssumptionTable` (C-01c) with V5 badges, sources and distributions.
    - `out_of_model_flags`: explicit flags for elements that cannot be modelled as rigid-body mechanics.
    """

    id: _Id
    title: str = Field(min_length=1, max_length=120)
    planet: _Id = "earth"
    claim: SceneClaim
    actors: Annotated[tuple[SceneActor, ...], Field(min_length=1)]
    assumptions: AssumptionTable = Field(default_factory=AssumptionTable)
    out_of_model_flags: tuple[OutOfModelFlag, ...] = ()
    source_note: str | None = Field(default=None, max_length=500)

    @model_validator(mode="before")
    @classmethod
    def _reject_planet_constants(cls, data: Any) -> Any:
        if isinstance(data, dict):
            sent = sorted(PLANET_CONSTANT_NAMES.intersection(data))
            if sent:
                raise ValueError(
                    f"planet constants do not belong in MangaSceneInput (got {', '.join(sent)}): "
                    "reference the planet by id; its constants are read from data/bodies"
                )
        return data

    @field_validator("title")
    @classmethod
    def _check_title(cls, v: str) -> str:
        return _non_blank(v, "title")

    @field_validator("source_note")
    @classmethod
    def _check_source_note(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "source_note")

    @model_validator(mode="after")
    def _check_actor_references(self) -> "MangaSceneInput":
        ids = [a.id for a in self.actors]
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate actor id")
        known = set(ids)
        if self.claim.subject_actor not in known:
            raise ValueError(
                f"claim.subject_actor {self.claim.subject_actor!r} is not in actors ({', '.join(ids)})"
            )
        if self.claim.target_actor is not None and self.claim.target_actor not in known:
            raise ValueError(
                f"claim.target_actor {self.claim.target_actor!r} is not in actors ({', '.join(ids)})"
            )
        return self

    def actor(self, actor_id: str) -> SceneActor:
        for item in self.actors:
            if item.id == actor_id:
                return item
        raise KeyError(f"unknown actor {actor_id!r}")

    def all_quantities(self) -> tuple[tuple[str, Quantity], ...]:
        """Every `Quantity` carried by the scene input as `(dotted_path, quantity)` pairs."""
        out: list[tuple[str, Quantity]] = []
        for actor in self.actors:
            out.append((f"actors.{actor.id}.mass", actor.mass))
            if actor.characteristic_length is not None:
                out.append((f"actors.{actor.id}.characteristic_length", actor.characteristic_length))
        kin = self.claim.kinematics
        for name in (
            "speed",
            "height",
            "horizontal_distance",
            "duration",
            "launch_angle",
            "impact_speed",
            "stopping_distance",
            "stopping_time",
        ):
            val = getattr(kin, name)
            if val is not None:
                out.append((f"claim.kinematics.{name}", val))
        loads = self.claim.loads
        for name in ("energy", "power", "force", "impulse"):
            val = getattr(loads, name)
            if val is not None:
                out.append((f"claim.loads.{name}", val))
        for assumption in self.assumptions.assumptions:
            out.append((f"assumptions.{assumption.key}.value", assumption.value))
        return tuple(out)


# --- Validation and Agent Interview ---


class InterviewField(StrEnum):
    """Physical slots asked during the T-01 agent interview."""

    MASS = "mass"
    SPEED = "speed"
    HEIGHT = "height"
    HORIZONTAL_DISTANCE = "horizontal_distance"
    DURATION = "duration"
    IMPACT_SPEED = "impact_speed"
    STOPPING_INTERVAL = "stopping_interval"
    PLANET = "planet"
    TARGET_ACTOR = "target_actor"


class InterviewQuestion(_Strict):
    """One structured prompt an agent asks the user to complete a manga scene input."""

    field: InterviewField
    prompt_ko: str = Field(min_length=1, max_length=300)
    unit: Unit | None = None
    required: bool
    reason: str = Field(min_length=1, max_length=300)


class ValidationIssue(_Strict):
    """One finding from validating a `MangaSceneInput`."""

    code: Literal[
        "unknown_planet",
        "missing_kinematic_input",
        "missing_target_actor",
        "out_of_model_present",
        "weak_provenance",
    ]
    severity: Literal["error", "warning", "info"]
    path: str
    message: str


class SceneValidationReport(_Strict):
    """Validation and interview readiness report for a `MangaSceneInput`.

    `is_verdict` is always `False` (V1): validating input quantities never answers whether a scene
    is physically possible.
    """

    scene_id: _Id
    planet: _Id
    is_verdict: Literal[False] = False
    ready_for_necessary_screen: bool
    has_out_of_model: bool
    simulatable_rigid_body: bool
    issues: tuple[ValidationIssue, ...]
    interview_questions: tuple[InterviewQuestion, ...]
    badge_counts: dict[Badge, int]
    labels: tuple[str, ...]


_WEAK_BADGES = frozenset({Badge.DEFAULT, Badge.DECLARED, Badge.ESTIMATE})


def _scene_interview_questions(scene: MangaSceneInput) -> tuple[InterviewQuestion, ...]:
    """Build follow-up interview questions for missing mass/speed/height/distance/duration fields."""
    questions: list[InterviewQuestion] = []
    kind = scene.claim.scene_kind
    kin = scene.claim.kinematics

    if kind is SceneKind.THROW:
        if scene.claim.target_actor is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.TARGET_ACTOR,
                    prompt_ko="던지는 대상 물체(예: 자동차, 바위)와 그 질량(kg)은 얼마인가요?",
                    unit=Unit.KG,
                    required=True,
                    reason="투척 장면의 에너지와 충격량을 계산하려면 투사체 액터와 질량이 필요하다",
                )
            )
        if kin.horizontal_distance is None and kin.speed is None and kin.height is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.HORIZONTAL_DISTANCE,
                    prompt_ko="물체를 얼마나 멀리(m) 또는 어떤 초기 속도(m/s)로 던지나요?",
                    unit=Unit.M,
                    required=True,
                    reason="투척 장면에는 도달 거리, 도달 높이, 초기 속도 중 하나 이상이 필요하다",
                )
            )
        if kin.height is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.HEIGHT,
                    prompt_ko="던지는 시작 높이 또는 도달 높이 변화(m)는 얼마로 볼까요?",
                    unit=Unit.M,
                    required=False,
                    reason="위치에너지 변화와 투사 궤적 높이 조건을 정확히 세우기 위해 확인한다",
                )
            )
        if kin.speed is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.SPEED,
                    prompt_ko="손을 떠날 때의 초기 속도(m/s)가 장면에 명시돼 있나요?",
                    unit=Unit.M_PER_S,
                    required=False,
                    reason="초기 속도가 주어지면 운동에너지 필요조건을 직접 계산할 수 있다",
                )
            )
        if kin.duration is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.DURATION,
                    prompt_ko="던지기 동작(가속 구간) 또는 비행에 걸리는 시간(s)은 얼마인가요?",
                    unit=Unit.S,
                    required=False,
                    reason="필요 평균 출력(W)과 평균 힘(N)을 추정하려면 가속 시간이 필요하다",
                )
            )

    elif kind is SceneKind.LEAP:
        if kin.height is None and kin.horizontal_distance is None and kin.speed is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.HEIGHT,
                    prompt_ko="도약 높이(m), 수평 도약 거리(m), 또는 이륙 속도(m/s)는 얼마인가요?",
                    unit=Unit.M,
                    required=True,
                    reason="도약 장면에는 높이, 수평 거리, 이륙 속도 중 하나 이상이 필요하다",
                )
            )
        if kin.duration is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.DURATION,
                    prompt_ko="발구름(밀어 올리기) 시간 또는 체공 시간(s)은 얼마인가요?",
                    unit=Unit.S,
                    required=False,
                    reason="도약에 필요한 평균 출력과 지면 반력을 계산하려면 시간 정보가 필요하다",
                )
            )

    elif kind is SceneKind.IMPACT:
        if kin.impact_speed is None and kin.speed is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.IMPACT_SPEED,
                    prompt_ko="충돌 직전 속도(m/s)는 얼마인가요?",
                    unit=Unit.M_PER_S,
                    required=True,
                    reason="충돌 운동에너지와 운동량을 계산하려면 충돌 속도가 필요하다",
                )
            )
        if kin.stopping_distance is None and kin.stopping_time is None and kin.duration is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.STOPPING_INTERVAL,
                    prompt_ko="충돌 뒤 멈출 때까지의 제동 거리(m) 또는 충돌 지속 시간(s)은 얼마인가요?",
                    unit=Unit.S,
                    required=False,
                    reason="평균 충격력과 감속도를 추정하려면 제동 거리 또는 충돌 시간이 필요하다",
                )
            )

    elif kind is SceneKind.LIFT:
        if kin.height is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.HEIGHT,
                    prompt_ko="물체를 들어 올리는 높이(m)는 얼마인가요?",
                    unit=Unit.M,
                    required=True,
                    reason="들어 올리기 일(위치에너지 증가)을 계산하려면 높이가 필요하다",
                )
            )
        if kin.duration is None:
            questions.append(
                InterviewQuestion(
                    field=InterviewField.DURATION,
                    prompt_ko="들어 올리는 데 걸리는 시간(s)은 얼마인가요?",
                    unit=Unit.S,
                    required=False,
                    reason="평균 출력(W)을 계산하려면 소요 시간이 필요하다",
                )
            )

    else:  # SceneKind.OTHER
        if not kin.present_fields():
            questions.append(
                InterviewQuestion(
                    field=InterviewField.SPEED,
                    prompt_ko="이 장면에서 주장하는 속도(m/s), 높이(m), 거리(m), 시간(s) 중 핵심 물리량은 무엇인가요?",
                    unit=None,
                    required=True,
                    reason="필요조건 검사를 수행하려면 최소 하나 이상의 운동학 물리량이 필요하다",
                )
            )

    return tuple(questions)


def validate_manga_scene(
    scene: MangaSceneInput,
    *,
    planets: Iterable[str] = BODY_IDS,
) -> SceneValidationReport:
    """Validate a `MangaSceneInput` against known planets, scene-kind requirements, V5 badges,
    and out-of-model boundaries.

    Never computes or returns a feasibility verdict (`is_verdict` is always `False`).
    """
    known_planets = set(planets)
    issues: list[ValidationIssue] = []

    if scene.planet not in known_planets:
        issues.append(
            ValidationIssue(
                code="unknown_planet",
                severity="error",
                path="planet",
                message=f"알 수 없는 행성 {scene.planet!r}; 지원 행성: {', '.join(sorted(known_planets))}",
            )
        )

    questions = _scene_interview_questions(scene)
    for q in questions:
        if not q.required:
            continue
        code: Literal["missing_target_actor", "missing_kinematic_input"] = (
            "missing_target_actor" if q.field is InterviewField.TARGET_ACTOR else "missing_kinematic_input"
        )
        path = "claim.target_actor" if q.field is InterviewField.TARGET_ACTOR else "claim.kinematics"
        issues.append(
            ValidationIssue(
                code=code,
                severity="error",
                path=path,
                message=q.reason,
            )
        )

    has_out_of_model = bool(scene.out_of_model_flags)
    if has_out_of_model:
        for idx, flag in enumerate(scene.out_of_model_flags):
            issues.append(
                ValidationIssue(
                    code="out_of_model_present",
                    severity="warning",
                    path=f"out_of_model_flags[{idx}]",
                    message=f"모델 밖 요소({flag.kind.value}): {flag.element} — {flag.reason}",
                )
            )

    badge_counts: dict[Badge, int] = {b: 0 for b in Badge}
    for path, qty in scene.all_quantities():
        badge_counts[qty.badge] += 1
        if qty.badge in _WEAK_BADGES:
            issues.append(
                ValidationIssue(
                    code="weak_provenance",
                    severity="info",
                    path=path,
                    message=f"값 배지가 {qty.badge.value!r}다(인용 값이 아님): 출처 '{qty.source.ref}'를 확인한다",
                )
            )

    has_errors = any(item.severity == "error" for item in issues)
    labels = [INPUT_NOT_VERDICT_LABEL, PLANET_DATA_LABEL, NO_ORIGINAL_LIKENESS_LABEL]
    if has_out_of_model:
        labels.append(OUT_OF_MODEL_NOTICE)

    # Rigid-body sub-scene is simulatable when structural/required inputs have no errors and the
    # scene does not consist exclusively of non-rigid/supernatural claims without kinematics.
    blocking_oom = {
        OutOfModelKind.ENERGY_BEAM,
        OutOfModelKind.KI_AURA,
        OutOfModelKind.TRANSFORMATION,
        OutOfModelKind.TELEPORTATION,
        OutOfModelKind.MAGIC_OR_SUPERPOWER,
    }
    has_blocking_oom = any(f.kind in blocking_oom for f in scene.out_of_model_flags)
    simulatable_rigid_body = (not has_errors) and (not has_blocking_oom)

    return SceneValidationReport(
        scene_id=scene.id,
        planet=scene.planet,
        ready_for_necessary_screen=not has_errors,
        has_out_of_model=has_out_of_model,
        simulatable_rigid_body=simulatable_rigid_body,
        issues=tuple(issues),
        interview_questions=questions,
        badge_counts=badge_counts,
        labels=tuple(labels),
    )


# --- Agent interview draft (incremental Q&A before a full MangaSceneInput is complete) ---


class SceneInterviewDraft(_Strict):
    """Partial scene collected during an agent interview before finalizing `MangaSceneInput`.

    Allows starting from a single user sentence (e.g. "사람이 자동차를 30 m 던질 수 있어?") and
    incrementally asking for mass, speed, height, horizontal distance, and duration.
    """

    id: _Id
    title: str = Field(min_length=1, max_length=120)
    summary: str = Field(min_length=1, max_length=300)
    scene_kind: SceneKind
    planet: _Id = "earth"
    actors: tuple[SceneActor, ...] = ()
    subject_actor: _Id | None = None
    target_actor: _Id | None = None
    kinematics: ClaimedKinematics = Field(default_factory=ClaimedKinematics)
    loads: ClaimedLoads = Field(default_factory=ClaimedLoads)
    assumptions: AssumptionTable = Field(default_factory=AssumptionTable)
    out_of_model_flags: tuple[OutOfModelFlag, ...] = ()
    source_note: str | None = Field(default=None, max_length=500)

    @model_validator(mode="before")
    @classmethod
    def _reject_planet_constants(cls, data: Any) -> Any:
        if isinstance(data, dict):
            sent = sorted(PLANET_CONSTANT_NAMES.intersection(data))
            if sent:
                raise ValueError(
                    f"planet constants do not belong in SceneInterviewDraft (got {', '.join(sent)}): "
                    "reference the planet by id; its constants are read from data/bodies"
                )
        return data

    @field_validator("title", "summary")
    @classmethod
    def _check_required_text(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)


def interview_questions_for_draft(
    draft: SceneInterviewDraft,
    *,
    planets: Iterable[str] = BODY_IDS,
) -> tuple[InterviewQuestion, ...]:
    """Return the ordered questions the agent should ask next for a partial `SceneInterviewDraft`.

    Covers the four core T-01 quantities (mass, speed, height, duration) plus horizontal distance
    and planet validity.
    """
    questions: list[InterviewQuestion] = []
    known_planets = set(planets)

    if draft.planet not in known_planets:
        questions.append(
            InterviewQuestion(
                field=InterviewField.PLANET,
                prompt_ko=f"어느 행성에서 일어나는 장면인가요? (지원: {', '.join(sorted(known_planets))})",
                unit=None,
                required=True,
                reason="행성 중력과 대기를 data/bodies에서 읽기 위해 유효한 행성 ID가 필요하다",
            )
        )

    actor_ids = {a.id for a in draft.actors}
    if not draft.actors or draft.subject_actor is None or draft.subject_actor not in actor_ids:
        questions.append(
            InterviewQuestion(
                field=InterviewField.MASS,
                prompt_ko="주체(사람·캐릭터·물체)의 질량(kg)은 얼마로 가정할까요?",
                unit=Unit.KG,
                required=True,
                reason="장면 주체의 질량(kg)과 출처 배지가 있어야 물리량으로 옮길 수 있다",
            )
        )

    if draft.scene_kind is SceneKind.THROW and (
        draft.target_actor is None or draft.target_actor not in actor_ids
    ):
        questions.append(
            InterviewQuestion(
                field=InterviewField.TARGET_ACTOR,
                prompt_ko="던지는 대상 물체(예: 자동차)의 질량(kg)은 얼마인가요?",
                unit=Unit.KG,
                required=True,
                reason="투척 대상의 질량(kg)이 있어야 투척 에너지와 충격량을 계산할 수 있다",
            )
        )

    kin = draft.kinematics
    if kin.speed is None and kin.impact_speed is None:
        questions.append(
            InterviewQuestion(
                field=InterviewField.IMPACT_SPEED if draft.scene_kind is SceneKind.IMPACT else InterviewField.SPEED,
                prompt_ko=(
                    "충돌 직전 속도(m/s)는 얼마인가요?"
                    if draft.scene_kind is SceneKind.IMPACT
                    else "초기 속도 또는 이동 속도(m/s)는 얼마인가요?"
                ),
                unit=Unit.M_PER_S,
                required=(
                    draft.scene_kind is SceneKind.IMPACT
                    or (kin.height is None and kin.horizontal_distance is None)
                ),
                reason="속도(m/s)가 있어야 운동에너지와 운동량을 직접 산정할 수 있다",
            )
        )

    if kin.height is None:
        questions.append(
            InterviewQuestion(
                field=InterviewField.HEIGHT,
                prompt_ko="높이 또는 수직 이동 거리(m)는 얼마인가요?",
                unit=Unit.M,
                required=(
                    draft.scene_kind is SceneKind.LIFT
                    or (draft.scene_kind is SceneKind.LEAP and kin.horizontal_distance is None and kin.speed is None)
                ),
                reason="높이(m)가 있어야 위치에너지 변화(m g h)를 계산할 수 있다",
            )
        )

    if draft.scene_kind in (SceneKind.THROW, SceneKind.LEAP) and kin.horizontal_distance is None:
        questions.append(
            InterviewQuestion(
                field=InterviewField.HORIZONTAL_DISTANCE,
                prompt_ko="수평 이동 거리(m)는 얼마인가요?",
                unit=Unit.M,
                required=(draft.scene_kind is SceneKind.THROW and kin.speed is None and kin.height is None),
                reason="수평 거리(m)는 투사체 도달 필요조건의 기준이다",
            )
        )

    if kin.duration is None and kin.stopping_time is None:
        questions.append(
            InterviewQuestion(
                field=InterviewField.DURATION,
                prompt_ko="동작·가속·비행에 걸리는 시간(s)은 얼마인가요?",
                unit=Unit.S,
                required=False,
                reason="시간(s)이 있어야 평균 출력(W)과 평균 힘(N)을 계산할 수 있다",
            )
        )

    return tuple(questions)


def finalize_interview_draft(
    draft: SceneInterviewDraft,
    *,
    planets: Iterable[str] = BODY_IDS,
) -> tuple[MangaSceneInput, SceneValidationReport]:
    """Convert a completed `SceneInterviewDraft` into a validated `(MangaSceneInput, SceneValidationReport)`.

    Raises `ValueError` if required interview fields are still missing or invalid.
    """
    missing = [q for q in interview_questions_for_draft(draft, planets=planets) if q.required]
    if missing:
        summary = "; ".join(f"{q.field.value}: {q.reason}" for q in missing)
        raise ValueError(f"interview draft is incomplete: {summary}")
    assert draft.subject_actor is not None  # guaranteed when required MASS question is absent
    scene = MangaSceneInput(
        id=draft.id,
        title=draft.title,
        planet=draft.planet,
        claim=SceneClaim(
            summary=draft.summary,
            scene_kind=draft.scene_kind,
            subject_actor=draft.subject_actor,
            target_actor=draft.target_actor,
            kinematics=draft.kinematics,
            loads=draft.loads,
        ),
        actors=draft.actors,
        assumptions=draft.assumptions,
        out_of_model_flags=draft.out_of_model_flags,
        source_note=draft.source_note,
    )
    report = validate_manga_scene(scene, planets=planets)
    if not report.ready_for_necessary_screen:
        errs = "; ".join(i.message for i in report.issues if i.severity == "error")
        raise ValueError(f"scene failed validation: {errs}")
    return scene, report
