"""FL-02a: liquid data files, planetary surface liquid table, loader, and density literal scan (`-k liquids`).

The numbers live in `data/liquids/{freshwater,seawater}.json` and surface liquid availability lives in
`data/bodies/{earth,mars,moon}.json`. Tests verify schema validation, V5 provenance/badge rules, source cross-checks
against ITTC 7.5-02-01-03 (Rev. 03, 2024) and NASA/USGS surface water records, rejection of empty/missing sources,
wheel packaging, and that no engine or client code hardcodes water/seawater density literals.
"""

from __future__ import annotations

import json
import re
import tokenize
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BODIES_DIR,
    BODY_IDS,
    LIQUID_IDS,
    LIQUIDS_DIR,
    Badge,
    Body,
    DynamicViscosity,
    Liquid,
    LiquidDensity,
    ReferencePressure,
    ReferenceTemperature,
    SurfaceLiquids,
    Unit,
    has_natural_surface_liquid,
    load_bodies,
    load_body,
    load_liquid,
    load_liquids,
    surface_liquid_table,
)

from test_bodies import CODE_ROOTS, CODE_SUFFIXES, SKIP_DIRS, file_numbers

REPO = Path(__file__).resolve().parents[3]


def raw_liquid(liquid_id: str) -> dict:
    return json.loads((LIQUIDS_DIR / f"{liquid_id}.json").read_text(encoding="utf-8"))


def raw_body(body_id: str) -> dict:
    return json.loads((BODIES_DIR / f"{body_id}.json").read_text(encoding="utf-8"))


def liquid_quantities(liquid: Liquid) -> dict:
    return {
        "density": liquid.density,
        "dynamic_viscosity": liquid.dynamic_viscosity,
        "reference_temperature": liquid.reference_temperature,
        "reference_pressure": liquid.reference_pressure,
    }


# --- liquid data files & loader -------------------------------------------------------------------------------


def test_liquids_load_with_expected_ids_and_files():
    liquids = load_liquids()
    assert tuple(liquids) == LIQUID_IDS == ("freshwater", "seawater")
    for lid, liq in liquids.items():
        assert liq.id == lid
        assert isinstance(liq.density, LiquidDensity)
        assert isinstance(liq.dynamic_viscosity, DynamicViscosity)
        assert isinstance(liq.reference_temperature, ReferenceTemperature)
        assert isinstance(liq.reference_pressure, ReferencePressure)
    assert sorted(p.name for p in LIQUIDS_DIR.glob("*.json")) == ["freshwater.json", "seawater.json"]


def test_liquids_every_item_has_cite_badge_source_locator_url_and_access_date():
    for liq in load_liquids().values():
        assert liq.unverified == ()
        for name, q in liquid_quantities(liq).items():
            assert q.badge is Badge.CITE, (liq.id, name)
            assert re.search(r"accessed \d{4}-\d{2}-\d{2}", q.source.ref), (liq.id, name, "no access date")
            assert q.source.locator, (liq.id, name)
            assert q.source.url and q.source.url.startswith("https://"), (liq.id, name)


def test_liquids_units_are_si_and_closed_vocabulary():
    for liq in load_liquids().values():
        assert liq.density.unit is Unit.KG_PER_M3
        assert liq.dynamic_viscosity.unit is Unit.PA_S
        assert liq.reference_temperature.unit is Unit.K
        assert liq.reference_pressure.unit is Unit.PA


@pytest.mark.parametrize(
    "liquid_id, rho, mu, temp_k, pres_pa, salinity",
    [
        ("freshwater", 998.2072, 0.001002, 293.15, 101325.0, 0.0),
        ("seawater", 1026.021, 0.00122, 288.15, 101325.0, 35.16504),
    ],
)
def test_liquids_values_match_ittc_75_02_01_03_rev03(liquid_id, rho, mu, temp_k, pres_pa, salinity):
    """Exact values printed in ITTC 7.5-02-01-03 Rev. 03 (2024): Table 1 (fresh water, 20 C) and Table 3 (seawater, 15 C)."""
    liq = load_liquid(liquid_id)
    assert liq.density.value == rho
    assert liq.dynamic_viscosity.value == mu
    assert liq.reference_temperature.value == temp_k
    assert liq.reference_pressure.value == pres_pa
    assert liq.salinity_g_per_kg == salinity


def test_liquids_physical_ordering_and_kinematic_viscosity_cross_check():
    fw = load_liquid("freshwater")
    sw = load_liquid("seawater")
    assert sw.density.value > fw.density.value
    assert sw.dynamic_viscosity.value > fw.dynamic_viscosity.value
    assert sw.salinity_g_per_kg > fw.salinity_g_per_kg == 0.0
    # Cross-check kinematic viscosity nu = mu / rho against ITTC Table 1 (1.0034e-6 m^2/s) and Table 3 (1.1892e-6 m^2/s)
    assert fw.dynamic_viscosity.value / fw.density.value == pytest.approx(1.0034e-6, rel=1e-3)
    assert sw.dynamic_viscosity.value / sw.density.value == pytest.approx(1.1892e-6, rel=1e-3)


def test_liquids_rejects_empty_missing_or_placeholder_source(tmp_path):
    """DoD: loader rejects liquid entries with empty or missing source fields."""
    # Missing source key altogether
    d = raw_liquid("freshwater")
    del d["density"]["source"]
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    # Empty ref string
    d = raw_liquid("freshwater")
    d["density"]["source"]["ref"] = ""
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    # Whitespace-only ref string
    d = raw_liquid("seawater")
    d["dynamic_viscosity"]["source"]["ref"] = "   "
    with pytest.raises(ValidationError, match="letter or digit"):
        Liquid.model_validate(d)

    # Placeholder ref string
    for placeholder in ("TBD", "TODO", "N/A", "출처 없음", "미정"):
        d = raw_liquid("seawater")
        d["density"]["source"]["ref"] = placeholder
        with pytest.raises(ValidationError, match="placeholder"):
            Liquid.model_validate(d)

    # Cited entry with empty/missing locator and url
    d = raw_liquid("freshwater")
    del d["density"]["source"]["locator"], d["density"]["source"]["url"]
    with pytest.raises(ValidationError, match="locator or source.url"):
        Liquid.model_validate(d)

    # Same rejection through load_liquid(directory=...)
    bad_file = tmp_path / "freshwater.json"
    d = raw_liquid("freshwater")
    d["density"]["source"]["ref"] = ""
    bad_file.write_text(json.dumps(d), encoding="utf-8")
    with pytest.raises(ValidationError):
        load_liquid("freshwater", directory=tmp_path)


def test_liquids_rejects_wrong_units_nonpositive_values_extra_fields_and_bad_badges():
    d = raw_liquid("freshwater")
    d["density"]["unit"] = "Pa"
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    d = raw_liquid("freshwater")
    d["dynamic_viscosity"]["unit"] = "Pa"
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    for field in ("density", "dynamic_viscosity", "reference_temperature", "reference_pressure"):
        d = raw_liquid("seawater")
        d[field]["value"] = 0.0
        with pytest.raises(ValidationError):
            Liquid.model_validate(d)

    d = raw_liquid("seawater")
    d["salinity_g_per_kg"] = -1.0
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    d = raw_liquid("seawater")
    d["wave_height"] = 1.0
    with pytest.raises(ValidationError):
        Liquid.model_validate(d)

    for badge in ("sim", "declared"):
        d = raw_liquid("freshwater")
        d["density"]["badge"] = badge
        d["density"]["source"] = {"ref": "typed by a user", "locator": "x"}
        if badge == "declared":
            d["density"]["source"]["declared_by"] = "user"
        with pytest.raises(ValidationError, match="cite, default or estimate"):
            Liquid.model_validate(d)


def test_liquids_unverified_must_match_badges():
    d = raw_liquid("freshwater")
    d["density"]["badge"] = "estimate"
    with pytest.raises(ValidationError, match="must be listed in unverified"):
        Liquid.model_validate(d)
    d["unverified"] = [{"item": "density", "reason": "estimated value for test"}]
    assert Liquid.model_validate(d).unverified[0].item == "density"

    d2 = raw_liquid("freshwater")
    d2["unverified"] = [{"item": "density", "reason": "cited but marked unverified"}]
    with pytest.raises(ValidationError, match="listed in unverified"):
        Liquid.model_validate(d2)


def test_liquids_loader_errors_and_custom_directory(tmp_path):
    with pytest.raises(KeyError, match="unknown liquid"):
        load_liquid("mercury")
    with pytest.raises(FileNotFoundError, match="not found"):
        load_liquid("freshwater", directory=tmp_path)
    d = raw_liquid("freshwater")
    (tmp_path / "freshwater.json").write_text(json.dumps({**d, "id": "seawater"}), encoding="utf-8")
    with pytest.raises(ValueError, match="must equal the file name"):
        load_liquid("freshwater", directory=tmp_path)
    (tmp_path / "freshwater.json").write_text(json.dumps(d), encoding="utf-8")
    assert load_liquid("freshwater", directory=tmp_path) == load_liquid("freshwater")


def test_liquids_wheel_carries_the_data_as_package_data():
    cfg = (REPO / "packages" / "core" / "pyproject.toml").read_text(encoding="utf-8")
    assert '"../../data/liquids" = "kinetra_core/liquids_data"' in cfg
    assert (REPO / "data" / "liquids").is_dir()


# --- planetary surface liquid availability table --------------------------------------------------------------


def test_liquids_planetary_surface_table_matches_bodies_and_liquids():
    table = surface_liquid_table()
    assert tuple(table) == BODY_IDS == ("earth", "mars", "moon")
    known_liquids = set(load_liquids())

    # Earth has both seawater and freshwater naturally on the surface
    earth = table["earth"]
    assert isinstance(earth, SurfaceLiquids)
    assert set(earth.liquids) == {"seawater", "freshwater"}
    assert has_natural_surface_liquid("earth", "seawater") is True
    assert has_natural_surface_liquid("earth", "freshwater") is True
    assert has_natural_surface_liquid("earth", "methane") is False

    # Mars and Moon have no stable surface liquid water, with honest cited notes
    for planet_id in ("mars", "moon"):
        entry = table[planet_id]
        assert entry.liquids == ()
        assert "표면에 안정한 액체 물 없음" in entry.note
        assert has_natural_surface_liquid(planet_id, "seawater") is False
        assert has_natural_surface_liquid(planet_id, "freshwater") is False

    # Every planet's surface_liquids entry is cited with source, locator, https url, and access date
    for planet_id, entry in table.items():
        assert set(entry.liquids) <= known_liquids, planet_id
        assert entry.badge is Badge.CITE, planet_id
        assert re.search(r"accessed \d{4}-\d{2}-\d{2}", entry.source.ref), planet_id
        assert entry.source.locator, planet_id
        assert entry.source.url and entry.source.url.startswith("https://"), planet_id
        assert load_body(planet_id).surface_liquids == entry


def test_liquids_body_rejects_missing_empty_or_invalid_surface_liquids():
    d = raw_body("mars")
    del d["surface_liquids"]
    with pytest.raises(ValidationError):
        Body.model_validate(d)

    d = raw_body("mars")
    d["surface_liquids"]["source"]["ref"] = ""
    with pytest.raises(ValidationError):
        Body.model_validate(d)

    d = raw_body("earth")
    d["surface_liquids"]["liquids"] = ["seawater", "seawater"]
    with pytest.raises(ValidationError, match="duplicate liquid id"):
        Body.model_validate(d)

    d = raw_body("moon")
    d["surface_liquids"]["note"] = "   "
    with pytest.raises(ValidationError, match="must not be blank"):
        Body.model_validate(d)


# --- no liquid density literal in engine or client code -------------------------------------------------------
#
# Mirrors `test_bodies_no_gravity_literal_in_engine_or_client_code`:
# Scans code files under CODE_ROOTS (excluding tests, build output, spikes, schemas, and non-code JSON data fixtures).
# Flags any bare numeric literal within 0.3% of a reference liquid density (`data/liquids/*.json`: freshwater 998.2072,
# seawater 1026.021 -> catches 997, 998, 998.2, 998.21, 999, 1025, 1026, 1026.02, 1027, 1028, etc.).
# Exact integers `1000` (ms/s, mm/m, WS close code) and `1024` (KiB, texture px) are ubiquitous outside fluid physics;
# they are flagged when the line carries a fluid/density context token (`density`, `rho`, `liquid`, `water`, `fluid`,
# `buoyancy`, `freshwater`, `seawater`).
# A line carrying `liquid-density-scan: ok <reason>` is exempt; no reason, no exemption.

LIQUID_CODE_SUFFIXES = CODE_SUFFIXES - {".json"}
LIQUID_DENSITY_RELATIVE_TOLERANCE = 0.003
DENSITY_CONTEXT = re.compile(r"(?:density|rho|liquid|water|fluid|buoyancy|freshwater|seawater)", re.IGNORECASE)
LIQUID_EXEMPT = re.compile(r"liquid-density-scan: ok\s+\S")
UBIQUITOUS_NON_LIQUID_INTEGERS = frozenset({1000.0, 1024.0})


def liquid_density_values() -> list[float]:
    return sorted(liq.density.value for liq in load_liquids().values())


def is_liquid_density_like(value: float, line: str, densities: list[float] | None = None) -> bool:
    targets = densities if densities is not None else liquid_density_values()
    if not any(abs(value - d) <= LIQUID_DENSITY_RELATIVE_TOLERANCE * d for d in targets):
        return False
    if value in UBIQUITOUS_NON_LIQUID_INTEGERS and not DENSITY_CONTEXT.search(line):
        return False
    return True


def scan_for_liquid_density_literals(root: Path, roots=CODE_ROOTS) -> list[str]:
    densities = liquid_density_values()
    hits: list[str] = []
    for r in roots:
        base = root / r
        if not base.exists():
            continue
        for p in sorted(base.rglob("*")):
            if not p.is_file() or p.suffix not in LIQUID_CODE_SUFFIXES or SKIP_DIRS & set(p.relative_to(base).parts):
                continue
            src = p.read_text(encoding="utf-8", errors="replace")
            lines = src.splitlines()
            try:
                found = list(file_numbers(p, src))
            except (tokenize.TokenError, SyntaxError, IndentationError) as e:
                hits.append(f"{p.relative_to(root)}: cannot be scanned ({e})")
                continue
            for n, tok in found:
                try:
                    value = float(tok.replace("_", ""))
                except ValueError:
                    continue
                line = lines[n - 1]
                if is_liquid_density_like(value, line, densities) and not LIQUID_EXEMPT.search(line):
                    hits.append(f"{p.relative_to(root)}:{n}: {tok}")
    return hits


def test_liquids_no_density_literal_in_engine_or_client_code():
    """DoD: no hardcoded water/seawater density literals in engine or client code."""
    assert scan_for_liquid_density_literals(REPO) == []


def _plant(tmp_path: Path, name: str, text: str) -> str:
    f = tmp_path / "packages" / "engine" / "src" / name
    f.parent.mkdir(parents=True, exist_ok=True)
    f.write_text(text, encoding="utf-8")
    return f"packages/engine/src/{name}"


@pytest.mark.parametrize(
    "literal",
    ["998.2072", "998.2", "998", "997", "999", "9.982e2", "1026.021", "1026", "1025", "1025.0", "1027", "1.025e3", "1025f"],
)
def test_liquids_density_scan_catches_water_and_seawater_spellings(tmp_path, literal):
    _plant(tmp_path, "buoy.py", f"RHO = {literal.rstrip('fF')}\n")
    _plant(tmp_path, "water.ts", f"const rho = {literal};\n")
    hits = scan_for_liquid_density_literals(tmp_path)
    assert {h.split(":")[0].rsplit("/", 1)[1] for h in hits} == {"buoy.py", "water.ts"}


def test_liquids_density_scan_handles_1000_context_comments_and_exemptions(tmp_path):
    # 1000 in water/density context IS flagged
    rel = _plant(tmp_path, "bad.py", "WATER_DENSITY = 1000.0\n")
    assert scan_for_liquid_density_literals(tmp_path) == [f"{rel}:1: 1000.0"]

    # Non-density 1000 (ms/s) and 1024 (bytes/px) and comments/strings are NOT flagged
    _plant(tmp_path, "bad.py", "TIMEOUT_MS = 1000\nBUF = 1024\n# water density is 998.2\ns = '1025'\n")
    assert scan_for_liquid_density_literals(tmp_path) == []

    # Exemption requires a reason
    _plant(tmp_path, "ex.py", "WATER_DENSITY = 1000.0  # liquid-density-scan: ok\n")
    assert len(scan_for_liquid_density_literals(tmp_path)) == 1
    _plant(tmp_path, "ex.py", "WATER_DENSITY = 1000.0  # liquid-density-scan: ok intentional fixture\n")
    assert scan_for_liquid_density_literals(tmp_path) == []
