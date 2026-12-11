"""SP-02 (#804): Space launch vehicle & model-rocket staging, thrust curve, delta-v, and safety-line tests.

    uv run pytest packages/engine/tests/test_space_vehicle.py -q

Verifies:
1. Tsiolkovsky analytic delta-v agreement <= 1e-9 (single-stage scalar, single-stage Vehicle,
   multi-stage Vehicle, thrust-curve stage, and mid-burn fairing jettison).
2. Exact mass conservation: `mass(t) + propellant_burned(t) + jettisoned_mass(t) == mass(0)`
   across ignition, mid-burn, coast, stage separation, fairing jettison, and post-burnout.
3. Per-stage delta-v sum equals total delta-v and matches numerical RK4 integration of `dv/dt = F(t)/m(t)`
   in gravity-free space via `vehicle.force_fn(state)`.
4. Separation event chronological ordering (stage vs fairing, simultaneous timestamps, coast delays).
5. Thrust-curve JSON & RASP `.eng` import validation (missing/placeholder source or missing locator on
   `cite` rejected; bundled synthetic `declared` A/B/C presets load cleanly and lie in their impulse bands).
6. Consistency with #577 `kinetra_judge.thruster_bound` (`tsiolkovsky_delta_v`, `goddard_vertical_height_bound`,
   and `INFEASIBLE_NECESSARY_CONDITION` when requirements exceed sound necessary-condition bounds).
7. V5 badges (`sim|cite|declared|estimate`) on all outputs and zero AST imports from `kinetra_engine.pvp`.
8. CB-03 non-weapon safety-line guard rejects missiles, launchers, warheads, fuzes, real weapons, and
   propellant chemistry in vehicle/stage/fairing/thrust-curve inputs with zero bypass flags.
"""

from __future__ import annotations

import ast
import inspect
import math
from dataclasses import dataclass
from pathlib import Path

import pytest

from kinetra_core import Badge, Quantity, Source, Unit
from kinetra_core.bodies import load_body
from kinetra_engine.space.vehicle import (
    INFEASIBLE_NECESSARY_CONDITION,
    THRUST_CURVES_DIR,
    VEHICLE_ASSUMPTIONS,
    BadgedValue,
    DeltaVReport,
    Fairing,
    SeparationKind,
    SpaceSafetyLineError,
    Stage,
    ThrustCurveTable,
    ThrustCurveValidationError,
    Vehicle,
    check_non_weapon_text,
    check_vehicle_necessary_bound,
    delta_v_tsiolkovsky,
    load_preset_thrust_curve,
    load_thrust_curve_json,
    parse_rasp_eng,
)
from kinetra_judge.thruster_bound import (
    goddard_vertical_height_bound,
    tsiolkovsky_delta_v as judge_tsiolkovsky_delta_v,
)

REPO = Path(__file__).resolve().parents[3]


@dataclass(frozen=True)
class _DummyState:
    """Minimal SP-01 State-contract carrier for testing `vehicle.force_fn(state)`."""

    r: tuple[float, float, float]
    v: tuple[float, float, float]
    m: float
    t: float


def _g0() -> float:
    return load_body("earth").gravity.value


def _two_stage_orbital_vehicle(*, fairing_jettison_s: float | None = 180.0) -> Vehicle:
    s1 = Stage(
        id="booster",
        name="First Stage Booster",
        dry_mass=Quantity(value=25_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test booster dry mass")),
        propellant_mass=Quantity(value=400_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test booster prop")),
        isp_s=Quantity(value=300.0, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-02 test booster Isp")),
        rated_thrust_n=Quantity(value=7_500_000.0, unit=Unit.N, badge=Badge.DECLARED, source=Source(ref="SP-02 test booster thrust")),
        separation_delay_s=2.0,
    )
    s2 = Stage(
        id="upper",
        name="Second Stage",
        dry_mass=Quantity(value=4_500.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test upper dry mass")),
        propellant_mass=Quantity(value=95_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test upper prop")),
        isp_s=Quantity(value=348.0, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-02 test upper Isp")),
        rated_thrust_n=Quantity(value=934_000.0, unit=Unit.N, badge=Badge.DECLARED, source=Source(ref="SP-02 test upper thrust")),
    )
    fairing = (
        None
        if fairing_jettison_s is None
        else Fairing(
            id="payload_fairing",
            name="Composite Fairing",
            mass=Quantity(value=1_900.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test fairing mass")),
            jettison_time_s=Quantity(value=fairing_jettison_s, unit=Unit.S, badge=Badge.DECLARED, source=Source(ref="SP-02 test fairing time")),
        )
    )
    payload = Quantity(value=12_000.0, unit=Unit.KG, badge=Badge.DECLARED, source=Source(ref="SP-02 test payload"))
    return Vehicle(
        id="edu_orbit_vehicle_2s",
        name="Educational Two-Stage Orbit Vehicle",
        stages=(s1, s2),
        fairing=fairing,
        payload_mass=payload,
    )


# ---------------------------------------------------------------------------
# 1. Tsiolkovsky analytic delta-v <= 1e-9 & per-stage sum
# ---------------------------------------------------------------------------


def test_tsiolkovsky_scalar_and_single_stage_exact_to_1e_9():
    g0 = _g0()
    m0, m1, isp = 10_000.0, 2_000.0, 320.0
    expected = isp * g0 * math.log(m0 / m1)

    scalar_dv = delta_v_tsiolkovsky(m0, m1, isp_s=isp)
    assert isinstance(scalar_dv, BadgedValue)
    assert scalar_dv.unit is Unit.M_PER_S
    assert scalar_dv.badge is Badge.DECLARED
    assert abs(scalar_dv.value - expected) <= 1e-9

    # Matches #577 judge tsiolkovsky_delta_v exactly
    judge_dv = judge_tsiolkovsky_delta_v(m0, m1, isp * g0)
    assert abs(scalar_dv.value - judge_dv) <= 1e-9

    # Single-stage Vehicle agrees to <= 1e-9
    s1 = Stage(id="s1", name="Single Stage", dry_mass=2_000.0, propellant_mass=8_000.0, isp_s=isp, rated_thrust_n=150_000.0)
    v = Vehicle(id="sst_demo", name="Single Stage Demo", stages=(s1,))
    rep = delta_v_tsiolkovsky(v)
    assert isinstance(rep, DeltaVReport)
    assert len(rep.stages) == 1
    assert abs(rep.stages[0].delta_v.value - expected) <= 1e-9
    assert abs(rep.total_delta_v.value - expected) <= 1e-9


def test_multistage_per_stage_delta_v_sum_and_midburn_fairing_exact_to_1e_9():
    g0 = _g0()
    # Fairing jettisons mid-burn of stage 2 (stage 1 burn ~156.9 s, sep ~158.9 s, stage 2 burn ~347 s -> ends ~506 s)
    veh = _two_stage_orbital_vehicle(fairing_jettison_s=220.0)
    sched = veh.stage_schedules()
    assert sched[1].ignition_s < 220.0 < sched[1].burnout_s

    # Closed-form hand derivation
    m_payload = 12_000.0
    m_fairing = 1_900.0
    m1_0 = 25_000.0 + 400_000.0 + 4_500.0 + 95_000.0 + m_fairing + m_payload
    m1_1 = m1_0 - 400_000.0
    dv1_exact = (300.0 * g0) * math.log(m1_0 / m1_1)

    m2_0 = 4_500.0 + 95_000.0 + m_fairing + m_payload
    t_local_fairing = 220.0 - sched[1].ignition_s
    mdot2 = 934_000.0 / (348.0 * g0)
    dm2_before = mdot2 * t_local_fairing
    m2_before_fair = m2_0 - dm2_before
    m2_after_fair = m2_before_fair - m_fairing
    m2_1 = 4_500.0 + m_payload
    dv2_exact = (348.0 * g0) * (math.log(m2_0 / m2_before_fair) + math.log(m2_after_fair / m2_1))
    dv_total_exact = dv1_exact + dv2_exact

    rep = delta_v_tsiolkovsky(veh)
    assert isinstance(rep, DeltaVReport)
    assert abs(rep.stages[0].delta_v.value - dv1_exact) <= 1e-9
    assert abs(rep.stages[1].delta_v.value - dv2_exact) <= 1e-9
    per_stage_sum = sum(st.delta_v.value for st in rep.stages)
    assert abs(rep.total_delta_v.value - per_stage_sum) <= 1e-9
    assert abs(rep.total_delta_v.value - dv_total_exact) <= 1e-9


def test_thrust_curve_stage_delta_v_matches_tsiolkovsky_and_rk4_force_fn():
    curve = load_preset_thrust_curve("synthetic_c_class")
    s = Stage(
        id="c_motor",
        name="Synthetic C Stage",
        dry_mass=0.045,
        propellant_mass=curve.propellant_mass_kg,
        thrust_curve=curve,
    )
    veh = Vehicle(id="model_c_rocket", name="Educational C-Class Rocket", stages=(s,))
    rep = delta_v_tsiolkovsky(veh)
    assert isinstance(rep, DeltaVReport)

    m0 = 0.045 + curve.propellant_mass_kg
    m1 = 0.045
    ve = curve.total_impulse_n_s / curve.propellant_mass_kg
    expected = ve * math.log(m0 / m1)
    assert abs(rep.total_delta_v.value - expected) <= 1e-9

    # Integrate dv/dt = F(t)/m(t) along +Z using vehicle.force_fn(state) with small RK4 step
    force_fn = veh.force_fn(direction=(0.0, 0.0, 1.0))
    t = 0.0
    vz = 0.0
    dt = 0.0005
    t_end = curve.burn_time_s
    while t < t_end - 1e-12:
        h = min(dt, t_end - t)

        def acc_z(tau: float) -> float:
            m = veh.mass_at(tau).value
            fx, fy, fz = force_fn(_DummyState((0.0, 0.0, 0.0), (0.0, 0.0, vz), m, tau))
            assert fx == 0.0 and fy == 0.0
            return fz / m

        k1 = acc_z(t)
        k2 = acc_z(t + 0.5 * h)
        k3 = acc_z(t + 0.5 * h)
        k4 = acc_z(t + h)
        vz += (h / 6.0) * (k1 + 2.0 * k2 + 2.0 * k3 + k4)
        t += h

    assert math.isclose(vz, expected, rel_tol=1e-4, abs_tol=1e-3)


# ---------------------------------------------------------------------------
# 2. Mass conservation across entire mission timeline
# ---------------------------------------------------------------------------


def test_mass_conservation_all_phases():
    veh = _two_stage_orbital_vehicle(fairing_jettison_s=220.0)
    m_initial = veh.mass_at(0.0).value
    sched = veh.stage_schedules()
    sample_times = [
        -1.0,
        0.0,
        10.0,
        0.5 * sched[0].burnout_s,
        sched[0].burnout_s - 1e-6,
        sched[0].burnout_s,
        sched[0].burnout_s + 1.0,  # during separation delay coast
        sched[0].separation_s,     # exact stage-1 separation
        219.5,
        220.0,                     # exact fairing jettison
        220.5,
        0.5 * (sched[1].ignition_s + sched[1].burnout_s),
        sched[1].burnout_s,
        sched[1].burnout_s + 100.0,
    ]
    for t in sample_times:
        m_t = veh.mass_at(t).value
        m_burned = veh.propellant_burned_at(t).value
        m_jett = veh.jettisoned_mass_at(t).value
        assert math.isclose(m_t + m_burned + m_jett, m_initial, rel_tol=1e-12, abs_tol=1e-9), (
            f"mass conservation failed at t={t}: {m_t} + {m_burned} + {m_jett} != {m_initial}"
        )

    # Final remaining mass must equal upper dry mass + payload mass exactly
    m_final_expected = 4_500.0 + 12_000.0
    assert abs(veh.mass_at(sched[1].burnout_s + 10.0).value - m_final_expected) <= 1e-9

    # Monotonicity: mass never increases with time
    masses = [veh.mass_at(t).value for t in sample_times]
    for a, b in zip(masses, masses[1:]):
        assert b <= a + 1e-9


def test_mass_conservation_thrust_curve_vehicle():
    c1 = load_preset_thrust_curve("synthetic_b_class")
    c2 = load_preset_thrust_curve("synthetic_a_class")
    s1 = Stage(id="booster_b", name="B Booster", dry_mass=0.020, propellant_mass=c1.propellant_mass_kg, thrust_curve=c1, separation_delay_s=0.2)
    s2 = Stage(id="sustainer_a", name="A Sustainer", dry_mass=0.018, propellant_mass=c2.propellant_mass_kg, thrust_curve=c2)
    veh = Vehicle(id="model_2s", name="Two-Stage Model Rocket", stages=(s1, s2), payload_mass=0.010)
    m0 = veh.mass_at(0.0).value
    for i in range(41):
        t = (veh.total_burn_duration_s + 0.5) * i / 40.0
        total = veh.mass_at(t).value + veh.propellant_burned_at(t).value + veh.jettisoned_mass_at(t).value
        assert math.isclose(total, m0, rel_tol=1e-12, abs_tol=1e-12)


# ---------------------------------------------------------------------------
# 3. Separation ordering (stages, fairing, simultaneous timestamps)
# ---------------------------------------------------------------------------


def test_separation_ordering_three_stages_and_fairing():
    s1 = Stage(id="s1", name="Stage 1", dry_mass=100.0, propellant_mass=400.0, isp_s=280.0, burn_time_s=40.0, separation_delay_s=2.0)
    s2 = Stage(id="s2", name="Stage 2", dry_mass=40.0, propellant_mass=160.0, isp_s=310.0, burn_time_s=50.0, separation_delay_s=3.0)
    s3 = Stage(id="s3", name="Stage 3", dry_mass=15.0, propellant_mass=45.0, isp_s=330.0, burn_time_s=30.0)
    # Fairing jettisons between s1 sep (42 s) and s2 sep (42 + 50 + 3 = 95 s)
    fairing = Fairing(id="fairing_a", name="Fairing", mass=12.0, jettison_time_s=70.0)
    veh = Vehicle(id="three_stage", name="Three-Stage Edu Rocket", stages=(s1, s2, s3), fairing=fairing, payload_mass=10.0)

    events = veh.separation_events()
    assert len(events) == 3
    assert [e.component_id for e in events] == ["s1", "fairing_a", "s2"]
    assert [e.kind for e in events] == [SeparationKind.STAGE, SeparationKind.FAIRING, SeparationKind.STAGE]
    assert [e.time_s for e in events] == [pytest.approx(42.0), pytest.approx(70.0), pytest.approx(95.0)]
    for a, b in zip(events, events[1:]):
        assert a.time_s <= b.time_s
    for ev in events:
        assert math.isclose(ev.mass_before_kg - ev.dropped_mass_kg, ev.mass_after_kg, rel_tol=1e-12, abs_tol=1e-9)
        assert ev.badge in set(Badge)
        assert ev.source.ref


def test_separation_ordering_simultaneous_stage_and_fairing():
    s1 = Stage(id="s1", name="Stage 1", dry_mass=100.0, propellant_mass=300.0, isp_s=280.0, burn_time_s=50.0)
    s2 = Stage(id="s2", name="Stage 2", dry_mass=30.0, propellant_mass=90.0, isp_s=320.0, burn_time_s=40.0)
    fairing = Fairing(id="fairing_sync", name="Sync Fairing", mass=10.0, jettison_time_s=50.0)
    veh = Vehicle(id="sync_sep", name="Simultaneous Separation Vehicle", stages=(s1, s2), fairing=fairing)

    events = veh.separation_events()
    assert len(events) == 2
    assert events[0].kind is SeparationKind.STAGE
    assert events[1].kind is SeparationKind.FAIRING
    assert events[0].time_s == events[1].time_s == pytest.approx(50.0)
    assert math.isclose(events[0].mass_after_kg, events[1].mass_before_kg, rel_tol=1e-12)
    assert math.isclose(events[1].mass_after_kg, veh.mass_at(50.0).value, rel_tol=1e-12)


# ---------------------------------------------------------------------------
# 4. Thrust-curve presets & import validation (JSON + RASP .eng)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "preset_id, impulse_class, lo_ns, hi_ns",
    [
        ("synthetic_a_class", "A", 1.26, 2.50),
        ("synthetic_b_class", "B", 2.51, 5.00),
        ("synthetic_c_class", "C", 5.01, 10.00),
    ],
)
def test_bundled_synthetic_presets_load_and_honest_declared_badge(preset_id, impulse_class, lo_ns, hi_ns):
    curve = load_preset_thrust_curve(preset_id)
    assert curve.id == preset_id
    assert curve.impulse_class == impulse_class
    assert curve.badge is Badge.DECLARED
    assert curve.source.declared_by is not None
    assert curve.source.license is None  # declared presets must not fake a cited external license
    assert lo_ns <= curve.total_impulse_n_s <= hi_ns
    assert curve.thrust_at(-0.1) == 0.0
    assert curve.thrust_at(curve.burn_time_s + 0.1) == 0.0
    assert curve.to_core_curve().badge is Badge.DECLARED


def test_thrust_curve_import_rejects_missing_or_placeholder_source():
    base = {
        "id": "bad_curve",
        "name": "Missing Source Curve",
        "impulse_class": "A",
        "points": [[0.0, 0.0], [0.2, 6.0], [0.5, 0.0]],
    }
    with pytest.raises(ThrustCurveValidationError, match="badge"):
        load_thrust_curve_json(base)

    with pytest.raises(ThrustCurveValidationError, match="source"):
        load_thrust_curve_json({**base, "badge": "declared"})

    with pytest.raises(ThrustCurveValidationError):
        load_thrust_curve_json({**base, "badge": "declared", "source": {"ref": "TBD"}})

    with pytest.raises(ThrustCurveValidationError):
        load_thrust_curve_json({**base, "badge": "declared", "source": {"ref": "출처 없음"}})

    with pytest.raises(ThrustCurveValidationError, match="locator or source.url"):
        load_thrust_curve_json({**base, "badge": "cite", "source": {"ref": "Some handbook"}})

    with pytest.raises(ThrustCurveValidationError):
        load_thrust_curve_json(
            {
                **base,
                "badge": "declared",
                "source": {"ref": "test declared curve"},
                "points": [[0.0, 0.0], [0.3, 5.0], [0.2, 0.0]],
            }
        )


def test_rasp_eng_import_validation_and_parsing():
    eng_text = """; Synthetic educational RASP .eng sample
B4 18 70 0 0.0060 0.0195 EduLab
0.05 9.0
0.20 11.0
0.35 4.5
0.80 4.0
0.95 0.0
"""
    with pytest.raises(ThrustCurveValidationError, match="badge"):
        parse_rasp_eng(eng_text)
    with pytest.raises(ThrustCurveValidationError, match="badge"):
        parse_rasp_eng(eng_text, badge=Badge.DECLARED, source=None)
    with pytest.raises(ThrustCurveValidationError):
        parse_rasp_eng(eng_text, badge=Badge.DECLARED, source={"ref": "unknown"})

    curve = parse_rasp_eng(
        eng_text,
        badge=Badge.DECLARED,
        source=Source(ref="Synthetic educational RASP .eng test fixture"),
    )
    assert curve.times_s[0] == 0.0
    assert curve.thrusts_n[0] == 0.0
    assert curve.impulse_class == "B"
    assert math.isclose(curve.propellant_mass_kg, 0.0060)
    assert math.isclose(curve.dry_mass_kg, 0.0135)
    assert math.isclose(curve.diameter_m, 0.018)
    assert curve.total_impulse_n_s > 0.0


# ---------------------------------------------------------------------------
# 5. Consistency with #577 thruster_bound & INFEASIBLE_NECESSARY_CONDITION
# ---------------------------------------------------------------------------


def test_consistency_with_thruster_bound_infeasible_and_passed():
    g_earth = load_body("earth").gravity.value
    s1 = Stage(
        id="single_demo",
        name="Single Stage Sounding Rocket",
        dry_mass=100.0,
        propellant_mass=200.0,
        isp_s=250.0,
        rated_thrust_n=6_000.0,
    )
    veh = Vehicle(id="sounding_1", name="Sounding Rocket 1", stages=(s1,))

    dv_max = delta_v_tsiolkovsky(veh).total_delta_v.value
    z_goddard, z_impulsive, _, _ = goddard_vertical_height_bound(
        m_wet=300.0,
        m_final=100.0,
        peak_thrust_n=6_000.0,
        exhaust_velocity_m_s=250.0 * g_earth,
        gravity_m_s2=g_earth,
    )

    bad_dv = check_vehicle_necessary_bound(veh, required_delta_v_m_s=dv_max + 50.0, planet="earth")
    assert bad_dv.status == "infeasible"
    assert bad_dv.verdict == INFEASIBLE_NECESSARY_CONDITION
    assert bad_dv.goddard_altitude_bound_m is not None
    assert math.isclose(bad_dv.goddard_altitude_bound_m.value, z_goddard, rel_tol=1e-12)
    assert math.isclose(bad_dv.impulsive_altitude_bound_m.value, z_impulsive, rel_tol=1e-12)

    bad_alt = check_vehicle_necessary_bound(veh, required_altitude_m=z_goddard + 100.0, planet="earth")
    assert bad_alt.status == "infeasible"
    assert bad_alt.verdict == INFEASIBLE_NECESSARY_CONDITION

    ok = check_vehicle_necessary_bound(
        veh,
        required_delta_v_m_s=0.5 * dv_max,
        required_altitude_m=0.5 * z_goddard,
        planet="earth",
    )
    assert ok.status == "passed"
    assert ok.verdict is None

    # Low-TWR design (dry TWR < 1) cannot climb vertically on Earth -> Goddard bound == 0 -> INFEASIBLE
    weak = Vehicle(
        id="weak_stage",
        name="Underpowered Stage",
        stages=(Stage(id="w1", name="Weak", dry_mass=100.0, propellant_mass=50.0, isp_s=200.0, rated_thrust_n=500.0),),
    )
    weak_chk = check_vehicle_necessary_bound(weak, required_altitude_m=10.0, planet="earth")
    assert weak_chk.goddard_altitude_bound_m is not None
    assert weak_chk.goddard_altitude_bound_m.value == 0.0
    assert weak_chk.verdict == INFEASIBLE_NECESSARY_CONDITION

    # Same weak design on the Moon has TWR > 1 -> positive Goddard bound
    moon_chk = check_vehicle_necessary_bound(weak, required_altitude_m=10.0, planet="moon")
    assert moon_chk.goddard_altitude_bound_m is not None
    assert moon_chk.goddard_altitude_bound_m.value > 10.0
    assert moon_chk.verdict is None


# ---------------------------------------------------------------------------
# 6. TWR report, force_fn dynamic attitude, badges, and zero pvp coupling
# ---------------------------------------------------------------------------


def test_twr_report_all_planets_and_badges():
    veh = _two_stage_orbital_vehicle()
    for planet in ("earth", "mars", "moon"):
        rep = veh.twr_report(planet)
        assert rep.planet == planet
        assert rep.gravity.badge is Badge.CITE
        assert rep.liftoff_twr.badge is Badge.DECLARED
        assert rep.liftoff_twr.unit is Unit.ONE
        assert rep.liftoff_twr.to_quantity().badge is Badge.DECLARED
        assert len(rep.stage_ignition_twrs) == 2
        assert len(rep.burn_times) == 2
        assert rep.assumptions == VEHICLE_ASSUMPTIONS

    assert veh.twr_report("moon").liftoff_twr.value > veh.twr_report("mars").liftoff_twr.value > veh.twr_report("earth").liftoff_twr.value


def test_force_fn_prograde_callable_and_post_burnout_zero():
    s1 = Stage(id="s1", name="Burner", dry_mass=10.0, propellant_mass=20.0, isp_s=250.0, rated_thrust_n=1_000.0)
    veh = Vehicle(id="prograde_demo", name="Prograde Demo", stages=(s1,))
    f_fn = veh.force_fn(direction=lambda st: st.v)

    st_mid = _DummyState(r=(0.0, 0.0, 100.0), v=(3.0, 4.0, 0.0), m=20.0, t=1.0)
    fx, fy, fz = f_fn(st_mid)
    assert math.isclose(fx, 600.0, rel_tol=1e-12)
    assert math.isclose(fy, 800.0, rel_tol=1e-12)
    assert fz == 0.0

    st_after = _DummyState(r=(0.0, 0.0, 10_000.0), v=(3.0, 4.0, 0.0), m=10.0, t=veh.total_burn_duration_s + 5.0)
    assert f_fn(st_after) == (0.0, 0.0, 0.0)


def test_no_code_shared_with_pvp_combat_module():
    tree = ast.parse((REPO / "packages" / "engine" / "src" / "kinetra_engine" / "space" / "vehicle.py").read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert "pvp" not in alias.name.split(".")
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert "pvp" not in mod.split(".")
            for alias in node.names:
                assert alias.name != "pvp"


# ---------------------------------------------------------------------------
# 7. CB-03 weapon-name safety-line regression tests (non-negotiable, no bypass)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "bad_name",
    [
        "ICBM Stage 1",
        "Tomahawk Cruise Missile",
        "HIMARS Rocket Launcher",
        "Patriot PAC-3",
        "Scud Booster",
        "Payload Warhead",
        "Proximity Fuze Module",
        "Homing Guidance Seeker",
        "탄도 미사일 1단",
        "로켓런처 발사기",
        "탄두 페어링",
        "흑색화약 추진제 배합",
        "ammonium perchlorate propellant recipe",
    ],
)
def test_weapon_name_guard_rejects_forbidden_inputs(bad_name):
    with pytest.raises(SpaceSafetyLineError):
        check_non_weapon_text(bad_name)

    with pytest.raises(SpaceSafetyLineError):
        Stage(id="s1", name=bad_name, dry_mass=10.0, propellant_mass=20.0, isp_s=250.0, rated_thrust_n=500.0)

    good_stage = Stage(id="s1", name="Orbital Booster", dry_mass=10.0, propellant_mass=20.0, isp_s=250.0, rated_thrust_n=500.0)
    with pytest.raises(SpaceSafetyLineError):
        Vehicle(id="v1", name=bad_name, stages=(good_stage,))

    with pytest.raises(SpaceSafetyLineError):
        Fairing(id="f1", name=bad_name, mass=2.0, jettison_time_s=10.0)

    with pytest.raises(SpaceSafetyLineError):
        ThrustCurveTable(
            id="c1",
            name=bad_name,
            impulse_class="A",
            times_s=(0.0, 0.5, 1.0),
            thrusts_n=(0.0, 5.0, 0.0),
            badge=Badge.DECLARED,
            source=Source(ref="test curve"),
        )


def test_weapon_guard_has_no_bypass_parameters():
    sig = inspect.signature(check_non_weapon_text)
    param_names = {p.lower() for p in sig.parameters}
    for forbidden in ("bypass", "override", "allow_weapon", "skip_safety", "unsafe", "force"):
        assert not any(forbidden in p for p in param_names)


def test_all_bundled_thrust_curve_files_pass_loader():
    files = sorted(THRUST_CURVES_DIR.glob("*.json"))
    assert len(files) >= 3
    for f in files:
        curve = load_thrust_curve_json(f)
        assert curve.total_impulse_n_s > 0.0
        assert curve.badge in {Badge.CITE, Badge.DECLARED, Badge.ESTIMATE, Badge.DEFAULT}
