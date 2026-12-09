"""HW-04a (#356): Mass gap report tests (`-k mass_gap`).

Verifies:
1. Declared & estimate verdict mass ratio matches exact hand calculation on a project containing
   cited-material parts, declared-mass payload parts, and estimate-mass parts (HW-04a DoD #1, #3).
2. Unmodeled hardware (fasteners, brackets, wiring/electronics) mass estimation is emitted with
   explicit `Badge.ESTIMATE` (`추정`), `[추정]` / `[확인 필요]` tags, V5 `Source`, and never
   double-counts declared/estimated mass already inside `Project` (HW-04a DoD #2, studio-plan §15.4).
3. CAD B-Rep solid comparison (via OCCT `build_part_solid_mm` + `integrate_solid_properties`) agrees
   with analytic `PartDef` mass/CoM/inertia on clean canonical starter projects (`four-wheel-car`,
   `rocket-car`, `floating-boat`).
4. Caller-supplied `ReferenceMassSpec` (real catalog or exported CAD solid mass/CoM/inertia) computes
   exact per-part & assembly absolute/relative deltas, world CoM shift, and inertia delta, and triggers
   `verdict_rerun_required=True` with `rerun_reasons` whenever thresholds are exceeded.
5. Combat safety line & visual-only exclusion: `game_only` combat parts (launcher, projectile, armor plate)
   and `visual_only` GLB meshes are strictly excluded from hardware mass-gap totals, CAD comparison, and
   unmodeled hardware estimation, and recorded in `excluded_combat_parts` / `excluded_visual_parts`.
6. Determinism & error handling: permuted project inputs produce byte-for-byte identical JSON; incomplete
   projects raise `ProjectIncomplete`; invalid references/thresholds raise `MassGapError` / `ValidationError`.
"""

from __future__ import annotations

import json
import math

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BADGE_LABEL_KO,
    Actuator,
    ActuatorKind,
    AxisExpr,
    Badge,
    Box,
    DesignSpec,
    Instance,
    Joint,
    JointKind,
    ParamDef,
    ParamValue,
    PartDef,
    Pose,
    Position,
    Project,
    ProjectIncomplete,
    Quantity,
    Quaternion,
    Shape,
    ShapeComponent,
    SnapPoint,
    SnapRef,
    Source,
    Unit,
    World,
    WorldPosition,
    load_material_catalog,
)
from kinetra_core.starters import STARTER_IDS, load_starter_project
from kinetra_engine.export.bom import (
    COMBAT_EXPORT_BLOCKED_REASON_KO,
    VISUAL_MESH_NOT_FABRICABLE_LABEL,
    ExportPolicyKind,
)
from kinetra_engine.export.mass_gap import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    CLOSED_LOOP_NO_DOUBLE_COUNT_RULE,
    InertiaDiag,
    MassBasisKind,
    MassGapError,
    MassGapThresholds,
    ReferenceMassSpec,
    ReferenceSourceKind,
    UnmodeledHardwareCategory,
    UnmodeledHardwareConfig,
    Vec3,
    compute_mass_gap_report,
    mass_gap_to_json,
)
from kinetra_engine.parts import assembly_mass, library_parts


def _cited_source(ref: str = "HW-04a test datasheet", locator: str = "Table 1") -> Source:
    return Source(ref=ref, locator=locator, url="https://example.com/hw04a-datasheet")


def _declared_source(ref: str = "HW-04a test user declaration") -> Source:
    return Source(ref=ref, declared_by="hw04a-test")


def _estimate_source(ref: str = "HW-04a test estimate") -> Source:
    return Source(ref=ref)


def _pose(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> Pose:
    return Pose(
        position=WorldPosition(x=x, y=y, z=z),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DECLARED,
        source=_declared_source("HW-04a test pose"),
    )


def _source_for_badge(badge: Badge, label: str) -> Source:
    if badge is Badge.CITE:
        return _cited_source(label)
    if badge is Badge.DECLARED:
        return _declared_source(label)
    return _estimate_source(label)


def _box_part(
    part_id: str,
    name: str,
    *,
    sx: float = 0.1,
    sy: float = 0.1,
    sz: float = 0.1,
    mass_kg: float | None = None,
    mass_badge: Badge = Badge.DECLARED,
    shape_badge: Badge = Badge.CITE,
) -> PartDef:
    src = _source_for_badge(shape_badge, f"{part_id} shape")
    shape = Shape(
        badge=shape_badge,
        source=src,
        components=(
            ShapeComponent(
                id="body",
                primitive=Box(
                    kind="box",
                    size_x=AxisExpr(offset=sx),
                    size_y=AxisExpr(offset=sy),
                    size_z=AxisExpr(offset=sz),
                ),
                operation="add",
                position=Position(
                    x=AxisExpr(offset=0.0),
                    y=AxisExpr(offset=0.0),
                    z=AxisExpr(offset=0.0),
                ),
                orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            ),
        ),
    )
    snap_a = SnapPoint(
        id="mount",
        kind="surface",
        accepts=("surface",),
        position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0)),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DEFAULT,
        source=Source(ref="HW-04a test snap frame"),
    )
    snap_b = SnapPoint(
        id="mount-2",
        kind="surface",
        accepts=("surface",),
        position=Position(x=AxisExpr(offset=sx * 0.5), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0)),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DEFAULT,
        source=Source(ref="HW-04a test secondary snap frame"),
    )
    if mass_kg is None:
        return PartDef(id=part_id, name=name, snap_points=(snap_a, snap_b), shape=shape)

    msrc = _source_for_badge(mass_badge, f"{part_id} weight spec")
    m_param = ParamDef(
        name="mass",
        unit=Unit.KG,
        default=Quantity(value=mass_kg, unit=Unit.KG, badge=mass_badge, source=msrc),
        min=Quantity(value=0.01, unit=Unit.KG, badge=Badge.DEFAULT, source=Source(ref="HW-04a test min")),
        max=Quantity(value=500.0, unit=Unit.KG, badge=Badge.DEFAULT, source=Source(ref="HW-04a test max")),
    )
    return PartDef(
        id=part_id,
        name=name,
        parameters=(m_param,),
        mass_parameter="mass",
        snap_points=(snap_a, snap_b),
        shape=shape,
    )


def _reversed_project(project: Project) -> Project:
    data = project.model_dump(mode="json")
    design = data["design"]
    for key in ("materials", "parts", "instances", "joints", "actuators"):
        design[key] = list(reversed(design[key]))
    for part in design["parts"]:
        part["parameters"] = list(reversed(part["parameters"]))
        part["specs"] = list(reversed(part["specs"]))
    design["schedule"]["entries"] = list(reversed(design["schedule"]["entries"]))
    return Project.model_validate(data)


# --- 1. Hand-calculated declared & estimate mass ratios (HW-04a DoD #1, #3) ------------------------------


def test_mass_gap_declared_and_estimate_ratio_matches_hand_calculation():
    """DoD: On a project with declared-mass and estimate-mass parts, ratios match exact hand calculation."""
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material  # cited density = 2700 kg/m^3

    # Part 1: cited Al 6061-T6 block, 0.1 x 0.1 x 0.1 m = 0.001 m^3 -> mass = 2700 * 0.001 = 2.7 kg (cite)
    frame_part = _box_part("al-block", "Al 6061 Block", sx=0.1, sy=0.1, sz=0.1, shape_badge=Badge.CITE)
    # Part 2: declared-mass payload = 1.8 kg (declared)
    payload_part = _box_part(
        "user-payload",
        "Declared Payload",
        sx=0.1,
        sy=0.1,
        sz=0.1,
        mass_kg=1.8,
        mass_badge=Badge.DECLARED,
        shape_badge=Badge.DECLARED,
    )
    # Part 3: estimate-mass bracket = 0.5 kg (estimate)
    est_part = _box_part(
        "est-housing",
        "Estimated Housing",
        sx=0.1,
        sy=0.05,
        sz=0.05,
        mass_kg=0.5,
        mass_badge=Badge.ESTIMATE,
        shape_badge=Badge.ESTIMATE,
    )

    # Hand calculation:
    #   cited    = 2.7 kg
    #   declared = 1.8 kg
    #   estimate = 0.5 kg
    #   total    = 5.0 kg
    #   declared_ratio             = 1.8 / 5.0 = 0.36
    #   estimate_ratio             = 0.5 / 5.0 = 0.10
    #   declared_or_estimate_ratio = 2.3 / 5.0 = 0.46
    design = DesignSpec(
        materials=(al,),
        parts=(frame_part, payload_part, est_part),
        instances=(
            Instance(id="frame-1", part="al-block", material="al6061-t6", pose=_pose(0.0, 0.0, 0.0)),
            Instance(id="payload-1", part="user-payload", material=None, pose=_pose(0.2, 0.0, 0.0)),
            Instance(id="housing-1", part="est-housing", material=None, pose=_pose(-0.2, 0.0, 0.0)),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    report = compute_mass_gap_report(project, use_cad_kernel=False, include_unmodeled_hardware=False)
    pb = report.provenance_breakdown

    assert pb.total_verdict_mass_kg == pytest.approx(5.0, abs=1e-12)
    assert pb.cited_mass_kg == pytest.approx(2.7, abs=1e-12)
    assert pb.declared_mass_kg == pytest.approx(1.8, abs=1e-12)
    assert pb.estimate_mass_kg == pytest.approx(0.5, abs=1e-12)
    assert pb.declared_or_estimate_mass_kg == pytest.approx(2.3, abs=1e-12)
    assert pb.declared_mass_ratio == pytest.approx(1.8 / 5.0, abs=1e-12)
    assert pb.estimate_mass_ratio == pytest.approx(0.5 / 5.0, abs=1e-12)
    assert pb.declared_or_estimate_mass_ratio == pytest.approx(2.3 / 5.0, abs=1e-12)
    assert pb.declared_instance_ids == ("payload-1",)
    assert pb.estimate_instance_ids == ("housing-1",)
    assert pb.no_double_count_rule == CLOSED_LOOP_NO_DOUBLE_COUNT_RULE
    # Default weak-evidence warning threshold is 25%; 46% > 25% -> warning active.
    assert report.weak_evidence_warning is True


def test_mass_gap_library_payload_instance_override_ratio_matches_hand_calc():
    """Library `payload` part with instance-level `Badge.DECLARED` override matches exact hand ratio."""
    lib = {p.id: p for p in library_parts()}
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material

    motor = lib["motor-37d-12v-50-1"]  # cited mass_parameter = 0.205 kg
    payload = lib["payload"]  # mass_parameter overridden to 0.795 kg with Badge.DECLARED

    design = DesignSpec(
        materials=(al,),
        parts=(motor, payload),
        instances=(
            Instance(id="motor-1", part="motor-37d-12v-50-1", material=None, pose=_pose(0.0, 0.0, 0.0)),
            Instance(
                id="payload-1",
                part="payload",
                material=None,
                parameters=(
                    ParamValue(
                        name="mass",
                        value=0.795,
                        unit=Unit.KG,
                        badge=Badge.DECLARED,
                        source=_declared_source("User-declared instrument mass 795 g"),
                    ),
                ),
                pose=_pose(0.15, 0.0, 0.0),
            ),
        ),
    )
    project = Project(design=design, world=World(planet="mars"))

    report = compute_mass_gap_report(project, use_cad_kernel=False)
    pb = report.provenance_breakdown
    # Total = 0.205 + 0.795 = 1.000 kg -> declared ratio = 0.795 exactly
    assert pb.total_verdict_mass_kg == pytest.approx(1.0, abs=1e-12)
    assert pb.cited_mass_kg == pytest.approx(0.205, abs=1e-12)
    assert pb.declared_mass_kg == pytest.approx(0.795, abs=1e-12)
    assert pb.declared_mass_ratio == pytest.approx(0.795, abs=1e-12)
    assert pb.declared_or_estimate_mass_ratio == pytest.approx(0.795, abs=1e-12)

    by_id = {e.instance_id: e for e in report.parts}
    assert by_id["motor-1"].mass_basis is MassBasisKind.DECLARED_MASS_PARAMETER
    assert by_id["motor-1"].primary_mass_badge is Badge.CITE
    assert by_id["motor-1"].primary_mass_badge_label_ko == BADGE_LABEL_KO[Badge.CITE]
    assert by_id["payload-1"].primary_mass_badge is Badge.DECLARED
    assert by_id["payload-1"].primary_mass_badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED]


# --- 2. Unmodeled hardware mass estimation (`추정` badge, no double counting) -----------------------------


def test_mass_gap_unmodeled_hardware_has_estimate_badge_and_exact_hand_sum():
    """DoD: Fasteners, brackets, and wiring mass estimates carry `추정` badge and match exact formula."""
    lib = {p.id: p for p in library_parts()}
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material

    frame = _box_part("frame", "Frame", sx=0.2, sy=0.1, sz=0.05, shape_badge=Badge.CITE)
    motor = lib["motor-37d-12v-50-1"]
    battery = lib["battery-pack-4s"]
    wheel = lib["wheel"]

    design = DesignSpec(
        materials=(al,),
        parts=(frame, motor, battery, wheel),
        instances=(
            Instance(id="frame-1", part="frame", material="al6061-t6", pose=_pose(0.0, 0.0, 0.0)),
            Instance(id="batt-1", part="battery-pack-4s", material=None, pose=_pose(0.0, 0.0, 0.05)),
            Instance(id="motor-1", part="motor-37d-12v-50-1", material=None, pose=_pose(0.3, 0.0, 0.05)),
            Instance(id="wheel-1", part="wheel", material="al6061-t6", pose=_pose(0.3, 0.1, 0.05)),
        ),
        joints=(
            Joint(
                id="j-batt",
                kind=JointKind.FIXED,
                a=SnapRef(instance="frame-1", snap_point="mount"),
                b=SnapRef(instance="batt-1", snap_point="bottom"),
            ),
            Joint(
                id="j-motor",
                kind=JointKind.FIXED,
                a=SnapRef(instance="frame-1", snap_point="mount-2"),
                b=SnapRef(instance="motor-1", snap_point="mount"),
            ),
            Joint(
                id="j-wheel",
                kind=JointKind.HINGE,
                a=SnapRef(instance="motor-1", snap_point="shaft"),
                b=SnapRef(instance="wheel-1", snap_point="hub"),
            ),
        ),
        actuators=(
            Actuator(
                id="drive-1",
                kind=ActuatorKind.MOTOR,
                instance="motor-1",
                joint="j-wheel",
                supply="batt-1",
            ),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    cfg = UnmodeledHardwareConfig(
        fixed_joint_fastener_mass_kg=0.010,
        hinge_joint_hardware_mass_kg=0.025,
        slider_joint_hardware_mass_kg=0.030,
        bracket_mass_per_joint_kg=0.020,
        actuator_mount_bracket_mass_kg=0.040,
        wire_mass_per_meter_kg=0.050,
        wire_routing_factor=1.5,
        wire_service_loop_m=0.10,
        connector_and_fuse_mass_per_actuator_kg=0.015,
        unmodeled_electronics_per_motor_kg=0.035,
    )
    report = compute_mass_gap_report(project, use_cad_kernel=False, unmodeled_config=cfg)
    um = report.unmodeled_hardware

    # Hand calculation:
    # - Fasteners: 2 fixed * 0.010 + 1 hinge * 0.025 = 0.045 kg
    # - Brackets:  3 joints * 0.020 + 1 actuator * 0.040 = 0.100 kg
    # - Wiring:    straight dist(motor-1 at (0.3,0,0.05), batt-1 at (0,0,0.05)) = 0.3 m
    #              routed = 0.3 * 1.5 + 0.10 = 0.55 m
    #              cable  = 0.55 * 0.050 = 0.0275 kg
    #              conn   = 1 * 0.015 = 0.015 kg
    #              driver = 1 * 0.035 = 0.035 kg
    #              total wiring = 0.0775 kg
    # - Total unmodeled = 0.045 + 0.100 + 0.0775 = 0.2225 kg
    assert um.fasteners_mass_kg == pytest.approx(0.045, abs=1e-12)
    assert um.brackets_mass_kg == pytest.approx(0.100, abs=1e-12)
    assert um.wiring_mass_kg == pytest.approx(0.0775, abs=1e-12)
    assert um.total_estimated_mass_kg == pytest.approx(0.2225, abs=1e-12)

    assert um.badge is Badge.ESTIMATE
    assert um.badge_label_ko == "추정"
    assert BADGE_ESTIMATE_TAG in um.status_tags
    assert BADGE_VERIFY_TAG in um.status_tags
    assert {item.category for item in um.items} == {
        UnmodeledHardwareCategory.FASTENERS,
        UnmodeledHardwareCategory.BRACKETS,
        UnmodeledHardwareCategory.WIRING,
    }
    for item in um.items:
        assert item.badge is Badge.ESTIMATE
        assert item.badge_label_ko == "추정"
        assert item.source.ref
        assert BADGE_ESTIMATE_TAG in item.status_tags

    # Closed-loop net increment equals ONLY unmodeled hardware mass (no double counting of modeled parts).
    assert report.assembly.net_closed_loop_mass_delta_kg == pytest.approx(0.2225, abs=1e-12)
    assert report.assembly.projected_closed_loop_mass_kg == pytest.approx(
        report.assembly.reference_total_mass_kg + 0.2225, abs=1e-12
    )


# --- 3. Canonical starter projects with live OCCT CAD solid comparison ------------------------------------


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_mass_gap_starter_projects_cad_solid_matches_conceptual_model(starter_id: str):
    """OCCT B-Rep CAD solid integration agrees closely with conceptual `assembly_mass` on all 3 starters."""
    project = load_starter_project(starter_id)
    am = assembly_mass(project.design)

    report = compute_mass_gap_report(project, use_cad_kernel=True, include_unmodeled_hardware=True)

    assert report.exportable_instance_count == len(project.design.instances)
    assert report.excluded_combat_instance_count == 0
    assert report.excluded_visual_instance_count == 0
    assert report.assembly.conceptual_dry_mass_kg == pytest.approx(am.total.value, rel=1e-12)
    # Disjoint primitive starters have exact CAD volume == analytic volume.
    assert report.assembly.reference_dry_mass_kg == pytest.approx(am.total.value, rel=1e-4)
    assert report.assembly.relative_mass_delta < 1e-4
    assert report.assembly.com_shift_world_m < 1e-5
    for entry in report.parts:
        assert entry.reference_source_kind is ReferenceSourceKind.CAD_SOLID
        assert entry.relative_mass_delta < 1e-4
        assert entry.com_shift_local_m < 1e-5
        assert entry.max_relative_inertia_delta < 1e-4
        assert entry.exceeds_any_threshold is False

    # Provenance conservation: per-badge masses sum exactly to total verdict mass.
    pb = report.provenance_breakdown
    bucket_sum = math.fsum((pb.cited_mass_kg, pb.default_mass_kg, pb.declared_mass_kg, pb.estimate_mass_kg, pb.sim_mass_kg))
    assert bucket_sum == pytest.approx(pb.total_verdict_mass_kg, abs=1e-12)


# --- 4. CAD/catalog reference discrepancy & threshold exceedance -> verdict_rerun_required ----------------


def test_mass_gap_reference_discrepancy_triggers_verdict_rerun_and_exact_com_shift():
    """Caller-supplied catalog/CAD reference with mass, CoM, and inertia deltas triggers rerun flags."""
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material

    # Two identical blocks at x = 0.0 and x = 1.0, each conceptual mass = 2.7 kg -> conceptual world CoM x = 0.5 m.
    block = _box_part("block", "Al Block", sx=0.1, sy=0.1, sz=0.1, shape_badge=Badge.CITE)
    design = DesignSpec(
        materials=(al,),
        parts=(block,),
        instances=(
            Instance(id="b1", part="block", material="al6061-t6", pose=_pose(0.0, 0.0, 0.0)),
            Instance(id="b2", part="block", material="al6061-t6", pose=_pose(1.0, 0.0, 0.0)),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    # Reference: b2 is heavier (3.3 kg vs 2.7 kg, +22.2%) and its local CoM shifted by +0.02 m along +X.
    # Assembly reference mass = 2.7 + 3.3 = 6.0 kg (delta = +0.6 kg, rel = 0.6/5.4 = 1/9 ~ 11.11%).
    # Conceptual CoM x = (2.7*0.0 + 2.7*1.0) / 5.4 = 0.50 m.
    # Reference  CoM x = (2.7*0.0 + 3.3*1.02) / 6.0 = 3.366 / 6.0 = 0.561 m -> shift = 0.061 m = 61 mm.
    ref_b2 = ReferenceMassSpec(
        instance_id="b2",
        reference_kind=ReferenceSourceKind.CALLER_CAD_SOLID,
        mass_kg=3.3,
        center_of_mass_m=Vec3(x=0.02, y=0.0, z=0.0),
        inertia_diag_kg_m2=InertiaDiag(ixx=0.008, iyy=0.008, izz=0.008),
        badge=Badge.CITE,
        source=_cited_source("Exported STEP solid mass properties", locator="STEP GProp table"),
    )
    report = compute_mass_gap_report(
        project,
        reference_masses=(ref_b2,),
        use_cad_kernel=False,
        include_unmodeled_hardware=False,
    )

    assert report.assembly.conceptual_total_mass_kg == pytest.approx(5.4, abs=1e-12)
    assert report.assembly.reference_total_mass_kg == pytest.approx(6.0, abs=1e-12)
    assert report.assembly.delta_mass_kg == pytest.approx(0.6, abs=1e-12)
    assert report.assembly.relative_mass_delta == pytest.approx(0.6 / 5.4, abs=1e-12)
    assert report.assembly.conceptual_com_world_m.x == pytest.approx(0.5, abs=1e-12)
    assert report.assembly.reference_com_world_m.x == pytest.approx(0.561, abs=1e-12)
    assert report.assembly.com_shift_world_m == pytest.approx(0.061, abs=1e-12)
    assert report.assembly.com_shift_world_mm == pytest.approx(61.0, abs=1e-9)

    by_id = {e.instance_id: e for e in report.parts}
    assert by_id["b1"].exceeds_any_threshold is False
    assert by_id["b2"].exceeds_mass_threshold is True
    assert by_id["b2"].exceeds_com_threshold is True
    assert by_id["b2"].exceeds_inertia_threshold is True
    assert by_id["b2"].exceeds_any_threshold is True
    assert by_id["b2"].reference_source_kind is ReferenceSourceKind.CALLER_CAD_SOLID
    assert by_id["b2"].reference_badge is Badge.CITE
    assert report.flagged_part_ids == ("b2",)
    assert report.verdict_rerun_required is True
    assert any("조립체 상대 질량 격차" in r for r in report.rerun_reasons)
    assert any("조립체 질량중심 이동" in r for r in report.rerun_reasons)
    assert any("b2" in r for r in report.rerun_reasons)


def test_mass_gap_within_thresholds_does_not_require_rerun():
    """Small deltas within configured thresholds keep `verdict_rerun_required=False`."""
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material
    block = _box_part("block", "Al Block", sx=0.1, sy=0.1, sz=0.1, shape_badge=Badge.CITE)
    design = DesignSpec(
        materials=(al,),
        parts=(block,),
        instances=(Instance(id="b1", part="block", material="al6061-t6", pose=_pose()),),
    )
    project = Project(design=design, world=World(planet="earth"))

    # 1% mass delta, 1 mm CoM shift -> well below default 5% and 5 mm thresholds
    ref_small = ReferenceMassSpec(
        part_id="block",
        mass_kg=2.7 * 1.01,
        center_of_mass_m=Vec3(x=0.001, y=0.0, z=0.0),
        badge=Badge.CITE,
        source=_cited_source("Catalog revision"),
    )
    report = compute_mass_gap_report(
        project,
        reference_masses=(ref_small,),
        use_cad_kernel=False,
        include_unmodeled_hardware=False,
    )
    assert report.verdict_rerun_required is False
    assert report.rerun_reasons == ()
    assert report.flagged_part_ids == ()


# --- 5. Combat safety line & visual-only exclusion (no bypass) --------------------------------------------


def test_mass_gap_strictly_excludes_combat_and_visual_only_parts():
    """Combat parts (`game_only`) and visual-only parts are excluded from hardware mass totals and CAD diff."""
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material

    chassis = _box_part("platform-chassis", "Platform Chassis", sx=0.2, sy=0.1, sz=0.05, shape_badge=Badge.CITE)
    # Combat launcher (detected via combat token/name even without PolicyPartDef subclass)
    launcher = _box_part(
        "kinetic-launcher",
        "Kinetic Launcher",
        sx=0.1,
        sy=0.05,
        sz=0.05,
        mass_kg=1.5,
        mass_badge=Badge.DECLARED,
        shape_badge=Badge.DECLARED,
    )
    # Visual-only imported GLB mesh (no shape recipe, GLB source ref)
    visual_shell = PartDef(
        id="cosmetic-body",
        name="Imported GLB Shell",
        parameters=(
            ParamDef(
                name="scale",
                unit=Unit.ONE,
                default=Quantity(
                    value=1.0,
                    unit=Unit.ONE,
                    badge=Badge.DECLARED,
                    source=_declared_source("imported decorative_shell.glb visual_only mesh"),
                ),
                min=Quantity(value=0.5, unit=Unit.ONE, badge=Badge.DEFAULT, source=Source(ref="visual scale min")),
                max=Quantity(value=2.0, unit=Unit.ONE, badge=Badge.DEFAULT, source=Source(ref="visual scale max")),
            ),
        ),
        shape=None,
    )

    design = DesignSpec(
        materials=(al,),
        parts=(chassis, launcher, visual_shell),
        instances=(
            Instance(id="chassis-1", part="platform-chassis", material="al6061-t6", pose=_pose(0.0, 0.0, 0.0)),
            Instance(id="launcher-1", part="kinetic-launcher", material=None, pose=_pose(0.1, 0.0, 0.1)),
            Instance(id="visual-1", part="cosmetic-body", material=None, pose=_pose(0.0, 0.0, 0.05)),
        ),
        joints=(
            Joint(
                id="j-combat",
                kind=JointKind.FIXED,
                a=SnapRef(instance="chassis-1", snap_point="mount"),
                b=SnapRef(instance="launcher-1", snap_point="mount"),
            ),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    report = compute_mass_gap_report(project, use_cad_kernel=True, include_unmodeled_hardware=True)

    assert report.exportable_instance_count == 1
    assert [e.instance_id for e in report.parts] == ["chassis-1"]
    assert report.excluded_combat_instance_count == 1
    assert report.excluded_visual_instance_count == 1

    assert len(report.excluded_combat_parts) == 1
    combat_notice = report.excluded_combat_parts[0]
    assert combat_notice.part_id == "kinetic-launcher"
    assert combat_notice.export_policy is ExportPolicyKind.GAME_ONLY
    assert combat_notice.excluded_mass_kg == pytest.approx(1.5, abs=1e-12)
    assert combat_notice.reason == COMBAT_EXPORT_BLOCKED_REASON_KO

    assert len(report.excluded_visual_parts) == 1
    vis_notice = report.excluded_visual_parts[0]
    assert vis_notice.part_id == "cosmetic-body"
    assert vis_notice.export_policy is ExportPolicyKind.VISUAL_ONLY
    assert vis_notice.reason == VISUAL_MESH_NOT_FABRICABLE_LABEL

    # Joint attaching the combat part MUST NOT generate unmodeled hardware fasteners/brackets!
    assert report.unmodeled_hardware.total_estimated_mass_kg == 0.0
    assert report.assembly.conceptual_dry_mass_kg == pytest.approx(2.7, abs=1e-12)


# --- 6. Determinism, JSON serialization & validation errors -----------------------------------------------


def test_mass_gap_determinism_under_input_permutation():
    """Permuting project parts/materials/instances/joints yields byte-for-byte identical JSON."""
    project = load_starter_project("four-wheel-car")
    permuted = _reversed_project(project)

    r1 = compute_mass_gap_report(project, use_cad_kernel=True)
    r2 = compute_mass_gap_report(permuted, use_cad_kernel=True)

    assert r1.project_hash == r2.project_hash
    j1 = mass_gap_to_json(r1)
    j2 = mass_gap_to_json(r2)
    assert j1 == j2
    parsed = json.loads(j1)
    assert parsed["schema_version"] == "1.0.0"
    assert parsed["project_hash"] == r1.project_hash


def test_mass_gap_rejects_incomplete_project_and_invalid_inputs():
    """Incomplete project raises `ProjectIncomplete`; invalid references/thresholds raise cleanly."""
    # Incomplete project: instance references unknown part id
    incomplete = Project(
        design=DesignSpec(
            instances=(Instance(id="ghost-1", part="missing-part", pose=_pose()),),
        ),
        world=World(planet="earth"),
    )
    with pytest.raises(ProjectIncomplete):
        compute_mass_gap_report(incomplete)

    # Unknown reference target raises MassGapError
    project = load_starter_project("floating-boat")
    bad_ref = ReferenceMassSpec(
        instance_id="does-not-exist",
        mass_kg=10.0,
        badge=Badge.CITE,
        source=_cited_source("Invalid target"),
    )
    with pytest.raises(MassGapError, match="unknown instance_id"):
        compute_mass_gap_report(project, reference_masses=(bad_ref,), use_cad_kernel=False)

    # ReferenceMassSpec requires at least part_id or instance_id
    with pytest.raises(ValidationError):
        ReferenceMassSpec(mass_kg=1.0, badge=Badge.DECLARED, source=_declared_source("Missing target"))

    # MassGapThresholds rejects Badge.SIM
    with pytest.raises(ValidationError):
        MassGapThresholds(badge=Badge.SIM)
