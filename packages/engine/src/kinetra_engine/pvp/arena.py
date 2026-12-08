"""Combining two validated `Project` designs into one MuJoCo PvP arena scene (`kinetra_engine.pvp.arena`).

Why a dedicated arena compiler rather than merging two `Project` JSONs into one `DesignSpec`:
- `build_body_tree` enforces that a single `Project` is one connected assembly (`CompileErrorCode.NOT_ONE_PIECE`)
  and places a single root body per project.
- A 2-player PvP arena contains TWO independent assemblies (each validated by `require_complete` and
  `build_body_tree` on its own first!) sharing one planet (`data/bodies`), one ground plane, and one
  MuJoCo physics world so they collide, ram, and transfer impulse to break each other's breakable joints.

Namespacing & determinism:
- Player 1 entities are prefixed with `p1-`, Player 2 entities with `p2-` (valid under `ID_PATTERN`).
- Every identifier (instance, body, joint, actuator, part, material, schedule entry) is strictly owned
  by one `PlayerSlot`, preventing ID collisions and enabling exact per-player routing & break attribution.
- Both designs' AABBs are computed from their compiled `CollisionProxy` geoms in world space; spawn
  transforms (`dx`, `dy`, `yaw_rad`) are chosen or validated so the horizontal clearance between the
  two designs is strictly `>= min_spawn_clearance_m` (no initial overlap or interpenetration).
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from kinetra_core import (
    ActuatorKind,
    BlockedOperation,
    DesignSpec,
    Project,
    require_complete,
)
from kinetra_engine.compiler import (
    Body,
    BodyGeom,
    BodyJoint,
    BodyTree,
    CompiledInstance,
    CompiledThruster,
    Drag,
    Drives,
    JointSpring,
    MotorDrive,
    Opening,
    PropellantStore,
    SeparatorJoint,
    ThrustModel,
    build_body_tree,
    compile_drag,
    compile_drives,
    compile_thrust,
    separator_joints,
)
from kinetra_engine.compiler.bodytree import Quat, Vec, mv, qmul, qnorm, rot, vadd
from kinetra_engine.parts import PartCache

from .models import DEFAULT_SPAWN_CLEARANCE_M, PlayerSlot, PvpError, SpawnTransform

_PREFIX: dict[PlayerSlot, str] = {
    PlayerSlot.P1: "p1-",
    PlayerSlot.P2: "p2-",
}

_MAX_ID_LEN = 64


@dataclass(frozen=True)
class _Aabb2D:
    min_x: float
    max_x: float
    min_y: float
    max_y: float

    @property
    def center_x(self) -> float:
        return 0.5 * (self.min_x + self.max_x)

    @property
    def center_y(self) -> float:
        return 0.5 * (self.min_y + self.max_y)

    @property
    def span_x(self) -> float:
        return self.max_x - self.min_x

    @property
    def span_y(self) -> float:
        return self.max_y - self.min_y


@dataclass(frozen=True)
class ArenaScene:
    """Combined 2-player MuJoCo arena ready for stepping in `PvpArenaSession`."""

    planet: str
    tree: BodyTree
    thrust: ThrustModel
    drives: Drives
    drag: Drag
    separators: dict[str, SeparatorJoint]
    p1_spawn: SpawnTransform
    p2_spawn: SpawnTransform
    spawn_clearance_m: float
    # Ownership & channel/joint reverse lookup tables
    body_owner: dict[str, PlayerSlot]
    joint_owner: dict[str, PlayerSlot]
    joint_original_id: dict[str, str]
    actuator_owner: dict[str, PlayerSlot]
    actuator_kinds: dict[str, ActuatorKind]
    actuator_original_id: dict[str, str]
    player_channels: dict[PlayerSlot, dict[str, str]]
    """`player_channels[slot][original_channel] -> arena_channel`."""
    player_separators: dict[PlayerSlot, dict[str, str]]
    """`player_separators[slot][original_separator] -> arena_separator`."""
    separator_owner: dict[str, PlayerSlot]


def _prefix_id(slot: PlayerSlot, ident: str) -> str:
    prefixed = _PREFIX[slot] + ident
    if len(prefixed) > _MAX_ID_LEN:
        raise PvpError(
            f"{slot.value} identifier {ident!r} exceeds { _MAX_ID_LEN - len(_PREFIX[slot]) } chars "
            f"once namespaced as {prefixed!r}"
        )
    return prefixed


def _yaw_quat(yaw_rad: float) -> Quat:
    half = 0.5 * yaw_rad
    return (math.cos(half), 0.0, 0.0, math.sin(half))


def _rotate_z(v: Vec, yaw_rad: float) -> Vec:
    if yaw_rad == 0.0:
        return v
    c, s = math.cos(yaw_rad), math.sin(yaw_rad)
    return (c * v[0] - s * v[1], s * v[0] + c * v[1], v[2])


def _transform_point(p: Vec, tr: SpawnTransform) -> Vec:
    rx, ry, rz = _rotate_z(p, tr.yaw_rad)
    return (rx + tr.dx, ry + tr.dy, rz)


def _transform_quat(q: Quat, tr: SpawnTransform) -> Quat:
    if tr.yaw_rad == 0.0:
        return q
    return qnorm(qmul(_yaw_quat(tr.yaw_rad), q))


def _geom_world_aabb2d(geom: BodyGeom, body_pos: Vec, body_quat: Quat, tr: SpawnTransform) -> _Aabb2D:
    """Exact horizontal (x, y) AABB of one proxy geom after applying `tr`."""
    world_body_pos = _transform_point(body_pos, tr)
    world_body_quat = _transform_quat(body_quat, tr)
    r_body = rot(world_body_quat)
    geom_pos = vadd(world_body_pos, mv(r_body, geom.pos))
    geom_quat = qnorm(qmul(world_body_quat, geom.quat))
    r_geom = rot(geom_quat)

    if geom.type == "sphere":
        rad = geom.size[0]
        ex, ey = rad, rad
    elif geom.type == "box":
        hx, hy, hz = geom.size[0], geom.size[1], geom.size[2]
        ex = abs(r_geom[0][0]) * hx + abs(r_geom[0][1]) * hy + abs(r_geom[0][2]) * hz
        ey = abs(r_geom[1][0]) * hx + abs(r_geom[1][1]) * hy + abs(r_geom[1][2]) * hz
    elif geom.type == "cylinder":
        rad, hl = geom.size[0], geom.size[1]
        # Cylinder axis is local +Z -> r_geom[*][2]
        ax, ay = r_geom[0][2], r_geom[1][2]
        ex = abs(ax) * hl + rad * math.sqrt(max(0.0, 1.0 - ax * ax))
        ey = abs(ay) * hl + rad * math.sqrt(max(0.0, 1.0 - ay * ay))
    else:
        raise PvpError(f"unsupported geom type {geom.type!r}")

    return _Aabb2D(geom_pos[0] - ex, geom_pos[0] + ex, geom_pos[1] - ey, geom_pos[1] + ey)


def _tree_aabb2d(tree: BodyTree, tr: SpawnTransform) -> _Aabb2D:
    """Horizontal AABB of all collision proxy geoms of `tree` placed with `tr`."""
    # Reconstruct each body's saved world pose from its smallest-id instance (body frame convention).
    inst_world = {ci.instance: (ci.position, ci.orientation) for ci in tree.instances}
    min_x = math.inf
    max_x = -math.inf
    min_y = math.inf
    max_y = -math.inf
    for body in tree.bodies:
        bpos, bquat = inst_world[body.id]
        for geom in body.geoms:
            box = _geom_world_aabb2d(geom, bpos, bquat, tr)
            min_x = min(min_x, box.min_x)
            max_x = max(max_x, box.max_x)
            min_y = min(min_y, box.min_y)
            max_y = max(max_y, box.max_y)
    if not math.isfinite(min_x):
        raise PvpError("design has no collision proxy geometry; cannot compute safe spawn bounds")
    return _Aabb2D(min_x, max_x, min_y, max_y)


def _aabb_horizontal_clearance(a: _Aabb2D, b: _Aabb2D) -> float:
    """Euclidean horizontal gap [m] between two 2D AABBs (negative if overlapping)."""
    gap_x = max(b.min_x - a.max_x, a.min_x - b.max_x)
    gap_y = max(b.min_y - a.max_y, a.min_y - b.max_y)
    if gap_x <= 0.0 and gap_y <= 0.0:
        return max(gap_x, gap_y)  # negative penetration depth
    return math.hypot(max(0.0, gap_x), max(0.0, gap_y))


def _compute_safe_spawns(
    tree1: BodyTree,
    tree2: BodyTree,
    *,
    min_clearance_m: float,
    spawn_distance_m: float | None,
    face_each_other: bool,
    p1_spawn: SpawnTransform | None,
    p2_spawn: SpawnTransform | None,
) -> tuple[SpawnTransform, SpawnTransform, float]:
    if p1_spawn is not None or p2_spawn is not None:
        if p1_spawn is None or p2_spawn is None:
            raise PvpError("both p1_spawn and p2_spawn must be provided together when overriding spawn transforms")
        box1 = _tree_aabb2d(tree1, p1_spawn)
        box2 = _tree_aabb2d(tree2, p2_spawn)
        clearance = _aabb_horizontal_clearance(box1, box2)
        if clearance < min_clearance_m - 1e-9:
            raise PvpError(
                f"unsafe spawn separation: horizontal clearance {clearance:.4f} m is below "
                f"min_spawn_clearance_m={min_clearance_m:.4f} m (designs would overlap or start too close)"
            )
        return p1_spawn, p2_spawn, clearance

    yaw1 = 0.0
    yaw2 = math.pi if face_each_other else 0.0
    box1_rot = _tree_aabb2d(tree1, SpawnTransform(dx=0.0, dy=0.0, yaw_rad=yaw1))
    box2_rot = _tree_aabb2d(tree2, SpawnTransform(dx=0.0, dy=0.0, yaw_rad=yaw2))

    # Centre each design's rotated AABB at y=0 and separate symmetrically along X.
    half_width_sum = 0.5 * (box1_rot.span_x + box2_rot.span_x)
    required_center_dist = half_width_sum + min_clearance_m
    if spawn_distance_m is not None:
        if spawn_distance_m < required_center_dist - 1e-9:
            raise PvpError(
                f"spawn_distance_m={spawn_distance_m:.4f} m is too small for the two designs "
                f"(combined x-span {box1_rot.span_x + box2_rot.span_x:.4f} m + "
                f"min_spawn_clearance_m={min_clearance_m:.4f} m requires >= {required_center_dist:.4f} m)"
            )
        center_dist = spawn_distance_m
    else:
        center_dist = required_center_dist

    tr1 = SpawnTransform(
        dx=-0.5 * center_dist - box1_rot.center_x,
        dy=-box1_rot.center_y,
        yaw_rad=yaw1,
    )
    tr2 = SpawnTransform(
        dx=+0.5 * center_dist - box2_rot.center_x,
        dy=-box2_rot.center_y,
        yaw_rad=yaw2,
    )
    final_box1 = _tree_aabb2d(tree1, tr1)
    final_box2 = _tree_aabb2d(tree2, tr2)
    clearance = _aabb_horizontal_clearance(final_box1, final_box2)
    return tr1, tr2, clearance


def _namespace_design(design: DesignSpec, slot: PlayerSlot) -> dict:
    """Return a JSON-serializable dict of `design` with all player-owned IDs prefixed by `slot`."""
    d = design.model_dump(mode="json")
    p = lambda s: _prefix_id(slot, s)  # noqa: E731

    for mat in d["materials"]:
        mat["id"] = p(mat["id"])
    for part in d["parts"]:
        part["id"] = p(part["id"])
    for inst in d["instances"]:
        inst["id"] = p(inst["id"])
        inst["part"] = p(inst["part"])
        if inst["material"] is not None:
            inst["material"] = p(inst["material"])
    for jnt in d["joints"]:
        jnt["id"] = p(jnt["id"])
        jnt["a"]["instance"] = p(jnt["a"]["instance"])
        jnt["b"]["instance"] = p(jnt["b"]["instance"])
    for act in d["actuators"]:
        act["id"] = p(act["id"])
        act["instance"] = p(act["instance"])
        if act["joint"] is not None:
            act["joint"] = p(act["joint"])
        if act["supply"] is not None:
            act["supply"] = p(act["supply"])
    for entry in d["schedule"]["entries"]:
        entry["id"] = p(entry["id"])
        if entry["type"] == "actuate":
            entry["actuator"] = p(entry["actuator"])
        elif entry["type"] == "separate":
            entry["separator"] = p(entry["separator"])
    return d


def _prefix_body(body: Body, slot: PlayerSlot, tr: SpawnTransform) -> Body:
    p = lambda s: _prefix_id(slot, s)  # noqa: E731
    if body.parent is None:
        pos = _transform_point(body.pos, tr)
        quat = _transform_quat(body.quat, tr)
        parent = None
        bjoint = None
    else:
        # Child poses & joints are expressed relative to their parent body, so rigid rotation+translation
        # of the root leaves every relative child pose, joint pos, and joint axis invariant.
        pos = body.pos
        quat = body.quat
        parent = p(body.parent)
        assert body.joint is not None
        bjoint = BodyJoint(
            id=p(body.joint.id),
            kind=body.joint.kind,
            pos=body.joint.pos,
            axis=body.joint.axis,
            range=body.joint.range,
            reversed=body.joint.reversed,
        )
    geoms = tuple(
        BodyGeom(
            name=f"{p(g.instance)}/{g.proxy_geom}",
            instance=p(g.instance),
            proxy_geom=g.proxy_geom,
            type=g.type,
            size=g.size,
            pos=g.pos,
            quat=g.quat,
        )
        for g in body.geoms
    )
    return Body(
        id=p(body.id),
        instances=tuple(p(i) for i in body.instances),
        parent=parent,
        joint=bjoint,
        pos=pos,
        quat=quat,
        mass=body.mass,
        com=body.com,
        inertia=body.inertia,
        geoms=geoms,
    )


def _prefix_compiled_instance(ci: CompiledInstance, slot: PlayerSlot, tr: SpawnTransform) -> CompiledInstance:
    p = lambda s: _prefix_id(slot, s)  # noqa: E731
    return CompiledInstance(
        instance=p(ci.instance),
        part=p(ci.part),
        material=None if ci.material is None else p(ci.material),
        body=p(ci.body),
        position=_transform_point(ci.position, tr),
        orientation=_transform_quat(ci.orientation, tr),
        properties=ci.properties,
        proxy=ci.proxy,
    )


def _prefix_drives(drives: Drives, slot: PlayerSlot) -> Drives:
    p = lambda s: _prefix_id(slot, s)  # noqa: E731
    springs = tuple(
        JointSpring(joint=p(s.joint), instance=p(s.instance), part=p(s.part), stiffness=s.stiffness, damping=s.damping)
        for s in drives.springs
    )
    motors = tuple(
        MotorDrive(
            actuator=p(m.actuator),
            joint=p(m.joint),
            instance=p(m.instance),
            part=m.part.model_copy(update={"id": p(m.part.id)}),
            stall_torque=m.stall_torque,
            no_load_speed=m.no_load_speed,
            rated_voltage=m.rated_voltage,
            supply=None if m.supply is None else p(m.supply),
            no_load_current=m.no_load_current,
            stall_current=m.stall_current,
        )
        for m in drives.motors
    )
    supplies = tuple((p(k), v) for k, v in drives.supplies)
    return Drives(springs=springs, motors=motors, supplies=supplies)


def _prefix_thrust(thrust: ThrustModel, slot: PlayerSlot) -> tuple[tuple[CompiledThruster, ...], tuple[PropellantStore, ...]]:
    p = lambda s: _prefix_id(slot, s)  # noqa: E731
    thrusters = tuple(
        CompiledThruster(
            actuator=p(t.actuator),
            instance=p(t.instance),
            body=p(t.body),
            thruster=t.thruster,
            position=t.position,
            direction=t.direction,
            supply=None if t.supply is None else p(t.supply),
            openings=tuple(Opening(p(o.entry), o.start, o.end, o.command, o.on) for o in t.openings),
        )
        for t in thrust.thrusters
    )
    stores = tuple(
        PropellantStore(
            instance=p(s.instance),
            body=p(s.body),
            supply=s.supply,
            centroid=s.centroid,
            inertia_per_kg=s.inertia_per_kg,
        )
        for s in thrust.stores
    )
    return thrusters, stores


def build_pvp_arena(
    p1_project: Project,
    p2_project: Project,
    *,
    min_spawn_clearance_m: float = DEFAULT_SPAWN_CLEARANCE_M,
    spawn_distance_m: float | None = None,
    face_each_other: bool = True,
    p1_spawn: SpawnTransform | None = None,
    p2_spawn: SpawnTransform | None = None,
    cache: PartCache | None = None,
) -> ArenaScene:
    """Validate and combine two `Project` designs into one MuJoCo-compilable `ArenaScene`.

    Checks:
    1. Both projects pass `require_complete(..., BlockedOperation.RUN)` (no missing definitions).
    2. Both projects target the same planet (so gravity, atmosphere, and ground friction are consistent).
    3. Both projects compile cleanly via `compile_thrust` / `build_body_tree` / `compile_drives`.
    4. Neither project's terrain props conflict with the other's (arena terrain is shared; if both define
       terrain props they must be empty or identical so neither player gets a hidden terrain advantage).
    5. Safe spawn transforms guarantee horizontal clearance `>= min_spawn_clearance_m`.
    """
    require_complete(p1_project, BlockedOperation.RUN)
    require_complete(p2_project, BlockedOperation.RUN)

    if p1_project.world.planet != p2_project.world.planet:
        raise PvpError(
            f"both players must compete on the same planet, got p1={p1_project.world.planet!r} "
            f"and p2={p2_project.world.planet!r}"
        )
    if p1_project.world.terrain_props != p2_project.world.terrain_props:
        raise PvpError(
            "p1 and p2 projects have different terrain_props: a PvP match requires both players to share the same arena terrain"
        )
    if min_spawn_clearance_m <= 0.0 or not math.isfinite(min_spawn_clearance_m):
        raise PvpError(f"min_spawn_clearance_m must be finite and positive, got {min_spawn_clearance_m}")

    thrust1 = compile_thrust(p1_project, cache)
    thrust2 = compile_thrust(p2_project, cache)
    tree1, tree2 = thrust1.tree, thrust2.tree
    drives1 = compile_drives(tree1)
    drives2 = compile_drives(tree2)

    tr1, tr2, clearance = _compute_safe_spawns(
        tree1,
        tree2,
        min_clearance_m=min_spawn_clearance_m,
        spawn_distance_m=spawn_distance_m,
        face_each_other=face_each_other,
        p1_spawn=p1_spawn,
        p2_spawn=p2_spawn,
    )

    d1 = _namespace_design(tree1.design, PlayerSlot.P1)
    d2 = _namespace_design(tree2.design, PlayerSlot.P2)
    combined_design = DesignSpec.model_validate(
        {
            "materials": d1["materials"] + d2["materials"],
            "parts": d1["parts"] + d2["parts"],
            "instances": d1["instances"] + d2["instances"],
            "joints": d1["joints"] + d2["joints"],
            "actuators": d1["actuators"] + d2["actuators"],
            "schedule": {"entries": d1["schedule"]["entries"] + d2["schedule"]["entries"]},
        }
    )

    bodies1 = tuple(_prefix_body(b, PlayerSlot.P1, tr1) for b in tree1.bodies)
    bodies2 = tuple(_prefix_body(b, PlayerSlot.P2, tr2) for b in tree2.bodies)
    insts1 = tuple(_prefix_compiled_instance(ci, PlayerSlot.P1, tr1) for ci in tree1.instances)
    insts2 = tuple(_prefix_compiled_instance(ci, PlayerSlot.P2, tr2) for ci in tree2.instances)

    # Shared terrain props: if a prop references a material, map it to p1's prefixed material copy (identical to p2's).
    combined_terrain = tuple(
        t.__class__(
            prop=t.prop,
            kind=t.kind,
            name=t.name,
            type=t.type,
            pos=t.pos,
            quat=t.quat,
            size=t.size,
            vertices=t.vertices,
            material=None if t.material is None else _prefix_id(PlayerSlot.P1, t.material),
        )
        for t in tree1.terrain
    )

    combined_tree = BodyTree(
        bodies=bodies1 + bodies2,
        instances=insts1 + insts2,
        joints=combined_design.joints,
        design=combined_design,
        planet=tree1.planet,
        terrain=combined_terrain,
    )

    pd1 = _prefix_drives(drives1, PlayerSlot.P1)
    pd2 = _prefix_drives(drives2, PlayerSlot.P2)
    combined_drives = Drives(
        springs=tuple(sorted(pd1.springs + pd2.springs, key=lambda s: s.joint)),
        motors=tuple(sorted(pd1.motors + pd2.motors, key=lambda m: m.actuator)),
        supplies=tuple(sorted(pd1.supplies + pd2.supplies, key=lambda kv: kv[0])),
    )

    th1, st1 = _prefix_thrust(thrust1, PlayerSlot.P1)
    th2, st2 = _prefix_thrust(thrust2, PlayerSlot.P2)
    combined_thrust = ThrustModel(
        tree=combined_tree,
        thrusters=tuple(sorted(th1 + th2, key=lambda t: t.actuator)),
        stores=tuple(sorted(st1 + st2, key=lambda s: s.instance)),
    )

    combined_drag = compile_drag(combined_tree)
    combined_separators = separator_joints(combined_design)

    body_owner: dict[str, PlayerSlot] = {}
    for b in bodies1:
        body_owner[b.id] = PlayerSlot.P1
    for b in bodies2:
        body_owner[b.id] = PlayerSlot.P2

    joint_owner: dict[str, PlayerSlot] = {}
    joint_original_id: dict[str, str] = {}
    for j in tree1.design.joints:
        aj = _prefix_id(PlayerSlot.P1, j.id)
        joint_owner[aj] = PlayerSlot.P1
        joint_original_id[aj] = j.id
    for j in tree2.design.joints:
        aj = _prefix_id(PlayerSlot.P2, j.id)
        joint_owner[aj] = PlayerSlot.P2
        joint_original_id[aj] = j.id

    actuator_owner: dict[str, PlayerSlot] = {}
    actuator_kinds: dict[str, ActuatorKind] = {}
    actuator_original_id: dict[str, str] = {}
    player_channels: dict[PlayerSlot, dict[str, str]] = {PlayerSlot.P1: {}, PlayerSlot.P2: {}}
    for slot, src_design in ((PlayerSlot.P1, tree1.design), (PlayerSlot.P2, tree2.design)):
        for act in src_design.actuators:
            aa = _prefix_id(slot, act.id)
            actuator_owner[aa] = slot
            actuator_kinds[aa] = act.kind
            actuator_original_id[aa] = act.id
            player_channels[slot][act.id] = aa

    player_separators: dict[PlayerSlot, dict[str, str]] = {PlayerSlot.P1: {}, PlayerSlot.P2: {}}
    separator_owner: dict[str, PlayerSlot] = {}
    for slot, src_design in ((PlayerSlot.P1, tree1.design), (PlayerSlot.P2, tree2.design)):
        for orig_sep in separator_joints(src_design):
            asep = _prefix_id(slot, orig_sep)
            player_separators[slot][orig_sep] = asep
            separator_owner[asep] = slot

    return ArenaScene(
        planet=p1_project.world.planet,
        tree=combined_tree,
        thrust=combined_thrust,
        drives=combined_drives,
        drag=combined_drag,
        separators=combined_separators,
        p1_spawn=tr1,
        p2_spawn=tr2,
        spawn_clearance_m=clearance,
        body_owner=body_owner,
        joint_owner=joint_owner,
        joint_original_id=joint_original_id,
        actuator_owner=actuator_owner,
        actuator_kinds=actuator_kinds,
        actuator_original_id=actuator_original_id,
        player_channels=player_channels,
        player_separators=player_separators,
        separator_owner=separator_owner,
    )
