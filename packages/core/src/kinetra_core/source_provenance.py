"""Structured source range, access date, and value basis helpers + B-07 catalog audit (B-07a, issue #488).

Core value: **V5 깨끗한 출처** — 수치, 부품, 에셋은 출처와 라이선스가 기록된 것만 쓴다. 사용자가 선언한 값과
가져온 에셋은 배지로 구분한다.

`provenance.Source` keeps its wire-stable `ref`, `locator`, `url`, `license`, `declared_by`, `declared_at`
fields so existing projects, canonical hashes (`canonical.py`), exported JSON Schemas, and callers keep working
unchanged. This module provides the structured provenance layer requested by B-07a (#488):

- `SourceRange`: validated `[min, max]` interval with a closed SI `Unit` and an optional human-readable `note`,
  plus unit-compatibility and value-containment checks against a `Quantity` (rejecting out-of-range values and
  unit mismatches, including exact unit conversion helpers for engineering prefixes like `MPa`/`GPa` -> `Pa`).
- `ValueBasis`: closed vocabulary (`typical`, `minimum`, `measured`, `nominal`, `fracture_typical`, `estimate`,
  `default`, `declared`) with Korean labels for badge popover display (`B-06b`).
- Strict ISO-8601 `accessed_on` (`YYYY-MM-DD`) parsing and validation (`parse_accessed_on`,
  `extract_accessed_on_from_ref`) that rejects malformed dates, impossible calendar dates, and future-format
  timestamps containing time-of-day parts.
- `StructuredSource`: additive structured representation carrying `Source` fields alongside optional `range`,
  `accessed_on`, `basis`, and short summary `ref` (`short_ref`), with lossless conversion to/from `Source`.
- B-07 material catalog structured metadata & audit (`MATERIAL_CATALOG_STRUCTURED_PROVENANCE`,
  `structured_catalog_entry`, `audit_material_catalog`, `audit_quantity_provenance`): extracts and verifies
  structured ranges, access dates, value bases, and concise `short_ref` descriptions for every cited/estimated
  entry in `material_catalog.json` (`load_material_catalog()`) without breaking any existing `Source` caller.

Zero hardcoded gravity or liquid density literals appear in this module.
"""

from __future__ import annotations

import datetime as _dt
import math
import re
from enum import StrEnum
from typing import Annotated, Any

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .conventions import Unit
from .material_catalog import CatalogEntry, MaterialCatalog, load_material_catalog
from .provenance import Badge, Number, Provenance, Quantity, Source, _text

ISO_DATE_PATTERN = r"^\d{4}-\d{2}-\d{2}$"
_ISO_DATE_RE = re.compile(ISO_DATE_PATTERN)

_ACCESSED_IN_REF_RE = re.compile(r"\baccessed\s+(\d{4}-\d{2}-\d{2})\b", re.IGNORECASE)
_BASIS_MINIMUM_RE = re.compile(r"\b(?:basis:\s*)?specified\s+minimum\b", re.IGNORECASE)
_BASIS_TYPICAL_RE = re.compile(r"\bbasis:\s*typical\b", re.IGNORECASE)
_NO_YIELD_FRACTURE_RE = re.compile(r"\bno\s+yield\s+point\b|\bstrength\s+at\s+fracture\b", re.IGNORECASE)

# Engineering prefix multipliers into closed SI `Unit` values (exact decimal factors).
_UNIT_CONVERSION_TO_SI: dict[str, tuple[Unit, float]] = {
    # Pressure / Stress / Modulus -> Pa
    "Pa": (Unit.PA, 1.0),
    "kPa": (Unit.PA, 1e3),
    "MPa": (Unit.PA, 1e6),
    "GPa": (Unit.PA, 1e9),
    # Density -> kg/m^3
    "kg/m^3": (Unit.KG_PER_M3, 1.0),
    "kg/m3": (Unit.KG_PER_M3, 1.0),
    "g/cm^3": (Unit.KG_PER_M3, 1e3),
    "g/cm3": (Unit.KG_PER_M3, 1e3),
    "Mg/m^3": (Unit.KG_PER_M3, 1e3),
    "Mg/m3": (Unit.KG_PER_M3, 1e3),
    # Dimensionless -> 1
    "1": (Unit.ONE, 1.0),
    # Length -> m
    "m": (Unit.M, 1.0),
    "mm": (Unit.M, 1e-3),
    "cm": (Unit.M, 1e-2),
    "km": (Unit.M, 1e3),
    # Mass -> kg
    "kg": (Unit.KG, 1.0),
    "g": (Unit.KG, 1e-3),
    # Force -> N
    "N": (Unit.N, 1.0),
    "kN": (Unit.N, 1e3),
    # Time -> s
    "s": (Unit.S, 1.0),
    "ms": (Unit.S, 1e-3),
}

# Relative tolerance for floating-point representation boundaries when checking `min <= value <= max`.
DEFAULT_CONTAINMENT_REL_TOL = 1e-9
DEFAULT_CONTAINMENT_ABS_TOL = 1e-12

SHORT_REF_MAX_LENGTH = 200
"""Target maximum length for concise structured `short_ref` descriptions (versus legacy 500-char free text)."""

MATERIAL_PROPERTY_NAMES: tuple[str, ...] = ("density", "yield_strength", "elastic_modulus", "friction")
PBR_SCALAR_SLOT_NAMES: tuple[str, ...] = ("metallic", "roughness", "reflectance")


class ValueBasis(StrEnum):
    """Closed vocabulary describing what a cited/reported physical value represents (B-07a DoD)."""

    TYPICAL = "typical"
    MINIMUM = "minimum"
    MEASURED = "measured"
    NOMINAL = "nominal"
    FRACTURE_TYPICAL = "fracture_typical"
    ESTIMATE = "estimate"
    DEFAULT = "default"
    DECLARED = "declared"


VALUE_BASIS_LABEL_KO: dict[ValueBasis, str] = {
    ValueBasis.TYPICAL: "대표값(typical)",
    ValueBasis.MINIMUM: "규격 최소값(specified minimum)",
    ValueBasis.MEASURED: "실측값(measured)",
    ValueBasis.NOMINAL: "공칭값(nominal)",
    ValueBasis.FRACTURE_TYPICAL: "인장 파단 강도 대표값(fracture typical, 항복점 없음)",
    ValueBasis.ESTIMATE: "추정값(estimate)",
    ValueBasis.DEFAULT: "기본 선택값(default)",
    ValueBasis.DECLARED: "사용자 선언값(declared)",
}


def parse_accessed_on(value: str | _dt.date) -> _dt.date:
    """Parse and strictly validate an ISO-8601 calendar date (`YYYY-MM-DD`).

    Rejects:
    - `datetime` instances (access date is a calendar day, not a timestamp with time-of-day)
    - Non-ISO formats (`2026/11/11`, `11-11-2026`, `2026-1-1`, `2026-11-11T00:00:00Z`)
    - Impossible calendar dates (`2026-02-30`, `2026-13-01`, `2025-02-29`)
    - Blank / whitespace-padded text unless stripped? Strict: leading/trailing whitespace is rejected.
    """
    if isinstance(value, _dt.datetime):
        raise ValueError(
            f"accessed_on must be an ISO calendar date YYYY-MM-DD, not a datetime ({value.isoformat()!r})"
        )
    if isinstance(value, _dt.date):
        return value
    if not isinstance(value, str):
        raise ValueError(f"accessed_on must be an ISO date string YYYY-MM-DD, got {type(value).__name__}")
    if not _ISO_DATE_RE.match(value):
        raise ValueError(f"accessed_on must match YYYY-MM-DD, got {value!r}")
    year, month, day = (int(part) for part in value.split("-"))
    try:
        return _dt.date(year, month, day)
    except ValueError as exc:
        raise ValueError(f"accessed_on is not a valid calendar date ({value!r}): {exc}") from None


def format_accessed_on(value: str | _dt.date) -> str:
    """Validate and return canonical `YYYY-MM-DD` text for `accessed_on`."""
    return parse_accessed_on(value).isoformat()


def extract_accessed_on_from_ref(ref: str) -> str | None:
    """Extract and validate an `accessed YYYY-MM-DD` date embedded in a legacy `source.ref` string."""
    match = _ACCESSED_IN_REF_RE.search(ref)
    if match is None:
        return None
    return format_accessed_on(match.group(1))


def infer_value_basis(source: Source, badge: Badge | None = None) -> ValueBasis | None:
    """Infer a `ValueBasis` from legacy `source.ref` wording and optional `badge`."""
    ref = source.ref
    if _NO_YIELD_FRACTURE_RE.search(ref):
        return ValueBasis.FRACTURE_TYPICAL
    if _BASIS_MINIMUM_RE.search(ref):
        return ValueBasis.MINIMUM
    if _BASIS_TYPICAL_RE.search(ref):
        return ValueBasis.TYPICAL
    if badge is Badge.DEFAULT:
        return ValueBasis.DEFAULT
    if badge is Badge.DECLARED:
        return ValueBasis.DECLARED
    if badge is Badge.ESTIMATE:
        return ValueBasis.ESTIMATE
    lower = ref.casefold()
    if "nominal" in lower:
        return ValueBasis.NOMINAL
    if "typical" in lower:
        return ValueBasis.TYPICAL
    return None


def convert_to_si_unit(value: float, unit: Unit | str) -> tuple[float, Unit]:
    """Convert a finite number in a known SI or engineering-prefix unit into a closed `Unit`.

    Raises `ValueError` for unknown units or non-finite values.
    """
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
        raise ValueError(f"value must be a finite number, got {value!r}")
    numeric = float(value)
    if isinstance(unit, Unit):
        return numeric, unit
    if not isinstance(unit, str):
        raise ValueError(f"unit must be a Unit or string, got {type(unit).__name__}")
    entry = _UNIT_CONVERSION_TO_SI.get(unit)
    if entry is not None:
        si_unit, factor = entry
        return numeric * factor, si_unit
    try:
        return numeric, Unit(unit)
    except ValueError:
        raise ValueError(f"unknown unit {unit!r}; must be a closed SI Unit or supported engineering prefix") from None


class SourceRange(BaseModel):
    """Structured uncertainty / literature interval attached to a sourced physical value (B-07a).

    Fields:
    - `min`: finite lower bound in `unit`
    - `max`: finite upper bound in `unit` (`min <= max`)
    - `unit`: closed SI `Unit` matching the owning `Quantity.unit`
    - `note`: optional concise explanation of what the endpoints represent (never a placeholder)
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    min: Number
    max: Number
    unit: Unit
    note: str | None = Field(default=None, max_length=240)

    @field_validator("note")
    @classmethod
    def _validate_note(cls, v: str | None) -> str | None:
        return None if v is None else _text(v, "source.range.note")

    @model_validator(mode="after")
    def _validate_order(self) -> "SourceRange":
        if self.min > self.max:
            raise ValueError(f"source.range requires min <= max, got min={self.min} > max={self.max}")
        return self

    def contains(
        self,
        value: float,
        *,
        rel_tol: float = DEFAULT_CONTAINMENT_REL_TOL,
        abs_tol: float = DEFAULT_CONTAINMENT_ABS_TOL,
    ) -> bool:
        """Return True iff `value` lies within `[min, max]` (with tiny floating-point boundary slack)."""
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(float(value)):
            return False
        v = float(value)
        slack_low = max(abs_tol, rel_tol * max(abs(self.min), abs(v)))
        slack_high = max(abs_tol, rel_tol * max(abs(self.max), abs(v)))
        return (self.min - slack_low) <= v <= (self.max + slack_high)

    def check_quantity(
        self,
        quantity: Quantity,
        *,
        rel_tol: float = DEFAULT_CONTAINMENT_REL_TOL,
        abs_tol: float = DEFAULT_CONTAINMENT_ABS_TOL,
    ) -> None:
        """Verify that `self.unit == quantity.unit` and `self.min <= quantity.value <= self.max`.

        Raises `ValueError` on unit mismatch or out-of-range value.
        """
        if self.unit is not quantity.unit:
            raise ValueError(
                f"source.range unit mismatch: range unit is {self.unit.value!r}, "
                f"but quantity unit is {quantity.unit.value!r}"
            )
        if not self.contains(quantity.value, rel_tol=rel_tol, abs_tol=abs_tol):
            raise ValueError(
                f"source.range [{self.min:g}, {self.max:g}] {self.unit.value} "
                f"does not contain quantity value {quantity.value:g} {quantity.unit.value}"
            )

    @classmethod
    def from_engineering_units(
        cls,
        *,
        min_value: float,
        max_value: float,
        unit: Unit | str,
        note: str | None = None,
    ) -> "SourceRange":
        """Build a `SourceRange` in closed SI `Unit` from engineering-prefix bounds (e.g. MPa/GPa -> Pa)."""
        si_min, si_unit_min = convert_to_si_unit(min_value, unit)
        si_max, si_unit_max = convert_to_si_unit(max_value, unit)
        assert si_unit_min is si_unit_max
        return cls(min=si_min, max=si_max, unit=si_unit_min, note=note)


class StructuredSource(BaseModel):
    """Additive structured view of `Source` carrying range, ISO `accessed_on`, and `basis` (B-07a).

    All existing `Source` fields remain unchanged; `range`, `accessed_on`, and `basis` are optional so legacy
    `Source` objects validate without modification.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    ref: str = Field(min_length=1, max_length=500)
    locator: str | None = Field(default=None, max_length=200)
    url: str | None = Field(default=None, max_length=2000)
    license: str | None = Field(default=None, max_length=200)
    declared_by: str | None = Field(default=None, max_length=200)
    declared_at: Any | None = None
    range: SourceRange | None = None
    accessed_on: str | None = Field(default=None, pattern=ISO_DATE_PATTERN)
    basis: ValueBasis | None = None

    @field_validator("accessed_on")
    @classmethod
    def _validate_accessed_on(cls, v: str | None) -> str | None:
        return None if v is None else format_accessed_on(v)

    @model_validator(mode="after")
    def _validate_base_source(self) -> "StructuredSource":
        # Delegate core Source validation (`ref`, `locator`, `url`, `license`, `declared_by`, `declared_at`).
        base = Source(
            ref=self.ref,
            locator=self.locator,
            url=self.url,
            license=self.license,
            declared_by=self.declared_by,
            declared_at=self.declared_at,
        )
        # Keep normalized/validated base values consistent.
        object.__setattr__(self, "ref", base.ref)
        object.__setattr__(self, "locator", base.locator)
        object.__setattr__(self, "url", base.url)
        object.__setattr__(self, "license", base.license)
        object.__setattr__(self, "declared_by", base.declared_by)
        object.__setattr__(self, "declared_at", base.declared_at)
        return self

    def to_source(self) -> Source:
        """Drop optional B-07a structured fields and return a wire-compatible `provenance.Source`."""
        return Source(
            ref=self.ref,
            locator=self.locator,
            url=self.url,
            license=self.license,
            declared_by=self.declared_by,
            declared_at=self.declared_at,
        )

    @classmethod
    def from_source(
        cls,
        source: Source,
        *,
        short_ref: str | None = None,
        value_range: SourceRange | None = None,
        accessed_on: str | _dt.date | None = None,
        basis: ValueBasis | None = None,
    ) -> "StructuredSource":
        """Construct a `StructuredSource` from an existing `Source` plus optional structured fields."""
        resolved_date = (
            format_accessed_on(accessed_on)
            if accessed_on is not None
            else extract_accessed_on_from_ref(source.ref)
        )
        return cls(
            ref=short_ref if short_ref is not None else source.ref,
            locator=source.locator,
            url=source.url,
            license=source.license,
            declared_by=source.declared_by,
            declared_at=source.declared_at,
            range=value_range,
            accessed_on=resolved_date,
            basis=basis,
        )


class StructuredQuantity(BaseModel):
    """A `Quantity` paired with its validated `StructuredSource` (B-07a).

    Validates:
    - `Provenance` badge/source rules (`cite` needs locator/url, `license` only on `cite`, `declared_*` only on `declared`)
    - If `source.range` is present, `source.range.unit == unit` and `source.range.min <= value <= source.range.max`
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    value: Number
    unit: Unit
    badge: Badge
    source: StructuredSource

    @model_validator(mode="after")
    def _validate_provenance_and_range(self) -> "StructuredQuantity":
        base_qty = Quantity(
            value=self.value,
            unit=self.unit,
            badge=self.badge,
            source=self.source.to_source(),
        )
        if self.source.range is not None:
            self.source.range.check_quantity(base_qty)
        return self

    def to_quantity(self) -> Quantity:
        """Convert to a wire-compatible `provenance.Quantity`."""
        return Quantity(
            value=self.value,
            unit=self.unit,
            badge=self.badge,
            source=self.source.to_source(),
        )

    @classmethod
    def from_quantity(
        cls,
        quantity: Quantity,
        *,
        short_ref: str | None = None,
        value_range: SourceRange | None = None,
        accessed_on: str | _dt.date | None = None,
        basis: ValueBasis | None = None,
    ) -> "StructuredQuantity":
        """Attach validated structured metadata to an existing `Quantity`."""
        resolved_basis = basis if basis is not None else infer_value_basis(quantity.source, quantity.badge)
        structured = StructuredSource.from_source(
            quantity.source,
            short_ref=short_ref,
            value_range=value_range,
            accessed_on=accessed_on,
            basis=resolved_basis,
        )
        return cls(
            value=quantity.value,
            unit=quantity.unit,
            badge=quantity.badge,
            source=structured,
        )


class StructuredProvenance(BaseModel):
    """A non-numeric `Provenance` (such as `PbrColor`) paired with its validated `StructuredSource`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    badge: Badge
    source: StructuredSource

    @model_validator(mode="after")
    def _validate_provenance(self) -> "StructuredProvenance":
        Provenance(badge=self.badge, source=self.source.to_source())
        return self


class CatalogPropertyMetadata(BaseModel):
    """Structured provenance overlay for one field in B-07 `material_catalog.json`.

    Separates concise `short_ref` description, `accessed_on`, `basis`, and optional `range` out of the
    legacy 500-character free-text `source.ref` without breaking any existing `material_catalog.json` or
    `Source` consumer.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    short_ref: str = Field(min_length=1, max_length=SHORT_REF_MAX_LENGTH)
    basis: ValueBasis
    accessed_on: str | None = Field(default=None, pattern=ISO_DATE_PATTERN)
    range: SourceRange | None = None

    @field_validator("short_ref")
    @classmethod
    def _validate_short_ref(cls, v: str) -> str:
        return _text(v, "short_ref")

    @field_validator("accessed_on")
    @classmethod
    def _validate_accessed_on(cls, v: str | None) -> str | None:
        return None if v is None else format_accessed_on(v)


def _pa_range(min_mpa: float, max_mpa: float, note: str) -> SourceRange:
    return SourceRange.from_engineering_units(min_value=min_mpa, max_value=max_mpa, unit="MPa", note=note)


def _gpa_range(min_gpa: float, max_gpa: float, note: str) -> SourceRange:
    return SourceRange.from_engineering_units(min_value=min_gpa, max_value=max_gpa, unit="GPa", note=note)


# Structured B-07 catalog metadata keyed by `(material_id, field_path)`.
# Every figure, range, basis, and access date is transcribed verbatim from `material_catalog.json` and
# `docs/architecture/materials.md` (zero MatWeb figures; zero gravity or liquid density literals).
MATERIAL_CATALOG_STRUCTURED_PROVENANCE: dict[tuple[str, str], CatalogPropertyMetadata] = {
    # --- al6061-t6 -----------------------------------------------------------------------------------------
    ("al6061-t6", "density"): CatalogPropertyMetadata(
        short_ref="Kaiser Aluminum, Rod & Bar Alloy 6061 Technical Data (KA-RBH-6061-8.10); 2.70 Mg/m3 (0.098 lb/in3)",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=None,
    ),
    ("al6061-t6", "yield_strength"): CatalogPropertyMetadata(
        short_ref="Kaiser Aluminum, Rod & Bar Alloy 6061 Technical Data (KA-RBH-6061-8.10), T6/T651; 40 ksi = 276 MPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=None,
    ),
    ("al6061-t6", "elastic_modulus"): CatalogPropertyMetadata(
        short_ref="Kaiser Aluminum, Rod & Bar Alloy 6061 Technical Data (KA-RBH-6061-8.10), T6/T651; 10.0e3 ksi = 68.95 GPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=_gpa_range(
            68.3,
            68.95,
            "Printed metric column 68.3 GPa vs exact SI conversion of US 10.0 x 10^3 ksi (68.95 GPa)",
        ),
    ),
    ("al6061-t6", "friction"): CatalogPropertyMetadata(
        short_ref="Blau, ASM Handbook Vol. 18 (1992), ISBN 0-87170-380-7; Steel 1032 fixed / Al 6061-T6 moving, kinetic 0.38",
        basis=ValueBasis.MEASURED,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.25,
            max=0.47,
            unit=Unit.ONE,
            note="Reverse Al-fixed/steel-moving kinetic 0.25 to Engineering ToolBox Al on mild steel kinetic 0.47",
        ),
    ),
    ("al6061-t6", "pbr.base_color"): CatalogPropertyMetadata(
        short_ref="Filament material guide F0 sRGB color for pure Aluminum used as alloy look estimate",
        basis=ValueBasis.ESTIMATE,
        accessed_on="2026-11-11",
    ),
    ("al6061-t6", "pbr.metallic"): CatalogPropertyMetadata(
        short_ref="Filament material guide: conductor metallic = 1.0",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
    ),
    ("al6061-t6", "pbr.roughness"): CatalogPropertyMetadata(
        short_ref="Kinetra default satin machined-aluminum look (not a measurement)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("al6061-t6", "pbr.reflectance"): CatalogPropertyMetadata(
        short_ref="Filament default reflectance 0.5 (inactive when metallic = 1.0)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    # --- steel-a36 -----------------------------------------------------------------------------------------
    ("steel-a36", "density"): CatalogPropertyMetadata(
        short_ref="FHWA NHI-15047 Table 3.2.1.2-1 (AASHTO LRFD Table 3.5.1-1); structural steel 0.490 kcf = 7849 kg/m^3",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=7849.0,
            max=7850.0,
            unit=Unit.KG_PER_M3,
            note="Exact 490 lb/ft3 conversion (7849 kg/m^3) vs common SI rounded value (7850 kg/m^3)",
        ),
    ),
    ("steel-a36", "yield_strength"): CatalogPropertyMetadata(
        short_ref="SSAB ASTM A36 data sheet (2019-05-20); specified minimum yield 36 ksi = 248.2 MPa",
        basis=ValueBasis.MINIMUM,
        accessed_on="2026-11-11",
        range=_pa_range(
            248.2,
            250.0,
            "ASTM A36 specified minimum 36 ksi (248.2 MPa) to ASTM A36M metric minimum (250 MPa)",
        ),
    ),
    ("steel-a36", "elastic_modulus"): CatalogPropertyMetadata(
        short_ref="FHWA-HIF-16-002 Steel Bridge Design Handbook Sec. 4.1; structural steel E = 29,000 ksi = 199.95 GPa",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=_gpa_range(
            199.95,
            200.0,
            "Exact 29,000 ksi conversion (199.95 GPa) to round-number SI design usage (200 GPa)",
        ),
    ),
    ("steel-a36", "friction"): CatalogPropertyMetadata(
        short_ref="Blau, ASM Handbook Vol. 18 (1992), ISBN 0-87170-380-7; Steel 1032/1032 kinetic 0.23 as proxy for A36",
        basis=ValueBasis.ESTIMATE,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.23,
            max=0.62,
            unit=Unit.ONE,
            note="Steel 1032/1032 Magnaplate kinetic 0.23 (proxy) to mild steel pin-on-ring 0.62 (Archard)",
        ),
    ),
    ("steel-a36", "pbr.base_color"): CatalogPropertyMetadata(
        short_ref="Filament material guide F0 sRGB color for pure Iron used as carbon steel look estimate",
        basis=ValueBasis.ESTIMATE,
        accessed_on="2026-11-11",
    ),
    ("steel-a36", "pbr.metallic"): CatalogPropertyMetadata(
        short_ref="Filament material guide: conductor metallic = 1.0",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
    ),
    ("steel-a36", "pbr.roughness"): CatalogPropertyMetadata(
        short_ref="Kinetra default semi-matte mill-finish steel look (not a measurement)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("steel-a36", "pbr.reflectance"): CatalogPropertyMetadata(
        short_ref="Filament default reflectance 0.5 (inactive when metallic = 1.0)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    # --- cfrp-8552-as4-pw ----------------------------------------------------------------------------------
    ("cfrp-8552-as4-pw", "density"): CatalogPropertyMetadata(
        short_ref="Hexcel HexPly 8552 EU Data Sheet (2023), p.3, AGP193-PW plain weave; 1.57 g/cm3 = 1570 kg/m^3",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=1560.0,
            max=1580.0,
            unit=Unit.KG_PER_M3,
            note="Other HexPly 8552 rows: IM7 woven 1.56 g/cm3 to unidirectional AS4 1.58 g/cm3",
        ),
    ),
    ("cfrp-8552-as4-pw", "yield_strength"): CatalogPropertyMetadata(
        short_ref="Hexcel HexPly 8552 EU Data Sheet (2023), p.3, AGP193-PW; 0 deg tensile fracture strength 828 MPa (no yield)",
        basis=ValueBasis.FRACTURE_TYPICAL,
        accessed_on="2026-11-11",
        range=_pa_range(
            793.0,
            828.0,
            "AGP193-PW in-plane tensile strength at fracture: 90 deg 793 MPa to 0 deg 828 MPa (25 C Dry)",
        ),
    ),
    ("cfrp-8552-as4-pw", "elastic_modulus"): CatalogPropertyMetadata(
        short_ref="Hexcel HexPly 8552 EU Data Sheet (2023), p.3, AGP193-PW; 0 deg tensile modulus 68 GPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=_gpa_range(
            66.0,
            68.0,
            "AGP193-PW in-plane tensile modulus: 90 deg 66 GPa to 0 deg 68 GPa (orthotropic used as isotropic scalar)",
        ),
    ),
    ("cfrp-8552-as4-pw", "friction"): CatalogPropertyMetadata(
        short_ref="Trzepiecinski et al., Int J Adv Manuf Technol 143 (2026) 2101-2113, DOI 10.1007/s00170-026-17653-1; midpoint 0.44",
        basis=ValueBasis.ESTIMATE,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.286,
            max=0.595,
            unit=Unit.ONE,
            note="Dry strip-drawing COF range of UD CFRP on CX, 20MnCr5, 15MnCr4 steels (4.1-12.2 MPa, abstract)",
        ),
    ),
    ("cfrp-8552-as4-pw", "pbr.base_color"): CatalogPropertyMetadata(
        short_ref="Kinetra default near-black carbon-weave flat color (no CC0 carbon texture in LEDGER)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("cfrp-8552-as4-pw", "pbr.metallic"): CatalogPropertyMetadata(
        short_ref="Kinetra default dielectric metallic = 0.0 for epoxy-matrix carbon laminate",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("cfrp-8552-as4-pw", "pbr.roughness"): CatalogPropertyMetadata(
        short_ref="Kinetra default clear-coated composite roughness 0.3 (not a measurement)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("cfrp-8552-as4-pw", "pbr.reflectance"): CatalogPropertyMetadata(
        short_ref="Filament material guide commonMatReflectance: plastics/glass 4-5% (linear 0.5-0.56), default 0.5",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.5,
            max=0.56,
            unit=Unit.ONE,
            note="Filament commonMatReflectance linear range for plastics/glass (4% to 5% F0)",
        ),
    ),
    # --- ti-6al-4v -----------------------------------------------------------------------------------------
    ("ti-6al-4v", "density"): CatalogPropertyMetadata(
        short_ref="TIMET TIMETAL 6-4 Data Sheet (TMC-0150, 2000), Table 2; 0.160 lb/in3 = 4.42 g/cm3 = 4420 kg/m^3",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=4420.0,
            max=4429.0,
            unit=Unit.KG_PER_M3,
            note="TIMET printed 4.42 g/cm3 (4420 kg/m^3) vs exact 0.160 lb/in3 conversion (4429 kg/m^3, Rolled Alloys)",
        ),
    ),
    ("ti-6al-4v", "yield_strength"): CatalogPropertyMetadata(
        short_ref="TIMET TIMETAL 6-4 Data Sheet (TMC-0150, 2000), Table 3; annealed ASTM B265/B348 min 0.2% YS 120 ksi = 828 MPa",
        basis=ValueBasis.MINIMUM,
        accessed_on="2026-11-11",
        range=_pa_range(
            828.0,
            1068.0,
            "Annealed specified minimum 828 MPa (120 ksi) up to STA minimum upper bound 1068 MPa (155 ksi, <=3 in)",
        ),
    ),
    ("ti-6al-4v", "elastic_modulus"): CatalogPropertyMetadata(
        short_ref="Rolled Alloys 6Al-4V Titanium Data Sheet (Bulletin 1052USe 09/16); STA 70 F 16.7e6 psi = 115.1 GPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=_gpa_range(
            107.0,
            122.0,
            "TIMET Table 2 Young's modulus 15.5 to 17.7 Msi (107 to 122 GPa), dependent on texture and heat treatment",
        ),
    ),
    ("ti-6al-4v", "friction"): CatalogPropertyMetadata(
        short_ref="Blau, ASM Handbook Vol. 18 (1992), ISBN 0-87170-380-7; Steel 1032 fixed / Ti-6Al-4V moving, kinetic 0.32",
        basis=ValueBasis.MEASURED,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.31,
            max=0.37,
            unit=Unit.ONE,
            note="Ti-6Al-4V kinetic COF on stainless: 0.31 (17-4 PH) to 0.37 (440C), Table 1 (Budinski 1991)",
        ),
    ),
    ("ti-6al-4v", "pbr.base_color"): CatalogPropertyMetadata(
        short_ref="Filament material guide F0 sRGB color for pure Titanium used as alloy look estimate",
        basis=ValueBasis.ESTIMATE,
        accessed_on="2026-11-11",
    ),
    ("ti-6al-4v", "pbr.metallic"): CatalogPropertyMetadata(
        short_ref="Filament material guide: conductor metallic = 1.0",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
    ),
    ("ti-6al-4v", "pbr.roughness"): CatalogPropertyMetadata(
        short_ref="Kinetra default brushed titanium look roughness 0.45 (not a measurement)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("ti-6al-4v", "pbr.reflectance"): CatalogPropertyMetadata(
        short_ref="Filament default reflectance 0.5 (inactive when metallic = 1.0)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    # --- pom-delrin-150 ------------------------------------------------------------------------------------
    ("pom-delrin-150", "density"): CatalogPropertyMetadata(
        short_ref="DuPont Delrin 150 NC010 Product Information (2006, Boedeker copy); ISO 1183 density 1420 kg/m3",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=None,
    ),
    ("pom-delrin-150", "yield_strength"): CatalogPropertyMetadata(
        short_ref="DuPont Delrin 150 NC010 Product Information (2006, Boedeker copy); ISO 527 typical yield stress 72 MPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=_pa_range(
            69.0,
            76.5,
            "HPC Europe 69 N/mm2, DuPont 2006 72 MPa / 2018 73 MPa, distributor ASTM D638 76.5 MPa (not for design)",
        ),
    ),
    ("pom-delrin-150", "elastic_modulus"): CatalogPropertyMetadata(
        short_ref="DuPont Delrin 150 NC010 Product Information (2006, Boedeker copy); ISO 527 tensile modulus 3100 MPa",
        basis=ValueBasis.TYPICAL,
        accessed_on="2026-11-11",
        range=None,
    ),
    ("pom-delrin-150", "friction"): CatalogPropertyMetadata(
        short_ref="Blau, ASM Handbook Vol. 18 (1992), ISBN 0-87170-380-7, Table 3; mild steel / acetal kinetic 0.21",
        basis=ValueBasis.MEASURED,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.20,
            max=0.45,
            unit=Unit.ONE,
            note="Distributor Delrin 150 dynamic COF 0.20 on steel (ASTM D3702) to POM on 52100 steel 0.45 (Table 3)",
        ),
    ),
    ("pom-delrin-150", "pbr.base_color"): CatalogPropertyMetadata(
        short_ref="Kinetra default off-white natural acetal flat color (no CC0 plastic texture in LEDGER)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("pom-delrin-150", "pbr.metallic"): CatalogPropertyMetadata(
        short_ref="Kinetra default dielectric metallic = 0.0 for acetal plastic",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("pom-delrin-150", "pbr.roughness"): CatalogPropertyMetadata(
        short_ref="Kinetra default satin molded/machined plastic roughness 0.5 (not a measurement)",
        basis=ValueBasis.DEFAULT,
        accessed_on=None,
    ),
    ("pom-delrin-150", "pbr.reflectance"): CatalogPropertyMetadata(
        short_ref="Filament material guide commonMatReflectance: plastics/glass 4-5% (linear 0.5-0.56), default 0.5",
        basis=ValueBasis.NOMINAL,
        accessed_on="2026-11-11",
        range=SourceRange(
            min=0.5,
            max=0.56,
            unit=Unit.ONE,
            note="Filament commonMatReflectance linear range for plastics/glass (4% to 5% F0)",
        ),
    ),
}


class StructuredMaterialEntry(BaseModel):
    """Structured provenance view of a single B-07 `CatalogEntry` (all 4 physical properties + 4 PBR slots)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    id: str
    name: str
    density: StructuredQuantity
    yield_strength: StructuredQuantity
    elastic_modulus: StructuredQuantity
    friction: StructuredQuantity
    pbr_base_color: StructuredProvenance
    pbr_metallic: StructuredQuantity
    pbr_roughness: StructuredQuantity
    pbr_reflectance: StructuredQuantity


class ProvenanceAuditFinding(BaseModel):
    """One validation finding from `audit_quantity_provenance` or `audit_material_catalog`."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    path: str = Field(min_length=1)
    code: str = Field(min_length=1)
    message: str = Field(min_length=1)


class CatalogProvenanceAudit(BaseModel):
    """Result of auditing a `MaterialCatalog` against structured provenance rules (B-07a)."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    checked_entries: int = Field(ge=0)
    checked_fields: int = Field(ge=0)
    cited_fields_with_accessed_on: int = Field(ge=0)
    fields_with_range: int = Field(ge=0)
    findings: tuple[ProvenanceAuditFinding, ...] = ()

    @property
    def ok(self) -> bool:
        return len(self.findings) == 0


def structured_catalog_entry(
    entry: CatalogEntry,
    *,
    metadata: dict[tuple[str, str], CatalogPropertyMetadata] | None = None,
) -> StructuredMaterialEntry:
    """Build a validated `StructuredMaterialEntry` for `entry` using B-07a structured metadata.

    Every quantity with a structured range is validated for unit match and value containment.
    """
    table = MATERIAL_CATALOG_STRUCTURED_PROVENANCE if metadata is None else metadata
    mid = entry.material.id

    def _build_qty(field_key: str, q: Quantity) -> StructuredQuantity:
        meta = table.get((mid, field_key))
        if meta is None:
            return StructuredQuantity.from_quantity(q)
        return StructuredQuantity.from_quantity(
            q,
            short_ref=meta.short_ref,
            value_range=meta.range,
            accessed_on=meta.accessed_on,
            basis=meta.basis,
        )

    base_meta = table.get((mid, "pbr.base_color"))
    base_color_source = (
        StructuredSource.from_source(
            entry.pbr.base_color.source,
            short_ref=base_meta.short_ref,
            value_range=base_meta.range,
            accessed_on=base_meta.accessed_on,
            basis=base_meta.basis,
        )
        if base_meta is not None
        else StructuredSource.from_source(
            entry.pbr.base_color.source,
            basis=infer_value_basis(entry.pbr.base_color.source, entry.pbr.base_color.badge),
        )
    )

    return StructuredMaterialEntry(
        id=mid,
        name=entry.material.name,
        density=_build_qty("density", entry.material.density),
        yield_strength=_build_qty("yield_strength", entry.material.yield_strength),
        elastic_modulus=_build_qty("elastic_modulus", entry.material.elastic_modulus),
        friction=_build_qty("friction", entry.material.friction),
        pbr_base_color=StructuredProvenance(badge=entry.pbr.base_color.badge, source=base_color_source),
        pbr_metallic=_build_qty("pbr.metallic", entry.pbr.metallic),
        pbr_roughness=_build_qty("pbr.roughness", entry.pbr.roughness),
        pbr_reflectance=_build_qty("pbr.reflectance", entry.pbr.reflectance),
    )


def load_structured_material_catalog(
    catalog: MaterialCatalog | None = None,
    *,
    metadata: dict[tuple[str, str], CatalogPropertyMetadata] | None = None,
) -> tuple[StructuredMaterialEntry, ...]:
    """Return validated `StructuredMaterialEntry` records for every entry in the packaged material catalog."""
    cat = load_material_catalog() if catalog is None else catalog
    return tuple(structured_catalog_entry(entry, metadata=metadata) for entry in cat.entries)


def audit_quantity_provenance(
    path: str,
    quantity: Quantity,
    *,
    meta: CatalogPropertyMetadata | None = None,
    require_accessed_on_for_cite: bool = True,
    require_basis: bool = True,
    max_short_ref_len: int = SHORT_REF_MAX_LENGTH,
) -> list[ProvenanceAuditFinding]:
    """Audit one `Quantity` + optional `CatalogPropertyMetadata` for B-07a structured provenance rules."""
    findings: list[ProvenanceAuditFinding] = []
    raw_ref_date = extract_accessed_on_from_ref(quantity.source.ref)

    resolved_date = meta.accessed_on if meta is not None else raw_ref_date
    resolved_basis = meta.basis if meta is not None else infer_value_basis(quantity.source, quantity.badge)
    resolved_range = meta.range if meta is not None else None
    resolved_ref = meta.short_ref if meta is not None else quantity.source.ref

    if resolved_date is not None:
        try:
            parse_accessed_on(resolved_date)
        except ValueError as exc:
            findings.append(ProvenanceAuditFinding(path=path, code="invalid_accessed_on", message=str(exc)))
    elif require_accessed_on_for_cite and quantity.badge is Badge.CITE:
        findings.append(
            ProvenanceAuditFinding(
                path=path,
                code="missing_accessed_on",
                message=f"{path}: cited (인용) value is missing ISO accessed_on date",
            )
        )

    if raw_ref_date is not None and resolved_date is not None and raw_ref_date != resolved_date:
        findings.append(
            ProvenanceAuditFinding(
                path=path,
                code="accessed_on_mismatch",
                message=f"{path}: structured accessed_on ({resolved_date}) disagrees with source.ref ({raw_ref_date})",
            )
        )

    if require_basis and resolved_basis is None:
        findings.append(
            ProvenanceAuditFinding(
                path=path,
                code="missing_basis",
                message=f"{path}: value basis (typical/minimum/measured/nominal/...) is missing",
            )
        )

    if len(resolved_ref) > max_short_ref_len:
        findings.append(
            ProvenanceAuditFinding(
                path=path,
                code="ref_too_long",
                message=f"{path}: short_ref length {len(resolved_ref)} exceeds {max_short_ref_len}",
            )
        )

    if resolved_range is not None:
        try:
            resolved_range.check_quantity(quantity)
        except ValueError as exc:
            code = "range_unit_mismatch" if resolved_range.unit is not quantity.unit else "value_outside_range"
            findings.append(ProvenanceAuditFinding(path=path, code=code, message=f"{path}: {exc}"))

    # Cross-check yield_strength basis wording against structured basis when present in source.ref.
    inferred_from_ref = infer_value_basis(quantity.source)
    if (
        path.endswith(".yield_strength")
        and resolved_basis is not None
        and inferred_from_ref in (ValueBasis.TYPICAL, ValueBasis.MINIMUM, ValueBasis.FRACTURE_TYPICAL)
        and resolved_basis is not inferred_from_ref
    ):
        findings.append(
            ProvenanceAuditFinding(
                path=path,
                code="basis_mismatch",
                message=(
                    f"{path}: structured basis {resolved_basis.value!r} disagrees with "
                    f"source.ref basis {inferred_from_ref.value!r}"
                ),
            )
        )

    return findings


def audit_material_catalog(
    catalog: MaterialCatalog | None = None,
    *,
    metadata: dict[tuple[str, str], CatalogPropertyMetadata] | None = None,
    require_metadata_coverage: bool = True,
) -> CatalogProvenanceAudit:
    """Audit every material property and PBR slot in `catalog` against B-07a provenance rules.

    Checks:
    1. Every cited (`Badge.CITE`) property and PBR slot has a valid ISO `accessed_on` (`YYYY-MM-DD`).
    2. Every property/slot with a `SourceRange` matches its `Quantity.unit` and contains `Quantity.value`.
    3. Every property/slot carries a valid closed `ValueBasis` consistent with `source.ref` (e.g., `typical`,
       `minimum`, `fracture_typical`, `measured`, `nominal`, `estimate`, `default`).
    4. Every entry has concise structured `short_ref` metadata (<= `SHORT_REF_MAX_LENGTH` chars) when
       `require_metadata_coverage=True`.
    """
    cat = load_material_catalog() if catalog is None else catalog
    table = MATERIAL_CATALOG_STRUCTURED_PROVENANCE if metadata is None else metadata

    findings: list[ProvenanceAuditFinding] = []
    checked_fields = 0
    cited_with_date = 0
    with_range = 0

    for entry in cat.entries:
        mid = entry.material.id

        for prop_name in MATERIAL_PROPERTY_NAMES:
            checked_fields += 1
            path = f"{mid}.material.{prop_name}"
            qty: Quantity = getattr(entry.material, prop_name)
            meta = table.get((mid, prop_name))
            if require_metadata_coverage and meta is None:
                findings.append(
                    ProvenanceAuditFinding(
                        path=path,
                        code="missing_structured_metadata",
                        message=f"{path}: no B-07a structured metadata entry registered",
                    )
                )
            field_findings = audit_quantity_provenance(path, qty, meta=meta)
            findings.extend(field_findings)
            resolved_date = meta.accessed_on if meta is not None else extract_accessed_on_from_ref(qty.source.ref)
            if qty.badge is Badge.CITE and resolved_date is not None:
                cited_with_date += 1
            if meta is not None and meta.range is not None:
                with_range += 1

        # PBR base_color (non-numeric Provenance)
        checked_fields += 1
        bc_path = f"{mid}.pbr.base_color"
        bc = entry.pbr.base_color
        bc_meta = table.get((mid, "pbr.base_color"))
        if require_metadata_coverage and bc_meta is None:
            findings.append(
                ProvenanceAuditFinding(
                    path=bc_path,
                    code="missing_structured_metadata",
                    message=f"{bc_path}: no B-07a structured metadata entry registered",
                )
            )
        else:
            bc_date = bc_meta.accessed_on if bc_meta is not None else extract_accessed_on_from_ref(bc.source.ref)
            if bc.badge is Badge.CITE:
                if bc_date is None:
                    findings.append(
                        ProvenanceAuditFinding(
                            path=bc_path,
                            code="missing_accessed_on",
                            message=f"{bc_path}: cited (인용) value is missing ISO accessed_on date",
                        )
                    )
                else:
                    cited_with_date += 1
            if bc_meta is not None and bc_meta.range is not None:
                findings.append(
                    ProvenanceAuditFinding(
                        path=bc_path,
                        code="unexpected_range_on_color",
                        message=f"{bc_path}: non-numeric sRGB color must not carry a numeric SourceRange",
                    )
                )

        # PBR scalar slots
        for slot_name in PBR_SCALAR_SLOT_NAMES:
            checked_fields += 1
            key = f"pbr.{slot_name}"
            path = f"{mid}.{key}"
            qty = getattr(entry.pbr, slot_name)
            meta = table.get((mid, key))
            if require_metadata_coverage and meta is None:
                findings.append(
                    ProvenanceAuditFinding(
                        path=path,
                        code="missing_structured_metadata",
                        message=f"{path}: no B-07a structured metadata entry registered",
                    )
                )
            field_findings = audit_quantity_provenance(path, qty, meta=meta)
            findings.extend(field_findings)
            resolved_date = meta.accessed_on if meta is not None else extract_accessed_on_from_ref(qty.source.ref)
            if qty.badge is Badge.CITE and resolved_date is not None:
                cited_with_date += 1
            if meta is not None and meta.range is not None:
                with_range += 1

    return CatalogProvenanceAudit(
        checked_entries=len(cat.entries),
        checked_fields=checked_fields,
        cited_fields_with_accessed_on=cited_with_date,
        fields_with_range=with_range,
        findings=tuple(findings),
    )


def format_popover_items(quantity: StructuredQuantity) -> dict[str, str]:
    """Build structured key-value display items for a value-badge popover (B-06b consumer helper)."""
    src = quantity.source
    items: dict[str, str] = {
        "ref": src.ref,
        "badge": quantity.badge.value,
        "value": f"{quantity.value:g} {quantity.unit.value}",
    }
    if src.basis is not None:
        items["basis"] = VALUE_BASIS_LABEL_KO[src.basis]
    if src.range is not None:
        rng = f"{src.range.min:g} ~ {src.range.max:g} {src.range.unit.value}"
        if src.range.note:
            rng = f"{rng} ({src.range.note})"
        items["range"] = rng
    if src.accessed_on is not None:
        items["accessed_on"] = src.accessed_on
    if src.locator is not None:
        items["locator"] = src.locator
    if src.url is not None:
        items["url"] = src.url
    if src.license is not None:
        items["license"] = src.license
    if src.declared_by is not None:
        items["declared_by"] = src.declared_by
    if src.declared_at is not None:
        items["declared_at"] = src.declared_at.isoformat()
    return items


__all__ = [
    "CatalogPropertyMetadata",
    "CatalogProvenanceAudit",
    "DEFAULT_CONTAINMENT_ABS_TOL",
    "DEFAULT_CONTAINMENT_REL_TOL",
    "ISO_DATE_PATTERN",
    "MATERIAL_CATALOG_STRUCTURED_PROVENANCE",
    "MATERIAL_PROPERTY_NAMES",
    "PBR_SCALAR_SLOT_NAMES",
    "ProvenanceAuditFinding",
    "SHORT_REF_MAX_LENGTH",
    "SourceRange",
    "StructuredMaterialEntry",
    "StructuredProvenance",
    "StructuredQuantity",
    "StructuredSource",
    "VALUE_BASIS_LABEL_KO",
    "ValueBasis",
    "audit_material_catalog",
    "audit_quantity_provenance",
    "convert_to_si_unit",
    "extract_accessed_on_from_ref",
    "format_accessed_on",
    "format_popover_items",
    "infer_value_basis",
    "load_structured_material_catalog",
    "parse_accessed_on",
    "structured_catalog_entry",
]
