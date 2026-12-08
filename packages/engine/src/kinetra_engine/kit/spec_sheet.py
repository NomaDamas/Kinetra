"""Deterministic physical-kit hardware specification sheet & bundle exporter (HW-05).

    generate_hardware_spec_sheet(
        project,
        *,
        quotes=(),
        fuse_margin=FUSE_MARGIN,
        voltage_drop_limit_fraction=VOLTAGE_DROP_LIMIT_FRACTION,
        tolerance_class=Iso2768Class.M,
        joint_bolt_overrides=(),
        hand_calc_report=None,
        closed_loop_summary=None,
        ambient_temp_min_c=None,
        ambient_temp_max_c=None,
        ip_rating=None,
        cache=None,
        library_dir=None,
    ) -> HardwareSpecSheet

    verify_spec_sheet_provenance(spec_sheet) -> tuple[ProvenanceAuditIssue, ...]
    spec_sheet_to_json(spec_sheet) -> str
    spec_sheet_to_markdown(spec_sheet) -> str
    spec_sheet_to_zip_bytes(spec_sheet) -> bytes
    write_spec_sheet_bundle(spec_sheet, output_dir, *, basename="hardware-spec") -> tuple[Path, Path]

Composes a reproducible hardware specification sheet (`HardwareSpecSheet`) and exportable
Markdown + deterministic ZIP bundle directly from a `Project` by unifying `kit.bom`, `kit.wiring`,
`kit.drawings`, and exact 3D assembly envelope bounds:

1. **Mandatory front-page honesty banner (HW-05 DoD / studio-plan 15.4)**:
   - Every `HardwareSpecSheet`, Markdown report, and ZIP bundle starts with:
     `SPEC_SHEET_BANNER = "실물 검증 없음. 제작 지침이 아닙니다. 수계산은 FEA가 필요합니다"`
     alongside `UNVERIFIED_KIT_LABEL` and K-04 safety notices. This banner cannot be disabled.
2. **Assembly envelope & dimensions (`envelope`)**:
   - Computes exact axis-aligned bounding box (min/max X, Y, Z and overall L x W x H in both `[m]`
     and `[mm]`) over every placed instance in world coordinates via `resolve_shape` + quaternion
     rotation + convex body support functions (`kinetra_core.convex`).
   - Empty projects explicitly report `has_geometry = False` with zero extents.
3. **Dry / wet mass summary (`mass`)**:
   - Exact conservation against `KitBom` / `assembly_mass`:
     `dry_mass_total_kg`, `material_derived_mass_kg`, `declared_mass_total_kg`,
     `propellant_mass_total_kg`, `wet_mass_total_kg`, plus declared/estimated mass share for
     mass-loop honesty (HW-04a/HW-04b visibility) and optional caller-supplied `ClosedLoopSummary`.
4. **Power & thermal limits (`power_thermal`)**:
   - Synthesizes `WiringHarness` power buses (nominal voltage, total stall current, peak stall
     power, estimated continuous current/power, battery energy capacity, continuous runtime),
     motor overvoltage / unmodeled-board warnings, and explicit thermal limits:
     copper harness resistive dissipation `I^2 * R` at stall (`[추정]`/`[확인 필요]`), while never
     inventing unmodeled motor/driver/battery junction temperatures or thermal resistances
     (every unmodeled thermal limit is explicitly `None` with `[확인 필요]` status).
5. **Connector pinout table (`connector_pinouts`)**:
   - Deterministic per-connector pinout rows derived from `WiringHarness.connectors` + `wires` +
     `fuses`, specifying family, mating key, polarity/keying, continuous current rating, linked
     fuse rating, wire AWG, and per-pin assignments (`+V_BUS`/`GND`, `MOTOR+`/`MOTOR-`,
     `PWM`/`DIR`/`GND`, `VCC`/`GND`/`ENC_A`/`ENC_B`) with `[추정]`/`[확인 필요]` tags because pin
     ordering depends on the eventual physical driver/MCU board.
6. **Environmental rating (`environmental`) — strict `[확인 필요]` honesty**:
   - `DesignSpec` models neither ingress protection (IP code) nor operating/storage temperature,
     humidity, vibration, or altitude certification. By default all environmental ratings are
     `None` with status `"미검증"` and `[확인 필요]` tags. Even when a caller supplies declared
     targets (`ambient_temp_min_c`, `ambient_temp_max_c`, `ip_rating`), they are tagged
     `Badge.DECLARED` + `[확인 필요]` because physical environmental testing is L3 (S5).
7. **V5 cited provenance ledger & self-audit (`provenance_entries`, `numeric_claims`)**:
   - Extracts every V5 `Badge.CITE` source record (`ref`, `locator`, `url`, `license`) from
     materials, part parameters, and part specs, plus a complete numeric claim registry so
     `verify_spec_sheet_provenance(spec_sheet)` checks that every reported number carries a valid
     V5 badge and traceable raw-data origin (HW-05 DoD).
8. **Model limitations & next physical tests (`model_limitations`, `next_physical_tests`)**:
   - Lists structural, electrical, thermal, environmental, and safety-exclusion limitations plus
     concrete physical bench tests required before any kit assembly or shipment.

Determinism & hygiene:
- Canonicalizes input via `canonical_order(project)` and `project_hash(project)`.
- Refuses incomplete projects via `require_complete(project, BlockedOperation.COMPILE)`.
- ZIP archive entries use fixed DOS timestamp `(2026, 1, 1, 0, 0, 0)` and sorted paths for
  byte-identical reproducibility.
- Zero hardcoded planet gravity or liquid density literals.
"""

from __future__ import annotations

import io
import json
import math
import zipfile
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
    JointKind,
    PartDef,
    PartRole,
    Project,
    Quantity,
    Source,
    Unit,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core import convex as cx
from pydantic import BaseModel, ConfigDict, Field, model_validator

from ..parts import PartCache, ShapeError
from ..parts._shape import Placed, resolve_shape
from ..statics.hand_calc import HAND_CALC_LABEL, HandCalcReport
from ..statics.twr import BADGE_STRENGTH, weakest
from .bom import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    UNVERIFIED_KIT_LABEL,
    CostQuote,
    KitBom,
    _order_badges,
    _v5_tags_for_badges,
    bom_to_csv,
    bom_to_json,
    extract_kit_bom,
)
from .drawings import (
    K04_AGE_SCOPE_NOTICE,
    K04_BATTERY_CLEARANCE_NOTICE,
    K04_CFRP_MACHINING_NOTICE,
    K04_HIGH_RISK_EXCLUSION_NOTICE,
    Iso2768Class,
    JointBoltOverride,
    ManufacturingDrawingPackage,
    drawing_package_to_json,
    fastener_schedule_to_csv,
    generate_drawing_package,
)
from .wiring import (
    FUSE_MARGIN,
    VOLTAGE_DROP_LIMIT_FRACTION,
    HarnessConnector,
    NetKind,
    WiringHarness,
    extract_wiring_harness,
    wiring_to_csv,
    wiring_to_json,
)

SPEC_SHEET_SCHEMA_VERSION = "1.0.0"

SPEC_SHEET_BANNER = "실물 검증 없음. 제작 지침이 아닙니다. 수계산은 FEA가 필요합니다"
"""Mandatory front-page honesty banner required by HW-05 DoD."""

ENVIRONMENTAL_UNVERIFIED_LABEL = "미검증 (실물 환경 시험 없음)"
THERMAL_UNMODELED_LABEL = "열해석·접합부 온도 미모델"

_ZIP_FIXED_DATE_TIME = (2026, 1, 1, 0, 0, 0)
_M_PER_MM = 0.001  # SI millimetre in metres (10^-3 m/mm)

_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]
_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]


class SpecSheetError(ValueError):
    """Raised when hardware specification sheet generation or validation encounters invalid input."""


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class EnvironmentalStatus(StrEnum):
    """Verification state of the environmental rating block."""

    UNSPECIFIED = "unspecified"
    DECLARED_UNVERIFIED = "declared_unverified"


class AssemblyEnvelope(_Strict):
    """World-frame axis-aligned bounding envelope of the assembled project."""

    has_geometry: bool
    instance_count: int = Field(ge=0)
    min_x_m: _FINITE
    max_x_m: _FINITE
    min_y_m: _FINITE
    max_y_m: _FINITE
    min_z_m: _FINITE
    max_z_m: _FINITE
    length_x_m: _NON_NEGATIVE_FINITE
    width_y_m: _NON_NEGATIVE_FINITE
    height_z_m: _NON_NEGATIVE_FINITE
    length_x_mm: _NON_NEGATIVE_FINITE
    width_y_mm: _NON_NEGATIVE_FINITE
    height_z_mm: _NON_NEGATIVE_FINITE
    bounding_volume_m3: _NON_NEGATIVE_FINITE
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    status_tags: tuple[str, ...]
    note: str


class ClosedLoopVerdictRef(_Strict):
    """Optional caller-supplied HW-04b closed-loop before/after verdict summary."""

    before_mass_kg: _NON_NEGATIVE_FINITE
    after_mass_kg: _NON_NEGATIVE_FINITE
    added_unmodeled_mass_kg: _NON_NEGATIVE_FINITE
    before_verdict_label: str = Field(min_length=1, max_length=120)
    after_verdict_label: str = Field(min_length=1, max_length=120)
    before_p_success: _NON_NEGATIVE_FINITE | None = None
    after_p_success: _NON_NEGATIVE_FINITE | None = None
    seed: int | None = None
    n_samples: int | None = Field(default=None, ge=1)
    badge: Badge = Badge.SIM
    source_ref: str = Field(min_length=1, max_length=400)
    note: str | None = None


class MassSummary(_Strict):
    """Dry/wet mass summary with exact conservation against `KitBom` / `assembly_mass`."""

    dry_mass_total_kg: _NON_NEGATIVE_FINITE
    material_derived_mass_kg: _NON_NEGATIVE_FINITE
    declared_mass_total_kg: _NON_NEGATIVE_FINITE
    propellant_mass_total_kg: _NON_NEGATIVE_FINITE
    wet_mass_total_kg: _NON_NEGATIVE_FINITE
    weak_evidence_mass_kg: _NON_NEGATIVE_FINITE
    weak_evidence_mass_fraction: _NON_NEGATIVE_FINITE
    unmodeled_hardware_note: str
    closed_loop: ClosedLoopVerdictRef | None = None
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    status_tags: tuple[str, ...]


class PowerBusThermalSummary(_Strict):
    """Electrical & harness resistive thermal summary for one `PowerBus`."""

    bus_id: str
    battery_instance_id: str
    battery_part_id: str
    nominal_voltage_v: _POSITIVE_FINITE
    stall_current_total_a: _NON_NEGATIVE_FINITE
    peak_stall_power_w: _NON_NEGATIVE_FINITE
    continuous_current_total_a: _NON_NEGATIVE_FINITE | None = None
    continuous_power_w: _NON_NEGATIVE_FINITE | None = None
    battery_energy_j: _NON_NEGATIVE_FINITE | None = None
    runtime_at_continuous_s: _NON_NEGATIVE_FINITE | None = None
    main_fuse_rating_a: _POSITIVE_FINITE | None = None
    harness_stall_joule_loss_w: _NON_NEGATIVE_FINITE
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge
    status_tags: tuple[str, ...]


class PowerThermalLimits(_Strict):
    """Aggregated power budget and honest thermal limit boundaries."""

    has_electrical_buses: bool
    bus_count: int = Field(ge=0)
    buses: tuple[PowerBusThermalSummary, ...]
    total_peak_stall_power_w: _NON_NEGATIVE_FINITE
    total_continuous_power_w: _NON_NEGATIVE_FINITE | None = None
    total_battery_energy_j: _NON_NEGATIVE_FINITE | None = None
    total_harness_stall_joule_loss_w: _NON_NEGATIVE_FINITE
    min_bus_voltage_v: _POSITIVE_FINITE | None = None
    max_bus_voltage_v: _POSITIVE_FINITE | None = None
    max_rated_ambient_temp_c: _FINITE | None = None
    max_component_surface_temp_c: _FINITE | None = None
    thermal_derating_modeled: bool = False
    wiring_ok: bool
    wiring_issue_count: int = Field(ge=0)
    wiring_error_count: int = Field(ge=0)
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge | None
    status_tags: tuple[str, ...]
    notes: tuple[str, ...]


class ConnectorPinAssignment(_Strict):
    """Single pin entry inside a connector pinout table."""

    pin_number: int = Field(ge=1)
    signal_name: str
    direction_or_role: str
    nominal_voltage_v: _FINITE | None = None
    max_current_a: _NON_NEGATIVE_FINITE | None = None
    awg: int | None = None
    note: str


class ConnectorPinoutRow(_Strict):
    """Complete pinout specification row for one harness connector."""

    connector_id: str
    family: str
    net: NetKind
    mating_key: str
    node_id: str
    positions: int = Field(ge=1)
    continuous_rating_a: _POSITIVE_FINITE
    polarized: bool
    keyed: bool
    linked_wire_ids: tuple[str, ...]
    linked_fuse_id: str | None = None
    linked_fuse_rating_a: _POSITIVE_FINITE | None = None
    pins: tuple[ConnectorPinAssignment, ...]
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge
    status_tags: tuple[str, ...]


class EnvironmentalRating(_Strict):
    """Environmental operating envelope — always explicitly `[확인 필요]` until L3 physical test."""

    status: EnvironmentalStatus
    status_label: str
    target_planet: str
    ip_rating: str | None = None
    operating_temp_min_c: _FINITE | None = None
    operating_temp_max_c: _FINITE | None = None
    storage_temp_min_c: _FINITE | None = None
    storage_temp_max_c: _FINITE | None = None
    relative_humidity_limit_pct: _NON_NEGATIVE_FINITE | None = None
    vibration_standard: str | None = None
    badge: Badge
    source_ref: str
    status_tags: tuple[str, ...]
    notes: tuple[str, ...]

    @model_validator(mode="after")
    def _temp_order(self) -> "EnvironmentalRating":
        if (
            self.operating_temp_min_c is not None
            and self.operating_temp_max_c is not None
            and self.operating_temp_min_c >= self.operating_temp_max_c
        ):
            raise ValueError(
                f"operating_temp_min_c ({self.operating_temp_min_c}) must be < operating_temp_max_c ({self.operating_temp_max_c})"
            )
        return self


class CitedProvenanceRecord(_Strict):
    """One V5 cited (`Badge.CITE`) provenance entry extracted from project materials or parts."""

    record_id: str
    subject_kind: str
    subject_id: str
    field_name: str
    value: _FINITE
    unit: Unit
    badge: Badge = Badge.CITE
    source_ref: str
    source_locator: str | None = None
    source_url: str | None = None
    source_license: str | None = None

    @model_validator(mode="after")
    def _cited_must_have_locator_or_url(self) -> "CitedProvenanceRecord":
        if self.badge is not Badge.CITE:
            raise ValueError("CitedProvenanceRecord must carry badge 'cite'")
        if not (self.source_locator or self.source_url):
            raise ValueError("CitedProvenanceRecord requires source_locator or source_url")
        return self


class SpecNumericClaim(_Strict):
    """Traceable numeric claim in the spec sheet for automated V5 raw-data audit."""

    claim_id: str
    section: str
    label: str
    value: _FINITE
    unit: str
    badge: Badge
    source_path: str
    source_ref: str
    verified_against_raw: bool = True


class ProvenanceAuditIssue(_Strict):
    """One discrepancy discovered by `verify_spec_sheet_provenance`."""

    code: str
    claim_id: str
    message: str


class CatalogFulfillmentSummary(_Strict):
    """Summary of how many BOM part & material lines match the shipped catalog."""

    total_part_lines: int = Field(ge=0)
    catalog_matched_part_lines: int = Field(ge=0)
    catalog_diff_part_lines: int = Field(ge=0)
    custom_part_lines: int = Field(ge=0)
    total_material_rows: int = Field(ge=0)
    catalog_matched_material_rows: int = Field(ge=0)
    excluded_high_risk_part_ids: tuple[str, ...]
    status_tags: tuple[str, ...]


class PhysicalTestItem(_Strict):
    """One concrete physical bench test required before kit build or shipment."""

    test_id: str
    category: str
    title: str
    acceptance_check: str
    status_tags: tuple[str, ...]


class HardwareSpecSheet(_Strict):
    """Complete deterministic hardware specification sheet for a `Project` (HW-05)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = SPEC_SHEET_SCHEMA_VERSION
    project_hash: str
    planet: str
    front_page_banner: str = SPEC_SHEET_BANNER
    disclaimer_labels: tuple[str, ...]
    envelope: AssemblyEnvelope
    mass: MassSummary
    power_thermal: PowerThermalLimits
    connector_pinouts: tuple[ConnectorPinoutRow, ...]
    environmental: EnvironmentalRating
    catalog_fulfillment: CatalogFulfillmentSummary
    bom: KitBom
    wiring: WiringHarness
    drawings: ManufacturingDrawingPackage
    hand_calc_included: bool
    hand_calc_label: str = HAND_CALC_LABEL
    hand_calc_result_count: int = Field(default=0, ge=0)
    hand_calc_exceeding_count: int = Field(default=0, ge=0)
    cited_provenance: tuple[CitedProvenanceRecord, ...]
    numeric_claims: tuple[SpecNumericClaim, ...]
    model_limitations: tuple[str, ...]
    next_physical_tests: tuple[PhysicalTestItem, ...]
    overall_badges: tuple[Badge, ...]
    overall_weakest_badge: Badge | None


# --- Helpers ---------------------------------------------------------------------------------------------------------


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _round_mm(v_m: float, digits: int = 4) -> float:
    return _clean_zero(round(float(v_m) / _M_PER_MM, digits))


def _mat_mul_vec(m: cx.Mat, v: cx.Vec) -> cx.Vec:
    return (
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    )


def _world_body(local_body: cx.Body, inst: Instance) -> cx.Body:
    """Transform a part-local convex body into the world frame using `inst.pose`."""
    r = cx.rotation(inst.pose.orientation)
    p = inst.pose.position
    t = (p.x, p.y, p.z)
    world_center = cx.add(t, _mat_mul_vec(r, local_body.center))
    world_axes = (
        _mat_mul_vec(r, local_body.axes[0]),
        _mat_mul_vec(r, local_body.axes[1]),
        _mat_mul_vec(r, local_body.axes[2]),
    )
    return cx.Body(local_body.kind, world_center, world_axes, local_body.half)


def _resolve_part_placed(part: PartDef, inst: Instance) -> tuple[tuple[Placed, ...], list[Badge]]:
    overrides: Mapping[str, Quantity] = {p.name: p for p in inst.parameters}
    try:
        resolved = resolve_shape(part, overrides, check_disjoint=True)
    except ShapeError as exc:
        try:
            resolved = resolve_shape(part, overrides, check_disjoint=False)
        except ShapeError:
            raise SpecSheetError(f"cannot resolve shape for instance {inst.id!r} (part {part.id!r}): {exc}") from exc
    badges: list[Badge] = [inst.pose.badge]
    if part.shape is not None:
        badges.append(part.shape.badge)
    for q in resolved.quantities.values():
        badges.append(q.badge)
    return resolved.placed, badges


def _compute_assembly_envelope(design: DesignSpec) -> AssemblyEnvelope:
    """Compute exact world-frame AABB across all added solid components of all instances."""
    if not design.instances:
        return AssemblyEnvelope(
            has_geometry=False,
            instance_count=0,
            min_x_m=0.0,
            max_x_m=0.0,
            min_y_m=0.0,
            max_y_m=0.0,
            min_z_m=0.0,
            max_z_m=0.0,
            length_x_m=0.0,
            width_y_m=0.0,
            height_z_m=0.0,
            length_x_mm=0.0,
            width_y_mm=0.0,
            height_z_mm=0.0,
            bounding_volume_m3=0.0,
            input_badges=(),
            weakest_badge=None,
            status_tags=(BADGE_VERIFY_TAG,),
            note="설계에 배치된 부품 인스턴스가 없어 외형 치수가 0이다.",
        )

    parts_by_id = {p.id: p for p in design.parts}
    world_bodies: list[cx.Body] = []
    badges: list[Badge] = [Badge.SIM]

    for inst in design.instances:
        part = parts_by_id[inst.part]
        placed, inst_badges = _resolve_part_placed(part, inst)
        badges.extend(inst_badges)
        for item in placed:
            if item.component.operation == "add":
                world_bodies.append(_world_body(item.body, inst))

    if not world_bodies:
        raise SpecSheetError("assembly has instances but no 'add' solid components")

    mins: list[float] = []
    maxs: list[float] = []
    for axis_idx in range(3):
        n_pos = (1.0 if axis_idx == 0 else 0.0, 1.0 if axis_idx == 1 else 0.0, 1.0 if axis_idx == 2 else 0.0)
        n_neg = (-n_pos[0], -n_pos[1], -n_pos[2])
        lo = min(-b.support(n_neg) for b in world_bodies)
        hi = max(b.support(n_pos) for b in world_bodies)
        mins.append(_clean_zero(lo))
        maxs.append(_clean_zero(hi))

    lx = _clean_zero(max(0.0, maxs[0] - mins[0]))
    wy = _clean_zero(max(0.0, maxs[1] - mins[1]))
    hz = _clean_zero(max(0.0, maxs[2] - mins[2]))
    vol = _clean_zero(lx * wy * hz)

    ordered_badges = _order_badges(badges)
    weak = weakest(ordered_badges)
    return AssemblyEnvelope(
        has_geometry=True,
        instance_count=len(design.instances),
        min_x_m=mins[0],
        max_x_m=maxs[0],
        min_y_m=mins[1],
        max_y_m=maxs[1],
        min_z_m=mins[2],
        max_z_m=maxs[2],
        length_x_m=lx,
        width_y_m=wy,
        height_z_m=hz,
        length_x_mm=_round_mm(lx),
        width_y_mm=_round_mm(wy),
        height_z_mm=_round_mm(hz),
        bounding_volume_m3=vol,
        input_badges=ordered_badges,
        weakest_badge=weak,
        status_tags=_v5_tags_for_badges(ordered_badges, needs_verification=True),
        note=(
            f"{BADGE_VERIFY_TAG} 저장된 인스턴스 포즈(world frame) 기준 외접 직육면체(AABB)이다. "
            "관절 가동 범위(스윕 볼륨), 배선·체결 볼트 돌출부, 보호 가드 여유는 포함되지 않았다."
        ),
    )


def _build_mass_summary(
    bom: KitBom,
    closed_loop: ClosedLoopVerdictRef | None,
) -> MassSummary:
    weak_mass = _clean_zero(
        math.fsum(
            line.total_dry_mass_kg
            for line in bom.parts
            if line.weakest_badge in (Badge.DECLARED, Badge.ESTIMATE, Badge.DEFAULT)
        )
    )
    weak_frac = _clean_zero(weak_mass / bom.dry_mass_total_kg) if bom.dry_mass_total_kg > 0.0 else 0.0

    badges = list(bom.mass_input_badges)
    if closed_loop is not None:
        badges.append(closed_loop.badge)
    ordered_badges = _order_badges(badges)
    weak = weakest(ordered_badges) if ordered_badges else None

    unmodeled_note = (
        f"{BADGE_VERIFY_TAG} 건조 질량({bom.dry_mass_total_kg:.4f} kg)은 DesignSpec에 모델된 부품의 합이다. "
        "체결 볼트·너트·베어링, 배선 하네스, 모터 드라이버·제어기 보드, 브래킷 및 실물 공차 증분은 "
        "포함되지 않았으며, 폐루프 재판정(HW-04b)과 실물 계측(S5)으로 검증해야 한다."
    )
    tags = list(_v5_tags_for_badges(ordered_badges, needs_verification=True))
    if bom.propellant_mass_total_kg > 0.0:
        tags.append("추진제 포함 습윤 질량 구분")
    if closed_loop is None:
        tags.append(f"폐루프 재판정 미첨부 {BADGE_VERIFY_TAG}")

    return MassSummary(
        dry_mass_total_kg=bom.dry_mass_total_kg,
        material_derived_mass_kg=bom.material_derived_mass_kg,
        declared_mass_total_kg=bom.declared_mass_total_kg,
        propellant_mass_total_kg=bom.propellant_mass_total_kg,
        wet_mass_total_kg=bom.wet_mass_total_kg,
        weak_evidence_mass_kg=weak_mass,
        weak_evidence_mass_fraction=weak_frac,
        unmodeled_hardware_note=unmodeled_note,
        closed_loop=closed_loop,
        input_badges=ordered_badges,
        weakest_badge=weak,
        status_tags=tuple(dict.fromkeys(tags)),
    )


def _build_power_thermal(wiring: WiringHarness) -> PowerThermalLimits:
    fuses_by_id = {f.fuse_id: f for f in wiring.fuses}
    bus_rows: list[PowerBusThermalSummary] = []

    for bus in wiring.buses:
        motor_set = set(bus.motor_instance_ids)
        bus_wire_losses: list[float] = []
        for w in wiring.wires:
            if w.design_current_a is None or w.round_trip_resistance_ohm is None:
                continue
            belongs = (
                w.wire_id == f"wire:{bus.bus_id}:main"
                or any(w.wire_id.startswith(f"wire:{mid}:") for mid in motor_set)
            )
            if belongs:
                bus_wire_losses.append(w.design_current_a * w.design_current_a * w.round_trip_resistance_ohm)
        joule_loss = _clean_zero(math.fsum(bus_wire_losses))
        main_fuse = fuses_by_id.get(bus.main_fuse_id) if bus.main_fuse_id else None
        badges = _order_badges((*bus.input_badges, Badge.ESTIMATE))
        bus_rows.append(
            PowerBusThermalSummary(
                bus_id=bus.bus_id,
                battery_instance_id=bus.battery_instance_id,
                battery_part_id=bus.battery_part_id,
                nominal_voltage_v=bus.nominal_voltage_v,
                stall_current_total_a=bus.stall_current_total_a,
                peak_stall_power_w=bus.peak_stall_power_w,
                continuous_current_total_a=bus.continuous_current_total_a,
                continuous_power_w=bus.continuous_power_w,
                battery_energy_j=bus.battery_energy_j,
                runtime_at_continuous_s=bus.runtime_at_continuous_s,
                main_fuse_rating_a=main_fuse.rating_a if main_fuse is not None else None,
                harness_stall_joule_loss_w=joule_loss,
                input_badges=badges,
                weakest_badge=weakest(badges),
                status_tags=_v5_tags_for_badges(badges, needs_verification=True),
            )
        )

    total_peak = _clean_zero(math.fsum(b.peak_stall_power_w for b in bus_rows))
    total_joule = _clean_zero(math.fsum(b.harness_stall_joule_loss_w for b in bus_rows))

    cont_vals = [b.continuous_power_w for b in bus_rows]
    total_cont = (
        _clean_zero(math.fsum(v for v in cont_vals if v is not None))
        if bus_rows and all(v is not None for v in cont_vals)
        else None
    )
    energy_vals = [b.battery_energy_j for b in bus_rows]
    total_energy = (
        _clean_zero(math.fsum(v for v in energy_vals if v is not None))
        if bus_rows and all(v is not None for v in energy_vals)
        else None
    )

    voltages = [b.nominal_voltage_v for b in bus_rows]
    min_v = min(voltages) if voltages else None
    max_v = max(voltages) if voltages else None

    all_badges: list[Badge] = []
    for b in bus_rows:
        all_badges.extend(b.input_badges)
    if not all_badges and wiring.issues:
        all_badges.append(Badge.ESTIMATE)
    ordered_badges = _order_badges(all_badges)
    weak = weakest(ordered_badges) if ordered_badges else None

    err_count = sum(1 for i in wiring.issues if i.severity.value == "error")
    notes: list[str] = [
        (
            f"{BADGE_VERIFY_TAG} {THERMAL_UNMODELED_LABEL}: 모터 권선·드라이버 MOSFET·배터리 셀의 "
            "허용 접합부 온도, 열저항(R_th), 방열판 크기, 연속 듀티 온도 상승은 시뮬레이션에 모델되지 않았다. "
            "최대 주위 온도 및 표면 온도 한계는 미지정(None)이며 실물 열화상 시험이 필요하다."
        ),
    ]
    if bus_rows:
        notes.append(
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 하네스 구리선 스톨 줄 손실(I^2*R={total_joule:.2f} W)은 "
            "20 C 구리 비저항 및 추정 배선 길이 기준 참고치이며, 구속 상태 장기 운전을 허용하지 않는다."
        )
    else:
        notes.append(
            f"{BADGE_VERIFY_TAG} 배터리에 연결된 전기 모터 전원 버스가 없어 전력 예산은 0 W로 보고되었다."
        )
    for issue in wiring.issues:
        notes.append(f"[wiring:{issue.severity.value}:{issue.code}] {issue.message}")

    tags = list(_v5_tags_for_badges(ordered_badges, needs_verification=True))
    tags.append(THERMAL_UNMODELED_LABEL)
    if not wiring.ok:
        tags.append(f"배선 오류 {err_count}건 {BADGE_VERIFY_TAG}")

    return PowerThermalLimits(
        has_electrical_buses=bool(bus_rows),
        bus_count=len(bus_rows),
        buses=tuple(bus_rows),
        total_peak_stall_power_w=total_peak,
        total_continuous_power_w=total_cont,
        total_battery_energy_j=total_energy,
        total_harness_stall_joule_loss_w=total_joule,
        min_bus_voltage_v=min_v,
        max_bus_voltage_v=max_v,
        max_rated_ambient_temp_c=None,
        max_component_surface_temp_c=None,
        thermal_derating_modeled=False,
        wiring_ok=wiring.ok,
        wiring_issue_count=len(wiring.issues),
        wiring_error_count=err_count,
        input_badges=ordered_badges,
        weakest_badge=weak,
        status_tags=tuple(dict.fromkeys(tags)),
        notes=tuple(notes),
    )


def _pin_assignments_for_connector(
    conn: HarnessConnector,
    *,
    bus_v: float | None,
    design_i: float | None,
    awg: int | None,
) -> tuple[ConnectorPinAssignment, ...]:
    """Deterministic pinout table for one connector; explicitly tagged `[추정]`/`[확인 필요]`."""
    if conn.net is NetKind.POWER_MAIN:
        return (
            ConnectorPinAssignment(
                pin_number=1,
                signal_name="+V_BUS",
                direction_or_role="Battery positive power input (via main fuse)",
                nominal_voltage_v=bus_v,
                max_current_a=design_i,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 극성 방지 하우징 기준 1번 핀(양극), 실물 커넥터 표기 대조 필수.",
            ),
            ConnectorPinAssignment(
                pin_number=2,
                signal_name="GND_BUS",
                direction_or_role="Battery negative return",
                nominal_voltage_v=0.0,
                max_current_a=design_i,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 극성 방지 하우징 기준 2번 핀(음극).",
            ),
        )
    if conn.net is NetKind.MOTOR_LEAD:
        return (
            ConnectorPinAssignment(
                pin_number=1,
                signal_name="MOTOR+",
                direction_or_role="H-bridge output A to motor terminal (+)",
                nominal_voltage_v=bus_v,
                max_current_a=design_i,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 정방향 회전 극성은 시운전 시 엔코더 부호와 대조 필요.",
            ),
            ConnectorPinAssignment(
                pin_number=2,
                signal_name="MOTOR-",
                direction_or_role="H-bridge output B to motor terminal (-)",
                nominal_voltage_v=bus_v,
                max_current_a=design_i,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 모터 리드 복귀선.",
            ),
        )
    if conn.net is NetKind.CONTROL_SIGNAL:
        return (
            ConnectorPinAssignment(
                pin_number=1,
                signal_name="PWM_IN",
                direction_or_role="MCU -> driver PWM duty command",
                nominal_voltage_v=None,
                max_current_a=None,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 로직 전압(3.3 V / 5 V)은 선정 드라이버 보드 데이터시트 확인 필요.",
            ),
            ConnectorPinAssignment(
                pin_number=2,
                signal_name="DIR_IN",
                direction_or_role="MCU -> driver direction / phase control",
                nominal_voltage_v=None,
                max_current_a=None,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 드라이버 입력 인터페이스(PWM+DIR 또는 IN1/IN2) 확인 필요.",
            ),
            ConnectorPinAssignment(
                pin_number=3,
                signal_name="GND_SIG",
                direction_or_role="Logic signal ground reference",
                nominal_voltage_v=0.0,
                max_current_a=None,
                awg=awg,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 전원 접지와의 단일점 접지 구성 확인 필요.",
            ),
            ConnectorPinAssignment(
                pin_number=4,
                signal_name="NC_OR_FAULT",
                direction_or_role="Spare / optional driver nFAULT feedback",
                nominal_voltage_v=None,
                max_current_a=None,
                awg=None,
                note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 4핀 하우징 예비 핀(미사용 시 절연 또는 드라이버 고장 신호 할당).",
            ),
        )
    # NetKind.ENCODER_SIGNAL (or fallback)
    return (
        ConnectorPinAssignment(
            pin_number=1,
            signal_name="ENC_VCC",
            direction_or_role="Encoder logic supply from controller",
            nominal_voltage_v=None,
            max_current_a=None,
            awg=awg,
            note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 엔코더 전원 전압(예: 3.3~5 V)은 모터 데이터시트 확인 필수.",
        ),
        ConnectorPinAssignment(
            pin_number=2,
            signal_name="ENC_GND",
            direction_or_role="Encoder ground return",
            nominal_voltage_v=0.0,
            max_current_a=None,
            awg=awg,
            note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 엔코더 기준 접지.",
        ),
        ConnectorPinAssignment(
            pin_number=3,
            signal_name="ENC_A",
            direction_or_role="Quadrature channel A output -> MCU",
            nominal_voltage_v=None,
            max_current_a=None,
            awg=awg,
            note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 풀업 저항 및 인터럽트 핀 할당 확인 필요.",
        ),
        ConnectorPinAssignment(
            pin_number=4,
            signal_name="ENC_B",
            direction_or_role="Quadrature channel B output -> MCU",
            nominal_voltage_v=None,
            max_current_a=None,
            awg=awg,
            note=f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} A/B 위상차 방향 검증 필요.",
        ),
    )


def _build_connector_pinouts(wiring: WiringHarness) -> tuple[ConnectorPinoutRow, ...]:
    wires_by_id = {w.wire_id: w for w in wiring.wires}
    fuses_by_id = {f.fuse_id: f for f in wiring.fuses}
    rows: list[ConnectorPinoutRow] = []

    for conn in wiring.connectors:
        linked_wires = [wires_by_id[wid] for wid in conn.wire_ids if wid in wires_by_id]
        primary_wire = linked_wires[0] if linked_wires else None
        fuse_id = primary_wire.fuse_id if primary_wire is not None else None
        fuse = fuses_by_id.get(fuse_id) if fuse_id else None

        bus_v = primary_wire.bus_voltage_v if primary_wire is not None else None
        design_i = primary_wire.design_current_a if primary_wire is not None else None
        awg = primary_wire.awg if primary_wire is not None else None

        badges: list[Badge] = [Badge.ESTIMATE]
        if primary_wire is not None:
            badges.extend(primary_wire.input_badges)
        ordered = _order_badges(badges)
        pins = _pin_assignments_for_connector(conn, bus_v=bus_v, design_i=design_i, awg=awg)
        rows.append(
            ConnectorPinoutRow(
                connector_id=conn.connector_id,
                family=conn.family,
                net=conn.net,
                mating_key=conn.mating_key,
                node_id=conn.node_id,
                positions=conn.positions,
                continuous_rating_a=conn.continuous_rating_a,
                polarized=conn.polarized,
                keyed=conn.keyed,
                linked_wire_ids=conn.wire_ids,
                linked_fuse_id=fuse_id,
                linked_fuse_rating_a=fuse.rating_a if fuse is not None else None,
                pins=pins,
                input_badges=ordered,
                weakest_badge=weakest(ordered),
                status_tags=_v5_tags_for_badges(ordered, needs_verification=True),
            )
        )
    return tuple(rows)


def _build_environmental_rating(
    planet: str,
    *,
    ambient_temp_min_c: float | None,
    ambient_temp_max_c: float | None,
    ip_rating: str | None,
) -> EnvironmentalRating:
    for name, val in (("ambient_temp_min_c", ambient_temp_min_c), ("ambient_temp_max_c", ambient_temp_max_c)):
        if val is not None and not math.isfinite(val):
            raise SpecSheetError(f"{name} must be finite, got {val!r}")
    if (
        ambient_temp_min_c is not None
        and ambient_temp_max_c is not None
        and ambient_temp_min_c >= ambient_temp_max_c
    ):
        raise SpecSheetError(
            f"ambient_temp_min_c ({ambient_temp_min_c}) must be strictly less than ambient_temp_max_c ({ambient_temp_max_c})"
        )
    if ip_rating is not None:
        ip_rating = ip_rating.strip()
        if not ip_rating:
            raise SpecSheetError("ip_rating cannot be empty whitespace; pass None when unspecified")

    has_declared = any(v is not None for v in (ambient_temp_min_c, ambient_temp_max_c, ip_rating))
    if has_declared:
        status = EnvironmentalStatus.DECLARED_UNVERIFIED
        badge = Badge.DECLARED
        source_ref = (
            "사용자 선언 목표 환경 등급(실물 IP/온도/진동 시험 미수행; L3 실물 환경 검증 전 인증 주장 불가)"
        )
        status_label = f"사용자 선언 목표치 · {ENVIRONMENTAL_UNVERIFIED_LABEL}"
    else:
        status = EnvironmentalStatus.UNSPECIFIED
        badge = Badge.DEFAULT
        source_ref = (
            "DesignSpec은 방진·방수(IP), 동작/보관 온도, 습도, 진동 규격을 모델하지 않으므로 "
            "모든 환경 등급은 미지정(None) 및 [확인 필요]로 표기한다."
        )
        status_label = ENVIRONMENTAL_UNVERIFIED_LABEL

    notes = (
        f"{BADGE_VERIFY_TAG} 방진·방수(IEC 60529 IP), 동작/보관 온도, 결로·습도, 낙하·진동 등급은 "
        "시뮬레이션으로 검증할 수 없으며 실물 환경 시험(L3) 전까지 보증하지 않는다.",
        f"{BADGE_VERIFY_TAG} 시뮬레이션 대상 행성({planet}) 환경과 지상 실내 시험 환경의 차이를 별도로 평가해야 한다.",
    )
    tags = _v5_tags_for_badges((badge,), needs_verification=True)
    return EnvironmentalRating(
        status=status,
        status_label=status_label,
        target_planet=planet,
        ip_rating=ip_rating,
        operating_temp_min_c=_clean_zero(ambient_temp_min_c) if ambient_temp_min_c is not None else None,
        operating_temp_max_c=_clean_zero(ambient_temp_max_c) if ambient_temp_max_c is not None else None,
        storage_temp_min_c=None,
        storage_temp_max_c=None,
        relative_humidity_limit_pct=None,
        vibration_standard=None,
        badge=badge,
        source_ref=source_ref,
        status_tags=tags,
        notes=notes,
    )


def _extract_cited_provenance(design: DesignSpec) -> tuple[CitedProvenanceRecord, ...]:
    """Collect every V5 `Badge.CITE` quantity from materials and parts in deterministic order."""
    records: list[CitedProvenanceRecord] = []

    def add_qty(subject_kind: str, subject_id: str, field_name: str, q: Quantity) -> None:
        if q.badge is not Badge.CITE:
            return
        records.append(
            CitedProvenanceRecord(
                record_id=f"cite:{subject_kind}:{subject_id}:{field_name}",
                subject_kind=subject_kind,
                subject_id=subject_id,
                field_name=field_name,
                value=_clean_zero(q.value),
                unit=q.unit,
                badge=Badge.CITE,
                source_ref=q.source.ref,
                source_locator=q.source.locator,
                source_url=q.source.url,
                source_license=q.source.license,
            )
        )

    for mat in sorted(design.materials, key=lambda m: m.id):
        add_qty("material", mat.id, "density", mat.density)
        add_qty("material", mat.id, "yield_strength", mat.yield_strength)
        add_qty("material", mat.id, "elastic_modulus", mat.elastic_modulus)

    for part in sorted(design.parts, key=lambda p: p.id):
        for pdef in sorted(part.parameters, key=lambda p: p.name):
            add_qty("part_param", part.id, pdef.name, pdef.default)
        for sp in sorted(part.specs, key=lambda s: s.name):
            add_qty("part_spec", part.id, sp.name, sp)

    for inst in sorted(design.instances, key=lambda i: i.id):
        for pv in sorted(inst.parameters, key=lambda p: p.name):
            add_qty("instance_param", inst.id, pv.name, pv)

    dedup: dict[str, CitedProvenanceRecord] = {}
    for rec in records:
        dedup[rec.record_id] = rec
    return tuple(dedup[k] for k in sorted(dedup))


def _build_numeric_claims(
    envelope: AssemblyEnvelope,
    mass: MassSummary,
    power_thermal: PowerThermalLimits,
    pinouts: tuple[ConnectorPinoutRow, ...],
    bom: KitBom,
    cited_records: tuple[CitedProvenanceRecord, ...],
) -> tuple[SpecNumericClaim, ...]:
    """Build complete numeric claim ledger for V5 audit against raw sub-artifacts."""
    claims: list[SpecNumericClaim] = []

    if envelope.has_geometry and envelope.weakest_badge is not None:
        for axis_id, label, val in (
            ("length_x_mm", "Assembly envelope length X", envelope.length_x_mm),
            ("width_y_mm", "Assembly envelope width Y", envelope.width_y_mm),
            ("height_z_mm", "Assembly envelope height Z", envelope.height_z_mm),
        ):
            claims.append(
                SpecNumericClaim(
                    claim_id=f"envelope.{axis_id}",
                    section="envelope",
                    label=label,
                    value=val,
                    unit="mm",
                    badge=envelope.weakest_badge,
                    source_path=f"envelope.{axis_id}",
                    source_ref="Computed world-frame AABB from DesignSpec instance poses and PartDef shape recipes",
                )
            )

    mass_badge = mass.weakest_badge or Badge.SIM
    claims.append(
        SpecNumericClaim(
            claim_id="mass.dry_mass_total_kg",
            section="mass",
            label="Total dry mass",
            value=mass.dry_mass_total_kg,
            unit="kg",
            badge=mass_badge,
            source_path="bom.dry_mass_total_kg",
            source_ref="Exact math.fsum of per-instance assembly_mass values",
        )
    )
    claims.append(
        SpecNumericClaim(
            claim_id="mass.wet_mass_total_kg",
            section="mass",
            label="Total wet mass",
            value=mass.wet_mass_total_kg,
            unit="kg",
            badge=mass_badge,
            source_path="bom.wet_mass_total_kg",
            source_ref="dry_mass_total_kg + tank propellant capacity",
        )
    )
    if mass.propellant_mass_total_kg > 0.0:
        claims.append(
            SpecNumericClaim(
                claim_id="mass.propellant_mass_total_kg",
                section="mass",
                label="Propellant capacity mass",
                value=mass.propellant_mass_total_kg,
                unit="kg",
                badge=mass_badge,
                source_path="bom.propellant_mass_total_kg",
                source_ref="Sum of tank_supply capacities",
            )
        )

    for line in bom.parts:
        claims.append(
            SpecNumericClaim(
                claim_id=f"bom.{line.line_id}.total_dry_mass_kg",
                section="bom",
                label=f"{line.part_name} ({line.quantity} ea) total dry mass",
                value=line.total_dry_mass_kg,
                unit="kg",
                badge=line.weakest_badge,
                source_path=f"bom.parts[{line.line_id}].total_dry_mass_kg",
                source_ref=f"KitBom line {line.line_id} ({line.part_id})",
            )
        )

    for bus in power_thermal.buses:
        claims.append(
            SpecNumericClaim(
                claim_id=f"power.{bus.bus_id}.nominal_voltage_v",
                section="power_thermal",
                label=f"{bus.bus_id} nominal voltage",
                value=bus.nominal_voltage_v,
                unit="V",
                badge=bus.weakest_badge,
                source_path=f"wiring.buses[{bus.bus_id}].nominal_voltage_v",
                source_ref=f"Battery part {bus.battery_part_id} nominal_voltage spec",
            )
        )
        claims.append(
            SpecNumericClaim(
                claim_id=f"power.{bus.bus_id}.peak_stall_power_w",
                section="power_thermal",
                label=f"{bus.bus_id} peak stall power",
                value=bus.peak_stall_power_w,
                unit="W",
                badge=bus.weakest_badge,
                source_path=f"wiring.buses[{bus.bus_id}].peak_stall_power_w",
                source_ref="Derived from battery nominal voltage and summed motor stall current",
            )
        )
        if bus.continuous_power_w is not None:
            claims.append(
                SpecNumericClaim(
                    claim_id=f"power.{bus.bus_id}.continuous_power_w",
                    section="power_thermal",
                    label=f"{bus.bus_id} estimated continuous power",
                    value=bus.continuous_power_w,
                    unit="W",
                    badge=bus.weakest_badge,
                    source_path=f"wiring.buses[{bus.bus_id}].continuous_power_w",
                    source_ref="Estimated from motor continuous torque & no-load/stall current",
                )
            )
        claims.append(
            SpecNumericClaim(
                claim_id=f"thermal.{bus.bus_id}.harness_stall_joule_loss_w",
                section="power_thermal",
                label=f"{bus.bus_id} harness stall Joule dissipation",
                value=bus.harness_stall_joule_loss_w,
                unit="W",
                badge=Badge.ESTIMATE,
                source_path=f"power_thermal.buses[{bus.bus_id}].harness_stall_joule_loss_w",
                source_ref="I^2 * R across power wires on this bus at stall current",
            )
        )

    for conn in pinouts:
        claims.append(
            SpecNumericClaim(
                claim_id=f"connector.{conn.connector_id}.continuous_rating_a",
                section="connector_pinouts",
                label=f"{conn.connector_id} ({conn.family}) continuous rating",
                value=conn.continuous_rating_a,
                unit="A",
                badge=conn.weakest_badge,
                source_path=f"wiring.connectors[{conn.connector_id}].continuous_rating_a",
                source_ref=f"WiringHarness declared connector catalog ({conn.family})",
            )
        )

    for rec in cited_records:
        claims.append(
            SpecNumericClaim(
                claim_id=rec.record_id,
                section="cited_provenance",
                label=f"{rec.subject_id}.{rec.field_name}",
                value=rec.value,
                unit=rec.unit.value,
                badge=Badge.CITE,
                source_path=f"project.{rec.subject_kind}[{rec.subject_id}].{rec.field_name}",
                source_ref=rec.source_ref,
            )
        )

    return tuple(sorted(claims, key=lambda c: c.claim_id))


def _build_catalog_fulfillment(bom: KitBom, drawings: ManufacturingDrawingPackage) -> CatalogFulfillmentSummary:
    total_parts = len(bom.parts)
    matched_parts = sum(1 for p in bom.parts if p.in_shipped_library and not p.catalog_differs)
    diff_parts = sum(1 for p in bom.parts if p.in_shipped_library and p.catalog_differs)
    custom_parts = sum(1 for p in bom.parts if not p.in_shipped_library)

    total_mats = len(bom.materials)
    matched_mats = sum(1 for m in bom.materials if m.in_material_catalog and not m.catalog_differs)

    tags: list[str] = [f"부품 카탈로그 일치 {matched_parts}/{total_parts}"]
    if diff_parts > 0:
        tags.append(f"카탈로그 변경 부품 {diff_parts}건 {BADGE_VERIFY_TAG}")
    if custom_parts > 0:
        tags.append(f"사용자 정의 부품 {custom_parts}건 {BADGE_VERIFY_TAG}")
    if drawings.excluded_high_risk_part_ids:
        tags.append(f"S5 소비자 키트 제외 고위험 부품 {len(drawings.excluded_high_risk_part_ids)}건 {BADGE_VERIFY_TAG}")

    return CatalogFulfillmentSummary(
        total_part_lines=total_parts,
        catalog_matched_part_lines=matched_parts,
        catalog_diff_part_lines=diff_parts,
        custom_part_lines=custom_parts,
        total_material_rows=total_mats,
        catalog_matched_material_rows=matched_mats,
        excluded_high_risk_part_ids=drawings.excluded_high_risk_part_ids,
        status_tags=tuple(tags),
    )


def _build_limitations_and_tests(
    design: DesignSpec,
    bom: KitBom,
    wiring: WiringHarness,
    drawings: ManufacturingDrawingPackage,
    hand_calc_report: HandCalcReport | None,
    closed_loop: ClosedLoopVerdictRef | None,
) -> tuple[tuple[str, ...], tuple[PhysicalTestItem, ...]]:
    limitations: list[str] = [
        f"{SPEC_SHEET_BANNER}.",
        "시뮬레이션 및 수계산 산출물이며 실물 제작·시험·인증(L3)을 거치지 않았다.",
        (
            "질량 한계: 건조/습윤 질량은 DesignSpec 부품의 합이며 볼트·너트·베어링·하네스·드라이버·제어기 보드 "
            "등 미모델 하드웨어 질량은 별도 폐루프(HW-04b) 및 실측 계량으로 반영해야 한다."
        ),
        (
            "구조 한계: 수계산은 L0 해석 근사(FEA 필요)이며, 피로·좌굴·용접·응력집중·볼트 예압·복합재 층간 박리를 "
            "포함하지 않는다."
        ),
        (
            "열·환경 한계: 모터/드라이버/배터리 발열 온도 상승, 방진·방수(IP), 동작 온도, 습도, 진동은 "
            "모델되지 않았다 ([확인 필요])."
        ),
    ]
    if hand_calc_report is None:
        limitations.append(
            f"{BADGE_VERIFY_TAG} 결합부 수계산 보고서(HW-03b)가 첨부되지 않았다. 하중 케이스 추출 및 수계산/FEA 검토가 필요하다."
        )
    if closed_loop is None:
        limitations.append(
            f"{BADGE_VERIFY_TAG} 질량 폐루프 전후 재판정(HW-04b)이 첨부되지 않았다. 미모델 하드웨어 질량 증분 반영 후 재판정이 필요하다."
        )
    if drawings.excluded_high_risk_part_ids:
        limitations.append(
            f"{K04_HIGH_RISK_EXCLUSION_NOTICE} (대상 부품: {', '.join(drawings.excluded_high_risk_part_ids)})"
        )
    if drawings.cfrp_part_ids:
        limitations.append(f"{K04_CFRP_MACHINING_NOTICE} (대상 부품: {', '.join(drawings.cfrp_part_ids)})")

    tests: list[PhysicalTestItem] = [
        PhysicalTestItem(
            test_id="TEST-MASS-01",
            category="mass_geometry",
            title="실물 조립체 건조 질량 및 외형 치수 계측",
            acceptance_check=(
                f"전자저울 실측 건조 질량과 BOM 합계({bom.dry_mass_total_kg:.4f} kg) 편차 기록 및 "
                "폐루프 재판정 입력 반영."
            ),
            status_tags=(BADGE_VERIFY_TAG,),
        ),
        PhysicalTestItem(
            test_id="TEST-MECH-01",
            category="mechanical_safety",
            title="예리한 모서리(디버링)·회전부 가드·체결 토크 검사",
            acceptance_check=(
                "전 절삭면 C0.5/R0.5 mm 디버링 점검, 회전축 매립형 커플러 확인, 체결부 풀림 방지 확인."
            ),
            status_tags=(BADGE_VERIFY_TAG,),
        ),
    ]
    if wiring.buses:
        tests.append(
            PhysicalTestItem(
                test_id="TEST-ELEC-01",
                category="electrical_thermal",
                title="전원 버스 무부하/정격/단시간 구속 전류 및 퓨즈·열화상 시험",
                acceptance_check=(
                    "커넥터 역삽입 방지 및 핀맵 도통 검사, 메인/분기 퓨즈 보호 동작 확인, "
                    "연속 부하 시 모터·드라이버·배선 온도 상승 실측."
                ),
                status_tags=(BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
            )
        )
    if any(p.role is PartRole.BATTERY for p in design.parts):
        tests.append(
            PhysicalTestItem(
                test_id="TEST-BATT-01",
                category="battery_safety",
                title="배터리 보호팩 인증서(IEC 62133-2 / UN38.3) 및 외피 이격 검사",
                acceptance_check=(
                    "사전 인증 보호팩(<= 100 Wh) 확인, 체결 볼트 끝단과 배터리 외피 최소 5 mm 이격 검증."
                ),
                status_tags=(BADGE_VERIFY_TAG,),
            )
        )
    if any(j.kind in (JointKind.HINGE, JointKind.SLIDER) for j in design.joints):
        tests.append(
            PhysicalTestItem(
                test_id="TEST-KIN-01",
                category="kinematics",
                title="가동 관절 스윕 간섭 및 리미트 스톱 시험",
                acceptance_check="전 가동 범위에서 케이블 협착·프레임 간섭 0건 확인.",
                status_tags=(BADGE_VERIFY_TAG,),
            )
        )
    tests.append(
        PhysicalTestItem(
            test_id="TEST-ENV-01",
            category="environmental",
            title="동작 환경(온도·습도·분진/방수) 조건 확정 및 시험 계획 수립",
            acceptance_check="목표 사용 환경 정의 후 IP/온도/진동 시험 수행 전까지 환경 등급 미보증 유지.",
            status_tags=(BADGE_VERIFY_TAG,),
        )
    )

    return tuple(limitations), tuple(tests)


# --- Public API ------------------------------------------------------------------------------------------------------


def generate_hardware_spec_sheet(
    project: Project,
    *,
    quotes: Sequence[CostQuote] = (),
    fuse_margin: float = FUSE_MARGIN,
    voltage_drop_limit_fraction: float = VOLTAGE_DROP_LIMIT_FRACTION,
    tolerance_class: Iso2768Class = Iso2768Class.M,
    joint_bolt_overrides: Sequence[JointBoltOverride] = (),
    hand_calc_report: HandCalcReport | None = None,
    closed_loop_summary: ClosedLoopVerdictRef | None = None,
    ambient_temp_min_c: float | None = None,
    ambient_temp_max_c: float | None = None,
    ip_rating: str | None = None,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> HardwareSpecSheet:
    """Generate a deterministic HW-05 `HardwareSpecSheet` from `project`.

    - Refuses incomplete projects (`ProjectIncomplete`).
    - Canonicalizes `project` (`canonical_order`) so outputs are byte-identical under input permutations.
    - Integrates `extract_kit_bom`, `extract_wiring_harness`, `generate_drawing_package`, exact world-frame
      envelope bounds, power/thermal limits, connector pinout table, `[확인 필요]` environmental ratings,
      and V5 cited provenance ledger.
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design

    bom = extract_kit_bom(
        ordered,
        quotes=quotes,
        cache=cache,
        library_dir=library_dir,
    )
    wiring = extract_wiring_harness(
        ordered,
        fuse_margin=fuse_margin,
        voltage_drop_limit_fraction=voltage_drop_limit_fraction,
    )
    drawings = generate_drawing_package(
        ordered,
        tolerance_class=tolerance_class,
        joint_bolt_overrides=joint_bolt_overrides,
        hand_calc_report=hand_calc_report,
        cache=cache,
        library_dir=library_dir,
    )

    envelope = _compute_assembly_envelope(design)
    mass = _build_mass_summary(bom, closed_loop_summary)
    power_thermal = _build_power_thermal(wiring)
    connector_pinouts = _build_connector_pinouts(wiring)
    environmental = _build_environmental_rating(
        ordered.world.planet,
        ambient_temp_min_c=ambient_temp_min_c,
        ambient_temp_max_c=ambient_temp_max_c,
        ip_rating=ip_rating,
    )
    catalog_fulfillment = _build_catalog_fulfillment(bom, drawings)
    cited_provenance = _extract_cited_provenance(design)
    numeric_claims = _build_numeric_claims(
        envelope=envelope,
        mass=mass,
        power_thermal=power_thermal,
        pinouts=connector_pinouts,
        bom=bom,
        cited_records=cited_provenance,
    )
    limitations, next_tests = _build_limitations_and_tests(
        design=design,
        bom=bom,
        wiring=wiring,
        drawings=drawings,
        hand_calc_report=hand_calc_report,
        closed_loop=closed_loop_summary,
    )

    disclaimer_labels: list[str] = [
        SPEC_SHEET_BANNER,
        UNVERIFIED_KIT_LABEL,
        HAND_CALC_LABEL,
        K04_AGE_SCOPE_NOTICE,
    ]
    if any(p.role is PartRole.BATTERY for p in design.parts):
        disclaimer_labels.append(K04_BATTERY_CLEARANCE_NOTICE)
    if drawings.excluded_high_risk_part_ids:
        disclaimer_labels.append(K04_HIGH_RISK_EXCLUSION_NOTICE)

    overall_badge_pool: list[Badge] = [
        *envelope.input_badges,
        *mass.input_badges,
        *power_thermal.input_badges,
        environmental.badge,
        *(c.badge for c in numeric_claims),
    ]
    ordered_overall = _order_badges(overall_badge_pool)
    weak_overall = weakest(ordered_overall) if ordered_overall else None

    hc_count = len(hand_calc_report.results) if hand_calc_report is not None else 0
    hc_exceed = (
        sum(1 for r in hand_calc_report.results if r.status.value != "within_allowable")
        if hand_calc_report is not None
        else 0
    )

    return HardwareSpecSheet(
        project_hash=digest,
        planet=ordered.world.planet,
        front_page_banner=SPEC_SHEET_BANNER,
        disclaimer_labels=tuple(dict.fromkeys(disclaimer_labels)),
        envelope=envelope,
        mass=mass,
        power_thermal=power_thermal,
        connector_pinouts=connector_pinouts,
        environmental=environmental,
        catalog_fulfillment=catalog_fulfillment,
        bom=bom,
        wiring=wiring,
        drawings=drawings,
        hand_calc_included=hand_calc_report is not None,
        hand_calc_label=HAND_CALC_LABEL,
        hand_calc_result_count=hc_count,
        hand_calc_exceeding_count=hc_exceed,
        cited_provenance=cited_provenance,
        numeric_claims=numeric_claims,
        model_limitations=limitations,
        next_physical_tests=next_tests,
        overall_badges=ordered_overall,
        overall_weakest_badge=weak_overall,
    )


def verify_spec_sheet_provenance(spec_sheet: HardwareSpecSheet) -> tuple[ProvenanceAuditIssue, ...]:
    """Audit that every numeric claim in `spec_sheet` has a valid badge and matches raw sub-artifacts.

    Returns an empty tuple when all checks pass.
    """
    issues: list[ProvenanceAuditIssue] = []

    if spec_sheet.front_page_banner != SPEC_SHEET_BANNER:
        issues.append(
            ProvenanceAuditIssue(
                code="missing_front_page_banner",
                claim_id="front_page_banner",
                message=f"front_page_banner must equal {SPEC_SHEET_BANNER!r}",
            )
        )

    if BADGE_VERIFY_TAG not in spec_sheet.environmental.status_tags:
        issues.append(
            ProvenanceAuditIssue(
                code="environmental_missing_verify_tag",
                claim_id="environmental",
                message=f"environmental rating must carry {BADGE_VERIFY_TAG}",
            )
        )

    bom_parts = {p.line_id: p for p in spec_sheet.bom.parts}
    buses = {b.bus_id: b for b in spec_sheet.wiring.buses}
    pt_buses = {b.bus_id: b for b in spec_sheet.power_thermal.buses}
    conns = {c.connector_id: c for c in spec_sheet.wiring.connectors}
    cites = {r.record_id: r for r in spec_sheet.cited_provenance}

    def check_val(claim: SpecNumericClaim, expected: float | None) -> None:
        if expected is None or not math.isclose(claim.value, expected, rel_tol=1e-9, abs_tol=1e-12):
            issues.append(
                ProvenanceAuditIssue(
                    code="raw_value_mismatch",
                    claim_id=claim.claim_id,
                    message=f"claim {claim.claim_id} reports {claim.value!r}, raw artifact has {expected!r}",
                )
            )

    for claim in spec_sheet.numeric_claims:
        if not claim.source_ref.strip():
            issues.append(
                ProvenanceAuditIssue(
                    code="empty_source_ref",
                    claim_id=claim.claim_id,
                    message=f"claim {claim.claim_id} has empty source_ref",
                )
            )
        cid = claim.claim_id
        if cid == "envelope.length_x_mm":
            check_val(claim, spec_sheet.envelope.length_x_mm)
        elif cid == "envelope.width_y_mm":
            check_val(claim, spec_sheet.envelope.width_y_mm)
        elif cid == "envelope.height_z_mm":
            check_val(claim, spec_sheet.envelope.height_z_mm)
        elif cid == "mass.dry_mass_total_kg":
            check_val(claim, spec_sheet.bom.dry_mass_total_kg)
        elif cid == "mass.wet_mass_total_kg":
            check_val(claim, spec_sheet.bom.wet_mass_total_kg)
        elif cid == "mass.propellant_mass_total_kg":
            check_val(claim, spec_sheet.bom.propellant_mass_total_kg)
        elif cid.startswith("bom.") and cid.endswith(".total_dry_mass_kg"):
            line_id = cid[len("bom.") : -len(".total_dry_mass_kg")]
            line = bom_parts.get(line_id)
            check_val(claim, None if line is None else line.total_dry_mass_kg)
        elif cid.startswith("power."):
            rest = cid[len("power.") :]
            bus_id, field = rest.rsplit(".", 1)
            bus = buses.get(bus_id)
            if bus is None:
                check_val(claim, None)
            elif field == "nominal_voltage_v":
                check_val(claim, bus.nominal_voltage_v)
            elif field == "peak_stall_power_w":
                check_val(claim, bus.peak_stall_power_w)
            elif field == "continuous_power_w":
                check_val(claim, bus.continuous_power_w)
            else:
                check_val(claim, None)
        elif cid.startswith("thermal.") and cid.endswith(".harness_stall_joule_loss_w"):
            bus_id = cid[len("thermal.") : -len(".harness_stall_joule_loss_w")]
            ptb = pt_buses.get(bus_id)
            check_val(claim, None if ptb is None else ptb.harness_stall_joule_loss_w)
        elif cid.startswith("connector.") and cid.endswith(".continuous_rating_a"):
            conn_id = cid[len("connector.") : -len(".continuous_rating_a")]
            conn = conns.get(conn_id)
            check_val(claim, None if conn is None else conn.continuous_rating_a)
        elif cid.startswith("cite:"):
            rec = cites.get(cid)
            check_val(claim, None if rec is None else rec.value)
            if rec is not None and not (rec.source_locator or rec.source_url):
                issues.append(
                    ProvenanceAuditIssue(
                        code="cite_missing_locator_or_url",
                        claim_id=cid,
                        message=f"cited record {cid} lacks locator/url",
                    )
                )

    return tuple(issues)


# --- Serialization (JSON, Markdown, deterministic ZIP bundle) --------------------------------------------------------


def spec_sheet_to_json(spec_sheet: HardwareSpecSheet) -> str:
    """Serialize `HardwareSpecSheet` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = spec_sheet.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _fmt_badge(badge: Badge | None) -> str:
    return "—" if badge is None else f"`{badge.value}` ({BADGE_LABEL_KO[badge]})"


def _fmt_opt_float(value: float | None, unit: str, digits: int = 3) -> str:
    if value is None:
        return f"미지정 {BADGE_VERIFY_TAG}"
    return f"{value:.{digits}f} {unit}"


def spec_sheet_to_markdown(spec_sheet: HardwareSpecSheet) -> str:
    """Render a deterministic Korean/English engineering Markdown specification sheet."""
    env = spec_sheet.envelope
    mass = spec_sheet.mass
    pt = spec_sheet.power_thermal
    er = spec_sheet.environmental
    cat = spec_sheet.catalog_fulfillment

    lines: list[str] = [
        "# 하드웨어 사양서 (Hardware Specification Sheet)",
        "",
        f"> **{spec_sheet.front_page_banner}**",
        "",
        f"- **Project Hash**: `{spec_sheet.project_hash}`",
        f"- **Target Planet**: `{spec_sheet.planet}`",
        f"- **Schema Version**: `{spec_sheet.schema_version}`",
        f"- **Weakest Provenance Badge**: {_fmt_badge(spec_sheet.overall_weakest_badge)}",
        f"- **Hand-Calc Status**: `{spec_sheet.hand_calc_label}` "
        f"({'첨부: ' + str(spec_sheet.hand_calc_result_count) + '건' if spec_sheet.hand_calc_included else '미첨부 ' + BADGE_VERIFY_TAG})",
        "",
        "## 1. 외형 및 치수 (Envelope & Dimensions)",
        "",
    ]
    if env.has_geometry:
        lines.extend(
            [
                "| 항목 | 값 [mm] | 값 [m] | 배지 | 상태 |",
                "|---|---:|---:|---|---|",
                f"| 길이 (X) | {env.length_x_mm:.2f} | {env.length_x_m:.4f} | {_fmt_badge(env.weakest_badge)} | {' / '.join(env.status_tags)} |",
                f"| 폭 (Y) | {env.width_y_mm:.2f} | {env.width_y_m:.4f} | {_fmt_badge(env.weakest_badge)} | {' / '.join(env.status_tags)} |",
                f"| 높이 (Z) | {env.height_z_mm:.2f} | {env.height_z_m:.4f} | {_fmt_badge(env.weakest_badge)} | {' / '.join(env.status_tags)} |",
                f"| 외접 부피 (AABB) | — | {env.bounding_volume_m3:.6f} m^3 | {_fmt_badge(env.weakest_badge)} | {env.instance_count} instances |",
                "",
                f"- {env.note}",
            ]
        )
    else:
        lines.append(f"- {env.note}")

    lines.extend(
        [
            "",
            "## 2. 건조·습윤 질량 및 폐루프 (Dry / Wet Mass & Closed Loop)",
            "",
            "| 항목 | 값 [kg] | 배지 |",
            "|---|---:|---|",
            f"| 건조 질량 합계 (Dry) | {mass.dry_mass_total_kg:.4f} | {_fmt_badge(mass.weakest_badge)} |",
            f"| 재료 밀도 기반 질량 | {mass.material_derived_mass_kg:.4f} | {_fmt_badge(mass.weakest_badge)} |",
            f"| 부품 선언/데이터시트 질량 | {mass.declared_mass_total_kg:.4f} | {_fmt_badge(mass.weakest_badge)} |",
            f"| 추진제 용량 질량 (Tank) | {mass.propellant_mass_total_kg:.4f} | {_fmt_badge(mass.weakest_badge)} |",
            f"| 습윤 질량 합계 (Wet) | {mass.wet_mass_total_kg:.4f} | {_fmt_badge(mass.weakest_badge)} |",
            f"| 약한 근거(선언/추정/기본값) 질량 비중 | {mass.weak_evidence_mass_kg:.4f} ({mass.weak_evidence_mass_fraction:.1%}) | {_fmt_badge(mass.weakest_badge)} |",
            "",
            f"- {mass.unmodeled_hardware_note}",
        ]
    )
    if mass.closed_loop is not None:
        cl = mass.closed_loop
        lines.extend(
            [
                "",
                "### 질량 폐루프 전후 판정 (HW-04b)",
                "",
                f"- **전**: {cl.before_mass_kg:.4f} kg → `{cl.before_verdict_label}`"
                + (f" (p_success={cl.before_p_success:.3f})" if cl.before_p_success is not None else ""),
                f"- **후 (+{cl.added_unmodeled_mass_kg:.4f} kg)**: {cl.after_mass_kg:.4f} kg → `{cl.after_verdict_label}`"
                + (f" (p_success={cl.after_p_success:.3f})" if cl.after_p_success is not None else ""),
                f"- **배지 / 출처**: {_fmt_badge(cl.badge)} — {cl.source_ref}",
            ]
        )

    lines.extend(
        [
            "",
            "## 3. 전력 및 열 한계 (Power & Thermal Limits)",
            "",
            f"- **전원 버스 수**: {pt.bus_count} | **총 스톨 첨두 전력**: {pt.total_peak_stall_power_w:.2f} W | "
            f"**총 연속 추정 전력**: {_fmt_opt_float(pt.total_continuous_power_w, 'W', 2)}",
            f"- **하네스 스톨 줄 손실 합계**: {pt.total_harness_stall_joule_loss_w:.2f} W {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
            f"- **최대 허용 주위 온도 / 표면 온도**: {_fmt_opt_float(pt.max_rated_ambient_temp_c, 'C', 1)} / "
            f"{_fmt_opt_float(pt.max_component_surface_temp_c, 'C', 1)} ({THERMAL_UNMODELED_LABEL})",
        ]
    )
    if pt.buses:
        lines.extend(
            [
                "",
                "| Bus ID | 공칭 전압 [V] | 스톨 전류 [A] | 첨두 전력 [W] | 연속 전력 [W] | 메인 퓨즈 [A] | 하네스 손실 [W] | 배지 |",
                "|---|---:|---:|---:|---:|---:|---:|---|",
            ]
        )
        for bus in pt.buses:
            lines.append(
                f"| `{bus.bus_id}` | {bus.nominal_voltage_v:.2f} | {bus.stall_current_total_a:.2f} | "
                f"{bus.peak_stall_power_w:.2f} | {_fmt_opt_float(bus.continuous_power_w, 'W', 2)} | "
                f"{_fmt_opt_float(bus.main_fuse_rating_a, 'A', 1)} | {bus.harness_stall_joule_loss_w:.2f} | "
                f"{_fmt_badge(bus.weakest_badge)} |"
            )
    for note in pt.notes:
        lines.append(f"- {note}")

    lines.extend(
        [
            "",
            "## 4. 커넥터 핀아웃 표 (Connector Pinout Table)",
            "",
        ]
    )
    if spec_sheet.connector_pinouts:
        for conn in spec_sheet.connector_pinouts:
            lines.extend(
                [
                    f"### `{conn.connector_id}` — {conn.family} ({conn.net.value}, mating_key=`{conn.mating_key}`, "
                    f"rating={conn.continuous_rating_a:g} A, fuse={_fmt_opt_float(conn.linked_fuse_rating_a, 'A', 1)})",
                    "",
                    "| Pin | Signal | Role | Voltage [V] | Max Current [A] | AWG | Note |",
                    "|---:|---|---|---:|---:|---:|---|",
                ]
            )
            for pin in conn.pins:
                lines.append(
                    f"| {pin.pin_number} | `{pin.signal_name}` | {pin.direction_or_role} | "
                    f"{'—' if pin.nominal_voltage_v is None else f'{pin.nominal_voltage_v:g}'} | "
                    f"{'—' if pin.max_current_a is None else f'{pin.max_current_a:.2f}'} | "
                    f"{'—' if pin.awg is None else pin.awg} | {pin.note} |"
                )
            lines.append("")
    else:
        lines.append(f"- 추출된 전기 커넥터가 없다. {BADGE_VERIFY_TAG}")

    lines.extend(
        [
            "",
            "## 5. 환경 등급 (Environmental Rating)",
            "",
            f"- **상태**: {er.status_label} ({' / '.join(er.status_tags)})",
            f"- **방진·방수 (IP)**: {er.ip_rating or f'미지정 {BADGE_VERIFY_TAG}'}",
            f"- **동작 온도 범위**: {_fmt_opt_float(er.operating_temp_min_c, 'C', 1)} ~ {_fmt_opt_float(er.operating_temp_max_c, 'C', 1)}",
            f"- **보관 온도 / 습도 / 진동 규격**: 미지정 {BADGE_VERIFY_TAG}",
            f"- **배지 / 출처**: {_fmt_badge(er.badge)} — {er.source_ref}",
        ]
    )
    for note in er.notes:
        lines.append(f"- {note}")

    lines.extend(
        [
            "",
            "## 6. BOM 및 카탈로그 충족도 (BOM & Catalog Fulfillment)",
            "",
            f"- **부품 카탈로그 일치**: {cat.catalog_matched_part_lines}/{cat.total_part_lines} "
            f"(변경 {cat.catalog_diff_part_lines}, 사용자 정의 {cat.custom_part_lines})",
            f"- **재료 카탈로그 일치**: {cat.catalog_matched_material_rows}/{cat.total_material_rows}",
            f"- **제작 도면 수**: {spec_sheet.drawings.drawing_count}건 | "
            f"**체결 목록 항목**: {len(spec_sheet.drawings.fastener_schedule.items)}건",
        ]
    )
    if spec_sheet.bom.parts:
        lines.extend(
            [
                "",
                "| Line ID | Part | Qty | Material | Unit [kg] | Total [kg] | Badge | Status |",
                "|---|---|---:|---|---:|---:|---|---|",
            ]
        )
        for p in spec_sheet.bom.parts:
            lines.append(
                f"| `{p.line_id}` | {p.part_name} (`{p.part_id}`) | {p.quantity} | {p.material_id or '—'} | "
                f"{p.unit_dry_mass_kg:.4f} | {p.total_dry_mass_kg:.4f} | {_fmt_badge(p.weakest_badge)} | "
                f"{' / '.join(p.status_tags)} |"
            )

    lines.extend(
        [
            "",
            "## 7. V5 인용 출처 원장 (V5 Cited Provenance)",
            "",
        ]
    )
    if spec_sheet.cited_provenance:
        lines.extend(
            [
                "| Record ID | Value | Unit | Locator / URL | Source Ref |",
                "|---|---:|---|---|---|",
            ]
        )
        for rec in spec_sheet.cited_provenance:
            loc = rec.source_locator or ""
            url = rec.source_url or ""
            where = " | ".join(x for x in (loc, url) if x)
            lines.append(
                f"| `{rec.record_id}` | {rec.value:g} | `{rec.unit.value}` | {where} | {rec.source_ref} |"
            )
    else:
        lines.append(f"- 인용(`cite`) 출처 항목이 없다. {BADGE_VERIFY_TAG}")

    lines.extend(
        [
            "",
            "## 8. 모델 한계 및 다음 실물 시험 목록 (Model Limitations & Next Physical Tests)",
            "",
            "### 모델 한계",
        ]
    )
    for lim in spec_sheet.model_limitations:
        lines.append(f"- {lim}")

    lines.extend(
        [
            "",
            "### 다음에 할 실물 시험 목록",
            "",
            "| Test ID | Category | Test | Acceptance Check | Tags |",
            "|---|---|---|---|---|",
        ]
    )
    for t in spec_sheet.next_physical_tests:
        lines.append(
            f"| `{t.test_id}` | {t.category} | {t.title} | {t.acceptance_check} | {' / '.join(t.status_tags)} |"
        )

    return "\n".join(lines) + "\n"


def spec_sheet_to_zip_bytes(spec_sheet: HardwareSpecSheet) -> bytes:
    """Package Markdown, JSON, BOM, wiring, and drawing artifacts into a deterministic ZIP archive."""
    entries: dict[str, str] = {
        "hardware-spec.md": spec_sheet_to_markdown(spec_sheet),
        "hardware-spec.json": spec_sheet_to_json(spec_sheet),
        "bom/bom.json": bom_to_json(spec_sheet.bom),
        "bom/bom.csv": bom_to_csv(spec_sheet.bom),
        "wiring/wiring.json": wiring_to_json(spec_sheet.wiring),
        "wiring/wiring.csv": wiring_to_csv(spec_sheet.wiring),
        "drawings/drawing-package.json": drawing_package_to_json(spec_sheet.drawings),
        "drawings/fastener-schedule.csv": fastener_schedule_to_csv(spec_sheet.drawings.fastener_schedule),
    }

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname in sorted(entries):
            info = zipfile.ZipInfo(filename=arcname, date_time=_ZIP_FIXED_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, entries[arcname].encode("utf-8"))
    return buf.getvalue()


def write_spec_sheet_bundle(
    spec_sheet: HardwareSpecSheet,
    output_dir: Path,
    *,
    basename: str = "hardware-spec",
) -> tuple[Path, Path]:
    """Write `<basename>.md` and `<basename>.zip` deterministically into `output_dir`."""
    if not basename or "/" in basename or "\\" in basename:
        raise SpecSheetError(f"invalid basename {basename!r}")
    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    md_path = out_dir / f"{basename}.md"
    zip_path = out_dir / f"{basename}.zip"
    md_path.write_text(spec_sheet_to_markdown(spec_sheet), encoding="utf-8")
    zip_path.write_bytes(spec_sheet_to_zip_bytes(spec_sheet))
    return md_path, zip_path
