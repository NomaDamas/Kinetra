"""J-05 regression fixture: rocket car project (8 kN per nozzle, custom body shell; issue #176).

    fixture = RocketCarFixture()
    project = fixture.build_project()                     # canonical Project (custom shell + 4 wheels + tank + 18 x 8 kN nozzles)
    goal = fixture.build_goal()                           # 340 deg pitch + 340 deg roll + upright landing + no_break
    traj = fixture.run_nominal_trajectory()               # single deterministic PreviewRun + TrajectoryEvidence
    verdict = fixture.run_verdict()                       # real MuJoCo Monte Carlo Verdict (`run_verdict`)
    cmp = fixture.compare_against_pinned(verdict, traj)   # honest H1/H2/H3/H6 platform-tagged comparison
    legacy = fixture.compare_against_legacy(verdict)      # numeric difference vs legacy-v0 (comparison only, not reproduction)

**Honesty & A0-05 platform-tag contract (`docs/decisions/engine.md` 5.4, issue #176):**
1. **Custom original shell, zero trademarked geometry:** the vehicle body is an original 6-box sculpted
   shell (`rocket-car-shell`, CFRP catalog material, 4.2 m x 1.9 m x 1.2 m envelope) with wheel arches
   clearing all four 0.64 m wheels (zero `check_placement` overlap or floating findings), a centered
   cold-gas N2 COPV tank (`60 kg` usable capacity), and 18 cold-gas nozzles rated at `8000 N` each
   matching the legacy-v0 nozzle layout.
2. **Zero hardcoded gravity or liquid density literals (W-01 / FL-02a):** Earth gravity is loaded
   exclusively via `kinetra_core.load_body(self.planet)` when deriving per-nozzle propellant flow
   `rated_thrust / (isp_s * g)` and never typed as a numeric literal.
3. **Platform-tagged pinned baseline (A0-05 H1/H2/H3/H6):** the committed reference verdict and nominal
   trajectory hash were measured on Linux x86-64 (MuJoCo 4.0.0 PyPI wheel, Python 3.12.3, NumPy 2.5.4)
   and are stored alongside their full 8-component `PlatformTag`:
   - When the executing process's `PlatformTag` matches the pinned tag (exact 8-component equality, H1/H2),
     `compare_against_pinned` asserts **exact bit-for-bit equality** (`VerdictComparison.MATCH` and
     `TrajectoryComparison.MATCH`, H6).
   - When the executing process's `PlatformTag` differs (e.g., macOS arm64 developer machine, different
     kernel/CPU/commit before #478 establishes the immutable container digest), `compare_verdicts` and
     `compare_trajectories` honestly report `NOT_COMPARABLE` (H2/H5), and `compare_against_pinned`
     additionally checks `p_success` against an explicit cross-platform tolerance band (`CROSS_PLATFORM_P_TOL`)
     and trajectory kinematics sanity bounds, explicitly recording the tolerance and its rationale (H6).
4. **Legacy-v0 comparison (NOT a reproduction target):** `legacy-v0` (`apps/web/public/demo/roadster/scenario.json`,
   8 kN variant: `p_success = 0.152`, 95% Wilson CI `[0.1232, 0.1861]`, `n = 500`, seed `20260001`) has **no
   platform tag** and uses a materially different physical model (ramp-lip airborne launch at 22 m/s / 25 deg / 2.2 m,
   constant mass without propellant depletion, no aerodynamic drag, `dt = 0.004 s` implicitfast integrator,
   CMA-ES simultaneous 21-parameter burn schedule, and COM offset disturbances). Per issue #176 DoD and
   A0-05, legacy-v0 is treated strictly as a comparison reference with enumerated root causes — including
   different platform/build — never as a reproduction target or a reason to tune physics to match legacy.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Literal

from kinetra_core import (
    PlatformTag,
    Project,
    RunKind,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    load_body,
    load_material_catalog,
    project_hash,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.run import PreviewRun
from pydantic import BaseModel, ConfigDict

from .asymmetry import VerdictAsymmetry, classify_verdict_asymmetry
from .goal import Goal, GoalResult, Status, evaluate_goal
from .mc import (
    Verdict,
    VerdictComparison,
    VerdictComparisonResult,
    compare_verdicts,
    run_verdict,
)

# ---------------------------------------------------------------------------
# Provenance & canonical constants (zero gravity or liquid density literals)
# ---------------------------------------------------------------------------

FIXTURE_ID = "j05-rocket-car-8kn"
DEFAULT_PLANET = "earth"
DEFAULT_SEED = 20260001
"""Seed carried over from `legacy-v0:packages/engine/scripts/build_rocket_bundle.py`."""
DEFAULT_N_SAMPLES = 12
"""Fixed Monte Carlo sample count for fast, deterministic regression pinning (`n >= 2`, V1)."""
DEFAULT_DURATION_S = 3.6
"""Simulated duration [s] covering ground launch, sequential 360 deg pitch + 360 deg roll, and landing."""
DEFAULT_TIMESTEP_S = 0.002
"""Engine public timestep [s] (`MAX_TIMESTEP_S`)."""

RATED_THRUST_N = 8000.0
"""Per-nozzle rated thrust [N] matching legacy-v0's 8 kN variant."""
ISP_S = 70.0
"""Declared cold-gas N2 specific impulse [s] from legacy-v0 rocket_car assumptions (unverified)."""
PROPELLANT_CAP_KG = 60.0
"""Usable cold-gas propellant capacity [kg] matching legacy-v0's 60 kg assumption."""
TARGET_TOTAL_MASS_KG = 1300.0
"""Nominal total vehicle mass [kg] (custom shell + 4 wheels + 18 nozzles + tank dry + 60 kg propellant)."""
WHEEL_MASS_KG = 20.0
WHEEL_RADIUS_M = 0.32
WHEEL_WIDTH_M = 0.24
NOZZLE_MASS_KG = 0.4
TANK_DRY_MASS_KG = 0.8
SHELL_DRY_MASS_KG = (
    TARGET_TOTAL_MASS_KG - 4 * WHEEL_MASS_KG - 18 * NOZZLE_MASS_KG - TANK_DRY_MASS_KG - PROPELLANT_CAP_KG
)
"""1152.0 kg dry custom body shell mass so full-tank vehicle mass equals 1300.0 kg."""
SHELL_CENTER_Z_M = 0.60
"""Initial shell center height [m] so wheel bottoms (`0.60 - 0.28 - 0.32`) touch flat ground `z = 0`."""

MASS_HALF_RANGE_KG = 65.0
"""+-5% of 1300 kg (`+-65 kg`), matching legacy-v0 `vehicle_mass` U(1235, 1365) kg."""
THRUST_UNCERTAINTY_FRAC = 0.03
"""+-3% common nozzle rated-thrust uncertainty, matching legacy-v0 noise sensitivity row."""

TANK_OUTER_RADIUS_M = 0.26
TANK_WALL_THICKNESS_M = 0.01
TANK_OUTER_LENGTH_M = 0.95
TANK_INNER_RADIUS_M = TANK_OUTER_RADIUS_M - TANK_WALL_THICKNESS_M
TANK_INNER_LENGTH_M = TANK_OUTER_LENGTH_M - 2.0 * TANK_WALL_THICKNESS_M

FIXTURE_DECLARED_SOURCE: dict[str, str] = {
    "ref": (
        "J-05 rocket car regression fixture: original custom body shell (no trademarked geometry) "
        "and 18 cold-gas 8 kN nozzles derived from legacy-v0 rocket_car envelope; illustrative declared values"
    ),
    "locator": "packages/judge/src/kinetra_judge/rocket_car_fixture.py",
    "declared_by": "kinetra-judge",
    "declared_at": "2026-12-09T00:00:00Z",
}

FIXTURE_DIST_SOURCE: dict[str, str] = {
    "ref": (
        "J-05 rocket car regression fixture: disturbance ranges (+-5% vehicle mass, +-3% nozzle rated thrust) "
        "carried from legacy-v0 roadster scenario.json and sensitivity study; estimate, not measured hardware"
    ),
    "locator": "legacy-v0:apps/web/public/demo/roadster/scenario.json",
}

# 18 cold-gas nozzles matching legacy-v0 group roles; paired nose/tail mounts separated by +-0.12 m in y
# and mounted cleanly outside the custom body shell so `check_placement` reports zero overlaps.
# Tuple: (nozzle_id, group_name, x_m, y_m, z_local_m, force_dir_z: +1 up / -1 down)
THRUSTER_LAYOUT: tuple[tuple[str, str, float, float, float, int], ...] = (
    ("nose-dn", "pitch_fwd_outer", 2.14, 0.12, 0.28, -1),
    ("tail-up", "pitch_fwd_outer", -2.14, 0.12, 0.28, +1),
    ("nose-up", "pitch_back_outer", 2.14, -0.12, 0.28, +1),
    ("tail-dn", "pitch_back_outer", -2.14, -0.12, 0.28, -1),
    ("belly-fl", "lift_quad", 1.00, 0.60, -0.50, +1),
    ("belly-fr", "lift_quad", 1.00, -0.60, -0.50, +1),
    ("belly-rl", "lift_quad", -1.00, 0.60, -0.50, +1),
    ("belly-rr", "lift_quad", -1.00, -0.60, -0.50, +1),
    ("mid-dn", "pitch_fwd_inner", 1.00, 0.00, 0.32, -1),
    ("mid-up", "pitch_fwd_inner", -1.00, 0.00, 0.32, +1),
    ("side-fl-up", "roll_pos", 0.70, 0.99, 0.10, +1),
    ("side-fr-dn", "roll_pos", 0.70, -0.99, 0.10, -1),
    ("side-rl-up", "roll_pos", -0.70, 0.99, 0.10, +1),
    ("side-rr-dn", "roll_pos", -0.70, -0.99, 0.10, -1),
    ("side-fl-dn", "roll_neg", 0.40, 0.99, 0.10, -1),
    ("side-fr-up", "roll_neg", 0.40, -0.99, 0.10, +1),
    ("side-rl-dn", "roll_neg", -0.40, 0.99, 0.10, -1),
    ("side-rr-up", "roll_neg", -0.40, -0.99, 0.10, +1),
)

# 4 wheel hinge axles (same wheelbase 2.60 m and track 1.70 m as legacy-v0)
WHEEL_LAYOUT: tuple[tuple[str, str, float, float, float], ...] = (
    ("wheel-fl", "axle-fl", 1.30, 0.85, -0.28),
    ("wheel-fr", "axle-fr", 1.30, -0.85, -0.28),
    ("wheel-rl", "axle-rl", -1.30, 0.85, -0.28),
    ("wheel-rr", "axle-rr", -1.30, -0.85, -0.28),
)

# Deterministic sequential ground-launch burn schedule:
# (entry_prefix, thruster_group, start_s, end_s, command)
DEFAULT_BURN_SCHEDULE: tuple[tuple[str, str, float, float, float], ...] = (
    ("lift-launch", "lift_quad", 0.00, 0.68, 1.00),
    ("pitch-acc", "pitch_back_outer", 0.72, 1.02, 1.00),
    ("pitch-brk", "pitch_fwd_outer", 1.78, 2.08, 1.00),
    ("roll-acc", "roll_pos", 2.12, 2.26, 0.85),
    ("roll-brk", "roll_neg", 2.84, 2.98, 0.85),
    ("lift-land", "lift_quad", 2.76, 2.98, 0.60),
)

# Cross-platform tolerance bounds (engine.md 5.4 H6):
# When the runtime PlatformTag differs from the committed reference platform (e.g., macOS arm64 vs
# Linux x86-64, or a newer core_build commit / kernel before #478 locks the container digest),
# floating-point differences after contact/rotation may flip boundary samples. For n = 12,
# 1 sample is 1/12 = 0.0833; allowing +/- 2 samples (0.17) catches order-of-magnitude physics
# regressions without pretending cross-platform bit equality exists (H5, H6).
CROSS_PLATFORM_P_TOL: float = 0.17
CROSS_PLATFORM_P_TOL_RATIONALE: str = (
    "A0-05 H5/H6 허용 한계: 플랫폼 태그가 다른 실행(예: macOS arm64 또는 다른 커널·CPU·커밋)에서는 "
    "접촉·회전 뒤 부동소수점 차이로 경계 표본 성패가 바뀔 수 있다(spikes/mujoco-wasm 5.5절 qpos 최대 차 7.69e-4). "
    "n=12에서 표본 2건(2/12≈0.167, 한계 0.17) 이내 차이는 자릿수 회귀를 잡는 용도이며 플랫폼 간 동치를 주장하지 않는다."
)

CROSS_PLATFORM_NOT_REPRO_LABEL = (
    "플랫폼이 다른 실행입니다. 재현 확인이 아니라 허용 한계 비교입니다 (engine.md 5.1절, 5.4절 H2/H4/H6)"
)
SAME_PLATFORM_MATCH_LABEL = (
    "같은 플랫폼 태그에서 고정 시드 판정과 명목 궤적 해시가 비트 단위로 일치했다 (engine.md 5.4절 H2/H6)"
)
LEGACY_COMPARISON_ONLY_LABEL = (
    "legacy-v0 판정 수치(15.2% [12.3, 18.6], n=500)에는 플랫폼 태그가 없으므로 재현 확인 기준이 아니라 비교 대상이다 (A0-05 H1)"
)

# ---------------------------------------------------------------------------
# Legacy-v0 reference record (untagged; comparison target only, NEVER reproduction)
# ---------------------------------------------------------------------------


class LegacyRocketCarRecord(BaseModel):
    """Recorded legacy-v0 8 kN roadster verdict (comparison reference only; no platform tag)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    git_tag: Literal["legacy-v0"] = "legacy-v0"
    artifact_path: str = "apps/web/public/demo/roadster/scenario.json"
    variant_thrust_n: float = 8000.0
    seed: int = 20260001
    n_samples: int = 500
    p_success: float = 0.152
    ci_low: float = 0.12319239267380164
    ci_high: float = 0.18611414828743875
    ci_method: Literal["wilson_95"] = "wilson_95"
    platform: None = None
    """Explicitly `None`: legacy-v0 did not record an 8-component A0-05 PlatformTag (H1)."""


LEGACY_ROCKET_CAR_RECORD = LegacyRocketCarRecord()

LEGACY_DIFFERENCE_CAUSES: tuple[str, ...] = (
    (
        "플랫폼 및 빌드 차이 (A0-05 필수 원인 후보): legacy-v0 수치는 플랫폼 태그 없이 과거 빌드(legacy-v0 커밋 6065cca, "
        "physlab_core 0.1.0, 멀티스레드 mujoco.rollout)에서 계산됐고, 새 판정은 8요소 PlatformTag가 붙은 단일 스레드 "
        "MuJoCo 4.0.0 PreviewRun 경로에서 계산됐다."
    ),
    (
        "초기 조건 차이(경사로 발사 vs 평지 수직 이륙): legacy-v0는 경사로 끝 공중 초기 상태(22 m/s, 25°, 높이 2.2 m)에서 "
        "시작했지만, 현재 Project 스키마(X-01d check_floating)는 공중 시작을 허용하지 않으므로 평지 z=0에서 리프트 노즐로 이륙한다."
    ),
    (
        "추진제 질량 소모 반영(X-01c): legacy-v0는 질량·관성을 1,300 kg 상수로 두고 연료량만 사후 계산했으나, "
        "새 엔진은 60 kg 탱크 소모에 따라 매 스텝 질량·COM·관성을 mj_setConst로 갱신한다."
    ),
    (
        "집중 공기 항력(W-03b) 및 접촉·적분기 차이: legacy-v0는 공기 항력을 끄고 implicitfast, dt=0.004 s로 돌렸으나, "
        "새 엔진은 지구 대기 밀도(data/bodies/earth.json) 기반 집중 항력과 euler, dt=0.002 s, elliptic 접촉을 사용한다."
    ),
    (
        "자체 제작 차체 쉘과 제어 스케줄·가정표 차이: legacy-v0는 단일 박스(바퀴 겹침)에 CMA-ES 21파라미터 동시 회전과 "
        "COM 오프셋(com_offset_x/z) 흔들기를 썼으나, 새 고정물은 겹침 없는 6-박스 자체 제작 쉘에 순차 피치→롤 스케줄과 "
        "바인딩된 쉘 질량(±5%)·추력(±3%)·지구 지면 마찰 분포를 사용한다."
    ),
)


# ---------------------------------------------------------------------------
# Pinned reference models & comparison reports
# ---------------------------------------------------------------------------


class PinnedRocketCarBaseline(BaseModel):
    """Committed reference verdict and nominal trajectory evidence with its full A0-05 PlatformTag."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    fixture_id: str
    definition_hash: str
    goal_hash: str
    assumptions_hash: str
    planet: str
    seed: int
    n_samples: int
    duration_s: float
    timestep_s: float
    reference_platform_note: str
    nominal_trajectory: TrajectoryEvidence
    nominal_goal_status: Status
    verdict: Verdict


class FixtureComparisonStatus(StrEnum):
    """Honest comparison outcome combining A0-05 same-tag exactness and cross-tag tolerance checks."""

    EXACT_MATCH = "exact_match"
    SAME_PLATFORM_MISMATCH = "same_platform_mismatch"
    CROSS_PLATFORM_WITHIN_TOLERANCE = "cross_platform_within_tolerance"
    CROSS_PLATFORM_OUT_OF_TOLERANCE = "cross_platform_out_of_tolerance"


class RocketCarComparisonResult(BaseModel):
    """Result of comparing a live fixture run against the committed pinned baseline."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    status: FixtureComparisonStatus
    same_platform: bool
    verdict_comparison: VerdictComparisonResult
    trajectory_comparison: TrajectoryComparison
    p_success_delta: float | None
    cross_platform_p_tol: float
    tolerance_rationale: str
    differs_platform_components: tuple[str, ...] = ()
    labels: tuple[str, ...] = ()

    @property
    def passed(self) -> bool:
        return self.status in (
            FixtureComparisonStatus.EXACT_MATCH,
            FixtureComparisonStatus.CROSS_PLATFORM_WITHIN_TOLERANCE,
        )


class LegacyComparisonReport(BaseModel):
    """Numeric difference between the new J-05 fixture verdict and legacy-v0 (comparison only, never reproduction)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    is_reproduction_check: Literal[False] = False
    legacy: LegacyRocketCarRecord
    new_p_success: float | None
    new_ci_low: float | None
    new_ci_high: float | None
    new_n_samples: int
    new_platform: PlatformTag
    p_success_diff: float | None
    """`new_p_success - legacy.p_success` (in probability units, e.g., +0.6813 = +68.13 percentage points)."""
    p_success_diff_pp: float | None
    """`100 * (new_p_success - legacy.p_success)` in percentage points."""
    ci_overlaps: bool
    causes: tuple[str, ...]
    labels: tuple[str, ...]


class RocketCarTrajectoryRun(BaseModel):
    """Nominal single-run trajectory evidence and goal evaluation (preview/regression evidence, NOT a verdict)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    is_verdict: Literal[False] = False
    definition_hash: str
    trajectory: TrajectoryEvidence
    goal_result: GoalResult
    last_tick: int
    duration_s: float
    timestep_s: float


# ---------------------------------------------------------------------------
# Pinned Linux x86-64 reference baseline (A0-05 H1/H2/H3/H6)
# ---------------------------------------------------------------------------

_REFERENCE_PLATFORM_TAG: dict[str, Any] = {
    "os": {"kind": "linux", "kernel_release": "7.0.0-31-generic"},
    "cpu": {"architecture": "x86_64", "model": "Intel(R) Core(TM) i7-7700 CPU @ 3.60GHz"},
    "image_digest": None,
    "engine": {
        "name": "mujoco",
        "version": "4.0.0",
        "distribution": "wheel",
        "artifact_hash": "sha256:1cea4f32972ade944fef7a9b586272a83352bf0c6404455d7ea56d7f9edaa136",
    },
    "runtime": {"python": "3.12.3", "numpy": "2.5.4"},
    "core_build": {"commit": "8ec688c6aa53c4e2c43034de3fac3fa70de04c7a"},
    "compute": {
        "integrator": "euler",
        "timestep_s": 0.002,
        "substeps_per_tick": 1,
        "solver": {
            "solver": "newton",
            "cone": "elliptic",
            "jacobian": "auto",
            "iterations": 100.0,
            "tolerance": 1e-08,
            "ls_iterations": 50.0,
            "ls_tolerance": 0.01,
            "noslip_iterations": 0.0,
            "noslip_tolerance": 1e-06,
            "ccd_iterations": 35.0,
            "ccd_tolerance": 1e-06,
            "impratio": 1.0,
            "disableflags": 0.0,
            "enableflags": 0.0,
        },
    },
    "threads": {"physics": 1, "solver": 1},
}

_PINNED_BASELINE_DATA: dict[str, Any] = {
    "fixture_id": FIXTURE_ID,
    "definition_hash": "sha256:7631d9575affa9ae6b3beb678d29d92001c662ec19563cd6f8822f4eddbdd5d1",
    "goal_hash": "sha256:862cf41c4aa1c703c63f71ebb7f2034582535bd7ec28c2c60bbe330ac782dc70",
    "assumptions_hash": "sha256:fe08ea237b14e861a1142873ca848264413588a18d54d98aa513e741d3172661",
    "planet": DEFAULT_PLANET,
    "seed": DEFAULT_SEED,
    "n_samples": DEFAULT_N_SAMPLES,
    "duration_s": DEFAULT_DURATION_S,
    "timestep_s": DEFAULT_TIMESTEP_S,
    "reference_platform_note": (
        "Linux x86-64 reference measurement (MuJoCo 4.0.0 PyPI wheel, Python 3.12.3, NumPy 2.5.4). "
        "image_digest is null until #478 establishes the immutable CI container image digest (engine.md 5.4 H3)."
    ),
    "nominal_trajectory": {
        "hash": "sha256:98e17387a90ba0217f062120e814262fc335ea3041a14d6ecdf3778a1178f760",
        "platform": _REFERENCE_PLATFORM_TAG,
    },
    "nominal_goal_status": "met",
    "verdict": {
        "badge": "sim",
        "planet": DEFAULT_PLANET,
        "definition_hash": "sha256:7631d9575affa9ae6b3beb678d29d92001c662ec19563cd6f8822f4eddbdd5d1",
        "goal_hash": "sha256:862cf41c4aa1c703c63f71ebb7f2034582535bd7ec28c2c60bbe330ac782dc70",
        "assumptions_hash": "sha256:fe08ea237b14e861a1142873ca848264413588a18d54d98aa513e741d3172661",
        "duration_s": DEFAULT_DURATION_S,
        "timestep_s": DEFAULT_TIMESTEP_S,
        "seed": DEFAULT_SEED,
        "n_samples": DEFAULT_N_SAMPLES,
        "n_met": 10,
        "n_failed": 2,
        "n_undetermined": 0,
        "p_success": 10 / 12,
        "ci_low": 0.5519691377470266,
        "ci_high": 0.9530348578161463,
        "ci_method": "wilson_95",
        "platform": _REFERENCE_PLATFORM_TAG,
        "sampled": ["ground_friction", "shell_mass", "nozzle_rated_thrust"],
        "sampled_values": {
            "ground_friction": [
                0.578320301895287,
                0.3705745100347276,
                0.3484875986734891,
                0.4664212670365572,
                0.5563260974426385,
                0.5796530778355199,
                0.42808743383339787,
                0.7461909353745884,
                0.7504352525853561,
                0.6132156374321631,
                0.6299374405709306,
                0.4428300586908156,
            ],
            "shell_mass": [
                1155.387055261254,
                1138.874756165124,
                1115.4737161745834,
                1144.7929576953813,
                1174.8395897028524,
                1198.7661249602938,
                1141.6651817686645,
                1118.0911692972647,
                1125.8514321828686,
                1199.8537800677764,
                1122.5433833884645,
                1133.8483387500944,
            ],
            "nozzle_rated_thrust": [
                8033.023010583092,
                7828.4059600053015,
                7867.67555232882,
                8216.427804346604,
                8219.297813328858,
                8030.587843909616,
                8043.233286549263,
                8013.051920235784,
                7795.277158503362,
                8033.870779883594,
                7892.0630652925665,
                8179.273873031981,
            ],
        },
        "not_applied": [],
        "model_labels": [
            "근사: 충돌 프록시가 빈 곳을 메움(+954%)",
            "근사: 접촉 마찰은 두 면 중 작은 계수, 정지·운동 구분 없이 운동 마찰 계수 하나",
            "근사: 소프트 접촉이라 정지 마찰 범위 안에서도 느리게 미끄러짐",
            "근사: 구름·비틀림 마찰 없음(미끄럼 마찰만)",
            "근사: wheel-fl의 모든 접촉 면에 트레드 마찰 0.9",
            "근사: wheel-fr의 모든 접촉 면에 트레드 마찰 0.9",
            "근사: wheel-rl의 모든 접촉 면에 트레드 마찰 0.9",
            "근사: wheel-rr의 모든 접촉 면에 트레드 마찰 0.9",
            "근사: 집중 항력",
        ],
        "labels": [
            "몬테카를로 판정: 가정표의 분포에서 뽑은 표본마다 시뮬을 한 번씩 돌려 성공 조건을 평가했다",
            "95% 신뢰구간은 Wilson 점수 구간이다. 표본 수에서 오는 불확실성만 담고 모델의 근사에서 오는 오차는 담지 않는다",
            "이 p_success는 함께 기록한 플랫폼 태그에서 낸 값이다. 태그가 다른 실행의 p_success와 같은 값이라고 보지 않는다",
        ],
    },
}


def _q(val: float, unit: str, badge: str = "declared", source: dict[str, str] | None = None) -> dict[str, Any]:
    return {"value": float(val), "unit": unit, "badge": badge, "source": source or FIXTURE_DECLARED_SOURCE}


def _ax(offset: float) -> dict[str, Any]:
    return {"offset": float(offset), "terms": []}


def _pos(x: float, y: float, z: float) -> dict[str, Any]:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _diff_platform_components(a: PlatformTag, b: PlatformTag) -> tuple[str, ...]:
    return tuple(f for f in PlatformTag.model_fields if getattr(a, f) != getattr(b, f))


# ---------------------------------------------------------------------------
# RocketCarFixture
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RocketCarFixture:
    """Canonical J-05 rocket car regression fixture (8 kN per nozzle, custom body shell).

    All planet constants (gravity, air density, ground friction distribution) are loaded from
    `data/bodies/{planet}.json` via `kinetra_core.load_body`; no gravity or liquid density literals
    appear anywhere in this fixture.
    """

    fixture_id: str = FIXTURE_ID
    planet: str = DEFAULT_PLANET
    seed: int = DEFAULT_SEED
    n_samples: int = DEFAULT_N_SAMPLES
    duration_s: float = DEFAULT_DURATION_S
    timestep_s: float = DEFAULT_TIMESTEP_S
    rated_thrust_n: float = RATED_THRUST_N
    isp_s: float = ISP_S
    propellant_cap_kg: float = PROPELLANT_CAP_KG
    shell_dry_mass_kg: float = SHELL_DRY_MASS_KG
    mass_half_range_kg: float = MASS_HALF_RANGE_KG
    thrust_uncertainty_frac: float = THRUST_UNCERTAINTY_FRAC

    def __post_init__(self) -> None:
        if self.n_samples < 2:
            raise ValueError(f"n_samples must be >= 2 for a Monte Carlo verdict (V1), got {self.n_samples}")
        if not (math.isfinite(self.duration_s) and self.duration_s > 0.0):
            raise ValueError(f"duration_s must be finite and > 0, got {self.duration_s}")
        if not (math.isfinite(self.timestep_s) and self.timestep_s > 0.0):
            raise ValueError(f"timestep_s must be finite and > 0, got {self.timestep_s}")
        if not (math.isfinite(self.rated_thrust_n) and self.rated_thrust_n > 0.0):
            raise ValueError(f"rated_thrust_n must be finite and > 0, got {self.rated_thrust_n}")
        if not (math.isfinite(self.isp_s) and self.isp_s > 0.0):
            raise ValueError(f"isp_s must be finite and > 0, got {self.isp_s}")

    def propellant_flow_kg_s(self) -> float:
        """Per-nozzle mass flow [kg/s] at rated thrust: `F / (Isp * g_earth)` using `load_body('earth')`."""
        g_ref = load_body("earth").gravity.value
        return self.rated_thrust_n / (self.isp_s * g_ref)

    def build_project(self) -> Project:
        """Construct the canonical, overlap-free J-05 rocket car `Project` with original custom body shell."""
        id_q = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
        s2 = math.sqrt(0.5)
        q_wheel_axis_y = {"x": -s2, "y": 0.0, "z": 0.0, "w": s2}  # local +Z -> +Y
        q_flip_x = {"x": 1.0, "y": 0.0, "z": 0.0, "w": 0.0}  # local +Z -> -Z

        cat = load_material_catalog()
        mat_al = cat.get("al6061-t6").material.model_dump(mode="json")
        mat_cfrp = cat.get("cfrp-8552-as4-pw").material.model_dump(mode="json")
        mat_steel = cat.get("steel-a36").material.model_dump(mode="json")

        prop_flow = self.propellant_flow_kg_s()

        # Snap points on custom shell: 4 axles, 1 centered tank seat, 18 thruster mounts
        shell_snaps: list[dict[str, Any]] = [
            {
                "id": aid,
                "kind": "axle_mount",
                "accepts": ["shaft"],
                "position": _pos(wx, wy, wz),
                "orientation": id_q,
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
            }
            for _wid, aid, wx, wy, wz in WHEEL_LAYOUT
        ]
        shell_snaps.append(
            {
                "id": "tank-mount",
                "kind": "face",
                "accepts": ["face"],
                "position": _pos(0.0, 0.0, 0.60),
                "orientation": id_q,
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
            }
        )
        for tid, _grp, tx, ty, tz, _fdir in THRUSTER_LAYOUT:
            shell_snaps.append(
                {
                    "id": f"mount-{tid}",
                    "kind": "thruster_mount",
                    "accepts": ["thruster_mount"],
                    "position": _pos(tx, ty, tz),
                    "orientation": id_q,
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                }
            )

        shell_part = {
            "id": "rocket-car-shell",
            "name": "Custom Rocket Car Body Shell",
            "parameters": [
                {
                    "name": "shell_mass",
                    "unit": "kg",
                    "default": _q(self.shell_dry_mass_kg, "kg"),
                    "min": _q(700.0, "kg"),
                    "max": _q(2000.0, "kg"),
                }
            ],
            "mass_parameter": "shell_mass",
            "snap_points": shell_snaps,
            "shape": {
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
                "components": [
                    # Disjoint 6-box custom body shell with wheel-well waist clearances (4.2 m x 1.9 m x 1.2 m envelope)
                    {
                        "id": "lower_spine",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(4.20), "size_y": _ax(1.42), "size_z": _ax(0.24)},
                        "position": _pos(0.0, 0.0, -0.32),
                        "orientation": id_q,
                    },
                    {
                        "id": "nose_shell",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(0.40), "size_y": _ax(1.90), "size_z": _ax(0.55)},
                        "position": _pos(1.90, 0.0, 0.075),
                        "orientation": id_q,
                    },
                    {
                        "id": "mid_cabin",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(1.80), "size_y": _ax(1.90), "size_z": _ax(0.80)},
                        "position": _pos(0.0, 0.0, 0.20),
                        "orientation": id_q,
                    },
                    {
                        "id": "tail_shell",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(0.40), "size_y": _ax(1.90), "size_z": _ax(0.55)},
                        "position": _pos(-1.90, 0.0, 0.075),
                        "orientation": id_q,
                    },
                    {
                        "id": "front_arch_bridge",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(0.80), "size_y": _ax(1.42), "size_z": _ax(0.45)},
                        "position": _pos(1.30, 0.0, 0.025),
                        "orientation": id_q,
                    },
                    {
                        "id": "rear_arch_bridge",
                        "operation": "add",
                        "primitive": {"kind": "box", "size_x": _ax(0.80), "size_y": _ax(1.42), "size_z": _ax(0.45)},
                        "position": _pos(-1.30, 0.0, 0.025),
                        "orientation": id_q,
                    },
                ],
            },
        }

        wheel_part = {
            "id": "rocket-car-wheel",
            "name": "Rocket Car Wheel",
            "role": "wheel",
            "parameters": [
                {
                    "name": "wheel_mass",
                    "unit": "kg",
                    "default": _q(WHEEL_MASS_KG, "kg"),
                    "min": _q(5.0, "kg"),
                    "max": _q(60.0, "kg"),
                }
            ],
            "mass_parameter": "wheel_mass",
            "snap_points": [
                {
                    "id": "hub",
                    "kind": "shaft",
                    "accepts": ["axle_mount"],
                    "position": _pos(0.0, 0.0, 0.0),
                    "orientation": id_q,
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                }
            ],
            "specs": [
                {"name": "tread_friction_static", **_q(1.0, "1")},
                {"name": "tread_friction_kinetic", **_q(0.9, "1")},
            ],
            "shape": {
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
                "components": [
                    {
                        "id": "tire",
                        "operation": "add",
                        "primitive": {
                            "kind": "cylinder",
                            "radius": _ax(WHEEL_RADIUS_M),
                            "length": _ax(WHEEL_WIDTH_M),
                        },
                        "position": _pos(0.0, 0.0, 0.0),
                        "orientation": q_wheel_axis_y,
                    }
                ],
            },
        }

        inner_vol = math.pi * (TANK_INNER_RADIUS_M**2) * TANK_INNER_LENGTH_M
        prop_density = self.propellant_cap_kg / inner_vol
        tank_part = {
            "id": "cold-gas-tank",
            "name": "Cold-Gas N2 COPV Tank",
            "role": "tank",
            "parameters": [
                {
                    "name": "propellant_density",
                    "unit": "kg/m^3",
                    "default": _q(prop_density, "kg/m^3"),
                    "min": _q(10.0, "kg/m^3"),
                    "max": _q(1500.0, "kg/m^3"),
                },
                {
                    "name": "initial_fill",
                    "unit": "1",
                    "default": _q(1.0, "1"),
                    "min": _q(0.0, "1"),
                    "max": _q(1.0, "1"),
                },
                {
                    "name": "dry_mass",
                    "unit": "kg",
                    "default": _q(TANK_DRY_MASS_KG, "kg"),
                    "min": _q(0.5, "kg"),
                    "max": _q(100.0, "kg"),
                },
            ],
            "mass_parameter": "dry_mass",
            "snap_points": [
                {
                    "id": "bottom",
                    "kind": "face",
                    "accepts": ["face"],
                    "position": _pos(0.0, 0.0, -TANK_OUTER_RADIUS_M),
                    "orientation": id_q,
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                }
            ],
            "shape": {
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
                "components": [
                    {
                        "id": "outer",
                        "operation": "add",
                        "primitive": {
                            "kind": "cylinder",
                            "radius": _ax(TANK_OUTER_RADIUS_M),
                            "length": _ax(TANK_OUTER_LENGTH_M),
                        },
                        "position": _pos(0.0, 0.0, 0.0),
                        "orientation": q_wheel_axis_y,
                    },
                    {
                        "id": "inside",
                        "operation": "subtract",
                        "primitive": {
                            "kind": "cylinder",
                            "radius": _ax(TANK_INNER_RADIUS_M),
                            "length": _ax(TANK_INNER_LENGTH_M),
                        },
                        "position": _pos(0.0, 0.0, 0.0),
                        "orientation": q_wheel_axis_y,
                    },
                ],
            },
        }

        thruster_part = {
            "id": "cold-gas-nozzle-8kn",
            "name": "Cold-Gas Nozzle (8 kN)",
            "role": "thruster",
            "parameters": [
                {
                    "name": "nozzle_mass",
                    "unit": "kg",
                    "default": _q(NOZZLE_MASS_KG, "kg"),
                    "min": _q(0.1, "kg"),
                    "max": _q(5.0, "kg"),
                }
            ],
            "mass_parameter": "nozzle_mass",
            "snap_points": [
                {
                    "id": "mount",
                    "kind": "thruster_mount",
                    "accepts": ["thruster_mount"],
                    "position": _pos(0.0, 0.0, 0.0),
                    "orientation": id_q,
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                },
                {
                    "id": "nozzle",
                    "kind": "nozzle",
                    "accepts": [],
                    "position": _pos(0.0, 0.0, 0.0),
                    "orientation": id_q,
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                },
            ],
            "specs": [
                {"name": "rated_thrust", **_q(self.rated_thrust_n, "N")},
                {"name": "propellant_flow", **_q(prop_flow, "kg/s")},
            ],
            "shape": {
                "badge": "declared",
                "source": FIXTURE_DECLARED_SOURCE,
                "components": [
                    {
                        "id": "body",
                        "operation": "add",
                        "primitive": {"kind": "cylinder", "radius": _ax(0.02), "length": _ax(0.04)},
                        "position": _pos(0.0, 0.0, 0.0),
                        "orientation": id_q,
                    }
                ],
            },
            "curves": [
                {
                    "name": "thrust",
                    "curve": {
                        "badge": "declared",
                        "source": FIXTURE_DECLARED_SOURCE,
                        "x_unit": "s",
                        "y_unit": "N",
                        "points": [
                            {"x": 0.0, "y": self.rated_thrust_n},
                            {"x": 1.0, "y": self.rated_thrust_n},
                        ],
                    },
                }
            ],
        }

        instances: list[dict[str, Any]] = [
            {
                "id": "shell-1",
                "part": "rocket-car-shell",
                "material": "cfrp-8552-as4-pw",
                "pose": {
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                    "position": {"x": 0.0, "y": 0.0, "z": SHELL_CENTER_Z_M},
                    "orientation": id_q,
                },
            },
            {
                "id": "tank-1",
                "part": "cold-gas-tank",
                "material": "al6061-t6",
                "pose": {
                    "badge": "declared",
                    "source": FIXTURE_DECLARED_SOURCE,
                    "position": {"x": 0.0, "y": 0.0, "z": SHELL_CENTER_Z_M + 0.60 + TANK_OUTER_RADIUS_M},
                    "orientation": id_q,
                },
            },
        ]
        joints: list[dict[str, Any]] = [
            {
                "id": "weld-tank",
                "kind": "fixed",
                "a": {"instance": "shell-1", "snap_point": "tank-mount"},
                "b": {"instance": "tank-1", "snap_point": "bottom"},
            }
        ]

        for wid, aid, wx, wy, wz in WHEEL_LAYOUT:
            instances.append(
                {
                    "id": wid,
                    "part": "rocket-car-wheel",
                    "material": "al6061-t6",
                    "pose": {
                        "badge": "declared",
                        "source": FIXTURE_DECLARED_SOURCE,
                        "position": {"x": wx, "y": wy, "z": SHELL_CENTER_Z_M + wz},
                        "orientation": id_q,
                    },
                }
            )
            joints.append(
                {
                    "id": f"joint-{wid}",
                    "kind": "hinge",
                    "a": {"instance": "shell-1", "snap_point": aid},
                    "b": {"instance": wid, "snap_point": "hub"},
                    "axis": {
                        "x": 0.0,
                        "y": 1.0,
                        "z": 0.0,
                        "badge": "declared",
                        "source": FIXTURE_DECLARED_SOURCE,
                    },
                }
            )

        actuators: list[dict[str, Any]] = []
        for tid, _grp, tx, ty, tz, fdir in THRUSTER_LAYOUT:
            orient = q_flip_x if fdir > 0 else id_q
            instances.append(
                {
                    "id": f"thr-{tid}",
                    "part": "cold-gas-nozzle-8kn",
                    "material": "steel-a36",
                    "pose": {
                        "badge": "declared",
                        "source": FIXTURE_DECLARED_SOURCE,
                        "position": {"x": tx, "y": ty, "z": SHELL_CENTER_Z_M + tz},
                        "orientation": orient,
                    },
                }
            )
            joints.append(
                {
                    "id": f"weld-{tid}",
                    "kind": "fixed",
                    "a": {"instance": "shell-1", "snap_point": f"mount-{tid}"},
                    "b": {"instance": f"thr-{tid}", "snap_point": "mount"},
                }
            )
            actuators.append(
                {
                    "id": f"act-{tid}",
                    "kind": "thruster",
                    "instance": f"thr-{tid}",
                    "supply": "tank-1",
                }
            )

        schedule_entries: list[dict[str, Any]] = []
        for prefix, grp, start_s, end_s, cmd in DEFAULT_BURN_SCHEDULE:
            for tid, g, *_ in THRUSTER_LAYOUT:
                if g == grp:
                    schedule_entries.append(
                        {
                            "type": "actuate",
                            "id": f"{prefix}-{tid}",
                            "actuator": f"act-{tid}",
                            "start": start_s,
                            "end": end_s,
                            "command": cmd,
                            "badge": "declared",
                            "source": FIXTURE_DECLARED_SOURCE,
                        }
                    )

        assumptions = [
            {
                "key": "shell_mass",
                "label": "Custom body shell mass",
                "value": _q(self.shell_dry_mass_kg, "kg"),
                "distribution": {
                    "kind": "uniform",
                    "low": self.shell_dry_mass_kg - self.mass_half_range_kg,
                    "high": self.shell_dry_mass_kg + self.mass_half_range_kg,
                    "badge": "estimate",
                    "source": FIXTURE_DIST_SOURCE,
                },
                "confidence": "low",
                "binding": {"kind": "instance_parameter", "instance": "shell-1", "parameter": "shell_mass"},
            },
            {
                "key": "nozzle_rated_thrust",
                "label": "Per-nozzle rated thrust (18 nozzles)",
                "value": _q(self.rated_thrust_n, "N"),
                "distribution": {
                    "kind": "uniform",
                    "low": self.rated_thrust_n * (1.0 - self.thrust_uncertainty_frac),
                    "high": self.rated_thrust_n * (1.0 + self.thrust_uncertainty_frac),
                    "badge": "estimate",
                    "source": FIXTURE_DIST_SOURCE,
                },
                "confidence": "med",
                "binding": {"kind": "part_spec", "part": "cold-gas-nozzle-8kn", "spec": "rated_thrust"},
            },
        ]

        return Project.model_validate(
            {
                "design": {
                    "materials": [mat_al, mat_cfrp, mat_steel],
                    "parts": [shell_part, wheel_part, tank_part, thruster_part],
                    "instances": instances,
                    "joints": joints,
                    "actuators": actuators,
                    "schedule": {"entries": schedule_entries},
                },
                "world": {"planet": self.planet, "terrain_props": []},
                "assumptions": {"assumptions": assumptions},
            }
        )

    def build_goal(self) -> Goal:
        """Full 360 deg pitch (340 deg min) + full 360 deg roll (340 deg min) + upright speed-limited landing + no break."""
        return Goal.model_validate(
            {
                "conditions": [
                    {"kind": "rotation", "id": "pitch-flip", "instance": "shell-1", "axis": "y", "angle_deg": 340.0},
                    {"kind": "rotation", "id": "roll-flip", "instance": "shell-1", "axis": "x", "angle_deg": 340.0},
                    {
                        "kind": "landing",
                        "id": "upright-landing",
                        "instance": "shell-1",
                        "max_tilt_deg": 30.0,
                        "max_speed_m_s": 12.0,
                    },
                    {"kind": "no_break", "id": "intact"},
                ]
            }
        )

    def run_nominal_trajectory(self, *, cache: PartCache | None = None) -> RocketCarTrajectoryRun:
        """Run one deterministic nominal `PreviewRun` and return its platform-tagged trajectory evidence (NOT a verdict)."""
        project = self.build_project()
        goal = self.build_goal()
        run = PreviewRun(
            project,
            run_id=f"{self.fixture_id}-nominal-{self.seed}",
            project_id=self.fixture_id,
            revision=0,
            duration_s=self.duration_s,
            seed=self.seed,
            kind=RunKind.PREVIEW,
            frame_every_ticks=1,
            cache=cache,
            timestep_s=self.timestep_s,
        )
        stream = list(run)
        frames, ended = stream[:-1], stream[-1]
        if ended.end.reason != "completed":
            raise RuntimeError(f"nominal rocket car run ended with reason {ended.end.reason!r}")
        goal_result = evaluate_goal(goal, run.started, frames, ended)
        return RocketCarTrajectoryRun(
            definition_hash=project_hash(project),
            trajectory=ended.end.trajectory,
            goal_result=goal_result,
            last_tick=ended.last_tick,
            duration_s=self.duration_s,
            timestep_s=self.timestep_s,
        )

    def run_verdict(self, *, cache: PartCache | None = None) -> Verdict:
        """Run the fixed-seed Monte Carlo verdict (`kinetra_judge.mc.run_verdict`) on the canonical Project."""
        project = self.build_project()
        goal = self.build_goal()
        return run_verdict(
            project,
            goal,
            n=self.n_samples,
            seed=self.seed,
            duration_s=self.duration_s,
            project_id=self.fixture_id,
            revision=0,
            cache=cache,
        )

    def run_asymmetric_verdict(self, *, cache: PartCache | None = None) -> VerdictAsymmetry:
        """Classify the fixture's Monte Carlo verdict through J-01d asymmetry (`FEASIBLE_FOUND` / `NOT_FOUND_IN_BUDGET`)."""
        return classify_verdict_asymmetry(verdict=self.run_verdict(cache=cache))

    def pinned_baseline(self) -> PinnedRocketCarBaseline:
        """Return the committed Linux x86-64 reference baseline (with its full A0-05 PlatformTag)."""
        return PinnedRocketCarBaseline.model_validate(_PINNED_BASELINE_DATA)

    def compare_against_pinned(
        self,
        verdict: Verdict,
        nominal_run: RocketCarTrajectoryRun,
        *,
        baseline: PinnedRocketCarBaseline | None = None,
        cross_platform_p_tol: float = CROSS_PLATFORM_P_TOL,
    ) -> RocketCarComparisonResult:
        """Compare a live verdict + nominal trajectory against the pinned baseline under A0-05 H1/H2/H5/H6.

        - Same `PlatformTag` (all 8 components equal): asserts bit-for-bit equality (`EXACT_MATCH` vs
          `SAME_PLATFORM_MISMATCH`).
        - Different `PlatformTag`: `compare_verdicts` and `compare_trajectories` report `NOT_COMPARABLE`
          (never falsely called "reproduced", H2/H5); checks `|p_success - pinned.p_success| <= cross_platform_p_tol`
          and records the tolerance and rationale (H6).
        """
        pin = self.pinned_baseline() if baseline is None else baseline
        v_cmp = compare_verdicts(pin.verdict, verdict)
        t_cmp = compare_trajectories(pin.nominal_trajectory, nominal_run.trajectory)

        same_platform = (
            pin.verdict.platform == verdict.platform
            and pin.nominal_trajectory.platform == nominal_run.trajectory.platform
        )
        diff_plat = _diff_platform_components(pin.verdict.platform, verdict.platform)

        p_delta: float | None = None
        if verdict.p_success is not None and pin.verdict.p_success is not None:
            p_delta = verdict.p_success - pin.verdict.p_success

        if same_platform:
            if v_cmp.status is VerdictComparison.MATCH and t_cmp is TrajectoryComparison.MATCH:
                return RocketCarComparisonResult(
                    status=FixtureComparisonStatus.EXACT_MATCH,
                    same_platform=True,
                    verdict_comparison=v_cmp,
                    trajectory_comparison=t_cmp,
                    p_success_delta=p_delta,
                    cross_platform_p_tol=cross_platform_p_tol,
                    tolerance_rationale=CROSS_PLATFORM_P_TOL_RATIONALE,
                    differs_platform_components=(),
                    labels=(SAME_PLATFORM_MATCH_LABEL,),
                )
            return RocketCarComparisonResult(
                status=FixtureComparisonStatus.SAME_PLATFORM_MISMATCH,
                same_platform=True,
                verdict_comparison=v_cmp,
                trajectory_comparison=t_cmp,
                p_success_delta=p_delta,
                cross_platform_p_tol=cross_platform_p_tol,
                tolerance_rationale=CROSS_PLATFORM_P_TOL_RATIONALE,
                differs_platform_components=(),
                labels=("같은 플랫폼 태그에서 기록값과 불일치했다: 회귀 원인을 확인해야 한다 (engine.md 5.4절 H2)",),
            )

        # Different platform tag: compare_verdicts / compare_trajectories are NOT_COMPARABLE (H2/H5).
        # Verify request identity matches before applying cross-platform tolerance band (H6).
        request_differs = tuple(f for f in v_cmp.differs if f != "platform")
        within_tol = (
            not request_differs
            and p_delta is not None
            and abs(p_delta) <= cross_platform_p_tol
            and nominal_run.goal_result.status is pin.nominal_goal_status
        )
        return RocketCarComparisonResult(
            status=(
                FixtureComparisonStatus.CROSS_PLATFORM_WITHIN_TOLERANCE
                if within_tol
                else FixtureComparisonStatus.CROSS_PLATFORM_OUT_OF_TOLERANCE
            ),
            same_platform=False,
            verdict_comparison=v_cmp,
            trajectory_comparison=t_cmp,
            p_success_delta=p_delta,
            cross_platform_p_tol=cross_platform_p_tol,
            tolerance_rationale=CROSS_PLATFORM_P_TOL_RATIONALE,
            differs_platform_components=diff_plat,
            labels=(CROSS_PLATFORM_NOT_REPRO_LABEL, CROSS_PLATFORM_P_TOL_RATIONALE),
        )

    def compare_against_legacy(self, verdict: Verdict) -> LegacyComparisonReport:
        """Record numeric difference vs legacy-v0 (15.2% [12.3, 18.6], n=500) with explicit difference causes.

        Per issue #176 and A0-05 H1, legacy-v0 lacks a platform tag and is strictly a comparison target
        (`is_reproduction_check = False`), never a reproduction criterion.
        """
        legacy = LEGACY_ROCKET_CAR_RECORD
        diff = None if verdict.p_success is None else verdict.p_success - legacy.p_success
        diff_pp = None if diff is None else diff * 100.0
        ci_overlaps = (
            verdict.ci_low is not None
            and verdict.ci_high is not None
            and verdict.ci_low <= legacy.ci_high
            and legacy.ci_low <= verdict.ci_high
        )
        return LegacyComparisonReport(
            legacy=legacy,
            new_p_success=verdict.p_success,
            new_ci_low=verdict.ci_low,
            new_ci_high=verdict.ci_high,
            new_n_samples=verdict.n_samples,
            new_platform=verdict.platform,
            p_success_diff=diff,
            p_success_diff_pp=diff_pp,
            ci_overlaps=ci_overlaps,
            causes=LEGACY_DIFFERENCE_CAUSES,
            labels=(LEGACY_COMPARISON_ONLY_LABEL,),
        )
