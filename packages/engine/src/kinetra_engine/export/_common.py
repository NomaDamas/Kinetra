"""Shared geometry, frame, and compilation helpers for K-05 robotics exporters (URDF, USD, LeRobot).

All exporters read the canonical `BodyTree` (`build_body_tree`) and `Drives` (`compile_drives`) so that
every format preserves the exact mass, centre of mass, inertia tensor, joint topology, actuator limits,
and planet constants from `data/bodies` with zero hardcoded gravity or fabricated values.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from pathlib import Path

from kinetra_core import Project, canonical_order, project_hash

from ..compiler import Body, BodyTree, Drives, MotorDrive, build_body_tree, compile_drives
from ..compiler.bodytree import Quat, Vec, mv, qconj, qmul, qnorm, rot, vadd, vsub
from ..parts import PartCache


@dataclass(frozen=True)
class ExportContext:
    """Compiled project data shared across URDF, USD, and LeRobot exporters."""

    project: Project
    project_hash: str
    tree: BodyTree
    drives: Drives

    def motors_for_joint(self, joint_id: str) -> tuple[MotorDrive, ...]:
        return tuple(m for m in self.drives.motors if m.joint == joint_id)


def prepare_export(
    project: Project,
    *,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
) -> ExportContext:
    """Compile `project` in canonical order into an `ExportContext`.

    Refuses incomplete projects (`ProjectIncomplete`) and invalid assemblies (`CompileError`).
    """
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    tree = build_body_tree(ordered, cache=cache, bodies_directory=bodies_directory)
    drives = compile_drives(tree)
    return ExportContext(project=ordered, project_hash=digest, tree=tree, drives=drives)


def clean_zero(v: float) -> float:
    """Canonicalize negative zero (`-0.0`) to `0.0`."""
    x = float(v)
    return 0.0 if x == 0.0 else x


def fmt_float(v: float) -> str:
    """Deterministic shortest round-trip IEEE-754 decimal string (no `-0.0`)."""
    return repr(clean_zero(v))


def fmt_vec(values: tuple[float, ...] | list[float]) -> str:
    """Space-separated deterministic float string."""
    return " ".join(fmt_float(v) for v in values)


def quat_to_rpy(q: Quat) -> Vec:
    """Unit quaternion `(w, x, y, z)` to URDF intrinsic ZYX / extrinsic XYZ `(roll, pitch, yaw)` [rad].

    Satisfies `R_z(yaw) @ R_y(pitch) @ R_x(roll) == rot(q)`.
    """
    w, x, y, z = qnorm(q)
    # sin(pitch) = 2 * (w*y - z*x)
    sinp = 2.0 * (w * y - z * x)
    if sinp >= 1.0 - 1e-12:
        pitch = math.pi / 2.0
        roll = 0.0
        yaw = -2.0 * math.atan2(x, w)
    elif sinp <= -1.0 + 1e-12:
        pitch = -math.pi / 2.0
        roll = 0.0
        yaw = 2.0 * math.atan2(x, w)
    else:
        pitch = math.asin(sinp)
        roll = math.atan2(2.0 * (w * x + y * z), 1.0 - 2.0 * (x * x + y * y))
        yaw = math.atan2(2.0 * (w * z + x * y), 1.0 - 2.0 * (y * y + z * z))
    return (clean_zero(roll), clean_zero(pitch), clean_zero(yaw))


def rpy_to_quat(rpy: Vec) -> Quat:
    """URDF `(roll, pitch, yaw)` [rad] to unit quaternion `(w, x, y, z)`."""
    r, p, y = rpy
    cr, sr = math.cos(r / 2.0), math.sin(r / 2.0)
    cp, sp = math.cos(p / 2.0), math.sin(p / 2.0)
    cy, sy = math.cos(y / 2.0), math.sin(y / 2.0)
    return qnorm(
        (
            cr * cp * cy + sr * sp * sy,
            sr * cp * cy - cr * sp * sy,
            cr * sp * cy + sr * cp * sy,
            cr * cp * sy - sr * sp * cy,
        )
    )


def normalize_vec(v: Vec) -> Vec:
    """Return unit vector along `v`, or `(0.0, 0.0, 0.0)` for a zero vector."""
    n = math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])
    if n == 0.0:
        return (0.0, 0.0, 0.0)
    return (clean_zero(v[0] / n), clean_zero(v[1] / n), clean_zero(v[2] / n))


def joint_frame_in_parent(body: Body) -> tuple[Vec, Quat, Vec]:
    """Compute URDF/USD joint frame for `body` relative to its parent link frame.

    In `BodyTree`, a child body `b` has pose `(b.pos, b.quat)` relative to its parent,
    and `b.joint.pos` is the joint anchor expressed in `b`'s frame.

    In URDF, the joint origin lies at the joint anchor and is the child link's frame origin.
    To preserve exact child geometry/inertia placement when `b.joint.pos != (0, 0, 0)`:
      - `joint_pos_in_parent = b.pos + R(b.quat) @ b.joint.pos`
      - `joint_quat_in_parent = b.quat` (same orientation as child body)
      - `body_origin_in_joint = -b.joint.pos` (translation of `Body` origin inside the child link's joint frame)

    For a root body (`b.joint is None`), `joint_pos_in_parent = b.pos`, `joint_quat_in_parent = b.quat`,
    and `body_origin_in_joint = (0, 0, 0)`.
    """
    if body.joint is None:
        return body.pos, body.quat, (0.0, 0.0, 0.0)
    jp = body.joint.pos
    joint_pos = vadd(body.pos, mv(rot(body.quat), jp))
    offset = (clean_zero(-jp[0]), clean_zero(-jp[1]), clean_zero(-jp[2]))
    return (
        (clean_zero(joint_pos[0]), clean_zero(joint_pos[1]), clean_zero(joint_pos[2])),
        qnorm(body.quat),
        offset,
    )


def world_poses(tree: BodyTree) -> dict[str, tuple[Vec, Quat]]:
    """Compute world `(pos, quat)` for every body in `tree` (parents before children)."""
    poses: dict[str, tuple[Vec, Quat]] = {}
    for b in tree.bodies:
        if b.parent is None:
            poses[b.id] = (b.pos, qnorm(b.quat))
        else:
            tp, qp = poses[b.parent]
            poses[b.id] = (vadd(tp, mv(rot(qp), b.pos)), qnorm(qmul(qp, b.quat)))
    return poses


def inertia_is_symmetric_and_valid(inertia: tuple[float, float, float, float, float, float]) -> bool:
    """Check positive diagonal and finiteness for `(ixx, iyy, izz, ixy, ixz, iyz)`."""
    ixx, iyy, izz, ixy, ixz, iyz = inertia
    return all(math.isfinite(x) for x in inertia) and ixx > 0.0 and iyy > 0.0 and izz > 0.0


def relative_transform(
    parent_pos: Vec, parent_quat: Quat, child_pos: Vec, child_quat: Quat
) -> tuple[Vec, Quat]:
    """Transform of child relative to parent."""
    rp = rot(parent_quat)
    dp = vsub(child_pos, parent_pos)
    rel_pos = (
        rp[0][0] * dp[0] + rp[1][0] * dp[1] + rp[2][0] * dp[2],
        rp[0][1] * dp[0] + rp[1][1] * dp[1] + rp[2][1] * dp[2],
        rp[0][2] * dp[0] + rp[1][2] * dp[1] + rp[2][2] * dp[2],
    )
    rel_quat = qnorm(qmul(qconj(parent_quat), child_quat))
    return rel_pos, rel_quat
