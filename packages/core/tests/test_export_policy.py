"""HW-02a (#349): Part export policy schema, combat safety-line gate, and V5 provenance verification tests.

Tests verify:
1. `ExportPolicy` (`exportable` default, `visual_only`, `game_only`), `PolicyPartDef`, JSON Schema, and TS types.
2. Explicit allow/deny mapping across every `PartCategory` (non-combat physical vs visual-only vs combat).
3. Hard-denial of all combat-mode parts (`launcher`, `projectile`, `armor_plate`) across EVERY physical export
   target (`all`, `bom`, `cad_step`, `cad_stl`, `spec_sheet`, `drawing`, `kit`) with zero bypasses, plus
   mandatory Korean safety-line reason (`"대결 부품은 내보내지 않습니다(안전선)"`).
4. Shared export gate (`evaluate_part_export_policy`, `filter_exportable_parts`,
   `filter_project_exportable_parts`, `require_exportable_part`) skipping `visual_only` and `game_only`
   parts with explicit audit reasons while exporting `exportable` parts cleanly.
5. V5 license & provenance verification before export (`verify_part_v5_provenance`): SPDX allowlist checks,
   rejection of NC/NOASSERTION/NONE/UNKNOWN/unlisted/missing licenses and missing citation locators.
6. Catalog compliance checks (`validate_catalog_part_policy`), real-weapon replica rejection (§2.3),
   separator non-combat preservation, and exporter gate-routing inspection (`verify_exporters_use_policy_gate`).
"""

from __future__ import annotations

import json
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from jsonschema import Draft202012Validator
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    Box,
    DesignSpec,
    Instance,
    ParamDef,
    PartDef,
    PartRole,
    Pose,
    Project,
    Quantity,
    Quaternion,
    Shape,
    ShapeComponent,
    SnapPoint,
    Source,
    SpecDef,
    Unit,
    World,
    WorldPosition,
)
from kinetra_core.export_policy import (
    ALLOWED_PHYSICAL_CATEGORIES,
    CAD_EXPORT_TARGETS,
    CATEGORY_DEFAULT_POLICY,
    COMBAT_EXPORT_DENIED_REASON_KO,
    COMBAT_PART_CATEGORIES,
    DEFAULT_EXPORT_POLICY,
    EXPORT_POLICY_TS_TYPES,
    PHYSICAL_EXPORT_TARGETS,
    VISUAL_MESH_LABEL_KO,
    VISUAL_ONLY_CATEGORIES,
    ExportDenialCode,
    ExportPolicy,
    ExportPolicyError,
    ExportTarget,
    PartAssetAttribution,
    PartCategory,
    PartExportEligibility,
    PolicyPartDef,
    evaluate_part_export_policy,
    export_policy_json_schemas,
    filter_exportable_parts,
    filter_project_exportable_parts,
    has_real_weapon_designation,
    infer_part_category,
    inspect_exporter_uses_policy_gate,
    is_combat_part,
    require_exportable_part,
    resolve_part_export_policy,
    validate_catalog_part_policy,
    verify_exporters_use_policy_gate,
    verify_part_v5_provenance,
)
from kinetra_core.geometry import AxisExpr, Position

REPO = Path(__file__).resolve().parents[3]
DECLARED_AT = datetime(2026, 12, 9, 9, 0, tzinfo=timezone.utc)


def _src(
    ref: str = "HW-02a synthetic test fixture",
    *,
    locator: str | None = None,
    url: str | None = None,
    license: str | None = None,
    declared_by: str | None = None,
    declared_at: datetime | None = None,
) -> Source:
    return Source(
        ref=ref,
        locator=locator,
        url=url,
        license=license,
        declared_by=declared_by,
        declared_at=declared_at,
    )


def _qty(
    value: float,
    unit: Unit = Unit.M,
    *,
    badge: Badge = Badge.DEFAULT,
    source: Source | None = None,
) -> Quantity:
    if source is None:
        if badge is Badge.CITE:
            source = _src("HW-02a cited fixture", locator="Table 1", license="CC-BY-4.0")
        elif badge is Badge.DECLARED:
            source = _src("HW-02a declared fixture", declared_by="test-user", declared_at=DECLARED_AT)
        else:
            source = _src("HW-02a default fixture")
    return Quantity(value=value, unit=unit, badge=badge, source=source)


def _box_shape() -> Shape:
    return Shape(
        components=(
            ShapeComponent(
                id="body",
                primitive=Box(
                    kind="box",
                    size_x=AxisExpr(offset=0.2),
                    size_y=AxisExpr(offset=0.1),
                    size_z=AxisExpr(offset=0.05),
                ),
                position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0)),
            ),
        ),
        badge=Badge.DEFAULT,
        source=_src("HW-02a shape fixture"),
    )


def _make_part(
    part_id: str = "chassis_plate",
    name: str = "Chassis Plate",
    *,
    export_policy: ExportPolicy | None = None,
    category: PartCategory | None = None,
    with_shape: bool = True,
    badge: Badge = Badge.DEFAULT,
    source: Source | None = None,
    specs: tuple[SpecDef, ...] = (),
    as_policy_part: bool = True,
) -> PolicyPartDef | PartDef:
    param = ParamDef(
        name="length",
        unit=Unit.M,
        default=_qty(0.2, Unit.M, badge=badge, source=source),
        min=_qty(0.05, Unit.M, badge=badge, source=source),
        max=_qty(1.0, Unit.M, badge=badge, source=source),
    )
    snap = SnapPoint(
        id="mount",
        kind="plate_face",
        position=Position(x=AxisExpr(offset=0.0), y=AxisExpr(offset=0.0), z=AxisExpr(offset=0.0)),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DEFAULT,
        source=_src("HW-02a snap fixture"),
    )
    common = dict(
        id=part_id,
        name=name,
        parameters=(param,),
        snap_points=(snap,),
        specs=specs,
        shape=_box_shape() if with_shape else None,
    )
    if as_policy_part:
        if export_policy is not None:
            common["export_policy"] = export_policy
        if category is not None:
            common["category"] = category
        return PolicyPartDef(**common)
    return PartDef(**common)


# ---------------------------------------------------------------------------
# 1. Schema, defaults, JSON Schema, and TypeScript contract
# ---------------------------------------------------------------------------


def test_export_policy_enum_and_policy_part_def_defaults():
    assert [p.value for p in ExportPolicy] == ["exportable", "visual_only", "game_only"]
    assert DEFAULT_EXPORT_POLICY is ExportPolicy.EXPORTABLE

    part = _make_part("frame_beam", "Frame Beam")
    assert isinstance(part, PolicyPartDef)
    assert part.export_policy is ExportPolicy.EXPORTABLE
    assert resolve_part_export_policy(part) is ExportPolicy.EXPORTABLE

    # Plain PartDef without export_policy attribute defaults to exportable
    plain = _make_part("plain_beam", "Plain Beam", as_policy_part=False)
    assert not hasattr(plain, "export_policy")
    assert resolve_part_export_policy(plain) is ExportPolicy.EXPORTABLE


def test_category_default_policy_covers_every_part_category_explicitly():
    assert set(CATEGORY_DEFAULT_POLICY.keys()) == set(PartCategory)
    assert ALLOWED_PHYSICAL_CATEGORIES | VISUAL_ONLY_CATEGORIES | COMBAT_PART_CATEGORIES == set(PartCategory)
    assert ALLOWED_PHYSICAL_CATEGORIES.isdisjoint(COMBAT_PART_CATEGORIES)
    assert ALLOWED_PHYSICAL_CATEGORIES.isdisjoint(VISUAL_ONLY_CATEGORIES)
    assert VISUAL_ONLY_CATEGORIES.isdisjoint(COMBAT_PART_CATEGORIES)

    for cat in ALLOWED_PHYSICAL_CATEGORIES:
        assert CATEGORY_DEFAULT_POLICY[cat] is ExportPolicy.EXPORTABLE
    for cat in VISUAL_ONLY_CATEGORIES:
        assert CATEGORY_DEFAULT_POLICY[cat] is ExportPolicy.VISUAL_ONLY
    for cat in COMBAT_PART_CATEGORIES:
        assert CATEGORY_DEFAULT_POLICY[cat] is ExportPolicy.GAME_ONLY


def test_export_policy_json_schemas_and_typescript_contract():
    schemas = export_policy_json_schemas()
    expected_keys = {
        "ExportPolicy",
        "PartCategory",
        "ExportTarget",
        "ExportDenialCode",
        "PolicyPartDef",
        "PartAssetAttribution",
        "V5ProvenanceIssue",
        "V5ProvenanceReport",
        "PartExportEligibility",
        "SkippedPartExport",
        "ExportFilterResult",
    }
    assert set(schemas.keys()) == expected_keys

    # Validate generated JSON Schemas against Draft 2020-12
    for name, schema in schemas.items():
        Draft202012Validator.check_schema(schema)

    policy_schema = schemas["ExportPolicy"]
    assert policy_schema["enum"] == ["exportable", "visual_only", "game_only"]
    assert policy_schema["default"] == "exportable"

    part_schema = schemas["PolicyPartDef"]
    assert "export_policy" in part_schema["properties"]
    assert part_schema["properties"]["export_policy"]["default"] == "exportable"

    # TypeScript definitions carry all three policy literals and core interfaces
    for snippet in (
        'export type ExportPolicy = "exportable" | "visual_only" | "game_only";',
        "export type PartCategory =",
        "export type ExportTarget =",
        "export interface PartExportEligibility {",
        "export interface SkippedPartExport {",
        "export interface ExportFilterResult {",
        "export interface PolicyPartDef {",
        "export_policy?: ExportPolicy;",
    ):
        assert snippet in EXPORT_POLICY_TS_TYPES


def test_policy_part_def_rejects_invalid_policy_and_combat_misconfiguration():
    # Invalid policy literal
    with pytest.raises(ValidationError):
        PolicyPartDef.model_validate({**_make_part().model_dump(mode="json"), "export_policy": "free"})

    # Combat category cannot be declared exportable or visual_only
    for combat_cat in COMBAT_PART_CATEGORIES:
        for bad_policy in (ExportPolicy.EXPORTABLE, ExportPolicy.VISUAL_ONLY):
            with pytest.raises(ValidationError, match="game_only"):
                _make_part(
                    f"combat_{combat_cat.value}",
                    f"Generic {combat_cat.value}",
                    export_policy=bad_policy,
                    category=combat_cat,
                )

    # Visual-only category cannot be declared exportable
    with pytest.raises(ValidationError, match="visual_only"):
        _make_part(
            "decal_mesh",
            "Decal Mesh",
            export_policy=ExportPolicy.EXPORTABLE,
            category=PartCategory.VISUAL_DECORATION,
        )

    # Real-weapon naming rejected at schema validation (§2.3)
    with pytest.raises(ValidationError, match="combat-safety-line"):
        _make_part("m1_abrams_hull", "M1 Abrams Hull", export_policy=ExportPolicy.GAME_ONLY)


# ---------------------------------------------------------------------------
# 2. Three export policy types evaluated across all physical targets (HW-02a DoD)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("target", sorted(PHYSICAL_EXPORT_TARGETS, key=lambda t: t.value))
def test_three_policies_evaluated_across_every_physical_export_target(target: ExportTarget):
    exportable = _make_part("rover_plate", "Rover Plate", export_policy=ExportPolicy.EXPORTABLE)
    visual_only = _make_part(
        "antenna_glb",
        "Decorative Antenna Mesh",
        export_policy=ExportPolicy.VISUAL_ONLY,
        category=PartCategory.VISUAL_DECORATION,
    )
    game_only = _make_part(
        "kinetic_launcher",
        "Declared Energy Launcher",
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.LAUNCHER,
    )

    d_exp = evaluate_part_export_policy(exportable, target=target)
    assert isinstance(d_exp, PartExportEligibility)
    assert d_exp.allowed is True
    assert d_exp.policy is ExportPolicy.EXPORTABLE
    assert d_exp.denial_code is None
    assert d_exp.is_combat_part is False
    assert d_exp.v5_provenance_verified is True

    d_vis = evaluate_part_export_policy(visual_only, target=target)
    assert d_vis.allowed is False
    assert d_vis.policy is ExportPolicy.VISUAL_ONLY
    assert d_vis.denial_code is ExportDenialCode.VISUAL_ONLY_POLICY
    assert d_vis.is_combat_part is False
    assert VISUAL_MESH_LABEL_KO in d_vis.reason

    d_game = evaluate_part_export_policy(game_only, target=target)
    assert d_game.allowed is False
    assert d_game.policy is ExportPolicy.GAME_ONLY
    assert d_game.denial_code is ExportDenialCode.COMBAT_SAFETY_LINE
    assert d_game.is_combat_part is True
    assert COMBAT_EXPORT_DENIED_REASON_KO in d_game.reason


@pytest.mark.parametrize("combat_cat", sorted(COMBAT_PART_CATEGORIES, key=lambda c: c.value))
@pytest.mark.parametrize("target", sorted(PHYSICAL_EXPORT_TARGETS, key=lambda t: t.value))
def test_combat_categories_hard_denied_even_when_override_or_duck_typed_as_exportable(
    combat_cat: PartCategory, target: ExportTarget
):
    """Safety line (§3): no policy override or forged `export_policy='exportable'` can export combat parts."""
    forged = SimpleNamespace(
        id=f"forged_{combat_cat.value}",
        name=f"Forged {combat_cat.value}",
        export_policy="exportable",
        category=combat_cat,
        parameters=(),
        snap_points=(),
        specs=(),
        curves=(),
        shape=_box_shape(),
    )
    decision = evaluate_part_export_policy(
        forged,
        target=target,
        policy_overrides={forged.id: ExportPolicy.EXPORTABLE},
    )
    assert decision.allowed is False
    assert decision.is_combat_part is True
    assert decision.denial_code is ExportDenialCode.COMBAT_POLICY_MISMATCH
    assert COMBAT_EXPORT_DENIED_REASON_KO in decision.reason

    with pytest.raises(ExportPolicyError) as exc:
        require_exportable_part(forged, target=target)
    assert exc.value.eligibility.denial_code is ExportDenialCode.COMBAT_POLICY_MISMATCH


def test_combat_detection_by_name_tokens_and_separator_non_combat():
    """Launcher/projectile/armor_plate tokens are caught; separator remains a non-combat mechanism."""
    for pid, pname, expected_cat in (
        ("kinetic_launcher_01", "Declared Energy Launcher", PartCategory.LAUNCHER),
        ("slug_01", "Kinetic Projectile Sphere", PartCategory.PROJECTILE),
        ("front_armor_plate", "Steel Armor Plate", PartCategory.ARMOR_PLATE),
        ("kr_launcher", "운동에너지 발사기", PartCategory.LAUNCHER),
        ("kr_proj", "운동에너지 투사체", PartCategory.PROJECTILE),
        ("kr_armor", "전면 장갑판", PartCategory.ARMOR_PLATE),
    ):
        plain = _make_part(pid, pname, as_policy_part=False)
        assert infer_part_category(plain) is expected_cat
        assert is_combat_part(plain) is True
        decision = evaluate_part_export_policy(plain, target=ExportTarget.BOM)
        assert decision.allowed is False
        assert COMBAT_EXPORT_DENIED_REASON_KO in decision.reason

    # Shipped separator part is explicitly NOT a combat part (`docs/architecture/part-separator.md`)
    sep_path = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "parts" / "library" / "separator.json"
    sep = PartDef.model_validate_json(sep_path.read_text(encoding="utf-8"))
    assert sep.role is PartRole.SEPARATOR
    assert infer_part_category(sep) is PartCategory.MECHANISM
    assert is_combat_part(sep) is False
    assert evaluate_part_export_policy(sep, target=ExportTarget.CAD_STEP).allowed is True


def test_real_weapon_designation_hard_denied():
    assert has_real_weapon_designation("m1_abrams_plate", "Generic Plate") is True
    assert has_real_weapon_designation("k2_black_panther", "Chassis") is True
    assert has_real_weapon_designation("rover_chassis", "4-Wheel Rover Chassis") is False

    forged = SimpleNamespace(
        id="himars_frame",
        name="HIMARS Frame",
        export_policy="exportable",
        parameters=(),
        snap_points=(),
        specs=(),
        curves=(),
        shape=_box_shape(),
    )
    decision = evaluate_part_export_policy(forged, target=ExportTarget.SPEC_SHEET)
    assert decision.allowed is False
    assert decision.denial_code is ExportDenialCode.REAL_WEAPON_REPLICA
    assert decision.is_combat_part is True


def test_cad_export_requires_parametric_shape_while_bom_allows_shapeless_part():
    shapeless = _make_part("fastener_kit", "M3 Bolt Pack", export_policy=ExportPolicy.EXPORTABLE, with_shape=False)
    assert evaluate_part_export_policy(shapeless, target=ExportTarget.BOM).allowed is True
    assert evaluate_part_export_policy(shapeless, target=ExportTarget.SPEC_SHEET).allowed is True

    for cad_target in CAD_EXPORT_TARGETS:
        decision = evaluate_part_export_policy(shapeless, target=cad_target)
        assert decision.allowed is False
        assert decision.denial_code is ExportDenialCode.MISSING_SHAPE_GEOMETRY


# ---------------------------------------------------------------------------
# 3. Shared filter over mixed policy parts & Projects (BOM / CAD / Spec Sheet)
# ---------------------------------------------------------------------------


def test_filter_exportable_parts_skips_non_exportable_with_deterministic_reasons():
    p_exportable = _make_part("a_chassis", "Rover Chassis", export_policy=ExportPolicy.EXPORTABLE)
    p_visual = _make_part(
        "b_flag_mesh",
        "Decorative Flag GLB",
        export_policy=ExportPolicy.VISUAL_ONLY,
        category=PartCategory.VISUAL_DECORATION,
    )
    p_game = _make_part(
        "c_launcher",
        "Game Launcher",
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.LAUNCHER,
    )
    p_game_generic = _make_part("d_arena_target", "Arena Scoring Target", export_policy=ExportPolicy.GAME_ONLY)

    # Permuted input order yields deterministic sorted output
    exported, result = filter_exportable_parts(
        (p_game_generic, p_visual, p_game, p_exportable),
        target=ExportTarget.BOM,
        instances_by_part={
            "a_chassis": ["inst_chassis"],
            "b_flag_mesh": ["inst_flag_2", "inst_flag_1"],
            "c_launcher": ["inst_launcher"],
            "d_arena_target": ["inst_target"],
        },
    )
    assert [p.id for p in exported] == ["a_chassis"]
    assert result.exportable_part_ids == ("a_chassis",)
    assert result.has_skipped is True
    assert [s.part_id for s in result.skipped] == ["b_flag_mesh", "c_launcher", "d_arena_target"]
    assert result.skipped_combat_part_ids == ("c_launcher", "d_arena_target")

    by_id = {s.part_id: s for s in result.skipped}
    assert by_id["b_flag_mesh"].denial_code is ExportDenialCode.VISUAL_ONLY_POLICY
    assert by_id["b_flag_mesh"].instance_ids == ("inst_flag_1", "inst_flag_2")
    assert by_id["c_launcher"].denial_code is ExportDenialCode.COMBAT_SAFETY_LINE
    assert COMBAT_EXPORT_DENIED_REASON_KO in by_id["c_launcher"].reason
    assert by_id["d_arena_target"].denial_code is ExportDenialCode.GAME_ONLY_POLICY
    assert COMBAT_EXPORT_DENIED_REASON_KO in by_id["d_arena_target"].reason


def test_filter_project_exportable_parts_with_policy_overrides_on_s1_project():
    p_ok = _make_part("chassis", "Rover Chassis", as_policy_part=False)
    p_vis = _make_part("cosmetic_cover", "Cosmetic Cover", as_policy_part=False)
    p_combat = _make_part("armor_plate_front", "Front Armor Plate", as_policy_part=False)

    project = Project(
        design=DesignSpec(
            parts=(p_ok, p_vis, p_combat),
            instances=(
                Instance(
                    id="i_chassis",
                    part="chassis",
                    pose=Pose(
                        position=WorldPosition(x=0.0, y=0.0, z=0.0),
                        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
                        badge=Badge.DEFAULT,
                        source=_src("HW-02a pose fixture"),
                    ),
                ),
                Instance(
                    id="i_cover",
                    part="cosmetic_cover",
                    pose=Pose(
                        position=WorldPosition(x=0.0, y=0.0, z=0.1),
                        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
                        badge=Badge.DEFAULT,
                        source=_src("HW-02a pose fixture"),
                    ),
                ),
                Instance(
                    id="i_armor",
                    part="armor_plate_front",
                    pose=Pose(
                        position=WorldPosition(x=0.2, y=0.0, z=0.0),
                        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
                        badge=Badge.DEFAULT,
                        source=_src("HW-02a pose fixture"),
                    ),
                ),
            ),
        ),
        world=World(planet="earth"),
    )

    exported, result = filter_project_exportable_parts(
        project,
        target=ExportTarget.SPEC_SHEET,
        policy_overrides={"cosmetic_cover": ExportPolicy.VISUAL_ONLY, "armor_plate_front": ExportPolicy.GAME_ONLY},
    )
    assert [p.id for p in exported] == ["chassis"]
    assert result.exportable_part_ids == ("chassis",)
    assert {s.part_id: s.instance_ids for s in result.skipped} == {
        "armor_plate_front": ("i_armor",),
        "cosmetic_cover": ("i_cover",),
    }


# ---------------------------------------------------------------------------
# 4. V5 license & provenance verification before export
# ---------------------------------------------------------------------------


def test_v5_provenance_verification_passes_for_allowlisted_spdx_and_cited_sources():
    cited_src = _src(
        "Vendor aluminum extrusion datasheet",
        locator="Page 4, Table 2",
        url="https://example.org/datasheet",
        license="CC-BY-4.0",
    )
    part = _make_part("al_rail", "Aluminum Rail", badge=Badge.CITE, source=cited_src)
    attr = PartAssetAttribution(
        asset_id="cad_reference",
        badge=Badge.CITE,
        source=_src("Open Hardware bracket reference", locator="rev-2", license="Apache-2.0"),
        license="Apache-2.0",
    )

    report = verify_part_v5_provenance(part, attributions=(attr,), require_cited_license=True)
    assert report.verified is True
    assert report.issues == ()
    assert "CC-BY-4.0" in report.licenses_present
    assert "Apache-2.0" in report.licenses_present

    decision = evaluate_part_export_policy(
        part,
        target=ExportTarget.CAD_STEP,
        attributions=(attr,),
        require_cited_license=True,
    )
    assert decision.allowed is True
    assert decision.v5_provenance_verified is True


@pytest.mark.parametrize(
    "bad_license",
    [
        "CC-BY-NC-4.0",
        "NOASSERTION",
        "NONE",
        "UNKNOWN",
        "Proprietary-1.0",
        "LicenseRef-CustomWithoutReason",
    ],
)
def test_v5_provenance_denies_disallowed_spdx_licenses_before_export(bad_license: str):
    part = _make_part("bracket", "Mounting Bracket")
    bad_attr = PartAssetAttribution(
        asset_id="mesh_source",
        badge=Badge.CITE,
        source=_src("External asset", locator="catalog #99"),
        license=bad_license,
    )
    decision = evaluate_part_export_policy(part, target=ExportTarget.KIT, attributions=(bad_attr,))
    assert decision.allowed is False
    assert decision.denial_code is ExportDenialCode.V5_PROVENANCE_FAILED
    assert decision.v5_provenance_verified is False
    assert any(issue.code == "invalid_spdx_license" for issue in decision.v5_issues)


def test_v5_provenance_denies_missing_cited_license_and_missing_asset_license():
    # Cited value with locator but no SPDX license -> fails when require_cited_license=True
    cited_no_lic = _src("Datasheet without license", locator="Section 3")
    part = _make_part("motor_mount", "Motor Mount", badge=Badge.CITE, source=cited_no_lic)
    d_strict = evaluate_part_export_policy(part, target=ExportTarget.SPEC_SHEET, require_cited_license=True)
    assert d_strict.allowed is False
    assert d_strict.denial_code is ExportDenialCode.V5_PROVENANCE_FAILED
    assert any(i.code == "missing_cited_license" for i in d_strict.v5_issues)

    # Asset attribution without any license -> always fails V5 verification
    unlicensed_attr = PartAssetAttribution(
        asset_id="imported_step",
        badge=Badge.DECLARED,
        source=_src("User CAD import", declared_by="maker", declared_at=DECLARED_AT),
        license=None,
    )
    d_asset = evaluate_part_export_policy(_make_part("plate_a", "Plate A"), attributions=(unlicensed_attr,))
    assert d_asset.allowed is False
    assert d_asset.denial_code is ExportDenialCode.V5_PROVENANCE_FAILED
    assert any(i.code == "missing_asset_license" for i in d_asset.v5_issues)

    # LicenseRef WITH mandatory Korean reason passes V5 verification
    lref_attr = PartAssetAttribution(
        asset_id="custom_open",
        badge=Badge.CITE,
        source=_src("Custom open spec LicenseRef 사유: 상업적 사용과 재배포 허용 확인", locator="README"),
        license="LicenseRef-OpenMech",
    )
    d_ok = evaluate_part_export_policy(_make_part("plate_b", "Plate B"), attributions=(lref_attr,))
    assert d_ok.allowed is True
    assert "LicenseRef-OpenMech" in d_ok.licenses_present


def test_v5_provenance_catches_unvalidated_duck_typed_part_without_records():
    bare = SimpleNamespace(
        id="unprovenanced",
        name="Bare Part",
        export_policy="exportable",
        parameters=(),
        snap_points=(),
        specs=(),
        curves=(),
        shape=None,
    )
    decision = evaluate_part_export_policy(bare, target=ExportTarget.BOM, require_provenance_records=True)
    assert decision.allowed is False
    assert decision.denial_code is ExportDenialCode.V5_PROVENANCE_FAILED
    assert any(i.code == "missing_provenance" for i in decision.v5_issues)


# ---------------------------------------------------------------------------
# 5. Catalog compliance & shipped part library verification
# ---------------------------------------------------------------------------


def test_shipped_part_library_passes_catalog_and_export_policy_checks():
    lib_dir = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "parts" / "library"
    part_files = sorted(lib_dir.glob("*.json"))
    assert len(part_files) >= 10

    parts = [PartDef.model_validate_json(f.read_text(encoding="utf-8")) for f in part_files]
    for part in parts:
        assert validate_catalog_part_policy(part) == (), part.id

    exported, result = filter_exportable_parts(parts, target=ExportTarget.ALL)
    assert len(exported) == len(parts)
    assert result.skipped == ()


def test_validate_catalog_part_policy_catches_combat_and_weapon_violations():
    bad_combat = SimpleNamespace(
        id="test_projectile",
        name="Test Projectile",
        export_policy="exportable",
        parameters=(),
        snap_points=(),
        specs=(),
        curves=(),
    )
    violations = validate_catalog_part_policy(bad_combat)
    assert any("game_only" in v for v in violations)

    good_combat = _make_part(
        "generic_launcher",
        "Generic Launcher",
        export_policy=ExportPolicy.GAME_ONLY,
        category=PartCategory.LAUNCHER,
    )
    assert validate_catalog_part_policy(good_combat) == ()


# ---------------------------------------------------------------------------
# 6. Exporter gate-routing compliance inspection (HW-02a DoD item 2)
# ---------------------------------------------------------------------------


def test_exporter_gate_inspection_verifies_shared_gate_routing():
    def bom_exporter(project: Project):
        return filter_project_exportable_parts(project, target=ExportTarget.BOM)

    def cad_exporter(part: PartDef):
        require_exportable_part(part, target=ExportTarget.CAD_STEP)
        return part.id

    def spec_sheet_exporter(parts: list[PartDef]):
        return filter_exportable_parts(parts, target=ExportTarget.SPEC_SHEET)

    def leaky_exporter(parts: list[PartDef]):
        return [p.id for p in parts]

    checks = verify_exporters_use_policy_gate(
        {
            "bom": bom_exporter,
            "cad": cad_exporter,
            "spec_sheet": spec_sheet_exporter,
            "leaky": leaky_exporter,
        }
    )
    by_name = {c.name: c for c in checks}
    assert by_name["bom"].uses_shared_gate is True
    assert by_name["cad"].uses_shared_gate is True
    assert by_name["spec_sheet"].uses_shared_gate is True
    assert by_name["leaky"].uses_shared_gate is False

    # Existing engine CAD exporter already routes through `_check_export_policy`
    cad_module = REPO / "packages" / "engine" / "src" / "kinetra_engine" / "export" / "cad.py"
    cad_check = inspect_exporter_uses_policy_gate(cad_module, name="engine.export.cad")
    assert cad_check.uses_shared_gate is True
    assert "_check_export_policy" in cad_check.matched_symbols


def test_invalid_override_policy_fails_closed():
    part = _make_part("plate_x", "Plate X")
    decision = evaluate_part_export_policy(part, policy_overrides={"plate_x": "invalid_policy"})
    assert decision.allowed is False
    assert decision.denial_code is ExportDenialCode.INVALID_POLICY_VALUE
    assert "invalid export_policy" in decision.reason
