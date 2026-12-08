"""Liquid data (FL-02a): density and dynamic viscosity of standard Earth liquids (fresh water and seawater),
plus planetary surface liquid availability lookup.

The numbers live in `data/liquids/{freshwater,seawater}.json`, one file per liquid, never in code. A wheel
carries the same files as package data (`kinetra_core/liquids_data/`, hatch `force-include` in
`packages/core/pyproject.toml`), so a non-editable install finds them; a source checkout reads `data/liquids`
itself. Every physical constant is a `Quantity` (value, unit, badge, `Source`), so a reviewer reads each
number next to where it came from and the day it was read (`accessed YYYY-MM-DD` in `source.ref`).

The loader holds the files to the same rules `bodies.py` uses: badges only `cite`, `default`, or `estimate`
(reference liquid data is never `sim` or `declared`), `id` matches the file name, and `unverified` matches
the set of non-cited (`estimate` or `default`) items so a value cannot be weakened without saying why.

Planetary surface liquid availability lives in each planet's `data/bodies/<planet>.json` (`Body.surface_liquids`,
added in FL-02a): Earth lists `freshwater` and `seawater` with cited sources; Mars and the Moon carry an empty
`liquids` list and a cited `note` stating that no stable liquid water exists on the surface. `surface_liquid_table`
projects that data across all planets for lookup by the World schema (FL-02b) and availability guard (FL-02c).

Not here: World water bodies and edit commands (FL-02b), user-declared liquids on Mars/Moon and warning banners
(FL-02c), buoyancy/drag/added-mass physics (FL-03), waves or temperature/salinity gradients (out of scope).
"""

from __future__ import annotations

import json
from collections.abc import Mapping
from functools import cache
from importlib import resources
from importlib.resources.abc import Traversable
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .conventions import ID_PATTERN, Unit
from .provenance import Badge, Quantity

LIQUID_IDS = ("freshwater", "seawater")
"""The cited reference liquids of S2, in canonical order."""

LIQUIDS_DIR = Path(__file__).resolve().parents[4] / "data" / "liquids"
"""`data/liquids` of a source checkout. `packages/core/src/kinetra_core/liquids.py` sits four levels under the repo root."""

LIQUIDS_PACKAGED_DIR = "liquids_data"
"""Where an installed wheel keeps the same files (`kinetra_core/liquids_data/`)."""

_Positive = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0)]

LiquidItem = Literal["density", "dynamic_viscosity", "reference_temperature", "reference_pressure"]
_WEAK = frozenset({Badge.ESTIMATE, Badge.DEFAULT})
_ALLOWED_BADGES = frozenset({Badge.CITE, Badge.DEFAULT, Badge.ESTIMATE})


class LiquidDensity(Quantity):
    """Uniform mass density of a liquid at its reference state, kg/m^3, > 0."""

    value: _Positive
    unit: Literal[Unit.KG_PER_M3]


class DynamicViscosity(Quantity):
    """Dynamic (absolute) viscosity of a liquid at its reference state, Pa*s, > 0."""

    value: _Positive
    unit: Literal[Unit.PA_S]


class ReferenceTemperature(Quantity):
    """Thermodynamic reference temperature at which liquid properties are tabulated, K, > 0."""

    value: _Positive
    unit: Literal[Unit.K]


class ReferencePressure(Quantity):
    """Reference pressure at which liquid properties are tabulated, Pa, > 0."""

    value: _Positive
    unit: Literal[Unit.PA]


class LiquidUnverified(BaseModel):
    """A liquid property that is not a cited number, and why."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    item: LiquidItem
    reason: str = Field(min_length=1, max_length=1000)


class Liquid(BaseModel):
    """Physical properties of one reference liquid at a documented temperature/pressure state."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=ID_PATTERN)
    name: str = Field(min_length=1, max_length=100)
    density: LiquidDensity
    dynamic_viscosity: DynamicViscosity
    reference_temperature: ReferenceTemperature
    reference_pressure: ReferencePressure
    salinity_g_per_kg: _NonNegative = 0.0
    unverified: tuple[LiquidUnverified, ...] = ()

    @model_validator(mode="after")
    def _badges_are_cite_default_or_estimate(self) -> "Liquid":
        """Reference liquid properties are cited (`cite`), chosen with a reason (`default`), or weakly grounded
        (`estimate`); never `sim` or `declared` (user-declared liquids live in Project/World, FL-02c)."""
        items = {
            "density": self.density.badge,
            "dynamic_viscosity": self.dynamic_viscosity.badge,
            "reference_temperature": self.reference_temperature.badge,
            "reference_pressure": self.reference_pressure.badge,
        }
        for name, badge in items.items():
            if badge not in _ALLOWED_BADGES:
                raise ValueError(f"{name}: a liquid constant is cite, default or estimate, not {badge.value!r}")
        return self

    @model_validator(mode="after")
    def _unverified_matches_badges(self) -> "Liquid":
        listed = [u.item for u in self.unverified]
        if len(set(listed)) != len(listed):
            raise ValueError("duplicate unverified item")
        weak = {
            "density": self.density.badge in _WEAK,
            "dynamic_viscosity": self.dynamic_viscosity.badge in _WEAK,
            "reference_temperature": self.reference_temperature.badge in _WEAK,
            "reference_pressure": self.reference_pressure.badge in _WEAK,
        }
        for item, is_weak in weak.items():
            if is_weak and item not in listed:
                raise ValueError(f"{item} is not a cited value (estimate or default) and must be listed in unverified")
            if not is_weak and item in listed:
                raise ValueError(f"{item} is cited but listed in unverified; remove it or weaken its badge")
        return self


def _read(path: Path | Traversable) -> Liquid:
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        raise FileNotFoundError(f"liquid data file not found: {path}") from None
    liquid = Liquid.model_validate(json.loads(text))
    if f"{liquid.id}.json" != path.name:
        raise ValueError(f"{path.name}: id {liquid.id!r} must equal the file name {liquid.id + '.json'!r}")
    return liquid


@cache
def _load_default(liquid_id: str) -> Liquid:
    if LIQUIDS_DIR.is_dir():
        return _read(LIQUIDS_DIR / f"{liquid_id}.json")
    return _read(resources.files(__package__).joinpath(LIQUIDS_PACKAGED_DIR, f"{liquid_id}.json"))


def load_liquid(liquid_id: str, *, directory: Path | None = None) -> Liquid:
    """Read and validate `<directory>/<liquid_id>.json`; default `data/liquids`, or the wheel's package data when
    this is an installed copy. Any value without badge and source fails here."""
    if directory is None:
        if liquid_id not in LIQUID_IDS:
            raise KeyError(f"unknown liquid {liquid_id!r}; known: {', '.join(LIQUID_IDS)}")
        return _load_default(liquid_id)
    return _read(directory / f"{liquid_id}.json")


def load_liquids(*, directory: Path | None = None) -> Mapping[str, Liquid]:
    """All reference liquids by id."""
    return {i: load_liquid(i, directory=directory) for i in LIQUID_IDS}
