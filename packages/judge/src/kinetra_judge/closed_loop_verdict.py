"""HW-04b (#357): Hardware closed-loop re-verdict (`packages/judge/src/kinetra_judge/closed_loop_verdict.py`).

    apply_closed_loop_mass(project, report, ...) -> ClosedLoopProjectUpdate
    run_closed_loop_verdict(project, goal, ..., mass_gap_report=...) -> ClosedLoopVerdictReport
    run_rocket_car_legacy_closed_loop_regression(...) -> RocketCarLegacyClosedLoopRegression
    closed_loop_verdict_to_json(report) -> str

Implements the S2 hardware closed-loop re-verdict specified in `docs/plan/studio-plan.md` §15.4 and
issue #357 (`[HW-04b] 폐루프 재판정`):

1. **No double-counting of already-modeled declared / estimate mass (V1 / V5 / studio-plan §15.4)**:
   - Consumes a `MassGapReport` (HW-04a, `kinetra_engine.export.mass_gap.compute_mass_gap_report`)
     or computes one automatically for the project.
   - Declared (`사용자 선언`) and estimated (`추정`) masses that are already part of `Project`
     instances are reported as provenance ratios ONLY and are **never added again** in closed-loop
     re-verdict.
   - The updated closed-loop project applies strictly:
     (a) per-instance CAD / real-catalog reference mass adjustments (`reference_mass_kg - conceptual_mass_kg`
         for each exportable instance whose `MassGapReport` entry differs from its conceptual mass), AND
     (b) the net incremental mass of **unmodeled hardware** (`fasteners`, `brackets`, `wiring` from
         `report.unmodeled_hardware.total_estimated_mass_kg`, or an explicit positive caller override
         such as the legacy-v0 roadster +175.2 kg regression case) allocated cleanly without double-counting.
   - Total closed-loop mass satisfies the exact conservation identity:
         `after_total_mass_kg == before_total_mass_kg + applied_reference_delta_kg + applied_unmodeled_delta_kg`
     and when reference masses equal conceptual masses (`applied_reference_delta_kg == 0`),
         `after_total_mass_kg == before_total_mass_kg + net_unmodeled_mass_delta_kg`.
   - Combat parts (`export_policy="game_only"`) and visual-only GLB meshes (`export_policy="visual_only"`)
     are never modified or included in hardware mass adjustments (`docs/process/combat-safety-line.md`).

2. **Real MuJoCo Monte Carlo verdict before & after with identical budget, seed, and H1 PlatformTag**:
   - Runs `kinetra_judge.mc.run_verdict` (real MuJoCo `PreviewRun`, `RunKind.VERDICT_SAMPLE`, `n >= 2`)
     on the original project (`before`) and on the hardware-mass-updated project (`after`) using the
     **exact same** `n_samples`, `seed`, `duration_s`, `goal`, and engine build.
   - Verifies that both verdicts carry matching 8-component `PlatformTag` (A0-05 H1/H2), records the
     shared budget/seed contract explicitly (`SameBudgetSeedDisclosure`), and reports side-by-side:
     * `VerdictCategory` (`FEASIBLE_FOUND` / `NOT_FOUND_IN_BUDGET`),
     * `ClosedLoopTransition` (`WITNESS_RETAINED` / `WITNESS_LOST_WEAK_EVIDENCE` /
       `WITNESS_GAINED` / `STILL_NOT_FOUND_WEAK_EVIDENCE` / `UNDETERMINED`),
     * `p_success` before/after and shift (`delta_p_success`, `delta_p_success_pp`),
     * 95% Wilson CI before/after and CI overlap / shift (`ci_low`, `ci_high`, `delta_ci_low`, `delta_ci_high`).
   - Whenever the after-verdict loses its feasible witness (`FEASIBLE_FOUND` -> `NOT_FOUND_IN_BUDGET`)
     or remains `NOT_FOUND_IN_BUDGET`, it is explicitly marked `is_weak_evidence = True`,
     `proves_impossibility = False`, and labelled `"약한 증거"` — never `"불가능 증명"`.

3. **J-05 Rocket Car legacy-v0 closed-loop regression (HW-04b DoD #3, #4)**:
   - Applies the legacy-v0 designed hardware mass (`+175.17596623759584 kg`, of which `55.5 kg` is
     estimated) as the net unmodeled hardware mass increment on top of the J-05 `RocketCarFixture`
     (`1300.0 kg -> 1475.1759662375958 kg`) and runs before/after MuJoCo Monte Carlo verdicts with
     the same seed (`20260001`) and sample budget (`n = 12`).
   - Records exact provenance for every legacy-v0 reference figure:
     * `legacy-v0:apps/web/public/demo/roadster/design.json` (`totals.mass_added_kg = 175.17596623759584`,
       `totals.mass_estimated_kg = 55.5`, `closed_loop[0]`, `closed_loop[1]`),
     * `legacy-v0:apps/web/public/demo/roadster/scenario.json` (8 kN variant `verdict.feasibility`:
       `p_success = 0.152`, 95% Wilson CI `[0.12319239267380164, 0.18611414828743875]`, `n = 500`).
   - Reports explicit numeric differences between the new J-05 closed-loop result and legacy-v0
     (marked strictly `is_reproduction_check = False` per A0-05 H1 because legacy-v0 lacks a `PlatformTag`).

4. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a)**:
   - All planet physics come exclusively from `kinetra_core.load_body` via `run_verdict`.
"""

from __future__ import annotations

import json
import math
from collections.abc import Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    DesignSpec,
    Instance,
    InstanceParameterBinding,
    Material,
    MaterialPropertyBinding,
    PartDef,
    PartRole,
    PlatformTag,
    Project,
    Source,
    Unit,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core.frames import MAX_SEED
from kinetra_engine.export.mass_gap import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    CLOSED_LOOP_NO_DOUBLE_COUNT_RULE,
    MassGapReport,
    MassGapThresholds,
    PartMassGapEntry,
    ReferenceMassSpec,
    UnmodeledHardwareConfig,
    compute_mass_gap_report,
)
from kinetra_engine.parts import PartCache, assembly_mass, tank_supply
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .asymmetry import (
    ASYMMETRY_PRINCIPLE_LABEL,
    MIN_MONTE_CARLO_SAMPLES,
    NOT_FOUND_WEAK_EXPLANATION_KO,
    NOT_FOUND_WEAK_LABEL_KO,
    VerdictAsymmetry,
    VerdictCategory,
    classify_verdict_asymmetry,
)
from .goal import Goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    Verdict,
    run_verdict,
)
from .rocket_car_fixture import (
    DEFAULT_DURATION_S as ROCKET_CAR_DEFAULT_DURATION_S,
    DEFAULT_N_SAMPLES as ROCKET_CAR_DEFAULT_N_SAMPLES,
    DEFAULT_SEED as ROCKET_CAR_DEFAULT_SEED,
    LEGACY_COMPARISON_ONLY_LABEL,
    LEGACY_DIFFERENCE_CAUSES,
    LEGACY_ROCKET_CAR_RECORD,
    RocketCarFixture,
)

CLOSED_LOOP_VERDICT_SCHEMA_VERSION = "1.0.0"

SAME_BUDGET_AND_SEED_LABEL_TEMPLATE = (
    "동일 예산·시드 재판정(HW-04b): 전후 판정 모두 같은 몬테카를로 표본 수(n={n_samples}), "
    "같은 시드(seed={seed}), 같은 시뮬레이션 시간(duration_s={duration_s:g} s), 같은 시간 간격"
    "(timestep_s={timestep_s:g} s) 및 같은 플랫폼 태그에서 실행했다"
)

WEAK_EVIDENCE_LOSS_LABEL = (
    "약한 증거(NOT_FOUND_IN_BUDGET): 하드웨어 질량 반영 뒤 주어진 표본·탐색 예산 안에서 "
    "성공 사례를 찾지 못했다. 이는 약한 증거이며 불가능의 증명이 아니다"
)

WITNESS_RETAINED_LABEL = (
    "성공 사례 유지(FEASIBLE_FOUND -> FEASIBLE_FOUND): 하드웨어 질량 반영 뒤에도 "
    "동일 예산·시드에서 성공 표본이 유지됐다 (실물 검증 아님, 모델 내 결과)"
)

WITNESS_GAINED_LABEL = (
    "성공 사례 발견(NOT_FOUND_IN_BUDGET -> FEASIBLE_FOUND): 하드웨어 질량 반영 뒤 "
    "동일 예산·시드에서 성공 표본이 발견됐다 (모델 내 결과)"
)

STILL_NOT_FOUND_WEAK_LABEL = (
    "약한 증거 유지(NOT_FOUND_IN_BUDGET -> NOT_FOUND_IN_BUDGET): 하드웨어 질량 반영 전후 모두 "
    "주어진 예산 안에서 성공 사례를 찾지 못했다. 불가능의 증명이 아닌 약한 증거다"
)

UNVERIFIED_CLOSED_LOOP_LABEL = (
    "실물 검증 없음(L2 시뮬레이션 폐루프): 반영된 미모델 하드웨어 질량은 [추정] 값이며 실측 질량이 아니다"
)

LEGACY_ROADSTER_DESIGN_ARTIFACT = "apps/web/public/demo/roadster/design.json"
LEGACY_ROADSTER_SCENARIO_ARTIFACT = "apps/web/public/demo/roadster/scenario.json"
LEGACY_ROADSTER_MASS_ADDED_KG = 175.17596623759584
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `totals.mass_added_kg`."""
LEGACY_ROADSTER_MASS_ESTIMATED_KG = 55.5
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `totals.mass_estimated_kg`."""
LEGACY_ROADSTER_BASE_MASS_KG = 1300.0
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `closed_loop[0].mass_kg`."""
LEGACY_ROADSTER_AFTER_MASS_KG = 1475.1759662375957
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `closed_loop[1].mass_kg`."""
LEGACY_ROADSTER_BEFORE_EVALS = 117087
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `closed_loop[0].n_evals`."""
LEGACY_ROADSTER_AFTER_EVALS = 75063
"""`legacy-v0:apps/web/public/demo/roadster/design.json` -> `closed_loop[1].n_evals`."""

_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]

_MASS_DELTA_EPS_KG = 1e-12


class ClosedLoopVerdictError(ValueError):
    """Raised when closed-loop mass application or re-verdict invariants fail."""


class ClosedLoopTransition(StrEnum):
    """Outcome transition between the before- and after-hardware-mass Monte Carlo verdicts."""

    WITNESS_RETAINED = "witness_retained"
    """`FEASIBLE_FOUND` -> `FEASIBLE_FOUND`: feasible witness survived hardware mass update."""

    WITNESS_LOST_WEAK_EVIDENCE = "witness_lost_weak_evidence"
    """`FEASIBLE_FOUND` -> `NOT_FOUND_IN_BUDGET`: witness lost in budget (weak evidence, NOT impossibility proof)."""

    WITNESS_GAINED = "witness_gained"
    """`NOT_FOUND_IN_BUDGET` -> `FEASIBLE_FOUND`: witness appeared after hardware mass adjustment."""

    STILL_NOT_FOUND_WEAK_EVIDENCE = "still_not_found_weak_evidence"
    """`NOT_FOUND_IN_BUDGET` -> `NOT_FOUND_IN_BUDGET`: weak evidence before and after."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class InstanceMassAdjustment(_Strict):
    """Exact mass adjustment applied to one exportable instance during closed-loop re-verdict."""

    instance_id: str
    part_id: str
    mechanism: Literal["mass_parameter", "material_density"]
    before_mass_kg: _NON_NEGATIVE_FINITE
    reference_delta_kg: _FINITE
    unmodeled_delta_kg: _NON_NEGATIVE_FINITE
    total_delta_kg: _FINITE
    after_mass_kg: _POSITIVE_FINITE
    adjusted_assumptions: tuple[str, ...] = ()
    badge: Badge
    source_ref: str


class ClosedLoopMassAccounting(_Strict):
    """Strict mass conservation accounting proving no double-counting of declared/estimate mass."""

    before_dry_mass_kg: _NON_NEGATIVE_FINITE
    before_propellant_mass_kg: _NON_NEGATIVE_FINITE
    before_total_mass_kg: _NON_NEGATIVE_FINITE
    already_modeled_declared_mass_kg: _NON_NEGATIVE_FINITE
    already_modeled_estimate_mass_kg: _NON_NEGATIVE_FINITE
    already_modeled_weak_ratio: _NON_NEGATIVE_FINITE
    applied_reference_delta_kg: _FINITE
    applied_unmodeled_delta_kg: _NON_NEGATIVE_FINITE
    unmodeled_estimated_portion_kg: _NON_NEGATIVE_FINITE
    total_net_mass_delta_kg: _FINITE
    after_dry_mass_kg: _NON_NEGATIVE_FINITE
    after_propellant_mass_kg: _NON_NEGATIVE_FINITE
    after_total_mass_kg: _NON_NEGATIVE_FINITE
    double_counted_declared_mass_kg: Literal[0.0] = 0.0
    no_double_count_rule: str = CLOSED_LOOP_NO_DOUBLE_COUNT_RULE
    adjustments: tuple[InstanceMassAdjustment, ...]

    @model_validator(mode="after")
    def _verify_mass_conservation(self) -> "ClosedLoopMassAccounting":
        expected_delta = self.applied_reference_delta_kg + self.applied_unmodeled_delta_kg
        if not math.isclose(self.total_net_mass_delta_kg, expected_delta, rel_tol=1e-9, abs_tol=1e-9):
            raise ValueError(
                f"total_net_mass_delta_kg ({self.total_net_mass_delta_kg}) must equal "
                f"applied_reference_delta_kg + applied_unmodeled_delta_kg ({expected_delta})"
            )
        expected_after = self.before_total_mass_kg + self.total_net_mass_delta_kg
        if not math.isclose(self.after_total_mass_kg, expected_after, rel_tol=1e-9, abs_tol=1e-9):
            raise ValueError(
                f"after_total_mass_kg ({self.after_total_mass_kg}) must equal "
                f"before_total_mass_kg + total_net_mass_delta_kg ({expected_after})"
            )
        return self


class ClosedLoopProjectUpdate(_Strict):
    """Result of applying a `MassGapReport` to a `Project` without mutating the original."""

    before_project_hash: str
    after_project_hash: str
    updated_project: Project
    accounting: ClosedLoopMassAccounting
    unmodeled_mass_source_ref: str
    unmodeled_mass_badge: Badge = Badge.ESTIMATE


class SameBudgetSeedDisclosure(_Strict):
    """Explicit proof that before and after verdicts used identical Monte Carlo budget, seed, and platform."""

    same_n_samples: Literal[True] = True
    same_seed: Literal[True] = True
    same_duration_s: Literal[True] = True
    same_timestep_s: Literal[True] = True
    same_goal_hash: Literal[True] = True
    same_platform: Literal[True] = True
    n_samples: int = Field(strict=True, ge=MIN_MONTE_CARLO_SAMPLES)
    seed: int = Field(strict=True, ge=0, le=MAX_SEED)
    duration_s: _POSITIVE_FINITE
    timestep_s: _POSITIVE_FINITE
    goal_hash: str
    platform: PlatformTag
    statement_ko: str


class VerdictSnapshot(_Strict):
    """Side-by-side summary of one Monte Carlo verdict (before or after hardware mass update)."""

    stage: Literal["before", "after"]
    project_hash: str
    total_mass_kg: _NON_NEGATIVE_FINITE
    category: VerdictCategory
    is_weak_evidence: bool
    proves_impossibility: bool
    n_samples: int = Field(strict=True, ge=MIN_MONTE_CARLO_SAMPLES)
    n_met: int = Field(strict=True, ge=0)
    n_failed: int = Field(strict=True, ge=0)
    n_undetermined: int = Field(strict=True, ge=0)
    p_success: float | None
    ci_low: float | None
    ci_high: float | None
    ci_method: Literal["wilson_95"] = "wilson_95"
    platform: PlatformTag
    label_ko: str
    verdict: Verdict
    asymmetry: VerdictAsymmetry


class ClosedLoopShiftSummary(_Strict):
    """Side-by-side numeric comparison of before vs after Monte Carlo verdicts."""

    transition: ClosedLoopTransition
    witness_retained: bool
    witness_lost: bool
    after_is_weak_evidence: bool
    after_proves_impossibility: Literal[False] = False
    before_category: VerdictCategory
    after_category: VerdictCategory
    before_p_success: float | None
    after_p_success: float | None
    delta_p_success: float | None
    delta_p_success_pp: float | None
    before_ci_low: float | None
    before_ci_high: float | None
    after_ci_low: float | None
    after_ci_high: float | None
    delta_ci_low: float | None
    delta_ci_high: float | None
    ci_overlaps: bool
    headline_ko: str
    weak_evidence_notice_ko: str | None = None


class ClosedLoopVerdictReport(_Strict):
    """Complete deterministic HW-04b closed-loop re-verdict report."""

    schema_version: str = CLOSED_LOOP_VERDICT_SCHEMA_VERSION
    planet: str
    mass_gap: MassGapReport
    accounting: ClosedLoopMassAccounting
    budget_and_seed: SameBudgetSeedDisclosure
    before: VerdictSnapshot
    after: VerdictSnapshot
    shift: ClosedLoopShiftSummary
    labels: tuple[str, ...]


class LegacyRoadsterClosedLoopSource(_Strict):
    """Exact provenance for the legacy-v0 roadster closed-loop reference numbers (HW-04b DoD #3, #4)."""

    git_tag: Literal["legacy-v0"] = "legacy-v0"
    design_artifact_path: str = LEGACY_ROADSTER_DESIGN_ARTIFACT
    design_fields: tuple[str, ...] = (
        "totals.mass_added_kg",
        "totals.mass_estimated_kg",
        "closed_loop[0]",
        "closed_loop[1]",
    )
    scenario_artifact_path: str = LEGACY_ROADSTER_SCENARIO_ARTIFACT
    scenario_fields: tuple[str, ...] = ("variants[value=8000].verdict.feasibility",)
    base_mass_kg: float = LEGACY_ROADSTER_BASE_MASS_KG
    mass_added_kg: float = LEGACY_ROADSTER_MASS_ADDED_KG
    mass_estimated_kg: float = LEGACY_ROADSTER_MASS_ESTIMATED_KG
    after_mass_kg: float = LEGACY_ROADSTER_AFTER_MASS_KG
    before_status: Literal["FEASIBLE_FOUND"] = "FEASIBLE_FOUND"
    before_p_success: float = LEGACY_ROCKET_CAR_RECORD.p_success
    before_ci_low: float = LEGACY_ROCKET_CAR_RECORD.ci_low
    before_ci_high: float = LEGACY_ROCKET_CAR_RECORD.ci_high
    before_n_samples: int = LEGACY_ROCKET_CAR_RECORD.n_samples
    before_n_evals: int = LEGACY_ROADSTER_BEFORE_EVALS
    after_status: Literal["NOT_FOUND_IN_BUDGET"] = "NOT_FOUND_IN_BUDGET"
    after_p_success: float = 0.0
    after_ci_low: float = 0.0
    after_ci_high: float = 1.0
    after_n_samples: int = 0
    after_n_evals: int = LEGACY_ROADSTER_AFTER_EVALS
    platform: None = None
    """Legacy-v0 recorded no A0-05 PlatformTag; comparison reference only, never a reproduction baseline."""
    provenance_note_ko: str = (
        "이 값은 legacy-v0 태그의 apps/web/public/demo/roadster/design.json"
        "(totals.mass_added_kg, totals.mass_estimated_kg, closed_loop)과 "
        "apps/web/public/demo/roadster/scenario.json(8 kN 변형의 verdict.feasibility)에서 읽은 "
        "과거 산출물이며, 새 구조의 회귀 기준은 J-05(rocket_car_fixture)와 HW-04b가 다시 계산해 고정한 값이다."
    )


LEGACY_ROADSTER_CLOSED_LOOP_SOURCE = LegacyRoadsterClosedLoopSource()


class RocketCarLegacyClosedLoopDiff(_Strict):
    """Numeric differences between the new J-05 closed-loop verdict and legacy-v0 roadster closed-loop."""

    is_reproduction_check: Literal[False] = False
    legacy: LegacyRoadsterClosedLoopSource = LEGACY_ROADSTER_CLOSED_LOOP_SOURCE
    new_before_mass_kg: _NON_NEGATIVE_FINITE
    new_after_mass_kg: _NON_NEGATIVE_FINITE
    mass_added_diff_kg: _FINITE
    before_p_success_diff: float | None
    before_p_success_diff_pp: float | None
    before_ci_low_diff: float | None
    before_ci_high_diff: float | None
    after_p_success_diff: float | None
    after_p_success_diff_pp: float | None
    after_ci_high_diff: float | None
    before_n_samples_diff: int
    after_n_samples_diff: int
    both_before_feasible: bool
    both_after_not_found_in_budget: bool
    new_platform: PlatformTag
    causes: tuple[str, ...]
    labels: tuple[str, ...]


class RocketCarLegacyClosedLoopRegression(_Strict):
    """J-05 rocket car closed-loop re-verdict report paired with its numeric legacy-v0 comparison."""

    report: ClosedLoopVerdictReport
    legacy_diff: RocketCarLegacyClosedLoopDiff


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _dedupe(items: Sequence[str]) -> tuple[str, ...]:
    seen: set[str] = set()
    out: list[str] = []
    for item in items:
        if item not in seen:
            seen.add(item)
            out.append(item)
    return tuple(out)


def _compute_project_masses(project: Project, *, cache: PartCache | None = None) -> tuple[float, float, float]:
    """Return `(dry_mass_kg, propellant_mass_kg, total_mass_kg)` for all shaped instances in `project`."""
    design = project.design
    parts_by_id = {p.id: p for p in design.parts}
    shaped_instances = tuple(inst for inst in design.instances if parts_by_id[inst.part].shape is not None)
    shaped_design = DesignSpec(
        materials=design.materials,
        parts=design.parts,
        instances=shaped_instances,
    )
    am = assembly_mass(shaped_design, cache=cache)
    dry_mass = _clean_zero(am.total.value)

    prop_masses: list[float] = []
    for inst in design.instances:
        part = parts_by_id[inst.part]
        if part.role is PartRole.TANK:
            overrides = {p.name: p for p in inst.parameters}
            sup = tank_supply(part, overrides)
            prop_masses.append(_clean_zero(sup.capacity.value))
    prop_mass = _clean_zero(math.fsum(prop_masses))
    total_mass = _clean_zero(math.fsum((dry_mass, prop_mass)))
    return dry_mass, prop_mass, total_mass


def _choose_unmodeled_target(
    entries: Sequence[PartMassGapEntry],
    parts_by_id: dict[str, PartDef],
    target_instance_id: str | None,
) -> PartMassGapEntry:
    """Pick the single exportable host instance receiving net unmodeled hardware mass."""
    if not entries:
        raise ClosedLoopVerdictError(
            "cannot apply unmodeled hardware mass: project has no exportable instances"
        )
    if target_instance_id is not None:
        match = next((e for e in entries if e.instance_id == target_instance_id), None)
        if match is None:
            raise ClosedLoopVerdictError(
                f"unmodeled_target_instance {target_instance_id!r} is not an exportable instance in MassGapReport"
            )
        return match

    # Prefer structural (role is None) heaviest exportable instance; fall back to heaviest exportable instance.
    structural = [e for e in entries if parts_by_id[e.part_id].role is None]
    pool = structural if structural else list(entries)
    return max(pool, key=lambda e: (e.reference_mass_kg, -entries.index(e)))


def _shift_assumption_for_delta(
    assumption_dict: dict[str, Any],
    *,
    new_nominal: float,
    delta: float,
    new_badge: Badge,
    reason_ref: str,
) -> None:
    """Shift a bound assumption's nominal value and distribution support by `delta` cleanly."""
    val = assumption_dict["value"]
    val["value"] = new_nominal
    if new_badge is Badge.ESTIMATE:
        val["badge"] = Badge.ESTIMATE.value
        val["source"] = {"ref": reason_ref[:500]}

    dist = assumption_dict["distribution"]
    kind = dist["kind"]
    if kind == "uniform":
        dist["low"] = max(1e-9, float(dist["low"]) + delta)
        dist["high"] = max(dist["low"], float(dist["high"]) + delta)
        if not (dist["low"] <= new_nominal <= dist["high"]):
            dist["low"] = min(dist["low"], new_nominal)
            dist["high"] = max(dist["high"], new_nominal)
    elif kind == "normal":
        dist["mean"] = float(dist["mean"]) + delta
        if dist.get("clip_low") is not None:
            dist["clip_low"] = max(1e-9, float(dist["clip_low"]) + delta)
            if new_nominal < dist["clip_low"]:
                dist["clip_low"] = new_nominal
        if dist.get("clip_high") is not None:
            dist["clip_high"] = float(dist["clip_high"]) + delta
            if new_nominal > dist["clip_high"]:
                dist["clip_high"] = new_nominal


def _scale_assumption_for_ratio(
    assumption_dict: dict[str, Any],
    *,
    new_nominal: float,
    scale: float,
    new_badge: Badge,
    reason_ref: str,
) -> None:
    """Scale a material-density-bound assumption's nominal and distribution support by `scale`."""
    val = assumption_dict["value"]
    val["value"] = new_nominal
    if new_badge is Badge.ESTIMATE:
        val["badge"] = Badge.ESTIMATE.value
        val["source"] = {"ref": reason_ref[:500]}

    dist = assumption_dict["distribution"]
    kind = dist["kind"]
    if kind == "uniform":
        dist["low"] = max(1e-9, float(dist["low"]) * scale)
        dist["high"] = max(dist["low"], float(dist["high"]) * scale)
        if not (dist["low"] <= new_nominal <= dist["high"]):
            dist["low"] = min(dist["low"], new_nominal)
            dist["high"] = max(dist["high"], new_nominal)
    elif kind == "normal":
        dist["mean"] = float(dist["mean"]) * scale
        dist["std"] = float(dist["std"]) * scale
        if dist.get("clip_low") is not None:
            dist["clip_low"] = max(1e-9, float(dist["clip_low"]) * scale)
            if new_nominal < dist["clip_low"]:
                dist["clip_low"] = new_nominal
        if dist.get("clip_high") is not None:
            dist["clip_high"] = float(dist["clip_high"]) * scale
            if new_nominal > dist["clip_high"]:
                dist["clip_high"] = new_nominal


def apply_closed_loop_mass(
    project: Project,
    report: MassGapReport,
    *,
    unmodeled_mass_override_kg: float | None = None,
    unmodeled_estimated_portion_kg: float | None = None,
    unmodeled_source_ref: str | None = None,
    unmodeled_target_instance: str | None = None,
    apply_reference_deltas: bool = True,
    cache: PartCache | None = None,
) -> ClosedLoopProjectUpdate:
    """Return a validated closed-loop copy of `project` updated from `report` without double-counting.

    Rules enforced (HW-04b DoD #1, #2; `studio-plan.md` §15.4):
    - `project` is never mutated.
    - `report.project_hash` must match `project_hash(canonical_order(project))`.
    - Already-modeled `Badge.DECLARED` and `Badge.ESTIMATE` masses inside `project` are NEVER added
      a second time (`double_counted_declared_mass_kg == 0.0`).
    - When `apply_reference_deltas=True` (default), each exportable instance whose `MassGapReport`
      `reference_mass_kg` differs from `conceptual_mass_kg` is updated to `reference_mass_kg`.
    - Net unmodeled hardware mass (`report.unmodeled_hardware.total_estimated_mass_kg`, or
      `unmodeled_mass_override_kg` when explicitly supplied, e.g. the legacy-v0 +175.18 kg regression)
      is added once to a single exportable host instance (by default the heaviest structural exportable
      instance, or `unmodeled_target_instance`).
    - For a `mass_parameter` part, the instance parameter override is updated (and the part parameter's
      `max` bound is expanded cleanly if required, plus any `InstanceParameterBinding` assumption row
      is shifted by the exact same delta so Monte Carlo sampling preserves its relative spread around
      the new nominal mass).
    - For a material-density-derived part (no `mass_parameter`), a dedicated closed-loop material copy
      is created for that instance with effective density scaled by `after_mass_kg / before_mass_kg`
      so sibling instances sharing the original material are never distorted (and any
      `MaterialPropertyBinding` on density is preserved).
    - Combat (`game_only`) and visual-only (`visual_only`) instances are untouched.
    """
    require_complete(project, BlockedOperation.VERDICT)
    ordered = canonical_order(project)
    before_hash = project_hash(ordered)
    if report.project_hash != before_hash:
        raise ClosedLoopVerdictError(
            f"MassGapReport.project_hash ({report.project_hash}) does not match project ({before_hash})"
        )

    if unmodeled_mass_override_kg is not None:
        if (
            isinstance(unmodeled_mass_override_kg, bool)
            or not isinstance(unmodeled_mass_override_kg, (int, float))
            or not math.isfinite(unmodeled_mass_override_kg)
            or unmodeled_mass_override_kg < 0.0
        ):
            raise ClosedLoopVerdictError(
                f"unmodeled_mass_override_kg must be a non-negative finite number, got {unmodeled_mass_override_kg!r}"
            )
        unmodeled_delta_total = _clean_zero(float(unmodeled_mass_override_kg))
        est_portion = (
            _clean_zero(float(unmodeled_estimated_portion_kg))
            if unmodeled_estimated_portion_kg is not None
            else unmodeled_delta_total
        )
        if est_portion < 0.0 or est_portion > unmodeled_delta_total + 1e-9:
            raise ClosedLoopVerdictError(
                f"unmodeled_estimated_portion_kg ({est_portion}) must lie in [0, {unmodeled_delta_total}]"
            )
        um_source = (
            unmodeled_source_ref
            or f"HW-04b caller-supplied net unmodeled hardware mass increment (+{unmodeled_delta_total:.4f} kg)"
        )
    else:
        unmodeled_delta_total = _clean_zero(report.unmodeled_hardware.total_estimated_mass_kg)
        est_portion = unmodeled_delta_total
        um_source = report.unmodeled_hardware.source_ref

    before_dry, before_prop, before_total = _compute_project_masses(ordered, cache=cache)
    parts_by_id = {p.id: p for p in ordered.design.parts}

    # Determine target instance for net unmodeled hardware mass.
    unmodeled_target: PartMassGapEntry | None = None
    if unmodeled_delta_total > _MASS_DELTA_EPS_KG:
        unmodeled_target = _choose_unmodeled_target(report.parts, parts_by_id, unmodeled_target_instance)
    elif unmodeled_target_instance is not None:
        # Validate target exists even when unmodeled delta is zero.
        _choose_unmodeled_target(report.parts, parts_by_id, unmodeled_target_instance)

    data = ordered.model_dump(mode="json")
    part_idx_by_id = {p["id"]: i for i, p in enumerate(data["design"]["parts"])}
    inst_idx_by_id = {inst["id"]: i for i, inst in enumerate(data["design"]["instances"])}
    mat_idx_by_id = {m["id"]: i for i, m in enumerate(data["design"]["materials"])}
    existing_mat_ids = set(mat_idx_by_id)

    adjustments: list[InstanceMassAdjustment] = []
    applied_ref_deltas: list[float] = []
    applied_um_deltas: list[float] = []

    for entry in report.parts:
        ref_delta = _clean_zero(entry.delta_mass_kg) if apply_reference_deltas else 0.0
        um_delta = (
            unmodeled_delta_total
            if unmodeled_target is not None and entry.instance_id == unmodeled_target.instance_id
            else 0.0
        )
        total_delta = _clean_zero(ref_delta + um_delta)
        if abs(total_delta) <= _MASS_DELTA_EPS_KG:
            continue

        after_inst_mass = _clean_zero(entry.conceptual_mass_kg + total_delta)
        if after_inst_mass <= 0.0:
            raise ClosedLoopVerdictError(
                f"closed-loop mass for instance {entry.instance_id!r} became non-positive ({after_inst_mass} kg)"
            )

        part = parts_by_id[entry.part_id]
        inst_dict = data["design"]["instances"][inst_idx_by_id[entry.instance_id]]
        part_dict = data["design"]["parts"][part_idx_by_id[entry.part_id]]

        # Determine provenance badge & source for this closed-loop adjustment.
        if um_delta > _MASS_DELTA_EPS_KG:
            adj_badge = Badge.ESTIMATE
            adj_source_ref = (
                f"HW-04b closed-loop mass for {entry.instance_id}: conceptual {entry.conceptual_mass_kg:.4f} kg "
                f"+ ref_delta {ref_delta:+.4f} kg + unmodeled_hw {um_delta:+.4f} kg ({um_source})"
            )[:500]
            adj_source_dict: dict[str, Any] = {"ref": adj_source_ref}
        else:
            adj_badge = entry.reference_badge if entry.reference_badge is not Badge.SIM else Badge.ESTIMATE
            adj_source_ref = (
                f"HW-04b closed-loop CAD/catalog reference mass for {entry.instance_id}: "
                f"{entry.conceptual_mass_kg:.4f} kg -> {after_inst_mass:.4f} kg ({entry.reference_source_ref})"
            )[:500]
            adj_source_dict = {"ref": adj_source_ref}
            if adj_badge is Badge.CITE:
                adj_source_dict["locator"] = f"mass_gap:{entry.instance_id}"
            elif adj_badge is Badge.DECLARED:
                adj_source_dict["declared_by"] = "kinetra-judge-hw04b"

        adjusted_assumption_keys: list[str] = []

        if part.mass_parameter is not None:
            mp_name = part.mass_parameter
            # Ensure PartDef parameter range accommodates the updated mass (plus any shifted assumption support).
            pdef_dict = next(p for p in part_dict["parameters"] if p["name"] == mp_name)
            p_min = float(pdef_dict["min"]["value"])
            p_max = float(pdef_dict["max"]["value"])

            # Check if an assumption is bound to this (instance, mass_parameter).
            required_min = after_inst_mass
            required_max = after_inst_mass
            for a_dict in data["assumptions"]["assumptions"]:
                binding = a_dict.get("binding")
                if (
                    binding is not None
                    and binding.get("kind") == "instance_parameter"
                    and binding.get("instance") == entry.instance_id
                    and binding.get("parameter") == mp_name
                ):
                    _shift_assumption_for_delta(
                        a_dict,
                        new_nominal=after_inst_mass,
                        delta=total_delta,
                        new_badge=adj_badge,
                        reason_ref=adj_source_ref,
                    )
                    adjusted_assumption_keys.append(a_dict["key"])
                    d = a_dict["distribution"]
                    if d["kind"] == "uniform":
                        required_min = min(required_min, float(d["low"]))
                        required_max = max(required_max, float(d["high"]))
                    elif d["kind"] == "normal":
                        if d.get("clip_low") is not None:
                            required_min = min(required_min, float(d["clip_low"]))
                        if d.get("clip_high") is not None:
                            required_max = max(required_max, float(d["clip_high"]))

            if required_min < p_min:
                pdef_dict["min"]["value"] = max(1e-9, required_min * 0.99)
                pdef_dict["min"]["badge"] = Badge.ESTIMATE.value
                pdef_dict["min"]["source"] = {"ref": f"HW-04b expanded lower bound for {mp_name}"}
            if required_max > p_max:
                pdef_dict["max"]["value"] = required_max * 1.05
                pdef_dict["max"]["badge"] = Badge.ESTIMATE.value
                pdef_dict["max"]["source"] = {"ref": f"HW-04b expanded upper bound for {mp_name}"}

            param_entry = {
                "name": mp_name,
                "value": after_inst_mass,
                "unit": Unit.KG.value,
                "badge": adj_badge.value,
                "source": adj_source_dict,
            }
            inst_params = inst_dict["parameters"]
            for idx, existing_p in enumerate(inst_params):
                if existing_p["name"] == mp_name:
                    inst_params[idx] = param_entry
                    break
            else:
                inst_params.append(param_entry)
            mechanism: Literal["mass_parameter", "material_density"] = "mass_parameter"
        else:
            # Material-density-derived part: clone material for this instance with exact density scaling.
            orig_mat_id = inst_dict.get("material")
            if orig_mat_id is None or orig_mat_id not in mat_idx_by_id:
                raise ClosedLoopVerdictError(
                    f"instance {entry.instance_id!r} has neither mass_parameter nor valid material"
                )
            scale = after_inst_mass / entry.conceptual_mass_kg
            orig_mat = data["design"]["materials"][mat_idx_by_id[orig_mat_id]]
            new_density = _clean_zero(float(orig_mat["density"]["value"]) * scale)
            if new_density <= 0.0:
                raise ClosedLoopVerdictError(
                    f"scaled material density for {entry.instance_id!r} became non-positive ({new_density})"
                )

            # Generate a deterministic valid ID matching ID_PATTERN (`^[a-z][a-z0-9_-]{0,63}$`).
            base_mat_id = f"hw04b-{entry.instance_id}"[:58]
            new_mat_id = base_mat_id
            suffix = 1
            while new_mat_id in existing_mat_ids:
                new_mat_id = f"{base_mat_id[:54]}-{suffix}"
                suffix += 1
            existing_mat_ids.add(new_mat_id)

            cloned_mat = json.loads(json.dumps(orig_mat))
            cloned_mat["id"] = new_mat_id
            cloned_mat["name"] = f"{orig_mat['name']} (HW-04b)"[:100]
            cloned_mat["density"] = {
                "value": new_density,
                "unit": Unit.KG_PER_M3.value,
                "badge": adj_badge.value,
                "source": adj_source_dict,
            }
            data["design"]["materials"].append(cloned_mat)
            inst_dict["material"] = new_mat_id

            # If an assumption bound the original material's density and this is the ONLY instance using it,
            # rebind and scale the assumption so Monte Carlo continues shaking it faithfully.
            remaining_users = sum(
                1 for other in data["design"]["instances"] if other.get("material") == orig_mat_id
            )
            if remaining_users == 0:
                for a_dict in data["assumptions"]["assumptions"]:
                    binding = a_dict.get("binding")
                    if (
                        binding is not None
                        and binding.get("kind") == "material_property"
                        and binding.get("material") == orig_mat_id
                        and binding.get("property") == "density"
                    ):
                        binding["material"] = new_mat_id
                        _scale_assumption_for_ratio(
                            a_dict,
                            new_nominal=new_density,
                            scale=scale,
                            new_badge=adj_badge,
                            reason_ref=adj_source_ref,
                        )
                        adjusted_assumption_keys.append(a_dict["key"])

            mechanism = "material_density"

        applied_ref_deltas.append(ref_delta)
        applied_um_deltas.append(um_delta)
        adjustments.append(
            InstanceMassAdjustment(
                instance_id=entry.instance_id,
                part_id=entry.part_id,
                mechanism=mechanism,
                before_mass_kg=entry.conceptual_mass_kg,
                reference_delta_kg=ref_delta,
                unmodeled_delta_kg=um_delta,
                total_delta_kg=total_delta,
                after_mass_kg=after_inst_mass,
                adjusted_assumptions=tuple(adjusted_assumption_keys),
                badge=adj_badge,
                source_ref=adj_source_ref,
            )
        )

    updated_project = canonical_order(Project.model_validate(data))
    after_hash = project_hash(updated_project)
    after_dry, after_prop, after_total = _compute_project_masses(updated_project, cache=cache)

    applied_ref_total = _clean_zero(math.fsum(applied_ref_deltas))
    applied_um_total = _clean_zero(math.fsum(applied_um_deltas))
    net_delta_total = _clean_zero(math.fsum((applied_ref_total, applied_um_total)))

    accounting = ClosedLoopMassAccounting(
        before_dry_mass_kg=before_dry,
        before_propellant_mass_kg=before_prop,
        before_total_mass_kg=before_total,
        already_modeled_declared_mass_kg=report.provenance_breakdown.declared_mass_kg,
        already_modeled_estimate_mass_kg=report.provenance_breakdown.estimate_mass_kg,
        already_modeled_weak_ratio=report.provenance_breakdown.declared_or_estimate_mass_ratio,
        applied_reference_delta_kg=applied_ref_total,
        applied_unmodeled_delta_kg=applied_um_total,
        unmodeled_estimated_portion_kg=est_portion,
        total_net_mass_delta_kg=net_delta_total,
        after_dry_mass_kg=after_dry,
        after_propellant_mass_kg=after_prop,
        after_total_mass_kg=after_total,
        double_counted_declared_mass_kg=0.0,
        adjustments=tuple(adjustments),
    )
    return ClosedLoopProjectUpdate(
        before_project_hash=before_hash,
        after_project_hash=after_hash,
        updated_project=updated_project,
        accounting=accounting,
        unmodeled_mass_source_ref=um_source,
        unmodeled_mass_badge=Badge.ESTIMATE,
    )


def _snapshot_from_verdict(
    *,
    stage: Literal["before", "after"],
    total_mass_kg: float,
    verdict: Verdict,
) -> VerdictSnapshot:
    asym = classify_verdict_asymmetry(verdict=verdict)
    return VerdictSnapshot(
        stage=stage,
        project_hash=verdict.definition_hash,
        total_mass_kg=total_mass_kg,
        category=asym.category,
        is_weak_evidence=asym.is_weak_evidence,
        proves_impossibility=asym.proves_impossibility,
        n_samples=verdict.n_samples,
        n_met=verdict.n_met,
        n_failed=verdict.n_failed,
        n_undetermined=verdict.n_undetermined,
        p_success=verdict.p_success,
        ci_low=verdict.ci_low,
        ci_high=verdict.ci_high,
        platform=verdict.platform,
        label_ko=asym.label_ko,
        verdict=verdict,
        asymmetry=asym,
    )


def _build_shift_summary(before: VerdictSnapshot, after: VerdictSnapshot) -> ClosedLoopShiftSummary:
    if before.category is VerdictCategory.FEASIBLE_FOUND and after.category is VerdictCategory.FEASIBLE_FOUND:
        transition = ClosedLoopTransition.WITNESS_RETAINED
        witness_retained = True
        witness_lost = False
        weak_notice = None
    elif before.category is VerdictCategory.FEASIBLE_FOUND and after.category is VerdictCategory.NOT_FOUND_IN_BUDGET:
        transition = ClosedLoopTransition.WITNESS_LOST_WEAK_EVIDENCE
        witness_retained = False
        witness_lost = True
        weak_notice = f"{NOT_FOUND_WEAK_LABEL_KO}: {NOT_FOUND_WEAK_EXPLANATION_KO}"
    elif before.category is VerdictCategory.NOT_FOUND_IN_BUDGET and after.category is VerdictCategory.FEASIBLE_FOUND:
        transition = ClosedLoopTransition.WITNESS_GAINED
        witness_retained = False
        witness_lost = False
        weak_notice = None
    else:
        transition = ClosedLoopTransition.STILL_NOT_FOUND_WEAK_EVIDENCE
        witness_retained = False
        witness_lost = False
        weak_notice = f"{NOT_FOUND_WEAK_LABEL_KO}: {NOT_FOUND_WEAK_EXPLANATION_KO}"

    delta_p: float | None = None
    delta_p_pp: float | None = None
    if before.p_success is not None and after.p_success is not None:
        delta_p = _clean_zero(after.p_success - before.p_success)
        delta_p_pp = _clean_zero(delta_p * 100.0)

    delta_lo: float | None = None
    delta_hi: float | None = None
    ci_overlaps = False
    if (
        before.ci_low is not None
        and before.ci_high is not None
        and after.ci_low is not None
        and after.ci_high is not None
    ):
        delta_lo = _clean_zero(after.ci_low - before.ci_low)
        delta_hi = _clean_zero(after.ci_high - before.ci_high)
        ci_overlaps = max(before.ci_low, after.ci_low) <= min(before.ci_high, after.ci_high)

    b_p_txt = (
        f"{before.p_success * 100.0:.1f}% [{before.ci_low * 100.0:.1f}%, {before.ci_high * 100.0:.1f}%]"
        if before.p_success is not None and before.ci_low is not None and before.ci_high is not None
        else "판단 불가"
    )
    a_p_txt = (
        f"{after.p_success * 100.0:.1f}% [{after.ci_low * 100.0:.1f}%, {after.ci_high * 100.0:.1f}%]"
        if after.p_success is not None and after.ci_low is not None and after.ci_high is not None
        else "판단 불가"
    )
    if transition is ClosedLoopTransition.WITNESS_LOST_WEAK_EVIDENCE:
        headline_ko = (
            f"성공 사례 상실(약한 증거 · NOT_FOUND_IN_BUDGET): "
            f"{before.total_mass_kg:.2f} kg ({b_p_txt}) -> {after.total_mass_kg:.2f} kg ({a_p_txt}, n={after.n_samples})"
        )
    elif transition is ClosedLoopTransition.WITNESS_RETAINED:
        headline_ko = (
            f"성공 사례 유지(FEASIBLE_FOUND): "
            f"{before.total_mass_kg:.2f} kg ({b_p_txt}) -> {after.total_mass_kg:.2f} kg ({a_p_txt}, n={after.n_samples})"
        )
    elif transition is ClosedLoopTransition.WITNESS_GAINED:
        headline_ko = (
            f"성공 사례 발견(FEASIBLE_FOUND): "
            f"{before.total_mass_kg:.2f} kg ({b_p_txt}) -> {after.total_mass_kg:.2f} kg ({a_p_txt}, n={after.n_samples})"
        )
    else:
        headline_ko = (
            f"예산 내 미발견 유지(약한 증거 · NOT_FOUND_IN_BUDGET): "
            f"{before.total_mass_kg:.2f} kg ({b_p_txt}) -> {after.total_mass_kg:.2f} kg ({a_p_txt}, n={after.n_samples})"
        )

    return ClosedLoopShiftSummary(
        transition=transition,
        witness_retained=witness_retained,
        witness_lost=witness_lost,
        after_is_weak_evidence=after.is_weak_evidence,
        after_proves_impossibility=False,
        before_category=before.category,
        after_category=after.category,
        before_p_success=before.p_success,
        after_p_success=after.p_success,
        delta_p_success=delta_p,
        delta_p_success_pp=delta_p_pp,
        before_ci_low=before.ci_low,
        before_ci_high=before.ci_high,
        after_ci_low=after.ci_low,
        after_ci_high=after.ci_high,
        delta_ci_low=delta_lo,
        delta_ci_high=delta_hi,
        ci_overlaps=ci_overlaps,
        headline_ko=headline_ko,
        weak_evidence_notice_ko=weak_notice,
    )


def run_closed_loop_verdict(
    project: Project,
    goal: Goal,
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int = 0,
    mass_gap_report: MassGapReport | None = None,
    reference_masses: Sequence[ReferenceMassSpec] = (),
    use_cad_kernel: bool = False,
    include_unmodeled_hardware: bool = True,
    unmodeled_config: UnmodeledHardwareConfig | None = None,
    thresholds: MassGapThresholds | None = None,
    unmodeled_mass_override_kg: float | None = None,
    unmodeled_estimated_portion_kg: float | None = None,
    unmodeled_source_ref: str | None = None,
    unmodeled_target_instance: str | None = None,
    apply_reference_deltas: bool = True,
    before_verdict: Verdict | None = None,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> ClosedLoopVerdictReport:
    """Execute the HW-04b closed-loop re-verdict using real MuJoCo Monte Carlo simulations before & after.

    Parameters
    ----------
    project:
        Complete Kinetra `Project` (never mutated).
    goal:
        J-02a `Goal` evaluated identically on every before and after Monte Carlo sample.
    n:
        Monte Carlo sample count (`>= 2`, V1). Used identically for before and after verdicts.
    seed:
        Deterministic RNG seed (`0 .. MAX_SEED`). Used identically for before and after verdicts.
    duration_s:
        Simulated duration [s]. Used identically for before and after verdicts.
    project_id / revision:
        Run stream identifiers passed through to `kinetra_judge.mc.run_verdict`.
    mass_gap_report:
        Optional pre-computed HW-04a `MassGapReport`. When omitted, `compute_mass_gap_report` is called.
    unmodeled_mass_override_kg:
        Optional explicit net unmodeled hardware mass [kg] (e.g. legacy-v0 `+175.175966 kg` regression),
        applied strictly as net incremental mass without double-counting declared/estimated project mass.
    before_verdict:
        Optional already-computed `Verdict` for `project` with the exact same `(n, seed, duration_s, goal)`
        to avoid redundant simulation when a caller already ran the baseline verdict. Validated strictly.
    """
    if n < MIN_MONTE_CARLO_SAMPLES:
        raise ValueError(
            f"n must be at least {MIN_MONTE_CARLO_SAMPLES} for closed-loop Monte Carlo verdict (got {n}); "
            "a 1-sample run is a preview, not a verdict (V1)"
        )
    if not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
    if duration_s <= 0.0 or not math.isfinite(duration_s):
        raise ValueError(f"duration_s must be positive finite, got {duration_s!r}")

    require_complete(project, BlockedOperation.VERDICT)
    ordered = canonical_order(project)

    gap_report = (
        mass_gap_report
        if mass_gap_report is not None
        else compute_mass_gap_report(
            ordered,
            reference_masses=reference_masses,
            use_cad_kernel=use_cad_kernel,
            include_unmodeled_hardware=include_unmodeled_hardware,
            unmodeled_config=unmodeled_config,
            thresholds=thresholds,
            cache=cache,
            library_dir=library_dir,
        )
    )

    update = apply_closed_loop_mass(
        ordered,
        gap_report,
        unmodeled_mass_override_kg=unmodeled_mass_override_kg,
        unmodeled_estimated_portion_kg=unmodeled_estimated_portion_kg,
        unmodeled_source_ref=unmodeled_source_ref,
        unmodeled_target_instance=unmodeled_target_instance,
        apply_reference_deltas=apply_reference_deltas,
        cache=cache,
    )

    # 1. Before verdict (real MuJoCo Monte Carlo, unless caller passed a verified matching baseline).
    if before_verdict is not None:
        if before_verdict.definition_hash != update.before_project_hash:
            raise ClosedLoopVerdictError("before_verdict.definition_hash does not match project")
        if (before_verdict.n_samples, before_verdict.seed, before_verdict.duration_s) != (n, seed, duration_s):
            raise ClosedLoopVerdictError(
                "before_verdict must share the exact same (n_samples, seed, duration_s) as the re-verdict"
            )
        v_before = before_verdict
    else:
        v_before = run_verdict(
            ordered,
            goal,
            n=n,
            seed=seed,
            duration_s=duration_s,
            project_id=project_id,
            revision=revision,
            cache=cache,
        )

    # 2. After verdict (real MuJoCo Monte Carlo with identical budget, seed, duration, and goal).
    v_after = run_verdict(
        update.updated_project,
        goal,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=f"{project_id}-hw04b",
        revision=revision + 1,
        cache=cache,
    )

    if v_before.platform != v_after.platform:
        raise ClosedLoopVerdictError(
            "before and after verdicts produced different PlatformTags; closed-loop comparison requires one platform (H1/H2)"
        )
    if v_before.timestep_s != v_after.timestep_s:
        raise ClosedLoopVerdictError(
            f"before and after verdicts used different timesteps ({v_before.timestep_s} vs {v_after.timestep_s})"
        )
    if v_before.goal_hash != v_after.goal_hash:
        raise ClosedLoopVerdictError("before and after verdicts have different goal_hash")

    before_snap = _snapshot_from_verdict(
        stage="before",
        total_mass_kg=update.accounting.before_total_mass_kg,
        verdict=v_before,
    )
    after_snap = _snapshot_from_verdict(
        stage="after",
        total_mass_kg=update.accounting.after_total_mass_kg,
        verdict=v_after,
    )
    shift = _build_shift_summary(before_snap, after_snap)

    budget_disclosure = SameBudgetSeedDisclosure(
        n_samples=n,
        seed=seed,
        duration_s=duration_s,
        timestep_s=v_before.timestep_s,
        goal_hash=v_before.goal_hash,
        platform=v_before.platform,
        statement_ko=SAME_BUDGET_AND_SEED_LABEL_TEMPLATE.format(
            n_samples=n,
            seed=seed,
            duration_s=duration_s,
            timestep_s=v_before.timestep_s,
        ),
    )

    transition_label = {
        ClosedLoopTransition.WITNESS_RETAINED: WITNESS_RETAINED_LABEL,
        ClosedLoopTransition.WITNESS_LOST_WEAK_EVIDENCE: WEAK_EVIDENCE_LOSS_LABEL,
        ClosedLoopTransition.WITNESS_GAINED: WITNESS_GAINED_LABEL,
        ClosedLoopTransition.STILL_NOT_FOUND_WEAK_EVIDENCE: STILL_NOT_FOUND_WEAK_LABEL,
    }[shift.transition]

    labels = _dedupe(
        [
            budget_disclosure.statement_ko,
            CLOSED_LOOP_NO_DOUBLE_COUNT_RULE,
            transition_label,
            ASYMMETRY_PRINCIPLE_LABEL,
            UNVERIFIED_CLOSED_LOOP_LABEL,
            VERDICT_LABEL,
            CI_LABEL,
            PLATFORM_LABEL,
            *gap_report.labels,
        ]
    )

    return ClosedLoopVerdictReport(
        planet=ordered.world.planet,
        mass_gap=gap_report,
        accounting=update.accounting,
        budget_and_seed=budget_disclosure,
        before=before_snap,
        after=after_snap,
        shift=shift,
        labels=labels,
    )


def run_rocket_car_legacy_closed_loop_regression(
    *,
    fixture: RocketCarFixture | None = None,
    n_samples: int | None = None,
    seed: int | None = None,
    duration_s: float | None = None,
    before_verdict: Verdict | None = None,
    cache: PartCache | None = None,
) -> RocketCarLegacyClosedLoopRegression:
    """Run the HW-04b DoD #3/#4 regression: J-05 rocket car with legacy +175.18 kg hardware mass.

    Applies the exact legacy-v0 roadster designed hardware mass (`+175.17596623759584 kg`, of which
    `55.5 kg` is estimated) as the net unmodeled hardware increment on top of the J-05 `RocketCarFixture`
    (without double-counting the project's already-modeled 1,300.0 kg declared masses), runs real MuJoCo
    Monte Carlo verdicts before and after under the identical seed & sample budget, and records the
    numeric difference against legacy-v0 (`1300 kg: 15.2% [12.3, 18.6], n=500 -> 1475.18 kg:
    NOT_FOUND_IN_BUDGET, n=0`) with full provenance to `legacy-v0:apps/web/public/demo/roadster/{design,scenario}.json`.
    """
    fx = fixture if fixture is not None else RocketCarFixture()
    use_n = n_samples if n_samples is not None else fx.n_samples
    use_seed = seed if seed is not None else fx.seed
    use_dur = duration_s if duration_s is not None else fx.duration_s

    project = fx.build_project()
    goal = fx.build_goal()

    legacy_source_ref = (
        f"legacy-v0:{LEGACY_ROADSTER_DESIGN_ARTIFACT} "
        f"(totals.mass_added_kg={LEGACY_ROADSTER_MASS_ADDED_KG}, "
        f"totals.mass_estimated_kg={LEGACY_ROADSTER_MASS_ESTIMATED_KG}, closed_loop[0..1]); "
        f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} net unmodeled hardware mass applied to J-05 rocket car"
    )

    report = run_closed_loop_verdict(
        project,
        goal,
        n=use_n,
        seed=use_seed,
        duration_s=use_dur,
        project_id=fx.fixture_id,
        revision=0,
        use_cad_kernel=False,
        unmodeled_mass_override_kg=LEGACY_ROADSTER_MASS_ADDED_KG,
        unmodeled_estimated_portion_kg=LEGACY_ROADSTER_MASS_ESTIMATED_KG,
        unmodeled_source_ref=legacy_source_ref,
        unmodeled_target_instance="shell-1",
        apply_reference_deltas=False,
        before_verdict=before_verdict,
        cache=cache,
    )

    leg = LEGACY_ROADSTER_CLOSED_LOOP_SOURCE
    before_p_diff = (
        _clean_zero(report.before.p_success - leg.before_p_success)
        if report.before.p_success is not None
        else None
    )
    before_p_diff_pp = _clean_zero(before_p_diff * 100.0) if before_p_diff is not None else None
    before_lo_diff = (
        _clean_zero(report.before.ci_low - leg.before_ci_low)
        if report.before.ci_low is not None
        else None
    )
    before_hi_diff = (
        _clean_zero(report.before.ci_high - leg.before_ci_high)
        if report.before.ci_high is not None
        else None
    )
    after_p_diff = (
        _clean_zero(report.after.p_success - leg.after_p_success)
        if report.after.p_success is not None
        else None
    )
    after_p_diff_pp = _clean_zero(after_p_diff * 100.0) if after_p_diff is not None else None
    after_hi_diff = (
        _clean_zero(report.after.ci_high - leg.after_ci_high)
        if report.after.ci_high is not None
        else None
    )

    causes = (
        *LEGACY_DIFFERENCE_CAUSES,
        (
            "폐루프 재판정 경로 차이: legacy-v0 closed_loop[1]은 CMA-ES 탐색(75,063 evals)에서 성공 사례를 찾지 못해 "
            "n=0, CI [0.0, 1.0]으로 기록됐으나, 새 HW-04b는 동일 표본 예산(n="
            f"{use_n})과 동일 시드(seed={use_seed})로 실제 MuJoCo 몬테카를로 표본을 모두 실행해 "
            "유한 표본 95% Wilson 신뢰구간과 8요소 PlatformTag를 산출한다."
        ),
    )

    legacy_diff = RocketCarLegacyClosedLoopDiff(
        legacy=leg,
        new_before_mass_kg=report.accounting.before_total_mass_kg,
        new_after_mass_kg=report.accounting.after_total_mass_kg,
        mass_added_diff_kg=_clean_zero(report.accounting.applied_unmodeled_delta_kg - leg.mass_added_kg),
        before_p_success_diff=before_p_diff,
        before_p_success_diff_pp=before_p_diff_pp,
        before_ci_low_diff=before_lo_diff,
        before_ci_high_diff=before_hi_diff,
        after_p_success_diff=after_p_diff,
        after_p_success_diff_pp=after_p_diff_pp,
        after_ci_high_diff=after_hi_diff,
        before_n_samples_diff=report.before.n_samples - leg.before_n_samples,
        after_n_samples_diff=report.after.n_samples - leg.after_n_samples,
        both_before_feasible=(report.before.category is VerdictCategory.FEASIBLE_FOUND),
        both_after_not_found_in_budget=(report.after.category is VerdictCategory.NOT_FOUND_IN_BUDGET),
        new_platform=report.after.platform,
        causes=causes,
        labels=(
            LEGACY_COMPARISON_ONLY_LABEL,
            leg.provenance_note_ko,
        ),
    )
    return RocketCarLegacyClosedLoopRegression(report=report, legacy_diff=legacy_diff)


def closed_loop_verdict_to_json(report: ClosedLoopVerdictReport) -> str:
    """Serialize `ClosedLoopVerdictReport` to deterministic canonical JSON (UTF-8, sorted keys)."""
    return json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


__all__ = [
    "CLOSED_LOOP_VERDICT_SCHEMA_VERSION",
    "LEGACY_ROADSTER_AFTER_EVALS",
    "LEGACY_ROADSTER_AFTER_MASS_KG",
    "LEGACY_ROADSTER_BASE_MASS_KG",
    "LEGACY_ROADSTER_BEFORE_EVALS",
    "LEGACY_ROADSTER_CLOSED_LOOP_SOURCE",
    "LEGACY_ROADSTER_DESIGN_ARTIFACT",
    "LEGACY_ROADSTER_MASS_ADDED_KG",
    "LEGACY_ROADSTER_MASS_ESTIMATED_KG",
    "LEGACY_ROADSTER_SCENARIO_ARTIFACT",
    "ROCKET_CAR_DEFAULT_DURATION_S",
    "ROCKET_CAR_DEFAULT_N_SAMPLES",
    "ROCKET_CAR_DEFAULT_SEED",
    "SAME_BUDGET_AND_SEED_LABEL_TEMPLATE",
    "STILL_NOT_FOUND_WEAK_LABEL",
    "UNVERIFIED_CLOSED_LOOP_LABEL",
    "WEAK_EVIDENCE_LOSS_LABEL",
    "WITNESS_GAINED_LABEL",
    "WITNESS_RETAINED_LABEL",
    "ClosedLoopMassAccounting",
    "ClosedLoopProjectUpdate",
    "ClosedLoopShiftSummary",
    "ClosedLoopTransition",
    "ClosedLoopVerdictError",
    "ClosedLoopVerdictReport",
    "InstanceMassAdjustment",
    "LegacyRoadsterClosedLoopSource",
    "RocketCarLegacyClosedLoopDiff",
    "RocketCarLegacyClosedLoopRegression",
    "SameBudgetSeedDisclosure",
    "VerdictSnapshot",
    "apply_closed_loop_mass",
    "closed_loop_verdict_to_json",
    "run_closed_loop_verdict",
    "run_rocket_car_legacy_closed_loop_regression",
]
