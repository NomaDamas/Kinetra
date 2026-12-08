"""J-01d: Verdict asymmetry and out-of-model boundary classifier.

    classify_verdict_asymmetry(...) -> VerdictAsymmetry
    assess_project_verdict(project, goal, ...) -> VerdictAsymmetry
    make_agent_judge(goal, ...) -> Judge   # connects to `kinetra_engine.agent.RunTools(..., judge=...)`

Distinguishes the four asymmetric verdict/non-verdict categories of Kinetra (`docs/plan/studio-plan.md` 4.5,
`packages/ui/src/EvidenceLevel.tsx`, Issue #165):

1. `FEASIBLE_FOUND` (L2, strong constructive evidence):
   At least one Monte Carlo sample (`n_samples >= 2`, `RunKind.VERDICT_SAMPLE`) met the goal inside the
   stated model and assumption distribution, yielding `p_success > 0` with its 95% Wilson CI and `PlatformTag`.
   Proves feasibility exists within the simulated model under those assumptions; never proves reality or
   universal success (`p_success = 1` is still bounded by sample size and model approximations).

2. `INFEASIBLE_NECESSARY_CONDITION` (L2, strong deductive impossibility proof):
   Strictly reserved for a **certified deductive proof** (`CertifiedNecessaryProof`) whose assumptions cover
   the full simulation physics (no unmodelled contact compliance, step discretization, or external energy
   gaps). Per the 2026-11-12 founder decision (J-01b, `docs/architecture/necessary-screen.md`), the current
   heuristic/ideal continuous-physics `NecessaryScreen` (`necessary.py`) produces **L0 analytical warnings
   only** (`verdict=None`) and is NEVER promoted to `INFEASIBLE_NECESSARY_CONDITION` and NEVER used to skip
   Monte Carlo simulation.

3. `NOT_FOUND_IN_BUDGET` (L2, **weak evidence** — `is_weak_evidence = True`):
   No Monte Carlo sample met the goal within the allocated sample/search budget (`n_met == 0`). Because
   failing to find a feasible sample in finite budget does NOT prove impossibility (asymmetry between
   existential witness and universal non-existence), this is explicitly labelled as weak evidence (`약한 증거`)
   and is NEVER called "불가능" / "실현 불가".

4. `OUT_OF_MODEL` (evidence level `none`, **non-verdict** — `is_verdict = False`, `verdict = None`):
   A phenomenon or boundary condition lies outside Kinetra's rigid-body / lumped-drag / flat-surface physics
   model (e.g., CFD / turbulence / shockwaves, combustion / chemical reaction, FEM fracture / plastic
   deformation, thermal / heat transfer, non-classical phenomena, or an unsupported planet / unmodelled
   boundary). Carries the mandatory Korean non-verdict notice (`"모델 밖: 판정할 수 없습니다"`), explains
   what the model covers vs excludes, and NEVER carries `p_success`, a Wilson CI, or pass/fail wording.

Design invariants (V1, V5, G-02c):
- No gravity or liquid-density numeric literals exist anywhere in this module; all planet data come from
  `kinetra_core.load_body` / `BODY_IDS`.
- Every `OUT_OF_MODEL` result has `is_verdict = False`, `verdict = None`, `p_success = None`,
  `ci_low = None`, `ci_high = None`, and `evidence_level = EvidenceLevelCode.NONE_OUT_OF_MODEL`.
- `NecessaryScreen` warnings are always preserved as `l0_warnings` (`evidence_level` stays L2 from Monte
  Carlo or L0/none as appropriate) and can NEVER elevate to `INFEASIBLE_NECESSARY_CONDITION` or suppress
  running Monte Carlo simulation.
- `make_agent_judge(...)` adapts this classifier to the `kinetra_engine.agent.run_tools.Judge` callable
  contract (`Callable[[VerdictRequest], Mapping[str, Any]]`) so `RunTools(hub, project_id, judge=...)`
  returns a frozen JSON payload carrying the full asymmetric verdict classification without mutating the
  project document (C7).
"""

from __future__ import annotations

from collections.abc import Callable, Iterable, Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from kinetra_core import BODY_IDS, PlatformTag, Project, load_body
from kinetra_engine.agent.run_tools import Judge, VerdictRequest
from kinetra_engine.compiler import CompileError
from kinetra_engine.parts import PartCache
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .goal import Goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    Verdict,
    run_verdict,
)
from .necessary import (
    SCREEN_LABEL,
    CheckStatus,
    NecessaryCheck,
    NecessaryScreen,
    necessary_screen,
)

# --- Canonical Korean labels & model-boundary statements (aligned with EvidenceLevel.tsx & studio-plan.md) ---

MIN_MONTE_CARLO_SAMPLES: int = 2
"""Hard V1 lower bound: a single preview run (`n = 1`) is never a Monte Carlo verdict."""

ASYMMETRY_PRINCIPLE_LABEL = (
    "판정 비대칭(V1): 성공 사례 1건의 발견(FEASIBLE_FOUND)은 모델 안에서의 존재 증거지만, "
    "예산 안에서 찾지 못함(NOT_FOUND_IN_BUDGET)은 불가능의 증명이 아닌 약한 증거다"
)
"""Core V1 asymmetry disclosure attached to every classification."""

L0_NO_PROMOTION_LABEL = (
    "L0 필요조건 스크린(J-01b)은 명시적 이상 연속물리 모델의 해석 경고만 제공하며 "
    "L2 INFEASIBLE_NECESSARY_CONDITION으로 승격하거나 실제 시뮬레이션을 생략하는 근거로 쓰지 않는다"
)
"""2026-11-12 founder rule: J-01b screen stays L0 warning, never promotes to L2 infeasibility."""

FEASIBLE_FOUND_LABEL_KO = "실현 사례 발견 (FEASIBLE_FOUND)"
FEASIBLE_FOUND_EXPLANATION_KO = (
    "몬테카를로 표본에서 목표 조건을 만족한 실행이 발견됐다. "
    "표시된 p_success와 95% Wilson 신뢰구간은 가정표 분포와 현재 모델 안에서의 성공 비율이며, "
    "실물 검증이나 모델 밖 현상까지 보장하지 않는다"
)

INFEASIBLE_PROOF_LABEL_KO = "필요조건 위반 증명 (INFEASIBLE_NECESSARY_CONDITION)"
INFEASIBLE_PROOF_EXPLANATION_KO = (
    "시뮬레이션 모델 전체를 덮는 검증된 연역 필요조건 증명에 의해 목표 조건이 성립할 수 없음이 확인됐다. "
    "증명의 전제와 모델 경계 밖의 현상은 이 결론에 포함되지 않는다"
)

NOT_FOUND_WEAK_LABEL_KO = "예산 내 미발견 · 약한 증거 (NOT_FOUND_IN_BUDGET)"
NOT_FOUND_WEAK_EXPLANATION_KO = (
    "주어진 표본·탐색 예산 안에서는 성공 표본을 찾지 못했다. "
    "이는 약한 증거이며, 다른 제어·파라미터·예산에서 될 수 있는 가능성을 배제하지 않으므로 "
    "불가능의 증명이 아니다"
)

OUT_OF_MODEL_LABEL_KO = "모델 밖: 판정할 수 없습니다"
"""Mandatory out-of-model phrase (`packages/ui/src/EvidenceLevel.tsx`, `verdict_protocol.py`)."""

OUT_OF_MODEL_NON_VERDICT_LABEL = (
    "모델 밖 안내(판정 아님): 모델이 다루지 않는 물리 영역이나 경계 밖 입력이므로 "
    "가능·불가능 판정이나 성공 확률을 내지 않는다"
)

UNDETERMINED_VERDICT_LABEL_KO = "판단 불가 · 약한 증거 (모든 표본 미결정)"
UNDETERMINED_VERDICT_EXPLANATION_KO = (
    "실행된 표본에서 목표 조건의 성공·실패가 결정되지 않아(판단 불가) p_success와 신뢰구간을 계산할 수 없다. "
    "이는 약한 증거이며 불가능의 증명이 아니다"
)

DEFAULT_MODEL_CAPABILITIES_KO: tuple[str, ...] = (
    "강체 다물체 역학(질량·관성·관절·강체 접촉·마찰·파단 임계값·의도한 분리)",
    "행성별 균일 중력·표면 대기 밀도·지면 마찰 분포(data/bodies)와 집중 항력 근사",
    "모터 토크-속도 곡선, 배터리 에너지, 추력기·추진제 소모, 제어 스케줄 기반 몬테카를로 시뮬레이션",
)
"""What Kinetra's S1 judge model explicitly covers."""

DEFAULT_MODEL_EXCLUSIONS_KO: tuple[str, ...] = (
    "완전한 CFD(난류·충격파·조파 저항·프로펠러 유동·공동)",
    "연소·화약 점화·화학 반응·추진제 내부 열유체",
    "유한요소(FEM) 균열 전파·소성 변형·연속체 파쇄",
    "열전달·온도 의존 물성·복사 냉각·전기 회로 과열",
    "고전 강체 역학에 대응하지 않는 비물리·초자연 효과",
)
"""Canonical '이 모델이 보지 않는 것' list (`docs/plan/studio-plan.md` 4.5)."""

FORBIDDEN_OUT_OF_MODEL_PHRASES: tuple[str, ...] = (
    "FEASIBLE_FOUND",
    "INFEASIBLE_NECESSARY_CONDITION",
    "NOT_FOUND_IN_BUDGET",
    "불가능",
    "실현 불가",
    "가능함",
    "실현 가능",
    "검증됨",
    "p_success",
    "합격",
    "불합격",
)
"""Phrases that must NEVER appear in an `OUT_OF_MODEL` classification's headline or summary."""

FORBIDDEN_WEAK_PROOF_PHRASES: tuple[str, ...] = (
    "불가능 증명",
    "불가능함이 증명",
    "절대 불가",
    "실현 불가능 확정",
)
"""Phrases that must NEVER appear in `NOT_FOUND_IN_BUDGET` copy (weak evidence != proof of impossibility)."""


def _non_blank(value: str, field_name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must not be blank")
    return stripped


def _dedupe(items: Iterable[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --- Enums ----------------------------------------------------------------------------------------------------


class VerdictCategory(StrEnum):
    """Four asymmetric verdict / non-verdict outcomes of J-01d (`studio-plan.md` 4.5)."""

    FEASIBLE_FOUND = "FEASIBLE_FOUND"
    INFEASIBLE_NECESSARY_CONDITION = "INFEASIBLE_NECESSARY_CONDITION"
    NOT_FOUND_IN_BUDGET = "NOT_FOUND_IN_BUDGET"
    OUT_OF_MODEL = "OUT_OF_MODEL"


class EvidenceStrength(StrEnum):
    """Epistemic strength separating constructive witness, deductive proof, weak search exhaustion, and non-verdict."""

    CONSTRUCTIVE_WITNESS = "constructive_witness"
    """Existential witness found in Monte Carlo simulation (`FEASIBLE_FOUND`)."""

    DEDUCTIVE_PROOF = "deductive_proof"
    """Certified necessary-condition impossibility proof covering the simulation model (`INFEASIBLE_NECESSARY_CONDITION`)."""

    WEAK_BUDGET_EXHAUSTED = "weak_budget_exhausted"
    """No witness found within finite budget or all samples undetermined (`NOT_FOUND_IN_BUDGET`); never proves impossibility."""

    NON_VERDICT_OUT_OF_MODEL = "non_verdict_out_of_model"
    """Outside Kinetra's physical model (`OUT_OF_MODEL`); neither feasible nor infeasible."""


class EvidenceLevelCode(StrEnum):
    """Aligned with `packages/ui/src/EvidenceLevel.tsx` (`L0` / `L2` / `none_out_of_model`)."""

    L0 = "L0"
    L2 = "L2"
    NONE_OUT_OF_MODEL = "none_out_of_model"


class OutOfModelCategory(StrEnum):
    """Structured boundary categories where Kinetra refuses to issue a physical feasibility verdict."""

    CFD_AERODYNAMICS = "cfd_aerodynamics"
    COMBUSTION_CHEMISTRY = "combustion_chemistry"
    FEM_CONTINUUM_FRACTURE = "fem_continuum_fracture"
    THERMAL_MULTIPHYSICS = "thermal_multiphysics"
    NON_CLASSICAL_EFFECT = "non_classical_effect"
    UNSUPPORTED_PLANET = "unsupported_planet"
    UNMODELLED_PHYSICS = "unmodelled_physics"
    CUSTOM_BOUNDARY = "custom_boundary"


# --- Supporting models ----------------------------------------------------------------------------------------


class OutOfModelReasonSpec(_Strict):
    """Catalog metadata for one `OutOfModelCategory`."""

    category: OutOfModelCategory
    title_ko: str = Field(min_length=1, max_length=120)
    explanation_ko: str = Field(min_length=1, max_length=400)
    guidance_ko: str = Field(min_length=1, max_length=400)


OUT_OF_MODEL_REASON_CATALOG: dict[OutOfModelCategory, OutOfModelReasonSpec] = {
    OutOfModelCategory.CFD_AERODYNAMICS: OutOfModelReasonSpec(
        category=OutOfModelCategory.CFD_AERODYNAMICS,
        title_ko="완전 CFD·복잡 유체역학",
        explanation_ko="난류·충격파·조파 저항·프로펠러 유동·공동(cavitation) 같은 완전 유체역학(CFD)은 Kinetra의 집중 항력 근사 모델 밖에 있다",
        guidance_ko="집중 항력·부력 근사로 표현되는 강체 구간으로 문제를 줄이거나 오프라인 유체 연구로 분리해 검토한다",
    ),
    OutOfModelCategory.COMBUSTION_CHEMISTRY: OutOfModelReasonSpec(
        category=OutOfModelCategory.COMBUSTION_CHEMISTRY,
        title_ko="연소·화약 점화·화학 반응",
        explanation_ko="연소실 반응·화약 점화·화학 에너지 방출 과정은 모델에 포함되지 않으며, Kinetra는 선언된 추력 곡선과 분리 충격량만 다룬다",
        guidance_ko="연소 과정을 추력 곡선이나 선언된 분리 충격량 입력으로 치환한 강체 설계만 별도 검토한다",
    ),
    OutOfModelCategory.FEM_CONTINUUM_FRACTURE: OutOfModelReasonSpec(
        category=OutOfModelCategory.FEM_CONTINUUM_FRACTURE,
        title_ko="FEM 연속체 파괴·소성 변형",
        explanation_ko="균열 전파·소성 변형·연속체 파쇄는 유한요소(FEM) 모델이 없어 Kinetra의 강체 결합부 임계값 단순화 모델 밖에 있다",
        guidance_ko="결합부 하중 임계값 기반 강체 파단 모델 범위로 제한해 검토한다",
    ),
    OutOfModelCategory.THERMAL_MULTIPHYSICS: OutOfModelReasonSpec(
        category=OutOfModelCategory.THERMAL_MULTIPHYSICS,
        title_ko="열전달·온도 의존 물성·열변형",
        explanation_ko="열전달·열팽창·배터리/모터 발열·복사 냉각은 강체 역학 시뮬레이션에 포함되지 않는다",
        guidance_ko="상온 등온 가정 아래 순수 역학 구간만 분리해 검토한다",
    ),
    OutOfModelCategory.NON_CLASSICAL_EFFECT: OutOfModelReasonSpec(
        category=OutOfModelCategory.NON_CLASSICAL_EFFECT,
        title_ko="비고전·가상 물리 효과",
        explanation_ko="고전 강체 역학의 질량·힘·접촉·보존 법칙으로 닫히지 않는 가상 효과(에너지 빔·순간이동·중력 조작 등)는 모델 밖에 있다",
        guidance_ko="비고전 요소를 제외한 순수 강체 운동 구간만 별도 입력으로 분리한다",
    ),
    OutOfModelCategory.UNSUPPORTED_PLANET: OutOfModelReasonSpec(
        category=OutOfModelCategory.UNSUPPORTED_PLANET,
        title_ko="미지원 행성·환경 데이터 없음",
        explanation_ko="프로젝트가 지정한 행성이 검증된 행성 데이터(data/bodies)에 없어 중력·대기·지면 마찰을 시뮬레이션할 수 없다",
        guidance_ko="지원 행성(earth, mars, moon) 중 하나로 전환해 다시 검토한다",
    ),
    OutOfModelCategory.UNMODELLED_PHYSICS: OutOfModelReasonSpec(
        category=OutOfModelCategory.UNMODELLED_PHYSICS,
        title_ko="모델 미반영 물리 현상",
        explanation_ko="현재 Kinetra 강체 시뮬레이션과 가정표 모델이 다루지 않는 물리 효과에 의존하는 조건이다",
        guidance_ko="모델이 다루는 강체·접촉·구동 범위 안에서 재정의하거나 한계를 명시한 별도 연구로 분리한다",
    ),
    OutOfModelCategory.CUSTOM_BOUNDARY: OutOfModelReasonSpec(
        category=OutOfModelCategory.CUSTOM_BOUNDARY,
        title_ko="명시적 모델 경계 초과",
        explanation_ko="호출자 또는 모델 경계 검출기가 이 입력을 현재 물리 모델 적용 범위 밖으로 분류했다",
        guidance_ko="표시된 경계 사유를 해소한 뒤 다시 평가한다",
    ),
}


class OutOfModelSignal(_Strict):
    """One concrete reason why a project/goal/request lies outside Kinetra's physics model."""

    category: OutOfModelCategory
    code: str = Field(min_length=1, max_length=80)
    detail_ko: str = Field(min_length=1, max_length=400)
    subject: str | None = Field(default=None, max_length=120)

    @field_validator("code", "detail_ko")
    @classmethod
    def _check_non_blank(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)


class L0WarningSummary(_Strict):
    """Non-verdict analytical warning extracted from J-01b `NecessaryScreen` (`verdict=None`).

    Invariant: L0 warnings are advisory analytical evidence ONLY. They NEVER promote to
    `INFEASIBLE_NECESSARY_CONDITION` and NEVER skip Monte Carlo simulation (2026-11-12 founder rule).
    """

    check_name: str = Field(min_length=1, max_length=80)
    kind: str = Field(min_length=1, max_length=40)
    condition: str | None = None
    joint: str | None = None
    required: float | None = None
    available: float | None = None
    nominal_available: float | None = None
    unit: str = ""
    favorable: dict[str, float] = Field(default_factory=dict)
    reason_ko: str = Field(min_length=1, max_length=500)
    promoted_to_infeasible: Literal[False] = False


class CertifiedNecessaryProof(_Strict):
    """Explicit deductive impossibility proof required before `INFEASIBLE_NECESSARY_CONDITION` may be issued.

    Structural guard against J-01b heuristic promotion:
    - `covers_simulation_model` MUST be `True` (proves impossibility for the exact discrete/compliant model
      or a strictly sound conservative envelope certified by a formal verifier).
    - `source_kind` CANNOT be `"j01b_l0_screen"` — only `"certified_deductive_proof"` is accepted.
    - Every proof must name its `proof_id`, `theorem_ko`, `assumptions_ko`, and `evidence_ko`.
    """

    proof_id: str = Field(min_length=1, max_length=80)
    source_kind: Literal["certified_deductive_proof"] = "certified_deductive_proof"
    covers_simulation_model: Literal[True] = True
    theorem_ko: str = Field(min_length=1, max_length=300)
    evidence_ko: str = Field(min_length=1, max_length=500)
    required_value: float | None = Field(default=None, allow_inf_nan=False)
    upper_bound_value: float | None = Field(default=None, allow_inf_nan=False)
    unit: str = ""
    assumptions_ko: Annotated[tuple[str, ...], Field(min_length=1)]

    @field_validator("proof_id", "theorem_ko", "evidence_ko")
    @classmethod
    def _check_non_blank(cls, v: str, info) -> str:
        return _non_blank(v, info.field_name)

    @model_validator(mode="after")
    def _check_bound_direction(self) -> "CertifiedNecessaryProof":
        if (
            self.required_value is not None
            and self.upper_bound_value is not None
            and not (self.required_value > self.upper_bound_value)
        ):
            raise ValueError(
                "certified infeasibility proof requires required_value > upper_bound_value"
            )
        if any(not a.strip() for a in self.assumptions_ko):
            raise ValueError("certified proof assumptions_ko must not contain blank entries")
        return self


# --- Core asymmetric classification result --------------------------------------------------------------------


class VerdictAsymmetry(_Strict):
    """Asymmetric verdict / non-verdict classification for Kinetra (J-01d).

    Captures the structural asymmetry between:
    - `FEASIBLE_FOUND`: strong constructive witness from Monte Carlo (`p_success > 0`, Wilson 95% CI, `PlatformTag`).
    - `INFEASIBLE_NECESSARY_CONDITION`: strong deductive proof (`certified_proof` required; J-01b L0 screen
      warnings are NEVER promoted here).
    - `NOT_FOUND_IN_BUDGET`: **weak evidence** (`is_weak_evidence=True`) — finite budget found no witness
      (or all samples were undetermined); never proves impossibility.
    - `OUT_OF_MODEL`: **non-verdict** (`is_verdict=False`, `verdict=None`, `evidence_level=none_out_of_model`) —
      explains why the request lies outside Kinetra's physics model without pass/fail or probability claims.
    """

    category: VerdictCategory
    evidence_level: EvidenceLevelCode
    evidence_strength: EvidenceStrength
    is_verdict: bool
    is_weak_evidence: bool
    proves_impossibility: bool
    proves_feasibility_in_model: bool
    skips_simulation: bool = False

    # Korean human-facing labels & explanations
    label_ko: str = Field(min_length=1, max_length=120)
    headline_ko: str = Field(min_length=1, max_length=240)
    summary_ko: str = Field(min_length=1, max_length=600)

    # Monte Carlo verdict payload (None for OUT_OF_MODEL and pure deductive proofs)
    verdict: Verdict | None = None
    p_success: float | None = None
    ci_low: float | None = None
    ci_high: float | None = None
    ci_method: Literal["wilson_95"] | None = None
    n_samples: int = Field(default=0, ge=0)
    n_met: int = Field(default=0, ge=0)
    n_failed: int = Field(default=0, ge=0)
    n_undetermined: int = Field(default=0, ge=0)
    platform: PlatformTag | None = None

    # Deductive proof (strictly for INFEASIBLE_NECESSARY_CONDITION)
    certified_proof: CertifiedNecessaryProof | None = None

    # L0 analytical screen evidence (advisory warnings only — NEVER promoted)
    l0_warnings: tuple[L0WarningSummary, ...] = ()
    l0_screen_labels: tuple[str, ...] = ()
    l0_screen_promoted: Literal[False] = False

    # Model boundary / out-of-model disclosures
    out_of_model_signals: tuple[OutOfModelSignal, ...] = ()
    what_model_covers_ko: tuple[str, ...] = DEFAULT_MODEL_CAPABILITIES_KO
    what_model_excludes_ko: tuple[str, ...] = DEFAULT_MODEL_EXCLUSIONS_KO
    guidance_ko: tuple[str, ...] = ()

    # Honesty & provenance labels
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _enforce_asymmetry_invariants(self) -> "VerdictAsymmetry":
        cat = self.category

        if cat is VerdictCategory.OUT_OF_MODEL:
            if self.is_verdict:
                raise ValueError("OUT_OF_MODEL must have is_verdict=False (non-verdict semantics)")
            if self.evidence_level is not EvidenceLevelCode.NONE_OUT_OF_MODEL:
                raise ValueError("OUT_OF_MODEL must use evidence_level=none_out_of_model")
            if self.evidence_strength is not EvidenceStrength.NON_VERDICT_OUT_OF_MODEL:
                raise ValueError("OUT_OF_MODEL must use evidence_strength=non_verdict_out_of_model")
            if self.verdict is not None:
                raise ValueError("OUT_OF_MODEL must not carry a Monte Carlo verdict")
            if (self.p_success, self.ci_low, self.ci_high, self.ci_method) != (None, None, None, None):
                raise ValueError("OUT_OF_MODEL must not expose p_success or CI")
            if self.proves_impossibility or self.proves_feasibility_in_model:
                raise ValueError("OUT_OF_MODEL proves neither feasibility nor impossibility")
            if not self.out_of_model_signals:
                raise ValueError("OUT_OF_MODEL requires at least one OutOfModelSignal")
            if self.label_ko != OUT_OF_MODEL_LABEL_KO:
                raise ValueError(f"OUT_OF_MODEL label_ko must be {OUT_OF_MODEL_LABEL_KO!r}")
            for text in (self.headline_ko, self.summary_ko):
                for forbidden in FORBIDDEN_OUT_OF_MODEL_PHRASES:
                    if forbidden in text:
                        raise ValueError(
                            f"OUT_OF_MODEL copy must not contain verdict wording {forbidden!r}: {text!r}"
                        )
            return self

        if cat is VerdictCategory.FEASIBLE_FOUND:
            if not self.is_verdict:
                raise ValueError("FEASIBLE_FOUND must have is_verdict=True")
            if self.evidence_level is not EvidenceLevelCode.L2:
                raise ValueError("FEASIBLE_FOUND must have evidence_level=L2")
            if self.evidence_strength is not EvidenceStrength.CONSTRUCTIVE_WITNESS:
                raise ValueError("FEASIBLE_FOUND must have evidence_strength=constructive_witness")
            if self.is_weak_evidence:
                raise ValueError("FEASIBLE_FOUND is constructive witness evidence, not weak evidence")
            if self.proves_impossibility or not self.proves_feasibility_in_model:
                raise ValueError("FEASIBLE_FOUND proves in-model feasibility, not impossibility")
            if self.verdict is None:
                raise ValueError("FEASIBLE_FOUND requires a Monte Carlo Verdict (V1)")
            if self.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
                raise ValueError(
                    f"FEASIBLE_FOUND requires at least {MIN_MONTE_CARLO_SAMPLES} Monte Carlo samples (V1)"
                )
            if self.verdict.n_met < 1 or self.p_success is None or self.p_success <= 0.0:
                raise ValueError("FEASIBLE_FOUND requires n_met >= 1 and p_success > 0")
            self._check_verdict_mirror(self.verdict)
            return self

        if cat is VerdictCategory.NOT_FOUND_IN_BUDGET:
            if not self.is_verdict:
                raise ValueError("NOT_FOUND_IN_BUDGET must have is_verdict=True")
            if self.evidence_level is not EvidenceLevelCode.L2:
                raise ValueError("NOT_FOUND_IN_BUDGET must have evidence_level=L2")
            if self.evidence_strength is not EvidenceStrength.WEAK_BUDGET_EXHAUSTED:
                raise ValueError("NOT_FOUND_IN_BUDGET must have evidence_strength=weak_budget_exhausted")
            if not self.is_weak_evidence:
                raise ValueError("NOT_FOUND_IN_BUDGET must set is_weak_evidence=True (asymmetry)")
            if self.proves_impossibility or self.proves_feasibility_in_model:
                raise ValueError("NOT_FOUND_IN_BUDGET proves neither impossibility nor feasibility")
            if self.verdict is None:
                raise ValueError("NOT_FOUND_IN_BUDGET requires a Monte Carlo Verdict (V1)")
            if self.verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
                raise ValueError(
                    f"NOT_FOUND_IN_BUDGET requires at least {MIN_MONTE_CARLO_SAMPLES} Monte Carlo samples (V1)"
                )
            if self.verdict.n_met != 0:
                raise ValueError("NOT_FOUND_IN_BUDGET requires n_met == 0")
            self._check_verdict_mirror(self.verdict)
            for text in (self.label_ko, self.headline_ko, self.summary_ko):
                for forbidden in FORBIDDEN_WEAK_PROOF_PHRASES:
                    if forbidden in text:
                        raise ValueError(
                            f"NOT_FOUND_IN_BUDGET must not claim impossibility proof ({forbidden!r}): {text!r}"
                        )
            return self

        # cat is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
        if not self.is_verdict:
            raise ValueError("INFEASIBLE_NECESSARY_CONDITION must have is_verdict=True")
        if self.evidence_level is not EvidenceLevelCode.L2:
            raise ValueError("INFEASIBLE_NECESSARY_CONDITION must have evidence_level=L2")
        if self.evidence_strength is not EvidenceStrength.DEDUCTIVE_PROOF:
            raise ValueError("INFEASIBLE_NECESSARY_CONDITION must use evidence_strength=deductive_proof")
        if self.is_weak_evidence:
            raise ValueError("INFEASIBLE_NECESSARY_CONDITION is strong deductive proof, not weak evidence")
        if not self.proves_impossibility or self.proves_feasibility_in_model:
            raise ValueError("INFEASIBLE_NECESSARY_CONDITION proves impossibility, not feasibility")
        if self.certified_proof is None:
            raise ValueError(
                "INFEASIBLE_NECESSARY_CONDITION requires a CertifiedNecessaryProof; "
                "J-01b L0 NecessaryScreen warnings cannot be promoted (2026-11-12 decision)"
            )
        if self.verdict is not None:
            if self.verdict.n_met > 0:
                raise ValueError(
                    "contradiction: INFEASIBLE_NECESSARY_CONDITION cannot coexist with a feasible Monte Carlo sample"
                )
            self._check_verdict_mirror(self.verdict)
        return self

    def _check_verdict_mirror(self, v: Verdict) -> None:
        if (self.n_samples, self.n_met, self.n_failed, self.n_undetermined) != (
            v.n_samples,
            v.n_met,
            v.n_failed,
            v.n_undetermined,
        ):
            raise ValueError("VerdictAsymmetry sample counts must match attached Verdict")
        if (self.p_success, self.ci_low, self.ci_high) != (v.p_success, v.ci_low, v.ci_high):
            raise ValueError("VerdictAsymmetry p_success and CI must match attached Verdict")
        if self.ci_method != v.ci_method:
            raise ValueError("VerdictAsymmetry ci_method must match attached Verdict")
        if self.platform != v.platform:
            raise ValueError("VerdictAsymmetry platform must match attached Verdict (H1)")

    def to_agent_payload(self) -> dict[str, Any]:
        """Serialize to JSON-compatible dict for `kinetra_engine.agent.RunTools` (`freeze()`-safe)."""
        return self.model_dump(mode="json")


# --- Model-boundary detection ---------------------------------------------------------------------------------

# Keyword cues in free-text assumption keys/labels or explicit boundary tags that indicate phenomena
# explicitly excluded from Kinetra's rigid-body / lumped-drag S1 model (`studio-plan.md` 4.5).
_BOUNDARY_KEYWORDS: tuple[tuple[OutOfModelCategory, str, tuple[str, ...]], ...] = (
    (
        OutOfModelCategory.CFD_AERODYNAMICS,
        "cfd_boundary",
        ("cfd", "turbulence", "shockwave", "cavitation", "hydrofoil", "난류", "충격파", "조파", "공동현상"),
    ),
    (
        OutOfModelCategory.COMBUSTION_CHEMISTRY,
        "combustion_boundary",
        ("combustion", "detonation", "pyrotechnic", "chemical_reaction", "연소", "폭발", "화학 반응", "화약 점화"),
    ),
    (
        OutOfModelCategory.FEM_CONTINUUM_FRACTURE,
        "fem_boundary",
        ("fem", "finite_element", "crack_propagation", "plastic_deformation", "균열 전파", "소성 변형", "유한요소"),
    ),
    (
        OutOfModelCategory.THERMAL_MULTIPHYSICS,
        "thermal_boundary",
        ("thermal", "heat_transfer", "radiative_cooling", "melting", "열전달", "열변형", "용융", "발열"),
    ),
    (
        OutOfModelCategory.NON_CLASSICAL_EFFECT,
        "non_classical_boundary",
        ("teleport", "magic", "anti_gravity", "energy_beam", "ki_aura", "순간이동", "마법", "에너지 빔", "초능력"),
    ),
)


def detect_out_of_model_signals(
    project: Project,
    goal: Goal | None = None,
    *,
    declared_signals: Sequence[OutOfModelSignal] = (),
    supported_planets: Iterable[str] = BODY_IDS,
    scan_assumption_text: bool = True,
) -> tuple[OutOfModelSignal, ...]:
    """Inspect a `Project` (and optional `Goal` / caller-declared signals) for out-of-model boundaries.

    Checks:
    1. Caller-declared `OutOfModelSignal` entries (preserved verbatim in order).
    2. Unsupported planet ID not present in `supported_planets` (default: `BODY_IDS` loaded from `data/bodies`).
    3. Optional keyword scan of project assumption keys/labels for explicitly excluded multiphysics domains
       (CFD, combustion, FEM, thermal, non-classical effects) when declared as unmodelled requirements.

    Never mutates `project`. Never relies on hardcoded planet constants.
    """
    signals: list[OutOfModelSignal] = list(declared_signals)
    seen_keys: set[tuple[OutOfModelCategory, str, str | None]] = {
        (s.category, s.code, s.subject) for s in signals
    }

    def add(sig: OutOfModelSignal) -> None:
        key = (sig.category, sig.code, sig.subject)
        if key not in seen_keys:
            seen_keys.add(key)
            signals.append(sig)

    allowed_planets = frozenset(supported_planets)
    planet_id = project.world.planet
    if planet_id not in allowed_planets:
        add(
            OutOfModelSignal(
                category=OutOfModelCategory.UNSUPPORTED_PLANET,
                code="unsupported_planet",
                subject=planet_id,
                detail_ko=(
                    f"행성 '{planet_id}'은 검증된 행성 데이터(data/bodies: {', '.join(sorted(allowed_planets))})에 "
                    "없어 물리 모델을 적용할 수 없다"
                ),
            )
        )
    else:
        # Verify the planet file actually loads cleanly from data/bodies.
        try:
            load_body(planet_id)
        except (KeyError, FileNotFoundError, ValueError) as exc:
            add(
                OutOfModelSignal(
                    category=OutOfModelCategory.UNSUPPORTED_PLANET,
                    code="planet_data_unavailable",
                    subject=planet_id,
                    detail_ko=f"행성 '{planet_id}' 데이터를 불러올 수 없어 모델 범위 밖으로 분류했다: {exc}",
                )
            )

    if scan_assumption_text:
        for row in project.assumptions.assumptions:
            haystack = f"{row.key} {row.label}".lower()
            for category, code, keywords in _BOUNDARY_KEYWORDS:
                matched = next((kw for kw in keywords if kw in haystack), None)
                if matched is not None:
                    spec = OUT_OF_MODEL_REASON_CATALOG[category]
                    add(
                        OutOfModelSignal(
                            category=category,
                            code=code,
                            subject=row.key,
                            detail_ko=(
                                f"가정 '{row.key}'({row.label})은 Kinetra 모델 밖 영역"
                                f"({spec.title_ko})에 해당한다"
                            ),
                        )
                    )
                    break

    # Check if goal references instances absent from design -> not a silent failure; caller/goal evaluator handles
    # invalid goals separately, so we do NOT mask invalid goal references as out-of-model here.
    _ = goal
    return tuple(signals)


# --- Helpers for L0 screen warnings ---------------------------------------------------------------------------


def _extract_l0_warnings(screen: NecessaryScreen | None) -> tuple[tuple[L0WarningSummary, ...], tuple[str, ...]]:
    if screen is None:
        return (), ()
    warnings = tuple(
        L0WarningSummary(
            check_name=c.name,
            kind=c.kind,
            condition=c.condition,
            joint=c.joint,
            required=c.required,
            available=c.available,
            nominal_available=c.nominal_available,
            unit=c.unit,
            favorable=dict(c.favorable),
            reason_ko=c.reason,
        )
        for c in screen.checks
        if c.status is CheckStatus.WARNING
    )
    return warnings, screen.labels


# --- Main classifier ------------------------------------------------------------------------------------------


def classify_verdict_asymmetry(
    *,
    verdict: Verdict | None = None,
    necessary: NecessaryScreen | None = None,
    certified_proof: CertifiedNecessaryProof | None = None,
    out_of_model_signals: Sequence[OutOfModelSignal] = (),
) -> VerdictAsymmetry:
    """Classify Monte Carlo results, optional certified proof, L0 warnings, and out-of-model signals.

    Precedence & V1 asymmetry rules:
    1. **Out-of-model (`out_of_model_signals` non-empty)**:
       Immediately returns `VerdictCategory.OUT_OF_MODEL` with `is_verdict=False`, `verdict=None`,
       `evidence_level=none_out_of_model`, and `"모델 밖: 판정할 수 없습니다"`. Never issues a
       feasibility or impossibility verdict.
    2. **Certified deductive proof (`certified_proof` supplied)**:
       Returns `VerdictCategory.INFEASIBLE_NECESSARY_CONDITION` (`evidence_strength=deductive_proof`,
       `proves_impossibility=True`). Raises `ValueError` if a supplied `Verdict` also has `n_met > 0`
       (a feasible witness contradicts a sound impossibility proof).
       NOTE: `necessary: NecessaryScreen` (J-01b) is NEVER promoted here; its warnings stay in `l0_warnings`.
    3. **Monte Carlo verdict (`verdict` supplied, `n_samples >= 2`)**:
       - `n_met > 0` -> `VerdictCategory.FEASIBLE_FOUND` (`constructive_witness`, `is_weak_evidence=False`).
       - `n_met == 0` -> `VerdictCategory.NOT_FOUND_IN_BUDGET` (`weak_budget_exhausted`, `is_weak_evidence=True`,
         `proves_impossibility=False`), whether failures occurred (`n_failed > 0`) or all samples were
         undetermined (`n_met == 0 and n_failed == 0`).
    4. **No out-of-model signal, no certified proof, and no Monte Carlo verdict**:
       Raises `ValueError`. Notably, supplying ONLY `necessary: NecessaryScreen` (even with warnings)
       raises `ValueError` rather than faking `INFEASIBLE_NECESSARY_CONDITION` or skipping simulation.
    """
    l0_warnings, l0_labels = _extract_l0_warnings(necessary)
    signals = tuple(out_of_model_signals)

    # 1. Out-of-model boundary (non-verdict)
    if signals:
        exclusions = _dedupe(
            [
                *(OUT_OF_MODEL_REASON_CATALOG[s.category].explanation_ko for s in signals),
                *DEFAULT_MODEL_EXCLUSIONS_KO,
            ]
        )
        guidance = _dedupe(
            [
                *(OUT_OF_MODEL_REASON_CATALOG[s.category].guidance_ko for s in signals),
                "모델 밖 분류는 판정이 아니며, 강체 모델로 다룰 수 있는 구간만 분리하면 몬테카를로 판정을 실행할 수 있다",
            ]
        )
        titles = ", ".join(_dedupe(OUT_OF_MODEL_REASON_CATALOG[s.category].title_ko for s in signals))
        labels = _dedupe(
            [
                OUT_OF_MODEL_LABEL_KO,
                OUT_OF_MODEL_NON_VERDICT_LABEL,
                ASYMMETRY_PRINCIPLE_LABEL,
                L0_NO_PROMOTION_LABEL,
                *l0_labels,
            ]
        )
        return VerdictAsymmetry(
            category=VerdictCategory.OUT_OF_MODEL,
            evidence_level=EvidenceLevelCode.NONE_OUT_OF_MODEL,
            evidence_strength=EvidenceStrength.NON_VERDICT_OUT_OF_MODEL,
            is_verdict=False,
            is_weak_evidence=False,
            proves_impossibility=False,
            proves_feasibility_in_model=False,
            skips_simulation=True,
            label_ko=OUT_OF_MODEL_LABEL_KO,
            headline_ko=f"모델 범위 밖({titles}) 요소가 포함돼 물리 판정을 내리지 않는다",
            summary_ko=(
                f"{titles} 영역은 현재 Kinetra의 강체·집중 항력 모델 밖에 있다. "
                "이 결과는 모델 한계 안내이며 어떤 판정이나 확률도 제시하지 않는다."
            ),
            verdict=None,
            l0_warnings=l0_warnings,
            l0_screen_labels=l0_labels,
            out_of_model_signals=signals,
            what_model_covers_ko=DEFAULT_MODEL_CAPABILITIES_KO,
            what_model_excludes_ko=exclusions,
            guidance_ko=guidance,
            labels=labels,
        )

    # 2. Certified deductive necessary-condition impossibility proof
    if certified_proof is not None:
        if verdict is not None:
            if verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
                raise ValueError(
                    f"attached Monte Carlo verdict requires n_samples >= {MIN_MONTE_CARLO_SAMPLES} (V1)"
                )
            if verdict.n_met > 0:
                raise ValueError(
                    "contradiction: certified impossibility proof cannot coexist with a feasible Monte Carlo sample"
                )
        labels = _dedupe(
            [
                ASYMMETRY_PRINCIPLE_LABEL,
                L0_NO_PROMOTION_LABEL,
                *(verdict.labels if verdict is not None else ()),
                *l0_labels,
            ]
        )
        return VerdictAsymmetry(
            category=VerdictCategory.INFEASIBLE_NECESSARY_CONDITION,
            evidence_level=EvidenceLevelCode.L2,
            evidence_strength=EvidenceStrength.DEDUCTIVE_PROOF,
            is_verdict=True,
            is_weak_evidence=False,
            proves_impossibility=True,
            proves_feasibility_in_model=False,
            skips_simulation=verdict is None,
            label_ko=INFEASIBLE_PROOF_LABEL_KO,
            headline_ko=f"검증된 필요조건 증명({certified_proof.proof_id})으로 모델 내 실현 불가 확인",
            summary_ko=f"{INFEASIBLE_PROOF_EXPLANATION_KO}. 근거: {certified_proof.evidence_ko}",
            verdict=verdict,
            p_success=verdict.p_success if verdict is not None else None,
            ci_low=verdict.ci_low if verdict is not None else None,
            ci_high=verdict.ci_high if verdict is not None else None,
            ci_method=verdict.ci_method if verdict is not None else None,
            n_samples=verdict.n_samples if verdict is not None else 0,
            n_met=verdict.n_met if verdict is not None else 0,
            n_failed=verdict.n_failed if verdict is not None else 0,
            n_undetermined=verdict.n_undetermined if verdict is not None else 0,
            platform=verdict.platform if verdict is not None else None,
            certified_proof=certified_proof,
            l0_warnings=l0_warnings,
            l0_screen_labels=l0_labels,
            guidance_ko=(
                "증명이 의존한 물리적 제약(에너지·질량·목표 조건 등)을 바꾼 설계로 다시 검토한다",
            ),
            labels=labels,
        )

    # 3. Monte Carlo verdict required (J-01b L0 screen alone can NEVER produce a verdict)
    if verdict is None:
        raise ValueError(
            "a Monte Carlo Verdict (n_samples >= 2) is required unless OUT_OF_MODEL or a CertifiedNecessaryProof "
            "is provided; J-01b L0 NecessaryScreen warnings alone never produce an L2 verdict (2026-11-12 decision)"
        )
    if verdict.n_samples < MIN_MONTE_CARLO_SAMPLES:
        raise ValueError(
            f"a Monte Carlo verdict requires n_samples >= {MIN_MONTE_CARLO_SAMPLES} (got {verdict.n_samples}); "
            "a 1-sample preview run is never a verdict (V1)"
        )

    base_labels = _dedupe(
        [
            VERDICT_LABEL,
            CI_LABEL,
            PLATFORM_LABEL,
            ASYMMETRY_PRINCIPLE_LABEL,
            L0_NO_PROMOTION_LABEL,
            *verdict.labels,
            *(l0_labels if l0_labels else (SCREEN_LABEL,) if l0_warnings else ()),
        ]
    )

    if verdict.n_met > 0:
        assert verdict.p_success is not None and verdict.ci_low is not None and verdict.ci_high is not None
        determined = verdict.n_met + verdict.n_failed
        l0_note = (
            f" (참고: L0 해석 경고 {len(l0_warnings)}건이 함께 기록됐으나 실제 시뮬에서 성공 사례가 확인됐다)"
            if l0_warnings
            else ""
        )
        return VerdictAsymmetry(
            category=VerdictCategory.FEASIBLE_FOUND,
            evidence_level=EvidenceLevelCode.L2,
            evidence_strength=EvidenceStrength.CONSTRUCTIVE_WITNESS,
            is_verdict=True,
            is_weak_evidence=False,
            proves_impossibility=False,
            proves_feasibility_in_model=True,
            skips_simulation=False,
            label_ko=FEASIBLE_FOUND_LABEL_KO,
            headline_ko=(
                f"성공 사례 발견: p_success = {verdict.p_success * 100.0:.1f}% "
                f"({verdict.n_met}/{determined}), 95% Wilson CI "
                f"[{verdict.ci_low * 100.0:.1f}%, {verdict.ci_high * 100.0:.1f}%]"
            ),
            summary_ko=f"{FEASIBLE_FOUND_EXPLANATION_KO}{l0_note}.",
            verdict=verdict,
            p_success=verdict.p_success,
            ci_low=verdict.ci_low,
            ci_high=verdict.ci_high,
            ci_method=verdict.ci_method,
            n_samples=verdict.n_samples,
            n_met=verdict.n_met,
            n_failed=verdict.n_failed,
            n_undetermined=verdict.n_undetermined,
            platform=verdict.platform,
            l0_warnings=l0_warnings,
            l0_screen_labels=l0_labels,
            guidance_ko=(
                "표본 수를 늘리거나 가정 민감도(J-03)를 확인해 성공률이 어느 가정에 좌우되는지 점검한다",
                "실물 검증(L3) 전까지는 모델과 가정표 안에서의 결과로만 해석한다",
            ),
            labels=base_labels,
        )

    # n_met == 0 -> NOT_FOUND_IN_BUDGET (weak evidence, never proves impossibility)
    determined = verdict.n_met + verdict.n_failed
    if determined == 0:
        label_ko = UNDETERMINED_VERDICT_LABEL_KO
        headline_ko = (
            f"예산 내 미발견(약한 증거): 표본 {verdict.n_samples}건 모두 판단 불가 "
            f"(미결정 {verdict.n_undetermined}건)"
        )
        summary_ko = f"{UNDETERMINED_VERDICT_EXPLANATION_KO}."
        guidance = (
            "실행 시간(duration_s)과 접촉/종료 이벤트를 점검해 조건이 결정될 수 있게 한 뒤 다시 판정한다",
            "판단 불가 상태는 약한 증거이며 불가능의 증명이 아니다",
        )
    else:
        assert verdict.ci_high is not None
        label_ko = NOT_FOUND_WEAK_LABEL_KO
        l0_note = (
            f" L0 해석 경고 {len(l0_warnings)}건이 함께 기록됐으나 경고는 참고 지표일 뿐 불가능의 근거가 아니다."
            if l0_warnings
            else ""
        )
        headline_ko = (
            f"예산 내 미발견(약한 증거): 0/{determined} 성공, "
            f"95% Wilson CI [0.0%, {verdict.ci_high * 100.0:.1f}%]"
        )
        summary_ko = f"{NOT_FOUND_WEAK_EXPLANATION_KO}.{l0_note}"
        guidance = (
            "제어 스케줄·설계 파라미터·표본 예산을 조정해 다시 탐색한다",
            "예산 내 미발견은 약한 증거이며 불가능의 증명이 아니다",
        )

    return VerdictAsymmetry(
        category=VerdictCategory.NOT_FOUND_IN_BUDGET,
        evidence_level=EvidenceLevelCode.L2,
        evidence_strength=EvidenceStrength.WEAK_BUDGET_EXHAUSTED,
        is_verdict=True,
        is_weak_evidence=True,
        proves_impossibility=False,
        proves_feasibility_in_model=False,
        skips_simulation=False,
        label_ko=label_ko,
        headline_ko=headline_ko,
        summary_ko=summary_ko,
        verdict=verdict,
        p_success=verdict.p_success,
        ci_low=verdict.ci_low,
        ci_high=verdict.ci_high,
        ci_method=verdict.ci_method,
        n_samples=verdict.n_samples,
        n_met=verdict.n_met,
        n_failed=verdict.n_failed,
        n_undetermined=verdict.n_undetermined,
        platform=verdict.platform,
        l0_warnings=l0_warnings,
        l0_screen_labels=l0_labels,
        guidance_ko=guidance,
        labels=base_labels,
    )


# --- End-to-end project verdict assessment --------------------------------------------------------------------


def assess_project_verdict(
    project: Project,
    goal: Goal,
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    declared_out_of_model: Sequence[OutOfModelSignal] = (),
    certified_proof: CertifiedNecessaryProof | None = None,
    run_necessary: bool = True,
    cache: PartCache | None = None,
) -> VerdictAsymmetry:
    """Run model-boundary detection, optional L0 necessary screen, and Monte Carlo verdict on `project`.

    Key invariant (2026-11-12 founder rule):
    - If `detect_out_of_model_signals` reports an out-of-model boundary, simulation is NOT run and an
      honest non-verdict `OUT_OF_MODEL` result is returned.
    - Otherwise, `necessary_screen(project, goal)` (if enabled) records L0 analytical warnings ONLY and
      NEVER skips `run_verdict(...)` and NEVER promotes warnings to `INFEASIBLE_NECESSARY_CONDITION`.
    - Requires `n >= 2` (V1: 1-sample preview is never a verdict).
    - Never mutates `project`.
    """
    if n < MIN_MONTE_CARLO_SAMPLES:
        raise ValueError(
            f"n must be at least {MIN_MONTE_CARLO_SAMPLES} for a Monte Carlo verdict (got {n}); "
            "a 1-sample run is a preview, not a verdict (V1)"
        )

    signals = detect_out_of_model_signals(
        project,
        goal,
        declared_signals=declared_out_of_model,
    )
    if signals:
        return classify_verdict_asymmetry(out_of_model_signals=signals)

    screen: NecessaryScreen | None = None
    if run_necessary:
        try:
            screen = necessary_screen(project, goal)
        except CompileError:
            # Let `run_verdict` surface compilation errors consistently unless a certified proof applies.
            if certified_proof is None:
                raise

    if certified_proof is not None:
        return classify_verdict_asymmetry(
            necessary=screen,
            certified_proof=certified_proof,
        )

    # Always run Monte Carlo simulation even when `screen` has L0 warnings (2026-11-12 rule).
    verdict = run_verdict(
        project,
        goal,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=project_id,
        revision=revision,
        cache=cache,
    )
    return classify_verdict_asymmetry(
        verdict=verdict,
        necessary=screen,
    )


# --- Agent `RunTools` judge bridge (G-02c <-> J-01d) ----------------------------------------------------------


def make_agent_judge(
    goal: Goal,
    *,
    n: int,
    duration_s: float,
    declared_out_of_model: Sequence[OutOfModelSignal] = (),
    certified_proof_provider: Callable[[VerdictRequest], CertifiedNecessaryProof | None] | None = None,
    out_of_model_detector: Callable[[VerdictRequest], Sequence[OutOfModelSignal]] | None = None,
    run_necessary: bool = True,
    cache: PartCache | None = None,
) -> Judge:
    """Create a `kinetra_engine.agent.run_tools.Judge` callable wired to J-01a/J-01b/J-01d.

    Usage:
        judge = make_agent_judge(goal, n=8, duration_s=1.0)
        tools = RunTools(hub, "car", judge=judge)
        res = tools.call("request_verdict", {"seed": 17})

    The returned callable:
    - Takes a `VerdictRequest` snapshot from `RunTools`.
    - Evaluates model boundaries, L0 necessary warnings (never promoted), and Monte Carlo `run_verdict`
      using `request.seed`, `request.project`, `request.project_id`, and `request.revision`.
    - Returns a JSON-safe mapping (`VerdictAsymmetry.to_agent_payload()`) that `RunTools` freezes via
      `freeze(...)` and attaches to `RunToolResult.verdict`.
    - Never mutates the project or Hub document (C7).
    """
    if n < MIN_MONTE_CARLO_SAMPLES:
        raise ValueError(
            f"n must be at least {MIN_MONTE_CARLO_SAMPLES} for an agent judge (got {n}); "
            "a 1-sample preview is never a verdict (V1)"
        )
    if duration_s <= 0:
        raise ValueError(f"duration_s must be > 0, got {duration_s}")

    def _judge(request: VerdictRequest) -> Mapping[str, Any]:
        extra_signals: list[OutOfModelSignal] = list(declared_out_of_model)
        if out_of_model_detector is not None:
            extra_signals.extend(out_of_model_detector(request))
        proof = certified_proof_provider(request) if certified_proof_provider is not None else None
        asymmetry = assess_project_verdict(
            request.project,
            goal,
            n=n,
            seed=request.seed,
            duration_s=duration_s,
            project_id=request.project_id,
            revision=request.revision,
            declared_out_of_model=extra_signals,
            certified_proof=proof,
            run_necessary=run_necessary,
            cache=cache,
        )
        return asymmetry.to_agent_payload()

    return _judge


__all__ = [
    "ASYMMETRY_PRINCIPLE_LABEL",
    "DEFAULT_MODEL_CAPABILITIES_KO",
    "DEFAULT_MODEL_EXCLUSIONS_KO",
    "FEASIBLE_FOUND_EXPLANATION_KO",
    "FEASIBLE_FOUND_LABEL_KO",
    "FORBIDDEN_OUT_OF_MODEL_PHRASES",
    "FORBIDDEN_WEAK_PROOF_PHRASES",
    "INFEASIBLE_PROOF_EXPLANATION_KO",
    "INFEASIBLE_PROOF_LABEL_KO",
    "L0_NO_PROMOTION_LABEL",
    "MIN_MONTE_CARLO_SAMPLES",
    "NOT_FOUND_WEAK_EXPLANATION_KO",
    "NOT_FOUND_WEAK_LABEL_KO",
    "OUT_OF_MODEL_LABEL_KO",
    "OUT_OF_MODEL_NON_VERDICT_LABEL",
    "OUT_OF_MODEL_REASON_CATALOG",
    "UNDETERMINED_VERDICT_EXPLANATION_KO",
    "UNDETERMINED_VERDICT_LABEL_KO",
    "CertifiedNecessaryProof",
    "EvidenceLevelCode",
    "EvidenceStrength",
    "L0WarningSummary",
    "OutOfModelCategory",
    "OutOfModelReasonSpec",
    "OutOfModelSignal",
    "VerdictAsymmetry",
    "VerdictCategory",
    "assess_project_verdict",
    "classify_verdict_asymmetry",
    "detect_out_of_model_signals",
    "make_agent_judge",
]
