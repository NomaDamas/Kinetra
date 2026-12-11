"""Tests for SP-01 spaceflight orbital & atmospheric dynamics (issue #803).

Covers:
  1. Circular-orbit period vs analytic 2*pi*sqrt(r^3/mu) <= 1e-6 relative error
     across all three planets (Earth, Mars, Moon) via the exact same code path.
  2. Specific mechanical energy & specific angular momentum conservation with
     drag off: <= 1e-9 relative drift over 10 full orbits.
  3. J2 nodal regression rate dOmega/dt vs analytic secular formula <= 1e-3
     relative error (inclined circular orbit around Earth and Mars).
  4. Bitwise determinism: repeated fixed-step RK4 runs produce bit-identical
     positions, velocities, masses, and timestamps.
  5. Atmosphere density monotonic decrease with altitude for Earth & Mars,
     W-03d Mars surface density uncertainty & sampler integration, and Moon = 0.0
     strictly from data/bodies/*.json.
  6. Aerodynamic drag, optional solar radiation pressure (SRP) flag, vehicle
     force callable contract (SP-02 consumer), and V5 value badges.
  7. CB-03 non-weapon safety guard regression (weapon names rejected, civilian
     spaceflight names accepted).
"""

from __future__ import annotations

import math
import struct

import pytest

from kinetra_core import BODY_IDS, Badge, load_body
from kinetra_core.mars_atmosphere import parse_mars_atmosphere_uncertainty
from kinetra_engine.space import (
    MODEL_GRADE,
    SPACE_DYNAMICS_APPROXIMATION_LABELS,
    SPACE_DYNAMICS_OUT_OF_MODEL,
    SPEED_OF_LIGHT_M_S,
    BadgedValue,
    DragConfig,
    PlanetModel,
    SolarRadiationPressureConfig,
    State,
    WeaponNameRejectedError,
    accel,
    atmosphere_density,
    circular_orbit_period,
    circular_orbit_speed,
    drag_force,
    j2_accel,
    j2_nodal_regression_rate,
    propagate,
    raan_from_state,
    reject_weapon_name,
    rk4_step,
    specific_angular_momentum,
    specific_angular_momentum_norm,
    specific_mechanical_energy,
    srp_accel,
)


def _float_bits(x: float) -> bytes:
    return struct.pack("!d", x)


def _state_bits(s: State) -> tuple[bytes, ...]:
    return tuple(_float_bits(v) for v in (*s.r, *s.v, s.m, s.t))


def _unwrap_angle_delta(end_rad: float, start_rad: float) -> float:
    """Signed angular delta in (-pi, pi] from start_rad to end_rad."""
    d = (end_rad - start_rad + math.pi) % (2.0 * math.pi) - math.pi
    return d


# ---------------------------------------------------------------------------
# 1. Planet loading from data/bodies/*.json & badges
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("body_id", BODY_IDS)
def test_planet_model_loads_surface_constants_from_data_bodies(body_id: str):
    body = load_body(body_id)
    planet = PlanetModel.from_body(body_id)
    assert planet.body_id == body.id
    assert planet.name == body.name
    assert planet.surface_gravity_m_s2 == body.gravity.value
    assert planet.surface_density_kg_m3 == body.atmosphere_density.value
    assert planet.insolation_w_m2 == body.insolation.value
    assert planet.surface_gravity_badge is body.gravity.badge
    assert planet.surface_density_badge is body.atmosphere_density.badge
    assert planet.insolation_badge is body.insolation.badge

    badges = planet.parameter_badges()
    assert set(badges.keys()) >= {
        "surface_gravity",
        "surface_density",
        "insolation",
        "mu",
        "equatorial_radius",
        "j2",
        "scale_height",
    }
    for item in badges.values():
        assert isinstance(item, BadgedValue)
        assert item.badge in set(Badge)
        assert item.source


def test_planet_model_gm_over_r2_consistent_with_data_surface_gravity():
    for body_id in BODY_IDS:
        planet = PlanetModel.from_body(body_id)
        gm_over_r2 = planet.mu / (planet.mean_radius_m**2)
        assert gm_over_r2 == pytest.approx(planet.surface_gravity_m_s2, rel=0.01)


def test_planet_model_unknown_body_raises():
    with pytest.raises(KeyError):
        PlanetModel.from_body("venus")


# ---------------------------------------------------------------------------
# 2. Circular orbit period vs analytic <= 1e-6 rel (Earth, Mars, Moon)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body_id, altitude_m",
    [
        ("earth", 400_000.0),
        ("mars", 400_000.0),
        ("moon", 100_000.0),
    ],
)
def test_circular_orbit_period_matches_analytic_within_1e_6(body_id: str, altitude_m: float):
    """Same code path for Earth, Mars, Moon: simulated period vs 2*pi*sqrt(r^3/mu) <= 1e-6 rel."""
    planet = PlanetModel.from_body(body_id)
    r0 = planet.equatorial_radius_m + altitude_m
    v_circ = circular_orbit_speed(planet, r0)
    t_analytic = circular_orbit_period(planet, r0)
    assert v_circ.badge is Badge.SIM
    assert t_analytic.badge is Badge.SIM

    state = State(r=(r0, 0.0, 0.0), v=(0.0, v_circ.value, 0.0), m=500.0, t=0.0)
    # Use ~1000 fixed steps per orbit for high-accuracy RK4 period crossing
    steps_per_orbit = 1000
    dt = t_analytic.value / steps_per_orbit

    def a_fn(s: State):
        return accel(s, planet, None, include_j2=False, drag=None, srp=None)

    prev = state
    t_cross: float | None = None
    # Integrate slightly past one period and linearly interpolate the y=0 upward crossing (x > 0)
    for _ in range(steps_per_orbit + 5):
        nxt = rk4_step(prev, dt, a_fn)
        if prev.t > 0.5 * t_analytic.value and prev.r[1] <= 0.0 < nxt.r[1] and nxt.r[0] > 0.0:
            frac = -prev.r[1] / (nxt.r[1] - prev.r[1])
            t_cross = prev.t + frac * dt
            break
        prev = nxt

    assert t_cross is not None, f"failed to detect orbit completion for {body_id}"
    rel_err = abs(t_cross - t_analytic.value) / t_analytic.value
    assert rel_err <= 1e-6, f"{body_id}: simulated period {t_cross} vs analytic {t_analytic.value} (rel={rel_err:.3e})"


# ---------------------------------------------------------------------------
# 3. Energy & angular momentum conservation over 10 orbits (drag off, <= 1e-9 rel)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body_id, altitude_m, eccentricity",
    [
        ("earth", 500_000.0, 0.0),
        ("mars", 400_000.0, 0.05),
        ("moon", 150_000.0, 0.1),
    ],
)
def test_energy_and_angular_momentum_conserved_over_10_orbits(
    body_id: str, altitude_m: float, eccentricity: float
):
    """Two-body drag-off orbit: specific energy and angular momentum conserved <= 1e-9 rel over 10 orbits."""
    planet = PlanetModel.from_body(body_id)
    r_peri = planet.equatorial_radius_m + altitude_m
    a = r_peri / (1.0 - eccentricity)
    v_peri = math.sqrt(planet.mu * (2.0 / r_peri - 1.0 / a))
    t_orbit = 2.0 * math.pi * math.sqrt((a**3) / planet.mu)

    # Inclined 3D state to exercise all 3 Cartesian components
    inc = math.radians(35.0)
    initial = State(
        r=(r_peri, 0.0, 0.0),
        v=(0.0, v_peri * math.cos(inc), v_peri * math.sin(inc)),
        m=1_200.0,
        t=0.0,
    )

    e0 = specific_mechanical_energy(initial, planet, include_j2=False)
    h0 = specific_angular_momentum_norm(initial)
    h0_vec = specific_angular_momentum(initial)
    assert e0.badge is Badge.SIM
    assert h0.badge is Badge.SIM

    # 600 steps per orbit x 10 orbits -> RK4 O(dt^4) drift well below 1e-9 rel
    steps_per_orbit = 600
    n_orbits = 10
    dt = t_orbit / steps_per_orbit

    def a_fn(s: State):
        return accel(s, planet, None, include_j2=False, drag=None, srp=None)

    cur = initial
    max_e_rel = 0.0
    max_h_rel = 0.0
    for step in range(steps_per_orbit * n_orbits):
        cur = rk4_step(cur, dt, a_fn)
        if (step + 1) % 60 == 0:
            e = specific_mechanical_energy(cur, planet, include_j2=False).value
            h = specific_angular_momentum_norm(cur).value
            max_e_rel = max(max_e_rel, abs(e - e0.value) / abs(e0.value))
            max_h_rel = max(max_h_rel, abs(h - h0.value) / h0.value)

    # Also check angular momentum vector direction conservation
    h_end = specific_angular_momentum(cur)
    h_vec_err = math.sqrt(sum((a_i - b_i) ** 2 for a_i, b_i in zip(h_end, h0_vec))) / h0.value

    assert max_e_rel <= 1e-9, f"{body_id}: energy drift {max_e_rel:.3e} > 1e-9 over 10 orbits"
    assert max_h_rel <= 1e-9, f"{body_id}: |h| drift {max_h_rel:.3e} > 1e-9 over 10 orbits"
    assert h_vec_err <= 1e-9, f"{body_id}: h vector drift {h_vec_err:.3e} > 1e-9 over 10 orbits"


def test_j2_total_energy_and_hz_conserved():
    """With J2 enabled (axisymmetric potential, drag off), total energy E_2body + U_J2 and h_z are conserved."""
    planet = PlanetModel.from_body("earth")
    r0 = planet.equatorial_radius_m + 600_000.0
    v0 = circular_orbit_speed(planet, r0).value
    inc = math.radians(51.6)
    initial = State(
        r=(r0, 0.0, 0.0),
        v=(0.0, v0 * math.cos(inc), v0 * math.sin(inc)),
        m=420_000.0,
        t=0.0,
    )
    e0 = specific_mechanical_energy(initial, planet, include_j2=True).value
    hz0 = specific_angular_momentum(initial)[2]

    t_orbit = circular_orbit_period(planet, r0).value
    dt = t_orbit / 500
    cur = initial
    for _ in range(500 * 3):
        cur = rk4_step(cur, dt, lambda s: accel(s, planet, None, include_j2=True))

    e_end = specific_mechanical_energy(cur, planet, include_j2=True).value
    hz_end = specific_angular_momentum(cur)[2]
    assert abs(e_end - e0) / abs(e0) <= 1e-9
    assert abs(hz_end - hz0) / abs(hz0) <= 1e-9


# ---------------------------------------------------------------------------
# 4. J2 nodal regression rate vs analytic <= 1e-3 rel
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "body_id, altitude_m, inc_deg",
    [
        ("earth", 600_000.0, 51.6),
        ("mars", 400_000.0, 45.0),
        ("moon", 200_000.0, 45.0),
    ],
)
def test_j2_nodal_regression_rate_matches_analytic_within_1e_3(
    body_id: str, altitude_m: float, inc_deg: float
):
    """Secular RAAN drift dOmega/dt under J2 matches analytic -(3/2)*n*J2*(R_eq/p)^2*cos(i) <= 1e-3 rel.

    Measures exact ascending-node crossings (z=0, vz>0) across 5 nodal periods to eliminate
    short-periodic J2 oscillations, and evaluates the first-order secular analytic formula at
    the orbit's mean radius a_mean (removing the O(J2) osculating-to-mean element shift).
    """
    planet = PlanetModel.from_body(body_id)
    r0 = planet.equatorial_radius_m + altitude_m
    v0 = circular_orbit_speed(planet, r0).value
    inc = math.radians(inc_deg)

    # Start at the ascending node: r = (r0, 0, 0), v = (0, v0*cos(i), v0*sin(i))
    initial = State(
        r=(r0, 0.0, 0.0),
        v=(0.0, v0 * math.cos(inc), v0 * math.sin(inc)),
        m=1_000.0,
        t=0.0,
    )

    t_kepler = circular_orbit_period(planet, r0).value
    steps_per_orbit = 400
    dt = t_kepler / steps_per_orbit

    def a_fn(s: State):
        return accel(s, planet, None, include_j2=True, drag=None, srp=None)

    n_nodal_orbits = 5
    node_crossings: list[tuple[float, float]] = [(0.0, 0.0)]  # (t, node longitude atan2(y, x))
    radii: list[float] = []
    prev = initial
    for _ in range(steps_per_orbit * (n_nodal_orbits + 1)):
        nxt = rk4_step(prev, dt, a_fn)
        radii.append(math.sqrt(nxt.r[0] ** 2 + nxt.r[1] ** 2 + nxt.r[2] ** 2))
        if prev.r[2] < 0.0 <= nxt.r[2] and nxt.v[2] > 0.0:
            frac = -prev.r[2] / (nxt.r[2] - prev.r[2])
            t_node = prev.t + frac * dt
            x_node = prev.r[0] + frac * (nxt.r[0] - prev.r[0])
            y_node = prev.r[1] + frac * (nxt.r[1] - prev.r[1])
            lon_node = math.atan2(y_node, x_node)
            node_crossings.append((t_node, lon_node))
            if len(node_crossings) == n_nodal_orbits + 1:
                break
        prev = nxt

    assert len(node_crossings) == n_nodal_orbits + 1
    total_domega = 0.0
    for k in range(1, len(node_crossings)):
        total_domega += _unwrap_angle_delta(node_crossings[k][1], node_crossings[k - 1][1])
    total_time = node_crossings[-1][0] - node_crossings[0][0]
    sim_rate = total_domega / total_time

    a_mean = sum(radii) / len(radii)
    analytic = j2_nodal_regression_rate(planet, a_mean, 0.0, inc)
    assert analytic.badge is Badge.SIM
    assert sim_rate < 0.0  # Prograde orbit regresses westward (dOmega/dt < 0)
    rel_err = abs(sim_rate - analytic.value) / abs(analytic.value)
    assert rel_err <= 1e-3, (
        f"{body_id}: simulated dOmega/dt={sim_rate:.6e} vs analytic {analytic.value:.6e} (rel={rel_err:.3e})"
    )


def test_j2_accel_zero_when_j2_is_zero():
    assert j2_accel((7_000_000.0, 0.0, 1_000_000.0), 3.986e14, 0.0, 6_378_137.0) == (0.0, 0.0, 0.0)


def test_raan_from_state_and_equatorial_error():
    planet = PlanetModel.from_body("earth")
    r0 = planet.equatorial_radius_m + 500_000.0
    v0 = circular_orbit_speed(planet, r0).value
    # Equatorial orbit raises ValueError
    eq = State(r=(r0, 0.0, 0.0), v=(0.0, v0, 0.0), m=100.0, t=0.0)
    with pytest.raises(ValueError, match="equatorial"):
        raan_from_state(eq)
    # Inclined orbit ascending at +X has RAAN = 0
    inc = math.radians(45.0)
    s = State(r=(r0, 0.0, 0.0), v=(0.0, v0 * math.cos(inc), v0 * math.sin(inc)), m=100.0, t=0.0)
    assert raan_from_state(s) == pytest.approx(0.0, abs=1e-12)


# ---------------------------------------------------------------------------
# 5. Bitwise determinism
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("body_id", BODY_IDS)
def test_rk4_propagation_is_bitwise_deterministic(body_id: str):
    """Repeated fixed-step RK4 runs with identical inputs yield bitwise-identical states."""
    planet = PlanetModel.from_body(body_id)
    r0 = planet.equatorial_radius_m + 200_000.0
    v0 = circular_orbit_speed(planet, r0).value
    initial = State(
        r=(r0, 1_000.0, -500.0),
        v=(-10.0, v0 * 0.8, v0 * 0.6),
        m=750.0,
        t=0.0,
    )
    drag = DragConfig(cd=2.2, area_m2=4.0, corotate_atmosphere=True)
    srp = SolarRadiationPressureConfig(enabled=True, cr=1.4, area_m2=10.0, sun_direction=(1.0, 0.2, -0.1))

    def a_fn(s: State):
        return accel(s, planet, (0.5, -0.25, 0.1), include_j2=True, drag=drag, srp=srp)

    traj_a = propagate(initial, dt=5.0, steps=200, accel_fn=a_fn, label="civilian_leo_demo")
    traj_b = propagate(initial, dt=5.0, steps=200, accel_fn=a_fn, label="civilian_leo_demo")

    assert len(traj_a) == len(traj_b) == 201
    for sa, sb in zip(traj_a, traj_b):
        assert _state_bits(sa) == _state_bits(sb)


# ---------------------------------------------------------------------------
# 6. Atmosphere density monotonic decrease, Mars W-03d linkage, Moon = 0
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("body_id", ["earth", "mars"])
def test_atmosphere_density_monotonically_decreases_with_altitude(body_id: str):
    planet = PlanetModel.from_body(body_id)
    body = load_body(body_id)
    assert atmosphere_density(planet, 0.0) == pytest.approx(body.atmosphere_density.value, rel=0.0, abs=1e-15)
    # Negative altitudes clamp to surface density (no exponential blowup)
    assert atmosphere_density(planet, -100.0) == atmosphere_density(planet, 0.0)

    altitudes = [0.0, 1_000.0, 5_000.0, 10_000.0, 25_000.0, 50_000.0, 100_000.0, 250_000.0]
    densities = [atmosphere_density(planet, h) for h in altitudes]
    assert all(d > 0.0 for d in densities)
    for earlier, later in zip(densities, densities[1:]):
        assert later < earlier
    # At 1 scale height, rho(H) = rho_0 / e
    assert atmosphere_density(planet, planet.scale_height_m) == pytest.approx(
        planet.surface_density_kg_m3 / math.e, rel=1e-12
    )
    # Extreme altitude underflows cleanly to 0.0
    assert atmosphere_density(planet, 1e9) == 0.0


def test_moon_atmosphere_density_is_zero_from_data():
    moon = PlanetModel.from_body("moon")
    body = load_body("moon")
    assert body.atmosphere_density.value == 0.0
    assert moon.surface_density_kg_m3 == 0.0
    assert moon.surface_density_badge is Badge.DEFAULT
    for h in (-10.0, 0.0, 1_000.0, 50_000.0, 500_000.0):
        assert atmosphere_density(moon, h) == 0.0


def test_mars_w03d_atmosphere_distribution_linkage():
    """Mars PlanetModel connects to W-03d uncertainty bounds & deterministic sampler."""
    bounds = parse_mars_atmosphere_uncertainty()
    nominal = PlanetModel.from_body("mars")
    assert nominal.mars_atmosphere_bounds == bounds
    assert nominal.surface_density_kg_m3 == bounds.nominal
    assert nominal.surface_density_badge is Badge.CITE

    sampled_a = PlanetModel.from_body("mars", mars_atmosphere_seed=42)
    sampled_b = PlanetModel.from_body("mars", mars_atmosphere_seed=42)
    assert _float_bits(sampled_a.surface_density_kg_m3) == _float_bits(sampled_b.surface_density_kg_m3)
    assert bounds.low <= sampled_a.surface_density_kg_m3 <= bounds.high
    assert sampled_a.surface_density_badge is Badge.ESTIMATE

    # Different seeds explore the W-03d support
    samples = {PlanetModel.from_body("mars", mars_atmosphere_seed=s).surface_density_kg_m3 for s in range(10)}
    assert len(samples) > 1
    assert all(bounds.low <= rho <= bounds.high for rho in samples)

    # Out-of-support explicit override rejected
    with pytest.raises(ValueError, match="outside W-03d support"):
        PlanetModel.from_body("mars", surface_density_override_kg_m3=bounds.high * 2.0)


# ---------------------------------------------------------------------------
# 7. Drag force, optional SRP, and vehicle_forces contract (SP-02)
# ---------------------------------------------------------------------------


def test_drag_force_formula_and_direction():
    f = drag_force((300.0, 400.0, 0.0), rho=1.0, cd=0.5, area=2.0)
    # |v| = 500; factor = -0.5 * 1.0 * 0.5 * 2.0 * 500 = -250 -> (-75000, -100000, 0)
    assert f == pytest.approx((-75_000.0, -100_000.0, 0.0), rel=1e-12)
    assert drag_force((0.0, 0.0, 0.0), rho=1.2, cd=0.5, area=1.0) == (0.0, 0.0, 0.0)
    assert drag_force((100.0, 0.0, 0.0), rho=0.0, cd=0.5, area=1.0) == (0.0, 0.0, 0.0)


def test_drag_decays_orbital_energy_on_earth_but_not_on_moon():
    drag = DragConfig(cd=2.2, area_m2=10.0)

    earth = PlanetModel.from_body("earth")
    r_e = earth.equatorial_radius_m + 120_000.0
    s_e = State(r=(r_e, 0.0, 0.0), v=(0.0, circular_orbit_speed(earth, r_e).value, 0.0), m=100.0, t=0.0)
    e_e0 = specific_mechanical_energy(s_e, earth).value
    s_e1 = propagate(s_e, dt=1.0, steps=60, accel_fn=lambda s: accel(s, earth, include_j2=False, drag=drag))[-1]
    assert specific_mechanical_energy(s_e1, earth).value < e_e0

    moon = PlanetModel.from_body("moon")
    r_m = moon.equatorial_radius_m + 10_000.0
    s_m = State(r=(r_m, 0.0, 0.0), v=(0.0, circular_orbit_speed(moon, r_m).value, 0.0), m=100.0, t=0.0)
    a_with_drag = accel(s_m, moon, include_j2=False, drag=drag)
    a_no_drag = accel(s_m, moon, include_j2=False, drag=None)
    assert a_with_drag == a_no_drag


def test_optional_srp_flag_off_vs_on():
    earth = PlanetModel.from_body("earth")
    mars = PlanetModel.from_body("mars")
    s = State(r=(earth.equatorial_radius_m + 1_000_000.0, 0.0, 0.0), v=(0.0, 7_000.0, 0.0), m=10.0, t=0.0)

    srp_off = SolarRadiationPressureConfig(enabled=False, cr=1.5, area_m2=20.0, sun_direction=(1.0, 0.0, 0.0))
    srp_on = SolarRadiationPressureConfig(enabled=True, cr=1.5, area_m2=20.0, sun_direction=(1.0, 0.0, 0.0))

    assert srp_accel(s, earth, srp_off) == (0.0, 0.0, 0.0)
    expected_earth = (earth.insolation_w_m2 / SPEED_OF_LIGHT_M_S.value) * 1.5 * 20.0 / 10.0
    assert srp_accel(s, earth, srp_on) == pytest.approx((expected_earth, 0.0, 0.0), rel=1e-12)

    # Mars insolation from data/bodies/mars.json is smaller than Earth's -> weaker SRP
    a_mars = srp_accel(s, mars, srp_on)[0]
    assert 0.0 < a_mars < expected_earth
    assert a_mars / expected_earth == pytest.approx(mars.insolation_w_m2 / earth.insolation_w_m2, rel=1e-12)

    # accel() toggles cleanly with srp.enabled
    assert accel(s, earth, srp=srp_off) == accel(s, earth, srp=None)
    a_diff = accel(s, earth, srp=srp_on)[0] - accel(s, earth, srp=srp_off)[0]
    assert a_diff == pytest.approx(expected_earth, rel=1e-12)


def test_vehicle_forces_callable_and_sequence_contract():
    """SP-02 contract: accel accepts callable force_fn(state)->Vec3 and variable mass via rk4_step."""
    moon = PlanetModel.from_body("moon")
    s = State(r=(moon.equatorial_radius_m + 50_000.0, 0.0, 0.0), v=(0.0, 1_600.0, 0.0), m=200.0, t=0.0)

    def thrust_fn(st: State):
        return (0.0, 1_000.0 if st.t < 10.0 else 0.0, 0.0)

    a_base = accel(s, moon, None, include_j2=False)
    a_thrust = accel(s, moon, thrust_fn, include_j2=False)
    assert a_thrust[0] == pytest.approx(a_base[0], rel=1e-15)
    assert a_thrust[1] - a_base[1] == pytest.approx(1_000.0 / 200.0, rel=1e-12)
    assert a_thrust[2] == pytest.approx(a_base[2], rel=1e-15)

    # Sequence of force providers sums cleanly
    a_seq = accel(s, moon, [thrust_fn, (200.0, 0.0, -400.0)], include_j2=False)
    assert a_seq[0] - a_base[0] == pytest.approx(1.0, rel=1e-12)
    assert a_seq[1] - a_base[1] == pytest.approx(5.0, rel=1e-12)
    assert a_seq[2] - a_base[2] == pytest.approx(-2.0, rel=1e-12)

    # Variable mass step
    s_next = rk4_step(s, dt=1.0, accel_fn=lambda st: accel(st, moon, thrust_fn), mass_rate_fn=lambda _st: -2.0)
    assert s_next.m == pytest.approx(198.0, rel=1e-15)


# ---------------------------------------------------------------------------
# 8. Model honesty disclosures & CB-03 weapon-name guard regression
# ---------------------------------------------------------------------------


def test_model_grade_and_out_of_model_disclosures_present():
    assert MODEL_GRADE == "L1"
    assert len(SPACE_DYNAMICS_APPROXIMATION_LABELS) >= 4
    assert len(SPACE_DYNAMICS_OUT_OF_MODEL) >= 4


@pytest.mark.parametrize(
    "forbidden_name",
    [
        "icbm_trajectory",
        "ballistic_missile",
        "cruise_missile_sim",
        "rocket_launcher_v1",
        "warhead_reentry",
        "proximity_fuze",
        "homing_guidance_loop",
        "target_lock_tracker",
        "himars_pod",
        "tomahawk_flight",
        "atacms",
        "rdx_booster",
        "미사일_궤적",
        "탄두_분리",
        "로켓런처",
        "유도탄",
    ],
)
def test_cb03_weapon_name_guard_rejects_weapon_inputs(forbidden_name: str):
    """CB-03 regression: weapon/missile/launcher/guidance/warhead names are rejected everywhere."""
    with pytest.raises(WeaponNameRejectedError):
        reject_weapon_name(forbidden_name)
    with pytest.raises(WeaponNameRejectedError):
        PlanetModel.from_body(forbidden_name)
    planet = PlanetModel.from_body("moon")
    s = State(r=(planet.equatorial_radius_m + 50_000.0, 0.0, 0.0), v=(0.0, 1_600.0, 0.0), m=100.0, t=0.0)
    with pytest.raises(WeaponNameRejectedError):
        propagate(s, dt=1.0, steps=1, accel_fn=lambda st: accel(st, planet), label=forbidden_name)


@pytest.mark.parametrize(
    "civilian_name",
    [
        "earth",
        "mars",
        "moon",
        "cubesat_leo_400km",
        "mars_orbiter_insertion",
        "lunar_gateway_halo",
        "sounding_rocket_edu",
        "water_rocket_classroom",
        "model_rocket_b6_4",
        "solar_sail_demo",
    ],
)
def test_cb03_weapon_name_guard_allows_civilian_spaceflight_names(civilian_name: str):
    assert reject_weapon_name(civilian_name) == civilian_name
