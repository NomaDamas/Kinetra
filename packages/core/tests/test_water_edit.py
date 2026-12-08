"""FL-02b: World water-body schema, integration, and undoable edit commands (`SetWaterBody`,
`UpdateWaterBody`, `RemoveWaterBody`, `WaterEditBatch`).

Tests cover:
1. Water-body schema validation: placement, dimensions, surface elevation, strictly positive depth
   (zero & negative depths rejected), V5 provenance, rejection of bare planet/liquid constants.
2. Exact 3D overlap detection: axis-aligned, yaw-rotated, and vertically separated water columns;
   touching boundaries permitted, interpenetration rejected with `ReasonCode.OVERLAP`.
3. World & Project integration: example project roundtrip (JSON dump -> validate -> equal),
   canonical hash sensitivity to water-body edits (and invariance to collection ordering),
   interoperability with `kinetra_engine.fluid.buoyancy.water_column_from_water_body`.
4. Planetary surface-liquid availability (FL-02a/FL-02c integration): Earth naturally permits
   `freshwater`/`seawater` (`Badge.CITE`); Mars & Moon deny by default and accept explicit
   `DeclaredLiquid` overrides (`Badge.DECLARED`) with FL-02c disclosures.
5. Edit commands & undo/redo: `SetWaterBody` (insert, index, replace-in-place), `UpdateWaterBody`
   (partial updates, declared-liquid toggle), `RemoveWaterBody`, `WaterEditBatch` (all-or-nothing
   rollback, reverse-order inverse), `WaterEditHistory` (undo/redo stacks, redo-tail truncation,
   no-op filtering, and `VerdictState.VALID` -> `VerdictState.INVALID` invalidation).
6. Wire JSON parsing (`parse_water_command`) and JSON Schema / TypeScript contract exports.
"""

from __future__ import annotations

import json
import math
from datetime import datetime, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    CommandRejected,
    Origin,
    Placement,
    Project,
    ReasonCode,
    Source,
    Unit,
    VerdictState,
    World,
    load_liquid,
)
from kinetra_core.liquid_guard import (
    NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
    UNVERIFIED_TAG_KO,
    DeclaredDynamicViscosity,
    DeclaredLiquid,
    DeclaredLiquidDensity,
)
from kinetra_core.water_edit import (
    WATER_EDIT_TS_TYPES,
    WATER_OVERLAP_TOLERANCE,
    RemoveWaterBody,
    SetWaterBody,
    SurfaceElevation,
    UpdateWaterBody,
    WaterBody,
    WaterDepth,
    WaterEditBatch,
    WaterEditHistory,
    WaterSize,
    WaterWorld,
    WaterWorldProject,
    apply_water_command,
    apply_water_project_command,
    check_water_world_references,
    export_water_edit_json_schemas,
    find_overlapping_water_bodies,
    parse_water_command,
    resolve_water_body_liquid,
    water_bodies_overlap,
    water_project_hash,
    water_world_hash,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
DECLARED_AT = datetime(2026, 12, 9, 12, 0, tzinfo=timezone.utc)


def _src(ref: str = "FL-02b water-body test fixture") -> Source:
    return Source(ref=ref, declared_by="water-edit-tests", declared_at=DECLARED_AT)


def _placement(x: float = 0.0, y: float = 0.0, yaw: float = 0.0) -> Placement:
    return Placement(x=x, y=y, yaw=yaw, badge=Badge.DECLARED, source=_src())


def _size(value: float) -> WaterSize:
    return WaterSize(value=value, unit=Unit.M, badge=Badge.DECLARED, source=_src())


def _depth(value: float) -> WaterDepth:
    return WaterDepth(value=value, unit=Unit.M, badge=Badge.DECLARED, source=_src())


def _elev(value: float) -> SurfaceElevation:
    return SurfaceElevation(value=value, unit=Unit.M, badge=Badge.DECLARED, source=_src())


def _declared_liquid(
    *,
    liquid_id: str = "martian_brine",
    name: str = "Declared Martian Brine",
    density: float = 1120.0,
    viscosity: float = 0.0022,
) -> DeclaredLiquid:
    src = _src("User-declared synthetic brine for Mars basin test")
    return DeclaredLiquid(
        id=liquid_id,
        name=name,
        density=DeclaredLiquidDensity(value=density, unit=Unit.KG_PER_M3, badge=Badge.DECLARED, source=src),
        dynamic_viscosity=DeclaredDynamicViscosity(
            value=viscosity, unit=Unit.PA_S, badge=Badge.DECLARED, source=src
        ),
    )


def _water_body(
    water_id: str = "harbor",
    *,
    x: float = 0.0,
    y: float = 0.0,
    yaw: float = 0.0,
    length: float = 20.0,
    width: float = 10.0,
    surface_elevation: float = 0.0,
    depth: float = 4.0,
    liquid_id: str = "seawater",
    declared_liquid: DeclaredLiquid | None = None,
    allow_override: bool = False,
) -> WaterBody:
    return WaterBody(
        id=water_id,
        placement=_placement(x=x, y=y, yaw=yaw),
        length=_size(length),
        width=_size(width),
        surface_elevation=_elev(surface_elevation),
        depth=_depth(depth),
        liquid_id=liquid_id,
        declared_liquid=declared_liquid,
        allow_override=allow_override,
    )


def _load_example_project(planet: str = "earth") -> Project:
    design = json.loads((EXAMPLES / "DesignSpec.four-wheel-car.json").read_text(encoding="utf-8"))
    world = json.loads((EXAMPLES / "World.ramp-and-step.json").read_text(encoding="utf-8"))
    world["planet"] = planet
    assumptions = json.loads((EXAMPLES / "AssumptionTable.vehicle-mass.json").read_text(encoding="utf-8"))
    return Project.model_validate({"design": design, "world": world, "assumptions": assumptions})


# ---------------------------------------------------------------------------
# 1. WaterBody schema validation (negative depth, constants, provenance)
# ---------------------------------------------------------------------------


def test_water_body_valid_construction_and_bed_elevation():
    wb = _water_body("pond", x=5.0, y=-2.0, yaw=0.25, length=12.0, width=8.0, surface_elevation=1.5, depth=3.5)
    assert wb.id == "pond"
    assert wb.liquid_id == "seawater"
    assert wb.bed_elevation == pytest.approx(-2.0)


@pytest.mark.parametrize("bad_depth", [-5.0, -0.001, 0.0])
def test_water_body_rejects_negative_and_zero_depth(bad_depth: float):
    with pytest.raises(ValidationError):
        _water_body("bad-depth", depth=bad_depth)


@pytest.mark.parametrize("bad_dim", [-2.0, 0.0])
def test_water_body_rejects_non_positive_horizontal_dimensions(bad_dim: float):
    with pytest.raises(ValidationError):
        _water_body("bad-len", length=bad_dim)
    with pytest.raises(ValidationError):
        _water_body("bad-wid", width=bad_dim)


def test_water_body_rejects_non_finite_values_and_wrong_units():
    with pytest.raises(ValidationError):
        _water_body("nan-depth", depth=math.nan)
    with pytest.raises(ValidationError):
        _water_body("inf-elev", surface_elevation=math.inf)
    with pytest.raises(ValidationError):
        WaterDepth(value=2.0, unit=Unit.S, badge=Badge.DECLARED, source=_src())  # type: ignore[arg-type]


@pytest.mark.parametrize(
    "forbidden_field, value",
    [
        ("gravity", 5.0),
        ("density", 800.0),
        ("liquid_density", 800.0),
        ("water_density", 800.0),
        ("dynamic_viscosity", 0.001),
    ],
)
def test_water_body_rejects_bare_physical_constants(forbidden_field: str, value: float):
    payload = _water_body("clean").model_dump(mode="json")
    payload[forbidden_field] = value
    with pytest.raises(ValidationError, match="physical constants do not belong directly on WaterBody"):
        WaterBody.model_validate(payload)


def test_water_body_declared_liquid_consistency_checks():
    brine = _declared_liquid(liquid_id="martian_brine")
    # Missing allow_override=True
    with pytest.raises(ValidationError, match="allow_override=True"):
        _water_body("basin", liquid_id="martian_brine", declared_liquid=brine, allow_override=False)
    # Mismatched liquid_id
    with pytest.raises(ValidationError, match="must equal liquid_id"):
        _water_body("basin", liquid_id="other_liquid", declared_liquid=brine, allow_override=True)
    # Valid combination
    valid = _water_body("basin", liquid_id="martian_brine", declared_liquid=brine, allow_override=True)
    assert valid.declared_liquid == brine
    assert valid.allow_override is True


# ---------------------------------------------------------------------------
# 2. Overlap detection (axis-aligned, rotated, vertical, touching)
# ---------------------------------------------------------------------------


def test_water_body_overlap_detection_axis_aligned_and_touching():
    a = _water_body("west", x=0.0, y=0.0, length=10.0, width=6.0, surface_elevation=0.0, depth=3.0)
    # Touching along x = +5.0 face -> allowed
    touching = _water_body("east-touch", x=10.0, y=0.0, length=10.0, width=6.0, surface_elevation=0.0, depth=3.0)
    assert not water_bodies_overlap(a, touching)

    # Interpenetrating by 0.2 m along X -> rejected
    overlapping = _water_body("east-overlap", x=9.8, y=0.0, length=10.0, width=6.0, surface_elevation=0.0, depth=3.0)
    assert water_bodies_overlap(a, overlapping)
    assert find_overlapping_water_bodies((a, overlapping)) == (("west", "east-overlap"),)


def test_water_body_overlap_detection_rotated_footprints():
    # Two 10x2 strips rotated 45 deg and -45 deg crossing at the origin
    strip_a = _water_body("strip-a", x=0.0, y=0.0, yaw=math.pi / 4, length=10.0, width=2.0, depth=2.0)
    strip_b = _water_body("strip-b", x=0.0, y=0.0, yaw=-math.pi / 4, length=10.0, width=2.0, depth=2.0)
    assert water_bodies_overlap(strip_a, strip_b)

    # Two 45-degree rotated 4x4 squares whose diagonal half-span is 2*sqrt(2) ~= 2.8284
    rot_a = _water_body("rot-a", x=0.0, y=0.0, yaw=math.pi / 4, length=4.0, width=4.0, depth=2.0)
    rot_far = _water_body("rot-far", x=6.0, y=0.0, yaw=math.pi / 4, length=4.0, width=4.0, depth=2.0)
    rot_near = _water_body("rot-near", x=5.0, y=0.0, yaw=math.pi / 4, length=4.0, width=4.0, depth=2.0)
    assert not water_bodies_overlap(rot_a, rot_far)
    assert water_bodies_overlap(rot_a, rot_near)


def test_water_body_overlap_detection_vertical_separation():
    # Upper pool z in [1.0, 3.0], lower pool z in [-3.0, 0.0] -> vertically disjoint
    upper = _water_body("upper", x=0.0, y=0.0, length=8.0, width=8.0, surface_elevation=3.0, depth=2.0)
    lower = _water_body("lower", x=0.0, y=0.0, length=8.0, width=8.0, surface_elevation=0.0, depth=3.0)
    assert not water_bodies_overlap(upper, lower)

    # Vertically overlapping: lower reaches z = 1.5 while upper bed is at z = 1.0
    overlapping_z = _water_body("lower-hi", x=0.0, y=0.0, length=8.0, width=8.0, surface_elevation=1.5, depth=3.0)
    assert water_bodies_overlap(upper, overlapping_z)


def test_water_world_rejects_duplicate_ids_and_overlapping_bodies():
    a = _water_body("bay-a", x=0.0, y=0.0, length=10.0, width=10.0, depth=5.0)
    b_dup = _water_body("bay-a", x=50.0, y=0.0, length=10.0, width=10.0, depth=5.0)
    with pytest.raises(ValidationError, match="duplicate water body id"):
        WaterWorld(planet="earth", water_bodies=(a, b_dup))

    b_ov = _water_body("bay-b", x=4.0, y=0.0, length=10.0, width=10.0, depth=5.0)
    with pytest.raises(ValidationError, match="overlap"):
        WaterWorld(planet="earth", water_bodies=(a, b_ov))


# ---------------------------------------------------------------------------
# 3. Example project roundtrip, hashing, and engine WaterColumn compatibility
# ---------------------------------------------------------------------------


def test_example_project_roundtrip_with_water_bodies():
    base_project = _load_example_project(planet="earth")
    harbor = _water_body("harbor", x=20.0, y=0.0, length=30.0, width=15.0, surface_elevation=0.0, depth=6.0, liquid_id="seawater")
    canal = _water_body("canal", x=-20.0, y=0.0, length=20.0, width=8.0, surface_elevation=0.5, depth=2.5, liquid_id="freshwater")

    water_project = WaterWorldProject.from_project(base_project, water_bodies=(harbor, canal))
    raw_json = json.dumps(water_project.model_dump(mode="json"), ensure_ascii=False)
    reloaded = WaterWorldProject.model_validate(json.loads(raw_json))

    assert reloaded == water_project
    assert reloaded.world.water_bodies == (harbor, canal)
    assert reloaded.to_base_project() == base_project
    assert water_project_hash(reloaded) == water_project_hash(water_project)


def test_water_world_hash_is_order_independent_and_change_sensitive():
    a = _water_body("alpha", x=-25.0, y=0.0, length=10.0, width=10.0, depth=3.0, liquid_id="freshwater")
    b = _water_body("beta", x=25.0, y=0.0, length=10.0, width=10.0, depth=4.0, liquid_id="seawater")

    w1 = WaterWorld(planet="earth", water_bodies=(a, b))
    w2 = WaterWorld(planet="earth", water_bodies=(b, a))
    assert w1 != w2  # list order is part of the model value
    assert water_world_hash(w1) == water_world_hash(w2)  # canonical hash ignores list order

    b_deeper = _water_body("beta", x=25.0, y=0.0, length=10.0, width=10.0, depth=4.5, liquid_id="seawater")
    w3 = WaterWorld(planet="earth", water_bodies=(a, b_deeper))
    assert water_world_hash(w3) != water_world_hash(w1)


def test_water_body_duck_types_for_buoyancy_water_column():
    """Verify FL-02b `WaterBody` exposes the exact attributes expected by FL-03a `water_column_from_water_body`."""
    wb = _water_body("basin", x=3.0, y=-4.0, yaw=0.5, length=16.0, width=12.0, surface_elevation=0.25, depth=5.0, liquid_id="freshwater")
    ref_liq = load_liquid("freshwater")

    # Verify attribute contract directly (core does not depend on engine package)
    assert wb.id == "basin"
    assert wb.liquid_id == "freshwater"
    assert (wb.placement.x, wb.placement.y, wb.placement.yaw) == (3.0, -4.0, 0.5)
    assert wb.length.value == 16.0
    assert wb.width.value == 12.0
    assert wb.surface_elevation.value == 0.25
    assert wb.depth.value == 5.0
    assert wb.bed_elevation == pytest.approx(-4.75)

    resolved = resolve_water_body_liquid("earth", wb)
    assert resolved.density.value == ref_liq.density.value
    assert resolved.provenance_badge is Badge.CITE
    assert resolved.is_natural_surface_liquid is True


# ---------------------------------------------------------------------------
# 4. Planetary surface-liquid availability integration (FL-02a/FL-02c)
# ---------------------------------------------------------------------------


def test_planetary_surface_liquid_availability_earth_vs_mars_and_moon():
    earth_world = WaterWorld(planet="earth", water_bodies=(_water_body("sea", liquid_id="seawater"),))
    decisions = check_water_world_references(earth_world)
    assert len(decisions) == 1
    assert decisions[0].allowed is True
    assert decisions[0].is_natural_surface_liquid is True
    assert decisions[0].verdict_card_notice is None

    # Mars rejects seawater without explicit user-declared override
    mars_world_denied = WaterWorld(planet="mars", water_bodies=(_water_body("mars-sea", liquid_id="seawater"),))
    with pytest.raises(ValueError, match="Default-deny"):
        check_water_world_references(mars_world_denied)

    # Moon accepts user-declared liquid with allow_override=True and attaches FL-02c disclosures
    brine = _declared_liquid(liquid_id="lunar_basin_fluid", density=880.0, viscosity=0.0018)
    moon_wb = _water_body(
        "crater-pool",
        liquid_id="lunar_basin_fluid",
        declared_liquid=brine,
        allow_override=True,
    )
    moon_world = WaterWorld(planet="moon", water_bodies=(moon_wb,))
    moon_decisions = check_water_world_references(moon_world)
    assert len(moon_decisions) == 1
    assert moon_decisions[0].allowed is True
    assert moon_decisions[0].override_applied is True
    assert moon_decisions[0].verdict_card_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert moon_decisions[0].halo_caption_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert any(UNVERIFIED_TAG_KO in w for w in moon_decisions[0].warnings)


# ---------------------------------------------------------------------------
# 5. Commands (`SetWaterBody`, `UpdateWaterBody`, `RemoveWaterBody`, `WaterEditBatch`)
# ---------------------------------------------------------------------------


def _assert_command_roundtrip(world: WaterWorld, command):
    res = apply_water_command(world, command, verdict_state=VerdictState.VALID)
    undone = apply_water_command(res.world, res.inverse, verdict_state=VerdictState.VALID)
    assert undone.world == world
    redone = apply_water_command(undone.world, undone.inverse, verdict_state=VerdictState.VALID)
    assert redone.world == res.world
    return res


def test_set_water_body_insert_index_replace_and_undo():
    w0 = WaterWorld(planet="earth")
    wb1 = _water_body("lake-a", x=0.0, y=0.0, length=10.0, width=10.0, depth=3.0, liquid_id="freshwater")
    wb2 = _water_body("lake-b", x=30.0, y=0.0, length=10.0, width=10.0, depth=4.0, liquid_id="seawater")
    wb0 = _water_body("lake-zero", x=-30.0, y=0.0, length=8.0, width=8.0, depth=2.0, liquid_id="freshwater")

    # Insert at end
    r1 = _assert_command_roundtrip(w0, SetWaterBody(water_body=wb1))
    assert [w.id for w in r1.world.water_bodies] == ["lake-a"]
    assert isinstance(r1.inverse, RemoveWaterBody)
    assert r1.changed is True
    assert r1.verdict_state is VerdictState.INVALID

    # Insert second at end
    r2 = _assert_command_roundtrip(r1.world, SetWaterBody(water_body=wb2))
    assert [w.id for w in r2.world.water_bodies] == ["lake-a", "lake-b"]

    # Insert at index 0 (order preserved on undo/redo)
    r3 = _assert_command_roundtrip(r2.world, SetWaterBody(water_body=wb0, index=0))
    assert [w.id for w in r3.world.water_bodies] == ["lake-zero", "lake-a", "lake-b"]

    # Replace existing id in place (no index allowed)
    wb1_v2 = _water_body("lake-a", x=0.0, y=2.0, length=12.0, width=10.0, depth=5.5, liquid_id="seawater")
    r4 = _assert_command_roundtrip(r3.world, SetWaterBody(water_body=wb1_v2))
    assert [w.id for w in r4.world.water_bodies] == ["lake-zero", "lake-a", "lake-b"]
    assert r4.world.get_water_body("lake-a") == wb1_v2
    assert isinstance(r4.inverse, SetWaterBody)

    # Providing index when id already exists is rejected
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(r3.world, SetWaterBody(water_body=wb1_v2, index=1))
    assert exc.value.reasons[0].code is ReasonCode.INVALID_COMMAND

    # Out-of-range index is rejected
    wb3 = _water_body("lake-c", x=60.0, y=0.0)
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(r3.world, SetWaterBody(water_body=wb3, index=99))
    assert exc.value.reasons[0].code is ReasonCode.INDEX_OUT_OF_RANGE


def test_update_water_body_partial_patch_and_undo():
    wb = _water_body("pool", x=0.0, y=0.0, length=10.0, width=6.0, surface_elevation=0.0, depth=2.0, liquid_id="freshwater")
    w0 = WaterWorld(planet="earth", water_bodies=(wb,))

    cmd = UpdateWaterBody(
        id="pool",
        surface_elevation=_elev(1.25),
        depth=_depth(3.75),
        liquid_id="seawater",
    )
    res = _assert_command_roundtrip(w0, cmd)
    updated = res.world.get_water_body("pool")
    assert updated is not None
    assert updated.surface_elevation.value == pytest.approx(1.25)
    assert updated.depth.value == pytest.approx(3.75)
    assert updated.liquid_id == "seawater"
    assert updated.length == wb.length  # untouched fields preserved
    assert updated.placement == wb.placement

    # Unknown water body id -> UNKNOWN_ID
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(w0, UpdateWaterBody(id="missing", depth=_depth(1.0)))
    assert exc.value.reasons[0].code is ReasonCode.UNKNOWN_ID

    # Empty patch rejected at schema level
    with pytest.raises(ValidationError, match="at least one field"):
        UpdateWaterBody(id="pool")


def test_update_water_body_can_clear_declared_liquid_on_earth():
    custom = _declared_liquid(liquid_id="heavy_oil", density=910.0, viscosity=0.05)
    wb = _water_body("tank", liquid_id="heavy_oil", declared_liquid=custom, allow_override=True)
    w0 = WaterWorld(planet="earth", water_bodies=(wb,))

    res = _assert_command_roundtrip(
        w0,
        UpdateWaterBody(
            id="tank",
            liquid_id="freshwater",
            clear_declared_liquid=True,
            allow_override=False,
        ),
    )
    updated = res.world.get_water_body("tank")
    assert updated is not None
    assert updated.liquid_id == "freshwater"
    assert updated.declared_liquid is None
    assert updated.allow_override is False


def test_remove_water_body_preserves_index_on_undo():
    a = _water_body("wb-a", x=-30.0, y=0.0)
    b = _water_body("wb-b", x=0.0, y=0.0)
    c = _water_body("wb-c", x=30.0, y=0.0)
    w0 = WaterWorld(planet="earth", water_bodies=(a, b, c))

    res = _assert_command_roundtrip(w0, RemoveWaterBody(id="wb-b"))
    assert [w.id for w in res.world.water_bodies] == ["wb-a", "wb-c"]
    assert isinstance(res.inverse, SetWaterBody)
    assert res.inverse.index == 1

    # Removing non-existent id rejected
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(w0, RemoveWaterBody(id="does-not-exist"))
    assert exc.value.reasons[0].code is ReasonCode.UNKNOWN_ID


def test_commands_reject_overlapping_water_bodies_with_overlap_code():
    existing = _water_body("main-basin", x=0.0, y=0.0, length=20.0, width=10.0, depth=4.0)
    side = _water_body("side-basin", x=25.0, y=0.0, length=10.0, width=10.0, depth=4.0)
    w0 = WaterWorld(planet="earth", water_bodies=(existing, side))

    # Adding an overlapping water body is refused
    overlapping_new = _water_body("intruder", x=5.0, y=0.0, length=10.0, width=6.0, depth=4.0)
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(w0, SetWaterBody(water_body=overlapping_new))
    assert exc.value.reasons[0].code is ReasonCode.OVERLAP

    # Moving/growing an existing water body into another is refused
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(w0, UpdateWaterBody(id="side-basin", placement=_placement(x=12.0, y=0.0)))
    assert exc.value.reasons[0].code is ReasonCode.OVERLAP


def test_water_edit_batch_atomic_and_roundtrip():
    a = _water_body("pool-a", x=0.0, y=0.0, length=10.0, width=10.0, depth=3.0, liquid_id="freshwater")
    b = _water_body("pool-b", x=25.0, y=0.0, length=10.0, width=10.0, depth=3.0, liquid_id="seawater")
    w0 = WaterWorld(planet="earth", water_bodies=(a,))

    batch = WaterEditBatch(
        commands=(
            SetWaterBody(water_body=b),
            UpdateWaterBody(id="pool-a", depth=_depth(5.0)),
        )
    )
    res = _assert_command_roundtrip(w0, batch)
    assert [w.id for w in res.world.water_bodies] == ["pool-a", "pool-b"]
    assert res.world.get_water_body("pool-a").depth.value == pytest.approx(5.0)  # type: ignore[union-attr]
    assert isinstance(res.inverse, WaterEditBatch)
    assert len(res.inverse.commands) == 2

    # Failing second step leaves original world untouched (atomic)
    bad_batch = WaterEditBatch(
        commands=(
            SetWaterBody(water_body=b),
            UpdateWaterBody(id="pool-b", placement=_placement(x=2.0, y=0.0)),  # overlaps pool-a
        )
    )
    with pytest.raises(CommandRejected) as exc:
        apply_water_command(w0, bad_batch)
    assert exc.value.reasons[0].code is ReasonCode.OVERLAP
    assert "commands[1]" in exc.value.reasons[0].message
    assert [w.id for w in w0.water_bodies] == ["pool-a"]


# ---------------------------------------------------------------------------
# 6. History undo/redo, no-op handling, verdict invalidation, project command
# ---------------------------------------------------------------------------


def test_history_undo_redo_and_verdict_invalidation():
    w0 = WaterWorld(planet="earth")
    h0 = WaterEditHistory().mark_verdict_valid()
    assert h0.verdict_state is VerdictState.VALID
    assert not h0.can_undo
    assert not h0.can_redo

    wb = _water_body("bay", x=0.0, y=0.0, length=20.0, width=12.0, depth=4.0, liquid_id="seawater")

    # 1. Execute SetWaterBody -> invalidates VALID verdict
    step1 = h0.execute(w0, SetWaterBody(water_body=wb), Origin.MOUSE)
    assert step1.entry is not None
    assert step1.revision == 1
    assert step1.verdict_state is VerdictState.INVALID
    assert step1.history.can_undo is True
    assert step1.history.can_redo is False

    # Re-validate verdict after re-running MC
    h1_valid = step1.history.mark_verdict_valid()
    assert h1_valid.verdict_state is VerdictState.VALID

    # 2. No-op edit (identical water body) -> no entry, revision unchanged, verdict stays VALID
    noop = h1_valid.execute(step1.world, SetWaterBody(water_body=wb), Origin.AGENT)
    assert noop.entry is None
    assert noop.world == step1.world
    assert noop.revision == 1
    assert noop.verdict_state is VerdictState.VALID
    assert noop.history == h1_valid

    # 3. Real edit (UpdateWaterBody) -> invalidates VALID verdict again
    step2 = h1_valid.execute(step1.world, UpdateWaterBody(id="bay", depth=_depth(6.5)), Origin.VOICE)
    assert step2.entry is not None
    assert step2.entry.origin is Origin.VOICE
    assert step2.revision == 2
    assert step2.verdict_state is VerdictState.INVALID
    assert step2.world.get_water_body("bay").depth.value == pytest.approx(6.5)  # type: ignore[union-attr]

    # Mark verdict valid, then undo -> undo changes document so verdict becomes INVALID
    h2_valid = step2.history.mark_verdict_valid()
    undone1 = h2_valid.undo(step2.world)
    assert undone1.world == step1.world
    assert undone1.verdict_state is VerdictState.INVALID
    assert undone1.history.can_redo is True

    # Undo back to initial empty world
    undone2 = undone1.history.undo(undone1.world)
    assert undone2.world == w0
    assert undone2.history.can_undo is False
    with pytest.raises(CommandRejected) as exc:
        undone2.history.undo(undone2.world)
    assert exc.value.reasons[0].code is ReasonCode.NOTHING_TO_UNDO

    # Redo step 1, then branch with a new edit -> redo tail is truncated
    redone1 = undone2.history.redo(undone2.world)
    assert redone1.world == step1.world
    assert redone1.history.can_redo is True

    branched = redone1.history.execute(redone1.world, RemoveWaterBody(id="bay"), Origin.XR)
    assert branched.world == w0
    assert branched.history.can_redo is False
    with pytest.raises(CommandRejected) as exc:
        branched.history.redo(branched.world)
    assert exc.value.reasons[0].code is ReasonCode.NOTHING_TO_REDO


def test_apply_water_project_command_integrates_with_full_project():
    base = _load_example_project(planet="earth")
    wp0 = WaterWorldProject.from_project(base)
    wb = _water_body("dock", x=15.0, y=0.0, length=20.0, width=10.0, depth=3.5, liquid_id="freshwater")

    res = apply_water_project_command(wp0, SetWaterBody(water_body=wb), verdict_state=VerdictState.VALID)
    assert res.changed is True
    assert res.verdict_state is VerdictState.INVALID
    assert water_project_hash(res.project) != water_project_hash(wp0)
    assert res.project.design == wp0.design
    assert res.project.assumptions == wp0.assumptions

    undone = apply_water_project_command(res.project, res.inverse, verdict_state=VerdictState.VALID)
    assert undone.project == wp0
    assert water_project_hash(undone.project) == water_project_hash(wp0)


# ---------------------------------------------------------------------------
# 7. Wire parser, JSON Schema & TypeScript contract exports
# ---------------------------------------------------------------------------


def test_parse_water_command_valid_and_forbidden_payloads():
    wb_json = _water_body("harbor", liquid_id="seawater").model_dump(mode="json")
    parsed = parse_water_command({"type": "set_water_body", "water_body": wb_json})
    assert isinstance(parsed, SetWaterBody)
    assert parsed.water_body.id == "harbor"

    # DeclaredLiquid inside water_body is permitted (density lives inside declared_liquid)
    brine = _declared_liquid(liquid_id="custom_brine")
    declared_wb = _water_body("basin", liquid_id="custom_brine", declared_liquid=brine, allow_override=True)
    parsed_declared = parse_water_command({"type": "set_water_body", "water_body": declared_wb.model_dump(mode="json")})
    assert isinstance(parsed_declared, SetWaterBody)
    assert parsed_declared.water_body.declared_liquid == brine

    # Bare gravity or liquid_density outside declared_liquid -> FORBIDDEN
    bad_grav = {"type": "set_water_body", "water_body": {**wb_json, "gravity": 5.0}}
    with pytest.raises(CommandRejected) as exc:
        parse_water_command(bad_grav)
    assert exc.value.reasons[0].code is ReasonCode.FORBIDDEN

    bad_rho = {"type": "set_water_body", "water_body": {**wb_json, "liquid_density": 850.0}}
    with pytest.raises(CommandRejected) as exc:
        parse_water_command(bad_rho)
    assert exc.value.reasons[0].code is ReasonCode.FORBIDDEN

    # Unknown command type -> INVALID_COMMAND
    with pytest.raises(CommandRejected) as exc:
        parse_water_command({"type": "spawn_ocean", "id": "pacific"})
    assert exc.value.reasons[0].code is ReasonCode.INVALID_COMMAND


def test_export_water_edit_json_schemas_and_ts_types():
    schemas = export_water_edit_json_schemas()
    expected_keys = {
        "WaterBody",
        "WaterWorld",
        "WaterWorldProject",
        "SetWaterBody",
        "UpdateWaterBody",
        "RemoveWaterBody",
        "WaterEditBatch",
        "WaterCommand",
    }
    assert set(schemas.keys()) == expected_keys
    wb_props = schemas["WaterBody"]["properties"]
    assert {"id", "placement", "length", "width", "surface_elevation", "depth", "liquid_id"}.issubset(wb_props.keys())
    assert "water_bodies" in schemas["WaterWorld"]["properties"]

    for symbol in ("interface WaterBody", "interface SetWaterBody", "interface UpdateWaterBody", "interface RemoveWaterBody", "type WaterCommand"):
        assert symbol in WATER_EDIT_TS_TYPES
