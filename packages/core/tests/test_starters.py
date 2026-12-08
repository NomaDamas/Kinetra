"""L-03 starter projects (`data/starters/*.json` + `kinetra_core.starters`, issue #186).

Verifies:
1. All three canonical starter JSON files (`four-wheel-car`, `rocket-car`, `floating-boat`) exist in
   `data/starters/`, validate cleanly against `StarterProjectBundle`, `Project`, and the exported
   `schemas/Project.schema.json` JSON Schema, and pass `check_world_references` + `check_placement`.
2. V5 provenance & V1 honesty:
   - Every physical value / provenance node in every starter JSON carries a valid V5 `badge` + non-placeholder
     `source` (`cite` nodes carry `locator` or `url`; `declared` nodes carry `declared_by` / `declared_at`).
   - Catalog materials (`al6061-t6`, `cfrp-8552-as4-pw`, `pom-delrin-150`) match `load_material_catalog()`
     by canonical definition hash (no forged catalog constants).
   - `is_verdict` is always `False` (V1).
   - No planet constant (`gravity`, `atmosphere_density`, `ground_friction`, `insolation`) is stored in
     starter `world` or `assumptions`.
3. Deterministic replay bindings & 3 x 3 planet retargeting (`earth`, `mars`, `moon`):
   - `replay.project_hash`, `replay.definitions`, and `replay.planet_project_hashes` match freshly
     computed canonical hashes and round-trip through `dump_project` / `parse_project`.
   - Every starter's bound assumptions apply cleanly via `apply_assumption_values` across their bounds.
   - Tampering with any hash, planet, filename, or duplicate key is explicitly rejected.
   - `starters.py` contains zero hardcoded gravity or liquid density literals.
"""

from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from kinetra_core import (
    BODY_IDS,
    PLANET_CONSTANT_NAMES,
    Badge,
    Project,
    apply_assumption_values,
    canonical_order,
    check_placement,
    check_world_references,
    definition_hash,
    dump_project,
    load_bodies,
    load_liquid,
    load_material_catalog,
    parse_project,
    project_hash,
    require_complete,
)
from kinetra_core.starters import (
    STARTER_IDS,
    STARTER_SCHEMA_VERSION,
    STARTERS_DIR,
    ReplayBinding,
    StarterProjectBundle,
    build_replay_binding,
    compute_definition_hashes,
    compute_planet_project_hashes,
    iter_provenance_nodes,
    list_starter_ids,
    load_starter,
    load_starter_project,
    load_starters,
    project_for_planet,
)
from test_bodies import scan_for_gravity_literals
from test_liquids import scan_for_liquid_density_literals

REPO = Path(__file__).resolve().parents[3]
PROJECT_SCHEMA_PATH = REPO / "schemas" / "Project.schema.json"


def _raw_starter(starter_id: str) -> dict:
    return json.loads((STARTERS_DIR / f"{starter_id}.json").read_text(encoding="utf-8"))


def _project_schema_validator() -> Draft202012Validator:
    schema = json.loads(PROJECT_SCHEMA_PATH.read_text(encoding="utf-8"))
    Draft202012Validator.check_schema(schema)
    return Draft202012Validator(schema)


# --- 1. Catalog presence & schema validation -----------------------------------------------------------------


def test_starters_all_three_canonical_files_exist_and_load():
    assert list_starter_ids() == STARTER_IDS == ("four-wheel-car", "rocket-car", "floating-boat")
    assert sorted(p.name for p in STARTERS_DIR.glob("*.json")) == [
        "floating-boat.json",
        "four-wheel-car.json",
        "rocket-car.json",
    ]
    starters = load_starters()
    assert tuple(starters.keys()) == STARTER_IDS
    for sid, bundle in starters.items():
        assert isinstance(bundle, StarterProjectBundle)
        assert bundle.schema_version == STARTER_SCHEMA_VERSION
        assert bundle.starter_id == sid
        assert bundle.is_verdict is False
        assert bundle.supported_planets == BODY_IDS
        assert bundle.default_planet in BODY_IDS
        assert bundle.project.world.planet == bundle.default_planet


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_validate_against_exported_project_json_schema_and_core_gates(starter_id: str):
    validator = _project_schema_validator()
    raw = _raw_starter(starter_id)
    errors = list(validator.iter_errors(raw["project"]))
    assert errors == [], [e.message for e in errors]

    bundle = load_starter(starter_id)
    project = bundle.project
    require_complete(project, "compile")
    require_complete(project, "run")
    check_world_references(
        project.world,
        planets=load_bodies(),
        materials=(m.id for m in project.design.materials),
    )
    assert check_placement(project) == ()


def test_starters_unknown_id_raises_key_error():
    with pytest.raises(KeyError, match="unknown starter"):
        load_starter("nonexistent-starter")


# --- 2. V5 provenance, catalog integrity, and no planet constants --------------------------------------------


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_every_provenance_node_carries_valid_v5_badge_and_source(starter_id: str):
    raw = _raw_starter(starter_id)
    nodes = iter_provenance_nodes(raw)
    assert len(nodes) > 5, f"{starter_id} expected provenance-bearing fields"

    allowed_badges = {Badge.CITE.value, Badge.DEFAULT.value, Badge.DECLARED.value, Badge.ESTIMATE.value}
    for path, node in nodes:
        badge = node["badge"]
        source = node["source"]
        assert badge in allowed_badges, (starter_id, path, badge)
        assert isinstance(source, dict) and source.get("ref"), (starter_id, path)
        if badge == Badge.CITE.value:
            assert source.get("locator") or source.get("url"), (starter_id, path)
        if badge == Badge.DECLARED.value:
            assert source.get("declared_by") and source.get("declared_at"), (starter_id, path)


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_embedded_catalog_materials_match_material_catalog_exact_hash(starter_id: str):
    catalog = load_material_catalog()
    catalog_by_id = {entry.material.id: entry.material for entry in catalog.entries}
    project = load_starter_project(starter_id)
    for material in project.design.materials:
        if material.id in catalog_by_id:
            assert definition_hash(material) == definition_hash(catalog_by_id[material.id]), (
                starter_id,
                material.id,
            )


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_never_store_planet_constants_in_world_or_assumptions(starter_id: str):
    raw = _raw_starter(starter_id)
    assert PLANET_CONSTANT_NAMES.isdisjoint(raw["project"]["world"].keys())
    assumption_keys = {a["key"] for a in raw["project"]["assumptions"]["assumptions"]}
    assert PLANET_CONSTANT_NAMES.isdisjoint(assumption_keys)


def test_starters_floating_boat_hull_density_is_buoyant_against_seawater_reference():
    seawater_rho = load_liquid("seawater").density.value
    boat = load_starter_project("floating-boat", planet="earth")
    hull_mat = next(m for m in boat.design.materials if m.id == "marine-composite-hull")
    ratio = hull_mat.density.value / seawater_rho
    assert 0.3 < ratio < 0.7


# --- 3. Deterministic replay bindings & 3 x 3 planet retargeting --------------------------------------------


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_replay_bindings_match_canonical_hashes_and_projectfile_roundtrip(starter_id: str):
    bundle = load_starter(starter_id)
    project = bundle.project

    # Stored project is already in canonical order and matches replay bindings
    assert project == canonical_order(project)
    assert bundle.replay.project_hash == project_hash(project)
    assert bundle.replay.definitions == compute_definition_hashes(project)
    assert bundle.replay.planet_project_hashes == compute_planet_project_hashes(project)
    assert bundle.replay == build_replay_binding(
        project,
        default_seed=bundle.replay.default_seed,
        default_duration_s=bundle.replay.default_duration_s,
        default_timestep_s=bundle.replay.default_timestep_s,
    )

    # Round-trip through canonical ProjectFile envelope (.kinetra.json format)
    pf = parse_project(dump_project(project))
    assert pf.project_hash == bundle.replay.project_hash
    assert pf.project == project


@pytest.mark.parametrize("starter_id", STARTER_IDS)
@pytest.mark.parametrize("planet", BODY_IDS)
def test_starters_open_and_bind_deterministically_on_every_planet(starter_id: str, planet: str):
    bundle = load_starter(starter_id)
    retargeted = load_starter_project(starter_id, planet=planet)

    assert retargeted.world.planet == planet
    assert project_hash(retargeted) == bundle.replay.planet_project_hashes[planet]
    assert check_placement(retargeted) == ()
    require_complete(retargeted, "compile")
    require_complete(retargeted, "run")

    # Repeated retargeting is deterministic and matches project_for_planet directly
    assert project_for_planet(bundle.project, planet) == retargeted
    assert dump_project(retargeted) == dump_project(load_starter_project(starter_id, planet=planet))


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_distinct_planets_produce_distinct_canonical_hashes(starter_id: str):
    bundle = load_starter(starter_id)
    hashes = list(bundle.replay.planet_project_hashes.values())
    assert len(set(hashes)) == len(BODY_IDS) == 3


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_starters_bound_assumptions_apply_cleanly_at_nominal_and_bounds(starter_id: str):
    project = load_starter_project(starter_id)
    bound = [a for a in project.assumptions.assumptions if a.binding is not None]
    assert len(bound) >= 1

    nominal_values = {a.key: a.value.value for a in bound}
    applied_nominal = apply_assumption_values(project, nominal_values)
    assert isinstance(applied_nominal, Project)
    assert check_placement(applied_nominal) == ()

    low_values = {
        a.key: a.distribution.low if a.distribution.kind == "uniform" else a.value.value for a in bound
    }
    high_values = {
        a.key: a.distribution.high if a.distribution.kind == "uniform" else a.value.value for a in bound
    }
    assert isinstance(apply_assumption_values(project, low_values), Project)
    assert isinstance(apply_assumption_values(project, high_values), Project)


# --- 4. Negative / tamper validation -------------------------------------------------------------------------


def test_starters_reject_tampered_replay_hash_and_filename_mismatch(tmp_path: Path):
    raw = _raw_starter("four-wheel-car")

    # Tampered replay.project_hash must fail validation
    bad_hash = copy.deepcopy(raw)
    bad_hash["replay"]["project_hash"] = "sha256:" + "0" * 64
    with pytest.raises(ValidationError, match="replay.project_hash mismatch"):
        StarterProjectBundle.model_validate(bad_hash)

    # Tampered planet hash must fail validation
    bad_planet_hash = copy.deepcopy(raw)
    bad_planet_hash["replay"]["planet_project_hashes"]["mars"] = "sha256:" + "f" * 64
    with pytest.raises(ValidationError, match="replay.planet_project_hashes mismatch"):
        StarterProjectBundle.model_validate(bad_planet_hash)

    # Mismatched filename must fail loader check
    wrong_file = tmp_path / "wrong-name.json"
    wrong_file.write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ValueError, match="must match file name"):
        load_starter("wrong-name", directory=tmp_path)

    # Unknown planet retargeting must fail
    with pytest.raises(KeyError, match="unknown planet"):
        load_starter_project("four-wheel-car", planet="jupiter")


def test_starters_reject_duplicate_json_keys_and_sim_badge(tmp_path: Path):
    dup = tmp_path / "dup.json"
    dup.write_text('{"a": 1, "a": 2}', encoding="utf-8")
    with pytest.raises(ValueError, match="duplicate JSON key"):
        load_starter("dup", directory=tmp_path)

    raw = _raw_starter("rocket-car")
    raw["badge"] = "sim"
    raw["source"]["declared_by"] = None
    raw["source"]["declared_at"] = None
    with pytest.raises(ValidationError, match="starter provenance badge"):
        StarterProjectBundle.model_validate(raw)


def test_starters_no_gravity_or_liquid_density_literals_introduced():
    assert scan_for_gravity_literals(REPO) == []
    assert scan_for_liquid_density_literals(REPO) == []
