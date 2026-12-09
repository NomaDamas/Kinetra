"""Catalog fulfillment scoring, actuator demand-vs-spec fit, gap breakdown, and honest substitution candidates (HW-01b, #345).

    extract_actuator_demands(project, *, duration_s=..., seed=0, ...) -> ActuatorDemandTable
    extract_verdict_actuator_demands(project, *, n=..., seed=..., duration_s=..., ...) -> ActuatorDemandTable
    evaluate_catalog_fulfillment(
        project,
        *,
        demands=None,
        duration_s=None,
        n_samples=None,
        seed=0,
        margin_factor=DEFAULT_MARGIN_FACTOR,
        catalog_parts=None,
        library_dir=None,
        ...
    ) -> CatalogFulfillmentReport
    catalog_fulfillment_to_json(report) -> str

Answers: "Can the catalog's real parts actually deliver the peak torque, thrust, and electrical power
that the simulation / verdict samples demanded — after applying a safety margin — and where do parts
or materials fall short or require sourcing?"

Core principles (V1 정직한 판정, V2 상상에서 현실까지, V5 깨끗한 출처, combat-safety-line):
1. **Actuator demand extraction from verdict samples / simulation runs (`Badge.SIM`)**:
   - Steps the compiled MuJoCo model using the exact same `DriveRuntime`, `ThrustRun`, `DragRuntime`,
     `BreakWatch`, `SeparationSchedule`, and per-row RNG sampling as `PreviewRun` and `kinetra_judge.mc`
     (never mutates the base project or alters stepping physics).
   - For each motor actuator, captures across all simulation steps and samples:
     * peak delivered torque magnitude [N*m] and peak demanded torque [N*m],
     * peak shaft speed magnitude [rad/s],
     * peak electrical power [W] (from `DriveRuntime` / `MotorDrive.electrical_power` when current specs exist,
       else mechanical shaft power `|tau * omega|` clearly tagged `[추정]`),
     * total electrical energy drawn [J] (when metered).
   - For each thruster actuator, captures across all simulation steps and samples:
     * peak thrust magnitude [N] (both requested and delivered),
     * peak propellant mass flow [kg/s],
     * total impulse [N*s] and total propellant consumed [kg].
   - Every simulated demand carries `Badge.SIM` (`시뮬`).
   - Also accepts caller-supplied `ActuatorDemand` records (with explicit `Badge.SIM`) for unit testing or
     pre-extracted verdict telemetry without re-running MuJoCo.

2. **Margin-adjusted comparison against cited catalog specs (`충족` / `미충족` / `조달 필요`)**:
   - Applies an explicit `margin_factor` (default `1.25`, matching legacy-v0 `design.json` actuator/thrust
     margin convention, strictly tagged `Badge.DEFAULT` / `기본값`).
   - Required spec = `simulated_peak * margin_factor`.
   - Compares each actuator's required torque, thrust, and power against the cited (`Badge.CITE` / `인용`)
     catalog specifications:
     * **Motor**: compares required torque against cited `continuous_torque_limit` (if present, primary continuous
       capability) and cited `stall_torque` (peak capability), and required power against cited rated electrical
       power (`rated_voltage * stall_current` when both are cited) or mechanical peak power (`T0 * omega0 / 4`).
       - `MET` (`충족`): every applicable metric has a cited catalog spec and `catalog_spec >= required`.
       - `UNMET` (`미충족`): a cited catalog spec exists for the metric(s), and at least one metric fails
         `catalog_spec < required` (e.g., motor demands more torque/power than the catalog part can supply).
       - `SOURCING_NEEDED` (`조달 필요`): the actuator uses a non-catalog / modified part without a matching
         cited catalog entry, or lacks the cited catalog spec needed to prove compliance.
     * **Thruster**: compares required thrust against cited `rated_thrust` (and checks against
       `thruster_catalog.json` cited cold-gas thrust range), and required propellant flow against cited
       `propellant_flow`.
   - Computes overall fulfillment ratio over all exportable BOM lines (`met_line_count / total_line_count`,
     e.g., `"1/7"` matching legacy-v0 `design.json` headline style) as well as dedicated actuator fit counts.

3. **Missing / custom part & material gap breakdown (`gaps`)**:
   - Inspects every exportable part line and material in the project against the shipped part library
     (`kinetra_engine.parts.library`) and shipped material catalog (`kinetra_core.load_material_catalog`).
   - Categorizes gaps cleanly:
     * `missing_from_catalog`: part or material ID not present in the shipped catalog (`사용자 정의 부품` / `조달 필요`),
     * `catalog_modified`: ID matches a catalog entry, but its definition hash differs (`카탈로그와 다름`),
     * `spec_unmet`: catalog actuator part whose cited spec is below margin-adjusted simulation demand (`미충족`),
     * `missing_cited_spec`: part lacks a `Badge.CITE` spec required to verify a simulated demand (`조달 필요`).

4. **Honest substitution candidates — ZERO auto-substitution**:
   - Evaluates candidate parts from the shipped catalog (plus optional caller-supplied catalog entries) of the
     same `PartRole` (or material catalog entries for custom/modified materials).
   - **Never mutates `Project` or automatically substitutes any part or material (`auto_substituted = False`)**.
   - Every candidate discloses:
     * exact V5 badges (`Badge.CITE`, `Badge.ESTIMATE`, `Badge.DEFAULT`, etc.) and source references,
     * whether it satisfies the margin-adjusted demand (`meets_requirement`),
     * exact parameter and spec deltas vs. the current part (`mass_delta_kg`, `torque_delta_nm`, `thrust_delta_n`,
       `power_delta_w`, `voltage_delta_v`, `density_delta_kg_m3`, etc.) — including honest trade-offs and
       rejection reasons (`why_rejected`, mirroring legacy-v0 `alternatives`) when no catalog entry suffices.
   - Note on material strength: per `material_catalog.py` (#481), material candidates disclose density and elastic
     modulus deltas, while explicitly noting mixed strength bases (typical vs. specified minimum) rather than
     ranking materials by yield strength.

5. **Strict combat safety-line exclusion (never bypassable)**:
   - Combat parts (`export_policy == "game_only"`, or combat roles/categories: launcher, projectile, armor plate)
     and visual-only meshes (`export_policy == "visual_only"`) are ALWAYS excluded from hardware fulfillment
     scoring, catalog ratios, and substitution candidates, with ZERO bypass flags or override paths
     (`docs/process/combat-safety-line.md` §1.5, §3).
   - Excluded combat parts are recorded transparently in `excluded_combat_parts` with the official refusal notice.

Out of scope (HW-01b):
- Kit cost and procurement pricing (K-01), automated price scraping, vendor stock/inventory checks.
- Zero hardcoded planet gravity or liquid density literals.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

import mujoco
import numpy as np
from kinetra_core import (
    BADGE_LABEL_KO,
    ActuatorKind,
    Assumption,
    Badge,
    BlockedOperation,
    DesignSpec,
    FixedDistribution,
    Instance,
    Material,
    NormalDistribution,
    PartDef,
    PartRole,
    PlatformTag,
    Project,
    Quantity,
    RecordedControl,
    RunKind,
    Source,
    UniformDistribution,
    Unit,
    apply_assumption_values,
    canonical_order,
    catalog_differences,
    definition_hash,
    load_body,
    load_material_catalog,
    material_catalog_hashes,
    project_hash,
    require_complete,
    verdict_assumption_table,
)
from kinetra_core.break_window import BREAK_LOAD_WINDOW, MAX_TIMESTEP_S
from kinetra_core.frames import MAX_SEED
from kinetra_core.partdef import (
    MOTOR_CURVE,
    MOTOR_RATED_VOLTAGE,
    THRUSTER_PROPELLANT_FLOW,
    THRUSTER_RATED_THRUST,
)
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..compiler import (
    BREAK_SUBSTEPS_PER_TICK,
    BreakWatch,
    DragRuntime,
    DriveRuntime,
    SeparationSchedule,
    ThrustRun,
    breakable_joints,
    carry_state,
    push_apart,
    release,
    separator_joints,
    to_mjcf,
)
from ..compiler.drives import MOTOR_NO_LOAD_CURRENT, MOTOR_STALL_CURRENT
from ..parts import (
    PartCache,
    library_parts,
    motor_characteristics,
    thruster_from_part,
)
from ..parts.library import LIBRARY_DIR
from ..parts.thruster import catalog_thrusts
from ..run.preview import commands_at, compile_project, end_tick
from ..run.platform_tag import platform_tag
from ..statics.twr import BADGE_STRENGTH, weakest

CATALOG_FULFILLMENT_SCHEMA_VERSION = "1.0.0"

DEFAULT_MARGIN_FACTOR = 1.25
"""Default engineering safety margin multiplier applied to simulated actuator demands (V5 badge: `default` / `기본값`).

Matches legacy-v0 `roadster/design.json` actuator/thrust margin convention (`margin_factor: 1.25`).
Callers may override this positive factor; its badge remains `Badge.DEFAULT` when default or `Badge.DECLARED`
when explicitly chosen by a user.
"""

DEFAULT_MARGIN_SOURCE_REF = (
    "HW-01b default actuator sizing margin factor (1.25x on simulated peak torque, thrust, and power; "
    "matches legacy-v0 design.json actuator margin convention; engineering default, not a standard certification)"
)

# Korean status & honesty labels (V1, V5, combat safety line)
FULFILLMENT_STATUS_LABEL_KO: dict[str, str] = {
    "met": "충족",
    "unmet": "미충족",
    "sourcing_needed": "조달 필요",
}

COMBAT_EXCLUSION_NOTICE_KO = (
    "대결 부품(발사기, 투사체, 장갑판)은 BOM, STEP·STL, 하드웨어 사양서, 키트, 카탈로그 충족도 평가에서 제외합니다(안전선)."
)
VISUAL_ONLY_EXCLUSION_NOTICE_KO = "시각 전용 부품(visual_only)은 실물 카탈로그 충족도 평가에서 제외합니다."
NO_AUTO_SUBSTITUTION_NOTICE_KO = (
    "대체 후보는 참고 제안일 뿐 자동 치환하지 않습니다. 교체 시 질량·치수·인터페이스 변화와 재판정이 필요합니다."
)
MIXED_STRENGTH_BASIS_NOTE_KO = (
    "재료 강도 기준(typical vs specified minimum)이 혼재하므로 인장강도로 재료를 단순 순위화하지 않습니다 (#481)."
)
BADGE_VERIFY_TAG = "[확인 필요]"
BADGE_ESTIMATE_TAG = "[추정]"
CATALOG_DIFF_LABEL = "카탈로그와 다름"
CUSTOM_PART_LABEL = "사용자 정의 부품"

# Combat-part indicators matching HW-02a / CB-04 / combat-safety-line.md
_COMBAT_CATEGORY_TOKENS = frozenset(
    {
        "launcher",
        "projectile",
        "armor",
        "armor_plate",
        "armour",
        "armour_plate",
        "cannon",
        "turret",
        "weapon",
        "warhead",
        "combat_launcher",
        "combat_projectile",
        "combat_armor",
    }
)
_COMBAT_ID_PATTERN = re.compile(
    r"(?:^|[-_])(launcher|projectile|armor|armour|armor-plate|armour-plate|cannon|turret|warhead|combat)(?:$|[-_])",
    re.IGNORECASE,
)

# Spec names read from motor PartDef.specs
_SPEC_STALL_TORQUE = "stall_torque"
_SPEC_CONTINUOUS_TORQUE = "continuous_torque_limit"
_SPEC_NO_LOAD_SPEED = "no_load_speed"

_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]


class CatalogFulfillmentError(ValueError):
    """Raised when catalog fulfillment inputs are invalid."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class FulfillmentStatus(StrEnum):
    """Three-state catalog fulfillment verdict required by HW-01b DoD."""

    MET = "met"  # 충족
    UNMET = "unmet"  # 미충족
    SOURCING_NEEDED = "sourcing_needed"  # 조달 필요

    @property
    def label_ko(self) -> str:
        return FULFILLMENT_STATUS_LABEL_KO[self.value]


class DemandSourceKind(StrEnum):
    """How actuator simulation demands were obtained."""

    SINGLE_RUN = "single_run"
    VERDICT_SAMPLES = "verdict_samples"
    PROVIDED = "provided"


class GapKind(StrEnum):
    """Why a part line or material fails full catalog fulfillment."""

    MISSING_FROM_CATALOG = "missing_from_catalog"
    CATALOG_MODIFIED = "catalog_modified"
    SPEC_UNMET = "spec_unmet"
    MISSING_CITED_SPEC = "missing_cited_spec"
    OUT_OF_CATALOG_RANGE = "out_of_catalog_range"


class ExclusionReason(StrEnum):
    """Why a part was excluded from hardware fulfillment evaluation."""

    COMBAT_GAME_ONLY = "combat_game_only"
    VISUAL_ONLY = "visual_only"


# ---------------------------------------------------------------------------
# Demand extraction models (`Badge.SIM`)
# ---------------------------------------------------------------------------


class MetricDemand(_Strict):
    """One simulated peak demand value with explicit SI unit and `Badge.SIM`."""

    name: str
    value: _NON_NEGATIVE_FINITE
    unit: Unit
    badge: Literal[Badge.SIM] = Badge.SIM
    peak_tick: int = Field(default=0, ge=0)
    peak_time_s: _NON_NEGATIVE_FINITE = 0.0
    peak_sample_index: int = Field(default=0, ge=0)
    note: str | None = None


class ActuatorDemand(_Strict):
    """Peak simulation demand extracted for one actuator across one run or verdict samples (`Badge.SIM`)."""

    actuator_id: str
    kind: ActuatorKind
    instance_id: str
    part_id: str
    part_name: str
    badge: Literal[Badge.SIM] = Badge.SIM
    n_samples: int = Field(ge=1)
    n_steps_total: int = Field(ge=0)
    # Motor channels
    peak_torque_nm: MetricDemand | None = None
    peak_commanded_torque_nm: MetricDemand | None = None
    peak_speed_rad_s: MetricDemand | None = None
    peak_power_w: MetricDemand | None = None
    power_basis: Literal["electrical_metered", "electrical_spec_estimate", "mechanical_shaft_estimate"] | None = None
    total_energy_j: _NON_NEGATIVE_FINITE | None = None
    # Thruster channels
    peak_thrust_n: MetricDemand | None = None
    peak_requested_thrust_n: MetricDemand | None = None
    peak_propellant_flow_kg_s: MetricDemand | None = None
    total_impulse_ns: _NON_NEGATIVE_FINITE | None = None
    total_propellant_kg: _NON_NEGATIVE_FINITE | None = None


class ActuatorDemandTable(_Strict):
    """Deterministic collection of simulated actuator demands for a `Project`."""

    format: Literal["kinetra.actuator_demands.v1"] = "kinetra.actuator_demands.v1"
    source_kind: DemandSourceKind
    badge: Literal[Badge.SIM] = Badge.SIM
    planet: str
    definition_hash: str
    duration_s: _NON_NEGATIVE_FINITE
    timestep_s: _POSITIVE_FINITE
    seed: int = Field(ge=0)
    n_samples: int = Field(ge=1)
    platform: PlatformTag | None = None
    sampled_assumptions: tuple[str, ...] = ()
    actuators: tuple[ActuatorDemand, ...]
    labels: tuple[str, ...] = ()

    def actuator(self, actuator_id: str) -> ActuatorDemand:
        for row in self.actuators:
            if row.actuator_id == actuator_id:
                return row
        raise KeyError(f"actuator {actuator_id!r} not in demand table")


# ---------------------------------------------------------------------------
# Catalog fit, gap breakdown, and honest substitution models
# ---------------------------------------------------------------------------


class MetricFitCheck(_Strict):
    """One requirement-vs-catalog comparison (e.g. torque, thrust, power) with explicit V5 badges.

    - `simulated_demand` carries `Badge.SIM` (`시뮬`).
    - `margin_factor` carries `Badge.DEFAULT` (`기본값`) or `Badge.DECLARED` (`사용자 선언`).
    - `catalog_spec_value` carries `Badge.CITE` (`인용`) when sourced from a cited catalog spec;
      if the catalog spec is absent or non-cited, `status` is `FulfillmentStatus.SOURCING_NEEDED`.
    """

    metric: str
    unit: Unit
    simulated_demand: _NON_NEGATIVE_FINITE
    demand_badge: Literal[Badge.SIM] = Badge.SIM
    demand_badge_label: str = BADGE_LABEL_KO[Badge.SIM]
    margin_factor: _POSITIVE_FINITE
    margin_badge: Badge
    margin_badge_label: str
    required_with_margin: _NON_NEGATIVE_FINITE
    catalog_spec_name: str | None = None
    catalog_spec_value: _NON_NEGATIVE_FINITE | None = None
    catalog_spec_badge: Badge | None = None
    catalog_spec_badge_label: str | None = None
    catalog_spec_source_ref: str | None = None
    catalog_spec_source_locator: str | None = None
    catalog_spec_source_url: str | None = None
    headroom_ratio: _FINITE | None = None
    """`(catalog_spec_value - required_with_margin) / required_with_margin` when `required_with_margin > 0` and cited spec exists."""
    utilization_ratio: _NON_NEGATIVE_FINITE | None = None
    """`required_with_margin / catalog_spec_value` when `catalog_spec_value > 0`."""
    status: FulfillmentStatus
    status_label_ko: str
    note: str


class ParameterDelta(_Strict):
    """Explicit disclosed parameter or specification difference between current item and a candidate."""

    name: str
    unit: str
    current_value: _FINITE | None
    candidate_value: _FINITE | None
    delta: _FINITE | None
    relative_delta_pct: _FINITE | None
    candidate_badge: Badge
    candidate_badge_label: str
    note: str | None = None


class SubstitutionCandidate(_Strict):
    """Honest catalog substitution candidate — NEVER auto-applied (`auto_substituted = False`)."""

    candidate_kind: Literal["part", "material"]
    candidate_id: str
    candidate_name: str
    role: PartRole | None = None
    meets_requirement: bool
    auto_substituted: Literal[False] = False
    badges: tuple[Badge, ...]
    badge_labels: tuple[str, ...]
    weakest_badge: Badge | None = None
    source_refs: tuple[str, ...]
    source_urls: tuple[str, ...]
    parameter_deltas: tuple[ParameterDelta, ...]
    why_rejected: str | None = None
    tradeoff_notes: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _never_auto_substitute(self) -> "SubstitutionCandidate":
        if self.auto_substituted is not False:
            raise ValueError("substitution candidates must never be auto-substituted")
        return self


class ActuatorFitResult(_Strict):
    """Catalog fulfillment evaluation for one driven actuator (motor or thruster)."""

    actuator_id: str
    kind: ActuatorKind
    instance_id: str
    part_id: str
    part_name: str
    in_shipped_catalog: bool
    catalog_differs: bool
    status: FulfillmentStatus
    status_label_ko: str
    demand_badge: Literal[Badge.SIM] = Badge.SIM
    margin_factor: _POSITIVE_FINITE
    margin_badge: Badge
    checks: tuple[MetricFitCheck, ...]
    candidates: tuple[SubstitutionCandidate, ...]
    auto_substituted: Literal[False] = False
    summary: str
    notes: tuple[str, ...] = ()


class PartLineFulfillment(_Strict):
    """Catalog fulfillment row for one grouped exportable BOM part line."""

    line_id: str
    part_id: str
    part_name: str
    role: PartRole | None
    quantity: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    material_id: str | None
    in_shipped_catalog: bool
    catalog_differs: bool
    status: FulfillmentStatus
    status_label_ko: str
    catalog_badge: Badge | None
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    actuator_ids: tuple[str, ...] = ()
    gap_kinds: tuple[GapKind, ...] = ()
    candidates: tuple[SubstitutionCandidate, ...] = ()
    status_tags: tuple[str, ...] = ()
    note: str


class MaterialFulfillmentRow(_Strict):
    """Catalog fulfillment row for one material used in exportable instances."""

    material_id: str
    material_name: str
    in_material_catalog: bool
    catalog_differs: bool
    status: FulfillmentStatus
    status_label_ko: str
    density_kg_m3: _POSITIVE_FINITE
    density_badge: Badge
    density_source_ref: str
    gap_kinds: tuple[GapKind, ...] = ()
    candidates: tuple[SubstitutionCandidate, ...] = ()
    status_tags: tuple[str, ...] = ()
    note: str


class CatalogGapItem(_Strict):
    """One structured missing / custom / modified / unmet gap entry."""

    gap_id: str
    subject_kind: Literal["part_line", "actuator", "material"]
    subject_id: str
    part_or_material_id: str
    name: str
    gap_kind: GapKind
    status: FulfillmentStatus
    status_label_ko: str
    reason: str
    candidate_count: int = Field(ge=0)
    qualifying_candidate_count: int = Field(ge=0)
    status_tags: tuple[str, ...] = ()


class ExcludedPartRecord(_Strict):
    """A part excluded from hardware catalog fulfillment (combat safety line or visual-only)."""

    part_id: str
    part_name: str
    instance_ids: tuple[str, ...]
    export_policy: str
    exclusion_reason: ExclusionReason
    notice: str


class FulfillmentSummary(_Strict):
    """Top-level fulfillment ratio and breakdown counts (matching HW-01b DoD & legacy-v0 summary clarity)."""

    total_part_lines: int = Field(ge=0)
    met_part_lines: int = Field(ge=0)
    unmet_part_lines: int = Field(ge=0)
    sourcing_needed_part_lines: int = Field(ge=0)
    part_line_fulfillment_ratio: _NON_NEGATIVE_FINITE
    """`met_part_lines / total_part_lines` (0.0 when `total_part_lines == 0`)."""
    part_line_ratio_text: str
    """Human-readable ratio like `'1/7'`."""

    total_actuators: int = Field(ge=0)
    met_actuators: int = Field(ge=0)
    unmet_actuators: int = Field(ge=0)
    sourcing_needed_actuators: int = Field(ge=0)
    actuator_fulfillment_ratio: _NON_NEGATIVE_FINITE

    total_materials: int = Field(ge=0)
    met_materials: int = Field(ge=0)
    sourcing_needed_materials: int = Field(ge=0)

    excluded_combat_part_count: int = Field(ge=0)
    excluded_visual_only_part_count: int = Field(ge=0)
    gap_count: int = Field(ge=0)
    headline: str


class CatalogFulfillmentReport(_Strict):
    """Complete deterministic HW-01b catalog fulfillment & honest substitution report."""

    schema_version: str = CATALOG_FULFILLMENT_SCHEMA_VERSION
    project_hash: str
    planet: str
    demand_source: DemandSourceKind
    margin_factor: _POSITIVE_FINITE
    margin_badge: Badge
    margin_source_ref: str
    auto_substituted: Literal[False] = False
    summary: FulfillmentSummary
    actuators: tuple[ActuatorFitResult, ...]
    part_lines: tuple[PartLineFulfillment, ...]
    materials: tuple[MaterialFulfillmentRow, ...]
    gaps: tuple[CatalogGapItem, ...]
    excluded_combat_parts: tuple[ExcludedPartRecord, ...]
    excluded_visual_only_parts: tuple[ExcludedPartRecord, ...]
    demands: ActuatorDemandTable | None = None
    labels: tuple[str, ...]
    notes: tuple[str, ...]


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _order_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _part_export_policy(part: PartDef) -> str:
    """Read `export_policy` (HW-02a compatibility hook) or classify combat parts safely."""
    policy = getattr(part, "export_policy", None)
    if policy is not None:
        return policy.value if hasattr(policy, "value") else str(policy)
    return "exportable"


def _is_combat_part(part: PartDef) -> bool:
    """Detect combat parts unconditionally — never bypassable (`combat-safety-line.md` §1.5, §3)."""
    policy = _part_export_policy(part)
    if policy == "game_only":
        return True
    category = getattr(part, "category", None)
    if category is not None:
        cat_val = (category.value if hasattr(category, "value") else str(category)).lower()
        if cat_val in _COMBAT_CATEGORY_TOKENS:
            return True
    if part.role is not None and part.role.value.lower() in _COMBAT_CATEGORY_TOKENS:
        return True
    if _COMBAT_ID_PATTERN.search(part.id):
        return True
    for snap in part.snap_points:
        if snap.kind.lower() in _COMBAT_CATEGORY_TOKENS:
            return True
        if any(tag.lower() in _COMBAT_CATEGORY_TOKENS for tag in snap.accepts):
            return True
    return False


def _is_visual_only_part(part: PartDef) -> bool:
    return _part_export_policy(part) == "visual_only"


def _spec_map(part: PartDef) -> dict[str, Any]:
    return {s.name: s for s in part.specs}


def _part_nominal_mass_kg(part: PartDef, materials_by_id: Mapping[str, Material] | None = None) -> float | None:
    """Extract a part's nominal unit mass [kg] from `mass_parameter` or `mass` spec if available."""
    if part.mass_parameter is not None:
        pdef = next((p for p in part.parameters if p.name == part.mass_parameter), None)
        if pdef is not None:
            return _clean_zero(pdef.default.value)
    spec_mass = _spec_map(part).get("mass")
    if spec_mass is not None and spec_mass.unit is Unit.KG:
        return _clean_zero(spec_mass.value)
    return None


def _derive_seed(seed: int, *tags: Any) -> int:
    """Matches `kinetra_judge.mc.derive_seed` so verdict sample draws stay identical."""
    raw = json.dumps(list(tags), sort_keys=True, separators=(",", ":"), default=str)
    h = hashlib.sha256(f"{int(seed)}|".encode() + raw.encode()).hexdigest()
    return int(h[:8], 16)


def _sample_assumption(a: Assumption, n: int, seed: int) -> tuple[float, ...]:
    d = a.distribution
    if isinstance(d, FixedDistribution):
        return (float(a.value.value),) * n
    rng = np.random.default_rng(_derive_seed(seed, "assumption", a.key))
    if isinstance(d, UniformDistribution):
        x = rng.uniform(d.low, d.high, n)
    elif isinstance(d, NormalDistribution):
        x = rng.normal(d.mean, d.std, n)
        x = np.clip(x, -np.inf if d.clip_low is None else d.clip_low, np.inf if d.clip_high is None else d.clip_high)
    else:
        raise TypeError(f"unsupported distribution {d!r}")
    return tuple(float(v) for v in x)


def _is_random(a: Assumption) -> bool:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return d.low != d.high
    if isinstance(d, NormalDistribution):
        return d.std != 0
    return False


# ---------------------------------------------------------------------------
# Actuator demand extraction from simulation / verdict samples (Badge.SIM)
# ---------------------------------------------------------------------------


class _MotorAccumulator:
    __slots__ = (
        "actuator_id",
        "instance_id",
        "part_id",
        "part_name",
        "steps",
        "peak_torque",
        "peak_torque_meta",
        "peak_cmd_torque",
        "peak_cmd_torque_meta",
        "peak_speed",
        "peak_speed_meta",
        "peak_power",
        "peak_power_meta",
        "power_basis",
        "max_sample_energy",
    )

    def __init__(self, actuator_id: str, instance_id: str, part: PartDef) -> None:
        self.actuator_id = actuator_id
        self.instance_id = instance_id
        self.part_id = part.id
        self.part_name = part.name
        self.steps = 0
        self.peak_torque = 0.0
        self.peak_torque_meta = (0, 0.0, 0)
        self.peak_cmd_torque = 0.0
        self.peak_cmd_torque_meta = (0, 0.0, 0)
        self.peak_speed = 0.0
        self.peak_speed_meta = (0, 0.0, 0)
        self.peak_power = 0.0
        self.peak_power_meta = (0, 0.0, 0)
        self.power_basis: Literal["electrical_metered", "electrical_spec_estimate", "mechanical_shaft_estimate"] | None = None
        self.max_sample_energy: float | None = None

    def observe(
        self,
        *,
        torque_nm: float,
        commanded_torque_nm: float,
        speed_rad_s: float,
        power_w: float,
        power_basis: Literal["electrical_metered", "electrical_spec_estimate", "mechanical_shaft_estimate"],
        tick: int,
        time_s: float,
        sample_index: int,
    ) -> None:
        self.steps += 1
        self.power_basis = power_basis
        if torque_nm > self.peak_torque or self.steps == 1:
            self.peak_torque = torque_nm
            self.peak_torque_meta = (tick, time_s, sample_index)
        if commanded_torque_nm > self.peak_cmd_torque or self.steps == 1:
            self.peak_cmd_torque = commanded_torque_nm
            self.peak_cmd_torque_meta = (tick, time_s, sample_index)
        if speed_rad_s > self.peak_speed or self.steps == 1:
            self.peak_speed = speed_rad_s
            self.peak_speed_meta = (tick, time_s, sample_index)
        if power_w > self.peak_power or self.steps == 1:
            self.peak_power = power_w
            self.peak_power_meta = (tick, time_s, sample_index)

    def finish_sample(self, energy_j: float | None) -> None:
        if energy_j is not None:
            if self.max_sample_energy is None or energy_j > self.max_sample_energy:
                self.max_sample_energy = energy_j

    def to_model(self, n_samples: int) -> ActuatorDemand:
        power_note = None
        if self.power_basis == "electrical_spec_estimate":
            power_note = "unmetered motor: electrical power computed from rated_voltage and no_load/stall current specs"
        elif self.power_basis == "mechanical_shaft_estimate":
            power_note = f"{BADGE_ESTIMATE_TAG} current specs absent: mechanical shaft power |tau * omega| used"
        return ActuatorDemand(
            actuator_id=self.actuator_id,
            kind=ActuatorKind.MOTOR,
            instance_id=self.instance_id,
            part_id=self.part_id,
            part_name=self.part_name,
            n_samples=n_samples,
            n_steps_total=self.steps,
            peak_torque_nm=MetricDemand(
                name="peak_torque",
                value=_clean_zero(self.peak_torque),
                unit=Unit.N_M,
                peak_tick=self.peak_torque_meta[0],
                peak_time_s=_clean_zero(self.peak_torque_meta[1]),
                peak_sample_index=self.peak_torque_meta[2],
            ),
            peak_commanded_torque_nm=MetricDemand(
                name="peak_commanded_torque",
                value=_clean_zero(self.peak_cmd_torque),
                unit=Unit.N_M,
                peak_tick=self.peak_cmd_torque_meta[0],
                peak_time_s=_clean_zero(self.peak_cmd_torque_meta[1]),
                peak_sample_index=self.peak_cmd_torque_meta[2],
            ),
            peak_speed_rad_s=MetricDemand(
                name="peak_speed",
                value=_clean_zero(self.peak_speed),
                unit=Unit.RAD_PER_S,
                peak_tick=self.peak_speed_meta[0],
                peak_time_s=_clean_zero(self.peak_speed_meta[1]),
                peak_sample_index=self.peak_speed_meta[2],
            ),
            peak_power_w=MetricDemand(
                name="peak_power",
                value=_clean_zero(self.peak_power),
                unit=Unit.W,
                peak_tick=self.peak_power_meta[0],
                peak_time_s=_clean_zero(self.peak_power_meta[1]),
                peak_sample_index=self.peak_power_meta[2],
                note=power_note,
            ),
            power_basis=self.power_basis,
            total_energy_j=_clean_zero(self.max_sample_energy) if self.max_sample_energy is not None else None,
        )


class _ThrusterAccumulator:
    __slots__ = (
        "actuator_id",
        "instance_id",
        "part_id",
        "part_name",
        "steps",
        "peak_thrust",
        "peak_thrust_meta",
        "peak_req_thrust",
        "peak_req_thrust_meta",
        "peak_flow",
        "peak_flow_meta",
        "max_sample_impulse",
        "max_sample_propellant",
    )

    def __init__(self, actuator_id: str, instance_id: str, part: PartDef) -> None:
        self.actuator_id = actuator_id
        self.instance_id = instance_id
        self.part_id = part.id
        self.part_name = part.name
        self.steps = 0
        self.peak_thrust = 0.0
        self.peak_thrust_meta = (0, 0.0, 0)
        self.peak_req_thrust = 0.0
        self.peak_req_thrust_meta = (0, 0.0, 0)
        self.peak_flow = 0.0
        self.peak_flow_meta = (0, 0.0, 0)
        self.max_sample_impulse = 0.0
        self.max_sample_propellant = 0.0

    def observe(
        self,
        *,
        thrust_n: float,
        requested_thrust_n: float,
        flow_kg_s: float,
        tick: int,
        time_s: float,
        sample_index: int,
    ) -> None:
        self.steps += 1
        if thrust_n > self.peak_thrust or self.steps == 1:
            self.peak_thrust = thrust_n
            self.peak_thrust_meta = (tick, time_s, sample_index)
        if requested_thrust_n > self.peak_req_thrust or self.steps == 1:
            self.peak_req_thrust = requested_thrust_n
            self.peak_req_thrust_meta = (tick, time_s, sample_index)
        if flow_kg_s > self.peak_flow or self.steps == 1:
            self.peak_flow = flow_kg_s
            self.peak_flow_meta = (tick, time_s, sample_index)

    def finish_sample(self, impulse_ns: float, propellant_kg: float) -> None:
        if impulse_ns > self.max_sample_impulse:
            self.max_sample_impulse = impulse_ns
        if propellant_kg > self.max_sample_propellant:
            self.max_sample_propellant = propellant_kg

    def to_model(self, n_samples: int) -> ActuatorDemand:
        return ActuatorDemand(
            actuator_id=self.actuator_id,
            kind=ActuatorKind.THRUSTER,
            instance_id=self.instance_id,
            part_id=self.part_id,
            part_name=self.part_name,
            n_samples=n_samples,
            n_steps_total=self.steps,
            peak_thrust_n=MetricDemand(
                name="peak_thrust",
                value=_clean_zero(self.peak_thrust),
                unit=Unit.N,
                peak_tick=self.peak_thrust_meta[0],
                peak_time_s=_clean_zero(self.peak_thrust_meta[1]),
                peak_sample_index=self.peak_thrust_meta[2],
            ),
            peak_requested_thrust_n=MetricDemand(
                name="peak_requested_thrust",
                value=_clean_zero(self.peak_req_thrust),
                unit=Unit.N,
                peak_tick=self.peak_req_thrust_meta[0],
                peak_time_s=_clean_zero(self.peak_req_thrust_meta[1]),
                peak_sample_index=self.peak_req_thrust_meta[2],
            ),
            peak_propellant_flow_kg_s=MetricDemand(
                name="peak_propellant_flow",
                value=_clean_zero(self.peak_flow),
                unit=Unit.KG_PER_S,
                peak_tick=self.peak_flow_meta[0],
                peak_time_s=_clean_zero(self.peak_flow_meta[1]),
                peak_sample_index=self.peak_flow_meta[2],
            ),
            total_impulse_ns=_clean_zero(self.max_sample_impulse),
            total_propellant_kg=_clean_zero(self.max_sample_propellant),
        )


def _step_sample_demands(
    project: Project,
    *,
    duration_s: float,
    sample_index: int,
    motor_accs: Mapping[str, _MotorAccumulator],
    thruster_accs: Mapping[str, _ThrusterAccumulator],
    cache: PartCache | None,
    ground_friction: float | None,
    assumption_values: Mapping[str, float] | None,
    timestep_s: float | None,
    controls: Sequence[RecordedControl],
) -> tuple[float, PlatformTag]:
    """Run one deterministic simulation sample and accumulate peak actuator torque, thrust, and power."""
    public_dt = MAX_TIMESTEP_S if timestep_s is None else timestep_s
    if not 0.0 < public_dt <= MAX_TIMESTEP_S:
        raise CatalogFulfillmentError(
            f"timestep_s must be in (0, {MAX_TIMESTEP_S}], got {public_dt}"
        )
    compile_input = project if assumption_values is None else apply_assumption_values(project, assumption_values)
    has_breaks = any(j.break_threshold is not None for j in compile_input.design.joints)
    substeps = BREAK_SUBSTEPS_PER_TICK if has_breaks else 1
    dt = public_dt / substeps

    compiled = compile_project(compile_input, cache=cache, ground_friction=ground_friction, timestep_s=dt)
    model = compiled.model
    data = mujoco.MjData(model)
    tree = compiled.tree
    drive_spec = compiled.drives
    design = tree.design
    tag = platform_tag(model, substeps_per_tick=substeps)

    drives = DriveRuntime(model, drive_spec)
    thrust = ThrustRun(compiled.thrust, model, data)
    drag = DragRuntime(model, compiled.drag)
    watch = BreakWatch(tree, model, BREAK_LOAD_WINDOW.value.value)
    schedule = SeparationSchedule(design)
    separators = separator_joints(design)
    separated: set[str] = set()

    act_kinds = {a.id: a.kind for a in design.actuators}
    replay_by_tick: dict[int, list[RecordedControl]] = defaultdict(list)
    for ctrl in controls:
        if ctrl.channel not in act_kinds:
            raise CatalogFulfillmentError(f"unknown control channel {ctrl.channel!r}")
        replay_by_tick[ctrl.tick].append(ctrl)

    # Pre-read electrical specs for unmetered motors so power can still be computed accurately.
    motor_electrical_specs: dict[str, tuple[float, float, float] | None] = {}
    for m in drive_spec.motors:
        smap = _spec_map(m.part)
        i0 = smap.get(MOTOR_NO_LOAD_CURRENT)
        i_s = smap.get(MOTOR_STALL_CURRENT)
        if i0 is not None and i_s is not None:
            motor_electrical_specs[m.actuator] = (m.rated_voltage, i0.value, i_s.value)
        else:
            motor_electrical_specs[m.actuator] = None

    thruster_flow_k: dict[str, float] = {
        t.actuator: t.thruster.propellant_flow / t.thruster.rated_thrust for t in compiled.thrust.thrusters
    }

    sample_impulse: dict[str, float] = {tid: 0.0 for tid in thruster_accs}
    sample_prop: dict[str, float] = {tid: 0.0 for tid in thruster_accs}

    def released(joints: list[str]) -> None:
        nonlocal tree, drive_spec, model, data, drag
        tree, drive_spec = release(tree, joints), drive_spec.without_joints(joints)
        new_model = mujoco.MjModel.from_xml_string(
            to_mjcf(tree, drives=drive_spec, ground_friction=ground_friction, timestep_s=dt)
        )
        data = carry_state(model, data, new_model)
        model = new_model
        drives.rebind(model, drive_spec)
        thrust.rebind(model, data)
        drag = DragRuntime(model, compiled.drag)
        watch.bind(tree, model)

    n_ticks = end_tick(duration_s, public_dt)
    active_controls: dict[str, float] = {}
    for entry in replay_by_tick.pop(0, ()):
        active_controls[entry.channel] = entry.value

    unstable = (
        mujoco.mjtWarning.mjWARN_BADQPOS,
        mujoco.mjtWarning.mjWARN_BADQVEL,
        mujoco.mjtWarning.mjWARN_BADQACC,
    )

    for tick in range(1, n_ticks + 1):
        for entry in replay_by_tick.pop(tick, ()):
            active_controls[entry.channel] = entry.value

        due_seps = [e.separator for e in schedule.due((tick - 1) * public_dt)]
        held = {b.joint.id for b in tree.bodies if b.joint is not None}
        going = []
        for sep_id in due_seps:
            if sep_id in separated:
                continue
            separated.add(sep_id)
            sep = separators[sep_id]
            if sep.joint in held:
                going.append(sep)
        if going:
            released([s.joint for s in going])
            for s in going:
                push_apart(model, data, tree, s)

        motor_overrides = {ch: val for ch, val in active_controls.items() if act_kinds[ch] is ActuatorKind.MOTOR}
        thruster_overrides = {ch: val for ch, val in active_controls.items() if act_kinds[ch] is ActuatorKind.THRUSTER}

        for substep in range(substeps):
            step_time = ((tick - 1) * substeps + substep) * dt
            step_commands = commands_at(design, step_time)
            if motor_overrides:
                step_commands = {**step_commands, **motor_overrides}

            # Snapshot pre-step joint speeds for each active motor before applying drive commands.
            pre_speeds: dict[str, float] = {}
            for m, _act_row, dof in drives._rows:
                pre_speeds[m.actuator] = float(data.qvel[dof])

            energy_before = dict(drives.energy)
            drives.apply(data, step_commands, dt)

            for m, _act_row, _dof in drives._rows:
                acc = motor_accs.get(m.actuator)
                if acc is None:
                    continue
                u = step_commands.get(m.actuator, 0.0)
                omega = pre_speeds[m.actuator]
                raw_torque = m.torque(u, omega)
                step_rec = next((s for s in drives.last_steps if s.actuator == m.actuator), None)
                delivered_torque = step_rec.limit if step_rec is not None else abs(raw_torque)
                commanded_torque = step_rec.required if step_rec is not None else abs(u) * m.stall_torque

                if m.supply is not None:
                    de = drives.energy[m.actuator] - energy_before[m.actuator]
                    power_w = max(0.0, de / dt)
                    p_basis: Literal["electrical_metered", "electrical_spec_estimate", "mechanical_shaft_estimate"] = (
                        "electrical_metered"
                    )
                elif motor_electrical_specs.get(m.actuator) is not None:
                    v_rated, i0, i_s = motor_electrical_specs[m.actuator]  # type: ignore[misc]
                    driving = max(0.0, math.copysign(1.0, u) * raw_torque) if u != 0.0 else 0.0
                    current = i0 + (i_s - i0) * driving / m.stall_torque
                    power_w = abs(u) * v_rated * current
                    p_basis = "electrical_spec_estimate"
                else:
                    power_w = abs(delivered_torque * omega)
                    p_basis = "mechanical_shaft_estimate"

                acc.observe(
                    torque_nm=delivered_torque,
                    commanded_torque_nm=commanded_torque,
                    speed_rad_s=abs(omega),
                    power_w=power_w,
                    power_basis=p_basis,
                    tick=tick,
                    time_s=step_time + dt,
                    sample_index=sample_index,
                )

            thrust_step = (
                thrust.begin_step(step_time, overrides=thruster_overrides)
                if thruster_overrides
                else thrust.begin_step(step_time)
            )
            for ts in thrust_step.thrusters:
                t_acc = thruster_accs.get(ts.actuator)
                if t_acc is None:
                    continue
                k_flow = thruster_flow_k[ts.actuator]
                flow_kg_s = ts.requested * k_flow if ts.supply is None else ts.propellant / dt
                t_acc.observe(
                    thrust_n=abs(ts.thrust),
                    requested_thrust_n=abs(ts.requested),
                    flow_kg_s=max(0.0, flow_kg_s),
                    tick=tick,
                    time_s=step_time + dt,
                    sample_index=sample_index,
                )
                sample_impulse[ts.actuator] += abs(ts.impulse)
                sample_prop[ts.actuator] += max(0.0, ts.propellant if ts.supply is not None else abs(ts.impulse) * k_flow)

            mujoco.mj_step1(model, data)
            drag.apply(data)
            mujoco.mj_step2(model, data)
            over = watch.over(model, data)
            drag.restore(data)
            thrust.end_step()

            if any(data.warning[w].number for w in unstable) or not np.isfinite(data.qpos).all():
                break
            if over:
                released([o.joint for o in over])
        else:
            continue
        break

    for m in compiled.drives.motors:
        acc = motor_accs.get(m.actuator)
        if acc is not None:
            acc.finish_sample(drives.energy[m.actuator] if m.supply is not None else None)
    for tid, t_acc in thruster_accs.items():
        t_acc.finish_sample(sample_impulse[tid], sample_prop[tid])

    return public_dt, tag


def extract_actuator_demands(
    project: Project,
    *,
    duration_s: float,
    seed: int = 0,
    cache: PartCache | None = None,
    ground_friction: float | None = None,
    assumption_values: Mapping[str, float] | None = None,
    timestep_s: float | None = None,
    controls: Sequence[RecordedControl] = (),
) -> ActuatorDemandTable:
    """Run one deterministic simulation of `project` and extract peak actuator demands (`Badge.SIM`)."""
    require_complete(project, BlockedOperation.RUN)
    if not (math.isfinite(duration_s) and duration_s > 0.0):
        raise CatalogFulfillmentError(f"duration_s must be finite and > 0, got {duration_s!r}")

    ordered = canonical_order(project)
    parts_by_id = {p.id: p for p in ordered.design.parts}
    insts_by_id = {i.id: i for i in ordered.design.instances}

    motor_accs: dict[str, _MotorAccumulator] = {}
    thruster_accs: dict[str, _ThrusterAccumulator] = {}
    for act in ordered.design.actuators:
        part = parts_by_id[insts_by_id[act.instance].part]
        if _is_combat_part(part) or _is_visual_only_part(part):
            continue
        if act.kind is ActuatorKind.MOTOR:
            motor_accs[act.id] = _MotorAccumulator(act.id, act.instance, part)
        elif act.kind is ActuatorKind.THRUSTER:
            thruster_accs[act.id] = _ThrusterAccumulator(act.id, act.instance, part)

    public_dt, tag = _step_sample_demands(
        ordered,
        duration_s=duration_s,
        sample_index=0,
        motor_accs=motor_accs,
        thruster_accs=thruster_accs,
        cache=cache,
        ground_friction=ground_friction,
        assumption_values=assumption_values,
        timestep_s=timestep_s,
        controls=controls,
    )

    demands: list[ActuatorDemand] = []
    for act in ordered.design.actuators:
        if act.id in motor_accs:
            demands.append(motor_accs[act.id].to_model(n_samples=1))
        elif act.id in thruster_accs:
            demands.append(thruster_accs[act.id].to_model(n_samples=1))

    return ActuatorDemandTable(
        source_kind=DemandSourceKind.SINGLE_RUN,
        planet=ordered.world.planet,
        definition_hash=project_hash(ordered),
        duration_s=duration_s,
        timestep_s=public_dt,
        seed=seed,
        n_samples=1,
        platform=tag,
        sampled_assumptions=(),
        actuators=tuple(demands),
        labels=("시뮬레이션 1회 실행에서 구동 부품별 최대 토크·추력·전력 요구를 추출했다 (판정 표본이 아님)",),
    )


def extract_verdict_actuator_demands(
    project: Project,
    *,
    n: int,
    seed: int,
    duration_s: float,
    cache: PartCache | None = None,
    timestep_s: float | None = None,
    controls: Sequence[RecordedControl] = (),
) -> ActuatorDemandTable:
    """Run `n` Monte Carlo verdict samples (matching J-01a RNG streams) and extract peak actuator demands (`Badge.SIM`)."""
    require_complete(project, BlockedOperation.RUN)
    if n < 1:
        raise CatalogFulfillmentError(f"n must be >= 1, got {n}")
    if not 0 <= seed <= MAX_SEED:
        raise CatalogFulfillmentError(f"seed must be in 0..{MAX_SEED}, got {seed}")
    if not (math.isfinite(duration_s) and duration_s > 0.0):
        raise CatalogFulfillmentError(f"duration_s must be finite and > 0, got {duration_s!r}")

    ordered = canonical_order(project)
    parts_by_id = {p.id: p for p in ordered.design.parts}
    insts_by_id = {i.id: i for i in ordered.design.instances}

    motor_accs: dict[str, _MotorAccumulator] = {}
    thruster_accs: dict[str, _ThrusterAccumulator] = {}
    for act in ordered.design.actuators:
        part = parts_by_id[insts_by_id[act.instance].part]
        if _is_combat_part(part) or _is_visual_only_part(part):
            continue
        if act.kind is ActuatorKind.MOTOR:
            motor_accs[act.id] = _MotorAccumulator(act.id, act.instance, part)
        elif act.kind is ActuatorKind.THRUSTER:
            thruster_accs[act.id] = _ThrusterAccumulator(act.id, act.instance, part)

    table = verdict_assumption_table(ordered.assumptions, load_body(ordered.world.planet), ordered.design)
    draws = {a.key: _sample_assumption(a, n, seed) for a in table.rows}
    applied = {"ground_friction"} | {a.key for a in ordered.assumptions.assumptions if a.binding is not None}
    sampled_keys = tuple(a.key for a in table.rows if _is_random(a) and a.key in applied)

    public_dt = MAX_TIMESTEP_S if timestep_s is None else timestep_s
    tag: PlatformTag | None = None
    for i in range(n):
        sample_values = {k: v[i] for k, v in draws.items()}
        public_dt, tag = _step_sample_demands(
            ordered,
            duration_s=duration_s,
            sample_index=i,
            motor_accs=motor_accs,
            thruster_accs=thruster_accs,
            cache=cache,
            ground_friction=sample_values["ground_friction"],
            assumption_values=sample_values,
            timestep_s=timestep_s,
            controls=controls,
        )

    demands: list[ActuatorDemand] = []
    for act in ordered.design.actuators:
        if act.id in motor_accs:
            demands.append(motor_accs[act.id].to_model(n_samples=n))
        elif act.id in thruster_accs:
            demands.append(thruster_accs[act.id].to_model(n_samples=n))

    return ActuatorDemandTable(
        source_kind=DemandSourceKind.VERDICT_SAMPLES,
        planet=ordered.world.planet,
        definition_hash=project_hash(ordered),
        duration_s=duration_s,
        timestep_s=public_dt,
        seed=seed,
        n_samples=n,
        platform=tag,
        sampled_assumptions=sampled_keys,
        actuators=tuple(demands),
        labels=(
            f"몬테카를로 판정 표본 {n}개(seed={seed})에서 구동 부품별 최대 토크·추력·전력 요구를 추출했다",
        ),
    )


# ---------------------------------------------------------------------------
# Catalog spec readers & comparison helpers
# ---------------------------------------------------------------------------


def _cited_spec(part: PartDef, name: str) -> Quantity | None:
    """Return a part's spec ONLY if it carries `Badge.CITE` (V5: catalog specs are `인용`)."""
    spec = _spec_map(part).get(name)
    if spec is not None and spec.badge is Badge.CITE:
        return spec
    return None


def _motor_cited_torque_spec(part: PartDef) -> tuple[str, Quantity] | None:
    """Preferred cited motor torque capability: `continuous_torque_limit`, else `stall_torque`, else cited curve stall."""
    cont = _cited_spec(part, _SPEC_CONTINUOUS_TORQUE)
    if cont is not None:
        return (_SPEC_CONTINUOUS_TORQUE, cont)
    stall = _cited_spec(part, _SPEC_STALL_TORQUE)
    if stall is not None:
        return (_SPEC_STALL_TORQUE, stall)
    curve = next((c.curve for c in part.curves if c.name == MOTOR_CURVE), None)
    if curve is not None and curve.badge is Badge.CITE:
        return (
            "torque_speed[0]",
            Quantity(value=curve.points[0].y, unit=Unit.N_M, badge=Badge.CITE, source=curve.source),
        )
    return None


def _motor_cited_stall_torque(part: PartDef) -> tuple[str, Quantity] | None:
    stall = _cited_spec(part, _SPEC_STALL_TORQUE)
    if stall is not None:
        return (_SPEC_STALL_TORQUE, stall)
    curve = next((c.curve for c in part.curves if c.name == MOTOR_CURVE), None)
    if curve is not None and curve.badge is Badge.CITE:
        return (
            "torque_speed[0]",
            Quantity(value=curve.points[0].y, unit=Unit.N_M, badge=Badge.CITE, source=curve.source),
        )
    return None


def _motor_cited_power_spec(part: PartDef) -> tuple[str, Quantity] | None:
    """Cited motor electrical peak power [W] = cited `rated_voltage` * cited `stall_current`."""
    v = _cited_spec(part, MOTOR_RATED_VOLTAGE)
    i_s = _cited_spec(part, MOTOR_STALL_CURRENT)
    if v is not None and i_s is not None:
        return (
            "rated_voltage*stall_current",
            Quantity(
                value=_clean_zero(v.value * i_s.value),
                unit=Unit.W,
                badge=Badge.CITE,
                source=Source(
                    ref=f"{v.source.ref} (rated_voltage * stall_current = {v.value:g} V * {i_s.value:g} A)",
                    locator=i_s.source.locator or v.source.locator,
                    url=i_s.source.url or v.source.url,
                    license=i_s.source.license or v.source.license,
                ),
            ),
        )
    # Fallback: cited curve peak mechanical power T0 * omega0 / 4
    curve = next((c.curve for c in part.curves if c.name == MOTOR_CURVE), None)
    if curve is not None and curve.badge is Badge.CITE:
        p_mech = 0.25 * curve.points[0].y * curve.points[-1].x
        return (
            "torque_speed_peak_mechanical_power",
            Quantity(
                value=_clean_zero(p_mech),
                unit=Unit.W,
                badge=Badge.CITE,
                source=curve.source,
            ),
        )
    return None


def _compare_metric(
    *,
    metric: str,
    unit: Unit,
    simulated_demand: float,
    margin_factor: float,
    margin_badge: Badge,
    catalog_spec: tuple[str, Quantity] | None,
    in_shipped_catalog: bool,
    catalog_differs: bool,
) -> MetricFitCheck:
    required = _clean_zero(simulated_demand * margin_factor)
    margin_label = BADGE_LABEL_KO[margin_badge]

    if not in_shipped_catalog or catalog_differs or catalog_spec is None:
        if not in_shipped_catalog:
            note = f"카탈로그에 없는 부품이므로 인용 사양으로 충족을 입증할 수 없다 ({FULFILLMENT_STATUS_LABEL_KO['sourcing_needed']})."
        elif catalog_differs:
            note = f"부품 정의가 카탈로그 원본과 다르므로({CATALOG_DIFF_LABEL}) 원본 카탈로그 사양 충족으로 인정하지 않는다."
        else:
            note = f"인용(cite) 배지가 붙은 {metric} 카탈로그 사양이 없어 충족을 확인할 수 없다."
        return MetricFitCheck(
            metric=metric,
            unit=unit,
            simulated_demand=_clean_zero(simulated_demand),
            margin_factor=_clean_zero(margin_factor),
            margin_badge=margin_badge,
            margin_badge_label=margin_label,
            required_with_margin=required,
            catalog_spec_name=catalog_spec[0] if catalog_spec is not None else None,
            catalog_spec_value=_clean_zero(catalog_spec[1].value) if catalog_spec is not None else None,
            catalog_spec_badge=catalog_spec[1].badge if catalog_spec is not None else None,
            catalog_spec_badge_label=BADGE_LABEL_KO[catalog_spec[1].badge] if catalog_spec is not None else None,
            catalog_spec_source_ref=catalog_spec[1].source.ref if catalog_spec is not None else None,
            catalog_spec_source_locator=catalog_spec[1].source.locator if catalog_spec is not None else None,
            catalog_spec_source_url=catalog_spec[1].source.url if catalog_spec is not None else None,
            headroom_ratio=None,
            utilization_ratio=None,
            status=FulfillmentStatus.SOURCING_NEEDED,
            status_label_ko=FulfillmentStatus.SOURCING_NEEDED.label_ko,
            note=note,
        )

    spec_name, qty = catalog_spec
    cap = _clean_zero(qty.value)
    headroom = None if required == 0.0 else _clean_zero((cap - required) / required)
    utilization = None if cap == 0.0 else _clean_zero(required / cap)
    met = cap >= required
    status = FulfillmentStatus.MET if met else FulfillmentStatus.UNMET
    if met:
        note = (
            f"인용 사양 {spec_name}={cap:g} {unit.value} >= 여유 반영 요구 {required:g} {unit.value} "
            f"(시뮬 {simulated_demand:g} x 여유 계수 {margin_factor:g})."
        )
    else:
        shortfall = required - cap
        note = (
            f"인용 사양 {spec_name}={cap:g} {unit.value} < 여유 반영 요구 {required:g} {unit.value} "
            f"(부족 {shortfall:g} {unit.value})."
        )

    return MetricFitCheck(
        metric=metric,
        unit=unit,
        simulated_demand=_clean_zero(simulated_demand),
        margin_factor=_clean_zero(margin_factor),
        margin_badge=margin_badge,
        margin_badge_label=margin_label,
        required_with_margin=required,
        catalog_spec_name=spec_name,
        catalog_spec_value=cap,
        catalog_spec_badge=qty.badge,
        catalog_spec_badge_label=BADGE_LABEL_KO[qty.badge],
        catalog_spec_source_ref=qty.source.ref,
        catalog_spec_source_locator=qty.source.locator,
        catalog_spec_source_url=qty.source.url,
        headroom_ratio=headroom,
        utilization_ratio=utilization,
        status=status,
        status_label_ko=status.label_ko,
        note=note,
    )


def _delta_entry(
    *,
    name: str,
    unit: str,
    current_value: float | None,
    candidate_value: float | None,
    candidate_badge: Badge,
    note: str | None = None,
) -> ParameterDelta:
    delta: float | None = None
    rel_pct: float | None = None
    if current_value is not None and candidate_value is not None:
        delta = _clean_zero(candidate_value - current_value)
        if current_value != 0.0:
            rel_pct = _clean_zero((delta / abs(current_value)) * 100.0)
    return ParameterDelta(
        name=name,
        unit=unit,
        current_value=_clean_zero(current_value) if current_value is not None else None,
        candidate_value=_clean_zero(candidate_value) if candidate_value is not None else None,
        delta=delta,
        relative_delta_pct=rel_pct,
        candidate_badge=candidate_badge,
        candidate_badge_label=BADGE_LABEL_KO[candidate_badge],
        note=note,
    )


def _part_provenance_summary(part: PartDef) -> tuple[tuple[Badge, ...], Badge | None, tuple[str, ...], tuple[str, ...]]:
    badges: list[Badge] = []
    refs: list[str] = []
    urls: list[str] = []
    for p in part.parameters:
        badges.append(p.default.badge)
        refs.append(p.default.source.ref)
        if p.default.source.url:
            urls.append(p.default.source.url)
    for s in part.specs:
        badges.append(s.badge)
        refs.append(s.source.ref)
        if s.source.url:
            urls.append(s.source.url)
    for c in part.curves:
        badges.append(c.curve.badge)
        refs.append(c.curve.source.ref)
        if c.curve.source.url:
            urls.append(c.curve.source.url)
    if part.shape is not None:
        badges.append(part.shape.badge)
    ordered = _order_badges(badges)
    weak = weakest(ordered) if ordered else None
    return ordered, weak, tuple(dict.fromkeys(refs)), tuple(dict.fromkeys(urls))


def _motor_substitution_candidates(
    current_part: PartDef,
    *,
    required_torque_nm: float,
    required_power_w: float,
    catalog_parts: Sequence[PartDef],
) -> tuple[SubstitutionCandidate, ...]:
    """Build honest substitution candidates from safe catalog motors with full delta disclosure."""
    cur_mass = _part_nominal_mass_kg(current_part)
    cur_mc = motor_characteristics(current_part) if current_part.role is PartRole.MOTOR else None
    cur_cont = _spec_map(current_part).get(_SPEC_CONTINUOUS_TORQUE)
    cur_pow_spec = _motor_cited_power_spec(current_part)
    cur_pow = cur_pow_spec[1].value if cur_pow_spec is not None else None

    candidates: list[SubstitutionCandidate] = []
    for cand in sorted(catalog_parts, key=lambda p: p.id):
        if cand.role is not PartRole.MOTOR:
            continue
        if _is_combat_part(cand) or _is_visual_only_part(cand):
            continue
        if cand.id == current_part.id and definition_hash(cand) == definition_hash(current_part):
            continue

        cand_torque_pair = _motor_cited_torque_spec(cand)
        cand_stall_pair = _motor_cited_stall_torque(cand)
        cand_power_pair = _motor_cited_power_spec(cand)
        cand_mc = motor_characteristics(cand)
        cand_mass = _part_nominal_mass_kg(cand)
        cand_mass_param = next((p.default for p in cand.parameters if p.name == cand.mass_parameter), None)
        cand_v_spec = _spec_map(cand).get(MOTOR_RATED_VOLTAGE)

        reasons: list[str] = []
        if cand_torque_pair is None:
            reasons.append("인용(cite) 토크 사양이 없음")
        elif cand_torque_pair[1].value < required_torque_nm:
            reasons.append(
                f"인용 {cand_torque_pair[0]}={cand_torque_pair[1].value:g} N*m < 요구 {required_torque_nm:g} N*m"
            )
        if cand_power_pair is None:
            reasons.append("인용(cite) 전력 사양이 없음")
        elif cand_power_pair[1].value < required_power_w:
            reasons.append(
                f"인용 {cand_power_pair[0]}={cand_power_pair[1].value:g} W < 요구 {required_power_w:g} W"
            )

        meets = not reasons
        deltas: list[ParameterDelta] = []
        if cand_torque_pair is not None:
            cur_t_val = cur_cont.value if cur_cont is not None else (cur_mc.stall_torque if cur_mc is not None else None)
            deltas.append(
                _delta_entry(
                    name=cand_torque_pair[0],
                    unit=Unit.N_M.value,
                    current_value=cur_t_val,
                    candidate_value=cand_torque_pair[1].value,
                    candidate_badge=cand_torque_pair[1].badge,
                )
            )
        if cand_stall_pair is not None and (cand_torque_pair is None or cand_stall_pair[0] != cand_torque_pair[0]):
            deltas.append(
                _delta_entry(
                    name="stall_torque",
                    unit=Unit.N_M.value,
                    current_value=cur_mc.stall_torque if cur_mc is not None else None,
                    candidate_value=cand_stall_pair[1].value,
                    candidate_badge=cand_stall_pair[1].badge,
                )
            )
        if cand_power_pair is not None:
            deltas.append(
                _delta_entry(
                    name="rated_power",
                    unit=Unit.W.value,
                    current_value=cur_pow,
                    candidate_value=cand_power_pair[1].value,
                    candidate_badge=cand_power_pair[1].badge,
                )
            )
        if cand_v_spec is not None:
            deltas.append(
                _delta_entry(
                    name=MOTOR_RATED_VOLTAGE,
                    unit=Unit.V.value,
                    current_value=cur_mc.rated_voltage if cur_mc is not None else None,
                    candidate_value=cand_v_spec.value,
                    candidate_badge=cand_v_spec.badge,
                )
            )
        if cand_mass is not None:
            deltas.append(
                _delta_entry(
                    name="mass",
                    unit=Unit.KG.value,
                    current_value=cur_mass,
                    candidate_value=cand_mass,
                    candidate_badge=cand_mass_param.badge if cand_mass_param is not None else Badge.ESTIMATE,
                )
            )

        badges, weak, refs, urls = _part_provenance_summary(cand)
        tradeoffs = [NO_AUTO_SUBSTITUTION_NOTICE_KO]
        if cur_mc is not None and not math.isclose(cand_mc.rated_voltage, cur_mc.rated_voltage, rel_tol=1e-6):
            tradeoffs.append(
                f"{BADGE_VERIFY_TAG} 정격 전압 변화({cur_mc.rated_voltage:g} V -> {cand_mc.rated_voltage:g} V): "
                "배터리·드라이버 전압 호환 확인 필요."
            )
        if cur_mass is not None and cand_mass is not None and cand_mass > cur_mass:
            tradeoffs.append(
                f"질량 증가(+{cand_mass - cur_mass:g} kg): 교체 시 전체 질량과 판정(HW-04b) 재실행 필요."
            )

        candidates.append(
            SubstitutionCandidate(
                candidate_kind="part",
                candidate_id=cand.id,
                candidate_name=cand.name,
                role=cand.role,
                meets_requirement=meets,
                badges=badges,
                badge_labels=tuple(BADGE_LABEL_KO[b] for b in badges),
                weakest_badge=weak,
                source_refs=refs,
                source_urls=urls,
                parameter_deltas=tuple(deltas),
                why_rejected="; ".join(reasons) if reasons else None,
                tradeoff_notes=tuple(tradeoffs),
            )
        )

    # Sort: qualifying candidates first, then smallest mass delta / highest torque headroom, then id.
    candidates.sort(
        key=lambda c: (
            0 if c.meets_requirement else 1,
            next((abs(d.delta) for d in c.parameter_deltas if d.name == "mass" and d.delta is not None), math.inf),
            c.candidate_id,
        )
    )
    return tuple(candidates)


def _thruster_substitution_candidates(
    current_part: PartDef,
    *,
    required_thrust_n: float,
    required_flow_kg_s: float,
    catalog_parts: Sequence[PartDef],
) -> tuple[SubstitutionCandidate, ...]:
    """Build honest substitution candidates from safe catalog thrusters with full delta disclosure."""
    cur_mass = _part_nominal_mass_kg(current_part)
    cur_th = thruster_from_part(current_part) if current_part.role is PartRole.THRUSTER else None

    candidates: list[SubstitutionCandidate] = []
    for cand in sorted(catalog_parts, key=lambda p: p.id):
        if cand.role is not PartRole.THRUSTER:
            continue
        if _is_combat_part(cand) or _is_visual_only_part(cand):
            continue
        if cand.id == current_part.id and definition_hash(cand) == definition_hash(current_part):
            continue

        cand_thrust = _cited_spec(cand, THRUSTER_RATED_THRUST)
        cand_flow = _cited_spec(cand, THRUSTER_PROPELLANT_FLOW)
        cand_mass = _part_nominal_mass_kg(cand)
        cand_mass_spec = _spec_map(cand).get("mass")

        reasons: list[str] = []
        if cand_thrust is None:
            reasons.append("인용(cite) 추력 사양이 없음")
        elif cand_thrust.value < required_thrust_n:
            reasons.append(f"인용 rated_thrust={cand_thrust.value:g} N < 요구 {required_thrust_n:g} N")
        if cand_flow is None:
            reasons.append("인용(cite) 추진제 유량 사양이 없음")
        elif required_flow_kg_s > 0.0 and cand_flow.value < required_flow_kg_s:
            reasons.append(f"인용 propellant_flow={cand_flow.value:g} kg/s < 요구 {required_flow_kg_s:g} kg/s")

        meets = not reasons
        deltas: list[ParameterDelta] = []
        if cand_thrust is not None:
            deltas.append(
                _delta_entry(
                    name=THRUSTER_RATED_THRUST,
                    unit=Unit.N.value,
                    current_value=cur_th.rated_thrust if cur_th is not None else None,
                    candidate_value=cand_thrust.value,
                    candidate_badge=cand_thrust.badge,
                )
            )
        if cand_flow is not None:
            deltas.append(
                _delta_entry(
                    name=THRUSTER_PROPELLANT_FLOW,
                    unit=Unit.KG_PER_S.value,
                    current_value=cur_th.propellant_flow if cur_th is not None else None,
                    candidate_value=cand_flow.value,
                    candidate_badge=cand_flow.badge,
                )
            )
        if cand_mass is not None:
            deltas.append(
                _delta_entry(
                    name="mass",
                    unit=Unit.KG.value,
                    current_value=cur_mass,
                    candidate_value=cand_mass,
                    candidate_badge=cand_mass_spec.badge if cand_mass_spec is not None else Badge.ESTIMATE,
                )
            )

        badges, weak, refs, urls = _part_provenance_summary(cand)
        tradeoffs = [NO_AUTO_SUBSTITUTION_NOTICE_KO]
        if cur_mass is not None and cand_mass is not None and cand_mass > cur_mass:
            tradeoffs.append(f"질량 증가(+{cand_mass - cur_mass:g} kg): 교체 시 질량 및 궤적 재판정 필요.")

        candidates.append(
            SubstitutionCandidate(
                candidate_kind="part",
                candidate_id=cand.id,
                candidate_name=cand.name,
                role=cand.role,
                meets_requirement=meets,
                badges=badges,
                badge_labels=tuple(BADGE_LABEL_KO[b] for b in badges),
                weakest_badge=weak,
                source_refs=refs,
                source_urls=urls,
                parameter_deltas=tuple(deltas),
                why_rejected="; ".join(reasons) if reasons else None,
                tradeoff_notes=tuple(tradeoffs),
            )
        )

    candidates.sort(
        key=lambda c: (
            0 if c.meets_requirement else 1,
            next((abs(d.delta) for d in c.parameter_deltas if d.name == THRUSTER_RATED_THRUST and d.delta is not None), math.inf),
            c.candidate_id,
        )
    )
    return tuple(candidates)


def _general_part_substitution_candidates(
    current_part: PartDef,
    catalog_parts: Sequence[PartDef],
) -> tuple[SubstitutionCandidate, ...]:
    """Suggest same-role (or structural) catalog parts for custom/modified non-actuator parts without auto-swapping."""
    cur_mass = _part_nominal_mass_kg(current_part)
    cur_params = {p.name: p.default.value for p in current_part.parameters}
    candidates: list[SubstitutionCandidate] = []
    for cand in sorted(catalog_parts, key=lambda p: p.id):
        if _is_combat_part(cand) or _is_visual_only_part(cand):
            continue
        if cand.role != current_part.role:
            continue
        if cand.id == current_part.id and definition_hash(cand) == definition_hash(current_part):
            continue
        # For role-less structural parts, only propose catalog parts sharing at least one parameter name or identical ID.
        cand_param_names = {p.name for p in cand.parameters}
        if current_part.role is None and cand.id != current_part.id and not (set(cur_params) & cand_param_names):
            continue

        deltas: list[ParameterDelta] = []
        cand_mass = _part_nominal_mass_kg(cand)
        if cand_mass is not None or cur_mass is not None:
            mass_p = next((p.default for p in cand.parameters if p.name == cand.mass_parameter), None)
            deltas.append(
                _delta_entry(
                    name="mass",
                    unit=Unit.KG.value,
                    current_value=cur_mass,
                    candidate_value=cand_mass,
                    candidate_badge=mass_p.badge if mass_p is not None else Badge.DEFAULT,
                )
            )
        for pdef in sorted(cand.parameters, key=lambda p: p.name):
            if pdef.name == cand.mass_parameter:
                continue
            deltas.append(
                _delta_entry(
                    name=pdef.name,
                    unit=pdef.unit.value,
                    current_value=cur_params.get(pdef.name),
                    candidate_value=pdef.default.value,
                    candidate_badge=pdef.default.badge,
                )
            )
        for sp in sorted(cand.specs, key=lambda s: s.name):
            cur_sp = _spec_map(current_part).get(sp.name)
            deltas.append(
                _delta_entry(
                    name=sp.name,
                    unit=sp.unit.value,
                    current_value=cur_sp.value if cur_sp is not None else None,
                    candidate_value=sp.value,
                    candidate_badge=sp.badge,
                )
            )

        badges, weak, refs, urls = _part_provenance_summary(cand)
        same_id = cand.id == current_part.id
        candidates.append(
            SubstitutionCandidate(
                candidate_kind="part",
                candidate_id=cand.id,
                candidate_name=cand.name,
                role=cand.role,
                meets_requirement=same_id,
                badges=badges,
                badge_labels=tuple(BADGE_LABEL_KO[b] for b in badges),
                weakest_badge=weak,
                source_refs=refs,
                source_urls=urls,
                parameter_deltas=tuple(deltas),
                why_rejected=None if same_id else f"{BADGE_VERIFY_TAG} 형상·스냅·하중 호환성 수동 검증 필요",
                tradeoff_notes=(NO_AUTO_SUBSTITUTION_NOTICE_KO,),
            )
        )
    return tuple(candidates)


def _material_substitution_candidates(current_mat: Material) -> tuple[SubstitutionCandidate, ...]:
    """Suggest shipped catalog materials for a custom/modified material with honest density/modulus deltas.

    Per `material_catalog.py` (#481), strengths have mixed bases (typical vs specified minimum) and are NOT
    used to rank materials; we disclose density and elastic modulus deltas and attach `MIXED_STRENGTH_BASIS_NOTE_KO`.
    """
    catalog = load_material_catalog()
    candidates: list[SubstitutionCandidate] = []
    for entry in catalog.entries:
        cand = entry.material
        if cand.id == current_mat.id and definition_hash(cand) == definition_hash(current_mat):
            continue
        deltas = (
            _delta_entry(
                name="density",
                unit=Unit.KG_PER_M3.value,
                current_value=current_mat.density.value,
                candidate_value=cand.density.value,
                candidate_badge=cand.density.badge,
            ),
            _delta_entry(
                name="elastic_modulus",
                unit=Unit.PA.value,
                current_value=current_mat.elastic_modulus.value,
                candidate_value=cand.elastic_modulus.value,
                candidate_badge=cand.elastic_modulus.badge,
            ),
            _delta_entry(
                name="friction",
                unit=Unit.ONE.value,
                current_value=current_mat.friction.value,
                candidate_value=cand.friction.value,
                candidate_badge=cand.friction.badge,
                note="강철 대비 건조 동마찰계수 근사치(비교 척도 아님)",
            ),
        )
        badges = _order_badges((cand.density.badge, cand.yield_strength.badge, cand.elastic_modulus.badge, cand.friction.badge))
        refs = tuple(
            dict.fromkeys(
                q.source.ref for q in (cand.density, cand.yield_strength, cand.elastic_modulus, cand.friction)
            )
        )
        urls = tuple(
            dict.fromkeys(
                q.source.url
                for q in (cand.density, cand.yield_strength, cand.elastic_modulus, cand.friction)
                if q.source.url
            )
        )
        density_diff_pct = abs(cand.density.value - current_mat.density.value) / current_mat.density.value * 100.0
        within_density = density_diff_pct <= 25.0
        candidates.append(
            SubstitutionCandidate(
                candidate_kind="material",
                candidate_id=cand.id,
                candidate_name=cand.name,
                role=None,
                meets_requirement=within_density,
                badges=badges,
                badge_labels=tuple(BADGE_LABEL_KO[b] for b in badges),
                weakest_badge=weakest(badges),
                source_refs=refs,
                source_urls=urls,
                parameter_deltas=deltas,
                why_rejected=None if within_density else f"밀도 차이 {density_diff_pct:.1f}% (> 25%)",
                tradeoff_notes=(NO_AUTO_SUBSTITUTION_NOTICE_KO, MIXED_STRENGTH_BASIS_NOTE_KO),
            )
        )
    candidates.sort(
        key=lambda c: (
            0 if c.meets_requirement else 1,
            next((abs(d.delta) for d in c.parameter_deltas if d.name == "density" and d.delta is not None), math.inf),
            c.candidate_id,
        )
    )
    return tuple(candidates)


# ---------------------------------------------------------------------------
# Main evaluation entry point
# ---------------------------------------------------------------------------


def _evaluate_one_actuator(
    *,
    actuator_id: str,
    kind: ActuatorKind,
    instance_id: str,
    part: PartDef,
    demand: ActuatorDemand | None,
    in_shipped_catalog: bool,
    catalog_differs: bool,
    catalog_part: PartDef | None,
    catalog_parts: Sequence[PartDef],
    margin_factor: float,
    margin_badge: Badge,
) -> ActuatorFitResult:
    spec_part = catalog_part if (in_shipped_catalog and not catalog_differs and catalog_part is not None) else part
    checks: list[MetricFitCheck] = []
    notes: list[str] = []

    if demand is None:
        return ActuatorFitResult(
            actuator_id=actuator_id,
            kind=kind,
            instance_id=instance_id,
            part_id=part.id,
            part_name=part.name,
            in_shipped_catalog=in_shipped_catalog,
            catalog_differs=catalog_differs,
            status=FulfillmentStatus.SOURCING_NEEDED,
            status_label_ko=FulfillmentStatus.SOURCING_NEEDED.label_ko,
            margin_factor=_clean_zero(margin_factor),
            margin_badge=margin_badge,
            checks=(),
            candidates=(),
            summary=f"{actuator_id} ({part.id}): 시뮬레이션 요구 표본이 제공되지 않아 충족도를 판정할 수 없다 (조달 필요).",
            notes=(f"{BADGE_VERIFY_TAG} 판정 표본 또는 시뮬 실행으로 요구 토크·추력·전력을 먼저 추출해야 한다.",),
        )

    candidates: tuple[SubstitutionCandidate, ...] = ()

    if kind is ActuatorKind.MOTOR:
        sim_torque = max(
            demand.peak_torque_nm.value if demand.peak_torque_nm is not None else 0.0,
            demand.peak_commanded_torque_nm.value if demand.peak_commanded_torque_nm is not None else 0.0,
        )
        sim_power = demand.peak_power_w.value if demand.peak_power_w is not None else 0.0

        torque_spec = _motor_cited_torque_spec(spec_part)
        power_spec = _motor_cited_power_spec(spec_part)

        torque_check = _compare_metric(
            metric="torque",
            unit=Unit.N_M,
            simulated_demand=sim_torque,
            margin_factor=margin_factor,
            margin_badge=margin_badge,
            catalog_spec=torque_spec,
            in_shipped_catalog=in_shipped_catalog,
            catalog_differs=catalog_differs,
        )
        power_check = _compare_metric(
            metric="power",
            unit=Unit.W,
            simulated_demand=sim_power,
            margin_factor=margin_factor,
            margin_badge=margin_badge,
            catalog_spec=power_spec,
            in_shipped_catalog=in_shipped_catalog,
            catalog_differs=catalog_differs,
        )
        checks.extend([torque_check, power_check])

        # Also disclose stall-torque peak check when continuous_torque_limit was the primary check.
        stall_spec = _motor_cited_stall_torque(spec_part)
        if stall_spec is not None and (torque_spec is None or stall_spec[0] != torque_spec[0]):
            checks.append(
                _compare_metric(
                    metric="peak_stall_torque",
                    unit=Unit.N_M,
                    simulated_demand=sim_torque,
                    margin_factor=margin_factor,
                    margin_badge=margin_badge,
                    catalog_spec=stall_spec,
                    in_shipped_catalog=in_shipped_catalog,
                    catalog_differs=catalog_differs,
                )
            )

        if any(c.status is FulfillmentStatus.UNMET for c in checks):
            status = FulfillmentStatus.UNMET
        elif any(c.status is FulfillmentStatus.SOURCING_NEEDED for c in checks):
            status = FulfillmentStatus.SOURCING_NEEDED
        else:
            status = FulfillmentStatus.MET

        if status is not FulfillmentStatus.MET:
            candidates = _motor_substitution_candidates(
                part,
                required_torque_nm=torque_check.required_with_margin,
                required_power_w=power_check.required_with_margin,
                catalog_parts=catalog_parts,
            )
            if not any(c.meets_requirement for c in candidates):
                notes.append(
                    f"{BADGE_VERIFY_TAG} 현재 카탈로그 모터 중 여유 반영 요구(토크 {torque_check.required_with_margin:g} N*m, "
                    f"전력 {power_check.required_with_margin:g} W)를 모두 충족하는 항목이 없어 외부 조달이 필요하다."
                )

    else:  # ActuatorKind.THRUSTER
        sim_thrust = max(
            demand.peak_thrust_n.value if demand.peak_thrust_n is not None else 0.0,
            demand.peak_requested_thrust_n.value if demand.peak_requested_thrust_n is not None else 0.0,
        )
        sim_flow = demand.peak_propellant_flow_kg_s.value if demand.peak_propellant_flow_kg_s is not None else 0.0

        thrust_spec = _cited_spec(spec_part, THRUSTER_RATED_THRUST)
        flow_spec = _cited_spec(spec_part, THRUSTER_PROPELLANT_FLOW)

        thrust_check = _compare_metric(
            metric="thrust",
            unit=Unit.N,
            simulated_demand=sim_thrust,
            margin_factor=margin_factor,
            margin_badge=margin_badge,
            catalog_spec=(THRUSTER_RATED_THRUST, thrust_spec) if thrust_spec is not None else None,
            in_shipped_catalog=in_shipped_catalog,
            catalog_differs=catalog_differs,
        )
        flow_check = _compare_metric(
            metric="propellant_flow",
            unit=Unit.KG_PER_S,
            simulated_demand=sim_flow,
            margin_factor=margin_factor,
            margin_badge=margin_badge,
            catalog_spec=(THRUSTER_PROPELLANT_FLOW, flow_spec) if flow_spec is not None else None,
            in_shipped_catalog=in_shipped_catalog,
            catalog_differs=catalog_differs,
        )
        checks.extend([thrust_check, flow_check])

        # Cross-check required thrust against the cited cold-gas thruster catalog range (`thruster_catalog.json`).
        cited_range = [q.value for q in catalog_thrusts()]
        max_catalog_thrust = max(cited_range) if cited_range else 0.0
        if thrust_check.required_with_margin > max_catalog_thrust:
            notes.append(
                f"{BADGE_VERIFY_TAG} 여유 반영 요구 추력({thrust_check.required_with_margin:g} N)이 "
                f"인용 냉가스 추력기 카탈로그 최대치({max_catalog_thrust:g} N)를 초과한다."
            )

        if any(c.status is FulfillmentStatus.UNMET for c in checks):
            status = FulfillmentStatus.UNMET
        elif any(c.status is FulfillmentStatus.SOURCING_NEEDED for c in checks):
            status = FulfillmentStatus.SOURCING_NEEDED
        else:
            status = FulfillmentStatus.MET

        if status is not FulfillmentStatus.MET:
            candidates = _thruster_substitution_candidates(
                part,
                required_thrust_n=thrust_check.required_with_margin,
                required_flow_kg_s=flow_check.required_with_margin,
                catalog_parts=catalog_parts,
            )

    summary = (
        f"{actuator_id} ({part.id}): {status.label_ko} — "
        + ", ".join(
            f"{c.metric} 요구 {c.required_with_margin:g} {c.unit.value} vs "
            + (
                f"카탈로그 {c.catalog_spec_value:g} {c.unit.value}"
                if c.catalog_spec_value is not None
                else "카탈로그 사양 없음"
            )
            for c in checks
        )
    )
    return ActuatorFitResult(
        actuator_id=actuator_id,
        kind=kind,
        instance_id=instance_id,
        part_id=part.id,
        part_name=part.name,
        in_shipped_catalog=in_shipped_catalog,
        catalog_differs=catalog_differs,
        status=status,
        status_label_ko=status.label_ko,
        margin_factor=_clean_zero(margin_factor),
        margin_badge=margin_badge,
        checks=tuple(checks),
        candidates=candidates,
        summary=summary,
        notes=tuple(notes),
    )


def evaluate_catalog_fulfillment(
    project: Project,
    *,
    demands: ActuatorDemandTable | Sequence[ActuatorDemand] | None = None,
    duration_s: float | None = None,
    n_samples: int | None = None,
    seed: int = 0,
    margin_factor: float = DEFAULT_MARGIN_FACTOR,
    margin_badge: Badge | None = None,
    margin_source_ref: str | None = None,
    catalog_parts: Sequence[PartDef] | None = None,
    library_dir: Path | None = None,
    cache: PartCache | None = None,
    timestep_s: float | None = None,
    controls: Sequence[RecordedControl] = (),
) -> CatalogFulfillmentReport:
    """Evaluate catalog fulfillment, gap breakdown, and honest substitution candidates for `project`.

    - Never mutates `project` and never auto-substitutes parts or materials.
    - Unconditionally excludes combat (`game_only` / launcher / projectile / armor) and `visual_only` parts.
    - When `demands` is omitted and `project.design.actuators` is non-empty:
      * if `duration_s` is given and `n_samples` is given, extracts Monte Carlo verdict sample demands
        via `extract_verdict_actuator_demands`;
      * if `duration_s` is given without `n_samples`, runs one deterministic `extract_actuator_demands`;
      * if neither `demands` nor `duration_s` is given, actuators cannot be verified against simulation
        and are marked `FulfillmentStatus.SOURCING_NEEDED` with an honest note.
    """
    require_complete(project, BlockedOperation.COMPILE)

    if not (isinstance(margin_factor, (int, float)) and not isinstance(margin_factor, bool)):
        raise CatalogFulfillmentError(f"margin_factor must be a positive finite number, got {margin_factor!r}")
    margin_factor_f = float(margin_factor)
    if not (math.isfinite(margin_factor_f) and margin_factor_f > 0.0):
        raise CatalogFulfillmentError(f"margin_factor must be finite and > 0, got {margin_factor!r}")

    if margin_badge is None:
        resolved_margin_badge = (
            Badge.DEFAULT if math.isclose(margin_factor_f, DEFAULT_MARGIN_FACTOR, rel_tol=0.0, abs_tol=1e-12) else Badge.DECLARED
        )
    else:
        if margin_badge not in (Badge.DEFAULT, Badge.DECLARED, Badge.CITE):
            raise CatalogFulfillmentError(
                f"margin_badge must be default, declared, or cite, got {margin_badge.value!r}"
            )
        resolved_margin_badge = margin_badge

    resolved_margin_ref = margin_source_ref or (
        DEFAULT_MARGIN_SOURCE_REF
        if resolved_margin_badge is Badge.DEFAULT
        else f"Caller-specified actuator sizing margin factor ({margin_factor_f:g}x)"
    )

    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design

    # Partition instances into exportable vs. excluded (combat safety line + visual-only)
    parts_by_id: dict[str, PartDef] = {p.id: p for p in design.parts}
    materials_by_id: dict[str, Material] = {m.id: m for m in design.materials}
    instances_by_id: dict[str, Instance] = {i.id: i for i in design.instances}

    combat_insts_by_part: dict[str, list[str]] = defaultdict(list)
    visual_insts_by_part: dict[str, list[str]] = defaultdict(list)
    exportable_instances: list[Instance] = []

    for inst in design.instances:
        part = parts_by_id[inst.part]
        if _is_combat_part(part):
            combat_insts_by_part[part.id].append(inst.id)
        elif _is_visual_only_part(part):
            visual_insts_by_part[part.id].append(inst.id)
        else:
            exportable_instances.append(inst)

    # Also catch uninstantiated combat/visual-only part defs in design.parts so nothing slips silently
    for part in design.parts:
        if _is_combat_part(part) and part.id not in combat_insts_by_part:
            combat_insts_by_part[part.id] = []
        elif _is_visual_only_part(part) and part.id not in visual_insts_by_part:
            visual_insts_by_part[part.id] = []

    excluded_combat = tuple(
        ExcludedPartRecord(
            part_id=pid,
            part_name=parts_by_id[pid].name,
            instance_ids=tuple(sorted(combat_insts_by_part[pid])),
            export_policy=_part_export_policy(parts_by_id[pid]),
            exclusion_reason=ExclusionReason.COMBAT_GAME_ONLY,
            notice=COMBAT_EXCLUSION_NOTICE_KO,
        )
        for pid in sorted(combat_insts_by_part)
    )
    excluded_visual = tuple(
        ExcludedPartRecord(
            part_id=pid,
            part_name=parts_by_id[pid].name,
            instance_ids=tuple(sorted(visual_insts_by_part[pid])),
            export_policy=_part_export_policy(parts_by_id[pid]),
            exclusion_reason=ExclusionReason.VISUAL_ONLY,
            notice=VISUAL_ONLY_EXCLUSION_NOTICE_KO,
        )
        for pid in sorted(visual_insts_by_part)
    )
    excluded_part_ids = {r.part_id for r in excluded_combat} | {r.part_id for r in excluded_visual}

    # Build catalog index (shipped library + any caller-provided safe catalog parts)
    base_dir = library_dir if library_dir is not None else LIBRARY_DIR
    shipped_parts = library_parts(base_dir)
    all_catalog_by_id: dict[str, PartDef] = {}
    for cp in shipped_parts:
        if not _is_combat_part(cp) and not _is_visual_only_part(cp):
            all_catalog_by_id[cp.id] = cp
    if catalog_parts is not None:
        for cp in catalog_parts:
            if not _is_combat_part(cp) and not _is_visual_only_part(cp):
                all_catalog_by_id[cp.id] = cp

    safe_catalog_tuple = tuple(all_catalog_by_id[k] for k in sorted(all_catalog_by_id))
    cat_hashes: dict[tuple[str, str], str] = {
        ("part", p.id): definition_hash(p) for p in safe_catalog_tuple
    }
    part_diff_ids = {d.id for d in catalog_differences(ordered, cat_hashes) if d.kind == "part"}

    mat_hashes = material_catalog_hashes()
    mat_catalog_ids = {e.material.id for e in load_material_catalog().entries}
    mat_diff_ids = {d.id for d in catalog_differences(ordered, mat_hashes) if d.kind == "material"}

    # Obtain or normalize actuator demands
    exportable_actuators = [
        a for a in design.actuators if instances_by_id[a.instance].part not in excluded_part_ids
    ]
    demand_table: ActuatorDemandTable | None = None
    demand_by_actuator: dict[str, ActuatorDemand] = {}
    demand_source = DemandSourceKind.PROVIDED

    if isinstance(demands, ActuatorDemandTable):
        demand_table = demands
        demand_source = demands.source_kind
        demand_by_actuator = {d.actuator_id: d for d in demands.actuators}
    elif demands is not None:
        demand_list = tuple(demands)
        demand_by_actuator = {d.actuator_id: d for d in demand_list}
        demand_source = DemandSourceKind.PROVIDED
        demand_table = ActuatorDemandTable(
            source_kind=DemandSourceKind.PROVIDED,
            planet=ordered.world.planet,
            definition_hash=digest,
            duration_s=0.0,
            timestep_s=MAX_TIMESTEP_S,
            seed=seed,
            n_samples=max((d.n_samples for d in demand_list), default=1),
            actuators=demand_list,
            labels=("호출자가 제공한 시뮬레이션 구동 요구 표본(시뮬 배지)을 사용했다",),
        )
    elif duration_s is not None and exportable_actuators:
        if n_samples is not None:
            demand_table = extract_verdict_actuator_demands(
                ordered,
                n=n_samples,
                seed=seed,
                duration_s=duration_s,
                cache=cache,
                timestep_s=timestep_s,
                controls=controls,
            )
            demand_source = DemandSourceKind.VERDICT_SAMPLES
        else:
            demand_table = extract_actuator_demands(
                ordered,
                duration_s=duration_s,
                seed=seed,
                cache=cache,
                timestep_s=timestep_s,
                controls=controls,
            )
            demand_source = DemandSourceKind.SINGLE_RUN
        demand_by_actuator = {d.actuator_id: d for d in demand_table.actuators}

    # Evaluate each exportable actuator
    actuator_results: list[ActuatorFitResult] = []
    actuator_results_by_inst: dict[str, list[ActuatorFitResult]] = defaultdict(list)

    for act in exportable_actuators:
        part = parts_by_id[instances_by_id[act.instance].part]
        in_cat = part.id in all_catalog_by_id
        differs = part.id in part_diff_ids
        fit = _evaluate_one_actuator(
            actuator_id=act.id,
            kind=act.kind,
            instance_id=act.instance,
            part=part,
            demand=demand_by_actuator.get(act.id),
            in_shipped_catalog=in_cat,
            catalog_differs=differs,
            catalog_part=all_catalog_by_id.get(part.id),
            catalog_parts=safe_catalog_tuple,
            margin_factor=margin_factor_f,
            margin_badge=resolved_margin_badge,
        )
        actuator_results.append(fit)
        actuator_results_by_inst[act.instance].append(fit)

    # Group exportable instances into BOM lines (matching kit/bom.py grouping rules)
    groups: dict[tuple, list[Instance]] = defaultdict(list)
    for inst in exportable_instances:
        part = parts_by_id[inst.part]
        overrides = {p.name: p for p in inst.parameters}
        param_sig = tuple(
            (pdef.name, repr(_clean_zero(overrides.get(pdef.name, pdef.default).value)), pdef.unit.value)
            for pdef in sorted(part.parameters, key=lambda p: p.name)
        )
        groups[(part.id, inst.material or "", param_sig)].append(inst)

    part_line_rows: list[PartLineFulfillment] = []
    gaps: list[CatalogGapItem] = []
    line_counter: dict[str, int] = defaultdict(int)

    for key in sorted(groups.keys()):
        insts = sorted(groups[key], key=lambda i: i.id)
        first = insts[0]
        part = parts_by_id[first.part]
        line_counter[part.id] += 1
        line_id = f"part:{part.id}:{line_counter[part.id]}"
        inst_ids = tuple(i.id for i in insts)

        in_cat = part.id in all_catalog_by_id
        differs = part.id in part_diff_ids
        mat_in_cat = first.material is None or first.material in mat_catalog_ids
        mat_differs = first.material is not None and first.material in mat_diff_ids

        # Collect badges for this line
        line_badges: list[Badge] = []
        overrides = {p.name: p for p in first.parameters}
        for pdef in part.parameters:
            line_badges.append(overrides.get(pdef.name, pdef.default).badge)
        for sp in part.specs:
            line_badges.append(sp.badge)
        if part.shape is not None:
            line_badges.append(part.shape.badge)
        if first.material is not None and first.material in materials_by_id:
            line_badges.append(materials_by_id[first.material].density.badge)
        ordered_badges = _order_badges(line_badges)
        weak = weakest(ordered_badges) if ordered_badges else None

        # Gather any actuator fit results attached to instances in this line
        line_acts: list[ActuatorFitResult] = []
        for iid in inst_ids:
            line_acts.extend(actuator_results_by_inst.get(iid, ()))
        line_act_ids = tuple(a.actuator_id for a in line_acts)

        line_gaps: list[GapKind] = []
        tags: list[str] = [BADGE_LABEL_KO[b] for b in ordered_badges]

        if not in_cat:
            line_gaps.append(GapKind.MISSING_FROM_CATALOG)
            tags.append(CUSTOM_PART_LABEL)
        elif differs:
            line_gaps.append(GapKind.CATALOG_MODIFIED)
            tags.append(CATALOG_DIFF_LABEL)

        # Check actuator compliance for this part line
        has_unmet_act = any(a.status is FulfillmentStatus.UNMET for a in line_acts)
        has_sourcing_act = any(a.status is FulfillmentStatus.SOURCING_NEEDED for a in line_acts)
        if has_unmet_act:
            line_gaps.append(GapKind.SPEC_UNMET)
        elif has_sourcing_act and in_cat and not differs:
            line_gaps.append(GapKind.MISSING_CITED_SPEC)

        # Determine final line status
        if has_unmet_act:
            line_status = FulfillmentStatus.UNMET
        elif not in_cat or differs or has_sourcing_act or not mat_in_cat or mat_differs:
            line_status = FulfillmentStatus.SOURCING_NEEDED
        else:
            line_status = FulfillmentStatus.MET

        tags.append(line_status.label_ko)

        # Attach substitution candidates (reuse actuator candidates if actuator line, else general part candidates)
        line_candidates: tuple[SubstitutionCandidate, ...] = ()
        if line_status is not FulfillmentStatus.MET:
            if line_acts:
                seen_cand: dict[str, SubstitutionCandidate] = {}
                for a in line_acts:
                    for c in a.candidates:
                        if c.candidate_id not in seen_cand:
                            seen_cand[c.candidate_id] = c
                line_candidates = tuple(seen_cand.values())
            else:
                line_candidates = _general_part_substitution_candidates(part, safe_catalog_tuple)

        cat_badge: Badge | None = None
        if in_cat and not differs:
            cat_badges, _, _, _ = _part_provenance_summary(all_catalog_by_id[part.id])
            if Badge.CITE in cat_badges:
                cat_badge = Badge.CITE
            elif cat_badges:
                cat_badge = cat_badges[0]

        if line_status is FulfillmentStatus.MET:
            note = f"카탈로그 일치 ({part.id})" + (" 및 구동 요구 충족." if line_acts else ".")
        elif line_status is FulfillmentStatus.UNMET:
            note = "시뮬 요구(여유 계수 포함)가 카탈로그 인용 사양을 초과함 (미충족)."
        else:
            reasons_txt: list[str] = []
            if not in_cat:
                reasons_txt.append("카탈로그에 없는 사용자 정의 부품")
            elif differs:
                reasons_txt.append("카탈로그 원본과 정의가 다름")
            if has_sourcing_act:
                reasons_txt.append("구동 요구 검증용 인용 사양 또는 표본 부족")
            if not mat_in_cat or mat_differs:
                reasons_txt.append(f"재료({first.material}) 카탈로그 미일치")
            note = "; ".join(reasons_txt) + " (조달 필요)."

        part_line_rows.append(
            PartLineFulfillment(
                line_id=line_id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                quantity=len(inst_ids),
                instance_ids=inst_ids,
                material_id=first.material,
                in_shipped_catalog=in_cat,
                catalog_differs=differs,
                status=line_status,
                status_label_ko=line_status.label_ko,
                catalog_badge=cat_badge,
                input_badges=ordered_badges,
                weakest_badge=weak,
                actuator_ids=line_act_ids,
                gap_kinds=tuple(dict.fromkeys(line_gaps)),
                candidates=line_candidates,
                status_tags=tuple(dict.fromkeys(tags)),
                note=note,
            )
        )

        if line_status is not FulfillmentStatus.MET:
            primary_gap = line_gaps[0] if line_gaps else GapKind.MISSING_FROM_CATALOG
            gaps.append(
                CatalogGapItem(
                    gap_id=f"gap:{line_id}",
                    subject_kind="part_line",
                    subject_id=line_id,
                    part_or_material_id=part.id,
                    name=part.name,
                    gap_kind=primary_gap,
                    status=line_status,
                    status_label_ko=line_status.label_ko,
                    reason=note,
                    candidate_count=len(line_candidates),
                    qualifying_candidate_count=sum(1 for c in line_candidates if c.meets_requirement),
                    status_tags=tuple(dict.fromkeys(tags)),
                )
            )

    # Record dedicated actuator gaps when an actuator is unmet or needs sourcing
    for fit in actuator_results:
        if fit.status is FulfillmentStatus.MET:
            continue
        gap_kind = (
            GapKind.SPEC_UNMET
            if fit.status is FulfillmentStatus.UNMET
            else (
                GapKind.MISSING_FROM_CATALOG
                if not fit.in_shipped_catalog
                else (GapKind.CATALOG_MODIFIED if fit.catalog_differs else GapKind.MISSING_CITED_SPEC)
            )
        )
        gaps.append(
            CatalogGapItem(
                gap_id=f"gap:actuator:{fit.actuator_id}",
                subject_kind="actuator",
                subject_id=fit.actuator_id,
                part_or_material_id=fit.part_id,
                name=fit.part_name,
                gap_kind=gap_kind,
                status=fit.status,
                status_label_ko=fit.status_label_ko,
                reason=fit.summary,
                candidate_count=len(fit.candidates),
                qualifying_candidate_count=sum(1 for c in fit.candidates if c.meets_requirement),
                status_tags=(fit.status_label_ko, BADGE_LABEL_KO[Badge.SIM], BADGE_LABEL_KO[resolved_margin_badge]),
            )
        )

    # Evaluate materials used by exportable instances
    used_material_ids = sorted(
        {inst.material for inst in exportable_instances if inst.material is not None and inst.material in materials_by_id}
    )
    material_rows: list[MaterialFulfillmentRow] = []
    for mid in used_material_ids:
        mat = materials_by_id[mid]
        in_cat = mid in mat_catalog_ids
        differs = mid in mat_diff_ids
        m_gaps: list[GapKind] = []
        m_tags = [BADGE_LABEL_KO[mat.density.badge]]
        if not in_cat:
            m_gaps.append(GapKind.MISSING_FROM_CATALOG)
            m_tags.append(CUSTOM_PART_LABEL)
            m_status = FulfillmentStatus.SOURCING_NEEDED
            m_note = f"재료 {mid!r}가 카탈로그(material_catalog.json)에 없음 (조달 필요)."
        elif differs:
            m_gaps.append(GapKind.CATALOG_MODIFIED)
            m_tags.append(CATALOG_DIFF_LABEL)
            m_status = FulfillmentStatus.SOURCING_NEEDED
            m_note = f"재료 {mid!r}의 물성이 카탈로그 원본과 다름 (조달 필요)."
        else:
            m_status = FulfillmentStatus.MET
            m_note = f"재료 카탈로그 일치 ({mid}, 인용 물성)."
        m_tags.append(m_status.label_ko)

        mat_cands = () if m_status is FulfillmentStatus.MET else _material_substitution_candidates(mat)
        material_rows.append(
            MaterialFulfillmentRow(
                material_id=mat.id,
                material_name=mat.name,
                in_material_catalog=in_cat,
                catalog_differs=differs,
                status=m_status,
                status_label_ko=m_status.label_ko,
                density_kg_m3=_clean_zero(mat.density.value),
                density_badge=mat.density.badge,
                density_source_ref=mat.density.source.ref,
                gap_kinds=tuple(m_gaps),
                candidates=mat_cands,
                status_tags=tuple(dict.fromkeys(m_tags)),
                note=m_note,
            )
        )
        if m_status is not FulfillmentStatus.MET:
            gaps.append(
                CatalogGapItem(
                    gap_id=f"gap:material:{mat.id}",
                    subject_kind="material",
                    subject_id=mat.id,
                    part_or_material_id=mat.id,
                    name=mat.name,
                    gap_kind=m_gaps[0],
                    status=m_status,
                    status_label_ko=m_status.label_ko,
                    reason=m_note,
                    candidate_count=len(mat_cands),
                    qualifying_candidate_count=sum(1 for c in mat_cands if c.meets_requirement),
                    status_tags=tuple(dict.fromkeys(m_tags)),
                )
            )

    # Summary ratios
    total_lines = len(part_line_rows)
    met_lines = sum(1 for r in part_line_rows if r.status is FulfillmentStatus.MET)
    unmet_lines = sum(1 for r in part_line_rows if r.status is FulfillmentStatus.UNMET)
    sourcing_lines = sum(1 for r in part_line_rows if r.status is FulfillmentStatus.SOURCING_NEEDED)
    line_ratio = _clean_zero(met_lines / total_lines) if total_lines > 0 else 0.0
    line_ratio_text = f"{met_lines}/{total_lines}"

    total_acts = len(actuator_results)
    met_acts = sum(1 for a in actuator_results if a.status is FulfillmentStatus.MET)
    unmet_acts = sum(1 for a in actuator_results if a.status is FulfillmentStatus.UNMET)
    sourcing_acts = sum(1 for a in actuator_results if a.status is FulfillmentStatus.SOURCING_NEEDED)
    act_ratio = _clean_zero(met_acts / total_acts) if total_acts > 0 else 0.0

    total_mats = len(material_rows)
    met_mats = sum(1 for m in material_rows if m.status is FulfillmentStatus.MET)
    sourcing_mats = total_mats - met_mats

    headline = (
        f"카탈로그 충족도: 부품 {line_ratio_text}줄 충족 "
        f"(미충족 {unmet_lines}줄, 조달 필요 {sourcing_lines}줄; "
        f"구동 부품 {met_acts}/{total_acts} 충족, 여유 계수 {margin_factor_f:g}x [{BADGE_LABEL_KO[resolved_margin_badge]}])"
    )
    if excluded_combat:
        headline += f" · 대결 부품 {len(excluded_combat)}건 제외(안전선)"

    summary = FulfillmentSummary(
        total_part_lines=total_lines,
        met_part_lines=met_lines,
        unmet_part_lines=unmet_lines,
        sourcing_needed_part_lines=sourcing_lines,
        part_line_fulfillment_ratio=line_ratio,
        part_line_ratio_text=line_ratio_text,
        total_actuators=total_acts,
        met_actuators=met_acts,
        unmet_actuators=unmet_acts,
        sourcing_needed_actuators=sourcing_acts,
        actuator_fulfillment_ratio=act_ratio,
        total_materials=total_mats,
        met_materials=met_mats,
        sourcing_needed_materials=sourcing_mats,
        excluded_combat_part_count=len(excluded_combat),
        excluded_visual_only_part_count=len(excluded_visual),
        gap_count=len(gaps),
        headline=headline,
    )

    labels: list[str] = [
        f"요구값: {BADGE_LABEL_KO[Badge.SIM]} · 카탈로그 사양: {BADGE_LABEL_KO[Badge.CITE]} · "
        f"여유 계수({margin_factor_f:g}x): {BADGE_LABEL_KO[resolved_margin_badge]}",
        NO_AUTO_SUBSTITUTION_NOTICE_KO,
    ]
    if excluded_combat:
        labels.append(COMBAT_EXCLUSION_NOTICE_KO)
    if excluded_visual:
        labels.append(VISUAL_ONLY_EXCLUSION_NOTICE_KO)

    notes: list[str] = [
        "범위 밖: 키트 원가·조달 단가(K-01), 가격 자동 수집, 공급사 재고 확인은 포함하지 않는다.",
    ]
    if any(m.candidates for m in material_rows):
        notes.append(MIXED_STRENGTH_BASIS_NOTE_KO)

    return CatalogFulfillmentReport(
        project_hash=digest,
        planet=ordered.world.planet,
        demand_source=demand_source,
        margin_factor=_clean_zero(margin_factor_f),
        margin_badge=resolved_margin_badge,
        margin_source_ref=resolved_margin_ref,
        summary=summary,
        actuators=tuple(actuator_results),
        part_lines=tuple(part_line_rows),
        materials=tuple(material_rows),
        gaps=tuple(gaps),
        excluded_combat_parts=excluded_combat,
        excluded_visual_only_parts=excluded_visual,
        demands=demand_table,
        labels=tuple(labels),
        notes=tuple(notes),
    )


def catalog_fulfillment_to_json(report: CatalogFulfillmentReport) -> str:
    """Serialize `CatalogFulfillmentReport` to deterministic canonical UTF-8 JSON."""
    payload = report.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False) + "\n"
