"""Code-free mission authoring, guided interview, diagnostics, and canonical serialization (M-02, #240).

    MissionBuilder(id=..., title=..., planet=...) -> fluent builder -> .build() -> MissionSpec
    MissionDraftInterview(...) -> .next_questions() / .answer(...) / .finalize() -> (MissionSpec, MissionDiagnosticReport)
    validate_mission_spec(spec) -> MissionDiagnosticReport
    canonical_mission_json(spec) -> str
    canonical_mission_hash(spec) -> str
    load_mission_json(text) -> MissionSpec

G2 / V1 / V2 / V5 contract:
- **No code edits to author a mission (M-02 DoD):** Authors construct, validate, refine, and export complete
  mission definitions (planet, start conditions, terrain/water constraints, budgets, J-02a `Goal` conditions,
  V1 Monte Carlo verdict rules, and scoring weights) purely through structured data (`MissionBuilder`,
  `MissionDraftInterview`, and canonical JSON round-trips).
- **Schema-aligned with M-01 (`MissionDef`):** The serialized document matches the `MissionDef` schema
  (`schema_version == 1`, `id`, `title`, `description`, `planet`, `start`, `terrain`, `water`, `budget`,
  `goal`, `verdict`, `scoring`, `provenance`) so any JSON authored here validates directly against M-01
  once `kinetra_judge.mission` is present, and works standalone on `main` without cross-PR conflicts.
- **V1 honest verdicts:** Enforces `verdict.min_samples >= 2` (default 10; 1-run preview is never a verdict),
  marks all authoring/validation outputs with `is_verdict = False`, and surfaces clear Korean diagnostics when
  a mission is malformed or inconsistent.
- **Planet & liquid honesty (W-01 / FL-02a / C4):** Never hardcodes planet gravity or liquid density literals.
  Planet availability is validated against `kinetra_core.BODY_IDS` / `load_body` and surface liquid rules
  against `kinetra_core.LIQUID_IDS` / `has_natural_surface_liquid`. Planet-constant keys (`gravity`,
  `air_density`, `ground_friction`, etc.) are rejected explicitly.
- **Deterministic canonical JSON:** `canonical_mission_json` sorts every collection by its stable key and
  serializes sorted keys without whitespace ambiguity so equivalent missions authored in different order
  produce byte-identical JSON and SHA-256 hashes.
"""

from __future__ import annotations

import hashlib
import json
import math
from collections.abc import Iterable, Mapping, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal

from kinetra_core import (
    BODY_IDS,
    LIQUID_IDS,
    PLANET_CONSTANT_NAMES,
    Badge,
    PartRole,
    Provenance,
    Source,
    has_natural_surface_liquid,
    load_body,
)
from kinetra_core.conventions import ID_PATTERN
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from .budget import DEFAULT_MIN_SAMPLES
from .goal import (
    Box,
    Condition,
    Goal,
    LandingCondition,
    NoBreakCondition,
    Point,
    ReachCondition,
    RotationCondition,
    TimeLimitCondition,
)

MISSION_AUTHORING_SCHEMA_VERSION: Literal[1] = 1
"""Schema version emitted by the M-02 authoring toolkit (matches M-01 `MISSION_SCHEMA_VERSION`)."""

MIN_VERDICT_SAMPLES: int = 2
"""Hard V1 lower bound: a 1-run preview is never a mission verdict."""

DEFAULT_VERDICT_SAMPLES: int = DEFAULT_MIN_SAMPLES
"""Default Monte Carlo sample floor (`default`, matches J-04e `DEFAULT_MIN_SAMPLES`)."""

DEFAULT_VERDICT_MIN_P_SUCCESS: float = 0.8
"""Default minimum pass threshold for Monte Carlo verdict reliability (`default`)."""

AUTHORING_NOT_VERDICT_LABEL = (
    "미션 저작·검증 결과이며 물리 판정이 아닙니다(V1): 실제 통과 여부는 몬테카를로 시뮬레이션 판정으로만 가린다"
)
AUTHORING_PLANET_DATA_LABEL = (
    "행성 중력·대기·지면 마찰과 액체 밀도는 미션 문서에 직접 적지 않고 data/bodies·data/liquids에서 읽는다"
)
AUTHORING_V1_SAMPLES_LABEL = (
    "미션 판정(V1): 1회 미리보기 실행은 판정이 아니며 최소 표본 수(min_samples >= 2)의 몬테카를로 판정만 허용한다"
)
AUTHORING_NON_NATURAL_LIQUID_LABEL_TEMPLATE = (
    "행성 '{planet}' 표면에는 자연 액체가 없다(data/bodies/{planet}.json). "
    "비자연 수역 허용(allow_non_natural_surface_liquid=True)은 명시적 사용자 선언으로 취급한다"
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


def _reject_planet_constant_keys(data: Any, context_name: str) -> Any:
    if isinstance(data, Mapping):
        sent = sorted(PLANET_CONSTANT_NAMES.intersection(data))
        if sent:
            raise ValueError(
                f"행성 상수({', '.join(sent)})는 {context_name}에 직접 넣을 수 없다: "
                "planet ID만 지정하면 data/bodies에서 읽는다"
            )
    return data


def _non_blank(text: str, label_ko: str) -> str:
    stripped = text.strip()
    if not stripped:
        raise ValueError(f"{label_ko}은(는) 공백만 쓸 수 없다")
    return stripped


# --- Mission specification models (M-01 wire-compatible) ---------------------------------------------------


class AuthoringTerrainConstraint(_Strict):
    """Constraints on terrain props in `Project.world.terrain_props`."""

    required_prop_ids: tuple[_Id, ...] = ()
    allowed_kinds: tuple[Literal["ramp", "step"], ...] | None = None
    max_props: int | None = Field(default=None, strict=True, ge=0)
    max_ramp_incline_rad: Annotated[float, Field(allow_inf_nan=False, gt=0, lt=math.pi / 2)] | None = None
    max_step_height_m: _Positive | None = None
    forbid_custom_props: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> "AuthoringTerrainConstraint":
        if len(set(self.required_prop_ids)) != len(self.required_prop_ids):
            raise ValueError("terrain.required_prop_ids에 중복된 소품 ID가 있다")
        if self.allowed_kinds is not None:
            if not self.allowed_kinds:
                raise ValueError("terrain.allowed_kinds를 지정할 때는 비어 있을 수 없다")
            if len(set(self.allowed_kinds)) != len(self.allowed_kinds):
                raise ValueError("terrain.allowed_kinds에 중복된 종류가 있다")
        if self.max_props is not None and len(self.required_prop_ids) > self.max_props:
            raise ValueError("terrain.max_props는 required_prop_ids 개수보다 작을 수 없다")
        return self


class AuthoringWaterConstraint(_Strict):
    """Constraints on surface liquid bodies (validated against `data/liquids` and `data/bodies`)."""

    mode: Literal["forbidden", "optional", "required"] = "optional"
    allowed_liquids: tuple[_Id, ...] = ()
    min_depth_m: _Positive | None = None
    max_depth_m: _Positive | None = None
    surface_elevation_m: Annotated[float, Field(allow_inf_nan=False)] | None = None
    allow_non_natural_surface_liquid: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> "AuthoringWaterConstraint":
        if len(set(self.allowed_liquids)) != len(self.allowed_liquids):
            raise ValueError("water.allowed_liquids에 중복된 액체 ID가 있다")
        unknown = [liq for liq in self.allowed_liquids if liq not in LIQUID_IDS]
        if unknown:
            raise ValueError(
                f"water.allowed_liquids에 알 수 없는 액체 ID({', '.join(unknown)})가 있다; 지원: {', '.join(LIQUID_IDS)}"
            )
        if self.mode == "forbidden":
            if self.allowed_liquids or self.min_depth_m is not None or self.max_depth_m is not None:
                raise ValueError("water.mode='forbidden'일 때는 allowed_liquids나 수심 한도를 함께 지정할 수 없다")
        if self.min_depth_m is not None and self.max_depth_m is not None and self.min_depth_m > self.max_depth_m:
            raise ValueError(
                f"water.min_depth_m({self.min_depth_m:g} m)은 max_depth_m({self.max_depth_m:g} m)보다 클 수 없다"
            )
        return self


class AuthoringStartCondition(_Strict):
    """Initial-state constraints on a candidate `Project`."""

    spawn_box: Box | None = None
    required_instances: tuple[_Id, ...] = ()
    required_roles: tuple[PartRole, ...] = ()
    forbidden_roles: tuple[PartRole, ...] = ()

    @model_validator(mode="after")
    def _consistent(self) -> "AuthoringStartCondition":
        if len(set(self.required_instances)) != len(self.required_instances):
            raise ValueError("start.required_instances에 중복된 인스턴스 ID가 있다")
        if len(set(self.required_roles)) != len(self.required_roles):
            raise ValueError("start.required_roles에 중복된 부품 역할이 있다")
        if len(set(self.forbidden_roles)) != len(self.forbidden_roles):
            raise ValueError("start.forbidden_roles에 중복된 금지 역할이 있다")
        overlap = sorted(r.value for r in set(self.required_roles) & set(self.forbidden_roles))
        if overlap:
            raise ValueError(f"필수 역할과 금지 역할이 겹친다: {', '.join(overlap)}")
        return self


class AuthoringMissionBudget(_Strict):
    """Resource budget limits in SI units plus optional cited USD cost cap."""

    max_parts: _PositiveInt | None = None
    max_unique_parts: _PositiveInt | None = None
    max_mass_kg: _Positive | None = None
    max_wet_mass_kg: _Positive | None = None
    max_energy_j: _Positive | None = None
    max_power_w: _Positive | None = None
    max_cost_usd: _Positive | None = None
    max_actuators: int | None = Field(default=None, strict=True, ge=0)

    @model_validator(mode="after")
    def _consistent(self) -> "AuthoringMissionBudget":
        if (
            self.max_parts is not None
            and self.max_unique_parts is not None
            and self.max_unique_parts > self.max_parts
        ):
            raise ValueError("budget.max_unique_parts는 budget.max_parts보다 클 수 없다")
        if (
            self.max_mass_kg is not None
            and self.max_wet_mass_kg is not None
            and self.max_wet_mass_kg < self.max_mass_kg
        ):
            raise ValueError("budget.max_wet_mass_kg(총질량)는 budget.max_mass_kg(건조질량)보다 작을 수 없다")
        return self

    def configured_metrics(self) -> tuple[str, ...]:
        names = (
            "max_parts",
            "max_unique_parts",
            "max_mass_kg",
            "max_wet_mass_kg",
            "max_energy_j",
            "max_power_w",
            "max_cost_usd",
            "max_actuators",
        )
        return tuple(name for name in names if getattr(self, name) is not None)


class AuthoringVerdictCriterion(StrEnum):
    """Monte Carlo verdict statistic compared against `min_p_success`."""

    P_SUCCESS = "p_success"
    CI_LOW = "ci_low"


class AuthoringVerdictRequirement(_Strict):
    """V1 Monte Carlo verdict criteria for passing a mission."""

    duration_s: _Positive
    min_samples: int = Field(default=DEFAULT_VERDICT_SAMPLES, strict=True, ge=MIN_VERDICT_SAMPLES)
    min_p_success: Annotated[float, Field(allow_inf_nan=False, gt=0.0, le=1.0)] = DEFAULT_VERDICT_MIN_P_SUCCESS
    criterion: AuthoringVerdictCriterion = AuthoringVerdictCriterion.CI_LOW
    max_undetermined_fraction: _UnitInterval = 0.0
    require_all_random_applied: bool = False


class AuthoringScoringFormula(_Strict):
    """Deterministic mission scoring weights grounded in Monte Carlo reliability."""

    base_points: _Positive = 100.0
    reliability_metric: AuthoringVerdictCriterion = AuthoringVerdictCriterion.P_SUCCESS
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


class MissionSpec(_Strict):
    """Validated, code-free mission specification emitted by M-02 authoring tools (wire-compatible with M-01 `MissionDef`)."""

    schema_version: Literal[1] = MISSION_AUTHORING_SCHEMA_VERSION
    id: _Id
    title: _NonEmpty
    description: _Description = "Mission specification"
    planet: _Id
    start: AuthoringStartCondition = Field(default_factory=AuthoringStartCondition)
    terrain: AuthoringTerrainConstraint = Field(default_factory=AuthoringTerrainConstraint)
    water: AuthoringWaterConstraint = Field(default_factory=AuthoringWaterConstraint)
    budget: AuthoringMissionBudget = Field(default_factory=AuthoringMissionBudget)
    goal: Goal
    verdict: AuthoringVerdictRequirement
    scoring: AuthoringScoringFormula = Field(default_factory=AuthoringScoringFormula)
    provenance: Provenance | None = None

    @model_validator(mode="before")
    @classmethod
    def _reject_planet_constants(cls, data: Any) -> Any:
        return _reject_planet_constant_keys(data, "MissionSpec")

    @model_validator(mode="after")
    def _validate_text_and_environment(self) -> "MissionSpec":
        _non_blank(self.title, "미션 제목(title)")
        _non_blank(self.description, "미션 설명(description)")
        if self.planet not in BODY_IDS:
            raise ValueError(
                f"알 수 없는 행성 '{self.planet}'이다; 지원 행성: {', '.join(BODY_IDS)}"
            )
        if self.water.mode != "forbidden" and not self.water.allow_non_natural_surface_liquid:
            body = load_body(self.planet)
            natural = set(body.surface_liquids.liquids)
            if self.water.mode == "required" and not natural:
                raise ValueError(
                    f"행성 '{self.planet}' 표면에는 자연 액체가 없다({body.surface_liquids.note}). "
                    "비자연 수역을 명시적으로 허용하려면 water.allow_non_natural_surface_liquid=True로 설정해야 한다"
                )
            for liq in self.water.allowed_liquids:
                if not has_natural_surface_liquid(self.planet, liq):
                    raise ValueError(
                        f"액체 '{liq}'는 행성 '{self.planet}' 표면에 자연적으로 존재하지 않는다. "
                        "비자연 수역을 명시적으로 허용하려면 water.allow_non_natural_surface_liquid=True로 설정해야 한다"
                    )
        return self


# --- Deterministic canonical JSON & hashing ----------------------------------------------------------------


def _canonical_timestamp(dt: datetime) -> str:
    if dt.tzinfo is None:
        raise ValueError(f"시간대(tzinfo)가 없는 시각은 정규화할 수 없다: {dt!r}")
    u = dt.astimezone(timezone.utc)
    fraction = f".{u.microsecond:06d}".rstrip("0") if u.microsecond else ""
    return f"{u.year:04d}-{u.month:02d}-{u.day:02d}T{u.hour:02d}:{u.minute:02d}:{u.second:02d}{fraction}Z"


def _normalize_float(val: float) -> float:
    if not math.isfinite(val):
        raise ValueError(f"유한하지 않은 숫자는 정규화할 수 없다: {val!r}")
    return 0.0 if val == 0.0 else float(val)


def _canonicalize_condition(c: Condition) -> dict[str, Any]:
    raw = c.model_dump(mode="json")
    if isinstance(c, LandingCondition):
        raw["touch"] = sorted(c.touch)
    elif isinstance(c, NoBreakCondition):
        raw["joints"] = sorted(c.joints)
    elif isinstance(c, ReachCondition):
        raw["region"] = {
            "max": {k: _normalize_float(v) for k, v in raw["region"]["max"].items()},
            "min": {k: _normalize_float(v) for k, v in raw["region"]["min"].items()},
        }
    return _normalize_nested(raw)


def _normalize_nested(obj: Any) -> Any:
    if isinstance(obj, dict):
        return {k: _normalize_nested(obj[k]) for k in sorted(obj)}
    if isinstance(obj, list):
        return [_normalize_nested(item) for item in obj]
    if isinstance(obj, bool) or obj is None or isinstance(obj, (str, int)):
        return obj
    if isinstance(obj, float):
        return _normalize_float(obj)
    return obj


def canonical_mission_dict(spec: MissionSpec) -> dict[str, Any]:
    """Return a canonical, order-independent JSON-ready dictionary for `spec`.

    Set-like collections (`start.required_instances`, `start.required_roles`, `start.forbidden_roles`,
    `terrain.required_prop_ids`, `terrain.allowed_kinds`, `water.allowed_liquids`, `goal.conditions` by `id`,
    `landing.touch`, `no_break.joints`) are sorted canonically and timestamps normalized to UTC.
    """
    data = spec.model_dump(mode="json")
    data["start"]["required_instances"] = sorted(spec.start.required_instances)
    data["start"]["required_roles"] = sorted(r.value for r in spec.start.required_roles)
    data["start"]["forbidden_roles"] = sorted(r.value for r in spec.start.forbidden_roles)
    data["terrain"]["required_prop_ids"] = sorted(spec.terrain.required_prop_ids)
    if spec.terrain.allowed_kinds is not None:
        data["terrain"]["allowed_kinds"] = sorted(spec.terrain.allowed_kinds)
    data["water"]["allowed_liquids"] = sorted(spec.water.allowed_liquids)
    data["goal"]["conditions"] = [
        _canonicalize_condition(cond) for cond in sorted(spec.goal.conditions, key=lambda item: item.id)
    ]
    if spec.provenance is not None and spec.provenance.source.declared_at is not None:
        data["provenance"]["source"]["declared_at"] = _canonical_timestamp(spec.provenance.source.declared_at)
    return _normalize_nested(data)


def canonical_mission_json(spec: MissionSpec, *, indent: int | None = None) -> str:
    """Serialize `spec` to deterministic canonical JSON (UTF-8, sorted keys, canonical collection order).

    Pass `indent=2` for human-readable file output; default `indent=None` emits compact canonical JSON
    suitable for hashing and transport.
    """
    payload = canonical_mission_dict(spec)
    if indent is None:
        return json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return json.dumps(payload, sort_keys=True, indent=indent, ensure_ascii=False) + "\n"


def canonical_mission_hash(spec: MissionSpec) -> str:
    """Deterministic `sha256:` digest of `canonical_mission_json(spec)`."""
    return "sha256:" + hashlib.sha256(canonical_mission_json(spec).encode("utf-8")).hexdigest()


def load_mission_json(text: str) -> MissionSpec:
    """Parse and validate a JSON string into a `MissionSpec`."""
    return MissionSpec.model_validate_json(text)


def save_mission_json(spec: MissionSpec, path: Path, *, indent: int = 2) -> Path:
    """Write `spec` as canonical JSON to `path` and return `path`."""
    path.write_text(canonical_mission_json(spec, indent=indent), encoding="utf-8")
    return path


# --- Diagnostics with Korean reasons -----------------------------------------------------------------------


class DiagnosticSeverity(StrEnum):
    ERROR = "error"
    WARNING = "warning"
    INFO = "info"


class MissionDiagnosticCode(StrEnum):
    SCHEMA_INVALID = "schema_invalid"
    PLANET_CONSTANT_FORBIDDEN = "planet_constant_forbidden"
    UNKNOWN_PLANET = "unknown_planet"
    MISSING_GOAL = "missing_goal"
    TIME_LIMIT_WITHOUT_ACHIEVEMENT = "time_limit_without_achievement"
    TIME_LIMIT_EXCEEDS_DURATION = "time_limit_exceeds_duration"
    VERDICT_SAMPLES_TOO_LOW = "verdict_samples_too_low"
    MISSING_BUDGET = "missing_budget"
    BONUS_WITHOUT_BUDGET_LIMIT = "bonus_without_budget_limit"
    GOAL_INSTANCE_NOT_IN_START = "goal_instance_not_in_start"
    NON_NATURAL_WATER_DISCLOSURE = "non_natural_water_disclosure"
    WATER_DEPTH_CONFLICT = "water_depth_conflict"
    TERRAIN_CONFLICT = "terrain_conflict"
    MISSING_PROVENANCE = "missing_provenance"


class MissionDiagnostic(_Strict):
    """One structured diagnostic finding with a Korean reason."""

    code: MissionDiagnosticCode
    severity: DiagnosticSeverity
    path: str
    reason_ko: str = Field(min_length=1, max_length=600)


class MissionDiagnosticReport(_Strict):
    """Validation and authoring quality report for a mission spec or raw payload.

    Always carries `is_verdict = False` (V1): validating a mission specification is never a physical verdict.
    """

    mission_id: str | None = None
    planet: str | None = None
    valid: bool
    is_verdict: Literal[False] = False
    canonical_hash: str | None = None
    diagnostics: tuple[MissionDiagnostic, ...]
    labels: tuple[str, ...]

    @property
    def errors(self) -> tuple[MissionDiagnostic, ...]:
        return tuple(d for d in self.diagnostics if d.severity is DiagnosticSeverity.ERROR)

    @property
    def warnings(self) -> tuple[MissionDiagnostic, ...]:
        return tuple(d for d in self.diagnostics if d.severity is DiagnosticSeverity.WARNING)


def _translate_pydantic_error_ko(err: Mapping[str, Any]) -> tuple[MissionDiagnosticCode, str, str]:
    loc_parts = [str(part) for part in err.get("loc", ())]
    path = ".".join(loc_parts) if loc_parts else "mission"
    msg = str(err.get("msg", ""))
    err_type = str(err.get("type", ""))

    if "행성 상수" in msg or any(part in PLANET_CONSTANT_NAMES for part in loc_parts):
        return (
            MissionDiagnosticCode.PLANET_CONSTANT_FORBIDDEN,
            path,
            f"행성 상수는 미션 문서에 직접 적을 수 없다({path}): planet ID만 지정하고 값은 data/bodies에서 읽는다",
        )
    if path == "planet" or "알 수 없는 행성" in msg:
        return (
            MissionDiagnosticCode.UNKNOWN_PLANET,
            path,
            f"유효하지 않은 행성 ID다({path}): 지원 행성({', '.join(BODY_IDS)}) 중 하나를 지정해야 한다",
        )
    if path == "verdict.min_samples":
        return (
            MissionDiagnosticCode.VERDICT_SAMPLES_TOO_LOW,
            path,
            f"판정 최소 표본 수(verdict.min_samples)는 {MIN_VERDICT_SAMPLES} 이상이어야 한다(V1: 1회 미리보기 실행은 판정이 아니다)",
        )
    if "time_limit needs a reach, rotation or landing" in msg:
        return (
            MissionDiagnosticCode.TIME_LIMIT_WITHOUT_ACHIEVEMENT,
            "goal.conditions",
            "시간 제한(time_limit) 조건은 도달(reach)·회전(rotation)·착지(landing) 중 하나 이상과 함께 써야 한다",
        )
    if path.startswith("goal") and (err_type in ("missing", "too_short") or "at least 1" in msg):
        return (
            MissionDiagnosticCode.MISSING_GOAL,
            path,
            "미션에는 최소 1개 이상의 성공 조건(goal.conditions)이 필요하다",
        )
    if path.startswith("water"):
        return (
            MissionDiagnosticCode.WATER_DEPTH_CONFLICT,
            path,
            f"수역 제약({path})이 올바르지 않다: {msg}",
        )
    if path.startswith("terrain"):
        return (
            MissionDiagnosticCode.TERRAIN_CONFLICT,
            path,
            f"지형 제약({path})이 올바르지 않다: {msg}",
        )
    if err_type == "missing":
        return (
            MissionDiagnosticCode.SCHEMA_INVALID,
            path,
            f"필수 항목 '{path}'이(가) 비어 있다",
        )
    if err_type == "extra_forbidden":
        return (
            MissionDiagnosticCode.SCHEMA_INVALID,
            path,
            f"허용되지 않은 필드 '{path}'가 포함됐다",
        )
    if "greater_than" in err_type or "greater_than_equal" in err_type:
        return (
            MissionDiagnosticCode.SCHEMA_INVALID,
            path,
            f"'{path}'의 수치 범위를 벗어났다({msg})",
        )
    if "string_pattern_mismatch" in err_type:
        return (
            MissionDiagnosticCode.SCHEMA_INVALID,
            path,
            f"'{path}'의 식별자 형식이 잘못됐다(영소문자·숫자·하이픈·밑줄 규칙 위반)",
        )
    return (
        MissionDiagnosticCode.SCHEMA_INVALID,
        path,
        f"'{path}' 항목 검증에 실패했다: {msg}",
    )


def _check_semantic_diagnostics(spec: MissionSpec) -> tuple[list[MissionDiagnostic], list[str]]:
    diagnostics: list[MissionDiagnostic] = []
    labels = [
        AUTHORING_NOT_VERDICT_LABEL,
        AUTHORING_PLANET_DATA_LABEL,
        AUTHORING_V1_SAMPLES_LABEL,
    ]

    # 1. Time limit vs verdict duration_s
    for cond in spec.goal.conditions:
        if isinstance(cond, TimeLimitCondition) and cond.seconds > spec.verdict.duration_s + 1e-12:
            diagnostics.append(
                MissionDiagnostic(
                    code=MissionDiagnosticCode.TIME_LIMIT_EXCEEDS_DURATION,
                    severity=DiagnosticSeverity.ERROR,
                    path=f"goal.conditions.{cond.id}.seconds",
                    reason_ko=(
                        f"시간 제한 조건 '{cond.id}'({cond.seconds:g} s)이 판정 시뮬레이션 시간 "
                        f"verdict.duration_s({spec.verdict.duration_s:g} s)보다 길어 제한 시각까지 평가할 수 없다"
                    ),
                )
            )

    # 2. Scoring bonus weights referencing unset budgets
    bonus_pairs = (
        ("mass_bonus_weight", spec.scoring.mass_bonus_weight, spec.budget.max_mass_kg, "budget.max_mass_kg", "질량"),
        (
            "energy_bonus_weight",
            spec.scoring.energy_bonus_weight,
            spec.budget.max_energy_j,
            "budget.max_energy_j",
            "에너지",
        ),
        (
            "power_bonus_weight",
            spec.scoring.power_bonus_weight,
            spec.budget.max_power_w,
            "budget.max_power_w",
            "출력",
        ),
        ("cost_bonus_weight", spec.scoring.cost_bonus_weight, spec.budget.max_cost_usd, "budget.max_cost_usd", "비용"),
        (
            "part_count_bonus_weight",
            spec.scoring.part_count_bonus_weight,
            spec.budget.max_parts,
            "budget.max_parts",
            "부품 수",
        ),
    )
    for weight_name, weight_val, budget_val, budget_path, label_ko in bonus_pairs:
        if weight_val > 0.0 and budget_val is None:
            diagnostics.append(
                MissionDiagnostic(
                    code=MissionDiagnosticCode.BONUS_WITHOUT_BUDGET_LIMIT,
                    severity=DiagnosticSeverity.WARNING,
                    path=f"scoring.{weight_name}",
                    reason_ko=(
                        f"{label_ko} 절감 보너스(scoring.{weight_name}={weight_val:g})가 설정됐지만 "
                        f"대응 예산 한도({budget_path})가 없어 보너스가 항상 0점이 된다"
                    ),
                )
            )

    # 3. Budget completely empty warning
    if not spec.budget.configured_metrics():
        diagnostics.append(
            MissionDiagnostic(
                code=MissionDiagnosticCode.MISSING_BUDGET,
                severity=DiagnosticSeverity.WARNING,
                path="budget",
                reason_ko="자원 예산(질량·에너지·부품 수·출력 등)이 하나도 설정되지 않았다",
            )
        )

    # 4. Goal instances vs start.required_instances hint
    if spec.start.required_instances:
        req_set = set(spec.start.required_instances)
        referenced: set[str] = set()
        for cond in spec.goal.conditions:
            if hasattr(cond, "instance"):
                referenced.add(getattr(cond, "instance"))
            if isinstance(cond, LandingCondition):
                referenced.update(cond.touch)
        unlisted = sorted(referenced - req_set)
        if unlisted:
            diagnostics.append(
                MissionDiagnostic(
                    code=MissionDiagnosticCode.GOAL_INSTANCE_NOT_IN_START,
                    severity=DiagnosticSeverity.WARNING,
                    path="start.required_instances",
                    reason_ko=(
                        f"목표 조건이 참조하는 인스턴스({', '.join(unlisted)})가 "
                        "start.required_instances 목록에 들어 있지 않다"
                    ),
                )
            )

    # 5. Non-natural surface liquid disclosure
    if spec.water.mode != "forbidden":
        body = load_body(spec.planet)
        natural = set(body.surface_liquids.liquids)
        non_natural_requested = (not natural and spec.water.mode == "required") or any(
            liq not in natural for liq in spec.water.allowed_liquids
        )
        if non_natural_requested and spec.water.allow_non_natural_surface_liquid:
            labels.append(AUTHORING_NON_NATURAL_LIQUID_LABEL_TEMPLATE.format(planet=spec.planet))
            diagnostics.append(
                MissionDiagnostic(
                    code=MissionDiagnosticCode.NON_NATURAL_WATER_DISCLOSURE,
                    severity=DiagnosticSeverity.INFO,
                    path="water.allow_non_natural_surface_liquid",
                    reason_ko=(
                        f"행성 '{spec.planet}' 표면에 자연 액체가 없으므로 비자연 수역 허용은 "
                        "사용자 선언 조건으로 표기된다"
                    ),
                )
            )

    # 6. Provenance reminder
    if spec.provenance is None:
        diagnostics.append(
            MissionDiagnostic(
                code=MissionDiagnosticCode.MISSING_PROVENANCE,
                severity=DiagnosticSeverity.INFO,
                path="provenance",
                reason_ko="미션 출처·작성자 정보(provenance)가 비어 있다; 배지와 출처를 함께 남기면 추적이 쉽다",
            )
        )

    return diagnostics, labels


def validate_mission_spec(
    mission_or_payload: MissionSpec | Mapping[str, Any] | str,
) -> MissionDiagnosticReport:
    """Validate a `MissionSpec`, raw dict payload, or JSON string and return structured Korean diagnostics.

    Never raises on invalid user input; instead returns `valid=False` with Korean `reason_ko` entries.
    """
    raw_id: str | None = None
    raw_planet: str | None = None
    spec: MissionSpec | None = None

    if isinstance(mission_or_payload, MissionSpec):
        spec = mission_or_payload
        raw_id = spec.id
        raw_planet = spec.planet
    else:
        data: Any
        if isinstance(mission_or_payload, str):
            try:
                data = json.loads(mission_or_payload)
            except json.JSONDecodeError as exc:
                return MissionDiagnosticReport(
                    mission_id=None,
                    planet=None,
                    valid=False,
                    canonical_hash=None,
                    diagnostics=(
                        MissionDiagnostic(
                            code=MissionDiagnosticCode.SCHEMA_INVALID,
                            severity=DiagnosticSeverity.ERROR,
                            path="json",
                            reason_ko=f"JSON 구문 오류(줄 {exc.lineno}, 열 {exc.colno}): {exc.msg}",
                        ),
                    ),
                    labels=(
                        AUTHORING_NOT_VERDICT_LABEL,
                        AUTHORING_PLANET_DATA_LABEL,
                        AUTHORING_V1_SAMPLES_LABEL,
                    ),
                )
        else:
            data = mission_or_payload

        if isinstance(data, Mapping):
            raw_id = data.get("id") if isinstance(data.get("id"), str) else None
            raw_planet = data.get("planet") if isinstance(data.get("planet"), str) else None

        try:
            spec = MissionSpec.model_validate(data)
        except ValidationError as exc:
            diags: list[MissionDiagnostic] = []
            for err in exc.errors():
                code, path, reason_ko = _translate_pydantic_error_ko(err)
                diags.append(
                    MissionDiagnostic(
                        code=code,
                        severity=DiagnosticSeverity.ERROR,
                        path=path,
                        reason_ko=reason_ko,
                    )
                )
            return MissionDiagnosticReport(
                mission_id=raw_id,
                planet=raw_planet,
                valid=False,
                canonical_hash=None,
                diagnostics=tuple(diags),
                labels=(
                    AUTHORING_NOT_VERDICT_LABEL,
                    AUTHORING_PLANET_DATA_LABEL,
                    AUTHORING_V1_SAMPLES_LABEL,
                ),
            )

    semantic_diags, labels = _check_semantic_diagnostics(spec)
    has_errors = any(d.severity is DiagnosticSeverity.ERROR for d in semantic_diags)
    return MissionDiagnosticReport(
        mission_id=spec.id,
        planet=spec.planet,
        valid=not has_errors,
        canonical_hash=None if has_errors else canonical_mission_hash(spec),
        diagnostics=tuple(semantic_diags),
        labels=tuple(dict.fromkeys(labels)),
    )


# --- Fluent MissionBuilder (code-free programmatic & declarative authoring) --------------------------------


class MissionBuilder:
    """Fluent, immutable-output builder for authoring a `MissionSpec` without writing mission-specific code.

    Example:
        spec = (
            MissionBuilder(id="mars-hill-climb", title="화성 경사로 등판", planet="mars")
            .with_description("화성 평지 경사로를 넘어 목표 구역에 도달한다")
            .with_terrain(required_prop_ids=("ramp-1",), allowed_kinds=("ramp",), max_ramp_incline_rad=0.35)
            .with_budget(max_mass_kg=120.0, max_energy_j=150000.0, max_parts=18)
            .add_reach(id="top", instance="chassis", min_point=(8.0, -2.0, 1.0), max_point=(12.0, 2.0, 4.0))
            .add_time_limit(id="deadline", seconds=12.0)
            .add_no_break(id="intact")
            .with_verdict(duration_s=15.0, min_samples=15, min_p_success=0.8)
            .build()
        )
    """

    def __init__(
        self,
        *,
        id: str,
        title: str,
        planet: str = "earth",
        description: str = "Mission specification",
    ) -> None:
        self._id = id
        self._title = title
        self._planet = planet
        self._description = description
        self._start = AuthoringStartCondition()
        self._terrain = AuthoringTerrainConstraint()
        self._water = AuthoringWaterConstraint()
        self._budget = AuthoringMissionBudget()
        self._conditions: list[Condition] = []
        self._verdict: AuthoringVerdictRequirement | None = None
        self._scoring = AuthoringScoringFormula()
        self._provenance: Provenance | None = None

    @classmethod
    def from_spec(cls, spec: MissionSpec) -> "MissionBuilder":
        """Create a mutable builder initialized from an existing `MissionSpec`."""
        b = cls(id=spec.id, title=spec.title, planet=spec.planet, description=spec.description)
        b._start = spec.start
        b._terrain = spec.terrain
        b._water = spec.water
        b._budget = spec.budget
        b._conditions = list(spec.goal.conditions)
        b._verdict = spec.verdict
        b._scoring = spec.scoring
        b._provenance = spec.provenance
        return b

    def with_planet(self, planet: str) -> "MissionBuilder":
        self._planet = planet
        return self

    def with_title(self, title: str) -> "MissionBuilder":
        self._title = title
        return self

    def with_description(self, description: str) -> "MissionBuilder":
        self._description = description
        return self

    def with_start(
        self,
        *,
        spawn_box: Box | tuple[tuple[float, float, float], tuple[float, float, float]] | None = None,
        required_instances: Sequence[str] = (),
        required_roles: Sequence[PartRole | str] = (),
        forbidden_roles: Sequence[PartRole | str] = (),
    ) -> "MissionBuilder":
        box_obj: Box | None
        if spawn_box is None or isinstance(spawn_box, Box):
            box_obj = spawn_box
        else:
            lo, hi = spawn_box
            box_obj = Box(
                min=Point(x=lo[0], y=lo[1], z=lo[2]),
                max=Point(x=hi[0], y=hi[1], z=hi[2]),
            )
        self._start = AuthoringStartCondition(
            spawn_box=box_obj,
            required_instances=tuple(required_instances),
            required_roles=tuple(PartRole(r) for r in required_roles),
            forbidden_roles=tuple(PartRole(r) for r in forbidden_roles),
        )
        return self

    def with_terrain(
        self,
        *,
        required_prop_ids: Sequence[str] = (),
        allowed_kinds: Sequence[Literal["ramp", "step"]] | None = None,
        max_props: int | None = None,
        max_ramp_incline_rad: float | None = None,
        max_step_height_m: float | None = None,
        forbid_custom_props: bool = False,
    ) -> "MissionBuilder":
        self._terrain = AuthoringTerrainConstraint(
            required_prop_ids=tuple(required_prop_ids),
            allowed_kinds=None if allowed_kinds is None else tuple(allowed_kinds),
            max_props=max_props,
            max_ramp_incline_rad=max_ramp_incline_rad,
            max_step_height_m=max_step_height_m,
            forbid_custom_props=forbid_custom_props,
        )
        return self

    def with_water(
        self,
        *,
        mode: Literal["forbidden", "optional", "required"] = "optional",
        allowed_liquids: Sequence[str] = (),
        min_depth_m: float | None = None,
        max_depth_m: float | None = None,
        surface_elevation_m: float | None = None,
        allow_non_natural_surface_liquid: bool = False,
    ) -> "MissionBuilder":
        self._water = AuthoringWaterConstraint(
            mode=mode,
            allowed_liquids=tuple(allowed_liquids),
            min_depth_m=min_depth_m,
            max_depth_m=max_depth_m,
            surface_elevation_m=surface_elevation_m,
            allow_non_natural_surface_liquid=allow_non_natural_surface_liquid,
        )
        return self

    def with_budget(
        self,
        *,
        max_parts: int | None = None,
        max_unique_parts: int | None = None,
        max_mass_kg: float | None = None,
        max_wet_mass_kg: float | None = None,
        max_energy_j: float | None = None,
        max_power_w: float | None = None,
        max_cost_usd: float | None = None,
        max_actuators: int | None = None,
    ) -> "MissionBuilder":
        self._budget = AuthoringMissionBudget(
            max_parts=max_parts,
            max_unique_parts=max_unique_parts,
            max_mass_kg=max_mass_kg,
            max_wet_mass_kg=max_wet_mass_kg,
            max_energy_j=max_energy_j,
            max_power_w=max_power_w,
            max_cost_usd=max_cost_usd,
            max_actuators=max_actuators,
        )
        return self

    def add_condition(self, condition: Condition) -> "MissionBuilder":
        self._conditions.append(condition)
        return self

    def add_reach(
        self,
        *,
        id: str,
        instance: str,
        min_point: tuple[float, float, float] | Point,
        max_point: tuple[float, float, float] | Point,
    ) -> "MissionBuilder":
        p_min = min_point if isinstance(min_point, Point) else Point(x=min_point[0], y=min_point[1], z=min_point[2])
        p_max = max_point if isinstance(max_point, Point) else Point(x=max_point[0], y=max_point[1], z=max_point[2])
        return self.add_condition(
            ReachCondition(kind="reach", id=id, instance=instance, region=Box(min=p_min, max=p_max))
        )

    def add_rotation(
        self,
        *,
        id: str,
        instance: str,
        axis: Literal["x", "y", "z"],
        angle_deg: float,
    ) -> "MissionBuilder":
        return self.add_condition(
            RotationCondition(kind="rotation", id=id, instance=instance, axis=axis, angle_deg=angle_deg)
        )

    def add_landing(
        self,
        *,
        id: str,
        instance: str,
        max_tilt_deg: float,
        max_speed_m_s: float,
        touch: Sequence[str] = (),
    ) -> "MissionBuilder":
        return self.add_condition(
            LandingCondition(
                kind="landing",
                id=id,
                instance=instance,
                max_tilt_deg=max_tilt_deg,
                max_speed_m_s=max_speed_m_s,
                touch=tuple(touch),
            )
        )

    def add_time_limit(self, *, id: str, seconds: float) -> "MissionBuilder":
        return self.add_condition(TimeLimitCondition(kind="time_limit", id=id, seconds=seconds))

    def add_no_break(self, *, id: str, joints: Sequence[str] = ()) -> "MissionBuilder":
        return self.add_condition(NoBreakCondition(kind="no_break", id=id, joints=tuple(joints)))

    def clear_conditions(self) -> "MissionBuilder":
        self._conditions.clear()
        return self

    def with_verdict(
        self,
        *,
        duration_s: float,
        min_samples: int = DEFAULT_VERDICT_SAMPLES,
        min_p_success: float = DEFAULT_VERDICT_MIN_P_SUCCESS,
        criterion: AuthoringVerdictCriterion | str = AuthoringVerdictCriterion.CI_LOW,
        max_undetermined_fraction: float = 0.0,
        require_all_random_applied: bool = False,
    ) -> "MissionBuilder":
        self._verdict = AuthoringVerdictRequirement(
            duration_s=duration_s,
            min_samples=min_samples,
            min_p_success=min_p_success,
            criterion=AuthoringVerdictCriterion(criterion),
            max_undetermined_fraction=max_undetermined_fraction,
            require_all_random_applied=require_all_random_applied,
        )
        return self

    def with_scoring(
        self,
        *,
        base_points: float = 100.0,
        reliability_metric: AuthoringVerdictCriterion | str = AuthoringVerdictCriterion.P_SUCCESS,
        mass_bonus_weight: float = 0.0,
        energy_bonus_weight: float = 0.0,
        power_bonus_weight: float = 0.0,
        cost_bonus_weight: float = 0.0,
        part_count_bonus_weight: float = 0.0,
        fail_multiplier: float = 0.0,
    ) -> "MissionBuilder":
        self._scoring = AuthoringScoringFormula(
            base_points=base_points,
            reliability_metric=AuthoringVerdictCriterion(reliability_metric),
            mass_bonus_weight=mass_bonus_weight,
            energy_bonus_weight=energy_bonus_weight,
            power_bonus_weight=power_bonus_weight,
            cost_bonus_weight=cost_bonus_weight,
            part_count_bonus_weight=part_count_bonus_weight,
            fail_multiplier=fail_multiplier,
        )
        return self

    def with_provenance(
        self,
        *,
        badge: Badge | str = Badge.DECLARED,
        ref: str,
        declared_by: str | None = None,
        locator: str | None = None,
        url: str | None = None,
    ) -> "MissionBuilder":
        self._provenance = Provenance(
            badge=Badge(badge),
            source=Source(ref=ref, declared_by=declared_by, locator=locator, url=url),
        )
        return self

    def _raw_payload(self) -> dict[str, Any]:
        return {
            "schema_version": MISSION_AUTHORING_SCHEMA_VERSION,
            "id": self._id,
            "title": self._title,
            "description": self._description,
            "planet": self._planet,
            "start": self._start.model_dump(mode="python"),
            "terrain": self._terrain.model_dump(mode="python"),
            "water": self._water.model_dump(mode="python"),
            "budget": self._budget.model_dump(mode="python"),
            "goal": {"conditions": [c.model_dump(mode="python") for c in self._conditions]},
            "verdict": None if self._verdict is None else self._verdict.model_dump(mode="python"),
            "scoring": self._scoring.model_dump(mode="python"),
            "provenance": None if self._provenance is None else self._provenance.model_dump(mode="python"),
        }

    def diagnose(self) -> MissionDiagnosticReport:
        """Validate the current builder state without raising and return Korean diagnostics."""
        return validate_mission_spec(self._raw_payload())

    def build(self) -> MissionSpec:
        """Build and validate the `MissionSpec`, raising `ValueError` with Korean reasons if invalid."""
        report = self.diagnose()
        if not report.valid:
            reasons = "; ".join(f"[{d.path}] {d.reason_ko}" for d in report.errors)
            raise ValueError(f"미션 정의가 유효하지 않다: {reasons}")
        assert self._verdict is not None
        return MissionSpec(
            id=self._id,
            title=self._title,
            description=self._description,
            planet=self._planet,
            start=self._start,
            terrain=self._terrain,
            water=self._water,
            budget=self._budget,
            goal=Goal(conditions=tuple(self._conditions)),
            verdict=self._verdict,
            scoring=self._scoring,
            provenance=self._provenance,
        )

    def to_canonical_json(self, *, indent: int | None = None) -> str:
        """Build and serialize directly to deterministic canonical JSON."""
        return canonical_mission_json(self.build(), indent=indent)


# --- Guided MissionDraftInterview (asks for goals / budgets / planet / terrain) ----------------------------


class MissionInterviewSlot(StrEnum):
    """Structured slots collected during a guided mission authoring interview."""

    IDENTITY = "identity"
    PLANET = "planet"
    TERRAIN = "terrain"
    WATER = "water"
    GOAL = "goal"
    BUDGET = "budget"
    VERDICT = "verdict"
    SCORING = "scoring"
    PROVENANCE = "provenance"


class MissionInterviewQuestion(_Strict):
    """One Korean authoring prompt emitted by `MissionDraftInterview`."""

    slot: MissionInterviewSlot
    prompt_ko: str = Field(min_length=1, max_length=300)
    required: bool
    reason_ko: str = Field(min_length=1, max_length=400)
    choices: tuple[str, ...] = ()


class MissionDraftInterview:
    """Interactive draft & interview state for creating a `MissionSpec` without writing code.

    Guides an author (or agent) step by step across:
    1. Identity (`id`, `title`, `description`)
    2. Planet (`earth` | `mars` | `moon`, constants read from `data/bodies`, never inline)
    3. Terrain constraints (flat ground vs ramps/steps, limits)
    4. Goals (J-02a conditions: `reach`, `rotation`, `landing`, `time_limit`, `no_break`)
    5. Budgets (mass, wet mass, energy, power, parts, cost)
    6. Verdict criteria (V1 Monte Carlo `duration_s`, `min_samples >= 2`, `min_p_success`, `criterion`)
    7. Optional water, scoring, and provenance.
    """

    def __init__(
        self,
        *,
        id: str | None = None,
        title: str | None = None,
        description: str | None = None,
        planet: str | None = None,
    ) -> None:
        self.id: str | None = id
        self.title: str | None = title
        self.description: str | None = description
        self.planet: str | None = planet
        self.start: AuthoringStartCondition = AuthoringStartCondition()
        self.terrain: AuthoringTerrainConstraint | None = None
        self.water: AuthoringWaterConstraint = AuthoringWaterConstraint()
        self.budget: AuthoringMissionBudget | None = None
        self.conditions: list[Condition] = []
        self.verdict: AuthoringVerdictRequirement | None = None
        self.scoring: AuthoringScoringFormula = AuthoringScoringFormula()
        self.provenance: Provenance | None = None
        self._water_confirmed: bool = False
        self._scoring_confirmed: bool = False

    def next_questions(self, *, planets: Iterable[str] = BODY_IDS) -> tuple[MissionInterviewQuestion, ...]:
        """Return the ordered list of Korean questions still needed to finalize the mission."""
        known_planets = tuple(sorted(set(planets)))
        questions: list[MissionInterviewQuestion] = []

        if not self.id or not self.title or not self.title.strip():
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.IDENTITY,
                    prompt_ko="미션 ID(영소문자·숫자·하이픈)와 제목, 한 줄 설명을 입력해 주세요.",
                    required=True,
                    reason_ko="미션을 저장하고 식별하려면 고유 ID와 제목이 필요하다",
                )
            )

        if self.planet is None or self.planet not in known_planets:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.PLANET,
                    prompt_ko=f"어느 행성에서 진행하는 미션인가요? ({', '.join(known_planets)})",
                    required=True,
                    reason_ko="중력·대기 밀도·지면 마찰을 data/bodies에서 읽기 위해 유효한 행성 ID가 필요하다",
                    choices=known_planets,
                )
            )

        if self.terrain is None:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.TERRAIN,
                    prompt_ko="지형 제약이 있나요? (평지 그대로 / 경사로·턱 소품 필수 ID·종류·경사/높이 한도)",
                    required=True,
                    reason_ko="지형 소품 허용 여부와 필수 배치를 명시해야 설계 조건을 일관되게 검사할 수 있다",
                    choices=("flat", "ramp", "step"),
                )
            )

        if not self.conditions:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.GOAL,
                    prompt_ko="성공 조건(목표)을 하나 이상 정해 주세요. (도달 reach / 회전 rotation / 착지 landing / 시간 제한 time_limit / 파단 금지 no_break)",
                    required=True,
                    reason_ko="J-02 성공 조건(Goal)이 있어야 시뮬레이션 궤적에서 미션 충족 여부를 평가할 수 있다",
                    choices=("reach", "rotation", "landing", "time_limit", "no_break"),
                )
            )

        if self.budget is None:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.BUDGET,
                    prompt_ko="자원 예산 한도(최대 건조/총 질량 kg, 배터리 에너지 J, 최대 출력 W, 부품 수, 인용 비용 USD)를 알려 주세요. 제한이 없으면 무제한으로 둘 수 있습니다.",
                    required=True,
                    reason_ko="미션 설계 제약을 분명히 하려면 질량·에너지·부품 수 등 예산 기준을 확정해야 한다",
                )
            )

        if self.verdict is None:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.VERDICT,
                    prompt_ko=f"몬테카를로 판정 기준을 정해 주세요: 시뮬레이션 시간(s), 최소 표본 수(기본 {DEFAULT_VERDICT_SAMPLES}, 최소 {MIN_VERDICT_SAMPLES}), 통과 확률 기준(기본 {DEFAULT_VERDICT_MIN_P_SUCCESS}).",
                    required=True,
                    reason_ko="V1 정직한 판정 원칙에 따라 1회 미리보기가 아닌 몬테카를로 표본 수와 통과 확률 기준이 필요하다",
                    choices=("ci_low", "p_success"),
                )
            )

        if not self._water_confirmed:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.WATER,
                    prompt_ko="수역(물) 제약이 필요한가요? (금지 forbidden / 선택 optional / 필수 required, 허용 액체 및 수심)",
                    required=False,
                    reason_ko="수역이 필요한 미션이라면 액체 종류와 수심·행성 자연 액체 여부를 명시해야 한다",
                    choices=("forbidden", "optional", "required"),
                )
            )

        if not self._scoring_confirmed:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.SCORING,
                    prompt_ko="점수 공식(기본 점수 및 질량·에너지·출력·부품 수 절감 보너스 가중치)을 조정할까요?",
                    required=False,
                    reason_ko="기본 점수 외에 경량화·저전력 보너스를 주려면 점수 가중치를 지정한다",
                )
            )

        if self.provenance is None:
            questions.append(
                MissionInterviewQuestion(
                    slot=MissionInterviewSlot.PROVENANCE,
                    prompt_ko="미션 작성자·출처 메모(provenance)를 남길까요?",
                    required=False,
                    reason_ko="V5 출처 기록을 위해 작성자와 참고 자료를 함께 저장할 수 있다",
                )
            )

        return tuple(questions)

    def answer_identity(self, *, id: str, title: str, description: str = "Mission specification") -> "MissionDraftInterview":
        self.id = id
        self.title = _non_blank(title, "미션 제목(title)")
        self.description = _non_blank(description, "미션 설명(description)")
        return self

    def answer_planet(self, planet: str, *, planets: Iterable[str] = BODY_IDS) -> "MissionDraftInterview":
        if isinstance(planet, Mapping):
            _reject_planet_constant_keys(planet, "planet 답변")
            raise ValueError("행성은 중력·대기 수치가 아니라 planet ID 문자열로 입력해야 한다")
        known = set(planets)
        if planet not in known:
            raise ValueError(f"알 수 없는 행성 '{planet}'이다; 지원 행성: {', '.join(sorted(known))}")
        self.planet = planet
        return self

    def answer_terrain(
        self,
        *,
        required_prop_ids: Sequence[str] = (),
        allowed_kinds: Sequence[Literal["ramp", "step"]] | None = None,
        max_props: int | None = None,
        max_ramp_incline_rad: float | None = None,
        max_step_height_m: float | None = None,
        forbid_custom_props: bool = False,
    ) -> "MissionDraftInterview":
        self.terrain = AuthoringTerrainConstraint(
            required_prop_ids=tuple(required_prop_ids),
            allowed_kinds=None if allowed_kinds is None else tuple(allowed_kinds),
            max_props=max_props,
            max_ramp_incline_rad=max_ramp_incline_rad,
            max_step_height_m=max_step_height_m,
            forbid_custom_props=forbid_custom_props,
        )
        return self

    def answer_water(
        self,
        *,
        mode: Literal["forbidden", "optional", "required"] = "optional",
        allowed_liquids: Sequence[str] = (),
        min_depth_m: float | None = None,
        max_depth_m: float | None = None,
        surface_elevation_m: float | None = None,
        allow_non_natural_surface_liquid: bool = False,
    ) -> "MissionDraftInterview":
        self.water = AuthoringWaterConstraint(
            mode=mode,
            allowed_liquids=tuple(allowed_liquids),
            min_depth_m=min_depth_m,
            max_depth_m=max_depth_m,
            surface_elevation_m=surface_elevation_m,
            allow_non_natural_surface_liquid=allow_non_natural_surface_liquid,
        )
        self._water_confirmed = True
        return self

    def answer_start(
        self,
        *,
        spawn_box: Box | None = None,
        required_instances: Sequence[str] = (),
        required_roles: Sequence[PartRole | str] = (),
        forbidden_roles: Sequence[PartRole | str] = (),
    ) -> "MissionDraftInterview":
        self.start = AuthoringStartCondition(
            spawn_box=spawn_box,
            required_instances=tuple(required_instances),
            required_roles=tuple(PartRole(r) for r in required_roles),
            forbidden_roles=tuple(PartRole(r) for r in forbidden_roles),
        )
        return self

    def answer_goal(self, conditions: Sequence[Condition]) -> "MissionDraftInterview":
        if not conditions:
            raise ValueError("목표 조건(goal)은 최소 1개 이상 입력해야 한다")
        validated = Goal(conditions=tuple(conditions))
        self.conditions = list(validated.conditions)
        return self

    def answer_budget(
        self,
        *,
        max_parts: int | None = None,
        max_unique_parts: int | None = None,
        max_mass_kg: float | None = None,
        max_wet_mass_kg: float | None = None,
        max_energy_j: float | None = None,
        max_power_w: float | None = None,
        max_cost_usd: float | None = None,
        max_actuators: int | None = None,
    ) -> "MissionDraftInterview":
        self.budget = AuthoringMissionBudget(
            max_parts=max_parts,
            max_unique_parts=max_unique_parts,
            max_mass_kg=max_mass_kg,
            max_wet_mass_kg=max_wet_mass_kg,
            max_energy_j=max_energy_j,
            max_power_w=max_power_w,
            max_cost_usd=max_cost_usd,
            max_actuators=max_actuators,
        )
        return self

    def answer_verdict(
        self,
        *,
        duration_s: float,
        min_samples: int = DEFAULT_VERDICT_SAMPLES,
        min_p_success: float = DEFAULT_VERDICT_MIN_P_SUCCESS,
        criterion: AuthoringVerdictCriterion | str = AuthoringVerdictCriterion.CI_LOW,
        max_undetermined_fraction: float = 0.0,
        require_all_random_applied: bool = False,
    ) -> "MissionDraftInterview":
        if isinstance(min_samples, bool) or not isinstance(min_samples, int) or min_samples < MIN_VERDICT_SAMPLES:
            raise ValueError(
                f"판정 최소 표본 수(min_samples)는 {MIN_VERDICT_SAMPLES} 이상이어야 한다(V1: 1회 미리보기 실행은 판정이 아니다)"
            )
        self.verdict = AuthoringVerdictRequirement(
            duration_s=duration_s,
            min_samples=min_samples,
            min_p_success=min_p_success,
            criterion=AuthoringVerdictCriterion(criterion),
            max_undetermined_fraction=max_undetermined_fraction,
            require_all_random_applied=require_all_random_applied,
        )
        return self

    def answer_scoring(
        self,
        *,
        base_points: float = 100.0,
        reliability_metric: AuthoringVerdictCriterion | str = AuthoringVerdictCriterion.P_SUCCESS,
        mass_bonus_weight: float = 0.0,
        energy_bonus_weight: float = 0.0,
        power_bonus_weight: float = 0.0,
        cost_bonus_weight: float = 0.0,
        part_count_bonus_weight: float = 0.0,
        fail_multiplier: float = 0.0,
    ) -> "MissionDraftInterview":
        self.scoring = AuthoringScoringFormula(
            base_points=base_points,
            reliability_metric=AuthoringVerdictCriterion(reliability_metric),
            mass_bonus_weight=mass_bonus_weight,
            energy_bonus_weight=energy_bonus_weight,
            power_bonus_weight=power_bonus_weight,
            cost_bonus_weight=cost_bonus_weight,
            part_count_bonus_weight=part_count_bonus_weight,
            fail_multiplier=fail_multiplier,
        )
        self._scoring_confirmed = True
        return self

    def answer_provenance(
        self,
        *,
        badge: Badge | str = Badge.DECLARED,
        ref: str,
        declared_by: str | None = None,
        locator: str | None = None,
        url: str | None = None,
    ) -> "MissionDraftInterview":
        self.provenance = Provenance(
            badge=Badge(badge),
            source=Source(ref=ref, declared_by=declared_by, locator=locator, url=url),
        )
        return self

    def to_builder(self) -> MissionBuilder:
        """Convert the completed draft into a `MissionBuilder`."""
        missing = [q for q in self.next_questions() if q.required]
        if missing:
            summary = "; ".join(f"{q.slot.value}: {q.reason_ko}" for q in missing)
            raise ValueError(f"미션 인터뷰 초안이 아직 완성되지 않았다: {summary}")
        assert self.id is not None and self.title is not None and self.planet is not None
        assert self.terrain is not None and self.budget is not None and self.verdict is not None
        builder = MissionBuilder(
            id=self.id,
            title=self.title,
            planet=self.planet,
            description=self.description or "Mission specification",
        )
        builder._start = self.start
        builder._terrain = self.terrain
        builder._water = self.water
        builder._budget = self.budget
        builder._conditions = list(self.conditions)
        builder._verdict = self.verdict
        builder._scoring = self.scoring
        builder._provenance = self.provenance
        return builder

    def finalize(self) -> tuple[MissionSpec, MissionDiagnosticReport]:
        """Finalize the interview into `(MissionSpec, MissionDiagnosticReport)`.

        Raises `ValueError` with Korean reasons if required interview slots are missing or invalid.
        """
        builder = self.to_builder()
        spec = builder.build()
        report = validate_mission_spec(spec)
        return spec, report


__all__ = [
    "AUTHORING_NON_NATURAL_LIQUID_LABEL_TEMPLATE",
    "AUTHORING_NOT_VERDICT_LABEL",
    "AUTHORING_PLANET_DATA_LABEL",
    "AUTHORING_V1_SAMPLES_LABEL",
    "DEFAULT_VERDICT_MIN_P_SUCCESS",
    "DEFAULT_VERDICT_SAMPLES",
    "MIN_VERDICT_SAMPLES",
    "MISSION_AUTHORING_SCHEMA_VERSION",
    "AuthoringMissionBudget",
    "AuthoringScoringFormula",
    "AuthoringStartCondition",
    "AuthoringTerrainConstraint",
    "AuthoringVerdictCriterion",
    "AuthoringVerdictRequirement",
    "AuthoringWaterConstraint",
    "DiagnosticSeverity",
    "MissionBuilder",
    "MissionDiagnostic",
    "MissionDiagnosticCode",
    "MissionDiagnosticReport",
    "MissionDraftInterview",
    "MissionInterviewQuestion",
    "MissionInterviewSlot",
    "MissionSpec",
    "canonical_mission_dict",
    "canonical_mission_hash",
    "canonical_mission_json",
    "load_mission_json",
    "save_mission_json",
    "validate_mission_spec",
]
