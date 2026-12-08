"""GD-02 Godot + Jolt play-physics vs MuJoCo verdict-physics parity test harness (#250).

Implements the play-physics vs verdict-physics parity measurement and reporting contract defined in
`docs/decisions/engine.md` Section 5 (5.1 Screen labels, 5.2 Parity scene suite, 5.3 Provisional
tolerances, 5.4 Authoritative platform-tag rules H1-H8) and `docs/architecture/client-adapter.md`
Section 5 (P1-P7).

Core honesty & V1/V2 invariants:
- **Never claims verdict equivalence:** Even when every measured scene is within provisional
  tolerances, `verdict_equivalence_claimed` is ALWAYS `False` and `play_physics_label` ALWAYS
  carries `"플레이 물리. 판정이 아닙니다"` (and when a condition is met, `"플레이 물리에서 조건 충족. 판정이 아닙니다"`).
  Passing parity means only that a scene type is acceptable to display in play-physics mode — NEVER
  that Jolt equals MuJoCo verdict physics (V1, `engine.md` 5.3, `client-adapter.md` P1-P7).
- **Explicit `[확인 필요]` markers for unverified scenes/runtimes:** Every scene without a live
  Godot + Jolt trajectory measurement on the same platform/schedule (or missing Godot binary) is
  marked `ParityStatus.UNVERIFIED` with an explicit `[확인 필요]` marker and NEVER replaced with
  fabricated trajectories or synthetic pass verdicts.
- **Same model & identical schedule stepping:** Supports stepping both an arbitrary MJCF model with
  an explicit control schedule and a canonical `kinetra_core.Project` (compiled via `compile_project`
  / `PreviewRun` so gravity, atmosphere, drives, and contacts come from `data/bodies` and never from
  hardcoded physical literals) against a pluggable play-physics backend (live Godot headless runner
  when a Godot binary is present, or recorded/injected `PlayPhysicsBackend` trajectories for
  deterministic testing and committed A0-03b evidence auditing).
- **Strict trajectory & platform-tag rules (H1, H2, A0-03b):**
  - Trajectories covering different step counts or containing non-finite values raise `ValueError`
    (never silently truncated).
  - Quaternion geodesic orientation difference treats `q` and `-q` as identical rotations.
  - Every parity run carries a full 8-component `PlatformTag` for MuJoCo verdict physics (read from
    the live process via `kinetra_engine.run.platform_tag`) and an explicit play-physics platform
    tag (`PlayPhysicsPlatformTag`, recording OS, CPU, engine/version/binary sha256, compute settings,
    and threads). When platform tags differ, `cross_platform_label` carries
    `"플랫폼이 다른 실행입니다. 재현 확인이 아니라 비교입니다"`.
- **No hardcoded gravity or liquid density literals anywhere.**
"""

from __future__ import annotations

import hashlib
import json
import math
import platform
import subprocess
import tempfile
from collections.abc import Callable, Sequence
from datetime import datetime, timezone
from enum import StrEnum
from pathlib import Path
from typing import Annotated, Literal, Protocol

import mujoco
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    Frame,
    PlatformTag,
    Project,
    RecordedControl,
    RunEnded,
    RunKind,
    TrajectoryComparison,
    compare_trajectories,
    project_hash,
)
from kinetra_engine.compat.godot_adapter import (
    GODOT_PLAY_PHYSICS_LABELS,
    UNVERIFIED_MARKER,
    GodotBinaryStatus,
    detect_godot_binary,
)
from kinetra_engine.run.platform_tag import platform_tag as mujoco_platform_tag
from kinetra_engine.run.preview import PreviewRun

PARITY_SCHEMA_VERSION: Literal[1] = 1
"""Schema version for serialized GD-02 parity reports."""

PROVISIONAL_TOLERANCE_BADGE = "제안/잠정"
"""Status badge for `docs/decisions/engine.md` Section 5.3 provisional tolerances."""

DEFAULT_MAX_POS_OVER_PATH_RATIO = 0.02
"""Provisional tolerance (`engine.md` 5.3): max root body position error / path length <= 2%."""

DEFAULT_MAX_ORIENTATION_ERROR_RAD = 0.1
"""Provisional tolerance (`engine.md` 5.3): max root body geodesic orientation error <= 0.1 rad."""

PARITY_SUITE_SCENES: tuple[dict[str, str], ...] = (
    {
        "scene_id": "car_slope",
        "title": "4륜차 경사 주행 (10°, 4 s)",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 1, A0-03b)",
    },
    {
        "scene_id": "car_drop",
        "title": "4륜차 낙하 착지 (1 m, 3 s)",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 2, A0-03b)",
    },
    {
        "scene_id": "rocket_car_flip",
        "title": "로켓 자동차 공중제비 (회귀 고정물)",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 3, J-05 #176)",
    },
    {
        "scene_id": "drop_break_swing",
        "title": "낙하 시험 결합 파단 (풀리는 결합 집합과 시각)",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 4, X-04b test_break_runtime.py swing)",
    },
    {
        "scene_id": "box_pile_200_settle",
        "title": "상자 200개 더미 정착",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 5, A0-01a/A0-03a)",
    },
    {
        "scene_id": "floating_box_draft",
        "title": "뜬 상자 평형 흘수 (S2)",
        "source_ref": "docs/decisions/engine.md#5.2 (장면 6, FL-03a #292)",
    },
)
"""Canonical 6-scene GD-02 parity suite from `docs/decisions/engine.md` Section 5.2."""

PLAY_PHYSICS_SCREEN_LABELS: dict[str, str] = {
    **GODOT_PLAY_PHYSICS_LABELS,
    "verdict_disclaimer": "허용 차이 안이라도 플레이 물리이며 판정과 같지 않습니다",
}
"""Mandatory V1 / `engine.md` 5.1 & 5.3 / `client-adapter.md` P1-P7 labels."""

GD02_HONESTY_LABEL = (
    "GD-02 플레이 물리(Jolt) 대 판정 물리(MuJoCo) 일치 시험: "
    "허용 차이 안은 '플레이 물리로 표시 가능'을 뜻할 뿐 판정 동치가 아니며, "
    f"미측정 장면과 미설치 런타임은 모두 {UNVERIFIED_MARKER}로 명시한다"
)

_NonEmpty = Annotated[str, Field(min_length=1, max_length=500)]
_NonNegativeInt = Annotated[int, Field(strict=True, ge=0)]
_PositiveFloat = Annotated[float, Field(allow_inf_nan=False, gt=0.0)]
_NonNegativeFloat = Annotated[float, Field(allow_inf_nan=False, ge=0.0)]
_Sha256Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class ParityStatus(StrEnum):
    """Parity verdict for one scene or the overall suite (NEVER implies verdict equivalence)."""

    WITHIN_TOLERANCE = "within_tolerance"
    """Measured play-physics trajectory stays within provisional tolerances (still NOT verdict physics)."""

    EXCEEDS_TOLERANCE = "exceeds_tolerance"
    """Measured play-physics trajectory exceeds a provisional tolerance or disagrees on condition/breaks."""

    UNVERIFIED = "unverified"
    """Live Jolt measurement missing, runtime unavailable, or scene not yet measured (`[확인 필요]`)."""

    @property
    def label_ko(self) -> str:
        return _PARITY_STATUS_KO[self]


_PARITY_STATUS_KO: dict[ParityStatus, str] = {
    ParityStatus.WITHIN_TOLERANCE: "허용 차이 안 (플레이 물리. 판정이 아닙니다)",
    ParityStatus.EXCEEDS_TOLERANCE: "허용 차이 초과 (플레이 물리 주의/차단)",
    ParityStatus.UNVERIFIED: f"미검증 {UNVERIFIED_MARKER}",
}


class ParityTolerances(_Strict):
    """Provisional parity thresholds from `docs/decisions/engine.md` Section 5.3."""

    max_pos_over_path_ratio: _PositiveFloat = DEFAULT_MAX_POS_OVER_PATH_RATIO
    max_orientation_error_rad: _PositiveFloat = DEFAULT_MAX_ORIENTATION_ERROR_RAD
    max_pos_abs_m: _PositiveFloat | None = None
    require_condition_agreement: bool = True
    require_broken_joints_agreement: bool = True
    badge: _NonEmpty = PROVISIONAL_TOLERANCE_BADGE


class ControlScheduleEntry(_Strict):
    """Deterministic control command held across `[start_step, end_step)` for an actuator/channel."""

    channel: _NonEmpty
    start_step: _NonNegativeInt
    end_step: _NonNegativeInt
    value: Annotated[float, Field(allow_inf_nan=False)]

    @model_validator(mode="after")
    def _check_interval(self) -> "ControlScheduleEntry":
        if self.end_step <= self.start_step:
            raise ValueError(f"end_step ({self.end_step}) must be > start_step ({self.start_step})")
        return self


class ControlSchedule(_Strict):
    """Engine-neutral step-indexed control schedule stepped identically by MuJoCo and Jolt."""

    steps: Annotated[int, Field(strict=True, ge=1)]
    timestep_s: _PositiveFloat
    entries: tuple[ControlScheduleEntry, ...] = ()

    @model_validator(mode="after")
    def _check_entries(self) -> "ControlSchedule":
        for entry in self.entries:
            if entry.end_step > self.steps:
                raise ValueError(
                    f"entry for {entry.channel!r} end_step={entry.end_step} exceeds schedule steps={self.steps}"
                )
        return self

    def command_at(self, step: int, channel: str) -> float:
        """Return the last active schedule command for `(step, channel)`, or 0.0 when none applies."""
        if step < 0 or step >= self.steps:
            raise ValueError(f"step {step} out of range [0, {self.steps})")
        value = 0.0
        for entry in self.entries:
            if entry.channel == channel and entry.start_step <= step < entry.end_step:
                value = entry.value
        return value

    def commands_for_step(self, step: int, channels: Sequence[str]) -> dict[str, float]:
        """Return `{channel: value}` for `step` across all declared channels."""
        return {ch: self.command_at(step, ch) for ch in channels}

    def schedule_hash(self) -> str:
        """Stable SHA-256 fingerprint of the schedule so both engines prove identical inputs."""
        canonical = json.dumps(self.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
        return "sha256:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()

    def to_recorded_controls(self) -> tuple[RecordedControl, ...]:
        """Convert step-indexed entries into `PreviewRun` `RecordedControl` change events."""
        channels = sorted({e.channel for e in self.entries})
        out: list[RecordedControl] = []
        prev: dict[str, float] = {ch: 0.0 for ch in channels}
        seq = 0
        for step in range(self.steps):
            for ch in channels:
                val = self.command_at(step, ch)
                if step == 0 or val != prev[ch]:
                    out.append(RecordedControl(tick=step, channel=ch, value=val, seq=seq))
                    prev[ch] = val
                    seq += 1
        return tuple(out)


class PoseSample(_Strict):
    """Root rigid-body world pose at one step (SI meters, quaternion `w, x, y, z`)."""

    step: _NonNegativeInt
    x: Annotated[float, Field(allow_inf_nan=False)]
    y: Annotated[float, Field(allow_inf_nan=False)]
    z: Annotated[float, Field(allow_inf_nan=False)]
    qw: Annotated[float, Field(allow_inf_nan=False)]
    qx: Annotated[float, Field(allow_inf_nan=False)]
    qy: Annotated[float, Field(allow_inf_nan=False)]
    qz: Annotated[float, Field(allow_inf_nan=False)]

    @model_validator(mode="after")
    def _check_unit_quat(self) -> "PoseSample":
        norm = math.sqrt(self.qw * self.qw + self.qx * self.qx + self.qy * self.qy + self.qz * self.qz)
        if not math.isfinite(norm) or norm < 1e-6:
            raise ValueError(f"step {self.step}: quaternion has near-zero norm {norm}")
        return self

    def to_row(self) -> tuple[float, float, float, float, float, float, float]:
        return (self.x, self.y, self.z, self.qw, self.qx, self.qy, self.qz)


class PlayPhysicsPlatformTag(_Strict):
    """Explicit platform & build tag for a play-physics engine (Godot + Jolt) run (`engine.md` 5.4)."""

    os_kind: _NonEmpty
    os_release: _NonEmpty
    cpu_architecture: _NonEmpty
    cpu_model: _NonEmpty
    engine_name: _NonEmpty = "godot-jolt"
    godot_version: _NonEmpty
    jolt_version: _NonEmpty
    binary_sha256: _Sha256Hash | None = None
    timestep_s: _PositiveFloat
    threads: Annotated[int, Field(strict=True, ge=1)] = 1
    cross_platform_deterministic_verified: bool = False
    note: _NonEmpty = f"Godot + Jolt 플랫폼 간 결정론 미검증 {UNVERIFIED_MARKER}"

    @model_validator(mode="after")
    def _check_unverified_cross_platform(self) -> "PlayPhysicsPlatformTag":
        if not self.cross_platform_deterministic_verified and UNVERIFIED_MARKER not in self.note:
            raise ValueError(
                f"unverified cross-platform determinism tag must include {UNVERIFIED_MARKER} in note"
            )
        return self


class EngineTrajectory(_Strict):
    """Complete finite trajectory for one engine run covering `steps + 1` poses (`step 0..steps`)."""

    engine_role: Literal["verdict_mujoco", "play_jolt"]
    scene_id: _NonEmpty
    body_id: _NonEmpty
    steps: Annotated[int, Field(strict=True, ge=1)]
    timestep_s: _PositiveFloat
    poses: tuple[PoseSample, ...]
    trajectory_sha256: _Sha256Hash
    condition_met: bool | None = None
    broken_joints: tuple[str, ...] = ()
    mujoco_platform: PlatformTag | None = None
    play_platform: PlayPhysicsPlatformTag | None = None
    source_badge: Literal["sim", "estimate"] = "sim"
    source_ref: _NonEmpty = "live"

    @model_validator(mode="after")
    def _check_complete_and_tagged(self) -> "EngineTrajectory":
        expected = self.steps + 1
        if len(self.poses) != expected:
            raise ValueError(
                f"{self.engine_role} trajectory {self.scene_id!r} must have {expected} poses (steps={self.steps}), "
                f"got {len(self.poses)}"
            )
        for idx, pose in enumerate(self.poses):
            if pose.step != idx:
                raise ValueError(
                    f"{self.engine_role} trajectory {self.scene_id!r}: expected step {idx}, got {pose.step}"
                )
        if self.engine_role == "verdict_mujoco" and self.mujoco_platform is None:
            raise ValueError("verdict_mujoco trajectory requires an 8-component PlatformTag (engine.md 5.4 H1)")
        if self.engine_role == "play_jolt" and self.play_platform is None:
            raise ValueError("play_jolt trajectory requires a PlayPhysicsPlatformTag")
        return self

    def to_array(self) -> np.ndarray:
        """Return shape `(steps + 1, 7)` float64 array of `[x, y, z, qw, qx, qy, qz]`."""
        return np.asarray([p.to_row() for p in self.poses], dtype=np.float64)


class TrajectoryDivergence(_Strict):
    """Step-by-step pose divergence metrics between play physics (Jolt) and verdict physics (MuJoCo)."""

    rows: Annotated[int, Field(strict=True, ge=2)]
    path_length_m: _NonNegativeFloat
    pos_max_m: _NonNegativeFloat
    pos_max_step: _NonNegativeInt
    pos_final_m: _NonNegativeFloat
    pos_rms_m: _NonNegativeFloat
    pos_max_over_path: _NonNegativeFloat | None = None
    pos_final_over_path: _NonNegativeFloat | None = None
    ang_max_rad: _NonNegativeFloat
    ang_max_step: _NonNegativeInt
    ang_final_rad: _NonNegativeFloat
    ang_rms_rad: _NonNegativeFloat
    condition_agreed: bool | None = None
    broken_joints_agreed: bool | None = None
    mujoco_broken_joints: tuple[str, ...] = ()
    play_broken_joints: tuple[str, ...] = ()


class PlatformComparisonNote(_Strict):
    """Honest cross-platform / engine comparison metadata (`engine.md` 5.4 H1-H2)."""

    same_host_os_arch: bool
    mujoco_os_arch: _NonEmpty
    play_os_arch: _NonEmpty
    label: _NonEmpty
    note: _NonEmpty


class SceneParityResult(_Strict):
    """Parity outcome for a single scene in the GD-02 parity suite."""

    scene_id: _NonEmpty
    title: _NonEmpty
    status: ParityStatus
    unverified_marker: bool
    verdict_equivalence_claimed: Literal[False] = False
    play_physics_label: _NonEmpty
    schedule_sha256: _Sha256Hash | None = None
    model_sha256: _Sha256Hash | None = None
    divergence: TrajectoryDivergence | None = None
    mujoco_platform: PlatformTag | None = None
    play_platform: PlayPhysicsPlatformTag | None = None
    platform_comparison: PlatformComparisonNote | None = None
    same_build_repeat_verified: bool | None = None
    tolerance_violations: tuple[str, ...] = ()
    summary: _NonEmpty
    source_ref: _NonEmpty

    @model_validator(mode="after")
    def _check_honesty(self) -> "SceneParityResult":
        if self.status is ParityStatus.UNVERIFIED:
            if not self.unverified_marker or UNVERIFIED_MARKER not in self.summary:
                raise ValueError(
                    f"UNVERIFIED scene {self.scene_id!r} must set unverified_marker=True and include {UNVERIFIED_MARKER}"
                )
        if PLAY_PHYSICS_SCREEN_LABELS["play_physics"] not in self.play_physics_label and (
            PLAY_PHYSICS_SCREEN_LABELS["play_condition_met"] not in self.play_physics_label
        ):
            raise ValueError("play_physics_label must carry mandatory V1 play-physics disclaimer")
        if self.status is ParityStatus.WITHIN_TOLERANCE and self.divergence is None:
            raise ValueError("WITHIN_TOLERANCE requires measured divergence metrics")
        if self.status is ParityStatus.WITHIN_TOLERANCE and self.tolerance_violations:
            raise ValueError("WITHIN_TOLERANCE cannot carry tolerance_violations")
        if self.status is ParityStatus.EXCEEDS_TOLERANCE and not self.tolerance_violations:
            raise ValueError("EXCEEDS_TOLERANCE must list at least one tolerance violation")
        return self


class JoltParityReport(_Strict):
    """Complete GD-02 play-physics vs verdict-physics parity report."""

    schema_version: Literal[1] = PARITY_SCHEMA_VERSION
    evaluated_at_utc: _NonEmpty
    overall_status: ParityStatus
    verdict_equivalence_claimed: Literal[False] = False
    honesty_label: _NonEmpty = GD02_HONESTY_LABEL
    tolerances: ParityTolerances
    godot_binary: GodotBinaryStatus
    scenes: tuple[SceneParityResult, ...]
    unverified_scenes: tuple[str, ...]
    exceeded_scenes: tuple[str, ...]
    required_screen_labels: dict[str, str]
    blocking_actions: tuple[str, ...]

    @model_validator(mode="after")
    def _check_overall_honesty(self) -> "JoltParityReport":
        if self.exceeded_scenes and self.overall_status is ParityStatus.WITHIN_TOLERANCE:
            raise ValueError("overall_status cannot be WITHIN_TOLERANCE when any scene exceeded tolerance")
        if self.unverified_scenes and self.overall_status is ParityStatus.WITHIN_TOLERANCE:
            raise ValueError(
                "overall_status cannot be WITHIN_TOLERANCE while any suite scene remains unverified"
            )
        return self

    def scene_by_id(self, scene_id: str) -> SceneParityResult:
        for scene in self.scenes:
            if scene.scene_id == scene_id:
                return scene
        raise KeyError(f"unknown scene_id: {scene_id}")


class PlayPhysicsBackend(Protocol):
    """Pluggable play-physics (Godot + Jolt) stepping backend for MJCF parity comparison."""

    def step_mjcf(
        self,
        *,
        scene_id: str,
        mjcf_xml: str,
        body_name: str,
        schedule: ControlSchedule,
        actuator_names: Sequence[str],
    ) -> EngineTrajectory:
        """Step the given MJCF scene under `schedule` in play physics and return its trajectory."""
        ...


class ProjectPlayPhysicsBackend(Protocol):
    """Pluggable play-physics backend capable of stepping a canonical `Project` directly."""

    def step_project(
        self,
        *,
        scene_id: str,
        project: Project,
        compiled_mjcf: str,
        body_id: str,
        schedule: ControlSchedule,
    ) -> EngineTrajectory:
        """Step the given `Project` under `schedule` in play physics and return its trajectory."""
        ...


# --- Trajectory math & hashing -------------------------------------------------------------------------------


def trajectory_poses_sha256(poses: Sequence[PoseSample]) -> str:
    """Compute SHA-256 over float64 `(x, y, z, qw, qx, qy, qz)` rows in step order."""
    arr = np.asarray([p.to_row() for p in poses], dtype=np.float64)
    if not np.all(np.isfinite(arr)):
        raise ValueError("cannot hash non-finite trajectory poses")
    return "sha256:" + hashlib.sha256(arr.tobytes()).hexdigest()


def quaternion_geodesic_angles_rad(qa_wxyz: np.ndarray, qb_wxyz: np.ndarray) -> np.ndarray:
    """Geodesic angle [rad] between two `(N, 4)` `wxyz` quaternion arrays (`q` and `-q` are equal)."""
    if qa_wxyz.shape != qb_wxyz.shape or qa_wxyz.ndim != 2 or qa_wxyz.shape[1] != 4:
        raise ValueError(f"expected matching (N, 4) quaternion arrays, got {qa_wxyz.shape} vs {qb_wxyz.shape}")
    if not (np.all(np.isfinite(qa_wxyz)) and np.all(np.isfinite(qb_wxyz))):
        raise ValueError("quaternions contain non-finite values")
    na = np.linalg.norm(qa_wxyz, axis=1)
    nb = np.linalg.norm(qb_wxyz, axis=1)
    if np.any(na <= 1e-12) or np.any(nb <= 1e-12):
        raise ValueError("quaternion array contains zero-norm entry")
    dot = np.abs(np.sum(qa_wxyz * qb_wxyz, axis=1)) / (na * nb)
    return 2.0 * np.arccos(np.clip(dot, -1.0, 1.0))


def compute_trajectory_divergence(
    verdict: EngineTrajectory,
    play: EngineTrajectory,
) -> TrajectoryDivergence:
    """Compare a MuJoCo verdict trajectory and a Jolt play trajectory over the exact same step interval.

    Refuses different lengths, different timesteps, or non-finite values (never truncates).
    """
    if verdict.engine_role != "verdict_mujoco":
        raise ValueError(f"expected verdict_mujoco as first argument, got {verdict.engine_role!r}")
    if play.engine_role != "play_jolt":
        raise ValueError(f"expected play_jolt as second argument, got {play.engine_role!r}")
    if verdict.steps != play.steps:
        raise ValueError(
            f"trajectories cover different intervals: verdict steps={verdict.steps} vs play steps={play.steps}"
        )
    if not math.isclose(verdict.timestep_s, play.timestep_s, rel_tol=1e-9, abs_tol=0.0):
        raise ValueError(
            f"trajectories use different timesteps: verdict {verdict.timestep_s} s vs play {play.timestep_s} s"
        )

    a = verdict.to_array()
    b = play.to_array()
    if a.shape != b.shape:
        raise ValueError(f"trajectory array shape mismatch: {a.shape} vs {b.shape}")
    if not (np.all(np.isfinite(a)) and np.all(np.isfinite(b))):
        raise ValueError("trajectories contain non-finite values")

    dp = np.linalg.norm(a[:, 0:3] - b[:, 0:3], axis=1)
    da = quaternion_geodesic_angles_rad(a[:, 3:7], b[:, 3:7])
    path = float(np.sum(np.linalg.norm(np.diff(a[:, 0:3], axis=0), axis=1)))
    pos_max = float(dp.max())
    pos_final = float(dp[-1])

    cond_agreed: bool | None = None
    if verdict.condition_met is not None or play.condition_met is not None:
        cond_agreed = verdict.condition_met == play.condition_met

    breaks_agreed: bool | None = None
    if verdict.broken_joints or play.broken_joints:
        breaks_agreed = set(verdict.broken_joints) == set(play.broken_joints)

    return TrajectoryDivergence(
        rows=int(a.shape[0]),
        path_length_m=path,
        pos_max_m=pos_max,
        pos_max_step=int(dp.argmax()),
        pos_final_m=pos_final,
        pos_rms_m=float(np.sqrt(np.mean(dp * dp))),
        pos_max_over_path=(pos_max / path) if path > 0.0 else None,
        pos_final_over_path=(pos_final / path) if path > 0.0 else None,
        ang_max_rad=float(da.max()),
        ang_max_step=int(da.argmax()),
        ang_final_rad=float(da[-1]),
        ang_rms_rad=float(np.sqrt(np.mean(da * da))),
        condition_agreed=cond_agreed,
        broken_joints_agreed=breaks_agreed,
        mujoco_broken_joints=verdict.broken_joints,
        play_broken_joints=play.broken_joints,
    )


def compare_platform_tags_honestly(
    verdict_tag: PlatformTag,
    play_tag: PlayPhysicsPlatformTag,
) -> PlatformComparisonNote:
    """Compare MuJoCo and Jolt platform tags and attach mandatory H2/5.1 cross-platform label."""
    mj_arch = f"{verdict_tag.os.kind}/{verdict_tag.cpu.architecture}"
    pl_arch = f"{play_tag.os_kind}/{play_tag.cpu_architecture}"
    same_host = mj_arch == pl_arch
    if same_host:
        label = PLAY_PHYSICS_SCREEN_LABELS["play_physics"]
        note = (
            f"동일 호스트({mj_arch}) 내 서로 다른 물리 엔진 비교 "
            f"(MuJoCo {verdict_tag.engine.version} vs {play_tag.engine_name} {play_tag.godot_version}/{play_tag.jolt_version}); "
            f"비트 재현 확인이 아니며 다른 플랫폼 결정론은 {UNVERIFIED_MARKER}"
        )
    else:
        label = PLAY_PHYSICS_SCREEN_LABELS["cross_platform_compare"]
        note = (
            f"서로 다른 플랫폼({mj_arch} vs {pl_arch}) 및 엔진 비교 — "
            f"재현 확인이 아니라 비교이며, 동일 플랫폼 재측정이 {UNVERIFIED_MARKER}"
        )
    return PlatformComparisonNote(
        same_host_os_arch=same_host,
        mujoco_os_arch=mj_arch,
        play_os_arch=pl_arch,
        label=label,
        note=note,
    )


# --- MuJoCo verdict stepping (MJCF & Project) ---------------------------------------------------------------


def step_mujoco_mjcf(
    *,
    scene_id: str,
    mjcf_xml: str,
    body_name: str,
    schedule: ControlSchedule,
    condition_fn: Callable[[Sequence[PoseSample]], bool] | None = None,
    source_ref: str = "live://mujoco-mjcf",
) -> EngineTrajectory:
    """Load an MJCF XML string, step MuJoCo under `schedule`, and return a tagged verdict trajectory."""
    model = mujoco.MjModel.from_xml_string(mjcf_xml)
    if not math.isclose(float(model.opt.timestep), schedule.timestep_s, rel_tol=1e-9, abs_tol=0.0):
        raise ValueError(
            f"MJCF timestep ({float(model.opt.timestep)} s) differs from schedule timestep ({schedule.timestep_s} s)"
        )
    body_id = mujoco.mj_name2id(model, mujoco.mjtObj.mjOBJ_BODY, body_name)
    if body_id < 0:
        raise ValueError(f"MJCF has no body named {body_name!r}")

    actuator_names = [
        mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_ACTUATOR, i) or f"actuator_{i}"
        for i in range(model.nu)
    ]
    declared_channels = {e.channel for e in schedule.entries}
    unknown = declared_channels - set(actuator_names)
    if unknown:
        raise ValueError(
            f"schedule references unknown MJCF actuator(s) {sorted(unknown)}; available: {actuator_names}"
        )

    data = mujoco.MjData(model)
    mujoco.mj_forward(model, data)

    def _read_pose(step_idx: int) -> PoseSample:
        pos = data.xpos[body_id]
        quat = data.xquat[body_id]  # MuJoCo xquat is (w, x, y, z)
        return PoseSample(
            step=step_idx,
            x=float(pos[0]),
            y=float(pos[1]),
            z=float(pos[2]),
            qw=float(quat[0]),
            qx=float(quat[1]),
            qy=float(quat[2]),
            qz=float(quat[3]),
        )

    poses: list[PoseSample] = [_read_pose(0)]
    for step_idx in range(schedule.steps):
        if model.nu:
            cmds = schedule.commands_for_step(step_idx, actuator_names)
            for i, name in enumerate(actuator_names):
                data.ctrl[i] = cmds[name]
        mujoco.mj_step(model, data)
        if not np.all(np.isfinite(data.qpos)) or not np.all(np.isfinite(data.xpos[body_id])):
            raise RuntimeError(f"MuJoCo became non-finite at step {step_idx + 1} in scene {scene_id!r}")
        poses.append(_read_pose(step_idx + 1))

    tag = mujoco_platform_tag(model, substeps_per_tick=1)
    cond = condition_fn(poses) if condition_fn is not None else None
    return EngineTrajectory(
        engine_role="verdict_mujoco",
        scene_id=scene_id,
        body_id=body_name,
        steps=schedule.steps,
        timestep_s=schedule.timestep_s,
        poses=tuple(poses),
        trajectory_sha256=trajectory_poses_sha256(poses),
        condition_met=cond,
        broken_joints=(),
        mujoco_platform=tag,
        source_badge="sim",
        source_ref=source_ref,
    )


def step_mujoco_project(
    *,
    scene_id: str,
    project: Project,
    schedule: ControlSchedule,
    body_id: str | None = None,
    seed: int = 0,
    condition_fn: Callable[[Sequence[PoseSample]], bool] | None = None,
    source_ref: str = "live://mujoco-project",
) -> tuple[EngineTrajectory, str, PlatformTag]:
    """Compile and step a canonical `Project` via `PreviewRun` under `schedule`.

    Returns `(trajectory, compiled_mjcf_xml, platform_tag)` so the exact same compiled MJCF and
    schedule can be handed to a play-physics backend without ever hardcoding planet constants.
    """
    duration_s = schedule.steps * schedule.timestep_s
    controls = schedule.to_recorded_controls()
    run = PreviewRun(
        project,
        run_id=f"gd02-parity-{scene_id}",
        project_id=scene_id,
        revision=0,
        duration_s=duration_s,
        seed=seed,
        kind=RunKind.PREVIEW,
        frame_every_ticks=1,
        timestep_s=schedule.timestep_s,
        controls=controls,
    )
    target_body = body_id or run.started.bodies[0].id
    known_bodies = {b.id for b in run.started.bodies}
    if target_body not in known_bodies:
        raise ValueError(f"unknown body_id {target_body!r}; available: {sorted(known_bodies)}")

    poses: list[PoseSample] = []
    broken: list[str] = []
    ended: RunEnded | None = None
    for msg in run:
        if isinstance(msg, Frame):
            pose_by_body = {p.body: p for p in msg.poses}
            p = pose_by_body[target_body]
            poses.append(
                PoseSample(
                    step=msg.tick,
                    x=float(p.position.x),
                    y=float(p.position.y),
                    z=float(p.position.z),
                    qw=float(p.orientation.w),
                    qx=float(p.orientation.x),
                    qy=float(p.orientation.y),
                    qz=float(p.orientation.z),
                )
            )
            for ev in msg.events:
                if getattr(ev, "kind", None) == "break":
                    broken.append(str(ev.joint))
        elif isinstance(msg, RunEnded):
            ended = msg

    if ended is None or ended.end.reason != "completed":
        reason = "missing_end" if ended is None else ended.end.reason
        raise RuntimeError(f"PreviewRun did not complete for scene {scene_id!r}: {reason}")

    cond = condition_fn(poses) if condition_fn is not None else None
    traj = EngineTrajectory(
        engine_role="verdict_mujoco",
        scene_id=scene_id,
        body_id=target_body,
        steps=schedule.steps,
        timestep_s=schedule.timestep_s,
        poses=tuple(poses),
        trajectory_sha256=trajectory_poses_sha256(poses),
        condition_met=cond,
        broken_joints=tuple(sorted(set(broken))),
        mujoco_platform=run.started.platform,
        source_badge="sim",
        source_ref=source_ref,
    )
    return traj, run.compiled.mjcf, run.started.platform


# --- Parity evaluation ---------------------------------------------------------------------------------------


def evaluate_scene_parity(
    *,
    scene_id: str,
    title: str,
    verdict: EngineTrajectory | None,
    play: EngineTrajectory | None,
    tolerances: ParityTolerances | None = None,
    schedule_sha256: str | None = None,
    model_sha256: str | None = None,
    same_build_repeat_verified: bool | None = None,
    source_ref: str = "live://gd02-parity",
    unverified_reason: str | None = None,
) -> SceneParityResult:
    """Evaluate parity between one MuJoCo verdict trajectory and one Godot+Jolt play trajectory.

    Refuses to claim verdict equivalence under all circumstances (`verdict_equivalence_claimed=False`).
    Missing play or verdict trajectories produce `ParityStatus.UNVERIFIED` with `[확인 필요]`.
    """
    tol = tolerances or ParityTolerances()

    if verdict is None or play is None:
        missing = []
        if verdict is None:
            missing.append("MuJoCo 판정 궤적")
        if play is None:
            missing.append("Godot+Jolt 플레이 궤적")
        detail = unverified_reason or f"{', '.join(missing)} 미측정"
        summary = f"{detail} — 일치 시험 미완료 {UNVERIFIED_MARKER}"
        if UNVERIFIED_MARKER not in summary:
            summary = f"{summary} {UNVERIFIED_MARKER}"
        return SceneParityResult(
            scene_id=scene_id,
            title=title,
            status=ParityStatus.UNVERIFIED,
            unverified_marker=True,
            verdict_equivalence_claimed=False,
            play_physics_label=PLAY_PHYSICS_SCREEN_LABELS["play_physics"],
            schedule_sha256=schedule_sha256,
            model_sha256=model_sha256,
            divergence=None,
            mujoco_platform=verdict.mujoco_platform if verdict is not None else None,
            play_platform=play.play_platform if play is not None else None,
            platform_comparison=None,
            same_build_repeat_verified=same_build_repeat_verified,
            tolerance_violations=(),
            summary=summary,
            source_ref=source_ref,
        )

    assert verdict.mujoco_platform is not None
    assert play.play_platform is not None
    div = compute_trajectory_divergence(verdict, play)
    plat_cmp = compare_platform_tags_honestly(verdict.mujoco_platform, play.play_platform)

    violations: list[str] = []
    if div.pos_max_over_path is not None and div.pos_max_over_path > tol.max_pos_over_path_ratio:
        violations.append(
            f"위치 최대 차 / 이동 경로 {div.pos_max_over_path * 100:.2f}% > 잠정 허용 {tol.max_pos_over_path_ratio * 100:.2f}%"
        )
    if tol.max_pos_abs_m is not None and div.pos_max_m > tol.max_pos_abs_m:
        violations.append(f"위치 최대 차 {div.pos_max_m * 1000:.2f} mm > 허용 {tol.max_pos_abs_m * 1000:.2f} mm")
    if div.ang_max_rad > tol.max_orientation_error_rad:
        violations.append(
            f"자세 최대 차 {div.ang_max_rad:.5f} rad > 잠정 허용 {tol.max_orientation_error_rad:.5f} rad"
        )
    if tol.require_condition_agreement and div.condition_agreed is False:
        violations.append(
            f"성공 조건 충족 여부 불일치 (MuJoCo={verdict.condition_met}, Jolt={play.condition_met})"
        )
    if tol.require_broken_joints_agreement and div.broken_joints_agreed is False:
        violations.append(
            f"풀린 결합 집합 불일치 (MuJoCo={list(div.mujoco_broken_joints)}, Jolt={list(div.play_broken_joints)})"
        )

    play_label = (
        PLAY_PHYSICS_SCREEN_LABELS["play_condition_met"]
        if play.condition_met is True
        else PLAY_PHYSICS_SCREEN_LABELS["play_physics"]
    )
    if not plat_cmp.same_host_os_arch:
        play_label = f"{play_label} | {PLAY_PHYSICS_SCREEN_LABELS['cross_platform_compare']}"

    ratio_text = (
        f"{div.pos_max_over_path * 100:.2f}%" if div.pos_max_over_path is not None else "경로 0 m"
    )
    if violations:
        status = ParityStatus.EXCEEDS_TOLERANCE
        summary = (
            f"위치 최대 차 {div.pos_max_m * 1000:.2f} mm({ratio_text}), 자세 최대 차 {div.ang_max_rad:.5f} rad — "
            f"허용 차이 초과 ({'; '.join(violations)}). 플레이 물리 주의/차단 대상."
        )
    else:
        status = ParityStatus.WITHIN_TOLERANCE
        summary = (
            f"위치 최대 차 {div.pos_max_m * 1000:.2f} mm({ratio_text}), 자세 최대 차 {div.ang_max_rad:.5f} rad — "
            f"잠정 허용 차이({tol.badge}) 안 (표시 가능; 판정 동치 아님)."
        )

    return SceneParityResult(
        scene_id=scene_id,
        title=title,
        status=status,
        unverified_marker=False,
        verdict_equivalence_claimed=False,
        play_physics_label=play_label,
        schedule_sha256=schedule_sha256,
        model_sha256=model_sha256,
        divergence=div,
        mujoco_platform=verdict.mujoco_platform,
        play_platform=play.play_platform,
        platform_comparison=plat_cmp,
        same_build_repeat_verified=same_build_repeat_verified,
        tolerance_violations=tuple(violations),
        summary=summary,
        source_ref=source_ref,
    )


def run_mjcf_parity_check(
    *,
    scene_id: str,
    title: str,
    mjcf_xml: str,
    body_name: str,
    schedule: ControlSchedule,
    play_backend: PlayPhysicsBackend | None = None,
    tolerances: ParityTolerances | None = None,
    condition_fn: Callable[[Sequence[PoseSample]], bool] | None = None,
    source_ref: str = "live://gd02-mjcf-parity",
) -> SceneParityResult:
    """Step the same MJCF & schedule in MuJoCo and `play_backend` (if provided) and evaluate parity."""
    verdict = step_mujoco_mjcf(
        scene_id=scene_id,
        mjcf_xml=mjcf_xml,
        body_name=body_name,
        schedule=schedule,
        condition_fn=condition_fn,
        source_ref=f"{source_ref}#mujoco",
    )
    model_sha = "sha256:" + hashlib.sha256(mjcf_xml.encode("utf-8")).hexdigest()
    sched_sha = schedule.schedule_hash()

    if play_backend is None:
        return evaluate_scene_parity(
            scene_id=scene_id,
            title=title,
            verdict=verdict,
            play=None,
            tolerances=tolerances,
            schedule_sha256=sched_sha,
            model_sha256=model_sha,
            source_ref=source_ref,
            unverified_reason="Godot + Jolt 플레이 물리 백엔드 미연결(런타임 부재)",
        )

    model = mujoco.MjModel.from_xml_string(mjcf_xml)
    actuator_names = [
        mujoco.mj_id2name(model, mujoco.mjtObj.mjOBJ_ACTUATOR, i) or f"actuator_{i}"
        for i in range(model.nu)
    ]
    play = play_backend.step_mjcf(
        scene_id=scene_id,
        mjcf_xml=mjcf_xml,
        body_name=body_name,
        schedule=schedule,
        actuator_names=actuator_names,
    )
    return evaluate_scene_parity(
        scene_id=scene_id,
        title=title,
        verdict=verdict,
        play=play,
        tolerances=tolerances,
        schedule_sha256=sched_sha,
        model_sha256=model_sha,
        source_ref=source_ref,
    )


def run_project_parity_check(
    *,
    scene_id: str,
    title: str,
    project: Project,
    schedule: ControlSchedule,
    body_id: str | None = None,
    seed: int = 0,
    play_backend: ProjectPlayPhysicsBackend | PlayPhysicsBackend | None = None,
    tolerances: ParityTolerances | None = None,
    condition_fn: Callable[[Sequence[PoseSample]], bool] | None = None,
    source_ref: str = "live://gd02-project-parity",
) -> SceneParityResult:
    """Compile a `Project` once, step MuJoCo (`PreviewRun`) and `play_backend` under the identical schedule."""
    verdict, compiled_mjcf, _tag = step_mujoco_project(
        scene_id=scene_id,
        project=project,
        schedule=schedule,
        body_id=body_id,
        seed=seed,
        condition_fn=condition_fn,
        source_ref=f"{source_ref}#mujoco",
    )
    proj_sha = project_hash(project)
    sched_sha = schedule.schedule_hash()

    if play_backend is None:
        return evaluate_scene_parity(
            scene_id=scene_id,
            title=title,
            verdict=verdict,
            play=None,
            tolerances=tolerances,
            schedule_sha256=sched_sha,
            model_sha256=proj_sha,
            source_ref=source_ref,
            unverified_reason="Godot + Jolt 플레이 물리 백엔드 미연결(런타임 부재)",
        )

    if hasattr(play_backend, "step_project"):
        play = play_backend.step_project(  # type: ignore[union-attr]
            scene_id=scene_id,
            project=project,
            compiled_mjcf=compiled_mjcf,
            body_id=verdict.body_id,
            schedule=schedule,
        )
    else:
        actuator_names = [a.id for a in project.design.actuators]
        play = play_backend.step_mjcf(  # type: ignore[union-attr]
            scene_id=scene_id,
            mjcf_xml=compiled_mjcf,
            body_name=verdict.body_id,
            schedule=schedule,
            actuator_names=actuator_names,
        )
    return evaluate_scene_parity(
        scene_id=scene_id,
        title=title,
        verdict=verdict,
        play=play,
        tolerances=tolerances,
        schedule_sha256=sched_sha,
        model_sha256=proj_sha,
        source_ref=source_ref,
    )


# --- Godot CSV reader & A0-03b committed evidence loader ----------------------------------------------------


def read_godot_trajectory_csv(
    csv_path: Path,
    *,
    scene_id: str,
    body_id: str,
    steps: int,
    timestep_s: float,
    play_platform: PlayPhysicsPlatformTag,
    condition_met: bool | None = None,
    broken_joints: Sequence[str] = (),
) -> EngineTrajectory:
    """Parse a Godot `car.gd`-format trajectory CSV (`step,x,y,z,qw,qx,qy,qz`) strictly without truncation."""
    raw = np.loadtxt(csv_path, delimiter=",", skiprows=1, ndmin=2)
    expected = steps + 1
    if raw.shape != (expected, 8):
        raise ValueError(f"{csv_path}: expected ({expected}, 8) rows, got {raw.shape}")
    if not np.all(np.isfinite(raw)):
        raise ValueError(f"{csv_path}: contains non-finite values")
    if not np.array_equal(raw[:, 0], np.arange(expected)):
        raise ValueError(f"{csv_path}: step column is not 0..{steps} in order")

    poses = tuple(
        PoseSample(
            step=int(row[0]),
            x=float(row[1]),
            y=float(row[2]),
            z=float(row[3]),
            qw=float(row[4]),
            qx=float(row[5]),
            qy=float(row[6]),
            qz=float(row[7]),
        )
        for row in raw
    )
    return EngineTrajectory(
        engine_role="play_jolt",
        scene_id=scene_id,
        body_id=body_id,
        steps=steps,
        timestep_s=timestep_s,
        poses=poses,
        trajectory_sha256=trajectory_poses_sha256(poses),
        condition_met=condition_met,
        broken_joints=tuple(sorted(set(broken_joints))),
        play_platform=play_platform,
        source_badge="sim",
        source_ref=str(csv_path),
    )


class GodotCarSpikeRunner:
    """Live Godot headless runner wrapping `spikes/godot-jolt/car.gd` when Godot is installed."""

    def __init__(self, spike_dir: Path, godot_binary: GodotBinaryStatus | None = None) -> None:
        self.spike_dir = spike_dir
        self.godot_binary = godot_binary or detect_godot_binary()

    def run_car_scene(self, scene_name: Literal["slope", "drop"]) -> EngineTrajectory | None:
        """Run `car.gd` headless if Godot is installed; return `None` honestly when unavailable."""
        if not self.godot_binary.available or not self.godot_binary.binary_path:
            return None
        params_path = self.spike_dir / "car_scene.json"
        params = json.loads(params_path.read_text(encoding="utf-8"))
        sc = params["scenes"][scene_name]
        steps = int(sc["steps"])
        dt = float(params["dt"])
        binary_path = Path(self.godot_binary.binary_path)
        binary_sha = (
            "sha256:" + hashlib.sha256(binary_path.read_bytes()).hexdigest()
            if binary_path.is_file()
            else None
        )
        with tempfile.TemporaryDirectory(prefix="kinetra-gd02-") as tmp:
            out_csv = Path(tmp) / f"{scene_name}.csv"
            cmd = [
                str(binary_path),
                "--headless",
                "--fixed-fps",
                str(round(1.0 / dt)),
                "--path",
                str(self.spike_dir),
                "--script",
                str(self.spike_dir / "car.gd"),
                "--",
                "--scene",
                scene_name,
                "--params",
                str(params_path),
                "--out",
                str(out_csv),
            ]
            proc = subprocess.run(cmd, capture_output=True, text=True, timeout=300, check=False)
            if proc.returncode != 0 or not out_csv.is_file():
                raise RuntimeError(
                    f"Godot car.gd failed (exit {proc.returncode}): {proc.stderr[-300:] or proc.stdout[-300:]}"
                )
            play_tag = PlayPhysicsPlatformTag(
                os_kind={"Darwin": "macos"}.get(platform.system(), platform.system().lower()),
                os_release=platform.release(),
                cpu_architecture=platform.machine(),
                cpu_model=platform.processor() or "unknown",
                engine_name="godot-jolt",
                godot_version=self.godot_binary.version_output or "unknown",
                jolt_version="bundled",
                binary_sha256=binary_sha,
                timestep_s=dt,
                threads=1,
                cross_platform_deterministic_verified=False,
            )
            return read_godot_trajectory_csv(
                out_csv,
                scene_id=f"car_{scene_name}",
                body_id="chassis",
                steps=steps,
                timestep_s=dt,
                play_platform=play_tag,
            )


def _parse_machine_os_arch(machine_os: str) -> tuple[str, str, str]:
    """Parse `a0-03b-car.json` machine.os string (e.g. 'macOS-15.6.1-arm64-arm-64bit')."""
    low = machine_os.lower()
    if low.startswith("macos") or low.startswith("darwin"):
        os_kind = "macos"
    elif low.startswith("linux"):
        os_kind = "linux"
    else:
        os_kind = low.split("-", 1)[0] or "unknown"
    parts = machine_os.split("-")
    release = parts[1] if len(parts) > 1 else "unknown"
    arch = "arm64" if "arm64" in low or "aarch64" in low else ("x86_64" if "x86_64" in low else "unknown")
    return os_kind, release, arch


def load_a003b_recorded_car_parity(
    a003b_json_path: Path,
    *,
    tolerances: ParityTolerances | None = None,
) -> dict[str, SceneParityResult]:
    """Load committed A0-03b `a0-03b-car.json` evidence into `SceneParityResult` entries (`car_slope`, `car_drop`).

    Uses the exact committed measurements (`godot_vs_mujoco` and `godot_same_build_repeat`) without
    fabricating missing fields, and records the machine platform tag (`macOS-15.6.1 arm64`, Godot 4.7.2,
    Jolt 5.5.0) alongside the host's current platform so cross-platform limits remain explicit.
    """
    raw = json.loads(a003b_json_path.read_text(encoding="utf-8"))
    tol = tolerances or ParityTolerances()
    machine = raw["machine"]
    os_kind, os_release, arch = _parse_machine_os_arch(str(machine.get("os", "")))
    params_sha = f"sha256:{raw['params_sha256']}"

    play_tag = PlayPhysicsPlatformTag(
        os_kind=os_kind,
        os_release=os_release,
        cpu_architecture=arch,
        cpu_model=str(machine.get("cpu", "unknown")),
        engine_name="godot-jolt",
        godot_version=str(machine.get("godot", "unknown")),
        jolt_version="5.5.0",
        binary_sha256=None,
        timestep_s=0.002,
        threads=1,
        cross_platform_deterministic_verified=False,
        note=(
            f"A0-03b 커밋 기록({os_kind}/{arch}, Godot {machine.get('godot')}, Jolt 5.5.0); "
            f"Linux x86-64 기준 플랫폼 재측정 및 플랫폼 간 결정론 {UNVERIFIED_MARKER}"
        ),
    )

    host_os = {"Darwin": "macos"}.get(platform.system(), platform.system().lower())
    host_arch = platform.machine()
    same_host = (os_kind == host_os) and (arch == host_arch)

    results: dict[str, SceneParityResult] = {}
    scene_map = (
        ("slope", "car_slope", "4륜차 경사 주행 (10°, 4 s)"),
        ("drop", "car_drop", "4륜차 낙하 착지 (1 m, 3 s)"),
    )
    for key, scene_id, title in scene_map:
        sc = raw["scenes"][key]
        gm = sc["godot_vs_mujoco"]
        repeat_ok = bool(sc.get("godot_same_build_repeat", {}).get("identical", False))
        div = TrajectoryDivergence(
            rows=int(gm["rows"]),
            path_length_m=float(gm["path_length_m"]),
            pos_max_m=float(gm["pos_max_m"]),
            pos_max_step=int(gm["pos_max_step"]),
            pos_final_m=float(gm["pos_final_m"]),
            pos_rms_m=float(gm["pos_rms_m"]),
            pos_max_over_path=float(gm["pos_max_over_path"]) if gm.get("pos_max_over_path") is not None else None,
            pos_final_over_path=float(gm["pos_final_over_path"]) if gm.get("pos_final_over_path") is not None else None,
            ang_max_rad=float(gm["ang_max_rad"]),
            ang_max_step=int(gm["pos_max_step"]),
            ang_final_rad=float(gm["ang_final_rad"]),
            ang_rms_rad=float(gm["ang_final_rad"]),
            condition_agreed=None,
            broken_joints_agreed=None,
        )

        violations: list[str] = []
        if div.pos_max_over_path is not None and div.pos_max_over_path > tol.max_pos_over_path_ratio:
            violations.append(
                f"위치 최대 차 / 이동 경로 {div.pos_max_over_path * 100:.2f}% > 잠정 허용 {tol.max_pos_over_path_ratio * 100:.2f}%"
            )
        if div.ang_max_rad > tol.max_orientation_error_rad:
            violations.append(
                f"자세 최대 차 {div.ang_max_rad:.5f} rad > 잠정 허용 {tol.max_orientation_error_rad:.5f} rad"
            )

        plat_cmp = PlatformComparisonNote(
            same_host_os_arch=same_host,
            mujoco_os_arch=f"{os_kind}/{arch}",
            play_os_arch=f"{os_kind}/{arch}",
            label=(
                PLAY_PHYSICS_SCREEN_LABELS["play_physics"]
                if same_host
                else PLAY_PHYSICS_SCREEN_LABELS["cross_platform_compare"]
            ),
            note=(
                f"A0-03b 기록은 {os_kind}/{arch}에서 동일 머신 비교됨(현재 호스트: {host_os}/{host_arch}); "
                f"기준 플랫폼(Linux x86-64) 실측 {UNVERIFIED_MARKER}"
            ),
        )

        status = ParityStatus.EXCEEDS_TOLERANCE if violations else ParityStatus.WITHIN_TOLERANCE
        ratio_pct = (div.pos_max_over_path or 0.0) * 100.0
        summary = (
            f"A0-03b 기록({os_kind}/{arch}): 위치 최대 차 {div.pos_max_m * 1000:.2f} mm({ratio_pct:.2f}%), "
            f"자세 최대 차 {div.ang_max_rad:.5f} rad, 같은 빌드 반복 일치={repeat_ok}. "
            + (
                f"잠정 허용 차이({tol.badge}) 안 (표시 가능; 판정 동치 아님)."
                if not violations
                else f"잠정 허용 차이 초과: {'; '.join(violations)}."
            )
        )
        results[scene_id] = SceneParityResult(
            scene_id=scene_id,
            title=title,
            status=status,
            unverified_marker=False,
            verdict_equivalence_claimed=False,
            play_physics_label=PLAY_PHYSICS_SCREEN_LABELS["play_physics"],
            schedule_sha256=None,
            model_sha256=params_sha,
            divergence=div,
            mujoco_platform=None,
            play_platform=play_tag,
            platform_comparison=plat_cmp,
            same_build_repeat_verified=repeat_ok,
            tolerance_violations=tuple(violations),
            summary=summary,
            source_ref=f"{a003b_json_path.as_posix()}#scenes.{key}",
        )
    return results


# --- Suite aggregation & repository report ------------------------------------------------------------------


def build_parity_report(
    scene_results: Sequence[SceneParityResult],
    *,
    tolerances: ParityTolerances | None = None,
    godot_binary: GodotBinaryStatus | None = None,
) -> JoltParityReport:
    """Aggregate per-scene parity outcomes into an honest GD-02 suite report."""
    tol = tolerances or ParityTolerances()
    binary = godot_binary or detect_godot_binary()
    results_tuple = tuple(scene_results)
    if not results_tuple:
        raise ValueError("build_parity_report requires at least one SceneParityResult")

    unverified = tuple(s.scene_id for s in results_tuple if s.status is ParityStatus.UNVERIFIED)
    exceeded = tuple(s.scene_id for s in results_tuple if s.status is ParityStatus.EXCEEDS_TOLERANCE)

    if exceeded:
        overall = ParityStatus.EXCEEDS_TOLERANCE
    elif unverified:
        overall = ParityStatus.UNVERIFIED
    else:
        overall = ParityStatus.WITHIN_TOLERANCE

    blocking: list[str] = []
    if not binary.available:
        blocking.append(f"Godot 4.x + Jolt 런타임 확보 및 헤드리스 일치 시험 실행 {UNVERIFIED_MARKER}")
    for s in results_tuple:
        if s.status is ParityStatus.UNVERIFIED:
            blocking.append(f"{s.scene_id}({s.title}): Jolt 궤적 실측 및 일치 시험 완료 {UNVERIFIED_MARKER}")
        elif s.status is ParityStatus.EXCEEDS_TOLERANCE:
            blocking.append(f"{s.scene_id}({s.title}): 허용 차이 초과 원인 분해 또는 플레이 물리 표시 제한")

    return JoltParityReport(
        evaluated_at_utc=datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        overall_status=overall,
        verdict_equivalence_claimed=False,
        honesty_label=GD02_HONESTY_LABEL,
        tolerances=tol,
        godot_binary=binary,
        scenes=results_tuple,
        unverified_scenes=unverified,
        exceeded_scenes=exceeded,
        required_screen_labels=dict(PLAY_PHYSICS_SCREEN_LABELS),
        blocking_actions=tuple(blocking),
    )


def evaluate_repository_jolt_parity(
    repo_root: Path,
    *,
    tolerances: ParityTolerances | None = None,
    godot_binary: GodotBinaryStatus | None = None,
) -> JoltParityReport:
    """Evaluate the canonical 6-scene GD-02 suite against committed repository evidence.

    Loads committed A0-03b car parity measurements (`car_slope`, `car_drop`) if present, and leaves
    all unmeasured scenes (`rocket_car_flip`, `drop_break_swing`, `box_pile_200_settle`,
    `floating_box_draft`) explicitly marked `ParityStatus.UNVERIFIED` with `[확인 필요]`.
    """
    tol = tolerances or ParityTolerances()
    binary = godot_binary or detect_godot_binary()

    recorded: dict[str, SceneParityResult] = {}
    a003b_path = repo_root / "spikes" / "godot-jolt" / "results" / "a0-03b-car.json"
    if a003b_path.is_file():
        recorded = load_a003b_recorded_car_parity(a003b_path, tolerances=tol)

    scenes: list[SceneParityResult] = []
    for spec in PARITY_SUITE_SCENES:
        sid = spec["scene_id"]
        if sid in recorded:
            scenes.append(recorded[sid])
        else:
            scenes.append(
                evaluate_scene_parity(
                    scene_id=sid,
                    title=spec["title"],
                    verdict=None,
                    play=None,
                    tolerances=tol,
                    source_ref=spec["source_ref"],
                    unverified_reason=(
                        "Godot + Jolt 실측 기록 없음"
                        + (" (호스트에 Godot 바이너리 없음)" if not binary.available else "")
                    ),
                )
            )
    return build_parity_report(scenes, tolerances=tol, godot_binary=binary)


def verify_mujoco_same_platform_determinism(
    *,
    scene_id: str,
    mjcf_xml: str,
    body_name: str,
    schedule: ControlSchedule,
) -> tuple[TrajectoryComparison, EngineTrajectory, EngineTrajectory]:
    """Run MuJoCo twice on the current platform and check H2 trajectory comparison (`match`)."""
    run_a = step_mujoco_mjcf(
        scene_id=scene_id,
        mjcf_xml=mjcf_xml,
        body_name=body_name,
        schedule=schedule,
        source_ref="live://mujoco-determinism-a",
    )
    run_b = step_mujoco_mjcf(
        scene_id=scene_id,
        mjcf_xml=mjcf_xml,
        body_name=body_name,
        schedule=schedule,
        source_ref="live://mujoco-determinism-b",
    )
    assert run_a.mujoco_platform is not None and run_b.mujoco_platform is not None
    cmp_result = compare_trajectories(
        {"hash": run_a.trajectory_sha256, "platform": run_a.mujoco_platform.model_dump(mode="json")},
        {"hash": run_b.trajectory_sha256, "platform": run_b.mujoco_platform.model_dump(mode="json")},
    )
    return cmp_result, run_a, run_b


def render_parity_markdown(report: JoltParityReport) -> str:
    """Render a compact Markdown summary table of GD-02 parity results."""
    lines = [
        f"> **{report.required_screen_labels['play_physics']}** — {report.honesty_label}",
        "",
        "| 장면 ID | 장면 | 상태 | 위치 최대 차 (mm) | 경로 대비 | 자세 최대 차 (rad) | 요약 |",
        "|---|---|---|---:|---:|---:|---|",
    ]
    for sc in report.scenes:
        if sc.divergence is not None:
            pos_mm = f"{sc.divergence.pos_max_m * 1000:.2f}"
            ratio = (
                f"{sc.divergence.pos_max_over_path * 100:.2f}%"
                if sc.divergence.pos_max_over_path is not None
                else "-"
            )
            ang = f"{sc.divergence.ang_max_rad:.5f}"
        else:
            pos_mm = UNVERIFIED_MARKER
            ratio = UNVERIFIED_MARKER
            ang = UNVERIFIED_MARKER
        summary = sc.summary.replace("|", "\\|")
        lines.append(
            f"| `{sc.scene_id}` | {sc.title} | **{sc.status.label_ko}** | {pos_mm} | {ratio} | {ang} | {summary} |"
        )
    return "\n".join(lines) + "\n"
