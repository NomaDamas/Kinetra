"""Deterministic Bill of Materials (BOM) generator for a `Project` (HW-01a, issue #344).

    generate_bom(
        project,
        *,
        price_quotes=(),
        visual_meshes=(),
        cache=None,
        library_dir=None,
        include_excluded_summary=True,
    ) -> BomReport
    bom_to_json(report) -> str
    bom_to_csv(report) -> str

Generates a reproducible hardware Bill of Materials directly from a `Project` (`DesignSpec` + `PartDef` +
`Material`), honoring V2 (상상에서 현실까지), V5 (깨끗한 출처), and the combat safety line
(`docs/process/combat-safety-line.md`, section 1 item 5):

1. **Deterministic instance aggregation (`lines`)**:
   - Canonicalizes `project` via `canonical_order` and computes `project_hash` so input permutations yield
     byte-for-byte identical `BomReport`, JSON, and CSV outputs.
   - Refuses incomplete projects (`require_complete` -> `ProjectIncomplete`).
   - Groups exportable instances deterministically by `(part_id, material_id, resolved_parameters, spec_signature)`.
   - Each line reports quantity, instance IDs, part name/role, material, resolved parameter specifications,
     `PartDef.specs`, per-unit and subtotal mass (`assembly_mass`), catalog fulfillment status, V5 sources,
     all contributing V5 value badges (`input_badges`, `weakest_badge`), and price status.
   - **Mass conservation invariant**: when all instances are exportable (such as the three canonical S1 starter
     projects in `data/starters/`), `sum(line.total_mass_kg for line in report.lines) == report.total_mass_kg
     == assembly_mass(project.design).total.value` (summed via `math.fsum` for order-independent exact rounding).

2. **Explicit separation of weak-provenance and procurement-needed lines (HW-01a DoD)**:
   - `declared_or_estimate_lines`: BOM lines containing any `Badge.DECLARED` (`사용자 선언`) or
     `Badge.ESTIMATE` (`추정`) value (in parameters, material density, shape, or specs), grouped separately so
     reviewers immediately see where unverified assumptions enter the BOM.
   - `procurement_needed_lines`: BOM lines marked `"조달 필요"` — parts whose definition is absent from the
     shipped part library (`kinetra_engine.parts.library_hashes`), differs from the library definition
     (`"카탈로그와 다름"`), uses a non-catalog material, or overrides parameters away from a fixed catalog spec.
   - `catalog_fulfillment`: deterministic fulfillment ratio (`catalog_matched_line_count / exportable_line_count`
     and `catalog_matched_instance_count / exportable_instance_count`), distinguishing exact catalog matches from
     `"조달 필요"` lines.

3. **Honest V5 pricing without fabrication (HW-01a DoD)**:
   - Never invents, guesses, or scrapes vendor prices. Without caller-supplied quotes, every line carries
     `price_status = PriceStatus.NO_PRICE` (`"가격 없음"`), `unit_price = None`, `extended_price = None`,
     and `price_summary.cited_total = None`.
   - Callers may pass explicit `PriceQuote` records carrying mandatory V5 `Badge` and `Source`.
   - ONLY `Badge.CITE` quotes (which `Provenance` enforces must include `source.locator` or `source.url`) are
     summed into `price_summary.cited_total`. Quotes carrying `Badge.DECLARED`, `Badge.ESTIMATE`, or
     `Badge.DEFAULT` are NEVER mixed into `cited_total`; those lines are marked `"가격 없음"` for the cited total
     (while retaining their non-cited reference badge separately) and `Badge.SIM` prices are rejected outright.

4. **Imported GLB visual mesh disclosure (HW-01a DoD)**:
   - Imported visual meshes — whether represented by a `PartDef` carrying `export_policy="visual_only"` (HW-02a
     compatibility hook) or passed via `visual_meshes` (e.g. `GlbImportResult` / `VisualMeshRef`) — are NEVER
     exported as fabricable hardware geometry. They are recorded in `visual_mesh_entries` with the exact label
     `"시각 메시: 제작 형상 아님"`.

5. **Strict combat safety line enforcement (never bypassable)**:
   - Combat parts (launchers, projectiles, armor plates — identified via `export_policy="game_only"` from HW-02a
     or combat part role/tag indicators) are ALWAYS blocked from BOM export with ZERO bypass flag, override
     setting, or exception path (`docs/process/combat-safety-line.md` section 3).
   - Blocked combat instances are excluded from `lines`, `declared_or_estimate_lines`, `procurement_needed_lines`,
     `exportable_mass_kg`, and pricing; they are listed in `blocked_combat_parts` with the official policy
     refusal message (`COMBAT_EXPORT_BLOCKED_REASON_KO`).

Out of scope (HW-01a):
- Kit cost/procurement workflows (K-01), automated price scraping, inventory checks.
- Simulation-demand vs catalog-spec fulfillment comparison (HW-01b).
- CAD STEP/STL generation (`export/cad.py`, `export/assembly.py`).
"""

from __future__ import annotations

import csv
import io
import json
import math
import re
from collections import defaultdict
from collections.abc import Iterable, Mapping, Sequence
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any

from kinetra_core import (
    BADGE_LABEL_KO,
    Badge,
    BlockedOperation,
    DesignSpec,
    Instance,
    Material,
    PartDef,
    PartRole,
    Project,
    Provenance,
    Quantity,
    Unit,
    canonical_order,
    catalog_differences,
    definition_hash,
    load_material_catalog,
    material_catalog_hashes,
    project_hash,
    require_complete,
)
from pydantic import BaseModel, ConfigDict, Field, field_validator

from ..parts import PartCache, ShapeError, assembly_mass, library_hashes
from ..parts.library import LIBRARY_DIR
from ..statics.twr import BADGE_STRENGTH, weakest

BOM_SCHEMA_VERSION = "1.0.0"

NO_PRICE_LABEL = "가격 없음"
"""Mandatory label on any BOM line without a cited (`Badge.CITE`) price (HW-01a DoD)."""

PROCUREMENT_NEEDED_LABEL = "조달 필요"
"""Mandatory label for BOM lines whose specification is not fulfilled by the shipped catalog (HW-01a DoD)."""

VISUAL_MESH_NOT_FABRICABLE_LABEL = "시각 메시: 제작 형상 아님"
"""Mandatory label for imported GLB visual meshes (HW-01a DoD, studio-plan.md 15.4)."""

CATALOG_DIFFERS_LABEL = "카탈로그와 다름"
"""Label when a project embeds a modified copy of a catalog part or material (C-06)."""

UNVERIFIED_HARDWARE_LABEL = "실물 검증 없음 · 제작 지침이 아닙니다"
"""Mandatory V1/HW disclosure label (studio-plan.md 15.4)."""

CITED_PRICE_ONLY_RULE = (
    "가격은 출처가 인용(cite)된 항목만 합산한다. 인용 가격이 없는 줄은 '가격 없음'이며 0으로 처리하지 않는다."
)

COMBAT_EXPORT_BLOCKED_REASON_KO = (
    "대결 부품(발사기, 투사체, 장갑판)은 BOM, STEP·STL, 하드웨어 사양서, 키트로 내보내지 않습니다. "
    "사양서에는 이 부품을 뺀 플랫폼만 들어갑니다."
)
"""Exact combat safety line refusal text (`docs/process/combat-safety-line.md`, section 2.2 #5)."""

_NON_NEGATIVE_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False, ge=0.0)]

# Combat role/id/tag indicators used alongside HW-02a `export_policy="game_only"` so combat parts are
# blocked both before and after HW-02a lands. No override/bypass mechanism exists.
_COMBAT_ROLE_VALUES = frozenset({"launcher", "projectile", "armor", "armor_plate", "armour", "armour_plate", "turret", "combat"})
_COMBAT_TOKEN_RE = re.compile(
    r"(?:^|[^a-z0-9])(launcher|projectile|armor[_-]?plate|armour[_-]?plate|combat[_-]?part|turret)(?:[^a-z0-9]|$)"
    r"|(?:발사기|투사체|장갑판)",
    re.IGNORECASE,
)
_VISUAL_GLB_SOURCE_RE = re.compile(r"\.glb\b|\.gltf\b|glb_import|visual_only|시각\s*메시", re.IGNORECASE)

_WEAK_ASSUMPTION_BADGES = frozenset({Badge.DECLARED, Badge.ESTIMATE})


class BomGenerationError(ValueError):
    """Raised when BOM inputs (quotes, visual mesh refs, or mass compilation) are invalid."""


class ExportPolicyKind(StrEnum):
    """Effective hardware export policy for a part (forward-compatible with HW-02a)."""

    EXPORTABLE = "exportable"
    VISUAL_ONLY = "visual_only"
    GAME_ONLY = "game_only"


class CatalogStatus(StrEnum):
    """Whether a BOM line's specification is fulfilled by the shipped Kinetra catalog."""

    CATALOG_MATCH = "catalog_match"
    CATALOG_MODIFIED = "catalog_modified"
    CUSTOM_SPEC = "custom_spec"


class PriceStatus(StrEnum):
    """Pricing status of a BOM line under strict V5 rules."""

    CITED = "cited"
    NON_CITED_REFERENCE = "non_cited_reference"
    NO_PRICE = "no_price"


def _clean_zero(v: float) -> float:
    x = float(v)
    return 0.0 if x == 0.0 else x


def _order_badges(badges: Iterable[Badge]) -> tuple[Badge, ...]:
    return tuple(sorted(set(badges), key=BADGE_STRENGTH.index))


def _resolve_export_policy(part: PartDef) -> ExportPolicyKind:
    """Resolve effective `ExportPolicyKind` for `part` (HW-02a compatible + combat safety net).

    Checks (in priority order):
    1. Explicit `export_policy` attribute on `PartDef` (HW-02a): `"game_only"`, `"visual_only"`, `"exportable"`.
       Note: even if a combat-role part somehow carried `"exportable"`, combat indicators below still enforce
       `GAME_ONLY` so the combat safety line cannot be bypassed.
    2. Combat role / identifier / spec markers (launcher, projectile, armor plate) -> `GAME_ONLY`.
    3. Imported GLB visual-only markers (e.g. `shape is None` with GLB import source or `visual_only` tag)
       -> `VISUAL_ONLY`.
    4. Default -> `EXPORTABLE`.
    """
    raw_policy = getattr(part, "export_policy", None)
    policy_str: str | None = None
    if raw_policy is not None:
        policy_str = raw_policy.value if hasattr(raw_policy, "value") else str(raw_policy)

    if policy_str == ExportPolicyKind.GAME_ONLY.value:
        return ExportPolicyKind.GAME_ONLY

    # Defense-in-depth: detect combat roles or explicit combat part markers even before HW-02a lands.
    role_val = part.role.value if isinstance(part.role, PartRole) else (str(part.role) if part.role is not None else "")
    if role_val.casefold() in _COMBAT_ROLE_VALUES:
        return ExportPolicyKind.GAME_ONLY
    if _COMBAT_TOKEN_RE.search(part.id) or _COMBAT_TOKEN_RE.search(part.name):
        return ExportPolicyKind.GAME_ONLY
    for sp in part.specs:
        if sp.name in ("declared_launch_energy", "launch_energy", "armor_break_threshold"):
            return ExportPolicyKind.GAME_ONLY
    for p in part.parameters:
        if p.name in ("declared_launch_energy", "launch_energy", "armor_break_threshold"):
            return ExportPolicyKind.GAME_ONLY

    if policy_str == ExportPolicyKind.VISUAL_ONLY.value:
        return ExportPolicyKind.VISUAL_ONLY

    # Detect visual-only imported GLB markers when PartDef has no parametric shape recipe.
    if part.shape is None:
        texts = [part.name] + [p.default.source.ref for p in part.parameters] + [s.source.ref for s in part.specs]
        if any(_VISUAL_GLB_SOURCE_RE.search(t) for t in texts):
            return ExportPolicyKind.VISUAL_ONLY

    if policy_str is not None and policy_str != ExportPolicyKind.EXPORTABLE.value:
        raise BomGenerationError(f"part {part.id!r}: unrecognized export_policy {policy_str!r}")
    return ExportPolicyKind.EXPORTABLE


class PriceQuote(Provenance):
    """Optional caller-supplied unit price quote for a BOM part (`part_id`).

    Carries mandatory V5 `badge` and `source` (`Provenance`):
    - Only `Badge.CITE` (with `source.locator` or `source.url`) enters `BomPriceSummary.cited_total`.
    - `Badge.SIM` is rejected: physics simulation cannot produce prices.
    - Non-cited quotes (`declared`, `estimate`, `default`) are preserved as non-binding reference metadata
      on the line, NEVER summed into `cited_total`, and the line still carries `"가격 없음"` for cited costing.
    """

    part_id: str = Field(min_length=1, max_length=128)
    unit_price: _NON_NEGATIVE_FINITE
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    vendor: str | None = Field(default=None, min_length=1, max_length=120)
    sku: str | None = Field(default=None, min_length=1, max_length=120)

    @field_validator("badge")
    @classmethod
    def _reject_sim_price(cls, value: Badge) -> Badge:
        if value is Badge.SIM:
            raise ValueError("price quote cannot carry badge 'sim': simulation does not produce prices")
        return value


class VisualMeshRef(BaseModel):
    """Reference to an imported GLB/glTF visual mesh attached to a project or part.

    Imported visual meshes are strictly non-fabricable (`"시각 메시: 제작 형상 아님"`).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    asset_id: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=200)
    filename: str | None = Field(default=None, min_length=1, max_length=260)
    part_id: str | None = Field(default=None, min_length=1, max_length=128)
    instance_ids: tuple[str, ...] = ()
    sha256: str | None = Field(default=None, min_length=1, max_length=128)
    badge: Badge = Badge.DECLARED
    source_ref: str = Field(min_length=1, max_length=500)
    source_license: str | None = Field(default=None, max_length=200)


class BomSourceRecord(BaseModel):
    """Normalized V5 provenance source record preserved on a BOM line."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    field: str
    badge: Badge
    badge_label_ko: str
    ref: str
    locator: str | None = None
    url: str | None = None
    license: str | None = None
    declared_by: str | None = None


class BomParameterEntry(BaseModel):
    """Resolved parameter value on a BOM line with its V5 badge and source."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    value: float
    unit: Unit
    badge: Badge
    badge_label_ko: str
    source_ref: str
    is_default: bool


class BomSpecEntry(BaseModel):
    """Part specification (`PartDef.specs`) preserved on a BOM line with its V5 badge and source."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str
    value: float
    unit: Unit
    badge: Badge
    badge_label_ko: str
    source_ref: str
    source_locator: str | None = None
    source_url: str | None = None


class BomLine(BaseModel):
    """One aggregated deterministic BOM row (grouped by part, material, resolved parameters, and specs)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    line_id: str
    part_id: str
    part_name: str
    role: PartRole | None
    quantity: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    material_id: str | None
    material_name: str | None
    material_badge: Badge | None
    material_source_ref: str | None
    uses_declared_mass: bool
    unit_mass_kg: float
    total_mass_kg: float
    unit_volume_m3: float
    total_volume_m3: float
    parameters: tuple[BomParameterEntry, ...]
    specs: tuple[BomSpecEntry, ...]
    part_definition_hash: str
    catalog_status: CatalogStatus
    in_shipped_library: bool
    catalog_differs: bool
    material_in_catalog: bool | None
    procurement_needed: bool
    procurement_reasons: tuple[str, ...]
    has_declared_or_estimate: bool
    input_badges: tuple[Badge, ...]
    input_badge_labels_ko: tuple[str, ...]
    weakest_badge: Badge
    weakest_badge_label_ko: str
    sources: tuple[BomSourceRecord, ...]
    price_status: PriceStatus
    price_label: str
    unit_price: float | None = None
    extended_price: float | None = None
    price_currency: str | None = None
    price_badge: Badge | None = None
    price_source_ref: str | None = None
    price_source_locator: str | None = None
    price_source_url: str | None = None
    included_in_cited_price_total: bool = False
    status_badges: tuple[str, ...]


class VisualMeshBomEntry(BaseModel):
    """Imported GLB visual mesh entry disclosed as non-fabricable (`"시각 메시: 제작 형상 아님"`)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    asset_id: str
    name: str
    filename: str | None = None
    part_id: str | None = None
    instance_ids: tuple[str, ...] = ()
    quantity: int = Field(ge=1)
    sha256: str | None = None
    badge: Badge
    badge_label_ko: str
    source_ref: str
    source_license: str | None = None
    fabrication_notice: str = VISUAL_MESH_NOT_FABRICABLE_LABEL


class BlockedCombatPartEntry(BaseModel):
    """Combat part instance(s) excluded from hardware BOM export under the combat safety line."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    part_id: str
    part_name: str
    export_policy: ExportPolicyKind = ExportPolicyKind.GAME_ONLY
    quantity: int = Field(ge=1)
    instance_ids: tuple[str, ...]
    excluded_mass_kg: float
    reason: str = COMBAT_EXPORT_BLOCKED_REASON_KO


class CatalogFulfillmentSummary(BaseModel):
    """Catalog fulfillment ratio across exportable BOM lines and instances."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    total_exportable_lines: int
    catalog_matched_lines: int
    procurement_needed_lines: int
    line_fulfillment_ratio: float | None
    total_exportable_instances: int
    catalog_matched_instances: int
    procurement_needed_instances: int
    instance_fulfillment_ratio: float | None
    headline: str


class BomPriceSummary(BaseModel):
    """Honest V5 price aggregation: sums ONLY cited (`Badge.CITE`) quotes; never fabricates prices."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    currency: str
    total_line_count: int
    cited_line_count: int
    no_price_line_count: int
    non_cited_reference_line_count: int
    cited_total: float | None
    all_lines_cited: bool
    display_label: str
    pricing_rule: str = CITED_PRICE_ONLY_RULE


class BomReport(BaseModel):
    """Complete deterministic BOM output for a `Project` (HW-01a)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    schema_version: str = BOM_SCHEMA_VERSION
    project_hash: str
    planet: str
    total_project_instance_count: int
    exportable_instance_count: int
    blocked_combat_instance_count: int
    visual_mesh_count: int
    project_total_mass_kg: float
    total_mass_kg: float
    blocked_combat_mass_kg: float
    mass_matches_project_total: bool
    mass_input_badges: tuple[Badge, ...]
    mass_weakest_badge: Badge | None
    lines: tuple[BomLine, ...]
    declared_or_estimate_lines: tuple[BomLine, ...]
    procurement_needed_lines: tuple[BomLine, ...]
    visual_mesh_entries: tuple[VisualMeshBomEntry, ...]
    blocked_combat_parts: tuple[BlockedCombatPartEntry, ...]
    catalog_fulfillment: CatalogFulfillmentSummary
    price_summary: BomPriceSummary
    labels: tuple[str, ...]


def _resolved_parameters(part: PartDef, inst: Instance) -> tuple[BomParameterEntry, ...]:
    overrides = {p.name: p for p in inst.parameters}
    out: list[BomParameterEntry] = []
    for pdef in sorted(part.parameters, key=lambda p: p.name):
        override = overrides.get(pdef.name)
        q: Quantity = override if override is not None else pdef.default
        is_default = override is None or (
            q.value == pdef.default.value and q.unit is pdef.default.unit and q.badge is pdef.default.badge
        )
        out.append(
            BomParameterEntry(
                name=pdef.name,
                value=_clean_zero(q.value),
                unit=q.unit,
                badge=q.badge,
                badge_label_ko=BADGE_LABEL_KO[q.badge],
                source_ref=q.source.ref,
                is_default=is_default,
            )
        )
    return tuple(out)


def _spec_entries(part: PartDef) -> tuple[BomSpecEntry, ...]:
    return tuple(
        BomSpecEntry(
            name=s.name,
            value=_clean_zero(s.value),
            unit=s.unit,
            badge=s.badge,
            badge_label_ko=BADGE_LABEL_KO[s.badge],
            source_ref=s.source.ref,
            source_locator=s.source.locator,
            source_url=s.source.url,
        )
        for s in sorted(part.specs, key=lambda sp: sp.name)
    )


def _grouping_key(
    part: PartDef,
    inst: Instance,
    params: tuple[BomParameterEntry, ...],
    specs: tuple[BomSpecEntry, ...],
) -> tuple[Any, ...]:
    """Deterministic grouping key by (part_id, material_id, resolved_parameters, specs).

    Includes parameter value+unit+badge and spec value+unit+badge so two instances with identical
    physical spec AND provenance merge into one BOM line, while distinct material, dimensions, or
    badge provenance (e.g. a user-declared override vs default) stay distinct.
    """
    param_sig = tuple((p.name, repr(p.value), p.unit.value, p.badge.value) for p in params)
    spec_sig = tuple((s.name, repr(s.value), s.unit.value, s.badge.value) for s in specs)
    return (part.id, inst.material or "", param_sig, spec_sig)


def _collect_line_sources(
    part: PartDef,
    mat: Material | None,
    group_instances: Sequence[Instance],
) -> tuple[BomSourceRecord, ...]:
    records: list[BomSourceRecord] = []
    seen: set[tuple[str, str, str, str | None, str | None]] = set()

    def _add(field: str, prov: Provenance) -> None:
        s = prov.source
        key = (field, prov.badge.value, s.ref, s.locator, s.url)
        if key in seen:
            return
        seen.add(key)
        records.append(
            BomSourceRecord(
                field=field,
                badge=prov.badge,
                badge_label_ko=BADGE_LABEL_KO[prov.badge],
                ref=s.ref,
                locator=s.locator,
                url=s.url,
                license=s.license,
                declared_by=s.declared_by,
            )
        )

    if part.shape is not None:
        _add("shape", part.shape)
    if mat is not None:
        _add("material.density", mat.density)

    overrides_by_param: dict[str, list[Quantity]] = defaultdict(list)
    for inst in group_instances:
        for pv in inst.parameters:
            overrides_by_param[pv.name].append(pv)

    for pdef in sorted(part.parameters, key=lambda p: p.name):
        ovs = overrides_by_param.get(pdef.name)
        if ovs:
            for q in sorted(ovs, key=lambda x: (x.badge.value, x.source.ref)):
                _add(f"parameter.{pdef.name}", q)
        else:
            _add(f"parameter.{pdef.name}", pdef.default)

    for sp in sorted(part.specs, key=lambda s: s.name):
        _add(f"spec.{sp.name}", sp)

    return tuple(records)


def _index_price_quotes(quotes: Sequence[PriceQuote]) -> tuple[dict[str, PriceQuote], str]:
    indexed: dict[str, PriceQuote] = {}
    currencies: set[str] = set()
    for q in quotes:
        if q.part_id in indexed:
            raise BomGenerationError(f"duplicate price quote for part {q.part_id!r}")
        indexed[q.part_id] = q
        currencies.add(q.currency)
    if len(currencies) > 1:
        raise BomGenerationError(
            f"mixed currencies in price quotes are not supported without FX conversion: {sorted(currencies)}"
        )
    return indexed, next(iter(currencies), "USD")


def _coerce_visual_mesh_ref(item: Any) -> VisualMeshRef:
    """Accept `VisualMeshRef` or a `GlbImportResult`-shaped object from `kinetra_engine.parts.glb_import`."""
    if isinstance(item, VisualMeshRef):
        return item
    # Duck-type `GlbImportResult` from `kinetra_engine.parts.glb_import` without importing heavy mesh logic.
    if hasattr(item, "raw_sha256") and hasattr(item, "provenance"):
        prov = item.provenance
        filename = getattr(item, "source_filename", None) or "imported.glb"
        sha = str(item.raw_sha256)
        asset_id = f"glb:{sha[:12]}"
        return VisualMeshRef(
            asset_id=asset_id,
            name=filename,
            filename=filename,
            part_id=getattr(item, "part_id", None),
            instance_ids=tuple(getattr(item, "instance_ids", ())),
            sha256=sha,
            badge=prov.badge,
            source_ref=prov.source.ref,
            source_license=prov.source.license,
        )
    raise BomGenerationError(
        f"visual_meshes entries must be VisualMeshRef or GlbImportResult, got {type(item).__name__}"
    )


def generate_bom(
    project: Project,
    *,
    price_quotes: Sequence[PriceQuote] = (),
    visual_meshes: Sequence[VisualMeshRef | Any] = (),
    cache: PartCache | None = None,
    library_dir: Path | None = None,
) -> BomReport:
    """Generate a deterministic, V5-compliant hardware BOM from `project` (HW-01a).

    - Refuses incomplete projects (`ProjectIncomplete`) via `require_complete`.
    - Canonicalizes input ordering (`canonical_order`) so permuted projects emit identical output.
    - Blocks all combat parts (`export_policy="game_only"` or combat indicators) unconditionally with no bypass.
    - Separates imported GLB visual meshes (`export_policy="visual_only"` or `visual_meshes`) with
      `"시각 메시: 제작 형상 아님"`.
    - Groups exportable instances by `(part, material, resolved parameters, specs)` and guarantees
      `sum(line.total_mass_kg) == total_mass_kg == project_total_mass_kg` when no combat/visual-only parts are
      excluded (always true for the three canonical starter projects).
    - Separately lists `declared_or_estimate_lines` (`사용자 선언`/`추정`) and `procurement_needed_lines`
      (`"조달 필요"`), computes catalog fulfillment ratio, and sums ONLY cited (`Badge.CITE`) prices while
      marking all other lines `"가격 없음"`.
    """
    require_complete(project, BlockedOperation.COMPILE)
    ordered = canonical_order(project)
    digest = project_hash(ordered)
    design: DesignSpec = ordered.design

    parts_by_id: dict[str, PartDef] = {p.id: p for p in design.parts}
    materials_by_id: dict[str, Material] = {m.id: m for m in design.materials}

    # Resolve export policy for every part in the project (combat safety line + visual-only detection).
    part_policies: dict[str, ExportPolicyKind] = {p.id: _resolve_export_policy(p) for p in design.parts}

    # Partition instances by policy before computing mass so visual-only shape-less parts do not crash assembly_mass.
    exportable_instances: list[Instance] = []
    combat_instances_by_part: dict[str, list[Instance]] = defaultdict(list)
    visual_instances_by_part: dict[str, list[Instance]] = defaultdict(list)

    for inst in design.instances:
        policy = part_policies[inst.part]
        if policy is ExportPolicyKind.GAME_ONLY:
            combat_instances_by_part[inst.part].append(inst)
        elif policy is ExportPolicyKind.VISUAL_ONLY:
            visual_instances_by_part[inst.part].append(inst)
        else:
            exportable_instances.append(inst)

    # Compute exact per-instance mass using `assembly_mass` for all instances whose part has a shape recipe.
    # For projects with only standard parametric parts (e.g. starters), this runs on the exact full design.
    has_shapeless_visual = any(parts_by_id[pid].shape is None for pid in visual_instances_by_part)
    if not has_shapeless_visual:
        try:
            full_am = assembly_mass(design, cache=cache)
        except ShapeError as e:
            raise BomGenerationError(f"cannot compute assembly mass for BOM: {e}") from e
        inst_mass_map = {row.instance: row for row in full_am.instances}
        project_total_mass = _clean_zero(full_am.total.value)
    else:
        # Compute mass for all instances that have a shape (all exportable + any shaped combat/visual instances).
        shaped_instances = tuple(inst for inst in design.instances if parts_by_id[inst.part].shape is not None)
        shaped_design = DesignSpec(
            materials=design.materials,
            parts=design.parts,
            instances=shaped_instances,
        )
        try:
            shaped_am = assembly_mass(shaped_design, cache=cache)
        except ShapeError as e:
            raise BomGenerationError(f"cannot compute assembly mass for BOM: {e}") from e
        inst_mass_map = {row.instance: row for row in shaped_am.instances}
        project_total_mass = _clean_zero(shaped_am.total.value)

    # Catalog lookups
    lib_dir = library_dir if library_dir is not None else LIBRARY_DIR
    lib_hashes = library_hashes(lib_dir)
    mat_hashes = material_catalog_hashes()
    mat_catalog_ids = {e.material.id for e in load_material_catalog().entries}

    part_diff_ids = {d.id for d in catalog_differences(ordered, lib_hashes) if d.kind == "part"}
    mat_diff_ids = {d.id for d in catalog_differences(ordered, mat_hashes) if d.kind == "material"}

    # Price quotes (strict V5: never fabricate)
    quotes_by_part, currency = _index_price_quotes(price_quotes)

    # Aggregate exportable instances into deterministic BOM lines
    groups: dict[tuple[Any, ...], list[tuple[Instance, tuple[BomParameterEntry, ...], tuple[BomSpecEntry, ...]]]] = (
        defaultdict(list)
    )
    for inst in exportable_instances:
        part = parts_by_id[inst.part]
        params = _resolved_parameters(part, inst)
        specs = _spec_entries(part)
        key = _grouping_key(part, inst, params, specs)
        groups[key].append((inst, params, specs))

    lines: list[BomLine] = []
    line_seq_by_part: dict[str, int] = defaultdict(int)
    exportable_mass_badges: list[Badge] = []

    for key in sorted(groups.keys()):
        entries = sorted(groups[key], key=lambda item: item[0].id)
        first_inst, first_params, first_specs = entries[0]
        part = parts_by_id[first_inst.part]
        mat = materials_by_id[first_inst.material] if first_inst.material is not None else None
        group_insts = tuple(item[0] for item in entries)
        inst_ids = tuple(inst.id for inst in group_insts)

        line_seq_by_part[part.id] += 1
        line_id = f"bom:{part.id}:{line_seq_by_part[part.id]}"

        per_masses = [inst_mass_map[iid].mass for iid in inst_ids]
        per_vols = [inst_mass_map[iid].properties.volume.value for iid in inst_ids]
        total_mass = _clean_zero(math.fsum(per_masses))
        unit_mass = _clean_zero(per_masses[0])
        total_vol = _clean_zero(math.fsum(per_vols))
        unit_vol = _clean_zero(per_vols[0])

        # Collect all V5 badges contributing to this BOM line
        badges: list[Badge] = []
        for iid in inst_ids:
            m_badges = inst_mass_map[iid].properties.derivation.input_badges
            badges.extend(m_badges)
            exportable_mass_badges.extend(m_badges)
        for p_entry in first_params:
            badges.append(p_entry.badge)
        for s_entry in first_specs:
            badges.append(s_entry.badge)
        if mat is not None:
            badges.append(mat.density.badge)

        ordered_badges = _order_badges(badges)
        weak = weakest(ordered_badges)
        has_weak_assumption = any(b in _WEAK_ASSUMPTION_BADGES for b in ordered_badges)

        # Catalog fulfillment & procurement status
        in_lib = ("part", part.id) in lib_hashes
        part_differs = part.id in part_diff_ids
        mat_in_cat: bool | None = None
        mat_differs = False
        if mat is not None:
            mat_in_cat = mat.id in mat_catalog_ids
            mat_differs = mat.id in mat_diff_ids

        procurement_reasons: list[str] = []
        if not in_lib:
            catalog_status = CatalogStatus.CUSTOM_SPEC
            procurement_reasons.append("카탈로그에 없는 부품 정의")
        elif part_differs:
            catalog_status = CatalogStatus.CATALOG_MODIFIED
            procurement_reasons.append(f"부품 정의가 {CATALOG_DIFFERS_LABEL}")
        else:
            catalog_status = CatalogStatus.CATALOG_MATCH

        if mat is not None:
            if not mat_in_cat:
                procurement_reasons.append(f"카탈로그에 없는 재료 ({mat.id})")
            elif mat_differs:
                procurement_reasons.append(f"재료 물성이 {CATALOG_DIFFERS_LABEL} ({mat.id})")

        procurement_needed = bool(procurement_reasons)

        # Pricing (strict V5: cite-only enters cited total; everything else is "가격 없음")
        quote = quotes_by_part.get(part.id)
        if quote is None:
            price_status = PriceStatus.NO_PRICE
            price_label = NO_PRICE_LABEL
            unit_price = None
            extended_price = None
            price_currency = None
            price_badge = None
            price_source_ref = None
            price_source_locator = None
            price_source_url = None
            included_in_cited = False
        elif quote.badge is Badge.CITE:
            price_status = PriceStatus.CITED
            price_label = f"{quote.currency} {_clean_zero(quote.unit_price * len(inst_ids)):.2f} ({BADGE_LABEL_KO[Badge.CITE]})"
            unit_price = _clean_zero(quote.unit_price)
            extended_price = _clean_zero(quote.unit_price * len(inst_ids))
            price_currency = quote.currency
            price_badge = quote.badge
            price_source_ref = quote.source.ref
            price_source_locator = quote.source.locator
            price_source_url = quote.source.url
            included_in_cited = True
        else:
            price_status = PriceStatus.NON_CITED_REFERENCE
            price_label = f"{NO_PRICE_LABEL} (비인용 {BADGE_LABEL_KO[quote.badge]} 참고값 미합산)"
            unit_price = _clean_zero(quote.unit_price)
            extended_price = _clean_zero(quote.unit_price * len(inst_ids))
            price_currency = quote.currency
            price_badge = quote.badge
            price_source_ref = quote.source.ref
            price_source_locator = quote.source.locator
            price_source_url = quote.source.url
            included_in_cited = False

        status_badges: list[str] = [BADGE_LABEL_KO[b] for b in ordered_badges]
        if procurement_needed:
            status_badges.append(PROCUREMENT_NEEDED_LABEL)
        if part_differs or mat_differs:
            status_badges.append(CATALOG_DIFFERS_LABEL)
        if not included_in_cited:
            status_badges.append(NO_PRICE_LABEL)

        lines.append(
            BomLine(
                line_id=line_id,
                part_id=part.id,
                part_name=part.name,
                role=part.role,
                quantity=len(inst_ids),
                instance_ids=inst_ids,
                material_id=mat.id if mat is not None else None,
                material_name=mat.name if mat is not None else None,
                material_badge=mat.density.badge if mat is not None else None,
                material_source_ref=mat.density.source.ref if mat is not None else None,
                uses_declared_mass=part.mass_parameter is not None,
                unit_mass_kg=unit_mass,
                total_mass_kg=total_mass,
                unit_volume_m3=unit_vol,
                total_volume_m3=total_vol,
                parameters=first_params,
                specs=first_specs,
                part_definition_hash=definition_hash(part),
                catalog_status=catalog_status,
                in_shipped_library=in_lib,
                catalog_differs=part_differs,
                material_in_catalog=mat_in_cat,
                procurement_needed=procurement_needed,
                procurement_reasons=tuple(procurement_reasons),
                has_declared_or_estimate=has_weak_assumption,
                input_badges=ordered_badges,
                input_badge_labels_ko=tuple(BADGE_LABEL_KO[b] for b in ordered_badges),
                weakest_badge=weak,
                weakest_badge_label_ko=BADGE_LABEL_KO[weak],
                sources=_collect_line_sources(part, mat, group_insts),
                price_status=price_status,
                price_label=price_label,
                unit_price=unit_price,
                extended_price=extended_price,
                price_currency=price_currency,
                price_badge=price_badge,
                price_source_ref=price_source_ref,
                price_source_locator=price_source_locator,
                price_source_url=price_source_url,
                included_in_cited_price_total=included_in_cited,
                status_badges=tuple(dict.fromkeys(status_badges)),
            )
        )

    # Blocked combat parts summary (always excluded from BOM lines and mass)
    blocked_combat: list[BlockedCombatPartEntry] = []
    for pid in sorted(combat_instances_by_part.keys()):
        part = parts_by_id[pid]
        c_insts = sorted(combat_instances_by_part[pid], key=lambda i: i.id)
        c_ids = tuple(i.id for i in c_insts)
        c_mass = _clean_zero(math.fsum(inst_mass_map[iid].mass for iid in c_ids if iid in inst_mass_map))
        blocked_combat.append(
            BlockedCombatPartEntry(
                part_id=part.id,
                part_name=part.name,
                export_policy=ExportPolicyKind.GAME_ONLY,
                quantity=len(c_ids),
                instance_ids=c_ids,
                excluded_mass_kg=c_mass,
                reason=COMBAT_EXPORT_BLOCKED_REASON_KO,
            )
        )

    # Imported GLB visual meshes (from visual_only parts + explicit visual_meshes)
    visual_entries: list[VisualMeshBomEntry] = []
    for pid in sorted(visual_instances_by_part.keys()):
        part = parts_by_id[pid]
        v_insts = sorted(visual_instances_by_part[pid], key=lambda i: i.id)
        v_ids = tuple(i.id for i in v_insts)
        # Pick representative provenance from part parameters/specs/shape
        prov_badge = Badge.DECLARED
        prov_ref = f"visual_only part {part.id}"
        prov_license = None
        if part.shape is not None:
            prov_badge = part.shape.badge
            prov_ref = part.shape.source.ref
            prov_license = part.shape.source.license
        elif part.parameters:
            prov_badge = part.parameters[0].default.badge
            prov_ref = part.parameters[0].default.source.ref
            prov_license = part.parameters[0].default.source.license
        elif part.specs:
            prov_badge = part.specs[0].badge
            prov_ref = part.specs[0].source.ref
            prov_license = part.specs[0].source.license
        visual_entries.append(
            VisualMeshBomEntry(
                asset_id=f"part:{part.id}",
                name=part.name,
                filename=None,
                part_id=part.id,
                instance_ids=v_ids,
                quantity=len(v_ids),
                sha256=None,
                badge=prov_badge,
                badge_label_ko=BADGE_LABEL_KO[prov_badge],
                source_ref=prov_ref,
                source_license=prov_license,
                fabrication_notice=VISUAL_MESH_NOT_FABRICABLE_LABEL,
            )
        )

    seen_visual_ids = {e.asset_id for e in visual_entries}
    coerced_meshes = sorted((_coerce_visual_mesh_ref(m) for m in visual_meshes), key=lambda m: (m.asset_id, m.name))
    for vm in coerced_meshes:
        if vm.asset_id in seen_visual_ids:
            raise BomGenerationError(f"duplicate visual mesh asset_id {vm.asset_id!r}")
        seen_visual_ids.add(vm.asset_id)
        qty = len(vm.instance_ids) if vm.instance_ids else 1
        visual_entries.append(
            VisualMeshBomEntry(
                asset_id=vm.asset_id,
                name=vm.name,
                filename=vm.filename,
                part_id=vm.part_id,
                instance_ids=tuple(sorted(vm.instance_ids)),
                quantity=qty,
                sha256=vm.sha256,
                badge=vm.badge,
                badge_label_ko=BADGE_LABEL_KO[vm.badge],
                source_ref=vm.source_ref,
                source_license=vm.source_license,
                fabrication_notice=VISUAL_MESH_NOT_FABRICABLE_LABEL,
            )
        )

    # Separate groupings required by HW-01a DoD
    declared_or_estimate = tuple(ln for ln in lines if ln.has_declared_or_estimate)
    procurement_needed = tuple(ln for ln in lines if ln.procurement_needed)

    # Mass totals (exact math.fsum)
    exportable_total_mass = _clean_zero(math.fsum(ln.total_mass_kg for ln in lines))
    blocked_combat_mass = _clean_zero(math.fsum(b.excluded_mass_kg for b in blocked_combat))
    mass_matches = (
        len(blocked_combat) == 0
        and len(visual_instances_by_part) == 0
        and math.isclose(exportable_total_mass, project_total_mass, rel_tol=1e-12, abs_tol=1e-12)
    )

    ordered_mass_badges = _order_badges(exportable_mass_badges)
    mass_weak = weakest(ordered_mass_badges) if ordered_mass_badges else None

    # Catalog fulfillment summary
    total_exp_lines = len(lines)
    proc_line_count = len(procurement_needed)
    matched_line_count = total_exp_lines - proc_line_count
    line_ratio = _clean_zero(matched_line_count / total_exp_lines) if total_exp_lines > 0 else None

    total_exp_insts = sum(ln.quantity for ln in lines)
    proc_inst_count = sum(ln.quantity for ln in procurement_needed)
    matched_inst_count = total_exp_insts - proc_inst_count
    inst_ratio = _clean_zero(matched_inst_count / total_exp_insts) if total_exp_insts > 0 else None

    headline = (
        f"카탈로그 충족 {matched_line_count}/{total_exp_lines}줄"
        if total_exp_lines > 0
        else "내보내기 대상 부품 없음 (0/0줄)"
    )

    fulfillment = CatalogFulfillmentSummary(
        total_exportable_lines=total_exp_lines,
        catalog_matched_lines=matched_line_count,
        procurement_needed_lines=proc_line_count,
        line_fulfillment_ratio=line_ratio,
        total_exportable_instances=total_exp_insts,
        catalog_matched_instances=matched_inst_count,
        procurement_needed_instances=proc_inst_count,
        instance_fulfillment_ratio=inst_ratio,
        headline=headline,
    )

    # Cited-only price summary
    cited_costs = [ln.extended_price for ln in lines if ln.included_in_cited_price_total and ln.extended_price is not None]
    non_cited_ref_count = sum(1 for ln in lines if ln.price_status is PriceStatus.NON_CITED_REFERENCE)
    no_price_count = sum(1 for ln in lines if not ln.included_in_cited_price_total)
    cited_total = _clean_zero(math.fsum(cited_costs)) if cited_costs else None
    all_cited = total_exp_lines > 0 and no_price_count == 0
    if cited_total is None:
        price_display = NO_PRICE_LABEL
    elif all_cited:
        price_display = f"{currency} {cited_total:.2f} ({BADGE_LABEL_KO[Badge.CITE]} 전체 합산)"
    else:
        price_display = f"{currency} {cited_total:.2f} ({BADGE_LABEL_KO[Badge.CITE]} {len(cited_costs)}/{total_exp_lines}줄 합산 · 나머지 {NO_PRICE_LABEL})"

    price_summary = BomPriceSummary(
        currency=currency,
        total_line_count=total_exp_lines,
        cited_line_count=len(cited_costs),
        no_price_line_count=no_price_count,
        non_cited_reference_line_count=non_cited_ref_count,
        cited_total=cited_total,
        all_lines_cited=all_cited,
        display_label=price_display,
    )

    labels: list[str] = [UNVERIFIED_HARDWARE_LABEL, CITED_PRICE_ONLY_RULE]
    if no_price_count > 0:
        labels.append(f"{NO_PRICE_LABEL} ({no_price_count}/{total_exp_lines}줄)")
    if proc_line_count > 0:
        labels.append(f"{PROCUREMENT_NEEDED_LABEL} ({proc_line_count}/{total_exp_lines}줄)")
    if visual_entries:
        labels.append(f"{VISUAL_MESH_NOT_FABRICABLE_LABEL} ({len(visual_entries)}건)")
    if blocked_combat:
        labels.append(f"대결 부품 제외 ({sum(b.quantity for b in blocked_combat)}개 인스턴스)")

    return BomReport(
        project_hash=digest,
        planet=ordered.world.planet,
        total_project_instance_count=len(design.instances),
        exportable_instance_count=total_exp_insts,
        blocked_combat_instance_count=sum(b.quantity for b in blocked_combat),
        visual_mesh_count=len(visual_entries),
        project_total_mass_kg=project_total_mass,
        total_mass_kg=exportable_total_mass,
        blocked_combat_mass_kg=blocked_combat_mass,
        mass_matches_project_total=mass_matches,
        mass_input_badges=ordered_mass_badges,
        mass_weakest_badge=mass_weak,
        lines=tuple(lines),
        declared_or_estimate_lines=declared_or_estimate,
        procurement_needed_lines=procurement_needed,
        visual_mesh_entries=tuple(visual_entries),
        blocked_combat_parts=tuple(blocked_combat),
        catalog_fulfillment=fulfillment,
        price_summary=price_summary,
        labels=tuple(labels),
    )


def bom_to_json(report: BomReport) -> str:
    """Serialize `BomReport` to canonical deterministic JSON (sorted keys, UTF-8, trailing newline)."""
    payload = report.model_dump(mode="json")
    return json.dumps(payload, indent=2, sort_keys=True, ensure_ascii=False) + "\n"


def _format_params_cell(params: tuple[BomParameterEntry, ...]) -> str:
    return "; ".join(f"{p.name}={repr(p.value)} {p.unit.value} [{p.badge_label_ko}]" for p in params)


def _format_specs_cell(specs: tuple[BomSpecEntry, ...]) -> str:
    return "; ".join(f"{s.name}={repr(s.value)} {s.unit.value} [{s.badge_label_ko}]" for s in specs)


def bom_to_csv(report: BomReport) -> str:
    """Serialize `BomReport` exportable lines, visual mesh notices, and summary row to deterministic CSV.

    Combat-blocked parts are NEVER written as BOM rows.
    """
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    writer.writerow(
        [
            "section",
            "line_id",
            "part_id",
            "part_name",
            "quantity",
            "material_id",
            "unit_mass_kg",
            "total_mass_kg",
            "parameters",
            "specs",
            "catalog_status",
            "procurement_needed",
            "has_declared_or_estimate",
            "weakest_badge",
            "value_badges",
            "price_status",
            "price_label",
            "unit_price",
            "extended_price",
            "currency",
            "sources",
            "status_badges",
        ]
    )

    for ln in report.lines:
        sources_cell = " | ".join(f"{s.field}:{s.badge_label_ko}:{s.ref}" for s in ln.sources)
        writer.writerow(
            [
                "bom",
                ln.line_id,
                ln.part_id,
                ln.part_name,
                ln.quantity,
                ln.material_id or "",
                repr(ln.unit_mass_kg),
                repr(ln.total_mass_kg),
                _format_params_cell(ln.parameters),
                _format_specs_cell(ln.specs),
                ln.catalog_status.value,
                "true" if ln.procurement_needed else "false",
                "true" if ln.has_declared_or_estimate else "false",
                ln.weakest_badge_label_ko,
                " | ".join(ln.input_badge_labels_ko),
                ln.price_status.value,
                ln.price_label,
                "" if not ln.included_in_cited_price_total or ln.unit_price is None else repr(ln.unit_price),
                "" if not ln.included_in_cited_price_total or ln.extended_price is None else repr(ln.extended_price),
                "" if not ln.included_in_cited_price_total or ln.price_currency is None else ln.price_currency,
                sources_cell,
                " | ".join(ln.status_badges),
            ]
        )

    for vm in report.visual_mesh_entries:
        writer.writerow(
            [
                "visual_mesh",
                vm.asset_id,
                vm.part_id or "",
                vm.name,
                vm.quantity,
                "",
                "",
                "",
                "",
                "",
                "visual_only",
                "false",
                "true" if vm.badge in _WEAK_ASSUMPTION_BADGES else "false",
                vm.badge_label_ko,
                vm.badge_label_ko,
                PriceStatus.NO_PRICE.value,
                NO_PRICE_LABEL,
                "",
                "",
                "",
                vm.source_ref,
                vm.fabrication_notice,
            ]
        )

    writer.writerow(
        [
            "TOTAL",
            "total",
            report.project_hash,
            report.catalog_fulfillment.headline,
            report.exportable_instance_count,
            "",
            "",
            repr(report.total_mass_kg),
            "",
            "",
            ""
            if report.catalog_fulfillment.line_fulfillment_ratio is None
            else repr(report.catalog_fulfillment.line_fulfillment_ratio),
            str(report.catalog_fulfillment.procurement_needed_lines),
            str(len(report.declared_or_estimate_lines)),
            "" if report.mass_weakest_badge is None else BADGE_LABEL_KO[report.mass_weakest_badge],
            " | ".join(BADGE_LABEL_KO[b] for b in report.mass_input_badges),
            "cited_only",
            report.price_summary.display_label,
            "",
            "" if report.price_summary.cited_total is None else repr(report.price_summary.cited_total),
            report.price_summary.currency,
            CITED_PRICE_ONLY_RULE,
            " | ".join(report.labels),
        ]
    )

    return buf.getvalue()


__all__ = [
    "BOM_SCHEMA_VERSION",
    "CATALOG_DIFFERS_LABEL",
    "CITED_PRICE_ONLY_RULE",
    "COMBAT_EXPORT_BLOCKED_REASON_KO",
    "NO_PRICE_LABEL",
    "PROCUREMENT_NEEDED_LABEL",
    "UNVERIFIED_HARDWARE_LABEL",
    "VISUAL_MESH_NOT_FABRICABLE_LABEL",
    "BlockedCombatPartEntry",
    "BomGenerationError",
    "BomLine",
    "BomParameterEntry",
    "BomPriceSummary",
    "BomReport",
    "BomSourceRecord",
    "BomSpecEntry",
    "CatalogFulfillmentSummary",
    "CatalogStatus",
    "ExportPolicyKind",
    "PriceQuote",
    "PriceStatus",
    "VisualMeshBomEntry",
    "VisualMeshRef",
    "bom_to_csv",
    "bom_to_json",
    "generate_bom",
]
