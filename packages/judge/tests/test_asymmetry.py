"""J-01d: Verdict asymmetry & out-of-model classifier tests (`test_asymmetry.py`).

`uv run pytest packages/judge/tests/test_asymmetry.py -q`

Covers all four asymmetric outcomes required by issue #165:
1. `FEASIBLE_FOUND`: real MuJoCo Monte Carlo witness (p_success > 0, Wilson 95% CI, PlatformTag).
2. `INFEASIBLE_NECESSARY_CONDITION`: certified deductive proof only; proves impossibility cleanly and
   rejects any attempt to promote J-01b L0 `NecessaryScreen` warnings or skip simulation.
3. `NOT_FOUND_IN_BUDGET`: weak evidence when finite Monte Carlo budget yields 0 successes or all
   undetermined samples; never claims impossibility proof.
4. `OUT_OF_MODEL`: non-verdict semantics (`is_verdict=False`, `verdict=None`, no p_success/CI,
   explicit Korean label `"모델 밖: 판정할 수 없습니다"`, no verdict wording) for unsupported planets,
   multiphysics/CFD/combustion/FEM/thermal/non-classical assumptions, and explicit boundary signals.
5. Agent tool integration: `make_agent_judge(...)` connected to `kinetra_engine.agent.RunTools`
   (`request_verdict`), returning frozen read-only JSON without mutating the `Hub` document (C7).
6. Static guard: no hardcoded gravity or liquid-density literals in `asymmetry.py`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import numpy as np
import pytest
from kinetra_core import (
    Project,
    RunKind,
    VerdictState,
    load_body,
    project_hash,
    verdict_assumption_table,
)
from kinetra_engine.agent import RunTools
from kinetra_engine.protocol import Hub
from kinetra_engine.run import PreviewRun
from pydantic import ValidationError

from kinetra_judge.asymmetry import (
    ASYMMETRY_PRINCIPLE_LABEL,
    DEFAULT_MODEL_CAPABILITIES_KO,
    DEFAULT_MODEL_EXCLUSIONS_KO,
    FEASIBLE_FOUND_LABEL_KO,
    FORBIDDEN_OUT_OF_MODEL_PHRASES,
    FORBIDDEN_WEAK_PROOF_PHRASES,
    INFEASIBLE_PROOF_LABEL_KO,
    L0_NO_PROMOTION_LABEL,
    MIN_MONTE_CARLO_SAMPLES,
    NOT_FOUND_WEAK_LABEL_KO,
    OUT_OF_MODEL_LABEL_KO,
    OUT_OF_MODEL_NON_VERDICT_LABEL,
    OUT_OF_MODEL_REASON_CATALOG,
    UNDETERMINED_VERDICT_LABEL_KO,
    CertifiedNecessaryProof,
    EvidenceLevelCode,
    EvidenceStrength,
    L0WarningSummary,
    OutOfModelCategory,
    OutOfModelSignal,
    VerdictAsymmetry,
    VerdictCategory,
    assess_project_verdict,
    classify_verdict_asymmetry,
    detect_out_of_model_signals,
    make_agent_judge,
)
from kinetra_judge.goal import Goal
from kinetra_judge.mc import (
    CI_LABEL,
    ENGINE_APPLIED,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    monte_carlo,
    run_verdict,
    wilson_ci,
)
from kinetra_judge.necessary import CheckStatus, necessary_screen

from test_mc import DURATION_S, SEED, block_on_ramp, slid_goal
from test_necessary import reach as reach_cond
from test_necessary import rig as motor_rig

SRC = {"ref": "J-01d test fixture: declared by test", "locator": "test_asymmetry.py"}


def _unreachable_goal(project: Project) -> Goal:
    """A reach goal 500 m above the ramp that the passive block cannot reach in 0.2 s."""
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "too_high",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": 500.0},
                        "max": {"x": 10.0, "y": 10.0, "z": 600.0},
                    },
                }
            ]
        }
    )


def _undetermined_landing_goal() -> Goal:
    """Landing condition evaluated on a short stream where no contact events are emitted -> undetermined."""
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "landing",
                    "id": "touchdown",
                    "instance": "block1",
                    "max_tilt_deg": 15.0,
                    "max_speed_m_s": 5.0,
                }
            ]
        }
    )


def _sample_certified_proof() -> CertifiedNecessaryProof:
    return CertifiedNecessaryProof(
        proof_id="proof-energy-01",
        theorem_ko="보존계에서 외부 구동원 없이 무게중심 위치에너지는 초기 총에너지를 초과할 수 없다",
        evidence_ko="요구 위치에너지 증가량 25000 J > 최대 가용 에너지 100 J (정형 검증기 확인)",
        required_value=25000.0,
        upper_bound_value=100.0,
        unit="J",
        assumptions_ko=("외부 액추에이터·추력기·분리기 없음", "이산 시간 스텝 에너지 오차 상한 포함"),
    )


# --- 1. FEASIBLE_FOUND (strong constructive witness) ----------------------------------------------------------


def test_verdict_asymmetry_feasible_found_from_real_monte_carlo():
    project = block_on_ramp()
    goal = slid_goal(project)

    result = assess_project_verdict(
        project,
        goal,
        n=6,
        seed=SEED,
        duration_s=DURATION_S,
        project_id="ramp-feasible",
        revision=1,
    )

    assert result.category is VerdictCategory.FEASIBLE_FOUND
    assert result.evidence_level is EvidenceLevelCode.L2
    assert result.evidence_strength is EvidenceStrength.CONSTRUCTIVE_WITNESS
    assert result.is_verdict is True
    assert result.is_weak_evidence is False
    assert result.proves_feasibility_in_model is True
    assert result.proves_impossibility is False
    assert result.skips_simulation is False
    assert result.l0_screen_promoted is False
    assert result.label_ko == FEASIBLE_FOUND_LABEL_KO
    assert result.verdict is not None
    assert result.n_samples == 6
    assert result.n_met > 0
    assert result.p_success is not None and result.p_success > 0.0
    assert (result.ci_low, result.ci_high) == wilson_ci(result.n_met, result.n_met + result.n_failed)
    assert result.ci_method == "wilson_95"
    assert result.platform == result.verdict.platform
    for required_label in (VERDICT_LABEL, CI_LABEL, PLATFORM_LABEL, ASYMMETRY_PRINCIPLE_LABEL, L0_NO_PROMOTION_LABEL):
        assert required_label in result.labels


# --- 2. NOT_FOUND_IN_BUDGET (weak evidence, never proves impossibility) ---------------------------------------


def test_verdict_asymmetry_not_found_in_budget_is_weak_evidence_and_never_proves_impossibility():
    project = block_on_ramp()
    goal = _unreachable_goal(project)

    result = assess_project_verdict(
        project,
        goal,
        n=4,
        seed=SEED,
        duration_s=0.1,
        project_id="ramp-unreached",
        revision=0,
    )

    assert result.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert result.evidence_level is EvidenceLevelCode.L2
    assert result.evidence_strength is EvidenceStrength.WEAK_BUDGET_EXHAUSTED
    assert result.is_verdict is True
    assert result.is_weak_evidence is True
    assert result.proves_impossibility is False
    assert result.proves_feasibility_in_model is False
    assert result.skips_simulation is False
    assert result.label_ko == NOT_FOUND_WEAK_LABEL_KO
    assert "약한 증거" in result.label_ko
    assert "약한 증거" in result.headline_ko
    assert result.verdict is not None
    assert result.n_samples == 4
    assert result.n_met == 0
    assert result.n_failed == 4
    assert result.p_success == 0.0
    assert (result.ci_low, result.ci_high) == wilson_ci(0, 4)
    for forbidden in FORBIDDEN_WEAK_PROOF_PHRASES:
        assert forbidden not in result.label_ko
        assert forbidden not in result.headline_ko
        assert forbidden not in result.summary_ko


def test_verdict_asymmetry_all_undetermined_samples_classify_as_weak_not_found():
    project = block_on_ramp()
    goal = _undetermined_landing_goal()
    table = verdict_assumption_table(project.assumptions, load_body("earth"), project.design)

    def run_no_contacts(i: int, values):
        run = PreviewRun(
            project,
            run_id=f"verdict-undet-{i}",
            project_id="ramp-undet",
            revision=0,
            duration_s=0.02,
            seed=SEED,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=1,
            ground_friction=values["ground_friction"],
        )
        stream = list(run)
        # Strip contact events on a copy of frames to exercise the undetermined-goal path cleanly.
        frames_no_contacts = [
            f.model_copy(update={"events": tuple(e for e in f.events if e.kind != "contact")})
            for f in stream[:-1]
        ]
        return run.started, frames_no_contacts, stream[-1]

    verdict = monte_carlo(
        table,
        goal,
        n=3,
        seed=SEED,
        duration_s=0.02,
        applied=ENGINE_APPLIED,
        run_sample=run_no_contacts,
    )
    assert verdict.n_undetermined == 3 and verdict.p_success is None

    classified = classify_verdict_asymmetry(verdict=verdict)
    assert classified.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert classified.evidence_level is EvidenceLevelCode.L2
    assert classified.evidence_strength is EvidenceStrength.WEAK_BUDGET_EXHAUSTED
    assert classified.is_weak_evidence is True
    assert classified.proves_impossibility is False
    assert classified.label_ko == UNDETERMINED_VERDICT_LABEL_KO
    assert classified.p_success is None and classified.ci_low is None and classified.ci_high is None
    assert classified.n_undetermined == 3


# --- 3. J-01b L0 screen NEVER promotes to INFEASIBLE_NECESSARY_CONDITION or skips simulation -----------------


def test_verdict_asymmetry_j01b_necessary_screen_warning_never_promotes_and_never_skips_simulation():
    # Motor rig asked to lift 10 km -> J-01b energy_height emits WARNING (verdict=None).
    rig_proj = motor_rig("earth")
    high_goal = Goal.model_validate({"conditions": [reach_cond("m1", (-100, -100, 10_000), (100, 100, 10_100))]})

    screen = necessary_screen(rig_proj, high_goal)
    assert screen.verdict is None
    assert any(c.status is CheckStatus.WARNING for c in screen.checks)

    # Passing ONLY J-01b NecessaryScreen (without Monte Carlo or a CertifiedNecessaryProof) MUST fail.
    with pytest.raises(ValueError, match="J-01b L0 NecessaryScreen warnings alone never produce an L2 verdict"):
        classify_verdict_asymmetry(necessary=screen)

    # End-to-end assess_project_verdict MUST STILL run Monte Carlo simulation and return NOT_FOUND_IN_BUDGET
    # (weak evidence), preserving the J-01b warnings in `l0_warnings` with `l0_screen_promoted=False`.
    result = assess_project_verdict(
        rig_proj,
        high_goal,
        n=2,
        seed=3,
        duration_s=0.05,
        project_id="rig-l0-warn",
        revision=0,
    )
    assert result.category is VerdictCategory.NOT_FOUND_IN_BUDGET
    assert result.is_weak_evidence is True
    assert result.proves_impossibility is False
    assert result.skips_simulation is False
    assert result.l0_screen_promoted is False
    assert result.verdict is not None and result.n_samples == 2
    assert len(result.l0_warnings) >= 1
    assert any(w.check_name == "energy_height" and w.promoted_to_infeasible is False for w in result.l0_warnings)
    assert L0_NO_PROMOTION_LABEL in result.labels


# --- 4. INFEASIBLE_NECESSARY_CONDITION (certified deductive proof only) --------------------------------------


def test_verdict_asymmetry_infeasible_necessary_condition_requires_certified_proof():
    proof = _sample_certified_proof()
    result = classify_verdict_asymmetry(certified_proof=proof)

    assert result.category is VerdictCategory.INFEASIBLE_NECESSARY_CONDITION
    assert result.evidence_level is EvidenceLevelCode.L2
    assert result.evidence_strength is EvidenceStrength.DEDUCTIVE_PROOF
    assert result.is_verdict is True
    assert result.is_weak_evidence is False
    assert result.proves_impossibility is True
    assert result.proves_feasibility_in_model is False
    assert result.label_ko == INFEASIBLE_PROOF_LABEL_KO
    assert result.certified_proof == proof
    assert result.verdict is None

    # Constructing INFEASIBLE_NECESSARY_CONDITION directly without a certified proof is rejected.
    with pytest.raises(ValidationError, match="CertifiedNecessaryProof"):
        VerdictAsymmetry(
            category=VerdictCategory.INFEASIBLE_NECESSARY_CONDITION,
            evidence_level=EvidenceLevelCode.L2,
            evidence_strength=EvidenceStrength.DEDUCTIVE_PROOF,
            is_verdict=True,
            is_weak_evidence=False,
            proves_impossibility=True,
            proves_feasibility_in_model=False,
            label_ko=INFEASIBLE_PROOF_LABEL_KO,
            headline_ko="test",
            summary_ko="test",
            certified_proof=None,
            labels=(ASYMMETRY_PRINCIPLE_LABEL,),
        )

    # Certified proof with required_value <= upper_bound_value is rejected.
    with pytest.raises(ValidationError, match="required_value > upper_bound_value"):
        CertifiedNecessaryProof(
            proof_id="bad-bound",
            theorem_ko="정리",
            evidence_ko="근거",
            required_value=10.0,
            upper_bound_value=20.0,
            unit="J",
            assumptions_ko=("가정 1",),
        )


def test_verdict_asymmetry_certified_proof_contradicting_feasible_witness_raises():
    project = block_on_ramp()
    goal = slid_goal(project)
    verdict = run_verdict(project, goal, n=4, seed=SEED, duration_s=DURATION_S, project_id="ramp", revision=0)
    assert verdict.n_met > 0

    with pytest.raises(ValueError, match="contradiction"):
        classify_verdict_asymmetry(verdict=verdict, certified_proof=_sample_certified_proof())


# --- 5. OUT_OF_MODEL (explicit Korean labels, non-verdict semantics) -----------------------------------------


def test_verdict_asymmetry_out_of_model_non_verdict_semantics_and_forbidden_phrases():
    signal = OutOfModelSignal(
        category=OutOfModelCategory.CFD_AERODYNAMICS,
        code="turbulent_propeller_flow",
        subject="propeller-1",
        detail_ko="프로펠러 난류·공동 유동은 Kinetra 집중 항력 모델 범위 밖이다",
    )
    result = classify_verdict_asymmetry(out_of_model_signals=(signal,))

    assert result.category is VerdictCategory.OUT_OF_MODEL
    assert result.evidence_level is EvidenceLevelCode.NONE_OUT_OF_MODEL
    assert result.evidence_strength is EvidenceStrength.NON_VERDICT_OUT_OF_MODEL
    assert result.is_verdict is False
    assert result.is_weak_evidence is False
    assert result.proves_impossibility is False
    assert result.proves_feasibility_in_model is False
    assert result.skips_simulation is True
    assert result.verdict is None
    assert result.p_success is None and result.ci_low is None and result.ci_high is None
    assert result.ci_method is None and result.platform is None
    assert result.label_ko == OUT_OF_MODEL_LABEL_KO == "모델 밖: 판정할 수 없습니다"
    assert OUT_OF_MODEL_NON_VERDICT_LABEL in result.labels
    assert result.what_model_covers_ko == DEFAULT_MODEL_CAPABILITIES_KO
    for exclusion in DEFAULT_MODEL_EXCLUSIONS_KO:
        assert exclusion in result.what_model_excludes_ko
    for forbidden in FORBIDDEN_OUT_OF_MODEL_PHRASES:
        assert forbidden not in result.headline_ko
        assert forbidden not in result.summary_ko

    # Every OutOfModelCategory has a complete Korean catalog entry.
    assert set(OUT_OF_MODEL_REASON_CATALOG) == set(OutOfModelCategory)


def test_verdict_asymmetry_detects_unsupported_planet_and_multiphysics_assumptions_as_out_of_model():
    # 1) Unsupported planet (e.g. "venus") -> detected without running simulation.
    venus_project = Project.model_validate({"world": {"planet": "venus"}})
    goal = Goal.model_validate({"conditions": [{"kind": "no_break", "id": "intact"}]})

    signals = detect_out_of_model_signals(venus_project, goal)
    assert any(s.category is OutOfModelCategory.UNSUPPORTED_PLANET and s.subject == "venus" for s in signals)

    result = assess_project_verdict(
        venus_project,
        goal,
        n=4,
        seed=SEED,
        duration_s=0.1,
        project_id="venus-test",
        revision=0,
    )
    assert result.category is VerdictCategory.OUT_OF_MODEL
    assert result.is_verdict is False
    assert result.verdict is None

    # 2) Multiphysics assumption (e.g. CFD turbulence / combustion) -> detected as OUT_OF_MODEL.
    cfd_assumption = {
        "key": "cfd_turbulence_drag",
        "label": "난류 CFD 항력 보정",
        "value": {"value": 1.2, "unit": "1", "badge": "declared", "source": SRC},
        "confidence": "low",
        "distribution": {"kind": "fixed"},
    }
    cfd_project = block_on_ramp([cfd_assumption])
    cfd_signals = detect_out_of_model_signals(cfd_project, slid_goal(cfd_project))
    assert any(s.category is OutOfModelCategory.CFD_AERODYNAMICS for s in cfd_signals)

    cfd_result = assess_project_verdict(
        cfd_project,
        slid_goal(cfd_project),
        n=4,
        seed=SEED,
        duration_s=DURATION_S,
        project_id="cfd-test",
        revision=0,
    )
    assert cfd_result.category is VerdictCategory.OUT_OF_MODEL
    assert cfd_result.is_verdict is False
    assert cfd_result.verdict is None
    assert cfd_result.p_success is None


def test_verdict_asymmetry_out_of_model_rejects_verdict_like_wording_on_direct_construction():
    signal = OutOfModelSignal(
        category=OutOfModelCategory.NON_CLASSICAL_EFFECT,
        code="teleport",
        detail_ko="순간이동은 고전 강체 역학 모델 밖이다",
    )
    with pytest.raises(ValidationError, match="verdict wording"):
        VerdictAsymmetry(
            category=VerdictCategory.OUT_OF_MODEL,
            evidence_level=EvidenceLevelCode.NONE_OUT_OF_MODEL,
            evidence_strength=EvidenceStrength.NON_VERDICT_OUT_OF_MODEL,
            is_verdict=False,
            is_weak_evidence=False,
            proves_impossibility=False,
            proves_feasibility_in_model=False,
            skips_simulation=True,
            label_ko=OUT_OF_MODEL_LABEL_KO,
            headline_ko="이 장면은 실현 불가능 판정이다",
            summary_ko="설명",
            out_of_model_signals=(signal,),
            labels=(OUT_OF_MODEL_LABEL_KO,),
        )


def test_verdict_asymmetry_rejects_single_sample_preview_as_verdict():
    project = block_on_ramp()
    goal = slid_goal(project)
    single_sample = run_verdict(project, goal, n=1, seed=SEED, duration_s=DURATION_S, project_id="ramp", revision=0)

    with pytest.raises(ValueError, match=f"n_samples >= {MIN_MONTE_CARLO_SAMPLES}"):
        classify_verdict_asymmetry(verdict=single_sample)

    with pytest.raises(ValueError, match="n must be at least 2"):
        assess_project_verdict(
            project,
            goal,
            n=1,
            seed=SEED,
            duration_s=DURATION_S,
            project_id="ramp",
            revision=0,
        )


# --- 6. Agent RunTools integration (G-02c <-> J-01d) ---------------------------------------------------------


def test_verdict_asymmetry_agent_judge_connects_to_run_tools_for_all_categories():
    project = block_on_ramp()
    goal = slid_goal(project)
    hub = Hub({"ramp": project})
    doc_before = hub.documents["ramp"]
    hash_before = project_hash(doc_before.project)

    # A) FEASIBLE_FOUND via RunTools.call("request_verdict", ...)
    judge_feasible = make_agent_judge(goal, n=4, duration_s=DURATION_S)
    tools = RunTools(hub, "ramp", judge=judge_feasible)
    res = tools.call("request_verdict", {"seed": SEED})

    assert res.ok is True
    assert res.verdict is not None
    assert res.verdict.definition_hash == hash_before
    content = res.verdict.content
    assert content["category"] == "FEASIBLE_FOUND"
    assert content["evidence_level"] == "L2"
    assert content["is_verdict"] is True
    assert content["is_weak_evidence"] is False
    assert content["p_success"] > 0.0
    assert content["n_samples"] == 4
    # Must be read-only (frozen by RunTools) and JSON-serializable.
    with pytest.raises(TypeError):
        content["category"] = "OUT_OF_MODEL"  # type: ignore[index]
    dumped = json.dumps(res.to_json(), ensure_ascii=False)
    assert "FEASIBLE_FOUND" in dumped
    # Hub document was never mutated (C7).
    assert hub.documents["ramp"].revision == doc_before.revision
    assert project_hash(hub.documents["ramp"].project) == hash_before
    assert hub.documents["ramp"].verdict is VerdictState.NONE

    # B) NOT_FOUND_IN_BUDGET via RunTools
    judge_weak = make_agent_judge(_unreachable_goal(project), n=3, duration_s=0.05)
    res_weak = RunTools(hub, "ramp", judge=judge_weak).call("request_verdict", {"seed": SEED})
    assert res_weak.ok is True and res_weak.verdict is not None
    assert res_weak.verdict.content["category"] == "NOT_FOUND_IN_BUDGET"
    assert res_weak.verdict.content["is_weak_evidence"] is True
    assert res_weak.verdict.content["proves_impossibility"] is False

    # C) OUT_OF_MODEL via RunTools (explicit boundary signal)
    oom_signal = OutOfModelSignal(
        category=OutOfModelCategory.COMBUSTION_CHEMISTRY,
        code="solid_propellant_combustion",
        detail_ko="고체 추진제 연소 화학 반응은 Kinetra 모델 밖이다",
    )
    judge_oom = make_agent_judge(goal, n=4, duration_s=DURATION_S, declared_out_of_model=(oom_signal,))
    res_oom = RunTools(hub, "ramp", judge=judge_oom).call("request_verdict", {"seed": SEED})
    assert res_oom.ok is True and res_oom.verdict is not None
    assert res_oom.verdict.content["category"] == "OUT_OF_MODEL"
    assert res_oom.verdict.content["is_verdict"] is False
    assert res_oom.verdict.content["verdict"] is None
    assert res_oom.verdict.content["p_success"] is None
    assert res_oom.verdict.content["label_ko"] == OUT_OF_MODEL_LABEL_KO

    # D) INFEASIBLE_NECESSARY_CONDITION via RunTools (certified proof provider)
    judge_proof = make_agent_judge(
        _unreachable_goal(project),
        n=4,
        duration_s=DURATION_S,
        certified_proof_provider=lambda _req: _sample_certified_proof(),
    )
    res_proof = RunTools(hub, "ramp", judge=judge_proof).call("request_verdict", {"seed": SEED})
    assert res_proof.ok is True and res_proof.verdict is not None
    assert res_proof.verdict.content["category"] == "INFEASIBLE_NECESSARY_CONDITION"
    assert res_proof.verdict.content["proves_impossibility"] is True
    assert res_proof.verdict.content["is_weak_evidence"] is False


# --- 7. Static hygiene: no hardcoded gravity or liquid-density literals --------------------------------------


def test_verdict_asymmetry_module_has_no_hardcoded_gravity_or_liquid_density_literals():
    src = Path(__file__).resolve().parents[1] / "src" / "kinetra_judge" / "asymmetry.py"
    text = src.read_text(encoding="utf-8")
    banned_tokens = ("9.81", "9.80665", "3.72", "3.71", "3.73", "1.62", "998.2", "1025", "1026")
    for token in banned_tokens:
        assert token not in text, f"unexpected physics literal {token!r} in {src.name}"
