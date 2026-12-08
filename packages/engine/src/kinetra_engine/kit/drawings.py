"""Deterministic manufacturing drawing package and fastener schedule generator (HW-08).

    generate_drawing_package(
        project,
        *,
        tolerance_class=Iso2768Class.M,
        joint_bolt_overrides=None,
        hand_calc_report=None,
        cache=None,
        library_dir=None,
    ) -> ManufacturingDrawingPackage

    drawing_package_to_json(package) -> str
    render_part_drawing_svg(drawing) -> str
    render_drawing_package_svgs(package) -> dict[str, str]
    fastener_schedule_to_csv(schedule) -> str

Generates reproducible per-part 2D orthographic engineering drawings (front / top / right projections,
bounding extents, key feature dimensions, snap-point callouts, ISO 2768 general tolerance table,
recommended machining/fabrication process, edge-break/deburring callout, and K-04 safety/certification
disclaimers) plus an ISO metric fastener schedule (`FastenerSchedule`) directly from a `Project`.

**Honesty & V1/V5 boundaries (HW-08 DoD + K-04 safety-certification.md):**
- Every drawing package, part sheet, and SVG title block carries mandatory honest notices:
  * `UNVERIFIED_KIT_LABEL` ("실물 검증 없음 · 제작 지침이 아닙니다" — inherited from `bom.py`).
  * K-04 safety & certification notices: target age 14+ non-toy framing, sharp-edge deburring/chamfer
    requirement (`C0.5` / `R0.5 mm [추정][확인 필요]`), CFRP dust/splinter prohibition for user machining,
    rotational pinch/entanglement guarding & flush coupler callout, spring retention + eye protection,
    and explicit exclusion of high-pressure thrusters/tanks/separators from S5 consumer kits.
- **No fabricated tolerances or torque specs**:
  * ISO 2768-1 (`f`/`m`/`c`/`v`) general linear tolerance bands are explicitly badged `Badge.DEFAULT`
    (Kinetra default shop-drawing band selection citing ISO 2768-1:1989 nominal length brackets,
    with `[확인 필요]` because functional mating fits must be verified by an engineer before machining).
  * Fastener sizing, thread engagement, bolt lengths, and tightening torque guidance carry
    `Badge.ESTIMATE` and explicit `[추정]` and `[확인 필요]` tags because `DesignSpec` models
    joints kinematically rather than as threaded holes and real joint stiffness/friction varies.
  * When an optional HW-03b `HandCalcReport` (`statics/hand_calc.py`) is supplied, matching bolt checks
    are cross-referenced transparently (`HAND_CALC_LABEL` = `"수계산: FEA 필요"`, never claiming `"안전하다"`).
- **Determinism**:
  * Canonicalizes input via `canonical_order(project)` and `project_hash(project)` so permuted input
    collections produce byte-identical `ManufacturingDrawingPackage` JSON, CSV, and per-part SVGs.
  * Refuses incomplete projects via `require_complete(project, BlockedOperation.COMPILE)`.
  * Zero hardcoded planet gravity or liquid density literals.
"""

from __future__ import annotations

import csv
import io
import json
import math
import xml.etree.ElementTree as ET
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from html import escape as _xml_escape
from pathlib import Path
from typing import Annotated, Literal

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    DesignSpec,
    Joint,
    JointKind,
    Material,
    PartDef,
    PartRole,
    Project,
    Quantity,
    Unit,
    canonical_order,
    catalog_differences,
    definition_hash,
    project_hash,
    require_complete,
)
from kinetra_core.shape import Box, Cylinder, Sphere
from pydantic import BaseModel, ConfigDict, Field

from ..parts import PartCache, ShapeError, library_hashes
from ..parts._shape import Placed, Resolved, resolve_shape
from ..parts.library import LIBRARY_DIR
from ..statics.hand_calc import HAND_CALC_LABEL, HandCalcReport, HandCalcResult
from ..statics.twr import BADGE_STRENGTH, weakest
from .bom import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    CATALOG_MISMATCH_LABEL,
    UNVERIFIED_KIT_LABEL,
    extract_kit_bom,
)

DRAWING_PACKAGE_SCHEMA_VERSION = "1.0.0"

DRAWING_DISCLAIMER_LABEL = UNVERIFIED_KIT_LABEL
"""Mandatory top-level honesty banner (HW-05 / K-01 / K-04 / HW-08)."""

K04_AGE_SCOPE_NOTICE = (
    "[확인 필요] K-04 안전·인증 기준: 만 14세 이상(14+) 성인·대학·메이커용 DIY 로보틱스 키트 전제 "
    "(어린이용 완구 아님; 국가별 KC·CE·FCC·UL/IEC 62133-2·UN38.3 적합성 평가 전 출하 No-Go)."
)
K04_EDGE_BREAK_NOTICE = (
    "[추정] [확인 필요] K-04 기계 안전 기준: 모든 절단·절삭 금속 모서리는 디버링 및 모따기 "
    "(최소 C0.5 또는 R0.5 mm, UL 1439 예리한 모서리 점검 준용) 필수."
)
K04_CFRP_MACHINING_NOTICE = (
    "[확인 필요] K-04 복합재 안전 기준: CFRP(탄소섬유) 부품은 분진·전도성 파편·가시 위험이 있으므로 "
    "사용자 절단·드릴링을 금지하며, S5 1차 키트에서는 제외하거나 완전 밀봉·가공 완료품만 공급한다."
)
K04_HIGH_RISK_EXCLUSION_NOTICE = (
    "[확인 필요] K-04 고위험 부품 제외 기준: 냉가스 추력기(thruster)·압력 탱크(tank)·분리기(separator)는 "
    "고압가스/비산 안전 규제 대상이므로 S5 소비자 키트 제작·출하 대상에서 제외한다(시뮬레이션 전용)."
)
K04_ROTATING_GUARD_NOTICE = (
    "[확인 필요] K-04 협착·감김 방지 기준: 회전축·구동 휠·링크 관절에는 고정식 가드 또는 안전 간극"
    "(< 4 mm 또는 >= 25 mm, ISO 13854 참조)과 매립형(flush) 허브/커플러를 적용한다."
)
K04_SPRING_RETENTION_NOTICE = (
    "[확인 필요] K-04 스프링 안전 기준: 압축 스프링 조립·분해 시 이탈 방지 가이드 구조를 적용하고 "
    "보호안경 착용을 작업 지침에 명시한다."
)
K04_BATTERY_CLEARANCE_NOTICE = (
    "[확인 필요] K-04 배터리 안전 기준: 베어셀 직접 조립 금지(사전 인증 보호팩 <= 100 Wh 채택), "
    "난연 하우징 적용 및 체결 볼트 끝단과 배터리 외피 사이 최소 5 mm 이격을 확인한다."
)
FASTENER_TORQUE_DISCLAIMER = (
    "[추정] [확인 필요] 체결 규격·나사산 물림 길이·체결 토크는 ISO 898-1(Class 8.8) 및 "
    "일반 너트 계수 K=0.20(건식 추정) 기반 참고치이다. 실제 체결부 강성·윤활·모재 강도에 따라 "
    "반드시 조립 시제품과 수계산/FEA로 검증해야 한다."
)
TOLERANCE_DISCLAIMER = (
    "[확인 필요] 일반 공차는 ISO 2768-1 등급 선택에 따른 기본 참고값(default)이다. "
    "베어링 하우징·축 끼워맞춤(ISO 286 H7/g6 등) 및 조립 누적 공차는 제작 전 엔지니어가 개별 지정해야 한다."
)

_MM_PER_M = 1000.0  # SI metres to millimetres scale factor
_EDGE_BREAK_MIN_MM = 0.5
_MIN_THREAD_ENGAGEMENT_STEEL_FACTOR = 1.0  # >= 1.0 * d in steel (Machinery's Handbook rule of thumb)
_MIN_THREAD_ENGAGEMENT_ALUMINUM_FACTOR = 1.5  # >= 1.5 * d in aluminum alloys
_MIN_THREAD_ENGAGEMENT_POLYMER_FACTOR = 2.0  # >= 2.0 * d in POM/polymer or threaded insert required
_DEFAULT_NUT_FACTOR_K = 0.20  # Typical dry steel-on-steel torque coefficient K (Shigley, Sec. 8-9)
_ISO898_CLASS_8_8_PROOF_STRESS_MPA = 580.0  # ISO 898-1:2013 Property Class 8.8 (<= M16) proof stress S_p = 580 MPa
_PRELOAD_PROOF_FRACTION = 0.75  # Shigley Sec. 8-7 reusable-joint preload target F_i = 0.75 * F_p

_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]
_POSITIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]


class DrawingError(ValueError):
    """Raised when manufacturing drawing or fastener schedule generation fails."""


class Iso2768Class(StrEnum):
    """ISO 2768-1 general linear tolerance class."""

    F = "f"  # fine
    M = "m"  # medium
    C = "c"  # coarse
    V = "v"  # very coarse


class FabricationProcess(StrEnum):
    """Recommended manufacturing or sourcing path for one BOM part line."""

    COTS_PURCHASED = "cots_purchased"
    CNC_MILLING = "cnc_milling"
    CNC_TURNING = "cnc_turning"
    SHEET_LASER_OR_WATERJET = "sheet_laser_or_waterjet"
    COMPOSITE_PREFAB_SUPPLIER = "composite_prefab_supplier"
    SIMULATION_ONLY_EXCLUDED = "simulation_only_excluded"


class ProjectionViewKind(StrEnum):
    """Standard third-angle 2D orthographic projection views (right-handed +Z up)."""

    FRONT = "front"  # X-Z plane (looking from -Y toward +Y)
    TOP = "top"  # X-Y plane (looking from +Z toward -Z)
    RIGHT = "right"  # Y-Z plane (looking from +X toward -X)


class FastenerHardwareKind(StrEnum):
    """Category of fastener/joint hardware row in `FastenerSchedule`."""

    METRIC_BOLT_SET = "metric_bolt_set"
    PIVOT_SHAFT_KIT = "pivot_shaft_kit"
    LINEAR_GUIDE_KIT = "linear_guide_kit"


# ISO 2768-1:1989 Table 1 — Permissible deviations for linear dimensions [mm].
# Each tuple: (lower_mm_inclusive_or_gt, upper_mm_inclusive, {Iso2768Class: plus_minus_mm | None}).
_ISO_2768_1_LINEAR_TABLE: tuple[tuple[float, float, dict[Iso2768Class, float | None]], ...] = (
    (0.5, 3.0, {Iso2768Class.F: 0.05, Iso2768Class.M: 0.1, Iso2768Class.C: 0.2, Iso2768Class.V: None}),
    (3.0, 6.0, {Iso2768Class.F: 0.05, Iso2768Class.M: 0.1, Iso2768Class.C: 0.3, Iso2768Class.V: 0.5}),
    (6.0, 30.0, {Iso2768Class.F: 0.1, Iso2768Class.M: 0.2, Iso2768Class.C: 0.5, Iso2768Class.V: 1.0}),
    (30.0, 120.0, {Iso2768Class.F: 0.15, Iso2768Class.M: 0.3, Iso2768Class.C: 0.8, Iso2768Class.V: 1.5}),
    (120.0, 400.0, {Iso2768Class.F: 0.2, Iso2768Class.M: 0.5, Iso2768Class.C: 1.2, Iso2768Class.V: 2.5}),
    (400.0, 1000.0, {Iso2768Class.F: 0.3, Iso2768Class.M: 0.8, Iso2768Class.C: 2.0, Iso2768Class.V: 4.0}),
    (1000.0, 2000.0, {Iso2768Class.F: 0.5, Iso2768Class.M: 1.2, Iso2768Class.C: 3.0, Iso2768Class.V: 6.0}),
    (2000.0, 4000.0, {Iso2768Class.F: None, Iso2768Class.M: 2.0, Iso2768Class.C: 4.0, Iso2768Class.V: 8.0}),
)


class _MetricSpec(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)

    designation: str
    nominal_diameter_mm: float
    pitch_mm: float
    tensile_stress_area_mm2: float
    head_diameter_mm: float
    nut_height_mm: float
    washer_od_mm: float
    washer_thickness_mm: float
    clearance_hole_mm: float
    standard_lengths_mm: tuple[int, ...]


# ISO 261 / ISO 898-1 standard coarse metric thread catalog (M2 .. M12).
_ISO_METRIC_SPECS: tuple[_MetricSpec, ...] = (
    _MetricSpec(
        designation="M2",
        nominal_diameter_mm=2.0,
        pitch_mm=0.4,
        tensile_stress_area_mm2=2.07,
        head_diameter_mm=3.8,
        nut_height_mm=1.6,  # gravity-scan: ok ISO 4032 M2 nut max thickness 1.6 mm
        washer_od_mm=5.0,
        washer_thickness_mm=0.3,
        clearance_hole_mm=2.4,
        standard_lengths_mm=(6, 8, 10, 12, 16, 20),
    ),
    _MetricSpec(
        designation="M3",
        nominal_diameter_mm=3.0,
        pitch_mm=0.5,
        tensile_stress_area_mm2=5.03,
        head_diameter_mm=5.5,
        nut_height_mm=2.4,
        washer_od_mm=7.0,
        washer_thickness_mm=0.5,
        clearance_hole_mm=3.4,
        standard_lengths_mm=(8, 10, 12, 16, 20, 25, 30),
    ),
    _MetricSpec(
        designation="M4",
        nominal_diameter_mm=4.0,
        pitch_mm=0.7,
        tensile_stress_area_mm2=8.78,
        head_diameter_mm=7.0,
        nut_height_mm=3.2,
        washer_od_mm=9.0,
        washer_thickness_mm=0.8,
        clearance_hole_mm=4.5,
        standard_lengths_mm=(10, 12, 16, 20, 25, 30, 35, 40),
    ),
    _MetricSpec(
        designation="M5",
        nominal_diameter_mm=5.0,
        pitch_mm=0.8,
        tensile_stress_area_mm2=14.2,
        head_diameter_mm=8.5,
        nut_height_mm=4.7,
        washer_od_mm=10.0,
        washer_thickness_mm=1.0,
        clearance_hole_mm=5.5,
        standard_lengths_mm=(12, 16, 20, 25, 30, 35, 40, 50),
    ),
    _MetricSpec(
        designation="M6",
        nominal_diameter_mm=6.0,
        pitch_mm=1.0,
        tensile_stress_area_mm2=20.1,
        head_diameter_mm=10.0,
        nut_height_mm=5.2,
        washer_od_mm=12.0,
        washer_thickness_mm=1.6,  # gravity-scan: ok ISO 7089 M6 washer thickness 1.6 mm
        clearance_hole_mm=6.6,
        standard_lengths_mm=(16, 20, 25, 30, 35, 40, 50, 60),
    ),
    _MetricSpec(
        designation="M8",
        nominal_diameter_mm=8.0,
        pitch_mm=1.25,
        tensile_stress_area_mm2=36.6,
        head_diameter_mm=13.0,
        nut_height_mm=6.8,
        washer_od_mm=16.0,
        washer_thickness_mm=1.6,  # gravity-scan: ok ISO 7089 M8 washer thickness 1.6 mm
        clearance_hole_mm=9.0,
        standard_lengths_mm=(20, 25, 30, 35, 40, 50, 60, 70, 80),
    ),
    _MetricSpec(
        designation="M10",
        nominal_diameter_mm=10.0,
        pitch_mm=1.5,
        tensile_stress_area_mm2=58.0,
        head_diameter_mm=16.0,
        nut_height_mm=8.4,
        washer_od_mm=20.0,
        washer_thickness_mm=2.0,
        clearance_hole_mm=11.0,
        standard_lengths_mm=(25, 30, 35, 40, 50, 60, 70, 80, 100),
    ),
    _MetricSpec(
        designation="M12",
        nominal_diameter_mm=12.0,
        pitch_mm=1.75,
        tensile_stress_area_mm2=84.3,
        head_diameter_mm=18.0,
        nut_height_mm=10.8,
        washer_od_mm=24.0,
        washer_thickness_mm=2.5,
        clearance_hole_mm=13.5,
        standard_lengths_mm=(30, 35, 40, 50, 60, 70, 80, 100, 120),
    ),
)

_METRIC_BY_NAME: dict[str, _MetricSpec] = {s.designation: s for s in _ISO_METRIC_SPECS}


# --- Helpers ---------------------------------------------------------------------------------------------------------


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _round_mm(v_m: float, digits: int = 4) -> float:
    return _clean_zero(round(float(v_m) * _MM_PER_M, digits))


def _order_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def iso2768_linear_tolerance_mm(
    nominal_mm: float,
    tol_class: Iso2768Class = Iso2768Class.M,
) -> float:
    """Return symmetric ± tolerance [mm] for `nominal_mm` under ISO 2768-1:1989 Table 1.

    For dimensions below 0.5 mm (outside Table 1), returns the smallest bracket tolerance (`0.5..3 mm`)
    and callers note that explicit drawing tolerances are required. For dimensions above 4000 mm,
    falls back to the largest defined bracket (`2000..4000 mm` for `m/c/v` or `1000..2000 mm` for `f`).
    """
    if not (math.isfinite(nominal_mm) and nominal_mm > 0.0):
        raise DrawingError(f"nominal_mm must be positive finite, got {nominal_mm!r}")
    for _lo, hi, mapping in _ISO_2768_1_LINEAR_TABLE:
        if nominal_mm <= hi:
            tol = mapping[tol_class]
            if tol is not None:
                return tol
            return 0.5
    last = _ISO_2768_1_LINEAR_TABLE[-1][2][tol_class]
    return 0.5 if last is None else last


def _bounding_box_m(placed: Sequence[Placed]) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    """Exact axis-aligned bounding box `(min_xyz, max_xyz)` [m] of added components via support functions."""
    adds = [p for p in placed if p.component.operation == "add"]
    if not adds:
        raise DrawingError("part shape has no 'add' components")
    mins = []
    maxs = []
    for axis_idx in range(3):
        n_pos = (1.0 if axis_idx == 0 else 0.0, 1.0 if axis_idx == 1 else 0.0, 1.0 if axis_idx == 2 else 0.0)
        n_neg = (-n_pos[0], -n_pos[1], -n_pos[2])
        lo = min(-p.body.support(n_neg) for p in adds)
        hi = max(p.body.support(n_pos) for p in adds)
        mins.append(_clean_zero(lo))
        maxs.append(_clean_zero(hi))
    return (mins[0], mins[1], mins[2]), (maxs[0], maxs[1], maxs[2])


def _placed_aabb_m(p: Placed) -> tuple[tuple[float, float, float], tuple[float, float, float]]:
    """Exact axis-aligned bounding box of a single placed primitive [m]."""
    mins = []
    maxs = []
    for axis_idx in range(3):
        n_pos = (1.0 if axis_idx == 0 else 0.0, 1.0 if axis_idx == 1 else 0.0, 1.0 if axis_idx == 2 else 0.0)
        n_neg = (-n_pos[0], -n_pos[1], -n_pos[2])
        mins.append(_clean_zero(-p.body.support(n_neg)))
        maxs.append(_clean_zero(p.body.support(n_pos)))
    return (mins[0], mins[1], mins[2]), (maxs[0], maxs[1], maxs[2])


# --- Output Pydantic Models ------------------------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class Bounds3D(_Strict):
    """Part-local axis-aligned bounding envelope in drawing millimetres [mm]."""

    min_x_mm: _FINITE
    max_x_mm: _FINITE
    min_y_mm: _FINITE
    max_y_mm: _FINITE
    min_z_mm: _FINITE
    max_z_mm: _FINITE
    size_x_mm: _POSITIVE_FINITE
    size_y_mm: _POSITIVE_FINITE
    size_z_mm: _POSITIVE_FINITE


class DimensionCallout(_Strict):
    """One explicit linear/diameter dimension on a part drawing with symmetric tolerance and provenance."""

    dimension_id: str
    label: str
    axis: Literal["x", "y", "z", "diameter", "thickness", "radial", "param"]
    nominal_mm: _POSITIVE_FINITE
    plus_tol_mm: _POSITIVE_FINITE
    minus_tol_mm: _POSITIVE_FINITE
    tolerance_standard: str
    tolerance_class: Iso2768Class
    badge: Badge
    source_ref: str
    status_tags: tuple[str, ...]


class ProjectedPrimitive2D(_Strict):
    """One resolved shape component projected onto a 2D orthographic view plane [mm]."""

    component_id: str
    operation: Literal["add", "subtract"]
    primitive_kind: Literal["box", "cylinder", "sphere"]
    projection_shape: Literal["rect", "circle"]
    u_min_mm: _FINITE
    u_max_mm: _FINITE
    v_min_mm: _FINITE
    v_max_mm: _FINITE
    center_u_mm: _FINITE
    center_v_mm: _FINITE
    radius_mm: _POSITIVE_FINITE | None = None


class OrthographicView(_Strict):
    """One 2D orthographic projection view (front X-Z, top X-Y, or right Y-Z) in millimetres."""

    view: ProjectionViewKind
    horizontal_axis: Literal["x", "y"]
    vertical_axis: Literal["y", "z"]
    u_min_mm: _FINITE
    u_max_mm: _FINITE
    v_min_mm: _FINITE
    v_max_mm: _FINITE
    width_mm: _POSITIVE_FINITE
    height_mm: _POSITIVE_FINITE
    primitives: tuple[ProjectedPrimitive2D, ...]


class SnapPointCallout(_Strict):
    """Resolved part-local snap point coordinate [mm] for hole/mounting datum reference."""

    snap_id: str
    kind: str
    x_mm: _FINITE
    y_mm: _FINITE
    z_mm: _FINITE
    badge: Badge
    source_ref: str


class MachiningGuidance(_Strict):
    """Recommended fabrication process, edge-break, surface finish, and K-04 safety flags."""

    process: FabricationProcess
    process_label_ko: str
    is_cots: bool
    excluded_from_s5_consumer_kit: bool
    edge_break_callout: str
    general_tolerance_callout: str
    surface_finish_note: str
    badge: Badge = Badge.DEFAULT
    status_tags: tuple[str, ...]
    safety_notes: tuple[str, ...]


class PartDrawing(_Strict):
    """Complete deterministic 2D engineering drawing specification for one grouped BOM part line."""

    drawing_number: str
    bom_line_id: str
    part_id: str
    part_name: str
    role: PartRole | None
    quantity: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    material_id: str | None
    material_name: str | None
    unit_dry_mass_kg: _NON_NEGATIVE_FINITE
    part_definition_hash: str
    in_shipped_library: bool
    catalog_differs: bool
    bounds: Bounds3D
    views: tuple[OrthographicView, ...]
    dimensions: tuple[DimensionCallout, ...]
    snap_points: tuple[SnapPointCallout, ...]
    machining: MachiningGuidance
    tolerance_class: Iso2768Class
    input_badges: tuple[Badge, ...]
    weakest_badge: Badge
    status_tags: tuple[str, ...]
    title_block_notices: tuple[str, ...]


class JointBoltOverride(_Strict):
    """Optional caller override for one joint's metric bolt sizing (e.g. from HW-03b bolt sizing)."""

    joint_id: str = Field(min_length=1, max_length=64)
    metric_size: str = Field(pattern=r"^M(2|3|4|5|6|8|10|12)$")
    fastener_count: int = Field(default=4, ge=1, le=32)
    grip_thickness_mm: _POSITIVE_FINITE | None = None
    property_class: str = Field(default="8.8", min_length=1, max_length=24)
    note: str | None = None


class FastenerScheduleItem(_Strict):
    """One deterministic fastener / joint-hardware line in the assembly `FastenerSchedule`."""

    item_id: str
    joint_id: str
    joint_kind: JointKind
    hardware_kind: FastenerHardwareKind
    instance_a: str
    snap_a: str
    part_a_id: str
    material_a_id: str | None
    instance_b: str
    snap_b: str
    part_b_id: str
    material_b_id: str | None
    metric_size: str | None = None
    thread_pitch_mm: _POSITIVE_FINITE | None = None
    recommended_bolt_length_mm: int | None = Field(default=None, ge=1)
    estimated_grip_mm: _POSITIVE_FINITE | None = None
    min_thread_engagement_mm: _POSITIVE_FINITE | None = None
    clearance_hole_mm: _POSITIVE_FINITE | None = None
    bolt_standard: str
    nut_standard: str | None = None
    washer_standard: str | None = None
    property_class: str | None = None
    bolt_quantity: int = Field(ge=0)
    nut_quantity: int = Field(ge=0)
    washer_quantity: int = Field(ge=0)
    kit_quantity: int = Field(default=0, ge=0)
    estimated_torque_nm: _POSITIVE_FINITE | None = None
    torque_note: str
    thread_engagement_note: str
    hand_calc_reference: str | None = None
    badge: Badge = Badge.ESTIMATE
    status_tags: tuple[str, ...]
    rationale: str


class FastenerSummaryRow(_Strict):
    """Consolidated procurement tally across all joints sharing the same metric size or hardware kit."""

    hardware_key: str
    description: str
    metric_size: str | None = None
    recommended_bolt_length_mm: int | None = None
    total_bolts: int = Field(ge=0)
    total_nuts: int = Field(ge=0)
    total_washers: int = Field(ge=0)
    total_kits: int = Field(ge=0)
    joint_ids: tuple[str, ...]
    badge: Badge = Badge.ESTIMATE
    status_tags: tuple[str, ...]


class FastenerSchedule(_Strict):
    """Complete assembly fastener schedule with per-joint specifications and consolidated tally."""

    project_hash: str
    joint_count: int = Field(ge=0)
    total_bolt_count: int = Field(ge=0)
    total_nut_count: int = Field(ge=0)
    total_washer_count: int = Field(ge=0)
    total_kit_count: int = Field(ge=0)
    items: tuple[FastenerScheduleItem, ...]
    summary: tuple[FastenerSummaryRow, ...]
    torque_disclaimer: str = FASTENER_TORQUE_DISCLAIMER
    labels: tuple[str, ...]
    notes: tuple[str, ...]


class ManufacturingDrawingPackage(_Strict):
    """Deterministic HW-08 output: per-part 2D orthographic drawings + ISO metric fastener schedule."""

    schema_version: str = DRAWING_PACKAGE_SCHEMA_VERSION
    project_hash: str
    planet: str
    tolerance_standard: str = "ISO 2768-1:1989"
    tolerance_class: Iso2768Class
    drawing_count: int = Field(ge=0)
    part_drawings: tuple[PartDrawing, ...]
    fastener_schedule: FastenerSchedule
    excluded_high_risk_part_ids: tuple[str, ...]
    cfrp_part_ids: tuple[str, ...]
    safety_notices: tuple[str, ...]
    labels: tuple[str, ...]
    notes: tuple[str, ...]


# --- Geometry projection ---------------------------------------------------------------------------------------------


def _axis_aligned_cylinder_projection(
    placed: Placed,
    view_normal_idx: int,
) -> tuple[Literal["rect", "circle"], float | None]:
    """Return `'circle'` when a cylinder axis is aligned with the view normal, else `'rect'`."""
    axis = placed.body.axis
    if abs(axis[view_normal_idx]) >= 1.0 - 1e-6:
        return "circle", _round_mm(placed.dims["radius"])
    return "rect", None


def _build_orthographic_view(
    resolved: Resolved,
    view: ProjectionViewKind,
    bounds_m: tuple[tuple[float, float, float], tuple[float, float, float]],
) -> OrthographicView:
    if view is ProjectionViewKind.FRONT:
        h_idx, v_idx, n_idx = 0, 2, 1
        h_axis, v_axis = "x", "z"
    elif view is ProjectionViewKind.TOP:
        h_idx, v_idx, n_idx = 0, 1, 2
        h_axis, v_axis = "x", "y"
    else:
        h_idx, v_idx, n_idx = 1, 2, 0
        h_axis, v_axis = "y", "z"

    prims: list[ProjectedPrimitive2D] = []
    for p in resolved.placed:
        lo, hi = _placed_aabb_m(p)
        u_min = _round_mm(lo[h_idx])
        u_max = _round_mm(hi[h_idx])
        v_min = _round_mm(lo[v_idx])
        v_max = _round_mm(hi[v_idx])
        cu = _round_mm(p.center[h_idx])
        cv = _round_mm(p.center[v_idx])
        prim = p.component.primitive
        if isinstance(prim, Sphere):
            proj_shape: Literal["rect", "circle"] = "circle"
            radius_mm: float | None = _round_mm(p.dims["radius"])
            kind: Literal["box", "cylinder", "sphere"] = "sphere"
        elif isinstance(prim, Cylinder):
            proj_shape, radius_mm = _axis_aligned_cylinder_projection(p, n_idx)
            kind = "cylinder"
        else:
            proj_shape = "rect"
            radius_mm = None
            kind = "box"

        prims.append(
            ProjectedPrimitive2D(
                component_id=p.component.id,
                operation=p.component.operation,
                primitive_kind=kind,
                projection_shape=proj_shape,
                u_min_mm=u_min,
                u_max_mm=u_max,
                v_min_mm=v_min,
                v_max_mm=v_max,
                center_u_mm=cu,
                center_v_mm=cv,
                radius_mm=radius_mm,
            )
        )

    b_lo, b_hi = bounds_m
    u0, u1 = _round_mm(b_lo[h_idx]), _round_mm(b_hi[h_idx])
    v0, v1 = _round_mm(b_lo[v_idx]), _round_mm(b_hi[v_idx])
    width_mm = max(_clean_zero(round(u1 - u0, 4)), 1e-4)
    height_mm = max(_clean_zero(round(v1 - v0, 4)), 1e-4)

    return OrthographicView(
        view=view,
        horizontal_axis=h_axis,
        vertical_axis=v_axis,
        u_min_mm=u0,
        u_max_mm=u1,
        v_min_mm=v0,
        v_max_mm=v1,
        width_mm=width_mm,
        height_mm=height_mm,
        primitives=tuple(prims),
    )


def _resolve_snap_callouts(part: PartDef, resolved: Resolved) -> tuple[SnapPointCallout, ...]:
    values = {k: q.value for k, q in resolved.quantities.items()}
    callouts: list[SnapPointCallout] = []
    for sp in sorted(part.snap_points, key=lambda s: s.id):
        x, y, z = sp.position.evaluate(values)
        callouts.append(
            SnapPointCallout(
                snap_id=sp.id,
                kind=sp.kind,
                x_mm=_round_mm(x),
                y_mm=_round_mm(y),
                z_mm=_round_mm(z),
                badge=sp.badge,
                source_ref=sp.source.ref,
            )
        )
    return tuple(callouts)


def _build_dimension_callouts(
    part: PartDef,
    resolved: Resolved,
    bounds: Bounds3D,
    tol_class: Iso2768Class,
) -> tuple[DimensionCallout, ...]:
    shape_badge = part.shape.badge if part.shape is not None else Badge.DEFAULT
    shape_source = part.shape.source.ref if part.shape is not None else "part bounds"
    tol_std = f"ISO 2768-{tol_class.value}"

    callouts: list[DimensionCallout] = []

    for axis_name, label, size_mm in (
        ("x", "전체 길이 (X)", bounds.size_x_mm),
        ("y", "전체 폭 (Y)", bounds.size_y_mm),
        ("z", "전체 높이 (Z)", bounds.size_z_mm),
    ):
        tol = iso2768_linear_tolerance_mm(size_mm, tol_class)
        callouts.append(
            DimensionCallout(
                dimension_id=f"envelope_{axis_name}",
                label=label,
                axis=axis_name,
                nominal_mm=size_mm,
                plus_tol_mm=tol,
                minus_tol_mm=tol,
                tolerance_standard=tol_std,
                tolerance_class=tol_class,
                badge=weakest((shape_badge, Badge.DEFAULT)),
                source_ref=f"{shape_source}; 일반공차 {tol_std} (기본값)",
                status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_VERIFY_TAG),
            )
        )

    for pdef in sorted(part.parameters, key=lambda p: p.name):
        if pdef.unit is not Unit.M:
            continue
        q = resolved.quantities[pdef.name]
        nom_mm = _round_mm(q.value)
        if nom_mm <= 0.0:
            continue
        tol = iso2768_linear_tolerance_mm(nom_mm, tol_class)
        axis_tag: Literal["x", "y", "z", "diameter", "thickness", "radial", "param"] = "param"
        if "diameter" in pdef.name:
            axis_tag = "diameter"
        elif "radius" in pdef.name:
            axis_tag = "radial"
        elif "thickness" in pdef.name:
            axis_tag = "thickness"
        callouts.append(
            DimensionCallout(
                dimension_id=f"param_{pdef.name}",
                label=f"설계 치수: {pdef.name}",
                axis=axis_tag,
                nominal_mm=nom_mm,
                plus_tol_mm=tol,
                minus_tol_mm=tol,
                tolerance_standard=tol_std,
                tolerance_class=tol_class,
                badge=weakest((q.badge, Badge.DEFAULT)),
                source_ref=f"{q.source.ref}; 일반공차 {tol_std} (기본값)",
                status_tags=(BADGE_LABEL_KO[q.badge], BADGE_VERIFY_TAG),
            )
        )

    return tuple(callouts)


def _is_cfrp_material(material: Material | None) -> bool:
    if material is None:
        return False
    text = f"{material.id} {material.name}".casefold()
    return "cfrp" in text or "carbon" in text


def _is_polymer_material(material: Material | None) -> bool:
    if material is None:
        return False
    text = f"{material.id} {material.name}".casefold()
    return any(tok in text for tok in ("pom", "delrin", "acetal", "nylon", "pla", "abs", "petg", "peek", "polymer"))


def _is_steel_or_ti_material(material: Material | None) -> bool:
    if material is None:
        return False
    text = f"{material.id} {material.name}".casefold()
    return any(tok in text for tok in ("steel", "ti-", "titanium", "stainless"))


def _classify_machining(
    part: PartDef,
    resolved: Resolved,
    material: Material | None,
    bounds: Bounds3D,
    tol_class: Iso2768Class,
) -> MachiningGuidance:
    safety_notes: list[str] = []
    tol_callout = f"일반 공차 ISO 2768-{tol_class.value} (기본값) {BADGE_VERIFY_TAG}"

    if part.role in (PartRole.THRUSTER, PartRole.TANK, PartRole.SEPARATOR):
        safety_notes.append(K04_HIGH_RISK_EXCLUSION_NOTICE)
        return MachiningGuidance(
            process=FabricationProcess.SIMULATION_ONLY_EXCLUDED,
            process_label_ko="시뮬레이션 전용 (K-04 소비자 키트 제외)",
            is_cots=part.mass_parameter is not None,
            excluded_from_s5_consumer_kit=True,
            edge_break_callout=f"해당 없음(S5 소비자 키트 제작 제외) {BADGE_VERIFY_TAG}",
            general_tolerance_callout=tol_callout,
            surface_finish_note=f"제작 제외 품목(시뮬레이션 전용 모델) {BADGE_VERIFY_TAG}",
            status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_VERIFY_TAG, "S5 키트 제외"),
            safety_notes=tuple(safety_notes),
        )

    if part.role in (PartRole.MOTOR, PartRole.BATTERY, PartRole.SPRING_DAMPER) or (
        part.mass_parameter is not None and part.role is not PartRole.WHEEL
    ):
        if part.role is PartRole.MOTOR:
            safety_notes.append(K04_ROTATING_GUARD_NOTICE)
        elif part.role is PartRole.BATTERY:
            safety_notes.append(K04_BATTERY_CLEARANCE_NOTICE)
        elif part.role is PartRole.SPRING_DAMPER:
            safety_notes.append(K04_SPRING_RETENTION_NOTICE)
        return MachiningGuidance(
            process=FabricationProcess.COTS_PURCHASED,
            process_label_ko="기성품 조달(COTS) — 외형·취부 치수 참고도",
            is_cots=True,
            excluded_from_s5_consumer_kit=False,
            edge_break_callout=f"제조사 출하 사양 준수(외관 버·돌출물 육안 확인) {BADGE_VERIFY_TAG}",
            general_tolerance_callout=f"제조사 데이터시트 치수 공차 준수 (참고 ISO 2768-{tol_class.value}) {BADGE_VERIFY_TAG}",
            surface_finish_note=f"기성품 표준 마감 {BADGE_VERIFY_TAG}",
            status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_VERIFY_TAG, "COTS 조달"),
            safety_notes=tuple(safety_notes),
        )

    if _is_cfrp_material(material):
        safety_notes.append(K04_CFRP_MACHINING_NOTICE)
        safety_notes.append(K04_EDGE_BREAK_NOTICE)
        return MachiningGuidance(
            process=FabricationProcess.COMPOSITE_PREFAB_SUPPLIER,
            process_label_ko="복합재 전문 가공 완료품 외주(사용자 절단·드릴링 금지)",
            is_cots=False,
            excluded_from_s5_consumer_kit=False,
            edge_break_callout=(
                f"모든 절단면 수지 밀봉 및 모서리 R{_EDGE_BREAK_MIN_MM:.1f} mm 이상 마감 "
                f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}"
            ),
            general_tolerance_callout=tol_callout,
            surface_finish_note=f"외주 밀봉 마감(비산 분진·보풀 0건 검사) {BADGE_VERIFY_TAG}",
            status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG, "CFRP 외주 전용"),
            safety_notes=tuple(safety_notes),
        )

    all_cylinders = all(isinstance(p.component.primitive, Cylinder) for p in resolved.placed)
    if part.role is PartRole.WHEEL or all_cylinders:
        if part.role is PartRole.WHEEL:
            safety_notes.append(K04_ROTATING_GUARD_NOTICE)
        safety_notes.append(K04_EDGE_BREAK_NOTICE)
        return MachiningGuidance(
            process=FabricationProcess.CNC_TURNING,
            process_label_ko="CNC 선반 가공 (회전체; 허브 키홈/볼트홀 2차 가공)",
            is_cots=False,
            excluded_from_s5_consumer_kit=False,
            edge_break_callout=(
                f"전 모서리 디버링 및 모따기 최소 C{_EDGE_BREAK_MIN_MM:.1f} / R{_EDGE_BREAK_MIN_MM:.1f} mm "
                f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}"
            ),
            general_tolerance_callout=tol_callout,
            surface_finish_note=f"일반 절삭 Ra 3.2 um 이하(축 끼워맞춤부 Ra 1.6 um 이하 참고) {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
            status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
            safety_notes=tuple(safety_notes),
        )

    dims_sorted = sorted((bounds.size_x_mm, bounds.size_y_mm, bounds.size_z_mm))
    is_single_box = len(resolved.placed) == 1 and isinstance(resolved.placed[0].component.primitive, Box)
    if is_single_box and dims_sorted[0] <= 12.0 and dims_sorted[2] >= 5.0 * dims_sorted[0]:
        safety_notes.append(K04_EDGE_BREAK_NOTICE)
        return MachiningGuidance(
            process=FabricationProcess.SHEET_LASER_OR_WATERJET,
            process_label_ko="판재 레이저/워터젯 절단 및 디버링",
            is_cots=False,
            excluded_from_s5_consumer_kit=False,
            edge_break_callout=(
                f"전 모서리 디버링 및 모따기 최소 C{_EDGE_BREAK_MIN_MM:.1f} / R{_EDGE_BREAK_MIN_MM:.1f} mm "
                f"(K-04 절상 방지) {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}"
            ),
            general_tolerance_callout=tol_callout,
            surface_finish_note=f"절단면 버 제거(텀블링 또는 수작업 디버링) {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
            status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
            safety_notes=tuple(safety_notes),
        )

    safety_notes.append(K04_EDGE_BREAK_NOTICE)
    return MachiningGuidance(
        process=FabricationProcess.CNC_MILLING,
        process_label_ko="3축/다축 CNC 밀링 절삭 가공 (또는 분할 조립 검토)",
        is_cots=False,
        excluded_from_s5_consumer_kit=False,
        edge_break_callout=(
            f"전 모서리 디버링 및 모따기 최소 C{_EDGE_BREAK_MIN_MM:.1f} / R{_EDGE_BREAK_MIN_MM:.1f} mm "
            f"(K-04 절상 방지) {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}"
        ),
        general_tolerance_callout=tol_callout,
        surface_finish_note=f"일반 밀링 Ra 3.2 um 이하(결합 기준면 평탄도 확인 필요) {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
        status_tags=(BADGE_LABEL_KO[Badge.DEFAULT], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
        safety_notes=tuple(safety_notes),
    )


# --- Fastener schedule heuristics ------------------------------------------------------------------------------------


def _select_metric_spec_for_joint(
    joint: Joint,
    part_a: PartDef,
    part_b: PartDef,
    bounds_a: Bounds3D,
    bounds_b: Bounds3D,
    override: JointBoltOverride | None,
) -> tuple[_MetricSpec, int, float, str]:
    """Select an ISO metric screw size, count, estimated grip [mm], and rationale."""
    if override is not None:
        spec = _METRIC_BY_NAME[override.metric_size]
        grip = (
            override.grip_thickness_mm
            if override.grip_thickness_mm is not None
            else _estimate_grip_mm(part_a, part_b, bounds_a, bounds_b, spec)
        )
        extra = f" ({override.note})" if override.note else ""
        return (
            spec,
            override.fastener_count,
            grip,
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 호출자 지정 체결 규격 {spec.designation} x {override.fastener_count}{extra}.",
        )

    if PartRole.MOTOR in (part_a.role, part_b.role) or "motor" in joint.a.snap_point or "motor" in joint.b.snap_point:
        spec = _METRIC_BY_NAME["M3"]
        grip = _estimate_grip_mm(part_a, part_b, bounds_a, bounds_b, spec)
        return (
            spec,
            4,
            grip,
            (
                f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 모터 취부 결합부({joint.a.snap_point} <-> {joint.b.snap_point}): "
                "37D 급 기어모터 표준 M3 취부 기준 4개 체결 추정(모터 전면판 나사 깊이 초과 금지 확인 필요)."
            ),
        )

    min_dim_mm = min(
        min(bounds_a.size_x_mm, bounds_a.size_y_mm, bounds_a.size_z_mm),
        min(bounds_b.size_x_mm, bounds_b.size_y_mm, bounds_b.size_z_mm),
    )
    max_span_mm = max(
        max(bounds_a.size_x_mm, bounds_a.size_y_mm, bounds_a.size_z_mm),
        max(bounds_b.size_x_mm, bounds_b.size_y_mm, bounds_b.size_z_mm),
    )
    if min_dim_mm < 4.0 and max_span_mm < 150.0:
        size = "M3"
    elif max_span_mm < 350.0:
        size = "M4"
    elif max_span_mm < 700.0:
        size = "M5"
    else:
        size = "M6"

    spec = _METRIC_BY_NAME[size]
    grip = _estimate_grip_mm(part_a, part_b, bounds_a, bounds_b, spec)
    return (
        spec,
        4,
        grip,
        (
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 결합 부품 대표 치수(최소 두께/폭 {min_dim_mm:.1f} mm, "
            f"최대 스팬 {max_span_mm:.1f} mm) 기준 {spec.designation} x 4 체결 패턴 추정."
        ),
    )


def _estimate_grip_mm(
    part_a: PartDef,
    part_b: PartDef,
    bounds_a: Bounds3D,
    bounds_b: Bounds3D,
    spec: _MetricSpec,
) -> float:
    """Estimate bolted clamp grip thickness [mm] from part thickness parameters or smallest bounds."""
    thicknesses: list[float] = []
    for part, bounds in ((part_a, bounds_a), (part_b, bounds_b)):
        t_param = next((p for p in part.parameters if p.name == "thickness" and p.unit is Unit.M), None)
        if t_param is not None:
            thicknesses.append(_round_mm(t_param.default.value))
        else:
            smallest = min(bounds.size_x_mm, bounds.size_y_mm, bounds.size_z_mm)
            thicknesses.append(min(smallest, 3.0 * spec.nominal_diameter_mm))
    grip = max(math.fsum(thicknesses), 2.0 * spec.nominal_diameter_mm)
    return _clean_zero(round(grip, 2))


def _min_thread_engagement_mm(spec: _MetricSpec, mat_a: Material | None, mat_b: Material | None) -> tuple[float, str]:
    """Minimum thread engagement [mm] considering softer mating substrate (steel/Al/polymer)."""
    mats = (mat_a, mat_b)
    if any(_is_polymer_material(m) for m in mats):
        factor = _MIN_THREAD_ENGAGEMENT_POLYMER_FACTOR
        note = (
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 폴리머(POM 등) 모재 포함: 최소 나사산 물림 "
            f"{factor:.1f}d = {factor * spec.nominal_diameter_mm:.1f} mm 이상 또는 관통 볼트+너트/열삽입 인서트 적용 권장."
        )
    elif all(_is_steel_or_ti_material(m) for m in mats if m is not None) and any(m is not None for m in mats):
        factor = _MIN_THREAD_ENGAGEMENT_STEEL_FACTOR
        note = (
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 강재/티타늄 모재 기준 최소 나사산 물림 "
            f"{factor:.1f}d = {factor * spec.nominal_diameter_mm:.1f} mm (티타늄 체결 시 고착 방지제 확인 필요)."
        )
    else:
        factor = _MIN_THREAD_ENGAGEMENT_ALUMINUM_FACTOR
        note = (
            f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 알루미늄 합금 또는 이종 모재 기준 최소 나사산 물림 "
            f"{factor:.1f}d = {factor * spec.nominal_diameter_mm:.1f} mm 이상(관통 볼트+나일론 록너트 권장)."
        )
    return _clean_zero(round(factor * spec.nominal_diameter_mm, 2)), note


def _select_standard_bolt_length_mm(spec: _MetricSpec, grip_mm: float) -> int:
    """Pick the shortest standard ISO bolt length >= grip + 2*washer + nut + 2*pitch protrusion."""
    min_len = grip_mm + 2.0 * spec.washer_thickness_mm + spec.nut_height_mm + 2.0 * spec.pitch_mm
    for length in spec.standard_lengths_mm:
        if length >= min_len:
            return length
    return int(math.ceil(min_len / 10.0) * 10)


def _estimate_tightening_torque_nm(spec: _MetricSpec) -> tuple[float, str]:
    """Estimate reference dry tightening torque T = K * F_i * d (Shigley Sec. 8-9, ISO 898-1 Class 8.8)."""
    proof_load_n = _ISO898_CLASS_8_8_PROOF_STRESS_MPA * spec.tensile_stress_area_mm2
    preload_n = _PRELOAD_PROOF_FRACTION * proof_load_n
    torque_nm = _DEFAULT_NUT_FACTOR_K * preload_n * (spec.nominal_diameter_mm / _MM_PER_M)
    torque_rounded = _clean_zero(round(torque_nm, 3))
    note = (
        f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 참고 체결 토크 약 {torque_rounded:.2f} N*m "
        f"(ISO 898-1 Class 8.8 건식 K={_DEFAULT_NUT_FACTOR_K:.2f}, 예압 0.75*Fp 기준 추정치; "
        "알루미늄·복합재·폴리머 클램프 시 압궤 방지를 위해 하향 조정 및 시제품 검증 필수)."
    )
    return torque_rounded, note


def _hand_calc_ref_for_joint(joint_id: str, report: HandCalcReport | None) -> str | None:
    if report is None:
        return None
    matches: list[HandCalcResult] = [r for r in report.results if r.joint_id == joint_id]
    if not matches:
        return None
    parts = [
        f"{r.component_kind.value}: max_util={r.max_utilization:.3f} ({r.status_label}; {HAND_CALC_LABEL})"
        for r in matches
    ]
    return " | ".join(parts)


def _build_fastener_schedule(
    design: DesignSpec,
    digest: str,
    bounds_by_instance: Mapping[str, Bounds3D],
    joint_bolt_overrides: Mapping[str, JointBoltOverride],
    hand_calc_report: HandCalcReport | None,
) -> FastenerSchedule:
    parts_by_id = {p.id: p for p in design.parts}
    materials_by_id = {m.id: m for m in design.materials}
    instances_by_id = {i.id: i for i in design.instances}

    joint_ids_present = {j.id for j in design.joints}
    unknown_overrides = sorted(set(joint_bolt_overrides.keys()) - joint_ids_present)
    if unknown_overrides:
        raise DrawingError(f"joint_bolt_overrides references unknown joint(s): {unknown_overrides}")

    items: list[FastenerScheduleItem] = []
    summary_buckets: dict[str, dict] = {}

    for joint in sorted(design.joints, key=lambda j: j.id):
        inst_a = instances_by_id[joint.a.instance]
        inst_b = instances_by_id[joint.b.instance]
        part_a = parts_by_id[inst_a.part]
        part_b = parts_by_id[inst_b.part]
        mat_a = materials_by_id[inst_a.material] if inst_a.material is not None else None
        mat_b = materials_by_id[inst_b.material] if inst_b.material is not None else None
        override = joint_bolt_overrides.get(joint.id)
        hc_ref = _hand_calc_ref_for_joint(joint.id, hand_calc_report)

        if joint.kind is JointKind.FIXED:
            spec, count, grip_mm, rationale = _select_metric_spec_for_joint(
                joint,
                part_a,
                part_b,
                bounds_by_instance[inst_a.id],
                bounds_by_instance[inst_b.id],
                override,
            )
            min_eng_mm, eng_note = _min_thread_engagement_mm(spec, mat_a, mat_b)
            bolt_len_mm = _select_standard_bolt_length_mm(spec, grip_mm)
            torque_nm, torque_note = _estimate_tightening_torque_nm(spec)
            prop_class = override.property_class if override is not None else "8.8"
            bolt_std = f"ISO 4762 (DIN 912) {spec.designation}x{bolt_len_mm} 소켓 헤드 캡 스크류"
            nut_std = f"ISO 10511 (DIN 985) {spec.designation} 나일론 록너트"
            washer_std = f"ISO 7089 (DIN 125) {spec.designation} 평와셔 (양면 각 1EA)"
            bolt_qty = count
            nut_qty = count
            washer_qty = count * 2

            item = FastenerScheduleItem(
                item_id=f"fastener:{joint.id}",
                joint_id=joint.id,
                joint_kind=joint.kind,
                hardware_kind=FastenerHardwareKind.METRIC_BOLT_SET,
                instance_a=inst_a.id,
                snap_a=joint.a.snap_point,
                part_a_id=part_a.id,
                material_a_id=mat_a.id if mat_a is not None else None,
                instance_b=inst_b.id,
                snap_b=joint.b.snap_point,
                part_b_id=part_b.id,
                material_b_id=mat_b.id if mat_b is not None else None,
                metric_size=spec.designation,
                thread_pitch_mm=spec.pitch_mm,
                recommended_bolt_length_mm=bolt_len_mm,
                estimated_grip_mm=grip_mm,
                min_thread_engagement_mm=min_eng_mm,
                clearance_hole_mm=spec.clearance_hole_mm,
                bolt_standard=bolt_std,
                nut_standard=nut_std,
                washer_standard=washer_std,
                property_class=prop_class,
                bolt_quantity=bolt_qty,
                nut_quantity=nut_qty,
                washer_quantity=washer_qty,
                kit_quantity=0,
                estimated_torque_nm=torque_nm,
                torque_note=torque_note,
                thread_engagement_note=eng_note,
                hand_calc_reference=hc_ref,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=rationale,
            )
            items.append(item)

            hkey = f"iso4762-{spec.designation.lower()}x{bolt_len_mm}"
            bucket = summary_buckets.setdefault(
                hkey,
                {
                    "description": f"{spec.designation}x{bolt_len_mm} 체결 세트 (ISO 4762 볼트 + ISO 10511 록너트 + ISO 7089 와셔 x2)",
                    "metric_size": spec.designation,
                    "length": bolt_len_mm,
                    "bolts": 0,
                    "nuts": 0,
                    "washers": 0,
                    "kits": 0,
                    "joints": [],
                },
            )
            bucket["bolts"] += bolt_qty
            bucket["nuts"] += nut_qty
            bucket["washers"] += washer_qty
            bucket["joints"].append(joint.id)

        elif joint.kind is JointKind.HINGE:
            is_motor_shaft = PartRole.MOTOR in (part_a.role, part_b.role)
            if is_motor_shaft:
                spec = _METRIC_BY_NAME["M3"]
                torque_nm, torque_note = _estimate_tightening_torque_nm(spec)
                bolt_std = "매립형(flush) 클램프 허브 커플러 (Ø6 mm D-샤프트용, M3 클램프 볼트 포함, K-04 돌출 세트스크류 금지)"
                eng_note = (
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 허브 클램프 M3 나사산 최소 물림 "
                    f"{1.5 * spec.nominal_diameter_mm:.1f} mm 이상 및 중강도 나사 풀림방지제(Loctite 243 급) 확인 필요."
                )
                rationale = (
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 모터-회전체 회전 결합부(hinge): "
                    "K-04 회전축 감김 방지 기준에 따라 돌출 세트스크류 대신 매립형 클램프 허브 키트 1세트 추정."
                )
                hkey = "hinge-motor-flush-hub-kit"
                desc = "모터 출력축용 매립형(flush) 클램프 허브 커플러 키트 (K-04 감김 방지)"
                bolt_qty = 2
                washer_qty = 2
                metric_size = spec.designation
                pitch = spec.pitch_mm
                min_eng = _clean_zero(round(1.5 * spec.nominal_diameter_mm, 2))
            else:
                spec = _METRIC_BY_NAME["M4"]
                torque_nm, torque_note = _estimate_tightening_torque_nm(spec)
                bolt_std = "숄더 볼트/피벗 축 + 플랜지 볼베어링(2EA) + 심 와셔 + M4 록너트 피벗 키트"
                eng_note = (
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 피벗 축 끝단 나일론 록너트 2피치 이상 돌출 확인 "
                    "(베어링 내륜 과압착 방지 스페이서 필수)."
                )
                rationale = (
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 수동 회전 결합부(hinge): "
                    "축·베어링·스페이서·록너트 1세트 추정(축 직경·베어링 규격은 하중 검토 후 확정 필요)."
                )
                hkey = "hinge-pivot-bearing-kit"
                desc = "회전 결합부 피벗 하드웨어 키트(축·베어링·스페이서·록너트)"
                bolt_qty = 1
                washer_qty = 2
                metric_size = spec.designation
                pitch = spec.pitch_mm
                min_eng = _clean_zero(round(1.5 * spec.nominal_diameter_mm, 2))

            item = FastenerScheduleItem(
                item_id=f"fastener:{joint.id}",
                joint_id=joint.id,
                joint_kind=joint.kind,
                hardware_kind=FastenerHardwareKind.PIVOT_SHAFT_KIT,
                instance_a=inst_a.id,
                snap_a=joint.a.snap_point,
                part_a_id=part_a.id,
                material_a_id=mat_a.id if mat_a is not None else None,
                instance_b=inst_b.id,
                snap_b=joint.b.snap_point,
                part_b_id=part_b.id,
                material_b_id=mat_b.id if mat_b is not None else None,
                metric_size=metric_size,
                thread_pitch_mm=pitch,
                recommended_bolt_length_mm=None,
                estimated_grip_mm=None,
                min_thread_engagement_mm=min_eng,
                clearance_hole_mm=spec.clearance_hole_mm,
                bolt_standard=bolt_std,
                nut_standard=f"ISO 10511 {metric_size} 록너트" if not is_motor_shaft else None,
                washer_standard=f"ISO 7089 {metric_size} 심/평와셔",
                property_class="8.8",
                bolt_quantity=bolt_qty,
                nut_quantity=0 if is_motor_shaft else 1,
                washer_quantity=washer_qty,
                kit_quantity=1,
                estimated_torque_nm=torque_nm,
                torque_note=torque_note,
                thread_engagement_note=eng_note,
                hand_calc_reference=hc_ref,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=rationale,
            )
            items.append(item)

            bucket = summary_buckets.setdefault(
                hkey,
                {
                    "description": desc,
                    "metric_size": metric_size,
                    "length": None,
                    "bolts": 0,
                    "nuts": 0,
                    "washers": 0,
                    "kits": 0,
                    "joints": [],
                },
            )
            bucket["bolts"] += item.bolt_quantity
            bucket["nuts"] += item.nut_quantity
            bucket["washers"] += item.washer_quantity
            bucket["kits"] += 1
            bucket["joints"].append(joint.id)

        else:  # JointKind.SLIDER
            spec = _METRIC_BY_NAME["M3"]
            torque_nm, torque_note = _estimate_tightening_torque_nm(spec)
            eng_note = (
                f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 가이드 레일 고정 M3 나사 최소 물림 "
                f"{1.5 * spec.nominal_diameter_mm:.1f} mm 이상 및 엔드 스토퍼 간섭 확인 필요."
            )
            item = FastenerScheduleItem(
                item_id=f"fastener:{joint.id}",
                joint_id=joint.id,
                joint_kind=joint.kind,
                hardware_kind=FastenerHardwareKind.LINEAR_GUIDE_KIT,
                instance_a=inst_a.id,
                snap_a=joint.a.snap_point,
                part_a_id=part_a.id,
                material_a_id=mat_a.id if mat_a is not None else None,
                instance_b=inst_b.id,
                snap_b=joint.b.snap_point,
                part_b_id=part_b.id,
                material_b_id=mat_b.id if mat_b is not None else None,
                metric_size=spec.designation,
                thread_pitch_mm=spec.pitch_mm,
                recommended_bolt_length_mm=12,
                estimated_grip_mm=None,
                min_thread_engagement_mm=_clean_zero(round(1.5 * spec.nominal_diameter_mm, 2)),
                clearance_hole_mm=spec.clearance_hole_mm,
                bolt_standard="리니어 가이드/부싱 + 엔드 스토퍼 + ISO 4762 M3x12 고정 볼트 키트",
                nut_standard="ISO 10511 M3 록너트",
                washer_standard="ISO 7089 M3 평와셔",
                property_class="8.8",
                bolt_quantity=4,
                nut_quantity=4,
                washer_quantity=8,
                kit_quantity=1,
                estimated_torque_nm=torque_nm,
                torque_note=torque_note,
                thread_engagement_note=eng_note,
                hand_calc_reference=hc_ref,
                badge=Badge.ESTIMATE,
                status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
                rationale=(
                    f"{BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG} 직선 결합부(slider): "
                    "가이드 레일·스토퍼·M3 체결 볼트 1세트 추정(행정 거리·협착 간극 K-04 검토 필요)."
                ),
            )
            items.append(item)

            hkey = "slider-linear-guide-kit"
            bucket = summary_buckets.setdefault(
                hkey,
                {
                    "description": "직선 결합부 리니어 가이드 및 M3 체결 키트",
                    "metric_size": "M3",
                    "length": 12,
                    "bolts": 0,
                    "nuts": 0,
                    "washers": 0,
                    "kits": 0,
                    "joints": [],
                },
            )
            bucket["bolts"] += item.bolt_quantity
            bucket["nuts"] += item.nut_quantity
            bucket["washers"] += item.washer_quantity
            bucket["kits"] += 1
            bucket["joints"].append(joint.id)

    summary_rows = tuple(
        FastenerSummaryRow(
            hardware_key=hkey,
            description=b["description"],
            metric_size=b["metric_size"],
            recommended_bolt_length_mm=b["length"],
            total_bolts=b["bolts"],
            total_nuts=b["nuts"],
            total_washers=b["washers"],
            total_kits=b["kits"],
            joint_ids=tuple(sorted(b["joints"])),
            badge=Badge.ESTIMATE,
            status_tags=(BADGE_LABEL_KO[Badge.ESTIMATE], BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG),
        )
        for hkey, b in sorted(summary_buckets.items())
    )

    labels = [
        DRAWING_DISCLAIMER_LABEL,
        f"체결 목록 {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
    ]
    if hand_calc_report is not None:
        labels.append(HAND_CALC_LABEL)

    notes = [FASTENER_TORQUE_DISCLAIMER]
    if any(j.kind in (JointKind.HINGE, JointKind.SLIDER) for j in design.joints):
        notes.append(K04_ROTATING_GUARD_NOTICE)

    return FastenerSchedule(
        project_hash=digest,
        joint_count=len(design.joints),
        total_bolt_count=sum(i.bolt_quantity for i in items),
        total_nut_count=sum(i.nut_quantity for i in items),
        total_washer_count=sum(i.washer_quantity for i in items),
        total_kit_count=sum(i.kit_quantity for i in items),
        items=tuple(items),
        summary=summary_rows,
        labels=tuple(labels),
        notes=tuple(notes),
    )


# --- Public API ------------------------------------------------------------------------------------------------------


def generate_drawing_package(
    project: Project,
    *,
    tolerance_class: Iso2768Class = Iso2768Class.M,
    joint_bolt_overrides: Iterable[JointBoltOverride] = (),
    hand_calc_report: HandCalcReport | None = None,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> ManufacturingDrawingPackage:
    """Generate a deterministic HW-08 manufacturing drawing package and fastener schedule for `project`.

    - Refuses incomplete projects (`ProjectIncomplete`).
    - Canonicalizes `project` ordering (`canonical_order`) so outputs are byte-identical under permutations.
    - Produces one `PartDrawing` per unique BOM part line (matching `extract_kit_bom` grouping).
    - Embeds K-04 safety/certification notices and `UNVERIFIED_KIT_LABEL` throughout.
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design = ordered.design

    bom = extract_kit_bom(
        ordered,
        include_fastener_estimates=False,
        include_sensor_inference=False,
        cache=cache,
        library_dir=library_dir,
    )

    parts_by_id = {p.id: p for p in design.parts}
    materials_by_id = {m.id: m for m in design.materials}
    instances_by_id = {i.id: i for i in design.instances}

    lib_hashes = library_hashes(library_dir) if library_dir is not None else library_hashes(LIBRARY_DIR)
    part_diff_ids = {d.id for d in catalog_differences(ordered, lib_hashes) if d.kind == "part"}

    overrides_map: dict[str, JointBoltOverride] = {}
    for ov in joint_bolt_overrides:
        if ov.joint_id in overrides_map:
            raise DrawingError(f"duplicate joint_bolt_override for joint {ov.joint_id!r}")
        overrides_map[ov.joint_id] = ov

    part_drawings: list[PartDrawing] = []
    bounds_by_instance: dict[str, Bounds3D] = {}
    excluded_parts: set[str] = set()
    cfrp_parts: set[str] = set()
    has_battery = False
    has_spring = False
    has_rotating = False

    for idx, line in enumerate(bom.parts, start=1):
        first_inst = instances_by_id[line.instance_ids[0]]
        part = parts_by_id[line.part_id]
        mat = materials_by_id[line.material_id] if line.material_id is not None else None
        param_overrides: Mapping[str, Quantity] = {p.name: p for p in first_inst.parameters}

        try:
            resolved = resolve_shape(part, param_overrides, check_disjoint=True)
        except ShapeError as exc:
            try:
                resolved = resolve_shape(part, param_overrides, check_disjoint=False)
            except ShapeError:
                raise DrawingError(f"cannot resolve shape for part {part.id!r}: {exc}") from exc

        bounds_m = _bounding_box_m(resolved.placed)
        b_lo, b_hi = bounds_m
        bounds = Bounds3D(
            min_x_mm=_round_mm(b_lo[0]),
            max_x_mm=_round_mm(b_hi[0]),
            min_y_mm=_round_mm(b_lo[1]),
            max_y_mm=_round_mm(b_hi[1]),
            min_z_mm=_round_mm(b_lo[2]),
            max_z_mm=_round_mm(b_hi[2]),
            size_x_mm=max(_clean_zero(round(_round_mm(b_hi[0]) - _round_mm(b_lo[0]), 4)), 1e-4),
            size_y_mm=max(_clean_zero(round(_round_mm(b_hi[1]) - _round_mm(b_lo[1]), 4)), 1e-4),
            size_z_mm=max(_clean_zero(round(_round_mm(b_hi[2]) - _round_mm(b_lo[2]), 4)), 1e-4),
        )
        for iid in line.instance_ids:
            bounds_by_instance[iid] = bounds

        views = (
            _build_orthographic_view(resolved, ProjectionViewKind.FRONT, bounds_m),
            _build_orthographic_view(resolved, ProjectionViewKind.TOP, bounds_m),
            _build_orthographic_view(resolved, ProjectionViewKind.RIGHT, bounds_m),
        )
        dimensions = _build_dimension_callouts(part, resolved, bounds, tolerance_class)
        snap_callouts = _resolve_snap_callouts(part, resolved)
        machining = _classify_machining(part, resolved, mat, bounds, tolerance_class)

        if machining.excluded_from_s5_consumer_kit:
            excluded_parts.add(part.id)
        if _is_cfrp_material(mat):
            cfrp_parts.add(part.id)
        if part.role is PartRole.BATTERY:
            has_battery = True
        if part.role is PartRole.SPRING_DAMPER:
            has_spring = True
        if part.role in (PartRole.MOTOR, PartRole.WHEEL):
            has_rotating = True

        in_lib = ("part", part.id) in lib_hashes
        differs = part.id in part_diff_ids

        all_badges = list(line.input_badges)
        if part.shape is not None:
            all_badges.append(part.shape.badge)
        all_badges.append(Badge.DEFAULT)
        ordered_badges = _order_badges(all_badges)
        weak = weakest(ordered_badges)

        tags = list(line.status_tags)
        if differs and CATALOG_MISMATCH_LABEL not in tags:
            tags.append(CATALOG_MISMATCH_LABEL)
        if BADGE_VERIFY_TAG not in tags:
            tags.append(BADGE_VERIFY_TAG)

        title_notices: list[str] = [
            DRAWING_DISCLAIMER_LABEL,
            K04_AGE_SCOPE_NOTICE,
            machining.edge_break_callout,
            machining.general_tolerance_callout,
        ]
        for sn in machining.safety_notes:
            if sn not in title_notices:
                title_notices.append(sn)

        drawing_no = f"DWG-{idx:03d}-{part.id}"
        part_drawings.append(
            PartDrawing(
                drawing_number=drawing_no,
                bom_line_id=line.line_id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                quantity=line.quantity,
                instance_ids=line.instance_ids,
                material_id=line.material_id,
                material_name=line.material_name,
                unit_dry_mass_kg=line.unit_dry_mass_kg,
                part_definition_hash=definition_hash(part),
                in_shipped_library=in_lib,
                catalog_differs=differs,
                bounds=bounds,
                views=views,
                dimensions=dimensions,
                snap_points=snap_callouts,
                machining=machining,
                tolerance_class=tolerance_class,
                input_badges=ordered_badges,
                weakest_badge=weak,
                status_tags=tuple(dict.fromkeys(tags)),
                title_block_notices=tuple(title_notices),
            )
        )

    fastener_schedule = _build_fastener_schedule(
        design=design,
        digest=digest,
        bounds_by_instance=bounds_by_instance,
        joint_bolt_overrides=overrides_map,
        hand_calc_report=hand_calc_report,
    )

    safety_notices: list[str] = [
        DRAWING_DISCLAIMER_LABEL,
        K04_AGE_SCOPE_NOTICE,
        K04_EDGE_BREAK_NOTICE,
    ]
    if excluded_parts:
        safety_notices.append(K04_HIGH_RISK_EXCLUSION_NOTICE)
    if cfrp_parts:
        safety_notices.append(K04_CFRP_MACHINING_NOTICE)
    if has_rotating or any(j.kind in (JointKind.HINGE, JointKind.SLIDER) for j in design.joints):
        safety_notices.append(K04_ROTATING_GUARD_NOTICE)
    if has_spring:
        safety_notices.append(K04_SPRING_RETENTION_NOTICE)
    if has_battery:
        safety_notices.append(K04_BATTERY_CLEARANCE_NOTICE)

    labels: list[str] = [
        DRAWING_DISCLAIMER_LABEL,
        f"일반공차 ISO 2768-{tolerance_class.value} (기본값) {BADGE_VERIFY_TAG}",
        f"체결 목록 {BADGE_ESTIMATE_TAG} {BADGE_VERIFY_TAG}",
    ]
    if hand_calc_report is not None:
        labels.append(HAND_CALC_LABEL)
    if excluded_parts:
        labels.append(f"S5 소비자 키트 제외 부품 {len(excluded_parts)}종 포함 {BADGE_VERIFY_TAG}")

    notes: list[str] = [
        TOLERANCE_DISCLAIMER,
        FASTENER_TORQUE_DISCLAIMER,
    ]

    return ManufacturingDrawingPackage(
        project_hash=digest,
        planet=ordered.world.planet,
        tolerance_class=tolerance_class,
        drawing_count=len(part_drawings),
        part_drawings=tuple(part_drawings),
        fastener_schedule=fastener_schedule,
        excluded_high_risk_part_ids=tuple(sorted(excluded_parts)),
        cfrp_part_ids=tuple(sorted(cfrp_parts)),
        safety_notices=tuple(safety_notices),
        labels=tuple(labels),
        notes=tuple(notes),
    )


# --- Serializers & Deterministic 2D Orthographic SVG Renderer --------------------------------------------------------


def drawing_package_to_json(package: ManufacturingDrawingPackage) -> str:
    """Serialize `ManufacturingDrawingPackage` to canonical deterministic JSON (UTF-8, sorted keys)."""
    payload = package.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False) + "\n"


def fastener_schedule_to_csv(schedule: FastenerSchedule) -> str:
    """Serialize `FastenerSchedule.items` to deterministic UTF-8 CSV."""
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "item_id",
            "joint_id",
            "joint_kind",
            "hardware_kind",
            "instance_a",
            "part_a_id",
            "instance_b",
            "part_b_id",
            "metric_size",
            "thread_pitch_mm",
            "recommended_bolt_length_mm",
            "estimated_grip_mm",
            "min_thread_engagement_mm",
            "clearance_hole_mm",
            "property_class",
            "bolt_quantity",
            "nut_quantity",
            "washer_quantity",
            "kit_quantity",
            "estimated_torque_nm",
            "bolt_standard",
            "nut_standard",
            "washer_standard",
            "hand_calc_reference",
            "status_tags",
            "torque_note",
            "thread_engagement_note",
        ]
    )
    for item in schedule.items:
        writer.writerow(
            [
                item.item_id,
                item.joint_id,
                item.joint_kind.value,
                item.hardware_kind.value,
                item.instance_a,
                item.part_a_id,
                item.instance_b,
                item.part_b_id,
                item.metric_size or "",
                "" if item.thread_pitch_mm is None else f"{item.thread_pitch_mm:.2f}",
                "" if item.recommended_bolt_length_mm is None else str(item.recommended_bolt_length_mm),
                "" if item.estimated_grip_mm is None else f"{item.estimated_grip_mm:.2f}",
                "" if item.min_thread_engagement_mm is None else f"{item.min_thread_engagement_mm:.2f}",
                "" if item.clearance_hole_mm is None else f"{item.clearance_hole_mm:.2f}",
                item.property_class or "",
                item.bolt_quantity,
                item.nut_quantity,
                item.washer_quantity,
                item.kit_quantity,
                "" if item.estimated_torque_nm is None else f"{item.estimated_torque_nm:.3f}",
                item.bolt_standard,
                item.nut_standard or "",
                item.washer_standard or "",
                item.hand_calc_reference or "",
                " | ".join(item.status_tags),
                item.torque_note,
                item.thread_engagement_note,
            ]
        )
    return buf.getvalue()


def render_part_drawing_svg(drawing: PartDrawing) -> str:
    """Render a deterministic A3-aspect 2D orthographic engineering drawing SVG (1200x840 px) for one `PartDrawing`."""
    canvas_w = 1200
    canvas_h = 840

    view_by_kind = {v.view: v for v in drawing.views}
    front = view_by_kind[ProjectionViewKind.FRONT]
    top = view_by_kind[ProjectionViewKind.TOP]
    right = view_by_kind[ProjectionViewKind.RIGHT]

    pane_w = 340.0
    pane_h = 260.0
    margin_inner = 42.0
    usable_w = pane_w - 2.0 * margin_inner
    usable_h = pane_h - 2.0 * margin_inner

    scale = min(
        usable_w / max(front.width_mm, 1e-4),
        usable_h / max(front.height_mm, 1e-4),
        usable_w / max(top.width_mm, 1e-4),
        usable_h / max(top.height_mm, 1e-4),
        usable_w / max(right.width_mm, 1e-4),
        usable_h / max(right.height_mm, 1e-4),
    )

    panes: tuple[tuple[str, OrthographicView, float, float], ...] = (
        ("TOP (X-Y)", top, 30.0, 56.0),
        ("FRONT (X-Z)", front, 30.0, 350.0),
        ("RIGHT (Y-Z)", right, 400.0, 350.0),
    )

    lines: list[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{canvas_w}" height="{canvas_h}" '
        f'viewBox="0 0 {canvas_w} {canvas_h}" data-drawing-number="{_xml_escape(drawing.drawing_number)}" '
        f'data-part-id="{_xml_escape(drawing.part_id)}">',
        "  <style>",
        "    .sheet-bg { fill: #ffffff; }",
        "    .border { fill: none; stroke: #111827; stroke-width: 2; }",
        "    .pane { fill: #fafafa; stroke: #9ca3af; stroke-width: 1; }",
        "    .part-add { fill: #e5e7eb; stroke: #111827; stroke-width: 1.5; }",
        "    .part-sub { fill: #ffffff; stroke: #374151; stroke-width: 1.1; stroke-dasharray: 5,3; }",
        "    .dim-line { fill: none; stroke: #1d4ed8; stroke-width: 1; }",
        "    .center-line { fill: none; stroke: #6b7280; stroke-width: 0.75; stroke-dasharray: 8,3,2,3; }",
        "    .snap-mark { fill: #dc2626; stroke: none; }",
        "    .banner-bg { fill: #fef3c7; stroke: #d97706; stroke-width: 1.2; }",
        "    .title-bg { fill: #f9fafb; stroke: #111827; stroke-width: 1.4; }",
        "    .txt-title { font-family: monospace; font-size: 14px; font-weight: bold; fill: #111827; }",
        "    .txt-label { font-family: monospace; font-size: 11px; fill: #111827; }",
        "    .txt-dim { font-family: monospace; font-size: 10px; fill: #1d4ed8; }",
        "    .txt-warn { font-family: monospace; font-size: 11px; font-weight: bold; fill: #92400e; }",
        "    .txt-small { font-family: monospace; font-size: 9.5px; fill: #374151; }",
        "  </style>",
        f'  <rect class="sheet-bg" x="0" y="0" width="{canvas_w}" height="{canvas_h}"/>',
        f'  <rect class="border" x="14" y="14" width="{canvas_w - 28}" height="{canvas_h - 28}"/>',
        f'  <rect class="banner-bg" x="26" y="22" width="{canvas_w - 52}" height="24"/>',
        f'  <text class="txt-warn" x="36" y="38">{_xml_escape(DRAWING_DISCLAIMER_LABEL)} | '
        f'{_xml_escape(drawing.drawing_number)} | {_xml_escape(drawing.part_name)} '
        f'(ISO 2768-{drawing.tolerance_class.value}, mm)</text>',
    ]

    for title, view, px0, py0 in panes:
        cx_pane = px0 + pane_w * 0.5
        cy_pane = py0 + pane_h * 0.5
        u_mid = 0.5 * (view.u_min_mm + view.u_max_mm)
        v_mid = 0.5 * (view.v_min_mm + view.v_max_mm)

        def map_u(u_mm: float, _cx: float = cx_pane, _um: float = u_mid) -> float:
            return _cx + (u_mm - _um) * scale

        def map_v(v_mm: float, _cy: float = cy_pane, _vm: float = v_mid) -> float:
            return _cy - (v_mm - _vm) * scale

        lines.append(f'  <g id="view-{view.view.value}">')
        lines.append(f'    <rect class="pane" x="{px0:.2f}" y="{py0:.2f}" width="{pane_w:.2f}" height="{pane_h:.2f}"/>')
        lines.append(f'    <text class="txt-label" x="{px0 + 8:.2f}" y="{py0 + 16:.2f}">{_xml_escape(title)}</text>')

        ox, oy = map_u(0.0), map_v(0.0)
        if px0 <= ox <= px0 + pane_w:
            lines.append(
                f'    <line class="center-line" x1="{ox:.2f}" y1="{py0 + 22:.2f}" '
                f'x2="{ox:.2f}" y2="{py0 + pane_h - 22:.2f}"/>'
            )
        if py0 <= oy <= py0 + pane_h:
            lines.append(
                f'    <line class="center-line" x1="{px0 + 16:.2f}" y1="{oy:.2f}" '
                f'x2="{px0 + pane_w - 16:.2f}" y2="{oy:.2f}"/>'
            )

        ordered_prims = sorted(
            view.primitives,
            key=lambda p: (0 if p.operation == "add" else 1, p.component_id),
        )
        for prim in ordered_prims:
            css = "part-add" if prim.operation == "add" else "part-sub"
            if prim.projection_shape == "circle" and prim.radius_mm is not None:
                c_u = map_u(prim.center_u_mm)
                c_v = map_v(prim.center_v_mm)
                r_px = max(prim.radius_mm * scale, 1.0)
                lines.append(
                    f'    <circle class="{css}" cx="{c_u:.2f}" cy="{c_v:.2f}" r="{r_px:.2f}" '
                    f'data-component="{_xml_escape(prim.component_id)}"/>'
                )
            else:
                x1 = map_u(prim.u_min_mm)
                x2 = map_u(prim.u_max_mm)
                y1 = map_v(prim.v_max_mm)
                y2 = map_v(prim.v_min_mm)
                rw = max(x2 - x1, 1.0)
                rh = max(y2 - y1, 1.0)
                lines.append(
                    f'    <rect class="{css}" x="{x1:.2f}" y="{y1:.2f}" width="{rw:.2f}" height="{rh:.2f}" '
                    f'data-component="{_xml_escape(prim.component_id)}"/>'
                )

        for sp in drawing.snap_points:
            su = sp.x_mm if view.horizontal_axis == "x" else sp.y_mm
            sv = sp.y_mm if view.vertical_axis == "y" else sp.z_mm
            lines.append(
                f'    <circle class="snap-mark" cx="{map_u(su):.2f}" cy="{map_v(sv):.2f}" r="2.2" '
                f'data-snap="{_xml_escape(sp.snap_id)}"/>'
            )

        bx1, bx2 = map_u(view.u_min_mm), map_u(view.u_max_mm)
        by_top, by_bot = map_v(view.v_max_mm), map_v(view.v_min_mm)
        dim_y = min(by_bot + 16.0, py0 + pane_h - 14.0)
        tol_w = iso2768_linear_tolerance_mm(view.width_mm, drawing.tolerance_class)
        tol_h = iso2768_linear_tolerance_mm(view.height_mm, drawing.tolerance_class)
        lines.append(f'    <line class="dim-line" x1="{bx1:.2f}" y1="{dim_y:.2f}" x2="{bx2:.2f}" y2="{dim_y:.2f}"/>')
        lines.append(
            f'    <text class="txt-dim" x="{0.5 * (bx1 + bx2):.2f}" y="{dim_y + 11.0:.2f}" text-anchor="middle">'
            f'{view.horizontal_axis.upper()}={view.width_mm:.2f} ±{tol_w:.2f} mm</text>'
        )
        dim_x = min(bx2 + 12.0, px0 + pane_w - 68.0)
        lines.append(f'    <line class="dim-line" x1="{dim_x:.2f}" y1="{by_top:.2f}" x2="{dim_x:.2f}" y2="{by_bot:.2f}"/>')
        lines.append(
            f'    <text class="txt-dim" x="{dim_x + 4.0:.2f}" y="{0.5 * (by_top + by_bot):.2f}">'
            f'{view.vertical_axis.upper()}={view.height_mm:.2f} ±{tol_h:.2f}</text>'
        )
        lines.append("  </g>")

    panel_x = 766.0
    panel_w = 408.0
    lines.append('  <g id="spec-panel">')
    lines.append(f'    <rect class="title-bg" x="{panel_x:.1f}" y="56.0" width="{panel_w:.1f}" height="554.0"/>')
    lines.append(f'    <text class="txt-title" x="{panel_x + 12:.1f}" y="78.0">DIMENSIONS &amp; TOLERANCES (mm)</text>')

    y_cur = 98.0
    for dim in drawing.dimensions[:12]:
        row_txt = f"{dim.dimension_id}: {dim.nominal_mm:.2f} ±{dim.plus_tol_mm:.2f} ({dim.tolerance_standard})"
        lines.append(f'    <text class="txt-small" x="{panel_x + 12:.1f}" y="{y_cur:.1f}">{_xml_escape(row_txt)}</text>')
        y_cur += 16.0

    y_cur += 10.0
    lines.append(f'    <text class="txt-title" x="{panel_x + 12:.1f}" y="{y_cur:.1f}">MACHINING &amp; EDGE BREAK</text>')
    y_cur += 18.0
    for line_txt in (
        f"Process: {drawing.machining.process.value}",
        f"Label: {drawing.machining.process_label_ko}",
        f"Tolerance: {drawing.machining.general_tolerance_callout}",
        f"Edge: {drawing.machining.edge_break_callout}",
        f"Surface: {drawing.machining.surface_finish_note}",
    ):
        lines.append(f'    <text class="txt-small" x="{panel_x + 12:.1f}" y="{y_cur:.1f}">{_xml_escape(line_txt[:56])}</text>')
        y_cur += 16.0

    y_cur += 10.0
    lines.append(f'    <text class="txt-title" x="{panel_x + 12:.1f}" y="{y_cur:.1f}">K-04 SAFETY &amp; HONESTY NOTICES</text>')
    y_cur += 18.0
    for notice in drawing.title_block_notices[:6]:
        lines.append(f'    <text class="txt-small" x="{panel_x + 12:.1f}" y="{y_cur:.1f}">{_xml_escape(notice[:56])}</text>')
        y_cur += 16.0
    lines.append("  </g>")

    lines.append('  <g id="projection-meta">')
    lines.append('    <rect class="title-bg" x="400.0" y="56.0" width="340.0" height="260.0"/>')
    lines.append('    <text class="txt-title" x="412.0" y="78.0">PART SUMMARY &amp; SNAP DATUMS</text>')
    mat_label = f"{drawing.material_name} ({drawing.material_id})" if drawing.material_id else "Declared mass / N/A"
    meta_lines = [
        f"Drawing No.: {drawing.drawing_number}",
        f"Part ID: {drawing.part_id}",
        f"Qty: {drawing.quantity} EA ({', '.join(drawing.instance_ids[:4])})",
        f"Material: {mat_label}",
        f"Unit Dry Mass: {drawing.unit_dry_mass_kg:.6f} kg",
        f"Envelope (mm): {drawing.bounds.size_x_mm:.2f} x {drawing.bounds.size_y_mm:.2f} x {drawing.bounds.size_z_mm:.2f}",
        f"Scale: {scale:.3f} px/mm (3rd-angle, +Z up)",
        f"Snap Points ({len(drawing.snap_points)}):",
    ]
    ym = 98.0
    for ml in meta_lines:
        lines.append(f'    <text class="txt-small" x="412.0" y="{ym:.1f}">{_xml_escape(ml[:50])}</text>')
        ym += 16.0
    for sp in drawing.snap_points[:5]:
        sp_txt = f"  {sp.snap_id} [{sp.kind}]: ({sp.x_mm:.1f}, {sp.y_mm:.1f}, {sp.z_mm:.1f})"
        lines.append(f'    <text class="txt-small" x="412.0" y="{ym:.1f}">{_xml_escape(sp_txt[:50])}</text>')
        ym += 15.0
    lines.append("  </g>")

    lines.append('  <g id="title-block">')
    lines.append(f'    <rect class="title-bg" x="30.0" y="630.0" width="{canvas_w - 60}" height="184.0"/>')
    lines.append(f'    <text class="txt-title" x="44.0" y="654.0">KINETRA HW-08 MANUFACTURING DRAWING — {_xml_escape(drawing.drawing_number)}</text>')
    lines.append(f'    <text class="txt-warn" x="44.0" y="676.0">{_xml_escape(DRAWING_DISCLAIMER_LABEL)}</text>')
    lines.append(f'    <text class="txt-small" x="44.0" y="698.0">{_xml_escape(K04_AGE_SCOPE_NOTICE)}</text>')
    lines.append(f'    <text class="txt-small" x="44.0" y="718.0">{_xml_escape(K04_EDGE_BREAK_NOTICE)}</text>')
    lines.append(
        f'    <text class="txt-small" x="44.0" y="742.0">Part Hash: {_xml_escape(drawing.part_definition_hash)} | '
        f'Weakest Badge: {_xml_escape(drawing.weakest_badge.value)} | '
        f'Tags: {_xml_escape(" / ".join(drawing.status_tags))}</text>'
    )
    lines.append(
        f'    <text class="txt-small" x="44.0" y="766.0">Tolerance: ISO 2768-{drawing.tolerance_class.value} (default, verify functional fits) | '
        f'Units: mm | Projection: Third-Angle Orthographic</text>'
    )
    lines.append(
        f'    <text class="txt-small" x="44.0" y="790.0">Excluded from S5 consumer kit: '
        f'{"YES (SIMULATION ONLY)" if drawing.machining.excluded_from_s5_consumer_kit else "NO"} | '
        f'COTS: {"YES" if drawing.machining.is_cots else "NO"}</text>'
    )
    lines.append("  </g>")
    lines.append("</svg>\n")

    svg = "\n".join(lines)
    ET.fromstring(svg)
    return svg


def render_drawing_package_svgs(package: ManufacturingDrawingPackage) -> dict[str, str]:
    """Render deterministic SVG strings for every `PartDrawing`, keyed by `drawing_number`."""
    return {d.drawing_number: render_part_drawing_svg(d) for d in package.part_drawings}
