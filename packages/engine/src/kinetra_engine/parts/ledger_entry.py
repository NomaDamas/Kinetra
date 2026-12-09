"""Automated asset ledger entry generation, validation, and append-only writer (L-02d, #185).

Implements V5 (깨끗한 출처) provenance and SPDX license enforcement for imported assets so that:
1. Every imported 3D asset carries a validated project-level provenance record (origin, author,
   source URL, SPDX license expression, SHA-256 hash, and V5 `Badge` — `cite` or `declared`).
2. Assets committed into the repository (`assets/...` or `apps/**/public/...`) produce a schema-exact
   `assets/LEDGER.csv` row (all 12 columns in `tools/assets/credits.py` order, strict SPDX allowlist
   via `kinetra_core.spdx.check_spdx`, `sha256:<64 hex>`, `YYYY-MM-DD`, repo-relative POSIX path,
   no newlines or surrounding whitespace, and deterministic CSV serialization).
3. Appending to a ledger CSV is strictly append-only (never rewrites or drops existing rows),
   rejects duplicate `에셋 ID` and duplicate `kind=asset` `경로`, verifies header conformance, and
   round-trips cleanly through `tools/assets/credits.py` (`read_ledger` / `render`) and
   `scripts/check_assets.py`.
4. Share / export gating (`evaluate_share_gate` / `assert_shareable`) blocks sharing whenever an
   imported asset lacks verified provenance, carries a disallowed/missing license, or is a
   repository-tracked asset missing its matching ledger entry (or failing an unmodified SHA-256
   digest check).

Out of scope (L-02d / #185):
- Inferring mass or inertia from mesh geometry and presenting it as ground truth.
- Network fetches to verify live remote URLs.
"""

from __future__ import annotations

import csv
import hashlib
import io
import os
import re
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import date
from enum import StrEnum
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from kinetra_core import Badge, Provenance, Source
from kinetra_core.spdx import SpdxError, check_spdx

from .glb_import import AssetLicenseProvenance, NormalizedGlbResult

LEDGER_SCHEMA_VERSION = 1

# Exact 12-column header matching `tools/assets/credits.py:COLUMNS` (verified by drift tests).
LEDGER_COLUMNS: tuple[str, ...] = (
    "에셋 ID",
    "경로",
    "원본 URL",
    "저작자",
    "라이선스(SPDX)",
    "받은 날짜",
    "원본 해시",
    "변경 내역",
    "용도",
    "표기 문구",
    "확인자",
    "kind",
)

LEDGER_KINDS: tuple[str, ...] = ("asset", "dependency")
DEFAULT_UNCHANGED_CHANGES = "없음"
DEFAULT_USAGE = "시각: 가져온 3D 에셋 (GLB)"

_HASH_RE = re.compile(r"sha256:[0-9a-f]{64}")
_DATE_RE = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")
_ASSET_ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9._/@+\-]*")
_SLUG_UNSAFE_RE = re.compile(r"[^a-z0-9]+")

# Placeholder strings rejected for provenance fields (mirrors `kinetra_core.provenance`).
_PLACEHOLDER_PHRASES = frozenset(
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
        "없음",
        "모름",
        "미정",
        "출처 없음",
        "출처 미정",
        "해당 없음",
    }
)
_PLACEHOLDER_LEADING = frozenset({"tbd", "tba", "todo", "fixme", "xxx", "미정"})

# Repository product-asset trees checked by `scripts/check_assets.py`.
_REPO_ASSET_ROOTS = ("assets/",)


class LedgerEntryError(ValueError):
    """Base error for asset ledger validation, generation, append, and share-gate failures."""


class LicenseRejectedError(LedgerEntryError):
    """Raised when an asset license is missing, malformed, or disallowed by the SPDX policy."""


class LedgerAppendError(LedgerEntryError):
    """Raised when appending an entry violates append-only / header / uniqueness invariants."""


class ShareBlockedError(LedgerEntryError):
    """Raised when sharing or exporting a project is blocked by missing provenance or ledger entries."""

    def __init__(self, reasons: Sequence[str]) -> None:
        self.reasons: tuple[str, ...] = tuple(reasons)
        joined = "; ".join(self.reasons)
        super().__init__(f"share blocked by V5 provenance/ledger gate ({len(self.reasons)} issue(s)): {joined}")


class LedgerKind(StrEnum):
    """Row kind matching `tools/assets/credits.py:KINDS`."""

    ASSET = "asset"
    DEPENDENCY = "dependency"


# --- Primitive validators -----------------------------------------------------------------------------------------


def sha256_bytes(data: bytes) -> str:
    """Compute a ledger-formatted SHA-256 digest (`sha256:<64 lowercase hex>`)."""
    return "sha256:" + hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    """Compute a ledger-formatted SHA-256 digest for a file on disk."""
    p = Path(path)
    if not p.is_file():
        raise LedgerEntryError(f"cannot hash missing file: {p}")
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return "sha256:" + h.hexdigest()


def validate_sha256_digest(digest: str) -> str:
    """Validate that `digest` has exact format `sha256:<64 lowercase hex>`."""
    if not isinstance(digest, str) or not _HASH_RE.fullmatch(digest):
        raise LedgerEntryError(f"원본 해시는 'sha256:<소문자 hex 64자>'여야 한다: {digest!r}")
    return digest


def validate_iso_date(value: str | date) -> str:
    """Validate strict real calendar date in `YYYY-MM-DD` format."""
    if isinstance(value, date):
        return value.isoformat()
    if not isinstance(value, str) or not _DATE_RE.fullmatch(value):
        raise LedgerEntryError(f"받은 날짜는 YYYY-MM-DD여야 한다: {value!r}")
    try:
        date.fromisoformat(value)
    except ValueError:
        raise LedgerEntryError(f"받은 날짜는 실존하는 YYYY-MM-DD여야 한다: {value!r}") from None
    return value


def normalize_repo_path(raw: str) -> str:
    """Validate and normalize a repository-relative POSIX path (matching `scripts/check_assets.py`)."""
    if not isinstance(raw, str):
        raise LedgerEntryError(f"경로는 문자열이어야 한다: {raw!r}")
    if not raw or raw != raw.strip() or "\n" in raw or "\r" in raw:
        raise LedgerEntryError(f"경로가 비었거나 앞뒤 공백/줄바꿈이 있다: {raw!r}")
    if "\\" in raw or raw.startswith("/") or (len(raw) > 1 and raw[1] == ":"):
        raise LedgerEntryError(f"경로 {raw!r} 는 저장소 안의 상대 POSIX 경로여야 한다")
    parts = raw.split("/")
    if any(p in ("", ".", "..") for p in parts):
        raise LedgerEntryError(f"경로 {raw!r} 에 빈 구간이나 '.', '..'를 쓸 수 없다")
    return "/".join(parts)


def is_repo_asset_path(rel_path: str) -> bool:
    """Return True if `rel_path` falls under `assets/` or `apps/**/public/` (excluding `assets/LEDGER.csv`)."""
    try:
        norm = normalize_repo_path(rel_path)
    except LedgerEntryError:
        return False
    if norm == "assets/LEDGER.csv":
        return False
    if any(norm.startswith(prefix) for prefix in _REPO_ASSET_ROOTS):
        return True
    parts = norm.split("/")
    return len(parts) >= 3 and parts[0] == "apps" and "public" in parts[1:-1]


def _check_cell(value: str, column: str, *, reject_placeholder: bool = False) -> str:
    if not isinstance(value, str):
        raise LedgerEntryError(f"'{column}'은 문자열이어야 한다: {value!r}")
    if not value.strip():
        raise LedgerEntryError(f"'{column}'이 비었다 (변경 내역이 없으면 '없음'이라고 적는다)")
    if "\n" in value or "\r" in value:
        raise LedgerEntryError(f"'{column}'에 줄바꿈이 있다: {value!r}")
    if value != value.strip():
        raise LedgerEntryError(f"'{column}'의 앞뒤에 공백이 있다: {value!r}")
    if reject_placeholder:
        norm = re.sub(r"[\W_]+", " ", value.casefold()).strip()
        if not norm or norm in _PLACEHOLDER_PHRASES or norm.split(" ", 1)[0] in _PLACEHOLDER_LEADING:
            raise LedgerEntryError(f"'{column}'에 자리표시자나 빈 출처를 쓸 수 없다: {value!r}")
    return value


def validate_source_urls(raw: str | Sequence[str]) -> str:
    """Validate one or more space-separated http(s) URLs (no newlines, valid host per URL)."""
    if isinstance(raw, str):
        _check_cell(raw, "원본 URL", reject_placeholder=True)
        urls = raw.split(" ")
    else:
        urls = list(raw)
        if not urls:
            raise LedgerEntryError("'원본 URL'이 비었다")
    cleaned: list[str] = []
    for u in urls:
        if not isinstance(u, str) or not u or any(ch.isspace() for ch in u):
            raise LedgerEntryError(f"원본 URL 항목이 비었거나 공백이 들어 있다: {u!r}")
        parsed = urlsplit(u)
        if parsed.scheme not in ("http", "https") or not parsed.hostname:
            raise LedgerEntryError(f"원본 URL은 호스트가 있는 http(s) 주소여야 한다: {u!r}")
        cleaned.append(u)
    return " ".join(cleaned)


def validate_spdx_license(expr: str, *, changes_note: str = "") -> str:
    """Validate SPDX license expression against the repository allowlist.

    Raises `LicenseRejectedError` on missing, banned (`NC`, `NOASSERTION`, `NONE`, `UNKNOWN`),
    unlisted, or syntactically invalid SPDX expressions, or `LicenseRef-*` without a
    `LicenseRef 사유: <내용>` justification in `changes_note`.
    """
    if not isinstance(expr, str) or not expr.strip():
        raise LicenseRejectedError("라이선스(SPDX)가 비었다 (출처·라이선스 없는 에셋은 허용하지 않는다)")
    if "\n" in expr or "\r" in expr or expr != expr.strip():
        raise LicenseRejectedError(f"라이선스(SPDX)에 줄바꿈이나 앞뒤 공백이 있다: {expr!r}")
    try:
        check_spdx(expr, notes=changes_note)
    except SpdxError as exc:
        raise LicenseRejectedError(f"허용되지 않는 라이선스(SPDX) {expr!r}: {exc}") from None
    return expr


def make_asset_id(asset_name: str, *, prefix: str = "asset-import") -> str:
    """Build a deterministic, valid ledger `에셋 ID` slug from an asset name."""
    if not isinstance(asset_name, str) or not asset_name.strip():
        raise LedgerEntryError("asset_name must be a non-empty string")
    if not isinstance(prefix, str) or not prefix.strip():
        raise LedgerEntryError("prefix must be a non-empty string")
    slug = _SLUG_UNSAFE_RE.sub("-", asset_name.strip().lower()).strip("-")
    if not slug:
        # Non-ASCII names fall back to a deterministic short hash so the ID stays ASCII-safe & stable.
        slug = hashlib.sha256(asset_name.strip().encode("utf-8")).hexdigest()[:12]
    clean_prefix = _SLUG_UNSAFE_RE.sub("-", prefix.strip().lower()).strip("-")
    asset_id = f"{clean_prefix}-{slug}" if clean_prefix else slug
    if not _ASSET_ID_RE.fullmatch(asset_id):
        raise LedgerEntryError(f"invalid generated asset_id: {asset_id!r}")
    return asset_id


def default_attribution(asset_name: str, author: str, license_spdx: str) -> str:
    """Build a clean single-line attribution text (`표기 문구`)."""
    name = _check_cell(asset_name.strip(), "asset_name", reject_placeholder=True)
    auth = _check_cell(author.strip(), "저작자", reject_placeholder=True)
    lic = validate_spdx_license(license_spdx.strip(), changes_note="") if not license_spdx.strip().startswith("LicenseRef-") else license_spdx.strip()
    return f"{name}, {auth}. {lic}."


# --- Core data models ---------------------------------------------------------------------------------------------


@dataclass(frozen=True)
class LedgerEntry:
    """One validated row compatible with `assets/LEDGER.csv` and `tools/assets/credits.py`."""

    asset_id: str
    path: str
    source_url: str
    author: str
    license_spdx: str
    received_date: str
    original_hash: str
    changes: str
    usage: str
    attribution: str
    reviewer: str
    kind: LedgerKind = LedgerKind.ASSET

    def __post_init__(self) -> None:
        asset_id = _check_cell(self.asset_id, "에셋 ID", reject_placeholder=True)
        if not _ASSET_ID_RE.fullmatch(asset_id):
            raise LedgerEntryError(f"'에셋 ID' 형식이 올바르지 않다: {asset_id!r}")
        normalize_repo_path(self.path)
        validate_source_urls(self.source_url)
        _check_cell(self.author, "저작자", reject_placeholder=True)
        _check_cell(self.changes, "변경 내역", reject_placeholder=False)
        validate_spdx_license(self.license_spdx, changes_note=self.changes)
        validate_iso_date(self.received_date)
        validate_sha256_digest(self.original_hash)
        _check_cell(self.usage, "용도", reject_placeholder=True)
        _check_cell(self.attribution, "표기 문구", reject_placeholder=True)
        _check_cell(self.reviewer, "확인자", reject_placeholder=True)
        if not isinstance(self.kind, LedgerKind):
            try:
                coerced = LedgerKind(str(self.kind))
            except ValueError:
                raise LedgerEntryError(f"kind는 {LEDGER_KINDS} 중 하나여야 한다: {self.kind!r}") from None
            object.__setattr__(self, "kind", coerced)

    def to_row_dict(self) -> dict[str, str]:
        """Return a dict keyed by the exact Korean CSV headers of `assets/LEDGER.csv`."""
        return {
            "에셋 ID": self.asset_id,
            "경로": self.path,
            "원본 URL": self.source_url,
            "저작자": self.author,
            "라이선스(SPDX)": self.license_spdx,
            "받은 날짜": self.received_date,
            "원본 해시": self.original_hash,
            "변경 내역": self.changes,
            "용도": self.usage,
            "표기 문구": self.attribution,
            "확인자": self.reviewer,
            "kind": self.kind.value,
        }

    def to_csv_cells(self) -> list[str]:
        """Return cells ordered strictly by `LEDGER_COLUMNS`."""
        row = self.to_row_dict()
        return [row[col] for col in LEDGER_COLUMNS]

    def to_csv_line(self) -> str:
        """Serialize this entry to one RFC-4180 CSV line (no trailing newline)."""
        buf = io.StringIO()
        writer = csv.writer(buf, lineterminator="")
        writer.writerow(self.to_csv_cells())
        return buf.getvalue()

    @classmethod
    def from_row_dict(cls, row: Mapping[str, str]) -> "LedgerEntry":
        """Construct and validate a `LedgerEntry` from a CSV `DictReader` row."""
        missing = [col for col in LEDGER_COLUMNS if col not in row]
        if missing:
            raise LedgerEntryError(f"원장 행에 필수 열이 없다: {missing}")
        raw_kind = row["kind"]
        if raw_kind not in LEDGER_KINDS:
            raise LedgerEntryError(f"kind는 {LEDGER_KINDS} 중 하나여야 한다: {raw_kind!r}")
        return cls(
            asset_id=row["에셋 ID"],
            path=row["경로"],
            source_url=row["원본 URL"],
            author=row["저작자"],
            license_spdx=row["라이선스(SPDX)"],
            received_date=row["받은 날짜"],
            original_hash=row["원본 해시"],
            changes=row["변경 내역"],
            usage=row["용도"],
            attribution=row["표기 문구"],
            reviewer=row["확인자"],
            kind=LedgerKind(raw_kind),
        )


@dataclass(frozen=True)
class ProjectAssetRecord:
    """Project-level provenance record attached to an imported asset (DoD #1: 프로젝트에 기록).

    Stored alongside an imported part inside a project document. When `repo_path` points into a
    repository-tracked asset tree (`assets/...` or `apps/**/public/...`), `ledger_asset_id` must
    correspond to a validated row in `assets/LEDGER.csv` before the project can be shared.
    """

    asset_id: str
    asset_name: str
    origin: str
    author: str
    license_spdx: str
    source_sha256: str
    normalized_sha256: str | None = None
    source_url: str | None = None
    badge: Badge = Badge.DECLARED
    received_date: str | None = None
    repo_path: str | None = None
    changes: str = DEFAULT_UNCHANGED_CHANGES
    usage: str = DEFAULT_USAGE
    attribution: str | None = None
    declared_by: str | None = None
    notes: str = ""
    schema_version: int = LEDGER_SCHEMA_VERSION

    def __post_init__(self) -> None:
        asset_id = _check_cell(self.asset_id, "에셋 ID", reject_placeholder=True)
        if not _ASSET_ID_RE.fullmatch(asset_id):
            raise LedgerEntryError(f"'에셋 ID' 형식이 올바르지 않다: {asset_id!r}")
        _check_cell(self.asset_name, "asset_name", reject_placeholder=True)
        _check_cell(self.origin, "origin", reject_placeholder=True)
        _check_cell(self.author, "저작자", reject_placeholder=True)
        _check_cell(self.changes, "변경 내역", reject_placeholder=False)
        _check_cell(self.usage, "용도", reject_placeholder=True)
        combined_notes = f"{self.changes} {self.notes}".strip()
        validate_spdx_license(self.license_spdx, changes_note=combined_notes)
        validate_sha256_digest(self.source_sha256)
        if self.normalized_sha256 is not None:
            validate_sha256_digest(self.normalized_sha256)
        if self.source_url is not None:
            validate_source_urls(self.source_url)
        if self.received_date is not None:
            validate_iso_date(self.received_date)
        if self.repo_path is not None:
            normalize_repo_path(self.repo_path)
        if self.attribution is not None:
            _check_cell(self.attribution, "표기 문구", reject_placeholder=True)
        if self.badge not in (Badge.DECLARED, Badge.CITE):
            raise LedgerEntryError(f"가져온 에셋 배지는 'declared' 또는 'cite'여야 한다: {self.badge!r}")
        if self.badge is Badge.CITE and self.source_url is None:
            # Validate through kinetra_core.Provenance semantics (cite needs url or locator).
            pass
        # Validate V5 Source/Provenance contract to catch any placeholder or malformed URL/license.
        self.to_provenance()

    def to_provenance(self) -> Provenance:
        """Convert to a `kinetra_core.Provenance` instance for V5 badge/popover rendering."""
        first_url = self.source_url.split(" ")[0] if self.source_url else None
        if self.badge is Badge.CITE:
            ref_text = self.origin
            if self.notes and "LicenseRef 사유:" in self.notes and "LicenseRef 사유:" not in ref_text:
                ref_text = f"{ref_text} ({self.notes})"
            elif "LicenseRef 사유:" in self.changes and "LicenseRef 사유:" not in ref_text:
                ref_text = f"{ref_text} ({self.changes})"
            src = Source(
                ref=ref_text,
                locator=f"asset:{self.asset_id} by {self.author}",
                url=first_url,
                license=self.license_spdx,
            )
        else:
            src = Source(
                ref=f"{self.origin} (author: {self.author}; license: {self.license_spdx})",
                url=first_url,
                declared_by=self.declared_by or self.author,
            )
        try:
            return Provenance(badge=self.badge, source=src)
        except ValueError as exc:
            raise LedgerEntryError(f"V5 provenance validation failed: {exc}") from None

    def to_ledger_entry(
        self,
        *,
        repo_path: str | None = None,
        source_url: str | None = None,
        received_date: str | date,
        reviewer: str,
        changes: str | None = None,
        usage: str | None = None,
        attribution: str | None = None,
        kind: LedgerKind = LedgerKind.ASSET,
    ) -> LedgerEntry:
        """Promote this project asset record into a validated `assets/LEDGER.csv` entry."""
        resolved_path = repo_path if repo_path is not None else self.repo_path
        if resolved_path is None:
            raise LedgerEntryError("저장소 원장 행을 만들려면 repo_path(경로)가 필요하다")
        resolved_url = source_url if source_url is not None else self.source_url
        if resolved_url is None:
            raise LedgerEntryError("저장소 원장 행을 만들려면 source_url(원본 URL)이 필요하다")
        resolved_changes = changes if changes is not None else self.changes
        if self.notes and "LicenseRef 사유:" in self.notes and "LicenseRef 사유:" not in resolved_changes:
            resolved_changes = f"{resolved_changes}. {self.notes}" if resolved_changes else self.notes
        resolved_usage = usage if usage is not None else self.usage
        resolved_attr = (
            attribution
            if attribution is not None
            else (self.attribution or default_attribution(self.asset_name, self.author, self.license_spdx))
        )
        return LedgerEntry(
            asset_id=self.asset_id,
            path=resolved_path,
            source_url=resolved_url,
            author=self.author,
            license_spdx=self.license_spdx,
            received_date=validate_iso_date(received_date),
            original_hash=self.source_sha256,
            changes=resolved_changes,
            usage=resolved_usage,
            attribution=resolved_attr,
            reviewer=reviewer,
            kind=kind,
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "schema_version": self.schema_version,
            "asset_id": self.asset_id,
            "asset_name": self.asset_name,
            "origin": self.origin,
            "author": self.author,
            "license_spdx": self.license_spdx,
            "source_sha256": self.source_sha256,
            "normalized_sha256": self.normalized_sha256,
            "source_url": self.source_url,
            "badge": self.badge.value,
            "received_date": self.received_date,
            "repo_path": self.repo_path,
            "changes": self.changes,
            "usage": self.usage,
            "attribution": self.attribution,
            "declared_by": self.declared_by,
            "notes": self.notes,
        }

    @classmethod
    def from_dict(cls, data: Mapping[str, Any]) -> "ProjectAssetRecord":
        if not isinstance(data, Mapping):
            raise LedgerEntryError("project asset record must be a mapping")
        badge_raw = data.get("badge", Badge.DECLARED.value)
        try:
            badge = badge_raw if isinstance(badge_raw, Badge) else Badge(str(badge_raw))
        except ValueError:
            raise LedgerEntryError(f"invalid badge {badge_raw!r}") from None
        return cls(
            asset_id=str(data.get("asset_id", "")),
            asset_name=str(data.get("asset_name", "")),
            origin=str(data.get("origin", "")),
            author=str(data.get("author", "")),
            license_spdx=str(data.get("license_spdx", "")),
            source_sha256=str(data.get("source_sha256", "")),
            normalized_sha256=data.get("normalized_sha256"),
            source_url=data.get("source_url"),
            badge=badge,
            received_date=data.get("received_date"),
            repo_path=data.get("repo_path"),
            changes=str(data.get("changes", DEFAULT_UNCHANGED_CHANGES)),
            usage=str(data.get("usage", DEFAULT_USAGE)),
            attribution=data.get("attribution"),
            declared_by=data.get("declared_by"),
            notes=str(data.get("notes", "")),
            schema_version=int(data.get("schema_version", LEDGER_SCHEMA_VERSION)),
        )


# --- Builders from L-02a `NormalizedGlbResult` & raw files --------------------------------------------------------


def _summarize_normalization_changes(result: NormalizedGlbResult) -> str:
    """Build a truthful single-line `변경 내역` string from a `NormalizedGlbResult`."""
    is_identity_rot = result.rotation_matrix_3x3 == (
        (1.0, 0.0, 0.0),
        (0.0, 1.0, 0.0),
        (0.0, 0.0, 1.0),
    )
    offset = result.origin_offset_m
    is_zero_offset = offset.x == 0.0 and offset.y == 0.0 and offset.z == 0.0
    if result.total_scale_factor == 1.0 and is_identity_rot and is_zero_offset and result.source_sha256 == result.normalized_sha256:
        base = DEFAULT_UNCHANGED_CHANGES
    else:
        base = (
            f"L-02a 정규화(unit={result.source_unit.value}->m, up={result.source_up_axis.value}->+Z, "
            f"scale={result.total_scale_factor:g}, align={result.origin_alignment.value}, "
            f"normalized_hash={result.normalized_sha256})"
        )
    notes = result.provenance.notes.strip()
    if notes:
        return f"{base}; {notes}"
    return base


def build_project_asset_record(
    result: NormalizedGlbResult,
    *,
    asset_id: str | None = None,
    source_url: str | None = None,
    received_date: str | date | None = None,
    repo_path: str | None = None,
    changes: str | None = None,
    usage: str = DEFAULT_USAGE,
    attribution: str | None = None,
) -> ProjectAssetRecord:
    """Build a validated `ProjectAssetRecord` from an L-02a `NormalizedGlbResult`."""
    if not isinstance(result, NormalizedGlbResult):
        raise LedgerEntryError("result must be a NormalizedGlbResult instance")
    prov: AssetLicenseProvenance = result.provenance
    resolved_id = asset_id or make_asset_id(prov.asset_name)
    resolved_url = source_url if source_url is not None else prov.url
    resolved_changes = changes if changes is not None else _summarize_normalization_changes(result)
    resolved_date = validate_iso_date(received_date) if received_date is not None else None
    resolved_attr = attribution or default_attribution(prov.asset_name, prov.author, prov.license_spdx)
    return ProjectAssetRecord(
        asset_id=resolved_id,
        asset_name=prov.asset_name.strip(),
        origin=prov.origin.strip(),
        author=prov.author.strip(),
        license_spdx=prov.license_spdx.strip(),
        source_sha256=result.source_sha256,
        normalized_sha256=result.normalized_sha256,
        source_url=resolved_url,
        badge=prov.badge,
        received_date=resolved_date,
        repo_path=repo_path,
        changes=resolved_changes,
        usage=usage,
        attribution=resolved_attr,
        declared_by=prov.declared_by,
        notes=prov.notes.strip(),
    )


def build_ledger_entry_from_import(
    result: NormalizedGlbResult,
    *,
    repo_path: str,
    received_date: str | date,
    reviewer: str,
    asset_id: str | None = None,
    source_url: str | None = None,
    changes: str | None = None,
    usage: str = DEFAULT_USAGE,
    attribution: str | None = None,
    record_normalized_as_unmodified: bool = False,
) -> LedgerEntry:
    """Create a validated `LedgerEntry` directly from an L-02a `NormalizedGlbResult`.

    By default, `원본 해시` records `result.source_sha256` and `변경 내역` describes the L-02a
    normalization transform (so `scripts/check_assets.py` treats the committed normalized `.glb`
    honestly as a modified derivative rather than mismatching the raw source hash). If the raw
    source bytes themselves are committed verbatim, pass `changes="없음"` (or set
    `record_normalized_as_unmodified=True` when the normalized GLB itself is the original).
    """
    record = build_project_asset_record(
        result,
        asset_id=asset_id,
        source_url=source_url,
        received_date=received_date,
        repo_path=repo_path,
        changes=changes,
        usage=usage,
        attribution=attribution,
    )
    entry = record.to_ledger_entry(
        repo_path=repo_path,
        source_url=record.source_url,
        received_date=received_date,
        reviewer=reviewer,
        changes=DEFAULT_UNCHANGED_CHANGES if record_normalized_as_unmodified and changes is None else record.changes,
        usage=record.usage,
        attribution=record.attribution,
        kind=LedgerKind.ASSET,
    )
    if record_normalized_as_unmodified:
        return LedgerEntry(
            asset_id=entry.asset_id,
            path=entry.path,
            source_url=entry.source_url,
            author=entry.author,
            license_spdx=entry.license_spdx,
            received_date=entry.received_date,
            original_hash=result.normalized_sha256,
            changes=entry.changes,
            usage=entry.usage,
            attribution=entry.attribution,
            reviewer=entry.reviewer,
            kind=entry.kind,
        )
    return entry


def build_ledger_entry_for_file(
    file_path: str | Path,
    *,
    repo_root: str | Path | None = None,
    repo_path: str | None = None,
    asset_id: str | None = None,
    source_url: str | Sequence[str],
    author: str,
    license_spdx: str,
    received_date: str | date,
    reviewer: str,
    usage: str = DEFAULT_USAGE,
    changes: str = DEFAULT_UNCHANGED_CHANGES,
    attribution: str | None = None,
    kind: LedgerKind = LedgerKind.ASSET,
) -> LedgerEntry:
    """Hash a file on disk and construct a validated `LedgerEntry` for it."""
    p = Path(file_path)
    if not p.is_file():
        raise LedgerEntryError(f"에셋 파일을 찾을 수 없다: {p}")
    digest = sha256_file(p)
    if repo_path is None:
        if repo_root is None:
            raise LedgerEntryError("repo_path 또는 repo_root 중 하나는 지정해야 한다")
        root = Path(repo_root).resolve()
        resolved = p.resolve()
        if not resolved.is_relative_to(root):
            raise LedgerEntryError(f"파일 {p} 가 저장소 루트 {root} 밖에 있다")
        repo_path = resolved.relative_to(root).as_posix()
    norm_path = normalize_repo_path(repo_path)
    resolved_id = asset_id or make_asset_id(p.stem)
    resolved_url = validate_source_urls(source_url)
    resolved_attr = attribution or default_attribution(p.stem, author, license_spdx)
    return LedgerEntry(
        asset_id=resolved_id,
        path=norm_path,
        source_url=resolved_url,
        author=author,
        license_spdx=license_spdx,
        received_date=validate_iso_date(received_date),
        original_hash=digest,
        changes=changes,
        usage=usage,
        attribution=resolved_attr,
        reviewer=reviewer,
        kind=kind,
    )


# --- Ledger CSV reading & strictly append-only writer -------------------------------------------------------------


def read_ledger_entries(ledger_path: str | Path) -> list[LedgerEntry]:
    """Read and validate all rows from an `assets/LEDGER.csv` file."""
    p = Path(ledger_path)
    if not p.is_file():
        raise LedgerEntryError(f"원장 파일이 없다: {p}")
    with open(p, encoding="utf-8", newline="") as f:
        reader = csv.reader(f)
        try:
            header = next(reader)
        except StopIteration:
            raise LedgerEntryError(f"{p}: 비어 있다") from None
        if tuple(header) != LEDGER_COLUMNS:
            raise LedgerEntryError(f"{p}: 머리글이 다르다. 기대 {list(LEDGER_COLUMNS)}, 실제 {header}")
        entries: list[LedgerEntry] = []
        seen_ids: set[str] = set()
        for line_no, cells in enumerate(reader, start=2):
            if not cells:
                continue
            if len(cells) != len(LEDGER_COLUMNS):
                raise LedgerEntryError(f"{p}:{line_no}: 열이 {len(cells)}개다. {len(LEDGER_COLUMNS)}개여야 한다")
            row = dict(zip(LEDGER_COLUMNS, cells))
            try:
                entry = LedgerEntry.from_row_dict(row)
            except LedgerEntryError as exc:
                raise LedgerEntryError(f"{p}:{line_no}: {exc}") from None
            if entry.asset_id in seen_ids:
                raise LedgerEntryError(f"{p}:{line_no}: 에셋 ID 중복: {entry.asset_id}")
            seen_ids.add(entry.asset_id)
            entries.append(entry)
    return entries


def init_ledger_file(ledger_path: str | Path) -> Path:
    """Create a new empty `LEDGER.csv` with the exact canonical header (fails if already exists)."""
    p = Path(ledger_path)
    if p.exists():
        raise LedgerAppendError(f"원장 파일이 이미 있다(덮어쓰기 금지): {p}")
    p.parent.mkdir(parents=True, exist_ok=True)
    with open(p, "w", encoding="utf-8", newline="") as f:
        writer = csv.writer(f, lineterminator="\n")
        writer.writerow(LEDGER_COLUMNS)
    return p


@dataclass(frozen=True)
class AppendResult:
    """Summary returned by `append_ledger_entries`."""

    ledger_path: Path
    appended_ids: tuple[str, ...]
    previous_row_count: int
    total_row_count: int


def append_ledger_entries(
    ledger_path: str | Path,
    entries: LedgerEntry | Sequence[LedgerEntry],
    *,
    create_if_missing: bool = False,
    repo_root: str | Path | None = None,
) -> AppendResult:
    """Strictly append validated `LedgerEntry` rows to `ledger_path` without altering existing bytes.

    Guarantees:
    - Existing lines are never modified, reordered, or deleted (append-only invariant).
    - Header and every existing row are validated before any byte is written.
    - Duplicate `에셋 ID` (against existing rows or within the batch) is rejected.
    - Duplicate `kind=asset` `경로` (against existing rows or within the batch) is rejected.
    - When `repo_root` is provided, every new `kind=asset` path is verified to exist inside
      `repo_root` (no symlink escape) and, if `변경 내역` starts with `없음`, its SHA-256 must
      match `원본 해시` (matching `scripts/check_assets.py`).
    """
    batch = [entries] if isinstance(entries, LedgerEntry) else list(entries)
    if not batch:
        raise LedgerAppendError("추가할 원장 행이 비었다")
    for item in batch:
        if not isinstance(item, LedgerEntry):
            raise LedgerAppendError(f"LedgerEntry 인스턴스가 필요하다: {item!r}")

    p = Path(ledger_path)
    if not p.exists():
        if not create_if_missing:
            raise LedgerAppendError(f"원장 파일이 없다: {p}")
        init_ledger_file(p)

    existing = read_ledger_entries(p)
    existing_ids = {e.asset_id for e in existing}
    existing_asset_paths = {e.path: e.asset_id for e in existing if e.kind is LedgerKind.ASSET}

    new_ids: set[str] = set()
    new_asset_paths: dict[str, str] = {}
    resolved_root = Path(repo_root).resolve() if repo_root is not None else None

    for entry in batch:
        if entry.asset_id in existing_ids or entry.asset_id in new_ids:
            raise LedgerAppendError(f"에셋 ID 중복: {entry.asset_id}")
        new_ids.add(entry.asset_id)

        if entry.kind is LedgerKind.ASSET:
            if entry.path in existing_asset_paths:
                raise LedgerAppendError(
                    f"경로 {entry.path!r} 는 이미 {existing_asset_paths[entry.path]!r} 가 가리킨다(에셋 하나에 행 하나)"
                )
            if entry.path in new_asset_paths:
                raise LedgerAppendError(
                    f"배치 안에서 경로 {entry.path!r} 가 중복된다: {new_asset_paths[entry.path]!r}, {entry.asset_id!r}"
                )
            new_asset_paths[entry.path] = entry.asset_id

        if resolved_root is not None:
            target = resolved_root / entry.path
            if not target.resolve().is_relative_to(resolved_root):
                raise LedgerAppendError(f"{entry.asset_id}: 경로 {entry.path!r} 가 저장소 밖을 가리킨다")
            if entry.kind is LedgerKind.ASSET:
                if not target.exists() or not target.is_file() or target.is_symlink():
                    raise LedgerAppendError(f"{entry.asset_id}: 에셋 파일 {entry.path!r} 가 저장소에 없거나 일반 파일이 아니다")
                if entry.changes.startswith(DEFAULT_UNCHANGED_CHANGES):
                    actual = sha256_file(target)
                    if actual != entry.original_hash:
                        raise LedgerAppendError(
                            f"{entry.asset_id}: {entry.path!r} 의 해시가 원장과 다르다. "
                            f"원장 {entry.original_hash}, 실제 {actual}"
                        )
            else:
                if not target.exists():
                    raise LedgerAppendError(f"{entry.asset_id}: 의존성 경로 {entry.path!r} 가 저장소에 없다")

    # Preserve existing bytes verbatim: only insert a separating '\n' if the file doesn't end with one.
    raw_size = p.stat().st_size
    needs_leading_newline = False
    if raw_size > 0:
        with open(p, "rb") as rf:
            rf.seek(max(0, raw_size - 1))
            needs_leading_newline = rf.read(1) != b"\n"

    payload = (("\n" if needs_leading_newline else "") + "\n".join(e.to_csv_line() for e in batch) + "\n").encode("utf-8")
    with open(p, "ab") as af:
        af.write(payload)
        af.flush()
        os.fsync(af.fileno())

    return AppendResult(
        ledger_path=p,
        appended_ids=tuple(e.asset_id for e in batch),
        previous_row_count=len(existing),
        total_row_count=len(existing) + len(batch),
    )


# --- Share / export provenance & ledger gate (DoD #2: 출처를 모르면 공유가 막힌다) --------------------------------


@dataclass(frozen=True)
class ShareGateFinding:
    """One blocking or informational finding from the V5 asset provenance & ledger share gate."""

    asset_id: str
    code: str
    message: str


@dataclass(frozen=True)
class ShareGateReport:
    """Result of checking whether imported project assets satisfy V5 provenance and ledger rules for sharing."""

    allowed: bool
    checked_count: int
    findings: tuple[ShareGateFinding, ...]

    def to_dict(self) -> dict[str, Any]:
        return {
            "allowed": self.allowed,
            "checked_count": self.checked_count,
            "findings": [
                {"asset_id": f.asset_id, "code": f.code, "message": f.message}
                for f in self.findings
            ],
        }


def evaluate_share_gate(
    assets: Iterable[ProjectAssetRecord | Mapping[str, Any]],
    *,
    ledger_entries: Sequence[LedgerEntry] | None = None,
    ledger_path: str | Path | None = None,
    repo_root: str | Path | None = None,
    require_ledger_for_all: bool = False,
) -> ShareGateReport:
    """Evaluate whether a project's imported assets may be shared (V5 gate).

    Checks each asset for:
    1. Valid `ProjectAssetRecord` provenance (non-empty non-placeholder origin/author, valid
       allowed SPDX license, valid SHA-256 digest, valid V5 badge).
    2. If the asset is repository-tracked (`repo_path` under `assets/` or `apps/**/public/`) or
       `require_ledger_for_all=True`, a matching `kind=asset` row must exist in the ledger with
       matching `경로`, `라이선스(SPDX)`, and `원본 해시`.
    3. If `repo_root` is provided for a repository-tracked asset, the file must exist on disk (no
       symlink escape) and match `원본 해시` whenever `변경 내역` starts with `없음`.

    Unknown/missing provenance or a missing ledger row blocks sharing (`allowed=False`).
    """
    findings: list[ShareGateFinding] = []
    entries_list: list[LedgerEntry] | None = None

    if ledger_entries is not None:
        entries_list = list(ledger_entries)
    elif ledger_path is not None:
        try:
            entries_list = read_ledger_entries(ledger_path)
        except LedgerEntryError as exc:
            findings.append(ShareGateFinding(asset_id="<ledger>", code="LEDGER_INVALID", message=str(exc)))
            entries_list = []

    by_id: dict[str, LedgerEntry] = {}
    by_asset_path: dict[str, LedgerEntry] = {}
    if entries_list is not None:
        for e in entries_list:
            by_id[e.asset_id] = e
            if e.kind is LedgerKind.ASSET:
                by_asset_path[e.path] = e

    resolved_root = Path(repo_root).resolve() if repo_root is not None else None
    checked = 0

    for idx, raw_asset in enumerate(assets):
        checked += 1
        if isinstance(raw_asset, ProjectAssetRecord):
            record = raw_asset
        elif isinstance(raw_asset, Mapping):
            fallback_id = str(raw_asset.get("asset_id") or raw_asset.get("asset_name") or f"asset[{idx}]")
            try:
                record = ProjectAssetRecord.from_dict(raw_asset)
            except LicenseRejectedError as exc:
                findings.append(ShareGateFinding(asset_id=fallback_id, code="LICENSE_REJECTED", message=str(exc)))
                continue
            except LedgerEntryError as exc:
                findings.append(ShareGateFinding(asset_id=fallback_id, code="PROVENANCE_INVALID", message=str(exc)))
                continue
        else:
            findings.append(
                ShareGateFinding(
                    asset_id=f"asset[{idx}]",
                    code="PROVENANCE_MISSING",
                    message=f"에셋 출처 레코드가 없거나 형식이 잘못되었다: {type(raw_asset).__name__}",
                )
            )
            continue

        needs_ledger = require_ledger_for_all or (
            record.repo_path is not None and is_repo_asset_path(record.repo_path)
        )
        if not needs_ledger:
            continue

        if entries_list is None:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_UNAVAILABLE",
                    message="저장소 에셋 공유 검사에는 원장(ledger_path 또는 ledger_entries)이 필요하다",
                )
            )
            continue

        matched = by_id.get(record.asset_id)
        if matched is None and record.repo_path is not None:
            matched = by_asset_path.get(record.repo_path)
        if matched is None:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_ROW_MISSING",
                    message=f"저장소 에셋 {record.asset_id!r} (경로 {record.repo_path!r})의 원장 행이 없다",
                )
            )
            continue

        if matched.kind is not LedgerKind.ASSET:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_KIND_MISMATCH",
                    message=f"원장 행 {matched.asset_id!r} 의 kind가 'asset'이 아니다: {matched.kind.value!r}",
                )
            )
        if record.repo_path is not None and matched.path != record.repo_path:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_PATH_MISMATCH",
                    message=f"경로 불일치: 프로젝트 {record.repo_path!r} != 원장 {matched.path!r}",
                )
            )
        if matched.license_spdx != record.license_spdx:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_LICENSE_MISMATCH",
                    message=f"라이선스 불일치: 프로젝트 {record.license_spdx!r} != 원장 {matched.license_spdx!r}",
                )
            )
        if matched.original_hash not in {record.source_sha256, record.normalized_sha256}:
            findings.append(
                ShareGateFinding(
                    asset_id=record.asset_id,
                    code="LEDGER_HASH_MISMATCH",
                    message=f"해시 불일치: 프로젝트 {record.source_sha256} != 원장 {matched.original_hash}",
                )
            )

        if resolved_root is not None:
            target = resolved_root / matched.path
            if not target.resolve().is_relative_to(resolved_root):
                findings.append(
                    ShareGateFinding(
                        asset_id=record.asset_id,
                        code="PATH_ESCAPES_REPO",
                        message=f"경로 {matched.path!r} 가 저장소 밖을 가리킨다",
                    )
                )
            elif not target.exists() or not target.is_file() or target.is_symlink():
                findings.append(
                    ShareGateFinding(
                        asset_id=record.asset_id,
                        code="ASSET_FILE_MISSING",
                        message=f"원장 경로 {matched.path!r} 에 파일이 없다",
                    )
                )
            elif matched.changes.startswith(DEFAULT_UNCHANGED_CHANGES):
                actual = sha256_file(target)
                if actual != matched.original_hash:
                    findings.append(
                        ShareGateFinding(
                            asset_id=record.asset_id,
                            code="ASSET_HASH_MISMATCH",
                            message=f"{matched.path!r} 파일 해시({actual})가 원장({matched.original_hash})과 다르다",
                        )
                    )

    return ShareGateReport(
        allowed=len(findings) == 0,
        checked_count=checked,
        findings=tuple(findings),
    )


def assert_shareable(
    assets: Iterable[ProjectAssetRecord | Mapping[str, Any]],
    *,
    ledger_entries: Sequence[LedgerEntry] | None = None,
    ledger_path: str | Path | None = None,
    repo_root: str | Path | None = None,
    require_ledger_for_all: bool = False,
) -> ShareGateReport:
    """Evaluate the V5 share gate and raise `ShareBlockedError` if any asset is blocked."""
    report = evaluate_share_gate(
        assets,
        ledger_entries=ledger_entries,
        ledger_path=ledger_path,
        repo_root=repo_root,
        require_ledger_for_all=require_ledger_for_all,
    )
    if not report.allowed:
        raise ShareBlockedError([f"[{f.code}] {f.asset_id}: {f.message}" for f in report.findings])
    return report


__all__ = [
    "AppendResult",
    "DEFAULT_UNCHANGED_CHANGES",
    "DEFAULT_USAGE",
    "LEDGER_COLUMNS",
    "LEDGER_KINDS",
    "LEDGER_SCHEMA_VERSION",
    "LedgerAppendError",
    "LedgerEntry",
    "LedgerEntryError",
    "LedgerKind",
    "LicenseRejectedError",
    "ProjectAssetRecord",
    "ShareBlockedError",
    "ShareGateFinding",
    "ShareGateReport",
    "append_ledger_entries",
    "assert_shareable",
    "build_ledger_entry_for_file",
    "build_ledger_entry_from_import",
    "build_project_asset_record",
    "default_attribution",
    "evaluate_share_gate",
    "init_ledger_file",
    "is_repo_asset_path",
    "make_asset_id",
    "normalize_repo_path",
    "read_ledger_entries",
    "sha256_bytes",
    "sha256_file",
    "validate_iso_date",
    "validate_sha256_digest",
    "validate_source_urls",
    "validate_spdx_license",
]
