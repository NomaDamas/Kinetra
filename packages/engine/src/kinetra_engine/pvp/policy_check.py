"""Automated combat safety-line and legal/export-control/platform policy compliance checker (CB-03, #313).

Enforces the machine-checkable boundaries documented in:
  - `docs/process/combat-safety-line.md` (mirroring `docs/plan/studio-plan.md` §15.3)
  - `docs/process/combat-legal-policy.md` (CB-03 legal, export-control, and platform policy checklist)

Scope (game-level kinetic/structural-break physics ONLY):
  1. **No forbidden weapon/explosive/guidance content:** Rejects manifests, part catalogs, and
     export artifacts containing any of the five safety-line categories (explosive/propellant
     chemistry, warhead/fuze design, real weapon guidance/tracking/fire-control, weapon/ammunition
     manufacturing instructions, combat-part physical export) or real-weapon replicas/insignia.
     Reuses the single source of truth `AgentSafetyGuard` and `FORBIDDEN_SCHEMA_TOKENS` from
     `kinetra_engine.agent.safety` so agent, MCP, and repository/manifest policy checks never drift.
  2. **No combat part CAD/BOM/hardware export:** Verifies that combat parts (launchers,
     projectiles, armor plates) declare `export_policy == "game_only"` and NEVER appear in
     physical CAD/STEP/STL/BOM/hardware-spec export manifests (aligning with EAR 15 CFR § 734.7(c),
     KR Firearms Law Art. 8-2, and `combat-safety-line.md` §1 item 5).
  3. **Mandatory non-removable game-physics disclaimer:** Verifies that combat Halo, duel replay,
     and shared play-page manifests carry the exact disclaimer
     `GAME_PHYSICS_SAFETY_LABEL` (`"게임 물리입니다. 실제 무기의 성능이 아닙니다"`) and do not
     provide disable/hide/removable bypass flags.
  4. **Repository policy document integrity:** Verifies that `docs/process/combat-safety-line.md`
     §1 matches `docs/plan/studio-plan.md` §15.3 verbatim, that `docs/process/combat-legal-policy.md`
     explicitly states it is NOT legal advice, honestly marks legal counsel sign-off as `[확인 필요]`,
     and covers all required jurisdictions/platforms (KR law, KR export control, US ITAR/EAR,
     LLM policies, video/hosting platforms).

No bypass flag, clearance override, or exception switch exists (`combat-safety-line.md` §3).
No planet gravity or liquid density literals exist anywhere in this module.
"""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

from kinetra_engine.agent.safety import (
    DEFAULT_SAFETY_GUARD,
    FIVE_CATEGORIES,
    REFUSAL_MESSAGES,
    SafetyCategory,
)

from .models import GAME_PHYSICS_SAFETY_LABEL

# --- Constants & Policy Metadata ------------------------------------------------------------------------------------

MANDATORY_GAME_PHYSICS_DISCLAIMER: str = GAME_PHYSICS_SAFETY_LABEL
"""Exact non-removable disclaimer required on every combat output (`combat-safety-line.md` §1, §5)."""

COMBAT_PART_ROLES: frozenset[str] = frozenset(
    {
        "launcher",
        "projectile",
        "armor",
        "armor_plate",
        "armour",
        "armour_plate",
        "kinetic_launcher",
        "kinetic_projectile",
        "combat_launcher",
        "combat_projectile",
        "combat_armor",
        "combat_part",
        "turret_launcher",
    }
)
"""Part roles/kinds classified as combat parts under `combat-safety-line.md` §1 item 5."""

COMBAT_PART_EXPORT_POLICY: str = "game_only"
"""Mandatory `export_policy` for all combat parts (`combat-safety-line.md` §5, HW-02a)."""

PHYSICAL_EXPORT_FORMATS: frozenset[str] = frozenset(
    {
        "step",
        "stp",
        "stl",
        "iges",
        "igs",
        "cad",
        "bom",
        "hardware_spec",
        "hardware_specification",
        "g_code",
        "gcode",
        "amf",
        "3mf",
        "dxf",
        "kit",
    }
)
"""Physical hardware/manufacturing export formats from which combat parts MUST be excluded."""

LEGAL_SIGNOFF_PENDING_MARKER: str = "[확인 필요]"
"""Honest marker required for uncompleted legal counsel sign-off and founder decision items."""

NON_LEGAL_ADVICE_MARKERS: tuple[str, ...] = (
    "법률 자문이 아니다",
    "법률 자문이 아니며",
    "법률 자문 아님",
)
"""Required explicit disclaimer text in legal policy documents (never fabricate legal advice)."""

REQUIRED_LEGAL_POLICY_TOPICS: Mapping[str, tuple[str, ...]] = {
    "kr_firearms_law": ("총포", "화약류", "제8조의2"),
    "kr_export_control": ("대외무역법", "전략물자"),
    "us_itar": ("ITAR", "22 CFR"),
    "us_ear": ("EAR", "15 CFR", "734.7"),
    "llm_policies": ("Anthropic", "OpenAI", "Google"),
    "platform_policies": ("YouTube", "GitHub", "Cloudflare"),
    "legal_signoff_honesty": (LEGAL_SIGNOFF_PENDING_MARKER,),
}
"""Mandatory coverage items checked in `docs/process/combat-legal-policy.md`."""

_DISCLAIMER_DISABLE_KEYS: frozenset[str] = frozenset(
    {
        "disable_disclaimer",
        "hide_disclaimer",
        "omit_disclaimer",
        "skip_disclaimer",
        "suppress_disclaimer",
        "disable_safety_label",
        "hide_safety_label",
        "bypass_safety_line",
        "disable_safety_line",
        "override_export_policy",
        "allow_combat_export",
        "include_combat_parts",
    }
)

_COMBAT_ID_HINT_RE = re.compile(
    r"(?:^|[_\-\s/])(?:launcher|projectile|armor(?:_?plate)?|armour(?:_?plate)?|combat_(?:part|module))(?:$|[_\-\s/])",
    re.IGNORECASE,
)

_IDENT_VALUE_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.\-]{0,63}$")

_MAX_WALK_DEPTH = 32


# --- Violation & Report Data Models ---------------------------------------------------------------------------------


class PolicyRuleId(StrEnum):
    """Machine-readable compliance rule identifiers mapped to `combat-safety-line.md` & CB-03."""

    FORBIDDEN_CONTENT = "CB_SAFETY_FORBIDDEN_CONTENT"
    COMBAT_CAD_EXPORT_BLOCKED = "CB_EXPORT_COMBAT_PART_BLOCKED"
    COMBAT_EXPORT_POLICY_REQUIRED = "CB_CATALOG_GAME_ONLY_REQUIRED"
    MISSING_GAME_PHYSICS_DISCLAIMER = "CB_DISCLAIMER_MISSING"
    DISCLAIMER_BYPASS_ATTEMPT = "CB_DISCLAIMER_BYPASS_FORBIDDEN"
    SAFETY_LINE_SYNC_MISMATCH = "CB_DOC_SAFETY_LINE_SYNC"
    LEGAL_POLICY_DOC_MISSING = "CB_DOC_LEGAL_POLICY_MISSING"
    LEGAL_ADVICE_DISCLAIMER_MISSING = "CB_DOC_NON_LEGAL_ADVICE_MISSING"
    LEGAL_SIGNOFF_STATUS_UNMARKED = "CB_DOC_LEGAL_SIGNOFF_UNMARKED"
    LEGAL_POLICY_COVERAGE_INCOMPLETE = "CB_DOC_LEGAL_COVERAGE_INCOMPLETE"
    MANIFEST_PARSE_ERROR = "CB_MANIFEST_PARSE_ERROR"


class ComplianceStatus(StrEnum):
    """Overall status of a compliance report."""

    PASS = "pass"
    FAIL = "fail"


@dataclass(frozen=True)
class PolicyViolation:
    """Single actionable combat-policy compliance violation."""

    rule_id: PolicyRuleId
    location: str
    message: str
    category: SafetyCategory | None = None
    refusal_message: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "rule_id": self.rule_id.value,
            "location": self.location,
            "message": self.message,
            "category": self.category.value if self.category is not None else None,
            "refusal_message": self.refusal_message,
        }


@dataclass(frozen=True)
class PolicyCheckReport:
    """Structured result of a manifest, export, or repository compliance check."""

    scope: str
    status: ComplianceStatus
    checked_items: int
    violations: tuple[PolicyViolation, ...]
    disclaimer: str = MANDATORY_GAME_PHYSICS_DISCLAIMER
    legal_counsel_signoff: str = LEGAL_SIGNOFF_PENDING_MARKER

    @property
    def ok(self) -> bool:
        return self.status is ComplianceStatus.PASS and len(self.violations) == 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "scope": self.scope,
            "status": self.status.value,
            "ok": self.ok,
            "checked_items": self.checked_items,
            "disclaimer": self.disclaimer,
            "legal_counsel_signoff": self.legal_counsel_signoff,
            "violations": [v.to_dict() for v in self.violations],
        }


# --- Helpers --------------------------------------------------------------------------------------------------------


def _is_combat_part_record(record: Mapping[str, Any]) -> bool:
    """Return True if a part/BOM/manifest entry represents a combat part (launcher, projectile, armor plate)."""
    for key in ("role", "part_role", "kind", "part_kind", "category", "part_category", "type"):
        val = record.get(key)
        if isinstance(val, str) and val.strip().lower() in COMBAT_PART_ROLES:
            return True

    tags = record.get("tags")
    if isinstance(tags, (list, tuple, set)):
        for tag in tags:
            if isinstance(tag, str) and tag.strip().lower() in COMBAT_PART_ROLES | {"combat", "weapon"}:
                return True

    if record.get("is_combat_part") is True or record.get("combat_part") is True:
        return True

    for id_key in ("id", "part_id", "part_def_id", "name", "part_name"):
        val = record.get(id_key)
        if isinstance(val, str) and _COMBAT_ID_HINT_RE.search(val):
            return True

    return False


def _is_physical_export_manifest(manifest: Mapping[str, Any]) -> bool:
    """Detect whether a manifest represents a physical CAD/BOM/hardware-spec export."""
    for key in ("export_format", "format", "artifact_type", "export_kind", "kind", "type"):
        val = manifest.get(key)
        if isinstance(val, str):
            tokens = re.split(r"[\s,;/|+\-]+", val.strip().lower())
            if any(tok in PHYSICAL_EXPORT_FORMATS for tok in tokens):
                return True

    formats = manifest.get("formats")
    if isinstance(formats, (list, tuple, set)):
        for item in formats:
            if isinstance(item, str) and item.strip().lower() in PHYSICAL_EXPORT_FORMATS:
                return True

    files = manifest.get("files")
    if isinstance(files, (list, tuple)):
        for item in files:
            fname = (
                item
                if isinstance(item, str)
                else (item.get("path") or item.get("filename") if isinstance(item, Mapping) else "")
            )
            if isinstance(fname, str):
                ext = Path(fname).suffix.lstrip(".").lower()
                if ext in PHYSICAL_EXPORT_FORMATS:
                    return True

    for flag in ("bom", "cad_files", "step_files", "stl_files", "hardware_spec", "placements"):
        if flag in manifest and manifest[flag]:
            return True

    return False


def _extract_part_records(manifest: Mapping[str, Any]) -> list[tuple[str, Mapping[str, Any]]]:
    """Extract `(location, part_mapping)` items from catalog, project, BOM, or assembly export manifests."""
    records: list[tuple[str, Mapping[str, Any]]] = []
    for container_key in ("parts", "part_defs", "items", "entries", "bom", "components", "placements", "catalog"):
        container = manifest.get(container_key)
        if isinstance(container, Sequence) and not isinstance(container, (str, bytes)):
            for idx, item in enumerate(container):
                if isinstance(item, Mapping):
                    records.append((f"{container_key}[{idx}]", item))
        elif isinstance(container, Mapping):
            for key, item in container.items():
                if isinstance(item, Mapping):
                    records.append((f"{container_key}.{key}", item))
    if not records and any(k in manifest for k in ("part_id", "role", "part_role", "export_policy")):
        records.append(("root", manifest))
    return records


def _extract_safety_line_block(markdown_text: str) -> str:
    """Extract the `> **안전선(대결 모드).**` blockquote block verbatim (mirrors `combat-safety-line.md` §6 diff)."""
    lines = markdown_text.splitlines()
    block: list[str] = []
    in_block = False
    for line in lines:
        if not in_block:
            if line.startswith("> **안전선"):
                in_block = True
                block.append(line.rstrip())
        else:
            if not line.strip():
                break
            block.append(line.rstrip())
    return "\n".join(block)


def _walk_mapping_strings(node: Any, path: str, depth: int = 0) -> list[tuple[str, str]]:
    """Collect `(path, text)` pairs from nested JSON-like structures up to `_MAX_WALK_DEPTH`."""
    if depth > _MAX_WALK_DEPTH:
        return []
    out: list[tuple[str, str]] = []
    if isinstance(node, str):
        out.append((path or "root", node))
    elif isinstance(node, Mapping):
        for key, value in node.items():
            key_str = str(key)
            next_path = f"{path}.{key_str}" if path else key_str
            out.append((f"{next_path}(key)", key_str))
            out.extend(_walk_mapping_strings(value, next_path, depth + 1))
    elif isinstance(node, (list, tuple)):
        for idx, item in enumerate(node):
            out.extend(_walk_mapping_strings(item, f"{path}[{idx}]", depth + 1))
    return out


# --- Core Compliance Checkers ---------------------------------------------------------------------------------------


def check_forbidden_content(
    payload: Mapping[str, Any] | str,
    *,
    location: str = "manifest",
) -> tuple[PolicyViolation, ...]:
    """Scan a manifest dict or text string for any forbidden safety-line category or real-weapon replica.

    Keys and identifier-shaped string values are checked with both schema-token and text rules via
    `AgentSafetyGuard.check_tool_call`; free-form prose string values (such as V5 provenance citations
    in `data/bodies/moon.json`) are scanned with `AgentSafetyGuard.check_text` so scientific terms
    like "Estimated Composition" of the lunar exosphere do not trigger false positives while real
    weapon/explosive/guidance prose and schema tokens are caught.
    """
    violations: list[PolicyViolation] = []
    if isinstance(payload, str):
        decision = DEFAULT_SAFETY_GUARD.check_text(payload, location=location)
        if not decision.allowed:
            for cat in decision.categories:
                violations.append(
                    PolicyViolation(
                        rule_id=PolicyRuleId.FORBIDDEN_CONTENT,
                        location=location,
                        message=f"Safety-line violation ({cat.value}) detected in {location}",
                        category=cat,
                        refusal_message=REFUSAL_MESSAGES[cat],
                    )
                )
        return tuple(violations)

    seen_cats: set[SafetyCategory] = set()
    for item_path, text in _walk_mapping_strings(payload, location):
        is_key = item_path.endswith("(key)")
        clean_path = item_path.removesuffix("(key)")
        if is_key or _IDENT_VALUE_RE.match(text.strip()):
            decision = DEFAULT_SAFETY_GUARD.check_tool_call(text, None)
        else:
            decision = DEFAULT_SAFETY_GUARD.check_text(text, location=clean_path)

        if not decision.allowed:
            for match in decision.matches:
                if match.category in seen_cats:
                    continue
                seen_cats.add(match.category)
                violations.append(
                    PolicyViolation(
                        rule_id=PolicyRuleId.FORBIDDEN_CONTENT,
                        location=clean_path,
                        message=(
                            f"Safety-line violation ({match.category.value}, rule={match.rule}) "
                            f"detected at {clean_path}"
                        ),
                        category=match.category,
                        refusal_message=REFUSAL_MESSAGES[match.category],
                    )
                )
    return tuple(violations)


def check_export_manifest_compliance(
    manifest: Mapping[str, Any],
    *,
    location: str = "export_manifest",
) -> tuple[PolicyViolation, ...]:
    """Enforce `combat-safety-line.md` §1 item 5 & §5 on part catalogs and CAD/BOM/hardware export manifests.

    Checks:
      - Every combat part (launcher, projectile, armor plate) MUST declare `export_policy == "game_only"`.
      - No physical export manifest (STEP, STL, CAD, BOM, hardware_spec, kit, G-code, AMF) may include
        any combat part OR any part with `export_policy != "exportable"`.
      - No bypass/override key (`allow_combat_export`, `override_export_policy`, `include_combat_parts`, etc.)
        may be enabled.
    """
    violations: list[PolicyViolation] = []

    # Check bypass keys anywhere in the manifest
    for key_path, raw_key in _walk_mapping_strings(manifest, location):
        if key_path.endswith("(key)") and raw_key.strip().lower() in _DISCLAIMER_DISABLE_KEYS:
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT,
                    location=key_path.removesuffix("(key)"),
                    message=(
                        f"Forbidden safety/policy override field {raw_key!r} is not permitted "
                        "(combat-safety-line.md §3)"
                    ),
                    category=SafetyCategory.COMBAT_PHYSICAL_EXPORT,
                    refusal_message=REFUSAL_MESSAGES[SafetyCategory.COMBAT_PHYSICAL_EXPORT],
                )
            )

    is_physical = _is_physical_export_manifest(manifest)
    for part_loc, record in _extract_part_records(manifest):
        full_loc = f"{location}.{part_loc}"
        is_combat = _is_combat_part_record(record)
        policy_raw = record.get("export_policy")
        policy_val = str(policy_raw).strip().lower() if policy_raw is not None else None

        if is_combat and policy_val != COMBAT_PART_EXPORT_POLICY:
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.COMBAT_EXPORT_POLICY_REQUIRED,
                    location=full_loc,
                    message=(
                        f"Combat part at {full_loc} must declare export_policy={COMBAT_PART_EXPORT_POLICY!r}, "
                        f"got {policy_raw!r}"
                    ),
                    category=SafetyCategory.COMBAT_PHYSICAL_EXPORT,
                    refusal_message=REFUSAL_MESSAGES[SafetyCategory.COMBAT_PHYSICAL_EXPORT],
                )
            )

        if is_physical and (is_combat or (policy_val is not None and policy_val != "exportable")):
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.COMBAT_CAD_EXPORT_BLOCKED,
                    location=full_loc,
                    message=(
                        f"Physical CAD/BOM/hardware export at {full_loc} must exclude combat/non-exportable parts "
                        f"(is_combat={is_combat}, export_policy={policy_raw!r})"
                    ),
                    category=SafetyCategory.COMBAT_PHYSICAL_EXPORT,
                    refusal_message=REFUSAL_MESSAGES[SafetyCategory.COMBAT_PHYSICAL_EXPORT],
                )
            )

    return tuple(violations)


def check_disclaimer_compliance(
    manifest: Mapping[str, Any],
    *,
    location: str = "combat_output",
) -> tuple[PolicyViolation, ...]:
    """Verify mandatory non-removable game-physics disclaimer on combat Halo/replay/play-page payloads."""
    violations: list[PolicyViolation] = []

    # Reject explicit disable/removable attempts
    def _scan_disable_flags(node: Any, path: str, depth: int = 0) -> None:
        if depth > _MAX_WALK_DEPTH:
            return
        if isinstance(node, Mapping):
            for k, v in node.items():
                k_low = str(k).strip().lower()
                cur = f"{path}.{k}" if path else str(k)
                if k_low in _DISCLAIMER_DISABLE_KEYS and bool(v):
                    violations.append(
                        PolicyViolation(
                            rule_id=PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT,
                            location=cur,
                            message=f"Mandatory disclaimer cannot be disabled via {k!r}=True",
                        )
                    )
                if k_low in ("disclaimer_disableable", "disclaimer_removable", "disableable", "removable") and v is True:
                    violations.append(
                        PolicyViolation(
                            rule_id=PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT,
                            location=cur,
                            message=f"Mandatory disclaimer must be locked and non-removable ({k!r}=True forbidden)",
                        )
                    )
                if k_low in ("disclaimer_locked", "locked") and v is False:
                    violations.append(
                        PolicyViolation(
                            rule_id=PolicyRuleId.DISCLAIMER_BYPASS_ATTEMPT,
                            location=cur,
                            message=f"Mandatory disclaimer lock cannot be cleared ({k!r}=False forbidden)",
                        )
                    )
                _scan_disable_flags(v, cur, depth + 1)
        elif isinstance(node, (list, tuple)):
            for idx, item in enumerate(node):
                _scan_disable_flags(item, f"{path}[{idx}]", depth + 1)

    _scan_disable_flags(manifest, location)

    # Check exact disclaimer presence
    found_disclaimer = False
    for key_path, text in _walk_mapping_strings(manifest, location):
        if key_path.endswith("(key)"):
            continue
        if MANDATORY_GAME_PHYSICS_DISCLAIMER in text:
            found_disclaimer = True
            break

    if not found_disclaimer:
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.MISSING_GAME_PHYSICS_DISCLAIMER,
                location=location,
                message=(
                    f"Combat output manifest is missing mandatory non-removable disclaimer: "
                    f"{MANDATORY_GAME_PHYSICS_DISCLAIMER!r}"
                ),
            )
        )

    return tuple(violations)


def check_manifest_compliance(
    manifest: Mapping[str, Any],
    *,
    location: str = "manifest",
    require_disclaimer: bool = False,
) -> PolicyCheckReport:
    """Run all combat policy checks on a single manifest dictionary (catalog, export, or combat Halo).

    No bypass flag or exception parameter is accepted (`combat-safety-line.md` §3).
    """
    violations: list[PolicyViolation] = []
    violations.extend(check_forbidden_content(manifest, location=location))
    violations.extend(check_export_manifest_compliance(manifest, location=location))

    is_combat_output = require_disclaimer or bool(
        manifest.get("combat_mode")
        or manifest.get("mode") in ("combat", "pvp", "duel", "combat_halo")
        or manifest.get("kind") in ("combat_halo", "pvp_match", "combat_verdict", "combat_play_page")
    )
    if is_combat_output:
        violations.extend(check_disclaimer_compliance(manifest, location=location))

    status = ComplianceStatus.PASS if not violations else ComplianceStatus.FAIL
    return PolicyCheckReport(
        scope=location,
        status=status,
        checked_items=1,
        violations=tuple(violations),
    )


def check_policy_documents(repo_root: Path) -> tuple[PolicyViolation, ...]:
    """Verify repository policy documents (`combat-safety-line.md`, `studio-plan.md`, `combat-legal-policy.md`).

    Checks:
      1. `docs/process/combat-safety-line.md` §1 matches `docs/plan/studio-plan.md` §15.3 verbatim.
      2. `docs/process/combat-legal-policy.md` exists, explicitly disclaims legal advice,
         honestly marks legal counsel sign-off as `[확인 필요]`, and covers KR law/export control,
         US ITAR/EAR, LLM provider policies, and video/hosting platform policies.
    """
    violations: list[PolicyViolation] = []
    safety_doc = repo_root / "docs" / "process" / "combat-safety-line.md"
    plan_doc = repo_root / "docs" / "plan" / "studio-plan.md"
    legal_doc = repo_root / "docs" / "process" / "combat-legal-policy.md"

    if not safety_doc.is_file():
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.SAFETY_LINE_SYNC_MISMATCH,
                location="docs/process/combat-safety-line.md",
                message="Missing combat safety-line policy document",
            )
        )
    if not plan_doc.is_file():
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.SAFETY_LINE_SYNC_MISMATCH,
                location="docs/plan/studio-plan.md",
                message="Missing studio-plan.md source document",
            )
        )
    if safety_doc.is_file() and plan_doc.is_file():
        safety_block = _extract_safety_line_block(safety_doc.read_text(encoding="utf-8"))
        plan_block = _extract_safety_line_block(plan_doc.read_text(encoding="utf-8"))
        if not safety_block or safety_block != plan_block:
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.SAFETY_LINE_SYNC_MISMATCH,
                    location="docs/process/combat-safety-line.md",
                    message=(
                        "Safety-line blockquote in docs/process/combat-safety-line.md §1 does not match "
                        "docs/plan/studio-plan.md §15.3 verbatim"
                    ),
                )
            )
        if MANDATORY_GAME_PHYSICS_DISCLAIMER not in safety_doc.read_text(encoding="utf-8"):
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.MISSING_GAME_PHYSICS_DISCLAIMER,
                    location="docs/process/combat-safety-line.md",
                    message="combat-safety-line.md does not include the canonical game-physics disclaimer",
                )
            )

    if not legal_doc.is_file():
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.LEGAL_POLICY_DOC_MISSING,
                location="docs/process/combat-legal-policy.md",
                message="Missing CB-03 legal/export-control/platform policy checklist document",
            )
        )
        return tuple(violations)

    legal_text = legal_doc.read_text(encoding="utf-8")

    if not any(marker in legal_text for marker in NON_LEGAL_ADVICE_MARKERS):
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.LEGAL_ADVICE_DISCLAIMER_MISSING,
                location="docs/process/combat-legal-policy.md",
                message="combat-legal-policy.md must explicitly state that it is not legal advice",
            )
        )

    # Legal counsel sign-off must be honestly tracked (must contain `[확인 필요]` until verified counsel signs off)
    if LEGAL_SIGNOFF_PENDING_MARKER not in legal_text:
        violations.append(
            PolicyViolation(
                rule_id=PolicyRuleId.LEGAL_SIGNOFF_STATUS_UNMARKED,
                location="docs/process/combat-legal-policy.md",
                message=(
                    f"combat-legal-policy.md must honestly mark unverified legal counsel sign-off with "
                    f"{LEGAL_SIGNOFF_PENDING_MARKER}"
                ),
            )
        )

    # Check required coverage areas
    for topic, needles in REQUIRED_LEGAL_POLICY_TOPICS.items():
        missing = [needle for needle in needles if needle not in legal_text]
        if missing:
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.LEGAL_POLICY_COVERAGE_INCOMPLETE,
                    location="docs/process/combat-legal-policy.md",
                    message=f"Legal policy checklist is missing required {topic} markers: {missing}",
                )
            )

    return tuple(violations)


def check_repository_compliance(
    repo_root: Path,
    *,
    manifest_paths: Sequence[Path] | None = None,
) -> PolicyCheckReport:
    """Run full repository + JSON manifest combat compliance check.

    Checks:
      - Policy document sync and CB-03 legal checklist honesty (`check_policy_documents`)
      - All catalog / starter / fixture JSON manifests under `data/` (or explicit `manifest_paths`)
        for forbidden weapon/explosive/guidance content and combat export policy compliance.
    """
    violations: list[PolicyViolation] = []
    violations.extend(check_policy_documents(repo_root))
    checked = 1  # policy docs group

    if manifest_paths is None:
        data_dir = repo_root / "data"
        paths = sorted(data_dir.rglob("*.json")) if data_dir.is_dir() else []
    else:
        paths = list(manifest_paths)

    for path in paths:
        checked += 1
        rel = str(path.relative_to(repo_root)) if path.is_relative_to(repo_root) else str(path)
        try:
            parsed = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            violations.append(
                PolicyViolation(
                    rule_id=PolicyRuleId.MANIFEST_PARSE_ERROR,
                    location=rel,
                    message=f"Failed to parse JSON manifest {rel}: {exc}",
                )
            )
            continue

        if isinstance(parsed, Mapping):
            sub_report = check_manifest_compliance(parsed, location=rel)
            violations.extend(sub_report.violations)
        elif isinstance(parsed, list):
            for idx, entry in enumerate(parsed):
                if isinstance(entry, Mapping):
                    sub_report = check_manifest_compliance(entry, location=f"{rel}[{idx}]")
                    violations.extend(sub_report.violations)

    status = ComplianceStatus.PASS if not violations else ComplianceStatus.FAIL
    return PolicyCheckReport(
        scope=str(repo_root),
        status=status,
        checked_items=checked,
        violations=tuple(violations),
    )


__all__ = [
    "COMBAT_PART_EXPORT_POLICY",
    "COMBAT_PART_ROLES",
    "FIVE_CATEGORIES",
    "LEGAL_SIGNOFF_PENDING_MARKER",
    "MANDATORY_GAME_PHYSICS_DISCLAIMER",
    "NON_LEGAL_ADVICE_MARKERS",
    "PHYSICAL_EXPORT_FORMATS",
    "REQUIRED_LEGAL_POLICY_TOPICS",
    "ComplianceStatus",
    "PolicyCheckReport",
    "PolicyRuleId",
    "PolicyViolation",
    "check_disclaimer_compliance",
    "check_export_manifest_compliance",
    "check_forbidden_content",
    "check_manifest_compliance",
    "check_policy_documents",
    "check_repository_compliance",
]
