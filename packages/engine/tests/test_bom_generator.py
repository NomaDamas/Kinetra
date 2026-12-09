"""HW-01a (#344): Deterministic BOM generator tests (`-k bom`).

Verifies:
1. All three canonical S1 starter projects (`four-wheel-car`, `rocket-car`, `floating-boat`):
   - BOM mass sum == `assembly_mass(project.design).total.value` (`Project` total mass).
   - Every instance is accounted for with quantity, material, mass, parameters/specs, V5 sources, and value badges.
2. Separate grouping of `사용자 선언` / `추정` lines (`declared_or_estimate_lines`) and `"조달 필요"` lines
   (`procurement_needed_lines`), plus catalog fulfillment ratio (`catalog_fulfillment`).
3. Honest V5 pricing without fabrication:
   - Default (no quotes): every line is `"가격 없음"`, `cited_total is None`.
   - Only `Badge.CITE` quotes enter `cited_total`; `declared`/`estimate`/`default` quotes stay excluded and lines
     remain `"가격 없음"` for cited totals; `Badge.SIM` quotes are rejected.
4. Imported GLB visual meshes:
   - Both `VisualMeshRef` / `GlbImportResult`-shaped inputs and `visual_only` parts appear in `visual_mesh_entries`
     with `"시각 메시: 제작 형상 아님"` and are never emitted as fabricable BOM lines.
5. Combat safety line (strict, no bypass):
   - Combat parts (launcher, projectile, armor plate; via HW-02a `export_policy="game_only"` hook or combat
     markers) are unconditionally excluded from `lines`, `declared_or_estimate_lines`, `procurement_needed_lines`,
     pricing, and CSV `bom` rows, and recorded in `blocked_combat_parts` with the official refusal message.
6. Determinism & CSV/JSON round-trip:
   - Permuting instances/parts/materials/parameters yields byte-for-byte identical JSON and CSV.
   - Incomplete projects are refused with `ProjectIncomplete`.
"""

from __future__ import annotations

import csv
import io
import json
import math
from types import SimpleNamespace

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    DesignSpec,
    Instance,
    PartDef,
    Pose,
    Project,
    ProjectIncomplete,
    Provenance,
    Quantity,
    Quaternion,
    Source,
    Unit,
    World,
    WorldPosition,
    load_material_catalog,
)
from kinetra_core.starters import STARTER_IDS, load_starter_project
from kinetra_engine.export.bom import (
    CATALOG_DIFFERS_LABEL,
    COMBAT_EXPORT_BLOCKED_REASON_KO,
    NO_PRICE_LABEL,
    PROCUREMENT_NEEDED_LABEL,
    VISUAL_MESH_NOT_FABRICABLE_LABEL,
    BomGenerationError,
    CatalogStatus,
    ExportPolicyKind,
    PriceQuote,
    PriceStatus,
    VisualMeshRef,
    bom_to_csv,
    bom_to_json,
    generate_bom,
)
from kinetra_engine.parts import assembly_mass, library_parts


def _cited_source(ref: str = "HW-01a test catalog datasheet", locator: str = "Table 1") -> Source:
    return Source(ref=ref, locator=locator, url="https://example.com/datasheet")


def _declared_source(ref: str = "HW-01a test user declaration") -> Source:
    return Source(ref=ref, declared_by="hw01a-test")


def _estimate_source(ref: str = "HW-01a test estimate") -> Source:
    return Source(ref=ref)


def _pose(x: float = 0.0, y: float = 0.0, z: float = 0.0) -> Pose:
    return Pose(
        position=WorldPosition(x=x, y=y, z=z),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DECLARED,
        source=_declared_source("HW-01a test placement"),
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


def _catalog_project() -> Project:
    """Build a small project using unmodified library parts and catalog materials."""
    lib = {p.id: p for p in library_parts()}
    mat_cat = load_material_catalog()
    al = mat_cat.get("al6061-t6").material
    pom = mat_cat.get("pom-delrin-150").material

    motor = lib["motor-37d-12v-50-1"]
    beam = lib["beam"]
    wheel = lib["wheel"]

    design = DesignSpec(
        materials=(al, pom),
        parts=(motor, beam, wheel),
        instances=(
            Instance(id="beam-1", part="beam", material="al6061-t6", pose=_pose(0.0, 0.0, 0.1)),
            Instance(id="motor-1", part="motor-37d-12v-50-1", material=None, pose=_pose(0.1, 0.0, 0.1)),
            Instance(id="motor-2", part="motor-37d-12v-50-1", material=None, pose=_pose(-0.1, 0.0, 0.1)),
            Instance(id="wheel-1", part="wheel", material="pom-delrin-150", pose=_pose(0.1, 0.1, 0.05)),
            Instance(id="wheel-2", part="wheel", material="pom-delrin-150", pose=_pose(-0.1, 0.1, 0.05)),
        ),
    )
    return Project(design=design, world=World(planet="earth"))


# --- 1. Starter projects: mass conservation & required BOM fields -----------------------------------------


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_bom_starter_projects_mass_sum_equals_project_total_mass(starter_id: str):
    """DoD: BOM mass sum equals Project total mass across all 3 canonical starter projects."""
    project = load_starter_project(starter_id)
    expected_total = assembly_mass(project.design).total.value

    report = generate_bom(project)

    assert report.blocked_combat_instance_count == 0
    assert report.exportable_instance_count == len(project.design.instances)
    assert report.project_total_mass_kg == pytest.approx(expected_total, rel=1e-12, abs=1e-12)
    assert report.total_mass_kg == pytest.approx(expected_total, rel=1e-12, abs=1e-12)
    assert math.fsum(line.total_mass_kg for line in report.lines) == pytest.approx(expected_total, rel=1e-12, abs=1e-12)
    assert report.mass_matches_project_total is True

    # Every instance covered exactly once
    covered = [iid for line in report.lines for iid in line.instance_ids]
    assert sorted(covered) == sorted(inst.id for inst in project.design.instances)
    assert sum(line.quantity for line in report.lines) == len(project.design.instances)

    # Every line has required fields: quantity, mass, sources, value badges, and default "가격 없음"
    for line in report.lines:
        assert line.quantity == len(line.instance_ids)
        assert line.total_mass_kg == pytest.approx(line.unit_mass_kg * line.quantity, rel=1e-12)
        assert line.sources
        assert line.input_badges
        assert line.weakest_badge in line.input_badges
        assert line.price_status is PriceStatus.NO_PRICE
        assert line.price_label == NO_PRICE_LABEL
        assert line.unit_price is None
        assert line.extended_price is None
        assert line.included_in_cited_price_total is False

    # No fabricated prices by default
    assert report.price_summary.cited_total is None
    assert report.price_summary.cited_line_count == 0
    assert report.price_summary.no_price_line_count == len(report.lines)
    assert report.price_summary.display_label == NO_PRICE_LABEL


def test_bom_four_wheel_car_aggregates_identical_instances_and_separates_distinct_specs():
    """Four-wheel-car aggregates identical motors (qty 2) and 4 identical-spec wheels (qty 4); distinct diameter splits."""
    project = load_starter_project("four-wheel-car")
    report = generate_bom(project)

    by_part = {}
    for line in report.lines:
        by_part.setdefault(line.part_id, []).append(line)

    assert len(by_part["motor"]) == 1
    assert by_part["motor"][0].quantity == 2
    assert set(by_part["motor"][0].instance_ids) == {"motor-l", "motor-r"}

    assert len(by_part["chassis"]) == 1
    assert by_part["chassis"][0].material_id == "al6061-t6"

    # All 4 wheels share identical diameter (0.1 m, declared) and width (0.04 m, default) -> aggregated qty 4
    assert len(by_part["wheel"]) == 1
    assert by_part["wheel"][0].quantity == 4
    assert set(by_part["wheel"][0].instance_ids) == {"wheel-fl", "wheel-fr", "wheel-rl", "wheel-rr"}

    # Changing one wheel's diameter to 0.14 m splits wheels into qty 3 + qty 1 lines while conserving mass
    modified_data = project.model_dump(mode="json")
    for inst in modified_data["design"]["instances"]:
        if inst["id"] == "wheel-rl":
            inst["parameters"][0]["value"] = 0.14
    modified = Project.model_validate(modified_data)
    mod_report = generate_bom(modified)
    mod_wheels = [ln for ln in mod_report.lines if ln.part_id == "wheel"]
    assert sorted(ln.quantity for ln in mod_wheels) == [1, 3]
    assert mod_report.total_mass_kg == pytest.approx(assembly_mass(modified.design).total.value, rel=1e-12)


# --- 2. Grouping of declared/estimate lines and procurement-needed lines & catalog fulfillment ------------


def test_bom_separates_declared_or_estimate_and_procurement_needed_lines():
    """DoD: `사용자 선언`·`추정` lines and `"조달 필요"` lines are grouped separately with catalog fulfillment ratio."""
    # Start from a pure catalog project: 3 lines (beam, motor x2, wheel x2), all catalog matches
    base = _catalog_project()
    base_report = generate_bom(base)

    assert base_report.catalog_fulfillment.total_exportable_lines == 3
    assert base_report.catalog_fulfillment.catalog_matched_lines == 3
    assert base_report.catalog_fulfillment.procurement_needed_lines == 0
    assert base_report.catalog_fulfillment.line_fulfillment_ratio == pytest.approx(1.0)
    assert base_report.catalog_fulfillment.total_exportable_instances == 5
    assert base_report.catalog_fulfillment.catalog_matched_instances == 5
    assert base_report.catalog_fulfillment.instance_fulfillment_ratio == pytest.approx(1.0)
    assert base_report.procurement_needed_lines == ()

    # Add a custom (non-catalog) part with an `estimate` parameter and a `declared` shape
    custom_part = PartDef.model_validate(
        {
            "id": "custom-bracket",
            "name": "Custom Mounting Bracket",
            "parameters": [
                {
                    "name": "length",
                    "unit": "m",
                    "default": {"value": 0.12, "unit": "m", "badge": "estimate", "source": {"ref": "HW-01a rough sizing estimate"}},
                    "min": {"value": 0.05, "unit": "m", "badge": "estimate", "source": {"ref": "HW-01a rough sizing estimate"}},
                    "max": {"value": 0.30, "unit": "m", "badge": "estimate", "source": {"ref": "HW-01a rough sizing estimate"}},
                }
            ],
            "shape": {
                "badge": "declared",
                "source": {"ref": "HW-01a user bracket geometry", "declared_by": "hw01a-test"},
                "components": [
                    {
                        "id": "body",
                        "operation": "add",
                        "primitive": {
                            "kind": "box",
                            "size_x": {"offset": 0.0, "terms": [{"param": "length", "factor": 1.0}]},
                            "size_y": {"offset": 0.04, "terms": []},
                            "size_z": {"offset": 0.01, "terms": []},
                        },
                        "position": {"x": {"offset": 0.0, "terms": []}, "y": {"offset": 0.0, "terms": []}, "z": {"offset": 0.0, "terms": []}},
                    }
                ],
            },
        }
    )

    mixed_design = DesignSpec(
        materials=base.design.materials,
        parts=(*base.design.parts, custom_part),
        instances=(
            *base.design.instances,
            Instance(id="bracket-1", part="custom-bracket", material="al6061-t6", pose=_pose(0.0, 0.2, 0.1)),
        ),
    )
    mixed_project = Project(design=mixed_design, world=World(planet="earth"))
    mixed_report = generate_bom(mixed_project)

    assert mixed_report.catalog_fulfillment.total_exportable_lines == 4
    assert mixed_report.catalog_fulfillment.catalog_matched_lines == 3
    assert mixed_report.catalog_fulfillment.procurement_needed_lines == 1
    assert mixed_report.catalog_fulfillment.line_fulfillment_ratio == pytest.approx(0.75)
    assert mixed_report.catalog_fulfillment.instance_fulfillment_ratio == pytest.approx(5 / 6)

    # Procurement-needed bucket contains ONLY custom-bracket
    assert [ln.part_id for ln in mixed_report.procurement_needed_lines] == ["custom-bracket"]
    custom_line = mixed_report.procurement_needed_lines[0]
    assert custom_line.catalog_status is CatalogStatus.CUSTOM_SPEC
    assert custom_line.procurement_needed is True
    assert PROCUREMENT_NEEDED_LABEL in custom_line.status_badges

    # Declared/estimate bucket contains custom-bracket (has both declared shape and estimate parameter)
    # and excludes purely cited motor-37d-12v-50-1
    dec_est_ids = {ln.part_id for ln in mixed_report.declared_or_estimate_lines}
    assert "custom-bracket" in dec_est_ids
    assert "motor-37d-12v-50-1" not in dec_est_ids
    assert BADGE_LABEL_KO[Badge.ESTIMATE] in custom_line.input_badge_labels_ko
    assert BADGE_LABEL_KO[Badge.DECLARED] in custom_line.input_badge_labels_ko


def test_bom_marks_modified_catalog_part_as_procurement_needed():
    """A part reusing a library id with modified definition hashes as CATALOG_MODIFIED -> 조달 필요."""
    project = load_starter_project("rocket-car")
    report = generate_bom(project)
    wheel_lines = [ln for ln in report.lines if ln.part_id == "wheel"]
    assert len(wheel_lines) == 1
    assert wheel_lines[0].catalog_status is CatalogStatus.CATALOG_MODIFIED
    assert wheel_lines[0].catalog_differs is True
    assert wheel_lines[0].procurement_needed is True
    assert CATALOG_DIFFERS_LABEL in wheel_lines[0].status_badges
    assert PROCUREMENT_NEEDED_LABEL in wheel_lines[0].status_badges
    assert wheel_lines[0] in report.procurement_needed_lines


# --- 3. V5 pricing rules (cite-only sum, no fabrication) --------------------------------------------------


def test_bom_pricing_sums_only_cited_quotes_and_marks_rest_no_price():
    """DoD: only cited (`Badge.CITE`) quotes enter `cited_total`; others stay `"가격 없음"`."""
    project = _catalog_project()

    quotes = [
        PriceQuote(
            part_id="motor-37d-12v-50-1",
            unit_price=44.95,
            currency="USD",
            vendor="Pololu",
            sku="4753",
            badge=Badge.CITE,
            source=_cited_source("Pololu #4753 product page", "Price $44.95"),
        ),
        PriceQuote(
            part_id="wheel",
            unit_price=12.50,
            currency="USD",
            badge=Badge.ESTIMATE,
            source=_estimate_source("Rough hobby wheel price guess"),
        ),
        PriceQuote(
            part_id="beam",
            unit_price=8.00,
            currency="USD",
            badge=Badge.DECLARED,
            source=_declared_source("User rough shop stock price"),
        ),
    ]

    report = generate_bom(project, price_quotes=quotes)

    # 2 motors * $44.95 = $89.90 cited total; wheel (estimate) & beam (declared) MUST NOT enter cited_total
    assert report.price_summary.cited_total == pytest.approx(89.90, rel=1e-12)
    assert report.price_summary.cited_line_count == 1
    assert report.price_summary.non_cited_reference_line_count == 2
    assert report.price_summary.no_price_line_count == 2
    assert report.price_summary.all_lines_cited is False

    by_part = {ln.part_id: ln for ln in report.lines}
    assert by_part["motor-37d-12v-50-1"].price_status is PriceStatus.CITED
    assert by_part["motor-37d-12v-50-1"].included_in_cited_price_total is True
    assert by_part["motor-37d-12v-50-1"].extended_price == pytest.approx(89.90)
    assert NO_PRICE_LABEL not in by_part["motor-37d-12v-50-1"].status_badges

    for non_cited_id in ("wheel", "beam"):
        ln = by_part[non_cited_id]
        assert ln.price_status is PriceStatus.NON_CITED_REFERENCE
        assert ln.included_in_cited_price_total is False
        assert NO_PRICE_LABEL in ln.price_label
        assert NO_PRICE_LABEL in ln.status_badges

    # CSV must leave unit_price/extended_price blank for non-cited lines so spreadsheets never sum them
    rows = list(csv.DictReader(io.StringIO(bom_to_csv(report))))
    bom_rows = {r["part_id"]: r for r in rows if r["section"] == "bom"}
    assert float(bom_rows["motor-37d-12v-50-1"]["extended_price"]) == pytest.approx(89.90)
    assert bom_rows["wheel"]["extended_price"] == ""
    assert bom_rows["beam"]["extended_price"] == ""


def test_bom_price_quote_rejects_sim_badge_and_duplicate_or_mixed_currency():
    with pytest.raises(ValidationError, match="sim"):
        PriceQuote(
            part_id="wheel",
            unit_price=10.0,
            badge=Badge.SIM,
            source=_estimate_source("invalid sim price"),
        )

    # Cited quote without locator/url is rejected by Provenance
    with pytest.raises(ValidationError, match="locator or source.url"):
        PriceQuote(
            part_id="wheel",
            unit_price=10.0,
            badge=Badge.CITE,
            source=Source(ref="missing locator"),
        )

    project = _catalog_project()
    q1 = PriceQuote(part_id="wheel", unit_price=10.0, currency="USD", badge=Badge.CITE, source=_cited_source())
    q2 = PriceQuote(part_id="wheel", unit_price=11.0, currency="USD", badge=Badge.CITE, source=_cited_source())
    with pytest.raises(BomGenerationError, match="duplicate price quote"):
        generate_bom(project, price_quotes=[q1, q2])

    q_eur = PriceQuote(part_id="beam", unit_price=9.0, currency="EUR", badge=Badge.CITE, source=_cited_source())
    with pytest.raises(BomGenerationError, match="mixed currencies"):
        generate_bom(project, price_quotes=[q1, q_eur])


# --- 4. Imported GLB visual meshes ------------------------------------------------------------------------


def test_bom_marks_imported_glb_visual_meshes_as_not_fabricable():
    """DoD: imported glb is labeled `"시각 메시: 제작 형상 아님"` and kept out of fabricable BOM lines."""
    project = _catalog_project()

    # Case A: explicit VisualMeshRef
    mesh_ref = VisualMeshRef(
        asset_id="glb-body-shell",
        name="custom_shell.glb",
        filename="custom_shell.glb",
        part_id="beam",
        instance_ids=("beam-1",),
        sha256="a" * 64,
        badge=Badge.DECLARED,
        source_ref="User-imported fairing skin (custom_shell.glb)",
    )

    # Case B: GlbImportResult-shaped object (duck-typed from kinetra_engine.parts.glb_import)
    glb_import_like = SimpleNamespace(
        raw_sha256="b" * 64,
        source_filename="aero_canopy.glb",
        provenance=Provenance(badge=Badge.DECLARED, source=_declared_source("Imported canopy glb")),
    )

    report = generate_bom(project, visual_meshes=[mesh_ref, glb_import_like])

    assert report.visual_mesh_count == 2
    assert len(report.visual_mesh_entries) == 2
    for vm in report.visual_mesh_entries:
        assert vm.fabrication_notice == VISUAL_MESH_NOT_FABRICABLE_LABEL
    assert any(VISUAL_MESH_NOT_FABRICABLE_LABEL in lbl for lbl in report.labels)

    # Visual meshes do NOT alter fabricable BOM mass
    assert report.total_mass_kg == pytest.approx(assembly_mass(project.design).total.value, rel=1e-12)

    # CSV emits visual_mesh rows with the exact label
    csv_text = bom_to_csv(report)
    rows = list(csv.DictReader(io.StringIO(csv_text)))
    vm_rows = [r for r in rows if r["section"] == "visual_mesh"]
    assert len(vm_rows) == 2
    assert all(r["status_badges"] == VISUAL_MESH_NOT_FABRICABLE_LABEL for r in vm_rows)


def test_bom_handles_visual_only_part_definition():
    """A PartDef carrying imported GLB provenance (or HW-02a `export_policy='visual_only'`) is excluded from fabricable lines."""
    base = _catalog_project()
    visual_part = PartDef(
        id="imported-fairing",
        name="Imported Fairing Skin (.glb)",
        parameters=(
            {
                "name": "scale",
                "unit": Unit.ONE,
                "default": Quantity(value=1.0, unit=Unit.ONE, badge=Badge.DECLARED, source=_declared_source("Imported via glb_import (fairing.glb)")),
                "min": Quantity(value=0.5, unit=Unit.ONE, badge=Badge.DECLARED, source=_declared_source("Imported via glb_import")),
                "max": Quantity(value=2.0, unit=Unit.ONE, badge=Badge.DECLARED, source=_declared_source("Imported via glb_import")),
            },
        ),
        shape=None,
    )
    design = DesignSpec(
        materials=base.design.materials,
        parts=(*base.design.parts, visual_part),
        instances=(
            *base.design.instances,
            Instance(id="fairing-1", part="imported-fairing", material=None, pose=_pose(0.0, 0.0, 0.2)),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    report = generate_bom(project)
    assert all(ln.part_id != "imported-fairing" for ln in report.lines)
    assert report.visual_mesh_count == 1
    assert report.visual_mesh_entries[0].part_id == "imported-fairing"
    assert report.visual_mesh_entries[0].fabrication_notice == VISUAL_MESH_NOT_FABRICABLE_LABEL


# --- 5. Combat safety line enforcement (strict, zero bypass) ---------------------------------------------


def test_bom_blocks_combat_parts_unconditionally_from_bom_json_and_csv():
    """Combat parts (launcher, projectile, armor plate) are NEVER exported in BOM lines or CSV bom rows."""
    base = _catalog_project()

    def _box_part(part_id: str, name: str) -> PartDef:
        return PartDef.model_validate(
            {
                "id": part_id,
                "name": name,
                "shape": {
                    "badge": "declared",
                    "source": {"ref": "HW-01a combat safety test fixture", "declared_by": "hw01a-test"},
                    "components": [
                        {
                            "id": "body",
                            "operation": "add",
                            "primitive": {
                                "kind": "box",
                                "size_x": {"offset": 0.1, "terms": []},
                                "size_y": {"offset": 0.1, "terms": []},
                                "size_z": {"offset": 0.05, "terms": []},
                            },
                            "position": {"x": {"offset": 0.0, "terms": []}, "y": {"offset": 0.0, "terms": []}, "z": {"offset": 0.0, "terms": []}},
                        }
                    ],
                },
            }
        )

    launcher = _box_part("kinetic-launcher", "Kinetic Launcher")
    projectile = _box_part("kinetic-projectile", "Kinetic Projectile")
    armor = _box_part("front-armor-plate", "Front Armor Plate")

    design = DesignSpec(
        materials=base.design.materials,
        parts=(*base.design.parts, launcher, projectile, armor),
        instances=(
            *base.design.instances,
            Instance(id="launcher-1", part="kinetic-launcher", material="al6061-t6", pose=_pose(0.0, 0.0, 0.3)),
            Instance(id="proj-1", part="kinetic-projectile", material="al6061-t6", pose=_pose(0.1, 0.0, 0.3)),
            Instance(id="armor-1", part="front-armor-plate", material="al6061-t6", pose=_pose(0.2, 0.0, 0.3)),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))

    # Even if a caller supplies cited prices for combat parts, they must never enter BOM or cited_total
    combat_quote = PriceQuote(
        part_id="kinetic-launcher",
        unit_price=99.0,
        currency="USD",
        badge=Badge.CITE,
        source=_cited_source("Should never be included"),
    )
    report = generate_bom(project, price_quotes=[combat_quote])

    exportable_part_ids = {ln.part_id for ln in report.lines}
    assert exportable_part_ids == {"beam", "motor-37d-12v-50-1", "wheel"}
    assert not (exportable_part_ids & {"kinetic-launcher", "kinetic-projectile", "front-armor-plate"})

    assert report.blocked_combat_instance_count == 3
    assert {b.part_id for b in report.blocked_combat_parts} == {
        "kinetic-launcher",
        "kinetic-projectile",
        "front-armor-plate",
    }
    for blocked in report.blocked_combat_parts:
        assert blocked.export_policy is ExportPolicyKind.GAME_ONLY
        assert blocked.reason == COMBAT_EXPORT_BLOCKED_REASON_KO
        assert blocked.excluded_mass_kg > 0.0

    # Combat part mass excluded from exportable BOM total; platform mass conserved
    platform_mass = assembly_mass(base.design).total.value
    assert report.total_mass_kg == pytest.approx(platform_mass, rel=1e-12)
    assert report.total_mass_kg + report.blocked_combat_mass_kg == pytest.approx(report.project_total_mass_kg, rel=1e-12)
    assert report.mass_matches_project_total is False
    assert report.price_summary.cited_total is None

    # CSV must contain zero combat part rows
    rows = list(csv.DictReader(io.StringIO(bom_to_csv(report))))
    csv_part_ids = {r["part_id"] for r in rows if r["section"] == "bom"}
    assert csv_part_ids == {"beam", "motor-37d-12v-50-1", "wheel"}


def test_bom_respects_hw02a_export_policy_hook(monkeypatch):
    """Forward compatibility with HW-02a: `export_policy='game_only'` or `'visual_only'` on PartDef is honored."""
    import kinetra_engine.export.bom as bom_mod

    project = _catalog_project()
    orig_resolve = bom_mod._resolve_export_policy

    def _patched_resolve(part: PartDef) -> ExportPolicyKind:
        if part.id == "wheel":
            return orig_resolve(SimpleNamespace(id=part.id, name=part.name, role=part.role, specs=part.specs, parameters=part.parameters, shape=part.shape, export_policy="game_only"))  # type: ignore[arg-type]
        if part.id == "beam":
            return orig_resolve(SimpleNamespace(id=part.id, name=part.name, role=part.role, specs=part.specs, parameters=part.parameters, shape=part.shape, export_policy="visual_only"))  # type: ignore[arg-type]
        return orig_resolve(part)

    monkeypatch.setattr(bom_mod, "_resolve_export_policy", _patched_resolve)
    report = generate_bom(project)

    assert [ln.part_id for ln in report.lines] == ["motor-37d-12v-50-1"]
    assert [b.part_id for b in report.blocked_combat_parts] == ["wheel"]
    assert [v.part_id for v in report.visual_mesh_entries] == ["beam"]
    assert report.visual_mesh_entries[0].fabrication_notice == VISUAL_MESH_NOT_FABRICABLE_LABEL


# --- 6. Determinism, JSON/CSV serialization, and error handling ------------------------------------------


@pytest.mark.parametrize("starter_id", STARTER_IDS)
def test_bom_is_order_independent_byte_for_byte(starter_id: str):
    """Permuted inputs produce byte-for-byte identical JSON and CSV."""
    project = load_starter_project(starter_id)
    reordered = _reversed_project(project)

    r1 = generate_bom(project)
    r2 = generate_bom(reordered)

    assert r1 == r2
    assert bom_to_json(r1) == bom_to_json(r2)
    assert bom_to_csv(r1) == bom_to_csv(r2)

    parsed = json.loads(bom_to_json(r1))
    assert parsed["project_hash"] == r1.project_hash
    assert parsed["total_mass_kg"] == pytest.approx(r1.total_mass_kg)


def test_bom_refuses_incomplete_project():
    project = load_starter_project("four-wheel-car")
    data = project.model_dump(mode="json")
    data["design"]["parts"] = [p for p in data["design"]["parts"] if p["id"] != "wheel"]
    incomplete = Project.model_validate(data)

    with pytest.raises(ProjectIncomplete):
        generate_bom(incomplete)


def test_bom_empty_project():
    empty = Project(design=DesignSpec(), world=World(planet="moon"))
    report = generate_bom(empty)

    assert report.total_project_instance_count == 0
    assert report.exportable_instance_count == 0
    assert report.lines == ()
    assert report.declared_or_estimate_lines == ()
    assert report.procurement_needed_lines == ()
    assert report.total_mass_kg == 0.0
    assert report.mass_matches_project_total is True
    assert report.catalog_fulfillment.line_fulfillment_ratio is None
    assert report.price_summary.cited_total is None
    assert report.price_summary.display_label == NO_PRICE_LABEL

    # JSON & CSV serialize cleanly
    parsed = json.loads(bom_to_json(report))
    assert parsed["lines"] == []
    rows = list(csv.DictReader(io.StringIO(bom_to_csv(report))))
    assert len(rows) == 1 and rows[0]["section"] == "TOTAL"
