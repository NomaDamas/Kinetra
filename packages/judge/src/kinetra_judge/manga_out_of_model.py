"""Out-of-model classification and non-verdict card copy for manga scenes (T-04).

    classify_manga_out_of_model(scene, screen=None) -> MangaOutOfModelReport

Classifies a `MangaSceneInput` (T-01) into three explicit model-scope tiers:
1. `MODEL_IN`: no out-of-model flags are declared — the scene can proceed through the L0
   necessary-condition screen (T-02) and rigid-body simulation (T-03) within Kinetra's stated
   model boundaries.
2. `PARTIAL`: only non-blocking out-of-model phenomena are present (e.g. non-rigid destruction,
   fluid-dominated visuals, original character likeness, or uncategorised secondary effects).
   The rigid-body trajectory / impulse sub-scene remains evaluable with explicit boundaries,
   while excluded phenomena are separated onto the card.
3. `OUT_OF_MODEL`: at least one blocking phenomenon is present (`energy_beam`, `ki_aura`,
   `transformation`, `teleportation`, `magic_or_superpower`), or an optional T-02
   `MangaNecessaryScreen` reported `MangaScreenDisposition.OUT_OF_MODEL`. Kinetra does not
   simulate or compute rigid-body necessary-condition bounds for these scenes and produces an
   explicit Korean informational card explaining what the model can and cannot evaluate.

Design rules:
- V1 (Honest verdict): every classification report and card carries `is_verdict = False` and
  `verdict = None`. Card copy is strictly informational and NEVER reads like a feasibility
  verdict: out-of-model scenes are never called "impossible" (불가능/불가/실패) or "verified"
  (검증됨/가능/성공/합격), and carry no probability or verdict status.
- V5 (Clean provenance): every `OutOfModelKind` reason catalog entry (`OUT_OF_MODEL_CATALOG`)
  explicitly separates Kinetra's rigid-body / necessary-condition scope from phenomena outside
  the model, without fabricating physical constants or unverified limits.
- Zero copyrighted IP: card copy always carries `NO_ORIGINAL_LIKENESS_LABEL` and never refers to
  original character likenesses or copyrighted footage.
"""

from __future__ import annotations

from collections.abc import Iterable
from enum import StrEnum
from typing import Annotated, Literal

from kinetra_core import BODY_IDS
from kinetra_core.conventions import ID_PATTERN
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .manga_necessary import (
    OUT_OF_MODEL_SCREEN_LABEL,
    MangaNecessaryScreen,
    MangaScreenDisposition,
)
from .manga_scene import (
    NO_ORIGINAL_LIKENESS_LABEL,
    OUT_OF_MODEL_NOTICE,
    PLANET_DATA_LABEL,
    MangaSceneInput,
    OutOfModelFlag,
    OutOfModelKind,
    validate_manga_scene,
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]

# --- Policy labels & static model-scope statements (Korean) ---

OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL = (
    "안내 카드: 이 카드는 모델 적용 범위 분류이며 물리 판정이 아닙니다"
)
CARD_STYLE_NON_VERDICT_NOTICE = (
    "모델 밖 분류는 '가능' 또는 '불가능' 판정이 아니라 Kinetra의 강체·필요조건 모델이 다루는 범위와 "
    "다루지 않는 범위를 구분해 알리는 안내 카드다"
)
OUT_OF_MODEL_NO_SIM_NOTICE = (
    "에너지 빔·기·변신·순간이동·초능력 등 차단 범주의 모델 밖 요소는 시뮬레이션하지 않으며, "
    "강체 필요조건 경고를 근거로 판정 결과를 만들지 않는다"
)
MODEL_CAPABILITIES_KO: tuple[str, ...] = (
    "강체(질량·관성·충돌·관절·마찰) 기반 운동 궤적과 충격량 계산",
    "행성별 균일 중력·지면 마찰(data/bodies)을 적용한 L0 에너지·출력·운동량·반력·단순화 평균 응력 필요조건 스크린",
    "자체 제작 마네킹과 강체 소품으로 재구성한 도약·투척·충돌·들어올리기 구간 시뮬레이션",
)
MODEL_EXCLUSIONS_KO: tuple[str, ...] = (
    "에너지 빔·기(오라)·변신·순간이동·마법·초능력 등 고전 강체 역학에 대응하는 물리 법칙이 없는 현상",
    "유한요소(FEM) 파쇄·균열 전파·소성 변형·열·연소·화학 반응 등 비강체 파괴와 다중물리",
    "고속 유체 유동(CFD)·충격파·복잡한 공기역학 효과",
    "원작 캐릭터의 외형·실루엣·상표·장면 화면 재현(자체 질량·크기 프록시만 사용)",
)

# Forbidden verdict-like tokens that must NEVER appear as claims in an out-of-model card's
# headline, badge_text, summary_ko, or guidance_ko.
FORBIDDEN_OUT_OF_MODEL_VERDICT_PHRASES: tuple[str, ...] = (
    "불가능",
    "불가 판정",
    "실현 불가",
    "검증됨",
    "검증 완료",
    "가능함",
    "실현 가능",
    "성공 확률",
    "p_success",
    "INFEASIBLE_NECESSARY_CONDITION",
    "FEASIBLE",
    "PASS",
    "FAIL",
)

BLOCKING_OUT_OF_MODEL_KINDS: frozenset[OutOfModelKind] = frozenset(
    {
        OutOfModelKind.ENERGY_BEAM,
        OutOfModelKind.KI_AURA,
        OutOfModelKind.TRANSFORMATION,
        OutOfModelKind.TELEPORTATION,
        OutOfModelKind.MAGIC_OR_SUPERPOWER,
    }
)

PARTIAL_OUT_OF_MODEL_KINDS: frozenset[OutOfModelKind] = frozenset(
    {
        OutOfModelKind.NON_RIGID_DESTRUCTION,
        OutOfModelKind.FLUID_DOMINATED,
        OutOfModelKind.ORIGINAL_CHARACTER_LIKENESS,
        OutOfModelKind.OTHER,
    }
)


def _non_blank(value: str, field_name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must not be blank")
    return stripped


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Enums & catalog models ---


class ModelScopeClass(StrEnum):
    """Three-tier model scope classification for a manga thought-experiment scene (T-04)."""

    MODEL_IN = "model_in"
    PARTIAL = "partial"
    OUT_OF_MODEL = "out_of_model"


class OutOfModelSeverity(StrEnum):
    """Whether a catalogued out-of-model phenomenon blocks rigid-body evaluation or narrows its scope."""

    BLOCKING = "blocking"
    PARTIAL = "partial"


class OutOfModelReasonSpec(_Strict):
    """Canonical catalog entry explaining why one `OutOfModelKind` lies outside Kinetra's model."""

    kind: OutOfModelKind
    severity: OutOfModelSeverity
    title_ko: str = Field(min_length=1, max_length=80)
    short_reason_ko: str = Field(min_length=1, max_length=240)
    why_out_of_model_ko: str = Field(min_length=1, max_length=400)
    what_model_cannot_do_ko: str = Field(min_length=1, max_length=400)
    rigid_body_alternative_ko: str = Field(min_length=1, max_length=400)

    @field_validator(
        "title_ko",
        "short_reason_ko",
        "why_out_of_model_ko",
        "what_model_cannot_do_ko",
        "rigid_body_alternative_ko",
    )
    @classmethod
    def _check_text(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)


OUT_OF_MODEL_CATALOG: dict[OutOfModelKind, OutOfModelReasonSpec] = {
    OutOfModelKind.ENERGY_BEAM: OutOfModelReasonSpec(
        kind=OutOfModelKind.ENERGY_BEAM,
        severity=OutOfModelSeverity.BLOCKING,
        title_ko="에너지 빔·광선 방출",
        short_reason_ko="에너지 빔·플라즈마 광선은 강체 역학으로 모델링할 수 없는 현상이다",
        why_out_of_model_ko=(
            "Kinetra는 질량을 가진 강체의 운동·충돌·관절과 L0 역학 필요조건만 다루며, "
            "가상 에너지 빔의 생성·전파·에너지 전달 방정식을 포함하지 않는다"
        ),
        what_model_cannot_do_ko="에너지 빔의 출력·집속·관통·반동 효과를 시뮬레이션하거나 성립 여부를 판단하지 않는다",
        rigid_body_alternative_ko=(
            "질량과 속도가 정해진 물리 투사체나 반동 충격량 구간으로 따로 치환하면 해당 강체 구간만 별도 검토할 수 있다"
        ),
    ),
    OutOfModelKind.KI_AURA: OutOfModelReasonSpec(
        kind=OutOfModelKind.KI_AURA,
        severity=OutOfModelSeverity.BLOCKING,
        title_ko="기(氣)·오라·가상 에너지장",
        short_reason_ko="기·오라는 측정 가능한 물리량과 지배 방정식이 정의되지 않은 모델 밖 요소다",
        why_out_of_model_ko=(
            "기·오라에 의한 부양·강화·충격파는 질량·힘·접촉 조건으로 닫히는 고전 강체 모델의 범위 밖에 있다"
        ),
        what_model_cannot_do_ko="기·오라의 세기나 신체 강화 효과를 계산하거나 장면의 성립 여부를 평가하지 않는다",
        rigid_body_alternative_ko=(
            "오라 설정을 제외하고 질량·초기 속도·높이·시간만으로 정의한 순수 강체 동작만 별도 입력으로 분리할 수 있다"
        ),
    ),
    OutOfModelKind.TRANSFORMATION: OutOfModelReasonSpec(
        kind=OutOfModelKind.TRANSFORMATION,
        severity=OutOfModelSeverity.BLOCKING,
        title_ko="신체 변신·질량·형상 급변",
        short_reason_ko="질량·체적·구조가 비물리적으로 변하는 변신 과정은 강체 모델 밖이다",
        why_out_of_model_ko=(
            "강체 시뮬레이션은 고정된 질량과 관성 텐서, 보존 법칙을 전제하므로 변신 중의 질량 생성·형상 변환을 다루지 않는다"
        ),
        what_model_cannot_do_ko="변신 과정 자체의 에너지 수지·구조 변화나 그 성립 여부를 평가하지 않는다",
        rigid_body_alternative_ko=(
            "변신 전 또는 변신 후의 고정 질량·크기 상태를 하나의 강체 입력으로 별도 구성하면 그 상태의 운동만 검토할 수 있다"
        ),
    ),
    OutOfModelKind.TELEPORTATION: OutOfModelReasonSpec(
        kind=OutOfModelKind.TELEPORTATION,
        severity=OutOfModelSeverity.BLOCKING,
        title_ko="순간이동·공간 도약",
        short_reason_ko="연속된 궤적과 가속 구간이 없는 순간이동은 강체 운동 방정식 범위 밖이다",
        why_out_of_model_ko=(
            "Kinetra의 필요조건 계산과 강체 시뮬레이션은 시간에 따른 연속 위치·속도·운동량 변화를 전제한다"
        ),
        what_model_cannot_do_ko="순간이동의 에너지 요구량이나 성립 여부를 추정하거나 시뮬레이션하지 않는다",
        rigid_body_alternative_ko=(
            "순간이동 전후의 착지 충격이나 자유 낙하처럼 연속 궤적이 있는 구간만 분리해 별도 입력으로 검토할 수 있다"
        ),
    ),
    OutOfModelKind.MAGIC_OR_SUPERPOWER: OutOfModelReasonSpec(
        kind=OutOfModelKind.MAGIC_OR_SUPERPOWER,
        severity=OutOfModelSeverity.BLOCKING,
        title_ko="마법·초능력·비고전 물리 효과",
        short_reason_ko="중력 조작·염력·시간 정지 등 마법과 초능력은 고전 강체 모델 범위 밖이다",
        why_out_of_model_ko=(
            "외부 접촉이나 알려진 구동원 없이 힘·중력·시간을 바꾸는 설정은 Kinetra가 구현한 강체 역학 모델에 포함되지 않는다"
        ),
        what_model_cannot_do_ko="마법·초능력 작용 자체를 시뮬레이션하거나 실현 여부를 평가하지 않는다",
        rigid_body_alternative_ko=(
            "초능력 작용을 제외한 뒤 남는 투사체 비행·충돌·낙하 등 일반 강체 운동 구간만 따로 떼어 검토할 수 있다"
        ),
    ),
    OutOfModelKind.NON_RIGID_DESTRUCTION: OutOfModelReasonSpec(
        kind=OutOfModelKind.NON_RIGID_DESTRUCTION,
        severity=OutOfModelSeverity.PARTIAL,
        title_ko="비강체 파괴·균열·소성 변형",
        short_reason_ko="지반 분쇄·벽 관통·파편 비산·소성 변형은 FEM 모델이 없어 범위 밖으로 분리한다",
        why_out_of_model_ko=(
            "Kinetra는 강체 접촉과 단순화 평균 응력(F/A) L0 비교만 제공하며, 연속체 균열 전파·소성 변형·크레이터 형성은 모델링하지 않는다"
        ),
        what_model_cannot_do_ko="파괴 형상·균열 크기·재료 내부 응력 분포를 정밀 계산하지 않는다",
        rigid_body_alternative_ko=(
            "파괴 연출을 제외한 충돌 전후의 운동량·에너지·강체 궤적과 L0 평균 응력 하한만 분리해 검토한다"
        ),
    ),
    OutOfModelKind.FLUID_DOMINATED: OutOfModelReasonSpec(
        kind=OutOfModelKind.FLUID_DOMINATED,
        severity=OutOfModelSeverity.PARTIAL,
        title_ko="유체 지배 현상·충격파·복잡 공력",
        short_reason_ko="충격파·폭풍·복잡한 유동(CFD)은 강체 모델이 보지 않는 영역이다",
        why_out_of_model_ko=(
            "강체 모델은 균일 중력과 단순 집중 항력만 다루며, 압축성 유동·충격파·난류·물보라 유동은 풀지 않는다"
        ),
        what_model_cannot_do_ko="공기 충격파 전파·유체 절단·난류 양력 같은 CFD 현상을 재현하지 않는다",
        rigid_body_alternative_ko=(
            "유체 효과를 제외한 강체 본체의 투사·도약·충돌 궤적과 진공 기준 L0 하한만 분리해 검토한다"
        ),
    ),
    OutOfModelKind.ORIGINAL_CHARACTER_LIKENESS: OutOfModelReasonSpec(
        kind=OutOfModelKind.ORIGINAL_CHARACTER_LIKENESS,
        severity=OutOfModelSeverity.PARTIAL,
        title_ko="원작 캐릭터 외형·장면 화면",
        short_reason_ko="원작 캐릭터의 외형·실루엣·화면 연출은 정책과 모델 범위 밖이다",
        why_out_of_model_ko=(
            "Kinetra는 저작권 보호 대상인 원작 외형과 연출을 사용하지 않고 질량·크기 기반의 자체 마네킹과 강체 프록시만 사용한다"
        ),
        what_model_cannot_do_ko="원작 캐릭터의 외형·의상·연출 화면을 그대로 재현하지 않는다",
        rigid_body_alternative_ko=(
            "원작 외형 대신 질량과 대표 치수만 옮긴 자체 강체 마네킹으로 물리 구간을 검토한다"
        ),
    ),
    OutOfModelKind.OTHER: OutOfModelReasonSpec(
        kind=OutOfModelKind.OTHER,
        severity=OutOfModelSeverity.PARTIAL,
        title_ko="기타 모델 밖 요소",
        short_reason_ko="강체·필요조건 모델에 포함되지 않은 추가 가정이나 현상이 표시됐다",
        why_out_of_model_ko=(
            "사용자가 표시한 해당 요소는 현재 Kinetra의 강체 시뮬레이션과 L0 필요조건 식에 직접 반영되지 않는다"
        ),
        what_model_cannot_do_ko="표시된 모델 밖 요소의 물리 효과를 시뮬레이션 결과에 반영하지 않는다",
        rigid_body_alternative_ko=(
            "표시된 요소를 제외한 나머지 강체 운동학·에너지·충격량 구간만 명시적 경계 안에서 검토한다"
        ),
    ),
}


def list_out_of_model_reasons() -> tuple[OutOfModelReasonSpec, ...]:
    """Return every catalogued out-of-model reason specification in canonical enum order."""
    return tuple(OUT_OF_MODEL_CATALOG[kind] for kind in OutOfModelKind)


def get_out_of_model_reason(kind: OutOfModelKind) -> OutOfModelReasonSpec:
    """Look up the catalog entry for one `OutOfModelKind`."""
    return OUT_OF_MODEL_CATALOG[kind]


# --- Classification & Card Models ---


class ClassifiedFlag(_Strict):
    """One scene `OutOfModelFlag` enriched with its catalogued severity and Korean explanation."""

    kind: OutOfModelKind
    severity: OutOfModelSeverity
    element: str = Field(min_length=1, max_length=120)
    scene_reason: str = Field(min_length=1, max_length=500)
    catalog_title_ko: str = Field(min_length=1, max_length=80)
    why_out_of_model_ko: str = Field(min_length=1, max_length=400)
    rigid_body_alternative_ko: str = Field(min_length=1, max_length=400)


class OutOfModelCard(_Strict):
    """Non-verdict Korean informational card explaining model scope for a manga scene (T-04).

    Invariant (V1):
    - `card_kind` is `"model_scope_notice"` (never a verdict card).
    - `is_verdict` is always `False` and `verdict` is always `None`.
    - `tone` is `"neutral_info"` (never red/green pass/fail verdict styling).
    - For `OUT_OF_MODEL`, headline/badge/summary/guidance NEVER contain verdict-like phrases
      such as "불가능", "검증됨", "가능함", "p_success", etc.
    """

    card_kind: Literal["model_scope_notice"] = "model_scope_notice"
    tone: Literal["neutral_info"] = "neutral_info"
    scope: ModelScopeClass
    is_verdict: Literal[False] = False
    verdict: None = None
    badge_text: str = Field(min_length=1, max_length=60)
    headline_ko: str = Field(min_length=1, max_length=160)
    summary_ko: str = Field(min_length=1, max_length=500)
    non_verdict_notice_ko: str = Field(min_length=1, max_length=300)
    reason_lines_ko: tuple[str, ...]
    what_model_evaluates_ko: tuple[str, ...]
    what_model_does_not_evaluate_ko: tuple[str, ...]
    guidance_ko: tuple[str, ...]

    @field_validator("badge_text", "headline_ko", "summary_ko", "non_verdict_notice_ko")
    @classmethod
    def _check_non_blank(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)

    @model_validator(mode="after")
    def _check_no_verdict_language_on_out_of_model(self) -> "OutOfModelCard":
        if self.scope is ModelScopeClass.OUT_OF_MODEL:
            checked_texts = (
                self.badge_text,
                self.headline_ko,
                self.summary_ko,
                *self.guidance_ko,
            )
            for text in checked_texts:
                for forbidden in FORBIDDEN_OUT_OF_MODEL_VERDICT_PHRASES:
                    if forbidden in text:
                        raise ValueError(
                            f"out-of-model card copy must not read like a verdict: found {forbidden!r} in {text!r}"
                        )
        return self


class MangaOutOfModelReport(_Strict):
    """Complete T-04 model-scope classification and card copy for a `MangaSceneInput`.

    `is_verdict` is always `False` and `verdict` is always `None` (V1).
    """

    scene_id: _Id
    planet: _Id
    scope: ModelScopeClass
    is_verdict: Literal[False] = False
    verdict: None = None
    can_run_necessary_screen: bool
    can_run_rigid_body_sim: bool
    blocking_flags: tuple[ClassifiedFlag, ...]
    partial_flags: tuple[ClassifiedFlag, ...]
    excluded_kinds: tuple[OutOfModelKind, ...]
    card: OutOfModelCard
    labels: tuple[str, ...]


# --- Classifier implementation ---


def _classify_flag(flag: OutOfModelFlag) -> ClassifiedFlag:
    spec = OUT_OF_MODEL_CATALOG[flag.kind]
    return ClassifiedFlag(
        kind=flag.kind,
        severity=spec.severity,
        element=flag.element,
        scene_reason=flag.reason,
        catalog_title_ko=spec.title_ko,
        why_out_of_model_ko=spec.why_out_of_model_ko,
        rigid_body_alternative_ko=spec.rigid_body_alternative_ko,
    )


def _unique_ordered(items: Iterable[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _build_card(
    scene: MangaSceneInput,
    scope: ModelScopeClass,
    *,
    blocking_flags: tuple[ClassifiedFlag, ...],
    partial_flags: tuple[ClassifiedFlag, ...],
    input_ready: bool,
    screen_forced_oom: bool,
) -> OutOfModelCard:
    all_flags = blocking_flags + partial_flags

    if scope is ModelScopeClass.MODEL_IN:
        guidance: list[str] = [
            "강체 역학 범위로 분류됐으므로 L0 필요조건 스크린(T-02)과 강체 시뮬레이션(T-03) 단계로 이어서 검토한다",
            "이 분류는 입력 범위 확인일 뿐이며, 실제 평가 결과는 시뮬레이션과 몬테카를로 실행 뒤에 별도 표시한다",
        ]
        if not input_ready:
            guidance.append(
                "장면 입력에 빠진 필수 물리량 또는 행성 오류가 있어 필요조건 스크린 전에 입력 보완이 필요하다"
            )
        return OutOfModelCard(
            scope=scope,
            badge_text="모델 범위 안 · 안내",
            headline_ko=f"'{scene.title}'은 Kinetra 강체·필요조건 모델 범위 안으로 분류됐다",
            summary_ko=(
                "표시된 모델 밖 현상이 없어 행성 데이터(data/bodies) 기반 L0 필요조건 스크린과 "
                "강체 시뮬레이션 대상으로 넘길 수 있다. 이 카드는 범위 분류 안내이며 물리 판정이 아니다."
            ),
            non_verdict_notice_ko=OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
            reason_lines_ko=(),
            what_model_evaluates_ko=MODEL_CAPABILITIES_KO,
            what_model_does_not_evaluate_ko=MODEL_EXCLUSIONS_KO,
            guidance_ko=tuple(guidance),
        )

    if scope is ModelScopeClass.PARTIAL:
        reason_lines = tuple(
            f"[{f.catalog_title_ko}] {f.element}: {f.why_out_of_model_ko} (장면 메모: {f.scene_reason})"
            for f in partial_flags
        )
        exclusions = _unique_ordered(
            [*(OUT_OF_MODEL_CATALOG[f.kind].what_model_cannot_do_ko for f in partial_flags), *MODEL_EXCLUSIONS_KO]
        )
        guidance_items = list(
            _unique_ordered(f.rigid_body_alternative_ko for f in partial_flags)
        )
        if not input_ready:
            guidance_items.append(
                "강체 구간을 검토하려면 장면 입력에서 빠진 필수 물리량이나 행성 설정을 먼저 채워야 한다"
            )
        else:
            guidance_items.append(
                "제외된 비강체·연출 요소를 분리한 상태에서 강체 운동 구간만 L0 스크린과 시뮬레이션으로 검토한다"
            )
        return OutOfModelCard(
            scope=scope,
            badge_text="부분 모델 적용 · 범위 안내",
            headline_ko=f"'{scene.title}'은 일부 요소가 모델 밖이어서 강체 구간만 제한적으로 다룬다",
            summary_ko=(
                "장면에 포함된 비강체 파괴·유체 효과·원작 외형 등은 Kinetra 모델에서 제외하고, "
                "질량·속도·궤적으로 표현되는 강체 구간만 L0 필요조건 스크린과 강체 시뮬레이션 대상으로 분리한다. "
                "이 카드는 범위 안내이며 물리 판정이 아니다."
            ),
            non_verdict_notice_ko=OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
            reason_lines_ko=reason_lines,
            what_model_evaluates_ko=MODEL_CAPABILITIES_KO,
            what_model_does_not_evaluate_ko=exclusions,
            guidance_ko=tuple(guidance_items),
        )

    # scope is ModelScopeClass.OUT_OF_MODEL
    if all_flags:
        reason_lines = tuple(
            f"[{f.catalog_title_ko}] {f.element}: {f.why_out_of_model_ko} (장면 메모: {f.scene_reason})"
            for f in all_flags
        )
        exclusions = _unique_ordered(
            [*(OUT_OF_MODEL_CATALOG[f.kind].what_model_cannot_do_ko for f in all_flags), *MODEL_EXCLUSIONS_KO]
        )
        guidance_items = list(_unique_ordered(f.rigid_body_alternative_ko for f in blocking_flags or all_flags))
    elif screen_forced_oom:
        reason_lines = (
            "[모델 밖 스크린 결과] L0 필요조건 스크린이 이 장면을 모델 밖(OUT_OF_MODEL)으로 분류했다",
        )
        exclusions = MODEL_EXCLUSIONS_KO
        guidance_items = [
            "모델 밖 현상을 제외한 순수 강체 운동 구간(투사·도약·충돌 등)이 있다면 별도 장면 입력으로 분리해 검토한다"
        ]
    else:
        reason_lines = ()
        exclusions = MODEL_EXCLUSIONS_KO
        guidance_items = []

    guidance_items.append(
        "모델 밖 분류는 장면의 성립 여부를 판단하지 않으며, Kinetra 강체 모델이 다룰 수 없는 영역임을 알리는 안내다"
    )

    kind_names = ", ".join(_unique_ordered(f.catalog_title_ko for f in blocking_flags)) if blocking_flags else "모델 밖 현상"
    return OutOfModelCard(
        scope=scope,
        badge_text="모델 밖 · 평가 범위 외",
        headline_ko=f"'{scene.title}'은 현재 Kinetra 물리 모델 범위 밖에 있다",
        summary_ko=(
            f"이 장면에는 {kind_names} 요소가 포함돼 있어 Kinetra의 강체 시뮬레이션과 L0 필요조건 모델로 "
            "다루지 않는다. 이 안내는 모델 한계 설명일 뿐이며 어떤 물리 판정도 내리지 않는다."
        ),
        non_verdict_notice_ko=OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
        reason_lines_ko=reason_lines,
        what_model_evaluates_ko=MODEL_CAPABILITIES_KO,
        what_model_does_not_evaluate_ko=exclusions,
        guidance_ko=tuple(guidance_items),
    )


def classify_manga_out_of_model(
    scene: MangaSceneInput,
    screen: MangaNecessaryScreen | None = None,
    *,
    planets: Iterable[str] = BODY_IDS,
) -> MangaOutOfModelReport:
    """Classify a `MangaSceneInput` into `model_in`, `partial`, or `out_of_model` with Korean card copy.

    Parameters
    ----------
    scene:
        Validated T-01 manga scene input.
    screen:
        Optional T-02 `MangaNecessaryScreen` for the same `scene.id`. If supplied and its
        `disposition` is `MangaScreenDisposition.OUT_OF_MODEL`, the classification is guaranteed to
        remain `ModelScopeClass.OUT_OF_MODEL`.
    planets:
        Allowed planet IDs forwarded to `validate_manga_scene` (defaults to `BODY_IDS`).
    """
    if screen is not None and screen.scene_id != scene.id:
        raise ValueError(
            f"screen.scene_id ({screen.scene_id!r}) does not match scene.id ({scene.id!r})"
        )

    validation = validate_manga_scene(scene, planets=planets)

    blocking: list[ClassifiedFlag] = []
    partial: list[ClassifiedFlag] = []
    excluded_kinds: list[OutOfModelKind] = []
    seen_kinds: set[OutOfModelKind] = set()

    for flag in scene.out_of_model_flags:
        classified = _classify_flag(flag)
        if classified.severity is OutOfModelSeverity.BLOCKING:
            blocking.append(classified)
        else:
            partial.append(classified)
        if flag.kind not in seen_kinds:
            seen_kinds.add(flag.kind)
            excluded_kinds.append(flag.kind)

    blocking_tuple = tuple(blocking)
    partial_tuple = tuple(partial)
    screen_forced_oom = screen is not None and screen.disposition is MangaScreenDisposition.OUT_OF_MODEL

    if blocking_tuple or screen_forced_oom:
        scope = ModelScopeClass.OUT_OF_MODEL
    elif partial_tuple:
        scope = ModelScopeClass.PARTIAL
    else:
        scope = ModelScopeClass.MODEL_IN

    input_ready = validation.ready_for_necessary_screen
    if scope is ModelScopeClass.OUT_OF_MODEL:
        can_run_screen = False
        can_run_sim = False
    else:
        can_run_screen = input_ready
        can_run_sim = validation.simulatable_rigid_body

    card = _build_card(
        scene,
        scope,
        blocking_flags=blocking_tuple,
        partial_flags=partial_tuple,
        input_ready=input_ready,
        screen_forced_oom=screen_forced_oom,
    )

    labels: list[str] = [
        OUT_OF_MODEL_CARD_NOT_VERDICT_LABEL,
        CARD_STYLE_NON_VERDICT_NOTICE,
        PLANET_DATA_LABEL,
        NO_ORIGINAL_LIKENESS_LABEL,
    ]
    if scope is not ModelScopeClass.MODEL_IN:
        labels.append(OUT_OF_MODEL_NOTICE)
    if scope is ModelScopeClass.OUT_OF_MODEL:
        labels.append(OUT_OF_MODEL_SCREEN_LABEL)
        labels.append(OUT_OF_MODEL_NO_SIM_NOTICE)

    return MangaOutOfModelReport(
        scene_id=scene.id,
        planet=scene.planet,
        scope=scope,
        can_run_necessary_screen=can_run_screen,
        can_run_rigid_body_sim=can_run_sim,
        blocking_flags=blocking_tuple,
        partial_flags=partial_tuple,
        excluded_kinds=tuple(excluded_kinds),
        card=card,
        labels=tuple(labels),
    )
