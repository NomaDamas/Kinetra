"""Server-side deterministic re-simulation, verification, and async submission service (N-01, #262).

Core guarantees:
- **Never trusts client scores**: Official scores (`ServerVerdict`) come exclusively from running `PreviewRun`
  (`RunKind.VERDICT_SAMPLE`, `frame_every_ticks=1`) across all Monte Carlo samples on the server.
- **Exact assumption-sampling parity with `kinetra_judge.mc`**: Uses the identical `derive_seed` and per-row
  NumPy `default_rng` streams plus identical `_consumed_bindings` logic so a server verdict matches
  `kinetra_judge.mc.run_verdict` sample-for-sample without introducing a circular package dependency.
- **H3 reference platform enforcement**: Every run checks `ReferencePlatformSpec.require_match(started.platform)`
  before proceeding; non-reference hosts raise `ReferencePlatformError` and never produce official entries.
- **H1/H2/H4/H5 local claim verification**:
  - Different platform tag -> `VerificationStatus.CROSS_PLATFORM_COMPARISON` (`"비교"`), `NOT_COMPARABLE` (hashes
    never compared), numeric difference recorded as comparison metadata only.
  - Same platform tag -> compares trajectory evidence via `compare_trajectories` and verdict numbers; reports
    `VERIFIED_MATCH` (`"일치"`) only when tag, trajectory hash(es), and numbers match; otherwise `MISMATCH` (`"불일치"`),
    always discarding client numbers in favor of server re-simulation.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import threading
import uuid
from collections.abc import Callable, Mapping, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

import numpy as np

from kinetra_core import (
    Assumption,
    FixedDistribution,
    Frame,
    InstanceParameterBinding,
    MaterialPropertyBinding,
    NormalDistribution,
    PlatformTag,
    Project,
    RunCompleted,
    RunEnded,
    RunKind,
    RunStarted,
    RunStopped,
    TrajectoryComparison,
    UniformDistribution,
    compare_trajectories,
    load_body,
    verdict_assumption_table,
)
from kinetra_engine.compiler import contact_friction
from kinetra_engine.parts import PartCache
from kinetra_engine.run import CompiledModel, PreviewRun, end_tick

from .models import (
    CI_LABEL,
    CROSS_PLATFORM_COMPARISON_LABEL,
    PLATFORM_TAG_LABEL,
    SAME_PLATFORM_MATCH_LABEL,
    SAME_PLATFORM_MISMATCH_LABEL,
    SERVER_ONLY_LABEL,
    SERVER_VERDICT_LABEL,
    ChallengeSpec,
    ClientClaim,
    LeaderboardEntry,
    LocalVerification,
    RankedEntry,
    RankingMode,
    ReferencePlatformSpec,
    SampleOutcome,
    SampleTrajectoryRecord,
    ServerVerdict,
    Submission,
    SubmissionError,
    SubmissionJob,
    SubmissionJobStatus,
    VerificationStatus,
    assumptions_table_hash,
    bundle_trajectory_hash,
    controls_hash,
    platform_tag_diff,
    utc_now,
    wilson_ci,
)
from .store import JsonLeaderboardStore

ENGINE_APPLIED = frozenset({"ground_friction"})
"""Matches `kinetra_judge.mc.ENGINE_APPLIED`."""

GoalEvaluator = Callable[[dict[str, Any], RunStarted, Sequence[Frame], RunEnded], SampleOutcome]
"""Evaluates one run stream against `challenge.goal_spec` and returns `SampleOutcome`."""


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), default=str)


def derive_seed(seed: int, *tags: Any) -> int:
    """Matches `kinetra_judge.mc.derive_seed` so Monte Carlo streams stay identical without a circular dependency."""
    h = hashlib.sha256(f"{int(seed)}|".encode("utf-8") + _canonical_json(list(tags)).encode("utf-8")).hexdigest()
    return int(h[:8], 16)


def _sample_assumption(a: Assumption, n: int, seed: int) -> tuple[float, ...]:
    d = a.distribution
    if isinstance(d, FixedDistribution):
        return (float(a.value.value),) * n
    rng = np.random.default_rng(derive_seed(seed, "assumption", a.key))
    if isinstance(d, UniformDistribution):
        x = rng.uniform(d.low, d.high, n)
    elif isinstance(d, NormalDistribution):
        x = rng.normal(d.mean, d.std, n)
        x = np.clip(x, -np.inf if d.clip_low is None else d.clip_low, np.inf if d.clip_high is None else d.clip_high)
    else:
        raise TypeError(f"unsupported distribution {d!r}")
    return tuple(float(v) for v in x)


def _sample_assumptions(rows: Sequence[Assumption], n: int, seed: int) -> dict[str, tuple[float, ...]]:
    return {a.key: _sample_assumption(a, n, seed) for a in rows}


def _is_random(a: Assumption) -> bool:
    d = a.distribution
    if isinstance(d, UniformDistribution):
        return d.low != d.high
    if isinstance(d, NormalDistribution):
        return d.std != 0
    return False


def _consumed_bindings(project: Project, compiled: CompiledModel, duration_s: float) -> frozenset[str]:
    """Matches `kinetra_judge.mc._consumed_bindings` to report applied vs not_applied assumptions identically."""
    tree = compiled.tree
    parts = {p.id: p for p in tree.design.parts}
    instances = {i.id: i for i in tree.design.instances}
    parameters: set[tuple[str, str]] = set()
    materials: set[tuple[str, str]] = set()
    specs: set[tuple[str, str]] = set()
    for ci in tree.instances:
        parameters.update((ci.instance, p.name) for p in ci.properties.derivation.parameters)
        parameters.update((ci.instance, p.name) for p in ci.proxy.derivation.parameters)
        if ci.properties.derivation.material_id is not None:
            materials.add((ci.properties.derivation.material_id, "density"))
    for geom in contact_friction(tree).geoms:
        if geom.origin == "material":
            materials.add((instances[geom.instance].material, "friction"))
        elif geom.origin == "tread":
            specs.add((geom.part, "tread_friction_kinetic"))
    for prop in tree.terrain:
        if prop.material is not None:
            materials.add((prop.material, "friction"))
    for joint in tree.joints:
        for ref in (joint.a, joint.b):
            inst = instances[ref.instance]
            snap = next(s for s in parts[inst.part].snap_points if s.id == ref.snap_point)
            for axis in (snap.position.x, snap.position.y, snap.position.z):
                parameters.update((inst.id, term.param) for term in axis.terms)
    for spring in compiled.drives.springs:
        parameters.update((spring.instance, name) for name in ("stiffness", "damping"))
    active = {e.actuator for e in tree.design.schedule.actuations if e.command != 0 and e.start < duration_s}
    for motor in compiled.drives.motors:
        if motor.actuator in active and motor.supply is not None:
            specs.update((motor.part.id, name) for name in ("rated_voltage", "no_load_current", "stall_current"))
            source = instances[motor.supply]
            specs.add((source.part, "energy_capacity"))
            parameters.add((source.id, "initial_charge"))
    for thruster in compiled.thrust.thrusters:
        if thruster.actuator in active:
            part = instances[thruster.instance].part
            specs.add((part, "rated_thrust"))
            if thruster.supply is not None:
                specs.add((part, "propellant_flow"))
            nozzle = next(s for s in parts[part].snap_points if s.id == "nozzle")
            for axis in (nozzle.position.x, nozzle.position.y, nozzle.position.z):
                parameters.update((thruster.instance, term.param) for term in axis.terms)
    for store in compiled.thrust.stores:
        parameters.update((store.instance, name) for name in ("propellant_density", "initial_fill"))
    for entry in tree.design.schedule.entries:
        if entry.type == "separate" and entry.at < duration_s:
            parameters.add((entry.separator, "separation_impulse"))
    consumed = set()
    for row in project.assumptions.assumptions:
        binding = row.binding
        if isinstance(binding, InstanceParameterBinding):
            used = (binding.instance, binding.parameter) in parameters
        elif isinstance(binding, MaterialPropertyBinding):
            used = (binding.material, binding.property) in materials
        else:
            used = binding is not None and (binding.part, binding.spec) in specs
        if used:
            consumed.add(row.key)
    return frozenset(consumed)


def default_goal_evaluator(
    goal_spec: dict[str, Any],
    started: RunStarted,
    frames: Sequence[Frame],
    ended: RunEnded,
) -> SampleOutcome:
    """Evaluate `goal_spec` on a run stream using `kinetra_judge.goal.evaluate_goal`."""
    from kinetra_judge.goal import Goal, evaluate_goal

    goal = Goal.model_validate(goal_spec)
    result = evaluate_goal(goal, started, frames, ended)
    return SampleOutcome(result.status.value)


def _undetermined_label(k: int) -> str:
    return f"판단 불가 {k}개 표본은 p_success와 신뢰구간의 분모에서 뺐다"


def _not_applied_label(key: str) -> str:
    return f"미적용: 가정 '{key}'의 분포는 모델이 읽지 않아 흔들지 않았다"


def current_server_platform(project: Project, *, cache: PartCache | None = None, timestep_s: float | None = None) -> PlatformTag:
    """Compile `project` on this host and return its actual 8-component `PlatformTag` (never fabricated)."""
    run = PreviewRun(
        project,
        run_id="platform-probe",
        project_id="probe",
        revision=0,
        duration_s=0.002,
        seed=0,
        kind=RunKind.VERDICT_SAMPLE,
        frame_every_ticks=1,
        cache=cache,
        timestep_s=timestep_s,
    )
    return run.started.platform


def resimulate_submission(
    challenge: ChallengeSpec,
    submission: Submission,
    *,
    reference_platform: ReferencePlatformSpec,
    evaluator: GoalEvaluator = default_goal_evaluator,
    cache: PartCache | None = None,
) -> ServerVerdict:
    """Deterministically re-simulate `submission` on the H3 reference platform and return the authoritative `ServerVerdict`.

    Client-reported values in `submission.local_claim` are never read here; every sample is executed from scratch on
    the server via `PreviewRun(kind=RunKind.VERDICT_SAMPLE, frame_every_ticks=1)`.
    """
    if submission.challenge_id != challenge.challenge_id:
        raise SubmissionError(
            f"submission challenge_id {submission.challenge_id!r} does not match challenge {challenge.challenge_id!r}"
        )
    project = submission.project
    if project.world.planet != challenge.planet:
        raise SubmissionError(
            f"submission project planet {project.world.planet!r} does not match challenge planet {challenge.planet!r}"
        )

    table = verdict_assumption_table(project.assumptions, load_body(project.world.planet), project.design)
    rows = table.rows
    values = _sample_assumptions(rows, challenge.n_samples, submission.seed)
    applied = set(ENGINE_APPLIED) | {a.key for a in project.assumptions.assumptions if a.binding is not None}

    counts = {SampleOutcome.MET: 0, SampleOutcome.FAILED: 0, SampleOutcome.UNDETERMINED: 0}
    sample_records: list[SampleTrajectoryRecord] = []
    model_labels: dict[str, None] = {}
    first: RunStarted | None = None

    for i in range(challenge.n_samples):
        sample_vals = {k: v[i] for k, v in values.items()}
        run = PreviewRun(
            project,
            run_id=f"lb-{challenge.challenge_id}-{submission.seed}-{i}",
            project_id=challenge.challenge_id,
            revision=0,
            duration_s=challenge.duration_s,
            seed=submission.seed,
            kind=RunKind.VERDICT_SAMPLE,
            frame_every_ticks=1,
            cache=cache,
            ground_friction=sample_vals["ground_friction"],
            assumption_values=sample_vals,
            timestep_s=challenge.timestep_s,
            controls=submission.controls,
        )
        started = run.started
        # H3 gate: refuse non-reference server hosts before spending compute on stepping.
        reference_platform.require_match(started.platform)
        if first is None:
            first = started
        elif started.platform != first.platform:
            raise ValueError(
                f"sample {i}: platform tag differs from sample 0; one server verdict has one platform tag (H1)"
            )
        elif (started.definition_hash, started.planet, started.timestep_s) != (
            first.definition_hash,
            first.planet,
            first.timestep_s,
        ):
            raise ValueError(f"sample {i}: project, planet or time step differs from sample 0")

        applied.intersection_update(ENGINE_APPLIED | _consumed_bindings(project, run.compiled, challenge.duration_s))
        stream = list(run)
        frames = stream[:-1]
        ended = stream[-1]
        assert isinstance(ended, RunEnded)

        expected_end = end_tick(challenge.duration_s, started.timestep_s)
        end_reason = ended.end.reason
        if ended.last_tick > expected_end or (ended.last_tick < expected_end and end_reason != "failed"):
            raise ValueError(
                f"sample {i}: ran to tick {ended.last_tick} ({end_reason}); expected tick {expected_end}"
            )

        outcome = evaluator(challenge.goal_spec, started, frames, ended)
        counts[outcome] += 1
        model_labels.update(dict.fromkeys(started.model_labels))
        trajectory = ended.end.trajectory if isinstance(ended.end, (RunCompleted, RunStopped)) else None
        sample_records.append(
            SampleTrajectoryRecord(
                sample_index=i,
                status=outcome,
                end_reason=end_reason,
                last_tick=ended.last_tick,
                trajectory=trajectory,
            )
        )

    assert first is not None
    records_tuple = tuple(sample_records)
    bundle = bundle_trajectory_hash(records_tuple, first.platform)

    met = counts[SampleOutcome.MET]
    failed = counts[SampleOutcome.FAILED]
    undetermined = counts[SampleOutcome.UNDETERMINED]
    determined = met + failed
    p_success, (ci_low, ci_high) = (
        (met / determined, wilson_ci(met, determined)) if determined > 0 else (None, (None, None))
    )

    shaken = [a.key for a in rows if _is_random(a)]
    sampled = tuple(k for k in shaken if k in applied)
    not_applied = tuple(k for k in shaken if k not in applied)

    labels = [SERVER_VERDICT_LABEL, CI_LABEL, PLATFORM_TAG_LABEL]
    labels.extend(_not_applied_label(k) for k in not_applied)
    if undetermined:
        labels.append(_undetermined_label(undetermined))

    return ServerVerdict(
        badge="sim",
        score_source="server_resimulation",
        planet=first.planet,
        definition_hash=first.definition_hash,
        goal_hash=challenge.goal_hash,
        assumptions_hash=assumptions_table_hash(table),
        controls_hash=controls_hash(submission.controls),
        duration_s=challenge.duration_s,
        timestep_s=first.timestep_s,
        seed=submission.seed,
        n_samples=challenge.n_samples,
        n_met=met,
        n_failed=failed,
        n_undetermined=undetermined,
        p_success=p_success,
        ci_low=ci_low,
        ci_high=ci_high,
        ci_method="wilson_95",
        platform=first.platform,
        bundle_trajectory=bundle,
        sample_trajectories=records_tuple,
        sampled=sampled,
        sampled_values={k: values[k] for k in sampled},
        not_applied=not_applied,
        model_labels=tuple(model_labels),
        labels=tuple(labels),
    )


def verify_local_claim(verdict: ServerVerdict, local_claim: ClientClaim | None) -> LocalVerification:
    """Compare a submitter's optional local result against the authoritative `ServerVerdict` (H1, H2, H4, H5)."""
    if local_claim is None:
        return LocalVerification(
            status=VerificationStatus.SERVER_ONLY,
            label_ko=VerificationStatus.SERVER_ONLY.label_ko,
            trajectory_comparison=None,
            server_p_success=verdict.p_success,
            note=SERVER_ONLY_LABEL,
        )

    p_delta = (
        None
        if local_claim.p_success is None or verdict.p_success is None
        else local_claim.p_success - verdict.p_success
    )

    # H2 & H4 & H5: Different platform tags -> never compare hashes, mark strictly as "비교" with numeric delta.
    tag_diffs = platform_tag_diff(verdict.platform, local_claim.platform)
    if tag_diffs:
        return LocalVerification(
            status=VerificationStatus.CROSS_PLATFORM_COMPARISON,
            label_ko=VerificationStatus.CROSS_PLATFORM_COMPARISON.label_ko,
            trajectory_comparison=TrajectoryComparison.NOT_COMPARABLE,
            local_platform=local_claim.platform,
            local_p_success=local_claim.p_success,
            server_p_success=verdict.p_success,
            p_success_delta=p_delta,
            platform_differs=tag_diffs,
            differs=(),
            note=CROSS_PLATFORM_COMPARISON_LABEL,
        )

    # Same platform tag (H2): compare trajectory hashes and verdict counts/p_success.
    differs: list[str] = []
    traj_comparisons: list[TrajectoryComparison] = []

    if local_claim.bundle_trajectory is not None:
        cmp_bundle = compare_trajectories(verdict.bundle_trajectory, local_claim.bundle_trajectory)
        traj_comparisons.append(cmp_bundle)
        if cmp_bundle is not TrajectoryComparison.MATCH:
            differs.append("bundle_trajectory")

    if local_claim.sample_trajectories:
        if len(local_claim.sample_trajectories) != verdict.n_samples:
            differs.append("sample_trajectories_length")
            traj_comparisons.append(TrajectoryComparison.MISMATCH)
        else:
            for idx, (srv_rec, cli_traj) in enumerate(
                zip(verdict.sample_trajectories, local_claim.sample_trajectories, strict=True)
            ):
                if srv_rec.trajectory is None and cli_traj is None:
                    continue
                if srv_rec.trajectory is None or cli_traj is None:
                    differs.append(f"sample_trajectories[{idx}]")
                    traj_comparisons.append(TrajectoryComparison.MISMATCH)
                    continue
                cmp_sample = compare_trajectories(srv_rec.trajectory, cli_traj)
                traj_comparisons.append(cmp_sample)
                if cmp_sample is not TrajectoryComparison.MATCH:
                    differs.append(f"sample_trajectories[{idx}]")

    if local_claim.p_success is not None and local_claim.p_success != verdict.p_success:
        differs.append("p_success")
    if local_claim.n_met is not None and local_claim.n_met != verdict.n_met:
        differs.append("n_met")
    if local_claim.n_failed is not None and local_claim.n_failed != verdict.n_failed:
        differs.append("n_failed")
    if local_claim.n_undetermined is not None and local_claim.n_undetermined != verdict.n_undetermined:
        differs.append("n_undetermined")

    # H2: "일치" requires matching platform tag AND matching trajectory hash evidence.
    if not traj_comparisons:
        differs.append("trajectory_hash_missing")
        overall_traj: TrajectoryComparison | None = None
    elif any(c is TrajectoryComparison.MISMATCH for c in traj_comparisons):
        overall_traj = TrajectoryComparison.MISMATCH
    else:
        overall_traj = TrajectoryComparison.MATCH

    if differs:
        return LocalVerification(
            status=VerificationStatus.MISMATCH,
            label_ko=VerificationStatus.MISMATCH.label_ko,
            trajectory_comparison=overall_traj,
            local_platform=local_claim.platform,
            local_p_success=local_claim.p_success,
            server_p_success=verdict.p_success,
            p_success_delta=p_delta,
            platform_differs=(),
            differs=tuple(differs),
            note=SAME_PLATFORM_MISMATCH_LABEL,
        )

    return LocalVerification(
        status=VerificationStatus.VERIFIED_MATCH,
        label_ko=VerificationStatus.VERIFIED_MATCH.label_ko,
        trajectory_comparison=TrajectoryComparison.MATCH,
        local_platform=local_claim.platform,
        local_p_success=local_claim.p_success,
        server_p_success=verdict.p_success,
        p_success_delta=p_delta,
        platform_differs=(),
        differs=(),
        note=SAME_PLATFORM_MATCH_LABEL,
    )


class AsyncLeaderboardService:
    """Asynchronous server-resimulated leaderboard coordinator.

    Accepts submissions (project + seed + optional controls + optional tagged local claim), schedules deterministic
    server re-simulation on background worker threads, verifies against the H3 reference platform, persists results
    to `JsonLeaderboardStore`, and serves ranked leaderboards with Monte Carlo CI tie-breaking.
    """

    def __init__(
        self,
        store: JsonLeaderboardStore,
        *,
        reference_platform: ReferencePlatformSpec,
        evaluator: GoalEvaluator = default_goal_evaluator,
        cache: PartCache | None = None,
        max_workers: int = 2,
    ) -> None:
        if max_workers < 1:
            raise ValueError(f"max_workers must be >= 1, got {max_workers}")
        self._store = store
        self._reference_platform = reference_platform
        self._evaluator = evaluator
        self._cache = cache
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="kinetra-lb")
        self._lock = threading.RLock()
        self._jobs: dict[str, SubmissionJob] = {}
        self._futures: dict[str, Future[LeaderboardEntry]] = {}

    @property
    def store(self) -> JsonLeaderboardStore:
        return self._store

    @property
    def reference_platform(self) -> ReferencePlatformSpec:
        return self._reference_platform

    def register_challenge(self, challenge: ChallengeSpec) -> ChallengeSpec:
        return self._store.register_challenge(challenge)

    def submit_sync(self, submission: Submission, *, submission_id: str | None = None) -> LeaderboardEntry:
        """Synchronously re-simulate, verify, and persist `submission`."""
        challenge = self._store.get_challenge(submission.challenge_id)
        submitted_at = utc_now() if submission.submitted_at is None else submission.submitted_at
        verdict = resimulate_submission(
            challenge,
            submission,
            reference_platform=self._reference_platform,
            evaluator=self._evaluator,
            cache=self._cache,
        )
        verification = verify_local_claim(verdict, submission.local_claim)
        entry_id = submission_id or f"sub-{uuid.uuid4().hex[:12]}"
        entry = LeaderboardEntry(
            submission_id=entry_id,
            challenge_id=challenge.challenge_id,
            submitter=submission.submitter,
            submitted_at=submitted_at,
            verified_at=utc_now(),
            verdict=verdict,
            verification=verification,
        )
        return self._store.add_entry(entry)

    def enqueue(self, submission: Submission, *, submission_id: str | None = None) -> SubmissionJob:
        """Enqueue `submission` for asynchronous server re-simulation; returns immediately with a `SubmissionJob`."""
        # Validate challenge exists before queuing so bad challenge IDs fail fast.
        self._store.get_challenge(submission.challenge_id)
        job_id = submission_id or f"sub-{uuid.uuid4().hex[:12]}"
        submitted_at = utc_now() if submission.submitted_at is None else submission.submitted_at
        job = SubmissionJob(
            job_id=job_id,
            challenge_id=submission.challenge_id,
            submitter=submission.submitter,
            definition_hash=submission.definition_hash,
            seed=submission.seed,
            status=SubmissionJobStatus.PENDING,
            submitted_at=submitted_at,
        )

        def _worker() -> LeaderboardEntry:
            with self._lock:
                self._jobs[job_id] = self._jobs[job_id].model_copy(
                    update={"status": SubmissionJobStatus.RUNNING, "started_at": utc_now()}
                )
            try:
                entry = self.submit_sync(
                    submission.model_copy(update={"submitted_at": submitted_at}),
                    submission_id=job_id,
                )
            except Exception as exc:
                with self._lock:
                    self._jobs[job_id] = self._jobs[job_id].model_copy(
                        update={
                            "status": SubmissionJobStatus.FAILED,
                            "finished_at": utc_now(),
                            "error": f"{type(exc).__name__}: {exc}",
                        }
                    )
                raise
            with self._lock:
                self._jobs[job_id] = self._jobs[job_id].model_copy(
                    update={
                        "status": SubmissionJobStatus.COMPLETED,
                        "finished_at": utc_now(),
                        "entry_id": entry.submission_id,
                    }
                )
            return entry

        with self._lock:
            if job_id in self._jobs:
                raise SubmissionError(f"duplicate submission/job id {job_id!r}")
            self._jobs[job_id] = job
            self._futures[job_id] = self._executor.submit(_worker)
        return job

    def get_job(self, job_id: str) -> SubmissionJob | None:
        with self._lock:
            return self._jobs.get(job_id)

    def wait_job_sync(self, job_id: str, *, timeout: float | None = None) -> LeaderboardEntry:
        """Block until queued job `job_id` finishes and return its persisted `LeaderboardEntry`."""
        with self._lock:
            fut = self._futures.get(job_id)
        if fut is None:
            raise SubmissionError(f"unknown job_id {job_id!r}")
        return fut.result(timeout=timeout)

    async def wait_job(self, job_id: str) -> LeaderboardEntry:
        """Await completion of queued job `job_id` without blocking the event loop."""
        with self._lock:
            fut = self._futures.get(job_id)
        if fut is None:
            raise SubmissionError(f"unknown job_id {job_id!r}")
        return await asyncio.wrap_future(fut)

    async def submit(self, submission: Submission, *, submission_id: str | None = None) -> LeaderboardEntry:
        """Enqueue `submission` and await its authoritative server-resimulated `LeaderboardEntry`."""
        job = self.enqueue(submission, submission_id=submission_id)
        return await self.wait_job(job.job_id)

    def ranked(
        self,
        challenge_id: str,
        *,
        mode: RankingMode = RankingMode.P_SUCCESS,
        best_per_submitter: bool = False,
    ) -> tuple[RankedEntry, ...]:
        return self._store.ranked(challenge_id, mode=mode, best_per_submitter=best_per_submitter)

    def close(self, *, wait: bool = True) -> None:
        self._executor.shutdown(wait=wait)

    def __enter__(self) -> AsyncLeaderboardService:
        return self

    def __exit__(self, *_: object) -> None:
        self.close(wait=True)
