"""FL-02b: World water bodies (`WaterBody`), edit commands (`SetWaterBody`, `RemoveWaterBody`),
overlap/depth validation, undo/redo, verdict invalidation, canonical hashing, and schema export (`-k water_body`).

Fixture numbers are illustrative declared values (`사용자 선언`), never measured bathymetry or hardcoded liquid
densities (densities live only in `data/liquids/*.json`, checked by `test_liquids.py`).
"""

from __future__ import annotations

import json
import math
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from pydantic import TypeAdapter, ValidationError

from kinetra_core import (
    Command,
    CommandBatch,
    CommandRejected,
    History,
    Origin,
    Project,
    ReasonCode,
    Ref,
    RefKind,
    RemoveWaterBody,
    SetWaterBody,
    Unit,
    WaterBody,
    WaterDepth,
    WaterElevation,
    World,
    apply_changes,
    apply_command,
    canonical_json,
    canonical_order,
    changes_between,
    check_world_references,
    dump_project,
    load_bodies,
    load_liquids,
    parse_command,
    parse_project,
    project_hash,
    validate_command,
    water_bodies_overlap,
)

ROOT = Path(__file__).resolve().parents[3]
SCHEMAS = ROOT / "schemas"
EXAMPLES = SCHEMAS / "examples"
SRC = {
    "ref": "unit-test fixture: illustrative water body",
    "declared_by": "test_water_body",
    "declared_at": "2026-12-08T00:00:00Z",
}


def q(value: float, unit: str = "m", badge: str = "declared", source: dict | None = None) -> dict:
    return {"value": value, "unit": unit, "badge": badge, "source": source or SRC}


def placement(x: float = 0.0, y: float = 0.0, yaw: float = 0.0, **over) -> dict:
    return {"x": x, "y": y, "yaw": yaw, "badge": "declared", "source": SRC, **over}


def water_body_dict(
    id: str = "basin-1",
    *,
    liquid_id: str = "seawater",
    x: float = 0.0,
    y: float = 0.0,
    yaw: float = 0.0,
    length: float = 10.0,
    width: float = 6.0,
    surface_elevation: float = 0.0,
    depth: float = 2.5,
    **over,
) -> dict:
    d = {
        "id": id,
        "liquid_id": liquid_id,
        "placement": placement(x=x, y=y, yaw=yaw),
        "length": q(length, "m"),
        "width": q(width, "m"),
        "surface_elevation": q(surface_elevation, "m"),
        "depth": q(depth, "m"),
    }
    d.update(over)
    return d


def example_project(name: str = "Project.four-wheel-car.json") -> Project:
    return Project.model_validate(json.loads((EXAMPLES / name).read_text(encoding="utf-8")))


def cmd(**d) -> Command:
    return TypeAdapter(Command).validate_python(d)


# --- WaterBody & World schema validation --------------------------------------------------------------------


def test_water_body_valid_roundtrip_and_bed_elevation():
    wb = WaterBody.model_validate(water_body_dict(surface_elevation=1.2, depth=3.5))
    assert wb.id == "basin-1"
    assert wb.liquid_id == "seawater"
    assert wb.surface_elevation.unit is Unit.M
    assert wb.depth.unit is Unit.M
    assert isinstance(wb.surface_elevation, WaterElevation)
    assert isinstance(wb.depth, WaterDepth)
    assert wb.bed_elevation == pytest.approx(-2.3)
    assert WaterBody.model_validate_json(wb.model_dump_json()) == wb
    assert hash(wb) == hash(WaterBody.model_validate(water_body_dict(surface_elevation=1.2, depth=3.5)))
    with pytest.raises(ValidationError):
        wb.liquid_id = "freshwater"  # frozen


def test_water_body_surface_elevation_allows_positive_zero_and_negative():
    for z in (-5.0, 0.0, 2.5):
        wb = WaterBody.model_validate(water_body_dict(surface_elevation=z, depth=1.0))
        assert wb.surface_elevation.value == z
        assert wb.bed_elevation == pytest.approx(z - 1.0)


@pytest.mark.parametrize("bad_depth", [0.0, -0.001, -2.5])
def test_water_body_rejects_negative_and_zero_depth(bad_depth):
    """DoD: negative (and zero) depth is rejected by both the Pydantic model and JSON Schema."""
    d = water_body_dict(depth=bad_depth)
    with pytest.raises(ValidationError, match="greater than 0"):
        WaterBody.model_validate(d)
    schema = json.loads((SCHEMAS / "WaterBody.schema.json").read_text(encoding="utf-8"))
    assert list(Draft202012Validator(schema).iter_errors(d)) != []


@pytest.mark.parametrize(
    ("field", "bad", "match"),
    [
        ("id", "Basin 1", "pattern"),
        ("id", "", "pattern"),
        ("liquid_id", "SeaWater", "pattern"),
        ("liquid_id", "", "pattern"),
        ("length", q(0.0, "m"), "greater than 0"),
        ("length", q(-4.0, "m"), "greater than 0"),
        ("width", q(0.0, "m"), "greater than 0"),
        ("width", q(-1.0, "m"), "greater than 0"),
        ("depth", q(2.0, "kg"), "unit"),
        ("surface_elevation", q(0.0, "rad"), "unit"),
        ("depth", {"value": 2.0, "unit": "m"}, "badge"),
        ("depth", {"value": 2.0, "unit": "m", "badge": "declared"}, "source"),
        ("surface_elevation", q(float("nan"), "m"), "finite"),
        ("surface_elevation", q(float("inf"), "m"), "finite"),
        ("depth", q("2.0", "m"), "valid number"),
        ("placement", {"x": 0.0, "y": 0.0, "yaw": 0.0}, "badge"),
        ("placement", placement(z=0.0), "Extra inputs"),
    ],
)
def test_water_body_provenance_units_and_strict_fields(field, bad, match):
    d = water_body_dict()
    d[field] = bad
    with pytest.raises(ValidationError, match=match):
        WaterBody.model_validate(d)


def test_water_body_rejects_out_of_scope_fields():
    """Out of scope: wave physics, currents, temperature/salinity gradients, bathymetry."""
    for extra in ("wave_height", "current_velocity", "temperature", "salinity", "bathymetry", "density"):
        d = water_body_dict(**{extra: 1.0})
        with pytest.raises(ValidationError, match="Extra inputs"):
            WaterBody.model_validate(d)


def test_world_water_bodies_defaults_to_empty_and_rejects_duplicate_ids():
    assert World.model_validate({"planet": "earth"}).water_bodies == ()
    a = water_body_dict("lake-1", x=-20.0, length=4.0, width=4.0)
    b = water_body_dict("lake-1", x=20.0, length=4.0, width=4.0)
    with pytest.raises(ValidationError, match="duplicate water body id"):
        World.model_validate({"planet": "earth", "water_bodies": [a, b]})


# --- Overlapping vs disjoint / touching water bodies --------------------------------------------------------


def test_world_rejects_overlapping_water_bodies():
    """DoD: overlapping water bodies are rejected."""
    a = water_body_dict("pond-a", x=0.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    b = water_body_dict("pond-b", x=3.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    assert water_bodies_overlap(WaterBody.model_validate(a), WaterBody.model_validate(b))
    with pytest.raises(ValidationError, match="pond-a.*pond-b.*overlap"):
        World.model_validate({"planet": "earth", "water_bodies": [a, b]})


def test_world_rejects_rotated_overlapping_water_bodies_and_accepts_rotated_disjoint():
    # Two 4x2 rectangles centred 2.5 m apart along X: parallel along X -> overlap (2+2=4 > 2.5);
    # rotated 90 deg -> widths 2 m along X -> 1+1=2 < 2.5 -> disjoint.
    a_par = water_body_dict("w-a", x=0.0, y=0.0, yaw=0.0, length=4.0, width=2.0)
    b_par = water_body_dict("w-b", x=2.5, y=0.0, yaw=0.0, length=4.0, width=2.0)
    with pytest.raises(ValidationError, match="overlap"):
        World.model_validate({"planet": "earth", "water_bodies": [a_par, b_par]})

    a_rot = water_body_dict("w-a", x=0.0, y=0.0, yaw=math.pi / 2, length=4.0, width=2.0)
    b_rot = water_body_dict("w-b", x=2.5, y=0.0, yaw=math.pi / 2, length=4.0, width=2.0)
    w = World.model_validate({"planet": "earth", "water_bodies": [a_rot, b_rot]})
    assert [wb.id for wb in w.water_bodies] == ["w-a", "w-b"]

    # Corner-overlapping 45-degree rotated rectangles
    c1 = water_body_dict("c1", x=0.0, y=0.0, yaw=math.pi / 4, length=4.0, width=2.0)
    c2 = water_body_dict("c2", x=2.8, y=0.0, yaw=-math.pi / 4, length=4.0, width=2.0)
    with pytest.raises(ValidationError, match="overlap"):
        World.model_validate({"planet": "earth", "water_bodies": [c1, c2]})


def test_world_allows_adjacent_touching_and_vertically_separated_water_bodies():
    # Side-by-side touching along x = 2.0 (zero penetration)
    left = water_body_dict("left", x=0.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    right = water_body_dict("right", x=4.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    assert not water_bodies_overlap(WaterBody.model_validate(left), WaterBody.model_validate(right))
    w = World.model_validate({"planet": "earth", "water_bodies": [left, right]})
    assert len(w.water_bodies) == 2

    # Same horizontal footprint, separated vertically (upper bed at z = 1.0, lower surface at z = 0.0)
    upper = water_body_dict("upper", x=0.0, y=0.0, length=4.0, width=4.0, surface_elevation=3.0, depth=2.0)
    lower = water_body_dict("lower", x=0.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.0, depth=2.0)
    assert not water_bodies_overlap(WaterBody.model_validate(upper), WaterBody.model_validate(lower))
    w_vert = World.model_validate({"planet": "earth", "water_bodies": [upper, lower]})
    assert len(w_vert.water_bodies) == 2

    # Vertically overlapping on the same footprint IS rejected
    lower_high = water_body_dict("lower", x=0.0, y=0.0, length=4.0, width=4.0, surface_elevation=1.5, depth=2.0)
    with pytest.raises(ValidationError, match="overlap"):
        World.model_validate({"planet": "earth", "water_bodies": [upper, lower_high]})


# --- Example project roundtrip, ProjectFile, canonical hash, and liquid references --------------------------


def test_water_body_example_project_roundtrip_and_canonical_order():
    """DoD: example project roundtrips through JSON, ProjectFile, canonical_order, and project_hash."""
    base = example_project("Project.four-wheel-car.json")
    base_hash = project_hash(base)

    # Empty water_bodies default does not alter the pinned hash of existing projects
    assert base.world.water_bodies == ()
    assert canonical_json(base) == canonical_json(Project.model_validate(base.model_dump(mode="json")))

    sea = water_body_dict("harbor-sea", liquid_id="seawater", x=20.0, y=0.0, length=12.0, width=8.0, depth=4.0)
    lake = water_body_dict("canal-fresh", liquid_id="freshwater", x=-20.0, y=0.0, length=8.0, width=4.0, depth=1.5)

    p1 = apply_command(base, SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(sea))).project
    p1 = apply_command(p1, SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(lake))).project

    # JSON roundtrip + ProjectFile save/open roundtrip
    assert Project.model_validate_json(p1.model_dump_json()) == p1
    parsed_file = parse_project(dump_project(p1))
    assert parsed_file.project == p1
    assert parsed_file.project_hash == project_hash(p1)
    assert parsed_file.project_hash != base_hash

    # Order of water_bodies is part of Project value, but canonical_order & project_hash normalize by id
    p2 = apply_command(base, SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(lake))).project
    p2 = apply_command(p2, SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(sea))).project
    assert p1 != p2
    assert project_hash(p1) == project_hash(p2)
    assert canonical_order(p1) == canonical_order(p2)
    assert [wb.id for wb in canonical_order(p1).world.water_bodies] == ["canal-fresh", "harbor-sea"]

    # Validate committed World.water-basin.json example
    basin_data = json.loads((EXAMPLES / "World.water-basin.json").read_text(encoding="utf-8"))
    world = World.model_validate(basin_data)
    check_world_references(world, planets=load_bodies().keys(), materials=(), liquids=load_liquids().keys())
    assert World.model_validate_json(world.model_dump_json()) == world


def test_water_body_unknown_liquid_rejected_by_check_world_references_and_validator():
    base = example_project("Project.empty.json")
    bad_wb = water_body_dict("methane-pool", liquid_id="liquid-methane")

    # check_world_references flags unknown liquid when liquids is supplied
    w = World.model_validate({"planet": "earth", "water_bodies": [bad_wb]})
    with pytest.raises(ValueError, match="unknown liquid 'liquid-methane'"):
        check_world_references(w, planets=load_bodies().keys(), materials=(), liquids=load_liquids().keys())

    # validate_command rejects unknown liquid with ReasonCode.UNKNOWN_ID and refs (water_body, liquid)
    with pytest.raises(CommandRejected) as exc:
        validate_command(base, cmd(type="set_water_body", water_body=bad_wb))
    reason = exc.value.reasons[0]
    assert reason.code is ReasonCode.UNKNOWN_ID
    assert Ref(kind=RefKind.WATER_BODY, id="methane-pool") in reason.ids
    assert Ref(kind=RefKind.LIQUID, id="liquid-methane") in reason.ids


# --- Edit commands: add, modify, remove, batch, undo/redo ---------------------------------------------------


def test_water_body_commands_add_modify_remove_and_undo_redo():
    """DoD: add, modify, remove water bodies via Command with full undo/redo."""
    base = example_project("Project.empty.json")
    sea = water_body_dict("sea", liquid_id="seawater", x=0.0, y=0.0, length=10.0, width=10.0, surface_elevation=0.0, depth=3.0)
    pond = water_body_dict("pond", liquid_id="freshwater", x=20.0, y=0.0, length=4.0, width=4.0, surface_elevation=0.5, depth=1.5)
    sea_deeper = water_body_dict("sea", liquid_id="freshwater", x=0.0, y=0.0, length=12.0, width=10.0, surface_elevation=0.2, depth=5.0)

    # 1. Add first water body
    h = History()
    r1 = h.execute(base, parse_command({"type": "set_water_body", "water_body": sea}), Origin.MOUSE)
    assert r1.entry is not None
    assert [wb.id for wb in r1.project.world.water_bodies] == ["sea"]
    assert r1.entry.inverse == RemoveWaterBody(type="remove_water_body", id="sea")

    # 2. Add second water body at index 0
    r2 = r1.history.execute(r1.project, parse_command({"type": "set_water_body", "water_body": pond, "index": 0}), Origin.AGENT)
    assert [wb.id for wb in r2.project.world.water_bodies] == ["pond", "sea"]

    # 3. Modify existing water body in place (keeps order)
    r3 = r2.history.execute(r2.project, parse_command({"type": "set_water_body", "water_body": sea_deeper}), Origin.MOUSE)
    assert [wb.id for wb in r3.project.world.water_bodies] == ["pond", "sea"]
    assert r3.project.world.water_bodies[1].depth.value == 5.0
    assert r3.project.world.water_bodies[1].liquid_id == "freshwater"
    assert r3.entry is not None
    assert r3.entry.inverse == SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(sea))

    # 4. No-op edit leaves no history entry
    noop = r3.history.execute(r3.project, parse_command({"type": "set_water_body", "water_body": sea_deeper}), Origin.MOUSE)
    assert noop.entry is None and noop.history == r3.history and noop.project == r3.project

    # 5. Remove first water body (index 0)
    r4 = r3.history.execute(r3.project, parse_command({"type": "remove_water_body", "id": "pond"}), Origin.XR)
    assert [wb.id for wb in r4.project.world.water_bodies] == ["sea"]
    assert r4.entry is not None
    assert r4.entry.inverse == SetWaterBody(type="set_water_body", water_body=WaterBody.model_validate(pond), index=0)

    # Undo all four steps back to base
    u1 = r4.history.undo(r4.project)
    assert u1.project == r3.project
    u2 = u1.history.undo(u1.project)
    assert u2.project == r2.project
    u3 = u2.history.undo(u2.project)
    assert u3.project == r1.project
    u4 = u3.history.undo(u3.project)
    assert u4.project == base

    # Redo all four steps back to r4
    cur_p, cur_h = u4.project, u4.history
    for expected in (r1.project, r2.project, r3.project, r4.project):
        step = cur_h.redo(cur_p)
        cur_p, cur_h = step.project, step.history
        assert cur_p == expected


def test_water_body_command_rejections():
    base = example_project("Project.empty.json")
    sea = water_body_dict("sea", x=0.0, y=0.0, length=6.0, width=6.0, depth=2.0)
    with_sea = apply_command(base, cmd(type="set_water_body", water_body=sea)).project

    # Setting an existing water body with an explicit index is rejected
    with pytest.raises(CommandRejected) as exc:
        apply_command(with_sea, cmd(type="set_water_body", water_body=sea, index=0))
    assert exc.value.reasons[0].code is ReasonCode.INVALID_COMMAND

    # Index past the end for a new water body
    far = water_body_dict("far", x=20.0, y=0.0, length=4.0, width=4.0, depth=2.0)
    with pytest.raises(CommandRejected) as exc:
        apply_command(with_sea, cmd(type="set_water_body", water_body=far, index=5))
    assert exc.value.reasons[0].code is ReasonCode.INDEX_OUT_OF_RANGE

    # Removing an unknown water body
    with pytest.raises(CommandRejected) as exc:
        apply_command(with_sea, cmd(type="remove_water_body", id="missing-lake"))
    assert exc.value.reasons[0].code is ReasonCode.UNKNOWN_ID
    assert exc.value.reasons[0].ids == (Ref(kind=RefKind.WATER_BODY, id="missing-lake"),)

    # Adding an overlapping water body via command is rejected with both water body refs
    overlapping = water_body_dict("overlap-lake", x=2.0, y=0.0, length=6.0, width=6.0, depth=2.0)
    with pytest.raises(CommandRejected) as exc:
        validate_command(with_sea, cmd(type="set_water_body", water_body=overlapping))
    assert exc.value.reasons[0].code is ReasonCode.INVALID_PROJECT
    assert set(exc.value.reasons[0].ids) == {
        Ref(kind=RefKind.WATER_BODY, id="sea"),
        Ref(kind=RefKind.WATER_BODY, id="overlap-lake"),
    }

    # Modifying an existing water body so it overlaps another is rejected
    with_both = apply_command(with_sea, cmd(type="set_water_body", water_body=far)).project
    expanded_far = water_body_dict("far", x=2.0, y=0.0, length=6.0, width=6.0, depth=2.0)
    with pytest.raises(CommandRejected) as exc:
        validate_command(with_both, cmd(type="set_water_body", water_body=expanded_far))
    assert exc.value.reasons[0].code is ReasonCode.INVALID_PROJECT

    # CommandBatch with add + modify is atomic and invertible
    batch = CommandBatch(
        type="batch",
        commands=(
            cmd(type="set_water_body", water_body=far),
            cmd(type="set_water_body", water_body=water_body_dict("far", x=25.0, y=0.0, length=4.0, width=4.0, depth=3.0)),
        ),
    )
    done = apply_command(with_sea, batch)
    assert done.project.world.water_bodies[1].placement.x == 25.0
    assert apply_command(done.project, done.inverse).project == with_sea


def test_water_body_edit_changes_world_section_and_invalidates_verdict():
    """DoD: changing water bodies produces a world change (and invalidates a prior valid verdict in Document)."""
    base = example_project("Project.four-wheel-car.json")
    sea = water_body_dict("sea", liquid_id="seawater", x=20.0, y=0.0, length=10.0, width=6.0, depth=2.0)

    # Core protocol diff detects world change cleanly
    added = validate_command(base, cmd(type="set_water_body", water_body=sea))
    diff = changes_between(base, added.project)
    assert diff.world == added.project.world
    assert diff.materials is None and diff.instances is None
    assert apply_changes(base, diff) == added.project

    # Document verdict invalidation (D5): valid -> invalid on add, modify, remove; no-op keeps valid
    from kinetra_core import Publish, VerdictState
    from kinetra_engine.protocol import Document

    doc = Document("car", base, VerdictState.VALID)
    out_add = doc.publish(
        Publish.model_validate(
            {
                "type": "publish",
                "id": "wb-1",
                "base_revision": 0,
                "command": {"type": "set_water_body", "water_body": sea},
                "origin": "mouse",
            }
        )
    )
    assert out_add.reply.type == "accepted"
    assert out_add.applied is not None
    assert out_add.applied.verdict is VerdictState.INVALID
    assert doc.verdict is VerdictState.INVALID

    # No-op SetWaterBody does NOT invalidate a valid verdict
    doc2 = Document("car", added.project, VerdictState.VALID)
    out_noop = doc2.publish(
        Publish.model_validate(
            {
                "type": "publish",
                "id": "wb-noop",
                "base_revision": 0,
                "command": {"type": "set_water_body", "water_body": sea},
                "origin": "mouse",
            }
        )
    )
    assert out_noop.reply.type == "accepted" and out_noop.applied is None
    assert doc2.verdict is VerdictState.VALID

    # Modify invalidates a valid verdict
    sea_modified = water_body_dict("sea", liquid_id="freshwater", x=20.0, y=0.0, length=10.0, width=6.0, depth=3.0)
    out_mod = doc2.publish(
        Publish.model_validate(
            {
                "type": "publish",
                "id": "wb-mod",
                "base_revision": 0,
                "command": {"type": "set_water_body", "water_body": sea_modified},
                "origin": "agent",
            }
        )
    )
    assert out_mod.applied is not None and out_mod.applied.verdict is VerdictState.INVALID
    assert doc2.verdict is VerdictState.INVALID

    # Remove invalidates a valid verdict
    doc3 = Document("car", added.project, VerdictState.VALID)
    out_rem = doc3.publish(
        Publish.model_validate(
            {
                "type": "publish",
                "id": "wb-rem",
                "base_revision": 0,
                "command": {"type": "remove_water_body", "id": "sea"},
                "origin": "mouse",
            }
        )
    )
    assert out_rem.applied is not None and out_rem.applied.verdict is VerdictState.INVALID
    assert doc3.verdict is VerdictState.INVALID


# --- Schema & TypeScript generation checks ------------------------------------------------------------------


def test_water_body_schemas_and_ts_types_are_exported():
    """DoD: JSON Schema and TS types are updated with WaterBody, SetWaterBody, RemoveWaterBody."""
    for name in ("WaterBody", "WaterDepth", "WaterElevation", "SetWaterBody", "RemoveWaterBody"):
        path = SCHEMAS / f"{name}.schema.json"
        assert path.is_file(), f"missing {path}"
        schema = json.loads(path.read_text(encoding="utf-8"))
        Draft202012Validator.check_schema(schema)

    world_schema = json.loads((SCHEMAS / "World.schema.json").read_text(encoding="utf-8"))
    assert "water_bodies" in world_schema["properties"]

    cmd_schema = json.loads((SCHEMAS / "Command.schema.json").read_text(encoding="utf-8"))
    mapping = cmd_schema["discriminator"]["mapping"]
    assert "set_water_body" in mapping and "remove_water_body" in mapping

    ts_text = (SCHEMAS / "types.ts").read_text(encoding="utf-8")
    for decl in (
        "export interface WaterBody",
        "export interface WaterDepth",
        "export interface WaterElevation",
        "export interface SetWaterBody",
        "export interface RemoveWaterBody",
        "water_bodies?: WaterBody[];",
    ):
        assert decl in ts_text, f"missing in schemas/types.ts: {decl}"
