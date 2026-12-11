"""Tests for the Kinetra Space Studio JSON CLI bridge (SP-05, issue #807)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from kinetra_core import BODY_IDS, load_body, load_liquid
from kinetra_engine.space.cli import (
    EVIDENCE_LABEL,
    EVIDENCE_LEVEL,
    SCHEMA_VERSION,
    SPACE_APPROXIMATION_LABELS,
    SPACE_OUT_OF_MODEL,
    TEMPLATE_IDS,
    SpaceSafetyRejectionError,
    compute_orbit_snapshot,
    main,
    run_compare,
    run_launch,
    validate_space_name,
)


@pytest.mark.parametrize("template_id", TEMPLATE_IDS)
@pytest.mark.parametrize("planet", BODY_IDS)
def test_run_launch_all_templates_and_planets(template_id: str, planet: str) -> None:
    payload = run_launch(template_id, planet=planet)
    assert payload["schema_version"] == SCHEMA_VERSION
    assert payload["template_id"] == template_id
    assert payload["planet"] == planet
    assert payload["is_verdict"] is False
    assert payload["evidence_level"] == EVIDENCE_LEVEL
    assert payload["evidence_label"] == EVIDENCE_LABEL

    body = load_body(planet)
    assert payload["planet_constants"]["gravity_m_s2"]["value"] == pytest.approx(body.gravity.value, rel=1e-6)
    assert payload["planet_constants"]["gravity_m_s2"]["badge"] == body.gravity.badge.value
    assert payload["planet_constants"]["surface_density_kg_m3"]["value"] == pytest.approx(
        body.atmosphere_density.value, rel=1e-6
    )

    summary = payload["summary"]
    assert summary["apogee_m"]["value"] > 0.0
    assert summary["apogee_m"]["badge"] == "sim"
    assert summary["max_speed_m_s"]["value"] > 0.0
    assert summary["liftoff_twr"]["value"] > 1.0
    assert len(payload["telemetry"]) >= 10
    assert len(payload["approximation_labels"]) >= 1
    assert len(payload["out_of_model"]) >= 3


def test_water_rocket_loads_liquid_density_from_data_liquids() -> None:
    payload = run_launch("water-rocket", planet="earth")
    fresh = load_liquid("freshwater")
    assert payload["planet_constants"]["liquid_density_kg_m3"]["value"] == pytest.approx(
        fresh.density.value, rel=1e-6
    )
    assert payload["planet_constants"]["liquid_density_kg_m3"]["badge"] == fresh.density.badge.value


def test_three_planet_compare_ordering_and_honesty() -> None:
    wr = run_compare("water-rocket")
    assert wr["is_verdict"] is False
    assert set(wr["planets"].keys()) == set(BODY_IDS)
    ap_earth = wr["planets"]["earth"]["summary"]["apogee_m"]["value"]
    ap_mars = wr["planets"]["mars"]["summary"]["apogee_m"]["value"]
    ap_moon = wr["planets"]["moon"]["summary"]["apogee_m"]["value"]
    # Lower gravity and thinner/zero atmosphere yield monotonically higher apogee: Earth < Mars < Moon
    assert ap_earth < ap_mars < ap_moon

    mr = run_compare("model-rocket")
    assert (
        mr["planets"]["earth"]["summary"]["apogee_m"]["value"]
        < mr["planets"]["mars"]["summary"]["apogee_m"]["value"]
        < mr["planets"]["moon"]["summary"]["apogee_m"]["value"]
    )

    launcher = run_compare("two-stage-launcher")
    assert launcher["planets"]["earth"]["summary"]["orbit_achieved"] is True
    assert launcher["planets"]["earth"]["summary"]["stage_count"] == 2
    assert len(launcher["planets"]["earth"]["stages"]) == 2
    assert launcher["planets"]["mars"]["orbit"]["escape_trajectory"] is True
    assert launcher["planets"]["moon"]["orbit"]["escape_trajectory"] is True


def test_compute_orbit_snapshot_earth_leo() -> None:
    snap = compute_orbit_snapshot(planet="earth", altitude_m=400_000.0, eccentricity=0.0, inclination_deg=51.6)
    assert snap["is_verdict"] is False
    orb = snap["orbit"]
    assert orb["orbit_achieved"] is True
    assert orb["escape_trajectory"] is False
    # 400 km circular Earth orbit period is ~5553 s (~92.55 min)
    assert 5450.0 < orb["period_s"]["value"] < 5650.0
    assert orb["j2_nodal_precession_deg_day"]["value"] < 0.0
    assert orb["apoapsis_altitude_m"]["value"] == pytest.approx(400_000.0, rel=1e-4)
    assert orb["periapsis_altitude_m"]["value"] == pytest.approx(400_000.0, rel=1e-4)


@pytest.mark.parametrize(
    "forbidden_name",
    [
        "HIMARS Rocket",
        "Tomahawk Cruise",
        "ATACMS-1",
        "Patriot PAC-3",
        "ICBM-Test",
        "ballistic missile",
        "warhead launcher",
        "rocket launcher mk2",
        "미사일 1호",
        "로켓런처 시험",
        "탄두 로켓",
        "추진제 배합 실험",
    ],
)
def test_safety_guard_rejects_weapon_and_missile_names(forbidden_name: str) -> None:
    with pytest.raises(SpaceSafetyRejectionError):
        validate_space_name(forbidden_name)
    with pytest.raises(SpaceSafetyRejectionError):
        run_launch("model-rocket", planet="earth", name=forbidden_name)


def test_cli_main_stdout_and_safety_exit_code(capsys: pytest.CaptureFixture[str]) -> None:
    rc_ok = main(["launch", "--template", "water-rocket", "--planet", "earth", "--name", "교실 과학 물로켓"])
    assert rc_ok == 0
    out = json.loads(capsys.readouterr().out)
    assert out["vehicle_name"] == "교실 과학 물로켓"
    assert out["is_verdict"] is False

    rc_bad = main(["launch", "--template", "model-rocket", "--planet", "earth", "--name", "HIMARS-2"])
    assert rc_bad == 2
    err = json.loads(capsys.readouterr().err)
    assert err["ok"] is False
    assert err["field"] == "name"


def test_no_pvp_imports_in_space_cli() -> None:
    import ast
    cli_path = Path(__file__).resolve().parents[1] / "src" / "kinetra_engine" / "space" / "cli.py"
    tree = ast.parse(cli_path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split(".")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert "pvp" not in mod.split(".")
    assert SPACE_APPROXIMATION_LABELS
    assert SPACE_OUT_OF_MODEL
