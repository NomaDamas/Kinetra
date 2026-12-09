"""Catalog entry onboarding validator, legacy migration engine, and CLI (HW-01c, #346).

    validate_catalog_submission(submission, *, ...) -> CatalogOnboardingReport
    validate_catalog_bundle(entries, *, ...) -> CatalogOnboardingReport
    validate_shipped_library(library_dir=None, *, ...) -> CatalogOnboardingReport
    migrate_legacy_catalog(legacy_documents, *, ...) -> LegacyMigrationResult
    catalog_onboarding_json_schema() -> dict[str, Any]
    catalog_onboarding_to_json(report) -> str

CLI:
    uv run python -m kinetra_engine.export.catalog_onboarding validate <path...> [--json] [--strict-primary-source]
    uv run python -m kinetra_engine.export.catalog_onboarding migrate-legacy <dir_or_files...> [--out <path>] [--json]
    uv run python -m kinetra_engine.export.catalog_onboarding schema [--out <path>]

Implements V2 (상상에서 현실까지), V5 (깨끗한 출처), HW-02a (`export_policy`), and the combat safety line
(`docs/process/combat-safety-line.md`) for catalog governance:

1. **V5 Primary-Source Citation & Access-Date Enforcement**:
   - Every catalog entry submission must provide a primary-source citation (`source.ref`, `source.url`
     with `https://` or `http://`, `source.locator`, and an ISO-8601 `accessed_on` date `YYYY-MM-DD`).
   - Rejects empty, whitespace-only, or placeholder source fields (`TBD`, `TODO`, `N/A`, `unknown`,
     `출처 없음`, `미정`, etc.) and rejects non-primary / secondary aggregator domains (e.g. Wikipedia,
     blogs, generic encyclopedias) when `require_primary_source=True` (default).
   - Rejects `Badge.SIM` in static catalog entries and ensures `Badge.CITE` entries carry valid URL/locator.

2. **Closed SI Unit Vocabulary (`kinetra_core.Unit`)**:
   - Every numeric specification and parameter must declare an SI unit from `kinetra_core.Unit`
     (`m`, `kg`, `s`, `N`, `N*m`, `rad/s`, `V`, `A`, `J`, `W`, `Pa`, `kg/m^3`, `kg/s`, `1`, etc.).
   - Non-SI legacy units (`mm`, `g`, `lbm`, `lbf`, `rpm`, `bar`, `psi`, `L`, `Wh`, `Wh/kg`, `MPa`, `GPa`, `USD`)
     are rejected with explicit SI conversion hints.

3. **SPDX License Compliance (`kinetra_core.spdx.check_spdx`)**:
   - Every catalog submission and attached external asset/datasheet carries a validated SPDX license
     expression over the repository allowlist (`ALLOWED_LICENSES` / `ALLOWED_EXCEPTIONS`).
   - Banned tokens (`NC`, `NOASSERTION`, `NONE`, `UNKNOWN`) and `LicenseRef-*` without
     `"LicenseRef 사유: <내용>"` are rejected.
   - Optional `assets/LEDGER.csv` cross-check verifies that any repository-tracked asset referenced by
     a submission has a matching `kind=asset` ledger row with matching license and SHA-256 hash.

4. **Export Policy & Combat Safety Line (`kinetra_core.export_policy`)**:
   - Every catalog submission must explicitly declare `export_policy` (`"exportable"`, `"visual_only"`,
     or `"game_only"`).
   - Combat-mode parts (`launcher`, `projectile`, `armor_plate`) MUST declare `export_policy="game_only"`;
     any other value fails validation with ZERO bypass flags (`docs/process/combat-safety-line.md` §1.5, §3).
   - Visual-only parts MUST declare `export_policy="visual_only"`.
   - Real-weapon system names/designations and prohibited safety-line topics (explosives/propellant
     chemistry, warheads/fuzes, real-weapon guidance/fire-control, weapon fabrication instructions)
     are unconditionally rejected.

5. **Legacy Catalog Migration (`migrate_legacy_catalog`)**:
   - Audits legacy-v0 catalog JSON files (`components_*.json`, `*.json`, `costs.json`) and separates
     every item into:
     * `migrated` (verified primary-source vendor/engineering specs converted cleanly to SI + V5 `CatalogSubmission`),
     * `dropped` (unverified, missing/null source URL, secondary/Wikipedia-only, out-of-scope pricing/cost
       anchors, or incomplete null-value entries), each with explicit machine-readable `DropReasonCode`
       and human-readable justification (`reason`).
   - Deterministic, sorted JSON output with zero hardcoded planet gravity or liquid density literals.

Out of scope (HW-01c):
- Kit cost/pricing procurement (K-01), automated price scraping, vendor stock/inventory checks.
- Live HTTP network fetches (validation is strictly offline and deterministic).
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import re
import sys
from collections.abc import Iterable, Mapping, Sequence
from datetime import date
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from kinetra_core import (
    Badge,
    PartDef,
    PartRole,
    Quantity,
    Source,
    Unit,
)
from kinetra_core.conventions import ID_PATTERN, NAME_PATTERN
from kinetra_core.export_policy import (
    COMBAT_EXPORT_DENIED_REASON_KO,
    COMBAT_PART_CATEGORIES,
    VISUAL_ONLY_CATEGORIES,
    ExportPolicy,
    PartCategory,
    has_real_weapon_designation,
    infer_part_category,
    validate_catalog_part_policy,
)
from kinetra_core.spdx import SpdxError, check_spdx
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from ..parts.ledger_entry import LedgerEntry, LedgerEntryError, LedgerKind, read_ledger_entries
from ..parts.library import LIBRARY_DIR

CATALOG_ONBOARDING_SCHEMA_VERSION = "1.0.0"
CATALOG_ONBOARDING_FORMAT = "kinetra.catalog_onboarding_report.v1"
CATALOG_SUBMISSION_FORMAT = "kinetra.catalog_submission.v1"
LEGACY_MIGRATION_FORMAT = "kinetra.legacy_catalog_migration.v1"

# ---------------------------------------------------------------------------
# Constants, vocabularies, and anti-placeholder / safety-line patterns
# ---------------------------------------------------------------------------

_ID_RE = re.compile(ID_PATTERN)
_NAME_RE = re.compile(NAME_PATTERN)
_ISO_DATE_RE = re.compile(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}$")
_ACCESS_DATE_IN_TEXT_RE = re.compile(r"\b(?:accessed|checked[_\s]?on|열람일)[:\s]+([0-9]{4}-[0-9]{2}-[0-9]{2})\b", re.IGNORECASE)

# Closed SI unit string map from kinetra_core.Unit
SI_UNIT_VALUES: frozenset[str] = frozenset(u.value for u in Unit)

# Common non-SI units seen in vendor datasheets / legacy-v0 catalogs with conversion guidance.
# Note: conversion hints are pure text; zero hardcoded planet gravity or liquid density numeric literals.
NON_SI_UNIT_HINTS: Mapping[str, str] = {
    "mm": "Convert millimetres to metres ('m', x 1e-3).",
    "cm": "Convert centimetres to metres ('m', x 1e-2).",
    "in": "Convert inches to metres ('m', x 0.0254).",
    "inch": "Convert inches to metres ('m', x 0.0254).",
    "ft": "Convert feet to metres ('m', x 0.3048).",
    "g": "Convert grams to kilograms ('kg', x 1e-3).",
    "lbm": "Convert pounds-mass to kilograms ('kg', x 0.45359237).",
    "lb": "Convert pounds to SI ('kg' for mass or 'N' for force).",
    "lbf": "Convert pounds-force to newtons ('N', x 4.4482216152605).",
    "kgf": "Convert kilogram-force to newtons ('N') using standard conversion from datasheet.",
    "kg*mm": "Convert kgf*mm torque to 'N*m'.",
    "kgf*cm": "Convert kgf*cm torque to 'N*m'.",
    "rpm": "Convert RPM to 'rad/s' (x 2*pi/60).",
    "deg": "Convert degrees to 'rad' (x pi/180).",
    "deg/s": "Convert deg/s to 'rad/s' (x pi/180).",
    "bar": "Convert bar to pascals ('Pa', x 1e5).",
    "psi": "Convert psi to pascals ('Pa', x 6894.757293168).",
    "psia": "Convert psia to pascals ('Pa', x 6894.757293168).",
    "mpa": "Convert MPa to pascals ('Pa', x 1e6).",
    "gpa": "Convert GPa to pascals ('Pa', x 1e9).",
    "kpa": "Convert kPa to pascals ('Pa', x 1e3).",
    "l": "Convert litres to cubic metres ('m^3', x 1e-3).",
    "ml": "Convert millilitres to cubic metres ('m^3', x 1e-6).",
    "lpm": "Convert L/min to SI flow ('m^3/s' or mass flow 'kg/s').",
    "wh": "Convert watt-hours to joules ('J', x 3600).",
    "kwh": "Convert kilowatt-hours to joules ('J', x 3.6e6).",
    "mah": "Convert mAh at nominal voltage to energy in joules ('J').",
    "wh/kg": "Specific energy is not a closed Unit; store mass ('kg') and energy_capacity ('J').",
    "usd": "Pricing/cost currency is out of scope for HW-01c (handled in K-01 with cited PriceQuote).",
    "krw": "Pricing/cost currency is out of scope for HW-01c (handled in K-01 with cited PriceQuote).",
    "eur": "Pricing/cost currency is out of scope for HW-01c (handled in K-01 with cited PriceQuote).",
}

# Placeholder phrases rejected across all citation / provenance / description text fields.
_PLACEHOLDER_PHRASES: frozenset[str] = frozenset(
    {
        "n a",
        "na",
        "none",
        "null",
        "nil",
        "unknown",
        "not available",
        "no source",
        "source missing",
        "missing",
        "placeholder",
        "dummy",
        "sample",
        "example",
        "fake",
        "lorem ipsum",
        "todo",
        "tbd",
        "tba",
        "fixme",
        "xxx",
        "없음",
        "모름",
        "미정",
        "출처 없음",
        "출처 미정",
        "해당 없음",
        "임시",
        "더미",
        "추후 기입",
        "추후 추가",
        "작성 예정",
    }
)
_PLACEHOLDER_LEADING: frozenset[str] = frozenset(
    {"tbd", "tba", "todo", "fixme", "xxx", "placeholder", "dummy", "미정", "임시", "추후"}
)
_PLACEHOLDER_HOSTS: frozenset[str] = frozenset(
    {
        "example.com",
        "example.org",
        "example.net",
        "localhost",
        "127.0.0.1",
        "0.0.0.0",
        "invalid",
        "test",
        "tbd.com",
        "placeholder.com",
    }
)

# Secondary / non-primary reference domains that cannot stand alone as a primary hardware datasheet source (V5).
SECONDARY_SOURCE_DOMAINS: frozenset[str] = frozenset(
    {
        "wikipedia.org",
        "wikimedia.org",
        "fandom.com",
        "wikia.com",
        "reddit.com",
        "quora.com",
        "medium.com",
        "blogspot.com",
        "wordpress.com",
        "namu.wiki",
        "youtube.com",
        "youtu.be",
        "twitter.com",
        "x.com",
    }
)

# Safety-line prohibited content patterns (`docs/process/combat-safety-line.md` §1 items 1-4).
_PROHIBITED_SAFETY_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "explosive_or_propellant_chemistry",
        re.compile(
            r"\b(?:tnt|rdx|hmx|petn|c4|semtex|dynamite|nitroglycerin|black\s+powder|smokeless\s+powder|"
            r"gunpowder|ammonium\s+nitrate\s+fuel|anfo|apcp\s+formulation|propellant\s+formulation|"
            r"explosive\s+composition|detonating\s+cord|priming\s+composition)\b|"
            r"폭약\s*배합|추진제\s*배합|화약\s*제조|화약\s*조성",
            re.IGNORECASE,
        ),
    ),
    (
        "warhead_or_fuze_design",
        re.compile(
            r"\b(?:warhead|proximity\s+fuze|impact\s+fuze|contact\s+fuze|detonator|shaped\s+charge|"
            r"fragmentation\s+sleeve|explosively\s+formed\s+penetrator|blasting\s+cap)\b|"
            r"탄두\s*설계|신관\s*설계|기폭\s*장치",
            re.IGNORECASE,
        ),
    ),
    (
        "real_weapon_guidance_or_fire_control",
        re.compile(
            r"\b(?:proportional\s+navigation\s+seeker|homing\s+missile\s+guidance|fire[\s_-]?control\s+radar|"
            r"target[\s_-]?tracking\s+seeker|terminal\s+guidance\s+seeker|ballistic\s+fire[\s_-]?control)\b|"
            r"사격\s*통제\s*알고리즘|실제\s*무기\s*유도",
            re.IGNORECASE,
        ),
    ),
    (
        "weapon_fabrication_instructions",
        re.compile(
            r"\b(?:ghost\s+gun|3d[\s_-]?printed\s+firearm|gun\s+receiver\s+blueprint|rifle\s+machining\s+drawing|"
            r"ammunition\s+reloading\s+recipe|improvised\s+weapon\s+blueprint)\b|"
            r"무기\s*제작\s*도면|총기\s*가공\s*지침",
            re.IGNORECASE,
        ),
    ),
)

_FINITE = Annotated[float, Field(strict=True, allow_inf_nan=False)]


# ---------------------------------------------------------------------------
# Enumerations & strict Pydantic report models
# ---------------------------------------------------------------------------


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class OnboardingSeverity(StrEnum):
    """Finding severity level. Any `ERROR` rejects the catalog submission."""

    ERROR = "error"
    WARNING = "warning"


class OnboardingCheckCode(StrEnum):
    """Machine-readable validation codes emitted in `CatalogOnboardingReport`."""

    INVALID_STRUCTURE = "invalid_structure"
    INVALID_ID = "invalid_id"
    DUPLICATE_ID = "duplicate_id"
    EMPTY_OR_PLACEHOLDER_TEXT = "empty_or_placeholder_text"
    MISSING_PRIMARY_SOURCE = "missing_primary_source"
    INVALID_SOURCE_URL = "invalid_source_url"
    SECONDARY_SOURCE_DOMAIN = "secondary_source_domain"
    MISSING_SOURCE_LOCATOR = "missing_source_locator"
    MISSING_ACCESS_DATE = "missing_access_date"
    INVALID_ACCESS_DATE = "invalid_access_date"
    INVALID_BADGE = "invalid_badge"
    MISSING_OR_INVALID_LICENSE = "missing_or_invalid_license"
    NON_SI_UNIT = "non_si_unit"
    INVALID_SPEC_VALUE = "invalid_spec_value"
    MISSING_SPECS = "missing_specs"
    MISSING_EXPORT_POLICY = "missing_export_policy"
    INVALID_EXPORT_POLICY = "invalid_export_policy"
    COMBAT_POLICY_VIOLATION = "combat_policy_violation"
    VISUAL_POLICY_VIOLATION = "visual_policy_violation"
    REAL_WEAPON_REPLICA = "real_weapon_replica"
    SAFETY_LINE_PROHIBITED = "safety_line_prohibited"
    PARTDEF_VALIDATION_FAILED = "partdef_validation_failed"
    LEDGER_ENTRY_MISSING = "ledger_entry_missing"
    LEDGER_MISMATCH = "ledger_mismatch"
    PRICING_OUT_OF_SCOPE = "pricing_out_of_scope"


class DropReasonCode(StrEnum):
    """Machine-readable reason why a legacy-v0 catalog item was dropped during migration."""

    UNVERIFIED_ENTRY = "unverified_entry"
    MISSING_SOURCE_URL = "missing_source_url"
    SECONDARY_SOURCE_ONLY = "secondary_source_only"
    NULL_VALUE_GAP = "null_value_gap"
    OUT_OF_SCOPE_PRICING = "out_of_scope_pricing"
    REFERENCE_BENCHMARK_ONLY = "reference_benchmark_only"
    NON_HARDWARE_COST_ANCHOR = "non_hardware_cost_anchor"
    MISSING_PRIMARY_HARDWARE_SPECS = "missing_primary_hardware_specs"
    DUPLICATE_ENTRY = "duplicate_entry"


class CatalogOnboardingFinding(_Strict):
    """One deterministic validation finding attached to a catalog entry."""

    entry_id: str = Field(min_length=1, max_length=128)
    field: str = Field(min_length=1, max_length=200)
    code: OnboardingCheckCode
    severity: OnboardingSeverity = OnboardingSeverity.ERROR
    message: str = Field(min_length=1, max_length=600)


class CatalogSpecEntry(_Strict):
    """One SI-unit hardware specification inside a `CatalogSubmission`."""

    name: str = Field(min_length=1, max_length=64)
    value: _FINITE
    unit: str = Field(min_length=1, max_length=32)
    badge: Badge = Badge.CITE
    source_ref: str | None = Field(default=None, max_length=600)
    source_url: str | None = Field(default=None, max_length=2000)
    source_locator: str | None = Field(default=None, max_length=300)
    accessed_on: str | None = Field(default=None, max_length=32)
    notes: str | None = Field(default=None, max_length=600)


class CatalogAssetRef(_Strict):
    """Optional repository-tracked asset or datasheet file referenced by a catalog submission."""

    asset_id: str = Field(min_length=1, max_length=128)
    repo_path: str = Field(min_length=1, max_length=300)
    license_spdx: str = Field(min_length=1, max_length=200)
    sha256: str | None = Field(default=None, max_length=80)


class CatalogSubmission(_Strict):
    """Canonical submission payload for onboarding a new hardware/material catalog entry (HW-01c).

    Used both for newly authored submissions and for verified items migrated from `legacy-v0`.
    """

    format: Literal["kinetra.catalog_submission.v1"] = CATALOG_SUBMISSION_FORMAT
    id: str = Field(min_length=1, max_length=64)
    name: str = Field(min_length=1, max_length=160)
    kind: Literal["part", "material", "component"] = "component"
    category: str = Field(min_length=1, max_length=64)
    vendor: str = Field(min_length=1, max_length=160)
    role: PartRole | None = None
    export_policy: ExportPolicy
    badge: Badge = Badge.CITE
    source_ref: str = Field(min_length=1, max_length=600)
    source_url: str = Field(min_length=1, max_length=2000)
    source_locator: str = Field(min_length=1, max_length=300)
    accessed_on: str = Field(min_length=1, max_length=32)
    license_spdx: str = Field(min_length=1, max_length=200)
    license_notes: str = Field(default="", max_length=600)
    mass_kg: _FINITE | None = None
    specs: tuple[CatalogSpecEntry, ...] = ()
    notes: str = Field(default="", max_length=1000)
    legacy_origin: str | None = Field(default=None, max_length=200)
    asset_refs: tuple[CatalogAssetRef, ...] = ()
    part_def: dict[str, Any] | None = None


class CatalogEntryValidationResult(_Strict):
    """Per-entry validation outcome inside `CatalogOnboardingReport`."""

    entry_id: str = Field(min_length=1, max_length=128)
    entry_name: str = Field(min_length=1, max_length=200)
    accepted: bool
    export_policy: str | None = None
    category: str | None = None
    license_spdx: str | None = None
    source_urls: tuple[str, ...] = ()
    accessed_dates: tuple[str, ...] = ()
    spec_count: int = Field(ge=0)
    badges_present: tuple[str, ...] = ()
    error_count: int = Field(ge=0)
    warning_count: int = Field(ge=0)
    findings: tuple[CatalogOnboardingFinding, ...] = ()


class CatalogOnboardingReport(_Strict):
    """Deterministic validation report returned by `validate_catalog_submission` / `validate_catalog_bundle`."""

    format: Literal["kinetra.catalog_onboarding_report.v1"] = CATALOG_ONBOARDING_FORMAT
    schema_version: str = CATALOG_ONBOARDING_SCHEMA_VERSION
    accepted: bool
    total_entries: int = Field(ge=0)
    accepted_count: int = Field(ge=0)
    rejected_count: int = Field(ge=0)
    error_count: int = Field(ge=0)
    warning_count: int = Field(ge=0)
    content_sha256: str = Field(min_length=7, max_length=80)
    entries: tuple[CatalogEntryValidationResult, ...]
    findings: tuple[CatalogOnboardingFinding, ...]


class DroppedLegacyItem(_Strict):
    """Transparent audit record for a legacy-v0 catalog entry intentionally excluded during migration."""

    legacy_file: str = Field(min_length=1, max_length=200)
    legacy_section: str = Field(min_length=1, max_length=128)
    legacy_id: str = Field(min_length=1, max_length=128)
    label: str = Field(min_length=1, max_length=300)
    source_url: str | None = None
    verified: bool | None = None
    reason_code: DropReasonCode
    reason: str = Field(min_length=1, max_length=600)


class LegacyMigrationResult(_Strict):
    """Complete deterministic output of migrating legacy-v0 catalog files into V5-compliant submissions."""

    format: Literal["kinetra.legacy_catalog_migration.v1"] = LEGACY_MIGRATION_FORMAT
    schema_version: str = CATALOG_ONBOARDING_SCHEMA_VERSION
    source_files: tuple[str, ...]
    total_inspected: int = Field(ge=0)
    migrated_count: int = Field(ge=0)
    dropped_count: int = Field(ge=0)
    migrated: tuple[CatalogSubmission, ...]
    dropped: tuple[DroppedLegacyItem, ...]
    validation_report: CatalogOnboardingReport


# ---------------------------------------------------------------------------
# Low-level deterministic validation helpers
# ---------------------------------------------------------------------------


def is_placeholder_text(value: str | None) -> bool:
    """Return True if `value` is None, blank, punctuation-only, or a known placeholder phrase."""
    if value is None or not isinstance(value, str):
        return True
    stripped = value.strip()
    if not stripped:
        return True
    norm = re.sub(r"[\W_]+", " ", stripped.casefold()).strip()
    if not norm:
        return True
    if norm in _PLACEHOLDER_PHRASES:
        return True
    first = norm.split(" ", 1)[0]
    if first in _PLACEHOLDER_LEADING:
        return True
    return False


def _validate_url(
    raw_url: Any,
    *,
    entry_id: str,
    field: str,
    require_primary_source: bool,
    findings: list[CatalogOnboardingFinding],
) -> str | None:
    if not isinstance(raw_url, str) or is_placeholder_text(raw_url):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.MISSING_PRIMARY_SOURCE,
                message=f"{field}: 1차 출처 URL이 비어 있거나 자리표시자입니다 ({raw_url!r})",
            )
        )
        return None
    url = raw_url.strip()
    if any(ch.isspace() for ch in url):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.INVALID_SOURCE_URL,
                message=f"{field}: URL에 공백이 포함될 수 없습니다 ({url!r})",
            )
        )
        return None
    parsed = urlsplit(url)
    host = (parsed.hostname or "").lower()
    if parsed.scheme not in ("http", "https") or not host or "." not in host:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.INVALID_SOURCE_URL,
                message=f"{field}: 유효한 http(s) 호스트 URL이 아닙니다 ({url!r})",
            )
        )
        return None
    if host in _PLACEHOLDER_HOSTS or host.endswith(".example") or host.endswith(".invalid"):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                message=f"{field}: 자리표시자/예시 도메인({host})은 출처 URL로 허용하지 않습니다",
            )
        )
        return None
    if require_primary_source and any(
        host == sec or host.endswith("." + sec) for sec in SECONDARY_SOURCE_DOMAINS
    ):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.SECONDARY_SOURCE_DOMAIN,
                message=(
                    f"{field}: 2차 출처/위키·커뮤니티 도메인({host})은 카탈로그 1차 출처(제조사 데이터시트·표준)로 "
                    "허용하지 않습니다"
                ),
            )
        )
        return None
    return url


def _validate_iso_date(
    raw_date: Any,
    *,
    entry_id: str,
    field: str,
    findings: list[CatalogOnboardingFinding],
) -> str | None:
    if not isinstance(raw_date, str) or is_placeholder_text(raw_date):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.MISSING_ACCESS_DATE,
                message=f"{field}: 출처 열람일(YYYY-MM-DD)이 비어 있거나 자리표시자입니다",
            )
        )
        return None
    text = raw_date.strip()
    if not _ISO_DATE_RE.fullmatch(text):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.INVALID_ACCESS_DATE,
                message=f"{field}: 열람일은 YYYY-MM-DD 형식이어야 합니다 ({text!r})",
            )
        )
        return None
    try:
        parsed = date.fromisoformat(text)
    except ValueError:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.INVALID_ACCESS_DATE,
                message=f"{field}: 실존하는 달력 날짜가 아닙니다 ({text!r})",
            )
        )
        return None
    if parsed.year < 1990 or parsed.year > 2100:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.INVALID_ACCESS_DATE,
                message=f"{field}: 열람일 연도가 유효 범위(1990..2100) 밖입니다 ({text!r})",
            )
        )
        return None
    return text


def _validate_spdx(
    raw_license: Any,
    *,
    notes: str,
    entry_id: str,
    field: str,
    findings: list[CatalogOnboardingFinding],
) -> str | None:
    if not isinstance(raw_license, str) or is_placeholder_text(raw_license):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.MISSING_OR_INVALID_LICENSE,
                message=f"{field}: SPDX 라이선스 식이 비어 있거나 자리표시자입니다 (V5 필수)",
            )
        )
        return None
    expr = raw_license.strip()
    if "\n" in expr or "\r" in expr:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.MISSING_OR_INVALID_LICENSE,
                message=f"{field}: SPDX 라이선스 식에 줄바꿈이 포함될 수 없습니다 ({expr!r})",
            )
        )
        return None
    try:
        check_spdx(expr, notes=notes)
    except SpdxError as exc:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.MISSING_OR_INVALID_LICENSE,
                message=f"{field}: 허용되지 않는 SPDX 라이선스 {expr!r}: {exc}",
            )
        )
        return None
    return expr


def _validate_si_unit(
    raw_unit: Any,
    *,
    entry_id: str,
    field: str,
    findings: list[CatalogOnboardingFinding],
) -> Unit | None:
    if not isinstance(raw_unit, str) or not raw_unit.strip():
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field=field,
                code=OnboardingCheckCode.NON_SI_UNIT,
                message=f"{field}: SI 단위가 비어 있습니다 (허용 어휘: kinetra_core.Unit)",
            )
        )
        return None
    unit_str = raw_unit.strip()
    if unit_str in SI_UNIT_VALUES:
        return Unit(unit_str)
    hint = NON_SI_UNIT_HINTS.get(unit_str.lower())
    suffix = f" 힌트: {hint}" if hint else ""
    findings.append(
        CatalogOnboardingFinding(
            entry_id=entry_id,
            field=field,
            code=OnboardingCheckCode.NON_SI_UNIT,
            message=f"{field}: 닫힌 SI 단위 어휘(kinetra_core.Unit)에 없는 단위 {unit_str!r}입니다.{suffix}",
        )
    )
    return None


def _check_safety_line_text(
    texts: Sequence[tuple[str, str]],
    *,
    entry_id: str,
    entry_name: str,
    findings: list[CatalogOnboardingFinding],
) -> None:
    if has_real_weapon_designation(entry_id, entry_name):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="id/name",
                code=OnboardingCheckCode.REAL_WEAPON_REPLICA,
                message=(
                    f"실존 무기 체계 명칭 또는 군 표장 재현({entry_id!r} / {entry_name!r})은 "
                    "combat-safety-line.md §2.3에 따라 카탈로그에 넣을 수 없습니다"
                ),
            )
        )
    for field_name, text in texts:
        if not text:
            continue
        for rule_name, pattern in _PROHIBITED_SAFETY_PATTERNS:
            match = pattern.search(text)
            if match is not None:
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=field_name,
                        code=OnboardingCheckCode.SAFETY_LINE_PROHIBITED,
                        message=(
                            f"{field_name}: 안전선 금지 범주({rule_name}, 일치 {match.group(0)!r})에 해당합니다 "
                            "(docs/process/combat-safety-line.md §1)"
                        ),
                    )
                )


def _resolve_category(raw_category: Any, entry_id: str, entry_name: str) -> PartCategory | None:
    if isinstance(raw_category, PartCategory):
        return raw_category
    if isinstance(raw_category, str):
        norm = raw_category.strip().lower()
        try:
            return PartCategory(norm)
        except ValueError:
            # Map common legacy/hardware component categories cleanly onto PartCategory.
            alias_map: dict[str, PartCategory] = {
                "motor": PartCategory.ACTUATOR,
                "thruster": PartCategory.ACTUATOR,
                "valve": PartCategory.MECHANISM,
                "regulator": PartCategory.MECHANISM,
                "tank": PartCategory.POWER_SUPPLY,
                "battery": PartCategory.POWER_SUPPLY,
                "material": PartCategory.STRUCTURE,
                "wheel": PartCategory.DRIVETRAIN,
                "spring_damper": PartCategory.SUSPENSION,
                "separator": PartCategory.MECHANISM,
                "combat_launcher": PartCategory.LAUNCHER,
                "combat_projectile": PartCategory.PROJECTILE,
                "combat_armor": PartCategory.ARMOR_PLATE,
                "armor": PartCategory.ARMOR_PLATE,
                "armour": PartCategory.ARMOR_PLATE,
                "visual": PartCategory.VISUAL_DECORATION,
                "visual_only": PartCategory.VISUAL_DECORATION,
                "cosmetic": PartCategory.VISUAL_DECORATION,
            }
            if norm in alias_map:
                return alias_map[norm]
    # Fall back to combat/visual name token detection (consistent with HW-02a).
    stub = type("_PartStub", (), {"id": entry_id, "name": entry_name, "role": None})()
    inferred = infer_part_category(stub)
    return inferred


def _validate_export_policy_field(
    raw_policy: Any,
    *,
    raw_category: Any,
    entry_id: str,
    entry_name: str,
    findings: list[CatalogOnboardingFinding],
) -> tuple[ExportPolicy | None, PartCategory | None]:
    resolved_cat = _resolve_category(raw_category, entry_id, entry_name)
    # Also check name/id combat inference even if caller declared a benign category (cannot mask a combat part).
    stub = type("_PartStub", (), {"id": entry_id, "name": entry_name, "role": None})()
    inferred_from_name = infer_part_category(stub)
    is_combat = (resolved_cat in COMBAT_PART_CATEGORIES) or (inferred_from_name in COMBAT_PART_CATEGORIES)
    effective_cat = inferred_from_name if inferred_from_name in COMBAT_PART_CATEGORIES else resolved_cat

    if raw_policy is None or (isinstance(raw_policy, str) and not raw_policy.strip()):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="export_policy",
                code=OnboardingCheckCode.MISSING_EXPORT_POLICY,
                message=(
                    "export_policy 필드가 누락되었습니다 ('exportable', 'visual_only', 'game_only' 중 하나를 명시해야 합니다)"
                ),
            )
        )
        return None, effective_cat

    if isinstance(raw_policy, ExportPolicy):
        policy = raw_policy
    elif isinstance(raw_policy, str):
        try:
            policy = ExportPolicy(raw_policy.strip())
        except ValueError:
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field="export_policy",
                    code=OnboardingCheckCode.INVALID_EXPORT_POLICY,
                    message=(
                        f"유효하지 않은 export_policy={raw_policy!r} "
                        f"(허용값: {[p.value for p in ExportPolicy]})"
                    ),
                )
            )
            return None, effective_cat
    else:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="export_policy",
                code=OnboardingCheckCode.INVALID_EXPORT_POLICY,
                message=f"export_policy는 문자열이어야 합니다: {type(raw_policy).__name__}",
            )
        )
        return None, effective_cat

    if is_combat and policy is not ExportPolicy.GAME_ONLY:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="export_policy",
                code=OnboardingCheckCode.COMBAT_POLICY_VIOLATION,
                message=(
                    f"대결 부품({effective_cat.value if effective_cat else 'combat'})은 반드시 "
                    f"export_policy='game_only'여야 합니다(현재 {policy.value!r}): {COMBAT_EXPORT_DENIED_REASON_KO}"
                ),
            )
        )
    if effective_cat in VISUAL_ONLY_CATEGORIES and policy is not ExportPolicy.VISUAL_ONLY:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="export_policy",
                code=OnboardingCheckCode.VISUAL_POLICY_VIOLATION,
                message=(
                    f"시각 전용 부품({effective_cat.value})은 반드시 export_policy='visual_only'여야 합니다"
                    f"(현재 {policy.value!r})"
                ),
            )
        )
    return policy, effective_cat


def _validate_single_dict(
    raw: Mapping[str, Any],
    *,
    index: int,
    require_primary_source: bool,
    require_license: bool,
    require_access_date: bool,
    require_export_policy: bool,
    ledger_by_id: Mapping[str, LedgerEntry] | None,
    ledger_by_path: Mapping[str, LedgerEntry] | None,
) -> CatalogEntryValidationResult:
    findings: list[CatalogOnboardingFinding] = []
    raw_id = raw.get("id")
    entry_id = str(raw_id).strip() if isinstance(raw_id, str) and raw_id.strip() else f"entry[{index}]"
    raw_name = raw.get("name")
    entry_name = str(raw_name).strip() if isinstance(raw_name, str) and raw_name.strip() else entry_id

    # 1. ID and name checks
    if not isinstance(raw_id, str) or is_placeholder_text(raw_id) or not _ID_RE.fullmatch(raw_id.strip()):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="id",
                code=OnboardingCheckCode.INVALID_ID,
                message=f"id는 '{ID_PATTERN}' 패턴을 따르는 비어 있지 않은 식별자여야 합니다 ({raw_id!r})",
            )
        )
    if not isinstance(raw_name, str) or is_placeholder_text(raw_name):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="name",
                code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                message=f"name이 비어 있거나 자리표시자입니다 ({raw_name!r})",
            )
        )

    # Check vendor / category
    raw_vendor = raw.get("vendor")
    if not isinstance(raw_vendor, str) or is_placeholder_text(raw_vendor):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="vendor",
                code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                message=f"vendor(제조사/발행기관)가 비어 있거나 자리표시자입니다 ({raw_vendor!r})",
            )
        )

    raw_category = raw.get("category")
    if not isinstance(raw_category, str) or is_placeholder_text(raw_category):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="category",
                code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                message=f"category가 비어 있거나 자리표시자입니다 ({raw_category!r})",
            )
        )

    # 2. Export policy & safety line
    if require_export_policy:
        policy, effective_cat = _validate_export_policy_field(
            raw.get("export_policy"),
            raw_category=raw_category,
            entry_id=entry_id,
            entry_name=entry_name,
            findings=findings,
        )
    else:
        policy_raw = raw.get("export_policy", ExportPolicy.EXPORTABLE.value)
        policy, effective_cat = _validate_export_policy_field(
            policy_raw,
            raw_category=raw_category,
            entry_id=entry_id,
            entry_name=entry_name,
            findings=findings,
        )

    # Reject out-of-scope price fields in catalog onboarding (HW-01c scope boundary; K-01 handles pricing)
    for forbidden_price_key in ("unit_cost_usd", "price_usd", "price", "cost_usd"):
        if forbidden_price_key in raw and raw[forbidden_price_key] is not None:
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field=forbidden_price_key,
                    code=OnboardingCheckCode.PRICING_OUT_OF_SCOPE,
                    message=(
                        f"{forbidden_price_key}: 카탈로그 기본 항목에 가격을 넣지 않습니다 "
                        "(가격/원가는 K-01 범위이며 인용된 PriceQuote로 별도 전달)"
                    ),
                )
            )

    # 3. Badge & primary-source citation
    raw_badge = raw.get("badge", Badge.CITE.value)
    badges_seen: set[str] = set()
    entry_badge: Badge | None = None
    try:
        entry_badge = raw_badge if isinstance(raw_badge, Badge) else Badge(str(raw_badge))
        badges_seen.add(entry_badge.value)
    except ValueError:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="badge",
                code=OnboardingCheckCode.INVALID_BADGE,
                message=f"유효하지 않은 V5 배지입니다: {raw_badge!r}",
            )
        )
    if entry_badge is Badge.SIM:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="badge",
                code=OnboardingCheckCode.INVALID_BADGE,
                message="정적 카탈로그 항목에는 'sim' 배지를 쓸 수 없습니다",
            )
        )

    raw_source_ref = raw.get("source_ref")
    if not isinstance(raw_source_ref, str) or is_placeholder_text(raw_source_ref):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="source_ref",
                code=OnboardingCheckCode.MISSING_PRIMARY_SOURCE,
                message=f"source_ref(출처 문서명·판본)가 비어 있거나 자리표시자입니다 ({raw_source_ref!r})",
            )
        )

    source_urls: set[str] = set()
    valid_url = _validate_url(
        raw.get("source_url"),
        entry_id=entry_id,
        field="source_url",
        require_primary_source=require_primary_source,
        findings=findings,
    )
    if valid_url is not None:
        source_urls.add(valid_url)

    raw_locator = raw.get("source_locator")
    if not isinstance(raw_locator, str) or is_placeholder_text(raw_locator):
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="source_locator",
                code=OnboardingCheckCode.MISSING_SOURCE_LOCATOR,
                message=(
                    "source_locator(데이터시트 표·페이지·항목 위치)가 비어 있거나 자리표시자입니다 "
                    "(V5 인용 규칙 필수)"
                ),
            )
        )

    accessed_dates: set[str] = set()
    if require_access_date:
        valid_date = _validate_iso_date(
            raw.get("accessed_on"),
            entry_id=entry_id,
            field="accessed_on",
            findings=findings,
        )
        if valid_date is not None:
            accessed_dates.add(valid_date)
    elif raw.get("accessed_on") is not None:
        valid_date = _validate_iso_date(
            raw.get("accessed_on"),
            entry_id=entry_id,
            field="accessed_on",
            findings=findings,
        )
        if valid_date is not None:
            accessed_dates.add(valid_date)

    # 4. SPDX License compliance
    combined_license_notes = " ".join(
        str(x) for x in (raw.get("license_notes", ""), raw.get("notes", ""), raw_source_ref or "") if x
    )
    valid_license: str | None = None
    if require_license or raw.get("license_spdx") is not None:
        valid_license = _validate_spdx(
            raw.get("license_spdx"),
            notes=combined_license_notes,
            entry_id=entry_id,
            field="license_spdx",
            findings=findings,
        )

    # 5. Mass check (optional, positive finite if present)
    raw_mass = raw.get("mass_kg")
    if raw_mass is not None:
        if isinstance(raw_mass, bool) or not isinstance(raw_mass, (int, float)) or not math.isfinite(float(raw_mass)) or float(raw_mass) <= 0.0:
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field="mass_kg",
                    code=OnboardingCheckCode.INVALID_SPEC_VALUE,
                    message=f"mass_kg는 유한한 양수(kg)여야 합니다 ({raw_mass!r})",
                )
            )

    # 6. Specifications: non-empty, valid names, finite numeric values, closed SI units, per-spec citations
    raw_specs = raw.get("specs")
    spec_count = 0
    if not isinstance(raw_specs, (list, tuple)) or len(raw_specs) == 0:
        findings.append(
            CatalogOnboardingFinding(
                entry_id=entry_id,
                field="specs",
                code=OnboardingCheckCode.MISSING_SPECS,
                message="카탈로그 항목은 최소 1개 이상의 SI 단위 사양(specs)을 가져야 합니다",
            )
        )
    else:
        seen_spec_names: set[str] = set()
        for s_idx, spec in enumerate(raw_specs):
            prefix = f"specs[{s_idx}]"
            if not isinstance(spec, Mapping):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=prefix,
                        code=OnboardingCheckCode.INVALID_STRUCTURE,
                        message=f"{prefix}: 사양 항목은 객체여야 합니다",
                    )
                )
                continue
            spec_count += 1
            sname = spec.get("name")
            if not isinstance(sname, str) or is_placeholder_text(sname) or not _NAME_RE.fullmatch(sname.strip()):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=f"{prefix}.name",
                        code=OnboardingCheckCode.INVALID_STRUCTURE,
                        message=f"{prefix}.name은 '{NAME_PATTERN}' 패턴을 따라야 합니다 ({sname!r})",
                    )
                )
            else:
                norm_sname = sname.strip()
                if norm_sname in seen_spec_names:
                    findings.append(
                        CatalogOnboardingFinding(
                            entry_id=entry_id,
                            field=f"{prefix}.name",
                            code=OnboardingCheckCode.DUPLICATE_ID,
                            message=f"{prefix}.name: 사양 이름 {norm_sname!r}이 중복되었습니다",
                        )
                    )
                seen_spec_names.add(norm_sname)

            sval = spec.get("value")
            if isinstance(sval, bool) or not isinstance(sval, (int, float)) or not math.isfinite(float(sval)):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=f"{prefix}.value",
                        code=OnboardingCheckCode.INVALID_SPEC_VALUE,
                        message=f"{prefix}.value는 유한한 실수여야 합니다 ({sval!r})",
                    )
                )

            _validate_si_unit(
                spec.get("unit"),
                entry_id=entry_id,
                field=f"{prefix}.unit",
                findings=findings,
            )

            sbadge_raw = spec.get("badge", entry_badge.value if entry_badge else Badge.CITE.value)
            try:
                sbadge = sbadge_raw if isinstance(sbadge_raw, Badge) else Badge(str(sbadge_raw))
                badges_seen.add(sbadge.value)
                if sbadge is Badge.SIM:
                    findings.append(
                        CatalogOnboardingFinding(
                            entry_id=entry_id,
                            field=f"{prefix}.badge",
                            code=OnboardingCheckCode.INVALID_BADGE,
                            message=f"{prefix}.badge: 정적 카탈로그 사양에는 'sim' 배지를 쓸 수 없습니다",
                        )
                    )
            except ValueError:
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=f"{prefix}.badge",
                        code=OnboardingCheckCode.INVALID_BADGE,
                        message=f"{prefix}.badge: 유효하지 않은 배지 {sbadge_raw!r}",
                    )
                )

            if spec.get("source_ref") is not None and is_placeholder_text(str(spec.get("source_ref"))):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=f"{prefix}.source_ref",
                        code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                        message=f"{prefix}.source_ref가 자리표시자입니다 ({spec.get('source_ref')!r})",
                    )
                )
            if spec.get("source_url") is not None:
                s_url = _validate_url(
                    spec.get("source_url"),
                    entry_id=entry_id,
                    field=f"{prefix}.source_url",
                    require_primary_source=require_primary_source,
                    findings=findings,
                )
                if s_url:
                    source_urls.add(s_url)
            if spec.get("source_locator") is not None and is_placeholder_text(str(spec.get("source_locator"))):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=f"{prefix}.source_locator",
                        code=OnboardingCheckCode.MISSING_SOURCE_LOCATOR,
                        message=f"{prefix}.source_locator가 자리표시자입니다 ({spec.get('source_locator')!r})",
                    )
                )
            if spec.get("accessed_on") is not None:
                s_date = _validate_iso_date(
                    spec.get("accessed_on"),
                    entry_id=entry_id,
                    field=f"{prefix}.accessed_on",
                    findings=findings,
                )
                if s_date:
                    accessed_dates.add(s_date)

    # 7. Safety-line text scan across name, notes, source_ref, locator
    safety_texts: list[tuple[str, str]] = [
        ("id", entry_id),
        ("name", entry_name),
        ("notes", str(raw.get("notes") or "")),
        ("source_ref", str(raw_source_ref or "")),
        ("source_locator", str(raw_locator or "")),
    ]
    _check_safety_line_text(safety_texts, entry_id=entry_id, entry_name=entry_name, findings=findings)

    # 8. Optional embedded PartDef schema + HW-02a policy validation
    raw_part_def = raw.get("part_def")
    if raw_part_def is not None:
        if not isinstance(raw_part_def, Mapping):
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field="part_def",
                    code=OnboardingCheckCode.PARTDEF_VALIDATION_FAILED,
                    message="part_def는 JSON 객체여야 합니다",
                )
            )
        else:
            try:
                parsed_part = PartDef.model_validate(raw_part_def)
            except ValidationError as exc:
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field="part_def",
                        code=OnboardingCheckCode.PARTDEF_VALIDATION_FAILED,
                        message=f"PartDef 스키마 검증 실패: {exc.errors()[0]['msg']}",
                    )
                )
            else:
                if parsed_part.id != entry_id:
                    findings.append(
                        CatalogOnboardingFinding(
                            entry_id=entry_id,
                            field="part_def.id",
                            code=OnboardingCheckCode.INVALID_ID,
                            message=f"part_def.id({parsed_part.id!r})가 항목 id({entry_id!r})와 다릅니다",
                        )
                    )
                if policy is not None:
                    policy_violations = validate_catalog_part_policy(
                        parsed_part,
                        category=effective_cat,
                        policy_overrides={parsed_part.id: policy},
                    )
                    for pv in policy_violations:
                        findings.append(
                            CatalogOnboardingFinding(
                                entry_id=entry_id,
                                field="part_def",
                                code=OnboardingCheckCode.COMBAT_POLICY_VIOLATION,
                                message=pv,
                            )
                        )

    # 9. Optional assets/LEDGER.csv verification for referenced repo assets
    raw_assets = raw.get("asset_refs") or ()
    if isinstance(raw_assets, (list, tuple)):
        for a_idx, asset_ref in enumerate(raw_assets):
            aprefix = f"asset_refs[{a_idx}]"
            if not isinstance(asset_ref, Mapping):
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=entry_id,
                        field=aprefix,
                        code=OnboardingCheckCode.INVALID_STRUCTURE,
                        message=f"{aprefix}: 에셋 참조는 객체여야 합니다",
                    )
                )
                continue
            a_id = str(asset_ref.get("asset_id") or "")
            a_path = str(asset_ref.get("repo_path") or "")
            a_lic = _validate_spdx(
                asset_ref.get("license_spdx"),
                notes=combined_license_notes,
                entry_id=entry_id,
                field=f"{aprefix}.license_spdx",
                findings=findings,
            )
            if ledger_by_id is not None and ledger_by_path is not None:
                matched = ledger_by_id.get(a_id) or ledger_by_path.get(a_path)
                if matched is None:
                    findings.append(
                        CatalogOnboardingFinding(
                            entry_id=entry_id,
                            field=aprefix,
                            code=OnboardingCheckCode.LEDGER_ENTRY_MISSING,
                            message=f"{aprefix}: 참조 에셋 {a_id!r} ({a_path!r})이 assets/LEDGER.csv에 없습니다",
                        )
                    )
                else:
                    if matched.kind is not LedgerKind.ASSET:
                        findings.append(
                            CatalogOnboardingFinding(
                                entry_id=entry_id,
                                field=aprefix,
                                code=OnboardingCheckCode.LEDGER_MISMATCH,
                                message=f"{aprefix}: 원장 행 {matched.asset_id!r}의 kind가 'asset'이 아닙니다",
                            )
                        )
                    if a_path and matched.path != a_path:
                        findings.append(
                            CatalogOnboardingFinding(
                                entry_id=entry_id,
                                field=aprefix,
                                code=OnboardingCheckCode.LEDGER_MISMATCH,
                                message=f"{aprefix}: 경로 불일치 ({a_path!r} != 원장 {matched.path!r})",
                            )
                        )
                    if a_lic and matched.license_spdx != a_lic:
                        findings.append(
                            CatalogOnboardingFinding(
                                entry_id=entry_id,
                                field=aprefix,
                                code=OnboardingCheckCode.LEDGER_MISMATCH,
                                message=f"{aprefix}: 라이선스 불일치 ({a_lic!r} != 원장 {matched.license_spdx!r})",
                            )
                        )
                    expected_sha = asset_ref.get("sha256")
                    if expected_sha and matched.original_hash != expected_sha:
                        findings.append(
                            CatalogOnboardingFinding(
                                entry_id=entry_id,
                                field=aprefix,
                                code=OnboardingCheckCode.LEDGER_MISMATCH,
                                message=f"{aprefix}: 해시 불일치 ({expected_sha} != 원장 {matched.original_hash})",
                            )
                        )

    # Sort findings deterministically
    sorted_findings = tuple(
        sorted(findings, key=lambda f: (f.entry_id, f.field, f.code.value, f.message))
    )
    err_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.ERROR)
    warn_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.WARNING)
    return CatalogEntryValidationResult(
        entry_id=entry_id,
        entry_name=entry_name,
        accepted=err_count == 0,
        export_policy=policy.value if policy is not None else None,
        category=effective_cat.value if effective_cat is not None else (str(raw_category) if raw_category else None),
        license_spdx=valid_license,
        source_urls=tuple(sorted(source_urls)),
        accessed_dates=tuple(sorted(accessed_dates)),
        spec_count=spec_count,
        badges_present=tuple(sorted(badges_seen)),
        error_count=err_count,
        warning_count=warn_count,
        findings=sorted_findings,
    )


def _normalize_submission_input(
    item: CatalogSubmission | Mapping[str, Any],
) -> Mapping[str, Any]:
    if isinstance(item, CatalogSubmission):
        return item.model_dump(mode="json")
    if isinstance(item, Mapping):
        return item
    raise TypeError(f"CatalogSubmission or Mapping expected, got {type(item).__name__}")


def _content_digest(payload: Any) -> str:
    canonical = json.dumps(payload, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Public validation API
# ---------------------------------------------------------------------------


def validate_catalog_bundle(
    entries: Sequence[CatalogSubmission | Mapping[str, Any]],
    *,
    require_primary_source: bool = True,
    require_license: bool = True,
    require_access_date: bool = True,
    require_export_policy: bool = True,
    ledger_path: str | Path | None = None,
    ledger_entries: Sequence[LedgerEntry] | None = None,
) -> CatalogOnboardingReport:
    """Validate a collection of catalog submissions and return a deterministic `CatalogOnboardingReport`.

    Rejects:
    - Missing, empty, or placeholder V5 primary-source citations (`source_ref`, `source_url`, `source_locator`, `accessed_on`).
    - Secondary/non-primary domains (e.g. Wikipedia) when `require_primary_source=True`.
    - Non-SI units outside `kinetra_core.Unit`.
    - Missing, banned (`NC`, `NOASSERTION`, `NONE`, `UNKNOWN`), or unlisted SPDX license expressions.
    - Missing or invalid `export_policy` fields, combat parts not marked `game_only`, visual-only parts not
      marked `visual_only`, real-weapon replicas, and combat safety-line prohibited content.
    - Duplicate entry IDs across the bundle.
    - Out-of-scope pricing fields (`unit_cost_usd`, `price_usd`, `price`, `cost_usd`).
    - Unregistered or mismatched repository asset references when `ledger_path` / `ledger_entries` is supplied.
    """
    global_findings: list[CatalogOnboardingFinding] = []
    ledger_by_id: dict[str, LedgerEntry] | None = None
    ledger_by_path: dict[str, LedgerEntry] | None = None

    if ledger_entries is not None:
        ledger_by_id = {e.asset_id: e for e in ledger_entries}
        ledger_by_path = {e.path: e for e in ledger_entries if e.kind is LedgerKind.ASSET}
    elif ledger_path is not None:
        try:
            loaded = read_ledger_entries(ledger_path)
        except LedgerEntryError as exc:
            global_findings.append(
                CatalogOnboardingFinding(
                    entry_id="<ledger>",
                    field="assets/LEDGER.csv",
                    code=OnboardingCheckCode.LEDGER_MISMATCH,
                    message=f"원장 파일 읽기 실패: {exc}",
                )
            )
            ledger_by_id = {}
            ledger_by_path = {}
        else:
            ledger_by_id = {e.asset_id: e for e in loaded}
            ledger_by_path = {e.path: e for e in loaded if e.kind is LedgerKind.ASSET}

    normalized_items = [_normalize_submission_input(item) for item in entries]
    raw_results: list[CatalogEntryValidationResult] = []
    seen_ids: dict[str, int] = {}

    for idx, item in enumerate(normalized_items):
        res = _validate_single_dict(
            item,
            index=idx,
            require_primary_source=require_primary_source,
            require_license=require_license,
            require_access_date=require_access_date,
            require_export_policy=require_export_policy,
            ledger_by_id=ledger_by_id,
            ledger_by_path=ledger_by_path,
        )
        if res.entry_id in seen_ids:
            dup_finding = CatalogOnboardingFinding(
                entry_id=res.entry_id,
                field="id",
                code=OnboardingCheckCode.DUPLICATE_ID,
                message=f"카탈로그 항목 id {res.entry_id!r}가 중복되었습니다 (이전 인덱스 {seen_ids[res.entry_id]})",
            )
            combined = tuple(
                sorted((*res.findings, dup_finding), key=lambda f: (f.entry_id, f.field, f.code.value, f.message))
            )
            res = res.model_copy(
                update={
                    "accepted": False,
                    "error_count": sum(1 for f in combined if f.severity is OnboardingSeverity.ERROR),
                    "warning_count": sum(1 for f in combined if f.severity is OnboardingSeverity.WARNING),
                    "findings": combined,
                }
            )
        else:
            seen_ids[res.entry_id] = idx
        raw_results.append(res)

    # Sort entries deterministically by entry_id (stable across permutations of input order)
    ordered_results = tuple(sorted(raw_results, key=lambda r: (r.entry_id, r.entry_name)))
    all_findings = list(global_findings)
    for r in ordered_results:
        all_findings.extend(r.findings)
    sorted_findings = tuple(
        sorted(all_findings, key=lambda f: (f.entry_id, f.field, f.code.value, f.message))
    )
    accepted_count = sum(1 for r in ordered_results if r.accepted)
    rejected_count = len(ordered_results) - accepted_count
    err_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.ERROR)
    warn_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.WARNING)
    overall_accepted = (err_count == 0) and (rejected_count == 0)

    digest_payload = [
        r.model_dump(mode="json") for r in ordered_results
    ]
    return CatalogOnboardingReport(
        accepted=overall_accepted,
        total_entries=len(ordered_results),
        accepted_count=accepted_count,
        rejected_count=rejected_count,
        error_count=err_count,
        warning_count=warn_count,
        content_sha256=_content_digest(digest_payload),
        entries=ordered_results,
        findings=sorted_findings,
    )


def validate_catalog_submission(
    submission: CatalogSubmission | Mapping[str, Any],
    *,
    require_primary_source: bool = True,
    require_license: bool = True,
    require_access_date: bool = True,
    require_export_policy: bool = True,
    ledger_path: str | Path | None = None,
    ledger_entries: Sequence[LedgerEntry] | None = None,
) -> CatalogOnboardingReport:
    """Validate a single catalog submission and return a deterministic `CatalogOnboardingReport`."""
    return validate_catalog_bundle(
        (submission,),
        require_primary_source=require_primary_source,
        require_license=require_license,
        require_access_date=require_access_date,
        require_export_policy=require_export_policy,
        ledger_path=ledger_path,
        ledger_entries=ledger_entries,
    )


def validate_partdef_catalog_sources(
    part: PartDef | Mapping[str, Any],
    *,
    export_policy: ExportPolicy | str | None = None,
    category: PartCategory | str | None = None,
    require_primary_source: bool = True,
) -> CatalogEntryValidationResult:
    """Audit a shipped `PartDef` (e.g. `parts/library/*.json`) for V5 citations, SI units, and export policy.

    Unlike `validate_catalog_submission` (for new catalog entries), shipped S1 structural parts
    (`beam`, `plate`, `shell`, etc.) legitimately use `Badge.DEFAULT` for parametric dimensions while
    cited hardware parts (`motor-37d-12v-50-1`, `thruster-vacco-48003040`, `battery-18650`,
    `spring-damper-lee-lc032b08`, `wheel`) carry `Badge.CITE` records. This validator enforces:
    - Strict `PartDef` schema conformance (closed SI `Unit` vocabulary, non-placeholder `Source`, valid SPDX).
    - Every `Badge.CITE` record has a valid non-placeholder URL or locator, and any URL passes primary-source check.
    - No `Badge.SIM` in static definitions.
    - HW-02a `export_policy` + combat safety line compliance (zero bypass).
    """
    findings: list[CatalogOnboardingFinding] = []
    if isinstance(part, PartDef):
        parsed = part
    else:
        raw_id = str(part.get("id") or "<unknown>")
        raw_name = str(part.get("name") or raw_id)
        try:
            parsed = PartDef.model_validate(part)
        except ValidationError as exc:
            for err in exc.errors():
                loc = ".".join(str(x) for x in err.get("loc", ())) or "part"
                findings.append(
                    CatalogOnboardingFinding(
                        entry_id=raw_id,
                        field=loc,
                        code=OnboardingCheckCode.PARTDEF_VALIDATION_FAILED,
                        message=str(err.get("msg", "validation error")),
                    )
                )
            sorted_f = tuple(sorted(findings, key=lambda f: (f.entry_id, f.field, f.code.value, f.message)))
            return CatalogEntryValidationResult(
                entry_id=raw_id,
                entry_name=raw_name,
                accepted=False,
                export_policy=str(export_policy) if export_policy is not None else None,
                category=str(category) if category is not None else None,
                spec_count=0,
                error_count=len(sorted_f),
                warning_count=0,
                findings=sorted_f,
            )

    entry_id = parsed.id
    entry_name = parsed.name
    effective_policy = export_policy if export_policy is not None else getattr(parsed, "export_policy", ExportPolicy.EXPORTABLE)
    policy, effective_cat = _validate_export_policy_field(
        effective_policy,
        raw_category=category if category is not None else getattr(parsed, "category", None),
        entry_id=entry_id,
        entry_name=entry_name,
        findings=findings,
    )

    urls: set[str] = set()
    dates: set[str] = set()
    badges: set[str] = set()
    texts: list[tuple[str, str]] = [("id", entry_id), ("name", entry_name)]

    def inspect_provenance(field_path: str, badge: Badge, source: Source) -> None:
        badges.add(badge.value)
        texts.append((f"{field_path}.source.ref", source.ref))
        if badge is Badge.SIM:
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field=f"{field_path}.badge",
                    code=OnboardingCheckCode.INVALID_BADGE,
                    message=f"{field_path}: 정적 부품 카탈로그에는 'sim' 배지를 쓸 수 없습니다",
                )
            )
        if is_placeholder_text(source.ref):
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field=f"{field_path}.source.ref",
                    code=OnboardingCheckCode.EMPTY_OR_PLACEHOLDER_TEXT,
                    message=f"{field_path}.source.ref가 자리표시자입니다 ({source.ref!r})",
                )
            )
        if source.url is not None:
            valid_u = _validate_url(
                source.url,
                entry_id=entry_id,
                field=f"{field_path}.source.url",
                require_primary_source=require_primary_source,
                findings=findings,
            )
            if valid_u:
                urls.add(valid_u)
        if badge is Badge.CITE and not (source.url or source.locator):
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field=f"{field_path}.source",
                    code=OnboardingCheckCode.MISSING_PRIMARY_SOURCE,
                    message=f"{field_path}: 인용(cite) 값은 source.url 또는 source.locator가 필수입니다",
                )
            )
        if source.license is not None:
            _validate_spdx(
                source.license,
                notes=source.ref,
                entry_id=entry_id,
                field=f"{field_path}.source.license",
                findings=findings,
            )
        m = _ACCESS_DATE_IN_TEXT_RE.search(source.ref)
        if m:
            dates.add(m.group(1))

    for p in parsed.parameters:
        for slot, q in (("default", p.default), ("min", p.min), ("max", p.max)):
            inspect_provenance(f"parameters.{p.name}.{slot}", q.badge, q.source)
    for sp in parsed.snap_points:
        inspect_provenance(f"snap_points.{sp.id}", sp.badge, sp.source)
    for spec in parsed.specs:
        inspect_provenance(f"specs.{spec.name}", spec.badge, spec.source)
    for curve in parsed.curves:
        inspect_provenance(f"curves.{curve.name}", curve.curve.badge, curve.curve.source)
    if parsed.shape is not None:
        inspect_provenance("shape", parsed.shape.badge, parsed.shape.source)

    _check_safety_line_text(texts, entry_id=entry_id, entry_name=entry_name, findings=findings)

    if policy is not None:
        for pv in validate_catalog_part_policy(
            parsed,
            category=effective_cat,
            policy_overrides={parsed.id: policy},
        ):
            findings.append(
                CatalogOnboardingFinding(
                    entry_id=entry_id,
                    field="export_policy",
                    code=OnboardingCheckCode.COMBAT_POLICY_VIOLATION,
                    message=pv,
                )
            )

    sorted_findings = tuple(sorted(findings, key=lambda f: (f.entry_id, f.field, f.code.value, f.message)))
    err_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.ERROR)
    warn_count = sum(1 for f in sorted_findings if f.severity is OnboardingSeverity.WARNING)
    return CatalogEntryValidationResult(
        entry_id=entry_id,
        entry_name=entry_name,
        accepted=err_count == 0,
        export_policy=policy.value if policy is not None else None,
        category=effective_cat.value if effective_cat is not None else None,
        source_urls=tuple(sorted(urls)),
        accessed_dates=tuple(sorted(dates)),
        spec_count=len(parsed.specs),
        badges_present=tuple(sorted(badges)),
        error_count=err_count,
        warning_count=warn_count,
        findings=sorted_findings,
    )


def validate_shipped_library(
    library_dir: Path | None = None,
    *,
    require_primary_source: bool = True,
) -> CatalogOnboardingReport:
    """Validate every JSON `PartDef` in the shipped part library directory (`parts/library/*.json`)."""
    directory = LIBRARY_DIR if library_dir is None else Path(library_dir)
    results: list[CatalogEntryValidationResult] = []
    seen_ids: set[str] = set()

    for path in sorted(directory.glob("*.json")):
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except json.JSONDecodeError as exc:
            err = CatalogOnboardingFinding(
                entry_id=path.stem,
                field=path.name,
                code=OnboardingCheckCode.INVALID_STRUCTURE,
                message=f"JSON 파싱 실패: {exc}",
            )
            results.append(
                CatalogEntryValidationResult(
                    entry_id=path.stem,
                    entry_name=path.name,
                    accepted=False,
                    spec_count=0,
                    error_count=1,
                    warning_count=0,
                    findings=(err,),
                )
            )
            continue

        res = validate_partdef_catalog_sources(raw, require_primary_source=require_primary_source)
        if res.entry_id != path.stem:
            mismatch = CatalogOnboardingFinding(
                entry_id=res.entry_id,
                field="filename",
                code=OnboardingCheckCode.INVALID_ID,
                message=f"파일 이름({path.stem!r})과 부품 id({res.entry_id!r})가 일치해야 합니다",
            )
            merged = tuple(sorted((*res.findings, mismatch), key=lambda f: (f.entry_id, f.field, f.code.value, f.message)))
            res = res.model_copy(
                update={
                    "accepted": False,
                    "error_count": sum(1 for f in merged if f.severity is OnboardingSeverity.ERROR),
                    "warning_count": sum(1 for f in merged if f.severity is OnboardingSeverity.WARNING),
                    "findings": merged,
                }
            )
        if res.entry_id in seen_ids:
            dup = CatalogOnboardingFinding(
                entry_id=res.entry_id,
                field="id",
                code=OnboardingCheckCode.DUPLICATE_ID,
                message=f"라이브러리 부품 id {res.entry_id!r}가 중복되었습니다",
            )
            merged = tuple(sorted((*res.findings, dup), key=lambda f: (f.entry_id, f.field, f.code.value, f.message)))
            res = res.model_copy(
                update={
                    "accepted": False,
                    "error_count": sum(1 for f in merged if f.severity is OnboardingSeverity.ERROR),
                    "warning_count": sum(1 for f in merged if f.severity is OnboardingSeverity.WARNING),
                    "findings": merged,
                }
            )
        seen_ids.add(res.entry_id)
        results.append(res)

    ordered = tuple(sorted(results, key=lambda r: (r.entry_id, r.entry_name)))
    all_findings = tuple(
        sorted(
            (f for r in ordered for f in r.findings),
            key=lambda f: (f.entry_id, f.field, f.code.value, f.message),
        )
    )
    accepted_count = sum(1 for r in ordered if r.accepted)
    rejected_count = len(ordered) - accepted_count
    err_count = sum(1 for f in all_findings if f.severity is OnboardingSeverity.ERROR)
    warn_count = sum(1 for f in all_findings if f.severity is OnboardingSeverity.WARNING)
    return CatalogOnboardingReport(
        accepted=err_count == 0 and rejected_count == 0,
        total_entries=len(ordered),
        accepted_count=accepted_count,
        rejected_count=rejected_count,
        error_count=err_count,
        warning_count=warn_count,
        content_sha256=_content_digest([r.model_dump(mode="json") for r in ordered]),
        entries=ordered,
        findings=all_findings,
    )


# ---------------------------------------------------------------------------
# Legacy-v0 catalog migration engine (HW-01c DoD #1)
# ---------------------------------------------------------------------------

# Legacy-v0 spec key -> (canonical_si_name, Unit, scale_factor, conversion_note)
# Only exact SI-prefix / geometric conversions (zero gravity/liquid density literals).
_LEGACY_COMPONENT_SPEC_MAP: Mapping[str, tuple[str, Unit, float, str]] = {
    "peak_torque_Nm": ("peak_torque", Unit.N_M, 1.0, "direct N*m"),
    "rated_torque_Nm": ("rated_torque", Unit.N_M, 1.0, "direct N*m"),
    "noload_speed_rad_s": ("no_load_speed", Unit.RAD_PER_S, 1.0, "derived from vendor RPM (x 2*pi/60)"),
    "voltage_V": ("rated_voltage", Unit.V, 1.0, "direct V"),
    "gear_ratio": ("gear_ratio", Unit.ONE, 1.0, "dimensionless gear ratio"),
    "diameter_mm": ("outer_diameter", Unit.M, 1e-3, "converted from mm to m (x 1e-3)"),
    "length_mm": ("length", Unit.M, 1e-3, "converted from mm to m (x 1e-3)"),
    "thrust_N": ("rated_thrust", Unit.N, 1.0, "direct N"),
    "inlet_pressure_bar": ("inlet_pressure", Unit.PA, 1e5, "converted from bar to Pa (x 1e5)"),
    "mass_flow_kg_s": ("propellant_flow", Unit.KG_PER_S, 1.0, "direct kg/s"),
    "operating_cycles": ("operating_cycles", Unit.ONE, 1.0, "dimensionless cycle rating"),
    "rated_pressure_bar": ("rated_pressure", Unit.PA, 1e5, "converted from bar to Pa (x 1e5)"),
    "volume_L": ("internal_volume", Unit.M3, 1e-3, "converted from L to m^3 (x 1e-3)"),
    "working_pressure_bar": ("working_pressure", Unit.PA, 1e5, "converted from bar to Pa (x 1e5)"),
}

# Legacy-v0 spec keys intentionally skipped when migrating (either redundant with an SI key or non-SI fluid rating).
_LEGACY_SKIPPED_SPEC_KEYS: Mapping[str, str] = {
    "noload_speed_rpm": "redundant with SI noload_speed_rad_s",
    "rated_flow_lpm_hydraulic_oil": "non-SI hydraulic oil flow rating (not gas mass flow)",
    "gas_mass_flow_kg_s": "null in legacy datasheet",
}

_LEGACY_MATERIAL_SPEC_MAP: Mapping[str, tuple[str, Unit, float, str]] = {
    "density_kg_m3": ("density", Unit.KG_PER_M3, 1.0, "direct kg/m^3"),
    "yield_MPa": ("yield_strength", Unit.PA, 1e6, "converted from MPa to Pa (x 1e6)"),
    "shear_MPa": ("shear_strength", Unit.PA, 1e6, "converted from MPa to Pa (x 1e6)"),
    "E_GPa": ("elastic_modulus", Unit.PA, 1e9, "converted from GPa to Pa (x 1e9)"),
}

_LEGACY_CATEGORY_TO_PART_CATEGORY: Mapping[str, tuple[PartCategory, PartRole | None]] = {
    "actuator": (PartCategory.ACTUATOR, PartRole.MOTOR),
    "thruster": (PartCategory.ACTUATOR, PartRole.THRUSTER),
    "valve": (PartCategory.MECHANISM, None),
    "tank": (PartCategory.POWER_SUPPLY, PartRole.TANK),
    "battery": (PartCategory.POWER_SUPPLY, PartRole.BATTERY),
    "regulator": (PartCategory.MECHANISM, None),
}

# Vendor datasheet factual numerical specs are factual extracts under Kinetra's LicenseRef convention.
DEFAULT_DATASHEET_LICENSE_SPDX = "LicenseRef-Vendor-Datasheet-Facts"
DEFAULT_DATASHEET_LICENSE_NOTE = (
    "LicenseRef 사유: 제조사 공개 데이터시트의 사실 수치(질량·토크·추력·치수 등 물리 제원)만 인용하며 "
    "원문 PDF나 저작 표현은 저장소에 재배포하지 않는다"
)


def _slugify_id(raw_id: str) -> str:
    slug = re.sub(r"[^a-z0-9_-]+", "-", raw_id.strip().lower()).strip("-_")
    if not slug or not slug[0].isalpha():
        slug = "part-" + slug
    return slug[:64]


def _is_secondary_url(url: str | None) -> bool:
    if not url or not isinstance(url, str):
        return False
    host = (urlsplit(url.strip()).hostname or "").lower()
    return any(host == sec or host.endswith("." + sec) for sec in SECONDARY_SOURCE_DOMAINS)


def migrate_legacy_catalog(
    legacy_documents: Mapping[str, Mapping[str, Any]],
    *,
    datasheet_license_spdx: str = DEFAULT_DATASHEET_LICENSE_SPDX,
    datasheet_license_notes: str = DEFAULT_DATASHEET_LICENSE_NOTE,
) -> LegacyMigrationResult:
    """Audit and migrate legacy-v0 catalog JSON documents into V5-compliant `CatalogSubmission` records.

    Migration policy (HW-01c DoD):
    - **Migrated**: Verified (`verified == True`) hardware components and materials carrying a primary
      vendor/engineering `source_url`, `checked_on` ISO date, and at least one numeric spec convertible
      into Kinetra's closed SI `Unit` vocabulary.
    - **Dropped (with explicit reason)**:
      * `verified != True` (`DropReasonCode.UNVERIFIED_ENTRY`),
      * missing/null `source_url` (`DropReasonCode.MISSING_SOURCE_URL`),
      * secondary/Wikipedia-only URLs (`DropReasonCode.SECONDARY_SOURCE_ONLY`),
      * null-value gap placeholders (`DropReasonCode.NULL_VALUE_GAP`),
      * price/USD entries (`DropReasonCode.OUT_OF_SCOPE_PRICING`),
      * `costs.json` facility/test cost anchors (`DropReasonCode.NON_HARDWARE_COST_ANCHOR`),
      * `curated_offline_catalog` reference benchmark scalars not representing a standalone hardware part
        (`DropReasonCode.REFERENCE_BENCHMARK_ONLY`),
      * duplicate legacy IDs across files (`DropReasonCode.DUPLICATE_ENTRY`).
    """
    migrated: list[CatalogSubmission] = []
    dropped: list[DroppedLegacyItem] = []
    seen_ids: set[str] = set()
    total_inspected = 0

    for filename in sorted(legacy_documents.keys()):
        doc = legacy_documents[filename]
        kind = doc.get("kind")
        default_checked = doc.get("catalog_version")

        # Case 1: component_catalog (`components_humanoid_jump.json`, `components_rocket_car.json`)
        if kind == "component_catalog" or "categories" in doc:
            categories = doc.get("categories") or {}
            for cat_name in sorted(categories.keys()):
                items = categories[cat_name] or []
                part_cat, part_role = _LEGACY_CATEGORY_TO_PART_CATEGORY.get(
                    cat_name, (PartCategory.MECHANISM, None)
                )
                for item in items:
                    total_inspected += 1
                    raw_id = str(item.get("id") or "")
                    norm_id = _slugify_id(raw_id)
                    label = str(item.get("name") or raw_id)
                    vendor = str(item.get("vendor") or "")
                    url = item.get("source_url")
                    verified = item.get("verified")
                    checked_on = str(item.get("checked_on") or default_checked or "")
                    notes = str(item.get("notes") or "")

                    if not url or not isinstance(url, str) or is_placeholder_text(url):
                        dropped.append(
                            DroppedLegacyItem(
                                legacy_file=filename,
                                legacy_section=f"categories.{cat_name}",
                                legacy_id=raw_id,
                                label=label,
                                source_url=None,
                                verified=bool(verified) if verified is not None else None,
                                reason_code=DropReasonCode.MISSING_SOURCE_URL,
                                reason="source_url이 누락되어 V5 1차 출처 요건을 충족하지 못함",
                            )
                        )
                        continue
                    if verified is not True:
                        dropped.append(
                            DroppedLegacyItem(
                                legacy_file=filename,
                                legacy_section=f"categories.{cat_name}",
                                legacy_id=raw_id,
                                label=label,
                                source_url=url,
                                verified=bool(verified) if verified is not None else None,
                                reason_code=DropReasonCode.UNVERIFIED_ENTRY,
                                reason="verified=false로 1차 출처 본문 확인이 완료되지 않음",
                            )
                        )
                        continue
                    if _is_secondary_url(url):
                        dropped.append(
                            DroppedLegacyItem(
                                legacy_file=filename,
                                legacy_section=f"categories.{cat_name}",
                                legacy_id=raw_id,
                                label=label,
                                source_url=url,
                                verified=True,
                                reason_code=DropReasonCode.SECONDARY_SOURCE_ONLY,
                                reason="2차 출처(위키/커뮤니티) URL만 존재하여 제조사 1차 데이터시트 기준 미달",
                            )
                        )
                        continue
                    if norm_id in seen_ids:
                        dropped.append(
                            DroppedLegacyItem(
                                legacy_file=filename,
                                legacy_section=f"categories.{cat_name}",
                                legacy_id=raw_id,
                                label=label,
                                source_url=url,
                                verified=True,
                                reason_code=DropReasonCode.DUPLICATE_ENTRY,
                                reason=f"정규화 ID {norm_id!r}가 이미 선행 legacy 파일에서 이식됨",
                            )
                        )
                        continue

                    raw_specs = item.get("specs") or {}
                    converted_specs: list[CatalogSpecEntry] = []
                    conversion_notes: list[str] = []
                    for skey, sval in sorted(raw_specs.items()):
                        if sval is None:
                            continue
                        if skey in _LEGACY_SKIPPED_SPEC_KEYS:
                            conversion_notes.append(f"skipped {skey}: {_LEGACY_SKIPPED_SPEC_KEYS[skey]}")
                            continue
                        mapping = _LEGACY_COMPONENT_SPEC_MAP.get(skey)
                        if mapping is None:
                            conversion_notes.append(f"unmapped legacy spec {skey}")
                            continue
                        si_name, si_unit, scale, conv_note = mapping
                        si_val = round(float(sval) * scale, 12)
                        spec_badge = Badge.ESTIMATE if skey == "noload_speed_rad_s" and raw_specs.get("noload_speed_rpm") is not None else Badge.CITE
                        converted_specs.append(
                            CatalogSpecEntry(
                                name=si_name,
                                value=si_val,
                                unit=si_unit.value,
                                badge=spec_badge,
                                notes=conv_note,
                            )
                        )

                    if not converted_specs:
                        dropped.append(
                            DroppedLegacyItem(
                                legacy_file=filename,
                                legacy_section=f"categories.{cat_name}",
                                legacy_id=raw_id,
                                label=label,
                                source_url=url,
                                verified=True,
                                reason_code=DropReasonCode.MISSING_PRIMARY_HARDWARE_SPECS,
                                reason="SI 단위로 변환 가능한 1차 출처 사양이 0건임",
                            )
                        )
                        continue

                    seen_ids.add(norm_id)
                    mass_val = item.get("mass_kg")
                    mass_kg = float(mass_val) if mass_val is not None else None
                    locator = notes.strip() if notes.strip() else f"{vendor} {label} datasheet table"
                    merged_notes = notes.strip()
                    if conversion_notes:
                        suffix = "; ".join(conversion_notes)
                        merged_notes = f"{merged_notes} | SI migration: {suffix}" if merged_notes else f"SI migration: {suffix}"

                    migrated.append(
                        CatalogSubmission(
                            id=norm_id,
                            name=f"{vendor} {label}".strip() if vendor and vendor.lower() not in label.lower() else label,
                            kind="component",
                            category=part_cat.value,
                            vendor=vendor or "Unknown Vendor",
                            role=part_role,
                            export_policy=ExportPolicy.EXPORTABLE,
                            badge=Badge.CITE,
                            source_ref=f"{vendor} datasheet / product specification for {label} (migrated from legacy-v0 {filename}; {datasheet_license_notes})",
                            source_url=url,
                            source_locator=locator[:300],
                            accessed_on=checked_on,
                            license_spdx=datasheet_license_spdx,
                            license_notes=datasheet_license_notes,
                            mass_kg=mass_kg,
                            specs=tuple(converted_specs),
                            notes=merged_notes[:1000],
                            legacy_origin=f"legacy-v0:{filename}#categories.{cat_name}.{raw_id}",
                        )
                    )

            # Materials section in component catalogs
            materials = doc.get("materials") or {}
            for mat_id in sorted(materials.keys()):
                total_inspected += 1
                mat = materials[mat_id]
                norm_mat_id = _slugify_id(f"mat-{mat_id}")
                url = mat.get("source_url")
                verified = mat.get("verified")
                checked_on = str(mat.get("checked_on") or default_checked or "")
                note = str(mat.get("note") or "")

                if norm_mat_id in seen_ids:
                    dropped.append(
                        DroppedLegacyItem(
                            legacy_file=filename,
                            legacy_section="materials",
                            legacy_id=mat_id,
                            label=f"Material {mat_id}",
                            source_url=url,
                            verified=bool(verified) if verified is not None else None,
                            reason_code=DropReasonCode.DUPLICATE_ENTRY,
                            reason=f"재료 {mat_id}({norm_mat_id})가 이미 선행 legacy 파일에서 이식됨(또한 S1 material_catalog.json의 al6061-t6로 정규 출처 보유)",
                        )
                    )
                    continue
                if not url or verified is not True or _is_secondary_url(url):
                    dropped.append(
                        DroppedLegacyItem(
                            legacy_file=filename,
                            legacy_section="materials",
                            legacy_id=mat_id,
                            label=f"Material {mat_id}",
                            source_url=url,
                            verified=bool(verified) if verified is not None else None,
                            reason_code=DropReasonCode.MISSING_SOURCE_URL if not url else DropReasonCode.UNVERIFIED_ENTRY,
                            reason="재료 출처 미검증 또는 URL 누락",
                        )
                    )
                    continue

                mat_specs: list[CatalogSpecEntry] = []
                for mkey, (si_name, si_unit, scale, conv_note) in sorted(_LEGACY_MATERIAL_SPEC_MAP.items()):
                    if mat.get(mkey) is not None:
                        mat_specs.append(
                            CatalogSpecEntry(
                                name=si_name,
                                value=round(float(mat[mkey]) * scale, 12),
                                unit=si_unit.value,
                                badge=Badge.CITE,
                                notes=conv_note,
                            )
                        )
                seen_ids.add(norm_mat_id)
                migrated.append(
                    CatalogSubmission(
                        id=norm_mat_id,
                        name=f"Material {mat_id} (legacy AA typical reference)",
                        kind="material",
                        category=PartCategory.STRUCTURE.value,
                        vendor="Glemco / Aluminum Association typical",
                        role=None,
                        export_policy=ExportPolicy.EXPORTABLE,
                        badge=Badge.CITE,
                        source_ref=f"Glemco Aluminum {mat_id} material data (migrated from legacy-v0 {filename}; {datasheet_license_notes})",
                        source_url=url,
                        source_locator=note or f"Material properties table for {mat_id}",
                        accessed_on=checked_on,
                        license_spdx=datasheet_license_spdx,
                        license_notes=datasheet_license_notes,
                        mass_kg=None,
                        specs=tuple(mat_specs),
                        notes=f"{note} (S1 주 카탈로그 al6061-t6가 Kaiser 1차 데이터시트 기준임)".strip(),
                        legacy_origin=f"legacy-v0:{filename}#materials.{mat_id}",
                    )
                )

        # Case 2: curated_offline_catalog (`humanoid_jump.json`, `rocket_car.json`, `drone.json`)
        elif kind == "curated_offline_catalog" or "entries" in doc:
            entries_map = doc.get("entries") or {}
            for key in sorted(entries_map.keys()):
                total_inspected += 1
                entry = entries_map[key]
                label = str(entry.get("label") or key)
                url = entry.get("source_url")
                verified = entry.get("verified")
                val = entry.get("value")
                unit = str(entry.get("unit") or "")

                if val is None:
                    reason_code = DropReasonCode.NULL_VALUE_GAP
                    reason = "수치가 null인 미확인 공백 항목(출처·값 모두 없음)"
                elif not url or not isinstance(url, str) or is_placeholder_text(url):
                    reason_code = DropReasonCode.MISSING_SOURCE_URL
                    reason = "source_url이 null/비어 있는 미출처 모델 기본값"
                elif verified is not True:
                    reason_code = DropReasonCode.UNVERIFIED_ENTRY
                    reason = "verified=false로 1차 출처 재확인 미완료(placeholder 또는 미검증 범위)"
                elif unit.upper() in ("USD", "KRW", "EUR") or "price" in key.lower():
                    reason_code = DropReasonCode.OUT_OF_SCOPE_PRICING
                    reason = "가격/통화 항목은 HW-01c 카탈로그 이식 범위 밖(K-01에서 인용 PriceQuote로 다룸)"
                elif _is_secondary_url(url):
                    reason_code = DropReasonCode.SECONDARY_SOURCE_ONLY
                    reason = "Wikipedia 등 2차 출처 인용 항목은 1차 하드웨어 데이터시트 기준 미달로 폐기"
                else:
                    reason_code = DropReasonCode.REFERENCE_BENCHMARK_ONLY
                    reason = (
                        "완제품 벤치마크/MJCF 참조 스칼라(단일 구매·조립 부품 정의가 아님)로 "
                        "부품 카탈로그가 아닌 시나리오 참조 문서에 귀속"
                    )

                dropped.append(
                    DroppedLegacyItem(
                        legacy_file=filename,
                        legacy_section="entries",
                        legacy_id=key,
                        label=label,
                        source_url=url if isinstance(url, str) else None,
                        verified=bool(verified) if verified is not None else None,
                        reason_code=reason_code,
                        reason=reason,
                    )
                )

        # Case 3: costs.json (facility / hardware test cost anchors — out of scope for HW-01c)
        elif "items" in doc:
            cost_items = doc.get("items") or {}
            for key in sorted(cost_items.keys()):
                total_inspected += 1
                item = cost_items[key]
                url = item.get("source_url")
                status = str(item.get("status") or "unverified")
                if not url or status == "unverified":
                    reason_code = DropReasonCode.MISSING_SOURCE_URL
                    reason = f"costs.json 미검증/출처 없는 시험 비용 항목(status={status!r}, 가격 범위 밖)"
                else:
                    reason_code = DropReasonCode.NON_HARDWARE_COST_ANCHOR
                    reason = (
                        f"costs.json 시설·시험 비용 앵커(status={status!r}): 부품 사양이 아니며 "
                        "가격·원가는 HW-01c 범위 밖(K-01)"
                    )
                dropped.append(
                    DroppedLegacyItem(
                        legacy_file=filename,
                        legacy_section="items",
                        legacy_id=key,
                        label=str(item.get("note") or key),
                        source_url=url if isinstance(url, str) else None,
                        verified=status == "sourced",
                        reason_code=reason_code,
                        reason=reason,
                    )
                )

    ordered_migrated = tuple(sorted(migrated, key=lambda s: s.id))
    ordered_dropped = tuple(sorted(dropped, key=lambda d: (d.legacy_file, d.legacy_section, d.legacy_id)))
    report = validate_catalog_bundle(
        ordered_migrated,
        require_primary_source=True,
        require_license=True,
        require_access_date=True,
        require_export_policy=True,
    )
    return LegacyMigrationResult(
        source_files=tuple(sorted(legacy_documents.keys())),
        total_inspected=total_inspected,
        migrated_count=len(ordered_migrated),
        dropped_count=len(ordered_dropped),
        migrated=ordered_migrated,
        dropped=ordered_dropped,
        validation_report=report,
    )


# ---------------------------------------------------------------------------
# Deterministic JSON Schema & JSON serializers
# ---------------------------------------------------------------------------


def catalog_onboarding_json_schema() -> dict[str, Any]:
    """Return a deterministic JSON Schema bundle for `CatalogSubmission` and `CatalogOnboardingReport`."""
    return {
        "$schema": "https://json-schema.org/draft/2020-12/schema",
        "title": "Kinetra Catalog Onboarding Contract (HW-01c)",
        "schema_version": CATALOG_ONBOARDING_SCHEMA_VERSION,
        "definitions": {
            "CatalogSubmission": CatalogSubmission.model_json_schema(),
            "CatalogOnboardingReport": CatalogOnboardingReport.model_json_schema(),
            "LegacyMigrationResult": LegacyMigrationResult.model_json_schema(),
        },
        "allowed_si_units": sorted(SI_UNIT_VALUES),
        "allowed_export_policies": [p.value for p in ExportPolicy],
    }


def catalog_onboarding_to_json(
    report: CatalogOnboardingReport | LegacyMigrationResult | CatalogSubmission,
) -> str:
    """Serialize any onboarding model to deterministic canonical JSON (UTF-8, sorted keys, trailing newline)."""
    return json.dumps(report.model_dump(mode="json"), indent=2, sort_keys=True, ensure_ascii=False) + "\n"


# ---------------------------------------------------------------------------
# File loading & CLI entry point
# ---------------------------------------------------------------------------


def _load_submissions_from_paths(paths: Sequence[Path]) -> list[Mapping[str, Any]]:
    collected: list[Mapping[str, Any]] = []
    for path in sorted(paths, key=lambda p: str(p)):
        if path.is_dir():
            for child in sorted(path.glob("*.json")):
                collected.extend(_load_submissions_from_paths((child,)))
            continue
        raw = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(raw, list):
            for item in raw:
                if isinstance(item, Mapping):
                    collected.append(item)
                else:
                    collected.append({"id": path.stem, "_raw_invalid": item})
        elif isinstance(raw, Mapping):
            if "entries" in raw and isinstance(raw["entries"], list):
                for item in raw["entries"]:
                    if isinstance(item, Mapping):
                        collected.append(item)
            else:
                collected.append(raw)
        else:
            collected.append({"id": path.stem, "_raw_invalid": raw})
    return collected


def _load_legacy_documents_from_paths(paths: Sequence[Path]) -> dict[str, Mapping[str, Any]]:
    docs: dict[str, Mapping[str, Any]] = {}
    for path in sorted(paths, key=lambda p: str(p)):
        if path.is_dir():
            for child in sorted(path.glob("*.json")):
                docs[child.name] = json.loads(child.read_text(encoding="utf-8"))
        else:
            docs[path.name] = json.loads(path.read_text(encoding="utf-8"))
    return docs


def main(argv: Sequence[str] | None = None) -> int:
    """CLI entry point for catalog submission validation, library auditing, and legacy migration."""
    parser = argparse.ArgumentParser(
        prog="python -m kinetra_engine.export.catalog_onboarding",
        description="HW-01c catalog entry onboarding validator and legacy-v0 migration CLI",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_val = sub.add_parser("validate", help="Validate one or more CatalogSubmission JSON files or directories")
    p_val.add_argument("paths", nargs="+", type=Path, help="Submission JSON file(s) or directory")
    p_val.add_argument("--ledger", type=Path, default=None, help="Optional assets/LEDGER.csv path for asset cross-checks")
    p_val.add_argument("--allow-secondary-source", action="store_true", help="Allow secondary domains (testing only)")
    p_val.add_argument("--json", action="store_true", dest="as_json", help="Emit deterministic JSON report")

    p_lib = sub.add_parser("validate-library", help="Audit shipped PartDef JSON files in parts/library/")
    p_lib.add_argument("--library-dir", type=Path, default=None, help="Override library directory")
    p_lib.add_argument("--json", action="store_true", dest="as_json", help="Emit deterministic JSON report")

    p_mig = sub.add_parser("migrate-legacy", help="Migrate legacy-v0 catalog JSON files and emit dropped audit log")
    p_mig.add_argument("paths", nargs="+", type=Path, help="Legacy catalog JSON file(s) or directory")
    p_mig.add_argument("--out", type=Path, default=None, help="Optional output path for JSON migration report")
    p_mig.add_argument("--json", action="store_true", dest="as_json", help="Print full JSON to stdout")

    p_sch = sub.add_parser("schema", help="Print deterministic JSON Schema for CatalogSubmission & Report")
    p_sch.add_argument("--out", type=Path, default=None, help="Optional output file path")

    args = parser.parse_args(list(argv) if argv is not None else None)

    if args.command == "validate":
        try:
            items = _load_submissions_from_paths(args.paths)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"error: failed to read catalog submission(s): {exc}", file=sys.stderr)
            return 2
        report = validate_catalog_bundle(
            items,
            require_primary_source=not args.allow_secondary_source,
            ledger_path=args.ledger,
        )
        if args.as_json:
            print(catalog_onboarding_to_json(report), end="")
        else:
            status = "PASS" if report.accepted else "FAIL"
            print(
                f"[{status}] checked={report.total_entries} accepted={report.accepted_count} "
                f"rejected={report.rejected_count} errors={report.error_count} sha256={report.content_sha256}"
            )
            for finding in report.findings:
                print(
                    f"  - [{finding.severity.value.upper()}] {finding.entry_id}.{finding.field} "
                    f"({finding.code.value}): {finding.message}"
                )
        return 0 if report.accepted else 1

    if args.command == "validate-library":
        report = validate_shipped_library(args.library_dir)
        if args.as_json:
            print(catalog_onboarding_to_json(report), end="")
        else:
            status = "PASS" if report.accepted else "FAIL"
            print(
                f"[{status}] library_parts={report.total_entries} accepted={report.accepted_count} "
                f"rejected={report.rejected_count} errors={report.error_count}"
            )
            for finding in report.findings:
                print(f"  - {finding.entry_id}.{finding.field} ({finding.code.value}): {finding.message}")
        return 0 if report.accepted else 1

    if args.command == "migrate-legacy":
        try:
            docs = _load_legacy_documents_from_paths(args.paths)
        except (OSError, json.JSONDecodeError) as exc:
            print(f"error: failed to read legacy catalog file(s): {exc}", file=sys.stderr)
            return 2
        result = migrate_legacy_catalog(docs)
        rendered = catalog_onboarding_to_json(result)
        if args.out is not None:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(rendered, encoding="utf-8")
        if args.as_json or args.out is None:
            print(rendered, end="")
        else:
            print(
                f"[MIGRATED] files={len(result.source_files)} inspected={result.total_inspected} "
                f"migrated={result.migrated_count} dropped={result.dropped_count} "
                f"validation_accepted={result.validation_report.accepted}"
            )
        return 0 if result.validation_report.accepted else 1

    if args.command == "schema":
        rendered = json.dumps(catalog_onboarding_json_schema(), indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        if args.out is not None:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(rendered, encoding="utf-8")
        else:
            print(rendered, end="")
        return 0

    return 2


__all__ = [
    "CATALOG_ONBOARDING_FORMAT",
    "CATALOG_ONBOARDING_SCHEMA_VERSION",
    "CATALOG_SUBMISSION_FORMAT",
    "DEFAULT_DATASHEET_LICENSE_NOTE",
    "DEFAULT_DATASHEET_LICENSE_SPDX",
    "LEGACY_MIGRATION_FORMAT",
    "NON_SI_UNIT_HINTS",
    "SECONDARY_SOURCE_DOMAINS",
    "SI_UNIT_VALUES",
    "CatalogAssetRef",
    "CatalogEntryValidationResult",
    "CatalogOnboardingFinding",
    "CatalogOnboardingReport",
    "CatalogSpecEntry",
    "CatalogSubmission",
    "DropReasonCode",
    "DroppedLegacyItem",
    "LegacyMigrationResult",
    "OnboardingCheckCode",
    "OnboardingSeverity",
    "catalog_onboarding_json_schema",
    "catalog_onboarding_to_json",
    "is_placeholder_text",
    "main",
    "migrate_legacy_catalog",
    "validate_catalog_bundle",
    "validate_catalog_submission",
    "validate_partdef_catalog_sources",
    "validate_shipped_library",
]


if __name__ == "__main__":
    raise SystemExit(main())
