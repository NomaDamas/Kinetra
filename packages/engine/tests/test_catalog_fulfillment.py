"""HW-01b (#345): catalog fulfillment scoring, gap breakdown, and honest substitution candidates.

Test coverage (including `-k catalog_fit` verification command from issue #345):
- Motor meeting catalog specs (`충족` / `MET`) vs motor exceeding catalog specs (`미충족` / `UNMET`)
  after applying the default safety margin (`DEFAULT_MARGIN_FACTOR`, `Badge.DEFAULT` / `기본값`).
- Thruster meeting vs exceeding cited catalog thrust / flow, plus out-of-catalog thruster (`조달 필요` / `SOURCING_NEEDED`).
- Verdict sample (`extract_verdict_actuator_demands`, J-01a RNG streams) and single-run (`extract_actuator_demands`)
  extraction directly on real shipped `Project` fixtures (`Project.drive-car.json`, `data/starters/four-wheel-car.json`,
  `data/starters/rocket-car.json`).
- V5 provenance badges strictly enforced: simulated demands = `Badge.SIM` (`시뮬`), catalog specs = `Badge.CITE` (`인용`),
  margin factor = `Badge.DEFAULT` (`기본값`), and non-cited specs cannot claim `MET`.
- Summary ratio (`met_part_lines / total_part_lines`, e.g. `"2/4"`, headline format).
- Missing / custom part & material gap breakdown (`GapKind`).
- Honest substitution candidates with V5 badges, full parameter/spec delta disclosure, rejection reasons when
  nothing qualifies, and ZERO auto-substitution (`auto_substituted is False`, input `Project` untouched).
- Combat safety-line exclusion: combat parts (`export_policy="game_only"`, launcher/projectile/armor IDs/roles)
  and `visual_only` meshes are ALWAYS excluded from fulfillment scoring and substitution candidates.
- Determinism: permuted project collections produce byte-identical canonical JSON; incomplete projects raise
  `ProjectIncomplete`.
"""

from __future__ import annotations

import json
import math
from pathlib import Path
from types import SimpleNamespace

import pytest
from kinetra_core import (
    ActuatorKind,
    Badge,
    PartDef,
    PartRole,
    Project,
    ProjectIncomplete,
    Unit,
    project_hash,
)
from kinetra_engine.export.catalog_fulfillment import (
    BADGE_VERIFY_TAG,
    CATALOG_DIFF_LABEL,
    COMBAT_EXCLUSION_NOTICE_KO,
    CUSTOM_PART_LABEL,
    DEFAULT_MARGIN_FACTOR,
    MIXED_STRENGTH_BASIS_NOTE_KO,
    NO_AUTO_SUBSTITUTION_NOTICE_KO,
    ActuatorDemand,
    CatalogFulfillmentError,
    DemandSourceKind,
    ExclusionReason,
    FulfillmentStatus,
    GapKind,
    MetricDemand,
    catalog_fulfillment_to_json,
    evaluate_catalog_fulfillment,
    extract_actuator_demands,
    extract_verdict_actuator_demands,
)
from kinetra_engine.parts import library_parts

REPO = Path(__file__).resolve().parents[3]
EXAMPLES = REPO / "schemas" / "examples"
STARTERS = REPO / "data" / "starters"


def _load_example(name: str) -> Project:
    return Project.model_validate_json((EXAMPLES / name).read_text(encoding="utf-8"))


def _load_starter(name: str) -> Project:
    raw = json.loads((STARTERS / name).read_text(encoding="utf-8"))
    return Project.model_validate(raw["project"])


def _motor_lib_part() -> PartDef:
    return next(p for p in library_parts() if p.id == "motor-37d-12v-50-1")


def _make_stronger_catalog_motor() -> PartDef:
    """Synthetic cited catalog motor with higher torque and power for substitution candidate tests."""
    base = _motor_lib_part().model_dump(mode="json")
    base["id"] = "motor-heavy-24v-100-1"
    base["name"] = "Heavy Duty 24 V Gearmotor 100:1"
    cite_src = {
        "ref": "Heavy Duty Motor Datasheet Rev 1.0 (test catalog fixture)",
        "locator": "Table 1: Performance Specifications",
        "url": "https://example.com/heavy-motor-datasheet.pdf",
    }
    for param in base["parameters"]:
        if param["name"] == "mass":
            for k in ("default", "min", "max"):
                param[k]["value"] = 0.48
                param[k]["badge"] = "cite"
                param[k]["source"] = cite_src
    spec_updates = {
        "rated_voltage": 24.0,
        "stall_torque": 8.0,
        "continuous_torque_limit": 4.0,
        "stall_current": 12.0,
        "no_load_current": 0.4,
        "no_load_speed": 15.0,
        "gear_ratio": 100.0,
    }
    for sp in base["specs"]:
        if sp["name"] in spec_updates:
            sp["value"] = spec_updates[sp["name"]]
            sp["badge"] = "cite"
            sp["source"] = cite_src
    for cv in base["curves"]:
        if cv["name"] == "torque_speed":
            cv["curve"]["badge"] = "cite"
            cv["curve"]["source"] = cite_src
            cv["curve"]["points"] = [{"x": 0.0, "y": 8.0}, {"x": 15.0, "y": 0.0}]
    return PartDef.model_validate(base)


def _make_stronger_catalog_thruster() -> PartDef:
    """Synthetic cited catalog thruster with 25 N rated thrust for substitution tests."""
    base = next(p for p in library_parts() if p.id == "thruster-vacco-48003040").model_dump(mode="json")
    base["id"] = "thruster-coldgas-25n"
    base["name"] = "Cold gas thruster 25 N (test catalog fixture)"
    cite_src = {
        "ref": "Test Catalog Cold Gas Thruster 25 N Datasheet",
        "locator": "Section 2: Operating Parameters",
        "url": "https://example.com/thruster-25n.pdf",
    }
    spec_updates = {
        "rated_thrust": 25.0,
        "propellant_flow": 0.035,
        "mass": 0.65,
    }
    for sp in base["specs"]:
        if sp["name"] in spec_updates:
            sp["value"] = spec_updates[sp["name"]]
            sp["badge"] = "cite"
            sp["source"] = cite_src
    for cv in base["curves"]:
        if cv["name"] == "thrust":
            cv["curve"]["points"][-1]["y"] = 25.0
    return PartDef.model_validate(base)


def _reverse_project_collections(project: Project) -> Project:
    data = project.model_dump(mode="json")
    d = data["design"]
    for key in ("materials", "parts", "instances", "joints", "actuators"):
        d[key] = list(reversed(d[key]))
    for part in d["parts"]:
        part["parameters"] = list(reversed(part["parameters"]))
    d["schedule"]["entries"] = list(reversed(d["schedule"]["entries"]))
    return Project.model_validate(data)


def _project_with_two_library_motors() -> Project:
    """Build a valid Project with two library `motor-37d-12v-50-1` actuators (drive-car starter/example)."""
    proj = _load_example("Project.drive-car.json")
    # Ensure motor part definition matches shipped library definition hash identically
    lib_by_id = {p.id: p for p in library_parts()}
    data = proj.model_dump(mode="json")
    data["design"]["parts"] = [
        lib_by_id[p["id"]].model_dump(mode="json") if p["id"] in lib_by_id else p
        for p in data["design"]["parts"]
    ]
    return Project.model_validate(data)


# --- DoD core test: motor meeting vs exceeding catalog specs (`-k catalog_fit`) -----------------------------


def test_catalog_fit_motor_meeting_and_motor_exceeding_catalog_specs():
    """Issue #345 DoD: one motor meeting catalog specs (충족) and one motor falling short (미충족)."""
    project = _project_with_two_library_motors()
    motor_acts = [a for a in project.design.actuators if a.kind is ActuatorKind.MOTOR]
    assert len(motor_acts) >= 2, "expected at least 2 motors in Project.drive-car.json"
    m_ok, m_short = motor_acts[0], motor_acts[1]

    # Shipped Pololu 37D 50:1 specs: continuous_torque_limit = 0.980665 N*m, stall_torque = 2.0593965 N*m,
    # rated_voltage * stall_current = 12 V * 5.5 A = 66 W.
    # With default margin 1.25:
    # - m_ok demands 0.50 N*m -> required 0.625 N*m <= 0.980665 N*m, power 20 W -> 25 W <= 66 W => MET (충족)
    # - m_short demands 1.20 N*m -> required 1.50 N*m > 0.980665 N*m, power 60 W -> 75 W > 66 W => UNMET (미충족)
    demands = [
        ActuatorDemand(
            actuator_id=m_ok.id,
            kind=ActuatorKind.MOTOR,
            instance_id=m_ok.instance,
            part_id="motor-37d-12v-50-1",
            part_name="Pololu 37D gearmotor 12 V, 50:1, encoder",
            n_samples=4,
            n_steps_total=400,
            peak_torque_nm=MetricDemand(name="peak_torque", value=0.50, unit=Unit.N_M),
            peak_commanded_torque_nm=MetricDemand(name="peak_commanded_torque", value=0.50, unit=Unit.N_M),
            peak_speed_rad_s=MetricDemand(name="peak_speed", value=8.0, unit=Unit.RAD_PER_S),
            peak_power_w=MetricDemand(name="peak_power", value=20.0, unit=Unit.W),
            power_basis="electrical_metered",
        ),
        ActuatorDemand(
            actuator_id=m_short.id,
            kind=ActuatorKind.MOTOR,
            instance_id=m_short.instance,
            part_id="motor-37d-12v-50-1",
            part_name="Pololu 37D gearmotor 12 V, 50:1, encoder",
            n_samples=4,
            n_steps_total=400,
            peak_torque_nm=MetricDemand(name="peak_torque", value=1.20, unit=Unit.N_M),
            peak_commanded_torque_nm=MetricDemand(name="peak_commanded_torque", value=1.20, unit=Unit.N_M),
            peak_speed_rad_s=MetricDemand(name="peak_speed", value=5.0, unit=Unit.RAD_PER_S),
            peak_power_w=MetricDemand(name="peak_power", value=60.0, unit=Unit.W),
            power_basis="electrical_metered",
        ),
    ]

    before_hash = project_hash(project)
    stronger_motor = _make_stronger_catalog_motor()
    report = evaluate_catalog_fulfillment(
        project,
        demands=demands,
        catalog_parts=[stronger_motor],
    )

    # Zero auto-substitution: project is never modified
    assert project_hash(project) == before_hash
    assert report.auto_substituted is False
    assert report.margin_factor == DEFAULT_MARGIN_FACTOR
    assert report.margin_badge is Badge.DEFAULT

    by_act = {a.actuator_id: a for a in report.actuators}
    ok_res = by_act[m_ok.id]
    short_res = by_act[m_short.id]

    assert ok_res.status is FulfillmentStatus.MET
    assert ok_res.status_label_ko == "충족"
    assert short_res.status is FulfillmentStatus.UNMET
    assert short_res.status_label_ko == "미충족"

    # V5 badges on every check: demand=sim, margin=default, catalog_spec=cite
    for check in ok_res.checks:
        assert check.demand_badge is Badge.SIM
        assert check.demand_badge_label == "시뮬"
        assert check.margin_badge is Badge.DEFAULT
        assert check.margin_badge_label == "기본값"
        assert check.catalog_spec_badge is Badge.CITE
        assert check.catalog_spec_badge_label == "인용"
        assert check.catalog_spec_source_ref
        assert check.status is FulfillmentStatus.MET
        assert check.headroom_ratio is not None and check.headroom_ratio >= 0.0

    # Shortfall motor fails torque & power checks and proposes honest substitution candidate
    short_checks = {c.metric: c for c in short_res.checks}
    assert short_checks["torque"].status is FulfillmentStatus.UNMET
    assert short_checks["torque"].required_with_margin == pytest.approx(1.20 * DEFAULT_MARGIN_FACTOR)
    assert short_checks["torque"].headroom_ratio is not None and short_checks["torque"].headroom_ratio < 0.0
    assert short_checks["power"].status is FulfillmentStatus.UNMET

    # Candidate disclosure: meets requirement, has V5 badges, explicit parameter deltas, auto_substituted=False
    assert len(short_res.candidates) >= 1
    cand = short_res.candidates[0]
    assert cand.candidate_id == "motor-heavy-24v-100-1"
    assert cand.meets_requirement is True
    assert cand.auto_substituted is False
    assert Badge.CITE in cand.badges
    delta_names = {d.name for d in cand.parameter_deltas}
    assert {"continuous_torque_limit", "rated_power", "rated_voltage", "mass"} <= delta_names
    mass_delta = next(d for d in cand.parameter_deltas if d.name == "mass")
    assert mass_delta.current_value == pytest.approx(0.205)
    assert mass_delta.candidate_value == pytest.approx(0.48)
    assert mass_delta.delta == pytest.approx(0.275)
    assert any("전압" in note for note in cand.tradeoff_notes)
    assert any(NO_AUTO_SUBSTITUTION_NOTICE_KO in note for note in cand.tradeoff_notes)


def test_catalog_fit_verdict_samples_extraction_and_evaluation_on_drive_car():
    """End-to-end J-01a verdict-sample demand extraction -> catalog fulfillment evaluation on drive-car."""
    project = _load_example("Project.drive-car.json")
    # Schedule fires motors at t=[0, 3.0) s and thruster `burn` at t=[1.0, 2.0) s; run past t=1.05 s so both fire.
    demands = extract_verdict_actuator_demands(project, n=2, seed=42, duration_s=1.05)
    assert demands.source_kind is DemandSourceKind.VERDICT_SAMPLES
    assert demands.badge is Badge.SIM
    assert demands.n_samples == 2
    assert demands.platform is not None
    assert len(demands.actuators) == len(project.design.actuators)
    assert all(a.badge is Badge.SIM for a in demands.actuators)

    motors = [a for a in demands.actuators if a.kind is ActuatorKind.MOTOR]
    thrusters = [a for a in demands.actuators if a.kind is ActuatorKind.THRUSTER]
    assert motors and thrusters
    for m in motors:
        assert m.peak_torque_nm is not None and m.peak_torque_nm.badge is Badge.SIM
        assert m.peak_power_w is not None and m.peak_power_w.badge is Badge.SIM
        assert m.peak_torque_nm.value > 0.0
        assert m.peak_power_w.value > 0.0
    for t in thrusters:
        assert t.peak_thrust_n is not None and t.peak_thrust_n.badge is Badge.SIM
        assert t.peak_thrust_n.value > 0.0

    # Calling evaluate_catalog_fulfillment with duration_s + n_samples reproduces identical demands
    report_direct = evaluate_catalog_fulfillment(project, demands=demands)
    report_inline = evaluate_catalog_fulfillment(project, duration_s=1.05, n_samples=2, seed=42)
    assert catalog_fulfillment_to_json(report_direct) == catalog_fulfillment_to_json(report_inline)

    # Summary ratio text is well-formed (e.g. "k/N") and present in headline
    s = report_direct.summary
    assert s.part_line_ratio_text == f"{s.met_part_lines}/{s.total_part_lines}"
    assert s.part_line_ratio_text in s.headline
    assert s.met_part_lines + s.unmet_part_lines + s.sourcing_needed_part_lines == s.total_part_lines
    assert s.met_actuators + s.unmet_actuators + s.sourcing_needed_actuators == s.total_actuators


def test_catalog_fit_single_run_and_starter_projects():
    """Single-run extraction and fulfillment evaluation on canonical S1 starters (four-wheel-car, rocket-car)."""
    car = _load_starter("four-wheel-car.json")
    demands = extract_actuator_demands(car, duration_s=0.05, seed=0)
    assert demands.source_kind is DemandSourceKind.SINGLE_RUN
    assert demands.n_samples == 1
    assert len(demands.actuators) == len(car.design.actuators)

    car_report = evaluate_catalog_fulfillment(car, demands=demands)
    assert car_report.planet == car.world.planet
    assert car_report.summary.total_part_lines > 0
    assert car_report.auto_substituted is False

    rocket = _load_starter("rocket-car.json")
    rocket_report = evaluate_catalog_fulfillment(rocket, duration_s=0.05, seed=0)
    assert rocket_report.summary.total_actuators >= 1
    # Rocket car uses a custom/generic 5 N thruster not in shipped library -> 조달 필요
    thruster_fits = [a for a in rocket_report.actuators if a.kind is ActuatorKind.THRUSTER]
    assert thruster_fits
    assert thruster_fits[0].status is FulfillmentStatus.SOURCING_NEEDED
    assert thruster_fits[0].status_label_ko == "조달 필요"
    # Shipped VACCO 8.9 N thruster is surfaced as a substitution candidate
    assert any(c.candidate_id == "thruster-vacco-48003040" for c in thruster_fits[0].candidates)


def test_catalog_fit_thruster_met_unmet_and_out_of_catalog_range():
    """Thruster catalog checks: met, unmet (with candidate), and exceeding cited cold-gas catalog range."""
    project = _project_with_two_library_motors()
    thruster_acts = [a for a in project.design.actuators if a.kind is ActuatorKind.THRUSTER]
    assert len(thruster_acts) >= 1
    th_act = thruster_acts[0]

    # VACCO 48003040 cited rated_thrust = 8.896443 N, propellant_flow = 0.0121109 kg/s.
    # Case 1: simulated 5.0 N -> required 6.25 N <= 8.896 N => MET
    met_demand = [
        ActuatorDemand(
            actuator_id=th_act.id,
            kind=ActuatorKind.THRUSTER,
            instance_id=th_act.instance,
            part_id="thruster-vacco-48003040",
            part_name="Cold gas thruster 2 lbf (VACCO 48003040)",
            n_samples=2,
            n_steps_total=50,
            peak_thrust_n=MetricDemand(name="peak_thrust", value=5.0, unit=Unit.N),
            peak_requested_thrust_n=MetricDemand(name="peak_requested_thrust", value=5.0, unit=Unit.N),
            peak_propellant_flow_kg_s=MetricDemand(name="peak_propellant_flow", value=0.006, unit=Unit.KG_PER_S),
        )
    ]
    r_met = evaluate_catalog_fulfillment(project, demands=met_demand)
    th_fit_met = next(a for a in r_met.actuators if a.actuator_id == th_act.id)
    assert th_fit_met.status is FulfillmentStatus.MET
    assert all(c.catalog_spec_badge is Badge.CITE for c in th_fit_met.checks)

    # Case 2: simulated 12.0 N -> required 15.0 N > 8.896 N => UNMET, catalog candidate 25 N qualifies
    unmet_demand = [
        ActuatorDemand(
            actuator_id=th_act.id,
            kind=ActuatorKind.THRUSTER,
            instance_id=th_act.instance,
            part_id="thruster-vacco-48003040",
            part_name="Cold gas thruster 2 lbf (VACCO 48003040)",
            n_samples=2,
            n_steps_total=50,
            peak_thrust_n=MetricDemand(name="peak_thrust", value=12.0, unit=Unit.N),
            peak_requested_thrust_n=MetricDemand(name="peak_requested_thrust", value=12.0, unit=Unit.N),
            peak_propellant_flow_kg_s=MetricDemand(name="peak_propellant_flow", value=0.015, unit=Unit.KG_PER_S),
        )
    ]
    r_unmet = evaluate_catalog_fulfillment(
        project,
        demands=unmet_demand,
        catalog_parts=[_make_stronger_catalog_thruster()],
    )
    th_fit_unmet = next(a for a in r_unmet.actuators if a.actuator_id == th_act.id)
    assert th_fit_unmet.status is FulfillmentStatus.UNMET
    assert any("냉가스 추력기 카탈로그 최대치" in n for n in th_fit_unmet.notes)
    assert any(c.candidate_id == "thruster-coldgas-25n" and c.meets_requirement for c in th_fit_unmet.candidates)

    # Case 3: extreme 8000 N (like legacy roadster) -> no candidate qualifies; rejection reason disclosed
    extreme_demand = [
        ActuatorDemand(
            actuator_id=th_act.id,
            kind=ActuatorKind.THRUSTER,
            instance_id=th_act.instance,
            part_id="thruster-vacco-48003040",
            part_name="Cold gas thruster 2 lbf (VACCO 48003040)",
            n_samples=2,
            n_steps_total=50,
            peak_thrust_n=MetricDemand(name="peak_thrust", value=8000.0, unit=Unit.N),
            peak_requested_thrust_n=MetricDemand(name="peak_requested_thrust", value=8000.0, unit=Unit.N),
            peak_propellant_flow_kg_s=MetricDemand(name="peak_propellant_flow", value=11.65, unit=Unit.KG_PER_S),
        )
    ]
    r_extreme = evaluate_catalog_fulfillment(
        project,
        demands=extreme_demand,
        catalog_parts=[_make_stronger_catalog_thruster()],
    )
    th_fit_ext = next(a for a in r_extreme.actuators if a.actuator_id == th_act.id)
    assert th_fit_ext.status is FulfillmentStatus.UNMET
    assert th_fit_ext.candidates
    assert all(not c.meets_requirement and c.why_rejected for c in th_fit_ext.candidates)


def test_catalog_fit_gap_breakdown_custom_modified_and_materials():
    """Gap breakdown distinguishes missing custom parts, modified catalog parts, and custom materials."""
    project = _load_example("Project.four-wheel-car.json")
    # Project.four-wheel-car.json uses custom `example-material` and custom parts (`chassis`, `motor`, `wheel`, etc.)
    report = evaluate_catalog_fulfillment(project)

    assert report.summary.total_part_lines > 0
    assert report.summary.sourcing_needed_part_lines == report.summary.total_part_lines
    assert report.summary.met_part_lines == 0
    assert report.summary.part_line_fulfillment_ratio == 0.0
    assert report.summary.gap_count > 0

    # Custom material is flagged with catalog substitution candidates & mixed-strength-basis caveat (#481)
    assert len(report.materials) == 1
    mat_row = report.materials[0]
    assert mat_row.in_material_catalog is False
    assert mat_row.status is FulfillmentStatus.SOURCING_NEEDED
    assert GapKind.MISSING_FROM_CATALOG in mat_row.gap_kinds
    assert len(mat_row.candidates) == 5  # all 5 shipped S1 materials
    assert all(c.candidate_kind == "material" and c.auto_substituted is False for c in mat_row.candidates)
    assert all(MIXED_STRENGTH_BASIS_NOTE_KO in c.tradeoff_notes for c in mat_row.candidates)
    assert MIXED_STRENGTH_BASIS_NOTE_KO in report.notes

    # Now modify a library part's parameter default so it triggers CATALOG_MODIFIED ("카탈로그와 다름")
    drive = _project_with_two_library_motors()
    data = drive.model_dump(mode="json")
    for p in data["design"]["parts"]:
        if p["id"] == "motor-37d-12v-50-1":
            for sp in p["specs"]:
                if sp["name"] == "continuous_torque_limit":
                    sp["value"] = 5.0
                    sp["badge"] = "declared"
                    sp["source"] = {
                        "ref": "User-modified torque claim",
                        "declared_by": "test-user",
                    }
    modified_proj = Project.model_validate(data)
    m_act = next(a for a in modified_proj.design.actuators if a.kind is ActuatorKind.MOTOR)
    dem = [
        ActuatorDemand(
            actuator_id=m_act.id,
            kind=ActuatorKind.MOTOR,
            instance_id=m_act.instance,
            part_id="motor-37d-12v-50-1",
            part_name="Pololu 37D gearmotor 12 V, 50:1, encoder",
            n_samples=1,
            n_steps_total=10,
            peak_torque_nm=MetricDemand(name="peak_torque", value=0.2, unit=Unit.N_M),
            peak_commanded_torque_nm=MetricDemand(name="peak_commanded_torque", value=0.2, unit=Unit.N_M),
            peak_power_w=MetricDemand(name="peak_power", value=5.0, unit=Unit.W),
        )
    ]
    mod_report = evaluate_catalog_fulfillment(modified_proj, demands=dem)
    mod_act = next(a for a in mod_report.actuators if a.actuator_id == m_act.id)
    assert mod_act.catalog_differs is True
    # Modified definition cannot claim catalog MET
    assert mod_act.status is FulfillmentStatus.SOURCING_NEEDED
    mod_line = next(pl for pl in mod_report.part_lines if pl.part_id == "motor-37d-12v-50-1")
    assert GapKind.CATALOG_MODIFIED in mod_line.gap_kinds
    assert CATALOG_DIFF_LABEL in mod_line.status_tags


def test_catalog_fit_excludes_combat_and_visual_only_parts_strictly():
    """Combat safety line: combat parts (`game_only`, launcher/projectile/armor) and `visual_only` are NEVER scored or suggested."""
    base = _load_example("Project.structural-skeleton.json")
    data = base.model_dump(mode="json")

    # Add a combat armor plate part (detected via ID pattern) and instantiate it
    plate_part = next(p for p in library_parts() if p.id == "plate").model_dump(mode="json")
    combat_part = {**plate_part, "id": "combat-armor-plate", "name": "Game Armor Plate"}
    data["design"]["parts"].append(combat_part)
    first_mat_id = data["design"]["materials"][0]["id"]
    data["design"]["instances"].append(
        {
            "id": "armor-1",
            "part": "combat-armor-plate",
            "material": first_mat_id,
            "parameters": [],
            "pose": {
                "badge": "declared",
                "source": {"ref": "test combat placement", "declared_by": "test"},
                "position": {"x": 0.0, "y": 0.0, "z": 1.0},
                "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
            },
        }
    )
    proj_with_combat = Project.model_validate(data)

    # Also pass a fake combat motor in catalog_parts to verify combat parts are NEVER offered as candidates
    combat_motor_dict = _make_stronger_catalog_motor().model_dump(mode="json")
    combat_motor_dict["id"] = "launcher-drive-motor"
    combat_motor_dict["name"] = "Launcher Drive"
    combat_motor = PartDef.model_validate(combat_motor_dict)

    report = evaluate_catalog_fulfillment(proj_with_combat, catalog_parts=[combat_motor])

    assert report.summary.excluded_combat_part_count == 1
    assert len(report.excluded_combat_parts) == 1
    exc = report.excluded_combat_parts[0]
    assert exc.part_id == "combat-armor-plate"
    assert exc.instance_ids == ("armor-1",)
    assert exc.exclusion_reason is ExclusionReason.COMBAT_GAME_ONLY
    assert exc.notice == COMBAT_EXCLUSION_NOTICE_KO
    assert COMBAT_EXCLUSION_NOTICE_KO in report.labels

    # Combat part MUST NOT appear in scored part lines, gaps, or any substitution candidate
    assert all(pl.part_id != "combat-armor-plate" for pl in report.part_lines)
    assert all(g.part_or_material_id != "combat-armor-plate" for g in report.gaps)
    for pl in report.part_lines:
        assert all(c.candidate_id != "launcher-drive-motor" for c in pl.candidates)

    # Also test HW-02a compatibility hooks (`export_policy="game_only"` and `export_policy="visual_only"`)
    # via helper check directly so forward compatibility with PolicyPartDef is guaranteed.
    from kinetra_engine.export.catalog_fulfillment import _is_combat_part, _is_visual_only_part

    fake_game_only = SimpleNamespace(id="generic-box", role=None, export_policy="game_only", snap_points=())
    fake_visual_only = SimpleNamespace(id="imported-glb", role=None, export_policy="visual_only", snap_points=())
    fake_exportable = SimpleNamespace(id="beam", role=None, export_policy="exportable", snap_points=())
    assert _is_combat_part(fake_game_only) is True  # type: ignore[arg-type]
    assert _is_visual_only_part(fake_visual_only) is True  # type: ignore[arg-type]
    assert _is_combat_part(fake_exportable) is False  # type: ignore[arg-type]
    assert _is_visual_only_part(fake_exportable) is False  # type: ignore[arg-type]


def test_catalog_fit_determinism_order_invariance_and_error_handling():
    """Permuted project collections yield byte-identical JSON; invalid inputs raise clean errors."""
    proj = _load_example("Project.drive-car.json")
    rev = _reverse_project_collections(proj)

    r1 = evaluate_catalog_fulfillment(proj, duration_s=0.04, seed=7)
    r2 = evaluate_catalog_fulfillment(rev, duration_s=0.04, seed=7)
    j1 = catalog_fulfillment_to_json(r1)
    j2 = catalog_fulfillment_to_json(r2)
    assert j1 == j2
    assert json.loads(j1)["auto_substituted"] is False

    # Custom declared margin factor changes margin badge to `declared`
    r_custom_margin = evaluate_catalog_fulfillment(proj, duration_s=0.04, seed=7, margin_factor=1.5)
    assert r_custom_margin.margin_factor == 1.5
    assert r_custom_margin.margin_badge is Badge.DECLARED

    # Invalid margin_factor rejected
    for bad in (0.0, -1.2, float("nan"), float("inf"), True):
        with pytest.raises(CatalogFulfillmentError):
            evaluate_catalog_fulfillment(proj, margin_factor=bad)  # type: ignore[arg-type]

    # Invalid margin_badge rejected
    with pytest.raises(CatalogFulfillmentError):
        evaluate_catalog_fulfillment(proj, margin_badge=Badge.SIM)

    # Incomplete project refused with ProjectIncomplete
    data = proj.model_dump(mode="json")
    data["design"]["parts"] = data["design"]["parts"][1:]
    incomplete = Project.model_validate(data)
    with pytest.raises(ProjectIncomplete):
        evaluate_catalog_fulfillment(incomplete)


def test_catalog_fit_empty_project_handled_cleanly():
    """Empty project produces a valid zero-line report without division-by-zero."""
    empty = _load_example("Project.empty.json")
    report = evaluate_catalog_fulfillment(empty)
    assert report.summary.total_part_lines == 0
    assert report.summary.part_line_fulfillment_ratio == 0.0
    assert report.summary.part_line_ratio_text == "0/0"
    assert report.summary.total_actuators == 0
    assert report.gaps == ()
    assert report.auto_substituted is False
