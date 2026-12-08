"""L-03 starter projects 3 x 3 engine compile, deterministic preview run, and hydrostatics verification (#186).

Verifies the issue #186 validation command (`uv run pytest packages/engine -q -k starters`):
- Every starter (`four-wheel-car`, `rocket-car`, `floating-boat`) compiles cleanly via `compile_project`
  on every planet (`earth`, `mars`, `moon`) — all 3 x 3 = 9 combinations.
- Every 3 x 3 combination runs cleanly via `PreviewRun` (`RunCompleted`, finite poses, exact replay
  `definition_hash` matching `bundle.replay.planet_project_hashes[planet]`).
- Repeated runs on the same platform produce identical bit-for-bit trajectory hashes (`TrajectoryComparison.MATCH`).
- Planet gravity from `data/bodies` is genuinely applied (MuJoCo `model.opt.gravity[2] == -load_body(planet).gravity.value`).
- `floating-boat` passes L0 hydrostatics on Earth seawater (`floats=True`, `initially_stable=True`, `GM > 0`).
"""

from __future__ import annotations

import math

import mujoco
import pytest

from kinetra_core import (
    BODY_IDS,
    TrajectoryComparison,
    compare_trajectories,
    load_body,
    load_liquid,
)
from kinetra_core.starters import STARTER_IDS, load_starter, load_starter_project
from kinetra_engine.compiler import build_body_tree
from kinetra_engine.fluid.buoyancy import WaterColumn
from kinetra_engine.fluid.hydrostatics import hydrostatics
from kinetra_engine.run.preview import PreviewRun, compile_project


@pytest.mark.parametrize("starter_id", STARTER_IDS)
@pytest.mark.parametrize("planet", BODY_IDS)
def test_starters_compile_all_3x3_combinations_with_body_gravity(starter_id: str, planet: str):
    project = load_starter_project(starter_id, planet=planet)
    compiled = compile_project(project)

    assert {i.instance for i in compiled.tree.instances} == {i.id for i in project.design.instances}
    expected_g = load_body(planet).gravity.value
    assert float(compiled.model.opt.gravity[2]) == pytest.approx(-expected_g, rel=1e-12, abs=1e-12)
    assert compiled.model.nbody >= 2

    data = mujoco.MjData(compiled.model)
    mujoco.mj_kinematics(compiled.model, data)
    assert all(math.isfinite(float(v)) for v in data.qpos)


@pytest.mark.parametrize("starter_id", STARTER_IDS)
@pytest.mark.parametrize("planet", BODY_IDS)
def test_starters_run_deterministically_across_all_3x3_combinations(starter_id: str, planet: str):
    bundle = load_starter(starter_id)
    project = load_starter_project(starter_id, planet=planet)

    def _run_once(run_id: str):
        run = PreviewRun(
            project,
            run_id=run_id,
            project_id=starter_id,
            revision=1,
            duration_s=0.1,
            seed=bundle.replay.default_seed,
            timestep_s=bundle.replay.default_timestep_s,
        )
        events = list(run)
        return run.started, events

    started_a, events_a = _run_once(f"l03-a-{starter_id}-{planet}")
    started_b, events_b = _run_once(f"l03-b-{starter_id}-{planet}")

    assert started_a.definition_hash == bundle.replay.planet_project_hashes[planet]
    assert started_b.definition_hash == bundle.replay.planet_project_hashes[planet]

    end_a = events_a[-1].end
    end_b = events_b[-1].end
    assert end_a.reason == "completed"
    assert end_b.reason == "completed"
    assert compare_trajectories(end_a.trajectory, end_b.trajectory) is TrajectoryComparison.MATCH


def test_starters_four_wheel_car_drives_forward_and_planet_gravity_changes_trajectory():
    hashes = {}
    displacements = {}
    for planet in BODY_IDS:
        project = load_starter_project("four-wheel-car", planet=planet)
        run = PreviewRun(
            project,
            run_id=f"drive-{planet}",
            project_id="four-wheel-car",
            revision=1,
            duration_s=0.4,
            seed=0,
        )
        events = list(run)
        assert events[-1].end.reason == "completed"
        p0 = events[0].poses[0].position
        pe = events[-2].poses[0].position
        displacements[planet] = pe.x - p0.x
        hashes[planet] = events[-1].end.trajectory.hash

    assert all(dx > 0.0 for dx in displacements.values()), displacements
    assert len(set(hashes.values())) == 3


def test_starters_floating_boat_floats_stably_in_earth_seawater_hydrostatics():
    boat = load_starter_project("floating-boat", planet="earth")
    tree = build_body_tree(boat)
    seawater = load_liquid("seawater")
    water = WaterColumn(
        id="starter-earth-sea",
        liquid_id="seawater",
        density=seawater.density.value,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=40.0,
        width=20.0,
        surface_elevation=1.0,
        depth=1.0,
    )
    check = hydrostatics(tree, water=water)
    assert check.is_verdict is False
    assert check.floats is True
    assert check.initially_stable is True
    assert check.gm_min > 0.0
    assert check.equilibrium_draft == pytest.approx(0.18, rel=1e-3)
