"""HW-05: deterministic physical-kit hardware specification sheet tests.

Verifies:
1. Front-page mandatory honesty banner (`SPEC_SHEET_BANNER = "실물 검증 없음. 제작 지침이 아닙니다. 수계산은 FEA가 필요합니다"`),
   K-04 notices, and model limitations / next physical tests across all shipped example projects.
2. Exact world-frame assembly envelope & dimensions (`AssemblyEnvelope`) matching rotated part shapes,
   including empty project handling.
3. Exact dry/wet mass conservation against `extract_kit_bom` / `assembly_mass`, weak-evidence mass share,
   and optional HW-04b `ClosedLoopVerdictRef` attachment.
4. Power & thermal limits (`PowerThermalLimits`): bus voltage/stall/continuous power, copper harness
   stall Joule loss `I^2 * R`, and strict honesty (unmodeled ambient/surface temperatures remain `None`
   with `[확인 필요]`).
5. Connector pinout table (`ConnectorPinoutRow`): polarized/keyed connectors, unique mating keys per net,
   pin assignments matching connector position counts, and `[추정]`/`[확인 필요]` tags.
6. Environmental rating (`EnvironmentalRating`): default unspecified `None` fields with `[확인 필요]`,
   and caller-declared targets still explicitly badged `Badge.DECLARED` + `[확인 필요]`.
7. V5 cited provenance ledger (`CitedProvenanceRecord`) and `verify_spec_sheet_provenance` self-audit,
   including tamper detection when a claim diverges from raw data.
8. Order-independent determinism: byte-identical JSON, Markdown, and ZIP bundle under reversed project
   collections, plus `write_spec_sheet_bundle`, incomplete project refusal (`ProjectIncomplete`), and
   invalid input rejection (`SpecSheetError`).
"""

from __future__ import annotations

import io
import json
import zipfile
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import Badge, Project, ProjectIncomplete, Quantity, Source, Unit, load_material_catalog
from kinetra_engine.kit.bom import (
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    UNVERIFIED_KIT_LABEL,
    extract_kit_bom,
)
from kinetra_engine.kit.drawings import Iso2768Class
from kinetra_engine.kit.spec_sheet import (
    ENVIRONMENTAL_UNVERIFIED_LABEL,
    SPEC_SHEET_BANNER,
    SPEC_SHEET_SCHEMA_VERSION,
    THERMAL_UNMODELED_LABEL,
    CitedProvenanceRecord,
    ClosedLoopVerdictRef,
    EnvironmentalStatus,
    HardwareSpecSheet,
    SpecSheetError,
    generate_hardware_spec_sheet,
    spec_sheet_to_json,
    spec_sheet_to_markdown,
    spec_sheet_to_zip_bytes,
    verify_spec_sheet_provenance,
    write_spec_sheet_bundle,
)
from kinetra_engine.kit.wiring import NetKind, extract_wiring_harness
from kinetra_engine.parts import assembly_mass
from kinetra_engine.statics.hand_calc import HAND_CALC_LABEL, BoltGeometry, JointCheckSpec, evaluate_load_case_table
from kinetra_engine.statics.load_cases import extract_load_cases

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


def load_example(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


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
def example_sheet(request):
    project = load_example(request.param)
    return project, generate_hardware_spec_sheet(project)


@pytest.fixture(scope="module")
def drive_sheet():
    project = load_example("Project.drive-car.json")
    return project, generate_hardware_spec_sheet(project)


# --- Mandatory banner, disclaimers & provenance audit ----------------------------------------------------------------


def test_mandatory_front_page_banner_and_audit_pass_on_all_examples(example_sheet):
    project, sheet = example_sheet
    assert isinstance(sheet, HardwareSpecSheet)
    assert sheet.schema_version == SPEC_SHEET_SCHEMA_VERSION
    assert sheet.front_page_banner == SPEC_SHEET_BANNER
    assert SPEC_SHEET_BANNER in sheet.disclaimer_labels
    assert UNVERIFIED_KIT_LABEL in sheet.disclaimer_labels
    assert HAND_CALC_LABEL in sheet.disclaimer_labels
    assert sheet.planet == project.world.planet

    md = spec_sheet_to_markdown(sheet)
    first_lines = "\n".join(md.splitlines()[:6])
    assert SPEC_SHEET_BANNER in first_lines

    assert verify_spec_sheet_provenance(sheet) == ()
    assert sheet.model_limitations
    assert sheet.next_physical_tests


# --- Envelope & dimensions -------------------------------------------------------------------------------------------


def test_envelope_dimensions_are_positive_and_consistent(example_sheet):
    project, sheet = example_sheet
    env = sheet.envelope
    assert env.has_geometry is True
    assert env.instance_count == len(project.design.instances)
    assert env.max_x_m > env.min_x_m
    assert env.max_y_m > env.min_y_m
    assert env.max_z_m > env.min_z_m
    assert env.length_x_m == pytest.approx(env.max_x_m - env.min_x_m, rel=1e-12)
    assert env.width_y_m == pytest.approx(env.max_y_m - env.min_y_m, rel=1e-12)
    assert env.height_z_m == pytest.approx(env.max_z_m - env.min_z_m, rel=1e-12)
    assert env.length_x_mm == pytest.approx(env.length_x_m * 1000.0, rel=1e-6)
    assert env.width_y_mm == pytest.approx(env.width_y_m * 1000.0, rel=1e-6)
    assert env.height_z_mm == pytest.approx(env.height_z_m * 1000.0, rel=1e-6)
    assert env.bounding_volume_m3 == pytest.approx(env.length_x_m * env.width_y_m * env.height_z_m, rel=1e-12)
    assert BADGE_VERIFY_TAG in env.status_tags


def test_empty_project_envelope_mass_and_power_are_honestly_zero():
    empty = load_example("Project.empty.json")
    sheet = generate_hardware_spec_sheet(empty)
    assert sheet.envelope.has_geometry is False
    assert sheet.envelope.instance_count == 0
    assert sheet.envelope.length_x_mm == 0.0 and sheet.envelope.bounding_volume_m3 == 0.0
    assert sheet.mass.dry_mass_total_kg == 0.0 and sheet.mass.wet_mass_total_kg == 0.0
    assert sheet.power_thermal.has_electrical_buses is False
    assert sheet.power_thermal.total_peak_stall_power_w == 0.0
    assert sheet.connector_pinouts == ()
    assert verify_spec_sheet_provenance(sheet) == ()


# --- Dry / wet mass & closed-loop attachment -------------------------------------------------------------------------


def test_mass_summary_conserves_assembly_mass_and_bom(example_sheet):
    project, sheet = example_sheet
    bom = extract_kit_bom(project)
    am_total = assembly_mass(project.design).total.value
    assert sheet.mass.dry_mass_total_kg == pytest.approx(am_total, rel=1e-12)
    assert sheet.mass.dry_mass_total_kg == bom.dry_mass_total_kg
    assert sheet.mass.wet_mass_total_kg == bom.wet_mass_total_kg
    assert sheet.mass.wet_mass_total_kg == pytest.approx(
        sheet.mass.dry_mass_total_kg + sheet.mass.propellant_mass_total_kg, rel=1e-12
    )
    assert 0.0 <= sheet.mass.weak_evidence_mass_fraction <= 1.0 + 1e-12
    assert BADGE_VERIFY_TAG in sheet.mass.unmodeled_hardware_note


def test_drive_car_wet_mass_exceeds_dry_mass_due_to_tank(drive_sheet):
    _, sheet = drive_sheet
    assert sheet.mass.propellant_mass_total_kg > 0.0
    assert sheet.mass.wet_mass_total_kg > sheet.mass.dry_mass_total_kg


def test_closed_loop_verdict_attachment_and_markdown_rendering():
    project = load_example("Project.drive-car.json")
    cl = ClosedLoopVerdictRef(
        before_mass_kg=5.3685,
        after_mass_kg=5.9500,
        added_unmodeled_mass_kg=0.5815,
        before_verdict_label="FEASIBLE_FOUND",
        after_verdict_label="FEASIBLE_FOUND",
        before_p_success=0.82,
        after_p_success=0.74,
        seed=42,
        n_samples=200,
        source_ref="HW-04b unit test fixture closed-loop verdict",
    )
    sheet = generate_hardware_spec_sheet(project, closed_loop_summary=cl)
    assert sheet.mass.closed_loop == cl
    md = spec_sheet_to_markdown(sheet)
    assert "질량 폐루프 전후 판정 (HW-04b)" in md
    assert "FEASIBLE_FOUND" in md
    assert verify_spec_sheet_provenance(sheet) == ()


# --- Power & thermal limits ------------------------------------------------------------------------------------------


def test_drive_car_power_and_thermal_limits(drive_sheet):
    project, sheet = drive_sheet
    wiring = extract_wiring_harness(project)
    pt = sheet.power_thermal
    assert pt.has_electrical_buses is True
    assert pt.bus_count == len(wiring.buses) == 1
    bus = pt.buses[0]
    wbus = wiring.buses[0]
    assert bus.nominal_voltage_v == wbus.nominal_voltage_v
    assert bus.stall_current_total_a == wbus.stall_current_total_a
    assert bus.peak_stall_power_w == wbus.peak_stall_power_w
    assert bus.continuous_power_w == wbus.continuous_power_w
    assert bus.harness_stall_joule_loss_w > 0.0
    assert pt.total_peak_stall_power_w == pytest.approx(bus.peak_stall_power_w, rel=1e-12)
    assert pt.total_harness_stall_joule_loss_w == pytest.approx(bus.harness_stall_joule_loss_w, rel=1e-12)
    assert pt.min_bus_voltage_v == pt.max_bus_voltage_v == bus.nominal_voltage_v

    # Strict thermal honesty: never fabricate unmodeled junction/surface temperature limits
    assert pt.max_rated_ambient_temp_c is None
    assert pt.max_component_surface_temp_c is None
    assert pt.thermal_derating_modeled is False
    assert THERMAL_UNMODELED_LABEL in pt.status_tags
    assert BADGE_VERIFY_TAG in pt.status_tags
    assert any(THERMAL_UNMODELED_LABEL in n and BADGE_VERIFY_TAG in n for n in pt.notes)


# --- Connector pinout table ------------------------------------------------------------------------------------------


def test_drive_car_connector_pinout_table_matches_wiring_and_positions(drive_sheet):
    project, sheet = drive_sheet
    wiring = extract_wiring_harness(project)
    assert len(sheet.connector_pinouts) == len(wiring.connectors)
    assert len(sheet.connector_pinouts) > 0

    nets_seen: set[NetKind] = set()
    keys_to_nets: dict[str, set[NetKind]] = {}
    for row in sheet.connector_pinouts:
        nets_seen.add(row.net)
        keys_to_nets.setdefault(row.mating_key, set()).add(row.net)
        assert len(row.pins) == row.positions
        assert [p.pin_number for p in row.pins] == list(range(1, row.positions + 1))
        assert BADGE_ESTIMATE_TAG in row.status_tags and BADGE_VERIFY_TAG in row.status_tags
        assert all(BADGE_ESTIMATE_TAG in p.note and BADGE_VERIFY_TAG in p.note for p in row.pins)
        if row.net in (NetKind.POWER_MAIN, NetKind.MOTOR_LEAD):
            assert row.polarized and row.keyed
            assert row.linked_fuse_id is not None and row.linked_fuse_rating_a is not None
            assert row.continuous_rating_a >= row.linked_fuse_rating_a

    assert {NetKind.POWER_MAIN, NetKind.MOTOR_LEAD, NetKind.CONTROL_SIGNAL, NetKind.ENCODER_SIGNAL} <= nets_seen
    assert all(len(nets) == 1 for nets in keys_to_nets.values())


# --- Environmental rating --------------------------------------------------------------------------------------------


def test_environmental_rating_defaults_to_unspecified_verify_required(drive_sheet):
    _, sheet = drive_sheet
    er = sheet.environmental
    assert er.status is EnvironmentalStatus.UNSPECIFIED
    assert er.status_label == ENVIRONMENTAL_UNVERIFIED_LABEL
    assert er.ip_rating is None
    assert er.operating_temp_min_c is None
    assert er.operating_temp_max_c is None
    assert er.storage_temp_min_c is None
    assert er.storage_temp_max_c is None
    assert er.relative_humidity_limit_pct is None
    assert er.vibration_standard is None
    assert er.badge is Badge.DEFAULT
    assert BADGE_VERIFY_TAG in er.status_tags


def test_environmental_rating_declared_targets_keep_verify_tag_and_reject_invalid_bounds():
    project = load_example("Project.drive-car.json")
    sheet = generate_hardware_spec_sheet(
        project,
        ambient_temp_min_c=0.0,
        ambient_temp_max_c=40.0,
        ip_rating="IP20",
    )
    er = sheet.environmental
    assert er.status is EnvironmentalStatus.DECLARED_UNVERIFIED
    assert er.badge is Badge.DECLARED
    assert er.ip_rating == "IP20"
    assert er.operating_temp_min_c == 0.0 and er.operating_temp_max_c == 40.0
    assert BADGE_VERIFY_TAG in er.status_tags
    assert verify_spec_sheet_provenance(sheet) == ()

    with pytest.raises(SpecSheetError):
        generate_hardware_spec_sheet(project, ambient_temp_min_c=40.0, ambient_temp_max_c=20.0)
    with pytest.raises(SpecSheetError):
        generate_hardware_spec_sheet(project, ambient_temp_min_c=float("nan"))
    with pytest.raises(SpecSheetError):
        generate_hardware_spec_sheet(project, ip_rating="   ")


# --- V5 cited provenance & audit tamper detection --------------------------------------------------------------------


def test_cited_provenance_records_carry_v5_locator_or_url(drive_sheet):
    _, sheet = drive_sheet
    assert len(sheet.cited_provenance) > 0
    for rec in sheet.cited_provenance:
        assert rec.badge is Badge.CITE
        assert rec.source_ref
        assert rec.source_locator or rec.source_url
    ids = {r.record_id for r in sheet.cited_provenance}
    assert "cite:part_spec:motor-37d-12v-50-1:rated_voltage" in ids
    assert "cite:part_spec:motor-37d-12v-50-1:stall_current" in ids


def test_verify_spec_sheet_provenance_detects_tampering(drive_sheet):
    _, sheet = drive_sheet
    assert verify_spec_sheet_provenance(sheet) == ()

    bad_banner = sheet.model_copy(update={"front_page_banner": "제작 지침"})
    assert any(i.code == "missing_front_page_banner" for i in verify_spec_sheet_provenance(bad_banner))

    tampered_claims = tuple(
        c.model_copy(update={"value": c.value + 99.0}) if c.claim_id == "mass.dry_mass_total_kg" else c
        for c in sheet.numeric_claims
    )
    bad_claim = sheet.model_copy(update={"numeric_claims": tampered_claims})
    assert any(
        i.code == "raw_value_mismatch" and i.claim_id == "mass.dry_mass_total_kg"
        for i in verify_spec_sheet_provenance(bad_claim)
    )

    bad_env = sheet.environmental.model_copy(update={"status_tags": ("기본값",)})
    assert any(
        i.code == "environmental_missing_verify_tag"
        for i in verify_spec_sheet_provenance(sheet.model_copy(update={"environmental": bad_env}))
    )


# --- Optional HW-03b HandCalcReport integration ----------------------------------------------------------------------


def test_hand_calc_report_integrates_into_spec_sheet():
    project = load_example("Project.four-wheel-car.json")
    fixed_joint = next(j for j in project.design.joints if j.kind.value == "fixed")
    steel = next(e.material for e in load_material_catalog().entries if e.material.id == "steel-a36")
    table = extract_load_cases(project, duration_s=0.05, seed=0)
    bolt_geom = BoltGeometry(
        diameter=Quantity(
            value=0.005,
            unit=Unit.M,
            badge=Badge.DECLARED,
            source=Source(ref="HW-05 test M5 bolt", declared_by="hw05-test"),
        ),
        count=4,
    )
    report = evaluate_load_case_table(
        table,
        [JointCheckSpec(joint_id=fixed_joint.id, geometry=bolt_geom, material=steel, label="bracket-bolts")],
    )
    sheet = generate_hardware_spec_sheet(project, hand_calc_report=report, tolerance_class=Iso2768Class.F)
    assert sheet.hand_calc_included is True
    assert sheet.hand_calc_result_count == len(report.results)
    assert sheet.drawings.tolerance_class is Iso2768Class.F
    assert verify_spec_sheet_provenance(sheet) == ()


# --- Determinism, ZIP bundle & error handling ------------------------------------------------------------------------


def test_determinism_under_reversed_project_order_and_zip_bundle(tmp_path: Path):
    project = load_example("Project.drive-car.json")
    a = generate_hardware_spec_sheet(project)
    b = generate_hardware_spec_sheet(reversed_project(project))

    assert a == b
    assert spec_sheet_to_json(a) == spec_sheet_to_json(b)
    assert spec_sheet_to_markdown(a) == spec_sheet_to_markdown(b)
    assert spec_sheet_to_zip_bytes(a) == spec_sheet_to_zip_bytes(b)

    parsed = json.loads(spec_sheet_to_json(a))
    assert parsed["front_page_banner"] == SPEC_SHEET_BANNER
    assert parsed["project_hash"] == a.project_hash

    md_path, zip_path = write_spec_sheet_bundle(a, tmp_path, basename="rover-spec")
    assert md_path.is_file() and zip_path.is_file()
    assert SPEC_SHEET_BANNER in md_path.read_text(encoding="utf-8")

    with zipfile.ZipFile(io.BytesIO(zip_path.read_bytes()), mode="r") as zf:
        names = zf.namelist()
        assert names == sorted(names)
        assert {
            "hardware-spec.md",
            "hardware-spec.json",
            "bom/bom.json",
            "bom/bom.csv",
            "wiring/wiring.json",
            "wiring/wiring.csv",
            "drawings/drawing-package.json",
            "drawings/fastener-schedule.csv",
        } == set(names)
        assert SPEC_SHEET_BANNER in zf.read("hardware-spec.md").decode("utf-8")

    with pytest.raises(SpecSheetError):
        write_spec_sheet_bundle(a, tmp_path, basename="../bad")


def test_incomplete_project_is_refused():
    data = load_example("Project.drive-car.json").model_dump(mode="json")
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != "motor-37d-12v-50-1"]
    with pytest.raises(ProjectIncomplete):
        generate_hardware_spec_sheet(Project.model_validate(data))


def test_cited_provenance_record_rejects_missing_locator_and_url():
    with pytest.raises(ValidationError):
        CitedProvenanceRecord(
            record_id="cite:test:1",
            subject_kind="part_spec",
            subject_id="p1",
            field_name="f1",
            value=1.0,
            unit=Unit.V,
            source_ref="No locator or url",
        )
