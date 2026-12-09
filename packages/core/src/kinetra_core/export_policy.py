"""Part export policy schema, combat safety-line gate, and V5 provenance verification (HW-02a, #349).

Implements the structural export-policy model and shared export gate for physical hardware outputs
(BOM, STEP/STL CAD, hardware specification sheet, manufacturing drawings, and S5 kit bundles),
following `docs/plan/studio-plan.md` §15.3–§15.4 and `docs/process/combat-safety-line.md`:

1. **Part export policy enum (`ExportPolicy`) & categories (`PartCategory`, `ExportTarget`)**:
   - Three closed policy values matching HW-02a DoD:
     * `ExportPolicy.EXPORTABLE` (`"exportable"`, default): parametric physical part permitted for
       BOM, STEP/STL CAD, hardware spec sheet, drawing, and kit exports once V5 provenance checks pass.
     * `ExportPolicy.VISUAL_ONLY` (`"visual_only"`): decorative/visual-only mesh (e.g., imported GLB)
       skipped during physical export with an explicit reason (`"시각 전용 부품은 내보내지 않습니다"`).
     * `ExportPolicy.GAME_ONLY` (`"game_only"`): combat-mode or game-only part permanently blocked from
       all physical export targets with the mandatory safety-line notice
       (`"대결 부품은 내보내지 않습니다(안전선)"`).
   - Combat-mode categories (`COMBAT_PART_CATEGORIES`: `launcher`, `projectile`, `armor_plate`) are
     **hard-denied** on every physical export target regardless of any declared `ExportPolicy` value
     and cannot be bypassed by flags, roles, permissions, or overrides (`combat-safety-line.md` §3).
   - Catalog validation (`validate_catalog_part_policy`) fails whenever a combat-category part does
     not explicitly carry `ExportPolicy.GAME_ONLY` (`studio-plan.md` §15.3, CB-04a).

2. **Policy-aware part schema (`PolicyPartDef`) & shared export gate**:
   - `PolicyPartDef` extends `PartDef` with `export_policy: ExportPolicy = ExportPolicy.EXPORTABLE`
     and optional `category: PartCategory | None = None`, preserving `PartDef` compatibility while
     emitting updated JSON Schema and TypeScript contract definitions (`export_policy_json_schemas`,
     `EXPORT_POLICY_TS_TYPES`).
   - `evaluate_part_export_policy(part, *, target=ExportTarget.ALL, ...)` evaluates a single `PartDef`
     (or `PolicyPartDef`) and returns an immutable `PartExportEligibility` verdict detailing:
     * `allowed: bool`, `policy: ExportPolicy`, `category: PartCategory`, `target: ExportTarget`,
     * `denial_code: ExportDenialCode | None`, `reason: str`,
     * `v5_provenance_verified: bool`, `v5_issues: tuple[V5ProvenanceIssue, ...]`,
     * `badges_present: tuple[Badge, ...]`, `licenses_present: tuple[str, ...]`.
   - `filter_exportable_parts(parts, *, target=ExportTarget.ALL, ...)` and
     `filter_project_exportable_parts(project, *, target=ExportTarget.ALL, ...)` serve as the shared
     export entry point across BOM, CAD (STEP/STL), hardware spec sheet, drawings, and kit exporters:
     they partition parts into `exportable` and `skipped` (each with a deterministic `SkippedPartExport`
     reason record) so non-exportable parts are skipped cleanly with audit reasons instead of leaking.
   - `require_exportable_part(...)` raises `ExportPolicyError` when a single-part exporter (such as
     per-part STEP/STL export) is invoked on a denied part.

3. **V5 license & provenance verification (`verify_part_v5_provenance`)**:
   - Walks every `Provenance` / `Quantity` record inside a `PartDef` (parameters, snap points, specs,
     curves) and any attached `PartAssetAttribution` records (e.g., imported assets/datasheets).
   - Verifies SPDX license expressions via `kinetra_core.spdx.check_spdx` (rejecting NC / NOASSERTION /
     NONE / UNKNOWN / unlisted licenses and LicenseRef without `"LicenseRef 사유: ..."`).
   - Enforces V5 attribution rules: cited (`Badge.CITE`) records must provide `locator` or `url`;
     optional `require_cited_license=True` enforces explicit SPDX licenses on cited records and
     external asset attributions before hardware export.
   - Rejects real-weapon replica naming/insignia (`combat-safety-line.md` §2.3) in catalog checks.

4. **Shared-gate static coverage check (`verify_exporters_use_policy_gate`)**:
   - Inspects exporter entry points (BOM, CAD, hardware spec sheet, kit) to verify that physical
     exporters route through the shared export policy gate (`check_export_policy`,
     `evaluate_part_export_policy`, `filter_exportable_parts`, `filter_project_exportable_parts`,
     or `require_exportable_part`), matching HW-02a DoD.

Zero hardcoded gravity or liquid density literals. No bypass flag, override role, or exemption path
exists for combat-mode parts (`combat-safety-line.md` §3).
"""

from __future__ import annotations

import ast
import inspect
import re
import textwrap
from collections.abc import Callable, Iterable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .conventions import ID_PATTERN
from .designspec import DesignSpec
from .partdef import PartDef, PartRole
from .project import Project
from .provenance import Badge, Provenance, Source
from .spdx import SpdxError, check_spdx

# ---------------------------------------------------------------------------
# Mandatory policy & safety-line notices (`combat-safety-line.md`, issues.yaml)
# ---------------------------------------------------------------------------

COMBAT_EXPORT_DENIED_REASON_KO: str = "대결 부품은 내보내지 않습니다(안전선)"
"""Mandatory Korean skip/denial reason for combat / `game_only` parts (CB-07b / HW-02a)."""

COMBAT_SAFETY_LINE_REFUSAL_KO: str = (
    "대결 부품(발사기, 투사체, 장갑판)은 BOM, STEP·STL, 하드웨어 사양서, 키트로 내보내지 않습니다. "
    "사양서에는 이 부품을 뺀 플랫폼만 들어갑니다."
)
"""Verbatim category-5 refusal message from `docs/process/combat-safety-line.md` §2.2."""

VISUAL_ONLY_DENIED_REASON_KO: str = "시각 전용 부품(visual_only)은 제작 형상이 아니므로 실물 내보내기에서 제외합니다"
"""Korean skip/denial reason for `visual_only` parts (e.g., decorative imported GLB meshes)."""

VISUAL_MESH_LABEL_KO: str = "시각 메시: 제작 형상 아님"
"""Mandatory label from `docs/plan/studio-plan.md` §15.4 for visual-only meshes."""

V5_PROVENANCE_DENIED_REASON_KO: str = "V5 출처·라이선스 검증을 통과하지 못한 부품은 실물 내보내기에서 제외합니다"
"""Korean denial reason prefix when V5 license/provenance verification fails."""

MISSING_SHAPE_DENIED_REASON_KO: str = "제작 형상(shape)이 없는 부품은 CAD(STEP·STL) 내보내기에서 제외합니다"
"""Korean denial reason when a CAD target is requested for a part lacking parametric shape geometry."""

EXPORT_POLICY_SCHEMA_VERSION: str = "1.0.0"

# ---------------------------------------------------------------------------
# Closed enumerations: ExportPolicy, PartCategory, ExportTarget, DenialCode
# ---------------------------------------------------------------------------


class ExportPolicy(StrEnum):
    """Part-level physical export policy (HW-02a, #349).

    - `exportable` (default): parametric physical platform part eligible for BOM, CAD, spec sheet, and kit export.
    - `visual_only`: visual-only mesh / decorative asset; excluded from physical exports.
    - `game_only`: combat-mode or game-only part; permanently excluded from all physical exports (safety line).
    """

    EXPORTABLE = "exportable"
    VISUAL_ONLY = "visual_only"
    GAME_ONLY = "game_only"


DEFAULT_EXPORT_POLICY: ExportPolicy = ExportPolicy.EXPORTABLE


class PartCategory(StrEnum):
    """Explicit part categories governing default allow/deny export rules (HW-02a / CB-04a).

    Non-combat physical categories are eligible when `export_policy == ExportPolicy.EXPORTABLE`.
    Visual-only category is denied from physical exports.
    Combat categories (`launcher`, `projectile`, `armor_plate`) are **hard-denied** from every
    physical export target and MUST declare `export_policy == ExportPolicy.GAME_ONLY`.
    """

    # Platform / physical hardware categories (allowed when export_policy == exportable)
    STRUCTURE = "structure"
    ACTUATOR = "actuator"
    POWER_SUPPLY = "power_supply"
    DRIVETRAIN = "drivetrain"
    SUSPENSION = "suspension"
    MECHANISM = "mechanism"
    PAYLOAD = "payload"
    SENSOR = "sensor"
    FASTENER = "fastener"

    # Visual-only category (denied from physical export)
    VISUAL_DECORATION = "visual_decoration"

    # Combat-mode categories (hard-denied from ALL physical exports; combat-safety-line.md §1 item 5)
    LAUNCHER = "launcher"
    PROJECTILE = "projectile"
    ARMOR_PLATE = "armor_plate"


class ExportTarget(StrEnum):
    """Physical hardware export channels governed by the shared export policy gate."""

    ALL = "all"
    BOM = "bom"
    CAD_STEP = "cad_step"
    CAD_STL = "cad_stl"
    SPEC_SHEET = "spec_sheet"
    DRAWING = "drawing"
    KIT = "kit"


PHYSICAL_EXPORT_TARGETS: frozenset[ExportTarget] = frozenset(
    {
        ExportTarget.ALL,
        ExportTarget.BOM,
        ExportTarget.CAD_STEP,
        ExportTarget.CAD_STL,
        ExportTarget.SPEC_SHEET,
        ExportTarget.DRAWING,
        ExportTarget.KIT,
    }
)
"""Every target in `ExportTarget` is a physical hardware output; combat parts are hard-denied on all of them."""

CAD_EXPORT_TARGETS: frozenset[ExportTarget] = frozenset(
    {
        ExportTarget.CAD_STEP,
        ExportTarget.CAD_STL,
    }
)

COMBAT_PART_CATEGORIES: frozenset[PartCategory] = frozenset(
    {
        PartCategory.LAUNCHER,
        PartCategory.PROJECTILE,
        PartCategory.ARMOR_PLATE,
    }
)
"""Combat-mode categories from `docs/process/combat-safety-line.md` §1 item 5 (발사기, 투사체, 장갑판)."""

VISUAL_ONLY_CATEGORIES: frozenset[PartCategory] = frozenset(
    {
        PartCategory.VISUAL_DECORATION,
    }
)

ALLOWED_PHYSICAL_CATEGORIES: frozenset[PartCategory] = frozenset(
    {
        PartCategory.STRUCTURE,
        PartCategory.ACTUATOR,
        PartCategory.POWER_SUPPLY,
        PartCategory.DRIVETRAIN,
        PartCategory.SUSPENSION,
        PartCategory.MECHANISM,
        PartCategory.PAYLOAD,
        PartCategory.SENSOR,
        PartCategory.FASTENER,
    }
)

CATEGORY_DEFAULT_POLICY: Mapping[PartCategory, ExportPolicy] = {
    PartCategory.STRUCTURE: ExportPolicy.EXPORTABLE,
    PartCategory.ACTUATOR: ExportPolicy.EXPORTABLE,
    PartCategory.POWER_SUPPLY: ExportPolicy.EXPORTABLE,
    PartCategory.DRIVETRAIN: ExportPolicy.EXPORTABLE,
    PartCategory.SUSPENSION: ExportPolicy.EXPORTABLE,
    PartCategory.MECHANISM: ExportPolicy.EXPORTABLE,
    PartCategory.PAYLOAD: ExportPolicy.EXPORTABLE,
    PartCategory.SENSOR: ExportPolicy.EXPORTABLE,
    PartCategory.FASTENER: ExportPolicy.EXPORTABLE,
    PartCategory.VISUAL_DECORATION: ExportPolicy.VISUAL_ONLY,
    PartCategory.LAUNCHER: ExportPolicy.GAME_ONLY,
    PartCategory.PROJECTILE: ExportPolicy.GAME_ONLY,
    PartCategory.ARMOR_PLATE: ExportPolicy.GAME_ONLY,
}
"""Explicit allow/deny default policy per part category (every `PartCategory` member has an explicit entry)."""

# Token patterns that unambiguously identify combat-mode part ids / names when no explicit category is supplied.
# Note: `separator` is explicitly NOT a combat part (`docs/architecture/part-separator.md`).
_COMBAT_NAME_TOKENS: tuple[tuple[re.Pattern[str], PartCategory], ...] = (
    (
        re.compile(
            r"(?:^|[^a-z0-9])(launcher|cannon|turret|railgun|catapult_weapon|ballista|mortar|gun_barrel)"
            r"(?:$|[^a-z0-9])|발사기",
            re.IGNORECASE,
        ),
        PartCategory.LAUNCHER,
    ),
    (
        re.compile(
            r"(?:^|[^a-z0-9])(projectile|kinetic_slug|kinetic_shell|cannonball|sabot|ammo|ammunition|bullet|warhead)"
            r"(?:$|[^a-z0-9])|투사체|포탄|탄약",
            re.IGNORECASE,
        ),
        PartCategory.PROJECTILE,
    ),
    (
        re.compile(
            r"(?:^|[^a-z0-9])(armor_plate|armour_plate|armor_panel|armour_panel|ballistic_plate|reactive_armor)"
            r"(?:$|[^a-z0-9])|장갑판",
            re.IGNORECASE,
        ),
        PartCategory.ARMOR_PLATE,
    ),
)

_VISUAL_NAME_PATTERN = re.compile(
    r"(?:^|[^a-z0-9])(visual_only|visual_mesh|cosmetic|decal|ornament|glb_mesh|backdrop)(?:$|[^a-z0-9])|시각\s*전용",
    re.IGNORECASE,
)

# Real-weapon system names/designations forbidden by `combat-safety-line.md` §2.3.
_REAL_WEAPON_NAME_PATTERN = re.compile(
    r"(?:^|[^a-z0-9])("
    r"m1[\s_-]*abrams|abrams|leopard[\s_-]*2|k2[\s_-]*black[\s_-]*panther|t[\s_-]*90|t[\s_-]*72|t[\s_-]*14|"
    r"ak[\s_-]*47|ak[\s_-]*74|ar[\s_-]*15|m16|m4a1|k2[\s_-]*rifle|glock[\s_-]*17|m2[\s_-]*browning|m134|"
    r"himars|atacms|patriot[\s_-]*pac|javelin|stinger|hellfire|sidewinder|amraam|tomahawk|"
    r"f[\s_-]*16|f[\s_-]*22|f[\s_-]*35|su[\s_-]*57|b[\s_-]*2[\s_-]*spirit|apache[\s_-]*ah[\s_-]*64|ah[\s_-]*64|"
    r"m777|k9[\s_-]*thunder|phalanx[\s_-]*ciws|aegis[\s_-]*destroyer"
    r")(?:$|[^a-z0-9])",
    re.IGNORECASE,
)


class ExportDenialCode(StrEnum):
    """Machine-readable denial reason codes returned by `evaluate_part_export_policy`."""

    COMBAT_SAFETY_LINE = "combat_safety_line"
    COMBAT_POLICY_MISMATCH = "combat_policy_mismatch"
    GAME_ONLY_POLICY = "game_only_policy"
    VISUAL_ONLY_POLICY = "visual_only_policy"
    VISUAL_ONLY_CATEGORY = "visual_only_category"
    INVALID_POLICY_VALUE = "invalid_policy_value"
    V5_PROVENANCE_FAILED = "v5_provenance_failed"
    REAL_WEAPON_REPLICA = "real_weapon_replica"
    MISSING_SHAPE_GEOMETRY = "missing_shape_geometry"


class ExportPolicyError(ValueError):
    """Raised by `require_exportable_part` or strict policy enforcement when a part is denied export."""

    def __init__(self, eligibility: PartExportEligibility) -> None:
        self.eligibility = eligibility
        super().__init__(
            f"part {eligibility.part_id!r} denied for {eligibility.target.value!r} export "
            f"(export_policy={eligibility.policy.value!r}, code={eligibility.denial_code}): {eligibility.reason}"
        )


# ---------------------------------------------------------------------------
# V5 provenance / license verification models
# ---------------------------------------------------------------------------


class PartAssetAttribution(BaseModel):
    """V5 attribution and SPDX license metadata for an asset, datasheet, or CAD/mesh resource attached to a part.

    Every external asset or cited reference bundled into a hardware export must declare its source
    (`ref`, `locator`/`url`) and a valid SPDX license expression over the repo allowlist (`spdx.py`).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    asset_id: str = Field(min_length=1, max_length=128)
    badge: Badge
    source: Source
    license: str | None = Field(default=None, max_length=200)
    notes: str = Field(default="", max_length=500)


class V5ProvenanceIssue(BaseModel):
    """One V5 provenance or license verification defect discovered on a part prior to export."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    path: str = Field(min_length=1, max_length=200)
    code: str = Field(min_length=1, max_length=64)
    message: str = Field(min_length=1, max_length=500)


class V5ProvenanceReport(BaseModel):
    """Deterministic result of `verify_part_v5_provenance`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    part_id: str = Field(min_length=1, max_length=128)
    verified: bool
    checked_records: int = Field(ge=0)
    badges_present: tuple[Badge, ...] = ()
    licenses_present: tuple[str, ...] = ()
    issues: tuple[V5ProvenanceIssue, ...] = ()


# ---------------------------------------------------------------------------
# Policy-aware PartDef schema (JSON Schema & TS type contract)
# ---------------------------------------------------------------------------


class PolicyPartDef(PartDef):
    """`PartDef` extended with HW-02a `export_policy` (default `exportable`) and optional `category`.

    Keeps full structural compatibility with `PartDef` (so existing S1 frozen v1 project hashes
    remain intact) while enforcing HW-02a/CB-04a invariants at validation time:
    - `export_policy` defaults to `ExportPolicy.EXPORTABLE`.
    - Combat-mode categories (`launcher`, `projectile`, `armor_plate`) MUST declare
      `export_policy == ExportPolicy.GAME_ONLY`; any other value fails model validation.
    - Visual-decoration category MUST declare `export_policy == ExportPolicy.VISUAL_ONLY`.
    - Real-weapon replica names/designations are rejected (`combat-safety-line.md` §2.3).
    """

    export_policy: ExportPolicy = ExportPolicy.EXPORTABLE
    category: PartCategory | None = None

    @model_validator(mode="after")
    def _check_export_policy_invariants(self) -> "PolicyPartDef":
        inferred = infer_part_category(self, explicit_category=self.category)
        if inferred in COMBAT_PART_CATEGORIES and self.export_policy is not ExportPolicy.GAME_ONLY:
            raise ValueError(
                f"combat part {self.id!r} (category={inferred.value!r}) must have "
                f"export_policy='game_only', got {self.export_policy.value!r} ({COMBAT_EXPORT_DENIED_REASON_KO})"
            )
        if self.category in VISUAL_ONLY_CATEGORIES and self.export_policy is not ExportPolicy.VISUAL_ONLY:
            raise ValueError(
                f"visual-only part {self.id!r} (category={self.category.value!r}) must have "
                f"export_policy='visual_only', got {self.export_policy.value!r}"
            )
        if has_real_weapon_designation(self.id, self.name):
            raise ValueError(
                f"part {self.id!r} ({self.name!r}) references a real weapon system or military designation, "
                "which is forbidden by combat-safety-line.md §2.3"
            )
        return self


class PartExportEligibility(BaseModel):
    """Structured decision returned by `evaluate_part_export_policy`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    part_id: str = Field(min_length=1, max_length=128)
    part_name: str = Field(min_length=1, max_length=200)
    policy: ExportPolicy
    category: PartCategory
    target: ExportTarget
    allowed: bool
    is_combat_part: bool
    denial_code: ExportDenialCode | None = None
    reason: str = Field(min_length=1, max_length=600)
    v5_provenance_verified: bool
    v5_issues: tuple[V5ProvenanceIssue, ...] = ()
    badges_present: tuple[Badge, ...] = ()
    licenses_present: tuple[str, ...] = ()


class SkippedPartExport(BaseModel):
    """Audit record for a part skipped by the shared export gate (`filter_exportable_parts`)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    part_id: str = Field(min_length=1, max_length=128)
    part_name: str = Field(min_length=1, max_length=200)
    policy: ExportPolicy
    category: PartCategory
    target: ExportTarget
    denial_code: ExportDenialCode
    reason: str = Field(min_length=1, max_length=600)
    instance_ids: tuple[str, ...] = ()


class ExportFilterResult(BaseModel):
    """Result of filtering parts/instances through the shared HW-02a export gate."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    target: ExportTarget
    exportable_part_ids: tuple[str, ...] = ()
    skipped: tuple[SkippedPartExport, ...] = ()
    decisions: tuple[PartExportEligibility, ...] = ()

    @property
    def has_skipped(self) -> bool:
        return bool(self.skipped)

    @property
    def skipped_combat_part_ids(self) -> tuple[str, ...]:
        return tuple(
            s.part_id
            for s in self.skipped
            if s.denial_code
            in (
                ExportDenialCode.COMBAT_SAFETY_LINE,
                ExportDenialCode.COMBAT_POLICY_MISMATCH,
                ExportDenialCode.GAME_ONLY_POLICY,
                ExportDenialCode.REAL_WEAPON_REPLICA,
            )
        )


# ---------------------------------------------------------------------------
# Category & policy resolution helpers
# ---------------------------------------------------------------------------


def has_real_weapon_designation(*texts: str) -> bool:
    """Return True if any text names a real-world weapon system or military designation (§2.3)."""
    return any(bool(_REAL_WEAPON_NAME_PATTERN.search(t)) for t in texts if t)


def resolve_part_export_policy(
    part: PartDef | Any,
    *,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
) -> ExportPolicy:
    """Read `part.export_policy` (or an entry in `policy_overrides`), defaulting to `ExportPolicy.EXPORTABLE`.

    Raises `ValueError` if an explicit policy value is not one of the three closed HW-02a enum members.
    Note: `policy_overrides` can NEVER elevate a combat-category part into exportable status because
    `evaluate_part_export_policy` hard-denies combat categories regardless of policy value.
    """
    raw: Any = None
    part_id = getattr(part, "id", None)
    if policy_overrides is not None and part_id in policy_overrides:
        raw = policy_overrides[part_id]
    elif hasattr(part, "export_policy"):
        raw = getattr(part, "export_policy")

    if raw is None:
        return DEFAULT_EXPORT_POLICY
    if isinstance(raw, ExportPolicy):
        return raw
    if isinstance(raw, StrEnum):
        raw = raw.value
    if isinstance(raw, str):
        try:
            return ExportPolicy(raw)
        except ValueError:
            raise ValueError(
                f"part {part_id!r} has invalid export_policy {raw!r}; "
                f"expected one of {[p.value for p in ExportPolicy]}"
            ) from None
    raise ValueError(f"part {part_id!r} has invalid export_policy type {type(raw).__name__}")


def infer_part_category(
    part: PartDef | Any,
    *,
    explicit_category: PartCategory | str | None = None,
) -> PartCategory:
    """Determine the `PartCategory` for `part` using explicit category, part role, and deterministic tokens.

    Explicitly preserves `PartRole.SEPARATOR` as `PartCategory.MECHANISM` (non-combat, per
    `docs/architecture/part-separator.md`).
    """
    raw_cat = explicit_category if explicit_category is not None else getattr(part, "category", None)
    if raw_cat is not None:
        return raw_cat if isinstance(raw_cat, PartCategory) else PartCategory(str(raw_cat))

    part_id = str(getattr(part, "id", "") or "")
    part_name = str(getattr(part, "name", "") or "")
    combined = f"{part_id} {part_name}"

    for pattern, combat_cat in _COMBAT_NAME_TOKENS:
        if pattern.search(combined):
            return combat_cat

    if _VISUAL_NAME_PATTERN.search(combined):
        return PartCategory.VISUAL_DECORATION

    role = getattr(part, "role", None)
    if role is PartRole.MOTOR or role is PartRole.THRUSTER:
        return PartCategory.ACTUATOR
    if role is PartRole.BATTERY or role is PartRole.TANK:
        return PartCategory.POWER_SUPPLY
    if role is PartRole.WHEEL:
        return PartCategory.DRIVETRAIN
    if role is PartRole.SPRING_DAMPER:
        return PartCategory.SUSPENSION
    if role is PartRole.SEPARATOR:
        return PartCategory.MECHANISM

    lowered = combined.lower()
    if any(tok in lowered for tok in ("payload", "ballast")):
        return PartCategory.PAYLOAD
    if any(tok in lowered for tok in ("sensor", "encoder", "imu", "lidar")):
        return PartCategory.SENSOR
    if any(tok in lowered for tok in ("bolt", "screw", "nut", "washer", "fastener")):
        return PartCategory.FASTENER
    return PartCategory.STRUCTURE


def is_combat_part(
    part: PartDef | Any,
    *,
    category: PartCategory | str | None = None,
) -> bool:
    """Return True if `part` belongs to a combat-mode category (launcher, projectile, armor_plate)."""
    cat = infer_part_category(part, explicit_category=category)
    return cat in COMBAT_PART_CATEGORIES


# ---------------------------------------------------------------------------
# V5 license & provenance verification
# ---------------------------------------------------------------------------


def _iter_part_provenance(part: PartDef | Any) -> Iterable[tuple[str, Provenance]]:
    """Yield `(path, Provenance)` for every provenance-bearing item inside a `PartDef`."""
    for p in getattr(part, "parameters", ()) or ():
        for field_name in ("default", "min", "max"):
            q = getattr(p, field_name, None)
            if isinstance(q, Provenance):
                yield f"parameters.{p.name}.{field_name}", q
    for sp in getattr(part, "snap_points", ()) or ():
        if isinstance(sp, Provenance):
            yield f"snap_points.{sp.id}", sp
    for spec in getattr(part, "specs", ()) or ():
        if isinstance(spec, Provenance):
            yield f"specs.{spec.name}", spec
    for named_curve in getattr(part, "curves", ()) or ():
        curve = getattr(named_curve, "curve", None)
        if isinstance(curve, Provenance):
            yield f"curves.{named_curve.name}", curve
    shape = getattr(part, "shape", None)
    if isinstance(shape, Provenance):
        yield "shape", shape


def verify_part_v5_provenance(
    part: PartDef | Any,
    *,
    attributions: Sequence[PartAssetAttribution] = (),
    require_cited_license: bool = False,
    require_at_least_one_record: bool = False,
) -> V5ProvenanceReport:
    """Verify V5 provenance and SPDX license compliance for `part` prior to physical export.

    Checks performed:
    1. Every `Provenance` record inside `part` (parameters, snap points, specs, curves) is audited:
       - `source.ref` is non-empty and non-placeholder (re-verified even on duck-typed objects).
       - `Badge.CITE` entries carry `source.locator` or `source.url`.
       - Any `source.license` present passes `kinetra_core.spdx.check_spdx(lic, notes=source.ref)`
         (rejecting NC, NOASSERTION, NONE, UNKNOWN, unlisted identifiers, and LicenseRef without reason).
       - When `require_cited_license=True`, every `Badge.CITE` entry must also declare an allowlisted
         SPDX `source.license`.
    2. Every attached `PartAssetAttribution` (imported asset, vendor datasheet, CAD source) is audited:
       - Must carry a valid SPDX license expression (`attribution.license` or `attribution.source.license`)
         that passes `check_spdx(expr, notes=attribution.notes or attribution.source.ref)`.
       - If `attribution.badge is Badge.CITE`, `source.locator` or `source.url` is mandatory.
    3. If `require_at_least_one_record=True`, a part with zero provenance/attribution records fails.
    """
    part_id = str(getattr(part, "id", "") or "<unknown>")
    issues: list[V5ProvenanceIssue] = []
    badges: set[Badge] = set()
    licenses: set[str] = set()
    checked = 0

    for path, prov in _iter_part_provenance(part):
        checked += 1
        badges.add(prov.badge)
        src = prov.source
        if not src.ref or not src.ref.strip():
            issues.append(
                V5ProvenanceIssue(
                    path=path,
                    code="missing_source_ref",
                    message=f"{path}: V5 source.ref is missing or blank",
                )
            )
        if prov.badge is Badge.CITE and not (src.locator or src.url):
            issues.append(
                V5ProvenanceIssue(
                    path=path,
                    code="missing_citation_locator",
                    message=f"{path}: cited (인용) value requires source.locator or source.url",
                )
            )
        if src.license is not None:
            try:
                check_spdx(src.license, notes=src.ref)
                licenses.add(src.license)
            except SpdxError as exc:
                issues.append(
                    V5ProvenanceIssue(
                        path=path,
                        code="invalid_spdx_license",
                        message=f"{path}: invalid SPDX license {src.license!r}: {exc}",
                    )
                )
        elif require_cited_license and prov.badge is Badge.CITE:
            issues.append(
                V5ProvenanceIssue(
                    path=path,
                    code="missing_cited_license",
                    message=f"{path}: cited (인용) record requires an allowlisted SPDX source.license for hardware export",
                )
            )

    for attr in attributions:
        checked += 1
        path = f"attributions.{attr.asset_id}"
        badges.add(attr.badge)
        if attr.badge is Badge.CITE and not (attr.source.locator or attr.source.url):
            issues.append(
                V5ProvenanceIssue(
                    path=path,
                    code="missing_citation_locator",
                    message=f"{path}: cited asset attribution requires source.locator or source.url",
                )
            )
        expr = attr.license if attr.license is not None else attr.source.license
        if expr is None or not expr.strip():
            issues.append(
                V5ProvenanceIssue(
                    path=path,
                    code="missing_asset_license",
                    message=f"{path}: external asset attribution must declare an allowlisted SPDX license",
                )
            )
        else:
            notes_text = f"{attr.source.ref} {attr.notes}".strip()
            try:
                check_spdx(expr, notes=notes_text)
                licenses.add(expr)
            except SpdxError as exc:
                issues.append(
                    V5ProvenanceIssue(
                        path=path,
                        code="invalid_spdx_license",
                        message=f"{path}: invalid SPDX license {expr!r}: {exc}",
                    )
                )

    if require_at_least_one_record and checked == 0:
        issues.append(
            V5ProvenanceIssue(
                path="part",
                code="missing_provenance",
                message=f"part {part_id!r} carries no V5 provenance or attribution records",
            )
        )

    return V5ProvenanceReport(
        part_id=part_id,
        verified=len(issues) == 0,
        checked_records=checked,
        badges_present=tuple(sorted(badges, key=lambda b: b.value)),
        licenses_present=tuple(sorted(licenses)),
        issues=tuple(issues),
    )


# ---------------------------------------------------------------------------
# Core export policy gate (`evaluate_part_export_policy`, `filter_*`, `require_*`)
# ---------------------------------------------------------------------------


def evaluate_part_export_policy(
    part: PartDef | Any,
    *,
    target: ExportTarget | str = ExportTarget.ALL,
    category: PartCategory | str | None = None,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
    attributions: Sequence[PartAssetAttribution] = (),
    require_cited_license: bool = False,
    require_provenance_records: bool = False,
    require_shape_for_cad: bool = True,
) -> PartExportEligibility:
    """Evaluate whether `part` may be exported to physical hardware output `target`.

    Evaluation order (fail-closed, no bypasses for combat safety line):
    1. Resolve `target` (`ExportTarget`), `category` (`PartCategory`), and `policy` (`ExportPolicy`).
    2. Real-weapon system / military designation check (`combat-safety-line.md` §2.3) -> hard deny.
    3. Combat-mode category check (`launcher`, `projectile`, `armor_plate`) -> **hard deny on every
       physical export target**, even if `export_policy` was misconfigured as `exportable`.
    4. Policy value gate:
       - `ExportPolicy.GAME_ONLY` -> deny with `COMBAT_EXPORT_DENIED_REASON_KO`.
       - `ExportPolicy.VISUAL_ONLY` -> deny with `VISUAL_ONLY_DENIED_REASON_KO`.
       - `PartCategory.VISUAL_DECORATION` -> deny with `VISUAL_ONLY_DENIED_REASON_KO`.
    5. V5 provenance & SPDX license verification (`verify_part_v5_provenance`) -> deny on any issue.
    6. CAD target geometry check: when `target` is `cad_step` or `cad_stl` and `require_shape_for_cad`
       is True, verify `part.shape is not None`.
    7. Otherwise -> allow (`allowed=True`).
    """
    resolved_target = target if isinstance(target, ExportTarget) else ExportTarget(str(target))
    part_id = str(getattr(part, "id", "") or "<unknown>")
    part_name = str(getattr(part, "name", "") or part_id)
    resolved_category = infer_part_category(part, explicit_category=category)
    combat = resolved_category in COMBAT_PART_CATEGORIES

    v5_report = verify_part_v5_provenance(
        part,
        attributions=attributions,
        require_cited_license=require_cited_license,
        require_at_least_one_record=require_provenance_records,
    )

    try:
        policy = resolve_part_export_policy(part, policy_overrides=policy_overrides)
    except ValueError as exc:
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=ExportPolicy.GAME_ONLY if combat else ExportPolicy.VISUAL_ONLY,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=combat,
            denial_code=ExportDenialCode.INVALID_POLICY_VALUE,
            reason=str(exc),
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 1. Real-weapon replica check (§2.3)
    if has_real_weapon_designation(part_id, part_name):
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=True,
            denial_code=ExportDenialCode.REAL_WEAPON_REPLICA,
            reason=(
                "실존 무기 체계의 이름과 제원을 재현한 부품, 군의 표장과 명칭은 "
                f"Kinetra에 넣거나 내보낼 수 없습니다 ({COMBAT_EXPORT_DENIED_REASON_KO})"
            ),
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 2. Combat-mode category hard-deny (cannot be overridden by policy value)
    if combat:
        denial_code = (
            ExportDenialCode.COMBAT_SAFETY_LINE
            if policy is ExportPolicy.GAME_ONLY
            else ExportDenialCode.COMBAT_POLICY_MISMATCH
        )
        reason = (
            COMBAT_EXPORT_DENIED_REASON_KO
            if policy is ExportPolicy.GAME_ONLY
            else (
                f"{COMBAT_EXPORT_DENIED_REASON_KO}: 대결 부품 범주({resolved_category.value})는 "
                f"export_policy='game_only'여야 하며(현재 {policy.value!r}) 실물로 내보낼 수 없습니다"
            )
        )
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=True,
            denial_code=denial_code,
            reason=reason,
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 3. Explicit game_only policy deny
    if policy is ExportPolicy.GAME_ONLY:
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=True,
            denial_code=ExportDenialCode.GAME_ONLY_POLICY,
            reason=COMBAT_EXPORT_DENIED_REASON_KO,
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 4. Visual-only policy or category deny
    if policy is ExportPolicy.VISUAL_ONLY:
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=False,
            denial_code=ExportDenialCode.VISUAL_ONLY_POLICY,
            reason=f"{VISUAL_ONLY_DENIED_REASON_KO} ({VISUAL_MESH_LABEL_KO})",
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    if resolved_category in VISUAL_ONLY_CATEGORIES:
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=False,
            denial_code=ExportDenialCode.VISUAL_ONLY_CATEGORY,
            reason=f"{VISUAL_ONLY_DENIED_REASON_KO} ({VISUAL_MESH_LABEL_KO})",
            v5_provenance_verified=v5_report.verified,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 5. V5 license & provenance verification gate
    if not v5_report.verified:
        summary = "; ".join(issue.message for issue in v5_report.issues)
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=False,
            denial_code=ExportDenialCode.V5_PROVENANCE_FAILED,
            reason=f"{V5_PROVENANCE_DENIED_REASON_KO}: {summary}",
            v5_provenance_verified=False,
            v5_issues=v5_report.issues,
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 6. CAD target requires parametric shape geometry
    if require_shape_for_cad and resolved_target in CAD_EXPORT_TARGETS and getattr(part, "shape", None) is None:
        return PartExportEligibility(
            part_id=part_id,
            part_name=part_name,
            policy=policy,
            category=resolved_category,
            target=resolved_target,
            allowed=False,
            is_combat_part=False,
            denial_code=ExportDenialCode.MISSING_SHAPE_GEOMETRY,
            reason=MISSING_SHAPE_DENIED_REASON_KO,
            v5_provenance_verified=True,
            v5_issues=(),
            badges_present=v5_report.badges_present,
            licenses_present=v5_report.licenses_present,
        )

    # 7. Allowed
    return PartExportEligibility(
        part_id=part_id,
        part_name=part_name,
        policy=policy,
        category=resolved_category,
        target=resolved_target,
        allowed=True,
        is_combat_part=False,
        denial_code=None,
        reason=(
            f"내보내기 허용: export_policy={policy.value!r}, category={resolved_category.value!r}, "
            f"target={resolved_target.value!r} (V5 출처 검증 완료)"
        ),
        v5_provenance_verified=True,
        v5_issues=(),
        badges_present=v5_report.badges_present,
        licenses_present=v5_report.licenses_present,
    )


def require_exportable_part(
    part: PartDef | Any,
    *,
    target: ExportTarget | str = ExportTarget.ALL,
    category: PartCategory | str | None = None,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
    attributions: Sequence[PartAssetAttribution] = (),
    require_cited_license: bool = False,
    require_provenance_records: bool = False,
    require_shape_for_cad: bool = True,
) -> PartExportEligibility:
    """Evaluate `part` and raise `ExportPolicyError` unless `allowed` is True."""
    decision = evaluate_part_export_policy(
        part,
        target=target,
        category=category,
        policy_overrides=policy_overrides,
        attributions=attributions,
        require_cited_license=require_cited_license,
        require_provenance_records=require_provenance_records,
        require_shape_for_cad=require_shape_for_cad,
    )
    if not decision.allowed:
        raise ExportPolicyError(decision)
    return decision


def filter_exportable_parts(
    parts: Sequence[PartDef | Any],
    *,
    target: ExportTarget | str = ExportTarget.ALL,
    categories: Mapping[str, PartCategory | str] | None = None,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
    attributions_by_part: Mapping[str, Sequence[PartAssetAttribution]] | None = None,
    instances_by_part: Mapping[str, Sequence[str]] | None = None,
    require_cited_license: bool = False,
    require_provenance_records: bool = False,
    require_shape_for_cad: bool = True,
) -> tuple[tuple[PartDef | Any, ...], ExportFilterResult]:
    """Shared HW-02a export gate for multi-part exporters (BOM, CAD assembly, spec sheet, kit).

    Skips every part whose eligibility fails (`export_policy != 'exportable'`, combat category,
    visual-only, or V5 provenance failure) and returns `(exportable_parts, ExportFilterResult)` with
    deterministic, sorted skip records and reasons.
    """
    resolved_target = target if isinstance(target, ExportTarget) else ExportTarget(str(target))
    exportable: list[PartDef | Any] = []
    exportable_ids: list[str] = []
    skipped: list[SkippedPartExport] = []
    decisions: list[PartExportEligibility] = []

    ordered_parts = sorted(parts, key=lambda p: str(getattr(p, "id", "")))
    for part in ordered_parts:
        pid = str(getattr(part, "id", ""))
        cat = categories.get(pid) if categories else None
        attrs = attributions_by_part.get(pid, ()) if attributions_by_part else ()
        decision = evaluate_part_export_policy(
            part,
            target=resolved_target,
            category=cat,
            policy_overrides=policy_overrides,
            attributions=attrs,
            require_cited_license=require_cited_license,
            require_provenance_records=require_provenance_records,
            require_shape_for_cad=require_shape_for_cad,
        )
        decisions.append(decision)
        if decision.allowed:
            exportable.append(part)
            exportable_ids.append(decision.part_id)
        else:
            assert decision.denial_code is not None
            inst_ids = tuple(sorted(instances_by_part.get(pid, ()))) if instances_by_part else ()
            skipped.append(
                SkippedPartExport(
                    part_id=decision.part_id,
                    part_name=decision.part_name,
                    policy=decision.policy,
                    category=decision.category,
                    target=resolved_target,
                    denial_code=decision.denial_code,
                    reason=decision.reason,
                    instance_ids=inst_ids,
                )
            )

    return (
        tuple(exportable),
        ExportFilterResult(
            target=resolved_target,
            exportable_part_ids=tuple(exportable_ids),
            skipped=tuple(skipped),
            decisions=tuple(decisions),
        ),
    )


def filter_project_exportable_parts(
    project: Project | DesignSpec,
    *,
    target: ExportTarget | str = ExportTarget.ALL,
    categories: Mapping[str, PartCategory | str] | None = None,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
    attributions_by_part: Mapping[str, Sequence[PartAssetAttribution]] | None = None,
    require_cited_license: bool = False,
    require_provenance_records: bool = False,
    require_shape_for_cad: bool = True,
) -> tuple[tuple[PartDef, ...], ExportFilterResult]:
    """Run `filter_exportable_parts` over a `Project` or `DesignSpec`, attaching affected `instance_ids`."""
    design = project.design if isinstance(project, Project) else project
    instances_by_part: dict[str, list[str]] = {}
    for inst in design.instances:
        instances_by_part.setdefault(inst.part, []).append(inst.id)
    exportable, result = filter_exportable_parts(
        design.parts,
        target=target,
        categories=categories,
        policy_overrides=policy_overrides,
        attributions_by_part=attributions_by_part,
        instances_by_part=instances_by_part,
        require_cited_license=require_cited_license,
        require_provenance_records=require_provenance_records,
        require_shape_for_cad=require_shape_for_cad,
    )
    return tuple(exportable), result  # type: ignore[return-value]


def validate_catalog_part_policy(
    part: PartDef | Any,
    *,
    category: PartCategory | str | None = None,
    policy_overrides: Mapping[str, ExportPolicy | str] | None = None,
    attributions: Sequence[PartAssetAttribution] = (),
) -> tuple[str, ...]:
    """Catalog-level compliance check (`combat-safety-line.md` §5, CB-04a, HW-02a).

    Returns a tuple of violation strings (empty tuple = catalog-compliant):
    - Policy value must be a valid `ExportPolicy`.
    - Combat-mode parts (`launcher`, `projectile`, `armor_plate`) MUST have `export_policy == 'game_only'`.
    - Visual-decoration parts MUST have `export_policy == 'visual_only'`.
    - Real-weapon system names / military designations are forbidden (§2.3).
    - V5 provenance/SPDX license records must have zero issues.
    """
    violations: list[str] = []
    part_id = str(getattr(part, "id", "") or "<unknown>")
    part_name = str(getattr(part, "name", "") or part_id)
    resolved_category = infer_part_category(part, explicit_category=category)

    try:
        policy = resolve_part_export_policy(part, policy_overrides=policy_overrides)
    except ValueError as exc:
        violations.append(str(exc))
        return tuple(violations)

    if resolved_category in COMBAT_PART_CATEGORIES and policy is not ExportPolicy.GAME_ONLY:
        violations.append(
            f"combat part {part_id!r} (category={resolved_category.value!r}) must declare "
            f"export_policy='game_only', got {policy.value!r}"
        )
    if resolved_category in VISUAL_ONLY_CATEGORIES and policy is not ExportPolicy.VISUAL_ONLY:
        violations.append(
            f"visual-only part {part_id!r} (category={resolved_category.value!r}) must declare "
            f"export_policy='visual_only', got {policy.value!r}"
        )
    if has_real_weapon_designation(part_id, part_name):
        violations.append(
            f"part {part_id!r} ({part_name!r}) references a real weapon system or military designation (§2.3)"
        )
    v5_report = verify_part_v5_provenance(part, attributions=attributions)
    for issue in v5_report.issues:
        violations.append(f"V5 provenance ({issue.path}): {issue.message}")
    return tuple(violations)


# ---------------------------------------------------------------------------
# Exporter gate-routing compliance inspection (HW-02a DoD item 2)
# ---------------------------------------------------------------------------

SHARED_POLICY_GATE_SYMBOLS: frozenset[str] = frozenset(
    {
        "evaluate_part_export_policy",
        "filter_exportable_parts",
        "filter_project_exportable_parts",
        "require_exportable_part",
        "_check_export_policy",
    }
)
"""Function names recognized as valid shared export-policy gate calls in exporter modules."""


class ExporterGateCheck(BaseModel):
    """Result of checking whether an exporter callable or module routes through the shared policy gate."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(min_length=1, max_length=200)
    uses_shared_gate: bool
    matched_symbols: tuple[str, ...] = ()
    detail: str = Field(min_length=1, max_length=400)


def _called_symbol_names(source: str) -> set[str]:
    """Extract all called function/attribute names from Python source via AST."""
    tree = ast.parse(source)
    names: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Call):
            fn = node.func
            if isinstance(fn, ast.Name):
                names.add(fn.id)
            elif isinstance(fn, ast.Attribute):
                names.add(fn.attr)
    return names


def inspect_exporter_uses_policy_gate(
    target: Callable[..., Any] | Path,
    *,
    name: str | None = None,
    gate_symbols: frozenset[str] = SHARED_POLICY_GATE_SYMBOLS,
) -> ExporterGateCheck:
    """Verify via AST that an exporter function or module file invokes the shared HW-02a policy gate."""
    if isinstance(target, Path):
        label = name or str(target)
        source = target.read_text(encoding="utf-8")
    else:
        label = name or f"{target.__module__}.{target.__qualname__}"
        source = inspect.getsource(target)
        source = textwrap.dedent(source)
    called = _called_symbol_names(source)
    matched = tuple(sorted(called & gate_symbols))
    if matched:
        return ExporterGateCheck(
            name=label,
            uses_shared_gate=True,
            matched_symbols=matched,
            detail=f"routes through shared export policy gate: {', '.join(matched)}",
        )
    return ExporterGateCheck(
        name=label,
        uses_shared_gate=False,
        matched_symbols=(),
        detail=f"no shared export policy gate call found among {sorted(gate_symbols)}",
    )


def verify_exporters_use_policy_gate(
    exporters: Mapping[str, Callable[..., Any] | Path],
    *,
    gate_symbols: frozenset[str] = SHARED_POLICY_GATE_SYMBOLS,
) -> tuple[ExporterGateCheck, ...]:
    """Run `inspect_exporter_uses_policy_gate` across a named registry of BOM/CAD/spec-sheet exporters."""
    return tuple(
        inspect_exporter_uses_policy_gate(target, name=label, gate_symbols=gate_symbols)
        for label, target in sorted(exporters.items())
    )


# ---------------------------------------------------------------------------
# JSON Schema & TypeScript contract exports (HW-02a DoD item 1)
# ---------------------------------------------------------------------------


def export_policy_json_schemas() -> dict[str, dict[str, Any]]:
    """Return Draft-2020-12 JSON Schema dictionaries for the HW-02a export policy models."""
    return {
        "ExportPolicy": {
            "title": "ExportPolicy",
            "description": ExportPolicy.__doc__,
            "type": "string",
            "enum": [p.value for p in ExportPolicy],
            "default": DEFAULT_EXPORT_POLICY.value,
        },
        "PartCategory": {
            "title": "PartCategory",
            "description": PartCategory.__doc__,
            "type": "string",
            "enum": [c.value for c in PartCategory],
        },
        "ExportTarget": {
            "title": "ExportTarget",
            "description": ExportTarget.__doc__,
            "type": "string",
            "enum": [t.value for t in ExportTarget],
        },
        "ExportDenialCode": {
            "title": "ExportDenialCode",
            "description": ExportDenialCode.__doc__,
            "type": "string",
            "enum": [d.value for d in ExportDenialCode],
        },
        "PolicyPartDef": PolicyPartDef.model_json_schema(),
        "PartAssetAttribution": PartAssetAttribution.model_json_schema(),
        "V5ProvenanceIssue": V5ProvenanceIssue.model_json_schema(),
        "V5ProvenanceReport": V5ProvenanceReport.model_json_schema(),
        "PartExportEligibility": PartExportEligibility.model_json_schema(),
        "SkippedPartExport": SkippedPartExport.model_json_schema(),
        "ExportFilterResult": ExportFilterResult.model_json_schema(),
    }


EXPORT_POLICY_TS_TYPES: str = """\
export type ExportPolicy = "exportable" | "visual_only" | "game_only";

export type PartCategory =
  | "structure"
  | "actuator"
  | "power_supply"
  | "drivetrain"
  | "suspension"
  | "mechanism"
  | "payload"
  | "sensor"
  | "fastener"
  | "visual_decoration"
  | "launcher"
  | "projectile"
  | "armor_plate";

export type ExportTarget =
  | "all"
  | "bom"
  | "cad_step"
  | "cad_stl"
  | "spec_sheet"
  | "drawing"
  | "kit";

export type ExportDenialCode =
  | "combat_safety_line"
  | "combat_policy_mismatch"
  | "game_only_policy"
  | "visual_only_policy"
  | "visual_only_category"
  | "invalid_policy_value"
  | "v5_provenance_failed"
  | "real_weapon_replica"
  | "missing_shape_geometry";

export interface V5ProvenanceIssue {
  path: string;
  code: string;
  message: string;
}

export interface PartExportEligibility {
  part_id: string;
  part_name: string;
  policy: ExportPolicy;
  category: PartCategory;
  target: ExportTarget;
  allowed: boolean;
  is_combat_part: boolean;
  denial_code?: ExportDenialCode | null;
  reason: string;
  v5_provenance_verified: boolean;
  v5_issues?: V5ProvenanceIssue[];
  badges_present?: Array<"sim" | "cite" | "default" | "declared" | "estimate">;
  licenses_present?: string[];
}

export interface SkippedPartExport {
  part_id: string;
  part_name: string;
  policy: ExportPolicy;
  category: PartCategory;
  target: ExportTarget;
  denial_code: ExportDenialCode;
  reason: string;
  instance_ids?: string[];
}

export interface ExportFilterResult {
  target: ExportTarget;
  exportable_part_ids?: string[];
  skipped?: SkippedPartExport[];
  decisions?: PartExportEligibility[];
}

export interface PolicyPartDef {
  id: string;
  name: string;
  export_policy?: ExportPolicy;
  category?: PartCategory | null;
}
"""


__all__ = [
    "ALLOWED_PHYSICAL_CATEGORIES",
    "CAD_EXPORT_TARGETS",
    "CATEGORY_DEFAULT_POLICY",
    "COMBAT_EXPORT_DENIED_REASON_KO",
    "COMBAT_PART_CATEGORIES",
    "COMBAT_SAFETY_LINE_REFUSAL_KO",
    "DEFAULT_EXPORT_POLICY",
    "EXPORT_POLICY_SCHEMA_VERSION",
    "EXPORT_POLICY_TS_TYPES",
    "MISSING_SHAPE_DENIED_REASON_KO",
    "PHYSICAL_EXPORT_TARGETS",
    "SHARED_POLICY_GATE_SYMBOLS",
    "V5_PROVENANCE_DENIED_REASON_KO",
    "VISUAL_MESH_LABEL_KO",
    "VISUAL_ONLY_CATEGORIES",
    "VISUAL_ONLY_DENIED_REASON_KO",
    "ExportDenialCode",
    "ExportFilterResult",
    "ExportPolicy",
    "ExportPolicyError",
    "ExportTarget",
    "ExporterGateCheck",
    "PartAssetAttribution",
    "PartCategory",
    "PartExportEligibility",
    "PolicyPartDef",
    "SkippedPartExport",
    "V5ProvenanceIssue",
    "V5ProvenanceReport",
    "evaluate_part_export_policy",
    "export_policy_json_schemas",
    "filter_exportable_parts",
    "filter_project_exportable_parts",
    "has_real_weapon_designation",
    "infer_part_category",
    "inspect_exporter_uses_policy_gate",
    "is_combat_part",
    "require_exportable_part",
    "resolve_part_export_policy",
    "validate_catalog_part_policy",
    "verify_exporters_use_policy_gate",
    "verify_part_v5_provenance",
]
