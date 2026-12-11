"""SP-07 (#809): Tests for validated thrust-curve import (CSV / RASP .eng / JSON), V5 provenance,
`declared` badge, and CB-03 weapon / propellant-formulation input & output guards.

Run with:
    uv run pytest packages/engine/tests/test_thrust_curve_import.py -q
"""

from __future__ import annotations

import ast
import inspect
import json
import math
from pathlib import Path

import pytest

from kinetra_core import Badge
from kinetra_core.bodies import load_body
from kinetra_engine.space.thrust_curve_import import (
    USER_THRUST_CURVE_BADGE,
    ImportedThrustCurve,
    PropellantFormulationRejectedError,
    ThrustCurveFormat,
    ThrustCurveProvenance,
    ThrustUnit,
    TimeUnit,
    check_no_propellant_formulation_key,
    check_no_propellant_formulation_text,
    import_rasp_eng_curve,
    import_thrust_curve_json,
    load_thrust_curve_file,
    parse_thrust_curve_csv,
)
from kinetra_engine.space.vehicle import (
    SpaceSafetyLineError,
    Stage,
    ThrustCurveTable,
    ThrustCurveValidationError,
    Vehicle,
    delta_v_tsiolkovsky,
)

REPO = Path(__file__).resolve().parents[3]


# ---------------------------------------------------------------------------
# 1. CSV time-thrust table import & declared unit conversions
# ---------------------------------------------------------------------------


def test_csv_import_si_declared_badge_and_vehicle_integration():
    csv_text = """# Educational bench-stand time-thrust sample
time_s,thrust_n
0.00,0.0
0.08,8.0
0.20,10.0
0.60,4.0
0.80,0.0
"""
    imported = parse_thrust_curve_csv(
        csv_text,
        curve_id="edu_b4_csv",
        name="EduLab B4 CSV Curve",
        source="University Rocketry Club Static Stand Log #2026-01",
        license="CC-BY-4.0",
        declared_by="club-instructor",
        declared_at="2026-12-10T10:00:00Z",
        propellant_mass_kg=0.0062,
        dry_mass_kg=0.014,
    )
    assert isinstance(imported, ImportedThrustCurve)
    assert imported.source_format is ThrustCurveFormat.CSV
    assert imported.badge is Badge.DECLARED
    assert imported.badge is USER_THRUST_CURVE_BADGE
    assert imported.table.badge is Badge.DECLARED
    assert imported.provenance.source == "University Rocketry Club Static Stand Log #2026-01"
    assert imported.provenance.license == "CC-BY-4.0"
    assert imported.declared_time_unit is TimeUnit.S
    assert imported.declared_thrust_unit is ThrustUnit.N

    # Exact trapezoidal impulse check:
    # 0.5*(0+8)*0.08 + 0.5*(8+10)*0.12 + 0.5*(10+4)*0.40 + 0.5*(4+0)*0.20 = 0.32 + 1.08 + 2.80 + 0.40 = 4.60 N*s
    assert math.isclose(imported.table.total_impulse_n_s, 4.60, rel_tol=1e-12)
    assert imported.table.impulse_class == "B"
    assert math.isclose(imported.table.peak_thrust_n, 10.0, rel_tol=1e-12)

    # Seamlessly drives SP-02 Stage & Vehicle without duplicating physics
    stage = Stage(
        id="s1",
        name="Model Stage",
        dry_mass=0.050,
        propellant_mass=0.0062,
        thrust_curve=imported.table,
    )
    veh = Vehicle(id="edu_csv_rocket", name="Edu CSV Rocket", stages=(stage,))
    dv = delta_v_tsiolkovsky(veh)
    assert dv.total_delta_v.value > 0.0
    assert dv.total_delta_v.badge is Badge.DECLARED

    # Output serialization passes strict allowlist & propellant scan
    out = imported.to_dict()
    assert out["badge"] == "declared"
    assert out["provenance"]["license"] == "CC-BY-4.0"
    assert out["provenance"]["source"] == "University Rocketry Club Static Stand Log #2026-01"


def test_csv_import_ms_and_lbf_unit_conversion_uses_earth_body_gravity():
    g0 = load_body("earth").gravity.value
    lbf_to_n = 0.45359237 * g0

    csv_text = """time_ms,thrust_lbf
0,0.0
100,2.0
500,1.0
1000,0.0
"""
    imported = parse_thrust_curve_csv(
        csv_text,
        curve_id="edu_imperial_csv",
        name="Declared Imperial Unit Curve",
        source="Classroom Dynamometer CSV Export",
        license="MIT",
    )
    assert imported.declared_time_unit is TimeUnit.MS
    assert imported.declared_thrust_unit is ThrustUnit.LBF
    assert imported.table.times_s == (0.0, 0.1, 0.5, 1.0)
    assert math.isclose(imported.table.thrusts_n[1], 2.0 * lbf_to_n, rel_tol=1e-12)
    assert math.isclose(imported.table.thrusts_n[2], 1.0 * lbf_to_n, rel_tol=1e-12)


def test_csv_import_rejects_undeclared_or_conflicting_units():
    bare_csv = """time,thrust
0.0,0.0
0.2,5.0
0.5,0.0
"""
    with pytest.raises(ThrustCurveValidationError, match="declare time and thrust units"):
        parse_thrust_curve_csv(
            bare_csv,
            curve_id="no_units",
            name="No Units",
            source="Lab log",
            license="CC0-1.0",
        )

    # Explicit unit arguments unlock bare headers cleanly
    ok = parse_thrust_curve_csv(
        bare_csv,
        curve_id="explicit_units",
        name="Explicit Units",
        source="Lab log",
        license="CC0-1.0",
        time_unit=TimeUnit.S,
        thrust_unit=ThrustUnit.N,
    )
    assert ok.badge is Badge.DECLARED

    # Conflicting header vs parameter unit rejected
    with pytest.raises(ThrustCurveValidationError, match="conflicting time units"):
        parse_thrust_curve_csv(
            "time_ms,thrust_n\n0,0\n100,5\n200,0\n",
            curve_id="conflict_unit",
            name="Conflict",
            source="Lab log",
            license="CC0-1.0",
            time_unit=TimeUnit.S,
        )


# ---------------------------------------------------------------------------
# 2. RASP .eng and JSON wrappers (delegating to vehicle.py, not duplicating)
# ---------------------------------------------------------------------------


def test_rasp_eng_import_delegates_to_vehicle_and_enforces_provenance():
    eng_text = """; Educational B4 motor curve
B4 18 70 0 0.0060 0.0195 EduMotor
0.05 9.0
0.20 11.0
0.80 4.0
0.95 0.0
"""
    imported = import_rasp_eng_curve(
        eng_text,
        source="ThrustCurve.org educational sample mirror (EduMotor B4)",
        license="CC-BY-4.0",
        url="https://www.thrustcurve.org/motors/example/B4/",
    )
    assert imported.source_format is ThrustCurveFormat.RASP_ENG
    assert imported.badge is Badge.DECLARED
    assert imported.table.times_s[0] == 0.0
    assert imported.table.thrusts_n[0] == 0.0
    assert imported.table.impulse_class == "B"
    assert imported.provenance.license == "CC-BY-4.0"

    # Cited mode works when url/locator is supplied
    cited = import_rasp_eng_curve(
        eng_text,
        source="ThrustCurve.org EduMotor B4 dataset",
        license="CC-BY-4.0",
        url="https://www.thrustcurve.org/motors/example/B4/",
        badge=Badge.CITE,
    )
    assert cited.badge is Badge.CITE
    assert cited.table.source.license == "CC-BY-4.0"


def test_json_and_file_dispatch_loader(tmp_path: Path):
    csv_file = tmp_path / "club_c6.csv"
    csv_file.write_text("time_s,thrust_n\n0.0,0.0\n0.2,12.0\n1.2,4.5\n1.5,0.0\n", encoding="utf-8")
    from_csv = load_thrust_curve_file(
        csv_file,
        source="Club Test Stand #3",
        license="Apache-2.0",
    )
    assert from_csv.source_format is ThrustCurveFormat.CSV
    assert from_csv.badge is Badge.DECLARED

    json_file = tmp_path / "club_c6.json"
    json_file.write_text(
        json.dumps(
            {
                "id": "club_c6_json",
                "name": "Club C6 JSON",
                "impulse_class": "C",
                "provenance": {
                    "source": "Club Test Stand #3 JSON export",
                    "license": "CC-BY-4.0",
                },
                "points": [[0.0, 0.0], [0.2, 12.0], [1.2, 4.5], [1.5, 0.0]],
            }
        ),
        encoding="utf-8",
    )
    from_json = load_thrust_curve_file(json_file)
    assert from_json.source_format is ThrustCurveFormat.JSON
    assert from_json.badge is Badge.DECLARED
    assert from_json.provenance.license == "CC-BY-4.0"


# ---------------------------------------------------------------------------
# 3. V5 Provenance rejection tests (missing source, missing/invalid license)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_source,bad_license",
    [
        (None, "CC-BY-4.0"),
        ("", "CC-BY-4.0"),
        ("TBD", "CC-BY-4.0"),
        ("출처 없음", "CC-BY-4.0"),
        ("University Test Stand", None),
        ("University Test Stand", ""),
        ("University Test Stand", "NONE"),
        ("University Test Stand", "UNKNOWN"),
        ("University Test Stand", "NOASSERTION"),
        ("University Test Stand", "CC-BY-NC-4.0"),
        ("University Test Stand", "Proprietary-Random-License"),
        ("University Test Stand", "라이선스 없음"),
    ],
)
def test_missing_or_invalid_provenance_rejected_across_all_formats(bad_source, bad_license):
    csv_text = "time_s,thrust_n\n0.0,0.0\n0.2,8.0\n0.6,0.0\n"
    eng_text = "A8 18 70 0 0.0031 0.0161 EduMotor\n0.1 6.0\n0.5 0.0\n"
    json_data = {
        "id": "a8_test",
        "name": "Edu A8",
        "impulse_class": "A",
        "points": [[0.0, 0.0], [0.1, 6.0], [0.5, 0.0]],
    }

    with pytest.raises(ThrustCurveValidationError):
        parse_thrust_curve_csv(
            csv_text,
            curve_id="a8",
            name="Edu A8",
            source=bad_source,
            license=bad_license,
        )

    with pytest.raises(ThrustCurveValidationError):
        import_rasp_eng_curve(
            eng_text,
            source=bad_source,
            license=bad_license,
        )

    with pytest.raises(ThrustCurveValidationError):
        import_thrust_curve_json(
            json_data,
            source=bad_source,
            license=bad_license,
        )


def test_json_without_license_field_rejected():
    payload_no_license = {
        "id": "missing_lic",
        "name": "Missing License Curve",
        "badge": "declared",
        "source": {"ref": "Some lab test without license"},
        "points": [[0.0, 0.0], [0.2, 5.0], [0.5, 0.0]],
    }
    with pytest.raises(ThrustCurveValidationError):
        import_thrust_curve_json(payload_no_license)


# ---------------------------------------------------------------------------
# 4. Weapon & propellant-formulation guard tests (input AND output)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "forbidden_col",
    [
        "propellant_formula",
        "propellant_composition",
        "oxidizer_ratio",
        "fuel_binder",
        "burn_rate_catalyst",
        "ammonium_perchlorate",
        "potassium_nitrate",
        "grain_geometry",
        "mixing_procedure",
        "formulation",
        "추진제 배합",
    ],
)
def test_propellant_formulation_fields_rejected_on_csv_and_json_input(forbidden_col):
    with pytest.raises(PropellantFormulationRejectedError):
        check_no_propellant_formulation_key(forbidden_col)

    bad_csv = f"time_s,thrust_n,{forbidden_col}\n0.0,0.0,1\n0.2,5.0,1\n0.5,0.0,1\n"
    with pytest.raises(PropellantFormulationRejectedError):
        parse_thrust_curve_csv(
            bad_csv,
            curve_id="edu_1",
            name="Edu Motor",
            source="Lab Stand",
            license="MIT",
        )

    bad_json = {
        "id": "edu_1",
        "name": "Edu Motor",
        "provenance": {"source": "Lab Stand", "license": "MIT"},
        forbidden_col: "70/30 mix",
        "points": [[0.0, 0.0], [0.2, 5.0], [0.5, 0.0]],
    }
    with pytest.raises(PropellantFormulationRejectedError):
        import_thrust_curve_json(bad_json)


@pytest.mark.parametrize(
    "forbidden_text",
    [
        "APCP 68% ammonium perchlorate HTPB binder mix",
        "KNO3 sugar propellant recipe 65/35",
        "black powder motor formulation",
        "추진제 배합 비율 산화제 70%",
        "질산칼륨 설탕 로켓 캔디 제조",
        "Tomahawk Cruise Missile Booster",
        "ICBM Stage 1",
        "HIMARS Rocket Launcher",
        "탄도 미사일 추력곡선",
        "탄두 유도 모터",
    ],
)
def test_weapon_and_propellant_text_rejected_in_metadata_comments_and_rasp(forbidden_text):
    with pytest.raises(SpaceSafetyLineError):
        check_no_propellant_formulation_text(forbidden_text)

    # Rejected in CSV comment
    bad_csv = f"# {forbidden_text}\ntime_s,thrust_n\n0.0,0.0\n0.2,5.0\n0.5,0.0\n"
    with pytest.raises(SpaceSafetyLineError):
        parse_thrust_curve_csv(
            bad_csv,
            curve_id="edu_motor",
            name="Edu Motor",
            source="Club Stand",
            license="MIT",
        )

    # Rejected in RASP .eng comment
    bad_eng = f"; {forbidden_text}\nB4 18 70 0 0.006 0.019 EduMotor\n0.1 8.0\n0.6 0.0\n"
    with pytest.raises(SpaceSafetyLineError):
        import_rasp_eng_curve(bad_eng, source="Club Stand", license="MIT")

    # Rejected in provenance source
    with pytest.raises(SpaceSafetyLineError):
        ThrustCurveProvenance(source=forbidden_text, license="MIT")


def test_output_dict_never_contains_propellant_formulation_fields():
    imported = parse_thrust_curve_csv(
        "time_s,thrust_n\n0.0,0.0\n0.2,8.0\n0.6,0.0\n",
        curve_id="clean_curve",
        name="Clean Educational Curve",
        source="University Stand",
        license="CC-BY-4.0",
    )
    out = imported.to_dict()
    forbidden_substrings = ("formula", "composition", "oxidizer", "binder", "recipe", "manufactur", "catalyst", "apcp", "htpb")
    serialized_keys = set(out.keys()) | set(out["provenance"].keys()) | set(out["units"].keys())
    for k in serialized_keys:
        low = k.lower()
        assert not any(bad in low for bad in forbidden_substrings), f"unexpected propellant-related output key: {k}"


def test_no_rasp_duplication_and_no_pvp_imports():
    src_path = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "space" / "thrust_curve_import.py"
    src_text = src_path.read_text(encoding="utf-8")
    tree = ast.parse(src_text)

    # Must NOT redefine parse_rasp_eng; must reuse vehicle.parse_rasp_eng
    func_names = {node.name for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)}
    assert "parse_rasp_eng" not in func_names
    assert "parse_rasp_eng" in src_text

    # Zero code shared with combat pvp module
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split(".")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert "pvp" not in mod.split(".")
            for alias in node.names:
                assert alias.name != "pvp"

    # Safety guards have zero bypass flags
    for fn in (check_no_propellant_formulation_key, check_no_propellant_formulation_text):
        params = {p.lower() for p in inspect.signature(fn).parameters}
        for bad in ("bypass", "override", "skip_safety", "allow_weapon", "unsafe", "force"):
            assert not any(bad in p for p in params)
