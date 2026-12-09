"""W-06: Uniform gravity model label, altitude/range validity scope check, and out-of-model disclosures.

`uv run pytest packages/engine -q -k gravity_label`

Verifies every DoD item of issue #464:
1. Compile results and verdict assumption tables carry `"근사: 균일 중력(행성별 g 하나)"` on all three
   planets (`earth`, `mars`, `moon`), matching W-03b `"근사: 집중 항력"` structure.
2. Verdict card out-of-model disclosure carries `"높이에 따른 중력 변화, 중력 구배"`.
3. Approximation scope (`2h/R`, exact `1 - (R/(R+h))^2`, horizontal tilt `d/R`) uses cited planetary
   mean radii (`Badge.CITE`, `accessed 2026-11-11`) for disclosure/warning only — never fed into physics.
4. Labels are purely informational: planet `g` stays bit-for-bit identical to `data/bodies/*.json` and
   MJCF `<option gravity="0 0 -g"/>` is unaffected.
5. Removing the label causes guard/assertion failure.
6. Documentation `docs/architecture/model-labels.md` exists and records `2h/R` with cited radii.
"""

from __future__ import annotations

import math
import re
from pathlib import Path

import mujoco
import pytest

from kinetra_core import (
    BODY_IDS,
    AssumptionTable,
    Badge,
    Project,
    Unit,
    load_body,
    verdict_assumption_table,
)
from kinetra_engine.compiler import DRAG_LABEL, build_body_tree, to_mjcf
from kinetra_engine.compiler.gravity_label import (
    DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR,
    DEFAULT_WARN_RELATIVE_ERROR,
    GRAVITY_OUT_OF_MODEL_CODE,
    GRAVITY_OUT_OF_MODEL_HEADING,
    GRAVITY_OUT_OF_MODEL_ITEM,
    PLANET_MEAN_RADIUS_M,
    UNIFORM_GRAVITY_LABEL,
    UNIFORM_GRAVITY_LABEL_KIND,
    GravityScopeStatus,
    assess_trajectory_gravity_scope,
    assess_uniform_gravity_scope,
    assumption_table_gravity_labels,
    build_uniform_gravity_disclosure,
    compile_model_label_texts,
    compile_model_labels_with_gravity,
    gravity_out_of_model_disclosure,
    max_altitude_for_relative_error,
    planet_mean_radius,
    relative_gravity_error_approx,
    relative_gravity_error_exact,
    require_gravity_out_of_model_item,
    require_uniform_gravity_label,
    uniform_gravity_label_for_body,
    uniform_gravity_labels,
)

REPO = Path(__file__).resolve().parents[3]
SRC = {"ref": "W-06 test fixture: value chosen by the test", "locator": "test_gravity_label.py"}


def _q(value: float, unit: str) -> dict:
    return {"value": value, "unit": unit, "badge": "declared", "source": SRC}


def _ax(v: float) -> dict:
    return {"offset": v, "terms": []}


def _cube_project(planet: str) -> Project:
    shape = {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "c",
                "operation": "add",
                "primitive": {"kind": "box", "size_x": _ax(0.1), "size_y": _ax(0.1), "size_z": _ax(0.1)},
                "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
            }
        ],
    }
    material = {
        "id": "mat",
        "name": "Test steel",
        "density": _q(7850.0, "kg/m^3"),
        "yield_strength": _q(2.5e8, "Pa"),
        "elastic_modulus": _q(2.0e11, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {"id": "cube", "name": "cube", "parameters": [], "snap_points": [], "shape": shape}
    inst = {
        "id": "cube1",
        "part": "cube",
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
        }
    )


# ---------------------------------------------------------------------------
# 1. Always-present label on all three planets (compile + assumption table)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("planet", BODY_IDS)
def test_gravity_label_always_present_in_compile_and_assumption_table(planet: str) -> None:
    project = _cube_project(planet)
    body = load_body(planet)
    tree = build_body_tree(project)

    # Compile-level uniform gravity label matches W-03b structure
    (g_lbl,) = uniform_gravity_labels(tree)
    assert g_lbl.text == "근사: 균일 중력(행성별 g 하나)"
    assert g_lbl.text == UNIFORM_GRAVITY_LABEL
    assert g_lbl.kind == UNIFORM_GRAVITY_LABEL_KIND == "gravity"
    assert g_lbl.planet == planet
    assert g_lbl.gravity == body.gravity
    assert (g_lbl.instance, g_lbl.part, g_lbl.host, g_lbl.percent) == (None, None, None, None)
    assert uniform_gravity_label_for_body(body) == g_lbl

    # Combined compile labels include W-06 on all 3 planets; W-03b drag only where air > 0
    combined = compile_model_labels_with_gravity(tree)
    texts = compile_model_label_texts(tree)
    assert g_lbl in combined
    assert UNIFORM_GRAVITY_LABEL in texts
    if planet == "moon":
        assert DRAG_LABEL not in texts
    else:
        assert DRAG_LABEL in texts

    # Verdict assumption table disclosure carries W-06 on all 3 planets
    table = verdict_assumption_table(project.assumptions, body, project.design)
    table_labels = assumption_table_gravity_labels(table)
    assert UNIFORM_GRAVITY_LABEL in table_labels

    disclosure = build_uniform_gravity_disclosure(table, tree=tree)
    assert disclosure.planet == planet
    assert disclosure.gravity == body.gravity
    assert UNIFORM_GRAVITY_LABEL in disclosure.model_labels
    assert any(item.description == "높이에 따른 중력 변화, 중력 구배" for item in disclosure.out_of_model_items)


@pytest.mark.parametrize("planet", BODY_IDS)
def test_gravity_label_guard_fails_when_label_is_removed(planet: str) -> None:
    project = _cube_project(planet)
    tree = build_body_tree(project)
    texts = compile_model_label_texts(tree)

    # Passes with label intact
    require_uniform_gravity_label(texts)

    # Removing the label must fail
    stripped = tuple(t for t in texts if t != UNIFORM_GRAVITY_LABEL)
    assert UNIFORM_GRAVITY_LABEL not in stripped
    with pytest.raises(ValueError, match="근사: 균일 중력"):
        require_uniform_gravity_label(stripped)


def test_gravity_label_out_of_model_disclosure_present_and_fails_when_removed() -> None:
    item = gravity_out_of_model_disclosure()
    assert item.code == GRAVITY_OUT_OF_MODEL_CODE == "중력 구배"
    assert item.description == GRAVITY_OUT_OF_MODEL_ITEM == "높이에 따른 중력 변화, 중력 구배"
    assert item.category == "gravity"
    assert GRAVITY_OUT_OF_MODEL_HEADING == "이 모델이 보지 않는 것"

    require_gravity_out_of_model_item((item.description,))
    with pytest.raises(ValueError, match="높이에 따른 중력 변화, 중력 구배"):
        require_gravity_out_of_model_item(("CFD", "연소", "FEM", "열"))


# ---------------------------------------------------------------------------
# 2. Label never alters g: data/bodies value stays bit-for-bit identical
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("planet", BODY_IDS)
def test_gravity_label_does_not_change_planet_gravity_or_mjcf(planet: str) -> None:
    body = load_body(planet)
    project = _cube_project(planet)
    tree = build_body_tree(project)
    mjcf_before = to_mjcf(tree)
    model_before = mujoco.MjModel.from_xml_string(mjcf_before)

    # Compute labels, assumption disclosure, and scope assessment
    _ = uniform_gravity_labels(tree)
    _ = compile_model_label_texts(tree)
    table = verdict_assumption_table(AssumptionTable(), body, project.design)
    disclosure = build_uniform_gravity_disclosure(table, tree=tree, max_altitude_m=50_000.0)
    assert disclosure.validity is not None
    assert disclosure.validity.status is GravityScopeStatus.OUT_OF_MODEL

    # Gravity value in body, tree, MJCF, and MuJoCo model is bit-for-bit unchanged
    mjcf_after = to_mjcf(tree)
    model_after = mujoco.MjModel.from_xml_string(mjcf_after)
    assert mjcf_after == mjcf_before
    assert tree.planet.gravity == body.gravity
    assert disclosure.gravity.value == body.gravity.value
    assert disclosure.validity.gravity.value == body.gravity.value
    assert tuple(model_before.opt.gravity) == (0.0, 0.0, -body.gravity.value)
    assert tuple(model_after.opt.gravity) == (0.0, 0.0, -body.gravity.value)


# ---------------------------------------------------------------------------
# 3. Cited planetary mean radii & altitude/range validity scope math (2h/R)
# ---------------------------------------------------------------------------


def test_gravity_label_planet_radii_are_cited_with_access_date() -> None:
    assert tuple(PLANET_MEAN_RADIUS_M) == BODY_IDS
    for planet in BODY_IDS:
        r = planet_mean_radius(planet)
        assert r.unit is Unit.M
        assert r.badge is Badge.CITE
        assert r.value > 0
        assert r.source.url and r.source.url.startswith("https://nssdc.gsfc.nasa.gov/")
        assert r.source.locator
        assert re.search(r"accessed \d{4}-\d{2}-\d{2}", r.source.ref)
    assert planet_mean_radius("earth").value > planet_mean_radius("mars").value > planet_mean_radius("moon").value
    with pytest.raises(KeyError, match="unknown planet"):
        planet_mean_radius("venus")


@pytest.mark.parametrize("planet", BODY_IDS)
def test_gravity_label_scope_math_and_status_transitions(planet: str) -> None:
    r = planet_mean_radius(planet).value
    body = load_body(planet)

    # Workbench scale (h = 10 m): well within model
    bench = assess_uniform_gravity_scope(planet, max_altitude_m=10.0, max_horizontal_range_m=50.0)
    assert bench.planet == planet
    assert bench.gravity == body.gravity
    assert bench.approx_relative_error == pytest.approx(2.0 * 10.0 / r, rel=1e-12)
    assert bench.exact_relative_error == pytest.approx(1.0 - (r / (r + 10.0)) ** 2, rel=1e-12)
    assert bench.horizontal_tilt_rad == pytest.approx(50.0 / r, rel=1e-12)
    assert bench.status is GravityScopeStatus.WITHIN_MODEL
    assert bench.within_validity_scope is True
    assert bench.warnings == ()
    assert bench.model_label == UNIFORM_GRAVITY_LABEL
    assert bench.out_of_model_item == GRAVITY_OUT_OF_MODEL_ITEM

    # Caution altitude (0.1% <= 2h/R < 1%)
    h_warn = max_altitude_for_relative_error(planet, DEFAULT_WARN_RELATIVE_ERROR * 2.0)
    caution = assess_uniform_gravity_scope(planet, max_altitude_m=h_warn)
    assert caution.approx_relative_error == pytest.approx(DEFAULT_WARN_RELATIVE_ERROR * 2.0, rel=1e-12)
    assert caution.status is GravityScopeStatus.CAUTION
    assert caution.within_validity_scope is True
    assert len(caution.warnings) == 1
    assert "주의" in caution.warnings[0]

    # Out-of-model altitude (2h/R >= 1%)
    h_oom = max_altitude_for_relative_error(planet, DEFAULT_OUT_OF_MODEL_RELATIVE_ERROR * 1.5)
    oom = assess_uniform_gravity_scope(planet, max_altitude_m=h_oom)
    assert oom.status is GravityScopeStatus.OUT_OF_MODEL
    assert oom.within_validity_scope is False
    assert len(oom.warnings) == 1
    assert "모델 범위 밖" in oom.warnings[0]
    assert GRAVITY_OUT_OF_MODEL_ITEM in oom.warnings[0]
    assert GRAVITY_OUT_OF_MODEL_ITEM in oom.out_of_model_disclosures


def test_gravity_label_horizontal_range_triggers_caution_and_out_of_model() -> None:
    r_moon = planet_mean_radius("moon").value
    # d = 0.002 * R -> caution
    caution = assess_uniform_gravity_scope("moon", max_altitude_m=1.0, max_horizontal_range_m=0.002 * r_moon)
    assert caution.status is GravityScopeStatus.CAUTION
    assert any("수평 이동 거리" in w for w in caution.warnings)

    # d = 0.02 * R -> out of model
    oom = assess_uniform_gravity_scope("moon", max_altitude_m=1.0, max_horizontal_range_m=0.02 * r_moon)
    assert oom.status is GravityScopeStatus.OUT_OF_MODEL
    assert oom.within_validity_scope is False
    assert any("구형 행성" in w for w in oom.warnings)


def test_gravity_label_trajectory_scope_scans_peak_altitude_and_range() -> None:
    # Trajectory staying within 50 m on Mars -> within_model
    near = assess_trajectory_gravity_scope(
        "mars",
        [(0.0, 0.0, 0.0), (10.0, 20.0, 35.0), (30.0, 40.0, 0.0)],
    )
    assert near.max_altitude_m == pytest.approx(35.0)
    assert near.max_horizontal_range_m == pytest.approx(50.0)
    assert near.status is GravityScopeStatus.WITHIN_MODEL

    # Trajectory climbing to 20 km on Moon -> 2 * 20000 / 1737400 = 2.3% -> out_of_model
    high = assess_trajectory_gravity_scope(
        "moon",
        [(0.0, 0.0, 0.0), (100.0, 0.0, 20_000.0), (200.0, 0.0, 0.0)],
    )
    assert high.max_altitude_m == pytest.approx(20_000.0)
    assert high.status is GravityScopeStatus.OUT_OF_MODEL
    assert high.within_validity_scope is False


def test_gravity_label_validation_errors_on_invalid_inputs() -> None:
    with pytest.raises(ValueError, match="finite"):
        relative_gravity_error_approx(math.nan, 1000.0)
    with pytest.raises(ValueError, match="> 0"):
        relative_gravity_error_approx(10.0, 0.0)
    with pytest.raises(ValueError, match="planet centre"):
        relative_gravity_error_exact(-2_000_000.0, 1_737_400.0)
    with pytest.raises(ValueError, match=">= 0"):
        assess_uniform_gravity_scope("earth", max_altitude_m=1.0, max_horizontal_range_m=-5.0)
    with pytest.raises(ValueError, match="thresholds"):
        assess_uniform_gravity_scope(
            "earth",
            max_altitude_m=1.0,
            warn_relative_error=0.05,
            out_of_model_relative_error=0.01,
        )
    with pytest.raises(ValueError, match="3D"):
        assess_trajectory_gravity_scope("earth", [(0.0, 0.0)])

    # Mismatched tree vs table planet is rejected
    earth_tree = build_body_tree(_cube_project("earth"))
    mars_table = verdict_assumption_table(AssumptionTable(), load_body("mars"), _cube_project("mars").design)
    with pytest.raises(ValueError, match="does not match"):
        build_uniform_gravity_disclosure(mars_table, tree=earth_tree)


# ---------------------------------------------------------------------------
# 4. Architecture documentation check (docs/architecture/model-labels.md)
# ---------------------------------------------------------------------------


def test_gravity_label_architecture_doc_documents_formula_and_cited_radii() -> None:
    doc = (REPO / "docs" / "architecture" / "model-labels.md").read_text(encoding="utf-8")
    assert UNIFORM_GRAVITY_LABEL in doc
    assert GRAVITY_OUT_OF_MODEL_ITEM in doc
    assert "2h/R" in doc
    assert "6,371.0 km" in doc
    assert "3,389.5 km" in doc
    assert "1,737.4 km" in doc
    assert "accessed 2026-11-11" in doc
    assert "인용" in doc
