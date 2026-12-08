"""Water-body schema, World integration, and undoable edit commands (FL-02b).

This module defines the water-body schema and command-driven editing layer for S2 fluid scenes
(`docs/plan/studio-plan.md` §15.2, issue #289):

1. **Water-body schema (`WaterBody`, `WaterSize`, `WaterDepth`, `SurfaceElevation`)**:
   - Rectangular horizontal footprint (`length` x `width` [m], both `> 0`) centred at
     `placement = Placement(x, y, yaw)` (right-handed, +Z up, `world.py` / `conventions.py`).
   - Vertical column from `bed_elevation = surface_elevation - depth` up to the flat physical
     free surface `surface_elevation` [m], with strictly positive `depth` [m] (`depth > 0`;
     zero and negative depths are rejected).
   - Liquid reference `liquid_id` (ID matching `ID_PATTERN`), optionally paired with a
     user-declared `DeclaredLiquid` (FL-02c `liquid_guard.py`) when placing a non-natural liquid
     or placing water on Mars/Moon (`allow_override=True`).
   - Compatible with `kinetra_engine.fluid.buoyancy.water_column_from_water_body` (exact field
     names: `id`, `liquid_id`, `placement`, `length`, `width`, `surface_elevation`, `depth`).
   - Rejects planet-constant and hardcoded-liquid-density field names (`extra="forbid"` +
     courtesy rejection message).

2. **World schema integration (`WaterWorld`, `WaterWorldProject`)**:
   - Extends `World` with `water_bodies: tuple[WaterBody, ...]` while enforcing:
     * unique water-body IDs,
     * pairwise non-overlapping 3D water columns (exact SAT separation test via `convex.separated`
       for rotated rectangles extruded over `[bed_elevation, surface_elevation]`; touching edges or
       faces are permitted, interpenetration beyond `WATER_OVERLAP_TOLERANCE` is rejected),
     * planetary surface-liquid availability & V5 provenance check via FL-02c
       (`check_planetary_liquid_availability` / `load_body` / `load_liquid` — never hardcoding
       gravity or liquid density literals).
   - `WaterWorldProject` integrates `WaterWorld` with a `Project` (`design`, `world`,
     `assumptions`) plus full JSON roundtrip (`to_project` / `from_project` / `model_validate`)
     and canonical SHA-256 hashing (`water_world_hash`) so any water-body change alters the
     document hash and invalidates prior verdicts (`VerdictState.INVALID`, `client-adapter.md` D5).

3. **Undoable edit commands (`SetWaterBody`, `UpdateWaterBody`, `RemoveWaterBody`,
   `WaterEditBatch`)**:
   - Frozen Pydantic models with required literal `type` discriminator (`set_water_body`,
     `update_water_body`, `remove_water_body`, `water_batch`) and `extra="forbid"`.
   - `apply_water_command(state, command)` never mutates its input; returns
     `WaterApplyResult(world, inverse, changed, verdict_state)` where applying `inverse`
     restores an equal `WaterWorld` (preserving list order) and applying the inverse's inverse
     re-applies the edit.
   - `WaterEditHistory` provides linear undo/redo with `Origin` tracking, no-op filtering
     (`changed=False` leaves no history entry and preserves `VerdictState.VALID`), and automatic
     verdict invalidation (`VerdictState.VALID` -> `VerdictState.INVALID`) whenever a water-body
     edit (or undo/redo) changes the world.
   - `export_water_edit_json_schemas()` produces JSON Schema dictionaries for `WaterBody`,
     `WaterWorld`, and every water edit command, alongside `WATER_EDIT_TS_TYPES` matching the
     schema contracts.

Out of scope (FL-02b): wave physics, ocean currents, temperature/salinity gradients, seabed terrain.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Iterable, Mapping
from pathlib import Path
from typing import Annotated, Any, Literal, Union

from pydantic import BaseModel, ConfigDict, Field, TypeAdapter, ValidationError, model_validator

from . import convex as cx
from .assumption import AssumptionTable
from .bodies import check_world_references, load_bodies
from .canonical import HASH_PREFIX, canonical_json
from .commands import CommandRejected, Reason, ReasonCode
from .conventions import ID_PATTERN, Unit
from .designspec import DesignSpec
from .history import Origin
from .liquid_guard import (
    DeclaredLiquid,
    LiquidAvailabilityDecision,
    ResolvedSurfaceLiquid,
    check_planetary_liquid_availability,
)
from .liquids import LIQUID_IDS, load_liquid
from .project import Project
from .protocol import VerdictState
from .provenance import Number, Provenance, Quantity
from .refs import Ref, RefError, RefKind
from .world import PLANET_CONSTANT_NAMES, Placement, TerrainProp, World

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Index = Annotated[int, Field(strict=True, ge=0)]
_Positive = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]

WATER_OVERLAP_TOLERANCE: float = 1e-6
"""Metres. Numerical tolerance for water-body overlap detection: touching faces/edges are allowed,
interpenetration deeper than this tolerance is rejected."""

WATER_FORBIDDEN_CONSTANT_NAMES: frozenset[str] = PLANET_CONSTANT_NAMES | frozenset(
    {
        "density",
        "liquid_density",
        "water_density",
        "dynamic_viscosity",
        "viscosity",
    }
)
"""Field names that must never be attached directly onto a `WaterBody` or `WaterWorld`: planet
constants live in `data/bodies/*.json`, reference liquid properties live in `data/liquids/*.json`,
and user-declared liquids carry explicit `DeclaredLiquid` provenance (FL-02c)."""


# ---------------------------------------------------------------------------
# Water-body quantity types and schema (FL-02b)
# ---------------------------------------------------------------------------


class WaterSize(Quantity):
    """A water-body horizontal extent (`length` or `width`) in metres, strictly > 0."""

    value: _Positive
    unit: Literal[Unit.M]


class WaterDepth(Quantity):
    """Water-body vertical depth below `surface_elevation` in metres, strictly > 0.

    Zero and negative depths are rejected.
    """

    value: _Positive
    unit: Literal[Unit.M]


class SurfaceElevation(Quantity):
    """Elevation of the flat physical water surface in world +Z [m]. May be positive, zero, or negative."""

    value: Number
    unit: Literal[Unit.M]


class WaterBody(BaseModel):
    """A rectangular water region on a planet's flat ground (FL-02b).

    Frame (`conventions.py`, `world.py`): right-handed, +Z up, ground plane at z = 0.
    The footprint is a `length` (local X) x `width` (local Y) rectangle centred at
    `(placement.x, placement.y)` [m], rotated by `placement.yaw` [rad] counter-clockwise about +Z.
    Vertically the water column spans `[bed_elevation, surface_elevation]` where
    `bed_elevation = surface_elevation - depth` (`depth > 0`).

    `liquid_id` references a liquid from `data/liquids/*.json` (e.g. `freshwater`, `seawater`) or
    a user-declared liquid (`declared_liquid`, FL-02c) when `allow_override=True`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: _Id
    placement: Placement
    length: WaterSize
    width: WaterSize
    surface_elevation: SurfaceElevation
    depth: WaterDepth
    liquid_id: _Id
    declared_liquid: DeclaredLiquid | None = None
    allow_override: bool = False

    @model_validator(mode="before")
    @classmethod
    def _reject_bare_constants(cls, data: Any) -> Any:
        if isinstance(data, Mapping):
            sent = sorted(WATER_FORBIDDEN_CONSTANT_NAMES.intersection(data))
            if sent:
                raise ValueError(
                    f"physical constants do not belong directly on WaterBody (got {', '.join(sent)}): "
                    "reference a liquid by liquid_id (data/liquids) or attach a validated DeclaredLiquid"
                )
        return data

    @model_validator(mode="after")
    def _check_declared_liquid_consistency(self) -> WaterBody:
        if self.declared_liquid is not None and self.declared_liquid.id != self.liquid_id:
            raise ValueError(
                f"water body {self.id!r}: declared_liquid.id {self.declared_liquid.id!r} "
                f"must equal liquid_id {self.liquid_id!r}"
            )
        if self.declared_liquid is not None and not self.allow_override:
            raise ValueError(
                f"water body {self.id!r}: declared_liquid requires allow_override=True "
                "(explicit user-declared liquid override per FL-02c)"
            )
        return self

    @property
    def bed_elevation(self) -> float:
        """World Z [m] of the bottom of the water column (`surface_elevation - depth`)."""
        return self.surface_elevation.value - self.depth.value

    def to_convex_body(self) -> cx.Body:
        """Represent this water column as an oriented 3D box (`convex.Body`) for exact SAT overlap checks."""
        c = math.cos(self.placement.yaw)
        s = math.sin(self.placement.yaw)
        axes: tuple[cx.Vec, cx.Vec, cx.Vec] = (
            (c, s, 0.0),
            (-s, c, 0.0),
            (0.0, 0.0, 1.0),
        )
        z_mid = self.surface_elevation.value - 0.5 * self.depth.value
        return cx.Body(
            kind="box",
            center=(self.placement.x, self.placement.y, z_mid),
            axes=axes,
            half=(0.5 * self.length.value, 0.5 * self.width.value, 0.5 * self.depth.value),
        )


def water_bodies_overlap(
    a: WaterBody,
    b: WaterBody,
    *,
    tolerance: float = WATER_OVERLAP_TOLERANCE,
) -> bool:
    """Return True iff water columns `a` and `b` interpenetrate by more than `tolerance` [m].

    Uses the exact separating-axis test on their oriented 3D boxes (`convex.separated`).
    Touching side walls, shared boundaries, or vertically stacked non-overlapping strata return False.
    """
    return not cx.separated(a.to_convex_body(), b.to_convex_body(), tolerance)


def find_overlapping_water_bodies(
    water_bodies: Iterable[WaterBody],
    *,
    tolerance: float = WATER_OVERLAP_TOLERANCE,
) -> tuple[tuple[str, str], ...]:
    """Return every `(id_a, id_b)` pair of overlapping water bodies in input order."""
    items = tuple(water_bodies)
    boxes = [(wb.id, wb.to_convex_body()) for wb in items]
    overlaps: list[tuple[str, str]] = []
    for i, (id_a, body_a) in enumerate(boxes):
        for id_b, body_b in boxes[i + 1 :]:
            if not cx.separated(body_a, body_b, tolerance):
                overlaps.append((id_a, id_b))
    return tuple(overlaps)


# ---------------------------------------------------------------------------
# World integration (`WaterWorld`, `WaterWorldProject`)
# ---------------------------------------------------------------------------


class WaterWorld(World):
    """`World` extended with `water_bodies` (FL-02b).

    Inherits `planet`, `terrain_props`, planet-constant rejection, and unique terrain-prop ID checks
    from `kinetra_core.world.World`. Adds:
    - unique water-body IDs,
    - pairwise non-overlapping water columns (`water_bodies_overlap` / `convex.separated`).
    """

    water_bodies: tuple[WaterBody, ...] = ()

    @model_validator(mode="after")
    def _unique_and_non_overlapping_water_bodies(self) -> WaterWorld:
        seen: set[str] = set()
        for wb in self.water_bodies:
            if wb.id in seen:
                raise ValueError(f"duplicate water body id {wb.id!r}")
            seen.add(wb.id)
        overlaps = find_overlapping_water_bodies(self.water_bodies)
        if overlaps:
            a_id, b_id = overlaps[0]
            raise ValueError(
                f"water bodies {a_id!r} and {b_id!r} overlap: water columns must not interpenetrate "
                f"by more than {WATER_OVERLAP_TOLERANCE:g} m"
            )
        return self

    def get_water_body(self, water_id: str) -> WaterBody | None:
        """Return the `WaterBody` with `water_id`, or `None` if absent."""
        for wb in self.water_bodies:
            if wb.id == water_id:
                return wb
        return None

    def to_base_world(self) -> World:
        """Project down to base `kinetra_core.world.World` (`planet` + `terrain_props`)."""
        return World(planet=self.planet, terrain_props=self.terrain_props)

    @classmethod
    def from_world(
        cls,
        world: World,
        *,
        water_bodies: tuple[WaterBody, ...] = (),
    ) -> WaterWorld:
        """Promote a base `World` (or existing `WaterWorld`) with optional `water_bodies`."""
        existing = world.water_bodies if isinstance(world, WaterWorld) else ()
        return cls(
            planet=world.planet,
            terrain_props=world.terrain_props,
            water_bodies=water_bodies if water_bodies else existing,
        )


def check_water_world_references(
    world: WaterWorld,
    *,
    planets: Iterable[str] | None = None,
    materials: Iterable[str] = (),
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> tuple[LiquidAvailabilityDecision, ...]:
    """Validate planet, terrain-prop material, and planetary surface-liquid references of `WaterWorld`.

    Checks:
    1. `world.planet` exists in `data/bodies` and terrain-prop materials exist in `materials`.
    2. Each `WaterBody` satisfies planetary surface-liquid availability (`check_planetary_liquid_availability`
       from FL-02c):
       - Earth naturally permits `freshwater` and `seawater` (`Badge.CITE` from `data/liquids/*.json`).
       - Mars, Moon, or custom liquids require `allow_override=True` and a valid `DeclaredLiquid`
         (`Badge.DECLARED`), emitting the FL-02c warning and disclosure.

    Raises `ValueError` listing all reference/availability errors, or returns the per-water-body
    `LiquidAvailabilityDecision` tuple on success.
    """
    known_planets = tuple(planets) if planets is not None else tuple(load_bodies(directory=bodies_dir).keys())
    problems: list[str] = []
    try:
        check_world_references(world.to_base_world(), planets=known_planets, materials=materials)
    except ValueError as exc:
        problems.append(str(exc))

    decisions: list[LiquidAvailabilityDecision] = []
    if world.planet in known_planets:
        for wb in world.water_bodies:
            decision = check_planetary_liquid_availability(
                world.planet,
                wb.liquid_id,
                allow_override=wb.allow_override,
                declared_liquid=wb.declared_liquid,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
            if not decision.allowed:
                problems.append(f"water body {wb.id!r}: {decision.rejection_reason}")
            else:
                decisions.append(decision)
    if problems:
        raise ValueError("; ".join(problems))
    return tuple(decisions)


def resolve_water_body_liquid(
    planet_id: str,
    water_body: WaterBody,
    *,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> ResolvedSurfaceLiquid:
    """Resolve physical liquid properties (density, dynamic viscosity, provenance, disclosures)
    for `water_body` on `planet_id` via FL-02c `check_planetary_liquid_availability`."""
    decision = check_planetary_liquid_availability(
        planet_id,
        water_body.liquid_id,
        allow_override=water_body.allow_override,
        declared_liquid=water_body.declared_liquid,
        bodies_dir=bodies_dir,
        liquids_dir=liquids_dir,
    )
    if not decision.allowed or decision.resolved is None:
        raise ValueError(f"water body {water_body.id!r}: {decision.rejection_reason}")
    return decision.resolved


class WaterWorldProject(BaseModel):
    """A `Project` container whose `world` is a `WaterWorld` carrying `water_bodies` (FL-02b).

    Validates all base `Project` cross-references (`design`, `world.terrain_props`, `assumptions`)
    as well as `WaterWorld` water-body uniqueness and non-overlap invariants.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    design: DesignSpec = DesignSpec()
    world: WaterWorld
    assumptions: AssumptionTable = AssumptionTable()

    @model_validator(mode="after")
    def _validate_base_project_invariants(self) -> WaterWorldProject:
        # Delegate cross-reference checks (terrain prop materials, assumption bindings) to `Project`.
        Project(
            design=self.design,
            world=self.world.to_base_world(),
            assumptions=self.assumptions,
        )
        return self

    def to_base_project(self) -> Project:
        """Convert to a base `kinetra_core.project.Project` (dropping `water_bodies`)."""
        return Project(
            design=self.design,
            world=self.world.to_base_world(),
            assumptions=self.assumptions,
        )

    @classmethod
    def from_project(
        cls,
        project: Project,
        *,
        water_bodies: tuple[WaterBody, ...] = (),
    ) -> WaterWorldProject:
        """Lift a `Project` into a `WaterWorldProject` with optional initial `water_bodies`."""
        return cls(
            design=project.design,
            world=WaterWorld.from_world(project.world, water_bodies=water_bodies),
            assumptions=project.assumptions,
        )


def _canonical_water_world_payload(world: WaterWorld) -> dict[str, Any]:
    """Build a canonical JSON-ready dict of `WaterWorld` with `water_bodies` sorted by `id`."""
    base_json = json.loads(canonical_json(world.to_base_world()))
    if world.water_bodies:
        ordered = sorted(world.water_bodies, key=lambda wb: wb.id)
        base_json["water_bodies"] = [wb.model_dump(mode="json") for wb in ordered]
    return base_json


def water_world_hash(world: WaterWorld) -> str:
    """Deterministic SHA-256 content hash of a `WaterWorld` (independent of `water_bodies` list order).

    Changing any water body (placement, dimensions, surface elevation, depth, liquid reference, or
    declared liquid) produces a different hash, enabling deterministic verdict invalidation.
    """
    payload = _canonical_water_world_payload(world)
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return HASH_PREFIX + hashlib.sha256(encoded).hexdigest()


def water_project_hash(project: WaterWorldProject) -> str:
    """Deterministic SHA-256 content hash of a `WaterWorldProject` (design + water world + assumptions)."""
    base_payload = json.loads(canonical_json(project.to_base_project()))
    if project.world.water_bodies:
        ordered = sorted(project.world.water_bodies, key=lambda wb: wb.id)
        base_payload["world"]["water_bodies"] = [wb.model_dump(mode="json") for wb in ordered]
    encoded = json.dumps(base_payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return HASH_PREFIX + hashlib.sha256(encoded).hexdigest()


# ---------------------------------------------------------------------------
# Water-body edit commands (FL-02b)
# ---------------------------------------------------------------------------


class _WaterCmd(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class SetWaterBody(_WaterCmd):
    """Add a new water body or replace an existing water body with the same `id`.

    - When `water_body.id` is not yet in `world.water_bodies`, inserts it at `index` (or at the
      end when `index is None`). Its undo inverse is `RemoveWaterBody(id=water_body.id)`.
    - When `water_body.id` already exists in `world.water_bodies`, replaces it in place (when
      `index is None`; providing `index` for an existing id is rejected as `invalid_command`,
      matching `SetParameter` semantics in `commands.py`). Its undo inverse is
      `SetWaterBody(water_body=<previous>)`.
    """

    type: Literal["set_water_body"] = "set_water_body"
    water_body: WaterBody
    index: _Index | None = None


class UpdateWaterBody(_WaterCmd):
    """Partially update fields of an existing water body identified by `id`, in place.

    At least one field to change must be provided (or an explicit `clear_declared_liquid=True`).
    Preserves the water body's position in `world.water_bodies`. Its undo inverse is a
    `SetWaterBody` (or `UpdateWaterBody`) restoring the exact prior state.
    """

    type: Literal["update_water_body"] = "update_water_body"
    id: _Id
    placement: Placement | None = None
    length: WaterSize | None = None
    width: WaterSize | None = None
    surface_elevation: SurfaceElevation | None = None
    depth: WaterDepth | None = None
    liquid_id: _Id | None = None
    declared_liquid: DeclaredLiquid | None = None
    allow_override: bool | None = None
    clear_declared_liquid: bool = False

    @model_validator(mode="after")
    def _check_non_empty_patch(self) -> UpdateWaterBody:
        if self.clear_declared_liquid and self.declared_liquid is not None:
            raise ValueError("cannot set both declared_liquid and clear_declared_liquid=True")
        has_change = any(
            v is not None
            for v in (
                self.placement,
                self.length,
                self.width,
                self.surface_elevation,
                self.depth,
                self.liquid_id,
                self.declared_liquid,
                self.allow_override,
            )
        ) or self.clear_declared_liquid
        if not has_change:
            raise ValueError("update_water_body requires at least one field to update")
        return self


class RemoveWaterBody(_WaterCmd):
    """Remove the water body with `id` from `world.water_bodies`.

    Its undo inverse is `SetWaterBody(water_body=<removed>, index=<original_index>)`.
    """

    type: Literal["remove_water_body"] = "remove_water_body"
    id: _Id


_WaterEditUnion = Union[SetWaterBody, UpdateWaterBody, RemoveWaterBody]
WaterEditCommand = Annotated[_WaterEditUnion, Field(discriminator="type")]
"""One atomic water-body edit command."""


class WaterEditBatch(_WaterCmd):
    """A sequence of water-body edits applied all-or-nothing in order.

    Every intermediate state must be a valid `WaterWorld` (no overlapping water bodies,
    no duplicate IDs, valid liquid availability when checked). Its inverse is a batch of the
    inverses in reverse order.
    """

    type: Literal["water_batch"] = "water_batch"
    commands: tuple[WaterEditCommand, ...] = Field(min_length=1)


WaterCommand = Annotated[Union[_WaterEditUnion, WaterEditBatch], Field(discriminator="type")]
"""Any water-body command: a single edit or a `WaterEditBatch`."""

_WATER_COMMAND_ADAPTER: TypeAdapter[WaterCommand] = TypeAdapter(WaterCommand)


class WaterApplyResult(BaseModel):
    """Result of applying a `WaterCommand` to a `WaterWorld`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    world: WaterWorld
    inverse: WaterCommand
    changed: bool
    verdict_state: VerdictState
    liquid_decisions: tuple[LiquidAvailabilityDecision, ...] = ()


class WaterProjectApplyResult(BaseModel):
    """Result of applying a `WaterCommand` to a `WaterWorldProject`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    project: WaterWorldProject
    inverse: WaterCommand
    changed: bool
    verdict_state: VerdictState
    liquid_decisions: tuple[LiquidAvailabilityDecision, ...] = ()


# ---------------------------------------------------------------------------
# Command parsing & applier
# ---------------------------------------------------------------------------


def _water_ref(water_id: str) -> Ref:
    # Base `RefKind` does not include `WATER_BODY` yet (kept untouched to avoid sibling merge conflicts);
    # use `RefKind.PROP` with `water_body:<id>` namespace when a typed Ref is required on `Reason`.
    return Ref(kind=RefKind.PROP, id=f"water_body:{water_id}")


def _reject(code: ReasonCode, message: str, *refs: Ref) -> CommandRejected:
    return CommandRejected((Reason(code=code, message=message, ids=refs),))


def _contains_forbidden_keys(data: Any, where: str = "") -> list[str]:
    found: list[str] = []
    if isinstance(data, Mapping):
        # Allow `density` and `dynamic_viscosity` strictly inside `declared_liquid` (FL-02c V5 schema).
        inside_declared = where.endswith(".declared_liquid") or where == "declared_liquid"
        for key, value in data.items():
            key_str = str(key)
            path = f"{where}.{key_str}" if where else key_str
            if key_str in PLANET_CONSTANT_NAMES:
                found.append(path)
            elif not inside_declared and key_str in WATER_FORBIDDEN_CONSTANT_NAMES:
                found.append(path)
            found.extend(_contains_forbidden_keys(value, path))
    elif isinstance(data, (list, tuple)):
        for idx, item in enumerate(data):
            found.extend(_contains_forbidden_keys(item, f"{where}[{idx}]"))
    return found


def parse_water_command(data: Any) -> WaterCommand:
    """Parse raw JSON `data` into a typed `WaterCommand`, raising `CommandRejected` on error.

    Rejects payloads carrying planet constants or bare density/viscosity fields outside
    `declared_liquid` with `ReasonCode.FORBIDDEN`, and all other schema violations with
    `ReasonCode.INVALID_COMMAND`.
    """
    forbidden = _contains_forbidden_keys(data)
    if forbidden:
        raise CommandRejected(
            tuple(
                Reason(
                    code=ReasonCode.FORBIDDEN,
                    message=(
                        f"{path}: water commands cannot carry planet constants or bare liquid constants; "
                        "reference a liquid by liquid_id (data/liquids) or attach a validated DeclaredLiquid"
                    ),
                )
                for path in forbidden
            )
        )
    try:
        return _WATER_COMMAND_ADAPTER.validate_python(data)
    except ValidationError as exc:
        reasons = []
        for err in exc.errors():
            cause = err.get("ctx", {}).get("error")
            where = ".".join(str(part) for part in err["loc"])
            text = err["msg"].removeprefix("Value error, ")
            reasons.append(
                Reason(
                    code=ReasonCode.INVALID_COMMAND,
                    message=f"not a valid water command: {where + ': ' if where else ''}{text}",
                    ids=cause.refs if isinstance(cause, RefError) else (),
                )
            )
        raise CommandRejected(tuple(reasons)) from exc


def _rebuild_water_world(
    world: WaterWorld,
    new_water_bodies: tuple[WaterBody, ...],
    refs: tuple[Ref, ...],
    *,
    check_references: bool,
    materials: Iterable[str],
    bodies_dir: Path | None,
    liquids_dir: Path | None,
) -> tuple[WaterWorld, tuple[LiquidAvailabilityDecision, ...]]:
    """Validate `WaterWorld` invariants (uniqueness, overlap) and optional planet/liquid availability."""
    # Check overlap first so the rejection carries `ReasonCode.OVERLAP` and exact water-body refs.
    overlaps = find_overlapping_water_bodies(new_water_bodies)
    if overlaps:
        reasons = tuple(
            Reason(
                code=ReasonCode.OVERLAP,
                message=(
                    f"water bodies {a_id!r} and {b_id!r} overlap: water columns must not interpenetrate "
                    f"by more than {WATER_OVERLAP_TOLERANCE:g} m"
                ),
                ids=(_water_ref(a_id), _water_ref(b_id)),
            )
            for a_id, b_id in overlaps
        )
        raise CommandRejected(reasons)

    try:
        rebuilt = WaterWorld(
            planet=world.planet,
            terrain_props=world.terrain_props,
            water_bodies=new_water_bodies,
        )
    except ValidationError as exc:
        reasons = tuple(
            Reason(
                code=ReasonCode.INVALID_PROJECT,
                message=f"the result would not be a valid world: {err['msg'].removeprefix('Value error, ')}",
                ids=refs,
            )
            for err in exc.errors()
        )
        raise CommandRejected(reasons) from exc

    decisions: tuple[LiquidAvailabilityDecision, ...] = ()
    if check_references:
        try:
            decisions = check_water_world_references(
                rebuilt,
                materials=materials,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
        except ValueError as exc:
            msg = str(exc)
            code = ReasonCode.UNKNOWN_ID if "unknown planet" in msg or "unknown material" in msg else ReasonCode.FORBIDDEN
            raise _reject(code, msg, *refs) from exc
    return rebuilt, decisions


def _apply_single_water_edit(
    world: WaterWorld,
    command: WaterEditCommand,
    *,
    check_references: bool,
    materials: Iterable[str],
    bodies_dir: Path | None,
    liquids_dir: Path | None,
) -> tuple[WaterWorld, tuple[WaterEditCommand, ...], tuple[LiquidAvailabilityDecision, ...]]:
    items = list(world.water_bodies)
    id_to_index = {wb.id: idx for idx, wb in enumerate(items)}

    match command:
        case SetWaterBody():
            wb = command.water_body
            ref = _water_ref(wb.id)
            if wb.id in id_to_index:
                if command.index is not None:
                    raise _reject(
                        ReasonCode.INVALID_COMMAND,
                        f"water body {wb.id!r} already exists: index is only valid when inserting a new water body",
                        ref,
                    )
                at = id_to_index[wb.id]
                previous = items[at]
                items[at] = wb
                rebuilt, decisions = _rebuild_water_world(
                    world,
                    tuple(items),
                    (ref,),
                    check_references=check_references,
                    materials=materials,
                    bodies_dir=bodies_dir,
                    liquids_dir=liquids_dir,
                )
                return rebuilt, (SetWaterBody(water_body=previous),), decisions

            at = len(items) if command.index is None else command.index
            if at > len(items):
                raise _reject(
                    ReasonCode.INDEX_OUT_OF_RANGE,
                    f"index {at} is past the end of water_bodies (length {len(items)})",
                    ref,
                )
            items.insert(at, wb)
            rebuilt, decisions = _rebuild_water_world(
                world,
                tuple(items),
                (ref,),
                check_references=check_references,
                materials=materials,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
            return rebuilt, (RemoveWaterBody(id=wb.id),), decisions

        case UpdateWaterBody():
            ref = _water_ref(command.id)
            if command.id not in id_to_index:
                raise _reject(ReasonCode.UNKNOWN_ID, f"no water body {command.id!r}", ref)
            at = id_to_index[command.id]
            previous = items[at]
            updates: dict[str, Any] = {}
            if command.placement is not None:
                updates["placement"] = command.placement
            if command.length is not None:
                updates["length"] = command.length
            if command.width is not None:
                updates["width"] = command.width
            if command.surface_elevation is not None:
                updates["surface_elevation"] = command.surface_elevation
            if command.depth is not None:
                updates["depth"] = command.depth
            if command.liquid_id is not None:
                updates["liquid_id"] = command.liquid_id
            if command.clear_declared_liquid:
                updates["declared_liquid"] = None
            elif command.declared_liquid is not None:
                updates["declared_liquid"] = command.declared_liquid
            if command.allow_override is not None:
                updates["allow_override"] = command.allow_override

            merged_data = previous.model_dump(mode="python")
            merged_data.update(updates)
            try:
                updated = WaterBody.model_validate(merged_data)
            except ValidationError as exc:
                reasons = tuple(
                    Reason(
                        code=ReasonCode.INVALID_PROJECT,
                        message=f"water body {command.id!r}: {err['msg'].removeprefix('Value error, ')}",
                        ids=(ref,),
                    )
                    for err in exc.errors()
                )
                raise CommandRejected(reasons) from exc

            items[at] = updated
            rebuilt, decisions = _rebuild_water_world(
                world,
                tuple(items),
                (ref,),
                check_references=check_references,
                materials=materials,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
            return rebuilt, (SetWaterBody(water_body=previous),), decisions

        case RemoveWaterBody():
            ref = _water_ref(command.id)
            if command.id not in id_to_index:
                raise _reject(ReasonCode.UNKNOWN_ID, f"no water body {command.id!r}", ref)
            at = id_to_index[command.id]
            removed = items.pop(at)
            rebuilt, decisions = _rebuild_water_world(
                world,
                tuple(items),
                (ref,),
                check_references=check_references,
                materials=materials,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
            return rebuilt, (SetWaterBody(water_body=removed, index=at),), decisions

    raise AssertionError(f"unhandled water command {type(command).__name__}")  # pragma: no cover


def _pack_water_edits(edits: tuple[WaterEditCommand, ...]) -> WaterCommand:
    return edits[0] if len(edits) == 1 else WaterEditBatch(commands=edits)


def _next_verdict_state(current: VerdictState, *, changed: bool) -> VerdictState:
    """Apply `client-adapter.md` D5 verdict invalidation rule:
    - Any actual document change invalidates a `VALID` verdict -> `INVALID`.
    - `NONE` stays `NONE` (no prior verdict existed to invalidate), `INVALID` stays `INVALID`.
    - A no-op edit (`changed=False`) leaves `current` untouched.
    """
    if changed and current is VerdictState.VALID:
        return VerdictState.INVALID
    return current


def apply_water_command(
    world: WaterWorld,
    command: WaterCommand,
    *,
    verdict_state: VerdictState = VerdictState.NONE,
    check_references: bool = True,
    materials: Iterable[str] = (),
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> WaterApplyResult:
    """Apply `command` to `world` without mutating `world`.

    Returns `WaterApplyResult(world, inverse, changed, verdict_state, liquid_decisions)`.
    Raises `CommandRejected` when the edit is invalid, introduces overlapping water bodies,
    uses a non-natural surface liquid without FL-02c override, or references an unknown id.
    """
    if not isinstance(command, WaterEditBatch):
        new_world, inverse, decisions = _apply_single_water_edit(
            world,
            command,
            check_references=check_references,
            materials=materials,
            bodies_dir=bodies_dir,
            liquids_dir=liquids_dir,
        )
        changed = new_world != world
        return WaterApplyResult(
            world=new_world,
            inverse=_pack_water_edits(inverse),
            changed=changed,
            verdict_state=_next_verdict_state(verdict_state, changed=changed),
            liquid_decisions=decisions,
        )

    current = world
    inverse_steps: tuple[WaterEditCommand, ...] = ()
    last_decisions: tuple[LiquidAvailabilityDecision, ...] = ()
    for idx, step in enumerate(command.commands):
        try:
            current, undo, last_decisions = _apply_single_water_edit(
                current,
                step,
                check_references=check_references,
                materials=materials,
                bodies_dir=bodies_dir,
                liquids_dir=liquids_dir,
            )
        except CommandRejected as exc:
            raise CommandRejected(
                tuple(
                    Reason(
                        code=r.code,
                        message=f"commands[{idx}] ({step.type}): {r.message}",
                        ids=r.ids,
                    )
                    for r in exc.reasons
                )
            ) from exc
        inverse_steps = undo + inverse_steps

    changed = current != world
    return WaterApplyResult(
        world=current,
        inverse=_pack_water_edits(inverse_steps),
        changed=changed,
        verdict_state=_next_verdict_state(verdict_state, changed=changed),
        liquid_decisions=last_decisions,
    )


def apply_water_project_command(
    project: WaterWorldProject,
    command: WaterCommand,
    *,
    verdict_state: VerdictState = VerdictState.NONE,
    check_references: bool = True,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> WaterProjectApplyResult:
    """Apply `command` to `project.world` and return a validated `WaterWorldProject` + inverse."""
    material_ids = tuple(m.id for m in project.design.materials)
    res = apply_water_command(
        project.world,
        command,
        verdict_state=verdict_state,
        check_references=check_references,
        materials=material_ids,
        bodies_dir=bodies_dir,
        liquids_dir=liquids_dir,
    )
    updated_project = WaterWorldProject(
        design=project.design,
        world=res.world,
        assumptions=project.assumptions,
    )
    return WaterProjectApplyResult(
        project=updated_project,
        inverse=res.inverse,
        changed=res.changed,
        verdict_state=res.verdict_state,
        liquid_decisions=res.liquid_decisions,
    )


# ---------------------------------------------------------------------------
# Undo / Redo history with verdict invalidation (C-02b / D5 pattern)
# ---------------------------------------------------------------------------


class WaterHistoryEntry(BaseModel):
    """One linear undo/redo step for a water-body edit command."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    origin: Origin
    command: WaterCommand
    inverse: WaterCommand


class WaterEditResult(BaseModel):
    """Return value of `WaterEditHistory.execute`, `.undo`, and `.redo`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    world: WaterWorld
    history: WaterEditHistory
    entry: WaterHistoryEntry | None
    verdict_state: VerdictState
    revision: int = Field(strict=True, ge=0)


class WaterEditHistory(BaseModel):
    """Immutable linear undo/redo history for `WaterWorld` edits with verdict invalidation.

    Mirrors `kinetra_core.history.History` (C-02b) and `client-adapter.md` D2/D5:
    - Each changing command increments `revision`, appends one `WaterHistoryEntry`, drops any
      redo tail, and invalidates a `VALID` verdict (`VerdictState.INVALID`).
    - A no-op command (`new_world == world`) leaves `revision`, `history`, and `verdict_state`
      unchanged and returns `entry=None`.
    - `undo` and `redo` apply the stored inverse / forward command, increment `revision`, and
      invalidate a `VALID` verdict when the world changes.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    entries: tuple[WaterHistoryEntry, ...] = ()
    cursor: int = Field(default=0, strict=True, ge=0)
    revision: int = Field(default=0, strict=True, ge=0)
    verdict_state: VerdictState = VerdictState.NONE

    @model_validator(mode="after")
    def _cursor_in_bounds(self) -> WaterEditHistory:
        if self.cursor > len(self.entries):
            raise ValueError(f"cursor {self.cursor} is past the last of {len(self.entries)} entries")
        return self

    @property
    def can_undo(self) -> bool:
        return self.cursor > 0

    @property
    def can_redo(self) -> bool:
        return self.cursor < len(self.entries)

    def mark_verdict_valid(self) -> WaterEditHistory:
        """Record that a fresh Monte Carlo verdict has been computed for the current revision."""
        return self.model_copy(update={"verdict_state": VerdictState.VALID})

    def execute(
        self,
        world: WaterWorld,
        command: WaterCommand,
        origin: Origin,
        *,
        check_references: bool = True,
        materials: Iterable[str] = (),
        bodies_dir: Path | None = None,
        liquids_dir: Path | None = None,
    ) -> WaterEditResult:
        """Apply `command` from `origin`. No-op commands leave history, revision, and verdict intact."""
        applied = apply_water_command(
            world,
            command,
            verdict_state=self.verdict_state,
            check_references=check_references,
            materials=materials,
            bodies_dir=bodies_dir,
            liquids_dir=liquids_dir,
        )
        if not applied.changed:
            return WaterEditResult(
                world=world,
                history=self,
                entry=None,
                verdict_state=self.verdict_state,
                revision=self.revision,
            )
        entry = WaterHistoryEntry(origin=origin, command=command, inverse=applied.inverse)
        next_revision = self.revision + 1
        next_history = WaterEditHistory(
            entries=self.entries[: self.cursor] + (entry,),
            cursor=self.cursor + 1,
            revision=next_revision,
            verdict_state=applied.verdict_state,
        )
        return WaterEditResult(
            world=applied.world,
            history=next_history,
            entry=entry,
            verdict_state=applied.verdict_state,
            revision=next_revision,
        )

    def undo(
        self,
        world: WaterWorld,
        *,
        check_references: bool = False,
        materials: Iterable[str] = (),
        bodies_dir: Path | None = None,
        liquids_dir: Path | None = None,
    ) -> WaterEditResult:
        """Undo the last applied entry as one atomic step."""
        if not self.can_undo:
            raise _reject(ReasonCode.NOTHING_TO_UNDO, "There is nothing to undo.")
        entry = self.entries[self.cursor - 1]
        undone = apply_water_command(
            world,
            entry.inverse,
            verdict_state=self.verdict_state,
            check_references=check_references,
            materials=materials,
            bodies_dir=bodies_dir,
            liquids_dir=liquids_dir,
        )
        next_revision = self.revision + 1
        next_history = WaterEditHistory(
            entries=self.entries,
            cursor=self.cursor - 1,
            revision=next_revision,
            verdict_state=undone.verdict_state,
        )
        return WaterEditResult(
            world=undone.world,
            history=next_history,
            entry=entry,
            verdict_state=undone.verdict_state,
            revision=next_revision,
        )

    def redo(
        self,
        world: WaterWorld,
        *,
        check_references: bool = False,
        materials: Iterable[str] = (),
        bodies_dir: Path | None = None,
        liquids_dir: Path | None = None,
    ) -> WaterEditResult:
        """Redo the last undone entry as one atomic step."""
        if not self.can_redo:
            raise _reject(ReasonCode.NOTHING_TO_REDO, "There is nothing to redo.")
        entry = self.entries[self.cursor]
        redone = apply_water_command(
            world,
            entry.command,
            verdict_state=self.verdict_state,
            check_references=check_references,
            materials=materials,
            bodies_dir=bodies_dir,
            liquids_dir=liquids_dir,
        )
        next_revision = self.revision + 1
        next_history = WaterEditHistory(
            entries=self.entries,
            cursor=self.cursor + 1,
            revision=next_revision,
            verdict_state=redone.verdict_state,
        )
        return WaterEditResult(
            world=redone.world,
            history=next_history,
            entry=entry,
            verdict_state=redone.verdict_state,
            revision=next_revision,
        )


# ---------------------------------------------------------------------------
# JSON Schema export helper & matching TypeScript contract definitions
# ---------------------------------------------------------------------------


def export_water_edit_json_schemas() -> dict[str, dict[str, Any]]:
    """Return JSON Schema dictionaries for the FL-02b water-body models and edit commands."""
    return {
        "WaterBody": WaterBody.model_json_schema(),
        "WaterWorld": WaterWorld.model_json_schema(),
        "WaterWorldProject": WaterWorldProject.model_json_schema(),
        "SetWaterBody": SetWaterBody.model_json_schema(),
        "UpdateWaterBody": UpdateWaterBody.model_json_schema(),
        "RemoveWaterBody": RemoveWaterBody.model_json_schema(),
        "WaterEditBatch": WaterEditBatch.model_json_schema(),
        "WaterCommand": _WATER_COMMAND_ADAPTER.json_schema(),
    }


WATER_EDIT_TS_TYPES: str = """\
export interface WaterSize {
  value: number;
  unit: "m";
  badge: "sim" | "cite" | "default" | "declared" | "estimate";
  source: {
    ref: string;
    locator?: string | null;
    url?: string | null;
    license?: string | null;
    declared_by?: string | null;
    declared_at?: string | null;
  };
}

export type WaterDepth = WaterSize;
export type SurfaceElevation = WaterSize;

export interface WaterBody {
  id: string;
  placement: {
    x: number;
    y: number;
    yaw: number;
    badge: "sim" | "cite" | "default" | "declared" | "estimate";
    source: WaterSize["source"];
  };
  length: WaterSize;
  width: WaterSize;
  surface_elevation: SurfaceElevation;
  depth: WaterDepth;
  liquid_id: string;
  declared_liquid?: Record<string, unknown> | null;
  allow_override?: boolean;
}

export interface SetWaterBody {
  type: "set_water_body";
  water_body: WaterBody;
  index?: number | null;
}

export interface UpdateWaterBody {
  type: "update_water_body";
  id: string;
  placement?: WaterBody["placement"] | null;
  length?: WaterSize | null;
  width?: WaterSize | null;
  surface_elevation?: SurfaceElevation | null;
  depth?: WaterDepth | null;
  liquid_id?: string | null;
  declared_liquid?: Record<string, unknown> | null;
  allow_override?: boolean | null;
  clear_declared_liquid?: boolean;
}

export interface RemoveWaterBody {
  type: "remove_water_body";
  id: string;
}

export interface WaterEditBatch {
  type: "water_batch";
  commands: Array<SetWaterBody | UpdateWaterBody | RemoveWaterBody>;
}

export type WaterCommand = SetWaterBody | UpdateWaterBody | RemoveWaterBody | WaterEditBatch;
"""


__all__ = [
    "WATER_EDIT_TS_TYPES",
    "WATER_FORBIDDEN_CONSTANT_NAMES",
    "WATER_OVERLAP_TOLERANCE",
    "RemoveWaterBody",
    "SetWaterBody",
    "SurfaceElevation",
    "UpdateWaterBody",
    "WaterApplyResult",
    "WaterBody",
    "WaterCommand",
    "WaterDepth",
    "WaterEditBatch",
    "WaterEditCommand",
    "WaterEditHistory",
    "WaterEditResult",
    "WaterHistoryEntry",
    "WaterProjectApplyResult",
    "WaterSize",
    "WaterWorld",
    "WaterWorldProject",
    "apply_water_command",
    "apply_water_project_command",
    "check_water_world_references",
    "export_water_edit_json_schemas",
    "find_overlapping_water_bodies",
    "parse_water_command",
    "resolve_water_body_liquid",
    "water_bodies_overlap",
    "water_project_hash",
    "water_world_hash",
]
