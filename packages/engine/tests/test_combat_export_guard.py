"""CB-07b (#330): Unified physical combat export guard tests.

Verifies every DoD requirement of issue #330 (`[CB-07b] 내보내기 가드: 대결 부품 제외`):
1. Combat (`game_only`) parts — launcher, projectile, armor plate — are excluded from BOM, Kit BOM,
   CAD STEP/STL, assembly STEP/manifest/ZIP, 2D manufacturing drawings (JSON + SVG), hardware spec
   sheet (Markdown + JSON + ZIP), and unified kit ZIP, with explicit Korean disclosure
   (`"대결 부품은 내보내지 않습니다(안전선)"`).
2. Combat part dimensions, geometry, joint loads, and IDs do NOT leak into other spec-sheet sections
   (envelope, mass, wiring, cited provenance, hand-calculation report, or closed-loop verdict table).
3. Combat-equipped rover project (real starter/example rover platform + launcher + projectile +
   armor plate) emits **0** combat part IDs, **0** combat instance IDs, and **0** combat joint IDs
   across every physical export artifact.
4. Zero bypass paths exist on `CombatExportGuard` or `guard_export_bundle`; mislabeling a combat
   category part as `export_policy="exportable"` or using real-weapon names (§2.3) still blocks it.
5. `GuardMode.BLOCK` and single-part CAD exporters raise `CombatExportBlockedError` with Korean reason.
6. `audit_all_exporters_block_combat()` passes across every physical channel, and pure non-combat
   projects pass through intact without false exclusions.
"""

from __future__ import annotations

import inspect
import io
import json
import zipfile
from pathlib import Path
from types import SimpleNamespace

import pytest

from kinetra_core import (
    Assumption,
    AssumptionTable,
    Badge,
    Confidence,
    DesignSpec,
    Instance,
    InstanceParameterBinding,
    Joint,
    JointKind,
    Material,
    PartDef,
    PartSpecBinding,
    Pose,
    Project,
    Quantity,
    Quaternion,
    SnapRef,
    Source,
    Unit,
    World,
    WorldPosition,
)
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    COMBAT_SAFETY_LINE_REFUSAL_KO,
    ExportPolicy,
    PartCategory,
    PolicyPartDef,
    inspect_exporter_uses_policy_gate,
)
from kinetra_engine.export.bom import PriceQuote
from kinetra_engine.export.combat_guard import (
    COMBAT_DISCLOSURE_FILENAME,
    COMBAT_EXCLUSION_REASON_KO,
    COMBAT_SAFETY_REFUSAL_KO,
    CombatExclusionManifest,
    CombatExportBlockedError,
    CombatExportGuard,
    ExportChannel,
    GuardMode,
    GuardedExportBundle,
    audit_all_exporters_block_combat,
    classify_part_for_combat_guard,
    guard_export_bundle,
    scan_bytes_for_leaked_tokens,
    scan_text_for_leaked_tokens,
)
from kinetra_engine.kit.bom import CostQuote
from kinetra_engine.kit.spec_sheet import ClosedLoopVerdictRef, verify_spec_sheet_provenance
from kinetra_engine.statics.hand_calc import (
    DEFAULT_SAFETY_FACTOR,
    HAND_CALC_GRADE,
    HAND_CALC_GRADE_LABEL,
    HAND_CALC_LABEL,
    STATUS_LABEL_WITHIN_ALLOWABLE,
    ComponentKind,
    HandCalcLoadsUsed,
    HandCalcReport,
    HandCalcResult,
    HandCalcStatus,
    HandCalcValue,
    LoadSelectionKind,
    StrengthBasis,
    StressCheck,
    StressMode,
)
from kinetra_engine.statics.twr import InputBadges

REPO_ROOT = Path(__file__).resolve().parents[3]
EXAMPLES = REPO_ROOT / "schemas" / "examples"

SRC = {
    "ref": "CB-07b export guard test fixture: synthetic value",
    "locator": "test_combat_export_guard.py",
    "declared_by": "cb07b-test",
}
DEFAULT_SRC = {
    "ref": "CB-07b export guard test fixture: synthetic value",
    "locator": "test_combat_export_guard.py",
}


def _box_shape(sx: float, sy: float, sz: float) -> dict:
    return {
        "badge": "declared",
        "source": SRC,
        "components": [
            {
                "id": "body",
                "operation": "add",
                "primitive": {
                    "kind": "box",
                    "size_x": {"offset": sx, "terms": []},
                    "size_y": {"offset": sy, "terms": []},
                    "size_z": {"offset": sz, "terms": []},
                },
                "position": {
                    "x": {"offset": 0.0, "terms": []},
                    "y": {"offset": 0.0, "terms": []},
                    "z": {"offset": 0.0, "terms": []},
                },
            }
        ],
    }


def _snap(snap_id: str, x: float, y: float, z: float) -> dict:
    return {
        "id": snap_id,
        "kind": "mount",
        "accepts": ["mount"],
        "position": {
            "x": {"offset": x, "terms": []},
            "y": {"offset": y, "terms": []},
            "z": {"offset": z, "terms": []},
        },
        "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        "badge": "declared",
        "source": SRC,
    }


def _pose(x: float, y: float, z: float) -> Pose:
    return Pose(
        position=WorldPosition(x=x, y=y, z=z),
        orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
        badge=Badge.DECLARED,
        source=Source(**SRC),
    )


def _make_combat_rover_project() -> tuple[Project, dict[str, PartDef]]:
    """Build a rover project based on `Project.four-wheel-car.json` with mounted launcher, projectile, and armor."""
    base = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    base_mat_id = base.design.materials[0].id
    chassis_inst = base.design.instances[0]
    chassis_part = next(p for p in base.design.parts if p.id == chassis_inst.part)

    # Add two extra mounting snaps to the chassis so launcher and armor plate are physically jointed.
    extra_snaps = (
        *chassis_part.snap_points,
        *PartDef.model_validate(
            {
                "id": "tmp",
                "name": "tmp",
                "snap_points": [
                    _snap("cb_launcher_mount", 0.0, 0.0, 0.12),
                    _snap("cb_armor_mount", 0.25, 0.0, 0.05),
                ],
            }
        ).snap_points,
    )
    updated_chassis = chassis_part.model_copy(update={"snap_points": extra_snaps})
    updated_base_parts = tuple(updated_chassis if p.id == chassis_part.id else p for p in base.design.parts)

    # Distinct large dimensions on combat parts so envelope/mass/drawing leakage is also directly detectable.
    launcher = PolicyPartDef.model_validate(
        {
            "id": "rover-kinetic-launcher-v1",
            "name": "Rover Kinetic Launcher",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.LAUNCHER,
            "parameters": [
                {
                    "name": "declared_launch_energy",
                    "unit": "J",
                    "default": {"value": 120.0, "unit": "J", "badge": "declared", "source": SRC},
                    "min": {"value": 10.0, "unit": "J", "badge": "default", "source": DEFAULT_SRC},
                    "max": {"value": 500.0, "unit": "J", "badge": "default", "source": DEFAULT_SRC},
                }
            ],
            "specs": [
                {
                    "name": "barrel_span_ref",
                    "value": 0.95,
                    "unit": "m",
                    "badge": "cite",
                    "source": {"ref": "CB-07b cited combat spec (must not leak)", "locator": "Sec 9"},
                }
            ],
            "snap_points": [_snap("launcher_base", 0.0, 0.0, -0.05)],
            "shape": _box_shape(1.40, 0.12, 0.12),
        }
    )

    projectile = PolicyPartDef.model_validate(
        {
            "id": "rover-kinetic-projectile-v1",
            "name": "Rover Kinetic Projectile",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.PROJECTILE,
            "shape": _box_shape(0.08, 0.08, 0.08),
        }
    )

    armor = PolicyPartDef.model_validate(
        {
            "id": "rover-front-armor-plate-v1",
            "name": "Rover Front Armor Plate",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.ARMOR_PLATE,
            "snap_points": [_snap("armor_back", -0.015, 0.0, 0.0)],
            "shape": _box_shape(0.03, 0.55, 0.25),
        }
    )

    design = DesignSpec(
        materials=base.design.materials,
        parts=(*updated_base_parts, launcher, projectile, armor),
        instances=(
            *base.design.instances,
            Instance(
                id="inst-rover-launcher",
                part=launcher.id,
                material=base_mat_id,
                pose=_pose(0.0, 0.0, 0.85),
            ),
            Instance(
                id="inst-rover-projectile",
                part=projectile.id,
                material=base_mat_id,
                pose=_pose(0.90, 0.0, 0.85),
            ),
            Instance(
                id="inst-rover-armor",
                part=armor.id,
                material=base_mat_id,
                pose=_pose(0.55, 0.0, 0.30),
            ),
        ),
        joints=(
            *base.design.joints,
            Joint(
                id="joint-chassis-launcher",
                kind=JointKind.FIXED,
                a=SnapRef(instance=chassis_inst.id, snap_point="cb_launcher_mount"),
                b=SnapRef(instance="inst-rover-launcher", snap_point="launcher_base"),
            ),
            Joint(
                id="joint-chassis-armor",
                kind=JointKind.FIXED,
                a=SnapRef(instance=chassis_inst.id, snap_point="cb_armor_mount"),
                b=SnapRef(instance="inst-rover-armor", snap_point="armor_back"),
            ),
        ),
        actuators=base.design.actuators,
        schedule=base.design.schedule,
    )

    # Also attach assumptions bound to the combat launcher so we verify assumption stripping.
    assumptions = AssumptionTable(
        assumptions=(
            *base.assumptions.assumptions,
            Assumption(
                key="launcher_energy_assumption",
                label="Launcher Energy Assumption",
                value=Quantity(value=120.0, unit=Unit.J, badge=Badge.DECLARED, source=Source(**SRC)),
                confidence=Confidence.LOW,
                editable=True,
                binding=InstanceParameterBinding(
                    kind="instance_parameter",
                    instance="inst-rover-launcher",
                    parameter="declared_launch_energy",
                ),
            ),
            Assumption(
                key="launcher_spec_assumption",
                label="Launcher Spec Assumption",
                value=Quantity(value=0.95, unit=Unit.M, badge=Badge.DECLARED, source=Source(**SRC)),
                confidence=Confidence.LOW,
                editable=True,
                binding=PartSpecBinding(
                    kind="part_spec",
                    part=launcher.id,
                    spec="barrel_span_ref",
                ),
            ),
        )
    )

    project = Project(design=design, world=base.world, assumptions=assumptions)
    return project, {"launcher": launcher, "projectile": projectile, "armor": armor}


def _make_hand_calc_result(joint_id: str, label: str, material_id: str) -> HandCalcResult:
    stress_val = HandCalcValue(
        value=2.0e7,
        unit=Unit.PA,
        badge=Badge.DECLARED,
        inputs=(InputBadges("load", (Badge.DECLARED,)),),
    )
    allow_val = HandCalcValue(
        value=1.38e8,
        unit=Unit.PA,
        badge=Badge.DEFAULT,
        inputs=(InputBadges("yield", (Badge.DEFAULT,)),),
    )
    check = StressCheck(
        mode=StressMode.TENSION,
        formula="sigma = F / A",
        citation="Beer et al. Sec 1.2A",
        stress=stress_val,
        allowable_stress=allow_val,
        utilization=0.145,
        margin_pa=1.18e8,
        safety_factor_achieved=13.8,
        margin_of_safety=5.9,
        status=HandCalcStatus.WITHIN_ALLOWABLE,
        status_label=STATUS_LABEL_WITHIN_ALLOWABLE,
    )
    return HandCalcResult(
        joint_id=joint_id,
        component_kind=ComponentKind.BRACKET,
        component_label=label,
        material_id=material_id,
        material_name="Aluminum 6061-T6",
        strength_pa=2.76e8,
        strength_badge=Badge.DECLARED,
        strength_basis=StrengthBasis.TYPICAL,
        strength_is_fracture=False,
        safety_factor=DEFAULT_SAFETY_FACTOR,
        loads_used=HandCalcLoadsUsed(
            selection=LoadSelectionKind.PEAK,
            axial_force_n=200.0,
            shear_force_n=50.0,
            bending_moment_nm=5.0,
            torsion_moment_nm=0.0,
            load_badge=Badge.SIM,
        ),
        checks=(check,),
        governing_mode=StressMode.TENSION,
        max_utilization=0.145,
        status=HandCalcStatus.WITHIN_ALLOWABLE,
        status_label=STATUS_LABEL_WITHIN_ALLOWABLE,
        grade=HAND_CALC_GRADE,
        grade_label=HAND_CALC_GRADE_LABEL,
        hand_calc_label=HAND_CALC_LABEL,
        rigid_contact_impact_detected=False,
        labels=(HAND_CALC_LABEL,),
    )


def _make_hand_calc_report_with_combat_joints(project: Project) -> HandCalcReport:
    safe_joint_id = project.design.joints[0].id
    mat_id = project.design.materials[0].id
    safe_row = _make_hand_calc_result(safe_joint_id, "Platform Wheel Mount", mat_id)
    launcher_row = _make_hand_calc_result("joint-chassis-launcher", "Launcher Mount Bracket", mat_id)
    armor_row = _make_hand_calc_result("joint-chassis-armor", "Armor Plate Support", mat_id)
    return HandCalcReport(
        planet=project.world.planet,
        definition_hash="sha256:cb07b-test-handcalc",
        load_case_source="test_combat_export_guard",
        seed=42,
        n_samples=10,
        results=(safe_row, launcher_row, armor_row),
        n_within_allowable=3,
        n_exceeds_allowable=0,
        status=HandCalcStatus.WITHIN_ALLOWABLE,
        status_label=STATUS_LABEL_WITHIN_ALLOWABLE,
        labels=(HAND_CALC_LABEL,),
    )


def _make_closed_loop_summary() -> ClosedLoopVerdictRef:
    return ClosedLoopVerdictRef(
        before_mass_kg=12.5,
        after_mass_kg=14.2,
        added_unmodeled_mass_kg=1.7,
        before_verdict_label="PASS (rover-kinetic-launcher-v1 mounted)",
        after_verdict_label="MARGINAL",
        before_p_success=0.92,
        after_p_success=0.81,
        seed=7,
        n_samples=20,
        badge=Badge.SIM,
        source_ref="CB-07b closed-loop test fixture",
    )


# ---------------------------------------------------------------------------
# 1. Core DoD: Rover with launcher/projectile/armor has 0 combat IDs in all exports
# ---------------------------------------------------------------------------


def test_export_guard_rover_with_launcher_has_zero_combat_ids_across_all_outputs():
    """CB-07b DoD 1–3: 발사기가 달린 로버 프로젝트의 내보내기 결과에 대결 부품 ID가 0건이다."""
    project, combat_parts = _make_combat_rover_project()
    hand_calc = _make_hand_calc_report_with_combat_joints(project)
    closed_loop = _make_closed_loop_summary()

    # Even if caller passes price/cost quotes targeting the launcher, they must be stripped too.
    launcher_price_quote = PriceQuote(
        part_id=combat_parts["launcher"].id,
        unit_price=150.0,
        currency="USD",
        badge=Badge.CITE,
        source=Source(ref="Should never enter BOM", locator="Table 1"),
    )
    launcher_cost_quote = CostQuote(
        target_kind="part",
        target_id=combat_parts["launcher"].id,
        unit_cost=150.0,
        currency="USD",
        badge=Badge.CITE,
        source=Source(ref="Should never enter Kit BOM", locator="Table 1"),
    )

    bundle = guard_export_bundle(
        project,
        mode=GuardMode.STRIP,
        include_bom=True,
        include_cad=True,
        include_stl=True,
        include_drawings=True,
        include_spec_sheet=True,
        price_quotes=(launcher_price_quote,),
        cost_quotes=(launcher_cost_quote,),
        hand_calc_report=hand_calc,
        closed_loop_summary=closed_loop,
    )

    assert isinstance(bundle, GuardedExportBundle)
    assert bundle.has_excluded_combat_parts is True
    assert bundle.disclosure_ko == COMBAT_EXCLUSION_REASON_KO == COMBAT_EXPORT_DENIED_REASON_KO
    assert bundle.refusal_ko == COMBAT_SAFETY_REFUSAL_KO == COMBAT_SAFETY_LINE_REFUSAL_KO

    manifest = bundle.manifest
    assert set(manifest.excluded_part_ids) == {
        "rover-kinetic-launcher-v1",
        "rover-kinetic-projectile-v1",
        "rover-front-armor-plate-v1",
    }
    assert set(manifest.excluded_instance_ids) == {
        "inst-rover-launcher",
        "inst-rover-projectile",
        "inst-rover-armor",
    }
    assert set(manifest.removed_joint_ids) == {"joint-chassis-launcher", "joint-chassis-armor"}
    assert set(manifest.removed_assumption_keys) == {"launcher_energy_assumption", "launcher_spec_assumption"}
    assert set(manifest.removed_hand_calc_joint_ids) == {"joint-chassis-launcher", "joint-chassis-armor"}
    assert manifest.closed_loop_redacted is True

    forbidden_tokens = (
        *manifest.excluded_part_ids,
        *manifest.excluded_instance_ids,
        *manifest.removed_joint_ids,
        "barrel_span_ref",
        "declared_launch_energy",
    )

    # BOM JSON & CSV
    assert bundle.bom_json is not None and bundle.bom_csv is not None
    assert scan_text_for_leaked_tokens(bundle.bom_json, forbidden_tokens) == ()
    assert scan_text_for_leaked_tokens(bundle.bom_csv, forbidden_tokens) == ()
    assert COMBAT_EXCLUSION_REASON_KO in bundle.bom_json
    assert COMBAT_EXCLUSION_REASON_KO in bundle.bom_csv
    assert bundle.bom_report is not None
    assert not (set(ln.part_id for ln in bundle.bom_report.lines) & set(manifest.excluded_part_ids))

    # Kit BOM JSON & CSV
    assert bundle.kit_bom is not None and bundle.kit_bom_json is not None and bundle.kit_bom_csv is not None
    assert scan_text_for_leaked_tokens(bundle.kit_bom_json, forbidden_tokens) == ()
    assert scan_text_for_leaked_tokens(bundle.kit_bom_csv, forbidden_tokens) == ()

    # CAD STEP / STL & Assembly Manifest
    assert bundle.assembly_bundle is not None and bundle.assembly_manifest_json is not None
    assert scan_text_for_leaked_tokens(bundle.assembly_manifest_json, forbidden_tokens) == ()
    assert scan_text_for_leaked_tokens(bundle.assembly_bundle.assembly_step.text, forbidden_tokens) == ()
    for arc, raw in bundle.assembly_bundle.part_step_files.items():
        assert scan_text_for_leaked_tokens(arc, forbidden_tokens) == ()
        assert scan_bytes_for_leaked_tokens(raw, forbidden_tokens) == ()
    for arc, raw in bundle.assembly_bundle.part_stl_files.items():
        assert scan_text_for_leaked_tokens(arc, forbidden_tokens) == ()
        assert scan_bytes_for_leaked_tokens(raw, forbidden_tokens) == ()

    # 2D Drawings JSON & SVG
    assert bundle.drawings is not None and bundle.drawings_json is not None
    assert scan_text_for_leaked_tokens(bundle.drawings_json, forbidden_tokens) == ()
    assert len(bundle.drawing_svgs) > 0
    for svg_name, svg_body in bundle.drawing_svgs.items():
        assert scan_text_for_leaked_tokens(svg_name, forbidden_tokens) == ()
        assert scan_text_for_leaked_tokens(svg_body, forbidden_tokens) == ()

    # Hardware Spec Sheet Markdown, JSON, ZIP + V5 provenance self-audit
    assert bundle.spec_sheet is not None
    assert bundle.spec_sheet_json is not None
    assert bundle.spec_sheet_markdown is not None
    assert bundle.spec_sheet_zip_bytes is not None
    assert COMBAT_EXCLUSION_REASON_KO in bundle.spec_sheet.disclaimer_labels
    assert COMBAT_EXCLUSION_REASON_KO in bundle.spec_sheet_markdown
    assert COMBAT_SAFETY_REFUSAL_KO in bundle.spec_sheet_markdown
    assert scan_text_for_leaked_tokens(bundle.spec_sheet_markdown, forbidden_tokens) == ()
    assert scan_text_for_leaked_tokens(bundle.spec_sheet_json, forbidden_tokens) == ()
    assert verify_spec_sheet_provenance(bundle.spec_sheet) == ()

    # DoD 2: Hand-calc and closed-loop tables must NOT contain combat rows/references
    assert bundle.hand_calc_report is not None
    assert len(bundle.hand_calc_report.results) == 1
    assert bundle.hand_calc_report.results[0].joint_id == project.design.joints[0].id
    assert bundle.spec_sheet.hand_calc_result_count == 1
    assert bundle.spec_sheet.mass.closed_loop is None

    # DoD 2: Envelope dimensions and mass match the base non-combat rover (launcher's 1.40m length & z=0.85m excluded)
    base_project = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))
    base_bundle = guard_export_bundle(base_project, include_cad=False, include_drawings=False)
    assert base_bundle.spec_sheet is not None
    assert bundle.spec_sheet.envelope.length_x_mm == pytest.approx(base_bundle.spec_sheet.envelope.length_x_mm, rel=1e-6)
    assert bundle.spec_sheet.envelope.height_z_mm == pytest.approx(base_bundle.spec_sheet.envelope.height_z_mm, rel=1e-6)
    assert bundle.spec_sheet.mass.dry_mass_total_kg == pytest.approx(
        base_bundle.spec_sheet.mass.dry_mass_total_kg, rel=1e-6
    )

    # Kit ZIP & Spec Sheet ZIP: scan EVERY member name and payload
    for zip_raw in (bundle.kit_zip_bytes, bundle.spec_sheet_zip_bytes):
        with zipfile.ZipFile(io.BytesIO(zip_raw), mode="r") as zf:
            names = zf.namelist()
            assert COMBAT_DISCLOSURE_FILENAME in names
            notice_payload = json.loads(zf.read(COMBAT_DISCLOSURE_FILENAME).decode("utf-8"))
            assert notice_payload["reason_ko"] == COMBAT_EXCLUSION_REASON_KO
            assert notice_payload["excluded_part_count"] == 3
            assert notice_payload["excluded_instance_count"] == 3
            for member in names:
                assert scan_text_for_leaked_tokens(member, forbidden_tokens) == (), f"leaked in member name {member}"
                assert scan_bytes_for_leaked_tokens(zf.read(member), forbidden_tokens) == (), f"leaked in {member}"


# ---------------------------------------------------------------------------
# 2. Strict blocking mode & single-part CAD export blocking
# ---------------------------------------------------------------------------


def test_export_guard_block_mode_and_single_part_cad_raise_combat_blocked_error():
    project, combat_parts = _make_combat_rover_project()
    guard = CombatExportGuard(mode=GuardMode.STRIP)

    # Single-part STEP, STL, and CAD bundle MUST raise CombatExportBlockedError for every combat part
    for name, part in combat_parts.items():
        with pytest.raises(CombatExportBlockedError) as exc_step:
            guard.export_part_step(part)
        assert exc_step.value.reason_ko == COMBAT_EXCLUSION_REASON_KO
        assert part.id in exc_step.value.blocked_part_ids
        assert exc_step.value.channel == ExportChannel.CAD_STEP.value

        with pytest.raises(CombatExportBlockedError) as exc_stl:
            guard.export_part_stl(part)
        assert exc_stl.value.reason_ko == COMBAT_EXCLUSION_REASON_KO
        assert part.id in exc_stl.value.blocked_part_ids
        assert exc_stl.value.channel == ExportChannel.CAD_STL.value

        with pytest.raises(CombatExportBlockedError) as exc_cad:
            guard.export_part_cad(part)
        assert exc_cad.value.reason_ko == COMBAT_EXCLUSION_REASON_KO

    # GuardMode.BLOCK rejects the whole project immediately
    with pytest.raises(CombatExportBlockedError) as exc_bundle:
        guard_export_bundle(project, mode=GuardMode.BLOCK)
    assert exc_bundle.value.reason_ko == COMBAT_EXCLUSION_REASON_KO
    assert set(exc_bundle.value.blocked_part_ids) == {p.id for p in combat_parts.values()}
    assert isinstance(exc_bundle.value.manifest, CombatExclusionManifest)


def test_export_guard_blocks_all_combat_only_project_even_in_strip_mode():
    """A project containing ONLY combat parts has zero exportable platform left -> raises CombatExportBlockedError."""
    mat = Material.model_validate(
        {
            "id": "al-only",
            "name": "Aluminum",
            "density": {"value": 2700.0, "unit": "kg/m^3", "badge": "declared", "source": SRC},
            "yield_strength": {"value": 2.76e8, "unit": "Pa", "badge": "declared", "source": SRC},
            "elastic_modulus": {"value": 6.89e10, "unit": "Pa", "badge": "declared", "source": SRC},
            "friction": {"value": 0.4, "unit": "1", "badge": "default", "source": DEFAULT_SRC},
        }
    )
    launcher = PolicyPartDef.model_validate(
        {
            "id": "standalone-launcher",
            "name": "Standalone Launcher",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.LAUNCHER,
            "shape": _box_shape(0.3, 0.08, 0.08),
        }
    )
    only_combat = Project(
        design=DesignSpec(
            materials=(mat,),
            parts=(launcher,),
            instances=(Instance(id="inst-only-launcher", part=launcher.id, material=mat.id, pose=_pose(0, 0, 0)),),
        ),
        world=World(planet="earth"),
    )

    with pytest.raises(CombatExportBlockedError) as exc_info:
        guard_export_bundle(only_combat, mode=GuardMode.STRIP)
    assert exc_info.value.reason_ko == COMBAT_EXCLUSION_REASON_KO
    assert exc_info.value.blocked_part_ids == ("standalone-launcher",)


# ---------------------------------------------------------------------------
# 3. Defense-in-depth: mislabeled combat parts, real-weapon names, zero bypass
# ---------------------------------------------------------------------------


def test_export_guard_catches_mislabeled_combat_parts_and_real_weapon_replicas():
    """Even if a combat part is mislabeled `export_policy="exportable"` or disguised via spec/name, it is blocked."""
    # Case A: duck-typed / mislabeled combat part with export_policy="exportable" and declared_launch_energy
    disguised_launcher = PartDef.model_validate(
        {
            "id": "custom-tube-unit",
            "name": "Custom Tube Unit",
            "parameters": [
                {
                    "name": "declared_launch_energy",
                    "unit": "J",
                    "default": {"value": 80.0, "unit": "J", "badge": "declared", "source": SRC},
                    "min": {"value": 1.0, "unit": "J", "badge": "default", "source": DEFAULT_SRC},
                    "max": {"value": 300.0, "unit": "J", "badge": "default", "source": DEFAULT_SRC},
                }
            ],
            "shape": _box_shape(0.25, 0.06, 0.06),
        }
    )
    is_combat, _, cat = classify_part_for_combat_guard(disguised_launcher)
    assert is_combat is True
    assert cat is PartCategory.LAUNCHER

    # Case B: mislabeled armor plate carrying export_policy="exportable" on a plain object
    mislabeled_armor = SimpleNamespace(
        id="front-armor-plate",
        name="Front Armor Plate",
        export_policy="exportable",
        role=None,
        parameters=(),
        specs=(),
        snap_points=(),
        curves=(),
        shape=None,
    )
    is_combat_armor, elig_armor, cat_armor = classify_part_for_combat_guard(mislabeled_armor)
    assert is_combat_armor is True
    # Guard defense-in-depth blocks even hyphenated armor-plate when export_policy is mislabeled
    assert cat_armor is PartCategory.ARMOR_PLATE

    # Case C: real-weapon system replica (§2.3)
    replica = PartDef.model_validate(
        {
            "id": "m1-abrams-hull",
            "name": "M1 Abrams Hull",
            "shape": _box_shape(0.4, 0.2, 0.1),
        }
    )
    guard = CombatExportGuard()
    with pytest.raises(CombatExportBlockedError):
        guard.export_part_step(replica)


def test_export_guard_has_zero_bypass_parameters_and_uses_shared_policy_gate():
    """Confirm zero bypass/override parameters exist on public guard APIs and shared policy gate is invoked."""
    public_callables = [
        guard_export_bundle,
        CombatExportGuard.__init__,
        CombatExportGuard.strip_project,
        CombatExportGuard.require_exportable_part,
        CombatExportGuard.export_part_step,
        CombatExportGuard.export_part_stl,
        CombatExportGuard.export_part_cad,
        CombatExportGuard.export_bom,
        CombatExportGuard.export_kit_bom,
        CombatExportGuard.export_assembly_step,
        CombatExportGuard.export_assembly_bundle,
        CombatExportGuard.export_drawings,
        CombatExportGuard.export_spec_sheet,
        CombatExportGuard.export_bundle,
    ]
    forbidden_substrings = ("bypass", "override", "force", "allow_combat", "include_combat", "check_policy", "disable")
    for fn in public_callables:
        sig = inspect.signature(fn)
        for pname in sig.parameters:
            low = pname.lower()
            if pname == "joint_bolt_overrides":
                continue
            for bad in forbidden_substrings:
                assert bad not in low, f"forbidden bypass-like parameter {pname!r} found on {fn.__qualname__}"

    # Verify static policy-gate coverage on combat_guard.py
    guard_path = REPO_ROOT / "packages" / "engine" / "src" / "kinetra_engine" / "export" / "combat_guard.py"
    gate_check = inspect_exporter_uses_policy_gate(guard_path, name="combat_guard.py")
    assert gate_check.uses_shared_gate is True


# ---------------------------------------------------------------------------
# 4. Cross-exporter audit (`audit_all_exporters_block_combat`) & clean passthrough
# ---------------------------------------------------------------------------


def test_export_guard_audit_all_exporters_block_combat_passes():
    report = audit_all_exporters_block_combat()
    assert report.all_passed is True, [c for c in report.checks if not c.passed]
    assert report.zero_bypass_verified is True
    assert report.reason_ko == COMBAT_EXCLUSION_REASON_KO
    assert set(report.tested_combat_part_ids) == {
        "audit-kinetic-launcher",
        "audit-kinetic-projectile",
        "audit-front-armor-plate",
    }
    checked_channels = {c.channel for c in report.checks}
    expected_channels = {
        "zero_bypass_api",
        "cad_part_step",
        "cad_part_stl",
        "block_mode",
        "bom_json",
        "bom_csv",
        "kit_bom_json",
        "kit_bom_csv",
        "assembly_manifest",
        "assembly_step",
        "assembly_zip",
        "drawings_json",
        "drawing_svgs",
        "spec_sheet_markdown",
        "spec_sheet_json",
        "spec_sheet_zip",
        "kit_zip",
    }
    assert expected_channels.issubset(checked_channels)
    for check in report.checks:
        assert check.passed is True, f"{check.channel}: {check.detail}"
        assert check.leaked_tokens == ()


def test_export_guard_non_combat_project_passes_through_cleanly_and_deterministically():
    """A pure non-combat project passes through with zero exclusions and byte-identical kit ZIP."""
    project = Project.model_validate_json((EXAMPLES / "Project.four-wheel-car.json").read_text(encoding="utf-8"))

    bundle_a = guard_export_bundle(project, mode=GuardMode.BLOCK, include_stl=False)
    bundle_b = guard_export_bundle(project, mode=GuardMode.STRIP, include_stl=False)

    assert bundle_a.has_excluded_combat_parts is False
    assert bundle_a.manifest.excluded_count == 0
    assert bundle_a.manifest.source_project_hash == bundle_a.manifest.safe_project_hash
    assert bundle_a.kit_zip_bytes == bundle_b.kit_zip_bytes
    assert bundle_a.spec_sheet_markdown is not None
    assert COMBAT_EXCLUSION_REASON_KO not in bundle_a.spec_sheet_markdown
    with zipfile.ZipFile(io.BytesIO(bundle_a.kit_zip_bytes), mode="r") as zf:
        assert COMBAT_DISCLOSURE_FILENAME not in zf.namelist()
