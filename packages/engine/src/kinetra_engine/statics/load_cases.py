"""Joint load cases extracted from simulation runs and Monte Carlo verdict samples (HW-03a).

    extract_load_cases(project, *, duration_s=..., seed=0, ...) -> JointLoadCaseTable
    extract_verdict_load_cases(project, *, n=..., seed=..., duration_s=..., ...) -> JointLoadCaseTable
    extract_load_cases_from_runs(runs, ...) -> JointLoadCaseTable

This module answers "what peak forces and moments did each joint experience during a run or across verdict samples?",
feeding HW-03b (hand-calc checks with "수계산: FEA 필요"). All dynamic numbers carry the `sim` (`시뮬`) badge.

**Every joint in the design.** MuJoCo only keeps separate rigid bodies for `hinge`, `slider`, breakable `fixed`, and
separator `face_b` joints (`bodytree.py`); ordinary `fixed` joints weld their two instances into one rigid body.
To report load cases for *every* joint in `project.design.joints` without altering the physics or trajectory:

1. For a **body-tree joint** (holding child body `c` to its parent), MuJoCo's `mj_rnePostConstraint` gives the exact
   spatial internal force `cfrc_int[c]` transmitted from the parent to the child subtree, expressed about
   `subtree_com[root]`. Shifting the moment to the joint's world snap point `p` gives the force `F` and moment `M`
   acting on the child side (and the equal-and-opposite reaction on the parent side).
2. For an **internal welded joint** inside a multi-instance rigid body `b`, cutting the joint splits the design tree
   into two sides. Let `S` be the side that does not contain `b`'s parent attachment (the `b`-side when `b` is a root).
   Because `S` moves rigidly with `b`, its exact Newton-Euler balance is:

       W_joint(S) = sum_{i in S ∩ b} (W_inertial(i) - W_external(i)) + sum_{child body c of b attached to S} cfrc_int[c]

   where `W_inertial(i)` uses `b`'s spatial velocity/acceleration (`cvel[b]`, `cacc[b]`) with instance `i`'s exact
   dry mass/inertia plus any live propellant mass/inertia on `i` (`ThrustRun`), and `W_external(i)` sums:
   - contact wrenches on instance `i`'s geoms (`mj_contactForce`, exact solver forces before any pose-only pass),
   - thrust wrenches of thrusters mounted on `i` (`ThrustStep`),
   - lumped air drag of `i`'s geoms (`geom_drag_area` with `b`'s body velocity at `b`'s inertial origin, matching
     `DragRuntime`'s per-body lumped drag attribution).

   At a joint where both welded and split compilations are compared on the same motion, this recovers `cfrc_int`
   to machine precision without modifying the simulation model or trajectory hash.

**Joint-frame decomposition (axial, shear, bending, torsion).** Every joint has a reference axis `u_hat` in world
coordinates at each step (rotating with the joint's `a` instance):
- For `hinge` and `slider`: the joint's own unit axis (`a` snap frame rotated into world, matching `static_load.py`).
- For `fixed`: the `+Z` axis of the `a` snap point frame rotated into world (the snap normal convention used across
  `parts-wheel.md`, `part-motor.md`, `part-separator.md`, and `DEFAULT_JOINT_AXIS`).

Given world-frame force `F` [N] and moment `M` [N*m] at the joint snap point:
- `force_magnitude = |F|`, `axial_force = |F · u_hat|`, `shear_force = |F - (F · u_hat) u_hat|`
- `moment_magnitude = |M|`, `torsion_moment = |M · u_hat|`, `bending_moment = |M - (M · u_hat) u_hat|`

**Rigid-body contact shock label (DoD).** MuJoCo resolves contacts with rigid-body penalty/constraint impulses
(`solref="0.02 1"`). When a joint's peak force or moment occurs during a rigid-body contact impact — defined as a
step with active contact (`dist <= 0` and positive contact normal force) where either a new contact began or the
pre-step normal approach speed exceeds `CONTACT_IMPACT_SPEED_M_S`, or the total contact normal force on the joint's
connected component exceeds `CONTACT_SHOCK_WEIGHT_RATIO` times that component's weight — the load case is flagged
with `RIGID_CONTACT_SHOCK_LABEL = "강체 접촉 모델: 과대일 수 있음"`.

**Static envelope (L0).** When `include_static=True` (default), each joint also carries its L0 static load reference
from `kinetra_engine.statics.static_loads` (`status`, static force/moment magnitudes or indeterminate intervals,
never given the `sim` badge — marked with `estimate`/L0 static metadata so L0 and `sim` remain distinct).

**Determinism.** Canonical JSON export (`to_canonical_json`) writes keys in deterministic order with explicit SI units,
`sim` badges, provenance metadata, and platform tag. Identical inputs and seeds on the same platform produce
byte-identical JSON.

**Out of scope:** FEM, fatigue, buckling, welds, thermal (HW-03a). Hand-calc stress checks and "수계산: FEA 필요"
belong to HW-03b.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from typing import TYPE_CHECKING, Annotated, Any, Literal

import mujoco
import numpy as np
from kinetra_core import (
    Assumption,
    Badge,
    DEFAULT_JOINT_AXIS,
    FixedDistribution,
    Joint,
    JointKind,
    NormalDistribution,
    PlatformTag,
    Project,
    RecordedControl,
    RunKind,
    UniformDistribution,
    Unit,
    load_body,
    project_hash,
    verdict_assumption_table,
)
from kinetra_core.frames import MAX_SEED
from pydantic import BaseModel, ConfigDict, Field

from ..compiler.bodytree import (
    Body,
    BodyTree,
    CompiledInstance,
    Mat,
    Quat,
    Vec,
    _congruent,
    _inertia_matrix,
    _parameter_values,
    mtv,
    mv,
    qconj,
    qmul,
    qnorm,
    quat_of,
    rot,
    vadd,
    vsub,
)
from ..compiler.drag import geom_drag_area
from ..compiler.thrust import CompiledThruster, PropellantStore, ThrustModel, ThrustStep
from ..parts import PartCache
if TYPE_CHECKING:
    from ..run.preview import PreviewRun
from .static_load import JointLoad, LoadInterval, LoadStatus, StaticLoads, static_loads

RIGID_CONTACT_SHOCK_LABEL = "강체 접촉 모델: 과대일 수 있음"
"""Mandatory label attached to joint load cases whose peak occurs under rigid-body contact impact (HW-03a DoD)."""

DEFAULT_QUANTILES: tuple[float, ...] = (0.50, 0.90, 0.95, 0.99)
"""Default probability levels reported for every joint load channel. Value badge `default`: engineering summary levels."""

CONTACT_IMPACT_SPEED_M_S = 0.05
"""Minimum pre-step contact normal closing speed [m/s] classified as a rigid-body contact impact (above quiescent
soft-contact settling drift ~0.02 m/s at dt=0.002 s on Earth, below a 1 mm drop's ~0.14 m/s). Value badge `default`."""

CONTACT_SHOCK_WEIGHT_RATIO = 1.5
"""Total active contact normal force on a component divided by its static weight above which the step is classified as
a rigid-body contact shock (resting soft-contact startup peaks around ~1.18x; impact spikes reach 5x-40x+).
Value badge `default`."""

LOAD_CASE_MODEL_LABEL = (
    "단순화 모델: 결합부 하중 케이스는 강체 시뮬레이션의 내력·모멘트(cfrc_int 및 용접부 뉴턴-오일러 역산)에서 추출한 "
    "값이며 FEM, 피로, 좌굴, 용접부, 열 해석이 아니다"
)
"""Scope and limitation label carried on every extracted load-case table."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


_Finite = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class SimQuantity(_Strict):
    """One simulated physical scalar with explicit SI unit and `sim` (`시뮬`) provenance badge."""

    value: _Finite
    unit: Unit
    badge: Literal[Badge.SIM] = Badge.SIM


class QuantileEntry(_Strict):
    """One quantile `q` in [0, 1] of a simulated load channel."""

    quantile: Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0, le=1.0)]
    value: _Finite
    unit: Unit
    badge: Literal[Badge.SIM] = Badge.SIM


class LoadChannelStats(_Strict):
    """Peak and quantile summary of one nonnegative load channel [N] or [N*m]."""

    unit: Unit
    badge: Literal[Badge.SIM] = Badge.SIM
    peak: _Finite
    peak_tick: int = Field(ge=0)
    peak_time_s: _Finite
    peak_sample_index: int = Field(ge=0)
    peak_from_rigid_contact: bool
    quantiles: tuple[QuantileEntry, ...]


class StaticJointReference(_Strict):
    """L0 analytic static load reference from `kinetra_engine.statics.static_loads` (never tagged `sim`)."""

    status: LoadStatus
    badge: Literal[Badge.ESTIMATE] = Badge.ESTIMATE
    grade: Literal["L0"] = "L0"
    force_magnitude_n: _Finite | None = None
    axial_force_n: _Finite | None = None
    shear_force_n: _Finite | None = None
    moment_magnitude_nm: _Finite | None = None
    torsion_moment_nm: _Finite | None = None
    bending_moment_nm: _Finite | None = None
    force_magnitude_interval_n: tuple[_Finite, _Finite] | None = None
    reason: str | None = None


class JointLoadCase(_Strict):
    """Extracted dynamic (and optional L0 static reference) load envelope for one joint."""

    joint_id: str
    kind: JointKind
    instance_a: str
    instance_b: str
    snap_a: str
    snap_b: str
    welded: bool
    badge: Literal[Badge.SIM] = Badge.SIM
    n_samples: int = Field(ge=1)
    n_steps_total: int = Field(ge=1)
    force_magnitude: LoadChannelStats
    axial_force: LoadChannelStats
    shear_force: LoadChannelStats
    moment_magnitude: LoadChannelStats
    bending_moment: LoadChannelStats
    torsion_moment: LoadChannelStats
    peak_force_world: tuple[_Finite, _Finite, _Finite]
    peak_moment_world: tuple[_Finite, _Finite, _Finite]
    peak_force_tick: int = Field(ge=0)
    peak_moment_tick: int = Field(ge=0)
    rigid_contact_impact_detected: bool
    labels: tuple[str, ...]
    static_reference: StaticJointReference | None = None


class LoadCaseSourceKind(StrEnum):
    SINGLE_RUN = "single_run"
    VERDICT_SAMPLES = "verdict_samples"


class JointLoadCaseTable(_Strict):
    """Deterministic table of joint load cases for one project run or Monte Carlo verdict sample set."""

    format: Literal["kinetra.joint_load_cases.v1"] = "kinetra.joint_load_cases.v1"
    source_kind: LoadCaseSourceKind
    badge: Literal[Badge.SIM] = Badge.SIM
    planet: str
    definition_hash: str
    duration_s: _Finite
    timestep_s: _Finite
    seed: int = Field(ge=0)
    n_samples: int = Field(ge=1)
    quantiles: tuple[float, ...]
    platform: PlatformTag
    sampled_assumptions: tuple[str, ...] = ()
    joints: tuple[JointLoadCase, ...]
    model_labels: tuple[str, ...]
    labels: tuple[str, ...]

    def joint(self, joint_id: str) -> JointLoadCase:
        """Look up one joint's load case by id."""
        for row in self.joints:
            if row.joint_id == joint_id:
                return row
        raise KeyError(f"joint {joint_id!r} not in load case table")

    def to_canonical_json(self) -> str:
        """Deterministic UTF-8 JSON representation (sorted keys, compact separators, no NaN/Inf)."""
        payload = self.model_dump(mode="json")
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)


# --- Internal per-step joint wrench extraction -----------------------------------------------------------------------


def _inertia6_to_mat(i6: tuple[float, float, float, float, float, float]) -> np.ndarray:
    ixx, iyy, izz, ixy, ixz, iyz = i6
    return np.array(
        [[ixx, ixy, ixz], [ixy, iyy, iyz], [ixz, iyz, izz]],
        dtype=np.float64,
    )


def _body_frame_rel(tree: BodyTree, ci: CompiledInstance) -> tuple[Mat, Vec]:
    """Rotation and offset from instance `ci`'s local frame into its owning body's frame."""
    body_inst = next(c for c in tree.instances if c.instance == ci.body)
    qrel = qnorm(qmul(qconj(body_inst.orientation), ci.orientation))
    return rot(qrel), mtv(rot(body_inst.orientation), vsub(ci.position, body_inst.position))


def _snap_in_body_frame(tree: BodyTree, inst_id: str, snap_id: str) -> tuple[np.ndarray, np.ndarray]:
    """`(pos_body, rot_body)` of `snap_id` on `inst_id` expressed in `inst_id`'s owning body frame."""
    ci = next(c for c in tree.instances if c.instance == inst_id)
    design_inst = next(i for i in tree.design.instances if i.id == inst_id)
    part = next(p for p in tree.design.parts if p.id == ci.part)
    snap = next(s for s in part.snap_points if s.id == snap_id)
    vals = _parameter_values(part, design_inst)
    r_inst_body, p_inst_body = _body_frame_rel(tree, ci)
    snap_local_pos = snap.position.evaluate(vals)
    pos_body = vadd(mv(r_inst_body, snap_local_pos), p_inst_body)
    r_snap_local = rot(quat_of(snap.orientation))
    r_snap_body = np.array(r_inst_body, dtype=np.float64) @ np.array(r_snap_local, dtype=np.float64)
    return np.array(pos_body, dtype=np.float64), r_snap_body


@dataclass(frozen=True)
class _InstanceKinematics:
    """Static dry mass properties of one instance expressed in its owning body's frame."""

    instance: str
    body: str
    dry_mass: float
    dry_com_body: np.ndarray  # (3,) in owning body frame
    dry_inertia_body: np.ndarray  # (3, 3) about dry_com_body in owning body frame
    drag_area: float  # sum of geom_drag_area over this instance's geoms
    geom_names: tuple[str, ...]


@dataclass(frozen=True)
class _JointSpec:
    """Precomputed kinematic metadata for reading one joint's wrench at every simulation step."""

    joint: Joint
    welded: bool
    a_body: str
    b_body: str
    snap_pos_in_a_body: np.ndarray  # (3,) snap point a in a_body frame
    axis_in_a_body: np.ndarray  # (3,) unit reference axis in a_body frame
    # For body-tree joints (welded=False):
    child_body: str | None = None
    # For welded joints (welded=True):
    owner_body: str | None = None
    side_instances: tuple[str, ...] = ()  # instances in owner_body on the cut side
    child_bodies_on_side: tuple[str, ...] = ()  # direct child bodies of owner_body attached to side_instances
    flip_sign: float = 1.0  # +1 if side_instances contains b, -1 if side_instances contains a


@dataclass
class _JointStepSample:
    """One step's extracted wrench magnitudes and shock flag for a single joint."""

    tick: int
    time_s: float
    force_world: tuple[float, float, float]
    moment_world: tuple[float, float, float]
    force_mag: float
    axial_force: float
    shear_force: float
    moment_mag: float
    bending_moment: float
    torsion_moment: float
    rigid_contact_impact: bool


def _side_instances_tree(start: str, cut_joint_id: str, adjacency: dict[str, list[tuple[str, str]]]) -> set[str]:
    seen, stack = {start}, [start]
    while stack:
        cur = stack.pop()
        for other, jid in adjacency[cur]:
            if jid != cut_joint_id and other not in seen:
                seen.add(other)
                stack.append(other)
    return seen


def _build_joint_specs(tree: BodyTree) -> tuple[tuple[_JointSpec, ...], dict[str, _InstanceKinematics]]:
    """Build per-joint wrench specs and per-instance body-frame inertia descriptors for `tree`."""
    inst_by_id = {ci.instance: ci for ci in tree.instances}
    body_by_id = {b.id: b for b in tree.bodies}

    # Instance adjacency over ALL joints of the design (which is guaranteed to be a tree by build_body_tree).
    adjacency: dict[str, list[tuple[str, str]]] = {ci.instance: [] for ci in tree.instances}
    for j in tree.joints:
        adjacency[j.a.instance].append((j.b.instance, j.id))
        adjacency[j.b.instance].append((j.a.instance, j.id))

    # Map each body-tree joint id -> child body id
    joint_to_child_body: dict[str, str] = {
        b.joint.id: b.id for b in tree.bodies if b.joint is not None
    }

    # Per-instance kinematics in owning body frame
    inst_kin: dict[str, _InstanceKinematics] = {}
    for b in tree.bodies:
        geoms_by_inst: dict[str, list[Any]] = {iid: [] for iid in b.instances}
        for g in b.geoms:
            geoms_by_inst[g.instance].append(g)
        for iid in b.instances:
            ci = inst_by_id[iid]
            r_ib, p_ib = _body_frame_rel(tree, ci)
            c = ci.properties.center_of_mass
            com_body = vadd(mv(r_ib, (c.x, c.y, c.z)), p_ib)
            i_body = _congruent(r_ib, _inertia_matrix(ci.properties))
            igs = geoms_by_inst[iid]
            inst_kin[iid] = _InstanceKinematics(
                instance=iid,
                body=b.id,
                dry_mass=ci.properties.mass.value,
                dry_com_body=np.array(com_body, dtype=np.float64),
                dry_inertia_body=np.array(i_body, dtype=np.float64),
                drag_area=math.fsum(geom_drag_area(g) for g in igs),
                geom_names=tuple(g.name for g in igs),
            )

    # For every body b with a parent, identify which instance in b connects to b.parent via b.joint
    joint_by_id = {j.id: j for j in tree.joints}
    parent_attach_inst: dict[str, str | None] = {}
    for b in tree.bodies:
        if b.joint is None:
            parent_attach_inst[b.id] = None
        else:
            dj = joint_by_id[b.joint.id]
            parent_attach_inst[b.id] = dj.a.instance if dj.a.instance in b.instances else dj.b.instance

    # Direct child bodies of each body b, together with the instance inside b that the child's joint attaches to
    child_attach: dict[str, list[tuple[str, str]]] = {b.id: [] for b in tree.bodies}
    for b in tree.bodies:
        if b.parent is not None and b.joint is not None:
            dj = joint_by_id[b.joint.id]
            p_inst = dj.a.instance if dj.a.instance in body_by_id[b.parent].instances else dj.b.instance
            child_attach[b.parent].append((b.id, p_inst))

    specs: list[_JointSpec] = []
    for j in tree.joints:  # already in canonical id order
        a_body = inst_by_id[j.a.instance].body
        b_body = inst_by_id[j.b.instance].body
        snap_pos_a, r_snap_a = _snap_in_body_frame(tree, j.a.instance, j.a.snap_point)
        local_axis = np.array(
            DEFAULT_JOINT_AXIS if j.kind is JointKind.FIXED else j.unit_axis,
            dtype=np.float64,
        )
        axis_a = r_snap_a @ local_axis
        norm = float(np.linalg.norm(axis_a))
        axis_a = axis_a / norm

        if j.id in joint_to_child_body:
            specs.append(
                _JointSpec(
                    joint=j,
                    welded=False,
                    a_body=a_body,
                    b_body=b_body,
                    snap_pos_in_a_body=snap_pos_a,
                    axis_in_a_body=axis_a,
                    child_body=joint_to_child_body[j.id],
                )
            )
        else:
            # Welded fixed joint: both ends are in the same rigid body.
            assert a_body == b_body
            owner = a_body
            owner_set = set(body_by_id[owner].instances)
            side_b_all = _side_instances_tree(j.b.instance, j.id, adjacency)
            p_inst = parent_attach_inst[owner]
            # Pick the side that does NOT contain owner's parent attachment (prefer side_b when owner is a root)
            if p_inst is not None and p_inst in side_b_all:
                side_all = _side_instances_tree(j.a.instance, j.id, adjacency)
                flip = -1.0
            else:
                side_all = side_b_all
                flip = 1.0
            side_in_owner = tuple(sorted(side_all & owner_set))
            children_on_side = tuple(
                sorted(cid for cid, attach_inst in child_attach[owner] if attach_inst in side_all)
            )
            specs.append(
                _JointSpec(
                    joint=j,
                    welded=True,
                    a_body=a_body,
                    b_body=b_body,
                    snap_pos_in_a_body=snap_pos_a,
                    axis_in_a_body=axis_a,
                    owner_body=owner,
                    side_instances=side_in_owner,
                    child_bodies_on_side=children_on_side,
                    flip_sign=flip,
                )
            )
    return tuple(specs), inst_kin


class JointLoadRecorder:
    """Records per-step forces and moments on every joint during a `PreviewRun` without altering simulation state."""

    def __init__(self, tree: BodyTree, thrust_model: ThrustModel, model: mujoco.MjModel) -> None:
        self._tree = tree
        self._thrust_model = thrust_model
        self._specs, self._inst_kin = _build_joint_specs(tree)
        self._stores_by_inst: dict[str, PropellantStore] = {s.instance: s for s in thrust_model.stores}
        self._thrusters_by_act: dict[str, CompiledThruster] = {t.actuator: t for t in thrust_model.thrusters}
        self._gravity_mag = float(tree.planet.gravity.value)
        self._drag_rho_fn: Callable[[Vec], float] | None = None
        self._released_joints: set[str] = set()
        self._prev_touching_components: set[int] = set()
        self._pre_step_impact_roots: set[int] = set()
        self.samples: dict[str, list[_JointStepSample]] = {s.joint.id: [] for s in self._specs}
        self.bind(tree, model)

    def set_drag_medium(self, medium_fn: Callable[[Vec], float]) -> None:
        self._drag_rho_fn = medium_fn

    def bind(self, tree: BodyTree, model: mujoco.MjModel) -> None:
        """Bind or rebind after a joint release/recompile (`breaks.release`)."""
        self._tree = tree
        held_body_joints = {b.joint.id for b in tree.bodies if b.joint is not None}
        for spec in self._specs:
            if not spec.welded and spec.joint.id not in held_body_joints:
                self._released_joints.add(spec.joint.id)
        self._body_row: dict[str, int] = {}
        for b in tree.bodies:
            row = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.id)
            if row >= 0:
                self._body_row[b.id] = row
        self._geom_to_inst: dict[int, str] = {}
        for ik in self._inst_kin.values():
            for gname in ik.geom_names:
                gid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_GEOM, gname)
                if gid >= 0:
                    self._geom_to_inst[gid] = ik.instance

    def before_step2(self, model: mujoco.MjModel, data: mujoco.MjData) -> None:
        """Called right after `mj_step1` (before `mj_step2`) to inspect pre-step contact approach speeds."""
        impact_roots: set[int] = set()
        touching_roots: set[int] = set()
        vel1 = np.zeros(6)
        vel2 = np.zeros(6)
        for ci in range(data.ncon):
            c = data.contact[ci]
            if c.dist > 0.0:
                continue
            b1 = int(model.geom_bodyid[c.geom1])
            b2 = int(model.geom_bodyid[c.geom2])
            r1 = int(model.body_rootid[b1]) if b1 > 0 else 0
            r2 = int(model.body_rootid[b2]) if b2 > 0 else 0
            if r1 > 0:
                touching_roots.add(r1)
            if r2 > 0:
                touching_roots.add(r2)

            v1 = np.zeros(3)
            v2 = np.zeros(3)
            if b1 > 0:
                mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, b1, vel1, 0)
                v1 = vel1[3:6] + np.cross(vel1[:3], c.pos - data.xipos[b1])
            if b2 > 0:
                mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, b2, vel2, 0)
                v2 = vel2[3:6] + np.cross(vel2[:3], c.pos - data.xipos[b2])
            normal = c.frame[:3]  # points from geom1 toward geom2
            approach = float(-np.dot(v2 - v1, normal))
            if approach > CONTACT_IMPACT_SPEED_M_S:
                if r1 > 0:
                    impact_roots.add(r1)
                if r2 > 0:
                    impact_roots.add(r2)

        # Newly touching component (first contact after being airborne) is also an impact candidate
        for r in touching_roots - self._prev_touching_components:
            impact_roots.add(r)
        self._prev_touching_components = touching_roots
        self._pre_step_impact_roots = impact_roots

    def record(
        self,
        model: mujoco.MjModel,
        data: mujoco.MjData,
        *,
        tick: int,
        time_s: float,
        thrust_step: ThrustStep | None,
        propellant: Mapping[str, float],
    ) -> None:
        """Called right after `mj_step2` (while thrust and drag are still applied on `xfrc_applied` and propellant masses are active)."""
        mujoco.mj_rnePostConstraint(model, data)

        # 1. Aggregate active contact wrenches per instance and contact normal totals per root component.
        contact_force_by_inst: dict[str, np.ndarray] = {}
        contact_torque_by_inst: dict[str, np.ndarray] = {}
        component_contact_normal: dict[int, float] = {}
        cforce = np.zeros(6)
        has_active_contact_root: set[int] = set()
        for ci in range(data.ncon):
            c = data.contact[ci]
            if c.dist > 0.0:
                continue
            mujoco.mj_contactForce(model, data, ci, cforce)
            normal_n = float(cforce[0])
            if normal_n <= 0.0 and float(np.linalg.norm(cforce[:3])) == 0.0:
                continue
            r_con = c.frame.reshape(3, 3)
            f_world = r_con.T @ cforce[:3]
            tau_world = r_con.T @ cforce[3:6]
            g1, g2 = int(c.geom1), int(c.geom2)
            b1, b2 = int(model.geom_bodyid[g1]), int(model.geom_bodyid[g2])
            for gid, bid, sign in ((g1, b1, -1.0), (g2, b2, 1.0)):
                if bid <= 0:
                    continue
                root = int(model.body_rootid[bid])
                has_active_contact_root.add(root)
                component_contact_normal[root] = component_contact_normal.get(root, 0.0) + max(0.0, normal_n)
                inst_id = self._geom_to_inst.get(gid)
                if inst_id is None:
                    continue
                f_on = sign * f_world
                tau_on = sign * tau_world
                scom = data.subtree_com[root]
                if inst_id not in contact_force_by_inst:
                    contact_force_by_inst[inst_id] = f_on.copy()
                    contact_torque_by_inst[inst_id] = tau_on + np.cross(c.pos - scom, f_on)
                else:
                    contact_force_by_inst[inst_id] += f_on
                    contact_torque_by_inst[inst_id] += tau_on + np.cross(c.pos - scom, f_on)

        # Determine which root components experienced a rigid-body contact shock on this step.
        shock_roots: set[int] = set()
        for root in has_active_contact_root:
            if root in self._pre_step_impact_roots:
                shock_roots.add(root)
                continue
            # Also check total contact normal force vs component static weight
            comp_mass = float(model.body_subtreemass[root])
            comp_weight = comp_mass * self._gravity_mag
            if comp_weight > 0.0 and component_contact_normal.get(root, 0.0) > CONTACT_SHOCK_WEIGHT_RATIO * comp_weight:
                shock_roots.add(root)

        # 2. Thruster external wrenches per instance (about subtree_com[root]), matching ThrustRun.begin_step.
        thrust_force_by_inst: dict[str, np.ndarray] = {}
        thrust_torque_by_inst: dict[str, np.ndarray] = {}
        if thrust_step is not None:
            for ts in thrust_step.thrusters:
                if ts.thrust == 0.0:
                    continue
                th = self._thrusters_by_act[ts.actuator]
                row = self._body_row[th.body]
                root = int(model.body_rootid[row])
                scom = data.subtree_com[root]
                r_mat = data.xmat[row].reshape(3, 3)
                f_world = ts.thrust * (r_mat @ np.array(th.direction, dtype=np.float64))
                point = data.xpos[row] + r_mat @ np.array(th.position, dtype=np.float64)
                tau_scom = np.cross(point - scom, f_world)
                inst_id = th.instance
                if inst_id not in thrust_force_by_inst:
                    thrust_force_by_inst[inst_id] = f_world
                    thrust_torque_by_inst[inst_id] = tau_scom
                else:
                    thrust_force_by_inst[inst_id] += f_world
                    thrust_torque_by_inst[inst_id] += tau_scom

        # 3. Lumped air drag wrenches per instance (for welded joints; DragRuntime applies at body xipos).
        drag_force_by_inst: dict[str, np.ndarray] = {}
        drag_torque_by_inst: dict[str, np.ndarray] = {}
        if self._drag_rho_fn is not None:
            res = np.zeros(6)
            body_drag_cache: dict[str, tuple[float, np.ndarray, np.ndarray, np.ndarray]] = {}
            for spec in self._specs:
                if not spec.welded or spec.owner_body is None:
                    continue
                b_id = spec.owner_body
                if b_id not in body_drag_cache:
                    row = self._body_row[b_id]
                    x = data.xipos[row]
                    rho = float(self._drag_rho_fn((float(x[0]), float(x[1]), float(x[2]))))
                    if rho == 0.0:
                        body_drag_cache[b_id] = (0.0, np.zeros(3), x, data.subtree_com[int(model.body_rootid[row])])
                    else:
                        mujoco.mj_objectVelocity(model, data, mujoco.mjtObj.mjOBJ_BODY, row, res, 0)
                        v = res[3:6].copy()
                        body_drag_cache[b_id] = (rho, v, x, data.subtree_com[int(model.body_rootid[row])])
                rho, v, xipos, scom = body_drag_cache[b_id]
                if rho == 0.0:
                    continue
                speed = float(np.linalg.norm(v))
                if speed == 0.0:
                    continue
                for inst_id in spec.side_instances:
                    if inst_id in drag_force_by_inst:
                        continue
                    area = self._inst_kin[inst_id].drag_area
                    f_drag = (-0.5 * rho * area * speed) * v
                    drag_force_by_inst[inst_id] = f_drag
                    drag_torque_by_inst[inst_id] = np.cross(xipos - scom, f_drag)

        # 4. Evaluate every joint wrench at its world snap point and decompose in the joint frame.
        for spec in self._specs:
            jid = spec.joint.id
            if jid in self._released_joints:
                continue

            row_a = self._body_row[spec.a_body]
            r_a = data.xmat[row_a].reshape(3, 3)
            jpt_world = data.xpos[row_a] + r_a @ spec.snap_pos_in_a_body
            axis_world = r_a @ spec.axis_in_a_body
            axis_norm = float(np.linalg.norm(axis_world))
            if axis_norm > 0.0:
                axis_world = axis_world / axis_norm

            if not spec.welded:
                assert spec.child_body is not None
                row_c = self._body_row[spec.child_body]
                root = int(model.body_rootid[row_c])
                scom = data.subtree_com[root]
                f_world = data.cfrc_int[row_c, 3:6].copy()
                tau_scom = data.cfrc_int[row_c, :3].copy()
                m_world = tau_scom + np.cross(scom - jpt_world, f_world)
                shock = root in shock_roots
            else:
                assert spec.owner_body is not None
                row_b = self._body_row[spec.owner_body]
                root = int(model.body_rootid[row_b])
                scom = data.subtree_com[root]
                r_b = data.xmat[row_b].reshape(3, 3)
                pos_b = data.xpos[row_b]
                omega = data.cvel[row_b, :3]
                v_scom = data.cvel[row_b, 3:6]
                alpha = data.cacc[row_b, :3]
                a_scom = data.cacc[row_b, 3:6]

                f_total = np.zeros(3)
                tau_scom_total = np.zeros(3)

                for inst_id in spec.side_instances:
                    ik = self._inst_kin[inst_id]
                    # Inertial wrench of dry instance mass
                    f_i, tau_i = self._rigid_part_inertial_scom(
                        ik.dry_mass, ik.dry_com_body, ik.dry_inertia_body, pos_b, r_b, scom, omega, v_scom, alpha, a_scom
                    )
                    f_total += f_i
                    tau_scom_total += tau_i

                    # Propellant mass/inertia on tank instance (if any)
                    store = self._stores_by_inst.get(inst_id)
                    if store is not None:
                        p_mass = float(propellant.get(inst_id, 0.0))
                        if p_mass > 0.0:
                            p_com = np.array(store.centroid, dtype=np.float64)
                            p_inert = p_mass * _inertia6_to_mat(store.inertia_per_kg)
                            fp, tp = self._rigid_part_inertial_scom(
                                p_mass, p_com, p_inert, pos_b, r_b, scom, omega, v_scom, alpha, a_scom
                            )
                            f_total += fp
                            tau_scom_total += tp

                    # Subtract external wrenches on this instance
                    if inst_id in contact_force_by_inst:
                        f_total -= contact_force_by_inst[inst_id]
                        tau_scom_total -= contact_torque_by_inst[inst_id]
                    if inst_id in thrust_force_by_inst:
                        f_total -= thrust_force_by_inst[inst_id]
                        tau_scom_total -= thrust_torque_by_inst[inst_id]
                    if inst_id in drag_force_by_inst:
                        f_total -= drag_force_by_inst[inst_id]
                        tau_scom_total -= drag_torque_by_inst[inst_id]

                for child_id in spec.child_bodies_on_side:
                    c_row = self._body_row[child_id]
                    if int(model.body_parentid[c_row]) == row_b:
                        f_total += data.cfrc_int[c_row, 3:6]
                        tau_scom_total += data.cfrc_int[c_row, :3]

                f_world = spec.flip_sign * f_total
                m_world = spec.flip_sign * (tau_scom_total + np.cross(scom - jpt_world, f_total))
                shock = root in shock_roots

            f_mag = float(np.linalg.norm(f_world))
            f_ax = abs(float(np.dot(f_world, axis_world)))
            f_sh = float(np.linalg.norm(f_world - float(np.dot(f_world, axis_world)) * axis_world))

            m_mag = float(np.linalg.norm(m_world))
            m_tor = abs(float(np.dot(m_world, axis_world)))
            m_ben = float(np.linalg.norm(m_world - float(np.dot(m_world, axis_world)) * axis_world))

            self.samples[jid].append(
                _JointStepSample(
                    tick=tick,
                    time_s=time_s,
                    force_world=(float(f_world[0]), float(f_world[1]), float(f_world[2])),
                    moment_world=(float(m_world[0]), float(m_world[1]), float(m_world[2])),
                    force_mag=f_mag,
                    axial_force=f_ax,
                    shear_force=f_sh,
                    moment_mag=m_mag,
                    bending_moment=m_ben,
                    torsion_moment=m_tor,
                    rigid_contact_impact=shock,
                )
            )

    @staticmethod
    def _rigid_part_inertial_scom(
        mass: float,
        com_body: np.ndarray,
        inertia_body: np.ndarray,
        pos_b: np.ndarray,
        r_b: np.ndarray,
        scom: np.ndarray,
        omega: np.ndarray,
        v_scom: np.ndarray,
        alpha: np.ndarray,
        a_scom: np.ndarray,
    ) -> tuple[np.ndarray, np.ndarray]:
        """Inertial force and moment about `scom` for a sub-mass rigidly attached to body `b`."""
        p_world = pos_b + r_b @ com_body
        r_vec = p_world - scom
        v_p = v_scom + np.cross(omega, r_vec)
        a_p = a_scom + np.cross(alpha, r_vec) + np.cross(omega, v_p)
        f_inert = mass * a_p
        i_world = r_b @ inertia_body @ r_b.T
        tau_com = i_world @ alpha + np.cross(omega, i_world @ omega)
        tau_scom = tau_com + np.cross(r_vec, f_inert)
        return f_inert, tau_scom


# --- Aggregation & public API ----------------------------------------------------------------------------------------


def _validate_quantiles(quantiles: Sequence[float]) -> tuple[float, ...]:
    qs = tuple(float(q) for q in quantiles)
    for q in qs:
        if not (math.isfinite(q) and 0.0 <= q <= 1.0):
            raise ValueError(f"quantile must be finite in [0, 1], got {q!r}")
    return tuple(sorted(set(qs)))


def _channel_stats(
    rows: list[tuple[int, _JointStepSample]],
    getter: Callable[[_JointStepSample], float],
    unit: Unit,
    quantiles: tuple[float, ...],
) -> LoadChannelStats:
    values = np.array([getter(s) for _, s in rows], dtype=np.float64)
    peak_idx = int(np.argmax(values))
    sample_idx, peak_sample = rows[peak_idx]
    q_vals = np.quantile(values, quantiles, method="linear") if quantiles else ()
    q_entries = tuple(
        QuantileEntry(quantile=q, value=float(v), unit=unit)
        for q, v in zip(quantiles, q_vals, strict=True)
    )
    return LoadChannelStats(
        unit=unit,
        peak=float(values[peak_idx]),
        peak_tick=peak_sample.tick,
        peak_time_s=peak_sample.time_s,
        peak_sample_index=sample_idx,
        peak_from_rigid_contact=peak_sample.rigid_contact_impact,
        quantiles=q_entries,
    )


def _static_reference(tree: BodyTree, j: Joint, static_entry: JointLoad) -> StaticJointReference:
    if static_entry.status is not LoadStatus.HANGING:
        interval = (
            (static_entry.load_interval.lower, static_entry.load_interval.upper)
            if static_entry.load_interval is not None
            else None
        )
        return StaticJointReference(
            status=static_entry.status,
            force_magnitude_interval_n=interval,
            reason=static_entry.reason,
        )
    assert static_entry.force is not None and static_entry.moment is not None
    # Reference axis in world coordinates (matching _build_joint_specs)
    design_inst = next(i for i in tree.design.instances if i.id == j.a.instance)
    part = next(p for p in tree.design.parts if p.id == design_inst.part)
    snap = next(s for s in part.snap_points if s.id == j.a.snap_point)
    ci_a = next(c for c in tree.instances if c.instance == j.a.instance)
    snap_q_world = qmul(ci_a.orientation, quat_of(snap.orientation))
    local_axis = DEFAULT_JOINT_AXIS if j.kind is JointKind.FIXED else j.unit_axis
    axis_w = np.array(mv(rot(snap_q_world), local_axis), dtype=np.float64)
    axis_w = axis_w / float(np.linalg.norm(axis_w))

    f_vec = np.array(static_entry.force, dtype=np.float64)
    m_vec = np.array(static_entry.moment, dtype=np.float64)
    f_mag = float(np.linalg.norm(f_vec))
    f_ax = abs(float(np.dot(f_vec, axis_w)))
    f_sh = float(np.linalg.norm(f_vec - float(np.dot(f_vec, axis_w)) * axis_w))
    m_mag = float(np.linalg.norm(m_vec))
    m_tor = abs(float(np.dot(m_vec, axis_w)))
    m_ben = float(np.linalg.norm(m_vec - float(np.dot(m_vec, axis_w)) * axis_w))
    return StaticJointReference(
        status=static_entry.status,
        force_magnitude_n=f_mag,
        axial_force_n=f_ax,
        shear_force_n=f_sh,
        moment_magnitude_nm=m_mag,
        torsion_moment_nm=m_tor,
        bending_moment_nm=m_ben,
    )


def _derive_seed(seed: int, *tags: Any) -> int:
    """Matches `kinetra_judge.mc.derive_seed` so verdict sample draws stay identical without a circular dependency."""
    raw = json.dumps(list(tags), sort_keys=True, separators=(",", ":"), default=str)
    h = hashlib.sha256(f"{int(seed)}|".encode() + raw.encode()).hexdigest()
    return int(h[:8], 16)


def _sample_assumption(a: Assumption, n: int, seed: int) -> tuple[float, ...]:
    d = a.distribution
    if isinstance(d, FixedDistribution):
        return (float(a.value.value),) * n
    rng = np.random.default_rng(_derive_seed(seed, "assumption", a.key))
    if isinstance(d, UniformDistribution):
        x = rng.uniform(d.low, d.high, n)
    elif isinstance(d, NormalDistribution):
        x = rng.normal(d.mean, d.std, n)
        x = np.clip(x, -np.inf if d.clip_low is None else d.clip_low, np.inf if d.clip_high is None else d.clip_high)
    else:
        raise TypeError(f"unsupported distribution {d!r}")
    return tuple(float(v) for v in x)


def _is_random(a: Assumption) -> bool:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return d.low != d.high
    if isinstance(d, NormalDistribution):
        return d.std != 0
    return False


def _run_and_record(
    project: Project,
    *,
    run_id: str,
    project_id: str,
    revision: int,
    duration_s: float,
    seed: int,
    kind: RunKind,
    cache: PartCache | None,
    ground_friction: float | None,
    assumption_values: Mapping[str, float] | None,
    timestep_s: float | None,
    controls: Sequence[RecordedControl],
) -> tuple[PreviewRun, JointLoadRecorder]:
    from ..run.preview import PreviewRun

    run = PreviewRun(
        project,
        run_id=run_id,
        project_id=project_id,
        revision=revision,
        duration_s=duration_s,
        seed=seed,
        kind=kind,
        frame_every_ticks=None,
        cache=cache,
        ground_friction=ground_friction,
        assumption_values=assumption_values,
        timestep_s=timestep_s,
        controls=controls,
    )
    recorder = JointLoadRecorder(run.compiled.tree, run.compiled.thrust, run.compiled.model)
    recorder.set_drag_medium(run.compiled.drag.medium_density)
    run._load_recorder = recorder
    for _ in run:
        pass
    return run, recorder


def _build_table(
    project: Project,
    runs_and_recorders: Sequence[tuple[PreviewRun, JointLoadRecorder]],
    *,
    source_kind: LoadCaseSourceKind,
    duration_s: float,
    seed: int,
    quantiles: tuple[float, ...],
    sampled_assumptions: tuple[str, ...],
    include_static: bool,
) -> JointLoadCaseTable:
    first_run = runs_and_recorders[0][0]
    first_started = first_run.started
    tree = first_run.compiled.tree

    static_ref_by_joint: dict[str, StaticJointReference] = {}
    if include_static and tree.joints:
        try:
            sl: StaticLoads = static_loads(tree)
            for j in tree.joints:
                static_ref_by_joint[j.id] = _static_reference(tree, j, sl.joint(j.id))
        except Exception:
            # e.g. TipoverError when a geom begins below z = 0; omit L0 static reference rather than failing dynamic extraction
            static_ref_by_joint = {}

    welded_by_joint = {s.joint.id: s.welded for s in runs_and_recorders[0][1]._specs}
    model_labels_seen: dict[str, None] = {}
    for run, _ in runs_and_recorders:
        model_labels_seen.update(dict.fromkeys(run.started.model_labels))

    joint_cases: list[JointLoadCase] = []
    any_shock = False

    for j in tree.joints:
        rows: list[tuple[int, _JointStepSample]] = []
        for sample_idx, (_, rec) in enumerate(runs_and_recorders):
            for step_sample in rec.samples[j.id]:
                rows.append((sample_idx, step_sample))
        if not rows:
            raise ValueError(f"joint {j.id!r}: no simulation steps were recorded")

        f_mag = _channel_stats(rows, lambda s: s.force_mag, Unit.N, quantiles)
        f_ax = _channel_stats(rows, lambda s: s.axial_force, Unit.N, quantiles)
        f_sh = _channel_stats(rows, lambda s: s.shear_force, Unit.N, quantiles)
        m_mag = _channel_stats(rows, lambda s: s.moment_mag, Unit.N_M, quantiles)
        m_ben = _channel_stats(rows, lambda s: s.bending_moment, Unit.N_M, quantiles)
        m_tor = _channel_stats(rows, lambda s: s.torsion_moment, Unit.N_M, quantiles)

        # World force/moment vector at peak force magnitude and peak moment magnitude
        peak_f_sample = max(rows, key=lambda pair: pair[1].force_mag)[1]
        peak_m_sample = max(rows, key=lambda pair: pair[1].moment_mag)[1]

        shock_detected = any(
            ch.peak_from_rigid_contact for ch in (f_mag, f_ax, f_sh, m_mag, m_ben, m_tor)
        )
        if shock_detected:
            any_shock = True

        j_labels: list[str] = []
        if shock_detected:
            j_labels.append(RIGID_CONTACT_SHOCK_LABEL)

        joint_cases.append(
            JointLoadCase(
                joint_id=j.id,
                kind=j.kind,
                instance_a=j.a.instance,
                instance_b=j.b.instance,
                snap_a=j.a.snap_point,
                snap_b=j.b.snap_point,
                welded=welded_by_joint[j.id],
                n_samples=len(runs_and_recorders),
                n_steps_total=len(rows),
                force_magnitude=f_mag,
                axial_force=f_ax,
                shear_force=f_sh,
                moment_magnitude=m_mag,
                bending_moment=m_ben,
                torsion_moment=m_tor,
                peak_force_world=peak_f_sample.force_world,
                peak_moment_world=peak_m_sample.moment_world,
                peak_force_tick=peak_f_sample.tick,
                peak_moment_tick=peak_m_sample.tick,
                rigid_contact_impact_detected=shock_detected,
                labels=tuple(j_labels),
                static_reference=static_ref_by_joint.get(j.id),
            )
        )

    table_labels: list[str] = [LOAD_CASE_MODEL_LABEL]
    if any_shock:
        table_labels.append(RIGID_CONTACT_SHOCK_LABEL)

    return JointLoadCaseTable(
        source_kind=source_kind,
        planet=first_started.planet,
        definition_hash=project_hash(project),
        duration_s=duration_s,
        timestep_s=first_started.timestep_s,
        seed=seed,
        n_samples=len(runs_and_recorders),
        quantiles=quantiles,
        platform=first_started.platform,
        sampled_assumptions=sampled_assumptions,
        joints=tuple(joint_cases),
        model_labels=tuple(model_labels_seen),
        labels=tuple(table_labels),
    )


def extract_load_cases(
    project: Project,
    *,
    duration_s: float,
    seed: int = 0,
    project_id: str = "load-cases",
    revision: int = 0,
    run_id: str = "load-cases-0",
    quantiles: Sequence[float] = DEFAULT_QUANTILES,
    cache: PartCache | None = None,
    ground_friction: float | None = None,
    assumption_values: Mapping[str, float] | None = None,
    timestep_s: float | None = None,
    controls: Sequence[RecordedControl] = (),
    include_static: bool = True,
) -> JointLoadCaseTable:
    """Run `project` once (`PreviewRun`) and extract joint load cases (peaks + quantiles) for every joint."""
    qs = _validate_quantiles(quantiles)
    run, rec = _run_and_record(
        project,
        run_id=run_id,
        project_id=project_id,
        revision=revision,
        duration_s=duration_s,
        seed=seed,
        kind=RunKind.PREVIEW,
        cache=cache,
        ground_friction=ground_friction,
        assumption_values=assumption_values,
        timestep_s=timestep_s,
        controls=controls,
    )
    return _build_table(
        project,
        [(run, rec)],
        source_kind=LoadCaseSourceKind.SINGLE_RUN,
        duration_s=duration_s,
        seed=seed,
        quantiles=qs,
        sampled_assumptions=(),
        include_static=include_static,
    )


def extract_verdict_load_cases(
    project: Project,
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str = "verdict-load-cases",
    revision: int = 0,
    quantiles: Sequence[float] = DEFAULT_QUANTILES,
    cache: PartCache | None = None,
    timestep_s: float | None = None,
    controls: Sequence[RecordedControl] = (),
    include_static: bool = True,
) -> JointLoadCaseTable:
    """Run `n` Monte Carlo verdict samples of `project` (matching J-01a's per-row RNG streams) and aggregate
    joint load cases (peaks and quantiles across all samples) for every joint."""
    if n < 1:
        raise ValueError(f"n must be at least 1, got {n}")
    if not 0 <= seed <= MAX_SEED:
        raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed}")
    qs = _validate_quantiles(quantiles)

    table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)
    draws = {a.key: _sample_assumption(a, n, seed) for a in table.rows}
    applied = {"ground_friction"} | {a.key for a in project.assumptions.assumptions if a.binding is not None}
    sampled_keys = tuple(a.key for a in table.rows if _is_random(a) and a.key in applied)

    runs_and_recorders: list[tuple[PreviewRun, JointLoadRecorder]] = []
    for i in range(n):
        sample_values = {k: v[i] for k, v in draws.items()}
        run, rec = _run_and_record(
            project,
            run_id=f"verdict-load-{seed}-{i}",
            project_id=project_id,
            revision=revision,
            duration_s=duration_s,
            seed=seed,
            kind=RunKind.VERDICT_SAMPLE,
            cache=cache,
            ground_friction=sample_values["ground_friction"],
            assumption_values=sample_values,
            timestep_s=timestep_s,
            controls=controls,
        )
        runs_and_recorders.append((run, rec))

    return _build_table(
        project,
        runs_and_recorders,
        source_kind=LoadCaseSourceKind.VERDICT_SAMPLES,
        duration_s=duration_s,
        seed=seed,
        quantiles=qs,
        sampled_assumptions=sampled_keys,
        include_static=include_static,
    )
