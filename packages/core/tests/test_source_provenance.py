"""Tests for B-07a structured source range, ISO accessed_on, value basis, and catalog audit (issue #488).

Covers:
1. `SourceRange`: min <= max validation, closed SI Unit, optional non-placeholder note, engineering-unit
   conversion, quantity value containment (rejecting values outside [min, max]), and unit mismatch rejection.
2. `accessed_on`: strict ISO-8601 YYYY-MM-DD parsing/validation rejecting invalid calendar dates, non-ISO
   formats, timestamps with time-of-day, whitespace, and non-strings; extraction from legacy `source.ref`.
3. `ValueBasis`: closed vocabulary (`typical`, `minimum`, `measured`, `nominal`, `fracture_typical`,
   `estimate`, `default`, `declared`), Korean labels, and inference from legacy `source.ref`.
4. `StructuredSource` / `StructuredQuantity`: backward-compatible validation with existing `Source`/`Quantity`
   (including `Provenance` badge rules and lossless round-trip via `to_source()` / `to_quantity()`), plus
   structured range and unit mismatch rejections.
5. B-07 `material_catalog.json` audit (`audit_material_catalog`, `load_structured_material_catalog`):
   verifies every cited/estimated property & PBR slot carries valid ranges, ISO access dates, bases,
   concise `short_ref` descriptions, zero MatWeb references, and detects injected violations (out-of-range,
   unit mismatch, missing access date, basis mismatch, missing metadata).
"""

from __future__ import annotations

import copy
import datetime as dt

import pytest
from pydantic import ValidationError

from kinetra_core import Badge, MaterialCatalog, Quantity, Source, Unit, load_material_catalog
from kinetra_core.source_provenance import (
    MATERIAL_CATALOG_STRUCTURED_PROVENANCE,
    SHORT_REF_MAX_LENGTH,
    VALUE_BASIS_LABEL_KO,
    CatalogPropertyMetadata,
    SourceRange,
    StructuredQuantity,
    StructuredSource,
    ValueBasis,
    audit_material_catalog,
    audit_quantity_provenance,
    convert_to_si_unit,
    extract_accessed_on_from_ref,
    format_accessed_on,
    format_popover_items,
    infer_value_basis,
    load_structured_material_catalog,
    parse_accessed_on,
    structured_catalog_entry,
)


def _sample_cited_quantity(
    value: float = 72_000_000.0,
    unit: Unit = Unit.PA,
    ref: str = "DuPont Delrin 150 NC010 (2006), ISO 527; Basis: TYPICAL; accessed 2026-11-11",
) -> Quantity:
    return Quantity(
        value=value,
        unit=unit,
        badge=Badge.CITE,
        source=Source(ref=ref, locator="Mechanical, Yield Stress (page 1)"),
    )


# --- 1. SourceRange validation, containment, and unit compatibility ----------------------------------------


def test_source_range_validates_bounds_unit_and_note():
    r = SourceRange(min=0.25, max=0.47, unit=Unit.ONE, note="ASM Handbook Vol. 18 dry kinetic range")
    assert r.min == 0.25
    assert r.max == 0.47
    assert r.unit is Unit.ONE
    assert r.contains(0.25)
    assert r.contains(0.38)
    assert r.contains(0.47)
    assert not r.contains(0.249)
    assert not r.contains(0.471)
    assert not r.contains(float("nan"))
    assert not r.contains(float("inf"))
    assert not r.contains(True)  # booleans are not numbers


def test_source_range_allows_degenerate_point_interval():
    r = SourceRange(min=2700.0, max=2700.0, unit=Unit.KG_PER_M3)
    assert r.contains(2700.0)
    assert not r.contains(2701.0)


def test_source_range_rejects_inverted_bounds():
    with pytest.raises(ValidationError, match="min <= max"):
        SourceRange(min=10.0, max=5.0, unit=Unit.PA)


@pytest.mark.parametrize("bad_min, bad_max", [(float("nan"), 1.0), (0.0, float("inf")), ("1", 2.0), (True, 2.0)])
def test_source_range_rejects_non_finite_or_non_strict_numbers(bad_min, bad_max):
    with pytest.raises(ValidationError):
        SourceRange(min=bad_min, max=bad_max, unit=Unit.ONE)


@pytest.mark.parametrize("bad_unit", ["MPa", "GPa", "g/cm^3", "ksi", "unknown"])
def test_source_range_rejects_non_si_unit(bad_unit):
    with pytest.raises(ValidationError):
        SourceRange(min=1.0, max=2.0, unit=bad_unit)  # type: ignore[arg-type]


@pytest.mark.parametrize("bad_note", ["", "   ", "N/A", "TBD", "없음", "---"])
def test_source_range_rejects_placeholder_note(bad_note):
    with pytest.raises(ValidationError, match="source.range.note"):
        SourceRange(min=1.0, max=2.0, unit=Unit.PA, note=bad_note)


def test_source_range_rejects_extra_fields():
    with pytest.raises(ValidationError):
        SourceRange.model_validate({"min": 1.0, "max": 2.0, "unit": "Pa", "extra": 123})


def test_source_range_from_engineering_units_converts_to_si():
    r_mpa = SourceRange.from_engineering_units(min_value=69.0, max_value=76.5, unit="MPa", note="ISO 527 range")
    assert r_mpa.unit is Unit.PA
    assert r_mpa.min == pytest.approx(69e6)
    assert r_mpa.max == pytest.approx(76.5e6)

    r_gpa = SourceRange.from_engineering_units(min_value=68.3, max_value=68.95, unit="GPa")
    assert r_gpa.unit is Unit.PA
    assert r_gpa.min == pytest.approx(68.3e9)
    assert r_gpa.max == pytest.approx(68.95e9)

    val, unit = convert_to_si_unit(1.57, "g/cm3")
    assert val == pytest.approx(1570.0)
    assert unit is Unit.KG_PER_M3

    with pytest.raises(ValueError, match="unknown unit"):
        convert_to_si_unit(10.0, "furlongs/fortnight")


def test_source_range_check_quantity_rejects_out_of_range_and_unit_mismatch():
    qty = _sample_cited_quantity(value=72e6, unit=Unit.PA)
    good = SourceRange(min=69e6, max=76.5e6, unit=Unit.PA)
    good.check_quantity(qty)

    # Value strictly below min
    too_low = SourceRange(min=73e6, max=80e6, unit=Unit.PA)
    with pytest.raises(ValueError, match="does not contain"):
        too_low.check_quantity(qty)

    # Value strictly above max
    too_high = SourceRange(min=60e6, max=70e6, unit=Unit.PA)
    with pytest.raises(ValueError, match="does not contain"):
        too_high.check_quantity(qty)

    # Unit mismatch
    wrong_unit = SourceRange(min=69e6, max=76.5e6, unit=Unit.N)
    with pytest.raises(ValueError, match="unit mismatch"):
        wrong_unit.check_quantity(qty)


# --- 2. ISO accessed_on parsing and validation -------------------------------------------------------------


@pytest.mark.parametrize(
    "raw, expected",
    [
        ("2026-11-11", dt.date(2026, 11, 11)),
        ("2024-02-29", dt.date(2024, 2, 29)),  # leap year
        ("2000-01-01", dt.date(2000, 1, 1)),
        (dt.date(2026, 11, 11), dt.date(2026, 11, 11)),
    ],
)
def test_parse_accessed_on_accepts_valid_iso_dates(raw, expected):
    assert parse_accessed_on(raw) == expected
    assert format_accessed_on(raw) == expected.isoformat()


@pytest.mark.parametrize(
    "bad",
    [
        "",
        "   ",
        "2026/11/11",
        "11-11-2026",
        "2026-1-1",
        "2026-11-1",
        "2026-11-11T00:00:00Z",
        " 2026-11-11",
        "2026-11-11 ",
        "2026-02-29",  # non-leap year
        "2026-02-30",
        "2026-13-01",
        "2026-00-10",
        "2026-04-31",
        "today",
        "TBD",
        12345,
        dt.datetime(2026, 11, 11, 12, 0, tzinfo=dt.timezone.utc),
    ],
)
def test_parse_accessed_on_rejects_malformed_and_impossible_dates(bad):
    with pytest.raises(ValueError):
        parse_accessed_on(bad)  # type: ignore[arg-type]


def test_extract_accessed_on_from_ref():
    assert extract_accessed_on_from_ref("Kaiser Aluminum; accessed 2026-11-11. Density 2700.") == "2026-11-11"
    assert extract_accessed_on_from_ref("Accessed 2025-06-30, Table 1") == "2025-06-30"
    assert extract_accessed_on_from_ref("Our choice: no access date") is None
    with pytest.raises(ValueError, match="valid calendar date"):
        extract_accessed_on_from_ref("Broken source; accessed 2026-02-30")


# --- 3. ValueBasis closed vocabulary & inference -----------------------------------------------------------


def test_value_basis_closed_vocabulary_has_korean_labels():
    assert set(VALUE_BASIS_LABEL_KO) == set(ValueBasis)
    assert ValueBasis("typical") is ValueBasis.TYPICAL
    assert ValueBasis("minimum") is ValueBasis.MINIMUM
    assert ValueBasis("measured") is ValueBasis.MEASURED
    with pytest.raises(ValueError):
        ValueBasis("guessed")


def test_infer_value_basis_from_legacy_source_refs():
    assert infer_value_basis(Source(ref="Sheet; Basis: TYPICAL; 276 MPa")) is ValueBasis.TYPICAL
    assert infer_value_basis(Source(ref="Sheet; Basis: specified MINIMUM; 248.2 MPa")) is ValueBasis.MINIMUM
    assert (
        infer_value_basis(Source(ref="CFRP has no yield point; tensile STRENGTH at fracture 828 MPa"))
        is ValueBasis.FRACTURE_TYPICAL
    )
    assert infer_value_basis(Source(ref="Our default look"), Badge.DEFAULT) is ValueBasis.DEFAULT
    assert infer_value_basis(Source(ref="User entered"), Badge.DECLARED) is ValueBasis.DECLARED
    assert infer_value_basis(Source(ref="Proxy friction"), Badge.ESTIMATE) is ValueBasis.ESTIMATE


# --- 4. StructuredSource & StructuredQuantity compatibility and enforcement --------------------------------


def test_structured_source_accepts_legacy_source_without_optional_fields():
    legacy = Source(ref="Engineering datasheet", locator="Table 2", url="https://example.org/ds.pdf")
    structured = StructuredSource.from_source(legacy)
    assert structured.ref == legacy.ref
    assert structured.locator == legacy.locator
    assert structured.url == legacy.url
    assert structured.range is None
    assert structured.accessed_on is None
    assert structured.basis is None
    assert structured.to_source() == legacy


def test_structured_source_rejects_bad_accessed_on_and_placeholder_ref():
    with pytest.raises(ValidationError):
        StructuredSource(ref="Datasheet", locator="p. 1", accessed_on="2026-02-30")
    with pytest.raises(ValidationError):
        StructuredSource(ref="Datasheet", locator="p. 1", accessed_on="2026/11/11")
    with pytest.raises(ValidationError, match="source.ref"):
        StructuredSource(ref="TBD", locator="p. 1", accessed_on="2026-11-11")


def test_structured_quantity_enforces_range_containment_unit_and_provenance():
    qty = _sample_cited_quantity(value=72e6, unit=Unit.PA)
    valid_range = SourceRange.from_engineering_units(min_value=69.0, max_value=76.5, unit="MPa")

    sq = StructuredQuantity.from_quantity(
        qty,
        short_ref="DuPont Delrin 150 NC010 (2006); ISO 527 yield 72 MPa",
        value_range=valid_range,
        accessed_on="2026-11-11",
        basis=ValueBasis.TYPICAL,
    )
    assert sq.source.accessed_on == "2026-11-11"
    assert sq.source.basis is ValueBasis.TYPICAL
    assert sq.source.range == valid_range
    assert sq.to_quantity().value == qty.value
    assert sq.to_quantity().unit is qty.unit

    # Popover items expose clean structured fields
    items = format_popover_items(sq)
    assert items["accessed_on"] == "2026-11-11"
    assert "대표값" in items["basis"]
    assert "6.9e+07 ~ 7.65e+07 Pa" in items["range"]

    # Range that does NOT contain the value -> rejected
    bad_range = SourceRange.from_engineering_units(min_value=75.0, max_value=80.0, unit="MPa")
    with pytest.raises(ValidationError, match="does not contain"):
        StructuredQuantity.from_quantity(qty, value_range=bad_range)

    # Unit mismatch between range and quantity -> rejected
    wrong_unit_range = SourceRange(min=69e6, max=76.5e6, unit=Unit.KG_PER_M3)
    with pytest.raises(ValidationError, match="unit mismatch"):
        StructuredQuantity.from_quantity(qty, value_range=wrong_unit_range)

    # Cited value without locator or url still rejected by Provenance rules
    with pytest.raises(ValidationError, match="locator or source.url"):
        StructuredQuantity(
            value=72e6,
            unit=Unit.PA,
            badge=Badge.CITE,
            source=StructuredSource(ref="Datasheet only", accessed_on="2026-11-11"),
        )


# --- 5. B-07 material_catalog.json audit & structured loading ----------------------------------------------


def test_b07_material_catalog_passes_full_structured_provenance_audit():
    audit = audit_material_catalog()
    assert audit.ok, audit.findings
    assert audit.checked_entries == 5
    # 5 materials x (4 physical properties + 4 PBR slots) = 40 fields
    assert audit.checked_fields == 40
    assert audit.cited_fields_with_accessed_on >= 20
    assert audit.fields_with_range >= 10


def test_b07_structured_material_catalog_preserves_values_and_shortens_refs():
    catalog = load_material_catalog()
    structured = load_structured_material_catalog(catalog)
    assert len(structured) == len(catalog.entries) == 5

    by_id = {entry.id: entry for entry in structured}

    # Check strength bases match B-07 / materials.md rules
    assert by_id["al6061-t6"].yield_strength.source.basis is ValueBasis.TYPICAL
    assert by_id["steel-a36"].yield_strength.source.basis is ValueBasis.MINIMUM
    assert by_id["cfrp-8552-as4-pw"].yield_strength.source.basis is ValueBasis.FRACTURE_TYPICAL
    assert by_id["ti-6al-4v"].yield_strength.source.basis is ValueBasis.MINIMUM
    assert by_id["pom-delrin-150"].yield_strength.source.basis is ValueBasis.TYPICAL

    # Every entry's structured short_ref is concise and contains no MatWeb references
    for raw_entry, s_entry in zip(catalog.entries, structured, strict=True):
        assert s_entry.id == raw_entry.material.id
        for prop_name in ("density", "yield_strength", "elastic_modulus", "friction"):
            raw_q: Quantity = getattr(raw_entry.material, prop_name)
            sq: StructuredQuantity = getattr(s_entry, prop_name)
            assert sq.value == raw_q.value
            assert sq.unit is raw_q.unit
            assert sq.badge is raw_q.badge
            assert len(sq.source.ref) <= SHORT_REF_MAX_LENGTH
            assert "matweb" not in sq.source.ref.casefold()
            if sq.badge is Badge.CITE:
                assert sq.source.accessed_on == "2026-11-11"
            if sq.source.range is not None:
                assert sq.source.range.unit is sq.unit
                assert sq.source.range.contains(sq.value)

        # Spot-check key documented ranges
        if s_entry.id == "al6061-t6":
            assert s_entry.elastic_modulus.source.range is not None
            assert s_entry.elastic_modulus.source.range.min == pytest.approx(68.3e9)
            assert s_entry.elastic_modulus.source.range.max == pytest.approx(68.95e9)
            assert s_entry.friction.source.range == SourceRange(
                min=0.25,
                max=0.47,
                unit=Unit.ONE,
                note=s_entry.friction.source.range.note,
            )
        if s_entry.id == "ti-6al-4v":
            assert s_entry.yield_strength.source.range is not None
            assert s_entry.yield_strength.source.range.min == pytest.approx(828e6)
            assert s_entry.yield_strength.source.range.max == pytest.approx(1068e6)
            assert s_entry.elastic_modulus.source.range is not None
            assert s_entry.elastic_modulus.source.range.min == pytest.approx(107e9)
            assert s_entry.elastic_modulus.source.range.max == pytest.approx(122e9)
        if s_entry.id == "pom-delrin-150":
            assert s_entry.yield_strength.source.range is not None
            assert s_entry.yield_strength.source.range.min == pytest.approx(69e6)
            assert s_entry.yield_strength.source.range.max == pytest.approx(76.5e6)


def test_audit_detects_out_of_range_value_and_unit_mismatch_and_missing_date():
    catalog = load_material_catalog()

    # 1. Inject out-of-range value on POM yield_strength (range is 69..76.5 MPa; value becomes 90 MPa)
    bad_meta_range = dict(MATERIAL_CATALOG_STRUCTURED_PROVENANCE)
    bad_meta_range[("pom-delrin-150", "yield_strength")] = CatalogPropertyMetadata(
        short_ref="DuPont Delrin 150 NC010; shifted range",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=SourceRange.from_engineering_units(min_value=80.0, max_value=90.0, unit="MPa"),
    )
    audit_oor = audit_material_catalog(catalog, metadata=bad_meta_range)
    assert not audit_oor.ok
    assert any(f.code == "value_outside_range" and f.path == "pom-delrin-150.material.yield_strength" for f in audit_oor.findings)

    # Also fails loudly when constructing the StructuredMaterialEntry
    with pytest.raises(ValidationError, match="does not contain"):
        structured_catalog_entry(catalog.get("pom-delrin-150"), metadata=bad_meta_range)

    # 2. Inject unit mismatch on al6061-t6 elastic_modulus (Unit.N instead of Unit.PA)
    bad_meta_unit = dict(MATERIAL_CATALOG_STRUCTURED_PROVENANCE)
    bad_meta_unit[("al6061-t6", "elastic_modulus")] = CatalogPropertyMetadata(
        short_ref="Kaiser Aluminum 6061-T6 modulus",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=SourceRange(min=68.3e9, max=68.95e9, unit=Unit.N),
    )
    audit_unit = audit_material_catalog(catalog, metadata=bad_meta_unit)
    assert not audit_unit.ok
    assert any(f.code == "range_unit_mismatch" and f.path == "al6061-t6.material.elastic_modulus" for f in audit_unit.findings)

    # 3. Missing accessed_on on cited entry
    bad_meta_date = dict(MATERIAL_CATALOG_STRUCTURED_PROVENANCE)
    bad_meta_date[("al6061-t6", "density")] = CatalogPropertyMetadata(
        short_ref="Kaiser Aluminum 6061-T6 density",
        basis=ValueBasis.NOMINAL,
        accessed_on=None,
    )
    audit_date = audit_material_catalog(catalog, metadata=bad_meta_date)
    assert not audit_date.ok
    assert any(f.code == "missing_accessed_on" and f.path == "al6061-t6.material.density" for f in audit_date.findings)

    # 4. Disagreement between structured basis and source.ref basis on yield_strength
    bad_meta_basis = dict(MATERIAL_CATALOG_STRUCTURED_PROVENANCE)
    bad_meta_basis[("steel-a36", "yield_strength")] = CatalogPropertyMetadata(
        short_ref="SSAB ASTM A36 yield",
        basis=ValueBasis.TYPICAL,  # steel-a36 is specified MINIMUM
        accessed_on="2026-11-11",
    )
    audit_basis = audit_material_catalog(catalog, metadata=bad_meta_basis)
    assert not audit_basis.ok
    assert any(f.code == "basis_mismatch" and f.path == "steel-a36.material.yield_strength" for f in audit_basis.findings)

    # 5. Missing metadata coverage
    partial_meta = dict(MATERIAL_CATALOG_STRUCTURED_PROVENANCE)
    del partial_meta[("al6061-t6", "friction")]
    audit_missing = audit_material_catalog(catalog, metadata=partial_meta)
    assert not audit_missing.ok
    assert any(f.code == "missing_structured_metadata" and f.path == "al6061-t6.material.friction" for f in audit_missing.findings)


def test_audit_quantity_provenance_detects_accessed_on_mismatch_against_ref():
    qty = _sample_cited_quantity()
    meta = CatalogPropertyMetadata(
        short_ref="DuPont Delrin 150 NC010 yield",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-12-01",  # disagrees with 2026-11-11 in qty.source.ref
    )
    findings = audit_quantity_provenance("pom.yield_strength", qty, meta=meta)
    assert any(f.code == "accessed_on_mismatch" for f in findings)


def test_existing_source_and_material_catalog_callers_remain_unchanged():
    """Additive B-07a layer must not break existing Source or MaterialCatalog serialization/validation."""
    raw_cat = load_material_catalog()
    dumped = raw_cat.model_dump(mode="json")
    reloaded = MaterialCatalog.model_validate(copy.deepcopy(dumped))
    assert reloaded == raw_cat
    # Existing Source accepts only the original wire fields and stays strict (extra="forbid")
    s = Source(ref="Plain datasheet", locator="Table 1")
    assert s.ref == "Plain datasheet"
    with pytest.raises(ValidationError):
        Source.model_validate({"ref": "Plain datasheet", "locator": "Table 1", "accessed_on": "2026-11-11"})
