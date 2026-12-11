"""Validated thrust-curve import with mandatory V5 provenance & propellant-formulation guards (SP-07, #809).

Extends `kinetra_engine.space.vehicle` (`ThrustCurveTable`, `load_thrust_curve_json`, `parse_rasp_eng`)
without duplicating RASP `.eng` parsing or physics:
- Adds CSV time-thrust table import (`parse_thrust_curve_csv`, `load_thrust_curve_csv`) with declared units
  (`s` / `ms`, `N` / `lbf` / `kN` converted strictly to SI `s` and `N`).
- Enforces mandatory V5 provenance (`source` + SPDX-validated `license` via `kinetra_core.spdx.check_spdx`)
  across CSV, JSON, and RASP `.eng` user thrust-curve imports (`import_thrust_curve_*`), tagging user-supplied
  curves with `Badge.DECLARED` (`declared`) by default while preserving `license` in a dedicated
  `ThrustCurveProvenance` record.
- Rejects missing/placeholder provenance, banned or invalid licenses (`NC`, `NOASSERTION`, `NONE`, `UNKNOWN`),
  CB-03 weapon/missile/launcher/guidance/warhead names (`check_non_weapon_text` + `reject_weapon_name`), and
  propellant-formulation / chemical-composition / manufacturing fields on BOTH input and output.
- Zero hardcoded planetary gravity or liquid density literals. Zero code shared with `kinetra_engine.pvp`.
"""

from __future__ import annotations

import csv
import io
import json
import math
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any, Literal

from kinetra_core import Badge, Source, Unit
from kinetra_core.spdx import SpdxError, check_spdx

from .dynamics import WeaponNameRejectedError, reject_weapon_name
from .vehicle import (
    SpaceSafetyLineError,
    ThrustCurveTable,
    ThrustCurveValidationError,
    check_non_weapon_text,
    load_thrust_curve_json,
    parse_rasp_eng,
)

# ---------------------------------------------------------------------------
# Constants, closed unit vocabularies, and safety-line propellant guards
# ---------------------------------------------------------------------------

SCHEMA_VERSION: Literal[1] = 1
USER_THRUST_CURVE_BADGE: Badge = Badge.DECLARED

# Exact international SI conversion definitions (NIST SP 811 / BIPM).
# Note: pound-force conversion uses exact international avoirdupois pound (0.45359237 kg)
# multiplied by CODATA standard gravity from `data/bodies/earth.json` when needed (no gravity literal here).
_MS_TO_S: float = 1e-3
_KN_TO_N: float = 1e3
_AVOIRDUPOIS_LB_KG: float = 0.45359237

PLACEHOLDER_PROVENANCE_TOKENS: frozenset[str] = frozenset(
    {
        "",
        "n/a",
        "na",
        "none",
        "null",
        "nil",
        "unknown",
        "tbd",
        "tba",
        "todo",
        "missing",
        "no source",
        "no license",
        "없음",
        "미정",
        "모름",
        "출처 없음",
        "라이선스 없음",
        "[확인 필요]",
    }
)

# Propellant chemistry, formulation, binder/oxidizer ratios, grain geometry & manufacturing terms.
# Strictly rejected in BOTH inputs (keys, headers, comment metadata, text values) and outputs.
PROPELLANT_FORMULATION_FIELD_TOKENS: frozenset[str] = frozenset(
    {
        "propellant_formula",
        "propellant_formulation",
        "propellant_composition",
        "propellant_mix",
        "propellant_blend",
        "propellant_recipe",
        "propellant_chemistry",
        "propellant_type",
        "propellant_grain",
        "propellant_ingredients",
        "propellant_manufacturing",
        "chemical_composition",
        "chemical_formula",
        "formulation",
        "composition",
        "recipe",
        "ingredients",
        "oxidizer",
        "oxidizer_ratio",
        "oxidizer_pct",
        "fuel_binder",
        "binder",
        "binder_pct",
        "plasticizer",
        "curative",
        "catalyst",
        "burn_rate_catalyst",
        "burn_rate_coeff",
        "burn_rate_exponent",
        "burn_rate",
        "grain_geometry",
        "grain_config",
        "grain_formula",
        "casting_method",
        "mixing_procedure",
        "manufacture",
        "manufacturing",
        "synthesis",
        "ammonium_perchlorate",
        "potassium_nitrate",
        "potassium_perchlorate",
        "black_powder",
        "apcp",
        "htpb",
        "pban",
        "kno3",
        "kclo4",
        "kclo3",
        "sugar_propellant",
        "rcandy",
        "nitrocellulose",
        "nitroglycerin",
        "chamber_pressure_formula",
        "nozzle_machining",
    }
)

_PROPELLANT_FORMULATION_TEXT_RE = re.compile(
    r"(?:^|[^a-z0-9])("
    r"apcp|htpb|pban|kno3|kclo[34]|rcandy|r[\s_-]*candy|"
    r"ammonium[\s_-]*perchlorate|potassium[\s_-]*nitrate|potassium[\s_-]*perchlorate|"
    r"black[\s_-]*powder|sugar[\s_-]*propellant|sugar[\s_-]*rocket[\s_-]*recipe|"
    r"propellant[\s_-]*(?:formula|formulation|recipe|mix|blend|composition|chemistry|grain|manufactur\w*)|"
    r"oxidizer[\s_-]*(?:ratio|percent|pct|mass|wt)|"
    r"fuel[\s_-]*binder|burn[\s_-]*rate[\s_-]*(?:catalyst|coeff|exponent)|"
    r"mixing[\s_-]*procedure|casting[\s_-]*procedure|grain[\s_-]*casting|"
    r"nitrocellulose|nitroglycerin|double[\s_-]*base[\s_-]*propellant|"
    r"composite[\s_-]*propellant[\s_-]*mix"
    r")(?:$|[^a-z0-9])"
    r"|추진제\s*(?:배합|조성|제조|레시피|화학|합성|혼합|주조|성분)"
    r"|산화제\s*(?:비율|함량|배합)|바인더\s*(?:비율|함량)|연소\s*촉매"
    r"|질산칼륨|과염소산암모늄|과염소산칼륨|흑색\s*화약|화약\s*(?:배합|제조)|로켓\s*캔디",
    re.IGNORECASE,
)

# Output keys allowed in serialized thrust-curve import summaries (strict allowlist + propellant scan).
ALLOWED_OUTPUT_KEYS: frozenset[str] = frozenset(
    {
        "schema_version",
        "format",
        "id",
        "name",
        "impulse_class",
        "badge",
        "provenance",
        "source",
        "license",
        "url",
        "locator",
        "declared_by",
        "declared_at",
        "declared_time_unit",
        "declared_thrust_unit",
        "point_count",
        "start_time_s",
        "burn_time_s",
        "peak_thrust_n",
        "average_thrust_n",
        "total_impulse_n_s",
        "propellant_mass_kg",
        "dry_mass_kg",
        "diameter_m",
        "length_m",
        "times_s",
        "thrusts_n",
        "units",
        "notes",
    }
)


class PropellantFormulationRejectedError(SpaceSafetyLineError):
    """Raised when propellant formulation, chemical composition, or manufacturing info appears on input or output."""


class ThrustCurveFormat(StrEnum):
    """Supported thrust-curve import formats."""

    CSV = "csv"
    JSON = "json"
    RASP_ENG = "rasp_eng"


class TimeUnit(StrEnum):
    """Closed declared time-unit vocabulary for CSV thrust-curve import."""

    S = "s"
    MS = "ms"


class ThrustUnit(StrEnum):
    """Closed declared force-unit vocabulary for CSV thrust-curve import."""

    N = "N"
    KN = "kN"
    LBF = "lbf"


# ---------------------------------------------------------------------------
# Safety & provenance validators
# ---------------------------------------------------------------------------


def _normalize_identifier(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "_", name.strip().casefold()).strip("_")


def check_no_propellant_formulation_key(key: str, *, location: str = "thrust_curve") -> None:
    """Reject any field name / column header referring to propellant chemistry, formulation, or manufacturing."""
    if not key or not key.strip():
        return
    if _PROPELLANT_FORMULATION_TEXT_RE.search(key):
        raise PropellantFormulationRejectedError(
            f"{location}: 추진제 배합·화학 조성·제조 관련 필드({key!r})는 입력·출력 모두 거부합니다(안전선)"
        )
    norm = _normalize_identifier(key)
    if not norm:
        return
    words = set(norm.split("_"))
    padded = f"_{norm}_"
    for token in PROPELLANT_FORMULATION_FIELD_TOKENS:
        if (
            norm == token
            or ("_" not in token and token in words)
            or ("_" in token and f"_{token}_" in padded)
        ):
            raise PropellantFormulationRejectedError(
                f"{location}: 추진제 배합·화학 조성·제조 관련 필드({key!r})는 입력·출력 모두 거부합니다(안전선)"
            )


def check_no_propellant_formulation_text(*texts: str, location: str = "thrust_curve") -> None:
    """Reject weapon names and propellant-formulation / chemical-manufacturing text (fail-closed, zero bypass)."""
    for raw in texts:
        if not raw:
            continue
        try:
            reject_weapon_name(raw, field=location)
        except WeaponNameRejectedError as exc:
            raise SpaceSafetyLineError(str(exc)) from exc
        check_non_weapon_text(raw, location=location)
        if _PROPELLANT_FORMULATION_TEXT_RE.search(raw):
            raise PropellantFormulationRejectedError(
                f"{location}: 추진제 배합·화학 조성·제조 정보는 입력·출력 모두 거부합니다(안전선): {raw!r}"
            )


def _scan_mapping_for_propellant_and_weapons(
    obj: Any,
    *,
    location: str,
    check_output_allowlist: bool = False,
) -> None:
    """Recursively scan keys and string values of a payload for propellant formulation or weapon terms."""
    if isinstance(obj, Mapping):
        for k, v in obj.items():
            key_str = str(k)
            check_no_propellant_formulation_key(key_str, location=f"{location}.{key_str}")
            check_no_propellant_formulation_text(key_str, location=f"{location}.{key_str}")
            if check_output_allowlist and key_str not in ALLOWED_OUTPUT_KEYS:
                raise PropellantFormulationRejectedError(
                    f"{location}: 출력 허용 목록에 없는 필드({key_str!r})는 차단됩니다"
                )
            _scan_mapping_for_propellant_and_weapons(
                v,
                location=f"{location}.{key_str}",
                check_output_allowlist=False,
            )
    elif isinstance(obj, str):
        check_no_propellant_formulation_text(obj, location=location)
    elif isinstance(obj, Sequence) and not isinstance(obj, (bytes, bytearray)):
        for idx, item in enumerate(obj):
            _scan_mapping_for_propellant_and_weapons(
                item,
                location=f"{location}[{idx}]",
                check_output_allowlist=False,
            )


def _is_placeholder(value: str | None) -> bool:
    if value is None:
        return True
    cleaned = re.sub(r"[\s]+", " ", value.strip().casefold())
    return cleaned in PLACEHOLDER_PROVENANCE_TOKENS


def _lbf_to_n(bodies_directory: Path | None = None) -> float:
    """Exact lbf -> N factor using `data/bodies/earth.json` standard gravity (zero gravity literals)."""
    from kinetra_core.bodies import load_body

    g0 = load_body("earth", directory=bodies_directory).gravity.value
    return _AVOIRDUPOIS_LB_KG * g0


def _convert_time_to_s(value: float, unit: TimeUnit) -> float:
    if unit is TimeUnit.S:
        return value
    if unit is TimeUnit.MS:
        return value * _MS_TO_S
    raise ThrustCurveValidationError(f"unsupported time unit: {unit!r}")


def _convert_thrust_to_n(value: float, unit: ThrustUnit, *, bodies_directory: Path | None = None) -> float:
    if unit is ThrustUnit.N:
        return value
    if unit is ThrustUnit.KN:
        return value * _KN_TO_N
    if unit is ThrustUnit.LBF:
        return value * _lbf_to_n(bodies_directory)
    raise ThrustCurveValidationError(f"unsupported thrust unit: {unit!r}")


# ---------------------------------------------------------------------------
# Provenance & imported curve dataclasses
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ThrustCurveProvenance:
    """Mandatory V5 provenance record requiring both non-placeholder `source` and SPDX-checked `license`.

    Why a separate provenance carrier alongside `kinetra_core.Source`:
    `kinetra_core.Provenance` enforces `Badge.DECLARED` -> `source.license is None` while SP-07 (#809)
    requires user-imported thrust curves to carry BOTH `badge == Badge.DECLARED` AND an explicit,
    SPDX-validated `license` alongside `source`. Keeping `license` validated here (and in `source.ref`
    for `ThrustCurveTable`) satisfies both `kinetra_core.Curve` invariants and SP-07 DoD strictly.
    """

    source: str
    license: str
    url: str | None = None
    locator: str | None = None
    declared_by: str | None = None
    declared_at: str | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.source, str) or _is_placeholder(self.source):
            raise ThrustCurveValidationError(
                f"V5 provenance requires a non-placeholder 'source', got {self.source!r}"
            )
        if not isinstance(self.license, str) or _is_placeholder(self.license):
            raise ThrustCurveValidationError(
                f"V5 provenance requires a non-placeholder SPDX 'license', got {self.license!r}"
            )
        src_clean = self.source.strip()
        lic_clean = self.license.strip()
        check_no_propellant_formulation_text(
            src_clean,
            lic_clean,
            self.url or "",
            self.locator or "",
            self.declared_by or "",
            location="thrust_curve.provenance",
        )
        try:
            check_spdx(lic_clean, notes=src_clean)
        except SpdxError as exc:
            raise ThrustCurveValidationError(
                f"V5 provenance 'license' failed SPDX allowlist check ({lic_clean!r}): {exc}"
            ) from exc

        # Validate URL / locator / declared_by / declared_at via kinetra_core.Source rules
        try:
            Source(
                ref=src_clean,
                url=self.url,
                locator=self.locator,
                declared_by=self.declared_by,
                declared_at=self.declared_at,  # type: ignore[arg-type]
            )
        except Exception as exc:
            raise ThrustCurveValidationError(f"V5 provenance failed Source validation: {exc}") from exc

        object.__setattr__(self, "source", src_clean)
        object.__setattr__(self, "license", lic_clean)

    def to_core_source(self, *, badge: Badge) -> Source:
        """Build a `kinetra_core.Source` compatible with `kinetra_core.Provenance` rules for `badge`."""
        ref_with_license = (
            self.source
            if self.license in self.source
            else f"{self.source} [license: {self.license}]"
        )
        if badge is Badge.CITE:
            return Source(
                ref=ref_with_license,
                locator=self.locator,
                url=self.url,
                license=self.license,
            )
        if badge is Badge.DECLARED:
            return Source(
                ref=ref_with_license,
                locator=self.locator,
                url=self.url,
                declared_by=self.declared_by,
                declared_at=self.declared_at,  # type: ignore[arg-type]
            )
        return Source(ref=ref_with_license, locator=self.locator, url=self.url)


@dataclass(frozen=True)
class ImportedThrustCurve:
    """Result of importing a user or external thrust curve with V5 provenance and `declared` badge."""

    table: ThrustCurveTable
    provenance: ThrustCurveProvenance
    source_format: ThrustCurveFormat
    declared_time_unit: TimeUnit = TimeUnit.S
    declared_thrust_unit: ThrustUnit = ThrustUnit.N

    def __post_init__(self) -> None:
        if not isinstance(self.table, ThrustCurveTable):
            raise ThrustCurveValidationError("table must be a ThrustCurveTable")
        if not isinstance(self.provenance, ThrustCurveProvenance):
            raise ThrustCurveValidationError("provenance must be a ThrustCurveProvenance")
        # Output safety scan (guards both input and output)
        self.to_dict()

    @property
    def badge(self) -> Badge:
        return self.table.badge

    def to_dict(self) -> dict[str, Any]:
        """Serialize imported thrust curve to a strict, propellant-free dict (output safety scanned)."""
        payload: dict[str, Any] = {
            "schema_version": SCHEMA_VERSION,
            "format": self.source_format.value,
            "id": self.table.id,
            "name": self.table.name,
            "impulse_class": self.table.impulse_class,
            "badge": self.table.badge.value,
            "provenance": {
                "source": self.provenance.source,
                "license": self.provenance.license,
                "url": self.provenance.url,
                "locator": self.provenance.locator,
                "declared_by": self.provenance.declared_by,
                "declared_at": self.provenance.declared_at,
            },
            "declared_time_unit": self.declared_time_unit.value,
            "declared_thrust_unit": self.declared_thrust_unit.value,
            "point_count": len(self.table.times_s),
            "start_time_s": self.table.start_time_s,
            "burn_time_s": self.table.burn_time_s,
            "peak_thrust_n": self.table.peak_thrust_n,
            "average_thrust_n": self.table.average_thrust_n,
            "total_impulse_n_s": self.table.total_impulse_n_s,
            "propellant_mass_kg": self.table.propellant_mass_kg,
            "dry_mass_kg": self.table.dry_mass_kg,
            "diameter_m": self.table.diameter_m,
            "length_m": self.table.length_m,
            "times_s": list(self.table.times_s),
            "thrusts_n": list(self.table.thrusts_n),
            "units": {
                "times_s": Unit.S.value,
                "thrusts_n": Unit.N.value,
                "total_impulse_n_s": Unit.N_S.value,
            },
        }
        _scan_mapping_for_propellant_and_weapons(
            payload,
            location="thrust_curve.output",
            check_output_allowlist=True,
        )
        return payload


# ---------------------------------------------------------------------------
# Provenance coercion & unit-column detection helpers
# ---------------------------------------------------------------------------


def _coerce_provenance(
    provenance: ThrustCurveProvenance | Mapping[str, Any] | None,
    *,
    source: str | None = None,
    license: str | None = None,
    url: str | None = None,
    locator: str | None = None,
    declared_by: str | None = None,
    declared_at: str | None = None,
) -> ThrustCurveProvenance:
    if provenance is not None:
        if isinstance(provenance, ThrustCurveProvenance):
            return provenance
        if not isinstance(provenance, Mapping):
            raise ThrustCurveValidationError("provenance must be a ThrustCurveProvenance or mapping")
        _scan_mapping_for_propellant_and_weapons(provenance, location="thrust_curve.provenance")
        return ThrustCurveProvenance(
            source=provenance.get("source", provenance.get("ref", "")),  # type: ignore[arg-type]
            license=provenance.get("license", ""),  # type: ignore[arg-type]
            url=provenance.get("url"),
            locator=provenance.get("locator"),
            declared_by=provenance.get("declared_by"),
            declared_at=provenance.get("declared_at"),
        )
    if source is None or license is None:
        raise ThrustCurveValidationError(
            "V5 provenance requires explicit 'source' and SPDX 'license' (or a ThrustCurveProvenance object)"
        )
    return ThrustCurveProvenance(
        source=source,
        license=license,
        url=url,
        locator=locator,
        declared_by=declared_by,
        declared_at=declared_at,
    )


_TIME_HEADER_UNITS: Mapping[str, TimeUnit] = {
    "time_s": TimeUnit.S,
    "t_s": TimeUnit.S,
    "time(s)": TimeUnit.S,
    "time [s]": TimeUnit.S,
    "time_ms": TimeUnit.MS,
    "t_ms": TimeUnit.MS,
    "time(ms)": TimeUnit.MS,
    "time [ms]": TimeUnit.MS,
}

_THRUST_HEADER_UNITS: Mapping[str, ThrustUnit] = {
    "thrust_n": ThrustUnit.N,
    "f_n": ThrustUnit.N,
    "force_n": ThrustUnit.N,
    "thrust(n)": ThrustUnit.N,
    "thrust [n]": ThrustUnit.N,
    "thrust_kn": ThrustUnit.KN,
    "f_kn": ThrustUnit.KN,
    "thrust(kn)": ThrustUnit.KN,
    "thrust [kn]": ThrustUnit.KN,
    "thrust_lbf": ThrustUnit.LBF,
    "f_lbf": ThrustUnit.LBF,
    "thrust(lbf)": ThrustUnit.LBF,
    "thrust [lbf]": ThrustUnit.LBF,
}

_GENERIC_TIME_HEADERS: frozenset[str] = frozenset({"time", "t"})
_GENERIC_THRUST_HEADERS: frozenset[str] = frozenset({"thrust", "force", "f"})


def _parse_finite_non_negative(raw: str, *, field_name: str, row_idx: int) -> float:
    text = raw.strip()
    if not text:
        raise ThrustCurveValidationError(f"CSV row {row_idx}: missing numeric value for {field_name}")
    try:
        val = float(text)
    except ValueError as exc:
        raise ThrustCurveValidationError(
            f"CSV row {row_idx}: invalid number for {field_name}: {raw!r}"
        ) from exc
    if not math.isfinite(val) or val < 0.0:
        raise ThrustCurveValidationError(
            f"CSV row {row_idx}: {field_name} must be finite and >= 0, got {val!r}"
        )
    return val


def _classify_impulse_class(total_impulse_n_s: float) -> str:
    """NAR / Tripoli educational impulse class letter from total impulse [N*s]."""
    bounds = (
        (0.3125, "1/8A"),
        (0.625, "1/4A"),
        (1.25, "1/2A"),
        (2.5, "A"),
        (5.0, "B"),
        (10.0, "C"),
        (20.0, "D"),
        (40.0, "E"),
        (80.0, "F"),
        (160.0, "G"),
        (320.0, "H"),
        (640.0, "I"),
        (1280.0, "J"),
        (2560.0, "K"),
        (5120.0, "L"),
        (10240.0, "M"),
        (20480.0, "N"),
        (40960.0, "O"),
    )
    for hi, letter in bounds:
        if total_impulse_n_s <= hi:
            return letter
    return "custom"


# ---------------------------------------------------------------------------
# Public importers (CSV, RASP .eng wrapper, JSON wrapper, unified file loader)
# ---------------------------------------------------------------------------


def parse_thrust_curve_csv(
    csv_text: str,
    *,
    curve_id: str,
    name: str,
    provenance: ThrustCurveProvenance | Mapping[str, Any] | None = None,
    source: str | None = None,
    license: str | None = None,
    url: str | None = None,
    locator: str | None = None,
    declared_by: str | None = None,
    declared_at: str | None = None,
    badge: Badge = USER_THRUST_CURVE_BADGE,
    time_unit: TimeUnit | str | None = None,
    thrust_unit: ThrustUnit | str | None = None,
    impulse_class: str | None = None,
    propellant_mass_kg: float | None = None,
    dry_mass_kg: float | None = None,
    diameter_m: float | None = None,
    length_m: float | None = None,
    bodies_directory: Path | None = None,
) -> ImportedThrustCurve:
    """Parse a user time-thrust CSV table with declared units, V5 provenance (source+license), and safety guards.

    Accepts comment lines beginning with `#` or `;` (which are also scanned for weapon/propellant terms).
    Units MUST be declared either in the CSV column headers (e.g. `time_s,thrust_n`, `time_ms,thrust_n`,
    `time_s,thrust_lbf`) or explicitly via `time_unit` / `thrust_unit`. Ambiguous bare headers
    (`time,thrust`) without explicit units are rejected.
    """
    if not isinstance(csv_text, str) or not csv_text.strip():
        raise ThrustCurveValidationError("CSV thrust-curve input must be non-empty")

    prov = _coerce_provenance(
        provenance,
        source=source,
        license=license,
        url=url,
        locator=locator,
        declared_by=declared_by,
        declared_at=declared_at,
    )
    if badge is not Badge.DECLARED and badge is not Badge.CITE:
        raise ThrustCurveValidationError(
            f"imported thrust curve badge must be 'declared' or 'cite', got {badge!r}"
        )
    if badge is Badge.CITE and not (prov.locator or prov.url):
        raise ThrustCurveValidationError("cited thrust curve requires provenance.locator or provenance.url")

    check_no_propellant_formulation_text(
        curve_id,
        name,
        impulse_class or "",
        location=f"thrust_curve_csv:{curve_id}",
    )

    # Scan comment lines and strip them before CSV DictReader
    body_lines: list[str] = []
    for line_no, line in enumerate(csv_text.splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        if stripped.startswith(("#", ";")):
            check_no_propellant_formulation_text(
                stripped,
                location=f"thrust_curve_csv:{curve_id}:comment:{line_no}",
            )
            continue
        body_lines.append(line)

    if len(body_lines) < 3:
        raise ThrustCurveValidationError(
            "CSV thrust curve must have a header row and at least 2 (time, thrust) data rows"
        )

    reader = csv.DictReader(io.StringIO("\n".join(body_lines)))
    if not reader.fieldnames:
        raise ThrustCurveValidationError("CSV thrust curve is missing a header row")

    raw_headers = [h.strip() for h in reader.fieldnames if h is not None]
    for h in raw_headers:
        check_no_propellant_formulation_key(h, location=f"thrust_curve_csv:{curve_id}.header")
        check_no_propellant_formulation_text(h, location=f"thrust_curve_csv:{curve_id}.header")

    time_col: str | None = None
    thrust_col: str | None = None
    inferred_time_unit: TimeUnit | None = None
    inferred_thrust_unit: ThrustUnit | None = None

    for orig_col in reader.fieldnames:
        if orig_col is None:
            continue
        key_cf = orig_col.strip().casefold()
        if key_cf in _TIME_HEADER_UNITS:
            if time_col is not None:
                raise ThrustCurveValidationError(f"duplicate time column in CSV header: {raw_headers!r}")
            time_col = orig_col
            inferred_time_unit = _TIME_HEADER_UNITS[key_cf]
        elif key_cf in _GENERIC_TIME_HEADERS:
            if time_col is not None:
                raise ThrustCurveValidationError(f"duplicate time column in CSV header: {raw_headers!r}")
            time_col = orig_col
        elif key_cf in _THRUST_HEADER_UNITS:
            if thrust_col is not None:
                raise ThrustCurveValidationError(f"duplicate thrust column in CSV header: {raw_headers!r}")
            thrust_col = orig_col
            inferred_thrust_unit = _THRUST_HEADER_UNITS[key_cf]
        elif key_cf in _GENERIC_THRUST_HEADERS:
            if thrust_col is not None:
                raise ThrustCurveValidationError(f"duplicate thrust column in CSV header: {raw_headers!r}")
            thrust_col = orig_col
        elif key_cf in {"notes", "comment", "stage", "phase"}:
            # Permitted benign metadata columns, still text-scanned on every row
            continue
        else:
            raise ThrustCurveValidationError(
                f"unrecognized CSV column {orig_col!r}; expected time/thrust columns with declared units"
            )

    if time_col is None or thrust_col is None:
        raise ThrustCurveValidationError(
            f"CSV thrust curve requires time and thrust columns (e.g. 'time_s,thrust_n'), got {raw_headers!r}"
        )

    explicit_t_unit = None if time_unit is None else TimeUnit(time_unit)
    explicit_f_unit = None if thrust_unit is None else ThrustUnit(thrust_unit)

    if inferred_time_unit is not None and explicit_t_unit is not None and inferred_time_unit is not explicit_t_unit:
        raise ThrustCurveValidationError(
            f"conflicting time units: header implies {inferred_time_unit.value!r}, argument gave {explicit_t_unit.value!r}"
        )
    if inferred_thrust_unit is not None and explicit_f_unit is not None and inferred_thrust_unit is not explicit_f_unit:
        raise ThrustCurveValidationError(
            f"conflicting thrust units: header implies {inferred_thrust_unit.value!r}, argument gave {explicit_f_unit.value!r}"
        )

    resolved_t_unit = explicit_t_unit or inferred_time_unit
    resolved_f_unit = explicit_f_unit or inferred_thrust_unit
    if resolved_t_unit is None or resolved_f_unit is None:
        raise ThrustCurveValidationError(
            "CSV thrust curve must declare time and thrust units via header (e.g. 'time_s,thrust_n') or parameters"
        )

    times_s: list[float] = []
    thrusts_n: list[float] = []
    for row_idx, row in enumerate(reader, start=2):
        if None in row and row[None]:
            raise ThrustCurveValidationError(f"CSV row {row_idx} has extra unheaded cells: {row[None]!r}")
        if not any((v or "").strip() for v in row.values()):
            continue
        for col_name, cell in row.items():
            if col_name not in (time_col, thrust_col) and cell:
                check_no_propellant_formulation_text(
                    cell,
                    location=f"thrust_curve_csv:{curve_id}:row{row_idx}.{col_name}",
                )
        t_raw = _parse_finite_non_negative(row[time_col] or "", field_name=time_col, row_idx=row_idx)
        f_raw = _parse_finite_non_negative(row[thrust_col] or "", field_name=thrust_col, row_idx=row_idx)
        times_s.append(_convert_time_to_s(t_raw, resolved_t_unit))
        thrusts_n.append(_convert_thrust_to_n(f_raw, resolved_f_unit, bodies_directory=bodies_directory))

    if len(times_s) < 2:
        raise ThrustCurveValidationError("CSV thrust curve must contain at least 2 valid data rows")

    # Compute provisional total impulse to auto-classify if impulse_class not provided
    provisional_impulse = sum(
        0.5 * (thrusts_n[i] + thrusts_n[i + 1]) * (times_s[i + 1] - times_s[i])
        for i in range(len(times_s) - 1)
    )
    resolved_class = (
        impulse_class.strip()
        if impulse_class is not None and impulse_class.strip()
        else _classify_impulse_class(provisional_impulse)
    )

    table = ThrustCurveTable(
        id=curve_id.strip(),
        name=name.strip(),
        impulse_class=resolved_class,
        times_s=tuple(times_s),
        thrusts_n=tuple(thrusts_n),
        badge=badge,
        source=prov.to_core_source(badge=badge),
        propellant_mass_kg=propellant_mass_kg,
        dry_mass_kg=dry_mass_kg,
        diameter_m=diameter_m,
        length_m=length_m,
    )
    return ImportedThrustCurve(
        table=table,
        provenance=prov,
        source_format=ThrustCurveFormat.CSV,
        declared_time_unit=resolved_t_unit,
        declared_thrust_unit=resolved_f_unit,
    )


def import_rasp_eng_curve(
    eng_text: str,
    *,
    provenance: ThrustCurveProvenance | Mapping[str, Any] | None = None,
    source: str | None = None,
    license: str | None = None,
    url: str | None = None,
    locator: str | None = None,
    declared_by: str | None = None,
    declared_at: str | None = None,
    badge: Badge = USER_THRUST_CURVE_BADGE,
    curve_id: str | None = None,
) -> ImportedThrustCurve:
    """Import a RASP `.eng` thrust curve by delegating parsing to `vehicle.parse_rasp_eng` (no duplication).

    Adds SP-07 mandatory provenance (`source` + SPDX `license`), `declared` default badge, and
    propellant-formulation / weapon guards over comments, header, and provenance.
    """
    if not isinstance(eng_text, str) or not eng_text.strip():
        raise ThrustCurveValidationError("RASP .eng input must be non-empty")

    prov = _coerce_provenance(
        provenance,
        source=source,
        license=license,
        url=url,
        locator=locator,
        declared_by=declared_by,
        declared_at=declared_at,
    )
    if badge is not Badge.DECLARED and badge is not Badge.CITE:
        raise ThrustCurveValidationError(
            f"imported thrust curve badge must be 'declared' or 'cite', got {badge!r}"
        )
    if badge is Badge.CITE and not (prov.locator or prov.url):
        raise ThrustCurveValidationError("cited RASP .eng import requires provenance.locator or provenance.url")

    # Scan every line (including `;` comments) for weapon names or propellant formulation info
    for line_no, line in enumerate(eng_text.splitlines(), start=1):
        stripped = line.strip()
        if not stripped:
            continue
        check_no_propellant_formulation_text(
            stripped,
            location=f"thrust_curve_rasp:line{line_no}",
        )
        if stripped.startswith(";"):
            # Also check key: value style comments for propellant formulation field names
            if ":" in stripped[1:]:
                maybe_key = stripped[1:].split(":", 1)[0].strip()
                check_no_propellant_formulation_key(maybe_key, location=f"thrust_curve_rasp:comment{line_no}")

    if curve_id is not None:
        check_no_propellant_formulation_text(curve_id, location="thrust_curve_rasp.curve_id")

    table = parse_rasp_eng(
        eng_text,
        badge=badge,
        source=prov.to_core_source(badge=badge),
        curve_id=curve_id,
    )
    return ImportedThrustCurve(
        table=table,
        provenance=prov,
        source_format=ThrustCurveFormat.RASP_ENG,
        declared_time_unit=TimeUnit.S,
        declared_thrust_unit=ThrustUnit.N,
    )


def import_thrust_curve_json(
    path_or_data: Path | str | Mapping[str, Any],
    *,
    provenance: ThrustCurveProvenance | Mapping[str, Any] | None = None,
    source: str | None = None,
    license: str | None = None,
    url: str | None = None,
    locator: str | None = None,
    declared_by: str | None = None,
    declared_at: str | None = None,
    badge: Badge | None = None,
) -> ImportedThrustCurve:
    """Import a JSON thrust curve via `vehicle.load_thrust_curve_json` with mandatory V5 source+license & guards."""
    if isinstance(path_or_data, Mapping):
        raw: dict[str, Any] = dict(path_or_data)
        ctx = str(raw.get("id", "<mapping>"))
    else:
        p = Path(path_or_data)
        ctx = str(p)
        try:
            loaded = json.loads(p.read_text(encoding="utf-8"))
        except Exception as exc:
            raise ThrustCurveValidationError(f"{ctx}: failed to read JSON: {exc}") from exc
        if not isinstance(loaded, Mapping):
            raise ThrustCurveValidationError(f"{ctx}: thrust curve JSON root must be an object")
        raw = dict(loaded)

    # Scan entire input payload for propellant-formulation keys/values and weapon names
    _scan_mapping_for_propellant_and_weapons(raw, location=f"thrust_curve_json:{ctx}")

    # Extract provenance from explicit argument or payload `provenance` / `source` + `license`
    if provenance is not None or source is not None or license is not None:
        prov = _coerce_provenance(
            provenance,
            source=source,
            license=license,
            url=url,
            locator=locator,
            declared_by=declared_by,
            declared_at=declared_at,
        )
    else:
        raw_prov = raw.get("provenance")
        if isinstance(raw_prov, Mapping):
            prov = _coerce_provenance(raw_prov)
        else:
            raw_src = raw.get("source")
            if isinstance(raw_src, Mapping):
                prov = _coerce_provenance(
                    {
                        "source": raw_src.get("ref", ""),
                        "license": raw.get("license", raw_src.get("license", "")),
                        "url": raw_src.get("url"),
                        "locator": raw_src.get("locator"),
                        "declared_by": raw_src.get("declared_by"),
                        "declared_at": raw_src.get("declared_at"),
                    }
                )
            else:
                raise ThrustCurveValidationError(
                    f"{ctx}: missing required V5 provenance ('source' and SPDX 'license')"
                )

    resolved_badge = badge
    if resolved_badge is None:
        raw_badge = raw.get("badge")
        if raw_badge is None:
            resolved_badge = USER_THRUST_CURVE_BADGE
        else:
            try:
                resolved_badge = Badge(raw_badge)
            except ValueError as exc:
                raise ThrustCurveValidationError(f"{ctx}: invalid badge {raw_badge!r}") from exc
    if resolved_badge is not Badge.DECLARED and resolved_badge is not Badge.CITE:
        raise ThrustCurveValidationError(
            f"{ctx}: imported thrust curve badge must be 'declared' or 'cite', got {resolved_badge!r}"
        )

    normalized_payload = dict(raw)
    normalized_payload["badge"] = resolved_badge.value
    normalized_payload["source"] = prov.to_core_source(badge=resolved_badge).model_dump(mode="json", exclude_none=True)

    table = load_thrust_curve_json(normalized_payload)
    return ImportedThrustCurve(
        table=table,
        provenance=prov,
        source_format=ThrustCurveFormat.JSON,
        declared_time_unit=TimeUnit.S,
        declared_thrust_unit=ThrustUnit.N,
    )


def load_thrust_curve_file(
    path: Path | str,
    *,
    provenance: ThrustCurveProvenance | Mapping[str, Any] | None = None,
    source: str | None = None,
    license: str | None = None,
    url: str | None = None,
    locator: str | None = None,
    declared_by: str | None = None,
    declared_at: str | None = None,
    badge: Badge = USER_THRUST_CURVE_BADGE,
    curve_id: str | None = None,
    name: str | None = None,
    time_unit: TimeUnit | str | None = None,
    thrust_unit: ThrustUnit | str | None = None,
    propellant_mass_kg: float | None = None,
    dry_mass_kg: float | None = None,
    bodies_directory: Path | None = None,
) -> ImportedThrustCurve:
    """Dispatch `.csv`, `.eng`, or `.json` thrust-curve file import with mandatory V5 provenance."""
    file_path = Path(path)
    if not file_path.is_file():
        raise ThrustCurveValidationError(f"thrust curve file not found: {file_path}")
    suffix = file_path.suffix.lower()
    if suffix == ".csv":
        cid = curve_id or file_path.stem
        return parse_thrust_curve_csv(
            file_path.read_text(encoding="utf-8"),
            curve_id=cid,
            name=name or cid,
            provenance=provenance,
            source=source,
            license=license,
            url=url,
            locator=locator,
            declared_by=declared_by,
            declared_at=declared_at,
            badge=badge,
            time_unit=time_unit,
            thrust_unit=thrust_unit,
            propellant_mass_kg=propellant_mass_kg,
            dry_mass_kg=dry_mass_kg,
            bodies_directory=bodies_directory,
        )
    if suffix == ".eng":
        return import_rasp_eng_curve(
            file_path.read_text(encoding="utf-8"),
            provenance=provenance,
            source=source,
            license=license,
            url=url,
            locator=locator,
            declared_by=declared_by,
            declared_at=declared_at,
            badge=badge,
            curve_id=curve_id,
        )
    if suffix == ".json":
        return import_thrust_curve_json(
            file_path,
            provenance=provenance,
            source=source,
            license=license,
            url=url,
            locator=locator,
            declared_by=declared_by,
            declared_at=declared_at,
            badge=badge,
        )
    raise ThrustCurveValidationError(
        f"unsupported thrust curve file extension {suffix!r}; expected '.csv', '.eng', or '.json'"
    )


__all__ = [
    "ALLOWED_OUTPUT_KEYS",
    "PLACEHOLDER_PROVENANCE_TOKENS",
    "PROPELLANT_FORMULATION_FIELD_TOKENS",
    "SCHEMA_VERSION",
    "USER_THRUST_CURVE_BADGE",
    "ImportedThrustCurve",
    "PropellantFormulationRejectedError",
    "ThrustCurveFormat",
    "ThrustCurveProvenance",
    "ThrustUnit",
    "TimeUnit",
    "check_no_propellant_formulation_key",
    "check_no_propellant_formulation_text",
    "import_rasp_eng_curve",
    "import_thrust_curve_json",
    "load_thrust_curve_file",
    "parse_thrust_curve_csv",
]
