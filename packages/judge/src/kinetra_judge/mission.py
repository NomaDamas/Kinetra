"""Mission definition (`MissionDef`), design budget checker, and deterministic mission evaluator (M-01, #239).

    MissionDef.model_validate(json) -> MissionDef
    mission_hash(mission) -> str
    check_mission_constraints(mission, project, *, water_bodies=None, ...) -> MissionConstraintReport
    check_mission_budget(mission, project, *, cost_quotes=(), ...) -> MissionBudgetReport
    verify_mission_verdict(mission, project, verdict) -> VerdictCheckReport
    score_mission_verdict(mission, verdict, budget_report, *, cleared=...) -> MissionScore
    evaluate_mission(mission, project, *, verdict=None, seed=..., ...) -> MissionEvaluation

G2 / V1 / V2 / V5 contract:
- **Reuses `Goal` (J-02a) and `Verdict` (J-01a):** A mission attaches start conditions (planet, spawn box,
  terrain/water constraints), resource budgets (parts, dry/wet mass, energy, peak power, optional cited cost),
  a `Goal`, a deterministic scoring formula, and a V1 Monte Carlo verdict requirement onto any `Project`
  without mutating the project or hardcoding planet/liquid constants (`data/bodies`, `data/liquids`).
- **V1 honest verdicts:** A single preview run (`n = 1`) is NEVER a mission verdict or mission clear.
  `VerdictRequirement` enforces `min_samples >= 2` (default `DEFAULT_MIN_SAMPLES` = 10), checks that the
  `Verdict` matches the mission's `planet`, `goal`, `project` (`definition_hash == project_hash(project)`),
  `duration_s`, and `PlatformTag` (H1/H2/H5), requires sufficient determined samples, and evaluates pass/fail
  against either `p_success` or the conservative lower 95% Wilson CI bound (`ci_low`), disclosing all
  uncertainty and unapplied assumptions.
- **V5 cost honesty:** Never fabricates vendor prices. When a mission sets a `max_cost_usd` budget, cost
  is aggregated strictly from caller-supplied `MissionCostQuote` entries with `badge == Badge.CITE` (matching
  K-01), and unpriced parts/instances are reported honestly as `undetermined` rather than treated as `$0.00`.
- **Determinism:** Budget checks, canonical `mission_hash`, and mission evaluation operate on canonical
  project ordering (`math.fsum` totals, sorted ids) so permuted project inputs and repeated evaluations
  yield bit-identical results.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import (
    BODY_IDS,
    LIQUID_IDS,
    Badge,
    BlockedOperation,
    PartDef,
    PartRole,
    PlatformTag,
    Project,
    Provenance,
    Quantity,
    Source,
    canonical_order,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
    project_hash,
    require_complete,
    verdict_assumption_table,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED
from kinetra_engine.parts import PartCache, assembly_mass, battery_supply, tank_supply
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .budget import DEFAULT_MIN_SAMPLES
from .goal import Box, Goal
from .mc import (
    CI_LABEL,
    PLATFORM_LABEL,
    VERDICT_LABEL,
    RunSample,
    Verdict,
    goal_hash,
    monte_carlo,
    run_verdict,
)

MISSION_SCHEMA_VERSION: Literal[1] = 1
"""Current schema version of serialized `MissionDef` documents."""

MIN_VERDICT_SAMPLES = 2
"""Hard V1 lower bound for any mission verdict: a 1-run preview is never a verdict."""

DEFAULT_MISSION_SAMPLES = DEFAULT_MIN_SAMPLES
"""Default minimum Monte Carlo samples required for a mission verdict (`default`, matches J-04e floor)."""

MISSION_V1_LABEL = (
    "미션 판정(V1): 1회 미리보기 실행은 판정이 아니며, 가정을 흔든 몬테카를로 시뮬레이션 "
    "(n >= 2)의 p_success와 95% Wilson 신뢰구간으로만 통과 여부를 가린다"
)
MISSION_BUDGET_LABEL = (
    "예산 검사: 설계의 부품 수·건조/총질량·배터리 에너지·최대 축 출력은 설계/컴파일 값으로 결정론적으로 산출한다"
)
MISSION_COST_HONESTY_LABEL = (
    "비용 정직성(V5): 인용(cite) 배지가 붙은 견적만 합산하며, 가격이 없는 부품은 0달러로 처리하지 않고 판단 불가로 보고한다"
)
MISSION_PLATFORM_LABEL = (
    "이 미션 평가와 점수는 함께 기록한 판정의 플랫폼 태그에서 낸 값이다. 태그가 다른 실행과 같은 값으로 비교하지 않는다"
)
MISSION_WATER_UNNATURAL_LABEL_TEMPLATE = (
    "행성 '{planet}' 표면에는 자연 액체 '{liquid}'가 존재하지 않는다(data/bodies/{planet}.json). "
    "물 제약은 명시적 사용자 선언 또는 비자연 수역으로 취급해야 한다"
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=200)]
_Description = Annotated[str, Field(min_length=1, max_length=2000)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]
_UnitInterval = Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
_PositiveInt = Annotated[int, Field(strict=True, ge=1)]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def _sha256(obj: Any) -> str:
    return "sha256:" + hashlib.sha256(_canonical_json(obj).encode("utf-8")).hexdigest()


# --- Mission definition schema -----------------------------------------------------------------------------


class TerrainConstraint(_Strict):
    """Constraints on terrain props in `Project.world.terrain_props`."""

    required_prop_ids: tuple[_Id, ...] = ()
    allowed_kinds: tuple[Literal["ramp", "step"], ...] | None = None
    max_props: int | None = Field(default=None, strict=True, ge=0)
    max_ramp_incline_rad: Annotated[float, Field(allow_inf_nan=False, gt=0, lt=math.pi / 2)] | None = None
    max_step_height_m: _Positive | None = None
    forbid_custom_props: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> "TerrainConstraint":
        if len(set(self.required_prop_ids)) != len(self.required_prop_ids):
            raise ValueError("terrain.required_prop_ids must not contain duplicates")
        if self.allowed_kinds is not None:
            if not self.allowed_kinds:
                raise ValueError("terrain.allowed_kinds must not be empty when specified")
            if len(set(self.allowed_kinds)) != len(self.allowed_kinds):
                raise ValueError("terrain.allowed_kinds must not contain duplicates")
        if self.max_props is not None and len(self.required_prop_ids) > self.max_props:
            raise ValueError("terrain.max_props cannot be smaller than len(required_prop_ids)")
        return self


class WaterConstraint(_Strict):
    """Constraints on surface water/liquid presence and reference liquid selection.

    Does not hardcode liquid densities; reference liquids are resolved through `kinetra_core.load_liquid`
    and planetary natural availability through `kinetra_core.has_natural_surface_liquid`.
    """

    mode: Literal["forbidden", "optional", "required"] = "optional"
    allowed_liquids: tuple[_Id, ...] = ()
    min_depth_m: _Positive | None = None
    max_depth_m: _Positive | None = None
    surface_elevation_m: Annotated[float, Field(allow_inf_nan=False)] | None = None
    allow_non_natural_surface_liquid: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> "WaterConstraint":
        if len(set(self.allowed_liquids)) != len(self.allowed_liquids):
            raise ValueError("water.allowed_liquids must not contain duplicates")
        unknown = [liq for liq in self.allowed_liquids if liq not in LIQUID_IDS]
        if unknown:
            raise ValueError(f"water.allowed_liquids contains unknown liquid(s): {unknown}; known: {LIQUID_IDS}")
        if self.mode == "forbidden":
            if self.allowed_liquids or self.min_depth_m is not None or self.max_depth_m is not None:
                raise ValueError("water.mode='forbidden' cannot also specify allowed_liquids or depth bounds")
        if self.min_depth_m is not None and self.max_depth_m is not None and self.min_depth_m > self.max_depth_m:
            raise ValueError(f"water.min_depth_m ({self.min_depth_m}) must be <= max_depth_m ({self.max_depth_m})")
        return self


class StartCondition(_Strict):
    """Initial-state constraints a `Project` must satisfy before running the mission."""

    spawn_box: Box | None = None
    required_instances: tuple[_Id, ...] = ()
    required_roles: tuple[PartRole, ...] = ()
    forbidden_roles: tuple[PartRole, ...] = ()

    @model_validator(mode="after")
    def _consistent(self) -> "StartCondition":
        if len(set(self.required_instances)) != len(self.required_instances):
            raise ValueError("start.required_instances must not contain duplicates")
        if len(set(self.required_roles)) != len(self.required_roles):
            raise ValueError("start.required_roles must not contain duplicates")
        if len(set(self.forbidden_roles)) != len(self.forbidden_roles):
            raise ValueError("start.forbidden_roles must not contain duplicates")
        overlap = set(self.required_roles) & set(self.forbidden_roles)
        if overlap:
            raise ValueError(f"start roles cannot be both required and forbidden: {sorted(r.value for r in overlap)}")
        return self


class MissionBudget(_Strict):
    """Resource budgets on a candidate `Project` (SI units + optional cited USD cost)."""

    max_parts: _PositiveInt | None = None
    max_unique_parts: _PositiveInt | None = None
    max_mass_kg: _Positive | None = None
    max_wet_mass_kg: _Positive | None = None
    max_energy_j: _Positive | None = None
    max_power_w: _Positive | None = None
    max_cost_usd: _Positive | None = None
    max_actuators: int | None = Field(default=None, strict=True, ge=0)

    @model_validator(mode="after")
    def _consistent(self) -> "MissionBudget":
        if (
            self.max_parts is not None
            and self.max_unique_parts is not None
            and self.max_unique_parts > self.max_parts
        ):
            raise ValueError("budget.max_unique_parts cannot exceed budget.max_parts")
        if (
            self.max_mass_kg is not None
            and self.max_wet_mass_kg is not None
            and self.max_wet_mass_kg < self.max_mass_kg
        ):
            raise ValueError("budget.max_wet_mass_kg cannot be less than budget.max_mass_kg")
        return self


class VerdictCriterion(StrEnum):
    """Which Monte Carlo statistic is compared against `VerdictRequirement.min_p_success`."""

    P_SUCCESS = "p_success"
    CI_LOW = "ci_low"


class VerdictRequirement(_Strict):
    """V1 Monte Carlo verdict requirement for passing a mission."""

    duration_s: _Positive
    min_samples: int = Field(default=DEFAULT_MISSION_SAMPLES, strict=True, ge=MIN_VERDICT_SAMPLES)
    min_p_success: Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=1.0)] = 0.8
    criterion: VerdictCriterion = VerdictCriterion.CI_LOW
    max_undetermined_fraction: _UnitInterval = 0.0
    require_all_random_applied: bool = False


class ScoringFormula(_Strict):
    """Deterministic mission score formula grounded in Monte Carlo `p_success` (V1 / M-03 aligned)."""

    base_points: _Positive = 100.0
    reliability_metric: VerdictCriterion = VerdictCriterion.P_SUCCESS
    mass_bonus_weight: _NonNegative = 0.0
    energy_bonus_weight: _NonNegative = 0.0
    power_bonus_weight: _NonNegative = 0.0
    cost_bonus_weight: _NonNegative = 0.0
    part_count_bonus_weight: _NonNegative = 0.0
    fail_multiplier: _UnitInterval = 0.0

    @property
    def max_possible_score(self) -> float:
        return math.fsum(
            (
                self.base_points,
                self.mass_bonus_weight,
                self.energy_bonus_weight,
                self.power_bonus_weight,
                self.cost_bonus_weight,
                self.part_count_bonus_weight,
            )
        )


class MissionDef(_Strict):
    """Complete, self-contained mission specification attached to a `Project` (M-01, #239)."""

    schema_version: Literal[1] = MISSION_SCHEMA_VERSION
    id: _Id
    title: _NonEmpty
    description: _Description = "Mission specification"
    planet: _Id
    start: StartCondition = StartCondition()
    terrain: TerrainConstraint = TerrainConstraint()
    water: WaterConstraint = WaterConstraint()
    budget: MissionBudget = MissionBudget()
    goal: Goal
    verdict: VerdictRequirement
    scoring: ScoringFormula = ScoringFormula()
    provenance: Provenance | None = None

    @model_validator(mode="after")
    def _validate_environment_and_physics(self) -> "MissionDef":
        if self.planet not in BODY_IDS:
            raise ValueError(f"mission.planet {self.planet!r} is unknown; known planets: {BODY_IDS}")
        if self.water.mode != "forbidden" and not self.water.allow_non_natural_surface_liquid:
            body = load_body(self.planet)
            natural = set(body.surface_liquids.liquids)
            if self.water.mode == "required" and not natural:
                raise ValueError(
                    f"planet {self.planet!r} has no natural surface liquid ({body.surface_liquids.note}); "
                    "set water.allow_non_natural_surface_liquid=True to declare an artificial water body explicitly"
                )
            for liq in self.water.allowed_liquids:
                if not has_natural_surface_liquid(self.planet, liq):
                    raise ValueError(
                        f"liquid {liq!r} does not naturally exist on planet {self.planet!r}; "
                        "set water.allow_non_natural_surface_liquid=True to allow non-natural liquid"
                    )
        return self


def mission_hash(mission: MissionDef) -> str:
    """Deterministic SHA-256 hash over the canonical JSON of `mission`."""
    return _sha256(mission.model_dump(mode="json"))


# --- Cost quotes (V5 honesty) ------------------------------------------------------------------------------


class MissionCostQuote(_Strict):
    """Per-part-id unit cost quote with V5 provenance (`Badge` + `Source`)."""

    part_id: _Id
    unit_cost_usd: _NonNegative
    badge: Badge
    source: Source

    @model_validator(mode="after")
    def _cite_requires_locator_or_url(self) -> "MissionCostQuote":
        if self.badge is Badge.CITE and not (self.source.url or self.source.locator):
            raise ValueError("a cited cost quote (badge='cite') must provide source.url or source.locator")
        return self


# --- Constraint & Budget checking --------------------------------------------------------------------------


class CheckOutcome(StrEnum):
    PASS = "pass"
    FAIL = "fail"
    UNDETERMINED = "undetermined"
    NOT_APPLICABLE = "not_applicable"


class BudgetItemResult(_Strict):
    """One resource budget check on a `Project`."""

    metric: Literal[
        "parts",
        "unique_parts",
        "mass_kg",
        "wet_mass_kg",
        "energy_j",
        "power_w",
        "cost_usd",
        "actuators",
    ]
    status: CheckOutcome
    actual: float | None
    limit: float | None
    unit: str
    margin: float | None
    utilization: float | None
    reason: str


class MissionBudgetReport(_Strict):
    """Deterministic resource usage and budget check report for a `Project` against `MissionBudget`."""

    project_hash: str
    definition_hash: str
    status: CheckOutcome
    part_count: int
    unique_part_count: int
    actuator_count: int
    dry_mass_kg: float
    propellant_mass_kg: float
    wet_mass_kg: float
    battery_energy_j: float
    peak_motor_power_w: float
    cited_cost_usd: float | None
    unpriced_instances: tuple[str, ...]
    non_cited_quoted_parts: tuple[str, ...]
    items: tuple[BudgetItemResult, ...]
    labels: tuple[str, ...]

    @property
    def passed(self) -> bool:
        return self.status is CheckOutcome.PASS


class ConstraintCheckResult(_Strict):
    """One environment/start/terrain/water constraint check on a `Project`."""

    name: str
    status: CheckOutcome
    reason: str


class MissionConstraintReport(_Strict):
    """Result of checking a `Project` against a `MissionDef`'s planet, start, terrain, and water constraints."""

    mission_id: str
    project_hash: str
    status: CheckOutcome
    checks: tuple[ConstraintCheckResult, ...]
    labels: tuple[str, ...]

    @property
    def passed(self) -> bool:
        return self.status is CheckOutcome.PASS


def _part_motor_peak_power(part: PartDef) -> float:
    """Exact peak shaft power [W] = max(omega * T(omega)) over a motor part's `torque_speed` curve."""
    named = next((c for c in part.curves if c.name == "torque_speed"), None)
    if named is None:
        return 0.0
    best = 0.0
    pts = named.curve.points
    for a, b in zip(pts, pts[1:]):
        beta = (b.y - a.y) / (b.x - a.x)
        alpha = a.y - beta * a.x
        candidates = [a.x, b.x]
        if beta != 0.0:
            root = -alpha / (2.0 * beta)
            if a.x < root < b.x:
                candidates.append(root)
        best = max(best, *(x * (alpha + beta * x) for x in candidates))
    return best


def _compute_design_metrics(
    project: Project,
    *,
    cost_quotes: Sequence[MissionCostQuote] = (),
    cache: PartCache | None = None,
) -> dict[str, Any]:
    """Deterministically compute part count, masses, energy, peak power, and cited cost on canonical project."""
    require_complete(project, BlockedOperation.VERDICT)
    canon = canonical_order(project)
    design = canon.design

    parts_by_id = {p.id: p for p in design.parts}
    inst_by_id = {inst.id: inst for inst in design.instances}
    part_count = len(design.instances)
    unique_part_ids = sorted({inst.part for inst in design.instances})
    unique_part_count = len(unique_part_ids)
    actuator_count = len(design.actuators)

    asm = assembly_mass(design, cache=cache)
    dry_mass_kg = float(asm.total.value)

    propellant_masses: list[float] = []
    battery_energies: list[float] = []
    for inst in design.instances:
        part = parts_by_id[inst.part]
        param_map: Mapping[str, Quantity] = {p.name: p for p in inst.parameters}
        if part.role is PartRole.TANK:
            propellant_masses.append(tank_supply(part, param_map).remaining)
        elif part.role is PartRole.BATTERY:
            battery_energies.append(battery_supply(part, param_map).remaining)

    propellant_mass_kg = math.fsum(propellant_masses)
    wet_mass_kg = math.fsum((dry_mass_kg, propellant_mass_kg))
    battery_energy_j = math.fsum(battery_energies)

    motor_powers = [
        _part_motor_peak_power(parts_by_id[inst_by_id[act.instance].part])
        for act in design.actuators
        if act.kind.value == "motor"
    ]
    peak_motor_power_w = math.fsum(motor_powers)

    quotes_by_part: dict[str, MissionCostQuote] = {}
    for q in cost_quotes:
        if q.part_id in quotes_by_part:
            raise ValueError(f"duplicate cost quote for part_id {q.part_id!r}")
        quotes_by_part[q.part_id] = q

    unpriced: list[str] = []
    non_cited_parts: set[str] = set()
    cited_costs: list[float] = []
    for inst in design.instances:
        quote = quotes_by_part.get(inst.part)
        if quote is None:
            unpriced.append(inst.id)
        elif quote.badge is not Badge.CITE:
            unpriced.append(inst.id)
            non_cited_parts.add(inst.part)
        else:
            cited_costs.append(float(quote.unit_cost_usd))

    if part_count == 0:
        cited_cost_usd: float | None = 0.0
    elif unpriced:
        cited_cost_usd = None
    else:
        cited_cost_usd = math.fsum(cited_costs)

    proj_h = project_hash(canon)
    return {
        "project_hash": proj_h,
        "definition_hash": proj_h,
        "part_count": part_count,
        "unique_part_count": unique_part_count,
        "actuator_count": actuator_count,
        "dry_mass_kg": dry_mass_kg,
        "propellant_mass_kg": propellant_mass_kg,
        "wet_mass_kg": wet_mass_kg,
        "battery_energy_j": battery_energy_j,
        "peak_motor_power_w": peak_motor_power_w,
        "cited_cost_usd": cited_cost_usd,
        "unpriced_instances": tuple(sorted(unpriced)),
        "non_cited_quoted_parts": tuple(sorted(non_cited_parts)),
    }


def _budget_item(
    metric: Literal[
        "parts",
        "unique_parts",
        "mass_kg",
        "wet_mass_kg",
        "energy_j",
        "power_w",
        "cost_usd",
        "actuators",
    ],
    actual: float | None,
    limit: float | None,
    unit: str,
    label_ko: str,
) -> BudgetItemResult:
    if limit is None:
        return BudgetItemResult(
            metric=metric,
            status=CheckOutcome.NOT_APPLICABLE,
            actual=actual,
            limit=None,
            unit=unit,
            margin=None,
            utilization=None,
            reason=f"{label_ko} 예산 한도가 설정되지 않았다",
        )
    if actual is None:
        return BudgetItemResult(
            metric=metric,
            status=CheckOutcome.UNDETERMINED,
            actual=None,
            limit=limit,
            unit=unit,
            margin=None,
            utilization=None,
            reason=f"{label_ko} 값을 산출할 수 없어 예산({limit:g} {unit}) 충족 여부를 판단할 수 없다",
        )
    margin = limit - actual
    utilization = actual / limit if limit > 0.0 else (0.0 if actual == 0.0 else math.inf)
    if actual <= limit + 1e-12:
        return BudgetItemResult(
            metric=metric,
            status=CheckOutcome.PASS,
            actual=actual,
            limit=limit,
            unit=unit,
            margin=margin,
            utilization=utilization,
            reason=f"{label_ko} {actual:g} {unit} <= 한도 {limit:g} {unit}",
        )
    return BudgetItemResult(
        metric=metric,
        status=CheckOutcome.FAIL,
        actual=actual,
        limit=limit,
        unit=unit,
        margin=margin,
        utilization=utilization,
        reason=f"{label_ko} {actual:g} {unit}가 한도 {limit:g} {unit}를 {-margin:g} {unit} 초과했다",
    )


def check_mission_budget(
    mission: MissionDef,
    project: Project,
    *,
    cost_quotes: Sequence[MissionCostQuote] = (),
    cache: PartCache | None = None,
) -> MissionBudgetReport:
    """Deterministically evaluate `project` against `mission.budget`."""
    m = _compute_design_metrics(
        project,
        cost_quotes=cost_quotes,
        cache=cache,
    )
    b = mission.budget
    items = (
        _budget_item("parts", float(m["part_count"]), float(b.max_parts) if b.max_parts is not None else None, "1", "부품 수"),
        _budget_item(
            "unique_parts",
            float(m["unique_part_count"]),
            float(b.max_unique_parts) if b.max_unique_parts is not None else None,
            "1",
            "고유 부품 종류 수",
        ),
        _budget_item("mass_kg", m["dry_mass_kg"], b.max_mass_kg, "kg", "건조 질량"),
        _budget_item("wet_mass_kg", m["wet_mass_kg"], b.max_wet_mass_kg, "kg", "총 질량(추진제 포함)"),
        _budget_item("energy_j", m["battery_energy_j"], b.max_energy_j, "J", "배터리 에너지"),
        _budget_item("power_w", m["peak_motor_power_w"], b.max_power_w, "W", "모터 최대 축 출력"),
        _budget_item("cost_usd", m["cited_cost_usd"], b.max_cost_usd, "USD", "인용 비용"),
        _budget_item(
            "actuators",
            float(m["actuator_count"]),
            float(b.max_actuators) if b.max_actuators is not None else None,
            "1",
            "구동기 수",
        ),
    )

    if any(item.status is CheckOutcome.FAIL for item in items):
        status = CheckOutcome.FAIL
    elif any(item.status is CheckOutcome.UNDETERMINED for item in items):
        status = CheckOutcome.UNDETERMINED
    else:
        status = CheckOutcome.PASS

    labels = [MISSION_BUDGET_LABEL]
    if b.max_cost_usd is not None or cost_quotes:
        labels.append(MISSION_COST_HONESTY_LABEL)

    return MissionBudgetReport(
        project_hash=m["project_hash"],
        definition_hash=m["definition_hash"],
        status=status,
        part_count=m["part_count"],
        unique_part_count=m["unique_part_count"],
        actuator_count=m["actuator_count"],
        dry_mass_kg=m["dry_mass_kg"],
        propellant_mass_kg=m["propellant_mass_kg"],
        wet_mass_kg=m["wet_mass_kg"],
        battery_energy_j=m["battery_energy_j"],
        peak_motor_power_w=m["peak_motor_power_w"],
        cited_cost_usd=m["cited_cost_usd"],
        unpriced_instances=m["unpriced_instances"],
        non_cited_quoted_parts=m["non_cited_quoted_parts"],
        items=items,
        labels=tuple(labels),
    )


def _extract_water_bodies(project: Project, water_bodies: Sequence[Any] | None) -> tuple[Any, ...]:
    """Read water bodies from explicit argument or duck-typed `project.world.water_bodies` (FL-02b forward compat)."""
    if water_bodies is not None:
        return tuple(water_bodies)
    world_waters = getattr(project.world, "water_bodies", None)
    if world_waters is None:
        return ()
    return tuple(world_waters)


def _water_liquid_id(wb: Any) -> str | None:
    for attr in ("liquid_id", "liquid", "reference_liquid"):
        val = getattr(wb, attr, None)
        if isinstance(val, str):
            return val
    return None


def _water_scalar(wb: Any, attr: str) -> float | None:
    val = getattr(wb, attr, None)
    if val is None:
        return None
    if hasattr(val, "value"):
        return float(val.value)
    return float(val)


def check_mission_constraints(
    mission: MissionDef,
    project: Project,
    *,
    water_bodies: Sequence[Any] | None = None,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
) -> MissionConstraintReport:
    """Deterministically check a `Project` against a `MissionDef`'s planet, start, terrain, and water constraints."""
    require_complete(project, BlockedOperation.VERDICT)
    canon = canonical_order(project)
    checks: list[ConstraintCheckResult] = []
    labels: list[str] = []

    if canon.world.planet == mission.planet:
        checks.append(
            ConstraintCheckResult(
                name="planet",
                status=CheckOutcome.PASS,
                reason=f"프로젝트 행성 '{canon.world.planet}'이 미션 행성과 일치한다",
            )
        )
    else:
        checks.append(
            ConstraintCheckResult(
                name="planet",
                status=CheckOutcome.FAIL,
                reason=f"프로젝트 행성 '{canon.world.planet}'이 미션 요구 행성 '{mission.planet}'과 다르다",
            )
        )

    inst_by_id = {inst.id: inst for inst in canon.design.instances}
    parts_by_id = {p.id: p for p in canon.design.parts}
    present_roles = {
        parts_by_id[inst.part].role
        for inst in canon.design.instances
        if parts_by_id[inst.part].role is not None
    }

    if mission.start.required_instances:
        missing_inst = [iid for iid in mission.start.required_instances if iid not in inst_by_id]
        checks.append(
            ConstraintCheckResult(
                name="start.required_instances",
                status=CheckOutcome.FAIL if missing_inst else CheckOutcome.PASS,
                reason=(
                    f"필수 인스턴스가 없다: {', '.join(missing_inst)}"
                    if missing_inst
                    else "필수 인스턴스가 모두 배치됐다"
                ),
            )
        )

    if mission.start.required_roles:
        missing_roles = [r.value for r in mission.start.required_roles if r not in present_roles]
        checks.append(
            ConstraintCheckResult(
                name="start.required_roles",
                status=CheckOutcome.FAIL if missing_roles else CheckOutcome.PASS,
                reason=(
                    f"필수 역할 부품이 없다: {', '.join(missing_roles)}"
                    if missing_roles
                    else "필수 역할 부품이 모두 포함됐다"
                ),
            )
        )

    if mission.start.forbidden_roles:
        used_forbidden = [r.value for r in mission.start.forbidden_roles if r in present_roles]
        checks.append(
            ConstraintCheckResult(
                name="start.forbidden_roles",
                status=CheckOutcome.FAIL if used_forbidden else CheckOutcome.PASS,
                reason=(
                    f"금지된 역할 부품이 사용됐다: {', '.join(used_forbidden)}"
                    if used_forbidden
                    else "금지된 역할 부품이 없다"
                ),
            )
        )

    if mission.start.spawn_box is not None:
        outside = [
            inst.id
            for inst in canon.design.instances
            if not mission.start.spawn_box.contains(
                inst.pose.position.x,
                inst.pose.position.y,
                inst.pose.position.z,
            )
        ]
        checks.append(
            ConstraintCheckResult(
                name="start.spawn_box",
                status=CheckOutcome.FAIL if outside else CheckOutcome.PASS,
                reason=(
                    f"시작 구역(spawn_box) 밖에 놓인 인스턴스: {', '.join(outside)}"
                    if outside
                    else "모든 인스턴스가 시작 구역 안에 있다"
                ),
            )
        )

    tc = mission.terrain
    props = canon.world.terrain_props
    prop_ids = {p.id for p in props}

    if tc.required_prop_ids:
        missing_props = [pid for pid in tc.required_prop_ids if pid not in prop_ids]
        checks.append(
            ConstraintCheckResult(
                name="terrain.required_props",
                status=CheckOutcome.FAIL if missing_props else CheckOutcome.PASS,
                reason=(
                    f"필수 지형 소품이 없다: {', '.join(missing_props)}"
                    if missing_props
                    else "필수 지형 소품이 모두 존재한다"
                ),
            )
        )

    if tc.forbid_custom_props:
        extra_props = sorted(prop_ids - set(tc.required_prop_ids))
        checks.append(
            ConstraintCheckResult(
                name="terrain.forbid_custom_props",
                status=CheckOutcome.FAIL if extra_props else CheckOutcome.PASS,
                reason=(
                    f"허용되지 않은 추가 지형 소품이 있다: {', '.join(extra_props)}"
                    if extra_props
                    else "허용된 지형 소품만 배치됐다"
                ),
            )
        )

    if tc.max_props is not None:
        ok = len(props) <= tc.max_props
        checks.append(
            ConstraintCheckResult(
                name="terrain.max_props",
                status=CheckOutcome.PASS if ok else CheckOutcome.FAIL,
                reason=(
                    f"지형 소품 수 {len(props)} <= {tc.max_props}"
                    if ok
                    else f"지형 소품 수 {len(props)}가 한도 {tc.max_props}를 초과했다"
                ),
            )
        )

    if tc.allowed_kinds is not None:
        bad_kinds = [p.id for p in props if p.kind not in tc.allowed_kinds]
        checks.append(
            ConstraintCheckResult(
                name="terrain.allowed_kinds",
                status=CheckOutcome.FAIL if bad_kinds else CheckOutcome.PASS,
                reason=(
                    f"허용되지 않은 지형 소품 종류: {', '.join(bad_kinds)}"
                    if bad_kinds
                    else "모든 지형 소품이 허용된 종류다"
                ),
            )
        )

    if tc.max_ramp_incline_rad is not None:
        steep = [p.id for p in props if p.kind == "ramp" and p.incline.value > tc.max_ramp_incline_rad + 1e-12]
        checks.append(
            ConstraintCheckResult(
                name="terrain.max_ramp_incline_rad",
                status=CheckOutcome.FAIL if steep else CheckOutcome.PASS,
                reason=(
                    f"경사 한도({tc.max_ramp_incline_rad:g} rad)를 초과한 경사로: {', '.join(steep)}"
                    if steep
                    else "모든 경사로가 허용 경사 이하이다"
                ),
            )
        )

    if tc.max_step_height_m is not None:
        tall = [p.id for p in props if p.kind == "step" and p.height.value > tc.max_step_height_m + 1e-12]
        checks.append(
            ConstraintCheckResult(
                name="terrain.max_step_height_m",
                status=CheckOutcome.FAIL if tall else CheckOutcome.PASS,
                reason=(
                    f"높이 한도({tc.max_step_height_m:g} m)를 초과한 턱: {', '.join(tall)}"
                    if tall
                    else "모든 턱이 허용 높이 이하이다"
                ),
            )
        )

    wc = mission.water
    waters = _extract_water_bodies(canon, water_bodies)
    if wc.mode == "forbidden":
        checks.append(
            ConstraintCheckResult(
                name="water.mode",
                status=CheckOutcome.FAIL if waters else CheckOutcome.PASS,
                reason="수역이 금지된 미션에 수역이 포함됐다" if waters else "수역 없음 제약을 충족한다",
            )
        )
    elif wc.mode == "required" and not waters:
        checks.append(
            ConstraintCheckResult(
                name="water.mode",
                status=CheckOutcome.FAIL,
                reason="수역이 필수인 미션에 수역이 없다",
            )
        )
    elif waters:
        water_problems: list[str] = []
        body = load_body(mission.planet, directory=bodies_directory)
        natural_liquids = set(body.surface_liquids.liquids)
        for idx, wb in enumerate(waters):
            wid = getattr(wb, "id", f"water-{idx}")
            liq_id = _water_liquid_id(wb)
            if liq_id is not None:
                if liq_id in LIQUID_IDS:
                    load_liquid(liq_id, directory=liquids_directory)
                if wc.allowed_liquids and liq_id not in wc.allowed_liquids:
                    water_problems.append(f"{wid}: 액체 '{liq_id}'는 허용 목록 {list(wc.allowed_liquids)}에 없다")
                if liq_id not in natural_liquids:
                    if not wc.allow_non_natural_surface_liquid:
                        water_problems.append(f"{wid}: 행성 '{mission.planet}'에 자연 액체 '{liq_id}'가 없다")
                    else:
                        labels.append(
                            MISSION_WATER_UNNATURAL_LABEL_TEMPLATE.format(planet=mission.planet, liquid=liq_id)
                        )
            depth = _water_scalar(wb, "depth")
            if depth is not None:
                if wc.min_depth_m is not None and depth < wc.min_depth_m - 1e-12:
                    water_problems.append(f"{wid}: 수심 {depth:g} m < 최소 {wc.min_depth_m:g} m")
                if wc.max_depth_m is not None and depth > wc.max_depth_m + 1e-12:
                    water_problems.append(f"{wid}: 수심 {depth:g} m > 최대 {wc.max_depth_m:g} m")
            elev = _water_scalar(wb, "surface_elevation")
            if elev is not None and wc.surface_elevation_m is not None:
                if not math.isclose(elev, wc.surface_elevation_m, rel_tol=0.0, abs_tol=1e-9):
                    water_problems.append(f"{wid}: 수면 고도 {elev:g} m != 요구 {wc.surface_elevation_m:g} m")
        checks.append(
            ConstraintCheckResult(
                name="water.constraints",
                status=CheckOutcome.FAIL if water_problems else CheckOutcome.PASS,
                reason="; ".join(water_problems) if water_problems else "모든 수역이 미션 제약을 충족한다",
            )
        )

    goal_instances = sorted(
        {
            inst
            for cond in mission.goal.conditions
            for inst in ((cond.instance,) if hasattr(cond, "instance") else ())
            + (getattr(cond, "touch", ()) if hasattr(cond, "touch") else ())
        }
    )
    missing_goal_inst = [iid for iid in goal_instances if iid not in inst_by_id]
    checks.append(
        ConstraintCheckResult(
            name="goal.instances",
            status=CheckOutcome.FAIL if missing_goal_inst else CheckOutcome.PASS,
            reason=(
                f"목표 조건이 참조하는 인스턴스가 설계에 없다: {', '.join(missing_goal_inst)}"
                if missing_goal_inst
                else "목표 조건이 참조하는 모든 인스턴스가 설계에 존재한다"
            ),
        )
    )

    if any(c.status is CheckOutcome.FAIL for c in checks):
        overall = CheckOutcome.FAIL
    elif any(c.status is CheckOutcome.UNDETERMINED for c in checks):
        overall = CheckOutcome.UNDETERMINED
    else:
        overall = CheckOutcome.PASS

    return MissionConstraintReport(
        mission_id=mission.id,
        project_hash=project_hash(canon),
        status=overall,
        checks=tuple(checks),
        labels=tuple(dict.fromkeys(labels)),
    )


# --- Verdict verification & deterministic scoring ----------------------------------------------------------


class VerdictCheckReport(_Strict):
    """Verification of a Monte Carlo `Verdict` against `MissionDef.verdict` (V1)."""

    status: CheckOutcome
    criterion: VerdictCriterion
    measured_value: float | None
    threshold: float
    n_samples: int
    min_samples: int
    undetermined_fraction: float
    platform: PlatformTag
    reasons: tuple[str, ...]

    @property
    def passed(self) -> bool:
        return self.status is CheckOutcome.PASS


class MissionScore(_Strict):
    """Deterministic score breakdown computed from `MissionDef.scoring`, `Verdict`, and `MissionBudgetReport`."""

    total: float
    max_possible: float
    reliability_metric: VerdictCriterion
    reliability_value: float | None
    base_points: float
    bonuses: dict[str, float]
    applied_multiplier: float
    badge: Literal["sim"] = "sim"


class MissionOutcome(StrEnum):
    """Final outcome of evaluating a candidate `Project` on a `MissionDef`."""

    CLEARED = "cleared"
    FAILED = "failed"
    UNDETERMINED = "undetermined"

    @property
    def label_ko(self) -> str:
        return _MISSION_OUTCOME_KO[self]


_MISSION_OUTCOME_KO = {
    MissionOutcome.CLEARED: "미션 성공",
    MissionOutcome.FAILED: "미션 실패",
    MissionOutcome.UNDETERMINED: "판단 불가",
}


class MissionEvaluation(_Strict):
    """Complete deterministic mission evaluation (M-01): constraints + budgets + V1 Monte Carlo verdict + score."""

    mission_id: str
    mission_hash: str
    project_hash: str
    definition_hash: str
    goal_hash: str
    outcome: MissionOutcome
    constraints: MissionConstraintReport
    budget: MissionBudgetReport
    verdict: Verdict
    verdict_check: VerdictCheckReport
    score: MissionScore
    platform: PlatformTag
    labels: tuple[str, ...]

    @property
    def cleared(self) -> bool:
        return self.outcome is MissionOutcome.CLEARED


def verify_mission_verdict(mission: MissionDef, project: Project, verdict: Verdict) -> VerdictCheckReport:
    """Validate that `verdict` satisfies `mission.verdict` (V1) and belongs to `(mission, project)`."""
    req = mission.verdict
    expected_def_hash = project_hash(canonical_order(project))
    expected_goal_hash = goal_hash(mission.goal)

    reasons: list[str] = []
    structural_fail = False
    undetermined = False

    if verdict.planet != mission.planet:
        structural_fail = True
        reasons.append(f"판정 행성 '{verdict.planet}'이 미션 행성 '{mission.planet}'과 다르다")
    if verdict.definition_hash != expected_def_hash:
        structural_fail = True
        reasons.append("판정의 definition_hash가 평가 대상 프로젝트와 다르다")
    if verdict.goal_hash != expected_goal_hash:
        structural_fail = True
        reasons.append("판정의 goal_hash가 미션의 Goal과 다르다")
    if not math.isclose(verdict.duration_s, req.duration_s, rel_tol=0.0, abs_tol=1e-9):
        structural_fail = True
        reasons.append(f"판정 시뮬 시간({verdict.duration_s:g} s)이 미션 요구 시간({req.duration_s:g} s)과 다르다")

    if verdict.n_samples < req.min_samples:
        structural_fail = True
        reasons.append(
            f"표본 수({verdict.n_samples})가 미션 최소 표본 수({req.min_samples})보다 적다 (V1: 1회 실행은 판정이 아니다)"
        )

    undetermined_fraction = verdict.n_undetermined / verdict.n_samples
    if undetermined_fraction > req.max_undetermined_fraction + 1e-12:
        undetermined = True
        reasons.append(
            f"판단 불가 표본 비율({undetermined_fraction:.3f})이 허용 한도({req.max_undetermined_fraction:.3f})를 초과했다"
        )

    if req.require_all_random_applied and verdict.not_applied:
        undetermined = True
        reasons.append(f"모델에 적용되지 않은 랜덤 가정이 남아 있다: {', '.join(verdict.not_applied)}")

    measured = verdict.p_success if req.criterion is VerdictCriterion.P_SUCCESS else verdict.ci_low
    if measured is None:
        undetermined = True
        reasons.append("확정된 표본이 없어 p_success / 95% 신뢰구간을 산출할 수 없다")
    elif measured + 1e-12 < req.min_p_success:
        structural_fail = True
        reasons.append(
            f"판정 지표 {req.criterion.value} = {measured:.4f}가 미션 통과 기준 {req.min_p_success:.4f}에 못 미쳤다"
        )

    if structural_fail:
        status = CheckOutcome.FAIL
    elif undetermined:
        status = CheckOutcome.UNDETERMINED
    else:
        status = CheckOutcome.PASS
        reasons.append(
            f"몬테카를로 판정 통과: {req.criterion.value} = {measured:.4f} >= {req.min_p_success:.4f} "
            f"(n={verdict.n_samples}, 95% CI [{verdict.ci_low:.4f}, {verdict.ci_high:.4f}])"
        )

    return VerdictCheckReport(
        status=status,
        criterion=req.criterion,
        measured_value=measured,
        threshold=req.min_p_success,
        n_samples=verdict.n_samples,
        min_samples=req.min_samples,
        undetermined_fraction=undetermined_fraction,
        platform=verdict.platform,
        reasons=tuple(reasons),
    )


def score_mission_verdict(
    mission: MissionDef,
    verdict: Verdict,
    budget_report: MissionBudgetReport,
    *,
    cleared: bool,
) -> MissionScore:
    """Deterministically score a mission evaluation from `mission.scoring`, `verdict`, and `budget_report`."""
    sf = mission.scoring
    rel_val = verdict.p_success if sf.reliability_metric is VerdictCriterion.P_SUCCESS else verdict.ci_low
    reliability = 0.0 if rel_val is None else rel_val
    base = sf.base_points * reliability

    items_by_metric = {item.metric: item for item in budget_report.items}

    def _bonus(weight: float, metric: str) -> float:
        if weight == 0.0:
            return 0.0
        item = items_by_metric[metric]
        if item.status is not CheckOutcome.PASS or item.utilization is None:
            return 0.0
        savings = max(0.0, min(1.0, 1.0 - item.utilization))
        return weight * savings

    bonuses = {
        "mass_kg": _bonus(sf.mass_bonus_weight, "mass_kg"),
        "energy_j": _bonus(sf.energy_bonus_weight, "energy_j"),
        "power_w": _bonus(sf.power_bonus_weight, "power_w"),
        "cost_usd": _bonus(sf.cost_bonus_weight, "cost_usd"),
        "parts": _bonus(sf.part_count_bonus_weight, "parts"),
    }
    raw_total = math.fsum((base, *bonuses.values()))
    multiplier = 1.0 if cleared else sf.fail_multiplier
    total = raw_total * multiplier

    return MissionScore(
        total=total,
        max_possible=sf.max_possible_score,
        reliability_metric=sf.reliability_metric,
        reliability_value=rel_val,
        base_points=base,
        bonuses=bonuses,
        applied_multiplier=multiplier,
    )


def evaluate_mission(
    mission: MissionDef,
    project: Project,
    *,
    verdict: Verdict | None = None,
    n_samples: int | None = None,
    seed: int = 0,
    project_id: str = "mission-eval",
    revision: int = 0,
    cost_quotes: Sequence[MissionCostQuote] = (),
    water_bodies: Sequence[Any] | None = None,
    run_sample: RunSample | None = None,
    applied: frozenset[str] | set[str] | None = None,
    cache: PartCache | None = None,
    bodies_directory: Path | None = None,
    liquids_directory: Path | None = None,
) -> MissionEvaluation:
    """Deterministically evaluate `project` against `mission` end-to-end."""
    require_complete(project, BlockedOperation.VERDICT)
    canon = canonical_order(project)

    constraints = check_mission_constraints(
        mission,
        canon,
        water_bodies=water_bodies,
        bodies_directory=bodies_directory,
        liquids_directory=liquids_directory,
    )
    budget_report = check_mission_budget(
        mission,
        canon,
        cost_quotes=cost_quotes,
        cache=cache,
    )

    if verdict is None:
        n = mission.verdict.min_samples if n_samples is None else n_samples
        if not isinstance(n, int) or isinstance(n, bool) or n < MIN_VERDICT_SAMPLES:
            raise ValueError(
                f"n_samples must be an int >= {MIN_VERDICT_SAMPLES} (V1: 1-run preview is never a verdict), got {n!r}"
            )
        if not isinstance(seed, int) or isinstance(seed, bool) or not 0 <= seed <= MAX_SEED:
            raise ValueError(f"seed must be in 0 .. {MAX_SEED}, got {seed!r}")
        if run_sample is not None:
            body = load_body(canon.world.planet, directory=bodies_directory)
            table = verdict_assumption_table(canon.assumptions, body, canon.design)
            verdict = monte_carlo(
                table,
                mission.goal,
                n=n,
                seed=seed,
                duration_s=mission.verdict.duration_s,
                applied=frozenset({"ground_friction"}) if applied is None else applied,
                run_sample=run_sample,
            )
        else:
            verdict = run_verdict(
                canon,
                mission.goal,
                n=n,
                seed=seed,
                duration_s=mission.verdict.duration_s,
                project_id=project_id,
                revision=revision,
                cache=cache,
            )

    verdict_check = verify_mission_verdict(mission, canon, verdict)

    statuses = (constraints.status, budget_report.status, verdict_check.status)
    if any(s is CheckOutcome.FAIL for s in statuses):
        outcome = MissionOutcome.FAILED
    elif any(s is CheckOutcome.UNDETERMINED for s in statuses):
        outcome = MissionOutcome.UNDETERMINED
    else:
        outcome = MissionOutcome.CLEARED

    score = score_mission_verdict(
        mission,
        verdict,
        budget_report,
        cleared=(outcome is MissionOutcome.CLEARED),
    )

    labels = tuple(
        dict.fromkeys(
            (
                MISSION_V1_LABEL,
                MISSION_PLATFORM_LABEL,
                VERDICT_LABEL,
                CI_LABEL,
                PLATFORM_LABEL,
                *constraints.labels,
                *budget_report.labels,
                *verdict.labels,
            )
        )
    )

    return MissionEvaluation(
        mission_id=mission.id,
        mission_hash=mission_hash(mission),
        project_hash=budget_report.project_hash,
        definition_hash=budget_report.definition_hash,
        goal_hash=goal_hash(mission.goal),
        outcome=outcome,
        constraints=constraints,
        budget=budget_report,
        verdict=verdict,
        verdict_check=verdict_check,
        score=score,
        platform=verdict.platform,
        labels=labels,
    )
