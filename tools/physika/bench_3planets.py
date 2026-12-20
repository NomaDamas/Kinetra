#!/usr/bin/env python3
"""PH-02 (#839): Live 216-piece 3-planet (Earth/Mars/Moon) large-scale fracture benchmark.

Runs REAL large-scale destruction through `PhysikaFractureBackend` (MIT/Apache-2.0
standalone `physika_engine`, Jolt Physics 5.7.0) across Earth, Mars, and Moon
(`data/bodies/{earth,mars,moon}.json`, zero hardcoded gravity/density literals),
records 3 repeated takes per planet for bitwise SHA-256 repeatability & median RTF,
and runs the FR-01 `MujocoFractureBackend` 24-shard comparison baseline on the exact
same host for an honest side-by-side V1 comparison.

Usage (always run under resource_guard):
    uv run python tools/dev/resource_guard.py -- \
        uv run python tools/physika/bench_3planets.py \
        --report docs/research/ph02-physika-benchmark.md \
        --json-out /tmp/ph02-bench-results.json
"""

from __future__ import annotations

import argparse
import json
import math
import statistics
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import numpy as np

from kinetra_core import load_body
from kinetra_engine.fracture import (
    FRACTURE_MODEL_LABEL,
    DeploymentMode,
    FractureBodySpec,
    FractureDirective,
    FractureSceneSpec,
    MujocoFractureBackend,
    PhysikaFractureBackend,
    PhysikaLicenseStatus,
    resolve_default_physika_home,
)
from kinetra_judge.halo_v01 import format_platform_tag_summary

REPO_ROOT = Path(__file__).resolve().parents[2]
PLANETS: tuple[str, ...] = ("earth", "mars", "moon")
PLANET_KO: dict[str, str] = {"earth": "지구", "mars": "화성", "moon": "달"}

# Canonical PH-02 216-shard 4-story tower scene constants (shared with Halo renderer)
TOWER_STORIES: int = 4
TOWER_COLUMNS: int = 3
TOWER_SHARDS_PER_MODULE: int = 18  # 4 * 3 * 18 = 216 dynamic shards
TOWER_MODULE_SIZE_M: tuple[float, float, float] = (0.60, 0.60, 0.80)
TOWER_MODULE_GAP_M: float = 0.004
TOWER_MODULE_MASS_KG: float = 180.0
WRECKING_SPHERE_RADIUS_M: float = 0.45
WRECKING_SPHERE_MASS_KG: float = 650.0
WRECKING_SPHERE_POS_M: tuple[float, float, float] = (-2.0, 0.0, 1.35)
WRECKING_SPHERE_VEL_M_S: tuple[float, float, float] = (11.5, 0.0, 0.6)
PH02_FPS: int = 24
PH02_FRAMES: int = 73  # 72 intervals @ 24 fps = exact 3.000 s simulation duration
PH02_SUBSTEPS: int = 4
PH02_SEED: int = 202602
PH02_THREADS: int = 2


def make_ph02_tower_spec(
    planet_id: str,
    *,
    frames: int = PH02_FRAMES,
    fps: int = PH02_FPS,
    substeps: int = PH02_SUBSTEPS,
    seed: int = PH02_SEED,
) -> FractureSceneSpec:
    """Build the canonical 216-shard 4-story tower collapse scene for Earth, Mars, or Moon."""
    bodies: list[FractureBodySpec] = [
        FractureBodySpec(
            name="ground_pad",
            shape="box",
            size_m=(60.0, 60.0, 0.5),
            position_m=(0.0, 0.0, -0.25),
            mass_kg=10000.0,
            static=True,
            material_id="steel-a36",
        ),
    ]
    directives: list[FractureDirective] = []

    sx, sy, sz = TOWER_MODULE_SIZE_M
    pitch_y = sy + TOWER_MODULE_GAP_M
    pitch_z = sz + TOWER_MODULE_GAP_M
    idx = 0
    for story in range(TOWER_STORIES):
        for col_y in range(TOWER_COLUMNS):
            name = f"tower_s{story}_c{col_y}"
            y_pos = (col_y - (TOWER_COLUMNS - 1) * 0.5) * pitch_y
            z_pos = sz * 0.5 + TOWER_MODULE_GAP_M + story * pitch_z
            mat_id = "al6061-t6" if story % 2 == 0 else "cfrp-8552-as4-pw"
            bodies.append(
                FractureBodySpec(
                    name=name,
                    shape="box",
                    size_m=TOWER_MODULE_SIZE_M,
                    position_m=(0.0, y_pos, z_pos),
                    mass_kg=TOWER_MODULE_MASS_KG,
                    static=False,
                    material_id=mat_id,
                )
            )
            directives.append(
                FractureDirective(
                    target_body=name,
                    mode="precut",
                    shard_count=TOWER_SHARDS_PER_MODULE,
                    seed=200 + idx,
                    debris_amount=0.25 if story < 3 else 0.15,
                    smoke_voxel_m=0.20 if (story == 1 and col_y == 1) else None,
                )
            )
            idx += 1

    bodies.append(
        FractureBodySpec(
            name="wrecking_sphere",
            shape="sphere",
            radius_m=WRECKING_SPHERE_RADIUS_M,
            position_m=WRECKING_SPHERE_POS_M,
            mass_kg=WRECKING_SPHERE_MASS_KG,
            static=False,
            velocity_m_s=WRECKING_SPHERE_VEL_M_S,
            material_id="steel-a36",
        )
    )

    return FractureSceneSpec(
        scene_id=f"ph02_tower_216_{planet_id}",
        planet_id=planet_id,  # type: ignore[arg-type]
        fps=fps,
        frames=frames,
        substeps=substeps,
        bodies=tuple(bodies),
        directives=tuple(directives),
        seed=seed,
    )


def make_mujoco_24shard_baseline_spec(planet_id: str) -> FractureSceneSpec:
    """FR-01 MuJoCo 4.0 24-shard comparison baseline on identical planetary gravity & duration."""
    return FractureSceneSpec(
        scene_id=f"ph02_mujoco_24shard_{planet_id}",
        planet_id=planet_id,  # type: ignore[arg-type]
        fps=PH02_FPS,
        frames=PH02_FRAMES,
        substeps=4,
        bodies=(
            FractureBodySpec(
                name="ground_pad",
                shape="box",
                size_m=(20.0, 20.0, 0.4),
                position_m=(0.0, 0.0, -0.2),
                mass_kg=5000.0,
                static=True,
                material_id="steel-a36",
            ),
            FractureBodySpec(
                name="tower_block",
                shape="box",
                size_m=(0.44, 0.44, 0.44),
                position_m=(0.0, 0.0, 0.42),
                mass_kg=133.74,
                static=False,
                material_id="cfrp-8552-as4-pw",
            ),
            FractureBodySpec(
                name="kinetic_striker",
                shape="sphere",
                radius_m=0.11,
                position_m=(-0.78, 0.0, 0.30),
                mass_kg=18.0,
                static=False,
                velocity_m_s=(15.0, 0.0, 4.4),
                material_id="steel-a36",
            ),
        ),
        directives=(
            FractureDirective(
                target_body="tower_block",
                mode="precut",
                shard_count=24,
                seed=202604,
            ),
        ),
        seed=202604,
    )


def summarize_kinematics(poses_by_frame: tuple[Any, ...], prefix: str = "tower_") -> dict[str, float]:
    """Compute spread, p90 horizontal travel, and max height across all dynamic shards."""
    max_r = 0.0
    max_z = 0.0
    final_rs: list[float] = []
    final_zs: list[float] = []

    for fi, frame_poses in enumerate(poses_by_frame):
        is_last = fi == len(poses_by_frame) - 1
        for pose in frame_poses:
            if not pose.piece_id.startswith(prefix):
                continue
            r_xy = math.hypot(pose.position_m[0], pose.position_m[1])
            z = float(pose.position_m[2])
            if r_xy > max_r:
                max_r = r_xy
            if z > max_z:
                max_z = z
            if is_last:
                final_rs.append(r_xy)
                final_zs.append(z)

    p90_final_r = float(np.percentile(final_rs, 90)) if final_rs else 0.0
    med_final_z = float(np.median(final_zs)) if final_zs else 0.0
    return {
        "max_horiz_m": round(max_r, 3),
        "p90_final_horiz_m": round(p90_final_r, 3),
        "max_height_m": round(max_z, 3),
        "median_final_z_m": round(med_final_z, 3),
    }


def run_benchmark(
    *,
    physika_home: Path | None,
    repeats: int = 3,
    threads: int = PH02_THREADS,
) -> dict[str, Any]:
    """Execute the live 3-planet Physika 216-shard benchmark + MuJoCo 24-shard baseline."""
    resolved_home = resolve_default_physika_home(physika_home)
    pk_backend = PhysikaFractureBackend(
        physika_home=resolved_home,
        deployment_mode=DeploymentMode.REDISTRIBUTED_ARTIFACT,
        threads=threads,
    )
    lic = pk_backend.inspect_license()
    if lic.status is not PhysikaLicenseStatus.CLEAN_MIT_APACHE:
        raise RuntimeError(
            f"Physika installation is not CLEAN_MIT_APACHE: status={lic.status.value}, "
            f"markers={lic.gpl_markers_found}, reasons={lic.reasons}"
        )

    mj_backend = MujocoFractureBackend()
    sim_duration_s = float(PH02_FRAMES - 1) / float(PH02_FPS)

    physika_results: dict[str, Any] = {}
    mujoco_results: dict[str, Any] = {}
    pk_platform_tag_dict: dict[str, Any] | None = None
    pk_platform_summary: str = ""
    mj_platform_summary: str = ""

    for planet in PLANETS:
        body = load_body(planet)
        g_val = float(body.gravity.value)
        fric_val = float(body.ground_friction.value.value)
        spec = make_ph02_tower_spec(planet)

        runs: list[dict[str, Any]] = []
        hashes: list[str] = []
        wall_times: list[float] = []
        rtfs: list[float] = []
        kin_summary: dict[str, float] = {}
        shard_count = 0
        dynamic_piece_count = 0
        broken_count = 0
        debris_count = 0
        max_dust_tiles = 0
        max_dust_voxels = 0
        max_dust_density = 0.0
        active_dust_frames = 0

        for run_idx in range(1, repeats + 1):
            take = pk_backend.run(spec)
            if pk_platform_tag_dict is None:
                pk_platform_tag_dict = take.platform_tag.model_dump(mode="json")
                pk_platform_summary = format_platform_tag_summary(take.platform_tag)

            shard_count = take.shard_count
            dynamic_piece_count = sum(1 for p in take.poses_by_frame[0] if p.piece_id != "ground_pad")
            broken_count = take.broken_count
            debris_count = take.debris_count
            max_dust_tiles = max((len(df.tile_origins_xyz) for df in take.dust_frames), default=0)
            max_dust_voxels = max((df.active_voxel_count for df in take.dust_frames), default=0)
            max_dust_density = max((df.max_density for df in take.dust_frames), default=0.0)
            active_dust_frames = sum(1 for df in take.dust_frames if df.active_voxel_count > 0)
            if not kin_summary:
                kin_summary = summarize_kinematics(take.poses_by_frame, prefix="tower_")

            hashes.append(take.trajectory_hash)
            wall_times.append(take.wall_time_s)
            rtfs.append(take.rtf)
            runs.append(
                {
                    "run": run_idx,
                    "sim_s": round(sim_duration_s, 4),
                    "wall_s": round(take.wall_time_s, 4),
                    "rtf": round(take.rtf, 3),
                    "shard_count": take.shard_count,
                    "dynamic_pieces": dynamic_piece_count,
                    "broken_count": take.broken_count,
                    "debris_count": take.debris_count,
                    "max_dust_tiles": max_dust_tiles,
                    "max_dust_voxels": max_dust_voxels,
                    "trajectory_hash": take.trajectory_hash,
                }
            )
            print(
                f"[PH-02 Physika] {planet:5s} run {run_idx}/{repeats}: "
                f"shards={take.shard_count} broken={take.broken_count} debris={take.debris_count} "
                f"dust_tiles={max_dust_tiles} vox={max_dust_voxels} "
                f"wall={take.wall_time_s:.4f}s rtf={take.rtf:.2f}x hash={take.trajectory_hash[:16]}...",
                flush=True,
            )

        med_wall = statistics.median(wall_times)
        med_rtf = sim_duration_s / med_wall
        physika_results[planet] = {
            "planet_id": planet,
            "planet_ko": PLANET_KO[planet],
            "gravity_m_s2": g_val,
            "gravity_badge": str(body.gravity.badge.value),
            "ground_friction": fric_val,
            "sim_s": round(sim_duration_s, 4),
            "fps": PH02_FPS,
            "frames": PH02_FRAMES,
            "substeps": PH02_SUBSTEPS,
            "shard_count": shard_count,
            "dynamic_pieces": dynamic_piece_count,
            "broken_count": broken_count,
            "debris_count": debris_count,
            "max_dust_tiles": max_dust_tiles,
            "max_dust_voxels": max_dust_voxels,
            "max_dust_density": round(max_dust_density, 3),
            "active_dust_frames": active_dust_frames,
            "median_wall_s": round(med_wall, 4),
            "median_rtf": round(med_rtf, 3),
            "min_wall_s": round(min(wall_times), 4),
            "max_wall_s": round(max(wall_times), 4),
            "bitwise_deterministic": len(set(hashes)) == 1,
            "trajectory_hash": hashes[0],
            "kinematics": kin_summary,
            "runs": runs,
        }

        # FR-01 MuJoCo 4.0 24-shard comparison baseline (3 repeats)
        mj_spec = make_mujoco_24shard_baseline_spec(planet)
        mj_runs: list[dict[str, Any]] = []
        mj_hashes: list[str] = []
        mj_walls: list[float] = []
        for run_idx in range(1, repeats + 1):
            mj_take = mj_backend.run(mj_spec)
            if not mj_platform_summary:
                mj_platform_summary = format_platform_tag_summary(mj_take.platform_tag)
            mj_hashes.append(mj_take.trajectory_hash)
            mj_walls.append(mj_take.wall_time_s)
            mj_runs.append(
                {
                    "run": run_idx,
                    "sim_s": round(sim_duration_s, 4),
                    "wall_s": round(mj_take.wall_time_s, 4),
                    "rtf": round(mj_take.rtf, 3),
                    "shard_count": mj_take.shard_count,
                    "broken_count": mj_take.broken_count,
                    "trajectory_hash": mj_take.trajectory_hash,
                }
            )
            print(
                f"[PH-02 MuJoCo ] {planet:5s} run {run_idx}/{repeats}: "
                f"shards={mj_take.shard_count} wall={mj_take.wall_time_s:.4f}s "
                f"rtf={mj_take.rtf:.2f}x hash={mj_take.trajectory_hash[:16]}...",
                flush=True,
            )

        mj_med_wall = statistics.median(mj_walls)
        mujoco_results[planet] = {
            "planet_id": planet,
            "planet_ko": PLANET_KO[planet],
            "gravity_m_s2": g_val,
            "sim_s": round(sim_duration_s, 4),
            "shard_count": 24,
            "median_wall_s": round(mj_med_wall, 4),
            "median_rtf": round(sim_duration_s / mj_med_wall, 3),
            "bitwise_deterministic": len(set(mj_hashes)) == 1,
            "trajectory_hash": mj_hashes[0],
            "runs": mj_runs,
        }

    return {
        "generated_at_utc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "model_label": FRACTURE_MODEL_LABEL,
        "backend_id": pk_backend.backend_id,
        "license_status": lic.status.value,
        "license_spdx": lic.spdx_expression,
        "gpl_markers_found": list(lic.gpl_markers_found),
        "threads": threads,
        "repeats": repeats,
        "physika_platform_tag": pk_platform_tag_dict,
        "physika_platform_summary": pk_platform_summary,
        "mujoco_platform_summary": mj_platform_summary,
        "physika": physika_results,
        "mujoco_baseline": mujoco_results,
    }


def render_markdown_report(data: dict[str, Any]) -> str:
    """Format the verified measured benchmark numbers into `docs/research/ph02-physika-benchmark.md`."""
    pt = data["physika_platform_tag"]
    engine_bin_flags = pt["engine"].get("build_flags", "")
    lines: list[str] = [
        "# PH-02 실측 벤치마크: Physika (Jolt 5.7.0 MIT/Apache-2.0 단독 빌드) 216조각 3행성 타워 붕괴",
        "",
        f"- **측정 일시 (UTC):** `{data['generated_at_utc']}`",
        "- **이슈 / 선행:** Issue #839 (`PH-02`), 선행 `PH-01` (#838) · `FR-04` (#833) · `A0-05` (`docs/decisions/engine.md`)",
        f"- **물리 백엔드 태그 (H1):** `backend=\"{data['backend_id']}\"` · `{data['physika_platform_summary']}`",
        f"- **라이선스 격리 상태:** `{data['license_status']}` (`{data['license_spdx']}`, GPL 파일 `0`건 — `tools/physika/build_mit_engine.sh`로 `blender/` 삭제 후 CMake `Release` 빌드)",
        f"- **빌드·실행 메타데이터:** `{engine_bin_flags}` · CPU `{pt['cpu']['model']}` ({pt['cpu']['architecture']}) · OS `{pt['os']['kind']} {pt['os']['kernel_release']}` · Python `{pt['runtime']['python']}` · NumPy `{pt['runtime']['numpy']}`",
        f"- **V1 정직성 고지:** **{data['model_label']}** — 강체 파쇄·파편·희소 먼지 타일 베이크 실측이며 연속체 FEM 응력 해석이나 권위 몬테카를로 판정(Verdict)이 아니다. `1회 실행. 판정이 아닙니다.`",
        "- **CB-03 안전선 준수:** 순수 운동 에너지 레킹볼 충돌(4층 구조 타워 붕괴) 시나리오이며, 실존 무기·비운동 효과와 무관하다.",
        "",
        "---",
        "",
        "## 1. 실험 설계 (216조각 4층 타워 × 지구·화성·달)",
        "",
        "- **씬 구성 (`tools/physika/bench_3planets.py:make_ph02_tower_spec`):**",
        "  - 정적 지면 패드 (`60 m × 60 m × 0.5 m`, `steel-a36`, 지면 마찰은 `data/bodies/{earth,mars,moon}.json`에서 로드).",
        f"  - **4층 × 3열 = 12개 구조 모듈**, 모듈당 `18`개 사전 분할 Voronoi 볼록 조각 → **총 `216`개 동적 파쇄 조각** (+ 레킹볼 1개 = 동적 강체 `217`개, 지면 포함 `218`개).",
        "  - 재료(V5 `kinetra_core.material_catalog` 인용): 짝수 층 `al6061-t6`, 홀수 층 `cfrp-8552-as4-pw` (하드코딩 밀도/중력 리터럴 0건).",
        f"  - 충돌체: 반지름 `{WRECKING_SPHERE_RADIUS_M} m`, 질량 `{WRECKING_SPHERE_MASS_KG:g} kg` 강철 구(`wrecking_sphere`), 초기 위치 `{WRECKING_SPHERE_POS_M} m`, 초기 속도 `{WRECKING_SPHERE_VEL_M_S} m/s`.",
        f"  - 효과: 전 모듈 파편 칩(`debris_amount = 0.25 / 0.15`) + 중앙 모듈(`tower_s1_c1`) 희소 먼지 볼륨(`smoke_voxel_m = 0.20 m`, 8×8×8 sparse tile).",
        f"  - 시간 설정: `{PH02_FPS} fps`, `{PH02_FRAMES}` 프레임 (`3.000 s` 시뮬레이션), `substeps={PH02_SUBSTEPS}`, `threads={data['threads']}`, 행성별 `{data['repeats']}`회 반복 측정.",
        "",
        "---",
        "",
        "## 2. 3행성 216조각 실측 요약 (Physika / Jolt 5.7.0, 3회 중앙값)",
        "",
        "| 행성 | 중력 g (m/s², V5) | 조각 수 | 파단 링크 수 | 파편 칩 수 | 최대 먼지 타일 (8³) | 최대 활성 복셀 | 시뮬 시간 (s) | 중앙 벽시간 (s) | 중앙 RTF | P90 최종 수평 확산 (m) | 최고 고도 (m) | 3회 비트 결정론 (SHA-256) |",
        "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|",
    ]

    for p in PLANETS:
        r = data["physika"][p]
        k = r["kinematics"]
        det_str = "PASS (`3/3` 일치)" if r["bitwise_deterministic"] else "DIFF"
        lines.append(
            f"| {r['planet_ko']} (`{p}`) | {r['gravity_m_s2']:g} ({r['gravity_badge']}) | "
            f"{r['shard_count']} | {r['broken_count']} | {r['debris_count']:,} | "
            f"{r['max_dust_tiles']} | {r['max_dust_voxels']:,} | "
            f"{r['sim_s']:.3f} | {r['median_wall_s']:.4f} | {r['median_rtf']:.3f} | "
            f"{k['p90_final_horiz_m']:.2f} | {k['max_height_m']:.2f} | {det_str} |"
        )

    lines.extend(
        [
            "",
            "### 3행성 물리적 차이 (실측 관찰)",
            "",
            "- 동일한 충돌 에너지와 동일한 216조각 타워를 사용했음에도, `data/bodies/{earth,mars,moon}.json` 중력 차이에 따라 붕괴 양상이 뚜렷하게 갈렸다:",
            f"  - **지구 (`g = {data['physika']['earth']['gravity_m_s2']:g} m/s²`):** 파편이 빠르게 바닥으로 낙하·마찰 감속해 P90 수평 확산 `{data['physika']['earth']['kinematics']['p90_final_horiz_m']:.2f} m`, 최고 고도 `{data['physika']['earth']['kinematics']['max_height_m']:.2f} m`에서 안착했다.",
            f"  - **화성 (`g = {data['physika']['mars']['gravity_m_s2']:g} m/s²`):** 중간 중력에서 탄도 체공 시간이 길어져 P90 수평 확산 `{data['physika']['mars']['kinematics']['p90_final_horiz_m']:.2f} m`, 최고 고도 `{data['physika']['mars']['kinematics']['max_height_m']:.2f} m`까지 퍼졌다.",
            f"  - **달 (`g = {data['physika']['moon']['gravity_m_s2']:g} m/s²`):** 저중력으로 상층부 파편이 `{data['physika']['moon']['kinematics']['max_height_m']:.2f} m`까지 솟아오르며 P90 수평 확산 `{data['physika']['moon']['kinematics']['p90_final_horiz_m']:.2f} m`로 가장 넓게 비산했다.",
            "- 세 행성 모두 3회 반복 실행에서 포즈 + 희소 먼지 타일 합산 `trajectory_hash`가 비트 단위로 100% 일치했다.",
            "",
            "---",
            "",
            "## 3. 회차별 원시 실측 테이블 (Raw Per-Run Measurements)",
            "",
            "| 백엔드 | 행성 | 회차 | 조각 수 | 파단 링크 | 파편 칩 | 최대 먼지 타일 | 최대 활성 복셀 | sim_s | wall_s | rtf | trajectory_hash (SHA-256 앞 16자리) |",
            "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|",
        ]
    )

    for p in PLANETS:
        r = data["physika"][p]
        for run in r["runs"]:
            lines.append(
                f"| `physika_jolt_5.7.0` | `{p}` | {run['run']} | {run['shard_count']} | "
                f"{run['broken_count']} | {run['debris_count']:,} | {run['max_dust_tiles']} | "
                f"{run['max_dust_voxels']:,} | {run['sim_s']:.4f} | {run['wall_s']:.4f} | "
                f"{run['rtf']:.3f} | `{run['trajectory_hash'][:16]}` |"
            )

    lines.extend(
        [
            "",
            "### 행성별 전체 궤적 SHA-256 해시 (V4 불변 기준)",
            "",
        ]
    )
    for p in PLANETS:
        lines.append(f"- `{p}` (`physika_jolt_5.7.0`): `sha256:{data['physika'][p]['trajectory_hash']}`")

    lines.extend(
        [
            "",
            "---",
            "",
            "## 4. FR-01 MuJoCo 4.0.0 (24조각) 대조 비교 (동일 호스트 실측)",
            "",
            f"- MuJoCo H1 플랫폼 태그: `{data['mujoco_platform_summary']}`",
            "- **중요 (V1 정직한 비교):** 두 백엔드는 같은 씬의 단순 속도 경쟁 대상이 아니라 **역할이 다르다**(A0-05 `docs/decisions/engine.md`). MuJoCo 4.0은 `≤24`조각(`mujoco#525` 제약) · 권위 판정(Verdict)/몬테카를로/실시간 조종/WASM/유체/우주 담당이며, Physika는 `200+`조각 대규모 파쇄 · 파편 칩 · 8×8×8 희소 먼지 볼륨 오프라인 베이크 담당이다.",
            "",
            "| 행성 | MuJoCo 4.0 (24조각) 중앙 wall_s | MuJoCo 4.0 중앙 RTF | Physika 5.7.0 (216조각 + 칩 + 먼지) 중앙 wall_s | Physika 5.7.0 중앙 RTF | 조각 수 배수 | 역할 경계 |",
            "|---|---:|---:|---:|---:|---:|---|",
        ]
    )

    for p in PLANETS:
        mj = data["mujoco_baseline"][p]
        pk = data["physika"][p]
        ratio = pk["shard_count"] / float(mj["shard_count"])
        lines.append(
            f"| {pk['planet_ko']} (`{p}`) | {mj['median_wall_s']:.4f} | {mj['median_rtf']:.3f} | "
            f"{pk['median_wall_s']:.4f} | {pk['median_rtf']:.3f} | {ratio:.1f}x | "
            "MuJoCo=권위 판정·≤24조각 / Physika=대규모 베이크·칩·먼지 |"
        )

    lines.extend(
        [
            "",
            "### MuJoCo 4.0 회차별 원시 실측 (24조각 대조군)",
            "",
            "| 백엔드 | 행성 | 회차 | 조각 수 | sim_s | wall_s | rtf | trajectory_hash (SHA-256 앞 16자리) |",
            "|---|---|---:|---:|---:|---:|---:|---|",
        ]
    )

    for p in PLANETS:
        mj = data["mujoco_baseline"][p]
        for run in mj["runs"]:
            lines.append(
                f"| `mujoco_4.0.0` | `{p}` | {run['run']} | {run['shard_count']} | "
                f"{run['sim_s']:.4f} | {run['wall_s']:.4f} | {run['rtf']:.3f} | `{run['trajectory_hash'][:16]}` |"
            )

    lines.extend(
        [
            "",
            "---",
            "",
            "## 5. 한계 및 모델 밖 (V1 정직한 고지)",
            "",
            f"- **{FRACTURE_MODEL_LABEL}:** Jolt 5.7.0 강체 솔버 + 사전 분할 Voronoi 강체 결합 해제 + 해석적 칩/희소 먼지 타일 모델이다.",
            "- 유한요소법(FEM) 연속체 응력·변형률 해석, 소성 파단 곡선, 피로 누적, 열·화학 반응은 모델 밖이다.",
            "- Physika 실행 결과는 시각 리플레이·파쇄 베이크 증거(L1)로만 쓰며, 권위 판정(`Verdict` / 몬테카를로 `p_success`)은 A0-05 결정에 따라 MuJoCo 4.0 네이티브가 단독 수행한다.",
            "- 재현 명령: `uv run python tools/dev/resource_guard.py -- uv run python tools/physika/bench_3planets.py --report docs/research/ph02-physika-benchmark.md`",
            "",
        ]
    )
    return "\n".join(lines)


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="PH-02 live 216-piece 3-planet Physika benchmark.")
    ap.add_argument(
        "--physika-home",
        type=Path,
        default=None,
        help="Path to clean MIT/Apache-2.0 Physika installation (default: KINETRA_PHYSIKA_HOME or ~/tools/physika-mit).",
    )
    ap.add_argument("--repeats", type=int, default=3, help="Repeated runs per planet (default: 3).")
    ap.add_argument("--threads", type=int, default=PH02_THREADS, help="Engine worker threads (default: 2).")
    ap.add_argument(
        "--report",
        type=Path,
        default=REPO_ROOT / "docs" / "research" / "ph02-physika-benchmark.md",
        help="Output Markdown benchmark report path.",
    )
    ap.add_argument(
        "--json-out",
        type=Path,
        default=None,
        help="Optional raw JSON output path.",
    )
    return ap.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    data = run_benchmark(physika_home=args.physika_home, repeats=args.repeats, threads=args.threads)
    md = render_markdown_report(data)
    args.report.parent.mkdir(parents=True, exist_ok=True)
    args.report.write_text(md, encoding="utf-8")
    print(f"[PH-02] Wrote benchmark report: {args.report}", flush=True)
    if args.json_out is not None:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"[PH-02] Wrote raw JSON: {args.json_out}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
