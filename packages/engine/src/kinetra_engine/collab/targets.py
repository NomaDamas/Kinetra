"""Target extraction, conflict analysis, and ID-based command relativization for N-04.

Every `Command` in `kinetra_core` identifies entities by stable ID, except `Add*` and
`SetParameter` inverses which may carry an absolute collection `index`. In cooperative
editing, two operations can commute safely when their read/write entity sets do not
conflict (WW, WR, RW), and per-actor undo/redo strips fragile absolute indices when
intervening edits from other actors have shifted collection lengths.
"""

from __future__ import annotations

from dataclasses import dataclass

from kinetra_core import (
    ActuateEntry,
    AddActuator,
    AddAssumption,
    AddControlEntry,
    AddInstance,
    AddJoint,
    AddMaterialDef,
    AddPartDef,
    AddTerrainProp,
    ClearParameter,
    Command,
    CommandBatch,
    EditCommand,
    MoveInstance,
    Project,
    Ref,
    RefKind,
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
    SeparateEntry,
    SetAssumption,
    SetInstanceMaterial,
    SetParameter,
)

WORLD_PLANET_REF = Ref(kind=RefKind.PLANET, id="__world_planet__")
"""Sentinel reference representing the project's selected planet slot."""


@dataclass(frozen=True)
class CommandTargets:
    """Entity references written and read by a command."""

    writes: frozenset[Ref]
    reads: frozenset[Ref]

    @property
    def all_refs(self) -> tuple[Ref, ...]:
        combined = self.writes | self.reads
        return tuple(sorted(combined, key=lambda r: (r.kind.value, r.id)))


def _ref(kind: RefKind, ident: str) -> Ref:
    return Ref(kind=kind, id=ident)


def _iter_edits(command: Command) -> tuple[EditCommand, ...]:
    if isinstance(command, CommandBatch):
        return command.commands
    return (command,)


def _dependent_refs(
    project: Project | None,
    *,
    instance_id: str | None = None,
    joint_ids: set[str] | None = None,
    actuator_ids: set[str] | None = None,
) -> set[Ref]:
    """References that cascade-delete when removing an instance, joint, or actuator."""
    if project is None:
        return set()
    d = project.design
    removed_joints: set[str] = set(joint_ids or ())
    if instance_id is not None:
        for joint in d.joints:
            if instance_id in (joint.a.instance, joint.b.instance):
                removed_joints.add(joint.id)

    removed_actuators: set[str] = set(actuator_ids or ())
    for act in d.actuators:
        if (
            act.id in removed_actuators
            or (instance_id is not None and (act.instance == instance_id or act.supply == instance_id))
            or (act.joint is not None and act.joint in removed_joints)
        ):
            removed_actuators.add(act.id)

    removed_entries: set[str] = set()
    for entry in d.schedule.entries:
        if isinstance(entry, ActuateEntry) and entry.actuator in removed_actuators:
            removed_entries.add(entry.id)
        elif isinstance(entry, SeparateEntry) and instance_id is not None and entry.separator == instance_id:
            removed_entries.add(entry.id)

    refs: set[Ref] = set()
    refs.update(_ref(RefKind.JOINT, jid) for jid in removed_joints)
    refs.update(_ref(RefKind.ACTUATOR, aid) for aid in removed_actuators)
    refs.update(_ref(RefKind.SCHEDULE_ENTRY, eid) for eid in removed_entries)
    return refs


def extract_command_targets(command: Command, project: Project | None = None) -> CommandTargets:
    """Compute write and read entity references touched by `command`."""
    writes: set[Ref] = set()
    reads: set[Ref] = set()

    for edit in _iter_edits(command):
        match edit:
            case AddPartDef():
                writes.add(_ref(RefKind.PART, edit.part.id))
            case ReplacePartDef():
                writes.add(_ref(RefKind.PART, edit.part.id))
            case RemovePartDef():
                writes.add(_ref(RefKind.PART, edit.id))
            case AddMaterialDef():
                writes.add(_ref(RefKind.MATERIAL, edit.material.id))
            case ReplaceMaterialDef():
                writes.add(_ref(RefKind.MATERIAL, edit.material.id))
            case RemoveMaterialDef():
                writes.add(_ref(RefKind.MATERIAL, edit.id))
            case AddInstance():
                writes.add(_ref(RefKind.INSTANCE, edit.instance.id))
                reads.add(_ref(RefKind.PART, edit.instance.part))
                if edit.instance.material is not None:
                    reads.add(_ref(RefKind.MATERIAL, edit.instance.material))
            case RemoveInstance():
                writes.add(_ref(RefKind.INSTANCE, edit.id))
                writes.update(_dependent_refs(project, instance_id=edit.id))
            case MoveInstance():
                writes.add(_ref(RefKind.INSTANCE, edit.id))
            case SetParameter():
                writes.add(_ref(RefKind.PARAMETER, f"{edit.instance}/{edit.parameter.name}"))
                reads.add(_ref(RefKind.INSTANCE, edit.instance))
            case ClearParameter():
                writes.add(_ref(RefKind.PARAMETER, f"{edit.instance}/{edit.name}"))
                reads.add(_ref(RefKind.INSTANCE, edit.instance))
            case SetInstanceMaterial():
                writes.add(_ref(RefKind.INSTANCE, edit.id))
                if edit.material is not None:
                    reads.add(_ref(RefKind.MATERIAL, edit.material))
            case RelinkInstance():
                writes.add(_ref(RefKind.INSTANCE, edit.id))
                reads.add(_ref(RefKind.PART, edit.part))
            case AddJoint():
                writes.add(_ref(RefKind.JOINT, edit.joint.id))
                reads.add(_ref(RefKind.INSTANCE, edit.joint.a.instance))
                reads.add(_ref(RefKind.INSTANCE, edit.joint.b.instance))
            case ReplaceJoint():
                writes.add(_ref(RefKind.JOINT, edit.joint.id))
                reads.add(_ref(RefKind.INSTANCE, edit.joint.a.instance))
                reads.add(_ref(RefKind.INSTANCE, edit.joint.b.instance))
            case RemoveJoint():
                writes.add(_ref(RefKind.JOINT, edit.id))
                writes.update(_dependent_refs(project, joint_ids={edit.id}))
            case AddActuator():
                writes.add(_ref(RefKind.ACTUATOR, edit.actuator.id))
                reads.add(_ref(RefKind.INSTANCE, edit.actuator.instance))
                if edit.actuator.joint is not None:
                    reads.add(_ref(RefKind.JOINT, edit.actuator.joint))
                if edit.actuator.supply is not None:
                    reads.add(_ref(RefKind.INSTANCE, edit.actuator.supply))
            case RemoveActuator():
                writes.add(_ref(RefKind.ACTUATOR, edit.id))
                writes.update(_dependent_refs(project, actuator_ids={edit.id}))
            case AddControlEntry():
                writes.add(_ref(RefKind.SCHEDULE_ENTRY, edit.entry.id))
                if isinstance(edit.entry, ActuateEntry):
                    reads.add(_ref(RefKind.ACTUATOR, edit.entry.actuator))
                elif isinstance(edit.entry, SeparateEntry):
                    reads.add(_ref(RefKind.INSTANCE, edit.entry.separator))
            case ReplaceControlEntry():
                writes.add(_ref(RefKind.SCHEDULE_ENTRY, edit.entry.id))
                if isinstance(edit.entry, ActuateEntry):
                    reads.add(_ref(RefKind.ACTUATOR, edit.entry.actuator))
                elif isinstance(edit.entry, SeparateEntry):
                    reads.add(_ref(RefKind.INSTANCE, edit.entry.separator))
            case RemoveControlEntry():
                writes.add(_ref(RefKind.SCHEDULE_ENTRY, edit.id))
            case AddAssumption():
                writes.add(_ref(RefKind.ASSUMPTION, edit.assumption.key))
            case SetAssumption():
                writes.add(_ref(RefKind.ASSUMPTION, edit.assumption.key))
            case RemoveAssumption():
                writes.add(_ref(RefKind.ASSUMPTION, edit.key))
            case SelectPlanet():
                writes.add(WORLD_PLANET_REF)
                writes.add(_ref(RefKind.PLANET, edit.planet))
            case AddTerrainProp():
                writes.add(_ref(RefKind.PROP, edit.prop.id))
                if edit.prop.material is not None:
                    reads.add(_ref(RefKind.MATERIAL, edit.prop.material))
            case ReplaceTerrainProp():
                writes.add(_ref(RefKind.PROP, edit.prop.id))
                if edit.prop.material is not None:
                    reads.add(_ref(RefKind.MATERIAL, edit.prop.material))
            case RemoveTerrainProp():
                writes.add(_ref(RefKind.PROP, edit.id))

    reads -= writes
    return CommandTargets(writes=frozenset(writes), reads=frozenset(reads))


def conflicting_refs(a: CommandTargets, b: CommandTargets) -> tuple[Ref, ...]:
    """Return sorted refs where `a` and `b` have a WW, WR, or RW conflict."""
    overlap = (a.writes & b.writes) | (a.writes & b.reads) | (a.reads & b.writes)
    return tuple(sorted(overlap, key=lambda r: (r.kind.value, r.id)))


def _relativize_edit(edit: EditCommand) -> EditCommand:
    if isinstance(
        edit,
        (
            AddPartDef,
            AddMaterialDef,
            AddInstance,
            AddJoint,
            AddActuator,
            AddControlEntry,
            AddAssumption,
            AddTerrainProp,
            SetParameter,
        ),
    ) and edit.index is not None:
        return edit.model_copy(update={"index": None})
    return edit


def relativize_command(command: Command) -> Command:
    """Drop absolute collection `index` fields so ID-based undo/redo survives unrelated edits."""
    if isinstance(command, CommandBatch):
        return CommandBatch(type="batch", commands=tuple(_relativize_edit(c) for c in command.commands))
    return _relativize_edit(command)
