"""Closed-form structural hand-calculation checks and honest labels (HW-03b).

    hand_calc_bracket(load_case, geometry, material, ...) -> HandCalcResult
    hand_calc_plate(load_case, geometry, material, ...) -> HandCalcResult
    hand_calc_bolt(load_case, geometry, material, ...) -> HandCalcResult
    evaluate_hand_calc(load_case, geometry, material, ...) -> HandCalcResult
    evaluate_load_case_table(table, specs, ...) -> HandCalcReport

Consumes `JointLoadCase` / `JointLoadCaseTable` from HW-03a (`load_cases.py`) and evaluates L0 closed-form
structural hand-calculation checks for **brackets**, **plates**, and **bolts** across **tension**, **bending**,
**shear**, and combined **von Mises** stress against allowable stress ``yield_strength / safety_factor``.

**Honest labels (HW-03b DoD):**
- Every result and report carries ``HAND_CALC_LABEL = "수계산: FEA 필요"`` and ``grade = "L0"``
  (analytic approximation, never FEA, never a simulation verdict).
- Passing checks NEVER say "안전하다" (safe). Outcomes are ``HandCalcStatus.WITHIN_ALLOWABLE``
  (label ``"허용 응력 이내(수계산; 안전 보증 아님, FEA 필요)"``) or ``HandCalcStatus.EXCEEDS_ALLOWABLE``
  (label ``"허용 응력 초과(수계산; FEA 필요)"``).
- The default safety factor carries the ``default`` (``기본값``) value badge (``DEFAULT_SAFETY_FACTOR = 2.0``)
  with explicit provenance ``Source``.
- Material strength basis (``typical`` vs ``specified_minimum`` vs ``unstated``) and fracture-only strength
  (CFRP: no yield point) are surfaced via ``break_threshold`` helpers. On a fracture-only material, shear and
  ductile von Mises checks are omitted (never applying ``0.577 * Sy`` to a brittle anisotropic composite) when
  shear load is zero, or rejected with ``HandCalcError`` when a shear check is required.
- Rigid-body contact shock warnings from `JointLoadCase` (``"강체 접촉 모델: 과대일 수 있음"``) are
  propagated into every hand-calc result and report.

**Formulas (textbook closed-form, SI units: N, N*m, m, Pa):**
- Allowable normal stress: ``sigma_allow = Sy / SF``.
- Allowable shear stress (ductile distortion-energy / von Mises):
  ``tau_allow = (0.577 * Sy) / SF`` (Shigley's Mechanical Engineering Design, 9th ed., Sec. 5-5, Eq. 5-21).
- **Bracket** (cantilever rectangular section ``width b x thickness t``, optional ``lever_arm L``):
  * ``A = b * t``, ``S = b * t^2 / 6``, ``M_eff = M_bend + F_shear * L`` (``L = 0`` if omitted).
  * Tension (axial normal): ``sigma_t = F_axial / A`` (Beer et al., 7th ed., Sec. 1.2A, Eq. 1.5).
  * Bending: ``sigma_b = M_eff / S = 6 * M_eff / (b * t^2)`` (Beer et al., Sec. 4.1C, Eq. 4.15).
  * Transverse shear (peak parabolic at neutral axis): ``tau = 1.5 * F_shear / A``
    (Beer et al., Sec. 6.2, Eq. 6.7: ``tau_max = 3 V / (2 A)``).
  * Combined normal: ``sigma_n = sigma_t + sigma_b``; von Mises (ductile):
    ``sigma_vm = sqrt(sigma_n^2 + 3 * tau^2)`` (Shigley, Sec. 5-5, Eq. 5-15).
- **Plate** (rectangular section ``width b x thickness t``):
  * ``A = b * t``, ``S = b * t^2 / 6``.
  * Tension (membrane axial): ``sigma_t = F_axial / A`` (Beer et al., Sec. 1.2A, Eq. 1.5).
  * Bending: ``sigma_b = 6 * M_bend / (b * t^2)`` (Beer et al., Sec. 4.1C, Eq. 4.15).
  * Average transverse shear: ``tau = F_shear / A`` (Beer et al., Sec. 1.2B, Eq. 1.9).
  * Combined normal: ``sigma_n = sigma_t + sigma_b``; von Mises (ductile):
    ``sigma_vm = sqrt(sigma_n^2 + 3 * tau^2)``.
- **Bolt** (``count`` bolts of diameter ``d``, ``shear_planes`` in ``{1, 2}``; optional
  ``tensile_stress_area`` override else ``A = pi * d^2 / 4``; optional ``bolt_circle_diameter D_bc`` for
  ``count >= 2``):
  * Tension: ``sigma_t = F_axial / (count * A)`` (Beer et al., Sec. 1.2A, Eq. 1.5).
  * Bending:
    - Single bolt or no bolt circle: shank bending ``sigma_b = M_bend / (count * pi * d^3 / 32)``
      (Beer et al., Sec. 4.1C, Eq. 4.15).
    - Multi-bolt group with ``bolt_circle_diameter D_bc``: conservative planar bolt-circle moment tension
      ``sigma_b = 4 * M_bend / (count * D_bc * A)`` (max outer bolt tension at radius ``D_bc / 2`` assuming
      rigid flange rotation about the bolt circle diameter).
  * Average shear: ``tau = F_shear / (count * shear_planes * A)``
    (Beer et al., Sec. 1.2B, Eqs. 1.9, 1.10).
  * Combined normal: ``sigma_n = sigma_t + sigma_b``; von Mises (ductile):
    ``sigma_vm = sqrt(sigma_n^2 + 3 * tau^2)``.

**Out of scope (HW-03b DoD):** FEM, fatigue, buckling, welds, thermal, stress concentrations (holes, fillets,
thread roots), bolt preload / joint stiffness diagrams, bearing / tear-out, anisotropic laminate criteria.
"""

from __future__ import annotations

import json
import math
from collections.abc import Iterable, Sequence
from enum import StrEnum
from typing import Annotated, Literal

from kinetra_core import Badge, Material, Quantity, Source, Unit
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..break_threshold import (
    SHEAR_YIELD_RATIO,
    StrengthBasis,
    is_fracture_strength,
    strength_basis,
)
from .load_cases import (
    RIGID_CONTACT_SHOCK_LABEL,
    JointLoadCase,
    JointLoadCaseTable,
    LoadChannelStats,
)
from .twr import BADGE_STRENGTH, InputBadges, weakest

HAND_CALC_LABEL = "수계산: FEA 필요"
"""Mandatory honesty label attached to every hand-calc result and report (HW-03b DoD)."""

HAND_CALC_GRADE = "L0"
HAND_CALC_GRADE_LABEL = "해석 근사(수계산)"

DEFAULT_SAFETY_FACTOR_VALUE = 2.0
"""Default static structural safety factor for L0 hand-calc screening (value badge `default`)."""

DEFAULT_SAFETY_FACTOR = Quantity(
    value=DEFAULT_SAFETY_FACTOR_VALUE,
    unit=Unit.ONE,
    badge=Badge.DEFAULT,
    source=Source(
        ref=(
            "HW-03b 기본값: Kinetra가 정적 수계산 1차 스크리닝용으로 선택한 안전계수 2.0 "
            "(실물 시험·규격 인증·FEA를 대체하지 않는다)"
        )
    ),
)
"""Default safety factor `Quantity` with mandatory `default` (`기본값`) value badge (HW-03b DoD)."""

STATUS_LABEL_WITHIN_ALLOWABLE = "허용 응력 이내(수계산; 안전 보증 아님, FEA 필요)"
STATUS_LABEL_EXCEEDS_ALLOWABLE = "허용 응력 초과(수계산; FEA 필요)"

HAND_CALC_OUT_OF_SCOPE_LABEL = (
    "범위 밖(미검토): FEM, 피로, 좌굴, 용접부, 열, 응력 집중(구멍·필릿·나사골), 볼트 예압"
)

_BASIS_LABEL: dict[StrengthBasis, str] = {
    StrengthBasis.TYPICAL: "강도 기준: 대표값(typical), 보증된 최소가 아님",
    StrengthBasis.SPECIFIED_MINIMUM: "강도 기준: 규격 최소값(specified minimum), 대표값이 아님",
    StrengthBasis.UNSTATED: "강도 기준: 출처에 적혀 있지 않음(대표값인지 최소값인지 모름)",
}
_NO_COMPARE_LABEL = "다른 재료의 수계산 결과와 직접 순위를 비교할 수 없다(재료마다 강도 기준이 다르다)"

CITATION_NORMAL = "Beer et al., Mechanics of Materials 7th ed., Sec. 1.2A, Eq. (1.5)"
CITATION_BENDING = "Beer et al., Mechanics of Materials 7th ed., Sec. 4.1C, Eq. (4.15)"
CITATION_SHEAR_AVG = "Beer et al., Mechanics of Materials 7th ed., Sec. 1.2B, Eqs. (1.9), (1.10)"
CITATION_SHEAR_RECT = "Beer et al., Mechanics of Materials 7th ed., Sec. 6.2, Eq. (6.7)"
CITATION_VON_MISES = "Shigley's Mechanical Engineering Design 9th ed., Sec. 5-5, Eqs. (5-15), (5-21)"

ASSUMPTIONS: tuple[str, ...] = (
    "가정: 선형 탄성·등방성 균질 재료와 단순 단면 공식(공칭 응력)만 사용한다",
    "가정: 응력 집중(구멍, 필릿, 나사골, 노치), 볼트 예압, 접촉 지압·찢어짐은 계산하지 않는다",
    "가정: 결합부 하중 케이스의 각 채널 대표값(피크 또는 지정 분위수)이 동시에 작용하는 보수적 조합으로 평가한다",
    "한계: FEM, 피로, 좌굴, 용접부, 열, 크리프, 동적 충격파는 범위 밖이며 검토하지 않았다",
    "한계: 허용 응력 이내 판정은 단순 수계산 스크리닝일 뿐 제작 가능성이나 실물 안전을 보증하지 않는다(FEA 및 실물 시험 필요)",
)


class HandCalcError(ValueError):
    """Raised when inputs to a hand-calculation check are invalid or unsupported."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Finite = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_Positive = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]


class ComponentKind(StrEnum):
    BRACKET = "bracket"
    PLATE = "plate"
    BOLT = "bolt"


class StressMode(StrEnum):
    TENSION = "tension"
    BENDING = "bending"
    SHEAR = "shear"
    COMBINED_NORMAL = "combined_normal"
    VON_MISES = "von_mises"


class HandCalcStatus(StrEnum):
    """Screening outcome against allowable stress. Deliberately NEVER uses 'safe' / '안전하다'."""

    WITHIN_ALLOWABLE = "within_allowable"
    EXCEEDS_ALLOWABLE = "exceeds_allowable"


class LoadSelectionKind(StrEnum):
    PEAK = "peak"
    QUANTILE = "quantile"


# --- Geometry inputs -------------------------------------------------------------------------------------------------


def _require_length(q: Quantity, name: str, *, allow_zero: bool = False) -> float:
    if q.unit is not Unit.M:
        raise HandCalcError(f"{name} must have unit 'm', got {q.unit.value!r}")
    if not math.isfinite(q.value):
        raise HandCalcError(f"{name} must be finite, got {q.value!r}")
    if allow_zero:
        if q.value < 0.0:
            raise HandCalcError(f"{name} must be nonnegative, got {q.value!r}")
    elif q.value <= 0.0:
        raise HandCalcError(f"{name} must be positive, got {q.value!r}")
    return q.value


def _require_area(q: Quantity, name: str) -> float:
    if q.unit is not Unit.M2:
        raise HandCalcError(f"{name} must have unit 'm^2', got {q.unit.value!r}")
    if not (math.isfinite(q.value) and q.value > 0.0):
        raise HandCalcError(f"{name} must be a positive finite area, got {q.value!r}")
    return q.value


def _validate_safety_factor(sf: Quantity) -> Quantity:
    if sf.unit is not Unit.ONE:
        raise HandCalcError(f"safety_factor must have unit '1', got {sf.unit.value!r}")
    if not (math.isfinite(sf.value) and sf.value >= 1.0):
        raise HandCalcError(f"safety_factor must be finite and >= 1.0, got {sf.value!r}")
    return sf


class BracketGeometry(_Strict):
    """Rectangular cantilever bracket section (`width` x `thickness`) with optional shear `lever_arm` [m]."""

    kind: Literal[ComponentKind.BRACKET] = ComponentKind.BRACKET
    width: Quantity
    thickness: Quantity
    lever_arm: Quantity | None = None

    @model_validator(mode="after")
    def _check(self) -> "BracketGeometry":
        _require_length(self.width, "bracket.width")
        _require_length(self.thickness, "bracket.thickness")
        if self.lever_arm is not None:
            _require_length(self.lever_arm, "bracket.lever_arm", allow_zero=True)
        return self

    def input_quantities(self) -> tuple[tuple[str, Quantity], ...]:
        items: list[tuple[str, Quantity]] = [("width", self.width), ("thickness", self.thickness)]
        if self.lever_arm is not None:
            items.append(("lever_arm", self.lever_arm))
        return tuple(items)


class PlateGeometry(_Strict):
    """Flat rectangular plate section of effective `width` [m] and `thickness` [m]."""

    kind: Literal[ComponentKind.PLATE] = ComponentKind.PLATE
    width: Quantity
    thickness: Quantity

    @model_validator(mode="after")
    def _check(self) -> "PlateGeometry":
        _require_length(self.width, "plate.width")
        _require_length(self.thickness, "plate.thickness")
        return self

    def input_quantities(self) -> tuple[tuple[str, Quantity], ...]:
        return (("width", self.width), ("thickness", self.thickness))


class BoltGeometry(_Strict):
    """Fastener or bolt group of `count` bolts with nominal `diameter` [m] and `shear_planes` (1 or 2).

    Optional `tensile_stress_area` [m^2] overrides `pi * d^2 / 4` (e.g., ISO metric tensile stress area A_s).
    Optional `bolt_circle_diameter` [m] (requires `count >= 2`) evaluates joint bending moment as bolt-group
    axial tension (`4 * M / (count * D_bc * A)`) instead of single-shank bending (`32 * M / (count * pi * d^3)`).
    """

    kind: Literal[ComponentKind.BOLT] = ComponentKind.BOLT
    diameter: Quantity
    count: int = Field(default=1, ge=1)
    shear_planes: Literal[1, 2] = 1
    tensile_stress_area: Quantity | None = None
    bolt_circle_diameter: Quantity | None = None

    @model_validator(mode="after")
    def _check(self) -> "BoltGeometry":
        _require_length(self.diameter, "bolt.diameter")
        if self.tensile_stress_area is not None:
            _require_area(self.tensile_stress_area, "bolt.tensile_stress_area")
        if self.bolt_circle_diameter is not None:
            _require_length(self.bolt_circle_diameter, "bolt.bolt_circle_diameter")
            if self.count < 2:
                raise HandCalcError("bolt.bolt_circle_diameter requires count >= 2")
        return self

    def input_quantities(self) -> tuple[tuple[str, Quantity], ...]:
        items: list[tuple[str, Quantity]] = [("diameter", self.diameter)]
        if self.tensile_stress_area is not None:
            items.append(("tensile_stress_area", self.tensile_stress_area))
        if self.bolt_circle_diameter is not None:
            items.append(("bolt_circle_diameter", self.bolt_circle_diameter))
        return tuple(items)


ComponentGeometry = Annotated[
    BracketGeometry | PlateGeometry | BoltGeometry,
    Field(discriminator="kind"),
]


class JointCheckSpec(_Strict):
    """Binding of one joint in a `JointLoadCaseTable` to a component geometry, material, and safety factor."""

    joint_id: str
    geometry: ComponentGeometry
    material: Material
    safety_factor: Quantity = Field(default_factory=lambda: DEFAULT_SAFETY_FACTOR)
    label: str | None = None

    @model_validator(mode="after")
    def _check_sf(self) -> "JointCheckSpec":
        _validate_safety_factor(self.safety_factor)
        return self


# --- Output models ---------------------------------------------------------------------------------------------------


class HandCalcValue(_Strict):
    """One scalar produced by an L0 hand-calculation formula, carrying weakest input badge and per-input badges."""

    value: _Finite
    unit: Unit
    badge: Badge
    grade: Literal["L0"] = HAND_CALC_GRADE
    inputs: tuple[InputBadges, ...]


class StressCheck(_Strict):
    """Comparison of one stress component against its allowable stress (`yield_strength / safety_factor`)."""

    mode: StressMode
    formula: str
    citation: str
    stress: HandCalcValue
    allowable_stress: HandCalcValue
    utilization: _NonNegative  # stress / allowable_stress
    margin_pa: _Finite  # allowable_stress - stress [Pa]
    safety_factor_achieved: _Positive | None  # strength_limit / stress (None when stress == 0)
    margin_of_safety: _Finite | None  # (allowable_stress / stress) - 1 (None when stress == 0)
    status: HandCalcStatus
    status_label: str


class HandCalcLoadsUsed(_Strict):
    """The exact scalar loads [N, N*m] pulled from `JointLoadCase` for this hand calculation."""

    selection: LoadSelectionKind
    quantile: float | None = None
    axial_force_n: _NonNegative
    shear_force_n: _NonNegative
    bending_moment_nm: _NonNegative
    torsion_moment_nm: _NonNegative
    load_badge: Badge


class HandCalcResult(_Strict):
    """Closed-form L0 hand-calculation result for one component at one joint load case."""

    format: Literal["kinetra.hand_calc_result.v1"] = "kinetra.hand_calc_result.v1"
    joint_id: str
    component_kind: ComponentKind
    component_label: str | None = None
    material_id: str
    material_name: str
    strength_pa: _Positive
    strength_badge: Badge
    strength_basis: StrengthBasis
    strength_is_fracture: bool
    safety_factor: Quantity
    loads_used: HandCalcLoadsUsed
    checks: tuple[StressCheck, ...]
    governing_mode: StressMode
    max_utilization: _NonNegative
    status: HandCalcStatus
    status_label: str
    grade: Literal["L0"] = HAND_CALC_GRADE
    grade_label: str = HAND_CALC_GRADE_LABEL
    hand_calc_label: Literal["수계산: FEA 필요"] = HAND_CALC_LABEL
    rigid_contact_impact_detected: bool
    labels: tuple[str, ...]
    assumptions: tuple[str, ...] = ASSUMPTIONS

    def check(self, mode: StressMode) -> StressCheck:
        """Look up one stress check by `StressMode`."""
        for c in self.checks:
            if c.mode is mode:
                return c
        raise KeyError(f"stress mode {mode!r} not in result checks")

    def to_canonical_json(self) -> str:
        """Deterministic UTF-8 JSON representation (sorted keys, compact separators, no NaN/Inf)."""
        payload = self.model_dump(mode="json")
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


class HandCalcReport(_Strict):
    """Deterministic table of hand-calculation checks across a `JointLoadCaseTable`."""

    format: Literal["kinetra.hand_calc_report.v1"] = "kinetra.hand_calc_report.v1"
    planet: str
    definition_hash: str
    load_case_source: str
    seed: int = Field(ge=0)
    n_samples: int = Field(ge=1)
    grade: Literal["L0"] = HAND_CALC_GRADE
    grade_label: str = HAND_CALC_GRADE_LABEL
    hand_calc_label: Literal["수계산: FEA 필요"] = HAND_CALC_LABEL
    results: tuple[HandCalcResult, ...]
    n_within_allowable: int = Field(ge=0)
    n_exceeds_allowable: int = Field(ge=0)
    status: HandCalcStatus
    status_label: str
    labels: tuple[str, ...]
    assumptions: tuple[str, ...] = ASSUMPTIONS

    def result(self, joint_id: str) -> HandCalcResult:
        """Look up one joint's hand-calculation result by `joint_id`."""
        for r in self.results:
            if r.joint_id == joint_id:
                return r
        raise KeyError(f"joint {joint_id!r} not in hand-calc report")

    def to_canonical_json(self) -> str:
        """Deterministic UTF-8 JSON representation (sorted keys, compact separators, no NaN/Inf)."""
        payload = self.model_dump(mode="json")
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


# --- Internal helpers ------------------------------------------------------------------------------------------------


def _ordered_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _make_value(value: float, unit: Unit, inputs: Iterable[tuple[str, Iterable[Badge]]]) -> HandCalcValue:
    merged: dict[str, set[Badge]] = {}
    for name, badges in inputs:
        merged.setdefault(name, set()).update(badges)
    rows = tuple(InputBadges(name, _ordered_badges(b)) for name, b in merged.items())
    return HandCalcValue(
        value=float(value),
        unit=unit,
        badge=weakest(b for r in rows for b in r.badges),
        inputs=rows,
    )


def _channel_value(stats: LoadChannelStats, *, quantile: float | None) -> float:
    if quantile is None:
        return float(stats.peak)
    for entry in stats.quantiles:
        if math.isclose(entry.quantile, quantile, abs_tol=1e-12):
            return float(entry.value)
    avail = [e.quantile for e in stats.quantiles]
    raise HandCalcError(f"requested quantile {quantile!r} not present in load channel (available: {avail})")


def _loads_from_case(load_case: JointLoadCase, *, quantile: float | None) -> HandCalcLoadsUsed:
    selection = LoadSelectionKind.PEAK if quantile is None else LoadSelectionKind.QUANTILE
    return HandCalcLoadsUsed(
        selection=selection,
        quantile=quantile,
        axial_force_n=_channel_value(load_case.axial_force, quantile=quantile),
        shear_force_n=_channel_value(load_case.shear_force, quantile=quantile),
        bending_moment_nm=_channel_value(load_case.bending_moment, quantile=quantile),
        torsion_moment_nm=_channel_value(load_case.torsion_moment, quantile=quantile),
        load_badge=load_case.badge,
    )


def _status_for(stress_pa: float, allowable_pa: float) -> tuple[HandCalcStatus, str]:
    if stress_pa <= allowable_pa:
        return HandCalcStatus.WITHIN_ALLOWABLE, STATUS_LABEL_WITHIN_ALLOWABLE
    return HandCalcStatus.EXCEEDS_ALLOWABLE, STATUS_LABEL_EXCEEDS_ALLOWABLE


def _build_check(
    *,
    mode: StressMode,
    formula: str,
    citation: str,
    stress_pa: float,
    allowable_pa: float,
    strength_limit_pa: float,
    stress_inputs: Sequence[tuple[str, Iterable[Badge]]],
    allowable_inputs: Sequence[tuple[str, Iterable[Badge]]],
) -> StressCheck:
    if not (math.isfinite(stress_pa) and stress_pa >= 0.0):
        raise HandCalcError(f"{mode.value}: stress must be finite and >= 0, got {stress_pa!r}")
    if not (math.isfinite(allowable_pa) and allowable_pa > 0.0):
        raise HandCalcError(f"{mode.value}: allowable stress must be finite and > 0, got {allowable_pa!r}")

    utilization = stress_pa / allowable_pa
    margin_pa = allowable_pa - stress_pa
    if stress_pa > 0.0:
        sf_achieved: float | None = strength_limit_pa / stress_pa
        ms: float | None = (allowable_pa / stress_pa) - 1.0
    else:
        sf_achieved = None
        ms = None

    status, status_label = _status_for(stress_pa, allowable_pa)
    return StressCheck(
        mode=mode,
        formula=formula,
        citation=citation,
        stress=_make_value(stress_pa, Unit.PA, stress_inputs),
        allowable_stress=_make_value(allowable_pa, Unit.PA, allowable_inputs),
        utilization=utilization,
        margin_pa=margin_pa,
        safety_factor_achieved=sf_achieved,
        margin_of_safety=ms,
        status=status,
        status_label=status_label,
    )


def _finalize_result(
    *,
    load_case: JointLoadCase,
    component_kind: ComponentKind,
    component_label: str | None,
    material: Material,
    safety_factor: Quantity,
    loads: HandCalcLoadsUsed,
    checks: Sequence[StressCheck],
    extra_labels: Sequence[str] = (),
) -> HandCalcResult:
    if not checks:
        raise HandCalcError("hand calculation produced no stress checks")

    s = material.yield_strength
    basis = strength_basis(s)
    fracture = is_fracture_strength(s)

    governing = max(checks, key=lambda c: c.utilization)
    overall_status = (
        HandCalcStatus.EXCEEDS_ALLOWABLE
        if any(c.status is HandCalcStatus.EXCEEDS_ALLOWABLE for c in checks)
        else HandCalcStatus.WITHIN_ALLOWABLE
    )
    overall_status_label = (
        STATUS_LABEL_EXCEEDS_ALLOWABLE
        if overall_status is HandCalcStatus.EXCEEDS_ALLOWABLE
        else STATUS_LABEL_WITHIN_ALLOWABLE
    )

    labels: list[str] = [
        HAND_CALC_LABEL,
        overall_status_label,
        HAND_CALC_OUT_OF_SCOPE_LABEL,
        _BASIS_LABEL[basis],
    ]
    if fracture:
        labels.append("강도는 항복이 아니라 파단 강도(항복점 없음; 전단 항복 0.577 Sy 미적용)")
    labels.append(_NO_COMPARE_LABEL)
    if load_case.rigid_contact_impact_detected:
        labels.append(RIGID_CONTACT_SHOCK_LABEL)
    for lbl in extra_labels:
        if lbl not in labels:
            labels.append(lbl)

    return HandCalcResult(
        joint_id=load_case.joint_id,
        component_kind=component_kind,
        component_label=component_label,
        material_id=material.id,
        material_name=material.name,
        strength_pa=s.value,
        strength_badge=s.badge,
        strength_basis=basis,
        strength_is_fracture=fracture,
        safety_factor=safety_factor,
        loads_used=loads,
        checks=tuple(checks),
        governing_mode=governing.mode,
        max_utilization=governing.utilization,
        status=overall_status,
        status_label=overall_status_label,
        rigid_contact_impact_detected=load_case.rigid_contact_impact_detected,
        labels=tuple(labels),
    )


def _assemble_checks(
    *,
    material: Material,
    safety_factor: Quantity,
    load_badge: Badge,
    geom_inputs: Sequence[tuple[str, Quantity]],
    sigma_t: float,
    formula_t: str,
    sigma_b: float,
    formula_b: str,
    tau: float,
    formula_tau: str,
    citation_tau: str,
) -> tuple[StressCheck, ...]:
    sy = material.yield_strength
    sf_val = safety_factor.value
    fracture = is_fracture_strength(sy)

    sigma_allow = sy.value / sf_val
    allow_normal_inputs: list[tuple[str, Iterable[Badge]]] = [
        ("yield_strength", (sy.badge,)),
        ("safety_factor", (safety_factor.badge,)),
    ]

    geom_badge_rows: list[tuple[str, Iterable[Badge]]] = [(name, (q.badge,)) for name, q in geom_inputs]
    stress_inputs: list[tuple[str, Iterable[Badge]]] = [("load", (load_badge,)), *geom_badge_rows]

    checks: list[StressCheck] = [
        _build_check(
            mode=StressMode.TENSION,
            formula=formula_t,
            citation=CITATION_NORMAL,
            stress_pa=sigma_t,
            allowable_pa=sigma_allow,
            strength_limit_pa=sy.value,
            stress_inputs=stress_inputs,
            allowable_inputs=allow_normal_inputs,
        ),
        _build_check(
            mode=StressMode.BENDING,
            formula=formula_b,
            citation=CITATION_BENDING,
            stress_pa=sigma_b,
            allowable_pa=sigma_allow,
            strength_limit_pa=sy.value,
            stress_inputs=stress_inputs,
            allowable_inputs=allow_normal_inputs,
        ),
    ]

    if fracture:
        if tau > 0.0:
            raise HandCalcError(
                f"material {material.id!r}: strength is a fracture strength (no yield point), so ductile "
                f"shear allowable 0.577*Sy/SF cannot be applied to nonzero shear stress {tau:.6g} Pa"
            )
    else:
        ssy = SHEAR_YIELD_RATIO * sy.value
        tau_allow = ssy / sf_val
        allow_shear_inputs: list[tuple[str, Iterable[Badge]]] = [
            ("yield_strength", (sy.badge,)),
            ("shear_yield_ratio", (Badge.CITE,)),
            ("safety_factor", (safety_factor.badge,)),
        ]
        checks.append(
            _build_check(
                mode=StressMode.SHEAR,
                formula=formula_tau,
                citation=f"{citation_tau}; {CITATION_VON_MISES}",
                stress_pa=tau,
                allowable_pa=tau_allow,
                strength_limit_pa=ssy,
                stress_inputs=stress_inputs,
                allowable_inputs=allow_shear_inputs,
            )
        )

    sigma_n = sigma_t + sigma_b
    checks.append(
        _build_check(
            mode=StressMode.COMBINED_NORMAL,
            formula="sigma_n = sigma_t + sigma_b",
            citation=f"{CITATION_NORMAL}; {CITATION_BENDING}",
            stress_pa=sigma_n,
            allowable_pa=sigma_allow,
            strength_limit_pa=sy.value,
            stress_inputs=stress_inputs,
            allowable_inputs=allow_normal_inputs,
        )
    )

    if not fracture:
        sigma_vm = math.hypot(sigma_n, math.sqrt(3.0) * tau)
        checks.append(
            _build_check(
                mode=StressMode.VON_MISES,
                formula="sigma_vm = sqrt((sigma_t + sigma_b)^2 + 3 * tau^2)",
                citation=CITATION_VON_MISES,
                stress_pa=sigma_vm,
                allowable_pa=sigma_allow,
                strength_limit_pa=sy.value,
                stress_inputs=stress_inputs,
                allowable_inputs=allow_normal_inputs,
            )
        )

    return tuple(checks)


# --- Public API ------------------------------------------------------------------------------------------------------


def hand_calc_bracket(
    load_case: JointLoadCase,
    geometry: BracketGeometry,
    material: Material,
    *,
    safety_factor: Quantity = DEFAULT_SAFETY_FACTOR,
    quantile: float | None = None,
    component_label: str | None = None,
) -> HandCalcResult:
    """Closed-form L0 hand calculation for a rectangular cantilever bracket (`width b x thickness t`).

    Bending uses ``M_eff = M_bend + F_shear * lever_arm`` (with ``lever_arm = 0`` if omitted) and section
    modulus ``S = b * t^2 / 6``; shear uses peak rectangular transverse shear ``tau = 3 * F_shear / (2 * b * t)``;
    tension uses ``sigma_t = F_axial / (b * t)``.
    """
    sf = _validate_safety_factor(safety_factor)
    loads = _loads_from_case(load_case, quantile=quantile)

    b = geometry.width.value
    t = geometry.thickness.value
    lever = 0.0 if geometry.lever_arm is None else geometry.lever_arm.value

    area = b * t
    sec_mod = b * t * t / 6.0
    m_eff = loads.bending_moment_nm + loads.shear_force_n * lever

    sigma_t = loads.axial_force_n / area
    sigma_b = m_eff / sec_mod
    tau = 1.5 * loads.shear_force_n / area

    formula_b = (
        "sigma_b = 6 * (M_bend + F_shear * L) / (b * t^2)"
        if lever > 0.0
        else "sigma_b = 6 * M_bend / (b * t^2)"
    )

    checks = _assemble_checks(
        material=material,
        safety_factor=sf,
        load_badge=loads.load_badge,
        geom_inputs=geometry.input_quantities(),
        sigma_t=sigma_t,
        formula_t="sigma_t = F_axial / (b * t)",
        sigma_b=sigma_b,
        formula_b=formula_b,
        tau=tau,
        formula_tau="tau = 1.5 * F_shear / (b * t)",
        citation_tau=CITATION_SHEAR_RECT,
    )
    extra = (
        ("비틀림 모멘트는 브래킷 단순식에 미반영(FEA 필요)",)
        if loads.torsion_moment_nm > 0.0
        else ()
    )
    return _finalize_result(
        load_case=load_case,
        component_kind=ComponentKind.BRACKET,
        component_label=component_label,
        material=material,
        safety_factor=sf,
        loads=loads,
        checks=checks,
        extra_labels=extra,
    )


def hand_calc_plate(
    load_case: JointLoadCase,
    geometry: PlateGeometry,
    material: Material,
    *,
    safety_factor: Quantity = DEFAULT_SAFETY_FACTOR,
    quantile: float | None = None,
    component_label: str | None = None,
) -> HandCalcResult:
    """Closed-form L0 hand calculation for a rectangular plate section (`width b x thickness t`).

    Bending uses ``sigma_b = 6 * M_bend / (b * t^2)``, membrane tension uses ``sigma_t = F_axial / (b * t)``,
    and average transverse shear uses ``tau = F_shear / (b * t)``.
    """
    sf = _validate_safety_factor(safety_factor)
    loads = _loads_from_case(load_case, quantile=quantile)

    b = geometry.width.value
    t = geometry.thickness.value

    area = b * t
    sec_mod = b * t * t / 6.0

    sigma_t = loads.axial_force_n / area
    sigma_b = loads.bending_moment_nm / sec_mod
    tau = loads.shear_force_n / area

    checks = _assemble_checks(
        material=material,
        safety_factor=sf,
        load_badge=loads.load_badge,
        geom_inputs=geometry.input_quantities(),
        sigma_t=sigma_t,
        formula_t="sigma_t = F_axial / (b * t)",
        sigma_b=sigma_b,
        formula_b="sigma_b = 6 * M_bend / (b * t^2)",
        tau=tau,
        formula_tau="tau = F_shear / (b * t)",
        citation_tau=CITATION_SHEAR_AVG,
    )
    extra = (
        ("비틀림 모멘트는 판 단순식에 미반영(FEA 필요)",)
        if loads.torsion_moment_nm > 0.0
        else ()
    )
    return _finalize_result(
        load_case=load_case,
        component_kind=ComponentKind.PLATE,
        component_label=component_label,
        material=material,
        safety_factor=sf,
        loads=loads,
        checks=checks,
        extra_labels=extra,
    )


def hand_calc_bolt(
    load_case: JointLoadCase,
    geometry: BoltGeometry,
    material: Material,
    *,
    safety_factor: Quantity = DEFAULT_SAFETY_FACTOR,
    quantile: float | None = None,
    component_label: str | None = None,
) -> HandCalcResult:
    """Closed-form L0 hand calculation for a bolt or bolt group (`count`, `diameter`, `shear_planes`).

    Tension uses ``sigma_t = F_axial / (count * A)``; average shear uses
    ``tau = F_shear / (count * shear_planes * A)``; bending uses either planar bolt-circle moment tension
    ``sigma_b = 4 * M_bend / (count * D_bc * A)`` (when ``bolt_circle_diameter`` is supplied) or solid shank
    bending ``sigma_b = 32 * M_bend / (count * pi * d^3)``.
    """
    sf = _validate_safety_factor(safety_factor)
    loads = _loads_from_case(load_case, quantile=quantile)

    d = geometry.diameter.value
    n = geometry.count
    planes = geometry.shear_planes
    area = (
        geometry.tensile_stress_area.value
        if geometry.tensile_stress_area is not None
        else math.pi * d * d / 4.0
    )

    sigma_t = loads.axial_force_n / (n * area)
    tau = loads.shear_force_n / (n * planes * area)

    if geometry.bolt_circle_diameter is not None:
        d_bc = geometry.bolt_circle_diameter.value
        sigma_b = (4.0 * loads.bending_moment_nm) / (n * d_bc * area)
        formula_b = "sigma_b = 4 * M_bend / (n * D_bc * A)"
    else:
        sec_mod = math.pi * (d**3) / 32.0
        sigma_b = loads.bending_moment_nm / (n * sec_mod)
        formula_b = "sigma_b = 32 * M_bend / (n * pi * d^3)"

    formula_t = "sigma_t = F_axial / (n * A)"
    formula_tau = f"tau = F_shear / (n * {planes} * A)"

    checks = _assemble_checks(
        material=material,
        safety_factor=sf,
        load_badge=loads.load_badge,
        geom_inputs=geometry.input_quantities(),
        sigma_t=sigma_t,
        formula_t=formula_t,
        sigma_b=sigma_b,
        formula_b=formula_b,
        tau=tau,
        formula_tau=formula_tau,
        citation_tau=CITATION_SHEAR_AVG,
    )
    extra = (
        ("비틀림 모멘트는 볼트 단순식에 미반영(FEA 필요)",)
        if loads.torsion_moment_nm > 0.0
        else ()
    )
    return _finalize_result(
        load_case=load_case,
        component_kind=ComponentKind.BOLT,
        component_label=component_label,
        material=material,
        safety_factor=sf,
        loads=loads,
        checks=checks,
        extra_labels=extra,
    )


def evaluate_hand_calc(
    load_case: JointLoadCase,
    geometry: ComponentGeometry,
    material: Material,
    *,
    safety_factor: Quantity = DEFAULT_SAFETY_FACTOR,
    quantile: float | None = None,
    component_label: str | None = None,
) -> HandCalcResult:
    """Dispatch to `hand_calc_bracket`, `hand_calc_plate`, or `hand_calc_bolt` by `geometry.kind`."""
    if isinstance(geometry, BracketGeometry):
        return hand_calc_bracket(
            load_case,
            geometry,
            material,
            safety_factor=safety_factor,
            quantile=quantile,
            component_label=component_label,
        )
    if isinstance(geometry, PlateGeometry):
        return hand_calc_plate(
            load_case,
            geometry,
            material,
            safety_factor=safety_factor,
            quantile=quantile,
            component_label=component_label,
        )
    if isinstance(geometry, BoltGeometry):
        return hand_calc_bolt(
            load_case,
            geometry,
            material,
            safety_factor=safety_factor,
            quantile=quantile,
            component_label=component_label,
        )
    raise HandCalcError(f"unsupported geometry type: {type(geometry).__name__}")


def evaluate_load_case_table(
    table: JointLoadCaseTable,
    specs: Sequence[JointCheckSpec],
    *,
    quantile: float | None = None,
) -> HandCalcReport:
    """Evaluate closed-form L0 hand-calculation checks for `specs` against `table` in canonical joint order."""
    if not specs:
        raise HandCalcError("specs must contain at least one JointCheckSpec")

    ordered_specs = sorted(specs, key=lambda s: (s.joint_id, s.geometry.kind.value, s.label or ""))
    results: list[HandCalcResult] = []
    for spec in ordered_specs:
        try:
            load_case = table.joint(spec.joint_id)
        except KeyError as exc:
            raise HandCalcError(f"joint {spec.joint_id!r} not found in JointLoadCaseTable") from exc
        results.append(
            evaluate_hand_calc(
                load_case,
                spec.geometry,
                spec.material,
                safety_factor=spec.safety_factor,
                quantile=quantile,
                component_label=spec.label,
            )
        )

    n_exceeds = sum(1 for r in results if r.status is HandCalcStatus.EXCEEDS_ALLOWABLE)
    n_within = len(results) - n_exceeds
    overall_status = (
        HandCalcStatus.EXCEEDS_ALLOWABLE if n_exceeds > 0 else HandCalcStatus.WITHIN_ALLOWABLE
    )
    overall_status_label = (
        STATUS_LABEL_EXCEEDS_ALLOWABLE
        if overall_status is HandCalcStatus.EXCEEDS_ALLOWABLE
        else STATUS_LABEL_WITHIN_ALLOWABLE
    )

    report_labels: list[str] = [
        HAND_CALC_LABEL,
        overall_status_label,
        HAND_CALC_OUT_OF_SCOPE_LABEL,
    ]
    if any(r.rigid_contact_impact_detected for r in results):
        report_labels.append(RIGID_CONTACT_SHOCK_LABEL)

    return HandCalcReport(
        planet=table.planet,
        definition_hash=table.definition_hash,
        load_case_source=table.source_kind.value,
        seed=table.seed,
        n_samples=table.n_samples,
        results=tuple(results),
        n_within_allowable=n_within,
        n_exceeds_allowable=n_exceeds,
        status=overall_status,
        status_label=overall_status_label,
        labels=tuple(report_labels),
    )
