"""Static load at every joint of a design resting on flat ground, against its break threshold (X-03b).

    static_loads(tree, tolerance=PLACEMENT_TOLERANCE) -> StaticLoads

An L0 analytic check (`client-adapter.md`, "파생값(L0)"; `studio-plan.md` 정역학): no simulation, no verdict. It answers
"which joint would let go while the design just stands there", before a run.

**Which side hangs.** The compiler accepts only designs whose joints (fixed, hinge and slider together) form one tree over the
instances (`bodytree.py`: no fixed loop, no body loop, one piece), so cutting a joint splits the instances in two sides. The
ground contacts are those of X-03a (`tipover`, the collision proxies within `tolerance` of z = 0).

- One side touches the ground and the other does not (`HANGING`): the other side (the *free side*) is held by gravity and
  this joint only, so its free-body diagram gives the joint load exactly: the force is the free side's weight
  `F = (0, 0, -m g)` and the moment about the joint point is `M = (c - p) x F`, with `m` and `c` the free side's mass and
  centre of mass (sums of the instances' `MassProperties`, never the proxy), `p` the world position of the joint's `a` snap
  point and `g` the planet's gravity from the compiled tree (`data/bodies`). `force` and `moment` are what the free side puts
  on the joint (on the supported side); the joint pushes back with the opposite.
- Both sides touch the ground (`INDETERMINATE`): the ground and the joint share the weight and rigid-body statics does not
  say how (more unknown reactions than equations). No unique force is given. Instead, `force_interval`, `moment_interval`,
  `load_interval` and `axis_load_interval` conservatively bound every distribution allowed by nonnegative ground-normal
  forces and the model's Coulomb friction cones (`contact_friction`: the smaller geom/ground coefficient, `condim=3`).
  The bounds use only equilibrium and `sum(R_ground,z) = total weight`; they do not choose contact compliance or a split.
- Nothing touches the ground (`UNSUPPORTED`): floating, or resting only on terrain props, which X-03a does not read.

**Against the threshold.** `Joint.break_threshold` is one force [N] (X-04a), so the magnitude `load = |F|` is compared with
it: `margin = threshold - load` [N], `utilization = load / threshold`, `exceeds = load > threshold` (the threshold is the load
*above* which the joint releases, `BreakThreshold`). The moment is reported but not compared: a force threshold says nothing
about bending, and X-04a's threshold assumes no bending. A joint without a threshold never breaks (`Joint`) and has no margin.

**Free axis.** A hinge holds no moment about its axis and a slider no force along its axis. `axis_load` is that component of the
free side's load (N m about the hinge axis, N along the slider axis, signed along the joint axis in the world): what a motor,
a limit or a spring must hold for the design to stay at its stored pose. Nonzero means the joint moves unless something holds it.

**Assumptions** (also in `StaticLoads.assumptions`): every joint is held at its stored coordinate (0) and the design is at
rest; gravity is the only load (no thrust, motor torque, spring preload, acceleration, drag); the ground is z = 0 and terrain
props are not supports. Indeterminate intervals assume ground contact only at X-03a's support points, unilateral normal
forces and static Coulomb friction at the nominal ground coefficient; contact compliance is deliberately unconstrained, so
the intervals cover every compliant split but need not be tight. `StaticLoads.tolerance` is the numerical ground-contact
tolerance, not a force tolerance. If the design is not stable on its support (`tipover`), it is not at rest at this pose and
the result says so (`caveats`).
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum
from fractions import Fraction

from kinetra_core import PLACEMENT_TOLERANCE, Joint, JointKind

from ..compiler.bodytree import BodyGeom, BodyTree, CompiledInstance, Quat, Vec, mv, qmul, quat_of, rot, vadd, vsub
from ..compiler.contact import contact_friction
from .tipover import RIM_SEGMENTS, SupportPoint, Tipover, tipover

ASSUMPTIONS = (
    "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 설계는 정지해 있다",
    "가정: 하중은 중력뿐이다(추력, 모터 토크, 스프링 예압, 가속, 항력 없음)",
    "가정: 지면은 z = 0 평면이고 지형 소품은 받침으로 세지 않는다",
    "가정: 결합을 끊어 지면에 닿지 않는 쪽의 무게를 그 결합이 모두 진다",
    "가정: 양쪽이 지면에 닿은 부정정 결합은 유일한 힘 대신 구간을 낸다. X-03a 받침점의 법선력은 0 이상이고 접선력은 실제 모델의 쿨롱 마찰 원뿔 안에 있으며 전체 지면 수직 반력의 합은 전체 무게다",
    "한계: 부정정 구간은 접촉 강성·침투·하중 분배를 고르지 않고 정적 평형만으로 얻은 보수적 상·하한이다. 유일한 하중이나 파단 여부를 뜻하지 않는다",
    "한계: 임계는 힘 [N] 하나라 하중의 크기만 비교한다. 굽힘 모멘트와 하중 방향은 비교하지 않는다(X-04a 단순화 모델)",
)


class LoadStatus(StrEnum):
    HANGING = "hanging"  # one side hangs on this joint: the load is its weight
    INDETERMINATE = "indeterminate"  # both sides on the ground: statics does not split the weight
    UNSUPPORTED = "unsupported"  # nothing on the ground


@dataclass(frozen=True)
class LoadInterval:
    """Inclusive scalar lower/upper bound. It is not a nominal value or a probability distribution."""

    lower: float
    upper: float


@dataclass(frozen=True)
class JointLoad:
    """The static load of one joint. World frame, SI (N, N m, kg, m). Load fields are `None` unless `status` is `HANGING`;
    threshold fields are `None` when the joint has no `break_threshold` or no load."""

    joint: str
    kind: JointKind
    status: LoadStatus
    reason: str | None  # why there is no load, for INDETERMINATE and UNSUPPORTED
    point: Vec  # world position of the `a` snap point, the moment's reference
    axis: Vec | None  # hinge or slider axis in the world, None for a fixed joint
    free_side: str | None  # "a" or "b": the side that hangs
    free_instances: tuple[str, ...]  # canonical order
    free_mass: float | None
    force: Vec | None  # what the free side puts on the joint
    moment: Vec | None  # about `point`
    load: float | None  # |force|
    axis_load: float | None  # hinge: moment . axis [N m]; slider: force . axis [N]; None for fixed
    threshold: float | None  # Joint.break_threshold [N]
    margin: float | None  # threshold - load [N]
    utilization: float | None  # load / threshold
    exceeds: bool  # load > threshold
    force_interval: tuple[LoadInterval, LoadInterval, LoadInterval] | None = None  # INDETERMINATE only, world x/y/z [N]
    moment_interval: tuple[LoadInterval, LoadInterval, LoadInterval] | None = None  # about `point` [N m]
    load_interval: LoadInterval | None = None  # conservative |force| bounds, not a unique load
    axis_load_interval: LoadInterval | None = None  # hinge/slider projection; None for fixed


@dataclass(frozen=True)
class StaticLoads:
    """See the module docstring. `joints` in canonical (id) order; `gravity` [m/s^2] of `planet`; `tipover` the X-03a result
    the ground contacts and the stability come from."""

    planet: str
    gravity: float
    joints: tuple[JointLoad, ...]
    tipover: Tipover
    tolerance: float  # numerical ground-contact distance [m], not a physical penetration or force tolerance
    caveats: tuple[str, ...]
    assumptions: tuple[str, ...] = ASSUMPTIONS

    def joint(self, joint_id: str) -> JointLoad:
        return next(j for j in self.joints if j.joint == joint_id)

    @property
    def exceeding(self) -> tuple[JointLoad, ...]:
        """Joints whose static load is above their break threshold."""
        return tuple(j for j in self.joints if j.exceeds)


def static_loads(tree: BodyTree, *, tolerance: float = PLACEMENT_TOLERANCE) -> StaticLoads:
    """The static load of every joint of `tree` at its stored pose and its margin to the break threshold (module docstring).
    `tolerance` [m] is X-03a's ground-contact tolerance. Raises `TipoverError` for a geom below the ground."""
    t = tipover(tree, tolerance=tolerance)
    g = tree.planet.gravity.value
    grounded = {c.instance for c in t.contacts}
    instances = {i.instance: i for i in tree.instances}
    order = [i.instance for i in tree.instances]
    adjacency: dict[str, list[tuple[str, str]]] = {i: [] for i in order}  # instance -> (other instance, joint id)
    for j in tree.joints:
        adjacency[j.a.instance].append((j.b.instance, j.id))
        adjacency[j.b.instance].append((j.a.instance, j.id))

    friction = contact_friction(tree)
    contact_mus = {g.geom: min(g.mu, friction.ground) for g in friction.geoms}
    loads = tuple(
        _joint_load(tree, j, instances, order, adjacency, grounded, g, t.contacts, contact_mus, t.mass, tolerance)
        for j in tree.joints
    )
    caveats = ()
    if grounded and not t.stable:
        caveats = (
            f"주의: 지지 여유가 {t.margin:.3g} m(0 이하)라 설계가 이 자세로 정지해 있지 않다(X-03a). 하중은 이 자세로 붙잡아 둔 값이다",
        )
    return StaticLoads(planet=tree.planet.planet, gravity=g, joints=loads, tipover=t, tolerance=tolerance, caveats=caveats)


def _joint_load(
    tree: BodyTree,
    j: Joint,
    instances: dict[str, CompiledInstance],
    order: list[str],
    adjacency: dict[str, list[tuple[str, str]]],
    grounded: set[str],
    g: float,
    contacts: tuple[SupportPoint, ...],
    contact_mus: dict[str, float],
    total_mass: float,
    tolerance: float,
) -> JointLoad:
    point, snap_quat = _snap_world(tree, instances[j.a.instance], j.a.snap_point)
    axis = None if j.kind is JointKind.FIXED else mv(rot(snap_quat), j.unit_axis)
    side_b = _side(j.b.instance, j.id, adjacency)
    b_on, a_on = bool(side_b & grounded), bool(grounded - side_b)
    threshold = None if j.break_threshold is None else j.break_threshold.value
    if a_on == b_on:
        status = LoadStatus.INDETERMINATE if a_on else LoadStatus.UNSUPPORTED
        reason = (
            "양쪽이 다 지면에 닿아 유일한 하중 분배는 정해지지 않는다(부정정). force_interval 등은 평형·접촉 조건을 만족하는 모든 분배의 보수적 상·하한이다"
            if a_on
            else "설계가 지면(z = 0)에 닿지 않아 정지 하중이 없다(떠 있거나 지형 소품에만 얹힘)"
        )
        intervals = (
            _indeterminate_intervals(tree, j, instances, order, side_b, axis, g, contacts, contact_mus, total_mass, tolerance)
            if a_on
            else (None, None, None, None)
        )
        return JointLoad(
            j.id, j.kind, status, reason, point, axis, None, (), None, None, None, None, None, threshold, None, None, False,
            force_interval=intervals[0], moment_interval=intervals[1], load_interval=intervals[2], axis_load_interval=intervals[3],
        )

    free_side = "a" if b_on else "b"
    free = [i for i in order if (i in side_b) == (free_side == "b")]
    weighted = [(instances[i].properties.mass.value, _com_world(instances[i])) for i in free]
    m = math.fsum(w for w, _ in weighted)
    c: Vec = tuple(math.fsum(w * x[k] for w, x in weighted) / m for k in range(3))  # type: ignore[assignment]
    force: Vec = (0.0, 0.0, -m * g)
    moment = _cross(vsub(c, point), force)
    load = math.sqrt(force[0] ** 2 + force[1] ** 2 + force[2] ** 2)
    axis_load = None
    if j.kind is JointKind.HINGE:
        axis_load = _dot(moment, axis)  # type: ignore[arg-type]
    elif j.kind is JointKind.SLIDER:
        axis_load = _dot(force, axis)  # type: ignore[arg-type]
    return JointLoad(
        joint=j.id,
        kind=j.kind,
        status=LoadStatus.HANGING,
        reason=None,
        point=point,
        axis=axis,
        free_side=free_side,
        free_instances=tuple(free),
        free_mass=m,
        force=force,
        moment=moment,
        load=load,
        axis_load=axis_load,
        threshold=threshold,
        margin=None if threshold is None else threshold - load,
        utilization=None if threshold is None else load / threshold,
        exceeds=threshold is not None and load > threshold,
    )


def _indeterminate_intervals(
    tree: BodyTree,
    j: Joint,
    instances: dict[str, CompiledInstance],
    order: list[str],
    side_b: set[str],
    axis: Vec | None,
    g: float,
    contacts: tuple[SupportPoint, ...],
    contact_mus: dict[str, float],
    total_mass: float,
    tolerance: float,
) -> tuple[
    tuple[LoadInterval, LoadInterval, LoadInterval],
    tuple[LoadInterval, LoadInterval, LoadInterval],
    LoadInterval,
    LoadInterval | None,
]:
    """Bounds of the force/moment that side b puts on side a, without choosing a contact-force split.

    If R_i is a ground reaction on b and W_b = (0, 0, -m_b g), equilibrium gives F = sum(R_i) + W_b and
    M = sum((r_i-p) x R_i) + (c_b-p) x W_b. Every normal is nonnegative, tangent components lie in the
    Coulomb cone, and all ground normals on the complete design sum to total_mass*g. We relax the friction
    cones to their component bounds and each coordinate moment to its extreme contact lever arm. Thus the
    resulting box contains every admissible distribution, including every contact-compliance choice.

    Contact points and CoMs are translated into the joint frame early (before adding large world offsets),
    and exact rational arithmetic with outward float rounding guarantees conservative inclusion even under
    large world translations or intermediate cancellation.
    """
    g_q = Fraction(g)
    free = [i for i in order if i in side_b]
    side_contacts = [contact for contact in contacts if contact.instance in side_b]

    # Exact total mass of all instances (also conservatively covers tipover's float total_mass).
    total_mass_q = sum((Fraction(instances[i].properties.mass.value) for i in order), Fraction(0))
    total_mass_q = max(total_mass_q, Fraction(total_mass))
    weight_q = total_mass_q * g_q

    mu_q = max(Fraction(contact_mus[contact.geom]) for contact in side_contacts)
    tangential_q = mu_q * weight_q

    # Joint point in exact rational coordinates from the anchor instance pose and rotated snap offset.
    point_q = _snap_world_exact(tree, instances[j.a.instance], j.a.snap_point)

    # Translate instance CoMs into the joint frame early: sum_i w_i * (c_i - p), avoiding large-offset
    # cancellation from subtracting large world-frame products.
    m_b_q = Fraction(0)
    mx_rel_q = Fraction(0)
    my_rel_q = Fraction(0)
    for i in free:
        inst = instances[i]
        w_q = Fraction(inst.properties.mass.value)
        m_b_q += w_q
        com_q = _com_world_exact(inst)
        mx_rel_q += w_q * (com_q[0] - point_q[0])
        my_rel_q += w_q * (com_q[1] - point_q[1])

    # Translate contact points directly into the joint frame from body-local geom offsets + (body_pos - point),
    # eliminating world-offset float rounding loss when the design sits far from the origin.
    rel_contacts = _side_contact_offsets_exact(tree, instances, side_b, point_q, tolerance)
    dx_q = [pt[0] for pt in rel_contacts]
    dy_q = [pt[1] for pt in rel_contacts]
    dz_q = [pt[2] for pt in rel_contacts]

    # Force bounds in exact rationals.
    f_exact = (
        (-tangential_q, tangential_q),
        (-tangential_q, tangential_q),
        (-m_b_q * g_q, weight_q - m_b_q * g_q),
    )
    force = tuple(_exact_interval(lo, hi) for lo, hi in f_exact)  # type: ignore[assignment]

    # Moment bounds in exact rationals:
    # M_x = sum(dy_i R_{z,i} - dz_i R_{y,i}) - sum(w_i (c_{y,i} - p_y)) * g
    # M_y = sum(dz_i R_{x,i} - dx_i R_{z,i}) + sum(w_i (c_{x,i} - p_x)) * g
    # M_z = sum(dx_i R_{y,i} - dy_i R_{x,i})
    vx_lo, vx_hi = _coordinate_reaction_bounds_exact(dx_q, weight_q)
    vy_lo, vy_hi = _coordinate_reaction_bounds_exact(dy_q, weight_q)
    horizontal_xy = tangential_q * max(abs(z) for z in dz_q)
    max_abs_xy = max(abs(x) + abs(y) for x, y in zip(dx_q, dy_q))
    grav_mx = -my_rel_q * g_q
    grav_my = mx_rel_q * g_q
    m_exact = (
        (vy_lo + grav_mx - horizontal_xy, vy_hi + grav_mx + horizontal_xy),
        (-vx_hi + grav_my - horizontal_xy, -vx_lo + grav_my + horizontal_xy),
        (-tangential_q * max_abs_xy, tangential_q * max_abs_xy),
    )
    moment = tuple(_exact_interval(lo, hi) for lo, hi in m_exact)  # type: ignore[assignment]

    # Both horizontal intervals and F_z contain zero, so the component box contains the zero vector.
    max_sq = sum(max(abs(lo), abs(hi)) ** 2 for lo, hi in f_exact)
    load = LoadInterval(0.0, _round_up_sqrt(max_sq))

    axis_load = None
    if axis is not None:
        components = m_exact if j.kind is JointKind.HINGE else f_exact
        axis_lo = Fraction(0)
        axis_hi = Fraction(0)
        for a, (c_lo, c_hi) in zip(axis, components):
            a_q = Fraction(a)
            p1, p2 = a_q * c_lo, a_q * c_hi
            axis_lo += min(p1, p2)
            axis_hi += max(p1, p2)
        axis_load = _exact_interval(axis_lo, axis_hi)
    return force, moment, load, axis_load


def _side_contact_offsets_exact(
    tree: BodyTree,
    instances: dict[str, CompiledInstance],
    side_b: set[str],
    point_q: tuple[Fraction, Fraction, Fraction],
    tol: float,
) -> list[tuple[Fraction, Fraction, Fraction]]:
    """Ground contact points on `side_b` expressed relative to `point_q` without round-tripping through large world floats."""
    offsets: list[tuple[Fraction, Fraction, Fraction]] = []
    for body in tree.bodies:
        tb, qb = instances[body.id].position, instances[body.id].orientation
        rb = rot(qb)
        # Translate body origin into the joint frame in exact rationals first.
        tb_rel = (Fraction(tb[0]) - point_q[0], Fraction(tb[1]) - point_q[1], Fraction(tb[2]) - point_q[2])
        tb_z = Fraction(tb[2])
        for g in body.geoms:
            if g.instance not in side_b:
                continue
            g_offset = mv(rb, g.pos)
            center_rel = (
                tb_rel[0] + Fraction(g_offset[0]),
                tb_rel[1] + Fraction(g_offset[1]),
                tb_rel[2] + Fraction(g_offset[2]),
            )
            center_z = tb_z + Fraction(g_offset[2])
            for local_pt in _geom_local_ground_offsets(g, qmul(qb, g.quat)):
                world_z = center_z + Fraction(local_pt[2])
                if float(world_z) <= tol:
                    offsets.append(
                        (
                            center_rel[0] + Fraction(local_pt[0]),
                            center_rel[1] + Fraction(local_pt[1]),
                            center_rel[2] + Fraction(local_pt[2]),
                        )
                    )
    return offsets


def _geom_local_ground_offsets(g: BodyGeom, quat: Quat) -> list[Vec]:
    """Candidate support points of `g` relative to its own center, in world orientation (matches `tipover._ground_points`)."""
    r = rot(quat)
    if g.type == "sphere":
        return [(0.0, 0.0, -g.size[0])]
    if g.type == "box":
        hx, hy, hz = g.size
        return [mv(r, (sx * hx, sy * hy, sz * hz)) for sx in (-1, 1) for sy in (-1, 1) for sz in (-1, 1)]
    radius, half = g.size
    axis = (r[0][2], r[1][2], r[2][2])
    e1 = (r[0][0], r[1][0], r[2][0])
    e2 = (r[0][1], r[1][1], r[2][1])
    down = (axis[2] * axis[0], axis[2] * axis[1], -(1.0 - axis[2] * axis[2]))
    n = math.sqrt(down[0] ** 2 + down[1] ** 2 + down[2] ** 2)
    candidates: list[Vec] = []
    for s in (-1.0, 1.0):
        c = (s * half * axis[0], s * half * axis[1], s * half * axis[2])
        if n > 0.0:
            candidates.append((c[0] + radius * down[0] / n, c[1] + radius * down[1] / n, c[2] + radius * down[2] / n))
        for k in range(RIM_SEGMENTS):
            phi = 2.0 * math.pi * k / RIM_SEGMENTS
            cs, sn = math.cos(phi), math.sin(phi)
            candidates.append(tuple(c[i] + radius * (cs * e1[i] + sn * e2[i]) for i in range(3)))  # type: ignore[arg-type]
    return candidates


def _coordinate_reaction_bounds_exact(coordinates: list[Fraction], normal_sum: Fraction) -> tuple[Fraction, Fraction]:
    """Exact bounds of sum(coordinate_i * normal_i), with normal_i >= 0 and sum(normal_i) <= normal_sum."""
    return min(Fraction(0), min(coordinates)) * normal_sum, max(Fraction(0), max(coordinates)) * normal_sum


def _round_down(value: Fraction) -> float:
    f = float(value)
    while Fraction(f) > value:
        f = math.nextafter(f, -math.inf)
    return f


def _round_up(value: Fraction) -> float:
    f = float(value)
    while Fraction(f) < value:
        f = math.nextafter(f, math.inf)
    return f


def _exact_interval(lower: Fraction, upper: Fraction) -> LoadInterval:
    """Outward rounding from exact rationals guarantees [lower, upper] is contained in the returned float interval."""
    return LoadInterval(_round_down(lower), _round_up(upper))


def _round_up_sqrt(value: Fraction) -> float:
    """Smallest float `f >= sqrt(value)` for nonnegative exact rational `value`."""
    if value <= 0:
        return 0.0
    f = math.sqrt(float(value))
    while Fraction(f) * Fraction(f) < value:
        f = math.nextafter(f, math.inf)
    return f


def _side(start: str, cut: str, adjacency: dict[str, list[tuple[str, str]]]) -> set[str]:
    """Instances reached from `start` without crossing joint `cut` (the joints form a tree over the instances)."""
    seen, stack = {start}, [start]
    while stack:
        for other, jid in adjacency[stack.pop()]:
            if jid != cut and other not in seen:
                seen.add(other)
                stack.append(other)
    return seen


def _com_world(i: CompiledInstance) -> Vec:
    c = i.properties.center_of_mass
    return vadd(mv(rot(i.orientation), (c.x, c.y, c.z)), i.position)


def _com_world_exact(i: CompiledInstance) -> tuple[Fraction, Fraction, Fraction]:
    c = i.properties.center_of_mass
    offset = mv(rot(i.orientation), (c.x, c.y, c.z))
    return (
        Fraction(i.position[0]) + Fraction(offset[0]),
        Fraction(i.position[1]) + Fraction(offset[1]),
        Fraction(i.position[2]) + Fraction(offset[2]),
    )


def _snap_world(tree: BodyTree, inst: CompiledInstance, snap_id: str) -> tuple[Vec, tuple[float, float, float, float]]:
    """World position and orientation `(w, x, y, z)` of a snap point (as the compiler places joints, `bodytree.py`)."""
    design_inst = next(i for i in tree.design.instances if i.id == inst.instance)
    part = next(p for p in tree.design.parts if p.id == inst.part)
    snap = next(s for s in part.snap_points if s.id == snap_id)
    values = {p.name: p.default.value for p in part.parameters} | {p.name: p.value for p in design_inst.parameters}
    return vadd(mv(rot(inst.orientation), snap.position.evaluate(values)), inst.position), qmul(inst.orientation, quat_of(snap.orientation))


def _snap_world_exact(tree: BodyTree, inst: CompiledInstance, snap_id: str) -> tuple[Fraction, Fraction, Fraction]:
    """World snap position with exact rational addition of instance pose and rotated local snap offset."""
    design_inst = next(i for i in tree.design.instances if i.id == inst.instance)
    part = next(p for p in tree.design.parts if p.id == inst.part)
    snap = next(s for s in part.snap_points if s.id == snap_id)
    values = {p.name: p.default.value for p in part.parameters} | {p.name: p.value for p in design_inst.parameters}
    offset = mv(rot(inst.orientation), snap.position.evaluate(values))
    return (
        Fraction(inst.position[0]) + Fraction(offset[0]),
        Fraction(inst.position[1]) + Fraction(offset[1]),
        Fraction(inst.position[2]) + Fraction(offset[2]),
    )


def _cross(a: Vec, b: Vec) -> Vec:
    return (a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0])


def _dot(a: Vec, b: Vec) -> float:
    return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
