"""Ghost racing: server-verified replay extraction, time-synced pose interpolation, and split deltas (N-02, #263).

Core guarantees (G4, V1, V4, H1–H3):
- **Server-verified source (V1, H1–H3)**: Every `GhostReplay` is extracted directly from a server-resimulated
  `LeaderboardEntry` (`ServerVerdict`) by replaying the exact verified Monte Carlo sample on the H3 reference
  platform and confirming `compare_trajectories(...) is TrajectoryComparison.MATCH` against the persisted
  `SampleTrajectoryRecord.trajectory`. Tampered entries, mismatched projects/seeds/controls, failed samples, or
  non-reference hosts are refused (`GhostError` / `ReferencePlatformError`).
- **Trajectory integrity (V4)**: Ghost keyframes store unmodified simulator poses (`BodyPose`) from `PreviewRun`.
  Evaluating `interpolate_ghost_at` at any recorded keyframe timestamp returns exact keyframe poses without drift.
  Between keyframes, positions are linearly interpolated and unit quaternions follow shortest-arc SLERP.
- **Zero physics interference**: During a `GhostRaceSession`, the player runs in an isolated `PreviewRun` whose
  compiled MuJoCo model, contacts, forces, solver settings, and trajectory hash are bit-for-bit identical to
  running the player alone without a ghost.
- **Split-time delta comparison**: `SplitGate` crossings are detected per body (using exact segment-AABB entry
  interpolation between frames when transitioning from outside to inside) and compared against the ghost's
  corresponding crossings (`delta_s = player_time_s - ghost_time_s`; negative = player ahead).
"""

from __future__ import annotations

import bisect
import json
import math
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Annotated, Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from kinetra_core import (
    BODY_IDS,
    BodyPose,
    BodyRef,
    Frame,
    Project,
    Quaternion,
    RecordedControl,
    RunCompleted,
    RunEnded,
    RunKind,
    RunStarted,
    RunStopped,
    TrajectoryComparison,
    TrajectoryEvidence,
    WorldPosition,
    compare_trajectories,
    load_body,
    verdict_assumption_table,
)
from kinetra_core.conventions import ID_PATTERN
from kinetra_core.frames import MAX_SEED, MAX_TICK
from kinetra_engine.parts import PartCache
from kinetra_engine.run import PreviewRun, end_tick

from .models import (
    ChallengeSpec,
    LeaderboardEntry,
    ReferencePlatformSpec,
    SampleOutcome,
    ServerVerdict,
    Submission,
    controls_hash,
)
from .resim import GoalEvaluator, _sample_assumptions, default_goal_evaluator

GHOST_REPLAY_FORMAT: Literal["kinetra.ghost_replay"] = "kinetra.ghost_replay"
GHOST_REPLAY_VERSION: Literal[1] = 1

GHOST_NON_INTERFERENCE_LABEL = (
    "고스트 비간섭: 고스트는 읽기 전용 궤적 오버레이로만 재생되며 플레이어 물리 시뮬레이션과 충돌·외력·제약을 전혀 공유하지 않는다"
)
GHOST_TRAJECTORY_INTEGRITY_LABEL = (
    "V4 궤적 무결성: 고스트 키프레임은 서버 재시뮬 궤적 해시와 일치 검증된 원본 시뮬 자세 그대로다"
)

_Id = Annotated[str, Field(pattern=ID_PATTERN)]
_Hash = Annotated[str, Field(pattern=r"^sha256:[0-9a-f]{64}$")]
_NonEmpty = Annotated[str, Field(min_length=1, max_length=200)]
_Seed = Annotated[int, Field(strict=True, ge=0, le=MAX_SEED)]
_Tick = Annotated[int, Field(strict=True, ge=0, le=MAX_TICK)]
_Finite = Annotated[float, Field(allow_inf_nan=False)]
_Positive = Annotated[float, Field(allow_inf_nan=False, gt=0)]
_NonNegative = Annotated[float, Field(allow_inf_nan=False, ge=0)]

_SLERP_DOT_THRESHOLD = 0.999999


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


class GhostError(ValueError):
    """Raised when ghost replay extraction, validation, or racing violates integrity or challenge rules."""


# --- Quaternion & pose interpolation ---------------------------------------------------------------------------


def slerp_quaternion(q0: Quaternion, q1: Quaternion, alpha: float) -> Quaternion:
    """Shortest-arc spherical linear interpolation between unit quaternions `q0` and `q1` for `alpha in [0, 1]`."""
    if not math.isfinite(alpha) or not 0.0 <= alpha <= 1.0:
        raise ValueError(f"alpha must be finite and in [0, 1], got {alpha}")
    if alpha == 0.0:
        return q0
    if alpha == 1.0:
        return q1

    x0, y0, z0, w0 = q0.x, q0.y, q0.z, q0.w
    x1, y1, z1, w1 = q1.x, q1.y, q1.z, q1.w

    dot = x0 * x1 + y0 * y1 + z0 * z1 + w0 * w1
    if dot < 0.0:
        x1, y1, z1, w1 = -x1, -y1, -z1, -w1
        dot = -dot

    if dot > _SLERP_DOT_THRESHOLD:
        x = x0 + alpha * (x1 - x0)
        y = y0 + alpha * (y1 - y0)
        z = z0 + alpha * (z1 - z0)
        w = w0 + alpha * (w1 - w0)
    else:
        dot = min(1.0, dot)
        theta_0 = math.acos(dot)
        sin_theta_0 = math.sin(theta_0)
        theta = theta_0 * alpha
        s0 = math.sin(theta_0 - theta) / sin_theta_0
        s1 = math.sin(theta) / sin_theta_0
        x = s0 * x0 + s1 * x1
        y = s0 * y0 + s1 * y1
        z = s0 * z0 + s1 * z1
        w = s0 * w0 + s1 * w1

    norm = math.hypot(x, y, z, w)
    if norm == 0.0 or not math.isfinite(norm):
        raise ValueError("degenerate quaternion during SLERP")
    return Quaternion(x=x / norm, y=y / norm, z=z / norm, w=w / norm)


def interpolate_pose(p0: BodyPose, p1: BodyPose, alpha: float) -> BodyPose:
    """Interpolate a body's pose: linear on world position, shortest-arc SLERP on orientation."""
    if p0.body != p1.body:
        raise ValueError(f"cannot interpolate poses of different bodies: {p0.body!r} vs {p1.body!r}")
    if not math.isfinite(alpha) or not 0.0 <= alpha <= 1.0:
        raise ValueError(f"alpha must be finite and in [0, 1], got {alpha}")
    if alpha == 0.0:
        return p0
    if alpha == 1.0:
        return p1
    pos = WorldPosition(
        x=p0.position.x + alpha * (p1.position.x - p0.position.x),
        y=p0.position.y + alpha * (p1.position.y - p0.position.y),
        z=p0.position.z + alpha * (p1.position.z - p0.position.z),
    )
    ori = slerp_quaternion(p0.orientation, p1.orientation, alpha)
    return BodyPose(body=p0.body, position=pos, orientation=ori)


# --- Ghost replay & split data models --------------------------------------------------------------------------


class GhostKeyframe(_Strict):
    """One recorded simulator pose snapshot in a `GhostReplay` (read-only visual overlay data)."""

    tick: _Tick
    sim_time_s: _NonNegative
    poses: Annotated[tuple[BodyPose, ...], Field(min_length=1, max_length=MAX_TICK)]

    @model_validator(mode="after")
    def _unique_bodies(self) -> GhostKeyframe:
        ids = [p.body for p in self.poses]
        if len(set(ids)) != len(ids):
            raise ValueError("each body may appear at most once per ghost keyframe")
        return self


class GhostReplay(_Strict):
    """Immutable, server-verified ghost trajectory extracted from an authoritative leaderboard entry."""

    format: Literal["kinetra.ghost_replay"] = GHOST_REPLAY_FORMAT
    schema_version: Literal[1] = GHOST_REPLAY_VERSION
    ghost_id: _NonEmpty
    submission_id: _NonEmpty
    challenge_id: _Id
    submitter: _NonEmpty
    planet: _Id
    definition_hash: _Hash
    goal_hash: _Hash
    controls_hash: _Hash
    seed: _Seed
    sample_index: Annotated[int, Field(strict=True, ge=0)]
    sample_outcome: SampleOutcome
    timestep_s: _Positive
    frame_every_ticks: Annotated[int, Field(strict=True, ge=1)]
    duration_s: _Positive
    last_tick: _Tick
    bodies: Annotated[tuple[BodyRef, ...], Field(min_length=1, max_length=MAX_TICK)]
    trajectory: TrajectoryEvidence
    keyframes: Annotated[tuple[GhostKeyframe, ...], Field(min_length=1)]
    labels: tuple[Annotated[str, Field(min_length=1)], ...] = (
        GHOST_NON_INTERFERENCE_LABEL,
        GHOST_TRAJECTORY_INTEGRITY_LABEL,
    )

    @model_validator(mode="after")
    def _validate_integrity(self) -> GhostReplay:
        if self.planet not in BODY_IDS:
            raise ValueError(f"unknown planet {self.planet!r}; expected one of {BODY_IDS}")
        body_ids = tuple(b.id for b in self.bodies)
        if len(set(body_ids)) != len(body_ids):
            raise ValueError("body ids must be unique")
        body_id_set = set(body_ids)

        if self.keyframes[0].tick != 0:
            raise ValueError(f"first ghost keyframe must be at tick 0, got tick {self.keyframes[0].tick}")
        if self.keyframes[-1].tick != self.last_tick:
            raise ValueError(
                f"final ghost keyframe tick {self.keyframes[-1].tick} does not match last_tick {self.last_tick}"
            )

        prev_tick = -1
        for kf in self.keyframes:
            if kf.tick <= prev_tick:
                raise ValueError(f"ghost keyframe ticks must strictly increase: {kf.tick} after {prev_tick}")
            expected_t = kf.tick * self.timestep_s
            if not math.isclose(kf.sim_time_s, expected_t, rel_tol=1e-9, abs_tol=1e-12):
                raise ValueError(
                    f"ghost keyframe tick {kf.tick} has sim_time_s={kf.sim_time_s}, expected {expected_t}"
                )
            if {p.body for p in kf.poses} != body_id_set:
                raise ValueError(f"ghost keyframe tick {kf.tick} bodies do not match GhostReplay.bodies")
            prev_tick = kf.tick
        return self

    @property
    def end_time_s(self) -> float:
        return self.keyframes[-1].sim_time_s

    def to_json(self, *, indent: int = 2) -> str:
        return json.dumps(self.model_dump(mode="json"), indent=indent, ensure_ascii=False, sort_keys=True) + "\n"

    @classmethod
    def from_json(cls, text: str) -> GhostReplay:
        return cls.model_validate_json(text)

    def save(self, path: str | Path) -> Path:
        target = Path(path)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(self.to_json(), encoding="utf-8")
        return target

    @classmethod
    def load(cls, path: str | Path) -> GhostReplay:
        return cls.from_json(Path(path).read_text(encoding="utf-8"))


class InterpolatedGhostState(_Strict):
    """Time-synchronized ghost body poses evaluated at a requested `sim_time_s`."""

    sim_time_s: _NonNegative
    clamped: bool
    bracket_ticks: tuple[_Tick, _Tick]
    alpha: Annotated[float, Field(allow_inf_nan=False, ge=0.0, le=1.0)]
    poses: Annotated[tuple[BodyPose, ...], Field(min_length=1)]

    def pose_of(self, body_id: str) -> BodyPose:
        for p in self.poses:
            if p.body == body_id:
                return p
        raise KeyError(f"unknown ghost body {body_id!r}")


class SplitPoint(_Strict):
    """World-frame 3D point [m] (+Z up)."""

    x: _Finite
    y: _Finite
    z: _Finite


class SplitBox(_Strict):
    """Axis-aligned world-frame box [m] defining a split or finish gate volume."""

    min: SplitPoint
    max: SplitPoint

    @model_validator(mode="after")
    def _ordered(self) -> SplitBox:
        if not (self.min.x <= self.max.x and self.min.y <= self.max.y and self.min.z <= self.max.z):
            raise ValueError("split box: every component of min must be <= max")
        return self

    def contains(self, x: float, y: float, z: float) -> bool:
        return self.min.x <= x <= self.max.x and self.min.y <= y <= self.max.y and self.min.z <= z <= self.max.z


class SplitGate(_Strict):
    """A checkpoint or finish gate measured against an instance's owning rigid body."""

    gate_id: _Id
    instance: _Id
    region: SplitBox


class SplitCrossing(_Strict):
    """First observed entry of a run into a `SplitGate`."""

    gate_id: _Id
    crossed: bool
    sim_time_s: _NonNegative | None = None
    tick: _Tick | None = None
    position: WorldPosition | None = None
    interpolated: bool = False

    @model_validator(mode="after")
    def _consistent(self) -> SplitCrossing:
        if self.crossed:
            if self.sim_time_s is None or self.tick is None or self.position is None:
                raise ValueError("crossed SplitCrossing requires sim_time_s, tick, and position")
        else:
            if self.sim_time_s is not None or self.tick is not None or self.position is not None:
                raise ValueError("uncrossed SplitCrossing must have None for sim_time_s, tick, and position")
        return self


SplitStatus = Literal["ahead", "behind", "tied", "player_only", "ghost_only", "neither"]


class SplitDelta(_Strict):
    """Player-vs-ghost split-time delta at one gate (`delta_s = player_time_s - ghost_time_s`; negative = ahead)."""

    gate_id: _Id
    player_time_s: _NonNegative | None = None
    ghost_time_s: _NonNegative | None = None
    delta_s: _Finite | None = None
    status: SplitStatus


class GhostRaceFrame(_Strict):
    """One synchronized racing frame: the player's unmodified simulator frame paired with the ghost's pose at `sim_time_s`."""

    tick: _Tick
    sim_time_s: _NonNegative
    player_frame: Frame
    ghost_state: InterpolatedGhostState
    body_distances_m: dict[str, _NonNegative]
    splits_so_far: tuple[SplitDelta, ...]


class GhostRaceSummary(_Strict):
    """End-of-race summary comparing the player's isolated run against a server-verified ghost replay."""

    challenge_id: _Id
    ghost_id: _NonEmpty
    ghost_submission_id: _NonEmpty
    ghost_submitter: _NonEmpty
    ghost_sample_index: Annotated[int, Field(strict=True, ge=0)]
    ghost_trajectory: TrajectoryEvidence
    player_run_id: _NonEmpty
    player_definition_hash: _Hash
    player_seed: _Seed
    player_end_reason: Literal["completed", "stopped", "failed"]
    player_last_tick: _Tick
    player_trajectory: TrajectoryEvidence | None
    player_outcome: SampleOutcome
    splits: tuple[SplitDelta, ...]
    finish_delta_s: _Finite | None
    physics_isolated: Literal[True] = True
    labels: tuple[Annotated[str, Field(min_length=1)], ...] = (
        GHOST_NON_INTERFERENCE_LABEL,
        GHOST_TRAJECTORY_INTEGRITY_LABEL,
    )


# --- Ghost extraction from server-verified leaderboard runs ----------------------------------------------------


def select_ghost_sample_index(verdict: ServerVerdict, *, allow_non_met: bool = False) -> int:
    """Pick the canonical representative sample index from `verdict`.

    Prefers the first `SampleOutcome.MET` sample that ended with trajectory evidence (`completed` or `stopped`).
    If no sample met the goal, raises `GhostError` unless `allow_non_met=True`, in which case the first non-failed
    sample with trajectory evidence is selected.
    """
    for rec in verdict.sample_trajectories:
        if rec.status is SampleOutcome.MET and rec.trajectory is not None:
            return rec.sample_index
    if allow_non_met:
        for rec in verdict.sample_trajectories:
            if rec.trajectory is not None:
                return rec.sample_index
        raise GhostError("server verdict contains no sample with trajectory evidence")
    raise GhostError(
        "server verdict has no MET sample to extract a ghost from (pass allow_non_met=True to extract a non-met sample)"
    )


def extract_ghost_replay(
    challenge: ChallengeSpec,
    entry: LeaderboardEntry,
    submission: Submission,
    *,
    reference_platform: ReferencePlatformSpec,
    sample_index: int | None = None,
    allow_non_met: bool = False,
    frame_every_ticks: int = 1,
    cache: PartCache | None = None,
    ghost_id: str | None = None,
) -> GhostReplay:
    """Extract a V4-verified `GhostReplay` from a persisted `LeaderboardEntry` and its `Submission`.

    Replays the selected sample deterministically on the H3 reference platform (`PreviewRun`,
    `RunKind.VERDICT_SAMPLE`, `frame_every_ticks=1`) and verifies that the resulting trajectory hash matches
    `entry.verdict.sample_trajectories[sample_index].trajectory` via `compare_trajectories(...) is MATCH`.
    """
    if frame_every_ticks < 1:
        raise GhostError(f"frame_every_ticks must be >= 1, got {frame_every_ticks}")
    if entry.challenge_id != challenge.challenge_id:
        raise GhostError(
            f"entry challenge_id {entry.challenge_id!r} does not match challenge {challenge.challenge_id!r}"
        )
    if submission.challenge_id != challenge.challenge_id:
        raise GhostError(
            f"submission challenge_id {submission.challenge_id!r} does not match challenge {challenge.challenge_id!r}"
        )

    verdict = entry.verdict
    if verdict.planet != challenge.planet or submission.project.world.planet != challenge.planet:
        raise GhostError(
            f"planet mismatch: challenge={challenge.planet!r}, verdict={verdict.planet!r}, "
            f"submission={submission.project.world.planet!r}"
        )
    if verdict.goal_hash != challenge.goal_hash:
        raise GhostError("entry verdict goal_hash does not match challenge goal_hash")
    if verdict.definition_hash != submission.definition_hash:
        raise GhostError("submission project definition_hash does not match server verdict")
    if verdict.seed != submission.seed:
        raise GhostError(f"submission seed {submission.seed} does not match server verdict seed {verdict.seed}")
    if verdict.controls_hash != controls_hash(submission.controls):
        raise GhostError("submission controls do not match server verdict controls_hash")

    idx = select_ghost_sample_index(verdict, allow_non_met=allow_non_met) if sample_index is None else sample_index
    if not 0 <= idx < verdict.n_samples:
        raise GhostError(f"sample_index {idx} out of range [0, {verdict.n_samples})")

    expected_rec = verdict.sample_trajectories[idx]
    if expected_rec.trajectory is None:
        raise GhostError(f"sample {idx} ended with {expected_rec.end_reason!r} and has no trajectory evidence")
    if not allow_non_met and sample_index is None and expected_rec.status is not SampleOutcome.MET:
        raise GhostError(f"sample {idx} has outcome {expected_rec.status.value!r}, not MET")

    project = submission.project
    table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)
    values = _sample_assumptions(table.rows, verdict.n_samples, submission.seed)
    sample_vals = {k: v[idx] for k, v in values.items()}

    run = PreviewRun(
        project,
        run_id=f"ghost-{entry.submission_id}-s{idx}",
        project_id=challenge.challenge_id,
        revision=0,
        duration_s=verdict.duration_s,
        seed=submission.seed,
        kind=RunKind.VERDICT_SAMPLE,
        frame_every_ticks=1,
        cache=cache,
        ground_friction=sample_vals["ground_friction"],
        assumption_values=sample_vals,
        timestep_s=verdict.timestep_s,
        controls=submission.controls,
    )
    started = run.started
    reference_platform.require_match(started.platform)

    stream = list(run)
    frames = stream[:-1]
    ended = stream[-1]
    assert isinstance(ended, RunEnded)

    expected_end = end_tick(verdict.duration_s, started.timestep_s)
    if ended.last_tick != expected_rec.last_tick or ended.end.reason != expected_rec.end_reason:
        raise GhostError(
            f"replayed sample {idx} ended at tick {ended.last_tick} ({ended.end.reason}), "
            f"expected tick {expected_rec.last_tick} ({expected_rec.end_reason})"
        )
    if ended.last_tick > expected_end or (ended.last_tick < expected_end and ended.end.reason != "failed"):
        raise GhostError(f"replayed sample {idx} ran to tick {ended.last_tick}, expected {expected_end}")

    if not isinstance(ended.end, (RunCompleted, RunStopped)):
        raise GhostError(f"replayed sample {idx} failed with no trajectory evidence")

    cmp = compare_trajectories(ended.end.trajectory, expected_rec.trajectory)
    if cmp is not TrajectoryComparison.MATCH:
        raise GhostError(
            f"V4 trajectory integrity check failed for submission {entry.submission_id!r} sample {idx}: "
            f"compare_trajectories returned {cmp.value!r}"
        )

    body_order = tuple(b.id for b in started.bodies)
    selected_keyframes: list[GhostKeyframe] = []
    last_frame_idx = len(frames) - 1
    for i, frame in enumerate(frames):
        assert isinstance(frame, Frame)
        if i == 0 or i == last_frame_idx or frame.tick % frame_every_ticks == 0:
            by_id = {p.body: p for p in frame.poses}
            ordered_poses = tuple(by_id[bid] for bid in body_order)
            selected_keyframes.append(GhostKeyframe(tick=frame.tick, sim_time_s=frame.sim_time_s, poses=ordered_poses))

    return GhostReplay(
        ghost_id=ghost_id or f"ghost-{entry.submission_id}-s{idx}",
        submission_id=entry.submission_id,
        challenge_id=challenge.challenge_id,
        submitter=entry.submitter,
        planet=verdict.planet,
        definition_hash=verdict.definition_hash,
        goal_hash=verdict.goal_hash,
        controls_hash=verdict.controls_hash,
        seed=verdict.seed,
        sample_index=idx,
        sample_outcome=expected_rec.status,
        timestep_s=started.timestep_s,
        frame_every_ticks=frame_every_ticks,
        duration_s=verdict.duration_s,
        last_tick=ended.last_tick,
        bodies=started.bodies,
        trajectory=ended.end.trajectory,
        keyframes=tuple(selected_keyframes),
    )


# --- Time-synchronized ghost pose interpolation ----------------------------------------------------------------


def interpolate_ghost_at(
    ghost: GhostReplay,
    sim_time_s: float,
    *,
    _times: Sequence[float] | None = None,
) -> InterpolatedGhostState:
    """Evaluate `ghost` poses at arbitrary `sim_time_s >= 0` with exact keyframe hits and LERP+SLERP between frames.

    If `sim_time_s` exceeds the ghost's final timestamp, the final keyframe pose is held (`clamped=True`).
    """
    if not math.isfinite(sim_time_s) or sim_time_s < 0.0:
        raise ValueError(f"sim_time_s must be finite and >= 0, got {sim_time_s}")

    kfs = ghost.keyframes
    times = _times if _times is not None else tuple(kf.sim_time_s for kf in kfs)

    if sim_time_s == 0.0 or len(kfs) == 1:
        kf0 = kfs[0]
        return InterpolatedGhostState(
            sim_time_s=sim_time_s,
            clamped=sim_time_s > kf0.sim_time_s,
            bracket_ticks=(kf0.tick, kf0.tick),
            alpha=1.0 if sim_time_s > kf0.sim_time_s else 0.0,
            poses=kf0.poses,
        )

    end_t = times[-1]
    if sim_time_s >= end_t:
        last = kfs[-1]
        return InterpolatedGhostState(
            sim_time_s=sim_time_s,
            clamped=sim_time_s > end_t,
            bracket_ticks=(last.tick, last.tick),
            alpha=1.0,
            poses=last.poses,
        )

    idx = bisect.bisect_right(times, sim_time_s)
    i0 = idx - 1
    i1 = idx
    k0 = kfs[i0]
    k1 = kfs[i1]

    if math.isclose(sim_time_s, k0.sim_time_s, rel_tol=0.0, abs_tol=1e-12):
        return InterpolatedGhostState(
            sim_time_s=sim_time_s,
            clamped=False,
            bracket_ticks=(k0.tick, k0.tick),
            alpha=0.0,
            poses=k0.poses,
        )
    if math.isclose(sim_time_s, k1.sim_time_s, rel_tol=0.0, abs_tol=1e-12):
        return InterpolatedGhostState(
            sim_time_s=sim_time_s,
            clamped=False,
            bracket_ticks=(k1.tick, k1.tick),
            alpha=1.0,
            poses=k1.poses,
        )

    span = k1.sim_time_s - k0.sim_time_s
    alpha = (sim_time_s - k0.sim_time_s) / span
    alpha = max(0.0, min(1.0, alpha))

    k1_by_body = {p.body: p for p in k1.poses}
    poses = tuple(interpolate_pose(p0, k1_by_body[p0.body], alpha) for p0 in k0.poses)
    return InterpolatedGhostState(
        sim_time_s=sim_time_s,
        clamped=False,
        bracket_ticks=(k0.tick, k1.tick),
        alpha=alpha,
        poses=poses,
    )


# --- Split gate detection & split-time delta comparison --------------------------------------------------------


def extract_split_gates_from_goal(goal_spec: dict[str, Any]) -> tuple[SplitGate, ...]:
    """Derive ordered `SplitGate`s from all `reach` conditions in a `ChallengeSpec.goal_spec`."""
    gates: list[SplitGate] = []
    for cond in goal_spec.get("conditions", ()):
        if isinstance(cond, dict) and cond.get("kind") == "reach":
            region = cond["region"]
            gates.append(
                SplitGate(
                    gate_id=cond["id"],
                    instance=cond["instance"],
                    region=SplitBox(
                        min=SplitPoint(**region["min"]),
                        max=SplitPoint(**region["max"]),
                    ),
                )
            )
    return tuple(gates)


def _body_id_for_instance(bodies: Sequence[BodyRef], instance_or_body: str) -> str:
    for b in bodies:
        if instance_or_body in b.instances or b.id == instance_or_body:
            return b.id
    raise GhostError(f"split gate instance {instance_or_body!r} does not belong to any body in the run")


def _segment_box_entry_fraction(p0: WorldPosition, p1: WorldPosition, box: SplitBox) -> float | None:
    """Return earliest `t in [0, 1]` where linear segment `p0 -> p1` intersects `box`, or `None` if disjoint."""
    if box.contains(p0.x, p0.y, p0.z):
        return 0.0

    t_min = 0.0
    t_max = 1.0
    for c0, c1, bmin, bmax in (
        (p0.x, p1.x, box.min.x, box.max.x),
        (p0.y, p1.y, box.min.y, box.max.y),
        (p0.z, p1.z, box.min.z, box.max.z),
    ):
        d = c1 - c0
        if d == 0.0:
            if c0 < bmin or c0 > bmax:
                return None
        else:
            inv_d = 1.0 / d
            t1 = (bmin - c0) * inv_d
            t2 = (bmax - c0) * inv_d
            if t1 > t2:
                t1, t2 = t2, t1
            t_min = max(t_min, t1)
            t_max = min(t_max, t2)
            if t_min > t_max:
                return None

    return max(0.0, min(1.0, t_min))


def _lerp_position(p0: WorldPosition, p1: WorldPosition, t: float) -> WorldPosition:
    return WorldPosition(
        x=p0.x + t * (p1.x - p0.x),
        y=p0.y + t * (p1.y - p0.y),
        z=p0.z + t * (p1.z - p0.z),
    )


def measure_split_crossings(
    bodies: Sequence[BodyRef],
    frames: Sequence[Frame | GhostKeyframe],
    gates: Sequence[SplitGate],
) -> tuple[SplitCrossing, ...]:
    """Measure the earliest entry time into each `SplitGate` along `frames` (with sub-frame linear entry interpolation)."""
    if not gates:
        return ()

    seen_ids: set[str] = set()
    gate_body: dict[str, str] = {}
    for g in gates:
        if g.gate_id in seen_ids:
            raise GhostError(f"duplicate split gate_id {g.gate_id!r}")
        seen_ids.add(g.gate_id)
        gate_body[g.gate_id] = _body_id_for_instance(bodies, g.instance)

    found: dict[str, SplitCrossing] = {}
    prev_positions: dict[str, WorldPosition] = {}
    prev_time: float | None = None

    for frame in frames:
        pose_by_body = {p.body: p.position for p in frame.poses}
        for gate in gates:
            if gate.gate_id in found:
                continue
            bid = gate_body[gate.gate_id]
            cur_pos = pose_by_body[bid]
            if prev_time is None:
                if gate.region.contains(cur_pos.x, cur_pos.y, cur_pos.z):
                    found[gate.gate_id] = SplitCrossing(
                        gate_id=gate.gate_id,
                        crossed=True,
                        sim_time_s=frame.sim_time_s,
                        tick=frame.tick,
                        position=cur_pos,
                        interpolated=False,
                    )
            else:
                prev_pos = prev_positions[bid]
                t_hit = _segment_box_entry_fraction(prev_pos, cur_pos, gate.region)
                if t_hit is not None:
                    cross_t = prev_time + t_hit * (frame.sim_time_s - prev_time)
                    cross_pos = _lerp_position(prev_pos, cur_pos, t_hit)
                    found[gate.gate_id] = SplitCrossing(
                        gate_id=gate.gate_id,
                        crossed=True,
                        sim_time_s=cross_t,
                        tick=frame.tick,
                        position=cross_pos,
                        interpolated=0.0 < t_hit < 1.0,
                    )
        prev_positions = pose_by_body
        prev_time = frame.sim_time_s
        if len(found) == len(gates):
            break

    return tuple(found.get(g.gate_id, SplitCrossing(gate_id=g.gate_id, crossed=False)) for g in gates)


def compare_splits(
    player_crossings: Sequence[SplitCrossing],
    ghost_crossings: Sequence[SplitCrossing],
    *,
    tie_tolerance_s: float = 1e-9,
) -> tuple[SplitDelta, ...]:
    """Compare player vs. ghost split crossings in gate order (`delta_s = player_time_s - ghost_time_s`)."""
    ghost_by_id = {c.gate_id: c for c in ghost_crossings}
    if len(player_crossings) != len(ghost_crossings) or {c.gate_id for c in player_crossings} != set(ghost_by_id):
        raise GhostError("player and ghost split crossings must cover the exact same gate_ids")

    deltas: list[SplitDelta] = []
    for pc in player_crossings:
        gc = ghost_by_id[pc.gate_id]
        if pc.crossed and gc.crossed:
            assert pc.sim_time_s is not None and gc.sim_time_s is not None
            delta = pc.sim_time_s - gc.sim_time_s
            if abs(delta) <= tie_tolerance_s:
                status: SplitStatus = "tied"
                delta = 0.0
            elif delta < 0.0:
                status = "ahead"
            else:
                status = "behind"
            deltas.append(
                SplitDelta(
                    gate_id=pc.gate_id,
                    player_time_s=pc.sim_time_s,
                    ghost_time_s=gc.sim_time_s,
                    delta_s=delta,
                    status=status,
                )
            )
        elif pc.crossed:
            deltas.append(
                SplitDelta(
                    gate_id=pc.gate_id,
                    player_time_s=pc.sim_time_s,
                    ghost_time_s=None,
                    delta_s=None,
                    status="player_only",
                )
            )
        elif gc.crossed:
            deltas.append(
                SplitDelta(
                    gate_id=pc.gate_id,
                    player_time_s=None,
                    ghost_time_s=gc.sim_time_s,
                    delta_s=None,
                    status="ghost_only",
                )
            )
        else:
            deltas.append(
                SplitDelta(
                    gate_id=pc.gate_id,
                    player_time_s=None,
                    ghost_time_s=None,
                    delta_s=None,
                    status="neither",
                )
            )
    return tuple(deltas)


def _body_distances(player_frame: Frame, ghost_state: InterpolatedGhostState) -> dict[str, float]:
    ghost_by_body = {p.body: p.position for p in ghost_state.poses}
    distances: dict[str, float] = {}
    for p in player_frame.poses:
        gp = ghost_by_body.get(p.body)
        if gp is not None:
            distances[p.body] = math.dist((p.position.x, p.position.y, p.position.z), (gp.x, gp.y, gp.z))
    return distances


# --- Isolated ghost racing session -----------------------------------------------------------------------------


class GhostRaceSession:
    """Race a player's live `PreviewRun` against a server-verified `GhostReplay` with zero physics interference.

    The player's `PreviewRun` is compiled and stepped completely independently; the ghost is never inserted into
    the MuJoCo scene, cannot exert contact or constraint forces, and only produces read-only time-synchronized
    `InterpolatedGhostState` poses and split-time deltas alongside each emitted player `Frame`.
    """

    def __init__(
        self,
        challenge: ChallengeSpec,
        ghost: GhostReplay,
        player_project: Project,
        *,
        player_seed: int = 0,
        player_controls: Sequence[RecordedControl] = (),
        splits: Sequence[SplitGate] | None = None,
        run_id: str | None = None,
        frame_every_ticks: int | None = None,
        timestep_s: float | None = None,
        ground_friction: float | None = None,
        assumption_values: dict[str, float] | None = None,
        evaluator: GoalEvaluator = default_goal_evaluator,
        cache: PartCache | None = None,
    ) -> None:
        if ghost.challenge_id != challenge.challenge_id:
            raise GhostError(
                f"ghost challenge_id {ghost.challenge_id!r} does not match challenge {challenge.challenge_id!r}"
            )
        if ghost.goal_hash != challenge.goal_hash:
            raise GhostError("ghost goal_hash does not match challenge goal_hash")
        if ghost.planet != challenge.planet or player_project.world.planet != challenge.planet:
            raise GhostError(
                f"planet mismatch: challenge={challenge.planet!r}, ghost={ghost.planet!r}, "
                f"player={player_project.world.planet!r}"
            )

        self._challenge = challenge
        self._ghost = ghost
        self._player_project = player_project
        self._player_seed = player_seed
        self._evaluator = evaluator
        self._ghost_times = tuple(kf.sim_time_s for kf in ghost.keyframes)

        effective_timestep = challenge.timestep_s if timestep_s is None else timestep_s
        self._run = PreviewRun(
            player_project,
            run_id=run_id or f"race-{challenge.challenge_id}-{player_seed}",
            project_id=challenge.challenge_id,
            revision=0,
            duration_s=challenge.duration_s,
            seed=player_seed,
            kind=RunKind.PREVIEW,
            frame_every_ticks=frame_every_ticks,
            cache=cache,
            ground_friction=ground_friction,
            assumption_values=assumption_values,
            timestep_s=effective_timestep,
            controls=tuple(player_controls),
        )

        self._gates: tuple[SplitGate, ...] = (
            extract_split_gates_from_goal(challenge.goal_spec) if splits is None else tuple(splits)
        )
        self._ghost_crossings: tuple[SplitCrossing, ...] = measure_split_crossings(
            ghost.bodies, ghost.keyframes, self._gates
        )
        # Validate player split gate body bindings up front before stepping.
        self._player_gate_bodies: dict[str, str] = {}
        seen_gate_ids: set[str] = set()
        for g in self._gates:
            if g.gate_id in seen_gate_ids:
                raise GhostError(f"duplicate split gate_id {g.gate_id!r}")
            seen_gate_ids.add(g.gate_id)
            self._player_gate_bodies[g.gate_id] = _body_id_for_instance(self._run.started.bodies, g.instance)

        self._summary: GhostRaceSummary | None = None
        self._consumed = False

    @property
    def challenge(self) -> ChallengeSpec:
        return self._challenge

    @property
    def ghost(self) -> GhostReplay:
        return self._ghost

    @property
    def player_started(self) -> RunStarted:
        return self._run.started

    @property
    def gates(self) -> tuple[SplitGate, ...]:
        return self._gates

    @property
    def ghost_crossings(self) -> tuple[SplitCrossing, ...]:
        return self._ghost_crossings

    @property
    def summary(self) -> GhostRaceSummary | None:
        return self._summary

    def iter_frames(self) -> Iterator[GhostRaceFrame]:
        """Step the isolated player `PreviewRun` and yield time-synchronized `GhostRaceFrame`s."""
        if self._consumed:
            raise GhostError("GhostRaceSession has already been run")
        self._consumed = True

        player_frames: list[Frame] = []
        player_found: dict[str, SplitCrossing] = {}
        prev_positions: dict[str, WorldPosition] = {}
        prev_time: float | None = None
        ended: RunEnded | None = None

        for msg in self._run:
            if isinstance(msg, RunEnded):
                ended = msg
                break
            assert isinstance(msg, Frame)
            player_frames.append(msg)

            pose_by_body = {p.body: p.position for p in msg.poses}
            for gate in self._gates:
                if gate.gate_id in player_found:
                    continue
                bid = self._player_gate_bodies[gate.gate_id]
                cur_pos = pose_by_body[bid]
                if prev_time is None:
                    if gate.region.contains(cur_pos.x, cur_pos.y, cur_pos.z):
                        player_found[gate.gate_id] = SplitCrossing(
                            gate_id=gate.gate_id,
                            crossed=True,
                            sim_time_s=msg.sim_time_s,
                            tick=msg.tick,
                            position=cur_pos,
                            interpolated=False,
                        )
                else:
                    prev_pos = prev_positions[bid]
                    t_hit = _segment_box_entry_fraction(prev_pos, cur_pos, gate.region)
                    if t_hit is not None:
                        cross_t = prev_time + t_hit * (msg.sim_time_s - prev_time)
                        cross_pos = _lerp_position(prev_pos, cur_pos, t_hit)
                        player_found[gate.gate_id] = SplitCrossing(
                            gate_id=gate.gate_id,
                            crossed=True,
                            sim_time_s=cross_t,
                            tick=msg.tick,
                            position=cross_pos,
                            interpolated=0.0 < t_hit < 1.0,
                        )
            prev_positions = pose_by_body
            prev_time = msg.sim_time_s

            ghost_state = interpolate_ghost_at(self._ghost, msg.sim_time_s, _times=self._ghost_times)
            # Only reveal ghost crossings up to current `msg.sim_time_s` for live split telemetry.
            live_player_crossings = tuple(
                player_found.get(g.gate_id, SplitCrossing(gate_id=g.gate_id, crossed=False)) for g in self._gates
            )
            live_ghost_crossings = tuple(
                gc
                if (gc.crossed and gc.sim_time_s is not None and gc.sim_time_s <= msg.sim_time_s + 1e-12)
                else SplitCrossing(gate_id=gc.gate_id, crossed=False)
                for gc in self._ghost_crossings
            )
            live_splits = compare_splits(live_player_crossings, live_ghost_crossings)
            yield GhostRaceFrame(
                tick=msg.tick,
                sim_time_s=msg.sim_time_s,
                player_frame=msg,
                ghost_state=ghost_state,
                body_distances_m=_body_distances(msg, ghost_state),
                splits_so_far=live_splits,
            )

        assert ended is not None
        final_player_crossings = tuple(
            player_found.get(g.gate_id, SplitCrossing(gate_id=g.gate_id, crossed=False)) for g in self._gates
        )
        final_splits = compare_splits(final_player_crossings, self._ghost_crossings)
        finish_delta = final_splits[-1].delta_s if final_splits else None
        outcome = self._evaluator(self._challenge.goal_spec, self._run.started, player_frames, ended)
        player_traj = ended.end.trajectory if isinstance(ended.end, (RunCompleted, RunStopped)) else None

        self._summary = GhostRaceSummary(
            challenge_id=self._challenge.challenge_id,
            ghost_id=self._ghost.ghost_id,
            ghost_submission_id=self._ghost.submission_id,
            ghost_submitter=self._ghost.submitter,
            ghost_sample_index=self._ghost.sample_index,
            ghost_trajectory=self._ghost.trajectory,
            player_run_id=self._run.started.run_id,
            player_definition_hash=self._run.started.definition_hash,
            player_seed=self._player_seed,
            player_end_reason=ended.end.reason,
            player_last_tick=ended.last_tick,
            player_trajectory=player_traj,
            player_outcome=outcome,
            splits=final_splits,
            finish_delta_s=finish_delta,
        )

    def run(self) -> tuple[tuple[GhostRaceFrame, ...], GhostRaceSummary]:
        """Run the full ghost race session and return `(race_frames, summary)`."""
        frames = tuple(self.iter_frames())
        assert self._summary is not None
        return frames, self._summary


def race_against_ghost(
    challenge: ChallengeSpec,
    ghost: GhostReplay,
    player_project: Project,
    *,
    player_seed: int = 0,
    player_controls: Sequence[RecordedControl] = (),
    splits: Sequence[SplitGate] | None = None,
    run_id: str | None = None,
    frame_every_ticks: int | None = None,
    timestep_s: float | None = None,
    ground_friction: float | None = None,
    assumption_values: dict[str, float] | None = None,
    evaluator: GoalEvaluator = default_goal_evaluator,
    cache: PartCache | None = None,
) -> tuple[tuple[GhostRaceFrame, ...], GhostRaceSummary]:
    """Convenience wrapper: run a complete isolated `GhostRaceSession` and return `(race_frames, summary)`."""
    session = GhostRaceSession(
        challenge,
        ghost,
        player_project,
        player_seed=player_seed,
        player_controls=player_controls,
        splits=splits,
        run_id=run_id,
        frame_every_ticks=frame_every_ticks,
        timestep_s=timestep_s,
        ground_friction=ground_friction,
        assumption_values=assumption_values,
        evaluator=evaluator,
        cache=cache,
    )
    return session.run()
