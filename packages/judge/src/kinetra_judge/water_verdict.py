"""Water-environment Monte Carlo verdict, fluid sensitivity, L0 hydrostatics precheck, and demo builder (FL-05).

    run_water_verdict(project, goal, waters=..., n=, seed=, duration_s=, project_id=, revision=) -> WaterVerdictReport
    run_water_sensitivity(project, goal, waters=..., n=, seed=, duration_s=, project_id=, revision=) -> WaterSensitivityReport
    build_floating_craft_demo(...) -> WaterDemoBundle
    build_floating_box_demo(...) -> WaterDemoBundle

**Why a dedicated water verdict runner (FL-05 / FL-05a / FL-05b).**
`kinetra_judge.mc.run_verdict` steps `PreviewRun` on dry planets (gravity + air drag + contacts + thrust + drives).
In water scenes, four fluid subsystems from `kinetra_engine.fluid` govern the physics and pre-run diagnostics:

1. **L0 hydrostatics precheck (`fluid/hydrostatics.py`, FL-03d):** analytic floatation, equilibrium draft, reserve
   buoyancy, CoG/CoB, and metacentric height `GM = KB + BM - KG` before any simulation tick. Explicitly marked
   `grade = "L0"` and `is_verdict = False`; never treated as a verdict.
2. **Hydrostatic buoyancy (`fluid/buoyancy.py`, FL-03a):** exact submerged volume and center of buoyancy per collision
   proxy geom against each `WaterColumn`, applying `F_b = (0, 0, rho_w * g * V_sub)` and `tau_b = (CoB - xipos) x F_b`.
3. **Submerged hydrodynamic drag & rotational damping (`fluid/water_drag.py`, FL-03b):** lumped quadratic drag with
   submerged-fraction effective density `rho_eff = phi_air * rho_air + sum_w (phi_w * rho_w)` and optional submerged
   rotational damping torque, scaled by the sampled `fluid_drag_scale` assumption.
4. **Added mass (`fluid/added_mass.py`, FL-03c):** inertia augmentation + gravity compensation
   (`body_mass = m_0 + m_a`, `body_gravcomp = 1 - (1 - g_0) * m_0 / (m_0 + m_a)`) updated before `mj_step1`,
   scaled by the sampled `fluid_added_mass_scale` assumption.

**Step contract (FL-01, `docs/research/fluids/mujoco-water.md` 7.1–7.3).**
MuJoCo's built-in global medium (`opt.density`, `opt.viscosity`) stays 0. For each internal step of a water run:

    drives.apply -> thrust.begin_step -> added_mass.update -> mj_step1 ->
    water_drag.apply -> buoyancy.apply -> mj_step2 ->
    buoyancy.restore -> water_drag.restore -> thrust.end_step

All liquid densities are loaded from `kinetra_core.load_liquid` (or explicit user-declared `WaterColumn` density),
and planet constants (`gravity`, `atmosphere_density`, `ground_friction`) are loaded from `kinetra_core.load_body` —
no gravity or liquid-density literals exist anywhere in code.

**Fluid assumption rows & Monte Carlo / OAT sensitivity (FL-05a).**
When water bodies are present, `water_verdict_assumptions(...)` provides explicit `Assumption` rows with V5 `Badge`
and `Source` provenance:
- `fluid_liquid_density` [kg/m^3]: liquid density distribution (default uniform around the reference liquid's cited
  density, or user-specified distribution / scale spread).
- `fluid_drag_scale` [1]: dimensionless multiplier on hydrodynamic drag areas (`C_d * A`), default uniform `[0.75, 1.25]`
  (`Badge.ESTIMATE`) reflecting lumped drag-coefficient uncertainty.
- `fluid_added_mass_scale` [1]: dimensionless multiplier on shape added-mass coefficients (`C_a`), default uniform
  `[0.75, 1.25]` (`Badge.ESTIMATE`) when added mass is enabled (fixed at `0.0` when disabled).

Each Monte Carlo sample draws from its own deterministic RNG stream `derive_seed(seed, "assumption", key)` via
`kinetra_judge.mc.monte_carlo` (same `Verdict` contract: `p_success`, Wilson 95% CI, `PlatformTag`, `sampled_values`,
`not_applied`). `run_water_sensitivity` performs J-03-style one-at-a-time 5%/95% quantile counterfactuals using common
random numbers so fluid assumptions appear in the sensitivity ranking alongside project and planet assumptions.

**Explicit approximation labels & out-of-model disclosures (V1, FL-04b).**
Every water run's `RunStarted.model_labels` and every `WaterVerdictReport` carry:
- `BUOYANCY_LABEL` (`"근사: 부력(프록시의 잠긴 부피)"`)
- `WATER_DRAG_LABEL` (`"근사: 수중 항력(집중 계수)"`)
- `ADDED_MASS_LABEL` (`"근사: 부가질량(형상 계수, 완전 잠김 기준)"`, when added mass is enabled)
- `WATER_FLUID_APPROXIMATION_LABEL`, `WATER_HYDROSTATICS_PRECHECK_LABEL`, and `WATER_OUT_OF_MODEL_LABEL`
  listing `WATER_OUT_OF_SCOPE` (waves, wave-making resistance, hydrofoil lift, sloshing, cavitation, surface tension).
"""

from __future__ import annotations

import hashlib
import math
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, model_validator

from kinetra_core import (
    Assumption,
    AssumptionTable,
    Badge,
    BlockedOperation,
    Confidence,
    FixedDistribution,
    Frame,
    Project,
    Quantity,
    RunEnded,
    RunKind,
    RunStarted,
    Source,
    UniformDistribution,
    Unit,
    VerdictAssumptionTable,
    apply_assumption_values,
    check_frame,
    load_body,
    load_liquid,
    project_hash,
    require_complete,
    verdict_assumption_table,
)
from kinetra_core.break_window import BREAK_LOAD_WINDOW, MAX_TIMESTEP_S
from kinetra_engine.compiler import (
    BREAK_LABEL,
    BREAK_SUBSTEPS_PER_TICK,
    SEPARATION_LABEL,
    BreakWatch,
    DriveRuntime,
    SeparationSchedule,
    ThrustRun,
    TimestepSensitivity,
    breakable_joints,
    carry_state,
    model_labels,
    push_apart,
    release,
    separator_joints,
    to_mjcf,
)
from kinetra_engine.fluid.added_mass import (
    ADDED_MASS_LABEL,
    AddedMass,
    AddedMassRuntime,
    SubmergenceMode,
    added_mass_labels,
    compile_added_mass,
)
from kinetra_engine.fluid.buoyancy import (
    BUOYANCY_LABEL,
    Buoyancy,
    BuoyancyRuntime,
    WaterColumn,
    buoyancy_labels,
    compile_buoyancy,
    water_column_from_water_body,
)
from kinetra_engine.fluid.hydrostatics import (
    HYDROSTATICS_GRADE,
    HYDROSTATICS_GRADE_LABEL,
    HYDROSTATICS_LABEL,
    HYDROSTATICS_OUT_OF_SCOPE,
    HydrostaticCheck,
    hydrostatics,
)
from kinetra_engine.fluid.water_drag import (
    WATER_DRAG_LABEL,
    BodyWaterDrag,
    WaterDrag,
    WaterDragGeom,
    WaterDragRuntime,
    compile_water_drag,
    water_drag_labels,
)
from kinetra_engine.parts import PartCache
from kinetra_engine.run.contacts import ContactWatch
from kinetra_engine.run.failure_observations import FailureObservationWatch, sample_contact_forces
from kinetra_engine.run.platform_tag import platform_tag
from kinetra_engine.run.preview import (
    commands_at,
    compile_project,
    default_frame_every_ticks,
    end_tick,
    environment_labels,
)

from .goal import Goal
from .mc import (
    ENGINE_APPLIED,
    Verdict,
    _consumed_bindings,
    is_random,
    monte_carlo,
)
from .sensitivity import (
    SENSITIVITY_FLIP_LABEL,
    SENSITIVITY_LIMIT_LABEL,
    SENSITIVITY_METHOD,
    SENSITIVITY_METHOD_LABEL,
    SensitivityReport,
    SensitivityRow,
    SensitivityScenario,
    _pinned_table,
    _quantile,
    _row_order,
)

# ---------------------------------------------------------------------------
# Public constants, assumption keys, and honest approximation labels (V1/V5)
# ---------------------------------------------------------------------------

FLUID_LIQUID_DENSITY_KEY = "fluid_liquid_density"
FLUID_DRAG_SCALE_KEY = "fluid_drag_scale"
FLUID_ADDED_MASS_SCALE_KEY = "fluid_added_mass_scale"

FLUID_ASSUMPTION_KEYS: frozenset[str] = frozenset(
    {
        FLUID_LIQUID_DENSITY_KEY,
        FLUID_DRAG_SCALE_KEY,
        FLUID_ADDED_MASS_SCALE_KEY,
    }
)
"""Machine keys of the fluid uncertainty rows injected into a water verdict's assumption table."""

WATER_OUT_OF_SCOPE: tuple[str, ...] = HYDROSTATICS_OUT_OF_SCOPE
"""Fluid phenomena explicitly NOT modelled in S2 real-time water verdicts (FL-04b / FL-03d)."""

WATER_OUT_OF_MODEL_LABEL = (
    "이 모델이 보지 않는 것(유체): " + ", ".join(WATER_OUT_OF_SCOPE)
)
"""Explicit exclusion notice carried on every water verdict report (FL-04b)."""

WATER_HYDROSTATICS_PRECHECK_LABEL = (
    f"{HYDROSTATICS_LABEL}: 실행 전 참고치이며 시뮬레이션 판정(p_success)을 대체하지 않는다"
)
"""Explicit separation label ensuring the L0 hydrostatics precheck is never mistaken for a verdict."""

WATER_FLUID_APPROXIMATION_LABEL = (
    "근사: 수중 힘은 평면 수면 가정 아래 프록시 부력·집중 수중 항력·형상 부가질량으로 계산하며 CFD·입자 유체와 다르다"
)

_UNSTABLE = (
    mujoco.mjtWarning.mjWARN_BADQPOS,
    mujoco.mjtWarning.mjWARN_BADQVEL,
    mujoco.mjtWarning.mjWARN_BADQACC,
)

_FLUID_ASSUMPTION_SRC = Source(
    ref=(
        "S2 lumped hydrodynamic model uncertainty bounds for Monte Carlo sensitivity over water scenes "
        "(flat free surface, proxy submerged volume, lumped C_d, shape C_a); accessed 2026-12-08"
    ),
    locator="packages/judge/src/kinetra_judge/water_verdict.py (FL-05a default fluid assumption spreads)",
)


# ---------------------------------------------------------------------------
# Fluid configuration & assumption-table construction (FL-05a)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class WaterVerdictConfig:
    """Configuration for fluid physics and fluid uncertainty spreads in a water verdict.

    All spreads are relative half-widths around the nominal value (e.g. `0.25` -> uniform `[0.75, 1.25]`):
    - `liquid_density_rel_spread`: relative spread on the reference liquid density [1] (default `0.02`, ±2%
      representing temperature/salinity variation not modelled explicitly; `0.0` fixes density).
    - `drag_scale_rel_spread`: relative spread on lumped hydrodynamic drag multiplier [1] (default `0.25`, ±25%).
    - `added_mass_scale_rel_spread`: relative spread on shape added-mass multiplier [1] (default `0.25`, ±25%).
    - `added_mass_enabled`: whether FL-03c inertia augmentation is active (default `True`).
    - `added_mass_mode`: `"full_submergence"` (default FL-03c) or `"submerged_volume"`.
    - `rotational_damping`: whether FL-03b submerged rotational damping torque is active (default `True`).
    - `timestep_s`: optional public integration step [s] in `(0, MAX_TIMESTEP_S]`.
    """

    liquid_density_rel_spread: float = 0.02
    drag_scale_rel_spread: float = 0.25
    added_mass_scale_rel_spread: float = 0.25
    added_mass_enabled: bool = True
    added_mass_mode: SubmergenceMode = "full_submergence"
    rotational_damping: bool = True
    timestep_s: float | None = None

    def __post_init__(self) -> None:
        for name, val in (
            ("liquid_density_rel_spread", self.liquid_density_rel_spread),
            ("drag_scale_rel_spread", self.drag_scale_rel_spread),
            ("added_mass_scale_rel_spread", self.added_mass_scale_rel_spread),
        ):
            if not (math.isfinite(val) and 0.0 <= val < 1.0):
                raise ValueError(f"{name} must be finite and in [0, 1), got {val}")
        if self.added_mass_mode not in ("full_submergence", "submerged_volume"):
            raise ValueError(f"unsupported added_mass_mode {self.added_mass_mode!r}")
        if self.timestep_s is not None and not (0.0 < self.timestep_s <= MAX_TIMESTEP_S):
            raise ValueError(f"timestep_s must be in (0, {MAX_TIMESTEP_S}], got {self.timestep_s}")


def resolve_water_columns(
    waters: Sequence[WaterColumn | Any],
    *,
    liquids_directory: Path | None = None,
) -> tuple[WaterColumn, ...]:
    """Normalize `WaterColumn` or `WaterBody`-like entries into validated `WaterColumn` instances."""
    resolved: list[WaterColumn] = []
    for w in waters:
        if isinstance(w, WaterColumn):
            resolved.append(w)
        else:
            resolved.append(water_column_from_water_body(w, liquids_directory=liquids_directory))
    return tuple(resolved)


def _scale_water_columns(
    waters: tuple[WaterColumn, ...],
    *,
    primary_density: float | None,
) -> tuple[WaterColumn, ...]:
    """Return `waters` scaled proportionally when a Monte Carlo sample draws `fluid_liquid_density`."""
    if not waters or primary_density is None:
        return waters
    base_rho = waters[0].density
    if base_rho <= 0.0 or math.isclose(primary_density, base_rho, rel_tol=1e-15, abs_tol=0.0):
        return waters
    ratio = primary_density / base_rho
    return tuple(
        WaterColumn(
            id=w.id,
            liquid_id=w.liquid_id,
            density=w.density * ratio,
            x=w.x,
            y=w.y,
            yaw=w.yaw,
            length=w.length,
            width=w.width,
            surface_elevation=w.surface_elevation,
            depth=w.depth,
        )
        for w in waters
    )


def _scale_water_drag(water_drag: WaterDrag, scale: float) -> WaterDrag:
    """Return a `WaterDrag` whose per-geom lumped drag areas are multiplied by `scale` (>= 0)."""
    if not (math.isfinite(scale) and scale >= 0.0):
        raise ValueError(f"fluid_drag_scale must be finite and >= 0, got {scale}")
    if math.isclose(scale, 1.0, rel_tol=1e-15, abs_tol=0.0):
        return water_drag
    scaled_bodies = tuple(
        BodyWaterDrag(
            body=b.body,
            geoms=tuple(
                WaterDragGeom(
                    geom=g.geom,
                    drag_area=g.drag_area * scale,
                    total_volume=g.total_volume,
                    char_radius=g.char_radius,
                )
                for g in b.geoms
            ),
        )
        for b in water_drag.bodies
    )
    return WaterDrag(
        bodies=scaled_bodies,
        waters=water_drag.waters,
        atmosphere_density=water_drag.atmosphere_density,
        planet=water_drag.planet,
        medium_density=water_drag.medium_density,
        rotational_damping=water_drag.rotational_damping,
    )


def fluid_model_labels(
    waters: Sequence[Any],
    *,
    added_mass_enabled: bool = True,
) -> tuple[str, ...]:
    """Ordered fluid approximation labels emitted whenever a run has water bodies (FL-03a/b/c, FL-04b)."""
    if not waters:
        return ()
    labels: list[str] = []
    labels.extend(buoyancy_labels(waters))
    labels.extend(water_drag_labels(waters))
    labels.extend(added_mass_labels(waters, enabled=added_mass_enabled))
    return tuple(dict.fromkeys(labels))


def water_verdict_assumptions(
    waters: Sequence[WaterColumn | Any],
    *,
    config: WaterVerdictConfig | None = None,
    liquids_directory: Path | None = None,
) -> tuple[Assumption, ...]:
    """Build fluid `Assumption` rows (with V5 badges & sources) for Monte Carlo and sensitivity analysis.

    Returns `()` when `waters` is empty. Otherwise returns:
    1. `fluid_liquid_density` [kg/m^3] — nominal from `load_liquid(waters[0].liquid_id)` (cited) or declared
       density on custom liquids, with uniform spread `±config.liquid_density_rel_spread` (or fixed if 0).
    2. `fluid_drag_scale` [1] — nominal `1.0` (`Badge.ESTIMATE`), uniform `1 ± config.drag_scale_rel_spread`.
    3. `fluid_added_mass_scale` [1] — nominal `1.0` (`Badge.ESTIMATE`) when `added_mass_enabled=True` with uniform
       `1 ± config.added_mass_scale_rel_spread`, or fixed `0.0` when `added_mass_enabled=False`.
    """
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    if not columns:
        return ()
    cfg = config or WaterVerdictConfig()
    primary = columns[0]

    density_qty: Quantity
    try:
        ref_liq = load_liquid(primary.liquid_id, directory=liquids_directory)
        if math.isclose(ref_liq.density.value, primary.density, rel_tol=1e-9):
            density_qty = Quantity(
                value=ref_liq.density.value,
                unit=Unit.KG_PER_M3,
                badge=ref_liq.density.badge,
                source=ref_liq.density.source,
            )
            density_conf = Confidence.HIGH if ref_liq.density.badge is Badge.CITE else Confidence.MED
        else:
            density_qty = Quantity(
                value=primary.density,
                unit=Unit.KG_PER_M3,
                badge=Badge.DECLARED,
                source=Source(
                    ref=f"User-declared liquid density for water column {primary.id!r} ({primary.liquid_id!r}); accessed 2026-12-08",
                    locator=f"WaterColumn({primary.id!r}).density",
                ),
            )
            density_conf = Confidence.MED
    except (KeyError, FileNotFoundError):
        density_qty = Quantity(
            value=primary.density,
            unit=Unit.KG_PER_M3,
            badge=Badge.DECLARED,
            source=Source(
                ref=f"User-declared liquid {primary.liquid_id!r} density for water column {primary.id!r}; accessed 2026-12-08",
                locator=f"WaterColumn({primary.id!r}).density",
            ),
        )
        density_conf = Confidence.LOW

    if cfg.liquid_density_rel_spread > 0.0:
        rho_dist: FixedDistribution | UniformDistribution = UniformDistribution(
            kind="uniform",
            low=density_qty.value * (1.0 - cfg.liquid_density_rel_spread),
            high=density_qty.value * (1.0 + cfg.liquid_density_rel_spread),
            badge=Badge.ESTIMATE,
            source=_FLUID_ASSUMPTION_SRC,
        )
    else:
        rho_dist = FixedDistribution(kind="fixed")

    rho_row = Assumption(
        key=FLUID_LIQUID_DENSITY_KEY,
        label=f"액체 밀도({primary.liquid_id})",
        value=density_qty,
        distribution=rho_dist,
        confidence=density_conf,
        editable=True,
    )

    if cfg.drag_scale_rel_spread > 0.0:
        drag_dist: FixedDistribution | UniformDistribution = UniformDistribution(
            kind="uniform",
            low=1.0 - cfg.drag_scale_rel_spread,
            high=1.0 + cfg.drag_scale_rel_spread,
            badge=Badge.ESTIMATE,
            source=_FLUID_ASSUMPTION_SRC,
        )
    else:
        drag_dist = FixedDistribution(kind="fixed")

    drag_row = Assumption(
        key=FLUID_DRAG_SCALE_KEY,
        label="수중 항력 계수 배율(집중 근사)",
        value=Quantity(
            value=1.0,
            unit=Unit.ONE,
            badge=Badge.ESTIMATE,
            source=_FLUID_ASSUMPTION_SRC,
        ),
        distribution=drag_dist,
        confidence=Confidence.LOW,
        editable=True,
    )

    if cfg.added_mass_enabled:
        if cfg.added_mass_scale_rel_spread > 0.0:
            am_dist: FixedDistribution | UniformDistribution = UniformDistribution(
                kind="uniform",
                low=1.0 - cfg.added_mass_scale_rel_spread,
                high=1.0 + cfg.added_mass_scale_rel_spread,
                badge=Badge.ESTIMATE,
                source=_FLUID_ASSUMPTION_SRC,
            )
        else:
            am_dist = FixedDistribution(kind="fixed")
        am_nominal = 1.0
    else:
        am_dist = FixedDistribution(kind="fixed")
        am_nominal = 0.0

    am_row = Assumption(
        key=FLUID_ADDED_MASS_SCALE_KEY,
        label="부가질량 계수 배율(형상 근사)",
        value=Quantity(
            value=am_nominal,
            unit=Unit.ONE,
            badge=Badge.ESTIMATE,
            source=_FLUID_ASSUMPTION_SRC,
        ),
        distribution=am_dist,
        confidence=Confidence.LOW,
        editable=True,
    )

    return (rho_row, drag_row, am_row)


def build_water_assumption_table(
    project: Project,
    waters: Sequence[WaterColumn | Any],
    *,
    config: WaterVerdictConfig | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> VerdictAssumptionTable:
    """Compose the `VerdictAssumptionTable` for a water verdict without mutating `project`.

    Starts from `verdict_assumption_table(project.assumptions, load_body(planet), project.design)` and
    appends any default fluid assumption rows from `water_verdict_assumptions(...)` whose keys are not
    already explicitly declared by the project's assumption table (so callers can override fluid spreads
    in `project.assumptions` if desired).
    """
    body = load_body(project.world.planet, directory=bodies_directory)
    base_table = verdict_assumption_table(project.assumptions, body, project.design)
    fluid_rows = water_verdict_assumptions(waters, config=config, liquids_directory=liquids_directory)
    if not fluid_rows:
        return base_table
    existing = {a.key for a in base_table.rows}
    extra = tuple(row for row in fluid_rows if row.key not in existing)
    if not extra:
        return base_table
    merged_project = AssumptionTable(assumptions=base_table.project.assumptions + extra)
    return base_table.model_copy(update={"project": merged_project})


# ---------------------------------------------------------------------------
# Real MuJoCo water run stream (buoyancy + water drag + added mass)
# ---------------------------------------------------------------------------


class WaterRun:
    """One real MuJoCo simulation run with FL-03a buoyancy, FL-03b water drag, and FL-03c added mass.

    Produces the exact `RunStarted` / `Frame` / `RunEnded` stream contract consumed by `evaluate_goal`
    and `monte_carlo`, while keeping MuJoCo's built-in global medium (`opt.density`, `opt.viscosity`) off
    and executing the FL-01 fixed step order:

        drives.apply -> thrust.begin_step -> added_mass.update -> mj_step1 ->
        water_drag.apply -> buoyancy.apply -> mj_step2 ->
        buoyancy.restore -> water_drag.restore -> thrust.end_step
    """

    def __init__(
        self,
        project: Project,
        waters: Sequence[WaterColumn | Any],
        *,
        run_id: str,
        project_id: str,
        revision: int,
        duration_s: float,
        seed: int = 0,
        kind: RunKind = RunKind.VERDICT_SAMPLE,
        frame_every_ticks: int | None = None,
        cache: PartCache | None = None,
        ground_friction: float | None = None,
        assumption_values: Mapping[str, float] | None = None,
        timestep_s: float | None = None,
        added_mass_enabled: bool = True,
        added_mass_mode: SubmergenceMode = "full_submergence",
        rotational_damping: bool = True,
        liquids_directory: Path | None = None,
        bodies_directory: Path | None = None,
    ) -> None:
        require_complete(project, BlockedOperation.RUN)
        timestep_s = MAX_TIMESTEP_S if timestep_s is None else timestep_s
        if not 0.0 < timestep_s <= MAX_TIMESTEP_S:
            raise ValueError(
                f"time step {timestep_s} s: a run's public time step is above 0 and at most {MAX_TIMESTEP_S} s"
            )

        base_waters = resolve_water_columns(waters, liquids_directory=liquids_directory)
        fluid_rho = (
            float(assumption_values[FLUID_LIQUID_DENSITY_KEY])
            if assumption_values is not None and FLUID_LIQUID_DENSITY_KEY in assumption_values
            else None
        )
        fluid_drag_scale = (
            float(assumption_values[FLUID_DRAG_SCALE_KEY])
            if assumption_values is not None and FLUID_DRAG_SCALE_KEY in assumption_values
            else 1.0
        )
        fluid_am_scale = (
            float(assumption_values[FLUID_ADDED_MASS_SCALE_KEY])
            if assumption_values is not None and FLUID_ADDED_MASS_SCALE_KEY in assumption_values
            else (1.0 if added_mass_enabled else 0.0)
        )
        effective_waters = _scale_water_columns(base_waters, primary_density=fluid_rho)

        compile_input = project if assumption_values is None else apply_assumption_values(project, assumption_values)
        has_breaks = any(j.break_threshold is not None for j in compile_input.design.joints)
        self._substeps = BREAK_SUBSTEPS_PER_TICK if has_breaks else 1
        self._timestep_s = timestep_s / self._substeps
        compiled = compile_project(compile_input, cache, ground_friction, self._timestep_s)
        self._ground_friction = ground_friction
        self.compiled = compiled
        self.waters = effective_waters
        self._added_mass_enabled = added_mass_enabled and fluid_am_scale > 0.0 and len(effective_waters) > 0
        self._added_mass_mode = added_mass_mode
        self._added_mass_scale = fluid_am_scale
        self._drag_scale = fluid_drag_scale
        self._rotational_damping = rotational_damping
        self._liquids_directory = liquids_directory
        self._bodies_directory = bodies_directory

        self.buoyancy: Buoyancy = compile_buoyancy(
            compiled.tree,
            effective_waters,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )
        base_water_drag: WaterDrag = compile_water_drag(
            compiled.tree,
            effective_waters,
            rotational_damping=rotational_damping,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )
        self.water_drag: WaterDrag = _scale_water_drag(base_water_drag, fluid_drag_scale)
        self.added_mass: AddedMass = compile_added_mass(
            compiled.tree,
            effective_waters,
            enabled=self._added_mass_enabled,
            mode=added_mass_mode,
            scale=fluid_am_scale if self._added_mass_enabled else 0.0,
            liquids_directory=liquids_directory,
        )

        model = compiled.model
        assert float(model.opt.density) == 0.0 and float(model.opt.viscosity) == 0.0
        self._model = model
        self.end_tick = end_tick(duration_s, timestep_s)
        tag = platform_tag(model, substeps_per_tick=self._substeps)
        bodies = compiled.tree.bodies
        self._body_ids = [b.id for b in bodies]
        self._follow(model)

        breakable = [BREAK_LABEL] if breakable_joints(compiled.tree) else []
        self._separators = separator_joints(compiled.tree.design)
        separable = [SEPARATION_LABEL] if self._separators else []
        fluid_labels = list(
            fluid_model_labels(effective_waters, added_mass_enabled=self._added_mass_enabled)
        )
        raw_labels = (
            [label.text for label in model_labels(compiled.tree)]
            + list(environment_labels(project, model))
            + breakable
            + separable
            + fluid_labels
        )
        deduped_labels = list(dict.fromkeys(raw_labels))

        self.started = RunStarted.model_validate(
            {
                "type": "run_started",
                "run_id": run_id,
                "kind": kind,
                "badge": "sim",
                "project_id": project_id,
                "revision": revision,
                "definition_hash": project_hash(project),
                "planet": project.world.planet,
                "seed": seed,
                "timestep_s": timestep_s,
                "frame_every_ticks": frame_every_ticks or default_frame_every_ticks(timestep_s),
                "bodies": [{"id": b.id, "instances": list(b.instances)} for b in bodies],
                "model_labels": deduped_labels,
                "platform": tag,
            }
        )
        self._iterated = False
        self._events: list[dict[str, Any]] = []
        self._separated: set[str] = set()

    def _follow(self, model: mujoco.MjModel) -> None:
        self._model = model
        self._rows = np.array(
            [mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b) for b in self._body_ids]
        )

    def _frame(self, data: mujoco.MjData, tick: int) -> Frame:
        mujoco.mj_kinematics(self._model, data)
        poses = [
            {
                "body": body,
                "position": {"x": float(p[0]), "y": float(p[1]), "z": float(p[2])},
                "orientation": {"x": float(q[1]), "y": float(q[2]), "z": float(q[3]), "w": float(q[0])},
            }
            for body, p, q in zip(self._body_ids, data.xpos[self._rows], data.xquat[self._rows])
        ]
        frame = Frame.model_validate(
            {
                "type": "frame",
                "run_id": self.started.run_id,
                "tick": tick,
                "sim_time_s": tick * self.started.timestep_s,
                "poses": poses,
                "events": self._events,
            }
        )
        self._events = []
        return frame

    def __iter__(self) -> Iterator[Frame | RunEnded]:
        if self._iterated:
            raise RuntimeError("a run is iterated once")
        self._iterated = True
        model, run, every = self._model, self.started, self.started.frame_every_ticks
        data = mujoco.MjData(model)
        tree, drive_spec = self.compiled.tree, self.compiled.drives
        drives = DriveRuntime(model, drive_spec)
        thrust = ThrustRun(self.compiled.thrust, model, data)
        buoy_rt = BuoyancyRuntime(model, self.buoyancy)
        drag_rt = WaterDragRuntime(model, self.water_drag)
        am_rt = AddedMassRuntime(model, self.added_mass)
        watch = BreakWatch(tree, model, BREAK_LOAD_WINDOW.value.value)
        sensitivity = TimestepSensitivity(model, public_timestep_s=run.timestep_s) if watch.joints else None
        schedule = SeparationSchedule(tree.design)
        contacts = ContactWatch(model)
        observations = FailureObservationWatch()
        design, dt = tree.design, run.timestep_s

        def released(joints: list[str]) -> None:
            nonlocal tree, drive_spec, model, data, buoy_rt, drag_rt, am_rt
            tree, drive_spec = release(tree, joints), drive_spec.without_joints(joints)
            new_model = mujoco.MjModel.from_xml_string(
                to_mjcf(tree, drives=drive_spec, ground_friction=self._ground_friction, timestep_s=self._timestep_s)
            )
            data = carry_state(model, data, new_model)
            model = new_model
            drives.rebind(model, drive_spec)
            thrust.rebind(model, data)
            buoy_rt.rebind(model)
            drag_rt.rebind(model)
            am_rt.rebind(model)
            watch.bind(tree, model)
            contacts.bind(model)
            self._follow(model)

        trajectory = hashlib.sha256(data.qpos.tobytes())
        last_good = data.qpos.copy()
        self._events.extend(contacts.events(model, data, 0))
        self._events.extend(observations.events(model, data, 0))
        frame = self._frame(data, 0)
        check_frame(run, frame, final=self.end_tick == 0)
        yield frame
        sent = 0

        for tick in range(1, self.end_tick + 1):
            asked = [(e.separator, e.id) for e in schedule.due((tick - 1) * dt)]
            held = {b.joint.id for b in tree.bodies if b.joint is not None}
            going = []
            for separator, entry in asked:
                if separator in self._separated:
                    continue
                self._separated.add(separator)
                sep = self._separators[separator]
                if sep.joint in held:
                    going.append((sep, entry))
            if going:
                released([sep.joint for sep, _ in going])
                for sep, entry in going:
                    push_apart(model, data, tree, sep)
                    self._events.append(
                        {
                            "kind": "separation",
                            "tick": tick,
                            "reason": "intended_separation",
                            "separator": sep.separator,
                            "joint": sep.joint,
                            "entry": entry,
                            "impulse": {"value": sep.impulse, "unit": "N*s"},
                        }
                    )
                last_good = data.qpos.copy()

            np.copyto(last_good, data.qpos)
            contact_forces = None
            thrust_step = None

            for substep in range(self._substeps):
                step_time = ((tick - 1) * self._substeps + substep) * self._timestep_s
                step_commands = commands_at(design, step_time)
                drives.apply(data, step_commands, self._timestep_s)
                thrust_step = thrust.begin_step(step_time)
                am_rt.update(data)
                mujoco.mj_step1(model, data)
                drag_rt.apply(data)
                buoy_rt.apply(data)
                mujoco.mj_step2(model, data)
                if substep == self._substeps - 1:
                    contact_forces = sample_contact_forces(model, data)
                over = watch.over(model, data)
                if sensitivity is not None and watch.joints:
                    sensitivity.observe(model, data)
                buoy_rt.restore(data)
                drag_rt.restore(data)
                if self.compiled.thrust.stores:
                    am_rt.restore()
                thrust.end_step()

                if any(data.warning[w].number for w in _UNSTABLE) or not np.isfinite(data.qpos).all():
                    good = tick - 1
                    if good != sent:
                        data.qpos[:] = last_good
                        frame = self._frame(data, good)
                        check_frame(run, frame, final=True)
                        yield frame
                    yield RunEnded.model_validate(
                        {
                            "type": "run_ended",
                            "run_id": run.run_id,
                            "last_tick": good,
                            "end": {"reason": "failed"},
                            "labels": self._labels(sensitivity),
                        }
                    )
                    return

                if over:
                    if sensitivity is not None:
                        sensitivity.observe_breaks(over)
                    broken = [o.joint for o in over]
                    released(broken)
                    last_good = data.qpos.copy()
                    self._events.extend(
                        {
                            "kind": "break",
                            "tick": tick,
                            "reason": "over_threshold",
                            "joint": o.joint,
                            "load": {"value": o.load, "unit": "N"},
                            "threshold": {"value": o.threshold, "unit": "N"},
                        }
                        for o in over
                    )

            self._events.extend(contacts.events(model, data, tick))
            self._events.extend(
                observations.events(
                    model,
                    data,
                    tick,
                    contact_forces=contact_forces,
                    motor_steps=drives.last_steps,
                    thrust_step=thrust_step,
                )
            )
            trajectory.update(data.qpos.tobytes())
            final = tick == self.end_tick
            if final or tick % every == 0:
                frame = self._frame(data, tick)
                check_frame(run, frame, final=final)
                sent = tick
                yield frame

        yield RunEnded.model_validate(
            {
                "type": "run_ended",
                "run_id": run.run_id,
                "last_tick": self.end_tick,
                "end": {
                    "reason": "completed",
                    "trajectory": {"hash": "sha256:" + trajectory.hexdigest(), "platform": run.platform},
                },
                "labels": self._labels(sensitivity),
            }
        )

    @staticmethod
    def _labels(sensitivity: TimestepSensitivity | None) -> list[str]:
        label = None if sensitivity is None else sensitivity.label()
        return [] if label is None else [label]


# ---------------------------------------------------------------------------
# Report models: L0 hydrostatics summary + MC verdict + fluid disclosures
# ---------------------------------------------------------------------------


class HydrostaticPrecheckSummary(BaseModel):
    """Serializable L0 pre-run hydrostatic check summary attached to a `WaterVerdictReport`.

    Explicitly marked `grade = "L0"` and `is_verdict = False` (V1 / FL-03d).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    grade: Literal["L0"] = HYDROSTATICS_GRADE
    grade_label: str = HYDROSTATICS_GRADE_LABEL
    model_label: str = HYDROSTATICS_LABEL
    is_verdict: Literal[False] = False
    liquid_id: str
    liquid_density: float
    mass: float
    total_volume: float
    mean_density: float
    density_ratio: float
    floats: bool
    initially_stable: bool
    status: str
    equilibrium_draft: float | None
    freeboard: float | None
    reserve_buoyancy_ratio: float
    kg: float
    kb: float
    gm_roll: float
    gm_pitch: float
    gm_min: float
    warning_codes: tuple[str, ...]
    warning_headlines: tuple[str, ...]
    out_of_scope: tuple[str, ...] = WATER_OUT_OF_SCOPE

    @classmethod
    def from_check(cls, check: HydrostaticCheck) -> "HydrostaticPrecheckSummary":
        return cls(
            liquid_id=check.liquid_id,
            liquid_density=check.liquid_density,
            mass=check.mass,
            total_volume=check.total_volume,
            mean_density=check.mean_density,
            density_ratio=check.density_ratio,
            floats=check.floats,
            initially_stable=check.initially_stable,
            status=check.status,
            equilibrium_draft=check.equilibrium_draft,
            freeboard=check.freeboard,
            reserve_buoyancy_ratio=check.reserve_buoyancy_ratio,
            kg=check.kg,
            kb=check.kb,
            gm_roll=check.gm_roll,
            gm_pitch=check.gm_pitch,
            gm_min=check.gm_min,
            warning_codes=tuple(w.code for w in check.warnings),
            warning_headlines=tuple(w.headline for w in check.warnings),
            out_of_scope=check.out_of_scope,
        )


class WaterVerdictReport(BaseModel):
    """Complete water-environment Monte Carlo verdict bundle (FL-05).

    Combines:
    - `verdict`: the standard `kinetra_judge.mc.Verdict` (`badge="sim"`, `p_success`, Wilson 95% CI,
      `PlatformTag`, `sampled`, `sampled_values`, `not_applied`, `model_labels`).
    - `hydrostatics`: the L0 pre-run hydrostatic floatation & initial stability check (`is_verdict=False`),
      or `None` when no water columns are present.
    - `assumptions`: the full verdict assumption table (planet + engine + project + fluid rows) with V5 badges.
    - `fluid_labels`: the active fluid approximation labels (`BUOYANCY_LABEL`, `WATER_DRAG_LABEL`,
      and `ADDED_MASS_LABEL` when added mass is enabled).
    - `out_of_scope`: fluid phenomena explicitly excluded from the S2 model.
    - `labels`: honest disclosure sentences combining the verdict, L0 precheck separation, and out-of-model list.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    verdict: Verdict
    hydrostatics: HydrostaticPrecheckSummary | None
    assumptions: tuple[Assumption, ...]
    fluid_labels: tuple[str, ...]
    out_of_scope: tuple[str, ...]
    added_mass_enabled: bool
    rotational_damping: bool
    water_ids: tuple[str, ...]
    labels: tuple[str, ...]

    @model_validator(mode="after")
    def _labels_honest(self) -> "WaterVerdictReport":
        if self.water_ids:
            if BUOYANCY_LABEL not in self.fluid_labels or BUOYANCY_LABEL not in self.verdict.model_labels:
                raise ValueError("water verdict must carry BUOYANCY_LABEL in fluid_labels and verdict.model_labels")
            if WATER_DRAG_LABEL not in self.fluid_labels or WATER_DRAG_LABEL not in self.verdict.model_labels:
                raise ValueError("water verdict must carry WATER_DRAG_LABEL in fluid_labels and verdict.model_labels")
            if self.added_mass_enabled:
                if ADDED_MASS_LABEL not in self.fluid_labels or ADDED_MASS_LABEL not in self.verdict.model_labels:
                    raise ValueError("water verdict with added mass must carry ADDED_MASS_LABEL")
            if self.hydrostatics is None:
                raise ValueError("water verdict with water bodies must include L0 hydrostatics precheck")
            if self.hydrostatics.is_verdict is not False:
                raise ValueError("L0 hydrostatics precheck is never a verdict")
            if not self.out_of_scope:
                raise ValueError("water verdict must disclose out_of_scope fluid phenomena")
        return self


class WaterSensitivityReport(BaseModel):
    """Water-environment one-at-a-time sensitivity report wrapping `SensitivityReport` + L0 hydrostatics (FL-05a)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    sensitivity: SensitivityReport
    hydrostatics: HydrostaticPrecheckSummary | None
    fluid_labels: tuple[str, ...]
    out_of_scope: tuple[str, ...]
    water_ids: tuple[str, ...]


# ---------------------------------------------------------------------------
# Internal MC execution on water & public verdict / sensitivity entry points
# ---------------------------------------------------------------------------


def _water_applied_keys(
    project: Project,
    waters: tuple[WaterColumn, ...],
    *,
    added_mass_enabled: bool,
) -> set[str]:
    keys = set(ENGINE_APPLIED) | {a.key for a in project.assumptions.assumptions if a.binding is not None}
    if waters:
        keys.add(FLUID_LIQUID_DENSITY_KEY)
        keys.add(FLUID_DRAG_SCALE_KEY)
        if added_mass_enabled:
            keys.add(FLUID_ADDED_MASS_SCALE_KEY)
    return keys


def _run_water_verdict_table(
    project: Project,
    goal: Goal,
    waters: tuple[WaterColumn, ...],
    table: VerdictAssumptionTable,
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    config: WaterVerdictConfig,
    cache: PartCache | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> Verdict:
    fluid_applied = (
        ({FLUID_LIQUID_DENSITY_KEY, FLUID_DRAG_SCALE_KEY}
         | ({FLUID_ADDED_MASS_SCALE_KEY} if config.added_mass_enabled else set()))
        if waters
        else set()
    )
    applied = _water_applied_keys(project, waters, added_mass_enabled=config.added_mass_enabled)

    def run_sample(i: int, values: Mapping[str, float]) -> tuple[RunStarted, Sequence[Frame], RunEnded]:
        run = WaterRun(
            project,
            waters,
            run_id=f"water-verdict-{seed}-{i}",
            project_id=project_id,
            revision=revision,
            duration_s=duration_s,
            seed=seed,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=1,
            cache=cache,
            ground_friction=values["ground_friction"],
            assumption_values=values,
            timestep_s=config.timestep_s,
            added_mass_enabled=config.added_mass_enabled,
            added_mass_mode=config.added_mass_mode,
            rotational_damping=config.rotational_damping,
            liquids_directory=liquids_directory,
            bodies_directory=bodies_directory,
        )
        consumed = ENGINE_APPLIED | fluid_applied | _consumed_bindings(project, run.compiled, duration_s)
        applied.intersection_update(consumed)
        stream = list(run)
        return run.started, stream[:-1], stream[-1]

    return monte_carlo(table, goal, n=n, seed=seed, duration_s=duration_s, applied=applied, run_sample=run_sample)


def run_water_verdict(
    project: Project,
    goal: Goal,
    waters: Sequence[WaterColumn | Any],
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    config: WaterVerdictConfig | None = None,
    cache: PartCache | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> WaterVerdictReport:
    """Run L0 hydrostatics precheck + real MuJoCo Monte Carlo verdict in a water environment (FL-05).

    Never mutates `project`. Always runs the L0 hydrostatic check first when `waters` is non-empty,
    then executes `n` real MuJoCo `WaterRun` samples (buoyancy + water drag + added mass) through
    `kinetra_judge.mc.monte_carlo`.
    """
    cfg = config or WaterVerdictConfig()
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    table = build_water_assumption_table(
        project,
        columns,
        config=cfg,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )

    precheck: HydrostaticPrecheckSummary | None = None
    if columns:
        nominal_compiled = compile_project(project, cache=cache)
        check = hydrostatics(
            nominal_compiled.tree,
            water=columns[0],
            liquids_directory=liquids_directory,
        )
        precheck = HydrostaticPrecheckSummary.from_check(check)

    verdict = _run_water_verdict_table(
        project,
        goal,
        columns,
        table,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=project_id,
        revision=revision,
        config=cfg,
        cache=cache,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )

    f_labels = fluid_model_labels(columns, added_mass_enabled=cfg.added_mass_enabled)
    report_labels = list(verdict.labels)
    if columns:
        report_labels.extend(
            [
                WATER_FLUID_APPROXIMATION_LABEL,
                WATER_HYDROSTATICS_PRECHECK_LABEL,
                WATER_OUT_OF_MODEL_LABEL,
            ]
        )

    return WaterVerdictReport(
        verdict=verdict,
        hydrostatics=precheck,
        assumptions=table.rows,
        fluid_labels=f_labels,
        out_of_scope=WATER_OUT_OF_SCOPE if columns else (),
        added_mass_enabled=cfg.added_mass_enabled,
        rotational_damping=cfg.rotational_damping,
        water_ids=tuple(w.id for w in columns),
        labels=tuple(dict.fromkeys(report_labels)),
    )


def run_water_sensitivity(
    project: Project,
    goal: Goal,
    waters: Sequence[WaterColumn | Any],
    *,
    n: int,
    seed: int,
    duration_s: float,
    project_id: str,
    revision: int,
    config: WaterVerdictConfig | None = None,
    cache: PartCache | None = None,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> WaterSensitivityReport:
    """Rank applied assumptions (including fluid density, drag scale, and added-mass scale) by real OAT q05/q95 effect (FL-05a)."""
    cfg = config or WaterVerdictConfig()
    columns = resolve_water_columns(waters, liquids_directory=liquids_directory)
    table = build_water_assumption_table(
        project,
        columns,
        config=cfg,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )

    precheck: HydrostaticPrecheckSummary | None = None
    if columns:
        nominal_compiled = compile_project(project, cache=cache)
        precheck = HydrostaticPrecheckSummary.from_check(
            hydrostatics(nominal_compiled.tree, water=columns[0], liquids_directory=liquids_directory)
        )

    baseline = _run_water_verdict_table(
        project,
        goal,
        columns,
        table,
        n=n,
        seed=seed,
        duration_s=duration_s,
        project_id=project_id,
        revision=revision,
        config=cfg,
        cache=cache,
        liquids_directory=liquids_directory,
        bodies_directory=bodies_directory,
    )

    unranked: list[SensitivityRow] = []
    for key in baseline.sampled:
        row = table.row(key)
        scenarios: dict[float, SensitivityScenario] = {}
        for q in (0.05, 0.95):
            val = _quantile(row, q)
            pinned = _pinned_table(table, key, q, val)
            verdict = _run_water_verdict_table(
                project,
                goal,
                columns,
                pinned,
                n=n,
                seed=seed,
                duration_s=duration_s,
                project_id=project_id,
                revision=revision,
                config=cfg,
                cache=cache,
                liquids_directory=liquids_directory,
                bodies_directory=bodies_directory,
            )
            scenarios[q] = SensitivityScenario.from_verdict(
                verdict, quantile=q, value=val, baseline_p=baseline.p_success
            )
        low, high = scenarios[0.05], scenarios[0.95]
        effect = (
            high.p_success - low.p_success
            if low.p_success is not None and high.p_success is not None
            else None
        )
        crosses = (low.crosses_baseline, high.crosses_baseline)
        flips = True if any(v is True for v in crosses) else None if any(v is None for v in crosses) else False
        unranked.append(
            SensitivityRow(
                rank=1,
                assumption_key=row.key,
                label=row.label,
                unit=row.value.unit.value,
                low=low,
                high=high,
                effect=effect,
                flips_verdict=flips,
            )
        )

    ordered = tuple(
        row.model_copy(update={"rank": rank})
        for rank, row in enumerate(sorted(unranked, key=_row_order), start=1)
    )
    dominant = next((r.assumption_key for r in ordered if r.flips_verdict is True), None)
    fixed = tuple(a.key for a in table.rows if not is_random(a))
    sens_labels = [SENSITIVITY_METHOD_LABEL, SENSITIVITY_FLIP_LABEL, SENSITIVITY_LIMIT_LABEL]
    if columns:
        sens_labels.extend([WATER_FLUID_APPROXIMATION_LABEL, WATER_OUT_OF_MODEL_LABEL])

    sensitivity = SensitivityReport(
        badge="sim",
        method=SENSITIVITY_METHOD,
        baseline=baseline,
        assumptions=table.rows,
        rows=ordered,
        not_applied=baseline.not_applied,
        fixed=fixed,
        dominant_flip_assumption=dominant,
        labels=tuple(sens_labels),
    )

    return WaterSensitivityReport(
        sensitivity=sensitivity,
        hydrostatics=precheck,
        fluid_labels=fluid_model_labels(columns, added_mass_enabled=cfg.added_mass_enabled),
        out_of_scope=WATER_OUT_OF_SCOPE if columns else (),
        water_ids=tuple(w.id for w in columns),
    )


# ---------------------------------------------------------------------------
# Demo floating-craft & floating-box builders on Earth water basin (FL-05b/c)
# ---------------------------------------------------------------------------

_DEMO_SRC = {
    "ref": "FL-05 demo fixture: floating craft / buoyant hull parameters chosen for Earth water basin demonstration; accessed 2026-12-08",
    "locator": "packages/judge/src/kinetra_judge/water_verdict.py",
}


def _demo_q(value: float, unit: str) -> dict[str, Any]:
    return {"value": value, "unit": unit, "badge": "declared", "source": _DEMO_SRC}


def _demo_ax(value: float) -> dict[str, Any]:
    return {"offset": value, "terms": []}


@dataclass(frozen=True)
class WaterDemoBundle:
    """Self-contained water demo scenario: `Project`, `WaterColumn` basin, `Goal`, and recommended duration."""

    name: str
    project: Project
    waters: tuple[WaterColumn, ...]
    goal: Goal
    duration_s: float
    description: str


def build_earth_water_basin(
    *,
    liquid_id: str = "seawater",
    length: float = 40.0,
    width: float = 20.0,
    surface_elevation: float = 1.5,
    depth: float = 1.5,
    x: float = 10.0,
    y: float = 0.0,
    yaw: float = 0.0,
    basin_id: str = "earth-basin",
    liquids_directory: Path | None = None,
) -> WaterColumn:
    """Construct a `WaterColumn` on an Earth water basin with density read from `kinetra_core.load_liquid`.

    Default bed sits at world ground `z = 0` (`surface_elevation == depth`), so a hull launched from the
    basin floor (`keel at z = 0`, satisfying `check_floating`) rises naturally under Archimedes buoyancy to
    its hydrostatic equilibrium waterline `z = surface_elevation - equilibrium_draft`.
    """
    liquid = load_liquid(liquid_id, directory=liquids_directory)
    return WaterColumn(
        id=basin_id,
        liquid_id=liquid.id,
        density=liquid.density.value,
        x=x,
        y=y,
        yaw=yaw,
        length=length,
        width=width,
        surface_elevation=surface_elevation,
        depth=depth,
    )


def build_floating_box_demo(
    *,
    liquid_id: str = "freshwater",
    hull_density_ratio: float = 0.45,
    length_m: float = 1.0,
    width_m: float = 0.8,
    height_m: float = 0.5,
    surface_elevation: float = 1.2,
    depth: float = 1.2,
    duration_s: float = 2.0,
    liquids_directory: Path | None = None,
) -> WaterDemoBundle:
    """Build a buoyant rectangular box launched in an Earth water basin (FL-05b).

    The hull starts resting on the basin floor (`z = height_m / 2`, satisfying `check_floating` ground contact)
    fully immersed in the `WaterColumn` (`bed = 0`, `surface = surface_elevation`), rises under Archimedes
    buoyancy against hydrodynamic drag and added mass, and floats stably at its waterline. Hull density is
    derived strictly as `hull_density_ratio * load_liquid(liquid_id).density.value`.
    """
    basin = build_earth_water_basin(
        liquid_id=liquid_id,
        length=20.0,
        width=20.0,
        surface_elevation=surface_elevation,
        depth=depth,
        x=0.0,
        y=0.0,
        basin_id="float-box-basin",
        liquids_directory=liquids_directory,
    )
    hull_rho = basin.density * hull_density_ratio
    # Start keel on ground z = 0 (passes check_floating) inside water column [0, surface_elevation]
    z0 = 0.5 * height_m
    eq_center_z = surface_elevation - hull_density_ratio * height_m + 0.5 * height_m

    material = {
        "id": "buoyant-foam",
        "name": "Buoyant hull composite",
        "density": _demo_q(hull_rho, "kg/m^3"),
        "yield_strength": _demo_q(2.0e7, "Pa"),
        "elastic_modulus": _demo_q(1.5e9, "Pa"),
        "friction": _demo_q(0.4, "1"),
    }
    part = {
        "id": "float-box",
        "name": "Buoyant Box Hull",
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": _DEMO_SRC,
            "components": [
                {
                    "id": "hull",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _demo_ax(length_m),
                        "size_y": _demo_ax(width_m),
                        "size_z": _demo_ax(height_m),
                    },
                    "position": {"x": _demo_ax(0.0), "y": _demo_ax(0.0), "z": _demo_ax(0.0)},
                }
            ],
        },
    }
    inst = {
        "id": "box1",
        "part": "float-box",
        "material": "buoyant-foam",
        "pose": {
            "badge": "declared",
            "source": _DEMO_SRC,
            "position": {"x": 0.0, "y": 0.0, "z": z0},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    project = Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": "earth"},
        }
    )
    goal = Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "surfaces-and-floats",
                    "instance": "box1",
                    "region": {
                        "min": {"x": -1.0, "y": -1.0, "z": eq_center_z - 0.15},
                        "max": {"x": 1.0, "y": 1.0, "z": surface_elevation + height_m},
                    },
                },
                {"kind": "no_break", "id": "hull-intact"},
            ]
        }
    )
    return WaterDemoBundle(
        name="floating-box-earth",
        project=project,
        waters=(basin,),
        goal=goal,
        duration_s=duration_s,
        description="Earth freshwater basin buoyant rectangular hull fixture (FL-05b)",
    )


def build_floating_craft_demo(
    *,
    liquid_id: str = "seawater",
    hull_density_ratio: float = 0.42,
    hull_length_m: float = 1.4,
    hull_beam_m: float = 0.8,
    hull_height_m: float = 0.4,
    thrust_n: float = 220.0,
    target_x_m: float = 1.0,
    surface_elevation: float = 1.2,
    depth: float = 1.2,
    duration_s: float = 2.5,
    include_thrust_assumption: bool = False,
    liquids_directory: Path | None = None,
) -> WaterDemoBundle:
    """Build a propelled floating craft on an Earth water basin that must reach a forward waypoint (FL-05 / FL-05b).

    Design:
    - Single stable barge-like hull (`hull_length_m x hull_beam_m x hull_height_m`, `GM > 0`, positive freeboard)
      starting on a shallow launch cradle / basin bed (`keel at z = 0`, satisfying `check_floating`) inside an
      Earth `seawater` (or `freshwater`) water basin (`z in [0, surface_elevation]`).
    - Buoyancy lifts the craft cleanly to its waterline while an aft thruster (`role="thruster"`, force along
      `+X`) propels it forward against submerged hydrodynamic drag and added mass.
    - `Goal`: `reach` forward waypoint box `x in [target_x_m, 35.0]` while floating near the surface
      (`z >= surface_elevation - hull_height_m`), plus `no_break`.

    All liquid densities are loaded from `kinetra_core.load_liquid` (never hardcoded).
    """
    basin = build_earth_water_basin(
        liquid_id=liquid_id,
        length=40.0,
        width=20.0,
        surface_elevation=surface_elevation,
        depth=depth,
        x=12.0,
        y=0.0,
        basin_id="earth-sea-basin",
        liquids_directory=liquids_directory,
    )
    hull_rho = basin.density * hull_density_ratio
    # Start resting on the basin floor z = 0 (passes check_floating); buoyancy raises hull to equilibrium waterline
    z0 = 0.5 * hull_height_m

    material = {
        "id": "marine-hull",
        "name": "Marine foam-core hull",
        "density": _demo_q(hull_rho, "kg/m^3"),
        "yield_strength": _demo_q(3.5e7, "Pa"),
        "elastic_modulus": _demo_q(2.5e9, "Pa"),
        "friction": _demo_q(0.4, "1"),
    }
    # Exhaust points along local +Z of the nozzle snap frame (thrust = -exhaust); rotate -90 deg about +Y -> thrust along +X
    s45 = math.sin(-math.pi / 4.0)
    c45 = math.cos(-math.pi / 4.0)
    craft_part = {
        "id": "surface-craft",
        "name": "Small Propelled Surface Craft",
        "role": "thruster",
        "parameters": [],
        "specs": [
            {"name": "rated_thrust", **_demo_q(thrust_n, "N")},
            {"name": "propellant_flow", **_demo_q(0.01, "kg/s")},
        ],
        "curves": [
            {
                "name": "thrust",
                "curve": {
                    "badge": "declared",
                    "source": _DEMO_SRC,
                    "x_unit": "s",
                    "y_unit": "N",
                    "points": [
                        {"x": 0.0, "y": thrust_n},
                        {"x": max(duration_s, 10.0), "y": thrust_n},
                    ],
                },
            }
        ],
        "snap_points": [
            {
                "id": "nozzle",
                "kind": "exhaust",
                "badge": "declared",
                "source": _DEMO_SRC,
                "position": {
                    "x": _demo_ax(-0.5 * hull_length_m),
                    "y": _demo_ax(0.0),
                    "z": _demo_ax(0.0),
                },
                "orientation": {"x": 0.0, "y": s45, "z": 0.0, "w": c45},
            }
        ],
        "shape": {
            "badge": "declared",
            "source": _DEMO_SRC,
            "components": [
                {
                    "id": "hull",
                    "operation": "add",
                    "primitive": {
                        "kind": "box",
                        "size_x": _demo_ax(hull_length_m),
                        "size_y": _demo_ax(hull_beam_m),
                        "size_z": _demo_ax(hull_height_m),
                    },
                    "position": {"x": _demo_ax(0.0), "y": _demo_ax(0.0), "z": _demo_ax(0.0)},
                }
            ],
        },
    }
    inst = {
        "id": "craft1",
        "part": "surface-craft",
        "material": "marine-hull",
        "pose": {
            "badge": "declared",
            "source": _DEMO_SRC,
            "position": {"x": 0.0, "y": 0.0, "z": z0},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    assumptions: list[dict[str, Any]] = []
    if include_thrust_assumption:
        assumptions.append(
            {
                "key": "craft_rated_thrust",
                "label": "수중 추진기 정격 추력",
                "value": _demo_q(thrust_n, "N"),
                "confidence": "med",
                "distribution": {
                    "kind": "uniform",
                    "low": thrust_n * 0.9,
                    "high": thrust_n * 1.1,
                    "badge": "estimate",
                    "source": _DEMO_SRC,
                },
                "binding": {"kind": "part_spec", "part": "surface-craft", "spec": "rated_thrust"},
            }
        )

    project = Project.model_validate(
        {
            "design": {
                "materials": [material],
                "parts": [craft_part],
                "instances": [inst],
                "joints": [],
                "actuators": [{"id": "main-thruster", "kind": "thruster", "instance": "craft1"}],
                "schedule": {
                    "entries": [
                        {
                            "type": "actuate",
                            "id": "cruise-burn",
                            "actuator": "main-thruster",
                            "start": 0.0,
                            "end": max(duration_s, 10.0),
                            "command": 1.0,
                            "badge": "declared",
                            "source": _DEMO_SRC,
                        }
                    ]
                },
            },
            "world": {"planet": "earth"},
            "assumptions": {"assumptions": assumptions},
        }
    )

    goal = Goal.model_validate(
        {
            "conditions": [
                {
                    "kind": "reach",
                    "id": "reach-waypoint",
                    "instance": "craft1",
                    "region": {
                        "min": {"x": target_x_m, "y": -5.0, "z": surface_elevation - hull_height_m},
                        "max": {"x": 35.0, "y": 5.0, "z": surface_elevation + hull_height_m * 2.0},
                    },
                },
                {"kind": "no_break", "id": "hull-intact"},
            ]
        }
    )
    return WaterDemoBundle(
        name=f"floating-craft-earth-{liquid_id}",
        project=project,
        waters=(basin,),
        goal=goal,
        duration_s=duration_s,
        description=f"Earth {liquid_id} basin propelled surface craft reaching x >= {target_x_m:g} m (FL-05)",
    )


__all__ = [
    "ADDED_MASS_LABEL",
    "BUOYANCY_LABEL",
    "FLUID_ADDED_MASS_SCALE_KEY",
    "FLUID_ASSUMPTION_KEYS",
    "FLUID_DRAG_SCALE_KEY",
    "FLUID_LIQUID_DENSITY_KEY",
    "WATER_DRAG_LABEL",
    "WATER_FLUID_APPROXIMATION_LABEL",
    "WATER_HYDROSTATICS_PRECHECK_LABEL",
    "WATER_OUT_OF_MODEL_LABEL",
    "WATER_OUT_OF_SCOPE",
    "HydrostaticPrecheckSummary",
    "WaterDemoBundle",
    "WaterRun",
    "WaterSensitivityReport",
    "WaterVerdictConfig",
    "WaterVerdictReport",
    "build_earth_water_basin",
    "build_floating_box_demo",
    "build_floating_craft_demo",
    "build_water_assumption_table",
    "fluid_model_labels",
    "resolve_water_columns",
    "run_water_sensitivity",
    "run_water_verdict",
    "water_verdict_assumptions",
]
