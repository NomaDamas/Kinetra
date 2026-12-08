"""M-04 (#242): procedural terrain, public DEM ingestion, and shared physics/visual heightfield parity.

Tests verify:
  - Seeded fractal noise determinism (byte-identical heightfield hash across runs & different seeds)
  - Analytic slopes, rotated/feathered ramps, and hybrid DEM + procedural blending
  - Exact piecewise-linear height queries (scalar + vectorized) and surface normal estimation
    (triangle face normal & central-difference gradient)
  - Public DEM parsing (ESRI ASCII Grid `.asc` & 2D arrays, north-up row flipping, NODATA fill)
  - V5 provenance & SPDX license enforcement (rejecting NC / unverified terms / missing license)
  - Shared physics (MuJoCo 4.0.0 `<hfield>`) and visual (`TerrainMesh`) surface parity within float32
    storage precision, plus analytical slope sliding physics on an inclined hfield across planets
    (reading gravity & ground friction strictly from `data/bodies`).
"""

from __future__ import annotations

import math

import mujoco
import numpy as np
import pytest
from pydantic import ValidationError

from kinetra_core import Badge, Source, load_body
from kinetra_engine.compiler.planet import planet_physics
from kinetra_engine.compiler.terrain_field import (
    TERRAIN_HFIELD_PREFIX,
    DemProvenance,
    ProceduralNoiseSpec,
    ProceduralTerrainSpec,
    SlopeRampFeature,
    TerrainHeightfield,
    blend_dem_with_procedural,
    build_standalone_terrain_mjcf,
    build_terrain_mesh,
    compile_terrain_hfield,
    generate_procedural_terrain,
    load_dem_array,
    load_dem_ascii_grid,
    sample_fractal_noise,
    terrain_hfield_mjcf_fragments,
    verify_physics_visual_parity,
)


def _public_dem_provenance(
    *,
    dataset_id: str = "lro_lola_sample",
    license_expr: str = "CC0-1.0",
    terms_verified: bool = True,
    badge: Badge = Badge.CITE,
) -> DemProvenance:
    source_kwargs: dict = {
        "ref": "NASA PDS LRO LOLA Gridded Data Record (GDR) sample extract, public domain US Government work",
        "locator": "LDEM_sample_tile_01",
        "url": "https://pds-geosciences.wustl.edu/missions/lro/lola.htm",
    }
    if badge is Badge.CITE:
        source_kwargs["license"] = license_expr
    return DemProvenance(
        dataset_id=dataset_id,
        title="LRO LOLA Lunar DEM Sample Tile",
        badge=badge,
        source=Source(**source_kwargs),
        vertical_datum="lunar_reference_sphere_1737400m",
        horizontal_crs="equirectangular_local_m",
        terms_verified=terms_verified,
        resolution_m=5.0,
    )


# ---------------------------------------------------------------------------
# 1. Seeded fractal noise & procedural determinism
# ---------------------------------------------------------------------------


def test_fractal_noise_is_deterministic_and_bounded_by_amplitude():
    xs = np.linspace(-25.0, 25.0, 41)
    ys = np.linspace(-20.0, 20.0, 33)
    X, Y = np.meshgrid(xs, ys)

    spec_a = ProceduralNoiseSpec(
        seed=20260401,
        octaves=5,
        base_wavelength_m=15.0,
        amplitude_m=2.5,
        lacunarity=2.1,
        persistence=0.5,
    )
    z1 = sample_fractal_noise(X, Y, spec_a)
    z2 = sample_fractal_noise(X, Y, spec_a)
    np.testing.assert_array_equal(z1, z2)
    assert float(np.max(np.abs(z1))) <= spec_a.amplitude_m + 1e-12
    assert float(np.std(z1)) > 0.1

    spec_b = ProceduralNoiseSpec(
        seed=20260402,
        octaves=5,
        base_wavelength_m=15.0,
        amplitude_m=2.5,
        lacunarity=2.1,
        persistence=0.5,
    )
    z_other = sample_fractal_noise(X, Y, spec_b)
    assert not np.allclose(z1, z_other)


def test_fractal_noise_supports_ridged_mode_and_zero_amplitude():
    xs = np.linspace(-10.0, 10.0, 21)
    ys = np.linspace(-10.0, 10.0, 21)
    X, Y = np.meshgrid(xs, ys)

    zero_spec = ProceduralNoiseSpec(seed=7, octaves=3, base_wavelength_m=10.0, amplitude_m=0.0)
    np.testing.assert_array_equal(sample_fractal_noise(X, Y, zero_spec), np.zeros_like(X))

    fbm = sample_fractal_noise(X, Y, ProceduralNoiseSpec(seed=7, octaves=4, ridge_weight=0.0))
    ridged = sample_fractal_noise(X, Y, ProceduralNoiseSpec(seed=7, octaves=4, ridge_weight=1.0))
    assert not np.allclose(fbm, ridged)
    assert np.all(np.isfinite(ridged))


def test_procedural_terrain_hash_is_order_invariant_over_ramps():
    r1 = SlopeRampFeature(
        id="ramp_east",
        center_x_m=5.0,
        center_y_m=0.0,
        yaw_rad=0.0,
        length_m=6.0,
        width_m=4.0,
        incline_rad=math.radians(12.0),
        blend_margin_m=1.0,
    )
    r2 = SlopeRampFeature(
        id="ramp_north",
        center_x_m=-5.0,
        center_y_m=4.0,
        yaw_rad=math.pi / 2.0,
        length_m=5.0,
        width_m=3.0,
        incline_rad=math.radians(8.0),
        blend_margin_m=0.5,
    )
    noise = ProceduralNoiseSpec(seed=1337, octaves=4, base_wavelength_m=12.0, amplitude_m=1.2)
    spec_1 = ProceduralTerrainSpec(
        id="canyon_run",
        rows=33,
        cols=33,
        x_min_m=-20.0,
        x_max_m=20.0,
        y_min_m=-20.0,
        y_max_m=20.0,
        noise=noise,
        ramps=(r1, r2),
    )
    spec_2 = ProceduralTerrainSpec(
        id="canyon_run",
        rows=33,
        cols=33,
        x_min_m=-20.0,
        x_max_m=20.0,
        y_min_m=-20.0,
        y_max_m=20.0,
        noise=noise,
        ramps=(r2, r1),
    )
    t1 = generate_procedural_terrain(spec_1)
    t2 = generate_procedural_terrain(spec_2)
    assert t1.content_hash == t2.content_hash
    np.testing.assert_array_equal(t1.heights, t2.heights)
    assert t1.seed == 1337
    assert t1.kind == "procedural"


# ---------------------------------------------------------------------------
# 2. Analytic slopes, ramps, height queries, and normal estimation
# ---------------------------------------------------------------------------


def test_tilted_plane_height_and_normal_match_exact_analytics():
    sx, sy = 0.25, -0.15
    base_z = 3.5
    spec = ProceduralTerrainSpec(
        id="plane_slope",
        rows=17,
        cols=21,
        x_min_m=-10.0,
        x_max_m=30.0,
        y_min_m=-8.0,
        y_max_m=12.0,
        base_elevation_m=base_z,
        global_slope_x=sx,
        global_slope_y=sy,
    )
    field = generate_procedural_terrain(spec)

    # Expected unit normal: (-sx, -sy, 1) / sqrt(sx^2 + sy^2 + 1)
    inv_len = 1.0 / math.sqrt(sx * sx + sy * sy + 1.0)
    expected_n = (-sx * inv_len, -sy * inv_len, inv_len)
    expected_slope = math.acos(expected_n[2])

    cx, cy = field.center_x_m, field.center_y_m
    probe_pts = [(-9.5, -7.2), (0.0, 0.0), (10.3, 2.7), (25.1, 11.4)]
    for x, y in probe_pts:
        expected_h = base_z + sx * (x - cx) + sy * (y - cy)
        sample_tri = field.sample(x, y, normal_method="triangle")
        sample_cd = field.sample(x, y, normal_method="central_diff")

        assert sample_tri.in_bounds is True
        assert sample_tri.height_m == pytest.approx(expected_h, abs=1e-12)
        assert sample_tri.slope_rad == pytest.approx(expected_slope, abs=1e-12)
        np.testing.assert_allclose(sample_tri.normal, expected_n, atol=1e-12)
        np.testing.assert_allclose(sample_cd.normal, expected_n, atol=1e-12)

    # Vectorized query matches scalar query identically
    xs = np.array([p[0] for p in probe_pts])
    ys = np.array([p[1] for p in probe_pts])
    vec_h = field.heights_at(xs, ys)
    for idx, (x, y) in enumerate(probe_pts):
        assert vec_h[idx] == pytest.approx(field.height_at(x, y), abs=1e-14)


def test_rotated_ramp_feature_elevation_and_normal_direction():
    theta = math.radians(15.0)
    yaw = math.radians(30.0)
    length = 10.0
    width = 8.0
    ramp = SlopeRampFeature(
        id="test_ramp",
        center_x_m=0.0,
        center_y_m=0.0,
        yaw_rad=yaw,
        length_m=length,
        width_m=width,
        incline_rad=theta,
        base_height_m=0.0,
        blend_margin_m=0.0,
        mode="replace",
    )
    spec = ProceduralTerrainSpec(
        id="ramp_only",
        rows=81,
        cols=81,
        x_min_m=-10.0,
        x_max_m=10.0,
        y_min_m=-10.0,
        y_max_m=10.0,
        ramps=(ramp,),
    )
    field = generate_procedural_terrain(spec)

    # Centre of ramp sits at local_x = 0 -> run = length/2 -> z = (length/2)*tan(theta)
    s_center = field.sample(0.0, 0.0, normal_method="triangle")
    assert s_center.height_m == pytest.approx((length / 2.0) * math.tan(theta), abs=1e-12)

    expected_n = (
        -math.sin(theta) * math.cos(yaw),
        -math.sin(theta) * math.sin(yaw),
        math.cos(theta),
    )
    np.testing.assert_allclose(s_center.normal, expected_n, atol=1e-10)
    assert s_center.slope_rad == pytest.approx(theta, abs=1e-10)

    # Far outside footprint stays at base elevation 0.0
    assert field.height_at(-9.0, -9.0) == pytest.approx(0.0, abs=1e-12)


def test_out_of_bounds_clamp_vs_raise():
    spec = ProceduralTerrainSpec(
        id="bounds_test",
        rows=5,
        cols=5,
        x_min_m=0.0,
        x_max_m=4.0,
        y_min_m=0.0,
        y_max_m=4.0,
        global_slope_x=1.0,
    )
    field = generate_procedural_terrain(spec)
    s = field.sample(10.0, 2.0, clamp=True)
    assert s.in_bounds is False
    assert s.height_m == pytest.approx(field.height_at(4.0, 2.0), abs=1e-12)

    with pytest.raises(ValueError, match="outside terrain bounds"):
        field.height_at(10.0, 2.0, clamp=False)

    with pytest.raises(ValueError, match="outside terrain bounds"):
        field.heights_at(np.array([1.0, 10.0]), np.array([1.0, 2.0]), clamp=False)


# ---------------------------------------------------------------------------
# 3. Public DEM loading, NODATA filling, V5 provenance & SPDX license gates
# ---------------------------------------------------------------------------


def test_dem_ascii_grid_loads_north_up_and_fills_nodata():
    # North row (y_max) has higher elevations [10, 12, 14, 16]; south row (y_min) has [0, 2, 4, 6].
    # One NODATA (-9999) in the middle should be deterministically filled from nearest valid cell.
    asc = """
    ncols 4
    nrows 3
    xllcorner 100.0
    yllcorner 200.0
    cellsize 2.0
    NODATA_value -9999
    10.0 12.0 14.0 16.0
    5.0 -9999 9.0 11.0
    0.0 2.0 4.0 6.0
    """
    prov = _public_dem_provenance()
    dem = load_dem_ascii_grid(asc, provenance=prov, recenter_xy=True)

    assert dem.kind == "dem"
    assert dem.rows == 3 and dem.cols == 4
    assert dem.dx_m == pytest.approx(2.0)
    assert dem.dy_m == pytest.approx(2.0)
    assert (dem.x_min_m, dem.x_max_m) == (-3.0, 3.0)
    assert (dem.y_min_m, dem.y_max_m) == (-2.0, 2.0)

    # South-west corner (x_min, y_min) = 0.0; north-east corner (x_max, y_max) = 16.0
    assert dem.height_at(-3.0, -2.0) == pytest.approx(0.0)
    assert dem.height_at(3.0, -2.0) == pytest.approx(6.0)
    assert dem.height_at(-3.0, 2.0) == pytest.approx(10.0)
    assert dem.height_at(3.0, 2.0) == pytest.approx(16.0)
    # Filled NODATA cell is finite and equals one of its 4-connected neighbours (2, 5, 9, or 12)
    filled = dem.height_at(-1.0, 0.0)
    assert math.isfinite(filled) and filled in {2.0, 5.0, 9.0, 12.0}

    summary = dem.to_summary_dict()
    assert summary["badge"] == "cite"
    assert summary["dem_provenance"]["dataset_id"] == "lro_lola_sample"
    assert summary["dem_provenance"]["terms_verified"] is True


def test_dem_provenance_enforces_spdx_allowlist_and_terms_verification():
    # Reject unverified usage terms
    with pytest.raises(ValidationError, match="terms_verified=True"):
        _public_dem_provenance(terms_verified=False)

    # Reject non-commercial / banned SPDX tokens (V5)
    with pytest.raises(ValidationError, match="허용하지 않는 라이선스"):
        _public_dem_provenance(license_expr="CC-BY-NC-4.0")

    # Reject unknown license identifier
    with pytest.raises(ValidationError, match="허용 목록에 없는 라이선스"):
        _public_dem_provenance(license_expr="Proprietary-DEM-1.0")

    # Reject cite without license
    with pytest.raises(ValidationError, match="SPDX source.license"):
        DemProvenance(
            dataset_id="missing_lic",
            title="Missing license DEM",
            badge=Badge.CITE,
            source=Source(ref="Some DEM", url="https://example.org/dem"),
            terms_verified=True,
        )


def test_blend_dem_with_procedural_preserves_provenance_and_adds_detail():
    base_grid = np.array(
        [
            [4.0, 4.5, 5.0, 5.5, 6.0],
            [3.0, 3.5, 4.0, 4.5, 5.0],
            [2.0, 2.5, 3.0, 3.5, 4.0],
            [1.0, 1.5, 2.0, 2.5, 3.0],
            [0.0, 0.5, 1.0, 1.5, 2.0],
        ],
        dtype=np.float64,
    )
    dem = load_dem_array(base_grid, cellsize_m=4.0, provenance=_public_dem_provenance())
    detail = ProceduralNoiseSpec(seed=99, octaves=3, base_wavelength_m=6.0, amplitude_m=0.4)
    hybrid = blend_dem_with_procedural(dem, detail_noise=detail)

    assert hybrid.kind == "hybrid"
    assert hybrid.dem_provenance == dem.dem_provenance
    assert hybrid.seed == 99
    diff = np.abs(hybrid.heights - dem.heights)
    assert float(np.max(diff)) > 0.01
    assert float(np.max(diff)) <= detail.amplitude_m + 1e-12


# ---------------------------------------------------------------------------
# 4. Shared physics (MuJoCo <hfield>) & visual (TerrainMesh) height parity
# ---------------------------------------------------------------------------


def test_visual_mesh_matches_heightfield_and_has_outward_normals():
    spec = ProceduralTerrainSpec(
        id="mesh_check",
        rows=15,
        cols=19,
        x_min_m=-12.0,
        x_max_m=18.0,
        y_min_m=-9.0,
        y_max_m=15.0,
        noise=ProceduralNoiseSpec(seed=512, octaves=4, base_wavelength_m=10.0, amplitude_m=2.0),
    )
    field = generate_procedural_terrain(spec)
    mesh = build_terrain_mesh(field)

    assert mesh.vertices.shape == (15 * 19, 3)
    assert mesh.normals.shape == (15 * 19, 3)
    assert mesh.indices.shape == (2 * 14 * 18, 3)
    assert mesh.content_hash == field.content_hash

    # Every visual mesh vertex sits at exact height_at(x, y)
    for vx, vy, vz in mesh.vertices:
        assert vz == pytest.approx(field.height_at(float(vx), float(vy)), abs=1e-13)

    # Every vertex normal is unit-length and points upward (+Z > 0)
    norms = np.linalg.norm(mesh.normals, axis=1)
    np.testing.assert_allclose(norms, 1.0, atol=1e-12)
    assert np.all(mesh.normals[:, 2] > 0.0)

    # Every triangle has positive Z cross product (CCW seen from +Z)
    p0 = mesh.vertices[mesh.indices[:, 0]]
    p1 = mesh.vertices[mesh.indices[:, 1]]
    p2 = mesh.vertices[mesh.indices[:, 2]]
    cross_z = np.cross(p1 - p0, p2 - p0)[:, 2]
    assert np.all(cross_z > 0.0)


@pytest.mark.parametrize("case_name", ["procedural_fractal", "flat_dem", "hybrid_dem_ramp"])
def test_mujoco_hfield_and_visual_mesh_share_identical_heights(case_name: str):
    """DoD core check: physics (MuJoCo <hfield> raycast) == visual mesh / sampler elevation."""
    planet = load_body("mars")
    phys = planet_physics("mars")

    if case_name == "procedural_fractal":
        field = generate_procedural_terrain(
            ProceduralTerrainSpec(
                id="mars_ridge",
                rows=25,
                cols=29,
                x_min_m=-15.0,
                x_max_m=25.0,
                y_min_m=-12.0,
                y_max_m=18.0,
                base_elevation_m=-2.0,
                global_slope_x=0.08,
                noise=ProceduralNoiseSpec(
                    seed=4242, octaves=4, base_wavelength_m=14.0, amplitude_m=3.2, ridge_weight=0.35
                ),
            )
        )
    elif case_name == "flat_dem":
        flat = np.full((9, 9), 4.25, dtype=np.float64)
        field = load_dem_array(flat, cellsize_m=2.0, provenance=_public_dem_provenance(dataset_id="flat_tile"))
    else:
        asc = """
        ncols 11
        nrows 11
        xllcorner 0.0
        yllcorner 0.0
        cellsize 2.0
        """ + "\n".join(
            " ".join(f"{0.2 * r + 0.15 * c + 0.3 * math.sin(r * 0.7) * math.cos(c * 0.5):.4f}" for c in range(11))
            for r in range(11)
        )
        dem = load_dem_ascii_grid(asc, provenance=_public_dem_provenance(dataset_id="crater_tile"))
        ramp = SlopeRampFeature(
            id="access_ramp",
            center_x_m=0.0,
            center_y_m=0.0,
            yaw_rad=0.4,
            length_m=8.0,
            width_m=6.0,
            incline_rad=math.radians(10.0),
            blend_margin_m=1.5,
        )
        field = blend_dem_with_procedural(
            dem,
            detail_noise=ProceduralNoiseSpec(seed=777, octaves=3, base_wavelength_m=5.0, amplitude_m=0.35),
            ramps=(ramp,),
        )

    mesh = build_terrain_mesh(field)
    asset = compile_terrain_hfield(field)
    assert asset.asset_name == TERRAIN_HFIELD_PREFIX + field.terrain_id
    assert asset.content_hash == mesh.content_hash == field.content_hash

    max_err, rms_err = verify_physics_visual_parity(
        field,
        gravity_vector=phys.gravity_vector,
        friction_mu=planet.ground_friction.value.value,
        probe_grid=25,
    )
    # MuJoCo stores hfield_data as float32 -> expected parity < 5e-6 m
    assert max_err < 5e-6, f"{case_name}: max physics/visual height mismatch = {max_err} m"
    assert rms_err < 2e-6, f"{case_name}: rms physics/visual height mismatch = {rms_err} m"


def test_hfield_mjcf_fragments_are_byte_identical_across_calls():
    field = generate_procedural_terrain(
        ProceduralTerrainSpec(
            id="det_check",
            rows=9,
            cols=9,
            x_min_m=-4.0,
            x_max_m=4.0,
            y_min_m=-4.0,
            y_max_m=4.0,
            noise=ProceduralNoiseSpec(seed=101, octaves=3, base_wavelength_m=5.0, amplitude_m=0.8),
        )
    )
    mu = load_body("moon").ground_friction.value.value
    a1 = compile_terrain_hfield(field)
    a2 = compile_terrain_hfield(field)
    assert terrain_hfield_mjcf_fragments(a1, friction_mu=mu) == terrain_hfield_mjcf_fragments(a2, friction_mu=mu)


@pytest.mark.parametrize("planet_id", ["earth", "mars", "moon"])
def test_block_sliding_on_inclined_hfield_matches_analytical_acceleration(planet_id: str):
    """End-to-end physics check: a block on a sloped hfield accelerates at g(sin(theta) - mu cos(theta)),
    using planet gravity and ground friction directly from `data/bodies` (no hardcoded constants)."""
    body = load_body(planet_id)
    phys = planet_physics(planet_id)
    g = body.gravity.value
    mu = body.ground_friction.value.value
    theta = math.atan(mu) + math.radians(6.0)

    field = generate_procedural_terrain(
        ProceduralTerrainSpec(
            id=f"{planet_id}_slope",
            rows=17,
            cols=17,
            x_min_m=-10.0,
            x_max_m=10.0,
            y_min_m=-10.0,
            y_max_m=10.0,
            global_slope_x=math.tan(theta),
        )
    )

    side, thick = 0.1, 0.02
    ixx = (side * side + thick * thick) / 12.0
    izz = (side * side + side * side) / 12.0
    x0, y0 = 0.6, 0.3
    surface_z = field.height_at(x0, y0)
    normal = np.array(field.normal_at(x0, y0), dtype=np.float64)
    centre = np.array([x0, y0, surface_z]) + normal * (thick / 2.0)
    qy = (math.cos(-theta / 2.0), 0.0, math.sin(-theta / 2.0), 0.0)

    block_xml = (
        f'    <body name="block" pos="{float(centre[0])!r} {float(centre[1])!r} {float(centre[2])!r}" '
        f'quat="{qy[0]!r} {qy[1]!r} {qy[2]!r} {qy[3]!r}">\n'
        f'      <inertial pos="0 0 0" mass="1.0" diaginertia="{ixx!r} {ixx!r} {izz!r}"/>\n'
        '      <freejoint name="block_free"/>\n'
        f'      <geom name="block_box" type="box" size="{side / 2.0!r} {side / 2.0!r} {thick / 2.0!r}" friction="1.0" priority="0"/>\n'
        "    </body>"
    )
    xml = build_standalone_terrain_mjcf(
        field,
        gravity_vector=phys.gravity_vector,
        friction_mu=mu,
        extra_worldbody_xml=block_xml,
    )
    model = mujoco.MjModel.from_xml_string(xml)
    data = mujoco.MjData(model)

    uphill = np.array([math.cos(theta), 0.0, math.sin(theta)], dtype=np.float64)
    ts, vs = [], []
    steps = round(1.0 / model.opt.timestep)
    for _ in range(steps):
        mujoco.mj_step(model, data)
        ts.append(data.time)
        vs.append(-float(np.dot(data.qvel[:3], uphill)))

    t_arr = np.asarray(ts)
    v_arr = np.asarray(vs)
    window = t_arr >= 0.2
    accel = float(np.polyfit(t_arr[window], v_arr[window], 1)[0])
    mu_measured = (math.sin(theta) - accel / g) / math.cos(theta)
    assert mu_measured == pytest.approx(mu, rel=5e-3)
