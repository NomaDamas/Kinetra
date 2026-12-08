"""Deterministic URDF XML exporter for a `Project` (K-05).

    to_urdf(project, name="kinetra", *, include_visual=True, include_collision=True,
            include_transmissions=True, cache=None, bodies_directory=None) -> str
    parse_urdf(xml_text) -> UrdfModel

Every number comes from the compiled `BodyTree` (`build_body_tree`) and `Drives` (`compile_drives`):

- **Links**: one `<link>` per rigid body in canonical tree order. `<inertial>` writes exact `mass`, `com`,
  and symmetric 3x3 inertia tensor (`ixx`, `ixy`, `ixz`, `iyy`, `iyz`, `izz`) from `MassProperties`.
- **Visual and collision primitives**: `box` (`size` = full extents `2*hx 2*hy 2*hz`), `cylinder`
  (`radius`, `length = 2*half_length`, local +Z axis), and `sphere` (`radius`), converted from `BodyGeom`.
- **Joints**:
  - `JointKind.HINGE` with limits -> URDF `revolute` with `<limit lower upper effort velocity/>`.
  - `JointKind.HINGE` without limits -> URDF `continuous` with `<limit effort velocity/>` when actuated.
  - `JointKind.SLIDER` -> URDF `prismatic` with `<limit lower upper effort velocity/>` (explicit range when
    declared; for an unlimited slider, `lower` / `upper` are omitted unless limits exist or set to symmetric
    declared bounds when present).
  - `JointKind.FIXED` (non-welded breakable/separator joints) -> URDF `fixed`.
  - Joint `<origin xyz rpy>` sits at the joint anchor in the parent link frame, and child link geometry /
    inertial origins shift by `-b.joint.pos` so world positions match the compiled `BodyTree` exactly.
- **Actuator limits & dynamics**: motors provide `effort` (sum of `stall_torque` [N*m]), `velocity` (min of
  `no_load_speed` [rad/s]), and `<dynamics damping>` (sum of back-EMF `T0/omega0`); spring-dampers on sliders
  provide `<dynamics damping>`. Optional `<transmission>` elements map each motor actuator to its joint.
- **Determinism**: identical `project_hash` produces byte-for-byte identical URDF XML.
"""

from __future__ import annotations

import math
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path
from xml.sax.saxutils import quoteattr

from kinetra_core import JointKind, Project

from ..compiler import Body, BodyGeom, BodyTree, Drives, MotorDrive
from ..compiler.bodytree import Vec, vadd
from ..parts import PartCache
from ._common import (
    ExportContext,
    clean_zero,
    fmt_float,
    fmt_vec,
    joint_frame_in_parent,
    normalize_vec,
    prepare_export,
    quat_to_rpy,
)

# Default fallback effort/velocity caps when a limited URDF joint has no attached motor/spring actuator.
# URDF 1.0 requires `effort` and `velocity` attributes on `<limit>` for `revolute` and `prismatic` joints.
UNACTUATED_LIMIT_EFFORT = 0.0
UNACTUATED_LIMIT_VELOCITY = 0.0
# Default symmetric travel bound [m] written only for unlimited prismatic joints (URDF schema requires lower/upper on prismatic).
UNLIMITED_PRISMATIC_BOUND_M = 1e6


def _attr(name: str, value: str) -> str:
    return f"{name}={quoteattr(value)}"


def _geometry_element(geom: BodyGeom) -> str:
    if geom.type == "box":
        hx, hy, hz = geom.size
        return f"<box {_attr('size', fmt_vec((2.0 * hx, 2.0 * hy, 2.0 * hz)))}/>"
    if geom.type == "cylinder":
        r, hl = geom.size
        return f"<cylinder {_attr('radius', fmt_float(r))} {_attr('length', fmt_float(2.0 * hl))}/>"
    if geom.type == "sphere":
        (r,) = geom.size
        return f"<sphere {_attr('radius', fmt_float(r))}/>"
    raise ValueError(f"unsupported BodyGeom type for URDF export: {geom.type!r}")


def _link_lines(
    body: Body,
    body_offset: Vec,
    *,
    include_visual: bool,
    include_collision: bool,
) -> list[str]:
    lines = [f"  <link {_attr('name', body.id)}>"]
    com_in_link = vadd(body.com, body_offset)
    ixx, iyy, izz, ixy, ixz, iyz = body.inertia
    lines.extend(
        [
            "    <inertial>",
            f"      <origin {_attr('xyz', fmt_vec(com_in_link))} {_attr('rpy', '0.0 0.0 0.0')}/>",
            f"      <mass {_attr('value', fmt_float(body.mass))}/>",
            "      <inertia "
            f"{_attr('ixx', fmt_float(ixx))} "
            f"{_attr('ixy', fmt_float(ixy))} "
            f"{_attr('ixz', fmt_float(ixz))} "
            f"{_attr('iyy', fmt_float(iyy))} "
            f"{_attr('iyz', fmt_float(iyz))} "
            f"{_attr('izz', fmt_float(izz))}/>",
            "    </inertial>",
        ]
    )

    for g in body.geoms:
        g_pos = vadd(g.pos, body_offset)
        g_rpy = quat_to_rpy(g.quat)
        geom_xml = _geometry_element(g)
        if include_visual:
            lines.extend(
                [
                    f"    <visual {_attr('name', g.name)}>",
                    f"      <origin {_attr('xyz', fmt_vec(g_pos))} {_attr('rpy', fmt_vec(g_rpy))}/>",
                    f"      <geometry>{geom_xml}</geometry>",
                    "    </visual>",
                ]
            )
        if include_collision:
            lines.extend(
                [
                    f"    <collision {_attr('name', g.name)}>",
                    f"      <origin {_attr('xyz', fmt_vec(g_pos))} {_attr('rpy', fmt_vec(g_rpy))}/>",
                    f"      <geometry>{geom_xml}</geometry>",
                    "    </collision>",
                ]
            )
    lines.append("  </link>")
    return lines


def _joint_limits(
    motors: tuple[MotorDrive, ...],
    joint_kind: JointKind,
    joint_range: tuple[float, float] | None,
) -> tuple[float | None, float | None, float, float] | None:
    """Return `(lower, upper, effort, velocity)` for URDF `<limit>`, or `None` if no `<limit>` is needed."""
    if joint_kind is JointKind.FIXED:
        return None
    effort = math.fsum(m.stall_torque for m in motors) if motors else UNACTUATED_LIMIT_EFFORT
    velocity = min(m.no_load_speed for m in motors) if motors else UNACTUATED_LIMIT_VELOCITY
    if joint_kind is JointKind.HINGE:
        if joint_range is not None:
            return (joint_range[0], joint_range[1], effort, velocity)
        if motors:
            return (None, None, effort, velocity)
        return None
    # JointKind.SLIDER -> prismatic: URDF requires lower, upper, effort, velocity
    if joint_range is not None:
        return (joint_range[0], joint_range[1], effort, velocity)
    return (-UNLIMITED_PRISMATIC_BOUND_M, UNLIMITED_PRISMATIC_BOUND_M, effort, velocity)


def _urdf_joint_type(kind: JointKind, joint_range: tuple[float, float] | None) -> str:
    if kind is JointKind.FIXED:
        return "fixed"
    if kind is JointKind.SLIDER:
        return "prismatic"
    return "revolute" if joint_range is not None else "continuous"


def _joint_lines(
    body: Body,
    parent_body_offset: Vec,
    drives: Drives,
) -> list[str]:
    assert body.parent is not None and body.joint is not None
    j = body.joint
    joint_pos_in_parent_body, joint_quat, _ = joint_frame_in_parent(body)
    # Parent link's frame is shifted by parent_body_offset relative to parent's Body frame.
    origin_xyz = vadd(joint_pos_in_parent_body, parent_body_offset)
    origin_rpy = quat_to_rpy(joint_quat)
    urdf_type = _urdf_joint_type(j.kind, j.range)

    lines = [
        f"  <joint {_attr('name', j.id)} {_attr('type', urdf_type)}>",
        f"    <parent {_attr('link', body.parent)}/>",
        f"    <child {_attr('link', body.id)}/>",
        f"    <origin {_attr('xyz', fmt_vec(origin_xyz))} {_attr('rpy', fmt_vec(origin_rpy))}/>",
    ]
    if j.kind is not JointKind.FIXED:
        axis = normalize_vec(j.axis)
        lines.append(f"    <axis {_attr('xyz', fmt_vec(axis))}/>")

    motors = tuple(m for m in drives.motors if m.joint == j.id)
    lim = _joint_limits(motors, j.kind, j.range)
    if lim is not None:
        lower, upper, effort, velocity = lim
        parts = []
        if lower is not None and upper is not None:
            parts.append(_attr("lower", fmt_float(lower)))
            parts.append(_attr("upper", fmt_float(upper)))
        parts.append(_attr("effort", fmt_float(effort)))
        parts.append(_attr("velocity", fmt_float(velocity)))
        lines.append(f"    <limit {' '.join(parts)}/>")

    spring = drives.spring(j.id)
    emf = drives.back_emf_damping(j.id)
    damping = spring.damping if spring is not None else emf
    if damping > 0.0:
        lines.append(f"    <dynamics {_attr('damping', fmt_float(damping))} {_attr('friction', '0.0')}/>")

    lines.append("  </joint>")
    return lines


def _transmission_lines(motor: MotorDrive) -> list[str]:
    return [
        f"  <transmission {_attr('name', f'{motor.actuator}_transmission')}>",
        "    <type>transmission_interface/SimpleTransmission</type>",
        f"    <joint {_attr('name', motor.joint)}>",
        "      <hardwareInterface>hardware_interface/EffortJointInterface</hardwareInterface>",
        "    </joint>",
        f"    <actuator {_attr('name', motor.actuator)}>",
        "      <mechanicalReduction>1.0</mechanicalReduction>",
        "    </actuator>",
        "  </transmission>",
    ]


def to_urdf_from_context(
    ctx: ExportContext,
    name: str = "kinetra",
    *,
    include_visual: bool = True,
    include_collision: bool = True,
    include_transmissions: bool = True,
) -> str:
    """Render deterministic URDF XML from an already-compiled `ExportContext`."""
    tree = ctx.tree
    drives = ctx.drives

    offsets: dict[str, Vec] = {}
    for b in tree.bodies:
        _, _, offset = joint_frame_in_parent(b)
        offsets[b.id] = offset

    lines = [
        '<?xml version="1.0" encoding="utf-8"?>',
        f"<!-- Kinetra URDF export | project_hash={ctx.project_hash} | planet={tree.planet.planet} -->",
        f"<robot {_attr('name', name)}>",
    ]

    for b in tree.bodies:
        lines.extend(
            _link_lines(
                b,
                offsets[b.id],
                include_visual=include_visual,
                include_collision=include_collision,
            )
        )

    for b in tree.bodies:
        if b.parent is not None and b.joint is not None:
            lines.extend(_joint_lines(b, offsets[b.parent], drives))

    if include_transmissions:
        for m in drives.motors:
            lines.extend(_transmission_lines(m))

    lines.extend(["</robot>", ""])
    return "\n".join(lines)


def to_urdf(
    project: Project,
    name: str = "kinetra",
    *,
    include_visual: bool = True,
    include_collision: bool = True,
    include_transmissions: bool = True,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> str:
    """Export `project` to deterministic URDF XML.

    Compiles `project` in canonical order (`build_body_tree` + `compile_drives`), refusing incomplete
    or invalid projects. Two projects with the same `project_hash` yield identical bytes.
    """
    ctx = prepare_export(project, cache=cache, bodies_directory=bodies_directory)
    return to_urdf_from_context(
        ctx,
        name=name,
        include_visual=include_visual,
        include_collision=include_collision,
        include_transmissions=include_transmissions,
    )


# --- Structured URDF parser for round-trip verification ---------------------------------------------------------------


@dataclass(frozen=True)
class UrdfGeom:
    """One parsed visual or collision primitive geometry."""

    name: str | None
    kind: str  # "box" | "cylinder" | "sphere"
    params: tuple[float, ...]
    xyz: Vec
    rpy: Vec


@dataclass(frozen=True)
class UrdfLink:
    """One parsed `<link>` with inertial and visual/collision geometry."""

    name: str
    mass: float
    com: Vec
    inertia: tuple[float, float, float, float, float, float]  # ixx, iyy, izz, ixy, ixz, iyz
    visuals: tuple[UrdfGeom, ...]
    collisions: tuple[UrdfGeom, ...]


@dataclass(frozen=True)
class UrdfJoint:
    """One parsed `<joint>`."""

    name: str
    kind: str
    parent: str
    child: str
    xyz: Vec
    rpy: Vec
    axis: Vec | None
    lower: float | None
    upper: float | None
    effort: float | None
    velocity: float | None
    damping: float | None


@dataclass(frozen=True)
class UrdfTransmission:
    """One parsed `<transmission>` mapping an actuator to a joint."""

    name: str
    joint: str
    actuator: str


@dataclass(frozen=True)
class UrdfModel:
    """Parsed URDF robot structure for round-trip inspection and verification."""

    name: str
    links: tuple[UrdfLink, ...]
    joints: tuple[UrdfJoint, ...]
    transmissions: tuple[UrdfTransmission, ...]

    def link(self, name: str) -> UrdfLink:
        return next(lk for lk in self.links if lk.name == name)

    def joint(self, name: str) -> UrdfJoint:
        return next(jt for jt in self.joints if jt.name == name)


def _parse_vec(text: str | None) -> Vec:
    if not text:
        return (0.0, 0.0, 0.0)
    vals = [clean_zero(float(x)) for x in text.split()]
    if len(vals) != 3:
        raise ValueError(f"expected 3 floats, got {text!r}")
    return (vals[0], vals[1], vals[2])


def _parse_geom_block(el: ET.Element) -> UrdfGeom:
    origin = el.find("origin")
    xyz = _parse_vec(origin.get("xyz") if origin is not None else None)
    rpy = _parse_vec(origin.get("rpy") if origin is not None else None)
    geom = el.find("geometry")
    if geom is None or len(geom) != 1:
        raise ValueError(f"URDF {el.tag} missing single <geometry> child")
    prim = geom[0]
    if prim.tag == "box":
        params = _parse_vec(prim.get("size"))
    elif prim.tag == "cylinder":
        params = (clean_zero(float(prim.attrib["radius"])), clean_zero(float(prim.attrib["length"])))
    elif prim.tag == "sphere":
        params = (clean_zero(float(prim.attrib["radius"])),)
    else:
        raise ValueError(f"unsupported URDF geometry primitive: {prim.tag!r}")
    return UrdfGeom(name=el.get("name"), kind=prim.tag, params=params, xyz=xyz, rpy=rpy)


def parse_urdf(xml_text: str) -> UrdfModel:
    """Parse a URDF XML string produced by `to_urdf` into a `UrdfModel`."""
    root = ET.fromstring(xml_text)
    if root.tag != "robot":
        raise ValueError(f"expected <robot> root element, got <{root.tag}>")
    robot_name = root.attrib["name"]

    links: list[UrdfLink] = []
    for lk in root.findall("link"):
        inertial = lk.find("inertial")
        if inertial is None:
            raise ValueError(f"link {lk.get('name')!r} missing <inertial>")
        origin = inertial.find("origin")
        com = _parse_vec(origin.get("xyz") if origin is not None else None)
        mass_el = inertial.find("mass")
        inertia_el = inertial.find("inertia")
        if mass_el is None or inertia_el is None:
            raise ValueError(f"link {lk.get('name')!r} missing <mass> or <inertia>")
        mass = clean_zero(float(mass_el.attrib["value"]))
        inertia = (
            clean_zero(float(inertia_el.attrib["ixx"])),
            clean_zero(float(inertia_el.attrib["iyy"])),
            clean_zero(float(inertia_el.attrib["izz"])),
            clean_zero(float(inertia_el.attrib["ixy"])),
            clean_zero(float(inertia_el.attrib["ixz"])),
            clean_zero(float(inertia_el.attrib["iyz"])),
        )
        visuals = tuple(_parse_geom_block(v) for v in lk.findall("visual"))
        collisions = tuple(_parse_geom_block(c) for c in lk.findall("collision"))
        links.append(UrdfLink(lk.attrib["name"], mass, com, inertia, visuals, collisions))

    joints: list[UrdfJoint] = []
    for jt in root.findall("joint"):
        parent_el = jt.find("parent")
        child_el = jt.find("child")
        if parent_el is None or child_el is None:
            raise ValueError(f"joint {jt.get('name')!r} missing <parent> or <child>")
        origin = jt.find("origin")
        xyz = _parse_vec(origin.get("xyz") if origin is not None else None)
        rpy = _parse_vec(origin.get("rpy") if origin is not None else None)
        axis_el = jt.find("axis")
        axis = _parse_vec(axis_el.get("xyz")) if axis_el is not None else None
        lim_el = jt.find("limit")
        lower = clean_zero(float(lim_el.attrib["lower"])) if lim_el is not None and "lower" in lim_el.attrib else None
        upper = clean_zero(float(lim_el.attrib["upper"])) if lim_el is not None and "upper" in lim_el.attrib else None
        effort = clean_zero(float(lim_el.attrib["effort"])) if lim_el is not None and "effort" in lim_el.attrib else None
        velocity = clean_zero(float(lim_el.attrib["velocity"])) if lim_el is not None and "velocity" in lim_el.attrib else None
        dyn_el = jt.find("dynamics")
        damping = clean_zero(float(dyn_el.attrib["damping"])) if dyn_el is not None and "damping" in dyn_el.attrib else None
        joints.append(
            UrdfJoint(
                name=jt.attrib["name"],
                kind=jt.attrib["type"],
                parent=parent_el.attrib["link"],
                child=child_el.attrib["link"],
                xyz=xyz,
                rpy=rpy,
                axis=axis,
                lower=lower,
                upper=upper,
                effort=effort,
                velocity=velocity,
                damping=damping,
            )
        )

    transmissions: list[UrdfTransmission] = []
    for tr in root.findall("transmission"):
        jt_el = tr.find("joint")
        act_el = tr.find("actuator")
        if jt_el is None or act_el is None:
            raise ValueError(f"transmission {tr.get('name')!r} missing <joint> or <actuator>")
        transmissions.append(
            UrdfTransmission(
                name=tr.attrib["name"],
                joint=jt_el.attrib["name"],
                actuator=act_el.attrib["name"],
            )
        )

    return UrdfModel(
        name=robot_name,
        links=tuple(links),
        joints=tuple(joints),
        transmissions=tuple(transmissions),
    )
