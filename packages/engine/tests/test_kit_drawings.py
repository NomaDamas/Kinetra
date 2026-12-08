"""HW-08: deterministic manufacturing drawing package and ISO metric fastener schedule tests.

Verifies:
1. Per-part 2D orthographic projections (front X-Z, top X-Y, right Y-Z), exact bounding extents,
   ISO 2768-1 linear tolerances, resolved snap-point callouts, and fabrication process guidance across
   all shipped example projects (`Project.empty.json`, `Project.four-wheel-car.json`,
   `Project.drive-car.json`, `Project.rocket-car-skeleton.json`, `Project.structural-skeleton.json`).
2. Deterministic byte-identical JSON, CSV, and well-formed SVG outputs under permuted project ordering.
3. K-04 safety & certification notices: `UNVERIFIED_KIT_LABEL`, 14+ age framing, C0.5/R0.5 edge-break
   callout, CFRP user-machining prohibition, rotating-part flush coupler & guard notices, spring
   retention + eye protection, battery clearance, and explicit S5 consumer kit exclusion for
   thrusters, tanks, and separators.
4. `FastenerSchedule`: metric bolt/nut/washer sizing, standard ISO bolt length, substrate-dependent
   minimum thread engagement (steel vs aluminum vs polymer), tightening torque estimates tagged
   `[추정]`/`[확인 필요]`, caller `JointBoltOverride`, and optional HW-03b `HandCalcReport` linking.
5. Error handling: incomplete project refusal (`ProjectIncomplete`), unknown/duplicate joint overrides,
   and invalid ISO 2768 inputs.
"""

from __future__ import annotations

import csv
import io
import json
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    Project,
    ProjectIncomplete,
    Quantity,
    Source,
    Unit,
    load_material_catalog,
)
from kinetra_engine.kit.bom import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    UNVERIFIED_KIT_LABEL,
    extract_kit_bom,
)
from kinetra_engine.kit.drawings import (
    DRAWING_DISCLAIMER_LABEL,
    DRAWING_PACKAGE_SCHEMA_VERSION,
    FASTENER_TORQUE_DISCLAIMER,
    K04_AGE_SCOPE_NOTICE,
    K04_BATTERY_CLEARANCE_NOTICE,
    K04_CFRP_MACHINING_NOTICE,
    K04_EDGE_BREAK_NOTICE,
    K04_HIGH_RISK_EXCLUSION_NOTICE,
    K04_ROTATING_GUARD_NOTICE,
    K04_SPRING_RETENTION_NOTICE,
    TOLERANCE_DISCLAIMER,
    DrawingError,
    FabricationProcess,
    FastenerHardwareKind,
    Iso2768Class,
    JointBoltOverride,
    ProjectionViewKind,
    drawing_package_to_json,
    fastener_schedule_to_csv,
    generate_drawing_package,
    iso2768_linear_tolerance_mm,
    render_drawing_package_svgs,
    render_part_drawing_svg,
)
from kinetra_engine.parts.library import library_parts
from kinetra_engine.statics.hand_calc import (
    HAND_CALC_LABEL,
    BoltGeometry,
    JointCheckSpec,
    evaluate_load_case_table,
)
from kinetra_engine.statics.load_cases import extract_load_cases

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


def load_example(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


def load_library_part(part_id: str):
    return {p.id: p for p in library_parts()}[part_id]


def reversed_project(project: Project) -> Project:
    data = project.model_dump(mode="json")
    d = data["design"]
    for key in ("materials", "parts", "instances", "joints", "actuators"):
        d[key] = list(reversed(d[key]))
    for part in d["parts"]:
        part["parameters"] = list(reversed(part["parameters"]))
    d["schedule"]["entries"] = list(reversed(d["schedule"]["entries"]))
    return Project.model_validate(data)


@pytest.fixture(
    scope="module",
    params=[
        "Project.four-wheel-car.json",
        "Project.drive-car.json",
        "Project.rocket-car-skeleton.json",
        "Project.structural-skeleton.json",
    ],
)
def example_pkg(request):
    project = load_example(request.param)
    return project, generate_drawing_package(project)


# --- ISO 2768-1 tolerance table --------------------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("nominal_mm", "tol_class", "expected_mm"),
    [
        (2.0, Iso2768Class.F, 0.05),
        (2.0, Iso2768Class.M, 0.1),
        (2.0, Iso2768Class.C, 0.2),
        (5.0, Iso2768Class.M, 0.1),
        (25.0, Iso2768Class.M, 0.2),
        (80.0, Iso2768Class.F, 0.15),
        (80.0, Iso2768Class.M, 0.3),
        (250.0, Iso2768Class.M, 0.5),
        (600.0, Iso2768Class.M, 0.8),
        (1500.0, Iso2768Class.C, 3.0),
        (3000.0, Iso2768Class.M, 2.0),
    ],
)
def test_iso2768_linear_tolerance_brackets(nominal_mm: float, tol_class: Iso2768Class, expected_mm: float):
    assert iso2768_linear_tolerance_mm(nominal_mm, tol_class) == pytest.approx(expected_mm)


def test_iso2768_rejects_non_positive_or_non_finite():
    with pytest.raises(DrawingError):
        iso2768_linear_tolerance_mm(0.0)
    with pytest.raises(DrawingError):
        iso2768_linear_tolerance_mm(-10.0)
    with pytest.raises(DrawingError):
        iso2768_linear_tolerance_mm(float("nan"))


# --- Per-part orthographic drawings & bounds -------------------------------------------------------------------------


def test_drawings_match_bom_lines_and_have_three_orthographic_views(example_pkg):
    project, pkg = example_pkg
    bom = extract_kit_bom(project, include_fastener_estimates=False, include_sensor_inference=False)

    assert pkg.schema_version == DRAWING_PACKAGE_SCHEMA_VERSION
    assert pkg.drawing_count == len(bom.parts)
    assert [d.bom_line_id for d in pkg.part_drawings] == [p.line_id for p in bom.parts]
    assert sum(d.quantity for d in pkg.part_drawings) == len(project.design.instances)

    for dwg in pkg.part_drawings:
        view_kinds = {v.view for v in dwg.views}
        assert view_kinds == {ProjectionViewKind.FRONT, ProjectionViewKind.TOP, ProjectionViewKind.RIGHT}
        front = next(v for v in dwg.views if v.view is ProjectionViewKind.FRONT)
        top = next(v for v in dwg.views if v.view is ProjectionViewKind.TOP)
        right = next(v for v in dwg.views if v.view is ProjectionViewKind.RIGHT)

        # Third-angle orthographic consistency across shared axes
        assert front.width_mm == pytest.approx(dwg.bounds.size_x_mm, rel=1e-6)
        assert front.height_mm == pytest.approx(dwg.bounds.size_z_mm, rel=1e-6)
        assert top.width_mm == pytest.approx(dwg.bounds.size_x_mm, rel=1e-6)
        assert top.height_mm == pytest.approx(dwg.bounds.size_y_mm, rel=1e-6)
        assert right.width_mm == pytest.approx(dwg.bounds.size_y_mm, rel=1e-6)
        assert right.height_mm == pytest.approx(dwg.bounds.size_z_mm, rel=1e-6)

        # Envelope dimensions always present with matching ISO 2768 tolerances
        dim_ids = {c.dimension_id for c in dwg.dimensions}
        assert {"envelope_x", "envelope_y", "envelope_z"} <= dim_ids
        for c in dwg.dimensions:
            assert c.plus_tol_mm == c.minus_tol_mm
            assert c.plus_tol_mm == pytest.approx(iso2768_linear_tolerance_mm(c.nominal_mm, pkg.tolerance_class))
            assert BADGE_VERIFY_TAG in c.status_tags


def test_cylinder_and_void_projection_shapes_in_drive_car():
    project = load_example("Project.drive-car.json")
    pkg = generate_drawing_package(project)

    # Wheel cylinder axis is local Y -> circle in FRONT (X-Z), rect in TOP (X-Y) and RIGHT (Y-Z)
    wheel_dwg = next(d for d in pkg.part_drawings if d.part_id == "wheel")
    front = next(v for v in wheel_dwg.views if v.view is ProjectionViewKind.FRONT)
    top = next(v for v in wheel_dwg.views if v.view is ProjectionViewKind.TOP)
    assert any(p.projection_shape == "circle" and p.radius_mm is not None for p in front.primitives)
    assert all(p.projection_shape == "rect" for p in top.primitives)
    assert wheel_dwg.machining.process is FabricationProcess.CNC_TURNING

    # Tank has a subtracted inner void component visible in orthographic primitives
    tank_dwg = next(d for d in pkg.part_drawings if d.part_id == "tank")
    front_tank = next(v for v in tank_dwg.views if v.view is ProjectionViewKind.FRONT)
    assert any(p.operation == "subtract" for p in front_tank.primitives)
    assert tank_dwg.machining.process is FabricationProcess.SIMULATION_ONLY_EXCLUDED
    assert tank_dwg.machining.excluded_from_s5_consumer_kit is True


def test_empty_project_produces_empty_valid_package():
    pkg = generate_drawing_package(load_example("Project.empty.json"))
    assert pkg.drawing_count == 0
    assert pkg.part_drawings == ()
    assert pkg.fastener_schedule.joint_count == 0
    assert pkg.fastener_schedule.items == ()
    assert pkg.fastener_schedule.summary == ()
    assert DRAWING_DISCLAIMER_LABEL in pkg.safety_notices
    assert render_drawing_package_svgs(pkg) == {}
    parsed = json.loads(drawing_package_to_json(pkg))
    assert parsed["drawing_count"] == 0
    rows = list(csv.reader(io.StringIO(fastener_schedule_to_csv(pkg.fastener_schedule))))
    assert len(rows) == 1


# --- Determinism & SVG rendering -------------------------------------------------------------------------------------


def test_order_invariance_byte_identical_json_csv_and_svgs(example_pkg):
    project, pkg1 = example_pkg
    pkg2 = generate_drawing_package(reversed_project(project))

    assert pkg1.project_hash == pkg2.project_hash
    assert drawing_package_to_json(pkg1) == drawing_package_to_json(pkg2)
    assert fastener_schedule_to_csv(pkg1.fastener_schedule) == fastener_schedule_to_csv(pkg2.fastener_schedule)

    svgs1 = render_drawing_package_svgs(pkg1)
    svgs2 = render_drawing_package_svgs(pkg2)
    assert svgs1 == svgs2
    assert len(svgs1) == pkg1.drawing_count

    for dwg_no, svg_text in svgs1.items():
        root = ET.fromstring(svg_text)
        assert root.tag.endswith("svg")
        assert root.attrib["data-drawing-number"] == dwg_no
        assert UNVERIFIED_KIT_LABEL in svg_text
        assert "ISO 2768-" in svg_text
        assert "view-front" in svg_text
        assert "view-top" in svg_text
        assert "view-right" in svg_text


def test_tolerance_class_parameter_propagates_to_dimensions_and_svg():
    project = load_example("Project.four-wheel-car.json")
    pkg_fine = generate_drawing_package(project, tolerance_class=Iso2768Class.F)
    pkg_coarse = generate_drawing_package(project, tolerance_class=Iso2768Class.C)

    assert pkg_fine.tolerance_class is Iso2768Class.F
    assert pkg_coarse.tolerance_class is Iso2768Class.C

    d_fine = pkg_fine.part_drawings[0].dimensions[0]
    d_coarse = pkg_coarse.part_drawings[0].dimensions[0]
    assert d_fine.nominal_mm == d_coarse.nominal_mm
    assert d_fine.plus_tol_mm < d_coarse.plus_tol_mm
    assert "ISO 2768-f" in render_part_drawing_svg(pkg_fine.part_drawings[0])
    assert "ISO 2768-c" in render_part_drawing_svg(pkg_coarse.part_drawings[0])


# --- K-04 safety & certification notices -----------------------------------------------------------------------------


def test_k04_safety_notices_on_drive_car():
    pkg = generate_drawing_package(load_example("Project.drive-car.json"))

    assert DRAWING_DISCLAIMER_LABEL in pkg.safety_notices
    assert K04_AGE_SCOPE_NOTICE in pkg.safety_notices
    assert K04_EDGE_BREAK_NOTICE in pkg.safety_notices
    assert K04_HIGH_RISK_EXCLUSION_NOTICE in pkg.safety_notices
    assert K04_ROTATING_GUARD_NOTICE in pkg.safety_notices
    assert K04_BATTERY_CLEARANCE_NOTICE in pkg.safety_notices
    assert "thruster-vacco-48003040" in pkg.excluded_high_risk_part_ids
    assert "tank" in pkg.excluded_high_risk_part_ids
    assert TOLERANCE_DISCLAIMER in pkg.notes
    assert FASTENER_TORQUE_DISCLAIMER in pkg.notes


def test_k04_cfrp_and_spring_and_separator_detection():
    """Verify K-04 rules for CFRP user-machining ban, spring retention notice, and separator exclusion."""
    cat = {e.material.id: e.material for e in load_material_catalog().entries}
    cfrp = cat["cfrp-8552-as4-pw"]
    pom = cat["pom-delrin-150"]
    steel = cat["steel-a36"]

    plate = load_library_part("plate")
    beam = load_library_part("beam")
    spring = load_library_part("spring-damper-lee-lc032b08")
    sep = load_library_part("separator")

    pose = {
        "position": {"x": 0.0, "y": 0.0, "z": 0.0},
        "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        "badge": "declared",
        "source": {"ref": "hw08 test pose", "declared_by": "hw08-test"},
    }
    project = Project.model_validate(
        {
            "world": {"planet": "earth"},
            "design": {
                "materials": [
                    cfrp.model_dump(mode="json"),
                    pom.model_dump(mode="json"),
                    steel.model_dump(mode="json"),
                ],
                "parts": [
                    plate.model_dump(mode="json"),
                    beam.model_dump(mode="json"),
                    spring.model_dump(mode="json"),
                    sep.model_dump(mode="json"),
                ],
                "instances": [
                    {"id": "p_cfrp", "part": "plate", "material": "cfrp-8552-as4-pw", "pose": pose},
                    {"id": "b_pom", "part": "beam", "material": "pom-delrin-150", "pose": pose},
                    {"id": "b_steel", "part": "beam", "material": "steel-a36", "pose": pose},
                    {"id": "spr1", "part": "spring-damper-lee-lc032b08", "pose": pose},
                    {"id": "sep1", "part": "separator", "pose": pose},
                ],
                "joints": [
                    {
                        "id": "j_pom",
                        "kind": "fixed",
                        "a": {"instance": "p_cfrp", "snap_point": "top"},
                        "b": {"instance": "b_pom", "snap_point": "bottom"},
                    },
                    {
                        "id": "j_steel",
                        "kind": "fixed",
                        "a": {"instance": "b_steel", "snap_point": "top"},
                        "b": {"instance": "sep1", "snap_point": "face_a"},
                    },
                ],
            },
        }
    )

    pkg = generate_drawing_package(project)
    assert "plate" in pkg.cfrp_part_ids
    assert "separator" in pkg.excluded_high_risk_part_ids
    assert K04_CFRP_MACHINING_NOTICE in pkg.safety_notices
    assert K04_SPRING_RETENTION_NOTICE in pkg.safety_notices
    assert K04_HIGH_RISK_EXCLUSION_NOTICE in pkg.safety_notices

    cfrp_dwg = next(d for d in pkg.part_drawings if d.part_id == "plate")
    assert cfrp_dwg.machining.process is FabricationProcess.COMPOSITE_PREFAB_SUPPLIER
    assert K04_CFRP_MACHINING_NOTICE in cfrp_dwg.machining.safety_notes

    spr_dwg = next(d for d in pkg.part_drawings if d.part_id == "spring-damper-lee-lc032b08")
    assert spr_dwg.machining.process is FabricationProcess.COTS_PURCHASED
    assert K04_SPRING_RETENTION_NOTICE in spr_dwg.machining.safety_notes

    # Polymer joint gets >= 2.0*d thread engagement whereas steel-only joint gets >= 1.0*d
    pom_item = next(i for i in pkg.fastener_schedule.items if i.joint_id == "j_pom")
    steel_item = next(i for i in pkg.fastener_schedule.items if i.joint_id == "j_steel")
    assert pom_item.min_thread_engagement_mm is not None and steel_item.min_thread_engagement_mm is not None
    assert "2.0d" in pom_item.thread_engagement_note
    assert "1.0d" in steel_item.thread_engagement_note


# --- Fastener schedule, overrides, and HW-03b hand-calc integration -------------------------------------------------


def test_fastener_schedule_covers_every_joint_and_tags_estimates(example_pkg):
    project, pkg = example_pkg
    sched = pkg.fastener_schedule

    assert sched.joint_count == len(project.design.joints)
    assert len(sched.items) == len(project.design.joints)
    assert {i.joint_id for i in sched.items} == {j.id for j in project.design.joints}

    assert sched.total_bolt_count == sum(i.bolt_quantity for i in sched.items)
    assert sched.total_nut_count == sum(i.nut_quantity for i in sched.items)
    assert sched.total_washer_count == sum(i.washer_quantity for i in sched.items)
    assert sched.total_kit_count == sum(i.kit_quantity for i in sched.items)
    assert sched.total_bolt_count == sum(r.total_bolts for r in sched.summary)
    assert sched.total_nut_count == sum(r.total_nuts for r in sched.summary)
    assert sched.total_washer_count == sum(r.total_washers for r in sched.summary)
    assert sched.total_kit_count == sum(r.total_kits for r in sched.summary)

    for item in sched.items:
        assert item.badge is Badge.ESTIMATE
        assert BADGE_ESTIMATE_TAG in item.status_tags
        assert BADGE_VERIFY_TAG in item.status_tags
        assert BADGE_ESTIMATE_TAG in item.torque_note
        assert BADGE_VERIFY_TAG in item.torque_note
        assert BADGE_ESTIMATE_TAG in item.thread_engagement_note
        assert BADGE_VERIFY_TAG in item.thread_engagement_note
        assert item.estimated_torque_nm is not None and item.estimated_torque_nm > 0.0
        if item.hardware_kind is FastenerHardwareKind.METRIC_BOLT_SET:
            assert item.metric_size is not None and item.metric_size.startswith("M")
            assert item.recommended_bolt_length_mm is not None and item.recommended_bolt_length_mm >= 6
            assert item.washer_quantity == 2 * item.bolt_quantity
            assert item.nut_quantity == item.bolt_quantity

    csv_text = fastener_schedule_to_csv(sched)
    rows = list(csv.DictReader(io.StringIO(csv_text)))
    assert len(rows) == len(sched.items)
    assert {r["joint_id"] for r in rows} == {j.id for j in project.design.joints}


def test_fastener_motor_hinge_uses_flush_coupler_and_slider_uses_guide_kit():
    project = load_example("Project.drive-car.json")
    pkg = generate_drawing_package(project)

    motor_hinges = [
        i
        for i in pkg.fastener_schedule.items
        if i.joint_kind.value == "hinge" and ("motor" in i.part_a_id or "motor" in i.part_b_id)
    ]
    assert motor_hinges
    for mh in motor_hinges:
        assert mh.hardware_kind is FastenerHardwareKind.PIVOT_SHAFT_KIT
        assert "flush" in mh.bolt_standard
        assert mh.kit_quantity == 1

    # Also verify slider joint support using a minimal project with a slider joint
    data = load_example("Project.structural-skeleton.json").model_dump(mode="json")
    data["design"]["joints"][0]["kind"] = "slider"
    slider_proj = Project.model_validate(data)
    slider_pkg = generate_drawing_package(slider_proj)
    slider_item = next(
        i for i in slider_pkg.fastener_schedule.items if i.joint_id == slider_proj.design.joints[0].id
    )
    assert slider_item.hardware_kind is FastenerHardwareKind.LINEAR_GUIDE_KIT
    assert slider_item.kit_quantity == 1
    assert slider_item.bolt_quantity == 4


def test_joint_bolt_override_and_hand_calc_report_integration():
    project = load_example("Project.four-wheel-car.json")
    fixed_joint = next(j for j in project.design.joints if j.kind.value == "fixed")
    steel = next(e.material for e in load_material_catalog().entries if e.material.id == "steel-a36")
    table = extract_load_cases(project, duration_s=0.05, seed=0)
    bolt_geom = BoltGeometry(
        diameter=Quantity(
            value=0.005,
            unit=Unit.M,
            badge=Badge.DECLARED,
            source=Source(ref="HW-08 test M5 bolt", declared_by="hw08-test"),
        ),
        count=4,
    )
    hc_report = evaluate_load_case_table(
        table,
        [JointCheckSpec(joint_id=fixed_joint.id, geometry=bolt_geom, material=steel, label="motor-bracket-bolts")],
    )

    override = JointBoltOverride(
        joint_id=fixed_joint.id,
        metric_size="M5",
        fastener_count=6,
        grip_thickness_mm=14.0,
        property_class="10.9",
        note="HW-03b bolt sizing",
    )
    pkg = generate_drawing_package(
        project,
        joint_bolt_overrides=[override],
        hand_calc_report=hc_report,
    )

    item = next(i for i in pkg.fastener_schedule.items if i.joint_id == fixed_joint.id)
    assert item.metric_size == "M5"
    assert item.bolt_quantity == 6
    assert item.nut_quantity == 6
    assert item.washer_quantity == 12
    assert item.property_class == "10.9"
    assert item.estimated_grip_mm == pytest.approx(14.0)
    assert item.recommended_bolt_length_mm is not None and item.recommended_bolt_length_mm >= 25
    assert item.hand_calc_reference is not None
    assert HAND_CALC_LABEL in item.hand_calc_reference
    assert "안전하다" not in item.hand_calc_reference
    assert HAND_CALC_LABEL in pkg.labels
    assert HAND_CALC_LABEL in pkg.fastener_schedule.labels


# --- Error handling --------------------------------------------------------------------------------------------------


def test_refuses_incomplete_project():
    data = load_example("Project.four-wheel-car.json").model_dump(mode="json")
    data["design"]["parts"] = []
    incomplete = Project.model_validate(data)
    with pytest.raises(ProjectIncomplete):
        generate_drawing_package(incomplete)


def test_rejects_unknown_and_duplicate_joint_overrides():
    project = load_example("Project.four-wheel-car.json")
    with pytest.raises(DrawingError, match="unknown joint"):
        generate_drawing_package(
            project,
            joint_bolt_overrides=[JointBoltOverride(joint_id="no_such_joint", metric_size="M4")],
        )

    jid = project.design.joints[0].id
    with pytest.raises(DrawingError, match="duplicate"):
        generate_drawing_package(
            project,
            joint_bolt_overrides=[
                JointBoltOverride(joint_id=jid, metric_size="M4"),
                JointBoltOverride(joint_id=jid, metric_size="M5"),
            ],
        )


def test_joint_bolt_override_validates_metric_size():
    with pytest.raises(ValidationError):
        JointBoltOverride(joint_id="j1", metric_size="M99")
