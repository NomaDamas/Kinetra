"""Deterministic USD ASCII (`.usda`) scene exporter for a `Project` (K-05).

    to_usda(project, name="kinetra", *, include_terrain=True, cache=None, bodies_directory=None) -> str

Pure Python, zero external USD SDK dependency, targeting OpenUSD `UsdPhysics` + `UsdGeom`:

- **Layer metadata**: `#usda 1.0`, `upAxis = "Z"`, `metersPerUnit = 1`, `defaultPrim = <sanitized name>`,
  and `customLayerData` carrying `kinetraProjectHash` and `kinetraPlanet`.
- **PhysicsScene**: `def PhysicsScene "PhysicsScene"` with `physics:gravityDirection = (0, 0, -1)` and
  `physics:gravityMagnitude` read directly from `tree.planet.gravity.value` (`data/bodies`, never hardcoded).
- **Rigid bodies & geometry**: flat Xform prims under `/<root>/Links/<link>` with `PhysicsRigidBodyAPI`
  and `PhysicsMassAPI` (`physics:mass`, `physics:centerOfMass`, `physics:diagonalInertia`,
  `physics:principalAxes`), each holding `Cube`, `Cylinder` (`axis = "Z"`), or `Sphere` child prims with
  `PhysicsCollisionAPI` converted from `BodyGeom`.
- **Joints**: under `/<root>/Joints/<joint>`, `PhysicsRevoluteJoint`, `PhysicsPrismaticJoint`, or
  `PhysicsFixedJoint` referencing `physics:body0` (parent link) and `physics:body1` (child link), with
  exact local poses `physics:localPos0`/`localRot0` and `physics:localPos1`/`localRot1`, canonical axis
  (`X`/`Y`/`Z` or arbitrary axis rotated into joint frame), travel limits (degrees for revolute per
  UsdPhysics spec, metres for prismatic), and `PhysicsDriveAPI` where motors or spring-dampers act.
- **Terrain**: optional `/<root>/Terrain` with ground plane marker and `step` (`Cube`) / `ramp` (`Mesh`)
  static collision prims from `tree.terrain`.
- **Determinism**: identical `project_hash` produces byte-for-byte identical `.usda` text.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

from kinetra_core import JointKind, Project

from ..compiler import Body, BodyGeom, Drives, TerrainGeom
from ..compiler.bodytree import Mat, Quat, Vec, mv, qconj, qmul, qnorm, rot, vadd
from ..parts import PartCache
from ._common import (
    ExportContext,
    clean_zero,
    fmt_float,
    joint_frame_in_parent,
    normalize_vec,
    prepare_export,
    world_poses,
)

_IDENT_INVALID = re.compile(r"[^A-Za-z0-9_]")


def usd_identifier(raw: str) -> str:
    """Convert any Kinetra id into a valid USD prim identifier (`[A-Za-z_][A-Za-z0-9_]*`)."""
    cleaned = _IDENT_INVALID.sub("_", raw)
    if not cleaned or cleaned[0].isdigit():
        cleaned = f"_{cleaned}"
    return cleaned


def _usd_str(s: str) -> str:
    escaped = s.replace("\\", "\\\\").replace('"', '\\"')
    return f'"{escaped}"'


def _usd_vec3(v: Vec) -> str:
    return f"({fmt_float(v[0])}, {fmt_float(v[1])}, {fmt_float(v[2])})"


def _usd_quat(q: Quat) -> str:
    qn = qnorm(q)
    return f"({fmt_float(qn[0])}, {fmt_float(qn[1])}, {fmt_float(qn[2])}, {fmt_float(qn[3])})"


def _jacobi_symmetric_eigen(
    ixx: float, iyy: float, izz: float, ixy: float, ixz: float, iyz: float
) -> tuple[Vec, Quat]:
    """Diagonalise a 3x3 symmetric inertia tensor into `(diagonal_inertia, principal_axes_quat)`.

    Uses deterministic cyclic Jacobi rotations so no external linear algebra library is needed and
    principal axes form a right-handed orthonormal frame (`det(V) = +1`).
    """
    a = [
        [float(ixx), float(ixy), float(ixz)],
        [float(ixy), float(iyy), float(iyz)],
        [float(ixz), float(iyz), float(izz)],
    ]
    v = [
        [1.0, 0.0, 0.0],
        [0.0, 1.0, 0.0],
        [0.0, 0.0, 1.0],
    ]

    for _ in range(32):
        # Find largest off-diagonal entry deterministically
        p, q_idx = 0, 1
        max_val = abs(a[0][1])
        for i, j in ((0, 2), (1, 2)):
            if abs(a[i][j]) > max_val:
                max_val = abs(a[i][j])
                p, q_idx = i, j
        if max_val <= 1e-15:
            break
        app, aqq, apq = a[p][p], a[q_idx][q_idx], a[p][q_idx]
        tau = (aqq - app) / (2.0 * apq)
        t = (1.0 / (tau + math.sqrt(1.0 + tau * tau))) if tau >= 0.0 else (-1.0 / (-tau + math.sqrt(1.0 + tau * tau)))
        c = 1.0 / math.sqrt(1.0 + t * t)
        s = t * c

        a[p][p] = app - t * apq
        a[q_idx][q_idx] = aqq + t * apq
        a[p][q_idx] = 0.0
        a[q_idx][p] = 0.0
        for r in range(3):
            if r != p and r != q_idx:
                arp, arq = a[r][p], a[r][q_idx]
                a[r][p] = a[p][r] = c * arp - s * arq
                a[r][q_idx] = a[q_idx][r] = s * arp + c * arq
        for r in range(3):
            vrp, vrq = v[r][p], v[r][q_idx]
            v[r][p] = c * vrp - s * vrq
            v[r][q_idx] = s * vrp + c * vrq

    # Ensure right-handed eigenvector matrix (det = +1)
    det = (
        v[0][0] * (v[1][1] * v[2][2] - v[1][2] * v[2][1])
        - v[0][1] * (v[1][0] * v[2][2] - v[1][2] * v[2][0])
        + v[0][2] * (v[1][0] * v[2][1] - v[1][1] * v[2][0])
    )
    if det < 0.0:
        for r in range(3):
            v[r][2] = -v[r][2]

    diag = (clean_zero(a[0][0]), clean_zero(a[1][1]), clean_zero(a[2][2]))
    quat = _mat_to_quat(
        (
            (v[0][0], v[0][1], v[0][2]),
            (v[1][0], v[1][1], v[1][2]),
            (v[2][0], v[2][1], v[2][2]),
        )
    )
    return diag, quat


def _mat_to_quat(m: Mat) -> Quat:
    """Convert right-handed 3x3 rotation matrix to canonical unit quaternion `(w, x, y, z)` with `w >= 0`."""
    tr = m[0][0] + m[1][1] + m[2][2]
    if tr > 0.0:
        s = 2.0 * math.sqrt(tr + 1.0)
        w = 0.25 * s
        x = (m[2][1] - m[1][2]) / s
        y = (m[0][2] - m[2][0]) / s
        z = (m[1][0] - m[0][1]) / s
    elif m[0][0] > m[1][1] and m[0][0] > m[2][2]:
        s = 2.0 * math.sqrt(1.0 + m[0][0] - m[1][1] - m[2][2])
        w = (m[2][1] - m[1][2]) / s
        x = 0.25 * s
        y = (m[0][1] + m[1][0]) / s
        z = (m[0][2] + m[2][0]) / s
    elif m[1][1] > m[2][2]:
        s = 2.0 * math.sqrt(1.0 + m[1][1] - m[0][0] - m[2][2])
        w = (m[0][2] - m[2][0]) / s
        x = (m[0][1] + m[1][0]) / s
        y = 0.25 * s
        z = (m[1][2] + m[2][1]) / s
    else:
        s = 2.0 * math.sqrt(1.0 + m[2][2] - m[0][0] - m[1][1])
        w = (m[1][0] - m[0][1]) / s
        x = (m[0][2] + m[2][0]) / s
        y = (m[1][2] + m[2][1]) / s
        z = 0.25 * s
    qn = qnorm((w, x, y, z))
    # Canonical sign: first non-zero component positive
    for c in qn:
        if abs(c) > 1e-12:
            if c < 0.0:
                qn = (-qn[0], -qn[1], -qn[2], -qn[3])
            break
    return (clean_zero(qn[0]), clean_zero(qn[1]), clean_zero(qn[2]), clean_zero(qn[3]))


def _quat_from_z_to(axis: Vec) -> Quat:
    """Shortest rotation quaternion mapping local `(0, 0, 1)` to unit vector `axis`."""
    ax, ay, az = normalize_vec(axis)
    if ax == 0.0 and ay == 0.0 and az == 0.0:
        return (1.0, 0.0, 0.0, 0.0)
    dot = az
    if dot >= 1.0 - 1e-12:
        return (1.0, 0.0, 0.0, 0.0)
    if dot <= -1.0 + 1e-12:
        # 180 deg rotation about +X
        return (0.0, 1.0, 0.0, 0.0)
    # cross((0, 0, 1), (ax, ay, az)) = (-ay, ax, 0)
    return qnorm((1.0 + dot, -ay, ax, 0.0))


def _geom_prim_lines(g: BodyGeom, idx: int, pad: str) -> list[str]:
    prim_name = usd_identifier(f"geom_{idx}_{g.instance}_{g.proxy_geom}")
    if g.type == "box":
        hx, hy, hz = g.size
        lines = [
            f'{pad}def Cube "{prim_name}" (',
            f'{pad}    prepend apiSchemas = ["PhysicsCollisionAPI"]',
            f"{pad})",
            f"{pad}{{",
            f'{pad}    custom string kinetra:geomName = {_usd_str(g.name)}',
            f"{pad}    double size = 2.0",
            f"{pad}    double3 xformOp:translate = {_usd_vec3(g.pos)}",
            f"{pad}    quatd xformOp:orient = {_usd_quat(g.quat)}",
            f"{pad}    double3 xformOp:scale = {_usd_vec3((hx, hy, hz))}",
            f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]',
            f"{pad}}}",
        ]
        return lines
    if g.type == "cylinder":
        r, hl = g.size
        lines = [
            f'{pad}def Cylinder "{prim_name}" (',
            f'{pad}    prepend apiSchemas = ["PhysicsCollisionAPI"]',
            f"{pad})",
            f"{pad}{{",
            f'{pad}    custom string kinetra:geomName = {_usd_str(g.name)}',
            f'{pad}    uniform token axis = "Z"',
            f"{pad}    double radius = {fmt_float(r)}",
            f"{pad}    double height = {fmt_float(2.0 * hl)}",
            f"{pad}    double3 xformOp:translate = {_usd_vec3(g.pos)}",
            f"{pad}    quatd xformOp:orient = {_usd_quat(g.quat)}",
            f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
            f"{pad}}}",
        ]
        return lines
    if g.type == "sphere":
        (r,) = g.size
        lines = [
            f'{pad}def Sphere "{prim_name}" (',
            f'{pad}    prepend apiSchemas = ["PhysicsCollisionAPI"]',
            f"{pad})",
            f"{pad}{{",
            f'{pad}    custom string kinetra:geomName = {_usd_str(g.name)}',
            f"{pad}    double radius = {fmt_float(r)}",
            f"{pad}    double3 xformOp:translate = {_usd_vec3(g.pos)}",
            f"{pad}    quatd xformOp:orient = {_usd_quat(g.quat)}",
            f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
            f"{pad}}}",
        ]
        return lines
    raise ValueError(f"unsupported BodyGeom type for USD export: {g.type!r}")


def _link_prim_lines(body: Body, w_pos: Vec, w_quat: Quat, pad: str) -> list[str]:
    prim_name = usd_identifier(body.id)
    ixx, iyy, izz, ixy, ixz, iyz = body.inertia
    diag, principal_q = _jacobi_symmetric_eigen(ixx, iyy, izz, ixy, ixz, iyz)
    lines = [
        f'{pad}def Xform "{prim_name}" (',
        f'{pad}    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]',
        f"{pad})",
        f"{pad}{{",
        f'{pad}    custom string kinetra:bodyId = {_usd_str(body.id)}',
        f"{pad}    double3 xformOp:translate = {_usd_vec3(w_pos)}",
        f"{pad}    quatd xformOp:orient = {_usd_quat(w_quat)}",
        f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
        f"{pad}    float physics:mass = {fmt_float(body.mass)}",
        f"{pad}    point3f physics:centerOfMass = {_usd_vec3(body.com)}",
        f"{pad}    float3 physics:diagonalInertia = {_usd_vec3(diag)}",
        f"{pad}    quatf physics:principalAxes = {_usd_quat(principal_q)}",
    ]
    for idx, g in enumerate(body.geoms):
        lines.extend(_geom_prim_lines(g, idx, pad + "    "))
    lines.append(f"{pad}}}")
    return lines


def _joint_prim_lines(body: Body, root_prim: str, drives: Drives, pad: str) -> list[str]:
    assert body.parent is not None and body.joint is not None
    j = body.joint
    prim_name = usd_identifier(j.id)
    parent_path = f"/{root_prim}/Links/{usd_identifier(body.parent)}"
    child_path = f"/{root_prim}/Links/{usd_identifier(body.id)}"

    local_pos0, joint_q_in_parent, _ = joint_frame_in_parent(body)
    local_pos1 = j.pos

    if j.kind is JointKind.FIXED:
        usd_type = "PhysicsFixedJoint"
        local_rot0 = joint_q_in_parent
        local_rot1: Quat = (1.0, 0.0, 0.0, 0.0)
        api_schemas: list[str] = []
    else:
        usd_type = "PhysicsRevoluteJoint" if j.kind is JointKind.HINGE else "PhysicsPrismaticJoint"
        # Align local joint +Z to j.axis (expressed in child body frame) so `physics:axis = "Z"` is exact for any axis.
        q_axis = _quat_from_z_to(j.axis)
        local_rot1 = q_axis
        local_rot0 = qnorm(qmul(joint_q_in_parent, q_axis))
        motors = tuple(m for m in drives.motors if m.joint == j.id)
        spring = drives.spring(j.id)
        api_schemas = []
        if motors:
            api_schemas.append("PhysicsDriveAPI:angular")
        elif spring is not None:
            api_schemas.append("PhysicsDriveAPI:linear")

    header = f'{pad}def {usd_type} "{prim_name}"'
    if api_schemas:
        joined = ", ".join(_usd_str(s) for s in api_schemas)
        lines = [
            f"{header} (",
            f"{pad}    prepend apiSchemas = [{joined}]",
            f"{pad})",
            f"{pad}{{",
        ]
    else:
        lines = [f"{header}", f"{pad}{{"]

    lines.extend(
        [
            f'{pad}    custom string kinetra:jointId = {_usd_str(j.id)}',
            f"{pad}    rel physics:body0 = <{parent_path}>",
            f"{pad}    rel physics:body1 = <{child_path}>",
            f"{pad}    point3f physics:localPos0 = {_usd_vec3(local_pos0)}",
            f"{pad}    quatf physics:localRot0 = {_usd_quat(local_rot0)}",
            f"{pad}    point3f physics:localPos1 = {_usd_vec3(local_pos1)}",
            f"{pad}    quatf physics:localRot1 = {_usd_quat(local_rot1)}",
        ]
    )

    if j.kind is not JointKind.FIXED:
        lines.append(f'{pad}    uniform token physics:axis = "Z"')
        if j.range is not None:
            if j.kind is JointKind.HINGE:
                # UsdPhysicsRevoluteJoint limits are in degrees.
                lo_deg = math.degrees(j.range[0])
                hi_deg = math.degrees(j.range[1])
                lines.append(f"{pad}    float physics:lowerLimit = {fmt_float(lo_deg)}")
                lines.append(f"{pad}    float physics:upperLimit = {fmt_float(hi_deg)}")
            else:
                lines.append(f"{pad}    float physics:lowerLimit = {fmt_float(j.range[0])}")
                lines.append(f"{pad}    float physics:upperLimit = {fmt_float(j.range[1])}")

        motors = tuple(m for m in drives.motors if m.joint == j.id)
        if motors:
            max_force = math.fsum(m.stall_torque for m in motors)
            emf = drives.back_emf_damping(j.id)
            lines.extend(
                [
                    f'{pad}    uniform token drive:angular:physics:type = "force"',
                    f"{pad}    float drive:angular:physics:maxForce = {fmt_float(max_force)}",
                    f"{pad}    float drive:angular:physics:damping = {fmt_float(emf)}",
                    f"{pad}    float drive:angular:physics:stiffness = 0.0",
                ]
            )
        else:
            spring = drives.spring(j.id)
            if spring is not None:
                lines.extend(
                    [
                        f'{pad}    uniform token drive:linear:physics:type = "force"',
                        f"{pad}    float drive:linear:physics:stiffness = {fmt_float(spring.stiffness)}",
                        f"{pad}    float drive:linear:physics:damping = {fmt_float(spring.damping)}",
                    ]
                )

    lines.append(f"{pad}}}")
    return lines


def _terrain_prim_lines(t: TerrainGeom, pad: str) -> list[str]:
    prim_name = usd_identifier(t.prop)
    if t.type == "box":
        hx, hy, hz = t.size
        return [
            f'{pad}def Cube "{prim_name}" (',
            f'{pad}    prepend apiSchemas = ["PhysicsCollisionAPI"]',
            f"{pad})",
            f"{pad}{{",
            f'{pad}    custom string kinetra:propId = {_usd_str(t.prop)}',
            f"{pad}    double size = 2.0",
            f"{pad}    double3 xformOp:translate = {_usd_vec3(t.pos)}",
            f"{pad}    quatd xformOp:orient = {_usd_quat(t.quat)}",
            f"{pad}    double3 xformOp:scale = {_usd_vec3((hx, hy, hz))}",
            f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]',
            f"{pad}}}",
        ]
    # Ramp wedge: 6 vertices (3 on y = -w/2: indices 0,1,2; 3 on y = +w/2: indices 3,4,5)
    # Faces: bottom (0,3,4,1), back (1,4,5,2), slope (0,2,5,3), right side y=-w/2 (0,1,2), left side y=+w/2 (3,5,4)
    pts = ", ".join(_usd_vec3(v) for v in t.vertices)
    return [
        f'{pad}def Mesh "{prim_name}" (',
        f'{pad}    prepend apiSchemas = ["PhysicsCollisionAPI"]',
        f"{pad})",
        f"{pad}{{",
        f'{pad}    custom string kinetra:propId = {_usd_str(t.prop)}',
        f"{pad}    int[] faceVertexCounts = [4, 4, 4, 3, 3]",
        f"{pad}    int[] faceVertexIndices = [0, 3, 4, 1, 1, 4, 5, 2, 0, 2, 5, 3, 0, 1, 2, 3, 5, 4]",
        f"{pad}    point3f[] points = [{pts}]",
        f"{pad}    double3 xformOp:translate = {_usd_vec3(t.pos)}",
        f"{pad}    quatd xformOp:orient = {_usd_quat(t.quat)}",
        f'{pad}    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient"]',
        f"{pad}}}",
    ]


def to_usda_from_context(
    ctx: ExportContext,
    name: str = "kinetra",
    *,
    include_terrain: bool = True,
) -> str:
    """Render deterministic USD ASCII (`.usda`) scene text from `ExportContext`."""
    tree = ctx.tree
    drives = ctx.drives
    root_prim = usd_identifier(name)
    poses = world_poses(tree)

    lines = [
        "#usda 1.0",
        "(",
        f"    defaultPrim = {_usd_str(root_prim)}",
        "    metersPerUnit = 1",
        '    upAxis = "Z"',
        "    customLayerData = {",
        f"        string kinetraPlanet = {_usd_str(tree.planet.planet)}",
        f"        string kinetraProjectHash = {_usd_str(ctx.project_hash)}",
        '        string kinetraCoordinateFrame = "right-handed, +Z up"',
        "    }",
        ")",
        "",
        f'def Xform "{root_prim}"',
        "{",
        '    def PhysicsScene "PhysicsScene"',
        "    {",
        "        vector3f physics:gravityDirection = (0.0, 0.0, -1.0)",
        f"        float physics:gravityMagnitude = {fmt_float(tree.planet.gravity.value)}",
        "    }",
        "",
        '    def Scope "Links"',
        "    {",
    ]

    for b in tree.bodies:
        w_pos, w_quat = poses[b.id]
        lines.extend(_link_prim_lines(b, w_pos, w_quat, "        "))

    lines.extend(
        [
            "    }",
            "",
            '    def Scope "Joints"',
            "    {",
        ]
    )

    for b in tree.bodies:
        if b.parent is not None and b.joint is not None:
            lines.extend(_joint_prim_lines(b, root_prim, drives, "        "))

    lines.append("    }")

    if include_terrain and tree.terrain:
        lines.extend(
            [
                "",
                '    def Scope "Terrain"',
                "    {",
            ]
        )
        for t in tree.terrain:
            lines.extend(_terrain_prim_lines(t, "        "))
        lines.append("    }")

    lines.extend(["}", ""])
    return "\n".join(lines)


def to_usda(
    project: Project,
    name: str = "kinetra",
    *,
    include_terrain: bool = True,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> str:
    """Export `project` to deterministic USD ASCII (`.usda`) with `UsdPhysics` and `UsdGeom`."""
    ctx = prepare_export(project, cache=cache, bodies_directory=bodies_directory)
    return to_usda_from_context(ctx, name=name, include_terrain=include_terrain)
