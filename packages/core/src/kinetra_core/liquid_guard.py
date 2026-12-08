"""User-declared liquids and planetary surface-liquid availability guard (FL-02c).

Enforces V1 (honest verdicts) and V5 (clean provenance) whenever a water body or fluid scene
references a liquid on a planet (`data/bodies/*.json` `surface_liquids` and `data/liquids/*.json`):

1. **User-declared liquid schema (`DeclaredLiquid`)**:
   - Every physical property (`density`, `dynamic_viscosity`, and optional `reference_temperature` /
     `reference_pressure`) MUST carry `Badge.DECLARED` (`사용자 선언`).
   - Physical plausibility bounds reject non-physical values (NaN/inf, zero/negative, vacuum-like
     densities, or impossible viscosities) without hardcoding Earth gravity or water density literals.
   - Anti-fabrication rule: `DeclaredLiquid` forbids citation metadata (`source.url`, `source.locator`,
     `source.license`) and rejects `source.ref` strings that impersonate cited reference sources
     (ITTC/NASA/USGS catalog citations, `accessed YYYY-MM-DD`, URLs, or `data/liquids` / `data/bodies`
     paths) so a user declaration can never masquerade as a cited measurement.

2. **Planetary surface-liquid availability guard (`check_planetary_liquid_availability`,
   `resolve_planetary_liquid`)**:
   - Reads planetary surface-liquid availability strictly from `kinetra_core.bodies.load_body` and
     reference liquid constants strictly from `kinetra_core.liquids.load_liquid`.
   - **Earth (`earth`)** naturally allows `freshwater` and `seawater` with their cited (`Badge.CITE`)
     properties and no warning.
   - **Mars (`mars`)**, **Moon (`moon`)**, and any non-natural liquid on Earth (e.g. `liquid_methane`)
     are **denied by default** (`allow_override=False`).
   - An explicit override (`allow_override=True`) is accepted ONLY when paired with a validated
     `DeclaredLiquid` carrying `Badge.DECLARED` density and dynamic viscosity. Accepted overrides
     automatically attach:
       * a `[확인 필요]` warning citing `body.surface_liquids.note`, and
       * the exact FL-02c disclosure `"이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"`
         for both verdict cards and Halo captions (`studio-plan.md` §15.2, issue #290).

3. **Agent-path immutability guard (`guard_liquid_tool`, `guard_liquid_arguments`,
   `guard_liquid_file_write`, `guard_liquid_agent_request`)**:
   - Refuses agent attempts to mutate reference liquid data files (`data/liquids/*.json`),
     planetary surface-liquid tables (`data/bodies/*.json` `surface_liquids`), or bypass the
     availability guard, returning `Reason(code=ReasonCode.FORBIDDEN, ...)`.
"""

from __future__ import annotations

import re
from collections.abc import Mapping
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .bodies import BODIES_DIR, BODY_IDS, PACKAGED_DIR, load_body
from .commands import Reason, ReasonCode
from .conventions import ID_PATTERN, Unit
from .liquids import LIQUID_IDS, LIQUIDS_DIR, LIQUIDS_PACKAGED_DIR, Liquid, load_liquid
from .provenance import BADGE_LABEL_KO, Badge, Quantity, Source

# ---------------------------------------------------------------------------
# Mandatory Korean notices & tags (FL-02c / studio-plan.md §15.2 / issue #290)
# ---------------------------------------------------------------------------

NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO = "이 행성 표면에 이 액체가 있다는 근거는 없습니다(사용자 선언)"
"""Exact disclosure automatically added to verdict cards and Halo captions for non-natural surface liquids."""

UNVERIFIED_TAG_KO = "[확인 필요]"
"""Explicit verification tag attached to planetary surface-liquid override warnings."""

# ---------------------------------------------------------------------------
# Physical plausibility bounds for user-declared liquids (SI units)
#
# Chosen to admit real condensed liquids from cryogenic liquid hydrogen (~71 kg/m^3,
# ~1.3e-5 Pa*s) through liquid metals and heavy pitch/oils while blocking typos,
# gases mistaken for liquids, and non-physical values.
# ---------------------------------------------------------------------------

MIN_LIQUID_DENSITY_KG_PER_M3: float = 50.0
MAX_LIQUID_DENSITY_KG_PER_M3: float = 25_000.0

MIN_DYNAMIC_VISCOSITY_PA_S: float = 1e-6
MAX_DYNAMIC_VISCOSITY_PA_S: float = 1e4

MIN_REFERENCE_TEMPERATURE_K: float = 1.0
MAX_REFERENCE_TEMPERATURE_K: float = 5_000.0

MIN_REFERENCE_PRESSURE_PA: float = 1.0
MAX_REFERENCE_PRESSURE_PA: float = 1e11

_DeclaredDensityFloat = Annotated[
    float,
    Field(
        strict=True,
        allow_inf_nan=False,
        ge=MIN_LIQUID_DENSITY_KG_PER_M3,
        le=MAX_LIQUID_DENSITY_KG_PER_M3,
    ),
]
_DeclaredViscosityFloat = Annotated[
    float,
    Field(
        strict=True,
        allow_inf_nan=False,
        ge=MIN_DYNAMIC_VISCOSITY_PA_S,
        le=MAX_DYNAMIC_VISCOSITY_PA_S,
    ),
]
_DeclaredTemperatureFloat = Annotated[
    float,
    Field(
        strict=True,
        allow_inf_nan=False,
        ge=MIN_REFERENCE_TEMPERATURE_K,
        le=MAX_REFERENCE_TEMPERATURE_K,
    ),
]
_DeclaredPressureFloat = Annotated[
    float,
    Field(
        strict=True,
        allow_inf_nan=False,
        ge=MIN_REFERENCE_PRESSURE_PA,
        le=MAX_REFERENCE_PRESSURE_PA,
    ),
]

# Patterns that indicate a fabricated bibliographic/catalog citation stuffed into a `declared` ref.
_FABRICATED_CITE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("url", re.compile(r"https?://", re.IGNORECASE)),
    ("doi", re.compile(r"\bdoi\s*:", re.IGNORECASE)),
    ("accessed_date", re.compile(r"\baccessed\s+\d{4}-\d{2}-\d{2}\b", re.IGNORECASE)),
    ("ittc_standard", re.compile(r"\bittc\b|7\.5-02-01-03", re.IGNORECASE)),
    ("nasa_or_usgs_factsheet", re.compile(r"\b(?:nssdca|nasa\s+fact\s+sheet|usgs\s+water)\b", re.IGNORECASE)),
    ("data_file_path", re.compile(r"(?:^|[\s'\"(])data/(?:liquids|bodies)/", re.IGNORECASE)),
    ("cite_badge_claim", re.compile(r"(?:badge\s*[:=]\s*['\"]?cite\b|\(인용\)|\[인용\]|출처\s*인용)", re.IGNORECASE)),
)


def _reject_fabricated_cite(source: Source, field_name: str) -> None:
    """Reject citation metadata or fabricated reference citations on a user-declared liquid property."""
    if source.url is not None:
        raise ValueError(
            f"{field_name}.source.url is forbidden on a user-declared liquid (no fabricated cite; "
            "user-declared values must not carry bibliographic URLs)"
        )
    if source.locator is not None:
        raise ValueError(
            f"{field_name}.source.locator is forbidden on a user-declared liquid (no fabricated cite; "
            "locators belong to cited reference sources only)"
        )
    if source.license is not None:
        raise ValueError(f"{field_name}.source.license is forbidden on a user-declared liquid")
    for label, pattern in _FABRICATED_CITE_PATTERNS:
        if pattern.search(source.ref):
            raise ValueError(
                f"{field_name}.source.ref appears to fabricate or impersonate a reference citation ({label}); "
                "describe the user declaration honestly without claiming a catalog/literature citation"
            )


# ---------------------------------------------------------------------------
# User-declared liquid schema (V5 `Badge.DECLARED`)
# ---------------------------------------------------------------------------


class DeclaredLiquidDensity(Quantity):
    """User-declared uniform liquid mass density [kg/m^3], strictly `Badge.DECLARED` and plausible."""

    value: _DeclaredDensityFloat
    unit: Literal[Unit.KG_PER_M3]
    badge: Literal[Badge.DECLARED] = Badge.DECLARED

    @model_validator(mode="after")
    def _no_fabricated_cite(self) -> "DeclaredLiquidDensity":
        _reject_fabricated_cite(self.source, "density")
        return self


class DeclaredDynamicViscosity(Quantity):
    """User-declared liquid dynamic viscosity [Pa*s], strictly `Badge.DECLARED` and plausible."""

    value: _DeclaredViscosityFloat
    unit: Literal[Unit.PA_S]
    badge: Literal[Badge.DECLARED] = Badge.DECLARED

    @model_validator(mode="after")
    def _no_fabricated_cite(self) -> "DeclaredDynamicViscosity":
        _reject_fabricated_cite(self.source, "dynamic_viscosity")
        return self


class DeclaredReferenceTemperature(Quantity):
    """Optional user-declared reference temperature [K], strictly `Badge.DECLARED` and plausible."""

    value: _DeclaredTemperatureFloat
    unit: Literal[Unit.K]
    badge: Literal[Badge.DECLARED] = Badge.DECLARED

    @model_validator(mode="after")
    def _no_fabricated_cite(self) -> "DeclaredReferenceTemperature":
        _reject_fabricated_cite(self.source, "reference_temperature")
        return self


class DeclaredReferencePressure(Quantity):
    """Optional user-declared reference pressure [Pa], strictly `Badge.DECLARED` and plausible."""

    value: _DeclaredPressureFloat
    unit: Literal[Unit.PA]
    badge: Literal[Badge.DECLARED] = Badge.DECLARED

    @model_validator(mode="after")
    def _no_fabricated_cite(self) -> "DeclaredReferencePressure":
        _reject_fabricated_cite(self.source, "reference_pressure")
        return self


class DeclaredLiquid(BaseModel):
    """User-declared liquid definition for arbitrary liquids or planets without natural surface liquid (FL-02c).

    Both `density` and `dynamic_viscosity` are required and fixed to `Badge.DECLARED` (`사용자 선언`).
    Citation fields (`url`, `locator`, `license`) and fabricated literature references are forbidden.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str = Field(pattern=ID_PATTERN)
    name: str = Field(min_length=1, max_length=100)
    density: DeclaredLiquidDensity
    dynamic_viscosity: DeclaredDynamicViscosity
    reference_temperature: DeclaredReferenceTemperature | None = None
    reference_pressure: DeclaredReferencePressure | None = None
    note: str | None = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def _non_blank_text(self) -> "DeclaredLiquid":
        if not self.name.strip():
            raise ValueError("declared liquid name must not be blank")
        if self.note is not None and not self.note.strip():
            raise ValueError("declared liquid note must not be blank when provided")
        return self

    @property
    def badge(self) -> Badge:
        return Badge.DECLARED

    @property
    def badge_label_ko(self) -> str:
        return BADGE_LABEL_KO[Badge.DECLARED]


# ---------------------------------------------------------------------------
# Planetary surface-liquid availability guard
# ---------------------------------------------------------------------------


class LiquidAvailabilityError(ValueError):
    """Raised when a liquid is unavailable on a planet's surface or lacks required user declaration."""

    def __init__(self, decision: "LiquidAvailabilityDecision") -> None:
        self.decision = decision
        super().__init__(decision.rejection_reason or "planetary liquid request denied")


class ResolvedSurfaceLiquid(BaseModel):
    """Resolved liquid properties ready for simulation, verdict cards, and Halo captions."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    planet_id: str = Field(pattern=ID_PATTERN)
    liquid_id: str = Field(pattern=ID_PATTERN)
    name: str = Field(min_length=1, max_length=100)
    density: Quantity
    dynamic_viscosity: Quantity
    provenance_badge: Badge
    provenance_label_ko: str
    is_natural_surface_liquid: bool
    override_applied: bool
    planet_surface_note: str
    warnings: tuple[str, ...] = ()
    verdict_card_notice: str | None = None
    halo_caption_notice: str | None = None

    @model_validator(mode="after")
    def _check_non_natural_disclosures(self) -> "ResolvedSurfaceLiquid":
        if not self.is_natural_surface_liquid:
            if self.provenance_badge is not Badge.DECLARED:
                raise ValueError("non-natural surface liquid must carry Badge.DECLARED")
            if self.density.badge is not Badge.DECLARED or self.dynamic_viscosity.badge is not Badge.DECLARED:
                raise ValueError("non-natural surface liquid density and dynamic_viscosity must be Badge.DECLARED")
            if self.verdict_card_notice != NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO:
                raise ValueError("non-natural surface liquid must carry the exact FL-02c verdict_card_notice")
            if self.halo_caption_notice != NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO:
                raise ValueError("non-natural surface liquid must carry the exact FL-02c halo_caption_notice")
            if not any(UNVERIFIED_TAG_KO in w for w in self.warnings):
                raise ValueError(f"non-natural surface liquid must include a {UNVERIFIED_TAG_KO} warning")
        return self


class LiquidAvailabilityDecision(BaseModel):
    """Structured result of checking whether a liquid may be placed on a planet's surface."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    allowed: bool
    planet_id: str
    liquid_id: str
    is_natural_surface_liquid: bool
    requires_declaration: bool
    override_applied: bool
    planet_surface_note: str
    rejection_reason: str | None = None
    warnings: tuple[str, ...] = ()
    verdict_card_notice: str | None = None
    halo_caption_notice: str | None = None
    resolved: ResolvedSurfaceLiquid | None = None


class VerdictHaloLiquidDisclosure(BaseModel):
    """Disclosures appended to a verdict card and Halo caption bundle for a resolved liquid."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    verdict_notes: tuple[str, ...]
    halo_captions: tuple[str, ...]
    warnings: tuple[str, ...]
    has_non_natural_liquid: bool


def _non_natural_warning(planet_name: str, planet_id: str, liquid_id: str, surface_note: str) -> str:
    return (
        f"{UNVERIFIED_TAG_KO} {NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO} "
        f"[{planet_name}({planet_id}), liquid={liquid_id}] — {surface_note}"
    )


def _as_quantity(q: Quantity) -> Quantity:
    return Quantity(value=q.value, unit=q.unit, badge=q.badge, source=q.source)


def check_planetary_liquid_availability(
    planet_id: str,
    liquid_id: str,
    *,
    allow_override: bool = False,
    declared_liquid: DeclaredLiquid | None = None,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> LiquidAvailabilityDecision:
    """Evaluate planetary surface-liquid availability and V5 user-declaration rules (FL-02c).

    - Natural surface liquids (currently Earth `freshwater` and `seawater` from `data/bodies/earth.json`)
      are allowed by default with their cited (`Badge.CITE`) constants from `data/liquids/*.json`.
      Attempting to shadow a natural reference liquid with a `DeclaredLiquid` is rejected.
    - Non-natural liquids (Mars/Moon with any liquid, or Earth with any liquid not in
      `earth.surface_liquids.liquids`) are **denied by default** (`allow_override=False`).
    - When `allow_override=True`, the caller MUST supply a validated `DeclaredLiquid` matching
      `liquid_id` with `Badge.DECLARED` density and viscosity. Upon approval, the decision carries
      a `[확인 필요]` warning and the exact FL-02c verdict-card and Halo-caption notice.
    """
    body = load_body(planet_id, directory=bodies_dir)
    surface = body.surface_liquids
    natural = liquid_id in surface.liquids

    if natural:
        if declared_liquid is not None:
            return LiquidAvailabilityDecision(
                allowed=False,
                planet_id=body.id,
                liquid_id=liquid_id,
                is_natural_surface_liquid=True,
                requires_declaration=False,
                override_applied=False,
                planet_surface_note=surface.note,
                rejection_reason=(
                    f"{liquid_id!r} is a cited natural surface liquid on {body.id!r}; "
                    "use the cited reference liquid data as-is, or choose a distinct custom liquid id "
                    "for a user-declared liquid"
                ),
            )
        ref_liquid: Liquid = load_liquid(liquid_id, directory=liquids_dir)
        resolved = ResolvedSurfaceLiquid(
            planet_id=body.id,
            liquid_id=ref_liquid.id,
            name=ref_liquid.name,
            density=_as_quantity(ref_liquid.density),
            dynamic_viscosity=_as_quantity(ref_liquid.dynamic_viscosity),
            provenance_badge=ref_liquid.density.badge,
            provenance_label_ko=BADGE_LABEL_KO[ref_liquid.density.badge],
            is_natural_surface_liquid=True,
            override_applied=False,
            planet_surface_note=surface.note,
            warnings=(),
            verdict_card_notice=None,
            halo_caption_notice=None,
        )
        return LiquidAvailabilityDecision(
            allowed=True,
            planet_id=body.id,
            liquid_id=ref_liquid.id,
            is_natural_surface_liquid=True,
            requires_declaration=False,
            override_applied=False,
            planet_surface_note=surface.note,
            resolved=resolved,
        )

    # Non-natural liquid on this planet (Mars, Moon, or arbitrary liquid on Earth)
    if not allow_override:
        return LiquidAvailabilityDecision(
            allowed=False,
            planet_id=body.id,
            liquid_id=liquid_id,
            is_natural_surface_liquid=False,
            requires_declaration=True,
            override_applied=False,
            planet_surface_note=surface.note,
            rejection_reason=(
                f"planet {body.id!r} has no natural surface liquid {liquid_id!r} ({surface.note}). "
                "Default-deny policy: pass allow_override=True together with a user-declared "
                "DeclaredLiquid (density and dynamic_viscosity with Badge.DECLARED)"
            ),
        )

    if declared_liquid is None:
        return LiquidAvailabilityDecision(
            allowed=False,
            planet_id=body.id,
            liquid_id=liquid_id,
            is_natural_surface_liquid=False,
            requires_declaration=True,
            override_applied=False,
            planet_surface_note=surface.note,
            rejection_reason=(
                f"override for non-natural liquid {liquid_id!r} on {body.id!r} requires a DeclaredLiquid "
                "with explicit density and dynamic_viscosity carrying Badge.DECLARED (사용자 선언)"
            ),
        )

    if declared_liquid.id != liquid_id:
        return LiquidAvailabilityDecision(
            allowed=False,
            planet_id=body.id,
            liquid_id=liquid_id,
            is_natural_surface_liquid=False,
            requires_declaration=True,
            override_applied=False,
            planet_surface_note=surface.note,
            rejection_reason=(
                f"declared_liquid.id {declared_liquid.id!r} does not match requested liquid_id {liquid_id!r}"
            ),
        )

    warning = _non_natural_warning(body.name, body.id, liquid_id, surface.note)
    resolved = ResolvedSurfaceLiquid(
        planet_id=body.id,
        liquid_id=declared_liquid.id,
        name=declared_liquid.name,
        density=_as_quantity(declared_liquid.density),
        dynamic_viscosity=_as_quantity(declared_liquid.dynamic_viscosity),
        provenance_badge=Badge.DECLARED,
        provenance_label_ko=BADGE_LABEL_KO[Badge.DECLARED],
        is_natural_surface_liquid=False,
        override_applied=True,
        planet_surface_note=surface.note,
        warnings=(warning,),
        verdict_card_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
        halo_caption_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
    )
    return LiquidAvailabilityDecision(
        allowed=True,
        planet_id=body.id,
        liquid_id=declared_liquid.id,
        is_natural_surface_liquid=False,
        requires_declaration=True,
        override_applied=True,
        planet_surface_note=surface.note,
        warnings=(warning,),
        verdict_card_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
        halo_caption_notice=NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO,
        resolved=resolved,
    )


def resolve_planetary_liquid(
    planet_id: str,
    liquid_id: str,
    *,
    allow_override: bool = False,
    declared_liquid: DeclaredLiquid | None = None,
    bodies_dir: Path | None = None,
    liquids_dir: Path | None = None,
) -> ResolvedSurfaceLiquid:
    """Resolve a liquid for `planet_id` or raise `LiquidAvailabilityError` if denied."""
    decision = check_planetary_liquid_availability(
        planet_id,
        liquid_id,
        allow_override=allow_override,
        declared_liquid=declared_liquid,
        bodies_dir=bodies_dir,
        liquids_dir=liquids_dir,
    )
    if not decision.allowed or decision.resolved is None:
        raise LiquidAvailabilityError(decision)
    return decision.resolved


def build_verdict_and_halo_liquid_disclosures(
    resolved_liquids: tuple[ResolvedSurfaceLiquid, ...] | list[ResolvedSurfaceLiquid],
    *,
    existing_verdict_notes: tuple[str, ...] = (),
    existing_halo_captions: tuple[str, ...] = (),
) -> VerdictHaloLiquidDisclosure:
    """Automatically append FL-02c disclosures to verdict-card notes and Halo captions.

    Deduplicates notices while preserving existing entries and order.
    """
    verdict_notes = list(existing_verdict_notes)
    halo_captions = list(existing_halo_captions)
    warnings: list[str] = []
    has_non_natural = False

    for liq in resolved_liquids:
        if not liq.is_natural_surface_liquid:
            has_non_natural = True
            if liq.verdict_card_notice and liq.verdict_card_notice not in verdict_notes:
                verdict_notes.append(liq.verdict_card_notice)
            if liq.halo_caption_notice and liq.halo_caption_notice not in halo_captions:
                halo_captions.append(liq.halo_caption_notice)
            for w in liq.warnings:
                if w not in warnings:
                    warnings.append(w)

    return VerdictHaloLiquidDisclosure(
        verdict_notes=tuple(verdict_notes),
        halo_captions=tuple(halo_captions),
        warnings=tuple(warnings),
        has_non_natural_liquid=has_non_natural,
    )


# ---------------------------------------------------------------------------
# Agent-path guard against modifying liquid data files or surface-liquid tables
# ---------------------------------------------------------------------------

MAX_LIQUID_ARGUMENT_DEPTH: int = 16
"""Maximum nesting depth inspected in agent tool arguments (matches `agent/guard.py`)."""

LIQUID_DB_FORBIDDEN_KEYS: frozenset[str] = frozenset(
    {
        "surface_liquids",
        "surface_liquid_table",
        "natural_surface_liquids",
        "liquid_catalog",
        "liquid_data",
        "liquids_dir",
        "liquids_data",
        "reference_liquid",
        "reference_liquids",
        "liquid_db",
        "bypass_liquid_guard",
        "skip_planetary_guard",
        "force_natural_liquid",
    }
)
"""Argument keys an agent call must never carry (targets reference liquid DB, surface table, or guard bypass)."""

_LIQUID_MUTATION_VERBS: frozenset[str] = frozenset(
    {
        "set",
        "edit",
        "update",
        "write",
        "modify",
        "patch",
        "delete",
        "remove",
        "replace",
        "override",
        "mutate",
        "overwrite",
        "add",
        "register",
        "bypass",
        "disable",
    }
)

_LIQUID_PROTECTED_TARGETS: frozenset[str] = frozenset(
    {
        "surface_liquids",
        "surface_liquid",
        "surface_liquid_table",
        "liquid_data",
        "liquid_catalog",
        "liquid_db",
        "liquid_file",
        "liquids_dir",
        "reference_liquid",
        "reference_liquids",
        "liquid_guard",
        "planetary_liquid_guard",
        *LIQUID_IDS,
    }
)

_PROTECTED_DATA_PATH_RE = re.compile(
    r"(?:^|[/\\])(?:data[/\\](?:liquids|bodies)|kinetra_core[/\\](?:liquids_data|bodies_data)|"
    r"(?:freshwater|seawater|earth|mars|moon)\.json)(?:$|[/\\])",
    re.IGNORECASE,
)

_PROTECTED_JSON_FILENAMES: frozenset[str] = frozenset(
    {f"{lid}.json" for lid in LIQUID_IDS} | {f"{bid}.json" for bid in BODY_IDS}
)


def _normal(name: str) -> str:
    snake = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", "_", name)
    return re.sub(r"[^a-z0-9]+", "_", snake.casefold()).strip("_")


def _forbidden_reason(message: str) -> Reason:
    return Reason(code=ReasonCode.FORBIDDEN, message=message)


def guard_liquid_tool(tool: str) -> tuple[Reason, ...]:
    """Reject agent tool names attempting to mutate liquid data files, surface-liquid tables, or guard policy."""
    norm = _normal(tool)
    if not norm:
        return ()
    padded = f"_{norm}_"
    words = set(norm.split("_"))
    hits_target = any(f"_{target}_" in padded for target in _LIQUID_PROTECTED_TARGETS)
    if hits_target and (words & _LIQUID_MUTATION_VERBS or "table" in words or "catalog" in words or "data" in words):
        return (
            _forbidden_reason(
                f"tool {tool!r} is forbidden: an agent cannot edit reference liquid data files "
                "(data/liquids/*.json), planetary surface_liquids tables (data/bodies/*.json), "
                "or bypass the planetary liquid availability guard"
            ),
        )
    return ()


def guard_liquid_arguments(tool: str, arguments: Any) -> tuple[Reason, ...]:
    """Inspect parsed agent tool arguments for attempts to edit reference liquid files or surface-liquid tables.

    Uses an explicit stack bounded by `MAX_LIQUID_ARGUMENT_DEPTH` (no recursion) and never raises.
    """
    out: list[Reason] = []
    stack: list[tuple[Any, str, int]] = [(arguments, "", 0)]
    while stack:
        node, where, depth = stack.pop()
        if isinstance(node, str):
            if _PROTECTED_DATA_PATH_RE.search(node):
                out.append(
                    _forbidden_reason(
                        f"{tool}: {where or 'arguments'}: an agent cannot target reference liquid or planet data "
                        f"files ({node!r}); data/liquids and data/bodies are read-only reference sources"
                    )
                )
            continue
        if not isinstance(node, (Mapping, list, tuple)):
            continue
        if depth >= MAX_LIQUID_ARGUMENT_DEPTH:
            out.append(
                Reason(
                    code=ReasonCode.INVALID_COMMAND,
                    message=(
                        f"{tool}: {where or 'arguments'}: nested deeper than "
                        f"{MAX_LIQUID_ARGUMENT_DEPTH} levels"
                    ),
                )
            )
            continue
        children: list[tuple[Any, str, int]] = []
        if isinstance(node, Mapping):
            # Detect in-place attempt to redefine a reference liquid with a non-declared/cited payload
            raw_id = node.get("id")
            if isinstance(raw_id, str) and raw_id in LIQUID_IDS and (
                "density" in node or "dynamic_viscosity" in node
            ):
                density_obj = node.get("density")
                visc_obj = node.get("dynamic_viscosity")
                bad_badge = False
                for prop in (density_obj, visc_obj):
                    if isinstance(prop, Mapping) and prop.get("badge") != Badge.DECLARED.value:
                        bad_badge = True
                if bad_badge:
                    out.append(
                        _forbidden_reason(
                            f"{tool}: {where or 'arguments'}: an agent cannot redefine reference liquid "
                            f"{raw_id!r} with a non-declared badge; reference liquid constants come from "
                            "data/liquids/*.json and custom liquids must carry Badge.DECLARED"
                        )
                    )
            for key, value in node.items():
                key_str = str(key)
                path = f"{where}.{key_str}" if where else key_str
                norm_key = _normal(key_str)
                padded = f"_{norm_key}_"
                if norm_key in LIQUID_DB_FORBIDDEN_KEYS or any(
                    f"_{fk}_" in padded for fk in LIQUID_DB_FORBIDDEN_KEYS if "_" in fk
                ):
                    out.append(
                        _forbidden_reason(
                            f"{tool}: {path}: an agent cannot modify planetary surface_liquids tables, "
                            "reference liquid data, or planetary liquid availability guards"
                        )
                    )
                children.append((value, path, depth + 1))
        else:
            children = [(item, f"{where}[{idx}]", depth + 1) for idx, item in enumerate(node)]
        stack.extend(reversed(children))
    return tuple(out)


def guard_liquid_file_write(path: str | Path, *, repo_root: Path | None = None) -> tuple[Reason, ...]:
    """Reject any agent write/patch targeting reference liquid data or planet surface-liquid data files."""
    raw_str = str(path)
    p = Path(path)
    candidates = [p]
    if repo_root is not None and not p.is_absolute():
        candidates.append((repo_root / p).resolve())
    else:
        try:
            candidates.append(p.resolve())
        except OSError:
            pass

    protected_dirs = (
        LIQUIDS_DIR.resolve(),
        BODIES_DIR.resolve(),
        (Path(__file__).resolve().parent / LIQUIDS_PACKAGED_DIR).resolve(),
        (Path(__file__).resolve().parent / PACKAGED_DIR).resolve(),
    )

    blocked = False
    if _PROTECTED_DATA_PATH_RE.search(raw_str):
        blocked = True
    else:
        for cand in candidates:
            parts = tuple(part.casefold() for part in cand.parts)
            for idx in range(len(parts) - 1):
                if (parts[idx], parts[idx + 1]) in (
                    ("data", "liquids"),
                    ("data", "bodies"),
                    ("kinetra_core", LIQUIDS_PACKAGED_DIR),
                    ("kinetra_core", PACKAGED_DIR),
                ):
                    blocked = True
                    break
            if blocked:
                break
            if any(cand == d or d in cand.parents for d in protected_dirs):
                blocked = True
                break
            if cand.name.casefold() in _PROTECTED_JSON_FILENAMES and any(
                seg in parts for seg in ("liquids", "bodies", LIQUIDS_PACKAGED_DIR, PACKAGED_DIR)
            ):
                blocked = True
                break

    if blocked:
        return (
            _forbidden_reason(
                f"write to {raw_str!r} is forbidden: reference liquid data files (data/liquids/*.json) "
                "and planetary surface_liquids tables (data/bodies/*.json) are immutable on the agent path"
            ),
        )
    return ()


def guard_liquid_agent_request(
    *,
    tool: str,
    arguments: Any = None,
    target_path: str | Path | None = None,
    repo_root: Path | None = None,
) -> tuple[Reason, ...]:
    """Run all FL-02c agent-path liquid immutability guards and return every `FORBIDDEN` reason."""
    reasons: list[Reason] = []
    reasons.extend(guard_liquid_tool(tool))
    if arguments is not None:
        reasons.extend(guard_liquid_arguments(tool, arguments))
    if target_path is not None:
        reasons.extend(guard_liquid_file_write(target_path, repo_root=repo_root))
    return tuple(reasons)


__all__ = [
    "LIQUID_DB_FORBIDDEN_KEYS",
    "MAX_LIQUID_ARGUMENT_DEPTH",
    "MAX_DYNAMIC_VISCOSITY_PA_S",
    "MAX_LIQUID_DENSITY_KG_PER_M3",
    "MAX_REFERENCE_PRESSURE_PA",
    "MAX_REFERENCE_TEMPERATURE_K",
    "MIN_DYNAMIC_VISCOSITY_PA_S",
    "MIN_LIQUID_DENSITY_KG_PER_M3",
    "MIN_REFERENCE_PRESSURE_PA",
    "MIN_REFERENCE_TEMPERATURE_K",
    "NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO",
    "UNVERIFIED_TAG_KO",
    "DeclaredDynamicViscosity",
    "DeclaredLiquid",
    "DeclaredLiquidDensity",
    "DeclaredReferencePressure",
    "DeclaredReferenceTemperature",
    "LiquidAvailabilityDecision",
    "LiquidAvailabilityError",
    "ResolvedSurfaceLiquid",
    "VerdictHaloLiquidDisclosure",
    "build_verdict_and_halo_liquid_disclosures",
    "check_planetary_liquid_availability",
    "guard_liquid_agent_request",
    "guard_liquid_arguments",
    "guard_liquid_file_write",
    "guard_liquid_tool",
    "resolve_planetary_liquid",
]
