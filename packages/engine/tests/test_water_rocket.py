"""SP-03 (#805): Two-phase variable-mass water rocket model tests.

Covers every item in issue #805 DoD:
  1. Public reference comparison against Dean Wheeler / Air Command Simulator
     (http://www.aircommandrockets.com/sim/simulator.htm & ui/compressed.js, ui/ui.js,
     based on http://www.et.byu.edu/~wheeler/benchtop/thrust.php & flight.php):
       - Default 2.1 L bottle preset (apogee <= 5% agreement)
       - Default preset with 0.25 m launch-tube piston (apogee <= 5% agreement)
       - High-pressure Charlie 7.32 L preset (apogee <= 5% agreement)
  2. Analytic ballistic coast cross-check (Dean Wheeler flight.php closed-form quadratic drag
     and vacuum parabolic kinematics) within stated tolerances.
  3. Phase execution: optional launch-tube piston -> water expulsion (isothermal vs adiabatic
     explicit flag) -> air blow-down (choked & unchoked regimes) -> ballistic coast.
  4. Mass conservation (machine precision) and energy balance (burnout KE+PE <= gas expansion
     work capacity; coast energy conservation with drag work).
  5. Monotonic physical trends (higher pressure -> higher apogee; launch tube -> higher apogee;
     isothermal > adiabatic apogee; optimal water fraction interior maximum; launch angle range).
  6. Three-planet unified code path (Earth / Mars / Moon) using data/bodies/*.json &
     data/liquids/freshwater.json only, with FL-02c non-natural liquid disclosure on Mars/Moon.
  7. Determinism (fixed-step RK4 produces bit-for-bit identical outputs).
  8. V5 provenance badges on all numeric outputs & FL-04b approximation tier/out-of-model disclosure.
  9. Non-weapon safety guard regression (CB-03/CB-07a pattern; zero shared code with pvp).
"""

from __future__ import annotations

import ast
import math
from pathlib import Path

import pytest

from kinetra_core import BODY_IDS, Badge, Quantity, Unit, load_body, load_liquid
from kinetra_core.liquid_guard import NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
from kinetra_engine.space.water_rocket import (
    WATER_ROCKET_MODEL_APPROX_TIER,
    WATER_ROCKET_OUT_OF_MODEL_HEADING,
    ExpansionMode,
    FlightPhase,
    WaterRocketConfig,
    WaterRocketSafetyError,
    simulate_water_rocket,
    validate_water_rocket_safety_label,
)


def _area_from_diameter(diameter_m: float) -> float:
    return 0.25 * math.pi * diameter_m * diameter_m


def _default_wheeler_config(**overrides) -> WaterRocketConfig:
    """Air Command / Dean Wheeler Sim Water Rocket default 2.1 L preset (ui/ui.js)."""
    params = dict(
        bottle_volume_m3=0.0021,
        water_volume_m3=0.0005,
        gauge_pressure_pa=7.0 * 101_325.0,
        nozzle_diameter_m=0.022,
        nozzle_cd=0.97,
        dry_mass_kg=0.100,
        drag_coefficient=0.5,
        frontal_area_m2=_area_from_diameter(0.105),
        ambient_temperature_k=298.15,
        expansion_mode=ExpansionMode.ADIABATIC,
        planet_id="earth",
    )
    params.update(overrides)
    return WaterRocketConfig(**params)


# ---------------------------------------------------------------------------
# 1. Public reference comparison: Dean Wheeler / Air Command Simulator (<= 5%)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("name", "config_kwargs", "ref_apogee_m", "ref_burnout_v_m_s"),
    [
        (
            "air_command_default_2p1L",
            {},
            59.5477,
            78.0523,
        ),
        (
            "air_command_default_with_launch_tube",
            {
                "launch_tube_length_m": 0.25,
                "launch_tube_diameter_m": 0.020,
                "launcher_volume_m3": 0.0002,
            },
            63.8738,
            85.3060,
        ),
        (
            "air_command_charlie_7p32L",
            {
                "bottle_volume_m3": 0.00732,
                "water_volume_m3": 0.0020,
                "gauge_pressure_pa": 68.95 * 101_325.0,
                "nozzle_diameter_m": 0.015,
                "nozzle_cd": 0.97,
                "dry_mass_kg": 1.570,
                "drag_coefficient": 0.69,
                "frontal_area_m2": _area_from_diameter(0.0634),
            },
            693.9183,
            137.2447,
        ),
    ],
)
def test_reference_apogee_within_5_percent_of_wheeler_air_command(
    name: str,
    config_kwargs: dict,
    ref_apogee_m: float,
    ref_burnout_v_m_s: float,
) -> None:
    """SP-03 agrees within <= 5% on apogee and burnout speed against Dean Wheeler / Air Command."""
    cfg = _default_wheeler_config(**config_kwargs)
    res = simulate_water_rocket(cfg)

    rel_apogee_err = abs(res.apogee_m.value - ref_apogee_m) / ref_apogee_m
    rel_vbo_err = abs(res.burnout_velocity_m_s.value - ref_burnout_v_m_s) / ref_burnout_v_m_s

    assert rel_apogee_err <= 0.05, (
        f"{name}: apogee {res.apogee_m.value:.3f} m vs ref {ref_apogee_m:.3f} m "
        f"(rel err {rel_apogee_err*100:.2f}% > 5%)"
    )
    assert rel_vbo_err <= 0.05, (
        f"{name}: burnout v {res.burnout_velocity_m_s.value:.3f} m/s vs ref {ref_burnout_v_m_s:.3f} m/s "
        f"(rel err {rel_vbo_err*100:.2f}% > 5%)"
    )


# ---------------------------------------------------------------------------
# 2. Analytic ballistic coast cross-checks (V1 honesty with stated tolerances)
# ---------------------------------------------------------------------------


def test_analytic_coast_matches_wheeler_closed_form_quadratic_drag() -> None:
    """Compare coast segment against Dean Wheeler flight.php analytic formula:
    h_ap = h_0 + (v_t^2 / (2g)) * ln(1 + (v_0 / v_t)^2), t_ap = t_0 + (v_t / g) * atan(v_0 / v_t).

    Since exponential atmosphere reduces rho slightly with altitude (~0.7% at 60 m),
    agreement with constant-density closed form is within 1.0%.
    """
    cfg = _default_wheeler_config()
    res = simulate_water_rocket(cfg)

    g = res.planet_gravity_m_s2.value
    rho0 = res.planet_surface_density_kg_m3.value
    m_bo = res.energy_balance.final_mass_kg.value
    k_drag = 0.5 * rho0 * cfg.drag_coefficient * cfg.frontal_area_m2
    v_t = math.sqrt(m_bo * g / k_drag)

    h0 = res.burnout_altitude_m.value
    v0 = res.burnout_velocity_m_s.value
    t0 = res.burnout_time_s.value

    h_ap_analytic = h0 + (v_t * v_t / (2.0 * g)) * math.log(1.0 + (v0 / v_t) ** 2)
    t_ap_analytic = t0 + (v_t / g) * math.atan(v0 / v_t)

    # Constant-rho analytic formula vs exponential-atmosphere RK4 coast (at ~60 m altitude, rho drops ~0.7%)
    assert abs(res.apogee_m.value - h_ap_analytic) / h_ap_analytic < 0.01
    assert abs(res.apogee_time_s.value - t_ap_analytic) / t_ap_analytic < 0.01


def test_analytic_vacuum_coast_on_moon_exact_parabola() -> None:
    """In lunar vacuum (rho = 0 from data/bodies/moon.json), coast obeys exact kinematics:
    h_ap = h_bo + v_bo^2 / (2 g_moon), t_ap = t_bo + v_bo / g_moon, within 1e-4 relative error.
    """
    cfg = _default_wheeler_config(planet_id="moon", drag_coefficient=0.5)
    res = simulate_water_rocket(cfg)

    g_moon = load_body("moon").gravity.value
    assert res.planet_surface_density_kg_m3.value == 0.0
    assert res.energy_balance.drag_work_lost_j.value == 0.0

    h0 = res.burnout_altitude_m.value
    v0 = res.burnout_velocity_m_s.value
    t0 = res.burnout_time_s.value

    h_ap_exact = h0 + (v0 * v0) / (2.0 * g_moon)
    t_ap_exact = t0 + v0 / g_moon

    assert abs(res.apogee_m.value - h_ap_exact) / h_ap_exact < 1e-4
    assert abs(res.apogee_time_s.value - t_ap_exact) / t_ap_exact < 1e-4


# ---------------------------------------------------------------------------
# 3. Phases, choked/unchoked blow-down, isothermal vs adiabatic flag
# ---------------------------------------------------------------------------


def test_all_four_phases_and_choked_to_unchoked_transition() -> None:
    """With launch tube enabled, rocket visits all 4 phases in order and transitions
    from choked (sonic) to unchoked (subsonic) during air blow-down.
    """
    cfg = _default_wheeler_config(
        launch_tube_length_m=0.25,
        launch_tube_diameter_m=0.020,
        launcher_volume_m3=0.0002,
    )
    res = simulate_water_rocket(cfg)

    assert res.phases_visited == (
        FlightPhase.LAUNCH_TUBE,
        FlightPhase.WATER_EXPULSION,
        FlightPhase.AIR_BLOWDOWN,
        FlightPhase.BALLISTIC_COAST,
    )
    assert res.launch_tube_exit_velocity_m_s.value > 5.0
    assert res.water_depletion_time_s.value > 0.0
    assert res.burnout_time_s.value > res.water_depletion_time_s.value
    assert res.choked_blowdown_occurred is True
    assert res.unchoked_blowdown_occurred is True

    # Time history timestamps must be strictly non-decreasing
    ts = [s.t_s for s in res.time_history]
    assert ts == sorted(ts)
    assert ts[-1] == pytest.approx(res.flight_time_s.value)


def test_without_launch_tube_skips_piston_phase() -> None:
    cfg = _default_wheeler_config(launch_tube_length_m=0.0, launch_tube_diameter_m=0.0)
    res = simulate_water_rocket(cfg)
    assert FlightPhase.LAUNCH_TUBE not in res.phases_visited
    assert res.phases_visited == (
        FlightPhase.WATER_EXPULSION,
        FlightPhase.AIR_BLOWDOWN,
        FlightPhase.BALLISTIC_COAST,
    )
    assert res.launch_tube_exit_velocity_m_s.value == 0.0


def test_air_only_rocket_skips_water_phase() -> None:
    """Zero water volume cleanly skips water expulsion and runs air blow-down -> coast."""
    cfg = _default_wheeler_config(water_volume_m3=0.0)
    res = simulate_water_rocket(cfg)
    assert res.phases_visited == (FlightPhase.AIR_BLOWDOWN, FlightPhase.BALLISTIC_COAST)
    assert res.energy_balance.expelled_water_mass_kg.value == 0.0
    assert res.apogee_m.value > 0.5


def test_isothermal_vs_adiabatic_expansion_explicit_flag() -> None:
    """Isothermal expansion maintains higher pressure during expansion, yielding higher
    burnout velocity, total impulse, and apogee than adiabatic expansion.
    """
    res_adia = simulate_water_rocket(_default_wheeler_config(expansion_mode=ExpansionMode.ADIABATIC))
    res_iso = simulate_water_rocket(_default_wheeler_config(expansion_mode=ExpansionMode.ISOTHERMAL))

    assert res_adia.disclosure.expansion_mode == "adiabatic"
    assert res_iso.disclosure.expansion_mode == "isothermal"
    assert res_iso.total_impulse_n_s.value > res_adia.total_impulse_n_s.value
    assert res_iso.burnout_velocity_m_s.value > res_adia.burnout_velocity_m_s.value
    assert res_iso.apogee_m.value > res_adia.apogee_m.value


# ---------------------------------------------------------------------------
# 4. Mass conservation & energy balance
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("expansion_mode", [ExpansionMode.ADIABATIC, ExpansionMode.ISOTHERMAL])
@pytest.mark.parametrize("launch_tube", [False, True])
def test_mass_and_energy_balance(expansion_mode: ExpansionMode, launch_tube: bool) -> None:
    kwargs: dict = {"expansion_mode": expansion_mode}
    if launch_tube:
        kwargs.update(
            launch_tube_length_m=0.20,
            launch_tube_diameter_m=0.018,
            launcher_volume_m3=0.00015,
        )
    res = simulate_water_rocket(_default_wheeler_config(**kwargs))
    eb = res.energy_balance

    # Exact mass conservation: m_init == m_final + m_expelled_water + m_expelled_air
    assert eb.mass_conservation_error_kg.value < 1e-12
    assert eb.expelled_water_mass_kg.value == pytest.approx(
        0.0005 * load_liquid("freshwater").density.value, rel=1e-6
    )
    assert eb.expelled_air_mass_kg.value > 0.0

    # Thermodynamic upper bound: mechanical energy imparted to rocket at burnout must not
    # exceed stored reversible gas expansion work capacity (rest goes into exhaust jet KE + drag).
    mech_burnout = eb.burnout_rocket_ke_j.value + eb.burnout_rocket_pe_j.value
    assert 0.0 < mech_burnout < eb.initial_gas_work_capacity_j.value

    # Coast energy accounting: apogee PE < burnout (KE + PE) when atmospheric drag > 0
    assert eb.drag_work_lost_j.value > 0.0
    assert eb.apogee_pe_j.value < mech_burnout


def test_vacuum_energy_conservation_during_coast() -> None:
    """In lunar vacuum (zero drag), mechanical energy at burnout equals PE at apogee."""
    res = simulate_water_rocket(_default_wheeler_config(planet_id="moon"))
    eb = res.energy_balance
    mech_burnout = eb.burnout_rocket_ke_j.value + eb.burnout_rocket_pe_j.value
    assert eb.apogee_pe_j.value == pytest.approx(mech_burnout, rel=1e-4)


# ---------------------------------------------------------------------------
# 5. Monotonic physical trends & angled trajectory
# ---------------------------------------------------------------------------


def test_monotonic_pressure_and_launch_tube_and_water_optimum() -> None:
    # Higher gauge pressure -> strictly higher apogee
    apogees_p = [
        simulate_water_rocket(_default_wheeler_config(gauge_pressure_pa=bar * 100_000.0)).apogee_m.value
        for bar in (3.0, 5.0, 7.0, 9.0)
    ]
    assert apogees_p == sorted(apogees_p)
    assert apogees_p[-1] > apogees_p[0] * 1.5

    # Launch tube strictly improves apogee over no launch tube
    h_no_lt = simulate_water_rocket(_default_wheeler_config()).apogee_m.value
    h_lt = simulate_water_rocket(
        _default_wheeler_config(launch_tube_length_m=0.25, launch_tube_diameter_m=0.020)
    ).apogee_m.value
    assert h_lt > h_no_lt

    # Water fill fraction has an interior optimum (0% < 25% > 80%)
    h_empty = simulate_water_rocket(_default_wheeler_config(water_volume_m3=0.0)).apogee_m.value
    h_mid = simulate_water_rocket(_default_wheeler_config(water_volume_m3=0.0005)).apogee_m.value
    h_overfull = simulate_water_rocket(_default_wheeler_config(water_volume_m3=0.0017)).apogee_m.value
    assert h_mid > h_empty
    assert h_mid > h_overfull


def test_angled_launch_produces_positive_horizontal_range_and_lower_apogee() -> None:
    res_vert = simulate_water_rocket(_default_wheeler_config(launch_angle_rad=math.pi / 2.0))
    res_45 = simulate_water_rocket(_default_wheeler_config(launch_angle_rad=math.pi / 4.0))

    assert abs(res_vert.horizontal_range_m.value) < 1e-9
    assert res_45.horizontal_range_m.value > 20.0
    assert res_45.apogee_m.value < res_vert.apogee_m.value


# ---------------------------------------------------------------------------
# 6. Three-planet unified code path (data/bodies only, FL-02c disclosure)
# ---------------------------------------------------------------------------


def test_three_planets_same_code_path_and_data_provenance() -> None:
    """Earth, Mars, and Moon execute the exact same solver using data/bodies/*.json."""
    results = {}
    for body_id in BODY_IDS:
        body = load_body(body_id)
        res = simulate_water_rocket(
            _default_wheeler_config(planet_id=body_id, ambient_temperature_k=293.15)
        )
        results[body_id] = res

        # Gravity and surface density come verbatim from data/bodies/<planet>.json
        assert res.planet_gravity_m_s2 == body.gravity
        assert res.planet_surface_density_kg_m3 == body.atmosphere_density
        assert res.liquid_density_kg_m3 == load_liquid("freshwater").density
        assert res.disclosure.planet_id == body_id

    # Lower gravity + thinner atmosphere -> Earth < Mars < Moon apogee
    assert results["earth"].apogee_m.value < results["mars"].apogee_m.value < results["moon"].apogee_m.value

    # FL-02c planetary liquid honesty disclosure: Earth natural, Mars/Moon non-natural
    assert results["earth"].disclosure.non_natural_liquid_notice is None
    assert results["mars"].disclosure.non_natural_liquid_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO
    assert results["moon"].disclosure.non_natural_liquid_notice == NO_SURFACE_LIQUID_EVIDENCE_NOTICE_KO


# ---------------------------------------------------------------------------
# 7. Determinism, V5 badges, FL-04b disclosures
# ---------------------------------------------------------------------------


def test_deterministic_fixed_step_reproducibility() -> None:
    cfg = _default_wheeler_config(
        launch_tube_length_m=0.15, launch_tube_diameter_m=0.018, launcher_volume_m3=0.0001
    )
    r1 = simulate_water_rocket(cfg, history_stride=5)
    r2 = simulate_water_rocket(cfg, history_stride=5)

    assert r1.apogee_m.value == r2.apogee_m.value
    assert r1.burnout_velocity_m_s.value == r2.burnout_velocity_m_s.value
    assert r1.total_impulse_n_s.value == r2.total_impulse_n_s.value
    assert r1.time_history == r2.time_history


def test_all_outputs_carry_v5_badges_and_fl04b_disclosures() -> None:
    res = simulate_water_rocket(_default_wheeler_config())

    sim_quantities: list[tuple[Quantity, Unit]] = [
        (res.apogee_m, Unit.M),
        (res.apogee_time_s, Unit.S),
        (res.horizontal_range_m, Unit.M),
        (res.flight_time_s, Unit.S),
        (res.burnout_velocity_m_s, Unit.M_PER_S),
        (res.burnout_altitude_m, Unit.M),
        (res.burnout_time_s, Unit.S),
        (res.total_impulse_n_s, Unit.N_S),
        (res.peak_thrust_n, Unit.N),
        (res.peak_acceleration_m_s2, Unit.M_PER_S2),
        (res.launch_tube_exit_velocity_m_s, Unit.M_PER_S),
        (res.water_depletion_time_s, Unit.S),
        (res.energy_balance.initial_gas_work_capacity_j, Unit.J),
        (res.energy_balance.burnout_rocket_ke_j, Unit.J),
        (res.energy_balance.burnout_rocket_pe_j, Unit.J),
        (res.energy_balance.apogee_pe_j, Unit.J),
        (res.energy_balance.drag_work_lost_j, Unit.J),
        (res.energy_balance.initial_total_mass_kg, Unit.KG),
        (res.energy_balance.expelled_water_mass_kg, Unit.KG),
        (res.energy_balance.expelled_air_mass_kg, Unit.KG),
        (res.energy_balance.final_mass_kg, Unit.KG),
        (res.energy_balance.mass_conservation_error_kg, Unit.KG),
    ]
    for qty, expected_unit in sim_quantities:
        assert isinstance(qty, Quantity)
        assert qty.badge is Badge.SIM
        assert qty.unit is expected_unit
        assert qty.source.ref

    assert res.planet_gravity_m_s2.badge is Badge.CITE
    assert res.liquid_density_kg_m3.badge is Badge.CITE
    assert res.ambient_pressure_pa.badge in (Badge.CITE, Badge.DEFAULT, Badge.DECLARED)

    # FL-04b approximation tier & out-of-model disclosures
    disc = res.disclosure
    assert disc.approximation_tier == WATER_ROCKET_MODEL_APPROX_TIER
    assert disc.dynamics_backend == "sp01_dynamics"
    assert disc.out_of_model_heading == WATER_ROCKET_OUT_OF_MODEL_HEADING
    assert len(disc.approximation_labels) >= 4
    assert len(disc.out_of_model_items) >= 4


# ---------------------------------------------------------------------------
# 8. Non-weapon safety guard & zero code sharing with pvp (CB-03)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "forbidden_label",
    [
        "HIMARS water launcher",
        "Javelin anti-tank rocket",
        "Tomahawk cruise missile",
        "Patriot PAC-3 interceptor",
        "classroom missile test",
        "rocket_launcher_v1",
        "warhead nosecone",
        "fuze delay bottle",
        "APCP propellant formula",
        "미사일 실험",
        "로켓런처 모형",
        "탄두 분리 시험",
    ],
)
def test_weapon_named_inputs_are_rejected(forbidden_label: str) -> None:
    """Regression test: weapon/missile/military/propellant-chemistry labels are rejected."""
    with pytest.raises(WaterRocketSafetyError):
        validate_water_rocket_safety_label(forbidden_label)

    cfg = _default_wheeler_config(label=forbidden_label)
    with pytest.raises(WaterRocketSafetyError):
        simulate_water_rocket(cfg)


@pytest.mark.parametrize(
    "safe_label",
    [
        "classroom-water-rocket",
        "2L PET soda bottle rocket",
        "Science Olympiad Aquaport bottle",
        "초등 과학 물로켓 1호",
    ],
)
def test_educational_water_rocket_labels_are_allowed(safe_label: str) -> None:
    validate_water_rocket_safety_label(safe_label)


def test_water_rocket_shares_no_code_with_pvp_combat_module() -> None:
    """Issue #805 out-of-scope rule: zero imports from `kinetra_engine.pvp`."""
    src_path = Path(__file__).resolve().parents[1] / "src" / "kinetra_engine" / "space" / "water_rocket.py"
    tree = ast.parse(src_path.read_text(encoding="utf-8"))
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                assert not alias.name.startswith("kinetra_engine.pvp"), f"forbidden import: {alias.name}"
        elif isinstance(node, ast.ImportFrom):
            mod = node.module or ""
            assert not mod.startswith("kinetra_engine.pvp"), f"forbidden import-from: {mod}"


# ---------------------------------------------------------------------------
# 9. Input validation edge cases
# ---------------------------------------------------------------------------


def test_input_validation_rejects_unphysical_parameters() -> None:
    with pytest.raises(ValueError, match="water_volume_m3"):
        _default_wheeler_config(water_volume_m3=0.0021).validate()
    with pytest.raises(ValueError, match="gauge_pressure_pa"):
        _default_wheeler_config(gauge_pressure_pa=0.0).validate()
    with pytest.raises(ValueError, match="nozzle_cd"):
        _default_wheeler_config(nozzle_cd=1.2).validate()
    with pytest.raises(ValueError, match="launch_tube_diameter_m"):
        _default_wheeler_config(launch_tube_length_m=0.2, launch_tube_diameter_m=0.0).validate()
    with pytest.raises(ValueError, match="launch_tube_diameter_m"):
        _default_wheeler_config(launch_tube_length_m=0.2, launch_tube_diameter_m=0.030).validate()
    with pytest.raises(ValueError, match="planet_id"):
        _default_wheeler_config(planet_id="jupiter").validate()
    with pytest.raises(ValueError, match="launch_angle_rad"):
        _default_wheeler_config(launch_angle_rad=0.0).validate()
