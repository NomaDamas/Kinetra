"""C-02a-perf (#499): incremental/dirty-region validation equivalence and reproducible benchmark tests.

Verifies:
1. 100% behavioral equivalence between `apply_command_incremental` (now backing `apply_command`) and
   `apply_command_full` (legacy JSON dump + `Project.model_validate`) across all 28 edit command types,
   multi-edit `CommandBatch`, intermediate-state rejections, cascading removals, missing definitions,
   separator/supply roles, and assumption bindings (both accepted and rejected cases, including exact
   `Project` equality, canonical JSON hash, inverse `Command`, and `Reason` codes/messages/refs).
2. Reproducible benchmark across assembly sizes (10..500 parts) confirming equivalence and material
   speedup of incremental validation over full revalidation.
3. No input mutation and strict roundtrip (`apply -> inverse -> original`).
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from pydantic import TypeAdapter

from kinetra_core import (
    Command,
    CommandBatch,
    CommandRejected,
    Project,
    ReasonCode,
    apply_command,
    canonical_json,
    project_hash,
)
from kinetra_core.command_perf import (
    BenchmarkReport,
    apply_command_full,
    apply_command_incremental,
    build_move_batch,
    build_synthetic_assembly,
    run_benchmark,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
SRC = {"ref": "unit-test fixture", "locator": "test_command_perf.py"}
IDENTITY = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}


def _load(name: str) -> dict:
    return json.loads((EXAMPLES / name).read_text(encoding="utf-8"))


def _car_project_data() -> dict:
    return {
        "design": _load("DesignSpec.four-wheel-car.json"),
        "world": _load("World.ramp-and-step.json"),
        "assumptions": _load("AssumptionTable.vehicle-mass.json"),
    }


def _cmd(**d) -> Command:
    return TypeAdapter(Command).validate_python(d)


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _pose(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"position": {"x": x, "y": y, "z": z}, "orientation": IDENTITY, "badge": "declared", "source": SRC}


def _entry(actuator: str, ident: str, start: float, end: float, command: float) -> dict:
    return {
        "type": "actuate",
        "id": ident,
        "actuator": actuator,
        "start": start,
        "end": end,
        "command": command,
        "badge": "declared",
        "source": SRC,
    }


def _new_wheel(ident: str = "spare") -> dict:
    wheel = copy.deepcopy(next(i for i in _load("DesignSpec.four-wheel-car.json")["instances"] if i["id"] == "wheel-fl"))
    wheel["id"] = ident
    return wheel


def _new_step(ident: str = "prop-c", material: str | None = None) -> dict:
    placement = {"x": -3.0, "y": 2.0, "yaw": 0.5, "badge": "declared", "source": SRC}
    out = {
        "kind": "step",
        "id": ident,
        "placement": placement,
        "length": _q(1.0, "m"),
        "width": _q(0.5, "m"),
        "height": _q(0.1, "m"),
    }
    if material is not None:
        out["material"] = material
    return out


def _assert_equivalent(project: Project, command: Command) -> None:
    """Assert `apply_command_incremental` and `apply_command_full` agree identically on accept or reject."""
    before_json = project.model_dump_json()

    full_res = None
    full_err = None
    try:
        full_res = apply_command_full(project, command)
    except CommandRejected as e:
        full_err = e

    inc_res = None
    inc_err = None
    try:
        inc_res = apply_command_incremental(project, command)
    except CommandRejected as e:
        inc_err = e

    assert project.model_dump_json() == before_json, "input project was mutated"

    if full_err is not None or inc_err is not None:
        assert full_err is not None and inc_err is not None, f"mismatch: full_err={full_err!r}, inc_err={inc_err!r}"
        assert inc_err.reasons == full_err.reasons
        return

    assert full_res is not None and inc_res is not None
    assert inc_res.project == full_res.project
    assert inc_res.inverse == full_res.inverse
    assert inc_res.project.model_dump(mode="json") == full_res.project.model_dump(mode="json")
    assert project_hash(inc_res.project) == project_hash(full_res.project)
    assert canonical_json(inc_res.project) == canonical_json(full_res.project)
    # Full Pydantic validation of the incrementally constructed project must always succeed cleanly.
    validated = Project.model_validate(inc_res.project.model_dump(mode="json"))
    assert validated == inc_res.project
    # Roundtrip via inverse must return the exact original project.
    undone = apply_command_incremental(inc_res.project, inc_res.inverse)
    assert undone.project == project


@pytest.fixture
def car_project() -> Project:
    return Project.model_validate(_car_project_data())


# --- equivalence across every edit command (accepted) ------------------------------------------------------


def test_incremental_matches_full_for_all_valid_single_commands(car_project: Project):
    car = _load("DesignSpec.four-wheel-car.json")
    mat = _load("Material.example.json")
    assump = _car_project_data()["assumptions"]["assumptions"][0]

    commands = [
        _cmd(type="add_part_def", index=1, part={"id": "plate", "name": "Plate", "snap_points": []}),
        _cmd(
            type="replace_part_def",
            part={**next(p for p in car["parts"] if p["id"] == "motor"), "name": "Motor v2"},
        ),
        _cmd(type="add_material_def", material={**mat, "id": "mat-2"}),
        _cmd(type="replace_material_def", material={**mat, "id": "example-material", "name": "Edited"}),
        _cmd(type="add_instance", instance=_new_wheel(), index=2),
        _cmd(type="remove_instance", id="motor-l"),
        _cmd(type="remove_instance", id="chassis-1"),
        _cmd(type="move_instance", id="wheel-fl", pose=_pose(0.25, -0.1, 0.05)),
        _cmd(type="set_parameter", instance="wheel-rr", parameter={"name": "diameter", **_q(0.12, "m")}),
        _cmd(type="set_parameter", instance="wheel-rl", parameter={"name": "diameter", **_q(0.15, "m")}),
        _cmd(type="clear_parameter", instance="wheel-rl", name="diameter"),
        _cmd(type="set_instance_material", id="chassis-1", material=None),
        _cmd(type="relink_instance", id="wheel-fl", part="wheel"),
        _cmd(type="remove_joint", id="drive-l"),
        _cmd(
            type="replace_joint",
            joint={
                **next(j for j in car["joints"] if j["id"] == "drive-l"),
                "break_threshold": {"value": 45.0, "unit": "N", "badge": "declared", "source": SRC},
            },
        ),
        _cmd(type="remove_actuator", id="drive-motor-l"),
        _cmd(type="add_control_entry", index=0, entry=_entry("drive-motor-l", "run-late", 6.0, 7.0, 0.5)),
        _cmd(type="remove_control_entry", id="run-l"),
        _cmd(type="replace_control_entry", entry=_entry("drive-motor-r", "run-r", 1.0, 2.0, -0.5)),
        _cmd(type="add_assumption", assumption={**assump, "key": "drag_factor", "label": "Drag factor"}),
        _cmd(type="set_assumption", assumption={**assump, "label": "Updated mass"}),
        _cmd(type="remove_assumption", key="vehicle_mass"),
        _cmd(type="select_planet", planet="moon"),
        _cmd(type="add_terrain_prop", index=1, prop=_new_step()),
        _cmd(
            type="replace_terrain_prop",
            prop={**_load("World.ramp-and-step.json")["terrain_props"][0], "incline": _q(0.35, "rad"), "material": None},
        ),
        _cmd(type="remove_terrain_prop", id="prop-b"),
    ]
    for command in commands:
        _assert_equivalent(car_project, command)

    # Also test remove_part_def, remove_material_def, add_joint, add_actuator on prepared projects
    with_plate = apply_command_incremental(
        car_project, _cmd(type="add_part_def", part={"id": "plate", "name": "Plate", "snap_points": []})
    ).project
    _assert_equivalent(with_plate, _cmd(type="remove_part_def", id="plate"))

    with_mat = apply_command_incremental(
        car_project, _cmd(type="add_material_def", material={**mat, "id": "mat-2"})
    ).project
    _assert_equivalent(with_mat, _cmd(type="remove_material_def", id="mat-2"))

    freed = apply_command_incremental(
        apply_command_incremental(car_project, _cmd(type="add_instance", instance=_new_wheel())).project,
        _cmd(type="remove_joint", id="axle-fl"),
    ).project
    spare_joint = {
        "id": "spare-hub",
        "kind": "hinge",
        "a": {"instance": "chassis-1", "snap_point": "axle-fl"},
        "b": {"instance": "spare", "snap_point": "hub"},
    }
    _assert_equivalent(freed, _cmd(type="add_joint", joint=spare_joint, index=0))
    joined = apply_command_incremental(freed, _cmd(type="add_joint", joint=spare_joint, index=0)).project
    _assert_equivalent(
        joined,
        _cmd(
            type="add_actuator",
            actuator={"id": "spare-motor", "kind": "motor", "instance": "chassis-1", "joint": "spare-hub"},
            index=0,
        ),
    )


# --- equivalence across rejections (exact Reason code, message, and Refs) ----------------------------------


def test_incremental_matches_full_for_rejections(car_project: Project):
    car = _load("DesignSpec.four-wheel-car.json")
    wheel_part = next(p for p in car["parts"] if p["id"] == "wheel")
    motor_part = next(p for p in car["parts"] if p["id"] == "motor")
    drive_l = next(j for j in car["joints"] if j["id"] == "drive-l")
    assump = _car_project_data()["assumptions"]["assumptions"][0]

    bad_commands = [
        # Unknown ids
        _cmd(type="move_instance", id="ghost", pose=_pose()),
        _cmd(type="remove_instance", id="ghost"),
        _cmd(type="clear_parameter", instance="wheel-rr", name="diameter"),
        _cmd(type="remove_joint", id="ghost"),
        _cmd(type="remove_actuator", id="ghost"),
        _cmd(type="remove_control_entry", id="ghost"),
        _cmd(type="remove_assumption", key="ghost"),
        _cmd(type="remove_terrain_prop", id="ghost"),
        # Duplicates
        _cmd(type="add_instance", instance={**_new_wheel(), "id": "wheel-fl"}),
        _cmd(type="add_assumption", assumption=assump),
        _cmd(type="add_terrain_prop", prop=_new_step("prop-a")),
        _cmd(type="add_control_entry", entry=_entry("drive-motor-l", "run-l", 6.0, 7.0, 0.2)),
        # In-use definitions
        _cmd(type="remove_part_def", id="wheel"),
        _cmd(type="remove_material_def", id="example-material"),
        # Index out of range / invalid command
        _cmd(type="add_instance", instance=_new_wheel(), index=99),
        _cmd(type="set_parameter", instance="wheel-rl", parameter={"name": "diameter", **_q(0.1, "m")}, index=0),
        # DesignSpec cross-reference & range violations
        _cmd(type="set_parameter", instance="wheel-rl", parameter={"name": "diameter", **_q(5.0, "m")}),
        _cmd(type="set_parameter", instance="wheel-rl", parameter={"name": "diameter", **_q(0.1, "kg")}),
        _cmd(type="set_parameter", instance="wheel-rl", parameter={"name": "nonexistent", **_q(0.1, "m")}),
        _cmd(type="add_control_entry", entry=_entry("drive-motor-l", "overlap", 1.0, 2.0, 1.0)),
        _cmd(type="add_control_entry", entry=_entry("nobody", "missing-act", 9.0, 10.0, 1.0)),
        _cmd(
            type="add_joint",
            joint={
                "id": "j-bad",
                "kind": "fixed",
                "a": {"instance": "ghost", "snap_point": "hub"},
                "b": {"instance": "wheel-fl", "snap_point": "hub"},
            },
        ),
        _cmd(
            type="add_joint",
            joint={
                "id": "j-dup-snap",
                "kind": "hinge",
                "a": {"instance": "chassis-1", "snap_point": "axle-fl"},
                "b": {"instance": "wheel-fl", "snap_point": "hub"},
            },
        ),
        _cmd(type="add_actuator", actuator={"id": "a-bad", "kind": "thruster", "instance": "ghost"}),
        _cmd(
            type="add_actuator",
            actuator={"id": "a-dup", "kind": "motor", "instance": "motor-l", "joint": "drive-l"},
        ),
        _cmd(type="replace_part_def", part={**wheel_part, "parameters": []}),
        _cmd(type="replace_part_def", part={**wheel_part, "snap_points": []}),
        _cmd(type="replace_part_def", part={**motor_part, "role": "wheel"}),
        _cmd(type="replace_joint", joint={k: v for k, v in drive_l.items() if k != "axis"} | {"kind": "fixed"}),
        # World prop unknown material
        _cmd(type="add_terrain_prop", prop=_new_step("prop-bad", material="unobtainium")),
        # Assumption constant names / non-editable
        _cmd(type="add_assumption", assumption={**assump, "key": "gravity"}),
        _cmd(type="add_assumption", assumption={**assump, "key": "break_load_window"}),
        _cmd(type="add_assumption", assumption={**assump, "key": "locked", "editable": False}),
        _cmd(type="set_assumption", assumption={**assump, "editable": False}),
    ]
    for command in bad_commands:
        _assert_equivalent(car_project, command)


def test_incremental_matches_full_for_assumption_bindings():
    """Bound assumptions stay validated when targets or definitions change."""
    data = {
        "design": {
            "materials": [_load("Material.example.json")],
            "parts": [
                {
                    "id": "payload",
                    "name": "Payload",
                    "parameters": [
                        {
                            "name": "mass",
                            "unit": "kg",
                            "default": _q(10.0, "kg"),
                            "min": _q(0.1, "kg"),
                            "max": _q(30.0, "kg"),
                        }
                    ],
                    "specs": [{"name": "rating", **_q(0.5, "N")}],
                }
            ],
            "instances": [{"id": "payload-1", "part": "payload", "pose": _pose()}],
        },
        "world": {"planet": "earth"},
        "assumptions": {
            "assumptions": [
                {
                    "key": "payload_mass",
                    "label": "Payload mass",
                    "value": _q(10.0, "kg"),
                    "confidence": "med",
                    "binding": {"kind": "instance_parameter", "instance": "payload-1", "parameter": "mass"},
                }
            ]
        },
    }
    proj = Project.model_validate(data)
    # Removing the bound instance breaks the assumption binding -> must reject identically to full validation
    _assert_equivalent(proj, _cmd(type="remove_instance", id="payload-1"))
    # Replacing the part definition without the bound parameter -> must reject identically
    _assert_equivalent(
        proj,
        _cmd(type="replace_part_def", part={"id": "payload", "name": "Payload", "parameters": [], "specs": []}),
    )
    # Adding a duplicate binding to the same parameter -> must reject identically
    _assert_equivalent(
        proj,
        _cmd(
            type="add_assumption",
            assumption={
                "key": "payload_mass_dup",
                "label": "Duplicate",
                "value": _q(10.0, "kg"),
                "confidence": "low",
                "binding": {"kind": "instance_parameter", "instance": "payload-1", "parameter": "mass"},
            },
        ),
    )
    # Adding a binding with wrong unit -> must reject identically
    _assert_equivalent(
        proj,
        _cmd(
            type="add_assumption",
            assumption={
                "key": "bad_unit",
                "label": "Bad unit",
                "value": _q(1.0, "m"),
                "confidence": "low",
                "binding": {"kind": "part_spec", "part": "payload", "spec": "rating"},
            },
        ),
    )
    # Valid binding addition
    _assert_equivalent(
        proj,
        _cmd(
            type="add_assumption",
            assumption={
                "key": "part_rating",
                "label": "Part rating",
                "value": _q(0.5, "N"),
                "confidence": "low",
                "binding": {"kind": "part_spec", "part": "payload", "spec": "rating"},
            },
        ),
    )


def test_incremental_batch_enforces_intermediate_state_validity_and_atomicity(car_project: Project):
    """A batch whose first command creates an invalid intermediate state is rejected identically to full validation."""
    with_two = apply_command(
        car_project, _cmd(type="add_control_entry", entry=_entry("drive-motor-l", "run-l2", 6.0, 7.0, 0.5))
    ).project
    # Swapping two time slots in-place fails at commands[0] because run-l overlaps run-l2
    swap = _cmd(
        type="batch",
        commands=[
            dict(type="replace_control_entry", entry=_entry("drive-motor-l", "run-l", 6.0, 7.0, 1.0)),
            dict(type="replace_control_entry", entry=_entry("drive-motor-l", "run-l2", 0.0, 5.0, 0.5)),
        ],
    )
    _assert_equivalent(with_two, swap)

    # Multi-step mixed batch (add, move, set_param, select_planet, add_prop)
    mixed = _cmd(
        type="batch",
        commands=[
            dict(type="add_instance", instance=_new_wheel("spare-1")),
            dict(type="move_instance", id="spare-1", pose=_pose(1.0, 2.0, 0.05)),
            dict(type="set_parameter", instance="spare-1", parameter={"name": "diameter", **_q(0.14, "m")}),
            dict(type="select_planet", planet="moon"),
            dict(type="add_terrain_prop", prop=_new_step("prop-d")),
        ],
    )
    _assert_equivalent(car_project, mixed)

    # Batch failing late (after valid earlier edits) must leave input untouched and report the exact index
    fail_late = _cmd(
        type="batch",
        commands=[
            dict(type="move_instance", id="wheel-fl", pose=_pose(0.5, 0.5, 0.05)),
            dict(type="add_instance", instance=_new_wheel("spare-2")),
            dict(type="set_parameter", instance="spare-2", parameter={"name": "diameter", **_q(9.0, "m")}),
        ],
    )
    _assert_equivalent(car_project, fail_late)


def test_apply_command_uses_incremental_path_and_matches_full_on_large_batch():
    project = build_synthetic_assembly(200, seed=7)
    batch = build_move_batch(project, 100, seed=7)
    res_api = apply_command(project, batch)
    res_full = apply_command_full(project, batch)
    assert res_api.project == res_full.project
    assert res_api.inverse == res_full.inverse
    assert apply_command(res_api.project, res_api.inverse).project == project


# --- reproducible benchmark across assembly sizes (10..500 parts) ------------------------------------------


def test_benchmark_across_assembly_sizes_is_reproducible_equivalent_and_faster():
    sizes = (10, 50, 200, 500)
    report = run_benchmark(sizes=sizes, batch_size=50, seed=42, repeats=1)
    assert isinstance(report, BenchmarkReport)
    assert [r.num_instances for r in report.rows] == list(sizes)
    for row in report.rows:
        assert row.equivalent is True
        assert row.single_full_ms > 0.0 and row.single_incremental_ms > 0.0
        assert row.batch_full_ms > 0.0 and row.batch_incremental_ms > 0.0

    # At 500 parts, incremental batch validation must be dramatically faster than full O(n * |project|) validation.
    row_500 = report.rows[-1]
    assert row_500.batch_speedup > 10.0, f"expected >10x batch speedup at 500 parts, got {row_500.batch_speedup:.2f}x"
    assert row_500.single_speedup > 3.0, f"expected >3x single speedup at 500 parts, got {row_500.single_speedup:.2f}x"

    table = report.format_table()
    assert "seed=42" in table and "500" in table and "DIFF" not in table


def test_synthetic_assembly_is_deterministic_for_seed():
    a = build_synthetic_assembly(25, seed=123)
    b = build_synthetic_assembly(25, seed=123)
    c = build_synthetic_assembly(25, seed=124)
    assert a == b
    assert a != c
    assert build_move_batch(a, 10, seed=123) == build_move_batch(b, 10, seed=123)
    with pytest.raises(ValueError):
        build_synthetic_assembly(0)
    with pytest.raises(ValueError):
        build_move_batch(a, 0)
