"""Submerged added-mass approximation (inertia augmentation + gravity compensation) for fluid regions (FL-03c).

    added_mass = compile_added_mass(tree, waters=..., enabled=True)
    runtime = AddedMassRuntime(model, added_mass)
    runtime.step(data)  # update_inertia(data) -> mj_step1 -> mj_step2  (or combine with BuoyancyRuntime / WaterDragRuntime)

**Why inertia augmentation + gravity compensation (FL-01 conclusion, `docs/research/fluids/mujoco-water.md` 5, 7.3):**
1. MuJoCo's built-in ellipsoid fluid model (`mj_addedMassForces`) passes `NULL` for acceleration in MuJoCo 4.0.0
   ("disabled due to dependency on qacc"), so it does not produce translational `-m_a * a` inertial resistance.
   Per FL-01, `opt.density` and `opt.viscosity` stay 0.
2. Explicit lagged acceleration feedback (`F = -m_a * qacc_prev`) has step amplification factor `-m_a / m`, which
   diverges unconditionally for `m_a / m >= 1` — precisely the buoyant regime (`rho_body / rho_fluid <= 0.5`).
3. Augmenting body inertia and compensating gravity so true weight `m * g` is preserved:

       m_eff          = m_0 + m_a
       body_mass      = m_eff
       body_gravcomp  = 1 - (1 - gravcomp_0) * (m_0 / m_eff)   (= m_a / (m_0 + m_a) when gravcomp_0 == 0)

   followed by `mujoco.mj_setConst(model, scratch_data)` whenever any body mass changes (updating
   `body_subtreemass`, `body_invweight0`, and `dof_invweight0` on articulated joint trees without disturbing live
   `data.qpos` / `data.qvel`), is unconditionally stable across all density ratios (`m_a / m >> 1`), exact on free
   bodies, consistent across articulated joint trees, and free of extra forward passes when mass is stationary.

**Step contract when combined with FL-03a (`BuoyancyRuntime`) and FL-03b (`WaterDragRuntime`):**
Because MuJoCo builds the composite inertia matrix `qM` and gravity bias `qfrc_bias` inside `mj_step1`, added-mass
inertia MUST be updated **before** `mj_step1`:

    added_mass.update(data) -> mj_step1 -> water_drag.apply -> buoyancy.apply -> mj_step2
                            -> buoyancy.restore -> water_drag.restore

Setting `enabled=False` (or passing empty `waters=()`) leaves `model.body_mass`, `model.body_gravcomp`,
`model.body_subtreemass`, and `model.body_invweight0` untouched so disabled / dry runs are bit-for-bit identical to
runs without added mass.

**Shape added-mass coefficients & principal tensor (V5 provenance):**
- **Sphere:** `C_a = 0.5` along every principal axis (`(0.5, 0.5, 0.5)`), exact potential-flow result
  (`Badge.CITE`: Lamb 1932, *Hydrodynamics*, 6th ed., §92; Newman 1977, *Marine Hydrodynamics*, §4.16).
- **Cylinder** (local Z = symmetry axis, X/Y = transverse):
  - Transverse `C_a,x = C_a,y = 1.0` (`Badge.CITE`: exact 2D infinite circular cylinder potential-flow result,
    Lamb 1932 §68; Newman 1977 Table 4.3; finite-length 3D end effects neglected).
  - Axial `C_a,z = 0.25` (`Badge.ESTIMATE`: finite-length lumped estimate based on Newman 1977 / Blevins 1979
    circulating-cylinder tables for moderate aspect ratios `L/D ~ 1..4`).
- **Box** (half-extents `hx, hy, hz`, full sides `a = 2*hx, b = 2*hy, c = 2*hz`):
  - Principal coefficients `(C_a,x, C_a,y, C_a,z)` computed from an aspect-ratio approximation
    `C_a,i = BOX_CA_SCALE * sqrt(s_j * s_k) / s_i` clamped to `[BOX_CA_MIN, BOX_CA_MAX]` (for a cube `a = b = c`,
    `C_a = (0.65, 0.65, 0.65)`, matching the classic ~0.64–0.68 cube added-mass coefficient of Patton 1965 /
    Blevins 1979; `Badge.ESTIMATE`), or isotropic `BOX_CA_CUBE = 0.65` for the cube benchmark.
- **Capsule** (local Z = symmetry axis, central cylinder + two hemispherical end caps):
  - Volume-weighted blend of its central cylinder `(1.0, 1.0, 0.25)` and two end hemispheres `(0.5, 0.5, 0.5)`
    (`Badge.ESTIMATE`).

Because MuJoCo's scalar `body_mass` is isotropic, `AddedMassRuntime` uses the isotropic principal-axis mean scalar
`C_a_eff = (C_a,x + C_a,y + C_a,z) / 3` (which equals `0.5` exactly for a sphere and `0.65` for a cube), while the
full body-frame diagonal tensor `M_a_body = diag(m_ax, m_ay, m_az)` and world-frame symmetric 3x3 tensor
`M_a_world = R M_a_body R^T` are also computed and exposed by `added_mass_tensor(...)` for directional analysis and
future anisotropic solvers.

**Submergence modes (FL-03c DoD):**
- `"full_submergence"` (default): applies full-submergence added mass `m_a = rho_w * V_total * C_a` whenever the
  geom has any submerged volume (`V_sub > 0`), and `0` when completely dry (`V_sub == 0`). Matches the honest model
  label `"근사: 부가질량(형상 계수, 완전 잠김 기준)"`.
- `"submerged_volume"`: scales added mass proportionally to the live submerged volume `m_a = rho_w * V_sub * C_a`,
  allowing smooth entry/exit across the waterline and partial-submergence stability testing.

**Model label & V5 coefficient badges:**
Exposes `ADDED_MASS_LABEL = "근사: 부가질량(형상 계수, 완전 잠김 기준)"` (which carries the required prefix
`"근사: 부가질량"`), `added_mass_labels(...)`, `added_mass_model_labels(...)`, `added_mass_coefficients(...)`, and
`added_mass_assumptions(...)` so the assumption table lists the approximation label and every active coefficient's
V5 `Badge` and `Source`.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Literal

import numpy as np

from kinetra_core import Assumption, Badge, Confidence, Quantity, Source, Unit, load_liquid
from kinetra_core.provenance import BADGE_LABEL_KO

from ..compiler.bodytree import BodyTree, Vec
from ..compiler.labels import ModelLabel
from .buoyancy import (
    BuoyancyGeom,
    WaterColumn,
    _as_rot_matrix,
    _quat_to_rot_matrix,
    submerged_geom,
    water_column_from_water_body,
)
from .water_drag import geom_total_volume

ADDED_MASS_LABEL = "근사: 부가질량(형상 계수, 완전 잠김 기준)"
"""Assumption-table and `model_labels` sentence shown when water bodies exist and added mass is enabled (FL-03c)."""

SubmergenceMode = Literal["full_submergence", "submerged_volume"]

_VOLUME_EPS = 1e-15
_MASS_CHANGE_REL_TOL = 1e-12
_MASS_CHANGE_ABS_TOL = 1e-15


# ---------------------------------------------------------------------------
# Shape added-mass coefficients (V5 provenance: every number carries Badge + Source)
# ---------------------------------------------------------------------------

_LAMB_NEWMAN_REF = (
    "Lamb, H. (1932), Hydrodynamics, 6th ed., Cambridge University Press; "
    "Newman, J. N. (1977), Marine Hydrodynamics, MIT Press, Ch. 4; accessed 2026-12-08"
)

_BLEVINS_PATTON_REF = (
    "Blevins, R. D. (1979), Formulas for Natural Frequency and Mode Shape, Van Nostrand Reinhold, Table 14-1; "
    "Patton, K. T. (1965), Tables of Hydrodynamic Mass Factors for Translational Motion, ASME Paper 65-WA/UNT-2; "
    "accessed 2026-12-08"
)


SPHERE_CA = Quantity(
    value=0.5,
    unit=Unit.ONE,
    badge=Badge.CITE,
    source=Source(
        ref=f"Exact inviscid potential-flow translational added-mass coefficient C_a = 1/2 for a sphere in an unbounded fluid. {_LAMB_NEWMAN_REF}",
        locator="Lamb (1932) §92; Newman (1977) §4.16, eq. (145)",
    ),
)
"""Exact translational added-mass coefficient `C_a = 0.5` for a sphere (`Badge.CITE`, V5)."""

CYLINDER_TRANSVERSE_CA = Quantity(
    value=1.0,
    unit=Unit.ONE,
    badge=Badge.CITE,
    source=Source(
        ref=f"Exact 2D potential-flow transverse added-mass coefficient C_a = 1.0 for an infinite circular cylinder moving normal to its axis (applied to finite cylinders without 3D end-effect reduction). {_LAMB_NEWMAN_REF}",
        locator="Lamb (1932) §68; Newman (1977) Table 4.3",
    ),
)
"""Transverse added-mass coefficient `C_a = 1.0` for a circular cylinder (`Badge.CITE`, V5)."""

CYLINDER_AXIAL_CA = Quantity(
    value=0.25,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=f"Lumped axial added-mass coefficient estimate C_a,z = 0.25 for a finite right circular cylinder moving along its axis (intermediate aspect ratio L/D ~ 1..4; true axial coefficient depends on L/D). {_BLEVINS_PATTON_REF}",
        locator="Blevins (1979) Table 14-1 (circular cylinder, axial motion)",
    ),
)
"""Axial added-mass coefficient estimate `C_a = 0.25` for a finite circular cylinder (`Badge.ESTIMATE`, V5)."""

BOX_CA = Quantity(
    value=0.65,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=f"Reference translational added-mass coefficient estimate C_a = 0.65 for a cube (literature range ~0.64-0.68), scaled by cross-section-to-length aspect ratio for non-cubic rectangular boxes. {_BLEVINS_PATTON_REF}",
        locator="Patton (1965) / Blevins (1979) Table 14-1 (rectangular prism / cube)",
    ),
)
"""Reference cube added-mass coefficient `C_a = 0.65` (`Badge.ESTIMATE`, V5)."""

CAPSULE_CA_NOTE = Quantity(
    value=0.75,
    unit=Unit.ONE,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=f"Nominal isotropic added-mass coefficient estimate for a capsule; per-geom coefficient blends cylinder (1.0, 1.0, 0.25) and spherical end-caps (0.5, 0.5, 0.5) by volume fraction. {_BLEVINS_PATTON_REF}",
        locator="FL-03c capsule volume-weighted decomposition (packages/engine/src/kinetra_engine/fluid/added_mass.py)",
    ),
)
"""Nominal capsule added-mass coefficient entry for assumption-table disclosure (`Badge.ESTIMATE`, V5)."""

# Aspect-ratio clamp bounds for rectangular box principal coefficients (prevent extreme thin-plate blowup)
_BOX_CA_MIN = 0.10
_BOX_CA_MAX = 3.00


# ---------------------------------------------------------------------------
# Principal added-mass coefficients & tensor computation
# ---------------------------------------------------------------------------


def geom_added_mass_coefficients(geom: BuoyancyGeom) -> tuple[float, float, float]:
    """Principal translational added-mass coefficients `(C_ax, C_ay, C_az)` in the geom's local frame.

    Each component multiplies `rho_liquid * V_ref` to give the principal added mass [kg] along the geom's
    local X, Y, Z axes:

    - `sphere`: `(0.5, 0.5, 0.5)` (`SPHERE_CA`, `Badge.CITE`).
    - `cylinder` (local Z = axis): `(1.0, 1.0, 0.25)` (`CYLINDER_TRANSVERSE_CA`, `CYLINDER_AXIAL_CA`).
    - `box` (full sides `a, b, c = 2*hx, 2*hy, 2*hz`):
      `C_a,i = clamp(BOX_CA * sqrt(s_j * s_k) / s_i, 0.10, 3.00)` so a cube has `(0.65, 0.65, 0.65)`,
      a flat plate moving normal to its broad face has larger `C_a`, and edge-on motion has smaller `C_a`.
    - `capsule` (local Z = axis): volume-weighted blend of its central cylinder and two hemispherical end caps.
    """
    if geom.kind == "sphere":
        ca = SPHERE_CA.value
        return (ca, ca, ca)

    if geom.kind == "cylinder":
        ct = CYLINDER_TRANSVERSE_CA.value
        cz = CYLINDER_AXIAL_CA.value
        return (ct, ct, cz)

    if geom.kind == "box":
        a, b, c = 2.0 * geom.size[0], 2.0 * geom.size[1], 2.0 * geom.size[2]
        if a <= 0.0 or b <= 0.0 or c <= 0.0:
            raise ValueError(f"geom {geom.name!r}: box half-extents must be > 0, got {geom.size}")
        base = BOX_CA.value
        cax = min(_BOX_CA_MAX, max(_BOX_CA_MIN, base * math.sqrt(b * c) / a))
        cay = min(_BOX_CA_MAX, max(_BOX_CA_MIN, base * math.sqrt(a * c) / b))
        caz = min(_BOX_CA_MAX, max(_BOX_CA_MIN, base * math.sqrt(a * b) / c))
        return (cax, cay, caz)

    if geom.kind == "capsule":
        r, hl = geom.size[0], geom.size[1]
        if r <= 0.0 or hl < 0.0:
            raise ValueError(f"geom {geom.name!r}: capsule requires radius > 0 and half_length >= 0, got {geom.size}")
        v_cyl = math.pi * r * r * (2.0 * hl)
        v_sph = (4.0 / 3.0) * math.pi * r * r * r
        v_tot = v_cyl + v_sph
        f_cyl = v_cyl / v_tot
        f_sph = v_sph / v_tot
        cs = SPHERE_CA.value
        ct = CYLINDER_TRANSVERSE_CA.value
        cz = CYLINDER_AXIAL_CA.value
        c_xy = f_cyl * ct + f_sph * cs
        c_z = f_cyl * cz + f_sph * cs
        return (c_xy, c_xy, c_z)

    raise ValueError(f"geom {geom.name!r}: unsupported added-mass proxy kind {geom.kind!r}")


def geom_isotropic_ca(geom: BuoyancyGeom) -> float:
    """Isotropic scalar added-mass coefficient `(C_ax + C_ay + C_az) / 3` for MuJoCo scalar `body_mass`."""
    cax, cay, caz = geom_added_mass_coefficients(geom)
    return (cax + cay + caz) / 3.0


@dataclass(frozen=True)
class AddedMassGeom:
    """Precomputed added-mass parameters for one collision proxy geom belonging to a rigid body."""

    geom: BuoyancyGeom
    total_volume: float  # geometric volume [m^3]
    principal_ca: tuple[float, float, float]  # (C_ax, C_ay, C_az) in geom local frame
    isotropic_ca: float  # mean (C_ax + C_ay + C_az) / 3


@dataclass(frozen=True)
class BodyAddedMass:
    """Compiled added-mass proxy geoms for one rigid body in a `BodyTree`."""

    body: str
    geoms: tuple[AddedMassGeom, ...]

    @property
    def total_volume(self) -> float:
        return math.fsum(g.total_volume for g in self.geoms)


@dataclass(frozen=True)
class AddedMass:
    """Compiled added-mass configuration for a run."""

    bodies: tuple[BodyAddedMass, ...]
    waters: tuple[WaterColumn, ...]
    enabled: bool = True
    mode: SubmergenceMode = "full_submergence"
    scale: float = 1.0

    def __post_init__(self) -> None:
        if self.mode not in ("full_submergence", "submerged_volume"):
            raise ValueError(f"unsupported submergence mode {self.mode!r}")
        if not (math.isfinite(self.scale) and self.scale >= 0.0):
            raise ValueError(f"added-mass scale must be finite and >= 0, got {self.scale}")

    @property
    def active(self) -> bool:
        """True iff added mass is enabled, scale > 0, and at least one water column exists."""
        return self.enabled and self.scale > 0.0 and len(self.waters) > 0


@dataclass(frozen=True)
class AddedMassEstimate:
    """Instantaneous translational added-mass result on one rigid body in the world frame."""

    submerged_volume: float  # [m^3] live submerged volume across all water columns
    submerged_fraction: float  # in [0, 1]
    reference_volume: float  # [m^3] effective volume used for scaling (full or submerged per `mode`)
    scalar_mass: float  # [kg] isotropic effective added mass applied to MuJoCo `body_mass`
    tensor_world: tuple[tuple[float, float, float], tuple[float, float, float], tuple[float, float, float]]
    """Symmetric 3x3 world-frame translational added-mass tensor `M_a` [kg]; `trace(M_a) / 3 == scalar_mass`."""


@dataclass(frozen=True)
class AddedMassCoefficientEntry:
    """One added-mass coefficient entry exposed for assumption-table display with its V5 badge."""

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


def _geom_submerged_reference_mass_factor(
    columns: tuple[WaterColumn, ...],
    item: AddedMassGeom,
    body_pos: Vec,
    body_rot: Any,
    mode: SubmergenceMode,
) -> tuple[float, float, float]:
    """Return `(v_sub, v_ref, rho_v_ref)` for one geom across disjoint/overlapping water columns.

    - `v_sub` [m^3]: clamped total submerged volume across `columns` (`<= item.total_volume`).
    - `v_ref` [m^3]: volume used for added-mass scaling (`item.total_volume` in `full_submergence` when `v_sub > 0`,
      else `v_sub` in `submerged_volume`).
    - `rho_v_ref` [kg]: displaced liquid mass scale `sum_w rho_w * V_ref_w`.
    """
    if not columns or item.total_volume <= _VOLUME_EPS:
        return 0.0, 0.0, 0.0

    v_tot = item.total_volume
    v_sub_total = 0.0
    rho_v_sub = 0.0
    for col in columns:
        sub = submerged_geom(col, item.geom, body_pos, body_rot)
        if sub.volume <= _VOLUME_EPS:
            continue
        remaining = v_tot - v_sub_total
        if remaining <= _VOLUME_EPS:
            break
        v_used = min(sub.volume, remaining)
        v_sub_total += v_used
        rho_v_sub += col.density * v_used

    if v_sub_total <= _VOLUME_EPS:
        return 0.0, 0.0, 0.0

    if mode == "full_submergence":
        rho_eff = rho_v_sub / v_sub_total
        return v_sub_total, v_tot, rho_eff * v_tot

    return v_sub_total, v_sub_total, rho_v_sub


def added_mass_tensor(
    waters: WaterColumn | Sequence[WaterColumn],
    geoms: Sequence[AddedMassGeom],
    *,
    body_pos: Vec = (0.0, 0.0, 0.0),
    body_rot: Any = None,
    mode: SubmergenceMode = "full_submergence",
    scale: float = 1.0,
) -> AddedMassEstimate:
    """Compute world-frame 3x3 translational added-mass tensor and isotropic scalar added mass for one body.

    For each geom `g` with world rotation `R_g = R_body @ R_geom`, principal coefficients `(C_ax, C_ay, C_az)`,
    and displaced fluid mass factor `rho_v_ref` [kg]:

        M_a_g = scale * rho_v_ref * R_g @ diag(C_ax, C_ay, C_az) @ R_g^T

    Summing over all proxy geoms yields a symmetric positive semi-definite 3x3 world-frame tensor `M_a` whose
    isotropic scalar `trace(M_a) / 3` equals `sum_g scale * rho_v_ref * isotropic_ca_g`.
    """
    if mode not in ("full_submergence", "submerged_volume"):
        raise ValueError(f"unsupported submergence mode {mode!r}")
    if not (math.isfinite(scale) and scale >= 0.0):
        raise ValueError(f"scale must be finite and >= 0, got {scale}")

    columns: tuple[WaterColumn, ...] = (waters,) if isinstance(waters, WaterColumn) else tuple(waters)
    r_body = np.eye(3, dtype=np.float64) if body_rot is None else _as_rot_matrix(body_rot)

    total_vol = 0.0
    total_sub_vol = 0.0
    total_ref_vol = 0.0
    tensor = np.zeros((3, 3), dtype=np.float64)

    for item in geoms:
        total_vol += item.total_volume
        if not columns or scale == 0.0:
            continue
        v_sub, v_ref, rho_v_ref = _geom_submerged_reference_mass_factor(columns, item, body_pos, r_body, mode)
        total_sub_vol += v_sub
        total_ref_vol += v_ref
        if rho_v_ref <= 0.0:
            continue

        r_geom_world = r_body @ _quat_to_rot_matrix(item.geom.quat)
        diag_ca = np.array(item.principal_ca, dtype=np.float64) * (scale * rho_v_ref)
        # R @ diag(d) @ R^T = (R * d) @ R^T
        tensor += (r_geom_world * diag_ca) @ r_geom_world.T

    # Symmetrize against floating-point rounding
    tensor = 0.5 * (tensor + tensor.T)
    scalar_mass = float(np.trace(tensor) / 3.0)
    sub_frac = min(1.0, total_sub_vol / total_vol) if total_vol > _VOLUME_EPS else 0.0
    tensor_tuple = (
        (float(tensor[0, 0]), float(tensor[0, 1]), float(tensor[0, 2])),
        (float(tensor[1, 0]), float(tensor[1, 1]), float(tensor[1, 2])),
        (float(tensor[2, 0]), float(tensor[2, 1]), float(tensor[2, 2])),
    )
    return AddedMassEstimate(
        submerged_volume=float(total_sub_vol),
        submerged_fraction=float(sub_frac),
        reference_volume=float(total_ref_vol),
        scalar_mass=scalar_mass,
        tensor_world=tensor_tuple,
    )


def effective_mass_and_gravcomp(
    base_mass: float,
    added_mass: float,
    base_gravcomp: float = 0.0,
) -> tuple[float, float]:
    """Compute `(m_eff, gravcomp_eff)` preserving the body's true gravitational weight `m_0 * (1 - g_0) * g`.

    When `base_gravcomp == 0.0` (standard rigid body):
        `m_eff = base_mass + added_mass`
        `gravcomp_eff = added_mass / (base_mass + added_mass)`
    So MuJoCo's gravity force `m_eff * (1 - gravcomp_eff) * g == base_mass * g` identically.
    """
    if not (math.isfinite(base_mass) and base_mass >= 0.0):
        raise ValueError(f"base_mass must be finite and >= 0, got {base_mass}")
    if not (math.isfinite(added_mass) and added_mass >= 0.0):
        raise ValueError(f"added_mass must be finite and >= 0, got {added_mass}")
    if not math.isfinite(base_gravcomp):
        raise ValueError(f"base_gravcomp must be finite, got {base_gravcomp}")

    if added_mass <= 0.0 or base_mass <= 0.0:
        return float(base_mass), float(base_gravcomp)

    m_eff = base_mass + added_mass
    gravcomp_eff = 1.0 - (1.0 - base_gravcomp) * (base_mass / m_eff)
    return float(m_eff), float(gravcomp_eff)


# ---------------------------------------------------------------------------
# Compiler, model labels, and assumption-table coefficient badges
# ---------------------------------------------------------------------------


def compile_added_mass(
    tree: BodyTree,
    waters: Sequence[WaterColumn | Any] = (),
    *,
    enabled: bool = True,
    mode: SubmergenceMode = "full_submergence",
    scale: float = 1.0,
    liquids_directory: Path | None = None,
) -> AddedMass:
    """Compile per-body added-mass proxy geoms and water columns.

    `waters` accepts `WaterColumn` instances or `WaterBody` objects (resolved via `kinetra_core.load_liquid`).
    Setting `enabled=False` compiles the configuration cleanly while disabling all inertia modifications at runtime.
    """
    resolved_waters = tuple(
        w if isinstance(w, WaterColumn) else water_column_from_water_body(w, liquids_directory=liquids_directory)
        for w in waters
    )
    bodies: list[BodyAddedMass] = []
    for b in tree.bodies:
        am_geoms: list[AddedMassGeom] = []
        for g in b.geoms:
            bg = BuoyancyGeom.from_body_geom(g)
            pca = geom_added_mass_coefficients(bg)
            am_geoms.append(
                AddedMassGeom(
                    geom=bg,
                    total_volume=geom_total_volume(bg),
                    principal_ca=pca,
                    isotropic_ca=(pca[0] + pca[1] + pca[2]) / 3.0,
                )
            )
        bodies.append(BodyAddedMass(body=b.id, geoms=tuple(am_geoms)))

    return AddedMass(
        bodies=tuple(bodies),
        waters=resolved_waters,
        enabled=enabled,
        mode=mode,
        scale=scale,
    )


def added_mass_labels(waters: Sequence[Any], *, enabled: bool = True) -> tuple[str, ...]:
    """Return `(ADDED_MASS_LABEL,)` when at least one water body is present and added mass is enabled, else `()`."""
    return (ADDED_MASS_LABEL,) if (enabled and len(waters) > 0) else ()


def added_mass_model_labels(waters: Sequence[Any], *, enabled: bool = True) -> tuple[ModelLabel, ...]:
    """Return `(ModelLabel(ADDED_MASS_LABEL, ...),)` when water is present and added mass is enabled, else `()`."""
    if enabled and len(waters) > 0:
        return (ModelLabel(ADDED_MASS_LABEL, "buoyancy", None, None, None, None),)
    return ()


def added_mass_coefficients(added_mass: AddedMass) -> tuple[AddedMassCoefficientEntry, ...]:
    """Return deduplicated FL-03c added-mass coefficient entries (with V5 badges & sources) used by `added_mass`.

    Returns `()` when added mass is disabled or no water bodies are present.
    """
    if not added_mass.active:
        return ()

    kinds: set[str] = {g.geom.kind for b in added_mass.bodies for g in b.geoms}
    entries: list[AddedMassCoefficientEntry] = []
    if "sphere" in kinds:
        entries.append(AddedMassCoefficientEntry("added_mass_ca_sphere", "부가질량 계수(구, C_a)", SPHERE_CA))
    if "box" in kinds:
        entries.append(AddedMassCoefficientEntry("added_mass_ca_box", "부가질량 계수(상자 기준, C_a)", BOX_CA))
    if "cylinder" in kinds:
        entries.append(
            AddedMassCoefficientEntry(
                "added_mass_ca_cylinder_transverse",
                "부가질량 계수(원통 횡방향, C_a)",
                CYLINDER_TRANSVERSE_CA,
            )
        )
        entries.append(
            AddedMassCoefficientEntry(
                "added_mass_ca_cylinder_axial",
                "부가질량 계수(원통 축방향, C_a)",
                CYLINDER_AXIAL_CA,
            )
        )
    if "capsule" in kinds:
        entries.append(AddedMassCoefficientEntry("added_mass_ca_capsule", "부가질량 계수(캡슐, C_a)", CAPSULE_CA_NOTE))
    return tuple(entries)


def added_mass_assumptions(added_mass: AddedMass) -> tuple[Assumption, ...]:
    """Return assumption-table `Assumption` rows carrying every active added-mass coefficient and its V5 badge."""
    return tuple(entry.to_assumption() for entry in added_mass_coefficients(added_mass))


# ---------------------------------------------------------------------------
# MuJoCo runtime integration (FL-01 inertia augmentation + gravcomp + mj_setConst)
# ---------------------------------------------------------------------------


class AddedMassRuntime:
    """Per-run added-mass inertia updater against a compiled MuJoCo model.

    Follows the FL-01 recommendation (`docs/research/fluids/mujoco-water.md` 5, 7.3):
    - Never uses MuJoCo's global medium (`opt.density`, `opt.viscosity`) or lagged acceleration forces.
    - For each submerged rigid body `bid`, updates:
          `model.body_mass[bid] = m_0 + m_a`
          `model.body_gravcomp[bid] = 1 - (1 - g_0) * m_0 / (m_0 + m_a)`
    - Whenever any body's mass changes, calls `mujoco.mj_setConst(model, scratch_data)` using an isolated
      internal `MjData` scratch buffer so `body_subtreemass`, `body_invweight0`, and `dof_invweight0` stay
      consistent across articulated joint trees while live `data.qpos`, `data.qvel`, `data.time`, and
      `data.xfrc_applied` are completely untouched.
    - When `added_mass.active` is `False` (disabled or no water), `update()` is a no-op and touches nothing.

    **Step order:**
    Because MuJoCo assembles the mass matrix `qM` and gravity vector `qfrc_bias` inside `mj_step1`, call
    `runtime.update(data)` **before** `mj_step1`:

        added_mass_runtime.update(data)
        mujoco.mj_step1(model, data)
        # water_drag.apply(data), buoyancy.apply(data)
        mujoco.mj_step2(model, data)
        # buoyancy.restore(data), water_drag.restore(data)
    """

    def __init__(self, model: Any, added_mass: AddedMass) -> None:
        import mujoco

        self.model = model
        self.added_mass = added_mass
        self._scratch = mujoco.MjData(model)
        self._base_mass: np.ndarray = np.array(model.body_mass, dtype=np.float64, copy=True)
        self._base_gravcomp: np.ndarray = np.array(model.body_gravcomp, dtype=np.float64, copy=True)
        self._rows: list[tuple[int, str, tuple[AddedMassGeom, ...]]] = []
        for b in added_mass.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid < 0:
                raise ValueError(f"body {b.body!r}: the model has no body of that name (compile it from the same tree)")
            self._rows.append((bid, b.body, b.geoms))
        self._last_estimates: dict[str, AddedMassEstimate] = {}
        self._const_update_count: int = 0

    @property
    def const_update_count(self) -> int:
        """Number of times `mj_setConst` was invoked due to mass changes (diagnostic / performance counter)."""
        return self._const_update_count

    @property
    def last_estimates(self) -> dict[str, AddedMassEstimate]:
        """Most recent `AddedMassEstimate` per body name computed during `update(data)`."""
        return dict(self._last_estimates)

    def rebind(self, model: Any) -> None:
        """Follow a recompiled model (e.g. after a break or separation) by body name."""
        import mujoco

        self.model = model
        self._scratch = mujoco.MjData(model)
        self._base_mass = np.array(model.body_mass, dtype=np.float64, copy=True)
        self._base_gravcomp = np.array(model.body_gravcomp, dtype=np.float64, copy=True)
        rows: list[tuple[int, str, tuple[AddedMassGeom, ...]]] = []
        for b in self.added_mass.bodies:
            bid = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, b.body)
            if bid >= 0:
                rows.append((bid, b.body, b.geoms))
        self._rows = rows
        self._last_estimates = {}

    def restore(self) -> None:
        """Restore `model.body_mass`, `model.body_gravcomp`, and derived constants back to the base dry model."""
        import mujoco

        changed = False
        for bid, _, _ in self._rows:
            if (
                abs(float(self.model.body_mass[bid]) - float(self._base_mass[bid])) > _MASS_CHANGE_ABS_TOL
                or abs(float(self.model.body_gravcomp[bid]) - float(self._base_gravcomp[bid])) > _MASS_CHANGE_ABS_TOL
            ):
                self.model.body_mass[bid] = self._base_mass[bid]
                self.model.body_gravcomp[bid] = self._base_gravcomp[bid]
                changed = True
        if changed:
            mujoco.mj_setConst(self.model, self._scratch)
            self._const_update_count += 1
        self._last_estimates = {}

    def update(self, data: Any) -> None:
        """Update `model.body_mass`, `model.body_gravcomp`, and (if changed) `mj_setConst` from current body poses.

        Computes `mj_kinematics(model, data)` first so `data.xpos` and `data.xmat` reflect the current `data.qpos`
        even on step 0 before the first `mj_step1`. Does not mutate `data.qpos`, `data.qvel`, or `data.xfrc_applied`.
        """
        import mujoco

        if not self.added_mass.active:
            return

        mujoco.mj_kinematics(self.model, data)

        waters = self.added_mass.waters
        mode = self.added_mass.mode
        scale = self.added_mass.scale
        changed = False
        estimates: dict[str, AddedMassEstimate] = {}

        for bid, body_name, geoms in self._rows:
            base_m = float(self._base_mass[bid])
            base_gc = float(self._base_gravcomp[bid])
            if not geoms or base_m <= 0.0:
                continue

            pos = data.xpos[bid]
            est = added_mass_tensor(
                waters,
                geoms,
                body_pos=(float(pos[0]), float(pos[1]), float(pos[2])),
                body_rot=data.xmat[bid],
                mode=mode,
                scale=scale,
            )
            estimates[body_name] = est
            m_eff, gc_eff = effective_mass_and_gravcomp(base_m, est.scalar_mass, base_gc)

            cur_m = float(self.model.body_mass[bid])
            cur_gc = float(self.model.body_gravcomp[bid])
            tol_m = max(_MASS_CHANGE_ABS_TOL, _MASS_CHANGE_REL_TOL * max(abs(cur_m), abs(m_eff)))
            tol_gc = max(_MASS_CHANGE_ABS_TOL, _MASS_CHANGE_REL_TOL)
            if abs(cur_m - m_eff) > tol_m or abs(cur_gc - gc_eff) > tol_gc:
                self.model.body_mass[bid] = m_eff
                self.model.body_gravcomp[bid] = gc_eff
                changed = True

        self._last_estimates = estimates
        if changed:
            mujoco.mj_setConst(self.model, self._scratch)
            self._const_update_count += 1

    def step(self, data: Any) -> None:
        """One standalone step with added mass: `update(data)` -> `mj_step1` -> `mj_step2`."""
        import mujoco

        self.update(data)
        mujoco.mj_step1(self.model, data)
        mujoco.mj_step2(self.model, data)
