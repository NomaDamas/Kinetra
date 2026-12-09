"""W-03d: Mars atmospheric density uncertainty distribution assumption builder, Monte Carlo sampler,
verdict assumption table composition, and analytical terminal-speed sensitivity cross-checks.

Run:
    uv run pytest packages/core/tests/test_mars_atmosphere.py packages/core/tests/test_bodies.py packages/core/tests/test_liquids.py -q
"""

from __future__ import annotations

import json
import math
import re
from pathlib import Path

import pytest
from pydantic import ValidationError

from kinetra_core import (
    BODIES_DIR,
    PLANET_CONSTANT_NAMES,
    Assumption,
    AssumptionTable,
    Badge,
    Body,
    Confidence,
    FixedDistribution,
    NormalDistribution,
    Project,
    UniformDistribution,
    Unit,
    VerdictAssumptionTable,
    load_body,
    verdict_assumption_table,
)
from kinetra_core.mars_atmosphere import (
    MARS_ATMOSPHERE_DENSITY_KEY,
    MARS_ATMOSPHERE_LABEL_EN,
    MARS_ATMOSPHERE_LABEL_KO,
    MARS_ATMOSPHERE_OUT_OF_SCOPE,
    MARS_BODY_ID,
    MarsAtmosphereCardRow,
    MarsAtmosphereSamplerSummary,
    MarsAtmosphereUncertainty,
    TerminalSpeedSensitivity,
    derive_assumption_seed,
    derive_mars_atmosphere_seed,
    mars_atmosphere_assumption,
    mars_atmosphere_card_row,
    mars_atmosphere_disclosure,
    parse_mars_atmosphere_uncertainty,
    planet_assumption_rows,
    sample_mars_atmosphere_density,
    sample_verdict_assumptions,
    terminal_speed,
    terminal_speed_relative_bounds,
    terminal_speed_sensitivity,
    validate_atmosphere_density_in_support,
    verdict_assumption_table_with_mars_atmosphere,
)

REPO = Path(__file__).resolve().parents[3]
SRC = {"ref": "W-03d test fixture: value chosen by the test", "locator": "test_mars_atmosphere.py"}


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _minimal_project(planet: str, *, assumptions: list | None = None) -> Project:
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "c",
                "operation": "add",
                "primitive": {"kind": "sphere", "radius": _ax(0.05)},
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    }
    material = {
        "id": "mat",
        "name": "Test foam",
        "density": _q(5.0, "kg/m^3"),
        "yield_strength": _q(1.0e6, "Pa"),
        "elastic_modulus": _q(1.0e7, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "ball", "name": "ball", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "ball1",
        "part": "ball",
        "material": "mat",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.0, "y": 0.0, "z": 0.05},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
            "assumptions": {"assumptions": assumptions or []},
        }
    )


def _raw_mars() -> dict:
    return json.loads((BODIES_DIR / "mars.json").read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# 1. Parsing cited NASA NSSDCA Mars density uncertainty from data/bodies/mars.json
# ---------------------------------------------------------------------------


def test_parse_mars_atmosphere_uncertainty_matches_cited_data_file():
    mars = load_body("mars")
    u = parse_mars_atmosphere_uncertainty(mars)
    assert isinstance(u, MarsAtmosphereUncertainty)
    assert u.planet == "mars"
    assert u.unit is Unit.KG_PER_M3
    assert u.nominal == mars.atmosphere_density.value == pytest.approx(0.016, abs=1e-12)
    assert u.half_width == pytest.approx(0.006, abs=1e-12)
    assert u.low == pytest.approx(0.010, abs=1e-12)
    assert u.high == pytest.approx(0.022, abs=1e-12)
    assert u.relative_uncertainty == pytest.approx(0.375, abs=1e-12)
    assert u.accessed_date == "2026-11-11"
    assert u.source_url == mars.atmosphere_density.source.url
    assert u.source_locator == mars.atmosphere_density.source.locator


def test_parse_mars_atmosphere_uncertainty_rejects_non_mars_and_inconsistent_ref():
    for other in ("earth", "moon"):
        with pytest.raises(ValueError, match="Mars only"):
            parse_mars_atmosphere_uncertainty(load_body(other))

    # Missing +/- band in source.ref fails explicitly instead of guessing
    raw = _raw_mars()
    raw["atmosphere_density"]["source"]["ref"] = (
        "NASA NSSDCA Mars Fact Sheet, accessed 2026-11-11. Surface density 0.016 kg/m3."
    )
    with pytest.raises(ValueError, match=r"\+/-"):
        parse_mars_atmosphere_uncertainty(Body.model_validate(raw))

    # Disagreement between stored nominal and source.ref nominal fails
    raw = _raw_mars()
    raw["atmosphere_density"]["value"] = 0.018
    with pytest.raises(ValueError, match="disagrees"):
        parse_mars_atmosphere_uncertainty(Body.model_validate(raw))

    # Disagreement between range bounds and nominal +/- half_width fails
    raw = _raw_mars()
    raw["atmosphere_density"]["source"]["ref"] = raw["atmosphere_density"]["source"]["ref"].replace(
        "range 0.010 to 0.022", "range 0.009 to 0.022"
    )
    with pytest.raises(ValueError, match="range low"):
        parse_mars_atmosphere_uncertainty(Body.model_validate(raw))


def test_parse_mars_atmosphere_uncertainty_reads_custom_directory(tmp_path: Path):
    """Confirms numbers are read dynamically from JSON, never hardcoded in code."""
    raw = _raw_mars()
    raw["atmosphere_density"]["value"] = 0.020
    raw["atmosphere_density"]["source"]["ref"] = (
        "Synthetic Mars test sheet, accessed 2026-12-09. "
        "Surface density ~0.020 +/- 0.005 kg/m3, range 0.015 to 0.025."
    )
    (tmp_path / "mars.json").write_text(json.dumps(raw), encoding="utf-8")

    u = parse_mars_atmosphere_uncertainty(directory=tmp_path)
    assert u.nominal == pytest.approx(0.020)
    assert u.half_width == pytest.approx(0.005)
    assert (u.low, u.high) == pytest.approx((0.015, 0.025))
    assert u.relative_uncertainty == pytest.approx(0.25)

    a = mars_atmosphere_assumption(directory=tmp_path)
    assert a.value.value == pytest.approx(0.020)
    assert isinstance(a.distribution, UniformDistribution)
    assert (a.distribution.low, a.distribution.high) == pytest.approx((0.015, 0.025))


# ---------------------------------------------------------------------------
# 2. Assumption builder: V5 badges, sources, read-only, uniform & normal
# ---------------------------------------------------------------------------


def test_mars_atmosphere_assumption_uniform_provenance_and_contract():
    mars = load_body("mars")
    a = mars_atmosphere_assumption(mars)

    assert isinstance(a, Assumption)
    assert a.key == MARS_ATMOSPHERE_DENSITY_KEY == "atmosphere_density"
    assert a.key in PLANET_CONSTANT_NAMES
    assert a.label == MARS_ATMOSPHERE_LABEL_EN
    assert a.editable is False
    assert a.confidence is Confidence.LOW
    assert a.binding is None

    # Nominal preserves cited NASA NSSDCA quantity verbatim
    assert a.value.value == mars.atmosphere_density.value == pytest.approx(0.016)
    assert a.value.unit is Unit.KG_PER_M3
    assert a.value.badge is Badge.CITE
    assert a.value.source == mars.atmosphere_density.source

    # Distribution shape is an honest estimate (source gives +/- only, not PDF shape)
    d = a.distribution
    assert isinstance(d, UniformDistribution)
    assert d.low == pytest.approx(0.010)
    assert d.high == pytest.approx(0.022)
    assert d.low < a.value.value < d.high
    assert d.badge is Badge.ESTIMATE
    assert d.source.url == mars.atmosphere_density.source.url
    assert d.source.locator == mars.atmosphere_density.source.locator
    assert re.search(r"accessed \d{4}-\d{2}-\d{2}", d.source.ref)
    assert "estimate" in d.source.ref.lower()


def test_mars_atmosphere_assumption_normal_option_is_clipped_estimate():
    a = mars_atmosphere_assumption(distribution_kind="normal", normal_sigma_divisor=2.0)
    d = a.distribution
    assert isinstance(d, NormalDistribution)
    assert d.mean == pytest.approx(0.016)
    assert d.std == pytest.approx(0.003)
    assert d.clip_low == pytest.approx(0.010)
    assert d.clip_high == pytest.approx(0.022)
    assert d.badge is Badge.ESTIMATE
    assert a.value.badge is Badge.CITE
    assert a.editable is False

    with pytest.raises(ValueError, match="normal_sigma_divisor"):
        mars_atmosphere_assumption(distribution_kind="normal", normal_sigma_divisor=0.0)


# ---------------------------------------------------------------------------
# 3. VerdictAssumptionTable composition (W-03c contract: rule C4 preserved)
# ---------------------------------------------------------------------------


def test_mars_atmosphere_rejected_by_project_table_but_composed_in_verdict_table():
    mars = load_body("mars")
    mars_atmo = mars_atmosphere_assumption(mars)

    # Project's stored AssumptionTable MUST still reject planet keys (rule C4)
    with pytest.raises(ValidationError, match="planet constant"):
        AssumptionTable(assumptions=(mars_atmo,))

    own = Assumption.model_validate(
        {
            "key": "payload_mass",
            "label": "Payload mass",
            "value": _q(2.0, "kg"),
            "distribution": {
                "kind": "uniform",
                "low": 1.5,
                "high": 2.5,
                "badge": "declared",
                "source": SRC,
            },
            "confidence": "med",
        }
    )
    project = _minimal_project("mars", assumptions=[own.model_dump(mode="json")])
    table = verdict_assumption_table_with_mars_atmosphere(project.assumptions, mars, project.design)

    assert isinstance(table, VerdictAssumptionTable)
    assert table.planet == "mars"
    assert [r.key for r in table.planet_rows] == ["ground_friction", "atmosphere_density"]
    assert [r.key for r in table.rows] == ["ground_friction", "atmosphere_density", "payload_mass"]
    assert table.row("atmosphere_density") == mars_atmo
    assert table.row("ground_friction") == mars.ground_friction
    assert table.row("payload_mass") == own
    assert all(not r.editable for r in table.planet_rows)


@pytest.mark.parametrize("planet", ["earth", "moon"])
def test_earth_and_moon_verdict_tables_remain_unchanged_out_of_scope(planet: str):
    body = load_body(planet)
    project = _minimal_project(planet)
    base = verdict_assumption_table(project.assumptions, body, project.design)
    composed = verdict_assumption_table_with_mars_atmosphere(project.assumptions, body, project.design)

    assert composed == base
    assert [r.key for r in composed.planet_rows] == ["ground_friction"]
    assert planet_assumption_rows(body) == (body.ground_friction,)
    with pytest.raises(KeyError, match="atmosphere_density"):
        composed.row("atmosphere_density")


def test_validate_atmosphere_density_in_support_enforces_bounds():
    a = mars_atmosphere_assumption()
    assert validate_atmosphere_density_in_support(0.010, a) == pytest.approx(0.010)
    assert validate_atmosphere_density_in_support(0.016, a) == pytest.approx(0.016)
    assert validate_atmosphere_density_in_support(0.022, a) == pytest.approx(0.022)

    for bad in (0.0099, 0.0221, -0.001, float("nan"), float("inf")):
        with pytest.raises(ValueError):
            validate_atmosphere_density_in_support(bad, a)

    fixed = Assumption(
        key="atmosphere_density",
        label="Fixed",
        value=a.value,
        distribution=FixedDistribution(kind="fixed"),
        confidence=Confidence.LOW,
        editable=False,
    )
    assert validate_atmosphere_density_in_support(0.016, fixed) == pytest.approx(0.016)
    with pytest.raises(ValueError, match="fixed nominal"):
        validate_atmosphere_density_in_support(0.015, fixed)


# ---------------------------------------------------------------------------
# 4. Monte Carlo sampler: J-01a bit-for-bit compatibility & stream independence
# ---------------------------------------------------------------------------


def test_sampler_matches_j01a_kinetra_judge_mc_bit_for_bit():
    from kinetra_judge.mc import derive_seed, sample_assumption, sample_assumptions

    mars = load_body("mars")
    project = _minimal_project("mars")
    table = verdict_assumption_table_with_mars_atmosphere(project.assumptions, mars, project.design)
    atmo_row = table.row("atmosphere_density")

    seed, n = 42, 64
    assert derive_mars_atmosphere_seed(seed) == derive_seed(seed, "assumption", "atmosphere_density")

    summary = sample_mars_atmosphere_density(n, seed)
    assert isinstance(summary, MarsAtmosphereSamplerSummary)
    assert summary.backend == "numpy"
    assert summary.stream_seed == derive_seed(seed, "assumption", "atmosphere_density")
    assert summary.n_samples == n
    assert len(summary.draws) == n

    # Exact bit-for-bit parity with kinetra_judge.mc.sample_assumption
    judge_draws = sample_assumption(atmo_row, n, seed)
    assert summary.draws == judge_draws

    # Full table parity & independence: adding atmosphere_density must not shift ground_friction
    core_joint = sample_verdict_assumptions(table.rows, n, seed)
    judge_joint = sample_assumptions(table.rows, n, seed)
    assert core_joint == judge_joint
    assert core_joint["ground_friction"] == sample_assumptions((mars.ground_friction,), n, seed)["ground_friction"]

    # Support bounds & statistical sanity on large draw
    large = sample_mars_atmosphere_density(5000, seed=7)
    assert large.min_value >= 0.010
    assert large.max_value <= 0.022
    assert large.mean == pytest.approx(0.016, abs=2e-4)


def test_sampler_stdlib_fallback_and_normal_clipping_and_validation():
    s1 = sample_mars_atmosphere_density(50, seed=11, backend="stdlib")
    s2 = sample_mars_atmosphere_density(50, seed=11, backend="stdlib")
    s3 = sample_mars_atmosphere_density(50, seed=12, backend="stdlib")
    assert s1.backend == "stdlib"
    assert s1.draws == s2.draws
    assert s1.draws != s3.draws
    assert all(0.010 <= x <= 0.022 for x in s1.draws)

    normal_np = sample_mars_atmosphere_density(500, seed=99, distribution_kind="normal", backend="numpy")
    assert normal_np.distribution_kind == "normal"
    assert all(0.010 <= x <= 0.022 for x in normal_np.draws)

    normal_py = sample_mars_atmosphere_density(500, seed=99, distribution_kind="normal", backend="stdlib")
    assert all(0.010 <= x <= 0.022 for x in normal_py.draws)

    with pytest.raises(ValueError, match="n must be"):
        sample_mars_atmosphere_density(0, seed=0)
    with pytest.raises(ValueError, match="seed must be"):
        derive_assumption_seed(-1, "atmosphere_density")


# ---------------------------------------------------------------------------
# 5. Hand-calculation cross-check: terminal speed v_t ~ rho^(-1/2)
# ---------------------------------------------------------------------------


def test_terminal_speed_sensitivity_matches_issue_498_hand_calculation():
    """Issue #498 & bodies.md: v_t proportional to rho^(-1/2) swings roughly -15% to +26%
    across Mars's [0.010, 0.022] kg/m^3 range around nominal 0.016 kg/m^3."""
    mars = load_body("mars")
    # Same light test sphere as test_drag.py: r = 0.05 m, foam density = 5 kg/m^3, C_d = 0.47
    r = 0.05
    mass = 5.0 * (4.0 / 3.0) * math.pi * r**3
    cd_area = 0.47 * math.pi * r**2

    sens = terminal_speed_sensitivity(mass_kg=mass, drag_area_m2=cd_area, body=mars)
    assert isinstance(sens, TerminalSpeedSensitivity)
    assert sens.gravity_m_per_s2 == mars.gravity.value

    # Closed-form cross-checks: v_t(rho) = sqrt(2 m g / (rho C_d A))
    expected_v_nom = math.sqrt(2.0 * mass * mars.gravity.value / (0.016 * cd_area))
    expected_v_high_rho = math.sqrt(2.0 * mass * mars.gravity.value / (0.022 * cd_area))
    expected_v_low_rho = math.sqrt(2.0 * mass * mars.gravity.value / (0.010 * cd_area))

    assert sens.v_nominal_m_per_s == pytest.approx(expected_v_nom, rel=1e-12)
    assert sens.v_at_rho_high_m_per_s == pytest.approx(expected_v_high_rho, rel=1e-12)
    assert sens.v_at_rho_low_m_per_s == pytest.approx(expected_v_low_rho, rel=1e-12)
    assert sens.v_at_rho_high_m_per_s < sens.v_nominal_m_per_s < sens.v_at_rho_low_m_per_s

    # Exact rho^(-1/2) ratios: sqrt(0.016/0.022) - 1 = -14.7197%, sqrt(0.016/0.010) - 1 = +26.4911%
    expected_delta_high = (math.sqrt(0.016 / 0.022) - 1.0) * 100.0
    expected_delta_low = (math.sqrt(0.016 / 0.010) - 1.0) * 100.0
    assert sens.delta_pct_at_high == pytest.approx(expected_delta_high, rel=1e-12)
    assert sens.delta_pct_at_low == pytest.approx(expected_delta_low, rel=1e-12)
    assert -15.5 < sens.delta_pct_at_high < -14.0
    assert 26.0 < sens.delta_pct_at_low < 27.0

    # Mass/area-independent helper matches identically
    rel_lo, rel_hi = terminal_speed_relative_bounds(mars)
    assert rel_lo == pytest.approx(sens.delta_pct_at_high, rel=1e-12)
    assert rel_hi == pytest.approx(sens.delta_pct_at_low, rel=1e-12)

    with pytest.raises(ValueError, match="mass_kg"):
        terminal_speed(
            mass_kg=0.0,
            gravity_m_per_s2=mars.gravity.value,
            atmosphere_density_kg_per_m3=0.016,
            drag_area_m2=cd_area,
        )


# ---------------------------------------------------------------------------
# 6. Verdict card disclosure & zero-literal compliance
# ---------------------------------------------------------------------------


def test_mars_atmosphere_card_row_and_disclosure():
    mars = load_body("mars")
    project = _minimal_project("mars")
    table = verdict_assumption_table_with_mars_atmosphere(project.assumptions, mars, project.design)

    card = mars_atmosphere_card_row(mars)
    assert isinstance(card, MarsAtmosphereCardRow)
    assert card.key == "atmosphere_density"
    assert card.label_ko == MARS_ATMOSPHERE_LABEL_KO
    assert card.nominal == pytest.approx(0.016)
    assert card.low == pytest.approx(0.010)
    assert card.high == pytest.approx(0.022)
    assert card.value_badge is Badge.CITE
    assert card.value_badge_ko == "인용"
    assert card.distribution_badge is Badge.ESTIMATE
    assert card.distribution_badge_ko == "추정"
    assert card.confidence is Confidence.LOW
    assert card.editable is False
    assert card.relative_uncertainty_pct == pytest.approx(37.5)
    assert card.out_of_scope == MARS_ATMOSPHERE_OUT_OF_SCOPE
    assert "37.5%" in card.honesty_note
    assert "인용" in card.honesty_note and "추정" in card.honesty_note

    payload = mars_atmosphere_disclosure(table, body=mars)
    assert payload is not None
    assert payload["key"] == "atmosphere_density"
    assert payload["value_badge"] == "cite"
    assert payload["distribution_badge"] == "estimate"

    # Non-Mars tables return None
    earth_body = load_body("earth")
    earth_table = verdict_assumption_table_with_mars_atmosphere(
        _minimal_project("earth").assumptions, earth_body, _minimal_project("earth").design
    )
    assert mars_atmosphere_disclosure(earth_table) is None


def test_mars_atmosphere_module_contains_no_hardcoded_mars_density_or_gravity_literals():
    """Guard: `mars_atmosphere.py` never hardcodes Mars gravity (3.73) or density (0.016, 0.010, 0.022, 0.006)."""
    from test_bodies import file_numbers, is_gravity_like

    src_path = REPO / "packages" / "core" / "src" / "kinetra_core" / "mars_atmosphere.py"
    src = src_path.read_text(encoding="utf-8")
    mars_density_numbers = (0.016, 0.006, 0.010, 0.022)
    for lineno, tok in file_numbers(src_path, src):
        val = float(tok.replace("_", ""))
        assert not is_gravity_like(val), f"gravity literal {tok} at line {lineno}"
        for forbidden in mars_density_numbers:
            assert not math.isclose(val, forbidden, rel_tol=1e-6, abs_tol=1e-9), (
                f"hardcoded Mars density literal {tok} at line {lineno}"
            )
