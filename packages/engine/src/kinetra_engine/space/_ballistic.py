"""Minimal private ballistic/atmosphere fallback for `water_rocket.py` when SP-01 `dynamics.py` is absent.

All planetary gravity and surface atmosphere density values are loaded strictly from
`kinetra_core.load_body` (`data/bodies/{earth,mars,moon}.json`) — never hardcoded.
When SP-01 (`kinetra_engine.space.dynamics`) is present on the branch, `water_rocket.py`
imports and delegates to `dynamics.PlanetModel`, `dynamics.atmosphere_density`, and
`dynamics.drag_force` directly.
"""

from __future__ import annotations

import math
from dataclasses import dataclass

from kinetra_core import load_body


# Scale heights [m] for the minimal exponential-atmosphere fallback when SP-01 is absent.
# Earth: ~8500 m (NASA NSSDCA Earth Fact Sheet); Mars: ~11100 m (NASA NSSDCA Mars Fact Sheet).
# Moon: vacuum (rho_0 = 0.0 from data/bodies/moon.json).
_FALLBACK_SCALE_HEIGHT_M: dict[str, float] = {
    "earth": 8_500.0,
    "mars": 11_100.0,
    "moon": 0.0,
}


@dataclass(frozen=True)
class FallbackPlanetModel:
    """Minimal data-backed planet model matching the SP-01 `PlanetModel` contract subset."""

    body_id: str
    gravity_m_s2: float
    surface_density_kg_m3: float
    scale_height_m: float

    @classmethod
    def from_body(cls, body_id: str) -> "FallbackPlanetModel":
        body = load_body(body_id)
        return cls(
            body_id=body.id,
            gravity_m_s2=float(body.gravity.value),
            surface_density_kg_m3=float(body.atmosphere_density.value),
            scale_height_m=_FALLBACK_SCALE_HEIGHT_M.get(body.id, 0.0),
        )


def fallback_atmosphere_density(planet: FallbackPlanetModel, altitude_m: float) -> float:
    """Exponential atmosphere density from `data/bodies` surface density (0.0 for Moon)."""
    rho0 = planet.surface_density_kg_m3
    if rho0 <= 0.0:
        return 0.0
    h = max(0.0, float(altitude_m))
    scale_h = planet.scale_height_m
    if scale_h <= 0.0:
        return rho0
    return rho0 * math.exp(-h / scale_h)


def fallback_drag_force(
    v_rel: tuple[float, float, float],
    rho: float,
    cd: float,
    area: float,
) -> tuple[float, float, float]:
    """Lumped quadratic aerodynamic drag force vector F_d = -0.5 * rho * cd * area * |v| * v."""
    vx, vy, vz = v_rel
    speed = math.sqrt(vx * vx + vy * vy + vz * vz)
    if speed <= 0.0 or rho <= 0.0 or cd <= 0.0 or area <= 0.0:
        return (0.0, 0.0, 0.0)
    k = -0.5 * rho * cd * area * speed
    return (k * vx, k * vy, k * vz)
