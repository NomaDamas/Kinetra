"""Tests for HW-01c catalog entry onboarding validator, legacy migration, and CLI (`-k catalog_sources`).

Covers every HW-01c DoD requirement:
- V5 primary-source citation enforcement (empty/missing/placeholder sources, invalid URLs, secondary domains, access dates).
- Closed SI unit vocabulary (`kinetra_core.Unit`) and rejection of legacy non-SI units (`mm`, `lbf`, `bar`, `rpm`, `USD`, etc.).
- SPDX license compliance (`kinetra_core.spdx.check_spdx`, banned tokens, LicenseRef rationale) and `assets/LEDGER.csv` cross-check.
- HW-02a `export_policy` field enforcement and combat safety-line protection (`game_only` required for combat parts, real-weapon
  replicas and prohibited weapons topics rejected with zero bypass).
- Deterministic JSON schema and order-independent report hashing.
- Shipped `parts/library/*.json` catalog source audit (`validate_shipped_library`).
- Legacy-v0 catalog migration (`migrate_legacy_catalog`) separating verified primary-source entries from dropped entries with
  explicit reasons, plus CLI exit codes and JSON output.
"""

from __future__ import annotations

import json
import subprocess
from pathlib import Path
from typing import Any

import pytest
from kinetra_core import Badge, PartRole, Unit
from kinetra_core.export_policy import ExportPolicy, PartCategory

from kinetra_engine.export.catalog_onboarding import (
    CATALOG_ONBOARDING_FORMAT,
    CATALOG_SUBMISSION_FORMAT,
    DEFAULT_DATASHEET_LICENSE_NOTE,
    DEFAULT_DATASHEET_LICENSE_SPDX,
    CatalogOnboardingReport,
    CatalogSpecEntry,
    CatalogSubmission,
    DropReasonCode,
    OnboardingCheckCode,
    catalog_onboarding_json_schema,
    catalog_onboarding_to_json,
    is_placeholder_text,
    main,
    migrate_legacy_catalog,
    validate_catalog_bundle,
    validate_catalog_submission,
    validate_partdef_catalog_sources,
    validate_shipped_library,
)
from kinetra_engine.parts.library import LIBRARY_DIR

REPO_ROOT = Path(__file__).resolve().parents[3]
LEDGER_PATH = REPO_ROOT / "assets" / "LEDGER.csv"
PROCEDURE_DOC = REPO_ROOT / "docs" / "process" / "catalog-onboarding.md"


def _valid_submission(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "format": CATALOG_SUBMISSION_FORMAT,
        "id": "pololu-37d-12v-50-1",
        "name": "Pololu 37D Metal Gearmotor 12V 50:1",
        "kind": "component",
        "category": PartCategory.ACTUATOR.value,
        "vendor": "Pololu",
        "role": PartRole.MOTOR.value,
        "export_policy": ExportPolicy.EXPORTABLE.value,
        "badge": Badge.CITE.value,
        "source_ref": "Pololu 37D Metal Gearmotors datasheet rev 1.2 (January 2020)",
        "source_url": "https://www.pololu.com/file/0J1736/pololu-37d-metal-gearmotors-rev-1-2.pdf",
        "source_locator": "Performance summary table: items 4743/4753 (12 V, 200 RPM, continuous 100 kg*mm)",
        "accessed_on": "2026-11-12",
        "license_spdx": DEFAULT_DATASHEET_LICENSE_SPDX,
        "license_notes": DEFAULT_DATASHEET_LICENSE_NOTE,
        "mass_kg": 0.205,
        "specs": [
            {"name": "rated_voltage", "value": 12.0, "unit": Unit.V.value, "badge": Badge.CITE.value},
            {"name": "continuous_torque_limit", "value": 0.980665, "unit": Unit.N_M.value, "badge": Badge.CITE.value},
            {"name": "no_load_speed", "value": 20.943951023931955, "unit": Unit.RAD_PER_S.value, "badge": Badge.CITE.value},
        ],
        "notes": "Verified against Pololu 37D rev 1.2 datasheet.",
    }
    base.update(overrides)
    return base


# ---------------------------------------------------------------------------
# 1. Valid submission & deterministic report / JSON schema
# ---------------------------------------------------------------------------


def test_catalog_sources_valid_submission_passes_and_is_deterministic():
    sub = _valid_submission()
    report_a = validate_catalog_submission(sub)
    report_b = validate_catalog_submission(CatalogSubmission.model_validate(sub))

    assert isinstance(report_a, CatalogOnboardingReport)
    assert report_a.format == CATALOG_ONBOARDING_FORMAT
    assert report_a.accepted is True
    assert report_a.total_entries == 1
    assert report_a.accepted_count == 1
    assert report_a.rejected_count == 0
    assert report_a.error_count == 0
    assert report_a.findings == ()
    assert report_a.entries[0].export_policy == "exportable"
    assert report_a.entries[0].spec_count == 3
    assert report_a.content_sha256.startswith("sha256:")
    assert catalog_onboarding_to_json(report_a) == catalog_onboarding_to_json(report_b)


def test_catalog_sources_bundle_order_invariance_and_duplicate_id_rejection():
    sub_a = _valid_submission(id="alpha-motor", name="Alpha Motor")
    sub_b = _valid_submission(id="beta-motor", name="Beta Motor")

    rep_ab = validate_catalog_bundle([sub_a, sub_b])
    rep_ba = validate_catalog_bundle([sub_b, sub_a])
    assert rep_ab.accepted is True
    assert catalog_onboarding_to_json(rep_ab) == catalog_onboarding_to_json(rep_ba)

    rep_dup = validate_catalog_bundle([sub_a, sub_a])
    assert rep_dup.accepted is False
    assert any(f.code is OnboardingCheckCode.DUPLICATE_ID for f in rep_dup.findings)


def test_catalog_sources_json_schema_is_deterministic_and_complete():
    schema_1 = catalog_onboarding_json_schema()
    schema_2 = catalog_onboarding_json_schema()
    assert schema_1 == schema_2
    assert schema_1["$schema"] == "https://json-schema.org/draft/2020-12/schema"
    assert set(schema_1["definitions"]) == {
        "CatalogSubmission",
        "CatalogOnboardingReport",
        "LegacyMigrationResult",
    }
    assert set(schema_1["allowed_si_units"]) == {u.value for u in Unit}
    assert schema_1["allowed_export_policies"] == ["exportable", "visual_only", "game_only"]


# ---------------------------------------------------------------------------
# 2. HW-01c DoD core requirement: reject empty / missing / placeholder sources
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "field, bad_value, expected_code",
    [
        ("source_url", "", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_url", "   ", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_url", None, OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_url", "TBD", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_url", "출처 없음", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_url", "ftp://vendor.example.org/spec.pdf", OnboardingCheckCode.INVALID_SOURCE_URL),
        ("source_url", "https://example.com/spec.pdf", OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT),
        ("source_url", "https://en.wikipedia.org/wiki/Electric_motor", OnboardingCheckCode.SECONDARY_SOURCE_DOMAIN),
        ("source_ref", "", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_ref", "TODO: fill datasheet later", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_ref", "N/A", OnboardingCheckCode.MISSING_PRIMARY_SOURCE),
        ("source_locator", "", OnboardingCheckCode.MISSING_SOURCE_LOCATOR),
        ("source_locator", "미정", OnboardingCheckCode.MISSING_SOURCE_LOCATOR),
        ("accessed_on", "", OnboardingCheckCode.MISSING_ACCESS_DATE),
        ("accessed_on", "2026-02-30", OnboardingCheckCode.INVALID_ACCESS_DATE),
        ("accessed_on", "2026/11/12", OnboardingCheckCode.INVALID_ACCESS_DATE),
        ("vendor", "unknown", OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT),
        ("name", "placeholder", OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT),
    ],
)
def test_catalog_sources_rejects_empty_missing_placeholder_or_secondary_source(
    field: str, bad_value: Any, expected_code: OnboardingCheckCode
):
    sub = _valid_submission(**{field: bad_value})
    report = validate_catalog_submission(sub)
    assert report.accepted is False
    assert report.rejected_count == 1
    assert any(f.code is expected_code for f in report.findings), (field, bad_value, report.findings)


def test_catalog_sources_anti_placeholder_helper_covers_korean_and_english():
    for bad in ("", "   ", "...", "TBD", "TODO check", "N/A", "none", "출처 없음", "미정", "임시 값"):
        assert is_placeholder_text(bad) is True, bad
    for good in ("Pololu datasheet rev 1.2", "VACCO 48003040", "표 3.2 성능표"):
        assert is_placeholder_text(good) is False, good


# ---------------------------------------------------------------------------
# 3. Closed SI units, SPDX license compliance, LEDGER cross-check, out-of-scope pricing
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("bad_unit", ["mm", "g", "lbf", "rpm", "bar", "psi", "MPa", "L", "Wh", "USD", ""])
def test_catalog_sources_rejects_non_si_units(bad_unit: str):
    sub = _valid_submission(
        specs=[{"name": "rated_torque", "value": 12.0, "unit": bad_unit, "badge": Badge.CITE.value}]
    )
    report = validate_catalog_submission(sub)
    assert report.accepted is False
    assert any(f.code is OnboardingCheckCode.NON_SI_UNIT for f in report.findings)


def test_catalog_sources_rejects_empty_specs_and_sim_badge():
    rep_empty = validate_catalog_submission(_valid_submission(specs=[]))
    assert rep_empty.accepted is False
    assert any(f.code is OnboardingCheckCode.MISSING_SPECS for f in rep_empty.findings)

    rep_sim = validate_catalog_submission(_valid_submission(badge=Badge.SIM.value))
    assert rep_sim.accepted is False
    assert any(f.code is OnboardingCheckCode.INVALID_BADGE for f in rep_sim.findings)


@pytest.mark.parametrize(
    "bad_license, license_notes",
    [
        ("", ""),
        ("UNKNOWN", ""),
        ("NOASSERTION", ""),
        ("CC-BY-NC-4.0", ""),
        ("Proprietary-Custom", ""),
        ("LicenseRef-Vendor-Datasheet-Facts", ""),  # missing mandatory 'LicenseRef 사유: ...'
    ],
)
def test_catalog_sources_rejects_disallowed_or_missing_spdx_license(bad_license: str, license_notes: str):
    sub = _valid_submission(
        license_spdx=bad_license,
        license_notes=license_notes,
        source_ref="Pololu 37D datasheet rev 1.2",
        notes="",
    )
    report = validate_catalog_submission(sub)
    assert report.accepted is False
    assert any(f.code is OnboardingCheckCode.MISSING_OR_INVALID_LICENSE for f in report.findings)


def test_catalog_sources_accepts_standard_spdx_and_cross_checks_repo_ledger():
    # Match a real asset row in assets/LEDGER.csv
    sub_ok = _valid_submission(
        license_spdx="CC0-1.0",
        license_notes="",
        asset_refs=[
            {
                "asset_id": "asset-ph-grass_ground-diff-1k",
                "repo_path": "assets/scene/earth/grass_ground_diff_1k.jpg",
                "license_spdx": "CC0-1.0",
            }
        ],
    )
    rep_ok = validate_catalog_submission(sub_ok, ledger_path=LEDGER_PATH)
    assert rep_ok.accepted is True

    # Missing asset in assets/LEDGER.csv must fail
    sub_missing = _valid_submission(
        license_spdx="MIT",
        license_notes="",
        asset_refs=[
            {
                "asset_id": "asset-unregistered-mesh",
                "repo_path": "assets/parts/unregistered.glb",
                "license_spdx": "CC0-1.0",
            }
        ],
    )
    rep_missing = validate_catalog_submission(sub_missing, ledger_path=LEDGER_PATH)
    assert rep_missing.accepted is False
    assert any(f.code is OnboardingCheckCode.LEDGER_ENTRY_MISSING for f in rep_missing.findings)

    # License mismatch against LEDGER.csv must fail
    sub_mismatch = _valid_submission(
        license_spdx="MIT",
        license_notes="",
        asset_refs=[
            {
                "asset_id": "asset-ph-grass_ground-diff-1k",
                "repo_path": "assets/scene/earth/grass_ground_diff_1k.jpg",
                "license_spdx": "MIT",
            }
        ],
    )
    rep_mismatch = validate_catalog_submission(sub_mismatch, ledger_path=LEDGER_PATH)
    assert rep_mismatch.accepted is False
    assert any(f.code is OnboardingCheckCode.LEDGER_MISMATCH for f in rep_mismatch.findings)


def test_catalog_sources_rejects_out_of_scope_pricing_fields():
    sub = _valid_submission(unit_cost_usd=49.95)
    report = validate_catalog_submission(sub)
    assert report.accepted is False
    assert any(f.code is OnboardingCheckCode.PRICING_OUT_OF_SCOPE for f in report.findings)


# ---------------------------------------------------------------------------
# 4. Export policy & combat safety-line enforcement
# ---------------------------------------------------------------------------


def test_catalog_sources_enforces_export_policy_and_combat_safety_line():
    # Missing export_policy -> rejected
    sub_no_policy = _valid_submission()
    del sub_no_policy["export_policy"]
    rep_no_policy = validate_catalog_submission(sub_no_policy)
    assert rep_no_policy.accepted is False
    assert any(f.code is OnboardingCheckCode.MISSING_EXPORT_POLICY for f in rep_no_policy.findings)

    # Combat part marked exportable -> rejected (never bypassable)
    sub_bad_combat = _valid_submission(
        id="kinetic-launcher-v1",
        name="Kinetic Launcher Module",
        category=PartCategory.LAUNCHER.value,
        export_policy=ExportPolicy.EXPORTABLE.value,
    )
    rep_bad_combat = validate_catalog_submission(sub_bad_combat)
    assert rep_bad_combat.accepted is False
    assert any(f.code is OnboardingCheckCode.COMBAT_POLICY_VIOLATION for f in rep_bad_combat.findings)

    # Game-level kinetic launcher with export_policy='game_only' -> accepted
    sub_ok_combat = _valid_submission(
        id="kinetic-launcher-v1",
        name="Game Kinetic Launcher Module",
        category=PartCategory.LAUNCHER.value,
        role=None,
        export_policy=ExportPolicy.GAME_ONLY.value,
        specs=[{"name": "declared_launch_energy", "value": 250.0, "unit": Unit.J.value, "badge": Badge.DECLARED.value}],
    )
    rep_ok_combat = validate_catalog_submission(sub_ok_combat)
    assert rep_ok_combat.accepted is True
    assert rep_ok_combat.entries[0].export_policy == "game_only"

    # Visual-only category marked exportable -> rejected
    sub_bad_vis = _valid_submission(
        id="hull-decal-v1",
        name="Decorative Decal Mesh",
        category=PartCategory.VISUAL_DECORATION.value,
        role=None,
        export_policy=ExportPolicy.EXPORTABLE.value,
    )
    rep_bad_vis = validate_catalog_submission(sub_bad_vis)
    assert rep_bad_vis.accepted is False
    assert any(f.code is OnboardingCheckCode.VISUAL_POLICY_VIOLATION for f in rep_bad_vis.findings)

    # Real-weapon replica -> rejected even with game_only
    sub_replica = _valid_submission(
        id="m1-abrams-turret",
        name="M1 Abrams Turret Replica",
        category=PartCategory.LAUNCHER.value,
        role=None,
        export_policy=ExportPolicy.GAME_ONLY.value,
    )
    rep_replica = validate_catalog_submission(sub_replica)
    assert rep_replica.accepted is False
    assert any(f.code is OnboardingCheckCode.REAL_WEAPON_REPLICA for f in rep_replica.findings)

    # Prohibited explosive/warhead/guidance/fabrication content -> rejected
    sub_explosive = _valid_submission(
        id="game-slug-1",
        name="Impact Fuze Warhead Assembly",
        category=PartCategory.PROJECTILE.value,
        role=None,
        export_policy=ExportPolicy.GAME_ONLY.value,
    )
    rep_explosive = validate_catalog_submission(sub_explosive)
    assert rep_explosive.accepted is False
    assert any(f.code is OnboardingCheckCode.SAFETY_LINE_PROHIBITED for f in rep_explosive.findings)


# ---------------------------------------------------------------------------
# 5. Shipped PartDef library catalog source audit
# ---------------------------------------------------------------------------


def test_catalog_sources_shipped_part_library_passes_and_detects_corrupted_part():
    report = validate_shipped_library(LIBRARY_DIR)
    assert report.accepted is True
    assert report.total_entries >= 14
    assert report.rejected_count == 0
    assert report.error_count == 0

    # Corrupt a copy of motor-37d-12v-50-1.json by emptying its cited source
    motor_raw = json.loads((LIBRARY_DIR / "motor-37d-12v-50-1.json").read_text(encoding="utf-8"))
    motor_raw["specs"][0]["source"] = {"ref": ""}
    bad_res = validate_partdef_catalog_sources(motor_raw)
    assert bad_res.accepted is False
    assert bad_res.error_count >= 1


# ---------------------------------------------------------------------------
# 6. Legacy-v0 catalog migration audit (real git tag when present + synthetic fixture)
# ---------------------------------------------------------------------------


def _synthetic_legacy_bundle() -> dict[str, dict[str, Any]]:
    return {
        "components_sample.json": {
            "kind": "component_catalog",
            "catalog_version": "2026-11-09",
            "categories": {
                "actuator": [
                    {
                        "id": "cubemars_ak80-64",
                        "name": "AK80-64 KV80 robotic actuator",
                        "vendor": "CubeMars",
                        "specs": {
                            "peak_torque_Nm": 120,
                            "rated_torque_Nm": 48,
                            "noload_speed_rpm": 75,
                            "noload_speed_rad_s": 7.85,
                            "voltage_V": 48,
                            "diameter_mm": 98,
                            "length_mm": 61.9,
                        },
                        "mass_kg": 0.85,
                        "unit_cost_usd": None,
                        "source_url": "https://www.cubemars.com/product/ak80-64-kv80-robotic-actuator.html",
                        "verified": True,
                        "checked_on": "2026-11-09",
                        "notes": "Product page: peak 120 N*m, rated 48 N*m, 850 g.",
                    },
                    {
                        "id": "mystery_motor_no_url",
                        "name": "Unsourced motor",
                        "vendor": "Unknown",
                        "specs": {"peak_torque_Nm": 10},
                        "mass_kg": 0.5,
                        "source_url": None,
                        "verified": False,
                        "checked_on": "2026-11-09",
                    },
                ],
                "thruster": [
                    {
                        "id": "vacco_48003040",
                        "name": "2 lbf cold gas thruster 48003040",
                        "vendor": "VACCO Industries",
                        "specs": {"thrust_N": 8.896, "inlet_pressure_bar": 17.93, "mass_flow_kg_s": 0.01211},
                        "mass_kg": 0.3765,
                        "source_url": "https://www.vacco.com/images/uploads/pdfs/cold_gas_thrusters.pdf",
                        "verified": True,
                        "checked_on": "2026-11-09",
                        "notes": "Datasheet: 2.0 lbf at 260 psia GN2.",
                    }
                ],
            },
            "materials": {
                "6061-T6": {
                    "density_kg_m3": 2700,
                    "yield_MPa": 276,
                    "E_GPa": 68.9,
                    "source_url": "https://www.glemco.com/capabilities/material-expertise/aluminum-6061-t6/",
                    "verified": True,
                    "checked_on": "2026-11-09",
                    "note": "AA typical values.",
                }
            },
        },
        "rocket_car.json": {
            "kind": "curated_offline_catalog",
            "catalog_version": "2026-11-09",
            "entries": {
                "model_vehicle_mass": {
                    "label": "Model default vehicle mass",
                    "value": 1300,
                    "unit": "kg",
                    "source_url": None,
                    "verified": False,
                    "checked_on": "2026-11-09",
                },
                "wheelbase": {
                    "label": "Wheelbase",
                    "value": 2.825,
                    "unit": "m",
                    "source_url": "https://en.wikipedia.org/wiki/Tesla_Roadster_(second_generation)",
                    "verified": True,
                    "checked_on": "2026-11-09",
                },
                "nozzle_thrust_per_unit": {
                    "label": "Per-nozzle thrust",
                    "value": None,
                    "unit": "N",
                    "source_url": None,
                    "verified": False,
                    "checked_on": "2026-11-09",
                },
            },
        },
        "costs.json": {
            "catalog_version": "2026-11-09",
            "items": {
                "static_fire_test": {
                    "unit_usd_low": None,
                    "unit_usd_high": None,
                    "unit": "test",
                    "status": "unverified",
                    "source_url": None,
                    "note": "No primary per-test source found.",
                }
            },
        },
    }


def test_catalog_sources_legacy_migration_splits_verified_and_dropped_with_si_conversion():
    result = migrate_legacy_catalog(_synthetic_legacy_bundle())
    assert result.total_inspected == 8
    assert result.migrated_count == 3
    assert result.dropped_count == 5
    assert result.validation_report.accepted is True
    assert result.validation_report.error_count == 0

    migrated_by_id = {m.id: m for m in result.migrated}
    assert set(migrated_by_id) == {"cubemars_ak80-64", "vacco_48003040", "mat-6061-t6"}

    # Verify SI conversions: mm -> m, bar -> Pa, MPa/GPa -> Pa
    ak_specs = {s.name: (s.value, s.unit) for s in migrated_by_id["cubemars_ak80-64"].specs}
    assert ak_specs["outer_diameter"] == (pytest.approx(0.098), "m")
    assert ak_specs["length"] == (pytest.approx(0.0619), "m")
    assert ak_specs["peak_torque"] == (120.0, "N*m")

    vacco_specs = {s.name: (s.value, s.unit) for s in migrated_by_id["vacco_48003040"].specs}
    assert vacco_specs["inlet_pressure"] == (pytest.approx(1793000.0), "Pa")
    assert vacco_specs["rated_thrust"] == (pytest.approx(8.896), "N")

    dropped_by_id = {d.legacy_id: d for d in result.dropped}
    assert dropped_by_id["mystery_motor_no_url"].reason_code is DropReasonCode.MISSING_SOURCE_URL
    assert dropped_by_id["model_vehicle_mass"].reason_code is DropReasonCode.MISSING_SOURCE_URL
    assert dropped_by_id["wheelbase"].reason_code is DropReasonCode.SECONDARY_SOURCE_ONLY
    assert dropped_by_id["nozzle_thrust_per_unit"].reason_code is DropReasonCode.NULL_VALUE_GAP
    assert dropped_by_id["static_fire_test"].reason_code is DropReasonCode.MISSING_SOURCE_URL


def test_catalog_sources_legacy_v0_git_tag_migration_matches_procedure_doc():
    """Verify the actual `legacy-v0` catalog in git migrates cleanly (19 migrated, 26 dropped) and is documented."""
    tag_check = subprocess.run(
        ["git", "-C", str(REPO_ROOT), "rev-parse", "--verify", "legacy-v0"],
        capture_output=True,
        text=True,
        check=False,
    )
    if tag_check.returncode != 0:
        pytest.skip("legacy-v0 git tag not available in shallow checkout")

    legacy_files = (
        "components_humanoid_jump.json",
        "components_rocket_car.json",
        "humanoid_jump.json",
        "rocket_car.json",
        "drone.json",
        "costs.json",
    )
    docs: dict[str, Any] = {}
    for fname in legacy_files:
        raw = subprocess.check_output(
            ["git", "-C", str(REPO_ROOT), "show", f"legacy-v0:packages/engine/src/kinetra_engine/catalog/{fname}"],
            text=True,
        )
        docs[fname] = json.loads(raw)

    result = migrate_legacy_catalog(docs)
    assert result.total_inspected == 45
    assert result.migrated_count == 19
    assert result.dropped_count == 26
    assert result.validation_report.accepted is True
    assert result.validation_report.error_count == 0

    # Procedure doc exists and documents every migrated and dropped ID from legacy-v0
    doc_text = PROCEDURE_DOC.read_text(encoding="utf-8")
    for item in result.migrated:
        assert item.id in doc_text, f"migrated id {item.id} missing from catalog-onboarding.md"
    for dropped in result.dropped:
        assert dropped.legacy_id in doc_text, f"dropped id {dropped.legacy_id} missing from catalog-onboarding.md"


# ---------------------------------------------------------------------------
# 7. CLI integration tests (`validate`, `validate-library`, `migrate-legacy`, `schema`)
# ---------------------------------------------------------------------------


def test_catalog_sources_cli_accepts_valid_and_rejects_unsourced_files(tmp_path: Path, capsys: pytest.CaptureFixture[str]):
    good_file = tmp_path / "good.json"
    good_file.write_text(json.dumps(_valid_submission()), encoding="utf-8")

    rc_good = main(["validate", str(good_file), "--json"])
    out_good = json.loads(capsys.readouterr().out)
    assert rc_good == 0
    assert out_good["accepted"] is True
    assert out_good["accepted_count"] == 1

    bad_file = tmp_path / "unsourced.json"
    bad_file.write_text(json.dumps(_valid_submission(source_url="", source_ref="")), encoding="utf-8")

    rc_bad = main(["validate", str(bad_file), "--json"])
    out_bad = json.loads(capsys.readouterr().out)
    assert rc_bad == 1
    assert out_bad["accepted"] is False
    assert out_bad["rejected_count"] == 1
    assert any(f["code"] == OnboardingCheckCode.MISSING_PRIMARY_SOURCE.value for f in out_bad["findings"])

    # validate-library CLI
    rc_lib = main(["validate-library", "--json"])
    out_lib = json.loads(capsys.readouterr().out)
    assert rc_lib == 0
    assert out_lib["accepted"] is True

    # migrate-legacy CLI
    legacy_dir = tmp_path / "legacy"
    legacy_dir.mkdir()
    for fname, doc in _synthetic_legacy_bundle().items():
        (legacy_dir / fname).write_text(json.dumps(doc), encoding="utf-8")
    out_mig_path = tmp_path / "migration.json"
    rc_mig = main(["migrate-legacy", str(legacy_dir), "--out", str(out_mig_path)])
    capsys.readouterr()
    assert rc_mig == 0
    mig_json = json.loads(out_mig_path.read_text(encoding="utf-8"))
    assert mig_json["migrated_count"] == 3
    assert mig_json["dropped_count"] == 5

    # schema CLI
    rc_schema = main(["schema"])
    schema_out = json.loads(capsys.readouterr().out)
    assert rc_schema == 0
    assert "CatalogSubmission" in schema_out["definitions"]
