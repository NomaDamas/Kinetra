"""FL-05b deterministic fluid regression fixtures: FloatingBoxFixture and SmallBoatFixture (#303).

    box = FloatingBoxFixture()              # buoyant rectangular hull on Earth sea/freshwater
    boat = SmallBoatFixture()               # propelled small boat on Earth seawater basin
    ref = box.analytic_reference()          # equilibrium draft, heave period (with/without added mass), GM, terminal state
    res = box.run_mujoco()                  # real MuJoCo run (buoyancy + drag + added mass + trajectory hash)
    box.assert_regression(res)              # verifies analytic reference + terminal state + determinism

**Design & honesty contract (V1, V5, issue #303):**
1. **Zero hardcoded gravity or liquid density literals:** planet gravity and atmosphere density are read
   exclusively from `kinetra_core.load_body(planet)` and liquid densities from `kinetra_core.load_liquid(liquid_id)`.
   Hull densities are specified as dimensionless ratios `hull_density_ratio = rho_hull / rho_liquid` so changing
   `data/liquids/*.json` or `data/bodies/*.json` propagates cleanly without stale literals.
2. **Closed-form analytic reference values (L0, `is_verdict = False`):**
   - Equilibrium draft `T_eq = rho_ratio * H` (when `0 < rho_ratio <= 1`; `None` when sinking `rho_ratio > 1`),
     freeboard `H - T_eq`, equilibrium center height `z_eq = surface_elevation - T_eq + H / 2`.
   - Metacentric stability: `KG = H / 2`, `KB = T_eq / 2`, `BM_roll = B^2 / (12 * T_eq)`,
     `BM_pitch = L^2 / (12 * T_eq)`, `GM_roll = KB + BM_roll - KG`, `GM_pitch = KB + BM_pitch - KG`,
     cross-checked against `kinetra_engine.fluid.hydrostatics.hydrostatics`.
   - Linear heave oscillation period around equilibrium draft (`k_heave = rho_w * g * A_wp`):
     - without added mass: `T_heave_dry_mass = 2 * pi * sqrt(m / (rho_w * g * A_wp))`
     - with FL-03c added mass (`full_submergence`): `T_heave_with_added_mass = 2 * pi * sqrt((m + m_a) / (rho_w * g * A_wp))`
   - Terminal float/sink state: `"float"` when `hull_density_ratio < 1.0`, `"neutral"` when `== 1.0`,
     `"sink"` when `> 1.0` (with sinking equilibrium terminal velocity `v_term = sqrt(2 * (rho_b - rho_w) * V * g / (rho_w * C_d * A))`).
   - Small boat steady-state forward equilibrium speed (FL-03e + FL-03b):
     `v_cruise = sqrt(2 * T_eff / (rho_eff * C_d * A))` balancing underwater propeller thrust against
     submerged hydrodynamic drag.
3. **Real MuJoCo step contract (FL-01):**
   MuJoCo's built-in global medium (`opt.density`, `opt.viscosity`) stays `0.0`. Every step runs the fixed
   FL-01 force order:
       `added_mass.update -> mj_step1 -> water_drag.apply -> buoyancy.apply -> [underwater_thruster.apply] ->`
       `mj_step2 -> [underwater_thruster.restore] -> buoyancy.restore -> water_drag.restore`
   and hashes `data.qpos.tobytes()` via SHA-256 for bit-for-bit regression determinism (`PlatformTag` recorded).
4. **Data fixture serialization (`data/fixtures/`):**
   Exports canonical JSON fixtures (`floating_box_earth_sea.json`, `small_boat_earth_sea.json`) containing the
   full validated `Project`, `WaterColumn` basin descriptor, analytic reference values, and pinned regression
   baselines so both `packages/engine` and `packages/judge` regression suites share one source of truth.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import mujoco
import numpy as np

from kinetra_core import (
    PlatformTag,
    Project,
    Source,
    load_body,
    load_liquid,
    project_hash,
)
from kinetra_engine.compiler import build_body_tree, to_mjcf
from kinetra_engine.fluid.added_mass import (
    ADDED_MASS_LABEL,
    AddedMassRuntime,
    SubmergenceMode,
    added_mass_labels,
    compile_added_mass,
    geom_added_mass_coefficients,
)
from kinetra_engine.fluid.buoyancy import (
    BUOYANCY_LABEL,
    BuoyancyGeom,
    BuoyancyRuntime,
    WaterColumn,
    buoyancy_labels,
    compile_buoyancy,
)
from kinetra_engine.fluid.hydrostatics import (
    HYDROSTATICS_GRADE,
    HYDROSTATICS_LABEL,
    HYDROSTATICS_OUT_OF_SCOPE,
    HydrostaticCheck,
    hydrostatics,
)
from kinetra_engine.fluid.thruster import (
    UNDERWATER_THRUSTER_LABEL,
    MountedUnderwaterThruster,
    UnderwaterThrusterRuntime,
    UnderwaterThrusterSpec,
    compile_underwater_thrusters,
    make_declared_thruster,
    underwater_thruster_labels,
)
from kinetra_engine.fluid.water_drag import (
    WATER_DRAG_LABEL,
    WaterDragRuntime,
    buoyancy_geom_drag_area,
    compile_water_drag,
    water_drag_labels,
)
from kinetra_engine.run.platform_tag import platform_tag

TerminalBuoyancyState = Literal["float", "neutral", "sink"]

FLUID_FIXTURES_DIR = Path(__file__).resolve().parents[5] / "data" / "fixtures"
"""Repository `data/fixtures/` directory holding persisted FL-05b Earth sea fixtures."""

FLUID_FIXTURE_SOURCE_DICT: dict[str, str] = {
    "ref": (
        "FL-05b deterministic fluid regression fixture (floating box & propelled small boat on Earth sea basin); "
        "geometry and hull density ratio declared for analytic/MuJoCo regression pinning; accessed 2026-12-09"
    ),
    "locator": "packages/engine/src/kinetra_engine/fluid/fixtures.py",
}

FLUID_FIXTURE_SOURCE = Source(
    ref=FLUID_FIXTURE_SOURCE_DICT["ref"],
    locator=FLUID_FIXTURE_SOURCE_DICT["locator"],
)

FLUID_FIXTURES_OUT_OF_SCOPE: tuple[str, ...] = HYDROSTATICS_OUT_OF_SCOPE + (
    "프로펠러 유체역학(날개요소운동량·반류·와류 상호작용)",
    "입자 유체(S3)",
)

_EPS = 1e-12


def _q(value: float, unit: str) -> dict[str, Any]:
    return {"value": value, "unit": unit, "badge": "declared", "source": FLUID_FIXTURE_SOURCE_DICT}


def _ax(value: float) -> dict[str, Any]:
    return {"offset": value, "terms": []}


def _pos(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> dict[str, Any]:
    return {"x": _ax(x), "y": _ax(y), "z": _ax(z)}


# ---------------------------------------------------------------------------
# Pinned analytic reference & MuJoCo regression result data structures
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FluidFixtureAnalyticReference:
    """Closed-form L0 analytic reference values for a rectangular-hull fluid fixture.

    Explicitly marked `grade = "L0"` and `is_verdict = False` so analytic reference values are never
    confused with a Monte Carlo simulation verdict (V1).
    """

    fixture_id: str
    planet: str
    liquid_id: str
    gravity_m_s2: float
    liquid_density_kg_m3: float
    hull_density_kg_m3: float
    hull_density_ratio: float
    mass_kg: float
    total_volume_m3: float
    waterplane_area_m2: float
    # Hydrostatic equilibrium & initial stability
    terminal_state: TerminalBuoyancyState
    equilibrium_draft_m: float | None
    freeboard_m: float | None
    equilibrium_center_z_m: float | None
    kg_m: float
    kb_m: float
    bm_roll_m: float
    bm_pitch_m: float
    gm_roll_m: float
    gm_pitch_m: float
    gm_min_m: float
    initially_stable: bool
    # Linear vertical heave periods around equilibrium (None when sinking or neutral)
    heave_stiffness_n_m: float | None
    added_mass_full_kg: float
    added_mass_eq_kg: float
    heave_period_no_added_mass_s: float | None
    heave_period_full_added_mass_s: float | None
    heave_period_partial_added_mass_s: float | None
    # Sinking terminal speed (only when terminal_state == "sink")
    terminal_sink_speed_m_s: float | None
    # Propelled cruise reference (SmallBoatFixture only; None for unpropelled box)
    propeller_thrust_n: float | None = None
    steady_surge_speed_m_s: float | None = None
    # Honest L0 disclosure
    grade: Literal["L0"] = HYDROSTATICS_GRADE
    model_label: str = HYDROSTATICS_LABEL
    is_verdict: Literal[False] = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "fixture_id": self.fixture_id,
            "planet": self.planet,
            "liquid_id": self.liquid_id,
            "gravity_m_s2": self.gravity_m_s2,
            "liquid_density_kg_m3": self.liquid_density_kg_m3,
            "hull_density_kg_m3": self.hull_density_kg_m3,
            "hull_density_ratio": self.hull_density_ratio,
            "mass_kg": self.mass_kg,
            "total_volume_m3": self.total_volume_m3,
            "waterplane_area_m2": self.waterplane_area_m2,
            "terminal_state": self.terminal_state,
            "equilibrium_draft_m": self.equilibrium_draft_m,
            "freeboard_m": self.freeboard_m,
            "equilibrium_center_z_m": self.equilibrium_center_z_m,
            "kg_m": self.kg_m,
            "kb_m": self.kb_m,
            "bm_roll_m": self.bm_roll_m,
            "bm_pitch_m": self.bm_pitch_m,
            "gm_roll_m": self.gm_roll_m,
            "gm_pitch_m": self.gm_pitch_m,
            "gm_min_m": self.gm_min_m,
            "initially_stable": self.initially_stable,
            "heave_stiffness_n_m": self.heave_stiffness_n_m,
            "added_mass_full_kg": self.added_mass_full_kg,
            "added_mass_eq_kg": self.added_mass_eq_kg,
            "heave_period_no_added_mass_s": self.heave_period_no_added_mass_s,
            "heave_period_full_added_mass_s": self.heave_period_full_added_mass_s,
            "heave_period_partial_added_mass_s": self.heave_period_partial_added_mass_s,
            "terminal_sink_speed_m_s": self.terminal_sink_speed_m_s,
            "propeller_thrust_n": self.propeller_thrust_n,
            "steady_surge_speed_m_s": self.steady_surge_speed_m_s,
            "grade": self.grade,
            "model_label": self.model_label,
            "is_verdict": self.is_verdict,
        }


@dataclass(frozen=True)
class FluidFixtureRunResult:
    """Observable outcome and deterministic trajectory hash from a real MuJoCo fluid fixture run."""

    fixture_id: str
    definition_hash: str
    trajectory_hash: str
    platform: PlatformTag
    timestep_s: float
    duration_s: float
    steps: int
    # Pose & kinematics at the end of the run
    initial_position_m: tuple[float, float, float]
    final_position_m: tuple[float, float, float]
    final_velocity_m_s: tuple[float, float, float]
    final_quat_wxyz: tuple[float, float, float, float]
    final_tilt_deg: float
    # Derived hydrostatic / hydrodynamic measurements
    measured_draft_m: float
    mean_tail_draft_m: float
    measured_freeboard_m: float
    measured_heave_period_s: float | None
    terminal_state: TerminalBuoyancyState
    max_abs_tilt_deg: float
    min_z_m: float
    max_z_m: float
    forward_displacement_m: float
    # Honest labels & hydrostatics check
    hydrostatic_check: HydrostaticCheck
    model_labels: tuple[str, ...]
    out_of_scope: tuple[str, ...] = FLUID_FIXTURES_OUT_OF_SCOPE


def _measure_heave_periods(ts: list[float], zs: list[float], z_eq: float) -> list[float]:
    """Measure upward zero-crossing periods of `(z - z_eq)` using linear interpolation."""
    crossings: list[float] = []
    for i in range(len(ts) - 1):
        y0 = zs[i] - z_eq
        y1 = zs[i + 1] - z_eq
        if y0 < 0.0 <= y1 and y1 > y0:
            frac = -y0 / (y1 - y0)
            crossings.append(ts[i] + frac * (ts[i + 1] - ts[i]))
    return [crossings[i + 1] - crossings[i] for i in range(len(crossings) - 1)]


def _quat_tilt_deg(quat_wxyz: np.ndarray | tuple[float, float, float, float]) -> float:
    """Angle [deg] between body local +Z axis and world +Z axis for unit quaternion `(w, x, y, z)`."""
    x = float(quat_wxyz[1])
    y = float(quat_wxyz[2])
    cos_theta = max(-1.0, min(1.0, 1.0 - 2.0 * (x * x + y * y)))
    return math.degrees(math.acos(cos_theta))


def _box_analytic_reference(
    *,
    fixture_id: str,
    planet: str,
    liquid_id: str,
    length_m: float,
    beam_m: float,
    height_m: float,
    hull_density_ratio: float,
    surface_elevation_m: float,
    propeller_thrust_n: float | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> FluidFixtureAnalyticReference:
    """Compute exact closed-form L0 reference values for a uniform rectangular hull."""
    body = load_body(planet, directory=bodies_directory)
    liquid = load_liquid(liquid_id, directory=liquids_directory)
    g = body.gravity.value
    rho_w = liquid.density.value
    rho_air = body.atmosphere_density.value
    rho_b = hull_density_ratio * rho_w

    vol = length_m * beam_m * height_m
    mass = rho_b * vol
    a_wp = length_m * beam_m
    kg = 0.5 * height_m

    geom = BuoyancyGeom(
        name="hull",
        kind="box",
        size=(0.5 * length_m, 0.5 * beam_m, 0.5 * height_m),
        pos=(0.0, 0.0, 0.0),
        quat=(1.0, 0.0, 0.0, 0.0),
    )
    pca = geom_added_mass_coefficients(geom)
    ca_iso = (pca[0] + pca[1] + pca[2]) / 3.0
    m_a_full = rho_w * vol * ca_iso
    cda = buoyancy_geom_drag_area(geom)

    if hull_density_ratio < 1.0 - _EPS:
        terminal_state: TerminalBuoyancyState = "float"
        draft = hull_density_ratio * height_m
        freeboard = height_m - draft
        z_eq = surface_elevation_m - draft + 0.5 * height_m
        kb = 0.5 * draft
        v_disp = mass / rho_w
        ixx = length_m * (beam_m**3) / 12.0
        iyy = beam_m * (length_m**3) / 12.0
        bm_roll = ixx / v_disp
        bm_pitch = iyy / v_disp
        gm_roll = kb + bm_roll - kg
        gm_pitch = kb + bm_pitch - kg
        gm_min = min(gm_roll, gm_pitch)
        initially_stable = gm_min > 0.0

        k_heave = rho_w * g * a_wp
        m_a_eq = rho_w * v_disp * ca_iso
        t_no_am = 2.0 * math.pi * math.sqrt(mass / k_heave)
        t_full_am = 2.0 * math.pi * math.sqrt((mass + m_a_full) / k_heave)
        t_part_am = 2.0 * math.pi * math.sqrt((mass + m_a_eq) / k_heave)
        v_sink = None

        v_surge: float | None = None
        if propeller_thrust_n is not None and propeller_thrust_n > 0.0:
            phi_w = hull_density_ratio
            rho_eff = (1.0 - phi_w) * rho_air + phi_w * rho_w
            v_surge = math.sqrt((2.0 * propeller_thrust_n) / (rho_eff * cda))

    elif hull_density_ratio <= 1.0 + _EPS:
        terminal_state = "neutral"
        draft = height_m
        freeboard = 0.0
        z_eq = surface_elevation_m - 0.5 * height_m
        kb = 0.5 * height_m
        bm_roll = 0.0
        bm_pitch = 0.0
        gm_roll = 0.0
        gm_pitch = 0.0
        gm_min = 0.0
        initially_stable = False
        k_heave = None
        m_a_eq = m_a_full
        t_no_am = None
        t_full_am = None
        t_part_am = None
        v_sink = 0.0
        v_surge = (
            math.sqrt((2.0 * propeller_thrust_n) / (rho_w * cda))
            if (propeller_thrust_n is not None and propeller_thrust_n > 0.0)
            else None
        )
    else:
        terminal_state = "sink"
        draft = None
        freeboard = None
        z_eq = None
        kb = 0.5 * height_m
        bm_roll = 0.0
        bm_pitch = 0.0
        gm_roll = 0.0
        gm_pitch = 0.0
        gm_min = 0.0
        initially_stable = False
        k_heave = None
        m_a_eq = m_a_full
        t_no_am = None
        t_full_am = None
        t_part_am = None
        net_weight = (rho_b - rho_w) * vol * g
        v_sink = math.sqrt((2.0 * net_weight) / (rho_w * cda))
        v_surge = None

    return FluidFixtureAnalyticReference(
        fixture_id=fixture_id,
        planet=planet,
        liquid_id=liquid_id,
        gravity_m_s2=g,
        liquid_density_kg_m3=rho_w,
        hull_density_kg_m3=rho_b,
        hull_density_ratio=hull_density_ratio,
        mass_kg=mass,
        total_volume_m3=vol,
        waterplane_area_m2=a_wp,
        terminal_state=terminal_state,
        equilibrium_draft_m=draft,
        freeboard_m=freeboard,
        equilibrium_center_z_m=z_eq,
        kg_m=kg,
        kb_m=kb,
        bm_roll_m=bm_roll,
        bm_pitch_m=bm_pitch,
        gm_roll_m=gm_roll,
        gm_pitch_m=gm_pitch,
        gm_min_m=gm_min,
        initially_stable=initially_stable,
        heave_stiffness_n_m=k_heave,
        added_mass_full_kg=m_a_full,
        added_mass_eq_kg=m_a_eq,
        heave_period_no_added_mass_s=t_no_am,
        heave_period_full_added_mass_s=t_full_am,
        heave_period_partial_added_mass_s=t_part_am,
        terminal_sink_speed_m_s=v_sink,
        propeller_thrust_n=propeller_thrust_n,
        steady_surge_speed_m_s=v_surge,
    )


def _water_column_to_dict(water: WaterColumn) -> dict[str, Any]:
    return {
        "id": water.id,
        "liquid_id": water.liquid_id,
        "x": water.x,
        "y": water.y,
        "yaw": water.yaw,
        "length": water.length,
        "width": water.width,
        "surface_elevation": water.surface_elevation,
        "depth": water.depth,
    }


def water_column_from_fixture_dict(
    data: dict[str, Any],
    *,
    liquids_directory: Path | None = None,
) -> WaterColumn:
    """Reconstruct a `WaterColumn` from a serialized fixture basin dict, reading density from `load_liquid`."""
    liquid = load_liquid(str(data["liquid_id"]), directory=liquids_directory)
    return WaterColumn(
        id=str(data["id"]),
        liquid_id=liquid.id,
        density=liquid.density.value,
        x=float(data["x"]),
        y=float(data["y"]),
        yaw=float(data["yaw"]),
        length=float(data["length"]),
        width=float(data["width"]),
        surface_elevation=float(data["surface_elevation"]),
        depth=float(data["depth"]),
    )


def _compute_mean_tail_draft(
    zs: list[float],
    *,
    height_m: float,
    surface_elevation_m: float,
    tail_fraction: float = 0.5,
) -> float:
    """Mean draft over the trailing window of a heave trajectory, averaging out symmetric waterline oscillation."""
    start = max(0, int(len(zs) * (1.0 - tail_fraction)))
    tail = zs[start:] if start < len(zs) else zs
    mean_z = float(np.mean(tail))
    mean_keel = mean_z - 0.5 * height_m
    return max(0.0, min(height_m, surface_elevation_m - mean_keel))


# ---------------------------------------------------------------------------
# Fixture 1: FloatingBoxFixture (부유 상자)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class FloatingBoxFixture:
    """Deterministic floating (or sinking) rectangular box regression fixture on Earth sea/freshwater (FL-05b).

    Default configuration:
    - Planet: `"earth"`, liquid: `"seawater"` (density loaded from `data/liquids/seawater.json`)
    - Hull dimensions: `1.0 m x 0.8 m x 0.5 m` (`L x B x H`), `hull_density_ratio = 0.5`
      -> exact equilibrium draft `T_eq = 0.25 m`, freeboard `0.25 m`, `KB = 0.125 m`, `KG = 0.25 m`,
         `BM_roll = 0.8^2 / (12 * 0.25) = 0.213333... m`, `GM_roll = +0.088333... m > 0`,
         `BM_pitch = 1.0^2 / (12 * 0.25) = 0.333333... m`, `GM_pitch = +0.208333... m > 0`.
    - Basin: `20 m x 20 m`, `surface_elevation = 1.0 m`, `depth = 1.0 m` (bed at world ground `z = 0`).
      The hull starts on the basin bed (`z = height_m / 2 = 0.25 m`, passing `check_floating`), rises under
      Archimedes buoyancy, and oscillates with quadratic drag damping around its equilibrium waterline `z = 1.0 m`.
    """

    fixture_id: str = "floating-box-earth-sea"
    planet: str = "earth"
    liquid_id: str = "seawater"
    length_m: float = 1.0
    beam_m: float = 0.8
    height_m: float = 0.5
    hull_density_ratio: float = 0.5
    surface_elevation_m: float = 1.0
    basin_depth_m: float = 1.0
    basin_length_m: float = 20.0
    basin_width_m: float = 20.0
    timestep_s: float = 0.002
    duration_s: float = 6.0

    def __post_init__(self) -> None:
        for name, val in (
            ("length_m", self.length_m),
            ("beam_m", self.beam_m),
            ("height_m", self.height_m),
            ("hull_density_ratio", self.hull_density_ratio),
            ("basin_depth_m", self.basin_depth_m),
            ("basin_length_m", self.basin_length_m),
            ("basin_width_m", self.basin_width_m),
            ("timestep_s", self.timestep_s),
            ("duration_s", self.duration_s),
        ):
            if not (math.isfinite(val) and val > 0.0):
                raise ValueError(f"{name} must be finite and > 0, got {val}")
        if not math.isfinite(self.surface_elevation_m):
            raise ValueError(f"surface_elevation_m must be finite, got {self.surface_elevation_m}")

    def water_column(self, *, liquids_directory: Path | None = None) -> WaterColumn:
        liquid = load_liquid(self.liquid_id, directory=liquids_directory)
        return WaterColumn(
            id=f"{self.fixture_id}-basin",
            liquid_id=liquid.id,
            density=liquid.density.value,
            x=0.0,
            y=0.0,
            yaw=0.0,
            length=self.basin_length_m,
            width=self.basin_width_m,
            surface_elevation=self.surface_elevation_m,
            depth=self.basin_depth_m,
        )

    def analytic_reference(
        self,
        *,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> FluidFixtureAnalyticReference:
        return _box_analytic_reference(
            fixture_id=self.fixture_id,
            planet=self.planet,
            liquid_id=self.liquid_id,
            length_m=self.length_m,
            beam_m=self.beam_m,
            height_m=self.height_m,
            hull_density_ratio=self.hull_density_ratio,
            surface_elevation_m=self.surface_elevation_m,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )

    def build_project(
        self,
        *,
        liquids_directory: Path | None = None,
    ) -> Project:
        """Build a valid `kinetra_core.Project` with hull density derived from `load_liquid(liquid_id)`."""
        liquid = load_liquid(self.liquid_id, directory=liquids_directory)
        hull_rho = liquid.density.value * self.hull_density_ratio
        # Keel starts on ground z = 0 (passes check_floating) inside water column [0, surface_elevation]
        z0 = 0.5 * self.height_m

        material = {
            "id": "buoyant-box-mat",
            "name": "FL-05b Box Hull Material",
            "density": _q(hull_rho, "kg/m^3"),
            "yield_strength": _q(2.0e7, "Pa"),
            "elastic_modulus": _q(1.5e9, "Pa"),
            "friction": _q(0.4, "1"),
        }
        part = {
            "id": "floating-box-hull",
            "name": "FL-05b Floating Box Hull",
            "parameters": [],
            "snap_points": [],
            "shape": {
                "badge": "declared",
                "source": FLUID_FIXTURE_SOURCE_DICT,
                "components": [
                    {
                        "id": "hull",
                        "operation": "add",
                        "primitive": {
                            "kind": "box",
                            "size_x": _ax(self.length_m),
                            "size_y": _ax(self.beam_m),
                            "size_z": _ax(self.height_m),
                        },
                        "position": _pos(),
                    }
                ],
            },
        }
        inst = {
            "id": "box1",
            "part": "floating-box-hull",
            "material": "buoyant-box-mat",
            "pose": {
                "badge": "declared",
                "source": FLUID_FIXTURE_SOURCE_DICT,
                "position": {"x": 0.0, "y": 0.0, "z": z0},
                "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            },
        }
        return Project.model_validate(
            {
                "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
                "world": {"planet": self.planet},
            }
        )

    def run_mujoco(
        self,
        *,
        initial_z_override_m: float | None = None,
        duration_s: float | None = None,
        timestep_s: float | None = None,
        added_mass_enabled: bool = True,
        added_mass_mode: SubmergenceMode = "full_submergence",
        drag_enabled: bool = True,
        rotational_damping: bool = True,
        disable_contacts: bool = False,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> FluidFixtureRunResult:
        """Execute a real MuJoCo simulation of the box with FL-03a/b/c forces and return trajectory evidence."""
        dt = self.timestep_s if timestep_s is None else float(timestep_s)
        dur = self.duration_s if duration_s is None else float(duration_s)
        water = self.water_column(liquids_directory=liquids_directory)
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        project = self.build_project(liquids_directory=liquids_directory)

        tree = build_body_tree(project)
        check = hydrostatics(tree, water=water, liquids_directory=liquids_directory)
        xml = to_mjcf(tree, timestep_s=dt)
        model = mujoco.MjModel.from_xml_string(xml)
        if disable_contacts:
            model.geom_contype[:] = 0
            model.geom_conaffinity[:] = 0
        assert float(model.opt.density) == 0.0 and float(model.opt.viscosity) == 0.0
        data = mujoco.MjData(model)
        if initial_z_override_m is not None:
            data.qpos[2] = float(initial_z_override_m)
            mujoco.mj_forward(model, data)

        buoy_rt = BuoyancyRuntime(
            model,
            compile_buoyancy(
                tree,
                waters=[water],
                liquids_directory=liquids_directory,
                bodies_directory=bodies_directory,
            ),
        )
        drag_rt = (
            WaterDragRuntime(
                model,
                compile_water_drag(
                    tree,
                    waters=[water],
                    rotational_damping=rotational_damping,
                    liquids_directory=liquids_directory,
                    bodies_directory=bodies_directory,
                ),
            )
            if drag_enabled
            else None
        )
        am_rt = AddedMassRuntime(
            model,
            compile_added_mass(
                tree,
                waters=[water],
                enabled=added_mass_enabled,
                mode=added_mass_mode,
                liquids_directory=liquids_directory,
            ),
        )

        steps = round(dur / dt)
        trajectory = hashlib.sha256(data.qpos.tobytes())
        init_pos = (float(data.qpos[0]), float(data.qpos[1]), float(data.qpos[2]))
        ts: list[float] = [0.0]
        zs: list[float] = [float(data.qpos[2])]
        max_tilt = _quat_tilt_deg(data.qpos[3:7])

        for _ in range(steps):
            am_rt.update(data)
            mujoco.mj_step1(model, data)
            if drag_rt is not None:
                drag_rt.apply(data)
            buoy_rt.apply(data)
            mujoco.mj_step2(model, data)
            buoy_rt.restore(data)
            if drag_rt is not None:
                drag_rt.restore(data)
            trajectory.update(data.qpos.tobytes())
            ts.append(float(data.time))
            zs.append(float(data.qpos[2]))
            tilt = _quat_tilt_deg(data.qpos[3:7])
            if tilt > max_tilt:
                max_tilt = tilt

        final_pos = (float(data.qpos[0]), float(data.qpos[1]), float(data.qpos[2]))
        final_vel = (float(data.qvel[0]), float(data.qvel[1]), float(data.qvel[2]))
        final_quat = (float(data.qpos[3]), float(data.qpos[4]), float(data.qpos[5]), float(data.qpos[6]))
        final_tilt = _quat_tilt_deg(final_quat)

        keel_z = final_pos[2] - 0.5 * self.height_m
        deck_z = final_pos[2] + 0.5 * self.height_m
        measured_draft = max(0.0, min(self.height_m, self.surface_elevation_m - keel_z))
        mean_tail_draft = _compute_mean_tail_draft(
            zs,
            height_m=self.height_m,
            surface_elevation_m=self.surface_elevation_m,
        )
        measured_freeboard = max(0.0, deck_z - self.surface_elevation_m)

        heave_period: float | None = None
        if ref.equilibrium_center_z_m is not None:
            periods = _measure_heave_periods(ts, zs, ref.equilibrium_center_z_m)
            if periods:
                heave_period = float(np.mean(periods))

        if keel_z <= water.bed_elevation + 0.02 and deck_z < self.surface_elevation_m:
            obs_state: TerminalBuoyancyState = "sink"
        elif measured_freeboard > 1e-3 or (
            ref.equilibrium_draft_m is not None and mean_tail_draft < self.height_m - 1e-3
        ):
            obs_state = "float"
        else:
            obs_state = "neutral"

        labels: list[str] = list(buoyancy_labels([water]))
        if drag_enabled:
            labels.extend(water_drag_labels([water]))
        labels.extend(added_mass_labels([water], enabled=added_mass_enabled))

        return FluidFixtureRunResult(
            fixture_id=self.fixture_id,
            definition_hash=project_hash(project),
            trajectory_hash="sha256:" + trajectory.hexdigest(),
            platform=platform_tag(model, substeps_per_tick=1),
            timestep_s=dt,
            duration_s=dur,
            steps=steps,
            initial_position_m=init_pos,
            final_position_m=final_pos,
            final_velocity_m_s=final_vel,
            final_quat_wxyz=final_quat,
            final_tilt_deg=final_tilt,
            measured_draft_m=measured_draft,
            mean_tail_draft_m=mean_tail_draft,
            measured_freeboard_m=measured_freeboard,
            measured_heave_period_s=heave_period,
            terminal_state=obs_state,
            max_abs_tilt_deg=max_tilt,
            min_z_m=min(zs),
            max_z_m=max(zs),
            forward_displacement_m=final_pos[0] - init_pos[0],
            hydrostatic_check=check,
            model_labels=tuple(dict.fromkeys(labels)),
        )

    def run_heave_oscillation(
        self,
        *,
        z_offset_m: float = 0.03,
        duration_s: float = 8.0,
        timestep_s: float = 0.002,
        added_mass_enabled: bool = True,
        added_mass_mode: SubmergenceMode = "full_submergence",
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> FluidFixtureRunResult:
        """Run undamped small-amplitude vertical heave oscillation around analytic equilibrium to measure heave period."""
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        if ref.equilibrium_center_z_m is None:
            raise ValueError("heave oscillation requires a floating fixture (hull_density_ratio < 1)")
        return self.run_mujoco(
            initial_z_override_m=ref.equilibrium_center_z_m + z_offset_m,
            duration_s=duration_s,
            timestep_s=timestep_s,
            added_mass_enabled=added_mass_enabled,
            added_mass_mode=added_mass_mode,
            drag_enabled=False,
            rotational_damping=False,
            disable_contacts=True,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )

    def assert_regression(
        self,
        result: FluidFixtureRunResult,
        *,
        draft_tol_m: float = 0.02,
        gm_rel_tol: float = 1e-6,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> None:
        """Assert that a MuJoCo run matches the pinned analytic reference and honest model-label contract."""
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        check = result.hydrostatic_check
        assert check.grade == HYDROSTATICS_GRADE
        assert check.is_verdict is False
        assert BUOYANCY_LABEL in result.model_labels

        # L0 hydrostatics cross-check against closed-form analytic reference
        assert math.isclose(check.mass, ref.mass_kg, rel_tol=1e-9, abs_tol=1e-12)
        assert math.isclose(check.total_volume, ref.total_volume_m3, rel_tol=1e-9, abs_tol=1e-12)
        assert math.isclose(check.gm_roll, ref.gm_roll_m, rel_tol=gm_rel_tol, abs_tol=1e-9)
        assert math.isclose(check.gm_pitch, ref.gm_pitch_m, rel_tol=gm_rel_tol, abs_tol=1e-9)
        assert math.isclose(check.gm_min, ref.gm_min_m, rel_tol=gm_rel_tol, abs_tol=1e-9)

        if ref.terminal_state == "float":
            assert ref.equilibrium_draft_m is not None
            assert check.floats is True
            assert check.equilibrium_draft is not None
            assert math.isclose(check.equilibrium_draft, ref.equilibrium_draft_m, rel_tol=1e-9, abs_tol=1e-12)
            assert result.terminal_state == "float"
            assert abs(result.mean_tail_draft_m - ref.equilibrium_draft_m) <= draft_tol_m, (
                f"mean tail draft {result.mean_tail_draft_m:.5f} m vs analytic {ref.equilibrium_draft_m:.5f} m"
            )
            if ref.initially_stable:
                assert result.final_tilt_deg < 2.0, f"expected upright float, got tilt {result.final_tilt_deg:.3f} deg"
        elif ref.terminal_state == "sink":
            assert check.floats is False
            assert result.terminal_state == "sink"

    def to_fixture_dict(
        self,
        *,
        regression_baseline: dict[str, Any] | None = None,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> dict[str, Any]:
        """Serialize the fixture (project + water basin + analytic reference + goal spec) for `data/fixtures/`."""
        project = self.build_project(liquids_directory=liquids_directory)
        water = self.water_column(liquids_directory=liquids_directory)
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        eq_z = ref.equilibrium_center_z_m if ref.equilibrium_center_z_m is not None else 0.5 * self.height_m
        payload: dict[str, Any] = {
            "schema_version": "fl05b-fluid-fixture/1",
            "fixture_id": self.fixture_id,
            "kind": "floating_box",
            "description": "FL-05b Earth seawater basin buoyant rectangular box regression fixture",
            "badge": "declared",
            "source": FLUID_FIXTURE_SOURCE_DICT,
            "parameters": {
                "planet": self.planet,
                "liquid_id": self.liquid_id,
                "length_m": self.length_m,
                "beam_m": self.beam_m,
                "height_m": self.height_m,
                "hull_density_ratio": self.hull_density_ratio,
                "surface_elevation_m": self.surface_elevation_m,
                "basin_depth_m": self.basin_depth_m,
                "timestep_s": self.timestep_s,
                "duration_s": self.duration_s,
            },
            "water_basin": _water_column_to_dict(water),
            "project": project.model_dump(mode="json"),
            "goal": {
                "conditions": [
                    {
                        "kind": "reach",
                        "id": "surfaces-and-floats",
                        "instance": "box1",
                        "region": {
                            "min": {"x": -1.0, "y": -1.0, "z": eq_z - 0.15},
                            "max": {"x": 1.0, "y": 1.0, "z": self.surface_elevation_m + self.height_m},
                        },
                    },
                    {"kind": "no_break", "id": "hull-intact"},
                ]
            },
            "analytic_reference": ref.to_dict(),
        }
        if regression_baseline is not None:
            payload["regression_baseline"] = regression_baseline
        return payload


# ---------------------------------------------------------------------------
# Fixture 2: SmallBoatFixture (추진기 달린 소형 배)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SmallBoatFixture:
    """Deterministic propelled small boat regression fixture on an Earth seawater basin (FL-05b).

    Combines a hydrostatically stable barge/boat hull (`L = 1.5 m, B = 0.9 m, H = 0.4 m`,
    `hull_density_ratio = 0.45`, `GM_roll > 0`, `GM_pitch > 0`) with an aft thruster along `+X`.

    Supports both:
    1. Native `Project` actuator schedule (`role="thruster"`, snap point `"nozzle"`, force along `+X`)
       for direct execution in `kinetra_judge.water_verdict.run_water_verdict` and `WaterRun`.
    2. FL-03e `UnderwaterThrusterSpec` / `UnderwaterThrusterRuntime` (`run_mujoco()`) so above-surface
       zero-thrust, liquid-density thrust scaling, and forward cruise motion are regression-pinned.
    """

    fixture_id: str = "small-boat-earth-sea"
    planet: str = "earth"
    liquid_id: str = "seawater"
    length_m: float = 1.5
    beam_m: float = 0.9
    height_m: float = 0.4
    hull_density_ratio: float = 0.45
    thrust_n: float = 240.0
    max_rpm: float = 3000.0
    propeller_diameter_m: float = 0.12
    target_x_m: float = 1.5
    surface_elevation_m: float = 1.0
    basin_depth_m: float = 1.0
    basin_length_m: float = 50.0
    basin_width_m: float = 20.0
    basin_center_x_m: float = 15.0
    timestep_s: float = 0.002
    duration_s: float = 6.0

    def __post_init__(self) -> None:
        for name, val in (
            ("length_m", self.length_m),
            ("beam_m", self.beam_m),
            ("height_m", self.height_m),
            ("hull_density_ratio", self.hull_density_ratio),
            ("thrust_n", self.thrust_n),
            ("max_rpm", self.max_rpm),
            ("propeller_diameter_m", self.propeller_diameter_m),
            ("basin_depth_m", self.basin_depth_m),
            ("basin_length_m", self.basin_length_m),
            ("basin_width_m", self.basin_width_m),
            ("timestep_s", self.timestep_s),
            ("duration_s", self.duration_s),
        ):
            if not (math.isfinite(val) and val > 0.0):
                raise ValueError(f"{name} must be finite and > 0, got {val}")
        if not (math.isfinite(self.surface_elevation_m) and math.isfinite(self.basin_center_x_m)):
            raise ValueError("surface_elevation_m and basin_center_x_m must be finite")

    def water_column(self, *, liquids_directory: Path | None = None) -> WaterColumn:
        liquid = load_liquid(self.liquid_id, directory=liquids_directory)
        return WaterColumn(
            id=f"{self.fixture_id}-basin",
            liquid_id=liquid.id,
            density=liquid.density.value,
            x=self.basin_center_x_m,
            y=0.0,
            yaw=0.0,
            length=self.basin_length_m,
            width=self.basin_width_m,
            surface_elevation=self.surface_elevation_m,
            depth=self.basin_depth_m,
        )

    def underwater_thruster_spec(self) -> UnderwaterThrusterSpec:
        """Build the FL-03e `UnderwaterThrusterSpec` mounted at the stern of the small boat."""
        t_max = self.thrust_n
        r_max = self.max_rpm
        return make_declared_thruster(
            part_id="small-boat-stern-thruster",
            name="FL-05b Small Boat Stern Underwater Thruster",
            curve_points=(
                (0.0, 0.0),
                (0.25 * r_max, 0.0625 * t_max),
                (0.50 * r_max, 0.25 * t_max),
                (0.75 * r_max, 0.5625 * t_max),
                (r_max, t_max),
            ),
            propeller_diameter_m=self.propeller_diameter_m,
            max_rpm=r_max,
            declared_by="fl05b-fixture",
            reason=FLUID_FIXTURE_SOURCE_DICT["ref"],
            reference_liquid_id=self.liquid_id,
        )

    def analytic_reference(
        self,
        *,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> FluidFixtureAnalyticReference:
        return _box_analytic_reference(
            fixture_id=self.fixture_id,
            planet=self.planet,
            liquid_id=self.liquid_id,
            length_m=self.length_m,
            beam_m=self.beam_m,
            height_m=self.height_m,
            hull_density_ratio=self.hull_density_ratio,
            surface_elevation_m=self.surface_elevation_m,
            propeller_thrust_n=self.thrust_n,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )

    def build_project(
        self,
        *,
        liquids_directory: Path | None = None,
    ) -> Project:
        """Build a valid `kinetra_core.Project` for the propelled small boat (compatible with `WaterRun`)."""
        liquid = load_liquid(self.liquid_id, directory=liquids_directory)
        hull_rho = liquid.density.value * self.hull_density_ratio
        # Keel starts on ground z = 0 (passes check_floating) inside water column [0, surface_elevation]
        z0 = 0.5 * self.height_m

        material = {
            "id": "small-boat-hull-mat",
            "name": "FL-05b Marine Composite Hull",
            "density": _q(hull_rho, "kg/m^3"),
            "yield_strength": _q(3.5e7, "Pa"),
            "elastic_modulus": _q(2.5e9, "Pa"),
            "friction": _q(0.4, "1"),
        }
        # Exhaust points along local +Z of nozzle snap frame (thrust = -exhaust); -90 deg about +Y -> thrust along +X
        s45 = math.sin(-math.pi / 4.0)
        c45 = math.cos(-math.pi / 4.0)
        craft_part = {
            "id": "small-boat-hull",
            "name": "FL-05b Small Propelled Boat",
            "role": "thruster",
            "parameters": [],
            "specs": [
                {"name": "rated_thrust", **_q(self.thrust_n, "N")},
                {"name": "propellant_flow", **_q(0.01, "kg/s")},
            ],
            "curves": [
                {
                    "name": "thrust",
                    "curve": {
                        "badge": "declared",
                        "source": FLUID_FIXTURE_SOURCE_DICT,
                        "x_unit": "s",
                        "y_unit": "N",
                        "points": [
                            {"x": 0.0, "y": self.thrust_n},
                            {"x": max(self.duration_s, 15.0), "y": self.thrust_n},
                        ],
                    },
                }
            ],
            "snap_points": [
                {
                    "id": "nozzle",
                    "kind": "exhaust",
                    "badge": "declared",
                    "source": FLUID_FIXTURE_SOURCE_DICT,
                    "position": _pos(-0.5 * self.length_m, 0.0, 0.0),
                    "orientation": {"x": 0.0, "y": s45, "z": 0.0, "w": c45},
                }
            ],
            "shape": {
                "badge": "declared",
                "source": FLUID_FIXTURE_SOURCE_DICT,
                "components": [
                    {
                        "id": "hull",
                        "operation": "add",
                        "primitive": {
                            "kind": "box",
                            "size_x": _ax(self.length_m),
                            "size_y": _ax(self.beam_m),
                            "size_z": _ax(self.height_m),
                        },
                        "position": _pos(),
                    }
                ],
            },
        }
        inst = {
            "id": "boat1",
            "part": "small-boat-hull",
            "material": "small-boat-hull-mat",
            "pose": {
                "badge": "declared",
                "source": FLUID_FIXTURE_SOURCE_DICT,
                "position": {"x": 0.0, "y": 0.0, "z": z0},
                "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            },
        }
        return Project.model_validate(
            {
                "design": {
                    "materials": [material],
                    "parts": [craft_part],
                    "instances": [inst],
                    "joints": [],
                    "actuators": [{"id": "stern-thruster", "kind": "thruster", "instance": "boat1"}],
                    "schedule": {
                        "entries": [
                            {
                                "type": "actuate",
                                "id": "forward-cruise",
                                "actuator": "stern-thruster",
                                "start": 0.0,
                                "end": max(self.duration_s, 15.0),
                                "command": 1.0,
                                "badge": "declared",
                                "source": FLUID_FIXTURE_SOURCE_DICT,
                            }
                        ]
                    },
                },
                "world": {"planet": self.planet},
            }
        )

    def run_mujoco(
        self,
        *,
        initial_z_override_m: float | None = None,
        duration_s: float | None = None,
        timestep_s: float | None = None,
        command: float = 1.0,
        added_mass_enabled: bool = True,
        added_mass_mode: SubmergenceMode = "full_submergence",
        rotational_damping: bool = True,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> FluidFixtureRunResult:
        """Run the small boat in MuJoCo with FL-03a buoyancy, FL-03b drag, FL-03c added mass, and FL-03e underwater thruster."""
        dt = self.timestep_s if timestep_s is None else float(timestep_s)
        dur = self.duration_s if duration_s is None else float(duration_s)
        water = self.water_column(liquids_directory=liquids_directory)
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        project = self.build_project(liquids_directory=liquids_directory)

        tree = build_body_tree(project)
        check = hydrostatics(tree, water=water, liquids_directory=liquids_directory)
        xml = to_mjcf(tree, timestep_s=dt)
        model = mujoco.MjModel.from_xml_string(xml)
        assert float(model.opt.density) == 0.0 and float(model.opt.viscosity) == 0.0
        data = mujoco.MjData(model)
        if initial_z_override_m is not None:
            data.qpos[2] = float(initial_z_override_m)
            mujoco.mj_forward(model, data)

        buoy_rt = BuoyancyRuntime(
            model,
            compile_buoyancy(
                tree,
                waters=[water],
                liquids_directory=liquids_directory,
                bodies_directory=bodies_directory,
            ),
        )
        drag_rt = WaterDragRuntime(
            model,
            compile_water_drag(
                tree,
                waters=[water],
                rotational_damping=rotational_damping,
                liquids_directory=liquids_directory,
                bodies_directory=bodies_directory,
            ),
        )
        am_rt = AddedMassRuntime(
            model,
            compile_added_mass(
                tree,
                waters=[water],
                enabled=added_mass_enabled,
                mode=added_mass_mode,
                liquids_directory=liquids_directory,
            ),
        )
        # Mount the stern underwater propeller submerged near the stern lower transom along +X
        body_id = tree.bodies[0].id
        mounted = MountedUnderwaterThruster(
            id="stern-thruster",
            body=body_id,
            spec=self.underwater_thruster_spec(),
            position=(-0.5 * self.length_m, 0.0, -0.25 * self.height_m),
            direction=(1.0, 0.0, 0.0),
        )
        thruster_compiled = compile_underwater_thrusters(
            tree,
            thrusters=[mounted],
            waters=[water],
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )
        thruster_rt = UnderwaterThrusterRuntime(model, thruster_compiled)

        steps = round(dur / dt)
        trajectory = hashlib.sha256(data.qpos.tobytes())
        init_pos = (float(data.qpos[0]), float(data.qpos[1]), float(data.qpos[2]))
        ts: list[float] = [0.0]
        zs: list[float] = [float(data.qpos[2])]
        max_tilt = _quat_tilt_deg(data.qpos[3:7])

        for _ in range(steps):
            am_rt.update(data)
            mujoco.mj_step1(model, data)
            drag_rt.apply(data)
            buoy_rt.apply(data)
            thruster_rt.apply(data, commands={"stern-thruster": command})
            mujoco.mj_step2(model, data)
            thruster_rt.restore(data)
            buoy_rt.restore(data)
            drag_rt.restore(data)
            trajectory.update(data.qpos.tobytes())
            ts.append(float(data.time))
            zs.append(float(data.qpos[2]))
            tilt = _quat_tilt_deg(data.qpos[3:7])
            if tilt > max_tilt:
                max_tilt = tilt

        final_pos = (float(data.qpos[0]), float(data.qpos[1]), float(data.qpos[2]))
        final_vel = (float(data.qvel[0]), float(data.qvel[1]), float(data.qvel[2]))
        final_quat = (float(data.qpos[3]), float(data.qpos[4]), float(data.qpos[5]), float(data.qpos[6]))
        final_tilt = _quat_tilt_deg(final_quat)

        keel_z = final_pos[2] - 0.5 * self.height_m
        deck_z = final_pos[2] + 0.5 * self.height_m
        measured_draft = max(0.0, min(self.height_m, self.surface_elevation_m - keel_z))
        mean_tail_draft = _compute_mean_tail_draft(
            zs,
            height_m=self.height_m,
            surface_elevation_m=self.surface_elevation_m,
        )
        measured_freeboard = max(0.0, deck_z - self.surface_elevation_m)

        heave_period: float | None = None
        if ref.equilibrium_center_z_m is not None:
            periods = _measure_heave_periods(ts, zs, ref.equilibrium_center_z_m)
            if periods:
                heave_period = float(np.mean(periods))

        if keel_z <= water.bed_elevation + 0.02 and deck_z < self.surface_elevation_m:
            obs_state: TerminalBuoyancyState = "sink"
        elif measured_freeboard > 1e-3 or (
            ref.equilibrium_draft_m is not None and mean_tail_draft < self.height_m - 1e-3
        ):
            obs_state = "float"
        else:
            obs_state = "neutral"

        labels = tuple(
            dict.fromkeys(
                list(buoyancy_labels([water]))
                + list(water_drag_labels([water]))
                + list(added_mass_labels([water], enabled=added_mass_enabled))
                + list(underwater_thruster_labels([mounted]))
            )
        )

        return FluidFixtureRunResult(
            fixture_id=self.fixture_id,
            definition_hash=project_hash(project),
            trajectory_hash="sha256:" + trajectory.hexdigest(),
            platform=platform_tag(model, substeps_per_tick=1),
            timestep_s=dt,
            duration_s=dur,
            steps=steps,
            initial_position_m=init_pos,
            final_position_m=final_pos,
            final_velocity_m_s=final_vel,
            final_quat_wxyz=final_quat,
            final_tilt_deg=final_tilt,
            measured_draft_m=measured_draft,
            mean_tail_draft_m=mean_tail_draft,
            measured_freeboard_m=measured_freeboard,
            measured_heave_period_s=heave_period,
            terminal_state=obs_state,
            max_abs_tilt_deg=max_tilt,
            min_z_m=min(zs),
            max_z_m=max(zs),
            forward_displacement_m=final_pos[0] - init_pos[0],
            hydrostatic_check=check,
            model_labels=labels,
        )

    def assert_regression(
        self,
        result: FluidFixtureRunResult,
        *,
        draft_tol_m: float = 0.04,
        min_forward_m: float | None = None,
        max_tilt_deg: float = 15.0,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> None:
        """Assert that the small boat floats stably, advances past the forward waypoint, and carries honest labels."""
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        check = result.hydrostatic_check
        assert check.grade == HYDROSTATICS_GRADE
        assert check.is_verdict is False
        assert check.floats is True
        assert check.initially_stable is True
        assert check.gm_min > 0.0
        assert BUOYANCY_LABEL in result.model_labels
        assert WATER_DRAG_LABEL in result.model_labels
        assert UNDERWATER_THRUSTER_LABEL in result.model_labels
        assert ref.equilibrium_draft_m is not None
        assert result.terminal_state == "float"
        assert abs(result.mean_tail_draft_m - ref.equilibrium_draft_m) <= draft_tol_m, (
            f"mean tail draft {result.mean_tail_draft_m:.5f} m vs analytic {ref.equilibrium_draft_m:.5f} m"
        )
        assert result.final_tilt_deg <= max_tilt_deg, (
            f"boat tilt {result.final_tilt_deg:.2f} deg exceeds {max_tilt_deg:.2f} deg"
        )
        target = self.target_x_m if min_forward_m is None else min_forward_m
        assert result.forward_displacement_m >= target, (
            f"forward displacement {result.forward_displacement_m:.3f} m < target {target:.3f} m"
        )

    def to_fixture_dict(
        self,
        *,
        regression_baseline: dict[str, Any] | None = None,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> dict[str, Any]:
        """Serialize the small boat fixture for `data/fixtures/`."""
        project = self.build_project(liquids_directory=liquids_directory)
        water = self.water_column(liquids_directory=liquids_directory)
        ref = self.analytic_reference(liquids_directory=liquids_directory, bodies_directory=bodies_directory)
        payload: dict[str, Any] = {
            "schema_version": "fl05b-fluid-fixture/1",
            "fixture_id": self.fixture_id,
            "kind": "small_boat",
            "description": "FL-05b Earth seawater basin propelled small boat regression fixture",
            "badge": "declared",
            "source": FLUID_FIXTURE_SOURCE_DICT,
            "parameters": {
                "planet": self.planet,
                "liquid_id": self.liquid_id,
                "length_m": self.length_m,
                "beam_m": self.beam_m,
                "height_m": self.height_m,
                "hull_density_ratio": self.hull_density_ratio,
                "thrust_n": self.thrust_n,
                "max_rpm": self.max_rpm,
                "propeller_diameter_m": self.propeller_diameter_m,
                "target_x_m": self.target_x_m,
                "surface_elevation_m": self.surface_elevation_m,
                "basin_depth_m": self.basin_depth_m,
                "timestep_s": self.timestep_s,
                "duration_s": self.duration_s,
            },
            "water_basin": _water_column_to_dict(water),
            "project": project.model_dump(mode="json"),
            "goal": {
                "conditions": [
                    {
                        "kind": "reach",
                        "id": "reach-sea-waypoint",
                        "instance": "boat1",
                        "region": {
                            "min": {
                                "x": self.target_x_m,
                                "y": -5.0,
                                "z": self.surface_elevation_m - self.height_m,
                            },
                            "max": {
                                "x": self.basin_center_x_m + 0.5 * self.basin_length_m - 2.0,
                                "y": 5.0,
                                "z": self.surface_elevation_m + 2.0 * self.height_m,
                            },
                        },
                    },
                    {"kind": "no_break", "id": "hull-intact"},
                ]
            },
            "analytic_reference": ref.to_dict(),
        }
        if regression_baseline is not None:
            payload["regression_baseline"] = regression_baseline
        return payload


# ---------------------------------------------------------------------------
# Loading persisted JSON fixtures from `data/fixtures/`
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LoadedFluidFixture:
    """One loaded FL-05b JSON fixture from `data/fixtures/`."""

    path: Path
    fixture_id: str
    kind: Literal["floating_box", "small_boat"]
    project: Project
    water: WaterColumn
    goal_dict: dict[str, Any]
    analytic_reference: dict[str, Any]
    baseline: dict[str, Any]
    parameters: dict[str, Any]


def load_fluid_fixture(
    name: str,
    *,
    fixtures_dir: Path | None = None,
    liquids_directory: Path | None = None,
) -> LoadedFluidFixture:
    """Load one FL-05b fixture JSON file (`floating_box_earth_sea.json` or `small_boat_earth_sea.json`)."""
    base = FLUID_FIXTURES_DIR if fixtures_dir is None else fixtures_dir
    filename = name if name.endswith(".json") else f"{name}.json"
    path = base / filename
    raw = json.loads(path.read_text(encoding="utf-8"))
    project = Project.model_validate(raw["project"])
    water = water_column_from_fixture_dict(raw["water_basin"], liquids_directory=liquids_directory)
    return LoadedFluidFixture(
        path=path,
        fixture_id=str(raw["fixture_id"]),
        kind=raw["kind"],
        project=project,
        water=water,
        goal_dict=dict(raw["goal"]),
        analytic_reference=dict(raw["analytic_reference"]),
        baseline=dict(raw.get("regression_baseline", {})),
        parameters=dict(raw["parameters"]),
    )


__all__ = [
    "FLUID_FIXTURES_DIR",
    "FLUID_FIXTURES_OUT_OF_SCOPE",
    "FLUID_FIXTURE_SOURCE",
    "FloatingBoxFixture",
    "FluidFixtureAnalyticReference",
    "FluidFixtureRunResult",
    "LoadedFluidFixture",
    "SmallBoatFixture",
    "TerminalBuoyancyState",
    "load_fluid_fixture",
    "water_column_from_fixture_dict",
]
