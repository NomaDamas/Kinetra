"""Tests for GD-02 Godot + Jolt play-physics vs MuJoCo verdict-physics parity harness (#250).

Verifies:
1. Same MJCF & identical control schedule stepping in MuJoCo (verdict physics) with 8-component
   platform tags and deterministic same-host repetition (`TrajectoryComparison.MATCH`).
2. Same canonical `Project` (`schemas/examples/Project.drive-car.json`) compilation and stepping via
   `PreviewRun` so planet gravity/atmosphere come from `data/bodies` (zero hardcoded literals).
3. Pose/trajectory divergence math: exact zero divergence, known translation & rotation offsets,
   quaternion `q` == `-q` invariance, strict refusal of mismatched lengths/timesteps/non-finite data.
4. Provisional tolerances (`engine.md` 5.3): within-tolerance, exceeds position ratio, exceeds angle,
   condition disagreement, and broken-joint set disagreement.
5. V1 / `engine.md` 5.1 & 5.4 honesty invariants:
   - `verdict_equivalence_claimed` is ALWAYS `False`, even when every scene is within tolerance.
   - Unmeasured scenes or missing Godot runtime ALWAYS yield `ParityStatus.UNVERIFIED` with `[확인 필요]`.
   - Cross-platform comparisons emit `"플랫폼이 다른 실행입니다. 재현 확인이 아니라 비교입니다"`.
   - Committed A0-03b car parity data loads accurately while remaining 4/6 suite scenes stay `[확인 필요]`.
6. Godot CSV parser validates exact `0..steps` ordering, finite values, and full length.
7. Static guard confirms zero hardcoded gravity or liquid density literals in `jolt_parity.py`.
"""

from __future__ import annotations

import math
import platform
import re
from collections.abc import Sequence
from pathlib import Path

import numpy as np
import pytest
from pydantic import ValidationError

from kinetra_core import Project, TrajectoryComparison
from kinetra_core.bodies import load_body
from kinetra_engine.compat import jolt_parity as jolt_parity_module
from kinetra_engine.compat.godot_adapter import UNVERIFIED_MARKER, GodotBinaryStatus
from kinetra_engine.compat.jolt_parity import (
    DEFAULT_MAX_ORIENTATION_ERROR_RAD,
    DEFAULT_MAX_POS_OVER_PATH_RATIO,
    PARITY_SCHEMA_VERSION,
    PARITY_SUITE_SCENES,
    PLAY_PHYSICS_SCREEN_LABELS,
    ControlSchedule,
    ControlScheduleEntry,
    EngineTrajectory,
    GodotCarSpikeRunner,
    JoltParityReport,
    ParityStatus,
    ParityTolerances,
    PlayPhysicsPlatformTag,
    PoseSample,
    SceneParityResult,
    build_parity_report,
    compare_platform_tags_honestly,
    compute_trajectory_divergence,
    evaluate_repository_jolt_parity,
    evaluate_scene_parity,
    load_a003b_recorded_car_parity,
    quaternion_geodesic_angles_rad,
    read_godot_trajectory_csv,
    render_parity_markdown,
    run_mjcf_parity_check,
    run_project_parity_check,
    step_mujoco_mjcf,
    step_mujoco_project,
    trajectory_poses_sha256,
    verify_mujoco_same_platform_determinism,
)

REPO_ROOT = Path(__file__).resolve().parents[3]
DRIVE_CAR_PROJECT_PATH = REPO_ROOT / "schemas" / "examples" / "Project.drive-car.json"
A003B_CAR_JSON = REPO_ROOT / "spikes" / "godot-jolt" / "results" / "a0-03b-car.json"


def _earth_gravity() -> float:
    return float(load_body("earth").gravity.value)


def _sliding_cart_mjcf(*, timestep_s: float = 0.002) -> str:
    g = _earth_gravity()
    return f"""<mujoco model="gd02_cart">
  <option timestep="{timestep_s}" integrator="Euler" gravity="0 0 -{g}"/>
  <worldbody>
    <geom name="ground" type="plane" size="0 0 0.1" friction="0.4 0 0"/>
    <body name="cart" pos="0 0 0.1">
      <freejoint name="root"/>
      <geom name="cart_box" type="box" size="0.2 0.15 0.1" mass="2.0" friction="0.4 0 0"/>
      <body name="wheel" pos="0 0 -0.05">
        <joint name="axle" type="hinge" axis="0 1 0"/>
        <geom name="wheel_cyl" type="cylinder" euler="90 0 0" size="0.05 0.02" mass="0.2" friction="0.8 0 0"/>
      </body>
    </body>
  </worldbody>
  <actuator>
    <motor name="drive" joint="axle" gear="1" ctrllimited="false"/>
  </actuator>
</mujoco>"""


def _host_play_tag(
    *, timestep_s: float = 0.002, os_kind: str | None = None, arch: str | None = None
) -> PlayPhysicsPlatformTag:
    detected_os = {"Darwin": "macos"}.get(platform.system(), platform.system().lower())
    return PlayPhysicsPlatformTag(
        os_kind=os_kind or detected_os,
        os_release=platform.release(),
        cpu_architecture=arch or platform.machine(),
        cpu_model=platform.processor() or "test-cpu",
        engine_name="godot-jolt",
        godot_version="4.7.2.stable.test",
        jolt_version="5.5.0",
        binary_sha256="sha256:" + ("a" * 64),
        timestep_s=timestep_s,
        threads=1,
        cross_platform_deterministic_verified=False,
    )


class _PerturbedPlayBackend:
    """Deterministic test PlayPhysicsBackend that steps the same MJCF or Project with a controlled pose offset."""

    def __init__(
        self,
        *,
        dx_end_m: float = 0.0,
        yaw_end_rad: float = 0.0,
        flip_quat_sign: bool = False,
        condition_met: bool | None = None,
        broken_joints: Sequence[str] = (),
        play_tag: PlayPhysicsPlatformTag | None = None,
    ) -> None:
        self.dx_end_m = dx_end_m
        self.yaw_end_rad = yaw_end_rad
        self.flip_quat_sign = flip_quat_sign
        self.condition_met = condition_met
        self.broken_joints = tuple(broken_joints)
        self.play_tag = play_tag
        self.received_mjcf: list[str] = []
        self.received_schedules: list[ControlSchedule] = []
        self.received_actuators: list[tuple[str, ...]] = []
        self.received_projects: list[Project] = []

    def _perturb_from_ref(
        self,
        ref: EngineTrajectory,
        *,
        scene_id: str,
        body_name: str,
        schedule: ControlSchedule,
    ) -> EngineTrajectory:
        poses: list[PoseSample] = []
        for p in ref.poses:
            frac = p.step / schedule.steps
            dx = self.dx_end_m * frac
            half = 0.5 * self.yaw_end_rad * frac
            cz, sz = math.cos(half), math.sin(half)
            qw = cz * p.qw - sz * p.qz
            qx = cz * p.qx - sz * p.qy
            qy = cz * p.qy + sz * p.qx
            qz = cz * p.qz + sz * p.qw
            if self.flip_quat_sign and p.step % 2 == 1:
                qw, qx, qy, qz = -qw, -qx, -qy, -qz
            poses.append(
                PoseSample(
                    step=p.step,
                    x=p.x + dx,
                    y=p.y,
                    z=p.z,
                    qw=qw,
                    qx=qx,
                    qy=qy,
                    qz=qz,
                )
            )
        return EngineTrajectory(
            engine_role="play_jolt",
            scene_id=scene_id,
            body_id=body_name,
            steps=schedule.steps,
            timestep_s=schedule.timestep_s,
            poses=tuple(poses),
            trajectory_sha256=trajectory_poses_sha256(poses),
            condition_met=self.condition_met,
            broken_joints=self.broken_joints,
            play_platform=self.play_tag or _host_play_tag(timestep_s=schedule.timestep_s),
            source_badge="sim",
            source_ref="test://perturbed-play-backend",
        )

    def step_mjcf(
        self,
        *,
        scene_id: str,
        mjcf_xml: str,
        body_name: str,
        schedule: ControlSchedule,
        actuator_names: Sequence[str],
    ) -> EngineTrajectory:
        self.received_mjcf.append(mjcf_xml)
        self.received_schedules.append(schedule)
        self.received_actuators.append(tuple(actuator_names))
        ref = step_mujoco_mjcf(
            scene_id=scene_id,
            mjcf_xml=mjcf_xml,
            body_name=body_name,
            schedule=schedule,
            source_ref="test://perturbed-base",
        )
        return self._perturb_from_ref(ref, scene_id=scene_id, body_name=body_name, schedule=schedule)

    def step_project(
        self,
        *,
        scene_id: str,
        project: Project,
        compiled_mjcf: str,
        body_id: str,
        schedule: ControlSchedule,
    ) -> EngineTrajectory:
        self.received_projects.append(project)
        self.received_mjcf.append(compiled_mjcf)
        self.received_schedules.append(schedule)
        ref, _, _ = step_mujoco_project(
            scene_id=scene_id,
            project=project,
            schedule=schedule,
            body_id=body_id,
            source_ref="test://perturbed-project-base",
        )
        return self._perturb_from_ref(ref, scene_id=scene_id, body_name=body_id, schedule=schedule)


# --- 1. Same MJCF & identical schedule stepping + determinism ------------------------------------------------


def test_mjcf_stepping_determinism_and_within_tolerance_still_refuses_verdict_equivalence():
    mjcf = _sliding_cart_mjcf(timestep_s=0.002)
    schedule = ControlSchedule(
        steps=100,
        timestep_s=0.002,
        entries=(
            ControlScheduleEntry(channel="drive", start_step=0, end_step=60, value=0.6),
            ControlScheduleEntry(channel="drive", start_step=60, end_step=100, value=0.2),
        ),
    )

    cmp_res, run_a, run_b = verify_mujoco_same_platform_determinism(
        scene_id="cart_det",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=schedule,
    )
    assert cmp_res is TrajectoryComparison.MATCH
    assert run_a.trajectory_sha256 == run_b.trajectory_sha256
    assert run_a.mujoco_platform is not None
    assert run_a.mujoco_platform == run_b.mujoco_platform

    backend = _PerturbedPlayBackend(dx_end_m=0.0005, yaw_end_rad=0.002, flip_quat_sign=True, condition_met=True)
    result = run_mjcf_parity_check(
        scene_id="cart_parity",
        title="시험 카트 구동",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=schedule,
        play_backend=backend,
        condition_fn=lambda poses: poses[-1].x > poses[0].x,
    )

    assert backend.received_mjcf == [mjcf]
    assert backend.received_schedules == [schedule]
    assert backend.received_actuators == [("drive",)]

    assert result.status is ParityStatus.WITHIN_TOLERANCE
    assert result.unverified_marker is False
    assert result.verdict_equivalence_claimed is False
    assert PLAY_PHYSICS_SCREEN_LABELS["play_condition_met"] in result.play_physics_label
    assert result.divergence is not None
    assert result.divergence.rows == 101
    assert math.isclose(result.divergence.pos_max_m, 0.0005, rel_tol=1e-6, abs_tol=1e-9)
    assert math.isclose(result.divergence.ang_max_rad, 0.002, rel_tol=1e-4, abs_tol=1e-6)
    assert result.divergence.condition_agreed is True
    assert result.mujoco_platform is not None
    assert result.play_platform is not None
    assert result.schedule_sha256 == schedule.schedule_hash()


def test_mjcf_parity_without_play_backend_is_unverified_with_explicit_marker():
    mjcf = _sliding_cart_mjcf(timestep_s=0.002)
    schedule = ControlSchedule(
        steps=20,
        timestep_s=0.002,
        entries=(ControlScheduleEntry(channel="drive", start_step=0, end_step=20, value=0.5),),
    )

    result = run_mjcf_parity_check(
        scene_id="cart_no_godot",
        title="Godot 없는 카트 시험",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=schedule,
        play_backend=None,
    )

    assert result.status is ParityStatus.UNVERIFIED
    assert result.unverified_marker is True
    assert UNVERIFIED_MARKER in result.summary
    assert result.verdict_equivalence_claimed is False
    assert result.play_physics_label == PLAY_PHYSICS_SCREEN_LABELS["play_physics"]
    assert result.mujoco_platform is not None
    assert result.play_platform is None
    assert result.divergence is None


# --- 2. Canonical Project loading & identical schedule stepping ----------------------------------------------


def test_project_parity_loads_drive_car_project_and_steps_identical_schedule():
    project = Project.model_validate_json(DRIVE_CAR_PROJECT_PATH.read_text(encoding="utf-8"))
    motor_channels = [a.id for a in project.design.actuators if a.kind.value == "motor"]
    assert motor_channels, "Project.drive-car.json must declare motor actuators"

    schedule = ControlSchedule(
        steps=40,
        timestep_s=0.002,
        entries=tuple(
            ControlScheduleEntry(channel=ch, start_step=0, end_step=40, value=0.8) for ch in motor_channels
        ),
    )

    verdict, compiled_mjcf, tag = step_mujoco_project(
        scene_id="drive_car_proj",
        project=project,
        schedule=schedule,
    )
    assert verdict.steps == 40
    assert len(verdict.poses) == 41
    assert verdict.mujoco_platform == tag
    assert "<mujoco" in compiled_mjcf

    # Without play backend: honestly UNVERIFIED with [확인 필요]
    unverified_res = run_project_parity_check(
        scene_id="drive_car_proj",
        title="드라이브 카 프로젝트",
        project=project,
        schedule=schedule,
        play_backend=None,
    )
    assert unverified_res.status is ParityStatus.UNVERIFIED
    assert UNVERIFIED_MARKER in unverified_res.summary
    assert unverified_res.verdict_equivalence_claimed is False
    assert unverified_res.mujoco_platform is not None

    # With a Project-aware backend receiving the exact Project, compiled MJCF, and identical schedule
    backend = _PerturbedPlayBackend(dx_end_m=0.0002, yaw_end_rad=0.001)
    checked = run_project_parity_check(
        scene_id="drive_car_proj",
        title="드라이브 카 프로젝트",
        project=project,
        schedule=schedule,
        play_backend=backend,
    )
    assert backend.received_projects == [project]
    assert backend.received_mjcf == [compiled_mjcf]
    assert backend.received_schedules == [schedule]
    assert checked.status is ParityStatus.WITHIN_TOLERANCE
    assert checked.verdict_equivalence_claimed is False
    assert checked.divergence is not None
    assert math.isclose(checked.divergence.pos_max_m, 0.0002, rel_tol=1e-6, abs_tol=1e-9)
    assert math.isclose(checked.divergence.ang_max_rad, 0.001, rel_tol=1e-4, abs_tol=1e-6)


# --- 3. Tolerance violations, cross-platform labels, and strict validation -----------------------------------


def test_exceeds_tolerance_catches_position_angle_condition_and_break_disagreement():
    mjcf = _sliding_cart_mjcf(timestep_s=0.002)
    schedule = ControlSchedule(
        steps=80,
        timestep_s=0.002,
        entries=(ControlScheduleEntry(channel="drive", start_step=0, end_step=80, value=1.0),),
    )
    verdict = step_mujoco_mjcf(
        scene_id="cart_fail",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=schedule,
        condition_fn=lambda _poses: True,
    )
    assert verdict.mujoco_platform is not None
    cross_tag = _host_play_tag(timestep_s=0.002, os_kind="macos", arch="arm64")
    if (
        cross_tag.os_kind == verdict.mujoco_platform.os.kind
        and cross_tag.cpu_architecture == verdict.mujoco_platform.cpu.architecture
    ):
        cross_tag = _host_play_tag(timestep_s=0.002, os_kind="linux", arch="x86_64")

    backend = _PerturbedPlayBackend(
        dx_end_m=0.5,
        yaw_end_rad=0.35,
        condition_met=False,
        broken_joints=("weld-tip",),
        play_tag=cross_tag,
    )
    play = backend.step_mjcf(
        scene_id="cart_fail",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=schedule,
        actuator_names=("drive",),
    )

    res = evaluate_scene_parity(
        scene_id="cart_fail",
        title="허용 오차 초과 시험",
        verdict=verdict,
        play=play,
        tolerances=ParityTolerances(
            max_pos_over_path_ratio=DEFAULT_MAX_POS_OVER_PATH_RATIO,
            max_orientation_error_rad=DEFAULT_MAX_ORIENTATION_ERROR_RAD,
            max_pos_abs_m=0.05,
        ),
    )

    assert res.status is ParityStatus.EXCEEDS_TOLERANCE
    assert res.verdict_equivalence_claimed is False
    assert len(res.tolerance_violations) >= 4
    assert any("위치 최대 차" in v for v in res.tolerance_violations)
    assert any("자세 최대 차" in v for v in res.tolerance_violations)
    assert any("성공 조건" in v for v in res.tolerance_violations)
    assert any("풀린 결합" in v for v in res.tolerance_violations)
    assert res.platform_comparison is not None
    assert res.platform_comparison.same_host_os_arch is False
    assert PLAY_PHYSICS_SCREEN_LABELS["cross_platform_compare"] in res.play_physics_label


def test_divergence_math_and_strict_refusals():
    q1 = np.array([[1.0, 0.0, 0.0, 0.0], [math.cos(0.25), 0.0, 0.0, math.sin(0.25)]])
    q2 = np.array([[-1.0, 0.0, 0.0, 0.0], [-math.cos(0.25), 0.0, 0.0, -math.sin(0.25)]])
    angles = quaternion_geodesic_angles_rad(q1, q2)
    assert np.allclose(angles, 0.0, atol=1e-12)

    q_id = np.array([[1.0, 0.0, 0.0, 0.0]])
    q_90 = np.array([[math.cos(math.pi / 4), 0.0, 0.0, math.sin(math.pi / 4)]])
    assert math.isclose(float(quaternion_geodesic_angles_rad(q_id, q_90)[0]), math.pi / 2, rel_tol=1e-12)

    mjcf = _sliding_cart_mjcf(timestep_s=0.002)
    s10 = ControlSchedule(steps=10, timestep_s=0.002)
    s12 = ControlSchedule(steps=12, timestep_s=0.002)
    verdict = step_mujoco_mjcf(scene_id="len_chk", mjcf_xml=mjcf, body_name="cart", schedule=s10)
    play_longer = _PerturbedPlayBackend().step_mjcf(
        scene_id="len_chk", mjcf_xml=mjcf, body_name="cart", schedule=s12, actuator_names=("drive",)
    )
    with pytest.raises(ValueError, match="different intervals"):
        compute_trajectory_divergence(verdict, play_longer)

    with pytest.raises(ValidationError):
        SceneParityResult(
            scene_id="bad",
            title="bad",
            status=ParityStatus.UNVERIFIED,
            unverified_marker=True,
            verdict_equivalence_claimed=True,  # type: ignore[arg-type]
            play_physics_label=PLAY_PHYSICS_SCREEN_LABELS["play_physics"],
            summary=f"미검증 {UNVERIFIED_MARKER}",
            source_ref="test://bad",
        )

    with pytest.raises(ValidationError):
        SceneParityResult(
            scene_id="missing_marker",
            title="missing_marker",
            status=ParityStatus.UNVERIFIED,
            unverified_marker=True,
            play_physics_label=PLAY_PHYSICS_SCREEN_LABELS["play_physics"],
            summary="marker omitted",
            source_ref="test://bad",
        )


def test_platform_tag_comparison_distinguishes_same_host_vs_cross_platform():
    mjcf = _sliding_cart_mjcf(timestep_s=0.002)
    verdict = step_mujoco_mjcf(
        scene_id="plat",
        mjcf_xml=mjcf,
        body_name="cart",
        schedule=ControlSchedule(steps=5, timestep_s=0.002),
    )
    assert verdict.mujoco_platform is not None

    same_tag = _host_play_tag(
        os_kind=verdict.mujoco_platform.os.kind,
        arch=verdict.mujoco_platform.cpu.architecture,
    )
    same_cmp = compare_platform_tags_honestly(verdict.mujoco_platform, same_tag)
    assert same_cmp.same_host_os_arch is True
    assert same_cmp.label == PLAY_PHYSICS_SCREEN_LABELS["play_physics"]
    assert UNVERIFIED_MARKER in same_cmp.note

    other_os = "macos" if verdict.mujoco_platform.os.kind != "macos" else "linux"
    diff_tag = _host_play_tag(os_kind=other_os, arch="arm64")
    diff_cmp = compare_platform_tags_honestly(verdict.mujoco_platform, diff_tag)
    assert diff_cmp.same_host_os_arch is False
    assert diff_cmp.label == PLAY_PHYSICS_SCREEN_LABELS["cross_platform_compare"]


# --- 4. Repository snapshot, committed A0-03b evidence, and suite aggregation --------------------------------


def test_repository_jolt_parity_loads_a003b_and_marks_remaining_four_scenes_unverified():
    missing_godot = GodotBinaryStatus(
        available=False,
        binary_path=None,
        version_output=None,
        note=f"호스트 PATH에서 Godot 실행 파일을 찾지 못함 {UNVERIFIED_MARKER}",
    )
    report = evaluate_repository_jolt_parity(REPO_ROOT, godot_binary=missing_godot)

    assert report.schema_version == PARITY_SCHEMA_VERSION
    assert report.verdict_equivalence_claimed is False
    assert report.overall_status is ParityStatus.UNVERIFIED
    assert len(report.scenes) == len(PARITY_SUITE_SCENES) == 6

    slope = report.scene_by_id("car_slope")
    drop = report.scene_by_id("car_drop")
    assert slope.status is ParityStatus.WITHIN_TOLERANCE
    assert drop.status is ParityStatus.WITHIN_TOLERANCE
    assert slope.verdict_equivalence_claimed is False
    assert drop.verdict_equivalence_claimed is False
    assert slope.same_build_repeat_verified is True
    assert drop.same_build_repeat_verified is True
    assert slope.divergence is not None and math.isclose(slope.divergence.pos_max_m, 0.04941754, rel_tol=1e-4)
    assert drop.divergence is not None and math.isclose(drop.divergence.pos_max_m, 0.02274344, rel_tol=1e-4)
    assert drop.divergence is not None and math.isclose(drop.divergence.ang_max_rad, 0.03860234, rel_tol=1e-4)

    expected_unverified = ("rocket_car_flip", "drop_break_swing", "box_pile_200_settle", "floating_box_draft")
    assert report.unverified_scenes == expected_unverified
    for sid in expected_unverified:
        sc = report.scene_by_id(sid)
        assert sc.status is ParityStatus.UNVERIFIED
        assert sc.unverified_marker is True
        assert UNVERIFIED_MARKER in sc.summary

    serialized = report.model_dump_json()
    roundtripped = JoltParityReport.model_validate_json(serialized)
    assert roundtripped == report

    md = render_parity_markdown(report)
    assert PLAY_PHYSICS_SCREEN_LABELS["play_physics"] in md
    assert UNVERIFIED_MARKER in md
    for spec in PARITY_SUITE_SCENES:
        assert f"`{spec['scene_id']}`" in md


def test_load_a003b_recorded_car_parity_flags_exceeded_when_tolerances_tightened():
    tight = ParityTolerances(max_pos_over_path_ratio=0.005, max_orientation_error_rad=0.01)
    recorded = load_a003b_recorded_car_parity(A003B_CAR_JSON, tolerances=tight)
    assert recorded["car_slope"].status is ParityStatus.EXCEEDS_TOLERANCE
    assert recorded["car_drop"].status is ParityStatus.EXCEEDS_TOLERANCE
    assert recorded["car_slope"].verdict_equivalence_claimed is False
    assert recorded["car_drop"].verdict_equivalence_claimed is False


def test_build_parity_report_refuses_within_tolerance_when_unverified_or_exceeded_present():
    unverified_scene = evaluate_scene_parity(
        scene_id="s1",
        title="미측정 장면",
        verdict=None,
        play=None,
    )
    report = build_parity_report([unverified_scene])
    assert report.overall_status is ParityStatus.UNVERIFIED
    assert report.verdict_equivalence_claimed is False

    with pytest.raises(ValidationError):
        JoltParityReport(
            evaluated_at_utc="2026-12-09T00:00:00Z",
            overall_status=ParityStatus.WITHIN_TOLERANCE,
            tolerances=ParityTolerances(),
            godot_binary=GodotBinaryStatus(available=False, note=f"없음 {UNVERIFIED_MARKER}"),
            scenes=(unverified_scene,),
            unverified_scenes=("s1",),
            exceeded_scenes=(),
            required_screen_labels=dict(PLAY_PHYSICS_SCREEN_LABELS),
            blocking_actions=(),
        )


# --- 5. Godot CSV reader & unavailable Godot runner ----------------------------------------------------------


def test_read_godot_trajectory_csv_valid_and_rejects_gaps_or_truncation(tmp_path: Path):
    csv_ok = tmp_path / "ok.csv"
    csv_ok.write_text(
        "step,x,y,z,qw,qx,qy,qz\n"
        "0,0.0,0.0,0.2,1.0,0.0,0.0,0.0\n"
        "1,0.1,0.0,0.2,1.0,0.0,0.0,0.0\n"
        "2,0.2,0.0,0.2,1.0,0.0,0.0,0.0\n",
        encoding="utf-8",
    )
    traj = read_godot_trajectory_csv(
        csv_ok,
        scene_id="csv_scene",
        body_id="chassis",
        steps=2,
        timestep_s=0.002,
        play_platform=_host_play_tag(),
    )
    assert traj.steps == 2
    assert len(traj.poses) == 3
    assert traj.poses[2].x == pytest.approx(0.2)

    csv_gap = tmp_path / "gap.csv"
    csv_gap.write_text(
        "step,x,y,z,qw,qx,qy,qz\n"
        "0,0.0,0.0,0.2,1.0,0.0,0.0,0.0\n"
        "2,0.2,0.0,0.2,1.0,0.0,0.0,0.0\n"
        "3,0.3,0.0,0.2,1.0,0.0,0.0,0.0\n",
        encoding="utf-8",
    )
    with pytest.raises(ValueError, match="step column"):
        read_godot_trajectory_csv(
            csv_gap, scene_id="gap", body_id="chassis", steps=2, timestep_s=0.002, play_platform=_host_play_tag()
        )

    with pytest.raises(ValueError, match="expected"):
        read_godot_trajectory_csv(
            csv_ok, scene_id="short", body_id="chassis", steps=3, timestep_s=0.002, play_platform=_host_play_tag()
        )

    missing = GodotBinaryStatus(available=False, note=f"없음 {UNVERIFIED_MARKER}")
    runner = GodotCarSpikeRunner(REPO_ROOT / "spikes" / "godot-jolt", godot_binary=missing)
    assert runner.run_car_scene("slope") is None


# --- 6. Static honesty guard: no hardcoded gravity or liquid density literals --------------------------------


def test_no_hardcoded_gravity_or_liquid_density_literals():
    for path in (Path(jolt_parity_module.__file__), Path(__file__)):
        src = path.read_text(encoding="utf-8")
        if path == Path(__file__):
            src = "\n".join(line for line in src.splitlines() if "banned_tokens" not in line)
        banned_tokens = ("9.81", "9.80665", "3.72", "3.71", "1.62", "998.2", "1025", "1026", "1000.0")
        for token in banned_tokens:
            assert not re.search(rf"(?<![0-9.]){re.escape(token)}(?![0-9.])", src), (
                f"banned literal {token} found in {path.name}"
            )
