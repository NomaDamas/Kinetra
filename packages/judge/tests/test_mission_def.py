"""M-01 (#239): MissionDef schema, budget checker, constraint validation, and deterministic mission evaluator.

`uv run pytest packages/judge/tests/test_mission_def.py -q`

Covers:
1. `MissionDef` schema validation, JSON round-trip, canonical `mission_hash`, planet/liquid availability
   checks against `data/bodies` and `data/liquids` (zero hardcoded gravity or liquid density literals).
2. `check_mission_constraints`: planet, start conditions (`spawn_box`, `required_instances`,
   `required_roles`, `forbidden_roles`), terrain prop constraints, water constraints (natural vs
   non-natural surface liquid on Earth/Mars/Moon), and `Goal` instance reference checks.
3. `check_mission_budget`: deterministic part count, unique parts, dry mass, wet mass (with tank
   propellant), battery energy, motor peak shaft power, actuator count, and V5 cited-only cost quotes
   (unpriced and non-cited quotes yield `undetermined`, never `$0.00`).
4. V1 Monte Carlo `VerdictRequirement` enforcement: rejects `n < 2` (1-run preview is never a verdict),
   checks `p_success` vs conservative `ci_low` thresholds, detects planet/project/goal/duration mismatches,
   handles undetermined samples and unapplied random assumptions honestly.
5. Deterministic `score_mission_verdict` and end-to-end `evaluate_mission`: both fast injected `run_sample`
   determinism checks (including permuted project order invariance) AND real MuJoCo engine execution via
   `run_verdict` on a sliding-block ramp mission.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

import numpy as np
import pytest
from kinetra_core import (
    Badge,
    Frame,
    PartRole,
    Project,
    RunEnded,
    RunKind,
    RunStarted,
    Source,
    canonical_order,
    project_hash,
    load_body,
    load_liquid,
)
from kinetra_engine.parts import library_parts
from kinetra_engine.run import end_tick
from pydantic import ValidationError

from kinetra_judge.goal import Box, Goal, Point
from kinetra_judge.mc import Verdict, goal_hash, sample_assumptions, wilson_ci
from kinetra_judge.mission import (
    DEFAULT_MISSION_SAMPLES,
    MIN_VERDICT_SAMPLES,
    MISSION_BUDGET_LABEL,
    MISSION_COST_HONESTY_LABEL,
    MISSION_PLATFORM_LABEL,
    MISSION_V1_LABEL,
    CheckOutcome,
    MissionBudget,
    MissionCostQuote,
    MissionDef,
    MissionEvaluation,
    MissionOutcome,
    ScoringFormula,
    StartCondition,
    TerrainConstraint,
    VerdictCriterion,
    VerdictRequirement,
    WaterConstraint,
    check_mission_budget,
    check_mission_constraints,
    evaluate_mission,
    mission_hash,
    score_mission_verdict,
    verify_mission_verdict,
)

SRC = {"ref": "M-01 test fixture: value chosen by the test", "locator": "test_mission_def.py"}
CITE_SRC = Source(
    ref="M-01 test vendor catalog fixture (accessed 2026-12-08)",
    locator="catalog.csv:row-1",
    url="https://example.invalid/catalog/row-1",
)
THETA = math.radians(30.0)
SIDE, THICK, LENGTH = 0.1, 0.02, 3.0
DOWNHILL = 0.02
DURATION_S = 1.0
DT = 0.01

PLATFORM = {
    "os": {"kind": "linux", "kernel_release": "6.8.0"},
    "cpu": {"architecture": "x86_64", "model": "test-cpu"},
    "image_digest": None,
    "engine": {
        "name": "analytic-fixture",
        "version": "0",
        "distribution": "custom_build",
        "compiler": "none",
        "build_flags": "",
    },
    "runtime": {"python": "3.12", "numpy": "2"},
    "core_build": {"commit": "a" * 40},
    "compute": {"integrator": "fixture", "timestep_s": DT, "substeps_per_tick": 1, "solver": {}},
    "threads": {"physics": 1, "solver": 1},
}


def q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _block_material(mat_id: str = "grip", density: float = 500.0) -> dict:
    return {
        "id": mat_id,
        "name": f"Material {mat_id}",
        "density": q(density, "kg/m^3"),
        "yield_strength": q(1.0e8, "Pa"),
        "elastic_modulus": q(1.0e9, "Pa"),
        "friction": q(1.0, "1"),
    }


def _plate_part(part_id: str = "plate", sx: float = SIDE, sy: float = SIDE, sz: float = THICK) -> dict:
    return {
        "id": part_id,
        "name": part_id,
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "c",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": ax(sx), "size_y": ax(sy), "size_z": ax(sz)},
                    "position": {"x": ax(0.0), "y": ax(0.0), "z": ax(0.0)},
                }
            ],
        },
    }


def block_on_ramp(
    *,
    planet: str = "earth",
    density: float = 500.0,
    include_ramp: bool = True,
    incline: float = THETA,
    extra_step: bool = False,
    reverse_order: bool = False,
    two_blocks: bool = False,
) -> Project:
    material = _block_material("grip", density=density)
    part = _plate_part("plate")
    centre = np.array([0.0, 0.0, LENGTH / 2 * math.tan(incline)]) + np.array(
        [-math.sin(incline), 0.0, math.cos(incline)]
    ) * THICK / 2
    tilt = {"x": 0.0, "y": math.sin(-incline / 2), "z": 0.0, "w": math.cos(-incline / 2)}
    inst1 = {
        "id": "block1",
        "part": "plate",
        "material": "grip",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": dict(zip("xyz", map(float, centre), strict=True)),
            "orientation": tilt,
        },
    }
    instances = [inst1]
    if two_blocks:
        inst2 = {
            "id": "block2",
            "part": "plate",
            "material": "grip",
            "pose": {
                "badge": "declared",
                "source": SRC,
                "position": {"x": float(centre[0]), "y": 0.3, "z": float(centre[2])},
                "orientation": tilt,
            },
        }
        instances.append(inst2)
    if reverse_order:
        instances = list(reversed(instances))

    props = []
    if include_ramp:
        props.append(
            {
                "id": "ramp1",
                "kind": "ramp",
                "material": None,
                "placement": {"badge": "declared", "source": SRC, "x": 0.0, "y": 0.0, "yaw": 0.0},
                "length": q(LENGTH, "m"),
                "width": q(1.0, "m"),
                "incline": q(incline, "rad"),
            }
        )
    if extra_step:
        props.append(
            {
                "id": "step1",
                "kind": "step",
                "material": "grip",
                "placement": {"badge": "declared", "source": SRC, "x": 2.0, "y": 0.0, "yaw": 0.0},
                "length": q(0.5, "m"),
                "width": q(0.5, "m"),
                "height": q(0.4, "m"),
            }
        )

    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": instances, "joints": []},
            "world": {"planet": planet, "terrain_props": props},
            "assumptions": {"assumptions": []},
        }
    )


def slid_goal(project: Project) -> Goal:
    block = next(i for i in project.design.instances if i.id == "block1")
    x0 = block.pose.position.x
    return Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "slid",
                    "instance": "block1",
                    "region": {
                        "min": {"x": -10.0, "y": -10.0, "z": -10.0},
                        "max": {"x": x0 - DOWNHILL, "y": 10.0, "z": 10.0},
                    },
                }
            ]
        }
    )


def motor_battery_tank_project() -> Project:
    """Project with a real library motor, battery, and propellant tank to test energy/power/wet-mass budgets."""
    lib = library_parts()
    motor_part = next(p for p in lib if p.role is PartRole.MOTOR)
    battery_part = next(p for p in lib if p.role is PartRole.BATTERY)
    tank_part = next(p for p in lib if p.role is PartRole.TANK)
    wheel_part = next(p for p in lib if p.role is PartRole.WHEEL)

    mat = _block_material("frame_mat", density=1200.0)
    # Build a small valid assembly: motor + wheel (hinge) + battery (fixed) + tank (fixed)
    motor_shaft = next(s for s in motor_part.snap_points if s.kind in ("shaft", "motor_shaft") or "shaft" in s.id)
    wheel_hub = next(s for s in wheel_part.snap_points if "hub" in s.id or "mount" in s.id or True)

    def pose_dict(x: float, y: float, z: float) -> dict:
        return {
            "badge": "declared",
            "source": SRC,
            "position": {"x": x, "y": y, "z": z},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        }

    # Align wheel_hub with motor_shaft in world coordinates
    ms_pos = (
        motor_shaft.position.x.offset,
        motor_shaft.position.y.offset,
        motor_shaft.position.z.offset,
    )
    wh_pos = (
        wheel_hub.position.x.offset,
        wheel_hub.position.y.offset,
        wheel_hub.position.z.offset,
    )
    motor_origin = (0.0, 0.0, 0.5)
    wheel_origin = (
        motor_origin[0] + ms_pos[0] - wh_pos[0],
        motor_origin[1] + ms_pos[1] - wh_pos[1],
        motor_origin[2] + ms_pos[2] - wh_pos[2],
    )

    motor_mount = next(s for s in motor_part.snap_points if s.id != motor_shaft.id)
    batt_snap = battery_part.snap_points[0]
    batt_origin = (
        motor_origin[0] + motor_mount.position.x.offset - batt_snap.position.x.offset,
        motor_origin[1] + motor_mount.position.y.offset - batt_snap.position.y.offset,
        motor_origin[2] + motor_mount.position.z.offset - batt_snap.position.z.offset,
    )

    tank_origin = (0.5, 0.0, 0.5)

    return Project.model_validate(
        {
            "design": {
                "materials": [mat],
                "parts": [
                    motor_part.model_dump(mode="json"),
                    wheel_part.model_dump(mode="json"),
                    battery_part.model_dump(mode="json"),
                    tank_part.model_dump(mode="json"),
                ],
                "instances": [
                    {"id": "m1", "part": motor_part.id, "material": "frame_mat", "pose": pose_dict(*motor_origin)},
                    {"id": "w1", "part": wheel_part.id, "material": "frame_mat", "pose": pose_dict(*wheel_origin)},
                    {"id": "b1", "part": battery_part.id, "material": "frame_mat", "pose": pose_dict(*batt_origin)},
                    {"id": "t1", "part": tank_part.id, "material": "frame_mat", "pose": pose_dict(*tank_origin)},
                ],
                "joints": [
                    {
                        "id": "j_drive",
                        "kind": "hinge",
                        "a": {"instance": "m1", "snap_point": motor_shaft.id},
                        "b": {"instance": "w1", "snap_point": wheel_hub.id},
                    },
                    {
                        "id": "j_batt",
                        "kind": "fixed",
                        "a": {"instance": "m1", "snap_point": motor_mount.id},
                        "b": {"instance": "b1", "snap_point": batt_snap.id},
                    },
                ],
                "actuators": [
                    {"id": "act_m1", "kind": "motor", "instance": "m1", "joint": "j_drive", "supply": "b1"},
                ],
            },
            "world": {"planet": "earth", "terrain_props": []},
            "assumptions": {"assumptions": []},
        }
    )


def make_stream(
    project: Project,
    *,
    run_id: str,
    reached: bool,
    reason: str = "completed",
    duration_s: float = DURATION_S,
) -> tuple[RunStarted, list[Frame], RunEnded]:
    """Fast deterministic synthetic stream matching `project` for testing `evaluate_mission`."""
    canon = canonical_order(project)
    def_hash = project_hash(canon)
    last = end_tick(duration_s, DT)
    block = next(i for i in canon.design.instances if i.id == "block1")
    x0 = block.pose.position.x
    z0 = block.pose.position.z
    target_x = x0 - 0.1 if reached else x0

    started = RunStarted.model_validate(
        {
            "type": "run_started",
            "run_id": run_id,
            "kind": RunKind.VERDICT_SAMPLE.value,
            "badge": "sim",
            "project_id": "mission-test",
            "revision": 0,
            "definition_hash": def_hash,
            "planet": canon.world.planet,
            "seed": 0,
            "timestep_s": DT,
            "frame_every_ticks": 1,
            "bodies": [{"id": i.id, "instances": [i.id]} for i in canon.design.instances],
            "platform": PLATFORM,
        }
    )
    q_id = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
    frames = [
        Frame.model_validate(
            {
                "type": "frame",
                "run_id": run_id,
                "tick": t,
                "sim_time_s": t * DT,
                "poses": [
                    {
                        "body": i.id,
                        "position": {
                            "x": target_x if (i.id == "block1" and t == last) else i.pose.position.x,
                            "y": i.pose.position.y,
                            "z": z0 if i.id == "block1" else i.pose.position.z,
                        },
                        "orientation": q_id,
                    }
                    for i in canon.design.instances
                ],
                "events": [],
            }
        )
        for t in range(0, last + 1)
    ]
    end_dict: dict = {"reason": reason}
    if reason != "failed":
        end_dict["trajectory"] = {"hash": "sha256:" + "1" * 64, "platform": PLATFORM}
    ended = RunEnded.model_validate(
        {"type": "run_ended", "run_id": run_id, "last_tick": last, "end": end_dict}
    )
    return started, frames, ended


def base_mission(project: Project, **overrides) -> MissionDef:
    defaults = dict(
        id="earth-ramp-slide",
        title="Earth Ramp Slide",
        description="Slide the test block downhill on an Earth ramp.",
        planet=project.world.planet,
        start=StartCondition(
            required_instances=("block1",),
            spawn_box=Box(min=Point(x=-2.0, y=-2.0, z=0.0), max=Point(x=2.0, y=2.0, z=3.0)),
        ),
        terrain=TerrainConstraint(required_prop_ids=("ramp1",), allowed_kinds=("ramp",), max_props=1),
        water=WaterConstraint(mode="forbidden"),
        budget=MissionBudget(max_parts=2, max_mass_kg=1.0),
        goal=slid_goal(project),
        verdict=VerdictRequirement(
            duration_s=DURATION_S,
            min_samples=4,
            min_p_success=0.5,
            criterion=VerdictCriterion.P_SUCCESS,
        ),
        scoring=ScoringFormula(
            base_points=100.0,
            mass_bonus_weight=20.0,
            part_count_bonus_weight=10.0,
        ),
    )
    defaults.update(overrides)
    return MissionDef(**defaults)


# --- 1. MissionDef schema, validation, hashing -------------------------------------------------------------


def test_mission_def_roundtrip_and_canonical_hash():
    proj = block_on_ramp()
    m1 = base_mission(proj)
    dumped = m1.model_dump(mode="json")
    m2 = MissionDef.model_validate(dumped)
    assert m2 == m1
    assert mission_hash(m1) == mission_hash(m2)
    assert mission_hash(m1).startswith("sha256:")

    # Changing a field changes the hash
    m3 = base_mission(proj, title="Different Title")
    assert mission_hash(m3) != mission_hash(m1)


def test_mission_def_rejects_unknown_planet_and_bad_v1_verdict_requirement():
    proj = block_on_ramp()
    with pytest.raises(ValidationError, match="unknown"):
        base_mission(proj, planet="venus")

    # V1: min_samples < 2 is strictly forbidden (1-run preview is never a verdict)
    with pytest.raises(ValidationError):
        VerdictRequirement(duration_s=1.0, min_samples=1)
    assert MIN_VERDICT_SAMPLES == 2
    assert DEFAULT_MISSION_SAMPLES >= 10

    # Extra fields forbidden
    d = base_mission(proj).model_dump(mode="json")
    d["unexpected_field"] = 42
    with pytest.raises(ValidationError):
        MissionDef.model_validate(d)


def test_mission_def_validates_natural_surface_liquid_from_bodies_data():
    proj_earth = block_on_ramp(planet="earth")
    proj_mars = block_on_ramp(planet="mars")
    proj_moon = block_on_ramp(planet="moon")

    # Earth has freshwater & seawater naturally
    m_earth = base_mission(
        proj_earth,
        water=WaterConstraint(mode="required", allowed_liquids=("freshwater", "seawater"), min_depth_m=0.5),
    )
    assert m_earth.water.mode == "required"

    # Mars and Moon have no natural surface liquid water -> rejected unless explicitly opting in
    for planet_proj in (proj_mars, proj_moon):
        with pytest.raises(ValidationError, match="no natural surface liquid"):
            base_mission(
                planet_proj,
                water=WaterConstraint(mode="required", allowed_liquids=("freshwater",)),
            )
        # Explicit opt-in succeeds
        m_artificial = base_mission(
            planet_proj,
            water=WaterConstraint(
                mode="required",
                allowed_liquids=("freshwater",),
                allow_non_natural_surface_liquid=True,
            ),
        )
        assert m_artificial.water.allow_non_natural_surface_liquid is True

    # Unknown liquid ID rejected
    with pytest.raises(ValidationError, match="unknown liquid"):
        WaterConstraint(mode="required", allowed_liquids=("mercury",))

    # Forbidden water cannot specify allowed_liquids or depth
    with pytest.raises(ValidationError, match="forbidden"):
        WaterConstraint(mode="forbidden", allowed_liquids=("freshwater",))


def test_mission_budget_and_start_condition_invariants():
    with pytest.raises(ValidationError, match="max_unique_parts"):
        MissionBudget(max_parts=2, max_unique_parts=3)
    with pytest.raises(ValidationError, match="max_wet_mass_kg"):
        MissionBudget(max_mass_kg=5.0, max_wet_mass_kg=4.0)
    with pytest.raises(ValidationError, match="both required and forbidden"):
        StartCondition(required_roles=(PartRole.MOTOR,), forbidden_roles=(PartRole.MOTOR,))
    with pytest.raises(ValidationError, match="max_props"):
        TerrainConstraint(required_prop_ids=("r1", "r2"), max_props=1)


# --- 2. Environment, start, terrain, water constraints -----------------------------------------------------


@dataclass(frozen=True)
class _FakeWaterBody:
    id: str
    liquid_id: str
    depth: float
    surface_elevation: float


def test_constraints_pass_and_detect_planet_start_terrain_goal_violations():
    proj = block_on_ramp()
    m = base_mission(proj)
    report = check_mission_constraints(m, proj)
    assert report.passed and report.status is CheckOutcome.PASS

    # Wrong planet
    mars_proj = block_on_ramp(planet="mars")
    r_planet = check_mission_constraints(m, mars_proj)
    assert not r_planet.passed
    assert any(c.name == "planet" and c.status is CheckOutcome.FAIL for c in r_planet.checks)

    # Missing terrain prop & extra disallowed prop kind
    proj_step = block_on_ramp(include_ramp=False, extra_step=True)
    r_terrain = check_mission_constraints(m, proj_step)
    assert not r_terrain.passed
    by_name = {c.name: c for c in r_terrain.checks}
    assert by_name["terrain.required_props"].status is CheckOutcome.FAIL
    assert by_name["terrain.allowed_kinds"].status is CheckOutcome.FAIL

    # Steep ramp exceeds max_ramp_incline_rad
    m_gentle = base_mission(
        proj,
        terrain=TerrainConstraint(max_ramp_incline_rad=math.radians(15.0)),
    )
    r_steep = check_mission_constraints(m_gentle, proj)
    assert not r_steep.passed
    assert any(c.name == "terrain.max_ramp_incline_rad" and c.status is CheckOutcome.FAIL for c in r_steep.checks)

    # Out of spawn_box
    m_tight_spawn = base_mission(
        proj,
        start=StartCondition(spawn_box=Box(min=Point(x=5.0, y=5.0, z=5.0), max=Point(x=6.0, y=6.0, z=6.0))),
    )
    r_spawn = check_mission_constraints(m_tight_spawn, proj)
    assert not r_spawn.passed
    assert any(c.name == "start.spawn_box" and c.status is CheckOutcome.FAIL for c in r_spawn.checks)

    # Missing goal instance
    bad_goal = Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "ghost",
                    "instance": "nonexistent_part",
                    "region": {"min": {"x": 0, "y": 0, "z": 0}, "max": {"x": 1, "y": 1, "z": 1}},
                }
            ]
        }
    )
    m_bad_goal = base_mission(proj, goal=bad_goal)
    r_goal = check_mission_constraints(m_bad_goal, proj)
    assert not r_goal.passed
    assert any(c.name == "goal.instances" and c.status is CheckOutcome.FAIL for c in r_goal.checks)


def test_constraints_water_checking_natural_and_artificial():
    earth_proj = block_on_ramp(planet="earth")
    # Forbidden water fails if water body supplied
    m_dry = base_mission(earth_proj, water=WaterConstraint(mode="forbidden"))
    wb = _FakeWaterBody(id="pool1", liquid_id="freshwater", depth=1.5, surface_elevation=0.0)
    assert not check_mission_constraints(m_dry, earth_proj, water_bodies=[wb]).passed

    # Required water passes with valid freshwater body of sufficient depth
    m_wet = base_mission(
        earth_proj,
        water=WaterConstraint(
            mode="required",
            allowed_liquids=("freshwater",),
            min_depth_m=1.0,
            max_depth_m=3.0,
            surface_elevation_m=0.0,
        ),
    )
    assert not check_mission_constraints(m_wet, earth_proj, water_bodies=[]).passed
    assert check_mission_constraints(m_wet, earth_proj, water_bodies=[wb]).passed

    # Wrong liquid (seawater when only freshwater allowed) fails
    wb_sea = _FakeWaterBody(id="sea1", liquid_id="seawater", depth=1.5, surface_elevation=0.0)
    assert not check_mission_constraints(m_wet, earth_proj, water_bodies=[wb_sea]).passed
    # Reference liquid density is readable from data/liquids (never hardcoded)
    assert load_liquid("seawater").density.value > load_liquid("freshwater").density.value

    # Mars artificial water emits honest disclosure label when explicitly allowed
    mars_proj = block_on_ramp(planet="mars")
    m_mars_pool = base_mission(
        mars_proj,
        water=WaterConstraint(
            mode="required",
            allowed_liquids=("freshwater",),
            allow_non_natural_surface_liquid=True,
        ),
    )
    r_mars = check_mission_constraints(m_mars_pool, mars_proj, water_bodies=[wb])
    assert r_mars.passed
    assert any("mars" in lbl and "freshwater" in lbl for lbl in r_mars.labels)


# --- 3. Budget checker (parts, mass, wet mass, energy, power, V5 cited cost) -------------------------------


def test_budget_checker_parts_mass_and_v5_cited_cost_honesty():
    # Plate volume = 0.1 * 0.1 * 0.02 = 0.0002 m^3; density 500 kg/m^3 -> 0.1 kg per plate
    proj = block_on_ramp(density=500.0, two_blocks=True)
    m = base_mission(
        proj,
        budget=MissionBudget(max_parts=2, max_unique_parts=1, max_mass_kg=0.25, max_cost_usd=50.0),
    )

    # Without cost quotes, max_cost_usd MUST be UNDETERMINED (never $0.00!)
    r_unpriced = check_mission_budget(m, proj)
    assert r_unpriced.status is CheckOutcome.UNDETERMINED
    assert r_unpriced.cited_cost_usd is None
    assert r_unpriced.unpriced_instances == ("block1", "block2")
    assert r_unpriced.dry_mass_kg == pytest.approx(0.2, rel=1e-9)
    assert MISSION_BUDGET_LABEL in r_unpriced.labels
    assert MISSION_COST_HONESTY_LABEL in r_unpriced.labels

    # Estimate quote MUST NOT satisfy cited cost budget
    est_quote = MissionCostQuote(
        part_id="plate",
        unit_cost_usd=10.0,
        badge=Badge.ESTIMATE,
        source=Source(ref="rough guess", locator="test"),
    )
    r_est = check_mission_budget(m, proj, cost_quotes=[est_quote])
    assert r_est.status is CheckOutcome.UNDETERMINED
    assert r_est.cited_cost_usd is None
    assert r_est.non_cited_quoted_parts == ("plate",)

    # Cited quote satisfies budget (2 * 20 = 40 <= 50)
    cite_quote = MissionCostQuote(part_id="plate", unit_cost_usd=20.0, badge=Badge.CITE, source=CITE_SRC)
    r_cited = check_mission_budget(m, proj, cost_quotes=[cite_quote])
    assert r_cited.passed
    assert r_cited.cited_cost_usd == pytest.approx(40.0)
    assert r_cited.unpriced_instances == ()

    # Over-budget cited quote fails (2 * 30 = 60 > 50)
    expensive = MissionCostQuote(part_id="plate", unit_cost_usd=30.0, badge=Badge.CITE, source=CITE_SRC)
    r_over = check_mission_budget(m, proj, cost_quotes=[expensive])
    assert r_over.status is CheckOutcome.FAIL
    by_metric = {item.metric: item for item in r_over.items}
    assert by_metric["cost_usd"].status is CheckOutcome.FAIL
    assert by_metric["cost_usd"].margin == pytest.approx(-10.0)

    # Cited quote without url or locator is rejected by V5 validator
    with pytest.raises(ValidationError, match="source.url or source.locator"):
        MissionCostQuote(
            part_id="plate",
            unit_cost_usd=10.0,
            badge=Badge.CITE,
            source=Source(ref="missing locator"),
        )


def test_budget_checker_energy_power_and_wet_mass_on_library_assembly():
    proj = motor_battery_tank_project()
    goal = Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "r1",
                    "instance": "m1",
                    "region": {"min": {"x": -1, "y": -1, "z": -1}, "max": {"x": 1, "y": 1, "z": 1}},
                }
            ]
        }
    )
    m_loose = MissionDef(
        id="power-check",
        title="Power & Energy Check",
        planet="earth",
        start=StartCondition(required_roles=(PartRole.MOTOR, PartRole.BATTERY, PartRole.TANK)),
        budget=MissionBudget(
            max_parts=10,
            max_mass_kg=100.0,
            max_wet_mass_kg=200.0,
            max_energy_j=1.0e9,
            max_power_w=1.0e5,
            max_actuators=2,
        ),
        goal=goal,
        verdict=VerdictRequirement(duration_s=1.0, min_samples=2, min_p_success=0.5),
    )
    assert check_mission_constraints(m_loose, proj).passed
    rep = check_mission_budget(m_loose, proj)
    assert rep.passed
    assert rep.dry_mass_kg > 0.0
    assert rep.propellant_mass_kg > 0.0
    assert rep.wet_mass_kg == pytest.approx(rep.dry_mass_kg + rep.propellant_mass_kg, rel=1e-12)
    assert rep.battery_energy_j > 0.0
    assert rep.peak_motor_power_w > 0.0
    assert rep.actuator_count == 1

    # Tight energy & power limits fail cleanly
    m_tight = MissionDef(
        id="power-tight",
        title="Tight Power",
        planet="earth",
        budget=MissionBudget(
            max_energy_j=rep.battery_energy_j * 0.5,
            max_power_w=rep.peak_motor_power_w * 0.5,
        ),
        goal=goal,
        verdict=VerdictRequirement(duration_s=1.0, min_samples=2, min_p_success=0.5),
    )
    rep_tight = check_mission_budget(m_tight, proj)
    assert rep_tight.status is CheckOutcome.FAIL
    by_metric = {item.metric: item for item in rep_tight.items}
    assert by_metric["energy_j"].status is CheckOutcome.FAIL
    assert by_metric["power_w"].status is CheckOutcome.FAIL


# --- 4. V1 Verdict verification & deterministic scoring ----------------------------------------------------


def test_evaluate_mission_deterministic_cleared_failed_undetermined_and_scoring():
    proj = block_on_ramp(density=500.0)  # 0.1 kg mass, 1 part
    m = base_mission(
        proj,
        budget=MissionBudget(max_parts=2, max_mass_kg=0.2),  # 50% mass util -> 0.5 * 20 = +10; 50% parts -> 0.5 * 10 = +5
        verdict=VerdictRequirement(
            duration_s=DURATION_S,
            min_samples=4,
            min_p_success=0.75,
            criterion=VerdictCriterion.P_SUCCESS,
        ),
        scoring=ScoringFormula(
            base_points=100.0,
            mass_bonus_weight=20.0,
            part_count_bonus_weight=10.0,
            fail_multiplier=0.0,
        ),
    )

    def all_pass_runner(i: int, _values):
        return make_stream(proj, run_id=f"s-{i}", reached=True)

    ev1 = evaluate_mission(m, proj, n_samples=4, seed=7, run_sample=all_pass_runner)
    ev2 = evaluate_mission(m, proj, n_samples=4, seed=7, run_sample=all_pass_runner)
    assert ev1 == ev2  # bit-identical determinism
    assert ev1.cleared and ev1.outcome is MissionOutcome.CLEARED
    assert ev1.verdict.n_samples == 4 and ev1.verdict.p_success == 1.0
    assert ev1.score.base_points == pytest.approx(100.0)
    assert ev1.score.bonuses["mass_kg"] == pytest.approx(10.0)
    assert ev1.score.bonuses["parts"] == pytest.approx(5.0)
    assert ev1.score.total == pytest.approx(115.0)
    assert ev1.score.max_possible == pytest.approx(130.0)
    assert MISSION_V1_LABEL in ev1.labels
    assert MISSION_PLATFORM_LABEL in ev1.labels

    # Conservative CI_LOW criterion: with n=4, k=4, wilson_ci(4, 4)[0] = 4 / (4 + z^2) ≈ 0.5101 < 0.75 -> FAILS!
    m_ci = base_mission(
        proj,
        budget=MissionBudget(max_parts=2, max_mass_kg=0.2),
        verdict=VerdictRequirement(
            duration_s=DURATION_S,
            min_samples=4,
            min_p_success=0.75,
            criterion=VerdictCriterion.CI_LOW,
        ),
    )
    ev_ci = evaluate_mission(m_ci, proj, verdict=ev1.verdict)
    assert not ev_ci.cleared and ev_ci.outcome is MissionOutcome.FAILED
    assert ev_ci.verdict_check.measured_value == pytest.approx(wilson_ci(4, 4)[0])
    assert ev_ci.score.total == 0.0  # fail_multiplier = 0.0

    # V1: n_samples = 1 is refused at runtime too
    with pytest.raises(ValueError, match="V1"):
        evaluate_mission(m, proj, n_samples=1, seed=0, run_sample=all_pass_runner)

    # Undetermined sample blocks clean clear when max_undetermined_fraction == 0.0
    def some_undetermined(i: int, _values):
        return make_stream(proj, run_id=f"u-{i}", reached=(i != 0), reason="failed" if i == 0 else "completed")

    ev_und = evaluate_mission(m, proj, n_samples=4, seed=7, run_sample=some_undetermined)
    assert ev_und.outcome is MissionOutcome.UNDETERMINED
    assert ev_und.verdict.n_undetermined == 1
    assert ev_und.verdict_check.status is CheckOutcome.UNDETERMINED

    # Mismatched verdict (different project hash) fails verify_mission_verdict
    other_proj = block_on_ramp(density=600.0)
    v_check = verify_mission_verdict(m, other_proj, ev1.verdict)
    assert v_check.status is CheckOutcome.FAIL
    assert any("definition_hash" in r for r in v_check.reasons)


def test_evaluate_mission_is_invariant_to_project_instance_order():
    proj_a = block_on_ramp(two_blocks=True, reverse_order=False)
    proj_b = block_on_ramp(two_blocks=True, reverse_order=True)
    m = base_mission(
        proj_a,
        budget=MissionBudget(max_parts=3, max_mass_kg=0.5),
        verdict=VerdictRequirement(duration_s=DURATION_S, min_samples=3, min_p_success=0.5, criterion=VerdictCriterion.P_SUCCESS),
    )

    def runner_for(p: Project):
        def _run(i: int, _values):
            return make_stream(p, run_id=f"ord-{i}", reached=True)
        return _run

    ev_a = evaluate_mission(m, proj_a, n_samples=3, seed=5, run_sample=runner_for(proj_a))
    ev_b = evaluate_mission(m, proj_b, n_samples=3, seed=5, run_sample=runner_for(proj_b))
    assert ev_a.project_hash == ev_b.project_hash
    assert ev_a.definition_hash == ev_b.definition_hash
    assert ev_a.outcome == ev_b.outcome
    assert ev_a.score == ev_b.score
    assert ev_a.budget == ev_b.budget


# --- 5. End-to-end real MuJoCo Monte Carlo verdict integration ---------------------------------------------


def test_evaluate_mission_end_to_end_with_real_mujoco_verdict():
    """Real MuJoCo Monte Carlo verdict via `run_verdict` on Earth ramp slide mission."""
    proj = block_on_ramp(density=500.0)
    seed, n = 17, 6
    # Verify ground_friction is read from data/bodies/earth.json (never hardcoded)
    earth = load_body("earth")
    drawn_mu = sample_assumptions([earth.ground_friction], n, seed)["ground_friction"]
    expected_met = sum(mu < math.tan(THETA) for mu in drawn_mu)
    assert 0 < expected_met < n

    m = base_mission(
        proj,
        budget=MissionBudget(max_parts=1, max_mass_kg=0.2),
        verdict=VerdictRequirement(
            duration_s=DURATION_S,
            min_samples=n,
            min_p_success=0.1,
            criterion=VerdictCriterion.P_SUCCESS,
        ),
        scoring=ScoringFormula(base_points=100.0, mass_bonus_weight=20.0),
    )
    ev: MissionEvaluation = evaluate_mission(m, proj, n_samples=n, seed=seed, project_id="m01-ramp", revision=0)
    assert ev.cleared
    assert ev.verdict.n_samples == n
    assert ev.verdict.n_met == expected_met
    assert ev.verdict.p_success == pytest.approx(expected_met / n)
    assert ev.verdict.sampled == ("ground_friction",)
    assert ev.score.base_points == pytest.approx(100.0 * expected_met / n)
    assert ev.score.bonuses["mass_kg"] == pytest.approx(10.0)  # 0.1 / 0.2 = 50% margin -> 0.5 * 20
    assert ev.score.total == pytest.approx(100.0 * expected_met / n + 10.0)

    # Re-evaluating with a tighter mass budget fails WITHOUT re-running MuJoCo (passing ev.verdict)
    m_overweight = base_mission(
        proj,
        budget=MissionBudget(max_parts=1, max_mass_kg=0.05),
        verdict=m.verdict,
        scoring=m.scoring,
    )
    ev_fail = evaluate_mission(m_overweight, proj, verdict=ev.verdict)
    assert not ev_fail.cleared and ev_fail.outcome is MissionOutcome.FAILED
    assert ev_fail.budget.status is CheckOutcome.FAIL
    assert ev_fail.verdict_check.passed
    assert ev_fail.score.total == 0.0
