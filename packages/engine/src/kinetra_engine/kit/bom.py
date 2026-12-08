"""Deterministic Bill of Materials (BOM) and kit cost breakdown from a `Project` (K-01).

    extract_kit_bom(
        project,
        *,
        quotes=(),
        include_fastener_estimates=True,
        include_sensor_inference=True,
        cache=None,
        library_dir=None,
    ) -> KitBom
    bom_to_json(bom) -> str
    bom_to_csv(bom) -> str

Extracts a reproducible hardware kit BOM directly from `Project` (`DesignSpec` + `PartDef` + `Material`):

1. **Part lines (`parts`)**: every `DesignSpec.instances` item grouped deterministically by
   `(part_id, material_id, resolved_parameters)`. Each line carries quantity, instance ids,
   part role, category, catalog match/difference status against the shipped part library
   (`kinetra_engine.parts.library_hashes`), exact per-unit and subtotal dry mass (`assembly_mass`),
   optional propellant capacity mass for tanks (`tank_supply`), key specs, and V5 provenance badges.
   **Mass conservation invariant**: `sum(line.dry_mass_total_kg) == assembly_mass(design).total.value`
   (computed via `math.fsum` so order of instances in the project never changes totals).
2. **Material mass breakdown (`materials`)**: mass and volume aggregated per `Material.id`, plus
   a separate `declared_mass_total_kg` bucket for instances whose mass comes from `PartDef.mass_parameter`
   (e.g., commercial motors, batteries, payloads) rather than `density * volume`, and `propellant_mass_total_kg`
   for tank capacities. Material catalog matches are checked against `load_material_catalog` (`material_catalog.json`).
3. **Actuators, fasteners, and sensors (`actuators`, `fasteners`, `sensors`)**:
   - `actuators`: every `DesignSpec.actuators` entry with its driven instance, joint (for motors),
     supply instance (battery/tank), and key electrical/thrust specs from `PartDef`.
   - `fasteners`: explicit `[추정]` / `[확인 필요]` hardware fastener rows derived from the assembly's
     `DesignSpec.joints` (fixed / hinge / slider joint hardware is not modeled as solid instances in S1
     `DesignSpec`, so fastener counts are explicitly badged `estimate` with `[추정]` and `[확인 필요]`
     notes and NEVER folded into `dry_mass_total_kg` or fabricated prices).
   - `sensors`: explicit `[확인 필요]` sensor entries detected from part definitions (e.g., quadrature
     encoder referenced on a library motor datasheet) or flagged as unmodeled control-feedback sensors
     when actuators are present without dedicated sensor parts.
4. **Kit cost breakdown (`cost`) — strict V1/V5 honesty**:
   - **Never fabricates vendor prices.** The shipped material catalog and part library carry no vendor
     prices; by default every line has `unit_cost_usd = None`, `priced_lines = 0`, and
     `cited_subtotal_usd = None` with explicit `가격 없음` / `[확인 필요]` / `조달 필요` markers.
   - Callers may supply explicit `CostQuote` entries (`quotes=...`), each validated with a V5 `Badge`
     and `Source` (and optional `currency`, default `"USD"`).
   - **Cited-only total (`cited_subtotal_usd`)**: per K-01 DoD ("인용된 가격만 합산한다"), ONLY quotes
     with `badge == Badge.CITE` (which `Provenance` enforces must have `source.locator` or `source.url`)
     enter `cited_subtotal_usd`. Quotes with `Badge.ESTIMATE`, `Badge.DECLARED`, or `Badge.DEFAULT` are
     NEVER mixed into `cited_subtotal_usd`; they are kept separate in `estimated_or_declared_subtotal_usd`
     with `[추정]` / `[확인 필요]` tags. Unpriced lines are counted in `unpriced_line_count` and NEVER
     treated as `$0.00`.

Determinism:
- Operates on `canonical_order(project)` and `project_hash(project)` so two semantically identical
  projects with permuted instance/part/material/joint/actuator orders produce identical `KitBom`
  structures, JSON, and CSV byte-for-byte.
- Incomplete projects (missing `PartDef` or `Material`) are refused via `require_complete` (`ProjectIncomplete`).
"""

from __future__ import annotations

import csv
import io
import json
import math
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated

from kinetra_core import (
    BADGE_LABEL_KO,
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
    catalog_differences,
    definition_hash,
    load_material_catalog,
    material_catalog_hashes,
    project_hash,
    require_complete,
)
from kinetra_core.partdef import (
    BATTERY_ENERGY_CAPACITY,
    BATTERY_NOMINAL_VOLTAGE,
    MOTOR_RATED_VOLTAGE,
    THRUSTER_PROPELLANT_FLOW,
    THRUSTER_RATED_THRUST,
)
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from ..parts import PartCache, ShapeError, assembly_mass, library_hashes, tank_supply
from ..parts.library import LIBRARY_DIR
from ..statics.twr import BADGE_STRENGTH, weakest

KIT_BOM_SCHEMA_VERSION = "1.0.0"

BADGE_ESTIMATE_TAG = "[추정]"
"""Explicit tag for any estimated quantity or heuristic count (V1/V5)."""

BADGE_VERIFY_TAG = "[확인 필요]"
"""Explicit tag for any unverified procurement, pricing, or fastener/sensor item (V1/V5)."""

NO_PRICE_LABEL = "가격 없음"
SOURCING_REQUIRED_LABEL = "조달 필요"
CATALOG_MISMATCH_LABEL = "카탈로그와 다름"
UNVERIFIED_KIT_LABEL = "실물 검증 없음 · 제작 지침이 아닙니다"
ALL_PRICED_ONLY_RULE = "인용(cite) 출처가 확인된 단가만 확정 합계에 포함한다. 미견적 품목은 0원으로 처리하지 않는다."
FASTENER_HEURISTIC_NOTE = (
    "[추정] [확인 필요] 결합부(Joint) 수량에서 추정한 체결 하드웨어 목록이다. "
    "DesignSpec에 실물 볼트·베어링이 모델되지 않았으므로 조립 질량 합계에는 더하지 않으며, 규격·수량은 제작 전 확인이 필요하다."
)
SENSOR_INFERENCE_NOTE = (
    "[확인 필요] DesignSpec에는 독립 센서 부품 역할이 없으므로, 부품 데이터시트 문구(예: 엔코더)와 "
    "구동기 구성을 바탕으로 필요 센서 후보를 추출했다. 실제 센서 선정·배선·가격은 확인이 필요하다."
)

_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]


class BomError(ValueError):
    """Raised when BOM extraction or cost quote validation encounters an invalid input."""


class BomItemCategory(StrEnum):
    """High-level BOM category for kit organization."""

    STRUCTURE = "structure"
    ACTUATOR = "actuator"
    POWER_SUPPLY = "power_supply"
    DRIVETRAIN = "drivetrain"
    SUSPENSION = "suspension"
    MECHANISM = "mechanism"
    PAYLOAD = "payload"
    FASTENER = "fastener"
    SENSOR = "sensor"


class CostBasis(StrEnum):
    """How a `CostQuote` applies to a BOM line."""

    PER_UNIT = "per_unit"
    PER_KG = "per_kg"


class CostBadge(StrEnum):
    """Display status of a cost line under V5 provenance rules."""

    CITED = "cite"
    ESTIMATE = "estimate"
    DECLARED = "declared"
    DEFAULT = "default"
    UNPRICED = "unpriced"


_COST_BADGE_LABELS: dict[CostBadge, tuple[str, ...]] = {
    CostBadge.CITED: (BADGE_LABEL_KO[Badge.CITE],),
    CostBadge.ESTIMATE: (BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
    CostBadge.DECLARED: (BADGE_LABEL_KO[Badge.DECLARED], BADGE_VERIFY_TAG),
    CostBadge.DEFAULT: (BADGE_LABEL_KO[Badge.DEFAULT], BADGE_VERIFY_TAG),
    CostBadge.UNPRICED: (NO_PRICE_LABEL, SOURCING_REQUIRED_LABEL, BADGE_VERIFY_TAG),
}


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _order_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _v5_tags_for_badges(badges: Iterable[Badge], *, needs_verification: bool = False) -> tuple[str, ...]:
    ordered = _order_badges(badges)
    tags: list[str] = [BADGE_LABEL_KO[b] for b in ordered]
    if Badge.ESTIMATE in ordered and BADGE_ESTIMATE_TAG not in tags:
        tags.append(BADGE_ESTIMATE_TAG)
    if (needs_verification or Badge.DECLARED in ordered or Badge.DEFAULT in ordered or Badge.ESTIMATE in ordered) and (
        BADGE_VERIFY_TAG not in tags
    ):
        tags.append(BADGE_VERIFY_TAG)
    return tuple(tags)


class CostQuote(Provenance):
    """Caller-supplied price quote for a part, material, fastener, or sensor line.

    Carries mandatory V5 `badge` and `source` (`Provenance`):
    - Only `Badge.CITE` (with `source.locator` or `source.url`) enters `CostSummary.cited_subtotal_usd`.
    - `Badge.SIM` is rejected because prices cannot come from physics simulation.
    - `Badge.ESTIMATE`, `Badge.DECLARED`, and `Badge.DEFAULT` are accepted for budgeting visibility,
      tagged `[추정]` / `[확인 필요]`, and kept strictly out of `cited_subtotal_usd`.
    """

    target_kind: str = Field(pattern=r"^(part|material|fastener|sensor)$")
    target_id: str = Field(min_length=1, max_length=128)
    unit_cost: _NON_NEGATIVE_FINITE
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    basis: CostBasis = CostBasis.PER_UNIT
    vendor: str | None = Field(default=None, min_length=1, max_length=120)
    sku: str | None = Field(default=None, min_length=1, max_length=120)

    @field_validator("badge")
    @classmethod
    def _no_sim_price(cls, v: Badge) -> Badge:
        if v is Badge.SIM:
            raise ValueError("a price quote cannot carry badge 'sim': physics simulation does not produce vendor prices")
        return v

    @model_validator(mode="after")
    def _basis_matches_target(self) -> "CostQuote":
        if self.target_kind == "material" and self.basis is not CostBasis.PER_KG:
            raise ValueError("material cost quotes must use basis='per_kg'")
        if self.target_kind != "material" and self.basis is not CostBasis.PER_UNIT:
            raise ValueError(f"{self.target_kind} cost quotes must use basis='per_unit'")
        return self


class ParameterDigest(BaseModel):
    """Resolved parameter value on a BOM part line, retaining its V5 badge."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    value: float
    unit: Unit
    badge: Badge
    source_ref: str


class SpecDigest(BaseModel):
    """Key specification from `PartDef.specs`, retaining its V5 badge and source."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    value: float
    unit: Unit
    badge: Badge
    source_ref: str
    source_url: str | None = None


class BomPartLine(BaseModel):
    """One deterministic BOM line grouping identical part instances."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    line_id: str
    part_id: str
    part_name: str
    role: PartRole | None
    category: BomItemCategory
    quantity: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    material_id: str | None
    material_name: str | None
    uses_declared_mass: bool
    unit_dry_mass_kg: float
    total_dry_mass_kg: float
    unit_volume_m3: float
    total_volume_m3: float
    propellant_capacity_each_kg: float = 0.0
    propellant_capacity_total_kg: float = 0.0
    parameters: tuple[ParameterDigest, ...]
    specs: tuple[SpecDigest, ...]
    part_definition_hash: str
    in_shipped_library: bool
    catalog_differs: bool
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge
    status_tags: tuple[str, ...]


class MaterialMassRow(BaseModel):
    """Aggregated material usage across all solid instances that derive mass from material density."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    material_id: str
    material_name: str
    density_kg_m3: float
    density_badge: Badge
    density_source_ref: str
    instance_count: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    total_volume_m3: float
    total_mass_kg: float
    in_material_catalog: bool
    catalog_differs: bool
    status_tags: tuple[str, ...]


class ActuatorBomEntry(BaseModel):
    """Actuator inventory extracted from `DesignSpec.actuators`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    actuator_id: str
    kind: str
    instance_id: str
    part_id: str
    part_name: str
    joint_id: str | None
    supply_instance_id: str | None
    supply_part_id: str | None
    rated_voltage_v: float | None = None
    rated_thrust_n: float | None = None
    propellant_flow_kg_s: float | None = None
    supply_capacity_value: float | None = None
    supply_capacity_unit: Unit | None = None
    badges: tuple[Badge, ...]
    status_tags: tuple[str, ...]


class FastenerEstimate(BaseModel):
    """Heuristic fastener/bearing kit hardware inferred from assembly joints.

    Always explicitly marked `[추정]` and `[확인 필요]` because S1 `DesignSpec` models joints
    kinematically rather than as individual bolts/bearings. Never added to `dry_mass_total_kg`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    fastener_id: str
    joint_kind: JointKind
    description: str
    joint_ids: tuple[str, ...]
    joint_count: int = Field(ge=1)
    estimated_quantity: int = Field(ge=1)
    badge: Badge = Badge.ESTIMATE
    status_tags: tuple[str, ...]
    rationale: str


class SensorBomEntry(BaseModel):
    """Detected or recommended kit sensor entry, always retaining V5 provenance and `[확인 필요]` tags."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    sensor_id: str
    sensor_kind: str
    description: str
    quantity: int = Field(ge=1)
    related_instance_ids: tuple[str, ...]
    source_part_ids: tuple[str, ...]
    badge: Badge
    status_tags: tuple[str, ...]
    rationale: str


class CostBreakdownLine(BaseModel):
    """One cost line in the kit cost breakdown."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    line_id: str
    target_kind: str
    target_id: str
    label: str
    quantity: float
    quantity_unit: str
    basis: CostBasis
    unit_cost: float | None
    extended_cost: float | None
    currency: str | None
    cost_badge: CostBadge
    included_in_cited_total: bool
    vendor: str | None = None
    sku: str | None = None
    source_ref: str | None = None
    source_locator: str | None = None
    source_url: str | None = None
    status_tags: tuple[str, ...]


class CostSummary(BaseModel):
    """Honest kit cost breakdown separating cited quotes from estimates and unpriced items."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    currency: str
    lines: tuple[CostBreakdownLine, ...]
    total_line_count: int
    cited_line_count: int
    estimated_or_declared_line_count: int
    unpriced_line_count: int
    cited_subtotal: float | None
    estimated_or_declared_subtotal: float | None
    combined_non_binding_total: float | None
    all_lines_cited: bool
    pricing_rule: str = ALL_PRICED_ONLY_RULE
    status_tags: tuple[str, ...]


class KitBom(BaseModel):
    """Complete deterministic BOM and kit cost report for a `Project`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = KIT_BOM_SCHEMA_VERSION
    project_hash: str
    planet: str
    total_instance_count: int
    unique_part_line_count: int
    joint_count: int
    actuator_count: int
    dry_mass_total_kg: float
    material_derived_mass_kg: float
    declared_mass_total_kg: float
    propellant_mass_total_kg: float
    wet_mass_total_kg: float
    mass_input_badges: tuple[Badge, ...]
    mass_weakest_badge: Badge | None
    parts: tuple[BomPartLine, ...]
    materials: tuple[MaterialMassRow, ...]
    actuators: tuple[ActuatorBomEntry, ...]
    fasteners: tuple[FastenerEstimate, ...]
    sensors: tuple[SensorBomEntry, ...]
    cost: CostSummary
    labels: tuple[str, ...]
    notes: tuple[str, ...]


def _classify_part(part: PartDef) -> BomItemCategory:
    if part.role in (PartRole.MOTOR, PartRole.THRUSTER):
        return BomItemCategory.ACTUATOR
    if part.role in (PartRole.BATTERY, PartRole.TANK):
        return BomItemCategory.POWER_SUPPLY
    if part.role is PartRole.WHEEL:
        return BomItemCategory.DRIVETRAIN
    if part.role is PartRole.SPRING_DAMPER:
        return BomItemCategory.SUSPENSION
    if part.role is PartRole.SEPARATOR:
        return BomItemCategory.MECHANISM
    if part.mass_parameter is not None and ("payload" in part.id or "ballast" in part.id):
        return BomItemCategory.PAYLOAD
    return BomItemCategory.STRUCTURE


def _resolved_param_digests(part: PartDef, inst: Instance) -> tuple[ParameterDigest, ...]:
    overrides = {p.name: p for p in inst.parameters}
    digests: list[ParameterDigest] = []
    for pdef in sorted(part.parameters, key=lambda p: p.name):
        q: Quantity = overrides.get(pdef.name, pdef.default)
        digests.append(
            ParameterDigest(
                name=pdef.name,
                value=_clean_zero(q.value),
                unit=q.unit,
                badge=q.badge,
                source_ref=q.source.ref,
            )
        )
    return tuple(digests)


def _part_grouping_key(part: PartDef, inst: Instance, digests: tuple[ParameterDigest, ...]) -> tuple:
    # Two instances of the same part with identical effective dimensions/parameters and material share a BOM line.
    # For parts with `mass_parameter`, material is ignored by mass_properties, but we preserve `inst.material`
    # so distinct material assignments remain visible to procurement.
    param_sig = tuple((d.name, repr(d.value), d.unit.value) for d in digests)
    return (part.id, inst.material or "", param_sig)


def _spec_digests(part: PartDef) -> tuple[SpecDigest, ...]:
    return tuple(
        SpecDigest(
            name=s.name,
            value=_clean_zero(s.value),
            unit=s.unit,
            badge=s.badge,
            source_ref=s.source.ref,
            source_url=s.source.url,
        )
        for s in sorted(part.specs, key=lambda sp: sp.name)
    )


def _infer_fasteners(joints: tuple[Joint, ...]) -> tuple[FastenerEstimate, ...]:
    """Derive transparent `[추정]`/`[확인 필요]` fastener requirements from assembly joints.

    Heuristics (strictly labeled as `[추정]` / `[확인 필요]`):
    - Fixed joint (`fixed`): 4 fasteners (bolt/nut/washer set) per structural mounting interface.
    - Hinge joint (`hinge`): 1 shaft/pivot hardware kit (axle pin, bearings/bushings, retaining rings) per joint.
    - Slider joint (`slider`): 1 linear guide/rail fastener kit per joint.
    """
    by_kind: dict[JointKind, list[str]] = defaultdict(list)
    for j in joints:
        by_kind[j.kind].append(j.id)

    specs: list[tuple[JointKind, str, str, int, str]] = [
        (
            JointKind.FIXED,
            "fastener-fixed-mount-set",
            "고정 결합부 체결 세트(볼트·너트·와셔, 결합부당 4개 추정)",
            4,
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 고정 결합부(fixed joint) 1개당 4개 체결(M3~M6 등 규격 미확정)로 가정한 개략 수량.",
        ),
        (
            JointKind.HINGE,
            "fastener-hinge-pivot-kit",
            "회전 결합부 피벗 하드웨어 키트(축·베어링·고정링, 결합부당 1세트 추정)",
            1,
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 회전 결합부(hinge joint) 1개당 피벗 베어링/부싱 및 고정 키트 1세트로 가정.",
        ),
        (
            JointKind.SLIDER,
            "fastener-slider-guide-kit",
            "직선 결합부 가이드 체결 키트(가이드·스토퍼, 결합부당 1세트 추정)",
            1,
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 직선 결합부(slider joint) 1개당 슬라이드 가이드 체결 키트 1세트로 가정.",
        ),
    ]

    out: list[FastenerEstimate] = []
    for kind, fid, desc, per_joint, rationale in specs:
        jids = tuple(sorted(by_kind.get(kind, ())))
        if not jids:
            continue
        out.append(
            FastenerEstimate(
                fastener_id=fid,
                joint_kind=kind,
                description=desc,
                joint_ids=jids,
                joint_count=len(jids),
                estimated_quantity=len(jids) * per_joint,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=rationale,
            )
        )
    return tuple(out)


def _infer_sensors(design: DesignSpec) -> tuple[SensorBomEntry, ...]:
    """Extract integrated sensors mentioned on part datasheets and unmodeled feedback sensor candidates."""
    parts = {p.id: p for p in design.parts}
    out: list[SensorBomEntry] = []

    # 1. Integrated encoders explicitly described in part names/sources (e.g. Pololu 37D with 64 CPR encoder).
    encoder_instances: list[str] = []
    encoder_parts: set[str] = set()
    encoder_badges: list[Badge] = []
    for inst in design.instances:
        part = parts[inst.part]
        texts = [part.name] + [s.source.ref for s in part.specs] + [p.default.source.ref for p in part.parameters]
        if any("encoder" in t.casefold() for t in texts):
            encoder_instances.append(inst.id)
            encoder_parts.add(part.id)
            for s in part.specs:
                if "encoder" in s.source.ref.casefold():
                    encoder_badges.append(s.badge)
            for p in part.parameters:
                if "encoder" in p.default.source.ref.casefold():
                    encoder_badges.append(p.default.badge)
    if encoder_instances:
        b = weakest(encoder_badges) if encoder_badges else Badge.ESTIMATE
        out.append(
            SensorBomEntry(
                sensor_id="sensor-integrated-motor-encoder",
                sensor_kind="rotary_encoder",
                description="모터 내장 로터리 엔코더(부품 사양 기준 포함 여부 및 배선 확인 필요)",
                quantity=len(encoder_instances),
                related_instance_ids=tuple(sorted(encoder_instances)),
                source_part_ids=tuple(sorted(encoder_parts)),
                badge=b,
                status_tags=tuple(dict.fromkeys((*_v5_tags_for_badges((b,), needs_verification=True), BADGE_VERIFY_TAG))),
                rationale=(
                    f"{BADGE_VERIFY_TAG} 부품 정의(이름 또는 데이터시트 출처)에 'encoder'가 명시된 인스턴스 수. "
                    "단품 추가 구매가 아닌 모터 내장 구성인지, 제어기 인터페이스 배선이 필요한지 확인해야 한다."
                ),
            )
        )

    # 2. If the design has actuators, flag an IMU / telemetry sensor pack as unmodeled feedback candidate.
    if design.actuators:
        act_instances = tuple(sorted({a.instance for a in design.actuators}))
        inst_part = {i.id: i.part for i in design.instances}
        act_parts = tuple(sorted({inst_part[a.instance] for a in design.actuators}))
        out.append(
            SensorBomEntry(
                sensor_id="sensor-kit-imu-telemetry",
                sensor_kind="imu_telemetry",
                description="실측 비교용 IMU/자세 센서(시뮬 모델 미포함, 키트 실측 단계 확인 필요)",
                quantity=1,
                related_instance_ids=act_instances,
                source_part_ids=act_parts,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 구동기가 있는 설계를 K-02/K-03 실측 보정으로 "
                    "이어 갈 때 필요한 계측 센서 후보. DesignSpec에 모델되지 않았으며 질량·가격은 미확정이다."
                ),
            )
        )

    # 3. Battery voltage/current monitor when battery supplies exist.
    battery_instances = tuple(sorted(inst.id for inst in design.instances if parts[inst.part].role is PartRole.BATTERY))
    if battery_instances:
        battery_parts = tuple(sorted({i.part for i in design.instances if parts[i.part].role is PartRole.BATTERY}))
        out.append(
            SensorBomEntry(
                sensor_id="sensor-battery-monitor",
                sensor_kind="voltage_current_sensor",
                description="배터리 전압·전류 계측 모듈(안전·실측용, 시뮬 모델 미포함)",
                quantity=len(battery_instances),
                related_instance_ids=battery_instances,
                source_part_ids=battery_parts,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 배터리 인스턴스 수에 대응하는 전원 상태 계측 센서 후보. "
                    "실제 BMS/센서 선정과 가격은 확인이 필요하다."
                ),
            )
        )

    return tuple(out)


def _index_quotes(quotes: Sequence[CostQuote]) -> tuple[dict[tuple[str, str], CostQuote], str]:
    indexed: dict[tuple[str, str], CostQuote] = {}
    currencies: set[str] = set()
    for q in quotes:
        key = (q.target_kind, q.target_id)
        if key in indexed:
            raise BomError(f"duplicate cost quote for {q.target_kind} {q.target_id!r}")
        indexed[key] = q
        currencies.add(q.currency)
    if len(currencies) > 1:
        raise BomError(f"mixed currencies in cost quotes are not supported without FX conversion: {sorted(currencies)}")
    currency = next(iter(currencies), "USD")
    return indexed, currency


def _build_cost_line(
    *,
    line_id: str,
    target_kind: str,
    target_id: str,
    label: str,
    quantity: float,
    quantity_unit: str,
    basis: CostBasis,
    quote: CostQuote | None,
) -> CostBreakdownLine:
    if quote is None:
        return CostBreakdownLine(
            line_id=line_id,
            target_kind=target_kind,
            target_id=target_id,
            label=label,
            quantity=_clean_zero(quantity),
            quantity_unit=quantity_unit,
            basis=basis,
            unit_cost=None,
            extended_cost=None,
            currency=None,
            cost_badge=CostBadge.UNPRICED,
            included_in_cited_total=False,
            status_tags=_COST_BADGE_LABELS[CostBadge.UNPRICED],
        )

    cost_badge = CostBadge(quote.badge.value)
    included = quote.badge is Badge.CITE
    extended = _clean_zero(quote.unit_cost * quantity)
    return CostBreakdownLine(
        line_id=line_id,
        target_kind=target_kind,
        target_id=target_id,
        label=label,
        quantity=_clean_zero(quantity),
        quantity_unit=quantity_unit,
        basis=quote.basis,
        unit_cost=_clean_zero(quote.unit_cost),
        extended_cost=extended,
        currency=quote.currency,
        cost_badge=cost_badge,
        included_in_cited_total=included,
        vendor=quote.vendor,
        sku=quote.sku,
        source_ref=quote.source.ref,
        source_locator=quote.source.locator,
        source_url=quote.source.url,
        status_tags=_COST_BADGE_LABELS[cost_badge],
    )


def _build_cost_summary(
    *,
    parts: tuple[BomPartLine, ...],
    materials: tuple[MaterialMassRow, ...],
    fasteners: tuple[FastenerEstimate, ...],
    sensors: tuple[SensorBomEntry, ...],
    quotes: Sequence[CostQuote],
) -> CostSummary:
    indexed, currency = _index_quotes(quotes)
    lines: list[CostBreakdownLine] = []

    # 1. Part lines: commercial / declared-mass parts or part-level quotes.
    # For structural parts made from a material:
    # - If a direct `("part", part_id)` quote is provided, price by unit.
    # - Otherwise, if `uses_declared_mass` is False and a `("material", material_id)` per-kg quote is provided,
    #   do NOT double-count here; raw stock cost appears under material lines below, while the part line notes
    #   unpriced fabrication/part unless quoted directly.
    for pl in parts:
        q = indexed.get(("part", pl.part_id))
        lines.append(
            _build_cost_line(
                line_id=f"cost:{pl.line_id}",
                target_kind="part",
                target_id=pl.part_id,
                label=f"{pl.part_name} ({pl.part_id})",
                quantity=float(pl.quantity),
                quantity_unit="ea",
                basis=CostBasis.PER_UNIT,
                quote=q,
            )
        )

    # 2. Material stock lines (by mass [kg]) — only priced if an explicit material per-kg quote exists.
    for mr in materials:
        q = indexed.get(("material", mr.material_id))
        lines.append(
            _build_cost_line(
                line_id=f"cost:material:{mr.material_id}",
                target_kind="material",
                target_id=mr.material_id,
                label=f"원자재 {mr.material_name} ({mr.material_id})",
                quantity=mr.total_mass_kg,
                quantity_unit="kg",
                basis=CostBasis.PER_KG,
                quote=q,
            )
        )

    # 3. Fastener lines (estimated quantities).
    for fe in fasteners:
        q = indexed.get(("fastener", fe.fastener_id))
        # Even if a fastener unit price is cited, its quantity is an estimate; we must not claim a cited total
        # when the multiplier itself is `[추정]`.
        line = _build_cost_line(
            line_id=f"cost:{fe.fastener_id}",
            target_kind="fastener",
            target_id=fe.fastener_id,
            label=fe.description,
            quantity=float(fe.estimated_quantity),
            quantity_unit="ea",
            basis=CostBasis.PER_UNIT,
            quote=q,
        )
        if line.included_in_cited_total:
            # Downgrade from cited total because fastener quantity is estimated (weakest input rule, V1/V5).
            line = line.model_copy(
                update={
                    "cost_badge": CostBadge.ESTIMATE,
                    "included_in_cited_total": False,
                    "status_tags": _COST_BADGE_LABELS[CostBadge.ESTIMATE],
                }
            )
        lines.append(line)

    # 4. Sensor lines (excluding integrated encoders that are bundled inside a quoted motor unless quoted separately).
    for se in sensors:
        q = indexed.get(("sensor", se.sensor_id))
        line = _build_cost_line(
            line_id=f"cost:{se.sensor_id}",
            target_kind="sensor",
            target_id=se.sensor_id,
            label=se.description,
            quantity=float(se.quantity),
            quantity_unit="ea",
            basis=CostBasis.PER_UNIT,
            quote=q,
        )
        if line.included_in_cited_total and se.badge is Badge.ESTIMATE:
            line = line.model_copy(
                update={
                    "cost_badge": CostBadge.ESTIMATE,
                    "included_in_cited_total": False,
                    "status_tags": _COST_BADGE_LABELS[CostBadge.ESTIMATE],
                }
            )
        lines.append(line)

    cited_values = [ln.extended_cost for ln in lines if ln.included_in_cited_total and ln.extended_cost is not None]
    est_values = [
        ln.extended_cost
        for ln in lines
        if not ln.included_in_cited_total and ln.extended_cost is not None
    ]
    unpriced_count = sum(1 for ln in lines if ln.cost_badge is CostBadge.UNPRICED)

    cited_subtotal = _clean_zero(math.fsum(cited_values)) if cited_values else None
    est_subtotal = _clean_zero(math.fsum(est_values)) if est_values else None

    if cited_subtotal is not None or est_subtotal is not None:
        combined = _clean_zero(math.fsum(v for v in (cited_subtotal, est_subtotal) if v is not None))
    else:
        combined = None

    all_cited = len(lines) > 0 and unpriced_count == 0 and len(est_values) == 0

    summary_tags: list[str] = []
    if cited_values:
        summary_tags.append(BADGE_LABEL_KO[Badge.CITE])
    if est_values:
        summary_tags.append(BADGE_ESTIMATE_TAG)
    if unpriced_count > 0 or not all_cited:
        summary_tags.append(NO_PRICE_LABEL if not cited_values and not est_values else "부분 견적")
        summary_tags.append(BADGE_VERIFY_TAG)

    return CostSummary(
        currency=currency,
        lines=tuple(lines),
        total_line_count=len(lines),
        cited_line_count=len(cited_values),
        estimated_or_declared_line_count=len(est_values),
        unpriced_line_count=unpriced_count,
        cited_subtotal=cited_subtotal,
        estimated_or_declared_subtotal=est_subtotal,
        combined_non_binding_total=combined,
        all_lines_cited=all_cited,
        status_tags=tuple(dict.fromkeys(summary_tags)),
    )


def extract_kit_bom(
    project: Project,
    *,
    quotes: Sequence[CostQuote] = (),
    include_fastener_estimates: bool = True,
    include_sensor_inference: bool = True,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> KitBom:
    """Extract a deterministic BOM and honest kit cost breakdown from `project`.

    - Refuses projects with missing part or material definitions (`ProjectIncomplete`).
    - Canonicalizes collection ordering first (`canonical_order`) so output is invariant to input order.
    - Guarantees `sum(p.total_dry_mass_kg for p in bom.parts) == bom.dry_mass_total_kg == assembly_mass(design).total.value`.
    - Never fabricates vendor prices: without cited `quotes`, `cost.cited_subtotal` is `None`.
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design

    try:
        am = assembly_mass(design, cache=cache)
    except ShapeError as e:
        raise BomError(f"cannot compute assembly mass for BOM: {e}") from e

    parts_by_id: dict[str, PartDef] = {p.id: p for p in design.parts}
    materials_by_id: dict[str, Material] = {m.id: m for m in design.materials}
    instances_by_id: dict[str, Instance] = {i.id: i for i in design.instances}

    lib_hashes = library_hashes(library_dir) if library_dir is not None else library_hashes(LIBRARY_DIR)
    mat_hashes = material_catalog_hashes()
    mat_catalog_ids = {e.material.id for e in load_material_catalog().entries}

    part_diff_ids = {d.id for d in catalog_differences(ordered, lib_hashes) if d.kind == "part"}
    mat_diff_ids = {d.id for d in catalog_differences(ordered, mat_hashes) if d.kind == "material"}

    # Per-instance mass & optional tank propellant capacity
    inst_mass_map = {row.instance: row for row in am.instances}
    tank_cap_map: dict[str, tuple[float, tuple[Badge, ...]]] = {}
    for inst in design.instances:
        part = parts_by_id[inst.part]
        if part.role is PartRole.TANK:
            overrides: Mapping[str, Quantity] = {p.name: p for p in inst.parameters}
            sup = tank_supply(part, overrides)
            tank_cap_map[inst.id] = (_clean_zero(sup.capacity.value), sup.input_badges)

    # Group instances deterministically into BOM lines
    groups: dict[tuple, list[tuple[Instance, tuple[ParameterDigest, ...]]]] = defaultdict(list)
    for inst in design.instances:
        part = parts_by_id[inst.part]
        digests = _resolved_param_digests(part, inst)
        groups[_part_grouping_key(part, inst, digests)].append((inst, digests))

    part_lines: list[BomPartLine] = []
    # Count how many distinct parameter configurations exist per (part_id, material_id) for stable line_id naming
    part_line_counter: dict[str, int] = defaultdict(int)

    for key in sorted(groups.keys()):
        group_entries = sorted(groups[key], key=lambda item: item[0].id)
        first_inst, first_digests = group_entries[0]
        part = parts_by_id[first_inst.part]
        mat = materials_by_id[first_inst.material] if first_inst.material is not None else None
        inst_ids = tuple(inst.id for inst, _ in group_entries)

        part_line_counter[part.id] += 1
        suffix = part_line_counter[part.id]
        line_id = f"part:{part.id}:{suffix}"

        per_inst_masses = [inst_mass_map[iid].mass for iid in inst_ids]
        per_inst_vols = [inst_mass_map[iid].properties.volume.value for iid in inst_ids]
        total_dry = _clean_zero(math.fsum(per_inst_masses))
        unit_dry = _clean_zero(per_inst_masses[0])
        total_vol = _clean_zero(math.fsum(per_inst_vols))
        unit_vol = _clean_zero(per_inst_vols[0])

        prop_each = tank_cap_map[inst_ids[0]][0] if inst_ids[0] in tank_cap_map else 0.0
        prop_total = _clean_zero(math.fsum(tank_cap_map[iid][0] for iid in inst_ids if iid in tank_cap_map))

        badges: list[Badge] = []
        for iid in inst_ids:
            badges.extend(inst_mass_map[iid].properties.derivation.input_badges)
            if iid in tank_cap_map:
                badges.extend(tank_cap_map[iid][1])
        for sp in part.specs:
            badges.append(sp.badge)
        ordered_badges = _order_badges(badges)
        weak = weakest(ordered_badges)

        in_lib = ("part", part.id) in lib_hashes
        differs = part.id in part_diff_ids

        tags = list(_v5_tags_for_badges(ordered_badges, needs_verification=not in_lib or differs))
        if differs:
            tags.append(CATALOG_MISMATCH_LABEL)
        if not in_lib:
            tags.append("사용자 정의 부품")

        part_lines.append(
            BomPartLine(
                line_id=line_id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                category=_classify_part(part),
                quantity=len(inst_ids),
                instance_ids=inst_ids,
                material_id=mat.id if mat is not None else None,
                material_name=mat.name if mat is not None else None,
                uses_declared_mass=part.mass_parameter is not None,
                unit_dry_mass_kg=unit_dry,
                total_dry_mass_kg=total_dry,
                unit_volume_m3=unit_vol,
                total_volume_m3=total_vol,
                propellant_capacity_each_kg=prop_each,
                propellant_capacity_total_kg=prop_total,
                parameters=first_digests,
                specs=_spec_digests(part),
                part_definition_hash=definition_hash(part),
                in_shipped_library=in_lib,
                catalog_differs=differs,
                input_badges=ordered_badges,
                weakest_badge=weak,
                status_tags=tuple(dict.fromkeys(tags)),
            )
        )

    # Material mass breakdown: strictly instances whose mass comes from material density (not mass_parameter).
    mat_groups: dict[str, list[str]] = defaultdict(list)
    declared_mass_instances: list[str] = []
    for inst in design.instances:
        im = inst_mass_map[inst.id]
        if im.properties.derivation.material_id is not None:
            mat_groups[im.properties.derivation.material_id].append(inst.id)
        else:
            declared_mass_instances.append(inst.id)

    material_rows: list[MaterialMassRow] = []
    for mid in sorted(mat_groups.keys()):
        mat = materials_by_id[mid]
        iids = tuple(sorted(mat_groups[mid]))
        m_mass = _clean_zero(math.fsum(inst_mass_map[i].mass for i in iids))
        m_vol = _clean_zero(math.fsum(inst_mass_map[i].properties.volume.value for i in iids))
        in_cat = mid in mat_catalog_ids
        differs = mid in mat_diff_ids
        tags = list(_v5_tags_for_badges((mat.density.badge,), needs_verification=not in_cat or differs))
        if differs:
            tags.append(CATALOG_MISMATCH_LABEL)
        material_rows.append(
            MaterialMassRow(
                material_id=mat.id,
                material_name=mat.name,
                density_kg_m3=_clean_zero(mat.density.value),
                density_badge=mat.density.badge,
                density_source_ref=mat.density.source.ref,
                instance_count=len(iids),
                instance_ids=iids,
                total_volume_m3=m_vol,
                total_mass_kg=m_mass,
                in_material_catalog=in_cat,
                catalog_differs=differs,
                status_tags=tuple(dict.fromkeys(tags)),
            )
        )

    # Actuators inventory
    actuator_rows: list[ActuatorBomEntry] = []
    for act in sorted(design.actuators, key=lambda a: a.id):
        inst = instances_by_id[act.instance]
        part = parts_by_id[inst.part]
        specs_map = {s.name: s for s in part.specs}

        act_badges: list[Badge] = list(inst_mass_map[inst.id].properties.derivation.input_badges)
        rated_v = None
        rated_t = None
        prop_flow = None
        if MOTOR_RATED_VOLTAGE in specs_map:
            rated_v = _clean_zero(specs_map[MOTOR_RATED_VOLTAGE].value)
            act_badges.append(specs_map[MOTOR_RATED_VOLTAGE].badge)
        if THRUSTER_RATED_THRUST in specs_map:
            rated_t = _clean_zero(specs_map[THRUSTER_RATED_THRUST].value)
            act_badges.append(specs_map[THRUSTER_RATED_THRUST].badge)
        if THRUSTER_PROPELLANT_FLOW in specs_map:
            prop_flow = _clean_zero(specs_map[THRUSTER_PROPELLANT_FLOW].value)
            act_badges.append(specs_map[THRUSTER_PROPELLANT_FLOW].badge)

        sup_part_id: str | None = None
        sup_cap_val: float | None = None
        sup_cap_unit: Unit | None = None
        if act.supply is not None:
            sup_inst = instances_by_id[act.supply]
            sup_part = parts_by_id[sup_inst.part]
            sup_part_id = sup_part.id
            if sup_part.role is PartRole.BATTERY:
                s_map = {s.name: s for s in sup_part.specs}
                if BATTERY_ENERGY_CAPACITY in s_map:
                    sup_cap_val = _clean_zero(s_map[BATTERY_ENERGY_CAPACITY].value)
                    sup_cap_unit = s_map[BATTERY_ENERGY_CAPACITY].unit
                    act_badges.append(s_map[BATTERY_ENERGY_CAPACITY].badge)
                if BATTERY_NOMINAL_VOLTAGE in s_map:
                    act_badges.append(s_map[BATTERY_NOMINAL_VOLTAGE].badge)
            elif sup_part.role is PartRole.TANK and act.supply in tank_cap_map:
                sup_cap_val, tb = tank_cap_map[act.supply]
                sup_cap_unit = Unit.KG
                act_badges.extend(tb)

        ordered_ab = _order_badges(act_badges)
        actuator_rows.append(
            ActuatorBomEntry(
                actuator_id=act.id,
                kind=act.kind.value,
                instance_id=act.instance,
                part_id=part.id,
                part_name=part.name,
                joint_id=act.joint,
                supply_instance_id=act.supply,
                supply_part_id=sup_part_id,
                rated_voltage_v=rated_v,
                rated_thrust_n=rated_t,
                propellant_flow_kg_s=prop_flow,
                supply_capacity_value=sup_cap_val,
                supply_capacity_unit=sup_cap_unit,
                badges=ordered_ab,
                status_tags=_v5_tags_for_badges(ordered_ab, needs_verification=act.supply is None),
            )
        )

    fasteners = _infer_fasteners(design.joints) if include_fastener_estimates else ()
    sensors = _infer_sensors(design) if include_sensor_inference else ()

    # Totals (exact math.fsum)
    dry_total = _clean_zero(am.total.value)
    mat_derived_total = _clean_zero(math.fsum(r.total_mass_kg for r in material_rows))
    declared_total = _clean_zero(math.fsum(inst_mass_map[i].mass for i in declared_mass_instances))
    prop_total = _clean_zero(math.fsum(v for v, _ in tank_cap_map.values()))
    wet_total = _clean_zero(math.fsum((dry_total, prop_total)))

    all_mass_badges = list(am.input_badges)
    for _, tb in tank_cap_map.values():
        all_mass_badges.extend(tb)
    ordered_mass_badges = _order_badges(all_mass_badges)
    mass_weak = weakest(ordered_mass_badges) if ordered_mass_badges else None

    cost = _build_cost_summary(
        parts=tuple(part_lines),
        materials=tuple(material_rows),
        fasteners=fasteners,
        sensors=sensors,
        quotes=quotes,
    )

    labels: list[str] = [UNVERIFIED_KIT_LABEL, ALL_PRICED_ONLY_RULE]
    if cost.unpriced_line_count > 0:
        labels.append(f"{NO_PRICE_LABEL} ({cost.unpriced_line_count}/{cost.total_line_count} 품목) {BADGE_VERIFY_TAG}")
    if fasteners:
        labels.append(f"체결 하드웨어 {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}")

    notes: list[str] = []
    if fasteners:
        notes.append(FASTENER_HEURISTIC_NOTE)
    if sensors:
        notes.append(SENSOR_INFERENCE_NOTE)
    if cost.cited_subtotal is None:
        notes.append(f"{BADGE_VERIFY_TAG} 인용(cite) 출처가 있는 공급사 단가가 없어 확정 키트 원가를 산출하지 않았다.")

    return KitBom(
        project_hash=digest,
        planet=ordered.world.planet,
        total_instance_count=len(design.instances),
        unique_part_line_count=len(part_lines),
        joint_count=len(design.joints),
        actuator_count=len(design.actuators),
        dry_mass_total_kg=dry_total,
        material_derived_mass_kg=mat_derived_total,
        declared_mass_total_kg=declared_total,
        propellant_mass_total_kg=prop_total,
        wet_mass_total_kg=wet_total,
        mass_input_badges=ordered_mass_badges,
        mass_weakest_badge=mass_weak,
        parts=tuple(part_lines),
        materials=tuple(material_rows),
        actuators=tuple(actuator_rows),
        fasteners=fasteners,
        sensors=sensors,
        cost=cost,
        labels=tuple(labels),
        notes=tuple(notes),
    )


def bom_to_json(bom: KitBom) -> str:
    """Serialize `KitBom` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = bom.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def bom_to_csv(bom: KitBom) -> str:
    """Serialize `KitBom` parts, fasteners, sensors, and cost rows to deterministic CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "section",
            "line_id",
            "target_id",
            "name",
            "category",
            "quantity",
            "quantity_unit",
            "material_id",
            "unit_dry_mass_kg",
            "total_dry_mass_kg",
            "unit_cost",
            "extended_cost",
            "currency",
            "cost_badge",
            "included_in_cited_total",
            "status_tags",
            "source_ref",
        ]
    )

    cost_by_line = {c.line_id: c for c in bom.cost.lines}

    for p in bom.parts:
        cl = cost_by_line.get(f"cost:{p.line_id}")
        writer.writerow(
            [
                "part",
                p.line_id,
                p.part_id,
                p.part_name,
                p.category.value,
                p.quantity,
                "ea",
                p.material_id or "",
                repr(p.unit_dry_mass_kg),
                repr(p.total_dry_mass_kg),
                "" if cl is None or cl.unit_cost is None else repr(cl.unit_cost),
                "" if cl is None or cl.extended_cost is None else repr(cl.extended_cost),
                "" if cl is None or cl.currency is None else cl.currency,
                "" if cl is None else cl.cost_badge.value,
                "" if cl is None else str(cl.included_in_cited_total).lower(),
                " | ".join(p.status_tags),
                "" if cl is None or cl.source_ref is None else cl.source_ref,
            ]
        )

    for m in bom.materials:
        cl = cost_by_line.get(f"cost:material:{m.material_id}")
        writer.writerow(
            [
                "material",
                f"material:{m.material_id}",
                m.material_id,
                m.material_name,
                "material",
                repr(m.total_mass_kg),
                "kg",
                m.material_id,
                "",
                repr(m.total_mass_kg),
                "" if cl is None or cl.unit_cost is None else repr(cl.unit_cost),
                "" if cl is None or cl.extended_cost is None else repr(cl.extended_cost),
                "" if cl is None or cl.currency is None else cl.currency,
                "" if cl is None else cl.cost_badge.value,
                "" if cl is None else str(cl.included_in_cited_total).lower(),
                " | ".join(m.status_tags),
                m.density_source_ref if cl is None or cl.source_ref is None else cl.source_ref,
            ]
        )

    for f in bom.fasteners:
        cl = cost_by_line.get(f"cost:{f.fastener_id}")
        writer.writerow(
            [
                "fastener",
                f.fastener_id,
                f.fastener_id,
                f.description,
                BomItemCategory.FASTENER.value,
                f.estimated_quantity,
                "ea",
                "",
                "",
                "",
                "" if cl is None or cl.unit_cost is None else repr(cl.unit_cost),
                "" if cl is None or cl.extended_cost is None else repr(cl.extended_cost),
                "" if cl is None or cl.currency is None else cl.currency,
                "" if cl is None else cl.cost_badge.value,
                "" if cl is None else str(cl.included_in_cited_total).lower(),
                " | ".join(f.status_tags),
                "" if cl is None or cl.source_ref is None else cl.source_ref,
            ]
        )

    for s in bom.sensors:
        cl = cost_by_line.get(f"cost:{s.sensor_id}")
        writer.writerow(
            [
                "sensor",
                s.sensor_id,
                s.sensor_id,
                s.description,
                BomItemCategory.SENSOR.value,
                s.quantity,
                "ea",
                "",
                "",
                "",
                "" if cl is None or cl.unit_cost is None else repr(cl.unit_cost),
                "" if cl is None or cl.extended_cost is None else repr(cl.extended_cost),
                "" if cl is None or cl.currency is None else cl.currency,
                "" if cl is None else cl.cost_badge.value,
                "" if cl is None else str(cl.included_in_cited_total).lower(),
                " | ".join(s.status_tags),
                "" if cl is None or cl.source_ref is None else cl.source_ref,
            ]
        )

    writer.writerow(
        [
            "TOTAL",
            "total",
            bom.project_hash,
            f"dry={bom.dry_mass_total_kg:.6f}kg wet={bom.wet_mass_total_kg:.6f}kg",
            "summary",
            bom.total_instance_count,
            "instances",
            "",
            "",
            repr(bom.dry_mass_total_kg),
            "",
            "" if bom.cost.cited_subtotal is None else repr(bom.cost.cited_subtotal),
            bom.cost.currency,
            "cited_only",
            "true" if bom.cost.all_lines_cited else "false",
            f"unpriced={bom.cost.unpriced_line_count}/{bom.cost.total_line_count} | {UNVERIFIED_KIT_LABEL}",
            ALL_PRICED_ONLY_RULE,
        ]
    )

    return buf.getvalue()
