"""T-02: Manga thought-experiment L0 necessary-condition screen tests."""

from __future__ import annotations

import math

import pytest
from kinetra_core import Badge, Unit, load_body, load_material_catalog
from pydantic import ValidationError

from kinetra_judge import (
    BENCHMARK_PROVENANCE_LABEL,
    CONTACT_AREA_KEY,
    MANGA_L0_SCREEN_LABEL,
    OUT_OF_MODEL_NOTICE,
    OUT_OF_MODEL_SCREEN_LABEL,
    PLANET_DATA_LABEL,
    RELEASE_STROKE_KEY,
    UNIFORM_GRAVITY_LABEL,
    AreaQuantity,
    CheckStatus,
    ComparisonBenchmark,
    MangaBenchmarks,
    MangaSceneInput,
    MangaScreenDisposition,
    screen_manga_scene,
)

DECLARED_SRC = {
    "ref": "user prompt: person throws a compact car 30 m",
    "declared_by": "test-user",
}
CITED_CAR_SRC = {
    "ref": "EPA Automotive Trends Report 2024, accessed 2026-12-08",
    "locator": "Table 2.1 compact sedan curb weight",
    "url": "https://www.epa.gov/automotive-trends",
}
CITED_HUMAN_POWER_SRC = {
    "ref": "Margaria et al., Measurement of muscular power (anaerobic) in man, J Appl Physiol 1966, accessed 2026-12-08",
    "locator": "Table 1 peak short-burst anaerobic mechanical power",
    "url": "https://journals.physiology.org/doi/abs/10.1152/jappl.1966.21.5.1662",
}
CITED_HUMAN_FORCE_SRC = {
    "ref": "NASA-STD-3001 Vol 2 Rev D Human Integration Design Handbook, accessed 2026-12-08",
    "locator": "Section 4.9 static lifting strength percentile bounds",
    "url": "https://www.nasa.gov/reference/nasa-std-3001/",
}
ESTIMATE_SRC = {
    "ref": "estimated release motion duration from athletic shot-put kinematics",
    "locator": "T-02 test fixture",
}


def qty(value: float, unit: str, badge: str = "declared", source: dict | None = None) -> dict:
    return {
        "value": value,
        "unit": unit,
        "badge": badge,
        "source": source if source is not None else DECLARED_SRC,
    }


def car_throw_scene(
    *,
    planet: str = "earth",
    distance: float = 30.0,
    height: float = 1.5,
    duration: float | None = 0.4,
    launch_angle: float | None = math.pi / 4,
    loads: dict | None = None,
    assumptions: list[dict] | None = None,
    out_of_model_flags: list[dict] | None = None,
) -> MangaSceneInput:
    kin: dict = {
        "horizontal_distance": qty(distance, "m"),
        "height": qty(height, "m", "estimate", ESTIMATE_SRC),
    }
    if duration is not None:
        kin["duration"] = qty(duration, "s", "estimate", ESTIMATE_SRC)
    if launch_angle is not None:
        kin["launch_angle"] = qty(launch_angle, "rad", "default", {"ref": "45 deg launch elevation"})

    payload = {
        "id": "car-throw-30m",
        "title": "사람이 자동차를 30 m 던지기",
        "planet": planet,
        "actors": [
            {
                "id": "thrower",
                "name": "인간 마네킹",
                "role": "performer",
                "mass": qty(75.0, "kg", "estimate", ESTIMATE_SRC),
                "characteristic_length": qty(1.75, "m", "estimate", ESTIMATE_SRC),
            },
            {
                "id": "compact-car",
                "name": "소형 승용차",
                "role": "projectile",
                "mass": qty(1300.0, "kg", "cite", CITED_CAR_SRC),
                "characteristic_length": qty(4.3, "m", "cite", CITED_CAR_SRC),
            },
        ],
        "claim": {
            "summary": "사람이 정지한 소형 자동차를 맨손으로 30 m 던진다",
            "scene_kind": "throw",
            "subject_actor": "thrower",
            "target_actor": "compact-car",
            "kinematics": kin,
            "loads": loads if loads is not None else {},
        },
        "assumptions": {"assumptions": assumptions if assumptions is not None else []},
        "out_of_model_flags": out_of_model_flags if out_of_model_flags is not None else [],
    }
    return MangaSceneInput.model_validate(payload)


def test_car_throw_hand_calculations_against_body_constants_and_benchmarks():
    """Verify exact ballistic energy, power, impulse, ground friction, reaction force, and steel stress."""
    body = load_body("earth")
    g = body.gravity.value
    mu_nom = body.ground_friction.value.value
    mu_fav = body.ground_friction.distribution.high
    steel_yield = load_material_catalog().get("steel-a36").material.yield_strength.value

    scene = car_throw_scene(
        planet="earth",
        distance=30.0,
        height=1.5,
        duration=0.4,
        launch_angle=math.pi / 4,
    )
    benchmarks = MangaBenchmarks(
        power=ComparisonBenchmark(
            id="human-peak-power",
            name="성인 단시간 최대 근육 출력",
            kind="power",
            limit=qty(2000.0, "W", "cite", CITED_HUMAN_POWER_SRC),
        ),
        force=ComparisonBenchmark(
            id="human-peak-force",
            name="인간 정적 들기 힘 기준",
            kind="force",
            limit=qty(3000.0, "N", "cite", CITED_HUMAN_FORCE_SRC),
        ),
        material_id="steel-a36",
        contact_area=AreaQuantity.model_validate(qty(0.0002, "m^2", "estimate", ESTIMATE_SRC)),
    )

    screen = screen_manga_scene(scene, benchmarks)
    # V1: L0 analytical screen NEVER issues a final L2 verdict
    assert screen.verdict is None
    assert screen.is_verdict is False
    assert screen.disposition is MangaScreenDisposition.L0_WARNING
    assert screen.has_out_of_model is False
    assert screen.simulatable_rigid_body is True
    assert MANGA_L0_SCREEN_LABEL in screen.labels
    assert UNIFORM_GRAVITY_LABEL in screen.labels
    assert PLANET_DATA_LABEL in screen.labels
    assert BENCHMARK_PROVENANCE_LABEL in screen.labels

    # Hand-calculated vacuum ballistic speed for theta=pi/4, R=30 m, h0=1.5 m:
    # v^2 = g * R^2 / (2 * cos^2(theta) * (R * tan(theta) + h0)) = g * 900 / 31.5
    m_car = 1300.0
    m_person = 75.0
    t = 0.4
    theta = math.pi / 4
    v_sq = g * 30.0**2 / (2.0 * math.cos(theta) ** 2 * (30.0 * math.tan(theta) + 1.5))
    v = math.sqrt(v_sq)
    e_expected = 0.5 * m_car * v_sq
    p_expected = e_expected / t
    j_expected = m_car * v
    vx = v * math.cos(theta)
    vz = v * math.sin(theta)
    px = m_car * vx
    pz = m_car * vz
    normal_imp = (m_person + m_car) * g * t + pz
    f_expected = math.hypot(m_car * vx / t, m_car * vz / t + m_car * g)
    sigma_expected = f_expected / 0.0002

    c_energy = screen.check("energy")
    assert c_energy.status is CheckStatus.WARNING
    assert c_energy.unit == "J"
    assert c_energy.required == pytest.approx(e_expected, rel=1e-12)
    assert c_energy.available == pytest.approx(2000.0 * t, rel=1e-12)
    assert c_energy.benchmark_badge is Badge.CITE

    c_power = screen.check("power")
    assert c_power.status is CheckStatus.WARNING
    assert c_power.unit == "W"
    assert c_power.required == pytest.approx(p_expected, rel=1e-12)
    assert c_power.available == pytest.approx(2000.0, rel=1e-12)

    c_imp = screen.check("impulse_momentum")
    assert c_imp.status is CheckStatus.WARNING
    assert c_imp.unit == "N*s"
    assert c_imp.required == pytest.approx(j_expected, rel=1e-12)
    assert c_imp.available == pytest.approx(3000.0 * t, rel=1e-12)

    c_fric = screen.check("reaction_friction")
    # Nominal mu_nom * normal_imp (~11.7 kN*s) < px (~15.4 kN*s), while favourable mu_fav * normal_imp (~16.2 kN*s) >= px
    assert c_fric.nominal_available is not None and c_fric.required > c_fric.nominal_available
    assert c_fric.status is CheckStatus.PASSED
    assert c_fric.unit == "N*s"
    assert c_fric.required == pytest.approx(px, rel=1e-12)
    assert c_fric.available == pytest.approx(mu_fav * normal_imp, rel=1e-12)
    assert c_fric.nominal_available == pytest.approx(mu_nom * normal_imp, rel=1e-12)
    assert c_fric.favorable == {"ground_friction": mu_fav}

    # Shallow horizontal launch (theta=15 deg, duration=0.1 s) exceeds even favourable ground friction
    shallow_scene = car_throw_scene(
        planet="earth",
        distance=30.0,
        height=1.5,
        duration=0.1,
        launch_angle=math.radians(15.0),
    )
    shallow_fric = screen_manga_scene(shallow_scene).check("reaction_friction")
    assert shallow_fric.status is CheckStatus.WARNING
    assert shallow_fric.required is not None and shallow_fric.available is not None
    assert shallow_fric.required > shallow_fric.available

    c_force = screen.check("reaction_force")
    assert c_force.status is CheckStatus.WARNING
    assert c_force.unit == "N"
    assert c_force.required == pytest.approx(f_expected, rel=1e-12)
    assert c_force.available == pytest.approx(3000.0, rel=1e-12)

    c_stress = screen.check("structural_stress")
    assert c_stress.status is CheckStatus.WARNING  # ~70 kN / 2e-4 m^2 = 350 MPa > 248.2 MPa (A36 yield)
    assert c_stress.unit == "Pa"
    assert c_stress.required == pytest.approx(sigma_expected, rel=1e-12)
    assert c_stress.available == pytest.approx(steel_yield, rel=1e-12)
    assert c_stress.benchmark_id == "material.steel-a36.yield_strength"
    assert c_stress.benchmark_badge is Badge.CITE


def test_planet_scaling_uses_data_bodies_across_earth_mars_moon():
    """Required ballistic energy scales strictly with planet gravity from data/bodies."""
    energies = {}
    for planet in ("earth", "mars", "moon"):
        scene = car_throw_scene(planet=planet, distance=20.0, height=0.0, duration=0.5, launch_angle=None)
        screen = screen_manga_scene(scene)
        body = load_body(planet)
        # For flat ground (h0=0) optimal angle: v_min^2 = g * R, E_min = 0.5 * m * g * R
        expected_e = 0.5 * 1300.0 * body.gravity.value * 20.0
        assert screen.check("energy").required == pytest.approx(expected_e, rel=1e-12)
        energies[planet] = screen.check("energy").required

    assert energies["earth"] > energies["mars"] > energies["moon"]
    assert energies["earth"] / energies["moon"] == pytest.approx(
        load_body("earth").gravity.value / load_body("moon").gravity.value, rel=1e-12
    )


def test_no_fabricated_benchmarks_without_provenance():
    """DoD: without sourced comparison benchmarks, checks stay NOT_APPLICABLE with [확인 필요]."""
    scene = car_throw_scene(planet="earth", distance=30.0, height=1.5, duration=None)
    screen = screen_manga_scene(scene)
    assert screen.verdict is None
    assert screen.is_verdict is False
    assert screen.disposition is MangaScreenDisposition.L0_UNBOUNDED

    c_energy = screen.check("energy")
    assert c_energy.status is CheckStatus.NOT_APPLICABLE
    assert c_energy.required is not None and c_energy.required > 0.0
    assert c_energy.available is None
    assert "[확인 필요]" in c_energy.reason

    c_imp = screen.check("impulse_momentum")
    assert c_imp.status is CheckStatus.NOT_APPLICABLE
    assert c_imp.required is not None and c_imp.required > 0.0
    assert c_imp.available is None
    assert "[확인 필요]" in c_imp.reason

    # Without duration, reaction_friction and power cannot be bounded either
    assert screen.check("power").status is CheckStatus.NOT_APPLICABLE
    assert screen.check("reaction_friction").status is CheckStatus.NOT_APPLICABLE
    assert screen.check("reaction_force").status is CheckStatus.NOT_APPLICABLE
    assert screen.check("structural_stress").status is CheckStatus.NOT_APPLICABLE
    assert "[확인 필요]" in screen.check("structural_stress").reason or "반력" in screen.check("structural_stress").reason


def test_strict_cited_only_excludes_declared_or_estimated_benchmarks():
    """In strict_cited_only mode, non-cited benchmarks are not applied to pass/warn decisions."""
    scene = car_throw_scene(
        planet="earth",
        distance=10.0,
        height=0.0,
        duration=0.5,
        loads={"power": qty(1000.0, "W", "declared", DECLARED_SRC)},
    )
    bm = MangaBenchmarks(
        energy=ComparisonBenchmark(
            id="rough-energy",
            name="추정 에너지 기준",
            kind="energy",
            limit=qty(500.0, "J", "estimate", ESTIMATE_SRC),
        ),
    )

    # Default mode allows V5-badged estimates/declarations but flags them with [확인 필요] labels
    default_screen = screen_manga_scene(scene, bm, strict_cited_only=False)
    assert default_screen.check("energy").status is CheckStatus.WARNING
    assert default_screen.check("power").status is CheckStatus.WARNING
    assert any("[확인 필요]" in label for label in default_screen.labels)

    # Strict cited-only mode refuses to use non-cited benchmarks for verdicts
    strict_screen = screen_manga_scene(scene, bm, strict_cited_only=True)
    assert strict_screen.check("energy").status is CheckStatus.NOT_APPLICABLE
    assert strict_screen.check("energy").available is None
    assert "[확인 필요]" in strict_screen.check("energy").reason
    assert strict_screen.check("power").status is CheckStatus.NOT_APPLICABLE
    assert strict_screen.check("power").available is None


def test_out_of_model_blocking_flags_never_fabricate_impossibility():
    """Blocking out-of-model scenes (ki, energy beam, transformation) get OUT_OF_MODEL and zero warnings."""
    scene = car_throw_scene(
        planet="earth",
        distance=5000.0,
        height=10.0,
        duration=0.1,
        out_of_model_flags=[
            {
                "kind": "energy_beam",
                "element": "손바닥 에너지파",
                "reason": "질량 없는 에너지 빔은 강체 역학 모델 밖 현상이다",
            }
        ],
    )
    bm = MangaBenchmarks(
        power=ComparisonBenchmark(
            id="human-peak-power",
            name="성인 단시간 최대 근육 출력",
            kind="power",
            limit=qty(2000.0, "W", "cite", CITED_HUMAN_POWER_SRC),
        ),
    )

    screen = screen_manga_scene(scene, bm)
    assert screen.verdict is None
    assert screen.is_verdict is False
    assert screen.disposition is MangaScreenDisposition.OUT_OF_MODEL
    assert screen.has_out_of_model is True
    assert screen.simulatable_rigid_body is False
    assert OUT_OF_MODEL_NOTICE in screen.labels
    assert OUT_OF_MODEL_SCREEN_LABEL in screen.labels
    assert all(c.status is CheckStatus.NOT_APPLICABLE for c in screen.checks)
    assert all(c.required is None and c.available is None for c in screen.checks)


def test_non_blocking_out_of_model_flag_still_screens_rigid_body_part_honestly():
    """Non-rigid destruction note warns via labels while screening the rigid-body trajectory segment."""
    scene = car_throw_scene(
        planet="mars",
        distance=5.0,
        height=1.0,
        duration=0.5,
        out_of_model_flags=[
            {
                "kind": "non_rigid_destruction",
                "element": "착지 지점 암반 파쇄",
                "reason": "착지 파편화는 모델 밖이지만 투사체 궤적 구간은 강체로 검사 가능하다",
            }
        ],
    )
    screen = screen_manga_scene(scene)
    assert screen.verdict is None
    assert screen.disposition is not MangaScreenDisposition.OUT_OF_MODEL
    assert screen.has_out_of_model is True
    assert screen.simulatable_rigid_body is True
    assert OUT_OF_MODEL_NOTICE in screen.labels
    assert screen.check("energy").required is not None


def test_leap_impact_and_lift_scene_kinds_and_favorable_assumptions():
    """Test LEAP, IMPACT, and LIFT scenes including favourable-end assumption evaluation."""
    earth_g = load_body("earth").gravity.value
    moon_g = load_body("moon").gravity.value

    # 1. Realistic small vertical leap on Moon: passes generous cited power/force and stress bounds
    leap_scene = MangaSceneInput.model_validate(
        {
            "id": "moon-hop",
            "title": "달에서 가벼운 점프",
            "planet": "moon",
            "actors": [
                {"id": "jumper", "name": "마네킹", "role": "performer", "mass": qty(70.0, "kg", "estimate", ESTIMATE_SRC)}
            ],
            "claim": {
                "summary": "달에서 1 m 높이로 제자리 도약한다",
                "scene_kind": "leap",
                "subject_actor": "jumper",
                "kinematics": {
                    "height": qty(1.0, "m"),
                    "duration": qty(0.4, "s", "estimate", ESTIMATE_SRC),
                },
            },
            "assumptions": {
                "assumptions": [
                    {
                        "key": CONTACT_AREA_KEY,
                        "label": "양발 접지 단면적",
                        "value": qty(0.03, "m^2", "estimate", ESTIMATE_SRC),
                        "distribution": {
                            "kind": "uniform",
                            "low": 0.02,
                            "high": 0.05,
                            "badge": "estimate",
                            "source": ESTIMATE_SRC,
                        },
                        "confidence": "low",
                    },
                    {
                        "key": "air_drag_coeff",
                        "label": "미바인딩 가정",
                        "value": qty(0.8, "1", "estimate", ESTIMATE_SRC),
                        "confidence": "low",
                    },
                ]
            },
        }
    )
    leap_bm = MangaBenchmarks(
        power=ComparisonBenchmark(
            id="human-peak-power",
            name="성인 단시간 최대 근육 출력",
            kind="power",
            limit=qty(2000.0, "W", "cite", CITED_HUMAN_POWER_SRC),
        ),
        force=ComparisonBenchmark(
            id="human-peak-force",
            name="인간 정적 들기 힘 기준",
            kind="force",
            limit=qty(3000.0, "N", "cite", CITED_HUMAN_FORCE_SRC),
        ),
        material_id="al6061-t6",
    )
    leap_screen = screen_manga_scene(leap_scene, leap_bm)
    assert leap_screen.verdict is None
    assert leap_screen.disposition is MangaScreenDisposition.L0_NO_VIOLATION
    assert leap_screen.check("energy").status is CheckStatus.PASSED
    assert leap_screen.check("energy").required == pytest.approx(70.0 * moon_g * 1.0, rel=1e-12)
    assert leap_screen.check("power").status is CheckStatus.PASSED
    assert leap_screen.check("reaction_force").status is CheckStatus.PASSED
    assert leap_screen.check("reaction_friction").status is CheckStatus.NOT_APPLICABLE  # pure vertical jump (vx = 0)
    # Structural stress uses favourable (high) end of contact_area uniform distribution: 0.05 m^2
    c_stress = leap_screen.check("structural_stress")
    assert c_stress.status is CheckStatus.PASSED
    assert c_stress.favorable[CONTACT_AREA_KEY] == pytest.approx(0.05, rel=1e-12)
    assert c_stress.required == pytest.approx(leap_screen.check("reaction_force").required / 0.05, rel=1e-12)
    # Unapplied assumption is honestly labelled; applied contact_area is NOT listed as unapplied
    assert any("미적용: 가정 air_drag_coeff" in label for label in leap_screen.labels)
    assert not any("미적용: 가정 contact_area" in label for label in leap_screen.labels)

    # 2. High-speed wall impact on Earth: stopping_distance gives average impact force and stress
    impact_scene = MangaSceneInput.model_validate(
        {
            "id": "wall-impact",
            "title": "고속 충돌 제동",
            "planet": "earth",
            "actors": [
                {"id": "runner", "name": "마네킹", "role": "performer", "mass": qty(80.0, "kg", "estimate", ESTIMATE_SRC)}
            ],
            "claim": {
                "summary": "50 m/s로 이동하던 물체가 0.05 m 안에서 정지한다",
                "scene_kind": "impact",
                "subject_actor": "runner",
                "kinematics": {
                    "impact_speed": qty(50.0, "m/s"),
                    "stopping_distance": qty(0.05, "m"),
                    "stopping_time": qty(0.002, "s"),
                },
            },
        }
    )
    impact_bm = MangaBenchmarks(
        material_id="pom-delrin-150",
        contact_area=AreaQuantity.model_validate(qty(0.01, "m^2", "estimate", ESTIMATE_SRC)),
    )
    impact_screen = screen_manga_scene(impact_scene, impact_bm)
    assert impact_screen.verdict is None
    # E = 0.5 * 80 * 50^2 = 100,000 J; F_dist = 100,000 / 0.05 = 2,000,000 N; F_time = 80 * 50 / 0.002 = 2,000,000 N
    assert impact_screen.check("energy").required == pytest.approx(100_000.0, rel=1e-12)
    assert impact_screen.check("impulse_momentum").required == pytest.approx(4_000.0, rel=1e-12)
    assert impact_screen.check("reaction_force").required == pytest.approx(2_000_000.0, rel=1e-12)
    # sigma = 2e6 / 0.01 = 200 MPa > 72 MPa (POM Delrin 150 yield strength)
    assert impact_screen.check("structural_stress").status is CheckStatus.WARNING
    assert impact_screen.check("structural_stress").required == pytest.approx(200_000_000.0, rel=1e-12)
    assert impact_screen.check("structural_stress").available == pytest.approx(
        load_material_catalog().get("pom-delrin-150").material.yield_strength.value, rel=1e-12
    )

    # 3. Heavy lift on Earth
    lift_scene = MangaSceneInput.model_validate(
        {
            "id": "boulder-lift",
            "title": "바위 들어 올리기",
            "planet": "earth",
            "actors": [
                {"id": "lifter", "name": "마네킹", "role": "performer", "mass": qty(75.0, "kg", "estimate", ESTIMATE_SRC)},
                {"id": "boulder", "name": "바위", "role": "prop", "mass": qty(500.0, "kg", "estimate", ESTIMATE_SRC)},
            ],
            "claim": {
                "summary": "500 kg 바위를 2 m 들어 올린다",
                "scene_kind": "lift",
                "subject_actor": "lifter",
                "target_actor": "boulder",
                "kinematics": {
                    "height": qty(2.0, "m"),
                    "duration": qty(2.0, "s"),
                },
            },
        }
    )
    lift_bm = MangaBenchmarks(
        force=ComparisonBenchmark(
            id="human-peak-force",
            name="인간 정적 들기 힘 기준",
            kind="force",
            limit=qty(3000.0, "N", "cite", CITED_HUMAN_FORCE_SRC),
        )
    )
    lift_screen = screen_manga_scene(lift_scene, lift_bm)
    assert lift_screen.check("energy").required == pytest.approx(500.0 * earth_g * 2.0, rel=1e-12)
    assert lift_screen.check("reaction_force").required == pytest.approx(500.0 * earth_g, rel=1e-12)
    assert lift_screen.check("reaction_force").status is CheckStatus.WARNING


def test_release_stroke_assumption_and_incomplete_or_invalid_inputs():
    """Favorable high end of `release_stroke` bounds average force; incomplete input returns INCOMPLETE_INPUT."""
    scene = car_throw_scene(
        planet="earth",
        distance=10.0,
        height=0.0,
        duration=None,
        launch_angle=math.pi / 4,
        assumptions=[
            {
                "key": RELEASE_STROKE_KEY,
                "label": "가속 구간 팔 이동 거리",
                "value": qty(1.2, "m", "estimate", ESTIMATE_SRC),
                "distribution": {
                    "kind": "uniform",
                    "low": 0.8,
                    "high": 1.6,
                    "badge": "estimate",
                    "source": ESTIMATE_SRC,
                },
                "confidence": "low",
            }
        ],
    )
    bm = MangaBenchmarks(
        force=ComparisonBenchmark(
            id="human-peak-force",
            name="인간 정적 들기 힘 기준",
            kind="force",
            limit=qty(3000.0, "N", "cite", CITED_HUMAN_FORCE_SRC),
        )
    )
    screen = screen_manga_scene(scene, bm)
    c_force = screen.check("reaction_force")
    expected_e = 0.5 * 1300.0 * load_body("earth").gravity.value * 10.0
    assert c_force.required == pytest.approx(expected_e / 1.6, rel=1e-12)
    assert c_force.favorable == {RELEASE_STROKE_KEY: 1.6}
    assert c_force.status is CheckStatus.WARNING
    assert not any(f"미적용: 가정 {RELEASE_STROKE_KEY}" in label for label in screen.labels)

    # Incomplete input (unknown planet)
    bad_planet_scene = car_throw_scene(planet="jupiter")
    inc_screen = screen_manga_scene(bad_planet_scene)
    assert inc_screen.disposition is MangaScreenDisposition.INCOMPLETE_INPUT
    assert inc_screen.verdict is None
    assert all(c.status is CheckStatus.NOT_APPLICABLE for c in inc_screen.checks)

    # Unknown material_id fails safely to NOT_APPLICABLE with [확인 필요]
    unknown_mat_bm = MangaBenchmarks(
        material_id="adamantium",
        contact_area=AreaQuantity.model_validate(qty(0.01, "m^2", "estimate", ESTIMATE_SRC)),
    )
    um_screen = screen_manga_scene(scene, unknown_mat_bm)
    assert um_screen.check("structural_stress").status is CheckStatus.NOT_APPLICABLE
    assert "[확인 필요]" in um_screen.check("structural_stress").reason


def test_comparison_benchmark_enforces_v5_provenance_and_si_units():
    """ComparisonBenchmark rejects wrong SI units, non-positive limits, and missing/placeholder sources."""
    with pytest.raises(ValidationError, match="requires unit"):
        ComparisonBenchmark(
            id="bad-unit",
            name="잘못된 단위 출력 기준",
            kind="power",
            limit=qty(2000.0, "J", "cite", CITED_HUMAN_POWER_SRC),
        )

    with pytest.raises(ValidationError, match="limit must be > 0"):
        ComparisonBenchmark(
            id="zero-limit",
            name="0 출력 기준",
            kind="power",
            limit=qty(0.0, "W", "cite", CITED_HUMAN_POWER_SRC),
        )

    with pytest.raises(ValidationError, match="placeholder"):
        ComparisonBenchmark(
            id="placeholder-src",
            name="출처 자리표시자",
            kind="power",
            limit=qty(2000.0, "W", "estimate", {"ref": "TBD"}),
        )

    with pytest.raises(ValidationError, match="kind='power'"):
        MangaBenchmarks(
            power=ComparisonBenchmark(
                id="mismatched",
                name="종류 불일치",
                kind="energy",
                limit=qty(1000.0, "J", "cite", CITED_HUMAN_POWER_SRC),
            )
        )
