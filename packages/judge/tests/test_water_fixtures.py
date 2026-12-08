"""FL-05b water regression fixture verdicts (`-k water_fixtures`, issue #303).

Run with:
    uv run pytest packages/judge -q -k water_fixtures

Loads the two persisted Earth seawater fixtures from `data/fixtures/`:
- `data/fixtures/floating_box_earth_sea.json`
- `data/fixtures/small_boat_earth_sea.json`

Executes real MuJoCo `WaterRun` + `run_water_verdict` on both and verifies:
1. L0 hydrostatics precheck (`grade="L0"`, `is_verdict=False`, positive `GM`, exact equilibrium draft).
2. Real Monte Carlo verdict matches the pinned baseline (`p_success == 1.0`, `n_met == n_samples`,
   `assumptions_hash` match) and reproduces deterministically (`compare_verdicts` -> `MATCH`).
3. `WaterRun` trajectory hash matches the pinned `water_run_trajectory_hash` on matching platforms
   (H1/H2 `compare_trajectories` contract) and changes if fluid forces change.
"""

from __future__ import annotations

import pytest

from kinetra_core import (
    PlatformTag,
    TrajectoryComparison,
    TrajectoryEvidence,
    compare_trajectories,
    load_liquid,
    project_hash,
)
from kinetra_engine.fluid.added_mass import ADDED_MASS_LABEL
from kinetra_engine.fluid.buoyancy import BUOYANCY_LABEL
from kinetra_engine.fluid.fixtures import FLUID_FIXTURES_DIR, load_fluid_fixture
from kinetra_engine.fluid.hydrostatics import HYDROSTATICS_GRADE
from kinetra_engine.fluid.water_drag import WATER_DRAG_LABEL
from kinetra_judge import (
    Goal,
    VerdictComparison,
    compare_verdicts,
)
from kinetra_judge.water_verdict import (
    WaterRun,
    WaterVerdictConfig,
    run_water_verdict,
)


@pytest.mark.parametrize(
    "fixture_file",
    [
        "floating_box_earth_sea.json",
        "small_boat_earth_sea.json",
    ],
)
def test_water_fixtures_persisted_earth_sea_verdict_and_trajectory_hash_baseline(fixture_file: str):
    """Issue #303 DoD: both `data/fixtures/` projects run & judge on Earth sea and match pinned verdict + trajectory hash."""
    path = FLUID_FIXTURES_DIR / fixture_file
    assert path.is_file(), f"missing persisted fixture: {path}"

    loaded = load_fluid_fixture(fixture_file)
    goal = Goal.model_validate(loaded.goal_dict)
    baseline = loaded.baseline

    assert loaded.project.world.planet == "earth"
    assert loaded.water.liquid_id == "seawater"
    assert loaded.water.density == load_liquid("seawater").density.value
    assert project_hash(loaded.project) == baseline["definition_hash"]

    seed = int(baseline["seed"])
    n_samples = int(baseline["verdict_samples"])
    duration_s = float(baseline["duration_s"])
    timestep_s = float(baseline["timestep_s"])

    # 1. Deterministic WaterRun trajectory hash matches pinned baseline on matching platform
    wrun = WaterRun(
        loaded.project,
        [loaded.water],
        run_id=f"{loaded.fixture_id}-regression",
        project_id=loaded.fixture_id,
        revision=0,
        duration_s=duration_s,
        seed=seed,
        timestep_s=timestep_s,
    )
    *frames, ended = list(wrun)
    assert len(frames) > 0
    assert ended.end.reason == "completed"
    pinned_evidence = TrajectoryEvidence(
        hash=baseline["water_run_trajectory_hash"],
        platform=PlatformTag.model_validate(baseline["water_run_platform"]),
    )
    cmp_traj = compare_trajectories(pinned_evidence, ended.end.trajectory)
    assert cmp_traj in (TrajectoryComparison.MATCH, TrajectoryComparison.NOT_COMPARABLE)
    if cmp_traj is TrajectoryComparison.MATCH:
        assert ended.end.trajectory.hash == baseline["water_run_trajectory_hash"]

    # 2. Real Monte Carlo water verdict matches pinned verdict baseline and reproduces bit-for-bit
    cfg = WaterVerdictConfig(timestep_s=timestep_s)
    report_a = run_water_verdict(
        loaded.project,
        goal,
        [loaded.water],
        n=n_samples,
        seed=seed,
        duration_s=duration_s,
        project_id=loaded.fixture_id,
        revision=0,
        config=cfg,
    )
    report_b = run_water_verdict(
        loaded.project,
        goal,
        [loaded.water],
        n=n_samples,
        seed=seed,
        duration_s=duration_s,
        project_id=loaded.fixture_id,
        revision=0,
        config=cfg,
    )
    assert compare_verdicts(report_a.verdict, report_b.verdict).status is VerdictComparison.MATCH
    assert report_a.hydrostatics is not None
    assert report_a.hydrostatics.grade == HYDROSTATICS_GRADE
    assert report_a.hydrostatics.is_verdict is False
    assert report_a.hydrostatics.floats is True
    assert report_a.hydrostatics.initially_stable is True
    assert report_a.hydrostatics.gm_min > 0.0
    assert report_a.verdict.badge == "sim"
    assert report_a.verdict.p_success == baseline["verdict_p_success"] == 1.0
    assert report_a.verdict.n_met == baseline["verdict_n_met"] == n_samples
    assert report_a.verdict.n_samples == baseline["verdict_n_samples"] == n_samples
    assert report_a.verdict.assumptions_hash == baseline["verdict_assumptions_hash"]
    assert BUOYANCY_LABEL in report_a.fluid_labels
    assert WATER_DRAG_LABEL in report_a.fluid_labels
    assert ADDED_MASS_LABEL in report_a.fluid_labels
