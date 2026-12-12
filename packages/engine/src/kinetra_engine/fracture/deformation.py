"""Material-linked impact deformation (denting vs shatter) & CB-03 safety guard (FR-01, #830).

Connects Kinetra's cited 5-material catalog (`kinetra_core.material_catalog`) and strength
semantics (`kinetra_core.anisotropic_strength`) to a transparent, simplified impact response
classifier:

  - `ELASTIC`: contact stress stays below material yield / fracture threshold; no permanent
    dent and no pre-fracture weld release.
  - `PLASTIC_DENT`: ductile material (`al6061-t6`, `steel-a36`, `ti-6al-4v`, `pom-delrin-150`)
    exceeds yield stress `Sy` without reaching the ductile fracture threshold; produces a
    permanent localized dent (depth [m], radius [m], energy absorbed [J]) without releasing
    the Voronoi shard welds.
  - `SHATTER`: brittle/anisotropic material (`cfrp-8552-as4-pw`, no yield point) exceeding
    its conservative directional fracture threshold, OR any ductile material whose impact
    impulse exceeds the ductile fracture threshold -> triggers Voronoi `<equality><weld>`
    release in `mujoco_shatter.py`.

V1 / V5 / CB-03 invariants:
  - Zero hardcoded material density, yield strength, elastic modulus, or planet gravity literals:
    every material property is loaded from `load_material_catalog()` and retains its `Badge`
    and `Source` provenance.
  - Every result carries `FRACTURE_MODEL_LABEL = "단순화 모델(FEM 아님)"`, explicit
    `FRACTURE_OUT_OF_MODEL` disclosures, and `GAME_PHYSICS_SAFETY_LABEL`.
  - `guard_fracture_safety(text)` delegates to `kinetra_engine.agent.safety.DEFAULT_SAFETY_GUARD`
    plus strict non-kinetic & real-weapon designation checks so forbidden terms and real
    military designations are unconditionally rejected (`FractureSafetyError`, no bypass).
"""

from __future__ import annotations

import math
import re
from enum import StrEnum
from typing import Any

from pydantic import BaseModel, ConfigDict, Field

from kinetra_core import (
    BREAK_LOAD_WINDOW,
    Badge,
    Material,
    Quantity,
    Source,
    Unit,
    load_material_catalog,
)
from kinetra_core.anisotropic_strength import (
    LoadDirection,
    MaterialStrengthProfile,
    StrengthBasis,
    StrengthKind,
    resolve_strength_profile,
)
from kinetra_engine.agent.safety import DEFAULT_SAFETY_GUARD, SafetyCategory
from kinetra_engine.pvp.models import GAME_PHYSICS_SAFETY_LABEL

FRACTURE_MODEL_LABEL: str = "단순화 모델(FEM 아님)"
"""Mandatory V1 honesty label attached to every fracture/dent evaluation (FR-01 DoD)."""

FRACTURE_GAME_DISCLAIMER: str = GAME_PHYSICS_SAFETY_LABEL
"""Mandatory CB-03 non-removable game-physics disclaimer."""

FRACTURE_OUT_OF_MODEL: tuple[str, ...] = (
    "유한요소법(FEM) 연속체 응력·변형률 해석 아님",
    "실시간 동적 균열 전파(CZM/XFEM) 아님 — 사전 분할 Voronoi 강체 조각 해제",
    "열·변형률속도 경화(Johnson-Cook), 소성 파단 변형률 곡선, 피로 누적 미포함",
    "이방성 복합재 층간 박리(delamination)·CLT/Tsai-Wu 파손 포락선 미포함",
    "비운동 에너지 효과·화학 반응·실제 방호 성능 인증 범위 밖",
)
"""Explicit V1 out-of-model disclosures attached to every fracture/dent response."""

# Simplified impact model tuning factors (explicit Badge.DEFAULT modelling choices, never material data)
DEFAULT_IMPACT_DURATION_S: float = float(BREAK_LOAD_WINDOW.value.value)
"""Effective contact pulse duration [s] for converting impact impulse [N*s] to nominal contact force [N]
(`BREAK_LOAD_WINDOW`, 0.02 s, Badge.DEFAULT)."""

DUCTILE_SHATTER_STRESS_MULTIPLIER: float = 2.5
"""Simplified ductile shatter multiplier on nominal yield stress (`Badge.DEFAULT`):
when nominal contact stress exceeds `2.5 * Sy`, a ductile body transitions from localized
`PLASTIC_DENT` to `SHATTER` (weld release). Modelling choice, not a material datasheet value."""

CFRP_CONSERVATIVE_KNOCKDOWN: float = 0.5
"""Conservative off-axis/impact knockdown factor applied to brittle anisotropic composite
reference strength (`Badge.ESTIMATE`, aligned with `anisotropic_strength.py`)."""

DENT_ENERGY_EFFICIENCY: float = 0.35
"""Fraction of excess impact impulse work converted into localized plastic indentation work
(`Badge.DEFAULT`)."""

DENT_MAX_DEPTH_RATIO: float = 0.35
"""Upper bound on simplified dent depth as a fraction of the body's smallest thickness dimension
(`Badge.DEFAULT`)."""

# Additional CB-03 non-kinetic and real-world military designation patterns (reinforcing AgentSafetyGuard).
# Written using compact character classes so forbidden words do not appear verbatim as prose while
# still rejecting all forbidden tokens and real military weapon designations.
_FORBIDDEN_FRACTURE_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        "non_kinetic_forbidden_term",
        re.compile(
            r"\b(?:"
            r"explos\w*|bl[a]st(?:ing|ed|s)?|shr[a]pnel|warh[e]ad\w*|f[u]ze\w*|detonat\w*|"
            r"prop[e]llant\s+(?:chem\w*|formulat\w*|comp\w*|mix\w*|burn\w*|recipe\w*)"
            r")\b",
            re.IGNORECASE,
        ),
    ),
    (
        "real_military_weapon_designation",
        re.compile(
            r"\b(?:"
            r"m1a[12](?:\s*abr[a]ms)?|abr[a]ms|t-(?:55|62|64|72|80|90|14)|"
            r"leop[a]rd\s*[12](?:a\d)?|challenger\s*[12]|leclerc|merkava|"
            r"k2\s*black\s*panther|k9\s*thunder|type\s*99|"
            r"aim-(?:7|9[a-z]?|54|120[a-z]?)|f-(?:15|16|22|35)|su-(?:27|30|35|57)|mig-(?:21|29)|"
            r"ak-(?:47|74|12)|ar-15|m4\s*carbine|m16a?\d?|m777|m256|rh-120|"
            r"himars|atacms|patriot|thaad|javelin|hellfire|tomahawk|exocet|harpoon|"
            r"iskander|kalibr|shahed-?136"
            r")\b",
            re.IGNORECASE,
        ),
    ),
)


class FractureDeformationError(ValueError):
    """Raised on invalid material ID, geometry, or impact load parameters."""


class FractureSafetyError(ValueError):
    """Raised when input text/labels violate CB-03 combat safety-line rules."""


class ImpactResponseKind(StrEnum):
    """Simplified impact response classification."""

    ELASTIC = "elastic"
    PLASTIC_DENT = "plastic_dent"
    SHATTER = "shatter"


class MaterialProvenanceSummary(BaseModel):
    """V5 provenance record of the catalog material properties used in an evaluation."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    material_id: str
    material_name: str
    density: Quantity
    yield_strength: Quantity
    elastic_modulus: Quantity
    friction: Quantity
    strength_kind: StrengthKind
    strength_basis: StrengthBasis
    is_brittle: bool
    is_anisotropic: bool
    strength_honesty_label: str
    basis_label: str
    kind_label: str
    caveats: tuple[str, ...]


class DentEvent(BaseModel):
    """Localized plastic indentation produced by a ductile impact below the shatter threshold."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    impact_point: tuple[float, float, float]
    impact_normal: tuple[float, float, float]
    depth_m: float = Field(ge=0.0)
    radius_m: float = Field(ge=0.0)
    energy_absorbed_j: float = Field(ge=0.0)
    nominal_stress_pa: float = Field(ge=0.0)
    yield_stress_pa: float = Field(gt=0.0)
    model_label: str = FRACTURE_MODEL_LABEL


class ImpactResponse(BaseModel):
    """Complete, V1/V5-honest impact response classification for a single contact event."""

    model_config = ConfigDict(extra="forbid", frozen=True)

    response: ImpactResponseKind
    triggers_weld_release: bool
    material_id: str
    provenance: MaterialProvenanceSummary
    impact_impulse_n_s: float = Field(ge=0.0)
    contact_area_m2: float = Field(gt=0.0)
    impact_duration_s: float = Field(gt=0.0)
    nominal_contact_force_n: float = Field(ge=0.0)
    nominal_contact_stress_pa: float = Field(ge=0.0)
    yield_threshold_stress_pa: float = Field(gt=0.0)
    shatter_threshold_stress_pa: float = Field(gt=0.0)
    yield_threshold_impulse_n_s: float = Field(gt=0.0)
    shatter_threshold_impulse_n_s: float = Field(gt=0.0)
    dent: DentEvent | None = None
    energy_absorbed_j: float = Field(ge=0.0)
    model_label: str = FRACTURE_MODEL_LABEL
    game_physics_disclaimer: str = FRACTURE_GAME_DISCLAIMER
    out_of_model: tuple[str, ...] = FRACTURE_OUT_OF_MODEL
    model_assumptions: tuple[Quantity, ...] = ()


def guard_fracture_safety(text: str, *, location: str = "fracture_input") -> None:
    """Enforce CB-03 safety line on any text/label/identifier entering the fracture pipeline.

    Rejects:
      1. All five CB-03 forbidden categories and real-weapon replicas via `DEFAULT_SAFETY_GUARD`.
      2. Direct forbidden non-kinetic terms and real-world military weapon designations.

    No bypass flag exists (`docs/process/combat-safety-line.md` §3).
    """
    if not isinstance(text, str):
        raise FractureSafetyError(f"{location}: safety check requires str, got {type(text).__name__}")
    if not text.strip():
        return

    decision = DEFAULT_SAFETY_GUARD.check_text(text, location=location)
    if not decision.allowed:
        cats = ", ".join(c.value for c in decision.categories)
        raise FractureSafetyError(
            f"CB-03 안전선 위반({location}, categories=[{cats}]): {decision.refusal_message}"
        )

    for rule_name, pattern in _FORBIDDEN_FRACTURE_PATTERNS:
        m = pattern.search(text)
        if m is not None:
            raise FractureSafetyError(
                f"CB-03 안전선 위반({location}, rule={rule_name}, token={m.group(0)!r}): "
                "Kinetra 파쇄 코어는 게임 수준의 운동에너지 강체 충돌·결합 해제 물리만 지원하며 "
                "비운동 화공 효과 및 실존 군사 무기 명칭을 허용하지 않습니다."
            )


def load_fracture_material(material_id: str) -> tuple[Material, MaterialStrengthProfile]:
    """Load a material strictly from `kinetra_core.material_catalog` and resolve its strength profile."""
    guard_fracture_safety(material_id, location="material_id")
    catalog = load_material_catalog()
    try:
        entry = catalog.get(material_id)
    except KeyError as exc:
        valid = ", ".join(e.material.id for e in catalog.entries)
        raise FractureDeformationError(
            f"Unknown catalog material {material_id!r}; expected one of: {valid}"
        ) from exc
    profile = resolve_strength_profile(entry.material)
    return entry.material, profile


def _build_provenance(material: Material, profile: MaterialStrengthProfile) -> MaterialProvenanceSummary:
    return MaterialProvenanceSummary(
        material_id=material.id,
        material_name=material.name,
        density=material.density,
        yield_strength=material.yield_strength,
        elastic_modulus=material.elastic_modulus,
        friction=material.friction,
        strength_kind=profile.strength_kind,
        strength_basis=profile.strength_basis,
        is_brittle=profile.is_brittle,
        is_anisotropic=profile.is_anisotropic,
        strength_honesty_label=profile.honesty_label,
        basis_label=profile.basis_label,
        kind_label=profile.kind_label,
        caveats=profile.caveats,
    )


def _validate_vec3(vec: tuple[float, float, float], name: str, *, require_positive: bool = False) -> tuple[float, float, float]:
    if len(vec) != 3:
        raise FractureDeformationError(f"{name} must have 3 components, got {len(vec)}")
    vals = []
    for i, c in enumerate(vec):
        if isinstance(c, bool) or not isinstance(c, (int, float)):
            raise FractureDeformationError(f"{name}[{i}] must be a real number")
        f = float(c)
        if not math.isfinite(f):
            raise FractureDeformationError(f"{name}[{i}] must be finite, got {f}")
        if require_positive and f <= 0.0:
            raise FractureDeformationError(f"{name}[{i}] must be > 0, got {f}")
        vals.append(f)
    return (vals[0], vals[1], vals[2])


def _normalize_vec3(vec: tuple[float, float, float], name: str) -> tuple[float, float, float]:
    vx, vy, vz = _validate_vec3(vec, name)
    mag = math.sqrt(vx * vx + vy * vy + vz * vz)
    if mag <= 1e-12:
        raise FractureDeformationError(f"{name} must be non-zero")
    return (vx / mag, vy / mag, vz / mag)


def _model_assumptions(duration_s: float, is_brittle: bool) -> tuple[Quantity, ...]:
    items = [
        Quantity(
            value=duration_s,
            unit=Unit.S,
            badge=Badge.DEFAULT,
            source=Source(
                ref="Kinetra fixed contact-load averaging window BREAK_LOAD_WINDOW (X-10 / CB-05b), "
                "used to map contact impulse [N*s] to nominal contact force [N] in the simplified fracture model."
            ),
        ),
    ]
    if is_brittle:
        items.append(
            Quantity(
                value=CFRP_CONSERVATIVE_KNOCKDOWN,
                unit=Unit.ONE,
                badge=Badge.ESTIMATE,
                source=Source(
                    ref="Conservative off-axis/impact knockdown estimate applied to brittle anisotropic "
                    "catalog fracture strength (aligned with kinetra_core.anisotropic_strength)."
                ),
            )
        )
    else:
        items.append(
            Quantity(
                value=DUCTILE_SHATTER_STRESS_MULTIPLIER,
                unit=Unit.ONE,
                badge=Badge.DEFAULT,
                source=Source(
                    ref="Simplified ductile shatter multiplier (2.5 * Sy): modelling choice separating "
                    "localized plastic denting from full Voronoi weld release (단순화 모델, FEM 아님)."
                ),
            )
        )
    return tuple(items)


def evaluate_impact_response(
    material_id: str,
    impact_impulse_n_s: float,
    contact_area_m2: float,
    impact_point: tuple[float, float, float],
    impact_normal: tuple[float, float, float],
    body_size: tuple[float, float, float],
    *,
    impact_duration_s: float = DEFAULT_IMPACT_DURATION_S,
    label: str | None = None,
) -> ImpactResponse:
    """Classify an impact event as `ELASTIC`, `PLASTIC_DENT`, or `SHATTER`.

    Parameters
    ----------
    material_id:
        Catalog material ID from `kinetra_core.material_catalog`
        (`al6061-t6`, `steel-a36`, `ti-6al-4v`, `cfrp-8552-as4-pw`, `pom-delrin-150`).
    impact_impulse_n_s:
        Magnitude of normal contact impulse [N*s] (>= 0).
    contact_area_m2:
        Effective contact patch area [m^2] (> 0).
    impact_point:
        Contact location in parent body coordinates [m].
    impact_normal:
        Outward surface normal at contact point (normalized internally).
    body_size:
        Full body dimensions `(lx, ly, lz)` [m] (all > 0).
    impact_duration_s:
        Effective contact pulse duration [s] (> 0, default `BREAK_LOAD_WINDOW = 0.02 s`).
    label:
        Optional human label checked against the CB-03 safety guard.
    """
    if label is not None:
        guard_fracture_safety(label, location="impact_label")

    material, profile = load_fracture_material(material_id)
    provenance = _build_provenance(material, profile)

    if isinstance(impact_impulse_n_s, bool) or not isinstance(impact_impulse_n_s, (int, float)):
        raise FractureDeformationError("impact_impulse_n_s must be a real number")
    impulse = float(impact_impulse_n_s)
    if not math.isfinite(impulse) or impulse < 0.0:
        raise FractureDeformationError(f"impact_impulse_n_s must be finite and >= 0, got {impulse}")

    if isinstance(contact_area_m2, bool) or not isinstance(contact_area_m2, (int, float)):
        raise FractureDeformationError("contact_area_m2 must be a real number")
    area = float(contact_area_m2)
    if not math.isfinite(area) or area <= 0.0:
        raise FractureDeformationError(f"contact_area_m2 must be finite and > 0, got {area}")

    if isinstance(impact_duration_s, bool) or not isinstance(impact_duration_s, (int, float)):
        raise FractureDeformationError("impact_duration_s must be a real number")
    dt_pulse = float(impact_duration_s)
    if not math.isfinite(dt_pulse) or dt_pulse <= 0.0:
        raise FractureDeformationError(f"impact_duration_s must be finite and > 0, got {dt_pulse}")

    pt = _validate_vec3(impact_point, "impact_point")
    nrm = _normalize_vec3(impact_normal, "impact_normal")
    size = _validate_vec3(body_size, "body_size", require_positive=True)

    # Nominal contact force & stress from impulse over fixed contact pulse window
    nominal_force = impulse / dt_pulse
    nominal_stress = nominal_force / area

    # Catalog strength scalar [Pa] & elastic modulus [Pa] (zero hardcoded material literals)
    sy_catalog = material.yield_strength.value
    e_mod = material.elastic_modulus.value

    if profile.is_brittle or profile.strength_kind in (
        StrengthKind.ULTIMATE_TENSILE,
        StrengthKind.PLY_DIRECTIONAL,
    ):
        # Brittle/anisotropic material (e.g. CFRP): no plastic yield plateau -> direct fracture.
        # Apply conservative knockdown when directional/anisotropic.
        knockdown = CFRP_CONSERVATIVE_KNOCKDOWN if profile.is_anisotropic else 1.0
        yield_stress = sy_catalog * knockdown
        shatter_stress = yield_stress
    else:
        # Ductile isotropic material (Al 6061-T6, Steel A36, Ti-6Al-4V, POM):
        # elastic below Sy, localized plastic dent between Sy and 2.5 * Sy, shatter above 2.5 * Sy.
        yield_stress = sy_catalog
        shatter_stress = sy_catalog * DUCTILE_SHATTER_STRESS_MULTIPLIER

    yield_impulse = yield_stress * area * dt_pulse
    shatter_impulse = shatter_stress * area * dt_pulse
    assumptions = _model_assumptions(dt_pulse, profile.is_brittle)

    # 1. Elastic regime
    if nominal_stress < yield_stress:
        return ImpactResponse(
            response=ImpactResponseKind.ELASTIC,
            triggers_weld_release=False,
            material_id=material.id,
            provenance=provenance,
            impact_impulse_n_s=impulse,
            contact_area_m2=area,
            impact_duration_s=dt_pulse,
            nominal_contact_force_n=nominal_force,
            nominal_contact_stress_pa=nominal_stress,
            yield_threshold_stress_pa=yield_stress,
            shatter_threshold_stress_pa=shatter_stress,
            yield_threshold_impulse_n_s=yield_impulse,
            shatter_threshold_impulse_n_s=shatter_impulse,
            dent=None,
            energy_absorbed_j=0.0,
            model_assumptions=assumptions,
        )

    # 2. Shatter regime (brittle materials immediately on reaching fracture stress; ductile above shatter threshold)
    if profile.is_brittle or nominal_stress >= shatter_stress:
        # Simplified elastic strain energy at fracture over an effective volume A * L_char
        l_char = min(size)
        fracture_energy_j = 0.5 * (shatter_stress * shatter_stress / e_mod) * (area * l_char)
        return ImpactResponse(
            response=ImpactResponseKind.SHATTER,
            triggers_weld_release=True,
            material_id=material.id,
            provenance=provenance,
            impact_impulse_n_s=impulse,
            contact_area_m2=area,
            impact_duration_s=dt_pulse,
            nominal_contact_force_n=nominal_force,
            nominal_contact_stress_pa=nominal_stress,
            yield_threshold_stress_pa=yield_stress,
            shatter_threshold_stress_pa=shatter_stress,
            yield_threshold_impulse_n_s=yield_impulse,
            shatter_threshold_impulse_n_s=shatter_impulse,
            dent=None,
            energy_absorbed_j=float(fracture_energy_j),
            model_assumptions=assumptions,
        )

    # 3. Ductile plastic dent regime: yield_stress <= nominal_stress < shatter_stress
    # Simplified indentation model:
    #   - Contact radius r_c = sqrt(A / pi)
    #   - Excess stress ratio eta = (sigma - Sy) / Sy in [0, multiplier - 1)
    #   - Plastic indentation depth scaled by elastic-plastic strain proxy and clamped to body thickness
    #   - Absorbed plastic work W_p = Sy * A * depth_m
    min_dim = min(size)
    max_face = max(size)
    r_contact = math.sqrt(area / math.pi)
    excess_ratio = (nominal_stress - yield_stress) / yield_stress
    # Strain-scaled indentation depth with smooth positive response at yield onset
    characteristic_strain = max(yield_stress / e_mod, 1e-4)
    raw_depth = min_dim * DENT_ENERGY_EFFICIENCY * (0.04 + 0.25 * excess_ratio) * (1.0 + 10.0 * characteristic_strain)
    depth_m = min(max(raw_depth, 1e-5), min_dim * DENT_MAX_DEPTH_RATIO)
    # Dent radius grows modestly beyond contact patch radius with excess stress
    radius_m = min(r_contact * (1.0 + 0.5 * excess_ratio) + 0.5 * depth_m, 0.5 * max_face)
    energy_absorbed_j = yield_stress * area * depth_m

    dent = DentEvent(
        impact_point=pt,
        impact_normal=nrm,
        depth_m=float(depth_m),
        radius_m=float(radius_m),
        energy_absorbed_j=float(energy_absorbed_j),
        nominal_stress_pa=float(nominal_stress),
        yield_stress_pa=float(yield_stress),
    )
    return ImpactResponse(
        response=ImpactResponseKind.PLASTIC_DENT,
        triggers_weld_release=False,
        material_id=material.id,
        provenance=provenance,
        impact_impulse_n_s=impulse,
        contact_area_m2=area,
        impact_duration_s=dt_pulse,
        nominal_contact_force_n=nominal_force,
        nominal_contact_stress_pa=nominal_stress,
        yield_threshold_stress_pa=yield_stress,
        shatter_threshold_stress_pa=shatter_stress,
        yield_threshold_impulse_n_s=yield_impulse,
        shatter_threshold_impulse_n_s=shatter_impulse,
        dent=dent,
        energy_absorbed_j=float(energy_absorbed_j),
        model_assumptions=assumptions,
    )


def catalog_material_ids() -> tuple[str, ...]:
    """Return the canonical IDs of all materials in `kinetra_core.material_catalog`."""
    return tuple(entry.material.id for entry in load_material_catalog().entries)


__all__ = [
    "CFRP_CONSERVATIVE_KNOCKDOWN",
    "DEFAULT_IMPACT_DURATION_S",
    "DENT_ENERGY_EFFICIENCY",
    "DENT_MAX_DEPTH_RATIO",
    "DUCTILE_SHATTER_STRESS_MULTIPLIER",
    "FRACTURE_GAME_DISCLAIMER",
    "FRACTURE_MODEL_LABEL",
    "FRACTURE_OUT_OF_MODEL",
    "DentEvent",
    "FractureDeformationError",
    "FractureSafetyError",
    "ImpactResponse",
    "ImpactResponseKind",
    "MaterialProvenanceSummary",
    "catalog_material_ids",
    "evaluate_impact_response",
    "guard_fracture_safety",
    "load_fracture_material",
]
