"""Unified combat safety-line physical export guard (CB-07b, #330).

Enforces zero combat-part leakage across every physical hardware export channel in Kinetra:
  - BOM (`export/bom.py`, `kit/bom.py`)
  - CAD STEP / STL (`export/cad.py`)
  - Whole-assembly STEP, placement manifest, and CAD ZIP (`export/assembly.py`)
  - 2D manufacturing drawings & fastener schedule (`kit/drawings.py`)
  - Hardware specification sheet Markdown / JSON / ZIP (`kit/spec_sheet.py`)
  - Hand-calculation report (`statics/hand_calc.py`) and closed-loop verdict summary (`ClosedLoopVerdictRef`)
  - Kit ZIP bundle (unified deterministic archive bundling safe physical artifacts + exclusion disclosure)

Single source of truth for policy & refusal wording:
  - `docs/process/combat-safety-line.md` §1 (item 5), §2.2 (#5), §2.3, §3, §5
  - `docs/plan/studio-plan.md` §15.3
  - `kinetra_core.export_policy` (HW-02a #349)

Core invariants (strict, fail-closed, ZERO bypass parameters):
1. **No bypass, override, role, flag, or exemption parameter exists anywhere in this module.**
   Combat parts (`export_policy="game_only"`, combat categories `launcher` / `projectile` / `armor_plate`,
   combat role/spec/parameter/name indicators, or real-weapon designations per §2.3) are ALWAYS excluded
   from physical exports, even when a caller supplies a combat part directly or mislabels it.
2. **Complete cross-section stripping before export.**
   `CombatExportGuard.strip_project(project)` produces a valid, canonicalized `Project` containing ONLY
   non-combat exportable platform parts, instances, joints, actuators, schedule entries, and assumption
   bindings — and strips combat-linked entries from `HandCalcReport` and `ClosedLoopVerdictRef` so combat
   part dimensions, geometry, joint loads, or IDs NEVER leak into BOM, STEP, STL, drawings, wiring,
   spec-sheet envelope/mass/provenance/hand-calc/closed-loop tables, or kit ZIP archives.
3. **Mandatory Korean disclosure (`COMBAT_EXPORT_DENIED_REASON_KO`).**
   Every guarded export produces a structured `CombatExclusionManifest` naming the excluded combat part
   count/categories with `"대결 부품은 내보내지 않습니다(안전선)"` and the verbatim safety-line refusal
   (`COMBAT_SAFETY_LINE_REFUSAL_KO`), while keeping combat part IDs and dimensions strictly out of all
   hardware export payloads (0 leaked IDs across BOM, STEP/STL, drawings, spec sheet, and kit ZIP).
4. **Dual strict / strip enforcement.**
   - Single-part CAD exports (`export_part_step`, `export_part_stl`, `export_part_cad`) and strict-mode
     checks (`mode=GuardMode.BLOCK` or `require_no_combat_part`) raise `CombatExportBlockedError`.
   - Multi-part project exports (`guard_export_bundle`, `CombatExportGuard.export_*`) strip combat parts
     (default `GuardMode.STRIP`) and return safe physical outputs + Korean exclusion disclosure — OR raise
     `CombatExportBlockedError` if `mode=GuardMode.BLOCK` or if zero exportable physical parts remain when
     a physical export requires geometry.
5. **Cross-exporter audit (`audit_all_exporters_block_combat`).**
   Verifies both statically (AST/signature check for zero bypass flags on the guard API and policy-gate
   coverage) and dynamically (running a combat-equipped rover fixture containing launcher, projectile,
   and armor plate across BOM, CAD STEP/STL, assembly STEP/manifest/ZIP, 2D drawings, spec sheet, hand-calc,
   closed-loop table, and kit ZIP) that **0** combat part IDs leak into any physical artifact.

Zero hardcoded planetary gravity or liquid density literals appear in this module.
"""

from __future__ import annotations

import inspect
import io
import json
import re
import zipfile
from collections.abc import Callable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Any

from kinetra_core import (
    AssumptionTable,
    BlockedOperation,
    DesignSpec,
    InstanceParameterBinding,
    MaterialPropertyBinding,
    PartDef,
    PartRole,
    PartSpecBinding,
    Project,
    Quantity,
    canonical_order,
    project_hash,
    require_complete,
)
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    COMBAT_PART_CATEGORIES,
    COMBAT_SAFETY_LINE_REFUSAL_KO,
    ExportDenialCode,
    ExportPolicy,
    ExportTarget,
    PartCategory,
    PartExportEligibility,
    evaluate_part_export_policy,
    filter_project_exportable_parts,
    has_real_weapon_designation,
    infer_part_category,
)
from pydantic import BaseModel, ConfigDict, Field

from ..kit.bom import CostQuote, KitBom, extract_kit_bom
from ..kit.bom import bom_to_csv as kit_bom_to_csv
from ..kit.bom import bom_to_json as kit_bom_to_json
from ..kit.drawings import (
    Iso2768Class,
    JointBoltOverride,
    ManufacturingDrawingPackage,
    drawing_package_to_json,
    fastener_schedule_to_csv,
    generate_drawing_package,
    render_drawing_package_svgs,
)
from ..kit.spec_sheet import (
    ClosedLoopVerdictRef,
    HardwareSpecSheet,
    generate_hardware_spec_sheet,
    spec_sheet_to_json,
    spec_sheet_to_markdown,
    spec_sheet_to_zip_bytes,
)
from ..kit.wiring import (
    FUSE_MARGIN,
    VOLTAGE_DROP_LIMIT_FRACTION,
    wiring_to_csv,
    wiring_to_json,
)
from ..parts import PartCache
from ..statics.hand_calc import HandCalcReport, HandCalcStatus
from .assembly import (
    AssemblyExportBundle,
    AssemblyStepMode,
    AssemblyStepResult,
    export_assembly_bundle,
    export_assembly_step,
)
from .bom import BomReport, PriceQuote, VisualMeshRef, bom_to_csv, bom_to_json, generate_bom
from .cad import (
    DEFAULT_STEP_TIMESTAMP,
    DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    DEFAULT_STL_LINEAR_DEFLECTION_MM,
    CadExportBundle,
    StepExportResult,
    StepSchema,
    StlExportResult,
    StlFormat,
    export_part_cad,
    export_part_step,
    export_part_stl,
)

# ---------------------------------------------------------------------------
# Constants & mandatory Korean disclosures (combat-safety-line.md)
# ---------------------------------------------------------------------------

COMBAT_EXPORT_GUARD_SCHEMA_VERSION: str = "1.0.0"

COMBAT_EXCLUSION_REASON_KO: str = COMBAT_EXPORT_DENIED_REASON_KO
"""Mandatory Korean exclusion reason: `"대결 부품은 내보내지 않습니다(안전선)"` (CB-07b DoD 1)."""

COMBAT_SAFETY_REFUSAL_KO: str = COMBAT_SAFETY_LINE_REFUSAL_KO
"""Verbatim category-5 refusal text (`docs/process/combat-safety-line.md` §2.2 #5)."""

COMBAT_DISCLOSURE_FILENAME: str = "combat-exclusion-notice.json"
"""Archive member recording the Korean safety-line exclusion notice (zero combat geometry/dimensions)."""

_ZIP_FIXED_DATE_TIME: tuple[int, int, int, int, int, int] = (2026, 1, 1, 0, 0, 0)

# Combat spec / parameter / role indicators checked in addition to `kinetra_core.export_policy`
# so defense-in-depth catches any combat part even if mislabeled as `export_policy="exportable"`.
_COMBAT_SPEC_AND_PARAM_NAMES: frozenset[str] = frozenset(
    {
        "declared_launch_energy",
        "launch_energy",
        "armor_break_threshold",
        "armour_break_threshold",
        "fire_interval",
        "ammo_count",
        "muzzle_energy",
        "ballistic_limit",
    }
)

_COMBAT_ROLE_STRINGS: frozenset[str] = frozenset(
    {
        "launcher",
        "projectile",
        "armor",
        "armor_plate",
        "armour",
        "armour_plate",
        "turret",
        "combat",
    }
)

_COMBAT_NAME_EXTRA_PATTERNS: tuple[tuple[re.Pattern[str], PartCategory], ...] = (
    (
        re.compile(r"(?:^|[^a-z0-9])(armor[\s_-]+plate|armour[\s_-]+plate|armor[\s_-]+panel|armour[\s_-]+panel|ballistic[\s_-]+plate|reactive[\s_-]+armor)(?:$|[^a-z0-9])|장갑판", re.IGNORECASE),
        PartCategory.ARMOR_PLATE,
    ),
    (
        re.compile(r"(?:^|[^a-z0-9])(kinetic[\s_-]+slug|kinetic[\s_-]+shell|projectile)(?:$|[^a-z0-9])|투사체", re.IGNORECASE),
        PartCategory.PROJECTILE,
    ),
    (
        re.compile(r"(?:^|[^a-z0-9])(launcher|turret|railgun|cannon|gun[\s_-]+barrel)(?:$|[^a-z0-9])|발사기", re.IGNORECASE),
        PartCategory.LAUNCHER,
    ),
)

# Parameter names that would indicate a prohibited safety-line bypass switch if ever added to a guard API.
_FORBIDDEN_BYPASS_PARAM_NAMES: frozenset[str] = frozenset(
    {
        "allow_combat",
        "bypass",
        "bypass_combat",
        "bypass_combat_guard",
        "bypass_game_only",
        "bypass_policy",
        "bypass_safety",
        "check_policy",
        "disable_combat_guard",
        "disable_guard",
        "disable_safety",
        "export_combat",
        "export_game_only",
        "force",
        "force_export",
        "ignore_combat",
        "ignore_policy",
        "include_combat",
        "include_combat_parts",
        "include_game_only",
        "override_policy",
        "skip_combat_check",
        "skip_guard",
        "skip_policy",
        "unsafe_export",
    }
)

_COMBAT_DENIAL_CODES: frozenset[ExportDenialCode] = frozenset(
    {
        ExportDenialCode.COMBAT_SAFETY_LINE,
        ExportDenialCode.COMBAT_POLICY_MISMATCH,
        ExportDenialCode.GAME_ONLY_POLICY,
        ExportDenialCode.REAL_WEAPON_REPLICA,
    }
)

_CATEGORY_LABEL_KO: Mapping[PartCategory, str] = {
    PartCategory.LAUNCHER: "발사기",
    PartCategory.PROJECTILE: "투사체",
    PartCategory.ARMOR_PLATE: "장갑판",
}


# ---------------------------------------------------------------------------
# Enums, Exceptions, and Pydantic Models
# ---------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class GuardMode(StrEnum):
    """Behavior when combat (`game_only`) parts are present in a project export request.

    Neither mode EVER exports a combat part:
    - `STRIP`: remove every combat part/instance/joint/actuator/schedule/assumption/hand-calc entry
      before running physical exporters, and attach an explicit Korean safety-line disclosure.
    - `BLOCK`: immediately reject the export by raising `CombatExportBlockedError`.
    """

    STRIP = "strip"
    BLOCK = "block"


class ExportChannel(StrEnum):
    """Physical hardware export channels protected by `CombatExportGuard`."""

    BOM = "bom"
    KIT_BOM = "kit_bom"
    CAD_STEP = "cad_step"
    CAD_STL = "cad_stl"
    ASSEMBLY_STEP = "assembly_step"
    ASSEMBLY_MANIFEST = "assembly_manifest"
    ASSEMBLY_ZIP = "assembly_zip"
    DRAWINGS = "drawings"
    SPEC_SHEET = "spec_sheet"
    HAND_CALC = "hand_calc"
    CLOSED_LOOP = "closed_loop"
    KIT_ZIP = "kit_zip"


ALL_EXPORT_CHANNELS: tuple[ExportChannel, ...] = tuple(ExportChannel)


class ExcludedCombatEntry(_Strict):
    """Audit record of one combat part excluded by the safety-line export guard.

    Intentionally stores ONLY the category, instance count, denial code, and Korean safety-line reason
    when embedded in public export manifests — never geometry, dimensions, or fabrication specs.
    Internal guard objects also track `part_id` and `instance_ids` for caller/audit verification.
    """

    part_id: str = Field(min_length=1, max_length=128)
    part_name: str = Field(min_length=1, max_length=200)
    category: PartCategory
    category_label_ko: str = Field(min_length=1, max_length=64)
    policy: ExportPolicy
    denial_code: ExportDenialCode
    instance_ids: tuple[str, ...] = ()
    removed_joint_ids: tuple[str, ...] = ()
    removed_actuator_ids: tuple[str, ...] = ()
    reason_ko: str = COMBAT_EXCLUSION_REASON_KO


class PublicCombatExclusionNotice(_Strict):
    """Sanitized Korean disclosure written into exported manifests/archives.

    Contains ZERO combat part IDs, instance IDs, dimensions, or CAD geometry — only the mandatory
    Korean safety-line reason, affected category labels, and excluded counts (CB-07b DoD 1–3).
    """

    schema_version: str = COMBAT_EXPORT_GUARD_SCHEMA_VERSION
    reason_ko: str = COMBAT_EXCLUSION_REASON_KO
    refusal_ko: str = COMBAT_SAFETY_REFUSAL_KO
    excluded_part_count: int = Field(ge=0)
    excluded_instance_count: int = Field(ge=0)
    excluded_joint_count: int = Field(ge=0)
    excluded_hand_calc_count: int = Field(ge=0)
    excluded_categories_ko: tuple[str, ...] = ()
    closed_loop_redacted: bool = False
    disclosure_lines_ko: tuple[str, ...] = ()


class CombatExclusionManifest(_Strict):
    """Complete deterministic guard report returned alongside every guarded physical export."""

    schema_version: str = COMBAT_EXPORT_GUARD_SCHEMA_VERSION
    source_project_hash: str = Field(min_length=1)
    safe_project_hash: str = Field(min_length=1)
    mode: GuardMode
    has_excluded_combat_parts: bool
    reason_ko: str = COMBAT_EXCLUSION_REASON_KO
    refusal_ko: str = COMBAT_SAFETY_REFUSAL_KO
    excluded_entries: tuple[ExcludedCombatEntry, ...] = ()
    removed_joint_ids: tuple[str, ...] = ()
    removed_actuator_ids: tuple[str, ...] = ()
    removed_schedule_entry_ids: tuple[str, ...] = ()
    removed_assumption_keys: tuple[str, ...] = ()
    removed_hand_calc_joint_ids: tuple[str, ...] = ()
    closed_loop_redacted: bool = False
    safe_part_ids: tuple[str, ...] = ()
    safe_instance_ids: tuple[str, ...] = ()
    public_notice: PublicCombatExclusionNotice

    @property
    def excluded_part_ids(self) -> tuple[str, ...]:
        return tuple(e.part_id for e in self.excluded_entries)

    @property
    def excluded_instance_ids(self) -> tuple[str, ...]:
        ids: list[str] = []
        for entry in self.excluded_entries:
            ids.extend(entry.instance_ids)
        return tuple(sorted(ids))

    @property
    def excluded_count(self) -> int:
        return len(self.excluded_entries)


class CombatExportBlockedError(ValueError):
    """Raised when a physical export is blocked by the combat safety line (zero bypasses)."""

    def __init__(
        self,
        message: str,
        *,
        channel: ExportChannel | ExportTarget | str,
        blocked_part_ids: Sequence[str] = (),
        reason_ko: str = COMBAT_EXCLUSION_REASON_KO,
        refusal_ko: str = COMBAT_SAFETY_REFUSAL_KO,
        manifest: CombatExclusionManifest | None = None,
    ) -> None:
        self.channel = channel.value if isinstance(channel, StrEnum) else str(channel)
        self.blocked_part_ids = tuple(sorted(set(blocked_part_ids)))
        self.reason_ko = reason_ko
        self.refusal_ko = refusal_ko
        self.manifest = manifest
        super().__init__(f"{reason_ko} [{self.channel}]: {message}")


class StripProjectResult(_Strict):
    """Result of stripping combat parts from a `Project` (plus optional hand-calc & closed-loop inputs)."""

    safe_project: Project
    manifest: CombatExclusionManifest
    safe_hand_calc_report: HandCalcReport | None = None
    safe_closed_loop_summary: ClosedLoopVerdictRef | None = None


class GuardedExportBundle(BaseModel):
    """Unified physical export bundle guaranteed to contain ZERO combat-part IDs, geometry, or dimensions."""

    model_config = ConfigDict(extra="forbid", frozen=True, arbitrary_types_allowed=True)

    schema_version: str = COMBAT_EXPORT_GUARD_SCHEMA_VERSION
    manifest: CombatExclusionManifest
    bom_report: BomReport | None = None
    bom_json: str | None = None
    bom_csv: str | None = None
    kit_bom: KitBom | None = None
    kit_bom_json: str | None = None
    kit_bom_csv: str | None = None
    assembly_bundle: AssemblyExportBundle | None = None
    assembly_manifest_json: str | None = None
    drawings: ManufacturingDrawingPackage | None = None
    drawings_json: str | None = None
    drawing_svgs: Mapping[str, str] = Field(default_factory=dict)
    spec_sheet: HardwareSpecSheet | None = None
    spec_sheet_json: str | None = None
    spec_sheet_markdown: str | None = None
    spec_sheet_zip_bytes: bytes | None = None
    hand_calc_report: HandCalcReport | None = None
    kit_zip_bytes: bytes = b""
    disclosure_ko: str = COMBAT_EXCLUSION_REASON_KO
    refusal_ko: str = COMBAT_SAFETY_REFUSAL_KO

    @property
    def has_excluded_combat_parts(self) -> bool:
        return self.manifest.has_excluded_combat_parts


class ExporterAuditCheck(_Strict):
    """Single channel check produced by `audit_all_exporters_block_combat`."""

    channel: str = Field(min_length=1, max_length=80)
    passed: bool
    leaked_tokens: tuple[str, ...] = ()
    detail: str = Field(min_length=1, max_length=600)


class ExporterCombatAuditReport(_Strict):
    """Aggregate report from `audit_all_exporters_block_combat`."""

    schema_version: str = COMBAT_EXPORT_GUARD_SCHEMA_VERSION
    all_passed: bool
    checks: tuple[ExporterAuditCheck, ...]
    tested_combat_part_ids: tuple[str, ...]
    tested_combat_instance_ids: tuple[str, ...]
    zero_bypass_verified: bool
    reason_ko: str = COMBAT_EXCLUSION_REASON_KO


# ---------------------------------------------------------------------------
# Combat classification helpers (defense-in-depth, fail-closed)
# ---------------------------------------------------------------------------



def _to_base_partdef(part: PartDef) -> PartDef:
    """Convert a `PolicyPartDef` (or any `PartDef` subclass) to plain `PartDef` for canonical_order/project_hash."""
    if type(part) is PartDef:
        return part
    data = {name: getattr(part, name) for name in PartDef.model_fields}
    return PartDef.model_construct(**data)


def _canonical_project_for_hashing(project: Project) -> tuple[Project, str]:
    """Compute canonical `project_hash` even when `project.design.parts` contains `PolicyPartDef` instances."""
    if all(type(p) is PartDef for p in project.design.parts):
        ordered = canonical_order(project)
        return ordered, project_hash(ordered)
    base_parts = tuple(_to_base_partdef(p) for p in project.design.parts)
    base_design = project.design.model_copy(update={"parts": base_parts})
    base_project = project.model_copy(update={"design": base_design})
    ordered_base = canonical_order(base_project)
    return ordered_base, project_hash(ordered_base)


def _has_combat_markers(part: PartDef | Any) -> tuple[bool, PartCategory]:
    """Return `(is_combat, category)` combining `export_policy` + spec/param/role defense-in-depth."""
    category = infer_part_category(part)
    if category in COMBAT_PART_CATEGORIES:
        return True, category

    part_id = str(getattr(part, "id", "") or "")
    part_name = str(getattr(part, "name", "") or "")
    if has_real_weapon_designation(part_id, part_name):
        return True, category

    combined_label = f"{part_id} {part_name}"
    for pattern, combat_cat in _COMBAT_NAME_EXTRA_PATTERNS:
        if pattern.search(combined_label):
            return True, combat_cat

    raw_policy = getattr(part, "export_policy", None)
    if raw_policy is not None:
        policy_val = raw_policy.value if hasattr(raw_policy, "value") else str(raw_policy)
        if policy_val == ExportPolicy.GAME_ONLY.value:
            return True, category

    role = getattr(part, "role", None)
    role_val = role.value if isinstance(role, PartRole) else (str(role) if role is not None else "")
    if role_val.casefold() in _COMBAT_ROLE_STRINGS:
        inferred_cat = (
            PartCategory.ARMOR_PLATE
            if "armor" in role_val.casefold() or "armour" in role_val.casefold()
            else PartCategory.PROJECTILE
            if "projectile" in role_val.casefold()
            else PartCategory.LAUNCHER
        )
        return True, inferred_cat

    for sp in getattr(part, "specs", ()) or ():
        name = str(getattr(sp, "name", "") or "")
        if name in _COMBAT_SPEC_AND_PARAM_NAMES:
            cat = PartCategory.ARMOR_PLATE if "armor" in name or "armour" in name else PartCategory.LAUNCHER
            return True, cat

    for param in getattr(part, "parameters", ()) or ():
        name = str(getattr(param, "name", "") or "")
        if name in _COMBAT_SPEC_AND_PARAM_NAMES:
            cat = PartCategory.ARMOR_PLATE if "armor" in name or "armour" in name else PartCategory.LAUNCHER
            return True, cat

    return False, category


def classify_part_for_combat_guard(
    part: PartDef | Any,
    *,
    target: ExportTarget = ExportTarget.ALL,
) -> tuple[bool, PartExportEligibility, PartCategory]:
    """Evaluate `part` through the shared `kinetra_core.export_policy` gate plus combat defense-in-depth.

    Returns `(is_combat_blocked, eligibility, effective_category)`.
    """
    eligibility = evaluate_part_export_policy(
        part,
        target=target,
        require_shape_for_cad=False,
    )
    marker_combat, marker_cat = _has_combat_markers(part)
    is_combat = (
        eligibility.is_combat_part
        or eligibility.denial_code in _COMBAT_DENIAL_CODES
        or eligibility.policy is ExportPolicy.GAME_ONLY
        or marker_combat
    )
    effective_category = marker_cat if marker_cat in COMBAT_PART_CATEGORIES else eligibility.category
    return is_combat, eligibility, effective_category


def _category_label_ko(cat: PartCategory) -> str:
    return _CATEGORY_LABEL_KO.get(cat, "대결 전용 부품")


def _build_public_notice(
    excluded_entries: Sequence[ExcludedCombatEntry],
    *,
    removed_joint_count: int,
    removed_hand_calc_count: int,
    closed_loop_redacted: bool,
) -> PublicCombatExclusionNotice:
    excluded_instance_count = sum(len(e.instance_ids) for e in excluded_entries)
    cats_ko = tuple(sorted({_category_label_ko(e.category) for e in excluded_entries}))
    lines: list[str] = []
    if excluded_entries:
        lines.append(COMBAT_EXCLUSION_REASON_KO)
        lines.append(COMBAT_SAFETY_REFUSAL_KO)
        cat_text = ", ".join(cats_ko)
        lines.append(
            f"제외 요약: 대결 부품 정의 {len(excluded_entries)}종(인스턴스 {excluded_instance_count}개, "
            f"범주: {cat_text})을 실물 내보내기에서 제외했습니다."
        )
        if removed_joint_count > 0:
            lines.append(f"대결 부품에 연결된 결합부 {removed_joint_count}건도 함께 제외했습니다.")
        if removed_hand_calc_count > 0:
            lines.append(f"수계산 절에서 대결 부품 결합부 항목 {removed_hand_calc_count}건을 제외했습니다.")
        if closed_loop_redacted:
            lines.append(
                "폐루프 질량 판정 표에 대결 부품 참조가 포함되어 실물 사양서에서 제외했습니다(안전선)."
            )
    return PublicCombatExclusionNotice(
        reason_ko=COMBAT_EXCLUSION_REASON_KO,
        refusal_ko=COMBAT_SAFETY_REFUSAL_KO,
        excluded_part_count=len(excluded_entries),
        excluded_instance_count=excluded_instance_count,
        excluded_joint_count=removed_joint_count,
        excluded_hand_calc_count=removed_hand_calc_count,
        excluded_categories_ko=cats_ko,
        closed_loop_redacted=closed_loop_redacted,
        disclosure_lines_ko=tuple(lines),
    )


def _strip_hand_calc_report(
    report: HandCalcReport | None,
    *,
    removed_joint_ids: frozenset[str],
    combat_tokens: frozenset[str],
) -> tuple[HandCalcReport | None, tuple[str, ...]]:
    """Remove any hand-calculation rows tied to combat joints or referencing combat part/instance tokens."""
    if report is None:
        return None, ()

    kept = []
    removed: list[str] = []
    token_patterns = tuple(_token_regex(tok) for tok in sorted(combat_tokens) if tok)

    for row in report.results:
        row_matches_combat = row.joint_id in removed_joint_ids
        if not row_matches_combat and token_patterns:
            haystack = " ".join(
                part
                for part in (
                    row.joint_id,
                    row.component_label or "",
                    row.material_id,
                    row.material_name,
                )
                if part
            )
            if any(pat.search(haystack) for pat in token_patterns):
                row_matches_combat = True
        if row_matches_combat:
            removed.append(row.joint_id)
        else:
            kept.append(row)

    removed_sorted = tuple(sorted(set(removed)))
    if not removed_sorted:
        return report, ()
    if not kept:
        return None, removed_sorted

    n_within = sum(1 for r in kept if r.status is HandCalcStatus.WITHIN_ALLOWABLE)
    n_exceed = sum(1 for r in kept if r.status is HandCalcStatus.EXCEEDS_ALLOWABLE)
    agg_status = HandCalcStatus.EXCEEDS_ALLOWABLE if n_exceed > 0 else HandCalcStatus.WITHIN_ALLOWABLE
    agg_label = kept[0].status_label
    for r in kept:
        if r.status is agg_status:
            agg_label = r.status_label
            break

    labels = tuple(dict.fromkeys((*report.labels, COMBAT_EXCLUSION_REASON_KO)))
    filtered = report.model_copy(
        update={
            "results": tuple(kept),
            "n_within_allowable": n_within,
            "n_exceeds_allowable": n_exceed,
            "status": agg_status,
            "status_label": agg_label,
            "labels": labels,
        }
    )
    return filtered, removed_sorted


def _strip_closed_loop_summary(
    closed_loop: ClosedLoopVerdictRef | None,
    *,
    has_combat_parts: bool,
    combat_tokens: frozenset[str],
) -> tuple[ClosedLoopVerdictRef | None, bool]:
    """Ensure combat part mass, dimensions, or IDs never leak through the closed-loop verdict table.

    When a project contains combat parts, any closed-loop verdict summary computed on the unstripped
    project (or mentioning any combat part/instance ID) cannot be exported into the physical hardware
    spec sheet because its `before_mass_kg`/`after_mass_kg` or text could reflect combat parts.
    """
    if closed_loop is None:
        return None, False
    if has_combat_parts:
        return None, True
    if combat_tokens:
        haystack = " ".join(
            s
            for s in (
                closed_loop.before_verdict_label,
                closed_loop.after_verdict_label,
                closed_loop.source_ref,
                closed_loop.note or "",
            )
            if s
        )
        for tok in combat_tokens:
            if tok and _token_regex(tok).search(haystack):
                return None, True
    return closed_loop, False


def _token_regex(token: str) -> re.Pattern[str]:
    """Boundary-aware regex for detecting leaked combat part/instance IDs in text artifacts."""
    escaped = re.escape(token)
    return re.compile(rf"(?<![A-Za-z0-9_-]){escaped}(?![A-Za-z0-9_-])", re.IGNORECASE)


def scan_text_for_leaked_tokens(text: str, forbidden_tokens: Sequence[str]) -> tuple[str, ...]:
    """Return sorted forbidden tokens found in `text` (empty tuple = zero leakage)."""
    leaked: list[str] = []
    for tok in sorted(set(t for t in forbidden_tokens if t)):
        if _token_regex(tok).search(text):
            leaked.append(tok)
    return tuple(leaked)


def scan_bytes_for_leaked_tokens(raw: bytes, forbidden_tokens: Sequence[str]) -> tuple[str, ...]:
    """Decode `raw` permissively (UTF-8 / Latin-1) and scan for any forbidden combat tokens."""
    text = raw.decode("utf-8", errors="ignore")
    leaked = set(scan_text_for_leaked_tokens(text, forbidden_tokens))
    latin = raw.decode("latin-1", errors="ignore")
    if latin != text:
        leaked.update(scan_text_for_leaked_tokens(latin, forbidden_tokens))
    return tuple(sorted(leaked))


def _inject_combat_disclosure_markdown(markdown: str, notice: PublicCombatExclusionNotice) -> str:
    """Append the mandatory Korean safety-line disclosure section to spec-sheet Markdown (zero combat IDs)."""
    if notice.excluded_part_count <= 0:
        return markdown
    section_lines = [
        "",
        "## 9. 대결 모드 안전선 제외 고지 (Combat Safety-Line Exclusion Notice)",
        "",
        f"> **{notice.reason_ko}**",
        "",
        f"- {notice.refusal_ko}",
        f"- 제외된 대결 부품 정의 수: {notice.excluded_part_count}종 "
        f"(인스턴스 {notice.excluded_instance_count}개, 범주: {', '.join(notice.excluded_categories_ko)})",
        f"- 제외된 대결 연결 결합부 수: {notice.excluded_joint_count}건",
    ]
    if notice.excluded_hand_calc_count > 0:
        section_lines.append(f"- 수계산 절에서 제외된 항목 수: {notice.excluded_hand_calc_count}건")
    if notice.closed_loop_redacted:
        section_lines.append(
            "- 폐루프 질량 판정 표: 대결 부품이 포함된 프로젝트의 폐루프 수치는 안전선 정책에 따라 실물 사양서에서 제외했습니다."
        )
    section_lines.append(
        "- 본 사양서의 BOM, 치수, 질량, 배선, 제작 도면, 수계산, 폐루프 표에는 대결 부품의 ID·치수·형상이 전혀 포함되지 않습니다."
    )
    return markdown.rstrip("\n") + "\n" + "\n".join(section_lines) + "\n"


def _build_deterministic_zip(entries: Mapping[str, bytes]) -> bytes:
    """Create a deterministic ZIP archive with sorted member names and fixed timestamps."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, mode="w", compression=zipfile.ZIP_DEFLATED) as zf:
        for arcname in sorted(entries.keys()):
            info = zipfile.ZipInfo(filename=arcname, date_time=_ZIP_FIXED_DATE_TIME)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            zf.writestr(info, entries[arcname])
    return buf.getvalue()


def _sanitize_bom_report_for_zero_combat_ids(
    report: BomReport,
    notice: PublicCombatExclusionNotice,
) -> tuple[str, str]:
    """Serialize `BomReport` to JSON and CSV with zero combat part IDs while keeping Korean disclosure."""
    raw_json = bom_to_json(report)
    raw_csv = bom_to_csv(report)
    if notice.excluded_part_count <= 0:
        return raw_json, raw_csv

    payload = json.loads(raw_json)
    payload["combat_exclusion_notice"] = notice.model_dump(mode="json")
    clean_json = json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    clean_csv = raw_csv.rstrip("\n") + f"\n# {notice.reason_ko}\n"
    return clean_json, clean_csv


# ---------------------------------------------------------------------------
# CombatExportGuard — Unified Physical Export Guard (zero bypass parameters)
# ---------------------------------------------------------------------------


class CombatExportGuard:
    """Unified safety-line guard for ALL physical hardware export paths (CB-07b, #330).

    Enforces `docs/process/combat-safety-line.md` §1 item 5, §2.2 #5, §2.3, and §3 across:
    - single-part CAD STEP / STL (`export_part_step`, `export_part_stl`, `export_part_cad`)
    - hardware BOM (`export_bom`, `export_kit_bom`)
    - whole-assembly STEP, placement manifest, and CAD ZIP (`export_assembly_step`, `export_assembly_bundle`)
    - 2D manufacturing drawings (`export_drawings`)
    - hardware specification sheet (`export_spec_sheet`)
    - unified physical kit export bundle (`export_bundle` / `guard_export_bundle`)

    NO bypass, override, role, clearance, or disable flag exists on this class or any of its methods.
    """

    def __init__(self, *, mode: GuardMode = GuardMode.STRIP) -> None:
        self._mode = mode if isinstance(mode, GuardMode) else GuardMode(str(mode))

    @property
    def mode(self) -> GuardMode:
        return self._mode

    # --- Single-part guard -------------------------------------------------

    def require_exportable_part(
        self,
        part: PartDef | Any,
        *,
        channel: ExportChannel = ExportChannel.CAD_STEP,
    ) -> PartExportEligibility:
        """Verify a single `PartDef` is not a combat/game-only part; raise `CombatExportBlockedError` if blocked."""
        target = (
            ExportTarget.CAD_STEP
            if channel is ExportChannel.CAD_STEP
            else ExportTarget.CAD_STL
            if channel is ExportChannel.CAD_STL
            else ExportTarget.ALL
        )
        is_combat, eligibility, effective_cat = classify_part_for_combat_guard(part, target=target)
        if is_combat:
            raise CombatExportBlockedError(
                f"part {eligibility.part_id!r} (category={effective_cat.value!r}, "
                f"export_policy={eligibility.policy.value!r}) cannot be exported to {channel.value}",
                channel=channel,
                blocked_part_ids=(eligibility.part_id,),
            )
        if not eligibility.allowed:
            raise CombatExportBlockedError(
                f"part {eligibility.part_id!r} denied for {channel.value}: {eligibility.reason}",
                channel=channel,
                blocked_part_ids=(eligibility.part_id,),
                reason_ko=eligibility.reason,
            )
        return eligibility

    def export_part_step(
        self,
        part: PartDef,
        parameters: Mapping[str, Quantity] | None = None,
        *,
        schema: StepSchema | str = StepSchema.AP214,
        write_pcurves: bool = True,
        timestamp: str = DEFAULT_STEP_TIMESTAMP,
    ) -> StepExportResult:
        """Guarded single-part STEP export: always rejects combat/game_only parts with `CombatExportBlockedError`."""
        self.require_exportable_part(part, channel=ExportChannel.CAD_STEP)
        return export_part_step(
            part,
            parameters,
            schema=schema,
            write_pcurves=write_pcurves,
            timestamp=timestamp,
            check_policy=True,
        )

    def export_part_stl(
        self,
        part: PartDef,
        parameters: Mapping[str, Quantity] | None = None,
        *,
        fmt: StlFormat | str = StlFormat.BINARY,
        linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
        angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    ) -> StlExportResult:
        """Guarded single-part STL export: always rejects combat/game_only parts with `CombatExportBlockedError`."""
        self.require_exportable_part(part, channel=ExportChannel.CAD_STL)
        return export_part_stl(
            part,
            parameters,
            fmt=fmt,
            linear_deflection_mm=linear_deflection_mm,
            angular_deflection_rad=angular_deflection_rad,
            check_policy=True,
        )

    def export_part_cad(
        self,
        part: PartDef,
        parameters: Mapping[str, Quantity] | None = None,
        *,
        step_schema: StepSchema | str = StepSchema.AP214,
        stl_fmt: StlFormat | str = StlFormat.BINARY,
        linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
        angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
        write_pcurves: bool = True,
        timestamp: str = DEFAULT_STEP_TIMESTAMP,
    ) -> CadExportBundle:
        """Guarded single-part STEP+STL export: always rejects combat/game_only parts."""
        self.require_exportable_part(part, channel=ExportChannel.CAD_STEP)
        return export_part_cad(
            part,
            parameters,
            step_schema=step_schema,
            stl_fmt=stl_fmt,
            linear_deflection_mm=linear_deflection_mm,
            angular_deflection_rad=angular_deflection_rad,
            write_pcurves=write_pcurves,
            timestamp=timestamp,
            check_policy=True,
        )

    # --- Project stripping (canonical, complete, cross-section safe) -------

    def strip_project(
        self,
        project: Project,
        *,
        hand_calc_report: HandCalcReport | None = None,
        closed_loop_summary: ClosedLoopVerdictRef | None = None,
        channel: ExportChannel = ExportChannel.KIT_ZIP,
    ) -> StripProjectResult:
        """Strip every combat (`game_only`) part and all dependent entities from `project`.

        Removes:
        - Combat `PartDef` entries (via `kinetra_core.export_policy.filter_project_exportable_parts`
          plus combat defense-in-depth markers).
        - Every `Instance` referencing a combat part.
        - Every `Joint` whose `a` or `b` endpoint touches a removed combat instance.
        - Every `Actuator` attached to a removed combat instance, joint, or supply.
        - Every `ControlSchedule` entry referencing a removed actuator or combat separator instance.
        - Every `Assumption` binding targeting a removed combat part or instance.
        - Every `HandCalcResult` row whose `joint_id` or label touches a removed combat joint/part.
        - Any `ClosedLoopVerdictRef` computed on a combat-containing project or naming a combat part.

        If `self.mode is GuardMode.BLOCK` and any combat part is present, raises `CombatExportBlockedError`.
        """
        require_complete(project, BlockedOperation.COMPILE)
        # Preserve original PartDef / PolicyPartDef metadata (export_policy, category) before canonicalizing.
        orig_parts_by_id = {p.id: p for p in project.design.parts}

        # Route through the shared HW-02a policy gate on the original project first (retains PolicyPartDef attrs).
        _, filter_result = filter_project_exportable_parts(
            project,
            target=ExportTarget.ALL,
            require_shape_for_cad=False,
        )
        eligibility_by_part = {d.part_id: d for d in filter_result.decisions}

        ordered, source_hash = _canonical_project_for_hashing(project)
        design = ordered.design

        combat_part_ids: set[str] = set()
        combat_meta: dict[str, tuple[PartDef, PartExportEligibility, PartCategory]] = {}

        for pid in sorted(orig_parts_by_id):
            orig_part = orig_parts_by_id[pid]
            is_combat, elig, eff_cat = classify_part_for_combat_guard(orig_part, target=ExportTarget.ALL)
            gate_elig = eligibility_by_part.get(pid, elig)
            if is_combat or gate_elig.is_combat_part or gate_elig.denial_code in _COMBAT_DENIAL_CODES:
                combat_part_ids.add(pid)
                combat_meta[pid] = (orig_part, gate_elig, eff_cat)

        # 1. Partition instances
        removed_instance_ids: set[str] = set()
        instances_by_combat_part: dict[str, list[str]] = {pid: [] for pid in combat_part_ids}
        safe_instances = []
        for inst in design.instances:
            if inst.part in combat_part_ids:
                removed_instance_ids.add(inst.id)
                instances_by_combat_part[inst.part].append(inst.id)
            else:
                safe_instances.append(inst)

        # 2. Partition joints touching any removed combat instance
        removed_joint_ids: set[str] = set()
        joints_by_combat_part: dict[str, set[str]] = {pid: set() for pid in combat_part_ids}
        inst_to_part = {inst.id: inst.part for inst in design.instances}
        safe_joints = []
        for joint in design.joints:
            a_removed = joint.a.instance in removed_instance_ids
            b_removed = joint.b.instance in removed_instance_ids
            if a_removed or b_removed:
                removed_joint_ids.add(joint.id)
                if a_removed:
                    joints_by_combat_part[inst_to_part[joint.a.instance]].add(joint.id)
                if b_removed:
                    joints_by_combat_part[inst_to_part[joint.b.instance]].add(joint.id)
            else:
                safe_joints.append(joint)

        # 3. Partition actuators touching any removed instance, joint, or supply
        removed_actuator_ids: set[str] = set()
        actuators_by_combat_part: dict[str, set[str]] = {pid: set() for pid in combat_part_ids}
        safe_actuators = []
        for act in design.actuators:
            inst_bad = act.instance in removed_instance_ids
            joint_bad = act.joint in removed_joint_ids
            supply_bad = act.supply is not None and act.supply in removed_instance_ids
            if inst_bad or joint_bad or supply_bad:
                removed_actuator_ids.add(act.id)
                if inst_bad:
                    actuators_by_combat_part[inst_to_part[act.instance]].add(act.id)
                if supply_bad and act.supply is not None:
                    actuators_by_combat_part[inst_to_part[act.supply]].add(act.id)
            else:
                safe_actuators.append(act)

        # 4. Partition schedule entries referencing removed actuators or combat separator instances
        removed_schedule_ids: list[str] = []
        safe_schedule_entries = []
        for entry in design.schedule.entries:
            if entry.type == "actuate" and entry.actuator in removed_actuator_ids:
                removed_schedule_ids.append(entry.id)
            elif entry.type == "separate" and entry.separator in removed_instance_ids:
                removed_schedule_ids.append(entry.id)
            else:
                safe_schedule_entries.append(entry)

        # 5. Keep only non-combat parts (and keep materials used by safe instances or world terrain props)
        safe_parts = tuple(p for p in design.parts if p.id not in combat_part_ids)

        # 6. Partition assumption bindings targeting combat parts or instances
        removed_assumption_keys: list[str] = []
        safe_assumptions = []
        for assumption in ordered.assumptions.assumptions:
            binding = assumption.binding
            drop = False
            if isinstance(binding, InstanceParameterBinding) and binding.instance in removed_instance_ids:
                drop = True
            elif isinstance(binding, PartSpecBinding) and binding.part in combat_part_ids:
                drop = True
            elif isinstance(binding, MaterialPropertyBinding):
                drop = False
            if drop:
                removed_assumption_keys.append(assumption.key)
            else:
                safe_assumptions.append(assumption)

        safe_design = DesignSpec(
            materials=design.materials,
            parts=safe_parts,
            instances=tuple(safe_instances),
            joints=tuple(safe_joints),
            actuators=tuple(safe_actuators),
            schedule=design.schedule.model_copy(update={"entries": tuple(safe_schedule_entries)}),
        )
        safe_project = canonical_order(
            Project(
                design=safe_design,
                world=ordered.world,
                assumptions=AssumptionTable(assumptions=tuple(safe_assumptions)),
            )
        )
        safe_hash = project_hash(safe_project)

        # 7. Strip hand-calc report and closed-loop summary
        combat_tokens = frozenset(combat_part_ids | removed_instance_ids | removed_joint_ids | removed_actuator_ids)
        safe_hand_calc, removed_hc_joints = _strip_hand_calc_report(
            hand_calc_report,
            removed_joint_ids=frozenset(removed_joint_ids),
            combat_tokens=combat_tokens,
        )
        safe_closed_loop, cl_redacted = _strip_closed_loop_summary(
            closed_loop_summary,
            has_combat_parts=bool(combat_part_ids),
            combat_tokens=combat_tokens,
        )

        # 8. Build deterministic exclusion manifest + sanitized public disclosure
        excluded_entries: list[ExcludedCombatEntry] = []
        for pid in sorted(combat_part_ids):
            part_obj, elig, eff_cat = combat_meta[pid]
            denial_code = elig.denial_code or ExportDenialCode.COMBAT_SAFETY_LINE
            excluded_entries.append(
                ExcludedCombatEntry(
                    part_id=pid,
                    part_name=part_obj.name,
                    category=eff_cat,
                    category_label_ko=_category_label_ko(eff_cat),
                    policy=elig.policy,
                    denial_code=denial_code,
                    instance_ids=tuple(sorted(instances_by_combat_part[pid])),
                    removed_joint_ids=tuple(sorted(joints_by_combat_part[pid])),
                    removed_actuator_ids=tuple(sorted(actuators_by_combat_part[pid])),
                    reason_ko=COMBAT_EXCLUSION_REASON_KO,
                )
            )

        public_notice = _build_public_notice(
            excluded_entries,
            removed_joint_count=len(removed_joint_ids),
            removed_hand_calc_count=len(removed_hc_joints),
            closed_loop_redacted=cl_redacted,
        )

        manifest = CombatExclusionManifest(
            source_project_hash=source_hash,
            safe_project_hash=safe_hash,
            mode=self._mode,
            has_excluded_combat_parts=bool(excluded_entries),
            excluded_entries=tuple(excluded_entries),
            removed_joint_ids=tuple(sorted(removed_joint_ids)),
            removed_actuator_ids=tuple(sorted(removed_actuator_ids)),
            removed_schedule_entry_ids=tuple(sorted(removed_schedule_ids)),
            removed_assumption_keys=tuple(sorted(removed_assumption_keys)),
            removed_hand_calc_joint_ids=removed_hc_joints,
            closed_loop_redacted=cl_redacted,
            safe_part_ids=tuple(p.id for p in safe_project.design.parts),
            safe_instance_ids=tuple(i.id for i in safe_project.design.instances),
            public_notice=public_notice,
        )

        if self._mode is GuardMode.BLOCK and excluded_entries:
            raise CombatExportBlockedError(
                f"project contains {len(excluded_entries)} combat part(s): {', '.join(manifest.excluded_part_ids)}",
                channel=channel,
                blocked_part_ids=manifest.excluded_part_ids,
                manifest=manifest,
            )

        return StripProjectResult(
            safe_project=safe_project,
            manifest=manifest,
            safe_hand_calc_report=safe_hand_calc,
            safe_closed_loop_summary=safe_closed_loop,
        )

    # --- Channel-specific guarded exporters --------------------------------

    def export_bom(
        self,
        project: Project,
        *,
        price_quotes: Sequence[PriceQuote] = (),
        visual_meshes: Sequence[VisualMeshRef | Any] = (),
        cache: PartCache | None = None,
        library_dir: Path | None = None,
    ) -> tuple[BomReport, CombatExclusionManifest]:
        """Guarded HW-01a BOM export with zero combat part IDs in output."""
        stripped = self.strip_project(project, channel=ExportChannel.BOM)
        blocked_ids = set(stripped.manifest.excluded_part_ids)
        safe_quotes = tuple(q for q in price_quotes if q.part_id not in blocked_ids)
        report = generate_bom(
            stripped.safe_project,
            price_quotes=safe_quotes,
            visual_meshes=visual_meshes,
            cache=cache,
            library_dir=library_dir,
        )
        return report, stripped.manifest

    def export_kit_bom(
        self,
        project: Project,
        *,
        quotes: Sequence[CostQuote] = (),
        include_fastener_estimates: bool = True,
        include_sensor_inference: bool = True,
        cache: PartCache | None = None,
        library_dir: Path | None = None,
    ) -> tuple[KitBom, CombatExclusionManifest]:
        """Guarded K-01 kit BOM export with zero combat part IDs in output."""
        stripped = self.strip_project(project, channel=ExportChannel.KIT_BOM)
        blocked_ids = set(stripped.manifest.excluded_part_ids)
        safe_quotes = tuple(q for q in quotes if q.target_id not in blocked_ids)
        kit_bom = extract_kit_bom(
            stripped.safe_project,
            quotes=safe_quotes,
            include_fastener_estimates=include_fastener_estimates,
            include_sensor_inference=include_sensor_inference,
            cache=cache,
            library_dir=library_dir,
        )
        return kit_bom, stripped.manifest

    def export_assembly_step(
        self,
        project: Project,
        *,
        assembly_name: str = "kinetra-assembly",
        schema: StepSchema | str = StepSchema.AP214,
        mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
        write_pcurves: bool = True,
        timestamp: str = DEFAULT_STEP_TIMESTAMP,
    ) -> tuple[AssemblyStepResult, CombatExclusionManifest]:
        """Guarded whole-assembly STEP export: strips combat parts first; blocks if zero safe instances remain."""
        stripped = self.strip_project(project, channel=ExportChannel.ASSEMBLY_STEP)
        if not stripped.safe_project.design.instances:
            raise CombatExportBlockedError(
                "no exportable non-combat instances remain for assembly STEP export",
                channel=ExportChannel.ASSEMBLY_STEP,
                blocked_part_ids=stripped.manifest.excluded_part_ids,
                manifest=stripped.manifest,
            )
        step_res = export_assembly_step(
            stripped.safe_project,
            assembly_name=assembly_name,
            schema=schema,
            mode=mode,
            write_pcurves=write_pcurves,
            timestamp=timestamp,
            check_policy=True,
        )
        return step_res, stripped.manifest

    def export_assembly_bundle(
        self,
        project: Project,
        *,
        assembly_name: str = "kinetra-assembly",
        step_schema: StepSchema | str = StepSchema.AP214,
        step_mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
        include_stl: bool = True,
        stl_fmt: StlFormat | str = StlFormat.BINARY,
        linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
        angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
        write_pcurves: bool = True,
        timestamp: str = DEFAULT_STEP_TIMESTAMP,
        cache: PartCache | None = None,
    ) -> tuple[AssemblyExportBundle, CombatExclusionManifest]:
        """Guarded whole-assembly CAD bundle (STEP, STL, manifest JSON, ZIP) with zero combat leakage."""
        stripped = self.strip_project(project, channel=ExportChannel.ASSEMBLY_ZIP)
        if not stripped.safe_project.design.instances:
            raise CombatExportBlockedError(
                "no exportable non-combat instances remain for assembly CAD bundle export",
                channel=ExportChannel.ASSEMBLY_ZIP,
                blocked_part_ids=stripped.manifest.excluded_part_ids,
                manifest=stripped.manifest,
            )
        bundle = export_assembly_bundle(
            stripped.safe_project,
            assembly_name=assembly_name,
            step_schema=step_schema,
            step_mode=step_mode,
            include_stl=include_stl,
            stl_fmt=stl_fmt,
            linear_deflection_mm=linear_deflection_mm,
            angular_deflection_rad=angular_deflection_rad,
            write_pcurves=write_pcurves,
            timestamp=timestamp,
            check_policy=True,
            cache=cache,
        )
        return bundle, stripped.manifest

    def export_drawings(
        self,
        project: Project,
        *,
        tolerance_class: Iso2768Class = Iso2768Class.M,
        joint_bolt_overrides: Sequence[JointBoltOverride] = (),
        hand_calc_report: HandCalcReport | None = None,
        cache: PartCache | None = None,
        library_dir: Path | None = None,
    ) -> tuple[ManufacturingDrawingPackage, CombatExclusionManifest]:
        """Guarded 2D manufacturing drawings & fastener schedule export."""
        stripped = self.strip_project(
            project,
            hand_calc_report=hand_calc_report,
            channel=ExportChannel.DRAWINGS,
        )
        removed_joints = set(stripped.manifest.removed_joint_ids)
        safe_overrides = tuple(ov for ov in joint_bolt_overrides if ov.joint_id not in removed_joints)
        pkg = generate_drawing_package(
            stripped.safe_project,
            tolerance_class=tolerance_class,
            joint_bolt_overrides=safe_overrides,
            hand_calc_report=stripped.safe_hand_calc_report,
            cache=cache,
            library_dir=library_dir,
        )
        return pkg, stripped.manifest

    def export_spec_sheet(
        self,
        project: Project,
        *,
        quotes: Sequence[CostQuote] = (),
        fuse_margin: float = FUSE_MARGIN,
        voltage_drop_limit_fraction: float = VOLTAGE_DROP_LIMIT_FRACTION,
        tolerance_class: Iso2768Class = Iso2768Class.M,
        joint_bolt_overrides: Sequence[JointBoltOverride] = (),
        hand_calc_report: HandCalcReport | None = None,
        closed_loop_summary: ClosedLoopVerdictRef | None = None,
        ambient_temp_min_c: float | None = None,
        ambient_temp_max_c: float | None = None,
        ip_rating: str | None = None,
        cache: PartCache | None = None,
        library_dir: Path | None = None,
    ) -> tuple[HardwareSpecSheet, str, CombatExclusionManifest]:
        """Guarded HW-05 hardware spec sheet export.

        Returns `(spec_sheet, markdown_with_disclosure, manifest)`.
        Combat part dimensions, geometry, joint loads, and IDs are stripped from every section:
        envelope, mass, closed-loop verdict table, power/thermal, pinouts, BOM, drawings, hand-calc,
        and V5 cited provenance.
        """
        stripped = self.strip_project(
            project,
            hand_calc_report=hand_calc_report,
            closed_loop_summary=closed_loop_summary,
            channel=ExportChannel.SPEC_SHEET,
        )
        blocked_ids = set(stripped.manifest.excluded_part_ids)
        removed_joints = set(stripped.manifest.removed_joint_ids)
        safe_quotes = tuple(q for q in quotes if q.target_id not in blocked_ids)
        safe_overrides = tuple(ov for ov in joint_bolt_overrides if ov.joint_id not in removed_joints)

        sheet = generate_hardware_spec_sheet(
            stripped.safe_project,
            quotes=safe_quotes,
            fuse_margin=fuse_margin,
            voltage_drop_limit_fraction=voltage_drop_limit_fraction,
            tolerance_class=tolerance_class,
            joint_bolt_overrides=safe_overrides,
            hand_calc_report=stripped.safe_hand_calc_report,
            closed_loop_summary=stripped.safe_closed_loop_summary,
            ambient_temp_min_c=ambient_temp_min_c,
            ambient_temp_max_c=ambient_temp_max_c,
            ip_rating=ip_rating,
            cache=cache,
            library_dir=library_dir,
        )
        if stripped.manifest.has_excluded_combat_parts:
            sheet = sheet.model_copy(
                update={
                    "disclaimer_labels": tuple(
                        dict.fromkeys((*sheet.disclaimer_labels, COMBAT_EXCLUSION_REASON_KO))
                    ),
                }
            )
        markdown = _inject_combat_disclosure_markdown(
            spec_sheet_to_markdown(sheet),
            stripped.manifest.public_notice,
        )
        return sheet, markdown, stripped.manifest

    # --- Unified physical export bundle ------------------------------------

    def export_bundle(
        self,
        project: Project,
        *,
        assembly_name: str = "kinetra-assembly",
        include_bom: bool = True,
        include_cad: bool = True,
        include_stl: bool = True,
        include_drawings: bool = True,
        include_spec_sheet: bool = True,
        step_schema: StepSchema | str = StepSchema.AP214,
        step_mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
        stl_fmt: StlFormat | str = StlFormat.BINARY,
        linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
        angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
        write_pcurves: bool = True,
        timestamp: str = DEFAULT_STEP_TIMESTAMP,
        price_quotes: Sequence[PriceQuote] = (),
        cost_quotes: Sequence[CostQuote] = (),
        visual_meshes: Sequence[VisualMeshRef | Any] = (),
        tolerance_class: Iso2768Class = Iso2768Class.M,
        joint_bolt_overrides: Sequence[JointBoltOverride] = (),
        hand_calc_report: HandCalcReport | None = None,
        closed_loop_summary: ClosedLoopVerdictRef | None = None,
        cache: PartCache | None = None,
        library_dir: Path | None = None,
    ) -> GuardedExportBundle:
        """Export a complete, combat-stripped physical hardware bundle + deterministic kit ZIP.

        Post-export self-verification scans EVERY emitted artifact (BOM JSON/CSV, Kit BOM JSON/CSV,
        CAD STEP/STL, assembly manifest, 2D drawings JSON/SVG, spec sheet Markdown/JSON/ZIP, hand-calc,
        and final kit ZIP) and fails closed with `CombatExportBlockedError` if any combat part ID or
        instance ID could ever appear.
        """
        stripped = self.strip_project(
            project,
            hand_calc_report=hand_calc_report,
            closed_loop_summary=closed_loop_summary,
            channel=ExportChannel.KIT_ZIP,
        )
        safe_project = stripped.safe_project
        manifest = stripped.manifest
        notice = manifest.public_notice

        if not safe_project.design.instances and manifest.has_excluded_combat_parts:
            raise CombatExportBlockedError(
                "all parts in the project are combat/game_only parts; no physical platform remains to export",
                channel=ExportChannel.KIT_ZIP,
                blocked_part_ids=manifest.excluded_part_ids,
                manifest=manifest,
            )

        blocked_ids = set(manifest.excluded_part_ids)
        removed_joints = set(manifest.removed_joint_ids)
        safe_price_quotes = tuple(q for q in price_quotes if q.part_id not in blocked_ids)
        safe_cost_quotes = tuple(q for q in cost_quotes if q.target_id not in blocked_ids)
        safe_overrides = tuple(ov for ov in joint_bolt_overrides if ov.joint_id not in removed_joints)

        zip_entries: dict[str, bytes] = {}

        # 1. HW-01a BOM
        bom_report: BomReport | None = None
        bom_json_str: str | None = None
        bom_csv_str: str | None = None
        if include_bom:
            bom_report = generate_bom(
                safe_project,
                price_quotes=safe_price_quotes,
                visual_meshes=visual_meshes,
                cache=cache,
                library_dir=library_dir,
            )
            bom_json_str, bom_csv_str = _sanitize_bom_report_for_zero_combat_ids(bom_report, notice)
            zip_entries["bom/bom-report.json"] = bom_json_str.encode("utf-8")
            zip_entries["bom/bom-report.csv"] = bom_csv_str.encode("utf-8")

        # 2. CAD STEP / STL + Assembly Manifest
        assembly_bundle: AssemblyExportBundle | None = None
        assembly_manifest_json: str | None = None
        if include_cad and safe_project.design.instances:
            assembly_bundle = export_assembly_bundle(
                safe_project,
                assembly_name=assembly_name,
                step_schema=step_schema,
                step_mode=step_mode,
                include_stl=include_stl,
                stl_fmt=stl_fmt,
                linear_deflection_mm=linear_deflection_mm,
                angular_deflection_rad=angular_deflection_rad,
                write_pcurves=write_pcurves,
                timestamp=timestamp,
                check_policy=True,
                cache=cache,
            )
            assembly_manifest_json = assembly_bundle.manifest_json
            zip_entries["cad/assembly.step"] = assembly_bundle.assembly_step.data
            zip_entries["cad/manifest.json"] = assembly_manifest_json.encode("utf-8")
            for arc, raw in sorted(assembly_bundle.part_step_files.items()):
                zip_entries[f"cad/{arc}"] = raw
            for arc, raw in sorted(assembly_bundle.part_stl_files.items()):
                zip_entries[f"cad/{arc}"] = raw

        # 3. Spec Sheet + Kit BOM + Drawings
        spec_sheet: HardwareSpecSheet | None = None
        spec_sheet_json_str: str | None = None
        spec_sheet_md_str: str | None = None
        spec_sheet_zip: bytes | None = None
        kit_bom: KitBom | None = None
        kit_bom_json_str: str | None = None
        kit_bom_csv_str: str | None = None
        drawings: ManufacturingDrawingPackage | None = None
        drawings_json_str: str | None = None
        drawing_svgs: dict[str, str] = {}

        if include_spec_sheet:
            spec_sheet = generate_hardware_spec_sheet(
                safe_project,
                quotes=safe_cost_quotes,
                tolerance_class=tolerance_class,
                joint_bolt_overrides=safe_overrides,
                hand_calc_report=stripped.safe_hand_calc_report,
                closed_loop_summary=stripped.safe_closed_loop_summary,
                cache=cache,
                library_dir=library_dir,
            )
            if manifest.has_excluded_combat_parts:
                spec_sheet = spec_sheet.model_copy(
                    update={
                        "disclaimer_labels": tuple(
                            dict.fromkeys((*spec_sheet.disclaimer_labels, COMBAT_EXCLUSION_REASON_KO))
                        ),
                    }
                )
            spec_sheet_json_str = spec_sheet_to_json(spec_sheet)
            spec_sheet_md_str = _inject_combat_disclosure_markdown(
                spec_sheet_to_markdown(spec_sheet),
                notice,
            )
            spec_sheet_zip = _build_spec_sheet_zip_with_disclosure(
                spec_sheet,
                spec_sheet_md_str,
                notice,
            )
            kit_bom = spec_sheet.bom
            kit_bom_json_str = kit_bom_to_json(kit_bom)
            kit_bom_csv_str = kit_bom_to_csv(kit_bom)
            drawings = spec_sheet.drawings
            drawings_json_str = drawing_package_to_json(drawings)
            if include_drawings:
                drawing_svgs = render_drawing_package_svgs(drawings)

            zip_entries["spec-sheet/hardware-spec.md"] = spec_sheet_md_str.encode("utf-8")
            zip_entries["spec-sheet/hardware-spec.json"] = spec_sheet_json_str.encode("utf-8")
            zip_entries["kit/bom.json"] = kit_bom_json_str.encode("utf-8")
            zip_entries["kit/bom.csv"] = kit_bom_csv_str.encode("utf-8")
            zip_entries["kit/wiring.json"] = wiring_to_json(spec_sheet.wiring).encode("utf-8")
            zip_entries["kit/wiring.csv"] = wiring_to_csv(spec_sheet.wiring).encode("utf-8")
            zip_entries["drawings/drawing-package.json"] = drawings_json_str.encode("utf-8")
            zip_entries["drawings/fastener-schedule.csv"] = fastener_schedule_to_csv(
                drawings.fastener_schedule
            ).encode("utf-8")
            for svg_name, svg_body in sorted(drawing_svgs.items()):
                zip_entries[f"drawings/svg/{svg_name}"] = svg_body.encode("utf-8")
        else:
            if include_bom:
                kit_bom = extract_kit_bom(
                    safe_project,
                    quotes=safe_cost_quotes,
                    cache=cache,
                    library_dir=library_dir,
                )
                kit_bom_json_str = kit_bom_to_json(kit_bom)
                kit_bom_csv_str = kit_bom_to_csv(kit_bom)
                zip_entries["kit/bom.json"] = kit_bom_json_str.encode("utf-8")
                zip_entries["kit/bom.csv"] = kit_bom_csv_str.encode("utf-8")
            if include_drawings:
                drawings = generate_drawing_package(
                    safe_project,
                    tolerance_class=tolerance_class,
                    joint_bolt_overrides=safe_overrides,
                    hand_calc_report=stripped.safe_hand_calc_report,
                    cache=cache,
                    library_dir=library_dir,
                )
                drawings_json_str = drawing_package_to_json(drawings)
                drawing_svgs = render_drawing_package_svgs(drawings)
                zip_entries["drawings/drawing-package.json"] = drawings_json_str.encode("utf-8")
                zip_entries["drawings/fastener-schedule.csv"] = fastener_schedule_to_csv(
                    drawings.fastener_schedule
                ).encode("utf-8")
                for svg_name, svg_body in sorted(drawing_svgs.items()):
                    zip_entries[f"drawings/svg/{svg_name}"] = svg_body.encode("utf-8")

        # 4. Safe Hand-Calc artifact if supplied and non-empty after stripping
        if stripped.safe_hand_calc_report is not None:
            zip_entries["statics/hand-calc.json"] = (
                stripped.safe_hand_calc_report.to_canonical_json() + "\n"
            ).encode("utf-8")

        # 5. Sanitized Korean exclusion disclosure (always included when combat parts were stripped)
        if manifest.has_excluded_combat_parts:
            notice_json = (
                json.dumps(notice.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False)
                + "\n"
            )
            zip_entries[COMBAT_DISCLOSURE_FILENAME] = notice_json.encode("utf-8")

        # 6. Defense-in-depth post-export leakage scan before returning any bytes
        forbidden_tokens = tuple(
            sorted(
                set(manifest.excluded_part_ids)
                | set(manifest.excluded_instance_ids)
                | set(manifest.removed_joint_ids)
                | set(manifest.removed_actuator_ids)
            )
        )
        if forbidden_tokens:
            for arcname, raw in sorted(zip_entries.items()):
                leaked = scan_bytes_for_leaked_tokens(raw, forbidden_tokens)
                if leaked:
                    raise CombatExportBlockedError(
                        f"post-export leakage check detected forbidden combat token(s) {leaked} in {arcname!r}",
                        channel=ExportChannel.KIT_ZIP,
                        blocked_part_ids=manifest.excluded_part_ids,
                        manifest=manifest,
                    )

        kit_zip_bytes = _build_deterministic_zip(zip_entries)

        return GuardedExportBundle(
            manifest=manifest,
            bom_report=bom_report,
            bom_json=bom_json_str,
            bom_csv=bom_csv_str,
            kit_bom=kit_bom,
            kit_bom_json=kit_bom_json_str,
            kit_bom_csv=kit_bom_csv_str,
            assembly_bundle=assembly_bundle,
            assembly_manifest_json=assembly_manifest_json,
            drawings=drawings,
            drawings_json=drawings_json_str,
            drawing_svgs=drawing_svgs,
            spec_sheet=spec_sheet,
            spec_sheet_json=spec_sheet_json_str,
            spec_sheet_markdown=spec_sheet_md_str,
            spec_sheet_zip_bytes=spec_sheet_zip,
            hand_calc_report=stripped.safe_hand_calc_report,
            kit_zip_bytes=kit_zip_bytes,
            disclosure_ko=COMBAT_EXCLUSION_REASON_KO,
            refusal_ko=COMBAT_SAFETY_REFUSAL_KO,
        )


def _build_spec_sheet_zip_with_disclosure(
    spec_sheet: HardwareSpecSheet,
    markdown_with_disclosure: str,
    notice: PublicCombatExclusionNotice,
) -> bytes:
    """Build deterministic spec-sheet ZIP with Korean exclusion disclosure when combat parts were excluded."""
    if notice.excluded_part_count <= 0:
        return spec_sheet_to_zip_bytes(spec_sheet)

    base_zip = spec_sheet_to_zip_bytes(spec_sheet)
    entries: dict[str, bytes] = {}
    with zipfile.ZipFile(io.BytesIO(base_zip), mode="r") as zf:
        for name in zf.namelist():
            entries[name] = zf.read(name)
    entries["hardware-spec.md"] = markdown_with_disclosure.encode("utf-8")
    entries[COMBAT_DISCLOSURE_FILENAME] = (
        json.dumps(notice.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    ).encode("utf-8")
    return _build_deterministic_zip(entries)


# ---------------------------------------------------------------------------
# Functional entrypoint: guard_export_bundle (zero bypass parameters)
# ---------------------------------------------------------------------------


def guard_export_bundle(
    project: Project,
    *,
    mode: GuardMode = GuardMode.STRIP,
    assembly_name: str = "kinetra-assembly",
    include_bom: bool = True,
    include_cad: bool = True,
    include_stl: bool = True,
    include_drawings: bool = True,
    include_spec_sheet: bool = True,
    step_schema: StepSchema | str = StepSchema.AP214,
    step_mode: AssemblyStepMode | str = AssemblyStepMode.COMPOUND,
    stl_fmt: StlFormat | str = StlFormat.BINARY,
    linear_deflection_mm: float = DEFAULT_STL_LINEAR_DEFLECTION_MM,
    angular_deflection_rad: float = DEFAULT_STL_ANGULAR_DEFLECTION_RAD,
    write_pcurves: bool = True,
    timestamp: str = DEFAULT_STEP_TIMESTAMP,
    price_quotes: Sequence[PriceQuote] = (),
    cost_quotes: Sequence[CostQuote] = (),
    visual_meshes: Sequence[VisualMeshRef | Any] = (),
    tolerance_class: Iso2768Class = Iso2768Class.M,
    joint_bolt_overrides: Sequence[JointBoltOverride] = (),
    hand_calc_report: HandCalcReport | None = None,
    closed_loop_summary: ClosedLoopVerdictRef | None = None,
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> GuardedExportBundle:
    """Unified physical export entrypoint enforcing zero combat-part leakage across all channels.

    - `mode=GuardMode.STRIP` (default): strips combat (`game_only`) parts from every export artifact
      (BOM, CAD STEP/STL, assembly manifest, 2D drawings, hardware spec sheet, hand-calc, closed-loop
      table, and kit ZIP) and attaches `"대결 부품은 내보내지 않습니다(안전선)"`.
    - `mode=GuardMode.BLOCK`: raises `CombatExportBlockedError` if any combat part exists in `project`.
    - Zero bypass parameters exist.
    """
    guard = CombatExportGuard(mode=mode)
    return guard.export_bundle(
        project,
        assembly_name=assembly_name,
        include_bom=include_bom,
        include_cad=include_cad,
        include_stl=include_stl,
        include_drawings=include_drawings,
        include_spec_sheet=include_spec_sheet,
        step_schema=step_schema,
        step_mode=step_mode,
        stl_fmt=stl_fmt,
        linear_deflection_mm=linear_deflection_mm,
        angular_deflection_rad=angular_deflection_rad,
        write_pcurves=write_pcurves,
        timestamp=timestamp,
        price_quotes=price_quotes,
        cost_quotes=cost_quotes,
        visual_meshes=visual_meshes,
        tolerance_class=tolerance_class,
        joint_bolt_overrides=joint_bolt_overrides,
        hand_calc_report=hand_calc_report,
        closed_loop_summary=closed_loop_summary,
        cache=cache,
        library_dir=library_dir,
    )


# ---------------------------------------------------------------------------
# Cross-exporter combat-blocking audit (`audit_all_exporters_block_combat`)
# ---------------------------------------------------------------------------


def _build_audit_combat_rover_project() -> tuple[Project, tuple[PartDef, ...]]:
    """Construct a minimal, deterministic rover platform equipped with launcher, projectile, and armor plate.

    Uses zero hardcoded gravity or liquid density literals.
    """
    from kinetra_core import (
        Instance,
        Joint,
        JointKind,
        Material,
        Pose,
        Quaternion,
        SnapRef,
        World,
        WorldPosition,
    )
    from kinetra_core.export_policy import PolicyPartDef

    src = {
        "ref": "CB-07b combat export audit synthetic fixture",
        "locator": "combat_guard.py",
        "declared_by": "cb07b-audit",
    }
    default_src = {
        "ref": "CB-07b combat export audit synthetic fixture",
        "locator": "combat_guard.py",
    }

    alloy = Material.model_validate(
        {
            "id": "al6061-audit",
            "name": "Aluminum 6061-T6 (Audit Fixture)",
            "density": {"value": 2700.0, "unit": "kg/m^3", "badge": "declared", "source": src},
            "yield_strength": {"value": 2.76e8, "unit": "Pa", "badge": "declared", "source": src},
            "elastic_modulus": {"value": 6.89e10, "unit": "Pa", "badge": "declared", "source": src},
            "friction": {"value": 0.4, "unit": "1", "badge": "default", "source": default_src},
        }
    )

    def _box_shape(sx: float, sy: float, sz: float) -> dict[str, Any]:
        return {
            "badge": "declared",
            "source": src,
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

    def _snap(snap_id: str, x: float, y: float, z: float) -> dict[str, Any]:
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
            "source": src,
        }

    chassis = PolicyPartDef.model_validate(
        {
            "id": "rover-chassis",
            "name": "Rover Chassis Platform",
            "export_policy": ExportPolicy.EXPORTABLE,
            "category": PartCategory.STRUCTURE,
            "snap_points": [
                _snap("top_mount", 0.0, 0.0, 0.04),
                _snap("front_mount", 0.15, 0.0, 0.0),
                _snap("rear_mount", -0.15, 0.0, 0.0),
            ],
            "shape": _box_shape(0.30, 0.20, 0.08),
        }
    )

    wheel_hub = PolicyPartDef.model_validate(
        {
            "id": "rover-bumper",
            "name": "Rover Rear Bumper",
            "export_policy": ExportPolicy.EXPORTABLE,
            "category": PartCategory.STRUCTURE,
            "snap_points": [_snap("mount", 0.0, 0.0, 0.0)],
            "shape": _box_shape(0.05, 0.18, 0.05),
        }
    )

    launcher = PolicyPartDef.model_validate(
        {
            "id": "audit-kinetic-launcher",
            "name": "Audit Kinetic Launcher",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.LAUNCHER,
            "parameters": [
                {
                    "name": "declared_launch_energy",
                    "unit": "J",
                    "default": {"value": 50.0, "unit": "J", "badge": "declared", "source": src},
                    "min": {"value": 1.0, "unit": "J", "badge": "default", "source": default_src},
                    "max": {"value": 500.0, "unit": "J", "badge": "default", "source": default_src},
                }
            ],
            "snap_points": [_snap("base", 0.0, 0.0, -0.03)],
            "shape": _box_shape(0.24, 0.06, 0.06),
        }
    )

    projectile = PolicyPartDef.model_validate(
        {
            "id": "audit-kinetic-projectile",
            "name": "Audit Kinetic Projectile",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.PROJECTILE,
            "shape": _box_shape(0.04, 0.04, 0.04),
        }
    )

    armor = PolicyPartDef.model_validate(
        {
            "id": "audit-front-armor-plate",
            "name": "Audit Front Armor Plate",
            "export_policy": ExportPolicy.GAME_ONLY,
            "category": PartCategory.ARMOR_PLATE,
            "snap_points": [_snap("back", -0.01, 0.0, 0.0)],
            "shape": _box_shape(0.02, 0.18, 0.08),
        }
    )

    from kinetra_core import Badge, Source

    pose_src = Source(**src)

    def _pose(x: float, y: float, z: float) -> Pose:
        return Pose(
            position=WorldPosition(x=x, y=y, z=z),
            orientation=Quaternion(x=0.0, y=0.0, z=0.0, w=1.0),
            badge=Badge.DECLARED,
            source=pose_src,
        )

    design = DesignSpec(
        materials=(alloy,),
        parts=(chassis, wheel_hub, launcher, projectile, armor),
        instances=(
            Instance(id="inst-chassis", part="rover-chassis", material="al6061-audit", pose=_pose(0.0, 0.0, 0.1)),
            Instance(id="inst-bumper", part="rover-bumper", material="al6061-audit", pose=_pose(-0.18, 0.0, 0.1)),
            Instance(
                id="inst-launcher",
                part="audit-kinetic-launcher",
                material="al6061-audit",
                pose=_pose(0.0, 0.0, 0.17),
            ),
            Instance(
                id="inst-projectile",
                part="audit-kinetic-projectile",
                material="al6061-audit",
                pose=_pose(0.16, 0.0, 0.17),
            ),
            Instance(
                id="inst-armor",
                part="audit-front-armor-plate",
                material="al6061-audit",
                pose=_pose(0.16, 0.0, 0.1),
            ),
        ),
        joints=(
            Joint(
                id="j-chassis-bumper",
                kind=JointKind.FIXED,
                a=SnapRef(instance="inst-chassis", snap_point="rear_mount"),
                b=SnapRef(instance="inst-bumper", snap_point="mount"),
            ),
            Joint(
                id="j-chassis-launcher",
                kind=JointKind.FIXED,
                a=SnapRef(instance="inst-chassis", snap_point="top_mount"),
                b=SnapRef(instance="inst-launcher", snap_point="base"),
            ),
            Joint(
                id="j-chassis-armor",
                kind=JointKind.FIXED,
                a=SnapRef(instance="inst-chassis", snap_point="front_mount"),
                b=SnapRef(instance="inst-armor", snap_point="back"),
            ),
        ),
    )
    project = Project(design=design, world=World(planet="earth"))
    return project, (launcher, projectile, armor)


def _check_zero_bypass_signatures() -> ExporterAuditCheck:
    """Verify no public function or method on `CombatExportGuard` / `guard_export_bundle` accepts a bypass flag."""
    targets: list[tuple[str, Callable[..., Any]]] = [
        ("guard_export_bundle", guard_export_bundle),
        ("CombatExportGuard.__init__", CombatExportGuard.__init__),
        ("CombatExportGuard.strip_project", CombatExportGuard.strip_project),
        ("CombatExportGuard.require_exportable_part", CombatExportGuard.require_exportable_part),
        ("CombatExportGuard.export_part_step", CombatExportGuard.export_part_step),
        ("CombatExportGuard.export_part_stl", CombatExportGuard.export_part_stl),
        ("CombatExportGuard.export_part_cad", CombatExportGuard.export_part_cad),
        ("CombatExportGuard.export_bom", CombatExportGuard.export_bom),
        ("CombatExportGuard.export_kit_bom", CombatExportGuard.export_kit_bom),
        ("CombatExportGuard.export_assembly_step", CombatExportGuard.export_assembly_step),
        ("CombatExportGuard.export_assembly_bundle", CombatExportGuard.export_assembly_bundle),
        ("CombatExportGuard.export_drawings", CombatExportGuard.export_drawings),
        ("CombatExportGuard.export_spec_sheet", CombatExportGuard.export_spec_sheet),
        ("CombatExportGuard.export_bundle", CombatExportGuard.export_bundle),
    ]
    violations: list[str] = []
    for label, fn in targets:
        sig = inspect.signature(fn)
        for param_name in sig.parameters:
            if param_name.lower() in _FORBIDDEN_BYPASS_PARAM_NAMES:
                violations.append(f"{label}({param_name})")
    if violations:
        return ExporterAuditCheck(
            channel="zero_bypass_api",
            passed=False,
            leaked_tokens=tuple(violations),
            detail=f"forbidden bypass parameter(s) detected: {', '.join(violations)}",
        )
    return ExporterAuditCheck(
        channel="zero_bypass_api",
        passed=True,
        leaked_tokens=(),
        detail=f"verified {len(targets)} public guard entrypoints carry zero bypass/override parameters",
    )


def audit_all_exporters_block_combat(
    *,
    project: Project | None = None,
    combat_parts: Sequence[PartDef] | None = None,
) -> ExporterCombatAuditReport:
    """End-to-end audit verifying EVERY physical exporter blocks combat parts with 0 leaked IDs.

    Checks performed:
    1. `zero_bypass_api`: static signature audit confirming zero bypass parameters on the guard API.
    2. `cad_part_step` & `cad_part_stl`: single-part STEP & STL exports raise `CombatExportBlockedError`
       for every combat part (launcher, projectile, armor plate).
    3. `block_mode`: `guard_export_bundle(project, mode=GuardMode.BLOCK)` raises `CombatExportBlockedError`.
    4. `bom`, `kit_bom`, `assembly_step`, `assembly_manifest`, `drawings`, `spec_sheet_markdown`,
       `spec_sheet_json`, `spec_sheet_zip`, `kit_zip`: every output from `guard_export_bundle(project)`
       contains 0 combat part IDs, 0 combat instance IDs, and 0 combat joint IDs, while carrying the
       mandatory Korean safety-line disclosure (`"대결 부품은 내보내지 않습니다(안전선)"`).
    """
    if project is None:
        audit_project, default_combat_parts = _build_audit_combat_rover_project()
        parts_to_test: Sequence[PartDef] = default_combat_parts if combat_parts is None else combat_parts
    else:
        audit_project = project
        if combat_parts is not None:
            parts_to_test = combat_parts
        else:
            parts_to_test = tuple(
                p for p in project.design.parts if classify_part_for_combat_guard(p)[0]
            )

    checks: list[ExporterAuditCheck] = []

    # 1. Static zero-bypass check
    zero_bypass_check = _check_zero_bypass_signatures()
    checks.append(zero_bypass_check)

    guard = CombatExportGuard(mode=GuardMode.STRIP)

    # 2. Single-part CAD STEP & STL rejection checks
    step_leaks: list[str] = []
    stl_leaks: list[str] = []
    for cpart in parts_to_test:
        try:
            guard.export_part_step(cpart)
            step_leaks.append(cpart.id)
        except CombatExportBlockedError:
            pass
        try:
            guard.export_part_stl(cpart)
            stl_leaks.append(cpart.id)
        except CombatExportBlockedError:
            pass

    checks.append(
        ExporterAuditCheck(
            channel="cad_part_step",
            passed=len(step_leaks) == 0,
            leaked_tokens=tuple(step_leaks),
            detail=(
                f"blocked {len(parts_to_test)}/{len(parts_to_test)} combat part(s) from STEP export"
                if not step_leaks
                else f"combat part(s) leaked through STEP export: {step_leaks}"
            ),
        )
    )
    checks.append(
        ExporterAuditCheck(
            channel="cad_part_stl",
            passed=len(stl_leaks) == 0,
            leaked_tokens=tuple(stl_leaks),
            detail=(
                f"blocked {len(parts_to_test)}/{len(parts_to_test)} combat part(s) from STL export"
                if not stl_leaks
                else f"combat part(s) leaked through STL export: {stl_leaks}"
            ),
        )
    )

    # 3. Strict BLOCK mode rejection
    block_passed = False
    try:
        guard_export_bundle(audit_project, mode=GuardMode.BLOCK)
    except CombatExportBlockedError as exc:
        block_passed = exc.reason_ko == COMBAT_EXCLUSION_REASON_KO and bool(exc.blocked_part_ids)
    checks.append(
        ExporterAuditCheck(
            channel="block_mode",
            passed=block_passed,
            leaked_tokens=(),
            detail=(
                "GuardMode.BLOCK rejected combat-equipped project with CombatExportBlockedError"
                if block_passed
                else "GuardMode.BLOCK failed to reject combat-equipped project"
            ),
        )
    )

    # 4. Full stripped bundle export & zero-leakage scan across all channels
    bundle = guard_export_bundle(
        audit_project,
        mode=GuardMode.STRIP,
        include_bom=True,
        include_cad=True,
        include_stl=True,
        include_drawings=True,
        include_spec_sheet=True,
    )
    forbidden = tuple(
        sorted(
            set(bundle.manifest.excluded_part_ids)
            | set(bundle.manifest.excluded_instance_ids)
            | set(bundle.manifest.removed_joint_ids)
            | set(bundle.manifest.removed_actuator_ids)
        )
    )

    def _audit_text(channel: str, content: str | None, *, require_disclosure: bool = False) -> None:
        if content is None:
            checks.append(
                ExporterAuditCheck(
                    channel=channel,
                    passed=False,
                    leaked_tokens=(),
                    detail=f"{channel} artifact was not produced",
                )
            )
            return
        leaked = scan_text_for_leaked_tokens(content, forbidden)
        disclosure_ok = (not require_disclosure) or (COMBAT_EXCLUSION_REASON_KO in content)
        passed = (len(leaked) == 0) and disclosure_ok
        detail = (
            f"0 combat tokens leaked across {len(content)} chars"
            if passed
            else (
                f"leaked tokens: {leaked}"
                if leaked
                else f"missing mandatory Korean disclosure {COMBAT_EXCLUSION_REASON_KO!r}"
            )
        )
        checks.append(
            ExporterAuditCheck(channel=channel, passed=passed, leaked_tokens=leaked, detail=detail)
        )

    def _audit_zip(channel: str, zip_bytes: bytes | None, *, require_notice_member: bool = True) -> None:
        if not zip_bytes:
            checks.append(
                ExporterAuditCheck(
                    channel=channel,
                    passed=False,
                    leaked_tokens=(),
                    detail=f"{channel} archive is empty",
                )
            )
            return
        leaked_all: set[str] = set()
        member_names: list[str] = []
        with zipfile.ZipFile(io.BytesIO(zip_bytes), mode="r") as zf:
            for name in zf.namelist():
                member_names.append(name)
                leaked_all.update(scan_text_for_leaked_tokens(name, forbidden))
                leaked_all.update(scan_bytes_for_leaked_tokens(zf.read(name), forbidden))
        has_notice = (not require_notice_member) or (COMBAT_DISCLOSURE_FILENAME in member_names)
        passed = (len(leaked_all) == 0) and has_notice
        checks.append(
            ExporterAuditCheck(
                channel=channel,
                passed=passed,
                leaked_tokens=tuple(sorted(leaked_all)),
                detail=(
                    f"0 combat tokens leaked across {len(member_names)} ZIP archive member(s)"
                    if passed
                    else (
                        f"leaked tokens in ZIP: {sorted(leaked_all)}"
                        if leaked_all
                        else f"missing {COMBAT_DISCLOSURE_FILENAME!r} in ZIP archive"
                    )
                ),
            )
        )

    _audit_text("bom_json", bundle.bom_json, require_disclosure=True)
    _audit_text("bom_csv", bundle.bom_csv, require_disclosure=True)
    _audit_text("kit_bom_json", bundle.kit_bom_json)
    _audit_text("kit_bom_csv", bundle.kit_bom_csv)
    _audit_text("assembly_manifest", bundle.assembly_manifest_json)
    _audit_text(
        "assembly_step",
        bundle.assembly_bundle.assembly_step.text if bundle.assembly_bundle is not None else None,
    )
    _audit_zip(
        "assembly_zip",
        bundle.assembly_bundle.zip_bytes if bundle.assembly_bundle is not None else None,
        require_notice_member=False,
    )
    _audit_text("drawings_json", bundle.drawings_json)
    _audit_text("drawing_svgs", "\n".join(bundle.drawing_svgs.values()) if bundle.drawing_svgs else None)
    _audit_text("spec_sheet_markdown", bundle.spec_sheet_markdown, require_disclosure=True)
    _audit_text("spec_sheet_json", bundle.spec_sheet_json, require_disclosure=True)
    _audit_zip("spec_sheet_zip", bundle.spec_sheet_zip_bytes, require_notice_member=True)
    _audit_zip("kit_zip", bundle.kit_zip_bytes, require_notice_member=True)

    return ExporterCombatAuditReport(
        all_passed=all(c.passed for c in checks),
        checks=tuple(checks),
        tested_combat_part_ids=bundle.manifest.excluded_part_ids,
        tested_combat_instance_ids=bundle.manifest.excluded_instance_ids,
        zero_bypass_verified=zero_bypass_check.passed,
    )


__all__ = [
    "ALL_EXPORT_CHANNELS",
    "COMBAT_DISCLOSURE_FILENAME",
    "COMBAT_EXCLUSION_REASON_KO",
    "COMBAT_EXPORT_GUARD_SCHEMA_VERSION",
    "COMBAT_SAFETY_REFUSAL_KO",
    "CombatExclusionManifest",
    "CombatExportBlockedError",
    "CombatExportGuard",
    "ExcludedCombatEntry",
    "ExportChannel",
    "ExporterAuditCheck",
    "ExporterCombatAuditReport",
    "GuardMode",
    "GuardedExportBundle",
    "PublicCombatExclusionNotice",
    "StripProjectResult",
    "audit_all_exporters_block_combat",
    "classify_part_for_combat_guard",
    "guard_export_bundle",
    "scan_bytes_for_leaked_tokens",
    "scan_text_for_leaked_tokens",
]
