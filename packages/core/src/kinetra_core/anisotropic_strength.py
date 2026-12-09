"""Brittle and anisotropic material strength semantics for Kinetra (issue #481, B-07 carry-over).

Why this module exists
----------------------
`Material.yield_strength` (C-01a) is a single positive scalar [Pa] on every `Material`. For ductile isotropic metals
and polymers (6061-T6, ASTM A36, Ti-6Al-4V, POM Delrin 150) that scalar is a tensile yield stress. For brittle
anisotropic composites such as CFRP (HexPly 8552 / AS4 plain-weave laminate, `cfrp-8552-as4-pw`), there is **no yield
point**: the catalog stores the 0 deg tensile fracture strength (828 MPa) and its basis is mixed across materials
(`typical` for 6061-T6, CFRP, POM; `specified_minimum` for A36, Ti-6Al-4V).

Without explicit strength semantics, downstream break-threshold calculations (`kinetra_engine.break_threshold`, X-04a)
either misread a brittle fracture strength as ductile yield, apply ductile von Mises shear (`0.577 * Sy`) to an
anisotropic composite, or silently ignore off-axis knockdown and basis mismatch.

What this module defines
------------------------
1. `StrengthKind`: explicit meaning of `Material.yield_strength`:
   - `YIELD` (`"yield"`): onset of plastic yielding in a ductile material.
   - `ULTIMATE_TENSILE` (`"ultimate_tensile"`): ultimate tensile fracture strength of a brittle isotropic material
     with no yield point.
   - `PLY_DIRECTIONAL` (`"ply_directional"`): directional ply/laminate fracture strength of a fiber-reinforced
     anisotropic composite (e.g. CFRP plain-weave 0 deg warp strength).
2. `StrengthBasis`: statistical/specification basis (`typical`, `specified_minimum`, `unstated`) so mixed-basis
   materials are never ranked against each other.
3. `DirectionalStrengthDisclosure`: explicit disclosure of known directional strengths and conservative off-axis
   knockdown factors (for CFRP woven laminates, e.g. 0 deg warp vs 90 deg fill vs +/-45 deg off-axis / open-hole /
   impact knockdown, each carrying its `Badge` and `Source`).
4. `MaterialStrengthProfile`: full strength interpretation resolved for a `Material` (either from explicit overrides,
   built-in catalog metadata for the five S1 materials, or inferred conservatively from `Material.yield_strength.source`).
5. `ConservativeBreakAssessment` & `assess_brittle_anisotropic_threshold`: computes a conservative break threshold
   load [N] with explicit knockdown disclosure, shear rejection for brittle/ply-directional materials without measured
   in-plane shear data, cross-material basis comparison guard, and the mandatory V1 honesty label:
   `"단순화 모델: 이방성/취성 재료"`.

Out of scope: full composite material database, Classical Laminate Theory (CLT), Tsai-Wu / Puck / Hashin failure
envelopes, fatigue, interlaminar delamination, or FEM.
See `docs/architecture/material-strength.md`.
"""

from __future__ import annotations

import math
import re
from enum import StrEnum
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, model_validator

from .conventions import Unit
from .designspec import BreakThreshold
from .material import Material
from .provenance import Badge, Quantity, Source

BRITTLE_ANISOTROPIC_MODEL_LABEL = "단순화 모델: 이방성/취성 재료"
"""V1 honesty label attached to every conservative break threshold involving brittle or anisotropic materials."""

SIMPLIFIED_MODEL_LABEL = "단순화 모델"
"""Base simplified-model label shared with X-04a (`kinetra_engine.break_threshold`)."""

DOC_PATH = "docs/architecture/material-strength.md"

SHEAR_YIELD_RATIO = 0.577
"""von Mises distortion-energy shear yield ratio Ssy / Sy = 1 / sqrt(3) ~ 0.577 (Shigley 9th ed., Sec. 5-5, Eq. 5-21).
Valid ONLY for ductile isotropic materials (`StrengthKind.YIELD`); rejected for brittle/anisotropic materials."""

_PositiveFloat = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0)]
_UnitFactor = Annotated[float, Field(strict=True, allow_inf_nan=False, gt=0.0, le=1.0)]

_BASIS_RE = re.compile(r"Basis:\s*(TYPICAL|specified MINIMUM)", re.IGNORECASE)
_NO_YIELD_RE = re.compile(r"no yield point|brittle fracture|at fracture|ultimate tensile", re.IGNORECASE)
_ANISOTROPIC_RE = re.compile(
    r"plain[- ]?weave|unidirectional|orthotropic|anisotrop|laminate|prepreg|ply|fibre|fiber|cfrp",
    re.IGNORECASE,
)


class AnisotropicStrengthError(ValueError):
    """Raised when a strength query or conservative break calculation is physically invalid."""


class StrengthKind(StrEnum):
    """Explicit physical meaning of the scalar stored in `Material.yield_strength`."""

    YIELD = "yield"
    ULTIMATE_TENSILE = "ultimate_tensile"
    PLY_DIRECTIONAL = "ply_directional"


class StrengthBasis(StrEnum):
    """Statistical or specification basis of the catalog strength scalar."""

    TYPICAL = "typical"
    SPECIFIED_MINIMUM = "specified_minimum"
    UNSTATED = "unstated"


class LoadDirection(StrEnum):
    """Loading orientation relative to the reference laminate/material axis."""

    ISOTROPIC = "isotropic"
    WARP_0 = "warp_0"
    FILL_90 = "fill_90"
    OFF_AXIS_45 = "off_axis_45"
    UNKNOWN = "unknown"


class StrengthLoadMode(StrEnum):
    """Load mode for conservative threshold evaluation (mirrors X-04a)."""

    TENSION = "tension"
    SHEAR = "shear"


_KIND_LABEL_KO: dict[StrengthKind, str] = {
    StrengthKind.YIELD: "강도 종류: 연성 항복 강도(yield)",
    StrengthKind.ULTIMATE_TENSILE: "강도 종류: 취성 극한 인장 파단 강도(ultimate_tensile, 항복점 없음)",
    StrengthKind.PLY_DIRECTIONAL: "강도 종류: 이방성 적층 방향별 파단 강도(ply_directional, 항복점 없음)",
}

_BASIS_LABEL_KO: dict[StrengthBasis, str] = {
    StrengthBasis.TYPICAL: "강도 기준: 대표값(typical), 보증된 최소값이 아님",
    StrengthBasis.SPECIFIED_MINIMUM: "강도 기준: 규격 최소값(specified_minimum), 대표값이 아님",
    StrengthBasis.UNSTATED: "강도 기준: 출처에 명시되지 않음(대표값·최소값 구분 불가)",
}

_DIRECTION_LABEL_KO: dict[LoadDirection, str] = {
    LoadDirection.ISOTROPIC: "하중 방향: 등방성(방향 구분 없음)",
    LoadDirection.WARP_0: "하중 방향: 0° 섬유(경사) 방향",
    LoadDirection.FILL_90: "하중 방향: 90° 섬유(위사) 방향",
    LoadDirection.OFF_AXIS_45: "하중 방향: ±45° 축외(기지·전단 지배) 방향",
    LoadDirection.UNKNOWN: "하중 방향: 미지(보수적 최저 방향·저감 계수 적용)",
}

_NO_COMPARE_LABEL_KO = "다른 재료의 임계와 직접 비교 불가(재료별 강도 기준·파괴 양식이 다름)"


class KnockdownFactor(BaseModel):
    """A single transparent knockdown multiplier in (0, 1] with V5 provenance."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    name: str = Field(min_length=1, max_length=64)
    factor: _UnitFactor
    reason: str = Field(min_length=1, max_length=400)
    badge: Badge
    source: Source


class DirectionalStrengthDisclosure(BaseModel):
    """Directional strength ratios and knockdown factors disclosed for anisotropic / brittle materials.

    All ratios are relative to the material's reference scalar `Material.yield_strength` (which for
    `cfrp-8552-as4-pw` is the 0 deg plain-weave tensile strength, 828 MPa, cited from Hexcel HexPly 8552).
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    reference_axis: str = Field(min_length=1, max_length=120)
    warp_0_ratio: _UnitFactor = 1.0
    fill_90_ratio: _UnitFactor
    off_axis_45_ratio: _UnitFactor
    in_plane_shear_ratio: _UnitFactor | None = None
    unidirectional_note: str | None = None
    knockdowns: tuple[KnockdownFactor, ...] = ()
    badge: Badge
    source: Source

    def directional_ratio(self, direction: LoadDirection) -> float:
        """Return the directional ratio for `direction` (UNKNOWN takes the conservative minimum)."""
        if direction is LoadDirection.WARP_0:
            return self.warp_0_ratio
        if direction is LoadDirection.FILL_90:
            return self.fill_90_ratio
        if direction is LoadDirection.OFF_AXIS_45:
            return self.off_axis_45_ratio
        if direction is LoadDirection.UNKNOWN:
            return min(self.warp_0_ratio, self.fill_90_ratio, self.off_axis_45_ratio)
        raise AnisotropicStrengthError(
            f"LoadDirection.ISOTROPIC is not valid for an anisotropic laminate disclosure; "
            f"specify warp_0, fill_90, off_axis_45, or unknown"
        )

    @property
    def combined_knockdown(self) -> float:
        """Product of all disclosed knockdown factors (1.0 when none apply)."""
        prod = 1.0
        for kd in self.knockdowns:
            prod *= kd.factor
        return prod

    def effective_multiplier(self, direction: LoadDirection, *, apply_knockdowns: bool = True) -> float:
        """Total scalar multiplier applied to `Material.yield_strength` for `direction`."""
        ratio = self.directional_ratio(direction)
        return ratio * (self.combined_knockdown if apply_knockdowns else 1.0)


class MaterialStrengthProfile(BaseModel):
    """Explicit strength semantics resolved for a `Material`.

    Captures what `Material.yield_strength` means (`strength_kind`), its statistical basis (`strength_basis`),
    whether it is brittle or anisotropic, whether ductile von Mises shear (`0.577 * Sy`) is admissible, and
    any directional/knockdown disclosure.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    material_id: str = Field(min_length=1, max_length=64)
    strength_kind: StrengthKind
    strength_basis: StrengthBasis
    is_brittle: bool
    is_anisotropic: bool
    allows_von_mises_shear: bool
    directional_disclosure: DirectionalStrengthDisclosure | None = None
    honesty_label: str
    basis_label: str
    kind_label: str
    caveats: tuple[str, ...] = ()

    @model_validator(mode="after")
    def _check_consistency(self) -> "MaterialStrengthProfile":
        if self.strength_kind is StrengthKind.YIELD and self.is_brittle:
            raise ValueError("StrengthKind.YIELD cannot be marked brittle; use ULTIMATE_TENSILE or PLY_DIRECTIONAL")
        if self.strength_kind in (StrengthKind.ULTIMATE_TENSILE, StrengthKind.PLY_DIRECTIONAL):
            if not self.is_brittle:
                raise ValueError(f"{self.strength_kind.value} must have is_brittle=True")
            if self.allows_von_mises_shear:
                raise ValueError(f"{self.strength_kind.value} must not allow ductile von Mises shear (0.577 Sy)")
        if self.strength_kind is StrengthKind.PLY_DIRECTIONAL and not self.is_anisotropic:
            raise ValueError("StrengthKind.PLY_DIRECTIONAL must have is_anisotropic=True")
        if self.is_anisotropic and self.directional_disclosure is None:
            raise ValueError("Anisotropic material profile requires a directional_disclosure")
        return self

    @property
    def requires_brittle_anisotropic_label(self) -> bool:
        return self.is_brittle or self.is_anisotropic


class BasisComparisonResult(BaseModel):
    """Honest check of whether two materials' catalog strengths can be compared directly."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    material_a: str
    material_b: str
    comparable: bool
    reasons: tuple[str, ...]


class ConservativeBreakAssessment(BaseModel):
    """Conservative joint/member break threshold with explicit brittle/anisotropic disclosures.

    `quantity` is a valid `BreakThreshold` (unit `N`, badge `Badge.ESTIMATE`) ready for `Joint.break_threshold`.
    """

    model_config = ConfigDict(extra="forbid", frozen=True)

    quantity: BreakThreshold
    material_id: str
    profile: MaterialStrengthProfile
    mode: StrengthLoadMode
    direction: LoadDirection
    area_m2: _PositiveFloat
    raw_strength_pa: _PositiveFloat
    directional_ratio: _UnitFactor
    knockdown_product: _UnitFactor
    effective_strength_pa: _PositiveFloat
    shear_planes: int = Field(ge=1, le=2)
    model_label: str
    labels: tuple[str, ...]
    assumptions: tuple[str, ...]
    knockdowns_applied: tuple[KnockdownFactor, ...]

    @property
    def value(self) -> float:
        return self.quantity.value


# --- Cited / disclosed CFRP woven laminate metadata ----------------------------------------------------------
# All numbers below trace directly to the B-07 catalog source (Hexcel HexPly 8552 EU Data Sheet 2023, p. 3,
# AGP193-PW AS4 3K plain-weave prepreg) or carry explicit ESTIMATE badges with documented engineering rationale
# (CMH-17-3G / MIL-HDBK-17 knockdown guidance for unknown off-axis / open-hole / BVID effects).

_HEXPLY_8552_URL = "https://www.hexcel.com/wp-content/uploads/2025/12/HexPly_8552_eu_DataSheet1.pdf"

# Hexcel HexPly 8552 p. 3 AGP193-PW: 0 deg tensile = 828 MPa, 90 deg tensile = 793 MPa -> ratio = 793 / 828.
_CFRP_PW_FILL_90_RATIO = 793.0 / 828.0  # 0.957729... (exact ratio of the two cited datasheet values)

# For a balanced 0/90 plain-weave carbon/epoxy laminate loaded at +/-45 deg, load is carried predominantly by
# resin matrix tension/shear rather than fiber tension. Published off-axis +/-45 deg tensile strength of woven
# AS4/epoxy laminates is roughly 0.25 of the 0 deg strength (conservative engineering estimate; exact value is
# NOT on the Hexcel HexPly 8552 p. 3 table, so badge is ESTIMATE).
_CFRP_PW_OFF_AXIS_45_RATIO = 0.25

# Typical-to-design / unverified-layup & fastener/BVID knockdown factors for conservative simplified estimation.
# None of these replace testing or CMH-17 B-basis allowables; all are marked ESTIMATE with explicit rationale.
_CFRP_DEFAULT_KNOCKDOWNS: tuple[KnockdownFactor, ...] = (
    KnockdownFactor(
        name="typical_to_conservative_scatter",
        factor=0.80,
        reason=(
            "HexPly 8552 datasheet reports TYPICAL (mean) strength, not a B-basis or specified minimum allowable; "
            "0.80 conservative scatter allowance reflects typical composite CV (~6-10%) until B-basis data is cited."
        ),
        badge=Badge.ESTIMATE,
        source=Source(
            ref=(
                "Estimate (CMH-17-1G / MIL-HDBK-17 statistical scatter guidance): typical-to-conservative factor 0.80 "
                "applied because Hexcel HexPly 8552 p. 3 prints TYPICAL values only; not a certified B-basis allowable."
            ),
            locator="CMH-17-1G Ch. 8 (basis scatter rationale; approximate engineering knockdown)",
        ),
    ),
    KnockdownFactor(
        name="notched_joint_and_bvid",
        factor=0.65,
        reason=(
            "Brittle carbon/epoxy composites do not relieve stress concentrations by local yielding at holes, "
            "fasteners, or barely visible impact damage (BVID); 0.65 open-hole/notched knockdown is applied "
            "conservatively for simplified joint threshold estimation."
        ),
        badge=Badge.ESTIMATE,
        source=Source(
            ref=(
                "Estimate (CMH-17-3G open-hole tension & BVID knockdown guidance for woven carbon/epoxy): "
                "0.65 factor for unmodelled notch/bearing/BVID sensitivity; does not replace laminate testing or FEM."
            ),
            locator="CMH-17-3G Ch. 4 & 7 (open-hole / BVID knockdown rationale; simplified estimate)",
        ),
    ),
)

CFRP_8552_AS4_PW_DISCLOSURE = DirectionalStrengthDisclosure(
    reference_axis="0 deg warp tensile (AGP193-PW plain weave, 828 MPa typical)",
    warp_0_ratio=1.0,
    fill_90_ratio=_CFRP_PW_FILL_90_RATIO,
    off_axis_45_ratio=_CFRP_PW_OFF_AXIS_45_RATIO,
    in_plane_shear_ratio=None,
    unidirectional_note=(
        "Unidirectional AS4/8552 on the same datasheet is 2207 MPa (0 deg) vs 81 MPa (90 deg) — a 27.2x ratio. "
        "Catalog uses plain weave (AGP193-PW: 828 MPa 0 deg, 793 MPa 90 deg) because layup direction is unknown, "
        "but +/-45 deg off-axis and out-of-plane strengths remain much lower."
    ),
    knockdowns=_CFRP_DEFAULT_KNOCKDOWNS,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "0 deg (828 MPa) and 90 deg (793 MPa, ratio 793/828 = 0.9577) cited from Hexcel HexPly 8552 EU Data Sheet "
            "(2023, p. 3, AGP193-PW; accessed 2026-11-11). Off-axis +/-45 deg ratio (0.25) and knockdown factors "
            "(0.80 typical-scatter, 0.65 notched/BVID) are conservative estimates (badge: estimate) because the "
            "datasheet omits +/-45 deg and open-hole allowables."
        ),
        locator="HexPly 8552 p. 3 AGP193-PW Mechanical Properties + CMH-17 conservative knockdown estimates",
        url=_HEXPLY_8552_URL,
    ),
)

_GENERIC_ANISOTROPIC_DISCLOSURE = DirectionalStrengthDisclosure(
    reference_axis="catalog reference axis (unspecified layup)",
    warp_0_ratio=1.0,
    fill_90_ratio=0.90,
    off_axis_45_ratio=0.25,
    in_plane_shear_ratio=None,
    unidirectional_note=(
        "Anisotropic composite detected from source note without dedicated directional table; conservative "
        "plain-weave-like ratios (0.90 fill, 0.25 off-axis) and knockdowns applied."
    ),
    knockdowns=_CFRP_DEFAULT_KNOCKDOWNS,
    badge=Badge.ESTIMATE,
    source=Source(
        ref=(
            "Estimate: fallback conservative directional disclosure for an anisotropic material not in the built-in "
            "S1 catalog table. Replace with explicit laminate test data before design decisions."
        ),
        locator="docs/architecture/material-strength.md (fallback anisotropic disclosure)",
    ),
)

_BRITTLE_ANISOTROPIC_ASSUMPTIONS: tuple[str, ...] = (
    "단순화 모델(FEM 아님): 단면 전체에 균일한 공칭 응력만 가정하며, 구멍·볼트·적층 끝단의 국부 응력 집중이나 굽힘·복합 하중을 해석하지 않는다.",
    "취성·이방성 재료는 항복점이 없어 국부 소성 변형으로 응력을 재분배하지 못하며, 임계 도달 시 경고 없이 취성 파단이 일어난다.",
    "적층 이론(CLT), Tsai-Wu/Hashin 파괴 포락선, 층간 박리(delamination), 면외 전단, 피로·충격 누적 손상은 모델링하지 않는다.",
    "방향별 비율(±45° 0.25)과 저감 계수(대표값 산포 0.80, 노치/BVID 0.65)는 보수적 추정치(estimate)이며 인증된 B-basis 허용치가 아니다.",
    "카탈로그 강도 기준(typical vs specified_minimum)이 재료마다 다르므로, 서로 다른 재료의 임계 하중을 직접 순위 비교할 수 없다.",
)

_DUCTILE_ASSUMPTIONS: tuple[str, ...] = (
    "단순화 모델(FEM 아님): 단면 위 균일한 공칭 응력만 가정하며, 응력 집중·굽힘·복합 하중·피로·균열은 모델링하지 않는다.",
    "연성 재료의 임계는 항복 시작 하중(onset of yield)이며, 실제 파열(rupture) 하중과는 다르다.",
    "카탈로그 강도 기준(typical vs specified_minimum)이 재료마다 다르므로, 서로 다른 재료의 임계 하중을 직접 순위 비교할 수 없다.",
)


# --- Built-in catalog semantics registry for the 5 S1 materials ----------------------------------------------

_S1_CATALOG_STRENGTH_KINDS: dict[str, tuple[StrengthKind, StrengthBasis, DirectionalStrengthDisclosure | None]] = {
    "al6061-t6": (StrengthKind.YIELD, StrengthBasis.TYPICAL, None),
    "steel-a36": (StrengthKind.YIELD, StrengthBasis.SPECIFIED_MINIMUM, None),
    "cfrp-8552-as4-pw": (StrengthKind.PLY_DIRECTIONAL, StrengthBasis.TYPICAL, CFRP_8552_AS4_PW_DISCLOSURE),
    "ti-6al-4v": (StrengthKind.YIELD, StrengthBasis.SPECIFIED_MINIMUM, None),
    "pom-delrin-150": (StrengthKind.YIELD, StrengthBasis.TYPICAL, None),
}


def infer_strength_basis(strength: Quantity) -> StrengthBasis:
    """Parse `StrengthBasis` from `strength.source.ref` (`Basis: TYPICAL` / `Basis: specified MINIMUM`)."""
    m = _BASIS_RE.search(strength.source.ref)
    if m is None:
        return StrengthBasis.UNSTATED
    token = m.group(1).lower()
    if token == "typical":
        return StrengthBasis.TYPICAL
    return StrengthBasis.SPECIFIED_MINIMUM


def infer_strength_kind(material: Material) -> StrengthKind:
    """Infer `StrengthKind` for a `Material` from built-in S1 knowledge or `yield_strength.source.ref`."""
    if material.id in _S1_CATALOG_STRENGTH_KINDS:
        return _S1_CATALOG_STRENGTH_KINDS[material.id][0]
    ref = material.yield_strength.source.ref
    text = f"{material.name} {ref}"
    if _ANISOTROPIC_RE.search(text):
        return StrengthKind.PLY_DIRECTIONAL
    if _NO_YIELD_RE.search(ref):
        return StrengthKind.ULTIMATE_TENSILE
    return StrengthKind.YIELD


def resolve_strength_profile(
    material: Material,
    *,
    strength_kind: StrengthKind | None = None,
    strength_basis: StrengthBasis | None = None,
    directional_disclosure: DirectionalStrengthDisclosure | None = None,
) -> MaterialStrengthProfile:
    """Build a complete, honest `MaterialStrengthProfile` for `material`.

    When explicit arguments are omitted, built-in S1 catalog profiles are used for known catalog IDs, and
    custom/user-declared materials are classified conservatively from `material.yield_strength.source.ref`.
    """
    catalog_entry = _S1_CATALOG_STRENGTH_KINDS.get(material.id)

    kind = strength_kind if strength_kind is not None else infer_strength_kind(material)
    basis = (
        strength_basis
        if strength_basis is not None
        else (
            infer_strength_basis(material.yield_strength)
            if infer_strength_basis(material.yield_strength) is not StrengthBasis.UNSTATED
            else (catalog_entry[1] if catalog_entry is not None else StrengthBasis.UNSTATED)
        )
    )

    is_brittle = kind in (StrengthKind.ULTIMATE_TENSILE, StrengthKind.PLY_DIRECTIONAL)
    is_anisotropic = kind is StrengthKind.PLY_DIRECTIONAL
    allows_von_mises_shear = kind is StrengthKind.YIELD

    disclosure = directional_disclosure
    if is_anisotropic and disclosure is None:
        if catalog_entry is not None and catalog_entry[2] is not None:
            disclosure = catalog_entry[2]
        else:
            disclosure = _GENERIC_ANISOTROPIC_DISCLOSURE

    honesty_label = BRITTLE_ANISOTROPIC_MODEL_LABEL if (is_brittle or is_anisotropic) else SIMPLIFIED_MODEL_LABEL

    caveats: list[str] = []
    if kind is StrengthKind.PLY_DIRECTIONAL:
        caveats.append(
            "Material.yield_strength는 항복 강도가 아니라 이방성 적층의 기준 축(0°) 인장 파단 강도이며, "
            "방향별 저감과 노치/산포 저감을 함께 공개해야 한다."
        )
        caveats.append(
            "연성 금속용 von Mises 전단비(0.577 * Sy)는 이방성·취성 복합재에 적용할 수 없으며, "
            "면내 전단 강도가 별도로 주어지지 않으면 전단 임계 계산을 거부한다."
        )
    elif kind is StrengthKind.ULTIMATE_TENSILE:
        caveats.append(
            "Material.yield_strength는 항복 강도가 아니라 취성 극한 인장 파단 강도(항복점 없음)이다."
        )
        caveats.append(
            "연성 금속용 von Mises 전단비(0.577 * Sy)는 취성 재료에 적용할 수 없다."
        )
    if basis is StrengthBasis.TYPICAL:
        caveats.append("강도 기준이 대표값(typical)이므로 보증된 최소값이 아니다.")
    elif basis is StrengthBasis.SPECIFIED_MINIMUM:
        caveats.append("강도 기준이 규격 최소값(specified_minimum)이므로 대표값 기준 재료와 직접 비교할 수 없다.")
    else:
        caveats.append("출처에 강도 기준(typical/minimum)이 명시되지 않아 보수적 해석이 필요하다.")

    return MaterialStrengthProfile(
        material_id=material.id,
        strength_kind=kind,
        strength_basis=basis,
        is_brittle=is_brittle,
        is_anisotropic=is_anisotropic,
        allows_von_mises_shear=allows_von_mises_shear,
        directional_disclosure=disclosure,
        honesty_label=honesty_label,
        basis_label=_BASIS_LABEL_KO[basis],
        kind_label=_KIND_LABEL_KO[kind],
        caveats=tuple(caveats),
    )


def check_strength_comparability(
    profile_a: MaterialStrengthProfile,
    profile_b: MaterialStrengthProfile,
) -> BasisComparisonResult:
    """Check whether two materials' catalog strength scalars are directly comparable.

    Direct comparison requires:
    1. Both materials share the same `StrengthKind` (e.g. not comparing yield vs fracture).
    2. Both materials share the same known `StrengthBasis` (neither `UNSTATED`, and not `TYPICAL` vs `SPECIFIED_MINIMUM`).
    3. Neither material is anisotropic (`PLY_DIRECTIONAL` scalar cannot be ranked as an isotropic scalar).
    """
    reasons: list[str] = []
    if profile_a.strength_kind is not profile_b.strength_kind:
        reasons.append(
            f"strength_kind mismatch: {profile_a.material_id} is {profile_a.strength_kind.value}, "
            f"{profile_b.material_id} is {profile_b.strength_kind.value}"
        )
    if profile_a.strength_basis is StrengthBasis.UNSTATED or profile_b.strength_basis is StrengthBasis.UNSTATED:
        reasons.append(
            f"unstated strength basis: {profile_a.material_id}={profile_a.strength_basis.value}, "
            f"{profile_b.material_id}={profile_b.strength_basis.value}"
        )
    elif profile_a.strength_basis is not profile_b.strength_basis:
        reasons.append(
            f"strength_basis mismatch: {profile_a.material_id} is {profile_a.strength_basis.value}, "
            f"{profile_b.material_id} is {profile_b.strength_basis.value}"
        )
    if profile_a.is_anisotropic or profile_b.is_anisotropic:
        aniso = [p.material_id for p in (profile_a, profile_b) if p.is_anisotropic]
        reasons.append(f"anisotropic material(s) {aniso} cannot be ranked by a single scalar strength")

    return BasisComparisonResult(
        material_a=profile_a.material_id,
        material_b=profile_b.material_id,
        comparable=len(reasons) == 0,
        reasons=tuple(reasons),
    )


def assess_brittle_anisotropic_threshold(
    material: Material,
    area_m2: float,
    mode: StrengthLoadMode | str = StrengthLoadMode.TENSION,
    *,
    direction: LoadDirection | str | None = None,
    shear_planes: int = 1,
    apply_knockdowns: bool = True,
    profile: MaterialStrengthProfile | None = None,
) -> ConservativeBreakAssessment:
    """Compute a conservative break threshold [N] with explicit brittle/anisotropic strength semantics.

    Rules
    -----
    - `area_m2` must be a finite positive float [m^2].
    - `mode`: `"tension"` or `"shear"`. `shear_planes` in `{1, 2}` (`2` only for `"shear"`).
    - For `StrengthKind.YIELD` (ductile isotropic):
      - `direction` defaults to `LoadDirection.ISOTROPIC`.
      - `TENSION`: `P = S * A`.
      - `SHEAR`: `V = shear_planes * 0.577 * S * A`.
      - `model_label`: `"단순화 모델"`.
    - For `StrengthKind.ULTIMATE_TENSILE` (brittle isotropic, no yield point):
      - `SHEAR` is rejected (`AnisotropicStrengthError`) because ductile `0.577 * Sy` does not apply.
      - `TENSION`: applies optional knockdowns if provided on `profile.directional_disclosure`, otherwise raw UTS.
      - `model_label`: `"단순화 모델: 이방성/취성 재료"`.
    - For `StrengthKind.PLY_DIRECTIONAL` (anisotropic composite such as CFRP woven laminate):
      - `direction` defaults to `LoadDirection.UNKNOWN` (most conservative: minimum directional ratio).
      - `LoadDirection.ISOTROPIC` is rejected because CFRP is not isotropic.
      - `SHEAR` is rejected unless `directional_disclosure.in_plane_shear_ratio` is explicitly supplied with provenance;
        ductile `0.577 * Sy` is NEVER applied.
      - `TENSION`: `S_eff = S_0 * directional_ratio * knockdown_product`, `P = S_eff * A`.
      - `model_label`: `"단순화 모델: 이방성/취성 재료"`.
    """
    if isinstance(area_m2, bool) or not isinstance(area_m2, (int, float)) or not (math.isfinite(area_m2) and area_m2 > 0.0):
        raise AnisotropicStrengthError(f"area_m2 must be a positive finite float, got {area_m2!r}")
    area = float(area_m2)

    try:
        load_mode = StrengthLoadMode(mode)
    except ValueError:
        raise AnisotropicStrengthError(
            f"mode must be one of {[m.value for m in StrengthLoadMode]}, got {mode!r}"
        ) from None

    if shear_planes not in (1, 2):
        raise AnisotropicStrengthError(f"shear_planes must be 1 or 2, got {shear_planes!r}")
    if load_mode is StrengthLoadMode.TENSION and shear_planes != 1:
        raise AnisotropicStrengthError("shear_planes applies to shear mode only")

    resolved = profile if profile is not None else resolve_strength_profile(material)
    if resolved.material_id != material.id:
        raise AnisotropicStrengthError(
            f"profile.material_id {resolved.material_id!r} does not match material.id {material.id!r}"
        )

    # Resolve direction default & validate against isotropy
    if direction is None:
        resolved_dir = LoadDirection.UNKNOWN if resolved.is_anisotropic else LoadDirection.ISOTROPIC
    else:
        try:
            resolved_dir = LoadDirection(direction)
        except ValueError:
            raise AnisotropicStrengthError(
                f"direction must be one of {[d.value for d in LoadDirection]}, got {direction!r}"
            ) from None

    if resolved.is_anisotropic and resolved_dir is LoadDirection.ISOTROPIC:
        raise AnisotropicStrengthError(
            f"material {material.id!r} is anisotropic ({resolved.strength_kind.value}); "
            "LoadDirection.ISOTROPIC is invalid — use warp_0, fill_90, off_axis_45, or unknown"
        )
    if not resolved.is_anisotropic and resolved_dir is not LoadDirection.ISOTROPIC:
        raise AnisotropicStrengthError(
            f"material {material.id!r} is isotropic ({resolved.strength_kind.value}); "
            f"directional loading {resolved_dir.value!r} applies only to anisotropic materials"
        )

    raw_s = material.yield_strength.value
    disclosure = resolved.directional_disclosure
    knockdowns_applied: tuple[KnockdownFactor, ...] = ()
    kd_product = 1.0

    if load_mode is StrengthLoadMode.SHEAR:
        if resolved.allows_von_mises_shear:
            dir_ratio = 1.0
            eff_s = SHEAR_YIELD_RATIO * raw_s
            load_n = shear_planes * eff_s * area
            formula = f"V = {shear_planes}*{SHEAR_YIELD_RATIO}*Sy*A"
            locator = (
                "Beer et al., Mechanics of Materials 7th ed., Sec. 1.2B, Eqs. (1.9)-(1.10); "
                "Shigley 9th ed., Sec. 5-5, Eq. (5-21)"
            )
        elif (
            resolved.is_anisotropic
            and disclosure is not None
            and disclosure.in_plane_shear_ratio is not None
        ):
            dir_ratio = disclosure.in_plane_shear_ratio
            if apply_knockdowns and disclosure.knockdowns:
                knockdowns_applied = disclosure.knockdowns
                kd_product = disclosure.combined_knockdown
            eff_s = raw_s * dir_ratio * kd_product
            load_n = shear_planes * eff_s * area
            formula = f"V = {shear_planes}*S_0*{dir_ratio:.4g}*{kd_product:.4g}*A"
            locator = disclosure.source.locator or DOC_PATH
        else:
            raise AnisotropicStrengthError(
                f"material {material.id!r} has strength_kind={resolved.strength_kind.value!r} "
                "(brittle/anisotropic, no yield point): ductile von Mises shear (0.577 Sy) is inadmissible "
                "and no in-plane shear strength ratio is disclosed"
            )
    else:
        # TENSION
        if resolved.is_anisotropic:
            assert disclosure is not None  # enforced by MaterialStrengthProfile validator
            dir_ratio = disclosure.directional_ratio(resolved_dir)
            if apply_knockdowns and disclosure.knockdowns:
                knockdowns_applied = disclosure.knockdowns
                kd_product = disclosure.combined_knockdown
        else:
            dir_ratio = 1.0
            if apply_knockdowns and disclosure is not None and disclosure.knockdowns:
                knockdowns_applied = disclosure.knockdowns
                kd_product = disclosure.combined_knockdown

        eff_s = raw_s * dir_ratio * kd_product
        load_n = eff_s * area
        if resolved.is_anisotropic or kd_product < 1.0:
            formula = f"P = S_0 * {dir_ratio:.4g} * {kd_product:.4g} * A"
        else:
            formula = "P = S * A"
        locator = (
            disclosure.source.locator
            if (disclosure is not None and disclosure.source.locator)
            else "Beer et al., Mechanics of Materials 7th ed., Sec. 1.2A, Eq. (1.5)"
        )

    if not (math.isfinite(load_n) and load_n > 0.0):
        raise AnisotropicStrengthError(
            f"computed threshold for {material.id!r} (S_eff={eff_s!r} Pa, A={area!r} m^2) is not positive finite"
        )

    model_label = resolved.honesty_label
    kd_summary = (
        ", ".join(f"{kd.name}={kd.factor:.3g}({kd.badge.value})" for kd in knockdowns_applied)
        if knockdowns_applied
        else "none"
    )
    ref = (
        f"{model_label} (not FEM): {formula}, material={material.id}, "
        f"kind={resolved.strength_kind.value}, basis={resolved.strength_basis.value}, "
        f"direction={resolved_dir.value}, S_raw={raw_s:.6g} Pa, dir_ratio={dir_ratio:.4g}, "
        f"knockdowns=[{kd_summary}], S_eff={eff_s:.6g} Pa, A={area:.6g} m^2. See {DOC_PATH}"
    )

    quantity = BreakThreshold(
        value=load_n,
        unit=Unit.N,
        badge=Badge.ESTIMATE,
        source=Source(ref=ref, locator=locator[:200]),
    )

    labels_list: list[str] = [
        model_label,
        resolved.kind_label,
        resolved.basis_label,
        _DIRECTION_LABEL_KO[resolved_dir],
    ]
    if knockdowns_applied:
        kd_names = ", ".join(f"{kd.name}({kd.factor:.2f})" for kd in knockdowns_applied)
        labels_list.append(f"보수적 저감 계수 적용(×{kd_product:.3f}): {kd_names}")
    elif resolved.is_anisotropic:
        labels_list.append("저감 계수 미적용(공칭 대표값 기반 — 설계 보증치 아님)")
    labels_list.append(_NO_COMPARE_LABEL_KO)

    assumptions = (
        _BRITTLE_ANISOTROPIC_ASSUMPTIONS
        if resolved.requires_brittle_anisotropic_label
        else _DUCTILE_ASSUMPTIONS
    )

    return ConservativeBreakAssessment(
        quantity=quantity,
        material_id=material.id,
        profile=resolved,
        mode=load_mode,
        direction=resolved_dir,
        area_m2=area,
        raw_strength_pa=raw_s,
        directional_ratio=dir_ratio,
        knockdown_product=kd_product,
        effective_strength_pa=eff_s,
        shear_planes=shear_planes if load_mode is StrengthLoadMode.SHEAR else 1,
        model_label=model_label,
        labels=tuple(labels_list),
        assumptions=assumptions,
        knockdowns_applied=knockdowns_applied,
    )
