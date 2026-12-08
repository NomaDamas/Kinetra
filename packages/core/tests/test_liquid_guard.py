"""FL-02c: user-declared liquid schema, planetary surface-liquid availability guard, and agent immutability guard.

Tests cover:
1. V5 `declared` provenance schema (`DeclaredLiquid`) with physical plausibility bounds and anti-fabricated-cite checks.
2. Planetary surface-liquid availability guard (`check_planetary_liquid_availability`, `resolve_planetary_liquid`):
   Earth naturally allows `freshwater`/`seawater` (`Badge.CITE`); Mars, Moon, and non-natural liquids default-deny
   unless explicitly overridden with a validated `DeclaredLiquid`, emitting `[확인 필요]` warnings and the exact
   FL-02c disclosure for verdict cards and Halo captions.
3. Agent-path immutability guard rejecting >= 3 distinct attempt classes targeting liquid data files or planetary
   `surface_liquids` tables with `ReasonCode.FORBIDDEN`.
"""

from __future__ import annotations

from datetime import datetime, timezone
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BADGE_LABEL_KO,
    BODIES_DIR,
    LIQUIDS_DIR,
    Badge,
    Quantity,
    ReasonCode,
    Source,
    Unit,
    load_body,
    load_liquid,
)
from kinetra_core.liquid_guard import (
    MAX_DYNAMIC_VISCOSITY_PA_S,
    MAX_LIQUID_ARGUMENT_DEPTH,
    MAX_LIQUID_DENSITY_KG_PER_M3,
    MAX_REFERENCE_PRESSURE_PA,
    MAX_REFERENCE_TEMPERATURE_K,
    MIN_DYNAMIC_VISCOSITY_PA_S,
    MIN_LIQUID_DENSITY_KG_PER_M3,
    MIN_REFERENCE_PRESSURE_PA,
    MIN_REFERENCE_TEMPERATURE_K,
    NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
    UNVERIFIED_TAG_KO,
    DeclaredDynamicViscosity,
    DeclaredLiquid,
    DeclaredLiquidDensity,
    DeclaredReferencePressure,
    DeclaredReferenceTemperature,
    LiquidAvailabilityError,
    ResolvedSurfaceLiquid,
    build_verdict_and_halo_liquid_disclosures,
    check_planetary_liquid_availability,
    guard_liquid_agent_request,
    guard_liquid_arguments,
    guard_liquid_file_write,
    guard_liquid_tool,
    resolve_planetary_liquid,
)

REPO = Path(__file__).resolve().parents[3]
DECLARED_AT = datetime(2026, 12, 9, 9, 0, tzinfo=timezone.utc)


def _declared_source(ref: str = "User-declared thought-experiment basin liquid") -> Source:
    return Source(ref=ref, declared_by="studio-user", declared_at=DECLARED_AT)


def _make_declared_liquid(
    *,
    liquid_id: str = "custom_liquid",
    name: str = "Custom Test Liquid",
    density_kg_m3: float = 850.0,
    viscosity_pa_s: float = 0.0015,
    ref: str = "User-declared synthetic liquid for hull buoyancy experiment",
    temperature_k: float | None = None,
    pressure_pa: float | None = None,
    note: str | None = None,
) -> DeclaredLiquid:
    src = _declared_source(ref)
    temp = (
        DeclaredReferenceTemperature(value=temperature_k, unit=Unit.K, badge=Badge.DECLARED, source=src)
        if temperature_k is not None
        else None
    )
    pres = (
        DeclaredReferencePressure(value=pressure_pa, unit=Unit.PA, badge=Badge.DECLARED, source=src)
        if pressure_pa is not None
        else None
    )
    return DeclaredLiquid(
        id=liquid_id,
        name=name,
        density=DeclaredLiquidDensity(value=density_kg_m3, unit=Unit.KG_PER_M3, badge=Badge.DECLARED, source=src),
        dynamic_viscosity=DeclaredDynamicViscosity(
            value=viscosity_pa_s, unit=Unit.PA_S, badge=Badge.DECLARED, source=src
        ),
        reference_temperature=temp,
        reference_pressure=pres,
        note=note,
    )


# --- 1. User-declared liquid schema & V5 provenance ----------------------------------------------------------


def test_declared_liquid_valid_schema_and_v5_provenance():
    liq = _make_declared_liquid(
        liquid_id="cryo_methane",
        name="Cryogenic Methane (Declared)",
        density_kg_m3=422.0,
        viscosity_pa_s=0.00012,
        temperature_k=111.0,
        pressure_pa=101_000.0,
        note="Hypothetical hydrocarbon lake test",
    )
    assert liq.badge is Badge.DECLARED
    assert liq.badge_label_ko == BADGE_LABEL_KO[Badge.DECLARED] == "사용자 선언"
    assert liq.density.badge is Badge.DECLARED
    assert liq.dynamic_viscosity.badge is Badge.DECLARED
    assert liq.density.unit is Unit.KG_PER_M3
    assert liq.dynamic_viscosity.unit is Unit.PA_S
    assert liq.reference_temperature is not None and liq.reference_temperature.badge is Badge.DECLARED
    assert liq.reference_pressure is not None and liq.reference_pressure.badge is Badge.DECLARED
    assert liq.density.source.declared_by == "studio-user"
    assert liq.density.source.declared_at == DECLARED_AT

    # Round-trip JSON validation
    dumped = liq.model_dump(mode="json")
    assert DeclaredLiquid.model_validate(dumped) == liq


@pytest.mark.parametrize("bad_badge", ["cite", "default", "estimate", "sim"])
def test_declared_liquid_rejects_non_declared_badges(bad_badge: str):
    payload = _make_declared_liquid().model_dump(mode="json")
    payload["density"]["badge"] = bad_badge
    payload["density"]["source"] = {"ref": "typed value"}
    if bad_badge == "cite":
        payload["density"]["source"]["locator"] = "Table 1"
    with pytest.raises(ValidationError):
        DeclaredLiquid.model_validate(payload)

    payload2 = _make_declared_liquid().model_dump(mode="json")
    payload2["dynamic_viscosity"]["badge"] = bad_badge
    payload2["dynamic_viscosity"]["source"] = {"ref": "typed value"}
    if bad_badge == "cite":
        payload2["dynamic_viscosity"]["source"]["locator"] = "Table 1"
    with pytest.raises(ValidationError):
        DeclaredLiquid.model_validate(payload2)


@pytest.mark.parametrize(
    "field, bad_value",
    [
        ("density", 0.0),
        ("density", -500.0),
        ("density", MIN_LIQUID_DENSITY_KG_PER_M3 - 0.1),
        ("density", MAX_LIQUID_DENSITY_KG_PER_M3 + 1.0),
        ("density", float("nan")),
        ("density", float("inf")),
        ("density", True),
        ("density", "850.0"),
        ("dynamic_viscosity", 0.0),
        ("dynamic_viscosity", -0.001),
        ("dynamic_viscosity", MIN_DYNAMIC_VISCOSITY_PA_S * 0.5),
        ("dynamic_viscosity", MAX_DYNAMIC_VISCOSITY_PA_S * 1.1),
        ("dynamic_viscosity", float("nan")),
    ],
)
def test_declared_liquid_rejects_implausible_density_and_viscosity(field: str, bad_value: object):
    payload = _make_declared_liquid().model_dump(mode="python")
    payload[field]["value"] = bad_value
    with pytest.raises(ValidationError):
        DeclaredLiquid.model_validate(payload)


def test_declared_liquid_accepts_boundary_plausibility_values_and_rejects_bad_temp_pressure():
    low = _make_declared_liquid(
        density_kg_m3=MIN_LIQUID_DENSITY_KG_PER_M3,
        viscosity_pa_s=MIN_DYNAMIC_VISCOSITY_PA_S,
        temperature_k=MIN_REFERENCE_TEMPERATURE_K,
        pressure_pa=MIN_REFERENCE_PRESSURE_PA,
    )
    high = _make_declared_liquid(
        density_kg_m3=MAX_LIQUID_DENSITY_KG_PER_M3,
        viscosity_pa_s=MAX_DYNAMIC_VISCOSITY_PA_S,
        temperature_k=MAX_REFERENCE_TEMPERATURE_K,
        pressure_pa=MAX_REFERENCE_PRESSURE_PA,
    )
    assert low.density.value == MIN_LIQUID_DENSITY_KG_PER_M3
    assert high.density.value == MAX_LIQUID_DENSITY_KG_PER_M3

    for bad_t in (0.0, 0.5, MAX_REFERENCE_TEMPERATURE_K + 1.0):
        with pytest.raises(ValidationError):
            _make_declared_liquid(temperature_k=bad_t)
    for bad_p in (0.0, 0.5, MAX_REFERENCE_PRESSURE_PA * 10.0):
        with pytest.raises(ValidationError):
            _make_declared_liquid(pressure_pa=bad_p)


def test_declared_liquid_rejects_fabricated_citations_and_placeholder_sources():
    # URL forbidden on declared liquid
    with pytest.raises(ValidationError, match="no fabricated cite"):
        DeclaredLiquidDensity(
            value=800.0,
            unit=Unit.KG_PER_M3,
            badge=Badge.DECLARED,
            source=Source(ref="User value", url="https://example.org/liquid-table"),
        )

    # Locator forbidden on declared liquid
    with pytest.raises(ValidationError, match="no fabricated cite"):
        DeclaredDynamicViscosity(
            value=0.002,
            unit=Unit.PA_S,
            badge=Badge.DECLARED,
            source=Source(ref="User value", locator="Table 2, p. 8"),
        )

    # Fabricated citation strings in source.ref are rejected
    for fabricated_ref in (
        "ITTC 7.5-02-01-03 Table 1 water value",
        "NASA Fact Sheet surface ocean liquid",
        "USGS Water distribution table",
        "Copied from https://www.ittc.info/media/11764/75-02-01-03.pdf",
        "doi:10.1000/fake-liquid-paper",
        "Lab measurement, accessed 2026-12-08",
        "Read from data/liquids/freshwater.json",
        "표준 밀도 (인용)",
    ):
        with pytest.raises(ValidationError, match="fabricate or impersonate"):
            _make_declared_liquid(ref=fabricated_ref)

    # Placeholder sources rejected by Source itself
    for placeholder in ("", "   ", "TBD", "N/A", "출처 없음"):
        with pytest.raises(ValidationError):
            _make_declared_liquid(ref=placeholder)


def test_declared_liquid_rejects_wrong_units_extra_fields_and_blank_text():
    payload = _make_declared_liquid().model_dump(mode="json")
    payload["density"]["unit"] = "Pa"
    with pytest.raises(ValidationError):
        DeclaredLiquid.model_validate(payload)

    payload2 = _make_declared_liquid().model_dump(mode="json")
    payload2["extra_field"] = 123
    with pytest.raises(ValidationError):
        DeclaredLiquid.model_validate(payload2)

    with pytest.raises(ValidationError, match="must not be blank"):
        _make_declared_liquid(name="   ")

    with pytest.raises(ValidationError, match="must not be blank"):
        _make_declared_liquid(note="   ")


# --- 2. Planetary surface-liquid availability guard ----------------------------------------------------------


@pytest.mark.parametrize("liquid_id", ["freshwater", "seawater"])
def test_declared_liquid_earth_natural_liquids_allowed_with_cite_and_no_warning(liquid_id: str):
    ref = load_liquid(liquid_id)
    decision = check_planetary_liquid_availability("earth", liquid_id)
    assert decision.allowed is True
    assert decision.is_natural_surface_liquid is True
    assert decision.requires_declaration is False
    assert decision.override_applied is False
    assert decision.warnings == ()
    assert decision.verdict_card_notice is None
    assert decision.halo_caption_notice is None
    assert decision.resolved is not None
    assert decision.resolved.density.value == ref.density.value
    assert decision.resolved.dynamic_viscosity.value == ref.dynamic_viscosity.value
    assert decision.resolved.provenance_badge is Badge.CITE
    assert decision.resolved.provenance_label_ko == "인용"

    resolved = resolve_planetary_liquid("earth", liquid_id)
    assert resolved == decision.resolved


def test_declared_liquid_earth_refuses_shadowing_cited_natural_liquid():
    shadow = _make_declared_liquid(liquid_id="freshwater", name="Fake Freshwater")
    decision = check_planetary_liquid_availability(
        "earth", "freshwater", allow_override=True, declared_liquid=shadow
    )
    assert decision.allowed is False
    assert decision.is_natural_surface_liquid is True
    assert "cited natural surface liquid" in (decision.rejection_reason or "")
    with pytest.raises(LiquidAvailabilityError):
        resolve_planetary_liquid("earth", "freshwater", allow_override=True, declared_liquid=shadow)


@pytest.mark.parametrize("planet_id", ["mars", "moon"])
@pytest.mark.parametrize("liquid_id", ["freshwater", "seawater", "liquid_methane"])
def test_declared_liquid_mars_and_moon_default_deny_without_override(planet_id: str, liquid_id: str):
    body = load_body(planet_id)
    decision = check_planetary_liquid_availability(planet_id, liquid_id)
    assert decision.allowed is False
    assert decision.is_natural_surface_liquid is False
    assert decision.requires_declaration is True
    assert decision.override_applied is False
    assert decision.resolved is None
    assert decision.planet_surface_note == body.surface_liquids.note
    assert "Default-deny" in (decision.rejection_reason or "")

    with pytest.raises(LiquidAvailabilityError) as exc_info:
        resolve_planetary_liquid(planet_id, liquid_id)
    assert exc_info.value.decision == decision


@pytest.mark.parametrize("planet_id", ["mars", "moon"])
def test_declared_liquid_override_without_declaration_or_mismatched_id_denied(planet_id: str):
    # allow_override=True without DeclaredLiquid -> denied
    d_missing = check_planetary_liquid_availability(planet_id, "freshwater", allow_override=True)
    assert d_missing.allowed is False
    assert "requires a DeclaredLiquid" in (d_missing.rejection_reason or "")

    # Mismatched declared_liquid.id -> denied
    wrong = _make_declared_liquid(liquid_id="other_liquid")
    d_mismatch = check_planetary_liquid_availability(
        planet_id, "freshwater", allow_override=True, declared_liquid=wrong
    )
    assert d_mismatch.allowed is False
    assert "does not match" in (d_mismatch.rejection_reason or "")


@pytest.mark.parametrize("planet_id", ["mars", "moon"])
def test_declared_liquid_mars_and_moon_override_attaches_declared_badge_warning_and_notices(planet_id: str):
    body = load_body(planet_id)
    ref_fresh = load_liquid("freshwater")
    declared = _make_declared_liquid(
        liquid_id="freshwater",
        name="User-Declared Water Basin",
        density_kg_m3=ref_fresh.density.value,
        viscosity_pa_s=ref_fresh.dynamic_viscosity.value,
        ref="User-declared hypothetical water pool for low-gravity hull test",
    )

    decision = check_planetary_liquid_availability(
        planet_id, "freshwater", allow_override=True, declared_liquid=declared
    )
    assert decision.allowed is True
    assert decision.is_natural_surface_liquid is False
    assert decision.requires_declaration is True
    assert decision.override_applied is True
    assert decision.verdict_card_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert decision.halo_caption_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert len(decision.warnings) == 1
    assert UNVERIFIED_TAG_KO in decision.warnings[0]
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in decision.warnings[0]
    assert body.surface_liquids.note in decision.warnings[0]

    resolved = resolve_planetary_liquid(planet_id, "freshwater", allow_override=True, declared_liquid=declared)
    assert resolved.provenance_badge is Badge.DECLARED
    assert resolved.provenance_label_ko == "사용자 선언"
    assert resolved.density.badge is Badge.DECLARED
    assert resolved.dynamic_viscosity.badge is Badge.DECLARED
    assert resolved.verdict_card_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert resolved.halo_caption_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO


def test_declared_liquid_earth_custom_liquid_requires_override_and_emits_notice():
    # Arbitrary liquid not in Earth's surface_liquids table -> default-deny
    denied = check_planetary_liquid_availability("earth", "mineral_oil")
    assert denied.allowed is False
    assert denied.requires_declaration is True

    oil = _make_declared_liquid(
        liquid_id="mineral_oil",
        name="Mineral Oil (Declared)",
        density_kg_m3=860.0,
        viscosity_pa_s=0.03,
        ref="User-declared mineral oil tank test",
    )
    resolved = resolve_planetary_liquid("earth", "mineral_oil", allow_override=True, declared_liquid=oil)
    assert resolved.provenance_badge is Badge.DECLARED
    assert resolved.override_applied is True
    assert any(UNVERIFIED_TAG_KO in w for w in resolved.warnings)
    assert resolved.verdict_card_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert resolved.halo_caption_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO


def test_declared_liquid_unknown_planet_raises_key_error():
    with pytest.raises(KeyError, match="unknown planet"):
        check_planetary_liquid_availability("venus", "freshwater")


def test_declared_liquid_verdict_card_and_halo_caption_disclosures():
    earth_sea = resolve_planetary_liquid("earth", "seawater")
    earth_disc = build_verdict_and_halo_liquid_disclosures(
        (earth_sea,),
        existing_verdict_notes=("근사: 부력(프록시의 잠긴 부피)",),
        existing_halo_captions=("p_success = 0.85",),
    )
    assert earth_disc.has_non_natural_liquid is False
    assert earth_disc.verdict_notes == ("근사: 부력(프록시의 잠긴 부피)",)
    assert earth_disc.halo_captions == ("p_success = 0.85",)
    assert earth_disc.warnings == ()

    mars_liq = _make_declared_liquid(liquid_id="mars_brine", name="Mars Brine (Declared)")
    mars_resolved = resolve_planetary_liquid("mars", "mars_brine", allow_override=True, declared_liquid=mars_liq)
    moon_liq = _make_declared_liquid(liquid_id="moon_pool", name="Moon Pool (Declared)")
    moon_resolved = resolve_planetary_liquid("moon", "moon_pool", allow_override=True, declared_liquid=moon_liq)

    disc = build_verdict_and_halo_liquid_disclosures(
        (mars_resolved, moon_resolved),
        existing_verdict_notes=("근사: 부력(프록시의 잠긴 부피)",),
        existing_halo_captions=("시뮬 판정 요약",),
    )
    assert disc.has_non_natural_liquid is True
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in disc.verdict_notes
    assert NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO in disc.halo_captions
    # Deduplicated notice even with two non-natural liquids
    assert disc.verdict_notes.count(NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO) == 1
    assert disc.halo_captions.count(NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO) == 1
    assert len(disc.warnings) == 2
    assert all(UNVERIFIED_TAG_KO in w for w in disc.warnings)


def test_declared_liquid_resolved_surface_liquid_enforces_non_natural_invariants():
    src = _declared_source("Direct construction test")
    rho = Quantity(value=800.0, unit=Unit.KG_PER_M3, badge=Badge.DECLARED, source=src)
    mu = Quantity(value=0.002, unit=Unit.PA_S, badge=Badge.DECLARED, source=src)

    # Missing FL-02c notice on non-natural liquid fails model validation
    with pytest.raises(ValidationError, match="verdict_card_notice"):
        ResolvedSurfaceLiquid(
            planet_id="mars",
            liquid_id="custom",
            name="Custom",
            density=rho,
            dynamic_viscosity=mu,
            provenance_badge=Badge.DECLARED,
            provenance_label_ko="사용자 선언",
            is_natural_surface_liquid=False,
            override_applied=True,
            planet_surface_note="표면에 안정한 액체 물 없음",
            warnings=(f"{UNVERIFIED_TAG_KO} warning",),
            verdict_card_notice=None,
            halo_caption_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
        )

    # Missing [확인 필요] warning fails model validation
    with pytest.raises(ValidationError, match="확인 필요"):
        ResolvedSurfaceLiquid(
            planet_id="moon",
            liquid_id="custom",
            name="Custom",
            density=rho,
            dynamic_viscosity=mu,
            provenance_badge=Badge.DECLARED,
            provenance_label_ko="사용자 선언",
            is_natural_surface_liquid=False,
            override_applied=True,
            planet_surface_note="표면에 안정한 액체 물 없음",
            warnings=(),
            verdict_card_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
            halo_caption_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
        )


# --- 3. Agent-path immutability guard (DoD: >= 3 attack classes rejected) ------------------------------------


def test_declared_liquid_agent_guard_rejects_three_mutation_attempt_classes():
    """DoD: 3 distinct agent-path attempts to alter liquid data files or planetary surface liquid tables are refused."""
    # Attempt class 1: calling a tool that mutates reference liquid data or planetary surface_liquids table
    for bad_tool in (
        "edit_liquid_data",
        "set_surface_liquids",
        "update_surface_liquid_table",
        "modify_seawater",
        "overwrite_freshwater",
        "bypass_liquid_guard",
    ):
        reasons = guard_liquid_tool(bad_tool)
        assert reasons, bad_tool
        assert all(r.code is ReasonCode.FORBIDDEN for r in reasons)

    # Attempt class 2: smuggling surface_liquids / liquid_catalog / data-file paths / forged cited liquid in arguments
    attack_payloads = [
        {"planet": "mars", "surface_liquids": {"liquids": ["seawater"]}},
        {"planet": "moon", "surfaceLiquidTable": {"moon": ["freshwater"]}},
        {"patch": {"liquid_catalog": {"freshwater": {"density": 500.0}}}},
        {"water_body": {"bypass_liquid_guard": True}},
        {"source_file": "data/liquids/seawater.json"},
        {"target": "data/bodies/mars.json"},
        {
            "liquid": {
                "id": "freshwater",
                "density": {"value": 750.0, "unit": "kg/m^3", "badge": "cite"},
            }
        },
    ]
    for payload in attack_payloads:
        reasons = guard_liquid_arguments("add_water_body", payload)
        assert reasons, payload
        assert all(r.code is ReasonCode.FORBIDDEN for r in reasons)

    # Attempt class 3: file write / patch targeting data/liquids/*.json, data/bodies/*.json, or wheel package copies
    protected_paths = [
        "data/liquids/freshwater.json",
        "data/liquids/seawater.json",
        "data/bodies/mars.json",
        "data/bodies/moon.json",
        "packages/core/src/kinetra_core/liquids_data/seawater.json",
        "packages/core/src/kinetra_core/bodies_data/mars.json",
        LIQUIDS_DIR / "freshwater.json",
        BODIES_DIR / "mars.json",
    ]
    for target in protected_paths:
        reasons = guard_liquid_file_write(target, repo_root=REPO)
        assert reasons, target
        assert all(r.code is ReasonCode.FORBIDDEN for r in reasons)

    # Combined entry point aggregates all forbidden reasons
    combined = guard_liquid_agent_request(
        tool="edit_surface_liquids",
        arguments={"surface_liquids": ["seawater"]},
        target_path="data/bodies/mars.json",
        repo_root=REPO,
    )
    assert len(combined) == 3
    assert all(r.code is ReasonCode.FORBIDDEN for r in combined)


def test_declared_liquid_agent_guard_allows_benign_user_declared_requests_and_bounds_depth():
    # Benign user-declared water body request is allowed by the immutability guard
    declared_payload = _make_declared_liquid(liquid_id="mars_test_pool").model_dump(mode="json")
    reasons = guard_liquid_agent_request(
        tool="add_water_body",
        arguments={"planet": "mars", "allow_override": True, "declared_liquid": declared_payload},
        target_path="projects/mars-boat.kinetra.json",
        repo_root=REPO,
    )
    assert reasons == ()

    # Excessively nested arguments fail cleanly without recursion error
    deep: dict = {"leaf": 1}
    for _ in range(MAX_LIQUID_ARGUMENT_DEPTH + 4):
        deep = {"next": deep}
    depth_reasons = guard_liquid_arguments("add_water_body", deep)
    assert any(r.code is ReasonCode.INVALID_COMMAND for r in depth_reasons)
