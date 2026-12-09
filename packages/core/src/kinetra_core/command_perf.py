"""Incremental / dirty-region validation and reproducible benchmark for `apply_command` (C-02a-perf, #499).

Why this module exists:
`commands.py` originally implemented every edit by dumping the entire `Project` to JSON and calling
`Project.model_validate`, which is O(|project|) per edit and O(n * |project|) per n-edit `CommandBatch`.
For a 1,000-instance assembly and a 200-move batch (assembly drag / mirror clone), that costs seconds.

How incremental validation keeps 100% equivalence with full `Project.model_validate`:
Every sub-model carried by a `Command` (`PartDef`, `Material`, `Instance`, `Joint`, `Actuator`,
`ScheduleEntry`, `ParamValue`, `Pose`, `Assumption`, `TerrainProp`) is already a validated, frozen
Pydantic model, and the input `project` is already a validated, frozen `Project`.
A single edit can only change one collection (or remove a cascading set of dependents) and therefore
can only violate the cross-reference / uniqueness / range / schedule invariants that touch the dirty
region.

Specifically, `Project`'s cross-model invariants are exact and small:
1. `DesignSpec._references`:
   - Collection ID uniqueness (materials, parts, instances, joints, actuators).
   - Instance parameters vs `PartDef.parameters` (name, unit, separator badge, `[min, max]`).
   - Joint ends (`a`, `b`): instance exists, snap point exists on part (unless placeholder),
     snap point used at most once, separator parts only use fixed joints.
   - Actuators: instance exists, part role fits actuator kind, supply instance exists with matching
     role (unless placeholder), motor joint exists, is non-fixed, and connects `act.instance`;
     unique `(kind, instance, joint)` drive tuple.
   - Schedule (`ControlSchedule._unique_ids` + `DesignSpec._references`): unique entry ids;
     `SeparateEntry.separator` exists with role `separator` (unless placeholder);
     `ActuateEntry.actuator` exists, thruster command >= 0, no overlapping `[start, end)` per actuator.
2. `World._unique_prop_ids`: unique terrain prop ids.
3. `AssumptionTable._keys`: unique keys, no planet/engine constant keys.
4. `Project._prop_materials_exist`: every terrain prop's non-None `material` is in `design.materials`.
5. `Project._assumption_bindings_exist_with_the_right_unit`: every bound assumption names an existing
   target with matching unit, and no two assumptions bind the same target.

`apply_command_incremental` validates only the dirty region touched by each edit, builds the updated
frozen models via `model_construct` (reusing all untouched frozen sub-models without JSON dumping or
re-validating them), and emits the exact same `Project`, inverse `Command`, and `CommandRejected`
(`Reason` code, message, and typed `Ref` tuple) as full JSON dump + `Project.model_validate`.

For multi-edit `CommandBatch`, a lightweight mutable working index (`_ProjectState`) is built once
per batch and updated in O(1) per edit, validating every intermediate state incrementally so the
all-or-nothing intermediate-validity guarantee of `apply_command` holds identically while avoiding
O(n * |project|) work.
"""

from __future__ import annotations

import platform
import random
import statistics
import sys
import time
from dataclasses import dataclass
from typing import Any

import pydantic
from pydantic import BaseModel, ValidationError

from .assumption import (
    ENGINE_CONSTANT_NAMES,
    Assumption,
    AssumptionBinding,
    AssumptionTable,
    InstanceParameterBinding,
    MaterialPropertyBinding,
)
from .commands import (
    AddActuator,
    AddAssumption,
    AddControlEntry,
    AddInstance,
    AddJoint,
    AddMaterialDef,
    AddPartDef,
    AddTerrainProp,
    ApplyResult,
    ClearParameter,
    Command,
    CommandBatch,
    CommandRejected,
    EditCommand,
    MoveInstance,
    Reason,
    ReasonCode,
    RelinkInstance,
    RemoveActuator,
    RemoveAssumption,
    RemoveControlEntry,
    RemoveInstance,
    RemoveJoint,
    RemoveMaterialDef,
    RemovePartDef,
    RemoveTerrainProp,
    ReplaceControlEntry,
    ReplaceJoint,
    ReplaceMaterialDef,
    ReplacePartDef,
    ReplaceTerrainProp,
    SelectPlanet,
    SetAssumption,
    SetInstanceMaterial,
    SetParameter,
)
from .conventions import Unit
from .designspec import (
    _ACTUATOR_ROLE,
    _SUPPLY_ROLE,
    ActuateEntry,
    Actuator,
    ActuatorKind,
    ControlSchedule,
    DesignSpec,
    Instance,
    Joint,
    JointKind,
    ParamValue,
    Pose,
    ScheduleEntry,
    SeparateEntry,
    WorldPosition,
)
from .material import Material
from .partdef import SEPARATOR_BADGES, ParamDef, PartDef, PartRole, Quaternion, SnapPoint
from .project import Project, _binding_identity, _binding_unit
from .provenance import Badge, Quantity, Source
from .refs import Ref, RefError, RefKind
from .world import PLANET_CONSTANT_NAMES, TerrainProp, World

# --- helpers matching `commands.py` rejection shape ---------------------------------------------------------


def _ref(kind: RefKind, ident: str) -> Ref:
    return Ref(kind=kind, id=ident)


def _reject(code: ReasonCode, message: str, *refs: Ref) -> CommandRejected:
    return CommandRejected((Reason(code=code, message=message, ids=refs),))


def _invalid_project(where: str, error: RefError | ValueError, fallback_refs: tuple[Ref, ...]) -> CommandRejected:
    named = error.refs if isinstance(error, RefError) else ()
    prefix = f"{where}: " if where else ""
    return CommandRejected(
        (
            Reason(
                code=ReasonCode.INVALID_PROJECT,
                message=f"the result would not be a valid project: {prefix}{error}",
                ids=named or fallback_refs,
            ),
        )
    )


def _slot(index: int | None, length: int, what: str, *refs: Ref) -> int:
    at = length if index is None else index
    if at > length:
        raise _reject(
            ReasonCode.INDEX_OUT_OF_RANGE,
            f"index {at} is past the end of {what} (length {length})",
            *refs,
        )
    return at


def _construct_instance(
    base: Instance,
    *,
    part: str | None = None,
    parameters: tuple[ParamValue, ...] | None = None,
    material: str | None = ...,  # type: ignore[assignment]
    pose: Pose | None = None,
) -> Instance:
    fields_set = set(base.model_fields_set)
    new_part = base.part if part is None else part
    new_params = base.parameters if parameters is None else parameters
    if parameters is not None:
        fields_set.add("parameters")
    if material is ...:
        new_material = base.material
    else:
        new_material = material
        fields_set.add("material")
    new_pose = base.pose if pose is None else pose
    if pose is not None:
        fields_set.add("pose")
    if part is not None:
        fields_set.add("part")
    return Instance.model_construct(
        _fields_set=fields_set,
        id=base.id,
        part=new_part,
        parameters=new_params,
        material=new_material,
        pose=new_pose,
    )


# --- dirty-region validators (100% equivalent to `DesignSpec._references`, `Project` validators) ------------


def _check_instance_against_part(inst: Instance, index: int, part: PartDef | None) -> None:
    """Validate one instance's parameters against its `PartDef` (mirrors `DesignSpec._references`)."""
    if part is None:
        return
    where = f"instances[{index}] ({inst.id!r})"
    defs = {p.name: p for p in part.parameters}
    for v in inst.parameters:
        d = defs.get(v.name)
        if d is None:
            raise RefError(
                f"{where}: part {part.id!r} has no parameter {v.name!r}",
                Ref(kind=RefKind.PARAMETER, id=f"{inst.id}/{v.name}"),
            )
        if v.unit is not d.unit:
            raise RefError(
                f"{where}: parameter {v.name!r} is in {d.unit.value!r}, got {v.unit.value!r}",
                Ref(kind=RefKind.PARAMETER, id=f"{inst.id}/{v.name}"),
            )
        if part.role is PartRole.SEPARATOR and v.badge not in SEPARATOR_BADGES:
            raise RefError(
                f"{where}: parameter {v.name!r} of a separator is declared or a default, not {v.badge.value!r} (B-15)",
                Ref(kind=RefKind.PARAMETER, id=f"{inst.id}/{v.name}"),
            )
        if not d.min.value <= v.value <= d.max.value:
            raise RefError(
                f"{where}: parameter {v.name!r} = {v.value} is outside the part's range [{d.min.value}, {d.max.value}]",
                Ref(kind=RefKind.PARAMETER, id=f"{inst.id}/{v.name}"),
            )


def _check_joint_ends(
    joint: Joint,
    index: int,
    instances_by_id: dict[str, Instance],
    parts_by_id: dict[str, PartDef],
    used_snaps: dict[tuple[str, str], str],
    *,
    ignore_joint_id: str | None = None,
) -> None:
    """Validate one joint's ends against instances, parts, snap uniqueness, and separator rules."""
    for side in ("a", "b"):
        snap_ref = getattr(joint, side)
        where = f"joints[{index}] ({joint.id!r}).{side}"
        inst = instances_by_id.get(snap_ref.instance)
        if inst is None:
            raise RefError(
                f"{where}: unknown instance {snap_ref.instance!r}",
                Ref(kind=RefKind.INSTANCE, id=snap_ref.instance),
                Ref(kind=RefKind.JOINT, id=joint.id),
            )
        part = parts_by_id.get(inst.part)
        if part is not None and snap_ref.snap_point not in {s.id for s in part.snap_points}:
            raise RefError(
                f"{where}: part {inst.part!r} of instance {snap_ref.instance!r} has no snap point {snap_ref.snap_point!r}",
                Ref(kind=RefKind.SNAP_POINT, id=f"{snap_ref.instance}/{snap_ref.snap_point}"),
                Ref(kind=RefKind.JOINT, id=joint.id),
            )
        key = (snap_ref.instance, snap_ref.snap_point)
        owner = used_snaps.get(key)
        if owner is not None and owner != ignore_joint_id:
            raise RefError(
                f"{where}: snap point {snap_ref.snap_point!r} of {snap_ref.instance!r} is already used by joint {owner!r}",
                Ref(kind=RefKind.SNAP_POINT, id=f"{snap_ref.instance}/{snap_ref.snap_point}"),
                Ref(kind=RefKind.JOINT, id=owner),
                Ref(kind=RefKind.JOINT, id=joint.id),
            )
        if part is not None and part.role is PartRole.SEPARATOR and joint.kind is not JointKind.FIXED:
            raise RefError(
                f"{where}: a separator holds its two parts with fixed joints, but joint {joint.id!r} is a {joint.kind.value}",
                Ref(kind=RefKind.INSTANCE, id=snap_ref.instance),
                Ref(kind=RefKind.JOINT, id=joint.id),
            )


def _check_actuator(
    act: Actuator,
    index: int,
    instances_by_id: dict[str, Instance],
    parts_by_id: dict[str, PartDef],
    joints_by_id: dict[str, Joint],
    drives: dict[tuple[ActuatorKind, str, str | None], str],
    *,
    ignore_actuator_id: str | None = None,
) -> None:
    """Validate one actuator against its instance, part role, supply, joint, and drive uniqueness."""
    where = f"actuators[{index}] ({act.id!r})"
    inst = instances_by_id.get(act.instance)
    if inst is None:
        raise RefError(
            f"{where}: unknown instance {act.instance!r}",
            Ref(kind=RefKind.INSTANCE, id=act.instance),
            Ref(kind=RefKind.ACTUATOR, id=act.id),
        )
    actuated_part = parts_by_id.get(inst.part)
    role = None if actuated_part is None else actuated_part.role
    want_role = _ACTUATOR_ROLE[act.kind]
    if role is not None and role is not want_role:
        raise RefError(
            f"{where}: a {act.kind.value} drives a part with role {want_role.value!r}, "
            f"but instance {act.instance!r} is part {inst.part!r} with role {role.value!r}",
            Ref(kind=RefKind.INSTANCE, id=act.instance),
            Ref(kind=RefKind.PART, id=inst.part),
            Ref(kind=RefKind.ACTUATOR, id=act.id),
        )
    if act.supply is not None:
        source = instances_by_id.get(act.supply)
        if source is None:
            raise RefError(
                f"{where}: unknown supply instance {act.supply!r}",
                Ref(kind=RefKind.INSTANCE, id=act.supply),
                Ref(kind=RefKind.ACTUATOR, id=act.id),
            )
        source_part = parts_by_id.get(source.part)
        have, need = (None if source_part is None else source_part.role), _SUPPLY_ROLE[act.kind]
        if source_part is not None and have is not need:
            raise RefError(
                f"{where}: a {act.kind.value} draws from a part with role {need.value!r}, but supply {act.supply!r} "
                f"is part {source.part!r} with {'no role' if have is None else f'role {have.value!r}'}",
                Ref(kind=RefKind.INSTANCE, id=act.supply),
                Ref(kind=RefKind.PART, id=source.part),
                Ref(kind=RefKind.ACTUATOR, id=act.id),
            )
    if act.joint is not None:
        joint = joints_by_id.get(act.joint)
        if joint is None:
            raise RefError(
                f"{where}: unknown joint {act.joint!r}",
                Ref(kind=RefKind.JOINT, id=act.joint),
                Ref(kind=RefKind.ACTUATOR, id=act.id),
            )
        if joint.kind is JointKind.FIXED:
            raise RefError(
                f"{where}: joint {act.joint!r} is fixed, nothing to drive",
                Ref(kind=RefKind.JOINT, id=act.joint),
                Ref(kind=RefKind.ACTUATOR, id=act.id),
            )
        if act.instance not in (joint.a.instance, joint.b.instance):
            raise RefError(
                f"{where}: instance {act.instance!r} is not at either end of joint {act.joint!r}",
                Ref(kind=RefKind.INSTANCE, id=act.instance),
                Ref(kind=RefKind.JOINT, id=act.joint),
                Ref(kind=RefKind.ACTUATOR, id=act.id),
            )
    drive = (act.kind, act.instance, act.joint)
    existing = drives.get(drive)
    if existing is not None and existing != ignore_actuator_id:
        raise RefError(
            f"actuators[{index}] ({act.id!r}): same {act.kind.value} on instance {act.instance!r}"
            f"{'' if act.joint is None else f' and joint {act.joint!r}'} as actuator {existing!r}",
            Ref(kind=RefKind.ACTUATOR, id=act.id),
            Ref(kind=RefKind.ACTUATOR, id=existing),
        )


def _check_schedule_entry(
    entry: ScheduleEntry,
    index: int,
    instances_by_id: dict[str, Instance],
    parts_by_id: dict[str, PartDef],
    actuators_by_id: dict[str, Actuator],
    entries_for_actuator: list[ActuateEntry],
) -> None:
    """Validate one schedule entry (separator role, actuator reference, thruster range, interval overlap)."""
    where = f"schedule.entries[{index}]"
    if isinstance(entry, SeparateEntry):
        held = instances_by_id.get(entry.separator)
        if held is None:
            raise RefError(
                f"{where}: unknown separator instance {entry.separator!r}",
                Ref(kind=RefKind.INSTANCE, id=entry.separator),
                Ref(kind=RefKind.SCHEDULE_ENTRY, id=entry.id),
            )
        held_part = parts_by_id.get(held.part)
        if held_part is not None and held_part.role is not PartRole.SEPARATOR:
            raise RefError(
                f"{where}: a separation releases a separator, but instance {entry.separator!r} is part {held.part!r} "
                f"with {'no role' if held_part.role is None else f'role {held_part.role.value!r}'}",
                Ref(kind=RefKind.INSTANCE, id=entry.separator),
                Ref(kind=RefKind.PART, id=held.part),
                Ref(kind=RefKind.SCHEDULE_ENTRY, id=entry.id),
            )
        return
    act = actuators_by_id.get(entry.actuator)
    if act is None:
        raise RefError(
            f"{where}: unknown actuator {entry.actuator!r}",
            Ref(kind=RefKind.ACTUATOR, id=entry.actuator),
            Ref(kind=RefKind.SCHEDULE_ENTRY, id=entry.id),
        )
    if act.kind is ActuatorKind.THRUSTER and entry.command < 0:
        raise RefError(
            f"{where}: thruster {act.id!r} takes a command in [0, 1], got {entry.command}",
            Ref(kind=RefKind.SCHEDULE_ENTRY, id=entry.id),
            Ref(kind=RefKind.ACTUATOR, id=act.id),
        )
    ordered = sorted(entries_for_actuator, key=lambda e: e.start)
    for prev, nxt in zip(ordered, ordered[1:]):
        if nxt.start < prev.end:
            raise RefError(
                f"schedule: actuator {entry.actuator!r} has overlapping entries "
                f"[{prev.start}, {prev.end}) and [{nxt.start}, {nxt.end})",
                Ref(kind=RefKind.SCHEDULE_ENTRY, id=prev.id),
                Ref(kind=RefKind.SCHEDULE_ENTRY, id=nxt.id),
                Ref(kind=RefKind.ACTUATOR, id=entry.actuator),
            )


def _check_assumption_binding(
    assumption: Assumption,
    design: DesignSpec,
    existing_bindings: dict[tuple[str, ...], str],
    *,
    ignore_key: str | None = None,
) -> None:
    """Validate one assumption's binding against `design` and existing bindings."""
    binding = assumption.binding
    if binding is None:
        return
    try:
        unit, target = _binding_unit(design, binding)
    except RefError as error:
        raise RefError(
            f"assumption {assumption.key!r}: {error}",
            Ref(kind=RefKind.ASSUMPTION, id=assumption.key),
            *error.refs,
        ) from None
    if assumption.value.unit is not unit:
        raise RefError(
            f"assumption {assumption.key!r} is in {assumption.value.unit.value!r}, "
            f"but its binding target is in {unit.value!r}",
            Ref(kind=RefKind.ASSUMPTION, id=assumption.key),
            target,
        )
    identity = _binding_identity(binding)
    other = existing_bindings.get(identity)
    if other is not None and other != ignore_key:
        raise RefError(
            f"assumptions {other!r} and {assumption.key!r} bind the same design value",
            Ref(kind=RefKind.ASSUMPTION, id=other),
            Ref(kind=RefKind.ASSUMPTION, id=assumption.key),
            target,
        )


def _check_all_assumption_bindings(design: DesignSpec, assumptions: tuple[Assumption, ...]) -> None:
    """Re-verify every bound assumption (only called when definitions/instances that may be bound change)."""
    if not any(a.binding is not None for a in assumptions):
        return
    seen: dict[tuple[str, ...], str] = {}
    for assumption in assumptions:
        binding = assumption.binding
        if binding is None:
            continue
        _check_assumption_binding(assumption, design, seen)
        seen[_binding_identity(binding)] = assumption.key


# --- stateful incremental working context (used for single edits & batches) ---------------------------------


class _IncrementalSession:
    """Mutable working copy of a `Project` plus O(1) lookup indices for dirty-region validation.

    Never mutates the original `Project`. Indices are built lazily only when an edit needs them,
    so a single `MoveInstance` or a batch of `MoveInstance`s only indexes `instances` once in O(N)
    and then runs every move in O(1).
    """

    def __init__(self, project: Project) -> None:
        self._source = project
        d = project.design
        self.materials: list[Material] = list(d.materials)
        self.parts: list[PartDef] = list(d.parts)
        self.instances: list[Instance] = list(d.instances)
        self.joints: list[Joint] = list(d.joints)
        self.actuators: list[Actuator] = list(d.actuators)
        self.entries: list[ScheduleEntry] = list(d.schedule.entries)
        self.planet: str = project.world.planet
        self.terrain_props: list[TerrainProp] = list(project.world.terrain_props)
        self.assumptions: list[Assumption] = list(project.assumptions.assumptions)

        self._design_dirty = False
        self._schedule_dirty = False
        self._world_dirty = False
        self._assumptions_dirty = False

        # Lazy O(1) indices: None until first requested.
        self._inst_pos: dict[str, int] | None = None
        self._part_pos: dict[str, int] | None = None
        self._mat_pos: dict[str, int] | None = None
        self._joint_pos: dict[str, int] | None = None
        self._act_pos: dict[str, int] | None = None
        self._entry_pos: dict[str, int] | None = None
        self._prop_pos: dict[str, int] | None = None
        self._assumption_pos: dict[str, int] | None = None

    # --- lazy index builders --------------------------------------------------------------------------------

    def _get_inst_pos(self) -> dict[str, int]:
        if self._inst_pos is None:
            self._inst_pos = {item.id: i for i, item in enumerate(self.instances)}
        return self._inst_pos

    def _get_part_pos(self) -> dict[str, int]:
        if self._part_pos is None:
            self._part_pos = {item.id: i for i, item in enumerate(self.parts)}
        return self._part_pos

    def _get_mat_pos(self) -> dict[str, int]:
        if self._mat_pos is None:
            self._mat_pos = {item.id: i for i, item in enumerate(self.materials)}
        return self._mat_pos

    def _get_joint_pos(self) -> dict[str, int]:
        if self._joint_pos is None:
            self._joint_pos = {item.id: i for i, item in enumerate(self.joints)}
        return self._joint_pos

    def _get_act_pos(self) -> dict[str, int]:
        if self._act_pos is None:
            self._act_pos = {item.id: i for i, item in enumerate(self.actuators)}
        return self._act_pos

    def _get_entry_pos(self) -> dict[str, int]:
        if self._entry_pos is None:
            self._entry_pos = {item.id: i for i, item in enumerate(self.entries)}
        return self._entry_pos

    def _get_prop_pos(self) -> dict[str, int]:
        if self._prop_pos is None:
            self._prop_pos = {item.id: i for i, item in enumerate(self.terrain_props)}
        return self._prop_pos

    def _get_assumption_pos(self) -> dict[str, int]:
        if self._assumption_pos is None:
            self._assumption_pos = {item.key: i for i, item in enumerate(self.assumptions)}
        return self._assumption_pos

    def _parts_by_id(self) -> dict[str, PartDef]:
        return {p.id: p for p in self.parts}

    def _instances_by_id(self) -> dict[str, Instance]:
        return {i.id: i for i in self.instances}

    def _joints_by_id(self) -> dict[str, Joint]:
        return {j.id: j for j in self.joints}

    def _actuators_by_id(self) -> dict[str, Actuator]:
        return {a.id: a for a in self.actuators}

    def _used_snaps(self) -> dict[tuple[str, str], str]:
        used: dict[tuple[str, str], str] = {}
        for j in self.joints:
            used[(j.a.instance, j.a.snap_point)] = j.id
            used[(j.b.instance, j.b.snap_point)] = j.id
        return used

    def _drives(self) -> dict[tuple[ActuatorKind, str, str | None], str]:
        return {(a.kind, a.instance, a.joint): a.id for a in self.actuators}

    def _find_index(self, pos_map: dict[str, int], ident: str, kind: RefKind, what: str) -> int:
        at = pos_map.get(ident)
        if at is None:
            raise _reject(ReasonCode.UNKNOWN_ID, f"no {what} {ident!r}", _ref(kind, ident))
        return at

    def _ensure_absent(self, pos_map: dict[str, int], ident: str, kind: RefKind, what: str) -> None:
        if ident in pos_map:
            raise _reject(ReasonCode.DUPLICATE_ID, f"{what} {ident!r} already exists", _ref(kind, ident))

    # --- materialization into frozen Pydantic models --------------------------------------------------------

    def _current_design(self) -> DesignSpec:
        base_d = self._source.design
        if self._schedule_dirty:
            sched_fields = set(base_d.schedule.model_fields_set) | {"entries"}
            schedule = ControlSchedule.model_construct(_fields_set=sched_fields, entries=tuple(self.entries))
        else:
            schedule = base_d.schedule
        if not self._design_dirty and not self._schedule_dirty:
            return base_d
        d_fields = set(base_d.model_fields_set)
        if self.materials:
            d_fields.add("materials")
        if self.parts:
            d_fields.add("parts")
        if self.instances:
            d_fields.add("instances")
        if self.joints:
            d_fields.add("joints")
        if self.actuators:
            d_fields.add("actuators")
        if self._schedule_dirty:
            d_fields.add("schedule")
        return DesignSpec.model_construct(
            _fields_set=d_fields,
            materials=tuple(self.materials),
            parts=tuple(self.parts),
            instances=tuple(self.instances),
            joints=tuple(self.joints),
            actuators=tuple(self.actuators),
            schedule=schedule,
        )

    def build_project(self) -> Project:
        design = self._current_design()
        if self._world_dirty:
            w_fields = set(self._source.world.model_fields_set) | {"planet"}
            if self.terrain_props:
                w_fields.add("terrain_props")
            world = World.model_construct(
                _fields_set=w_fields,
                planet=self.planet,
                terrain_props=tuple(self.terrain_props),
            )
        else:
            world = self._source.world
        if self._assumptions_dirty:
            a_fields = set(self._source.assumptions.model_fields_set) | {"assumptions"}
            assumptions = AssumptionTable.model_construct(
                _fields_set=a_fields,
                assumptions=tuple(self.assumptions),
            )
        else:
            assumptions = self._source.assumptions
        p_fields = set(self._source.model_fields_set)
        if self._design_dirty or self._schedule_dirty:
            p_fields.add("design")
        if self._world_dirty:
            p_fields.add("world")
        if self._assumptions_dirty:
            p_fields.add("assumptions")
        return Project.model_construct(
            _fields_set=p_fields,
            design=design,
            world=world,
            assumptions=assumptions,
        )

    # --- helpers for cascading removals & part-definition re-checks -----------------------------------------

    def _dependents(
        self,
        *,
        instance: str | None = None,
        joint_ids: set[str] = frozenset(),  # type: ignore[assignment]
        actuator_ids: set[str] = frozenset(),  # type: ignore[assignment]
    ) -> tuple[list[tuple[int, Joint]], list[tuple[int, Actuator]], list[tuple[int, ScheduleEntry]]]:
        joints = [
            (n, j)
            for n, j in enumerate(self.joints)
            if j.id in joint_ids or instance in (j.a.instance, j.b.instance)
        ]
        removed_joints = {j.id for _, j in joints}
        actuators = [
            (n, a)
            for n, a in enumerate(self.actuators)
            if a.id in actuator_ids
            or a.instance == instance
            or (instance is not None and a.supply == instance)
            or (a.joint is not None and a.joint in removed_joints)
        ]
        removed_actuators = {a.id for _, a in actuators}
        entries = [
            (n, e)
            for n, e in enumerate(self.entries)
            if (isinstance(e, ActuateEntry) and e.actuator in removed_actuators)
            or (isinstance(e, SeparateEntry) and instance is not None and e.separator == instance)
        ]
        return joints, actuators, entries

    def _restore(
        self,
        joints: list[tuple[int, Joint]],
        actuators: list[tuple[int, Actuator]],
        entries: list[tuple[int, ScheduleEntry]],
    ) -> tuple[EditCommand, ...]:
        return (
            *(AddJoint(type="add_joint", joint=j, index=n) for n, j in joints),
            *(AddActuator(type="add_actuator", actuator=a, index=n) for n, a in actuators),
            *(AddControlEntry(type="add_control_entry", entry=e, index=n) for n, e in entries),
        )

    def _validate_part_users(self, part: PartDef, parts_by_id: dict[str, PartDef], refs: tuple[Ref, ...]) -> None:
        """Re-check only instances, joints, actuators, and separation entries that touch `part.id`."""
        instances_by_id = self._instances_by_id()
        affected_inst_ids: set[str] = set()
        try:
            for n, inst in enumerate(self.instances):
                if inst.part == part.id:
                    affected_inst_ids.add(inst.id)
                    _check_instance_against_part(inst, n, part)
            if affected_inst_ids:
                used_snaps = self._used_snaps()
                for n, joint in enumerate(self.joints):
                    if joint.a.instance in affected_inst_ids or joint.b.instance in affected_inst_ids:
                        _check_joint_ends(
                            joint, n, instances_by_id, parts_by_id, used_snaps, ignore_joint_id=joint.id
                        )
                joints_by_id = self._joints_by_id()
                drives = self._drives()
                for n, act in enumerate(self.actuators):
                    if act.instance in affected_inst_ids or (act.supply is not None and act.supply in affected_inst_ids):
                        _check_actuator(
                            act,
                            n,
                            instances_by_id,
                            parts_by_id,
                            joints_by_id,
                            drives,
                            ignore_actuator_id=act.id,
                        )
                actuators_by_id = self._actuators_by_id()
                for n, entry in enumerate(self.entries):
                    if isinstance(entry, SeparateEntry) and entry.separator in affected_inst_ids:
                        _check_schedule_entry(entry, n, instances_by_id, parts_by_id, actuators_by_id, [])
        except RefError as err:
            raise _invalid_project("design", err, refs) from None

    def _validate_bindings_after(
        self,
        *,
        parts: list[PartDef] | None = None,
        materials: list[Material] | None = None,
        instances: list[Instance] | None = None,
        assumptions: list[Assumption] | None = None,
        refs: tuple[Ref, ...],
    ) -> None:
        assump_list = self.assumptions if assumptions is None else assumptions
        if not any(a.binding is not None for a in assump_list):
            return
        candidate_design = DesignSpec.model_construct(
            materials=tuple(self.materials if materials is None else materials),
            parts=tuple(self.parts if parts is None else parts),
            instances=tuple(self.instances if instances is None else instances),
            joints=tuple(self.joints),
            actuators=tuple(self.actuators),
            schedule=ControlSchedule.model_construct(entries=tuple(self.entries)),
        )
        try:
            _check_all_assumption_bindings(candidate_design, tuple(assump_list))
        except RefError as err:
            raise _invalid_project("", err, refs) from None

    # --- apply one EditCommand incrementally ----------------------------------------------------------------

    def apply_edit(self, c: EditCommand) -> tuple[EditCommand, ...]:
        """Validate dirty region, update working state in place, and return inverse edit(s).

        If validation fails, working state is NOT mutated before raising `CommandRejected`.
        """
        match c:
            case MoveInstance():
                # O(1) lookup and pose swap: pose affects no cross-reference, uniqueness, or range invariant.
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.id, RefKind.INSTANCE, "instance")
                old_inst = self.instances[at]
                self.instances[at] = _construct_instance(old_inst, pose=c.pose)
                self._design_dirty = True
                return (MoveInstance(type="move_instance", id=c.id, pose=old_inst.pose),)

            case SelectPlanet():
                # O(1): `c.planet` is already validated against ID_PATTERN by `SelectPlanet`.
                old_planet = self.planet
                self.planet = c.planet
                self._world_dirty = True
                return (SelectPlanet(type="select_planet", planet=old_planet),)

            case SetParameter():
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.instance, RefKind.INSTANCE, "instance")
                inst = self.instances[at]
                names = [v.name for v in inst.parameters]
                refs = (_ref(RefKind.PARAMETER, f"{c.instance}/{c.parameter.name}"),)
                if c.parameter.name in names:
                    if c.index is not None:
                        raise _reject(
                            ReasonCode.INVALID_COMMAND,
                            f"{c.parameter.name!r} is set already: no index",
                            *refs,
                        )
                    k = names.index(c.parameter.name)
                    new_params = list(inst.parameters)
                    old_param = new_params[k]
                    new_params[k] = c.parameter
                    inverse: tuple[EditCommand, ...] = (
                        SetParameter(type="set_parameter", instance=c.instance, parameter=old_param),
                    )
                else:
                    k = _slot(c.index, len(names), f"parameters of {c.instance!r}", *refs)
                    new_params = list(inst.parameters)
                    new_params.insert(k, c.parameter)
                    inverse = (ClearParameter(type="clear_parameter", instance=c.instance, name=c.parameter.name),)
                new_inst = _construct_instance(inst, parameters=tuple(new_params))
                part_pos = self._get_part_pos()
                part = self.parts[part_pos[inst.part]] if inst.part in part_pos else None
                try:
                    _check_instance_against_part(new_inst, at, part)
                except RefError as err:
                    raise _invalid_project("design", err, refs) from None
                self.instances[at] = new_inst
                self._design_dirty = True
                return inverse

            case ClearParameter():
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.instance, RefKind.INSTANCE, "instance")
                inst = self.instances[at]
                names = [v.name for v in inst.parameters]
                refs = (_ref(RefKind.PARAMETER, f"{c.instance}/{c.name}"),)
                if c.name not in names:
                    raise _reject(
                        ReasonCode.UNKNOWN_ID,
                        f"instance {c.instance!r} has no parameter {c.name!r} set",
                        *refs,
                    )
                k = names.index(c.name)
                old_param = inst.parameters[k]
                new_params = inst.parameters[:k] + inst.parameters[k + 1 :]
                self.instances[at] = _construct_instance(inst, parameters=new_params)
                self._design_dirty = True
                return (SetParameter(type="set_parameter", instance=c.instance, parameter=old_param, index=k),)

            case SetInstanceMaterial():
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.id, RefKind.INSTANCE, "instance")
                old_inst = self.instances[at]
                # C-06 allows missing material on an instance (placeholder); no DesignSpec invariant fails.
                self.instances[at] = _construct_instance(old_inst, material=c.material)
                self._design_dirty = True
                return (SetInstanceMaterial(type="set_instance_material", id=c.id, material=old_inst.material),)

            case AddInstance():
                ref = _ref(RefKind.INSTANCE, c.instance.id)
                inst_pos = self._get_inst_pos()
                self._ensure_absent(inst_pos, c.instance.id, RefKind.INSTANCE, "instance")
                at = _slot(c.index, len(self.instances), "instances", ref)
                part_pos = self._get_part_pos()
                part = self.parts[part_pos[c.instance.part]] if c.instance.part in part_pos else None
                try:
                    _check_instance_against_part(c.instance, at, part)
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.instances.insert(at, c.instance)
                if at == len(self.instances) - 1:
                    inst_pos[c.instance.id] = at
                else:
                    self._inst_pos = None
                self._design_dirty = True
                return (RemoveInstance(type="remove_instance", id=c.instance.id),)

            case RelinkInstance():
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.id, RefKind.INSTANCE, "instance")
                refs = (_ref(RefKind.INSTANCE, c.id), _ref(RefKind.PART, c.part))
                old_inst = self.instances[at]
                new_inst = _construct_instance(old_inst, part=c.part)
                parts_by_id = self._parts_by_id()
                new_part = parts_by_id.get(c.part)
                instances_by_id = self._instances_by_id()
                instances_by_id[c.id] = new_inst
                try:
                    _check_instance_against_part(new_inst, at, new_part)
                    used_snaps = self._used_snaps()
                    for n, joint in enumerate(self.joints):
                        if joint.a.instance == c.id or joint.b.instance == c.id:
                            _check_joint_ends(
                                joint, n, instances_by_id, parts_by_id, used_snaps, ignore_joint_id=joint.id
                            )
                    joints_by_id = self._joints_by_id()
                    drives = self._drives()
                    for n, act in enumerate(self.actuators):
                        if act.instance == c.id or act.supply == c.id:
                            _check_actuator(
                                act,
                                n,
                                instances_by_id,
                                parts_by_id,
                                joints_by_id,
                                drives,
                                ignore_actuator_id=act.id,
                            )
                    actuators_by_id = self._actuators_by_id()
                    for n, entry in enumerate(self.entries):
                        if isinstance(entry, SeparateEntry) and entry.separator == c.id:
                            _check_schedule_entry(entry, n, instances_by_id, parts_by_id, actuators_by_id, [])
                except RefError as err:
                    raise _invalid_project("design", err, refs) from None
                cand_instances = list(self.instances)
                cand_instances[at] = new_inst
                self._validate_bindings_after(instances=cand_instances, refs=refs)
                self.instances[at] = new_inst
                self._design_dirty = True
                return (RelinkInstance(type="relink_instance", id=c.id, part=old_inst.part),)

            case RemoveInstance():
                ref = _ref(RefKind.INSTANCE, c.id)
                inst_pos = self._get_inst_pos()
                at = self._find_index(inst_pos, c.id, RefKind.INSTANCE, "instance")
                old_inst = self.instances[at]
                cand_instances = self.instances[:at] + self.instances[at + 1 :]
                self._validate_bindings_after(instances=cand_instances, refs=(ref,))
                joints, actuators, entries = self._dependents(instance=c.id)
                self.instances.pop(at)
                self._inst_pos = None
                if joints:
                    j_ids = {j.id for _, j in joints}
                    self.joints = [j for j in self.joints if j.id not in j_ids]
                    self._joint_pos = None
                if actuators:
                    a_ids = {a.id for _, a in actuators}
                    self.actuators = [a for a in self.actuators if a.id not in a_ids]
                    self._act_pos = None
                if entries:
                    e_ids = {e.id for _, e in entries}
                    self.entries = [e for e in self.entries if e.id not in e_ids]
                    self._entry_pos = None
                    self._schedule_dirty = True
                self._design_dirty = True
                return (
                    AddInstance(type="add_instance", instance=old_inst, index=at),
                    *self._restore(joints, actuators, entries),
                )

            case AddPartDef():
                ref = _ref(RefKind.PART, c.part.id)
                part_pos = self._get_part_pos()
                self._ensure_absent(part_pos, c.part.id, RefKind.PART, "part")
                at = _slot(c.index, len(self.parts), "parts", ref)
                parts_by_id = self._parts_by_id()
                parts_by_id[c.part.id] = c.part
                self._validate_part_users(c.part, parts_by_id, (ref,))
                cand_parts = list(self.parts)
                cand_parts.insert(at, c.part)
                self._validate_bindings_after(parts=cand_parts, refs=(ref,))
                relinks = any(i.part == c.part.id for i in self.instances)
                self.parts.insert(at, c.part)
                self._part_pos = None
                self._design_dirty = True
                return (RemovePartDef(type="remove_part_def", id=c.part.id, unlink=relinks),)

            case ReplacePartDef():
                ref = _ref(RefKind.PART, c.part.id)
                part_pos = self._get_part_pos()
                at = self._find_index(part_pos, c.part.id, RefKind.PART, "part definition")
                old_part = self.parts[at]
                parts_by_id = self._parts_by_id()
                parts_by_id[c.part.id] = c.part
                self._validate_part_users(c.part, parts_by_id, (ref,))
                cand_parts = list(self.parts)
                cand_parts[at] = c.part
                self._validate_bindings_after(parts=cand_parts, refs=(ref,))
                self.parts[at] = c.part
                self._design_dirty = True
                return (ReplacePartDef(type="replace_part_def", part=old_part),)

            case RemovePartDef():
                part_pos = self._get_part_pos()
                at = self._find_index(part_pos, c.id, RefKind.PART, "part definition")
                users = [i.id for i in self.instances if i.part == c.id]
                if users and not c.unlink:
                    raise _reject(
                        ReasonCode.IN_USE,
                        f"part {c.id!r} is used by instances {users}",
                        _ref(RefKind.PART, c.id),
                        *(_ref(RefKind.INSTANCE, u) for u in users),
                    )
                cand_parts = self.parts[:at] + self.parts[at + 1 :]
                self._validate_bindings_after(parts=cand_parts, refs=(_ref(RefKind.PART, c.id),))
                old_part = self.parts.pop(at)
                self._part_pos = None
                self._design_dirty = True
                return (AddPartDef(type="add_part_def", part=old_part, index=at),)

            case AddMaterialDef():
                ref = _ref(RefKind.MATERIAL, c.material.id)
                mat_pos = self._get_mat_pos()
                self._ensure_absent(mat_pos, c.material.id, RefKind.MATERIAL, "material")
                at = _slot(c.index, len(self.materials), "materials", ref)
                relinks = any(i.material == c.material.id for i in self.instances)
                self.materials.insert(at, c.material)
                self._mat_pos = None
                self._design_dirty = True
                return (RemoveMaterialDef(type="remove_material_def", id=c.material.id, unlink=relinks),)

            case ReplaceMaterialDef():
                ref = _ref(RefKind.MATERIAL, c.material.id)
                mat_pos = self._get_mat_pos()
                at = self._find_index(mat_pos, c.material.id, RefKind.MATERIAL, "material definition")
                old_mat = self.materials[at]
                cand_mats = list(self.materials)
                cand_mats[at] = c.material
                self._validate_bindings_after(materials=cand_mats, refs=(ref,))
                self.materials[at] = c.material
                self._design_dirty = True
                return (ReplaceMaterialDef(type="replace_material_def", material=old_mat),)

            case RemoveMaterialDef():
                mat_pos = self._get_mat_pos()
                at = self._find_index(mat_pos, c.id, RefKind.MATERIAL, "material definition")
                users = [_ref(RefKind.INSTANCE, i.id) for i in self.instances if i.material == c.id]
                users += [_ref(RefKind.PROP, p.id) for p in self.terrain_props if p.material == c.id]
                if any(u.kind is RefKind.PROP for u in users) or (users and not c.unlink):
                    raise _reject(
                        ReasonCode.IN_USE,
                        f"material {c.id!r} is used by {[u.id for u in users]}",
                        _ref(RefKind.MATERIAL, c.id),
                        *users,
                    )
                cand_mats = self.materials[:at] + self.materials[at + 1 :]
                self._validate_bindings_after(materials=cand_mats, refs=(_ref(RefKind.MATERIAL, c.id),))
                old_mat = self.materials.pop(at)
                self._mat_pos = None
                self._design_dirty = True
                return (AddMaterialDef(type="add_material_def", material=old_mat, index=at),)

            case AddJoint():
                ref = _ref(RefKind.JOINT, c.joint.id)
                joint_pos = self._get_joint_pos()
                self._ensure_absent(joint_pos, c.joint.id, RefKind.JOINT, "joint")
                at = _slot(c.index, len(self.joints), "joints", ref)
                try:
                    _check_joint_ends(
                        c.joint,
                        at,
                        self._instances_by_id(),
                        self._parts_by_id(),
                        self._used_snaps(),
                    )
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.joints.insert(at, c.joint)
                if at == len(self.joints) - 1:
                    joint_pos[c.joint.id] = at
                else:
                    self._joint_pos = None
                self._design_dirty = True
                return (RemoveJoint(type="remove_joint", id=c.joint.id),)

            case ReplaceJoint():
                ref = _ref(RefKind.JOINT, c.joint.id)
                joint_pos = self._get_joint_pos()
                at = self._find_index(joint_pos, c.joint.id, RefKind.JOINT, "joint")
                old_joint = self.joints[at]
                instances_by_id = self._instances_by_id()
                parts_by_id = self._parts_by_id()
                used_snaps = self._used_snaps()
                joints_by_id = self._joints_by_id()
                joints_by_id[c.joint.id] = c.joint
                drives = self._drives()
                try:
                    _check_joint_ends(
                        c.joint,
                        at,
                        instances_by_id,
                        parts_by_id,
                        used_snaps,
                        ignore_joint_id=c.joint.id,
                    )
                    for n, act in enumerate(self.actuators):
                        if act.joint == c.joint.id:
                            _check_actuator(
                                act,
                                n,
                                instances_by_id,
                                parts_by_id,
                                joints_by_id,
                                drives,
                                ignore_actuator_id=act.id,
                            )
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.joints[at] = c.joint
                self._design_dirty = True
                return (ReplaceJoint(type="replace_joint", joint=old_joint),)

            case RemoveJoint():
                joint_pos = self._get_joint_pos()
                self._find_index(joint_pos, c.id, RefKind.JOINT, "joint")
                joints, actuators, entries = self._dependents(joint_ids={c.id})
                j_ids = {j.id for _, j in joints}
                self.joints = [j for j in self.joints if j.id not in j_ids]
                self._joint_pos = None
                if actuators:
                    a_ids = {a.id for _, a in actuators}
                    self.actuators = [a for a in self.actuators if a.id not in a_ids]
                    self._act_pos = None
                if entries:
                    e_ids = {e.id for _, e in entries}
                    self.entries = [e for e in self.entries if e.id not in e_ids]
                    self._entry_pos = None
                    self._schedule_dirty = True
                self._design_dirty = True
                return self._restore(joints, actuators, entries)

            case AddActuator():
                ref = _ref(RefKind.ACTUATOR, c.actuator.id)
                act_pos = self._get_act_pos()
                self._ensure_absent(act_pos, c.actuator.id, RefKind.ACTUATOR, "actuator")
                at = _slot(c.index, len(self.actuators), "actuators", ref)
                try:
                    _check_actuator(
                        c.actuator,
                        at,
                        self._instances_by_id(),
                        self._parts_by_id(),
                        self._joints_by_id(),
                        self._drives(),
                    )
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.actuators.insert(at, c.actuator)
                if at == len(self.actuators) - 1:
                    act_pos[c.actuator.id] = at
                else:
                    self._act_pos = None
                self._design_dirty = True
                return (RemoveActuator(type="remove_actuator", id=c.actuator.id),)

            case RemoveActuator():
                act_pos = self._get_act_pos()
                self._find_index(act_pos, c.id, RefKind.ACTUATOR, "actuator")
                joints, actuators, entries = self._dependents(actuator_ids={c.id})
                a_ids = {a.id for _, a in actuators}
                self.actuators = [a for a in self.actuators if a.id not in a_ids]
                self._act_pos = None
                if entries:
                    e_ids = {e.id for _, e in entries}
                    self.entries = [e for e in self.entries if e.id not in e_ids]
                    self._entry_pos = None
                    self._schedule_dirty = True
                self._design_dirty = True
                return self._restore(joints, actuators, entries)

            case AddControlEntry():
                ref = _ref(RefKind.SCHEDULE_ENTRY, c.entry.id)
                entry_pos = self._get_entry_pos()
                self._ensure_absent(entry_pos, c.entry.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
                at = _slot(c.index, len(self.entries), "schedule entries", ref)
                same_act: list[ActuateEntry] = []
                if isinstance(c.entry, ActuateEntry):
                    same_act = [
                        e for e in self.entries[:at] if isinstance(e, ActuateEntry) and e.actuator == c.entry.actuator
                    ]
                    same_act.append(c.entry)
                    same_act.extend(
                        e for e in self.entries[at:] if isinstance(e, ActuateEntry) and e.actuator == c.entry.actuator
                    )
                try:
                    _check_schedule_entry(
                        c.entry,
                        at,
                        self._instances_by_id(),
                        self._parts_by_id(),
                        self._actuators_by_id(),
                        same_act,
                    )
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.entries.insert(at, c.entry)
                if at == len(self.entries) - 1:
                    entry_pos[c.entry.id] = at
                else:
                    self._entry_pos = None
                self._schedule_dirty = True
                self._design_dirty = True
                return (RemoveControlEntry(type="remove_control_entry", id=c.entry.id),)

            case RemoveControlEntry():
                entry_pos = self._get_entry_pos()
                at = self._find_index(entry_pos, c.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
                old_entry = self.entries.pop(at)
                self._entry_pos = None
                self._schedule_dirty = True
                self._design_dirty = True
                return (AddControlEntry(type="add_control_entry", entry=old_entry, index=at),)

            case ReplaceControlEntry():
                ref = _ref(RefKind.SCHEDULE_ENTRY, c.entry.id)
                entry_pos = self._get_entry_pos()
                at = self._find_index(entry_pos, c.entry.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
                old_entry = self.entries[at]
                same_act = []
                if isinstance(c.entry, ActuateEntry):
                    same_act = [
                        (c.entry if i == at else e)
                        for i, e in enumerate(self.entries)
                        if isinstance(c.entry if i == at else e, ActuateEntry)
                        and (c.entry if i == at else e).actuator == c.entry.actuator
                    ]
                try:
                    _check_schedule_entry(
                        c.entry,
                        at,
                        self._instances_by_id(),
                        self._parts_by_id(),
                        self._actuators_by_id(),
                        same_act,
                    )
                except RefError as err:
                    raise _invalid_project("design", err, (ref,)) from None
                self.entries[at] = c.entry
                self._schedule_dirty = True
                self._design_dirty = True
                return (ReplaceControlEntry(type="replace_control_entry", entry=old_entry),)

            case AddAssumption():
                ref = _ref(RefKind.ASSUMPTION, c.assumption.key)
                a_pos = self._get_assumption_pos()
                self._ensure_absent(a_pos, c.assumption.key, RefKind.ASSUMPTION, "assumption")
                if not c.assumption.editable:
                    raise _reject(
                        ReasonCode.NOT_EDITABLE,
                        f"assumption {c.assumption.key!r} is not editable: it could never be changed or removed again",
                        ref,
                    )
                at = _slot(c.index, len(self.assumptions), "assumptions", ref)
                key = c.assumption.key
                if key in PLANET_CONSTANT_NAMES:
                    raise _invalid_project(
                        "assumptions",
                        ValueError(
                            f"{key!r} is a planet constant, not an assumption of the project: "
                            "the engine reads it from data/bodies"
                        ),
                        (ref,),
                    )
                if key in ENGINE_CONSTANT_NAMES:
                    raise _invalid_project(
                        "assumptions",
                        ValueError(
                            f"{key!r} is fixed by the engine, not an assumption of the project: "
                            "the verdict's table adds it"
                        ),
                        (ref,),
                    )
                if c.assumption.binding is not None:
                    existing_bindings = {
                        _binding_identity(a.binding): a.key for a in self.assumptions if a.binding is not None
                    }
                    try:
                        _check_assumption_binding(c.assumption, self._current_design(), existing_bindings)
                    except RefError as err:
                        raise _invalid_project("", err, (ref,)) from None
                self.assumptions.insert(at, c.assumption)
                self._assumption_pos = None
                self._assumptions_dirty = True
                return (RemoveAssumption(type="remove_assumption", key=c.assumption.key),)

            case SetAssumption():
                ref = _ref(RefKind.ASSUMPTION, c.assumption.key)
                a_pos = self._get_assumption_pos()
                at = self._find_index(a_pos, c.assumption.key, RefKind.ASSUMPTION, "assumption")
                old_a = self.assumptions[at]
                if not old_a.editable:
                    raise _reject(ReasonCode.NOT_EDITABLE, f"assumption {c.assumption.key!r} is not editable", ref)
                if not c.assumption.editable:
                    raise _reject(
                        ReasonCode.NOT_EDITABLE,
                        f"assumption {c.assumption.key!r}: an edit cannot make it not editable",
                        ref,
                    )
                if c.assumption.binding is not None:
                    existing_bindings = {
                        _binding_identity(a.binding): a.key
                        for a in self.assumptions
                        if a.binding is not None and a.key != c.assumption.key
                    }
                    try:
                        _check_assumption_binding(
                            c.assumption,
                            self._current_design(),
                            existing_bindings,
                            ignore_key=c.assumption.key,
                        )
                    except RefError as err:
                        raise _invalid_project("", err, (ref,)) from None
                self.assumptions[at] = c.assumption
                self._assumptions_dirty = True
                return (SetAssumption(type="set_assumption", assumption=old_a),)

            case RemoveAssumption():
                ref = _ref(RefKind.ASSUMPTION, c.key)
                a_pos = self._get_assumption_pos()
                at = self._find_index(a_pos, c.key, RefKind.ASSUMPTION, "assumption")
                old_a = self.assumptions[at]
                if not old_a.editable:
                    raise _reject(ReasonCode.NOT_EDITABLE, f"assumption {c.key!r} is not editable", ref)
                self.assumptions.pop(at)
                self._assumption_pos = None
                self._assumptions_dirty = True
                return (AddAssumption(type="add_assumption", assumption=old_a, index=at),)

            case AddTerrainProp():
                ref = _ref(RefKind.PROP, c.prop.id)
                prop_pos = self._get_prop_pos()
                self._ensure_absent(prop_pos, c.prop.id, RefKind.PROP, "terrain prop")
                at = _slot(c.index, len(self.terrain_props), "terrain props", ref)
                if c.prop.material is not None and c.prop.material not in self._get_mat_pos():
                    raise _invalid_project(
                        "",
                        RefError(
                            f"world.terrain_props ({c.prop.id!r}): unknown material {c.prop.material!r}",
                            Ref(kind=RefKind.MATERIAL, id=c.prop.material),
                            Ref(kind=RefKind.PROP, id=c.prop.id),
                        ),
                        (ref,),
                    )
                self.terrain_props.insert(at, c.prop)
                self._prop_pos = None
                self._world_dirty = True
                return (RemoveTerrainProp(type="remove_terrain_prop", id=c.prop.id),)

            case ReplaceTerrainProp():
                ref = _ref(RefKind.PROP, c.prop.id)
                prop_pos = self._get_prop_pos()
                at = self._find_index(prop_pos, c.prop.id, RefKind.PROP, "terrain prop")
                old_prop = self.terrain_props[at]
                if c.prop.material is not None and c.prop.material not in self._get_mat_pos():
                    raise _invalid_project(
                        "",
                        RefError(
                            f"world.terrain_props ({c.prop.id!r}): unknown material {c.prop.material!r}",
                            Ref(kind=RefKind.MATERIAL, id=c.prop.material),
                            Ref(kind=RefKind.PROP, id=c.prop.id),
                        ),
                        (ref,),
                    )
                self.terrain_props[at] = c.prop
                self._world_dirty = True
                return (ReplaceTerrainProp(type="replace_terrain_prop", prop=old_prop),)

            case RemoveTerrainProp():
                prop_pos = self._get_prop_pos()
                at = self._find_index(prop_pos, c.id, RefKind.PROP, "terrain prop")
                old_prop = self.terrain_props.pop(at)
                self._prop_pos = None
                self._world_dirty = True
                return (AddTerrainProp(type="add_terrain_prop", prop=old_prop, index=at),)

        raise AssertionError(f"unhandled command {type(c).__name__}")  # pragma: no cover


def _pack(edits: tuple[EditCommand, ...]) -> Command:
    return edits[0] if len(edits) == 1 else CommandBatch(type="batch", commands=edits)


def apply_command_incremental(project: Project, command: Command) -> ApplyResult:
    """Apply `command` to `project` using dirty-region incremental validation.

    Guarantees 100% behavioral equivalence with full JSON-dump + `Project.model_validate`:
    - returns an equal `Project` and identical inverse `Command`,
    - never mutates `project`,
    - validates every intermediate state of a `CommandBatch`,
    - raises `CommandRejected` with the same `ReasonCode`, message, and typed `Ref`s on failure.
    """
    session = _IncrementalSession(project)
    if not isinstance(command, CommandBatch):
        undo = session.apply_edit(command)
        return ApplyResult(project=session.build_project(), inverse=_pack(undo))
    inverse: tuple[EditCommand, ...] = ()
    for n, edit in enumerate(command.commands):
        try:
            undo = session.apply_edit(edit)
        except CommandRejected as e:
            raise CommandRejected(
                tuple(
                    Reason(
                        code=r.code,
                        message=f"commands[{n}] ({edit.type}): {r.message}",
                        ids=r.ids,
                    )
                    for r in e.reasons
                )
            ) from e
        inverse = undo + inverse
    return ApplyResult(project=session.build_project(), inverse=_pack(inverse))


# --- reference full-revalidation applier (for A/B equivalence testing and benchmarking) ---------------------


def _dump(model: BaseModel) -> dict[str, Any]:
    return model.model_dump(mode="json")


def _full_rebuild(project: Project, edit, refs: tuple[Ref, ...]) -> Project:
    """Legacy O(|project|) JSON dump + `Project.model_validate` path kept as reference baseline."""
    data = project.model_dump(mode="json")
    edit(data)
    try:
        return Project.model_validate(data)
    except ValidationError as e:
        reasons = []
        for err in e.errors():
            cause = err.get("ctx", {}).get("error")
            named = cause.refs if isinstance(cause, RefError) else ()
            where = ".".join(str(part) for part in err["loc"])
            text = err["msg"].removeprefix("Value error, ")
            reasons.append(
                Reason(
                    code=ReasonCode.INVALID_PROJECT,
                    message=f"the result would not be a valid project: {where + ': ' if where else ''}{text}",
                    ids=named or refs,
                )
            )
        raise CommandRejected(tuple(reasons)) from e


def _full_find(items, ident: str, kind: RefKind, what: str, attr: str = "id") -> int:
    for n, item in enumerate(items):
        if getattr(item, attr) == ident:
            return n
    raise _reject(ReasonCode.UNKNOWN_ID, f"no {what} {ident!r}", _ref(kind, ident))


def _full_absent(items, ident: str, kind: RefKind, what: str, attr: str = "id") -> None:
    if any(getattr(item, attr) == ident for item in items):
        raise _reject(ReasonCode.DUPLICATE_ID, f"{what} {ident!r} already exists", _ref(kind, ident))


def _full_instance_json(data: dict[str, Any], ident: str) -> dict[str, Any]:
    return next(i for i in data["design"]["instances"] if i["id"] == ident)


def _full_dependents(project: Project, *, instance=None, joint_ids=(), actuator_ids=()):
    d = project.design
    joints = [(n, j) for n, j in enumerate(d.joints) if j.id in joint_ids or instance in (j.a.instance, j.b.instance)]
    removed_joints = {j.id for _, j in joints}
    actuators = [
        (n, a)
        for n, a in enumerate(d.actuators)
        if a.id in actuator_ids
        or a.instance == instance
        or (instance is not None and a.supply == instance)
        or (a.joint is not None and a.joint in removed_joints)
    ]
    removed_actuators = {a.id for _, a in actuators}
    entries = [
        (n, e)
        for n, e in enumerate(d.schedule.entries)
        if (isinstance(e, ActuateEntry) and e.actuator in removed_actuators)
        or (isinstance(e, SeparateEntry) and instance is not None and e.separator == instance)
    ]
    return joints, actuators, entries


def _full_drop_dependents(data: dict[str, Any], joints, actuators, entries) -> None:
    design = data["design"]
    joint_ids = {j.id for _, j in joints}
    actuator_ids = {a.id for _, a in actuators}
    entry_ids = {e.id for _, e in entries}
    design["joints"] = [j for j in design["joints"] if j["id"] not in joint_ids]
    design["actuators"] = [a for a in design["actuators"] if a["id"] not in actuator_ids]
    design["schedule"]["entries"] = [e for e in design["schedule"]["entries"] if e["id"] not in entry_ids]


def _full_restore(joints, actuators, entries) -> tuple[EditCommand, ...]:
    return (
        *(AddJoint(type="add_joint", joint=j, index=n) for n, j in joints),
        *(AddActuator(type="add_actuator", actuator=a, index=n) for n, a in actuators),
        *(AddControlEntry(type="add_control_entry", entry=e, index=n) for n, e in entries),
    )


def _full_replace_in_place(project: Project, command_refs, collection, ident: str, model: BaseModel, key: str = "id") -> Project:
    def edit(x: dict[str, Any]) -> None:
        items = collection(x)
        at = next(n for n, item in enumerate(items) if item[key] == ident)
        items[at] = _dump(model)

    return _full_rebuild(project, edit, command_refs)


def _apply_edit_full(project: Project, c: EditCommand) -> tuple[Project, tuple[EditCommand, ...]]:
    d = project.design
    match c:
        case AddPartDef():
            ref = _ref(RefKind.PART, c.part.id)
            _full_absent(d.parts, c.part.id, RefKind.PART, "part")
            at = _slot(c.index, len(d.parts), "parts", ref)
            new = _full_rebuild(project, lambda x: x["design"]["parts"].insert(at, _dump(c.part)), (ref,))
            relinks = any(i.part == c.part.id for i in d.instances)
            return new, (RemovePartDef(type="remove_part_def", id=c.part.id, unlink=relinks),)
        case ReplacePartDef():
            ref = _ref(RefKind.PART, c.part.id)
            at = _full_find(d.parts, c.part.id, RefKind.PART, "part definition")
            new = _full_replace_in_place(project, (ref,), lambda x: x["design"]["parts"], c.part.id, c.part)
            return new, (ReplacePartDef(type="replace_part_def", part=d.parts[at]),)
        case RemovePartDef():
            at = _full_find(d.parts, c.id, RefKind.PART, "part definition")
            users = [i.id for i in d.instances if i.part == c.id]
            if users and not c.unlink:
                raise _reject(
                    ReasonCode.IN_USE,
                    f"part {c.id!r} is used by instances {users}",
                    _ref(RefKind.PART, c.id),
                    *(_ref(RefKind.INSTANCE, u) for u in users),
                )
            new = _full_rebuild(project, lambda x: x["design"]["parts"].pop(at), (_ref(RefKind.PART, c.id),))
            return new, (AddPartDef(type="add_part_def", part=d.parts[at], index=at),)
        case AddMaterialDef():
            ref = _ref(RefKind.MATERIAL, c.material.id)
            _full_absent(d.materials, c.material.id, RefKind.MATERIAL, "material")
            at = _slot(c.index, len(d.materials), "materials", ref)
            new = _full_rebuild(project, lambda x: x["design"]["materials"].insert(at, _dump(c.material)), (ref,))
            relinks = any(i.material == c.material.id for i in d.instances)
            return new, (RemoveMaterialDef(type="remove_material_def", id=c.material.id, unlink=relinks),)
        case ReplaceMaterialDef():
            ref = _ref(RefKind.MATERIAL, c.material.id)
            at = _full_find(d.materials, c.material.id, RefKind.MATERIAL, "material definition")
            new = _full_replace_in_place(project, (ref,), lambda x: x["design"]["materials"], c.material.id, c.material)
            return new, (ReplaceMaterialDef(type="replace_material_def", material=d.materials[at]),)
        case RemoveMaterialDef():
            at = _full_find(d.materials, c.id, RefKind.MATERIAL, "material definition")
            users = [_ref(RefKind.INSTANCE, i.id) for i in d.instances if i.material == c.id]
            users += [_ref(RefKind.PROP, p.id) for p in project.world.terrain_props if p.material == c.id]
            if any(u.kind is RefKind.PROP for u in users) or (users and not c.unlink):
                raise _reject(
                    ReasonCode.IN_USE,
                    f"material {c.id!r} is used by {[u.id for u in users]}",
                    _ref(RefKind.MATERIAL, c.id),
                    *users,
                )
            new = _full_rebuild(project, lambda x: x["design"]["materials"].pop(at), (_ref(RefKind.MATERIAL, c.id),))
            return new, (AddMaterialDef(type="add_material_def", material=d.materials[at], index=at),)
        case AddInstance():
            ref = _ref(RefKind.INSTANCE, c.instance.id)
            _full_absent(d.instances, c.instance.id, RefKind.INSTANCE, "instance")
            at = _slot(c.index, len(d.instances), "instances", ref)
            new = _full_rebuild(project, lambda x: x["design"]["instances"].insert(at, _dump(c.instance)), (ref,))
            return new, (RemoveInstance(type="remove_instance", id=c.instance.id),)
        case RemoveInstance():
            ref = _ref(RefKind.INSTANCE, c.id)
            at = _full_find(d.instances, c.id, RefKind.INSTANCE, "instance")
            joints, actuators, entries = _full_dependents(project, instance=c.id)

            def edit(x: dict[str, Any]) -> None:
                x["design"]["instances"].pop(at)
                _full_drop_dependents(x, joints, actuators, entries)

            new = _full_rebuild(project, edit, (ref,))
            return new, (
                AddInstance(type="add_instance", instance=d.instances[at], index=at),
                *_full_restore(joints, actuators, entries),
            )
        case MoveInstance():
            ref = _ref(RefKind.INSTANCE, c.id)
            at = _full_find(d.instances, c.id, RefKind.INSTANCE, "instance")
            new = _full_rebuild(project, lambda x: _full_instance_json(x, c.id).update(pose=_dump(c.pose)), (ref,))
            return new, (MoveInstance(type="move_instance", id=c.id, pose=d.instances[at].pose),)
        case SetParameter():
            at = _full_find(d.instances, c.instance, RefKind.INSTANCE, "instance")
            inst = d.instances[at]
            names = [v.name for v in inst.parameters]
            refs = (_ref(RefKind.PARAMETER, f"{c.instance}/{c.parameter.name}"),)
            if c.parameter.name in names:
                if c.index is not None:
                    raise _reject(ReasonCode.INVALID_COMMAND, f"{c.parameter.name!r} is set already: no index", *refs)
                k = names.index(c.parameter.name)
                new = _full_rebuild(
                    project,
                    lambda x: _full_instance_json(x, c.instance)["parameters"].__setitem__(k, _dump(c.parameter)),
                    refs,
                )
                return new, (SetParameter(type="set_parameter", instance=c.instance, parameter=inst.parameters[k]),)
            k = _slot(c.index, len(names), f"parameters of {c.instance!r}", *refs)
            new = _full_rebuild(
                project,
                lambda x: _full_instance_json(x, c.instance)["parameters"].insert(k, _dump(c.parameter)),
                refs,
            )
            return new, (ClearParameter(type="clear_parameter", instance=c.instance, name=c.parameter.name),)
        case ClearParameter():
            at = _full_find(d.instances, c.instance, RefKind.INSTANCE, "instance")
            inst = d.instances[at]
            names = [v.name for v in inst.parameters]
            refs = (_ref(RefKind.PARAMETER, f"{c.instance}/{c.name}"),)
            if c.name not in names:
                raise _reject(
                    ReasonCode.UNKNOWN_ID,
                    f"instance {c.instance!r} has no parameter {c.name!r} set",
                    *refs,
                )
            k = names.index(c.name)
            new = _full_rebuild(project, lambda x: _full_instance_json(x, c.instance)["parameters"].pop(k), refs)
            return new, (SetParameter(type="set_parameter", instance=c.instance, parameter=inst.parameters[k], index=k),)
        case SetInstanceMaterial():
            at = _full_find(d.instances, c.id, RefKind.INSTANCE, "instance")
            refs = (_ref(RefKind.INSTANCE, c.id), *(() if c.material is None else (_ref(RefKind.MATERIAL, c.material),)))
            new = _full_rebuild(project, lambda x: _full_instance_json(x, c.id).update(material=c.material), refs)
            return new, (SetInstanceMaterial(type="set_instance_material", id=c.id, material=d.instances[at].material),)
        case RelinkInstance():
            at = _full_find(d.instances, c.id, RefKind.INSTANCE, "instance")
            refs = (_ref(RefKind.INSTANCE, c.id), _ref(RefKind.PART, c.part))
            new = _full_rebuild(project, lambda x: _full_instance_json(x, c.id).update(part=c.part), refs)
            return new, (RelinkInstance(type="relink_instance", id=c.id, part=d.instances[at].part),)
        case AddJoint():
            ref = _ref(RefKind.JOINT, c.joint.id)
            _full_absent(d.joints, c.joint.id, RefKind.JOINT, "joint")
            at = _slot(c.index, len(d.joints), "joints", ref)
            new = _full_rebuild(project, lambda x: x["design"]["joints"].insert(at, _dump(c.joint)), (ref,))
            return new, (RemoveJoint(type="remove_joint", id=c.joint.id),)
        case ReplaceJoint():
            ref = _ref(RefKind.JOINT, c.joint.id)
            at = _full_find(d.joints, c.joint.id, RefKind.JOINT, "joint")
            new = _full_replace_in_place(project, (ref,), lambda x: x["design"]["joints"], c.joint.id, c.joint)
            return new, (ReplaceJoint(type="replace_joint", joint=d.joints[at]),)
        case RemoveJoint():
            _full_find(d.joints, c.id, RefKind.JOINT, "joint")
            joints, actuators, entries = _full_dependents(project, joint_ids={c.id})
            new = _full_rebuild(
                project, lambda x: _full_drop_dependents(x, joints, actuators, entries), (_ref(RefKind.JOINT, c.id),)
            )
            return new, _full_restore(joints, actuators, entries)
        case AddActuator():
            ref = _ref(RefKind.ACTUATOR, c.actuator.id)
            _full_absent(d.actuators, c.actuator.id, RefKind.ACTUATOR, "actuator")
            at = _slot(c.index, len(d.actuators), "actuators", ref)
            new = _full_rebuild(project, lambda x: x["design"]["actuators"].insert(at, _dump(c.actuator)), (ref,))
            return new, (RemoveActuator(type="remove_actuator", id=c.actuator.id),)
        case RemoveActuator():
            _full_find(d.actuators, c.id, RefKind.ACTUATOR, "actuator")
            joints, actuators, entries = _full_dependents(project, actuator_ids={c.id})
            new = _full_rebuild(
                project,
                lambda x: _full_drop_dependents(x, joints, actuators, entries),
                (_ref(RefKind.ACTUATOR, c.id),),
            )
            return new, _full_restore(joints, actuators, entries)
        case AddControlEntry():
            ref = _ref(RefKind.SCHEDULE_ENTRY, c.entry.id)
            _full_absent(d.schedule.entries, c.entry.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
            at = _slot(c.index, len(d.schedule.entries), "schedule entries", ref)
            new = _full_rebuild(project, lambda x: x["design"]["schedule"]["entries"].insert(at, _dump(c.entry)), (ref,))
            return new, (RemoveControlEntry(type="remove_control_entry", id=c.entry.id),)
        case RemoveControlEntry():
            at = _full_find(d.schedule.entries, c.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
            new = _full_rebuild(
                project, lambda x: x["design"]["schedule"]["entries"].pop(at), (_ref(RefKind.SCHEDULE_ENTRY, c.id),)
            )
            return new, (AddControlEntry(type="add_control_entry", entry=d.schedule.entries[at], index=at),)
        case ReplaceControlEntry():
            ref = _ref(RefKind.SCHEDULE_ENTRY, c.entry.id)
            at = _full_find(d.schedule.entries, c.entry.id, RefKind.SCHEDULE_ENTRY, "schedule entry")
            new = _full_replace_in_place(
                project, (ref,), lambda x: x["design"]["schedule"]["entries"], c.entry.id, c.entry
            )
            return new, (ReplaceControlEntry(type="replace_control_entry", entry=d.schedule.entries[at]),)
        case AddAssumption():
            table = project.assumptions.assumptions
            ref = _ref(RefKind.ASSUMPTION, c.assumption.key)
            _full_absent(table, c.assumption.key, RefKind.ASSUMPTION, "assumption", "key")
            if not c.assumption.editable:
                raise _reject(
                    ReasonCode.NOT_EDITABLE,
                    f"assumption {c.assumption.key!r} is not editable: it could never be changed or removed again",
                    ref,
                )
            at = _slot(c.index, len(table), "assumptions", ref)
            new = _full_rebuild(
                project, lambda x: x["assumptions"]["assumptions"].insert(at, _dump(c.assumption)), (ref,)
            )
            return new, (RemoveAssumption(type="remove_assumption", key=c.assumption.key),)
        case SetAssumption():
            table = project.assumptions.assumptions
            ref = _ref(RefKind.ASSUMPTION, c.assumption.key)
            at = _full_find(table, c.assumption.key, RefKind.ASSUMPTION, "assumption", "key")
            if not table[at].editable:
                raise _reject(ReasonCode.NOT_EDITABLE, f"assumption {c.assumption.key!r} is not editable", ref)
            if not c.assumption.editable:
                raise _reject(
                    ReasonCode.NOT_EDITABLE,
                    f"assumption {c.assumption.key!r}: an edit cannot make it not editable",
                    ref,
                )
            new = _full_rebuild(
                project, lambda x: x["assumptions"]["assumptions"].__setitem__(at, _dump(c.assumption)), (ref,)
            )
            return new, (SetAssumption(type="set_assumption", assumption=table[at]),)
        case RemoveAssumption():
            table = project.assumptions.assumptions
            ref = _ref(RefKind.ASSUMPTION, c.key)
            at = _full_find(table, c.key, RefKind.ASSUMPTION, "assumption", "key")
            if not table[at].editable:
                raise _reject(ReasonCode.NOT_EDITABLE, f"assumption {c.key!r} is not editable", ref)
            new = _full_rebuild(project, lambda x: x["assumptions"]["assumptions"].pop(at), (ref,))
            return new, (AddAssumption(type="add_assumption", assumption=table[at], index=at),)
        case SelectPlanet():
            new = _full_rebuild(project, lambda x: x["world"].update(planet=c.planet), (_ref(RefKind.PLANET, c.planet),))
            return new, (SelectPlanet(type="select_planet", planet=project.world.planet),)
        case AddTerrainProp():
            props = project.world.terrain_props
            ref = _ref(RefKind.PROP, c.prop.id)
            _full_absent(props, c.prop.id, RefKind.PROP, "terrain prop")
            at = _slot(c.index, len(props), "terrain props", ref)
            new = _full_rebuild(project, lambda x: x["world"]["terrain_props"].insert(at, _dump(c.prop)), (ref,))
            return new, (RemoveTerrainProp(type="remove_terrain_prop", id=c.prop.id),)
        case ReplaceTerrainProp():
            props = project.world.terrain_props
            ref = _ref(RefKind.PROP, c.prop.id)
            at = _full_find(props, c.prop.id, RefKind.PROP, "terrain prop")
            new = _full_replace_in_place(project, (ref,), lambda x: x["world"]["terrain_props"], c.prop.id, c.prop)
            return new, (ReplaceTerrainProp(type="replace_terrain_prop", prop=props[at]),)
        case RemoveTerrainProp():
            props = project.world.terrain_props
            at = _full_find(props, c.id, RefKind.PROP, "terrain prop")
            new = _full_rebuild(project, lambda x: x["world"]["terrain_props"].pop(at), (_ref(RefKind.PROP, c.id),))
            return new, (AddTerrainProp(type="add_terrain_prop", prop=props[at], index=at),)

    raise AssertionError(f"unhandled command {type(c).__name__}")  # pragma: no cover


def apply_command_full(project: Project, command: Command) -> ApplyResult:
    """Reference O(|project|) JSON-dump + `Project.model_validate` applier for benchmarking & equivalence checks."""
    if not isinstance(command, CommandBatch):
        new, inverse = _apply_edit_full(project, command)
        return ApplyResult(project=new, inverse=_pack(inverse))
    current, inverse = project, ()
    for n, edit in enumerate(command.commands):
        try:
            current, undo = _apply_edit_full(current, edit)
        except CommandRejected as e:
            raise CommandRejected(
                tuple(
                    Reason(
                        code=r.code,
                        message=f"commands[{n}] ({edit.type}): {r.message}",
                        ids=r.ids,
                    )
                    for r in e.reasons
                )
            ) from e
        inverse = undo + inverse
    return ApplyResult(project=current, inverse=_pack(inverse))


# --- reproducible benchmark harness -------------------------------------------------------------------------

_BENCH_SOURCE = Source(
    ref="Synthetic benchmark fixture declared by command_perf.py (no physical claim)",
    locator="kinetra_core.command_perf",
    declared_by="kinetra_core.command_perf",
)


def _q(value: float, unit: Unit) -> Quantity:
    return Quantity(value=value, unit=unit, badge=Badge.DECLARED, source=_BENCH_SOURCE)


def build_synthetic_assembly(num_instances: int, *, seed: int = 42) -> Project:
    """Build a deterministic valid `Project` with `num_instances` instances (no hardcoded planet/liquid constants).

    Includes a `PartDef` with a bounded parameter and snap points, `num_instances` placed instances on
    a deterministic grid with seeded jitter, and a chain of fixed joints across the first `min(20, num_instances - 1)`
    pairs so cross-reference checks are exercised realistically.
    """
    if num_instances < 1:
        raise ValueError(f"num_instances must be >= 1, got {num_instances}")
    rng = random.Random(seed)
    origin_q = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
    block_part = PartDef(
        id="bench-block",
        name="Benchmark block",
        parameters=(
            ParamDef(
                name="width",
                unit=Unit.M,
                default=_q(0.2, Unit.M),
                min=_q(0.05, Unit.M),
                max=_q(2.0, Unit.M),
            ),
        ),
        snap_points=(
            SnapPoint(
                id="left",
                kind="face",
                accepts=("face",),
                position={"x": {"offset": -0.1}, "y": {"offset": 0.0}, "z": {"offset": 0.0}},  # type: ignore[arg-type]
                orientation=origin_q,
                badge=Badge.DECLARED,
                source=_BENCH_SOURCE,
            ),
            SnapPoint(
                id="right",
                kind="face",
                accepts=("face",),
                position={"x": {"offset": 0.1}, "y": {"offset": 0.0}, "z": {"offset": 0.0}},  # type: ignore[arg-type]
                orientation=origin_q,
                badge=Badge.DECLARED,
                source=_BENCH_SOURCE,
            ),
        ),
    )
    instances = tuple(
        Instance(
            id=f"inst-{i:04d}",
            part="bench-block",
            parameters=(
                ParamValue(
                    name="width",
                    value=round(0.15 + rng.random() * 0.2, 4),
                    unit=Unit.M,
                    badge=Badge.DECLARED,
                    source=_BENCH_SOURCE,
                ),
            ),
            pose=Pose(
                position=WorldPosition(
                    x=round(i * 0.3 + rng.uniform(-0.01, 0.01), 6),
                    y=round((i % 10) * 0.3, 6),
                    z=0.1,
                ),
                orientation=origin_q,
                badge=Badge.DECLARED,
                source=_BENCH_SOURCE,
            ),
        )
        for i in range(num_instances)
    )
    joint_count = min(20, max(0, num_instances - 1))
    joints = tuple(
        Joint(
            id=f"joint-{i:04d}",
            kind=JointKind.FIXED,
            a={"instance": f"inst-{i:04d}", "snap_point": "right"},  # type: ignore[arg-type]
            b={"instance": f"inst-{i + 1:04d}", "snap_point": "left"},  # type: ignore[arg-type]
        )
        for i in range(joint_count)
    )
    return Project(
        design=DesignSpec(parts=(block_part,), instances=instances, joints=joints),
        world=World(planet="earth"),
    )


def build_move_batch(project: Project, batch_size: int, *, seed: int = 42) -> CommandBatch:
    """Build a deterministic `CommandBatch` of `batch_size` `MoveInstance` commands."""
    if batch_size < 1:
        raise ValueError(f"batch_size must be >= 1, got {batch_size}")
    rng = random.Random(seed + 1)
    n = len(project.design.instances)
    indices = [rng.randrange(n) for _ in range(batch_size)]
    commands: list[EditCommand] = []
    for step, idx in enumerate(indices):
        inst = project.design.instances[idx]
        p = inst.pose.position
        commands.append(
            MoveInstance(
                type="move_instance",
                id=inst.id,
                pose=Pose(
                    position=WorldPosition(
                        x=round(p.x + 0.05 * ((step % 5) + 1), 6),
                        y=round(p.y + 0.02 * (step % 3), 6),
                        z=p.z,
                    ),
                    orientation=inst.pose.orientation,
                    badge=Badge.DECLARED,
                    source=_BENCH_SOURCE,
                ),
            )
        )
    return CommandBatch(type="batch", commands=tuple(commands))


@dataclass(frozen=True)
class BenchmarkRow:
    """Single size measurement comparing full revalidation vs incremental validation."""

    num_instances: int
    batch_size: int
    single_full_ms: float
    single_incremental_ms: float
    single_speedup: float
    batch_full_ms: float
    batch_incremental_ms: float
    batch_speedup: float
    equivalent: bool


@dataclass(frozen=True)
class BenchmarkReport:
    """Reproducible benchmark report across assembly sizes."""

    seed: int
    repeats: int
    python_version: str
    pydantic_version: str
    platform: str
    rows: tuple[BenchmarkRow, ...]

    def format_table(self) -> str:
        header = (
            f"seed={self.seed} repeats={self.repeats} "
            f"python={self.python_version} pydantic={self.pydantic_version} platform={self.platform}\n"
            f"{'instances':>9} | {'batch':>5} | {'single_full_ms':>14} | {'single_inc_ms':>13} | {'x':>6} | "
            f"{'batch_full_ms':>13} | {'batch_inc_ms':>12} | {'x':>7} | eq"
        )
        sep = "-" * len(header.splitlines()[-1])
        lines = [header, sep]
        for r in self.rows:
            lines.append(
                f"{r.num_instances:9d} | {r.batch_size:5d} | {r.single_full_ms:14.3f} | "
                f"{r.single_incremental_ms:13.3f} | {r.single_speedup:6.1f} | "
                f"{r.batch_full_ms:13.3f} | {r.batch_incremental_ms:12.3f} | {r.batch_speedup:7.1f} | "
                f"{'ok' if r.equivalent else 'DIFF'}"
            )
        return "\n".join(lines)


def _median_ms(fn, repeats: int) -> tuple[float, Any]:
    samples: list[float] = []
    result = None
    for _ in range(repeats):
        t0 = time.perf_counter()
        result = fn()
        samples.append((time.perf_counter() - t0) * 1000.0)
    return statistics.median(samples), result


def run_benchmark(
    sizes: tuple[int, ...] = (10, 50, 100, 200, 500),
    *,
    batch_size: int = 200,
    seed: int = 42,
    repeats: int = 3,
) -> BenchmarkReport:
    """Measure full revalidation vs incremental validation across assembly sizes and assert equivalence."""
    if repeats < 1:
        raise ValueError(f"repeats must be >= 1, got {repeats}")
    rows: list[BenchmarkRow] = []
    for size in sizes:
        project = build_synthetic_assembly(size, seed=seed)
        effective_batch = min(batch_size, size) if batch_size > size and size < 20 else batch_size
        batch = build_move_batch(project, effective_batch, seed=seed)
        single = batch.commands[0]

        s_full_ms, res_s_full = _median_ms(lambda: apply_command_full(project, single), repeats)
        s_inc_ms, res_s_inc = _median_ms(lambda: apply_command_incremental(project, single), repeats)

        b_full_ms, res_b_full = _median_ms(lambda: apply_command_full(project, batch), repeats)
        b_inc_ms, res_b_inc = _median_ms(lambda: apply_command_incremental(project, batch), repeats)

        equivalent = (
            res_s_full.project == res_s_inc.project
            and res_s_full.inverse == res_s_inc.inverse
            and res_b_full.project == res_b_inc.project
            and res_b_full.inverse == res_b_inc.inverse
        )
        rows.append(
            BenchmarkRow(
                num_instances=size,
                batch_size=effective_batch,
                single_full_ms=s_full_ms,
                single_incremental_ms=s_inc_ms,
                single_speedup=s_full_ms / max(s_inc_ms, 1e-9),
                batch_full_ms=b_full_ms,
                batch_incremental_ms=b_inc_ms,
                batch_speedup=b_full_ms / max(b_inc_ms, 1e-9),
                equivalent=equivalent,
            )
        )
    return BenchmarkReport(
        seed=seed,
        repeats=repeats,
        python_version=sys.version.split()[0],
        pydantic_version=pydantic.__version__,
        platform=f"{platform.system()} {platform.machine()}",
        rows=tuple(rows),
    )


if __name__ == "__main__":  # pragma: no cover
    report = run_benchmark(sizes=(10, 50, 100, 200, 500, 1000), batch_size=200, seed=42, repeats=1)
    print(report.format_table())
