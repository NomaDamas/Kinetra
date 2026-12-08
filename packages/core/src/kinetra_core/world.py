"""`World` (C-01c, FL-02b): which planet the project sits on, the terrain props on its flat ground, and any water bodies.

The planet is referenced by ID only. Gravity, atmosphere density, ground friction and insolation are the planet's
constants; they live in `data/bodies/*.json` (W-01) and only the engine reads them. `World` has no field for them,
and a name that looks like one (`PLANET_CONSTANT_NAMES`) is rejected with a message that says why. That list is a
courtesy on top of `extra="forbid"`, which rejects every unknown field. The guarantee that a project's numbers
never reach the physics as planet constants is structural: the engine reads them only from `data/bodies` (W-03a)
and the validator refuses commands that try (C-02c, `docs/architecture/client-adapter.md` rule C4).

Terrain props are the two MVP shapes, ramp and step (`docs/plan/studio-plan.md` section 9). A prop's `placement`
(x, y, yaw) is one declared pose: one badge and source cover it, like a `SnapPoint` pose (C-01a). Its sizes
(`length`, `width`, `incline`, `height`) are each a `Quantity`. `material` names the `Material` of the prop's
surface (the friction is the material's); `None` means the planet's ground, whose friction comes from the planet data.

Water bodies (FL-02b, `docs/plan/studio-plan.md` section 15.2) are horizontal rectangular regions on the flat ground
extruded vertically between the bed (`surface_elevation - depth`) and the flat physical water surface
(`surface_elevation`): a `length` x `width` rectangle centred on (`x`, `y`) [m], turned by `yaw` [rad] about +Z.
`depth` is strictly positive (> 0 m); negative or zero depth is rejected. `liquid_id` references a liquid ID in
`data/liquids/` (FL-02a; user-declared liquids on Mars/Moon and availability guards are FL-02c). Multiple water
bodies in one `World` must have unique IDs and non-overlapping 3D volumes (touching boundaries are allowed).
Out of scope here: waves (visual-only, FL-04a), currents, temperature/salinity gradients, bathymetry.

Frame: the ground is the plane z = 0 (right-handed, +Z up, `conventions.py`). A prop's or water body's footprint is a
`length` x `width` rectangle centred on (`x`, `y`) [m], turned by `yaw` [rad] about +Z. `length` runs along the
local x axis and `width` along local y. A ramp rises along local +x from z = 0 and its `length` is the
horizontal run, so its rise is `length * tan(incline)` (derived, not stored). A step is a box `height` tall.

Not here: planet data and the loader (W-01), liquid data and the loader (FL-02a), prop geometry and MJCF (W-05,
`kinetra_engine.compiler.terrain`), the commands that edit props and water bodies (`commands.py`), user-declared
liquids and planetary availability guards (FL-02c), buoyancy/drag/added-mass physics (FL-03), and checks that need
the rest of the Project or data files (`check_world_references` in `bodies.py`, `validator.py`).
"""

from __future__ import annotations

import math
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from . import convex as cx
from .conventions import ID_PATTERN, Unit
from .provenance import Number, Provenance, Quantity
from .refs import Ref, RefError, RefKind

PLANET_CONSTANT_NAMES = frozenset(
    {
        "gravity",
        "gravitational_acceleration",
        "g",
        "atmosphere_density",
        "air_density",
        "ground_friction",
        "solar_irradiance",
        "insolation",
    }
)
"""Field and key names that would carry a planet constant. Rejected with an explanation by `World` and
`AssumptionTable`. A courtesy, not a list of what is allowed."""

WATER_OVERLAP_TOLERANCE = 1e-6
"""Metres. Numerical tolerance for rejecting overlapping water bodies (touching boundaries are allowed)."""


class PropSize(Quantity):
    """A prop dimension in metres, > 0."""

    value: Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
    unit: Literal[Unit.M]


class Incline(Quantity):
    """Slope angle above the ground in radians, strictly between 0 and pi/2."""

    value: Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0, lt=math.pi / 2)]
    unit: Literal[Unit.RAD]


class WaterElevation(Quantity):
    """Vertical height of the flat water surface in the world frame (+Z up, ground z = 0), in metres."""

    value: Number
    unit: Literal[Unit.M]


class WaterDepth(Quantity):
    """Water column depth below `surface_elevation`, in metres, > 0."""

    value: Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
    unit: Literal[Unit.M]


class Placement(Provenance):
    """Where a prop or water body stands on the ground: centre `x`, `y` [m] and rotation `yaw` [rad] about +Z
    (counter-clockwise seen from above). One badge and source cover the whole placement."""

    x: Number
    y: Number
    yaw: Number


class _Prop(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=ID_PATTERN)
    material: str | None = Field(
        default=None,
        pattern=ID_PATTERN,
        description="ID of the Material of the prop's surface; None is the planet's ground.",
    )
    placement: Placement
    length: PropSize
    width: PropSize


class RampProp(_Prop):
    """Rises along local +x. `length` is the horizontal run."""

    kind: Literal["ramp"]
    incline: Incline


class StepProp(_Prop):
    """A box `height` tall (턱)."""

    kind: Literal["step"]
    height: PropSize


TerrainProp = Annotated[RampProp | StepProp, Field(discriminator="kind")]


class WaterBody(BaseModel):
    """A calm horizontal water region on the flat ground (FL-02b).

    The water column is the `length` x `width` horizontal rectangle centred at `placement` (`x`, `y`, `yaw`),
    extruded vertically from the bed `z = surface_elevation - depth` up to the flat water surface
    `z = surface_elevation`. `liquid_id` references a liquid entry in `data/liquids/` (FL-02a).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=ID_PATTERN)
    liquid_id: str = Field(
        pattern=ID_PATTERN,
        description="ID of the liquid in data/liquids/ (e.g. 'freshwater', 'seawater').",
    )
    placement: Placement
    length: PropSize
    width: PropSize
    surface_elevation: WaterElevation
    depth: WaterDepth

    @property
    def bed_elevation(self) -> float:
        """World Z elevation [m] of the bottom of the water column (`surface_elevation - depth`)."""
        return self.surface_elevation.value - self.depth.value


def _water_body_box(wb: WaterBody) -> cx.Body:
    c, s = math.cos(wb.placement.yaw), math.sin(wb.placement.yaw)
    axes = ((c, s, 0.0), (-s, c, 0.0), (0.0, 0.0, 1.0))
    depth = wb.depth.value
    z_center = wb.surface_elevation.value - depth / 2.0
    return cx.Body(
        "box",
        (wb.placement.x, wb.placement.y, z_center),
        axes,
        (wb.length.value / 2.0, wb.width.value / 2.0, depth / 2.0),
    )


def water_bodies_overlap(a: WaterBody, b: WaterBody, *, tolerance: float = WATER_OVERLAP_TOLERANCE) -> bool:
    """True when the 3D water columns of `a` and `b` interpenetrate by more than `tolerance` [m].

    Touching along a shared edge, face, or surface/bed boundary is not an overlap.
    """
    return not cx.separated(_water_body_box(a), _water_body_box(b), tolerance)


class World(BaseModel):
    """`planet` is an ID (same pattern as every other ID); `terrain_props` and `water_bodies` sit on that planet's
    flat ground."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    planet: str = Field(pattern=ID_PATTERN)
    terrain_props: tuple[TerrainProp, ...] = ()
    water_bodies: tuple[WaterBody, ...] = ()

    @model_validator(mode="before")
    @classmethod
    def _no_planet_constants(cls, data: Any) -> Any:
        if isinstance(data, dict):
            sent = sorted(PLANET_CONSTANT_NAMES.intersection(data))
            if sent:
                raise ValueError(
                    f"planet constants do not belong to the project (got {', '.join(sent)}): reference the planet "
                    "by id; its constants are read from data/bodies"
                )
        return data

    @model_validator(mode="after")
    def _unique_prop_ids(self) -> "World":
        ids = [p.id for p in self.terrain_props]
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate terrain prop id")
        return self

    @model_validator(mode="after")
    def _unique_and_disjoint_water_bodies(self) -> "World":
        ids = [w.id for w in self.water_bodies]
        if len(set(ids)) != len(ids):
            raise ValueError("duplicate water body id")
        for n, a in enumerate(self.water_bodies):
            for b in self.water_bodies[n + 1 :]:
                if water_bodies_overlap(a, b):
                    raise RefError(
                        f"water bodies {a.id!r} and {b.id!r} overlap: water regions must not interpenetrate",
                        Ref(kind=RefKind.WATER_BODY, id=a.id),
                        Ref(kind=RefKind.WATER_BODY, id=b.id),
                    )
        return self
