"""J-05 regression fixture tests: rocket car project (8 kN per nozzle, custom body shell; issue #176).

Run with:
    uv run pytest packages/judge/tests/test_rocket_car_fixture.py -q
    uv run pytest packages/judge -q -k rocket_car_fixture

Cross-platform tolerance rationale (A0-05 / `docs/decisions/engine.md` 5.4 H1, H2, H3, H5, H6):
- When the current process's 8-component `PlatformTag` equals the committed Linux x86-64 reference tag,
  tests assert **exact bit-for-bit equality** (`VerdictComparison.MATCH`, `TrajectoryComparison.MATCH`,
  `FixtureComparisonStatus.EXACT_MATCH`).
- When the current process's `PlatformTag` differs (e.g., macOS arm64 dev machine, different kernel/CPU,
  or a later `core_build.commit` before #478 fixes the CI container image digest), `compare_verdicts` and
  `compare_trajectories` return `NOT_COMPARABLE` (never falsely claiming reproduction), and the test
  compares `p_success` within `CROSS_PLATFORM_P_TOL = 0.17` (+/- 2 samples out of `n = 12`) to catch
  order-of-magnitude physics regressions while explicitly stating the tolerance and its rationale.
- Legacy-v0 (`15.2% [12.3, 18.6]`, `n = 500`, untagged) is strictly a comparison reference
  (`is_reproduction_check = False`), never a reproduction target; its difference causes explicitly list
  platform/build mismatch alongside initial condition, variable propellant mass, aero drag, integrator/dt,
  and custom shell/schedule differences.
"""

from __future__ import annotations

import pytest
from kinetra_core import (
    TrajectoryComparison,
    check_placement,
    compare_trajectories,
    load_body,
    project_hash,
)
from kinetra_engine.compiler import compile_thrust

from kinetra_judge import (
    Status,
    Verdict,
    VerdictComparison,
    assumptions_hash,
    compare_verdicts,
    goal_hash,
    wilson_ci,
)
from kinetra_judge.asymmetry import VerdictCategory, classify_verdict_asymmetry
from kinetra_judge.rocket_car_fixture import (
    CROSS_PLATFORM_NOT_REPRO_LABEL,
    CROSS_PLATFORM_P_TOL,
    CROSS_PLATFORM_P_TOL_RATIONALE,
    DEFAULT_N_SAMPLES,
    DEFAULT_SEED,
    LEGACY_COMPARISON_ONLY_LABEL,
    LEGACY_ROCKET_CAR_RECORD,
    PROPELLANT_CAP_KG,
    RATED_THRUST_N,
    TARGET_TOTAL_MASS_KG,
    THRUSTER_LAYOUT,
    FixtureComparisonStatus,
    LegacyComparisonReport,
    PinnedRocketCarBaseline,
    RocketCarFixture,
    RocketCarTrajectoryRun,
)


@pytest.fixture(scope="module")
def rocket_car_fixture() -> RocketCarFixture:
    return RocketCarFixture()


@pytest.fixture(scope="module")
def rocket_car_nominal(rocket_car_fixture: RocketCarFixture) -> RocketCarTrajectoryRun:
    return rocket_car_fixture.run_nominal_trajectory()


@pytest.fixture(scope="module")
def rocket_car_verdict(rocket_car_fixture: RocketCarFixture) -> Verdict:
    return rocket_car_fixture.run_verdict()


def test_rocket_car_fixture_project_structure_custom_shell_and_zero_placement_findings(
    rocket_car_fixture: RocketCarFixture,
):
    """DoD 1: legacy 8 kN rocket car re-expressed as canonical Project with original custom shell."""
    project = rocket_car_fixture.build_project()
    pin = rocket_car_fixture.pinned_baseline()

    assert project.world.planet == "earth"
    assert project_hash(project) == pin.definition_hash
    assert check_placement(project) == ()

    parts = {p.id: p for p in project.design.parts}
    assert "rocket-car-shell" in parts
    shell = parts["rocket-car-shell"]
    assert shell.shape is not None and len(shell.shape.components) == 6
    assert "no trademarked geometry" in shell.shape.source.ref

    # 18 nozzles rated at 8000 N each, fed by the 60 kg cold-gas tank
    nozzle_part = parts["cold-gas-nozzle-8kn"]
    rated = next(s for s in nozzle_part.specs if s.name == "rated_thrust")
    flow = next(s for s in nozzle_part.specs if s.name == "propellant_flow")
    assert rated.value == RATED_THRUST_N == 8000.0
    g_earth = load_body("earth").gravity.value
    assert flow.value == pytest.approx(RATED_THRUST_N / (rocket_car_fixture.isp_s * g_earth), rel=1e-12)
    assert len(project.design.actuators) == len(THRUSTER_LAYOUT) == 18
    assert all(a.supply == "tank-1" for a in project.design.actuators)

    # Compiled masses match 1300 kg nominal (dry + 60 kg propellant)
    compiled = compile_thrust(project)
    dry_mass = sum(b.mass for b in compiled.tree.bodies)
    prop_mass = sum(s.supply.remaining for s in compiled.stores)
    assert prop_mass == pytest.approx(PROPELLANT_CAP_KG, rel=1e-9)
    assert dry_mass + prop_mass == pytest.approx(TARGET_TOTAL_MASS_KG, rel=1e-9)
    assert len(compiled.tree.bodies) == 5  # welded shell+tank+18 nozzles + 4 hinged wheels


def test_rocket_car_fixture_fixed_seed_verdict_and_trajectory_determinism(
    rocket_car_fixture: RocketCarFixture,
    rocket_car_nominal: RocketCarTrajectoryRun,
    rocket_car_verdict: Verdict,
):
    """DoD 3 & A0-05 H2/H6: same-process repeat matches bit-for-bit; pinned baseline check respects platform tag."""
    pin = rocket_car_fixture.pinned_baseline()
    assert pin.verdict.platform is not None
    assert pin.nominal_trajectory.platform is not None
    assert pin.seed == DEFAULT_SEED
    assert pin.n_samples == DEFAULT_N_SAMPLES

    # Request identity hashes match pinned baseline
    project = rocket_car_fixture.build_project()
    goal = rocket_car_fixture.build_goal()
    assert rocket_car_verdict.definition_hash == project_hash(project) == pin.definition_hash
    assert rocket_car_verdict.goal_hash == goal_hash(goal) == pin.goal_hash
    assert rocket_car_verdict.assumptions_hash == pin.assumptions_hash
    assert rocket_car_verdict.sampled == ("ground_friction", "shell_mass", "nozzle_rated_thrust")
    assert rocket_car_verdict.not_applied == ()

    # Nominal single run is explicitly marked NOT a verdict (V1) and meets all 4 goal conditions
    assert rocket_car_nominal.is_verdict is False
    assert rocket_car_nominal.goal_result.status is Status.MET

    # Same-process nominal trajectory repeats bit-for-bit (H6)
    nominal_again = rocket_car_fixture.run_nominal_trajectory()
    assert compare_trajectories(rocket_car_nominal.trajectory, nominal_again.trajectory) is TrajectoryComparison.MATCH
    assert nominal_again.trajectory.hash == rocket_car_nominal.trajectory.hash

    # Same-process verdict reproduces bit-for-bit (H6)
    verdict_again = rocket_car_fixture.run_verdict()
    assert compare_verdicts(rocket_car_verdict, verdict_again).status is VerdictComparison.MATCH
    assert verdict_again == rocket_car_verdict

    # Compare against committed Linux x86-64 reference baseline (A0-05 H2/H3/H6):
    # - Exact bit-for-bit equality on identical 8-component PlatformTag
    # - Explicit cross-platform tolerance (`CROSS_PLATFORM_P_TOL = 0.17`, +/- 2/12 samples) on differing PlatformTag
    cmp = rocket_car_fixture.compare_against_pinned(rocket_car_verdict, rocket_car_nominal)
    assert cmp.passed is True, f"regression comparison failed: {cmp.model_dump(mode='json')}"
    if cmp.same_platform:
        assert cmp.status is FixtureComparisonStatus.EXACT_MATCH
        assert cmp.verdict_comparison.status is VerdictComparison.MATCH
        assert cmp.trajectory_comparison is TrajectoryComparison.MATCH
        assert rocket_car_verdict.p_success == pin.verdict.p_success
        assert rocket_car_nominal.trajectory.hash == pin.nominal_trajectory.hash
    else:
        assert cmp.status is FixtureComparisonStatus.CROSS_PLATFORM_WITHIN_TOLERANCE
        assert cmp.verdict_comparison.status is VerdictComparison.NOT_COMPARABLE
        assert cmp.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
        assert "platform" in cmp.verdict_comparison.differs
        assert cmp.differs_platform_components
        assert cmp.p_success_delta is not None and abs(cmp.p_success_delta) <= CROSS_PLATFORM_P_TOL
        assert CROSS_PLATFORM_NOT_REPRO_LABEL in cmp.labels
        assert cmp.tolerance_rationale == CROSS_PLATFORM_P_TOL_RATIONALE


def test_rocket_car_fixture_platform_tag_comparison_branches(
    rocket_car_fixture: RocketCarFixture,
    rocket_car_nominal: RocketCarTrajectoryRun,
    rocket_car_verdict: Verdict,
):
    """Explicitly tests both A0-05 comparison branches (same tag exactness vs cross-tag tolerance)."""
    # 1. Exact same-tag match when baseline shares this process's exact PlatformTag
    local_pin = PinnedRocketCarBaseline(
        fixture_id=rocket_car_fixture.fixture_id,
        definition_hash=rocket_car_verdict.definition_hash,
        goal_hash=rocket_car_verdict.goal_hash,
        assumptions_hash=rocket_car_verdict.assumptions_hash,
        planet=rocket_car_verdict.planet,
        seed=rocket_car_verdict.seed,
        n_samples=rocket_car_verdict.n_samples,
        duration_s=rocket_car_verdict.duration_s,
        timestep_s=rocket_car_verdict.timestep_s,
        reference_platform_note="local same-tag test baseline",
        nominal_trajectory=rocket_car_nominal.trajectory,
        nominal_goal_status=rocket_car_nominal.goal_result.status,
        verdict=rocket_car_verdict,
    )
    exact = rocket_car_fixture.compare_against_pinned(rocket_car_verdict, rocket_car_nominal, baseline=local_pin)
    assert exact.status is FixtureComparisonStatus.EXACT_MATCH
    assert exact.same_platform is True
    assert exact.passed is True

    # 2. Same-tag mismatch is caught strictly even for a 1-sample drift (H2)
    drifted_met = rocket_car_verdict.n_met - 1
    drifted_failed = rocket_car_verdict.n_samples - drifted_met
    lo, hi = wilson_ci(drifted_met, rocket_car_verdict.n_samples)
    drifted_verdict = Verdict.model_validate(
        {
            **rocket_car_verdict.model_dump(mode="json"),
            "n_met": drifted_met,
            "n_failed": drifted_failed,
            "p_success": drifted_met / rocket_car_verdict.n_samples,
            "ci_low": lo,
            "ci_high": hi,
        }
    )
    mismatch = rocket_car_fixture.compare_against_pinned(drifted_verdict, rocket_car_nominal, baseline=local_pin)
    assert mismatch.status is FixtureComparisonStatus.SAME_PLATFORM_MISMATCH
    assert mismatch.same_platform is True
    assert mismatch.verdict_comparison.status is VerdictComparison.MISMATCH
    assert mismatch.passed is False

    # 3. Different PlatformTag (e.g. macOS arm64 dev machine): NOT_COMPARABLE for H2, passes tolerance when within CROSS_PLATFORM_P_TOL
    macos_platform = {
        **rocket_car_verdict.platform.model_dump(mode="json"),
        "os": {"kind": "macos", "kernel_release": "24.6.0"},
        "cpu": {"architecture": "arm64", "model": "Apple M2 Pro"},
    }
    macos_verdict = Verdict.model_validate({**drifted_verdict.model_dump(mode="json"), "platform": macos_platform})
    macos_nom = RocketCarTrajectoryRun.model_validate(
        {
            **rocket_car_nominal.model_dump(mode="json"),
            "trajectory": {
                "hash": "sha256:" + "a" * 64,
                "platform": macos_platform,
            },
        }
    )
    cross_ok = rocket_car_fixture.compare_against_pinned(macos_verdict, macos_nom, baseline=local_pin)
    assert cross_ok.status is FixtureComparisonStatus.CROSS_PLATFORM_WITHIN_TOLERANCE
    assert cross_ok.same_platform is False
    assert cross_ok.verdict_comparison.status is VerdictComparison.NOT_COMPARABLE
    assert cross_ok.trajectory_comparison is TrajectoryComparison.NOT_COMPARABLE
    assert set(cross_ok.differs_platform_components) >= {"os", "cpu"}
    assert cross_ok.passed is True

    # 4. Different PlatformTag with large p_success regression fails tolerance band (H6)
    bad_met = 1
    bad_failed = rocket_car_verdict.n_samples - bad_met
    bad_lo, bad_hi = wilson_ci(bad_met, rocket_car_verdict.n_samples)
    bad_macos_verdict = Verdict.model_validate(
        {
            **macos_verdict.model_dump(mode="json"),
            "n_met": bad_met,
            "n_failed": bad_failed,
            "p_success": bad_met / rocket_car_verdict.n_samples,
            "ci_low": bad_lo,
            "ci_high": bad_hi,
        }
    )
    cross_fail = rocket_car_fixture.compare_against_pinned(bad_macos_verdict, macos_nom, baseline=local_pin)
    assert cross_fail.status is FixtureComparisonStatus.CROSS_PLATFORM_OUT_OF_TOLERANCE
    assert cross_fail.passed is False


def test_rocket_car_fixture_legacy_comparison_and_asymmetry_classification(
    rocket_car_fixture: RocketCarFixture,
    rocket_car_verdict: Verdict,
):
    """DoD 2 & A0-05: numeric difference vs legacy-v0 (15.2% [12.3, 18.6]) with platform/build cause listed."""
    report = rocket_car_fixture.compare_against_legacy(rocket_car_verdict)
    assert isinstance(report, LegacyComparisonReport)
    assert report.is_reproduction_check is False
    assert report.legacy == LEGACY_ROCKET_CAR_RECORD
    assert report.legacy.platform is None
    assert report.legacy.p_success == pytest.approx(0.152)
    assert report.legacy.ci_low == pytest.approx(0.12319239267380164)
    assert report.legacy.ci_high == pytest.approx(0.18611414828743875)
    assert report.legacy.n_samples == 500

    assert report.new_p_success == rocket_car_verdict.p_success
    assert report.p_success_diff == pytest.approx(rocket_car_verdict.p_success - 0.152)
    assert report.p_success_diff_pp == pytest.approx((rocket_car_verdict.p_success - 0.152) * 100.0)
    assert report.new_platform == rocket_car_verdict.platform
    assert LEGACY_COMPARISON_ONLY_LABEL in report.labels

    # Platform/build difference MUST be listed explicitly as a cause candidate (A0-05 DoD)
    assert any("플랫폼" in c and "빌드" in c for c in report.causes)
    assert any("초기 조건" in c for c in report.causes)
    assert any("추진제 질량" in c for c in report.causes)
    assert any("항력" in c for c in report.causes)

    # J-01d asymmetric verdict classification reports FEASIBLE_FOUND (L2 constructive witness)
    asym = classify_verdict_asymmetry(verdict=rocket_car_verdict)
    assert asym.category is VerdictCategory.FEASIBLE_FOUND
    assert asym.is_verdict is True
    assert asym.proves_feasibility_in_model is True
    assert asym.proves_impossibility is False

    # JSON round-trip of baseline and legacy comparison report
    pin = rocket_car_fixture.pinned_baseline()
    assert PinnedRocketCarBaseline.model_validate(pin.model_dump(mode="json")) == pin
    assert LegacyComparisonReport.model_validate(report.model_dump(mode="json")) == report
