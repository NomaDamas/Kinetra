"""K-01: deterministic kit BOM and honest kit cost breakdown from a `Project`.

Checks on the shipped example projects: mass conservation (BOM mass == `assembly_mass`), part counts, material mass
rows, actuator / fastener / sensor extraction, order-independence (byte-identical JSON and CSV), refusal of incomplete
projects, and the pricing rule: no price is ever invented, only `cite` quotes with a locator or url enter the cited
subtotal, and estimate / declared / default quotes stay out of it.
"""

from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import Badge, Project, ProjectIncomplete
from kinetra_engine.kit import (
    ALL_PRICED_ONLY_RULE,
    BADGE_ESTIMATE_TAG,
    BADGE_VERIFY_TAG,
    NO_PRICE_LABEL,
    UNVERIFIED_KIT_LABEL,
    BomError,
    CostBadge,
    CostBasis,
    CostQuote,
    bom_to_csv,
    bom_to_json,
    extract_kit_bom,
)
from kinetra_engine.parts import assembly_mass

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"
CITED = {"ref": "K-01 test quote sheet (fixture, not a vendor price)", "locator": "row 1", "url": "https://example.com/quote"}
NOTE = {"ref": "K-01 test: a guess by the test author"}


def load(name: str) -> Project:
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


def quote(kind: str, target: str, cost: float, badge: str = "cite", **kw) -> CostQuote:
    source = CITED if badge == "cite" else NOTE
    if badge == "declared":
        source = {**NOTE, "declared_by": "k01-test"}
    basis = "per_kg" if kind == "material" else "per_unit"
    return CostQuote.model_validate(
        {"target_kind": kind, "target_id": target, "unit_cost": cost, "badge": badge, "source": source, "basis": basis, **kw}
    )


@pytest.fixture(scope="module", params=["Project.four-wheel-car.json", "Project.drive-car.json", "Project.rocket-car-skeleton.json", "Project.structural-skeleton.json"])
def example(request):
    project = load(request.param)
    return project, extract_kit_bom(project)


# --- mass and counts ---------------------------------------------------------------------------------------


def test_kit_bom_mass_equals_project_assembly_mass(example):
    project, bom = example
    total = assembly_mass(project.design).total.value
    assert bom.dry_mass_total_kg == total
    assert math.fsum(p.total_dry_mass_kg for p in bom.parts) == pytest.approx(total, rel=1e-12)
    assert bom.material_derived_mass_kg + bom.declared_mass_total_kg == pytest.approx(total, rel=1e-12)


def test_kit_bom_part_counts_cover_every_instance_once(example):
    project, bom = example
    assert bom.total_instance_count == len(project.design.instances)
    assert sum(p.quantity for p in bom.parts) == len(project.design.instances)
    ids = [i for p in bom.parts for i in p.instance_ids]
    assert sorted(ids) == sorted(i.id for i in project.design.instances)
    assert all(p.quantity == len(p.instance_ids) for p in bom.parts)
    assert bom.joint_count == len(project.design.joints)
    assert bom.actuator_count == len(project.design.actuators)


def test_kit_bom_material_rows_sum_to_material_mass(example):
    project, bom = example
    assert math.fsum(m.total_mass_kg for m in bom.materials) == pytest.approx(bom.material_derived_mass_kg, rel=1e-12)
    known = {m.id for m in project.design.materials}
    assert {m.material_id for m in bom.materials} <= known
    for row in bom.materials:
        assert row.total_mass_kg == pytest.approx(row.density_kg_m3 * row.total_volume_m3, rel=1e-9)


def test_kit_bom_four_wheel_car_lines():
    bom = extract_kit_bom(load("Project.four-wheel-car.json"))
    assert bom.total_instance_count == 7
    wheels = [p for p in bom.parts if p.role is not None and p.role.value == "wheel"]
    assert sum(p.quantity for p in wheels) == 4
    assert {a.kind for a in bom.actuators} == {"motor"}
    assert len(bom.actuators) == 2


def test_kit_bom_wet_mass_adds_tank_capacity_only():
    bom = extract_kit_bom(load("Project.drive-car.json"))
    assert bom.propellant_mass_total_kg > 0.0
    assert bom.wet_mass_total_kg == pytest.approx(bom.dry_mass_total_kg + bom.propellant_mass_total_kg, rel=1e-12)
    tank_lines = [p for p in bom.parts if p.propellant_capacity_total_kg > 0.0]
    assert tank_lines and all(p.role is not None and p.role.value == "tank" for p in tank_lines)
    no_tank = extract_kit_bom(load("Project.four-wheel-car.json"))
    assert no_tank.wet_mass_total_kg == no_tank.dry_mass_total_kg


def test_kit_bom_empty_project_is_empty_and_unpriced():
    bom = extract_kit_bom(load("Project.empty.json"))
    assert bom.total_instance_count == 0 and bom.parts == () and bom.dry_mass_total_kg == 0.0
    assert bom.cost.total_line_count == 0 and bom.cost.cited_subtotal is None


def test_kit_bom_identical_instances_share_one_line():
    bom = extract_kit_bom(load("Project.four-wheel-car.json"))
    multi = [p for p in bom.parts if p.quantity > 1]
    assert multi
    for line in multi:
        assert line.total_dry_mass_kg == pytest.approx(line.unit_dry_mass_kg * line.quantity, rel=1e-12)


# --- actuators, fasteners, sensors ---------------------------------------------------------------------------


def test_kit_bom_actuators_carry_specs_and_supply():
    bom = extract_kit_bom(load("Project.drive-car.json"))
    kinds = {a.kind for a in bom.actuators}
    assert kinds == {"motor", "thruster"}
    for a in bom.actuators:
        assert a.badges and a.status_tags
        if a.kind == "motor":
            assert a.rated_voltage_v is not None and a.joint_id is not None
        else:
            assert a.rated_thrust_n is not None and a.propellant_flow_kg_s is not None
            assert a.supply_instance_id is not None and a.supply_capacity_unit is not None


def test_kit_bom_fasteners_are_estimates_and_never_add_mass(example):
    project, bom = example
    by_kind = {}
    for j in project.design.joints:
        by_kind.setdefault(j.kind, []).append(j.id)
    assert {f.joint_kind for f in bom.fasteners} == set(by_kind)
    for f in bom.fasteners:
        assert f.badge is Badge.ESTIMATE
        assert BADGE_ESTIMATE_TAG in f.status_tags and BADGE_VERIFY_TAG in f.status_tags
        assert f.joint_count == len(by_kind[f.joint_kind])
    assert bom.dry_mass_total_kg == assembly_mass(project.design).total.value


def test_kit_bom_sensors_are_flagged_for_verification():
    bom = extract_kit_bom(load("Project.drive-car.json"))
    kinds = {s.sensor_kind for s in bom.sensors}
    assert "rotary_encoder" in kinds and "imu_telemetry" in kinds and "voltage_current_sensor" in kinds
    for s in bom.sensors:
        assert BADGE_VERIFY_TAG in s.status_tags
        assert s.badge in (Badge.ESTIMATE, Badge.CITE, Badge.DECLARED, Badge.DEFAULT)


def test_kit_bom_can_leave_out_fastener_and_sensor_inference():
    bom = extract_kit_bom(load("Project.drive-car.json"), include_fastener_estimates=False, include_sensor_inference=False)
    assert bom.fasteners == () and bom.sensors == ()
    assert all(not line.target_id.startswith(("fastener-", "sensor-")) for line in bom.cost.lines)


# --- provenance and catalog status ---------------------------------------------------------------------------


def test_kit_bom_part_lines_keep_badges_and_library_status(example):
    _, bom = example
    for line in bom.parts:
        assert line.input_badges and line.weakest_badge in line.input_badges
        assert line.part_definition_hash
        assert line.in_shipped_library or "사용자 정의 부품" in line.status_tags
    for row in bom.materials:
        assert row.density_source_ref
        assert row.in_material_catalog or BADGE_VERIFY_TAG in row.status_tags


def test_kit_bom_marks_weak_input_badges_with_verify_tag():
    bom = extract_kit_bom(load("Project.drive-car.json"))
    weak = [p for p in bom.parts if p.weakest_badge in (Badge.ESTIMATE, Badge.DECLARED, Badge.DEFAULT)]
    assert weak
    assert all(BADGE_VERIFY_TAG in p.status_tags for p in weak)


# --- determinism -----------------------------------------------------------------------------------------------


def test_kit_bom_json_and_csv_are_order_independent(example):
    project, bom = example
    other = extract_kit_bom(reversed_project(project))
    assert bom == other
    assert bom_to_json(bom) == bom_to_json(other)
    assert bom_to_csv(bom) == bom_to_csv(other)


def test_kit_bom_is_repeatable_and_json_round_trips(example):
    project, bom = example
    again = extract_kit_bom(project)
    assert bom_to_json(bom) == bom_to_json(again)
    data = json.loads(bom_to_json(bom))
    assert data["project_hash"] == bom.project_hash
    assert data["dry_mass_total_kg"] == bom.dry_mass_total_kg
    assert data["schema_version"] == bom.schema_version


def test_kit_bom_csv_has_one_row_per_line_and_a_total(example):
    _, bom = example
    rows = list(csv.reader(io.StringIO(bom_to_csv(bom))))
    header, body = rows[0], rows[1:]
    assert header[0] == "section"
    sections = [r[0] for r in body]
    assert sections.count("part") == len(bom.parts)
    assert sections.count("material") == len(bom.materials)
    assert sections.count("fastener") == len(bom.fasteners)
    assert sections.count("sensor") == len(bom.sensors)
    assert sections[-1] == "TOTAL" and UNVERIFIED_KIT_LABEL in body[-1][15]


# --- the pricing rule ----------------------------------------------------------------------------------------


def test_kit_cost_without_quotes_invents_no_price(example):
    _, bom = example
    cost = bom.cost
    assert cost.cited_subtotal is None and cost.estimated_or_declared_subtotal is None and cost.combined_non_binding_total is None
    assert cost.unpriced_line_count == cost.total_line_count and cost.cited_line_count == 0
    assert not cost.all_lines_cited
    for line in cost.lines:
        assert line.cost_badge is CostBadge.UNPRICED
        assert line.unit_cost is None and line.extended_cost is None and line.currency is None
        assert not line.included_in_cited_total
        assert NO_PRICE_LABEL in line.status_tags and BADGE_VERIFY_TAG in line.status_tags
    assert ALL_PRICED_ONLY_RULE in bom.labels and UNVERIFIED_KIT_LABEL in bom.labels
    assert any(BADGE_VERIFY_TAG in n for n in bom.notes)


def test_kit_cost_sums_only_cited_quotes():
    project = load("Project.four-wheel-car.json")
    bom = extract_kit_bom(project)
    wheel = next(p for p in bom.parts if p.role is not None and p.role.value == "wheel")
    plate = next(p for p in bom.parts if p.role is None)
    quotes = [
        quote("part", wheel.part_id, 12.5),
        quote("part", plate.part_id, 40.0, badge="estimate"),
    ]
    priced = extract_kit_bom(project, quotes=quotes)
    cost = priced.cost
    assert cost.cited_subtotal == pytest.approx(12.5 * wheel.quantity)
    assert cost.estimated_or_declared_subtotal == pytest.approx(40.0 * plate.quantity)
    assert cost.combined_non_binding_total == pytest.approx(12.5 * wheel.quantity + 40.0 * plate.quantity)
    assert cost.cited_line_count == 1 and cost.estimated_or_declared_line_count == 1
    assert cost.unpriced_line_count == cost.total_line_count - 2
    assert not cost.all_lines_cited
    est = next(l for l in cost.lines if l.target_id == plate.part_id and l.target_kind == "part")
    assert est.cost_badge is CostBadge.ESTIMATE and not est.included_in_cited_total
    assert BADGE_ESTIMATE_TAG in est.status_tags and BADGE_VERIFY_TAG in est.status_tags
    cited = next(l for l in cost.lines if l.target_id == wheel.part_id and l.target_kind == "part")
    assert cited.cost_badge is CostBadge.CITED and cited.included_in_cited_total
    assert cited.source_url == CITED["url"] and cited.source_locator == CITED["locator"]


@pytest.mark.parametrize("badge", ["declared", "default"])
def test_kit_cost_keeps_declared_and_default_quotes_out_of_the_cited_total(badge):
    project = load("Project.four-wheel-car.json")
    bom = extract_kit_bom(project)
    first = bom.parts[0]
    cost = extract_kit_bom(project, quotes=[quote("part", first.part_id, 3.0, badge=badge)]).cost
    assert cost.cited_subtotal is None
    assert cost.estimated_or_declared_subtotal == pytest.approx(3.0 * first.quantity)
    assert cost.cited_line_count == 0 and cost.estimated_or_declared_line_count == 1


def test_kit_cost_all_lines_cited_only_when_every_line_has_a_cited_quote():
    project = load("Project.structural-skeleton.json")
    bom = extract_kit_bom(project, include_fastener_estimates=False, include_sensor_inference=False)
    quotes = [quote("part", pid, 2.0) for pid in sorted({p.part_id for p in bom.parts})]
    quotes += [quote("material", m.material_id, 5.0) for m in bom.materials]
    cost = extract_kit_bom(project, quotes=quotes, include_fastener_estimates=False, include_sensor_inference=False).cost
    assert cost.all_lines_cited and cost.unpriced_line_count == 0
    # one quote per part id prices every line of that part
    expected = math.fsum(2.0 * p.quantity for p in bom.parts) + math.fsum(5.0 * m.total_mass_kg for m in bom.materials)
    assert cost.cited_subtotal == pytest.approx(expected, rel=1e-12)


def test_kit_cost_material_quote_is_priced_per_kg_of_bom_mass():
    project = load("Project.structural-skeleton.json")
    bom = extract_kit_bom(project)
    mat = bom.materials[0]
    cost = extract_kit_bom(project, quotes=[quote("material", mat.material_id, 7.0)]).cost
    line = next(l for l in cost.lines if l.target_kind == "material" and l.target_id == mat.material_id)
    assert line.quantity == mat.total_mass_kg and line.quantity_unit == "kg" and line.basis is CostBasis.PER_KG
    assert line.extended_cost == pytest.approx(7.0 * mat.total_mass_kg)


def test_kit_cost_cited_fastener_price_does_not_claim_a_cited_total():
    """A fastener's count is an estimate, so even a cited unit price cannot make its line a cited total."""
    project = load("Project.four-wheel-car.json")
    fastener = extract_kit_bom(project).fasteners[0]
    cost = extract_kit_bom(project, quotes=[quote("fastener", fastener.fastener_id, 0.5)]).cost
    line = next(l for l in cost.lines if l.target_id == fastener.fastener_id)
    assert line.cost_badge is CostBadge.ESTIMATE and not line.included_in_cited_total
    assert cost.cited_subtotal is None
    assert cost.estimated_or_declared_subtotal == pytest.approx(0.5 * fastener.estimated_quantity)


def test_kit_cost_cited_price_of_an_estimated_sensor_is_not_a_cited_total():
    project = load("Project.drive-car.json")
    sensor = next(s for s in extract_kit_bom(project).sensors if s.badge is Badge.ESTIMATE)
    cost = extract_kit_bom(project, quotes=[quote("sensor", sensor.sensor_id, 9.0)]).cost
    line = next(l for l in cost.lines if l.target_id == sensor.sensor_id)
    assert not line.included_in_cited_total and cost.cited_subtotal is None


def test_kit_cost_a_zero_price_is_a_price_but_a_missing_one_is_not():
    project = load("Project.four-wheel-car.json")
    first = extract_kit_bom(project).parts[0]
    cost = extract_kit_bom(project, quotes=[quote("part", first.part_id, 0.0)]).cost
    assert cost.cited_subtotal == 0.0 and cost.cited_line_count == 1
    assert cost.unpriced_line_count == cost.total_line_count - 1


# --- quote validation ------------------------------------------------------------------------------------------


def test_kit_quote_rejects_simulated_prices():
    with pytest.raises(ValidationError, match="sim"):
        CostQuote.model_validate({"target_kind": "part", "target_id": "x", "unit_cost": 1.0, "badge": "sim", "source": NOTE})


def test_kit_quote_cited_price_needs_a_locator_or_url():
    with pytest.raises(ValidationError, match="locator or source.url"):
        CostQuote.model_validate(
            {"target_kind": "part", "target_id": "x", "unit_cost": 1.0, "badge": "cite", "source": {"ref": "a vendor catalog"}}
        )


@pytest.mark.parametrize("ref", ["TBD", "n/a", "unknown", "출처 없음"])
def test_kit_quote_rejects_placeholder_sources(ref):
    with pytest.raises(ValidationError):
        CostQuote.model_validate(
            {"target_kind": "part", "target_id": "x", "unit_cost": 1.0, "badge": "estimate", "source": {"ref": ref}}
        )


@pytest.mark.parametrize("cost", [-1.0, float("nan"), float("inf")])
def test_kit_quote_rejects_negative_and_non_finite_prices(cost):
    with pytest.raises(ValidationError):
        quote("part", "x", cost)


def test_kit_quote_basis_must_match_target_kind():
    with pytest.raises(ValidationError, match="per_kg"):
        CostQuote.model_validate(
            {"target_kind": "material", "target_id": "m", "unit_cost": 1.0, "badge": "cite", "source": CITED, "basis": "per_unit"}
        )
    with pytest.raises(ValidationError, match="per_unit"):
        CostQuote.model_validate(
            {"target_kind": "part", "target_id": "p", "unit_cost": 1.0, "badge": "cite", "source": CITED, "basis": "per_kg"}
        )


def test_kit_quote_rejects_unknown_target_kind_and_bad_currency():
    with pytest.raises(ValidationError):
        quote("battery", "x", 1.0)
    with pytest.raises(ValidationError):
        quote("part", "x", 1.0, currency="usd")


def test_kit_cost_refuses_duplicate_and_mixed_currency_quotes():
    project = load("Project.four-wheel-car.json")
    first = extract_kit_bom(project).parts[0]
    with pytest.raises(BomError, match="duplicate"):
        extract_kit_bom(project, quotes=[quote("part", first.part_id, 1.0), quote("part", first.part_id, 2.0)])
    other = extract_kit_bom(project).parts[1]
    with pytest.raises(BomError, match="currencies"):
        extract_kit_bom(project, quotes=[quote("part", first.part_id, 1.0), quote("part", other.part_id, 2.0, currency="KRW")])


def test_kit_cost_currency_follows_the_quotes():
    project = load("Project.four-wheel-car.json")
    first = extract_kit_bom(project).parts[0]
    cost = extract_kit_bom(project, quotes=[quote("part", first.part_id, 1500.0, currency="KRW")]).cost
    assert cost.currency == "KRW"
    assert next(l for l in cost.lines if l.currency).currency == "KRW"


# --- refusal -----------------------------------------------------------------------------------------------------


def test_kit_bom_refuses_a_project_with_a_missing_definition():
    data = load("Project.four-wheel-car.json").model_dump(mode="json")
    victim = data["design"]["instances"][0]["part"]
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != victim]
    # joints and actuators may reference snap points of the removed part; the placeholder keeps them (C-06)
    project = Project.model_validate(data)
    with pytest.raises(ProjectIncomplete):
        extract_kit_bom(project)
