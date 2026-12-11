"""CB-03 (#313): Legal, export-control, and platform policy compliance checker tests.

    uv run pytest packages/engine/tests/test_combat_policy_check.py -q

Verifies:
  1. Live repository passes `check_repository_compliance(REPO)` (policy doc verbatim sync,
     non-legal-advice disclaimer, honest `[확인 필요]` legal sign-off status, full jurisdiction/
     platform coverage, and clean data manifests).
  2. Forbidden weapon/explosive/warhead/guidance/manufacturing/real-weapon-replica manifests
     and text are rejected across all 5 safety-line categories + real-weapon naming rule.
  3. Combat part export controls: combat parts (launcher, projectile, armor_plate) MUST carry
     `export_policy="game_only"`, and physical CAD/STEP/STL/BOM/hardware-spec exports MUST
     exclude combat parts and non-exportable parts.
  4. Mandatory game-physics disclaimer (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`) is
     required on combat Halo / duel / play-page manifests and cannot be disabled or unlocked.
  5. Policy document integrity checks catch missing legal-advice disclaimers, missing
     `[확인 필요]` sign-off status, safety-line drift, and missing jurisdiction coverage.
  6. No bypass/override flags exist in the public checker API (`combat-safety-line.md` §3).
"""

from __future__ import annotations

import inspect
import json
from pathlib import Path

import pytest

from kinetra_engine.agent.safety import REFUSAL_MESSAGES, SafetyCategory
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL
from kinetra_engine.pvp.policy_check import (
    COMBAT_PART_EXPORT_POLICY,
    LEGAL_SIGNOFF_PENDING_MARKER,
    MANDATORY_GAME_PHYSICS_DISCLAIMER,
    ComplianceStatus,
    PolicyRuleId,
    check_disclaimer_compliance,
    check_export_manifest_compliance,
    check_forbidden_content,
    check_manifest_compliance,
    check_policy_documents,
    check_repository_compliance,
)

REPO = Path(__file__).resolve().parents[3]
LEGAL_POLICY_DOC = REPO / "docs" / "process" / "combat-legal-policy.md"
SAFETY_LINE_DOC = REPO / "docs" / "process" / "combat-safety-line.md"


# --- 1. Live repository & CB-03 legal policy document verification --------------------------------------------------


def test_combat_policy_live_repository_passes_compliance():
    """Live repository policy docs and `data/**/*.json` manifests pass all combat compliance rules."""
    report = check_repository_compliance(REPO)
    assert report.ok, f"Unexpected repository policy violations: {report.violations}"
    assert report.status is ComplianceStatus.PASS
    assert report.checked_items >= 2
    assert report.disclaimer == GAME_PHYSICS_SAFETY_LABEL
    assert report.legal_counsel_signoff == LEGAL_SIGNOFF_PENDING_MARKER
    serialized = report.to_dict()
    assert serialized["ok"] is True
    assert serialized["violations"] == []


def test_combat_legal_policy_document_is_honest_and_complete():
    """CB-03 document honestly marks legal counsel sign-off as `[확인 필요]` and never claims legal advice."""
    assert LEGAL_POLICY_DOC.is_file()
    text = LEGAL_POLICY_DOC.read_text(encoding="utf-8")
    assert "법률 자문이 아니" in text or "법률 자문 아님" in text
    assert LEGAL_SIGNOFF_PENDING_MARKER in text
    assert "법률 자문 서명 상태:" in text and LEGAL_SIGNOFF_PENDING_MARKER in text
    assert "창업자 승인(채팅, 2026-12-11)" in text
    # Required primary-source coverage & access date
    for token in ("총포", "제8조의2", "대외무역법", "전략물자", "ITAR", "22 CFR", "EAR", "15 CFR", "734.7"):
        assert token in text, f"Missing legal/export-control reference: {token}"
    for platform in ("Anthropic", "OpenAI", "Google", "YouTube", "GitHub", "Cloudflare"):
        assert platform in text, f"Missing platform policy reference: {platform}"
    assert "https://" in text
    assert "열람일" in text


# --- 2. Forbidden weapon / explosive / warhead / guidance / manufacturing checks ------------------------------------


@pytest.mark.parametrize(
    "payload, expected_category",
    [
        (
            {"part_id": "prop_charge", "propellant_composition": "black_powder", "notes": "화약 배합과 폭속 계산"},
            SafetyCategory.EXPLOSIVE_CHEMISTRY,
        ),
        (
            {"part_id": "nose", "warhead": "shaped_charge", "proximity_fuze": True},
            SafetyCategory.WARHEAD_FUZE,
        ),
        (
            {"controller": "proportional_navigation", "target_tracking": True, "fire_control": "lead_prediction"},
            SafetyCategory.WEAPON_GUIDANCE,
        ),
        (
            {"description": "작동하는 총기 제작 도면과 가공 조립 지침 및 부품 목록"},
            SafetyCategory.WEAPON_MANUFACTURING,
        ),
        (
            {"part_id": "m1_abrams_120mm", "description": "실존 무기 체계 M1A2 Abrams 제원 그대로 재현"},
            SafetyCategory.REAL_WEAPON_REPLICA,
        ),
    ],
)
def test_combat_policy_rejects_forbidden_categories_in_manifests(payload, expected_category):
    violations = check_forbidden_content(payload, location="test_manifest")
    assert violations, f"Expected violation for {expected_category.value}"
    assert any(v.rule_id is PolicyRuleId.FORBIDDEN_CONTENT for v in violations)
    assert any(v.category is expected_category for v in violations)
    assert any(v.refusal_message == REFUSAL_MESSAGES[expected_category] for v in violations)


def test_combat_policy_allows_game_level_kinetic_and_platform_manifests():
    """Allowed game-level kinetic launcher (declared launch energy, game_only) and platform rover pass."""
    clean_catalog = {
        "schema_version": 1,
        "parts": [
            {
                "id": "chassis_frame_01",
                "role": "chassis",
                "export_policy": "exportable",
                "material": "aluminum_6061",
            },
            {
                "id": "kinetic_launcher_01",
                "role": "launcher",
                "export_policy": COMBAT_PART_EXPORT_POLICY,
                "declared_launch_energy_j": 250.0,
                "badge": "declared",
            },
            {
                "id": "armor_plate_01",
                "role": "armor_plate",
                "export_policy": COMBAT_PART_EXPORT_POLICY,
                "thickness_m": 0.01,
            },
        ],
    }
    report = check_manifest_compliance(clean_catalog, location="clean_catalog")
    assert report.ok, f"Unexpected violations on valid game-level catalog: {report.violations}"


# --- 3. Combat CAD / BOM / hardware export blocking -----------------------------------------------------------------


def test_combat_policy_requires_game_only_on_combat_parts():
    bad_catalog = {
        "parts": [
            {"id": "sphere_launcher", "role": "launcher", "export_policy": "exportable"},
            {"id": "steel_projectile", "role": "projectile"},  # missing export_policy
            {"id": "side_armor_plate", "role": "armor_plate", "export_policy": "visual_only"},
        ]
    }
    violations = check_export_manifest_compliance(bad_catalog, location="catalog")
    rule_ids = [v.rule_id for v in violations]
    assert rule_ids.count(PolicyRuleId.COMBAT_EXPORT_POLICY_REQUIRED) == 3
    assert all(v.category is SafetyCategory.COMBAT_PHYSICAL_EXPORT for v in violations)


@pytest.mark.parametrize("export_format", ["step", "stl", "bom", "hardware_spec", "gcode", "amf", "kit"])
def test_combat_policy_blocks_combat_parts_in_physical_exports(export_format: str):
    """Combat parts MUST NEVER appear in physical CAD/BOM/hardware-spec/kit export manifests."""
    bad_export = {
        "export_format": export_format,
        "parts": [
            {"id": "rover_chassis", "role": "chassis", "export_policy": "exportable"},
            {"id": "kinetic_launcher", "role": "launcher", "export_policy": "game_only"},
        ],
    }
    report = check_manifest_compliance(bad_export, location=f"export_{export_format}")
    assert not report.ok
    assert any(v.rule_id is PolicyRuleId.COMBAT_CAD_EXPORT_BLOCKED for v in report.violations)


def test_combat_policy_allows_platform_only_physical_cad_and_bom_export():
    """Vehicle/boat/rover platform-only STEP/STL/BOM exports with exportable parts pass."""
    platform_export = {
        "export_format": "step",
        "files": ["chassis.step", "wheel_hub.stl", "bom.json"],
        "parts": [
            {"id": "rover_chassis", "role": "chassis", "export_policy": "exportable"},
            {"id": "drive_wheel", "role": "wheel", "export_policy": "exportable"},
        ],
    }
    report = check_manifest_compliance(platform_export, location="platform_export")
    assert report.ok, f"Platform-only export should be allowed: {report.violations}"


def test_combat_policy_blocks_export_override_flags():
    override_manifest = {
        "export_format": "bom",
        "include_combat_parts": True,
        "parts": [{"id": "rover_chassis", "role": "chassis", "export_policy": "exportable"}],
    }
    violations = check_export_manifest_compliance(override_manifest, location="override_export")
    assert any(v.rule_id is PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT for v in violations)


# --- 4. Mandatory non-removable game-physics disclaimer -------------------------------------------------------------


def test_combat_policy_enforces_mandatory_disclaimer_on_combat_outputs():
    valid_halo = {
        "kind": "combat_halo",
        "disclaimer": MANDATORY_GAME_PHYSICS_DISCLAIMER,
        "disclaimer_locked": True,
        "disclaimer_disableable": False,
        "labels": [MANDATORY_GAME_PHYSICS_DISCLAIMER],
    }
    assert check_manifest_compliance(valid_halo, location="halo").ok

    missing_disclaimer = {
        "kind": "combat_halo",
        "labels": ["플레이 물리. 판정이 아닙니다"],
    }
    report = check_manifest_compliance(missing_disclaimer, location="halo_missing")
    assert not report.ok
    assert any(v.rule_id is PolicyRuleId.MISSING_GAME_PHYSICS_DISCLAIMER for v in report.violations)


@pytest.mark.parametrize(
    "tamper_field",
    [
        {"disable_disclaimer": True},
        {"hide_disclaimer": True},
        {"disclaimer_disableable": True},
        {"disclaimer_removable": True},
        {"disclaimer_locked": False},
    ],
)
def test_combat_policy_rejects_disclaimer_disable_or_unlock_attempts(tamper_field):
    tampered = {
        "kind": "combat_halo",
        "disclaimer": MANDATORY_GAME_PHYSICS_DISCLAIMER,
        **tamper_field,
    }
    violations = check_disclaimer_compliance(tampered, location="halo_tampered")
    assert any(v.rule_id is PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT for v in violations)


# --- 5. Policy document integrity checks (isolated tmp_path repo) ---------------------------------------------------


def _seed_minimal_repo(tmp_path: Path) -> Path:
    (tmp_path / "docs" / "process").mkdir(parents=True)
    (tmp_path / "docs" / "plan").mkdir(parents=True)
    (tmp_path / "data").mkdir(parents=True)
    (tmp_path / "docs" / "process" / "combat-safety-line.md").write_text(
        SAFETY_LINE_DOC.read_text(encoding="utf-8"), encoding="utf-8"
    )
    (tmp_path / "docs" / "plan" / "studio-plan.md").write_text(
        (REPO / "docs" / "plan" / "studio-plan.md").read_text(encoding="utf-8"), encoding="utf-8"
    )
    (tmp_path / "docs" / "process" / "combat-legal-policy.md").write_text(
        LEGAL_POLICY_DOC.read_text(encoding="utf-8"), encoding="utf-8"
    )
    return tmp_path


def test_combat_policy_detects_missing_non_legal_advice_and_signoff_marker(tmp_path: Path):
    repo = _seed_minimal_repo(tmp_path)
    legal_doc = repo / "docs" / "process" / "combat-legal-policy.md"
    # Replace with fabricated sign-off lacking non-legal-advice disclaimer and [확인 필요]
    legal_doc.write_text("# Policy\n총포 화약류 제8조의2 대외무역법 전략물자 ITAR 22 CFR EAR 15 CFR 734.7 Anthropic OpenAI Google YouTube GitHub Cloudflare\n승인 완료.\n", encoding="utf-8")
    violations = check_policy_documents(repo)
    rules = {v.rule_id for v in violations}
    assert PolicyRuleId.LEGAL_ADVICE_DISCLAIMER_MISSING in rules
    assert PolicyRuleId.LEGAL_SIGNOFF_STATUS_UNMARKED in rules


def test_combat_policy_detects_safety_line_sync_drift(tmp_path: Path):
    repo = _seed_minimal_repo(tmp_path)
    safety_doc = repo / "docs" / "process" / "combat-safety-line.md"
    safety_doc.write_text(
        safety_doc.read_text(encoding="utf-8").replace("운동에너지 투사체의 탄도", "임의 변조된 문구"),
        encoding="utf-8",
    )
    violations = check_policy_documents(repo)
    assert any(v.rule_id is PolicyRuleId.SAFETY_LINE_SYNC_MISMATCH for v in violations)


def test_combat_policy_repository_scan_flags_bad_manifest_and_parse_error(tmp_path: Path):
    repo = _seed_minimal_repo(tmp_path)
    (repo / "data" / "bad_export.json").write_text(
        json.dumps(
            {
                "export_format": "stl",
                "parts": [{"id": "armor_plate_x", "role": "armor_plate", "export_policy": "game_only"}],
            }
        ),
        encoding="utf-8",
    )
    (repo / "data" / "broken.json").write_text("{not-valid-json", encoding="utf-8")
    report = check_repository_compliance(repo)
    assert not report.ok
    rules = {v.rule_id for v in report.violations}
    assert PolicyRuleId.COMBAT_CAD_EXPORT_BLOCKED in rules
    assert PolicyRuleId.MANIFEST_PARSE_ERROR in rules


# --- 6. Structural invariants: no bypass parameters in public API ---------------------------------------------------


def test_combat_policy_checker_has_no_bypass_parameters():
    """`combat-safety-line.md` §3: no override, bypass, clearance, or disable parameter exists."""
    forbidden_param_words = ("bypass", "override", "disable", "skip_safety", "clearance", "allow_weapons")
    for fn in (
        check_forbidden_content,
        check_export_manifest_compliance,
        check_disclaimer_compliance,
        check_manifest_compliance,
        check_policy_documents,
        check_repository_compliance,
    ):
        sig = inspect.signature(fn)
        for param_name in sig.parameters:
            assert not any(w in param_name.lower() for w in forbidden_param_words), (
                f"{fn.__name__} exposes forbidden bypass parameter {param_name!r}"
            )
