"""Tests for brittle and anisotropic material strength semantics (issue #481, B-07 carry-over).

Run with:
    uv run pytest packages/core/tests/test_anisotropic_strength.py -q
"""

from __future__ import annotations

import math

import pytest
from pydantic import ValidationError

from kinetra_core import (
    Badge,
    BreakThreshold,
    Density,
    ElasticModulus,
    Friction,
    Joint,
    JointKind,
    Material,
    Source,
    Unit,
    YieldStrength,
    load_material_catalog,
)
from kinetra_core.anisotropic_strength import (
    BRITTLE_ANISOTROPIC_MODEL_LABEL,
    CFRP_8552_AS4_PW_DISCLOSURE,
    SHEAR_YIELD_RATIO,
    SIMPLIFIED_MODEL_LABEL,
    AnisotropicStrengthError,
    DirectionalStrengthDisclosure,
    KnockdownFactor,
    LoadDirection,
    MaterialStrengthProfile,
    StrengthBasis,
    StrengthKind,
    StrengthLoadMode,
    assess_brittle_anisotropic_threshold,
    check_strength_comparability,
    infer_strength_basis,
    infer_strength_kind,
    resolve_strength_profile,
)

TEST_SRC = Source(ref="test #481: synthetic material property for unit test")


def _catalog_material(material_id: str) -> Material:
    return load_material_catalog().get(material_id).material


def _custom_material(material_id: str, name: str, strength_pa: float, ref: str) -> Material:
    return Material(
        id=material_id,
        name=name,
        density=Density(value=2500.0, unit=Unit.KG_PER_M3, badge=Badge.DECLARED, source=TEST_SRC),
        yield_strength=YieldStrength(
            value=strength_pa,
            unit=Unit.PA,
            badge=Badge.DECLARED,
            source=Source(ref=ref),
        ),
        elastic_modulus=ElasticModulus(value=7.0e10, unit=Unit.PA, badge=Badge.DECLARED, source=TEST_SRC),
        friction=Friction(value=0.3, unit=Unit.ONE, badge=Badge.DECLARED, source=TEST_SRC),
    )


# --- StrengthKind & StrengthBasis classification on S1 catalog -----------------------------------------------


@pytest.mark.parametrize(
    "material_id, expected_kind, expected_basis, is_brittle, is_anisotropic, allows_shear",
    [
        ("al6061-t6", StrengthKind.YIELD, StrengthBasis.TYPICAL, False, False, True),
        ("steel-a36", StrengthKind.YIELD, StrengthBasis.SPECIFIED_MINIMUM, False, False, True),
        ("cfrp-8552-as4-pw", StrengthKind.PLY_DIRECTIONAL, StrengthBasis.TYPICAL, True, True, False),
        ("ti-6al-4v", StrengthKind.YIELD, StrengthBasis.SPECIFIED_MINIMUM, False, False, True),
        ("pom-delrin-150", StrengthKind.YIELD, StrengthBasis.TYPICAL, False, False, True),
    ],
)
def test_s1_catalog_strength_profiles_are_explicit_and_honest(
    material_id: str,
    expected_kind: StrengthKind,
    expected_basis: StrengthBasis,
    is_brittle: bool,
    is_anisotropic: bool,
    allows_shear: bool,
):
    mat = _catalog_material(material_id)
    assert infer_strength_kind(mat) is expected_kind
    assert infer_strength_basis(mat.yield_strength) is expected_basis

    profile = resolve_strength_profile(mat)
    assert profile.material_id == material_id
    assert profile.strength_kind is expected_kind
    assert profile.strength_basis is expected_basis
    assert profile.is_brittle is is_brittle
    assert profile.is_anisotropic is is_anisotropic
    assert profile.allows_von_mises_shear is allows_shear

    if is_brittle or is_anisotropic:
        assert profile.honesty_label == BRITTLE_ANISOTROPIC_MODEL_LABEL == "단순화 모델: 이방성/취성 재료"
        assert profile.requires_brittle_anisotropic_label is True
    else:
        assert profile.honesty_label == SIMPLIFIED_MODEL_LABEL == "단순화 모델"
        assert profile.requires_brittle_anisotropic_label is False


def test_cfrp_profile_carries_woven_laminate_disclosure_and_knockdowns():
    cfrp = _catalog_material("cfrp-8552-as4-pw")
    profile = resolve_strength_profile(cfrp)

    assert profile.directional_disclosure == CFRP_8552_AS4_PW_DISCLOSURE
    disc = profile.directional_disclosure
    assert disc is not None
    assert disc.warp_0_ratio == pytest.approx(1.0)
    assert disc.fill_90_ratio == pytest.approx(793.0 / 828.0, rel=1e-12)
    assert disc.off_axis_45_ratio == pytest.approx(0.25)
    assert disc.in_plane_shear_ratio is None
    assert disc.badge is Badge.ESTIMATE
    assert disc.source.url and disc.source.url.startswith("https://")
    assert disc.unidirectional_note and "2207 MPa" in disc.unidirectional_note and "81 MPa" in disc.unidirectional_note

    # Disclosed knockdown factors each carry V5 provenance and combine multiplicatively
    assert len(disc.knockdowns) == 2
    assert {kd.name for kd in disc.knockdowns} == {"typical_to_conservative_scatter", "notched_joint_and_bvid"}
    for kd in disc.knockdowns:
        assert 0.0 < kd.factor <= 1.0
        assert kd.badge is Badge.ESTIMATE
        assert kd.source.ref.strip()
        assert kd.reason.strip()
    assert disc.combined_knockdown == pytest.approx(0.80 * 0.65, rel=1e-12)


# --- Custom brittle isotropic (ultimate_tensile) & custom anisotropic inference ------------------------------


def test_custom_brittle_isotropic_material_inferred_as_ultimate_tensile():
    ceramic = _custom_material(
        "alumina-995",
        "Alumina 99.5% ceramic",
        2.6e8,
        "CoorsTek datasheet; Basis: TYPICAL. Ceramic has no yield point; ultimate tensile brittle fracture strength.",
    )
    profile = resolve_strength_profile(ceramic)
    assert profile.strength_kind is StrengthKind.ULTIMATE_TENSILE
    assert profile.strength_basis is StrengthBasis.TYPICAL
    assert profile.is_brittle is True
    assert profile.is_anisotropic is False
    assert profile.allows_von_mises_shear is False
    assert profile.honesty_label == BRITTLE_ANISOTROPIC_MODEL_LABEL


def test_custom_anisotropic_material_gets_conservative_fallback_disclosure():
    gfrp = _custom_material(
        "gfrp-e-glass",
        "E-Glass epoxy woven laminate",
        4.0e8,
        "Vendor sheet; Basis: TYPICAL. Plain-weave laminate, no yield point, 0 deg fracture strength.",
    )
    profile = resolve_strength_profile(gfrp)
    assert profile.strength_kind is StrengthKind.PLY_DIRECTIONAL
    assert profile.is_brittle is True
    assert profile.is_anisotropic is True
    assert profile.allows_von_mises_shear is False
    assert profile.directional_disclosure is not None
    assert profile.directional_disclosure.badge is Badge.ESTIMATE
    assert profile.honesty_label == BRITTLE_ANISOTROPIC_MODEL_LABEL


def test_unstated_basis_is_detected_honestly():
    mat = _custom_material("custom-alloy", "Custom Alloy", 3.0e8, "Internal test sheet without basis note")
    profile = resolve_strength_profile(mat)
    assert profile.strength_kind is StrengthKind.YIELD
    assert profile.strength_basis is StrengthBasis.UNSTATED
    assert "명시되지 않음" in profile.basis_label


# --- Profile invariant validation ----------------------------------------------------------------------------


def test_profile_rejects_contradictory_flags():
    with pytest.raises(ValidationError, match="cannot be marked brittle"):
        MaterialStrengthProfile(
            material_id="bad",
            strength_kind=StrengthKind.YIELD,
            strength_basis=StrengthBasis.TYPICAL,
            is_brittle=True,
            is_anisotropic=False,
            allows_von_mises_shear=True,
            honesty_label=SIMPLIFIED_MODEL_LABEL,
            basis_label="b",
            kind_label="k",
        )

    with pytest.raises(ValidationError, match="must not allow ductile von Mises shear"):
        MaterialStrengthProfile(
            material_id="bad",
            strength_kind=StrengthKind.ULTIMATE_TENSILE,
            strength_basis=StrengthBasis.TYPICAL,
            is_brittle=True,
            is_anisotropic=False,
            allows_von_mises_shear=True,
            honesty_label=BRITTLE_ANISOTROPIC_MODEL_LABEL,
            basis_label="b",
            kind_label="k",
        )

    with pytest.raises(ValidationError, match="requires a directional_disclosure"):
        MaterialStrengthProfile(
            material_id="bad",
            strength_kind=StrengthKind.PLY_DIRECTIONAL,
            strength_basis=StrengthBasis.TYPICAL,
            is_brittle=True,
            is_anisotropic=True,
            allows_von_mises_shear=False,
            directional_disclosure=None,
            honesty_label=BRITTLE_ANISOTROPIC_MODEL_LABEL,
            basis_label="b",
            kind_label="k",
        )


# --- Cross-material comparability guard ----------------------------------------------------------------------


def test_comparability_blocks_mixed_basis_and_anisotropic_materials():
    al = resolve_strength_profile(_catalog_material("al6061-t6"))
    steel = resolve_strength_profile(_catalog_material("steel-a36"))
    ti = resolve_strength_profile(_catalog_material("ti-6al-4v"))
    pom = resolve_strength_profile(_catalog_material("pom-delrin-150"))
    cfrp = resolve_strength_profile(_catalog_material("cfrp-8552-as4-pw"))

    # Mixed basis: 6061-T6 (typical) vs A36 (specified_minimum) -> NOT comparable
    cmp_al_steel = check_strength_comparability(al, steel)
    assert cmp_al_steel.comparable is False
    assert any("strength_basis mismatch" in r for r in cmp_al_steel.reasons)

    # Same basis & ductile isotropic: A36 vs Ti-6Al-4V (both yield + specified_minimum) -> comparable
    cmp_steel_ti = check_strength_comparability(steel, ti)
    assert cmp_steel_ti.comparable is True
    assert cmp_steel_ti.reasons == ()

    # Same basis & ductile isotropic: 6061-T6 vs POM (both yield + typical) -> comparable
    cmp_al_pom = check_strength_comparability(al, pom)
    assert cmp_al_pom.comparable is True

    # CFRP vs anything (even same TYPICAL basis 6061-T6 or itself) -> NOT comparable as a single scalar
    cmp_cfrp_al = check_strength_comparability(cfrp, al)
    assert cmp_cfrp_al.comparable is False
    assert any("strength_kind mismatch" in r for r in cmp_cfrp_al.reasons)
    assert any("anisotropic" in r for r in cmp_cfrp_al.reasons)

    cmp_cfrp_self = check_strength_comparability(cfrp, cfrp)
    assert cmp_cfrp_self.comparable is False
    assert any("anisotropic" in r for r in cmp_cfrp_self.reasons)

    # Unstated basis -> NOT comparable
    unstated = resolve_strength_profile(
        _custom_material("u1", "Unstated Metal", 2.0e8, "no basis note")
    )
    cmp_unstated = check_strength_comparability(unstated, al)
    assert cmp_unstated.comparable is False
    assert any("unstated strength basis" in r for r in cmp_unstated.reasons)


# --- Conservative break threshold calculation ----------------------------------------------------------------


def test_cfrp_conservative_tension_defaults_to_unknown_direction_and_knockdowns():
    cfrp = _catalog_material("cfrp-8552-as4-pw")
    area = 0.030 * 0.002  # 6.0e-5 m^2 (30 x 2 mm strip)

    res = assess_brittle_anisotropic_threshold(cfrp, area)

    expected_dir_ratio = 0.25  # conservative min(1.0, 793/828, 0.25)
    expected_kd = 0.80 * 0.65  # 0.52
    expected_s_eff = 828e6 * expected_dir_ratio * expected_kd
    expected_load = expected_s_eff * area

    assert res.direction is LoadDirection.UNKNOWN
    assert res.mode is StrengthLoadMode.TENSION
    assert res.directional_ratio == pytest.approx(expected_dir_ratio, rel=1e-12)
    assert res.knockdown_product == pytest.approx(expected_kd, rel=1e-12)
    assert res.effective_strength_pa == pytest.approx(expected_s_eff, rel=1e-12)
    assert res.value == pytest.approx(expected_load, rel=1e-12)
    assert res.model_label == "단순화 모델: 이방성/취성 재료"
    assert "단순화 모델: 이방성/취성 재료" in res.labels
    assert "단순화 모델: 이방성/취성 재료" in res.quantity.source.ref
    assert res.quantity.badge is Badge.ESTIMATE
    assert res.quantity.unit is Unit.N
    assert isinstance(res.quantity, BreakThreshold)

    # Plugs directly into Joint.break_threshold
    joint = Joint(
        id="cfrp-joint",
        kind=JointKind.FIXED,
        a={"instance": "wing", "snap_point": "root"},
        b={"instance": "fuselage", "snap_point": "mount"},
        break_threshold=res.quantity,
    )
    assert joint.break_threshold.value == pytest.approx(expected_load, rel=1e-12)


@pytest.mark.parametrize(
    "direction, expected_ratio",
    [
        (LoadDirection.WARP_0, 1.0),
        (LoadDirection.FILL_90, 793.0 / 828.0),
        (LoadDirection.OFF_AXIS_45, 0.25),
        (LoadDirection.UNKNOWN, 0.25),
    ],
)
def test_cfrp_directional_ordering_and_unreduced_disclosure(direction: LoadDirection, expected_ratio: float):
    cfrp = _catalog_material("cfrp-8552-as4-pw")
    area = 1.0e-4

    with_kd = assess_brittle_anisotropic_threshold(cfrp, area, direction=direction, apply_knockdowns=True)
    no_kd = assess_brittle_anisotropic_threshold(cfrp, area, direction=direction, apply_knockdowns=False)

    assert with_kd.directional_ratio == pytest.approx(expected_ratio, rel=1e-12)
    assert no_kd.directional_ratio == pytest.approx(expected_ratio, rel=1e-12)
    assert no_kd.knockdown_product == pytest.approx(1.0)
    assert with_kd.value == pytest.approx(no_kd.value * 0.52, rel=1e-12)
    assert no_kd.value == pytest.approx(828e6 * expected_ratio * area, rel=1e-12)
    assert any("저감 계수 적용" in lbl for lbl in with_kd.labels)
    assert any("저감 계수 미적용" in lbl for lbl in no_kd.labels)
    assert with_kd.model_label == no_kd.model_label == BRITTLE_ANISOTROPIC_MODEL_LABEL


def test_cfrp_rejects_von_mises_shear_and_isotropic_direction():
    cfrp = _catalog_material("cfrp-8552-as4-pw")
    with pytest.raises(AnisotropicStrengthError, match="von Mises shear"):
        assess_brittle_anisotropic_threshold(cfrp, 1.0e-4, mode=StrengthLoadMode.SHEAR)

    with pytest.raises(AnisotropicStrengthError, match="ISOTROPIC is invalid"):
        assess_brittle_anisotropic_threshold(cfrp, 1.0e-4, direction=LoadDirection.ISOTROPIC)


def test_anisotropic_shear_succeeds_only_when_explicit_in_plane_shear_ratio_is_disclosed():
    cfrp = _catalog_material("cfrp-8552-as4-pw")
    disc_with_shear = CFRP_8552_AS4_PW_DISCLOSURE.model_copy(
        update={
            "in_plane_shear_ratio": 0.10,  # illustrative 82.8 MPa in-plane shear
            "source": Source(
                ref="Test laminate disclosure with explicit in-plane shear ratio 0.10",
                locator="test fixture",
            ),
        }
    )
    prof = resolve_strength_profile(cfrp, directional_disclosure=disc_with_shear)
    area = 1.0e-4
    res = assess_brittle_anisotropic_threshold(
        cfrp,
        area,
        mode=StrengthLoadMode.SHEAR,
        direction=LoadDirection.OFF_AXIS_45,
        shear_planes=2,
        profile=prof,
    )
    expected = 2 * (828e6 * 0.10 * 0.52) * area
    assert res.value == pytest.approx(expected, rel=1e-12)
    assert res.shear_planes == 2
    assert res.model_label == BRITTLE_ANISOTROPIC_MODEL_LABEL


def test_brittle_isotropic_tension_and_shear_rejection():
    glass = _custom_material(
        "borosilicate-glass",
        "Borosilicate glass",
        6.0e7,
        "Datasheet; Basis: TYPICAL. Brittle glass has no yield point; ultimate tensile strength at fracture.",
    )
    res = assess_brittle_anisotropic_threshold(glass, 1.0e-4, mode=StrengthLoadMode.TENSION)
    assert res.profile.strength_kind is StrengthKind.ULTIMATE_TENSILE
    assert res.direction is LoadDirection.ISOTROPIC
    assert res.value == pytest.approx(6.0e7 * 1.0e-4, rel=1e-12)
    assert res.model_label == BRITTLE_ANISOTROPIC_MODEL_LABEL
    assert BRITTLE_ANISOTROPIC_MODEL_LABEL in res.labels

    with pytest.raises(AnisotropicStrengthError, match="von Mises shear"):
        assess_brittle_anisotropic_threshold(glass, 1.0e-4, mode=StrengthLoadMode.SHEAR)


def test_ductile_isotropic_materials_match_x04a_hand_calculations():
    # A36 pin d=10mm single shear: A = pi * 0.005^2, V = 0.577 * 248.2e6 * A = 11 247.80 N
    a36 = _catalog_material("steel-a36")
    area_pin = math.pi * 0.005**2
    r_shear = assess_brittle_anisotropic_threshold(a36, area_pin, mode=StrengthLoadMode.SHEAR, shear_planes=1)
    assert r_shear.value == pytest.approx(SHEAR_YIELD_RATIO * 248.2e6 * area_pin, rel=1e-12)
    assert r_shear.value == pytest.approx(11247.80, rel=1e-6)
    assert r_shear.model_label == SIMPLIFIED_MODEL_LABEL
    assert r_shear.direction is LoadDirection.ISOTROPIC

    # 6061-T6 bar 20x5 mm tension: P = 276e6 * 1e-4 = 27 600 N
    al = _catalog_material("al6061-t6")
    r_tension = assess_brittle_anisotropic_threshold(al, 1.0e-4, mode="tension")
    assert r_tension.value == pytest.approx(27600.0, rel=1e-12)
    assert r_tension.model_label == SIMPLIFIED_MODEL_LABEL

    # Ti-6Al-4V double shear: V = 2 * 0.577 * 828e6 * A
    ti = _catalog_material("ti-6al-4v")
    area_tube = math.pi / 4.0 * (0.008**2 - 0.004**2)
    r_ti = assess_brittle_anisotropic_threshold(ti, area_tube, mode="shear", shear_planes=2)
    assert r_ti.value == pytest.approx(36021.95, rel=1e-6)

    # Isotropic material rejects laminate directional flags
    with pytest.raises(AnisotropicStrengthError, match="applies only to anisotropic"):
        assess_brittle_anisotropic_threshold(al, 1.0e-4, direction=LoadDirection.WARP_0)


# --- Input validation edge cases -----------------------------------------------------------------------------


@pytest.mark.parametrize("bad_area", [0.0, -1e-4, float("nan"), float("inf"), True, "1e-4"])
def test_rejects_invalid_area(bad_area):
    al = _catalog_material("al6061-t6")
    with pytest.raises(AnisotropicStrengthError, match="positive finite"):
        assess_brittle_anisotropic_threshold(al, bad_area)


def test_rejects_invalid_mode_direction_shear_planes_and_profile_mismatch():
    al = _catalog_material("al6061-t6")
    steel_profile = resolve_strength_profile(_catalog_material("steel-a36"))

    with pytest.raises(AnisotropicStrengthError, match="mode must be one of"):
        assess_brittle_anisotropic_threshold(al, 1e-4, mode="bending")

    with pytest.raises(AnisotropicStrengthError, match="direction must be one of"):
        assess_brittle_anisotropic_threshold(al, 1e-4, direction="diagonal")

    with pytest.raises(AnisotropicStrengthError, match="shear_planes"):
        assess_brittle_anisotropic_threshold(al, 1e-4, mode="shear", shear_planes=3)

    with pytest.raises(AnisotropicStrengthError, match="shear mode only"):
        assess_brittle_anisotropic_threshold(al, 1e-4, mode="tension", shear_planes=2)

    with pytest.raises(AnisotropicStrengthError, match="does not match"):
        assess_brittle_anisotropic_threshold(al, 1e-4, profile=steel_profile)


def test_knockdown_factor_rejects_out_of_range_values():
    with pytest.raises(ValidationError):
        KnockdownFactor(name="bad", factor=1.2, reason="cannot exceed 1", badge=Badge.ESTIMATE, source=TEST_SRC)
    with pytest.raises(ValidationError):
        KnockdownFactor(name="bad", factor=0.0, reason="must be positive", badge=Badge.ESTIMATE, source=TEST_SRC)
