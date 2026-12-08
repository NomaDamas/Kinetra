"""Fluid research evidence grades (`R-FL-0`, `R-FL-1`, `R-FL-2`), metadata schema, and non-verdict guard (FL-07).

    grade = classify_fluid_research_grade(convergence=..., benchmark_reference=...)
    meta = FluidResearchMetadata(...)
    card = build_fluid_research_card(meta)
    assert_not_verdict_promoted(meta)  # or reject_fluid_research_as_verdict(payload)

Offline particle/grid fluid runs (SPH/DFSPH, MPM, WCSPH) live on a **separate research track** (`R-FL`)
from Kinetra's rigid-body verdict ladder (`L0` / `L1` / `L2` / `L3`). Per `docs/plan/studio-plan.md`
§4.5 & §15.2, `docs/research/fluid/offline-fluid-research.md` §6, and issue #306 (FL-07):

- **V1 (Honest verdict):** MuJoCo native Monte Carlo (`L2`) is the only verdict engine. Offline fluid
  research outputs MUST carry the exact Korean banner `"연구 실행(유체): 판정이 아닙니다"`, fixed
  `is_verdict = False`, `verdict = None`, and MUST NEVER be promoted into an `L2` verdict or carry /
  contribute to `p_success`, `ci_low`, `ci_high`, or `FEASIBLE_FOUND` / `INFEASIBLE_NECESSARY_CONDITION`.
- **Three research grades (`FluidResearchGrade`):**
  1. `R-FL-0` — `"연구 실행(유체 · 미검증 해상도): 판정이 아닙니다"`:
     Single-resolution offline fluid run (resolution convergence not checked or not within threshold).
  2. `R-FL-1` — `"연구 실행(유체 · 해상도 수렴 확인): 판정이 아닙니다"`:
     Two or more distinct resolutions evaluated for the target physical quantity with recorded relative
     change within the explicit convergence threshold (`convergence.checked is True` and converged).
  3. `R-FL-2` — `"연구 실행(유체 · 공개 사례 대조 완료): 판정이 아닙니다"`:
     Satisfies `R-FL-1`, plus at least one cited public experimental or analytic benchmark comparison
     (`FL-08`, with source citation, measured error, and reproducibility seed/platform tag). Even
     `R-FL-2` remains strictly non-verdict (`is_verdict = False`, never L2 or `p_success`).
- **V5 (Clean provenance):** Gravity and liquid density/viscosity are never hardcoded in this module;
  every physical property entry carries a V5 `Badge` (`cite`, `declared`, `estimate`, `default`; never
  `sim`) and `Source`. Liquids placed on planets without natural surface liquids (`mars`, `moon` via
  `kinetra_core.has_natural_surface_liquid`) automatically require `Badge.DECLARED` and include the
  planetary non-natural liquid warning notice (FL-02c).
- **Mandatory card fields (FL-07 DoD & §6.2 contract):**
  Every `FluidResearchMetadata` / serialized JSON payload / UI card includes all 10 required sections:
  `grade`, `is_verdict` (`False`), `verdict` (`None`), `banner_ko`, `engine`, `discretization`,
  `convergence`, `run_count` (+ `seed`, `precision`, `platform_tag`), `fluid_properties`,
  `benchmark_reference`, and `out_of_scope` — and structurally forbids `p_success`, `ci_low`,
  `ci_high`, and `L0`/`L1`/`L2`/`L3` grade values.
"""

from __future__ import annotations

import json
import math
import re
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

from kinetra_core import (
    BADGE_LABEL_KO,
    BODY_IDS,
    Badge,
    Quantity,
    Source,
    Unit,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
)
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

# ---------------------------------------------------------------------------
# Policy constants & mandatory Korean labels (FL-07 / studio-plan.md §15.2)
# ---------------------------------------------------------------------------

FLUID_RESEARCH_BANNER_KO = "연구 실행(유체): 판정이 아닙니다"
"""Mandatory top-level Korean banner on every offline fluid research output and card (FL-07 DoD)."""

FLUID_RESEARCH_OUT_OF_SCOPE_KO = "완전 CFD 아님 · 난류 경계층/공동/조파저항/실물 검증 미포함"
"""Mandatory scope boundary statement (§6.2 item 10)."""

CONVERGENCE_UNCHECKED_NOTICE_KO = "해상도 수렴 미확인"
"""Mandatory notice when resolution convergence has not been checked (§6.2 item 6)."""

CONVERGENCE_NOT_MET_NOTICE_KO = "해상도 수렴 미충족"
"""Notice when multi-resolution runs were compared but exceeded the relative change threshold."""

BENCHMARK_NONE_NOTICE_KO = "공개 사례 대조 없음"
"""Mandatory notice when no FL-08 public benchmark comparison is linked (§6.2 item 9)."""

NON_MONTE_CARLO_NOTICE_KO = "몬테카를로 판정이 아닌 오프라인 유체 연구 실행"
"""Explicit note distinguishing `run_count` from L2 Monte Carlo sample counts (§6.2 item 7)."""

DEFAULT_CONVERGENCE_THRESHOLD_PCT = 5.0
"""Default relative-change threshold [%] for `R-FL-1` resolution convergence classification."""

NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO = "행성 자연 액체 없음(사용자 선언 액체)"
"""Prefix for the automatic FL-02c warning when a liquid is used on a planet without natural surface liquid."""

FORBIDDEN_VERDICT_KEYS: frozenset[str] = frozenset(
    {
        "p_success",
        "ci_low",
        "ci_high",
        "ci_method",
        "verdict_status",
        "feasibility",
        "feasibility_verdict",
        "l2_verdict",
        "mc_verdict",
        "n_met",
        "n_failed",
    }
)
"""Keys that belong exclusively to L2 Monte Carlo verdicts and are structurally forbidden in fluid research payloads."""

VERDICT_LADDER_CODES: frozenset[str] = frozenset({"L0", "L1", "L2", "L3"})
"""Kinetra rigid-body verdict ladder codes; never valid on the `R-FL` fluid research track."""

FORBIDDEN_VERDICT_TEXT_TOKENS: tuple[str, ...] = (
    "p_success",
    "FEASIBLE_FOUND",
    "INFEASIBLE_NECESSARY_CONDITION",
    "NOT_FOUND_IN_BUDGET",
    "L2 판정",
    "판정 완료",
    "실현 가능 판정",
    "불가능 판정",
)
"""Verdict-claiming tokens forbidden in free-text labels/summaries of a fluid research card."""

ALLOWED_FLUID_PROPERTY_BADGES: frozenset[Badge] = frozenset(
    {Badge.CITE, Badge.DECLARED, Badge.ESTIMATE, Badge.DEFAULT}
)
"""Permitted V5 badges for injected fluid/gravity properties (§6.2 item 8; never `sim`)."""

# ---------------------------------------------------------------------------
# Enums & scalar aliases
# ---------------------------------------------------------------------------

_PositiveFloat = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
_NonNegativeFloat = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]


class FluidResearchGrade(StrEnum):
    """Separate offline fluid research evidence grades (`offline-fluid-research.md` §6.1)."""

    R_FL_0 = "R-FL-0"
    R_FL_1 = "R-FL-1"
    R_FL_2 = "R-FL-2"


FLUID_RESEARCH_GRADE_LABELS_KO: dict[FluidResearchGrade, str] = {
    FluidResearchGrade.R_FL_0: "연구 실행(유체 · 미검증 해상도): 판정이 아닙니다",
    FluidResearchGrade.R_FL_1: "연구 실행(유체 · 해상도 수렴 확인): 판정이 아닙니다",
    FluidResearchGrade.R_FL_2: "연구 실행(유체 · 공개 사례 대조 완료): 판정이 아닙니다",
}
"""Grade-specific Korean display labels matching `offline-fluid-research.md` §6.1 verbatim."""


class FluidSolverMethod(StrEnum):
    """Supported offline particle/grid fluid discretization methods (§3 & §6.2 item 4)."""

    DFSPH = "DFSPH"
    MPM = "MPM"
    WCSPH = "WCSPH"
    IISPH = "IISPH"
    PCISPH = "PCISPH"
    PBF = "PBF"
    FLIP = "FLIP"


class FluidCouplingMode(StrEnum):
    """Rigid-fluid coupling boundary mode (§5 & §6.2 item 4)."""

    ONE_WAY_KINEMATIC = "one_way_kinematic"
    TWO_WAY_INTERNAL = "two_way_internal"
    UNCOUPLED = "uncoupled"


class FluidPrecision(StrEnum):
    """Floating-point precision of the offline fluid solver (§6.2 item 7)."""

    FLOAT32 = "float32"
    FLOAT64 = "float64"


# ---------------------------------------------------------------------------
# Errors
# ---------------------------------------------------------------------------


class FluidResearchGuardError(ValueError):
    """Raised when a fluid research output violates non-verdict isolation or promotion guards (V1)."""


# ---------------------------------------------------------------------------
# Strict base model & validators
# ---------------------------------------------------------------------------


def _non_blank(value: str, field_name: str) -> str:
    stripped = value.strip()
    if not stripped:
        raise ValueError(f"{field_name} must not be blank")
    return stripped


def _check_no_verdict_tokens(text: str, field_name: str) -> str:
    lowered = text.casefold()
    for token in FORBIDDEN_VERDICT_TEXT_TOKENS:
        if token.casefold() in lowered:
            raise FluidResearchGuardError(
                f"{field_name} must not claim a verdict or reference {token!r}: got {text!r}"
            )
    return text


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Metadata sub-models (§6.2 contract items 4–9)
# ---------------------------------------------------------------------------


class FluidEngineInfo(_Strict):
    """Offline fluid engine identity, solver method, and coupling mode (§6.2 item 4)."""

    name: str = Field(min_length=1, max_length=100)
    version: str = Field(min_length=1, max_length=80)
    solver_method: FluidSolverMethod
    coupling_mode: FluidCouplingMode
    license_spdx: str | None = Field(default=None, max_length=120)

    @field_validator("name", "version")
    @classmethod
    def _validate_non_blank(cls, v: str, info) -> str:
        return _non_blank(v, f"engine.{info.field_name}")

    @field_validator("license_spdx")
    @classmethod
    def _validate_license_optional(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "engine.license_spdx")


class FluidDiscretizationInfo(_Strict):
    """Spatial and temporal discretization of the offline fluid run (§6.2 item 5)."""

    particle_spacing_m: _PositiveFloat
    """Characteristic particle spacing or radius dx [m]."""
    particle_count: _PositiveInt
    """Total fluid particle count N_p."""
    dt_s: _PositiveFloat
    """Time step size dt [s]."""
    substeps: _PositiveInt
    """Number of solver substeps per output frame/step."""
    total_time_s: _PositiveFloat
    """Total simulated physical duration T [s]."""
    grid_resolution: tuple[_PositiveInt, _PositiveInt, _PositiveInt] | None = None
    """Background grid resolution (Nx, Ny, Nz) when using a grid/hybrid solver such as MPM/FLIP."""

    @model_validator(mode="after")
    def _dt_does_not_exceed_total_time(self) -> "FluidDiscretizationInfo":
        if self.dt_s > self.total_time_s + 1e-12:
            raise ValueError(
                f"discretization.dt_s ({self.dt_s}) must not exceed total_time_s ({self.total_time_s})"
            )
        return self


class ResolutionSample(_Strict):
    """One resolution point in a grid/particle refinement convergence check."""

    label: str = Field(min_length=1, max_length=60)
    particle_spacing_m: _PositiveFloat
    particle_count: _PositiveInt
    metric_value: Annotated[float, Field(strict=True, allow_inf_nan=False)]

    @field_validator("label")
    @classmethod
    def _validate_label(cls, v: str) -> str:
        return _non_blank(v, "convergence.resolutions[].label")


class FluidConvergenceInfo(_Strict):
    """Resolution convergence record for the fluid research run (§6.2 item 6).

    - When `checked` is `False`, `status_ko` MUST contain `"해상도 수렴 미확인"`.
    - When `checked` is `True`, at least two distinct `particle_spacing_m` resolution samples,
      a `metric_name`, and `relative_diff_pct` are required. `converged` is `True` iff
      `checked` is `True` and `relative_diff_pct <= threshold_pct`.
    """

    checked: bool
    metric_name: str | None = Field(default=None, max_length=120)
    metric_unit: str | None = Field(default=None, max_length=40)
    resolutions: tuple[ResolutionSample, ...] = ()
    relative_diff_pct: _NonNegativeFloat | None = None
    threshold_pct: _PositiveFloat = DEFAULT_CONVERGENCE_THRESHOLD_PCT
    status_ko: str = Field(default="", max_length=200)

    @field_validator("metric_name", "metric_unit")
    @classmethod
    def _validate_optional_text(cls, v: str | None, info) -> str | None:
        return None if v is None else _non_blank(v, f"convergence.{info.field_name}")

    @model_validator(mode="after")
    def _validate_convergence_consistency(self) -> "FluidConvergenceInfo":
        if not self.checked:
            if not self.status_ko:
                object.__setattr__(self, "status_ko", CONVERGENCE_UNCHECKED_NOTICE_KO)
            elif CONVERGENCE_UNCHECKED_NOTICE_KO not in self.status_ko:
                raise ValueError(
                    f"unchecked convergence must include {CONVERGENCE_UNCHECKED_NOTICE_KO!r} in status_ko"
                )
            return self

        if len(self.resolutions) < 2:
            raise ValueError("checked convergence requires at least 2 resolution samples")
        distinct_spacings = {r.particle_spacing_m for r in self.resolutions}
        if len(distinct_spacings) < 2:
            raise ValueError("checked convergence requires at least 2 distinct particle_spacing_m values")
        if self.metric_name is None:
            raise ValueError("checked convergence requires metric_name")
        if self.relative_diff_pct is None:
            raise ValueError("checked convergence requires relative_diff_pct")

        expected_status = (
            f"해상도 수렴 확인 ({self.metric_name}: 상대 차이 {self.relative_diff_pct:.2f}%, "
            f"임계 {self.threshold_pct:.2f}% 이내)"
            if self.relative_diff_pct <= self.threshold_pct
            else f"{CONVERGENCE_NOT_MET_NOTICE_KO} ({self.metric_name}: 상대 차이 "
            f"{self.relative_diff_pct:.2f}%, 임계 {self.threshold_pct:.2f}% 초과)"
        )
        if not self.status_ko:
            object.__setattr__(self, "status_ko", expected_status)
        _check_no_verdict_tokens(self.status_ko, "convergence.status_ko")
        return self

    @property
    def is_converged(self) -> bool:
        """True iff resolution convergence was checked across >=2 resolutions and met the threshold."""
        return (
            self.checked
            and self.relative_diff_pct is not None
            and self.relative_diff_pct <= self.threshold_pct
        )

    @classmethod
    def unchecked(cls, *, note_ko: str | None = None) -> "FluidConvergenceInfo":
        """Factory for a single-resolution run whose convergence has not been checked (`R-FL-0`)."""
        status = (
            CONVERGENCE_UNCHECKED_NOTICE_KO
            if note_ko is None
            else f"{CONVERGENCE_UNCHECKED_NOTICE_KO} ({_non_blank(note_ko, 'note_ko')})"
        )
        return cls(checked=False, status_ko=status)

    @classmethod
    def from_two_resolutions(
        cls,
        *,
        metric_name: str,
        coarse: ResolutionSample,
        fine: ResolutionSample,
        metric_unit: str | None = None,
        threshold_pct: float = DEFAULT_CONVERGENCE_THRESHOLD_PCT,
    ) -> "FluidConvergenceInfo":
        """Compute relative difference between a coarse and fine resolution run."""
        if coarse.particle_spacing_m <= fine.particle_spacing_m:
            raise ValueError(
                "coarse.particle_spacing_m must be strictly greater than fine.particle_spacing_m"
            )
        denom = max(abs(fine.metric_value), abs(coarse.metric_value))
        if denom == 0.0:
            rel_diff_pct = 0.0
        else:
            rel_diff_pct = abs(fine.metric_value - coarse.metric_value) / denom * 100.0
        if not math.isfinite(rel_diff_pct):
            raise ValueError("computed relative_diff_pct is not finite")
        return cls(
            checked=True,
            metric_name=metric_name,
            metric_unit=metric_unit,
            resolutions=(coarse, fine),
            relative_diff_pct=rel_diff_pct,
            threshold_pct=threshold_pct,
        )


class FluidPlatformTag(_Strict):
    """Platform and backend identity for an offline fluid research run (§6.2 item 7)."""

    os: str = Field(min_length=1, max_length=80)
    arch: str = Field(min_length=1, max_length=40)
    backend: str = Field(min_length=1, max_length=60)
    """Execution backend, e.g. `cpu`, `metal`, `cuda`, `rocm`."""
    device_name: str = Field(min_length=1, max_length=160)
    driver_version: str | None = Field(default=None, max_length=120)
    python_version: str = Field(min_length=1, max_length=40)

    @field_validator("os", "arch", "backend", "device_name", "python_version")
    @classmethod
    def _validate_required(cls, v: str, info) -> str:
        return _non_blank(v, f"platform_tag.{info.field_name}")

    @field_validator("driver_version")
    @classmethod
    def _validate_driver(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "platform_tag.driver_version")


class FluidPropertiesProvenance(_Strict):
    """Injected liquid and planet-gravity constants with V5 badges/sources (§5.2 & §6.2 item 8).

    Never hardcodes planet gravity or liquid density: build via `from_core(...)` or pass explicit
    `Quantity` objects carrying V5 `Badge` (`cite` / `declared` / `estimate` / `default`) and `Source`.
    When `planet_id` has no natural surface liquid for `liquid_id` (e.g., Mars or Moon), `density`
    and `dynamic_viscosity` MUST carry `Badge.DECLARED` and `planet_liquid_warning_ko` is populated
    automatically.
    """

    planet_id: str = Field(min_length=1, max_length=40)
    liquid_id: str = Field(min_length=1, max_length=60)
    density: Quantity
    dynamic_viscosity: Quantity
    gravity: Quantity
    planet_liquid_warning_ko: str | None = Field(default=None, max_length=300)

    @field_validator("planet_id", "liquid_id")
    @classmethod
    def _validate_ids(cls, v: str, info) -> str:
        return _non_blank(v, f"fluid_properties.{info.field_name}")

    @model_validator(mode="after")
    def _validate_units_badges_and_planet_liquid(self) -> "FluidPropertiesProvenance":
        if self.density.unit is not Unit.KG_PER_M3 or self.density.value <= 0:
            raise ValueError("fluid_properties.density must be positive with unit kg/m^3")
        if self.dynamic_viscosity.unit is not Unit.PA_S or self.dynamic_viscosity.value <= 0:
            raise ValueError("fluid_properties.dynamic_viscosity must be positive with unit Pa*s")
        if self.gravity.unit is not Unit.M_PER_S2 or self.gravity.value <= 0:
            raise ValueError("fluid_properties.gravity must be positive with unit m/s^2")

        for name, qty in (
            ("density", self.density),
            ("dynamic_viscosity", self.dynamic_viscosity),
            ("gravity", self.gravity),
        ):
            if qty.badge not in ALLOWED_FLUID_PROPERTY_BADGES:
                raise ValueError(
                    f"fluid_properties.{name}.badge must be one of cite/declared/estimate/default, "
                    f"got {qty.badge.value!r}"
                )

        if self.planet_id in BODY_IDS and not has_natural_surface_liquid(self.planet_id, self.liquid_id):
            if self.density.badge is not Badge.DECLARED or self.dynamic_viscosity.badge is not Badge.DECLARED:
                raise ValueError(
                    f"planet {self.planet_id!r} has no natural surface liquid {self.liquid_id!r}; "
                    "density and dynamic_viscosity must carry Badge.DECLARED (FL-02c)"
                )
            body = load_body(self.planet_id)
            expected_note = (
                f"{NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO}: "
                f"{body.name}({self.planet_id}) 표면에는 자연 액체({self.liquid_id})가 없으며 "
                f"사용자 선언 값({BADGE_LABEL_KO[Badge.DECLARED]})으로 실행함"
            )
            if not self.planet_liquid_warning_ko:
                object.__setattr__(self, "planet_liquid_warning_ko", expected_note)
            elif NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO not in self.planet_liquid_warning_ko:
                raise ValueError(
                    "planet_liquid_warning_ko for a planet without natural surface liquid must "
                    f"include {NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO!r}"
                )
        return self

    @classmethod
    def from_core(
        cls,
        *,
        planet_id: str,
        liquid_id: str,
        declared_density: Quantity | None = None,
        declared_viscosity: Quantity | None = None,
    ) -> "FluidPropertiesProvenance":
        """Build provenance directly from `kinetra_core.load_body` and `kinetra_core.load_liquid`.

        For planets with natural surface liquids (e.g., Earth + freshwater/seawater), cited values
        are loaded from `data/bodies` and `data/liquids`. For planets without natural surface liquids
        (Mars, Moon), pass `declared_density` and `declared_viscosity` with `Badge.DECLARED` (FL-02c).
        """
        body = load_body(planet_id)
        if declared_density is not None and declared_viscosity is not None:
            rho = declared_density
            mu = declared_viscosity
        else:
            liquid = load_liquid(liquid_id)
            rho = Quantity(
                value=liquid.density.value,
                unit=liquid.density.unit,
                badge=liquid.density.badge,
                source=liquid.density.source,
            )
            mu = Quantity(
                value=liquid.dynamic_viscosity.value,
                unit=liquid.dynamic_viscosity.unit,
                badge=liquid.dynamic_viscosity.badge,
                source=liquid.dynamic_viscosity.source,
            )
        g = Quantity(
            value=body.gravity.value,
            unit=body.gravity.unit,
            badge=body.gravity.badge,
            source=body.gravity.source,
        )
        return cls(
            planet_id=planet_id,
            liquid_id=liquid_id,
            density=rho,
            dynamic_viscosity=mu,
            gravity=g,
        )


class BenchmarkComparisonRef(_Strict):
    """Reference to an FL-08 public experimental or analytic benchmark comparison (§6.2 item 9).

    Required to attain `R-FL-2`. Carries V5 `Source` provenance and explicit error metrics without
    turning the result into a pass/fail verdict.
    """

    benchmark_id: str = Field(min_length=1, max_length=60)
    title: str = Field(min_length=1, max_length=200)
    metric_name: str = Field(min_length=1, max_length=120)
    relative_error_pct: _NonNegativeFloat
    source: Source
    report_ref: str | None = Field(default=None, max_length=300)

    @field_validator("benchmark_id", "title", "metric_name")
    @classmethod
    def _validate_text(cls, v: str, info) -> str:
        return _non_blank(v, f"benchmark_reference.{info.field_name}")

    @field_validator("report_ref")
    @classmethod
    def _validate_report_ref(cls, v: str | None) -> str | None:
        return None if v is None else _non_blank(v, "benchmark_reference.report_ref")

    @model_validator(mode="after")
    def _source_has_locator_or_url(self) -> "BenchmarkComparisonRef":
        if not (self.source.locator or self.source.url):
            raise ValueError(
                "benchmark_reference.source must include locator or url for public benchmark citation (V5)"
            )
        return self


# ---------------------------------------------------------------------------
# Grade classification
# ---------------------------------------------------------------------------


def classify_fluid_research_grade(
    *,
    convergence: FluidConvergenceInfo,
    benchmark_reference: BenchmarkComparisonRef | None = None,
    has_reproducibility_metadata: bool = True,
) -> FluidResearchGrade:
    """Classify an offline fluid research run into `R-FL-0`, `R-FL-1`, or `R-FL-2`.

    Rules (`docs/research/fluid/offline-fluid-research.md` §6.1):
    - `R-FL-0`: resolution convergence is unchecked or did not converge within `threshold_pct`.
      Even if a benchmark reference is supplied, an unconverged run cannot skip `R-FL-1`.
    - `R-FL-1`: `convergence.is_converged` is `True` (at least two distinct resolutions checked and
      `relative_diff_pct <= threshold_pct`), without a cited public benchmark comparison (or without
      reproducibility seed/platform metadata).
    - `R-FL-2`: `convergence.is_converged` is `True`, a valid `benchmark_reference` with V5 citation
      is attached, and `has_reproducibility_metadata` is `True`.

    Never returns any `L0`/`L1`/`L2`/`L3` verdict ladder code.
    """
    if not convergence.is_converged:
        return FluidResearchGrade.R_FL_0
    if benchmark_reference is not None and has_reproducibility_metadata:
        return FluidResearchGrade.R_FL_2
    return FluidResearchGrade.R_FL_1


def grade_label_ko(grade: FluidResearchGrade) -> str:
    """Return the canonical Korean grade label for `grade`."""
    return FLUID_RESEARCH_GRADE_LABELS_KO[grade]


# ---------------------------------------------------------------------------
# FluidResearchMetadata (§6.2 complete 10-field contract)
# ---------------------------------------------------------------------------


class FluidResearchMetadata(_Strict):
    """Canonical metadata attached to every offline fluid research output and UI card (FL-07).

    Structural non-verdict guarantees:
    - `grade` is strictly one of `R-FL-0`, `R-FL-1`, `R-FL-2` (never `L0`..`L3`) and MUST NOT exceed
      the grade supported by `convergence` and `benchmark_reference`.
    - `is_verdict` is strictly `Literal[False]` (always `False`).
    - `verdict` is strictly `Literal[None]` (always `None`).
    - `p_success` (and `ci_low`, `ci_high`, etc.) is not a field on this model and is rejected by
      `extra="forbid"` plus explicit pre-validation guard.
    - `banner_ko` is strictly `Literal["연구 실행(유체): 판정이 아닙니다"]`.
    - `grade_label_ko` matches `FLUID_RESEARCH_GRADE_LABELS_KO[grade]` and always contains
      `"판정이 아닙니다"`.
    """

    grade: FluidResearchGrade
    is_verdict: Literal[False] = False
    verdict: Literal[None] = None
    banner_ko: Literal["연구 실행(유체): 판정이 아닙니다"] = FLUID_RESEARCH_BANNER_KO
    grade_label_ko: str = ""
    engine: FluidEngineInfo
    discretization: FluidDiscretizationInfo
    convergence: FluidConvergenceInfo
    run_count: _PositiveInt
    non_monte_carlo_notice_ko: str = NON_MONTE_CARLO_NOTICE_KO
    seed: _NonNegativeInt
    precision: FluidPrecision
    platform_tag: FluidPlatformTag
    fluid_properties: FluidPropertiesProvenance
    benchmark_reference: BenchmarkComparisonRef | None = None
    benchmark_status_ko: str = ""
    out_of_scope: str = FLUID_RESEARCH_OUT_OF_SCOPE_KO

    @model_validator(mode="before")
    @classmethod
    def _reject_verdict_fields_and_ladder_grades(cls, data: Any) -> Any:
        if isinstance(data, Mapping):
            forbidden = sorted(FORBIDDEN_VERDICT_KEYS.intersection(data.keys()))
            if forbidden:
                raise FluidResearchGuardError(
                    f"fluid research metadata cannot contain L2 verdict / probability fields: {forbidden}"
                )
            raw_grade = data.get("grade")
            if isinstance(raw_grade, str) and raw_grade.strip().upper() in VERDICT_LADDER_CODES:
                raise FluidResearchGuardError(
                    f"fluid research grade cannot use verdict ladder code {raw_grade!r}; "
                    "only R-FL-0, R-FL-1, R-FL-2 are permitted"
                )
            if data.get("is_verdict") is True:
                raise FluidResearchGuardError(
                    "fluid research output can never be marked is_verdict=True (V1)"
                )
            if data.get("verdict") is not None:
                raise FluidResearchGuardError(
                    "fluid research output can never carry a non-None verdict (V1)"
                )
        return data

    @model_validator(mode="after")
    def _validate_grade_and_labels(self) -> "FluidResearchMetadata":
        expected_grade = classify_fluid_research_grade(
            convergence=self.convergence,
            benchmark_reference=self.benchmark_reference,
            has_reproducibility_metadata=True,
        )
        grade_rank = {
            FluidResearchGrade.R_FL_0: 0,
            FluidResearchGrade.R_FL_1: 1,
            FluidResearchGrade.R_FL_2: 2,
        }
        if grade_rank[self.grade] > grade_rank[expected_grade]:
            raise FluidResearchGuardError(
                f"claimed grade {self.grade.value} exceeds evidence-supported grade "
                f"{expected_grade.value} (convergence.is_converged={self.convergence.is_converged}, "
                f"benchmark_reference={'present' if self.benchmark_reference else 'none'})"
            )

        expected_label = FLUID_RESEARCH_GRADE_LABELS_KO[self.grade]
        if not self.grade_label_ko:
            object.__setattr__(self, "grade_label_ko", expected_label)
        elif self.grade_label_ko != expected_label:
            raise ValueError(
                f"grade_label_ko must match {expected_label!r} for {self.grade.value}, "
                f"got {self.grade_label_ko!r}"
            )

        if self.benchmark_reference is None:
            if not self.benchmark_status_ko:
                object.__setattr__(self, "benchmark_status_ko", BENCHMARK_NONE_NOTICE_KO)
            elif BENCHMARK_NONE_NOTICE_KO not in self.benchmark_status_ko:
                raise ValueError(
                    f"benchmark_status_ko must include {BENCHMARK_NONE_NOTICE_KO!r} when "
                    "benchmark_reference is None"
                )
        else:
            if not self.benchmark_status_ko:
                ref = self.benchmark_reference
                object.__setattr__(
                    self,
                    "benchmark_status_ko",
                    f"공개 사례 대조 완료: {ref.benchmark_id} ({ref.metric_name} 상대 오차 {ref.relative_error_pct:.2f}%)",
                )

        if not self.out_of_scope.strip():
            raise ValueError("out_of_scope must not be blank")
        if "완전 CFD 아님" not in self.out_of_scope:
            raise ValueError("out_of_scope must state '완전 CFD 아님'")
        if not self.non_monte_carlo_notice_ko.strip():
            raise ValueError("non_monte_carlo_notice_ko must not be blank")

        _check_no_verdict_tokens(self.grade_label_ko, "grade_label_ko")
        _check_no_verdict_tokens(self.benchmark_status_ko, "benchmark_status_ko")
        _check_no_verdict_tokens(self.out_of_scope, "out_of_scope")
        _check_no_verdict_tokens(self.non_monte_carlo_notice_ko, "non_monte_carlo_notice_ko")
        return self

    @classmethod
    def create(
        cls,
        *,
        engine: FluidEngineInfo,
        discretization: FluidDiscretizationInfo,
        convergence: FluidConvergenceInfo,
        run_count: int,
        seed: int,
        precision: FluidPrecision,
        platform_tag: FluidPlatformTag,
        fluid_properties: FluidPropertiesProvenance,
        benchmark_reference: BenchmarkComparisonRef | None = None,
        out_of_scope: str = FLUID_RESEARCH_OUT_OF_SCOPE_KO,
    ) -> "FluidResearchMetadata":
        """Construct `FluidResearchMetadata` with automatically classified `FluidResearchGrade`."""
        grade = classify_fluid_research_grade(
            convergence=convergence,
            benchmark_reference=benchmark_reference,
            has_reproducibility_metadata=True,
        )
        return cls(
            grade=grade,
            engine=engine,
            discretization=discretization,
            convergence=convergence,
            run_count=run_count,
            seed=seed,
            precision=precision,
            platform_tag=platform_tag,
            fluid_properties=fluid_properties,
            benchmark_reference=benchmark_reference,
            out_of_scope=out_of_scope,
        )

    def to_card_dict(self) -> dict[str, Any]:
        """Serialize into a deterministic JSON-compatible card dictionary (FL-07 DoD).

        Explicitly surfaces resolution (`particle_spacing_m`, `particle_count`, `grid_resolution`),
        `run_count`, `convergence` (`checked`, `is_converged`, `status_ko`), `grade`, `banner_ko`,
        `is_verdict` (`False`), `verdict` (`None`), and never includes `p_success` or verdict fields.
        """
        data = self.model_dump(mode="json")
        data["convergence"]["is_converged"] = self.convergence.is_converged
        data["card_summary"] = {
            "grade": self.grade.value,
            "banner_ko": self.banner_ko,
            "grade_label_ko": self.grade_label_ko,
            "is_verdict": False,
            "verdict": None,
            "resolution_spacing_m": self.discretization.particle_spacing_m,
            "particle_count": self.discretization.particle_count,
            "grid_resolution": (
                list(self.discretization.grid_resolution)
                if self.discretization.grid_resolution is not None
                else None
            ),
            "run_count": self.run_count,
            "convergence_checked": self.convergence.checked,
            "convergence_met": self.convergence.is_converged,
            "convergence_status_ko": self.convergence.status_ko,
            "benchmark_status_ko": self.benchmark_status_ko,
            "out_of_scope": self.out_of_scope,
        }
        return data

    def to_json(self) -> str:
        """Canonical UTF-8 JSON representation of the research metadata."""
        return json.dumps(self.model_dump(mode="json"), ensure_ascii=False, sort_keys=True)


# ---------------------------------------------------------------------------
# Structural non-verdict guards (FL-07 V1 isolation boundary)
# ---------------------------------------------------------------------------


def _scan_mapping_for_forbidden_keys(obj: Any, *, path: str = "$") -> list[str]:
    """Recursively locate any L2 verdict / `p_success` keys anywhere in a nested payload."""
    found: list[str] = []
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            key_str = str(k)
            child_path = f"{path}.{key_str}"
            if key_str in FORBIDDEN_VERDICT_KEYS:
                found.append(child_path)
            found.extend(_scan_mapping_for_forbidden_keys(v, path=child_path))
    elif isinstance(obj, Sequence) and not isinstance(obj, (str, bytes, bytearray)):
        for idx, item in enumerate(obj):
            found.extend(_scan_mapping_for_forbidden_keys(item, path=f"{path}[{idx}]"))
    return found


def assert_not_verdict_promoted(payload: FluidResearchMetadata | Mapping[str, Any]) -> None:
    """Assert that a fluid research metadata object or JSON mapping cannot masquerade as an L2 verdict.

    Checks:
    1. No `p_success`, `ci_low`, `ci_high`, `n_met`, `n_failed`, or other L2 verdict keys appear
       anywhere in the payload tree.
    2. `grade` is strictly one of `R-FL-0`, `R-FL-1`, `R-FL-2` (never `L0`/`L1`/`L2`/`L3`).
    3. `is_verdict` is `False` and `verdict` is `None`.
    4. `banner_ko` equals `"연구 실행(유체): 판정이 아닙니다"`.
    5. Resolution (`discretization`), `run_count`, and `convergence` status are present.

    Raises `FluidResearchGuardError` on any violation.
    """
    if isinstance(payload, FluidResearchMetadata):
        raw = payload.model_dump(mode="json")
    elif isinstance(payload, Mapping):
        raw = dict(payload)
    else:
        raise FluidResearchGuardError(
            f"expected FluidResearchMetadata or Mapping, got {type(payload).__name__}"
        )

    forbidden_paths = _scan_mapping_for_forbidden_keys(raw)
    if forbidden_paths:
        raise FluidResearchGuardError(
            f"fluid research payload contains forbidden verdict/probability fields: {forbidden_paths}"
        )

    grade_val = raw.get("grade")
    if grade_val not in {g.value for g in FluidResearchGrade}:
        raise FluidResearchGuardError(
            f"invalid fluid research grade {grade_val!r}: must be R-FL-0, R-FL-1, or R-FL-2 (never L0~L3)"
        )

    if raw.get("is_verdict") is not False:
        raise FluidResearchGuardError(
            f"fluid research payload must have is_verdict=False, got {raw.get('is_verdict')!r}"
        )

    if raw.get("verdict") is not None:
        raise FluidResearchGuardError(
            f"fluid research payload must have verdict=None, got {raw.get('verdict')!r}"
        )

    if raw.get("banner_ko") != FLUID_RESEARCH_BANNER_KO:
        raise FluidResearchGuardError(
            f"fluid research payload must carry banner_ko={FLUID_RESEARCH_BANNER_KO!r}, "
            f"got {raw.get('banner_ko')!r}"
        )

    discretization = raw.get("discretization")
    if not isinstance(discretization, Mapping) or "particle_spacing_m" not in discretization or "particle_count" not in discretization:
        raise FluidResearchGuardError(
            "fluid research payload must include discretization resolution fields (particle_spacing_m, particle_count)"
        )

    run_count = raw.get("run_count")
    if not isinstance(run_count, int) or isinstance(run_count, bool) or run_count < 1:
        raise FluidResearchGuardError(
            f"fluid research payload must include positive integer run_count, got {run_count!r}"
        )

    convergence = raw.get("convergence")
    if not isinstance(convergence, Mapping) or not isinstance(convergence.get("checked"), bool):
        raise FluidResearchGuardError(
            "fluid research payload must include convergence.checked boolean"
        )


def reject_fluid_research_as_verdict(candidate: Any, *, target: str = "L2 verdict / p_success") -> None:
    """Guard for verdict-ingestion boundaries: reject any `FluidResearchMetadata` or `R-FL-*` payload.

    Call this at any boundary that accepts verdicts, Monte Carlo samples, or `p_success` inputs to
    make it structurally impossible for an offline fluid research output to enter an L2 verdict or
    aggregate probability.
    """
    if isinstance(candidate, FluidResearchMetadata):
        raise FluidResearchGuardError(
            f"cannot promote {candidate.grade.value} fluid research output into {target}: "
            f"{FLUID_RESEARCH_BANNER_KO}"
        )

    if isinstance(candidate, Mapping):
        grade = candidate.get("grade")
        banner = candidate.get("banner_ko")
        is_fluid_grade = isinstance(grade, str) and bool(re.fullmatch(r"R-FL-[012]", grade))
        is_fluid_banner = isinstance(banner, str) and FLUID_RESEARCH_BANNER_KO in banner
        if is_fluid_grade or is_fluid_banner:
            raise FluidResearchGuardError(
                f"cannot promote fluid research payload (grade={grade!r}) into {target}: "
                f"{FLUID_RESEARCH_BANNER_KO}"
            )

        # Also catch nested fluid research outputs smuggled inside a verdict container.
        for key, value in candidate.items():
            if isinstance(value, (FluidResearchMetadata, Mapping)):
                try:
                    reject_fluid_research_as_verdict(value, target=f"{target} (field {key!r})")
                except FluidResearchGuardError:
                    raise
            elif isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray)):
                for idx, item in enumerate(value):
                    if isinstance(item, (FluidResearchMetadata, Mapping)):
                        reject_fluid_research_as_verdict(item, target=f"{target} (field {key!r}[{idx}])")
        return

    # Duck-typed object carrying a `FluidResearchMetadata` attribute or `R-FL-*` grade attribute.
    nested_meta = getattr(candidate, "research_metadata", None) or getattr(candidate, "metadata", None)
    if isinstance(nested_meta, FluidResearchMetadata):
        raise FluidResearchGuardError(
            f"cannot promote object carrying {nested_meta.grade.value} FluidResearchMetadata "
            f"into {target}: {FLUID_RESEARCH_BANNER_KO}"
        )
    attr_grade = getattr(candidate, "grade", None)
    if isinstance(attr_grade, FluidResearchGrade) or (
        isinstance(attr_grade, str) and bool(re.fullmatch(r"R-FL-[012]", attr_grade))
    ):
        raise FluidResearchGuardError(
            f"cannot promote object with fluid research grade {attr_grade!r} into {target}: "
            f"{FLUID_RESEARCH_BANNER_KO}"
        )


def guard_verdict_inputs(
    items: Sequence[Any],
    *,
    target: str = "L2 verdict / p_success",
) -> None:
    """Reject a collection of candidate verdict inputs if ANY element is a fluid research output."""
    for idx, item in enumerate(items):
        reject_fluid_research_as_verdict(item, target=f"{target}[{idx}]")


__all__ = [
    "ALLOWED_FLUID_PROPERTY_BADGES",
    "BENCHMARK_NONE_NOTICE_KO",
    "CONVERGENCE_NOT_MET_NOTICE_KO",
    "CONVERGENCE_UNCHECKED_NOTICE_KO",
    "DEFAULT_CONVERGENCE_THRESHOLD_PCT",
    "FLUID_RESEARCH_BANNER_KO",
    "FLUID_RESEARCH_GRADE_LABELS_KO",
    "FLUID_RESEARCH_OUT_OF_SCOPE_KO",
    "FORBIDDEN_VERDICT_KEYS",
    "FORBIDDEN_VERDICT_TEXT_TOKENS",
    "NON_MONTE_CARLO_NOTICE_KO",
    "NON_NATURAL_PLANET_LIQUID_WARNING_PREFIX_KO",
    "VERDICT_LADDER_CODES",
    "BenchmarkComparisonRef",
    "FluidConvergenceInfo",
    "FluidCouplingMode",
    "FluidDiscretizationInfo",
    "FluidEngineInfo",
    "FluidPlatformTag",
    "FluidPrecision",
    "FluidPropertiesProvenance",
    "FluidResearchGrade",
    "FluidResearchGuardError",
    "FluidResearchMetadata",
    "FluidSolverMethod",
    "ResolutionSample",
    "assert_not_verdict_promoted",
    "classify_fluid_research_grade",
    "grade_label_ko",
    "guard_verdict_inputs",
    "reject_fluid_research_as_verdict",
]
