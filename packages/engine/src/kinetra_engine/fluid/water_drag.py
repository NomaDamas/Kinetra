"""Submerged hydrodynamic drag & rotational damping for fluid regions (FL-03b).

    water_drag = compile_water_drag(tree, waters=...)      # WaterDrag: per-body drag geoms, water columns, atmosphere rho
    runtime = WaterDragRuntime(model, water_drag)          # per run, against the model of to_mjcf(tree, ...)
    runtime.step(data)                                     # mj_step1 -> xfrc_applied += drag -> mj_step2 -> restore

**Force model (W-03b coefficients + FL-03a submerged fraction).**
Reuses W-03b's lumped quadratic drag law and per-geom drag coefficients (`SPHERE_CD`, `BOX_CD`, `CYLINDER_SIDE_CD`,
`CYLINDER_END_CD` in `compiler/drag.py`, plus capsule decomposition into cylinder + sphere) without using MuJoCo's
global medium (`opt.density`, `opt.viscosity` stay 0 per FL-01, `docs/research/fluids/mujoco-water.md` 7.1):

- **Point-queried medium density (`water_medium_density`):** `medium_density(world_position) -> kg/m^3` returns the
  liquid density of the containing `WaterColumn` (read from `kinetra_core.load_liquid`, never hardcoded) when the point
  lies inside a water column, or the planet's surface atmosphere density (`tree.planet.atmosphere_density.value`, read
  from `kinetra_core.load_body`) otherwise. This plugs directly into `compile_drag(tree, medium=...)` as envisioned in
  W-03b (`drag.py`) and FL-01 (`mujoco-water.md` 7.1).
- **Submerged-fraction effective density per geom (`WaterDragRuntime` / `water_drag_wrench`):** For each collision proxy
  geom of volume `V_total`, the submerged volume `V_sub_w` in each water column `w` is computed using FL-03a
  (`submerged_geom`), giving submerged fraction `phi_w = clamp(V_sub_w / V_total, 0, 1)` (capped so `sum_w phi_w <= 1`)
  and exposed fraction `phi_air = max(0, 1 - sum_w phi_w)`. The submerged portion receives quadratic drag with the
  liquid density `rho_w` and the unsubmerged portion receives quadratic drag with the planet's atmosphere density
  `rho_air`:

      rho_eff = phi_air * rho_air + sum_w (phi_w * rho_w)
      F_drag  = -1/2 * rho_eff * C_dA * |v| * v            [N]   (world frame, at body COM `xipos`)

  When fully submerged in a single water column (`phi_w = 1`, `phi_air = 0`), `rho_eff = rho_w` exactly, matching
  `drag_force(rho_w, C_dA, v)` from W-03b. When fully out of water (`phi_w = 0`, `phi_air = 1`), `rho_eff = rho_air`
  exactly, matching `DragRuntime` on dry air (and touching nothing on the Moon where `rho_air = 0`).
- **Submerged hydrodynamic rotational damping torque (optional / active in water):** A submerged body rotating with
  world angular velocity `omega` [rad/s] experiences a quadratic hydrodynamic rotational damping torque opposing
  `omega`:

      tau_rot = -1/2 * rho_water_eff * C_dA * R_char^3 * |omega| * omega    [N*m]

  where `rho_water_eff = sum_w (phi_w * rho_w)` (zero in dry air, matching W-03b's zero-torque air drag contract) and
  `R_char` is each geom's characteristic lever radius (`r` for sphere, `sqrt((hx^2 + hy^2 + hz^2)/3)` for box,
  `sqrt((r^2 + half_length^2)/2)` for cylinder/capsule) weighted by `phi_w * C_dA`, multiplied by `ROTATIONAL_DRAG_SCALE`
  (`Badge.ESTIMATE`). For pure translation (`omega = 0`), `tau_rot = 0` identically so sinking terminal velocity is
  unaffected. Setting `rotational_damping=False` disables the rotational term cleanly.

**Step and trajectory-hash contract (FL-01, `docs/research/fluids/mujoco-water.md` 7.1–7.2).**
Applies per-body wrench through `data.xfrc_applied` between `mj_step1` and `mj_step2` (`mj_step1` -> `apply` ->
`mj_step2` -> `restore`), preserving any other force writers (`BuoyancyRuntime`, `ThrustRun`). When combined with
`BuoyancyRuntime`, the fixed step order is:
    `mj_step1` -> `water_drag.apply` -> `buoyancy.apply` -> `mj_step2` -> `buoyancy.restore` -> `water_drag.restore`.

**Model label & V5 coefficient badges.**
Exposes `WATER_DRAG_LABEL = "근사: 수중 항력(집중 계수)"`, `water_drag_labels(...)`, and `water_drag_assumptions(...)`
returning the `Quantity` rows (with V5 `Badge` and `Source`: `SPHERE_CD` is `cite`, `BOX_CD` / `CYLINDER_SIDE_CD` /
`CYLINDER_END_CD` / `ROTATIONAL_DRAG_SCALE` are `estimate`) so the assumption table shows both the approximation label
and each coefficient's value badge.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from kinetra_core import Assumption, Badge, Confidence, Quantity, Source, Unit, load_body, load_liquid
from kinetra_core.provenance import BADGE_LABEL_KO

from ..compiler.bodytree import BodyGeom, BodyTree, Vec
from ..compiler.drag import (
    BOX_CD,
    CYLINDER_END_CD,
    CYLINDER_SIDE_CD,
    SPHERE_CD,
    MediumDensity,
    drag_force,
    geom_drag_area,
)
from ..compiler.labels import ModelLabel
from .buoyancy import (
    BuoyancyGeom,
    WaterColumn,
    submerged_geom,
    water_column_from_water_body,
)

WATER_DRAG_LABEL = "근사: 수중 항력(집중 계수)"
"""Assumption-table and `model_labels` sentence shown whenever a scene has one or more water bodies (FL-03b)."""

ROTATIONAL_DRAG_SCALE = Quantity(
    value=1.0,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "Order-of-magnitude lumped rotational hydrodynamic damping scale factor applied to "
            "-1/2 rho_water C_dA R_char^3 |omega| omega for submerged bodies (no CFD/vortex shedding); "
            "accessed 2026-12-08"
        ),
        locator="FL-03b lumped rotational damping model (packages/engine/src/kinetra_engine/fluid/water_drag.py)",
    ),
)
"""Dimensionless multiplier for submerged quadratic rotational damping (`Badge.ESTIMATE`, V5)."""

_VOLUME_EPS = 1e-15


# ---------------------------------------------------------------------------
# Geometry helpers: total volume, drag area (incl. capsule), characteristic radius
# ---------------------------------------------------------------------------


def geom_total_volume(geom: BuoyancyGeom) -> float:
    """Total geometric volume [m^3] of one collision proxy geom."""
    if geom.kind == "sphere":
        r = geom.size[0]
        return (4.0 / 3.0) * math.pi * r * r * r
    if geom.kind == "box":
        hx, hy, hz = geom.size[0], geom.size[1], geom.size[2]
        return 8.0 * hx * hy * hz
    if geom.kind == "cylinder":
        r, hl = geom.size[0], geom.size[1]
        return math.pi * r * r * (2.0 * hl)
    if geom.kind == "capsule":
        r, hl = geom.size[0], geom.size[1]
        return math.pi * r * r * (2.0 * hl) + (4.0 / 3.0) * math.pi * r * r * r
    raise ValueError(f"geom {geom.name!r}: cannot compute analytic total volume for kind {geom.kind!r}")


def buoyancy_geom_drag_area(geom: BuoyancyGeom) -> float:
    """Lumped `C_d * A` [m^2] of a `BuoyancyGeom`, reusing W-03b's exact coefficients (`compiler/drag.py`).

    Supports `sphere`, `box`, `cylinder` (identical to `geom_drag_area`), and `capsule` (central cylinder
    lateral area + hemispherical end-caps treated as sphere projected area).
    """
    if geom.kind in ("sphere", "box", "cylinder"):
        body_geom = BodyGeom(
            name=geom.name,
            instance=geom.name,
            proxy_geom=geom.name,
            type=geom.kind,
            size=geom.size,
            pos=geom.pos,
            quat=geom.quat,
        )
        return geom_drag_area(body_geom)
    if geom.kind == "capsule":
        r, hl = geom.size[0], geom.size[1]
        length = 2.0 * hl
        # Side-on projected area: 2*r*L (cylindrical midsection) + pi*r^2 (two half-disk caps)
        # End-on projected area: pi*r^2 (hemispherical cap -> sphere Cd)
        side_cda = CYLINDER_SIDE_CD.value * (2.0 * r * length) + SPHERE_CD.value * math.pi * r * r
        end_cda = SPHERE_CD.value * math.pi * r * r
        return (2.0 * side_cda + end_cda) / 3.0
    raise ValueError(f"geom {geom.name!r}: no drag coefficient for kind {geom.kind!r}")


def geom_drag_coefficient(geom: BuoyancyGeom) -> tuple[str, Quantity]:
    """Return `(coefficient_key, Quantity)` naming the primary W-03b drag coefficient (with V5 badge) for `geom`."""
    if geom.kind == "sphere":
        return ("drag_cd_sphere", SPHERE_CD)
    if geom.kind == "box":
        return ("drag_cd_box", BOX_CD)
    if geom.kind == "cylinder":
        return ("drag_cd_cylinder_side", CYLINDER_SIDE_CD)
    if geom.kind == "capsule":
        return ("drag_cd_cylinder_side", CYLINDER_SIDE_CD)
    raise ValueError(f"geom {geom.name!r}: no drag coefficient for kind {geom.kind!r}")


def geom_characteristic_radius(geom: BuoyancyGeom) -> float:
    """Characteristic lever arm `R_char` [m] for rotational hydrodynamic damping of one geom."""
    if geom.kind == "sphere":
        return geom.size[0]
    if geom.kind == "box":
        hx, hy, hz = geom.size[0], geom.size[1], geom.size[2]
        return math.sqrt((hx * hx + hy * hy + hz * hz) / 3.0)
    if geom.kind == "cylinder":
        r, hl = geom.size[0], geom.size[1]
        return math.sqrt(0.5 * (r * r + hl * hl))
    if geom.kind == "capsule":
        r, hl = geom.size[0], geom.size[1]
        half_total = hl + r
        return math.sqrt(0.5 * (r * r + half_total * half_total))
    raise ValueError(f"geom {geom.name!r}: cannot compute characteristic radius for kind {geom.kind!r}")


# ---------------------------------------------------------------------------
# Position-queried medium density function (W-03b / FL-01 contract)
# ---------------------------------------------------------------------------


def water_medium_density(
    waters: Sequence[WaterColumn | Any],
    *,
    atmosphere_density: float,
    liquids_directory: Path | None = None,
) -> MediumDensity:
    """Return a `MediumDensity` function `medium_density(world_position) -> kg/m^3`.

    At any world position `(x, y, z)`:
    - If the point lies inside a `WaterColumn`, returns that column's liquid density [kg/m^3]
      (resolved via `kinetra_core.load_liquid`).
    - Otherwise returns `atmosphere_density` [kg/m^3] (resolved from `kinetra_core.load_body(planet)`).

    This directly implements the FL-01 / W-03b swap-in interface `compile_drag(tree, medium=...)`.
    """
    if not (math.isfinite(atmosphere_density) and atmosphere_density >= 0.0):
        raise ValueError(f"atmosphere_density must be finite and >= 0, got {atmosphere_density}")
    columns = tuple(
        w if isinstance(w, WaterColumn) else water_column_from_water_body(w, liquids_directory=liquids_directory)
        for w in waters
    )
    rho_air = float(atmosphere_density)

    def _density(position: Vec) -> float:
        for col in columns:
            if col.contains_point(position):
                return col.density
        return rho_air

    return _density


# ---------------------------------------------------------------------------
# Compiled data structures & wrench computation
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class WaterDragGeom:
    """Precomputed drag parameters of one proxy geom belonging to a rigid body."""

    geom: BuoyancyGeom
    drag_area: float  # lumped C_d * A [m^2]
    total_volume: float  # geometric volume [m^3]
    char_radius: float  # characteristic lever radius [m] for rotational damping


@dataclass(frozen=True)
class BodyWaterDrag:
    """Compiled water-and-air drag geometry for one rigid body in a `BodyTree`."""

    body: str
    geoms: tuple[WaterDragGeom, ...]

    @property
    def total_drag_area(self) -> float:
        return math.fsum(g.drag_area for g in self.geoms)


@dataclass(frozen=True)
class WaterDrag:
    """Compiled hydrodynamic drag configuration for a run."""

    bodies: tuple[BodyWaterDrag, ...]
    waters: tuple[WaterColumn, ...]
    atmosphere_density: float
    planet: str
    medium_density: MediumDensity
    rotational_damping: bool = True

    @property
    def active(self) -> bool:
        """True iff either water columns are present or atmosphere density is positive."""
        return len(self.waters) > 0 or self.atmosphere_density > 0.0

    @property
    def has_water(self) -> bool:
        """True iff at least one water column is present."""
        return len(self.waters) > 0

    def area(self, body_id: str) -> float:
        return next(b.total_drag_area for b in self.bodies if b.body == body_id)


@dataclass(frozen=True)
class WaterDragWrench:
    """Hydrodynamic + aerodynamic lumped drag result on one rigid body in the world frame."""

    submerged_fraction: float  # volume-weighted fraction in [0, 1] across body geoms
    effective_density: float  # drag-area-weighted effective medium density [kg/m^3]
    force: Vec  # [N], world frame at body COM (`xipos`)
    torque: Vec  # [N*m], world frame rotational damping torque about body COM


@dataclass(frozen=True)
class DragCoefficientEntry:
    """One drag coefficient entry exposed for assumption-table display with its V5 badge."""

    key: str
    label: str
    quantity: Quantity

    @property
    def badge(self) -> Badge:
        return self.quantity.badge

    @property
    def badge_label_ko(self) -> str:
        return BADGE_LABEL_KO[self.quantity.badge]

    def to_assumption(self) -> Assumption:
        """Convert this coefficient entry into a fixed, non-editable `kinetra_core.Assumption` row."""
        confidence = Confidence.MED if self.quantity.badge is Badge.CITE else Confidence.LOW
        return Assumption(
            key=self.key,
            label=self.label,
            value=self.quantity,
            confidence=confidence,
            editable=False,
        )


def rotational_drag_torque(
    water_density_eff: float,
    drag_area: float,
    char_radius: float,
    angular_velocity: Vec,
    *,
    scale: float = ROTATIONAL_DRAG_SCALE.value,
) -> Vec:
    """Submerged quadratic rotational damping torque `-1/2 * scale * rho_w * C_dA * R^3 * |omega| * omega` [N*m]."""
    if water_density_eff <= 0.0 or drag_area <= 0.0 or char_radius <= 0.0 or scale <= 0.0:
        return (0.0, 0.0, 0.0)
    wx, wy, wz = angular_velocity
    omega_mag = math.sqrt(wx * wx + wy * wy + wz * wz)
    if omega_mag == 0.0:
        return (0.0, 0.0, 0.0)
    k = -0.5 * scale * water_density_eff * drag_area * (char_radius**3) * omega_mag
    return (k * wx, k * wy, k * wz)


def water_drag_wrench(
    waters: WaterColumn | Sequence[WaterColumn],
    geoms: Sequence[WaterDragGeom],
    *,
    atmosphere_density: float,
    linear_velocity: Vec,
    angular_velocity: Vec = (0.0, 0.0, 0.0),
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
    rotational_damping: bool = True,
) -> WaterDragWrench:
    """Compute lumped hydrodynamic + aerodynamic drag force and submerged rotational damping torque on one body.

    For each geom `g` in `geoms`:
    - Computes submerged volume `V_sub_w` in every water column `w` via FL-03a `submerged_geom`.
    - Computes submerged fraction `phi_w = clamp(V_sub_w / V_total, 0, 1)` (with total water fraction capped at 1.0)
      and exposed fraction `phi_air = max(0, 1 - sum_w phi_w)`.
    - Effective density for geom `g`: `rho_eff_g = phi_air * rho_air + sum_w (phi_w * rho_w)`.
    - Linear drag force contribution: `drag_force(rho_eff_g, g.drag_area, linear_velocity)`.
    - Rotational damping torque contribution (when `rotational_damping=True` and submerged):
      `rotational_drag_torque(sum_w (phi_w * rho_w), g.drag_area, g.char_radius, angular_velocity)`.
    """
    if not (math.isfinite(atmosphere_density) and atmosphere_density >= 0.0):
        raise ValueError(f"atmosphere_density must be finite and >= 0, got {atmosphere_density}")
    columns: tuple[WaterColumn, ...] = (waters,) if isinstance(waters, WaterColumn) else tuple(waters)
    rho_air = float(atmosphere_density)

    total_vol = 0.0
    total_sub_vol = 0.0
    total_area = 0.0
    weighted_rho_area = 0.0
    fx = 0.0
    fy = 0.0
    fz = 0.0
    tx = 0.0
    ty = 0.0
    tz = 0.0

    for item in geoms:
        v_tot = item.total_volume
        area = item.drag_area
        total_vol += v_tot
        total_area += area

        # Compute submerged fraction per water column (handle overlapping columns cleanly by capping total <= 1)
        phi_water_total = 0.0
        rho_water_part = 0.0
        if columns and v_tot > _VOLUME_EPS:
            for col in columns:
                sub = submerged_geom(col, item.geom, body_pos, body_rot)
                if sub.volume <= _VOLUME_EPS:
                    continue
                phi_col = min(1.0, max(0.0, sub.volume / v_tot))
                remaining = 1.0 - phi_water_total
                if remaining <= 0.0:
                    break
                phi_used = min(phi_col, remaining)
                phi_water_total += phi_used
                rho_water_part += phi_used * col.density

        total_sub_vol += phi_water_total * v_tot
        phi_air = max(0.0, 1.0 - phi_water_total)
        rho_eff = phi_air * rho_air + rho_water_part
        weighted_rho_area += rho_eff * area

        if rho_eff > 0.0 and area > 0.0:
            df = drag_force(rho_eff, area, linear_velocity)
            fx += df[0]
            fy += df[1]
            fz += df[2]

        if rotational_damping and rho_water_part > 0.0 and area > 0.0:
            dt = rotational_drag_torque(rho_water_part, area, item.char_radius, angular_velocity)
            tx += dt[0]
            ty += dt[1]
            tz += dt[2]

    sub_frac = min(1.0, total_sub_vol / total_vol) if total_vol > _VOLUME_EPS else 0.0
    eff_rho = weighted_rho_area / total_area if total_area > _VOLUME_EPS else rho_air
    return WaterDragWrench(
        submerged_fraction=float(sub_frac),
        effective_density=float(eff_rho),
        force=(float(fx), float(fy), float(fz)),
        torque=(float(tx), float(ty), float(tz)),
    )


# ---------------------------------------------------------------------------
# Compiler, model labels, and assumption-table coefficient badges
# ---------------------------------------------------------------------------


def compile_water_drag(
    tree: BodyTree,
    waters: Sequence[WaterColumn | Any] = (),
    *,
    rotational_damping: bool = True,
    liquids_directory: Path | None = None,
    bodies_directory: Path | None = None,
) -> WaterDrag:
    """Compile per-body drag geoms, water columns, and atmosphere density for hydrodynamic + aerodynamic drag.

    `waters` accepts `WaterColumn` instances or `WaterBody` objects (resolved via `load_liquid`).
    Atmosphere density is read from `tree.planet.atmosphere_density.value` (which comes from `load_body(planet)`).
    """
    resolved_waters = tuple(
        w if isinstance(w, WaterColumn) else water_column_from_water_body(w, liquids_directory=liquids_directory)
        for w in waters
    )
    rho_air = float(
        tree.planet.atmosphere_density.value
        if bodies_directory is None
        else load_body(tree.planet.planet, directory=bodies_directory).atmosphere_density.value
    )
    bodies: list[BodyWaterDrag] = []
    for b in tree.bodies:
        drag_geoms: list[WaterDragGeom] = []
        for g in b.geoms:
            bg = BuoyancyGeom.from_body_geom(g)
            drag_geoms.append(
                WaterDragGeom(
                    geom=bg,
                    drag_area=buoyancy_geom_drag_area(bg),
                    total_volume=geom_total_volume(bg),
                    char_radius=geom_characteristic_radius(bg),
                )
            )
        bodies.append(BodyWaterDrag(body=b.id, geoms=tuple(drag_geoms)))

    medium = water_medium_density(resolved_waters, atmosphere_density=rho_air, liquids_directory=liquids_directory)
    return WaterDrag(
        bodies=tuple(bodies),
        waters=resolved_waters,
        atmosphere_density=rho_air,
        planet=tree.planet.planet,
        medium_density=medium,
        rotational_damping=rotational_damping,
    )


def water_drag_model_labels(waters: Sequence[Any]) -> tuple[ModelLabel, ...]:
    """Return `(ModelLabel(WATER_DRAG_LABEL, ...),)` when at least one water body is present, else `()`."""
    if len(waters) > 0:
        return (ModelLabel(WATER_DRAG_LABEL, "drag", None, None, None, None),)
    return ()


def water_drag_labels(waters: Sequence[Any]) -> tuple[str, ...]:
    """Return `(WATER_DRAG_LABEL,)` when at least one water body is present, else `()`."""
    return (WATER_DRAG_LABEL,) if len(waters) > 0 else ()


def water_drag_coefficients(
    water_drag: WaterDrag,
    *,
    include_rotational: bool | None = None,
) -> tuple[DragCoefficientEntry, ...]:
    """Return the deduplicated W-03b / FL-03b drag coefficient entries (with V5 badges & sources) used by `water_drag`.

    Ordered deterministically by shape kind: sphere (`cite`), box (`estimate`), cylinder side & end (`estimate`),
    then rotational damping scale (`estimate`) when rotational damping is enabled and water is present.
    """
    if not water_drag.has_water:
        return ()

    kinds: set[str] = {g.geom.kind for b in water_drag.bodies for g in b.geoms}
    entries: list[DragCoefficientEntry] = []
    if "sphere" in kinds:
        entries.append(DragCoefficientEntry("water_drag_cd_sphere", "수중 항력 계수(구, C_d)", SPHERE_CD))
    if "box" in kinds:
        entries.append(DragCoefficientEntry("water_drag_cd_box", "수중 항력 계수(상자, C_d)", BOX_CD))
    if "cylinder" in kinds:
        entries.append(
            DragCoefficientEntry("water_drag_cd_cylinder_side", "수중 항력 계수(원통 측면, C_d)", CYLINDER_SIDE_CD)
        )
        entries.append(
            DragCoefficientEntry("water_drag_cd_cylinder_end", "수중 항력 계수(원통 단면, C_d)", CYLINDER_END_CD)
        )
    if "capsule" in kinds:
        if "cylinder" not in kinds:
            entries.append(
                DragCoefficientEntry("water_drag_cd_cylinder_side", "수중 항력 계수(캡슐 측면, C_d)", CYLINDER_SIDE_CD)
            )
        if "sphere" not in kinds:
            entries.append(DragCoefficientEntry("water_drag_cd_sphere", "수중 항력 계수(캡슐 반구, C_d)", SPHERE_CD))

    rot_enabled = water_drag.rotational_damping if include_rotational is None else include_rotational
    if rot_enabled and entries:
        entries.append(
            DragCoefficientEntry(
                "water_drag_rotational_scale",
                "수중 회전 감쇠 계수(집중 근사)",
                ROTATIONAL_DRAG_SCALE,
            )
        )
    return tuple(entries)


def water_drag_assumptions(
    water_drag: WaterDrag,
    *,
    include_rotational: bool | None = None,
) -> tuple[Assumption, ...]:
    """Return assumption-table `Assumption` rows carrying every active water-drag coefficient and its V5 badge."""
    return tuple(entry.to_assumption() for entry in water_drag_coefficients(water_drag, include_rotational=include_rotational))


# ---------------------------------------------------------------------------
# MuJoCo runtime integration (FL-01 step1 -> xfrc_applied -> step2 -> restore)
# ---------------------------------------------------------------------------


class WaterDragRuntime:
    """Per-run hydrodynamic + aerodynamic drag force & rotational damping writer against a MuJoCo model.

    **Step and trajectory-hash contract (FL-01, `docs/research/fluids/mujoco-water.md` 7.1–7.2):**
    1. `mujoco.mj_step1(model, data)` — updates `data.xpos`, `data.xmat`, `data.xipos` and velocities for this step.
    2. `runtime.apply(data)` — computes per-body submerged fraction and effective density, then adds translational
       drag force and submerged rotational damping torque into `data.xfrc_applied[bid]`, saving modified rows.
    3. `mujoco.mj_step2(model, data)` — advances velocity/position with the applied drag wrench.
    4. `runtime.restore(data)` — restores exactly the modified `xfrc_applied` rows, leaving other force writers
       (`BuoyancyRuntime`, `ThrustRun`) untouched and never accumulating across steps.

    When neither water columns nor atmosphere density are active (e.g. dry Moon), `apply` and `restore` touch nothing,
    preserving bit-for-bit identity with plain `mj_step`.
    """

    def __init__(self, model: Any, water_drag: WaterDrag) -> None:
        import mujoco

        self.model = model
        self.water_drag = water_drag
        self._rows: list[tuple[int, tuple[WaterDragGeom, ...]]] = []
        for b in water_drag.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid < 0:
                raise ValueError(f"body {b.body!r}: the model has no body of that name (compile it from the same tree)")
            self._rows.append((bid, b.geoms))
        self._saved: list[tuple[int, np.ndarray]] | None = None

    def rebind(self, model: Any) -> None:
        """Follow a recompiled model (e.g. after a break or separation) by body name."""
        import mujoco

        self.model = model
        rows: list[tuple[int, tuple[WaterDragGeom, ...]]] = []
        for b in self.water_drag.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid >= 0:
                rows.append((bid, b.geoms))
        self._rows = rows
        self._saved = None

    def apply(self, data: Any) -> None:
        """Add each body's water/air drag force and submerged rotational damping torque into `data.xfrc_applied`."""
        import mujoco

        if self._saved is not None:
            raise RuntimeError("apply called twice without restore")
        if not self.water_drag.active:
            self._saved = []
            return

        saved: list[tuple[int, np.ndarray]] = []
        waters = self.water_drag.waters
        rho_air = self.water_drag.atmosphere_density
        rot_damping = self.water_drag.rotational_damping
        vel6 = np.zeros(6, dtype=np.float64)

        for bid, geoms in self._rows:
            if not geoms:
                continue
            # World-frame 6D velocity at body COM `xipos`: [angular (0..2); linear (3..5)]
            mujoco.mj_objectVelocity(self.model, data, mujoco.mjtObj.mjOBJ_BODY, bid, vel6, 0)
            omega: Vec = (float(vel6[0]), float(vel6[1]), float(vel6[2]))
            linvel: Vec = (float(vel6[3]), float(vel6[4]), float(vel6[5]))
            pos = data.xpos[bid]
            wrench = water_drag_wrench(
                waters,
                geoms,
                atmosphere_density=rho_air,
                linear_velocity=linvel,
                angular_velocity=omega,
                body_pos=(float(pos[0]), float(pos[1]), float(pos[2])),
                body_rot=data.xmat[bid],
                rotational_damping=rot_damping,
            )
            if wrench.effective_density == 0.0:
                continue
            saved.append((bid, data.xfrc_applied[bid].copy()))
            data.xfrc_applied[bid, 0] += wrench.force[0]
            data.xfrc_applied[bid, 1] += wrench.force[1]
            data.xfrc_applied[bid, 2] += wrench.force[2]
            data.xfrc_applied[bid, 3] += wrench.torque[0]
            data.xfrc_applied[bid, 4] += wrench.torque[1]
            data.xfrc_applied[bid, 5] += wrench.torque[2]

        self._saved = saved

    def restore(self, data: Any) -> None:
        """Restore the `xfrc_applied` rows modified by the previous `apply`."""
        if self._saved is None:
            raise RuntimeError("restore called without apply")
        for bid, row in self._saved:
            data.xfrc_applied[bid] = row
        self._saved = None

    def step(self, data: Any) -> None:
        """One simulation step with water drag: `mj_step1` -> `apply` -> `mj_step2` -> `restore`."""
        import mujoco

        mujoco.mj_step1(self.model, data)
        self.apply(data)
        mujoco.mj_step2(self.model, data)
        self.restore(data)
