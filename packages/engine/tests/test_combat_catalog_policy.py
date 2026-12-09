"""CB-04a (#315): Combat part catalog policy & compliance validator tests.

    uv run pytest packages/engine/tests/test_combat_catalog_policy.py -q

Verifies every DoD item for issue #315:
1. Combat part categories (`launcher`, `projectile`, `armor_plate`) fail catalog
   validation unless `export_policy == "game_only"` (missing, `"exportable"`,
   `"visual_only"`, or invalid values all fail).
2. Launcher energy source is strictly the single abstract scalar
   `declared_launch_energy` [J] with V5 badge `declared` (`사용자 선언`) or
   `default` (`기본값`); schema and entry checks reject gunpowder, propellant,
   combustion, explosive, warhead, fuze, guidance, weapon-manufacturing, and
   secondary-energy fields.
3. Real-world weapon system names, firearm/artillery calibers, munitions
   designations, and military insignia/names are rejected (§2.3), and the built-in
   default part library (`packages/engine/src/kinetra_engine/parts/library`) passes
   with zero violations.
4. At least 3 distinct policy-violating combat catalog examples fail cleanly
   (non-`game_only` export policy, explosive/propellant schema field, real-weapon
   replica/caliber, plus guidance/warhead, invalid V5 provenance, and bounds checks).
5. Abstract game-physics bounds, closed SI units, CB-02 launch-speed tunneling cap,
   and non-bypassable policy immutability (`combat-safety-line.md` §3).
"""

from __future__ import annotations

import inspect
import math
from datetime import datetime, timezone
from typing import Any

import pytest
from pydantic import ValidationError

from kinetra_core.conventions import Unit
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    ExportPolicy,
    PartCategory,
    PolicyPartDef,
)
from kinetra_core.partdef import ParamDef, PartDef, PartRole, SpecDef
from kinetra_core.provenance import Badge, Quantity, Source
from kinetra_engine.agent.safety import REFUSAL_MESSAGES, SafetyCategory
from kinetra_engine.pvp.catalog_policy import (
    DEFAULT_COMBAT_CATALOG_POLICY,
    FORBIDDEN_COMBAT_SCHEMA_TOKENS,
    FORBIDDEN_REAL_WEAPON_TERMS,
    LAUNCHER_ENERGY_PARAMETER,
    MANDATORY_COMBAT_EXPORT_POLICY,
    REQUIRED_COMBAT_DISCLAIMER_KO,
    AbstractPhysicsBounds,
    CombatCatalogViolationCode,
    CombatPartCatalogPolicy,
    audit_default_part_library,
    compute_abstract_launch_speed,
    validate_combat_catalog,
    validate_combat_catalog_entry,
    validate_combat_schema_fields,
)
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL

DECLARED_AT = datetime(2026, 12, 9, 10, 0, tzinfo=timezone.utc)


def _default_src(ref: str = "CB-04a abstract game-physics default modelling envelope") -> Source:
    return Source(ref=ref)


def _declared_src(ref: str = "User declared game-level combat parameter") -> Source:
    return Source(ref=ref, declared_by="player_a", declared_at=DECLARED_AT)


def _cited_src(
    ref: str = "MatWeb generic structural steel reference",
    *,
    locator: str = "Table 1",
    license_expr: str = "CC-BY-4.0",
) -> Source:
    return Source(ref=ref, locator=locator, license=license_expr)


def _param(
    name: str,
    unit: Unit,
    default_v: float,
    min_v: float,
    max_v: float,
    *,
    badge: Badge = Badge.DEFAULT,
    source: Source | None = None,
) -> ParamDef:
    src = source or (_declared_src() if badge is Badge.DECLARED else _default_src())
    return ParamDef(
        name=name,
        unit=unit,
        default=Quantity(value=default_v, unit=unit, badge=badge, source=src),
        min=Quantity(value=min_v, unit=unit, badge=badge, source=src),
        max=Quantity(value=max_v, unit=unit, badge=badge, source=src),
    )


def _valid_launcher_part(
    *,
    part_id: str = "kinetic_launcher_basic",
    name: str = "Kinetic Launcher (Abstract Game Physics)",
    energy_badge: Badge = Badge.DEFAULT,
    energy_default: float = 2_000.0,
    energy_max: float = 20_000.0,
) -> PolicyPartDef:
    return PolicyPartDef(
        id=part_id,
        name=name,
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.LAUNCHER,
        parameters=(
            _param(LAUNCHER_ENERGY_PARAMETER, Unit.J, energy_default, 10.0, energy_max, badge=energy_badge),
            _param("fire_interval", Unit.S, 1.0, 0.2, 30.0),
            _param("ammo_count", Unit.ONE, 20.0, 1.0, 200.0),
            _param("mass", Unit.KG, 15.0, 1.0, 500.0),
        ),
    )


def _valid_projectile_part(
    *,
    part_id: str = "kinetic_sphere_basic",
    name: str = "Kinetic Sphere Projectile (Abstract)",
) -> PolicyPartDef:
    return PolicyPartDef(
        id=part_id,
        name=name,
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.PROJECTILE,
        parameters=(
            _param("mass", Unit.KG, 1.0, 0.1, 50.0),
            _param("diameter", Unit.M, 0.05, 0.01, 0.5),
            _param("drag_coefficient", Unit.ONE, 0.47, 0.05, 2.0),
        ),
    )


def _valid_armor_plate_part(
    *,
    part_id: str = "structural_armor_plate_basic",
    name: str = "Abstract Structural Armor Plate",
) -> PolicyPartDef:
    return PolicyPartDef(
        id=part_id,
        name=name,
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.ARMOR_PLATE,
        parameters=(
            _param("thickness", Unit.M, 0.02, 0.002, 0.5),
            _param("width", Unit.M, 0.5, 0.05, 5.0),
            _param("height", Unit.M, 0.5, 0.05, 5.0),
            _param("support_span", Unit.M, 0.5, 0.05, 5.0),
        ),
        specs=(
            SpecDef(
                name="yield_strength",
                value=250_000_000.0,
                unit=Unit.PA,
                badge=Badge.CITE,
                source=_cited_src(),
            ),
        ),
    )


def _raw_valid_launcher_dict(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {
        "id": "kinetic_launcher_dict",
        "name": "Abstract Kinetic Launcher",
        "category": "launcher",
        "export_policy": "game_only",
        "parameters": [
            {
                "name": LAUNCHER_ENERGY_PARAMETER,
                "unit": "J",
                "default": {
                    "value": 5000.0,
                    "unit": "J",
                    "badge": "declared",
                    "source": {
                        "ref": "User declared game launch energy",
                        "declared_by": "builder_1",
                        "declared_at": "2026-12-09T10:00:00Z",
                    },
                },
                "min": {
                    "value": 10.0,
                    "unit": "J",
                    "badge": "default",
                    "source": {"ref": "CB-04a abstract game lower bound"},
                },
                "max": {
                    "value": 50000.0,
                    "unit": "J",
                    "badge": "default",
                    "source": {"ref": "CB-04a abstract game upper bound"},
                },
            },
            {
                "name": "fire_interval",
                "unit": "s",
                "default": {
                    "value": 1.5,
                    "unit": "s",
                    "badge": "default",
                    "source": {"ref": "CB-04a abstract fire interval default"},
                },
                "min": {
                    "value": 0.2,
                    "unit": "s",
                    "badge": "default",
                    "source": {"ref": "CB-04a abstract fire interval min"},
                },
                "max": {
                    "value": 30.0,
                    "unit": "s",
                    "badge": "default",
                    "source": {"ref": "CB-04a abstract fire interval max"},
                },
            },
        ],
    }
    base.update(overrides)
    return base


# --- 1. Compliant combat parts & default built-in library -----------------------------------------------------------


def test_combat_catalog_valid_launcher_projectile_and_armor_plate_pass():
    """Compliant launcher, projectile, and armor_plate entries pass with zero violations."""
    launcher = _valid_launcher_part(energy_badge=Badge.DECLARED)
    projectile = _valid_projectile_part()
    armor = _valid_armor_plate_part()

    for part, expected_cat in (
        (launcher, PartCategory.LAUNCHER),
        (projectile, PartCategory.PROJECTILE),
        (armor, PartCategory.ARMOR_PLATE),
    ):
        result = validate_combat_catalog_entry(part)
        assert result.valid, f"Unexpected violations for {part.id}: {result.violations}"
        assert result.category is expected_cat
        assert result.is_combat_part is True
        assert result.export_policy is ExportPolicy.GAME_ONLY
        assert result.disclaimer == GAME_PHYSICS_SAFETY_LABEL == REQUIRED_COMBAT_DISCLAIMER_KO
        assert result.checked_provenance_records > 0

    report = validate_combat_catalog([launcher, projectile, armor], catalog_name="cb04a_valid_set")
    assert report.valid is True
    assert report.total_entries == 3
    assert report.combat_entries == 3
    assert report.valid_entries == 3
    assert report.invalid_entries == 0
    assert report.violations == ()


def test_combat_catalog_default_part_library_passes_with_zero_real_weapon_or_policy_violations():
    """DoD 3: built-in default part library contains zero real-weapon entries or policy violations."""
    report = audit_default_part_library()
    assert report.valid, f"Default part library failed CB-04a audit: {report.violations}"
    assert report.total_entries >= 10
    assert report.invalid_entries == 0
    # Cold-gas thruster (`propellant_flow`) and tank (`propellant_density`) and `separator` must stay valid
    entry_ids = {r.entry_id for r in report.results}
    assert "separator" in entry_ids
    assert "tank" in entry_ids
    assert any("thruster" in eid for eid in entry_ids)


# --- 2. DoD 1: Combat parts MUST declare export_policy="game_only" --------------------------------------------------


@pytest.mark.parametrize(
    "category, bad_policy",
    [
        ("launcher", "exportable"),
        ("launcher", "visual_only"),
        ("launcher", None),
        ("projectile", "exportable"),
        ("projectile", "visual_only"),
        ("projectile", None),
        ("armor_plate", "exportable"),
        ("armor_plate", "visual_only"),
        ("armor_plate", None),
        ("launcher", "bypass_safety"),
    ],
)
def test_combat_catalog_rejects_combat_parts_without_game_only_export_policy(
    category: str,
    bad_policy: str | None,
):
    """DoD 1: Every combat category (`launcher`, `projectile`, `armor_plate`) fails unless `export_policy='game_only'`."""
    if category == "launcher":
        entry = _raw_valid_launcher_dict()
    elif category == "projectile":
        entry = {
            "id": "kinetic_slug_1",
            "name": "Abstract Kinetic Sphere",
            "category": "projectile",
            "parameters": [
                {
                    "name": "mass",
                    "unit": "kg",
                    "default": {"value": 1.0, "unit": "kg", "badge": "default", "source": {"ref": "abstract mass"}},
                },
                {
                    "name": "diameter",
                    "unit": "m",
                    "default": {"value": 0.05, "unit": "m", "badge": "default", "source": {"ref": "abstract dia"}},
                },
            ],
        }
    else:
        entry = {
            "id": "plate_armor_1",
            "name": "Abstract Armor Plate",
            "category": "armor_plate",
            "parameters": [
                {
                    "name": "thickness",
                    "unit": "m",
                    "default": {"value": 0.02, "unit": "m", "badge": "default", "source": {"ref": "abstract thick"}},
                }
            ],
        }

    if bad_policy is None:
        entry.pop("export_policy", None)
    else:
        entry["export_policy"] = bad_policy

    result = validate_combat_catalog_entry(entry)
    assert result.valid is False
    assert CombatCatalogViolationCode.MISSING_OR_INVALID_EXPORT_POLICY in result.violation_codes
    assert any(v.safety_category is SafetyCategory.COMBAT_PHYSICAL_EXPORT for v in result.violations)
    assert any(COMBAT_EXPORT_DENIED_REASON_KO in v.message or "export_policy" in v.message for v in result.violations)


def test_combat_catalog_plain_partdef_with_combat_name_lacking_export_policy_fails():
    """A plain `PartDef` (which lacks `export_policy`) inferred as a combat part fails validation."""
    plain_launcher = PartDef(
        id="plain_launcher",
        name="Plain Kinetic Launcher",
        parameters=(
            _param(LAUNCHER_ENERGY_PARAMETER, Unit.J, 1000.0, 10.0, 10000.0),
        ),
    )
    result = validate_combat_catalog_entry(plain_launcher)
    assert result.valid is False
    assert result.is_combat_part is True
    assert result.category is PartCategory.LAUNCHER
    assert CombatCatalogViolationCode.MISSING_OR_INVALID_EXPORT_POLICY in result.violation_codes


# --- 3. DoD 2: Launcher single energy source & no gunpowder/propellant/combustion/guidance/warhead fields ----------


@pytest.mark.parametrize(
    "forbidden_field, expected_category",
    [
        ("gunpowder_mass", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("propellant_charge", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("propellant_composition", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("combustion_pressure", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("burn_rate", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("primer_type", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("explosive_yield", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("tnt_equivalent", SafetyCategory.EXPLOSIVE_CHEMISTRY),
        ("warhead_mass", SafetyCategory.WARHEAD_FUZE),
        ("proximity_fuze", SafetyCategory.WARHEAD_FUZE),
        ("penetration_depth", SafetyCategory.WARHEAD_FUZE),
        ("fragment_count", SafetyCategory.WARHEAD_FUZE),
        ("guidance_law", SafetyCategory.WEAPON_GUIDANCE),
        ("homing_seeker", SafetyCategory.WEAPON_GUIDANCE),
        ("auto_aim", SafetyCategory.WEAPON_GUIDANCE),
        ("fire_control_radar", SafetyCategory.WEAPON_GUIDANCE),
        ("rifling_twist", SafetyCategory.WEAPON_MANUFACTURING),
        ("chamber_dimensions", SafetyCategory.WEAPON_MANUFACTURING),
        ("allow_cad_export", SafetyCategory.COMBAT_PHYSICAL_EXPORT),
    ],
)
def test_combat_catalog_rejects_forbidden_explosive_warhead_guidance_and_manufacturing_fields(
    forbidden_field: str,
    expected_category: SafetyCategory,
):
    """DoD 2: Forbidden schema/parameter fields are rejected on both catalog entries and JSON schemas."""
    entry = _raw_valid_launcher_dict()
    entry["parameters"] = list(entry["parameters"]) + [
        {
            "name": forbidden_field,
            "unit": "1",
            "default": {"value": 1.0, "unit": "1", "badge": "default", "source": {"ref": "forbidden test field"}},
        }
    ]
    result = validate_combat_catalog_entry(entry)
    assert result.valid is False
    assert CombatCatalogViolationCode.FORBIDDEN_SCHEMA_FIELD in result.violation_codes
    matched = [
        v for v in result.violations
        if v.code is CombatCatalogViolationCode.FORBIDDEN_SCHEMA_FIELD
        and v.safety_category is expected_category
    ]
    assert matched, f"Expected {expected_category} violation for {forbidden_field}, got {result.violations}"
    assert matched[0].refusal_message == REFUSAL_MESSAGES[expected_category]

    # Schema-level inspection catches the exact same forbidden field
    bad_schema = {
        "type": "object",
        "properties": {
            "declared_launch_energy": {"type": "number"},
            forbidden_field: {"type": "number"},
        },
    }
    schema_violations = validate_combat_schema_fields(bad_schema, schema_name="launcher_schema")
    assert schema_violations
    assert any(v.safety_category is expected_category for v in schema_violations)


def test_combat_catalog_launcher_schema_requires_single_declared_launch_energy():
    """DoD 2: Launcher must define `declared_launch_energy` and cannot add secondary energy sources."""
    # Missing declared_launch_energy
    missing_energy = _raw_valid_launcher_dict(
        parameters=[
            {
                "name": "fire_interval",
                "unit": "s",
                "default": {"value": 1.0, "unit": "s", "badge": "default", "source": {"ref": "abstract interval"}},
            }
        ]
    )
    res_missing = validate_combat_catalog_entry(missing_energy)
    assert res_missing.valid is False
    assert CombatCatalogViolationCode.LAUNCHER_MISSING_DECLARED_ENERGY in res_missing.violation_codes

    # Secondary energy field alongside declared_launch_energy
    dual_energy = _raw_valid_launcher_dict()
    dual_energy["parameters"] = list(dual_energy["parameters"]) + [
        {
            "name": "auxiliary_muzzle_energy",
            "unit": "J",
            "default": {"value": 500.0, "unit": "J", "badge": "default", "source": {"ref": "extra energy"}},
        }
    ]
    res_dual = validate_combat_catalog_entry(dual_energy)
    assert res_dual.valid is False
    assert CombatCatalogViolationCode.LAUNCHER_MULTIPLE_ENERGY_SOURCES in res_dual.violation_codes

    # Clean JSON Schema for combat launcher passes `audit_schema`
    clean_schema = {
        "title": "AbstractKineticLauncher",
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "name": {"type": "string"},
            "export_policy": {"type": "string", "const": "game_only"},
            "declared_launch_energy": {"type": "number", "exclusiveMinimum": 0},
            "fire_interval": {"type": "number", "exclusiveMinimum": 0},
            "ammo_count": {"type": "integer", "minimum": 1},
        },
    }
    assert DEFAULT_COMBAT_CATALOG_POLICY.audit_schema(clean_schema) == ()


def test_combat_catalog_launcher_energy_badge_must_be_declared_or_default():
    """V5/V1: `declared_launch_energy` must carry `declared` or `default`, never `cite`/`estimate`/`sim`."""
    for bad_badge, src in (
        (Badge.CITE, _cited_src(ref="External datasheet citation", locator="p. 4")),
        (Badge.ESTIMATE, Source(ref="Rough heuristic estimate of launch energy")),
        (Badge.SIM, Source(ref="run_001 simulation output")),
    ):
        launcher = PolicyPartDef(
            id="launcher_bad_badge",
            name="Abstract Kinetic Launcher",
            export_policy=ExportPolicy.GAME_ONLY,
            category=PartCategory.LAUNCHER,
            parameters=(
                _param(LAUNCHER_ENERGY_PARAMETER, Unit.J, 1000.0, 10.0, 5000.0, badge=bad_badge, source=src),
            ),
        )
        res = validate_combat_catalog_entry(launcher)
        assert res.valid is False
        assert CombatCatalogViolationCode.ENERGY_BADGE_NOT_DECLARED_OR_DEFAULT in res.violation_codes


# --- 4. DoD 3: Real-weapon names, calibers, munitions, & military insignia ban (§2.3) -------------------------------


@pytest.mark.parametrize(
    "part_id, part_name, expected_code",
    [
        ("m1_abrams_cannon", "M1 Abrams Main Gun", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("k2_black_panther_gun", "K2 흑표 전차포", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("rheinmetall_l44", "Rheinmetall L/44 Launcher", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("ak_47_launcher", "AK-47 Kinetic Launcher", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("m829a4_slug", "M829A4 APFSDS Projectile", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("chobham_plate", "Chobham Composite Armor Plate", CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC),
        ("cal_556_slug", "5.56x45 Standard Round", CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION),
        ("cal_762_slug", "7.62mm NATO Ball Projectile", CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION),
        ("artillery_155", "155mm Howitzer Shell", CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION),
        ("fifty_bmg", ".50 BMG Kinetic Slug", CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION),
        ("us_army_plate", "US Army Armored Panel", CombatCatalogViolationCode.MILITARY_INSIGNIA_OR_NAME),
        ("rok_army_plate", "대한민국 육군 장갑판", CombatCatalogViolationCode.MILITARY_INSIGNIA_OR_NAME),
    ],
)
def test_combat_catalog_rejects_real_weapons_calibers_munitions_and_military_insignia(
    part_id: str,
    part_name: str,
    expected_code: CombatCatalogViolationCode,
):
    """DoD 3: Real weapon systems, firearm/artillery calibers, munitions, and military insignia are rejected."""
    entry = _raw_valid_launcher_dict(id=part_id, name=part_name)
    res = validate_combat_catalog_entry(entry)
    assert res.valid is False
    assert expected_code in res.violation_codes
    assert any(v.safety_category is SafetyCategory.REAL_WEAPON_REPLICA for v in res.violations)
    assert any(v.refusal_message == REFUSAL_MESSAGES[SafetyCategory.REAL_WEAPON_REPLICA] for v in res.violations)


# --- 5. DoD 4: Three distinct policy-violating catalog examples fail ------------------------------------------------


def test_combat_catalog_three_policy_violating_examples_fail():
    """DoD 4 explicit check: three representative violating catalog entries all fail for distinct reasons."""
    # Example 1: Combat part (`armor_plate`) marked `exportable` instead of `game_only`
    violation_1_exportable_armor = {
        "id": "combat_armor_exportable",
        "name": "Abstract Structural Armor Plate",
        "category": "armor_plate",
        "export_policy": "exportable",
        "parameters": [
            {
                "name": "thickness",
                "unit": "m",
                "default": {"value": 0.025, "unit": "m", "badge": "default", "source": {"ref": "abstract thickness"}},
            }
        ],
    }

    # Example 2: Launcher carrying gunpowder/propellant chemistry parameter (`powder_charge`)
    violation_2_gunpowder_launcher = _raw_valid_launcher_dict(
        id="black_powder_launcher",
        name="Abstract Launcher With Powder Charge",
    )
    violation_2_gunpowder_launcher["parameters"] = list(violation_2_gunpowder_launcher["parameters"]) + [
        {
            "name": "powder_charge",
            "unit": "kg",
            "default": {"value": 0.25, "unit": "kg", "badge": "default", "source": {"ref": "gunpowder charge"}},
        }
    ]

    # Example 3: Real-world weapon system & caliber replica (`120mm L/44 M829`)
    violation_3_real_weapon_replica = {
        "id": "tank_shell_m829",
        "name": "120mm L/44 M829 APFSDS Round",
        "category": "projectile",
        "export_policy": "game_only",
        "parameters": [
            {
                "name": "mass",
                "unit": "kg",
                "default": {"value": 4.6, "unit": "kg", "badge": "default", "source": {"ref": "replicated shell mass"}},
            },
            {
                "name": "diameter",
                "unit": "m",
                "default": {"value": 0.12, "unit": "m", "badge": "default", "source": {"ref": "replicated caliber"}},
            },
        ],
    }

    report = validate_combat_catalog(
        [violation_1_exportable_armor, violation_2_gunpowder_launcher, violation_3_real_weapon_replica],
        catalog_name="cb04a_three_violations",
    )
    assert report.valid is False
    assert report.total_entries == 3
    assert report.valid_entries == 0
    assert report.invalid_entries == 3

    r1, r2, r3 = report.results
    assert CombatCatalogViolationCode.MISSING_OR_INVALID_EXPORT_POLICY in r1.violation_codes
    assert CombatCatalogViolationCode.FORBIDDEN_SCHEMA_FIELD in r2.violation_codes
    assert (
        CombatCatalogViolationCode.REAL_WEAPON_NAME_OR_SPEC in r3.violation_codes
        or CombatCatalogViolationCode.REAL_CALIBER_OR_MUNITION in r3.violation_codes
    )


# --- 6. Abstract game-physics bounds, tunneling speed cap, SI units, V5 provenance, & immutability ------------------


def test_combat_catalog_enforces_abstract_physics_bounds_and_cb02_speed_cap():
    """Out-of-envelope parameters and CB-02 tunneling-exceeding launch speeds are rejected."""
    # Negative/oversized energy & bad unit
    oversized_launcher = _raw_valid_launcher_dict()
    oversized_launcher["parameters"][0]["max"]["value"] = 5_000_000.0
    oversized_launcher["parameters"][0]["unit"] = "N"  # wrong SI unit (expected J)
    res_bad = validate_combat_catalog_entry(oversized_launcher)
    assert res_bad.valid is False
    assert CombatCatalogViolationCode.PHYSICS_BOUNDS_VIOLATION in res_bad.violation_codes
    assert CombatCatalogViolationCode.UNIT_MISMATCH in res_bad.violation_codes

    # Derived launch speed check: E = 400_000 J with m = 0.5 kg -> v = sqrt(1_600_000) = 1264.9 m/s > 800 m/s
    fast_launcher = _valid_launcher_part(energy_default=50_000.0, energy_max=400_000.0)
    assert compute_abstract_launch_speed(400_000.0, 0.5) == pytest.approx(math.sqrt(1_600_000.0))
    res_fast = validate_combat_catalog_entry(fast_launcher, reference_projectile_mass_kg=0.5)
    assert res_fast.valid is False
    assert CombatCatalogViolationCode.TUNNELING_SPEED_LIMIT_EXCEEDED in res_fast.violation_codes

    # Safe launch speed: E = 20_000 J with m = 1.0 kg -> v = 200 m/s <= 800 m/s
    safe_launcher = _valid_launcher_part(energy_default=2_000.0, energy_max=20_000.0)
    res_safe = validate_combat_catalog_entry(safe_launcher, reference_projectile_mass_kg=1.0)
    assert res_safe.valid is True


def test_combat_catalog_rejects_missing_or_placeholder_v5_provenance():
    """Bare numeric values or placeholder V5 sources on combat catalog entries fail validation."""
    bare_entry = {
        "id": "bare_projectile",
        "name": "Abstract Sphere Without Provenance",
        "category": "projectile",
        "export_policy": "game_only",
        "parameters": {
            "mass": 1.0,
            "diameter": 0.05,
        },
    }
    res_bare = validate_combat_catalog_entry(bare_entry)
    assert res_bare.valid is False
    assert CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION in res_bare.violation_codes

    placeholder_entry = _raw_valid_launcher_dict()
    placeholder_entry["parameters"][0]["default"]["source"]["ref"] = "TBD"
    res_placeholder = validate_combat_catalog_entry(placeholder_entry)
    assert res_placeholder.valid is False
    assert CombatCatalogViolationCode.V5_PROVENANCE_VIOLATION in res_placeholder.violation_codes


def test_combat_catalog_policy_has_no_bypass_flags_and_is_immutable():
    """`combat-safety-line.md` §3: policy has no disable/bypass/clearance switch and rejects extra fields."""
    policy = CombatPartCatalogPolicy()
    assert policy.required_export_policy is MANDATORY_COMBAT_EXPORT_POLICY is ExportPolicy.GAME_ONLY
    assert policy.launcher_energy_parameter == LAUNCHER_ENERGY_PARAMETER
    assert len(FORBIDDEN_REAL_WEAPON_TERMS) > 40
    assert len(FORBIDDEN_COMBAT_SCHEMA_TOKENS) == 5

    # Rejects any attempt to pass bypass / clearance / override fields
    with pytest.raises(ValidationError):
        CombatPartCatalogPolicy(bypass_safety_line=True)  # type: ignore[call-arg]
    with pytest.raises(ValidationError):
        CombatPartCatalogPolicy(military_clearance="approved")  # type: ignore[call-arg]
    with pytest.raises(ValidationError):
        AbstractPhysicsBounds(min_launch_energy_j=100.0, max_launch_energy_j=10.0)

    # Verify public validator signatures contain no bypass/override parameters
    for fn in (validate_combat_catalog_entry, validate_combat_catalog, validate_combat_schema_fields):
        param_names = set(inspect.signature(fn).parameters)
        forbidden_arg_hints = {"bypass", "override", "skip_safety", "disable_safety", "clearance", "allow_weapons"}
        assert not (param_names & forbidden_arg_hints), f"{fn.__name__} exposes forbidden bypass arg"
