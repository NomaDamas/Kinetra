"""HW-07: electrical wiring harness extraction and validation from a `Project`.

Checks on the shipped example projects: power bus per battery, battery -> driver -> motor wires, stall-current fuse
sizing, AWG gauge selection (ampacity covers the fuse) and voltage drop, connector keying, `[추정]` / `[확인 필요]`
badges, honest reporting of what the project does not model (thruster valve, motor without supply), determinism, and
refusal of incomplete projects. No gravity or liquid density literal is used.
"""

from __future__ import annotations

import csv
import io
import json
import math
from pathlib import Path

import pytest

from kinetra_core import Badge, Project, ProjectIncomplete
from kinetra_engine.kit.bom import BADGE_ESTIMATE_TAG, BADGE_VERIFY_TAG, UNVERIFIED_KIT_LABEL
from kinetra_engine.kit.wiring import (
    AMPACITY_BY_AWG,
    CONNECTOR_CATALOG,
    FUSE_MARGIN,
    STANDARD_FUSE_RATINGS_A,
    IssueSeverity,
    NetKind,
    NodeKind,
    WiringError,
    awg_area_m2,
    extract_wiring_harness,
    select_connector_family,
    select_fuse_rating,
    validate_wiring_harness,
    wire_resistance_ohm,
    wiring_to_csv,
    wiring_to_json,
)

EXAMPLES = Path(__file__).resolve().parents[3] / "schemas" / "examples"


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


def spec_value(project: Project, part_id: str, name: str) -> float:
    part = next(p for p in project.design.parts if p.id == part_id)
    return next(s.value for s in part.specs if s.name == name)


@pytest.fixture(scope="module")
def drive():
    project = load("Project.drive-car.json")
    return project, extract_wiring_harness(project)


# --- power bus and connections -------------------------------------------------------------------------------


def test_drive_car_has_one_bus_from_battery_to_both_motors(drive):
    project, h = drive
    assert len(h.buses) == 1
    bus = h.buses[0]
    assert bus.battery_instance_id == "battery"
    assert bus.motor_instance_ids == ("motor-rl", "motor-rr")
    assert bus.nominal_voltage_v == spec_value(project, "battery-pack-4s", "nominal_voltage")
    stall = spec_value(project, "motor-37d-12v-50-1", "stall_current")
    overvolt = bus.nominal_voltage_v / spec_value(project, "motor-37d-12v-50-1", "rated_voltage")
    assert bus.stall_current_total_a == pytest.approx(2 * stall * overvolt, rel=1e-12)
    assert bus.peak_stall_power_w == pytest.approx(bus.stall_current_total_a * bus.nominal_voltage_v, rel=1e-12)


def test_battery_driver_motor_chain_per_motor(drive):
    _, h = drive
    kinds = {n.node_id: n.kind for n in h.nodes}
    for motor in ("motor-rl", "motor-rr"):
        feed = next(w for w in h.wires if w.wire_id == f"wire:{motor}:feed")
        lead = next(w for w in h.wires if w.wire_id == f"wire:{motor}:lead")
        assert feed.net is NetKind.POWER_FEED and lead.net is NetKind.MOTOR_LEAD
        assert kinds[feed.from_node] is NodeKind.BUS and kinds[feed.to_node] is NodeKind.DRIVER
        assert lead.from_node == feed.to_node and kinds[lead.to_node] is NodeKind.MOTOR
        ctrl = next(w for w in h.wires if w.wire_id == f"wire:{motor}:control")
        assert ctrl.net is NetKind.CONTROL_SIGNAL and kinds[ctrl.from_node] is NodeKind.CONTROLLER
    main = next(w for w in h.wires if w.net is NetKind.POWER_MAIN)
    assert kinds[main.from_node] is NodeKind.BATTERY and kinds[main.to_node] is NodeKind.BUS


def test_encoder_wire_exists_for_motor_with_encoder(drive):
    _, h = drive
    enc = [w for w in h.wires if w.net is NetKind.ENCODER_SIGNAL]
    assert {w.wire_id for w in enc} == {"wire:motor-rl:encoder", "wire:motor-rr:encoder"}
    assert all(w.conductors == 4 and w.fuse_id is None for w in enc)


def test_unmodeled_driver_and_controller_are_not_modeled_parts(drive):
    _, h = drive
    boards = [n for n in h.nodes if n.kind in (NodeKind.DRIVER, NodeKind.CONTROLLER, NodeKind.BUS)]
    assert boards and all(not n.modeled and n.part_id is None for n in boards)
    assert all(BADGE_ESTIMATE_TAG in n.status_tags and BADGE_VERIFY_TAG in n.status_tags for n in boards)
    modeled = [n for n in h.nodes if n.modeled]
    assert {n.kind for n in modeled} == {NodeKind.BATTERY, NodeKind.MOTOR}


# --- fuse sizing, gauge and voltage drop ----------------------------------------------------------------------


def test_branch_fuse_is_smallest_standard_rating_above_margin_times_stall(drive):
    _, h = drive
    for f in h.fuses:
        assert f.rating_a >= f.margin * f.basis_current_a
        smaller = [r for r in STANDARD_FUSE_RATINGS_A if r < f.rating_a]
        assert all(r < f.margin * f.basis_current_a for r in smaller)
    branch = next(f for f in h.fuses if f.fuse_id == "fuse:motor-rl:branch")
    assert branch.margin == FUSE_MARGIN
    main = next(f for f in h.fuses if f.fuse_id.endswith(":main"))
    assert main.rating_a >= branch.rating_a


def test_wire_ampacity_covers_its_fuse_and_voltage_drop_is_within_limit(drive):
    _, h = drive
    fuses = {f.fuse_id: f for f in h.fuses}
    power = [w for w in h.wires if w.fuse_id is not None]
    assert power
    for w in power:
        assert w.ampacity_a == AMPACITY_BY_AWG[w.awg] >= fuses[w.fuse_id].rating_a
        assert w.voltage_drop_fraction <= h.voltage_drop_limit_fraction
        assert w.voltage_drop_v == pytest.approx(w.design_current_a * w.round_trip_resistance_ohm, rel=1e-12)
        assert w.round_trip_resistance_ohm == pytest.approx(2 * wire_resistance_ohm(w.awg, w.length_m), rel=1e-12)


def test_awg_area_follows_the_awg_formula():
    # AWG 10 is 5.26 mm^2 and AWG 20 is 0.518 mm^2 in the usual tables; every 6 gauges halve the diameter (area / 4).
    assert awg_area_m2(10) * 1e6 == pytest.approx(5.26, rel=0.01)
    assert awg_area_m2(20) * 1e6 == pytest.approx(0.518, rel=0.01)
    assert awg_area_m2(16) == pytest.approx(awg_area_m2(10) / 4.0, rel=0.02)
    with pytest.raises(WiringError):
        awg_area_m2(1)


def test_select_helpers():
    assert select_fuse_rating(5.5) == 7.5 and select_fuse_rating(4.0, margin=1.0) == 5.0
    assert select_fuse_rating(1e6) is None
    assert select_connector_family(0.5) == CONNECTOR_CATALOG[0]
    assert select_connector_family(20.0).name == "XT60"
    assert select_connector_family(1e6) is None


def test_thick_gauge_is_chosen_when_voltage_drop_is_the_limit():
    tight = extract_wiring_harness(load("Project.drive-car.json"), voltage_drop_limit_fraction=1e-5)
    loose = extract_wiring_harness(load("Project.drive-car.json"))
    t = {w.wire_id: w for w in tight.wires if w.fuse_id}
    l = {w.wire_id: w for w in loose.wires if w.fuse_id}
    assert any(t[k].awg < l[k].awg for k in t)
    assert any(i.code == "voltage_drop_exceeds_limit" for i in tight.issues)
    assert not tight.ok and loose.ok


# --- connector keying ------------------------------------------------------------------------------------------


def test_power_connectors_are_polarized_keyed_and_rated_for_the_fuse(drive):
    _, h = drive
    fuses = {f.fuse_id: f for f in h.fuses}
    wires = {w.wire_id: w for w in h.wires}
    power = [c for c in h.connectors if c.net in (NetKind.POWER_MAIN, NetKind.MOTOR_LEAD)]
    assert power
    for c in power:
        assert c.polarized and c.keyed
        assert c.continuous_rating_a >= fuses[wires[c.wire_ids[0]].fuse_id].rating_a
    signal = [c for c in h.connectors if c.net in (NetKind.CONTROL_SIGNAL, NetKind.ENCODER_SIGNAL)]
    assert signal and all(c.keyed for c in signal)


def test_different_nets_never_share_a_mating_key(drive):
    _, h = drive
    nets_by_key: dict[str, set[NetKind]] = {}
    for c in h.connectors:
        nets_by_key.setdefault(c.mating_key, set()).add(c.net)
    assert all(len(v) == 1 for v in nets_by_key.values())
    assert not [i for i in h.issues if i.code == "connector_keying_collision"]


def test_validator_flags_broken_harnesses(drive):
    _, h = drive
    assert validate_wiring_harness(h) == ()

    # a power connector that is not keyed
    bad_conn = h.connectors[0].model_copy(update={"keyed": False, "net": NetKind.POWER_MAIN})
    assert any(i.code == "connector_not_keyed" for i in validate_wiring_harness(h.model_copy(update={"connectors": (bad_conn, *h.connectors[1:])})))

    # two nets on one mating key
    a, b = h.connectors[0], next(c for c in h.connectors if c.net is not h.connectors[0].net)
    clash = h.model_copy(update={"connectors": (a, b.model_copy(update={"mating_key": a.mating_key}))})
    assert any(i.code == "connector_keying_collision" for i in validate_wiring_harness(clash))

    # a fuse smaller than the stall current
    f = h.fuses[0]
    small = f.model_copy(update={"rating_a": STANDARD_FUSE_RATINGS_A[0]})
    broken = h.model_copy(update={"fuses": (small, *h.fuses[1:])})
    assert any(i.code == "fuse_below_stall_current" for i in validate_wiring_harness(broken))

    # a fuse larger than the wire ampacity
    huge = f.model_copy(update={"rating_a": STANDARD_FUSE_RATINGS_A[-1]})
    over = h.model_copy(update={"fuses": (huge, *h.fuses[1:])})
    assert any(i.code == "fuse_exceeds_wire_ampacity" for i in validate_wiring_harness(over))

    # an unfused power wire
    w = next(w for w in h.wires if w.fuse_id)
    unfused = h.model_copy(update={"wires": tuple(x.model_copy(update={"fuse_id": None}) if x.wire_id == w.wire_id else x for x in h.wires)})
    assert any(i.code == "wire_unfused" for i in validate_wiring_harness(unfused))

    # a wire without estimate badges
    naked = h.model_copy(update={"wires": tuple(x.model_copy(update={"status_tags": ()}) if x.wire_id == w.wire_id else x for x in h.wires)})
    assert any(i.code == "missing_estimate_badge" for i in validate_wiring_harness(naked))


# --- honesty -----------------------------------------------------------------------------------------------------


def test_every_derived_number_carries_estimate_and_verify_tags(drive):
    _, h = drive
    assert UNVERIFIED_KIT_LABEL in h.labels
    for item in (*h.wires, *h.fuses, *h.connectors, *h.buses):
        assert BADGE_ESTIMATE_TAG in item.status_tags and BADGE_VERIFY_TAG in item.status_tags
    for w in h.wires:
        assert Badge.ESTIMATE in w.input_badges
    assert any(BADGE_ESTIMATE_TAG in n and BADGE_VERIFY_TAG in n for n in h.notes)


def test_spec_badges_are_kept_on_the_bus(drive):
    _, h = drive
    bus = h.buses[0]
    assert Badge.CITE in bus.input_badges  # the motor stall current
    assert Badge.ESTIMATE in bus.input_badges  # the pack voltage is an estimate, plus our own derivations


def test_runtime_comes_from_battery_energy_and_continuous_power(drive):
    project, h = drive
    bus = h.buses[0]
    energy = spec_value(project, "battery-pack-4s", "energy_capacity")
    assert bus.battery_energy_j == energy
    assert bus.continuous_power_w == pytest.approx(bus.continuous_current_total_a * bus.nominal_voltage_v, rel=1e-12)
    assert bus.runtime_at_continuous_s == pytest.approx(energy / bus.continuous_power_w, rel=1e-12)
    assert bus.continuous_current_total_a < bus.stall_current_total_a


def test_thruster_valve_is_reported_unverified_not_invented(drive):
    _, h = drive
    issues = [i for i in h.issues if i.code == "thruster_valve_electrical_unspecified"]
    assert len(issues) == 1 and issues[0].severity is IssueSeverity.UNVERIFIED
    assert BADGE_VERIFY_TAG in issues[0].message
    assert not any("thruster" in w.wire_id for w in h.wires)


def test_overvoltage_motor_gets_a_warning_and_duty_limit(drive):
    _, h = drive
    warn = [i for i in h.issues if i.code == "motor_overvoltage"]
    assert len(warn) == 2 and all(i.severity is IssueSeverity.WARNING for i in warn)
    assert h.ok


def test_motor_without_supply_gets_no_bus_and_a_warning():
    h = extract_wiring_harness(load("Project.four-wheel-car.json"))
    assert h.buses == () and h.wires == () and h.fuses == () and h.connectors == ()
    assert {i.code for i in h.issues} == {"motor_without_supply"}
    assert len([i for i in h.issues if i.code == "motor_without_supply"]) == 2


def test_thruster_only_and_empty_projects_have_no_wiring():
    rocket = extract_wiring_harness(load("Project.rocket-car-skeleton.json"))
    assert rocket.buses == () and rocket.wires == ()
    assert [i.code for i in rocket.issues] == ["thruster_valve_electrical_unspecified"]
    empty = extract_wiring_harness(load("Project.empty.json"))
    assert empty.nodes == () and empty.issues == () and empty.ok


def test_missing_stall_current_is_an_error_not_a_guess():
    data = load("Project.drive-car.json").model_dump(mode="json")
    for part in data["design"]["parts"]:
        part["specs"] = [s for s in part["specs"] if s["name"] != "stall_current"]
    h = extract_wiring_harness(Project.model_validate(data))
    assert not h.ok
    assert {i.code for i in h.issues if i.severity is IssueSeverity.ERROR} == {"motor_stall_current_missing"}
    assert h.wires == ()


def test_bad_arguments_are_refused():
    project = load("Project.drive-car.json")
    with pytest.raises(WiringError):
        extract_wiring_harness(project, fuse_margin=0.5)
    with pytest.raises(WiringError):
        extract_wiring_harness(project, voltage_drop_limit_fraction=0.0)
    with pytest.raises(WiringError):
        extract_wiring_harness(project, voltage_drop_limit_fraction=1.5)


def test_incomplete_project_is_refused():
    data = load("Project.drive-car.json").model_dump(mode="json")
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != "motor-37d-12v-50-1"]
    with pytest.raises(ProjectIncomplete):
        extract_wiring_harness(Project.model_validate(data))


# --- determinism and serialization -------------------------------------------------------------------------------


def test_output_is_order_independent_and_byte_identical():
    project = load("Project.drive-car.json")
    a, b = extract_wiring_harness(project), extract_wiring_harness(reversed_project(project))
    assert a == b
    assert wiring_to_json(a) == wiring_to_json(b)
    assert wiring_to_csv(a) == wiring_to_csv(b)


def test_json_and_csv_round_trip_the_wires(drive):
    _, h = drive
    payload = json.loads(wiring_to_json(h))
    assert payload["schema_version"] == h.schema_version and len(payload["wires"]) == len(h.wires)
    rows = list(csv.DictReader(io.StringIO(wiring_to_csv(h))))
    assert [r["wire_id"] for r in rows] == [w.wire_id for w in h.wires]
    feed = next(r for r in rows if r["wire_id"] == "wire:motor-rl:feed")
    assert feed["fuse_id"] == "fuse:motor-rl:branch" and BADGE_ESTIMATE_TAG in feed["status_tags"]
    assert math.isfinite(float(feed["voltage_drop_fraction"]))
