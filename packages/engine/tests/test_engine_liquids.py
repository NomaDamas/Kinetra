"""FL-02a engine-level verification (`uv run pytest packages/engine -q -k liquids`).

Verifies that the engine's planet compilation path exposes the cited surface-liquid availability table from
`data/bodies` and reads reference liquid properties from `data/liquids` without hardcoded density literals.
"""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    LIQUID_IDS,
    LIQUIDS_DIR,
    Badge,
    has_natural_surface_liquid,
    load_body,
    load_liquid,
    load_liquids,
    surface_liquid_table,
)


def test_engine_liquids_catalog_and_surface_table_are_accessible():
    liquids = load_liquids()
    assert tuple(liquids) == LIQUID_IDS == ("freshwater", "seawater")
    for liq in liquids.values():
        assert liq.density.badge is Badge.CITE
        assert liq.dynamic_viscosity.badge is Badge.CITE
        assert liq.density.value > 0
        assert liq.dynamic_viscosity.value > 0

    table = surface_liquid_table()
    assert set(table["earth"].liquids) == {"seawater", "freshwater"}
    assert table["mars"].liquids == ()
    assert table["moon"].liquids == ()
    assert has_natural_surface_liquid("earth", "seawater")
    assert not has_natural_surface_liquid("mars", "seawater")
    assert not has_natural_surface_liquid("moon", "freshwater")
    for planet_id in ("earth", "mars", "moon"):
        assert load_body(planet_id).surface_liquids == table[planet_id]


def test_engine_liquids_rejects_empty_source_file(tmp_path: Path):
    raw = json.loads((LIQUIDS_DIR / "seawater.json").read_text(encoding="utf-8"))
    raw["density"]["source"]["ref"] = ""
    (tmp_path / "seawater.json").write_text(json.dumps(raw), encoding="utf-8")
    with pytest.raises(ValidationError):
        load_liquid("seawater", directory=tmp_path)
