"""CAD-vs-conceptual mass/CoM/inertia gap & unmodeled hardware mass-gap report (HW-04a, #356).

    compute_mass_gap_report(
        project,
        *,
        reference_masses=(),
        use_cad_kernel=True,
        include_unmodeled_hardware=True,
        unmodeled_config=None,
        thresholds=None,
        cache=None,
        library_dir=None,
    ) -> MassGapReport
    mass_gap_to_json(report) -> str

Serves two tightly coupled S2 hardware closed-loop responsibilities (`docs/plan/studio-plan.md` §15.4,
issue #356 HW-04a, feeding HW-04b closed-loop re-verdict):

1. **Verdict mass provenance & weak-evidence breakdown (HW-04a DoD)**:
   - Evaluates the conceptual mass used by physics verdicts for every exportable instance via `assembly_mass`
     (plus optional propellant capacity mass for `PartRole.TANK` instances when present, reported separately
     and in wet totals).
   - Quantifies the exact share of verdict total mass backed by `Badge.DECLARED` (`사용자 선언`) and
     `Badge.ESTIMATE` (`추정`) inputs — both at the **primary mass-basis** level (e.g., `mass_parameter`
     badge for declared-mass parts, or `material.density` badge for material-derived parts) and at the
     **weakest-input** level (any `declared` or `estimate` input badge in `derivation.input_badges`:
     shape, density, parameters).
   - Strictly separates already-modeled weak-evidence mass from unmodeled hardware mass: per
     `studio-plan.md` §15.4, declared/estimated mass already inside `Project` is reported as a ratio only
     and is **never double-added** in HW-04b closed-loop re-verdicts.

2. **Unmodeled hardware mass estimation (`추정` badge, HW-04a DoD)**:
   - Estimates the net incremental mass of physical hardware not modeled as `PartDef` instances in `Project`:
     * **Fasteners (`fasteners`)**: bolts, nuts, washers, pivot axles/bearings, linear slide kits derived from
       `DesignSpec.joints` (`fixed`, `hinge`, `slider`).
     * **Brackets & mounts (`brackets`)**: structural mounting brackets / gussets / motor & thruster mounting
       plates derived from joints and actuator mounts.
     * **Wiring & electronics overhead (`wiring`)**: power/signal wire harnesses, connectors, fuse holders,
       and unmodeled motor-driver / controller PCB allowances derived from `DesignSpec.actuators`,
       `PartRole.BATTERY` / `PartRole.MOTOR` instances, and straight-line instance pose distances.
   - Every unmodeled hardware line carries `badge=Badge.ESTIMATE`, `badge_label_ko="추정"`, explicit V5
     `Source` stating the heuristic method and inputs, and `[추정]` / `[확인 필요]` disclosure tags.
   - `net_closed_loop_mass_delta_kg` reports ONLY the unmodeled hardware mass increment (plus any positive
     CAD/catalog discrepancy when comparing references) so HW-04b never double-counts declared/estimated mass
     already inside `Project`.

3. **CAD solid / real catalog mass, CoM, and inertia comparison**:
   - Compares each exportable instance's conceptual `mass_properties` (analytic primitive `PartDef` model)
     against:
     * an explicit caller-supplied `ReferenceMassSpec` (e.g., real catalog datasheet mass, measured scale
       mass, or pre-exported CAD solid properties, carrying mandatory V5 `Badge` and `Source`), OR
     * the shipped library catalog part mass (when a project modifies a catalog part's mass parameter), OR
     * exact OCCT B-Rep solid integration (`build_part_solid_mm` + `integrate_solid_properties` from
       `export/cad.py` / `parts/kernel.py`, when `use_cad_kernel=True` and the part has a parametric shape).
   - Computes per-part and assembly-level absolute & relative deltas for:
     * mass (`delta_mass_kg`, `relative_mass_delta`),
     * centre of mass in part-local and world frames (`delta_com_m`, `com_shift_m`, `com_shift_mm`),
     * diagonal inertia tensor components (`delta_inertia_kg_m2`, `max_relative_inertia_delta`).
   - Evaluates explicit configurable thresholds (`MassGapThresholds`) for:
     * relative mass delta,
     * absolute assembly CoM shift,
     * relative inertia delta,
     * unmodeled hardware mass ratio,
     * weak-evidence (`declared` + `estimate`) mass ratio,
     and raises `verdict_rerun_required: bool` with deterministic `rerun_reasons` whenever any threshold is
     exceeded.

4. **Strict combat safety-line & visual-only exclusion (never bypassable)**:
   - Reuses the HW-02a / HW-01a policy rules: combat parts (`export_policy="game_only"` or combat role/token
     markers: launcher, projectile, armor plate) are ALWAYS excluded from hardware mass-gap totals, CAD
     comparison, and unmodeled hardware estimation, with zero bypass flag or override
     (`docs/process/combat-safety-line.md` §1.5, §3).
   - Visual-only imported GLB meshes (`export_policy="visual_only"`) are excluded from hardware mass totals
     and recorded separately with `"시각 메시: 제작 형상 아님"`.

5. **Determinism & V5 honesty**:
   - Canonicalizes `project` via `canonical_order` and stamps `project_hash` so permuted input orders produce
     byte-for-byte identical `MassGapReport` and JSON output.
   - Refuses incomplete projects (`require_complete` -> `ProjectIncomplete`).
   - Zero hardcoded planet gravity or liquid density literals.
"""

from __future__ import annotations

import json
import math
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any

from kinetra_core import (
    BADGE_LABEL_KO,
    ActuatorKind,
    Badge,
    BlockedOperation,
    DesignSpec,
    Instance,
    Joint,
    JointKind,
    Material,
    PartDef,
    PartRole,
    Project,
    Provenance,
    Quantity,
    Source,
    Unit,
    canonical_order,
    project_hash,
    require_complete,
)
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..compiler.bodytree import mv, quat_of, rot, vadd
from ..parts import PartCache, ShapeError, assembly_mass, library_parts, tank_supply
from ..parts.kernel import DEFAULT_KERNEL_TOLERANCE, integrate_solid_properties
from ..parts.library import LIBRARY_DIR
from ..statics.twr import BADGE_STRENGTH, weakest
from .bom import (
    COMBAT_EXPORT_BLOCKED_REASON_KO,
    UNVERIFIED_HARDWARE_LABEL,
    VISUAL_MESH_NOT_FABRICABLE_LABEL,
    ExportPolicyKind,
    _resolve_export_policy,
)
from .cad import M3_PER_MM3, MM_PER_METER, CadExportError, build_part_solid_mm

MASS_GAP_SCHEMA_VERSION = "1.0.0"

BADGE_ESTIMATE_TAG = "[추정]"
"""Explicit tag for heuristic unmodeled hardware estimates (V1/V5)."""

BADGE_VERIFY_TAG = "[확인 필요]"
"""Explicit tag for unverified hardware assumptions requiring real measurement or re-verdict."""

CLOSED_LOOP_NO_DOUBLE_COUNT_RULE = (
    "이미 Project 판정에 포함된 사용자 선언(declared)·추정(estimate) 질량은 비율로만 보고하며 "
    "폐루프 재판정(HW-04b)에서 다시 더하지 않는다. 순증분에는 부품으로 모델되지 않은 하드웨어(체결·브래킷·배선) "
    "추정 질량만 반영한다."
)
"""Explicit rule matching `docs/plan/studio-plan.md` §15.4 and HW-04b DoD."""

# Default threshold constants (explicitly tagged as Badge.DEFAULT in report provenance).
DEFAULT_MAX_RELATIVE_MASS_DELTA = 0.05
"""Default 5% relative mass delta threshold triggering verdict re-run (`기본값`)."""

DEFAULT_MAX_COM_SHIFT_M = 0.005
"""Default 5 mm assembly centre-of-mass shift threshold triggering verdict re-run (`기본값`)."""

DEFAULT_MAX_RELATIVE_INERTIA_DELTA = 0.10
"""Default 10% relative diagonal inertia delta threshold triggering verdict re-run (`기본값`)."""

DEFAULT_MAX_UNMODELED_MASS_RATIO = 0.05
"""Default 5% unmodeled hardware mass share (relative to modeled mass) triggering closed-loop re-run (`기본값`)."""

DEFAULT_MAX_WEAK_EVIDENCE_MASS_RATIO = 0.25
"""Default 25% weak-evidence (`declared` + `estimate`) verdict mass share warning threshold (`기본값`)."""

# Default unmodeled hardware mass heuristic parameters (all strictly tagged Badge.ESTIMATE).
# Values represent typical small-to-medium prototype mechanical/electrical hardware allowances;
# callers may override them via `UnmodeledHardwareConfig`.
DEFAULT_FIXED_JOINT_FASTENER_MASS_KG = 0.012
"""[추정] ~4x M4 steel bolt/nut/washer set per fixed joint (~12 g)."""

DEFAULT_HINGE_JOINT_HARDWARE_MASS_KG = 0.025
"""[추정] Pivot shaft/pin, bearing/bushing pair, and retaining rings per hinge joint (~25 g)."""

DEFAULT_SLIDER_JOINT_HARDWARE_MASS_KG = 0.035
"""[추정] Linear guide fastener & stop hardware per slider joint (~35 g)."""

DEFAULT_BRACKET_MASS_PER_JOINT_KG = 0.020
"""[추정] Unmodeled mounting bracket / gusset plate allowance per joint (~20 g)."""

DEFAULT_ACTUATOR_MOUNT_BRACKET_MASS_KG = 0.030
"""[추정] Unmodeled motor/thruster mounting bracket & coupling plate per actuator (~30 g)."""

DEFAULT_WIRE_MASS_PER_METER_KG = 0.025
"""[추정] Multi-conductor insulated copper power/signal cable bundle linear mass (~25 g/m)."""

DEFAULT_WIRE_ROUTING_FACTOR = 1.3
"""[추정] Straight-line-to-routed wire length multiplier (matches `kit/wiring.py` ROUTING_SLACK)."""

DEFAULT_WIRE_SERVICE_LOOP_M = 0.10
"""[추정] Connector & strain-relief wire allowance per routed harness run (~0.10 m)."""

DEFAULT_CONNECTOR_AND_FUSE_MASS_PER_ACTUATOR_KG = 0.015
"""[추정] Polarized connector pair, crimp terminals, and fuse holder per actuator branch (~15 g)."""

DEFAULT_UNMODELED_ELECTRONICS_PER_MOTOR_KG = 0.035
"""[추정] Unmodeled motor driver + microcontroller board share per motorized actuator (~35 g)."""

DEFAULT_UNMODELED_VALVE_HARNESS_PER_THRUSTER_KG = 0.025
"""[추정] Unmodeled solenoid driver / plumbing fitting & harness per thruster actuator (~25 g)."""

_WEAK_EVIDENCE_BADGES = frozenset({Badge.DECLARED, Badge.ESTIMATE})

_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class MassGapError(ValueError):
    """Raised when mass-gap report inputs, thresholds, or reference records are invalid."""


class ReferenceSourceKind(StrEnum):
    """Source of the reference physical properties compared against the conceptual `PartDef` model."""

    CAD_SOLID = "cad_solid"
    """Exact OCCT B-Rep solid integrated via `build_part_solid_mm` + `integrate_solid_properties`."""

    CATALOG_PART = "catalog_part"
    """Shipped Kinetra part library definition (`kinetra_engine.parts.library`)."""

    CALLER_CAD_SOLID = "caller_cad_solid"
    """Caller-supplied exported CAD solid properties (e.g., STEP/STL metrics)."""

    CALLER_CATALOG = "caller_catalog"
    """Caller-supplied real vendor/catalog datasheet mass/CoM/inertia."""

    CONCEPTUAL_ONLY = "conceptual_only"
    """No external CAD or catalog reference was evaluated; reference equals conceptual model."""


class UnmodeledHardwareCategory(StrEnum):
    """Categories of physical hardware not modeled as `PartDef` instances in `DesignSpec`."""

    FASTENERS = "fasteners"
    BRACKETS = "brackets"
    WIRING = "wiring"


class MassBasisKind(StrEnum):
    """How a modeled part's conceptual mass is derived in `kinetra_engine.parts.mass_properties`."""

    MATERIAL_DENSITY = "material_density"
    """Mass = `material.density * net_shape_volume`."""

    DECLARED_MASS_PARAMETER = "declared_mass_parameter"
    """Mass comes directly from `PartDef.mass_parameter` (e.g., commercial motor, battery, payload)."""


class Vec3(BaseModel):
    """3D Cartesian vector `(x, y, z)` in SI metres (right-handed, `+Z` up)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    x: _FINITE
    y: _FINITE
    z: _FINITE


class InertiaDiag(BaseModel):
    """Diagonal moments of inertia `(ixx, iyy, izz)` about local CoM in `kg*m^2`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    ixx: _NON_NEGATIVE_FINITE
    iyy: _NON_NEGATIVE_FINITE
    izz: _NON_NEGATIVE_FINITE


class ReferenceMassSpec(Provenance):
    """Caller-supplied reference mass (and optional CoM / inertia) for a part or instance.

    Carries mandatory V5 `badge` and `source` (`Provenance`):
    - Use `part_id` to apply to all exportable instances of a part, or `instance_id` to target a
      specific instance (when both exist, `instance_id` takes precedence over `part_id`).
    - `center_of_mass_m` is in the part's local frame (SI metres, `+Z` up).
    - `inertia_diag_kg_m2` is diagonal inertia about the part's local CoM (`kg*m^2`).
    """

    part_id: str | None = Field(default=None, min_length=1, max_length=128)
    instance_id: str | None = Field(default=None, min_length=1, max_length=128)
    reference_kind: ReferenceSourceKind = ReferenceSourceKind.CALLER_CATALOG
    mass_kg: _POSITIVE_FINITE
    volume_m3: _POSITIVE_FINITE | None = None
    center_of_mass_m: Vec3 | None = None
    inertia_diag_kg_m2: InertiaDiag | None = None

    @model_validator(mode="after")
    def _require_target(self) -> "ReferenceMassSpec":
        if self.part_id is None and self.instance_id is None:
            raise ValueError("ReferenceMassSpec must set at least one of 'part_id' or 'instance_id'")
        return self


class MassGapThresholds(BaseModel):
    """Configurable thresholds determining when mass/CoM/inertia discrepancies require verdict re-run."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    max_relative_mass_delta: _NON_NEGATIVE_FINITE = DEFAULT_MAX_RELATIVE_MASS_DELTA
    max_com_shift_m: _NON_NEGATIVE_FINITE = DEFAULT_MAX_COM_SHIFT_M
    max_relative_inertia_delta: _NON_NEGATIVE_FINITE = DEFAULT_MAX_RELATIVE_INERTIA_DELTA
    max_unmodeled_mass_ratio: _NON_NEGATIVE_FINITE = DEFAULT_MAX_UNMODELED_MASS_RATIO
    max_weak_evidence_mass_ratio: _NON_NEGATIVE_FINITE = DEFAULT_MAX_WEAK_EVIDENCE_MASS_RATIO
    badge: Badge = Badge.DEFAULT
    source_ref: str = (
        "kinetra_engine.export.mass_gap.MassGapThresholds: default engineering discrepancy thresholds "
        "(5% relative mass, 5 mm CoM shift, 10% relative inertia, 5% unmodeled hardware share, 25% weak-evidence share)"
    )

    @field_validator("badge")
    @classmethod
    def _reject_sim_threshold(cls, v: Badge) -> Badge:
        if v is Badge.SIM:
            raise ValueError("threshold policy cannot carry badge 'sim'")
        return v


class UnmodeledHardwareConfig(BaseModel):
    """Explicit heuristic parameters for unmodeled hardware mass estimation (all `Badge.ESTIMATE`)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    fixed_joint_fastener_mass_kg: _NON_NEGATIVE_FINITE = DEFAULT_FIXED_JOINT_FASTENER_MASS_KG
    hinge_joint_hardware_mass_kg: _NON_NEGATIVE_FINITE = DEFAULT_HINGE_JOINT_HARDWARE_MASS_KG
    slider_joint_hardware_mass_kg: _NON_NEGATIVE_FINITE = DEFAULT_SLIDER_JOINT_HARDWARE_MASS_KG
    bracket_mass_per_joint_kg: _NON_NEGATIVE_FINITE = DEFAULT_BRACKET_MASS_PER_JOINT_KG
    actuator_mount_bracket_mass_kg: _NON_NEGATIVE_FINITE = DEFAULT_ACTUATOR_MOUNT_BRACKET_MASS_KG
    wire_mass_per_meter_kg: _NON_NEGATIVE_FINITE = DEFAULT_WIRE_MASS_PER_METER_KG
    wire_routing_factor: _POSITIVE_FINITE = DEFAULT_WIRE_ROUTING_FACTOR
    wire_service_loop_m: _NON_NEGATIVE_FINITE = DEFAULT_WIRE_SERVICE_LOOP_M
    connector_and_fuse_mass_per_actuator_kg: _NON_NEGATIVE_FINITE = DEFAULT_CONNECTOR_AND_FUSE_MASS_PER_ACTUATOR_KG
    unmodeled_electronics_per_motor_kg: _NON_NEGATIVE_FINITE = DEFAULT_UNMODELED_ELECTRONICS_PER_MOTOR_KG
    unmodeled_valve_harness_per_thruster_kg: _NON_NEGATIVE_FINITE = DEFAULT_UNMODELED_VALVE_HARNESS_PER_THRUSTER_KG


class PartMassGapEntry(BaseModel):
    """Per-instance conceptual vs CAD/catalog mass, CoM, inertia comparison and V5 provenance."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    instance_id: str
    part_id: str
    part_name: str
    role: PartRole | None = None
    material_id: str | None = None
    mass_basis: MassBasisKind
    primary_mass_badge: Badge
    primary_mass_badge_label_ko: str
    primary_mass_source_ref: str
    input_badges: tuple[Badge, ...]
    input_badge_labels_ko: tuple[str, ...]
    weakest_badge: Badge
    weakest_badge_label_ko: str
    is_declared_mass: bool
    is_estimate_mass: bool
    is_weak_evidence_mass: bool
    has_any_weak_input_badge: bool
    conceptual_mass_kg: _NON_NEGATIVE_FINITE
    conceptual_volume_m3: _NON_NEGATIVE_FINITE
    conceptual_com_local_m: Vec3
    conceptual_com_world_m: Vec3
    conceptual_inertia_diag_kg_m2: InertiaDiag
    reference_source_kind: ReferenceSourceKind
    reference_badge: Badge
    reference_badge_label_ko: str
    reference_source_ref: str
    reference_mass_kg: _NON_NEGATIVE_FINITE
    reference_volume_m3: _NON_NEGATIVE_FINITE | None = None
    reference_com_local_m: Vec3
    reference_com_world_m: Vec3
    reference_inertia_diag_kg_m2: InertiaDiag
    delta_mass_kg: _FINITE
    abs_delta_mass_kg: _NON_NEGATIVE_FINITE
    relative_mass_delta: _NON_NEGATIVE_FINITE
    delta_com_local_m: Vec3
    com_shift_local_m: _NON_NEGATIVE_FINITE
    com_shift_local_mm: _NON_NEGATIVE_FINITE
    delta_com_world_m: Vec3
    com_shift_world_m: _NON_NEGATIVE_FINITE
    com_shift_world_mm: _NON_NEGATIVE_FINITE
    delta_inertia_diag_kg_m2: Vec3
    max_relative_inertia_delta: _NON_NEGATIVE_FINITE
    exceeds_mass_threshold: bool
    exceeds_com_threshold: bool
    exceeds_inertia_threshold: bool
    exceeds_any_threshold: bool
    exceeded_reasons: tuple[str, ...]


class UnmodeledHardwareItem(BaseModel):
    """Estimated mass for one category of hardware not modeled as `PartDef` instances (`Badge.ESTIMATE`)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    item_id: str
    category: UnmodeledHardwareCategory
    description: str
    basis_count: int = Field(ge=0)
    related_ids: tuple[str, ...]
    estimated_mass_kg: _NON_NEGATIVE_FINITE
    badge: Badge = Badge.ESTIMATE
    badge_label_ko: str = BADGE_LABEL_KO[Badge.ESTIMATE]
    source: Source
    status_tags: tuple[str, ...]
    rationale: str

    @field_validator("badge")
    @classmethod
    def _must_be_estimate(cls, value: Badge) -> Badge:
        if value is not Badge.ESTIMATE:
            raise ValueError("unmodeled hardware mass items must carry badge 'estimate'")
        return value


class UnmodeledHardwareSummary(BaseModel):
    """Aggregated unmodeled hardware mass estimate (`fasteners`, `brackets`, `wiring`) with `추정` badge."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    items: tuple[UnmodeledHardwareItem, ...]
    fasteners_mass_kg: _NON_NEGATIVE_FINITE
    brackets_mass_kg: _NON_NEGATIVE_FINITE
    wiring_mass_kg: _NON_NEGATIVE_FINITE
    total_estimated_mass_kg: _NON_NEGATIVE_FINITE
    ratio_to_modeled_mass: _NON_NEGATIVE_FINITE
    badge: Badge = Badge.ESTIMATE
    badge_label_ko: str = BADGE_LABEL_KO[Badge.ESTIMATE]
    source_ref: str
    status_tags: tuple[str, ...]
    note: str


class VerdictMassProvenanceBreakdown(BaseModel):
    """Breakdown of modeled verdict mass by V5 provenance badges (`사용자 선언` / `추정` ratio)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    total_verdict_mass_kg: _NON_NEGATIVE_FINITE
    dry_modeled_mass_kg: _NON_NEGATIVE_FINITE
    propellant_mass_kg: _NON_NEGATIVE_FINITE
    # Primary mass-basis breakdown (mass_parameter badge or material.density badge, plus propellant density badge)
    cited_mass_kg: _NON_NEGATIVE_FINITE
    default_mass_kg: _NON_NEGATIVE_FINITE
    declared_mass_kg: _NON_NEGATIVE_FINITE
    estimate_mass_kg: _NON_NEGATIVE_FINITE
    sim_mass_kg: _NON_NEGATIVE_FINITE
    declared_or_estimate_mass_kg: _NON_NEGATIVE_FINITE
    declared_mass_ratio: _NON_NEGATIVE_FINITE
    estimate_mass_ratio: _NON_NEGATIVE_FINITE
    declared_or_estimate_mass_ratio: _NON_NEGATIVE_FINITE
    # Weakest-input breakdown (any input badge of the instance is `declared` or `estimate`: shape, density, or params)
    weakest_input_declared_or_estimate_mass_kg: _NON_NEGATIVE_FINITE
    weakest_input_declared_or_estimate_ratio: _NON_NEGATIVE_FINITE
    declared_instance_ids: tuple[str, ...]
    estimate_instance_ids: tuple[str, ...]
    weakest_input_weak_instance_ids: tuple[str, ...]
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    no_double_count_rule: str = CLOSED_LOOP_NO_DOUBLE_COUNT_RULE


class AssemblyMassGapSummary(BaseModel):
    """Assembly-level conceptual vs CAD/catalog reference mass & CoM gap and closed-loop projections."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    conceptual_dry_mass_kg: _NON_NEGATIVE_FINITE
    conceptual_propellant_mass_kg: _NON_NEGATIVE_FINITE
    conceptual_total_mass_kg: _NON_NEGATIVE_FINITE
    reference_dry_mass_kg: _NON_NEGATIVE_FINITE
    reference_total_mass_kg: _NON_NEGATIVE_FINITE
    delta_mass_kg: _FINITE
    abs_delta_mass_kg: _NON_NEGATIVE_FINITE
    relative_mass_delta: _NON_NEGATIVE_FINITE
    conceptual_com_world_m: Vec3
    reference_com_world_m: Vec3
    delta_com_world_m: Vec3
    com_shift_world_m: _NON_NEGATIVE_FINITE
    com_shift_world_mm: _NON_NEGATIVE_FINITE
    max_part_relative_mass_delta: _NON_NEGATIVE_FINITE
    max_part_com_shift_m: _NON_NEGATIVE_FINITE
    max_part_relative_inertia_delta: _NON_NEGATIVE_FINITE
    unmodeled_hardware_mass_kg: _NON_NEGATIVE_FINITE
    net_closed_loop_mass_delta_kg: _NON_NEGATIVE_FINITE
    projected_closed_loop_mass_kg: _NON_NEGATIVE_FINITE
    projected_closed_loop_relative_delta: _NON_NEGATIVE_FINITE


class ExcludedPartNotice(BaseModel):
    """Non-exportable part excluded from the hardware mass-gap report (combat safety line or visual-only)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    part_id: str
    part_name: str
    export_policy: ExportPolicyKind
    instance_ids: tuple[str, ...]
    excluded_mass_kg: _NON_NEGATIVE_FINITE
    reason: str


class MassGapReport(BaseModel):
    """Complete deterministic HW-04a mass-gap report for a `Project`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = MASS_GAP_SCHEMA_VERSION
    project_hash: str
    planet: str
    exportable_instance_count: int = Field(ge=0)
    excluded_combat_instance_count: int = Field(ge=0)
    excluded_visual_instance_count: int = Field(ge=0)
    thresholds: MassGapThresholds
    provenance_breakdown: VerdictMassProvenanceBreakdown
    unmodeled_hardware: UnmodeledHardwareSummary
    assembly: AssemblyMassGapSummary
    parts: tuple[PartMassGapEntry, ...]
    flagged_part_ids: tuple[str, ...]
    excluded_combat_parts: tuple[ExcludedPartNotice, ...]
    excluded_visual_parts: tuple[ExcludedPartNotice, ...]
    verdict_rerun_required: bool
    rerun_reasons: tuple[str, ...]
    weak_evidence_warning: bool
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    labels: tuple[str, ...]


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _order_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _vec_norm(v: tuple[float, float, float]) -> float:
    return math.sqrt(v[0] * v[0] + v[1] * v[1] + v[2] * v[2])


def _world_point(inst: Instance, local_pt: tuple[float, float, float]) -> tuple[float, float, float]:
    r = rot(quat_of(inst.pose.orientation))
    p = (inst.pose.position.x, inst.pose.position.y, inst.pose.position.z)
    return vadd(p, mv(r, local_pt))


def _pose_distance_m(a: Instance, b: Instance) -> float:
    dx = a.pose.position.x - b.pose.position.x
    dy = a.pose.position.y - b.pose.position.y
    dz = a.pose.position.z - b.pose.position.z
    return math.sqrt(dx * dx + dy * dy + dz * dz)


def _relative_delta(actual: float, reference: float) -> float:
    if reference == 0.0:
        return 0.0 if actual == 0.0 else 1.0
    return abs(actual - reference) / abs(reference)


def _index_reference_specs(
    reference_masses: Sequence[ReferenceMassSpec],
) -> tuple[dict[str, ReferenceMassSpec], dict[str, ReferenceMassSpec]]:
    by_instance: dict[str, ReferenceMassSpec] = {}
    by_part: dict[str, ReferenceMassSpec] = {}
    for spec in reference_masses:
        if spec.instance_id is not None:
            if spec.instance_id in by_instance:
                raise MassGapError(f"duplicate ReferenceMassSpec for instance {spec.instance_id!r}")
            by_instance[spec.instance_id] = spec
        elif spec.part_id is not None:
            if spec.part_id in by_part:
                raise MassGapError(f"duplicate ReferenceMassSpec for part {spec.part_id!r}")
            by_part[spec.part_id] = spec
    return by_instance, by_part


def _compute_cad_reference(
    part: PartDef,
    mat: Material | None,
    param_overrides: Mapping[str, Quantity],
    conceptual_mass_kg: float,
    primary_badge: Badge,
    primary_source_ref: str,
) -> tuple[
    ReferenceSourceKind,
    Badge,
    str,
    float,
    float | None,
    tuple[float, float, float],
    tuple[float, float, float],
]:
    """Compute exact OCCT B-Rep solid mass, local CoM [m], and diagonal inertia [kg*m^2]."""
    solid_mm = build_part_solid_mm(part, param_overrides, check_policy=False)
    vol_mm3, com_mm, inertia_mm5, _ = integrate_solid_properties(solid_mm, eps=DEFAULT_KERNEL_TOLERANCE)
    vol_m3 = _clean_zero(vol_mm3 * M3_PER_MM3)
    if vol_m3 <= 0.0:
        raise MassGapError(f"CAD solid for part {part.id!r} produced non-positive volume ({vol_m3})")

    com_m = (
        _clean_zero(com_mm[0] / MM_PER_METER),
        _clean_zero(com_mm[1] / MM_PER_METER),
        _clean_zero(com_mm[2] / MM_PER_METER),
    )

    if part.mass_parameter is not None:
        # Declared-mass part: total mass is the declared mass spread over the OCCT B-Rep solid.
        ref_mass = _clean_zero(conceptual_mass_kg)
        effective_rho = ref_mass / vol_m3
        ref_badge = primary_badge
        ref_source_ref = (
            f"OCCT B-Rep CAD solid volume ({vol_m3:.6g} m^3) with mass_parameter {part.mass_parameter!r} "
            f"({primary_source_ref})"
        )
    else:
        assert mat is not None
        effective_rho = mat.density.value
        ref_mass = _clean_zero(effective_rho * vol_m3)
        ref_badge = mat.density.badge
        ref_source_ref = (
            f"OCCT B-Rep CAD solid volume ({vol_m3:.6g} m^3) x material {mat.id!r} density "
            f"({effective_rho:g} kg/m^3; {mat.density.source.ref})"
        )

    # Convert unit-density inertia tensor from mm^5 to m^5 (1 m^5 = 10^15 mm^5) and scale by density.
    m5_per_mm5 = M3_PER_MM3 / (MM_PER_METER * MM_PER_METER)
    inertia_diag = (
        _clean_zero(max(0.0, effective_rho * inertia_mm5[0] * m5_per_mm5)),
        _clean_zero(max(0.0, effective_rho * inertia_mm5[1] * m5_per_mm5)),
        _clean_zero(max(0.0, effective_rho * inertia_mm5[2] * m5_per_mm5)),
    )
    return (
        ReferenceSourceKind.CAD_SOLID,
        ref_badge,
        ref_source_ref,
        ref_mass,
        vol_m3,
        com_m,
        inertia_diag,
    )


def _estimate_unmodeled_hardware(
    design: DesignSpec,
    exportable_instances: Sequence[Instance],
    parts_by_id: Mapping[str, PartDef],
    modeled_total_mass_kg: float,
    cfg: UnmodeledHardwareConfig,
) -> UnmodeledHardwareSummary:
    """Estimate mass of physical hardware not modeled as `PartDef` instances (fasteners, brackets, wiring).

    Every line is strictly badged `Badge.ESTIMATE` (`추정`) with `[추정]` and `[확인 필요]` tags and an explicit
    V5 `Source` explaining the heuristic inputs. Only joints and actuators touching exportable instances are counted
    so excluded combat or visual-only parts never enter hardware estimates.
    """
    exportable_ids = {inst.id for inst in exportable_instances}
    inst_by_id = {inst.id: inst for inst in exportable_instances}

    # Filter joints to those connecting exportable instances.
    active_joints = tuple(
        j for j in design.joints if j.a.instance in exportable_ids and j.b.instance in exportable_ids
    )
    joints_by_kind: dict[JointKind, list[Joint]] = defaultdict(list)
    for j in active_joints:
        joints_by_kind[j.kind].append(j)

    # Filter actuators to those driving exportable instances.
    active_actuators = tuple(a for a in design.actuators if a.instance in exportable_ids)
    motor_actuators = tuple(a for a in active_actuators if a.kind is ActuatorKind.MOTOR)
    thruster_actuators = tuple(a for a in active_actuators if a.kind is ActuatorKind.THRUSTER)

    items: list[UnmodeledHardwareItem] = []
    tags = (BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG)

    # 1. Fasteners & joint hardware (from DesignSpec.joints)
    fixed_joints = joints_by_kind.get(JointKind.FIXED, [])
    hinge_joints = joints_by_kind.get(JointKind.HINGE, [])
    slider_joints = joints_by_kind.get(JointKind.SLIDER, [])

    fastener_mass = _clean_zero(
        math.fsum(
            (
                len(fixed_joints) * cfg.fixed_joint_fastener_mass_kg,
                len(hinge_joints) * cfg.hinge_joint_hardware_mass_kg,
                len(slider_joints) * cfg.slider_joint_hardware_mass_kg,
            )
        )
    )
    if active_joints and fastener_mass > 0.0:
        joint_ids = tuple(j.id for j in active_joints)
        items.append(
            UnmodeledHardwareItem(
                item_id="unmodeled:fasteners",
                category=UnmodeledHardwareCategory.FASTENERS,
                description="체결 하드웨어(볼트·너트·와셔, 힌지 축·베어링, 슬라이더 가이드 체결)",
                basis_count=len(active_joints),
                related_ids=joint_ids,
                estimated_mass_kg=fastener_mass,
                badge=Badge.ESTIMATE,
                badge_label_ko=BADGE_LABEL_KO[Badge.ESTIMATE],
                source=Source(
                    ref=(
                        f"HW-04a heuristic fastener mass: {len(fixed_joints)} fixed x {cfg.fixed_joint_fastener_mass_kg:g} kg + "
                        f"{len(hinge_joints)} hinge x {cfg.hinge_joint_hardware_mass_kg:g} kg + "
                        f"{len(slider_joints)} slider x {cfg.slider_joint_hardware_mass_kg:g} kg (not modeled as PartDef)"
                    )
                ),
                status_tags=tags,
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} DesignSpec.joints({len(active_joints)}개)에 대응하는 "
                    "실물 볼트·너트·베어링·축류는 부품 인스턴스로 모델되지 않았으므로 결합부 종류별 경험 단중으로 추정했다."
                ),
            )
        )

    # 2. Structural & actuator mounting brackets (from joints + actuators)
    joint_bracket_mass = len(active_joints) * cfg.bracket_mass_per_joint_kg
    actuator_bracket_mass = len(active_actuators) * cfg.actuator_mount_bracket_mass_kg
    brackets_mass = _clean_zero(math.fsum((joint_bracket_mass, actuator_bracket_mass)))
    if (active_joints or active_actuators) and brackets_mass > 0.0:
        bracket_related = tuple(dict.fromkeys([*(j.id for j in active_joints), *(a.id for a in active_actuators)]))
        items.append(
            UnmodeledHardwareItem(
                item_id="unmodeled:brackets",
                category=UnmodeledHardwareCategory.BRACKETS,
                description="미모델 브래킷·마운트(결합부 거셋·구동기 장착 브래킷·커플링)",
                basis_count=len(active_joints) + len(active_actuators),
                related_ids=bracket_related,
                estimated_mass_kg=brackets_mass,
                badge=Badge.ESTIMATE,
                badge_label_ko=BADGE_LABEL_KO[Badge.ESTIMATE],
                source=Source(
                    ref=(
                        f"HW-04a heuristic bracket mass: {len(active_joints)} joint(s) x {cfg.bracket_mass_per_joint_kg:g} kg + "
                        f"{len(active_actuators)} actuator mount(s) x {cfg.actuator_mount_bracket_mass_kg:g} kg "
                        "(unmodeled structural brackets/mounts)"
                    )
                ),
                status_tags=tags,
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 결합부({len(active_joints)}개)와 구동기({len(active_actuators)}개)의 "
                    "고정 브래킷·커플링은 S2 개념 모델에서 생략되므로 별도 추정 질량으로 분리 보고한다."
                ),
            )
        )

    # 3. Wiring harness, connectors, fuses & unmodeled control/driver electronics
    wire_lengths_m: list[float] = []
    wiring_related: list[str] = []
    battery_instances = [inst for inst in exportable_instances if parts_by_id[inst.part].role is PartRole.BATTERY]
    tank_instances = [inst for inst in exportable_instances if parts_by_id[inst.part].role is PartRole.TANK]

    for act in active_actuators:
        wiring_related.append(act.id)
        act_inst = inst_by_id[act.instance]
        supply_inst = inst_by_id.get(act.supply) if act.supply is not None else None
        if supply_inst is not None:
            straight = _pose_distance_m(act_inst, supply_inst)
        elif act.kind is ActuatorKind.MOTOR and battery_instances:
            straight = min(_pose_distance_m(act_inst, b) for b in battery_instances)
        elif act.kind is ActuatorKind.THRUSTER and tank_instances:
            straight = min(_pose_distance_m(act_inst, t) for t in tank_instances)
        else:
            # Distance from assembly centroid fallback when no dedicated supply instance exists.
            cx = math.fsum(i.pose.position.x for i in exportable_instances) / len(exportable_instances)
            cy = math.fsum(i.pose.position.y for i in exportable_instances) / len(exportable_instances)
            cz = math.fsum(i.pose.position.z for i in exportable_instances) / len(exportable_instances)
            straight = math.sqrt(
                (act_inst.pose.position.x - cx) ** 2
                + (act_inst.pose.position.y - cy) ** 2
                + (act_inst.pose.position.z - cz) ** 2
            )
        routed = straight * cfg.wire_routing_factor + cfg.wire_service_loop_m
        wire_lengths_m.append(routed)

    total_wire_length_m = _clean_zero(math.fsum(wire_lengths_m))
    cable_mass = total_wire_length_m * cfg.wire_mass_per_meter_kg
    connector_mass = len(active_actuators) * cfg.connector_and_fuse_mass_per_actuator_kg
    motor_elec_mass = len(motor_actuators) * cfg.unmodeled_electronics_per_motor_kg
    thruster_elec_mass = len(thruster_actuators) * cfg.unmodeled_valve_harness_per_thruster_kg
    wiring_mass = _clean_zero(math.fsum((cable_mass, connector_mass, motor_elec_mass, thruster_elec_mass)))

    if active_actuators and wiring_mass > 0.0:
        items.append(
            UnmodeledHardwareItem(
                item_id="unmodeled:wiring",
                category=UnmodeledHardwareCategory.WIRING,
                description="배선 하네스·커넥터·퓨즈 및 미모델 제어/구동 보드(모터 드라이버·밸브 배선)",
                basis_count=len(active_actuators),
                related_ids=tuple(wiring_related),
                estimated_mass_kg=wiring_mass,
                badge=Badge.ESTIMATE,
                badge_label_ko=BADGE_LABEL_KO[Badge.ESTIMATE],
                source=Source(
                    ref=(
                        f"HW-04a heuristic wiring/harness mass: routed_length={total_wire_length_m:.4f} m x "
                        f"{cfg.wire_mass_per_meter_kg:g} kg/m + {len(active_actuators)} actuator(s) x "
                        f"{cfg.connector_and_fuse_mass_per_actuator_kg:g} kg connector/fuse + "
                        f"{len(motor_actuators)} motor(s) x {cfg.unmodeled_electronics_per_motor_kg:g} kg driver/ctrl + "
                        f"{len(thruster_actuators)} thruster(s) x {cfg.unmodeled_valve_harness_per_thruster_kg:g} kg valve harness"
                    )
                ),
                status_tags=tags,
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 구동기({len(active_actuators)}개)와 전원·제어기 사이 "
                    f"추정 배선 길이({total_wire_length_m:.3f} m), 커넥터·퓨즈 및 미모델 드라이버 보드의 질량 추정이다."
                ),
            )
        )

    total_unmodeled = _clean_zero(math.fsum((fastener_mass, brackets_mass, wiring_mass)))
    ratio = _clean_zero(total_unmodeled / modeled_total_mass_kg) if modeled_total_mass_kg > 0.0 else 0.0

    note = (
        f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 부품(PartDef)으로 모델되지 않은 체결({fastener_mass:.4f} kg), "
        f"브래킷({brackets_mass:.4f} kg), 배선·제어 하드웨어({wiring_mass:.4f} kg)의 합계 추정치는 "
        f"{total_unmodeled:.4f} kg(모델 질량의 {ratio * 100.0:.2f}%)이다. "
        "폐루프 재판정(HW-04b)에서는 이미 Project에 포함된 선언·추정 질량을 다시 더하지 않고 "
        "이 미모델 하드웨어 순증분만 반영해야 한다."
    )
    return UnmodeledHardwareSummary(
        items=tuple(items),
        fasteners_mass_kg=fastener_mass,
        brackets_mass_kg=brackets_mass,
        wiring_mass_kg=wiring_mass,
        total_estimated_mass_kg=total_unmodeled,
        ratio_to_modeled_mass=ratio,
        badge=Badge.ESTIMATE,
        badge_label_ko=BADGE_LABEL_KO[Badge.ESTIMATE],
        source_ref=(
            "kinetra_engine.export.mass_gap._estimate_unmodeled_hardware: heuristic allowance for fasteners, "
            "brackets, and wiring/control harness not modeled as PartDef instances"
        ),
        status_tags=tags,
        note=note,
    )


def compute_mass_gap_report(
    project: Project,
    *,
    reference_masses: Sequence[ReferenceMassSpec] = (),
    use_cad_kernel: bool = True,
    include_unmodeled_hardware: bool = True,
    unmodeled_config: UnmodeledHardwareConfig | None = None,
    thresholds: MassGapThresholds | None = None,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> MassGapReport:
    """Compute a deterministic HW-04a mass-gap report comparing conceptual, CAD/catalog, and unmodeled masses.

    Parameters
    ----------
    project:
        Complete Kinetra `Project` (`require_complete` is enforced; input order is canonicalized).
    reference_masses:
        Optional caller-supplied `ReferenceMassSpec` overrides (exported CAD metrics or real catalog/vendor
        masses) carrying mandatory V5 `Badge` and `Source`.
    use_cad_kernel:
        When `True` (default), integrates each exportable parametric part's exact OCCT B-Rep solid via
        `build_part_solid_mm` + `integrate_solid_properties` whenever no caller `ReferenceMassSpec` is supplied
        for that instance/part. Set `False` to skip OCCT integration and fall back to library catalog or
        conceptual reference.
    include_unmodeled_hardware:
        When `True` (default), computes `Badge.ESTIMATE` allowances for unmodeled fasteners, brackets, and
        wiring/harness hardware.
    unmodeled_config:
        Optional `UnmodeledHardwareConfig` overriding heuristic per-joint / per-actuator / per-meter masses.
    thresholds:
        Optional `MassGapThresholds` controlling `verdict_rerun_required` and `weak_evidence_warning`.
    cache:
        Optional `PartCache` for conceptual `assembly_mass` compilation.
    library_dir:
        Optional custom directory for shipped library parts lookup.
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design: DesignSpec = ordered.design

    thr = thresholds if thresholds is not None else MassGapThresholds()
    um_cfg = unmodeled_config if unmodeled_config is not None else UnmodeledHardwareConfig()
    ref_by_inst, ref_by_part = _index_reference_specs(reference_masses)

    parts_by_id: dict[str, PartDef] = {p.id: p for p in design.parts}
    materials_by_id: dict[str, Material] = {m.id: m for m in design.materials}

    # Partition instances by export policy (strict combat safety line + visual-only separation; no bypass).
    part_policies: dict[str, ExportPolicyKind] = {p.id: _resolve_export_policy(p) for p in design.parts}
    exportable_instances: list[Instance] = []
    combat_by_part: dict[str, list[Instance]] = defaultdict(list)
    visual_by_part: dict[str, list[Instance]] = defaultdict(list)

    for inst in design.instances:
        policy = part_policies[inst.part]
        if policy is ExportPolicyKind.GAME_ONLY:
            combat_by_part[inst.part].append(inst)
        elif policy is ExportPolicyKind.VISUAL_ONLY:
            visual_by_part[inst.part].append(inst)
        else:
            exportable_instances.append(inst)

    # Validate caller reference targets exist in the project (helps catch typos early).
    all_instance_ids = {inst.id for inst in design.instances}
    all_part_ids = set(parts_by_id)
    for iid in ref_by_inst:
        if iid not in all_instance_ids:
            raise MassGapError(f"ReferenceMassSpec references unknown instance_id {iid!r}")
    for pid in ref_by_part:
        if pid not in all_part_ids:
            raise MassGapError(f"ReferenceMassSpec references unknown part_id {pid!r}")

    # Compute conceptual mass properties for all shaped instances via `assembly_mass`.
    shaped_instances = tuple(inst for inst in design.instances if parts_by_id[inst.part].shape is not None)
    shaped_design = DesignSpec(
        materials=design.materials,
        parts=design.parts,
        instances=shaped_instances,
    )
    try:
        shaped_am = assembly_mass(shaped_design, cache=cache)
    except ShapeError as e:
        raise MassGapError(f"cannot compute conceptual assembly mass: {e}") from e
    inst_mass_map = {row.instance: row for row in shaped_am.instances}

    # Load shipped library parts for optional catalog mass reference when CAD kernel is disabled.
    lib_dir = library_dir if library_dir is not None else LIBRARY_DIR
    lib_parts_by_id: dict[str, PartDef] = {p.id: p for p in library_parts(lib_dir)}

    # Track per-badge verdict mass buckets (primary mass basis) and weakest-input bucket.
    badge_mass_buckets: dict[Badge, list[float]] = {b: [] for b in Badge}
    declared_inst_ids: list[str] = []
    estimate_inst_ids: list[str] = []
    weakest_input_weak_masses: list[float] = []
    weakest_input_weak_inst_ids: list[str] = []

    part_entries: list[PartMassGapEntry] = []
    flagged_part_ids: list[str] = []
    all_badges: list[Badge] = []

    # Cache CAD B-Rep integrations per (part_id, material_id, parameter_signature) to avoid redundant OCCT work.
    cad_cache: dict[
        tuple[Any, ...],
        tuple[
            ReferenceSourceKind,
            Badge,
            str,
            float,
            float | None,
            tuple[float, float, float],
            tuple[float, float, float],
        ],
    ] = {}

    for inst in exportable_instances:
        part = parts_by_id[inst.part]
        mat = materials_by_id[inst.material] if inst.material is not None else None
        if inst.id not in inst_mass_map:
            raise MassGapError(f"exportable instance {inst.id!r} (part {part.id!r}) has no parametric shape")
        row = inst_mass_map[inst.id]
        props = row.properties
        deriv = props.derivation

        conceptual_mass = _clean_zero(props.mass.value)
        conceptual_vol = _clean_zero(props.volume.value)
        conceptual_com_local = (
            _clean_zero(props.center_of_mass.x),
            _clean_zero(props.center_of_mass.y),
            _clean_zero(props.center_of_mass.z),
        )
        conceptual_com_world = tuple(_clean_zero(c) for c in _world_point(inst, conceptual_com_local))
        conceptual_inertia_diag = (
            _clean_zero(props.inertia.ixx),
            _clean_zero(props.inertia.iyy),
            _clean_zero(props.inertia.izz),
        )

        # Determine primary mass basis & V5 badge.
        if part.mass_parameter is not None:
            mass_basis = MassBasisKind.DECLARED_MASS_PARAMETER
            primary_badge = deriv.density.badge
            primary_source_ref = deriv.density.source.ref
        else:
            assert mat is not None
            mass_basis = MassBasisKind.MATERIAL_DENSITY
            primary_badge = mat.density.badge
            primary_source_ref = mat.density.source.ref

        ordered_inst_badges = _order_badges(deriv.input_badges)
        weak_inst_badge = weakest(ordered_inst_badges)
        all_badges.extend(ordered_inst_badges)

        is_declared = primary_badge is Badge.DECLARED
        is_estimate = primary_badge is Badge.ESTIMATE
        is_weak_primary = primary_badge in _WEAK_EVIDENCE_BADGES
        has_any_weak = any(b in _WEAK_EVIDENCE_BADGES for b in ordered_inst_badges)

        badge_mass_buckets[primary_badge].append(conceptual_mass)
        if is_declared:
            declared_inst_ids.append(inst.id)
        if is_estimate:
            estimate_inst_ids.append(inst.id)
        if has_any_weak:
            weakest_input_weak_masses.append(conceptual_mass)
            weakest_input_weak_inst_ids.append(inst.id)

        # Resolve reference physical properties:
        # Priority 1: explicit caller ReferenceMassSpec (instance_id > part_id)
        # Priority 2: OCCT B-Rep CAD solid integration (when use_cad_kernel=True)
        # Priority 3: shipped library catalog part mass (when part is a library mass_parameter part)
        # Priority 4: conceptual model (zero discrepancy baseline)
        caller_spec = ref_by_inst.get(inst.id) or ref_by_part.get(part.id)
        param_overrides: dict[str, Quantity] = {p.name: p for p in inst.parameters}

        if caller_spec is not None:
            ref_kind = caller_spec.reference_kind
            ref_badge = caller_spec.badge
            ref_source_ref = caller_spec.source.ref
            ref_mass = _clean_zero(caller_spec.mass_kg)
            ref_vol = _clean_zero(caller_spec.volume_m3) if caller_spec.volume_m3 is not None else conceptual_vol
            if caller_spec.center_of_mass_m is not None:
                ref_com_local = (
                    _clean_zero(caller_spec.center_of_mass_m.x),
                    _clean_zero(caller_spec.center_of_mass_m.y),
                    _clean_zero(caller_spec.center_of_mass_m.z),
                )
            else:
                ref_com_local = conceptual_com_local
            if caller_spec.inertia_diag_kg_m2 is not None:
                ref_inertia_diag = (
                    _clean_zero(caller_spec.inertia_diag_kg_m2.ixx),
                    _clean_zero(caller_spec.inertia_diag_kg_m2.iyy),
                    _clean_zero(caller_spec.inertia_diag_kg_m2.izz),
                )
            else:
                # Scale conceptual inertia linearly by mass ratio when caller gives mass only.
                scale = ref_mass / conceptual_mass if conceptual_mass > 0.0 else 1.0
                ref_inertia_diag = tuple(_clean_zero(v * scale) for v in conceptual_inertia_diag)
        elif use_cad_kernel and part.shape is not None:
            param_sig = tuple(
                (name, repr(q.value), q.unit.value) for name, q in sorted(param_overrides.items())
            )
            cache_key = (part.id, mat.id if mat is not None else "", param_sig, repr(conceptual_mass))
            if cache_key not in cad_cache:
                try:
                    cad_cache[cache_key] = _compute_cad_reference(
                        part,
                        mat,
                        param_overrides,
                        conceptual_mass,
                        primary_badge,
                        primary_source_ref,
                    )
                except (CadExportError, ShapeError) as e:
                    raise MassGapError(f"CAD solid integration failed for instance {inst.id!r} ({part.id!r}): {e}") from e
            ref_kind, ref_badge, ref_source_ref, ref_mass, ref_vol, ref_com_local, ref_inertia_diag = cad_cache[
                cache_key
            ]
        elif part.id in lib_parts_by_id and lib_parts_by_id[part.id].mass_parameter is not None:
            lib_part = lib_parts_by_id[part.id]
            mp_name = lib_part.mass_parameter
            assert mp_name is not None
            lib_param = next(p for p in lib_part.parameters if p.name == mp_name)
            ref_kind = ReferenceSourceKind.CATALOG_PART
            ref_badge = lib_param.default.badge
            ref_source_ref = lib_param.default.source.ref
            ref_mass = _clean_zero(lib_param.default.value)
            ref_vol = conceptual_vol
            ref_com_local = conceptual_com_local
            scale = ref_mass / conceptual_mass if conceptual_mass > 0.0 else 1.0
            ref_inertia_diag = tuple(_clean_zero(v * scale) for v in conceptual_inertia_diag)
        else:
            ref_kind = ReferenceSourceKind.CONCEPTUAL_ONLY
            ref_badge = primary_badge
            ref_source_ref = primary_source_ref
            ref_mass = conceptual_mass
            ref_vol = conceptual_vol
            ref_com_local = conceptual_com_local
            ref_inertia_diag = conceptual_inertia_diag

        all_badges.append(ref_badge)
        ref_com_world = tuple(_clean_zero(c) for c in _world_point(inst, ref_com_local))

        # Per-instance deltas
        delta_mass = _clean_zero(ref_mass - conceptual_mass)
        abs_delta_mass = _clean_zero(abs(delta_mass))
        rel_mass_delta = _clean_zero(_relative_delta(ref_mass, conceptual_mass))

        dcom_local = tuple(_clean_zero(ref_com_local[i] - conceptual_com_local[i]) for i in range(3))
        com_shift_local_m = _clean_zero(_vec_norm(dcom_local))
        com_shift_local_mm = _clean_zero(com_shift_local_m * MM_PER_METER)

        dcom_world = tuple(_clean_zero(ref_com_world[i] - conceptual_com_world[i]) for i in range(3))
        com_shift_world_m = _clean_zero(_vec_norm(dcom_world))
        com_shift_world_mm = _clean_zero(com_shift_world_m * MM_PER_METER)

        dinertia = tuple(_clean_zero(ref_inertia_diag[i] - conceptual_inertia_diag[i]) for i in range(3))
        max_rel_inertia = _clean_zero(
            max(_relative_delta(ref_inertia_diag[i], conceptual_inertia_diag[i]) for i in range(3))
        )

        exceeds_mass = rel_mass_delta > thr.max_relative_mass_delta
        exceeds_com = com_shift_local_m > thr.max_com_shift_m
        exceeds_inertia = max_rel_inertia > thr.max_relative_inertia_delta

        part_reasons: list[str] = []
        if exceeds_mass:
            part_reasons.append(
                f"인스턴스 {inst.id}({part.id}) 상대 질량 격차 {rel_mass_delta * 100.0:.2f}% > "
                f"임계 {thr.max_relative_mass_delta * 100.0:.2f}%"
            )
        if exceeds_com:
            part_reasons.append(
                f"인스턴스 {inst.id}({part.id}) 질량중심 이동 {com_shift_local_mm:.3f} mm > "
                f"임계 {thr.max_com_shift_m * MM_PER_METER:.3f} mm"
            )
        if exceeds_inertia:
            part_reasons.append(
                f"인스턴스 {inst.id}({part.id}) 관성모멘트 상대 격차 {max_rel_inertia * 100.0:.2f}% > "
                f"임계 {thr.max_relative_inertia_delta * 100.0:.2f}%"
            )

        exceeds_any = bool(part_reasons)
        if exceeds_any:
            flagged_part_ids.append(inst.id)

        part_entries.append(
            PartMassGapEntry(
                instance_id=inst.id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                material_id=mat.id if mat is not None else None,
                mass_basis=mass_basis,
                primary_mass_badge=primary_badge,
                primary_mass_badge_label_ko=BADGE_LABEL_KO[primary_badge],
                primary_mass_source_ref=primary_source_ref,
                input_badges=ordered_inst_badges,
                input_badge_labels_ko=tuple(BADGE_LABEL_KO[b] for b in ordered_inst_badges),
                weakest_badge=weak_inst_badge,
                weakest_badge_label_ko=BADGE_LABEL_KO[weak_inst_badge],
                is_declared_mass=is_declared,
                is_estimate_mass=is_estimate,
                is_weak_evidence_mass=is_weak_primary,
                has_any_weak_input_badge=has_any_weak,
                conceptual_mass_kg=conceptual_mass,
                conceptual_volume_m3=conceptual_vol,
                conceptual_com_local_m=Vec3(x=conceptual_com_local[0], y=conceptual_com_local[1], z=conceptual_com_local[2]),
                conceptual_com_world_m=Vec3(x=conceptual_com_world[0], y=conceptual_com_world[1], z=conceptual_com_world[2]),
                conceptual_inertia_diag_kg_m2=InertiaDiag(
                    ixx=conceptual_inertia_diag[0],
                    iyy=conceptual_inertia_diag[1],
                    izz=conceptual_inertia_diag[2],
                ),
                reference_source_kind=ref_kind,
                reference_badge=ref_badge,
                reference_badge_label_ko=BADGE_LABEL_KO[ref_badge],
                reference_source_ref=ref_source_ref,
                reference_mass_kg=ref_mass,
                reference_volume_m3=ref_vol,
                reference_com_local_m=Vec3(x=ref_com_local[0], y=ref_com_local[1], z=ref_com_local[2]),
                reference_com_world_m=Vec3(x=ref_com_world[0], y=ref_com_world[1], z=ref_com_world[2]),
                reference_inertia_diag_kg_m2=InertiaDiag(
                    ixx=ref_inertia_diag[0],
                    iyy=ref_inertia_diag[1],
                    izz=ref_inertia_diag[2],
                ),
                delta_mass_kg=delta_mass,
                abs_delta_mass_kg=abs_delta_mass,
                relative_mass_delta=rel_mass_delta,
                delta_com_local_m=Vec3(x=dcom_local[0], y=dcom_local[1], z=dcom_local[2]),
                com_shift_local_m=com_shift_local_m,
                com_shift_local_mm=com_shift_local_mm,
                delta_com_world_m=Vec3(x=dcom_world[0], y=dcom_world[1], z=dcom_world[2]),
                com_shift_world_m=com_shift_world_m,
                com_shift_world_mm=com_shift_world_mm,
                delta_inertia_diag_kg_m2=Vec3(x=dinertia[0], y=dinertia[1], z=dinertia[2]),
                max_relative_inertia_delta=max_rel_inertia,
                exceeds_mass_threshold=exceeds_mass,
                exceeds_com_threshold=exceeds_com,
                exceeds_inertia_threshold=exceeds_inertia,
                exceeds_any_threshold=exceeds_any,
                exceeded_reasons=tuple(part_reasons),
            )
        )

    # Propellant mass for exportable `PartRole.TANK` instances (full capacity, matching statics/twr.py).
    propellant_masses: list[float] = []
    for inst in exportable_instances:
        part = parts_by_id[inst.part]
        if part.role is PartRole.TANK:
            overrides = {p.name: p for p in inst.parameters}
            sup = tank_supply(part, overrides)
            cap = _clean_zero(sup.capacity.value)
            propellant_masses.append(cap)
            prop_weak = weakest(sup.input_badges)
            badge_mass_buckets[prop_weak].append(cap)
            all_badges.extend(sup.input_badges)
            if any(b in _WEAK_EVIDENCE_BADGES for b in sup.input_badges):
                weakest_input_weak_masses.append(cap)

    # Assembly-level conceptual & reference mass and CoM
    conceptual_dry_mass = _clean_zero(math.fsum(e.conceptual_mass_kg for e in part_entries))
    propellant_mass_total = _clean_zero(math.fsum(propellant_masses))
    conceptual_total_mass = _clean_zero(math.fsum((conceptual_dry_mass, propellant_mass_total)))

    ref_dry_mass = _clean_zero(math.fsum(e.reference_mass_kg for e in part_entries))
    ref_total_mass = _clean_zero(math.fsum((ref_dry_mass, propellant_mass_total)))

    if conceptual_dry_mass > 0.0:
        asm_c_com = (
            _clean_zero(math.fsum(e.conceptual_mass_kg * e.conceptual_com_world_m.x for e in part_entries) / conceptual_dry_mass),
            _clean_zero(math.fsum(e.conceptual_mass_kg * e.conceptual_com_world_m.y for e in part_entries) / conceptual_dry_mass),
            _clean_zero(math.fsum(e.conceptual_mass_kg * e.conceptual_com_world_m.z for e in part_entries) / conceptual_dry_mass),
        )
    else:
        asm_c_com = (0.0, 0.0, 0.0)

    if ref_dry_mass > 0.0:
        asm_r_com = (
            _clean_zero(math.fsum(e.reference_mass_kg * e.reference_com_world_m.x for e in part_entries) / ref_dry_mass),
            _clean_zero(math.fsum(e.reference_mass_kg * e.reference_com_world_m.y for e in part_entries) / ref_dry_mass),
            _clean_zero(math.fsum(e.reference_mass_kg * e.reference_com_world_m.z for e in part_entries) / ref_dry_mass),
        )
    else:
        asm_r_com = (0.0, 0.0, 0.0)

    asm_delta_mass = _clean_zero(ref_total_mass - conceptual_total_mass)
    asm_abs_delta_mass = _clean_zero(abs(asm_delta_mass))
    asm_rel_mass_delta = _clean_zero(_relative_delta(ref_total_mass, conceptual_total_mass))

    asm_dcom = tuple(_clean_zero(asm_r_com[i] - asm_c_com[i]) for i in range(3))
    asm_com_shift_m = _clean_zero(_vec_norm(asm_dcom))
    asm_com_shift_mm = _clean_zero(asm_com_shift_m * MM_PER_METER)

    # Provenance breakdown of verdict total mass (`사용자 선언` · `추정` ratio)
    cited_mass = _clean_zero(math.fsum(badge_mass_buckets[Badge.CITE]))
    default_mass = _clean_zero(math.fsum(badge_mass_buckets[Badge.DEFAULT]))
    declared_mass = _clean_zero(math.fsum(badge_mass_buckets[Badge.DECLARED]))
    estimate_mass = _clean_zero(math.fsum(badge_mass_buckets[Badge.ESTIMATE]))
    sim_mass = _clean_zero(math.fsum(badge_mass_buckets[Badge.SIM]))
    decl_or_est_mass = _clean_zero(math.fsum((declared_mass, estimate_mass)))
    weakest_weak_mass = _clean_zero(math.fsum(weakest_input_weak_masses))

    if conceptual_total_mass > 0.0:
        decl_ratio = _clean_zero(declared_mass / conceptual_total_mass)
        est_ratio = _clean_zero(estimate_mass / conceptual_total_mass)
        decl_or_est_ratio = _clean_zero(decl_or_est_mass / conceptual_total_mass)
        weakest_weak_ratio = _clean_zero(weakest_weak_mass / conceptual_total_mass)
    else:
        decl_ratio = 0.0
        est_ratio = 0.0
        decl_or_est_ratio = 0.0
        weakest_weak_ratio = 0.0

    prov_badges = _order_badges(b for e in part_entries for b in e.input_badges)
    prov_weakest = weakest(prov_badges) if prov_badges else None

    provenance_breakdown = VerdictMassProvenanceBreakdown(
        total_verdict_mass_kg=conceptual_total_mass,
        dry_modeled_mass_kg=conceptual_dry_mass,
        propellant_mass_kg=propellant_mass_total,
        cited_mass_kg=cited_mass,
        default_mass_kg=default_mass,
        declared_mass_kg=declared_mass,
        estimate_mass_kg=estimate_mass,
        sim_mass_kg=sim_mass,
        declared_or_estimate_mass_kg=decl_or_est_mass,
        declared_mass_ratio=decl_ratio,
        estimate_mass_ratio=est_ratio,
        declared_or_estimate_mass_ratio=decl_or_est_ratio,
        weakest_input_declared_or_estimate_mass_kg=weakest_weak_mass,
        weakest_input_declared_or_estimate_ratio=weakest_weak_ratio,
        declared_instance_ids=tuple(declared_inst_ids),
        estimate_instance_ids=tuple(estimate_inst_ids),
        weakest_input_weak_instance_ids=tuple(weakest_input_weak_inst_ids),
        input_badges=prov_badges,
        weakest_badge=prov_weakest,
    )

    # Unmodeled hardware estimation (`추정` badge)
    if include_unmodeled_hardware:
        unmodeled = _estimate_unmodeled_hardware(
            design,
            exportable_instances,
            parts_by_id,
            conceptual_total_mass,
            um_cfg,
        )
    else:
        unmodeled = UnmodeledHardwareSummary(
            items=(),
            fasteners_mass_kg=0.0,
            brackets_mass_kg=0.0,
            wiring_mass_kg=0.0,
            total_estimated_mass_kg=0.0,
            ratio_to_modeled_mass=0.0,
            badge=Badge.ESTIMATE,
            badge_label_ko=BADGE_LABEL_KO[Badge.ESTIMATE],
            source_ref="unmodeled hardware estimation disabled by caller (include_unmodeled_hardware=False)",
            status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG),
            note="호출자가 미모델 하드웨어 질량 추정(include_unmodeled_hardware=False)을 비활성화했다.",
        )

    if unmodeled.total_estimated_mass_kg > 0.0:
        all_badges.append(Badge.ESTIMATE)

    # Closed-loop projection: add ONLY unmodeled hardware net increment (never double-add declared/estimate mass).
    net_closed_loop_delta = unmodeled.total_estimated_mass_kg
    projected_closed_loop_mass = _clean_zero(math.fsum((ref_total_mass, net_closed_loop_delta)))
    projected_closed_loop_rel = _clean_zero(_relative_delta(projected_closed_loop_mass, conceptual_total_mass))

    max_part_rel_mass = _clean_zero(max((e.relative_mass_delta for e in part_entries), default=0.0))
    max_part_com_shift = _clean_zero(max((e.com_shift_local_m for e in part_entries), default=0.0))
    max_part_rel_inertia = _clean_zero(max((e.max_relative_inertia_delta for e in part_entries), default=0.0))

    assembly_summary = AssemblyMassGapSummary(
        conceptual_dry_mass_kg=conceptual_dry_mass,
        conceptual_propellant_mass_kg=propellant_mass_total,
        conceptual_total_mass_kg=conceptual_total_mass,
        reference_dry_mass_kg=ref_dry_mass,
        reference_total_mass_kg=ref_total_mass,
        delta_mass_kg=asm_delta_mass,
        abs_delta_mass_kg=asm_abs_delta_mass,
        relative_mass_delta=asm_rel_mass_delta,
        conceptual_com_world_m=Vec3(x=asm_c_com[0], y=asm_c_com[1], z=asm_c_com[2]),
        reference_com_world_m=Vec3(x=asm_r_com[0], y=asm_r_com[1], z=asm_r_com[2]),
        delta_com_world_m=Vec3(x=asm_dcom[0], y=asm_dcom[1], z=asm_dcom[2]),
        com_shift_world_m=asm_com_shift_m,
        com_shift_world_mm=asm_com_shift_mm,
        max_part_relative_mass_delta=max_part_rel_mass,
        max_part_com_shift_m=max_part_com_shift,
        max_part_relative_inertia_delta=max_part_rel_inertia,
        unmodeled_hardware_mass_kg=unmodeled.total_estimated_mass_kg,
        net_closed_loop_mass_delta_kg=net_closed_loop_delta,
        projected_closed_loop_mass_kg=projected_closed_loop_mass,
        projected_closed_loop_relative_delta=projected_closed_loop_rel,
    )

    # Excluded combat & visual-only notices
    excluded_combat: list[ExcludedPartNotice] = []
    for pid in sorted(combat_by_part):
        insts = sorted(combat_by_part[pid], key=lambda i: i.id)
        mass_sum = _clean_zero(math.fsum(inst_mass_map[i.id].mass for i in insts if i.id in inst_mass_map))
        excluded_combat.append(
            ExcludedPartNotice(
                part_id=pid,
                part_name=parts_by_id[pid].name,
                export_policy=ExportPolicyKind.GAME_ONLY,
                instance_ids=tuple(i.id for i in insts),
                excluded_mass_kg=mass_sum,
                reason=COMBAT_EXPORT_BLOCKED_REASON_KO,
            )
        )

    excluded_visual: list[ExcludedPartNotice] = []
    for pid in sorted(visual_by_part):
        insts = sorted(visual_by_part[pid], key=lambda i: i.id)
        mass_sum = _clean_zero(math.fsum(inst_mass_map[i.id].mass for i in insts if i.id in inst_mass_map))
        excluded_visual.append(
            ExcludedPartNotice(
                part_id=pid,
                part_name=parts_by_id[pid].name,
                export_policy=ExportPolicyKind.VISUAL_ONLY,
                instance_ids=tuple(i.id for i in insts),
                excluded_mass_kg=mass_sum,
                reason=VISUAL_MESH_NOT_FABRICABLE_LABEL,
            )
        )

    # Threshold exceedance checks -> verdict_rerun_required
    rerun_reasons: list[str] = []
    if asm_rel_mass_delta > thr.max_relative_mass_delta:
        rerun_reasons.append(
            f"조립체 상대 질량 격차 {asm_rel_mass_delta * 100.0:.2f}% > 임계 {thr.max_relative_mass_delta * 100.0:.2f}%"
        )
    if asm_com_shift_m > thr.max_com_shift_m:
        rerun_reasons.append(
            f"조립체 질량중심 이동 {asm_com_shift_mm:.3f} mm > 임계 {thr.max_com_shift_m * MM_PER_METER:.3f} mm"
        )
    if unmodeled.ratio_to_modeled_mass > thr.max_unmodeled_mass_ratio:
        rerun_reasons.append(
            f"미모델 하드웨어 추정 질량 비율 {unmodeled.ratio_to_modeled_mass * 100.0:.2f}% > "
            f"임계 {thr.max_unmodeled_mass_ratio * 100.0:.2f}% (HW-04b 폐루프 재판정 필요)"
        )
    for entry in part_entries:
        for r in entry.exceeded_reasons:
            rerun_reasons.append(r)

    weak_evidence_warning = decl_or_est_ratio > thr.max_weak_evidence_mass_ratio
    verdict_rerun_required = bool(rerun_reasons)

    ordered_all_badges = _order_badges(all_badges)
    overall_weakest = weakest(ordered_all_badges) if ordered_all_badges else None

    labels: list[str] = [UNVERIFIED_HARDWARE_LABEL]
    if verdict_rerun_required:
        labels.append("폐루프 재판정 필요 (HW-04b)")
    if weak_evidence_warning:
        labels.append(
            f"판정 질량의 {decl_or_est_ratio * 100.0:.1f}%가 사용자 선언·추정 값 ({BADGE_VERIFY_TAG})"
        )
    if unmodeled.total_estimated_mass_kg > 0.0:
        labels.append(f"미모델 하드웨어 추정 포함 ({BADGE_LABEL_KO[Badge.ESTIMATE]})")
    if excluded_visual:
        labels.append(VISUAL_MESH_NOT_FABRICABLE_LABEL)
    if excluded_combat:
        labels.append("대결 부품 제외(안전선)")

    return MassGapReport(
        project_hash=digest,
        planet=ordered.world.planet,
        exportable_instance_count=len(exportable_instances),
        excluded_combat_instance_count=sum(len(e.instance_ids) for e in excluded_combat),
        excluded_visual_instance_count=sum(len(e.instance_ids) for e in excluded_visual),
        thresholds=thr,
        provenance_breakdown=provenance_breakdown,
        unmodeled_hardware=unmodeled,
        assembly=assembly_summary,
        parts=tuple(part_entries),
        flagged_part_ids=tuple(flagged_part_ids),
        excluded_combat_parts=tuple(excluded_combat),
        excluded_visual_parts=tuple(excluded_visual),
        verdict_rerun_required=verdict_rerun_required,
        rerun_reasons=tuple(dict.fromkeys(rerun_reasons)),
        weak_evidence_warning=weak_evidence_warning,
        input_badges=ordered_all_badges,
        weakest_badge=overall_weakest,
        labels=tuple(dict.fromkeys(labels)),
    )


def mass_gap_to_json(report: MassGapReport) -> str:
    """Serialize `MassGapReport` to deterministic canonical JSON (UTF-8, sorted keys)."""
    return json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


__all__ = [
    "BADGE_ESTIMATE_TAG",
    "BADGE_VERIFY_TAG",
    "CLOSED_LOOP_NO_DOUBLE_COUNT_RULE",
    "DEFAULT_ACTUATOR_MOUNT_BRACKET_MASS_KG",
    "DEFAULT_BRACKET_MASS_PER_JOINT_KG",
    "DEFAULT_CONNECTOR_AND_FUSE_MASS_PER_ACTUATOR_KG",
    "DEFAULT_FIXED_JOINT_FASTENER_MASS_KG",
    "DEFAULT_HINGE_JOINT_HARDWARE_MASS_KG",
    "DEFAULT_MAX_COM_SHIFT_M",
    "DEFAULT_MAX_RELATIVE_INERTIA_DELTA",
    "DEFAULT_MAX_RELATIVE_MASS_DELTA",
    "DEFAULT_MAX_UNMODELED_MASS_RATIO",
    "DEFAULT_MAX_WEAK_EVIDENCE_MASS_RATIO",
    "DEFAULT_SLIDER_JOINT_HARDWARE_MASS_KG",
    "DEFAULT_UNMODELED_ELECTRONICS_PER_MOTOR_KG",
    "DEFAULT_UNMODELED_VALVE_HARNESS_PER_THRUSTER_KG",
    "DEFAULT_WIRE_MASS_PER_METER_KG",
    "DEFAULT_WIRE_ROUTING_FACTOR",
    "DEFAULT_WIRE_SERVICE_LOOP_M",
    "MASS_GAP_SCHEMA_VERSION",
    "AssemblyMassGapSummary",
    "ExcludedPartNotice",
    "InertiaDiag",
    "MassBasisKind",
    "MassGapError",
    "MassGapReport",
    "MassGapThresholds",
    "PartMassGapEntry",
    "ReferenceMassSpec",
    "ReferenceSourceKind",
    "UnmodeledHardwareCategory",
    "UnmodeledHardwareConfig",
    "UnmodeledHardwareItem",
    "UnmodeledHardwareSummary",
    "Vec3",
    "VerdictMassProvenanceBreakdown",
    "compute_mass_gap_report",
    "mass_gap_to_json",
]
