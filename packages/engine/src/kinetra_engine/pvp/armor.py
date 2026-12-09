r"""Game-level armor plate part definition & structural load threshold evaluation (CB-04d, #318).

Implements an abstract structural armor plate part (`armor_plate`) for Kinetra's combat mode under the
strict safety line in `docs/process/combat-safety-line.md` and `docs/plan/studio-plan.md` §15.3:

- **Strict safety line (`combat-safety-line.md` §1, §2.1, §2.3, §5)**:
  - Strictly game-level abstract structural plate physics: declared material (from Kinetra's cited
    B-07 `material_catalog`), thickness [m], and support edge span [m].
  - `export_policy` is unconditionally `ExportPolicy.GAME_ONLY` (`"game_only"`) and `category` is
    `PartCategory.ARMOR_PLATE`; the plate is permanently blocked from BOM, STEP/STL CAD, hardware
    specification sheets, drawings, and S5 kits via `kinetra_core.export_policy`.
  - NO terminal ballistics (no penetration depth, no RHA equivalence, no spalling/fragmentation),
    NO explosives/propellants/warheads/fuzes, NO real weapon names/calibers or military armor specs.
- **Force-only break threshold via X-04a (`kinetra_engine.break_threshold.critical_load`)**:
  - Cross-section area $A = t \times L_{\text{support}}$ (plate thickness [m] × supported edge length [m])
    modeled as `kinetra_engine.break_threshold.Rectangle(width=support_span, height=thickness)`.
  - Critical load $P_{\text{crit}} = S \times A$ [N] computed strictly through X-04a
    `critical_load(material, Rectangle(...), mode)` (default `LoadMode.TENSION`: $P_{\text{crit}} = S \cdot t \cdot L_{\text{support}}$;
    `LoadMode.SHEAR` also supported for ductile metals with `shear_planes` 1 or 2 via X-04a).
  - The threshold [N] is compared **strictly against applied structural force load [N]** (and, in
    runtime MuJoCo runs, against the X-04b/X-10 fixed-window mean constraint force `BreakWatch` over
    `BREAK_LOAD_WINDOW` = 0.02 s). Impulse [N*s] and kinetic energy [J] are **refused** if passed for
    direct comparison against the force threshold (`Unit.N` only; impact comparison load is CB-05b's scope).
- **V1 honest labels & V5 provenance**:
  - Every evaluation, assumption table entry, and inspector view carries the mandatory labels:
    * `ARMOR_RULE_LABEL_KO`: `"게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)"`
    * `SIMPLIFIED_MODEL_LABEL`: `"단순화 모델"`
    * `GAME_PHYSICS_SAFETY_LABEL`: `"게임 물리입니다. 실제 무기의 성능이 아닙니다"`
  - Reuses cited catalog material density & yield/fracture strength (`Badge.CITE`) without duplicating
    or hardcoding material constants, planet gravity literals, or liquid density literals.
  - Exposes the X-04a mixed strength basis warning (`StrengthBasis.TYPICAL` vs
    `StrengthBasis.SPECIFIED_MINIMUM`) so thresholds of different materials are never ranked directly.
"""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from enum import StrEnum
from typing import Annotated, Any, Literal

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BREAK_LOAD_WINDOW,
    MAX_TIMESTEP_S,
    Assumption,
    AssumptionTable,
    AxisExpr,
    Badge,
    Box,
    BreakEvent,
    BreakThreshold,
    Confidence,
    DesignSpec,
    FixedDistribution,
    Instance,
    Joint,
    JointKind,
    MassProperties,
    Material,
    ParamDef,
    ParamTerm,
    ParamValue,
    PartDef,
    Pose,
    Position,
    Project,
    Quantity,
    Quaternion,
    RunCompleted,
    Shape,
    ShapeComponent,
    SnapPoint,
    SnapRef,
    Source,
    Unit,
    VerdictAssumptionTable,
    World,
    WorldPosition,
    load_body,
    load_material_catalog,
    verdict_assumption_table,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import ForceN
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    ExportPolicy,
    ExportTarget,
    PartCategory,
    PartExportEligibility,
    PolicyPartDef,
    evaluate_part_export_policy,
    has_real_weapon_designation,
    validate_catalog_part_policy,
)
from kinetra_engine.break_threshold import (
    SIMPLIFIED_MODEL_LABEL,
    BreakThresholdError,
    CriticalLoad,
    LoadMode,
    Rectangle,
    StrengthBasis,
    critical_load,
)
from kinetra_engine.compiler import BREAK_LABEL, BreakWatch
from kinetra_engine.parts import mass_properties
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.run import PreviewRun, compile_project

# ---------------------------------------------------------------------------
# Mandatory labels & constants (CB-04d DoD, combat-safety-line.md, X-04a)
# ---------------------------------------------------------------------------

ARMOR_RULE_LABEL_KO: str = "게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)"
"""Mandatory label shown in the assumption table and inspector (CB-04d DoD item 3)."""

ARMOR_RULE_SHORT_LABEL_KO: str = "게임 규칙: 장갑 파단"
"""Short badge label from `docs/process/combat-safety-line.md` §2.1."""

ARMOR_SIMPLIFIED_MODEL_LABEL: str = SIMPLIFIED_MODEL_LABEL
"""Re-exported X-04a `"단순화 모델"` label required alongside every computed armor break threshold."""

ARMOR_GAME_PHYSICS_LABEL: str = GAME_PHYSICS_SAFETY_LABEL
"""Non-removable combat safety disclaimer (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`)."""

ARMOR_EXPORT_POLICY: ExportPolicy = ExportPolicy.GAME_ONLY
"""Every armor plate part MUST declare `export_policy="game_only"` (combat-safety-line.md §1 item 5)."""

ARMOR_PART_CATEGORY: PartCategory = PartCategory.ARMOR_PLATE
"""Catalog category for armor plates (`kinetra_core.export_policy.PartCategory.ARMOR_PLATE`)."""

ARMOR_DEFAULT_PART_ID: str = "armor-plate"
ARMOR_DEFAULT_PART_NAME: str = "Armor plate (game-level structural plate)"

ARMOR_PARAM_LENGTH: str = "length"
ARMOR_PARAM_WIDTH: str = "width"
ARMOR_PARAM_THICKNESS: str = "thickness"
ARMOR_PARAM_SUPPORT_SPAN: str = "support_span"

ARMOR_SNAP_MOUNT: str = "mount"
ARMOR_SNAP_FRONT: str = "front"
ARMOR_SNAP_EDGE_XP: str = "edge-xp"
ARMOR_SNAP_EDGE_XN: str = "edge-xn"
ARMOR_SNAP_EDGE_YP: str = "edge-yp"
ARMOR_SNAP_EDGE_YN: str = "edge-yn"

# Abstract game-scale dimension defaults & ranges [m] (badge: 기본값; NOT a military armor spec).
DEFAULT_PLATE_LENGTH_M: float = 0.40
MIN_PLATE_LENGTH_M: float = 0.05
MAX_PLATE_LENGTH_M: float = 2.00

DEFAULT_PLATE_WIDTH_M: float = 0.30
MIN_PLATE_WIDTH_M: float = 0.05
MAX_PLATE_WIDTH_M: float = 2.00

DEFAULT_PLATE_THICKNESS_M: float = 0.010
MIN_PLATE_THICKNESS_M: float = 0.001
MAX_PLATE_THICKNESS_M: float = 0.100

DEFAULT_SUPPORT_SPAN_M: float = 0.30
MIN_SUPPORT_SPAN_M: float = 0.02
MAX_SUPPORT_SPAN_M: float = 2.00

# Forbidden real-world armor / terminal-ballistics terminology for safety-line compliance checks.
_FORBIDDEN_ARMOR_TERMS: tuple[str, ...] = (
    "rha",
    "rolled homogeneous",
    "chobham",
    "dorchester",
    "era",
    "explosive reactive",
    "nera",
    "mil-dtl",
    "mil-a-",
    "stanag",
    "nij level",
    "v50",
    "ballistic limit",
    "penetration depth",
    "spall",
    "apfsds",
    "heat-fs",
    "hesh",
    "depleted uranium",
    "관통 깊이",
    "종말탄도",
    "파편",
    "폭발 반응 장갑",
)

_DEFAULT_DIM_SOURCE = Source(
    ref=(
        "CB-04d armor plate: abstract game-scale plate dimension default/range chosen by Kinetra; "
        "not a real-world armor specification or military standard (export_policy=game_only)"
    ),
    locator="docs/process/combat-safety-line.md §2.1",
)

_DEFAULT_SNAP_SOURCE = Source(
    ref=(
        "CB-04d armor plate: snap frame convention (+Z outward normal of the plate face/edge); "
        "mount sits on the rear (-Z) face and front on the outer (+Z) face"
    ),
    locator="docs/process/combat-safety-line.md §2.1",
)

_DEFAULT_SHAPE_SOURCE = Source(
    ref=(
        "CB-04d armor plate: single homogeneous rectangular box slab (length x width x thickness); "
        "simplified game-level rigid body, not a real armor assembly"
    ),
    locator="docs/process/combat-safety-line.md §2.1",
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]


class ArmorPlateError(ValueError):
    """Raised when an armor plate definition, load comparison unit, or safety-line check is invalid."""


class ArmorSupportEdge(StrEnum):
    """Which plate edge (or explicit `support_span`) defines the supported cross-section width."""

    WIDTH = "width"
    LENGTH = "length"
    EXPLICIT = "explicit"


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# ---------------------------------------------------------------------------
# Part definition builder (`PolicyPartDef` + plain `PartDef` for `Project`)
# ---------------------------------------------------------------------------


def _default_qty(value: float, unit: Unit = Unit.M, source: Source = _DEFAULT_DIM_SOURCE) -> Quantity:
    return Quantity(value=float(value), unit=unit, badge=Badge.DEFAULT, source=source)


def _axis_param(name: str, factor: float = 1.0, offset: float = 0.0) -> AxisExpr:
    return AxisExpr(offset=offset, terms=(ParamTerm(param=name, factor=factor),))


def _axis_zero() -> AxisExpr:
    return AxisExpr(offset=0.0, terms=())


def _check_armor_name_safety(part_id: str, name: str) -> None:
    """Reject real weapon designations or military armor specification names (`combat-safety-line.md` §2.3)."""
    if has_real_weapon_designation(part_id, name):
        raise ArmorPlateError(
            f"armor plate {part_id!r} ({name!r}) references a real weapon system or military designation "
            "(forbidden by combat-safety-line.md §2.3)"
        )
    combined = f"{part_id} {name}".casefold()
    for term in _FORBIDDEN_ARMOR_TERMS:
        if term in combined:
            raise ArmorPlateError(
                f"armor plate {part_id!r} ({name!r}) contains forbidden real-world armor/ballistic term "
                f"{term!r} (forbidden by combat-safety-line.md)"
            )


def _armor_parameters(
    *,
    default_length_m: float,
    default_width_m: float,
    default_thickness_m: float,
    default_support_span_m: float,
) -> tuple[ParamDef, ...]:
    return (
        ParamDef(
            name=ARMOR_PARAM_LENGTH,
            unit=Unit.M,
            default=_default_qty(default_length_m),
            min=_default_qty(MIN_PLATE_LENGTH_M),
            max=_default_qty(MAX_PLATE_LENGTH_M),
        ),
        ParamDef(
            name=ARMOR_PARAM_WIDTH,
            unit=Unit.M,
            default=_default_qty(default_width_m),
            min=_default_qty(MIN_PLATE_WIDTH_M),
            max=_default_qty(MAX_PLATE_WIDTH_M),
        ),
        ParamDef(
            name=ARMOR_PARAM_THICKNESS,
            unit=Unit.M,
            default=_default_qty(default_thickness_m),
            min=_default_qty(MIN_PLATE_THICKNESS_M),
            max=_default_qty(MAX_PLATE_THICKNESS_M),
        ),
        ParamDef(
            name=ARMOR_PARAM_SUPPORT_SPAN,
            unit=Unit.M,
            default=_default_qty(default_support_span_m),
            min=_default_qty(MIN_SUPPORT_SPAN_M),
            max=_default_qty(MAX_SUPPORT_SPAN_M),
        ),
    )


def _armor_snap_points() -> tuple[SnapPoint, ...]:
    half_rot = math.sqrt(0.5)
    return (
        SnapPoint(
            id=ARMOR_SNAP_FRONT,
            kind="face",
            accepts=("face", "end"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_zero(), y=_axis_zero(), z=_axis_param(ARMOR_PARAM_THICKNESS, 0.5)),
            orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        ),
        SnapPoint(
            id=ARMOR_SNAP_MOUNT,
            kind="face",
            accepts=("face", "end", "armor_mount"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_zero(), y=_axis_zero(), z=_axis_param(ARMOR_PARAM_THICKNESS, -0.5)),
            orientation=Quaternion(x=1.0, y=0.0, z=0.0, w=0.0),
        ),
        SnapPoint(
            id=ARMOR_SNAP_EDGE_XP,
            kind="edge",
            accepts=("end", "edge"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_param(ARMOR_PARAM_LENGTH, 0.5), y=_axis_zero(), z=_axis_zero()),
            orientation=Quaternion(x=0.0, y=half_rot, z=0.0, w=half_rot),
        ),
        SnapPoint(
            id=ARMOR_SNAP_EDGE_XN,
            kind="edge",
            accepts=("end", "edge"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_param(ARMOR_PARAM_LENGTH, -0.5), y=_axis_zero(), z=_axis_zero()),
            orientation=Quaternion(x=0.0, y=-half_rot, z=0.0, w=half_rot),
        ),
        SnapPoint(
            id=ARMOR_SNAP_EDGE_YP,
            kind="edge",
            accepts=("end", "edge"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_zero(), y=_axis_param(ARMOR_PARAM_WIDTH, 0.5), z=_axis_zero()),
            orientation=Quaternion(x=-half_rot, y=0.0, z=0.0, w=half_rot),
        ),
        SnapPoint(
            id=ARMOR_SNAP_EDGE_YN,
            kind="edge",
            accepts=("end", "edge"),
            badge=Badge.DEFAULT,
            source=_DEFAULT_SNAP_SOURCE,
            position=Position(x=_axis_zero(), y=_axis_param(ARMOR_PARAM_WIDTH, -0.5), z=_axis_zero()),
            orientation=Quaternion(x=half_rot, y=0.0, z=0.0, w=half_rot),
        ),
    )


def _armor_shape() -> Shape:
    return Shape(
        badge=Badge.DEFAULT,
        source=_DEFAULT_SHAPE_SOURCE,
        components=(
            ShapeComponent(
                id="slab",
                operation="add",
                primitive=Box(
                    kind="box",
                    size_x=_axis_param(ARMOR_PARAM_LENGTH, 1.0),
                    size_y=_axis_param(ARMOR_PARAM_WIDTH, 1.0),
                    size_z=_axis_param(ARMOR_PARAM_THICKNESS, 1.0),
                ),
                position=Position(x=_axis_zero(), y=_axis_zero(), z=_axis_zero()),
                orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            ),
        ),
    )


def build_armor_plate_part_def(
    *,
    part_id: str = ARMOR_DEFAULT_PART_ID,
    name: str = ARMOR_DEFAULT_PART_NAME,
    default_length_m: float = DEFAULT_PLATE_LENGTH_M,
    default_width_m: float = DEFAULT_PLATE_WIDTH_M,
    default_thickness_m: float = DEFAULT_PLATE_THICKNESS_M,
    default_support_span_m: float | None = None,
) -> PolicyPartDef:
    """Create a policy-enforced armor plate `PolicyPartDef` (`export_policy='game_only'`, `category='armor_plate'`).

    The returned definition passes `validate_catalog_part_policy` and is permanently denied on every
    physical export target (BOM, STEP/STL, hardware spec sheet, drawings, S5 kit).
    """
    _check_armor_name_safety(part_id, name)
    span = default_width_m if default_support_span_m is None else default_support_span_m
    part = PolicyPartDef(
        id=part_id,
        name=name,
        parameters=_armor_parameters(
            default_length_m=default_length_m,
            default_width_m=default_width_m,
            default_thickness_m=default_thickness_m,
            default_support_span_m=span,
        ),
        snap_points=_armor_snap_points(),
        specs=(),
        shape=_armor_shape(),
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.ARMOR_PLATE,
    )
    violations = validate_catalog_part_policy(part)
    if violations:
        raise ArmorPlateError(f"armor plate part failed catalog policy validation: {'; '.join(violations)}")
    return part


def to_project_part_def(part: PolicyPartDef) -> PartDef:
    """Convert a `PolicyPartDef` into a plain `PartDef` accepted by `DesignSpec.parts` (`extra='forbid'`).

    Preserves the exact part id (which carries the `armor_plate` combat token recognized by
    `kinetra_core.export_policy.infer_part_category`), parameters, snap points, and shape so that
    `filter_project_exportable_parts` still hard-denies the part from all physical exports.
    """
    return PartDef(
        id=part.id,
        name=part.name,
        parameters=part.parameters,
        snap_points=part.snap_points,
        specs=part.specs,
        shape=part.shape,
        mass_parameter=part.mass_parameter,
        role=part.role,
        curves=part.curves,
    )


# ---------------------------------------------------------------------------
# Armor plate specification, mass properties, and X-04a threshold evaluation
# ---------------------------------------------------------------------------


def resolve_catalog_material(material: Material | str) -> Material:
    """Resolve a `Material` object or a B-07 catalog material ID (`al6061-t6`, `steel-a36`, etc.)."""
    if isinstance(material, Material):
        return material
    catalog = load_material_catalog()
    try:
        return catalog.get(material).material
    except KeyError:
        known = ", ".join(e.material.id for e in catalog.entries)
        raise ArmorPlateError(f"unknown catalog material {material!r}; available: {known}") from None


class ArmorPlateSpec(_Strict):
    """Declared game-level structural armor plate configuration (`export_policy='game_only'`).

    All dimensions carry V5 `Quantity` provenance (`Unit.M`, positive finite). The material is a
    cited catalog `Material` (or validated `Material` carrying density & strength `Quantity`s).
    `support_span` is the length of the plate's supported edge [m]; the critical cross-section area
    is $A = \\text{thickness} \\times \\text{support\\_span}$ [m^2].
    """

    part_id: _Id = ARMOR_DEFAULT_PART_ID
    name: str = Field(default=ARMOR_DEFAULT_PART_NAME, min_length=1, max_length=100)
    material_id: _Id
    length: Quantity
    width: Quantity
    thickness: Quantity
    support_span: Quantity
    support_edge: ArmorSupportEdge = ArmorSupportEdge.EXPLICIT
    load_mode: LoadMode = LoadMode.TENSION
    shear_planes: Annotated[int, Field(strict=True, ge=1, le=2)] = 1
    export_policy: Literal[ExportPolicy.GAME_ONLY] = ExportPolicy.GAME_ONLY
    category: Literal[PartCategory.ARMOR_PLATE] = PartCategory.ARMOR_PLATE

    @model_validator(mode="after")
    def _validate_spec(self) -> ArmorPlateSpec:
        _check_armor_name_safety(self.part_id, self.name)
        for field_name, q, lo, hi in (
            ("length", self.length, MIN_PLATE_LENGTH_M, MAX_PLATE_LENGTH_M),
            ("width", self.width, MIN_PLATE_WIDTH_M, MAX_PLATE_WIDTH_M),
            ("thickness", self.thickness, MIN_PLATE_THICKNESS_M, MAX_PLATE_THICKNESS_M),
            ("support_span", self.support_span, MIN_SUPPORT_SPAN_M, MAX_SUPPORT_SPAN_M),
        ):
            if q.unit is not Unit.M:
                raise ValueError(f"{field_name} must have unit 'm', got {q.unit.value!r}")
            if not (math.isfinite(q.value) and q.value > 0.0):
                raise ValueError(f"{field_name} must be positive and finite, got {q.value}")
            if not (lo <= q.value <= hi):
                raise ValueError(f"{field_name}={q.value} m is outside allowed range [{lo}, {hi}] m")
        if self.load_mode is LoadMode.TENSION and self.shear_planes != 1:
            raise ValueError("shear_planes must be 1 for LoadMode.TENSION")
        return self


class ArmorThresholdSummary(_Strict):
    """X-04a break threshold & mass/provenance summary for one `ArmorPlateSpec`."""

    part_id: _Id
    material_id: _Id
    material_name: str
    export_policy: Literal[ExportPolicy.GAME_ONLY] = ExportPolicy.GAME_ONLY
    category: Literal[PartCategory.ARMOR_PLATE] = PartCategory.ARMOR_PLATE
    thickness: Quantity
    support_span: Quantity
    length: Quantity
    width: Quantity
    section_area_m2: _Positive
    volume_m3: _Positive
    mass_kg: _Positive
    areal_mass_kg_per_m2: _Positive
    """Surface mass per unit plate face area `density * thickness` [kg/m^2]."""
    load_mode: LoadMode
    shear_planes: Annotated[int, Field(strict=True, ge=1, le=2)]
    material_strength_pa: _Positive
    material_density_kg_per_m3: _Positive
    strength_basis: StrengthBasis
    strength_is_fracture: bool
    break_threshold: BreakThreshold
    """X-04a critical load [N] (`kinetra_core.BreakThreshold`), ready for `Joint.break_threshold`."""
    rule_label: str = ARMOR_RULE_LABEL_KO
    simplified_model_label: str = ARMOR_SIMPLIFIED_MODEL_LABEL
    safety_label: str = ARMOR_GAME_PHYSICS_LABEL
    x04a_labels: tuple[str, ...]
    citations: tuple[str, ...]
    assumptions: tuple[str, ...]
    input_badges: tuple[Badge, ...]

    @property
    def threshold_n(self) -> float:
        return self.break_threshold.value


class ArmorLoadComparison(_Strict):
    """Result of comparing an applied structural force load [N] against the armor plate's X-04a threshold [N].

    Strictly force-vs-force (`Unit.N` vs `Unit.N`). Impulse (`Unit.N_S`) and kinetic energy (`Unit.J`)
    are never directly compared against `threshold_n` (CB-04d DoD item 2).
    """

    part_id: _Id
    material_id: _Id
    applied_load: Quantity
    threshold: BreakThreshold
    load_ratio: _NonNegative
    """`applied_load.value / threshold.value` (dimensionless)."""
    margin_n: float = Field(allow_inf_nan=False)
    """`threshold.value - applied_load.value` [N]; negative means over threshold."""
    breaks: bool
    """True strictly when `applied_load.value > threshold.value` (matching X-04b `load > threshold`)."""
    rule_label: str = ARMOR_RULE_LABEL_KO
    simplified_model_label: str = ARMOR_SIMPLIFIED_MODEL_LABEL
    safety_label: str = ARMOR_GAME_PHYSICS_LABEL
    labels: tuple[str, ...]


class ArmorInspectorField(_Strict):
    """One inspector row displaying a value, SI unit, V5 badge, and source provenance."""

    key: str = Field(min_length=1, max_length=64)
    label: str = Field(min_length=1, max_length=100)
    value: float = Field(allow_inf_nan=False)
    unit: Unit
    badge: Badge
    source_ref: str = Field(min_length=1, max_length=500)


class ArmorInspectorView(_Strict):
    """Structured inspector payload for an armor plate part (CB-04d DoD item 3)."""

    part_id: _Id
    part_name: str
    material_id: _Id
    material_name: str
    export_policy: Literal[ExportPolicy.GAME_ONLY] = ExportPolicy.GAME_ONLY
    export_policy_notice: str = COMBAT_EXPORT_DENIED_REASON_KO
    rule_label: str = ARMOR_RULE_LABEL_KO
    rule_short_label: str = ARMOR_RULE_SHORT_LABEL_KO
    simplified_model_label: str = ARMOR_SIMPLIFIED_MODEL_LABEL
    safety_label: str = ARMOR_GAME_PHYSICS_LABEL
    fields: tuple[ArmorInspectorField, ...]
    labels: tuple[str, ...]
    assumptions: tuple[str, ...]


class ArmorStaticLoadRunResult(_Strict):
    """Outcome of running a mounted armor plate under a static force [N] across MuJoCo / `PreviewRun`."""

    part_id: _Id
    material_id: _Id
    planet: str
    timestep_s: _Positive
    duration_s: _Positive
    applied_static_load_n: _NonNegative
    threshold_n: _Positive
    load_ratio: _NonNegative
    broke: bool
    break_events: tuple[BreakEvent, ...]
    peak_window_load_n: _NonNegative
    steady_window_load_n: _NonNegative
    model_labels: tuple[str, ...]
    rule_label: str = ARMOR_RULE_LABEL_KO
    simplified_model_label: str = ARMOR_SIMPLIFIED_MODEL_LABEL
    safety_label: str = ARMOR_GAME_PHYSICS_LABEL


# ---------------------------------------------------------------------------
# Core computation functions
# ---------------------------------------------------------------------------


def make_armor_plate_spec(
    material: Material | str,
    *,
    thickness_m: float = DEFAULT_PLATE_THICKNESS_M,
    support_span_m: float | None = None,
    length_m: float = DEFAULT_PLATE_LENGTH_M,
    width_m: float = DEFAULT_PLATE_WIDTH_M,
    support_edge: ArmorSupportEdge = ArmorSupportEdge.WIDTH,
    load_mode: LoadMode = LoadMode.TENSION,
    shear_planes: int = 1,
    part_id: str = ARMOR_DEFAULT_PART_ID,
    name: str = ARMOR_DEFAULT_PART_NAME,
    badge: Badge = Badge.DECLARED,
    source: Source | None = None,
) -> ArmorPlateSpec:
    """Convenience constructor for a validated `ArmorPlateSpec` with V5 provenance on all dimensions."""
    mat = resolve_catalog_material(material)
    src = source or Source(
        ref=(
            f"CB-04d armor plate dimension ({badge.value}): length={length_m:g} m, "
            f"width={width_m:g} m, thickness={thickness_m:g} m"
        ),
        locator="CB-04d armor_plate spec" if badge is Badge.CITE else None,
    )
    if support_span_m is not None:
        resolved_span = support_span_m
        resolved_edge = ArmorSupportEdge.EXPLICIT
    elif support_edge is ArmorSupportEdge.LENGTH:
        resolved_span = length_m
        resolved_edge = ArmorSupportEdge.LENGTH
    else:
        resolved_span = width_m
        resolved_edge = ArmorSupportEdge.WIDTH

    def _len_q(val: float) -> Quantity:
        return Quantity(value=float(val), unit=Unit.M, badge=badge, source=src)

    return ArmorPlateSpec(
        part_id=part_id,
        name=name,
        material_id=mat.id,
        length=_len_q(length_m),
        width=_len_q(width_m),
        thickness=_len_q(thickness_m),
        support_span=_len_q(resolved_span),
        support_edge=resolved_edge,
        load_mode=load_mode,
        shear_planes=shear_planes,
    )


def compute_armor_plate_threshold(
    spec: ArmorPlateSpec,
    material: Material | str | None = None,
) -> tuple[ArmorThresholdSummary, CriticalLoad, MassProperties]:
    """Compute armor plate mass properties (B-01a) and X-04a break threshold (`critical_load`).

    Cross-section area is `thickness [m] * support_span [m]`, passed to X-04a `critical_load`
    as `Rectangle(width=spec.support_span, height=spec.thickness)`.
    """
    mat = resolve_catalog_material(spec.material_id if material is None else material)
    if mat.id != spec.material_id:
        raise ArmorPlateError(
            f"material id mismatch: spec declares {spec.material_id!r}, got {mat.id!r}"
        )

    section = Rectangle(width=spec.support_span, height=spec.thickness)
    try:
        crit = critical_load(mat, section, spec.load_mode, shear_planes=spec.shear_planes)
    except BreakThresholdError as exc:
        raise ArmorPlateError(f"armor plate {spec.part_id!r} X-04a threshold error: {exc}") from exc

    part_def = build_armor_plate_part_def(part_id=spec.part_id, name=spec.name)
    mprops = mass_properties(
        part_def,
        mat,
        parameters={
            ARMOR_PARAM_LENGTH: spec.length,
            ARMOR_PARAM_WIDTH: spec.width,
            ARMOR_PARAM_THICKNESS: spec.thickness,
            ARMOR_PARAM_SUPPORT_SPAN: spec.support_span,
        },
    )

    areal_mass = mat.density.value * spec.thickness.value
    armor_assumptions = (
        f"{ARMOR_RULE_LABEL_KO}: 임계 하중 [N] = 재료 강도 [Pa] × (판 두께 [m] × 지지 변 길이 [m]). "
        "충격량 [N·s]이나 운동에너지 [J]는 임계 하중 [N]과 직접 비교하지 않는다.",
        *crit.assumptions,
    )

    summary = ArmorThresholdSummary(
        part_id=spec.part_id,
        material_id=mat.id,
        material_name=mat.name,
        thickness=spec.thickness,
        support_span=spec.support_span,
        length=spec.length,
        width=spec.width,
        section_area_m2=crit.area,
        volume_m3=mprops.volume.value,
        mass_kg=mprops.mass.value,
        areal_mass_kg_per_m2=areal_mass,
        load_mode=crit.mode,
        shear_planes=crit.shear_planes,
        material_strength_pa=crit.strength,
        material_density_kg_per_m3=mat.density.value,
        strength_basis=crit.strength_basis,
        strength_is_fracture=crit.strength_is_fracture,
        break_threshold=crit.quantity,
        x04a_labels=crit.labels,
        citations=crit.citations,
        assumptions=armor_assumptions,
        input_badges=crit.input_badges,
    )
    return summary, crit, mprops


def compare_armor_load(
    summary: ArmorThresholdSummary,
    applied_load: Quantity,
) -> ArmorLoadComparison:
    """Compare an applied structural force [N] against the armor plate's X-04a break threshold [N].

    Enforces CB-04d DoD item 2:
    - ONLY force quantities (`Unit.N`) may be compared with `summary.break_threshold`.
    - Impulse (`Unit.N_S`), kinetic energy (`Unit.J`), or any other unit raises `ArmorPlateError`.
    - Break rule matches X-04b `BreakWatch`: `breaks = applied_load.value > summary.threshold_n`.
    """
    if applied_load.unit is Unit.N_S:
        raise ArmorPlateError(
            "충격량 [N*s]은 장갑판 임계 하중 [N]과 직접 비교할 수 없습니다. "
            "충돌 시 비교 하중 [N]은 고정 시간 창 평균 구속력(CB-05b / X-10)으로 환산해야 합니다."
        )
    if applied_load.unit is Unit.J:
        raise ArmorPlateError(
            "운동에너지 [J]는 장갑판 임계 하중 [N]과 직접 비교할 수 없습니다. "
            "장갑판 임계 하중 [N]은 판에 걸린 힘 [N]과만 비교합니다."
        )
    if applied_load.unit is not Unit.N:
        raise ArmorPlateError(
            f"장갑판 임계 하중 [N]은 힘('N')과만 비교할 수 있습니다; 입력 단위={applied_load.unit.value!r}"
        )
    if not (math.isfinite(applied_load.value) and applied_load.value >= 0.0):
        raise ArmorPlateError(
            f"applied_load magnitude must be finite and non-negative [N], got {applied_load.value!r}"
        )

    threshold_n = summary.threshold_n
    ratio = applied_load.value / threshold_n
    margin_n = threshold_n - applied_load.value
    breaks = applied_load.value > threshold_n

    labels = (
        ARMOR_RULE_LABEL_KO,
        ARMOR_SIMPLIFIED_MODEL_LABEL,
        ARMOR_GAME_PHYSICS_LABEL,
        *summary.x04a_labels,
    )
    return ArmorLoadComparison(
        part_id=summary.part_id,
        material_id=summary.material_id,
        applied_load=applied_load,
        threshold=summary.break_threshold,
        load_ratio=ratio,
        margin_n=margin_n,
        breaks=breaks,
        labels=labels,
    )


# ---------------------------------------------------------------------------
# Assumption table rows & Inspector view (CB-04d DoD item 3)
# ---------------------------------------------------------------------------


def build_armor_assumptions(
    summary: ArmorThresholdSummary,
    *,
    key_prefix: str = "armor_plate",
) -> tuple[Assumption, ...]:
    """Create read-only `Assumption` rows documenting the armor plate's game-rule threshold and geometry.

    The threshold row label explicitly carries `ARMOR_RULE_LABEL_KO`
    (`"게임 규칙: 장갑 파단(단순화 모델이며 실제 방호 성능이 아님)"`) so that any assumption table
    displaying it surfaces the game-rule disclaimer and simplified-model notice (CB-04d DoD item 3).
    """
    prefix = key_prefix.strip().lower().replace("-", "_")
    threshold_source = Source(
        ref=(
            f"{ARMOR_RULE_LABEL_KO} | {summary.break_threshold.source.ref}"
        )[:500],
        locator=summary.break_threshold.source.locator,
    )
    threshold_row = Assumption(
        key=f"{prefix}_break_threshold",
        label=ARMOR_RULE_LABEL_KO,
        value=Quantity(
            value=summary.threshold_n,
            unit=Unit.N,
            badge=summary.break_threshold.badge,
            source=threshold_source,
        ),
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.LOW,
        editable=False,
    )
    thickness_row = Assumption(
        key=f"{prefix}_thickness",
        label=f"{ARMOR_RULE_SHORT_LABEL_KO}: 판 두께 ({ARMOR_SIMPLIFIED_MODEL_LABEL})",
        value=summary.thickness,
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.MED,
        editable=True,
    )
    support_span_row = Assumption(
        key=f"{prefix}_support_span",
        label=f"{ARMOR_RULE_SHORT_LABEL_KO}: 지지 변 길이 ({ARMOR_SIMPLIFIED_MODEL_LABEL})",
        value=summary.support_span,
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.MED,
        editable=True,
    )
    return (threshold_row, thickness_row, support_span_row)


def build_armor_assumption_table(
    summary: ArmorThresholdSummary,
    *,
    existing: AssumptionTable | None = None,
    key_prefix: str = "armor_plate",
) -> AssumptionTable:
    """Append the armor plate's read-only rule rows to an `AssumptionTable`."""
    base = () if existing is None else existing.assumptions
    return AssumptionTable(assumptions=base + build_armor_assumptions(summary, key_prefix=key_prefix))


def build_armor_verdict_assumption_table(
    summary: ArmorThresholdSummary,
    *,
    planet: str,
    design: DesignSpec,
    existing: AssumptionTable | None = None,
    key_prefix: str = "armor_plate",
) -> VerdictAssumptionTable:
    """Compose a full `VerdictAssumptionTable` (planet + engine break window + armor rule rows)."""
    table = build_armor_assumption_table(summary, existing=existing, key_prefix=key_prefix)
    body = load_body(planet)
    return verdict_assumption_table(table, body, design)


def build_armor_inspector_view(
    spec: ArmorPlateSpec,
    summary: ArmorThresholdSummary,
) -> ArmorInspectorView:
    """Build the inspector metadata payload for an armor plate part (CB-04d DoD item 3)."""
    mat = resolve_catalog_material(spec.material_id)
    area_source = Source(
        ref=(
            f"{ARMOR_RULE_LABEL_KO}: 단면적 A = 두께({summary.thickness.value:g} m) × "
            f"지지 변({summary.support_span.value:g} m) = {summary.section_area_m2:.6g} m^2"
        ),
        locator=summary.citations[0] if summary.citations else None,
    )
    mass_source = Source(
        ref=(
            f"B-01a mass_properties: 밀도({mat.density.value:g} kg/m^3, {mat.id}) × "
            f"체적({summary.volume_m3:.6g} m^3) = {summary.mass_kg:.6g} kg"
        ),
    )
    fields = (
        ArmorInspectorField(
            key="thickness",
            label="판 두께",
            value=summary.thickness.value,
            unit=Unit.M,
            badge=summary.thickness.badge,
            source_ref=summary.thickness.source.ref,
        ),
        ArmorInspectorField(
            key="support_span",
            label="지지 변 길이",
            value=summary.support_span.value,
            unit=Unit.M,
            badge=summary.support_span.badge,
            source_ref=summary.support_span.source.ref,
        ),
        ArmorInspectorField(
            key="section_area",
            label="파단 단면적 (두께 × 지지 변)",
            value=summary.section_area_m2,
            unit=Unit.M2,
            badge=Badge.ESTIMATE,
            source_ref=area_source.ref,
        ),
        ArmorInspectorField(
            key="material_density",
            label=f"재료 밀도 ({mat.id})",
            value=mat.density.value,
            unit=Unit.KG_PER_M3,
            badge=mat.density.badge,
            source_ref=mat.density.source.ref,
        ),
        ArmorInspectorField(
            key="material_strength",
            label=f"재료 강도 ({mat.id})",
            value=mat.yield_strength.value,
            unit=Unit.PA,
            badge=mat.yield_strength.badge,
            source_ref=mat.yield_strength.source.ref,
        ),
        ArmorInspectorField(
            key="mass",
            label="장갑판 질량",
            value=summary.mass_kg,
            unit=Unit.KG,
            badge=Badge.SIM,
            source_ref=mass_source.ref,
        ),
        ArmorInspectorField(
            key="break_threshold",
            label=ARMOR_RULE_LABEL_KO,
            value=summary.threshold_n,
            unit=Unit.N,
            badge=summary.break_threshold.badge,
            source_ref=summary.break_threshold.source.ref,
        ),
    )
    labels = (
        ARMOR_RULE_LABEL_KO,
        ARMOR_SIMPLIFIED_MODEL_LABEL,
        ARMOR_GAME_PHYSICS_LABEL,
        COMBAT_EXPORT_DENIED_REASON_KO,
        *summary.x04a_labels,
    )
    return ArmorInspectorView(
        part_id=spec.part_id,
        part_name=spec.name,
        material_id=summary.material_id,
        material_name=summary.material_name,
        fields=fields,
        labels=labels,
        assumptions=summary.assumptions,
    )


def evaluate_armor_export_eligibility(
    part: PolicyPartDef | PartDef,
    *,
    target: ExportTarget = ExportTarget.ALL,
) -> PartExportEligibility:
    """Verify through `kinetra_core.export_policy` that an armor plate is denied for physical export."""
    return evaluate_part_export_policy(
        part,
        target=target,
        category=PartCategory.ARMOR_PLATE,
    )


# ---------------------------------------------------------------------------
# Mounted armor plate assembly & static-load MuJoCo simulation harness (DoD 4)
# ---------------------------------------------------------------------------


def build_mounted_armor_project(
    spec: ArmorPlateSpec,
    *,
    material: Material | str | None = None,
    planet: str = "earth",
    mount_joint_id: str = "armor-mount-weld",
    base_mass_scale: float = 50.0,
) -> tuple[Project, ArmorThresholdSummary]:
    """Build a valid `Project` with the armor plate mounted onto a rigid anchor block via a breakable fixed joint.

    The mounting joint carries the exact X-04a `BreakThreshold` computed from `spec` (`thickness x support_span`),
    and the project's `AssumptionTable` includes the mandatory `ARMOR_RULE_LABEL_KO` assumption rows.
    """
    mat = resolve_catalog_material(spec.material_id if material is None else material)
    summary, _, _ = compute_armor_plate_threshold(spec, mat)

    policy_plate = build_armor_plate_part_def(
        part_id=spec.part_id,
        name=spec.name,
        default_length_m=spec.length.value,
        default_width_m=spec.width.value,
        default_thickness_m=spec.thickness.value,
        default_support_span_m=spec.support_span.value,
    )
    plate_part = to_project_part_def(policy_plate)

    # Heavy structural anchor block standing on z = 0 ground; plate mounts flush on its top face (+Z).
    base_h = max(0.20, spec.thickness.value * 4.0)
    base_x = max(0.40, spec.length.value * 1.2)
    base_y = max(0.40, spec.width.value * 1.2)
    base_mass = max(50.0, summary.mass_kg * base_mass_scale)
    fixture_src = Source(
        ref="CB-04d mounted armor test rig: heavy anchor base standing on planet ground",
    )
    base_part = PartDef(
        id="armor-rig-base",
        name="Armor mount anchor base",
        parameters=(
            ParamDef(
                name="mass",
                unit=Unit.KG,
                default=Quantity(value=base_mass, unit=Unit.KG, badge=Badge.DEFAULT, source=fixture_src),
                min=Quantity(value=1.0, unit=Unit.KG, badge=Badge.DEFAULT, source=fixture_src),
                max=Quantity(value=max(1.0e6, base_mass * 10.0), unit=Unit.KG, badge=Badge.DEFAULT, source=fixture_src),
            ),
        ),
        snap_points=(
            SnapPoint(
                id="deck",
                kind="face",
                accepts=("face", "armor_mount"),
                badge=Badge.DEFAULT,
                source=fixture_src,
                position=Position(
                    x=_axis_zero(),
                    y=_axis_zero(),
                    z=AxisExpr(offset=base_h, terms=()),
                ),
                orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            ),
        ),
        shape=Shape(
            badge=Badge.DEFAULT,
            source=fixture_src,
            components=(
                ShapeComponent(
                    id="anchor",
                    operation="add",
                    primitive=Box(
                        kind="box",
                        size_x=AxisExpr(offset=base_x, terms=()),
                        size_y=AxisExpr(offset=base_y, terms=()),
                        size_z=AxisExpr(offset=base_h, terms=()),
                    ),
                    position=Position(
                        x=_axis_zero(),
                        y=_axis_zero(),
                        z=AxisExpr(offset=0.5 * base_h, terms=()),
                    ),
                    orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
                ),
            ),
        ),
        mass_parameter="mass",
    )

    ident = Quaternion(x=0.0, y=0.0, z=0.0, w=1.0)
    pose_src = Source(ref="CB-04d mounted armor assembly pose")

    plate_params = (
        ParamValue(name=ARMOR_PARAM_LENGTH, **spec.length.model_dump()),
        ParamValue(name=ARMOR_PARAM_WIDTH, **spec.width.model_dump()),
        ParamValue(name=ARMOR_PARAM_THICKNESS, **spec.thickness.model_dump()),
        ParamValue(name=ARMOR_PARAM_SUPPORT_SPAN, **spec.support_span.model_dump()),
    )

    design = DesignSpec(
        materials=(mat,),
        parts=(base_part, plate_part),
        instances=(
            Instance(
                id="rig-base",
                part=base_part.id,
                material=mat.id,
                pose=Pose(
                    badge=Badge.DEFAULT,
                    source=pose_src,
                    position=WorldPosition(x=0.0, y=0.0, z=0.0),
                    orientation=ident,
                ),
            ),
            Instance(
                id="armor-plate-1",
                part=plate_part.id,
                material=mat.id,
                parameters=plate_params,
                pose=Pose(
                    badge=Badge.DEFAULT,
                    source=pose_src,
                    position=WorldPosition(x=0.0, y=0.0, z=base_h + 0.5 * spec.thickness.value),
                    orientation=ident,
                ),
            ),
        ),
        joints=(
            Joint(
                id=mount_joint_id,
                kind=JointKind.FIXED,
                a=SnapRef(instance="rig-base", snap_point="deck"),
                b=SnapRef(instance="armor-plate-1", snap_point=ARMOR_SNAP_MOUNT),
                break_threshold=summary.break_threshold,
            ),
        ),
    )

    assumptions = build_armor_assumption_table(summary)
    project = Project(
        design=design,
        world=World(planet=planet),
        assumptions=assumptions,
    )
    return project, summary


def simulate_armor_static_load(
    spec: ArmorPlateSpec,
    applied_load: Quantity,
    *,
    material: Material | str | None = None,
    planet: str = "earth",
    timestep_s: float = MAX_TIMESTEP_S,
    duration_s: float = 0.08,
    mount_joint_id: str = "armor-mount-weld",
) -> ArmorStaticLoadRunResult:
    """Apply a constant static normal force [N] to a mounted armor plate and evaluate X-04b/X-10 break events.

    Uses the engine's compiled MuJoCo model (`compile_project`) and `BreakWatch` with the fixed
    `BREAK_LOAD_WINDOW` (0.02 s) so that:
    - The applied load MUST have unit `Unit.N` (impulse/energy are rejected via `compare_armor_load`).
    - The planet's own gravity is read strictly from `data/bodies` via `load_body(planet)` (never
      hardcoded), and the downward static load is applied along `-Z` minus the plate's own weight so
      the total net force transmitted through the mounting joint equals `applied_load.value` [N]
      in steady equilibrium (testing pure static load ratio, e.g. 0.9x vs 1.1x threshold, cleanly
      across timesteps `dt` and `dt / 2`).
    - `duration_s` must exceed `BREAK_LOAD_WINDOW` so the fixed averaging window fills completely.
    """
    mat = resolve_catalog_material(spec.material_id if material is None else material)
    project, summary = build_mounted_armor_project(
        spec,
        material=mat,
        planet=planet,
        mount_joint_id=mount_joint_id,
    )
    # Enforce force-only comparison contract (rejects N*s, J, etc.)
    compare_armor_load(summary, applied_load)

    window_s = BREAK_LOAD_WINDOW.value.value
    if not (math.isfinite(timestep_s) and 0.0 < timestep_s <= MAX_TIMESTEP_S):
        raise ArmorPlateError(f"timestep_s must be in (0, {MAX_TIMESTEP_S}], got {timestep_s!r}")
    if not (math.isfinite(duration_s) and duration_s > window_s):
        raise ArmorPlateError(f"duration_s must exceed BREAK_LOAD_WINDOW ({window_s} s), got {duration_s!r}")

    body = load_body(planet)
    g = body.gravity.value

    compiled = compile_project(project, timestep_s=timestep_s)
    model = compiled.model
    data = mujoco.MjData(model)
    watch = BreakWatch(compiled.tree, model, window_s)

    plate_body_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, "armor-plate-1")
    if plate_body_id < 0:
        raise ArmorPlateError("compiled armor test rig is missing body 'armor-plate-1'")

    # The plate rests on the anchor block; a downward gravitational force m*g already pulls -Z.
    # To transmit an exact steady static tensile load F_target [N] through the mounting joint (+Z pull
    # on the plate), apply external +Z force F_ext = F_target + m*g so the joint reaction force is
    # F_joint = F_ext - m*g = F_target (exact static equilibrium independent of plate weight and planet g).
    plate_weight_n = float(model.body_mass[plate_body_id]) * g
    external_z_force_n = applied_load.value + plate_weight_n

    n_steps = max(1, int(round(duration_s / timestep_s)))
    events: list[BreakEvent] = []
    peak_load = 0.0
    last_load = 0.0
    broke = False

    for step in range(1, n_steps + 1):
        data.xfrc_applied[plate_body_id, :3] = (0.0, 0.0, external_z_force_n)
        mujoco.mj_step(model, data)
        if not broke:
            over = watch.over(model, data)
            current_load = watch.loads.get(mount_joint_id, 0.0)
            last_load = current_load
            if current_load > peak_load:
                peak_load = current_load
            if over:
                broke = True
                for ov in over:
                    events.append(
                        BreakEvent(
                            kind="break",
                            tick=step,
                            reason="over_threshold",
                            joint=ov.joint,
                            load=ForceN(value=ov.load, unit=Unit.N),
                            threshold=ForceN(value=ov.threshold, unit=Unit.N),
                        )
                    )
                break

    model_labels = (
        ARMOR_RULE_LABEL_KO,
        ARMOR_SIMPLIFIED_MODEL_LABEL,
        ARMOR_GAME_PHYSICS_LABEL,
        BREAK_LABEL,
    )
    return ArmorStaticLoadRunResult(
        part_id=spec.part_id,
        material_id=mat.id,
        planet=planet,
        timestep_s=timestep_s,
        duration_s=duration_s,
        applied_static_load_n=applied_load.value,
        threshold_n=summary.threshold_n,
        load_ratio=applied_load.value / summary.threshold_n,
        broke=broke,
        break_events=tuple(events),
        peak_window_load_n=peak_load,
        steady_window_load_n=last_load,
        model_labels=model_labels,
    )


def verify_mounted_armor_preview_run(
    spec: ArmorPlateSpec,
    *,
    material: Material | str | None = None,
    planet: str = "earth",
    duration_s: float = 0.05,
    timestep_s: float | None = None,
) -> tuple[PreviewRun, tuple[BreakEvent, ...]]:
    """Run the mounted armor plate project through `PreviewRun` to verify full engine compilation & streaming."""
    project, _ = build_mounted_armor_project(spec, material=material, planet=planet)
    preview = PreviewRun(
        project,
        run_id="armor-plate-preview",
        project_id="armor-plate-project",
        revision=1,
        duration_s=duration_s,
        timestep_s=timestep_s,
    )
    items = list(preview)
    frames, ended = items[:-1], items[-1]
    if not isinstance(ended.end, RunCompleted):
        raise ArmorPlateError(f"armor plate PreviewRun did not complete: {ended.end}")
    events = tuple(e for f in frames for e in f.events if isinstance(e, BreakEvent))
    return preview, events


__all__ = [
    "ARMOR_DEFAULT_PART_ID",
    "ARMOR_DEFAULT_PART_NAME",
    "ARMOR_EXPORT_POLICY",
    "ARMOR_GAME_PHYSICS_LABEL",
    "ARMOR_PARAM_LENGTH",
    "ARMOR_PARAM_SUPPORT_SPAN",
    "ARMOR_PARAM_THICKNESS",
    "ARMOR_PARAM_WIDTH",
    "ARMOR_PART_CATEGORY",
    "ARMOR_RULE_LABEL_KO",
    "ARMOR_RULE_SHORT_LABEL_KO",
    "ARMOR_SIMPLIFIED_MODEL_LABEL",
    "ARMOR_SNAP_EDGE_XN",
    "ARMOR_SNAP_EDGE_XP",
    "ARMOR_SNAP_EDGE_YN",
    "ARMOR_SNAP_EDGE_YP",
    "ARMOR_SNAP_FRONT",
    "ARMOR_SNAP_MOUNT",
    "DEFAULT_PLATE_LENGTH_M",
    "DEFAULT_PLATE_THICKNESS_M",
    "DEFAULT_PLATE_WIDTH_M",
    "DEFAULT_SUPPORT_SPAN_M",
    "MAX_PLATE_LENGTH_M",
    "MAX_PLATE_THICKNESS_M",
    "MAX_PLATE_WIDTH_M",
    "MAX_SUPPORT_SPAN_M",
    "MIN_PLATE_LENGTH_M",
    "MIN_PLATE_THICKNESS_M",
    "MIN_PLATE_WIDTH_M",
    "MIN_SUPPORT_SPAN_M",
    "ArmorInspectorField",
    "ArmorInspectorView",
    "ArmorLoadComparison",
    "ArmorPlateError",
    "ArmorPlateSpec",
    "ArmorStaticLoadRunResult",
    "ArmorSupportEdge",
    "ArmorThresholdSummary",
    "build_armor_assumption_table",
    "build_armor_assumptions",
    "build_armor_inspector_view",
    "build_armor_plate_part_def",
    "build_armor_verdict_assumption_table",
    "build_mounted_armor_project",
    "compare_armor_load",
    "compute_armor_plate_threshold",
    "evaluate_armor_export_eligibility",
    "make_armor_plate_spec",
    "resolve_catalog_material",
    "simulate_armor_static_load",
    "to_project_part_def",
    "verify_mounted_armor_preview_run",
]
