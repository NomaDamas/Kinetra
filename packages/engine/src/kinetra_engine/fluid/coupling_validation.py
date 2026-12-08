"""Rigid-fluid coupling scope validator and cited floating-box benchmark cross-check (FL-08, #307).

Defines:
1. **Coupling scope contract (`CouplingMode`, `CouplingScopeRequest`, `validate_coupling_scope`)**
   matching `docs/research/fluid/offline-fluid-research.md` §5:
   - `M1_ONE_WAY`: One-way kinematic coupling (MuJoCo rigid trajectory -> offline fluid splash/waves).
     Supported in S3; preserves MuJoCo's L2 trajectory hash; fluid reaction on rigid bodies is not modelled.
   - `M2_OFFLINE_TWO_WAY`: Self-contained 2-way FSI inside the offline fluid runner (e.g. Genesis Rigid +
     DFSPH/MPM or SPlisHSPlasH). Supported in S3 as an isolated **research run only** (`R-FL`, never an L2
     verdict), subject to Go/No-Go accuracy gates (G2: equilibrium draft error <= 5%).
   - `M3_COSIM_TWO_WAY`: Step-by-step co-simulation wrench exchange between MuJoCo and an external SPH solver.
     **Deferred / out of S3 scope** because explicit staggered coupling suffers unconditional added-mass
     instability when `m_a / m >= 1` (buoyant bodies with `rho_b / rho_w <= 0.5`, proven in FL-01
     `docs/research/fluids/mujoco-water.md` §5).
   - Explicitly rejects excluded engines (`openfoam` GPL-3.0, `fluidx3d` non-commercial), real-time particle
     fluid requests, and any attempt to promote offline fluid output to an L2 verdict (V1, V5).

2. **Cited quantitative benchmark comparison (`run_floating_box_benchmark`, `BOUSCASSE_2013_FLOATING_BOX`)**:
   - Reference case B3 from `docs/research/fluid/offline-fluid-research.md` §8.1:
     freely floating rectangular box (Bouscasse et al. 2013, *J. Fluids Struct.* 42:112-129 / SPHERIC Test
     Case 12 geometry: breadth `0.10 m`, height `0.05 m`, density ratio `0.5`).
   - Executes real deterministic cross-checks using Kinetra's own analytic & low-cost fluid stack:
     (a) L0 analytic equilibrium draft & metacentric stability (`FL-03d` `check_hydrostatics`),
     (b) MuJoCo dynamic settling equilibrium draft (`FL-03a` `BuoyancyRuntime`),
     (c) MuJoCo undamped free heave period without added mass (`FL-03a`) vs linear hydrostatic theory
         `T_0 = 2 * pi * sqrt(m / (rho_w * g * A_wp))`,
     (d) MuJoCo free heave period with added mass (`FL-03a` + `FL-03c` `AddedMassRuntime`) vs
         `T_a = 2 * pi * sqrt((m + m_a) / (rho_w * g * A_wp))`.
   - Records explicit error metrics (`abs_error`, `rel_error_pct`, gate thresholds), deterministic
     trajectory SHA-256 hash, V5 provenance (`load_body`, `load_liquid`, no hardcoded gravity or liquid
     density literals), and explicitly marks unexecuted external GPU SPH runs (B3-1 SPH static draft,
     B3-2 Bouscasse 2013 regular-wave FSI, and 2-level spatial convergence) as `"[확인 필요]"` so
     research evidence is never fabricated or overstated (`R-FL-0` ceiling until external SPH runs land).
"""

from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Literal

import mujoco
import numpy as np

from kinetra_core import Badge, Project, Quantity, Source, Unit, load_body, load_liquid

from ..compiler import build_body_tree, to_mjcf
from .added_mass import AddedMassRuntime, SubmergenceMode, added_mass_tensor, compile_added_mass
from .buoyancy import BuoyancyGeom, BuoyancyRuntime, WaterColumn, compile_buoyancy
from .hydrostatics import HydrostaticCheck, check_hydrostatics

# ---------------------------------------------------------------------------
# Honest labels, status tokens, and policy constants (V1 & V5)
# ---------------------------------------------------------------------------

RESEARCH_FLUID_BANNER_KO = "연구 실행(유체): 판정이 아닙니다"
"""Mandatory honest banner for every offline fluid research output (`studio-plan.md` 15.2, #306, #307)."""

PENDING_VERIFICATION_TAG = "[확인 필요]"
"""Marker for unexecuted external GPU/CPU SPH benchmark rows that must not be fabricated."""

G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT = 5.0
"""Go/No-Go gate G2 (`offline-fluid-research.md` §9.1): 2-way floating box draft error <= 5%."""

FL03_BASELINE_MAX_REL_ERROR_PCT = 1.0
"""Low-cost FL-03a/FL-03c MuJoCo baseline vs closed-form hand-calculation tolerance (<= 1%)."""

EXCLUDED_FLUID_ENGINES: frozenset[str] = frozenset({"openfoam", "fluidx3d"})
"""Engines explicitly excluded by policy/license (`studio-plan.md` 15.2, #307: GPL-3.0 / non-commercial)."""

SUPPORTED_OFFLINE_ENGINES: frozenset[str] = frozenset(
    {"genesis_dfsph", "genesis_mpm", "splishsplash", "mujoco_fl03_baseline"}
)

COUPLING_OUT_OF_SCOPE: tuple[str, ...] = (
    "실시간 입자 유체",
    "완전한 CFD (DNS/LES/RANS, 경계층 난류, 공동)",
    "OpenFOAM (GPL-3.0-or-later 배제)",
    "FluidX3D (비상업 독자 라이선스 배제)",
    "M3 MuJoCo-외부 SPH 매 스텝 코-시뮬레이션 양방향 결합 (부가질량 불안정성으로 S3 보류)",
)

ResearchFluidGrade = Literal["R-FL-0", "R-FL-1", "R-FL-2"]


# ---------------------------------------------------------------------------
# Rigid-fluid coupling scope validator (M1 / M2 / M3)
# ---------------------------------------------------------------------------


class CouplingMode(StrEnum):
    """Three rigid-fluid coupling modes defined in `docs/research/fluid/offline-fluid-research.md` §5.1."""

    M1_ONE_WAY = "M1_one_way"
    M2_OFFLINE_TWO_WAY = "M2_offline_two_way"
    M3_COSIM_TWO_WAY = "M3_cosim_two_way"


class CouplingSupportStatus(StrEnum):
    """Support tier of a rigid-fluid coupling mode in S3."""

    SUPPORTED = "supported"
    RESEARCH_ONLY = "research_only"
    DEFERRED = "deferred"


@dataclass(frozen=True)
class CouplingModeSpec:
    """Authoritative scope specification for one rigid-fluid coupling mode."""

    mode: CouplingMode
    code: Literal["M1", "M2", "M3"]
    name_ko: str
    name_en: str
    support_status: CouplingSupportStatus
    preserves_mujoco_l2_trajectory: bool
    supports_fluid_reaction_on_rigid: bool
    supports_mujoco_joints_and_break: bool
    fluid_output_is_verdict: Literal[False]
    explicit_added_mass_ratio_limit: float | None
    research_grade_ceiling: ResearchFluidGrade | None
    supported_phenomena: tuple[str, ...]
    limitations: tuple[str, ...]
    rationale_ko: str


_COUPLING_SPECS: dict[CouplingMode, CouplingModeSpec] = {
    CouplingMode.M1_ONE_WAY: CouplingModeSpec(
        mode=CouplingMode.M1_ONE_WAY,
        code="M1",
        name_ko="단방향 결합 (MuJoCo 강체 -> 오프라인 유체)",
        name_en="One-way kinematic coupling (MuJoCo -> offline fluid)",
        support_status=CouplingSupportStatus.SUPPORTED,
        preserves_mujoco_l2_trajectory=True,
        supports_fluid_reaction_on_rigid=False,
        supports_mujoco_joints_and_break=True,
        fluid_output_is_verdict=False,
        explicit_added_mass_ratio_limit=None,
        research_grade_ceiling="R-FL-2",
        supported_phenomena=(
            "입수 비산·물보라 생성 (운동학적 경계 재생)",
            "주행·낙하 강체에 의한 자유수면 변형 및 파도 시각화",
            "MuJoCo 저비용 유체층(FL-03a~d) L2 판정 궤적 해시 100% 보존",
        ),
        limitations=(
            "유체가 강체를 미는 반작용(파도 충격, 댐 붕괴수 떠밀림)은 강체 궤적에 반영되지 않음",
            "오프라인 유체 출력은 연구 실행(R-FL)이며 L2 판정이 아님",
        ),
        rationale_ko=(
            "MuJoCo 4.0.0이 기존 저비용 층으로 강체 궤적을 먼저 생성하고 오프라인 유체 엔진이 운동학적 경계로 "
            "재생하므로 결정론·궤적 해시·수치 안정성을 완벽히 보존한다."
        ),
    ),
    CouplingMode.M2_OFFLINE_TWO_WAY: CouplingModeSpec(
        mode=CouplingMode.M2_OFFLINE_TWO_WAY,
        code="M2",
        name_ko="오프라인 엔진 내부 양방향 결합 (연구 실행 전용)",
        name_en="Self-contained 2-way coupling inside offline fluid runner",
        support_status=CouplingSupportStatus.RESEARCH_ONLY,
        preserves_mujoco_l2_trajectory=False,
        supports_fluid_reaction_on_rigid=True,
        supports_mujoco_joints_and_break=False,
        fluid_output_is_verdict=False,
        explicit_added_mass_ratio_limit=None,
        research_grade_ceiling="R-FL-2",
        supported_phenomena=(
            "자유 부유체의 2방향 부력·히브·롤·표류 응답 (Bouscasse 2013 / SPHERIC Test 12)",
            "댐 붕괴수·파랑이 자유 강체를 밀고 전복시키는 장면",
            "엔진 내부 coupler(Genesis LegacyCoupler / SPlisHSPlasH) 기반 서브스텝 동기화",
        ),
        limitations=(
            "강체 솔버가 MuJoCo가 아니므로 MuJoCo 접촉·관절·파단(X-04b/CB-05)과 결과가 갈릴 수 있음",
            "절대 L2 판정이나 p_success에 편입할 수 없으며 R-FL 연구 실행으로 격리됨",
            "G2 게이트(정수 부유 흘수 오차 <= 5%) 미충족 시 M1로 폴백해야 함",
        ),
        rationale_ko=(
            "Project JSON의 형상·질량·중력(data/bodies)·액체 물성(data/liquids)을 오프라인 유체 엔진의 "
            "네이티브 씬으로 컴파일해 단일 루프에서 2방향 FSI를 수행하며, 결과는 R-FL 연구 등급으로만 보고한다."
        ),
    ),
    CouplingMode.M3_COSIM_TWO_WAY: CouplingModeSpec(
        mode=CouplingMode.M3_COSIM_TWO_WAY,
        code="M3",
        name_ko="코-시뮬레이션 양방향 결합 (MuJoCo <-> 외부 SPH, 보류)",
        name_en="Staggered co-simulation 2-way coupling (MuJoCo <-> external SPH, deferred)",
        support_status=CouplingSupportStatus.DEFERRED,
        preserves_mujoco_l2_trajectory=False,
        supports_fluid_reaction_on_rigid=True,
        supports_mujoco_joints_and_break=True,
        fluid_output_is_verdict=False,
        explicit_added_mass_ratio_limit=1.0,
        research_grade_ceiling=None,
        supported_phenomena=(),
        limitations=(
            "명시적 지연 유체력 교환(explicit staggered coupling)은 m_a / m >= 1 (밀도비 <= 0.5 부유체)에서 "
            "시간 간격을 줄여도 무조건 발산함 (FL-01 mujoco-water.md §5 증명)",
            "안정화를 위해 내부 반복(Aitken relaxation) 또는 암묵적 부가질량 행렬 전달이 필요해 S3 범위 밖",
            "S3에서는 보류(deferred)하며 M2(연구 실행) 또는 M1(단방향)을 사용해야 함",
        ),
        rationale_ko=(
            "FL-01 실험에서 입증된 부가질량 불안정성(-m_a/m 스텝 증폭 계수)으로 인해 명시적 코-시뮬레이션은 "
            "부유체 영역에서 발산하므로 S3 지원 범위에서 제외·보류한다."
        ),
    ),
}


def get_coupling_mode_spec(mode: CouplingMode) -> CouplingModeSpec:
    """Return the immutable scope specification for `mode`."""
    if not isinstance(mode, CouplingMode):
        mode = CouplingMode(mode)
    return _COUPLING_SPECS[mode]


def list_coupling_mode_specs() -> tuple[CouplingModeSpec, ...]:
    """Return all three coupling mode specifications in canonical order (M1, M2, M3)."""
    return (
        _COUPLING_SPECS[CouplingMode.M1_ONE_WAY],
        _COUPLING_SPECS[CouplingMode.M2_OFFLINE_TWO_WAY],
        _COUPLING_SPECS[CouplingMode.M3_COSIM_TWO_WAY],
    )


@dataclass(frozen=True)
class CouplingScopeRequest:
    """A requested rigid-fluid coupling configuration to validate against S3 FL-08 scope rules."""

    mode: CouplingMode
    require_fluid_reaction_on_rigid: bool = False
    require_mujoco_joints_or_break: bool = False
    claim_l2_verdict: bool = False
    body_density_ratio: float | None = None  # rho_body / rho_liquid (> 0)
    added_mass_coefficient: float | None = None  # C_a (>= 0); m_a / m = C_a / density_ratio
    engine_backend: str = "genesis_dfsph"
    realtime_requested: bool = False


@dataclass(frozen=True)
class CouplingValidationResult:
    """Outcome of validating a `CouplingScopeRequest` against FL-08 / V1 / V5 boundaries."""

    mode: CouplingMode
    allowed: bool
    support_status: CouplingSupportStatus
    research_grade_ceiling: ResearchFluidGrade | None
    reasons: tuple[str, ...]
    warnings: tuple[str, ...]
    recommended_mode: CouplingMode | None
    added_mass_ratio: float | None
    is_verdict: Literal[False] = False
    banner_ko: str = RESEARCH_FLUID_BANNER_KO
    out_of_scope: tuple[str, ...] = COUPLING_OUT_OF_SCOPE


def validate_coupling_scope(request: CouplingScopeRequest) -> CouplingValidationResult:
    """Validate whether a rigid-fluid coupling request is inside FL-08 S3 scope.

    Enforces:
    - V1 honesty: offline fluid runs can NEVER claim an L2 verdict (`claim_l2_verdict=True` rejected).
    - V5 license & issue #307 scope: OpenFOAM (GPL-3.0), FluidX3D (non-commercial), and real-time particle
      fluid are explicitly rejected.
    - M3 deferred: MuJoCo <-> external SPH co-simulation is rejected as deferred, with added-mass instability
      ratio `m_a / m` reported when density ratio and `C_a` are supplied.
    - M1 vs M2 capability boundaries: M1 rejects requests requiring fluid-on-rigid reaction; M2 rejects
      requests requiring MuJoCo native joint/break fidelity while allowing self-contained 2-way research runs.
    """
    spec = get_coupling_mode_spec(request.mode)
    reasons: list[str] = []
    warnings: list[str] = []

    if request.body_density_ratio is not None:
        if not (math.isfinite(request.body_density_ratio) and request.body_density_ratio > 0.0):
            raise ValueError(f"body_density_ratio must be finite and > 0, got {request.body_density_ratio}")
    if request.added_mass_coefficient is not None:
        if not (math.isfinite(request.added_mass_coefficient) and request.added_mass_coefficient >= 0.0):
            raise ValueError(f"added_mass_coefficient must be finite and >= 0, got {request.added_mass_coefficient}")

    added_mass_ratio: float | None = None
    if request.body_density_ratio is not None and request.added_mass_coefficient is not None:
        added_mass_ratio = request.added_mass_coefficient / request.body_density_ratio

    backend_norm = request.engine_backend.strip().lower()
    if backend_norm in EXCLUDED_FLUID_ENGINES:
        reasons.append(
            f"엔진 {request.engine_backend!r}은 정책/라이선스(V5, #307 범위 밖)로 배제됨 "
            "(OpenFOAM GPL-3.0 / FluidX3D 비상업 라이선스 금지)"
        )
    elif backend_norm not in SUPPORTED_OFFLINE_ENGINES:
        reasons.append(
            f"지원 목록에 없는 오프라인 유체 백엔드 {request.engine_backend!r} "
            f"(허용: {', '.join(sorted(SUPPORTED_OFFLINE_ENGINES))})"
        )

    if request.realtime_requested:
        reasons.append("실시간 입자 유체는 S3 범위 밖이며 오프라인 연구 실행만 지원함 (#307)")

    if request.claim_l2_verdict:
        reasons.append(
            "V1 정직한 판정 위반: 오프라인 입자·격자 유체 실행은 L2 판정이나 p_success에 편입할 수 없으며 "
            f"'{RESEARCH_FLUID_BANNER_KO}'(R-FL) 등급으로만 출력해야 함"
        )

    recommended: CouplingMode | None = request.mode

    if request.mode is CouplingMode.M3_COSIM_TWO_WAY:
        instability_detail = ""
        if added_mass_ratio is not None and added_mass_ratio >= 1.0:
            instability_detail = (
                f" (현재 m_a/m = {added_mass_ratio:.3f} >= 1.0: 명시적 지연 결합 무조건 발산 구간)"
            )
        elif request.body_density_ratio is not None and request.body_density_ratio <= 0.5:
            instability_detail = (
                f" (현재 밀도비 rho_b/rho_w = {request.body_density_ratio:.3f} <= 0.5: "
                "부유체 부가질량 불안정성 위험 구간)"
            )
        reasons.append(
            "M3 코-시뮬레이션 양방향 결합은 부가질량 불안정성(FL-01 §5)과 서브이테레이션 비용으로 S3에서 보류됨"
            + instability_detail
        )
        recommended = (
            CouplingMode.M1_ONE_WAY
            if request.require_mujoco_joints_or_break
            else CouplingMode.M2_OFFLINE_TWO_WAY
        )
    elif request.mode is CouplingMode.M1_ONE_WAY:
        if request.require_fluid_reaction_on_rigid:
            reasons.append(
                "M1 단방향 결합은 MuJoCo -> 유체 운동학적 재생만 지원하며 유체가 강체를 미는 반작용을 계산하지 못함"
            )
            recommended = (
                None if request.require_mujoco_joints_or_break else CouplingMode.M2_OFFLINE_TWO_WAY
            )
        warnings.append("M1 오프라인 유체 출력은 시각·연구 보조(R-FL)이며 L2 판정은 MuJoCo 저비용 층 경로에서만 산출됨")
    elif request.mode is CouplingMode.M2_OFFLINE_TWO_WAY:
        if request.require_mujoco_joints_or_break:
            reasons.append(
                "M2 오프라인 내부 양방향 결합은 MuJoCo가 아닌 외부 엔진 강체 솔버를 사용하므로 "
                "MuJoCo 네이티브 관절·파단(X-04b/CB-05) 계약을 보장할 수 없음"
            )
            recommended = CouplingMode.M1_ONE_WAY
        warnings.append(
            "M2 결과는 MuJoCo 강체 솔버와 분리된 연구 실행(R-FL) 전용이며 G2 게이트(정수 흘수 오차 <= 5%) "
            "충족 및 해상도 수렴 기록이 필요함"
        )

    allowed = len(reasons) == 0
    return CouplingValidationResult(
        mode=request.mode,
        allowed=allowed,
        support_status=spec.support_status,
        research_grade_ceiling=spec.research_grade_ceiling if allowed else None,
        reasons=tuple(reasons),
        warnings=tuple(warnings),
        recommended_mode=recommended,
        added_mass_ratio=added_mass_ratio,
    )


# ---------------------------------------------------------------------------
# Cited quantitative benchmark: Bouscasse et al. (2013) floating box (B3)
# ---------------------------------------------------------------------------

BOUSCASSE_2013_SOURCE = Source(
    ref=(
        "Bouscasse, B., Colagrossi, A., Marrone, S., & Antuono, M. (2013), "
        "Nonlinear water wave interaction with floating bodies in SPH, "
        "Journal of Fluids and Structures, 42, 112-129 (SPHERIC Test Case 12); accessed 2026-12-08"
    ),
    locator="Section 4, Floating box geometry (L=0.10 m, H=0.05 m, rho_b/rho_w=0.5, water depth h=0.40 m)",
    url="https://www.spheric-sph.org/tests/test-12",
)
"""V5 literature source for the B3 freely floating rectangular box benchmark (`offline-fluid-research.md` §8.1)."""

ARCHIMEDES_HEAVE_SOURCE = Source(
    ref=(
        "Newman, J. N. (1977), Marine Hydrodynamics, MIT Press, Ch. 6 (Hydrostatic restoring stiffness "
        "k_33 = rho_w * g * A_wp and undamped heave natural period T_3 = 2*pi*sqrt((m + m_a33) / k_33)); "
        "accessed 2026-12-08"
    ),
    locator="Chapter 6, Section 6.13-6.15 (Equations of motion for floating bodies in heave)",
)


@dataclass(frozen=True)
class FloatingBoxBenchmarkCase:
    """Parameters for a floating rectangular box benchmark case (SI units; densities/g resolved via V5 loaders)."""

    benchmark_id: str
    title_ko: str
    citation: Source
    length_x: float  # breadth [m]
    length_y: float  # extruded span [m]
    length_z: float  # hull height [m]
    density_ratio: float  # rho_body / rho_liquid in (0, 1)
    water_depth: float  # [m]
    basin_length: float  # [m]
    basin_width: float  # [m]
    planet: str = "earth"
    liquid_id: str = "freshwater"
    initial_heave_offset: float = 0.005  # [m] small linear heave perturbation (10% of box height)
    added_mass_mode: SubmergenceMode = "submerged_volume"

    def __post_init__(self) -> None:
        for name, val in (
            ("length_x", self.length_x),
            ("length_y", self.length_y),
            ("length_z", self.length_z),
            ("water_depth", self.water_depth),
            ("basin_length", self.basin_length),
            ("basin_width", self.basin_width),
            ("initial_heave_offset", self.initial_heave_offset),
        ):
            if not (math.isfinite(val) and val > 0.0):
                raise ValueError(f"{name} must be finite and > 0, got {val}")
        if not (math.isfinite(self.density_ratio) and 0.0 < self.density_ratio < 1.0):
            raise ValueError(f"density_ratio must be in (0, 1) for a floating box, got {self.density_ratio}")
        max_linear_offset = 0.5 * min(self.density_ratio, 1.0 - self.density_ratio) * self.length_z
        if self.initial_heave_offset >= max_linear_offset:
            raise ValueError(
                f"initial_heave_offset ({self.initial_heave_offset} m) must stay strictly below "
                f"submergence/emergence margin ({max_linear_offset} m) so the box stays partially submerged"
            )


BOUSCASSE_2013_FLOATING_BOX = FloatingBoxBenchmarkCase(
    benchmark_id="B3-floating-box-bouscasse2013",
    title_ko="자유 부유 직육면체 평형 흘수 및 상하 동요(Heave) 주기 대조 (Bouscasse et al. 2013 / SPHERIC Test 12)",
    citation=BOUSCASSE_2013_SOURCE,
    length_x=0.10,
    length_y=0.10,
    length_z=0.05,
    density_ratio=0.5,
    water_depth=0.40,
    basin_length=2.0,
    basin_width=2.0,
    planet="earth",
    liquid_id="freshwater",
    initial_heave_offset=0.005,
    added_mass_mode="submerged_volume",
)
"""Canonical B3 benchmark geometry: Bouscasse et al. (2013) rectangular floating box extruded to 3D."""


@dataclass(frozen=True)
class ErrorMetric:
    """One quantitative benchmark comparison row with explicit absolute & relative error metrics."""

    metric_id: str
    label_ko: str
    unit: Unit
    reference_label: str
    reference_value: float
    measured_label: str
    measured_value: float | None
    abs_error: float | None
    rel_error_pct: float | None
    threshold_pct: float | None
    within_threshold: bool | None
    status: Literal["measured", "unexecuted_pending"]
    badge: Badge
    note: str


@dataclass(frozen=True)
class ExternalSphBenchmarkSlot:
    """Honest placeholder row for an unexecuted external GPU/CPU SPH benchmark run (`[확인 필요]`)."""

    case_id: str
    label_ko: str
    solver_and_mode: str
    reference_source: str
    threshold_desc: str
    executed: Literal[False] = False
    status_tag: str = PENDING_VERIFICATION_TAG
    measured_summary: str = PENDING_VERIFICATION_TAG
    rel_error_summary: str = PENDING_VERIFICATION_TAG
    resolution_diff_summary: str = PENDING_VERIFICATION_TAG
    resource_summary: str = PENDING_VERIFICATION_TAG
    reason_unexecuted: str = (
        "현재 비-GPU 서버(tacticall-rt05) 및 기본 테스트 환경에는 Genesis/SPlisHSPlasH가 설치·실행되지 않아 "
        "외부 입자 유체 실측값을 보고하지 않음 [확인 필요]"
    )


@dataclass(frozen=True)
class CouplingBenchmarkReport:
    """Complete FL-08 quantitative cross-check report with V5 provenance and honest `[확인 필요]` boundaries."""

    benchmark_id: str
    title_ko: str
    citation: Source
    analytic_source: Source
    planet: str
    gravity: Quantity
    liquid_id: str
    liquid_density: Quantity
    coupling_mode_tested: CouplingMode
    solver_label: str
    research_grade: ResearchFluidGrade
    timestep_s: float
    seed: int
    trajectory_hash: str
    hydrostatics_check: HydrostaticCheck
    metrics: tuple[ErrorMetric, ...]
    external_sph_slots: tuple[ExternalSphBenchmarkSlot, ...]
    is_verdict: Literal[False] = False
    banner_ko: str = RESEARCH_FLUID_BANNER_KO
    out_of_scope: tuple[str, ...] = COUPLING_OUT_OF_SCOPE

    @property
    def all_executed_within_threshold(self) -> bool:
        """True iff every executed metric with a numeric threshold passed it."""
        checked = [m for m in self.metrics if m.status == "measured" and m.within_threshold is not None]
        return len(checked) > 0 and all(bool(m.within_threshold) for m in checked)

    @property
    def has_unexecuted_external_sph(self) -> bool:
        """True whenever any external SPH comparison slot remains unexecuted (`[확인 필요]`)."""
        return any(not slot.executed for slot in self.external_sph_slots)

    def to_markdown_table(self) -> str:
        """Render the §8.2 comparison table with measured FL-03 baseline rows and `[확인 필요]` SPH rows."""
        lines = [
            "| 사례 / 지표 | 솔버 · 결합 모드 | 기준값 (출처) | 측정값 | 상대 오차 [%] | 임계 / 상태 |",
            "|---|---|---|---|---|---|",
        ]
        for m in self.metrics:
            meas = f"{m.measured_value:.6g} {m.unit.value}" if m.measured_value is not None else PENDING_VERIFICATION_TAG
            err = f"{m.rel_error_pct:.4f}%" if m.rel_error_pct is not None else PENDING_VERIFICATION_TAG
            if m.within_threshold is True and m.threshold_pct is not None:
                gate = f"통과 (<= {m.threshold_pct:.1f}%)"
            elif m.within_threshold is False and m.threshold_pct is not None:
                gate = f"초과 (> {m.threshold_pct:.1f}%)"
            else:
                gate = PENDING_VERIFICATION_TAG
            lines.append(
                f"| {m.label_ko} | {self.solver_label} | "
                f"{m.reference_value:.6g} {m.unit.value} ({m.reference_label}) | "
                f"{meas} | {err} | {gate} |"
            )
        for slot in self.external_sph_slots:
            lines.append(
                f"| {slot.case_id} {slot.label_ko} | {slot.solver_and_mode} | "
                f"{slot.reference_source} | {slot.measured_summary} | "
                f"{slot.rel_error_summary} | {slot.status_tag} ({slot.threshold_desc}) |"
            )
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# Internal MuJoCo benchmark runner (reuses FL-03a/FL-03c/FL-03d directly)
# ---------------------------------------------------------------------------


def _ax(v: float) -> dict[str, object]:
    return {"offset": float(v), "terms": []}


def _box_project(
    *,
    case: FloatingBoxBenchmarkCase,
    body_density: float,
    z_pos: float,
) -> Project:
    src = {
        "ref": "FL-08 floating box benchmark geometry (Bouscasse et al. 2013 / SPHERIC Test Case 12)",
        "locator": "packages/engine/src/kinetra_engine/fluid/coupling_validation.py",
    }

    def q(val: float, unit: str) -> dict[str, object]:
        return {"value": float(val), "unit": unit, "badge": "declared", "source": src}

    shape = {
        "badge": "declared",
        "source": src,
        "components": [
            {
                "id": "floating_box",
                "operation": "add",
                "primitive": {
                    "kind": "box",
                    "size_x": _ax(case.length_x),
                    "size_y": _ax(case.length_y),
                    "size_z": _ax(case.length_z),
                },
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    }
    material = {
        "id": "bench_mat",
        "name": "Floating box benchmark solid",
        "density": q(body_density, "kg/m^3"),
        "yield_strength": q(1.0e7, "Pa"),
        "elastic_modulus": q(1.0e9, "Pa"),
        "friction": q(0.5, "1"),
    }
    part = {"id": "bench-box", "name": "bench-box", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "box0",
        "part": "bench-box",
        "material": "bench_mat",
        "pose": {
            "badge": "declared",
            "source": src,
            "position": {"x": 0.0, "y": 0.0, "z": float(z_pos)},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": case.planet},
        }
    )


def _measure_heave_periods(ts: list[float], zs: list[float], z_eq: float) -> list[float]:
    """Extract upward zero-crossing heave periods around `z_eq` via linear interpolation."""
    crossings: list[float] = []
    for i in range(1, len(zs)):
        y0 = zs[i - 1] - z_eq
        y1 = zs[i] - z_eq
        if y0 <= 0.0 < y1:
            frac = -y0 / (y1 - y0)
            crossings.append(ts[i - 1] + frac * (ts[i] - ts[i - 1]))
    return [crossings[i + 1] - crossings[i] for i in range(len(crossings) - 1)]


def _make_metric(
    *,
    metric_id: str,
    label_ko: str,
    unit: Unit,
    reference_label: str,
    reference_value: float,
    measured_label: str,
    measured_value: float,
    threshold_pct: float,
    badge: Badge,
    note: str,
) -> ErrorMetric:
    abs_err = abs(measured_value - reference_value)
    rel_pct = (abs_err / abs(reference_value)) * 100.0 if abs(reference_value) > 0.0 else 0.0
    return ErrorMetric(
        metric_id=metric_id,
        label_ko=label_ko,
        unit=unit,
        reference_label=reference_label,
        reference_value=float(reference_value),
        measured_label=measured_label,
        measured_value=float(measured_value),
        abs_error=float(abs_err),
        rel_error_pct=float(rel_pct),
        threshold_pct=float(threshold_pct),
        within_threshold=bool(rel_pct <= threshold_pct),
        status="measured",
        badge=badge,
        note=note,
    )


def _default_external_sph_slots(case: FloatingBoxBenchmarkCase) -> tuple[ExternalSphBenchmarkSlot, ...]:
    return (
        ExternalSphBenchmarkSlot(
            case_id="B3-1",
            label_ko="외부 SPH 정수 부유 평형 흘수 d (M2 2방향)",
            solver_and_mode="Genesis DFSPH 또는 SPlisHSPlasH · M2 오프라인 2방향",
            reference_source=f"아르키메데스 해석해 ({case.density_ratio * case.length_z:.4f} m) & FL-03a",
            threshold_desc=f"G2 게이트 <= {G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT:.1f}%",
        ),
        ExternalSphBenchmarkSlot(
            case_id="B3-2",
            label_ko="외부 SPH 규칙파 자유 부유체 heave/surge/pitch 응답 (M2 2방향)",
            solver_and_mode="Genesis DFSPH 또는 DualSPHysics/SPlisHSPlasH · M2 오프라인 2방향",
            reference_source="Bouscasse et al. (2013), J. Fluids Struct. 42:112-129 (SPHERIC Test Case 12)",
            threshold_desc="진폭·위상 오차 공개 및 R-FL-2 진입 근거",
        ),
        ExternalSphBenchmarkSlot(
            case_id="B3-conv",
            label_ko="외부 SPH 해상도 2단계 수렴 (dx_1 vs dx_2)",
            solver_and_mode="Genesis DFSPH · M2 오프라인 2방향 (Tier A / Tier B)",
            reference_source="해상도 간 상대 차이 기록 (R-FL-1 요건)",
            threshold_desc="G3 게이트: 수렴 경향 및 상대 차이 [%] 공개",
        ),
    )


def run_floating_box_benchmark(
    case: FloatingBoxBenchmarkCase = BOUSCASSE_2013_FLOATING_BOX,
    *,
    timestep_s: float = 0.001,
    settle_duration_s: float = 4.0,
    heave_duration_s: float = 4.0,
    seed: int = 0,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
) -> CouplingBenchmarkReport:
    """Run the cited Bouscasse (2013) floating-box baseline cross-check against FL-03a/c/d & analytic theory.

    1. Loads planet gravity `g` from `kinetra_core.load_body` and liquid density `rho_w` from
       `kinetra_core.load_liquid` (zero hardcoded gravity or density literals).
    2. Runs L0 hydrostatics (`FL-03d` `check_hydrostatics`) and compares equilibrium draft to Archimedes
       closed-form `d = (rho_b / rho_w) * L_z`.
    3. Runs deterministic MuJoCo settling (`FL-03a` `BuoyancyRuntime` with linear settling damping, which
       does not alter static equilibrium) and measures equilibrium draft error.
    4. Runs deterministic MuJoCo free heave oscillation without added mass (`FL-03a`) and with added mass
       (`FL-03a` + `FL-03c` `AddedMassRuntime`), comparing measured periods to linear hydrostatic theory.
    5. Attaches explicit `[확인 필요]` slots for unexecuted external GPU/CPU SPH runs and caps the report
       grade honestly at `"R-FL-0"` (`is_verdict=False`).
    """
    if not (math.isfinite(timestep_s) and 1e-5 <= timestep_s <= 0.02):
        raise ValueError(f"timestep_s must be in [1e-5, 0.02], got {timestep_s}")
    if not (math.isfinite(settle_duration_s) and settle_duration_s > 0.0):
        raise ValueError(f"settle_duration_s must be finite and > 0, got {settle_duration_s}")
    if not (math.isfinite(heave_duration_s) and heave_duration_s > 0.0):
        raise ValueError(f"heave_duration_s must be finite and > 0, got {heave_duration_s}")

    body_data = load_body(case.planet, directory=bodies_directory)
    liquid_data = load_liquid(case.liquid_id, directory=liquids_directory)
    g = float(body_data.gravity.value)
    rho_w = float(liquid_data.density.value)
    rho_b = case.density_ratio * rho_w

    box_vol = case.length_x * case.length_y * case.length_z
    mass = rho_b * box_vol
    a_wp = case.length_x * case.length_y
    draft_analytic = case.density_ratio * case.length_z
    surface_z = 0.0
    z_eq = surface_z + (0.5 - case.density_ratio) * case.length_z

    # 1. L0 FL-03d hydrostatics cross-check
    proxy_geom = BuoyancyGeom(
        name="floating-box",
        kind="box",
        size=(0.5 * case.length_x, 0.5 * case.length_y, 0.5 * case.length_z),
    )
    hydro = check_hydrostatics(
        [proxy_geom],
        mass=mass,
        center_of_mass=(0.0, 0.0, z_eq),
        liquid_density=rho_w,
        liquid_id=case.liquid_id,
        body_pos=(0.0, 0.0, z_eq),
        surface_elevation=surface_z,
        water_depth=case.water_depth,
    )
    assert hydro.equilibrium_draft is not None

    water = WaterColumn(
        id="b3_basin",
        liquid_id=case.liquid_id,
        density=rho_w,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=case.basin_length,
        width=case.basin_width,
        surface_elevation=surface_z,
        depth=case.water_depth,
    )

    k_heave = rho_w * g * a_wp
    t_heave_0_analytic = 2.0 * math.pi * math.sqrt(mass / k_heave)

    # 2. MuJoCo FL-03a dynamic settling run (linear damping c = 2*zeta*sqrt(k*m) does not shift static equilibrium)
    proj_settle = _box_project(case=case, body_density=rho_b, z_pos=z_eq + case.initial_heave_offset)
    tree_settle = build_body_tree(proj_settle, bodies_directory=bodies_directory)
    xml_settle = to_mjcf(tree_settle)
    m_settle = mujoco.MjModel.from_xml_string(xml_settle)
    m_settle.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
    m_settle.opt.timestep = timestep_s
    d_settle = mujoco.MjData(m_settle)
    bid_settle = mujoco.mj_name2id(m_settle, mujoco.mjtObj.mjOBJ_BODY, tree_settle.root.id)
    buoy_settle = BuoyancyRuntime(
        m_settle,
        compile_buoyancy(tree_settle, waters=[water], bodies_directory=bodies_directory),
    )

    c_crit = 2.0 * math.sqrt(k_heave * mass)
    c_damp = 0.7 * c_crit
    hasher = hashlib.sha256()

    settle_steps = round(settle_duration_s / timestep_s)
    for _ in range(settle_steps):
        mujoco.mj_step1(m_settle, d_settle)
        vz = float(d_settle.qvel[2])
        d_settle.xfrc_applied[bid_settle, 2] -= c_damp * vz
        buoy_settle.apply(d_settle)
        mujoco.mj_step2(m_settle, d_settle)
        buoy_settle.restore(d_settle)
        d_settle.xfrc_applied[bid_settle, 2] += c_damp * vz
        hasher.update(d_settle.qpos.tobytes())

    draft_sim = surface_z - (float(d_settle.qpos[2]) - 0.5 * case.length_z)

    # 3. MuJoCo FL-03a undamped free heave period (without added mass)
    def _run_heave(added_mass_enabled: bool) -> tuple[float, float]:
        proj_h = _box_project(case=case, body_density=rho_b, z_pos=z_eq + case.initial_heave_offset)
        tree_h = build_body_tree(proj_h, bodies_directory=bodies_directory)
        m_h = mujoco.MjModel.from_xml_string(to_mjcf(tree_h))
        m_h.opt.disableflags |= mujoco.mjtDisableBit.mjDSBL_CONTACT
        m_h.opt.timestep = timestep_s
        d_h = mujoco.MjData(m_h)
        buoy_h = BuoyancyRuntime(
            m_h,
            compile_buoyancy(tree_h, waters=[water], bodies_directory=bodies_directory),
        )
        am_cfg = compile_added_mass(
            tree_h,
            waters=[water],
            enabled=added_mass_enabled,
            mode=case.added_mass_mode,
        )
        am_h = AddedMassRuntime(m_h, am_cfg)

        ts: list[float] = []
        zs: list[float] = []
        steps = round(heave_duration_s / timestep_s)
        for _ in range(steps):
            am_h.update(d_h)
            mujoco.mj_step1(m_h, d_h)
            buoy_h.apply(d_h)
            mujoco.mj_step2(m_h, d_h)
            buoy_h.restore(d_h)
            ts.append(float(d_h.time))
            zs.append(float(d_h.qpos[2]))
            hasher.update(d_h.qpos.tobytes())

        periods = _measure_heave_periods(ts, zs, z_eq)
        if len(periods) < 2:
            raise RuntimeError(f"insufficient heave cycles measured ({len(periods)}) over {heave_duration_s} s")

        box_geom = am_cfg.bodies[0].geoms[0]
        est_eq = added_mass_tensor(
            water,
            [box_geom],
            body_pos=(0.0, 0.0, z_eq),
            mode=case.added_mass_mode,
        )
        return float(np.mean(periods)), float(est_eq.scalar_mass)

    t_heave_0_sim, _ = _run_heave(added_mass_enabled=False)
    t_heave_am_sim, m_a_eq = _run_heave(added_mass_enabled=True)
    t_heave_am_analytic = 2.0 * math.pi * math.sqrt((mass + m_a_eq) / k_heave)

    metrics = (
        _make_metric(
            metric_id="draft_l0_vs_analytic",
            label_ko="정수 평형 흘수 d (L0 정역학 FL-03d vs 아르키메데스 해석해)",
            unit=Unit.M,
            reference_label="Archimedes d=(rho_b/rho_w)*Lz",
            reference_value=draft_analytic,
            measured_label="FL-03d check_hydrostatics",
            measured_value=hydro.equilibrium_draft,
            threshold_pct=FL03_BASELINE_MAX_REL_ERROR_PCT,
            badge=Badge.SIM,
            note="L0 해석 정역학 계산(판정 아님); Bouscasse(2013) 직육면체 기하 기준",
        ),
        _make_metric(
            metric_id="draft_fl03a_vs_analytic",
            label_ko="정수 평형 흘수 d (MuJoCo FL-03a 정착 vs 아르키메데스 해석해)",
            unit=Unit.M,
            reference_label="Archimedes d=(rho_b/rho_w)*Lz",
            reference_value=draft_analytic,
            measured_label="MuJoCo FL-03a BuoyancyRuntime",
            measured_value=draft_sim,
            threshold_pct=G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT,
            badge=Badge.SIM,
            note=f"정착 시간 {settle_duration_s} s, dt={timestep_s} s, G2 임계 <= {G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT}%",
        ),
        _make_metric(
            metric_id="heave_period_no_added_mass",
            label_ko="자유 상하 동요(Heave) 주기 T_0 (부가질량 제외, FL-03a vs 선형 이론)",
            unit=Unit.S,
            reference_label="Newman(1977) T_0=2*pi*sqrt(m/(rho*g*A_wp))",
            reference_value=t_heave_0_analytic,
            measured_label="MuJoCo FL-03a free heave",
            measured_value=t_heave_0_sim,
            threshold_pct=FL03_BASELINE_MAX_REL_ERROR_PCT,
            badge=Badge.SIM,
            note=f"초기 변위 dz0={case.initial_heave_offset} m, dt={timestep_s} s",
        ),
        _make_metric(
            metric_id="heave_period_with_added_mass",
            label_ko="자유 상하 동요(Heave) 주기 T_a (FL-03c 부가질량 포함 vs 선형 이론)",
            unit=Unit.S,
            reference_label="Newman(1977) T_a=2*pi*sqrt((m+m_a)/(rho*g*A_wp))",
            reference_value=t_heave_am_analytic,
            measured_label=f"MuJoCo FL-03a+FL-03c ({case.added_mass_mode})",
            measured_value=t_heave_am_sim,
            threshold_pct=G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT,
            badge=Badge.SIM,
            note=(
                f"평형점 추정 부가질량 m_a={m_a_eq:.5f} kg (m={mass:.5f} kg, "
                f"m_a/m={m_a_eq / mass:.3f}); 자유수면 주파수 의존 부가질량·방사 감쇠는 미포함"
            ),
        ),
    )

    return CouplingBenchmarkReport(
        benchmark_id=case.benchmark_id,
        title_ko=case.title_ko,
        citation=case.citation,
        analytic_source=ARCHIMEDES_HEAVE_SOURCE,
        planet=case.planet,
        gravity=body_data.gravity,
        liquid_id=case.liquid_id,
        liquid_density=liquid_data.density,
        coupling_mode_tested=CouplingMode.M1_ONE_WAY,
        solver_label="MuJoCo 4.0.0 + FL-03a/FL-03c/FL-03d (저비용 기준선)",
        research_grade="R-FL-0",
        timestep_s=timestep_s,
        seed=seed,
        trajectory_hash=hasher.hexdigest(),
        hydrostatics_check=hydro,
        metrics=metrics,
        external_sph_slots=_default_external_sph_slots(case),
    )


__all__ = [
    "ARCHIMEDES_HEAVE_SOURCE",
    "BOUSCASSE_2013_FLOATING_BOX",
    "BOUSCASSE_2013_SOURCE",
    "COUPLING_OUT_OF_SCOPE",
    "EXCLUDED_FLUID_ENGINES",
    "FL03_BASELINE_MAX_REL_ERROR_PCT",
    "G2_EQUILIBRIUM_DRAFT_MAX_REL_ERROR_PCT",
    "PENDING_VERIFICATION_TAG",
    "RESEARCH_FLUID_BANNER_KO",
    "SUPPORTED_OFFLINE_ENGINES",
    "CouplingBenchmarkReport",
    "CouplingMode",
    "CouplingModeSpec",
    "CouplingScopeRequest",
    "CouplingSupportStatus",
    "CouplingValidationResult",
    "ErrorMetric",
    "ExternalSphBenchmarkSlot",
    "FloatingBoxBenchmarkCase",
    "ResearchFluidGrade",
    "get_coupling_mode_spec",
    "list_coupling_mode_specs",
    "run_floating_box_benchmark",
    "validate_coupling_scope",
]
