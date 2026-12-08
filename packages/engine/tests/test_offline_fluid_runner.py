"""FL-06: offline particle/grid fluid runner (`-k offline_fluid`).

Verifies the offline fluid runner architecture (`kinetra_engine.fluid.offline_runner`):
1. Strict V1 / FL-07 honesty contract: `is_verdict is False`, `verdict is None`,
   `banner_ko == "연구 실행(유체): 판정이 아닙니다"`, `grade` restricted to
   `R-FL-0` / `R-FL-1` / `R-FL-2`, and `p_success` structurally absent / rejected.
2. V5 constant injection: gravity loaded from `kinetra_core.load_body`, liquid density
   and viscosity loaded from `kinetra_core.load_liquid` (or explicit user-declared values
   with real source ref). Non-natural surface liquids on Mars/Moon carry explicit warnings.
3. P0-09 resource guard & hard budget caps: blocks execution when `resource_guard.py`
   returns exit code 2 (block) or 3 (error); enforces particle/cell count, physical
   duration, timeout, and artifact disk budgets; refuses excluded engines
   (`openfoam`, `fluidx3d`).
4. `ReferenceShallowWaterBackend`: deterministic replay hashes across repeated runs,
   exact water volume conservation, gravity-dependent dam-break wave speed across
   Earth / Mars / Moon, density-dependent downstream wall impact force across
   freshwater / seawater, M1 one-way kinematic body wake coupling, and two-resolution
   convergence studies (`R-FL-0` -> `R-FL-1` / `R-FL-2`).
5. `SubprocessFluidBackend`: process-isolated JSON worker execution, injected physical
   constants verification inside the child process, raw temporary particle cleanup,
   artifact size cap, timeout handling, malformed output rejection, and replay JSON
   round-trip save/load.
"""

from __future__ import annotations

import json
import sys
import textwrap
from pathlib import Path

import pytest

from kinetra_core import BODY_IDS, LIQUID_IDS, Project, load_body, load_liquid
from kinetra_engine.fluid.buoyancy import WaterColumn
from kinetra_engine.fluid.offline_runner import (
    DEFAULT_MAX_DURATION_S,
    DEFAULT_MAX_PARTICLES,
    OFFLINE_FLUID_BANNER_KO,
    OFFLINE_FLUID_BENCHMARK_NONE_KO,
    OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO,
    OFFLINE_FLUID_GRADE_LABELS,
    OFFLINE_FLUID_OUT_OF_SCOPE,
    RESOURCE_GUARD_BLOCK_EXIT_CODE,
    RESOURCE_GUARD_ERROR_EXIT_CODE,
    BenchmarkReference,
    ConvergenceRecord,
    EngineMetadata,
    FluidBackendError,
    FluidBudget,
    FluidBudgetExceededError,
    FluidDiscretization,
    FluidDomain,
    FluidRigidBodyInput,
    KinematicPoseSample,
    OfflineFluidJob,
    OfflineFluidResult,
    OfflineFluidRunner,
    ReferenceShallowWaterBackend,
    ResourceGuardBlockedError,
    ResourceGuardReport,
    SubprocessFluidBackend,
    resolve_fluid_properties,
    run_resource_guard,
)

SRC = {"ref": "FL-06 test fixture: value chosen by the test", "locator": "test_offline_fluid_runner.py"}


def _passing_guard(profile: str, path: Path | None) -> ResourceGuardReport:
    return ResourceGuardReport(
        profile=profile,
        verdict="pass",
        exit_code=0,
        ssd_free_gib=25.0,
        swap_used_pct=5.0,
        memory_pressure="normal",
        detail="test pass",
    )


def _dam_break_job(
    *,
    job_id: str = "dam-break-1",
    planet_id: str = "earth",
    liquid_id: str = "freshwater",
    length_m: float = 2.0,
    width_m: float = 0.4,
    height_m: float = 1.0,
    water_len_m: float = 0.6,
    water_depth_m: float = 0.5,
    dx_m: float = 0.05,
    dt_s: float = 0.005,
    duration_s: float = 0.4,
    output_fps: float = 20.0,
    seed: int = 42,
    precision: str = "float64",
    coupling_mode: str = "none",
    rigid_bodies: tuple[FluidRigidBodyInput, ...] = (),
    budget: FluidBudget | None = None,
    declared_density_kg_m3: float | None = None,
    declared_viscosity_pa_s: float | None = None,
    declared_source_ref: str | None = None,
) -> OfflineFluidJob:
    return OfflineFluidJob(
        job_id=job_id,
        scene_name="dry-bed-dam-break",
        domain=FluidDomain(
            length_m=length_m,
            width_m=width_m,
            height_m=height_m,
            initial_water_length_m=water_len_m,
            initial_water_depth_m=water_depth_m,
        ),
        discretization=FluidDiscretization(
            dx_m=dx_m,
            dt_s=dt_s,
            duration_s=duration_s,
            output_fps=output_fps,
        ),
        planet_id=planet_id,
        liquid_id=liquid_id,
        coupling_mode=coupling_mode,  # type: ignore[arg-type]
        rigid_bodies=rigid_bodies,
        seed=seed,
        precision=precision,  # type: ignore[arg-type]
        budget=budget or FluidBudget(),
        declared_density_kg_m3=declared_density_kg_m3,
        declared_viscosity_pa_s=declared_viscosity_pa_s,
        declared_source_ref=declared_source_ref,
    )


def _minimal_project(planet: str = "earth") -> Project:
    def _q(val: float, unit: str) -> dict:
        return {"value": val, "unit": unit, "badge": "declared", "source": SRC}

    def _ax(v: float) -> dict:
        return {"offset": v, "terms": []}

    material = {
        "id": "mat",
        "name": "Test solid",
        "density": _q(500.0, "kg/m^3"),
        "yield_strength": _q(1.0e7, "Pa"),
        "elastic_modulus": _q(1.0e9, "Pa"),
        "friction": _q(0.5, "1"),
    }
    part = {
        "id": "hull",
        "name": "hull",
        "parameters": [],
        "snap_points": [],
        "shape": {
            "badge": "declared",
            "source": SRC,
            "components": [
                {
                    "id": "box",
                    "operation": "add",
                    "primitive": {"kind": "box", "size_x": _ax(0.4), "size_y": _ax(0.3), "size_z": _ax(0.2)},
                    "position": {"x": _ax(0.0), "y": _ax(0.0), "z": _ax(0.0)},
                }
            ],
        },
    }
    inst = {
        "id": "boat",
        "part": "hull",
        "material": "mat",
        "pose": {
            "badge": "declared",
            "source": SRC,
            "position": {"x": 0.0, "y": 0.0, "z": 0.1},
            "orientation": {"x": 0.0, "y": 0.0, "z": 0.0, "w": 1.0},
        },
    }
    return Project.model_validate(
        {
            "design": {"materials": [material], "parts": [part], "instances": [inst], "joints": []},
            "world": {"planet": planet},
        }
    )


# ---------------------------------------------------------------------------
# 1. Constant injection (V5: load_body + load_liquid, Mars/Moon warnings)
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("planet_id", BODY_IDS)
@pytest.mark.parametrize("liquid_id", LIQUID_IDS)
def test_offline_fluid_resolves_constants_from_data_files(planet_id: str, liquid_id: str) -> None:
    props = resolve_fluid_properties(planet_id, liquid_id)
    body = load_body(planet_id)
    liquid = load_liquid(liquid_id)

    assert props.gravity_m_s2 == body.gravity.value
    assert props.gravity_badge == body.gravity.badge.value
    assert props.gravity_source_ref == body.gravity.source.ref
    assert props.density_kg_m3 == liquid.density.value
    assert props.density_badge == liquid.density.badge.value
    assert props.dynamic_viscosity_pa_s == liquid.dynamic_viscosity.value
    assert props.viscosity_badge == liquid.dynamic_viscosity.badge.value

    if planet_id == "earth":
        assert props.is_natural_surface_liquid is True
        assert props.planetary_liquid_warning is None
    else:
        assert props.is_natural_surface_liquid is False
        assert props.planetary_liquid_warning is not None
        assert "표면에 안정한 액체 물 없음" in props.planetary_liquid_warning


def test_offline_fluid_user_declared_liquid_requires_real_source() -> None:
    props = resolve_fluid_properties(
        "mars",
        "custom_brine",
        declared_density_kg_m3=1180.0,
        declared_viscosity_pa_s=0.0025,
        declared_source_ref="User experiment: Mars perchlorate brine assumption",
    )
    assert props.density_kg_m3 == 1180.0
    assert props.density_badge == "declared"
    assert props.viscosity_badge == "declared"
    assert props.is_natural_surface_liquid is False
    assert props.planetary_liquid_warning is not None

    with pytest.raises(ValueError, match="declared_source_ref"):
        resolve_fluid_properties(
            "earth",
            "custom_brine",
            declared_density_kg_m3=1180.0,
            declared_viscosity_pa_s=0.0025,
            declared_source_ref="TBD",
        )

    with pytest.raises(ValueError, match="requires both"):
        resolve_fluid_properties("earth", "methane")


# ---------------------------------------------------------------------------
# 2. Resource guard (P0-09) & budget caps & excluded engines
# ---------------------------------------------------------------------------


def test_offline_fluid_real_resource_guard_integration() -> None:
    report = run_resource_guard("heavy")
    assert report.profile == "heavy"
    assert report.verdict in ("pass", "warn", "block")
    assert report.exit_code in (0, RESOURCE_GUARD_BLOCK_EXIT_CODE)
    assert report.ssd_free_gib is not None and report.ssd_free_gib >= 0.0


def test_offline_fluid_resource_guard_blocks_before_backend_runs() -> None:
    called = False

    class CountingBackend(ReferenceShallowWaterBackend):
        def execute(self, job, properties, *, work_dir):
            nonlocal called
            called = True
            return super().execute(job, properties, work_dir=work_dir)

    def blocked_guard(profile: str, path: Path | None) -> ResourceGuardReport:
        return ResourceGuardReport(
            profile=profile,
            verdict="block",
            exit_code=RESOURCE_GUARD_BLOCK_EXIT_CODE,
            ssd_free_gib=4.2,
            detail="ssd_free: 4.2 GiB 남음 (10 GiB 미만이면 차단)",
        )

    runner = OfflineFluidRunner(CountingBackend(), guard_checker=blocked_guard)
    with pytest.raises(ResourceGuardBlockedError) as exc_info:
        runner.run(_dam_break_job())

    assert exc_info.value.exit_code == RESOURCE_GUARD_BLOCK_EXIT_CODE
    assert exc_info.value.verdict == "block"
    assert called is False


def test_offline_fluid_resource_guard_measurement_error_also_blocks() -> None:
    def error_guard(profile: str, path: Path | None) -> ResourceGuardReport:
        return ResourceGuardReport(
            profile=profile,
            verdict="error",
            exit_code=RESOURCE_GUARD_ERROR_EXIT_CODE,
            detail="/proc/pressure/memory unavailable",
        )

    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=error_guard)
    with pytest.raises(ResourceGuardBlockedError) as exc_info:
        runner.run(_dam_break_job())
    assert exc_info.value.exit_code == RESOURCE_GUARD_ERROR_EXIT_CODE


def test_offline_fluid_resource_guard_blocks_with_custom_strict_toml(tmp_path: Path) -> None:
    strict_cfg = tmp_path / "strict_guard.toml"
    strict_cfg.write_text(
        textwrap.dedent(
            """\
            [profiles.heavy]
            badge = "기본값"
            ssd_free_gib_block_below = 9999999
            swap_used_pct_warn_at = 90
            memory_pressure_warn_at = "warn"
            memory_pressure_block_at = "critical"
            linux_psi_full_avg10_warn = 5.0
            linux_psi_full_avg10_critical = 20.0
            """
        ),
        encoding="utf-8",
    )
    report = run_resource_guard("heavy", check_path=tmp_path, config_path=strict_cfg)
    assert report.verdict == "block"
    assert report.exit_code == RESOURCE_GUARD_BLOCK_EXIT_CODE
    assert report.passed is False


def test_offline_fluid_budget_rejects_excessive_duration_and_particles() -> None:
    with pytest.raises(FluidBudgetExceededError, match="max_duration_s"):
        _dam_break_job(duration_s=DEFAULT_MAX_DURATION_S + 1.0)

    with pytest.raises(FluidBudgetExceededError, match="max_particles"):
        _dam_break_job(
            dx_m=0.005,
            budget=FluidBudget(max_particles=500),
        )

    assert DEFAULT_MAX_PARTICLES == 200_000
    assert DEFAULT_MAX_DURATION_S == 5.0


@pytest.mark.parametrize("forbidden", ["OpenFOAM", "openfoam", "FluidX3D", "fluidx3d", "fluid_x3d"])
def test_offline_fluid_rejects_policy_excluded_engines(forbidden: str) -> None:
    with pytest.raises(FluidBudgetExceededError, match="excluded"):
        SubprocessFluidBackend(
            command=[sys.executable, "-c", "pass"],
            engine_name=forbidden,
            engine_version="1.0.0",
            license_spdx="GPL-3.0-or-later",
        )

    with pytest.raises(FluidBudgetExceededError, match="excluded"):
        EngineMetadata(
            name=forbidden,
            version="1.0.0",
            solver_method="WCSPH",
            coupling_mode="none",
            license_spdx="GPL-3.0-or-later",
        )


# ---------------------------------------------------------------------------
# 3. ReferenceShallowWaterBackend physics, determinism, & R-FL contract
# ---------------------------------------------------------------------------


def test_offline_fluid_reference_backend_runs_deterministically_and_enforces_honesty() -> None:
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    job = _dam_break_job(seed=7, duration_s=0.45, dx_m=0.04)

    res1 = runner.run(job)
    res2 = runner.run(job)

    # Bit-identical deterministic replay
    assert res1.replay_hash == res2.replay_hash
    assert res1.frames == res2.frames

    # Strict V1 / FL-07 honesty contract
    assert res1.grade == "R-FL-0"
    assert res1.is_verdict is False
    assert res1.verdict is None
    assert not hasattr(res1, "p_success")
    assert res1.banner_ko == OFFLINE_FLUID_BANNER_KO == "연구 실행(유체): 판정이 아닙니다"
    assert res1.grade_label_ko == OFFLINE_FLUID_GRADE_LABELS["R-FL-0"]
    assert res1.convergence.checked is False
    assert OFFLINE_FLUID_CONVERGENCE_UNCHECKED_KO in res1.convergence.summary_ko
    assert res1.benchmark_summary_ko == OFFLINE_FLUID_BENCHMARK_NONE_KO
    assert res1.out_of_scope == OFFLINE_FLUID_OUT_OF_SCOPE
    assert res1.run_count == 1
    assert res1.seed == 7
    assert "p_success" not in res1.to_dict()

    # Physical behavior: dam-break wave advances while conserving total water volume
    assert res1.frames[0].wave_front_x_m == pytest.approx(0.6, abs=0.05)
    assert res1.frames[-1].wave_front_x_m > res1.frames[0].wave_front_x_m + 0.5
    assert res1.volume_conservation_error_rel() < 1e-6

    # Replay lookup by timestamp
    mid = res1.replay_at(0.2)
    assert abs(mid.time_s - 0.2) <= 0.05


def test_offline_fluid_gravity_injection_scales_wave_speed_across_planets() -> None:
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    fronts: dict[str, float] = {}
    for planet in ("earth", "mars", "moon"):
        res = runner.run(
            _dam_break_job(
                job_id=f"dam-{planet}",
                planet_id=planet,
                length_m=3.0,
                water_len_m=0.6,
                water_depth_m=0.5,
                dx_m=0.04,
                duration_s=0.35,
            )
        )
        fronts[planet] = res.frames[-1].wave_front_x_m
        assert res.properties.gravity_m_s2 == load_body(planet).gravity.value
        if planet != "earth":
            assert res.properties.planetary_liquid_warning is not None

    # Higher gravity drives faster dam-break propagation: Earth > Mars > Moon
    assert fronts["earth"] > fronts["mars"] > fronts["moon"]


def test_offline_fluid_liquid_density_injection_scales_wall_impact_force() -> None:
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    fw = runner.run(
        _dam_break_job(
            job_id="impact-fw",
            liquid_id="freshwater",
            length_m=1.2,
            water_len_m=0.8,
            water_depth_m=0.5,
            dx_m=0.04,
            duration_s=0.4,
        )
    )
    sw = runner.run(
        _dam_break_job(
            job_id="impact-sw",
            liquid_id="seawater",
            length_m=1.2,
            water_len_m=0.8,
            water_depth_m=0.5,
            dx_m=0.04,
            duration_s=0.4,
        )
    )
    rho_ratio = load_liquid("seawater").density.value / load_liquid("freshwater").density.value
    assert fw.max_boundary_force_n() > 0.0
    assert sw.max_boundary_force_n() / fw.max_boundary_force_n() == pytest.approx(rho_ratio, rel=0.01)


def test_offline_fluid_project_and_water_column_adapter_with_one_way_kinematic_body() -> None:
    project = _minimal_project("earth")
    water = WaterColumn(
        id="harbor-basin",
        liquid_id="seawater",
        density=load_liquid("seawater").density.value,
        x=0.0,
        y=0.0,
        yaw=0.0,
        length=2.0,
        width=1.0,
        surface_elevation=0.0,
        depth=0.4,
    )
    body_in = FluidRigidBodyInput(
        body_id="boat",
        mass_kg=40.0,
        size_xyz_m=(0.4, 0.3, 0.2),
        initial_position=(-0.5, 0.0, -0.05),
        kinematic_trajectory=(
            KinematicPoseSample(time_s=0.0, position=(-0.5, 0.0, -0.05), linear_velocity=(1.5, 0.0, 0.0)),
            KinematicPoseSample(time_s=0.3, position=(-0.05, 0.0, -0.05), linear_velocity=(1.5, 0.0, 0.0)),
        ),
    )
    job = OfflineFluidJob.from_project(
        "proj-m1",
        project,
        water,
        discretization=FluidDiscretization(dx_m=0.05, dt_s=0.005, duration_s=0.3, output_fps=20.0),
        coupling_mode="one_way_kinematic",
        rigid_bodies=(body_in,),
    )
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    res = runner.run(job)

    assert res.engine.coupling_mode == "one_way_kinematic"
    assert res.properties.planet_id == "earth"
    assert res.properties.liquid_id == "seawater"
    # Moving kinematic body disturbs initially quiescent basin while conserving volume
    assert max(f.max_speed_m_s for f in res.frames) > 0.05
    assert res.volume_conservation_error_rel() < 1e-6
    assert res.frames[-1].rigid_body_poses[0].body_id == "boat"
    assert res.frames[-1].rigid_body_poses[0].position[0] == pytest.approx(-0.05, abs=1e-6)


def test_offline_fluid_convergence_study_upgrades_r_fl_grades_without_becoming_verdict() -> None:
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    job = _dam_break_job(dx_m=0.08, duration_s=0.3)

    coarse, fine_r1 = runner.run_convergence_study(
        job,
        refined_dx_m=0.04,
        relative_change_threshold_pct=15.0,
    )
    assert coarse.grade == "R-FL-0"
    assert fine_r1.grade == "R-FL-1"
    assert fine_r1.convergence.checked is True
    assert fine_r1.convergence.resolutions_dx_m == (0.08, 0.04)
    assert fine_r1.is_verdict is False
    assert fine_r1.verdict is None
    assert fine_r1.banner_ko == OFFLINE_FLUID_BANNER_KO

    bench = BenchmarkReference(
        benchmark_id="B1-martin-moyce-1952",
        citation="Martin & Moyce (1952), Phil. Trans. R. Soc. A 244(882):312-324",
        relative_error_pct=6.5,
        summary_ko="Martin & Moyce (1952) 댐 붕괴 선단 대비 상대 오차 6.5%",
    )
    _, fine_r2 = runner.run_convergence_study(
        job,
        refined_dx_m=0.04,
        relative_change_threshold_pct=15.0,
        benchmark_reference=bench,
    )
    assert fine_r2.grade == "R-FL-2"
    assert fine_r2.is_verdict is False
    assert fine_r2.verdict is None
    assert fine_r2.banner_ko == OFFLINE_FLUID_BANNER_KO

    # Tight impossible threshold keeps grade capped at R-FL-0
    _, fine_unc = runner.run_convergence_study(
        job,
        refined_dx_m=0.04,
        relative_change_threshold_pct=1e-6,
    )
    assert fine_unc.grade == "R-FL-0"
    assert fine_unc.convergence.checked is True


def test_offline_fluid_result_schema_enforces_no_verdict_and_no_p_success() -> None:
    runner = OfflineFluidRunner(ReferenceShallowWaterBackend(), guard_checker=_passing_guard)
    res = runner.run(_dam_break_job(duration_s=0.1))
    data = res.to_dict()

    # Round-trip valid dict
    reloaded = OfflineFluidResult.from_dict(data)
    assert reloaded == res

    # Tampered is_verdict=True rejected
    bad_verdict = dict(data, is_verdict=True)
    with pytest.raises(ValueError, match="is_verdict=False"):
        OfflineFluidResult.from_dict(bad_verdict)

    # Tampered banner rejected
    bad_banner = dict(data, banner_ko="L2 판정")
    with pytest.raises(ValueError, match="banner_ko"):
        OfflineFluidResult.from_dict(bad_banner)

    # Tampered grade="L2" rejected
    bad_grade = dict(data, grade="L2")
    with pytest.raises(ValueError, match="grade"):
        OfflineFluidResult.from_dict(bad_grade)

    # Injected p_success rejected
    bad_ps = dict(data, p_success=0.95)
    with pytest.raises(ValueError, match="p_success"):
        OfflineFluidResult.from_dict(bad_ps)

    # R-FL-1 without checked convergence rejected
    bad_conv = dict(
        data,
        grade="R-FL-1",
        grade_label_ko=OFFLINE_FLUID_GRADE_LABELS["R-FL-1"],
        convergence=ConvergenceRecord(checked=False).to_dict(),
    )
    with pytest.raises(ValueError, match="convergence.checked=True"):
        OfflineFluidResult.from_dict(bad_conv)


# ---------------------------------------------------------------------------
# 4. SubprocessFluidBackend isolation, cleanup, timeout, & replay save/load
# ---------------------------------------------------------------------------


def _write_worker_script(path: Path, body: str) -> Path:
    path.write_text(textwrap.dedent(body), encoding="utf-8")
    return path


def test_offline_fluid_subprocess_backend_injects_constants_cleans_temp_particles_and_replays(
    tmp_path: Path,
) -> None:
    worker = _write_worker_script(
        tmp_path / "worker_ok.py",
        """\
        import argparse, json
        from pathlib import Path

        ap = argparse.ArgumentParser()
        ap.add_argument("--input", required=True)
        ap.add_argument("--output", required=True)
        args = ap.parse_args()

        job = json.loads(Path(args.input).read_text(encoding="utf-8"))
        fp = job["fluid_properties"]
        g = fp["gravity_m_s2"]
        rho = fp["density_kg_m3"]
        dom = job["domain"]

        # Create temporary raw particle dump that runner must clean up
        raw_dir = Path("raw_particles")
        raw_dir.mkdir(exist_ok=True)
        (raw_dir / "frame_0000.partio").write_bytes(b"X" * 4096)
        Path("frame_0001.partio").write_bytes(b"Y" * 2048)

        vol = (dom["initial_water_length_m"] or dom["length_m"]) * dom["width_m"] * dom["initial_water_depth_m"]
        out = {
            "particle_or_cell_count": 2048,
            "platform_device": "cpu",
            "peak_rss_mib": 128.5,
            "frames": [
                {
                    "frame_index": 0,
                    "time_s": 0.0,
                    "surface_profile_x_m": [0.25, 0.75],
                    "surface_height_m": [dom["initial_water_depth_m"], 0.0],
                    "wave_front_x_m": dom["initial_water_length_m"],
                    "max_speed_m_s": 0.0,
                    "water_volume_m3": vol,
                    "boundary_force_n": [0.0, 0.0, 0.0],
                },
                {
                    "frame_index": 1,
                    "time_s": job["discretization"]["duration_s"],
                    "surface_profile_x_m": [0.25, 0.75],
                    "surface_height_m": [0.5 * dom["initial_water_depth_m"], 0.5 * dom["initial_water_depth_m"]],
                    "wave_front_x_m": dom["length_m"],
                    "max_speed_m_s": (g * dom["initial_water_depth_m"]) ** 0.5,
                    "water_volume_m3": vol,
                    "boundary_force_n": [0.5 * rho * g * dom["width_m"] * (dom["initial_water_depth_m"] ** 2), 0.0, 0.0],
                },
            ],
        }
        Path(args.output).write_text(json.dumps(out), encoding="utf-8")
        """,
    )

    backend = SubprocessFluidBackend(
        command=[sys.executable, str(worker)],
        engine_name="genesis_world",
        engine_version="1.5.0",
        solver_method="DFSPH",
        license_spdx="Apache-2.0",
    )
    work_root = tmp_path / "runs"
    runner = OfflineFluidRunner(backend, guard_checker=_passing_guard, work_root=work_root)
    job = _dam_break_job(job_id="subproc-mars", planet_id="mars", liquid_id="seawater", duration_s=0.25)

    result = runner.run(job)

    assert result.engine.name == "genesis_world"
    assert result.engine.solver_method == "DFSPH"
    assert result.engine.license_spdx == "Apache-2.0"
    assert result.particle_or_cell_count == 2048
    assert result.peak_rss_mib == pytest.approx(128.5)
    assert result.is_verdict is False
    assert result.banner_ko == OFFLINE_FLUID_BANNER_KO
    assert result.properties.gravity_m_s2 == load_body("mars").gravity.value
    assert result.properties.density_kg_m3 == load_liquid("seawater").density.value
    assert result.properties.planetary_liquid_warning is not None

    # Temporary raw particle dumps were removed
    job_dir = work_root / "subproc-mars"
    assert not (job_dir / "raw_particles").exists()
    assert not (job_dir / "frame_0001.partio").exists()

    # Verify worker actually computed using Mars gravity and seawater density
    expected_force = (
        0.5
        * load_liquid("seawater").density.value
        * load_body("mars").gravity.value
        * job.domain.width_m
        * (job.domain.effective_water_depth_m ** 2)
    )
    assert result.frames[-1].boundary_force_n[0] == pytest.approx(expected_force, rel=1e-9)

    # Save & reload replay bundle
    replay_file = tmp_path / "replay" / "subproc-mars.json"
    result.save_replay(replay_file, max_artifact_bytes=job.budget.max_artifact_bytes)
    loaded = OfflineFluidResult.load_replay(replay_file)
    assert loaded == result


def test_offline_fluid_subprocess_backend_enforces_timeout_artifact_cap_and_error_handling(
    tmp_path: Path,
) -> None:
    # 1. Timeout enforcement
    slow_worker = _write_worker_script(
        tmp_path / "worker_slow.py",
        """\
        import time
        time.sleep(5.0)
        """,
    )
    slow_runner = OfflineFluidRunner(
        SubprocessFluidBackend(
            command=[sys.executable, str(slow_worker)],
            engine_name="splishsplash",
            engine_version="2.19.0",
            solver_method="DFSPH",
            license_spdx="MIT",
        ),
        guard_checker=_passing_guard,
    )
    with pytest.raises(FluidBudgetExceededError, match="timed out"):
        slow_runner.run(_dam_break_job(budget=FluidBudget(timeout_s=0.2)))

    # 2. Artifact disk budget cap enforcement
    fat_worker = _write_worker_script(
        tmp_path / "worker_fat.py",
        """\
        import argparse, json
        from pathlib import Path
        ap = argparse.ArgumentParser()
        ap.add_argument("--input", required=True)
        ap.add_argument("--output", required=True)
        args = ap.parse_args()
        Path("huge_mesh.bin").write_bytes(b"0" * (2 * 1024 * 1024))
        Path(args.output).write_text(json.dumps({"particle_or_cell_count": 10, "frames": []}))
        """,
    )
    fat_runner = OfflineFluidRunner(
        SubprocessFluidBackend(
            command=[sys.executable, str(fat_worker)],
            engine_name="splishsplash",
            engine_version="2.19.0",
            solver_method="DFSPH",
            license_spdx="MIT",
        ),
        guard_checker=_passing_guard,
    )
    with pytest.raises(FluidBudgetExceededError, match="artifact footprint"):
        fat_runner.run(_dam_break_job(budget=FluidBudget(max_artifact_mib=0.5)))

    # 3. Non-zero worker exit code
    fail_worker = _write_worker_script(
        tmp_path / "worker_fail.py",
        """\
        import sys
        sys.stderr.write("solver diverged\\n")
        raise SystemExit(7)
        """,
    )
    fail_runner = OfflineFluidRunner(
        SubprocessFluidBackend(
            command=[sys.executable, str(fail_worker)],
            engine_name="splishsplash",
            engine_version="2.19.0",
            solver_method="DFSPH",
            license_spdx="MIT",
        ),
        guard_checker=_passing_guard,
    )
    with pytest.raises(FluidBackendError, match="exited with code 7"):
        fail_runner.run(_dam_break_job())
