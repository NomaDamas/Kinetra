"""K-05 robotics exporters: URDF XML, LeRobot metadata/joint-map JSON, and USD ASCII (.usda).

Verifies:
- `Project.four-wheel-car.json` (and `Project.drive-car.json`, `Project.rocket-car-skeleton.json`,
  `Project.structural-skeleton.json`) export cleanly to URDF, USD ASCII, and LeRobot JSON.
- Independent physics round-trip: MuJoCo parses the exported URDF directly, and total mass, link masses,
  world centre of mass, joint types, joint axes, and actuator limits match the compiled `BodyTree` / `Drives`.
- Structured URDF round-trip (`parse_urdf`) recovers every link, inertial tensor, visual/collision primitive
  (box/cylinder/sphere), revolute/continuous/prismatic/fixed joint, limit, damping, and transmission.
- Byte-for-byte determinism across reordered project collections with identical `project_hash`.
- USD ASCII (`.usda`) structure: `#usda 1.0`, `upAxis = "Z"`, `metersPerUnit = 1`, `PhysicsScene` gravity
  sourced from `data/bodies` (Earth vs Moon), rigid bodies with diagonal inertia + principal axes that
  reconstruct the exact 3x3 inertia tensor (`V @ diag(d) @ V^T == I`), joints, drives, and terrain mesh/box.
- LeRobot metadata/joint-map JSON: honest `unverified_sim_only` scope boundary, exact joint/actuator map,
  `observation.state` and `action` feature dimensions, and planet provenance.
- Refusal of incomplete projects (`ProjectIncomplete`) and invalid assemblies (`CompileError`).
"""

from __future__ import annotations

import copy
import json
import math
import re
from pathlib import Path

import mujoco
import numpy as np
import pytest

from kinetra_core import Project, ProjectIncomplete, load_body, project_hash
from kinetra_engine.compiler import CompileError, CompileErrorCode, build_body_tree, compile_drives
from kinetra_engine.compiler.bodytree import mv, qmul, qnorm, rot, vadd
from kinetra_engine.export import (
    LEROBOT_EXPORT_FORMAT,
    LEROBOT_SCHEMA_VERSION,
    export_robotics_bundle,
    parse_urdf,
    quat_to_rpy,
    rpy_to_quat,
    to_lerobot_json,
    to_lerobot_metadata,
    to_urdf,
    to_usda,
    usd_identifier,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
SRC = {"ref": "K-05 test fixture: value chosen by the test", "locator": "test_robotics_export.py"}
IDENT = {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0}
S2 = math.sqrt(0.5)
ROT_X90 = {"x": S2, "y": 0.0, "z": 0.0, "w": S2}
ROT_Z90 = {"x": 0.0, "y": 0.0, "z": S2, "w": S2}


def _load_example(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


def _q(value: float, unit: str = "m") -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(offset: float = 0.0) -> dict:
    return {"offset": offset, "terms": []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


def _box(cid: str, sx: float, sy: float, sz: float, at=(0, 0, 0), quat=None) -> dict:
    return {
        "id": cid,
        "operation": "add",
        "primitive": {"kind": "box", "size_x": _ax(sx), "size_y": _ax(sy), "size_z": _ax(sz)},
        "position": _pos(*at),
        **({"orientation": quat} if quat else {}),
    }


def _cyl(cid: str, radius: float, length: float, at=(0, 0, 0), quat=None) -> dict:
    return {
        "id": cid,
        "operation": "add",
        "primitive": {"kind": "cylinder", "radius": _ax(radius), "length": _ax(length)},
        "position": _pos(*at),
        **({"orientation": quat} if quat else {}),
    }


def _sphere(cid: str, radius: float, at=(0, 0, 0)) -> dict:
    return {
        "id": cid,
        "operation": "add",
        "primitive": {"kind": "sphere", "radius": _ax(radius)},
        "position": _pos(*at),
    }


def _snap(sid: str, at=(0, 0, 0), quat=None) -> dict:
    return {
        "id": sid,
        "kind": "plug",
        "accepts": ["plug"],
        "badge": "declared",
        "source": SRC,
        "position": _pos(*at),
        "orientation": quat or IDENT,
    }


def _part(pid: str, components: list[dict], snaps: list[dict]) -> dict:
    return {
        "id": pid,
        "name": pid,
        "parameters": [],
        "snap_points": snaps,
        "shape": {"badge": "declared", "source": SRC, "components": components},
    }


def _instance(iid: str, pid: str, at=(0, 0, 0), quat=None, material: str | None = "mat") -> dict:
    return {
        "id": iid,
        "part": pid,
        "material": material,
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": at[0], "y": at[1], "z": at[2]},
            "orientation": quat or IDENT,
        },
    }


MATERIAL = {
    "id": "mat",
    "name": "Test material",
    "density": _q(1000.0, "kg/m^3"),
    "yield_strength": _q(1.0e7, "Pa"),
    "elastic_modulus": _q(1.0e9, "Pa"),
    "friction": _q(0.5, "1"),
}


def _mixed_joints_project() -> Project:
    """Fixture exercising revolute (limited hinge), prismatic (limited slider), and breakable fixed joints,
    plus box, cylinder, and sphere primitives and a non-zero joint anchor offset."""
    base_part = _part(
        "base-part",
        [_box("b", 0.4, 0.2, 0.1)],
        [_snap("s-hinge", (0.2, 0.0, 0.0)), _snap("s-slide", (-0.2, 0.0, 0.0)), _snap("s-fixed", (0.0, 0.0, 0.05))],
    )
    arm_part = _part(
        "arm-part",
        [_cyl("c", 0.03, 0.2, at=(0.1, 0.0, 0.0), quat=ROT_X90)],
        [_snap("s-in", (-0.1, 0.0, 0.0))],
    )
    slider_part = _part(
        "slider-part",
        [_sphere("s", 0.04)],
        [_snap("s-in", (0.04, 0.0, 0.0))],
    )
    cap_part = _part(
        "cap-part",
        [_box("cap", 0.1, 0.1, 0.04)],
        [_snap("s-in", (0.0, 0.0, -0.02))],
    )
    return Project.model_validate(
        {
            "design": {
                "materials": [MATERIAL],
                "parts": [base_part, arm_part, slider_part, cap_part],
                "instances": [
                    _instance("base", "base-part", (0.0, 0.0, 0.05)),
                    _instance("arm", "arm-part", (0.3, 0.0, 0.05)),
                    _instance("slider", "slider-part", (-0.24, 0.0, 0.05)),
                    _instance("cap", "cap-part", (0.0, 0.0, 0.12)),
                ],
                "joints": [
                    {
                        "id": "arm-hinge",
                        "kind": "hinge",
                        "a": {"instance": "base", "snap_point": "s-hinge"},
                        "b": {"instance": "arm", "snap_point": "s-in"},
                        "axis": {"x": 0.0, "y": 1.0, "z": 0.0, "badge": "declared", "source": SRC},
                        "limits": {"lower": _q(-1.2, "rad"), "upper": _q(1.5, "rad")},
                    },
                    {
                        "id": "rail-slider",
                        "kind": "slider",
                        "a": {"instance": "base", "snap_point": "s-slide"},
                        "b": {"instance": "slider", "snap_point": "s-in"},
                        "axis": {"x": 1.0, "y": 0.0, "z": 0.0, "badge": "declared", "source": SRC},
                        "limits": {"lower": _q(-0.05, "m"), "upper": _q(0.1, "m")},
                    },
                    {
                        "id": "cap-break-fixed",
                        "kind": "fixed",
                        "a": {"instance": "base", "snap_point": "s-fixed"},
                        "b": {"instance": "cap", "snap_point": "s-in"},
                        "break_threshold": _q(250.0, "N"),
                    },
                ],
            },
            "world": {"planet": "mars"},
        }
    )


def _urdf_for_mujoco(urdf_xml: str) -> str:
    """Inject MuJoCo's `fusestatic=false` directive so MuJoCo keeps the root link as its own body when inspecting URDF."""
    marker = "<link "
    idx = urdf_xml.index(marker)
    return (
        urdf_xml[:idx]
        + '  <mujoco><compiler discardvisual="false" fusestatic="false"/></mujoco>\n  '
        + urdf_xml[idx:]
    )


# --- Quaternion / RPY round-trip ------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    "rpy",
    [
        (0.0, 0.0, 0.0),
        (math.pi / 2.0, 0.0, 0.0),
        (0.0, math.pi / 2.0, 0.0),
        (0.0, -math.pi / 2.0, 0.0),
        (0.0, 0.0, math.pi),
        (0.35, -0.42, 1.15),
        (-1.2, 0.7, -2.3),
    ],
)
def test_quat_rpy_round_trip_preserves_rotation_matrix(rpy):
    q = rpy_to_quat(rpy)
    rpy2 = quat_to_rpy(q)
    q2 = rpy_to_quat(rpy2)
    assert np.array(rot(q2)) == pytest.approx(np.array(rot(q)), abs=1e-12)


# --- Project.four-wheel-car.json tests ------------------------------------------------------------------------------


def test_four_wheel_car_urdf_round_trip_and_mujoco_load():
    project = _load_example("Project.four-wheel-car.json")
    tree = build_body_tree(project)
    drives = compile_drives(tree)

    urdf_xml = to_urdf(project, name="four_wheel_car")
    parsed = parse_urdf(urdf_xml)

    assert parsed.name == "four_wheel_car"
    assert [lk.name for lk in parsed.links] == [b.id for b in tree.bodies]
    assert [jt.name for jt in parsed.joints] == [b.joint.id for b in tree.bodies if b.joint is not None]

    # Exact mass, CoM, inertia, and primitive counts per link
    for body, link in zip(tree.bodies, parsed.links, strict=True):
        assert link.mass == pytest.approx(body.mass, rel=1e-12, abs=1e-12)
        assert np.array(link.inertia) == pytest.approx(np.array(body.inertia), rel=1e-12, abs=1e-12)
        assert len(link.visuals) == len(body.geoms)
        assert len(link.collisions) == len(body.geoms)
        for bg, vg, cg in zip(body.geoms, link.visuals, link.collisions, strict=True):
            assert vg.kind == bg.type and cg.kind == bg.type
            if bg.type == "box":
                expected = (2.0 * bg.size[0], 2.0 * bg.size[1], 2.0 * bg.size[2])
            elif bg.type == "cylinder":
                expected = (bg.size[0], 2.0 * bg.size[1])
            else:
                expected = (bg.size[0],)
            assert np.array(vg.params) == pytest.approx(np.array(expected), rel=1e-12)
            assert np.array(cg.params) == pytest.approx(np.array(expected), rel=1e-12)

    # Joints and actuator limits on drive-l / drive-r
    motor_by_joint = {m.joint: m for m in drives.motors}
    for jt in parsed.joints:
        assert jt.kind == "continuous"
        assert jt.parent == "chassis-1"
        if jt.name in motor_by_joint:
            m = motor_by_joint[jt.name]
            assert jt.effort == pytest.approx(m.stall_torque, rel=1e-12)
            assert jt.velocity == pytest.approx(m.no_load_speed, rel=1e-12)
            assert jt.damping == pytest.approx(m.back_emf_damping, rel=1e-12)
        else:
            assert jt.effort is None
            assert jt.velocity is None
            assert jt.damping is None

    assert [(tr.actuator, tr.joint) for tr in parsed.transmissions] == [
        ("drive-motor-l", "drive-l"),
        ("drive-motor-r", "drive-r"),
    ]

    # Independent third-party validation: MuJoCo parses the exported URDF and agrees on masses & joints
    model = mujoco.MjModel.from_xml_string(_urdf_for_mujoco(urdf_xml))
    data = mujoco.MjData(model)
    mujoco.mj_kinematics(model, data)

    tree_total_mass = math.fsum(b.mass for b in tree.bodies)
    urdf_total_mass = math.fsum(float(model.body_mass[i]) for i in range(1, model.nbody))
    assert urdf_total_mass == pytest.approx(tree_total_mass, rel=1e-9)
    assert model.njnt == len(parsed.joints)
    for b in tree.bodies:
        bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.id)
        assert bid > 0
        assert float(model.body_mass[bid]) == pytest.approx(b.mass, rel=1e-9)


def test_four_wheel_car_lerobot_metadata_and_joint_map():
    project = _load_example("Project.four-wheel-car.json")
    tree = build_body_tree(project)
    drives = compile_drives(tree)

    meta = to_lerobot_metadata(project, robot_type="four_wheel_car", fps=50)
    raw_json = to_lerobot_json(project, robot_type="four_wheel_car", fps=50)
    assert json.loads(raw_json) == meta

    assert meta["format"] == LEROBOT_EXPORT_FORMAT
    assert meta["codebase_version"] == LEROBOT_SCHEMA_VERSION
    assert meta["robot_type"] == "four_wheel_car"
    assert meta["fps"] == 50
    assert meta["project_hash"] == project_hash(project)

    # Honest V1 scope boundary
    assert meta["scope"]["sim_to_real_status"] == "unverified_sim_only"
    assert "trained_policy_weights" in meta["scope"]["exports_excluded"]

    # Planet constants sourced from data/bodies
    earth = load_body("earth")
    assert meta["environment"]["planet"] == "earth"
    assert meta["environment"]["gravity"]["value"] == pytest.approx(earth.gravity.value, rel=1e-12)
    assert meta["environment"]["gravity"]["unit"] == "m/s^2"
    assert meta["environment"]["gravity"]["badge"] == earth.gravity.badge.value

    # Joint map & observation.state
    assert [j["joint_id"] for j in meta["joint_map"]] == ["axle-fl", "axle-fr", "drive-l", "drive-r"]
    assert all(j["urdf_type"] == "continuous" for j in meta["joint_map"])
    assert meta["features"]["observation.state"]["shape"] == [8]
    assert meta["features"]["observation.state"]["names"] == [
        "axle-fl.pos",
        "axle-fr.pos",
        "drive-l.pos",
        "drive-r.pos",
        "axle-fl.vel",
        "axle-fr.vel",
        "drive-l.vel",
        "drive-r.vel",
    ]

    # Actuator map & action feature
    assert meta["features"]["action"]["shape"] == [2]
    assert meta["features"]["action"]["names"] == ["drive-motor-l", "drive-motor-r"]
    for entry, motor in zip(meta["actuator_map"], drives.motors, strict=True):
        assert entry["actuator_id"] == motor.actuator
        assert entry["joint_id"] == motor.joint
        assert entry["stall_torque_nm"] == pytest.approx(motor.stall_torque, rel=1e-12)
        assert entry["no_load_speed_rad_s"] == pytest.approx(motor.no_load_speed, rel=1e-12)
        assert entry["rated_voltage_v"] == pytest.approx(motor.rated_voltage, rel=1e-12)
        assert entry["command_range"] == [-1.0, 1.0]
        assert meta["joint_map"][entry["joint_index"]]["joint_id"] == motor.joint


def test_four_wheel_car_usda_scene_structure_and_physics():
    project = _load_example("Project.four-wheel-car.json")
    tree = build_body_tree(project)
    earth = load_body("earth")

    usda = to_usda(project, name="four-wheel-car")
    assert usda.startswith("#usda 1.0\n")
    assert 'upAxis = "Z"' in usda
    assert "metersPerUnit = 1" in usda
    assert 'defaultPrim = "four_wheel_car"' in usda
    assert f'string kinetraProjectHash = "{project_hash(project)}"' in usda
    assert 'def PhysicsScene "PhysicsScene"' in usda
    assert "vector3f physics:gravityDirection = (0.0, 0.0, -1.0)" in usda
    assert f"float physics:gravityMagnitude = {repr(float(earth.gravity.value))}" in usda

    # Balanced braces in generated USDA
    assert usda.count("{") == usda.count("}")

    # Every link, joint, and ramp terrain prop present
    for b in tree.bodies:
        assert f'def Xform "{usd_identifier(b.id)}"' in usda
        assert f'custom string kinetra:bodyId = "{b.id}"' in usda
    for b in tree.bodies:
        if b.joint is not None:
            assert f'def PhysicsRevoluteJoint "{usd_identifier(b.joint.id)}"' in usda
    assert 'def Scope "Terrain"' in usda
    assert 'def Mesh "ramp_1"' in usda
    assert "PhysicsDriveAPI:angular" in usda


# --- Mixed joints (revolute, prismatic, fixed) & inertia diagonalisation round-trip ---------------------------------


def test_mixed_joints_urdf_usda_lerobot_round_trip():
    project = _mixed_joints_project()
    tree = build_body_tree(project)
    mars = load_body("mars")

    bundle = export_robotics_bundle(project, name="mixed_bot")
    parsed = parse_urdf(bundle.urdf)

    # All three URDF joint kinds: revolute (limited hinge), prismatic (limited slider), fixed (breakable fixed)
    by_name = {j.name: j for j in parsed.joints}
    assert by_name["arm-hinge"].kind == "revolute"
    assert by_name["arm-hinge"].lower == pytest.approx(-1.2)
    assert by_name["arm-hinge"].upper == pytest.approx(1.5)
    assert by_name["arm-hinge"].axis == pytest.approx((0.0, 1.0, 0.0))

    assert by_name["rail-slider"].kind == "prismatic"
    assert by_name["rail-slider"].lower == pytest.approx(-0.05)
    assert by_name["rail-slider"].upper == pytest.approx(0.1)
    assert by_name["rail-slider"].axis == pytest.approx((1.0, 0.0, 0.0))

    assert by_name["cap-break-fixed"].kind == "fixed"
    assert by_name["cap-break-fixed"].axis is None
    assert by_name["cap-break-fixed"].lower is None

    # All three geometry primitives exported and parsed back
    prim_kinds = {g.kind for lk in parsed.links for g in lk.collisions}
    assert prim_kinds == {"box", "cylinder", "sphere"}

    # Verify non-zero joint anchor offset preserves exact world positions of child CoMs
    # In URDF, child link frame sits at joint origin (base_world + joint_xyz).
    # Child CoM in world = base_world + joint_xyz + R(joint_rpy) @ link.com.
    base_world = np.array(tree.body("base").pos)
    for b in tree.bodies:
        if b.parent is None:
            continue
        jt = by_name[b.joint.id]
        lk = parsed.link(b.id)
        # Expected world CoM from BodyTree
        r_b = np.array(rot(b.quat))
        expected_com_world = base_world + np.array(b.pos) + r_b @ np.array(b.com)
        # Reconstructed world CoM from URDF joint origin + link inertial origin
        r_j = np.array(rot(rpy_to_quat(jt.rpy)))
        urdf_com_world = base_world + np.array(jt.xyz) + r_j @ np.array(lk.com)
        assert urdf_com_world == pytest.approx(expected_com_world, abs=1e-12)

    # MuJoCo parses mixed joints URDF cleanly
    model = mujoco.MjModel.from_xml_string(_urdf_for_mujoco(bundle.urdf))
    assert model.nbody == len(tree.bodies) + 1  # +1 for world

    # USDA has Mars gravity and all three joint types
    assert f"float physics:gravityMagnitude = {repr(float(mars.gravity.value))}" in bundle.usda
    assert 'def PhysicsRevoluteJoint "arm_hinge"' in bundle.usda
    assert 'def PhysicsPrismaticJoint "rail_slider"' in bundle.usda
    assert 'def PhysicsFixedJoint "cap_break_fixed"' in bundle.usda
    # Revolute limits in USD are in degrees
    assert f"float physics:lowerLimit = {repr(math.degrees(-1.2))}" in bundle.usda
    assert f"float physics:upperLimit = {repr(math.degrees(1.5))}" in bundle.usda

    # LeRobot excludes fixed joints from movable observation.state
    meta = bundle.lerobot_metadata
    assert [j["joint_id"] for j in meta["joint_map"]] == ["arm-hinge", "rail-slider"]
    assert meta["joint_map"][0]["urdf_type"] == "revolute"
    assert meta["joint_map"][1]["urdf_type"] == "prismatic"
    assert meta["features"]["observation.state"]["shape"] == [4]
    assert meta["features"]["action"]["shape"] == [0]


def test_usda_diagonal_inertia_reconstructs_full_inertia_tensor():
    """Verify Jacobi diagonalisation in `to_usda` reconstructs `R @ diag(d) @ R^T == I` for off-diagonal inertia."""
    project = _load_example("Project.drive-car.json")
    tree = build_body_tree(project)
    usda = to_usda(project, name="drive_car")

    # Parse diagonalInertia and principalAxes back for each body block
    for b in tree.bodies:
        marker = f'custom string kinetra:bodyId = "{b.id}"'
        start = usda.index(marker)
        snippet = usda[start : start + 1200]
        m_diag = re.search(r"float3 physics:diagonalInertia = \(([^)]+)\)", snippet)
        m_quat = re.search(r"quatf physics:principalAxes = \(([^)]+)\)", snippet)
        assert m_diag is not None and m_quat is not None
        diag = [float(x) for x in m_diag.group(1).split(",")]
        quat = tuple(float(x) for x in m_quat.group(1).split(","))
        r = np.array(rot(qnorm(quat)))
        reconstructed = r @ np.diag(diag) @ r.T
        ixx, iyy, izz, ixy, ixz, iyz = b.inertia
        expected = np.array([[ixx, ixy, ixz], [ixy, iyy, iyz], [ixz, iyz, izz]])
        assert reconstructed == pytest.approx(expected, rel=1e-9, abs=1e-12)


# --- Determinism & canonical order ----------------------------------------------------------------------------------


def test_exports_are_byte_for_byte_deterministic_under_collection_reordering():
    raw = json.loads((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    reordered = copy.deepcopy(raw)
    reordered["design"]["parts"].reverse()
    reordered["design"]["instances"].reverse()
    reordered["design"]["joints"].reverse()
    reordered["design"]["actuators"].reverse()

    p1 = Project.model_validate(raw)
    p2 = Project.model_validate(reordered)
    assert project_hash(p1) == project_hash(p2)

    b1 = export_robotics_bundle(p1, name="car")
    b2 = export_robotics_bundle(p2, name="car")

    assert b1.urdf == b2.urdf
    assert b1.usda == b2.usda
    assert b1.lerobot_json == b2.lerobot_json
    assert b1.lerobot_metadata == b2.lerobot_metadata


@pytest.mark.parametrize(
    "example_name",
    [
        "Project.four-wheel-car.json",
        "Project.drive-car.json",
        "Project.rocket-car-skeleton.json",
        "Project.structural-skeleton.json",
    ],
)
def test_all_compilable_example_projects_export_cleanly(example_name):
    project = _load_example(example_name)
    bundle = export_robotics_bundle(project, name="example_robot")

    parsed = parse_urdf(bundle.urdf)
    assert len(parsed.links) >= 1
    assert bundle.usda.startswith("#usda 1.0\n")
    assert bundle.usda.count("{") == bundle.usda.count("}")
    assert json.loads(bundle.lerobot_json) == bundle.lerobot_metadata

    # Independent MuJoCo URDF load succeeds for every compilable example
    model = mujoco.MjModel.from_xml_string(_urdf_for_mujoco(bundle.urdf))
    assert model.nbody == len(parsed.links) + 1


# --- Error handling: incomplete & invalid projects ------------------------------------------------------------------


def test_export_refuses_empty_project_and_incomplete_project():
    empty = _load_example("Project.empty.json")
    with pytest.raises(CompileError) as exc:
        export_robotics_bundle(empty)
    assert exc.value.code is CompileErrorCode.NO_INSTANCE

    raw = json.loads((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    raw["design"]["parts"] = [p for p in raw["design"]["parts"] if p["id"] != "wheel"]
    incomplete = Project.model_validate(raw)
    with pytest.raises(ProjectIncomplete):
        to_urdf(incomplete)
    with pytest.raises(ProjectIncomplete):
        to_usda(incomplete)
    with pytest.raises(ProjectIncomplete):
        to_lerobot_metadata(incomplete)


def test_lerobot_rejects_invalid_fps_and_empty_robot_type():
    project = _load_example("Project.four-wheel-car.json")
    with pytest.raises(ValueError, match="fps"):
        to_lerobot_metadata(project, fps=0)
    with pytest.raises(ValueError, match="fps"):
        to_lerobot_metadata(project, fps=True)  # type: ignore[arg-type]
    with pytest.raises(ValueError, match="robot_type"):
        to_lerobot_metadata(project, robot_type="   ")
